// Shared daemon promotion engine (zero external dependencies).
//
// A headless gador daemon (`--agent-daemon` / `--ozone-platform=headless`) cannot
// mount visible AgentViewWindows, so `takeover.request` / `page.attachView` fail
// with ERR_VIEW_MOUNT_UNAVAILABLE. This module promotes that daemon in place:
// snapshot shared spaces/pages → gracefully stop the headless process → respawn
// the same profile in a display-capable mode → restore shared spaces/pages and
// hand back an old→new spaceId/pageId map.
//
// Private (OTR) spaces are never restored: their cookies/session live only in
// memory and would be lost by a restart, so auto-promote refuses to touch them.

import childProcess from "node:child_process";
import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { AgentKernelClient, ProtocolError } from "./client.mjs";

const SINGLETON_FILES = ["SingletonLock", "SingletonSocket", "SingletonCookie"];
const ALLOWED_DAEMON_EXES = new Set([
  "gador-bin",
  "chrome",
  "chromium",
  "agent_kernel_daemon",
  "gador",
]);

const PROBE_TIMEOUT_MS = 1500;
const SNAPSHOT_TIMEOUT_MS = 2000;
const RESTORE_RPC_TIMEOUT_MS = 10000;
const TERM_WAIT_TIMEOUT_MS = 5000;
const TERM_POLL_INTERVAL_MS = 100;
const KILL_WAIT_TIMEOUT_MS = 2000;
const KILL_POLL_INTERVAL_MS = 50;
const READINESS_POLL_INTERVAL_MS = 200;
const DEFAULT_LOCK_TIMEOUT_MS = 20000;
const DEFAULT_LOCK_STALE_MS = 60000;
const DEFAULT_LOCK_POLL_MS = 80;
const CORRUPT_LOCK_GRACE_MS = 1000;
const MAX_LOCK_ATTEMPTS = 5000;
const PROMOTE_LOCK_FILE = ".gador-promote.lock";
const PROMOTE_SNAPSHOT_FILE = ".gador-promote-snapshot.json";
const inProcessLockChains = new Map();

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function isAutoPromoteDisabled(env) {
  const raw = env?.GADOR_AUTO_PROMOTE;
  if (raw === undefined || raw === null) return false;
  const v = String(raw).trim().toLowerCase();
  return v === "0" || v === "false" || v === "no" || v === "off";
}

function readJsonFileNoFollow(filePath) {
  const flags =
    fs.constants.O_RDONLY | (typeof fs.constants.O_NOFOLLOW === "number" ? fs.constants.O_NOFOLLOW : 0);
  const fd = fs.openSync(filePath, flags);
  try {
    const st = fs.fstatSync(fd);
    if (!st.isFile() || st.size > 65536) {
      throw new Error("Invalid lock file type or size");
    }
    const buf = Buffer.alloc(st.size);
    const bytesRead = st.size > 0 ? fs.readSync(fd, buf, 0, st.size, 0) : 0;
    return JSON.parse(buf.subarray(0, bytesRead).toString("utf8"));
  } finally {
    try {
      fs.closeSync(fd);
    } catch {}
  }
}

export function getPromoteLockPath(dataDir) {
  return path.join(path.resolve(dataDir), PROMOTE_LOCK_FILE);
}

export function isPromoteLockHeld(dataDir, { staleMs = DEFAULT_LOCK_STALE_MS } = {}) {
  const lockPath = getPromoteLockPath(dataDir);
  try {
    const owner = readJsonFileNoFollow(lockPath);
    const pid = Number(owner?.pid);
    const ts = Number(owner?.ts);
    const alive = Number.isInteger(pid) && pid > 0 && isRunning(pid);
    const fresh = Number.isFinite(ts) && Date.now() - ts <= staleMs;
    return alive && fresh;
  } catch {
    return false;
  }
}

/* ------------------------------------------------------------------ *
 * Path resolution
 * ------------------------------------------------------------------ */

export function resolveDefaultDataDir(env = process.env) {
  return (
    env.GADOR_DATA_DIR ||
    path.join(env.XDG_CONFIG_HOME || path.join(os.homedir(), ".config"), "gador")
  );
}

export function resolveDefaultSocketPath(env = process.env, options = {}) {
  if (env.AGENT_KERNEL_SOCKET) return env.AGENT_KERNEL_SOCKET;
  let runtime = env.XDG_RUNTIME_DIR;
  // Some MCP hosts strip XDG variables. Never override an explicit session
  // (including an empty one) or follow a symlink to another user's directory.
  if (runtime === undefined) {
    const { uid = process.getuid?.(), fsModule = fs } = options;
    if (uid !== undefined) {
      const dir = `/run/user/${uid}`;
      try {
        const stat = fsModule.lstatSync(dir);
        if (stat.isDirectory() && stat.uid === uid && (stat.mode & 0o777) === 0o700) {
          runtime = dir;
        }
      } catch {
        // Non-systemd sessions may have no per-user runtime directory.
      }
    }
  }
  return path.join(runtime || "/tmp", "gador", "ctl.sock");
}

export function resolveDefaultLauncherBin(env = process.env) {
  if (env.GADOR_LAUNCHER_BIN) return env.GADOR_LAUNCHER_BIN;

  const candidates = [];
  try {
    // Installed layout: <dist>/clients/protocol/daemon-promote.mjs → <dist>/bin/gador
    const here = path.dirname(fileURLToPath(import.meta.url));
    candidates.push(path.resolve(here, "../../bin/gador"));
  } catch {}
  const dataHome = env.XDG_DATA_HOME || path.join(os.homedir(), ".local", "share");
  candidates.push(path.join(dataHome, "gador", "bin", "gador"));
  candidates.push(path.join(os.homedir(), ".local", "bin", "gador"));

  for (const candidate of candidates) {
    try {
      if (fs.existsSync(candidate)) return candidate;
    } catch {}
  }
  return "gador";
}

/* ------------------------------------------------------------------ *
 * Display detection
 * ------------------------------------------------------------------ */

export function detectUsableDisplay(env = process.env, options = {}) {
  const {
    uid = typeof process.getuid === "function" ? process.getuid() : undefined,
    fsModule = fs,
  } = options;

  if (env.WAYLAND_DISPLAY) {
    return { available: true, platform: "wayland", envPatch: {} };
  }

  // Mirror scripts/package-gador.sh daemon_display_flags(): an explicitly set
  // XDG_RUNTIME_DIR (even an empty string) is authoritative and never falls back
  // to /run/user/<uid>, so a foreign session's Wayland socket is never used.
  let runtimeDir = null;
  if (
    Object.prototype.hasOwnProperty.call(env, "XDG_RUNTIME_DIR") &&
    env.XDG_RUNTIME_DIR !== undefined
  ) {
    runtimeDir = env.XDG_RUNTIME_DIR;
  } else if (uid !== undefined) {
    runtimeDir = `/run/user/${uid}`;
  }

  if (runtimeDir) {
    const found = findSingleWaylandSocket(runtimeDir, fsModule);
    if (found) {
      return {
        available: true,
        platform: "wayland",
        envPatch: { WAYLAND_DISPLAY: found, XDG_RUNTIME_DIR: runtimeDir },
      };
    }
  }

  if (env.DISPLAY) {
    return { available: true, platform: "x11", envPatch: {} };
  }

  return { available: false, platform: null, envPatch: {}, reason: "no_display" };
}

function findSingleWaylandSocket(runtimeDir, fsModule) {
  let entries;
  try {
    entries = fsModule.readdirSync(runtimeDir);
  } catch {
    return null;
  }
  if (!Array.isArray(entries)) return null;

  const sockets = [];
  for (const name of entries) {
    if (typeof name !== "string") continue;
    if (!name.startsWith("wayland-")) continue;
    if (name.endsWith(".lock")) continue;
    try {
      const st = fsModule.statSync(path.join(runtimeDir, name));
      if (st && typeof st.isSocket === "function" && st.isSocket()) sockets.push(name);
    } catch {}
  }

  // Ambiguous (0 or ≥2 sockets) → do not guess which compositor to attach to.
  return sockets.length === 1 ? sockets[0] : null;
}

/* ------------------------------------------------------------------ *
 * Cross-process promote lock
 * ------------------------------------------------------------------ */

export async function acquirePromoteLock(lockPath, options = {}) {
  const {
    timeoutMs = DEFAULT_LOCK_TIMEOUT_MS,
    staleMs = DEFAULT_LOCK_STALE_MS,
    pollMs = DEFAULT_LOCK_POLL_MS,
  } = options;
  if (!lockPath) {
    throw new ProtocolError("ERR_INVALID_PARAMS", "acquirePromoteLock requires a lockPath");
  }

  const normalizedPath = path.resolve(lockPath);
  const deadline = Date.now() + Math.max(0, timeoutMs);

  // Serialize in-process concurrent callers first so we never block the event loop
  // or self-deadlock on our own process.pid lock file.
  const prevChain = inProcessLockChains.get(normalizedPath) || Promise.resolve();
  let releaseInProcess;
  const myTurn = new Promise((resolve) => {
    releaseInProcess = resolve;
  });
  const nextChain = prevChain.then(
    () => myTurn,
    () => myTurn
  );
  inProcessLockChains.set(normalizedPath, nextChain);

  const finalizeInProcess = () => {
    if (releaseInProcess) {
      const done = releaseInProcess;
      releaseInProcess = null;
      done();
    }
    if (inProcessLockChains.get(normalizedPath) === nextChain) {
      inProcessLockChains.delete(normalizedPath);
    }
  };

  try {
    const remainingForQueue = deadline - Date.now();
    if (remainingForQueue <= 0) {
      throw new ProtocolError(
        "ERR_PROMOTE_LOCK_TIMEOUT",
        `Timed out after ${timeoutMs}ms waiting for in-process promote lock ${lockPath}`,
        { lockPath, timeoutMs, ownerPid: process.pid }
      );
    }
    let queueTimer = null;
    try {
      await Promise.race([
        prevChain,
        new Promise((_, reject) => {
          queueTimer = setTimeout(() => {
            reject(
              new ProtocolError(
                "ERR_PROMOTE_LOCK_TIMEOUT",
                `Timed out after ${timeoutMs}ms waiting for in-process promote lock ${lockPath}`,
                { lockPath, timeoutMs, ownerPid: process.pid }
              )
            );
          }, remainingForQueue);
          if (typeof queueTimer.unref === "function") queueTimer.unref();
        }),
      ]);
    } finally {
      if (queueTimer !== null) clearTimeout(queueTimer);
    }

    try {
      fs.mkdirSync(path.dirname(normalizedPath), { recursive: true, mode: 0o700 });
    } catch {}

    const token = crypto.randomBytes(8).toString("hex");
    let attempts = 0;

    for (;;) {
      if (++attempts > MAX_LOCK_ATTEMPTS) {
        throw new ProtocolError(
          "ERR_PROMOTE_LOCK_TIMEOUT",
          `Gave up waiting for promote lock ${lockPath}`,
          { lockPath, timeoutMs }
        );
      }

      try {
        const fd = fs.openSync(normalizedPath, "wx", 0o600);
        try {
          fs.writeSync(
            fd,
            JSON.stringify({ pid: process.pid, token, ts: Date.now() })
          );
        } finally {
          try {
            fs.closeSync(fd);
          } catch {}
        }
        break;
      } catch (err) {
        if (!err || err.code !== "EEXIST") throw err;
      }

      // Lock exists: only break it when the owner is gone or the lock is stale.
      let owner = null;
      let corrupt = false;
      try {
        owner = readJsonFileNoFollow(normalizedPath);
      } catch (err) {
        if (err && err.code === "ENOENT") continue; // released meanwhile → retry immediately
        corrupt = true;
      }

      let breakable = false;
      let corruptMtimeMs = 0;
      if (corrupt) {
        // Grace period: a concurrent writer may have created the file microseconds ago.
        let mtimeMs = 0;
        try {
          mtimeMs = fs.lstatSync(normalizedPath).mtimeMs;
        } catch {}
        corruptMtimeMs = mtimeMs;
        breakable = !mtimeMs || Date.now() - mtimeMs >= CORRUPT_LOCK_GRACE_MS;
      } else {
        const pid = Number(owner?.pid);
        const ts = Number(owner?.ts);
        const ownerDead = Number.isInteger(pid) && pid > 0 ? !isRunning(pid) : true;
        const stale = Number.isFinite(ts) ? Date.now() - ts > staleMs : true;
        breakable = ownerDead || stale;
      }

      if (breakable) {
        // TOCTOU-safe break: `stat`/`read` above and `unlink` below are two
        // separate syscalls, so a concurrent promoter can release the stale
        // lock and create a brand-new one in between. Never unlink the lock
        // path directly; move it aside atomically first, then verify that the
        // file we moved is still the stale one we inspected. A lock created by
        // another process is put back untouched instead of being destroyed.
        const staleTmpPath =
          `${normalizedPath}.stale-${process.pid}-` +
          crypto.randomBytes(8).toString("hex");
        let moved = false;
        try {
          fs.renameSync(normalizedPath, staleTmpPath);
          moved = true;
        } catch (err) {
          if (err && err.code === "ENOENT") {
            continue; // released meanwhile → retry immediately
          }
        }

        if (moved) {
          let sameAsInspected = false;
          if (corrupt) {
            // Unparseable lock: identify it by the mtime we judged stale.
            try {
              sameAsInspected = fs.lstatSync(staleTmpPath).mtimeMs === corruptMtimeMs;
            } catch {
              sameAsInspected = false;
            }
          } else {
            try {
              const movedOwner = readJsonFileNoFollow(staleTmpPath);
              const expectedPid = Number(owner?.pid);
              const expectedToken = owner?.token ?? null;
              sameAsInspected =
                Number(movedOwner?.pid) === expectedPid &&
                (expectedToken === null || movedOwner?.token === expectedToken);
            } catch {
              sameAsInspected = false;
            }
          }

          if (sameAsInspected) {
            try {
              fs.unlinkSync(staleTmpPath);
            } catch {}
            continue;
          }

          // We moved a lock that another process created after our inspection:
          // restore it without clobbering anything newer at the lock path.
          try {
            fs.linkSync(staleTmpPath, normalizedPath);
          } catch {}
          try {
            fs.unlinkSync(staleTmpPath);
          } catch {}
        }
      }

      if (Date.now() >= deadline) {
        throw new ProtocolError(
          "ERR_PROMOTE_LOCK_TIMEOUT",
          `Timed out after ${timeoutMs}ms waiting for promote lock ${lockPath}`,
          { lockPath, timeoutMs, ownerPid: owner?.pid ?? null }
        );
      }
      await sleep(Math.min(pollMs, Math.max(10, deadline - Date.now())));
    }

    let released = false;
    return function release() {
      if (released) return;
      released = true;
      try {
        const owner = readJsonFileNoFollow(normalizedPath);
        if (Number(owner?.pid) === process.pid && (!owner?.token || owner.token === token)) {
          fs.unlinkSync(normalizedPath);
        }
      } catch {}
      finalizeInProcess();
    };
  } catch (err) {
    finalizeInProcess();
    throw err;
  }
}

/* ------------------------------------------------------------------ *
 * /proc helpers
 * ------------------------------------------------------------------ */

function isPidAlive(pid) {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (err) {
    // EPERM: the process exists but belongs to another user.
    return !(err && (err.code === "ESRCH" || err.code === "EINVAL"));
  }
}

function isZombie(pid) {
  try {
    return /^State:\s*Z/m.test(fs.readFileSync(`/proc/${pid}/status`, "utf8"));
  } catch {
    return false;
  }
}

function isRunning(pid) {
  return isPidAlive(pid) && !isZombie(pid);
}

function readArgv(pid) {
  try {
    const raw = fs.readFileSync(`/proc/${pid}/cmdline`);
    if (!raw || raw.length === 0) return [];
    const parts = raw
      .toString("utf8")
      .split("\0")
      .filter((s) => s.length > 0);
    // Linux Chromium sometimes mutates argv into a single NUL-terminated space-joined string.
    if (parts.length === 1 && parts[0].includes(" --")) {
      return parts[0].trim().split(/\s+/);
    }
    return parts;
  } catch {
    return null;
  }
}

function readExeBasename(pid) {
  try {
    const target = fs.readlinkSync(`/proc/${pid}/exe`);
    return path.basename(target.replace(/\s+\(deleted\)$/, ""));
  } catch {
    try {
      return fs.readFileSync(`/proc/${pid}/comm`, "utf8").trim();
    } catch {
      return null;
    }
  }
}

function extractFlagValue(argv, flagName) {
  const prefix = `${flagName}=`;
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a.startsWith(prefix)) return a.slice(prefix.length);
    if (a === flagName && i + 1 < argv.length) return argv[i + 1];
  }
  return null;
}

function hasExactDaemonFlag(argv) {
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === "--agent-daemon") return true;
    if (a === "--ozone-platform=headless") return true;
    if (a === "--ozone-platform" && argv[i + 1] === "headless") return true;
  }
  return false;
}

function hasExplicitHeadlessCmdline(argv) {
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === "--ozone-platform=headless") return true;
    if (a === "--ozone-platform" && argv[i + 1] === "headless") return true;
  }
  return false;
}

// `requireExplicitHeadless` is set when the capability probe could NOT prove
// `viewMountAvailable === false` (socket unreachable / slow / malformed caps).
// In that case a merely "daemon-flagged" process might be a display-capable
// daemon that is just temporarily slow to answer, so killing it would destroy a
// healthy session: require an explicit headless proof in the cmdline.
function verifyHeadlessDaemonProcess(pid, dataDir, socketPath, options = {}) {
  const requireExplicitHeadless = options.requireExplicitHeadless === true;
  const argv = readArgv(pid);
  if (argv === null) return { ok: false, reason: "cmdline_unreadable" };
  if (argv.length === 0) return { ok: false, reason: "not_a_headless_daemon" };

  const exeName = readExeBasename(pid);
  const argv0Base = path.basename(argv[0]);
  const isKernelTestBinary =
    exeName === "agent_kernel_daemon" || argv0Base === "agent_kernel_daemon";

  const hasDaemonFlag = hasExactDaemonFlag(argv);
  const explicitlyHeadless = hasExplicitHeadlessCmdline(argv) || isKernelTestBinary;
  if (!hasDaemonFlag && !isKernelTestBinary) {
    return { ok: false, reason: "not_a_headless_daemon" };
  }
  if (requireExplicitHeadless && !explicitlyHeadless) {
    return { ok: false, reason: "headless_not_proven" };
  }
  const headlessProof = requireExplicitHeadless ? explicitlyHeadless : hasDaemonFlag;

  const resolvedDataDir = dataDir ? path.resolve(dataDir) : null;
  const argDataDir = extractFlagValue(argv, "--user-data-dir");
  if (argDataDir && resolvedDataDir && path.resolve(argDataDir) !== resolvedDataDir) {
    return { ok: false, reason: "profile_mismatch" };
  }

  const exeAllowed =
    (exeName && ALLOWED_DAEMON_EXES.has(exeName)) || ALLOWED_DAEMON_EXES.has(argv0Base);
  if (exeAllowed) {
    return { ok: true };
  }

  // Allow isolated Node.js mock daemons in test harnesses only when their exact
  // --user-data-dir or --agent-socket matches the target profile/socket.
  const isNodeExe =
    exeName === "node" || exeName === "nodejs" || argv0Base === "node" || argv0Base === "nodejs";
  if (isNodeExe && headlessProof) {
    const matchesDataDir =
      Boolean(argDataDir && resolvedDataDir && path.resolve(argDataDir) === resolvedDataDir);
    const argSock = extractFlagValue(argv, "--agent-socket");
    const matchesSocket = Boolean(
      argSock && socketPath && path.resolve(argSock) === path.resolve(socketPath)
    );
    if (matchesDataDir || matchesSocket) {
      return { ok: true };
    }
  }

  return { ok: false, reason: "not_a_headless_daemon" };
}

function verifyLauncherExecutable(launcherBin, env) {
  if (!launcherBin || typeof launcherBin !== "string") {
    throw new ProtocolError(
      "ERR_PROMOTE_FAILED",
      "Cannot promote daemon: launcher binary path is empty.",
      { promoteBlockedReason: "launcher_not_found", launcherBin: launcherBin ?? null }
    );
  }
  if (launcherBin.includes(path.sep) || launcherBin.includes("/")) {
    try {
      fs.accessSync(launcherBin, fs.constants.X_OK);
      return launcherBin;
    } catch {
      throw new ProtocolError(
        "ERR_PROMOTE_FAILED",
        `Cannot promote daemon: launcher is not executable: ${launcherBin}`,
        { promoteBlockedReason: "launcher_not_found", launcherBin }
      );
    }
  }
  const pathEnv = String(env?.PATH || "");
  for (const dir of pathEnv.split(path.delimiter)) {
    if (!dir) continue;
    const candidate = path.join(dir, launcherBin);
    try {
      fs.accessSync(candidate, fs.constants.X_OK);
      return candidate;
    } catch {}
  }
  throw new ProtocolError(
    "ERR_PROMOTE_FAILED",
    `Cannot promote daemon: launcher "${launcherBin}" not found on PATH.`,
    { promoteBlockedReason: "launcher_not_found", launcherBin }
  );
}

function readPpid(pid) {
  try {
    const m = /^PPid:\s*(\d+)/m.exec(fs.readFileSync(`/proc/${pid}/status`, "utf8"));
    return m ? Number(m[1]) : null;
  } catch {
    return null;
  }
}

function collectAncestorPids(maxDepth = 32) {
  const pids = new Set();
  let pid = process.pid;
  for (let i = 0; i < maxDepth && Number.isInteger(pid) && pid > 0; i++) {
    if (pids.has(pid)) break;
    pids.add(pid);
    const ppid = readPpid(pid);
    if (!Number.isInteger(ppid) || ppid <= 0) break;
    pid = ppid;
  }
  return pids;
}

function readSingletonLockPid(dataDir) {
  const lockPath = path.join(dataDir, "SingletonLock");
  let target = null;
  try {
    target = fs.readlinkSync(lockPath);
  } catch (err) {
    if (err && err.code === "EINVAL") {
      try {
        target = fs.readFileSync(lockPath, "utf8");
      } catch {}
    }
  }
  if (!target) return null;
  const m = /(\d+)\s*$/.exec(String(target).trim());
  if (!m) return null;
  const pid = Number(m[1]);
  return Number.isInteger(pid) && pid > 0 ? pid : null;
}

/* ------------------------------------------------------------------ *
 * Bounded UDS connect + kernel probing / snapshotting
 * ------------------------------------------------------------------ */

async function connectWithTimeout(client, timeoutMs = PROBE_TIMEOUT_MS) {
  let timer = null;
  try {
    await Promise.race([
      client.connect(),
      new Promise((_, reject) => {
        timer = setTimeout(() => {
          reject(new Error(`UDS connect timed out after ${timeoutMs}ms`));
        }, timeoutMs);
        if (typeof timer.unref === "function") timer.unref();
      }),
    ]);
  } catch (err) {
    try {
      await client.close();
    } catch {}
    throw err;
  } finally {
    if (timer !== null) clearTimeout(timer);
  }
}

function createTransientClient(socketPath, timeoutMs) {
  const client = new AgentKernelClient({ socketPath, timeoutMs });
  // Prevent unhandled EventEmitter 'error' crashes if the kernel sends malformed frames.
  client.on("error", () => {});
  return client;
}

async function probeCapabilities(socketPath, timeoutMs = PROBE_TIMEOUT_MS) {
  const client = createTransientClient(socketPath, timeoutMs);
  try {
    await connectWithTimeout(client, timeoutMs);
    const caps = await client.call("agent.capabilities", {}, timeoutMs);
    return { reachable: true, caps: caps || {} };
  } catch {
    return { reachable: false, caps: null };
  } finally {
    try {
      await client.close();
    } catch {}
  }
}

function isCapable(caps, target) {
  if (!caps || caps.viewMountAvailable !== true) return false;
  if (target === "desktop") return caps.runtimeMode === "desktop";
  return true;
}

function alreadyCapableResult(caps) {
  return {
    promoted: false,
    alreadyCapable: true,
    runtimeMode: caps?.runtimeMode ?? null,
    displayPlatform: null,
    viewMountAvailable: Boolean(caps?.viewMountAvailable),
    spaceIdMap: {},
    pageIdMap: {},
    restoredSharedSpaces: 0,
    restoredSharedPages: 0,
    failedSharedSpaces: 0,
    failedSharedPages: 0,
    lostPrivateSpaces: [],
  };
}

function mergeSnapshotItems(primary, seed, keyField) {
  const merged = new Map();
  for (const item of Array.isArray(primary) ? primary : []) {
    if (item && item[keyField]) merged.set(item[keyField], item);
  }
  for (const item of Array.isArray(seed) ? seed : []) {
    if (item && item[keyField] && !merged.has(item[keyField])) {
      merged.set(item[keyField], item);
    }
  }
  return Array.from(merged.values());
}

async function snapshotState(socketPath, { includeHostPages = false } = {}) {
  const client = createTransientClient(socketPath, SNAPSHOT_TIMEOUT_MS);
  try {
    await connectWithTimeout(client, SNAPSHOT_TIMEOUT_MS);
    const pageListParams = includeHostPages ? { fromHost: true } : {};
    const [spaceRes, pageRes] = await Promise.all([
      client.call("space.list", {}, SNAPSHOT_TIMEOUT_MS),
      client.call("page.list", pageListParams, SNAPSHOT_TIMEOUT_MS),
    ]);
    if (!Array.isArray(spaceRes?.spaces) || !Array.isArray(pageRes?.pages)) {
      return {
        ok: false,
        reachable: true,
        error: "Invalid space.list/page.list payload shape",
        spaces: [],
        pages: [],
      };
    }
    return {
      ok: true,
      reachable: true,
      spaces: spaceRes.spaces,
      pages: pageRes.pages,
    };
  } catch (err) {
    return {
      ok: false,
      reachable: false,
      error: err?.message || String(err),
      spaces: [],
      pages: [],
    };
  } finally {
    try {
      await client.close();
    } catch {}
  }
}

function splitSnapshot(snapshot) {
  const spaces = Array.isArray(snapshot?.spaces) ? snapshot.spaces : [];
  const pages = Array.isArray(snapshot?.pages) ? snapshot.pages : [];

  const sharedSpaces = spaces.filter((s) => s && s.spaceId && s.authMode !== "private");
  const lostPrivateSpaces = spaces
    .filter((s) => s && s.spaceId && s.authMode === "private")
    .map((s) => s.spaceId);

  const sharedIds = new Set(sharedSpaces.map((s) => s.spaceId));
  const sharedPages = pages.filter(
    (p) => p && p.pageId && sharedIds.has(p.spaceId) && !p.isNativeTab
  );

  return { sharedSpaces, sharedPages, lostPrivateSpaces };
}

function persistPromoteSnapshot(dataDir, payload) {
  const snapshotPath = path.join(path.resolve(dataDir), PROMOTE_SNAPSHOT_FILE);
  try {
    fs.mkdirSync(path.dirname(snapshotPath), { recursive: true, mode: 0o700 });
    // Persist IDs/names/URLs/viewports only — never cookies or form contents.
    fs.writeFileSync(snapshotPath, JSON.stringify(payload, null, 2), { mode: 0o600 });
    return snapshotPath;
  } catch {
    return null;
  }
}

function removePromoteSnapshot(snapshotPath) {
  if (!snapshotPath) return;
  try {
    fs.unlinkSync(snapshotPath);
  } catch {}
}

/* ------------------------------------------------------------------ *
 * Stopping the old daemon
 * ------------------------------------------------------------------ */

async function terminateProcess(pid, verifyStillTarget) {
  try {
    process.kill(pid, "SIGTERM");
  } catch {}

  const termDeadline = Date.now() + TERM_WAIT_TIMEOUT_MS;
  while (Date.now() < termDeadline) {
    if (!isRunning(pid)) return true;
    await sleep(TERM_POLL_INTERVAL_MS);
  }

  // Re-verify process identity immediately before escalating to SIGKILL (closes PID-reuse race).
  if (typeof verifyStillTarget === "function") {
    const check = verifyStillTarget();
    if (!check.ok) {
      return !isRunning(pid);
    }
  }

  try {
    process.kill(pid, "SIGKILL");
  } catch {}

  const killDeadline = Date.now() + KILL_WAIT_TIMEOUT_MS;
  while (Date.now() < killDeadline) {
    if (!isRunning(pid)) return true;
    await sleep(KILL_POLL_INTERVAL_MS);
  }
  return !isRunning(pid);
}

async function stopOldDaemon({
  dataDir,
  socketPath,
  reachable,
  requireExplicitHeadless = false,
}) {
  const pid = readSingletonLockPid(dataDir);
  let superseded = false;
  const verifyOpts = { requireExplicitHeadless };

  if (pid !== null) {
    if (collectAncestorPids().has(pid)) {
      return { stopped: false, reason: "pid_is_self_or_ancestor", pid };
    }
    const check = verifyHeadlessDaemonProcess(pid, dataDir, socketPath, verifyOpts);
    if (check.ok) {
      const terminated = await terminateProcess(pid, () =>
        verifyHeadlessDaemonProcess(pid, dataDir, socketPath, verifyOpts)
      );
      if (!terminated) {
        return { stopped: false, reason: "terminate_failed", pid };
      }
      superseded = true;
    } else if (!isRunning(pid)) {
      superseded = true; // stale lock left behind by a crashed daemon
    } else {
      return { stopped: false, reason: check.reason, pid };
    }
  } else if (!reachable) {
    superseded = true; // nothing holds the profile; clear leftovers so the new process can bind
  }

  if (!superseded) return { stopped: false, reason: "live_unverified_owner", pid };

  for (const name of SINGLETON_FILES) {
    try {
      fs.unlinkSync(path.join(dataDir, name));
    } catch {}
  }
  try {
    fs.unlinkSync(socketPath);
  } catch {}

  return { stopped: true, pid };
}

/* ------------------------------------------------------------------ *
 * Readiness + restore
 * ------------------------------------------------------------------ */

async function waitForCapableKernel(socketPath, target, timeoutMs, getSpawnError) {
  const deadline = Date.now() + Math.max(0, timeoutMs);
  let lastError = null;

  for (;;) {
    const spawnErr = typeof getSpawnError === "function" ? getSpawnError() : null;
    if (spawnErr) {
      throw new ProtocolError(
        "ERR_PROMOTE_FAILED",
        `Failed to spawn promoted launcher: ${spawnErr.message || spawnErr}`,
        { socketPath, target, code: spawnErr.code || null }
      );
    }

    const remaining = Math.max(150, Math.min(PROBE_TIMEOUT_MS, deadline - Date.now()));
    const client = createTransientClient(socketPath, remaining);
    try {
      await connectWithTimeout(client, remaining);
      const caps = await client.call("agent.capabilities", {}, remaining);
      if (isCapable(caps, target)) return { client, caps: caps || {} };
      lastError = new Error("kernel is reachable but not display-capable yet");
    } catch (err) {
      lastError = err;
    }
    try {
      await client.close();
    } catch {}

    if (Date.now() >= deadline) {
      throw new ProtocolError(
        "ERR_PROMOTE_TIMEOUT",
        `Promoted kernel did not become display-capable within ${timeoutMs}ms: ${
          lastError?.message || "unreachable"
        }`,
        { socketPath, target, timeoutMs }
      );
    }
    await sleep(READINESS_POLL_INTERVAL_MS);
  }
}

async function restoreSpacesAndPages(
  client,
  { sharedSpaces, sharedPages, recreatePrivateSpaces = [] }
) {
  const spaceIdMap = {};
  const pageIdMap = {};
  let restoredSharedSpaces = 0;
  let restoredSharedPages = 0;
  let failedSharedSpaces = 0;
  let failedSharedPages = 0;

  for (const sp of sharedSpaces) {
    let newSpaceId;
    try {
      const res = await client.call(
        "space.create",
        { authMode: "shared", name: sp.name },
        RESTORE_RPC_TIMEOUT_MS
      );
      newSpaceId = res?.spaceId;
    } catch {}
    if (!newSpaceId) {
      failedSharedSpaces += 1;
      failedSharedPages += sharedPages.filter((p) => p.spaceId === sp.spaceId).length;
      continue;
    }

    spaceIdMap[sp.spaceId] = newSpaceId;
    restoredSharedSpaces += 1;

    for (const pg of sharedPages) {
      if (pg.spaceId !== sp.spaceId) continue;
      try {
        const res = await client.call(
          "page.open",
          {
            spaceId: newSpaceId,
            url: pg.url || "about:blank",
            ...(pg.viewport ? { viewport: pg.viewport } : {}),
          },
          RESTORE_RPC_TIMEOUT_MS
        );
        if (res?.pageId) {
          pageIdMap[pg.pageId] = res.pageId;
          restoredSharedPages += 1;
        } else {
          failedSharedPages += 1;
        }
      } catch {
        failedSharedPages += 1;
      }
    }
  }

  let privateSessionReset = false;
  for (const psp of recreatePrivateSpaces) {
    if (!psp || !psp.spaceId) continue;
    let newSpaceId;
    try {
      const res = await client.call(
        "space.create",
        {
          authMode: "private",
          name: psp.name || psp.spaceId,
        },
        RESTORE_RPC_TIMEOUT_MS
      );
      newSpaceId = res?.spaceId;
    } catch {}
    if (!newSpaceId) continue;

    privateSessionReset = true;
    spaceIdMap[psp.spaceId] = newSpaceId;

    const pagesToReopen = Array.isArray(psp.pages) ? psp.pages : [];
    for (const pg of pagesToReopen) {
      try {
        const res = await client.call(
          "page.open",
          {
            spaceId: newSpaceId,
            url: pg.url || "about:blank",
            ...(pg.viewport ? { viewport: pg.viewport } : {}),
          },
          RESTORE_RPC_TIMEOUT_MS
        );
        if (res?.pageId) {
          pageIdMap[pg.pageId] = res.pageId;
        }
      } catch {}
    }
  }

  return {
    spaceIdMap,
    pageIdMap,
    restoredSharedSpaces,
    restoredSharedPages,
    failedSharedSpaces,
    failedSharedPages,
    privateSessionReset,
  };
}

/* ------------------------------------------------------------------ *
 * promoteDaemon
 * ------------------------------------------------------------------ */

export async function promoteDaemon(options = {}) {
  const env = options.env || process.env;
  const socketPath = options.socketPath || resolveDefaultSocketPath(env);
  const dataDir = options.dataDir || resolveDefaultDataDir(env);
  const launcherBin = options.launcherBin || resolveDefaultLauncherBin(env);
  const target = options.target === "desktop" ? "desktop" : "daemon";
  const restoreShared = options.restoreShared !== false;
  const includeHostPages = options.includeHostPages === true;
  const seedSpaces = Array.isArray(options.seedSpaces) ? options.seedSpaces : [];
  const seedPages = Array.isArray(options.seedPages) ? options.seedPages : [];
  const recreatePrivateSpaces = Array.isArray(options.recreatePrivateSpaces)
    ? options.recreatePrivateSpaces
    : [];
  const rawTimeout = Number(options.timeoutMs);
  const timeoutMs = Number.isFinite(rawTimeout) && rawTimeout > 0 ? rawTimeout : 15000;
  const hasCustomSpawn = typeof options.spawnFn === "function";
  const spawnFn = hasCustomSpawn ? options.spawnFn : childProcess.spawn;

  // 1) Idempotent pre-check: an already display-capable kernel needs no restart.
  const pre = await probeCapabilities(socketPath);
  if (pre.reachable && isCapable(pre.caps, target)) return alreadyCapableResult(pre.caps);

  // 2) Display pre-check: never stop a healthy daemon when promotion is impossible.
  const display = detectUsableDisplay(env);
  if (!display.available) {
    throw new ProtocolError(
      "ERR_VIEW_MOUNT_UNAVAILABLE",
      "Cannot promote daemon: no usable Wayland/X11 display detected.",
      { promoteBlockedReason: "no_display", reason: display.reason }
    );
  }

  // 3) Pre-flight verify launcher binary before touching any live process.
  const resolvedLauncher = hasCustomSpawn
    ? launcherBin
    : verifyLauncherExecutable(launcherBin, env);

  // 4) Serialize concurrent promoters on this profile (MCP server + CLI + tray).
  const release = await acquirePromoteLock(getPromoteLockPath(dataDir), {
    timeoutMs: Math.max(timeoutMs, DEFAULT_LOCK_TIMEOUT_MS),
  });
  try {
    // 5) Re-check under the lock: another promoter may have just finished.
    const recheck = await probeCapabilities(socketPath);
    if (recheck.reachable && isCapable(recheck.caps, target)) {
      return alreadyCapableResult(recheck.caps);
    }

    // 6) Snapshot shared spaces/pages before the restart wipes them.
    // Merge caller-supplied seedSpaces/seedPages (from a registered agent connection)
    // because the real kernel hides agent-assigned pages from unregistered non-host callers.
    const snapshot = await snapshotState(socketPath, { includeHostPages });
    if (recheck.reachable && !snapshot.ok) {
      throw new ProtocolError(
        "ERR_PROMOTE_FAILED",
        `Refusing to stop running daemon because state snapshot failed: ${snapshot.error || "unknown error"}`,
        { promoteBlockedReason: "snapshot_failed" }
      );
    }
    const mergedSnapshot = {
      ...snapshot,
      spaces: mergeSnapshotItems(snapshot.spaces, seedSpaces, "spaceId"),
      pages: mergeSnapshotItems(snapshot.pages, seedPages, "pageId"),
    };
    const { sharedSpaces, sharedPages, lostPrivateSpaces } = splitSnapshot(mergedSnapshot);

    // Persist minimal recovery snapshot (IDs/names/URLs/viewports only) before kill.
    const snapshotPath = persistPromoteSnapshot(dataDir, {
      ts: Date.now(),
      target,
      sharedSpaces: sharedSpaces.map((s) => ({ spaceId: s.spaceId, name: s.name })),
      sharedPages: sharedPages.map((p) => ({
        pageId: p.pageId,
        spaceId: p.spaceId,
        url: p.url || "about:blank",
        ...(p.viewport ? { viewport: p.viewport } : {}),
      })),
      lostPrivateSpaces,
    });

    // 7) Stop the verified headless daemon holding this profile (SIGTERM → SIGKILL fallback).
    // When the capability probe could not prove `viewMountAvailable === false`
    // (unreachable / slow / malformed caps), a merely daemon-flagged process may
    // be a display-capable kernel that is just temporarily slow: only kill it
    // when its cmdline explicitly proves headless mode.
    const capabilityProvenHeadless =
      recheck.reachable === true && recheck.caps?.viewMountAvailable === false;
    const stop = await stopOldDaemon({
      dataDir,
      socketPath,
      reachable: recheck.reachable || snapshot.reachable,
      requireExplicitHeadless: target === "daemon" && !capabilityProvenHeadless,
    });
    if (!stop.stopped) {
      removePromoteSnapshot(snapshotPath);
      throw new ProtocolError(
        "ERR_PROMOTE_REFUSED",
        `Refusing to promote: profile owner is not a verifiable headless daemon (${stop.reason}).`,
        { promoteBlockedReason: stop.reason, pid: stop.pid ?? null }
      );
    }

    // 8) Spawn the promoted process (detached, no stdio) on the detected display.
    const args =
      target === "desktop"
        ? ["--desktop", `--user-data-dir=${dataDir}`]
        : [
            "--agent-daemon",
            `--user-data-dir=${dataDir}`,
            `--agent-socket=${socketPath}`,
            "--class=gador",
            "--no-first-run",
            "--no-default-browser-check",
          ];
    const childEnv = { ...env, ...display.envPatch, AGENT_KERNEL_SOCKET: socketPath };
    if (target === "daemon") childEnv.GADOR_DAEMON_DISPLAY = display.platform;

    let spawnError = null;
    const child = spawnFn(resolvedLauncher, args, {
      detached: true,
      stdio: "ignore",
      env: childEnv,
    });
    if (child && typeof child.on === "function") {
      child.on("error", (err) => {
        spawnError = err;
      });
    }
    if (child && typeof child.unref === "function") child.unref();

    // 9) Wait until the new kernel can actually mount views.
    let client;
    let caps;
    try {
      ({ client, caps } = await waitForCapableKernel(
        socketPath,
        target,
        timeoutMs,
        () => spawnError
      ));
    } catch (err) {
      if (snapshotPath && err instanceof ProtocolError) {
        err.data = { ...(err.data || {}), snapshotPath };
      }
      throw err;
    }

    try {
      const restored = restoreShared
        ? await restoreSpacesAndPages(client, {
            sharedSpaces,
            sharedPages,
            recreatePrivateSpaces,
          })
        : {
            spaceIdMap: {},
            pageIdMap: {},
            restoredSharedSpaces: 0,
            restoredSharedPages: 0,
            failedSharedSpaces: 0,
            failedSharedPages: 0,
            privateSessionReset: false,
          };

      if (restored.failedSharedSpaces === 0 && restored.failedSharedPages === 0) {
        removePromoteSnapshot(snapshotPath);
      }

      return {
        promoted: true,
        alreadyCapable: false,
        runtimeMode: caps.runtimeMode,
        displayPlatform: display.platform,
        viewMountAvailable: true,
        spaceIdMap: restored.spaceIdMap,
        pageIdMap: restored.pageIdMap,
        restoredSharedSpaces: restored.restoredSharedSpaces,
        restoredSharedPages: restored.restoredSharedPages,
        failedSharedSpaces: restored.failedSharedSpaces,
        failedSharedPages: restored.failedSharedPages,
        ...(restored.privateSessionReset ? { privateSessionReset: true } : {}),
        ...(restored.failedSharedSpaces > 0 || restored.failedSharedPages > 0
          ? { snapshotPath }
          : {}),
        lostPrivateSpaces,
      };
    } finally {
      try {
        await client.close();
      } catch {}
    }
  } finally {
    release();
  }
}

/* ------------------------------------------------------------------ *
 * promoteAndExecuteTakeover
 * ------------------------------------------------------------------ */

async function rpc(client, method, params = {}, timeoutMs) {
  if (typeof client?.request === "function") return client.request(method, params);
  if (typeof client?.call === "function") {
    return timeoutMs === undefined
      ? client.call(method, params)
      : client.call(method, params, timeoutMs);
  }
  throw new ProtocolError(
    "ERR_INTERNAL",
    "Client does not expose request()/call() for RPC dispatch"
  );
}

function executeMode(client, mode, { spaceId, pageId, reason, interactive, takeoverParams }) {
  if (mode === "attachView") {
    return rpc(client, "page.attachView", { pageId, interactive: Boolean(interactive) });
  }
  if (mode === "sensitive") {
    return Promise.resolve({
      promoted: false,
      alreadyCapable: true,
      viewMountAvailable: true,
    });
  }
  return rpc(client, "takeover.request", {
    spaceId,
    reason,
    ...(pageId ? { pageId } : {}),
    ...(takeoverParams && typeof takeoverParams === "object" ? takeoverParams : {}),
  });
}

async function resolveTakeoverTarget(client, { spaceId, pageId }) {
  let spaceRes;
  let pageRes;
  try {
    [spaceRes, pageRes] = await Promise.all([
      rpc(client, "space.list", {}),
      rpc(client, "page.list", {}),
    ]);
  } catch (err) {
    throw new ProtocolError(
      "ERR_VIEW_MOUNT_UNAVAILABLE",
      `Cannot verify space authMode before auto-promote: ${err?.message || err}`,
      {
        promoteBlockedReason: "space_unresolved",
        spaceId: spaceId || null,
        pageId: pageId || null,
      }
    );
  }

  const spaces = Array.isArray(spaceRes?.spaces) ? spaceRes.spaces : [];
  const pages = Array.isArray(pageRes?.pages) ? pageRes.pages : [];

  let targetSpaceId = spaceId || null;
  let targetPageId = pageId || null;
  let targetPage = null;

  if (pageId) {
    targetPage = pages.find((p) => p?.pageId === pageId) || null;
    targetSpaceId = spaceId || targetPage?.spaceId || null;
  } else if (spaceId) {
    const inSpace = pages.filter((p) => p?.spaceId === spaceId);
    const nonNative = inSpace.filter((p) => !p.isNativeTab);
    const pool = nonNative.length > 0 ? nonNative : inSpace;
    targetPage = pool.length > 0 ? pool[pool.length - 1] : null;
    targetPageId = targetPage?.pageId || null;
  }

  const targetSpace = spaces.find((s) => s?.spaceId === targetSpaceId) || null;
  if (!targetSpace) {
    throw new ProtocolError(
      "ERR_VIEW_MOUNT_UNAVAILABLE",
      "Cannot auto-promote because target space could not be resolved to verify authMode.",
      {
        promoteBlockedReason: "space_unresolved",
        spaceId: targetSpaceId,
        pageId: targetPageId,
      }
    );
  }

  const targetSpacePages = pages.filter(
    (p) => p && p.pageId && p.spaceId === targetSpaceId && !p.isNativeTab
  );

  return {
    spaces,
    pages,
    targetSpace,
    targetSpaceId,
    targetPage,
    targetPageId,
    targetSpacePages,
  };
}

async function resolveIdsAfterLostRace(client, { targetSpace, targetSpaceId, targetPage, targetPageId }) {
  const [spaceRes, pageRes] = await Promise.all([
    rpc(client, "space.list", {}).catch(() => ({ spaces: [] })),
    rpc(client, "page.list", {}).catch(() => ({ pages: [] })),
  ]);
  const spaces = Array.isArray(spaceRes?.spaces) ? spaceRes.spaces : [];
  const pages = Array.isArray(pageRes?.pages) ? pageRes.pages : [];

  if (spaces.some((s) => s?.spaceId === targetSpaceId)) {
    const resolvedPage =
      targetPageId && pages.some((p) => p?.pageId === targetPageId) ? targetPageId : null;
    return { mappedSpaceId: targetSpaceId, mappedPageId: resolvedPage };
  }

  const matchedSpace = spaces.find(
    (s) => s?.authMode === targetSpace.authMode && s?.name === targetSpace.name
  );
  if (!matchedSpace) {
    throw new ProtocolError(
      "ERR_VIEW_MOUNT_UNAVAILABLE",
      "Another process promoted the daemon concurrently, and the original space could not be re-resolved on the new kernel.",
      {
        promoteBlockedReason: "lost_race_unresolved",
        promoted: false,
        alreadyCapable: true,
        previousSpaceId: targetSpaceId,
        previousPageId: targetPageId,
      }
    );
  }

  let mappedPageId = null;
  if (targetPage) {
    const matchedPage = pages.find(
      (p) => p?.spaceId === matchedSpace.spaceId && p?.url === targetPage.url
    );
    mappedPageId = matchedPage?.pageId || null;
  }
  return { mappedSpaceId: matchedSpace.spaceId, mappedPageId };
}

export async function promoteAndExecuteTakeover(client, options = {}) {
  const {
    spaceId,
    pageId,
    reason,
    mode = "takeover",
    interactive = true,
    allowPrivateReset = false,
    autoPromote = true,
    onAfterPromote,
    promoteOptions = {},
    takeoverParams,
  } = options;
  const env = promoteOptions.env || process.env;

  const caps = (await rpc(client, "agent.capabilities", {})) || {};

  if (caps.viewMountAvailable === true) {
    return executeMode(client, mode, { spaceId, pageId, reason, interactive, takeoverParams });
  }

  if (!autoPromote || isAutoPromoteDisabled(env)) {
    if (mode === "sensitive") {
      return { promoted: false, autoPromoteDisabled: true, viewMountAvailable: false };
    }
    return executeMode(client, mode, { spaceId, pageId, reason, interactive, takeoverParams });
  }

  // --- auto-promote path -------------------------------------------------
  const {
    spaces: callerSpaces,
    pages: callerPages,
    targetSpace,
    targetSpaceId,
    targetPage,
    targetPageId,
    targetSpacePages,
  } = await resolveTakeoverTarget(client, { spaceId, pageId });

  const isPrivateTarget = targetSpace.authMode === "private";
  if (isPrivateTarget && !allowPrivateReset) {
    // OTR cookies/session only exist in memory: restarting would silently log the user out.
    throw new ProtocolError(
      "ERR_VIEW_MOUNT_UNAVAILABLE",
      "Auto-promote blocked for private (OTR) space because restarting the daemon would discard in-memory OTR cookies/session. Use a shared space, run `gador --promote` first, or pass allowPrivateReset=true.",
      {
        privateOtrPromoteBlocked: true,
        promoteBlockedReason: "private_otr_blocked",
        spaceId: targetSpaceId,
        pageId: targetPageId || null,
        authMode: "private",
      }
    );
  }

  const recreatePrivateSpaces =
    isPrivateTarget && allowPrivateReset
      ? [
          {
            spaceId: targetSpaceId,
            name: targetSpace.name,
            pages: targetSpacePages.map((p) => ({
              pageId: p.pageId,
              url: p.url || "about:blank",
              ...(p.viewport ? { viewport: p.viewport } : {}),
            })),
          },
        ]
      : [];

  const promo = await promoteDaemon({
    ...promoteOptions,
    socketPath:
      promoteOptions.socketPath || client?.socketPath || resolveDefaultSocketPath(env),
    env,
    seedSpaces: callerSpaces,
    seedPages: callerPages,
    recreatePrivateSpaces,
  });

  const promotionContext = {
    promoted: promo.promoted,
    alreadyCapable: promo.alreadyCapable,
    displayPlatform: promo.displayPlatform,
    previousSpaceId: targetSpaceId || null,
    previousPageId: targetPageId || null,
    spaceIdMap: promo.spaceIdMap,
    pageIdMap: promo.pageIdMap,
    restoredSharedSpaces: promo.restoredSharedSpaces,
    restoredSharedPages: promo.restoredSharedPages,
    failedSharedSpaces: promo.failedSharedSpaces || 0,
    failedSharedPages: promo.failedSharedPages || 0,
    lostPrivateSpaces: promo.lostPrivateSpaces,
    ...(promo.privateSessionReset ? { privateSessionReset: true } : {}),
    ...(promo.snapshotPath ? { snapshotPath: promo.snapshotPath } : {}),
  };

  try {
    if (typeof client?.close === "function") await client.close();
    if (typeof client?.connect === "function") await client.connect();

    if (typeof onAfterPromote === "function") await onAfterPromote(promo);

    let mappedSpaceId;
    let mappedPageId;
    if (promo.alreadyCapable) {
      ({ mappedSpaceId, mappedPageId } = await resolveIdsAfterLostRace(client, {
        targetSpace,
        targetSpaceId,
        targetPage,
        targetPageId,
      }));
      // Lost race: another promoter restarted the kernel first. Never dispatch
      // the follow-up primitive with a null pageId (page.attachView({ pageId: null })
      // would mount an arbitrary/unknown view); fail closed instead.
      if ((targetPageId && !mappedPageId) || (mode === "attachView" && !mappedPageId)) {
        throw new ProtocolError(
          "ERR_VIEW_MOUNT_UNAVAILABLE",
          "Another process promoted the daemon concurrently, and the target page could not be re-resolved on the new kernel.",
          {
            promoteBlockedReason: "lost_race_unresolved",
            promoted: false,
            alreadyCapable: true,
            previousSpaceId: targetSpaceId || null,
            previousPageId: targetPageId || null,
          }
        );
      }
    } else {
      mappedSpaceId = targetSpaceId ? promo.spaceIdMap[targetSpaceId] || null : null;
      mappedPageId = targetPageId ? promo.pageIdMap[targetPageId] || null : null;
      if (targetSpaceId && !mappedSpaceId) {
        throw new ProtocolError(
          "ERR_PROMOTE_FAILED",
          "Daemon promoted, but target space could not be restored on the new kernel.",
          { promoteBlockedReason: "target_space_not_restored" }
        );
      }
      if (targetPageId && !mappedPageId) {
        throw new ProtocolError(
          "ERR_PROMOTE_FAILED",
          "Daemon promoted, but target page could not be restored on the new kernel.",
          { promoteBlockedReason: "target_page_not_restored" }
        );
      }
    }

    const rpcRes =
      mode === "attachView"
        ? await rpc(client, "page.attachView", {
            pageId: mappedPageId,
            interactive: Boolean(interactive),
          })
        : await rpc(client, "takeover.request", {
            spaceId: mappedSpaceId,
            reason: reason || "human_takeover_required",
            ...(mappedPageId ? { pageId: mappedPageId } : {}),
            ...(takeoverParams && typeof takeoverParams === "object" ? takeoverParams : {}),
          });

    return {
      ...rpcRes,
      ...promotionContext,
      spaceId: rpcRes?.spaceId || mappedSpaceId || null,
      pageId: rpcRes?.pageId || mappedPageId || null,
      notice: promo.privateSessionReset
        ? "Promoted headless daemon to visible display mode and recreated the private (OTR) space with fresh cookies; pages were reopened by URL (in-page state reset). Use the updated spaceId/pageId."
        : "Promoted headless daemon to visible display mode and reopened shared spaces/pages by URL (in-page form/JS state may need re-entry); use the updated spaceId/pageId for subsequent calls.",
    };
  } catch (err) {
    // Preserve promotion context on post-promote failure so callers learn the new IDs.
    if (err && typeof err === "object") {
      err.data = {
        ...(err.data && typeof err.data === "object" ? err.data : {}),
        ...promotionContext,
      };
    }
    throw err;
  }
}
