import net from "node:net";
import { EventEmitter } from "node:events";
import { encodeFrame, FrameDecoder } from "./framing.mjs";

export class ProtocolError extends Error {
  constructor(code, message, data = undefined) {
    super(message);
    this.name = "ProtocolError";
    this.code = code;
    this.data = data;
  }
}

function isTransportDisconnectError(err) {
  if (!err) return false;
  if (err instanceof ProtocolError) return false;
  const code = String(err.code || "");
  if (
    code === "EPIPE" ||
    code === "ECONNRESET" ||
    code === "ECONNREFUSED" ||
    code === "ENOENT" ||
    code === "ERR_STREAM_WRITE_AFTER_END" ||
    code === "ERR_SOCKET_CLOSED"
  ) {
    return true;
  }
  const msg = String(err.message || "");
  return (
    msg.includes("UDS connection closed") ||
    msg.includes("Client is not connected") ||
    msg.includes("This socket has been ended") ||
    msg.includes("write EPIPE")
  );
}

export class AgentKernelClient extends EventEmitter {
  #socket = null;
  #decoder = new FrameDecoder();
  #nextId = 1;
  #pending = new Map();
  #defaultTimeoutMs;
  #autoReconnect;
  #beforeReconnect;
  #connectPromise = null;
  #connectingSocket = null;
  #closing = false;

  constructor({
    socketPath,
    timeoutMs = 25000,
    autoReconnect = false,
    beforeReconnect = null,
  } = {}) {
    super();
    this.socketPath = socketPath;
    this.#defaultTimeoutMs = timeoutMs;
    this.#autoReconnect = Boolean(autoReconnect);
    this.#beforeReconnect = typeof beforeReconnect === "function" ? beforeReconnect : null;
  }

  get connected() {
    return Boolean(this.#socket && !this.#socket.destroyed && this.#socket.writable);
  }

  async connect() {
    if (this.connected) return;
    if (this.#connectPromise) return this.#connectPromise;

    this.#closing = false;
    this.#connectPromise = (async () => {
      if (this.#beforeReconnect) {
        await this.#beforeReconnect(this.socketPath);
      }
      await new Promise((resolve, reject) => {
        const sock = net.createConnection(this.socketPath);
        this.#connectingSocket = sock;
        const onError = (err) => {
          if (this.#connectingSocket === sock) this.#connectingSocket = null;
          sock.destroy();
          reject(err);
        };
        sock.once("error", onError);
        sock.once("connect", () => {
          sock.off("error", onError);
          if (this.#connectingSocket === sock) this.#connectingSocket = null;
          if (this.#closing) {
            sock.destroy();
            reject(new Error("Client closed during connect"));
            return;
          }
          this.#decoder = new FrameDecoder();
          this.#socket = sock;
          this.#wireSocket(sock);
          resolve();
        });
      });
    })();

    try {
      await this.#connectPromise;
    } finally {
      this.#connectPromise = null;
    }
  }

  #rejectPending(reason) {
    for (const entry of this.#pending.values()) {
      clearTimeout(entry.timer);
      entry.reject(reason);
    }
    this.#pending.clear();
  }

  #wireSocket(sock) {
    sock.on("data", (chunk) => {
      if (this.#socket !== sock) return;
      let messages;
      try {
        messages = this.#decoder.push(chunk);
      } catch (err) {
        this.emit("error", err);
        sock.destroy();
        return;
      }
      for (const msg of messages) {
        if (typeof msg.id === "number") {
          const entry = this.#pending.get(msg.id);
          if (!entry) continue;
          this.#pending.delete(msg.id);
          clearTimeout(entry.timer);
          if (msg.error) {
            entry.reject(
              new ProtocolError(
                msg.error.code || "ERR_INTERNAL",
                msg.error.message || "Unknown protocol error",
                msg.error.data
              )
            );
          } else {
            entry.resolve(msg.result);
          }
        } else if (typeof msg.event === "string") {
          this.emit("event", msg);
          this.emit(msg.event, msg.params);
        }
      }
    });

    const rejectAll = (reason) => {
      // Ignore stale socket close/error events if a newer connection already replaced it.
      if (this.#socket !== sock) return;
      this.#socket = null;
      this.#decoder = new FrameDecoder();
      this.#rejectPending(reason);
      this.emit("close");
    };

    sock.on("close", () => rejectAll(new Error("UDS connection closed")));
    sock.on("error", (err) => rejectAll(err));
  }

  #sendOnce(method, params, timeoutMs) {
    if (!this.connected) {
      return Promise.reject(new Error("Client is not connected"));
    }
    const id = this.#nextId++;
    const sock = this.#socket;
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        this.#pending.delete(id);
        reject(
          new ProtocolError(
            "ERR_TIMEOUT",
            `RPC ${method} timed out after ${timeoutMs}ms`
          )
        );
      }, timeoutMs);

      this.#pending.set(id, { resolve, reject, timer });
      try {
        sock.write(encodeFrame({ id, method, params }), (writeErr) => {
          if (writeErr) {
            const entry = this.#pending.get(id);
            if (entry) {
              this.#pending.delete(id);
              clearTimeout(entry.timer);
              entry.reject(writeErr);
            }
          }
        });
      } catch (err) {
        this.#pending.delete(id);
        clearTimeout(timer);
        reject(err);
      }
    });
  }

  async call(method, params = {}, timeoutMs = this.#defaultTimeoutMs) {
    if (this.#closing) {
      throw new ProtocolError("ERR_CLIENT_CLOSED", "Client is closed");
    }
    if (!this.#autoReconnect) {
      return this.#sendOnce(method, params, timeoutMs);
    }

    if (!this.connected) {
      await this.connect();
    }

    const attempted = this.#socket;
    try {
      return await this.#sendOnce(method, params, timeoutMs);
    } catch (err) {
      // The peer may already have acted on the request. Only capability
      // discovery is safe to repeat, even across a lease or kernel change.
      if (this.#closing || method !== "agent.capabilities" || !isTransportDisconnectError(err)) {
        throw err;
      }
      if (attempted && this.#socket === attempted) {
        attempted.destroy();
        this.#socket = null;
        this.#rejectPending(err);
        this.emit("close");
      }
      await this.connect();
      return this.#sendOnce(method, params, timeoutMs);
    }
  }

  async close() {
    this.#closing = true;
    const reason = new ProtocolError("ERR_CLIENT_CLOSED", "Client is closed");
    this.#rejectPending(reason);
    if (this.#connectingSocket) {
      const pending = this.#connectingSocket;
      this.#connectingSocket = null;
      try {
        pending.destroy(reason);
      } catch {}
    }
    if (!this.#socket) return;
    const sock = this.#socket;
    this.#socket = null;
    this.#decoder = new FrameDecoder();
    // The socket close handler ignores superseded sockets. Invalidate leases
    // and per-connection reviews now, even on a deliberate disconnect.
    this.emit("close");
    await new Promise((resolve) => {
      // Drain replies already being written by the peer before disconnecting.
      const deadline = setTimeout(() => sock.destroy(), 1000);
      sock.once("close", () => {
        clearTimeout(deadline);
        resolve();
      });
      sock.end();
    });
  }

  // Convenience typed methods matching clients/protocol/schema.json
  capabilities() {
    return this.call("agent.capabilities");
  }
  registerAgent(params = {}) {
    return this.call("agent.register", params);
  }
  heartbeatAgent(agentId = undefined) {
    return this.call("agent.heartbeat", agentId ? { agentId } : {});
  }
  unregisterAgent(agentId = undefined) {
    return this.call("agent.unregister", agentId ? { agentId } : {});
  }
  listAgents(params = {}) {
    return this.call("agent.list", params);
  }
  assignPage(params) {
    return this.call("page.assign", params);
  }
  releasePage(pageId, params = {}) {
    return this.call("page.release", { pageId, ...params });
  }
  setPagePersistent(params) {
    return this.call("page.setPersistent", params);
  }
  claimPage(params = {}) {
    return this.call("page.claim", params);
  }
  listPendingNavigations(pageId = undefined) {
    return this.call("page.listPendingNavigations", pageId ? { pageId } : {});
  }
  approveNavigation(requestId, decision = "allow_once", executeNow = true, persistGlobal = false, extraParams = {}) {
    return this.call("page.approveNavigation", {
      requestId,
      decision,
      executeNow,
      persistGlobal: Boolean(persistGlobal),
      ...extraParams,
    });
  }
  // Host-only global cross-site login/verification allowlist.
  // Extra params (e.g. { fromHost: true }) are merged for host-side callers.
  getAllowedDomains(params = {}) {
    return this.call("navigation.getAllowedDomains", { ...params });
  }
  addAllowedDomain(domain, params = {}) {
    return this.call("navigation.addAllowedDomain", { domain, ...params });
  }
  removeAllowedDomain(domain, params = {}) {
    return this.call("navigation.removeAllowedDomain", { domain, ...params });
  }
  setAllowedDomains(domains, params = {}) {
    return this.call("navigation.setAllowedDomains", {
      domains: Array.isArray(domains) ? domains : [],
      ...params,
    });
  }
  createSpace(options = {}) {
    // Backward compatible: existing callers pass a plain params object
    // (name/authMode/viewport/fromHost/...) which is forwarded verbatim.
    if (!options || typeof options !== "object" || Array.isArray(options)) {
      return this.call("space.create", options);
    }
    const params = { ...options };
    // Named Identity Profile + Scoped Cookie Projection contract fields are
    // passed through only when explicitly provided (never send undefined).
    for (const key of [
      "authMode",
      "name",
      "viewport",
      "identity",
      "inheritDomains",
      "writeBack",
    ]) {
      if (options[key] === undefined) {
        delete params[key];
      } else {
        params[key] = options[key];
      }
    }
    return this.call("space.create", params);
  }
  listSpaces(options = {}) {
    const params = {};
    if (options && typeof options === "object" && !Array.isArray(options)) {
      if (options.domains !== undefined) params.domains = options.domains;
      if (options.authHints !== undefined) params.authHints = options.authHints;
    }
    return this.call("space.list", params);
  }
  spaceAuthStatus(spaceId, domains, authHints = undefined) {
    const params = { spaceId, domains };
    if (authHints !== undefined) params.authHints = authHints;
    return this.call("space.authStatus", params);
  }
  requestLogin(spaceId, domain, loginUrl = undefined, options = {}) {
    const params = { spaceId, domain };
    if (loginUrl !== undefined && loginUrl !== null) params.loginUrl = loginUrl;
    const opts = options && typeof options === "object" ? options : {};
    if (opts.authHints !== undefined) params.authHints = opts.authHints;
    if (opts.stableMs !== undefined) params.stableMs = opts.stableMs;
    return this.call("space.requestLogin", params);
  }
  completeLogin(spaceId, trigger = "manual_button") {
    return this.call("space.completeLogin", { spaceId, trigger });
  }
  closeSpace(spaceId) {
    return this.call("space.close", { spaceId });
  }
  openPage(params) {
    return this.call("page.open", params);
  }
  listPages(spaceId = undefined) {
    return this.call("page.list", spaceId ? { spaceId } : {});
  }
  closePage(pageId) {
    return this.call("page.close", { pageId });
  }
  attachView(pageId, interactive = false) {
    return this.call("page.attachView", { pageId, interactive });
  }
  detachView(pageId) {
    return this.call("page.detachView", { pageId });
  }
  // options may carry { approvePendingNavigation, requestId } for host-side
  // "take over AND approve the pending cross-domain login navigation" flows.
  requestTakeover(spaceId, reason, pageId = undefined, options = {}) {
    return this.call("takeover.request", { spaceId, reason, pageId, ...(options || {}) });
  }
  releaseTakeover(spaceId) {
    return this.call("takeover.release", { spaceId });
  }
  handleDialog(pageId, accept, promptText = undefined) {
    return this.call("dialog.handle", { pageId, accept, promptText });
  }
  sendCdp(pageId, cdpMethod, cdpParams = {}, sessionId = undefined) {
    return this.call("cdp.send", { pageId, cdpMethod, cdpParams, sessionId });
  }
  setTunnel(params) {
    return this.call("network.setTunnel", params);
  }
  getNetworkStatus(scope = undefined) {
    return this.call("network.getStatus", scope ? { scope } : {});
  }

  // ---- Built-in read-only snapshot + semantic interaction guard ----
  // page.snapshot is served by the kernel itself (no arbitrary JS), so it
  // still works when the space writePolicy is read_only.
  snapshotPage(pageId, params = {}) {
    return this.call("page.snapshot", { pageId, ...params });
  }
  // Semantic-layer high-risk check (elementText/ariaLabel/formAction/href).
  // On a hit the kernel flips the space to USER_ACTIVE and rejects with
  // ERR_SENSITIVE_ACTION_REQUIRES_HUMAN.
  checkInteraction(pageId, params = {}) {
    return this.call("page.checkInteraction", { pageId, ...params });
  }

  // ---- Outbound domain audit / write-policy fence (read-only) ----
  getEgressSummary(params = {}) {
    return this.call("egress.get_summary", { ...params });
  }
  getEgressEvents(params = {}) {
    return this.call("egress.get_events", { ...params });
  }
  getEgressPolicy(params = {}) {
    return this.call("egress.get_policy", { ...params });
  }
  // HOST-ONLY: egress policy, write policy, and allowlist mutation.
  // Never call this from the MCP server / AI tools: the kernel rejects
  // non-host callers with ERR_HOST_ONLY_METHOD and it must not be exposed
  // as an MCP tool at all. `fromHost: true` is attached by default.
  setEgressPolicy(params = {}) {
    return this.call("egress.set_policy", {
      ...params,
      fromHost: params.fromHost === undefined ? true : Boolean(params.fromHost),
    });
  }
}
