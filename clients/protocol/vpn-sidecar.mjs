// Generic managed VPN sidecar runner & profile switcher for Gador.
// Keeps all user VPN YAML configs & credentials strictly isolated under
// ~/.config/gador/vpn/sidecars/<id>/ (mode 0700/0600) — NEVER inside the repo.
import { spawn } from "node:child_process";
import fs from "node:fs";
import net from "node:net";
import os from "node:os";
import path from "node:path";
import { AgentKernelClient } from "./client.mjs";
import {
  getVpnStoreState,
  resolveVpnStoreDir,
  upsertVpnProfile,
} from "./vpn-store.mjs";

const SAFE_ID_RE = /^[a-zA-Z0-9_-]{1,64}$/;
const ENGINE_CANDIDATES = {
  mihomo: ["/usr/bin/mihomo", "/usr/sbin/mihomo", "/usr/local/bin/mihomo"],
  "clash-meta": ["/usr/bin/clash-meta", "/usr/sbin/clash-meta", "/usr/bin/mihomo"],
};

const GEODATA_SEARCH_DIRS = [
  path.join(os.homedir(), ".local/share/io.github.clash-verge-rev.clash-verge-rev"),
  path.join(os.homedir(), ".local/share/com.follow.clash"),
  "/etc/mihomo",
  "/etc/clash",
];

export function resolveSidecarDir(sidecarId, storeDir = resolveVpnStoreDir()) {
  if (!SAFE_ID_RE.test(String(sidecarId || ""))) {
    throw new Error(`Invalid sidecar id: ${sidecarId}`);
  }
  return path.join(storeDir, "sidecars", sidecarId);
}

export function findSidecarBinary(engine = "mihomo") {
  const candidates = ENGINE_CANDIDATES[engine] || ENGINE_CANDIDATES.mihomo;
  for (const bin of candidates) {
    if (fs.existsSync(bin)) return bin;
  }
  return null;
}

export function probeLoopbackPort(port, timeoutMs = 450) {
  return new Promise((resolve) => {
    const sock = net.createConnection({ host: "127.0.0.1", port });
    let settled = false;
    const finish = (ok) => {
      if (settled) return;
      settled = true;
      sock.destroy();
      resolve(ok);
    };
    sock.setTimeout(timeoutMs);
    sock.once("connect", () => finish(true));
    sock.once("timeout", () => finish(false));
    sock.once("error", () => finish(false));
  });
}

function readLivePid(pidFile) {
  if (!fs.existsSync(pidFile)) return null;
  const pid = Number(fs.readFileSync(pidFile, "utf8").trim());
  if (!Number.isInteger(pid) || pid <= 1) return null;
  try {
    process.kill(pid, 0);
    return pid;
  } catch {
    return null;
  }
}

function linkGeoDataIntoDir(dir) {
  const targets = [
    ["geoip.dat", ["geoip.dat", "GEOIP.dat"]],
    ["geosite.dat", ["geosite.dat", "GEOSITE.dat"]],
    ["Country.mmdb", ["Country.mmdb"]],
    ["geoip.metadb", ["geoip.metadb", "GEOIP.metadb"]],
  ];
  const linked = [];
  for (const [destName, candidates] of targets) {
    const dest = path.join(dir, destName);
    if (fs.existsSync(dest)) continue;
    outer: for (const searchDir of GEODATA_SEARCH_DIRS) {
      for (const name of candidates) {
        const src = path.join(searchDir, name);
        if (fs.existsSync(src)) {
          try {
            fs.symlinkSync(src, dest);
            linked.push(destName);
          } catch {}
          break outer;
        }
      }
    }
  }
  return linked;
}

// Rewrite top-level loopback ports in a Clash/Mihomo YAML so the Gador sidecar
// never collides with host OS Clash/FlClash ports (e.g. 7890/9090).
export function sanitizeSidecarYaml(rawYaml, { port, controllerPort }) {
  const lines = String(rawYaml || "").replace(/\r\n/g, "\n").split("\n");
  const filtered = [];
  for (const line of lines) {
    if (
      /^(mixed-port|port|socks-port|redir-port|tproxy-port|allow-lan|bind-address|external-controller|secret)\s*:/.test(
        line
      )
    ) {
      continue;
    }
    filtered.push(line);
  }
  const header = [
    `mixed-port: ${port}`,
    "bind-address: 127.0.0.1",
    "allow-lan: false",
    `external-controller: 127.0.0.1:${controllerPort}`,
  ];
  return header.join("\n") + "\n" + filtered.join("\n").replace(/^\n+/, "");
}

export function importYamlSidecarProfile(
  sourceYamlPath,
  {
    id,
    name,
    port = 17890,
    controllerPort = 19090,
    engine = "mihomo",
    ipv6Policy = "disable",
    activate = true,
    actor = "user",
    backupReason = "",
    storeDir = resolveVpnStoreDir(),
  } = {}
) {
  const absSrc = path.resolve(sourceYamlPath);
  if (!fs.existsSync(absSrc)) {
    throw new Error(`YAML config not found: ${absSrc}`);
  }
  const baseId =
    id ||
    path
      .basename(absSrc, path.extname(absSrc))
      .replace(/[^a-zA-Z0-9_-]+/g, "-")
      .replace(/^-+|-+$/g, "")
      .slice(0, 48) ||
    "custom-vpn";
  if (!SAFE_ID_RE.test(baseId)) {
    throw new Error(`Invalid profile id: ${baseId}`);
  }

  const sidecarDir = resolveSidecarDir(baseId, storeDir);
  fs.mkdirSync(sidecarDir, { recursive: true, mode: 0o700 });
  const rawYaml = fs.readFileSync(absSrc, "utf8");
  const rewritten = sanitizeSidecarYaml(rawYaml, { port, controllerPort });
  const configFile = path.join(sidecarDir, "config.yaml");
  fs.writeFileSync(configFile, rewritten, { mode: 0o600 });
  const linkedGeo = linkGeoDataIntoDir(sidecarDir);

  const storeBefore = getVpnStoreState(storeDir);
  if (activate) {
    for (const existing of storeBefore.profiles || []) {
      if (existing.scope === "browser" && existing.autoApply && existing.id !== baseId) {
        upsertVpnProfile(
          { ...existing, autoApply: false },
          {
            actor,
            backupReason: backupReason || `deactivate_previous_auto_vpn:${existing.id}`,
            storeDir,
          }
        );
      }
    }
  }

  const saved = upsertVpnProfile(
    {
      id: baseId,
      name: name || `独立 Sidecar (${baseId})`,
      scope: "browser",
      mode: "strict_tunnel",
      endpoint: `socks5://127.0.0.1:${port}`,
      dohServer: "https://dns.quad9.net/dns-query",
      bypassList: ["localhost", "127.0.0.1", "::1", "*.local"],
      ipv6Policy,
      failClosed: true,
      autoApply: Boolean(activate),
      sidecar: { engine, id: baseId, port, controllerPort },
      note: `Private isolated ${engine} sidecar on 127.0.0.1:${port} (stored strictly outside repo).`,
    },
    {
      actor,
      backupReason: backupReason || `import_sidecar_yaml:${baseId}`,
      storeDir,
    }
  );

  return {
    profile: saved.profile,
    backup: saved.backup,
    sidecarDir,
    configFile,
    linkedGeo,
  };
}

export async function getSidecarStatus(profile, storeDir = resolveVpnStoreDir()) {
  if (!profile?.sidecar) {
    return { configured: false, running: false };
  }
  const { engine, id, port, controllerPort } = profile.sidecar;
  const dir = resolveSidecarDir(id, storeDir);
  const configFile = path.join(dir, "config.yaml");
  const pidFile = path.join(dir, "sidecar.pid");
  const pid = readLivePid(pidFile);
  const listening = await probeLoopbackPort(port);
  return {
    configured: true,
    engine,
    id,
    port,
    controllerPort: controllerPort || null,
    dir,
    configExists: fs.existsSync(configFile),
    pid,
    listening,
    running: listening,
  };
}

export async function ensureVpnSidecar(profile, storeDir = resolveVpnStoreDir()) {
  if (!profile?.sidecar) {
    return { started: false, alreadyRunning: false, configured: false };
  }
  const { engine, id, port, controllerPort } = profile.sidecar;
  const dir = resolveSidecarDir(id, storeDir);
  const configFile = path.join(dir, "config.yaml");
  const pidFile = path.join(dir, "sidecar.pid");
  const logFile = path.join(dir, "sidecar.log");

  if (!fs.existsSync(configFile)) {
    throw new Error(`Private VPN sidecar config missing: ${configFile}`);
  }
  linkGeoDataIntoDir(dir);

  if (await probeLoopbackPort(port)) {
    return {
      configured: true,
      started: false,
      alreadyRunning: true,
      id,
      engine,
      port,
      controllerPort: controllerPort || null,
      pid: readLivePid(pidFile),
    };
  }

  const bin = findSidecarBinary(engine);
  if (!bin) {
    throw new Error(`VPN sidecar engine binary not found for "${engine}"`);
  }

  fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
  const logFd = fs.openSync(logFile, "a", 0o600);
  try {
    const child = spawn(bin, ["-d", dir, "-f", configFile], {
      detached: true,
      stdio: ["ignore", logFd, logFd],
      env: {
        PATH: process.env.PATH || "/usr/bin:/bin",
        HOME: process.env.HOME || "",
      },
    });
    child.unref();
    fs.writeFileSync(pidFile, `${child.pid}\n`, { mode: 0o600 });

    for (let i = 0; i < 40; i++) {
      if (await probeLoopbackPort(port, 300)) {
        return {
          configured: true,
          started: true,
          alreadyRunning: false,
          id,
          engine,
          port,
          controllerPort: controllerPort || null,
          pid: child.pid,
        };
      }
      await new Promise((r) => setTimeout(r, 150));
    }
    throw new Error(
      `VPN sidecar "${id}" (${engine}) failed to listen on 127.0.0.1:${port}; check ${logFile}`
    );
  } finally {
    fs.closeSync(logFd);
  }
}

export async function stopVpnSidecar(sidecarId, storeDir = resolveVpnStoreDir()) {
  const dir = resolveSidecarDir(sidecarId, storeDir);
  const pidFile = path.join(dir, "sidecar.pid");
  const pid = readLivePid(pidFile);
  if (!pid) {
    if (fs.existsSync(pidFile)) fs.unlinkSync(pidFile);
    return { stopped: false, reason: "not_running", id: sidecarId };
  }
  try {
    process.kill(pid, "SIGTERM");
  } catch {}
  for (let i = 0; i < 25; i++) {
    try {
      process.kill(pid, 0);
      await new Promise((r) => setTimeout(r, 120));
    } catch {
      break;
    }
  }
  if (fs.existsSync(pidFile)) fs.unlinkSync(pidFile);
  return { stopped: true, pid, id: sidecarId };
}

export async function listSidecarProxyGroups(profile) {
  const ctrlPort = profile?.sidecar?.controllerPort;
  if (!ctrlPort) {
    throw new Error("This VPN profile does not expose a local sidecar controller port.");
  }
  const res = await fetch(`http://127.0.0.1:${ctrlPort}/proxies`);
  if (!res.ok) {
    throw new Error(`Sidecar controller returned HTTP ${res.status}`);
  }
  const data = await res.json();
  const proxies = data.proxies || {};
  const groups = [];
  for (const [name, info] of Object.entries(proxies)) {
    if (info && Array.isArray(info.all) && info.all.length > 0 && name !== "GLOBAL") {
      groups.push({
        name,
        type: info.type,
        now: info.now || "",
        all: info.all,
      });
    }
  }
  return { profileId: profile.id, controllerPort: ctrlPort, groups };
}

export async function selectSidecarNode(profile, groupName, nodeName) {
  const ctrlPort = profile?.sidecar?.controllerPort;
  if (!ctrlPort) {
    throw new Error("This VPN profile does not expose a local sidecar controller port.");
  }
  const url = `http://127.0.0.1:${ctrlPort}/proxies/${encodeURIComponent(groupName)}`;
  const res = await fetch(url, {
    method: "PUT",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ name: nodeName }),
  });
  if (!res.ok) {
    const body = await res.text().catch(() => "");
    throw new Error(`Failed to select node "${nodeName}" in "${groupName}": HTTP ${res.status} ${body}`);
  }
  return { switched: true, profileId: profile.id, group: groupName, node: nodeName };
}

export async function switchActiveVpnProfile(
  targetId,
  socketPath,
  { actor = "user", storeDir = resolveVpnStoreDir() } = {}
) {
  const store = getVpnStoreState(storeDir);
  const profiles = store.profiles || [];

  // Switch to direct_only (disable autoApply on all browser profiles and stop managed sidecars)
  if (targetId === "direct" || targetId === "direct_only" || targetId === "off") {
    const stoppedSidecars = [];
    for (const p of profiles) {
      if (p.scope === "browser" && p.autoApply) {
        upsertVpnProfile(
          { ...p, autoApply: false },
          { actor, backupReason: `switch_vpn_to_direct:${p.id}`, storeDir }
        );
      }
      if (p.sidecar) {
        stoppedSidecars.push(await stopVpnSidecar(p.sidecar.id, storeDir));
      }
    }
    let tunnel = null;
    if (socketPath && fs.existsSync(socketPath)) {
      const client = new AgentKernelClient({ socketPath, timeoutMs: 8000 });
      try {
        await client.connect();
        tunnel = await client.setTunnel({
          scope: "browser",
          mode: "direct_only",
          ipv6Policy: "disable",
          failClosed: false,
        });
      } finally {
        await client.close().catch(() => {});
      }
    }
    return { activeProfile: "direct_only", stoppedSidecars, tunnel };
  }

  const target = profiles.find((p) => p.id === targetId);
  if (!target) {
    throw new Error(
      `VPN profile "${targetId}" not found. Available: ${profiles.map((p) => p.id).join(", ") || "(none)"}`
    );
  }

  // Stop other managed sidecars on conflicting or unused profiles, update autoApply
  const stoppedSidecars = [];
  for (const p of profiles) {
    if (p.id === target.id) continue;
    if (p.scope === "browser" && p.autoApply) {
      upsertVpnProfile(
        { ...p, autoApply: false },
        { actor, backupReason: `switch_vpn_to_${target.id}:deactivate_${p.id}`, storeDir }
      );
    }
    if (p.sidecar && (!target.sidecar || p.sidecar.id !== target.sidecar.id)) {
      stoppedSidecars.push(await stopVpnSidecar(p.sidecar.id, storeDir));
    }
  }

  const updated = upsertVpnProfile(
    { ...target, autoApply: true },
    { actor, backupReason: `switch_vpn_activate:${target.id}`, storeDir }
  );

  let sidecar = null;
  if (updated.profile.sidecar) {
    sidecar = await ensureVpnSidecar(updated.profile, storeDir);
  }

  let tunnel = null;
  if (socketPath && fs.existsSync(socketPath)) {
    const client = new AgentKernelClient({ socketPath, timeoutMs: 8000 });
    try {
      await client.connect();
      tunnel = await client.setTunnel({
        scope: updated.profile.scope || "browser",
        mode: updated.profile.mode,
        endpoint: updated.profile.endpoint || undefined,
        dohServer: updated.profile.dohServer || undefined,
        bypassList: updated.profile.bypassList,
        webrtcPolicy: updated.profile.webrtcPolicy || "disable_non_proxied_udp",
        ipv6Policy: updated.profile.ipv6Policy || "disable",
        failClosed: updated.profile.failClosed !== false,
      });
    } finally {
      await client.close().catch(() => {});
    }
  }

  return {
    activeProfile: updated.profile.id,
    endpoint: updated.profile.endpoint,
    ipv6Policy: updated.profile.ipv6Policy,
    sidecar,
    stoppedSidecars,
    tunnel,
  };
}

export async function applyAutoVpnProfileToKernel(
  socketPath,
  { storeDir = resolveVpnStoreDir(), waitSocketMs = 15000 } = {}
) {
  const store = getVpnStoreState(storeDir);
  const profile = (store.profiles || []).find(
    (p) => p && p.scope === "browser" && p.autoApply === true
  );
  if (!profile) {
    return { applied: false, reason: "no_auto_apply_profile" };
  }

  let sidecarResult = null;
  if (profile.sidecar) {
    sidecarResult = await ensureVpnSidecar(profile, storeDir);
  }

  const deadline = Date.now() + waitSocketMs;
  while (Date.now() < deadline) {
    if (fs.existsSync(socketPath)) {
      const client = new AgentKernelClient({ socketPath, timeoutMs: 8000 });
      try {
        await client.connect();
        const tunnel = await client.setTunnel({
          scope: profile.scope || "browser",
          mode: profile.mode,
          endpoint: profile.endpoint || undefined,
          dohServer: profile.dohServer || undefined,
          bypassList: profile.bypassList,
          webrtcPolicy: profile.webrtcPolicy || "disable_non_proxied_udp",
          ipv6Policy: profile.ipv6Policy || "disable",
          failClosed: profile.failClosed !== false,
        });
        await client.close();
        return { applied: true, profileId: profile.id, sidecar: sidecarResult, tunnel };
      } catch {
        await client.close().catch(() => {});
      }
    }
    await new Promise((r) => setTimeout(r, 200));
  }
  return {
    applied: false,
    profileId: profile.id,
    sidecar: sidecarResult,
    reason: "kernel_socket_timeout",
  };
}
