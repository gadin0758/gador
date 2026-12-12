const API_BASE = "http://127.0.0.1:43118";
const FAST_POLL_MS = 1800;
// 必须小于 FAST_POLL_MS：桥"挂起"（端口被占但不响应）时，本次请求在下一个 tick 前必然已结束。
const FETCH_TIMEOUT_MS = 1500;

// 快速轮询只在桥可达时存在：桌面模式（有 43118 桥）保持原来的 1.8 秒同步，
// 桥不可达时不留常驻定时器，Service Worker 可以正常休眠。
let fastPollTimer = null;
// 上一次 fetch 尚未结束时为 true：此时直接跳过新的轮询，避免挂起请求堆积。
let pollInFlight = false;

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

async function pollStatus() {
  // 重入保护：上一次请求未结束时直接跳过（桥挂起时不会堆积请求）。
  if (pollInFlight) return lastStatus;
  pollInFlight = true;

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
  } finally {
    pollInFlight = false;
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
  return res.json();
}

async function stopAllAi() {
  const st = await pollStatus();
  for (const sp of st.spaces) {
    if (sp.controlState !== "USER_ACTIVE") {
      await rpc("takeover.request", { spaceId: sp.spaceId, reason: "user_stopped_ai" }).catch(() => {});
    }
  }
  const updated = await pollStatus();
  await broadcastToTabs(updated);
  return updated;
}

async function resumeAllAi() {
  const st = await pollStatus();
  for (const sp of st.spaces) {
    if (sp.controlState === "USER_ACTIVE") {
      await rpc("takeover.release", { spaceId: sp.spaceId }).catch(() => {});
    }
  }
  const updated = await pollStatus();
  await broadcastToTabs(updated);
  return updated;
}

chrome.runtime.onMessage.addListener((msg, _sender, sendResponse) => {
  if (!msg || typeof msg !== "object") return false;
  if (msg.type === "GET_AI_STATUS") {
    pollStatus().then((status) => sendResponse({ ok: true, status }));
    return true;
  }
  if (msg.type === "STOP_AI") {
    stopAllAi().then((status) => sendResponse({ ok: true, status }));
    return true;
  }
  if (msg.type === "RESUME_AI") {
    resumeAllAi().then((status) => sendResponse({ ok: true, status }));
    return true;
  }
  if (msg.type === "OPEN_CONSOLE") {
    const hash = String(msg.hash || "").trim();
    const fusedMap = {
      settings: "chrome://settings#gador-personalize",
      personalization: "chrome://settings#gador-personalize",
      ai: "chrome://settings#gador-ai",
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
