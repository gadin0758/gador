#!/usr/bin/env node
/**
 * Exp-2 按需轻量级观摩与输入外壳进程 (viewer-shell.mjs)
 *
 * 架构与安全特性：
 * - 复用 ../../clients/protocol/client.mjs (AgentKernelClient) 连接无头 gador UDS。
 * - 绝不调用 takeover.request，保持 AgentSpace 处于 AGENT_RUNNING 状态；
 *   若内核返回 ERR_SENSITIVE_ACTION_REQUIRES_HUMAN / ERR_HUMAN_IN_CONTROL，
 *   透传 HTTP 423 + code 并向 SSE 推送 guard 状态事件。
 * - 启动时生成 24-byte 随机 hex token 并在 stdout 就绪 JSON 中输出；
 *   严格校验 Host=127.0.0.1:<port>、同源 Origin、X-Viewer-Token / ?token= 与 Content-Type。
 * - 支持 POST /switch 串行切换目标 pageId、SSE 背压丢帧计数、单次快照 /stats、
 *   UDS 断连自动优雅退出与幂等 POST /detach。
 */

import crypto from "node:crypto";
import fs from "node:fs";
import http from "node:http";
import path from "node:path";
import { performance } from "node:perf_hooks";
import { fileURLToPath } from "node:url";
import { AgentKernelClient, ProtocolError } from "../../clients/protocol/client.mjs";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const VIEWER_HTML_PATH = path.join(__dirname, "viewer.html");
const VIEWER_HTML_CACHE = fs.readFileSync(VIEWER_HTML_PATH, "utf8");

const MAX_SSE_BUFFER_BYTES = 512 * 1024;
const ALLOWED_MOUSE_ACTIONS = new Set([
  "move",
  "mouseMoved",
  "down",
  "mousePressed",
  "up",
  "mouseReleased",
  "click",
]);
const ALLOWED_MOUSE_BUTTONS = new Set(["none", "left", "middle", "right", "back", "forward"]);
const ALLOWED_KEY_ACTIONS = new Set(["press", "rawKeyDown", "keyDown", "char", "keyUp"]);

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

class ValidationError extends Error {
  constructor(message, code = "ERR_BAD_REQUEST", status = 400) {
    super(message);
    this.name = "ValidationError";
    this.code = code;
    this.status = status;
  }
}

/**
 * 解析命令行参数
 */
function parseArgs(argv) {
  const opts = {
    socket: process.env.AGENT_KERNEL_SOCKET || "",
    pageId: "",
    port: 0,
    quality: 70,
    maxWidth: 1280,
    maxHeight: 800,
  };
  for (let i = 2; i < argv.length; i++) {
    const arg = argv[i];
    if (arg === "--socket" && argv[i + 1]) {
      opts.socket = argv[++i];
    } else if (arg.startsWith("--socket=")) {
      opts.socket = arg.slice("--socket=".length);
    } else if (arg === "--page-id" && argv[i + 1]) {
      opts.pageId = argv[++i];
    } else if (arg.startsWith("--page-id=")) {
      opts.pageId = arg.slice("--page-id=".length);
    } else if (arg === "--port" && argv[i + 1]) {
      opts.port = Number(argv[++i]);
    } else if (arg.startsWith("--port=")) {
      opts.port = Number(arg.slice("--port=".length));
    } else if (arg === "--quality" && argv[i + 1]) {
      opts.quality = Number(argv[++i]);
    } else if (arg.startsWith("--quality=")) {
      opts.quality = Number(arg.slice("--quality=".length));
    } else if (arg === "--max-width" && argv[i + 1]) {
      opts.maxWidth = Number(argv[++i]);
    } else if (arg.startsWith("--max-width=")) {
      opts.maxWidth = Number(arg.slice("--max-width=".length));
    } else if (arg === "--max-height" && argv[i + 1]) {
      opts.maxHeight = Number(argv[++i]);
    } else if (arg.startsWith("--max-height=")) {
      opts.maxHeight = Number(arg.slice("--max-height=".length));
    }
  }
  if (!opts.socket || !opts.pageId) {
    process.stderr.write(
      "Usage: viewer-shell.mjs --socket <ctl.sock> --page-id <pageId> [--port 0] [--quality 70] [--max-width 1280] [--max-height 800]\n"
    );
    process.exit(2);
  }
  return opts;
}

/**
 * 常量时间 Token 比对
 */
function verifyToken(expected, candidate) {
  if (typeof candidate !== "string" || candidate.length === 0) return false;
  const a = Buffer.from(expected, "utf8");
  const b = Buffer.from(candidate, "utf8");
  if (a.length !== b.length) return false;
  return crypto.timingSafeEqual(a, b);
}

/**
 * 判断错误是否属于传输/连接断开类错误
 */
function isDisconnectError(err) {
  if (!err) return false;
  const code = String(err.code || "");
  if (
    code === "EPIPE" ||
    code === "ECONNRESET" ||
    code === "ECONNREFUSED" ||
    code === "ENOENT" ||
    code === "ERR_STREAM_WRITE_AFTER_END" ||
    code === "ERR_SOCKET_CLOSED" ||
    code === "ERR_TIMEOUT"
  ) {
    return true;
  }
  if (err instanceof ProtocolError) return false;
  const msg = String(err.message || "");
  return (
    msg.includes("UDS connection closed") ||
    msg.includes("Client is not connected") ||
    msg.includes("This socket has been ended") ||
    msg.includes("write EPIPE")
  );
}

/**
 * 校验数字在合法区间
 */
function requireFiniteNumber(val, name, min, max, defaultVal = undefined) {
  const num = val === undefined || val === null ? defaultVal : Number(val);
  if (typeof num !== "number" || !Number.isFinite(num) || num < min || num > max) {
    throw new ValidationError(`Invalid numeric parameter '${name}' (expected ${min}..${max})`);
  }
  return num;
}

/**
 * 校验可选字符串长度
 */
function optionalString(val, name, maxLen) {
  if (val === undefined || val === null) return undefined;
  if (typeof val !== "string" || val.length > maxLen) {
    throw new ValidationError(`Invalid string parameter '${name}' (max length ${maxLen})`);
  }
  return val;
}

/**
 * 校验 JSON Content-Type
 */
function assertJsonContentType(req) {
  const raw = String(req.headers["content-type"] || "");
  const mime = raw.split(";")[0].trim().toLowerCase();
  if (mime !== "application/json") {
    throw new ValidationError(
      "Content-Type must be application/json",
      "ERR_UNSUPPORTED_MEDIA_TYPE",
      415
    );
  }
}

/**
 * 读取 HTTP JSON 请求体
 */
function readJsonBody(req, maxBytes = 256 * 1024) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    let total = 0;
    let settled = false;

    req.on("data", (chunk) => {
      if (settled) return;
      total += chunk.length;
      if (total > maxBytes) {
        settled = true;
        reject(new ValidationError("Payload too large", "ERR_PAYLOAD_TOO_LARGE", 413));
        req.destroy();
        return;
      }
      chunks.push(chunk);
    });
    req.on("end", () => {
      if (settled) return;
      settled = true;
      try {
        const raw = Buffer.concat(chunks).toString("utf8");
        const parsed = raw ? JSON.parse(raw) : {};
        if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
          reject(new ValidationError("JSON body must be an object"));
          return;
        }
        resolve(parsed);
      } catch {
        reject(new ValidationError("Malformed JSON body"));
      }
    });
    req.on("error", (err) => {
      if (settled) return;
      settled = true;
      reject(err);
    });
  });
}

function sendJson(res, statusCode, payload) {
  if (!res.headersSent) {
    res.writeHead(statusCode, {
      "Content-Type": "application/json; charset=utf-8",
      "Cache-Control": "no-store",
    });
  }
  if (!res.writableEnded) {
    res.end(JSON.stringify(payload));
  }
}

const opts = parseArgs(process.argv);
const authToken = crypto.randomBytes(24).toString("hex");
let targetPageId = opts.pageId;

const client = new AgentKernelClient({
  socketPath: opts.socket,
  timeoutMs: 10000,
  autoReconnect: false,
});

await client.connect();

/** @type {Set<http.ServerResponse>} */
const sseClients = new Set();
/** @type {Set<Promise<void>>} */
const inflightAcks = new Set();

let frameSeq = 0;
let framesReceived = 0;
let framesAcked = 0;
let framesAckFailed = 0;
let lastAckError = null;
let framesDropped = 0;
let lastFrameTs = 0;
let screencastActive = false;
let screencastStarting = null;
let stopPromise = null;
let switchChain = Promise.resolve();
let graceDisconnectTimer = null;
let shuttingDown = false;
let server = null;
let expectedHost = "";
let expectedOrigin = "";

/**
 * 向所有活跃 SSE 客户端广播命名事件（控制类事件）
 */
function broadcastSseEvent(eventName, payload) {
  if (sseClients.size === 0) return;
  const serialized = `event: ${eventName}\ndata: ${JSON.stringify(payload)}\n\n`;
  for (const res of sseClients) {
    if (res.writableEnded || res.destroyed) continue;
    try {
      res.write(serialized);
    } catch {}
  }
}

/**
 * 监听 UDS 断连/错误：广播终止事件并触发优雅退出
 */
function onClientTransportBroken(reason) {
  if (shuttingDown) return;
  broadcastSseEvent("terminated", {
    code: "ERR_UDS_DISCONNECTED",
    reason: String(reason || "UDS connection closed"),
    ts: Date.now(),
  });
  void gracefulDetachAndExit();
}

client.on("close", () => onClientTransportBroken("UDS connection closed"));
client.on("error", (err) => onClientTransportBroken(err?.message || "UDS connection error"));

/**
 * 监听内核广播的 CDP 事件，过滤当前 targetPageId 的 Page.screencastFrame
 */
client.on("cdp.event", (params) => {
  if (shuttingDown) return;
  if (!params || params.pageId !== targetPageId) return;
  const payload = params.payload;
  if (!payload || payload.method !== "Page.screencastFrame") return;

  const frameParams = payload.params || {};
  const sessionId = frameParams.sessionId;
  const now = Date.now();
  const seq = ++frameSeq;
  framesReceived += 1;
  lastFrameTs = now;

  // 校验 sessionId 并立即异步回发 Page.screencastFrameAck
  if (sessionId === undefined) {
    framesAckFailed += 1;
    lastAckError = "Missing sessionId in Page.screencastFrame";
  } else {
    const ackPageId = targetPageId;
    const ackTask = client
      .sendCdp(ackPageId, "Page.screencastFrameAck", { sessionId })
      .then(() => {
        framesAcked += 1;
      })
      .catch((err) => {
        framesAckFailed += 1;
        lastAckError = String(err?.message || err);
      })
      .finally(() => {
        inflightAcks.delete(ackTask);
      });
    inflightAcks.add(ackTask);
  }

  // 向所有活跃 SSE 客户端广播帧数据（含背压丢帧保护）
  if (sseClients.size > 0) {
    const ssePayload = `data: ${JSON.stringify({
      seq,
      ts: now,
      pageId: targetPageId,
      data: frameParams.data,
      metadata: frameParams.metadata || {},
    })}\n\n`;
    for (const res of sseClients) {
      if (res.writableEnded || res.destroyed) continue;
      if (res.writableNeedDrain || res.writableLength > MAX_SSE_BUFFER_BYTES) {
        framesDropped += 1;
        continue;
      }
      try {
        res.write(ssePayload);
      } catch {
        framesDropped += 1;
      }
    }
  }
});

/**
 * 首个 SSE 客户端连接或切页时按需开启 Page.enable 与 Page.startScreencast
 * 前后均检查 shuttingDown || sseClients.size === 0，防止首客户端秒断导致残留推流
 */
async function ensureScreencastStarted() {
  if (screencastActive || shuttingDown || sseClients.size === 0) return;
  if (screencastStarting) return screencastStarting;

  const startPageId = targetPageId;
  screencastStarting = (async () => {
    if (shuttingDown || sseClients.size === 0 || targetPageId !== startPageId) return;
    await client.sendCdp(startPageId, "Page.enable", {});

    if (shuttingDown || sseClients.size === 0 || targetPageId !== startPageId) return;
    await client.sendCdp(startPageId, "Page.startScreencast", {
      format: "jpeg",
      quality: opts.quality,
      maxWidth: opts.maxWidth,
      maxHeight: opts.maxHeight,
      everyNthFrame: 1,
    });

    if (shuttingDown || sseClients.size === 0 || targetPageId !== startPageId) {
      // 启动完成瞬间已无客户端或已切页/关闭，立即停止推流防止残留
      try {
        await Promise.race([
          client.sendCdp(startPageId, "Page.stopScreencast", {}),
          sleep(2000),
        ]);
      } catch {}
      screencastActive = false;
      return;
    }

    screencastActive = true;
  })();

  try {
    await screencastStarting;
  } finally {
    screencastStarting = null;
  }
}

/**
 * 幂等停止 Screencast (2s 超时保护)，支持单一 stopPromise 复用防止 /detach 并发竞态
 */
function stopScreencastSafely(pageIdOverride = undefined) {
  if (stopPromise) return stopPromise;

  const stopPageId = pageIdOverride || targetPageId;
  const currentPromise = (async () => {
    if (screencastStarting) {
      try {
        await Promise.race([screencastStarting, sleep(1500)]);
      } catch {}
    }
    screencastActive = false;
    if (!client.connected) return;
    try {
      await Promise.race([
        client.sendCdp(stopPageId, "Page.stopScreencast", {}, undefined),
        sleep(2000),
      ]);
    } catch {
      // 忽略关闭阶段连接断开或页面已关闭错误
    }
  })().finally(() => {
    // 仅在非关闭状态（如 /switch）释放 stopPromise 供后续再次调用；
    // 关闭阶段保留同一幂等 promise，确保 Page.stopScreencast 只发送一次。
    if (!shuttingDown && stopPromise === currentPromise) {
      stopPromise = null;
    }
  });

  stopPromise = currentPromise;
  return currentPromise;
}

/**
 * 校验并转发输入事件到 CDP
 */
async function handleInputPayload(body) {
  const t0 = performance.now();
  const kind = optionalString(body?.type, "type", 32);
  if (!kind) {
    throw new ValidationError("Missing input type");
  }

  if (kind === "mouse") {
    const x = requireFiniteNumber(body.x, "x", -10000, 100000, 0);
    const y = requireFiniteNumber(body.y, "y", -10000, 100000, 0);
    const button = optionalString(body.button, "button", 16) || "left";
    if (!ALLOWED_MOUSE_BUTTONS.has(button)) {
      throw new ValidationError(`Unsupported mouse button: ${button}`);
    }
    const action = optionalString(body.action, "action", 24) || "click";
    if (!ALLOWED_MOUSE_ACTIONS.has(action)) {
      throw new ValidationError(`Unsupported mouse action: ${action}`);
    }
    const clickCount = Math.trunc(requireFiniteNumber(body.clickCount, "clickCount", 0, 10, 1));
    const modifiers = Math.trunc(requireFiniteNumber(body.modifiers, "modifiers", 0, 63, 0));
    const defaultButtons = button === "left" ? 1 : button === "right" ? 2 : button === "middle" ? 4 : 0;
    const buttons = Math.trunc(requireFiniteNumber(body.buttons, "buttons", 0, 63, defaultButtons));

    if (action === "move" || action === "mouseMoved") {
      await client.sendCdp(targetPageId, "Input.dispatchMouseEvent", {
        type: "mouseMoved",
        x,
        y,
        button: "none",
        buttons: Math.trunc(requireFiniteNumber(body.buttons, "buttons", 0, 63, 0)),
        modifiers,
      });
    } else if (action === "down" || action === "mousePressed") {
      await client.sendCdp(targetPageId, "Input.dispatchMouseEvent", {
        type: "mousePressed",
        x,
        y,
        button,
        buttons,
        clickCount,
        modifiers,
      });
    } else if (action === "up" || action === "mouseReleased") {
      await client.sendCdp(targetPageId, "Input.dispatchMouseEvent", {
        type: "mouseReleased",
        x,
        y,
        button,
        buttons: 0,
        clickCount,
        modifiers,
      });
    } else if (action === "click") {
      await client.sendCdp(targetPageId, "Input.dispatchMouseEvent", {
        type: "mouseMoved",
        x,
        y,
        button: "none",
        buttons: 0,
        modifiers,
      });
      await client.sendCdp(targetPageId, "Input.dispatchMouseEvent", {
        type: "mousePressed",
        x,
        y,
        button,
        buttons,
        clickCount,
        modifiers,
      });
      await client.sendCdp(targetPageId, "Input.dispatchMouseEvent", {
        type: "mouseReleased",
        x,
        y,
        button,
        buttons: 0,
        clickCount,
        modifiers,
      });
    }
  } else if (kind === "wheel") {
    const x = requireFiniteNumber(body.x, "x", -10000, 100000, 0);
    const y = requireFiniteNumber(body.y, "y", -10000, 100000, 0);
    const deltaX = requireFiniteNumber(body.deltaX, "deltaX", -50000, 50000, 0);
    const deltaY = requireFiniteNumber(body.deltaY, "deltaY", -50000, 50000, 0);
    const modifiers = Math.trunc(requireFiniteNumber(body.modifiers, "modifiers", 0, 63, 0));
    await client.sendCdp(targetPageId, "Input.dispatchMouseEvent", {
      type: "mouseWheel",
      x,
      y,
      deltaX,
      deltaY,
      modifiers,
    });
  } else if (kind === "key") {
    const action = optionalString(body.action || body.eventType, "action", 24) || "press";
    if (!ALLOWED_KEY_ACTIONS.has(action)) {
      throw new ValidationError(`Unsupported key action: ${action}`);
    }
    const key = optionalString(body.key, "key", 64);
    const code = optionalString(body.code, "code", 64);
    const text = optionalString(body.text, "text", 64);
    const modifiers = Math.trunc(requireFiniteNumber(body.modifiers, "modifiers", 0, 63, 0));
    const windowsVirtualKeyCode =
      body.windowsVirtualKeyCode !== undefined
        ? Math.trunc(requireFiniteNumber(body.windowsVirtualKeyCode, "windowsVirtualKeyCode", 0, 65535))
        : undefined;
    const nativeVirtualKeyCode =
      body.nativeVirtualKeyCode !== undefined
        ? Math.trunc(requireFiniteNumber(body.nativeVirtualKeyCode, "nativeVirtualKeyCode", 0, 65535))
        : undefined;

    const common = {
      key,
      code,
      windowsVirtualKeyCode,
      nativeVirtualKeyCode,
      modifiers,
    };

    if (action === "rawKeyDown" || action === "keyDown" || action === "char" || action === "keyUp") {
      await client.sendCdp(targetPageId, "Input.dispatchKeyEvent", {
        type: action,
        ...common,
        text,
      });
    } else {
      await client.sendCdp(targetPageId, "Input.dispatchKeyEvent", {
        type: "rawKeyDown",
        ...common,
      });
      if (text) {
        await client.sendCdp(targetPageId, "Input.dispatchKeyEvent", {
          type: "char",
          ...common,
          text,
        });
      }
      await client.sendCdp(targetPageId, "Input.dispatchKeyEvent", {
        type: "keyUp",
        ...common,
      });
    }
  } else if (kind === "text") {
    if (typeof body.text !== "string" || body.text.length > 4096) {
      throw new ValidationError("Parameter 'text' must be a string with length <= 4096");
    }
    await client.sendCdp(targetPageId, "Input.insertText", {
      text: body.text,
    });
  } else {
    throw new ValidationError(`Unsupported input type: ${kind}`);
  }

  const rttMs = Number((performance.now() - t0).toFixed(3));
  return { ok: true, rttMs };
}

/**
 * 串行切换目标页面
 */
function switchTargetPage(nextPageId) {
  const run = async () => {
    if (shuttingDown) {
      throw new ValidationError("Viewer shell is shutting down", "ERR_SHUTTING_DOWN", 503);
    }
    if (nextPageId === targetPageId) {
      return { ok: true, pageId: targetPageId, switched: false };
    }
    const prevPageId = targetPageId;
    await stopScreencastSafely(prevPageId);
    if (shuttingDown) {
      throw new ValidationError("Viewer shell is shutting down", "ERR_SHUTTING_DOWN", 503);
    }
    targetPageId = nextPageId;
    if (sseClients.size > 0 && !shuttingDown) {
      await ensureScreencastStarted();
    }
    broadcastSseEvent("switched", {
      prevPageId,
      pageId: targetPageId,
      ts: Date.now(),
    });
    return { ok: true, pageId: targetPageId, switched: true };
  };
  const next = switchChain.then(run, run);
  switchChain = next.catch(() => {});
  return next;
}

let exitStarted = false;

/**
 * 幂等优雅退出：停止 Screencast、排空在途 ACK、关闭 SSE/HTTP/UDS 并以 code 0 退出
 */
async function gracefulDetachAndExit() {
  shuttingDown = true;
  if (exitStarted) return;
  exitStarted = true;

  if (graceDisconnectTimer) {
    clearTimeout(graceDisconnectTimer);
    graceDisconnectTimer = null;
  }

  await stopScreencastSafely();

  const pending = [...inflightAcks];
  if (pending.length > 0) {
    await Promise.race([Promise.allSettled(pending), sleep(300)]);
  }

  for (const res of sseClients) {
    try {
      res.end();
    } catch {}
  }
  sseClients.clear();

  if (server) {
    try {
      server.closeAllConnections?.();
      await Promise.race([
        new Promise((resolve) => server.close(() => resolve())),
        sleep(500),
      ]);
    } catch {}
  }

  try {
    await Promise.race([client.close(), sleep(500)]);
  } catch {}

  process.exit(0);
}

/**
 * 校验本地回环 Host 与同源 Origin
 */
function checkLoopbackSecurity(req, res) {
  const host = String(req.headers.host || "");
  if (expectedHost && host !== expectedHost) {
    sendJson(res, 403, {
      ok: false,
      code: "ERR_FORBIDDEN_HOST",
      error: `Forbidden Host header: ${host}`,
    });
    return false;
  }
  const origin = req.headers.origin;
  if (origin !== undefined && origin !== "" && origin !== expectedOrigin) {
    sendJson(res, 403, {
      ok: false,
      code: "ERR_FORBIDDEN_ORIGIN",
      error: `Forbidden Origin header: ${origin}`,
    });
    return false;
  }
  return true;
}

server = http.createServer(async (req, res) => {
  if (!checkLoopbackSecurity(req, res)) return;

  const reqUrl = new URL(req.url || "/", `http://${expectedHost || "127.0.0.1"}`);

  try {
    if (req.method === "GET" && reqUrl.pathname === "/") {
      res.writeHead(200, {
        "Content-Type": "text/html; charset=utf-8",
        "Cache-Control": "no-store",
      });
      res.end(VIEWER_HTML_CACHE);
      return;
    }

    if (req.method === "GET" && reqUrl.pathname === "/stream") {
      if (!verifyToken(authToken, reqUrl.searchParams.get("token") || "")) {
        sendJson(res, 401, {
          ok: false,
          code: "ERR_UNAUTHORIZED",
          error: "Invalid or missing viewer token",
        });
        return;
      }
      if (shuttingDown) {
        sendJson(res, 503, {
          ok: false,
          code: "ERR_SHUTTING_DOWN",
          error: "Viewer shell is shutting down",
        });
        return;
      }

      if (graceDisconnectTimer) {
        clearTimeout(graceDisconnectTimer);
        graceDisconnectTimer = null;
      }

      res.writeHead(200, {
        "Content-Type": "text/event-stream",
        "Cache-Control": "no-cache, no-transform",
        Connection: "keep-alive",
        "X-Accel-Buffering": "no",
      });
      res.socket?.setNoDelay?.(true);
      res.write(": stream-open\n\n");
      sseClients.add(res);

      let cleaned = false;
      const cleanup = () => {
        if (cleaned) return;
        cleaned = true;
        sseClients.delete(res);
        if (sseClients.size === 0 && !shuttingDown) {
          graceDisconnectTimer = setTimeout(() => {
            if (sseClients.size === 0 && !shuttingDown) {
              void gracefulDetachAndExit();
            }
          }, 500);
        }
      };

      req.on("close", cleanup);
      res.on("error", cleanup);

      try {
        await ensureScreencastStarted();
      } catch (err) {
        if (!res.writableEnded && !res.destroyed) {
          res.write(
            `event: error\ndata: ${JSON.stringify({
              code: err?.code || null,
              message: String(err?.message || err),
            })}\n\n`
          );
        }
      }
      return;
    }

    // 以下 API 路由均强制校验 X-Viewer-Token
    const headerToken = String(req.headers["x-viewer-token"] || "");

    if (req.method === "GET" && reqUrl.pathname === "/stats") {
      if (!verifyToken(authToken, headerToken)) {
        sendJson(res, 401, {
          ok: false,
          code: "ERR_UNAUTHORIZED",
          error: "Invalid or missing X-Viewer-Token",
        });
        return;
      }
      // 快照当前在途 ACK，做单次竞速，避免高频流下每次白等 300ms
      const pending = [...inflightAcks];
      if (pending.length > 0) {
        await Promise.race([Promise.allSettled(pending), sleep(300)]);
      }
      sendJson(res, 200, {
        pageId: targetPageId,
        framesReceived,
        framesAcked,
        framesAckFailed,
        lastAckError,
        framesDropped,
        lastFrameTs,
        activeClients: sseClients.size,
      });
      return;
    }

    if (req.method === "POST" && reqUrl.pathname === "/input") {
      if (!verifyToken(authToken, headerToken)) {
        sendJson(res, 401, {
          ok: false,
          code: "ERR_UNAUTHORIZED",
          error: "Invalid or missing X-Viewer-Token",
        });
        return;
      }
      if (shuttingDown) {
        sendJson(res, 503, {
          ok: false,
          code: "ERR_SHUTTING_DOWN",
          error: "Viewer shell is shutting down",
        });
        return;
      }
      assertJsonContentType(req);
      const body = await readJsonBody(req);
      const out = await handleInputPayload(body);
      sendJson(res, 200, out);
      return;
    }

    if (req.method === "POST" && reqUrl.pathname === "/switch") {
      if (!verifyToken(authToken, headerToken)) {
        sendJson(res, 401, {
          ok: false,
          code: "ERR_UNAUTHORIZED",
          error: "Invalid or missing X-Viewer-Token",
        });
        return;
      }
      if (shuttingDown) {
        sendJson(res, 503, {
          ok: false,
          code: "ERR_SHUTTING_DOWN",
          error: "Viewer shell is shutting down",
        });
        return;
      }
      assertJsonContentType(req);
      const body = await readJsonBody(req);
      const nextPageId = optionalString(body.pageId, "pageId", 128);
      if (!nextPageId) {
        throw new ValidationError("Missing or empty 'pageId'");
      }
      const out = await switchTargetPage(nextPageId);
      sendJson(res, 200, out);
      return;
    }

    if (req.method === "POST" && reqUrl.pathname === "/detach") {
      if (!verifyToken(authToken, headerToken)) {
        sendJson(res, 401, {
          ok: false,
          code: "ERR_UNAUTHORIZED",
          error: "Invalid or missing X-Viewer-Token",
        });
        return;
      }
      // 立即置 shuttingDown=true 阻止新 /stream、/input、/switch 并发进入
      shuttingDown = true;
      await stopScreencastSafely();
      sendJson(res, 200, { ok: true, detached: true });
      setImmediate(() => {
        void gracefulDetachAndExit();
      });
      return;
    }

    sendJson(res, 404, { ok: false, code: "ERR_NOT_FOUND", error: "Not Found" });
  } catch (err) {
    const code = err?.code || null;
    const message = String(err?.message || err);

    if (
      code === "ERR_SENSITIVE_ACTION_REQUIRES_HUMAN" ||
      code === "ERR_HUMAN_IN_CONTROL"
    ) {
      broadcastSseEvent("guard", {
        code,
        message,
        pageId: targetPageId,
        ts: Date.now(),
      });
      sendJson(res, 423, { ok: false, code, error: message });
      return;
    }

    if (err instanceof ValidationError) {
      sendJson(res, err.status || 400, { ok: false, code: err.code, error: message });
      return;
    }

    if (!client.connected || isDisconnectError(err)) {
      sendJson(res, 503, {
        ok: false,
        code: code || "ERR_SERVICE_UNAVAILABLE",
        error: message,
      });
      return;
    }

    sendJson(res, 400, { ok: false, code, error: message });
  }
});

await new Promise((resolve, reject) => {
  server.once("error", reject);
  server.listen(opts.port, "127.0.0.1", resolve);
});

const address = server.address();
const boundPort = typeof address === "object" && address ? address.port : opts.port;
expectedHost = `127.0.0.1:${boundPort}`;
expectedOrigin = `http://${expectedHost}`;

const readyInfo = {
  ready: true,
  url: `http://${expectedHost}/`,
  viewerUrl: `http://${expectedHost}/?token=${authToken}`,
  token: authToken,
  pageId: targetPageId,
  pid: process.pid,
};

process.stdout.write(JSON.stringify(readyInfo) + "\n");

process.once("SIGTERM", () => {
  void gracefulDetachAndExit();
});
process.once("SIGINT", () => {
  void gracefulDetachAndExit();
});
