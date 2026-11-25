// Gador Media Watch store & dual-mode (stable / economy) video-stream digest engine.
// Handles native <video> AND software-rendered (WASM / Canvas 2D / WebGL) players
// via Chromium Viz compositor clip capture, local frame-diff deduplication, and
// timestamped sprite-sheet grid packing with zero external dependencies.
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

export const MEDIA_WATCH_PRESETS = {
  stable: {
    mode: "stable",
    captureStrategy: "viz_clip",
    sampleIntervalMs: 1200,
    maxFrames: 4,
    grid: "2x2",
    cellWidth: 640,
    cellHeight: 360,
    jpegQuality: 72,
    diffThreshold: 6,
    includeSubtitles: true,
    includeDanmaku: true,
    preferTextOnly: false,
  },
  economy: {
    mode: "economy",
    captureStrategy: "viz_clip",
    sampleIntervalMs: 2500,
    maxFrames: 9,
    grid: "3x3",
    cellWidth: 320,
    cellHeight: 180,
    jpegQuality: 52,
    diffThreshold: 14,
    includeSubtitles: true,
    includeDanmaku: true,
    preferTextOnly: true,
  },
};

export const MEDIA_WATCH_GRID_OPTIONS = ["1x1", "2x2", "3x3"];

export function resolveMediaWatchConfigPath() {
  if (process.env.GADOR_MEDIA_WATCH_FILE) {
    return process.env.GADOR_MEDIA_WATCH_FILE;
  }
  const cfgDir = path.join(
    process.env.XDG_CONFIG_HOME || path.join(os.homedir(), ".config"),
    "gador"
  );
  return path.join(cfgDir, "media-watch.json");
}

function clampInt(val, min, max, fallback) {
  const n = Number(val);
  if (!Number.isFinite(n)) return fallback;
  return Math.min(max, Math.max(min, Math.round(n)));
}

function normalizeMediaWatch(raw) {
  const presetKey =
    raw && typeof raw.mode === "string" && MEDIA_WATCH_PRESETS[raw.mode]
      ? raw.mode
      : "stable";
  const base = { ...MEDIA_WATCH_PRESETS[presetKey] };

  if (raw && typeof raw === "object") {
    if (MEDIA_WATCH_GRID_OPTIONS.includes(raw.grid)) {
      base.grid = raw.grid;
    }
    base.sampleIntervalMs = clampInt(raw.sampleIntervalMs, 400, 15000, base.sampleIntervalMs);
    base.maxFrames = clampInt(raw.maxFrames, 1, 9, base.maxFrames);
    base.cellWidth = clampInt(raw.cellWidth, 240, 1280, base.cellWidth);
    base.cellHeight = clampInt(raw.cellHeight, 135, 720, base.cellHeight);
    base.jpegQuality = clampInt(raw.jpegQuality, 25, 95, base.jpegQuality);
    base.diffThreshold = clampInt(raw.diffThreshold, 0, 60, base.diffThreshold);
    if (typeof raw.includeSubtitles === "boolean") base.includeSubtitles = raw.includeSubtitles;
    if (typeof raw.includeDanmaku === "boolean") base.includeDanmaku = raw.includeDanmaku;
    if (typeof raw.preferTextOnly === "boolean") base.preferTextOnly = raw.preferTextOnly;
    if (typeof raw.updatedAt === "string") base.updatedAt = raw.updatedAt;
    if (typeof raw.updatedBy === "string") base.updatedBy = raw.updatedBy;
  }
  return base;
}

export function getMediaWatchState() {
  const configFile = resolveMediaWatchConfigPath();
  let parsed = null;
  try {
    if (fs.existsSync(configFile)) {
      parsed = JSON.parse(fs.readFileSync(configFile, "utf8"));
    }
  } catch {
    parsed = null;
  }
  const mediaWatch = normalizeMediaWatch(parsed);
  return {
    configFile,
    editableByAi: true,
    presets: Object.keys(MEDIA_WATCH_PRESETS),
    mediaWatch,
  };
}

export function updateMediaWatch(patch = {}, { actor = "user" } = {}) {
  const configFile = resolveMediaWatchConfigPath();
  const current = getMediaWatchState().mediaWatch;
  let next = { ...current };

  if (patch && typeof patch.mode === "string") {
    if (!MEDIA_WATCH_PRESETS[patch.mode]) {
      const err = new Error(
        `Unsupported media-watch mode: ${patch.mode} (expected stable | economy)`
      );
      err.code = "ERR_INVALID_PARAMS";
      throw err;
    }
    next = { ...MEDIA_WATCH_PRESETS[patch.mode] };
  }

  for (const key of [
    "sampleIntervalMs",
    "maxFrames",
    "grid",
    "cellWidth",
    "cellHeight",
    "jpegQuality",
    "diffThreshold",
    "includeSubtitles",
    "includeDanmaku",
    "preferTextOnly",
  ]) {
    if (patch && patch[key] !== undefined) {
      next[key] = patch[key];
    }
  }

  const normalized = normalizeMediaWatch({
    ...next,
    updatedAt: new Date().toISOString(),
    updatedBy: actor === "ai" ? "ai" : "user",
  });

  const cfgDir = path.dirname(configFile);
  fs.mkdirSync(cfgDir, { recursive: true, mode: 0o700 });
  const tmpFile = `${configFile}.tmp.${process.pid}.${Date.now()}`;
  fs.writeFileSync(tmpFile, JSON.stringify(normalized, null, 2) + "\n", {
    mode: 0o600,
  });
  fs.renameSync(tmpFile, configFile);

  return {
    configFile,
    editableByAi: true,
    presets: Object.keys(MEDIA_WATCH_PRESETS),
    mediaWatch: normalized,
  };
}

export function buildMediaInspectExpression() {
  return `(() => {
    const vw = window.innerWidth || 1280;
    const vh = window.innerHeight || 800;
    const clampRect = (r) => {
      if (!r || r.width < 80 || r.height < 60) return null;
      const x = Math.max(0, Math.floor(r.left));
      const y = Math.max(0, Math.floor(r.top));
      const right = Math.min(vw, Math.ceil(r.right));
      const bottom = Math.min(vh, Math.ceil(r.bottom));
      const width = right - x;
      const height = bottom - y;
      if (width < 80 || height < 60) return null;
      return { x, y, width, height, area: width * height };
    };

    const videos = [...document.querySelectorAll("video")].map((v, idx) => {
      const rect = clampRect(v.getBoundingClientRect());
      return {
        idx,
        rect,
        paused: v.paused,
        ended: v.ended,
        muted: v.muted,
        volume: Number((v.volume ?? 1).toFixed(2)),
        playbackRate: v.playbackRate ?? 1,
        currentTime: Number.isFinite(v.currentTime) ? Number(v.currentTime.toFixed(2)) : 0,
        duration: Number.isFinite(v.duration) ? Number(v.duration.toFixed(2)) : null,
        videoWidth: v.videoWidth || 0,
        videoHeight: v.videoHeight || 0,
        readyState: v.readyState,
      };
    }).filter((v) => v.rect);

    const canvases = [...document.querySelectorAll("canvas")].map((c, idx) => {
      const rect = clampRect(c.getBoundingClientRect());
      return {
        idx,
        rect,
        width: c.width || 0,
        height: c.height || 0,
        inPlayerWrap: Boolean(c.closest("[class*='player'], [id*='player'], [class*='video'], [id*='video']")),
      };
    }).filter((c) => c.rect);

    videos.sort((a, b) => b.rect.area - a.rect.area);
    canvases.sort((a, b) => {
      if (a.inPlayerWrap !== b.inPlayerWrap) return a.inPlayerWrap ? -1 : 1;
      return b.rect.area - a.rect.area;
    });

    const topVideo = videos[0] || null;
    const topCanvas = canvases[0] || null;

    // Detect software-rendered players (WASM/Canvas/WebGL) vs native <video>
    let rendererKind = "none";
    let primaryRect = null;
    if (topVideo && topCanvas && topCanvas.rect.area >= topVideo.rect.area * 0.7) {
      rendererKind = topVideo.videoWidth === 0 ? "software_canvas" : "hybrid_video_canvas";
      primaryRect = topCanvas.rect;
    } else if (topVideo) {
      rendererKind = "native_video";
      primaryRect = topVideo.rect;
    } else if (topCanvas) {
      rendererKind = "software_canvas";
      primaryRect = topCanvas.rect;
    } else {
      const container = document.querySelector(
        ".bpx-player-video-wrap, .bpx-player-primary-area, #bilibili-player, [class*='video-player'], [id*='player']"
      );
      if (container) {
        const cr = clampRect(container.getBoundingClientRect());
        if (cr) {
          rendererKind = "player_container";
          primaryRect = cr;
        }
      }
    }

    // Collect live visible subtitles (HTML5 textTracks + Bilibili / common subtitle DOM)
    const subtitles = [];
    for (const v of document.querySelectorAll("video")) {
      try {
        for (const track of v.textTracks || []) {
          if (track.mode !== "disabled" && track.activeCues) {
            for (const cue of track.activeCues) {
              const t = String(cue.text || "").replace(/\\s+/g, " ").trim();
              if (t && !subtitles.includes(t)) subtitles.push(t);
            }
          }
        }
      } catch {}
    }
    const subSelectors = [
      ".bpx-player-subtitle-panel-text",
      ".bili-subtitle-x-subtitle-panel-text",
      ".ytp-caption-segment",
      "[class*='subtitle-text']",
      "[class*='caption-text']",
    ];
    for (const sel of subSelectors) {
      for (const el of document.querySelectorAll(sel)) {
        const t = (el.innerText || "").replace(/\\s+/g, " ").trim();
        if (t && t.length <= 200 && !subtitles.includes(t)) subtitles.push(t);
      }
    }

    // Collect visible danmaku (Bilibili / live stream overlays)
    const danmaku = [];
    const dmSelectors = [
      ".bpx-player-row-dm-wrap .bili-dm",
      ".bpx-player-dm-wrap .bili-dm",
      ".bili-danmaku-x-dm",
      ".danmaku-item",
    ];
    for (const sel of dmSelectors) {
      for (const el of document.querySelectorAll(sel)) {
        const t = (el.innerText || "").replace(/\\s+/g, " ").trim();
        if (t && t.length <= 80 && !danmaku.includes(t)) {
          danmaku.push(t);
          if (danmaku.length >= 20) break;
        }
      }
      if (danmaku.length >= 20) break;
    }

    return JSON.stringify({
      url: location.href,
      title: document.title,
      viewport: { width: vw, height: vh },
      rendererKind,
      playerRect: primaryRect
        ? { x: primaryRect.x, y: primaryRect.y, width: primaryRect.width, height: primaryRect.height }
        : null,
      video: topVideo
        ? {
            paused: topVideo.paused,
            ended: topVideo.ended,
            muted: topVideo.muted,
            volume: topVideo.volume,
            playbackRate: topVideo.playbackRate,
            currentTime: topVideo.currentTime,
            duration: topVideo.duration,
            videoWidth: topVideo.videoWidth,
            videoHeight: topVideo.videoHeight,
            readyState: topVideo.readyState,
          }
        : null,
      videoCount: videos.length,
      canvasCount: canvases.length,
      subtitles: subtitles.slice(0, 12),
      danmaku: danmaku.slice(0, 20),
    });
  })()`;
}

function formatTimeLabel(videoTimeSec, elapsedMs) {
  if (typeof videoTimeSec === "number" && Number.isFinite(videoTimeSec) && videoTimeSec >= 0) {
    const total = Math.floor(videoTimeSec);
    const h = Math.floor(total / 3600);
    const m = Math.floor((total % 3600) / 60);
    const s = total % 60;
    return h > 0
      ? `${h}:${String(m).padStart(2, "0")}:${String(s).padStart(2, "0")}`
      : `${String(m).padStart(2, "0")}:${String(s).padStart(2, "0")}`;
  }
  return `+${(elapsedMs / 1000).toFixed(1)}s`;
}

// Compute a 32x18 grayscale fingerprint in memory (zero DOM mutation) from a
// Viz-captured JPEG data URL. Returns null if running on mock CDP daemon.
async function computeFrameSignature(client, pageId, base64Jpeg) {
  if (!base64Jpeg || base64Jpeg.length < 64) return null;
  const expr = `(async () => {
    try {
      const res = await fetch(${JSON.stringify("data:image/jpeg;base64," + base64Jpeg)});
      const blob = await res.blob();
      const bmp = await createImageBitmap(blob);
      const w = 32, h = 18;
      const c = typeof OffscreenCanvas !== "undefined" ? new OffscreenCanvas(w, h) : Object.assign(document.createElement("canvas"), { width: w, height: h });
      const ctx = c.getContext("2d", { willReadFrequently: true });
      ctx.drawImage(bmp, 0, 0, w, h);
      bmp.close();
      const d = ctx.getImageData(0, 0, w, h).data;
      const gray = new Array(w * h);
      for (let i = 0, j = 0; i < d.length; i += 4, j++) {
        gray[j] = (d[i] * 77 + d[i + 1] * 150 + d[i + 2] * 29) >> 8;
      }
      return JSON.stringify(gray);
    } catch {
      return null;
    }
  })()`;
  const evalRes = await client.sendCdp(pageId, "Runtime.evaluate", {
    expression: expr,
    awaitPromise: true,
    returnByValue: true,
  });
  const raw = evalRes?.result?.value;
  if (typeof raw !== "string") return null;
  try {
    const arr = JSON.parse(raw);
    return Array.isArray(arr) && arr.length > 0 ? arr : null;
  } catch {
    return null;
  }
}

function computeMeanAbsDiff(sigA, sigB) {
  if (!sigA || !sigB || sigA.length !== sigB.length) return 255;
  let sum = 0;
  for (let i = 0; i < sigA.length; i++) {
    sum += Math.abs(sigA[i] - sigB[i]);
  }
  return sum / sigA.length;
}

// Pack 2..9 retained key frames into one timestamped JPEG sprite sheet in memory.
async function packFramesIntoGrid(client, pageId, frames, { grid, cellWidth, cellHeight, jpegQuality }) {
  const cols = grid === "3x3" ? 3 : grid === "2x2" ? 2 : 1;
  const rows = Math.max(1, Math.ceil(frames.length / cols));
  const payload = frames.map((f) => ({ data: f.base64, label: f.label }));
  const expr = `(async () => {
    try {
      const items = ${JSON.stringify(payload)};
      const cols = ${cols};
      const rows = ${rows};
      const cw = ${cellWidth};
      const ch = ${cellHeight};
      const canvas = typeof OffscreenCanvas !== "undefined"
        ? new OffscreenCanvas(cols * cw, rows * ch)
        : Object.assign(document.createElement("canvas"), { width: cols * cw, height: rows * ch });
      const ctx = canvas.getContext("2d");
      ctx.fillStyle = "#0e1116";
      ctx.fillRect(0, 0, cols * cw, rows * ch);
      for (let i = 0; i < items.length; i++) {
        const col = i % cols;
        const row = Math.floor(i / cols);
        const x = col * cw;
        const y = row * ch;
        const res = await fetch("data:image/jpeg;base64," + items[i].data);
        const blob = await res.blob();
        const bmp = await createImageBitmap(blob);
        ctx.drawImage(bmp, x, y, cw, ch);
        bmp.close();
        ctx.strokeStyle = "rgba(255,255,255,0.22)";
        ctx.lineWidth = 2;
        ctx.strokeRect(x + 1, y + 1, cw - 2, ch - 2);
        const label = "#" + (i + 1) + " " + items[i].label;
        ctx.font = "bold 16px sans-serif";
        const tw = Math.ceil(ctx.measureText(label).width);
        ctx.fillStyle = "rgba(0,0,0,0.72)";
        ctx.fillRect(x + 8, y + 8, tw + 14, 24);
        ctx.fillStyle = "#ffffff";
        ctx.fillText(label, x + 15, y + 25);
      }
      let dataUrl = "";
      if (typeof canvas.convertToBlob === "function") {
        const outBlob = await canvas.convertToBlob({ type: "image/jpeg", quality: ${(jpegQuality / 100).toFixed(2)} });
        const buf = await outBlob.arrayBuffer();
        const bytes = new Uint8Array(buf);
        let bin = "";
        for (let i = 0; i < bytes.length; i += 0x8000) {
          bin += String.fromCharCode(...bytes.subarray(i, i + 0x8000));
        }
        return btoa(bin);
      }
      dataUrl = canvas.toDataURL("image/jpeg", ${(jpegQuality / 100).toFixed(2)});
      return dataUrl.split(",")[1] || "";
    } catch {
      return null;
    }
  })()`;

  const res = await client.sendCdp(pageId, "Runtime.evaluate", {
    expression: expr,
    awaitPromise: true,
    returnByValue: true,
  });
  const val = res?.result?.value;
  return typeof val === "string" && val.length > 0 ? val : null;
}

export async function inspectMediaPage(client, pageId) {
  const evalRes = await client.sendCdp(pageId, "Runtime.evaluate", {
    expression: buildMediaInspectExpression(),
    returnByValue: true,
  });
  const raw = evalRes?.result?.value;
  if (typeof raw === "string") {
    return JSON.parse(raw);
  }
  return {
    url: "",
    title: "",
    rendererKind: "mock",
    playerRect: null,
    video: null,
    videoCount: 0,
    canvasCount: 0,
    subtitles: [],
    danmaku: [],
  };
}

export async function runMediaWatchDigest(client, pageId, options = {}) {
  const stored = getMediaWatchState().mediaWatch;
  const presetBase =
    options.mode && MEDIA_WATCH_PRESETS[options.mode]
      ? MEDIA_WATCH_PRESETS[options.mode]
      : stored;

  const cfg = normalizeMediaWatch({
    ...presetBase,
    ...options,
  });

  const maxSlots = cfg.grid === "3x3" ? 9 : cfg.grid === "2x2" ? 4 : 1;
  const effectiveMaxFrames = Math.min(cfg.maxFrames, maxSlots);
  const durationSec = clampInt(
    options.durationSec,
    0,
    60,
    cfg.mode === "economy" ? 10 : 5
  );
  const sampleCount =
    durationSec === 0
      ? 1
      : Math.min(
          16,
          Math.max(1, Math.floor((durationSec * 1000) / cfg.sampleIntervalMs) + 1)
        );

  const initialInspect = await inspectMediaPage(client, pageId);
  const clip = initialInspect.playerRect
    ? {
        x: initialInspect.playerRect.x,
        y: initialInspect.playerRect.y,
        width: initialInspect.playerRect.width,
        height: initialInspect.playerRect.height,
        scale: 1,
      }
    : undefined;

  const retained = [];
  const subtitleSet = new Set(initialInspect.subtitles || []);
  const danmakuSet = new Set(initialInspect.danmaku || []);
  let lastSig = null;
  let sampledFrames = 0;
  let droppedDuplicates = 0;
  const startTs = Date.now();

  for (let i = 0; i < sampleCount; i++) {
    if (i > 0) {
      await new Promise((r) => setTimeout(r, cfg.sampleIntervalMs));
    }

    const curInspect = i === 0 ? initialInspect : await inspectMediaPage(client, pageId);
    if (cfg.includeSubtitles) {
      for (const s of curInspect.subtitles || []) subtitleSet.add(s);
    }
    if (cfg.includeDanmaku) {
      for (const d of curInspect.danmaku || []) danmakuSet.add(d);
    }

    const shotParams = {
      format: "jpeg",
      quality: cfg.jpegQuality,
      fromSurface: true,
      ...(clip ? { clip } : {}),
    };
    const shot = await client.sendCdp(pageId, "Page.captureScreenshot", shotParams);
    const b64 = typeof shot?.data === "string" ? shot.data : "";
    sampledFrames++;

    const sig = await computeFrameSignature(client, pageId, b64);
    const mad = lastSig && sig ? computeMeanAbsDiff(lastSig, sig) : 255;

    if (retained.length === 0 || mad >= cfg.diffThreshold) {
      lastSig = sig || lastSig;
      retained.push({
        base64: b64,
        label: formatTimeLabel(curInspect.video?.currentTime, Date.now() - startTs),
        diffScore: Number(mad.toFixed(2)),
        videoTime: curInspect.video?.currentTime ?? null,
      });
      if (retained.length >= effectiveMaxFrames) {
        break;
      }
    } else {
      droppedDuplicates++;
    }
  }

  const subtitles = [...subtitleSet].slice(0, 30);
  const danmaku = [...danmakuSet].slice(0, 30);

  // Economy mode text-only short-circuit when user explicitly opts in or subtitles are rich & scene is static
  const forceImage = options.forceImage === true;
  const skipImage =
    !forceImage &&
    cfg.preferTextOnly &&
    options.textOnlyIfAvailable === true &&
    subtitles.length >= 2 &&
    retained.length <= 1;

  let finalBase64 = "";
  let packedGrid = "none";
  if (!skipImage && retained.length > 0) {
    if (retained.length === 1 || cfg.grid === "1x1") {
      finalBase64 = retained[0].base64;
      packedGrid = "1x1";
    } else {
      const gridB64 = await packFramesIntoGrid(client, pageId, retained, cfg);
      if (gridB64) {
        finalBase64 = gridB64;
        packedGrid = cfg.grid;
      } else {
        finalBase64 = retained[retained.length - 1].base64;
        packedGrid = "1x1";
      }
    }
  }

  const summary = {
    pageId,
    mode: cfg.mode,
    captureStrategy: cfg.captureStrategy,
    rendererKind: initialInspect.rendererKind,
    title: initialInspect.title,
    url: initialInspect.url,
    playerRect: initialInspect.playerRect,
    video: initialInspect.video,
    sampledFrames,
    retainedFrames: retained.length,
    droppedDuplicates,
    packedGrid,
    imageBytes: finalBase64 ? Buffer.from(finalBase64, "base64").length : 0,
    timeline: retained.map((f, idx) => ({
      index: idx + 1,
      label: f.label,
      videoTime: f.videoTime,
      diffScore: f.diffScore,
    })),
    subtitles,
    danmaku,
  };

  if (finalBase64) {
    return {
      __mcpImage: true,
      mimeType: "image/jpeg",
      data: finalBase64,
      pageId,
      summary,
    };
  }
  return summary;
}

export async function runMediaControl(client, pageId, { action, value } = {}) {
  const allowed = new Set(["play", "pause", "toggle", "seek", "rate", "mute", "unmute"]);
  if (!allowed.has(action)) {
    const err = new Error(
      `Unsupported media action: ${action} (expected play | pause | toggle | seek | rate | mute | unmute)`
    );
    err.code = "ERR_INVALID_PARAMS";
    throw err;
  }

  const expr = `(async () => {
    const videos = [...document.querySelectorAll("video")].sort((a, b) => {
      const ra = a.getBoundingClientRect();
      const rb = b.getBoundingClientRect();
      return rb.width * rb.height - ra.width * ra.height;
    });
    const v = videos[0] || null;
    const action = ${JSON.stringify(action)};
    const value = ${JSON.stringify(value ?? null)};

    if (v) {
      if (action === "play") { await v.play().catch(() => {}); }
      else if (action === "pause") { v.pause(); }
      else if (action === "toggle") { if (v.paused) await v.play().catch(() => {}); else v.pause(); }
      else if (action === "seek" && typeof value === "number" && Number.isFinite(value)) { v.currentTime = Math.max(0, value); }
      else if (action === "rate" && typeof value === "number" && value >= 0.25 && value <= 4) { v.playbackRate = value; }
      else if (action === "mute") { v.muted = true; }
      else if (action === "unmute") { v.muted = false; }
      return JSON.stringify({
        ok: true,
        via: "native_video",
        action,
        paused: v.paused,
        muted: v.muted,
        playbackRate: v.playbackRate,
        currentTime: Number.isFinite(v.currentTime) ? Number(v.currentTime.toFixed(2)) : 0,
      });
    }
    return JSON.stringify({ ok: false, via: "fallback_required", action });
  })()`;

  const res = await client.sendCdp(pageId, "Runtime.evaluate", {
    expression: expr,
    awaitPromise: true,
    returnByValue: true,
  });
  const raw = res?.result?.value;
  const parsed = typeof raw === "string" ? JSON.parse(raw) : { ok: true, via: "mock", action };

  if (!parsed.ok && parsed.via === "fallback_required") {
    // Software-rendered player fallback (no <video> element): use standard keyboard shortcut
    const keyMap = {
      play: " ",
      pause: " ",
      toggle: " ",
      mute: "m",
      unmute: "m",
      seek: typeof value === "number" && value < 0 ? "ArrowLeft" : "ArrowRight",
    };
    const key = keyMap[action];
    if (key) {
      await client.sendCdp(pageId, "Input.dispatchKeyEvent", { type: "keyDown", key });
      await client.sendCdp(pageId, "Input.dispatchKeyEvent", { type: "keyUp", key });
      return { ok: true, via: "keyboard_fallback", action, key };
    }
    return { ok: false, via: "software_canvas_unsupported_action", action };
  }
  return parsed;
}
