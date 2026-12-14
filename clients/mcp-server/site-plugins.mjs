import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

/**
 * Default declarative Site Plugin directory: clients/site-plugins
 */
export const DEFAULT_SITE_PLUGINS_DIR = path.resolve(
  path.dirname(fileURLToPath(import.meta.url)),
  "../site-plugins"
);

function toStringArray(value) {
  if (!Array.isArray(value)) return [];
  return value
    .map((item) => String(item ?? "").trim())
    .filter((item) => item.length > 0);
}

function normalizeDomain(value) {
  return String(value ?? "")
    .trim()
    .toLowerCase()
    .replace(/^\.+/, "");
}

/**
 * Normalizes a declarative plugin authHint into the wire shape consumed by
 * space.authStatus / space.list / space.requestLogin:
 * { domain, loginUrl?, cookieNames, cookiePrefixes, loggedOutCookieNames,
 *   requireHttpOnly, requireSecure }
 * Cookie values are never part of a hint; only names/prefixes are declared.
 */
export function normalizeAuthHint(domain, rawHint) {
  const hint = rawHint && typeof rawHint === "object" ? rawHint : {};
  const loginUrl =
    typeof hint.loginUrl === "string" ? hint.loginUrl.trim() : "";
  return {
    domain: normalizeDomain(hint.domain || domain),
    ...(loginUrl ? { loginUrl } : {}),
    cookieNames: toStringArray(hint.cookieNames),
    cookiePrefixes: toStringArray(hint.cookiePrefixes),
    loggedOutCookieNames: toStringArray(hint.loggedOutCookieNames),
    // Only enforced when a plugin explicitly opts in.
    requireHttpOnly: hint.requireHttpOnly === true,
    requireSecure: hint.requireSecure === true,
  };
}

/**
 * Loads declarative Site Plugins from clients/site-plugins/<domain>/plugin.json.
 * Enforces site-plugin-spec.md constraints (no secret fields, valid authMode,
 * valid tool definitions). Preserves a normalized `authHint` when declared.
 */
export function loadSitePlugins(pluginsDir) {
  const plugins = [];
  if (!fs.existsSync(pluginsDir)) {
    return plugins;
  }

  for (const entry of fs.readdirSync(pluginsDir, { withFileTypes: true })) {
    if (!entry.isDirectory()) continue;
    const manifestPath = path.join(pluginsDir, entry.name, "plugin.json");
    if (!fs.existsSync(manifestPath)) continue;

    const raw = JSON.parse(fs.readFileSync(manifestPath, "utf8"));
    if (!raw.domain || !Array.isArray(raw.tools)) {
      throw new Error(`Invalid site plugin manifest: ${manifestPath}`);
    }
    const authMode = raw.authMode || "shared";
    if (authMode !== "shared" && authMode !== "private") {
      throw new Error(`Invalid authMode "${authMode}" in ${manifestPath}`);
    }
    const authHint = raw.authHint
      ? normalizeAuthHint(raw.domain, raw.authHint)
      : null;

    for (const tool of raw.tools) {
      if (!tool.name || !tool.description) {
        throw new Error(`Invalid tool definition in ${manifestPath}`);
      }
      plugins.push({
        domain: raw.domain,
        authMode,
        ...(authHint ? { authHint } : {}),
        mcpName: `site_${raw.domain.replace(/[^a-zA-Z0-9]+/g, "_")}_${tool.name}`,
        name: tool.name,
        description: `[Site Plugin: ${raw.domain}] ${tool.description}${
          tool.requiresConfirmation ? " (requires user confirmation/takeover)" : ""
        }`,
        requiresConfirmation: Boolean(tool.requiresConfirmation),
        inputSchema: tool.inputSchema || { type: "object", properties: {} },
        steps: Array.isArray(tool.steps) ? tool.steps : [],
      });
    }
  }

  return plugins;
}

/**
 * Reads every valid site-plugin manifest that declares an `authHint`.
 * Tolerant by design: malformed manifests are skipped instead of throwing,
 * so auth tooling never breaks because of an unrelated broken plugin.
 */
function readManifestAuthHints(pluginsDir) {
  const hints = [];
  if (!pluginsDir || !fs.existsSync(pluginsDir)) {
    return hints;
  }

  let entries = [];
  try {
    entries = fs.readdirSync(pluginsDir, { withFileTypes: true });
  } catch {
    return hints;
  }

  for (const entry of entries) {
    if (!entry.isDirectory()) continue;
    const manifestPath = path.join(pluginsDir, entry.name, "plugin.json");
    if (!fs.existsSync(manifestPath)) continue;

    let raw;
    try {
      raw = JSON.parse(fs.readFileSync(manifestPath, "utf8"));
    } catch {
      continue;
    }
    if (!raw || typeof raw !== "object") continue;
    if (typeof raw.domain !== "string" || !raw.domain.trim()) continue;
    if (!raw.authHint || typeof raw.authHint !== "object") continue;

    hints.push(normalizeAuthHint(raw.domain, raw.authHint));
  }

  return hints;
}

/**
 * Collects normalized authHint rules from all valid site plugins.
 * @returns {Array<{domain: string, loginUrl?: string, cookieNames: string[],
 *   cookiePrefixes: string[], loggedOutCookieNames: string[],
 *   requireHttpOnly: boolean, requireSecure: boolean}>}
 */
export function collectSiteAuthHints(pluginsDir = DEFAULT_SITE_PLUGINS_DIR) {
  return readManifestAuthHints(pluginsDir);
}

function domainMatches(requested, candidate) {
  const target = normalizeDomain(requested);
  const rule = normalizeDomain(candidate);
  if (!target || !rule) return false;
  // Exact match or parent-domain match (gist.github.com -> github.com).
  return target === rule || target.endsWith(`.${rule}`);
}

/**
 * Resolves the declared loginUrl for a domain (exact or parent domain match).
 * Returns null when no site plugin declares one or the URL is not http(s).
 */
export function findSiteLoginUrl(domain, pluginsDir = DEFAULT_SITE_PLUGINS_DIR) {
  const hints = readManifestAuthHints(pluginsDir);
  const target = normalizeDomain(domain);
  if (!target) return null;

  // Prefer the most specific rule (longest matching domain) first.
  const matches = hints
    .filter((hint) => domainMatches(target, hint.domain))
    .sort((a, b) => b.domain.length - a.domain.length);

  for (const hint of matches) {
    if (!hint.loginUrl) continue;
    try {
      const parsed = new URL(hint.loginUrl);
      if (parsed.protocol !== "https:" && parsed.protocol !== "http:") continue;
      return hint.loginUrl;
    } catch {
      continue;
    }
  }
  return null;
}

function interpolateUrlTemplate(template, args = {}) {
  return template.replace(/\{\{([a-zA-Z0-9_]+)\}\}/g, (_, key) => {
    const val = args[key];
    if (val === undefined || val === null || String(val).trim() === "") {
      const err = new Error(`Missing required template parameter: ${key}`);
      err.code = "ERR_INVALID_PARAMS";
      throw err;
    }
    return encodeURIComponent(String(val));
  });
}

function validateSitePluginUrl(rawUrl, expectedDomain) {
  let parsed;
  try {
    parsed = new URL(rawUrl);
  } catch {
    const err = new Error(`Invalid site plugin URL: ${rawUrl}`);
    err.code = "ERR_INVALID_PARAMS";
    throw err;
  }
  if (parsed.protocol !== "https:" && parsed.protocol !== "http:") {
    const err = new Error(
      `Site plugin URL scheme "${parsed.protocol}" is forbidden (only http/https allowed)`
    );
    err.code = "ERR_DOMAIN_DENIED";
    throw err;
  }
  if (parsed.username || parsed.password) {
    const err = new Error("Site plugin URLs must not contain embedded credentials");
    err.code = "ERR_DOMAIN_DENIED";
    throw err;
  }
  const host = parsed.hostname.toLowerCase();
  const domain = String(expectedDomain || "").trim().toLowerCase();
  if (!domain || (host !== domain && !host.endsWith(`.${domain}`))) {
    const err = new Error(
      `Site plugin URL host "${host}" escapes declared plugin domain "${domain}"`
    );
    err.code = "ERR_DOMAIN_DENIED";
    throw err;
  }
  return parsed.toString();
}

/**
 * Executes a declarative Site Plugin against a connected AgentKernelClient.
 * Enforces confirmation gates, safe URL-segment interpolation, and strict domain binding.
 */
export async function executeSitePlugin(client, plugin, args = {}) {
  if (plugin.requiresConfirmation) {
    return {
      status: "confirmation_required",
      plugin: plugin.mcpName,
      domain: plugin.domain,
      message:
        "This site plugin requires explicit human confirmation/takeover before running.",
    };
  }
  const results = [];
  for (const step of plugin.steps) {
    if (step.op === "open") {
      const rawUrl = interpolateUrlTemplate(step.url, args);
      const safeUrl = validateSitePluginUrl(rawUrl, plugin.domain);
      results.push(
        await client.openPage({
          spaceId: args.spaceId,
          url: safeUrl,
        })
      );
    }
  }
  return { plugin: plugin.mcpName, domain: plugin.domain, results };
}
