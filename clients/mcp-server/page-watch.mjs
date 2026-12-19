import { createHash } from "node:crypto";
import { publicSource } from "./observe.mjs";

const PREFIX = "gador://changes/";
const PAGE = /^[A-Za-z0-9_-]{1,128}$/;
const MAX_PAGES = 8;
const HISTORY = 32;
const INTERVAL = 500;
const IDLE = 90_000;

function invalid(message = "Page watch unavailable. Check the assignment and start again.") {
  throw Object.assign(new Error(message), { code: "ERR_INVALID_PARAMS", rpcCode: -32602 });
}

export function watchPageId(uri) {
  if (typeof uri !== "string" || !uri.startsWith(PREFIX)) invalid();
  const id = uri.slice(PREFIX.length);
  if (!PAGE.test(id)) invalid();
  return id;
}

export const watchTool = {
  name: "browser_watch",
  description: "Watch your own assigned page. Start before an action, then wait with after=seq for changes or timeout. Stop when done. Returns metadata only. Use browser_observe to read allowed content. Never use on sensitive pages.",
  inputSchema: {
    type: "object", required: ["pageId", "action"], additionalProperties: false,
    properties: {
      pageId: { type: "string" },
      action: { enum: ["start", "wait", "stop"], type: "string" },
      after: { type: "integer", minimum: 0 },
      timeoutMs: { type: "integer", minimum: 0, maximum: 30000, default: 10000 },
    },
  },
  invoke: (_, args, ctx) => ctx.watches.call(args),
};

// Per MCP session. Only sequence numbers, allowlisted event names and a
// content digest survive each sample. No page or DevTools payload is relayed.
export class PageWatches {
  #pages = new Map();
  #client;
  #agent;
  #notify;

  constructor(client, agent, notify) {
    this.#client = client;
    this.#agent = agent;
    this.#notify = notify;
    client.on("event", ({ event, params }) => this.#event(event, params || {}));
    client.on("close", () => this.clear("disconnected"));
  }

  #event(event, params) {
    if (event === "takeover.changed") {
      for (const w of this.#pages.values()) {
        if (w.spaceId === params.spaceId && params.controlState !== "AGENT_RUNNING")
          this.#record(w, "takeover.changed", true);
      }
      return;
    }
    const w = this.#pages.get(params.pageId);
    if (!w?.active) return;
    if (event === "page.closed" || event === "agent.leaseReleased") {
      this.#record(w, event, true);
    } else if (event === "page.changed" && ["navigation", "loaded", "title"].includes(params.kind)) {
      this.#record(w, params.kind);
    } else if (["dialog.opened", "dialog.closed", "navigation.approvalRequired",
                "navigation.approvalResolved"].includes(event)) {
      if (event.startsWith("dialog.")) w.dialog = event === "dialog.opened";
      this.#record(w, event);
    }
  }

  #record(w, kind, end = false) {
    if (!w.active) return;
    if (end) {
      w.active = false;
      clearTimeout(w.sample);
      w.digest = null;
    }
    w.events.push({ seq: ++w.seq, kind });
    if (w.events.length > HISTORY) w.events.shift();
    w.wake?.();
    if (w.subscribed && !w.notice) {
      w.notice = setTimeout(() => {
        w.notice = null;
        if (w.subscribed) this.#notify(PREFIX + w.pageId);
      }, 50);
    }
    if (end) this.#expire(w);
  }

  #expire(w) {
    clearTimeout(w.expiry);
    if (!w.active || !w.subscribed)
      w.expiry = setTimeout(() => this.#remove(w), IDLE).unref();
  }

  #remove(w, reason = "stopped") {
    w.subscribed = false;
    this.#record(w, reason, true);
    clearTimeout(w.notice);
    clearTimeout(w.expiry);
    this.#pages.delete(w.pageId);
  }

  clear(reason) {
    for (const w of this.#pages.values()) this.#remove(w, reason);
  }

  async #inspect(w, initial = false) {
    let page;
    // Freshly opened pages may still show about:blank before the first commit.
    const deadline = Date.now() + 2000;
    do {
      if (!w.active) invalid();
      const { pages } = await this.#client.listPages();
      page = pages.find(p => p.pageId === w.pageId);
      if (!initial || page?.url !== "about:blank" || page.assignedAgentId !== w.owner ||
          Date.now() >= deadline) break;
      await new Promise(resolve => setTimeout(resolve, 80));
    } while (true);
    if (!w.active || !w.owner || this.#agent() !== w.owner ||
        page?.assignedAgentId !== w.owner || !page.spaceId ||
        (w.spaceId && page.spaceId !== w.spaceId)) invalid();
    publicSource(page.url);
    w.spaceId = page.spaceId;
    w.dialog = page.hasOpenDialog;
    // A modal dialog can suspend renderer execution. Keep consuming native
    // events but never queue a snapshot behind the modal loop.
    if (w.dialog) {
      if (initial) this.#record(w, "dialog.opened");
      return;
    }
    const snap = await this.#client.call("page.snapshot", {
      pageId: w.pageId, maxTextChars: 4000, maxElements: 60, requireAssigned: true,
    }, 3500);
    if (!w.active || this.#agent() !== w.owner || !snap.builtinReadOnly ||
        snap.elements.some(el => el.type === "password")) invalid();
    publicSource(snap.url);
    const digest = createHash("sha256").update(JSON.stringify([
      snap.textExcerpt, snap.elements.map(el => [
        el.tag, el.type, el.ariaLabel, ["a", "button"].includes(el.tag) ? el.text : "",
      ]),
    ])).digest("hex");
    if (w.digest && digest !== w.digest) this.#record(w, "content");
    w.digest = digest;
  }

  #schedule(w) {
    if (!w.active) return;
    w.sample = setTimeout(async () => {
      try {
        await this.#inspect(w);
        this.#schedule(w);
      } catch {
        this.#record(w, "unavailable", true);
      }
    }, INTERVAL).unref();
  }

  async start(pageId, subscription = false) {
    if (typeof pageId !== "string" || !PAGE.test(pageId)) invalid();
    let w = this.#pages.get(pageId);
    if (w && !w.active) this.#remove(w);
    if (!w?.active) {
      if (this.#pages.size >= MAX_PAGES) invalid("Stop another page watch first.");
      w = { pageId, owner: this.#agent(), seq: 0, active: true, events: [] };
      this.#pages.set(pageId, w);
      w.ready = (async () => {
        const caps = await this.#client.capabilities();
        if (!w.active || !caps.features.includes("owner-only-page-events")) invalid();
        await this.#inspect(w, true);
        this.#schedule(w);
      })().catch(() => {
        if (this.#pages.get(pageId) === w) this.#remove(w);
        invalid();
      });
    }
    await w.ready;
    if (!w.active || this.#agent() !== w.owner) invalid();
    if (subscription) w.subscribed = true;
    else w.tool = true;
    this.#expire(w);
    return this.#result(w, 0);
  }

  #result(w, after) {
    return { pageId: w.pageId, active: w.active, seq: w.seq,
      missed: after < w.seq - w.events.length,
      events: w.events.filter(e => e.seq > after) };
  }

  read(pageId) {
    const w = this.#pages.get(pageId);
    if (!w?.subscribed) invalid();
    return this.#result(w, 0);
  }

  unsubscribe(pageId) {
    const w = this.#pages.get(pageId);
    if (!w) return;
    w.subscribed = false;
    clearTimeout(w.notice);
    w.notice = null;
    if (!w.tool) this.#remove(w);
    else this.#expire(w);
  }

  async call({ action, pageId, after, timeoutMs = 10000 }) {
    if (action === "start") return this.start(pageId);
    const w = this.#pages.get(pageId);
    if (!w?.tool) invalid();
    if (action === "stop") {
      w.tool = false;
      if (!w.subscribed) this.#remove(w);
      else w.wake?.();
      return { pageId, stopped: true };
    }
    if (action !== "wait" || w.wake || !Number.isSafeInteger(after) ||
        after < 0 || after > w.seq || !Number.isInteger(timeoutMs) ||
        timeoutMs < 0 || timeoutMs > 30000) invalid("Invalid cursor, timeout, or concurrent wait.");
    this.#expire(w);
    if (w.active && after === w.seq && timeoutMs) {
      await new Promise(resolve => {
        const timer = setTimeout(() => w.wake(), timeoutMs);
        w.wake = () => { clearTimeout(timer); w.wake = null; resolve(); };
      });
    }
    return { ...this.#result(w, after), timedOut: w.active && after === w.seq };
  }
}
