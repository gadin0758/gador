import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { channel } from "node:diagnostics_channel";
import fs from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";

import { startGadorUiServer } from "../../clients/ui/server.mjs";
import { MockAgentKernelServer } from "./mock-kernel-server.mjs";

const REPO_ROOT = path.resolve(
  path.dirname(fileURLToPath(import.meta.url)),
  "../.."
);
const DAEMON_BIN = path.join(REPO_ROOT, "build/agent_kernel_daemon");

test("UI bridge returns 413 for a streaming body and accepts the next HTTP request", async (t) => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "gador-ui-body-"));
  const socketPath = path.join(tmpDir, "ctl.sock");
  const kernel = new MockAgentKernelServer({ socketPath });
  const agent = new http.Agent({ keepAlive: true, maxSockets: 1 });
  let ui;
  t.after(async () => {
    agent.destroy();
    await ui?.close();
    await kernel.stop();
    fs.rmSync(tmpDir, { recursive: true, force: true });
  });
  await kernel.start();
  ui = await startGadorUiServer({ socketPath, port: 0 });

  // On loopback the 413 can reach the client even if the server has
  // already aborted its IncomingMessage. Check both ends of the exchange.
  const requests = [];
  const started = channel("http.server.request.start");
  function observe({ request, socket }) {
    if (socket.localPort === ui.port && request.url === "/api/rpc") {
      requests.push(request);
    }
  }
  started.subscribe(observe);
  t.after(() => started.unsubscribe(observe));

  function post(oversized) {
    return new Promise((resolve, reject) => {
      const req = http.request(`${ui.url}/api/rpc`, {
        agent,
        method: "POST",
        headers: { "Content-Type": "application/json" },
        signal: AbortSignal.timeout(5000),
      });
      req.on("error", reject);
      req.on("response", async (res) => {
        try {
          if (!req.writableEnded) req.end();
          const chunks = [];
          for await (const chunk of res) chunks.push(chunk);
          assert.ok(res.complete, "HTTP response must be complete");
          const body = JSON.parse(Buffer.concat(chunks).toString("utf8"));
          resolve([res.statusCode, body.code]);
        } catch (err) {
          reject(err);
        }
      });
      if (oversized) {
        // Leave the chunked request open briefly after crossing the 1 MiB
        // limit so the server must handle an unfinished stream.
        req.write(Buffer.alloc(1024 * 1024, " "));
        req.write("{");
        const finish = setTimeout(() => req.end(), 100);
        req.once("response", () => clearTimeout(finish));
        req.once("close", () => clearTimeout(finish));
      } else {
        req.end("{");
      }
    });
  }

  assert.deepEqual(await post(true), [413, "ERR_PAYLOAD_TOO_LARGE"]);
  assert.deepEqual(await post(false), [400, "ERR_INVALID_PARAMS"]);
  assert.equal(requests.length, 2);
  for (const req of requests) {
    assert.equal(req.aborted, false, "the server must not abort the incoming body");
    assert.equal(req.complete, true, "the server must receive the full HTTP message");
  }
});

async function startCppDaemon(socketPath) {
  const proc = spawn(DAEMON_BIN, [socketPath], {
    stdio: ["ignore", "pipe", "pipe"],
  });
  await new Promise((resolve, reject) => {
    let stdout = "";
    let stderr = "";
    const timer = setTimeout(
      () => reject(new Error(`C++ daemon timeout: ${stderr}`)),
      5000
    );
    proc.stdout.on("data", (d) => {
      stdout += d.toString("utf8");
      if (stdout.includes("READY ")) {
        clearTimeout(timer);
        resolve();
      }
    });
    proc.stderr.on("data", (d) => {
      stderr += d.toString("utf8");
    });
    proc.once("exit", (code) => {
      clearTimeout(timer);
      reject(new Error(`C++ daemon exited early (${code}): ${stderr}`));
    });
  });
  return {
    async stop() {
      if (proc.exitCode === null) {
        proc.kill("SIGTERM");
        await new Promise((r) => proc.once("exit", r));
      }
    },
  };
}

test("Decoupled Frontend UI Console Shell Gate (Loopback CSRF Guard, /api/state, /api/rpc, Static Shell)", async (t) => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "gador-ui-gate-"));
  const socketPath = path.join(tmpDir, "ctl.sock");
  const daemon = await startCppDaemon(socketPath);
  const ui = await startGadorUiServer({ socketPath, port: 0 });

  t.after(async () => {
    await ui.close();
    await daemon.stop();
    fs.rmSync(tmpDir, { recursive: true, force: true });
  });

  // 1. Serves decoupled HTML/CSS/JS shell & dedicated Gador Modules section separated from Browser Extensions
  const htmlRes = await fetch(`${ui.url}/`);
  assert.equal(htmlRes.status, 200);
  const html = await htmlRes.text();
  assert.ok(html.includes("Gador"));
  assert.ok(html.includes('id="settings-gador-modules-hub"'), "index.html must expose dedicated Gador Modules hub");
  assert.ok(html.includes("chrome://settings/#gador-modules"), "index.html must link to chrome://settings/#gador-modules");
  const nativeGridMatch = html.match(/<div class="native-tools-grid">[\s\S]*?<\/div>/);
  assert.ok(nativeGridMatch, "native-tools-grid must exist");
  assert.ok(
    !nativeGridMatch[0].includes("chrome://settings/#gador-modules"),
    "Gador Modules must NOT be mixed inside native-tools-grid alongside Browser Extensions"
  );

  const bridgeRes = await fetch(`${ui.url}/gador-settings-bridge.js`);
  assert.equal(bridgeRes.status, 200);
  const bridgeJs = await bridgeRes.text();
  assert.ok(bridgeJs.includes('"gador-modules": "Gador 模块"'), "bridge must register dedicated Gador 模块 menu item");
  assert.ok(bridgeJs.includes('extensionsLink: "浏览器扩展"'), "bridge must keep Browser Extensions clearly labeled");
  assert.ok(bridgeJs.includes("function renderModulesView("), "bridge must include dedicated renderModulesView");
  assert.ok(bridgeJs.includes("/api/media-watch"), "bridge must integrate media-watch controls");

  // 2. Blocks external cross-origin requests (loopback CSRF guard)
  const evilRes = await fetch(`${ui.url}/api/state`, {
    headers: { Origin: "https://evil.example" },
  });
  assert.equal(evilRes.status, 403);

  // 3. Reads live kernel state & invokes RPCs cleanly
  const stateRes = await (await fetch(`${ui.url}/api/state`)).json();
  assert.equal(stateRes.connected, true);
  assert.equal(stateRes.capabilities.runtimeMode, "daemon");

  const createRes = await (
    await fetch(`${ui.url}/api/rpc`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        method: "space.create",
        params: { name: "ui-space", authMode: "private" },
      }),
    })
  ).json();
  assert.equal(createRes.ok, true);
  assert.equal(createRes.result.authMode, "private");

  await fetch(`${ui.url}/api/rpc`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({
      method: "space.close",
      params: { spaceId: createRes.result.spaceId },
    }),
  });
});
