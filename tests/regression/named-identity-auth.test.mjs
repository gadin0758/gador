import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import fs from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import readline from "node:readline";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { AgentKernelClient } from "../../clients/protocol/client.mjs";

const REPO_ROOT = path.resolve(
  path.dirname(fileURLToPath(import.meta.url)),
  "../.."
);
const DAEMON_BIN = path.join(REPO_ROOT, "build/agent_kernel_daemon");
const MCP_ENTRY = path.join(REPO_ROOT, "clients/mcp-server/index.mjs");

async function startCppDaemon(socketPath, extraArgs = []) {
  const proc = spawn(DAEMON_BIN, [socketPath, ...extraArgs], {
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

function createMcpStdioHarness(socketPath, extraEnv = {}) {
  const proc = spawn(process.execPath, [MCP_ENTRY], {
    env: { ...process.env, AGENT_KERNEL_SOCKET: socketPath, ...extraEnv },
    stdio: ["pipe", "pipe", "pipe"],
  });

  let stderr = "";
  proc.stderr.on("data", (d) => {
    stderr += d.toString("utf8");
  });

  const pending = new Map();
  let nextId = 1;
  const rl = readline.createInterface({ input: proc.stdout });
  rl.on("line", (line) => {
    const trimmed = line.trim();
    if (!trimmed) return;
    const msg = JSON.parse(trimmed);
    const entry = pending.get(msg.id);
    if (!entry) return;
    pending.delete(msg.id);
    clearTimeout(entry.timer);
    if (msg.error) {
      entry.reject(new Error(`MCP error ${msg.error.code}: ${msg.error.message}`));
    } else {
      entry.resolve(msg.result);
    }
  });

  return {
    request(method, params = {}) {
      const id = nextId++;
      return new Promise((resolve, reject) => {
        const timer = setTimeout(
          () =>
            reject(
              new Error(`MCP request ${method} timed out. stderr=${stderr}`)
            ),
          5000
        );
        pending.set(id, { resolve, reject, timer });
        proc.stdin.write(
          JSON.stringify({ jsonrpc: "2.0", id, method, params }) + "\n"
        );
      });
    },
    async callTool(name, args = {}) {
      const res = await this.request("tools/call", { name, arguments: args });
      const text = res.content?.[0]?.text || "{}";
      return { raw: res, parsed: JSON.parse(text), text };
    },
    async close() {
      rl.close();
      proc.stdin.end();
      if (proc.exitCode === null) {
        await new Promise((r) => proc.once("exit", r));
      }
    },
  };
}

function sleep(ms) {
  return new Promise((r) => setTimeout(r, ms));
}

async function startDualOriginCookieServer() {
  const handler = (req, res) => {
    const url = new URL(req.url || "/", `http://${req.headers.host}`);
    if (url.pathname === "/login") {
      res.writeHead(200, { "Content-Type": "text/html; charset=utf-8" });
      res.end("<h1>Login Page</h1>");
      return;
    }
    if (url.pathname === "/dashboard") {
      res.writeHead(200, { "Content-Type": "text/html; charset=utf-8" });
      res.end("<h1>Dashboard</h1>");
      return;
    }
    res.writeHead(200, { "Content-Type": "text/html; charset=utf-8" });
    res.end("<h1>OK</h1>");
  };

  const serverA = http.createServer(handler);
  const serverB = http.createServer(handler);
  await new Promise((r) => serverA.listen(0, "127.0.0.1", r));
  await new Promise((r) => serverB.listen(0, "127.0.0.1", r));
  const portA = serverA.address().port;
  const portB = serverB.address().port;
  return {
    originA: `http://127.0.0.1:${portA}`,
    originB: `http://localhost:${portB}`,
    async close() {
      await Promise.all([
        new Promise((r) => serverA.close(r)),
        new Promise((r) => serverB.close(r)),
      ]);
    },
  };
}

test("Suite 1: C++20 Daemon UDS Contract — Named Identity, Scoped Projection, AuthStatus & RequestLogin", async (t) => {
  assert.ok(
    fs.existsSync(DAEMON_BIN),
    `Missing compiled C++ daemon at ${DAEMON_BIN}; run 'npm run test:cpp' first`
  );

  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "gador-id-auth-"));
  const sockGui = path.join(tmpDir, "gui.sock");
  const sockHeadless = path.join(tmpDir, "headless.sock");
  const daemonGui = await startCppDaemon(sockGui, ["--view-mount-available"]);
  const daemonHeadless = await startCppDaemon(sockHeadless, [
    "--no-view-mount",
  ]);
  const client = new AgentKernelClient({ socketPath: sockGui });
  const headlessClient = new AgentKernelClient({ socketPath: sockHeadless });
  const events = [];
  client.on("event", (evt) => events.push(evt));

  t.after(async () => {
    await client.close();
    await headlessClient.close();
    await daemonGui.stop();
    await daemonHeadless.stop();
    fs.rmSync(tmpDir, { recursive: true, force: true });
  });

  await client.connect();
  await headlessClient.connect();

  const SECRET_WORK = "SECRET_WORK_COOKIE_VALUE_9991";
  const SECRET_MAIN = "SECRET_MAIN_COOKIE_VALUE_8882";
  const SECRET_ANON = "SECRET_ANON_COOKIE_VALUE_7773";
  const futureEpochSec = Math.floor(Date.now() / 1000) + 3600;

  await t.test("1. Capabilities advertise backward-compatible authModes + supportedAuthModes + new features", async () => {
    const caps = await client.capabilities();
    assert.deepEqual(caps.authModes, ["shared", "private"]);
    assert.deepEqual(caps.supportedAuthModes, [
      "shared",
      "private",
      "scoped",
      "identity",
    ]);
    for (const feat of [
      "named-identity-profile",
      "scoped-cookie-projection",
      "cookie-auth-status",
      "request-login-handoff",
    ]) {
      assert.ok(
        Array.isArray(caps.features) && caps.features.includes(feat),
        `Expected capability feature ${feat}`
      );
    }
  });

  await t.test("2. Named identities isolate same-site accounts, persist across close/reopen, and reject invalid names", async () => {
    for (const bad of ["../escape", "default", "a/b", ""]) {
      await assert.rejects(
        () => client.createSpace({ authMode: "identity", identity: bad }),
        (err) => err.code === "ERR_INVALID_PARAMS"
      );
    }

    // Omitting authMode when identity is specified auto-resolves to "identity".
    const work = await client.createSpace({
      name: "Work Space",
      identity: "work",
    });
    const personal = await client.createSpace({
      name: "Personal Space",
      authMode: "identity",
      identity: "personal",
    });
    assert.equal(work.authMode, "identity");
    assert.equal(work.identity, "work");
    assert.equal(personal.authMode, "identity");
    assert.equal(personal.identity, "personal");

    const workPage = await client.openPage({
      spaceId: work.spaceId,
      url: "https://github.com",
    });
    await client.sendCdp(workPage.pageId, "Network.setCookie", {
      name: "user_session",
      value: SECRET_WORK,
      domain: ".github.com",
      httpOnly: true,
      secure: true,
      expires: futureEpochSec,
    });

    const ghRule = [
      {
        domain: "github.com",
        cookieNames: ["user_session"],
        requireHttpOnly: true,
        requireSecure: true,
      },
    ];
    const workAuth = await client.spaceAuthStatus(
      work.spaceId,
      ["github.com"],
      ghRule
    );
    const personalAuth = await client.spaceAuthStatus(
      personal.spaceId,
      ["github.com"],
      ghRule
    );
    assert.equal(workAuth.domains[0].status, "logged_in");
    assert.equal(workAuth.domains[0].source, "site_rule");
    assert.ok(typeof workAuth.domains[0].expiresAt === "number");
    assert.equal(personalAuth.domains[0].status, "logged_out");
    assert.equal(personalAuth.domains[0].source, "site_rule");

    // Persistence across close + reopen.
    await client.closeSpace(work.spaceId);
    const workReopened = await client.createSpace({
      name: "Work Reopened",
      identity: "work",
    });
    const workReopenedAuth = await client.spaceAuthStatus(
      workReopened.spaceId,
      ["github.com"],
      ghRule
    );
    assert.equal(workReopenedAuth.domains[0].status, "logged_in");
    assert.ok(!JSON.stringify(workReopenedAuth).includes(SECRET_WORK));

    // Concurrent second space sharing the same identity increments ref-count cleanly.
    const workReopened2 = await client.createSpace({
      name: "Work Concurrent",
      identity: "work",
    });
    await client.closeSpace(workReopened.spaceId);
    const workConcurrentAuth = await client.spaceAuthStatus(
      workReopened2.spaceId,
      ["github.com"],
      ghRule
    );
    assert.equal(workConcurrentAuth.domains[0].status, "logged_in");

    await client.closeSpace(workReopened2.spaceId);
    await client.closeSpace(personal.spaceId);
  });

  await t.test("3. Scoped one-way projection rejects writeBack:true, rejects invalid domains, avoids subdomain over-projection, and logout never pollutes shared profile", async () => {
    await assert.rejects(
      () =>
        client.createSpace({
          authMode: "scoped",
          inheritDomains: ["app.example.com"],
          writeBack: true,
        }),
      (err) => err.code === "ERR_INVALID_PARAMS"
    );
    await assert.rejects(
      () => client.createSpace({ authMode: "scoped", inheritDomains: [] }),
      (err) => err.code === "ERR_INVALID_PARAMS"
    );
    await assert.rejects(
      () =>
        client.createSpace({
          authMode: "scoped",
          inheritDomains: ["app.example.com", "*.evil.com"],
        }),
      (err) => err.code === "ERR_INVALID_PARAMS"
    );

    const shared = await client.createSpace({
      name: "Shared Main",
      authMode: "shared",
    });
    const sharedPage = await client.openPage({
      spaceId: shared.spaceId,
      url: "https://app.example.com",
    });
    await client.sendCdp(sharedPage.pageId, "Network.setCookie", {
      name: "app_session_id",
      value: SECRET_MAIN,
      domain: "app.example.com",
      httpOnly: true,
      secure: true,
      expires: futureEpochSec,
    });
    await client.sendCdp(sharedPage.pageId, "Network.setCookie", {
      name: "other_auth_token",
      value: SECRET_MAIN,
      domain: "other.example.com",
      httpOnly: true,
      secure: true,
      expires: futureEpochSec,
    });
    // Subdomain-scoped cookie must NOT be over-projected when inheriting parent domain only.
    await client.sendCdp(sharedPage.pageId, "Network.setCookie", {
      name: "admin_session_token",
      value: SECRET_MAIN,
      domain: "admin.app.example.com",
      httpOnly: true,
      secure: true,
      expires: futureEpochSec,
    });

    const scoped = await client.createSpace({
      name: "Scoped App Only",
      authMode: "scoped",
      inheritDomains: ["app.example.com"],
    });
    assert.equal(scoped.authMode, "scoped");
    assert.deepEqual(scoped.inheritDomains, ["app.example.com"]);
    assert.equal(scoped.writeBack, false);

    const scopedBefore = await client.spaceAuthStatus(
      scoped.spaceId,
      ["app.example.com", "other.example.com", "admin.app.example.com"],
      [
        {
          domain: "admin.app.example.com",
          cookieNames: ["admin_session_token"],
          requireHttpOnly: true,
          requireSecure: true,
        },
      ]
    );
    assert.equal(scopedBefore.domains[0].status, "logged_in");
    assert.equal(scopedBefore.domains[0].source, "heuristic");
    assert.equal(scopedBefore.domains[1].status, "logged_out");
    assert.equal(scopedBefore.domains[2].status, "logged_out");

    // Simulate logout inside scoped space: clear cookies there.
    const scopedPage = await client.openPage({
      spaceId: scoped.spaceId,
      url: "https://app.example.com",
    });
    await client.sendCdp(scopedPage.pageId, "Network.clearBrowserCookies", {});

    const scopedAfter = await client.spaceAuthStatus(scoped.spaceId, [
      "app.example.com",
    ]);
    const sharedAfter = await client.spaceAuthStatus(shared.spaceId, [
      "app.example.com",
      "other.example.com",
    ]);
    assert.equal(scopedAfter.domains[0].status, "logged_out");
    assert.equal(sharedAfter.domains[0].status, "logged_in");
    assert.equal(sharedAfter.domains[1].status, "logged_in");

    await client.closeSpace(scoped.spaceId);
    await client.closeSpace(shared.spaceId);
  });

  await t.test("4. authStatus three states (logged_in / logged_out with anon cookies / unknown) + space.list authSummary + zero cookie plaintext", async () => {
    const sp = await client.createSpace({
      name: "Auth Inspect",
      authMode: "identity",
      identity: "inspect_user",
    });
    const page = await client.openPage({
      spaceId: sp.spaceId,
      url: "https://logged-in.test",
    });

    // logged_in (heuristic)
    await client.sendCdp(page.pageId, "Network.setCookie", {
      name: "sid_cookie",
      value: SECRET_WORK,
      domain: "logged-in.test",
      httpOnly: true,
      secure: true,
      expires: futureEpochSec,
    });
    // logged_out (only anonymous cookies)
    for (const anonName of ["_ga", "lang", "cf_clearance"]) {
      await client.sendCdp(page.pageId, "Network.setCookie", {
        name: anonName,
        value: SECRET_ANON,
        domain: "anon-only.test",
        httpOnly: false,
        secure: true,
      });
    }
    // unknown (non-anonymous, non-auth cookie, no site rule)
    await client.sendCdp(page.pageId, "Network.setCookie", {
      name: "pref_layout_v2",
      value: SECRET_MAIN,
      domain: "mystery.test",
      httpOnly: false,
      secure: true,
    });

    const domains = ["logged-in.test", "anon-only.test", "mystery.test"];
    const statusRes = await client.spaceAuthStatus(sp.spaceId, domains);
    assert.equal(statusRes.domains.length, 3);
    assert.equal(statusRes.domains[0].status, "logged_in");
    assert.equal(statusRes.domains[0].source, "heuristic");
    assert.ok(typeof statusRes.domains[0].expiresAt === "number");
    assert.equal(statusRes.domains[1].status, "logged_out");
    assert.equal(statusRes.domains[1].source, "heuristic");
    assert.equal(statusRes.domains[2].status, "unknown");
    assert.equal(statusRes.domains[2].source, "heuristic");

    const listed = await client.listSpaces({ domains });
    const entry = listed.spaces.find((s) => s.spaceId === sp.spaceId);
    assert.ok(entry && entry.authSummary);
    assert.deepEqual(entry.authSummary, {
      "logged-in.test": "logged_in",
      "anon-only.test": "logged_out",
      "mystery.test": "unknown",
    });

    // Zero cookie plaintext anywhere in serialized responses.
    const serialized = JSON.stringify({ statusRes, listed });
    for (const secret of [SECRET_WORK, SECRET_MAIN, SECRET_ANON]) {
      assert.ok(
        !serialized.includes(secret),
        `Cookie plaintext leaked into response: ${secret}`
      );
    }

    await client.closeSpace(sp.spaceId);
  });

  await t.test("5. requestLogin fails honestly in headless mode, and supports both auto-complete and manual handback with viewMountAvailable", async () => {
    // 5a: Headless daemon refuses honestly without hanging or mutating state.
    const hSpace = await headlessClient.createSpace({
      name: "Headless Space",
      authMode: "identity",
      identity: "headless_acct",
    });
    await assert.rejects(
      () =>
        headlessClient.requestLogin(
          hSpace.spaceId,
          "github.com",
          "https://github.com/login"
        ),
      (err) => err.code === "ERR_VIEW_MOUNT_UNAVAILABLE"
    );
    const hListed = await headlessClient.listSpaces();
    const hEntry = hListed.spaces.find((s) => s.spaceId === hSpace.spaceId);
    assert.equal(hEntry.controlState, "AGENT_RUNNING");
    await headlessClient.closeSpace(hSpace.spaceId);

    // 5b: GUI-capable daemon auto-completion path (cookie + navigate away + stableMs).
    const sp = await client.createSpace({
      name: "Login Handoff",
      authMode: "identity",
      identity: "handoff_acct",
    });
    const loginRes = await client.requestLogin(
      sp.spaceId,
      "example-auth.test",
      "https://example-auth.test/login",
      { stableMs: 80 }
    );
    assert.equal(loginRes.ok, true);
    assert.equal(loginRes.controlState, "USER_ACTIVE");
    assert.equal(loginRes.viewMounted, true);

    // Agent mutations must be frozen during USER_ACTIVE.
    await assert.rejects(
      () => client.sendCdp(loginRes.pageId, "Runtime.evaluate", { expression: "1+1" }),
      (err) => err.code === "ERR_HUMAN_IN_CONTROL"
    );

    // Simulate human completing login (setting auth cookie + navigating away from /login).
    await client.call("cdp.send", {
      pageId: loginRes.pageId,
      fromHost: true,
      cdpMethod: "Network.setCookie",
      cdpParams: {
        name: "auth_session",
        value: SECRET_WORK,
        domain: "example-auth.test",
        httpOnly: true,
        secure: true,
        expires: futureEpochSec,
      },
    });
    await client.call("cdp.send", {
      pageId: loginRes.pageId,
      fromHost: true,
      cdpMethod: "Page.navigate",
      cdpParams: { url: "https://example-auth.test/dashboard" },
    });
    await sleep(110);
    // Trigger evaluation tick after stableMs elapsed.
    await client.call("cdp.send", {
      pageId: loginRes.pageId,
      fromHost: true,
      cdpMethod: "Page.navigate",
      cdpParams: { url: "https://example-auth.test/dashboard" },
    });

    const autoCompletedEvt = events.find(
      (e) =>
        e.event === "space.loginCompleted" &&
        e.params?.spaceId === sp.spaceId &&
        e.params?.trigger === "auto"
    );
    assert.ok(autoCompletedEvt, "Expected auto space.loginCompleted event");
    const afterAuto = await client.listSpaces();
    assert.equal(
      afterAuto.spaces.find((s) => s.spaceId === sp.spaceId)?.controlState,
      "AGENT_RUNNING"
    );

    // 5c: Manual button fallback path (no cookies set — e.g. localStorage-only SPA).
    const spManual = await client.createSpace({
      name: "Manual Handoff",
      authMode: "identity",
      identity: "manual_acct",
    });
    const loginManual = await client.requestLogin(
      spManual.spaceId,
      "spa-localstorage.test",
      "https://spa-localstorage.test/login"
    );
    assert.equal(loginManual.controlState, "USER_ACTIVE");

    const done = await client.completeLogin(spManual.spaceId, "manual_button");
    assert.equal(done.ok, true);
    assert.equal(done.controlState, "AGENT_RUNNING");
    assert.equal(done.trigger, "manual_button");
    const manualEvt = events.find(
      (e) =>
        e.event === "space.loginCompleted" &&
        e.params?.spaceId === spManual.spaceId &&
        e.params?.trigger === "manual_button"
    );
    assert.ok(manualEvt, "Expected manual_button space.loginCompleted event");

    await client.closeSpace(sp.spaceId);
    await client.closeSpace(spManual.spaceId);
  });
});

test("Suite 2: MCP Server Tools E2E — space_create / space_list / space_auth_status / space_request_login", async (t) => {
  assert.ok(
    fs.existsSync(DAEMON_BIN),
    `Missing compiled C++ daemon at ${DAEMON_BIN}; run 'npm run test:cpp' first`
  );

  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "gador-mcp-id-"));
  const socketPath = path.join(tmpDir, "ctl.sock");
  const daemon = await startCppDaemon(socketPath, ["--view-mount-available"]);
  const mcp = createMcpStdioHarness(socketPath);
  const direct = new AgentKernelClient({ socketPath });

  t.after(async () => {
    await mcp.close();
    await direct.close();
    await daemon.stop();
    fs.rmSync(tmpDir, { recursive: true, force: true });
  });

  await direct.connect();

  await mcp.request("initialize", {
    protocolVersion: "2024-11-05",
    capabilities: {},
    clientInfo: { name: "named-identity-test", version: "1.0.0" },
  });

  const toolsList = await mcp.request("tools/list", {});
  const names = toolsList.tools.map((tool) => tool.name);
  assert.ok(names.includes("space_auth_status"));
  assert.ok(names.includes("space_request_login"));

  // Create identity space via MCP.
  const created = await mcp.callTool("space_create", {
    name: "GitHub Work",
    identity: "gh_work",
  });
  assert.equal(created.parsed.authMode, "identity");
  assert.equal(created.parsed.identity, "gh_work");
  const spaceId = created.parsed.spaceId;

  // Set GitHub logged_in=no (unauthenticated marker) ONLY — must still report logged_out!
  const page = await direct.openPage({ spaceId, url: "https://github.com" });
  await direct.sendCdp(page.pageId, "Network.setCookie", {
    name: "logged_in",
    value: "no",
    domain: ".github.com",
    httpOnly: false,
    secure: true,
  });
  const unauthGh = await mcp.callTool("space_auth_status", {
    spaceId,
    domains: ["github.com"],
  });
  assert.equal(unauthGh.parsed.domains[0].status, "logged_out");
  assert.equal(unauthGh.parsed.domains[0].source, "site_rule");

  // Now set real GitHub HttpOnly+Secure user_session cookie.
  const SECRET_GH = "SUPER_SECRET_GH_SESSION_4242";
  await direct.sendCdp(page.pageId, "Network.setCookie", {
    name: "user_session",
    value: SECRET_GH,
    domain: ".github.com",
    httpOnly: true,
    secure: true,
    expires: Math.floor(Date.now() / 1000) + 7200,
  });

  // space_auth_status auto-applies clients/site-plugins/github.com/plugin.json authHint!
  const authRes = await mcp.callTool("space_auth_status", {
    spaceId,
    domains: ["github.com"],
  });
  assert.equal(authRes.parsed.domains[0].domain, "github.com");
  assert.equal(authRes.parsed.domains[0].status, "logged_in");
  assert.equal(authRes.parsed.domains[0].source, "site_rule");
  assert.ok(!authRes.text.includes(SECRET_GH));

  // Caller authHints override site-plugin rule for the same domain.
  const overrideRes = await mcp.callTool("space_auth_status", {
    spaceId,
    domains: ["github.com"],
    authHints: [
      {
        domain: "github.com",
        cookieNames: ["nonexistent_custom_cookie"],
      },
    ],
  });
  assert.equal(overrideRes.parsed.domains[0].status, "logged_out");
  assert.equal(overrideRes.parsed.domains[0].source, "site_rule");

  // space_list(domains) auto-loads github.com site rule too.
  const listRes = await mcp.callTool("space_list", {
    domains: ["github.com"],
  });
  const listedSpace = listRes.parsed.spaces.find((s) => s.spaceId === spaceId);
  assert.equal(listedSpace.authSummary["github.com"], "logged_in");
  assert.ok(!listRes.text.includes(SECRET_GH));

  // space_request_login without loginUrl resolves https://github.com/login from github.com/plugin.json.
  const reqLogin = await mcp.callTool("space_request_login", {
    spaceId,
    domain: "github.com",
  });
  assert.equal(reqLogin.parsed.ok, true);
  assert.equal(reqLogin.parsed.loginUrl, "https://github.com/login");
  assert.equal(reqLogin.parsed.controlState, "USER_ACTIVE");

  // Clean up via completeLogin + space_close.
  await direct.completeLogin(spaceId, "manual_button");
  await mcp.callTool("space_close", { spaceId });
});

test(
  "Suite 3: Real Chromium Engine E2E (requires AGENT_KERNEL_SOCKET)",
  {
    skip: !process.env.AGENT_KERNEL_SOCKET
      ? "Set AGENT_KERNEL_SOCKET to a live Gador Chromium 158 engine socket to run"
      : false,
  },
  async (t) => {
    const socketPath = process.env.AGENT_KERNEL_SOCKET;
    const client = new AgentKernelClient({ socketPath });
    const server = await startDualOriginCookieServer();

    t.after(async () => {
      await client.close();
      await server.close();
    });

    await client.connect();

    const SECRET_ALPHA = "REAL_CHROMIUM_SECRET_ALPHA_1111";
    const SECRET_SHARED = "REAL_CHROMIUM_SECRET_SHARED_2222";
    const futureEpochSec = Math.floor(Date.now() / 1000) + 3600;
    const caps = await client.capabilities();
    assert.ok(
      Array.isArray(caps.supportedAuthModes) &&
        caps.supportedAuthModes.includes("identity") &&
        caps.supportedAuthModes.includes("scoped")
    );

    // 1. Two named identities coexist with zero cookie bleed + persist across close/reopen.
    const alpha = await client.createSpace({
      name: "Alpha Identity",
      identity: "e2e_alpha",
    });
    const beta = await client.createSpace({
      name: "Beta Identity",
      identity: "e2e_beta",
    });
    const alphaPage = await client.openPage({
      spaceId: alpha.spaceId,
      url: server.originA,
    });
    await client.sendCdp(alphaPage.pageId, "Network.setCookie", {
      name: "app_session",
      value: SECRET_ALPHA,
      url: server.originA,
      httpOnly: true,
      secure: false,
      expires: futureEpochSec,
    });
    // Use an explicit rule with requireSecure=false since local HTTP test server is http://
    const localRule = [
      {
        domain: "127.0.0.1",
        cookieNames: ["app_session"],
        requireHttpOnly: true,
        requireSecure: false,
      },
    ];
    const alphaStatus = await client.spaceAuthStatus(
      alpha.spaceId,
      ["127.0.0.1"],
      localRule
    );
    const betaStatus = await client.spaceAuthStatus(
      beta.spaceId,
      ["127.0.0.1"],
      localRule
    );
    assert.equal(alphaStatus.domains[0].status, "logged_in");
    assert.equal(betaStatus.domains[0].status, "logged_out");
    assert.ok(!JSON.stringify(alphaStatus).includes(SECRET_ALPHA));

    await client.closeSpace(alpha.spaceId);
    const alphaAgain = await client.createSpace({
      name: "Alpha Reopened",
      identity: "e2e_alpha",
    });
    const alphaPersisted = await client.spaceAuthStatus(
      alphaAgain.spaceId,
      ["127.0.0.1"],
      localRule
    );
    assert.equal(alphaPersisted.domains[0].status, "logged_in");

    // 2. Scoped one-way projection + logout does not pollute shared profile.
    const shared = await client.createSpace({
      name: "Shared Main Real",
      authMode: "shared",
    });
    const sharedPage = await client.openPage({
      spaceId: shared.spaceId,
      url: server.originA,
    });
    await client.sendCdp(sharedPage.pageId, "Network.setCookie", {
      name: "app_session",
      value: SECRET_SHARED,
      url: server.originA,
      httpOnly: true,
      secure: false,
      expires: futureEpochSec,
    });
    await client.sendCdp(sharedPage.pageId, "Network.setCookie", {
      name: "app_session",
      value: SECRET_SHARED,
      url: server.originB,
      httpOnly: true,
      secure: false,
      expires: futureEpochSec,
    });

    const scoped = await client.createSpace({
      name: "Scoped 127 Only",
      authMode: "scoped",
      inheritDomains: ["127.0.0.1"],
    });
    const dualRules = [
      ...localRule,
      {
        domain: "localhost",
        cookieNames: ["app_session"],
        requireHttpOnly: true,
        requireSecure: false,
      },
    ];
    const scopedBefore = await client.spaceAuthStatus(
      scoped.spaceId,
      ["127.0.0.1", "localhost"],
      dualRules
    );
    assert.equal(scopedBefore.domains[0].status, "logged_in");
    assert.equal(scopedBefore.domains[1].status, "logged_out");

    const scopedPage = await client.openPage({
      spaceId: scoped.spaceId,
      url: server.originA,
    });
    await client.sendCdp(scopedPage.pageId, "Network.clearBrowserCookies", {});

    const scopedAfter = await client.spaceAuthStatus(
      scoped.spaceId,
      ["127.0.0.1"],
      localRule
    );
    const sharedAfter = await client.spaceAuthStatus(
      shared.spaceId,
      ["127.0.0.1", "localhost"],
      dualRules
    );
    assert.equal(scopedAfter.domains[0].status, "logged_out");
    assert.equal(sharedAfter.domains[0].status, "logged_in");
    assert.equal(sharedAfter.domains[1].status, "logged_in");

    // 3. authStatus three states + space.list authSummary + zero plaintext.
    await client.sendCdp(sharedPage.pageId, "Network.setCookie", {
      name: "_ga",
      value: "GA_ANON_VAL",
      url: "https://anon-site.example",
      httpOnly: false,
      secure: true,
    });
    await client.sendCdp(sharedPage.pageId, "Network.setCookie", {
      name: "custom_layout_pref",
      value: "SECRET_LAYOUT_VAL",
      url: "https://unknown-site.example",
      httpOnly: false,
      secure: true,
    });
    const tri = await client.spaceAuthStatus(
      shared.spaceId,
      ["127.0.0.1", "anon-site.example", "unknown-site.example"],
      localRule
    );
    assert.equal(tri.domains[0].status, "logged_in");
    assert.equal(tri.domains[1].status, "logged_out");
    assert.equal(tri.domains[2].status, "unknown");
    assert.ok(!JSON.stringify(tri).includes(SECRET_SHARED));
    assert.ok(!JSON.stringify(tri).includes("SECRET_LAYOUT_VAL"));

    const listed = await client.listSpaces({
      domains: ["127.0.0.1", "anon-site.example"],
      authHints: localRule,
    });
    const sharedRow = listed.spaces.find((s) => s.spaceId === shared.spaceId);
    assert.deepEqual(sharedRow.authSummary, {
      "127.0.0.1": "logged_in",
      "anon-site.example": "logged_out",
    });

    // 4. requestLogin behavior matches viewMountAvailable honestly.
    if (caps.viewMountAvailable === false) {
      await assert.rejects(
        () =>
          client.requestLogin(
            beta.spaceId,
            "127.0.0.1",
            `${server.originA}/login`
          ),
        (err) => err.code === "ERR_VIEW_MOUNT_UNAVAILABLE"
      );
    } else {
      const rl = await client.requestLogin(
        beta.spaceId,
        "127.0.0.1",
        `${server.originA}/login`
      );
      assert.equal(rl.controlState, "USER_ACTIVE");
      const done = await client.completeLogin(beta.spaceId, "manual_button");
      assert.equal(done.controlState, "AGENT_RUNNING");
    }

    await client.closeSpace(alphaAgain.spaceId);
    await client.closeSpace(beta.spaceId);
    await client.closeSpace(scoped.spaceId);
    await client.closeSpace(shared.spaceId);
  }
);
