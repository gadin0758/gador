import assert from "node:assert/strict";
import fs from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import { execFileSync } from "node:child_process";
import { AgentKernelClient } from "../../clients/protocol/client.mjs";
import {
  BackendManager,
  collectProcessTreeMemory,
  collectSingleProcessMemory,
} from "./backend-manager.mjs";
import { ControlBroker } from "./broker.mjs";

const ROUNDS = 3;

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function getMtimeMsSafe(p) {
  try {
    return fs.statSync(p).mtimeMs;
  } catch {
    return null;
  }
}

function getSelfFdCount() {
  try {
    return fs.readdirSync("/proc/self/fd").length;
  } catch {
    return -1;
  }
}

/**
 * 本地 127.0.0.1:0 基准测试服务（与 Exp-2 同口径）：
 * - /api/login: 仅此接口下发一次 HttpOnly + 持久 Cookie
 * - /auth: 绝不下发 Set-Cookie，验证 Cookie 真实由快照恢复；承载 localStorage & sessionStorage
 * - /api/check-cookies: 回显服务端收到的 Cookie 头
 * - /live + /sse: 每 250ms 推送递增 seq，追踪 __bootId / __memCounter / __sseCount / __sseConnected
 * - /form: 高度 2400px，含文本草稿框 #draft 与密码框 #secret-pw
 */
function createTestServer() {
  const authHtml = `<!doctype html>
<html>
<head>
  <meta charset="utf-8" />
  <title>Exp4 Auth Page</title>
</head>
<body>
  <h1>Exp-4 Auth Page</h1>
</body>
</html>`;

  const liveHtml = `<!doctype html>
<html>
<head>
  <meta charset="utf-8" />
  <title>Exp4 Live SSE Page</title>
</head>
<body>
  <h1>Exp-4 Live SSE Page</h1>
  <div id="status">connecting</div>
  <script>
    window.__bootId = Math.random().toString(36).slice(2) + "-" + Date.now();
    window.__memCounter = 0;
    window.__sseCount = 0;
    window.__sseConnected = false;
    window.__lastSseSeq = 0;
    const es = new EventSource("/sse");
    es.onopen = () => {
      window.__sseConnected = true;
      document.getElementById("status").textContent = "open";
    };
    es.onmessage = (ev) => {
      window.__sseConnected = true;
      window.__sseCount++;
      try {
        const data = JSON.parse(ev.data);
        window.__lastSseSeq = data.seq;
      } catch {}
      document.getElementById("status").textContent = "count=" + window.__sseCount;
    };
    es.onerror = () => {
      window.__sseConnected = false;
    };
  </script>
</body>
</html>`;

  const formHtml = `<!doctype html>
<html>
<head>
  <meta charset="utf-8" />
  <title>Exp4 Form Page</title>
  <style>
    body { margin: 0; padding: 24px; height: 2400px; font-family: sans-serif; }
    input { display: block; margin: 12px 0; width: 320px; padding: 8px; font-size: 16px; }
  </style>
</head>
<body>
  <h1>Exp-4 Form &amp; Security Page</h1>
  <input id="draft" name="draft" type="text" value="" />
  <input id="secret-pw" name="secret-pw" type="password" value="" />
</body>
</html>`;

  const sockets = new Set();
  const sseClients = new Set();
  let sseSeq = 0;
  let loginCallCount = 0;

  const sseTimer = setInterval(() => {
    sseSeq++;
    const payload = `data: ${JSON.stringify({ seq: sseSeq })}\n\n`;
    for (const res of Array.from(sseClients)) {
      try {
        if (!res.writableEnded && !res.destroyed) {
          res.write(payload);
        } else {
          sseClients.delete(res);
        }
      } catch {
        sseClients.delete(res);
      }
    }
  }, 250);

  const server = http.createServer((req, res) => {
    const reqUrl = new URL(req.url || "/", "http://127.0.0.1");

    if (reqUrl.pathname === "/api/login") {
      loginCallCount++;
      res.writeHead(200, {
        "Content-Type": "application/json",
        "Set-Cookie": [
          "exp_httponly_sess=tok_987; Path=/; HttpOnly; SameSite=Lax",
          "exp_persist=v1; Path=/; Max-Age=86400; SameSite=Lax",
        ],
      });
      res.end(JSON.stringify({ ok: true, loginCallCount }));
      return;
    }

    if (reqUrl.pathname === "/auth") {
      // 严禁在 GET /auth 下发 Set-Cookie，以杜绝测试假阳性
      res.writeHead(200, { "Content-Type": "text/html; charset=utf-8" });
      res.end(authHtml);
      return;
    }

    if (reqUrl.pathname === "/api/check-cookies") {
      res.writeHead(200, { "Content-Type": "application/json" });
      res.end(JSON.stringify({ cookieHeader: req.headers.cookie || "" }));
      return;
    }

    if (reqUrl.pathname === "/live") {
      res.writeHead(200, { "Content-Type": "text/html; charset=utf-8" });
      res.end(liveHtml);
      return;
    }

    if (reqUrl.pathname === "/sse") {
      res.writeHead(200, {
        "Content-Type": "text/event-stream",
        "Cache-Control": "no-cache",
        Connection: "keep-alive",
      });
      sseSeq++;
      res.write(`data: ${JSON.stringify({ seq: sseSeq })}\n\n`);
      sseClients.add(res);
      req.on("close", () => {
        sseClients.delete(res);
      });
      return;
    }

    if (reqUrl.pathname === "/form") {
      res.writeHead(200, { "Content-Type": "text/html; charset=utf-8" });
      res.end(formHtml);
      return;
    }

    res.writeHead(404);
    res.end("not found");
  });

  server.on("connection", (sock) => {
    sockets.add(sock);
    sock.on("close", () => sockets.delete(sock));
  });

  const close = () =>
    new Promise((resolve) => {
      clearInterval(sseTimer);
      for (const res of Array.from(sseClients)) {
        try {
          res.end();
        } catch {}
      }
      sseClients.clear();
      for (const sock of Array.from(sockets)) {
        try {
          sock.destroy();
        } catch {}
      }
      sockets.clear();
      server.close(() => resolve());
    });

  return new Promise((resolve, reject) => {
    server.once("error", reject);
    server.listen(0, "127.0.0.1", () => {
      const addr = server.address();
      resolve({
        server,
        port: addr.port,
        baseUrl: `http://127.0.0.1:${addr.port}`,
        getLoginCallCount: () => loginCallCount,
        close,
      });
    });
  });
}

async function evalJs(client, pageId, expression, awaitPromise = false) {
  const res = await client.sendCdp(pageId, "Runtime.evaluate", {
    expression,
    returnByValue: true,
    awaitPromise,
  });
  if (res?.exceptionDetails) {
    throw new Error(
      `Runtime.evaluate exception: ${JSON.stringify(res.exceptionDetails)}`
    );
  }
  return res?.result?.value;
}

async function waitForPageLoaded(client, pageId, expectedUrl, timeoutMs = 10000) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    try {
      const info = await evalJs(
        client,
        pageId,
        `({ readyState: document.readyState, href: location.href })`
      );
      if (info?.readyState === "complete" && info?.href === expectedUrl) {
        return true;
      }
    } catch {}
    await sleep(50);
  }
  return false;
}

async function inspectAuthPage(client, pageId) {
  return evalJs(
    client,
    pageId,
    `(async () => {
      const resp = await fetch("/api/check-cookies", { credentials: "include" });
      const cookieCheck = await resp.json();
      return {
        url: location.href,
        title: document.title,
        cookieHeader: cookieCheck.cookieHeader,
        authLs: localStorage.getItem("auth_ls"),
        authSs: sessionStorage.getItem("auth_ss"),
      };
    })()`,
    true
  );
}

async function inspectLivePage(client, pageId) {
  return evalJs(
    client,
    pageId,
    `({
      url: location.href,
      bootId: window.__bootId,
      memCounter: window.__memCounter,
      sseCount: window.__sseCount,
      sseConnected: window.__sseConnected,
      lastSseSeq: window.__lastSseSeq,
    })`
  );
}

async function waitForLiveSseIncrement(client, pageId, minCount = 2, timeoutMs = 5000) {
  const deadline = Date.now() + timeoutMs;
  let last = null;
  while (Date.now() < deadline) {
    last = await inspectLivePage(client, pageId);
    if (last?.sseConnected && last?.sseCount >= minCount) {
      return last;
    }
    await sleep(150);
  }
  return last;
}

async function inspectFormPage(client, pageId) {
  return evalJs(
    client,
    pageId,
    `({
      url: location.href,
      draftValue: document.getElementById("draft")?.value ?? null,
      passwordValue: document.getElementById("secret-pw")?.value ?? null,
      scrollY: Math.round(window.scrollY),
    })`
  );
}

function findLeftoverProcesses(runDir) {
  try {
    const out = execFileSync("ps", ["-eo", "pid,args"], {
      encoding: "utf8",
    });
    return out
      .split("\n")
      .filter((line) => line.includes(runDir) && !line.includes("ps -eo"))
      .map((line) => line.trim());
  } catch {
    return [];
  }
}

async function verifyMultiAgentAndSecurity({
  agentA,
  agentB,
  untrusted,
  regB,
  spaceId,
  pageIds,
  phaseLabel,
}) {
  // 1. agentA 可见全部 3 个逻辑页面
  const listA = await agentA.listPages(spaceId);
  const idsA = (listA?.pages || []).map((p) => p.pageId);
  for (const pid of pageIds) {
    assert.ok(
      idsA.includes(pid),
      `[${phaseLabel}] agentA missing logical pageId ${pid}; got ${JSON.stringify(idsA)}`
    );
  }

  // 2. agentB 不可见 agentA 的独占页
  const listB = await agentB.listPages(spaceId);
  const idsB = (listB?.pages || []).map((p) => p.pageId);
  const leakedToB = pageIds.filter((pid) => idsB.includes(pid));
  assert.equal(
    leakedToB.length,
    0,
    `[${phaseLabel}] agentB leaked agentA exclusive pages: ${JSON.stringify(leakedToB)}`
  );

  // 3. agentB 尝试直接 cdp.send 操作 agentA 独占页应被拒绝
  const cdpErrB = await agentB
    .sendCdp(pageIds[0], "Runtime.evaluate", {
      expression: "document.title",
      returnByValue: true,
    })
    .then(() => null)
    .catch((err) => err);
  assert.ok(
    cdpErrB !== null,
    `[${phaseLabel}] agentB should be rejected when operating on agentA exclusive page`
  );

  // 4. 未注册下游 untrusted 伪造 fromHost: true 尝试列出独占页应被剥离失效
  const listUntrusted = await untrusted.call("page.list", {
    spaceId,
    fromHost: true,
  });
  const idsUntrusted = (listUntrusted?.pages || []).map((p) => p.pageId);
  const leakedToUntrusted = pageIds.filter((pid) => idsUntrusted.includes(pid));
  assert.equal(
    leakedToUntrusted.length,
    0,
    `[${phaseLabel}] untrusted with forged fromHost:true saw exclusive pages: ${JSON.stringify(leakedToUntrusted)}`
  );

  // 5. 未注册下游 untrusted 伪造 fromHost: true 调用 host-only page.assign 应被拒绝
  const assignErr = await untrusted
    .call("page.assign", {
      pageId: pageIds[0],
      agentId: regB.agentId,
      fromHost: true,
    })
    .then(() => null)
    .catch((err) => err);
  assert.ok(
    assignErr !== null,
    `[${phaseLabel}] untrusted forged fromHost page.assign must be rejected`
  );

  return {
    agentACount: idsA.length,
    agentBVisibleCount: idsB.length,
    agentBCdpRejectedCode: cdpErrB.code || cdpErrB.message,
    untrustedVisibleCount: idsUntrusted.length,
    untrustedAssignRejectedCode: assignErr.code || assignErr.message,
  };
}

async function verifyThreePages({
  agentA,
  authPageId,
  livePageId,
  formPageId,
  urls,
  round,
  prevBootId,
  phaseLabel,
}) {
  // 1. /auth 核验
  const auth = await inspectAuthPage(agentA, authPageId);
  assert.equal(auth.url, urls.auth, `[${phaseLabel}] /auth url mismatch`);
  assert.ok(
    auth.cookieHeader.includes("exp_httponly_sess=tok_987"),
    `[${phaseLabel}] HttpOnly cookie missing: ${auth.cookieHeader}`
  );
  assert.ok(
    auth.cookieHeader.includes("exp_persist=v1"),
    `[${phaseLabel}] persistent cookie missing: ${auth.cookieHeader}`
  );
  assert.equal(
    auth.authLs,
    `ls_r${round}`,
    `[${phaseLabel}] localStorage.auth_ls rollback/mismatch: got ${auth.authLs}`
  );
  assert.equal(
    auth.authSs,
    "ss_ok",
    `[${phaseLabel}] sessionStorage.auth_ss mismatch: got ${auth.authSs}`
  );

  // 2. /live 核验（诚实观测：重载后 __bootId 变化、__memCounter 归 0、SSE 重连递增）
  const liveInitial = await inspectLivePage(agentA, livePageId);
  assert.equal(liveInitial.url, urls.live, `[${phaseLabel}] /live url mismatch`);
  assert.notEqual(
    liveInitial.bootId,
    prevBootId,
    `[${phaseLabel}] /live __bootId should change across backend reload`
  );
  assert.equal(
    liveInitial.memCounter,
    0,
    `[${phaseLabel}] /live __memCounter must honestly reset to 0, got ${liveInitial.memCounter}`
  );
  const liveAfterWait = await waitForLiveSseIncrement(agentA, livePageId, 2, 5000);
  assert.equal(
    liveAfterWait.sseConnected,
    true,
    `[${phaseLabel}] /live SSE did not reconnect`
  );
  assert.ok(
    liveAfterWait.sseCount >= 2,
    `[${phaseLabel}] /live SSE count did not increment after reconnect: ${liveAfterWait.sseCount}`
  );

  // 3. /form 核验（中文草稿 + scrollY=650 + password 框必须为空）
  const form = await inspectFormPage(agentA, formPageId);
  assert.equal(form.url, urls.form, `[${phaseLabel}] /form url mismatch`);
  assert.equal(
    form.draftValue,
    `中文草稿 Round${round}`,
    `[${phaseLabel}] /form draft mismatch: got ${form.draftValue}`
  );
  assert.ok(
    Math.abs(form.scrollY - 650) <= 2,
    `[${phaseLabel}] /form scrollY expected ~650, got ${form.scrollY}`
  );
  assert.equal(
    form.passwordValue,
    "",
    `[${phaseLabel}] SECURITY FAILURE: password input leaked non-empty value!`
  );

  return { auth, live: liveAfterWait, form };
}

function formatSummaryTable(report) {
  const lines = [];
  lines.push("");
  lines.push("=== Exp-4 Benchmark Summary (3 Pages x 3 Rounds Headless <-> Desktop) ===");
  lines.push(
    "| Round | H->D (ms) | D->H (ms) | Desktop PSS/RSS (MiB) | Headless PSS/RSS (MiB) | Broker PSS/RSS (MiB) | Broker FDs |"
  );
  lines.push(
    "| :---: | :---: | :---: | :---: | :---: | :---: | :---: |"
  );
  for (const r of report.rounds) {
    lines.push(
      `| R${r.round} | ${r.headlessToDesktop.durationMs} | ${r.desktopToHeadless.durationMs} | ${r.desktopMemory.pssMiB} / ${r.desktopMemory.rssMiB} | ${r.headlessMemory.pssMiB} / ${r.headlessMemory.rssMiB} | ${r.brokerAfterHeadless.pssMiB} / ${r.brokerAfterHeadless.rssMiB} | ${r.fdAfterDesktop} -> ${r.fdAfterHeadless} |`
    );
  }
  lines.push("");
  lines.push("=== Gates ===");
  for (const [k, v] of Object.entries(report.gates)) {
    lines.push(`- ${k}: ${v.pass ? "PASS" : "FAIL"}`);
  }
  lines.push("");
  return lines.join("\n");
}

async function main() {
  const runDir = `/tmp/gador-exp4-${process.pid}-${Date.now()}`;
  fs.mkdirSync(runDir, { recursive: true, mode: 0o700 });
  fs.chmodSync(runDir, 0o700);

  const userGadorConfigDir = path.join(os.homedir(), ".config", "gador");
  const userConfigMtimeBefore = getMtimeMsSafe(userGadorConfigDir);

  const backendManager = new BackendManager({ runDir });
  const broker = new ControlBroker({ runDir, backendManager });

  let testSrv = null;
  let agentA = null;
  let agentB = null;
  let untrusted = null;
  let cleanupPromise = null;

  // 复用同一个 cleanupPromise，防止 SIGINT/SIGTERM 与 finally 竞态打断清理
  const cleanup = () => {
    if (!cleanupPromise) {
      cleanupPromise = (async () => {
        for (const c of [agentA, agentB, untrusted]) {
          try {
            await c?.close();
          } catch {}
        }
        try {
          await broker.stop();
        } catch {}
        try {
          await backendManager.stop();
        } catch {}
        if (testSrv) {
          try {
            await testSrv.close();
          } catch {}
          testSrv = null;
        }
        try {
          fs.rmSync(runDir, { recursive: true, force: true });
        } catch {}
      })();
    }
    return cleanupPromise;
  };

  for (const sig of ["SIGINT", "SIGTERM"]) {
    process.on(sig, () => {
      cleanup().finally(() => process.exit(130));
    });
  }

  const report = {
    runDir,
    roundsConfigured: ROUNDS,
    displayBackend: null,
    baseline: {},
    rounds: [],
    gates: {
      G1: { pass: false },
      G2: { pass: false },
      G3: { pass: false },
      G4: { pass: false },
      G5: { pass: false },
      G6: { pass: false },
    },
  };

  try {
    // 0. 采集 Broker 自身（当前 Node 进程）内存与 fd 基线
    report.baseline.brokerAlone = collectSingleProcessMemory(process.pid);
    report.baseline.fdInitial = getSelfFdCount();

    // 1. 启动本地测试 HTTP/SSE 服务
    testSrv = await createTestServer();
    const urls = {
      auth: `${testSrv.baseUrl}/auth`,
      live: `${testSrv.baseUrl}/live`,
      form: `${testSrv.baseUrl}/form`,
    };

    // 2. 启动 headless 后端 + ControlBroker
    await backendManager.start("headless");
    await broker.start();

    report.baseline.headlessBackend = backendManager.getMemoryTelemetry();

    // 3. 连接 3 个下游客户端（均 autoReconnect: false）
    let disconnectCountA = 0;
    let disconnectCountB = 0;
    let disconnectCountUntrusted = 0;

    agentA = new AgentKernelClient({
      socketPath: broker.brokerSocketPath,
      timeoutMs: 35000,
      autoReconnect: false,
    });
    agentB = new AgentKernelClient({
      socketPath: broker.brokerSocketPath,
      timeoutMs: 35000,
      autoReconnect: false,
    });
    untrusted = new AgentKernelClient({
      socketPath: broker.brokerSocketPath,
      timeoutMs: 35000,
      autoReconnect: false,
    });

    agentA.on("close", () => disconnectCountA++);
    agentB.on("close", () => disconnectCountB++);
    untrusted.on("close", () => disconnectCountUntrusted++);

    await Promise.all([agentA.connect(), agentB.connect(), untrusted.connect()]);

    // 注册 agentA 和 agentB；untrusted 保持未注册以验证 fromHost 提权剥离
    const regA = await agentA.registerAgent({
      agentName: "exp4-agent-A",
      clientType: "e2e-benchmark",
    });
    const regB = await agentB.registerAgent({
      agentName: "exp4-agent-B",
      clientType: "e2e-benchmark",
    });

    const listBefore = await agentA.listAgents();
    assert.ok(
      listBefore.totalCount >= 2,
      `Expected >=2 registered agents before switches, got ${listBefore.totalCount}`
    );

    // 创建 shared space 并打开 3 个基准页面
    const space = await agentA.createSpace({
      name: "exp4-shared-space",
      authMode: "shared",
      viewport: { width: 1280, height: 720 },
    });

    const authPage = await agentA.openPage({
      spaceId: space.spaceId,
      url: urls.auth,
      viewport: { width: 1280, height: 720 },
    });
    const livePage = await agentA.openPage({
      spaceId: space.spaceId,
      url: urls.live,
      viewport: { width: 1280, height: 720 },
    });
    const formPage = await agentA.openPage({
      spaceId: space.spaceId,
      url: urls.form,
      viewport: { width: 1280, height: 720 },
    });

    const authPageId = authPage.pageId;
    const livePageId = livePage.pageId;
    const formPageId = formPage.pageId;
    const allPageIds = [authPageId, livePageId, formPageId];

    // 等待 3 页初始加载完成
    const [loadedAuth, loadedLive, loadedForm] = await Promise.all([
      waitForPageLoaded(agentA, authPageId, urls.auth),
      waitForPageLoaded(agentA, livePageId, urls.live),
      waitForPageLoaded(agentA, formPageId, urls.form),
    ]);
    assert.equal(loadedAuth, true, "/auth initial load failed");
    assert.equal(loadedLive, true, "/live initial load failed");
    assert.equal(loadedForm, true, "/form initial load failed");

    // 仅在初始化阶段调用 /api/login 一次，下发 HttpOnly + 持久 Cookie，并设置 sessionStorage.auth_ss
    const loginRes = await evalJs(
      agentA,
      authPageId,
      `(async () => {
        const r = await fetch("/api/login", { method: "POST", credentials: "include" });
        const data = await r.json();
        sessionStorage.setItem("auth_ss", "ss_ok");
        return data;
      })()`,
      true
    );
    assert.equal(loginRes?.ok, true, "/api/login failed");
    assert.equal(testSrv.getLoginCallCount(), 1, "/api/login should be called exactly once");

    // 确认初始 SSE 连通
    const initLive = await waitForLiveSseIncrement(agentA, livePageId, 1, 5000);
    assert.equal(initLive.sseConnected, true, "Initial /live SSE not connected");

    // 初始隔离校验
    await verifyMultiAgentAndSecurity({
      agentA,
      agentB,
      untrusted,
      regB,
      spaceId: space.spaceId,
      pageIds: allPageIds,
      phaseLabel: "initial",
    });

    const fifoResultsAllRounds = [];
    let maxBrokerRssMiB = report.baseline.brokerAlone.rssMiB;

    // 4. 连续 3 轮完整往返（每轮 headless -> desktop -> headless，共 6 次切换）
    for (let r = 1; r <= ROUNDS; r++) {
      // 4.1 轮次状态写入：主动更新 localStorage、中文草稿、scrollY=650、密码框临时值、__memCounter=42
      await evalJs(
        agentA,
        authPageId,
        `(() => { localStorage.setItem("auth_ls", "ls_r${r}"); return localStorage.getItem("auth_ls"); })()`
      );
      await evalJs(
        agentA,
        formPageId,
        `(() => {
          const draft = document.getElementById("draft");
          draft.value = "中文草稿 Round${r}";
          draft.dispatchEvent(new Event("input", { bubbles: true }));
          draft.dispatchEvent(new Event("change", { bubbles: true }));
          const pw = document.getElementById("secret-pw");
          pw.value = "TopSecret_R${r}";
          pw.dispatchEvent(new Event("input", { bubbles: true }));
          window.scrollTo(0, 650);
          return { scrollY: Math.round(window.scrollY), pwLen: pw.value.length };
        })()`
      );
      const liveBeforeToDesktop = await evalJs(
        agentA,
        livePageId,
        `(() => { window.__memCounter = 42; return { bootId: window.__bootId, memCounter: window.__memCounter }; })()`
      );
      assert.equal(liveBeforeToDesktop.memCounter, 42);

      // 4.2 触发 headless -> desktop，同时并发发送 3 条带序号缓冲 RPC（验证严格 FIFO）+ 1 条并发 switchMode（验证拒绝）
      const swToDesktopPromise = agentA.call(
        "broker.switchMode",
        { mode: "desktop" },
        45000
      );

      await sleep(120);
      const fifoOrder = [];
      const bufferedPromises = [1, 2, 3].map((seq) =>
        agentA
          .sendCdp(authPageId, "Runtime.evaluate", {
            expression: `({ seq: ${seq}, title: document.title })`,
            returnByValue: true,
          })
          .then((res) => {
            fifoOrder.push(seq);
            return res?.result?.value;
          })
      );

      const concurrentSwitchErr = await agentB
        .call("broker.switchMode", { mode: "desktop" }, 5000)
        .then(() => null)
        .catch((err) => err);

      const [swToDesktop, bufferedVals] = await Promise.all([
        swToDesktopPromise,
        Promise.all(bufferedPromises),
      ]);

      assert.equal(
        concurrentSwitchErr?.code,
        "ERR_INTERNAL",
        `[R${r}] Expected concurrent switchMode ERR_INTERNAL, got ${concurrentSwitchErr}`
      );
      assert.deepEqual(
        bufferedVals.map((v) => v?.seq),
        [1, 2, 3],
        `[R${r}] Buffered RPC values mismatch: ${JSON.stringify(bufferedVals)}`
      );
      assert.deepEqual(
        fifoOrder,
        [1, 2, 3],
        `[R${r}] Buffered RPC completion order was not strict FIFO: ${JSON.stringify(fifoOrder)}`
      );
      fifoResultsAllRounds.push({
        round: r,
        fifoOrder,
        concurrentSwitchRejectedCode: concurrentSwitchErr.code,
      });

      if (!report.displayBackend) {
        report.displayBackend = swToDesktop.displayBackend;
      }

      // 4.3 桌面态核验 3 页全部指标 + 多 Agent 隔离 + 零断连 + 内存/fd
      const desktopPages = await verifyThreePages({
        agentA,
        authPageId,
        livePageId,
        formPageId,
        urls,
        round: r,
        prevBootId: liveBeforeToDesktop.bootId,
        phaseLabel: `R${r}-desktop`,
      });
      const desktopSec = await verifyMultiAgentAndSecurity({
        agentA,
        agentB,
        untrusted,
        regB,
        spaceId: space.spaceId,
        pageIds: allPageIds,
        phaseLabel: `R${r}-desktop`,
      });
      assert.equal(disconnectCountA, 0, `[R${r}-desktop] agentA disconnected`);
      assert.equal(disconnectCountB, 0, `[R${r}-desktop] agentB disconnected`);

      const desktopMemory = backendManager.getMemoryTelemetry();
      const brokerAfterDesktop = collectSingleProcessMemory(process.pid);
      const fdAfterDesktop = getSelfFdCount();
      maxBrokerRssMiB = Math.max(maxBrokerRssMiB, brokerAfterDesktop.rssMiB);

      // 4.4 准备 desktop -> headless：重设 __memCounter=42 与密码框临时值，再次验证诚实归零与密码防泄漏
      await evalJs(
        agentA,
        formPageId,
        `(() => {
          const pw = document.getElementById("secret-pw");
          pw.value = "TopSecretBack_R${r}";
          pw.dispatchEvent(new Event("input", { bubbles: true }));
          return pw.value.length;
        })()`
      );
      const liveBeforeToHeadless = await evalJs(
        agentA,
        livePageId,
        `(() => { window.__memCounter = 42; return { bootId: window.__bootId, memCounter: window.__memCounter }; })()`
      );

      const swToHeadless = await agentA.call(
        "broker.switchMode",
        { mode: "headless" },
        45000
      );

      // 4.5 无头态核验 3 页全部指标 + 多 Agent 隔离 + 零断连 + 内存/fd
      const headlessPages = await verifyThreePages({
        agentA,
        authPageId,
        livePageId,
        formPageId,
        urls,
        round: r,
        prevBootId: liveBeforeToHeadless.bootId,
        phaseLabel: `R${r}-headless`,
      });
      const headlessSec = await verifyMultiAgentAndSecurity({
        agentA,
        agentB,
        untrusted,
        regB,
        spaceId: space.spaceId,
        pageIds: allPageIds,
        phaseLabel: `R${r}-headless`,
      });
      assert.equal(disconnectCountA, 0, `[R${r}-headless] agentA disconnected`);
      assert.equal(disconnectCountB, 0, `[R${r}-headless] agentB disconnected`);

      const headlessMemory = backendManager.getMemoryTelemetry();
      const brokerAfterHeadless = collectSingleProcessMemory(process.pid);
      const fdAfterHeadless = getSelfFdCount();
      maxBrokerRssMiB = Math.max(maxBrokerRssMiB, brokerAfterHeadless.rssMiB);

      report.rounds.push({
        round: r,
        headlessToDesktop: {
          durationMs: swToDesktop.durationMs,
          displayBackend: swToDesktop.displayBackend,
          restoredSpaces: swToDesktop.restoredSpaces,
          restoredPages: swToDesktop.restoredPages,
          degraded: swToDesktop.degraded,
          pageRestoreResults: swToDesktop.pageRestoreResults,
        },
        desktopToHeadless: {
          durationMs: swToHeadless.durationMs,
          displayBackend: swToHeadless.displayBackend,
          restoredSpaces: swToHeadless.restoredSpaces,
          restoredPages: swToHeadless.restoredPages,
          degraded: swToHeadless.degraded,
          pageRestoreResults: swToHeadless.pageRestoreResults,
        },
        desktopPages,
        headlessPages,
        desktopSecurity: desktopSec,
        headlessSecurity: headlessSec,
        desktopMemory,
        headlessMemory,
        brokerAfterDesktop,
        brokerAfterHeadless,
        fdAfterDesktop,
        fdAfterHeadless,
      });
    }

    // 确认 /api/login 全程只被调用过 1 次（彻底排除假阳性）
    assert.equal(
      testSrv.getLoginCallCount(),
      1,
      `Expected /api/login to be called exactly once across all rounds, got ${testSrv.getLoginCallCount()}`
    );

    // G1: 3 轮（6 次切换）零断连往返 + 3 个逻辑 pageId 全程不变
    assert.equal(disconnectCountA, 0, `agentA disconnected ${disconnectCountA} times`);
    assert.equal(disconnectCountB, 0, `agentB disconnected ${disconnectCountB} times`);
    assert.equal(agentA.connected, true);
    assert.equal(agentB.connected, true);
    report.gates.G1 = {
      pass: true,
      switchesCompleted: ROUNDS * 2,
      logicalPageIds: allPageIds,
      disconnectCountA,
      disconnectCountB,
      disconnectCountUntrusted,
    };

    // G2: 切换期多条 RPC 严格 FIFO 缓冲放行 + 并发 switchMode 拒绝
    report.gates.G2 = {
      pass: true,
      rounds: fifoResultsAllRounds,
    };

    // G3: 3 页真实状态恢复与诚实边界
    report.gates.G3 = {
      pass: true,
      loginCallCount: testSrv.getLoginCallCount(),
      honestBoundaries: {
        memCounterResetToZeroOnEverySwitch: true,
        bootIdChangedOnEverySwitch: true,
        sseAutoReconnectedOnEverySwitch: true,
        passwordNeverCapturedOrRestored: true,
        sessionStorageModeObserved:
          report.rounds[0]?.headlessToDesktop?.pageRestoreResults?.find(
            (p) => p.logicalPageId === authPageId
          )?.sessionStorageMode || "unknown",
      },
    };

    // G4: 多 Agent 1:1 租约隔离与安全防提权
    const listAfterAll = await agentA.listAgents();
    assert.ok(
      listAfterAll.totalCount >= 2,
      `Expected >=2 agents after all rounds, got ${listAfterAll.totalCount}`
    );
    report.gates.G4 = {
      pass: true,
      agentAId: regA.agentId,
      agentBId: regB.agentId,
      totalCountBefore: listBefore.totalCount,
      totalCountAfterAllRounds: listAfterAll.totalCount,
      exclusiveLeaseIsolatedAcrossAllRounds: true,
      forgedFromHostStripped: true,
    };

    // G5: 3 轮真实内存与 fd 稳定性（Broker RSS < 80 MiB）
    const brokerAloneRssMiB = report.baseline.brokerAlone.rssMiB;
    assert.ok(
      brokerAloneRssMiB < 80,
      `G5 failed: Broker baseline RSS ${brokerAloneRssMiB} MiB >= 80 MiB`
    );
    assert.ok(
      maxBrokerRssMiB < 80,
      `G5 failed: Broker peak RSS across 3 rounds ${maxBrokerRssMiB} MiB >= 80 MiB`
    );
    const fdTrend = [
      report.baseline.fdInitial,
      ...report.rounds.flatMap((r) => [r.fdAfterDesktop, r.fdAfterHeadless]),
    ];
    report.gates.G5 = {
      pass: true,
      brokerAloneRssMiB,
      brokerPeakRssMiB: maxBrokerRssMiB,
      fdTrend,
    };
  } finally {
    await cleanup();
  }

  // G6: 严格隔离与彻底清理
  const leftoverProcs = findLeftoverProcesses(runDir);
  const runDirStillExists = fs.existsSync(runDir);
  const userConfigMtimeAfter = getMtimeMsSafe(userGadorConfigDir);
  const userConfigUntouched = userConfigMtimeBefore === userConfigMtimeAfter;

  assert.equal(
    leftoverProcs.length,
    0,
    `G6 failed: leftover processes found: ${leftoverProcs.join("; ")}`
  );
  assert.equal(runDirStillExists, false, `G6 failed: ${runDir} still exists`);
  assert.equal(
    userConfigUntouched,
    true,
    "G6 failed: ~/.config/gador mtime changed"
  );

  report.gates.G6 = {
    pass: true,
    leftoverProcesses: leftoverProcs.length,
    runDirCleaned: !runDirStillExists,
    userConfigUntouched,
  };

  console.log(JSON.stringify(report, null, 2));
  console.log(formatSummaryTable(report));
}

main().catch((err) => {
  console.error("[E2E FAILED]", err);
  process.exit(1);
});
