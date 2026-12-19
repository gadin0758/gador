import assert from "node:assert/strict";
import { spawn, spawnSync } from "node:child_process";
import dgram from "node:dgram";
import fs from "node:fs";
import http from "node:http";
import net from "node:net";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";

import { AgentKernelClient } from "../../clients/protocol/index.mjs";
import { verifyModulePackage } from "../../modules/verifier.mjs";

const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../..");
const CHROMIUM_SRC = path.join(REPO_ROOT, "sources", "chromium-158.0.8127.36");
const DEFAULT_CHROME_BIN = path.join(CHROMIUM_SRC, "out", "AgentDev", "chrome");
const PRIVACY_SHIELD_DIR = path.join(REPO_ROOT, "modules", "privacy-shield");
const PRIVACY_MANIFEST_JSON = path.join(PRIVACY_SHIELD_DIR, "extension", "manifest.json");
const BUILD_SCRIPT = path.join(REPO_ROOT, "scripts", "build-chromium.sh");
const PATCH_0015 = path.join(REPO_ROOT, "patches", "0015-clean-headless-and-automation-markers.patch");
const PATCH_0016 = path.join(REPO_ROOT, "patches", "0016-kernel-coherent-hardware-profile-ipc.patch");
const PATCH_0017 = path.join(REPO_ROOT, "patches", "0017-strip-debugger-input-marker.patch");
const PATCH_0018 = path.join(REPO_ROOT, "patches", "0018-otr-storage-quota-and-offscreen-geometry.patch");
const PATCH_0019 = path.join(REPO_ROOT, "patches", "0019-headless-media-devices-fallback.patch");
const PATCH_0020 = path.join(REPO_ROOT, "patches", "0020-socks5-udp-associate-relay.patch");

function resolveChromeBinary() {
  const candidates = [
    process.env.GADOR_COHERENCE_CHROME_BIN,
    DEFAULT_CHROME_BIN,
    path.join(REPO_ROOT, "dist", "gador", "lib", "gador-engine", "gador-bin"),
  ].filter(Boolean);
  for (const bin of candidates) {
    if (fs.existsSync(bin)) {
      return bin;
    }
  }
  return null;
}

// 启动零外网依赖的本地 127.0.0.1 自洽探针服务（Chromium 将 127.0.0.1 视为安全上下文，支持 Client Hints 与 WebGL/Worker）。
async function startCoherenceFixtureServer() {
  const observedNavHeaders = [];
  const observedSubHeaders = [];

  const workerScript = `
self.onmessage = () => {
  let offscreenMeasureWidth = null;
  try {
    if (typeof OffscreenCanvas !== "undefined") {
      const oc = new OffscreenCanvas(300, 60);
      const ctx = oc.getContext("2d");
      ctx.font = "16px sans-serif";
      offscreenMeasureWidth = ctx.measureText("Gador Coherence 158").width;
    }
  } catch (e) {
    offscreenMeasureWidth = "ERR:" + String(e);
  }
  self.postMessage({
    userAgent: self.navigator.userAgent,
    hardwareConcurrency: self.navigator.hardwareConcurrency,
    deviceMemory: self.navigator.deviceMemory ?? null,
    globalPrivacyControl: Boolean(self.navigator.globalPrivacyControl),
    offscreenMeasureWidth,
  });
};
`;

  const html = `<!doctype html>
<html>
<head><meta charset="utf-8"><title>Gador Environment Coherence Gate</title></head>
<body>
  <div id="probe-box" style="font: 16px sans-serif; display: inline-block; margin: 12px;">Gador Coherence 158</div>
  <script>
    window.__runCoherenceProbe = async function() {
      const result = {
        userAgent: navigator.userAgent,
        webdriver: navigator.webdriver,
        globalPrivacyControl: Boolean(navigator.globalPrivacyControl),
        hardwareConcurrency: navigator.hardwareConcurrency,
        deviceMemory: navigator.deviceMemory ?? null,
        brands: navigator.userAgentData ? navigator.userAgentData.brands : null,
      };

      // 1. 跨 iframe realm 原生函数校验（防 JS Object.defineProperty / toString 包装穿帮）
      const iframe = document.createElement("iframe");
      document.body.appendChild(iframe);
      const pristineToString = iframe.contentWindow.Function.prototype.toString;
      const checkNativeGetter = (proto, prop) => {
        const desc = Object.getOwnPropertyDescriptor(proto, prop);
        if (!desc || typeof desc.get !== "function") return false;
        return pristineToString.call(desc.get).includes("[native code]");
      };
      result.crossRealmNative = {
        webdriver: checkNativeGetter(Navigator.prototype, "webdriver"),
        hardwareConcurrency: checkNativeGetter(Navigator.prototype, "hardwareConcurrency"),
        deviceMemory: checkNativeGetter(Navigator.prototype, "deviceMemory"),
        globalPrivacyControl: checkNativeGetter(Navigator.prototype, "globalPrivacyControl"),
        toStringSelf: pristineToString.call(Function.prototype.toString).includes("[native code]"),
      };
      result.iframeGlobalPrivacyControl = Boolean(iframe.contentWindow.navigator.globalPrivacyControl);
      // 验证页面侧伪造旧自定义事件无法篡改原生 GPC
      window.dispatchEvent(new CustomEvent("__gador_privacy_cfg_update__", { detail: { level: "off", gpcHeader: false } }));
      result.gpcAfterSpoofEvent = Boolean(navigator.globalPrivacyControl);
      iframe.remove();

      // 2. measureText 1/512 网格与主线程度量
      const textCanvas = document.createElement("canvas");
      textCanvas.width = 300;
      textCanvas.height = 60;
      const tctx = textCanvas.getContext("2d");
      tctx.font = "16px sans-serif";
      const mainMeasureWidth = tctx.measureText("Gador Coherence 158").width;
      result.mainMeasureWidth = mainMeasureWidth;
      result.measureTextOnGrid = Math.abs(mainMeasureWidth * 512 - Math.round(mainMeasureWidth * 512)) < 1e-6;

      // 3. bcr-vs-range 一致性
      const box = document.getElementById("probe-box");
      const textNode = box.firstChild;
      const range = document.createRange();
      range.selectNodeContents(textNode);
      const bcr = box.getBoundingClientRect();
      const rangeRect = range.getClientRects()[0];
      result.bcrVsRangeDelta = Math.abs(bcr.left - rangeRect.left) + Math.abs(bcr.width - rangeRect.width);

      // 4. Canvas 2D 纯色填充均匀性 & 子矩形重叠字节一致
      const c2 = document.createElement("canvas");
      c2.width = 64;
      c2.height = 64;
      const cctx = c2.getContext("2d");
      cctx.fillStyle = "rgb(37, 119, 203)";
      cctx.fillRect(0, 0, 64, 64);
      const full = cctx.getImageData(0, 0, 64, 64).data;
      const sub = cctx.getImageData(12, 16, 20, 20).data;
      let flatUniform = true;
      for (let i = 0; i < full.length; i += 4) {
        if (full[i] !== 37 || full[i + 1] !== 119 || full[i + 2] !== 203 || full[i + 3] !== 255) {
          flatUniform = false;
          break;
        }
      }
      let subrectMatch = true;
      for (let y = 0; y < 20 && subrectMatch; y++) {
        for (let x = 0; x < 20; x++) {
          const si = (y * 20 + x) * 4;
          const fi = ((y + 16) * 64 + (x + 12)) * 4;
          if (sub[si] !== full[fi] || sub[si + 1] !== full[fi + 1] || sub[si + 2] !== full[fi + 2] || sub[si + 3] !== full[fi + 3]) {
            subrectMatch = false;
            break;
          }
        }
      }
      result.canvas = { flatUniform, subrectMatch };

      // 5. WebGL 纯色 clear 回读均匀性（若环境支持 WebGL）
      try {
        const wc = document.createElement("canvas");
        wc.width = 16;
        wc.height = 16;
        const gl = wc.getContext("webgl") || wc.getContext("experimental-webgl");
        if (gl) {
          gl.clearColor(0.25, 0.5, 0.75, 1.0);
          gl.clear(gl.COLOR_BUFFER_BIT);
          const px = new Uint8Array(16 * 16 * 4);
          gl.readPixels(0, 0, 16, 16, gl.RGBA, gl.UNSIGNED_BYTE, px);
          let glUniform = true;
          for (let i = 4; i < px.length; i += 4) {
            if (px[i] !== px[0] || px[i + 1] !== px[1] || px[i + 2] !== px[2] || px[i + 3] !== px[3]) {
              glUniform = false;
              break;
            }
          }
          result.webgl = { supported: true, clearUniform: glUniform };
        } else {
          result.webgl = { supported: false };
        }
      } catch (e) {
        result.webgl = { supported: false, error: String(e) };
      }

      // 6. Web Worker 一致性
      result.worker = await new Promise((resolve, reject) => {
        const w = new Worker("/worker.js");
        const timer = setTimeout(() => reject(new Error("worker timeout")), 5000);
        w.onmessage = (ev) => {
          clearTimeout(timer);
          w.terminate();
          resolve(ev.data);
        };
        w.onerror = (err) => {
          clearTimeout(timer);
          w.terminate();
          reject(new Error(err.message || "worker error"));
        };
        w.postMessage("go");
      });

      // 7. 同源子资源请求头回显（含 Client Hints）
      const subRes = await fetch("/probe-headers");
      result.subresourceHeaders = await subRes.json();

      // 8. #2 OTR Storage Quota 正常化探测
      try {
        const est = await navigator.storage.estimate();
        result.storageEstimate = { usage: est.usage ?? 0, quota: est.quota ?? 0 };
      } catch (e) {
        result.storageEstimate = { error: String(e) };
      }

      // 9. #3 屏幕与窗口几何自洽探测（含 JS window.screen vs CSS matchMedia(device-width/height) 一致性）
      result.geometry = {
        screenWidth: window.screen.width,
        screenHeight: window.screen.height,
        availWidth: window.screen.availWidth,
        availHeight: window.screen.availHeight,
        innerWidth: window.innerWidth,
        innerHeight: window.innerHeight,
        outerWidth: window.outerWidth,
        outerHeight: window.outerHeight,
        screenX: window.screenX,
        screenY: window.screenY,
        cssDeviceMatchesScreen: window.matchMedia(
          "(device-width: " + window.screen.width + "px) and (device-height: " + window.screen.height + "px)"
        ).matches,
      };

      // 10. #4 媒体设备合规枚举探测（未授权 getUserMedia 前 label 必须为空）
      try {
        const devs = await navigator.mediaDevices.enumerateDevices();
        result.mediaDevices = devs.map((d) => ({
          kind: d.kind,
          hasDeviceId: typeof d.deviceId === "string",
          label: d.label,
        }));
      } catch (e) {
        result.mediaDevices = { error: String(e) };
      }

      return result;
    };
  </script>
</body>
</html>`;

  const server = http.createServer((req, res) => {
    const acceptCh = "Sec-CH-UA, Sec-CH-UA-Full-Version-List, Sec-CH-Device-Memory, Device-Memory";
    if (req.url === "/worker.js") {
      res.writeHead(200, { "content-type": "application/javascript; charset=utf-8" });
      res.end(workerScript);
      return;
    }
    if (req.url === "/probe-headers") {
      const snapshot = {
        userAgent: req.headers["user-agent"] || "",
        secChUa: req.headers["sec-ch-ua"] || "",
        secChDeviceMemory: req.headers["sec-ch-device-memory"] || "",
        deviceMemory: req.headers["device-memory"] || "",
      };
      observedSubHeaders.push(snapshot);
      res.writeHead(200, { "content-type": "application/json; charset=utf-8" });
      res.end(JSON.stringify(snapshot));
      return;
    }
    observedNavHeaders.push({
      url: req.url,
      userAgent: req.headers["user-agent"] || "",
      secChUa: req.headers["sec-ch-ua"] || "",
      secChDeviceMemory: req.headers["sec-ch-device-memory"] || "",
      deviceMemory: req.headers["device-memory"] || "",
    });
    res.writeHead(200, {
      "content-type": "text/html; charset=utf-8",
      "accept-ch": acceptCh,
      "critical-ch": "Sec-CH-Device-Memory",
    });
    res.end(html);
  });

  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  const addr = server.address();
  return {
    baseUrl: `http://127.0.0.1:${addr.port}`,
    observedNavHeaders,
    observedSubHeaders,
    close: () => new Promise((resolve) => server.close(resolve)),
  };
}

async function waitForSocket(socketPath, proc, stderrRef, timeoutMs = 15000) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (proc.exitCode !== null) {
      throw new Error(`Chromium exited early (${proc.exitCode}): ${stderrRef.text.slice(-1200)}`);
    }
    if (fs.existsSync(socketPath)) {
      return;
    }
    await new Promise((r) => setTimeout(r, 120));
  }
  throw new Error(`Timed out waiting for agent socket ${socketPath}. stderr=${stderrRef.text.slice(-1200)}`);
}

async function runRealEngineCoherenceProbe(chromeBin, fixture, envOverrides = {}, options = {}) {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "gador-coherence-gate-"));
  const profileDir = path.join(tmpDir, "profile");
  const cfgRoot = path.join(tmpDir, "cfg");
  const gadorCfgDir = path.join(cfgRoot, "gador");
  const socketPath = path.join(tmpDir, "ctl.sock");
  fs.mkdirSync(profileDir, { recursive: true });
  fs.mkdirSync(gadorCfgDir, { recursive: true });

  if (options.modulesJson) {
    fs.writeFileSync(path.join(gadorCfgDir, "modules.json"), JSON.stringify(options.modulesJson, null, 2));
  }
  if (options.privacyShieldJson) {
    fs.writeFileSync(
      path.join(gadorCfgDir, "privacy-shield.json"),
      JSON.stringify(options.privacyShieldJson, null, 2)
    );
  }

  const stderrRef = { text: "" };
  const launchArgs = [
    "--agent-daemon",
    ...(options.extraArgs || ["--ozone-platform=headless"]),
    `--user-data-dir=${profileDir}`,
    `--agent-socket=${socketPath}`,
    "--no-first-run",
    "--no-default-browser-check",
    "--disable-background-networking",
  ];
  const proc = spawn(chromeBin, launchArgs, {
    env: {
      ...process.env,
      XDG_CONFIG_HOME: cfgRoot,
      ...envOverrides,
    },
    stdio: ["ignore", "ignore", "pipe"],
  });
  proc.stderr.on("data", (chunk) => {
    stderrRef.text += chunk.toString("utf8");
  });

  const client = new AgentKernelClient({ socketPath, timeoutMs: 15000 });
  try {
    await waitForSocket(socketPath, proc, stderrRef, 20000);
    await client.connect();

    const space = await client.createSpace({ name: "coherence-gate", authMode: "private" });
    // 先访问一次根路径让浏览器持久化 Accept-CH，再导航第二次验证导航头也携带 Sec-CH-Device-Memory
    const page = await client.openPage({ spaceId: space.spaceId, url: `${fixture.baseUrl}/?warmup=1` });

    const waitReady = async () => {
      for (let i = 0; i < 40; i++) {
        try {
          const evalRes = await client.sendCdp(page.pageId, "Runtime.evaluate", {
            expression: "typeof window.__runCoherenceProbe === 'function'",
            returnByValue: true,
          });
          if (evalRes?.result?.value === true) {
            return;
          }
        } catch {}
        await new Promise((r) => setTimeout(r, 150));
      }
      throw new Error("Timed out waiting for coherence probe page readiness");
    };

    await waitReady();
    await client.sendCdp(page.pageId, "Page.navigate", { url: `${fixture.baseUrl}/?check=2` });
    await new Promise((r) => setTimeout(r, 350));
    await waitReady();

    // 刻意不调用 Runtime.enable，直接 Runtime.evaluate(awaitPromise=true)
    const evalRes = await client.sendCdp(page.pageId, "Runtime.evaluate", {
      expression: "window.__runCoherenceProbe()",
      awaitPromise: true,
      returnByValue: true,
    });
    assert.ok(evalRes?.result?.value, `Runtime.evaluate returned empty: ${JSON.stringify(evalRes)}`);
    return evalRes.result.value;
  } finally {
    try {
      await client.close();
    } catch {}
    if (proc.exitCode === null) {
      proc.kill("SIGTERM");
      await new Promise((r) => {
        const t = setTimeout(() => {
          if (proc.exitCode === null) proc.kill("SIGKILL");
          r();
        }, 4000);
        proc.once("exit", () => {
          clearTimeout(t);
          r();
        });
      });
    }
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
}

test("P0/P1/P2 + #1-#5 Static Contract Gate: patches 0015-0020, codecs config, and zero JS tampering", () => {
  for (const [label, p] of [
    ["0015", PATCH_0015],
    ["0016", PATCH_0016],
    ["0017", PATCH_0017],
    ["0018", PATCH_0018],
    ["0019", PATCH_0019],
    ["0020", PATCH_0020],
  ]) {
    assert.ok(fs.existsSync(p), `Missing patch ${label}: ${p}`);
    assert.ok(fs.statSync(p).size > 200, `Patch ${label} looks unexpectedly empty`);
  }

  const buildSh = fs.readFileSync(BUILD_SCRIPT, "utf8");
  assert.match(buildSh, /proprietary_codecs\s*=\s*true/, "build-chromium.sh must keep proprietary_codecs = true");
  assert.match(buildSh, /ffmpeg_branding\s*=\s*"Chrome"/, 'build-chromium.sh must keep ffmpeg_branding = "Chrome"');

  // 验证 privacy-shield 扩展已彻底移除 MAIN/ISOLATED 页面脚本注入（GPC 与硬件收敛由 C++ 内核原生提供）
  const psManifest = JSON.parse(fs.readFileSync(PRIVACY_MANIFEST_JSON, "utf8"));
  assert.equal(
    psManifest.content_scripts,
    undefined,
    "privacy-shield manifest.json must not inject any MAIN/ISOLATED content_scripts"
  );
  assert.equal(
    fs.existsSync(path.join(PRIVACY_SHIELD_DIR, "extension", "privacy-shield-main.js")),
    false,
    "obsolete MAIN-world privacy-shield-main.js must be removed"
  );
  assert.equal(
    fs.existsSync(path.join(PRIVACY_SHIELD_DIR, "extension", "privacy-shield-bridge.js")),
    false,
    "obsolete privacy-shield-bridge.js must be removed"
  );

  const sigCheck = verifyModulePackage(PRIVACY_SHIELD_DIR, { expectedModuleId: "privacy-shield" });
  assert.equal(sigCheck.valid, true, `privacy-shield signature invalid: ${JSON.stringify(sigCheck.errors)}`);

  if (fs.existsSync(CHROMIUM_SRC)) {
    const res = spawnSync("bash", [path.join(REPO_ROOT, "scripts", "apply-patches.sh"), CHROMIUM_SRC], {
      encoding: "utf8",
      timeout: 15000,
    });
    assert.equal(res.status, 0, `apply-patches.sh failed: ${res.stdout}\n${res.stderr}`);
    assert.match(res.stdout, /0015-clean-headless-and-automation-markers\.patch/);
    assert.match(res.stdout, /0016-kernel-coherent-hardware-profile-ipc\.patch/);
    assert.match(res.stdout, /0017-strip-debugger-input-marker\.patch/);
    assert.match(res.stdout, /0018-otr-storage-quota-and-offscreen-geometry\.patch/);
    assert.match(res.stdout, /0019-headless-media-devices-fallback\.patch/);
    assert.match(res.stdout, /0020-socks5-udp-associate-relay\.patch/);
  }
});

test("P2 Real-Engine Offline Environment Coherence Gate (real hardware & Mojo IPC override)", async (t) => {
  const chromeBin = resolveChromeBinary();
  if (!chromeBin) {
    t.skip("Compiled Gador Chromium binary not found (set GADOR_COHERENCE_CHROME_BIN or build out/AgentDev/chrome)");
    return;
  }

  const fixture = await startCoherenceFixtureServer();
  t.after(async () => {
    await fixture.close();
  });

  // Case A: 默认模式（显式关闭硬件覆盖 0:0），校验 P0 标记清理 + 真实硬件自洽不变量
  const realProbe = await runRealEngineCoherenceProbe(chromeBin, fixture, {
    GADOR_HARDWARE_PROFILE_OVERRIDE: "0:0",
  });
  const navCheckA = fixture.observedNavHeaders.filter((h) => h.url === "/?check=2").at(-1);
  assert.ok(navCheckA, "Expected second navigation headers to be recorded");

  // 1. P0: 无 HeadlessChrome 标记，UA 与 HTTP/Client Hints 一致
  assert.ok(!realProbe.userAgent.includes("HeadlessChrome"), `UA leaked HeadlessChrome: ${realProbe.userAgent}`);
  assert.equal(realProbe.userAgent, navCheckA.userAgent, "JS navigator.userAgent must equal HTTP User-Agent");
  assert.equal(realProbe.userAgent, realProbe.subresourceHeaders.userAgent, "Subresource User-Agent must match");
  assert.ok(!navCheckA.secChUa.includes("HeadlessChrome"), `Sec-CH-UA leaked HeadlessChrome: ${navCheckA.secChUa}`);
  if (Array.isArray(realProbe.brands)) {
    assert.ok(
      realProbe.brands.every((b) => !String(b.brand).includes("Headless")),
      `navigator.userAgentData.brands leaked Headless: ${JSON.stringify(realProbe.brands)}`
    );
  }

  // 2. P0: webdriver 为 false，且跨 iframe realm 校验为纯原生 C++ getter
  assert.equal(realProbe.webdriver, false, "navigator.webdriver must be false");
  assert.equal(realProbe.crossRealmNative.webdriver, true, "webdriver getter must be native [native code]");
  assert.equal(realProbe.crossRealmNative.hardwareConcurrency, true, "hardwareConcurrency getter must be native");
  assert.equal(realProbe.crossRealmNative.deviceMemory, true, "deviceMemory getter must be native");
  assert.equal(realProbe.crossRealmNative.toStringSelf, true, "Function.prototype.toString must be native");

  // 3. 自指不变量：Main vs Worker 一致、1/512 网格、bcr-vs-range、Canvas 平铺与子矩形一致、WebGL clear 一致
  assert.equal(realProbe.worker.userAgent, realProbe.userAgent, "Worker userAgent must match main thread");
  assert.equal(realProbe.worker.hardwareConcurrency, realProbe.hardwareConcurrency, "Worker hardwareConcurrency must match main");
  assert.equal(realProbe.worker.deviceMemory, realProbe.deviceMemory, "Worker deviceMemory must match main");
  assert.equal(realProbe.worker.offscreenMeasureWidth, realProbe.mainMeasureWidth, "OffscreenCanvas measureText must match main");
  assert.equal(realProbe.measureTextOnGrid, true, `measureText width off 1/512 grid: ${realProbe.mainMeasureWidth}`);
  assert.ok(realProbe.bcrVsRangeDelta < 1e-4, `bcr-vs-range diverged by ${realProbe.bcrVsRangeDelta}`);
  assert.equal(realProbe.canvas.flatUniform, true, "Canvas flat fill must remain uniform on readback");
  assert.equal(realProbe.canvas.subrectMatch, true, "Canvas subrect readback must match full readback");
  if (realProbe.webgl.supported) {
    assert.equal(realProbe.webgl.clearUniform, true, "WebGL clear readback must remain uniform");
  }
  assert.equal(
    realProbe.hardwareConcurrency,
    os.cpus().length,
    "With override=0:0, hardwareConcurrency must reflect real host CPU count"
  );

  // 4. #2 OTR Storage Quota 正常化校验（private 空间不再暴露极小隐身配额）
  const k32GiB = 32 * 1024 * 1024 * 1024;
  assert.ok(
    realProbe.storageEstimate && realProbe.storageEstimate.quota >= k32GiB,
    `Expected OTR storage quota >= 32 GiB, got ${JSON.stringify(realProbe.storageEstimate)}`
  );
  assert.ok(
    realProbe.storageEstimate.quota >= realProbe.storageEstimate.usage,
    "storage quota must always be >= usage"
  );

  // 5. #3 离屏/无头屏幕与窗口几何自洽校验
  const g = realProbe.geometry;
  assert.ok(g.screenWidth >= 1920 && g.screenHeight >= 1080, `Offscreen screen too small: ${JSON.stringify(g)}`);
  assert.equal(g.cssDeviceMatchesScreen, true, `JS window.screen must match CSS matchMedia(device-width/device-height): ${JSON.stringify(g)}`);
  assert.ok(g.availHeight < g.screenHeight, `Expected desktop taskbar reservation (availHeight < screenHeight): ${JSON.stringify(g)}`);
  assert.ok(g.outerWidth > g.innerWidth, `Expected outerWidth > innerWidth: ${JSON.stringify(g)}`);
  assert.ok(g.outerHeight > g.innerHeight, `Expected outerHeight > innerHeight: ${JSON.stringify(g)}`);
  assert.ok(g.outerWidth <= g.availWidth && g.outerHeight <= g.availHeight, `Window must fit within avail screen: ${JSON.stringify(g)}`);
  assert.ok(g.screenX > 0 && g.screenY > 0, `Expected non-zero desktop window origin in offscreen mode: ${JSON.stringify(g)}`);
  assert.ok(g.screenX + g.outerWidth <= g.availWidth, `Window right edge must fit screen: ${JSON.stringify(g)}`);

  // 6. #4 媒体设备合规枚举校验（非空且未授权前 label 全为空字符串）
  assert.ok(Array.isArray(realProbe.mediaDevices) && realProbe.mediaDevices.length >= 1,
    `Expected non-empty mediaDevices enumeration: ${JSON.stringify(realProbe.mediaDevices)}`);
  for (const dev of realProbe.mediaDevices) {
    assert.equal(dev.label, "", `Pre-permission media device label must stay empty: ${JSON.stringify(dev)}`);
  }

  // Case B: P1 Mojo IPC 硬件归一化（4 核 / 4096 MB = 4 GB），验证四路同源一致且原生无 JS 痕迹
  fixture.observedNavHeaders.length = 0;
  fixture.observedSubHeaders.length = 0;
  const normProbe = await runRealEngineCoherenceProbe(chromeBin, fixture, {
    GADOR_HARDWARE_PROFILE_OVERRIDE: "4:4096",
  });
  const navCheckB = fixture.observedNavHeaders.filter((h) => h.url === "/?check=2").at(-1);
  assert.ok(navCheckB, "Expected second navigation headers in normalized probe");

  assert.equal(normProbe.hardwareConcurrency, 4, "Main thread hardwareConcurrency must reflect Mojo IPC override 4");
  assert.equal(normProbe.worker.hardwareConcurrency, 4, "Worker hardwareConcurrency must reflect Mojo IPC override 4");
  assert.equal(normProbe.deviceMemory, 4, "Main thread deviceMemory must reflect Mojo IPC override 4 GB");
  assert.equal(normProbe.worker.deviceMemory, 4, "Worker deviceMemory must reflect Mojo IPC override 4 GB");
  assert.equal(normProbe.crossRealmNative.hardwareConcurrency, true, "Normalized hardwareConcurrency must stay native");
  assert.equal(normProbe.crossRealmNative.deviceMemory, true, "Normalized deviceMemory must stay native");

  // Browser 导航头 & Renderer 子资源头的 Sec-CH-Device-Memory 必须真正发出并与 JS 4 GB 严格一致（绝不静默放行）
  const browserMemHeader = navCheckB.secChDeviceMemory || navCheckB.deviceMemory;
  const subMemHeader = normProbe.subresourceHeaders.secChDeviceMemory || normProbe.subresourceHeaders.deviceMemory;
  assert.ok(
    browserMemHeader,
    `Expected Browser navigation request on trustworthy 127.0.0.1 to send Sec-CH-Device-Memory after Accept-CH; got ${JSON.stringify(navCheckB)}`
  );
  assert.equal(Number(browserMemHeader), 4, `Browser Sec-CH-Device-Memory mismatch: ${browserMemHeader}`);
  assert.ok(
    subMemHeader,
    `Expected Renderer subresource fetch on trustworthy 127.0.0.1 to send Sec-CH-Device-Memory; got ${JSON.stringify(normProbe.subresourceHeaders)}`
  );
  assert.equal(Number(subMemHeader), 4, `Subresource Sec-CH-Device-Memory mismatch: ${subMemHeader}`);

  // Case C: 真实 modules.json + privacy-shield.json(standard) + 加载重签后的 privacy-shield 扩展
  fixture.observedNavHeaders.length = 0;
  fixture.observedSubHeaders.length = 0;
  const extDir = path.join(PRIVACY_SHIELD_DIR, "extension");
  const psProbe = await runRealEngineCoherenceProbe(
    chromeBin,
    fixture,
    { GADOR_HARDWARE_PROFILE_OVERRIDE: "" },
    {
      modulesJson: {
        modules: {
          "privacy-shield": { installed: true, enabled: true },
        },
      },
      privacyShieldJson: {
        level: "standard",
        hardwareNormalization: true,
        gpcHeader: true,
        hideAutomationHints: true,
      },
      extraArgs: [
        "--ozone-platform=headless",
        `--load-extension=${extDir}`,
        `--disable-extensions-except=${extDir}`,
      ],
    }
  );
  const navCheckC = fixture.observedNavHeaders.filter((h) => h.url === "/?check=2").at(-1);
  assert.ok(navCheckC, "Expected second navigation headers in Case C");
  assert.equal(psProbe.hardwareConcurrency, 8, "standard preset must normalize hardwareConcurrency to 8 via Mojo IPC");
  assert.equal(psProbe.worker.hardwareConcurrency, 8, "Worker hardwareConcurrency must equal 8 in standard preset");
  assert.equal(psProbe.deviceMemory, 8, "standard preset must normalize deviceMemory to 8 GB via Mojo IPC");
  assert.equal(psProbe.worker.deviceMemory, 8, "Worker deviceMemory must equal 8 GB in standard preset");
  assert.equal(Number(navCheckC.secChDeviceMemory || navCheckC.deviceMemory), 8, "Browser Sec-CH-Device-Memory must equal 8");
  assert.equal(psProbe.globalPrivacyControl, true, "native C++ GPC must expose navigator.globalPrivacyControl === true");
  assert.equal(psProbe.iframeGlobalPrivacyControl, true, "iframe navigator.globalPrivacyControl must match main");
  assert.equal(psProbe.worker.globalPrivacyControl, true, "Worker navigator.globalPrivacyControl must match main");
  assert.equal(psProbe.gpcAfterSpoofEvent, true, "page-dispatched __gador_privacy_cfg_update__ must not tamper native GPC");
  assert.equal(psProbe.crossRealmNative.globalPrivacyControl, true, "globalPrivacyControl getter must be genuine [native code]");
  assert.equal(psProbe.webdriver, false, "webdriver must remain false with privacy-shield extension loaded");
  assert.equal(psProbe.crossRealmNative.webdriver, true, "webdriver getter must remain native with extension loaded");
  assert.equal(psProbe.crossRealmNative.hardwareConcurrency, true, "hardwareConcurrency getter must remain native with extension loaded");
  assert.equal(psProbe.crossRealmNative.deviceMemory, true, "deviceMemory getter must remain native with extension loaded");
  assert.equal(psProbe.crossRealmNative.toStringSelf, true, "Function.prototype.toString must remain native with extension loaded");
  assert.equal(psProbe.canvas.flatUniform, true, "Canvas flat fill must remain uniform with extension loaded");
  assert.equal(psProbe.canvas.subrectMatch, true, "Canvas subrect must remain consistent with extension loaded");
  assert.ok(psProbe.bcrVsRangeDelta < 1e-4, "bcr-vs-range must remain coherent with extension loaded");

  // Case D: 显式传入 --headless=new + 恶意超大 GADOR_STORAGE_QUOTA_MB 时验证 P0 清除 HeadlessChrome 与防 64 位整数溢出
  fixture.observedNavHeaders.length = 0;
  fixture.observedSubHeaders.length = 0;
  const headlessProbe = await runRealEngineCoherenceProbe(
    chromeBin,
    fixture,
    {
      GADOR_HARDWARE_PROFILE_OVERRIDE: "0:0",
      GADOR_STORAGE_QUOTA_MB: "99999999999999",
    },
    { extraArgs: ["--headless=new"] }
  );
  const navCheckD = fixture.observedNavHeaders.filter((h) => h.url === "/?check=2").at(-1);
  assert.ok(navCheckD, "Expected second navigation headers in --headless=new probe");
  assert.ok(!headlessProbe.userAgent.includes("HeadlessChrome"), `--headless=new UA leaked HeadlessChrome: ${headlessProbe.userAgent}`);
  assert.ok(!navCheckD.secChUa.includes("HeadlessChrome"), `--headless=new Sec-CH-UA leaked HeadlessChrome: ${navCheckD.secChUa}`);
  assert.equal(headlessProbe.webdriver, false, "--headless=new must keep navigator.webdriver === false");
  assert.equal(headlessProbe.globalPrivacyControl, false, "GPC must stay false when privacy-shield module is not enabled");
  assert.ok(
    headlessProbe.storageEstimate.quota >= 32 * 1024 * 1024 * 1024,
    `Overflowing GADOR_STORAGE_QUOTA_MB must safely fall back to >= 32 GiB, got ${JSON.stringify(headlessProbe.storageEstimate)}`
  );

  // Case E: #5 SOCKS5 UDP ASSOCIATE 端到端实测（本地 Mock SOCKS5 代理 + RTCPeerConnection ICE STUN）
  const udpRelay = dgram.createSocket("udp4");
  await new Promise((resolve) => udpRelay.bind(0, "127.0.0.1", resolve));
  const udpRelayPort = udpRelay.address().port;
  let udpFramedPackets = 0;
  udpRelay.on("message", (msg) => {
    // RFC 1928 §7 UDP header: RSV(0,0) FRAG(0) ATYP(1=IPv4 | 4=IPv6)
    if (msg.length >= 10 && msg[0] === 0 && msg[1] === 0 && msg[2] === 0 && (msg[3] === 1 || msg[3] === 4)) {
      udpFramedPackets += 1;
    }
  });

  let sawUdpAssociateCmd = false;
  let rejectAssociation = false;
  let rejectedAssociations = 0;
  const activeSocksClients = new Set();
  const mockSocks5 = net.createServer((sock) => {
    activeSocksClients.add(sock);
    sock.on("error", () => {});
    sock.on("close", () => activeSocksClients.delete(sock));
    let stage = 0;
    let buf = Buffer.alloc(0);
    sock.on("data", (chunk) => {
      buf = Buffer.concat([buf, chunk]);
      if (stage === 0 && buf.length >= 3 && buf[0] === 0x05) {
        const nMethods = buf[1];
        if (buf.length < 2 + nMethods) return;
        buf = buf.subarray(2 + nMethods);
        stage = 1;
        sock.write(Buffer.from([0x05, 0x00])); // NO AUTH
      }
      if (stage === 1 && buf.length >= 10 && buf[0] === 0x05) {
        const cmd = buf[1];
        if (cmd === 0x03) {
          sawUdpAssociateCmd = true;
          if (rejectAssociation) {
            stage = 2;
            // Give the first send time to queue before the proxy rejects UDP.
            setTimeout(() => {
              if (sock.destroyed) return;
              rejectedAssociations++;
              sock.end(Buffer.from([5, 7, 0, 1, 0, 0, 0, 0, 0, 0]));
            }, 150);
            return;
          }
          const reply = Buffer.from([
            0x05, 0x00, 0x00, 0x01,
            127, 0, 0, 1,
            (udpRelayPort >> 8) & 0xff, udpRelayPort & 0xff,
          ]);
          sock.write(reply);
          stage = 2;
        } else {
          // 非 UDP ASSOCIATE（如普通 CONNECT）直接正常拒绝，不影响 localhost 127.0.0.1 绕过代理
          sock.write(Buffer.from([0x05, 0x05, 0x00, 0x01, 0, 0, 0, 0, 0, 0]));
          sock.end();
        }
      }
    });
  });
  await new Promise((resolve) => mockSocks5.listen(0, "127.0.0.1", resolve));
  const socksPort = mockSocks5.address().port;

  const tmpDirE = fs.mkdtempSync(path.join(os.tmpdir(), "gador-socks5-udp-gate-"));
  const profE = path.join(tmpDirE, "profile");
  const sockE = path.join(tmpDirE, "ctl.sock");
  fs.mkdirSync(profE, { recursive: true });
  const stderrE = { text: "" };
  const procE = spawn(
    chromeBin,
    [
      "--agent-daemon",
      "--ozone-platform=headless",
      `--user-data-dir=${profE}`,
      `--agent-socket=${sockE}`,
      "--socks5-udp",
      `--proxy-server=socks5://localhost:${socksPort}`,
      "--proxy-bypass-list=127.0.0.1;localhost",
      "--no-first-run",
      "--no-default-browser-check",
      "--disable-background-networking",
    ],
    { env: { ...process.env, XDG_CONFIG_HOME: path.join(tmpDirE, "cfg") }, stdio: ["ignore", "ignore", "pipe"] }
  );
  procE.stderr.on("data", (d) => {
    stderrE.text += d.toString("utf8");
  });
  const clientE = new AgentKernelClient({ socketPath: sockE, timeoutMs: 15000 });
  try {
    await waitForSocket(sockE, procE, stderrE, 20000);
    await clientE.connect();
    const spE = await clientE.createSpace({ name: "socks5-udp-gate", authMode: "private" });
    const pgE = await clientE.openPage({ spaceId: spE.spaceId, url: `${fixture.baseUrl}/?socks5=1` });
    let readyE = false;
    for (let i = 0; i < 40; i++) {
      try {
        const ok = await clientE.sendCdp(pgE.pageId, "Runtime.evaluate", {
          expression: "typeof window.__runCoherenceProbe === 'function'",
          returnByValue: true,
        });
        if (ok?.result?.value === true) {
          readyE = true;
          break;
        }
      } catch {}
      await new Promise((r) => setTimeout(r, 120));
    }
    assert.equal(readyE, true, "Timed out waiting for Case E page to load");
    // 触发 RTCPeerConnection ICE STUN UDP 分配，观察本地 Mock SOCKS5 是否收到 RFC 1928 CMD=0x03 握手与封装 UDP 包
    await clientE.sendCdp(pgE.pageId, "Runtime.evaluate", {
      expression: `(async () => {
        const pc = new RTCPeerConnection({ iceServers: [{ urls: "stun:127.0.0.1:${udpRelayPort}" }] });
        pc.createDataChannel("probe");
        const offer = await pc.createOffer();
        await pc.setLocalDescription(offer);
        await new Promise(r => setTimeout(r, 900));
        pc.close();
        return true;
      })()`,
      awaitPromise: true,
      returnByValue: true,
    });
    assert.equal(sawUdpAssociateCmd, true, "Expected Network Service P2P UDP socket to issue RFC 1928 SOCKS5 UDP ASSOCIATE (CMD=0x03)");
    assert.ok(udpFramedPackets >= 1, `Expected >= 1 RFC 1928 framed UDP datagram on mock relay, got ${udpFramedPackets}`);

    // 验证 RFC 1928 §7：TCP 控制连接被 RST 断开后，必须立即终止关联，不再盲发 UDP
    await clientE.sendCdp(pgE.pageId, "Runtime.evaluate", {
      expression: `(async () => {
        window.__pcRst = new RTCPeerConnection({ iceServers: [{ urls: "stun:1.2.3.4:3478" }] });
        window.__pcRst.createDataChannel("rst");
        await window.__pcRst.setLocalDescription(await window.__pcRst.createOffer());
        await new Promise(r => setTimeout(r, 350));
      })()`,
      awaitPromise: true,
      returnByValue: true,
    });
    for (const s of activeSocksClients) {
      s.destroy();
    }
    await new Promise((r) => setTimeout(r, 150));
    const countAfterRstStart = udpFramedPackets;
    await new Promise((r) => setTimeout(r, 900));
    assert.equal(
      udpFramedPackets,
      countAfterRstStart,
      `RFC 1928 §7: UDP packets must halt immediately after TCP control RST (${udpFramedPackets - countAfterRstStart} leaked)`
    );

    // A failed pending send can synchronously destroy the owning P2P socket.
    // Chromium restarts a crashed network process, so a live browser alone
    // does not prove that the original process survived the refusal.
    rejectAssociation = true;
    const refused = await clientE.sendCdp(pgE.pageId, "Runtime.evaluate", {
      expression: `(async () => {
        window.__pcRst.close();
        const pc = new RTCPeerConnection({ iceServers: [{ urls: "stun:127.0.0.1:${udpRelayPort}" }] });
        try {
          pc.createDataChannel("denied");
          await pc.setLocalDescription(await pc.createOffer());
          await new Promise(r => setTimeout(r, 1100));
          return true;
        } finally { pc.close(); }
      })()`,
      awaitPromise: true,
      returnByValue: true,
    });
    assert.equal(refused?.result?.value, true);
    assert.ok(rejectedAssociations > 0, "Proxy never rejected a UDP association");
    assert.doesNotMatch(stderrE.text, /Network service crashed|network process crashed|Received signal 11/i);
    assert.equal(udpFramedPackets, countAfterRstStart, "Rejected UDP association transmitted data");
  } finally {
    try { await clientE.close(); } catch {}
    if (procE.exitCode === null) {
      procE.kill("SIGTERM");
      await new Promise((r) => procE.once("exit", r));
    }
    for (const s of activeSocksClients) {
      s.destroy();
    }
    await new Promise((r) => mockSocks5.close(r));
    await new Promise((r) => udpRelay.close(r));
    fs.rmSync(tmpDirE, { recursive: true, force: true, maxRetries: 6, retryDelay: 120 });
  }

  // Case F: --socks5-udp Fail-Closed 验证（不可解析代理绝不静默回退裸 UDP）
  const decoyUdp = dgram.createSocket("udp4");
  await new Promise((resolve) => decoyUdp.bind(0, "127.0.0.1", resolve));
  const decoyPort = decoyUdp.address().port;
  let decoyDirectHits = 0;
  decoyUdp.on("message", () => {
    decoyDirectHits += 1;
  });

  const tmpDirF = fs.mkdtempSync(path.join(os.tmpdir(), "gador-socks5-failclosed-"));
  const profF = path.join(tmpDirF, "profile");
  const sockF = path.join(tmpDirF, "ctl.sock");
  fs.mkdirSync(profF, { recursive: true });
  const stderrF = { text: "" };
  const procF = spawn(
    chromeBin,
    [
      "--agent-daemon",
      "--ozone-platform=headless",
      `--user-data-dir=${profF}`,
      `--agent-socket=${sockF}`,
      "--socks5-udp",
      "--proxy-server=socks5://unparseable.invalid:1080",
      "--proxy-bypass-list=127.0.0.1;localhost",
      "--no-first-run",
      "--no-default-browser-check",
      "--disable-background-networking",
    ],
    { env: { ...process.env, XDG_CONFIG_HOME: path.join(tmpDirF, "cfg") }, stdio: ["ignore", "ignore", "pipe"] }
  );
  procF.stderr.on("data", (d) => {
    stderrF.text += d.toString("utf8");
  });
  const clientF = new AgentKernelClient({ socketPath: sockF, timeoutMs: 15000 });
  try {
    await waitForSocket(sockF, procF, stderrF, 20000);
    await clientF.connect();
    const spF = await clientF.createSpace({ name: "socks5-failclosed", authMode: "private" });
    const pgF = await clientF.openPage({ spaceId: spF.spaceId, url: `${fixture.baseUrl}/?failclosed=1` });
    for (let i = 0; i < 40; i++) {
      try {
        const ok = await clientF.sendCdp(pgF.pageId, "Runtime.evaluate", {
          expression: "document.readyState === 'complete' && location.href !== 'about:blank'",
          returnByValue: true,
        });
        if (ok?.result?.value === true) break;
      } catch {}
      await new Promise((r) => setTimeout(r, 100));
    }
    await clientF.sendCdp(pgF.pageId, "Runtime.evaluate", {
      expression: `(async () => {
        const pc = new RTCPeerConnection({ iceServers: [{ urls: "stun:127.0.0.1:${decoyPort}" }] });
        pc.createDataChannel("fc");
        const offer = await pc.createOffer();
        await pc.setLocalDescription(offer);
        await new Promise(r => setTimeout(r, 700));
        pc.close();
        return true;
      })()`,
      awaitPromise: true,
      returnByValue: true,
    });
    assert.equal(decoyDirectHits, 0, `Fail-Closed violated: --socks5-udp leaked ${decoyDirectHits} direct UDP packets`);
  } finally {
    try { await clientF.close(); } catch {}
    if (procF.exitCode === null) {
      procF.kill("SIGTERM");
      await new Promise((r) => procF.once("exit", r));
    }
    await new Promise((r) => decoyUdp.close(r));
    fs.rmSync(tmpDirF, { recursive: true, force: true, maxRetries: 6, retryDelay: 120 });
  }
});
