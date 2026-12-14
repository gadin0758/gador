/**
 * Warm-Resume 状态快照与注入模块。
 * 使用 Broker 未注册的内部控制连接（带 fromHost: true）执行 CDP 采集与恢复。
 */

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

async function sendControlCdp(controlClient, pageId, cdpMethod, cdpParams = {}) {
  return controlClient.call("cdp.send", {
    pageId,
    cdpMethod,
    cdpParams,
    fromHost: true,
  });
}

/**
 * 清理 CDP Cookie 对象中的只读/无效字段：
 * - 过滤已过期 Cookie（expires > 0 且 expires <= nowSec）
 * - 会话 Cookie（expires <= 0）省略 expires
 * - 兼容 host-only Cookie 与 __Host- / __Secure- 前缀 Cookie
 */
export function sanitizeCookieForCdp(cookie, nowSec = Date.now() / 1000) {
  if (!cookie || typeof cookie !== "object" || !cookie.name) return null;

  const name = String(cookie.name);
  if (
    typeof cookie.expires === "number" &&
    cookie.expires > 0 &&
    cookie.expires <= nowSec
  ) {
    // 跳过已过期 Cookie
    return null;
  }

  const out = {
    name,
    value: String(cookie.value ?? ""),
  };

  const rawDomain = typeof cookie.domain === "string" ? cookie.domain.trim() : "";
  const rawPath =
    typeof cookie.path === "string" && cookie.path.length > 0 ? cookie.path : "/";
  const isHostPrefix = name.startsWith("__Host-");
  const isSecurePrefix = name.startsWith("__Secure-");
  const isDomainCookie = rawDomain.startsWith(".");
  const cleanHost = rawDomain.replace(/^\./, "");

  if (isHostPrefix) {
    // __Host- 前缀 Cookie 规范：必须 Secure、Path="/"、且严禁设置 Domain（必须为 host-only）
    if (!cleanHost) return null;
    out.url = `https://${cleanHost}/`;
    out.path = "/";
    out.secure = true;
  } else if (rawDomain && !isDomainCookie) {
    // host-only Cookie：通过 url 注入并省略 domain，避免退化为带前导点的 domain cookie
    const secure = isSecurePrefix || cookie.secure === true || cookie.sourceScheme === "Secure";
    const scheme = secure ? "https" : "http";
    out.url = `${scheme}://${cleanHost}${rawPath.startsWith("/") ? rawPath : "/" + rawPath}`;
    out.path = rawPath;
    if (typeof cookie.secure === "boolean" || isSecurePrefix) {
      out.secure = secure;
    }
  } else {
    if (rawDomain) out.domain = rawDomain;
    out.path = rawPath;
    if (typeof cookie.secure === "boolean" || isSecurePrefix) {
      out.secure = isSecurePrefix ? true : cookie.secure;
    }
  }

  if (typeof cookie.httpOnly === "boolean") out.httpOnly = cookie.httpOnly;
  if (
    cookie.sameSite === "Strict" ||
    cookie.sameSite === "Lax" ||
    cookie.sameSite === "None"
  ) {
    out.sameSite = cookie.sameSite;
  }
  if (typeof cookie.expires === "number" && cookie.expires > 0) {
    out.expires = cookie.expires;
  }
  if (
    cookie.priority === "Low" ||
    cookie.priority === "Medium" ||
    cookie.priority === "High"
  ) {
    out.priority = cookie.priority;
  }
  if (typeof cookie.sameParty === "boolean") {
    out.sameParty = cookie.sameParty;
  }
  // 显式剥离 size, session, sourceScheme, sourcePort 以及潜在无效 partitionKey
  return out;
}

/**
 * 采集某个 Space（通过该 Space 内任意代表页）的全部 Cookies。
 */
export async function captureSpaceCookies(controlClient, backendPageId) {
  let cookies = [];
  try {
    const res = await sendControlCdp(controlClient, backendPageId, "Storage.getCookies", {});
    cookies = Array.isArray(res?.cookies) ? res.cookies : [];
  } catch {
    try {
      const res = await sendControlCdp(controlClient, backendPageId, "Network.getAllCookies", {});
      cookies = Array.isArray(res?.cookies) ? res.cookies : [];
    } catch {
      cookies = [];
    }
  }
  return cookies;
}

/**
 * 向某个 Space（通过该 Space 内代表页）批量注入已清洗的 Cookies。
 */
export async function restoreSpaceCookies(controlClient, backendPageId, cookies) {
  const nowSec = Date.now() / 1000;
  const sanitizedCookies = (cookies || [])
    .map((c) => sanitizeCookieForCdp(c, nowSec))
    .filter(Boolean);

  if (sanitizedCookies.length === 0) {
    return { injected: 0, fallbackCount: 0 };
  }

  try {
    await sendControlCdp(controlClient, backendPageId, "Storage.setCookies", {
      cookies: sanitizedCookies,
    });
    return { injected: sanitizedCookies.length, fallbackCount: 0 };
  } catch {
    // 逐条兜底，防止单个异常 cookie 阻断全部注入
    let injected = 0;
    for (const c of sanitizedCookies) {
      try {
        await sendControlCdp(controlClient, backendPageId, "Network.setCookie", c);
        injected++;
      } catch {}
    }
    return { injected, fallbackCount: injected };
  }
}

const CAPTURE_DOM_STATE_EXPR = `(() => {
  let ss = [];
  try {
    ss = Object.entries(window.sessionStorage);
  } catch {}
  let ls = [];
  try {
    ls = Object.entries(window.localStorage);
  } catch {}

  const forms = [];
  const nameCounters = Object.create(null);
  const els = document.querySelectorAll("input, textarea, select");
  els.forEach((el, index) => {
    const tag = el.tagName.toLowerCase();
    const type = (el.type || el.getAttribute("type") || "").toLowerCase();
    // 严格跳过 password 与 file，防止敏感凭证泄漏
    if (tag === "input" && (type === "password" || type === "file")) return;
    const name = el.getAttribute("name") || "";
    const nameKey = name ? tag + "::" + name : "";
    const nameIndex = nameKey ? (nameCounters[nameKey] = (nameCounters[nameKey] || 0) + 1) - 1 : -1;
    const item = {
      index,
      tag,
      type,
      id: el.id || "",
      name,
      nameIndex,
    };
    if (tag === "input" && (type === "checkbox" || type === "radio")) {
      item.checked = Boolean(el.checked);
      item.value = el.value ?? "";
    } else if (tag === "select") {
      item.selectedIndex = el.selectedIndex;
      item.value = el.value;
    } else {
      item.value = el.value ?? "";
    }
    forms.push(item);
  });

  return {
    url: window.location.href,
    origin: window.location.origin,
    sessionStorage: ss,
    localStorage: ls,
    scroll: {
      x: Math.round(window.scrollX || document.documentElement.scrollLeft || 0),
      y: Math.round(window.scrollY || document.documentElement.scrollTop || 0),
    },
    forms,
    viewport: {
      width: window.innerWidth || 1280,
      height: window.innerHeight || 720,
    },
  };
})()`;

/**
 * 对单个后端页面执行状态快照（URL/Origin + sessionStorage + localStorage + scroll + forms + viewport；
 * Cookie 可由调用方按 Space 级去重采集，默认兼容单页采集）。
 */
export async function capturePageSnapshot(
  controlClient,
  backendPageId,
  { includeCookies = true } = {}
) {
  const cookies = includeCookies
    ? await captureSpaceCookies(controlClient, backendPageId)
    : [];

  let domState = {
    url: "about:blank",
    origin: "null",
    sessionStorage: [],
    localStorage: [],
    scroll: { x: 0, y: 0 },
    forms: [],
    viewport: { width: 1280, height: 720 },
  };
  try {
    const evalRes = await sendControlCdp(controlClient, backendPageId, "Runtime.evaluate", {
      expression: CAPTURE_DOM_STATE_EXPR,
      returnByValue: true,
    });
    if (evalRes?.result?.value && typeof evalRes.result.value === "object") {
      domState = evalRes.result.value;
    }
  } catch {}

  return {
    ...domState,
    cookies,
  };
}

/**
 * 将快照注入到新后端的空白页并完成热恢复导航与 DOM 状态还原。
 */
export async function restorePageSnapshot(
  controlClient,
  backendPageId,
  snapshot,
  { loadTimeoutMs = 8000, injectCookies = true } = {}
) {
  // 1. 可选：单页模式注入 Cookies（Space 级去重注入时由调用方传 injectCookies: false）
  if (injectCookies && Array.isArray(snapshot.cookies) && snapshot.cookies.length > 0) {
    await restoreSpaceCookies(controlClient, backendPageId, snapshot.cookies);
  }

  const targetUrl = snapshot.url || "about:blank";
  if (!targetUrl || targetUrl === "about:blank") {
    return {
      url: targetUrl,
      loaded: true,
      timedOut: false,
      sessionStorageMode: "none",
    };
  }

  // 2. 开启 Page 域并尝试注册首帧前 sessionStorage 还原脚本（按 origin 严格守卫）
  //    若 kernel 的 security_guard 拦截 Page.addScriptToEvaluateOnNewDocument，
  //    则标记为 post_load_eval，在导航到目标 origin 后通过 Runtime.evaluate 恢复 sessionStorage。
  await sendControlCdp(controlClient, backendPageId, "Page.enable", {});

  let sessionStoragePreloaded = false;
  const hasSessionStorage =
    Array.isArray(snapshot.sessionStorage) &&
    snapshot.sessionStorage.length > 0 &&
    snapshot.origin &&
    snapshot.origin !== "null";

  if (hasSessionStorage) {
    const restoreSsScript = `(() => {
      try {
        if (window.location.origin === ${JSON.stringify(snapshot.origin)}) {
          const entries = ${JSON.stringify(snapshot.sessionStorage)};
          for (const [k, v] of entries) {
            window.sessionStorage.setItem(k, v);
          }
        }
      } catch {}
    })();`;
    try {
      await sendControlCdp(
        controlClient,
        backendPageId,
        "Page.addScriptToEvaluateOnNewDocument",
        { source: restoreSsScript }
      );
      sessionStoragePreloaded = true;
    } catch {
      sessionStoragePreloaded = false;
    }
  }

  // 3. 导航到目标 URL，并检查 errorText
  const navRes = await sendControlCdp(controlClient, backendPageId, "Page.navigate", {
    url: targetUrl,
  });
  if (navRes?.errorText) {
    throw new Error(`Page.navigate failed for ${targetUrl}: ${navRes.errorText}`);
  }

  // 4. 轮询目标 URL 已提交且 document.readyState === "complete"（避免误命中初始 about:blank）
  const deadline = Date.now() + loadTimeoutMs;
  const expectedOrigin =
    snapshot.origin && snapshot.origin !== "null" ? snapshot.origin : null;
  let loaded = false;
  while (Date.now() < deadline) {
    try {
      const res = await sendControlCdp(controlClient, backendPageId, "Runtime.evaluate", {
        expression: `({ readyState: document.readyState, href: location.href, origin: location.origin })`,
        returnByValue: true,
      });
      const v = res?.result?.value;
      if (
        v &&
        v.readyState === "complete" &&
        v.href &&
        v.href !== "about:blank" &&
        (!expectedOrigin || v.origin === expectedOrigin)
      ) {
        loaded = true;
        break;
      }
    } catch {}
    await sleep(50);
  }
  const timedOut = !loaded;

  // 5. 等待一帧 rAF（带 50ms 超时兜底防后台标签挂起）后，权威覆写 localStorage、还原 sessionStorage、表单值与滚动位置
  const restoreDomExpr = `(async () => {
    await Promise.race([
      new Promise((resolve) => requestAnimationFrame(() => resolve())),
      new Promise((resolve) => setTimeout(resolve, 50)),
    ]);

    const expectedOrigin = ${JSON.stringify(snapshot.origin || "")};
    if (expectedOrigin && expectedOrigin !== "null" && window.location.origin === expectedOrigin) {
      const shouldRestoreSs = ${JSON.stringify(hasSessionStorage && !sessionStoragePreloaded)};
      if (shouldRestoreSs) {
        try {
          const entries = ${JSON.stringify(snapshot.sessionStorage || [])};
          for (const [k, v] of entries) {
            window.sessionStorage.setItem(k, v);
          }
        } catch {}
      }
      // localStorage 权威覆写：以快照为准，删除快照中已不存在的旧键并强制写入最新值
      try {
        const lsEntries = ${JSON.stringify(snapshot.localStorage || [])};
        const snapKeys = new Set(lsEntries.map(([k]) => k));
        for (let i = window.localStorage.length - 1; i >= 0; i--) {
          const existingKey = window.localStorage.key(i);
          if (existingKey !== null && !snapKeys.has(existingKey)) {
            window.localStorage.removeItem(existingKey);
          }
        }
        for (const [k, v] of lsEntries) {
          window.localStorage.setItem(k, v);
        }
      } catch {}
    }

    const escCss = (s) =>
      typeof CSS !== "undefined" && typeof CSS.escape === "function"
        ? CSS.escape(String(s))
        : String(s).replace(/([\\\\"'\\]\\[\\s])/g, "\\\\$1");

    const forms = ${JSON.stringify(snapshot.forms || [])};
    const els = document.querySelectorAll("input, textarea, select");
    for (const item of forms) {
      try {
        const itemType = String(item.type || "").toLowerCase();
        if (item.tag === "input" && (itemType === "password" || itemType === "file")) {
          continue;
        }
        let el = null;
        if (item.id) {
          el = document.getElementById(item.id);
        }
        if (!el && item.name) {
          const selector = item.tag + '[name="' + escCss(item.name) + '"]';
          const matches = document.querySelectorAll(selector);
          if (item.tag === "input" && itemType === "radio" && matches.length > 0) {
            for (const cand of matches) {
              if (cand.value === item.value) {
                el = cand;
                break;
              }
            }
            if (!el && typeof item.nameIndex === "number" && item.nameIndex >= 0 && matches[item.nameIndex]) {
              el = matches[item.nameIndex];
            }
          } else if (matches.length === 1) {
            el = matches[0];
          } else if (typeof item.nameIndex === "number" && item.nameIndex >= 0 && matches[item.nameIndex]) {
            el = matches[item.nameIndex];
          }
        }
        if (!el && typeof item.index === "number" && els[item.index]) {
          el = els[item.index];
        }
        if (!el) continue;

        // 恢复侧再次校验元素类型，杜绝向 password/file 写入
        const elTag = el.tagName.toLowerCase();
        const elType = (el.type || el.getAttribute("type") || "").toLowerCase();
        if (elTag === "input" && (elType === "password" || elType === "file")) {
          continue;
        }

        if (elTag === "input" && (elType === "checkbox" || elType === "radio")) {
          el.checked = Boolean(item.checked);
        } else if (elTag === "select") {
          if (typeof item.selectedIndex === "number") el.selectedIndex = item.selectedIndex;
          if (item.value !== undefined) el.value = item.value;
        } else if (item.value !== undefined) {
          el.value = item.value;
        }
        el.dispatchEvent(new Event("input", { bubbles: true }));
        el.dispatchEvent(new Event("change", { bubbles: true }));
      } catch {}
    }

    let scrollRes = { scrollX: 0, scrollY: 0 };
    try {
      const scroll = ${JSON.stringify(snapshot.scroll || { x: 0, y: 0 })};
      window.scrollTo(scroll.x || 0, scroll.y || 0);
      scrollRes = { scrollX: window.scrollX, scrollY: window.scrollY };
    } catch {}
    return scrollRes;
  })()`;

  const domRes = await sendControlCdp(controlClient, backendPageId, "Runtime.evaluate", {
    expression: restoreDomExpr,
    awaitPromise: true,
    returnByValue: true,
  });

  return {
    url: targetUrl,
    loaded,
    timedOut,
    sessionStorageMode: hasSessionStorage
      ? sessionStoragePreloaded
        ? "pre_load"
        : "post_load_eval"
      : "none",
    scroll: domRes?.result?.value || { scrollX: 0, scrollY: 0 },
  };
}
