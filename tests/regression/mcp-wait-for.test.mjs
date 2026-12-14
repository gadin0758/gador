import assert from "node:assert/strict";
import test from "node:test";
import vm from "node:vm";

import {
  DEFAULT_POLL_MS,
  DEFAULT_TIMEOUT_MS,
  MAX_POLL_MS,
  MAX_TIMEOUT_MS,
  MIN_POLL_MS,
  WAIT_STATES,
  buildWaitExpression,
  validateWaitArgs,
  waitForCondition,
} from "../../clients/mcp-server/wait-for.mjs";
import { CORE_MCP_TOOLS } from "../../clients/mcp-server/tools.mjs";

const INVALID_SELECTOR_SENTINEL = "[invalid";

/**
 * 构建用于 vm.runInNewContext 的轻量级假 DOM 环境，
 * 支持 childNodes 递归遍历、多元素选择器查询（querySelectorAll）、
 * 祖先链（parentElement）以及选择器/可见性查询。
 *
 * elements[selector] 可以是单个节点配置或节点配置数组（多元素匹配）。
 * 节点配置：{ tagName?, style?, rect?, parents?: [{ style?, ... }] }，
 * parents[0] 为直接父节点，parents[1] 为祖父节点，依此类推。
 */
function createFakeDom({
  elements = {},
  bodyNodes = [],
  innerText = "",
} = {}) {
  const Node = {
    ELEMENT_NODE: 1,
    TEXT_NODE: 3,
  };

  function makeTextNode(text, parent = null) {
    return {
      nodeType: 3,
      nodeName: "#text",
      nodeValue: text,
      data: text,
      textContent: text,
      parentNode: parent,
      parentElement: parent,
      childNodes: [],
    };
  }

  function makeElementNode(tagName, children = [], parent = null) {
    const upperTag = String(tagName).toUpperCase();
    const el = {
      nodeType: 1,
      tagName: upperTag,
      nodeName: upperTag,
      parentNode: parent,
      parentElement: parent,
      childNodes: [],
      get textContent() {
        return this.childNodes.map((c) => c.textContent).join("");
      },
      appendChild(child) {
        child.parentNode = this;
        child.parentElement = this;
        this.childNodes.push(child);
        return child;
      },
    };

    for (const spec of children) {
      if (typeof spec === "string") {
        el.appendChild(makeTextNode(spec, el));
      } else {
        el.appendChild(makeElementNode(spec.tag, spec.children || [], el));
      }
    }
    return el;
  }

  const body = makeElementNode("BODY", bodyNodes, null);
  body.innerText = innerText;

  const styleMap = new Map();

  function makeStyledElement(cfg = {}, parent = null) {
    const tag = String(cfg.tagName || "DIV").toUpperCase();
    const el = {
      nodeType: 1,
      tagName: tag,
      nodeName: tag,
      parentNode: parent,
      parentElement: parent,
      childNodes: [],
      getBoundingClientRect() {
        return cfg.rect || { width: 100, height: 40, top: 0, left: 0, right: 100, bottom: 40 };
      },
    };
    styleMap.set(el, {
      visibility: "visible",
      display: "block",
      opacity: "1",
      ...(cfg.style || {}),
    });
    return el;
  }

  function buildStyledChain(cfg) {
    let parent = null;
    const ancestors = Array.isArray(cfg.parents) ? cfg.parents : [];
    for (let i = ancestors.length - 1; i >= 0; i -= 1) {
      parent = makeStyledElement(ancestors[i], parent);
    }
    return makeStyledElement(cfg, parent);
  }

  const selectorMap = new Map();
  for (const [sel, cfg] of Object.entries(elements)) {
    const list = Array.isArray(cfg) ? cfg : [cfg];
    selectorMap.set(sel, list.map((item) => buildStyledChain(item)));
  }

  function assertValidSelector(sel) {
    if (sel === INVALID_SELECTOR_SENTINEL || String(sel).startsWith("##")) {
      throw new SyntaxError(
        `Failed to execute 'querySelectorAll' on 'Document': '${sel}' is not a valid selector.`
      );
    }
  }

  const document = {
    body,
    querySelector(sel) {
      assertValidSelector(sel);
      const list = selectorMap.get(sel);
      return list && list.length > 0 ? list[0] : null;
    },
    querySelectorAll(sel) {
      assertValidSelector(sel);
      return selectorMap.get(sel) || [];
    },
  };

  function getComputedStyle(el) {
    return (
      styleMap.get(el) || {
        visibility: "visible",
        display: "block",
        opacity: "1",
      }
    );
  }

  const context = {
    document,
    getComputedStyle,
    Node,
  };
  context.window = context;
  context.globalThis = context;
  return context;
}

function evalWaitInDom(spec, domOptions) {
  const expr = buildWaitExpression(spec);
  assert.equal(typeof expr, "string");
  const context = createFakeDom(domOptions);
  const raw = vm.runInNewContext(expr, context);
  assert.equal(typeof raw, "string", "buildWaitExpression must evaluate to a JSON string");
  return { parsed: JSON.parse(raw), expr, context };
}

function cdpValue(obj) {
  return { result: { value: JSON.stringify(obj) } };
}

// ---------------------------------------------------------------------------
// 1. 工具注册
// ---------------------------------------------------------------------------
test("browser_wait_for tool registration in CORE_MCP_TOOLS", async () => {
  assert.deepEqual(WAIT_STATES, ["visible", "hidden", "present", "absent"]);
  assert.equal(DEFAULT_TIMEOUT_MS, 10000);
  assert.equal(MAX_TIMEOUT_MS, 120000);
  assert.equal(DEFAULT_POLL_MS, 100);
  assert.equal(MIN_POLL_MS, 20);
  assert.equal(MAX_POLL_MS, 2000);

  const tool = CORE_MCP_TOOLS.find((t) => t.name === "browser_wait_for");
  assert.ok(tool, "CORE_MCP_TOOLS must register browser_wait_for");
  assert.equal(typeof tool.description, "string");
  assert.ok(tool.description.length > 0);
  assert.equal(tool.inputSchema?.type, "object");
  assert.ok(Array.isArray(tool.inputSchema?.required));
  assert.ok(tool.inputSchema.required.includes("pageId"));

  const props = tool.inputSchema.properties || {};
  for (const key of ["pageId", "selector", "text", "state", "timeoutMs", "pollMs"]) {
    assert.ok(Object.hasOwn(props, key), `inputSchema.properties must define '${key}'`);
  }
  assert.deepEqual(props.state.enum, ["visible", "hidden", "present", "absent"]);
  assert.equal(typeof tool.invoke, "function");

  const fakeClient = {
    async call() {
      return cdpValue({ matched: true });
    },
  };
  const res = await tool.invoke(fakeClient, {
    pageId: "page-1",
    selector: "#ready",
    state: "visible",
    timeoutMs: 500,
    pollMs: 25,
  });
  assert.equal(res.matched, true);
  assert.equal(res.pageId, "page-1");
  assert.equal(res.state, "visible");
  assert.equal(res.selector, "#ready");
  assert.equal(res.polls, 1);
  assert.equal(res.timeoutMs, 500);
  assert.equal(res.pollMs, 25);
  assert.equal(typeof res.elapsedMs, "number");
});

// ---------------------------------------------------------------------------
// 2. 页面内表达式语义
// ---------------------------------------------------------------------------
test("buildWaitExpression selector semantics for present/absent/visible/hidden", () => {
  const dom = {
    elements: {
      "#shown": {
        style: { visibility: "visible", display: "block", opacity: "1" },
        rect: { width: 120, height: 32 },
      },
      "#disp-none": {
        style: { visibility: "visible", display: "none", opacity: "1" },
        rect: { width: 120, height: 32 },
      },
      "#vis-hidden": {
        style: { visibility: "hidden", display: "block", opacity: "1" },
        rect: { width: 120, height: 32 },
      },
      "#opacity-zero": {
        style: { visibility: "visible", display: "block", opacity: "0" },
        rect: { width: 120, height: 32 },
      },
      "#zero-width": {
        style: { visibility: "visible", display: "block", opacity: "1" },
        rect: { width: 0, height: 32 },
      },
      "#zero-height": {
        style: { visibility: "visible", display: "block", opacity: "1" },
        rect: { width: 120, height: 0 },
      },
    },
  };

  // present / absent
  assert.equal(evalWaitInDom({ selector: "#shown", state: "present" }, dom).parsed.matched, true);
  assert.equal(evalWaitInDom({ selector: "#disp-none", state: "present" }, dom).parsed.matched, true);
  assert.equal(evalWaitInDom({ selector: "#missing", state: "present" }, dom).parsed.matched, false);

  assert.equal(evalWaitInDom({ selector: "#missing", state: "absent" }, dom).parsed.matched, true);
  assert.equal(evalWaitInDom({ selector: "#shown", state: "absent" }, dom).parsed.matched, false);
  assert.equal(evalWaitInDom({ selector: "#disp-none", state: "absent" }, dom).parsed.matched, false);

  // visible
  assert.equal(evalWaitInDom({ selector: "#shown", state: "visible" }, dom).parsed.matched, true);
  for (const hiddenSel of [
    "#missing",
    "#disp-none",
    "#vis-hidden",
    "#opacity-zero",
    "#zero-width",
    "#zero-height",
  ]) {
    assert.equal(
      evalWaitInDom({ selector: hiddenSel, state: "visible" }, dom).parsed.matched,
      false,
      `${hiddenSel} must NOT match state='visible'`
    );
    assert.equal(
      evalWaitInDom({ selector: hiddenSel, state: "hidden" }, dom).parsed.matched,
      true,
      `${hiddenSel} MUST match state='hidden'`
    );
  }

  // visible element must NOT match hidden
  assert.equal(evalWaitInDom({ selector: "#shown", state: "hidden" }, dom).parsed.matched, false);

  // invalid selector reports selectorError
  const invalid = evalWaitInDom({ selector: INVALID_SELECTOR_SENTINEL, state: "visible" }, dom).parsed;
  assert.equal(invalid.matched, false);
  assert.equal(typeof invalid.selectorError, "string");
  assert.ok(invalid.selectorError.length > 0);
});

test("buildWaitExpression text semantics (excluding script/style/noscript/template) and AND composition", () => {
  const dom = {
    elements: {
      "#shown": {
        style: { visibility: "visible", display: "block", opacity: "1" },
        rect: { width: 80, height: 24 },
      },
      "#disp-none": {
        style: { visibility: "visible", display: "none", opacity: "1" },
        rect: { width: 80, height: 24 },
      },
    },
    bodyNodes: [
      { tag: "DIV", children: ["Visible Greeting"] },
      { tag: "SPAN", children: ["Hidden In Dom Only"] },
      { tag: "SCRIPT", children: ["SECRET_SCRIPT_TOKEN"] },
      { tag: "STYLE", children: ["SECRET_STYLE_TOKEN"] },
      { tag: "NOSCRIPT", children: ["SECRET_NOSCRIPT_TOKEN"] },
      { tag: "TEMPLATE", children: [{ tag: "P", children: ["SECRET_TEMPLATE_TOKEN"] }] },
    ],
    innerText: "Visible Greeting",
  };

  // text present / absent
  assert.equal(evalWaitInDom({ text: "Visible Greeting", state: "present" }, dom).parsed.matched, true);
  assert.equal(evalWaitInDom({ text: "Hidden In Dom Only", state: "present" }, dom).parsed.matched, true);
  assert.equal(evalWaitInDom({ text: "Does Not Exist", state: "present" }, dom).parsed.matched, false);

  for (const ignored of [
    "SECRET_SCRIPT_TOKEN",
    "SECRET_STYLE_TOKEN",
    "SECRET_NOSCRIPT_TOKEN",
    "SECRET_TEMPLATE_TOKEN",
  ]) {
    assert.equal(
      evalWaitInDom({ text: ignored, state: "present" }, dom).parsed.matched,
      false,
      `text inside ignored tag (${ignored}) must NOT match present`
    );
    assert.equal(
      evalWaitInDom({ text: ignored, state: "absent" }, dom).parsed.matched,
      true,
      `text inside ignored tag (${ignored}) MUST match absent`
    );
  }
  assert.equal(evalWaitInDom({ text: "Visible Greeting", state: "absent" }, dom).parsed.matched, false);
  assert.equal(evalWaitInDom({ text: "Does Not Exist", state: "absent" }, dom).parsed.matched, true);

  // text visible / hidden
  assert.equal(evalWaitInDom({ text: "Visible Greeting", state: "visible" }, dom).parsed.matched, true);
  assert.equal(evalWaitInDom({ text: "Hidden In Dom Only", state: "visible" }, dom).parsed.matched, false);
  assert.equal(evalWaitInDom({ text: "Hidden In Dom Only", state: "hidden" }, dom).parsed.matched, true);
  assert.equal(evalWaitInDom({ text: "Visible Greeting", state: "hidden" }, dom).parsed.matched, false);

  // AND semantics when both selector and text are given
  assert.equal(
    evalWaitInDom({ selector: "#shown", text: "Visible Greeting", state: "visible" }, dom).parsed.matched,
    true
  );
  assert.equal(
    evalWaitInDom({ selector: "#shown", text: "Hidden In Dom Only", state: "visible" }, dom).parsed.matched,
    false
  );
  assert.equal(
    evalWaitInDom({ selector: "#disp-none", text: "Visible Greeting", state: "visible" }, dom).parsed.matched,
    false
  );
  assert.equal(
    evalWaitInDom({ selector: "#disp-none", text: "Hidden In Dom Only", state: "hidden" }, dom).parsed.matched,
    true
  );
  assert.equal(
    evalWaitInDom({ selector: "#shown", text: "Hidden In Dom Only", state: "hidden" }, dom).parsed.matched,
    false
  );
});

// ---------------------------------------------------------------------------
// 3. 注入安全
// ---------------------------------------------------------------------------
test("buildWaitExpression injection safety with quotes, backslashes, newlines, payload and CJK", () => {
  const hostileSelector = `[data-x='a\\b\n"); window.__pwned = 1; ("测试']`;
  const hostileText = `价格\\"换行\n"); window.__pwned = 1; ("提交订单`;

  const dom = {
    elements: {
      [hostileSelector]: {
        style: { visibility: "visible", display: "block", opacity: "1" },
        rect: { width: 50, height: 20 },
      },
    },
    bodyNodes: [{ tag: "DIV", children: [hostileText] }],
    innerText: hostileText,
  };

  const { parsed, expr, context } = evalWaitInDom(
    { selector: hostileSelector, text: hostileText, state: "visible" },
    dom
  );

  assert.ok(
    expr.includes(JSON.stringify(hostileSelector)),
    "expression must embed selector via JSON.stringify"
  );
  assert.ok(
    expr.includes(JSON.stringify(hostileText)),
    "expression must embed text via JSON.stringify"
  );
  assert.equal(context.window.__pwned, undefined, "payload must never execute");
  assert.equal(parsed.matched, true);
});

// ---------------------------------------------------------------------------
// 4. waitForCondition 轮询、超时与参数夹紧
// ---------------------------------------------------------------------------
test("waitForCondition succeeds on 3rd poll and sends exact CDP Runtime.evaluate request", async () => {
  const calls = [];
  const fakeClient = {
    async call(method, params, timeoutMs) {
      calls.push({ method, params, timeoutMs });
      if (calls.length < 3) {
        return cdpValue({ matched: false });
      }
      return cdpValue({ matched: true });
    },
  };

  const res = await waitForCondition(fakeClient, {
    pageId: "page-42",
    selector: "#submit",
    state: "visible",
    timeoutMs: 2000,
    pollMs: 20,
  });

  assert.equal(res.matched, true);
  assert.equal(res.polls, 3);
  assert.equal(res.pageId, "page-42");
  assert.equal(res.state, "visible");
  assert.equal(res.selector, "#submit");
  assert.equal(Object.hasOwn(res, "text"), false);
  assert.equal(Object.hasOwn(res, "timedOut"), false);
  assert.equal(Object.hasOwn(res, "lastError"), false);
  assert.equal(res.timeoutMs, 2000);
  assert.equal(res.pollMs, 20);
  assert.equal(typeof res.elapsedMs, "number");

  const first = calls[0];
  assert.equal(first.method, "cdp.send");
  assert.equal(first.params.pageId, "page-42");
  assert.equal(first.params.cdpMethod, "Runtime.evaluate");
  assert.equal(first.params.cdpParams.returnByValue, true);
  assert.equal(typeof first.params.cdpParams.expression, "string");
  assert.ok(first.params.cdpParams.expression.length > 0);
  assert.equal(typeof first.timeoutMs, "number");
  assert.ok(first.timeoutMs >= 1000 && first.timeoutMs <= 5000, `expected timeout in [1000, 5000], got ${first.timeoutMs}`);
});

test("waitForCondition returns timeout result without throwing when condition never matches", async () => {
  const fakeClient = {
    async call() {
      return cdpValue({ matched: false });
    },
  };

  const res = await waitForCondition(fakeClient, {
    pageId: "page-timeout",
    text: "Never Appears",
    timeoutMs: 150,
    pollMs: 20,
  });

  assert.equal(res.matched, false);
  assert.equal(res.timedOut, true);
  assert.equal(res.pageId, "page-timeout");
  assert.equal(res.state, "visible");
  assert.equal(res.text, "Never Appears");
  assert.equal(Object.hasOwn(res, "selector"), false);
  assert.equal(Object.hasOwn(res, "lastError"), false);
  assert.ok(res.polls >= 2, `expected polls >= 2, got ${res.polls}`);
  assert.ok(res.elapsedMs >= 150, `expected elapsedMs >= 150, got ${res.elapsedMs}`);
});

test("waitForCondition executes exactly one poll when timeoutMs === 0", async () => {
  let count = 0;
  const fakeClient = {
    async call() {
      count += 1;
      return cdpValue({ matched: false });
    },
  };

  const res = await waitForCondition(fakeClient, {
    pageId: "page-zero",
    selector: "#nope",
    timeoutMs: 0,
  });

  assert.equal(count, 1);
  assert.equal(res.polls, 1);
  assert.equal(res.matched, false);
  assert.equal(res.timedOut, true);
  assert.equal(res.timeoutMs, 0);
});

test("waitForCondition clamps timeoutMs/pollMs and applies defaults when omitted", async () => {
  const instantClient = {
    async call() {
      return cdpValue({ matched: true });
    },
  };

  const clamped = await waitForCondition(instantClient, {
    pageId: "page-clamp",
    selector: "#ok",
    timeoutMs: 999999,
    pollMs: 1,
  });
  assert.equal(clamped.timeoutMs, MAX_TIMEOUT_MS);
  assert.equal(clamped.pollMs, MIN_POLL_MS);

  const clampedMaxPoll = await waitForCondition(instantClient, {
    pageId: "page-clamp-2",
    selector: "#ok",
    pollMs: 999999,
  });
  assert.equal(clampedMaxPoll.pollMs, MAX_POLL_MS);

  const defaults = await waitForCondition(instantClient, {
    pageId: "page-defaults",
    text: "Ready",
  });
  assert.equal(defaults.state, "visible");
  assert.equal(defaults.timeoutMs, DEFAULT_TIMEOUT_MS);
  assert.equal(defaults.pollMs, DEFAULT_POLL_MS);
});

// ---------------------------------------------------------------------------
// 5. 参数校验
// ---------------------------------------------------------------------------
test("waitForCondition rejects invalid parameters with ERR_INVALID_PARAMS", async () => {
  const fakeClient = {
    async call() {
      throw new Error("should not be called");
    },
  };

  const invalidCases = [
    ["missing pageId", { selector: "#a" }],
    ["empty pageId", { pageId: "", selector: "#a" }],
    ["neither selector nor text", { pageId: "p1" }],
    ["empty-string selector", { pageId: "p1", selector: "" }],
    ["non-string text", { pageId: "p1", text: 123 }],
    ["invalid state", { pageId: "p1", selector: "#a", state: "attached" }],
    ["non-finite timeoutMs (NaN)", { pageId: "p1", selector: "#a", timeoutMs: Number.NaN }],
    ["non-finite timeoutMs (Infinity)", { pageId: "p1", selector: "#a", timeoutMs: Number.POSITIVE_INFINITY }],
    ["non-finite pollMs", { pageId: "p1", selector: "#a", pollMs: Number.NaN }],
  ];

  for (const [label, args] of invalidCases) {
    await assert.rejects(
      () => waitForCondition(fakeClient, args),
      (err) => err instanceof Error && err.code === "ERR_INVALID_PARAMS",
      `case "${label}" must reject with ERR_INVALID_PARAMS`
    );
  }
});

// ---------------------------------------------------------------------------
// 6. 错误处理
// ---------------------------------------------------------------------------
test("waitForCondition error handling: selectorError, hard kernel errors, transient timeout and transport errors", async () => {
  // 6a. Page reports selectorError => ERR_INVALID_PARAMS immediately on 1st poll
  let selectorErrCalls = 0;
  await assert.rejects(
    () =>
      waitForCondition(
        {
          async call() {
            selectorErrCalls += 1;
            return cdpValue({ matched: false, selectorError: "SyntaxError: bad selector" });
          },
        },
        { pageId: "p1", selector: INVALID_SELECTOR_SENTINEL, timeoutMs: 200, pollMs: 20 }
      ),
    (err) => err instanceof Error && err.code === "ERR_INVALID_PARAMS"
  );
  assert.equal(selectorErrCalls, 1);

  // 6b. Hard kernel error is rethrown unchanged
  const humanErr = Object.assign(new Error("Human user has taken control"), {
    code: "ERR_HUMAN_IN_CONTROL",
  });
  let hardErrCalls = 0;
  await assert.rejects(
    () =>
      waitForCondition(
        {
          async call() {
            hardErrCalls += 1;
            throw humanErr;
          },
        },
        { pageId: "p1", selector: "#a", timeoutMs: 200, pollMs: 20 }
      ),
    (err) => err === humanErr && err.code === "ERR_HUMAN_IN_CONTROL"
  );
  assert.equal(hardErrCalls, 1);

  // 6c. Transient ERR_TIMEOUT keeps polling and surfaces as lastError on timeout result
  const timeoutRes = await waitForCondition(
    {
      async call() {
        throw Object.assign(new Error("RPC call timed out"), { code: "ERR_TIMEOUT" });
      },
    },
    { pageId: "p1", selector: "#a", timeoutMs: 120, pollMs: 20 }
  );
  assert.equal(timeoutRes.matched, false);
  assert.equal(timeoutRes.timedOut, true);
  assert.ok(timeoutRes.polls >= 2);
  assert.equal(typeof timeoutRes.lastError, "string");
  assert.ok(timeoutRes.lastError.length > 0);

  // 6d. Transient transport error ("UDS connection closed") keeps polling and surfaces as lastError
  const transportRes = await waitForCondition(
    {
      async call() {
        throw new Error("UDS connection closed");
      },
    },
    { pageId: "p1", selector: "#a", timeoutMs: 120, pollMs: 20 }
  );
  assert.equal(transportRes.matched, false);
  assert.equal(transportRes.timedOut, true);
  assert.ok(transportRes.polls >= 2);
  assert.equal(typeof transportRes.lastError, "string");
  assert.ok(transportRes.lastError.includes("UDS connection closed"));
});

test("waitForCondition lastError reflects only the most recent poll", async () => {
  let pollCount = 0;
  const fakeClient = {
    async call() {
      pollCount += 1;
      if (pollCount === 1) {
        throw new Error("UDS connection closed");
      }
      return cdpValue({ matched: false });
    },
  };

  const result = await waitForCondition(fakeClient, {
    pageId: "pg_1",
    selector: "#never",
    timeoutMs: 150,
    pollMs: 20,
  });

  assert.equal(result.matched, false);
  assert.equal(result.timedOut, true);
  assert.ok(result.polls >= 2, `expected polls >= 2, got ${result.polls}`);
  assert.equal(
    Object.hasOwn(result, "lastError"),
    false,
    `expected no stale lastError after healthy polls, got ${JSON.stringify(result.lastError)}`
  );
});

test("waitForCondition rethrows uncoded non-transport errors immediately", async () => {
  const bugErr = new TypeError("client.call is not a function");
  let callCount = 0;
  const fakeClient = {
    async call() {
      callCount += 1;
      throw bugErr;
    },
  };

  await assert.rejects(
    () =>
      waitForCondition(fakeClient, {
        pageId: "pg_1",
        selector: "#x",
        timeoutMs: 5000,
        pollMs: 20,
      }),
    (err) => err === bugErr
  );
  assert.equal(callCount, 1);
});

test("waitForCondition does not swallow coded kernel hard error even if message contains transport snippet", async () => {
  const kernelErr = new Error("Upstream detail: UDS connection closed");
  kernelErr.code = "ERR_HUMAN_IN_CONTROL";
  let callCount = 0;
  const fakeClient = {
    async call() {
      callCount += 1;
      throw kernelErr;
    },
  };

  await assert.rejects(
    () =>
      waitForCondition(fakeClient, {
        pageId: "pg_1",
        selector: "#x",
        timeoutMs: 1000,
        pollMs: 20,
      }),
    (err) => err === kernelErr && err.code === "ERR_HUMAN_IN_CONTROL"
  );
  assert.equal(callCount, 1);
});

test("buildWaitExpression evaluates lazily by state and handles null body and opacity 0.0", () => {
  // 1. present/absent skips layout calls (getComputedStyle, getBoundingClientRect, body.innerText)
  let styleCalls = 0;
  let rectCalls = 0;
  let innerTextReads = 0;
  let childNodesReads = 0;

  const presentDoc = {
    querySelectorAll(sel) {
      if (sel === "#ok") {
        return [
          {
            getBoundingClientRect() {
              rectCalls += 1;
              return { width: 10, height: 10 };
            },
          },
        ];
      }
      return [];
    },
    body: {
      nodeType: 1,
      tagName: "BODY",
      get innerText() {
        innerTextReads += 1;
        return "hello";
      },
      get childNodes() {
        childNodesReads += 1;
        return [{ nodeType: 3, nodeValue: "hello" }];
      },
    },
  };
  const presentWin = {
    getComputedStyle() {
      styleCalls += 1;
      return { display: "block", visibility: "visible", opacity: "1" };
    },
  };

  const rPresent = JSON.parse(
    new Function("document", "window", "getComputedStyle", `return ${buildWaitExpression({ selector: "#ok", text: "hello", state: "present" })}`)(
      presentDoc,
      presentWin,
      presentWin.getComputedStyle
    )
  );
  assert.equal(rPresent.matched, true);
  assert.equal(styleCalls, 0, "present must not call getComputedStyle");
  assert.equal(rectCalls, 0, "present must not call getBoundingClientRect");
  assert.equal(innerTextReads, 0, "present must not read body.innerText");
  assert.ok(childNodesReads > 0);

  // 2. visible/hidden skips full DOM text traversal (body.childNodes)
  childNodesReads = 0;
  const rVisible = JSON.parse(
    new Function("document", "window", "getComputedStyle", `return ${buildWaitExpression({ text: "hello", state: "visible" })}`)(
      presentDoc,
      presentWin,
      presentWin.getComputedStyle
    )
  );
  assert.equal(rVisible.matched, true);
  assert.equal(innerTextReads, 1);
  assert.equal(childNodesReads, 0, "visible text check must not walk body.childNodes");

  // 3. document.body === null is safe
  const nullBodyDoc = { querySelectorAll: () => [], body: null };
  for (const [state, expected] of [
    ["visible", false],
    ["present", false],
    ["hidden", true],
    ["absent", true],
  ]) {
    const res = JSON.parse(
      new Function("document", "window", "getComputedStyle", `return ${buildWaitExpression({ text: "any", state })}`)(
        nullBodyDoc,
        presentWin,
        presentWin.getComputedStyle
      )
    );
    assert.equal(res.matched, expected, `null body for state=${state}`);
  }

  // 4. opacity: "0.0" counts as hidden
  const zeroOpacityDoc = {
    querySelectorAll: () => [{ getBoundingClientRect: () => ({ width: 50, height: 20 }) }],
    body: null,
  };
  const zeroOpacityWin = {
    getComputedStyle: () => ({ display: "block", visibility: "visible", opacity: "0.0" }),
  };
  const rZeroOpacity = JSON.parse(
    new Function("document", "window", "getComputedStyle", `return ${buildWaitExpression({ selector: "#fade", state: "visible" })}`)(
      zeroOpacityDoc,
      zeroOpacityWin,
      zeroOpacityWin.getComputedStyle
    )
  );
  assert.equal(rZeroOpacity.matched, false);
});

test("waitForCondition surfaces exceptionDetails and clamps perCallTimeoutMs / negative timeoutMs", async () => {
  const seenTimeouts = [];
  const exRes = await waitForCondition(
    {
      async call(_m, _p, perCallTimeout) {
        seenTimeouts.push(perCallTimeout);
        return { exceptionDetails: { text: "Execution context was destroyed." } };
      },
    },
    { pageId: "pg_1", selector: "#x", timeoutMs: 60, pollMs: 20 }
  );
  assert.equal(exRes.matched, false);
  assert.equal(exRes.timedOut, true);
  assert.equal(exRes.lastError, "Execution context was destroyed.");
  // 首次尝试保留 1000ms 下限；后续尝试按剩余预算夹紧到 [100, 5000]。
  assert.equal(seenTimeouts[0], 1000);
  assert.ok(seenTimeouts.length >= 2, `expected >= 2 polls, got ${seenTimeouts.length}`);
  assert.ok(
    seenTimeouts.slice(1).every((t) => t === 100),
    `expected subsequent attempts clamped to 100ms, got ${JSON.stringify(seenTimeouts)}`
  );

  let highTimeoutSeen = 0;
  await waitForCondition(
    {
      async call(_m, _p, perCallTimeout) {
        highTimeoutSeen = perCallTimeout;
        return cdpValue({ matched: true });
      },
    },
    { pageId: "pg_1", selector: "#x", timeoutMs: 60000, pollMs: 20 }
  );
  assert.equal(highTimeoutSeen, 5000);

  let negPolls = 0;
  const negRes = await waitForCondition(
    {
      async call() {
        negPolls += 1;
        return cdpValue({ matched: false });
      },
    },
    { pageId: "pg_1", selector: "#x", timeoutMs: -50, pollMs: 20 }
  );
  assert.equal(negRes.timeoutMs, 0);
  assert.equal(negRes.timedOut, true);
  assert.equal(negPolls, 1);
});

test("waitForCondition retries whitelisted navigation ERR_INTERNAL errors but fails fast on other ERR_INTERNAL", async () => {
  // 1. 导航期 CDP 执行上下文销毁：允许重试直至后续命中
  let navAttempt = 0;
  const navRes = await waitForCondition(
    {
      async call() {
        navAttempt += 1;
        if (navAttempt === 1) {
          const e = new Error("Execution context was destroyed.");
          e.code = "ERR_INTERNAL";
          throw e;
        }
        if (navAttempt === 2) {
          const e = new Error("Cannot find context with specified id");
          e.code = "ERR_INTERNAL";
          throw e;
        }
        if (navAttempt === 3) {
          const e = new Error("Cannot find default execution context");
          e.code = "ERR_INTERNAL";
          throw e;
        }
        return cdpValue({ matched: true });
      },
    },
    { pageId: "pg_1", selector: "#after-nav", timeoutMs: 1000, pollMs: 20 }
  );
  assert.equal(navRes.matched, true);
  assert.equal(navRes.polls, 4);
  assert.equal("lastError" in navRes, false);

  // 2. 持续导航销毁直至超时：返回结构化超时并记录 lastError
  const navTimeout = await waitForCondition(
    {
      async call() {
        const e = new Error("Execution context was destroyed.");
        e.code = "ERR_INTERNAL";
        throw e;
      },
    },
    { pageId: "pg_1", selector: "#after-nav", timeoutMs: 80, pollMs: 20 }
  );
  assert.equal(navTimeout.matched, false);
  assert.equal(navTimeout.timedOut, true);
  assert.equal(navTimeout.lastError, "Execution context was destroyed.");

  // 3. 非白名单 ERR_INTERNAL（即使消息夹带传输层片段）：必须立即原样抛出，绝不 fall-through
  const hardInternal = new Error("Kernel internal error: UDS connection closed");
  hardInternal.code = "ERR_INTERNAL";
  let hardCalls = 0;
  await assert.rejects(
    () =>
      waitForCondition(
        {
          async call() {
            hardCalls += 1;
            throw hardInternal;
          },
        },
        { pageId: "pg_1", selector: "#x", timeoutMs: 1000, pollMs: 20 }
      ),
    (err) => err === hardInternal && err.code === "ERR_INTERNAL"
  );
  assert.equal(hardCalls, 1);
});

test("browser_wait_for waits for initial navigation settle right after page_open", async () => {
  const openTool = CORE_MCP_TOOLS.find((t) => t.name === "page_open");
  const waitTool = CORE_MCP_TOOLS.find((t) => t.name === "browser_wait_for");
  assert.ok(openTool && waitTool);

  let openedAt = 0;
  let firstEvalAt = 0;
  const fakeClient = {
    async openPage() {
      openedAt = Date.now();
      return { pageId: "pg_settle_test" };
    },
    async call(method) {
      if (method === "cdp.send" && firstEvalAt === 0) {
        firstEvalAt = Date.now();
      }
      return cdpValue({ matched: true });
    },
  };

  await openTool.invoke(fakeClient, { spaceId: "sp_1", url: "http://127.0.0.1:9999/test" });
  const res = await waitTool.invoke(fakeClient, {
    pageId: "pg_settle_test",
    selector: "#spinner",
    state: "hidden",
    timeoutMs: 1000,
    pollMs: 20,
  });

  assert.equal(res.matched, true);
  assert.ok(
    firstEvalAt - openedAt >= 340,
    `expected settle wait >= 340ms after page_open, got ${firstEvalAt - openedAt}ms`
  );
});

// ---------------------------------------------------------------------------
// 7. 多元素选择器与祖先可见性（querySelectorAll 语义）
// ---------------------------------------------------------------------------
test("buildWaitExpression multi-element selector: visible = ANY match visible, hidden = NO match visible", () => {
  const dom = {
    elements: {
      // 第 1 个 display:none，第 2 个可见 -> visible 必须命中，hidden 不得命中
      ".row": [
        { style: { visibility: "visible", display: "none", opacity: "1" }, rect: { width: 120, height: 32 } },
        { style: { visibility: "visible", display: "block", opacity: "1" }, rect: { width: 120, height: 32 } },
      ],
      // 全部不可见
      ".all-hidden": [
        { style: { visibility: "visible", display: "none", opacity: "1" }, rect: { width: 10, height: 10 } },
        { style: { visibility: "hidden", display: "block", opacity: "1" }, rect: { width: 10, height: 10 } },
        { style: { visibility: "visible", display: "block", opacity: "0" }, rect: { width: 10, height: 10 } },
      ],
      // 零匹配
      ".none": [],
    },
  };

  // 任意一个可见 -> visible 命中、hidden 不命中（单元素 querySelector 实现会在此处误判）
  assert.equal(evalWaitInDom({ selector: ".row", state: "visible" }, dom).parsed.matched, true);
  assert.equal(evalWaitInDom({ selector: ".row", state: "hidden" }, dom).parsed.matched, false);
  assert.equal(evalWaitInDom({ selector: ".row", state: "present" }, dom).parsed.matched, true);
  assert.equal(evalWaitInDom({ selector: ".row", state: "absent" }, dom).parsed.matched, false);

  // 全部不可见 -> hidden 命中
  assert.equal(evalWaitInDom({ selector: ".all-hidden", state: "visible" }, dom).parsed.matched, false);
  assert.equal(evalWaitInDom({ selector: ".all-hidden", state: "hidden" }, dom).parsed.matched, true);
  assert.equal(evalWaitInDom({ selector: ".all-hidden", state: "present" }, dom).parsed.matched, true);

  // 零匹配：present/visible 不命中，absent/hidden 命中
  assert.equal(evalWaitInDom({ selector: ".none", state: "present" }, dom).parsed.matched, false);
  assert.equal(evalWaitInDom({ selector: ".none", state: "absent" }, dom).parsed.matched, true);
  assert.equal(evalWaitInDom({ selector: ".none", state: "visible" }, dom).parsed.matched, false);
  assert.equal(evalWaitInDom({ selector: ".none", state: "hidden" }, dom).parsed.matched, true);

  // 多元素 + 文本仍为逻辑 AND
  const withText = { ...dom, bodyNodes: [{ tag: "DIV", children: ["Ready Now"] }], innerText: "Ready Now" };
  assert.equal(
    evalWaitInDom({ selector: ".row", text: "Ready Now", state: "visible" }, withText).parsed.matched,
    true
  );
  assert.equal(
    evalWaitInDom({ selector: ".all-hidden", text: "Ready Now", state: "visible" }, withText).parsed.matched,
    false
  );

  // 非法选择器仍在多元素路径上报告 selectorError
  const invalid = evalWaitInDom({ selector: INVALID_SELECTOR_SENTINEL, state: "visible" }, dom).parsed;
  assert.equal(invalid.matched, false);
  assert.equal(typeof invalid.selectorError, "string");
});

test("buildWaitExpression treats ancestor opacity 0 and visibility: collapse as hidden", () => {
  const dom = {
    elements: {
      "#collapsed": {
        style: { visibility: "collapse", display: "block", opacity: "1" },
        rect: { width: 50, height: 20 },
      },
      "#parent-fade": {
        style: { visibility: "visible", display: "block", opacity: "1" },
        rect: { width: 50, height: 20 },
        parents: [{ style: { visibility: "visible", display: "block", opacity: "0" } }],
      },
      "#grandparent-fade": {
        style: { visibility: "visible", display: "block", opacity: "1" },
        rect: { width: 50, height: 20 },
        parents: [
          { style: { visibility: "visible", display: "block", opacity: "1" } },
          { style: { visibility: "visible", display: "block", opacity: "0.0" } },
        ],
      },
      "#parent-visible": {
        style: { visibility: "visible", display: "block", opacity: "0.5" },
        rect: { width: 50, height: 20 },
        parents: [{ style: { visibility: "visible", display: "block", opacity: "0.5" } }],
      },
    },
  };

  for (const hiddenSel of ["#collapsed", "#parent-fade", "#grandparent-fade"]) {
    assert.equal(
      evalWaitInDom({ selector: hiddenSel, state: "visible" }, dom).parsed.matched,
      false,
      `${hiddenSel} must NOT match state='visible'`
    );
    assert.equal(
      evalWaitInDom({ selector: hiddenSel, state: "hidden" }, dom).parsed.matched,
      true,
      `${hiddenSel} MUST match state='hidden'`
    );
    // 祖先透明度不影响 present 判定
    assert.equal(
      evalWaitInDom({ selector: hiddenSel, state: "present" }, dom).parsed.matched,
      true
    );
  }

  // 非 0 祖先透明度不得误判
  assert.equal(evalWaitInDom({ selector: "#parent-visible", state: "visible" }, dom).parsed.matched, true);
  assert.equal(evalWaitInDom({ selector: "#parent-visible", state: "hidden" }, dom).parsed.matched, false);
});

test("buildWaitExpression DOM text walk uses a Set for ignored tags and still joins cross-node text", () => {
  const dom = {
    bodyNodes: [
      { tag: "CONSTRUCTOR", children: ["proto-like tag text"] },
      { tag: "DIV", children: ["Part A", { tag: "SPAN", children: ["Part B"] }] },
      { tag: "SCRIPT", children: ["SECRET_SCRIPT_TOKEN"] },
    ],
    innerText: "",
  };

  // 原型链同名标签不得被当作忽略标签（普通对象字面量查找的防御性回归）
  assert.equal(
    evalWaitInDom({ text: "proto-like tag text", state: "present" }, dom).parsed.matched,
    true
  );
  // 跨节点分段文本仍需回退到整页拼接匹配
  assert.equal(evalWaitInDom({ text: "Part APart B", state: "present" }, dom).parsed.matched, true);
  assert.equal(evalWaitInDom({ text: "Part BPart A", state: "present" }, dom).parsed.matched, false);
  // 单节点提前退出路径
  assert.equal(evalWaitInDom({ text: "Part A", state: "present" }, dom).parsed.matched, true);
  // 忽略标签依然被排除
  assert.equal(evalWaitInDom({ text: "SECRET_SCRIPT_TOKEN", state: "present" }, dom).parsed.matched, false);
  assert.equal(evalWaitInDom({ text: "SECRET_SCRIPT_TOKEN", state: "absent" }, dom).parsed.matched, true);

  const expr = buildWaitExpression({ text: "x", state: "present" });
  assert.ok(
    /new Set\(\[/.test(expr) || /Object\.create\(null\)/.test(expr),
    "IGNORED tag lookup must not be a plain object literal (prototype-key safety)"
  );
});

// ---------------------------------------------------------------------------
// 8. 参数归一化：validateWaitArgs 与整数截断
// ---------------------------------------------------------------------------
test("validateWaitArgs normalizes args and truncates fractional timeoutMs/pollMs", async () => {
  const normalized = validateWaitArgs({
    pageId: "pg_1",
    selector: "#ok",
    text: "Ready",
    state: "hidden",
    timeoutMs: 2500.9,
    pollMs: 33.7,
  });
  assert.equal(normalized.pageId, "pg_1");
  assert.equal(normalized.state, "hidden");
  assert.equal(normalized.hasSelector, true);
  assert.equal(normalized.hasText, true);
  assert.equal(normalized.timeoutMs, 2500);
  assert.equal(normalized.pollMs, 33);

  assert.throws(
    () => validateWaitArgs({ pageId: "pg_1" }),
    (err) => err.code === "ERR_INVALID_PARAMS"
  );
  assert.throws(
    () => validateWaitArgs(null),
    (err) => err.code === "ERR_INVALID_PARAMS"
  );

  const instantClient = {
    async call() {
      return cdpValue({ matched: true });
    },
  };
  const res = await waitForCondition(instantClient, {
    pageId: "pg_trunc",
    selector: "#ok",
    timeoutMs: 2500.9,
    pollMs: 33.7,
  });
  assert.equal(res.timeoutMs, 2500);
  assert.equal(res.pollMs, 33);

  const zero = await waitForCondition(instantClient, {
    pageId: "pg_trunc_zero",
    selector: "#ok",
    timeoutMs: 0.4,
    pollMs: 20.4,
  });
  assert.equal(zero.timeoutMs, 0);
  assert.equal(zero.pollMs, 20);
});

test("waitForCondition keeps the 1000ms floor only on the first attempt", async () => {
  const seen = [];
  const res = await waitForCondition(
    {
      async call(_m, _p, perCallTimeout) {
        seen.push(perCallTimeout);
        return cdpValue({ matched: false });
      },
    },
    { pageId: "pg_1", selector: "#x", timeoutMs: 300, pollMs: 20 }
  );
  assert.equal(res.timedOut, true);
  assert.equal(seen[0], 1000);
  assert.ok(seen.length >= 2, `expected >= 2 polls, got ${seen.length}`);
  for (const t of seen.slice(1)) {
    assert.ok(t >= 100 && t <= 5000, `subsequent perCallTimeoutMs must be in [100, 5000], got ${t}`);
  }
  assert.ok(seen[1] <= 300, `subsequent perCallTimeoutMs must not exceed remaining budget, got ${seen[1]}`);
});

// ---------------------------------------------------------------------------
// 9. ERR_CLIENT_CLOSED 终态快速失败
// ---------------------------------------------------------------------------
test("waitForCondition fails fast on ERR_CLIENT_CLOSED without retrying", async () => {
  // 9a. 带 code 的 ERR_CLIENT_CLOSED：1 次调用后立即抛出原对象
  const coded = Object.assign(new Error("Kernel client closed"), { code: "ERR_CLIENT_CLOSED" });
  let codedCalls = 0;
  await assert.rejects(
    () =>
      waitForCondition(
        {
          async call() {
            codedCalls += 1;
            throw coded;
          },
        },
        { pageId: "pg_closed", selector: "#a", timeoutMs: 5000, pollMs: 20 }
      ),
    (err) => err === coded && err.code === "ERR_CLIENT_CLOSED"
  );
  assert.equal(codedCalls, 1, "ERR_CLIENT_CLOSED must never be retried");

  // 9b. 带 code 且消息夹带传输层片段：仍为终态
  const codedSnippet = Object.assign(new Error("Client is not connected (ERR_CLIENT_CLOSED)"), {
    code: "ERR_CLIENT_CLOSED",
  });
  let snippetCalls = 0;
  await assert.rejects(
    () =>
      waitForCondition(
        {
          async call() {
            snippetCalls += 1;
            throw codedSnippet;
          },
        },
        { pageId: "pg_closed", selector: "#a", timeoutMs: 5000, pollMs: 20 }
      ),
    (err) => err === codedSnippet
  );
  assert.equal(snippetCalls, 1);

  // 9c. 未编码的关闭语义异常：同样不得被可重连片段误伤
  const uncoded = new Error("Client is closed");
  let uncodedCalls = 0;
  await assert.rejects(
    () =>
      waitForCondition(
        {
          async call() {
            uncodedCalls += 1;
            throw uncoded;
          },
        },
        { pageId: "pg_closed", selector: "#a", timeoutMs: 5000, pollMs: 20 }
      ),
    (err) => err === uncoded
  );
  assert.equal(uncodedCalls, 1);

  // 9d. 健康轮询之后出现 ERR_CLIENT_CLOSED：立即失败，不继续等到 timeoutMs
  let mixed = 0;
  await assert.rejects(
    () =>
      waitForCondition(
        {
          async call() {
            mixed += 1;
            if (mixed === 1) return cdpValue({ matched: false });
            throw coded;
          },
        },
        { pageId: "pg_closed", selector: "#a", timeoutMs: 5000, pollMs: 20 }
      ),
    (err) => err === coded
  );
  assert.equal(mixed, 2);
});

// ---------------------------------------------------------------------------
// 10. AbortSignal 取消
// ---------------------------------------------------------------------------
test("waitForCondition rejects immediately for an already-aborted signal without polling", async () => {
  let calls = 0;
  const fakeClient = {
    async call() {
      calls += 1;
      return cdpValue({ matched: true });
    },
  };

  await assert.rejects(
    () =>
      waitForCondition(
        fakeClient,
        { pageId: "pg_abort", selector: "#a", timeoutMs: 5000, pollMs: 20 },
        { signal: AbortSignal.abort() }
      ),
    (err) => err.code === "ERR_WAIT_ABORTED"
  );
  assert.equal(calls, 0, "pre-aborted signal must not issue any CDP call");
});

test("waitForCondition aborts mid-wait promptly instead of waiting for timeoutMs", async () => {
  const controller = new AbortController();
  let calls = 0;
  const fakeClient = {
    async call() {
      calls += 1;
      return cdpValue({ matched: false });
    },
  };

  const startedAt = Date.now();
  const pending = waitForCondition(
    fakeClient,
    { pageId: "pg_abort", selector: "#never", timeoutMs: 30000, pollMs: 2000 },
    { signal: controller.signal }
  );
  setTimeout(() => controller.abort(new Error("caller cancelled")), 60);

  await assert.rejects(
    () => pending,
    (err) =>
      err instanceof Error &&
      err.code === "ERR_WAIT_ABORTED" &&
      err.message === "caller cancelled" &&
      err.cause instanceof Error
  );
  const elapsed = Date.now() - startedAt;
  assert.ok(elapsed < 1500, `abort must not wait for timeoutMs (30000ms), took ${elapsed}ms`);
  assert.ok(calls >= 1, "at least one poll must have been issued before the abort");
});

test("waitForCondition clears its pending poll sleep timer immediately when aborted", async () => {
  const realSetTimeout = globalThis.setTimeout;
  const realClearTimeout = globalThis.clearTimeout;
  const pendingPollTimers = new Set();

  globalThis.setTimeout = (fn, ms, ...rest) => {
    const handle = realSetTimeout(fn, ms, ...rest);
    if (ms === 2000) pendingPollTimers.add(handle);
    return handle;
  };
  globalThis.clearTimeout = (handle) => {
    pendingPollTimers.delete(handle);
    return realClearTimeout(handle);
  };

  const controller = new AbortController();
  try {
    const pending = waitForCondition(
      {
        async call() {
          return cdpValue({ matched: false });
        },
      },
      { pageId: "pg_abort_timer", selector: "#never", timeoutMs: 30000, pollMs: 2000 },
      { signal: controller.signal }
    );
    // 让首轮轮询完成并进入 2000ms 的轮询 sleep
    await new Promise((resolve) => realSetTimeout(resolve, 40));
    controller.abort();
    await assert.rejects(() => pending, (err) => err.code === "ERR_WAIT_ABORTED");
  } finally {
    globalThis.setTimeout = realSetTimeout;
    globalThis.clearTimeout = realClearTimeout;
  }

  assert.equal(
    pendingPollTimers.size,
    0,
    "abort must clearTimeout the pending poll sleep instead of leaving it armed"
  );
});

test("waitForCondition aborts an in-flight CDP call promptly", async () => {
  const controller = new AbortController();
  let callCount = 0;
  const fakeClient = {
    call() {
      callCount += 1;
      return new Promise(() => {}); // 永不返回
    },
  };

  const startedAt = Date.now();
  const pending = waitForCondition(
    fakeClient,
    { pageId: "pg_hang", selector: "#x", timeoutMs: 30000, pollMs: 20 },
    { signal: controller.signal }
  );
  setTimeout(() => controller.abort("caller gave up"), 40);

  await assert.rejects(
    () => pending,
    (err) => err.code === "ERR_WAIT_ABORTED" && err.message === "caller gave up"
  );
  assert.ok(Date.now() - startedAt < 1500, "abort must interrupt the in-flight call");
  assert.equal(callCount, 1);
});

test("waitForCondition still completes normally when the signal is never aborted", async () => {
  const controller = new AbortController();
  let calls = 0;
  const fakeClient = {
    async call() {
      calls += 1;
      if (calls < 2) return cdpValue({ matched: false });
      return cdpValue({ matched: true });
    },
  };

  const res = await waitForCondition(
    fakeClient,
    { pageId: "pg_ok", selector: "#ready", timeoutMs: 1000, pollMs: 20 },
    { signal: controller.signal }
  );
  assert.equal(res.matched, true);
  assert.equal(res.polls, 2);
});

// ---------------------------------------------------------------------------
// 11. 工具层：先校验参数，再等待导航稳定
// ---------------------------------------------------------------------------
test("browser_wait_for validates args before the initial navigation settle wait", async () => {
  const openTool = CORE_MCP_TOOLS.find((t) => t.name === "page_open");
  const waitTool = CORE_MCP_TOOLS.find((t) => t.name === "browser_wait_for");
  assert.ok(openTool && waitTool);

  let openedAt = 0;
  let callCount = 0;
  let firstEvalAt = 0;
  const fakeClient = {
    async openPage() {
      openedAt = Date.now();
      return { pageId: "pg_invalid_args" };
    },
    async call() {
      callCount += 1;
      if (firstEvalAt === 0) firstEvalAt = Date.now();
      return cdpValue({ matched: true });
    },
  };

  await openTool.invoke(fakeClient, { spaceId: "sp_1", url: "http://127.0.0.1:9999/test" });

  const startedAt = Date.now();
  await assert.rejects(
    () =>
      waitTool.invoke(fakeClient, {
        pageId: "pg_invalid_args",
        selector: "#a",
        state: "attached",
        timeoutMs: 1000,
      }),
    (err) => err instanceof Error && err.code === "ERR_INVALID_PARAMS"
  );
  const invalidElapsed = Date.now() - startedAt;
  assert.ok(
    invalidElapsed < 150,
    `invalid args must fail fast without the 380ms settle sleep, took ${invalidElapsed}ms`
  );
  assert.equal(callCount, 0, "invalid args must never reach the kernel");

  // settle 标记未被消耗：随后的合法调用仍会等待初始导航稳定
  const res = await waitTool.invoke(fakeClient, {
    pageId: "pg_invalid_args",
    selector: "#spinner",
    state: "hidden",
    timeoutMs: 1000,
    pollMs: 20,
  });
  assert.equal(res.matched, true);
  assert.equal(callCount, 1);
  assert.ok(
    firstEvalAt - openedAt >= 340,
    `expected settle wait >= 340ms after page_open, got ${firstEvalAt - openedAt}ms`
  );
});
