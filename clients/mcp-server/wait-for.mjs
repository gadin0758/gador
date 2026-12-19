// 网页条件轮询工具：通过 CDP Runtime.evaluate 等待 CSS 选择器或页面文本达到指定状态。

export const WAIT_STATES = ["visible", "hidden", "present", "absent"];
export const DEFAULT_TIMEOUT_MS = 10000;
export const MAX_TIMEOUT_MS = 120000;
export const DEFAULT_POLL_MS = 100;
export const MIN_POLL_MS = 20;
export const MAX_POLL_MS = 2000;

const TRANSPORT_ERROR_CODES = new Set([
  "EPIPE",
  "ECONNRESET",
  "ECONNREFUSED",
  "ENOENT",
  "ERR_STREAM_WRITE_AFTER_END",
  "ERR_SOCKET_CLOSED",
]);

const TRANSPORT_ERROR_SNIPPETS = [
  "UDS connection closed",
  "Client is not connected",
  "This socket has been ended",
  "write EPIPE",
];

// 终态错误码：一旦出现即代表本次等待不可继续（客户端已关闭 / 调用方主动取消），
// 绝不可重试，也绝不可被传输层片段匹配误判为瞬态。
const NON_TRANSIENT_ERROR_CODES = new Set([
  "ERR_CLIENT_CLOSED",
  "ERR_WAIT_ABORTED",
]);

// 未编码（无 code）异常中命中以下片段时同样视为终态错误，避免 "Client is closed" 之类
// 的关闭语义被 "Client is not connected" 之类的可重连片段误伤。
const NON_TRANSIENT_ERROR_SNIPPETS = [
  "ERR_CLIENT_CLOSED",
  "Client is closed",
  "client closed",
];

// 页面导航切换执行上下文时，内核将 CDP 级 error 统一映射为 ERR_INTERNAL；
// 仅对以下明确属于导航瞬态上下文销毁的消息片段放行重试，其余 ERR_INTERNAL 一律快速失败。
const TRANSIENT_CDP_INTERNAL_SNIPPETS = [
  "Execution context was destroyed",
  "Cannot find context with specified id",
  "Cannot find default execution context",
  "Inspected target navigated or closed",
];

/**
 * 构造带 ERR_INVALID_PARAMS 错误码的参数校验异常。
 * @param {string} message 错误描述
 * @returns {Error & { code: string }}
 */
function invalidParamsError(message) {
  const err = new Error(message);
  err.code = "ERR_INVALID_PARAMS";
  return err;
}

/**
 * 构造取消异常（不可重试）。保留 signal.reason 以便调用方追溯取消原因。
 * @param {AbortSignal | undefined} signal
 * @returns {Error & { code: string, reason?: unknown }}
 */
function abortError(signal) {
  const reason = signal?.reason;
  const message =
    typeof reason === "string" && reason.length > 0
      ? reason
      : reason instanceof Error && reason.message
        ? reason.message
        : "Wait aborted by AbortSignal";
  const err = new Error(message);
  err.code = "ERR_WAIT_ABORTED";
  if (reason !== undefined) {
    err.reason = reason;
    if (reason instanceof Error) err.cause = reason;
  }
  return err;
}

/**
 * signal 已取消时抛出 ERR_WAIT_ABORTED。
 * @param {AbortSignal | undefined} signal
 */
function throwIfAborted(signal) {
  if (signal?.aborted) {
    throw abortError(signal);
  }
}

/**
 * 可被 AbortSignal 立即打断的 sleep：取消时立刻 clearTimeout 并移除监听，
 * 不会让事件循环残留到原定唤醒时刻。
 * @param {number} ms
 * @param {AbortSignal | undefined} signal
 * @returns {Promise<void>}
 */
function sleepWithAbort(ms, signal) {
  return new Promise((resolve, reject) => {
    if (signal?.aborted) {
      reject(abortError(signal));
      return;
    }
    let timer = null;
    const onAbort = () => {
      if (timer !== null) clearTimeout(timer);
      signal.removeEventListener("abort", onAbort);
      reject(abortError(signal));
    };
    timer = setTimeout(() => {
      signal?.removeEventListener("abort", onAbort);
      resolve();
    }, ms);
    signal?.addEventListener("abort", onAbort, { once: true });
  });
}

/**
 * 发起单次 CDP 调用，并在调用进行中响应 AbortSignal（无需等待内核返回）。
 * 无论成功、失败还是取消，都在 finally 中移除监听，避免信号对象上的监听泄漏。
 * @param {{ call: Function }} client
 * @param {string} method
 * @param {object} params
 * @param {number} timeoutMs
 * @param {AbortSignal | undefined} signal
 */
async function callWithAbort(client, method, params, timeoutMs, signal) {
  if (!signal) {
    return client.call(method, params, timeoutMs);
  }
  if (signal.aborted) {
    throw abortError(signal);
  }
  let onAbort;
  const aborted = new Promise((_resolve, reject) => {
    onAbort = () => reject(abortError(signal));
    signal.addEventListener("abort", onAbort, { once: true });
  });
  try {
    return await Promise.race([client.call(method, params, timeoutMs), aborted]);
  } finally {
    signal.removeEventListener("abort", onAbort);
  }
}

// For snapshot reads, never retry transport or authorization failures.
export function isNavigationContextError(err) {
  return err?.code === "ERR_INTERNAL" &&
    TRANSIENT_CDP_INTERNAL_SNIPPETS.some((snippet) => String(err.message).includes(snippet));
}

/**
 * 判断异常是否属于可重试的瞬态错误（单次调用超时、传输层断连，或导航切换导致的 CDP 上下文销毁）。
 * 其余错误（其他内核硬错误、客户端已关闭、调用方取消及未编码的非传输层异常）均需立即原样抛出。
 * @param {unknown} err
 * @returns {boolean}
 */
function isTransientError(err) {
  if (!err) return false;
  const msg = typeof err.message === "string" ? err.message : String(err);
  if (typeof err.code === "string" && err.code.length > 0) {
    if (NON_TRANSIENT_ERROR_CODES.has(err.code)) {
      return false;
    }
    if (err.code === "ERR_TIMEOUT" || TRANSPORT_ERROR_CODES.has(err.code)) {
      return true;
    }
    return isNavigationContextError(err);
  }
  if (NON_TRANSIENT_ERROR_SNIPPETS.some((snippet) => msg.includes(snippet))) {
    return false;
  }
  return TRANSPORT_ERROR_SNIPPETS.some((snippet) => msg.includes(snippet));
}

/**
 * 将毫秒值夹紧到指定闭区间（先截断为整数，与 inputSchema 的 integer 约束保持一致）。
 * @param {number} value
 * @param {number} min
 * @param {number} max
 * @returns {number}
 */
function clamp(value, min, max) {
  return Math.min(max, Math.max(min, Math.trunc(value)));
}

/**
 * 校验并归一化 wait_for 参数（纯函数、无副作用）。
 * 在任何轮询与页面稳定等待之前调用，保证非法参数立即以 ERR_INVALID_PARAMS 失败。
 * @param {unknown} args
 * @returns {{ pageId: string, selector?: string, text?: string, state: string, hasSelector: boolean, hasText: boolean, timeoutMs: number, pollMs: number }}
 */
export function validateWaitArgs(args) {
  if (!args || typeof args !== "object") {
    throw invalidParamsError("args must be an object");
  }

  const { pageId, selector, text } = args;
  if (typeof pageId !== "string" || pageId.length === 0) {
    throw invalidParamsError("pageId must be a non-empty string");
  }

  const hasSelector = selector !== undefined;
  const hasText = text !== undefined;
  if (hasSelector && (typeof selector !== "string" || selector.length === 0)) {
    throw invalidParamsError("selector must be a non-empty string when provided");
  }
  if (hasText && (typeof text !== "string" || text.length === 0)) {
    throw invalidParamsError("text must be a non-empty string when provided");
  }
  if (!hasSelector && !hasText) {
    throw invalidParamsError("at least one of selector or text must be provided");
  }

  const state = args.state === undefined ? "visible" : args.state;
  if (typeof state !== "string" || !WAIT_STATES.includes(state)) {
    throw invalidParamsError(`state must be one of: ${WAIT_STATES.join(", ")}`);
  }

  if (
    args.timeoutMs !== undefined &&
    (typeof args.timeoutMs !== "number" || !Number.isFinite(args.timeoutMs))
  ) {
    throw invalidParamsError("timeoutMs must be a finite number");
  }
  if (
    args.pollMs !== undefined &&
    (typeof args.pollMs !== "number" || !Number.isFinite(args.pollMs))
  ) {
    throw invalidParamsError("pollMs must be a finite number");
  }

  const timeoutMs =
    args.timeoutMs === undefined
      ? DEFAULT_TIMEOUT_MS
      : clamp(args.timeoutMs, 0, MAX_TIMEOUT_MS);
  const pollMs =
    args.pollMs === undefined
      ? DEFAULT_POLL_MS
      : clamp(args.pollMs, MIN_POLL_MS, MAX_POLL_MS);

  return { pageId, selector, text, state, hasSelector, hasText, timeoutMs, pollMs };
}

/**
 * 构造在页面顶层文档中执行的自调用检查表达式（纯函数、无注入风险）。
 *
 * 选择器语义基于 document.querySelectorAll（多元素）：
 * - present：至少匹配 1 个节点
 * - absent：匹配 0 个节点
 * - visible：任意 1 个匹配节点可见
 * - hidden：没有任何匹配节点可见（含 0 匹配）
 *
 * 文本语义独立于选择器，始终针对 document.body 判定；两者同时给出时为逻辑 AND。
 * @param {{ selector?: string, text?: string, state?: string }} spec
 * @returns {string}
 */
export function buildWaitExpression({ selector, text, state = "visible" } = {}) {
  const selectorLiteral =
    typeof selector === "string" && selector.length > 0
      ? JSON.stringify(selector)
      : "null";
  const textLiteral =
    typeof text === "string" && text.length > 0 ? JSON.stringify(text) : "null";
  const stateLiteral = JSON.stringify(state);

  return `(() => {
  try {
    const sel = ${selectorLiteral};
    const txt = ${textLiteral};
    const state = ${stateLiteral};
    const out = { matched: false };

    const needVisibility = state === "visible" || state === "hidden";
    const resolveStyle =
      typeof getComputedStyle === "function"
        ? getComputedStyle
        : typeof window !== "undefined" && typeof window.getComputedStyle === "function"
          ? window.getComputedStyle
          : null;

    // 单节点可见性：visibility hidden/collapse、display none、自身 opacity 0、祖先 opacity 0、零尺寸均视为不可见。
    const isVisible = (el) => {
      if (!el || typeof el !== "object") return false;
      const style = resolveStyle ? resolveStyle(el) : null;
      if (!style) return false;
      if (style.visibility === "hidden" || style.visibility === "collapse") return false;
      if (style.display === "none") return false;
      if (style.opacity === "0" || parseFloat(style.opacity) === 0) return false;
      let parent = el.parentElement;
      let guard = 0;
      while (parent && guard < 256) {
        const parentStyle = resolveStyle ? resolveStyle(parent) : null;
        if (parentStyle && parseFloat(parentStyle.opacity) === 0) return false;
        parent = parent.parentElement;
        guard += 1;
      }
      const rect =
        typeof el.getBoundingClientRect === "function" ? el.getBoundingClientRect() : null;
      return Boolean(rect && rect.width > 0 && rect.height > 0);
    };

    let selectorOk = true;
    if (sel !== null) {
      let nodes = [];
      try {
        const list = document.querySelectorAll(sel);
        if (list && typeof list.length === "number") {
          for (let i = 0; i < list.length; i += 1) {
            nodes.push(list[i]);
          }
        }
      } catch (err) {
        return JSON.stringify({
          matched: false,
          selectorError: String(err && err.message ? err.message : err),
        });
      }
      const found = nodes.length > 0;
      if (state === "present") {
        selectorOk = found;
      } else if (state === "absent") {
        selectorOk = !found;
      } else if (needVisibility) {
        let anyVisible = false;
        for (let i = 0; i < nodes.length; i += 1) {
          if (isVisible(nodes[i])) {
            anyVisible = true;
            break;
          }
        }
        selectorOk = state === "visible" ? anyVisible : !anyVisible;
      } else {
        selectorOk = false;
      }
    }

    let textOk = true;
    if (txt !== null && selectorOk) {
      const body = document && document.body ? document.body : null;
      if (needVisibility) {
        const textVisible = body ? String(body.innerText || "").includes(txt) : false;
        textOk = state === "visible" ? textVisible : !textVisible;
      } else if (state === "present" || state === "absent") {
        let textInDom = false;
        if (body) {
          const IGNORED = new Set(["SCRIPT", "STYLE", "NOSCRIPT", "TEMPLATE"]);
          const chunks = [];
          const stack = [body];
          while (stack.length > 0 && !textInDom) {
            const node = stack.pop();
            if (!node) continue;
            if (node.nodeType === 3) {
              const value = node.nodeValue;
              if (value) {
                // 单个文本节点已完整包含目标文本时立即结束遍历，避免整页拼接。
                if (value.includes(txt)) {
                  textInDom = true;
                  break;
                }
                chunks.push(value);
              }
              continue;
            }
            if (node.nodeType === 1) {
              const tag = node.tagName ? String(node.tagName).toUpperCase() : "";
              if (IGNORED.has(tag)) continue;
            }
            const children = node.childNodes;
            if (children && children.length > 0) {
              for (let i = children.length - 1; i >= 0; i -= 1) {
                stack.push(children[i]);
              }
            }
          }
          // 目标文本跨节点分段时，才回退到整页拼接匹配。
          if (!textInDom) {
            textInDom = chunks.join("").includes(txt);
          }
        }
        textOk = state === "present" ? textInDom : !textInDom;
      } else {
        textOk = false;
      }
    }

    out.matched = (sel !== null || txt !== null) && selectorOk && textOk;
    return JSON.stringify(out);
  } catch (err) {
    return JSON.stringify({
      matched: false,
      evalError: String(err && err.message ? err.message : err),
    });
  }
})()`;
}

/**
 * 轮询受管页面直到选择器/文本满足目标状态，或预算耗尽返回结构化超时结果。
 * @param {{ call: (method: string, params: object, timeoutMs?: number) => Promise<any> }} client
 * @param {{ pageId: string, selector?: string, text?: string, state?: string, timeoutMs?: number, pollMs?: number }} args
 * @param {{ signal?: AbortSignal }} [options] 可选 AbortSignal；取消时以 ERR_WAIT_ABORTED 立即拒绝（不重试）。
 */
export async function waitForCondition(client, args, { signal } = {}) {
  const { pageId, selector, text, state, hasSelector, hasText, timeoutMs, pollMs } =
    validateWaitArgs(args);

  throwIfAborted(signal);

  const expression = buildWaitExpression({ selector, text, state });
  const startTime = Date.now();
  let polls = 0;
  let lastError;

  while (true) {
    throwIfAborted(signal);
    const elapsed = Date.now() - startTime;
    // 首次尝试保留 1000ms 下限（兼容刚导航完的慢首帧）；后续尝试按剩余预算夹紧到 [100, 5000]。
    const perCallTimeoutMs =
      polls === 0
        ? clamp(timeoutMs - elapsed, 1000, 5000)
        : clamp(timeoutMs - elapsed, 100, 5000);
    polls += 1;
    lastError = undefined;

    let res;
    let callFailed = false;
    try {
      res = await callWithAbort(
        client,
        "cdp.send",
        {
          pageId,
          cdpMethod: "Runtime.evaluate",
          cdpParams: {
            expression,
            returnByValue: true,
          },
        },
        perCallTimeoutMs,
        signal
      );
    } catch (err) {
      if (!isTransientError(err)) {
        throw err;
      }
      lastError = err instanceof Error ? err.message : String(err);
      callFailed = true;
    }

    // 取消优先于本轮结果：调用方已明确放弃等待。
    throwIfAborted(signal);

    if (!callFailed) {
      const raw = res?.result?.value;
      if (typeof raw !== "string") {
        const exceptionText =
          res?.exceptionDetails?.exception?.description ||
          res?.exceptionDetails?.text;
        lastError =
          typeof exceptionText === "string" && exceptionText.length > 0
            ? exceptionText
            : "Runtime.evaluate returned a missing or non-string value";
      } else {
        let parsed;
        try {
          parsed = JSON.parse(raw);
        } catch (err) {
          lastError = `Failed to parse evaluate result: ${
            err instanceof Error ? err.message : String(err)
          }`;
        }

        if (parsed && typeof parsed === "object") {
          if (typeof parsed.selectorError === "string" && parsed.selectorError.length > 0) {
            throw invalidParamsError(`Invalid CSS selector: ${parsed.selectorError}`);
          }
          if (typeof parsed.evalError === "string" && parsed.evalError.length > 0) {
            lastError = parsed.evalError;
          } else if (parsed.matched === true) {
            const success = {
              matched: true,
              pageId,
              state,
              elapsedMs: Date.now() - startTime,
              polls,
              timeoutMs,
              pollMs,
            };
            if (hasSelector) success.selector = selector;
            if (hasText) success.text = text;
            return success;
          }
        }
      }
    }

    const afterElapsed = Date.now() - startTime;
    const remaining = timeoutMs - afterElapsed;
    if (remaining <= 0) {
      break;
    }
    await sleepWithAbort(Math.min(pollMs, remaining), signal);
  }

  throwIfAborted(signal);

  const timedOutResult = {
    matched: false,
    timedOut: true,
    pageId,
    state,
    elapsedMs: Date.now() - startTime,
    polls,
    timeoutMs,
    pollMs,
  };
  if (hasSelector) timedOutResult.selector = selector;
  if (hasText) timedOutResult.text = text;
  if (lastError !== undefined) timedOutResult.lastError = lastError;
  return timedOutResult;
}
