import assert from "node:assert/strict";
import { EventEmitter } from "node:events";
import test from "node:test";
import { runInNewContext } from "node:vm";
import { diagnoseTool } from "../../clients/mcp-server/diagnose.mjs";

// Execute the actual sampling expression (no network, timers or personal pages).
function fixture() {
  const c = Object.assign(new EventEmitter(), {
    url: "https://example.test/read?session=PRIVATE#x",
    owner: "agent", loader: "doc", policy: "full", state: "AGENT_RUNNING",
    listeners: new Map(), commands: [], inputs: [], resources: [],
  });
  c.call = async (method) => {
    if (method === "page.list") return { pages: [{
      pageId: "p", spaceId: "s", assignedAgentId: c.owner, url: c.url,
    }] };
    if (method === "space.list") return { spaces: [{
      spaceId: "s", controlState: c.state, writePolicy: c.policy,
    }] };
    assert.equal(method, "page.snapshot");
    return { builtinReadOnly: true, url: c.url, elements: [] };
  };
  c.sendCdp = async (pageId, method, params) => {
    assert.equal(pageId, "p");
    if (method === "Page.getFrameTree") return { frameTree: {
      frame: { id: "f", loaderId: c.loader, url: c.url },
    } };
    c.commands.push(method);
    assert.equal(method, "Runtime.evaluate");
    assert.equal(params.returnByValue, true);
    assert.equal(params.awaitPromise, true);
    assert.doesNotMatch(params.expression, /PRIVATE/);
    const window = {
      addEventListener(type, cb) { c.listeners.set(type, cb); },
      removeEventListener(type, cb) {
        if (c.listeners.get(type) === cb) c.listeners.delete(type);
      },
    };
    const performance = {
      getEntriesByType(type) {
        if (type === "resource") return c.resources;
        if (type === "navigation") return [{ responseStatus: 200, responseStart: 930, startTime: 0, domContentLoadedEventEnd: 1340, loadEventEnd: 0 }];
        if (type === "paint") return [{ name: "first-contentful-paint", startTime: 2750 }];
        return [];
      },
    };
    const document = {
      querySelector() { return c.sensitive ? {} : null; },
      querySelectorAll() { return c.inputs; },
    };
    const setTimeout = (callback, ms) => {
      c.duration = ms;
      c.during?.();
      callback();
    };
    const value = await runInNewContext(params.expression,
      { window, document, performance, setTimeout, PerformanceObserver: c.Observer });
    c.after?.();
    return { result: { value: c.tamper?.(value) ?? value } };
  };
  return c;
}
const invoke = (c, sampleMs) => diagnoseTool.invoke(c, { pageId: "p", sampleMs });

test("diagnostics report evidence without disclosing URLs, console text or error details", async () => {
  const c = fixture();
  c.resources = [
    { initiatorType: "fetch", name: "https://api.test/account?token=PRIVATE", responseStatus: 503, duration: 2211.4 },
    { initiatorType: "img", name: "https://third.test/PRIVATE", responseStatus: 0, duration: 45 },
    { initiatorType: "PRIVATE", responseStatus: 404, duration: 33 },
  ];
  c.during = () => {
    c.listeners.get("error")({ target: { tagName: "IMG" }, message: "PRIVATE" });
    c.listeners.get("error")({ message: "PRIVATE", lineno: 23, error: { name: "TypeError" } });
    c.listeners.get("unhandledrejection")({ reason: "PRIVATE" });
    c.listeners.get("securitypolicyviolation")({ blockedURI: "PRIVATE" });
  };
  const r = await invoke(c, 250);
  assert.equal(c.duration, 250);
  assert.deepEqual(c.commands, ["Runtime.evaluate"]);
  assert.equal(c.listeners.size, 0);
  assert.equal(r.untrusted, true);
  assert.equal(r.performance.navigationStatus, 200);
  assert.equal(r.performance.loadMs, null);
  assert.equal(r.performance.ttfbMs, 930);
  assert.equal(r.network.resourceCount, 3);
  assert.equal(r.network.httpErrors, 2);
  assert.equal(r.network.unknownStatus, 1);
  assert.equal(r.network.slowResources, 1);
  assert.equal(r.errors.script, 1);
  assert.equal(r.errors.resource, 1);
  assert.equal(r.errors.unhandledRejection, 1);
  assert.equal(r.errors.csp, 1);
  assert.ok(r.findings.length >= 3);
  assert.doesNotMatch(JSON.stringify(r), /PRIVATE|api\.test|third\.test/);
});

test("zero duration has no live observations and unknown HTTP status is not a failure", async () => {
  const c = fixture();
  c.resources = [{ responseStatus: 0, duration: 1, initiatorType: "script" }];
  const result = await invoke(c, 0);
  assert.equal(c.duration, undefined);
  assert.equal(result.network.httpErrors, 0);
  assert.equal(result.network.unknownStatus, 1);
  assert.equal(result.errors, null);
  assert.equal(result.performance.longTasks, null);
  assert.ok(result.limitations.length > 0);
});

test("diagnostics discard navigation, reassignment, lost permission and sensitive forms", async () => {
  for (const change of [
    c => c.loader = "new",
    c => c.owner = "new",
    c => c.state = "USER_ACTIVE",
    c => c.sensitive = true,
    c => c.inputs = [{ type: "password" }],
  ]) {
    const c = fixture();
    c.during = () => change(c);
    await assert.rejects(() => invoke(c, 1));
    assert.equal(c.listeners.size, 0);
  }
  for (const change of [
    c => c.policy = "read_only",
    c => c.url = "https://accounts.google.com/",
    c => c.state = "USER_ACTIVE",
    c => c.owner = "",
  ]) {
    const c = fixture();
    change(c);
    await assert.rejects(() => invoke(c, 0));
    assert.deepEqual(c.commands, []);
  }
});

test("diagnostics validate duration before CDP and distrust forged page results", async () => {
  for (const duration of [-1, 3001, "500", 1.5, null]) {
    const c = fixture();
    await assert.rejects(() => invoke(c, duration));
    assert.deepEqual(c.commands, []);
  }
  const c = fixture();
  c.resources = Array.from({length: 700}, () => ({
    responseStatus: 502, duration: 1100, initiatorType: "PRIVATE",
  }));
  c.tamper = value => ({ ...value, source: "PRIVATE", findings: ["PRIVATE"] });
  const report = await invoke(c, 0);
  assert.doesNotMatch(JSON.stringify(report), /PRIVATE/);
  assert.ok(JSON.stringify(report).length < 6000);
  assert.equal(report.network.truncated, true);
});

test("diagnostics count queued long tasks and always release listeners and observer", async () => {
  for (const shouldFail of [false, true]) {
    const c = fixture();
    let disconnected = 0;
    c.Observer = class {
      static supportedEntryTypes = ["longtask"];
      constructor(notify) { this.notify = notify; }
      observe({ type }) {
        assert.equal(type, "longtask");
        this.notify({ getEntries: () => [{ duration: 62 }] });
      }
      takeRecords() { return [{ duration: 110 }]; }
      disconnect() { disconnected++; }
    };
    if (shouldFail) {
      c.during = () => { throw new Error("unexpected timer error"); };
      await assert.rejects(() => invoke(c), /timer error/);
    } else {
      const r = await invoke(c);
      assert.equal(c.duration, 600);
      assert.deepEqual(r.performance.longTasks, { count: 2, maxMs: 110 });
    }
    assert.equal(c.listeners.size, 0);
    assert.equal(disconnected, 1);
  }
});

test("diagnostics decline pre-existing sensitive form and foreign pages before sampling", async () => {
  const c = fixture();
  c.sensitive = true;
  await assert.rejects(() => invoke(c), /sensitive/i);
  assert.equal(c.duration, undefined);
  assert.equal(c.listeners.size, 0);
  const other = fixture();
  other.capabilities = async () => ({ features: [] });
  await assert.rejects(() => invoke(other));
  assert.deepEqual(other.commands, []);
  await assert.rejects(() => diagnoseTool.invoke(fixture(), { pageId: "personal-tab" }));
});
