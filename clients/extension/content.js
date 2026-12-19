(() => {
  if (window.top !== window) return;
  if (document.getElementById("gador-ai-light-host")) return;

  const OVERLAY_HTML = `
    <style>
      :host { all: initial; }
      .root {
        display: none;
        position: fixed;
        inset: 0;
        pointer-events: none;
        font-family: system-ui, -apple-system, "Segoe UI", "PingFang SC", "Noto Sans CJK SC", "Microsoft YaHei", sans-serif;
      }
      .root.visible { display: block; }

      /* Delicate optical edge aura signaling AI activity without blocking clicks */
      .rim {
        position: fixed;
        inset: 0;
        pointer-events: none;
        border-radius: 0;
        box-shadow:
          inset 0 0 0 2px rgba(125, 152, 255, 0.52),
          inset 0 0 34px 2px rgba(125, 152, 255, 0.22);
        animation: gador-rim-breathe 2.8s ease-in-out infinite;
      }
      .root[data-state="USER_ACTIVE"] .rim {
        box-shadow:
          inset 0 0 0 2px rgba(255, 181, 71, 0.55),
          inset 0 0 28px 1px rgba(255, 181, 71, 0.16);
        animation: none;
      }

      /* Floating optical status pill in bottom-right corner */
      .pill {
        position: fixed;
        right: 18px;
        bottom: 18px;
        pointer-events: auto;
        display: inline-flex;
        align-items: center;
        gap: 9px;
        padding: 7px 10px 7px 9px;
        border-radius: 999px;
        background: rgba(23, 26, 34, 0.92);
        color: #e8eaf0;
        border: 1px solid rgba(125, 152, 255, 0.34);
        box-shadow:
          0 12px 34px -10px rgba(7, 10, 22, 0.72),
          0 0 24px -6px rgba(125, 152, 255, 0.6);
        font-size: 12px;
        line-height: 1;
        user-select: none;
      }
      .root[data-state="USER_ACTIVE"] .pill {
        border-color: rgba(255, 181, 71, 0.44);
        box-shadow:
          0 12px 34px -10px rgba(7, 10, 22, 0.72),
          0 0 20px -6px rgba(255, 181, 71, 0.5);
      }

      /* Pearlescent white-to-periwinkle-blue concentric luminous halo beacon */
      .beacon {
        --orb: #7d98ff;
        --soft: rgba(125, 152, 255, 0.38);
        --ring: rgba(138, 162, 255, 0.34);
        position: relative;
        width: 24px;
        height: 24px;
        display: inline-grid;
        place-items: center;
        flex: none;
        cursor: pointer;
      }
      .beacon::before {
        content: "";
        position: absolute;
        inset: 0;
        border-radius: 50%;
        background: radial-gradient(circle, var(--soft) 0%, rgba(125, 152, 255, 0.16) 50%, transparent 76%);
        animation: gador-halo 2.6s ease-in-out infinite;
      }
      .beacon::after {
        content: "";
        position: absolute;
        inset: 2px;
        border-radius: 50%;
        border: 1px solid var(--ring);
        animation: gador-ring 2.6s ease-out infinite;
      }
      .beacon > i {
        position: relative;
        z-index: 1;
        width: 9px;
        height: 9px;
        border-radius: 50%;
        background: radial-gradient(circle, #ffffff 0%, #eef3ff 34%, var(--orb) 78%, #526fff 100%);
        box-shadow: 0 0 0 1.2px rgba(255,255,255,0.75), 0 0 10px 2px rgba(125,152,255,0.75);
      }
      .root[data-state="USER_ACTIVE"] .beacon {
        --orb: #ffb547;
        --soft: rgba(255, 181, 71, 0.34);
        --ring: rgba(255, 181, 71, 0.34);
      }
      .root[data-state="USER_ACTIVE"] .beacon::before,
      .root[data-state="USER_ACTIVE"] .beacon::after {
        animation: none;
      }

      .label {
        font-weight: 600;
        letter-spacing: 0.01em;
        white-space: nowrap;
      }

      .btn {
        border: 0;
        border-radius: 999px;
        padding: 5px 10px;
        font: 600 11.5px/1 inherit;
        cursor: pointer;
        display: inline-flex;
        align-items: center;
        gap: 5px;
        transition: filter 0.15s ease, transform 0.15s ease;
      }
      .btn:hover { filter: brightness(1.12); transform: translateY(-0.5px); }
      .btn:disabled { cursor: wait; opacity: 0.7; }
      .btn-stop {
        background: rgba(255, 93, 115, 0.24);
        color: #ff8a9b;
        box-shadow: inset 0 0 0 1px rgba(255, 93, 115, 0.4);
      }
      .btn-resume {
        background: rgba(125, 152, 255, 0.26);
        color: #dce5ff;
        box-shadow: inset 0 0 0 1px rgba(125, 152, 255, 0.45);
      }
      .btn-ghost {
        background: rgba(255, 255, 255, 0.08);
        color: #dce3f8;
      }
      .sq {
        width: 7px;
        height: 7px;
        border-radius: 1.5px;
        background: currentColor;
        display: inline-block;
      }
      .pill.minimized .label,
      .pill.minimized .btn-view,
      .pill.minimized .btn-min {
        display: none;
      }
      .pill.minimized {
        padding: 6px;
        gap: 6px;
      }

      @keyframes gador-rim-breathe {
        0%, 100% { opacity: 0.72; }
        50% { opacity: 1; }
      }
      @keyframes gador-halo {
        0%, 100% { transform: scale(0.88); opacity: 0.75; }
        50% { transform: scale(1.18); opacity: 1; }
      }
      @keyframes gador-ring {
        0% { transform: scale(0.7); opacity: 0.85; }
        78% { transform: scale(1.3); opacity: 0.12; }
        100% { transform: scale(1.4); opacity: 0; }
      }
    </style>
    <div class="root" id="root" data-state="IDLE">
      <div class="rim" aria-hidden="true"></div>
      <div class="pill" id="pill">
        <span class="beacon" id="beacon" title="点击展开 / 收起 AI 光效胶囊"><i></i></span>
        <span class="label" id="label" role="status">AI 运行中</span>
        <button class="btn btn-stop" id="btn-stop" type="button"><span class="sq"></span>停止 AI</button>
        <button class="btn btn-ghost btn-view" id="btn-view" type="button">AI 空间</button>
        <button class="btn btn-ghost btn-min" id="btn-min" type="button" title="收起为光点">−</button>
      </div>
    </div>
  `;

  let host = null;
  let root = null;
  let label = null;
  let btnStop = null;
  let currentState = "IDLE";
  let retryOffline = false;

  // Keep sign-in and OAuth handoffs free of page controls, including SPA
  // transitions. Match path segments only, never query values or fragments.
  function isLoginRoute() {
    const { pathname, search } = window.location;
    if (/\/(?:login|log-in|signin|sign-in|servicelogin|interactivelogin|oauth2?|oidc|sso|saml|authorize|2fa|mfa)(?:\/|$)/i.test(pathname) ||
        /\/auth(?:\/(?:callback|redirect|verify|challenge))?\/?$/i.test(pathname)) {
      return true;
    }
    return /\/callback\/?$/i.test(pathname) && /[?&]state=/.test(search) &&
      /[?&](?:code|error)=/.test(search);
  }

  let loginRoute = isLoginRoute();

  function isActiveStatus(st) {
    if (!st || st.pageCount === 0) return false;
    return st.state === "AGENT_RUNNING" || st.state === "USER_ACTIVE";
  }

  // 懒挂载：只有 AI 活跃时才首次创建并插入带 CSS 动画的 Shadow DOM，
  // 空闲 / 离线页面保持零 DOM、零动画开销。
  // 所有节点先在局部变量里建好，全部成功后才赋值给 host；
  // 中途抛错时 host 保持 null（不留半初始化状态），下一次状态消息会重试。
  function ensureMounted() {
    if (host) return true;
    if (document.getElementById("gador-ai-light-host")) return false;

    const nextHost = document.createElement("div");
    nextHost.id = "gador-ai-light-host";
    nextHost.style.cssText = "all:initial;position:fixed;inset:0;pointer-events:none;z-index:2147483647;";
    const shadow = nextHost.attachShadow({ mode: "open" });
    shadow.innerHTML = OVERLAY_HTML;

    const nextRoot = shadow.getElementById("root");
    const nextPill = shadow.getElementById("pill");
    const beacon = shadow.getElementById("beacon");
    const nextLabel = shadow.getElementById("label");
    const nextBtnStop = shadow.getElementById("btn-stop");
    const btnView = shadow.getElementById("btn-view");
    const btnMin = shadow.getElementById("btn-min");
    if (!nextRoot || !nextPill || !beacon || !nextLabel || !nextBtnStop || !btnView || !btnMin) {
      return false;
    }

    nextBtnStop.onclick = (event) => {
      if (!event.isTrusted || nextBtnStop.disabled) return;
      const resume = currentState === "USER_ACTIVE";
      const type = resume ? "RESUME_AI" : "STOP_AI";
      nextBtnStop.disabled = true;
      nextLabel.textContent = resume ? "正在恢复 AI…" : "正在停止 AI…";
      function finish(resp) {
        if (btnStop !== nextBtnStop) return; // 登录跳转已卸载旧控件
        nextBtnStop.disabled = false;
        retryOffline = resp?.status?.state === "OFFLINE";
        if (resp?.status && resp.status.state !== "OFFLINE") applyStatus(resp.status);
        // 请求可能超时而内核已经生效，按钮已变成反向操作时不要提示重试。
        if (resp?.ok || (resume ? currentState === "AGENT_RUNNING" : currentState === "USER_ACTIVE")) return;
        nextPill.classList.remove("minimized");
        nextLabel.textContent = resp?.needsConfirmation ? "请在 AI 空间确认恢复"
          : !resp ? "连接中断，请刷新网页"
          : resume ? "未确认恢复，请重试" : "未确认停止，请重试";
      }
      try {
        chrome.runtime.sendMessage({ type }, (resp) => finish(chrome.runtime.lastError ? null : resp));
      } catch {
        finish(null);
      }
    };
    btnView.onclick = (event) => {
      if (!event.isTrusted) return;
      chrome.runtime.sendMessage({ type: "OPEN_CONSOLE", hash: "ai" });
    };
    btnMin.onclick = () => nextPill.classList.add("minimized");
    beacon.onclick = () => nextPill.classList.toggle("minimized");

    document.documentElement.appendChild(nextHost);

    host = nextHost;
    root = nextRoot;
    label = nextLabel;
    btnStop = nextBtnStop;
    return true;
  }

  function applyStatus(st) {
    if (loginRoute) return;
    // 断线广播与按钮回调的顺序不固定。重新连上后再清除重试提示。
    if (st?.state === "OFFLINE" && (btnStop?.disabled || retryOffline)) return;
    retryOffline = false;
    if (!isActiveStatus(st)) {
      currentState = "IDLE";
      if (!root) return; // 尚未挂载：空闲状态不创建任何节点
      root.classList.remove("visible");
      root.dataset.state = "IDLE";
      return;
    }
    if (!ensureMounted()) return;
    currentState = st.state;
    root.dataset.state = st.state;
    root.classList.add("visible");

    if (st.state === "USER_ACTIVE") {
      label.textContent = `AI 已停止 (${st.pageCount} 页)`;
      btnStop.className = "btn btn-resume";
      btnStop.innerHTML = "▶ 恢复 AI";
    } else {
      label.textContent = `AI 正在操作 (${st.runningCount} 页)`;
      btnStop.className = "btn btn-stop";
      btnStop.innerHTML = `<span class="sq"></span>停止 AI`;
    }
  }

  chrome.runtime.onMessage.addListener((msg) => {
    if (msg?.type === "GADOR_AI_STATUS") {
      applyStatus(msg.status);
    }
  });

  function requestStatus() {
    chrome.runtime.sendMessage({ type: "GET_AI_STATUS" }, (resp) => {
      if (resp?.status) applyStatus(resp.status);
    });
  }

  window.navigation?.addEventListener("currententrychange", () => {
    const next = isLoginRoute();
    if (next === loginRoute) return;
    loginRoute = next;
    if (loginRoute) {
      host?.remove();
      host = root = label = btnStop = null;
      retryOffline = false;
      currentState = "IDLE";
    } else {
      requestStatus();
    }
  });
  if (!loginRoute) requestStatus();
})();
