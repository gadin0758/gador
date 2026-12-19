import { createHash, randomUUID } from "node:crypto";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { reject } from "./observe.mjs";
import { beginInspection, finishInspection } from "./page-inspection.mjs";
import { hasSensitiveForm } from "./public-form.mjs";
import { renderArchive, styleProperties } from "./archive-render.mjs";

const LIMIT = 8 * 1024 * 1024;
let rendering = false;

// This is the only function executed on the source page. Never serialize its
// HTML, input state, scripts, frames, link targets or original resource URLs.
function projectPage(properties, maxBytes, hasSensitiveForm) {
  if (!document.body || hasSensitiveForm()) return { sensitive: true };
  const rows = [], styles = [], styleIds = new Map();
  let skippedImages = 0, pixels = 0, budget = maxBytes, visited = 0;
  function imageData(img) {
    const w = img.naturalWidth, h = img.naturalHeight;
    if (!img.complete || !w || !h || w > 4096 || h > 4096 ||
        w * h + pixels > 8000000 || w * h < 4) return;
    pixels += w * h;
    try {
      // drawImage reads the decoded bitmap only. Cross-origin taint rejects
      // export. Never retry via fetch, an authenticated URL or the network.
      const canvas = document.createElement("canvas");
      canvas.width = w;
      canvas.height = h;
      canvas.getContext("2d").drawImage(img, 0, 0);
      const data = canvas.toDataURL("image/png");
      if (data.length <= 2 * 1024 * 1024 && data.length < budget / 2)
        return data;
    } catch { /* unavailable bitmap */ }
  }
  function visit(node, parent, depth) {
    if (++visited > 20000 || depth > 100 || budget < 0) throw Error("limit");
    if (node.nodeType === Node.TEXT_NODE) {
      const text = node.nodeValue;
      if (text) {
        budget -= text.length + 24;
        rows.push([parent, "#text", text]);
      }
      return;
    }
    if (node.nodeType !== Node.ELEMENT_NODE || node.matches(
      "script,noscript,style,link,meta,base,template,iframe,frame,object,embed,portal,svg,math,canvas,audio,video,source,form,input,textarea,select,option,button,datalist,[contenteditable],[hidden],[aria-hidden=true],#gador-ai-light-host",
    )) return;
    const css = getComputedStyle(node);
    if (css.display === "none" || css.visibility !== "visible" ||
        css.opacity === "0" || css.contentVisibility === "hidden") return;
    const pairs = [];
    for (const key of properties) {
      const value = css.getPropertyValue(key);
      if (value && value.length <= 180) pairs.push([key, value]);
    }
    const style = JSON.stringify(pairs);
    if (!styleIds.has(style)) {
      styleIds.set(style, styles.length);
      styles.push(pairs);
      budget -= style.length;
    }
    const attrs = {};
    if (node.localName === "img") {
      attrs.alt = (node.alt || "").slice(0, 240);
      attrs.src = imageData(node);
      if (!attrs.src) skippedImages++;
      else budget -= attrs.src.length;
      attrs.width = node.width;
      attrs.height = node.height;
    }
    if (node.localName === "td" || node.localName === "th") {
      attrs.colSpan = node.colSpan;
      attrs.rowSpan = node.rowSpan;
    }
    const index = rows.length;
    budget -= 64;
    rows.push([parent, node.localName, styleIds.get(style), attrs]);
    for (const child of node.childNodes) visit(child, index, depth + 1);
  }
  try {
    visit(document.body, -1, 0);
    const result = { title: document.title.slice(0, 240), rows, styles, skippedImages };
    if (budget < 0 || new TextEncoder().encode(JSON.stringify(result)).length > maxBytes)
      return { limit: true };
    return result;
  } catch {
    return { limit: true };
  }
}

async function destination() {
  const dir = process.env.GADOR_ARCHIVE_DIR || path.join(os.homedir(), "Documents/gador/archives");
  if (!path.isAbsolute(dir)) reject("GADOR_ARCHIVE_DIR must be absolute.");
  const root = path.resolve(dir);
  await fs.mkdir(root, { recursive: true, mode: 0o700 });
  const stat = await fs.lstat(root);
  if (!stat.isDirectory() || (await fs.realpath(root)) !== root ||
      (process.getuid && stat.uid !== process.getuid()) || (stat.mode & 0o022))
    reject("Archive directory must be a private, non-symlink directory.");
  return path.join(root, "gador-" + randomUUID() + ".html");
}

// Knowledge attachments are built only from the same reviewed fields as the
// note. Never read the live DOM or pass through page-provided rows or styles.
function projectReviewedArticle(doc) {
  const { title = "", author = "", date = "", text, tables = [] } = doc;
  if (![title, author, date, text].every(value => typeof value === "string") ||
      !text.trim() || !Array.isArray(tables)) reject("Invalid reviewed article.");
  const styles = [
    [["max-width", "48rem"], ["margin", "auto"], ["padding", "1.5rem"],
     ["line-height", "1.65"], ["overflow-wrap", "anywhere"], ["white-space", "pre-wrap"]],
    [], [["color", "#475569"], ["font-size", "0.9rem"]],
    [["border-collapse", "collapse"], ["margin", "1rem 0"]],
    [["padding", "0.4rem 0.75rem"], ["border", "1px solid #94a3b8"]],
  ];
  const rows = [[-1, "article", 0]];
  function add(parent, tag, value) {
    if (rows.length >= 20000) reject("Reviewed article too large.");
    return rows.push([parent, tag, value]) - 1;
  }
  function line(value, tag = "p", style = 2) {
    if (value) add(add(0, tag, style), "#text", value);
  }
  line(title, "h1", 1);
  line(author);
  line(date);
  if (doc.truncated) line("内容已截断，引用时请核对原文。");
  if (doc.mergedCells) line("表格包含合并单元格，引用时请核对原表。");
  line(text, "p", 1);
  for (const table of tables) {
    if (!Array.isArray(table)) reject("Invalid reviewed table.");
    const body = add(add(0, "table", 3), "tbody", 1);
    for (const row of table) {
      if (!Array.isArray(row)) reject("Invalid reviewed row.");
      const tr = add(body, "tr", 1);
      for (const cell of row) {
        if (typeof cell !== "string") reject("Invalid reviewed cell.");
        add(add(tr, "td", 4), "#text", cell);
      }
    }
  }
  return { title: title.slice(0, 240), rows, styles, skippedImages: 0 };
}

async function projectLivePage(client, pageId) {
  const res = await client.sendCdp(pageId, "Runtime.evaluate", {
    expression: "(" + projectPage.toString() + ")(" + JSON.stringify(styleProperties) + "," + LIMIT + "," + hasSensitiveForm.toString() + ")",
    returnByValue: true, timeout: 3500,
  });
  const page = res?.result?.value;
  if (res?.exceptionDetails || !page || page.sensitive)
    reject("Unavailable or sensitive page. No archive written.");
  return page;
}

async function buildOffline(client, args, render, standalone, reviewed) {
  if (args?.confirm !== true || Object.keys(args).some(k => !["pageId", "confirm"].includes(k)))
    reject("Explicit user authorization required. Use only pageId and confirm: true.");
  if (rendering) reject("Another archive is being created. Please try again later.");
  rendering = true;
  try {
    const { pageId } = args;
    const ctx = await beginInspection(client, pageId);
    const source = reviewed ? (ctx.articleSource ?? ctx.source) : ctx.source;
    if (reviewed && reviewed.source !== source)
      reject("Reviewed article source changed.");
    const page = reviewed ? projectReviewedArticle(reviewed) : await projectLivePage(client, pageId);
    if (page.limit || !Array.isArray(page.rows) || !page.rows.length ||
        page.rows.length > 20000 || !Array.isArray(page.styles) ||
        Buffer.byteLength(JSON.stringify(page)) > LIMIT ||
        !page.rows.some(row => Array.isArray(row) && (
          (row[1] === "#text" && typeof row[2] === "string" && row[2].trim()) ||
          (row[1] === "img" && row[3]?.src)
        )))
      reject("Archive projection is empty or exceeds the 8 MiB limit.");
    await finishInspection(client, pageId, ctx);
    const result = await render(page);
    if (!result?.content || typeof result.content !== "string" ||
        Buffer.byteLength(result.content) > 16 * 1024 * 1024)
      reject("Empty or oversized SingleFile result.");
    const file = standalone ? await destination() : null;
    await finishInspection(client, pageId, ctx);
    // A knowledge attachment must remain in memory until the final review check.
    if (!standalone) return { source, content: result.content };
    const fd = await fs.open(file, "wx", 0o600);
    try {
      await fd.writeFile(result.content);
      await fd.close();
    } catch (error) {
      await fd.close().catch(() => {});
      await fs.unlink(file).catch(() => {});
      throw error;
    }
    return {
      pageId, source: ctx.source, method: "singlefile", path: file,
      bytes: Buffer.byteLength(result.content),
      sha256: createHash("sha256").update(result.content).digest("hex"),
      images: result.images, skippedImages: result.skippedImages,
      untrusted: true,
    };
  } finally {
    rendering = false;
  }
}

export async function captureReviewedArticle(client, args, doc, render = renderArchive) {
  if (!doc || typeof doc.source !== "string") reject("A reviewed article is required.");
  return buildOffline(client, args, render, false, doc);
}

export function captureOffline(client, args, render = renderArchive) {
  return buildOffline(client, args, render, false);
}

export function saveOffline(client, args, render = renderArchive) {
  return buildOffline(client, args, render, true);
}

export const archiveTool = {
  name: "browser_save_offline",
  description: "Only after explicit user authorization for this public page, save a static SingleFile HTML archive on the host. Never use on accounts, dashboards, login, payment, or private content. Omits forms, frames, scripts and unavailable images. No automatic downloads.",
  inputSchema: {
    type: "object", additionalProperties: false, required: ["pageId", "confirm"],
    properties: {
      pageId: { type: "string", minLength: 1 },
      confirm: { type: "boolean", const: true, description: "User authorized this specific save." },
    },
  },
  invoke: (client, args) => saveOffline(client, args),
};
