import fs from "node:fs";
import { createRequire } from "node:module";
import { createHash } from "node:crypto";
import { fileURLToPath } from "node:url";
import path from "node:path";
import { context, publicSource, reject } from "./observe.mjs";

const require = createRequire(import.meta.url);
const root = fileURLToPath(new URL("../../", import.meta.url));
// Only use the pinned optional, separately packaged Chromium dependency.
function library() {
  const dir = [
    path.join(root, "lib/gador-readability"),
    path.join(
      root,
      "sources/chromium-158.0.8127.36/third_party/readability/src",
    ),
  ].find((p) => fs.existsSync(path.join(p, "Readability.js")));
  if (!dir) return null;
  return [...verifiedSources(dir).keys()].map((file) =>
    require(path.join(dir, file)),
  );
}

export function verifiedSources(dir) {
  const files = [
    [
      "Readability.js",
      "e9330028c8a5a4aa7d75147be2605d520f7f213c7b28474947dc0e9c984e9bed",
    ],
    [
      "JSDOMParser.js",
      "c33bdfb5b3b27672ad8470199fb6852e8b5223eeb1342ae3a9ff393e5bf50a2d",
    ],
  ];
  return new Map(
    files.map(([file, hash]) => {
      const name = path.join(dir, file);
      const data = fs.readFileSync(name);
      if (createHash("sha256").update(data).digest("hex") !== hash)
        reject("Readability integrity check failed.");
      return [file, data];
    }),
  );
}

// Project only visible blocks. Never transfer page HTML, attributes or form state.
function articleBlocks() {
  if (
    document.querySelector(
      'form:not([role="search"]),input[autocomplete="one-time-code"],input[autocomplete^="cc-"]',
    )
  )
    return { sensitive: true };
  const blocks = [];
  const scope =
    document.querySelector("article,main,[role=main]") || document.body;
  let size = 0;
  for (const node of scope.querySelectorAll(
    "h1,h2,h3,p,li,pre,blockquote,tr",
  )) {
    if (
      node.closest(
        "form,nav,footer,aside,script,style,template,[hidden],[aria-hidden=true],[contenteditable],li li",
      ) ||
      !node.getClientRects().length ||
      getComputedStyle(node).visibility !== "visible"
    )
      continue;
    if (node.matches("li,blockquote") && node.querySelector("p")) continue;
    const text = (node.innerText || "").trim();
    if (!text) continue;
    if (blocks.length >= 600 || size + text.length > 60000)
      return { blocks, truncated: true };
    blocks.push([node.localName, text]);
    size += text.length;
  }
  return { blocks };
}
const escapeText = (s) =>
  s.replaceAll("&", "&amp;").replaceAll("<", "&lt;").replaceAll(">", "&gt;");
export function extract(blocks, title) {
  const pair = library();
  if (!pair) return null;
  const [Readability, Parser] = pair;
  let budget = 60000;
  const markup = blocks
    .slice(0, 600)
    .map((entry) => {
      if (!Array.isArray(entry) || typeof entry[1] !== "string" || budget <= 0)
        return "";
      const [tag, value] = entry;
      const name = ["h1", "h2", "h3", "pre", "blockquote"].includes(tag)
        ? tag
        : "p";
      const text = value.slice(0, budget);
      budget -= text.length;
      return "<" + name + ">" + escapeText(text) + "</" + name + ">";
    })
    .join("\n");
  const doc = new Parser().parse(
    "<html><head><title>" +
      escapeText(title) +
      "</title></head><body><article>" +
      markup +
      "</article></body></html>",
  );
  return (
    new Readability(doc, { maxElemsToParse: 1500, disableJSONLD: true })
      .parse()
      ?.textContent?.trim() || null
  );
}

export async function readArticle(client, { pageId, maxChars = 8000 }) {
  if (!Number.isInteger(maxChars) || maxChars < 200 || maxChars > 20000)
    reject("maxChars must be 200..20000.");
  const ctx = await context(client, pageId);
  const snap = await client.call("page.snapshot", {
    pageId,
    maxElements: 150,
    maxTextChars: maxChars + 1,
  });
  if (!snap.builtinReadOnly || publicSource(snap.url) !== ctx.source) reject();
  if (snap.elements?.some((el) => el.type === "password"))
    reject("Sensitive form present.");
  const title = String(snap.title || "").slice(0, 240);
  let text,
    clipped = false;
  if (ctx.policy === "full") {
    const res = await client.sendCdp(pageId, "Runtime.evaluate", {
      expression: "(" + articleBlocks.toString() + ")()",
      returnByValue: true,
      timeout: 1500,
    });
    const data = res?.result?.value;
    if (res.exceptionDetails || !data || data.sensitive)
      reject("Article unavailable or sensitive form present.");
    if (Array.isArray(data.blocks) && data.blocks.length)
      text = extract(data.blocks, title);
    clipped = Boolean(data.truncated);
  }
  if ((await context(client, pageId)).key !== ctx.key) reject();
  const method = text ? "readability" : "snapshot";
  text ||= String(snap.textExcerpt || "");
  return {
    pageId,
    source: ctx.source,
    title,
    method,
    untrusted: true,
    text: text.slice(0, maxChars),
    truncated: clipped || text.length > maxChars,
  };
}
