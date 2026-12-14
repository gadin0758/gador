#!/usr/bin/env node
/**
 * Exp-2 统一「3 页」本地回环基准测试页服务器 (127.0.0.1:0)
 *
 * 提供 3 个核心测试路由：
 * 1. /auth : 登录态页（POST /api/login 写入 HttpOnly session cookie 与持久 cookie，
 *            写入 localStorage/sessionStorage，提供 /api/check-cookies 校验服务端收到的 Cookie 头）。
 * 2. /live : 实时长连接页（GET /sse 每 250ms 推送递增 seq，每 500ms 递增 window.__memCounter
 *            并更新可见 DOM 触发合成器重绘，含 #inc-btn 点击 +10）。
 * 3. /form : 交互表单 + 密码围栏页（body 高度 2400px，滚动到 scrollY=650，
 *            含 #draft 文本输入框与 #secret-pw 密码框用于触发内核密码围栏）。
 */

import http from "node:http";
import { fileURLToPath } from "node:url";

const AUTH_PAGE_HTML = `<!doctype html>
<html lang="zh-CN">
<head>
  <meta charset="utf-8" />
  <title>Exp-2 /auth - Login & Storage State</title>
  <style>
    * { box-sizing: border-box; margin: 0; padding: 0; }
    body {
      width: 1280px;
      height: 800px;
      background: #0f172a;
      color: #f8fafc;
      font-family: system-ui, -apple-system, sans-serif;
      padding: 36px;
    }
    .panel {
      background: #1e293b;
      border: 1px solid #334155;
      border-radius: 12px;
      padding: 24px;
      display: flex;
      flex-direction: column;
      gap: 14px;
    }
    h1 { font-size: 24px; color: #38bdf8; }
    .row { font-size: 16px; color: #e2e8f0; }
    code { color: #34d399; }
  </style>
</head>
<body>
  <div class="panel">
    <h1>Exp-2 /auth 登录态与持久化校验页</h1>
    <div class="row">bootId: <code id="boot-id">init</code></div>
    <div class="row">loginStatus: <code id="login-status">pending</code></div>
    <div class="row">localStorage.auth_ls: <code id="ls-val">-</code></div>
    <div class="row">sessionStorage.auth_ss: <code id="ss-val">-</code></div>
  </div>
  <script>
    window.__bootId = "auth_" + Math.random().toString(36).slice(2);
    window.__authReady = false;
    document.getElementById("boot-id").textContent = window.__bootId;

    localStorage.setItem("auth_ls", "ls_ok");
    sessionStorage.setItem("auth_ss", "ss_ok");
    document.getElementById("ls-val").textContent = localStorage.getItem("auth_ls");
    document.getElementById("ss-val").textContent = sessionStorage.getItem("auth_ss");

    fetch("/api/login", { method: "POST", credentials: "same-origin" })
      .then((r) => r.json())
      .then((d) => {
        window.__authReady = Boolean(d && d.ok);
        document.getElementById("login-status").textContent = window.__authReady ? "logged_in" : "failed";
      })
      .catch((err) => {
        document.getElementById("login-status").textContent = "err:" + String(err);
      });

    window.__authState = async function () {
      const res = await fetch("/api/check-cookies", { credentials: "same-origin", cache: "no-store" });
      const data = await res.json();
      return {
        bootId: window.__bootId,
        authReady: window.__authReady,
        localStorage: localStorage.getItem("auth_ls"),
        sessionStorage: sessionStorage.getItem("auth_ss"),
        cookieHeader: data.cookie || "",
        hasHttpOnly: Boolean(data.hasHttpOnly),
        hasPersist: Boolean(data.hasPersist),
      };
    };
  </script>
</body>
</html>
`;

const LIVE_PAGE_HTML = `<!doctype html>
<html lang="zh-CN">
<head>
  <meta charset="utf-8" />
  <title>Exp-2 /live - Realtime SSE & Screencast Target</title>
  <style>
    * { box-sizing: border-box; margin: 0; padding: 0; }
    html, body {
      width: 1280px;
      height: 800px;
      overflow: hidden;
      background: #0f172a;
      color: #f8fafc;
      font-family: system-ui, -apple-system, sans-serif;
    }
    .container {
      padding: 32px;
      display: flex;
      flex-direction: column;
      gap: 20px;
      width: 1200px;
    }
    .header {
      display: flex;
      align-items: center;
      justify-content: space-between;
      padding: 16px 24px;
      background: #1e293b;
      border: 2px solid #334155;
      border-radius: 10px;
    }
    .pulse-bar-wrap {
      width: 100%;
      height: 28px;
      background: #1e293b;
      border-radius: 6px;
      overflow: hidden;
      border: 1px solid #475569;
    }
    #pulse-bar {
      height: 100%;
      width: 10%;
      background: #38bdf8;
    }
    .metrics {
      display: grid;
      grid-template-columns: repeat(3, 1fr);
      gap: 16px;
    }
    .card {
      padding: 18px 22px;
      background: #1e293b;
      border: 1px solid #334155;
      border-radius: 10px;
    }
    .label { font-size: 13px; color: #94a3b8; margin-bottom: 6px; }
    .value { font-size: 28px; font-weight: 700; font-variant-numeric: tabular-nums; color: #e2e8f0; }
    .controls {
      display: flex;
      align-items: center;
      gap: 24px;
      padding: 24px;
      background: #1e293b;
      border: 1px solid #334155;
      border-radius: 10px;
    }
    #inc-btn {
      width: 260px;
      height: 60px;
      font-size: 18px;
      font-weight: 700;
      color: #0f172a;
      background: #22d3ee;
      border: none;
      border-radius: 8px;
      cursor: pointer;
    }
  </style>
</head>
<body>
  <div class="container">
    <div class="header">
      <div>
        <div class="label">EXP-2 /live REALTIME SSE + COMPOSITOR TARGET</div>
        <div id="boot-display" class="value">boot: init</div>
      </div>
      <div id="tick-badge" style="padding:10px 18px;border-radius:8px;background:#0284c7;font-weight:700;font-size:20px;">
        TICK #0
      </div>
    </div>

    <div class="pulse-bar-wrap">
      <div id="pulse-bar"></div>
    </div>

    <div class="metrics">
      <div class="card">
        <div class="label">window.__memCounter (+1 / 500ms, +10 / click)</div>
        <div id="counter-display" class="value">0</div>
      </div>
      <div class="card">
        <div class="label">window.__sseCount (250ms SSE)</div>
        <div id="sse-display" class="value">0</div>
      </div>
      <div class="card">
        <div class="label">window.__clickCount / SSE State</div>
        <div id="click-display" class="value">0 / init</div>
      </div>
    </div>

    <div class="controls">
      <button id="inc-btn" type="button">Add +10 Counter</button>
    </div>
  </div>

  <script>
    window.__bootId = "live_" + Math.random().toString(36).slice(2);
    window.__memCounter = 0;
    window.__clickCount = 0;
    window.__sseCount = 0;
    window.__sseLastSeq = 0;
    window.__sseConnected = false;
    window.__sseDisconnects = 0;

    const bootEl = document.getElementById("boot-display");
    const counterEl = document.getElementById("counter-display");
    const sseEl = document.getElementById("sse-display");
    const clickEl = document.getElementById("click-display");
    const badgeEl = document.getElementById("tick-badge");
    const pulseEl = document.getElementById("pulse-bar");
    const btnEl = document.getElementById("inc-btn");
    const PALETTE = ["#38bdf8", "#34d399", "#f59e0b", "#a78bfa", "#f472b6"];

    function renderDom() {
      bootEl.textContent = "bootId: " + window.__bootId;
      counterEl.textContent = String(window.__memCounter);
      sseEl.textContent = String(window.__sseCount);
      clickEl.textContent = window.__clickCount + " / " + (window.__sseConnected ? "OPEN" : "CLOSED");
      badgeEl.textContent = "MEM " + window.__memCounter + " | SSE " + window.__sseCount;
      const step = (window.__memCounter + window.__sseCount) % 10;
      pulseEl.style.width = (10 + step * 9) + "%";
      pulseEl.style.background = PALETTE[window.__memCounter % PALETTE.length];
      badgeEl.style.background = PALETTE[(window.__memCounter + 2) % PALETTE.length];
      badgeEl.style.color = "#0f172a";
    }

    btnEl.addEventListener("click", () => {
      window.__memCounter += 10;
      window.__clickCount += 1;
      renderDom();
    });

    setInterval(() => {
      window.__memCounter += 1;
      renderDom();
    }, 500);

    const es = new EventSource("/sse");
    es.onopen = () => {
      window.__sseConnected = true;
      renderDom();
    };
    es.onerror = () => {
      if (window.__sseConnected) {
        window.__sseDisconnects += 1;
      }
      window.__sseConnected = false;
      renderDom();
    };
    es.onmessage = (ev) => {
      try {
        const msg = JSON.parse(ev.data);
        window.__sseConnected = true;
        window.__sseCount += 1;
        window.__sseLastSeq = Number(msg.seq || 0);
        renderDom();
      } catch {}
    };

    function rectToPlain(el) {
      const r = el.getBoundingClientRect();
      return {
        x: r.x,
        y: r.y,
        width: r.width,
        height: r.height,
        centerX: Math.round(r.x + r.width / 2),
        centerY: Math.round(r.y + r.height / 2),
      };
    }

    window.__liveState = function () {
      return {
        bootId: window.__bootId,
        memCounter: window.__memCounter,
        clickCount: window.__clickCount,
        sseCount: window.__sseCount,
        sseLastSeq: window.__sseLastSeq,
        sseConnected: window.__sseConnected,
        sseDisconnects: window.__sseDisconnects,
        btnRect: rectToPlain(btnEl),
      };
    };

    renderDom();
  </script>
</body>
</html>
`;

const FORM_PAGE_HTML = `<!doctype html>
<html lang="zh-CN">
<head>
  <meta charset="utf-8" />
  <title>Exp-2 /form - Draft Input & Password Guard</title>
  <style>
    * { box-sizing: border-box; margin: 0; padding: 0; }
    body {
      width: 1280px;
      min-height: 2400px;
      height: 2400px;
      background: #0f172a;
      color: #f8fafc;
      font-family: system-ui, -apple-system, sans-serif;
      position: relative;
    }
    .top-spacer {
      height: 700px;
      padding: 36px;
      border-bottom: 2px dashed #334155;
      color: #64748b;
    }
    .form-section {
      padding: 36px;
      display: flex;
      flex-direction: column;
      gap: 20px;
      width: 960px;
      background: #1e293b;
      border: 2px solid #334155;
      border-radius: 12px;
      margin: 24px 36px;
    }
    .header-row {
      display: flex;
      justify-content: space-between;
      align-items: center;
    }
    .field {
      display: flex;
      flex-direction: column;
      gap: 8px;
    }
    label { font-size: 14px; color: #94a3b8; }
    input {
      width: 520px;
      height: 54px;
      padding: 0 16px;
      font-size: 18px;
      color: #f8fafc;
      background: #0f172a;
      border: 2px solid #64748b;
      border-radius: 8px;
      outline: none;
    }
    input:focus { border-color: #38bdf8; }
    #form-pulse {
      padding: 8px 14px;
      border-radius: 6px;
      background: #0284c7;
      font-weight: 700;
      font-size: 14px;
      font-variant-numeric: tabular-nums;
    }
  </style>
</head>
<body>
  <div class="top-spacer">
    <h2>Top Spacer (height 700px) — Scroll down to y=650 for interactive form</h2>
  </div>

  <div class="form-section">
    <div class="header-row">
      <div>
        <h2>Exp-2 /form 交互表单与密码围栏测试页</h2>
        <div style="font-size:13px;color:#94a3b8;">bootId: <span id="boot-id">init</span></div>
      </div>
      <div id="form-pulse">FORM TICK #0</div>
    </div>

    <div class="field">
      <label for="draft">中文草稿输入框 (#draft)</label>
      <input id="draft" type="text" autocomplete="off" spellcheck="false" placeholder="请输入中文草稿..." />
    </div>

    <div class="field">
      <label for="secret-pw">密码安全围栏测试框 (#secret-pw)</label>
      <input id="secret-pw" type="password" autocomplete="off" placeholder="Password Guard Target" />
    </div>
  </div>

  <script>
    window.__bootId = "form_" + Math.random().toString(36).slice(2);
    window.__formTick = 0;
    document.getElementById("boot-id").textContent = window.__bootId;

    const draftEl = document.getElementById("draft");
    const pwEl = document.getElementById("secret-pw");
    const pulseEl = document.getElementById("form-pulse");
    const COLORS = ["#0284c7", "#059669", "#d97706", "#7c3aed"];

    window.scrollTo(0, 650);

    // 模拟人工在 USER_ACTIVE 下处理完密码框并失焦，使后续轮次在 takeover.release 后可继续采样
    pwEl.addEventListener("focus", () => {
      setTimeout(() => {
        if (document.activeElement === pwEl) {
          pwEl.blur();
        }
      }, 600);
    });

    setInterval(() => {
      window.__formTick += 1;
      pulseEl.textContent = "FORM TICK #" + window.__formTick + " | Y=" + Math.round(window.scrollY);
      pulseEl.style.background = COLORS[window.__formTick % COLORS.length];
    }, 500);

    function rectToPlain(el) {
      const r = el.getBoundingClientRect();
      return {
        x: r.x,
        y: r.y,
        width: r.width,
        height: r.height,
        centerX: Math.round(r.x + r.width / 2),
        centerY: Math.round(r.y + r.height / 2),
      };
    }

    window.__formState = function () {
      return {
        bootId: window.__bootId,
        scrollY: Math.round(window.scrollY),
        bodyHeight: document.body.scrollHeight,
        draftValue: draftEl.value,
        passwordValue: pwEl.value,
        draftRect: rectToPlain(draftEl),
        passwordRect: rectToPlain(pwEl),
      };
    };
  </script>
</body>
</html>
`;

/**
 * 启动本地回环 3 页基准测试服务器
 * @param {number} [port=0] 监听端口，默认 0 自动分配
 */
export async function startTestPageServer(port = 0) {
  /** @type {Set<http.ServerResponse>} */
  const activeSseResponses = new Set();
  /** @type {Set<NodeJS.Timeout>} */
  const activeTimers = new Set();
  let sseSeq = 0;

  const server = http.createServer((req, res) => {
    const reqUrl = new URL(req.url || "/", "http://127.0.0.1");

    if (req.method === "GET" && reqUrl.pathname === "/auth") {
      res.writeHead(200, {
        "Content-Type": "text/html; charset=utf-8",
        "Cache-Control": "no-store",
      });
      res.end(AUTH_PAGE_HTML);
      return;
    }

    if (req.method === "POST" && reqUrl.pathname === "/api/login") {
      res.writeHead(200, {
        "Content-Type": "application/json; charset=utf-8",
        "Cache-Control": "no-store",
        "Set-Cookie": [
          "exp_httponly_sess=tok_987; HttpOnly; Path=/; SameSite=Lax",
          "exp_persist=v1; Max-Age=86400; Path=/; SameSite=Lax",
        ],
      });
      res.end(JSON.stringify({ ok: true }));
      return;
    }

    if (req.method === "GET" && reqUrl.pathname === "/api/check-cookies") {
      const cookie = String(req.headers.cookie || "");
      res.writeHead(200, {
        "Content-Type": "application/json; charset=utf-8",
        "Cache-Control": "no-store",
      });
      res.end(
        JSON.stringify({
          cookie,
          hasHttpOnly: cookie.includes("exp_httponly_sess=tok_987"),
          hasPersist: cookie.includes("exp_persist=v1"),
        })
      );
      return;
    }

    if (req.method === "GET" && (reqUrl.pathname === "/live" || reqUrl.pathname === "/")) {
      res.writeHead(200, {
        "Content-Type": "text/html; charset=utf-8",
        "Cache-Control": "no-store",
      });
      res.end(LIVE_PAGE_HTML);
      return;
    }

    if (req.method === "GET" && reqUrl.pathname === "/sse") {
      res.writeHead(200, {
        "Content-Type": "text/event-stream",
        "Cache-Control": "no-cache, no-transform",
        Connection: "keep-alive",
        "X-Accel-Buffering": "no",
      });
      res.socket?.setNoDelay?.(true);
      activeSseResponses.add(res);

      const pushTick = () => {
        if (res.writableEnded || res.destroyed) return;
        const seq = ++sseSeq;
        res.write(`data: ${JSON.stringify({ seq, ts: Date.now() })}\n\n`);
      };

      pushTick();
      const timer = setInterval(pushTick, 250);
      activeTimers.add(timer);

      const cleanup = () => {
        clearInterval(timer);
        activeTimers.delete(timer);
        activeSseResponses.delete(res);
      };
      req.once("close", cleanup);
      res.once("error", cleanup);
      return;
    }

    if (req.method === "GET" && reqUrl.pathname === "/form") {
      res.writeHead(200, {
        "Content-Type": "text/html; charset=utf-8",
        "Cache-Control": "no-store",
      });
      res.end(FORM_PAGE_HTML);
      return;
    }

    if (req.method === "GET" && reqUrl.pathname === "/healthz") {
      res.writeHead(200, { "Content-Type": "application/json" });
      res.end(JSON.stringify({ ok: true }));
      return;
    }

    res.writeHead(404, { "Content-Type": "text/plain" });
    res.end("Not Found");
  });

  await new Promise((resolve, reject) => {
    server.once("error", reject);
    server.listen(port, "127.0.0.1", resolve);
  });

  const addr = server.address();
  const actualPort = typeof addr === "object" && addr ? addr.port : port;
  const baseUrl = `http://127.0.0.1:${actualPort}`;

  return {
    server,
    port: actualPort,
    baseUrl,
    url: `${baseUrl}/live`,
    routes: {
      auth: `${baseUrl}/auth`,
      live: `${baseUrl}/live`,
      form: `${baseUrl}/form`,
    },
    async close() {
      for (const timer of activeTimers) {
        clearInterval(timer);
      }
      activeTimers.clear();

      for (const res of activeSseResponses) {
        try {
          res.end();
          res.destroy();
        } catch {}
      }
      activeSseResponses.clear();

      server.closeAllConnections?.();
      await Promise.race([
        new Promise((resolve) => server.close(() => resolve())),
        new Promise((resolve) => setTimeout(resolve, 1000)),
      ]);
    },
  };
}

// 支持直接通过 CLI 独立运行
if (process.argv[1] && fileURLToPath(import.meta.url) === process.argv[1]) {
  const portIdx = process.argv.indexOf("--port");
  const requestedPort = portIdx >= 0 ? Number(process.argv[portIdx + 1] || 0) : 0;
  const srv = await startTestPageServer(requestedPort);
  process.stdout.write(
    JSON.stringify({ ready: true, baseUrl: srv.baseUrl, routes: srv.routes, pid: process.pid }) + "\n"
  );
  const stop = async () => {
    await srv.close();
    process.exit(0);
  };
  process.once("SIGTERM", stop);
  process.once("SIGINT", stop);
}
