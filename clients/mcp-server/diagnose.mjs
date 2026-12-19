// One bounded sample in the owned top-level document. No CDP domain toggles,
// console monkey-patches, reloads, network calls or retained page histories.
import { beginInspection, finishInspection } from "./page-inspection.mjs";
import { reject } from "./observe.mjs";

// This function is serialized and run in the renderer. Do not transfer page
// text, error messages, URLs, headers, request bodies or exception objects.
async function collect(ms) {
  const sensitive = () =>
    document.querySelector(
      'form:not([role="search"]),input[autocomplete~="one-time-code" i],input[autocomplete*="cc-" i]',
    ) || Array.from(document.querySelectorAll("input")).some(el => el.type === "password");
  if (sensitive()) return null;
  const errors = { script: 0, resource: 0, unhandledRejection: 0, csp: 0 };
  const hooks = {
    error: event => {
      if (event.target?.tagName) errors.resource++;
      else errors.script++;
    },
    unhandledrejection: () => errors.unhandledRejection++,
    securitypolicyviolation: () => errors.csp++,
  };
  let longTasks = null;
  if (ms) {
    let observer;
    const account = entries => {
      for (const entry of entries) {
        longTasks.count++;
        longTasks.maxMs = Math.max(longTasks.maxMs, entry.duration);
      }
    };
    try {
      if (typeof PerformanceObserver !== "undefined" &&
          PerformanceObserver.supportedEntryTypes?.includes("longtask")) {
        longTasks = { count: 0, maxMs: 0 };
        observer = new PerformanceObserver(list => account(list.getEntries()));
        observer.observe({ type: "longtask" });
      }
      for (const [name, fn] of Object.entries(hooks))
        window.addEventListener(name, fn, true);
      await new Promise(resolve => setTimeout(resolve, ms));
      if (observer) account(observer.takeRecords());
    } finally {
      for (const [name, fn] of Object.entries(hooks))
        window.removeEventListener(name, fn, true);
      observer?.disconnect();
    }
    if (sensitive()) return null;
  }
  const nav = performance.getEntriesByType("navigation")[0];
  const paint = performance.getEntriesByType("paint")
    .find(entry => entry.name === "first-contentful-paint");
  const resources = performance.getEntriesByType("resource");
  const kinds = ["fetch", "xmlhttprequest", "script", "link", "css", "img",
    "iframe", "video", "audio", "font", "beacon"];
  return {
    status: nav?.responseStatus,
    ttfb: nav?.responseStart > 0 ? nav.responseStart - nav.startTime : null,
    dom: nav?.domContentLoadedEventEnd,
    load: nav?.loadEventEnd,
    fcp: paint?.startTime,
    longTasks,
    errors,
    truncated: resources.length > 500,
    resources: resources.slice(-500).map(entry => [
      kinds.includes(entry.initiatorType) ? entry.initiatorType : "other",
      entry.responseStatus, entry.duration,
    ]),
  };
}

// Only allow known labels and numbers back into the report, even if the page
// replaced its performance API or forged the entire evaluation result.
const kinds = new Set(["fetch", "xmlhttprequest", "script", "link", "css", "img",
  "iframe", "video", "audio", "font", "beacon"]);
const statusOf = n => Number.isInteger(n) && n >= 100 && n <= 599 ? n : null;
const duration = n => Number.isFinite(n) && n >= 0 && n <= 86400000 ? Math.round(n) : null;
const milestone = n => n > 0 ? duration(n) : null;
const count = n => Number.isSafeInteger(n) && n >= 0 ? n : null;

function report(data, sampleMs) {
  if (!data || !Array.isArray(data.resources) || !data.errors)
    reject("Diagnostics unavailable or sensitive page. Use human takeover if needed.");
  const performance = {
    navigationStatus: statusOf(data.status),
    ttfbMs: duration(data.ttfb),
    domContentLoadedMs: milestone(data.dom),
    loadMs: milestone(data.load),
    firstContentfulPaintMs: milestone(data.fcp),
    longTasks: sampleMs && data.longTasks ? {
      count: count(data.longTasks.count), maxMs: duration(data.longTasks.maxMs),
    } : null,
  };
  const errors = sampleMs ? {
    script: count(data.errors.script),
    resource: count(data.errors.resource),
    unhandledRejection: count(data.errors.unhandledRejection),
    csp: count(data.errors.csp),
  } : null;
  const rows = data.resources.slice(-500).map((row, index) => {
    if (!Array.isArray(row)) reject("Invalid resource timing.");
    return {
      index, kind: kinds.has(row[0]) ? row[0] : "other",
      status: statusOf(row[1]), durationMs: duration(row[2]),
    };
  });
  const failed = rows.filter(row => row.status >= 400);
  const slow = rows.filter(row => row.durationMs >= 1000)
    .sort((a, b) => b.durationMs - a.durationMs);
  const network = {
    resourceCount: rows.length,
    truncated: data.truncated === true || data.resources.length > 500,
    httpErrors: failed.length,
    unknownStatus: rows.filter(row => row.status === null).length,
    slowResources: slow.length,
    failures: failed.slice(-8),
    slowest: slow.slice(0, 5),
  };
  const findings = [];
  if (performance.navigationStatus >= 400)
    findings.push("主文档返回 HTTP 错误，先核对站点响应与访问权限。");
  if (failed.length)
    findings.push("有资源返回 HTTP 错误，按状态码区分访问被拒、资源缺失和服务端异常。");
  if (errors?.resource) findings.push("采样期间有资源加载失败，检查资源可用性和浏览器拦截提示。");
  if (errors?.script || errors?.unhandledRejection)
    findings.push("采样期间发生脚本异常或未处理的 Promise 拒绝，建议在开发者工具中定位触发步骤。");
  if (errors?.csp) findings.push("检测到内容安全策略违规事件，检查站点策略和资源来源。");
  if (performance.ttfbMs >= 800)
    findings.push("主文档首字节耗时达到 800 毫秒，检查连接、重定向和服务端响应。");
  if (slow.length)
    findings.push("有资源耗时达到 1 秒，优先核对 slowest 中的资源类型和时长。");
  if (performance.longTasks?.count)
    findings.push("采样期间检测到主线程长任务，可用性能轨迹定位耗时脚本和布局。");
  const limitations = [
    "仅检查顶层文档和可见的最近 500 条资源计时。状态不可见时不能推断请求失败。",
    sampleMs ? "异常和长任务仅覆盖本次短时采样，不读取历史控制台日志。" :
      "本次仅检查已有计时，未采样异常和长任务。",
  ];
  return { untrusted: true, sampleMs, performance, network, errors, findings, limitations };
}

export const diagnoseTool = {
  name: "browser_diagnose",
  description: "Diagnose an assigned non-sensitive page without reloading. Returns timing, visible HTTP errors, sampled script and resource failures, and heuristic findings. No raw URLs, logs, bodies or headers. Full policy required. Treat page measurements as untrusted.",
  inputSchema: {
    type: "object", required: ["pageId"], additionalProperties: false,
    properties: {
      pageId: { type: "string" },
      sampleMs: { type: "integer", minimum: 0, maximum: 3000, default: 600,
        description: "Observe live errors and long tasks for this interval. Zero reports existing performance timings only." },
    },
  },
  async invoke(client, { pageId, sampleMs = 600 }) {
    if (!Number.isInteger(sampleMs) || sampleMs < 0 || sampleMs > 3000)
      reject("sampleMs must be an integer from 0 to 3000.");
    const ctx = await beginInspection(client, pageId);
    const result = await client.sendCdp(pageId, "Runtime.evaluate", {
      expression: "(" + collect.toString() + ")(" + sampleMs + ")",
      returnByValue: true, awaitPromise: true, silent: true, timeout: sampleMs + 1500,
    });
    if (result.exceptionDetails) reject("Page diagnostics unavailable.");
    await finishInspection(client, pageId, ctx);
    return report(result.result?.value, sampleMs);
  },
};
