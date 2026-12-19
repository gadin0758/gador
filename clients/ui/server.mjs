import { resolveDefaultSocketPath } from "../protocol/daemon-promote.mjs";
import { execFileSync, spawn } from "node:child_process";
import fs from "node:fs";
import http from "node:http";
import net from "node:net";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

import { CORE_MCP_TOOLS } from "../mcp-server/tools.mjs";
import { AgentKernelClient } from "../protocol/index.mjs";
import {
  getMediaWatchState,
  updateMediaWatch,
} from "../protocol/media-watch-store.mjs";
import {
  getPrivacyShieldState,
  updatePrivacyShield,
} from "../protocol/privacy-shield-store.mjs";
import {
  execModuleInSandbox,
  getModuleCustomSettings,
  getModulesState,
  installModule,
  isModuleEnabled,
  isModuleInstalled,
  listActiveCustomSettingsPanels,
  probeModuleInSandbox,
  requestModuleInstallChallenge,
  resetModuleCustomSettings,
  runModulesDoctor,
  setModuleEnabled,
  uninstallModule,
  updateModuleCustomSettings,
} from "../../modules/registry.mjs";
import {
  getSandboxStatus,
  stopAllModuleContainers,
  stopModuleContainer,
} from "../../modules/sandbox/container-manager.mjs";
import {
  clearModuleInstallPassphrase,
  getModuleAuthStatus,
  getTrustedKeyring,
  setModuleInstallPassphrase,
} from "../../modules/verifier.mjs";
import {
  clearVpnBackups,
  createVpnBackup,
  deleteVpnBackup,
  deleteVpnProfile,
  getVpnStoreState,
  restoreVpnBackup,
  upsertVpnProfile,
} from "../protocol/vpn-store.mjs";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const PUBLIC_DIR = path.join(__dirname, "public");
const CLIENTS_DIR = path.resolve(__dirname, "..");

const MIME_TYPES = {
  ".html": "text/html; charset=utf-8",
  ".css": "text/css; charset=utf-8",
  ".js": "application/javascript; charset=utf-8",
  ".json": "application/json; charset=utf-8",
  ".svg": "image/svg+xml",
};

const ALLOWED_RPC_METHODS = new Set([
  "agent.capabilities",
  "agent.register",
  "agent.heartbeat",
  "agent.unregister",
  "agent.list",
  "space.create",
  "space.list",
  "space.close",
  "page.open",
  "page.list",
  "page.close",
  "page.attachView",
  "page.detachView",
  "page.listNativeTabs",
  "page.attachActiveTab",
  "page.detachTab",
  "page.focusTab",
  "page.assign",
  "page.release",
  "page.setPersistent",
  "page.claim",
  "page.listPendingNavigations",
  "page.approveNavigation",
  "navigation.getAllowedDomains",
  "navigation.addAllowedDomain",
  "navigation.removeAllowedDomain",
  "navigation.setAllowedDomains",
  "page.snapshot",
  "page.checkInteraction",
  "egress.get_summary",
  "egress.get_events",
  "egress.get_policy",
  "egress.set_policy",
  "takeover.request",
  "takeover.release",
  "dialog.handle",
  "cdp.send",
  "network.setTunnel",
  "network.getStatus",
  "ui.getAppearance",
  "ui.setAppearance",
]);

const ALLOWED_NATIVE_USER_URLS = new Set([
  "https://accounts.google.com",
  "https://myaccount.google.com",
  "https://chromewebstore.google.com",
  "chrome://settings/people",
  "chrome://settings/syncSetup",
  "chrome://password-manager/passwords",
  "chrome://settings/payments",
  "chrome://settings/addresses",
  "chrome://extensions",
  "chrome://extensions/shortcuts",
  "chrome://settings/#gador-modules",
  "chrome://downloads",
  "chrome://settings/downloads",
  "chrome://bookmarks",
  "chrome://history",
  "chrome://settings/clearBrowserData",
  "chrome://settings/importData",
  "chrome://settings/privacy",
  "chrome://settings/content",
  "chrome://settings/search",
  "chrome://settings/onStartup",
  "chrome://settings/defaultBrowser",
  "chrome://settings/appearance",
  "chrome://settings/fonts",
  "chrome://settings/performance",
  "chrome://settings/system",
  "chrome://settings/languages",
  "chrome://settings/reset",
  "chrome://version",
]);

function probeTcpPort(host, port, timeoutMs = 80) {
  return new Promise((resolve) => {
    const sock = net.createConnection({ host, port });
    let settled = false;
    const done = (ok) => {
      if (settled) return;
      settled = true;
      try {
        sock.destroy();
      } catch {}
      resolve(ok);
    };
    sock.setTimeout(timeoutMs);
    sock.once("connect", () => done(true));
    sock.once("timeout", () => done(false));
    sock.once("error", () => done(false));
  });
}

function normalizeProxyEndpoint(raw, fallbackScheme = "http") {
  const s = String(raw || "").trim();
  if (!s) return "";
  if (/^(socks5h?|socks4a?|https?|quic):\/\//i.test(s)) {
    return s.replace(/^socks5h:\/\//i, "socks5://");
  }
  return `${fallbackScheme}://${s}`;
}

function parseBypassEnv() {
  const raw = process.env.NO_PROXY || process.env.no_proxy || "";
  const list = raw
    .split(",")
    .map((s) => s.trim())
    .filter(Boolean);
  return list.length ? list : ["localhost", "127.0.0.1"];
}

async function detectHostProxy() {
  // 1. Environment variables (ALL_PROXY / HTTPS_PROXY / HTTP_PROXY)
  for (const key of ["ALL_PROXY", "all_proxy", "HTTPS_PROXY", "https_proxy", "HTTP_PROXY", "http_proxy"]) {
    const val = process.env[key];
    if (val && val.trim()) {
      return {
        detected: true,
        endpoint: normalizeProxyEndpoint(val, key.toLowerCase().includes("all") ? "socks5" : "http"),
        source: `环境变量 ${key}`,
        bypassList: parseBypassEnv(),
      };
    }
  }

  // 2. GNOME gsettings system proxy
  try {
    const mode = execFileSync("gsettings", ["get", "org.gnome.system.proxy", "mode"], {
      encoding: "utf8",
      timeout: 500,
      stdio: ["ignore", "pipe", "ignore"],
    })
      .trim()
      .replace(/^'|'$/g, "");
    if (mode === "manual") {
      const readG = (schema, k) =>
        execFileSync("gsettings", ["get", schema, k], {
          encoding: "utf8",
          timeout: 400,
          stdio: ["ignore", "pipe", "ignore"],
        })
          .trim()
          .replace(/^'|'$/g, "");
      const socksHost = readG("org.gnome.system.proxy.socks", "host");
      const socksPort = Number(readG("org.gnome.system.proxy.socks", "port")) || 0;
      if (socksHost && socksPort > 0) {
        return {
          detected: true,
          endpoint: `socks5://${socksHost}:${socksPort}`,
          source: "GNOME 系统代理 (SOCKS)",
          bypassList: ["localhost", "127.0.0.1"],
        };
      }
      const httpHost = readG("org.gnome.system.proxy.http", "host");
      const httpPort = Number(readG("org.gnome.system.proxy.http", "port")) || 0;
      if (httpHost && httpPort > 0) {
        return {
          detected: true,
          endpoint: `http://${httpHost}:${httpPort}`,
          source: "GNOME 系统代理 (HTTP)",
          bypassList: ["localhost", "127.0.0.1"],
        };
      }
    }
  } catch {
    // gsettings not available or not GNOME
  }

  // 3. KDE kioslaverc system proxy
  try {
    const kdePath = path.join(os.homedir(), ".config", "kioslaverc");
    if (fs.existsSync(kdePath)) {
      const text = fs.readFileSync(kdePath, "utf8");
      if (/ProxyType\s*=\s*1/.test(text)) {
        const socksMatch = text.match(/socksProxy\s*=\s*(.+)/i);
        if (socksMatch?.[1]?.trim()) {
          const ep = socksMatch[1].trim().replace(/\s+/, ":");
          return {
            detected: true,
            endpoint: normalizeProxyEndpoint(ep, "socks5"),
            source: "KDE 系统代理 (SOCKS)",
            bypassList: ["localhost", "127.0.0.1"],
          };
        }
        const httpMatch = text.match(/https?Proxy\s*=\s*(.+)/i);
        if (httpMatch?.[1]?.trim()) {
          const ep = httpMatch[1].trim().replace(/\s+/, ":");
          return {
            detected: true,
            endpoint: normalizeProxyEndpoint(ep, "http"),
            source: "KDE 系统代理 (HTTP)",
            bypassList: ["localhost", "127.0.0.1"],
          };
        }
      }
    }
  } catch {
    // ignore KDE config read error
  }

  // 4. Probe common local proxy daemons (Clash/Mihomo/Clash Verge/V2Ray/Sing-box)
  const commonLocal = [
    { port: 7890, scheme: "http", label: "本机代理 Clash/Mihomo (:7890)" },
    { port: 7897, scheme: "http", label: "本机代理 Clash Verge (:7897)" },
    { port: 10808, scheme: "socks5", label: "本机代理 V2Ray/v2rayN (:10808)" },
    { port: 10809, scheme: "http", label: "本机代理 V2Ray HTTP (:10809)" },
    { port: 2080, scheme: "socks5", label: "本机代理 Sing-box (:2080)" },
    { port: 1080, scheme: "socks5", label: "本机代理 SOCKS5 (:1080)" },
  ];
  for (const probe of commonLocal) {
    if (await probeTcpPort("127.0.0.1", probe.port)) {
      return {
        detected: true,
        endpoint: `${probe.scheme}://127.0.0.1:${probe.port}`,
        source: probe.label,
        bypassList: ["localhost", "127.0.0.1"],
      };
    }
  }

  return {
    detected: false,
    endpoint: "",
    source: "当前宿主机未检测到系统代理（直连）",
    bypassList: ["localhost", "127.0.0.1"],
  };
}

function resolveGadorBinPath() {
  const candidates = [
    path.join(os.homedir(), ".local", "share", "gador", "lib", "gador-engine", "gador-bin"),
    path.resolve(CLIENTS_DIR, "..", "lib", "gador-engine", "gador-bin"),
    path.resolve(CLIENTS_DIR, "..", "sources", "chromium-158.0.8127.36", "out", "AgentDev", "chrome"),
  ];
  for (const c of candidates) {
    if (fs.existsSync(c)) return c;
  }
  return null;
}

export function resolveGadorSocketPath() {
  return resolveDefaultSocketPath();
}

function sendJson(res, status, data) {
  res.writeHead(status, {
    "Content-Type": "application/json; charset=utf-8",
    "Cache-Control": "no-store",
    "X-Content-Type-Options": "nosniff",
    "X-Frame-Options": "DENY",
    "Referrer-Policy": "no-referrer",
  });
  res.end(JSON.stringify(data));
}

// Tolerate every plausible kernel reply shape for navigation.getAllowedDomains
// ({ domains } | { allowedDomains } | { globalAllowedDomains } | string[]) and
// always return a clean deduplicated string[].
function normalizeDomainList(raw) {
  let list = [];
  if (Array.isArray(raw)) {
    list = raw;
  } else if (raw && typeof raw === "object") {
    const candidate =
      raw.domains ?? raw.allowedDomains ?? raw.globalAllowedDomains ?? raw.result;
    if (Array.isArray(candidate)) list = candidate;
  }
  const seen = new Set();
  const out = [];
  for (const item of list) {
    const domain = String(item || "").trim();
    if (!domain || seen.has(domain)) continue;
    seen.add(domain);
    out.push(domain);
  }
  return out;
}

async function readJsonBody(req, maxBytes = 1024 * 1024) {
  const chunks = [];
  let total = 0;
  // The default async iterator destroys an unfinished IncomingMessage on
  // early return. Let HTTP drain the rest without buffering it so the 413
  // and any subsequent request on this connection can finish normally.
  for await (const chunk of req.iterator({ destroyOnReturn: false })) {
    total += chunk.length;
    if (total > maxBytes) break;
    chunks.push(chunk);
  }
  if (total > maxBytes) {
    req.resume();
    const err = new Error("Request body too large");
    err.status = 413;
    err.code = "ERR_PAYLOAD_TOO_LARGE";
    throw err;
  }
  const text = Buffer.concat(chunks).toString("utf8");
  if (!text) return {};
  try {
    return JSON.parse(text);
  } catch {
    const err = new Error("Malformed JSON request body");
    err.status = 400;
    err.code = "ERR_INVALID_PARAMS";
    throw err;
  }
}

export async function startGadorUiServer({
  socketPath = resolveGadorSocketPath(),
  host = "127.0.0.1",
  port = Number(process.env.GADOR_UI_PORT || 43118),
  launchNative = null,
} = {}) {
  const client = new AgentKernelClient({ socketPath });
  const sseClients = new Set();
  let connected = false;
  let followHostProxy = false;
  let followHostProxyScope = "browser";
  let lastHostProxyState = {
    enabled: false,
    scope: "browser",
    detected: false,
    endpoint: "",
    source: "未启用",
  };
  let hostProxyTimer = null;

  async function syncHostProxyNow(scope = followHostProxyScope) {
    const info = await detectHostProxy();
    lastHostProxyState = {
      enabled: followHostProxy,
      scope,
      ...info,
    };
    if (!followHostProxy) return lastHostProxyState;
    try {
      await ensureConnected();
      if (info.detected && info.endpoint) {
        await client.setTunnel({
          scope,
          mode: "custom",
          endpoint: info.endpoint,
          bypassList: info.bypassList,
          failClosed: false,
        });
      } else {
        await client.setTunnel({
          scope,
          mode: "direct_only",
          failClosed: false,
        });
      }
    } catch {
      // Kernel might reconnect shortly
    }
    return lastHostProxyState;
  }

  async function ensureConnected() {
    if (connected) return;
    await client.connect();
    connected = true;
  }

  client.on("close", () => {
    connected = false;
  });

  client.on("event", (evt) => {
    const line = `data: ${JSON.stringify(evt)}\n\n`;
    for (const res of sseClients) {
      if (!res.writableEnded) {
        res.write(line);
      }
    }
  });

  let addrPort = port;
  const server = http.createServer(async (req, res) => {
    const url = new URL(req.url || "/", `http://${host}`);

    // 1. Anti-DNS-Rebinding guard: Host header MUST be strictly loopback
    const rawHost = String(req.headers.host || "").trim().toLowerCase();
    if (rawHost) {
      const hostOnly = rawHost.startsWith("[")
        ? rawHost.slice(0, rawHost.indexOf("]") + 1)
        : rawHost.split(":")[0];
      if (hostOnly !== "127.0.0.1" && hostOnly !== "localhost" && hostOnly !== "[::1]") {
        sendJson(res, 403, { error: "Forbidden Host header (DNS rebinding blocked)" });
        return;
      }
    }

    // 2. Block cross-origin browser requests (loopback CSRF protection);
    // require exact scheme + loopback host + this UI server's bound port so
    // an arbitrary localhost:<otherPort> page (e.g. localhost:3000) can NEVER
    // invoke host-privileged /api/rpc mutations.
    const isSameUiLoopbackUrl = (parsedUrl) => {
      if (parsedUrl.protocol !== "http:") return false;
      const hostOk =
        parsedUrl.hostname === "127.0.0.1" ||
        parsedUrl.hostname === "localhost" ||
        parsedUrl.hostname === "[::1]";
      if (!hostOk) return false;
      const urlPort = parsedUrl.port ? Number(parsedUrl.port) : 80;
      return Number.isInteger(addrPort) && addrPort > 0 && urlPort === addrPort;
    };
    const origin = req.headers.origin;
    let isExtensionOrigin = false;
    let extensionOriginId = "";
    if (origin) {
      try {
        const originUrl = new URL(origin);
        const isLoopback = isSameUiLoopbackUrl(originUrl);
        const isExtension = originUrl.protocol === "chrome-extension:";
        const isChromeSettings = origin === "chrome://settings";
        isExtensionOrigin = isExtension;
        if (isExtension) {
          extensionOriginId = String(originUrl.hostname || "").trim().toLowerCase();
        }
        if (!isLoopback && !isExtension && !isChromeSettings) {
          sendJson(res, 403, { error: "Forbidden cross-origin access" });
          return;
        }
        if (isExtension || isChromeSettings) {
          res.setHeader("Access-Control-Allow-Origin", origin);
          res.setHeader("Access-Control-Allow-Methods", "GET, POST, DELETE, OPTIONS");
          res.setHeader("Access-Control-Allow-Headers", "Content-Type");
          if (req.method === "OPTIONS") {
            res.writeHead(204);
            res.end();
            return;
          }
        }
      } catch {
        sendJson(res, 403, { error: "Invalid origin" });
        return;
      }
    } else if (req.headers.referer) {
      // Secondary CSRF defense: reject requests carrying a cross-site or cross-port Referer without Origin
      try {
        const refUrl = new URL(req.headers.referer);
        const refLoopback = isSameUiLoopbackUrl(refUrl);
        const refAllowed =
          refLoopback ||
          refUrl.protocol === "chrome-extension:" ||
          refUrl.origin === "chrome://settings";
        if (!refAllowed) {
          sendJson(res, 403, { error: "Forbidden cross-site Referer" });
          return;
        }
      } catch {
        sendJson(res, 403, { error: "Invalid Referer" });
        return;
      }
    }

    // 3. Restrict privileged host/module-lifecycle/network/settings-mutation endpoints from third-party chrome-extension:// origins
    const isExtensionMutating =
      isExtensionOrigin &&
      (req.method === "POST" || req.method === "DELETE" || req.method === "PUT") &&
      (url.pathname.startsWith("/api/vpn") ||
        url.pathname.startsWith("/api/media-watch") ||
        url.pathname.startsWith("/api/privacy-shield") ||
        url.pathname.startsWith("/api/modules"));
    const isPrivilegedEndpoint =
      url.pathname === "/api/user/open-native" ||
      url.pathname.startsWith("/api/modules/auth") ||
      (url.pathname.startsWith("/api/modules/") &&
        (url.pathname.endsWith("/install") ||
          url.pathname.endsWith("/install-challenge") ||
          url.pathname.endsWith("/uninstall"))) ||
      isExtensionMutating;
    if (isExtensionOrigin && isPrivilegedEndpoint) {
      sendJson(res, 403, {
        ok: false,
        code: "ERR_FORBIDDEN_EXTENSION_ORIGIN",
        error: "Privileged host/module endpoints cannot be called from chrome-extension:// origins",
      });
      return;
    }

    try {
      if (req.method === "POST" && url.pathname === "/api/user/open-native") {
        // Human-only local browser launcher (NEVER exposed via AI UDS/MCP).
        const body = await readJsonBody(req);
        const incognito = Boolean(body.incognito);
        const targetUrl = String(body.url || (incognito ? "about:blank" : "")).trim();
        if (targetUrl.length > 2048 || /[\x00-\x1f\x7f]/.test(targetUrl)) {
          sendJson(res, 400, { ok: false, error: "Invalid control characters or length in URL" });
          return;
        }
        let isSafeHttp = false;
        if (/^https?:\/\//i.test(targetUrl)) {
          try {
            const parsed = new URL(targetUrl);
            isSafeHttp = parsed.protocol === "http:" || parsed.protocol === "https:";
          } catch {
            isSafeHttp = false;
          }
        }
        const isAllowedSpecial = targetUrl === "about:blank" || targetUrl === "chrome://newtab";
        if (!ALLOWED_NATIVE_USER_URLS.has(targetUrl) && !isSafeHttp && !(incognito && (!targetUrl || isAllowedSpecial))) {
          sendJson(res, 400, { ok: false, error: "URL not allowed for native launch" });
          return;
        }
        const bin = resolveGadorBinPath();
        if (!bin) {
          sendJson(res, 500, { ok: false, error: "Gador engine binary not found" });
          return;
        }
        const env = {
          ...process.env,
          AGENT_KERNEL_DISABLE_IPC: "1",
          CHROME_DESKTOP: "gador.desktop",
          CHROME_VERSION_EXTRA: "Gador",
        };
        if (env.TMPDIR && env.TMPDIR.length > 48) env.TMPDIR = "/tmp";
        const engineDir = path.dirname(bin);
        const gadorDataDir = path.join(
          process.env.XDG_CONFIG_HOME || path.join(os.homedir(), ".config"),
          "gador"
        );
        env.LD_LIBRARY_PATH = `${engineDir}${env.LD_LIBRARY_PATH ? `:${env.LD_LIBRARY_PATH}` : ""}`;
        const args = [
          "--disable-agent-ipc",
          `--user-data-dir=${gadorDataDir}`,
          "--class=gador",
          "--no-first-run",
          "--no-default-browser-check",
        ];
        if (incognito) {
          args.push("--incognito");
        }
        if (targetUrl && !(incognito && targetUrl === "about:blank")) {
          // End-of-flags separator prevents Chromium CLI flag injection via URL argument
          args.push("--", targetUrl);
        }
        if (typeof launchNative === "function") {
          await launchNative({ bin, args, env, targetUrl, incognito });
        } else {
          const child = spawn(bin, args, { detached: true, stdio: "ignore", env });
          child.unref();
        }
        sendJson(res, 200, { ok: true, launched: targetUrl || "incognito", incognito });
        return;
      }

      // ---- Standalone Pluggable Module Management Endpoints (VPN & Privacy Shield) ----
      if (req.method === "GET" && url.pathname === "/api/modules") {
        sendJson(res, 200, { ok: true, ...getModulesState() });
        return;
      }

      if (req.method === "GET" && url.pathname === "/api/modules/doctor") {
        sendJson(res, 200, runModulesDoctor());
        return;
      }

      if (req.method === "GET" && url.pathname === "/api/modules/sandbox") {
        sendJson(res, 200, { ok: true, ...getSandboxStatus() });
        return;
      }

      if (req.method === "POST" && url.pathname === "/api/modules/sandbox/stop") {
        const body = await readJsonBody(req);
        const stopped = body.moduleId
          ? stopModuleContainer(String(body.moduleId), "api_stop")
          : stopAllModuleContainers("api_stop_all");
        sendJson(res, 200, { ok: true, ...stopped, sandbox: getSandboxStatus() });
        return;
      }

      if (
        req.method === "POST" &&
        url.pathname.startsWith("/api/modules/") &&
        url.pathname.endsWith("/sandbox-probe")
      ) {
        const modId = decodeURIComponent(
          url.pathname.slice("/api/modules/".length, -"/sandbox-probe".length)
        );
        try {
          const result = await probeModuleInSandbox(modId, { loopbackPort: addrPort });
          sendJson(res, 200, result);
        } catch (err) {
          const code = err.code || "ERR_SANDBOX_EXEC";
          const status = code === "ERR_MODULE_NOT_INSTALLED" ? 409 : code.startsWith("ERR_MODULE_") ? 403 : 500;
          sendJson(res, status, { ok: false, code, error: err.message });
        }
        return;
      }

      if (
        req.method === "POST" &&
        url.pathname.startsWith("/api/modules/") &&
        url.pathname.endsWith("/sandbox-exec")
      ) {
        const modId = decodeURIComponent(
          url.pathname.slice("/api/modules/".length, -"/sandbox-exec".length)
        );
        const body = await readJsonBody(req);
        try {
          const result = await execModuleInSandbox(modId, String(body.method || "getStatus"), body.args || {});
          sendJson(res, 200, result);
        } catch (err) {
          const code = err.code || "ERR_SANDBOX_EXEC";
          const status = code === "ERR_MODULE_NOT_INSTALLED" ? 409 : code.startsWith("ERR_MODULE_") ? 403 : 500;
          sendJson(res, status, { ok: false, code, error: err.message });
        }
        return;
      }

      if (req.method === "GET" && url.pathname === "/api/modules/auth") {
        sendJson(res, 200, {
          ok: true,
          ...getModuleAuthStatus(),
          trustedKeys: Object.values(getTrustedKeyring()).map((k) => ({
            id: k.id,
            label: k.label,
            fingerprint: k.fingerprint,
            source: k.source,
          })),
        });
        return;
      }

      if (req.method === "POST" && url.pathname === "/api/modules/auth/passphrase") {
        const body = await readJsonBody(req);
        try {
          const authStatus =
            body.action === "clear"
              ? clearModuleInstallPassphrase(body.currentPassphrase || body.passphrase || "")
              : setModuleInstallPassphrase(body.passphrase || "");
          sendJson(res, 200, { ok: true, ...authStatus });
        } catch (err) {
          const status =
            err.code === "ERR_INSTALL_VERIFICATION_FAILED"
              ? 403
              : err.code === "ERR_INVALID_PARAMS"
                ? 400
                : 500;
          sendJson(res, status, {
            ok: false,
            code: err.code || "ERR_INTERNAL",
            error: err.message,
          });
        }
        return;
      }

      if (
        req.method === "POST" &&
        url.pathname.startsWith("/api/modules/") &&
        url.pathname.endsWith("/install-challenge")
      ) {
        const modId = decodeURIComponent(
          url.pathname.slice("/api/modules/".length, -"/install-challenge".length)
        );
        try {
          const challenge = requestModuleInstallChallenge(modId);
          sendJson(res, 200, { ok: true, ...challenge });
        } catch (err) {
          const status =
            err.code === "ERR_INVALID_PARAMS"
              ? 400
              : String(err.code || "").startsWith("ERR_MODULE_")
                ? 403
                : 500;
          sendJson(res, status, {
            ok: false,
            code: err.code || "ERR_INTERNAL",
            error: err.message,
            verification: err.verification || undefined,
          });
        }
        return;
      }

      if (
        req.method === "POST" &&
        url.pathname.startsWith("/api/modules/") &&
        url.pathname.endsWith("/install")
      ) {
        const modId = decodeURIComponent(
          url.pathname.slice("/api/modules/".length, -"/install".length)
        );
        const body = await readJsonBody(req);
        try {
          const result = installModule(modId, {
            enable: body.enable !== false,
            challengeId: body.challengeId,
            confirmCode: body.confirmCode,
            confirmDigest: body.confirmDigest,
            passphrase: body.passphrase || "",
            actor: "user_webui",
          });
          sendJson(res, 200, result);
        } catch (err) {
          const code = err.code || "ERR_INTERNAL";
          const status =
            code === "ERR_MODULE_CONFLICT"
              ? 409
              : code === "ERR_INSTALL_VERIFICATION_REQUIRED" ||
                  code === "ERR_INSTALL_VERIFICATION_FAILED" ||
                  code.startsWith("ERR_MODULE_")
                ? 403
                : code === "ERR_INVALID_PARAMS"
                  ? 400
                  : 500;
          sendJson(res, status, {
            ok: false,
            code,
            error: err.message,
            verification: err.verification || undefined,
            conflictState: err.conflictState || undefined,
          });
        }
        return;
      }

      if (
        req.method === "POST" &&
        url.pathname.startsWith("/api/modules/") &&
        url.pathname.endsWith("/uninstall")
      ) {
        const modId = decodeURIComponent(
          url.pathname.slice("/api/modules/".length, -"/uninstall".length)
        );
        const body = await readJsonBody(req);
        try {
          const result = uninstallModule(modId, { purge: Boolean(body.purge) });
          sendJson(res, 200, result);
        } catch (err) {
          sendJson(res, err.code === "ERR_INVALID_PARAMS" ? 400 : 500, {
            ok: false,
            code: err.code || "ERR_INTERNAL",
            error: err.message,
          });
        }
        return;
      }

      if (
        req.method === "POST" &&
        url.pathname.startsWith("/api/modules/") &&
        url.pathname.endsWith("/toggle")
      ) {
        const modId = decodeURIComponent(
          url.pathname.slice("/api/modules/".length, -"/toggle".length)
        );
        const body = await readJsonBody(req);
        try {
          const result = setModuleEnabled(modId, Boolean(body.enabled));
          sendJson(res, 200, result);
        } catch (err) {
          const code = err.code || "ERR_INTERNAL";
          const status =
            code === "ERR_MODULE_CONFLICT"
              ? 409
              : code === "ERR_MODULE_SIGNATURE_INVALID"
                ? 403
                : code === "ERR_INVALID_PARAMS"
                  ? 400
                  : 500;
          sendJson(res, status, {
            ok: false,
            code,
            error: err.message,
            conflictState: err.conflictState || undefined,
          });
        }
        return;
      }

      // ---- Module-Gated User Custom Settings Routes ----
      if (req.method === "GET" && url.pathname === "/api/custom-settings") {
        sendJson(res, 200, listActiveCustomSettingsPanels());
        return;
      }

      if (
        url.pathname.startsWith("/api/modules/") &&
        url.pathname.endsWith("/settings")
      ) {
        const modId = decodeURIComponent(
          url.pathname.slice("/api/modules/".length, -"/settings".length)
        );
        try {
          if (req.method === "GET") {
            sendJson(res, 200, getModuleCustomSettings(modId));
            return;
          }
          if (req.method === "POST") {
            const body = await readJsonBody(req);
            const patch =
              body && typeof body.values === "object" && body.values
                ? body.values
                : body;
            const actor = body?.actor === "ai" ? "ai" : "user";
            const updated = updateModuleCustomSettings(modId, patch, { actor });
            sendJson(res, 200, updated);
            return;
          }
          if (req.method === "DELETE") {
            const reset = resetModuleCustomSettings(modId, { actor: "user" });
            sendJson(res, 200, reset);
            return;
          }
        } catch (err) {
          const code = err.code || "ERR_INTERNAL";
          const status =
            code === "ERR_MODULE_NOT_INSTALLED" || code === "ERR_SETTING_CONFLICT"
              ? 409
              : code === "ERR_MODULE_NO_CUSTOM_SETTINGS"
                ? 404
                : code === "ERR_INVALID_SETTING"
                  ? 400
                  : 500;
          sendJson(res, status, {
            ok: false,
            code,
            error: err.message,
            conflictKeys: err.conflictKeys || undefined,
          });
          return;
        }
      }

      // ---- VPN-Only Open Archive & Mandatory Pre-Modify Backup Endpoints ----
      if (req.method === "GET" && url.pathname === "/api/vpn/host-proxy") {
        const info = await detectHostProxy();
        sendJson(res, 200, {
          ok: true,
          enabled: followHostProxy,
          scope: followHostProxyScope,
          ...info,
        });
        return;
      }

      if (req.method === "POST" && url.pathname === "/api/vpn/follow-host-proxy") {
        const body = await readJsonBody(req);
        const nextEnabled = Boolean(body.enabled);
        const scope = String(body.scope || "browser").trim() || "browser";
        followHostProxy = nextEnabled;
        followHostProxyScope = scope;
        if (hostProxyTimer) {
          clearInterval(hostProxyTimer);
          hostProxyTimer = null;
        }
        if (followHostProxy) {
          const synced = await syncHostProxyNow(scope);
          hostProxyTimer = setInterval(() => {
            if (followHostProxy) syncHostProxyNow(followHostProxyScope).catch(() => {});
          }, 8000);
          hostProxyTimer.unref?.();
          sendJson(res, 200, { ok: true, ...synced });
        } else {
          const info = await detectHostProxy();
          lastHostProxyState = { enabled: false, scope, ...info };
          sendJson(res, 200, { ok: true, ...lastHostProxyState });
        }
        return;
      }

      if (req.method === "GET" && url.pathname === "/api/vpn/store") {
        sendJson(res, 200, {
          ok: true,
          moduleInstalled: isModuleInstalled("vpn"),
          moduleEnabled: isModuleEnabled("vpn"),
          ...getVpnStoreState(),
        });
        return;
      }

      if (req.method === "POST" && url.pathname === "/api/vpn/profiles") {
        const body = await readJsonBody(req);
        const actor = body.actor === "ai" ? "ai" : "user";
        const saved = upsertVpnProfile(body, {
          actor,
          backupReason: body.backupReason || `${actor}_save_vpn_profile`,
        });
        let applied = null;
        if (body.applyNow) {
          await ensureConnected();
          applied = await client.setTunnel({
            scope: saved.profile.scope,
            mode: saved.profile.mode,
            endpoint: saved.profile.endpoint || undefined,
            dohServer: saved.profile.dohServer || undefined,
            bypassList: saved.profile.bypassList,
            failClosed: saved.profile.failClosed,
          });
        }
        sendJson(res, 200, { ok: true, ...saved, applied, store: getVpnStoreState() });
        return;
      }

      if (req.method === "DELETE" && url.pathname.startsWith("/api/vpn/profiles/")) {
        const id = decodeURIComponent(url.pathname.slice("/api/vpn/profiles/".length));
        const resDel = deleteVpnProfile(id, {
          actor: "user",
          backupReason: `user_delete_profile:${id}`,
        });
        sendJson(res, 200, { ok: true, ...resDel, store: getVpnStoreState() });
        return;
      }

      if (req.method === "POST" && url.pathname === "/api/vpn/backups") {
        const body = await readJsonBody(req);
        const backup = createVpnBackup({
          reason: body.reason || "manual_backup",
          actor: body.actor === "ai" ? "ai" : "user",
        });
        sendJson(res, 200, { ok: true, backup, store: getVpnStoreState() });
        return;
      }

      if (
        req.method === "POST" &&
        url.pathname.startsWith("/api/vpn/backups/") &&
        url.pathname.endsWith("/restore")
      ) {
        const backupId = decodeURIComponent(
          url.pathname.slice("/api/vpn/backups/".length, -"/restore".length)
        );
        const restored = restoreVpnBackup(backupId, { actor: "user" });
        sendJson(res, 200, { ok: true, ...restored, store: getVpnStoreState() });
        return;
      }

      if (req.method === "DELETE" && url.pathname === "/api/vpn/backups") {
        const cleared = clearVpnBackups();
        sendJson(res, 200, { ok: true, ...cleared, store: getVpnStoreState() });
        return;
      }

      if (req.method === "DELETE" && url.pathname.startsWith("/api/vpn/backups/")) {
        const backupId = decodeURIComponent(url.pathname.slice("/api/vpn/backups/".length));
        const removed = deleteVpnBackup(backupId);
        sendJson(res, 200, { ok: true, ...removed, store: getVpnStoreState() });
        return;
      }

      if (req.method === "GET" && url.pathname === "/api/skill") {
        const skillPath = path.join(CLIENTS_DIR, "skills", "gador", "SKILL.md");
        const pluginPath = path.join(CLIENTS_DIR, "plugin", "plugin.json");
        const mcpBin = path.join(os.homedir(), ".local", "bin", "gador-mcp");
        const skillContent = fs.existsSync(skillPath) ? fs.readFileSync(skillPath, "utf8") : "";
        const pluginManifest = fs.existsSync(pluginPath)
          ? JSON.parse(fs.readFileSync(pluginPath, "utf8"))
          : null;
        const installedSkillPaths = [
          path.join(os.homedir(), ".agents", "skills", "gador", "SKILL.md"),
          path.join(os.homedir(), ".claude", "skills", "gador", "SKILL.md"),
          path.join(os.homedir(), ".codex", "skills", "gador", "SKILL.md"),
        ].map((p) => ({ path: p, exists: fs.existsSync(p) }));
        sendJson(res, 200, {
          skillPath,
          skillContent,
          installedSkillPaths,
          mcpCommand: mcpBin,
          mcpConfigJson: JSON.stringify(
            { mcpServers: { gador: { command: mcpBin, args: [] } } },
            null,
            2
          ),
          pluginManifest,
          tools: CORE_MCP_TOOLS.map((t) => ({ name: t.name, description: t.description })),
        });
        return;
      }

      if (req.method === "GET" && url.pathname === "/api/state") {
        await ensureConnected();
        const [
          capabilities,
          spacesRes,
          pagesRes,
          networkRes,
          agentsRes,
          navRes,
          allowedDomainsRes,
        ] = await Promise.all([
          client.capabilities(),
          client.listSpaces(),
          client.call("page.list", { fromHost: true }),
          client.getNetworkStatus(),
          client.call("agent.list", { fromHost: true }).catch(() => ({ agents: [], waitingCount: 0 })),
          client.call("page.listPendingNavigations", { fromHost: true }).catch(() => ({ requests: [] })),
          // Global cross-site login/verification allowlist is host-only and may not
          // exist on older kernels: fall back to an empty list instead of failing /api/state.
          client
            .call("navigation.getAllowedDomains", { fromHost: true })
            .catch(() => ({ domains: [] })),
        ]);
        sendJson(res, 200, {
          connected: true,
          socketPath,
          capabilities,
          spaces: spacesRes.spaces || [],
          pages: pagesRes.pages || [],
          routes: networkRes.routes || [],
          agents: agentsRes.agents || [],
          waitingAgentCount: agentsRes.waitingCount || 0,
          pendingNavigations: navRes.requests || [],
          globalAllowedDomains: normalizeDomainList(allowedDomainsRes),
        });
        return;
      }

      if (req.method === "POST" && url.pathname === "/api/rpc") {
        // Hard CSRF/simple-request guard: require explicit application/json
        // Content-Type so text/plain or form-encoded cross-origin requests
        // without CORS preflight are always rejected.
        const rawContentType = String(req.headers["content-type"] || "")
          .trim()
          .toLowerCase();
        const mediaType = rawContentType.split(";")[0].trim();
        if (mediaType !== "application/json") {
          sendJson(res, 415, {
            ok: false,
            code: "ERR_UNSUPPORTED_MEDIA_TYPE",
            error: "Content-Type must be application/json",
          });
          return;
        }
        await ensureConnected();
        const body = await readJsonBody(req);
        if (!body.method || !ALLOWED_RPC_METHODS.has(body.method)) {
          sendJson(res, 400, {
            error: `Method not allowed: ${body.method || ""}`,
            code: "ERR_METHOD_NOT_FOUND",
          });
          return;
        }
        // HARD BOUNDARY: egress policy / writePolicy / allowlist mutation is
        // host-only and must NEVER be reachable from chrome-extension:// origins.
        if (isExtensionOrigin && body.method === "egress.set_policy") {
          sendJson(res, 403, {
            ok: false,
            code: "ERR_FORBIDDEN_EXTENSION_ORIGIN",
            error:
              "egress.set_policy (egressPolicy / writePolicy / allowlist mutation) cannot be called from chrome-extension:// origins",
          });
          return;
        }
        // Third-party chrome-extension:// origins must NEVER invoke Host-level
        // allocation, cross-domain approval, CDP, tunnel mutation, or
        // takeover.release (which would unlock security-enforced USER_ACTIVE).
        // Only an explicitly allowlisted bundled extension ID via
        // GADOR_ALLOWED_EXTENSION_IDS may invoke takeover.release.
        const EXTENSION_ALLOWED_RPCS = new Set([
          "takeover.request",
          "page.attachView",
          "page.detachView",
          "page.focusTab",
          "ui.getAppearance",
        ]);
        const allowedExtIds = new Set(
          String(process.env.GADOR_ALLOWED_EXTENSION_IDS || "")
            .split(",")
            .map((s) => s.trim().toLowerCase())
            .filter(Boolean)
        );
        const extAllowedTakeoverRelease =
          body.method === "takeover.release" &&
          Boolean(extensionOriginId) &&
          allowedExtIds.has(extensionOriginId);
        if (
          isExtensionOrigin &&
          !EXTENSION_ALLOWED_RPCS.has(body.method) &&
          !extAllowedTakeoverRelease
        ) {
          sendJson(res, 403, {
            ok: false,
            code: "ERR_FORBIDDEN_EXTENSION_ORIGIN",
            error: `RPC method ${body.method} cannot be called from chrome-extension:// origins`,
          });
          return;
        }
        // takeover.request is extension-allowed for plain takeovers, but a third-party
        // extension must NEVER piggy-back a host cross-domain navigation approval onto it.
        if (
          isExtensionOrigin &&
          body.method === "takeover.request" &&
          body?.params?.approvePendingNavigation
        ) {
          sendJson(res, 403, {
            ok: false,
            code: "ERR_FORBIDDEN_EXTENSION_ORIGIN",
            error:
              "takeover.request with approvePendingNavigation cannot be called from chrome-extension:// origins",
          });
          return;
        }
        if (body.method === "network.setTunnel" && followHostProxy) {
          // User explicitly switched to a custom/strict/direct tunnel -> disable host-proxy following
          followHostProxy = false;
          if (hostProxyTimer) {
            clearInterval(hostProxyTimer);
            hostProxyTimer = null;
          }
        }
        const rpcParams = { ...(body.params || {}), fromHost: !isExtensionOrigin };
        const result = await client.call(body.method, rpcParams);
        sendJson(res, 200, { ok: true, result });
        return;
      }

      if (req.method === "GET" && url.pathname === "/api/privacy-shield") {
        const moduleInstalled = isModuleInstalled("privacy-shield");
        const moduleEnabled = isModuleEnabled("privacy-shield");
        sendJson(res, 200, {
          ok: true,
          moduleInstalled,
          moduleEnabled,
          ...getPrivacyShieldState(),
        });
        return;
      }

      if (req.method === "POST" && url.pathname === "/api/privacy-shield") {
        if (!isModuleEnabled("privacy-shield")) {
          sendJson(res, 409, {
            ok: false,
            code: "ERR_MODULE_NOT_INSTALLED",
            error:
              'Module "privacy-shield" is not installed or enabled. Install it via "gador-mod install privacy-shield" or Gador Settings.',
          });
          return;
        }
        const body = await readJsonBody(req);
        try {
          const actor = body.actor === "ai" ? "ai" : "user";
          const nextState = updatePrivacyShield(body, { actor });
          sendJson(res, 200, {
            ok: true,
            moduleInstalled: true,
            moduleEnabled: true,
            ...nextState,
          });
        } catch (err) {
          sendJson(res, err.code === "ERR_INVALID_PARAMS" ? 400 : 500, {
            ok: false,
            code: err.code || "ERR_INTERNAL",
            error: err.message,
          });
        }
        return;
      }

      if (req.method === "GET" && url.pathname === "/api/media-watch") {
        const moduleInstalled = isModuleInstalled("media-watch");
        const moduleEnabled = isModuleEnabled("media-watch");
        sendJson(res, 200, {
          ok: true,
          moduleInstalled,
          moduleEnabled,
          ...getMediaWatchState(),
        });
        return;
      }

      if (req.method === "POST" && url.pathname === "/api/media-watch") {
        if (!isModuleEnabled("media-watch")) {
          sendJson(res, 409, {
            ok: false,
            code: "ERR_MODULE_NOT_INSTALLED",
            error:
              'Module "media-watch" is not installed or enabled. Install it via "gador-mod install media-watch" or Gador Settings.',
          });
          return;
        }
        const body = await readJsonBody(req);
        try {
          const actor = body.actor === "ai" ? "ai" : "user";
          const nextState = updateMediaWatch(body, { actor });
          sendJson(res, 200, {
            ok: true,
            moduleInstalled: true,
            moduleEnabled: true,
            ...nextState,
          });
        } catch (err) {
          sendJson(res, err.code === "ERR_INVALID_PARAMS" ? 400 : 500, {
            ok: false,
            code: err.code || "ERR_INTERNAL",
            error: err.message,
          });
        }
        return;
      }

      if (req.method === "GET" && url.pathname === "/api/search-engine") {
        const cfgDir = path.join(process.env.XDG_CONFIG_HOME || path.join(os.homedir(), ".config"), "gador");
        const cfgFile = path.join(cfgDir, "search-engine.json");
        let engine = "google";
        try {
          if (fs.existsSync(cfgFile)) {
            const parsed = JSON.parse(fs.readFileSync(cfgFile, "utf8"));
            if (["google", "bing", "baidu", "duckduckgo"].includes(parsed.engine)) {
              engine = parsed.engine;
            }
          }
        } catch {}
        sendJson(res, 200, {
          ok: true,
          engine,
          engines: [
            { id: "google", name: "Google", url: "https://www.google.com/search?q={query}" },
            { id: "bing", name: "Bing", url: "https://www.bing.com/search?q={query}" },
            { id: "baidu", name: "百度", url: "https://www.baidu.com/s?wd={query}" },
            { id: "duckduckgo", name: "DuckDuckGo", url: "https://duckduckgo.com/?q={query}" },
          ],
        });
        return;
      }

      if (req.method === "POST" && url.pathname === "/api/search-engine") {
        const body = await readJsonBody(req);
        const engine = String(body.engine || "").toLowerCase();
        if (!["google", "bing", "baidu", "duckduckgo"].includes(engine)) {
          sendJson(res, 400, { ok: false, error: "Unsupported search engine" });
          return;
        }
        const cfgDir = path.join(process.env.XDG_CONFIG_HOME || path.join(os.homedir(), ".config"), "gador");
        fs.mkdirSync(cfgDir, { recursive: true, mode: 0o700 });
        fs.writeFileSync(
          path.join(cfgDir, "search-engine.json"),
          JSON.stringify({ engine, updatedAt: new Date().toISOString() }, null, 2) + "\n",
          { mode: 0o600 }
        );
        sendJson(res, 200, { ok: true, engine });
        return;
      }

      if (req.method === "GET" && url.pathname === "/api/events") {
        res.writeHead(200, {
          "Content-Type": "text/event-stream; charset=utf-8",
          "Cache-Control": "no-cache",
          Connection: "keep-alive",
        });
        res.write(`data: ${JSON.stringify({ event: "ui.connected", params: { socketPath } })}\n\n`);
        sseClients.add(res);
        req.on("close", () => sseClients.delete(res));
        try {
          await ensureConnected();
        } catch {
          // Will connect lazily on next /api/state or /api/rpc call
        }
        return;
      }

      // Serve decoupled frontend files from clients/ui/public/
      const relPath = url.pathname === "/" ? "index.html" : url.pathname.replace(/^\/+/, "");
      const filePath = path.resolve(PUBLIC_DIR, relPath);
      if (
        !filePath.startsWith(PUBLIC_DIR + path.sep) ||
        !fs.existsSync(filePath) ||
        fs.statSync(filePath).isDirectory()
      ) {
        res.writeHead(404, {
          "Content-Type": "text/plain; charset=utf-8",
          "X-Content-Type-Options": "nosniff",
          "X-Frame-Options": "DENY",
        });
        res.end("Not Found");
        return;
      }

      const ext = path.extname(filePath);
      res.writeHead(200, {
        "Content-Type": MIME_TYPES[ext] || "application/octet-stream",
        "Cache-Control": "no-store",
        "X-Content-Type-Options": "nosniff",
        "X-Frame-Options": "DENY",
        "Referrer-Policy": "no-referrer",
      });
      fs.createReadStream(filePath).pipe(res);
    } catch (err) {
      const status = Number.isInteger(err?.status) ? err.status : 500;
      sendJson(res, status, {
        ok: false,
        code: err.code || "ERR_INTERNAL",
        error: err.message || "Internal error",
      });
    }
  });

  await new Promise((resolve, reject) => {
    server.once("error", reject);
    server.listen(port, host, resolve);
  });

  const addr = server.address();
  addrPort = addr.port;
  const actualUrl = `http://${host}:${addr.port}`;

  return {
    url: actualUrl,
    port: addr.port,
    async close() {
      stopAllModuleContainers("ui_server_close");
      for (const res of sseClients) res.end();
      sseClients.clear();
      await client.close();
      await new Promise((resolve) => server.close(resolve));
    },
  };
}

// A launcher-owned bridge follows the actual singleton, not the short-lived
// process that may have only forwarded a new window request. Never auto-boot
// another kernel when the user chooses Exit.
function followKernel(socketPath, stop) {
  const deadline = Date.now() + 30000;
  function connect() {
    let attached = false;
    const socket = net.createConnection(socketPath);
    socket.once("connect", () => {
      attached = true;
      socket.resume();
    });
    socket.on("error", () => socket.destroy());
    socket.once("close", () => {
      if (attached || Date.now() >= deadline) void stop();
      else setTimeout(connect, 150);
    });
  }
  connect();
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  const ui = await startGadorUiServer();
  process.stdout.write(`[gador-ui] Control Console running at ${ui.url}\n`);
  process.stdout.write(`[gador-ui] Connected socket: ${resolveGadorSocketPath()}\n`);
  let stopping = false;
  const stop = async () => {
    if (stopping) return;
    stopping = true;
    await ui.close();
    process.exit(0);
  };
  process.on("SIGINT", stop);
  process.on("SIGTERM", stop);
  if (process.env.GADOR_UI_FOLLOW_KERNEL === "1") followKernel(resolveGadorSocketPath(), stop);
}
