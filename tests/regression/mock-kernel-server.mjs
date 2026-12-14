import fs from "node:fs";
import net from "node:net";
import path from "node:path";
import { encodeFrame, FrameDecoder } from "../../clients/protocol/framing.mjs";

const MUTATING_METHODS_BLOCKED_IN_USER_ACTIVE = new Set([
  "page.open",
  "page.close",
  "cdp.send",
]);

const EGRESS_POLICIES = ["audit", "enforce_exfil", "enforce_strict"];
const WRITE_POLICIES = ["read_only", "confirm", "full"];

const WRITE_OR_EXEC_CDP_METHODS = new Set([
  "DOM.focus",
  "DOM.removeNode",
  "DOM.removeAttribute",
  "Runtime.evaluate",
  "Runtime.callFunctionOn",
  "Runtime.compileScript",
  "Runtime.runScript",
]);

// Mirrors kernel/core/security_guard.cc CheckAccountSensitiveInteraction().
const ACCOUNT_SENSITIVE_LABELS = [
  "退出登录",
  "退出账号",
  "注销",
  "删除账号",
  "删除账户",
  "删除仓库",
  "永久删除",
  "改绑",
  "解绑",
  "清空",
  "提交订单",
  "确认下单",
  "立即支付",
  "确认支付",
  "确认付款",
  "sign out",
  "log out",
  "logout",
  "signout",
  "delete account",
  "delete repository",
  "delete repo",
  "delete this repository",
  "close account",
  "deactivate account",
  "unbind",
  "unlink",
  "clear all",
  "wipe",
  "place order",
  "submit order",
  "confirm order",
  "pay now",
  "destroy",
];

const ACCOUNT_SENSITIVE_TARGET_RE =
  /\/(checkout|payment|payments|billing|wallet|credit-card|password|passwords|change-password|reset-password|delete-account|close-account|deactivate|signout|sign-out|logout|log-out)(\/|$|\?)|checkout\.stripe\.com|pay\.google\.com|checkout\.paypal\.com/i;

const EGRESS_EVENT_RING_LIMIT = 500;

function normalizeLabel(raw) {
  return String(raw || "")
    .replace(/\s+/g, " ")
    .trim()
    .toLowerCase();
}

function dedupeStrings(list) {
  const seen = new Set();
  const out = [];
  for (const item of list) {
    const value = String(item || "").trim();
    if (!value || seen.has(value)) continue;
    seen.add(value);
    out.push(value);
  }
  return out;
}

function registrableDomainOf(host) {
  const parts = String(host || "")
    .toLowerCase()
    .split(".")
    .filter(Boolean);
  if (parts.length <= 2) return parts.join(".");
  return parts.slice(-2).join(".");
}

function hostOfUrl(url) {
  try {
    return new URL(String(url)).hostname.toLowerCase();
  } catch {
    return "";
  }
}

const SUPPORTED_AUTH_MODES = ["shared", "private", "scoped", "identity"];
const IDENTITY_NAME_RE = /^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/;
const RESERVED_IDENTITY_NAMES = new Set([
  "default",
  "system profile",
  "guest profile",
  "identities",
]);
const DOMAIN_LABEL_RE = /^[a-z0-9_-]{1,63}$/;
const SESSION_COOKIE_NAME_RE =
  /(session|sess|sid|token|auth|login|logged_in|user_session)/i;

function normalizeDomain(value) {
  let s = String(value ?? "").trim().toLowerCase();
  if (!s) return "";
  const schemeIdx = s.indexOf("://");
  if (schemeIdx >= 0) s = s.slice(schemeIdx + 3);
  else if (s.startsWith("//")) s = s.slice(2);
  s = s.split(/[/?#]/)[0];
  const atIdx = s.lastIndexOf("@");
  if (atIdx >= 0) s = s.slice(atIdx + 1);
  const colonIdx = s.indexOf(":");
  if (colonIdx >= 0) s = s.slice(0, colonIdx);
  s = s.replace(/^\.+|\.+$/g, "");
  if (!s || s.length > 253) return "";
  const labels = s.split(".");
  if (labels.some((l) => !DOMAIN_LABEL_RE.test(l))) return "";
  return s;
}

function toStringArray(value) {
  if (!Array.isArray(value)) return [];
  return value.map((v) => String(v ?? "").trim()).filter((v) => v.length > 0);
}

/**
 * Browser-ish cookie scoping: a cookie declared for `cookieDomain` is sent to
 * `targetDomain` when the domains are equal or the target is a subdomain.
 * Domain-less (legacy string) mock entries apply to every domain.
 */
function cookieAppliesTo(cookieDomain, targetDomain) {
  if (!cookieDomain) return true;
  return (
    targetDomain === cookieDomain || targetDomain.endsWith(`.${cookieDomain}`)
  );
}

/**
 * Normalizes a mock cookie jar entry without ever exposing its value.
 * Legacy entries are plain strings; domain-aware entries are objects:
 * { value, domain?, httpOnly?, secure?, expiresAt? }.
 */
function cookieEntryMeta(name, entry) {
  if (entry && typeof entry === "object") {
    return {
      name,
      domain: normalizeDomain(entry.domain),
      httpOnly: entry.httpOnly === true,
      secure: entry.secure === true,
      expiresAt:
        typeof entry.expiresAt === "number" ? entry.expiresAt : undefined,
    };
  }
  return {
    name,
    domain: "",
    httpOnly: false,
    secure: false,
    expiresAt: undefined,
  };
}

function cookieEntryValue(entry) {
  if (entry && typeof entry === "object") return String(entry.value ?? "");
  return entry;
}

function pickAuthHint(hints, domain) {
  let best = null;
  for (const raw of Array.isArray(hints) ? hints : []) {
    if (!raw || typeof raw !== "object" || Array.isArray(raw)) continue;
    const ruleDomain = normalizeDomain(raw.domain);
    if (!ruleDomain) continue;
    if (domain !== ruleDomain && !domain.endsWith(`.${ruleDomain}`)) continue;
    if (!best || ruleDomain.length > best.domain.length) {
      best = {
        domain: ruleDomain,
        cookieNames: toStringArray(raw.cookieNames),
        cookiePrefixes: toStringArray(raw.cookiePrefixes),
        loggedOutCookieNames: toStringArray(raw.loggedOutCookieNames),
        requireHttpOnly: raw.requireHttpOnly === true,
        requireSecure: raw.requireSecure === true,
      };
    }
  }
  return best;
}

function hintNameMatches(name, rule) {
  if (rule.cookieNames.includes(name)) return true;
  return rule.cookiePrefixes.some((prefix) => prefix && name.startsWith(prefix));
}

/**
 * Clean-room in-process UDS Mock Kernel implementing clients/protocol/schema.json.
 * Used to validate protocol framing, P0 state machines, dialog persistence,
 * dual-mode auth isolation, and Fail-Closed VPN semantics before/alongside
 * real Chromium builds.
 */
export class MockAgentKernelServer {
  #server = null;
  #clients = new Set();
  #nextSpaceSeq = 1;
  #nextPageSeq = 1;

  // Simulated browser state
  personalCookieJar = new Map();
  spaces = new Map();
  pages = new Map();
  routes = new Map();
  globalAllowedDomains = [];
  // Every outbound request (for egress summaries) and the cross-site /
  // high-risk / blocked ring buffer (for egress events).
  egressRequests = [];
  egressEvents = [];
  identities = new Map();
  // Tests may flip this to simulate headless Ozone (view mount unavailable).
  viewMountAvailable = true;

  constructor({ socketPath }) {
    this.socketPath = socketPath;
    this.routes.set("browser", {
      scope: "browser",
      mode: "direct_only",
      endpoint: null,
      dohServer: null,
      bypassList: ["localhost", "127.0.0.1"],
      webrtcPolicy: "disable_non_proxied_udp",
      osProxyDisabled: true,
      failClosed: false,
      tunnelHealthy: true,
    });
  }

  async start() {
    fs.mkdirSync(path.dirname(this.socketPath), { recursive: true, mode: 0o700 });
    try {
      fs.unlinkSync(this.socketPath);
    } catch {
      // ignore if missing
    }

    this.#server = net.createServer((sock) => this.#onConnection(sock));
    await new Promise((resolve, reject) => {
      this.#server.once("error", reject);
      this.#server.listen(this.socketPath, resolve);
    });
    fs.chmodSync(this.socketPath, 0o600);
  }

  async stop() {
    for (const sock of this.#clients) {
      sock.destroy();
    }
    this.#clients.clear();
    if (this.#server) {
      await new Promise((resolve) => this.#server.close(resolve));
      this.#server = null;
    }
    try {
      fs.unlinkSync(this.socketPath);
    } catch {
      // ignore
    }
  }

  broadcast(event, params) {
    const frame = encodeFrame({ event, params });
    for (const sock of this.#clients) {
      if (!sock.destroyed) sock.write(frame);
    }
  }

  // Test helper hooks to simulate browser-side events
  /**
   * Seeds a domain-tagged personal (main profile) cookie.
   * Value is only readable through cdp Network.getCookies, never through
   * space.authStatus / space.list authSummary.
   */
  seedPersonalCookie(domain, name, value, opts = {}) {
    this.personalCookieJar.set(name, {
      value,
      domain,
      httpOnly: opts.httpOnly === true,
      secure: opts.secure === true,
      expiresAt: typeof opts.expiresAt === "number" ? opts.expiresAt : undefined,
    });
  }

  simulateWindowOpen(sourcePageId, targetUrl) {
    const source = this.pages.get(sourcePageId);
    if (!source) throw new Error(`Unknown sourcePageId ${sourcePageId}`);
    const pageId = `pg_${this.#nextPageSeq++}`;
    const page = {
      pageId,
      spaceId: source.spaceId,
      url: targetUrl,
      viewport: { ...source.viewport },
      viewAttached: false,
      viewMounted: false,
      mountCount: 0,
      openDialog: null,
      openerPageId: sourcePageId,
      inPersonalTabStrip: false,
      egressPolicyOverride: null,
      allowedDomains: [],
    };
    this.pages.set(pageId, page);
    this.broadcast("page.created", {
      pageId,
      spaceId: page.spaceId,
      url: page.url,
      openerPageId: sourcePageId,
      capturedFromPopup: true,
    });
    return page;
  }

  simulateDialogOpen(pageId, { type, message, defaultPrompt = "" }) {
    const page = this.pages.get(pageId);
    if (!page) throw new Error(`Unknown pageId ${pageId}`);
    page.openDialog = { type, message, defaultPrompt, url: page.url };
    this.broadcast("dialog.opened", { pageId, ...page.openDialog });
  }

  simulateTunnelHealth(scope, healthy) {
    const route = this.routes.get(scope);
    if (!route) throw new Error(`Unknown route scope ${scope}`);
    route.tunnelHealthy = healthy;
    this.broadcast("network.tunnelStateChanged", {
      scope,
      tunnelHealthy: healthy,
      blockedByFailClosed: route.mode === "strict_tunnel" && route.failClosed && !healthy,
    });
  }

  // Test helper: simulate one outbound request from a page.
  simulateEgressRequest(pageId, {
    url,
    method = "GET",
    kind = "fetch_xhr",
    crossSite = undefined,
    highRisk = false,
    action = "allow",
    reason = "",
  } = {}) {
    const page = this.pages.get(pageId);
    if (!page) throw new Error(`Unknown pageId ${pageId}`);
    return this.#recordEgressRequest(page, {
      url: url || page.url,
      method,
      kind,
      crossSite,
      highRisk,
      action,
      reason,
    });
  }

  #recordEgressRequest(page, { url, method, kind, crossSite, highRisk, action, reason }) {
    const space = this.spaces.get(page.spaceId);
    const targetUrl = String(url || page.url || "");
    const host = hostOfUrl(targetUrl);
    const pageHost = hostOfUrl(page.url);
    const isCrossSite =
      typeof crossSite === "boolean"
        ? crossSite
        : Boolean(host && pageHost && registrableDomainOf(host) !== registrableDomainOf(pageHost));
    const policy = this.#effectivePolicy(page.spaceId, page.pageId);
    const record = {
      timestampMs: Date.now(),
      spaceId: page.spaceId,
      pageId: page.pageId,
      url: targetUrl,
      host,
      registrableDomain: registrableDomainOf(host),
      method: String(method || "GET").toUpperCase(),
      kind: String(kind || "fetch_xhr"),
      crossSite: isCrossSite,
      highRisk: Boolean(highRisk),
      action: String(action || "allow"),
      egressPolicy: policy.egressPolicy,
      writePolicy: policy.writePolicy,
      reason: String(reason || ""),
    };
    this.egressRequests.push(record);
    if (record.crossSite || record.highRisk || record.action !== "allow") {
      this.egressEvents.push(record);
      if (this.egressEvents.length > EGRESS_EVENT_RING_LIMIT) {
        this.egressEvents.splice(0, this.egressEvents.length - EGRESS_EVENT_RING_LIMIT);
      }
    }
    return record;
  }

  #effectivePolicy(spaceId, pageId = null) {
    const space = this.spaces.get(spaceId);
    if (!space) this.#fail("ERR_SPACE_NOT_FOUND", "Space not found");
    let page = null;
    if (pageId) {
      page = this.pages.get(pageId);
      if (!page) this.#fail("ERR_PAGE_NOT_FOUND", "Page not found");
    }
    const spaceAllowedDomains = [...space.egressAllowedDomains];
    const pageAllowedDomains = page ? [...page.allowedDomains] : [];
    const globalAllowedDomains = [...this.globalAllowedDomains];
    const out = {
      spaceId: space.spaceId,
      spaceEgressPolicy: space.egressPolicy,
      pageEgressPolicyOverride: page ? page.egressPolicyOverride : null,
      egressPolicy: (page && page.egressPolicyOverride) || space.egressPolicy,
      writePolicy: space.writePolicy,
      spaceAllowedDomains,
      pageAllowedDomains,
      globalAllowedDomains,
      allowedDomains: dedupeStrings([
        ...spaceAllowedDomains,
        ...pageAllowedDomains,
        ...globalAllowedDomains,
      ]),
    };
    if (pageId) out.pageId = pageId;
    return out;
  }

  #buildEgressSummaries(spaceId, pageId) {
    const byPage = new Map();
    for (const ev of this.egressRequests) {
      if (spaceId && ev.spaceId !== spaceId) continue;
      if (pageId && ev.pageId !== pageId) continue;
      let summary = byPage.get(ev.pageId);
      if (!summary) {
        summary = {
          spaceId: ev.spaceId,
          pageId: ev.pageId,
          totalRequests: 0,
          crossSiteRequests: 0,
          blockedRequests: 0,
          evictedHosts: 0,
          hosts: new Map(),
        };
        byPage.set(ev.pageId, summary);
      }
      summary.totalRequests += 1;
      if (ev.crossSite) summary.crossSiteRequests += 1;
      if (ev.action !== "allow") summary.blockedRequests += 1;
      let host = summary.hosts.get(ev.host);
      if (!host) {
        host = {
          host: ev.host,
          registrableDomain: ev.registrableDomain,
          crossSite: false,
          totalRequests: 0,
          blockedRequests: 0,
          firstSeenMs: ev.timestampMs,
          lastSeenMs: ev.timestampMs,
          methods: new Set(),
          kinds: new Set(),
        };
        summary.hosts.set(ev.host, host);
      }
      host.crossSite = host.crossSite || ev.crossSite;
      host.totalRequests += 1;
      if (ev.action !== "allow") host.blockedRequests += 1;
      host.firstSeenMs = Math.min(host.firstSeenMs, ev.timestampMs);
      host.lastSeenMs = Math.max(host.lastSeenMs, ev.timestampMs);
      host.methods.add(ev.method);
      host.kinds.add(ev.kind);
    }
    return [...byPage.values()].map((summary) => ({
      spaceId: summary.spaceId,
      pageId: summary.pageId,
      totalRequests: summary.totalRequests,
      crossSiteRequests: summary.crossSiteRequests,
      blockedRequests: summary.blockedRequests,
      evictedHosts: summary.evictedHosts,
      hosts: [...summary.hosts.values()].map((host) => ({
        host: host.host,
        registrableDomain: host.registrableDomain,
        crossSite: host.crossSite,
        totalRequests: host.totalRequests,
        blockedRequests: host.blockedRequests,
        firstSeenMs: host.firstSeenMs,
        lastSeenMs: host.lastSeenMs,
        methods: [...host.methods],
        kinds: [...host.kinds],
      })),
    }));
  }

  #onConnection(sock) {
    this.#clients.add(sock);
    const decoder = new FrameDecoder();

    // Replay any still-open dialogs to newly connected sessions (cross-invocation survival)
    for (const page of this.pages.values()) {
      if (page.openDialog) {
        sock.write(
          encodeFrame({
            event: "dialog.opened",
            params: { pageId: page.pageId, ...page.openDialog, replayed: true },
          })
        );
      }
    }

    sock.on("data", (chunk) => {
      let messages;
      try {
        messages = decoder.push(chunk);
      } catch (err) {
        sock.write(
          encodeFrame({
            id: 0,
            error: { code: "ERR_INVALID_PARAMS", message: err.message },
          })
        );
        sock.destroy();
        return;
      }

      for (const req of messages) {
        try {
          const result = this.#dispatch(req.method, req.params || {});
          sock.write(encodeFrame({ id: req.id, result }));
        } catch (err) {
          sock.write(
            encodeFrame({
              id: req.id,
              error: {
                code: err.code || "ERR_INTERNAL",
                message: err.message || "Internal error",
              },
            })
          );
        }
      }
    });

    sock.on("close", () => this.#clients.delete(sock));
    sock.on("error", () => this.#clients.delete(sock));
  }

  #fail(code, message) {
    const err = new Error(message);
    err.code = code;
    throw err;
  }

  #checkNetworkAllowed(spaceId) {
    const route =
      this.routes.get(`space:${spaceId}`) || this.routes.get("browser");
    if (
      route &&
      route.mode === "strict_tunnel" &&
      route.failClosed &&
      !route.tunnelHealthy
    ) {
      this.#fail(
        "ERR_TUNNEL_DISCONNECTED_FAIL_CLOSED",
        `Network blocked by Fail-Closed Kill-Switch on scope ${route.scope}`
      );
    }
  }

  #assertSpaceWritable(space, method) {
    if (
      space.controlState === "USER_ACTIVE" &&
      MUTATING_METHODS_BLOCKED_IN_USER_ACTIVE.has(method)
    ) {
      this.#fail(
        "ERR_HUMAN_IN_CONTROL",
        `Space ${space.spaceId} is currently under USER_ACTIVE control`
      );
    }
  }

  #assertUrlAllowed(rawUrl) {
    const normUrl = String(rawUrl || "about:blank")
      .trim()
      .toLowerCase()
      .replace(/^(view-source:)+/, "");
    if (
      /^(chrome|chrome-untrusted|chrome-extension|chrome-search|devtools|file|filesystem|javascript):|^blob:(chrome|file):/.test(
        normUrl
      )
    ) {
      this.#fail(
        "ERR_DOMAIN_DENIED",
        "Access to browser internals, password/payment storage, and local files is strictly forbidden for AI Agents"
      );
    }
  }

  #jarForSpace(space) {
    return space.authMode === "shared"
      ? this.personalCookieJar
      : space.ephemeralCookies;
  }

  #cookiesForDomain(jar, domain) {
    const out = [];
    for (const [name, entry] of jar) {
      const meta = cookieEntryMeta(name, entry);
      if (!cookieAppliesTo(meta.domain, domain)) continue;
      out.push(meta);
    }
    return out;
  }

  /**
   * One-way read-only projection: copies main-profile cookies that apply to
   * the inherited domains into the scoped space's isolated jar.
   * Legacy domain-less entries carry no domain metadata and are never
   * projected (cannot prove they belong to an inherited domain).
   */
  #projectPersonalCookies(inheritDomains) {
    const projected = new Map();
    for (const [name, entry] of this.personalCookieJar) {
      const meta = cookieEntryMeta(name, entry);
      if (!meta.domain) continue;
      const applies = inheritDomains.some((domain) =>
        cookieAppliesTo(meta.domain, domain)
      );
      if (!applies) continue;
      projected.set(
        name,
        entry && typeof entry === "object" ? { ...entry } : entry
      );
    }
    return projected;
  }

  /**
   * Evaluates login status for one domain. NEVER returns cookie values or
   * tokens: only { domain, status, expiresAt?, source }.
   */
  #evaluateDomainAuth(jar, domain, hints) {
    const cookies = this.#cookiesForDomain(jar, domain);
    const now = Date.now();
    const rule = pickAuthHint(hints, domain);

    if (rule) {
      const named = cookies.filter((cookie) => hintNameMatches(cookie.name, rule));
      const attrOk = named.filter(
        (cookie) =>
          (!rule.requireHttpOnly || cookie.httpOnly) &&
          (!rule.requireSecure || cookie.secure)
      );
      const live = attrOk.filter(
        (cookie) => cookie.expiresAt === undefined || cookie.expiresAt > now
      );
      const expired = attrOk.filter(
        (cookie) => cookie.expiresAt !== undefined && cookie.expiresAt <= now
      );
      const loggedOutMarker = cookies.some((cookie) =>
        rule.loggedOutCookieNames.includes(cookie.name)
      );

      if (live.length > 0) {
        const expiries = live
          .map((cookie) => cookie.expiresAt)
          .filter((value) => typeof value === "number");
        const result = { domain, status: "logged_in", source: "site_rule" };
        if (expiries.length > 0) result.expiresAt = Math.min(...expiries);
        return result;
      }
      if (expired.length > 0 || loggedOutMarker) {
        return { domain, status: "logged_out", source: "site_rule" };
      }
      if (named.length > 0) {
        // Name matched but required attributes (HttpOnly/Secure) are unknown.
        return { domain, status: "unknown", source: "site_rule" };
      }
      if (rule.cookieNames.length > 0 || rule.cookiePrefixes.length > 0) {
        // Rule declares the session cookies and none of them is present.
        return { domain, status: "logged_out", source: "site_rule" };
      }
      return { domain, status: "unknown", source: "site_rule" };
    }

    // Heuristic fallback: session-looking cookie names only.
    const sessionLike = cookies.filter((cookie) =>
      SESSION_COOKIE_NAME_RE.test(cookie.name)
    );
    const liveSession = sessionLike.filter(
      (cookie) => cookie.expiresAt === undefined || cookie.expiresAt > now
    );
    if (liveSession.length > 0) {
      const expiries = liveSession
        .map((cookie) => cookie.expiresAt)
        .filter((value) => typeof value === "number");
      const result = { domain, status: "logged_in", source: "heuristic" };
      if (expiries.length > 0) result.expiresAt = Math.min(...expiries);
      return result;
    }
    if (sessionLike.length > 0) {
      return { domain, status: "logged_out", source: "heuristic" };
    }
    return { domain, status: "unknown", source: "heuristic" };
  }

  #authStatusForSpace(space, domains, hints) {
    const jar = this.#jarForSpace(space);
    return domains.map((domain) => this.#evaluateDomainAuth(jar, domain, hints));
  }

  #normalizeDomains(params) {
    const raw = params.domains;
    if (!Array.isArray(raw)) {
      this.#fail("ERR_INVALID_PARAMS", "domains must be a non-empty array");
    }
    const domains = [];
    for (const item of raw) {
      const domain = normalizeDomain(item);
      if (domain && !domains.includes(domain)) domains.push(domain);
    }
    if (domains.length === 0) {
      this.#fail("ERR_INVALID_PARAMS", "domains must be a non-empty array");
    }
    return domains;
  }

  #dispatch(method, params) {
    switch (method) {
      case "agent.capabilities":
        return {
          protocolVersion: "0.1.0",
          chromiumVersion: "158.0.8127.36-mock",
          runtimeMode: "daemon",
          windowShownByDefault: false,
          viewMountAvailable: this.viewMountAvailable,
          features: [
            "dual-mode-auth",
            "detached-agent-space",
            "hot-view-mount",
            "non-blocking-dialogs",
            "independent-vpn-tunnel",
            "webmcp-ready",
            "windowless-daemon",
            "egress-domain-audit-guard",
            "space-write-policy",
            "account-sensitive-guard",
            "builtin-readonly-snapshot",
            "named-identity-profile",
            "scoped-cookie-projection",
            "cookie-auth-status",
            "request-login-handoff",
          ],
          // Legacy wire field kept at shared/private for backward-compatible
          // clients and existing regression assertions; the full set is
          // advertised through supportedAuthModes.
          authModes: ["shared", "private"],
          egressPolicies: [...EGRESS_POLICIES],
          writePolicies: [...WRITE_POLICIES],
          supportedAuthModes: [...SUPPORTED_AUTH_MODES],
          networkPolicies: ["strict_tunnel", "direct_only", "custom"],
        };

      case "space.create": {
        const rawIdentity =
          params.identity === undefined || params.identity === null
            ? ""
            : String(params.identity).trim();
        if (params.identity !== undefined && params.identity !== null && !rawIdentity) {
          this.#fail("ERR_INVALID_PARAMS", "identity must be a non-empty string");
        }
        if (
          rawIdentity &&
          (!IDENTITY_NAME_RE.test(rawIdentity) ||
            rawIdentity.includes("..") ||
            RESERVED_IDENTITY_NAMES.has(rawIdentity.toLowerCase()))
        ) {
          this.#fail(
            "ERR_INVALID_PARAMS",
            "identity must match [A-Za-z0-9][A-Za-z0-9._-]{0,63} without '..' or reserved names"
          );
        }

        const hasAuthMode =
          params.authMode !== undefined &&
          params.authMode !== null &&
          String(params.authMode).trim() !== "";
        const authMode = hasAuthMode
          ? String(params.authMode).trim()
          : rawIdentity
            ? "identity"
            : "";
        if (!authMode) {
          this.#fail(
            "ERR_INVALID_PARAMS",
            "authMode must be shared, private, scoped or identity (or provide identity)"
          );
        }
        if (!SUPPORTED_AUTH_MODES.includes(authMode)) {
          this.#fail(
            "ERR_INVALID_PARAMS",
            "authMode must be shared, private, scoped or identity"
          );
        }
        if (rawIdentity && authMode !== "identity") {
          this.#fail(
            "ERR_INVALID_PARAMS",
            "identity requires authMode=identity (or omit authMode)"
          );
        }
        if (authMode === "identity" && !rawIdentity) {
          this.#fail(
            "ERR_INVALID_PARAMS",
            "authMode=identity requires a named identity"
          );
        }
        // Scoped Cookie Projection is strictly one-way read-only.
        if (params.writeBack === true) {
          this.#fail(
            "ERR_INVALID_PARAMS",
            "writeBack must stay false: scoped cookie projection is one-way read-only to prevent main-profile lock/logout contamination"
          );
        }

        const rawInherit = toStringArray(params.inheritDomains);
        const inheritDomains = [];
        for (const rawDom of rawInherit) {
          const norm = normalizeDomain(rawDom);
          if (!norm) {
            this.#fail(
              "ERR_INVALID_PARAMS",
              "inheritDomains contains an invalid domain"
            );
          }
          if (!inheritDomains.includes(norm)) inheritDomains.push(norm);
        }
        if (authMode === "scoped" && inheritDomains.length === 0) {
          this.#fail(
            "ERR_INVALID_PARAMS",
            "authMode=scoped requires a non-empty inheritDomains array"
          );
        }

        const spaceId = `sp_${this.#nextSpaceSeq++}`;
        let cookies;
        if (authMode === "shared") {
          // Shared spaces read the main profile jar through #jarForSpace;
          // keep the legacy isolated (unused) per-space map shape.
          cookies = new Map();
        } else if (authMode === "identity") {
          // Named persistent profile: jar is reused across spaces of the
          // same identity name.
          if (!this.identities.has(rawIdentity)) {
            this.identities.set(rawIdentity, new Map());
          }
          cookies = this.identities.get(rawIdentity);
        } else if (authMode === "scoped") {
          cookies = this.#projectPersonalCookies(inheritDomains);
        } else {
          cookies = new Map();
        }

        const space = {
          spaceId,
          name: params.name || spaceId,
          authMode,
          controlState: "AGENT_RUNNING",
          viewport: params.viewport || { width: 1280, height: 800 },
          ephemeralCookies: cookies,
          egressPolicy: "enforce_exfil",
          writePolicy: "full",
          egressAllowedDomains: [],
          identity: rawIdentity || null,
          inheritDomains,
          writeBack: false,
          pendingLogin: null,
        };
        this.spaces.set(spaceId, space);
        return {
          spaceId: space.spaceId,
          name: space.name,
          authMode: space.authMode,
          controlState: space.controlState,
          egressPolicy: space.egressPolicy,
          writePolicy: space.writePolicy,
          identity: space.identity,
          inheritDomains: space.inheritDomains,
          writeBack: space.writeBack,
        };
      }

      case "space.list": {
        const rawDomains = Array.isArray(params.domains) ? params.domains : null;
        const domains = rawDomains
          ? rawDomains.map((d) => normalizeDomain(d)).filter(Boolean)
          : [];
        return {
          spaces: [...this.spaces.values()].map((s) => ({
            spaceId: s.spaceId,
            name: s.name,
            authMode: s.authMode,
            controlState: s.controlState,
            egressPolicy: s.egressPolicy,
            writePolicy: s.writePolicy,
            identity: s.identity,
            inheritDomains: s.inheritDomains,
            writeBack: s.writeBack,
            ...(domains.length > 0
              ? {
                  authSummary: Object.fromEntries(
                    this.#authStatusForSpace(s, domains, params.authHints).map(
                      (entry) => [entry.domain, entry.status]
                    )
                  ),
                }
              : {}),
          })),
        };
      }

      case "space.authStatus": {
        const space = this.spaces.get(params.spaceId);
        if (!space) this.#fail("ERR_SPACE_NOT_FOUND", "Space not found");
        const domains = this.#normalizeDomains(params);
        return {
          spaceId: space.spaceId,
          domains: this.#authStatusForSpace(space, domains, params.authHints),
        };
      }

      case "space.requestLogin": {
        const space = this.spaces.get(params.spaceId);
        if (!space) this.#fail("ERR_SPACE_NOT_FOUND", "Space not found");
        const domain = normalizeDomain(params.domain);
        if (!domain) {
          this.#fail("ERR_INVALID_PARAMS", "domain is required");
        }
        // Fail honestly (no state mutation, no hanging) when the environment
        // cannot hot-mount a real top-level window.
        if (!this.viewMountAvailable) {
          this.#fail(
            "ERR_VIEW_MOUNT_UNAVAILABLE",
            "Login handoff requires a real top-level view mount (headless Ozone cannot show a login window)"
          );
        }
        this.#checkNetworkAllowed(space.spaceId);
        const loginUrl =
          typeof params.loginUrl === "string" && params.loginUrl.trim()
            ? params.loginUrl.trim()
            : `https://${domain}/`;
        this.#assertUrlAllowed(loginUrl);

        const pageId = `pg_${this.#nextPageSeq++}`;
        const page = {
          pageId,
          spaceId: space.spaceId,
          url: loginUrl,
          viewport: { ...space.viewport },
          viewAttached: true,
          viewMounted: true,
          mountCount: 1,
          openDialog: null,
          inPersonalTabStrip: false,
          loginHandoff: true,
        };
        this.pages.set(pageId, page);
        this.broadcast("page.created", {
          pageId,
          spaceId: space.spaceId,
          url: page.url,
          capturedFromPopup: false,
        });
        space.controlState = "USER_ACTIVE";
        space.pendingLogin = {
          pageId,
          domain,
          loginUrl,
          requestedAt: Date.now(),
        };
        this.broadcast("takeover.changed", {
          spaceId: space.spaceId,
          pageId,
          reason: "login_requested",
          domain,
          controlState: space.controlState,
        });
        return {
          ok: true,
          spaceId: space.spaceId,
          pageId,
          domain,
          loginUrl,
          controlState: space.controlState,
          viewMounted: true,
        };
      }

      case "space.completeLogin": {
        const space = this.spaces.get(params.spaceId);
        if (!space) this.#fail("ERR_SPACE_NOT_FOUND", "Space not found");
        // Handback is never gated on view mount: a space must never be
        // stranded in USER_ACTIVE because the window became unavailable.
        const trigger =
          typeof params.trigger === "string" && params.trigger.trim()
            ? params.trigger.trim()
            : "manual_button";
        const pending = space.pendingLogin;
        space.pendingLogin = null;
        space.controlState = "AGENT_RUNNING";
        this.broadcast("takeover.changed", {
          spaceId: space.spaceId,
          pageId: pending ? pending.pageId : null,
          reason: "login_completed",
          trigger,
          controlState: space.controlState,
        });
        this.broadcast("space.loginCompleted", {
          spaceId: space.spaceId,
          pageId: pending ? pending.pageId : null,
          domain: pending ? pending.domain : null,
          trigger,
          controlState: space.controlState,
        });
        return {
          ok: true,
          spaceId: space.spaceId,
          controlState: space.controlState,
          trigger,
        };
      }

      case "space.close": {
        const space = this.spaces.get(params.spaceId);
        if (!space) this.#fail("ERR_SPACE_NOT_FOUND", "Space not found");
        for (const [pid, page] of this.pages) {
          if (page.spaceId === space.spaceId) {
            this.pages.delete(pid);
            this.broadcast("page.closed", { pageId: pid, spaceId: space.spaceId });
          }
        }
        this.egressRequests = this.egressRequests.filter((ev) => ev.spaceId !== space.spaceId);
        this.egressEvents = this.egressEvents.filter((ev) => ev.spaceId !== space.spaceId);
        this.routes.delete(`space:${space.spaceId}`);
        this.spaces.delete(space.spaceId);
        return { closed: true };
      }

      case "page.open": {
        const space = this.spaces.get(params.spaceId);
        if (!space) this.#fail("ERR_SPACE_NOT_FOUND", "Space not found");
        this.#assertSpaceWritable(space, method);
        this.#checkNetworkAllowed(space.spaceId);
        const rawUrl = String(params.url || "about:blank").trim();
        this.#assertUrlAllowed(rawUrl);
        const pageId = `pg_${this.#nextPageSeq++}`;
        const viewport = params.viewport || { ...space.viewport };
        if (viewport.width <= 0 || viewport.height <= 0) {
          this.#fail("ERR_INVALID_PARAMS", "Viewport must be non-zero");
        }
        const page = {
          pageId,
          spaceId: space.spaceId,
          url: params.url || "about:blank",
          viewport,
          viewAttached: false,
          viewMounted: false,
          mountCount: 0,
          openDialog: null,
          inPersonalTabStrip: false,
          egressPolicyOverride: null,
          allowedDomains: [],
        };
        this.pages.set(pageId, page);
        this.#recordEgressRequest(page, {
          url: page.url,
          method: "GET",
          kind: "navigation",
          crossSite: false,
        });
        this.broadcast("page.created", {
          pageId,
          spaceId: space.spaceId,
          url: page.url,
          capturedFromPopup: false,
        });
        return {
          pageId: page.pageId,
          spaceId: page.spaceId,
          url: page.url,
          viewport: page.viewport,
          viewAttached: page.viewAttached,
          viewMounted: page.viewMounted,
        };
      }

      case "page.list": {
        const pages = [...this.pages.values()]
          .filter((p) => !params.spaceId || p.spaceId === params.spaceId)
          .map((p) => ({
            pageId: p.pageId,
            spaceId: p.spaceId,
            url: p.url,
            viewport: p.viewport,
            viewAttached: p.viewAttached,
            viewMounted: Boolean(p.viewMounted),
            hasOpenDialog: Boolean(p.openDialog),
          }));
        return { pages };
      }

      case "page.close": {
        const page = this.pages.get(params.pageId);
        if (!page) this.#fail("ERR_PAGE_NOT_FOUND", "Page not found");
        const space = this.spaces.get(page.spaceId);
        this.#assertSpaceWritable(space, method);
        this.pages.delete(page.pageId);
        this.broadcast("page.closed", {
          pageId: page.pageId,
          spaceId: page.spaceId,
        });
        return { closed: true };
      }

      case "page.attachView": {
        const page = this.pages.get(params.pageId);
        if (!page) this.#fail("ERR_PAGE_NOT_FOUND", "Page not found");
        const space = this.spaces.get(page.spaceId);
        page.viewAttached = true;
        page.viewMounted = true;
        page.mountCount += 1;
        space.controlState = params.interactive
          ? "USER_ACTIVE"
          : space.controlState === "USER_ACTIVE"
            ? "USER_ACTIVE"
            : "USER_OBSERVING";
        this.broadcast("takeover.changed", {
          spaceId: space.spaceId,
          pageId: page.pageId,
          controlState: space.controlState,
        });
        return {
          pageId: page.pageId,
          viewAttached: page.viewAttached,
          viewMounted: page.viewMounted,
          controlState: space.controlState,
          mountCount: page.mountCount,
        };
      }

      case "page.detachView": {
        const page = this.pages.get(params.pageId);
        if (!page) this.#fail("ERR_PAGE_NOT_FOUND", "Page not found");
        const space = this.spaces.get(page.spaceId);
        page.viewAttached = false;
        page.viewMounted = false;
        if (space.controlState === "USER_OBSERVING") {
          space.controlState = "AGENT_RUNNING";
        }
        return {
          pageId: page.pageId,
          viewAttached: page.viewAttached,
          viewMounted: page.viewMounted,
          controlState: space.controlState,
        };
      }

      case "takeover.request": {
        const space = this.spaces.get(params.spaceId);
        if (!space) this.#fail("ERR_SPACE_NOT_FOUND", "Space not found");
        let viewMounted = false;
        if (params.pageId) {
          const page = this.pages.get(params.pageId);
          if (!page) this.#fail("ERR_PAGE_NOT_FOUND", "Page not found");
          page.viewAttached = true;
          page.viewMounted = true;
          viewMounted = true;
        }
        space.controlState = "USER_ACTIVE";
        this.broadcast("takeover.changed", {
          spaceId: space.spaceId,
          pageId: params.pageId || null,
          reason: params.reason || "user_requested",
          controlState: space.controlState,
        });
        return {
          spaceId: space.spaceId,
          controlState: space.controlState,
          viewMounted,
        };
      }

      case "takeover.release": {
        const space = this.spaces.get(params.spaceId);
        if (!space) this.#fail("ERR_SPACE_NOT_FOUND", "Space not found");
        space.controlState = "AGENT_RUNNING";
        this.broadcast("takeover.changed", {
          spaceId: space.spaceId,
          controlState: space.controlState,
        });
        return { spaceId: space.spaceId, controlState: space.controlState };
      }

      case "dialog.handle": {
        const page = this.pages.get(params.pageId);
        if (!page) this.#fail("ERR_PAGE_NOT_FOUND", "Page not found");
        if (!page.openDialog) {
          this.#fail("ERR_DIALOG_NOT_OPEN", "No open dialog on page");
        }
        const closed = page.openDialog;
        page.openDialog = null;
        this.broadcast("dialog.closed", {
          pageId: page.pageId,
          dialogType: closed.type,
          accepted: Boolean(params.accept),
          promptText: params.promptText ?? null,
        });
        return { handled: true, dialogType: closed.type };
      }

      case "cdp.send": {
        const page = this.pages.get(params.pageId);
        if (!page) {
          this.#fail(
            "ERR_TARGET_OUT_OF_SCOPE",
            `Target ${params.pageId} is not an Agent-owned page`
          );
        }
        const space = this.spaces.get(page.spaceId);
        this.#assertSpaceWritable(space, method);
        this.#checkNetworkAllowed(space.spaceId);

        const cdpMethod = String(params.cdpMethod || "");
        const cdpParamsStr = JSON.stringify(params.cdpParams || {}).toLowerCase();
        if (
          /^(Autofill|WebAuthn|FedCm|Browser|FileSystem|IO|SystemInfo|Tethering)\./.test(cdpMethod) ||
          ["DOM.setFileInputFiles", "Target.createTarget", "Target.attachToBrowserTarget", "Target.exposeDevToolsProtocol", "Storage.getSharedStorageEntries"].includes(cdpMethod)
        ) {
          this.#fail("ERR_DOMAIN_DENIED", "CDP domain/method blocked to protect passwords, payment methods, and local files");
        }
        if (cdpMethod === "Page.navigate") {
          const navUrl = String(params.cdpParams?.url || "").trim().toLowerCase().replace(/^(view-source:)+/, "");
          if (/^(chrome|chrome-untrusted|chrome-extension|chrome-search|devtools|file|filesystem|javascript):|^blob:(chrome|file):/.test(navUrl)) {
            this.#fail("ERR_DOMAIN_DENIED", "Blocked internal or local navigation");
          }
        }
        const isSensitiveUrl = /\/(checkout|payment|payments|billing|wallet|credit-card|password|passwords|change-password|reset-password)(\/|$|\?)|checkout\.stripe\.com|pay\.google\.com|checkout\.paypal\.com/i.test(page.url || "");
        const isMutating = /^(Input\.|Runtime\.evaluate$|Runtime\.callFunctionOn$|DOM\.(focus|setAttributeValue|setAttributesAsText|setNodeValue|setOuterHTML)$)/.test(cdpMethod);
        const touchesCredOrCard = /(type=.{0,2}password|current-password|new-password|cc-number|cc-csc|cc-exp|navigator\.credentials|paymentrequest|cardnumber|card_number)/.test(cdpParamsStr);

        // Space write-policy fence (read_only denies writes/exec; confirm
        // requires host confirmation via USER_ACTIVE takeover).
        const isWriteOrExecCdp =
          cdpMethod.startsWith("Input.") ||
          cdpMethod.startsWith("DOM.set") ||
          WRITE_OR_EXEC_CDP_METHODS.has(cdpMethod);
        if (isWriteOrExecCdp && space.writePolicy === "read_only") {
          this.#fail(
            "ERR_WRITE_POLICY_DENIED",
            "Space writePolicy is read_only; Input.*, DOM.set*, and external Runtime.evaluate are blocked (use built-in page.snapshot for read-only inspection)"
          );
        }
        if (isWriteOrExecCdp && space.writePolicy === "confirm") {
          space.controlState = "USER_ACTIVE";
          this.broadcast("takeover.changed", {
            spaceId: space.spaceId,
            pageId: page.pageId,
            reason: "write_policy_confirm_requires_human",
            controlState: "USER_ACTIVE",
          });
          this.#fail(
            "ERR_SENSITIVE_ACTION_REQUIRES_HUMAN",
            "Space writePolicy is confirm; mutating CDP command requires host confirmation (space switched to USER_ACTIVE)"
          );
        }

        if ((isSensitiveUrl && isMutating) || touchesCredOrCard) {
          space.controlState = "USER_ACTIVE";
          this.broadcast("takeover.changed", {
            spaceId: space.spaceId,
            pageId: page.pageId,
            reason: "credential_or_payment_requires_human",
            controlState: "USER_ACTIVE",
          });
          this.#fail("ERR_SENSITIVE_ACTION_REQUIRES_HUMAN", "Password/payment interaction locked into USER_ACTIVE for mandatory human operation");
        }

        if (params.cdpMethod === "Network.getCookies") {
          const jar = this.#jarForSpace(space);
          return {
            cookies: [...jar.entries()].map(([name, entry]) => ({
              name,
              value: cookieEntryValue(entry),
            })),
          };
        }
        if (params.cdpMethod === "Page.navigate") {
          page.url = params.cdpParams?.url || page.url;
          this.#recordEgressRequest(page, {
            url: page.url,
            method: "GET",
            kind: "navigation",
          });
          return { frameId: `frame_${page.pageId}` };
        }
        return { ok: true, method: params.cdpMethod };
      }

      case "page.snapshot": {
        const page = this.pages.get(params.pageId);
        if (!page) {
          this.#fail(
            "ERR_TARGET_OUT_OF_SCOPE",
            `Target ${params.pageId} is not an Agent-owned page`
          );
        }
        const space = this.spaces.get(page.spaceId);
        if (space && space.controlState === "USER_ACTIVE") {
          this.#fail(
            "ERR_HUMAN_IN_CONTROL",
            `Space ${space.spaceId} is currently under USER_ACTIVE control`
          );
        }
        // Kernel built-in read-only snapshot (never accepts arbitrary JS).
        return {
          pageId: page.pageId,
          url: page.url,
          title: "",
          textExcerpt: "",
          elements: [],
          builtinReadOnly: true,
        };
      }

      case "page.checkInteraction": {
        const page = this.pages.get(params.pageId);
        if (!page) {
          this.#fail(
            "ERR_TARGET_OUT_OF_SCOPE",
            `Target ${params.pageId} is not an Agent-owned page`
          );
        }
        const space = this.spaces.get(page.spaceId);
        if (space && space.controlState === "USER_ACTIVE") {
          this.#fail(
            "ERR_HUMAN_IN_CONTROL",
            `Space ${space.spaceId} is currently under USER_ACTIVE control`
          );
        }
        const textNorm = normalizeLabel(params.elementText);
        const ariaNorm = normalizeLabel(params.ariaLabel);
        const combined = textNorm
          ? ariaNorm
            ? `${textNorm} ${ariaNorm}`
            : textNorm
          : ariaNorm;
        const hitLabel = ACCOUNT_SENSITIVE_LABELS.find(
          (kw) => combined && combined.includes(kw)
        );
        const formAction = String(params.formAction || "");
        const href = String(params.href || "");
        const hitTarget =
          (formAction && ACCOUNT_SENSITIVE_TARGET_RE.test(formAction)) ||
          (href && ACCOUNT_SENSITIVE_TARGET_RE.test(href));
        if (hitLabel || hitTarget) {
          if (space) {
            space.controlState = "USER_ACTIVE";
            this.broadcast("takeover.changed", {
              spaceId: space.spaceId,
              pageId: page.pageId,
              reason: hitLabel
                ? "account_sensitive_interaction_requires_human"
                : "account_sensitive_form_or_link_requires_human",
              controlState: "USER_ACTIVE",
            });
          }
          this.#fail(
            "ERR_SENSITIVE_ACTION_REQUIRES_HUMAN",
            hitLabel
              ? `Account-sensitive interactive action detected ('${hitLabel}'); space locked into USER_ACTIVE for human confirmation`
              : "Account-sensitive form or link target detected; space locked into USER_ACTIVE for human confirmation"
          );
        }
        return { allowed: true };
      }

      case "egress.get_summary": {
        const spaceId = typeof params.spaceId === "string" ? params.spaceId : "";
        const pageId = typeof params.pageId === "string" ? params.pageId : "";
        return { summaries: this.#buildEgressSummaries(spaceId || null, pageId || null) };
      }

      case "egress.get_events": {
        const spaceId = typeof params.spaceId === "string" ? params.spaceId : "";
        const pageId = typeof params.pageId === "string" ? params.pageId : "";
        let limit = 100;
        if (typeof params.limit === "number" && Number.isFinite(params.limit) && params.limit > 0) {
          limit = Math.min(500, Math.floor(params.limit));
        }
        const events = this.egressEvents
          .filter((ev) => (!spaceId || ev.spaceId === spaceId) && (!pageId || ev.pageId === pageId))
          .slice(-limit)
          .reverse();
        return { events };
      }

      case "egress.get_policy": {
        const spaceId = typeof params.spaceId === "string" ? params.spaceId : "";
        const pageId = typeof params.pageId === "string" ? params.pageId : "";
        if (!spaceId && !pageId) {
          return {
            policies: [...this.spaces.values()].map((s) => this.#effectivePolicy(s.spaceId)),
          };
        }
        let sid = spaceId;
        if (!sid && pageId) {
          const page = this.pages.get(pageId);
          if (!page) this.#fail("ERR_PAGE_NOT_FOUND", "Page not found");
          sid = page.spaceId;
        }
        return this.#effectivePolicy(sid, pageId || null);
      }

      case "egress.set_policy": {
        // Host-only: AI agents can never change egressPolicy / writePolicy /
        // allowlists, and cannot forge fromHost.
        if (params.fromHost !== true) {
          this.#fail(
            "ERR_HOST_ONLY_METHOD",
            "egress.set_policy is restricted to the host (AI agents cannot modify egressPolicy, writePolicy, or allowlists)"
          );
        }
        const spaceId = typeof params.spaceId === "string" ? params.spaceId : "";
        const pageId = typeof params.pageId === "string" ? params.pageId : "";
        let sid = spaceId;
        if (!sid && pageId) {
          const page = this.pages.get(pageId);
          if (!page) this.#fail("ERR_PAGE_NOT_FOUND", "Page not found");
          sid = page.spaceId;
        }
        if (!sid && !pageId) {
          this.#fail("ERR_INVALID_PARAMS", "spaceId or pageId is required");
        }
        const space = this.spaces.get(sid);
        if (!space) this.#fail("ERR_SPACE_NOT_FOUND", "Space not found");
        const page = pageId ? this.pages.get(pageId) : null;
        if (pageId && !page) this.#fail("ERR_PAGE_NOT_FOUND", "Page not found");

        if (params.clearPageOverride) {
          if (!page) {
            this.#fail("ERR_INVALID_PARAMS", "pageId is required for clearPageOverride");
          }
          page.egressPolicyOverride = null;
        } else {
          const rawPolicy =
            typeof params.egressPolicy === "string"
              ? params.egressPolicy
              : typeof params.policy === "string"
                ? params.policy
                : null;
          if (rawPolicy !== null) {
            if (!EGRESS_POLICIES.includes(rawPolicy)) {
              this.#fail(
                "ERR_INVALID_PARAMS",
                "Invalid egressPolicy (expected audit, enforce_exfil, or enforce_strict)"
              );
            }
            if (page) page.egressPolicyOverride = rawPolicy;
            else space.egressPolicy = rawPolicy;
          }
        }

        if (typeof params.writePolicy === "string") {
          if (!WRITE_POLICIES.includes(params.writePolicy)) {
            this.#fail(
              "ERR_INVALID_PARAMS",
              "Invalid writePolicy (expected read_only, confirm, or full)"
            );
          }
          space.writePolicy = params.writePolicy;
        }

        const asDomainList = (value) =>
          Array.isArray(value)
            ? dedupeStrings(value.filter((d) => typeof d === "string"))
            : null;
        const replace = asDomainList(params.allowedDomains);
        if (replace) space.egressAllowedDomains = replace;
        for (const domain of asDomainList(params.addAllowedDomains) || []) {
          if (!space.egressAllowedDomains.includes(domain)) {
            space.egressAllowedDomains.push(domain);
          }
        }
        for (const domain of asDomainList(params.removeAllowedDomains) || []) {
          space.egressAllowedDomains = space.egressAllowedDomains.filter((d) => d !== domain);
        }

        return this.#effectivePolicy(sid, pageId || null);
      }

      case "network.setTunnel": {
        const scope = params.scope || "browser";
        if (scope.startsWith("space:")) {
          const spaceId = scope.slice("space:".length);
          const space = this.spaces.get(spaceId);
          if (!space) this.#fail("ERR_SPACE_NOT_FOUND", "Space not found");
          if (space.authMode !== "private") {
            this.#fail(
              "ERR_INVALID_PARAMS",
              "Per-space tunnel override requires authMode=private (shared spaces use browser scope to keep login IP consistent)"
            );
          }
        }
        const mode = params.mode || "strict_tunnel";
        if (!["strict_tunnel", "direct_only", "custom"].includes(mode)) {
          this.#fail("ERR_INVALID_PARAMS", `Invalid route mode: ${mode}`);
        }
        if (mode === "strict_tunnel" && !params.endpoint) {
          this.#fail(
            "ERR_INVALID_PARAMS",
            "strict_tunnel mode requires an endpoint"
          );
        }
        const route = {
          scope,
          mode,
          endpoint: params.endpoint || null,
          dohServer: params.dohServer || null,
          bypassList: params.bypassList || ["localhost", "127.0.0.1"],
          webrtcPolicy: params.webrtcPolicy || "disable_non_proxied_udp",
          osProxyDisabled: true,
          failClosed: params.failClosed ?? mode === "strict_tunnel",
          tunnelHealthy: true,
        };
        this.routes.set(scope, route);
        return {
          scope: route.scope,
          mode: route.mode,
          osProxyDisabled: route.osProxyDisabled,
          webrtcPolicy: route.webrtcPolicy,
          failClosed: route.failClosed,
          tunnelHealthy: route.tunnelHealthy,
        };
      }

      case "network.getStatus": {
        const routes = [...this.routes.values()].filter(
          (r) => !params.scope || r.scope === params.scope
        );
        return { routes };
      }

      default:
        this.#fail("ERR_METHOD_NOT_FOUND", `Unknown method: ${method}`);
    }
  }
}
