import assert from "node:assert/strict";
import { spawn, spawnSync } from "node:child_process";
import fs from "node:fs";
import net from "node:net";
import os from "node:os";
import path from "node:path";
import readline from "node:readline";
import test from "node:test";
import { fileURLToPath, pathToFileURL } from "node:url";

import { AgentKernelClient, ProtocolError } from "../../clients/protocol/client.mjs";
import {
  detectUsableDisplay,
  getPromoteLockPath,
  promoteAndExecuteTakeover,
  promoteDaemon,
} from "../../clients/protocol/daemon-promote.mjs";

const REPO_ROOT = path.resolve(
  path.dirname(fileURLToPath(import.meta.url)),
  "../.."
);
const PACKAGE_SCRIPT = path.join(REPO_ROOT, "scripts", "package-gador.sh");
const PROMOTE_CLI = path.join(REPO_ROOT, "clients", "cli", "gador-promote.mjs");
const MCP_ENTRY = path.join(REPO_ROOT, "clients", "mcp-server", "index.mjs");
const FRAMING_URL = pathToFileURL(
  path.join(REPO_ROOT, "clients", "protocol", "framing.mjs")
).href;

/* ------------------------------------------------------------------ *
 * 隔离测试辅助：mock UDS daemon、mock launcher、MCP stdio harness
 * ------------------------------------------------------------------ */

function isPidAlive(pid) {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  try {
    process.kill(pid, 0);
  } catch (err) {
    return !(err && (err.code === "ESRCH" || err.code === "EINVAL"));
  }
  try {
    if (/^State:\s*Z/m.test(fs.readFileSync(`/proc/${pid}/status`, "utf8"))) {
      return false;
    }
  } catch {}
  return true;
}

function killPidQuiet(pid) {
  if (!Number.isInteger(pid) || pid <= 0) return;
  try {
    process.kill(pid, "SIGTERM");
  } catch {}
  try {
    setTimeout(() => {
      try {
        process.kill(pid, "SIGKILL");
      } catch {}
    }, 300).unref();
  } catch {}
}

function readSingletonLockPid(dataDir) {
  const lockPath = path.join(dataDir, "SingletonLock");
  let target = null;
  try {
    target = fs.readlinkSync(lockPath);
  } catch {
    try {
      target = fs.readFileSync(lockPath, "utf8");
    } catch {}
  }
  if (!target) return null;
  const m = /(\d+)\s*$/.exec(String(target).trim());
  return m ? Number(m[1]) : null;
}

function writeMockDaemonScript(tmpDir) {
  const scriptPath = path.join(tmpDir, "mock-daemon.mjs");
  const source = `
import fs from "node:fs";
import net from "node:net";
import path from "node:path";
import { encodeFrame, FrameDecoder } from ${JSON.stringify(FRAMING_URL)};

const args = process.argv.slice(2);
function getArg(prefix, fallback = "") {
  for (let i = 0; i < args.length; i++) {
    if (args[i].startsWith(prefix + "=")) return args[i].slice(prefix.length + 1);
    if (args[i] === prefix && args[i + 1]) return args[i + 1];
  }
  return fallback;
}

const socketPath = getArg("--agent-socket") || process.env.AGENT_KERNEL_SOCKET;
const dataDir = getArg("--user-data-dir") || process.env.GADOR_DATA_DIR;
const viewMountAvailable = getArg("--mock-view-mount", "false") === "true";
const sensitiveOnType = getArg("--mock-sensitive-type", "false") === "true";
const strictIsolation = getArg("--mock-strict-isolation", "false") === "true";
const failListRpc = getArg("--mock-fail-list", "false") === "true";
const pidLogPath = getArg("--mock-pid-log", "");

fs.mkdirSync(path.dirname(socketPath), { recursive: true });
if (dataDir) {
  fs.mkdirSync(dataDir, { recursive: true });
  const lockPath = path.join(dataDir, "SingletonLock");
  try { fs.unlinkSync(lockPath); } catch {}
  fs.symlinkSync("testhost-" + process.pid, lockPath);
}
if (pidLogPath) {
  fs.appendFileSync(pidLogPath, String(process.pid) + "\\n");
}
try { fs.unlinkSync(socketPath); } catch {}

let seq = 1;
const spaces = new Map();
const pages = new Map();
const agents = new Map();
let lastAgentId = null;
let registerCount = 0;

function makeError(id, code, message, data) {
  return { id, error: { code, message, ...(data !== undefined ? { data } : {}) } };
}

function handleRpc(req, connState) {
  const { id, method, params = {} } = req;
  const callerAgentId = connState?.agentId || "";
  const isHost = Boolean(params.fromHost) && !callerAgentId;
  switch (method) {
    case "agent.capabilities":
      return {
        id,
        result: {
          protocolVersion: "1.0",
          runtimeMode: "daemon",
          viewMountAvailable,
          authModes: ["shared", "private"],
          pid: process.pid,
        },
      };
    case "agent.register": {
      registerCount += 1;
      const agentId = "agent-" + process.pid + "-" + registerCount;
      lastAgentId = agentId;
      if (connState) connState.agentId = agentId;
      agents.set(agentId, {
        agentId,
        agentName: params.agentName || "unknown",
        pid: process.pid,
      });
      return {
        id,
        result: {
          registered: true,
          agentId,
          agentName: params.agentName || "unknown",
          pid: process.pid,
        },
      };
    }
    case "agent.unregister":
      agents.delete(params.agentId);
      return { id, result: { unregistered: true } };
    case "agent.heartbeat":
      return { id, result: { ok: true, agentId: params.agentId || lastAgentId } };
    case "agent.list":
      return {
        id,
        result: {
          agents: Array.from(agents.values()),
          waitingCount: agents.size,
          daemonPid: process.pid,
        },
      };
    case "agent.status":
      return {
        id,
        result: {
          registered: agents.size > 0,
          agentId: lastAgentId,
          registerCount,
          daemonPid: process.pid,
          assignedPages: [],
          unassignedPersistentPages: [],
        },
      };
    case "space.create": {
      const spaceId = "sp-" + process.pid + "-" + seq++;
      const sp = {
        spaceId,
        authMode: params.authMode === "private" ? "private" : "shared",
        name: params.name || spaceId,
        controlState: "AGENT_RUNNING",
      };
      spaces.set(spaceId, sp);
      return { id, result: sp };
    }
    case "space.list":
      if (failListRpc) {
        return makeError(id, "ERR_INTERNAL", "Simulated space.list failure");
      }
      return { id, result: { spaces: Array.from(spaces.values()) } };
    case "space.close":
      spaces.delete(params.spaceId);
      for (const [pidKey, pg] of pages.entries()) {
        if (pg.spaceId === params.spaceId) pages.delete(pidKey);
      }
      return { id, result: { closed: true, spaceId: params.spaceId } };
    case "page.open": {
      const sp = spaces.get(params.spaceId);
      if (!sp) return makeError(id, "ERR_NOT_FOUND", "Space not found: " + params.spaceId);
      const pageId = "pg-" + process.pid + "-" + seq++;
      const pg = {
        pageId,
        spaceId: params.spaceId,
        url: params.url || "about:blank",
        viewport: params.viewport || { width: 1280, height: 800 },
        isNativeTab: false,
        assignedAgentId: callerAgentId,
      };
      pages.set(pageId, pg);
      return { id, result: pg };
    }
    case "page.list": {
      if (failListRpc) {
        return makeError(id, "ERR_INTERNAL", "Simulated page.list failure");
      }
      const list = Array.from(pages.values()).filter((p) => {
        if (params.spaceId && p.spaceId !== params.spaceId) return false;
        if (strictIsolation && !isHost && p.assignedAgentId && p.assignedAgentId !== callerAgentId) {
          return false;
        }
        return true;
      });
      return { id, result: { pages: list } };
    }
    case "page.close":
      pages.delete(params.pageId);
      return { id, result: { closed: true, pageId: params.pageId } };
    case "page.attachView": {
      if (!viewMountAvailable) {
        return makeError(
          id,
          "ERR_VIEW_MOUNT_UNAVAILABLE",
          "Headless daemon cannot mount AgentViewWindow"
        );
      }
      const pg = pages.get(params.pageId);
      if (!pg) return makeError(id, "ERR_NOT_FOUND", "Page not found: " + params.pageId);
      return {
        id,
        result: {
          pageId: pg.pageId,
          spaceId: pg.spaceId,
          viewMounted: true,
          interactive: Boolean(params.interactive),
          daemonPid: process.pid,
        },
      };
    }
    case "takeover.request": {
      if (!viewMountAvailable) {
        return makeError(
          id,
          "ERR_VIEW_MOUNT_UNAVAILABLE",
          "Headless daemon cannot mount AgentViewWindow for takeover"
        );
      }
      const sp = spaces.get(params.spaceId);
      if (!sp) return makeError(id, "ERR_NOT_FOUND", "Space not found: " + params.spaceId);
      if (params.pageId && !pages.has(params.pageId)) {
        return makeError(id, "ERR_PAGE_NOT_FOUND", "Page not found: " + params.pageId);
      }
      sp.controlState = "USER_ACTIVE";
      return {
        id,
        result: {
          spaceId: sp.spaceId,
          pageId: params.pageId || null,
          controlState: "USER_ACTIVE",
          viewMounted: true,
          reason: params.reason || "human_takeover_required",
          daemonPid: process.pid,
        },
      };
    }
    case "takeover.release": {
      const sp = spaces.get(params.spaceId);
      if (!sp) return makeError(id, "ERR_NOT_FOUND", "Space not found: " + params.spaceId);
      sp.controlState = "AGENT_RUNNING";
      return { id, result: { spaceId: sp.spaceId, controlState: "AGENT_RUNNING" } };
    }
    case "cdp.send": {
      const pg = pages.get(params.pageId);
      if (!pg) return makeError(id, "ERR_NOT_FOUND", "Page not found: " + params.pageId);
      if (sensitiveOnType && params.cdpMethod === "Input.insertText") {
        return makeError(
          id,
          "ERR_SENSITIVE_ACTION_REQUIRES_HUMAN",
          "Sensitive password input requires human takeover",
          { pageId: pg.pageId, reason: "password_input" }
        );
      }
      if (params.cdpMethod === "Runtime.evaluate") {
        return { id, result: { result: { value: JSON.stringify({ ok: true }) } } };
      }
      return { id, result: { result: {} } };
    }
    default:
      return makeError(id, "ERR_METHOD_NOT_FOUND", "Unknown method: " + method);
  }
}

const server = net.createServer((conn) => {
  const decoder = new FrameDecoder();
  const connState = { agentId: "" };
  conn.on("data", (chunk) => {
    let msgs = [];
    try {
      msgs = decoder.push(chunk);
    } catch {
      conn.destroy();
      return;
    }
    for (const msg of msgs) {
      const resp = handleRpc(msg, connState);
      if (resp && conn.writable) {
        conn.write(encodeFrame(resp));
      }
    }
  });
});

server.listen(socketPath, () => {
  process.stdout.write("READY " + process.pid + "\\n");
});

function shutdown() {
  server.close(() => process.exit(0));
  setTimeout(() => process.exit(0), 200).unref();
}
process.on("SIGTERM", shutdown);
process.on("SIGINT", shutdown);
`;
  fs.writeFileSync(scriptPath, source, { mode: 0o755 });
  return scriptPath;
}

async function startMockDaemon(
  scriptPath,
  {
    socketPath,
    dataDir,
    viewMountAvailable = false,
    sensitiveOnType = false,
    strictIsolation = false,
    failListRpc = false,
    pidLogPath = "",
    headlessCmdline = !viewMountAvailable,
  }
) {
  const args = [
    scriptPath,
    "--agent-daemon",
    ...(headlessCmdline ? ["--ozone-platform=headless"] : ["--ozone-platform=wayland"]),
    `--user-data-dir=${dataDir}`,
    `--agent-socket=${socketPath}`,
    `--mock-view-mount=${viewMountAvailable ? "true" : "false"}`,
    `--mock-sensitive-type=${sensitiveOnType ? "true" : "false"}`,
    `--mock-strict-isolation=${strictIsolation ? "true" : "false"}`,
    `--mock-fail-list=${failListRpc ? "true" : "false"}`,
    ...(pidLogPath ? [`--mock-pid-log=${pidLogPath}`] : []),
  ];
  const proc = spawn(process.execPath, args, {
    stdio: ["ignore", "pipe", "pipe"],
  });

  await new Promise((resolve, reject) => {
    let stdout = "";
    let stderr = "";
    const timer = setTimeout(
      () => reject(new Error(`mock daemon start timeout: ${stderr}`)),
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
      reject(new Error(`mock daemon exited early (${code}): ${stderr}`));
    });
  });

  return {
    pid: proc.pid,
    proc,
    async stop() {
      if (proc.exitCode === null) {
        proc.kill("SIGTERM");
        await new Promise((r) => proc.once("exit", r));
      }
    },
  };
}

function writeMockLauncher(tmpDir, daemonScriptPath, { delayMs = 0, pidLogPath = "" } = {}) {
  const launcherPath = path.join(tmpDir, "mock-launcher.mjs");
  const source = `#!/usr/bin/env node
import { spawn } from "node:child_process";

const args = process.argv.slice(2);
const delayMs = ${Number(delayMs)};

function launch() {
  const child = spawn(
    process.execPath,
    [
      ${JSON.stringify(daemonScriptPath)},
      ...args,
      "--mock-view-mount=true",
      ${pidLogPath ? JSON.stringify(`--mock-pid-log=${pidLogPath}`) : '""'},
    ].filter(Boolean),
    {
      detached: true,
      stdio: "ignore",
      env: process.env,
    }
  );
  child.unref();
}

if (delayMs > 0) {
  setTimeout(launch, delayMs);
} else {
  launch();
}
`;
  fs.writeFileSync(launcherPath, source, { mode: 0o755 });
  return launcherPath;
}

function readLauncherSourceFromPackageScript() {
  const lines = fs.readFileSync(PACKAGE_SCRIPT, "utf8").split("\n");
  const start = lines.findIndex((l) => /^cat > "\$DIST_DIR\/bin\/gador" <<'EOF'$/.test(l));
  assert.ok(start >= 0, "package-gador.sh must generate bin/gador via a heredoc");
  const end = lines.findIndex((l, i) => i > start && l === "EOF");
  assert.ok(end > start, "launcher heredoc must be terminated by EOF");
  return lines.slice(start + 1, end).join("\n") + "\n";
}

function createMcpStdioHarness(socketPath, extraEnv = {}) {
  const proc = spawn(process.execPath, [MCP_ENTRY], {
    env: {
      ...process.env,
      AGENT_KERNEL_SOCKET: socketPath,
      GADOR_MCP_NO_AUTOBOOT: "1",
      ...extraEnv,
    },
    stdio: ["pipe", "pipe", "pipe"],
  });

  let stderr = "";
  proc.stderr.on("data", (d) => {
    stderr += d.toString("utf8");
  });

  const pending = new Map();
  let nextId = 1;
  const rl = readline.createInterface({ input: proc.stdout });
  rl.on("line", (line) => {
    const trimmed = line.trim();
    if (!trimmed) return;
    const msg = JSON.parse(trimmed);
    const entry = pending.get(msg.id);
    if (!entry) return;
    pending.delete(msg.id);
    clearTimeout(entry.timer);
    if (msg.error) {
      entry.reject(new Error(`MCP error ${msg.error.code}: ${msg.error.message}`));
    } else {
      entry.resolve(msg.result);
    }
  });

  return {
    request(method, params = {}, timeoutMs = 15000) {
      const id = nextId++;
      return new Promise((resolve, reject) => {
        const timer = setTimeout(
          () => reject(new Error(`MCP request ${method} timed out. stderr=${stderr}`)),
          timeoutMs
        );
        pending.set(id, { resolve, reject, timer });
        proc.stdin.write(
          JSON.stringify({ jsonrpc: "2.0", id, method, params }) + "\n"
        );
      });
    },
    notify(method, params = {}) {
      proc.stdin.write(
        JSON.stringify({ jsonrpc: "2.0", method, params }) + "\n"
      );
    },
    async close() {
      rl.close();
      proc.stdin.end();
      if (proc.exitCode === null) {
        await new Promise((r) => proc.once("exit", r));
      }
    },
  };
}

function cleanupIsolatedDir(tmpDir, dataDir, pidLogPath) {
  const pids = new Set();
  if (pidLogPath && fs.existsSync(pidLogPath)) {
    const lines = fs.readFileSync(pidLogPath, "utf8").split("\n");
    for (const l of lines) {
      const n = Number(l.trim());
      if (Number.isInteger(n) && n > 0) pids.add(n);
    }
  }
  const lockPid = readSingletonLockPid(dataDir);
  if (lockPid) pids.add(lockPid);
  for (const pid of pids) {
    if (pid !== process.pid) killPidQuiet(pid);
  }
  fs.rmSync(tmpDir, { recursive: true, force: true });
}

/* ------------------------------------------------------------------ *
 * G1: detectUsableDisplay 精确分支覆盖（fsModule mock）
 * ------------------------------------------------------------------ */

test("G1: detectUsableDisplay covers /run/user/<uid> fallback, ambiguity, .lock ignore, and explicit empty XDG_RUNTIME_DIR", () => {
  // 1) WAYLAND_DISPLAY 直接命中
  assert.deepEqual(
    detectUsableDisplay({ WAYLAND_DISPLAY: "wayland-2" }, { uid: 1000 }),
    { available: true, platform: "wayland", envPatch: {} }
  );

  // 2) XDG_RUNTIME_DIR 未设 → 回退扫描 /run/user/<uid>，忽略 .lock 与非 socket 文件
  const scannedDirs = [];
  const uniqueFs = {
    readdirSync(dir) {
      scannedDirs.push(dir);
      return ["wayland-0", "wayland-0.lock", "wayland-9", "pipewire-0"];
    },
    statSync(fullPath) {
      const base = path.basename(fullPath);
      return { isSocket: () => base === "wayland-0" };
    },
  };
  const uniqueRes = detectUsableDisplay({}, { uid: 1042, fsModule: uniqueFs });
  assert.deepEqual(scannedDirs, ["/run/user/1042"]);
  assert.deepEqual(uniqueRes, {
    available: true,
    platform: "wayland",
    envPatch: { WAYLAND_DISPLAY: "wayland-0", XDG_RUNTIME_DIR: "/run/user/1042" },
  });

  // 3) 双 Wayland socket 歧义 → 不猜测，无 DISPLAY 时返回 no_display；有 DISPLAY 时回退 x11
  const ambiguousFs = {
    readdirSync: () => ["wayland-0", "wayland-1", "wayland-0.lock"],
    statSync: (p) => ({ isSocket: () => !p.endsWith(".lock") }),
  };
  assert.deepEqual(
    detectUsableDisplay({}, { uid: 1042, fsModule: ambiguousFs }),
    { available: false, platform: null, envPatch: {}, reason: "no_display" }
  );
  assert.deepEqual(
    detectUsableDisplay({ DISPLAY: ":0" }, { uid: 1042, fsModule: ambiguousFs }),
    { available: true, platform: "x11", envPatch: {} }
  );

  // 4) 仅 .lock 或普通文件 → 不算可用 Wayland socket
  const lockOnlyFs = {
    readdirSync: () => ["wayland-0.lock", "wayland-1"],
    statSync: () => ({ isSocket: () => false }),
  };
  assert.deepEqual(
    detectUsableDisplay({}, { uid: 1042, fsModule: lockOnlyFs }),
    { available: false, platform: null, envPatch: {}, reason: "no_display" }
  );

  // 5) 显式空 XDG_RUNTIME_DIR="" → 绝不回退扫描 /run/user/<uid>
  let called = false;
  const strictNoFallbackFs = {
    readdirSync() {
      called = true;
      return ["wayland-0"];
    },
    statSync: () => ({ isSocket: () => true }),
  };
  const emptyRes = detectUsableDisplay(
    { XDG_RUNTIME_DIR: "" },
    { uid: 1042, fsModule: strictNoFallbackFs }
  );
  assert.equal(called, false, "must not scan /run/user/<uid> when XDG_RUNTIME_DIR is explicitly empty");
  assert.deepEqual(emptyRes, {
    available: false,
    platform: null,
    envPatch: {},
    reason: "no_display",
  });
});

/* ------------------------------------------------------------------ *
 * G2: 幂等与无显示器护栏
 * ------------------------------------------------------------------ */

test("G2: promoteDaemon & gador-promote.mjs are idempotent when viewMountAvailable is already true", async (t) => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "gador-promote-g2-idemp-"));
  const dataDir = path.join(tmpDir, "profile");
  const socketPath = path.join(tmpDir, "ctl.sock");
  const pidLogPath = path.join(tmpDir, "pids.log");
  const daemonScript = writeMockDaemonScript(tmpDir);

  const daemon = await startMockDaemon(daemonScript, {
    socketPath,
    dataDir,
    viewMountAvailable: true,
    pidLogPath,
  });
  t.after(async () => {
    await daemon.stop();
    cleanupIsolatedDir(tmpDir, dataDir, pidLogPath);
  });

  let spawnCount = 0;
  const res = await promoteDaemon({
    socketPath,
    dataDir,
    env: { XDG_RUNTIME_DIR: "" },
    spawnFn: () => {
      spawnCount += 1;
      throw new Error("spawnFn must not be called when already capable");
    },
  });
  assert.equal(res.promoted, false);
  assert.equal(res.alreadyCapable, true);
  assert.equal(res.viewMountAvailable, true);
  assert.equal(spawnCount, 0);
  assert.equal(isPidAlive(daemon.pid), true, "existing capable daemon must stay alive");

  // CLI 幂等验证
  const cli = spawnSync(
    process.execPath,
    [PROMOTE_CLI, "--agent-socket", socketPath, "--user-data-dir", dataDir],
    {
      env: { PATH: process.env.PATH, HOME: tmpDir, XDG_RUNTIME_DIR: "" },
      encoding: "utf8",
      timeout: 10000,
    }
  );
  assert.equal(cli.status, 0, `expected CLI exit 0, stderr=${cli.stderr}`);
  const cliJson = JSON.parse(cli.stdout);
  assert.equal(cliJson.promoted, false);
  assert.equal(cliJson.alreadyCapable, true);
  assert.equal(isPidAlive(daemon.pid), true);
});

test("G2: no-display guard blocks promoteDaemon & CLI with ERR_VIEW_MOUNT_UNAVAILABLE and preserves headless daemon", async (t) => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "gador-promote-g2-nodisp-"));
  const dataDir = path.join(tmpDir, "profile");
  const socketPath = path.join(tmpDir, "ctl.sock");
  const pidLogPath = path.join(tmpDir, "pids.log");
  const daemonScript = writeMockDaemonScript(tmpDir);

  const daemon = await startMockDaemon(daemonScript, {
    socketPath,
    dataDir,
    viewMountAvailable: false,
    pidLogPath,
  });
  t.after(async () => {
    await daemon.stop();
    cleanupIsolatedDir(tmpDir, dataDir, pidLogPath);
  });

  let spawnCount = 0;
  await assert.rejects(
    () =>
      promoteDaemon({
        socketPath,
        dataDir,
        env: { XDG_RUNTIME_DIR: "" },
        spawnFn: () => {
          spawnCount += 1;
        },
      }),
    (err) => {
      assert.ok(err instanceof ProtocolError);
      assert.equal(err.code, "ERR_VIEW_MOUNT_UNAVAILABLE");
      assert.equal(err.data?.promoteBlockedReason, "no_display");
      return true;
    }
  );
  assert.equal(spawnCount, 0);
  assert.equal(isPidAlive(daemon.pid), true, "headless daemon must stay alive when display is missing");

  // CLI 护栏验证（退出码 1）
  const cli = spawnSync(
    process.execPath,
    [PROMOTE_CLI, "--agent-socket", socketPath, "--user-data-dir", dataDir],
    {
      env: { PATH: process.env.PATH, HOME: tmpDir, XDG_RUNTIME_DIR: "" },
      encoding: "utf8",
      timeout: 10000,
    }
  );
  assert.equal(cli.status, 1, `expected CLI exit 1, stdout=${cli.stdout}`);
  const errJson = JSON.parse(cli.stderr);
  assert.equal(errJson.code, "ERR_VIEW_MOUNT_UNAVAILABLE");
  assert.equal(errJson.data?.promoteBlockedReason, "no_display");
  assert.equal(isPidAlive(daemon.pid), true);

  // 验证原 UDS 仍正常响应
  const client = new AgentKernelClient({ socketPath, timeoutMs: 2000 });
  await client.connect();
  try {
    const caps = await client.call("agent.capabilities", {});
    assert.equal(caps.viewMountAvailable, false);
    assert.equal(caps.pid, daemon.pid);
  } finally {
    await client.close();
  }
});

/* ------------------------------------------------------------------ *
 * G3: headless 替换与 shared 状态恢复 + bin/gador --promote 启动器路由
 * ------------------------------------------------------------------ */

test("G3: promoteDaemon replaces headless daemon, restores shared spaces/pages by URL, and reports lostPrivateSpaces", async (t) => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "gador-promote-g3-core-"));
  const dataDir = path.join(tmpDir, "profile");
  const socketPath = path.join(tmpDir, "ctl.sock");
  const pidLogPath = path.join(tmpDir, "pids.log");
  const daemonScript = writeMockDaemonScript(tmpDir);
  const mockLauncher = writeMockLauncher(tmpDir, daemonScript, { pidLogPath });

  const oldDaemon = await startMockDaemon(daemonScript, {
    socketPath,
    dataDir,
    viewMountAvailable: false,
    pidLogPath,
  });
  t.after(() => {
    cleanupIsolatedDir(tmpDir, dataDir, pidLogPath);
  });

  // 预先在 headless daemon 中创建 shared 空间（2 页）和 private 空间（1 页）
  const setupClient = new AgentKernelClient({ socketPath, timeoutMs: 3000 });
  await setupClient.connect();
  const sharedSp = await setupClient.call("space.create", {
    authMode: "shared",
    name: "work-shared",
  });
  const sharedPg1 = await setupClient.call("page.open", {
    spaceId: sharedSp.spaceId,
    url: "https://example.com/alpha",
  });
  const sharedPg2 = await setupClient.call("page.open", {
    spaceId: sharedSp.spaceId,
    url: "https://example.com/beta",
  });
  const privSp = await setupClient.call("space.create", {
    authMode: "private",
    name: "ephemeral-otr",
  });
  await setupClient.call("page.open", {
    spaceId: privSp.spaceId,
    url: "https://example.com/secret",
  });
  await setupClient.close();

  const res = await promoteDaemon({
    socketPath,
    dataDir,
    launcherBin: mockLauncher,
    env: {
      PATH: process.env.PATH,
      HOME: tmpDir,
      WAYLAND_DISPLAY: "wayland-test-0",
      XDG_RUNTIME_DIR: tmpDir,
    },
    timeoutMs: 10000,
  });

  assert.equal(res.promoted, true);
  assert.equal(res.alreadyCapable, false);
  assert.equal(res.viewMountAvailable, true);
  assert.equal(res.displayPlatform, "wayland");
  assert.equal(res.restoredSharedSpaces, 1);
  assert.equal(res.restoredSharedPages, 2);
  assert.deepEqual(res.lostPrivateSpaces, [privSp.spaceId]);

  const newSpaceId = res.spaceIdMap[sharedSp.spaceId];
  const newPg1 = res.pageIdMap[sharedPg1.pageId];
  const newPg2 = res.pageIdMap[sharedPg2.pageId];
  assert.ok(newSpaceId && newSpaceId !== sharedSp.spaceId);
  assert.ok(newPg1 && newPg1 !== sharedPg1.pageId);
  assert.ok(newPg2 && newPg2 !== sharedPg2.pageId);

  // 旧进程已退出
  assert.equal(isPidAlive(oldDaemon.pid), false, "old headless daemon must be terminated");

  // 验证新 daemon 状态
  const verifyClient = new AgentKernelClient({ socketPath, timeoutMs: 3000 });
  await verifyClient.connect();
  try {
    const caps = await verifyClient.call("agent.capabilities", {});
    assert.equal(caps.viewMountAvailable, true);
    assert.notEqual(caps.pid, oldDaemon.pid);

    const { spaces } = await verifyClient.call("space.list", {});
    assert.equal(spaces.length, 1);
    assert.equal(spaces[0].spaceId, newSpaceId);
    assert.equal(spaces[0].authMode, "shared");

    const { pages } = await verifyClient.call("page.list", {});
    const urlsById = Object.fromEntries(pages.map((p) => [p.pageId, p.url]));
    assert.equal(urlsById[newPg1], "https://example.com/alpha");
    assert.equal(urlsById[newPg2], "https://example.com/beta");
  } finally {
    await verifyClient.close();
  }
});

test("G3: bin/gador --promote launcher routes to gador-promote.mjs and replaces headless daemon end-to-end", async (t) => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "gador-promote-g3-bin-"));
  const binDir = path.join(tmpDir, "bin");
  const engineDir = path.join(tmpDir, "lib", "gador-engine");
  const modDir = path.join(tmpDir, "modules");
  const dataDir = path.join(tmpDir, "profile");
  const socketPath = path.join(tmpDir, "ctl.sock");
  const pidLogPath = path.join(tmpDir, "pids.log");
  for (const d of [binDir, engineDir, modDir, dataDir]) {
    fs.mkdirSync(d, { recursive: true });
  }
  fs.symlinkSync(path.join(REPO_ROOT, "clients"), path.join(tmpDir, "clients"));

  const launcher = path.join(binDir, "gador");
  fs.writeFileSync(launcher, readLauncherSourceFromPackageScript(), { mode: 0o755 });
  fs.writeFileSync(path.join(modDir, "cli.mjs"), 'process.stdout.write("");\n', {
    mode: 0o755,
  });

  const daemonScript = writeMockDaemonScript(tmpDir);
  // bin/gador --agent-daemon 最终 exec "$ROOT/lib/gador-engine/gador-bin" ...
  const stubEngine = path.join(engineDir, "gador-bin");
  fs.writeFileSync(
    stubEngine,
    `#!/usr/bin/env node
import { spawn } from "node:child_process";
const child = spawn(
  process.execPath,
  [${JSON.stringify(daemonScript)}, ...process.argv.slice(2), "--mock-view-mount=true", ${JSON.stringify(`--mock-pid-log=${pidLogPath}`)}],
  { detached: true, stdio: "ignore", env: process.env }
);
child.unref();
`,
    { mode: 0o755 }
  );

  const oldDaemon = await startMockDaemon(daemonScript, {
    socketPath,
    dataDir,
    viewMountAvailable: false,
    pidLogPath,
  });
  t.after(() => {
    cleanupIsolatedDir(tmpDir, dataDir, pidLogPath);
  });

  const setup = new AgentKernelClient({ socketPath, timeoutMs: 3000 });
  await setup.connect();
  const sp = await setup.call("space.create", { authMode: "shared", name: "via-bin" });
  const pg = await setup.call("page.open", {
    spaceId: sp.spaceId,
    url: "https://example.com/from-launcher",
  });
  await setup.close();

  const res = spawnSync(
    launcher,
    ["--promote", "--agent-socket", socketPath, "--user-data-dir", dataDir],
    {
      env: {
        PATH: process.env.PATH,
        HOME: tmpDir,
        XDG_CONFIG_HOME: path.join(tmpDir, "cfg"),
        XDG_RUNTIME_DIR: tmpDir,
        WAYLAND_DISPLAY: "wayland-test-0",
        GADOR_VPN_NO_AUTO: "1",
      },
      encoding: "utf8",
      timeout: 15000,
    }
  );
  assert.equal(res.status, 0, `bin/gador --promote failed: stderr=${res.stderr}`);
  const out = JSON.parse(res.stdout);
  assert.equal(out.promoted, true);
  assert.equal(out.viewMountAvailable, true);
  assert.equal(out.restoredSharedSpaces, 1);
  assert.equal(out.restoredSharedPages, 1);
  assert.ok(out.pageIdMap[pg.pageId]);
  assert.equal(isPidAlive(oldDaemon.pid), false);
});

/* ------------------------------------------------------------------ *
 * G4: 并发跨进程锁保护
 * ------------------------------------------------------------------ */

test("G4 (cross-process): concurrent gador-promote.mjs processes serialize via lock with only 1 replacement", async (t) => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "gador-promote-g4-xproc-"));
  const dataDir = path.join(tmpDir, "profile");
  const socketPath = path.join(tmpDir, "ctl.sock");
  const pidLogPath = path.join(tmpDir, "pids.log");
  const spawnLogPath = path.join(tmpDir, "spawns.log");
  const daemonScript = writeMockDaemonScript(tmpDir);

  const countingLauncher = path.join(tmpDir, "counting-launcher.mjs");
  fs.writeFileSync(
    countingLauncher,
    `#!/usr/bin/env node
import { spawn } from "node:child_process";
import fs from "node:fs";
fs.appendFileSync(${JSON.stringify(spawnLogPath)}, "spawn\\n");
setTimeout(() => {
  const child = spawn(
    process.execPath,
    [${JSON.stringify(daemonScript)}, ...process.argv.slice(2), "--mock-view-mount=true", ${JSON.stringify(`--mock-pid-log=${pidLogPath}`)}],
    { detached: true, stdio: "ignore", env: process.env }
  );
  child.unref();
}, 250);
`,
    { mode: 0o755 }
  );

  await startMockDaemon(daemonScript, {
    socketPath,
    dataDir,
    viewMountAvailable: false,
    pidLogPath,
  });
  t.after(() => {
    cleanupIsolatedDir(tmpDir, dataDir, pidLogPath);
  });

  function runPromoteCliAsync() {
    return new Promise((resolve, reject) => {
      const child = spawn(
        process.execPath,
        [
          PROMOTE_CLI,
          "--launcher",
          countingLauncher,
          "--agent-socket",
          socketPath,
          "--user-data-dir",
          dataDir,
        ],
        {
          env: {
            PATH: process.env.PATH,
            HOME: tmpDir,
            XDG_RUNTIME_DIR: tmpDir,
            WAYLAND_DISPLAY: "wayland-test-0",
          },
          stdio: ["ignore", "pipe", "pipe"],
        }
      );
      let stdout = "";
      let stderr = "";
      child.stdout.on("data", (d) => (stdout += d.toString("utf8")));
      child.stderr.on("data", (d) => (stderr += d.toString("utf8")));
      child.on("error", reject);
      child.on("exit", (code) => resolve({ code, stdout, stderr }));
    });
  }

  const [r1, r2] = await Promise.all([runPromoteCliAsync(), runPromoteCliAsync()]);
  assert.equal(r1.code, 0, `proc 1 failed: ${r1.stderr}`);
  assert.equal(r2.code, 0, `proc 2 failed: ${r2.stderr}`);

  const j1 = JSON.parse(r1.stdout);
  const j2 = JSON.parse(r2.stdout);
  const promotedCount = [j1, j2].filter((x) => x.promoted === true).length;
  const alreadyCapableCount = [j1, j2].filter((x) => x.alreadyCapable === true).length;
  assert.equal(promotedCount, 1, "exactly one promoter must perform replacement");
  assert.equal(alreadyCapableCount, 1, "the second promoter must observe alreadyCapable=true");

  const spawns = fs
    .readFileSync(spawnLogPath, "utf8")
    .trim()
    .split("\n")
    .filter(Boolean);
  assert.equal(spawns.length, 1, `expected launcher invoked once, got ${spawns.length}`);
});

test("G4 (in-process): Promise.all([promoteDaemon(...), promoteDaemon(...)]) invokes spawnFn once and returns alreadyCapable for the second", async (t) => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "gador-promote-g4-inproc-"));
  const dataDir = path.join(tmpDir, "profile");
  const socketPath = path.join(tmpDir, "ctl.sock");
  const pidLogPath = path.join(tmpDir, "pids.log");
  const daemonScript = writeMockDaemonScript(tmpDir);
  const mockLauncher = writeMockLauncher(tmpDir, daemonScript, {
    delayMs: 150,
    pidLogPath,
  });

  await startMockDaemon(daemonScript, {
    socketPath,
    dataDir,
    viewMountAvailable: false,
    pidLogPath,
  });
  t.after(() => {
    cleanupIsolatedDir(tmpDir, dataDir, pidLogPath);
  });

  let spawnCount = 0;
  const spawnFn = (bin, args, opts) => {
    spawnCount += 1;
    return spawn(bin, args, opts);
  };

  const sharedOpts = {
    socketPath,
    dataDir,
    launcherBin: mockLauncher,
    env: {
      PATH: process.env.PATH,
      HOME: tmpDir,
      XDG_RUNTIME_DIR: tmpDir,
      WAYLAND_DISPLAY: "wayland-test-0",
    },
    spawnFn,
    timeoutMs: 8000,
  };

  const [r1, r2] = await Promise.all([
    promoteDaemon(sharedOpts),
    promoteDaemon(sharedOpts),
  ]);

  assert.equal(spawnCount, 1, `expected spawnFn to be called once, got ${spawnCount}`);
  const promotedCount = [r1, r2].filter((x) => x.promoted === true).length;
  const alreadyCapableCount = [r1, r2].filter((x) => x.alreadyCapable === true).length;
  assert.equal(promotedCount, 1);
  assert.equal(alreadyCapableCount, 1);
});

/* ------------------------------------------------------------------ *
 * G5: MCP takeover_request 与 page_attach_view 自动提权 + #agentId 重注册
 * ------------------------------------------------------------------ */

test("G5: MCP takeover_request (with & without pageId) and page_attach_view auto-promote and re-register #agentId", async (t) => {
  const scenarios = [
    { name: "takeover_request with pageId", tool: "takeover_request", passPageId: true },
    { name: "takeover_request without pageId", tool: "takeover_request", passPageId: false },
    { name: "page_attach_view", tool: "page_attach_view", passPageId: true },
  ];

  for (const sc of scenarios) {
    await t.test(sc.name, async (st) => {
      const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "gador-promote-g5-"));
      const dataDir = path.join(tmpDir, "profile");
      const socketPath = path.join(tmpDir, "ctl.sock");
      const pidLogPath = path.join(tmpDir, "pids.log");
      const daemonScript = writeMockDaemonScript(tmpDir);
      const mockLauncher = writeMockLauncher(tmpDir, daemonScript, { pidLogPath });

      const oldDaemon = await startMockDaemon(daemonScript, {
        socketPath,
        dataDir,
        viewMountAvailable: false,
        pidLogPath,
      });

      const mcp = createMcpStdioHarness(socketPath, {
        GADOR_DATA_DIR: dataDir,
        GADOR_LAUNCHER_BIN: mockLauncher,
        WAYLAND_DISPLAY: "wayland-test-0",
        XDG_RUNTIME_DIR: tmpDir,
      });

      st.after(async () => {
        await mcp.close();
        cleanupIsolatedDir(tmpDir, dataDir, pidLogPath);
      });

      await mcp.request("initialize", {
        protocolVersion: "2024-11-05",
        clientInfo: { name: "promote-g5-tester", version: "1.0.0" },
        capabilities: {},
      });
      mcp.notify("notifications/initialized");

      const spRes = await mcp.request("tools/call", {
        name: "space_create",
        arguments: { authMode: "shared", name: "g5-shared" },
      });
      assert.equal(spRes.isError, false);
      const sp = JSON.parse(spRes.content[0].text);

      const pgRes = await mcp.request("tools/call", {
        name: "page_open",
        arguments: { spaceId: sp.spaceId, url: "https://example.com/g5" },
      });
      assert.equal(pgRes.isError, false);
      const pg = JSON.parse(pgRes.content[0].text);

      const callArgs =
        sc.tool === "page_attach_view"
          ? { pageId: pg.pageId, interactive: true }
          : {
              spaceId: sp.spaceId,
              reason: "captcha_verification",
              ...(sc.passPageId ? { pageId: pg.pageId } : {}),
            };

      const actionRes = await mcp.request("tools/call", {
        name: sc.tool,
        arguments: callArgs,
      });
      assert.equal(actionRes.isError, false, `tool failed: ${actionRes.content[0].text}`);
      const payload = JSON.parse(actionRes.content[0].text);

      assert.equal(payload.promoted, true);
      assert.equal(payload.viewMounted, true);
      if (sc.tool === "takeover_request") {
        assert.equal(payload.controlState, "USER_ACTIVE");
      }
      assert.ok(payload.spaceId && payload.spaceId !== sp.spaceId);
      assert.ok(payload.pageId && payload.pageId !== pg.pageId);
      assert.equal(isPidAlive(oldDaemon.pid), false);

      // 确认 #agentId 已在新内核成功重新注册
      const statusRes = await mcp.request("tools/call", {
        name: "agent_status",
        arguments: {},
      });
      assert.equal(statusRes.isError, false);
      const status = JSON.parse(statusRes.content[0].text);
      assert.ok(
        Array.isArray(status.agents) && status.agents.length > 0,
        `expected re-registered agent in agent_status, got: ${JSON.stringify(status)}`
      );
      const newAgent = status.agents[0];
      assert.ok(newAgent.agentId, "agentId must be re-registered on promoted kernel");
      assert.notEqual(
        newAgent.pid,
        oldDaemon.pid,
        "re-registered agent must live on the new promoted kernel PID"
      );
    });
  }
});

/* ------------------------------------------------------------------ *
 * G6: private OTR 空间诚实拦截
 * ------------------------------------------------------------------ */

test("G6: MCP takeover_request on private OTR space blocks auto-promote without killing headless daemon", async (t) => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "gador-promote-g6-"));
  const dataDir = path.join(tmpDir, "profile");
  const socketPath = path.join(tmpDir, "ctl.sock");
  const pidLogPath = path.join(tmpDir, "pids.log");
  const daemonScript = writeMockDaemonScript(tmpDir);
  const mockLauncher = writeMockLauncher(tmpDir, daemonScript, { pidLogPath });

  const oldDaemon = await startMockDaemon(daemonScript, {
    socketPath,
    dataDir,
    viewMountAvailable: false,
    pidLogPath,
  });

  const mcp = createMcpStdioHarness(socketPath, {
    GADOR_DATA_DIR: dataDir,
    GADOR_LAUNCHER_BIN: mockLauncher,
    WAYLAND_DISPLAY: "wayland-test-0",
    XDG_RUNTIME_DIR: tmpDir,
  });

  t.after(async () => {
    await mcp.close();
    await oldDaemon.stop();
    cleanupIsolatedDir(tmpDir, dataDir, pidLogPath);
  });

  await mcp.request("initialize", {
    protocolVersion: "2024-11-05",
    clientInfo: { name: "promote-g6-tester", version: "1.0.0" },
    capabilities: {},
  });
  mcp.notify("notifications/initialized");

  const privSp = JSON.parse(
    (
      await mcp.request("tools/call", {
        name: "space_create",
        arguments: { authMode: "private", name: "g6-private" },
      })
    ).content[0].text
  );
  const privPg = JSON.parse(
    (
      await mcp.request("tools/call", {
        name: "page_open",
        arguments: { spaceId: privSp.spaceId, url: "https://example.com/private" },
      })
    ).content[0].text
  );

  const res = await mcp.request("tools/call", {
    name: "takeover_request",
    arguments: {
      spaceId: privSp.spaceId,
      pageId: privPg.pageId,
      reason: "2fa_prompt",
    },
  });
  assert.equal(res.isError, true);
  const errPayload = JSON.parse(res.content[0].text);
  assert.equal(errPayload.code, "ERR_VIEW_MOUNT_UNAVAILABLE");
  assert.equal(errPayload.data?.privateOtrPromoteBlocked, true);
  assert.equal(
    isPidAlive(oldDaemon.pid),
    true,
    "headless daemon must remain alive when private OTR auto-promote is blocked"
  );
});

/* ------------------------------------------------------------------ *
 * G7: browser_type 敏感拦截自动提权 + GADOR_AUTO_PROMOTE=0 禁用回归
 * ------------------------------------------------------------------ */

test("G7: MCP browser_type auto-promotes and mounts takeover window on ERR_SENSITIVE_ACTION_REQUIRES_HUMAN", async (t) => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "gador-promote-g7-"));
  const dataDir = path.join(tmpDir, "profile");
  const socketPath = path.join(tmpDir, "ctl.sock");
  const pidLogPath = path.join(tmpDir, "pids.log");
  const daemonScript = writeMockDaemonScript(tmpDir);
  const mockLauncher = writeMockLauncher(tmpDir, daemonScript, { pidLogPath });

  const oldDaemon = await startMockDaemon(daemonScript, {
    socketPath,
    dataDir,
    viewMountAvailable: false,
    sensitiveOnType: true,
    pidLogPath,
  });

  const mcp = createMcpStdioHarness(socketPath, {
    GADOR_DATA_DIR: dataDir,
    GADOR_LAUNCHER_BIN: mockLauncher,
    WAYLAND_DISPLAY: "wayland-test-0",
    XDG_RUNTIME_DIR: tmpDir,
  });

  t.after(async () => {
    await mcp.close();
    cleanupIsolatedDir(tmpDir, dataDir, pidLogPath);
  });

  await mcp.request("initialize", {
    protocolVersion: "2024-11-05",
    clientInfo: { name: "promote-g7-tester", version: "1.0.0" },
    capabilities: {},
  });
  mcp.notify("notifications/initialized");

  const sp = JSON.parse(
    (
      await mcp.request("tools/call", {
        name: "space_create",
        arguments: { authMode: "shared", name: "g7-shared" },
      })
    ).content[0].text
  );
  const pg = JSON.parse(
    (
      await mcp.request("tools/call", {
        name: "page_open",
        arguments: { spaceId: sp.spaceId, url: "https://example.com/login" },
      })
    ).content[0].text
  );

  const typeRes = await mcp.request("tools/call", {
    name: "browser_type",
    arguments: {
      pageId: pg.pageId,
      selector: "input[type=password]",
      text: "not-a-real-secret",
    },
  });
  assert.equal(typeRes.isError, true);
  const errPayload = JSON.parse(typeRes.content[0].text);
  assert.equal(errPayload.code, "ERR_SENSITIVE_ACTION_REQUIRES_HUMAN");
  assert.equal(errPayload.data?.promoted, true);
  assert.equal(errPayload.data?.viewMounted, true);
  assert.ok(errPayload.data?.spaceId && errPayload.data.spaceId !== sp.spaceId);
  assert.ok(errPayload.data?.pageId && errPayload.data.pageId !== pg.pageId);
  assert.ok(errPayload.data?.spaceIdMap?.[sp.spaceId], "spaceIdMap must be surfaced on err.data");
  assert.ok(errPayload.data?.pageIdMap?.[pg.pageId], "pageIdMap must be surfaced on err.data");
  assert.equal(isPidAlive(oldDaemon.pid), false);
});

test("G7 (cdp_send): MCP cdp_send auto-promotes on ERR_SENSITIVE_ACTION_REQUIRES_HUMAN", async (t) => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "gador-promote-g7-cdp-"));
  const dataDir = path.join(tmpDir, "profile");
  const socketPath = path.join(tmpDir, "ctl.sock");
  const pidLogPath = path.join(tmpDir, "pids.log");
  const daemonScript = writeMockDaemonScript(tmpDir);
  const mockLauncher = writeMockLauncher(tmpDir, daemonScript, { pidLogPath });

  const oldDaemon = await startMockDaemon(daemonScript, {
    socketPath,
    dataDir,
    viewMountAvailable: false,
    sensitiveOnType: true,
    pidLogPath,
  });

  const mcp = createMcpStdioHarness(socketPath, {
    GADOR_DATA_DIR: dataDir,
    GADOR_LAUNCHER_BIN: mockLauncher,
    WAYLAND_DISPLAY: "wayland-test-0",
    XDG_RUNTIME_DIR: tmpDir,
  });

  t.after(async () => {
    await mcp.close();
    cleanupIsolatedDir(tmpDir, dataDir, pidLogPath);
  });

  await mcp.request("initialize", {
    protocolVersion: "2024-11-05",
    clientInfo: { name: "promote-g7-cdp-tester", version: "1.0.0" },
    capabilities: {},
  });
  mcp.notify("notifications/initialized");

  const sp = JSON.parse(
    (
      await mcp.request("tools/call", {
        name: "space_create",
        arguments: { authMode: "shared", name: "g7-cdp-shared" },
      })
    ).content[0].text
  );
  const pg = JSON.parse(
    (
      await mcp.request("tools/call", {
        name: "page_open",
        arguments: { spaceId: sp.spaceId, url: "https://example.com/cdp-login" },
      })
    ).content[0].text
  );

  const cdpRes = await mcp.request("tools/call", {
    name: "cdp_send",
    arguments: {
      pageId: pg.pageId,
      cdpMethod: "Input.insertText",
      cdpParams: { text: "not-a-real-secret" },
    },
  });
  assert.equal(cdpRes.isError, true);
  const errPayload = JSON.parse(cdpRes.content[0].text);
  assert.equal(errPayload.code, "ERR_SENSITIVE_ACTION_REQUIRES_HUMAN");
  assert.equal(errPayload.data?.promoted, true);
  assert.equal(errPayload.data?.viewMounted, true);
  assert.ok(errPayload.data?.pageIdMap?.[pg.pageId]);
  assert.equal(isPidAlive(oldDaemon.pid), false);
});

/* ------------------------------------------------------------------ *
 * R13 安全与恢复护栏回归：非 headless 拒绝、伪装命令拒绝、自杀防护、
 * 缺失启动器预检、失败快照持久化、allowPrivateReset 重建与锁释放
 * ------------------------------------------------------------------ */

test("R13 (C1/R6): refuses to kill non-headless owner, disguised shell cmdline, or self PID", async (t) => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "gador-promote-r13-safe-"));
  const dataDir = path.join(tmpDir, "profile");
  const socketPath = path.join(tmpDir, "ctl.sock");
  const pidLogPath = path.join(tmpDir, "pids.log");
  fs.mkdirSync(dataDir, { recursive: true });
  const daemonScript = writeMockDaemonScript(tmpDir);
  const mockLauncher = writeMockLauncher(tmpDir, daemonScript, { pidLogPath });

  // 1) 启动一个伪装成“非 headless 桌面/其他进程”的常驻 bash 进程，即使命令文本含 --agent-daemon 也不得被杀
  const decoy = spawn("bash", ["-c", "sleep 30 # --agent-daemon --ozone-platform=headless"], {
    stdio: "ignore",
  });
  const lockPath = path.join(dataDir, "SingletonLock");
  fs.symlinkSync(`testhost-${decoy.pid}`, lockPath);

  t.after(() => {
    try {
      decoy.kill("SIGKILL");
    } catch {}
    cleanupIsolatedDir(tmpDir, dataDir, pidLogPath);
  });

  await assert.rejects(
    () =>
      promoteDaemon({
        socketPath,
        dataDir,
        launcherBin: mockLauncher,
        env: { PATH: process.env.PATH, WAYLAND_DISPLAY: "wayland-test-0", XDG_RUNTIME_DIR: tmpDir },
      }),
    (err) => {
      assert.equal(err.code, "ERR_PROMOTE_REFUSED");
      assert.equal(err.data?.promoteBlockedReason, "not_a_headless_daemon");
      return true;
    }
  );
  assert.equal(isPidAlive(decoy.pid), true, "unrelated shell process must NOT be killed");
  assert.equal(
    fs.existsSync(getPromoteLockPath(dataDir)),
    false,
    "promote lock must be released after refusal"
  );

  // 2) SingletonLock 指向当前进程自身 → pid_is_self_or_ancestor 拒绝
  fs.unlinkSync(lockPath);
  fs.symlinkSync(`testhost-${process.pid}`, lockPath);
  await assert.rejects(
    () =>
      promoteDaemon({
        socketPath,
        dataDir,
        launcherBin: mockLauncher,
        env: { PATH: process.env.PATH, WAYLAND_DISPLAY: "wayland-test-0", XDG_RUNTIME_DIR: tmpDir },
      }),
    (err) => {
      assert.equal(err.code, "ERR_PROMOTE_REFUSED");
      assert.equal(err.data?.promoteBlockedReason, "pid_is_self_or_ancestor");
      return true;
    }
  );
  assert.equal(fs.existsSync(getPromoteLockPath(dataDir)), false);
});

test("R13 (R2): missing launcher pre-flight fails before stopping live headless daemon", async (t) => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "gador-promote-r2-"));
  const dataDir = path.join(tmpDir, "profile");
  const socketPath = path.join(tmpDir, "ctl.sock");
  const pidLogPath = path.join(tmpDir, "pids.log");
  const daemonScript = writeMockDaemonScript(tmpDir);

  const oldDaemon = await startMockDaemon(daemonScript, {
    socketPath,
    dataDir,
    viewMountAvailable: false,
    pidLogPath,
  });

  t.after(async () => {
    await oldDaemon.stop();
    cleanupIsolatedDir(tmpDir, dataDir, pidLogPath);
  });

  await assert.rejects(
    () =>
      promoteDaemon({
        socketPath,
        dataDir,
        launcherBin: path.join(tmpDir, "non-existent-gador-bin"),
        env: { PATH: process.env.PATH, WAYLAND_DISPLAY: "wayland-test-0", XDG_RUNTIME_DIR: tmpDir },
      }),
    (err) => {
      assert.equal(err.code, "ERR_PROMOTE_FAILED");
      assert.equal(err.data?.promoteBlockedReason, "launcher_not_found");
      return true;
    }
  );
  assert.equal(isPidAlive(oldDaemon.pid), true, "headless daemon must stay alive when launcher is missing");
});

test("R13 (C3): failed promote preserves 0600 recovery snapshot on disk and releases lock", async (t) => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "gador-promote-c3-"));
  const dataDir = path.join(tmpDir, "profile");
  const socketPath = path.join(tmpDir, "ctl.sock");
  const pidLogPath = path.join(tmpDir, "pids.log");
  const daemonScript = writeMockDaemonScript(tmpDir);

  // 一个可执行但什么都不启动的假启动器，迫使 promoteDaemon 超时
  const noopLauncher = path.join(tmpDir, "noop-launcher.sh");
  fs.writeFileSync(noopLauncher, "#!/usr/bin/env bash\nexit 0\n", { mode: 0o755 });

  await startMockDaemon(daemonScript, {
    socketPath,
    dataDir,
    viewMountAvailable: false,
    pidLogPath,
  });

  t.after(() => {
    cleanupIsolatedDir(tmpDir, dataDir, pidLogPath);
  });

  const setup = new AgentKernelClient({ socketPath, timeoutMs: 3000 });
  await setup.connect();
  const sp = await setup.call("space.create", { authMode: "shared", name: "recover-me" });
  await setup.call("page.open", { spaceId: sp.spaceId, url: "https://example.com/recover" });
  await setup.close();

  let caught = null;
  try {
    await promoteDaemon({
      socketPath,
      dataDir,
      launcherBin: noopLauncher,
      timeoutMs: 450,
      env: { PATH: process.env.PATH, WAYLAND_DISPLAY: "wayland-test-0", XDG_RUNTIME_DIR: tmpDir },
    });
  } catch (err) {
    caught = err;
  }
  assert.ok(caught, "promoteDaemon must reject on timeout");
  assert.equal(caught.code, "ERR_PROMOTE_TIMEOUT");
  assert.ok(caught.data?.snapshotPath, "snapshotPath must be reported on failure");
  assert.equal(fs.existsSync(caught.data.snapshotPath), true);
  const st = fs.statSync(caught.data.snapshotPath);
  assert.equal(st.mode & 0o777, 0o600, "recovery snapshot must be 0600");
  const snap = JSON.parse(fs.readFileSync(caught.data.snapshotPath, "utf8"));
  assert.equal(snap.sharedSpaces.length, 1);
  assert.equal(snap.sharedSpaces[0].name, "recover-me");
  assert.equal(snap.sharedPages[0].url, "https://example.com/recover");
  assert.equal(fs.existsSync(getPromoteLockPath(dataDir)), false, "lock must be released after timeout");
});

test("R13 (C4/R6): page_attach_view blocks private OTR space, while takeover_request(allowPrivateReset=true) recreates and mounts it", async (t) => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "gador-promote-c4-"));
  const dataDir = path.join(tmpDir, "profile");
  const socketPath = path.join(tmpDir, "ctl.sock");
  const pidLogPath = path.join(tmpDir, "pids.log");
  const daemonScript = writeMockDaemonScript(tmpDir);
  const mockLauncher = writeMockLauncher(tmpDir, daemonScript, { pidLogPath });

  const oldDaemon = await startMockDaemon(daemonScript, {
    socketPath,
    dataDir,
    viewMountAvailable: false,
    pidLogPath,
  });

  const mcp = createMcpStdioHarness(socketPath, {
    GADOR_DATA_DIR: dataDir,
    GADOR_LAUNCHER_BIN: mockLauncher,
    WAYLAND_DISPLAY: "wayland-test-0",
    XDG_RUNTIME_DIR: tmpDir,
  });

  t.after(async () => {
    await mcp.close();
    cleanupIsolatedDir(tmpDir, dataDir, pidLogPath);
  });

  await mcp.request("initialize", {
    protocolVersion: "2024-11-05",
    clientInfo: { name: "promote-c4-tester", version: "1.0.0" },
    capabilities: {},
  });
  mcp.notify("notifications/initialized");

  const privSp = JSON.parse(
    (
      await mcp.request("tools/call", {
        name: "space_create",
        arguments: { authMode: "private", name: "c4-private" },
      })
    ).content[0].text
  );
  const privPg = JSON.parse(
    (
      await mcp.request("tools/call", {
        name: "page_open",
        arguments: { spaceId: privSp.spaceId, url: "https://example.com/private-2fa" },
      })
    ).content[0].text
  );

  // 1) page_attach_view 必须默认拦截 private 空间
  const attachBlocked = await mcp.request("tools/call", {
    name: "page_attach_view",
    arguments: { pageId: privPg.pageId, interactive: true },
  });
  assert.equal(attachBlocked.isError, true);
  const blockedPayload = JSON.parse(attachBlocked.content[0].text);
  assert.equal(blockedPayload.code, "ERR_VIEW_MOUNT_UNAVAILABLE");
  assert.equal(blockedPayload.data?.privateOtrPromoteBlocked, true);
  assert.equal(blockedPayload.data?.promoteBlockedReason, "private_otr_blocked");
  assert.equal(isPidAlive(oldDaemon.pid), true);

  // 2) takeover_request 显式传入 allowPrivateReset=true 时成功提权并重建新的 private 空间与页面
  const resetRes = await mcp.request("tools/call", {
    name: "takeover_request",
    arguments: {
      spaceId: privSp.spaceId,
      pageId: privPg.pageId,
      reason: "2fa_opt_in_reset",
      allowPrivateReset: true,
    },
  });
  assert.equal(resetRes.isError, false, `allowPrivateReset failed: ${resetRes.content[0].text}`);
  const payload = JSON.parse(resetRes.content[0].text);
  assert.equal(payload.promoted, true);
  assert.equal(payload.privateSessionReset, true);
  assert.equal(payload.viewMounted, true);
  assert.equal(payload.controlState, "USER_ACTIVE");
  assert.ok(payload.spaceId && payload.spaceId !== privSp.spaceId);
  assert.ok(payload.pageId && payload.pageId !== privPg.pageId);
  assert.equal(isPidAlive(oldDaemon.pid), false);
});

test("R13 (O4): promoteDaemon discovers unique Wayland socket from XDG_RUNTIME_DIR when WAYLAND_DISPLAY is unset and releases lock", async (t) => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "gador-promote-o4-"));
  const runtimeDir = path.join(tmpDir, "run");
  const dataDir = path.join(tmpDir, "profile");
  const socketPath = path.join(tmpDir, "ctl.sock");
  const pidLogPath = path.join(tmpDir, "pids.log");
  fs.mkdirSync(runtimeDir, { recursive: true, mode: 0o700 });

  // 在 runtimeDir 下监听一个真实 Unix socket `wayland-scan-0`
  const waylandSock = path.join(runtimeDir, "wayland-scan-0");
  const fakeWayland = net.createServer();
  await new Promise((resolve) => fakeWayland.listen(waylandSock, resolve));

  const daemonScript = writeMockDaemonScript(tmpDir);
  const mockLauncher = writeMockLauncher(tmpDir, daemonScript, { pidLogPath });
  const oldDaemon = await startMockDaemon(daemonScript, {
    socketPath,
    dataDir,
    viewMountAvailable: false,
    pidLogPath,
  });

  t.after(async () => {
    await new Promise((r) => fakeWayland.close(r));
    cleanupIsolatedDir(tmpDir, dataDir, pidLogPath);
  });

  let spawnedEnv = null;
  const res = await promoteDaemon({
    socketPath,
    dataDir,
    launcherBin: mockLauncher,
    env: {
      PATH: process.env.PATH,
      HOME: tmpDir,
      XDG_RUNTIME_DIR: runtimeDir,
    },
    spawnFn: (bin, args, opts) => {
      spawnedEnv = opts.env;
      return spawn(bin, args, opts);
    },
  });

  assert.equal(res.promoted, true);
  assert.equal(res.displayPlatform, "wayland");
  assert.equal(spawnedEnv?.WAYLAND_DISPLAY, "wayland-scan-0");
  assert.equal(spawnedEnv?.XDG_RUNTIME_DIR, runtimeDir);
  assert.equal(isPidAlive(oldDaemon.pid), false);
  assert.equal(fs.existsSync(getPromoteLockPath(dataDir)), false);
});

test("G7 (opt-out): GADOR_AUTO_PROMOTE=0 disables auto-promotion for takeover_request and browser_type", async (t) => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "gador-promote-g7-off-"));
  const dataDir = path.join(tmpDir, "profile");
  const socketPath = path.join(tmpDir, "ctl.sock");
  const pidLogPath = path.join(tmpDir, "pids.log");
  const daemonScript = writeMockDaemonScript(tmpDir);
  const mockLauncher = writeMockLauncher(tmpDir, daemonScript, { pidLogPath });

  const oldDaemon = await startMockDaemon(daemonScript, {
    socketPath,
    dataDir,
    viewMountAvailable: false,
    sensitiveOnType: true,
    pidLogPath,
  });

  const mcp = createMcpStdioHarness(socketPath, {
    GADOR_DATA_DIR: dataDir,
    GADOR_LAUNCHER_BIN: mockLauncher,
    GADOR_AUTO_PROMOTE: "0",
    WAYLAND_DISPLAY: "wayland-test-0",
    XDG_RUNTIME_DIR: tmpDir,
  });

  t.after(async () => {
    await mcp.close();
    await oldDaemon.stop();
    cleanupIsolatedDir(tmpDir, dataDir, pidLogPath);
  });

  await mcp.request("initialize", {
    protocolVersion: "2024-11-05",
    clientInfo: { name: "promote-g7-optout", version: "1.0.0" },
    capabilities: {},
  });
  mcp.notify("notifications/initialized");

  const sp = JSON.parse(
    (
      await mcp.request("tools/call", {
        name: "space_create",
        arguments: { authMode: "shared", name: "g7-optout" },
      })
    ).content[0].text
  );
  const pg = JSON.parse(
    (
      await mcp.request("tools/call", {
        name: "page_open",
        arguments: { spaceId: sp.spaceId, url: "https://example.com/login" },
      })
    ).content[0].text
  );

  const takeoverRes = await mcp.request("tools/call", {
    name: "takeover_request",
    arguments: { spaceId: sp.spaceId, pageId: pg.pageId, reason: "manual_check" },
  });
  assert.equal(takeoverRes.isError, true);
  const takeoverErr = JSON.parse(takeoverRes.content[0].text);
  assert.equal(takeoverErr.code, "ERR_VIEW_MOUNT_UNAVAILABLE");
  assert.notEqual(takeoverErr.data?.promoted, true);
  assert.equal(isPidAlive(oldDaemon.pid), true);

  const typeRes = await mcp.request("tools/call", {
    name: "browser_type",
    arguments: { pageId: pg.pageId, text: "not-a-real-secret" },
  });
  assert.equal(typeRes.isError, true);
  const typeErr = JSON.parse(typeRes.content[0].text);
  assert.equal(typeErr.code, "ERR_SENSITIVE_ACTION_REQUIRES_HUMAN");
  assert.notEqual(typeErr.data?.promoted, true);
  assert.equal(isPidAlive(oldDaemon.pid), true);
});

test("F1: strict multi-agent page isolation still snapshots & restores caller's agent-assigned pages on MCP auto-promote and host CLI promote", async (t) => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "gador-promote-f1-"));
  const dataDir = path.join(tmpDir, "profile");
  const socketPath = path.join(tmpDir, "ctl.sock");
  const pidLogPath = path.join(tmpDir, "pids.log");
  const daemonScript = writeMockDaemonScript(tmpDir);
  const mockLauncher = writeMockLauncher(tmpDir, daemonScript, { pidLogPath });

  const oldDaemon = await startMockDaemon(daemonScript, {
    socketPath,
    dataDir,
    viewMountAvailable: false,
    strictIsolation: true,
    pidLogPath,
  });

  const mcp = createMcpStdioHarness(socketPath, {
    GADOR_DATA_DIR: dataDir,
    GADOR_LAUNCHER_BIN: mockLauncher,
    WAYLAND_DISPLAY: "wayland-test-0",
    XDG_RUNTIME_DIR: tmpDir,
  });

  t.after(async () => {
    await mcp.close();
    await oldDaemon.stop();
    cleanupIsolatedDir(tmpDir, dataDir, pidLogPath);
  });

  await mcp.request("initialize", {
    protocolVersion: "2024-11-05",
    clientInfo: { name: "promote-f1-agent", version: "1.0.0" },
    capabilities: {},
  });
  mcp.notify("notifications/initialized");

  const sp = JSON.parse(
    (
      await mcp.request("tools/call", {
        name: "space_create",
        arguments: { authMode: "shared", name: "isolated-shared" },
      })
    ).content[0].text
  );
  const pg = JSON.parse(
    (
      await mcp.request("tools/call", {
        name: "page_open",
        arguments: { spaceId: sp.spaceId, url: "https://example.com/2fa-challenge" },
      })
    ).content[0].text
  );
  assert.ok(pg.assignedAgentId, "page opened by MCP agent must be assigned to that agent");

  // Unregistered non-host client must NOT see the agent-assigned page (mirrors kernel ListPagesForCaller).
  const unregClient = new AgentKernelClient({ socketPath });
  await unregClient.connect();
  const hiddenList = await unregClient.call("page.list", {});
  const hostList = await unregClient.call("page.list", { fromHost: true });
  await unregClient.close();
  assert.equal(hiddenList.pages.length, 0);
  assert.equal(hostList.pages.length, 1);

  // MCP takeover_request feeds caller's own page list as seedPages so the page is restored and mapped.
  const tkRes = await mcp.request("tools/call", {
    name: "takeover_request",
    arguments: { spaceId: sp.spaceId, pageId: pg.pageId, reason: "2fa_required" },
  });
  assert.equal(tkRes.isError, false, `F1 takeover failed: ${tkRes.content[0].text}`);
  const payload = JSON.parse(tkRes.content[0].text);
  assert.equal(payload.promoted, true);
  assert.equal(payload.viewMounted, true);
  assert.equal(payload.controlState, "USER_ACTIVE");
  assert.equal(payload.restoredSharedSpaces, 1);
  assert.equal(payload.restoredSharedPages, 1);
  assert.ok(payload.pageId && payload.pageId !== pg.pageId);
  assert.equal(payload.pageIdMap[pg.pageId], payload.pageId);
  assert.equal(isPidAlive(oldDaemon.pid), false);
});

test("R1 & C3 fail-closed: list RPC failure aborts before killing daemon (space_unresolved / snapshot_failed)", async (t) => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "gador-promote-r1c3-"));
  const dataDir = path.join(tmpDir, "profile");
  const socketPath = path.join(tmpDir, "ctl.sock");
  const pidLogPath = path.join(tmpDir, "pids.log");
  const daemonScript = writeMockDaemonScript(tmpDir);
  const mockLauncher = writeMockLauncher(tmpDir, daemonScript, { pidLogPath });

  const oldDaemon = await startMockDaemon(daemonScript, {
    socketPath,
    dataDir,
    viewMountAvailable: false,
    failListRpc: true,
    pidLogPath,
  });

  t.after(async () => {
    await oldDaemon.stop();
    cleanupIsolatedDir(tmpDir, dataDir, pidLogPath);
  });

  // 1) promoteDaemon fails closed on snapshot_failed without killing the daemon.
  await assert.rejects(
    () =>
      promoteDaemon({
        socketPath,
        dataDir,
        launcherBin: mockLauncher,
        env: { PATH: process.env.PATH, WAYLAND_DISPLAY: "wayland-test-0", XDG_RUNTIME_DIR: tmpDir },
      }),
    (err) => {
      assert.equal(err.code, "ERR_PROMOTE_FAILED");
      assert.equal(err.data?.promoteBlockedReason, "snapshot_failed");
      return true;
    }
  );
  assert.equal(isPidAlive(oldDaemon.pid), true);

  // 2) promoteAndExecuteTakeover fails closed on space_unresolved without killing the daemon.
  const client = new AgentKernelClient({ socketPath });
  await client.connect();
  t.after(async () => {
    try {
      await client.close();
    } catch {}
  });
  await assert.rejects(
    () =>
      promoteAndExecuteTakeover(client, {
        spaceId: "sp-unknown",
        reason: "2fa",
        promoteOptions: {
          socketPath,
          dataDir,
          launcherBin: mockLauncher,
          env: { PATH: process.env.PATH, WAYLAND_DISPLAY: "wayland-test-0", XDG_RUNTIME_DIR: tmpDir },
        },
      }),
    (err) => {
      assert.equal(err.code, "ERR_VIEW_MOUNT_UNAVAILABLE");
      assert.equal(err.data?.promoteBlockedReason, "space_unresolved");
      return true;
    }
  );
  assert.equal(isPidAlive(oldDaemon.pid), true);
});
