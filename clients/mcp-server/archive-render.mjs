import { createHash } from "node:crypto";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { pathToFileURL } from "node:url";
import { reject } from "./observe.mjs";

// single-file-core 1.33.1, standalone browser bundle produced by esbuild 0.28.2.
const BUNDLE_SHA256 = "bdbddb5a7453334706dfb3771ceb8b68258cbef71fb98c48d2d6531376226661";
const CSP = "default-src 'none'; script-src 'none'; style-src 'unsafe-inline'; " +
  "img-src data:; base-uri 'none'; form-action 'none'; frame-src 'none'; " +
  "object-src 'none'; connect-src 'none'";

export const styleProperties = [
  "display", "color", "background-color", "font-family", "font-size", "font-weight",
  "font-style", "line-height", "letter-spacing", "white-space", "text-align",
  "text-decoration-line", "text-transform", "vertical-align", "direction", "margin",
  "padding", "border", "border-radius", "border-collapse", "list-style-type",
  "flex-direction", "flex-wrap", "justify-content", "align-items", "gap",
  "grid-template-columns", "max-width", "object-fit", "overflow-wrap",
];

export async function readBundle(file) {
  if (!path.isAbsolute(file)) reject("SingleFile bundle path must be absolute.");
  const data = await fs.readFile(file).catch(() => reject("SingleFile is not installed."));
  if (createHash("sha256").update(data).digest("hex") !== BUNDLE_SHA256)
    reject("SingleFile integrity check failed.");
  return data.toString("utf8");
}

// Runs in a disposable, offline blank document. Input is untrusted. Build a
// small allowlisted DOM using text nodes and CSSOM, never page-provided HTML.
async function serialize({ input, properties, csp }) {
  const tags = new Set(("article main section aside header footer nav div span p a ol ul li dl dt dd " +
    "h1 h2 h3 h4 h5 h6 pre code kbd samp br hr figure figcaption strong b i em small " +
    "mark q blockquote cite time sup sub u s ins del ruby rt rp address abbr bdi bdo " +
    "table caption thead tbody tr th td tfoot colgroup col img").split(" "));
  const { rows, styles, title } = input;
  if (typeof title !== "string" || title.length > 240 || styles.length > 20000)
    throw Error("Malformed projection");
  document.title = title;
  const style = document.createElement("style");
  const declarations = document.createElement("span").style;
  const rules = [];
  for (const pairs of styles) {
    if (!Array.isArray(pairs) || pairs.length > properties.length) throw Error("Invalid styles");
    declarations.cssText = "";
    for (const [key, value] of pairs) {
      if (!properties.includes(key) || typeof value !== "string" || value.length > 180 ||
          /[\\;{}<>@]|url\s*\(|image-set\s*\(|expression\s*\(/i.test(value)) continue;
      declarations.setProperty(key, value);
    }
    rules.push(".g" + rules.length + "{" + declarations.cssText + "}");
  }
  style.textContent = rules.join("\n");
  document.head.appendChild(style);
  const nodes = [];
  let images = 0;
  for (const [parent, name, value, attrs = {}] of rows) {
    if (!Number.isInteger(parent) || parent < -1 || parent >= nodes.length)
      throw Error("Invalid parent");
    const container = parent === -1 ? document.body : nodes[parent];
    if (name === "#text") {
      if (typeof value !== "string") throw Error("Invalid text");
      container.appendChild(document.createTextNode(value));
      nodes.push(null);
      continue;
    }
    if (!Number.isInteger(value) || value < 0 || value >= styles.length)
      throw Error("Invalid style index");
    const el = document.createElement(tags.has(name) ? name : "div");
    el.className = "g" + value;
    if (name === "img") {
      if (typeof attrs.alt === "string") el.alt = attrs.alt.slice(0, 240);
      if (typeof attrs.src === "string" && /^data:image\/png;base64,[A-Za-z0-9+/]+=*$/i.test(attrs.src)) {
        el.src = attrs.src;
        images++;
      }
      for (const prop of ["width", "height"])
        if (Number.isInteger(attrs[prop]) && attrs[prop] > 0 && attrs[prop] <= 4096)
          el[prop] = attrs[prop];
    } else if (name === "th" || name === "td") {
      for (const prop of ["rowSpan", "colSpan"])
        if (Number.isInteger(attrs[prop]) && attrs[prop] > 0 && attrs[prop] <= 1000)
          el[prop] = attrs[prop];
    }
    container.appendChild(el);
    nodes.push(el);
  }
  await Promise.all(Array.from(document.images, img => img.decode().catch(() => {})));
  const offline = async () => { throw Error("No external resources"); };
  const result = await globalThis.singlefile.getPageData({
    blockScripts: true, removeFrames: true, blockAudios: true, blockVideos: true,
    blockFonts: true, saveFavicon: false, loadDeferredContent: false,
    saveOriginalURLs: false, insertCanonicalLink: false, insertSingleFileComment: false,
    removeHiddenElements: false, compressContent: false, compressHTML: false,
  }, { fetch: offline, frameFetch: offline }, document, window);
  if (!result?.content || typeof result.content !== "string") throw Error("No SingleFile HTML");
  const output = new DOMParser().parseFromString(result.content, "text/html");
  output.querySelectorAll("meta,script,link,iframe,object,embed,base,form,input,textarea,template").forEach(el => el.remove());
  const charset = output.createElement("meta"), policy = output.createElement("meta");
  charset.setAttribute("charset", "utf-8");
  policy.httpEquiv = "Content-Security-Policy";
  policy.content = csp;
  output.head.prepend(charset, policy);
  const content = "<!doctype html>\n" + output.documentElement.outerHTML;
  if (content.length > 16 * 1024 * 1024) throw Error("Archive limit exceeded");
  return { content, images,
    skippedImages: Number.isInteger(input.skippedImages) ? input.skippedImages : 0 };
}

export async function renderArchive(input) {
  const root = path.join(os.homedir(), ".local/share");
  const bundlePath = process.env.GADOR_SINGLEFILE_BUNDLE ||
    path.join(root, "gador-optional/singlefile/singlefile.js");
  const bundle = await readBundle(bundlePath);
  const driver = process.env.GADOR_PLAYWRIGHT ||
    path.join(path.dirname(bundlePath), "node_modules/playwright/index.mjs");
  const engine = process.env.GADOR_BIN || path.join(root, "gador/lib/gador-engine/gador-bin");
  if (!path.isAbsolute(driver) || !path.isAbsolute(engine)) reject("Invalid archive runtime paths.");
  const { chromium } = await import(pathToFileURL(driver).href)
    .catch(() => reject("SingleFile requires the local Playwright runtime."));
  const tmp = await fs.mkdtemp(path.join(os.tmpdir(), "gador-offline-"));
  let ctx, timer;
  try {
    ctx = await chromium.launchPersistentContext(path.join(tmp, "profile"), {
      executablePath: engine, headless: false, chromiumSandbox: true, timeout: 15000,
      offline: true, serviceWorkers: "block", acceptDownloads: false,
      env: { HOME: tmp, XDG_CONFIG_HOME: tmp, XDG_CACHE_HOME: tmp,
        PATH: process.env.PATH, LD_LIBRARY_PATH: path.dirname(engine),
        AGENT_KERNEL_SOCKET: path.join(tmp, "ctl.sock") },
      args: ["--ozone-platform=headless", "--disable-gpu", "--disable-background-networking",
        "--disable-extensions", "--no-proxy-server", "--host-resolver-rules=MAP * ~NOTFOUND",
        "--agent-socket=" + path.join(tmp, "ctl.sock")],
    });
    const run = async () => {
      await ctx.route("**/*", route => route.abort());
      const page = await ctx.newPage();
      await page.setContent('<!doctype html><meta charset="utf-8">' +
        '<meta http-equiv="Content-Security-Policy" content="' + CSP + '"><body></body>');
      await page.evaluate(bundle + "\n; globalThis.singlefile = singlefile; void 0;");
      return page.evaluate(serialize, { input, properties: styleProperties, csp: CSP });
    };
    return await Promise.race([run(), new Promise((_, fail) => {
      timer = setTimeout(() => fail(Error("SingleFile timeout")), 15000);
    })]);
  } catch {
    reject("SingleFile could not serialize this page offline. No archive written.");
  } finally {
    clearTimeout(timer);
    await ctx?.close().catch(() => {});
    await fs.rm(tmp, { recursive: true, force: true });
  }
}
