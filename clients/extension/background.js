const API_BASE = "http://127.0.0.1:43118";
const AI_SETTINGS = "chrome://settings#gador-ai";
const FAST_POLL_MS = 1800;
// 必须小于 FAST_POLL_MS：桥"挂起"（端口被占但不响应）时，本次请求在下一个 tick 前必然已结束。
const FETCH_TIMEOUT_MS = 1500;

// 快速轮询只在桥可达时存在：桌面模式（有 43118 桥）保持原来的 1.8 秒同步，
// 桥不可达时不留常驻定时器，Service Worker 可以正常休眠。
let fastPollTimer = null;
// 后台唤醒时，控制按钮和定时器共享首个请求，不能把初始的空列表当作结果。
let pollInFlight = null;

function startFastPoll() {
  if (fastPollTimer !== null) return;
  fastPollTimer = setInterval(pollStatus, FAST_POLL_MS);
}

function stopFastPoll() {
  if (fastPollTimer === null) return;
  clearInterval(fastPollTimer);
  fastPollTimer = null;
}

let lastStatus = {
  connected: false,
  pageCount: 0,
  runningCount: 0,
  stoppedCount: 0,
  state: "IDLE", // IDLE | AGENT_RUNNING | USER_ACTIVE | OFFLINE
  spaces: [],
  pages: [],
};

function computeStatus(data) {
  const spaces = Array.isArray(data.spaces) ? data.spaces : [];
  const pages = Array.isArray(data.pages) ? data.pages : [];
  const spaceMap = new Map(spaces.map((s) => [s.spaceId, s]));

  let runningCount = 0;
  let stoppedCount = 0;
  for (const pg of pages) {
    const sp = spaceMap.get(pg.spaceId);
    if (sp?.controlState === "USER_ACTIVE") {
      stoppedCount++;
    } else {
      runningCount++;
    }
  }

  let state = "IDLE";
  if (!data.connected) {
    state = "OFFLINE";
  } else if (runningCount > 0) {
    state = "AGENT_RUNNING";
  } else if (stoppedCount > 0) {
    state = "USER_ACTIVE";
  }

  return {
    connected: Boolean(data.connected),
    pageCount: pages.length,
    runningCount,
    stoppedCount,
    state,
    spaces,
    pages,
  };
}

function updateBadge(st) {
  if (st.runningCount > 0) {
    chrome.action.setBadgeText({ text: String(st.runningCount) });
    chrome.action.setBadgeBackgroundColor({ color: "#6d88ff" });
  } else if (st.stoppedCount > 0) {
    chrome.action.setBadgeText({ text: "停" });
    chrome.action.setBadgeBackgroundColor({ color: "#f59e0b" });
  } else {
    chrome.action.setBadgeText({ text: "" });
  }
}

async function broadcastToTabs(st) {
  try {
    const tabs = await chrome.tabs.query({ url: ["http://*/*", "https://*/*"] });
    for (const tab of tabs) {
      if (!tab.id || tab.url?.startsWith(API_BASE)) continue;
      chrome.tabs.sendMessage(tab.id, { type: "GADOR_AI_STATUS", status: st }).catch(() => {});
    }
  } catch {
    // ignore tab query failures
  }
}

function pollStatus() {
  pollInFlight ??= fetchStatus().finally(() => { pollInFlight = null; });
  return pollInFlight;
}

async function fetchStatus() {
  let data;
  try {
    const res = await fetch(`${API_BASE}/api/state`, {
      cache: "no-store",
      signal: AbortSignal.timeout(FETCH_TIMEOUT_MS),
    });
    if (!res.ok) throw new Error(`HTTP ${res.status}`);
    data = await res.json();
  } catch {
    // 桥不可达 / 超时：立即停掉快速轮询，等 30 秒 alarm 再试。
    stopFastPoll();
    const offline = {
      connected: false,
      pageCount: 0,
      runningCount: 0,
      stoppedCount: 0,
      state: "OFFLINE",
      spaces: [],
      pages: [],
    };
    const changed = lastStatus.state !== offline.state || lastStatus.pageCount !== 0;
    lastStatus = offline;
    updateBadge(offline);
    if (changed) {
      await broadcastToTabs(offline);
    }
    return lastStatus;
  }

  startFastPoll();
  const next = computeStatus(data);
  const changed =
    next.state !== lastStatus.state ||
    next.pageCount !== lastStatus.pageCount ||
    next.runningCount !== lastStatus.runningCount ||
    next.stoppedCount !== lastStatus.stoppedCount;
  lastStatus = next;
  updateBadge(next);
  if (changed) {
    await broadcastToTabs(next);
  }
  return lastStatus;
}

async function rpc(method, params) {
  const res = await fetch(`${API_BASE}/api/rpc`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ method, params }),
    signal: AbortSignal.timeout(FETCH_TIMEOUT_MS),
  });
  const body = await res.json();
  if (!res.ok || body?.ok !== true) {
    throw new Error(body?.code || `HTTP ${res.status}`);
  }
}

async function setAiStopped(stop) {
  const st = await pollStatus();
  if (!st.connected) return { ok: false, status: st };
  const targets = st.spaces.filter((sp) => (sp.controlState === "USER_ACTIVE") !== stop);
  const results = await Promise.allSettled(targets.map(({ spaceId }) => stop
    ? rpc("takeover.request", { spaceId, reason: "user_stopped_ai" })
    : rpc("takeover.release", { spaceId })));

  // 计时器可能在写入前取到了旧状态。等它完成后，用新的一轮读取确认结果。
  if (pollInFlight) await pollInFlight;
  const status = await pollStatus();
  const failures = results.filter((result) => result.status === "rejected");
  if (!stop && failures.some((failure) => failure.reason.message === "ERR_FORBIDDEN_EXTENSION_ORIGIN")) {
    // 只能由用户在受信任的设置页交回控制权，不能把扩展请求冒充为宿主请求。
    await chrome.tabs.create({ url: AI_SETTINGS });
    return { ok: false, status, needsConfirmation: true };
  }
  const ok = status.connected && failures.length === 0 &&
    (stop ? status.runningCount === 0 : status.stoppedCount === 0);
  return { ok, status };
}

chrome.runtime.onMessage.addListener((msg, _sender, sendResponse) => {
  if (!msg || typeof msg !== "object") return false;
  if (msg.type === "GET_AI_STATUS") {
    pollStatus().then((status) => sendResponse({ ok: true, status }));
    return true;
  }
  if (msg.type === "STOP_AI" || msg.type === "RESUME_AI") {
    setAiStopped(msg.type === "STOP_AI").then(sendResponse, () => sendResponse({ ok: false }));
    return true;
  }
  if (msg.type === "OPEN_CONSOLE") {
    const hash = String(msg.hash || "").trim();
    const fusedMap = {
      settings: "chrome://settings#gador-personalize",
      personalization: "chrome://settings#gador-personalize",
      ai: AI_SETTINGS,
      vpn: "chrome://settings#gador-vpn",
    };
    const targetUrl = fusedMap[hash] || `${API_BASE}/${hash ? `#${hash}` : ""}`;
    chrome.tabs.create({ url: targetUrl });
    sendResponse({ ok: true });
    return false;
  }
  if (msg.type === "OPEN_INCOGNITO") {
    chrome.windows.create({ incognito: true }).catch(() => {});
    sendResponse({ ok: true });
    return false;
  }
  return false;
});

const upgradedStartupTabs = new Set();

async function upgradeStartupNewTabs() {
  try {
    const tabs = await chrome.tabs.query({});
    for (const tab of tabs) {
      if (!tab.id || upgradedStartupTabs.has(tab.id)) continue;
      const url = tab.url || tab.pendingUrl || "";
      const isNewTab =
        url === "chrome://newtab/" ||
        url === "chrome://newtab" ||
        url === "chrome://new-tab-page/" ||
        url === "chrome://new-tab-page";
      const title = String(tab.title || "");
      // If the very first startup tab raced --load-extension and rendered stock Google NTP,
      // re-navigate it cleanly to chrome://newtab/ now that the override is registered.
      if (isNewTab && !title.includes("Gador")) {
        upgradedStartupTabs.add(tab.id);
        await chrome.tabs.update(tab.id, { url: "chrome://newtab/" }).catch(() => {});
      }
    }
  } catch {
    // ignore startup tab query errors
  }
}

chrome.runtime.onStartup.addListener(() => {
  upgradeStartupNewTabs();
});
chrome.runtime.onInstalled.addListener(() => {
  upgradeStartupNewTabs();
});

chrome.alarms.create("gador-poll", { periodInMinutes: 0.5 });
chrome.alarms.onAlarm.addListener((alarm) => {
  if (alarm.name === "gador-poll") {
    pollStatus();
  }
});

pollStatus();
upgradeStartupNewTabs();
setTimeout(upgradeStartupNewTabs, 450);
