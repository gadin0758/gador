// 回归测试：扩展脚本的内存 / Service Worker 休眠行为。
//
// 背景（已核实的根因）：
//   * modules/privacy-shield/extension/background.js 与 clients/extension/background.js
//     用 `setInterval(sync, 1800)` 常驻轮询本机 43118 控制桥。守护模式下桥不存在，
//     Service Worker 永不休眠且每 1.8 秒失败一次，42 分钟内存涨约 18 MB。
//   * applyPrivacyShieldRules 在判重之前无条件 chrome.storage.local.set，
//     配置没变也会触发存储写入与所有页面的 storage.onChanged。
//   * content.js 在每个顶层页面无条件挂载带 CSS 动画的 Shadow DOM。
//
// 做法：用 node:vm + 桩 chrome / fetch + 可控时钟加载真实脚本（不改生产代码），
// 断言：
//   a. 桥不可达时只靠 alarms（30 秒）驱动，无存活 setInterval；
//   b. 桥可达时恢复 1.8 秒快速轮询，桥消失后立即停止；
//   c. 配置未变时不重复写 chrome.storage.local，变化时只写一次；
//   d. content.js 空闲时不创建 Shadow DOM 宿主，收到活跃状态后才创建；
//   e. 桥"挂起"（端口被占但不响应）时轮询不堆积：上一次请求未结束时本次直接跳过；
//   f. 每次 fetch 都带 < 1800ms 的 AbortSignal 超时，挂起超时后停止快速轮询；
//   g. storage / DNR 下发报错不停快速轮询，且不记为已应用（下次轮询重试）；
//   h. SW 重启（重新执行脚本）后配置未变不再写 storage，只在 onInstalled 强制重下发 DNR。

import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import test from "node:test";
import vm from "node:vm";
import { fileURLToPath } from "node:url";

const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../..");
const PRIVACY_BG_PATH = path.join(REPO_ROOT, "modules", "privacy-shield", "extension", "background.js");
const CLIENT_BG_PATH = path.join(REPO_ROOT, "clients", "extension", "background.js");
const CLIENT_CONTENT_PATH = path.join(REPO_ROOT, "clients", "extension", "content.js");

const readSource = (file) => fs.readFileSync(file, "utf8");

// 冲刷微任务 / 立即任务队列，让脚本里的 async 链跑完（不影响脚本自己的可控时钟）。
async function flush(rounds = 20) {
  for (let i = 0; i < rounds; i += 1) {
    await new Promise((resolve) => setImmediate(resolve));
  }
}

// ---------------------------------------------------------------------------
// background.js 桩环境
// ---------------------------------------------------------------------------
function createBackgroundHarness({ file, fetchImpl, storage = {} }) {
  const source = readSource(file);
  const requests = [];
  const fetchInits = [];
  const requestedTimeouts = [];
  const timers = new Map();
  const alarmListeners = [];
  const installedListeners = [];
  const alarmsCreated = [];
  const storageSets = [];
  const dnrUpdates = [];
  let onMessage;
  let nextTimerId = 1;
  let now = 0;

  const chrome = {
    runtime: {
      onStartup: { addListener: () => {} },
      onInstalled: { addListener: (fn) => installedListeners.push(fn) },
      onMessage: { addListener: (fn) => { onMessage = fn; } },
      sendMessage: async () => ({}),
    },
    action: {
      setBadgeText: () => {},
      setBadgeBackgroundColor: () => {},
    },
    tabs: {
      query: async () => [],
      sendMessage: async () => ({}),
      update: async () => ({}),
      create: () => {},
    },
    windows: { create: async () => ({}) },
    alarms: {
      create: (name, info) => {
        alarmsCreated.push({ name, ...(info || {}) });
      },
      onAlarm: { addListener: (fn) => alarmListeners.push(fn) },
    },
    storage: {
      local: {
        // 模拟真实的持久化 storage：set 会合并进 storage 对象，
        // 因此可以用同一个 storage 对象模拟 Service Worker 重启。
        get: async (key) => {
          if (typeof key === "string") return key in storage ? { [key]: storage[key] } : {};
          return { ...storage };
        },
        set: async (values) => {
          storageSets.push(values);
          Object.assign(storage, values);
        },
      },
    },
    declarativeNetRequest: {
      updateDynamicRules: async (arg) => {
        dnrUpdates.push(arg);
      },
    },
  };

  const sandbox = {
    chrome,
    console,
    // 记录脚本请求的超时时长，并返回真实的 AbortSignal（按真实时间触发 abort）。
    AbortSignal: {
      timeout: (ms) => {
        requestedTimeouts.push(ms);
        return AbortSignal.timeout(ms);
      },
    },
    fetch: (url, init) => {
      const href = String(url);
      requests.push(href);
      fetchInits.push(init);
      return fetchImpl(href, init);
    },
    setInterval: (fn, ms) => {
      const id = nextTimerId++;
      timers.set(id, { id, fn, ms, type: "interval", due: now + ms });
      return id;
    },
    clearInterval: (id) => {
      timers.delete(id);
    },
    setTimeout: (fn, ms) => {
      const id = nextTimerId++;
      timers.set(id, { id, fn, ms, type: "timeout", due: now + ms });
      return id;
    },
    clearTimeout: (id) => {
      timers.delete(id);
    },
  };

  const context = vm.createContext(sandbox);
  vm.runInContext(source, context, { filename: file });

  const liveIntervals = () => [...timers.values()].filter((t) => t.type === "interval");

  function fireAlarm(name) {
    for (const fn of alarmListeners) fn({ name });
  }

  function fireInstalled(reason = "install") {
    for (const fn of installedListeners) fn({ reason });
  }

  // 只推进可控时钟：不会自动触发 chrome.alarms（由测试显式 fireAlarm）。
  async function advance(ms) {
    const target = now + ms;
    for (let guard = 0; guard < 5000; guard += 1) {
      let next = null;
      for (const t of timers.values()) {
        if (t.due > target) continue;
        if (!next || t.due < next.due || (t.due === next.due && t.id < next.id)) next = t;
      }
      if (!next) break;
      now = next.due;
      if (next.type === "interval") next.due += next.ms;
      else timers.delete(next.id);
      next.fn();
      await flush();
    }
    now = target;
  }

  return {
    chrome,
    context,
    requests,
    fetchInits,
    requestedTimeouts,
    timers,
    alarmsCreated,
    storageSets,
    dnrUpdates,
    liveIntervals,
    fireAlarm,
    send: (type) => new Promise((resolve) => onMessage({ type }, {}, resolve)),
    fireInstalled,
    advance,
    storage,
  };
}

const FAST_POLL_MS = 1800;

function assertFetchTimeouts(h) {
  assert.ok(h.requestedTimeouts.length > 0, "每次 fetch 都必须调用 AbortSignal.timeout");
  for (const ms of h.requestedTimeouts) {
    assert.ok(ms > 0 && ms < FAST_POLL_MS, `fetch 超时必须小于 ${FAST_POLL_MS}ms，实际 ${ms}ms`);
  }
  assert.equal(h.fetchInits.length, h.requests.length);
  for (const init of h.fetchInits) {
    assert.ok(init?.signal instanceof AbortSignal, "fetch 必须带 signal");
  }
}

const BACKGROUNDS = [
  {
    name: "modules/privacy-shield/extension/background.js",
    file: PRIVACY_BG_PATH,
    alarmName: "gador-privacy-poll",
    okPayload: () => ({ moduleEnabled: true, privacyShield: { level: "standard" } }),
  },
  {
    name: "clients/extension/background.js",
    file: CLIENT_BG_PATH,
    alarmName: "gador-poll",
    okPayload: () => ({
      connected: true,
      spaces: [{ spaceId: "space-1", controlState: "AGENT_RUNNING" }],
      pages: [{ spaceId: "space-1" }],
    }),
  },
];

// ---------------------------------------------------------------------------
// content.js 桩环境（极简 DOM / Shadow DOM）
// ---------------------------------------------------------------------------
function makeClassList() {
  const set = new Set();
  return {
    add: (...names) => names.forEach((n) => set.add(n)),
    remove: (...names) => names.forEach((n) => set.delete(n)),
    toggle: (name) => (set.has(name) ? (set.delete(name), false) : (set.add(name), true)),
    contains: (name) => set.has(name),
    _set: set,
  };
}

function makeStubElement(tag, { id = "", className = "" } = {}) {
  return {
    tagName: String(tag).toUpperCase(),
    id,
    style: { cssText: "" },
    className,
    classList: makeClassList(),
    dataset: {},
    textContent: "",
    innerHTML: "",
    onclick: null,
    shadowRoot: null,
  };
}

// 从 shadow.innerHTML 里按 id 解析出桩元素（root / pill / beacon / label / btn-*）。
function parseStubElements(html) {
  const map = new Map();
  const tagRe = /<([a-zA-Z0-9]+)([^>]*)>/g;
  let match;
  while ((match = tagRe.exec(html)) !== null) {
    const attrs = match[2] || "";
    const id = /id="([^"]*)"/.exec(attrs)?.[1];
    if (!id) continue;
    const className = /class="([^"]*)"/.exec(attrs)?.[1] || "";
    map.set(id, makeStubElement(match[1], { id, className }));
  }
  return map;
}

function createContentHarness({ attachShadowError = null, url = "https://example.org/" } = {}) {
  const source = readSource(CLIENT_CONTENT_PATH);
  const createdElements = [];
  const shadowRoots = [];
  const appended = [];
  const messageListeners = [];
  const sentMessages = [];
  const pendingCallbacks = [];
  const errors = [];
  let attachAttempts = 0;

  function createElement(tag) {
    const el = makeStubElement(tag);
    el.attachShadow = ({ mode } = {}) => {
      attachAttempts += 1;
      if (attachShadowError?.(attachAttempts)) {
        throw new Error(`attachShadow failed (attempt ${attachAttempts})`);
      }
      const elements = new Map();
      const shadow = {
        mode,
        host: el,
        _html: "",
        set innerHTML(html) {
          this._html = String(html);
          elements.clear();
          for (const [id, node] of parseStubElements(this._html)) elements.set(id, node);
        },
        get innerHTML() {
          return this._html;
        },
        getElementById: (id) => elements.get(id) || null,
      };
      el.shadowRoot = shadow;
      shadowRoots.push(shadow);
      return shadow;
    };
    createdElements.push(el);
    return el;
  }

  const document = {
    createElement,
    getElementById: (id) => appended.find((node) => node && node.id === id) || null,
    documentElement: {
      appendChild: (node) => {
        node.remove = () => appended.splice(appended.indexOf(node), 1);
        appended.push(node);
        return node;
      },
    },
  };

  const routeListeners = [];
  const window = {
    location: new URL(url),
    navigation: { addEventListener(name, fn) {
      if (name === "currententrychange") routeListeners.push(fn);
    } },
  };
  window.top = window;

  const chrome = {
    runtime: {
      onMessage: { addListener: (fn) => messageListeners.push(fn) },
      sendMessage: (msg, cb) => {
        sentMessages.push(msg);
        if (typeof cb === "function") pendingCallbacks.push(cb);
      },
    },
  };

  const sandbox = { window, document, chrome, console };
  const context = vm.createContext(sandbox);
  vm.runInContext(source, context, { filename: CLIENT_CONTENT_PATH });

  return {
    document,
    createdElements,
    shadowRoots,
    appended,
    sentMessages,
    pendingCallbacks,
    errors,
    navigate: (path) => {
      window.location.href = new URL(path, window.location).href;
      for (const fn of routeListeners) fn();
    },
    deliver: (msg) => {
      for (const fn of messageListeners) {
        try {
          fn(msg);
        } catch (err) {
          // 记录而不是直接抛出：让断言能区分“首次挂载失败”与“之后每次都抛错”。
          errors.push(err);
        }
      }
    },
    lastCallback: () => pendingCallbacks[pendingCallbacks.length - 1],
  };
}

// ---------------------------------------------------------------------------
// a + b：轮询节奏
// ---------------------------------------------------------------------------
for (const bg of BACKGROUNDS) {
  test(`[a] ${bg.name}: 桥不可达时 60 秒内请求 ≤ 2 次（仅 alarms 周期）且无存活 setInterval`, async () => {
    const h = createBackgroundHarness({
      file: bg.file,
      fetchImpl: async () => {
        throw new Error("connect ECONNREFUSED 127.0.0.1:43118");
      },
    });
    await flush();

    assert.equal(h.requests.length, 1, "开机同步应只发 1 次请求");
    assert.equal(h.liveIntervals().length, 0, "桥不可达时不得存在常驻 setInterval");
    assert.ok(
      h.alarmsCreated.some((a) => a.name === bg.alarmName && a.periodInMinutes === 0.5),
      "必须保留 30 秒周期的 chrome.alarms",
    );

    // alarms 的 30 秒周期：窗口内触发一次。
    h.fireAlarm(bg.alarmName);
    await flush();

    assert.equal(h.requests.length, 2, "alarm 触发后必须发出 1 次新请求");
    assertFetchTimeouts(h);

    // 再走完整个 60 秒窗口：若有 1.8 秒常驻轮询，这里会多出 ~33 次请求。
    await h.advance(60_000);
    await flush();

    assert.ok(
      h.requests.length <= 2,
      `60 秒窗口内请求应 ≤ 2 次（开机 1 + alarms 1），实际 ${h.requests.length}`,
    );
    assert.equal(h.liveIntervals().length, 0, "fetch 失败后不得留下存活的 setInterval");
  });

  test(`[b] ${bg.name}: 桥可达时恢复 1.8 秒快速轮询，桥消失后立即停止`, async () => {
    let reachable = true;
    const h = createBackgroundHarness({
      file: bg.file,
      fetchImpl: async (url) => {
        if (!reachable) throw new Error("connect ECONNREFUSED 127.0.0.1:43118");
        return { ok: true, status: 200, json: async () => bg.okPayload(url) };
      },
    });
    await flush();

    assert.equal(h.requests.length, 1, "开机同步 1 次请求");
    assert.equal(h.liveIntervals().length, 1, "fetch 成功后应启动快速轮询");

    await h.advance(2_000);
    await flush();
    assert.ok(h.requests.length >= 2, `2 秒内至少 2 次请求，实际 ${h.requests.length}`);
    assert.equal(h.liveIntervals().length, 1, "桥可达时轮询应保持单实例");

    reachable = false;
    await h.advance(2_000);
    await flush();
    assert.equal(h.liveIntervals().length, 0, "fetch 失败后应立即 clearInterval");

    const afterStop = h.requests.length;
    await h.advance(10_000);
    await flush();
    assert.equal(h.requests.length, afterStop, "轮询停止后不得再发请求");
  });
}

// ---------------------------------------------------------------------------
// AI 控制按钮：真实后台脚本与状态桥之间的消息。
// ---------------------------------------------------------------------------
function aiSnapshot(...states) {
  const spaces = states.map((controlState, i) => ({ spaceId: "sp_" + i, controlState }));
  return { connected: true, spaces, pages: spaces.map(({ spaceId }) => ({ spaceId })) };
}

test("停止 AI 等待唤醒时的首轮状态，写入后重新读取，不丢失点击", async () => {
  const first = Promise.withResolvers();
  const writes = [];
  let reads = 0;
  const h = createBackgroundHarness({
    file: CLIENT_BG_PATH,
    fetchImpl: async (url, init) => {
      if (url.endsWith("/api/state")) {
        if (++reads === 1) return first.promise;
        return Response.json(aiSnapshot("USER_ACTIVE", "USER_ACTIVE"));
      }
      writes.push(JSON.parse(init.body));
      return Response.json({ ok: true });
    },
  });
  const stop = h.send("STOP_AI");
  await flush();
  first.resolve(Response.json(aiSnapshot("AGENT_RUNNING", "USER_ACTIVE")));
  const reply = await stop;
  assert.deepEqual(writes, [
    { method: "takeover.request", params: { spaceId: "sp_0", reason: "user_stopped_ai" } },
  ]);
  assert.equal(reply.ok, true);
  assert.equal(reply.status.state, "USER_ACTIVE");
  assert.equal(reads, 2);
});

test("停止期间已有旧轮询在途时，必须用写入后的状态确认结果", async () => {
  const write = Promise.withResolvers();
  const oldPoll = Promise.withResolvers();
  let writing = false;
  let stopped = false;
  const h = createBackgroundHarness({
    file: CLIENT_BG_PATH,
    fetchImpl: async (url) => {
      if (url.endsWith("/api/rpc")) {
        writing = true;
        await write.promise;
        stopped = true;
        return Response.json({ ok: true });
      }
      if (writing && !stopped) return oldPoll.promise;
      return Response.json(aiSnapshot(stopped ? "USER_ACTIVE" : "AGENT_RUNNING"));
    },
  });
  await flush();
  const reply = h.send("STOP_AI");
  await flush();
  h.fireAlarm("gador-poll");
  await flush();
  write.resolve();
  await flush();
  oldPoll.resolve(Response.json(aiSnapshot("AGENT_RUNNING")));
  assert.equal((await reply).status.state, "USER_ACTIVE");
});

test("停止 AI 遇到超时、拒绝、业务失败或状态未改变时不报成功，继续尝试其他空间", async () => {
  for (const failure of ["timeout", "http", "rpc", "unchanged"]) {
    const writes = [];
    const h = createBackgroundHarness({
      file: CLIENT_BG_PATH,
      fetchImpl: async (url, init) => {
        if (url.endsWith("/api/state")) {
          if (!writes.length) return Response.json(aiSnapshot("AGENT_RUNNING", "USER_OBSERVING"));
          return Response.json(aiSnapshot(failure === "unchanged" ? "AGENT_RUNNING" : "USER_ACTIVE", "USER_ACTIVE"));
        }
        writes.push(JSON.parse(init.body).params.spaceId);
        if (writes.length === 1) {
          if (failure === "timeout") throw new Error("timeout");
          if (failure === "http") return Response.json({ error: "denied" }, { status: 403 });
          if (failure === "rpc") return Response.json({ ok: false });
        }
        return Response.json({ ok: true });
      },
    });
    await flush();
    const result = await h.send("STOP_AI");
    assert.equal(result.ok, false, failure);
    assert.deepEqual(writes, ["sp_0", "sp_1"]);
    assert.equal(result.status.stoppedCount, failure === "unchanged" ? 1 : 2);
  }
});

test("恢复 AI 被扩展权限拒绝时只打开受信任的 AI 设置，等待用户确认", async () => {
  const opened = [];
  const h = createBackgroundHarness({
    file: CLIENT_BG_PATH,
    fetchImpl: async (url) => url.endsWith("/api/state")
      ? Response.json(aiSnapshot("USER_ACTIVE", "USER_ACTIVE"))
      : Response.json({ ok: false, code: "ERR_FORBIDDEN_EXTENSION_ORIGIN" }, { status: 403 }),
  });
  h.chrome.tabs.create = async ({ url }) => opened.push(url);
  await flush();
  const result = await h.send("RESUME_AI");
  assert.equal(result.ok, false);
  assert.equal(result.status.state, "USER_ACTIVE");
  assert.deepEqual(opened, ["chrome://settings#gador-ai"]);
});

test("停止请求超时但回读已停止时，不引导用户误点恢复", () => {
  const h = createContentHarness();
  h.lastCallback()({ ok: true, status: { state: "AGENT_RUNNING", pageCount: 1, runningCount: 1 } });
  const shadow = h.shadowRoots[0];
  const stop = shadow.getElementById("btn-stop");
  stop.onclick({ isTrusted: true });
  h.lastCallback()({ ok: false, status: { state: "USER_ACTIVE", pageCount: 1, runningCount: 0 } });
  assert.equal(stop.className, "btn btn-resume");
  assert.match(shadow.getElementById("label").textContent, /已停止/);
});

test("控制桥离线时保留停止失败提示，恢复连接后可重试", async () => {
  const bg = createBackgroundHarness({
    file: CLIENT_BG_PATH,
    fetchImpl: async () => { throw new Error("offline"); },
  });
  const h = createContentHarness();
  h.lastCallback()({ ok: true, status: { state: "AGENT_RUNNING", pageCount: 1, runningCount: 1 } });
  const shadow = h.shadowRoots[0];
  const stop = shadow.getElementById("btn-stop");
  stop.onclick({ isTrusted: true });
  const reply = await bg.send("STOP_AI");
  assert.equal(reply.ok, false);
  h.deliver({ type: "GADOR_AI_STATUS", status: reply.status });
  h.lastCallback()(reply);
  h.deliver({ type: "GADOR_AI_STATUS", status: reply.status }); // 广播也可能晚于回调到达
  assert.ok(shadow.getElementById("root").classList.contains("visible"));
  assert.match(shadow.getElementById("label").textContent, /连接|重试|未确认/);
  stop.onclick({ isTrusted: true });
  assert.equal(h.sentMessages.at(-1).type, "STOP_AI");
  h.lastCallback()({ ok: true, status: { state: "USER_ACTIVE", pageCount: 1 } });
  assert.equal(stop.className, "btn btn-resume");
});

test("底部按钮只处理用户点击，处理中不重复提交，失败后可见提示并能重试", () => {
  const h = createContentHarness();
  const status = { state: "AGENT_RUNNING", pageCount: 1, runningCount: 1 };
  h.lastCallback()({ ok: true, status });
  const shadow = h.shadowRoots[0];
  const stop = shadow.getElementById("btn-stop");
  const label = shadow.getElementById("label");
  stop.onclick({ isTrusted: false });
  assert.equal(h.sentMessages.length, 1);
  stop.onclick({ isTrusted: true });
  stop.onclick({ isTrusted: true });
  assert.equal(stop.disabled, true);
  assert.deepEqual(h.sentMessages.map((m) => m.type), ["GET_AI_STATUS", "STOP_AI"]);
  h.lastCallback()({ ok: false, status });
  assert.match(label.textContent, /失败|重试|未确认/);
  assert.equal(stop.disabled, false);
  stop.onclick({ isTrusted: true });
  h.lastCallback()({ ok: true, status: { state: "USER_ACTIVE", pageCount: 1 } });
  assert.equal(stop.className, "btn btn-resume");
  assert.match(label.textContent, /已停止/);
});

// c：storage 去重
// ---------------------------------------------------------------------------
test("[c] privacy-shield: 配置未变时重复 applyPrivacyShieldRules 不再写 storage.local，变化时写一次", async () => {
  const h = createBackgroundHarness({
    file: PRIVACY_BG_PATH,
    fetchImpl: async () => {
      throw new Error("connect ECONNREFUSED 127.0.0.1:43118");
    },
  });
  await flush();

  assert.equal(h.storageSets.length, 1, "首次启动（lastPrivacyShieldJson 为空）仍要写入一次");
  const dnrAfterBoot = h.dnrUpdates.length;

  await h.context.applyPrivacyShieldRules({ level: "standard" });
  await flush();
  assert.equal(h.storageSets.length, 1, "配置未变不得再写 storage.local");
  assert.equal(h.dnrUpdates.length, dnrAfterBoot, "配置未变不得再更新 DNR 规则");

  await h.context.applyPrivacyShieldRules({ level: "standard" });
  await flush();
  assert.equal(h.storageSets.length, 1, "重复调用仍不得写 storage.local");

  await h.context.applyPrivacyShieldRules({ level: "off", gpcHeader: false });
  await flush();
  assert.equal(h.storageSets.length, 2, "配置变化应写入一次");
  assert.equal(h.dnrUpdates.length, dnrAfterBoot + 1, "配置变化应更新一次 DNR 规则");

  await h.context.applyPrivacyShieldRules({ level: "off", gpcHeader: false });
  await flush();
  assert.equal(h.storageSets.length, 2, "新配置再次重复调用不得再写");
});

// ---------------------------------------------------------------------------
// e + f：挂起桥的超时与重入保护
// ---------------------------------------------------------------------------
for (const bg of BACKGROUNDS) {
  test(`[e] ${bg.name}: 桥挂起时轮询不堆积（重入保护：上一次请求未结束则跳过）`, async () => {
    let call = 0;
    const h = createBackgroundHarness({
      file: bg.file,
      fetchImpl: async (url) => {
        call += 1;
        if (call === 1) return { ok: true, status: 200, json: async () => bg.okPayload(url) };
        // 端口被占但不响应：promise 永不 settle（即使 signal abort 也不理会），
        // 模拟最坏情况——只能靠重入保护避免请求堆积。
        return new Promise(() => {});
      },
    });
    await flush();
    assert.equal(h.requests.length, 1, "开机同步 1 次请求");
    assert.equal(h.liveIntervals().length, 1, "首次成功后应启动快速轮询");

    // 第 1 次轮询进入挂起。
    await h.advance(FAST_POLL_MS);
    await flush();
    assert.equal(h.requests.length, 2, "第 1 次轮询发出 1 次请求");

    // 挂起期间再走 20 秒（约 11 个 tick）+ 2 次 alarm：不得再发新请求。
    await h.advance(20_000);
    h.fireAlarm(bg.alarmName);
    h.fireAlarm(bg.alarmName);
    await flush();
    assert.equal(
      h.requests.length,
      2,
      `挂起请求未结束时不得再发新请求，实际 ${h.requests.length}`,
    );
    assertFetchTimeouts(h);
  });

  test(`[f] ${bg.name}: fetch 带 < 1800ms 的 AbortSignal 超时，挂起超时后停止快速轮询`, async () => {
    let call = 0;
    let hungAt = 0;
    const h = createBackgroundHarness({
      file: bg.file,
      fetchImpl: async (url, init) => {
        call += 1;
        if (call === 1) return { ok: true, status: 200, json: async () => bg.okPayload(url) };
        // 桥挂起：只有 signal abort 才会让请求结束。
        return new Promise((_resolve, reject) => {
          hungAt = Date.now();
          const signal = init?.signal;
          const fail = () => reject(new Error("TimeoutError: fetch aborted"));
          if (signal?.aborted) fail();
          else signal?.addEventListener("abort", fail, { once: true });
        });
      },
    });
    await flush();
    assert.equal(h.liveIntervals().length, 1, "首次成功后应启动快速轮询");

    await h.advance(FAST_POLL_MS);
    await flush();
    assert.equal(h.requests.length, 2, "第 1 次轮询发出 1 次请求");
    assertFetchTimeouts(h);

    // 超时是真实时间（AbortSignal.timeout），等它真的触发。
    const timeoutMs = Math.max(...h.requestedTimeouts);
    await new Promise((resolve) => setTimeout(resolve, timeoutMs + 300));
    await flush();

    assert.ok(hungAt > 0, "应已进入挂起请求");
    assert.equal(h.liveIntervals().length, 0, "超时后应停止快速轮询");

    const afterStop = h.requests.length;
    await h.advance(10_000);
    await flush();
    assert.equal(h.requests.length, afterStop, "轮询停止后不得再发请求");
  });
}

// ---------------------------------------------------------------------------
// g：storage / DNR 报错
// ---------------------------------------------------------------------------
test("[g] privacy-shield: storage / DNR 下发报错不停快速轮询，且下次轮询重试", async () => {
  const h = createBackgroundHarness({
    file: PRIVACY_BG_PATH,
    fetchImpl: async () => ({
      ok: true,
      status: 200,
      json: async () => ({ moduleEnabled: true, privacyShield: { level } }),
    }),
  });
  // 开机时桥上报的配置与默认一致（不触发下发）；之后改为 strict。
  let level = "standard";

  const realSet = h.chrome.storage.local.set;
  let failStrictStorage = true;
  h.chrome.storage.local.set = async (values) => {
    if (failStrictStorage && values?.gadorPrivacyShield?.level === "strict") {
      failStrictStorage = false;
      throw new Error("QUOTA_BYTES quota exceeded");
    }
    return realSet(values);
  };

  const realDnr = h.chrome.declarativeNetRequest.updateDynamicRules;
  let failNextDnr = false;
  h.chrome.declarativeNetRequest.updateDynamicRules = async (arg) => {
    if (failNextDnr) {
      failNextDnr = false;
      throw new Error("declarativeNetRequest.updateDynamicRules failed");
    }
    return realDnr(arg);
  };

  await flush();
  assert.equal(h.liveIntervals().length, 1, "桥可达应启动快速轮询");
  assert.equal(h.storageSets.length, 1, "开机只写默认配置一次");
  assert.equal(h.dnrUpdates.length, 1, "开机只下发默认规则一次");

  // 第 1 次轮询：配置变为 strict，写 storage 失败 → 不停轮询，不记为已应用。
  level = "strict";
  await h.advance(FAST_POLL_MS);
  await flush();
  assert.equal(h.liveIntervals().length, 1, "storage 报错后快速轮询必须继续");
  assert.equal(h.storageSets.length, 1, "失败的那次不计入成功写入");

  // 第 2 次轮询：storage 重试成功，但 DNR 下发失败 → 仍不停轮询，仍不记为已应用。
  failNextDnr = true;
  await h.advance(FAST_POLL_MS);
  await flush();
  assert.equal(h.liveIntervals().length, 1, "DNR 报错后快速轮询必须继续");
  assert.equal(h.storageSets.length, 2, "storage 重试成功");
  assert.equal(h.dnrUpdates.length, 1, "DNR 失败不计入成功下发");

  // 第 3 次轮询：两者都成功 → 记为已应用。
  await h.advance(FAST_POLL_MS);
  await flush();
  assert.equal(h.liveIntervals().length, 1, "规则应用成功后轮询继续");
  assert.equal(h.storageSets.length, 3, "DNR 失败后需重试整个下发");
  assert.equal(h.dnrUpdates.length, 2, "DNR 重试成功");
  assert.equal(h.storageSets.at(-1).gadorPrivacyShield.level, "strict");

  // 第 4 次轮询：配置未变不再写。
  await h.advance(FAST_POLL_MS);
  await flush();
  assert.equal(h.storageSets.length, 3, "已应用后不得重复写 storage");
  assert.equal(h.dnrUpdates.length, 2, "已应用后不得重复下发规则");
});

// ---------------------------------------------------------------------------
// h：SW 重启
// ---------------------------------------------------------------------------
test("[h] privacy-shield: SW 重启（重新执行脚本）后配置未变不再写 storage，只在 onInstalled 强制重下发 DNR", async () => {
  const storage = {};
  const fetchImpl = async () => ({
    ok: true,
    status: 200,
    json: async () => ({ moduleEnabled: true, privacyShield: { level: "standard" } }),
  });

  const first = createBackgroundHarness({ file: PRIVACY_BG_PATH, fetchImpl, storage });
  await flush();
  assert.equal(first.storageSets.length, 1, "首次启动写入一次");
  assert.equal(first.dnrUpdates.length, 1, "首次启动下发一次规则");

  // SW 被 alarm 唤醒：脚本重新执行，内存变量归零；
  // 但 storage 与 DNR 动态规则跨 SW 重启持久存在。
  const second = createBackgroundHarness({ file: PRIVACY_BG_PATH, fetchImpl, storage });
  await flush();

  assert.equal(second.storageSets.length, 0, "SW 重启后配置未变不得再写 storage.local");
  assert.equal(second.dnrUpdates.length, 0, "SW 重启后配置未变不得重下发 DNR 规则");
  assert.equal(second.liveIntervals().length, 1, "桥可达仍应恢复快速轮询");

  second.fireInstalled();
  await flush();
  assert.equal(second.dnrUpdates.length, 1, "onInstalled 应强制重下发一次 DNR 规则");
  assert.equal(second.storageSets.length, 0, "配置未变时 onInstalled 也不得重复写 storage");
});

// ---------------------------------------------------------------------------
// d：content.js 懒挂载
// ---------------------------------------------------------------------------
test("[d] content.js: 空闲状态不创建 Shadow DOM 宿主，收到活跃状态后才创建", async () => {
  const h = createContentHarness();
  await flush();

  assert.equal(h.document.getElementById("gador-ai-light-host"), null, "空闲时不应有宿主节点");
  assert.equal(h.createdElements.length, 0, "空闲时不得创建宿主元素");
  assert.equal(h.shadowRoots.length, 0, "空闲时不得 attachShadow");
  assert.equal(h.appended.length, 0, "空闲时不得插入 DOM");
  assert.deepEqual(
    h.sentMessages.map((m) => m.type),
    ["GET_AI_STATUS"],
    "仍应在加载时询问一次状态（以便 AI 已活跃时立刻挂载）",
  );

  // 空闲 / 离线状态消息不触发挂载。
  h.deliver({
    type: "GADOR_AI_STATUS",
    status: { state: "IDLE", pageCount: 0, runningCount: 0, stoppedCount: 0 },
  });
  h.deliver({
    type: "GADOR_AI_STATUS",
    status: { state: "OFFLINE", pageCount: 0, runningCount: 0, stoppedCount: 0 },
  });
  await flush();
  assert.equal(h.createdElements.length, 0, "空闲 / 离线状态仍不得创建宿主");

  // 活跃状态 → 首次挂载。
  h.deliver({
    type: "GADOR_AI_STATUS",
    status: { state: "AGENT_RUNNING", pageCount: 2, runningCount: 2, stoppedCount: 0 },
  });
  await flush();

  const host = h.document.getElementById("gador-ai-light-host");
  assert.ok(host, "活跃状态应创建宿主");
  assert.equal(h.appended.length, 1, "宿主只插入一次");
  assert.ok(host.shadowRoot, "应挂载 Shadow DOM");

  const root = host.shadowRoot.getElementById("root");
  assert.ok(root, "shadow 内应存在 .root");
  assert.ok(root.classList.contains("visible"), "活跃状态应显示");
  assert.equal(root.dataset.state, "AGENT_RUNNING");

  const btnStop = host.shadowRoot.getElementById("btn-stop");
  assert.equal(typeof btnStop.onclick, "function", "按钮行为应保持");

  // 再次收到活跃状态不应重复创建宿主。
  h.deliver({
    type: "GADOR_AI_STATUS",
    status: { state: "AGENT_RUNNING", pageCount: 3, runningCount: 3, stoppedCount: 0 },
  });
  await flush();
  assert.equal(h.appended.length, 1, "不得重复挂载");
  assert.equal(h.createdElements.length, 1, "不得重复创建宿主");

  // 回到空闲：节点保留但隐藏（既有视觉行为）。
  h.deliver({
    type: "GADOR_AI_STATUS",
    status: { state: "IDLE", pageCount: 0, runningCount: 0, stoppedCount: 0 },
  });
  await flush();
  assert.equal(h.appended.length, 1, "空闲后不应卸载宿主");
  assert.equal(root.classList.contains("visible"), false, "空闲应隐藏");
  assert.equal(root.dataset.state, "IDLE");
});

test("[d] content.js: 加载时若 AI 已活跃（GET_AI_STATUS 回调）应立即挂载", async () => {
  const h = createContentHarness();
  await flush();
  assert.equal(h.appended.length, 0, "未收到活跃状态前不挂载");

  const cb = h.lastCallback();
  assert.equal(typeof cb, "function", "GET_AI_STATUS 应带回调");
  cb({ ok: true, status: { state: "USER_ACTIVE", pageCount: 1, runningCount: 0, stoppedCount: 1 } });
  await flush();

  const host = h.document.getElementById("gador-ai-light-host");
  assert.ok(host, "活跃响应应创建宿主");
  const root = host.shadowRoot.getElementById("root");
  assert.ok(root.classList.contains("visible"));
  assert.equal(root.dataset.state, "USER_ACTIVE");

  // USER_ACTIVE 时停止按钮切到“恢复 AI”。
  const btnStop = host.shadowRoot.getElementById("btn-stop");
  assert.equal(btnStop.className, "btn btn-resume");
  btnStop.onclick({ isTrusted: true });
  assert.equal(h.sentMessages[h.sentMessages.length - 1].type, "RESUME_AI", "USER_ACTIVE 应发 RESUME_AI");
});

test("[d] content.js: ensureMounted 失败不留半初始化状态，下一次状态消息可重试", async () => {
  const h = createContentHarness({ attachShadowError: (attempt) => attempt === 1 });
  await flush();

  const active = {
    type: "GADOR_AI_STATUS",
    status: { state: "AGENT_RUNNING", pageCount: 2, runningCount: 2, stoppedCount: 0 },
  };

  // 第 1 次：attachShadow 抛错 → 挂载失败。
  h.deliver(active);
  await flush();
  assert.equal(h.errors.length, 1, "首次挂载应因 attachShadow 抛错而失败");
  assert.equal(h.appended.length, 0, "失败时不得插入半成品宿主");
  assert.equal(h.document.getElementById("gador-ai-light-host"), null, "失败时不应留下宿主");

  // 失败后的空闲状态消息不得再抛 TypeError（host 必须保持 null）。
  h.deliver({
    type: "GADOR_AI_STATUS",
    status: { state: "IDLE", pageCount: 0, runningCount: 0, stoppedCount: 0 },
  });
  await flush();
  assert.equal(h.errors.length, 1, "失败后收到空闲状态不得再抛错");

  // 第 2 次：重试成功。
  h.deliver(active);
  await flush();
  assert.equal(h.errors.length, 1, "重试不应再抛错");

  const host = h.document.getElementById("gador-ai-light-host");
  assert.ok(host, "重试应成功挂载");
  assert.equal(h.appended.length, 1, "宿主只插入一次");
  const root = host.shadowRoot.getElementById("root");
  assert.ok(root.classList.contains("visible"), "重试后应显示");
  assert.equal(root.dataset.state, "AGENT_RUNNING");
  assert.equal(typeof host.shadowRoot.getElementById("btn-stop").onclick, "function");
});

test("Google 及 Cloudflare 的 OIDC 主机在扩展清单中排除，验证和回调期间不加载光效脚本", () => {
  const manifest = JSON.parse(readSource(path.join(REPO_ROOT, "clients/extension/manifest.json")));
  const overlay = manifest.content_scripts.find((rule) => rule.js.includes("content.js"));
  for (const origin of ["https://accounts.google.com", "https://oidc.iam.cfapi.net"]) {
    assert.ok(overlay.exclude_matches.includes(origin + "/*"), origin);
    assert.ok(!manifest.host_permissions.includes(origin + "/*"), origin);
  }
  assert.ok(!overlay.exclude_matches.includes("https://dash.cloudflare.com/*"));
});

test("第三方登录、二次验证和回调路径不请求 AI 状态，不挂载操作按钮", () => {
  for (const url of [
    "https://dash.cloudflare.com/login",
    "https://dash.cloudflare.com/login/google",
    "https://app.example.org/v3/signin/challenge/selection",
    "https://app.example.org/o/oauth2/v2/auth",
    "https://app.example.org/api/v1/sso/callback",
    "https://app.example.org/auth/callback?state=test",
    "https://app.example.org/oidc/callback",
    "https://app.example.org/callback?code=test&state=test",
  ]) {
    const h = createContentHarness({ url });
    h.deliver({ type: "GADOR_AI_STATUS", status: { state: "USER_ACTIVE", pageCount: 1 } });
    assert.equal(h.sentMessages.length, 0, url);
    assert.equal(h.createdElements.length, 0, url);
  }
});

test("同一文档进入登录页时卸载光效，忽略在途状态，回到普通页恢复", () => {
  const h = createContentHarness({ url: "https://dash.cloudflare.com/home?next=/login" });
  const status = { state: "AGENT_RUNNING", pageCount: 1, runningCount: 1 };
  h.deliver({ type: "GADOR_AI_STATUS", status });
  assert.equal(h.appended.length, 1);
  const late = h.lastCallback();
  h.navigate("/login/google");
  assert.equal(h.appended.length, 0);
  late({ status });
  h.deliver({ type: "GADOR_AI_STATUS", status });
  assert.equal(h.appended.length, 0);
  h.navigate("/login-history");
  assert.equal(h.sentMessages.length, 2);
  h.lastCallback()({ status });
  assert.equal(h.appended.length, 1);
  const fromLogin = createContentHarness({ url: "https://dash.cloudflare.com/login" });
  fromLogin.navigate("/home");
  fromLogin.lastCallback()({ status });
  assert.equal(fromLogin.appended.length, 1);
});
