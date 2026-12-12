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
        const onError = (err) => {
          sock.destroy();
          reject(err);
        };
        sock.once("error", onError);
        sock.once("connect", () => {
          sock.off("error", onError);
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

  #wireSocket(sock) {
    sock.on("data", (chunk) => {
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
      for (const [id, entry] of this.#pending) {
        clearTimeout(entry.timer);
        entry.reject(reason);
        this.#pending.delete(id);
      }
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
    if (!this.#autoReconnect) {
      return this.#sendOnce(method, params, timeoutMs);
    }

    if (!this.connected) {
      await this.connect();
    }

    try {
      return await this.#sendOnce(method, params, timeoutMs);
    } catch (err) {
      if (this.#closing || !isTransportDisconnectError(err)) {
        throw err;
      }
      // Socket died mid-flight (e.g. gador restarted): tear down dead socket,
      // reconnect once, and retry the RPC cleanly.
      if (this.#socket) {
        const dead = this.#socket;
        this.#socket = null;
        this.#decoder = new FrameDecoder();
        try {
          dead.destroy();
        } catch {}
      }
      await this.connect();
      return this.#sendOnce(method, params, timeoutMs);
    }
  }

  async close() {
    this.#closing = true;
    if (!this.#socket) return;
    const sock = this.#socket;
    this.#socket = null;
    this.#decoder = new FrameDecoder();
    await new Promise((resolve) => {
      sock.once("close", resolve);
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
  approveNavigation(requestId, decision = "allow_once", executeNow = true) {
    return this.call("page.approveNavigation", { requestId, decision, executeNow });
  }
  createSpace(params) {
    return this.call("space.create", params);
  }
  listSpaces() {
    return this.call("space.list");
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
  requestTakeover(spaceId, reason, pageId = undefined) {
    return this.call("takeover.request", { spaceId, reason, pageId });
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
}
