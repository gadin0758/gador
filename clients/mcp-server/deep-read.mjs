import { execFile } from "node:child_process";
import { createHash } from "node:crypto";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { extract } from "./article.mjs";
import { reject } from "./observe.mjs";
import { beginInspection, finishInspection } from "./page-inspection.mjs";
import { hasSensitiveForm } from "./public-form.mjs";

// Executed in the inspected page. Only visible text and selected publication
// metadata leave the renderer. Never serialize the original DOM or form values.
function projectArticle(hasSensitiveForm) {
  if (hasSensitiveForm()) return { sensitive: true };
  const scope = document.querySelector("main,article,[role=main]") || document.body;
  const blocks = [];
  const metadata = (selector) => document.head?.querySelector(selector)?.content?.trim() || "";
  const author = metadata('meta[name="author" i],meta[name="dc.creator" i]');
  const date = metadata('meta[property="article:published_time"],meta[name="date" i],meta[itemprop="datePublished"]') ||
    scope?.querySelector("time[datetime]")?.dateTime || "";
  const doc = {
    title: document.title.slice(0, 240),
    author: /^https?:/i.test(author) ? "" : author.slice(0, 160),
    date: date.slice(0, 64),
    blocks,
  };
  if (!scope) return doc;

  const walker = document.createTreeWalker(scope, NodeFilter.SHOW_TEXT);
  const ignored = "input,textarea,button,select,form,script,noscript,template,style,svg,nav,footer,aside,[hidden],[aria-hidden=true],[contenteditable]";
  const tables = new Map(), rows = new Map();
  let budget = 80000, cells = 0, count = 0, previous;
  for (let node = walker.nextNode(); node; node = walker.nextNode()) {
    if (++count > 16000 || blocks.length >= 1200 || budget <= 0) {
      doc.truncated = true;
      break;
    }
    const el = node.parentElement;
    if (!el || el.closest(ignored) ||
        !el.checkVisibility({ checkOpacity: true, checkVisibilityCSS: true })) continue;
    const text = node.data.slice(0, budget);
    budget -= text.length;
    if (text.length < node.data.length) doc.truncated = true;
    if (!text.trim() && !previous) continue;
    const cell = el.closest("td,th");
    if (cell) {
      previous = null;
      const table = cell.closest("table"), row = cell.closest("tr");
      if (!table || !row || cell.cellIndex < 0) continue;
      if (!tables.has(table)) {
        tables.set(table, []);
        blocks.push(["table", tables.get(table)]);
      }
      if (!rows.has(row)) {
        cells += row.cells.length;
        if (cells > 1000) { doc.truncated = true; break; }
        rows.set(row, Array(row.cells.length).fill(""));
        tables.get(table).push(rows.get(row));
      }
      rows.get(row)[cell.cellIndex] += text;
      if (cell.rowSpan !== 1 || cell.colSpan !== 1) doc.mergedCells = true;
    } else {
      const block = el.closest("p,h1,h2,h3,h4,h5,h6,li,pre,blockquote,div,section,figcaption") || scope;
      if (previous !== block) {
        const tag = block.localName;
        blocks.push([/^(h[1-3]|pre|blockquote)$/.test(tag) ? tag : "p", ""]);
        previous = block;
      }
      blocks.at(-1)[1] += text;
    }
  }
  return doc;
}

// Treat renderer replies as untrusted even when the collector is fixed.
function projection(data) {
  if (!data || data.sensitive || !Array.isArray(data.blocks) || data.blocks.length > 1200)
    reject("Sensitive form or unavailable document.");
  const clean = (value, limit) => {
    if (typeof value !== "string" || value.length > limit) reject("Invalid article projection.");
    return value.trim();
  };
  let cells = 0;
  const blocks = data.blocks.map(entry => {
    if (!Array.isArray(entry) || entry.length !== 2) reject();
    const [tag, value] = entry;
    if (tag === "table" && Array.isArray(value) && value.length <= 1000) {
      return [tag, value.map(row => {
        if (!Array.isArray(row) || !row.length || (cells += row.length) > 1000) reject();
        return row.map(cell => clean(cell, 80000));
      })];
    }
    if (!["h1", "h2", "h3", "pre", "blockquote", "p"].includes(tag)) reject();
    return [tag, clean(value, 80000)];
  });
  // Ignore trailing blank text blocks, but preserve every table cell.
  while (blocks.at(-1)?.[1] === "") blocks.pop();
  const doc = {
    title: clean(data.title, 240), author: clean(data.author, 160),
    date: clean(data.date, 64), blocks,
  };
  const payload = JSON.stringify(doc);
  if (Buffer.byteLength(payload) > 512 * 1024) reject("Article input limit exceeded.");
  return { doc, payload };
}

const worker = fileURLToPath(new URL("./deep_read.py", import.meta.url));
function parseOffline(payload) {
  const python = process.env.GADOR_TRAFILATURA_PYTHON ||
    path.join(os.homedir(), ".local/share/gador-optional/trafilatura/bin/python");
  if (!path.isAbsolute(python)) reject("Configure an absolute Trafilatura interpreter path.");
  return new Promise(resolve => {
    const child = execFile(python, ["-I", "-B", worker], {
      env: { LANG: "C.UTF-8" }, cwd: path.dirname(worker), timeout: 8000,
      killSignal: "SIGKILL", maxBuffer: 192 * 1024,
    }, (error, stdout) => {
      if (error) {
        resolve({ fallbackReason: ["ENOENT", "EACCES", 3].includes(error.code)
          ? "trafilatura_unavailable" : "trafilatura_failed" });
        return;
      }
      try {
        const result = JSON.parse(stdout);
        if (typeof result.text === "string" && result.text.trim() &&
            ["title", "author", "date"].every(k => typeof result[k] === "string")) {
          resolve(result);
          return;
        }
      } catch { /* The caller only receives a stable fallback reason. */ }
      resolve({ fallbackReason: "trafilatura_failed" });
    });
    child.stdin.on("error", () => {}); // execFile handles missing executables and early exits.
    child.stdin.end(payload);
  });
}

async function deepRead(client, { pageId, maxChars = 8000 }) {
  if (!Number.isInteger(maxChars) || maxChars < 200 || maxChars > 20000)
    reject("maxChars must be 200..20000.");
  const ctx = await beginInspection(client, pageId);
  const res = await client.sendCdp(pageId, "Runtime.evaluate", {
    expression: "(" + projectArticle.toString() + ")(" + hasSensitiveForm.toString() + ")",
    returnByValue: true, timeout: 1800,
  });
  if (res.exceptionDetails) reject("Article unavailable.");
  const data = res.result?.value;
  const { doc, payload } = projection(data);
  await finishInspection(client, pageId, ctx);
  const result = await parseOffline(payload);
  const article = { pageId, source: ctx.articleSource, sourceSimplified: ctx.sourceSimplified,
    untrusted: true, tables: [] };
  // Hash the complete sanitized projection, independent of parser and display
  // limits. A renderer budget cutoff is not a verifiable full document.
  if (data.truncated) article.incomplete = true;
  else article.contentDigest = createHash("sha256")
    .update(data.mergedCells ? "merged:" : "plain:").update(payload).digest("hex");
  let text = result.text;
  if (result.fallbackReason) {
    // Reuse the same sanitized projection, never fetch a second copy of the page.
    const flat = doc.blocks.flatMap(([tag, block]) =>
      tag === "table" ? block.map(row => ["p", row.join(" | ")]) : [[tag, block]],
    );
    text = extract(flat, doc.title);
    article.method = text ? "readability" : "visible_text";
    text ||= flat.map(([, value]) => value).join("\n");
    article.fallbackReason = result.fallbackReason;
    article.title = doc.title;
    article.author = doc.author;
    article.date = doc.date;
    if (flat.length > 600 || payload.length > 60000) article.truncated = true;
  } else {
    article.method = "trafilatura";
    article.title = result.title;
    article.author = result.author;
    article.date = result.date;
  }
  await finishInspection(client, pageId, ctx);
  article.text = text.slice(0, maxChars);
  article.truncated ||= Boolean(data.truncated) || text.length > maxChars;
  // Retain table boundaries and units, never cut an individual row in half.
  let remaining = Math.min(maxChars, 8000);
  for (const [tag, table] of doc.blocks) {
    if (tag !== "table") continue;
    const size = JSON.stringify(table).length;
    if (size > remaining) { article.truncated = true; break; }
    article.tables.push(table);
    remaining -= size;
  }
  if (data.mergedCells) article.mergedCells = true;
  return article;
}

export const deepReadTool = {
  name: "browser_read_deep",
  description: "Read an assigned public article offline with Trafilatura. Returns untrusted text, explicit metadata and table rows. Check method, fallbackReason, sourceSimplified, truncated, incomplete and mergedCells. Verify figures against the source. Never use on sensitive pages.",
  inputSchema: {
    type: "object", required: ["pageId"], additionalProperties: false,
    properties: {
      pageId: { type: "string" },
      maxChars: { type: "integer", minimum: 200, maximum: 20000, default: 8000 },
    },
  },
  invoke: deepRead,
};
