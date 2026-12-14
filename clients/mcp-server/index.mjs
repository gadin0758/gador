#!/usr/bin/env node
import { spawn } from "node:child_process";
import fs from "node:fs";
import net from "node:net";
import os from "node:os";
import path from "node:path";
import {
  isPromoteLockHeld,
  resolveDefaultDataDir,
} from "../protocol/daemon-promote.mjs";
import { GadorMcpServer } from "./server.mjs";

function resolveSocketPath() {
  if (process.env.AGENT_KERNEL_SOCKET) {
    return process.env.AGENT_KERNEL_SOCKET;
  }
  if (process.env.XDG_RUNTIME_DIR) {
    return path.join(process.env.XDG_RUNTIME_DIR, "gador", "ctl.sock");
  }
  return "/tmp/gador/ctl.sock";
}

function findGadorLauncher() {
  const candidates = [
    path.join(os.homedir(), ".local/bin/gador"),
    path.join(os.homedir(), ".local/share/gador/bin/gador"),
    "gador",
  ];
  for (const c of candidates) {
    if (c === "gador" || fs.existsSync(c)) return c;
  }
  return "gador";
}

// Actively probe whether the UDS accepts connections (detects stale/orphaned
// socket files left behind after an unclean gador crash or restart).
function probeUdsReachable(socketPath, timeoutMs = 600) {
  return new Promise((resolve) => {
    if (!fs.existsSync(socketPath)) {
      resolve({ reachable: false, code: "ENOENT" });
      return;
    }
    const sock = net.createConnection(socketPath);
    let settled = false;
    const finish = (res) => {
      if (settled) return;
      settled = true;
      sock.destroy();
      resolve(res);
    };
    sock.setTimeout(timeoutMs);
    sock.once("connect", () => finish({ reachable: true, code: null }));
    sock.once("timeout", () => finish({ reachable: false, code: "ETIMEDOUT" }));
    sock.once("error", (err) => finish({ reachable: false, code: err?.code || "ERR" }));
  });
}

let bootInFlight = null;

async function ensureKernelSocketReady(socketPath) {
  const firstProbe = await probeUdsReachable(socketPath);
  if (firstProbe.reachable) return;

  if (process.env.GADOR_MCP_NO_AUTOBOOT === "1") {
    // Do not auto-spawn in tests/managed setups, just wait briefly in case
    // an external gador restart is mid-flight.
    for (let i = 0; i < 20; i++) {
      const p = await probeUdsReachable(socketPath, 250);
      if (p.reachable) return;
      await new Promise((r) => setTimeout(r, 150));
    }
    return;
  }

  if (bootInFlight) {
    await bootInFlight;
    return;
  }

  bootInFlight = (async () => {
    // Re-check once inside the lock to avoid racing an external gador restart.
    const recheck = await probeUdsReachable(socketPath);
    if (recheck.reachable) return;

    // Wait briefly (~1.2s) in case the user is actively restarting gador --desktop,
    // so MCP attaches to their restarted window instead of racing to spawn a daemon.
    for (let i = 0; i < 6; i++) {
      await new Promise((r) => setTimeout(r, 200));
      const p = await probeUdsReachable(socketPath, 250);
      if (p.reachable) return;
    }

    const gadorDataDir = resolveDefaultDataDir(process.env);
    // If a daemon promotion is actively in progress for this profile, wait for
    // its lock to clear instead of racing to spawn a duplicate headless daemon.
    const lockWaitDeadline = Date.now() + 20000;
    while (isPromoteLockHeld(gadorDataDir) && Date.now() < lockWaitDeadline) {
      await new Promise((r) => setTimeout(r, 200));
      const p = await probeUdsReachable(socketPath, 250);
      if (p.reachable) return;
    }

    // Confirmed unreachable: clean stale socket file if ECONNREFUSED, then launch daemon.
    const staleProbe = await probeUdsReachable(socketPath, 250);
    if (staleProbe.reachable) return;
    if (staleProbe.code === "ECONNREFUSED") {
      try {
        fs.unlinkSync(socketPath);
      } catch {}
    }

    const bin = findGadorLauncher();
    const child = spawn(
      bin,
      [
        "--agent-daemon",
        `--user-data-dir=${gadorDataDir}`,
        `--agent-socket=${socketPath}`,
        "--class=gador",
        "--no-first-run",
        "--no-default-browser-check",
      ],
      {
        detached: true,
        stdio: "ignore",
        env: {
          ...process.env,
          AGENT_KERNEL_SOCKET: socketPath,
          CHROME_DESKTOP: "gador.desktop",
        },
      }
    );
    child.unref();

    for (let i = 0; i < 60; i++) {
      const p = await probeUdsReachable(socketPath, 300);
      if (p.reachable) return;
      await new Promise((r) => setTimeout(r, 200));
    }
  })();

  try {
    await bootInFlight;
  } finally {
    bootInFlight = null;
  }
}

const socketPath = resolveSocketPath();
const server = new GadorMcpServer({
  socketPath,
  autoReconnect: true,
  beforeReconnect: ensureKernelSocketReady,
});

const rl = server.serveStdio();
rl.on("close", async () => {
  await server.close();
  process.exit(0);
});

// Attach eagerly ONLY if a Gador kernel (desktop or daemon) is already listening.
// Do NOT auto-spawn a headless daemon during bare MCP startup (`initialize`/`tools/list`)
// so `~/.config/gador/SingletonLock` is never preempted before the user opens desktop Gador;
// the first actual browser tool call will transparently connect or auto-boot on demand.
probeUdsReachable(socketPath, 200).then((probe) => {
  if (!probe.reachable) return;
  server.connectKernel().catch((err) => {
    process.stderr.write(
      `[gador-mcp] Initial kernel UDS connect deferred (${socketPath}): ${err.message}; will auto-reconnect on demand.\n`
    );
  });
});
