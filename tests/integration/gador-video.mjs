// Linux integration, Node 22+, ffmpeg with libx264 and a dedicated Wayland socket.
// GADOR_TEST_WAYLAND_DISPLAY=/path/to/socket node tests/integration/gador-video.mjs /path/to/bin/gador mounted remounted
// GADOR_VIDEO_FIXTURE=motion selects 20 seconds of moving 720p60 video.
// Every mode starts a separate browser. Output is one JSON record per run.
import assert from "node:assert/strict";
import { execFileSync, spawn } from "node:child_process";
import { randomUUID } from "node:crypto";
import { once } from "node:events";
import fs from "node:fs";
import { createServer } from "node:http";
import path from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { AgentKernelClient } from "../../clients/protocol/client.mjs";

const [program, ...modes] = process.argv.slice(2);
const allowed = ["offscreen", "mounted", "detached", "remounted", "switching", "transition"];
assert(program && modes.every(m => allowed.includes(m)),
  "Usage: node tests/integration/gador-video.mjs /path/to/bin/gador [" + allowed.join("|") + "] ...");
if (!modes.length) modes.push(...allowed);
const engine = fs.realpathSync(program);
fs.accessSync(engine, fs.constants.X_OK);
const socket = process.env.GADOR_TEST_WAYLAND_DISPLAY ||
  (process.env.WAYLAND_DISPLAY?.endsWith("-agent") && process.env.WAYLAND_DISPLAY);
assert(socket, "Set GADOR_TEST_WAYLAND_DISPLAY to a dedicated Wayland test socket");
const display = path.resolve(process.env.XDG_RUNTIME_DIR || "/tmp", socket);
assert(fs.statSync(display).isSocket(), "Invalid Wayland display");

const fixture = process.env.GADOR_VIDEO_FIXTURE || "bars";
const samples = {
  bars: ["smptebars=size=1280x720:rate=60", 600, 10],
  motion: ["testsrc2=size=1280x720:rate=60", 1200, 20],
  motion30: ["testsrc2=size=640x360:rate=30", 600, 20],
};
assert(Object.hasOwn(samples, fixture), "GADOR_VIDEO_FIXTURE must be bars, motion or motion30");
const [source, frames, seconds] = samples[fixture];

// This function runs in our local test page. No changes to playbackRate or clocks.
async function measure(mode, frameDuration) {
  const sleep = ms => new Promise(resolve => setTimeout(resolve, ms));
  const tick = () => new Promise(requestAnimationFrame);
  const [a, b] = document.querySelectorAll("video");
  if (mode === "transition") {
    const rates = {};
    async function sample(name) {
      await sleep(350);
      const start = await tick();
      let end = start, count = 0;
      while (end - start < 750) {
        end = await tick();
        count++;
      }
      rates[name] = Math.round(1000 * count / (end - start));
    }
    await sample("idle");
    a.src = b.src = "clip.mp4";
    await a.play();
    await sample("first");
    await b.play();
    await sample("both");
    a.pause();
    await sample("second");
    b.pause();
    await sample("paused");
    await a.play();
    await sample("resumed");
    a.removeAttribute("src");
    a.load();
    await sample("unloaded");
    return rates;
  }

  b.remove();
  a.style.cssText = "display:block;width:100%;height:100vh;object-fit:contain";
  const intervals = [], delays = [];
  let lastTick, previous, callbacks = 0, skips = 0, gaps = 0, late = 0;
  function animation(t) {
    if (lastTick !== undefined) intervals.push(t - lastTick);
    lastTick = t;
    if (!a.ended) requestAnimationFrame(animation);
  }
  function video(now, metadata) {
    if (previous) {
      skips += metadata.presentedFrames - previous.presentedFrames - 1;
      if (metadata.mediaTime - previous.mediaTime > frameDuration * 1.45) gaps++;
    }
    if (now > metadata.expectedDisplayTime + 4) late++;
    delays.push(now - metadata.presentationTime);
    callbacks++;
    previous = metadata;
    a.requestVideoFrameCallback(video);
  }
  const ended = new Promise((resolve, reject) => {
    a.onended = resolve;
    a.onerror = () => reject(new Error(a.error?.message || "Media error"));
  });
  a.addEventListener("playing", () => {
    requestAnimationFrame(animation);
    a.requestVideoFrameCallback(video);
  }, { once: true });
  await sleep(1500);
  a.src = "clip.mp4";
  await Promise.all([ended, a.play()]);
  const quality = a.getVideoPlaybackQuality();
  intervals.sort((x, y) => x - y);
  delays.sort((x, y) => x - y);
  const percentile = (list, p) => list[Math.floor(list.length * p)];
  return {
    seconds: a.currentTime, frames: quality.totalVideoFrames, dropped: quality.droppedVideoFrames,
    videoCallbacks: callbacks, skips, gaps, late, delayP95: percentile(delays, .95),
    raf: intervals.length, median: percentile(intervals, .5), p95: percentile(intervals, .95),
    max: intervals.at(-1), width: innerWidth, height: innerHeight, dpr: devicePixelRatio,
  };
}

function findGpu(root) {
  const pending = [root], seen = new Set();
  while (pending.length) {
    const pid = pending.pop();
    if (!pid || seen.has(pid)) continue;
    seen.add(pid);
    const proc = "/proc/" + pid;
    try {
      if (fs.readFileSync(proc + "/cmdline", "utf8").split(/[\0\s]+/).includes("--type=gpu-process"))
        return Number(pid);
      for (const tid of fs.readdirSync(proc + "/task")) {
        try {
          pending.push(...fs.readFileSync(proc + "/task/" + tid + "/children", "utf8").trim().split(/\s+/));
        } catch { /* Worker thread exited. */ }
      }
    } catch { /* Child exited. */ }
  }
  return null;
}

function passes(mode, result, maxDropRate) {
  if (mode === "transition") {
    return ["idle", "paused", "unloaded"].every(k => result[k] >= 55 && result[k] <= 65) &&
      ["first", "both", "second", "resumed"].every(k => result[k] >= 125 && result[k] <= 150);
  }
  return result.frames === frames && Math.abs(result.seconds - seconds) < .05 &&
    result.dropped <= frames * maxDropRate && result.raf >= 45 * result.seconds &&
    result.p95 < 40 && result.videoCallbacks >= frames * .9;
}

async function listen(server) {
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  return server.address().port;
}

async function environment(dir) {
  function create(name) {
    const target = path.join(dir, name);
    fs.mkdirSync(target, { mode: 0o700 });
    return target;
  }
  const probe = createServer();
  const port = await listen(probe);
  await new Promise(resolve => probe.close(resolve));
  return {
    PATH: process.env.PATH, LANG: process.env.LANG || "C.UTF-8",
    HOME: create("home"), TMPDIR: create("tmp"), XDG_RUNTIME_DIR: create("run"),
    XDG_CACHE_HOME: create("cache"), XDG_CONFIG_HOME: create("config"),
    XDG_STATE_HOME: create("state"), XDG_DATA_HOME: create("local"),
    WAYLAND_DISPLAY: display, GADOR_DAEMON_DISPLAY: "wayland",
    GADOR_BG_TRAY: "0", GADOR_VPN_NO_AUTO: "1", GADOR_UI_PORT: String(port),
    AGENT_KERNEL_SOCKET: path.join(dir, "ctl.sock"), GADOR_DATA_DIR: create("profile"),
    LD_LIBRARY_PATH: path.dirname(engine),
  };
}

async function exercise(client, mode, pid, report, signal) {
  for (let i = 0; i < 150 && !fs.existsSync(client.socketPath); i++) await delay(100, null, { signal });
  await client.connect();
  assert((await client.capabilities()).viewMountAvailable, "Wayland view mounting unavailable");
  const { spaceId } = await client.createSpace({ name: "video-test", authMode: "private" });
  const { pageId } = await client.openPage({ spaceId, url: report.url });
  async function mount(show) {
    const state = show ? await client.attachView(pageId, false) : await client.detachView(pageId);
    assert.equal(state.viewAttached, show);
  }
  if (["mounted", "detached", "remounted"].includes(mode)) await mount(true);
  if (mode === "detached" || mode === "remounted") {
    await delay(350, null, { signal });
    await mount(false);
    if (mode === "remounted") await mount(true);
  }
  await delay(700, null, { signal });
  report.initial = findGpu(pid);
  assert(report.initial, "No GPU process");
  if (mode === "switching") {
    for (let i = 1; i <= 4; i++) {
      let at = 0;
      while (at < seconds * i / 5) {
        await delay(160, null, { signal });
        const probe = await client.sendCdp(pageId, "Runtime.evaluate", {
          expression: "document.querySelector('video').currentTime", returnByValue: true,
        });
        at = Number(probe.result?.value) || 0;
      }
      assert(at < seconds, "Playback finished before switch");
      const attached = i % 2 === 1;
      await mount(attached);
      assert.equal(findGpu(pid), report.initial);
      report.switches.push({ at, attached });
    }
  }
}

async function stop(child) {
  if (!child?.pid) return;
  const closed = () => child.exitCode !== null || child.signalCode !== null;
  if (!closed()) {
    child.kill("SIGTERM");
    for (let i = 0; i < 50 && !closed(); i++) await delay(100);
  }
  // The launcher can also start a UI helper. Only signal our detached test group.
  for (const signal of ["SIGTERM", "SIGKILL"]) {
    try { process.kill(-child.pid, signal); }
    catch (err) { if (err.code === "ESRCH") break; throw err; }
    await delay(200);
  }
  assert(closed(), "Browser did not stop");
}

let interrupted = false;
async function run(root, clip, mode) {
  const dir = fs.mkdtempSync(path.join(root, "run-"));
  const route = "/" + randomUUID() + "/";
  const page = '<!doctype html><meta charset="utf-8"><style>body{margin:0}</style>' +
    '<video muted playsinline width=480></video><video muted playsinline width=480></video><script>' +
    '(' + measure.toString() + ')(' + JSON.stringify(mode) + ',' + seconds / frames + ')' +
    '.catch(error=>({error:String(error)})).then(result=>fetch("report",{method:"POST",body:JSON.stringify(result)}))</script>';
  const completed = Promise.withResolvers();
  const server = createServer((req, res) => {
    if (req.url === route) return res.writeHead(200, { "Content-Type": "text/html" }).end(page);
    if (req.url === route + "clip.mp4")
      return res.writeHead(200, { "Content-Type": "video/mp4", "Content-Length": clip.length }).end(clip);
    if (req.url !== route + "report" || req.method !== "POST") return res.writeHead(404).end();
    let body = "";
    req.on("data", chunk => {
      body += chunk;
      if (body.length > 65536) req.destroy();
    });
    req.on("end", () => {
      res.end("ok");
      try { completed.resolve(JSON.parse(body)); }
      catch (error) { completed.reject(error); }
    });
  });
  const report = { mode, fixture, switches: [], pass: false };
  const abort = new AbortController();
  const cancel = () => { interrupted = true; completed.reject(new Error("Interrupted")); };
  const log = path.join(dir, "engine.log");
  const fd = fs.openSync(log, "w", 0o600);
  let child, client, timeout;
  try {
    const env = await environment(dir);
    report.url = "http://127.0.0.1:" + await listen(server) + route;
    client = new AgentKernelClient({ socketPath: env.AGENT_KERNEL_SOCKET });
    child = spawn(engine, [
      "--agent-daemon", "--ozone-platform=wayland", "--agent-socket=" + env.AGENT_KERNEL_SOCKET,
      "--user-data-dir=" + env.GADOR_DATA_DIR, "--disable-component-update", "--disable-sync",
      "--no-first-run", "--no-default-browser-check", "--disable-background-networking",
      "--enable-logging=stderr", "--no-proxy-server",
      "--host-resolver-rules=EXCLUDE localhost, EXCLUDE 127.0.0.1, MAP * ~NOTFOUND",
    ], { env, detached: true, stdio: ["ignore", fd, fd] });
    process.on("SIGINT", cancel);
    process.on("SIGTERM", cancel);
    timeout = setTimeout(() => completed.reject(new Error("Playback timeout")), (seconds + 30) * 1000);
    child.once("error", completed.reject);
    child.once("exit", (code, signal) => completed.reject(new Error("Browser exited: " + (signal || code))));
    const [, result] = await Promise.all([
      exercise(client, mode, child.pid, report, abort.signal), completed.promise,
    ]);
    report.result = result;
    report.final = findGpu(child.pid);
    report.maxDropRate = ["mounted", "remounted", "switching"].includes(mode) ? .01 : .05;
  } catch (error) {
    report.error = error.message;
  } finally {
    clearTimeout(timeout);
    abort.abort();
    fs.closeSync(fd);
    server.close();
    server.closeAllConnections();
    await client?.close().catch(err => { report.error = err.message; });
    await stop(child);
    process.off("SIGINT", cancel);
    process.off("SIGTERM", cancel);
  }
  delete report.url;
  report.incidents = fs.readFileSync(log, "utf8").split("\n").filter(line =>
    /Restarting GPU|GPU process (exited|crashed)|context was lost|FATAL:|Received signal|MakeFromBackendTexture\(\) failed/.test(line));
  report.dumps = fs.readdirSync(dir, { recursive: true }).filter(p => p.endsWith(".dmp")).length;
  report.pass = Boolean(!report.error && report.initial && report.initial === report.final &&
    !report.incidents.length && !report.dumps && report.result &&
    passes(mode, report.result, report.maxDropRate));
  console.log(JSON.stringify(report));
  if (!report.pass) process.exitCode = 1;
}

// Keep the AF_UNIX socket path short regardless of the caller's TMPDIR.
const root = fs.mkdtempSync("/tmp/gador-video-");
try {
  const file = path.join(root, "sample.mp4");
  execFileSync("ffmpeg", [
    "-nostdin", "-hide_banner", "-loglevel", "error", "-f", "lavfi", "-i", source,
    "-frames:v", String(frames), "-c:v", "libx264", "-pix_fmt", "yuv420p", "-preset", "veryfast",
    "-threads", "3", "-movflags", "+faststart", file,
  ], { env: { PATH: process.env.PATH, HOME: root, TMPDIR: root } });
  const clip = fs.readFileSync(file);
  for (const mode of modes) {
    await run(root, clip, mode);
    if (interrupted) break;
  }
} finally {
  fs.rmSync(root, { recursive: true, force: true, maxRetries: 3 });
}
