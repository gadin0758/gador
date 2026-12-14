import fs from "node:fs";
import net from "node:net";
import path from "node:path";
import { encodeFrame, FrameDecoder } from "../../clients/protocol/framing.mjs";
import { AgentKernelClient } from "../../clients/protocol/client.mjs";
import {
  capturePageSnapshot,
  captureSpaceCookies,
  restorePageSnapshot,
  restoreSpaceCookies,
} from "./state-snapshot.mjs";

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function connectUds(socketPath) {
  return new Promise((resolve, reject) => {
    const sock = net.createConnection(socketPath);
    const onError = (err) => {
      sock.destroy();
      reject(err);
    };
    sock.once("error", onError);
    sock.once("connect", () => {
      sock.off("error", onError);
      resolve(sock);
    });
  });
}

function sendFrameSafe(sock, payload) {
  if (!sock || sock.destroyed || !sock.writable) return false;
  try {
    sock.write(encodeFrame(payload));
    return true;
  } catch {
    return false;
  }
}

/**
 * Control Broker：
 * - 监听 broker.sock (0600，目录 0700)，对下游提供零断连 UDS 代理
 * - 为每个下游客户端维护 1:1 上游连接，保证 Waiting Room 与独占租约隔离
 * - 剥离下游特权字段（fromHost/callerAgentId/callerRole）并永久锁存已注册 Agent 身份
 * - 维护双向逻辑 <-> 后端 ID 映射（单调计数器 + 定向协议字段重写）
 * - 支持 READY -> SWITCHING -> READY/DEGRADED/FAILED 无感后端热切换、Space 级 Cookie 恢复与并发快照注入
 */
export class ControlBroker {
  constructor({
    runDir,
    brokerSocketPath = path.join(runDir, "broker.sock"),
    backendManager,
    inFlightDrainTimeoutMs = 2000,
    maxBufferSize = 256,
  }) {
    this.runDir = runDir;
    this.brokerSocketPath = brokerSocketPath;
    this.backendManager = backendManager;
    this.inFlightDrainTimeoutMs = inFlightDrainTimeoutMs;
    this.maxBufferSize = maxBufferSize;

    this.state = "STOPPED"; // READY | SWITCHING | DEGRADED | FAILED | STOPPED
    this.server = null;
    this.controlClient = null;
    this.switchCount = 0;

    this.#nextClientId = 1;
    this.#nextInternalReqId = 900000000;
    this.#nextLogicalSpaceSeq = 1;
    this.#nextLogicalPageSeq = 1;
    this.sessions = new Map(); // clientId -> ClientSession

    // 双向 ID 映射
    this.logicalToBackendSpace = new Map();
    this.backendToLogicalSpace = new Map();
    this.logicalToBackendPage = new Map();
    this.backendToLogicalPage = new Map();

    // 已关闭逻辑 ID 集合（防止已关闭 ID 被透传）
    this.closedLogicalSpaces = new Set();
    this.closedLogicalPages = new Set();

    // 跟踪的逻辑空间与页面元数据
    this.trackedSpaces = new Map(); // logicalSpaceId -> { logicalSpaceId, name, authMode, viewport }
    this.trackedPages = new Map(); // logicalPageId -> { logicalPageId, logicalSpaceId, url, viewport, ownerAgentId }
  }

  #nextClientId;
  #nextInternalReqId;
  #nextLogicalSpaceSeq;
  #nextLogicalPageSeq;

  async start() {
    // 先将 runDir 与 socket 父目录权限收紧为 0700，消除 listen -> chmod 之间的 TOCTOU 窗口
    fs.mkdirSync(this.runDir, { recursive: true, mode: 0o700 });
    fs.chmodSync(this.runDir, 0o700);
    const sockDir = path.dirname(this.brokerSocketPath);
    fs.mkdirSync(sockDir, { recursive: true, mode: 0o700 });
    fs.chmodSync(sockDir, 0o700);

    try {
      fs.rmSync(this.brokerSocketPath, { force: true });
    } catch {}

    await this.#connectControlClient();

    this.server = net.createServer((downstream) => {
      this.#handleDownstreamConnection(downstream);
    });

    await new Promise((resolve, reject) => {
      this.server.once("error", reject);
      this.server.listen(this.brokerSocketPath, () => {
        this.server.off("error", reject);
        resolve();
      });
    });

    fs.chmodSync(this.brokerSocketPath, 0o600);
    this.state = "READY";
  }

  async stop() {
    this.state = "STOPPED";

    for (const session of this.sessions.values()) {
      session.closed = true;
      this.#failPendingRequests(session, "ERR_INTERNAL", "Broker stopped");
      this.#failBufferedRequests(session, "ERR_INTERNAL", "Broker stopped");
      for (const [id, entry] of session.internalPending.entries()) {
        session.internalPending.delete(id);
        entry.reject(new Error("Broker stopped"));
      }
      try {
        session.upstream?.destroy();
      } catch {}
      try {
        session.downstream?.destroy();
      } catch {}
    }
    this.sessions.clear();

    if (this.controlClient) {
      try {
        await this.controlClient.close();
      } catch {}
      this.controlClient = null;
    }

    if (this.server) {
      await new Promise((resolve) => this.server.close(() => resolve()));
      this.server = null;
    }

    try {
      fs.rmSync(this.brokerSocketPath, { force: true });
    } catch {}
  }

  async #connectControlClient() {
    if (this.controlClient) {
      try {
        await this.controlClient.close();
      } catch {}
    }
    const client = new AgentKernelClient({
      socketPath: this.backendManager.backendSocketPath,
      timeoutMs: 20000,
      autoReconnect: false,
    });
    await client.connect();
    this.controlClient = client;
  }

  #registerSpaceMapping(logicalSpaceId, backendSpaceId) {
    this.closedLogicalSpaces.delete(logicalSpaceId);
    this.logicalToBackendSpace.set(logicalSpaceId, backendSpaceId);
    this.backendToLogicalSpace.set(backendSpaceId, logicalSpaceId);
  }

  #registerPageMapping(logicalPageId, backendPageId) {
    this.closedLogicalPages.delete(logicalPageId);
    this.logicalToBackendPage.set(logicalPageId, backendPageId);
    this.backendToLogicalPage.set(backendPageId, logicalPageId);
  }

  #ensureLogicalSpaceId(backendSpaceId) {
    if (this.backendToLogicalSpace.has(backendSpaceId)) {
      return this.backendToLogicalSpace.get(backendSpaceId);
    }
    let logicalId = backendSpaceId;
    if (
      this.logicalToBackendSpace.has(logicalId) ||
      this.closedLogicalSpaces.has(logicalId)
    ) {
      logicalId = `${backendSpaceId}_l${this.#nextLogicalSpaceSeq++}`;
    }
    this.#registerSpaceMapping(logicalId, backendSpaceId);
    return logicalId;
  }

  #ensureLogicalPageId(backendPageId) {
    if (this.backendToLogicalPage.has(backendPageId)) {
      return this.backendToLogicalPage.get(backendPageId);
    }
    let logicalId = backendPageId;
    if (
      this.logicalToBackendPage.has(logicalId) ||
      this.closedLogicalPages.has(logicalId)
    ) {
      logicalId = `${backendPageId}_l${this.#nextLogicalPageSeq++}`;
    }
    this.#registerPageMapping(logicalId, backendPageId);
    return logicalId;
  }

  /**
   * 定向重写下行 -> 上行请求参数（仅处理协议层已知字段，不深入 cdpParams 业务数据）。
   * 若引用的逻辑 spaceId / pageId 已关闭或不存在，返回 { error } 拒绝盲目透传。
   */
  #rewriteOutgoingParams(method, rawParams) {
    const params =
      rawParams && typeof rawParams === "object" && !Array.isArray(rawParams)
        ? { ...rawParams }
        : {};

    // 严格剥离下游不可信特权字段；强制标记为 agent 角色防止未注册或已解绑客户端提权
    delete params.fromHost;
    delete params.callerAgentId;
    delete params.callerRole;
    params.callerRole = "agent";

    if (typeof params.spaceId === "string" && params.spaceId.length > 0) {
      const bid = this.logicalToBackendSpace.get(params.spaceId);
      if (!bid || this.closedLogicalSpaces.has(params.spaceId)) {
        return {
          error: {
            code: "ERR_NOT_FOUND",
            message: `Unknown or closed logical spaceId: ${params.spaceId}`,
          },
        };
      }
      params.spaceId = bid;
    }

    if (typeof params.pageId === "string" && params.pageId.length > 0) {
      const bid = this.logicalToBackendPage.get(params.pageId);
      if (!bid || this.closedLogicalPages.has(params.pageId)) {
        return {
          error: {
            code: "ERR_NOT_FOUND",
            message: `Unknown or closed logical pageId: ${params.pageId}`,
          },
        };
      }
      params.pageId = bid;
    }

    if (typeof params.scope === "string" && params.scope.startsWith("space:")) {
      const lid = params.scope.slice("space:".length);
      const bid = this.logicalToBackendSpace.get(lid);
      if (!bid || this.closedLogicalSpaces.has(lid)) {
        return {
          error: {
            code: "ERR_NOT_FOUND",
            message: `Unknown or closed logical space scope: ${params.scope}`,
          },
        };
      }
      params.scope = `space:${bid}`;
    }

    if (Array.isArray(params.spaceIds)) {
      const mapped = [];
      for (const lid of params.spaceIds) {
        if (typeof lid !== "string") continue;
        const bid = this.logicalToBackendSpace.get(lid);
        if (!bid || this.closedLogicalSpaces.has(lid)) {
          return {
            error: {
              code: "ERR_NOT_FOUND",
              message: `Unknown or closed logical spaceId: ${lid}`,
            },
          };
        }
        mapped.push(bid);
      }
      params.spaceIds = mapped;
    }

    if (Array.isArray(params.pageIds)) {
      const mapped = [];
      for (const lid of params.pageIds) {
        if (typeof lid !== "string") continue;
        const bid = this.logicalToBackendPage.get(lid);
        if (!bid || this.closedLogicalPages.has(lid)) {
          return {
            error: {
              code: "ERR_NOT_FOUND",
              message: `Unknown or closed logical pageId: ${lid}`,
            },
          };
        }
        mapped.push(bid);
      }
      params.pageIds = mapped;
    }

    return { params };
  }

  /**
   * 仅对已知协议对象的 spaceId / pageId / scope 执行定向入站重写。
   */
  #rewriteProtocolRecordIncoming(obj) {
    if (!obj || typeof obj !== "object" || Array.isArray(obj)) return obj;
    const out = { ...obj };
    if (typeof out.spaceId === "string" && out.spaceId.length > 0) {
      out.spaceId = this.#ensureLogicalSpaceId(out.spaceId);
    }
    if (typeof out.pageId === "string" && out.pageId.length > 0) {
      out.pageId = this.#ensureLogicalPageId(out.pageId);
    }
    if (typeof out.scope === "string" && out.scope.startsWith("space:")) {
      const bid = out.scope.slice("space:".length);
      const lid = this.#ensureLogicalSpaceId(bid);
      out.scope = `space:${lid}`;
    }
    return out;
  }

  /**
   * 定向重写上游 -> 下行响应，严禁深入 cdp.send 等任意业务数据载荷。
   */
  #rewriteIncomingResult(method, result) {
    if (!result || typeof result !== "object" || Array.isArray(result)) {
      return result;
    }
    // cdp.send 返回的是页面业务/CDP 载荷，不修改其内容
    if (method === "cdp.send") {
      return result;
    }

    const out = this.#rewriteProtocolRecordIncoming(result);

    if (out.page && typeof out.page === "object" && !Array.isArray(out.page)) {
      out.page = this.#rewriteProtocolRecordIncoming(out.page);
    }
    if (out.space && typeof out.space === "object" && !Array.isArray(out.space)) {
      out.space = this.#rewriteProtocolRecordIncoming(out.space);
    }
    if (Array.isArray(out.pages)) {
      out.pages = out.pages.map((p) => this.#rewriteProtocolRecordIncoming(p));
    }
    if (Array.isArray(out.spaces)) {
      out.spaces = out.spaces.map((s) => this.#rewriteProtocolRecordIncoming(s));
    }
    if (Array.isArray(out.tabs)) {
      out.tabs = out.tabs.map((t) => this.#rewriteProtocolRecordIncoming(t));
    }
    if (Array.isArray(out.requests)) {
      out.requests = out.requests.map((r) => this.#rewriteProtocolRecordIncoming(r));
    }
    if (Array.isArray(out.assignedPages)) {
      out.assignedPages = out.assignedPages.map((p) =>
        typeof p === "string"
          ? this.#ensureLogicalPageId(p)
          : this.#rewriteProtocolRecordIncoming(p)
      );
    }
    return out;
  }

  #rewriteIncomingEvent(params) {
    if (!params || typeof params !== "object" || Array.isArray(params)) {
      return params;
    }
    const out = this.#rewriteProtocolRecordIncoming(params);
    if (out.page && typeof out.page === "object" && !Array.isArray(out.page)) {
      out.page = this.#rewriteProtocolRecordIncoming(out.page);
    }
    if (out.space && typeof out.space === "object" && !Array.isArray(out.space)) {
      out.space = this.#rewriteProtocolRecordIncoming(out.space);
    }
    return out;
  }

  #failPendingRequests(session, code, message) {
    for (const [id] of session.pending.entries()) {
      session.pending.delete(id);
      sendFrameSafe(session.downstream, {
        id,
        error: { code, message },
      });
    }
  }

  #failBufferedRequests(session, code, message) {
    while (session.buffer.length > 0) {
      const msg = session.buffer.shift();
      if (typeof msg?.id === "number") {
        sendFrameSafe(session.downstream, {
          id: msg.id,
          error: { code, message },
        });
      }
    }
  }

  async #handleDownstreamConnection(downstream) {
    const clientId = this.#nextClientId++;
    const session = {
      id: clientId,
      downstream,
      downstreamDecoder: new FrameDecoder(),
      upstream: null,
      upstreamDecoder: new FrameDecoder(),
      attachGeneration: 0,
      pending: new Map(), // id -> { method, params }
      internalPending: new Map(), // internalId -> { resolve, reject }
      agentRegistration: null,
      wasLatchedAgent: false, // 单调不可逆：一旦注册过 agent 即永久保持非 Host 限制
      buffer: [],
      closed: false,
    };
    this.sessions.set(clientId, session);

    downstream.on("data", (chunk) => {
      let messages;
      try {
        messages = session.downstreamDecoder.push(chunk);
      } catch {
        downstream.destroy();
        return;
      }
      for (const msg of messages) {
        this.#onDownstreamMessage(session, msg);
      }
    });

    const onDownstreamClose = () => {
      if (session.closed) return;
      session.closed = true;
      session.pending.clear();
      session.buffer.length = 0;
      for (const [id, entry] of session.internalPending.entries()) {
        session.internalPending.delete(id);
        entry.reject(new Error("Downstream closed"));
      }
      this.sessions.delete(clientId);
      if (session.upstream) {
        const up = session.upstream;
        session.upstream = null;
        try {
          up.destroy();
        } catch {}
      }
    };
    downstream.on("close", onDownstreamClose);
    downstream.on("error", onDownstreamClose);

    if (this.state === "READY" || this.state === "DEGRADED") {
      try {
        const attached = await this.#attachUpstream(session);
        if (attached && (this.state === "READY" || this.state === "DEGRADED")) {
          this.#flushSessionBuffer(session);
        }
      } catch {
        if (this.state !== "SWITCHING") {
          downstream.destroy();
        }
      }
    }
  }

  async #attachUpstream(session) {
    const gen = ++session.attachGeneration;
    const upstream = await connectUds(this.backendManager.backendSocketPath);
    if (session.closed || session.attachGeneration !== gen) {
      upstream.destroy();
      return false;
    }

    // 销毁可能残留的旧上游
    if (session.upstream && session.upstream !== upstream) {
      const prev = session.upstream;
      session.upstream = null;
      try {
        prev.destroy();
      } catch {}
    }

    session.upstream = upstream;
    session.upstreamDecoder = new FrameDecoder();

    upstream.on("data", (chunk) => {
      if (session.upstream !== upstream || session.attachGeneration !== gen) return;
      let messages;
      try {
        messages = session.upstreamDecoder.push(chunk);
      } catch {
        upstream.destroy();
        return;
      }
      for (const msg of messages) {
        this.#onUpstreamMessage(session, msg);
      }
    });

    const onUpstreamClose = () => {
      if (session.upstream !== upstream || session.attachGeneration !== gen) return;
      session.upstream = null;
      for (const [id, entry] of session.internalPending.entries()) {
        session.internalPending.delete(id);
        entry.reject(new Error("Upstream closed"));
      }
      // 非切换期异常断开时，立即清理残留 pending 防止客户端永久挂死
      if (this.state !== "SWITCHING" && !session.closed) {
        this.#failPendingRequests(
          session,
          "ERR_INTERNAL",
          "Upstream connection closed unexpectedly"
        );
      }
    };
    upstream.on("close", onUpstreamClose);
    upstream.on("error", onUpstreamClose);
    return true;
  }

  #sendInternalUpstreamRpc(session, method, params) {
    if (!session.upstream || session.upstream.destroyed) {
      return Promise.reject(new Error("Upstream not connected"));
    }
    const id = this.#nextInternalReqId++;
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        session.internalPending.delete(id);
        reject(new Error(`Internal RPC ${method} timed out`));
      }, 5000);
      session.internalPending.set(id, {
        resolve: (val) => {
          clearTimeout(timer);
          resolve(val);
        },
        reject: (err) => {
          clearTimeout(timer);
          reject(err);
        },
      });
      if (!sendFrameSafe(session.upstream, { id, method, params })) {
        clearTimeout(timer);
        session.internalPending.delete(id);
        reject(new Error(`Failed to send internal RPC ${method}`));
      }
    });
  }

  #enqueueBuffer(session, msg) {
    if (session.buffer.length >= this.maxBufferSize) {
      if (typeof msg?.id === "number") {
        sendFrameSafe(session.downstream, {
          id: msg.id,
          error: {
            code: "ERR_OVERLOADED",
            message: `Broker session buffer limit (${this.maxBufferSize}) exceeded`,
          },
        });
      }
      return false;
    }
    session.buffer.push(msg);
    return true;
  }

  #onDownstreamMessage(session, msg) {
    if (session.closed) return;
    const method = msg?.method;

    // 1. Broker 本地 RPC
    if (method === "broker.status") {
      sendFrameSafe(session.downstream, {
        id: msg.id,
        result: {
          state: this.state,
          mode: this.backendManager.mode,
          displayBackend: this.backendManager.displayBackend,
          backendPid: this.backendManager.pid,
          brokerPid: process.pid,
          connectedClients: this.sessions.size,
          trackedSpaces: this.trackedSpaces.size,
          trackedPages: this.trackedPages.size,
          switchCount: this.switchCount,
        },
      });
      return;
    }

    if (method === "broker.switchMode") {
      this.#handleSwitchModeRpc(session, msg);
      return;
    }

    // 2. FAILED 状态直接拒绝新请求
    if (this.state === "FAILED" || this.state === "STOPPED") {
      if (typeof msg?.id === "number") {
        sendFrameSafe(session.downstream, {
          id: msg.id,
          error: {
            code: "ERR_INTERNAL",
            message: `Broker is in ${this.state} state`,
          },
        });
      }
      return;
    }

    // 3. 切换期或上游尚未就绪时，FIFO 缓冲（受 maxBufferSize 上限保护）
    if (
      this.state === "SWITCHING" ||
      !session.upstream ||
      session.upstream.destroyed
    ) {
      this.#enqueueBuffer(session, msg);
      return;
    }

    // 4. 转发到 1:1 上游
    this.#forwardToUpstream(session, msg);
  }

  #forwardToUpstream(session, msg) {
    const method = msg?.method;
    if (method === "agent.register") {
      // 单调不可逆锁存
      session.wasLatchedAgent = true;
    }

    const rewritten = this.#rewriteOutgoingParams(method, msg.params || {});
    if (rewritten.error) {
      if (typeof msg.id === "number") {
        sendFrameSafe(session.downstream, {
          id: msg.id,
          error: rewritten.error,
        });
      }
      return;
    }

    const outMsg = { ...msg, params: rewritten.params };
    if (typeof msg.id === "number") {
      session.pending.set(msg.id, {
        method,
        params: msg.params || {},
      });
    }

    const sent = sendFrameSafe(session.upstream, outMsg);
    if (!sent) {
      if (typeof msg.id === "number") {
        session.pending.delete(msg.id);
      }
      if (this.state === "SWITCHING") {
        this.#enqueueBuffer(session, msg);
      } else if (typeof msg.id === "number") {
        sendFrameSafe(session.downstream, {
          id: msg.id,
          error: {
            code: "ERR_INTERNAL",
            message: "Failed to write request to upstream backend",
          },
        });
      }
    }
  }

  #flushSessionBuffer(session) {
    if (session.closed || !session.upstream || session.upstream.destroyed) return;
    while (
      session.buffer.length > 0 &&
      (this.state === "READY" || this.state === "DEGRADED")
    ) {
      const msg = session.buffer.shift();
      this.#forwardToUpstream(session, msg);
    }
  }

  #onUpstreamMessage(session, msg) {
    if (session.closed) return;

    // 内部重放 RPC 响应（如 agent.register）不转发给下游
    if (typeof msg.id === "number" && session.internalPending.has(msg.id)) {
      const entry = session.internalPending.get(msg.id);
      session.internalPending.delete(msg.id);
      if (msg.error) {
        entry.reject(new Error(msg.error.message || msg.error.code));
      } else {
        entry.resolve(msg.result);
      }
      return;
    }

    // 切换期间抑制所有来自后端的瞬态事件
    if (typeof msg.event === "string") {
      if (this.state === "SWITCHING") return;
      sendFrameSafe(session.downstream, {
        ...msg,
        params: this.#rewriteIncomingEvent(msg.params),
      });
      return;
    }

    // 常规 RPC 响应
    if (typeof msg.id === "number") {
      const reqInfo = session.pending.get(msg.id);
      session.pending.delete(msg.id);

      if (!msg.error && reqInfo) {
        this.#trackMetadataFromResponse(session, reqInfo, msg.result);
      }

      const rewrittenMsg = msg.error
        ? msg
        : { ...msg, result: this.#rewriteIncomingResult(reqInfo?.method, msg.result) };
      sendFrameSafe(session.downstream, rewrittenMsg);
    }
  }

  #trackMetadataFromResponse(session, reqInfo, result) {
    const { method, params } = reqInfo;
    if (method === "agent.register" && result) {
      session.wasLatchedAgent = true;
      session.agentRegistration = {
        ...params,
        agentId: result.agentId || params.agentId,
        agentName: result.agentName || params.agentName,
      };
    } else if (method === "agent.unregister") {
      const prevAgentId = session.agentRegistration?.agentId;
      session.agentRegistration = null;
      // wasLatchedAgent 保持 true 永不复位
      if (prevAgentId) {
        for (const pg of this.trackedPages.values()) {
          if (pg.ownerAgentId === prevAgentId) {
            pg.ownerAgentId = null;
          }
        }
      }
    } else if (method === "space.create" && result?.spaceId) {
      const logicalSpaceId = this.#ensureLogicalSpaceId(result.spaceId);
      this.trackedSpaces.set(logicalSpaceId, {
        logicalSpaceId,
        name: result.name || params.name || "agent-space",
        authMode: result.authMode || params.authMode || "shared",
        viewport: params.viewport || undefined,
      });
    } else if (method === "space.close" && params?.spaceId) {
      const logicalSpaceId = params.spaceId;
      const backendSpaceId = this.logicalToBackendSpace.get(logicalSpaceId);
      this.trackedSpaces.delete(logicalSpaceId);
      this.logicalToBackendSpace.delete(logicalSpaceId);
      this.closedLogicalSpaces.add(logicalSpaceId);
      if (backendSpaceId) this.backendToLogicalSpace.delete(backendSpaceId);
      // 同步清理该 space 下的页面记录
      for (const [lpid, p] of this.trackedPages.entries()) {
        if (p.logicalSpaceId === logicalSpaceId) {
          const bpid = this.logicalToBackendPage.get(lpid);
          this.trackedPages.delete(lpid);
          this.logicalToBackendPage.delete(lpid);
          this.closedLogicalPages.add(lpid);
          if (bpid) this.backendToLogicalPage.delete(bpid);
        }
      }
    } else if (method === "page.open" && result?.pageId) {
      const logicalSpaceId =
        this.backendToLogicalSpace.get(result.spaceId) || params.spaceId;
      const logicalPageId = this.#ensureLogicalPageId(result.pageId);
      const ownerAgentId =
        result.assignedAgentId || session.agentRegistration?.agentId || null;
      this.trackedPages.set(logicalPageId, {
        logicalPageId,
        logicalSpaceId,
        url: result.url || params.url || "about:blank",
        viewport: result.viewport || params.viewport || { width: 1280, height: 720 },
        ownerAgentId,
      });
    } else if (method === "page.assign" && result?.pageId) {
      const logicalPageId = this.#ensureLogicalPageId(result.pageId);
      const pg = this.trackedPages.get(logicalPageId);
      if (pg) {
        pg.ownerAgentId = result.assignedAgentId || params.agentId || null;
      }
    } else if (method === "page.claim" && result?.assigned && result?.page?.pageId) {
      const logicalPageId = this.#ensureLogicalPageId(result.page.pageId);
      const pg = this.trackedPages.get(logicalPageId);
      const ownerAgentId =
        result.page.assignedAgentId || session.agentRegistration?.agentId || null;
      if (pg) {
        pg.ownerAgentId = ownerAgentId;
      } else {
        const logicalSpaceId = result.page.spaceId
          ? this.#ensureLogicalSpaceId(result.page.spaceId)
          : null;
        this.trackedPages.set(logicalPageId, {
          logicalPageId,
          logicalSpaceId,
          url: result.page.url || "about:blank",
          viewport: result.page.viewport || { width: 1280, height: 720 },
          ownerAgentId,
        });
      }
    } else if (method === "page.release" && params?.pageId) {
      const logicalPageId = params.pageId;
      const pg = this.trackedPages.get(logicalPageId);
      if (pg) {
        pg.ownerAgentId = result?.assignedAgentId || null;
      }
    } else if (method === "page.close" && params?.pageId) {
      const logicalPageId = params.pageId;
      const backendPageId = this.logicalToBackendPage.get(logicalPageId);
      this.trackedPages.delete(logicalPageId);
      this.logicalToBackendPage.delete(logicalPageId);
      this.closedLogicalPages.add(logicalPageId);
      if (backendPageId) this.backendToLogicalPage.delete(backendPageId);
    }
  }

  async #handleSwitchModeRpc(session, msg) {
    const targetMode = msg?.params?.mode;
    if (targetMode !== "headless" && targetMode !== "desktop") {
      sendFrameSafe(session.downstream, {
        id: msg.id,
        error: {
          code: "ERR_INVALID_PARAMS",
          message: `Invalid target mode: ${targetMode}`,
        },
      });
      return;
    }

    if (this.state === "SWITCHING") {
      sendFrameSafe(session.downstream, {
        id: msg.id,
        error: {
          code: "ERR_INTERNAL",
          message: "Concurrent broker.switchMode rejected while SWITCHING",
        },
      });
      return;
    }

    if (this.state === "FAILED" || this.state === "STOPPED") {
      sendFrameSafe(session.downstream, {
        id: msg.id,
        error: {
          code: "ERR_INTERNAL",
          message: `Cannot switch mode while broker is ${this.state}`,
        },
      });
      return;
    }

    if (this.backendManager.mode === targetMode) {
      sendFrameSafe(session.downstream, {
        id: msg.id,
        result: {
          switched: false,
          previousMode: targetMode,
          mode: targetMode,
          displayBackend: this.backendManager.displayBackend,
          durationMs: 0,
        },
      });
      return;
    }

    try {
      const result = await this.switchMode(targetMode);
      sendFrameSafe(session.downstream, { id: msg.id, result });
    } catch (err) {
      sendFrameSafe(session.downstream, {
        id: msg.id,
        error: {
          code: "ERR_INTERNAL",
          message: err?.message || String(err),
        },
      });
    }
  }

  async #drainInFlightRequests() {
    const deadline = Date.now() + this.inFlightDrainTimeoutMs;
    while (Date.now() < deadline) {
      let totalPending = 0;
      for (const s of this.sessions.values()) {
        if (!s.closed) totalPending += s.pending.size;
      }
      if (totalPending === 0) return;
      await sleep(25);
    }
  }

  /**
   * 为单个会话重连上游并重放 agent.register（单会话故障隔离）。
   */
  async #reconnectSession(s) {
    if (s.closed) return { ok: true };
    try {
      const attached = await this.#attachUpstream(s);
      if (!attached || s.closed) return { ok: false, reason: "attach_superseded" };
      if (s.agentRegistration) {
        await this.#sendInternalUpstreamRpc(s, "agent.register", {
          agentId: s.agentRegistration.agentId,
          agentName: s.agentRegistration.agentName,
          clientType: s.agentRegistration.clientType,
          leaseTtlMs: s.agentRegistration.leaseTtlMs,
        });
      }
      return { ok: true };
    } catch (err) {
      return { ok: false, reason: err?.message || String(err) };
    }
  }

  /**
   * 在新启动（或回滚启动）的后端上重连控制端、会话、Spaces、Pages、快照与 Agent 独占租约。
   */
  async #rebuildOnCurrentBackend(spaceCookies, snapshots) {
    const warnings = [];

    // 6. 重连内部控制上游
    await this.#connectControlClient();

    // 7. 重建 1:1 下游 -> 上游连接，并重放 agent.register（单会话隔离）
    const activeAgentIds = new Set();
    let failedSessions = 0;
    for (const s of this.sessions.values()) {
      if (s.closed) continue;
      const res = await this.#reconnectSession(s);
      if (!res.ok) {
        failedSessions++;
        warnings.push(`session ${s.id} reconnect failed: ${res.reason}`);
      } else if (s.agentRegistration?.agentId) {
        activeAgentIds.add(s.agentRegistration.agentId);
      }
    }

    // 8. 重建 spaces 与 pages，更新双向映射并并发注入快照
    this.logicalToBackendSpace.clear();
    this.backendToLogicalSpace.clear();
    this.logicalToBackendPage.clear();
    this.backendToLogicalPage.clear();

    let restoredSpaces = 0;
    for (const [logicalSpaceId, spMeta] of this.trackedSpaces.entries()) {
      try {
        const created = await this.controlClient.call("space.create", {
          name: spMeta.name,
          authMode: spMeta.authMode,
          ...(spMeta.viewport ? { viewport: spMeta.viewport } : {}),
          fromHost: true,
        });
        this.#registerSpaceMapping(logicalSpaceId, created.spaceId);
        restoredSpaces++;
      } catch (err) {
        warnings.push(
          `space ${logicalSpaceId} recreate failed: ${err?.message || String(err)}`
        );
      }
    }

    // 先为所有追踪页面打开空白页，并记录每个 Space 的首个后端页用于 Space 级 Cookie 注入
    const openedPages = []; // { logicalPageId, pgMeta, newBackendPageId, snap, viewport }
    const spaceRepBackendPage = new Map(); // logicalSpaceId -> newBackendPageId

    for (const [logicalPageId, pgMeta] of this.trackedPages.entries()) {
      const newBackendSpaceId = this.logicalToBackendSpace.get(pgMeta.logicalSpaceId);
      if (!newBackendSpaceId) {
        warnings.push(`page ${logicalPageId} skipped: missing recreated space`);
        continue;
      }

      const snap = snapshots.get(logicalPageId);
      const viewport = snap?.viewport || pgMeta.viewport || { width: 1280, height: 720 };

      try {
        const opened = await this.controlClient.call("page.open", {
          spaceId: newBackendSpaceId,
          url: "about:blank",
          viewport,
          fromHost: true,
        });
        this.#registerPageMapping(logicalPageId, opened.pageId);
        if (!spaceRepBackendPage.has(pgMeta.logicalSpaceId)) {
          spaceRepBackendPage.set(pgMeta.logicalSpaceId, opened.pageId);
        }
        openedPages.push({
          logicalPageId,
          pgMeta,
          newBackendPageId: opened.pageId,
          snap,
          viewport,
        });
      } catch (err) {
        warnings.push(
          `page ${logicalPageId} open failed: ${err?.message || String(err)}`
        );
      }
    }

    // 按 Space 去重并发注入 Cookies（每个 Space 仅注入一次）
    await Promise.allSettled(
      Array.from(spaceRepBackendPage.entries()).map(
        async ([logicalSpaceId, repBackendPageId]) => {
          const cookies = spaceCookies.get(logicalSpaceId);
          if (Array.isArray(cookies) && cookies.length > 0) {
            try {
              await restoreSpaceCookies(this.controlClient, repBackendPageId, cookies);
            } catch (err) {
              warnings.push(
                `space ${logicalSpaceId} cookie restore failed: ${err?.message || String(err)}`
              );
            }
          }
        }
      )
    );

    // 并发恢复所有页面快照（单页 try/catch 隔离；失败时降级导航到 pgMeta.url）并恢复 ownerAgentId 租约
    const pageRestoreResults = [];
    let restoredPages = 0;

    await Promise.allSettled(
      openedPages.map(async ({ logicalPageId, pgMeta, newBackendPageId, snap, viewport }) => {
        let restoreStatus = {
          logicalPageId,
          mode: "none",
          ok: true,
          fallbackNavigated: false,
        };

        if (snap) {
          try {
            const info = await restorePageSnapshot(
              this.controlClient,
              newBackendPageId,
              snap,
              { injectCookies: false }
            );
            pgMeta.url = snap.url || pgMeta.url;
            pgMeta.viewport = viewport;
            restoreStatus = {
              logicalPageId,
              mode: "snapshot",
              ok: !info.timedOut,
              timedOut: info.timedOut,
              sessionStorageMode: info.sessionStorageMode,
              fallbackNavigated: false,
            };
            if (info.timedOut) {
              warnings.push(`page ${logicalPageId} restore load timed out`);
            }
          } catch (err) {
            warnings.push(
              `page ${logicalPageId} snapshot restore failed (${err?.message || String(err)}), falling back to navigate`
            );
            // 降级直接导航到已知 URL
            if (pgMeta.url && pgMeta.url !== "about:blank") {
              try {
                await this.controlClient.call("cdp.send", {
                  pageId: newBackendPageId,
                  cdpMethod: "Page.navigate",
                  cdpParams: { url: pgMeta.url },
                  fromHost: true,
                });
                restoreStatus = {
                  logicalPageId,
                  mode: "fallback_navigate",
                  ok: false,
                  fallbackNavigated: true,
                  error: err?.message || String(err),
                };
              } catch (navErr) {
                restoreStatus = {
                  logicalPageId,
                  mode: "failed",
                  ok: false,
                  fallbackNavigated: false,
                  error: navErr?.message || String(navErr),
                };
              }
            }
          }
        } else if (pgMeta.url && pgMeta.url !== "about:blank") {
          try {
            await this.controlClient.call("cdp.send", {
              pageId: newBackendPageId,
              cdpMethod: "Page.navigate",
              cdpParams: { url: pgMeta.url },
              fromHost: true,
            });
            restoreStatus = {
              logicalPageId,
              mode: "url_only",
              ok: true,
              fallbackNavigated: false,
            };
          } catch (err) {
            warnings.push(
              `page ${logicalPageId} url navigate failed: ${err?.message || String(err)}`
            );
          }
        }

        // 恢复页面独占 Agent 租约（ownerAgentId）
        if (pgMeta.ownerAgentId) {
          try {
            await this.controlClient.call("page.assign", {
              pageId: newBackendPageId,
              agentId: pgMeta.ownerAgentId,
              fromHost: true,
            });
            restoreStatus.ownerAgentId = pgMeta.ownerAgentId;
          } catch (err) {
            warnings.push(
              `page ${logicalPageId} owner assign (${pgMeta.ownerAgentId}) failed: ${err?.message || String(err)}`
            );
          }
        }

        pageRestoreResults.push(restoreStatus);
        restoredPages++;
      })
    );

    // 二次扫描：修复步骤 7–8 期间新连入的客户端尚未 attach 上游的竞态
    for (const s of this.sessions.values()) {
      if (!s.closed && !s.upstream) {
        const res = await this.#reconnectSession(s);
        if (!res.ok) {
          failedSessions++;
          warnings.push(`late session ${s.id} reconnect failed: ${res.reason}`);
        }
      }
    }

    return {
      restoredSpaces,
      restoredPages,
      failedSessions,
      pageRestoreResults,
      warnings,
    };
  }

  async switchMode(targetMode) {
    if (this.state === "SWITCHING") {
      throw new Error("Already SWITCHING");
    }
    const previousMode = this.backendManager.mode;
    const t0 = Date.now();
    this.state = "SWITCHING";

    // 1. 等待在途 RPC 排空（上限 inFlightDrainTimeoutMs）
    await this.#drainInFlightRequests();

    // 2. 按 Space 去重并发采集 Cookies，再并发采集所有追踪页面的 DOM 状态快照
    const spaceRepOldPage = new Map(); // logicalSpaceId -> oldBackendPageId
    for (const [logicalPageId, pgMeta] of this.trackedPages.entries()) {
      const oldBackendPageId = this.logicalToBackendPage.get(logicalPageId);
      if (oldBackendPageId && !spaceRepOldPage.has(pgMeta.logicalSpaceId)) {
        spaceRepOldPage.set(pgMeta.logicalSpaceId, oldBackendPageId);
      }
    }

    const spaceCookies = new Map(); // logicalSpaceId -> cookies[]
    await Promise.allSettled(
      Array.from(spaceRepOldPage.entries()).map(
        async ([logicalSpaceId, oldBackendPageId]) => {
          try {
            const cookies = await captureSpaceCookies(
              this.controlClient,
              oldBackendPageId
            );
            spaceCookies.set(logicalSpaceId, cookies);
          } catch {}
        }
      )
    );

    const snapshots = new Map(); // logicalPageId -> snapshot
    await Promise.allSettled(
      Array.from(this.trackedPages.entries()).map(async ([logicalPageId]) => {
        const backendPageId = this.logicalToBackendPage.get(logicalPageId);
        if (!backendPageId) return;
        try {
          const snap = await capturePageSnapshot(this.controlClient, backendPageId, {
            includeCookies: false,
          });
          snapshots.set(logicalPageId, snap);
        } catch {}
      })
    );

    // 3. 销毁旧上游前先清空残留 pending（排空超时保护），绝对保持下游连接不断开
    for (const s of this.sessions.values()) {
      if (s.pending.size > 0) {
        this.#failPendingRequests(
          s,
          "ERR_INTERNAL",
          "In-flight request aborted during backend switch drain timeout"
        );
      }
      if (s.upstream) {
        const up = s.upstream;
        s.attachGeneration++;
        s.upstream = null;
        try {
          up.destroy();
        } catch {}
      }
    }
    if (this.controlClient) {
      try {
        await this.controlClient.close();
      } catch {}
      this.controlClient = null;
    }

    // 4. 优雅停止旧后端（保证 SQLite/LevelDB 刷盘）
    await this.backendManager.stop();

    // 5. 启动目标后端；若失败则尝试回滚重启 previousMode
    let launchInfo;
    try {
      launchInfo = await this.backendManager.start(targetMode);
    } catch (startErr) {
      if (previousMode) {
        let rolledBack = false;
        try {
          await this.backendManager.start(previousMode);
          const rb = await this.#rebuildOnCurrentBackend(spaceCookies, snapshots);
          this.state = rb.warnings.length > 0 ? "DEGRADED" : "READY";
          for (const s of this.sessions.values()) {
            if (!s.closed) this.#flushSessionBuffer(s);
          }
          rolledBack = true;
        } catch (rollbackErr) {
          this.state = "FAILED";
          for (const s of this.sessions.values()) {
            if (!s.closed) {
              this.#failPendingRequests(
                s,
                "ERR_INTERNAL",
                "Backend switch and rollback both failed"
              );
              this.#failBufferedRequests(
                s,
                "ERR_INTERNAL",
                "Backend switch and rollback both failed"
              );
            }
          }
          throw new Error(
            `Target backend (${targetMode}) failed (${startErr.message}) and rollback to ${previousMode} failed (${rollbackErr.message})`
          );
        }
        if (rolledBack) {
          throw new Error(
            `Target backend (${targetMode}) failed to start (${startErr.message}); rolled back to ${previousMode}`
          );
        }
      } else {
        this.state = "FAILED";
        for (const s of this.sessions.values()) {
          if (!s.closed) {
            this.#failBufferedRequests(
              s,
              "ERR_INTERNAL",
              "Backend failed to start"
            );
          }
        }
        throw startErr;
      }
    }

    // 6-8. 重连控制端、会话、Spaces/Pages、快照与租约
    try {
      const rebuilt = await this.#rebuildOnCurrentBackend(spaceCookies, snapshots);

      // 9. 回到 READY / DEGRADED 并按 FIFO 刷新每个活跃会话的缓冲请求
      this.state = rebuilt.warnings.length > 0 ? "DEGRADED" : "READY";
      this.switchCount++;

      for (const s of this.sessions.values()) {
        if (!s.closed) {
          this.#flushSessionBuffer(s);
        }
      }

      return {
        switched: true,
        previousMode,
        mode: targetMode,
        displayBackend: launchInfo.displayBackend,
        durationMs: Date.now() - t0,
        restoredSpaces: rebuilt.restoredSpaces,
        restoredPages: rebuilt.restoredPages,
        failedSessions: rebuilt.failedSessions,
        degraded: rebuilt.warnings.length > 0,
        warnings: rebuilt.warnings,
        pageRestoreResults: rebuilt.pageRestoreResults,
      };
    } catch (err) {
      this.state = "FAILED";
      for (const s of this.sessions.values()) {
        if (!s.closed) {
          this.#failPendingRequests(
            s,
            "ERR_INTERNAL",
            `Backend rebuild failed: ${err?.message || String(err)}`
          );
          this.#failBufferedRequests(
            s,
            "ERR_INTERNAL",
            `Backend rebuild failed: ${err?.message || String(err)}`
          );
        }
      }
      throw err;
    }
  }
}
