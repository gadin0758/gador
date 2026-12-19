import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import fs from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";

import {
  buildClickLocateExpression,
  buildSnapshotExpression,
  buildTypeFocusExpression,
  FRAME_SELECTOR_DELIMITER,
} from "../../clients/mcp-server/dom-helpers.mjs";
import { CORE_MCP_TOOLS } from "../../clients/mcp-server/tools.mjs";
import { AgentKernelClient } from "../../clients/protocol/client.mjs";

const REPO_ROOT = path.resolve(
  path.dirname(fileURLToPath(import.meta.url)),
  "../.."
);
const DAEMON_BIN = path.join(REPO_ROOT, "build/agent_kernel_daemon");

const SENSITIVE_SUBSTRINGS = [
  "type=password",
  "current-password",
  "new-password",
  "cc-number",
  "cc-csc",
  "cc-exp",
  "cc-name",
  "navigator.credentials",
  "paymentrequest",
  "creditcard",
  "card_number",
  "cardnumber",
];

function getTool(name) {
  const tool = CORE_MCP_TOOLS.find((t) => t.name === name);
  assert.ok(tool, `Expected MCP tool ${name} to exist`);
  return tool;
}

function normalizePayloadForSensitiveCheck(payload) {
  return String(payload)
    .replace(/[\s"'`]/g, "")
    .toLowerCase();
}

function findChromiumBinary() {
  const candidates = [
    process.env.GADOR_TEST_CHROMIUM,
    "/usr/sbin/chromium",
    "/usr/bin/chromium",
    "/usr/bin/google-chrome",
  ].filter(Boolean);
  for (const bin of candidates) {
    if (fs.existsSync(bin)) return bin;
  }
  return null;
}

async function startCppDaemon(socketPath) {
  const proc = spawn(DAEMON_BIN, [socketPath], {
    stdio: ["ignore", "pipe", "pipe"],
  });
  await new Promise((resolve, reject) => {
    let stdout = "";
    let stderr = "";
    const timer = setTimeout(
      () => reject(new Error(`C++ daemon timeout: ${stderr}`)),
      5000
    );
    proc.stdout.on("data", (d) => {
      stdout += d.toString("utf8");
      if (stdout.includes("READY ")) {
        clearTimeout(timer);
        resolve();
      }
    });
    proc.stderr.on("data", (d) => {
      stderr += d.toString("utf8");
    });
    proc.once("exit", (code) => {
      clearTimeout(timer);
      reject(new Error(`C++ daemon exited early (${code}): ${stderr}`));
    });
  });
  return {
    async stop() {
      if (proc.exitCode === null) {
        proc.kill("SIGTERM");
        await new Promise((r) => proc.once("exit", r));
      }
    },
  };
}

function listenServer(server, host) {
  return new Promise((resolve, reject) => {
    server.once("error", reject);
    server.listen(0, host, () => {
      const addr = server.address();
      resolve(addr.port);
    });
  });
}

function closeServer(server) {
  return new Promise((resolve) => server.close(() => resolve()));
}

async function startFixtureServers() {
  let portB = 0;

  const serverB = http.createServer((req, res) => {
    res.writeHead(200, { "content-type": "text/html; charset=utf-8" });
    res.end(`<!doctype html>
      <html>
        <body contenteditable="true" style="margin:0;padding:8px;">
          <p>Cross-origin editor content</p>
          <input id="xorigin-input" value="cross-origin-secret" />
          <button id="xorigin-btn">Cross Button</button>
        </body>
      </html>`);
  });
  portB = await listenServer(serverB, "127.0.0.1");
  const originB = `http://localhost:${portB}`;

  const serverA = http.createServer((req, res) => {
    res.writeHead(200, { "content-type": "text/html; charset=utf-8" });
    if (req.url === "/ueditor-frame") {
      res.end(`<!doctype html>
        <html>
          <head><style>html,body{margin:0;padding:8px;min-height:80px;font-family:sans-serif;}</style></head>
          <body contenteditable="true"><p>旧内容</p>
            <script>
              window.__inputCount = 0;
              document.body.addEventListener("input", () => { window.__inputCount += 1; });
            </script>
          </body>
        </html>`);
      return;
    }
    if (req.url === "/ueditor-empty-frame") {
      res.end(`<!doctype html>
        <html>
          <head><style>html,body{margin:0;padding:0;height:0;overflow:hidden;}</style></head>
          <body contenteditable="true"></body>
        </html>`);
      return;
    }
    if (req.url === "/designmode-frame") {
      res.end(`<!doctype html>
        <html>
          <head><style>html,body{margin:0;padding:8px;min-height:60px;}</style></head>
          <body><p>Initial DesignMode</p>
            <script>
              document.designMode = "on";
              window.__dmInputCount = 0;
              document.body.addEventListener("input", () => { window.__dmInputCount += 1; });
            </script>
          </body>
        </html>`);
      return;
    }
    if (req.url === "/form-frame") {
      res.end(`<!doctype html>
        <html>
          <body style="margin:0;padding:8px;">
            <input id="inner-input" type="text" value="old-value" placeholder="Frame Input" />
            <input id="inner-pass" type="password" value="s3cr3t!" aria-label="Secret Pin" />
            <button id="inner-submit" type="button">Submit Frame</button>
            <input id="unlabelled" value="private-draft" />
            <script>
              window.__submitClicks = 0;
              window.__inputEvents = 0;
              document.getElementById("inner-submit").addEventListener("click", () => {
                window.__submitClicks += 1;
              });
              document.getElementById("inner-input").addEventListener("input", () => {
                window.__inputEvents += 1;
              });
            </script>
          </body>
        </html>`);
      return;
    }
    if (req.url === "/outer-frame") {
      res.end(`<!doctype html>
        <html>
          <body style="margin:0;padding:10px;">
            <iframe id="inner-frame" src="/inner-frame" style="width:260px;height:70px;border:2px solid #999;"></iframe>
          </body>
        </html>`);
      return;
    }
    if (req.url === "/inner-frame") {
      res.end(`<!doctype html>
        <html>
          <head><style>html,body{margin:0;padding:6px;min-height:40px;}</style></head>
          <body contenteditable="true"><p>Nested old</p></body>
        </html>`);
      return;
    }
    res.end(`<!doctype html>
      <html>
        <head>
          <title>Rich Text & Iframe Fixture</title>
          <style>
            body { margin: 16px; font-family: sans-serif; }
            iframe { display: block; margin-bottom: 12px; width: 320px; height: 90px; border: 2px solid #ccc; }
            #quill-editor, #plain-editor { width: 320px; min-height: 40px; border: 1px solid #999; padding: 6px; margin-bottom: 12px; }
          </style>
        </head>
        <body>
          <h1>Editor Testbed</h1>
          <textarea id="ue-hidden" style="display:none;width:0;height:0">hidden-raw</textarea>
          <textarea id="ue-zero" style="width:0;height:0;border:0;padding:0;margin:0;overflow:hidden;display:block">zero-raw</textarea>

          <iframe id="ueditor_0" src="/ueditor-frame"></iframe>
          <iframe id="ueditor_empty" src="/ueditor-empty-frame"></iframe>
          <iframe id="tinymce_frame" src="/designmode-frame"></iframe>

          <div id="quill-editor" contenteditable="true" role="textbox" aria-label="Quill Body"><p><br></p><span class="nested-span">nested</span><div role="textbox" id="nested-textbox">inner-child</div></div>
          <div id="plain-editor" contenteditable="plaintext-only" aria-label="Plain Editor">plain-old</div>

          <iframe id="form-frame" src="/form-frame"></iframe>
          <iframe id="outer-frame" src="/outer-frame" style="height:110px;"></iframe>
          <iframe id="xorigin-frame" src="${originB}/"></iframe>
        </body>
      </html>`);
  });

  const portA = await listenServer(serverA, "127.0.0.1");
  return {
    url: `http://127.0.0.1:${portA}/`,
    async stop() {
      await Promise.all([closeServer(serverA), closeServer(serverB)]);
    },
  };
}

async function launchChromiumCdp(chromiumBin, targetUrl) {
  const userDataDir = fs.mkdtempSync(path.join(os.tmpdir(), "gador-rt-chrome-"));
  const proc = spawn(
    chromiumBin,
    [
      "--headless=new",
      "--remote-debugging-port=0",
      "--disable-agent-ipc", // Standalone fixture must not replace the shared regression socket.
      "--no-sandbox",
      "--disable-gpu",
      "--disable-dev-shm-usage",
      "--no-first-run",
      "--window-size=1280,1000",
      `--user-data-dir=${userDataDir}`,
      targetUrl,
    ],
    { stdio: ["ignore", "pipe", "pipe"] }
  );

  let stderr = "";
  const wsBrowserUrl = await new Promise((resolve, reject) => {
    const timer = setTimeout(
      () => reject(new Error(`Chromium DevTools startup timeout: ${stderr}`)),
      15000
    );
    proc.stderr.on("data", (chunk) => {
      stderr += chunk.toString("utf8");
      const match = stderr.match(/DevTools listening on (ws:\/\/[^\s]+)/);
      if (match) {
        clearTimeout(timer);
        resolve(match[1]);
      }
    });
    proc.once("exit", (code) => {
      clearTimeout(timer);
      reject(new Error(`Chromium exited early (${code}): ${stderr}`));
    });
  });

  const { port } = new URL(wsBrowserUrl);
  let pageTarget = null;
  for (let i = 0; i < 40; i++) {
    const resp = await fetch(`http://127.0.0.1:${port}/json/list`);
    const targets = await resp.json();
    pageTarget = targets.find(
      (t) => t.type === "page" && t.webSocketDebuggerUrl
    );
    if (pageTarget) break;
    await new Promise((r) => setTimeout(r, 100));
  }
  assert.ok(pageTarget, "Failed to find Chromium page target");

  const ws = new WebSocket(pageTarget.webSocketDebuggerUrl);
  await new Promise((resolve, reject) => {
    ws.addEventListener("open", resolve, { once: true });
    ws.addEventListener("error", (err) => reject(err), { once: true });
  });

  let nextId = 1;
  const pending = new Map();
  ws.addEventListener("message", (event) => {
    const msg = JSON.parse(String(event.data));
    if (msg.id && pending.has(msg.id)) {
      const entry = pending.get(msg.id);
      pending.delete(msg.id);
      if (msg.error) {
        entry.reject(new Error(`CDP ${msg.error.code}: ${msg.error.message}`));
      } else {
        entry.resolve(msg.result);
      }
    }
  });

  const sendCdp = (_pageId, method, params = {}) => {
    const id = nextId++;
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        pending.delete(id);
        reject(new Error(`CDP timeout for ${method}`));
      }, 10000);
      pending.set(id, {
        resolve: (val) => {
          clearTimeout(timer);
          resolve(val);
        },
        reject: (err) => {
          clearTimeout(timer);
          reject(err);
        },
      });
      ws.send(JSON.stringify({ id, method, params }));
    });
  };

  // Wait until page and all same-origin subframes have loaded.
  for (let i = 0; i < 50; i++) {
    const readyRes = await sendCdp("page-1", "Runtime.evaluate", {
      expression: `(() => {
        if (document.readyState !== "complete") return false;
        const ids = ["ueditor_0", "ueditor_empty", "tinymce_frame", "form-frame", "outer-frame"];
        for (const id of ids) {
          const f = document.getElementById(id);
          if (!f || !f.contentDocument || f.contentDocument.readyState !== "complete") return false;
        }
        const outer = document.getElementById("outer-frame").contentDocument;
        const inner = outer.getElementById("inner-frame");
        if (!inner || !inner.contentDocument || inner.contentDocument.readyState !== "complete") return false;
        return inner.contentDocument.body && inner.contentDocument.body.isContentEditable;
      })()`,
      returnByValue: true,
    });
    if (readyRes?.result?.value === true) break;
    await new Promise((r) => setTimeout(r, 100));
  }

  return {
    client: { sendCdp },
    async stop() {
      try {
        ws.close();
      } catch {}
      if (proc.exitCode === null) {
        proc.kill("SIGTERM");
        await new Promise((resolve) => {
          const t = setTimeout(() => {
            try {
              proc.kill("SIGKILL");
            } catch {}
            resolve();
          }, 3000);
          proc.once("exit", () => {
            clearTimeout(t);
            resolve();
          });
        });
      }
      fs.rmSync(userDataDir, { recursive: true, force: true });
    },
  };
}

test("G6: generated DOM helper expressions pass Security Guard hygiene and C++ daemon routing", async (t) => {
  const expressions = [
    buildSnapshotExpression({ maxTextChars: 4000, maxElements: 60 }),
    buildTypeFocusExpression({
      selector: `#ueditor_0${FRAME_SELECTOR_DELIMITER}body`,
      clear: true,
    }),
    buildTypeFocusExpression({
      selector: `#outer-frame${FRAME_SELECTOR_DELIMITER}#inner-frame${FRAME_SELECTOR_DELIMITER}body`,
      clear: false,
    }),
    buildClickLocateExpression({
      selector: `#form-frame${FRAME_SELECTOR_DELIMITER}#inner-submit`,
    }),
    buildClickLocateExpression({ text: "Submit Frame" }),
  ];

  for (const expr of expressions) {
    const normalized = normalizePayloadForSensitiveCheck(expr);
    for (const forbidden of SENSITIVE_SUBSTRINGS) {
      assert.equal(
        normalized.includes(forbidden),
        false,
        `Expression must not contain security-guard blocked substring "${forbidden}"`
      );
    }
  }

  if (!fs.existsSync(DAEMON_BIN)) {
    t.skip("build/agent_kernel_daemon not built");
    return;
  }

  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "gador-rt-daemon-"));
  const socketPath = path.join(tmpDir, "kernel.sock");
  const daemon = await startCppDaemon(socketPath);
  t.after(async () => {
    await daemon.stop();
    fs.rmSync(tmpDir, { recursive: true, force: true });
  });

  const client = new AgentKernelClient({ socketPath });
  await client.connect();
  t.after(() => client.close());
  const space = await client.createSpace({ authMode: "private", name: "rt-guard" });
  const page = await client.openPage({ spaceId: space.spaceId, url: "https://example.com" });

  const snapshotTool = getTool("browser_snapshot");
  const typeTool = getTool("browser_type");
  const clickTool = getTool("browser_click");

  // None of these should trigger ERR_SENSITIVE_ACTION_REQUIRES_HUMAN or ERR_DOMAIN_DENIED.
  const snapRes = await snapshotTool.invoke(client, { pageId: page.pageId });
  assert.ok(snapRes, "browser_snapshot should pass C++ daemon security guard");

  const typeRes = await typeTool.invoke(client, {
    pageId: page.pageId,
    selector: `#ueditor_0${FRAME_SELECTOR_DELIMITER}body`,
    text: "hello",
    clear: true,
  });
  assert.equal(typeRes.typed, true);

  // C++ mock daemon returns canned {ok:true} for Runtime.evaluate (non-string value),
  // so browser_click will fail with ERR_INVALID_PARAMS rather than a security error.
  await assert.rejects(
    () =>
      clickTool.invoke(client, {
        pageId: page.pageId,
        selector: `#form-frame${FRAME_SELECTOR_DELIMITER}#inner-submit`,
      }),
    (err) => {
      assert.equal(err?.code, "ERR_INVALID_PARAMS");
      return true;
    }
  );
});

test("G1–G5: real Chromium E2E for UEditor, designMode, Quill, plaintext-only, nested iframe, click, redaction, and cross-origin isolation", async (t) => {
  const chromiumBin = findChromiumBinary();
  if (!chromiumBin) {
    t.skip("No local Chromium binary found for real-browser E2E");
    return;
  }

  const fixtures = await startFixtureServers();
  const browser = await launchChromiumCdp(chromiumBin, fixtures.url);
  t.after(async () => {
    await browser.stop();
    await fixtures.stop();
  });

  const { client } = browser;
  const pageId = "e2e-page-1";
  const snapshotTool = getTool("browser_snapshot");
  const typeTool = getTool("browser_type");
  const clickTool = getTool("browser_click");

  const snap = await snapshotTool.invoke(client, {
    pageId,
    maxElements: 100,
    maxTextChars: 4000,
  });

  assert.equal(snap.title, "Rich Text & Iframe Fixture");
  assert.ok(Array.isArray(snap.elements) && snap.elements.length > 0);

  const bySelector = new Map(snap.elements.map((e) => [e.selector, e]));

  // G1: UEditor iframe body exposed; hidden & 0x0 textareas filtered out; empty body uses host iframe rect.
  const ueEl = bySelector.get("#ueditor_0 >>> body");
  assert.ok(ueEl, "Expected #ueditor_0 >>> body in snapshot");
  assert.equal(ueEl.editable, true);
  assert.equal(ueEl.type, "contenteditable");
  assert.equal(ueEl.frame, "#ueditor_0");
  assert.ok(ueEl.rect.w > 0 && ueEl.rect.h > 0, "UEditor rect should be non-zero");

  const ueEmptyEl = bySelector.get("#ueditor_empty >>> body");
  assert.ok(ueEmptyEl, "Expected #ueditor_empty >>> body in snapshot (host rect fallback)");
  assert.equal(ueEmptyEl.editable, true);
  assert.ok(ueEmptyEl.rect.w >= 300 && ueEmptyEl.rect.h >= 80);

  assert.equal(bySelector.has("#ue-hidden"), false, "display:none textarea must not appear");
  assert.equal(bySelector.has("#ue-zero"), false, "0x0 textarea must not appear");

  // G2: designMode, Quill (without nested child spam), plaintext-only, form iframe, depth-2 nested iframe.
  const dmEl = bySelector.get("#tinymce_frame >>> body");
  assert.ok(dmEl, "Expected designMode iframe #tinymce_frame >>> body");
  assert.equal(dmEl.editable, true);
  assert.equal(dmEl.type, "contenteditable");

  const quillEl = bySelector.get("#quill-editor");
  assert.ok(quillEl, "Expected top-level #quill-editor");
  assert.equal(quillEl.editable, true);
  assert.equal(
    bySelector.has("#nested-textbox"),
    false,
    "Nested [role=textbox] inside contenteditable must not spam snapshot"
  );

  const plainEl = bySelector.get("#plain-editor");
  assert.ok(plainEl, "Expected plaintext-only #plain-editor");
  assert.equal(plainEl.editable, true);

  const formInputEl = bySelector.get("#form-frame >>> #inner-input");
  assert.ok(formInputEl, "Expected #form-frame >>> #inner-input");
  assert.equal(formInputEl.type, "text");
  assert.equal(formInputEl.editable, undefined);

  const formBtnEl = bySelector.get("#form-frame >>> #inner-submit");
  assert.ok(formBtnEl, "Expected #form-frame >>> #inner-submit");

  const nestedEl = bySelector.get("#outer-frame >>> #inner-frame >>> body");
  assert.ok(nestedEl, "Expected depth-2 nested iframe #outer-frame >>> #inner-frame >>> body");
  assert.equal(nestedEl.editable, true);
  assert.equal(nestedEl.frame, "#outer-frame >>> #inner-frame");

  // G5 (part 1): Cross-origin iframe skipped; password value redacted.
  const xoriginEntries = snap.elements.filter((e) =>
    String(e.selector).includes("xorigin-frame")
  );
  assert.equal(xoriginEntries.length, 0, "Cross-origin iframe must produce zero elements");

  const passEl = bySelector.get("#form-frame >>> #inner-pass");
  assert.ok(passEl, "Expected password input inside same-origin iframe");
  assert.equal(passEl.sensitive, true);
  assert.equal(passEl.text, "Secret Pin");
  assert.equal(bySelector.get("#form-frame >>> #unlabelled").text, "",
    "a field value must not be used as its label");
  assert.equal(passEl.text.includes("s3cr3t!"), false, "Password value must never leak");

  // G3: browser_type across all rich-text & iframe form editors using snapshot selectors directly.
  await typeTool.invoke(client, {
    pageId,
    selector: ueEl.selector,
    text: "超星作业答案 Hello",
    clear: true,
  });
  await typeTool.invoke(client, {
    pageId,
    selector: ueEl.selector,
    text: " 追加内容",
    clear: false,
  });

  await typeTool.invoke(client, {
    pageId,
    selector: dmEl.selector,
    text: "DesignMode 中文内容",
    clear: true,
  });

  await typeTool.invoke(client, {
    pageId,
    selector: quillEl.selector,
    text: "Quill rich text",
    clear: true,
  });

  await typeTool.invoke(client, {
    pageId,
    selector: plainEl.selector,
    text: "Plaintext replaced",
    clear: true,
  });

  await typeTool.invoke(client, {
    pageId,
    selector: nestedEl.selector,
    text: "Depth-2 nested text",
    clear: true,
  });

  await typeTool.invoke(client, {
    pageId,
    selector: formInputEl.selector,
    text: "new-form-value",
    clear: true,
  });

  const verifyDom = await client.sendCdp(pageId, "Runtime.evaluate", {
    expression: `JSON.stringify({
      ueText: document.getElementById("ueditor_0").contentDocument.body.innerText.trim(),
      ueInputs: document.getElementById("ueditor_0").contentWindow.__inputCount,
      dmText: document.getElementById("tinymce_frame").contentDocument.body.innerText.trim(),
      dmInputs: document.getElementById("tinymce_frame").contentWindow.__dmInputCount,
      quillText: document.getElementById("quill-editor").innerText.trim(),
      plainText: document.getElementById("plain-editor").innerText.trim(),
      nestedText: document.getElementById("outer-frame").contentDocument.getElementById("inner-frame").contentDocument.body.innerText.trim(),
      formVal: document.getElementById("form-frame").contentDocument.getElementById("inner-input").value,
      formInputs: document.getElementById("form-frame").contentDocument.defaultView.__inputEvents
    })`,
    returnByValue: true,
  });
  const domState = JSON.parse(verifyDom.result.value);

  assert.equal(domState.ueText, "超星作业答案 Hello 追加内容");
  assert.ok(domState.ueInputs >= 1, "UEditor input event should fire");
  assert.equal(domState.dmText, "DesignMode 中文内容");
  assert.ok(domState.dmInputs >= 1, "designMode input event should fire");
  assert.equal(domState.quillText, "Quill rich text");
  assert.equal(domState.plainText, "Plaintext replaced");
  assert.equal(domState.nestedText, "Depth-2 nested text");
  assert.equal(domState.formVal, "new-form-value");
  assert.ok(domState.formInputs >= 1, "Form input event should fire");

  // G4: browser_click by >>> selector and by visible text inside same-origin iframe.
  await clickTool.invoke(client, { pageId, selector: formBtnEl.selector });
  await clickTool.invoke(client, { pageId, text: "Submit Frame" });

  const clickRes = await client.sendCdp(pageId, "Runtime.evaluate", {
    expression: `document.getElementById("form-frame").contentWindow.__submitClicks`,
    returnByValue: true,
  });
  assert.equal(clickRes.result.value, 2, "Iframe button should receive both selector and text clicks");

  // G5 (part 2): Cross-origin browser_type and browser_click return clear ERR_INVALID_PARAMS.
  await assert.rejects(
    () =>
      typeTool.invoke(client, {
        pageId,
        selector: "#xorigin-frame >>> body",
        text: "should-fail",
      }),
    (err) => {
      assert.equal(err?.code, "ERR_INVALID_PARAMS");
      assert.match(err.message, /cross-origin/i);
      return true;
    }
  );
  await assert.rejects(
    () =>
      clickTool.invoke(client, {
        pageId,
        selector: "#xorigin-frame >>> #xorigin-btn",
      }),
    (err) => {
      assert.equal(err?.code, "ERR_INVALID_PARAMS");
      assert.match(err.message, /cross-origin/i);
      return true;
    }
  );
});

test("browser_snapshot propagates access denials and never evaluates on restricted pages", async () => {
  const tool = getTool("browser_snapshot");
  for (const policy of ["read_only", "confirm", undefined]) {
    for (const textExcerpt of ["", "Heading"]) {
      const builtin = { builtinReadOnly: true, title: "Only", url: "https://example.org/", elements: [], textExcerpt };
      const client = {
        async call(method) {
          if (method === "page.snapshot") return builtin;
          assert.equal(method, "egress.get_policy");
          if (!policy) throw new Error("unavailable policy");
          return { writePolicy: policy };
        },
        async sendCdp() { assert.fail("restricted snapshot must not run CDP"); },
      };
      assert.deepEqual(await tool.invoke(client, { pageId: "restricted" }), builtin);
    }
  }
  for (const code of ["ERR_HUMAN_IN_CONTROL", "ERR_PAGE_LOCKED_BY_OTHER_AGENT", "ERR_TARGET_OUT_OF_SCOPE"]) {
    const client = {
      async call() { throw Object.assign(new Error("denied"), { code }); },
      async sendCdp() { assert.fail("a rejected snapshot cannot fall through to CDP"); },
    };
    await assert.rejects(tool.invoke(client, { pageId: "blocked" }), { code });
  }
});

if (process.env.AGENT_KERNEL_SOCKET) {
  async function livePage(t) {
    const client = new AgentKernelClient({ socketPath: process.env.AGENT_KERNEL_SOCKET });
    await client.connect();
    let spaceId;
    t.after(async () => {
      try { if (spaceId) await client.closeSpace(spaceId); }
      finally { await client.close(); }
    });
    await client.capabilities();
    ({ spaceId } = await client.createSpace({ name: "snapshot-qa", authMode: "private" }));
    return { client, spaceId, invoke: (name, args) => getTool(name).invoke(client, args) };
  }

  test("MCP first snapshot waits for slow local documents without resending navigation", async (t) => {
    const loads = [];
    const server = http.createServer((req, res) => {
      if (req.url === "/favicon.ico") return res.writeHead(204).end();
      loads.push(req.url);
      setTimeout(() => {
        res.writeHead(200, { "Content-Type": "text/html", "Cache-Control": "no-store" });
        res.end("<title>Loaded " + req.url + "</title><button>Ready</button>");
      }, 650);
    });
    const port = await listenServer(server, "127.0.0.1");
    t.after(() => closeServer(server));
    const { spaceId, invoke } = await livePage(t);
    let pageId;
    for (const [route, method] of [["/new", "browser_navigate"], ["/next", "browser_navigate"], ["/open", "page_open"]]) {
      const target = "http://127.0.0.1:" + port + route;
      const opened = await invoke(method, { spaceId, url: target, ...(route === "/next" ? { pageId } : {}) });
      pageId = opened.pageId;
      const snap = await invoke("browser_snapshot", { pageId });
      assert.equal(snap.title, "Loaded " + route);
      assert.equal(snap.elements[0].text, "Ready");
    }
    assert.deepEqual(loads, ["/new", "/next", "/open"]);
  });

  test("MCP with a real built-in snapshot includes same-origin forms and nested editors, not foreign or secret values", async (t) => {
    const fixture = await startFixtureServers();
    t.after(() => fixture.stop());
    const { client, spaceId, invoke } = await livePage(t);
    const { pageId } = await invoke("page_open", { spaceId, url: fixture.url });
    assert.ok((await invoke("browser_wait_for", { pageId, selector: "#form-frame" })).matched);
    const actual = await invoke("browser_snapshot", { pageId });
    const controls = new Map(actual.elements.map(el => [el.selector, el]));
    assert.ok(controls.has("#form-frame >>> #inner-input"));
    assert.ok(controls.has("#form-frame >>> #inner-submit"));
    assert.equal(controls.get("#outer-frame >>> #inner-frame >>> body")?.editable, true);
    assert.equal(controls.get("#form-frame >>> #inner-pass")?.sensitive, true);
    assert.ok(controls.has("#form-frame >>> #unlabelled"));
    assert.doesNotMatch(JSON.stringify(actual), /s3cr3t!|cross-origin-secret|xorigin-btn|Cross Button|private-draft/);
    const limited = await invoke("browser_snapshot", { pageId, maxElements: 10 });
    assert.ok(limited.elements.length <= 10);
    for (const writePolicy of ["read_only", "confirm"]) {
      await client.setEgressPolicy({ spaceId, writePolicy });
      const restricted = await invoke("browser_snapshot", { pageId });
      assert.equal(restricted.builtinReadOnly, true);
      assert.ok(!restricted.elements.some(el => el.frame));
    }
  });
}
