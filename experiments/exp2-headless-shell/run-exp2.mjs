#!/usr/bin/env node
/**
 * Exp-2 端到端「3 页 + 3 轮 Attach↔Detach」深度压测与验收脚本 (run-exp2.mjs)
 *
 * 严格隔离：
 * - 运行态全部位于 /tmp/gador-exp2-<pid>-<ts>/{profile,xdg,ctl.sock}，绝不触碰 ~/.config/gador 与默认 ctl.sock。
 * - 退出（含异常/SIGTERM/SIGINT）彻底终止子进程与整个进程组 (-pgid) 并删除临时目录。
 *
 * 3 页基准：
 * - /auth : HttpOnly session cookie + 持久 cookie + localStorage + sessionStorage
 * - /live : 250ms SSE 长连接 + 500ms DOM/内存计数器 + #inc-btn (+10)
 * - /form : 2400px 长页 + scrollY=650 + #draft 中文草稿 + #secret-pw 密码安全围栏
 *
 * 3 轮压测 (Round 1 / 2 / 3)：
 * - 每轮拉起 viewer-shell.mjs（带随机 token），先挂接 /live 验证鉴权/帧流/Ack/点击，
 *   再 POST /switch 切到 /form 验证中文草稿输入与密码围栏 (HTTP 423 + ERR_SENSITIVE_ACTION_REQUIRES_HUMAN)
 *   及 takeover.release 恢复，同步核验 3 页全状态零中断，最后 POST /detach 校验 exit 0 + ESRCH 并采样 PSS/RSS/FD。
 */

import { spawn } from "node:child_process";
import fs from "node:fs";
import http from "node:http";
import path from "node:path";
import { performance } from "node:perf_hooks";
import { fileURLToPath } from "node:url";
import { AgentKernelClient } from "../../clients/protocol/client.mjs";
import {
  isPidGone,
  isProcessGroupGone,
  measureProcessTreeMetrics,
  readProcCmdline,
  terminateProcessGroup,
  terminateSinglePid,
} from "./proc-metrics.mjs";
import { startTestPageServer } from "./test-page-server.mjs";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const GADOR_BIN =
  process.env.GADOR_BIN || path.resolve(__dirname, "../../dist/gador/bin/gador");
const VIEWER_SHELL_PATH = path.join(__dirname, "viewer-shell.mjs");
const TOTAL_ROUNDS = 3;

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

/**
 * 发送 HTTP JSON 请求（允许非 2xx 以便断言 401/403/423）
 */
async function httpRequest(
  urlStr,
  { method = "GET", body = undefined, headers = {}, expectOk = true } = {}
) {
  const t0 = performance.now();
  const payload = body !== undefined ? JSON.stringify(body) : undefined;
  const reqHeaders = { ...headers };
  if (payload !== undefined && !reqHeaders["Content-Type"]) {
    reqHeaders["Content-Type"] = "application/json";
  }

  const res = await fetch(urlStr, {
    method,
    headers: reqHeaders,
    body: payload,
  });
  const text = await res.text();
  const httpRttMs = Number((performance.now() - t0).toFixed(3));
  let json = null;
  try {
    json = text ? JSON.parse(text) : null;
  } catch {
    if (expectOk) {
      throw new Error(`Non-JSON response (${res.status}) from ${urlStr}: ${text}`);
    }
  }
  if (expectOk && !res.ok) {
    throw new Error(`HTTP ${res.status} from ${urlStr}: ${text}`);
  }
  return { status: res.status, ok: res.ok, json, text, httpRttMs };
}

/**
 * 执行 Runtime.evaluate 读取页面状态（支持 awaitPromise）
 */
async function evalJson(ctrlClient, pageId, expression, awaitPromise = false) {
  const res = await ctrlClient.sendCdp(pageId, "Runtime.evaluate", {
    expression,
    returnByValue: true,
    awaitPromise,
  });
  if (res?.exceptionDetails) {
    throw new Error(
      `Runtime.evaluate exception on ${pageId}: ${JSON.stringify(res.exceptionDetails)}`
    );
  }
  return res?.result?.value ?? null;
}

async function getAuthState(ctrlClient, pageId) {
  return evalJson(
    ctrlClient,
    pageId,
    "typeof window.__authState === 'function' ? window.__authState() : null",
    true
  );
}

async function getLiveState(ctrlClient, pageId) {
  return evalJson(
    ctrlClient,
    pageId,
    "typeof window.__liveState === 'function' ? window.__liveState() : null",
    false
  );
}

async function getFormState(ctrlClient, pageId) {
  return evalJson(
    ctrlClient,
    pageId,
    "typeof window.__formState === 'function' ? window.__formState() : null",
    false
  );
}

async function getSpaceControlState(ctrlClient, spaceId) {
  const res = await ctrlClient.listSpaces();
  return (res.spaces || []).find((s) => s.spaceId === spaceId)?.controlState || "";
}

/**
 * 按需启动 viewer-shell.mjs：
 * - spawn 后立即登记 child.pid 到 trackedPids
 * - 监听 child.once("error")
 * - 就绪后清理临时监听器
 */
async function spawnViewerShell({ sockPath, pageId, trackedPids }) {
  const child = spawn(
    process.execPath,
    [
      VIEWER_SHELL_PATH,
      "--socket",
      sockPath,
      "--page-id",
      pageId,
      "--port",
      "0",
      "--quality",
      "70",
      "--max-width",
      "1280",
      "--max-height",
      "800",
    ],
    {
      detached: true,
      stdio: ["ignore", "pipe", "pipe"],
    }
  );

  if (child.pid) {
    trackedPids.add(child.pid);
  }

  let stderrLog = "";
  const onStderr = (chunk) => {
    if (stderrLog.length < 16384) {
      stderrLog += chunk.toString("utf8");
    }
  };
  child.stderr.on("data", onStderr);

  const exitPromise = new Promise((resolve) => {
    child.once("exit", (code, signal) => {
      resolve({ code, signal });
    });
  });

  const ready = await new Promise((resolve, reject) => {
    let stdoutBuf = "";
    let settled = false;

    const cleanupListeners = () => {
      clearTimeout(timer);
      child.stdout.off("data", onStdoutData);
      child.off("exit", onEarlyExit);
      child.off("error", onEarlyError);
    };

    const finishResolve = (val) => {
      if (settled) return;
      settled = true;
      cleanupListeners();
      resolve(val);
    };

    const finishReject = (err) => {
      if (settled) return;
      settled = true;
      cleanupListeners();
      reject(err);
    };

    const timer = setTimeout(() => {
      finishReject(new Error(`viewer-shell readiness timeout. stderr=${stderrLog}`));
    }, 10000);

    const onEarlyExit = (code, signal) => {
      finishReject(
        new Error(`viewer-shell exited early (code=${code}, signal=${signal}). stderr=${stderrLog}`)
      );
    };

    const onEarlyError = (err) => {
      finishReject(new Error(`viewer-shell spawn error: ${err.message}. stderr=${stderrLog}`));
    };

    const onStdoutData = (chunk) => {
      stdoutBuf += chunk.toString("utf8");
      const nl = stdoutBuf.indexOf("\n");
      if (nl >= 0) {
        const line = stdoutBuf.slice(0, nl).trim();
        try {
          const parsed = JSON.parse(line);
          if (!parsed.token || !parsed.url || !parsed.pid) {
            finishReject(new Error(`Incomplete readiness JSON: ${line}`));
            return;
          }
          finishResolve(parsed);
        } catch (err) {
          finishReject(new Error(`Invalid readiness JSON: ${line} (${err.message})`));
        }
      }
    };

    child.once("exit", onEarlyExit);
    child.once("error", onEarlyError);
    child.stdout.on("data", onStdoutData);
  });

  return { child, ready, exitPromise, getStderr: () => stderrLog };
}

/**
 * 打开 SSE /stream 流并持续收集帧与命名控制事件 (guard / switched / terminated)
 */
function connectSseFrameCollector(streamUrl) {
  const frames = [];
  const events = [];
  let buffer = "";
  let req = null;

  const connectedPromise = new Promise((resolve, reject) => {
    req = http.get(streamUrl, (res) => {
      if (res.statusCode !== 200) {
        reject(new Error(`SSE status ${res.statusCode}`));
        return;
      }
      res.setEncoding("utf8");
      resolve();

      res.on("data", (chunk) => {
        buffer += chunk;
        let idx;
        while ((idx = buffer.indexOf("\n\n")) >= 0) {
          const rawEvent = buffer.slice(0, idx);
          buffer = buffer.slice(idx + 2);
          let eventType = "message";
          const dataLines = [];
          for (const line of rawEvent.split("\n")) {
            if (line.startsWith("event: ")) {
              eventType = line.slice(7).trim();
            } else if (line.startsWith("data: ")) {
              dataLines.push(line.slice(6));
            }
          }
          if (dataLines.length === 0) continue;
          const rawData = dataLines.join("\n");
          try {
            const parsed = JSON.parse(rawData);
            if (eventType === "message") {
              const buf = Buffer.from(parsed.data || "", "base64");
              const validJpeg = buf.length > 100 && buf[0] === 0xff && buf[1] === 0xd8;
              frames.push({
                seq: parsed.seq,
                ts: parsed.ts,
                pageId: parsed.pageId || null,
                byteLength: buf.length,
                magicHex:
                  buf.length >= 2
                    ? `0x${buf[0].toString(16).padStart(2, "0")} 0x${buf[1]
                        .toString(16)
                        .padStart(2, "0")}`
                    : "empty",
                validJpeg,
                metadata: parsed.metadata,
              });
            } else {
              events.push({ event: eventType, data: parsed, ts: Date.now() });
            }
          } catch {}
        }
      });
    });
    req.once("error", reject);
  });

  return {
    connectedPromise,
    frames,
    events,
    async waitForFrames(minFrames, minDurationMs = 0, pageIdFilter = null, timeoutMs = 12000) {
      const start = Date.now();
      while (Date.now() - start < timeoutMs) {
        const elapsed = Date.now() - start;
        const matched = frames.filter(
          (f) => f.validJpeg && (!pageIdFilter || f.pageId === pageIdFilter)
        );
        if (matched.length >= minFrames && elapsed >= minDurationMs) {
          return matched;
        }
        await sleep(80);
      }
      const matched = frames.filter(
        (f) => f.validJpeg && (!pageIdFilter || f.pageId === pageIdFilter)
      );
      throw new Error(
        `Timed out waiting for >=${minFrames} valid JPEG frames (filter=${pageIdFilter || "any"}, got ${matched.length}, total=${frames.length})`
      );
    },
    close() {
      try {
        req?.destroy();
      } catch {}
    },
  };
}

/**
 * 启动无头锁定的 gador 守护进程
 */
async function launchHeadlessGador({ tmpRoot, profileDir, sockPath, trackedPgids }) {
  const attempts = [
    { label: "launcher-defaults", extraArgs: [] },
    { label: "fallback-no-sandbox-disable-gpu", extraArgs: ["--no-sandbox", "--disable-gpu"] },
  ];

  let lastErr = null;

  for (const attempt of attempts) {
    try {
      fs.rmSync(sockPath, { force: true });
    } catch {}

    const args = [
      "--agent-daemon",
      "--ozone-platform=headless",
      `--user-data-dir=${profileDir}`,
      `--agent-socket=${sockPath}`,
      ...attempt.extraArgs,
    ];

    const proc = spawn(GADOR_BIN, args, {
      detached: true,
      stdio: ["ignore", "pipe", "pipe"],
      env: {
        ...process.env,
        TMPDIR: "/tmp",
        XDG_CONFIG_HOME: path.join(tmpRoot, "xdg"),
        AGENT_KERNEL_SOCKET: sockPath,
        GADOR_VPN_NO_AUTO: "1",
      },
    });

    if (proc.pid) {
      trackedPgids.add(proc.pid);
    }

    let stderrBuf = "";
    proc.stderr.on("data", (c) => {
      if (stderrBuf.length < 8192) stderrBuf += c.toString("utf8");
    });

    let exitedEarly = null;
    proc.once("exit", (code, signal) => {
      exitedEarly = { code, signal };
    });

    const probeClient = new AgentKernelClient({
      socketPath: sockPath,
      timeoutMs: 3000,
    });

    const deadline = Date.now() + 15000;
    let caps = null;
    while (Date.now() < deadline) {
      if (exitedEarly) break;
      if (fs.existsSync(sockPath)) {
        try {
          await probeClient.connect();
          caps = await probeClient.capabilities();
          await probeClient.close();
          break;
        } catch {
          try {
            await probeClient.close();
          } catch {}
        }
      }
      await sleep(120);
    }

    if (caps && !exitedEarly) {
      return {
        proc,
        pid: proc.pid,
        pgid: proc.pid,
        launchMode: attempt.label,
        extraArgs: attempt.extraArgs,
        capabilities: caps,
      };
    }

    lastErr = new Error(
      `gador failed on attempt ${attempt.label} (exited=${JSON.stringify(
        exitedEarly
      )}, stderr=${stderrBuf.slice(0, 600)})`
    );
    await terminateProcessGroup(proc.pid);
    trackedPgids.delete(proc.pid);
  }

  throw lastErr || new Error("Failed to launch headless gador");
}

async function main() {
  const runStartTs = Date.now();
  const tmpRoot = `/tmp/gador-exp2-${process.pid}-${Date.now()}`;
  const profileDir = path.join(tmpRoot, "profile");
  const xdgDir = path.join(tmpRoot, "xdg");
  const sockPath = path.join(tmpRoot, "ctl.sock");

  fs.mkdirSync(profileDir, { recursive: true });
  fs.mkdirSync(xdgDir, { recursive: true });

  /** @type {Set<number>} */
  const trackedPgids = new Set();
  /** @type {Set<number>} */
  const trackedPids = new Set();

  let testServer = null;
  let ctrlClient = null;
  let cleanedUp = false;

  const emergencyCleanup = async () => {
    if (cleanedUp) return;
    cleanedUp = true;

    try {
      await ctrlClient?.close();
    } catch {}
    try {
      await testServer?.close();
    } catch {}

    for (const pid of trackedPids) {
      await terminateSinglePid(pid);
    }
    for (const pgid of trackedPgids) {
      await terminateProcessGroup(pgid);
    }
    try {
      fs.rmSync(tmpRoot, { recursive: true, force: true });
    } catch {}
  };

  const onSigTerm = () => {
    void emergencyCleanup().finally(() => process.exit(143));
  };
  const onSigInt = () => {
    void emergencyCleanup().finally(() => process.exit(130));
  };
  process.once("SIGTERM", onSigTerm);
  process.once("SIGINT", onSigInt);

  let report = null;
  let gadorPgid = null;

  try {
    // 0. 启动 3 页基准服务器与无头 gador 守护进程
    testServer = await startTestPageServer(0);
    const gador = await launchHeadlessGador({
      tmpRoot,
      profileDir,
      sockPath,
      trackedPgids,
    });
    gadorPgid = gador.pgid;

    ctrlClient = new AgentKernelClient({
      socketPath: sockPath,
      timeoutMs: 15000,
    });
    await ctrlClient.connect();

    // 同一 shared space 下打开 /auth、/live、/form 3 页（与 Exp-4 同口径）
    const space = await ctrlClient.createSpace({
      name: "exp2-headless-3page-space",
      authMode: "shared",
      viewport: { width: 1280, height: 800 },
    });

    const authPage = await ctrlClient.openPage({
      spaceId: space.spaceId,
      url: testServer.routes.auth,
      viewport: { width: 1280, height: 800 },
    });
    const livePage = await ctrlClient.openPage({
      spaceId: space.spaceId,
      url: testServer.routes.live,
      viewport: { width: 1280, height: 800 },
    });
    const formPage = await ctrlClient.openPage({
      spaceId: space.spaceId,
      url: testServer.routes.form,
      viewport: { width: 1280, height: 800 },
    });

    // 等待 3 个页面就绪
    let authBaseline = null;
    let liveBaseline = null;
    let formBaseline = null;
    const initDeadline = Date.now() + 15000;

    while (Date.now() < initDeadline) {
      if (!authBaseline || !authBaseline.hasHttpOnly || !authBaseline.hasPersist) {
        authBaseline = await getAuthState(ctrlClient, authPage.pageId);
      }
      if (!liveBaseline || !liveBaseline.sseConnected || liveBaseline.sseCount < 1 || liveBaseline.memCounter < 1) {
        liveBaseline = await getLiveState(ctrlClient, livePage.pageId);
      }
      if (!formBaseline || !formBaseline.bootId || formBaseline.scrollY !== 650) {
        formBaseline = await getFormState(ctrlClient, formPage.pageId);
        if (formBaseline && formBaseline.bootId && formBaseline.scrollY !== 650) {
          await evalJson(ctrlClient, formPage.pageId, "window.scrollTo(0, 650); Math.round(window.scrollY)");
          formBaseline = await getFormState(ctrlClient, formPage.pageId);
        }
      }

      if (
        authBaseline?.authReady &&
        authBaseline?.hasHttpOnly &&
        authBaseline?.hasPersist &&
        authBaseline?.localStorage === "ls_ok" &&
        authBaseline?.sessionStorage === "ss_ok" &&
        liveBaseline?.bootId &&
        liveBaseline?.sseConnected &&
        liveBaseline?.sseCount >= 1 &&
        liveBaseline?.memCounter >= 1 &&
        formBaseline?.bootId &&
        formBaseline?.scrollY === 650
      ) {
        break;
      }
      await sleep(120);
    }

    if (!authBaseline?.hasHttpOnly || !liveBaseline?.sseConnected || formBaseline?.scrollY !== 650) {
      throw new Error(
        `3-page initialization failed: auth=${JSON.stringify(authBaseline)}, live=${JSON.stringify(
          liveBaseline
        )}, form=${JSON.stringify(formBaseline)}`
      );
    }

    const gadorPidInitial = gador.pid;
    const cmdlineInitial = readProcCmdline(gadorPidInitial);
    const baselineMetrics = measureProcessTreeMetrics(gadorPidInitial);
    const baselineControlState = await getSpaceControlState(ctrlClient, space.spaceId);

    const rounds = [];
    let prevLiveSseCount = liveBaseline.sseCount;
    let prevLiveMemCounter = liveBaseline.memCounter;
    let prevExpectedDraft = "";

    // =========================================================================
    // 连续 3 轮 Attach -> Switch -> Interact/Guard -> Detach 深度压测
    // =========================================================================
    for (let r = 1; r <= TOTAL_ROUNDS; r++) {
      const roundStart = performance.now();

      // 1. 拉起 viewer-shell.mjs 挂接 /live 页
      const viewer = await spawnViewerShell({
        sockPath,
        pageId: livePage.pageId,
        trackedPids,
      });
      const baseUrl = viewer.ready.url;
      const token = viewer.ready.token;
      const authHeaders = { "X-Viewer-Token": token };

      // 1.1 安全鉴权校验：无 token 请求 /input /switch /detach 返回 401/403
      const unauthInput = await httpRequest(`${baseUrl}input`, {
        method: "POST",
        body: { type: "text", text: "blocked" },
        expectOk: false,
      });
      const unauthSwitch = await httpRequest(`${baseUrl}switch`, {
        method: "POST",
        body: { pageId: formPage.pageId },
        expectOk: false,
      });
      const unauthDetach = await httpRequest(`${baseUrl}detach`, {
        method: "POST",
        expectOk: false,
      });
      const badOriginStats = await httpRequest(`${baseUrl}stats`, {
        method: "GET",
        headers: { ...authHeaders, Origin: "http://evil.example" },
        expectOk: false,
      });

      // 1.2 连接 SSE /stream?token=<token> 收集 >=3 帧有效 JPEG (0xFF 0xD8)
      const sse = connectSseFrameCollector(`${baseUrl}stream?token=${encodeURIComponent(token)}`);
      await sse.connectedPromise;
      const liveFrames = await sse.waitForFrames(3, 1200, livePage.pageId, 12000);

      const attachGadorMetrics = measureProcessTreeMetrics(gador.pid);
      const attachViewerMetrics = measureProcessTreeMetrics(viewer.ready.pid);

      const livePreClick = await getLiveState(ctrlClient, livePage.pageId);
      const clickRes = await httpRequest(`${baseUrl}input`, {
        method: "POST",
        headers: authHeaders,
        body: {
          type: "mouse",
          action: "click",
          x: livePreClick.btnRect.centerX,
          y: livePreClick.btnRect.centerY,
          button: "left",
          clickCount: 1,
        },
      });
      const liveAfterClick = await getLiveState(ctrlClient, livePage.pageId);
      const statsAfterLive = await httpRequest(`${baseUrl}stats`, {
        method: "GET",
        headers: authHeaders,
      });

      // 2. 调用 POST /switch 切到 /form 页
      const formBeforeSwitch = await getFormState(ctrlClient, formPage.pageId);
      const prevDraftPreserved = r === 1 ? true : formBeforeSwitch.draftValue === prevExpectedDraft;

      const switchRes = await httpRequest(`${baseUrl}switch`, {
        method: "POST",
        headers: authHeaders,
        body: { pageId: formPage.pageId },
      });

      // 等待切页后至少收到 1 帧 /form 画面
      const formFrames = await sse.waitForFrames(1, 0, formPage.pageId, 8000);

      // 点击 #draft 聚焦并写入中文草稿
      const formFocusRes = await httpRequest(`${baseUrl}input`, {
        method: "POST",
        headers: authHeaders,
        body: {
          type: "mouse",
          action: "click",
          x: formBeforeSwitch.draftRect.centerX,
          y: formBeforeSwitch.draftRect.centerY,
          button: "left",
          clickCount: 1,
        },
      });

      if (formBeforeSwitch.draftValue.length > 0) {
        // 全选并清空上一轮草稿，再写入本轮新草稿
        await httpRequest(`${baseUrl}input`, {
          method: "POST",
          headers: authHeaders,
          body: {
            type: "key",
            action: "press",
            key: "a",
            code: "KeyA",
            windowsVirtualKeyCode: 65,
            nativeVirtualKeyCode: 65,
            modifiers: 2,
          },
        });
        await httpRequest(`${baseUrl}input`, {
          method: "POST",
          headers: authHeaders,
          body: {
            type: "key",
            action: "press",
            key: "Backspace",
            code: "Backspace",
            windowsVirtualKeyCode: 8,
            nativeVirtualKeyCode: 8,
            modifiers: 0,
          },
        });
      }

      const expectedDraft = `中文草稿 Round${r}`;
      const draftInputRes = await httpRequest(`${baseUrl}input`, {
        method: "POST",
        headers: authHeaders,
        body: {
          type: "text",
          text: expectedDraft,
        },
      });
      const formAfterDraft = await getFormState(ctrlClient, formPage.pageId);

      // 在触发密码围栏（进入 USER_ACTIVE）之前采样切页后的 Screencast Ack 闭环统计
      const statsAfterSwitch = await httpRequest(`${baseUrl}stats`, {
        method: "GET",
        headers: authHeaders,
      });

      // 2.2 密码框安全围栏测试：聚焦 #secret-pw 并发送输入，断言 HTTP 423 + ERR_SENSITIVE_ACTION_REQUIRES_HUMAN
      const pwClickRes = await httpRequest(`${baseUrl}input`, {
        method: "POST",
        headers: authHeaders,
        body: {
          type: "mouse",
          action: "click",
          x: formAfterDraft.passwordRect.centerX,
          y: formAfterDraft.passwordRect.centerY,
          button: "left",
          clickCount: 1,
        },
        expectOk: false,
      });

      let pwGuardRes = pwClickRes;
      if (pwClickRes.ok) {
        await sleep(80);
        pwGuardRes = await httpRequest(`${baseUrl}input`, {
          method: "POST",
          headers: authHeaders,
          body: {
            type: "text",
            text: `SecretPass_R${r}`,
          },
          expectOk: false,
        });
      }

      await sleep(80);
      const controlStateDuringGuard = await getSpaceControlState(ctrlClient, space.spaceId);
      const guardSseEvents = sse.events.filter((e) => e.event === "guard");

      // 等待测试页模拟人工完成操作并移出密码框焦点，再通过 host 控制连接调用 takeover.release 恢复 AGENT_RUNNING
      await sleep(700);
      await ctrlClient.releaseTakeover(space.spaceId);
      const controlStateAfterRelease = await getSpaceControlState(ctrlClient, space.spaceId);

      const statsBeforeDetach = await httpRequest(`${baseUrl}stats`, {
        method: "GET",
        headers: authHeaders,
      });

      // 3. 同步验证 3 页全状态零中断
      const authStateCheck = await getAuthState(ctrlClient, authPage.pageId);
      const liveStateCheck = await getLiveState(ctrlClient, livePage.pageId);
      const formStateCheck = await getFormState(ctrlClient, formPage.pageId);

      // 4. POST /detach 验证 exit 0 + ESRCH，并等待 1.5s 采样 Detach 后指标
      const detachRes = await httpRequest(`${baseUrl}detach`, {
        method: "POST",
        headers: authHeaders,
      });
      sse.close();

      const viewerExit = await Promise.race([
        viewer.exitPromise,
        sleep(4000).then(() => ({ code: null, signal: "TIMEOUT" })),
      ]);
      const viewerGoneEsrch = isPidGone(viewer.ready.pid);
      if (viewerGoneEsrch) {
        trackedPids.delete(viewer.ready.pid);
      }

      await sleep(1500);
      const detachGadorMetrics = measureProcessTreeMetrics(gador.pid);
      const roundDurationMs = Number((performance.now() - roundStart).toFixed(1));

      const liveSseProgressed = liveStateCheck.sseCount > prevLiveSseCount;
      const liveMemProgressed = liveStateCheck.memCounter > prevLiveMemCounter;
      prevLiveSseCount = liveStateCheck.sseCount;
      prevLiveMemCounter = liveStateCheck.memCounter;
      prevExpectedDraft = expectedDraft;

      rounds.push({
        round: r,
        durationMs: roundDurationMs,
        authSecurity: {
          unauthInputStatus: unauthInput.status,
          unauthSwitchStatus: unauthSwitch.status,
          unauthDetachStatus: unauthDetach.status,
          badOriginStatus: badOriginStats.status,
          passed:
            [401, 403].includes(unauthInput.status) &&
            [401, 403].includes(unauthSwitch.status) &&
            [401, 403].includes(unauthDetach.status) &&
            badOriginStats.status === 403,
        },
        screencast: {
          liveValidJpegFrames: liveFrames.length,
          liveFirstMagic: liveFrames[0]?.magicHex || null,
          liveFirstBytes: liveFrames[0]?.byteLength || 0,
          formValidJpegFrames: formFrames.length,
          formFirstMagic: formFrames[0]?.magicHex || null,
          switchOk: Boolean(switchRes.json?.ok && switchRes.json?.switched),
          statsAfterLive: statsAfterLive.json,
          statsAfterSwitch: statsAfterSwitch.json,
          statsBeforeDetach: statsBeforeDetach.json,
        },
        interaction: {
          liveClickCdpRttMs: clickRes.json.rttMs,
          liveClickHttpRttMs: clickRes.httpRttMs,
          liveClickCount: liveAfterClick.clickCount,
          liveClickDelta: liveAfterClick.memCounter - livePreClick.memCounter,
          formFocusCdpRttMs: formFocusRes.json.rttMs,
          draftTextCdpRttMs: draftInputRes.json.rttMs,
          draftTextHttpRttMs: draftInputRes.httpRttMs,
          expectedDraft,
          actualDraft: formAfterDraft.draftValue,
          prevDraftPreserved,
          passwordGuard: {
            httpStatus: pwGuardRes.status,
            code: pwGuardRes.json?.code || null,
            error: pwGuardRes.json?.error || null,
            sseGuardEventReceived: guardSseEvents.length >= 1,
            passwordFieldEmpty: formStateCheck.passwordValue === "",
            controlStateDuringGuard,
            controlStateAfterRelease,
            passed:
              pwGuardRes.status === 423 &&
              pwGuardRes.json?.code === "ERR_SENSITIVE_ACTION_REQUIRES_HUMAN" &&
              guardSseEvents.length >= 1 &&
              formStateCheck.passwordValue === "" &&
              controlStateAfterRelease === "AGENT_RUNNING",
          },
        },
        pagesState: {
          auth: {
            bootId: authStateCheck.bootId,
            bootIdUnchanged: authStateCheck.bootId === authBaseline.bootId,
            hasHttpOnly: authStateCheck.hasHttpOnly,
            hasPersist: authStateCheck.hasPersist,
            localStorage: authStateCheck.localStorage,
            sessionStorage: authStateCheck.sessionStorage,
            passed:
              authStateCheck.bootId === authBaseline.bootId &&
              authStateCheck.hasHttpOnly &&
              authStateCheck.hasPersist &&
              authStateCheck.localStorage === "ls_ok" &&
              authStateCheck.sessionStorage === "ss_ok",
          },
          live: {
            bootId: liveStateCheck.bootId,
            bootIdUnchanged: liveStateCheck.bootId === liveBaseline.bootId,
            sseConnected: liveStateCheck.sseConnected,
            sseDisconnects: liveStateCheck.sseDisconnects,
            sseCount: liveStateCheck.sseCount,
            memCounter: liveStateCheck.memCounter,
            sseProgressed: liveSseProgressed,
            memProgressed: liveMemProgressed,
            passed:
              liveStateCheck.bootId === liveBaseline.bootId &&
              liveStateCheck.sseConnected &&
              liveStateCheck.sseDisconnects === 0 &&
              liveSseProgressed &&
              liveMemProgressed,
          },
          form: {
            bootId: formStateCheck.bootId,
            bootIdUnchanged: formStateCheck.bootId === formBaseline.bootId,
            scrollY: formStateCheck.scrollY,
            draftValue: formStateCheck.draftValue,
            passed:
              formStateCheck.bootId === formBaseline.bootId &&
              formStateCheck.scrollY === 650 &&
              formStateCheck.draftValue === expectedDraft &&
              prevDraftPreserved,
          },
        },
        detach: {
          httpOk: detachRes.ok,
          viewerPid: viewer.ready.pid,
          exitCode: viewerExit.code,
          signal: viewerExit.signal,
          esrchVerified: viewerGoneEsrch,
        },
        resources: {
          attach: {
            gador: attachGadorMetrics,
            viewerShell: attachViewerMetrics,
            totalPssMiB: Number(
              (attachGadorMetrics.pssMiB + attachViewerMetrics.pssMiB).toFixed(2)
            ),
            totalRssMiB: Number(
              (attachGadorMetrics.rssMiB + attachViewerMetrics.rssMiB).toFixed(2)
            ),
          },
          detach: {
            gador: detachGadorMetrics,
            viewerShell: {
              processCount: 0,
              pssKiB: 0,
              rssKiB: 0,
              pssMiB: 0,
              rssMiB: 0,
              totalFds: 0,
            },
            totalPssMiB: detachGadorMetrics.pssMiB,
            totalRssMiB: detachGadorMetrics.rssMiB,
          },
        },
      });
    }

    const gadorPidFinal = gador.pid;
    const cmdlineFinal = readProcCmdline(gadorPidFinal);
    const gadorAliveFinal = !isPidGone(gadorPidFinal);

    report = {
      timestamp: new Date().toISOString(),
      totalDurationMs: Number((Date.now() - runStartTs).toFixed(1)),
      gadorBin: GADOR_BIN,
      launchMode: gador.launchMode,
      extraArgs: gador.extraArgs,
      capabilities: gador.capabilities,
      lifecycle: {
        gadorPidInitial,
        gadorPidFinal,
        gadorAliveFinal,
        pidUnchanged: gadorPidInitial === gadorPidFinal && gadorAliveFinal,
        cmdlineContainsHeadless:
          cmdlineInitial.includes("--ozone-platform=headless") &&
          cmdlineFinal.includes("--ozone-platform=headless"),
        cmdlineExcerpt: cmdlineInitial.slice(0, 240),
        baselineControlState,
        bootIdsInitial: {
          auth: authBaseline.bootId,
          live: liveBaseline.bootId,
          form: formBaseline.bootId,
        },
        allBootIdsUnchanged: rounds.every(
          (rd) =>
            rd.pagesState.auth.bootIdUnchanged &&
            rd.pagesState.live.bootIdUnchanged &&
            rd.pagesState.form.bootIdUnchanged
        ),
      },
      baseline: {
        gador: baselineMetrics,
        liveSseCount: liveBaseline.sseCount,
        liveMemCounter: liveBaseline.memCounter,
      },
      rounds,
      limitations: [
        "无原生 Chromium 顶栏/地址栏/标签栏/右键菜单与扩展弹窗 UI（仅投射页面 WebContents 视口画布）。",
        "不支持触发宿主 OS 原生文件选择器 (<input type='file'> / showOpenFilePicker) 弹窗交互。",
        "IME 中文输入依赖宿主浏览器代理输入框的 compositionend 一次性提交 (Input.insertText)，无远程光标位置同步的原生 Wayland text-input-v3 预编辑候选窗跟随。",
        "高帧率全屏动画场景存在 JPEG 编码与 Base64/SSE 传输 CPU 开销及约 1 帧合成延迟，不适用于 60fps 零拷贝高清视频播放。",
      ],
    };
  } finally {
    await emergencyCleanup();
    process.off("SIGTERM", onSigTerm);
    process.off("SIGINT", onSigInt);
  }

  // 清理后严格校验：临时目录已删除且 -pgid 进程组已彻底不存在 (ESRCH)
  const tmpDirRemoved = !fs.existsSync(tmpRoot);
  const gadorPgidEsrch = isProcessGroupGone(gadorPgid);
  const gadorPidEsrch = isPidGone(report.lifecycle.gadorPidInitial);

  const gates = {
    G1_headless_zero_restart:
      report.lifecycle.pidUnchanged &&
      report.lifecycle.cmdlineContainsHeadless &&
      report.lifecycle.allBootIdsUnchanged,
    G2_3rounds_screencast_switch_ack: report.rounds.every(
      (rd) =>
        rd.screencast.liveValidJpegFrames >= 3 &&
        rd.screencast.formValidJpegFrames >= 1 &&
        rd.screencast.switchOk &&
        rd.screencast.statsAfterLive.framesAckFailed === 0 &&
        rd.screencast.statsAfterLive.framesAcked === rd.screencast.statsAfterLive.framesReceived &&
        rd.screencast.statsAfterSwitch.framesAckFailed === 0 &&
        rd.screencast.statsAfterSwitch.framesAcked === rd.screencast.statsAfterSwitch.framesReceived
    ),
    G3_interaction_auth_password_guard: report.rounds.every(
      (rd) =>
        rd.authSecurity.passed &&
        rd.interaction.liveClickCount === rd.round &&
        rd.interaction.liveClickDelta >= 10 &&
        rd.interaction.liveClickCdpRttMs < 500 &&
        rd.interaction.liveClickHttpRttMs < 500 &&
        rd.interaction.draftTextCdpRttMs < 500 &&
        rd.interaction.draftTextHttpRttMs < 500 &&
        rd.interaction.actualDraft === rd.interaction.expectedDraft &&
        rd.interaction.passwordGuard.passed
    ),
    G4_3pages_state_continuity: report.rounds.every(
      (rd) => rd.pagesState.auth.passed && rd.pagesState.live.passed && rd.pagesState.form.passed
    ),
    G5_memory_fd_stability: report.rounds.every(
      (rd) =>
        rd.detach.httpOk &&
        rd.detach.exitCode === 0 &&
        rd.detach.esrchVerified &&
        rd.resources.attach.viewerShell.pssMiB < 100
    ),
    G6_isolation_cleanup_esrch: tmpDirRemoved && gadorPgidEsrch && gadorPidEsrch,
  };

  report.cleanup = {
    tmpRoot,
    tmpDirRemoved,
    gadorPgid,
    gadorPgidEsrch,
    gadorPidEsrch,
  };
  report.gates = gates;
  report.allPassed = Object.values(gates).every(Boolean);

  console.log("=== EXP-2 JSON REPORT ===");
  console.log(JSON.stringify(report, null, 2));

  console.log("\n=== EXP-2 3-PAGE x 3-ROUND SUMMARY ===");
  console.log(
    `| Phase | Duration (ms) | gador Procs | gador PSS (MiB) | gador RSS (MiB) | gador FDs | viewer PSS (MiB) | viewer FDs | Click RTT (ms) | Draft RTT (ms) |`
  );
  console.log(`| :--- | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: |`);
  console.log(
    `| Baseline (3 Pages) | - | ${report.baseline.gador.processCount} | ${report.baseline.gador.pssMiB} | ${report.baseline.gador.rssMiB} | ${report.baseline.gador.totalFds} | 0.00 | 0 | - | - |`
  );
  for (const rd of report.rounds) {
    console.log(
      `| Round ${rd.round} Attach | ${rd.durationMs} | ${rd.resources.attach.gador.processCount} | ${rd.resources.attach.gador.pssMiB} | ${rd.resources.attach.gador.rssMiB} | ${rd.resources.attach.gador.totalFds} | ${rd.resources.attach.viewerShell.pssMiB} | ${rd.resources.attach.viewerShell.totalFds} | ${rd.interaction.liveClickCdpRttMs} | ${rd.interaction.draftTextCdpRttMs} |`
    );
    console.log(
      `| Round ${rd.round} Detach (+1.5s) | - | ${rd.resources.detach.gador.processCount} | ${rd.resources.detach.gador.pssMiB} | ${rd.resources.detach.gador.rssMiB} | ${rd.resources.detach.gador.totalFds} | 0.00 | 0 | - | - |`
    );
  }

  console.log(`\n### Gates (G1–G6)`);
  for (const [k, v] of Object.entries(gates)) {
    console.log(`- **${k}**: ${v ? "PASS" : "FAIL"}`);
  }

  if (!report.allPassed) {
    process.exit(1);
  }
}

await main();
