import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";

import { GadorMcpServer } from "../../clients/mcp-server/server.mjs";
import {
  getMediaWatchState,
  MEDIA_WATCH_PRESETS,
} from "../../clients/protocol/media-watch-store.mjs";
import {
  installModule,
  requestModuleInstallChallenge,
  setModuleEnabled,
} from "../../modules/registry.mjs";
import { verifyModulePackage } from "../../modules/verifier.mjs";

const REPO_ROOT = path.resolve(
  path.dirname(fileURLToPath(import.meta.url)),
  "../.."
);
const DAEMON_BIN = path.join(REPO_ROOT, "build/agent_kernel_daemon");
const MODULE_DIR = path.join(REPO_ROOT, "modules/media-watch");

test("Dual-Mode Media-Watch Module Gate: Ed25519 signature, module gating, stable/economy switch, inspect/digest/control", async () => {
  assert.ok(fs.existsSync(DAEMON_BIN), `Missing C++ daemon: ${DAEMON_BIN}`);

  // 1. Verify Ed25519 signature integrity of modules/media-watch
  const sig = verifyModulePackage(MODULE_DIR, { expectedModuleId: "media-watch" });
  assert.equal(sig.valid, true, `media-watch signature invalid: ${(sig.errors || []).join("; ")}`);

  // 2. Isolate config & module registry in temp dir
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "gador-media-watch-test-"));
  const socketPath = path.join(tmpDir, "ctl.sock");
  const prevEnv = {
    GADOR_MEDIA_WATCH_FILE: process.env.GADOR_MEDIA_WATCH_FILE,
    GADOR_MODULES_FILE: process.env.GADOR_MODULES_FILE,
    GADOR_MODULES_DIR: process.env.GADOR_MODULES_DIR,
    GADOR_MODULE_AUTH_FILE: process.env.GADOR_MODULE_AUTH_FILE,
    GADOR_MODULE_AUDIT_LOG: process.env.GADOR_MODULE_AUDIT_LOG,
  };
  process.env.GADOR_MEDIA_WATCH_FILE = path.join(tmpDir, "media-watch.json");
  process.env.GADOR_MODULES_FILE = path.join(tmpDir, "modules.json");
  process.env.GADOR_MODULES_DIR = path.join(tmpDir, "installed-modules");
  process.env.GADOR_MODULE_AUTH_FILE = path.join(tmpDir, "module-auth.json");
  process.env.GADOR_MODULE_AUDIT_LOG = path.join(tmpDir, "module-audit.log");

  const daemon = spawn(DAEMON_BIN, [socketPath], { stdio: ["ignore", "pipe", "pipe"] });
  let mcp = null;
  try {
    for (let i = 0; i < 60; i++) {
      if (fs.existsSync(socketPath)) break;
      await new Promise((r) => setTimeout(r, 50));
    }
    assert.ok(fs.existsSync(socketPath), "C++ daemon socket did not appear");

    mcp = new GadorMcpServer({ socketPath });
    await mcp.connectKernel();

    // 3. Before installing media-watch, mutating / watching calls must be blocked
    const beforeGet = await mcp.handleRpcMessage({
      jsonrpc: "2.0",
      id: 1,
      method: "tools/call",
      params: { name: "media_watch_get", arguments: {} },
    });
    assert.equal(beforeGet.result.isError, false);
    const beforeData = JSON.parse(beforeGet.result.content[0].text);
    assert.equal(beforeData.moduleInstalled, false);
    assert.equal(beforeData.mediaWatch.mode, "stable");

    const blockedSet = await mcp.handleRpcMessage({
      jsonrpc: "2.0",
      id: 2,
      method: "tools/call",
      params: { name: "media_watch_set", arguments: { mode: "economy" } },
    });
    assert.equal(blockedSet.result.isError, true);

    // 4. Install media-watch via verified challenge flow
    const ch = requestModuleInstallChallenge("media-watch");
    const inst = await installModule("media-watch", {
      challengeId: ch.challengeId,
      confirmCode: ch.confirmCode,
    });
    assert.equal(inst.module.installed, true);
    assert.equal(inst.module.enabled, true);

    // 5. Switch to economy preset -> verify token-saving parameters
    const econRes = await mcp.handleRpcMessage({
      jsonrpc: "2.0",
      id: 3,
      method: "tools/call",
      params: { name: "media_watch_set", arguments: { mode: "economy" } },
    });
    assert.equal(econRes.result.isError, false);
    const econData = JSON.parse(econRes.result.content[0].text);
    assert.equal(econData.mediaWatch.mode, "economy");
    assert.equal(econData.mediaWatch.grid, MEDIA_WATCH_PRESETS.economy.grid);
    assert.equal(econData.mediaWatch.diffThreshold, MEDIA_WATCH_PRESETS.economy.diffThreshold);
    assert.equal(getMediaWatchState().mediaWatch.mode, "economy");

    // 6. Switch back to stable preset -> verify clarity parameters
    const stableRes = await mcp.handleRpcMessage({
      jsonrpc: "2.0",
      id: 4,
      method: "tools/call",
      params: { name: "media_watch_set", arguments: { mode: "stable" } },
    });
    assert.equal(stableRes.result.isError, false);
    const stableData = JSON.parse(stableRes.result.content[0].text);
    assert.equal(stableData.mediaWatch.mode, "stable");
    assert.equal(stableData.mediaWatch.grid, "2x2");

    // 7. Create shared space/page and test inspect + digest (stable & economy) + control
    const spRes = await mcp.handleRpcMessage({
      jsonrpc: "2.0",
      id: 5,
      method: "tools/call",
      params: { name: "space_create", arguments: { name: "media-test", authMode: "shared" } },
    });
    const sp = JSON.parse(spRes.result.content[0].text);
    const pgRes = await mcp.handleRpcMessage({
      jsonrpc: "2.0",
      id: 6,
      method: "tools/call",
      params: { name: "page_open", arguments: { spaceId: sp.spaceId, url: "https://www.bilibili.com/video/BV1xx" } },
    });
    const pg = JSON.parse(pgRes.result.content[0].text);

    const inspRes = await mcp.handleRpcMessage({
      jsonrpc: "2.0",
      id: 7,
      method: "tools/call",
      params: { name: "media_inspect", arguments: { pageId: pg.pageId } },
    });
    assert.equal(inspRes.result.isError, false);

    const digStable = await mcp.handleRpcMessage({
      jsonrpc: "2.0",
      id: 8,
      method: "tools/call",
      params: { name: "media_watch_digest", arguments: { pageId: pg.pageId, mode: "stable", durationSec: 0 } },
    });
    assert.equal(digStable.result.isError, false);
    const digStableJson = JSON.parse(digStable.result.content[0].text);
    assert.equal(digStableJson.mode, "stable");
    assert.equal(digStableJson.captureStrategy, "viz_clip");

    const digEcon = await mcp.handleRpcMessage({
      jsonrpc: "2.0",
      id: 9,
      method: "tools/call",
      params: { name: "media_watch_digest", arguments: { pageId: pg.pageId, mode: "economy", durationSec: 0 } },
    });
    assert.equal(digEcon.result.isError, false);
    const digEconJson = JSON.parse(digEcon.result.content[0].text);
    assert.equal(digEconJson.mode, "economy");

    const ctrlRes = await mcp.handleRpcMessage({
      jsonrpc: "2.0",
      id: 10,
      method: "tools/call",
      params: { name: "media_control", arguments: { pageId: pg.pageId, action: "pause" } },
    });
    assert.equal(ctrlRes.result.isError, false);

    // 8. Resource & Prompt discovery
    const resRead = await mcp.handleRpcMessage({
      jsonrpc: "2.0",
      id: 11,
      method: "resources/read",
      params: { uri: "gador://media-watch" },
    });
    assert.equal(JSON.parse(resRead.result.contents[0].text).mediaWatch.mode, "stable");

    // 9. Disabling module immediately blocks tool calls again
    setModuleEnabled("media-watch", false);
    const disabledCall = await mcp.handleRpcMessage({
      jsonrpc: "2.0",
      id: 12,
      method: "tools/call",
      params: { name: "media_inspect", arguments: { pageId: pg.pageId } },
    });
    assert.equal(disabledCall.result.isError, true);
  } finally {
    if (mcp) await mcp.close().catch(() => {});
    daemon.kill("SIGTERM");
    await new Promise((r) => daemon.once("exit", r));
    for (const [k, v] of Object.entries(prevEnv)) {
      if (v === undefined) delete process.env[k];
      else process.env[k] = v;
    }
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});
