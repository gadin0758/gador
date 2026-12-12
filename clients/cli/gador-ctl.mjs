#!/usr/bin/env node
import fs from "node:fs";
import path from "node:path";
import { AgentKernelClient } from "../protocol/index.mjs";
import {
  getMediaWatchState,
  inspectMediaPage,
  runMediaControl,
  runMediaWatchDigest,
  updateMediaWatch,
} from "../protocol/media-watch-store.mjs";
import {
  buildPrivacyAuditExpression,
  getPrivacyShieldState,
  PRIVACY_SHIELD_FLAG_KEYS,
  updatePrivacyShield,
} from "../protocol/privacy-shield-store.mjs";
import {
  applyAutoVpnProfileToKernel,
  ensureVpnSidecar,
  getSidecarStatus,
  importYamlSidecarProfile,
  listSidecarProxyGroups,
  selectSidecarNode,
  stopVpnSidecar,
  switchActiveVpnProfile,
} from "../protocol/vpn-sidecar.mjs";
import { getVpnStoreState } from "../protocol/vpn-store.mjs";

function resolveSocketPath(flagValue) {
  if (flagValue) return flagValue;
  if (process.env.AGENT_KERNEL_SOCKET) return process.env.AGENT_KERNEL_SOCKET;
  if (process.env.XDG_RUNTIME_DIR) {
    return path.join(process.env.XDG_RUNTIME_DIR, "gador", "ctl.sock");
  }
  return "/tmp/gador/ctl.sock";
}

function parseArgs(argv) {
  const positionals = [];
  const flags = {};
  for (let i = 0; i < argv.length; i++) {
    const token = argv[i];
    if (token.startsWith("--")) {
      const key = token.slice(2);
      const next = argv[i + 1];
      if (next !== undefined && !next.startsWith("--")) {
        flags[key] = next;
        i++;
      } else {
        flags[key] = true;
      }
    } else {
      positionals.push(token);
    }
  }
  return { positionals, flags };
}

function printUsage() {
  const usage = `gador-ctl — Zero-dependency CLI for the gador Chromium kernel (0600 UDS)

Usage:
  gador-ctl [--socket <path>] <command> [args...]

Commands:
  capabilities
  space create --auth <shared|private> [--name <name>] [--width <w>] [--height <h>]
  space list
  space close <spaceId>
  page open <spaceId> <url> [--width <w>] [--height <h>]
  page list [spaceId]
  page close <pageId>
  page attach <pageId> [--interactive]
  page detach <pageId>
  agent list
  page assign (--page <pageId> | --tab <tabIndex>) --agent <agentId> [--persistent]
  page release <pageId>
  page persistent (--page <pageId> | --tab <tabIndex>) [--off]
  page claim [--page <pageId>] [--agent <agentId>]
  page nav-approvals [pageId]
  page approve-nav <requestId> [--decision <allow_once|allow_domain|deny>]
  takeover request <spaceId> --reason <reason> [--page <pageId>]
  takeover release <spaceId>
  dialog handle <pageId> (--accept | --dismiss) [--prompt <text>]
  cdp <pageId> <cdpMethod> [jsonParams]
  network set --mode <strict_tunnel|direct_only|custom> [--scope <browser|space:id>] [--endpoint <url>] [--doh <url>] [--ipv6 <disable|prefer_ipv4|auto>] [--fail-closed]
  network status [scope]
  vpn list
  vpn import <yamlPath> [--id <id>] [--name <name>] [--port <17890>] [--ctrl-port <19090>] [--ipv6 <disable|prefer_ipv4|auto>] [--no-activate]
  vpn switch <profileId|direct>
  vpn nodes [profileId]
  vpn select-node <group> <node> [profileId]
  vpn sidecar <start|stop|status> [profileId]
  vpn auto-apply
  privacy get
  privacy set [--level <off|standard|strict>] [--canvasFarbling <true|false>] [--webglFarbling <true|false>] [--audioFarbling <true|false>] [--clientRectsJitter <true|false>] [--hardwareNormalization <true|false>] [--gpcHeader <true|false>] [--hideAutomationHints <true|false>]
  privacy audit <pageId>
  media get
  media set [--mode <stable|economy>] [--grid <1x1|2x2|3x3>] [--interval <ms>] [--diff <0-60>] [--quality <25-95>]
  media inspect <pageId>
  media digest <pageId> [--mode <stable|economy>] [--duration <sec>] [--out <file.jpg>]
  media control <pageId> <play|pause|toggle|seek|rate|mute|unmute> [value]
  rpc <method> [jsonParams]
`;
  process.stdout.write(usage);
}

async function main() {
  const { positionals, flags } = parseArgs(process.argv.slice(2));
  if (positionals.length === 0 || flags.help || positionals[0] === "help") {
    printUsage();
    return;
  }

  const socketPath = resolveSocketPath(
    typeof flags.socket === "string" ? flags.socket : undefined
  );
  const [cmd, sub, ...rest] = positionals;

  // VPN profile & isolated sidecar management works both online and offline.
  if (cmd === "vpn") {
    let result;
    const store = getVpnStoreState();
    const resolveTargetProfile = (maybeId) => {
      const id = maybeId || store.profiles.find((p) => p.autoApply)?.id;
      const found = store.profiles.find((p) => p.id === id);
      if (!found) {
        throw new Error(
          `VPN profile not found (${id || "none active"}). Run "gador-ctl vpn list" to see available profiles.`
        );
      }
      return found;
    };

    if (sub === "list") {
      const profiles = [];
      for (const p of store.profiles) {
        profiles.push({
          id: p.id,
          name: p.name,
          scope: p.scope,
          mode: p.mode,
          endpoint: p.endpoint,
          ipv6Policy: p.ipv6Policy || "disable",
          autoApply: Boolean(p.autoApply),
          sidecar: p.sidecar ? await getSidecarStatus(p) : null,
        });
      }
      result = {
        storeDir: store.storeDir,
        activeAutoProfile: profiles.find((p) => p.autoApply)?.id || "direct_only",
        profiles,
      };
    } else if (sub === "import") {
      const yamlPath = rest[0];
      if (!yamlPath) {
        throw new Error("Usage: gador-ctl vpn import <yamlPath> [--id <id>] [--port <17890>]");
      }
      result = importYamlSidecarProfile(yamlPath, {
        id: typeof flags.id === "string" ? flags.id : undefined,
        name: typeof flags.name === "string" ? flags.name : undefined,
        port: flags.port ? Number(flags.port) : 17890,
        controllerPort: flags["ctrl-port"] ? Number(flags["ctrl-port"]) : 19090,
        ipv6Policy: typeof flags.ipv6 === "string" ? flags.ipv6 : "disable",
        activate: !flags["no-activate"],
        actor: "user",
      });
    } else if (sub === "switch") {
      const targetId = rest[0];
      if (!targetId) {
        throw new Error("Usage: gador-ctl vpn switch <profileId|direct>");
      }
      result = await switchActiveVpnProfile(targetId, socketPath, { actor: "user" });
    } else if (sub === "nodes") {
      const prof = resolveTargetProfile(rest[0]);
      await ensureVpnSidecar(prof);
      result = await listSidecarProxyGroups(prof);
    } else if (sub === "select-node") {
      const [group, node, maybeId] = rest;
      if (!group || !node) {
        throw new Error("Usage: gador-ctl vpn select-node <group> <node> [profileId]");
      }
      const prof = resolveTargetProfile(maybeId);
      await ensureVpnSidecar(prof);
      result = await selectSidecarNode(prof, group, node);
    } else if (sub === "sidecar") {
      const [action, maybeId] = rest;
      const prof = resolveTargetProfile(maybeId);
      if (action === "start") result = await ensureVpnSidecar(prof);
      else if (action === "stop") result = await stopVpnSidecar(prof.sidecar?.id || prof.id);
      else if (action === "status") result = await getSidecarStatus(prof);
      else throw new Error("Usage: gador-ctl vpn sidecar <start|stop|status> [profileId]");
    } else if (sub === "auto-apply") {
      result = await applyAutoVpnProfileToKernel(socketPath);
    } else {
      throw new Error(`Unknown vpn subcommand: ${sub || "(missing)"}`);
    }
    process.stdout.write(JSON.stringify(result, null, 2) + "\n");
    return;
  }

  const client = new AgentKernelClient({ socketPath });
  await client.connect();

  try {
    let result;

    if (cmd === "capabilities") {
      result = await client.capabilities();
    } else if (cmd === "space" && sub === "create") {
      const viewport =
        flags.width && flags.height
          ? { width: Number(flags.width), height: Number(flags.height) }
          : undefined;
      result = await client.createSpace({
        name: typeof flags.name === "string" ? flags.name : undefined,
        authMode: typeof flags.auth === "string" ? flags.auth : "shared",
        viewport,
      });
    } else if (cmd === "space" && sub === "list") {
      result = await client.listSpaces();
    } else if (cmd === "space" && sub === "close") {
      result = await client.closeSpace(rest[0]);
    } else if (cmd === "page" && sub === "open") {
      const viewport =
        flags.width && flags.height
          ? { width: Number(flags.width), height: Number(flags.height) }
          : undefined;
      result = await client.openPage({
        spaceId: rest[0],
        url: rest[1] || "about:blank",
        viewport,
      });
    } else if (cmd === "page" && sub === "list") {
      result = await client.listPages(rest[0]);
    } else if (cmd === "page" && sub === "close") {
      result = await client.closePage(rest[0]);
    } else if (cmd === "page" && sub === "attach") {
      result = await client.attachView(rest[0], Boolean(flags.interactive));
    } else if (cmd === "page" && sub === "detach") {
      result = await client.detachView(rest[0]);
    } else if (cmd === "takeover" && sub === "request") {
      result = await client.requestTakeover(
        rest[0],
        typeof flags.reason === "string" ? flags.reason : "user_requested",
        typeof flags.page === "string" ? flags.page : undefined
      );
    } else if (cmd === "takeover" && sub === "release") {
      result = await client.releaseTakeover(rest[0]);
    } else if (cmd === "dialog" && sub === "handle") {
      const accept = flags.dismiss ? false : Boolean(flags.accept);
      result = await client.handleDialog(
        rest[0],
        accept,
        typeof flags.prompt === "string" ? flags.prompt : undefined
      );
    } else if (cmd === "cdp") {
      const cdpParams = rest[1] ? JSON.parse(rest[1]) : {};
      result = await client.sendCdp(sub, rest[0], cdpParams);
    } else if (cmd === "network" && sub === "set") {
      const mode = typeof flags.mode === "string" ? flags.mode : "strict_tunnel";
      result = await client.setTunnel({
        scope: typeof flags.scope === "string" ? flags.scope : "browser",
        mode,
        endpoint: typeof flags.endpoint === "string" ? flags.endpoint : undefined,
        dohServer: typeof flags.doh === "string" ? flags.doh : undefined,
        ipv6Policy: typeof flags.ipv6 === "string" ? flags.ipv6 : "disable",
        failClosed:
          flags["fail-closed"] !== undefined
            ? flags["fail-closed"] !== "false"
            : mode === "strict_tunnel",
      });
    } else if (cmd === "network" && sub === "status") {
      result = await client.getNetworkStatus(rest[0]);
    } else if (cmd === "privacy" && sub === "get") {
      const net = await client.getNetworkStatus().catch(() => ({ routes: [] }));
      result = { ...getPrivacyShieldState(), activeRoutes: net.routes || [] };
    } else if (cmd === "privacy" && sub === "set") {
      const patch = {};
      if (typeof flags.level === "string") patch.level = flags.level;
      else if (rest[0] && ["off", "standard", "strict"].includes(rest[0])) patch.level = rest[0];
      for (const key of PRIVACY_SHIELD_FLAG_KEYS) {
        if (flags[key] !== undefined) {
          patch[key] = flags[key] === true || flags[key] === "true";
        }
      }
      result = updatePrivacyShield(patch, { actor: "ai" });
    } else if (cmd === "privacy" && sub === "audit") {
      const pageId = rest[0];
      if (!pageId) throw new Error("Usage: gador-ctl privacy audit <pageId>");
      const evalRes = await client.sendCdp(pageId, "Runtime.evaluate", {
        expression: buildPrivacyAuditExpression(),
        returnByValue: true,
      });
      const raw = evalRes?.result?.value;
      const pageSignals = typeof raw === "string" ? JSON.parse(raw) : raw || {};
      const net = await client.getNetworkStatus().catch(() => ({ routes: [] }));
      result = {
        pageId,
        configuredShield: getPrivacyShieldState().privacyShield,
        pageSignals,
        networkRoutes: net.routes || [],
      };
    } else if (cmd === "media" && sub === "get") {
      result = getMediaWatchState();
    } else if (cmd === "media" && sub === "set") {
      const patch = {};
      if (typeof flags.mode === "string") patch.mode = flags.mode;
      else if (rest[0] && ["stable", "economy"].includes(rest[0])) patch.mode = rest[0];
      if (typeof flags.grid === "string") patch.grid = flags.grid;
      if (flags.interval !== undefined) patch.sampleIntervalMs = Number(flags.interval);
      if (flags.diff !== undefined) patch.diffThreshold = Number(flags.diff);
      if (flags.quality !== undefined) patch.jpegQuality = Number(flags.quality);
      result = updateMediaWatch(patch, { actor: "user" });
    } else if (cmd === "media" && sub === "inspect") {
      const pageId = rest[0];
      if (!pageId) throw new Error("Usage: gador-ctl media inspect <pageId>");
      result = await inspectMediaPage(client, pageId);
    } else if (cmd === "media" && sub === "digest") {
      const pageId = rest[0];
      if (!pageId) throw new Error("Usage: gador-ctl media digest <pageId> [--mode stable|economy] [--duration sec] [--out file.jpg]");
      const digest = await runMediaWatchDigest(client, pageId, {
        mode: typeof flags.mode === "string" ? flags.mode : undefined,
        durationSec: flags.duration !== undefined ? Number(flags.duration) : undefined,
        grid: typeof flags.grid === "string" ? flags.grid : undefined,
        diffThreshold: flags.diff !== undefined ? Number(flags.diff) : undefined,
        jpegQuality: flags.quality !== undefined ? Number(flags.quality) : undefined,
        forceImage: Boolean(flags.out),
      });
      if (digest?.__mcpImage && digest.data && typeof flags.out === "string") {
        fs.writeFileSync(flags.out, Buffer.from(digest.data, "base64"));
        result = { ...digest.summary, savedImage: flags.out };
      } else if (digest?.__mcpImage) {
        result = { ...digest.summary, imageBase64Length: (digest.data || "").length };
      } else {
        result = digest;
      }
    } else if (cmd === "media" && sub === "control") {
      const [pageId, action, rawVal] = rest;
      if (!pageId || !action) {
        throw new Error("Usage: gador-ctl media control <pageId> <play|pause|toggle|seek|rate|mute|unmute> [value]");
      }
      result = await runMediaControl(client, pageId, {
        action,
        value: rawVal !== undefined ? Number(rawVal) : undefined,
      });
    } else if (cmd === "agent" && sub === "list") {
      result = await client.listAgents({ fromHost: true });
    } else if (cmd === "page" && sub === "assign") {
      const agentId = typeof flags.agent === "string" ? flags.agent : rest[0];
      if (!agentId) {
        throw new Error("Usage: gador-ctl page assign (--page <pageId> | --tab <tabIndex>) --agent <agentId> [--persistent]");
      }
      result = await client.assignPage({
        fromHost: true,
        agentId,
        pageId: typeof flags.page === "string" ? flags.page : undefined,
        tabIndex: flags.tab !== undefined ? Number(flags.tab) : undefined,
        persistent: flags.persistent ? true : undefined,
      });
    } else if (cmd === "page" && sub === "release") {
      const pageId = rest[0] || (typeof flags.page === "string" ? flags.page : "");
      if (!pageId) throw new Error("Usage: gador-ctl page release <pageId>");
      result = await client.releasePage(pageId, { fromHost: true });
    } else if (cmd === "page" && sub === "persistent") {
      result = await client.setPagePersistent({
        fromHost: true,
        pageId: typeof flags.page === "string" ? flags.page : rest[0],
        tabIndex: flags.tab !== undefined ? Number(flags.tab) : undefined,
        persistent: !flags.off,
        autoClaim: !flags.off,
      });
    } else if (cmd === "page" && sub === "claim") {
      result = await client.claimPage({
        pageId: typeof flags.page === "string" ? flags.page : undefined,
        agentId: typeof flags.agent === "string" ? flags.agent : undefined,
      });
    } else if (cmd === "page" && sub === "nav-approvals") {
      result = await client.listPendingNavigations(rest[0]);
    } else if (cmd === "page" && sub === "approve-nav") {
      const reqId = rest[0];
      if (!reqId) throw new Error("Usage: gador-ctl page approve-nav <requestId> [--decision allow_once|allow_domain|deny]");
      result = await client.approveNavigation(
        reqId,
        typeof flags.decision === "string" ? flags.decision : "allow_once",
        true
      );
    } else if (cmd === "rpc") {
      const params = rest[0] ? JSON.parse(rest[0]) : {};
      result = await client.call(sub, params);
    } else {
      throw new Error(`Unknown command: ${positionals.join(" ")}`);
    }

    process.stdout.write(JSON.stringify(result, null, 2) + "\n");
  } finally {
    await client.close();
  }
}

main().catch((err) => {
  process.stderr.write(
    JSON.stringify({
      error: err.message,
      code: err.code || "ERR_CLI",
    }) + "\n"
  );
  process.exit(1);
});
