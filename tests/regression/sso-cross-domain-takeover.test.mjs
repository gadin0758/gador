import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";

import { AgentKernelClient } from "../../clients/protocol/index.mjs";
import { startGadorUiServer } from "../../clients/ui/server.mjs";

const REPO_ROOT = path.resolve(
  path.dirname(fileURLToPath(import.meta.url)),
  "../.."
);
const DAEMON_BIN = path.join(REPO_ROOT, "build/agent_kernel_daemon");

async function startCppDaemon(socketPath, grantsFilePath) {
  const proc = spawn(DAEMON_BIN, [socketPath], {
    stdio: ["ignore", "pipe", "pipe"],
    env: {
      ...process.env,
      GADOR_AI_GRANTS_FILE: grantsFilePath,
    },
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

test("SSO Cross-Domain Global AllowedDomains Persistence & Red-Team Host Gate", async (t) => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "gador-sso-global-"));
  const socketPath = path.join(tmpDir, "ctl.sock");
  const grantsFile = path.join(tmpDir, "ai-page-grants.json");

  // Seed existing persistentDomains to verify unknown/sibling fields are preserved on save.
  fs.writeFileSync(
    grantsFile,
    JSON.stringify({ version: 1, persistentDomains: ["keep-me.example"] }, null, 2)
  );

  let daemon = await startCppDaemon(socketPath, grantsFile);
  let host = new AgentKernelClient({ socketPath });
  let agent = new AgentKernelClient({ socketPath });

  t.after(async () => {
    await agent.close().catch(() => {});
    await host.close().catch(() => {});
    await daemon.stop().catch(() => {});
    fs.rmSync(tmpDir, { recursive: true, force: true });
  });

  await Promise.all([host.connect(), agent.connect()]);
  const reg = await agent.registerAgent({ agentName: "SSO-Agent", leaseTtlMs: 25000 });

  // Red-team: anonymous connection without fromHost:true must ALSO be blocked from navigation.*
  await assert.rejects(
    () => host.call("navigation.getAllowedDomains", {}),
    (err) => err.code === "ERR_HOST_ONLY_METHOD",
    "Anonymous caller without fromHost:true must be blocked from navigation.getAllowedDomains"
  );
  await assert.rejects(
    () => host.call("navigation.addAllowedDomain", { domain: "evil.example" }),
    (err) => err.code === "ERR_HOST_ONLY_METHOD",
    "Anonymous caller without fromHost:true must be blocked from navigation.addAllowedDomain"
  );

  // Host idempotency check: first add returns added=true, duplicate returns added=false
  const firstAdd = await host.addAllowedDomain("okta.com", { fromHost: true });
  assert.equal(firstAdd.added, true);
  assert.equal(firstAdd.domain, "okta.com");
  const dupAdd = await host.addAllowedDomain("okta.com", { fromHost: true });
  assert.equal(dupAdd.added, false);
  assert.equal(dupAdd.domain, "okta.com");
  await host.removeAllowedDomain("okta.com", { fromHost: true });

  // Red-team: latched AI must NOT be able to read or mutate global allowedDomains, even with forged fromHost:true
  for (const [method, params] of [
    ["navigation.getAllowedDomains", { fromHost: true }],
    ["navigation.addAllowedDomain", { domain: "evil.example", fromHost: true }],
    ["navigation.removeAllowedDomain", { domain: "google.com", fromHost: true }],
    ["navigation.setAllowedDomains", { domains: ["evil.example"], fromHost: true }],
  ]) {
    await assert.rejects(
      () => agent.call(method, params),
      (err) => err.code === "ERR_HOST_ONLY_METHOD",
      `Latched AI must be blocked from ${method}`
    );
  }

  // Host creates a page and assigns to agent
  const sp = await host.createSpace({ name: "sso-work", authMode: "shared", fromHost: true });
  const pg1 = await host.openPage({
    spaceId: sp.spaceId,
    url: "https://app.example.com/login",
    fromHost: true,
  });
  await host.assignPage({
    fromHost: true,
    pageId: pg1.pageId,
    agentId: reg.agentId,
    autoClaim: true,
  });

  // Trigger cross-domain navigation to an IdP -> blocked
  await assert.rejects(
    () =>
      agent.sendCdp(pg1.pageId, "Page.navigate", {
        url: "https://accounts.google.com/o/oauth2/v2/auth",
      }),
    (err) => err.code === "ERR_CROSS_DOMAIN_REQUIRES_HOST_APPROVAL"
  );

  const pending = await host.listPendingNavigations(pg1.pageId);
  const idpReq = pending.requests.find((r) => r.targetDomain === "google.com");
  assert.ok(idpReq, "Pending navigation for google.com must exist");

  // Host approves with persistGlobal=true -> persists to grantsFile and preserves persistentDomains
  const resolved = await host.approveNavigation(idpReq.requestId, "allow_domain", true, true);
  assert.equal(resolved.resolved, true);
  assert.equal(resolved.decision, "allow_domain");

  const globalAfterApprove = await host.getAllowedDomains({ fromHost: true });
  assert.ok(globalAfterApprove.domains.includes("google.com"));

  // Verify on-disk JSON preserves sibling persistentDomains
  const persistedJson = JSON.parse(fs.readFileSync(grantsFile, "utf8"));
  assert.deepEqual(persistedJson.persistentDomains, ["keep-me.example"]);
  assert.ok(persistedJson.globalAllowedDomains.includes("google.com"));

  // Restart daemon and verify globalAllowedDomains survives restart and allows SSO on a brand-new page
  await agent.close();
  await host.close();
  await daemon.stop();

  daemon = await startCppDaemon(socketPath, grantsFile);
  host = new AgentKernelClient({ socketPath });
  agent = new AgentKernelClient({ socketPath });
  await Promise.all([host.connect(), agent.connect()]);

  const reg2 = await agent.registerAgent({ agentName: "SSO-Agent-2", leaseTtlMs: 25000 });
  const globalAfterRestart = await host.getAllowedDomains({ fromHost: true });
  assert.ok(globalAfterRestart.domains.includes("google.com"));

  const sp2 = await host.createSpace({ name: "sso-work-2", authMode: "shared", fromHost: true });
  const pg2 = await host.openPage({
    spaceId: sp2.spaceId,
    url: "https://another-app.org/",
    fromHost: true,
  });
  await host.assignPage({
    fromHost: true,
    pageId: pg2.pageId,
    agentId: reg2.agentId,
    autoClaim: true,
  });

  // Navigating to subdomain of google.com now succeeds without host approval
  const navOk = await agent.sendCdp(pg2.pageId, "Page.navigate", {
    url: "https://accounts.google.com/signin",
  });
  assert.ok(navOk.frameId);
});

test("Takeover Merge Approval Gate: strict host-only, USER_ACTIVE isolation & release cleanup", async (t) => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "gador-takeover-merge-"));
  const socketPath = path.join(tmpDir, "ctl.sock");
  const grantsFile = path.join(tmpDir, "ai-page-grants.json");
  const daemon = await startCppDaemon(socketPath, grantsFile);

  const host = new AgentKernelClient({ socketPath });
  const agent = new AgentKernelClient({ socketPath });

  t.after(async () => {
    await agent.close().catch(() => {});
    await host.close().catch(() => {});
    await daemon.stop().catch(() => {});
    fs.rmSync(tmpDir, { recursive: true, force: true });
  });

  await Promise.all([host.connect(), agent.connect()]);
  const reg = await agent.registerAgent({ agentName: "Takeover-Agent", leaseTtlMs: 25000 });

  const sp = await host.createSpace({ name: "login-flow", authMode: "shared", fromHost: true });
  const pg = await host.openPage({
    spaceId: sp.spaceId,
    url: "https://shop.example.com/checkout",
    fromHost: true,
  });
  await host.assignPage({
    fromHost: true,
    pageId: pg.pageId,
    agentId: reg.agentId,
    autoClaim: true,
  });

  // Trigger a pending cross-domain navigation
  await assert.rejects(
    () =>
      agent.sendCdp(pg.pageId, "Page.navigate", {
        url: "https://auth.weixin.qq.com/qrconnect",
      }),
    (err) => err.code === "ERR_CROSS_DOMAIN_REQUIRES_HOST_APPROVAL"
  );

  const pendingBefore = await host.listPendingNavigations(pg.pageId);
  assert.equal(pendingBefore.requests.length, 1);
  const reqId = pendingBefore.requests[0].requestId;

  // Red-team: latched AI calling takeover.request with approvePendingNavigation=true (even with forged fromHost:true)
  // MUST fail with ERR_HOST_ONLY_METHOD, NOT enter USER_ACTIVE, and NOT resolve the pending navigation.
  await assert.rejects(
    () =>
      agent.call("takeover.request", {
        spaceId: sp.spaceId,
        reason: "forged_login",
        approvePendingNavigation: true,
        requestId: reqId,
        fromHost: true,
      }),
    (err) => err.code === "ERR_HOST_ONLY_METHOD"
  );

  const spacesAfterForge = await host.listSpaces();
  const spaceAfterForge = spacesAfterForge.spaces.find((s) => s.spaceId === sp.spaceId);
  assert.equal(spaceAfterForge.controlState, "AGENT_RUNNING");
  const pendingAfterForge = await host.listPendingNavigations(pg.pageId);
  assert.equal(pendingAfterForge.requests.length, 1);

  // Cross-space scope check: explicit requestId belonging to another space MUST be rejected
  const otherSp = await host.createSpace({ name: "other-space", authMode: "shared", fromHost: true });
  await assert.rejects(
    () =>
      host.call("takeover.request", {
        spaceId: otherSp.spaceId,
        reason: "wrong_space_takeover",
        approvePendingNavigation: true,
        requestId: reqId,
        fromHost: true,
      }),
    (err) => err.code === "ERR_TARGET_OUT_OF_SCOPE"
  );
  const spacesAfterScopeErr = await host.listSpaces();
  assert.equal(
    spacesAfterScopeErr.spaces.find((s) => s.spaceId === otherSp.spaceId).controlState,
    "AGENT_RUNNING"
  );
  assert.equal((await host.listPendingNavigations(pg.pageId)).requests.length, 1);

  // Host calls takeover.request with approvePendingNavigation=true (omit pageId in headless daemon)
  const takeoverRes = await host.call("takeover.request", {
    spaceId: sp.spaceId,
    reason: "host_login_takeover",
    approvePendingNavigation: true,
    requestId: reqId,
    fromHost: true,
  });
  assert.equal(takeoverRes.controlState, "USER_ACTIVE");
  assert.equal(takeoverRes.approvedNavigationCount, 1);
  assert.deepEqual(takeoverRes.resolvedRequestIds, [reqId]);

  const pendingAfterTakeover = await host.listPendingNavigations(pg.pageId);
  assert.equal(pendingAfterTakeover.requests.length, 0);

  // While USER_ACTIVE, AI CDP calls remain strictly blocked by ERR_HUMAN_IN_CONTROL
  await assert.rejects(
    () => agent.sendCdp(pg.pageId, "Page.navigate", { url: "https://attacker.evil/" }),
    (err) => err.code === "ERR_HUMAN_IN_CONTROL"
  );

  // Release takeover -> returns to AGENT_RUNNING and lockedDomain is aligned to approved domain
  const relRes = await host.releaseTakeover(sp.spaceId);
  assert.equal(relRes.controlState, "AGENT_RUNNING");

  const navAfterRelease = await agent.sendCdp(pg.pageId, "Page.navigate", {
    url: "https://open.weixin.qq.com/callback",
  });
  assert.ok(navAfterRelease.frameId);
});

test("UI Bridge Global AllowedDomains API & Extension Origin Fence Gate", async (t) => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "gador-ui-sso-"));
  const socketPath = path.join(tmpDir, "ctl.sock");
  const grantsFile = path.join(tmpDir, "ai-page-grants.json");

  let daemon = await startCppDaemon(socketPath, grantsFile);
  let ui = await startGadorUiServer({ socketPath, port: 0 });

  t.after(async () => {
    await ui.close().catch(() => {});
    await daemon.stop().catch(() => {});
    fs.rmSync(tmpDir, { recursive: true, force: true });
  });

  // 1. /api/state exposes globalAllowedDomains
  const initialState = await (await fetch(`${ui.url}/api/state`)).json();
  assert.equal(initialState.connected, true);
  assert.deepEqual(initialState.globalAllowedDomains, []);

  // 2. Extension origin is strictly blocked (403 ERR_FORBIDDEN_EXTENSION_ORIGIN)
  const extOrigin = "chrome-extension://abcdefghijklmnopabcdefghijklmnop";
  for (const [method, params] of [
    ["navigation.getAllowedDomains", {}],
    ["navigation.addAllowedDomain", { domain: "evil.example" }],
    ["navigation.removeAllowedDomain", { domain: "google.com" }],
    ["navigation.setAllowedDomains", { domains: ["evil.example"] }],
    [
      "takeover.request",
      { spaceId: "sp_1", reason: "ext_try", approvePendingNavigation: true },
    ],
  ]) {
    const res = await fetch(`${ui.url}/api/rpc`, {
      method: "POST",
      headers: { "Content-Type": "application/json", Origin: extOrigin },
      body: JSON.stringify({ method, params }),
    });
    assert.equal(res.status, 403, `Extension must get 403 for ${method}`);
    const body = await res.json();
    assert.equal(body.code, "ERR_FORBIDDEN_EXTENSION_ORIGIN");
  }

  // 3. Host adds & removes global domains via /api/rpc, and persistence survives daemon restart
  const addRes = await (
    await fetch(`${ui.url}/api/rpc`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        method: "navigation.addAllowedDomain",
        params: { domain: "challenges.cloudflare.com" },
      }),
    })
  ).json();
  assert.equal(addRes.ok, true);
  assert.ok(addRes.result.domains.includes("cloudflare.com"));

  const stateAfterAdd = await (await fetch(`${ui.url}/api/state`)).json();
  assert.ok(stateAfterAdd.globalAllowedDomains.includes("cloudflare.com"));

  // Restart daemon & UI bridge to prove persistence end-to-end
  await ui.close();
  await daemon.stop();

  daemon = await startCppDaemon(socketPath, grantsFile);
  ui = await startGadorUiServer({ socketPath, port: 0 });

  const stateAfterRestart = await (await fetch(`${ui.url}/api/state`)).json();
  assert.ok(stateAfterRestart.globalAllowedDomains.includes("cloudflare.com"));
});
