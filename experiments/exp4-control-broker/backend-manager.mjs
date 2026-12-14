import fs from "node:fs";
import path from "node:path";
import { spawn } from "node:child_process";
import { fileURLToPath } from "node:url";
import { AgentKernelClient } from "../../clients/protocol/client.mjs";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
export const DEFAULT_GADOR_BIN =
  process.env.GADOR_BIN ||
  path.resolve(__dirname, "../../dist/gador/bin/gador");

function getRuntimeDir() {
  return process.env.XDG_RUNTIME_DIR || `/run/user/${process.getuid()}`;
}

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function isProcessAlive(pid) {
  if (!pid || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (err) {
    return err?.code === "EPERM";
  }
}

function isProcessGroupAlive(pgid) {
  if (!pgid || pgid <= 0) return false;
  try {
    process.kill(-pgid, 0);
    return true;
  } catch (err) {
    return err?.code === "EPERM";
  }
}

/**
 * 扫描 /proc 获取以 rootPid 为根（含同进程组）的子进程 PID 列表及其父子关系。
 */
function findProcessTreePids(rootPid) {
  const procEntries = fs.readdirSync("/proc", { withFileTypes: true });
  const parentMap = new Map(); // pid -> { ppid, pgrp }
  const childrenMap = new Map(); // ppid -> pid[]

  for (const entry of procEntries) {
    if (!entry.isDirectory() || !/^\d+$/.test(entry.name)) continue;
    const pid = Number(entry.name);
    try {
      const stat = fs.readFileSync(`/proc/${pid}/stat`, "utf8");
      const closeParen = stat.lastIndexOf(")");
      if (closeParen === -1) continue;
      const fields = stat.slice(closeParen + 2).trim().split(/\s+/);
      // fields[0] = state, fields[1] = ppid, fields[2] = pgrp
      const ppid = Number(fields[1]);
      const pgrp = Number(fields[2]);
      parentMap.set(pid, { ppid, pgrp });
      if (!childrenMap.has(ppid)) childrenMap.set(ppid, []);
      childrenMap.get(ppid).push(pid);
    } catch {
      // 进程在扫描期间退出，忽略
    }
  }

  const visited = new Set();
  const queue = [];
  if (parentMap.has(rootPid)) {
    visited.add(rootPid);
    queue.push(rootPid);
  }
  // 同时纳入同进程组（pgrp === rootPid）的成员，防止孤儿进程漏算
  for (const [pid, info] of parentMap.entries()) {
    if (info.pgrp === rootPid && !visited.has(pid)) {
      visited.add(pid);
      queue.push(pid);
    }
  }

  while (queue.length > 0) {
    const cur = queue.shift();
    const kids = childrenMap.get(cur) || [];
    for (const kid of kids) {
      if (!visited.has(kid)) {
        visited.add(kid);
        queue.push(kid);
      }
    }
  }

  return { visited, parentMap };
}

/**
 * 在 gamescope 包装模式下定位子 gador 主进程（ppid === wrapperPid 且命令行包含 gador），
 * 便于优先向其发送 SIGTERM 促其优雅刷盘（SQLite/LevelDB）。
 */
function findChildGadorMainPid(wrapperPid) {
  try {
    const { visited, parentMap } = findProcessTreePids(wrapperPid);
    for (const pid of visited) {
      if (pid === wrapperPid) continue;
      const info = parentMap.get(pid);
      if (!info || info.ppid !== wrapperPid) continue;
      try {
        const cmdline = fs.readFileSync(`/proc/${pid}/cmdline`, "utf8");
        if (cmdline.includes("gador") && !cmdline.includes("--type=")) {
          return pid;
        }
      } catch {}
    }
  } catch {}
  return null;
}

/**
 * 采集单个进程（不含子进程树）的真实 RSS/PSS 内存占用，用于精确测量 Broker 自身开销。
 */
export function collectSingleProcessMemory(pid) {
  let rssKb = 0;
  let pssKb = 0;
  try {
    const status = fs.readFileSync(`/proc/${pid}/status`, "utf8");
    const m = status.match(/^VmRSS:\s+(\d+)\s+kB/m);
    if (m) rssKb = Number(m[1]);
  } catch {}
  try {
    const smaps = fs.readFileSync(`/proc/${pid}/smaps_rollup`, "utf8");
    const m = smaps.match(/^Pss:\s+(\d+)\s+kB/m);
    if (m) {
      pssKb = Number(m[1]);
    } else {
      pssKb = rssKb;
    }
  } catch {
    pssKb = rssKb;
  }
  return {
    pid,
    processCount: 1,
    rssKb,
    pssKb,
    rssMiB: Number((rssKb / 1024).toFixed(2)),
    pssMiB: Number((pssKb / 1024).toFixed(2)),
  };
}

/**
 * 递归采集指定根进程（及其子进程树与同进程组成员）的真实 RSS/PSS 内存占用。
 */
export function collectProcessTreeMemory(rootPid) {
  const { visited } = findProcessTreePids(rootPid);

  let rssKb = 0;
  let pssKb = 0;
  const pids = [];

  for (const pid of visited) {
    let procRss = 0;
    let procPss = 0;
    let gotRss = false;
    let gotPss = false;

    try {
      const status = fs.readFileSync(`/proc/${pid}/status`, "utf8");
      const m = status.match(/^VmRSS:\s+(\d+)\s+kB/m);
      if (m) {
        procRss = Number(m[1]);
        gotRss = true;
      }
    } catch {
      continue;
    }

    try {
      const smaps = fs.readFileSync(`/proc/${pid}/smaps_rollup`, "utf8");
      const m = smaps.match(/^Pss:\s+(\d+)\s+kB/m);
      if (m) {
        procPss = Number(m[1]);
        gotPss = true;
      }
    } catch {
      // 某些内核线程或刚退出的进程不可读 smaps_rollup，回退到 VmRSS
    }

    if (gotRss) {
      pids.push(pid);
      rssKb += procRss;
      pssKb += gotPss ? procPss : procRss;
    }
  }

  return {
    rootPid,
    processCount: pids.length,
    pids,
    rssKb,
    pssKb,
    rssMiB: Number((rssKb / 1024).toFixed(2)),
    pssMiB: Number((pssKb / 1024).toFixed(2)),
  };
}

/**
 * 清理残留锁文件和崩溃标记，避免桌面模式弹出恢复气泡或被锁阻断。
 */
export function cleanupProfileLocks(profileDir, backendSocketPath) {
  const staleFiles = [
    path.join(profileDir, "SingletonLock"),
    path.join(profileDir, "SingletonSocket"),
    path.join(profileDir, "SingletonCookie"),
    backendSocketPath,
  ];
  for (const p of staleFiles) {
    try {
      fs.rmSync(p, { force: true });
    } catch {}
  }

  const prefsPath = path.join(profileDir, "Default", "Preferences");
  if (fs.existsSync(prefsPath)) {
    try {
      const json = JSON.parse(fs.readFileSync(prefsPath, "utf8"));
      if (json.profile && json.profile.exit_type === "Crashed") {
        json.profile.exit_type = "Normal";
        fs.writeFileSync(prefsPath, JSON.stringify(json), { mode: 0o600 });
      }
    } catch {}
  }
}

export class BackendManager {
  constructor({
    runDir,
    gadorBin = DEFAULT_GADOR_BIN,
    readyTimeoutMs = 15000,
    stopTimeoutMs = 5000,
  }) {
    this.runDir = runDir;
    this.gadorBin = gadorBin;
    this.readyTimeoutMs = readyTimeoutMs;
    this.stopTimeoutMs = stopTimeoutMs;

    this.backendSocketPath = path.join(runDir, "backend.sock");
    this.profileDir = path.join(runDir, "profile");
    this.xdgConfigDir = path.join(runDir, "xdg-config");

    this.mode = null;
    this.displayBackend = null;
    this.child = null;
    this.pid = null;
    this.stderrLines = [];
  }

  #buildBaseEnv() {
    const env = { ...process.env };
    env.XDG_CONFIG_HOME = this.xdgConfigDir;
    env.GADOR_VPN_NO_AUTO = "1";
    env.AGENT_KERNEL_SOCKET = this.backendSocketPath;
    env.XDG_RUNTIME_DIR = getRuntimeDir();
    // 防止误连到用户个人 X11 显示
    delete env.DISPLAY;
    return env;
  }

  #cleanupChildStreams(child) {
    if (!child) return;
    try {
      child.stdout?.removeAllListeners("data");
      child.stdout?.destroy();
    } catch {}
    try {
      child.stderr?.removeAllListeners("data");
      child.stderr?.destroy();
    } catch {}
  }

  async #spawnAndWait(cmd, args, env, mode, displayBackend) {
    fs.mkdirSync(this.profileDir, { recursive: true, mode: 0o700 });
    fs.mkdirSync(this.xdgConfigDir, { recursive: true, mode: 0o700 });
    cleanupProfileLocks(this.profileDir, this.backendSocketPath);

    this.stderrLines = [];
    let exitedEarly = null;
    let spawnError = null;

    const child = spawn(cmd, args, {
      detached: true,
      stdio: ["ignore", "pipe", "pipe"],
      env,
    });

    this.child = child;
    this.pid = child.pid || null;
    this.mode = mode;
    this.displayBackend = displayBackend;

    child.on("error", (err) => {
      spawnError = err;
      if (this.child === child) {
        this.child = null;
      }
    });

    const pushLog = (chunk) => {
      const lines = String(chunk)
        .split(/\r?\n/)
        .map((l) => l.trim())
        .filter(Boolean);
      for (const l of lines) {
        this.stderrLines.push(l);
        if (this.stderrLines.length > 40) this.stderrLines.shift();
      }
    };
    child.stdout?.on("data", pushLog);
    child.stderr?.on("data", pushLog);

    child.once("exit", (code, signal) => {
      exitedEarly = { code, signal };
      if (this.child === child) {
        this.child = null;
      }
    });

    const deadline = Date.now() + this.readyTimeoutMs;
    while (Date.now() < deadline) {
      if (spawnError) {
        await this.stop();
        throw new Error(
          `Backend (${mode}/${displayBackend}) spawn error: ${spawnError.message}`
        );
      }

      if (exitedEarly) {
        const stderrTail = this.stderrLines.slice(-8).join(" | ");
        await this.stop();
        throw new Error(
          `Backend (${mode}/${displayBackend}) exited early: code=${exitedEarly.code} signal=${exitedEarly.signal}; stderr=${stderrTail}`
        );
      }

      if (fs.existsSync(this.backendSocketPath)) {
        const probe = new AgentKernelClient({
          socketPath: this.backendSocketPath,
          timeoutMs: 2500,
          autoReconnect: false,
        });
        try {
          await probe.connect();
          const caps = await probe.capabilities();
          await probe.close();
          return {
            mode,
            displayBackend,
            pid: this.pid,
            capabilities: caps,
          };
        } catch {
          try {
            await probe.close();
          } catch {}
        }
      }
      await sleep(100);
    }

    const stderrTail = this.stderrLines.slice(-8).join(" | ");
    await this.stop();
    throw new Error(
      `Backend (${mode}/${displayBackend}) failed to become ready within ${this.readyTimeoutMs}ms; stderr=${stderrTail}`
    );
  }

  async start(mode) {
    if (mode !== "headless" && mode !== "desktop") {
      throw new Error(`Unsupported backend mode: ${mode}`);
    }
    if (this.pid || this.child) {
      await this.stop();
    }

    if (mode === "headless") {
      const env = this.#buildBaseEnv();
      delete env.WAYLAND_DISPLAY;
      const args = [
        "--agent-daemon",
        "--ozone-platform=headless",
        "--no-first-run",
        "--no-default-browser-check",
        "--hide-crash-restore-bubble",
        `--user-data-dir=${this.profileDir}`,
        `--agent-socket=${this.backendSocketPath}`,
      ];
      return this.#spawnAndWait(this.gadorBin, args, env, "headless", "headless");
    }

    // Desktop 模式：优先使用 niri 隐藏 agent Wayland 合成器 wayland-1-agent
    const desktopArgs = [
      "--raw-desktop",
      "--no-first-run",
      "--no-default-browser-check",
      "--hide-crash-restore-bubble",
      `--user-data-dir=${this.profileDir}`,
      `--agent-socket=${this.backendSocketPath}`,
    ];

    const runtimeDir = getRuntimeDir();
    const waylandAgentSock = path.join(runtimeDir, "wayland-1-agent");
    if (fs.existsSync(waylandAgentSock)) {
      const env = this.#buildBaseEnv();
      env.XDG_RUNTIME_DIR = runtimeDir;
      env.WAYLAND_DISPLAY = "wayland-1-agent";
      try {
        return await this.#spawnAndWait(
          this.gadorBin,
          desktopArgs,
          env,
          "desktop",
          "wayland-1-agent"
        );
      } catch (err) {
        await this.stop();
        // 回退到 gamescope 无头 Wayland 合成器
        console.warn(
          `[backend-manager] wayland-1-agent launch failed, falling back to gamescope: ${err.message}`
        );
      }
    }

    const env = this.#buildBaseEnv();
    delete env.WAYLAND_DISPLAY;
    const gamescopeArgs = [
      "--backend",
      "headless",
      "--expose-wayland",
      "--xwayland-count",
      "0",
      "-W",
      "1280",
      "-H",
      "720",
      "--",
      this.gadorBin,
      ...desktopArgs,
    ];
    return this.#spawnAndWait(
      "gamescope",
      gamescopeArgs,
      env,
      "desktop",
      "gamescope-headless"
    );
  }

  async stop() {
    const child = this.child;
    const pid = this.pid;
    const displayBackend = this.displayBackend;
    this.child = null;
    this.pid = null;
    this.mode = null;
    this.displayBackend = null;

    this.#cleanupChildStreams(child);

    if (pid) {
      // gamescope 包装模式下，优先给子 gador 主进程发 SIGTERM 促其有序刷盘
      if (displayBackend === "gamescope-headless") {
        const gadorPid = findChildGadorMainPid(pid);
        if (gadorPid) {
          try {
            process.kill(gadorPid, "SIGTERM");
          } catch {}
          const gadorDeadline = Date.now() + Math.min(3000, this.stopTimeoutMs);
          while (Date.now() < gadorDeadline) {
            if (!isProcessAlive(gadorPid)) break;
            await sleep(80);
          }
        }
      }

      // 向主进程发送 SIGTERM，让 Chromium 有序刷盘（SQLite Cookies / LevelDB LocalStorage）并自行关闭子进程
      try {
        process.kill(pid, "SIGTERM");
      } catch {}

      const deadline = Date.now() + this.stopTimeoutMs;
      while (Date.now() < deadline) {
        if (!isProcessAlive(pid) && !isProcessGroupAlive(pid)) {
          break;
        }
        await sleep(80);
      }

      if (isProcessAlive(pid) || isProcessGroupAlive(pid)) {
        try {
          process.kill(-pid, "SIGKILL");
        } catch {}
        try {
          process.kill(pid, "SIGKILL");
        } catch {}
        const killDeadline = Date.now() + 2000;
        while (Date.now() < killDeadline) {
          if (!isProcessAlive(pid) && !isProcessGroupAlive(pid)) {
            break;
          }
          await sleep(50);
        }
      }
    }

    cleanupProfileLocks(this.profileDir, this.backendSocketPath);
  }

  getMemoryTelemetry() {
    if (!this.pid) return null;
    return collectProcessTreeMemory(this.pid);
  }
}
