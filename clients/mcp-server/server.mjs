import { EventEmitter } from "node:events";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

import { getModulesState } from "../../modules/registry.mjs";
import { AgentKernelClient } from "../protocol/index.mjs";
import { getMediaWatchState } from "../protocol/media-watch-store.mjs";
import { getPrivacyShieldState } from "../protocol/privacy-shield-store.mjs";
import { getVpnStoreState } from "../protocol/vpn-store.mjs";
import { executeSitePlugin, loadSitePlugins } from "./site-plugins.mjs";
import { PageWatches, watchPageId, watchTool } from "./page-watch.mjs";
import { CORE_MCP_TOOLS } from "./tools.mjs";

const MCP_PROTOCOL_VERSION = "2024-11-05";
const SERVER_INFO = { name: "gador-mcp", version: "0.1.0" };

const REPO_ROOT = path.resolve(
  path.dirname(fileURLToPath(import.meta.url)),
  "../.."
);
const SKILL_PATH = path.join(REPO_ROOT, "clients/skills/gador/SKILL.md");
const SITE_PLUGINS_DIR = path.join(REPO_ROOT, "clients/site-plugins");

const MCP_PROMPTS = [
  {
    name: "start_shared_task",
    description:
      "Guide the Agent to run a task reusing the user's logged-in browser state without disturbing personal tabs.",
    arguments: [
      { name: "goal", description: "Task description", required: true },
    ],
  },
  {
    name: "start_private_vpn_task",
    description:
      "Guide the Agent to open a zero-cookie private AgentSpace bound to a strict Fail-Closed VPN tunnel.",
    arguments: [
      { name: "endpoint", description: "VPN endpoint URL (e.g. socks5://127.0.0.1:10808)", required: true },
      { name: "goal", description: "Task description", required: true },
    ],
  },
  {
    name: "request_human_takeover",
    description:
      "Guide the Agent to safely hand off CAPTCHA, 2FA, or sensitive confirmation to the user.",
    arguments: [
      { name: "spaceId", description: "Active AgentSpace ID", required: true },
      { name: "reason", description: "Why human input is required", required: true },
    ],
  },
  {
    name: "debug_environment_privacy",
    description:
      "Guide the Agent to audit browser fingerprint/environment signals on a page and compare off/standard/strict Privacy Shield profiles.",
    arguments: [
      { name: "pageId", description: "Agent-owned pageId to audit", required: true },
    ],
  },
  {
    name: "watch_video_stream",
    description:
      "Guide the Agent to watch a native or software-rendered video stream using either stable (clear 2x2 grid) or economy (3x3 token-saving grid + subtitle-first) mode.",
    arguments: [
      { name: "pageId", description: "Agent-owned pageId playing the video", required: true },
      { name: "mode", description: "stable or economy", required: false },
    ],
  },
];

export class GadorMcpServer {
  #client;
  #socketPath = null;
  #sitePlugins;
  #toolMap = new Map();
  #agentName;
  #watches;
  #sendUpdate = null;
  #agentId = null;
  #leaseTtlMs;
  #autoRegister;
  #heartbeatTimer = null;
  #registerInFlight = null;

  constructor({
    socketPath,
    pluginsDir = SITE_PLUGINS_DIR,
    autoReconnect = true,
    beforeReconnect = null,
    agentName = null,
    leaseTtlMs = 30000,
    autoRegister = true,
  } = {}) {
    this.#agentName =
      agentName ||
      process.env.GADOR_AGENT_NAME ||
      process.env.MCP_CLIENT_NAME ||
      `mcp-${process.pid}`;
    this.#leaseTtlMs = leaseTtlMs;
    this.#autoRegister = autoRegister;
    this.#socketPath = socketPath || null;
    this.#client = new AgentKernelClient({
      socketPath,
      autoReconnect,
      beforeReconnect,
    });
    // Never let an unhandled EventEmitter 'error' crash the stdio MCP server
    // when the browser kernel restarts or drops a malformed partial frame.
    this.#client.on("error", (err) => {
      process.stderr.write(
        `[gador-mcp] Kernel UDS transport error: ${err?.message || err}\n`
      );
    });
    // Any daemon restart or promotion invalidates the previous agent lease:
    // drop the stale agentId so the next tool call (or the promotion's
    // onAfterPromote hook) re-registers against the fresh kernel.
    this.#client.on("close", () => {
      this.#agentId = null;
    });
    this.#sitePlugins = loadSitePlugins(pluginsDir);

    this.#watches = new PageWatches(this.#client, () => this.#agentId,
      uri => this.#sendUpdate?.(uri));
    for (const tool of [...CORE_MCP_TOOLS, watchTool]) {
      this.#toolMap.set(tool.name, { kind: "core", def: tool });
    }
    for (const plugin of this.#sitePlugins) {
      this.#toolMap.set(plugin.mcpName, { kind: "site_plugin", def: plugin });
    }
  }

  async #ensureRegistered() {
    if (!this.#autoRegister) return null;
    if (this.#registerInFlight) return this.#registerInFlight;
    this.#registerInFlight = (async () => {
      try {
        const reg = await this.#client.registerAgent({
          agentName: this.#agentName,
          clientType: "mcp",
          leaseTtlMs: this.#leaseTtlMs,
        });
        if (reg && reg.agentId) {
          this.#agentId = reg.agentId;
        }
        if (!this.#heartbeatTimer) {
          const intervalMs = Math.max(3000, Math.floor(this.#leaseTtlMs / 3));
          this.#heartbeatTimer = setInterval(() => {
            if (!this.#client.connected) return;
            this.#client.heartbeatAgent(this.#agentId || undefined).catch(() => {
              // Re-register on next call if kernel restarted
              this.#ensureRegistered().catch(() => {});
            });
          }, intervalMs);
          this.#heartbeatTimer.unref();
        }
        return reg;
      } catch {
        return null;
      }
    })();
    try {
      return await this.#registerInFlight;
    } finally {
      this.#registerInFlight = null;
    }
  }

  async connectKernel() {
    await this.#client.connect();
    await this.#ensureRegistered();
  }

  async close() {
    this.#watches.clear();
    if (this.#heartbeatTimer) {
      clearInterval(this.#heartbeatTimer);
      this.#heartbeatTimer = null;
    }
    if (this.#autoRegister && this.#client.connected && this.#agentId) {
      await this.#client.unregisterAgent(this.#agentId).catch(() => {});
    }
    await this.#client.close();
  }

  async handleRpcMessage(msg) {
    if (!msg || typeof msg !== "object" || Array.isArray(msg)) {
      return {
        jsonrpc: "2.0",
        id: null,
        error: { code: -32600, message: "Invalid Request: expected JSON-RPC object" },
      };
    }
    // Notifications have no id and expect no response.
    const isNotification = msg.id === undefined || msg.id === null;
    if (isNotification) {
      return null;
    }
    if (typeof msg.method !== "string" || !msg.method) {
      return {
        jsonrpc: "2.0",
        id: msg.id,
        error: { code: -32600, message: "Invalid Request: missing method string" },
      };
    }
    if (
      msg.params !== undefined &&
      (msg.params === null || typeof msg.params !== "object" || Array.isArray(msg.params))
    ) {
      return {
        jsonrpc: "2.0",
        id: msg.id,
        error: { code: -32602, message: "Invalid params: expected JSON object" },
      };
    }

    try {
      const result = await this.#dispatch(msg.method, msg.params || {});
      return { jsonrpc: "2.0", id: msg.id, result };
    } catch (err) {
      return {
        jsonrpc: "2.0",
        id: msg.id,
        error: {
          code: err.rpcCode || -32603,
          message: err.message || "Internal MCP error",
          data: err.code ? { kernelErrorCode: err.code } : undefined,
        },
      };
    }
  }

  async #dispatch(method, params) {
    switch (method) {
      case "initialize": {
        const clientName = params?.clientInfo?.name;
        if (typeof clientName === "string" && clientName.trim()) {
          this.#agentName = clientName.trim();
          if (this.#client.connected) {
            await this.#ensureRegistered();
          }
        }
        return {
          protocolVersion: MCP_PROTOCOL_VERSION,
          capabilities: {
            tools: { listChanged: false },
            resources: { subscribe: true, listChanged: false },
            prompts: { listChanged: false },
          },
          serverInfo: SERVER_INFO,
        };
      }

      case "ping":
        return {};

      case "tools/list": {
        const tools = [];
        for (const [name, entry] of this.#toolMap) {
          tools.push({
            name,
            description: entry.def.description,
            inputSchema: entry.def.inputSchema,
          });
        }
        return { tools };
      }

      case "tools/call": {
        const name = params.name;
        const args = params.arguments || {};
        const entry = this.#toolMap.get(name);
        if (!entry) {
          const e = new Error(`Unknown MCP tool: ${name}`);
          e.rpcCode = -32602;
          throw e;
        }
        try {
          if (this.#autoRegister && !this.#agentId) {
            await this.#ensureRegistered();
          }
          let payload;
          if (entry.kind === "core") {
            // Tools that can auto-promote a headless daemon (takeover_request,
            // page_attach_view, sensitive-input interception) need the kernel
            // socket path to relaunch it and a hook to re-register the agent
            // lease after the kernel comes back. Two-argument tools ignore it.
            const toolContext = {
              watches: this.#watches,
              socketPath: this.#socketPath || this.#client?.socketPath,
              onAfterPromote: async () => {
                this.#agentId = null;
                await this.#ensureRegistered();
              },
            };
            payload = await entry.def.invoke(this.#client, args, toolContext);
          } else {
            payload = await this.#executeSitePlugin(entry.def, args);
          }
          if (payload && payload.__mcpImage && payload.data) {
            const metaText = payload.summary
              ? JSON.stringify(payload.summary, null, 2)
              : JSON.stringify({ pageId: payload.pageId, captured: true });
            return {
              content: [
                { type: "image", data: payload.data, mimeType: payload.mimeType || "image/png" },
                { type: "text", text: metaText },
              ],
              isError: false,
            };
          }
          return {
            content: [
              { type: "text", text: JSON.stringify(payload, null, 2) },
            ],
            isError: false,
          };
        } catch (err) {
          const errorPayload = {
            error: err.message,
            code: err.code || "ERR_INTERNAL",
          };
          // Surface structured kernel/promotion fields (promoteBlockedReason,
          // privateOtrPromoteBlocked, promoted, new spaceId/pageId, ...) so the
          // Agent can act on them instead of parsing the message string.
          if (err?.data !== undefined) {
            errorPayload.data = err.data;
          }
          return {
            content: [
              {
                type: "text",
                text: JSON.stringify(errorPayload, null, 2),
              },
            ],
            isError: true,
          };
        }
      }

      case "resources/templates/list":
        return { resourceTemplates: [{
          uriTemplate: "gador://changes/{pageId}", name: "Assigned page changes",
          description: "Subscribe to an owned page, then read recent change metadata.",
          mimeType: "application/json",
        }] };
      case "resources/subscribe": {
        const pageId = watchPageId(params.uri);
        if (!this.#agentId) await this.#ensureRegistered();
        await this.#watches.start(pageId, true);
        return {};
      }
      case "resources/unsubscribe":
        this.#watches.unsubscribe(watchPageId(params.uri));
        return {};

      case "resources/list":
        return {
          resources: [
            {
              uri: "gador://skill",
              name: "gador SKILL.md Guide",
              description: "Canonical Agent operating guide and error code reference.",
              mimeType: "text/markdown",
            },
            {
              uri: "gador://spaces",
              name: "Active AgentSpaces",
              description: "Live list of isolated AgentSpaces and control states.",
              mimeType: "application/json",
            },
            {
              uri: "gador://pages",
              name: "Active Agent Pages",
              description: "Live list of Agent-owned pages detached from personal tabs.",
              mimeType: "application/json",
            },
            {
              uri: "gador://network",
              name: "Independent VPN Tunnel Status",
              description: "Live tunnel routes, OS-proxy override state, and Fail-Closed health.",
              mimeType: "application/json",
            },
            {
              uri: "gador://vpn-profiles",
              name: "VPN-Only Editable Profiles & Backups",
              description: "Saved VPN profiles and pre-modify backup snapshots (only VPN config is editable by AI).",
              mimeType: "application/json",
            },
            {
              uri: "gador://privacy-shield",
              name: "Privacy & Anti-Fingerprinting Shield Policy",
              description: "Current browser anti-fingerprinting preset (off/standard/strict) and individual protection flags.",
              mimeType: "application/json",
            },
            {
              uri: "gador://media-watch",
              name: "Dual-Mode Video Stream Perception Policy",
              description: "Current media-watch preset (stable/economy), grid packing, and frame-diff dedup thresholds.",
              mimeType: "application/json",
            },
            {
              uri: "gador://modules",
              name: "Optional Pluggable Modules Registry",
              description: "Installation and integration status of optional Gador modules (vpn, privacy-shield, media-watch).",
              mimeType: "application/json",
            },
          ],
        };

      case "resources/read": {
        const uri = params.uri;
        if (typeof uri === "string" && uri.startsWith("gador://changes/")) {
          const data = this.#watches.read(watchPageId(uri));
          return { contents: [{ uri, mimeType: "application/json", text: JSON.stringify(data) }] };
        }
        if (uri === "gador://skill") {
          return {
            contents: [
              {
                uri,
                mimeType: "text/markdown",
                text: fs.readFileSync(SKILL_PATH, "utf8"),
              },
            ],
          };
        }
        if (uri === "gador://spaces") {
          const data = await this.#client.listSpaces();
          return {
            contents: [{ uri, mimeType: "application/json", text: JSON.stringify(data, null, 2) }],
          };
        }
        if (uri === "gador://pages") {
          const data = await this.#client.listPages();
          return {
            contents: [{ uri, mimeType: "application/json", text: JSON.stringify(data, null, 2) }],
          };
        }
        if (uri === "gador://network") {
          const data = await this.#client.getNetworkStatus();
          return {
            contents: [{ uri, mimeType: "application/json", text: JSON.stringify(data, null, 2) }],
          };
        }
        if (uri === "gador://vpn-profiles") {
          const data = getVpnStoreState();
          return {
            contents: [{ uri, mimeType: "application/json", text: JSON.stringify(data, null, 2) }],
          };
        }
        if (uri === "gador://privacy-shield") {
          const data = getPrivacyShieldState();
          return {
            contents: [{ uri, mimeType: "application/json", text: JSON.stringify(data, null, 2) }],
          };
        }
        if (uri === "gador://media-watch") {
          const data = getMediaWatchState();
          return {
            contents: [{ uri, mimeType: "application/json", text: JSON.stringify(data, null, 2) }],
          };
        }
        if (uri === "gador://modules") {
          const data = getModulesState();
          return {
            contents: [{ uri, mimeType: "application/json", text: JSON.stringify(data, null, 2) }],
          };
        }
        const e = new Error(`Unknown resource URI: ${uri}`);
        e.rpcCode = -32602;
        throw e;
      }

      case "prompts/list":
        return { prompts: MCP_PROMPTS };

      case "prompts/get": {
        const name = params.name;
        const args = params.arguments || {};
        if (name === "start_shared_task") {
          return {
            description: "Shared-login AgentSpace workflow",
            messages: [
              {
                role: "user",
                content: {
                  type: "text",
                  text: `Read gador://skill first, call browser_capabilities, create an AgentSpace with authMode='shared', and complete: ${args.goal || ""}. If you hit CAPTCHA/2FA or receive ERR_HUMAN_IN_CONTROL, pause and wait for human takeover release.`,
                },
              },
            ],
          };
        }
        if (name === "start_private_vpn_task") {
          return {
            description: "Isolated private AgentSpace with strict Fail-Closed VPN exit",
            messages: [
              {
                role: "user",
                content: {
                  type: "text",
                  text: `Create an AgentSpace with authMode='private', bind space:<spaceId> via network_set_tunnel (mode='strict_tunnel', endpoint='${args.endpoint || ""}', failClosed=true), and execute: ${args.goal || ""}.`,
                },
              },
            ],
          };
        }
        if (name === "request_human_takeover") {
          return {
            description: "Safe human handoff",
            messages: [
              {
                role: "user",
                content: {
                  type: "text",
                  text: `Call takeover_request on spaceId='${args.spaceId || ""}' with reason='${args.reason || "human_verification_required"}' and wait until the user finishes and returns control.`,
                },
              },
            ],
          };
        }
        if (name === "debug_environment_privacy") {
          return {
            description: "Browser environment and anti-fingerprinting audit workflow",
            messages: [
              {
                role: "user",
                content: {
                  type: "text",
                  text: `1) Call privacy_shield_get to read the active preset. 2) Call privacy_audit_page on pageId='${args.pageId || ""}' to collect navigator/GPC/Canvas/WebGL/Audio/viewport signals. 3) If debugging site compatibility, switch via privacy_shield_set (off/standard/strict), reload the page, and re-audit. Never bypass CAPTCHAs or access controls; call takeover_request when human verification appears.`,
                },
              },
            ],
          };
        }
        if (name === "watch_video_stream") {
          const mode = args.mode === "economy" ? "economy" : "stable";
          return {
            description: "Dual-mode video stream digest workflow (stable vs economy)",
            messages: [
              {
                role: "user",
                content: {
                  type: "text",
                  text: `1) Call media_inspect on pageId='${args.pageId || ""}' to detect native <video> vs software-rendered (WASM/Canvas/WebGL) player and available subtitles/danmaku. 2) Call media_watch_digest with mode='${mode}' (use 'stable' for clear 2x2 Viz-clip frames on charts/code/software-rendered players; use 'economy' for 3x3 compact grid + strict frame-diff dedup to minimize Tokens). 3) Use media_control to play/pause/seek/rate as needed.`,
                },
              },
            ],
          };
        }
        const e = new Error(`Unknown prompt: ${name}`);
        e.rpcCode = -32602;
        throw e;
      }

      default: {
        const e = new Error(`Method not found: ${method}`);
        e.rpcCode = -32601;
        throw e;
      }
    }
  }

  async #executeSitePlugin(plugin, args) {
    return executeSitePlugin(this.#client, plugin, args);
  }

  serveStdio(input = process.stdin, output = process.stdout) {
    // One pending invalidation per URI while the stdio consumer is slow.
    const pending = new Set();
    const flush = () => {
      if (output.destroyed || output.writableEnded) return;
      for (const uri of pending) {
        if (output.writableNeedDrain) return;
        pending.delete(uri);
        try { this.#watches.read(watchPageId(uri)); } catch { continue; }
        output.write(JSON.stringify({ jsonrpc: "2.0",
          method: "notifications/resources/updated", params: { uri } }) + "\n");
      }
    };
    output.on("drain", flush);
    this.#sendUpdate = uri => { pending.add(uri); flush(); };
    const MAX_MCP_FRAME_BYTES = 1024 * 1024; // 1 MiB hard cap per JSON-RPC stdio line
    let chunks = [];
    let bufferedBytes = 0;
    let discardingOversize = false;

    const handleLine = async (rawLine) => {
      const trimmed = rawLine.trim();
      if (!trimmed) return;
      let msg;
      try {
        msg = JSON.parse(trimmed);
      } catch {
        output.write(
          JSON.stringify({
            jsonrpc: "2.0",
            id: null,
            error: { code: -32700, message: "Parse error" },
          }) + "\n"
        );
        return;
      }
      const response = await this.handleRpcMessage(msg);
      if (response) {
        output.write(JSON.stringify(response) + "\n");
      }
    };

    const onData = (chunk) => {
      const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(String(chunk), "utf8");
      let start = 0;
      for (let i = 0; i < buf.length; i++) {
        if (buf[i] === 0x0a) {
          const piece = buf.subarray(start, i);
          start = i + 1;
          if (discardingOversize || bufferedBytes + piece.length > MAX_MCP_FRAME_BYTES) {
            chunks = [];
            bufferedBytes = 0;
            discardingOversize = false;
            output.write(
              JSON.stringify({
                jsonrpc: "2.0",
                id: null,
                error: {
                  code: -32600,
                  message: `Request frame too large (max ${MAX_MCP_FRAME_BYTES} bytes)`,
                  data: { code: "ERR_FRAME_TOO_LARGE" },
                },
              }) + "\n"
            );
          } else {
            chunks.push(piece);
            const line = Buffer.concat(chunks).toString("utf8");
            chunks = [];
            bufferedBytes = 0;
            handleLine(line);
          }
        }
      }
      if (start < buf.length) {
        const rest = buf.subarray(start);
        if (discardingOversize || bufferedBytes + rest.length > MAX_MCP_FRAME_BYTES) {
          chunks = [];
          bufferedBytes = 0;
          discardingOversize = true;
        } else {
          chunks.push(rest);
          bufferedBytes += rest.length;
        }
      }
    };

    const controller = new EventEmitter();
    let closed = false;
    const emitClose = () => {
      if (closed) return;
      closed = true;
      output.off("drain", flush);
      this.#sendUpdate = null;
      this.#watches.clear();
      input.off("data", onData);
      input.off("end", onEnd);
      input.off("close", emitClose);
      controller.emit("close");
    };
    const onEnd = () => {
      if (!discardingOversize && bufferedBytes > 0) {
        const tail = Buffer.concat(chunks).toString("utf8");
        chunks = [];
        bufferedBytes = 0;
        handleLine(tail);
      }
      emitClose();
    };
    controller.close = emitClose;

    input.on("data", onData);
    input.on("end", onEnd);
    input.on("close", emitClose);
    return controller;
  }
}
