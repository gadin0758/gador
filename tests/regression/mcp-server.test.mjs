import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import readline from "node:readline";
import test from "node:test";
import { fileURLToPath } from "node:url";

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

  const notifications = [];
  const pending = new Map();
  let nextId = 1;
  const rl = readline.createInterface({ input: proc.stdout });
  rl.on("line", (line) => {
    const trimmed = line.trim();
    if (!trimmed) return;
    const msg = JSON.parse(trimmed);
    if (msg.method) notifications.push(msg);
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
    notifications,
    request(method, params = {}) {
      const id = nextId++;
      return new Promise((resolve, reject) => {
        const timer = setTimeout(
          () => reject(new Error(`MCP request ${method} timed out. stderr=${stderr}`)),
          5000
        );
        pending.set(id, { resolve, reject, timer });
        proc.stdin.write(
          JSON.stringify({ jsonrpc: "2.0", id, method, params }) + "\n"
        );
      });
    },
    notify(method, params = {}) {
      proc.stdin.write(
        JSON.stringify({ jsonrpc: "2.0", method, params }) + "\n"
      );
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

test("MCP Server E2E Gate: stdio MCP <-> real C++20 POSIX UDS kernel daemon (Tools, Resources, Prompts, Site Plugins, Dual-Auth, Takeover, VPN)", async (t) => {
  assert.ok(
    fs.existsSync(DAEMON_BIN),
    `Missing compiled C++ daemon at ${DAEMON_BIN}; run 'npm run test:cpp' first`
  );

  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "gador-mcp-e2e-"));
  const socketPath = path.join(tmpDir, "ctl.sock");
  const daemon = await startCppDaemon(socketPath, ["--view-mount-available"]);
  const mcp = createMcpStdioHarness(socketPath);

  t.after(async () => {
    await mcp.close();
    await daemon.stop();
    fs.rmSync(tmpDir, { recursive: true, force: true });
  });

  // 1. Handshake
  const init = await mcp.request("initialize", {
    protocolVersion: "2024-11-05",
    clientInfo: { name: "test-harness", version: "1.0.0" },
    capabilities: {},
  });
  assert.equal(init.serverInfo.name, "gador-mcp");
  mcp.notify("notifications/initialized");

  // 2. Tools list includes all core kernel tools + declarative Site Plugin
  const { tools } = await mcp.request("tools/list");
  const toolNames = new Set(tools.map((x) => x.name));
  assert.ok(toolNames.has("browser_capabilities"));
  assert.ok(toolNames.has("space_create"));
  assert.ok(toolNames.has("page_attach_view"));
  assert.ok(toolNames.has("network_set_tunnel"));
  assert.ok(toolNames.has("browser_wait_for"));
  assert.ok(toolNames.has("site_example_com_open_homepage"));

  // 3. Resources expose SKILL.md so any MCP Agent can self-onboard
  const { resources } = await mcp.request("resources/list");
  assert.ok(resources.some((r) => r.uri === "gador://skill"));
  const skillRes = await mcp.request("resources/read", {
    uri: "gador://skill",
  });
  assert.ok(skillRes.contents[0].text.includes("ERR_HUMAN_IN_CONTROL"));
  assert.ok(skillRes.contents[0].text.includes("network.setTunnel"));

  // 4. Prompts list & fetch
  const { prompts } = await mcp.request("prompts/list");
  assert.ok(prompts.some((p) => p.name === "start_private_vpn_task"));
  const promptMsg = await mcp.request("prompts/get", {
    name: "start_private_vpn_task",
    arguments: { endpoint: "socks5://127.0.0.1:10808", goal: "check ip" },
  });
  assert.ok(promptMsg.messages[0].content.text.includes("strict_tunnel"));

  // 5. Dual-mode auth + Site Plugin execution + Takeover freeze + VPN policy via MCP -> C++20 UDS
  const sharedRes = await mcp.request("tools/call", {
    name: "space_create",
    arguments: { name: "mcp-shared", authMode: "shared" },
  });
  assert.equal(sharedRes.isError, false);
  const shared = JSON.parse(sharedRes.content[0].text);

  const privRes = await mcp.request("tools/call", {
    name: "space_create",
    arguments: { name: "mcp-private", authMode: "private" },
  });
  const priv = JSON.parse(privRes.content[0].text);

  // Use declarative Site Plugin on private space
  const pluginRes = await mcp.request("tools/call", {
    name: "site_example_com_open_homepage",
    arguments: { spaceId: priv.spaceId },
  });
  assert.equal(pluginRes.isError, false);
  const pluginData = JSON.parse(pluginRes.content[0].text);
  const privPageId = pluginData.results[0].pageId;

  const sharedPage = JSON.parse(
    (
      await mcp.request("tools/call", {
        name: "page_open",
        arguments: { spaceId: shared.spaceId, url: "https://example.com" },
      })
    ).content[0].text
  );

  // Verify shared cookies vs zero private cookies
  const sharedCookies = JSON.parse(
    (
      await mcp.request("tools/call", {
        name: "cdp_send",
        arguments: { pageId: sharedPage.pageId, cdpMethod: "Network.getCookies" },
      })
    ).content[0].text
  );
  const privCookies = JSON.parse(
    (
      await mcp.request("tools/call", {
        name: "cdp_send",
        arguments: { pageId: privPageId, cdpMethod: "Network.getCookies" },
      })
    ).content[0].text
  );
  assert.ok(sharedCookies.cookies.some((c) => c.name === "ba_session"));
  assert.equal(privCookies.cookies.length, 0);

  // Personal tab scope isolation returns structured isError with ERR_TARGET_OUT_OF_SCOPE
  const oos = await mcp.request("tools/call", {
    name: "cdp_send",
    arguments: { pageId: "personal_tab_0", cdpMethod: "Page.navigate" },
  });
  assert.equal(oos.isError, true);
  assert.equal(JSON.parse(oos.content[0].text).code, "ERR_TARGET_OUT_OF_SCOPE");

  // Active user takeover freezes MCP writes -> release resumes
  await mcp.request("tools/call", {
    name: "page_attach_view",
    arguments: { pageId: sharedPage.pageId, interactive: true },
  });
  const frozen = await mcp.request("tools/call", {
    name: "cdp_send",
    arguments: { pageId: sharedPage.pageId, cdpMethod: "Page.navigate" },
  });
  assert.equal(frozen.isError, true);
  assert.equal(JSON.parse(frozen.content[0].text).code, "ERR_HUMAN_IN_CONTROL");

  await mcp.request("tools/call", {
    name: "takeover_release",
    arguments: { spaceId: shared.spaceId },
  });

  // Independent VPN configuration + live resource check
  const vpnRes = await mcp.request("tools/call", {
    name: "network_set_tunnel",
    arguments: {
      scope: `space:${priv.spaceId}`,
      mode: "strict_tunnel",
      endpoint: "socks5://127.0.0.1:10808",
      failClosed: true,
    },
  });
  assert.equal(vpnRes.isError, false);
  const netResource = JSON.parse(
    (
      await mcp.request("resources/read", { uri: "gador://network" })
    ).contents[0].text
  );
  assert.ok(netResource.routes.some((r) => r.scope === `space:${priv.spaceId}`));
});

test("MCP Server Auto-Reconnect Gate: survives kernel restart and stale socket without losing stdio channel", async (t) => {
  assert.ok(
    fs.existsSync(DAEMON_BIN),
    `Missing compiled C++ daemon at ${DAEMON_BIN}; run 'npm run test:cpp' first`
  );

  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "gador-mcp-reconnect-"));
  const socketPath = path.join(tmpDir, "ctl.sock");
  let daemon = await startCppDaemon(socketPath);
  const mcp = createMcpStdioHarness(socketPath, { GADOR_MCP_NO_AUTOBOOT: "1" });

  t.after(async () => {
    await mcp.close();
    if (daemon) await daemon.stop();
    fs.rmSync(tmpDir, { recursive: true, force: true });
  });

  // 1. Initial connection works
  const init = await mcp.request("initialize", {
    protocolVersion: "2024-11-05",
    clientInfo: { name: "reconnect-test", version: "1.0.0" },
    capabilities: {},
  });
  assert.equal(init.serverInfo.name, "gador-mcp");

  const caps1 = await mcp.request("tools/call", {
    name: "browser_capabilities",
    arguments: {},
  });
  assert.equal(caps1.isError, false);
  assert.equal(JSON.parse(caps1.content[0].text).protocolVersion, "0.1.0");

  // 2. Kill kernel #1 completely (simulating gador close/crash/restart)
  await daemon.stop();
  daemon = null;
  // Give MCP stdio socket a beat to observe EOF
  await new Promise((r) => setTimeout(r, 100));

  // 3. Start brand-new kernel #2 on the same UDS path
  daemon = await startCppDaemon(socketPath);

  // 4. Same persistent MCP stdio channel MUST auto-reconnect with zero error
  const caps2 = await mcp.request("tools/call", {
    name: "browser_capabilities",
    arguments: {},
  });
  assert.equal(caps2.isError, false);
  assert.equal(JSON.parse(caps2.content[0].text).protocolVersion, "0.1.0");

  const sp = await mcp.request("tools/call", {
    name: "space_create",
    arguments: { name: "post-restart", authMode: "shared" },
  });
  assert.equal(sp.isError, false);
  const spData = JSON.parse(sp.content[0].text);
  assert.equal(spData.spaceId, "sp_1", "Fresh kernel after restart should issue fresh spaceId");

  const pg = await mcp.request("tools/call", {
    name: "page_open",
    arguments: { spaceId: spData.spaceId, url: "https://example.com" },
  });
  assert.equal(pg.isError, false);
  assert.equal(JSON.parse(pg.content[0].text).pageId, "pg_1");
});

test("MCP Server Deferred Connect Gate: initialize succeeds before kernel starts, then connects on demand", async (t) => {
  assert.ok(fs.existsSync(DAEMON_BIN), `Missing compiled C++ daemon at ${DAEMON_BIN}`);
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "gador-mcp-deferred-"));
  const socketPath = path.join(tmpDir, "ctl.sock");
  let daemon = null;

  // Launch MCP BEFORE kernel socket exists
  const mcp = createMcpStdioHarness(socketPath, { GADOR_MCP_NO_AUTOBOOT: "1" });
  t.after(async () => {
    await mcp.close();
    if (daemon) await daemon.stop();
    fs.rmSync(tmpDir, { recursive: true, force: true });
  });

  // Handshake must succeed immediately even while kernel is offline
  const init = await mcp.request("initialize", {
    protocolVersion: "2024-11-05",
    clientInfo: { name: "deferred-test", version: "1.0.0" },
    capabilities: {},
  });
  assert.equal(init.serverInfo.name, "gador-mcp");

  // Start kernel afterwards -> first tool call transparently connects
  daemon = await startCppDaemon(socketPath);
  const caps = await mcp.request("tools/call", {
    name: "browser_capabilities",
    arguments: {},
  });
  assert.equal(caps.isError, false);
  assert.equal(JSON.parse(caps.content[0].text).protocolVersion, "0.1.0");
});

test("MCP Server Lazy Boot Gate: bare initialize/tools/list MUST NOT spawn a headless daemon locking profile", async (t) => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "gador-mcp-lazy-"));
  const socketPath = path.join(tmpDir, "nonexistent.sock");

  // Even WITHOUT GADOR_MCP_NO_AUTOBOOT, startup handshake must not spawn any browser process.
  const mcp = createMcpStdioHarness(socketPath, {
    XDG_CONFIG_HOME: path.join(tmpDir, "cfg"),
  });
  t.after(async () => {
    await mcp.close();
    fs.rmSync(tmpDir, { recursive: true, force: true });
  });

  const init = await mcp.request("initialize", {
    protocolVersion: "2024-11-05",
    clientInfo: { name: "lazy-boot-test", version: "1.0.0" },
    capabilities: {},
  });
  assert.equal(init.serverInfo.name, "gador-mcp");
  const { tools } = await mcp.request("tools/list");
  assert.ok(tools.length > 10);

  // Give any accidental eager boot 400ms to manifest
  await new Promise((r) => setTimeout(r, 400));
  assert.equal(
    fs.existsSync(socketPath),
    false,
    "Bare MCP startup MUST NOT auto-spawn a headless daemon before a browser tool is called"
  );
});

test("MCP page subscriptions: owner-only stdio push, wait, unsubscribe and cleanup", async t => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "gador-watch-"));
  const socketPath = process.env.AGENT_KERNEL_SOCKET || path.join(dir, "kernel.sock");
  const daemon = process.env.AGENT_KERNEL_SOCKET ? null : await startCppDaemon(socketPath);
  const a = createMcpStdioHarness(socketPath);
  const b = createMcpStdioHarness(socketPath);
  const call = async (mcp, name, args) => {
    const res = await mcp.request("tools/call", { name, arguments: args });
    assert.equal(res.isError, false, res.content[0].text);
    return JSON.parse(res.content[0].text);
  };
  let spaceId, fixture;
  t.after(async () => {
    if (spaceId) await call(a, "space_close", { spaceId }).catch(() => {});
    await Promise.all([a.close(), b.close()]);
    await daemon?.stop();
    fixture?.close();
    fs.rmSync(dir, { recursive: true, force: true });
  });
  for (const client of [a, b]) {
    const init = await client.request("initialize", { clientInfo: { name: "Codex" } });
    assert.equal(init.capabilities.resources.subscribe, true);
    assert.ok((await client.request("resources/templates/list")).resourceTemplates
      .some(tpl => tpl.uriTemplate === "gador://changes/{pageId}"));
  }
  const { createServer } = await import("node:http");
  fixture = createServer((req, res) => {
    res.setHeader("Content-Type", "text/html");
    res.end("<title>test</title><body>one</body>");
  });
  await new Promise(resolve => fixture.listen(0, "127.0.0.1", resolve));
  ({ spaceId } = await call(a, "space_create", { authMode: "private" }));
  const url = "http://127.0.0.1:" + fixture.address().port + "/?private=SECRET";
  const { pageId } = await call(a, "page_open", { spaceId, url });
  const uri = "gador://changes/" + pageId;
  const watch = (action, opts) => call(a, "browser_watch", { action, pageId, ...opts });
  if (process.env.AGENT_KERNEL_SOCKET) {
    const ready = await call(a, "browser_wait_for", { pageId, text: "one", timeoutMs: 3500 });
    assert.ok(ready.matched, "fixture must have committed before starting the watch");
  }
  await assert.rejects(b.request("resources/subscribe", { uri }));
  await assert.rejects(a.request("resources/subscribe", { uri: uri + "?other" }));
  await a.request("resources/subscribe", { uri });
  await a.request("resources/subscribe", { uri });
  await a.request("resources/unsubscribe", { uri });
  await assert.rejects(a.request("resources/read", { uri }));
  await a.request("resources/subscribe", { uri });
  let { seq } = await watch("start");
  const quiet = await watch("wait", { after: seq, timeoutMs: 100 });
  assert.ok(quiet.timedOut);
  if (process.env.AGENT_KERNEL_SOCKET) {
    await call(a, "cdp_send", { pageId, cdpMethod: "Runtime.evaluate",
      cdpParams: { expression: "document.body.textContent='SECRET changed'" } });
    const delta = await watch("wait", { after: seq, timeoutMs: 3000 });
    assert.ok(delta.events.some(e => e.kind === "content"), JSON.stringify(delta));
    seq = delta.seq;
  }
  const waiting = watch("wait", { after: seq, timeoutMs: 2500 });
  await call(a, "page_close", { pageId });
  const result = await waiting;
  assert.equal(result.events.at(-1).kind, "page.closed");
  assert.equal(result.active, false);
  await new Promise(resolve => setTimeout(resolve, 120));
  const read = await a.request("resources/read", { uri });
  assert.equal(JSON.parse(read.contents[0].text).events.at(-1).kind, "page.closed");
  assert.equal(a.notifications.at(-1).method, "notifications/resources/updated");
  assert.deepEqual(a.notifications.at(-1).params, { uri });
  assert.deepEqual(b.notifications, []);
  assert.ok(!JSON.stringify([a.notifications, read, result]).includes("SECRET"));
  await a.request("resources/unsubscribe", { uri });
  await watch("stop");
  await assert.rejects(a.request("resources/read", { uri }));
});

test("Watch history stays bounded and stops on takeover, release and disconnect", async t => {
  const { EventEmitter } = await import("node:events");
  const { PageWatches } = await import("../../clients/mcp-server/page-watch.mjs");
  const client = new EventEmitter();
  const url = "https://news.test/post?secret=PRIVATE";
  const page = { pageId: "pg_6", assignedAgentId: "a", spaceId: "s", url };
  client.listPages = async () => ({ pages: [page] });
  client.capabilities = async () => ({ features: ["owner-only-page-events"] });
  client.call = async (method, args) => {
    assert.equal(method, "page.snapshot");
    assert.equal(args.requireAssigned, true);
    return { builtinReadOnly: true, textExcerpt: "PRIVATE", elements: [], url };
  };
  const updates = [];
  const watches = new PageWatches(client, () => "a", uri => updates.push(uri));
  t.after(() => watches.clear());
  const pageId = page.pageId;
  const send = (event, params) => client.emit("event", { event, params });
  await watches.start(pageId, true);
  send("page.changed", { pageId: "pg_7", kind: "loaded" });
  send("cdp.event", { pageId, payload: "PRIVATE" });
  assert.equal(watches.read(pageId).seq, 0);
  for (let i = 0; i < 35; i++) send("page.changed", { pageId, kind: "title" });
  const log = watches.read(pageId);
  assert.equal(log.seq, 35);
  assert.equal(log.events.length, 32);
  assert.ok(log.missed);
  await new Promise(r => setTimeout(r, 100));
  assert.deepEqual(updates, ["gador://changes/pg_6"]);
  send("takeover.changed", { spaceId: "s", controlState: "USER_ACTIVE" });
  assert.equal(watches.read(pageId).active, false);
  watches.unsubscribe(pageId);
  await watches.start(pageId);
  const pending = watches.call({ pageId, action: "wait", after: 0 });
  send("agent.leaseReleased", { pageId });
  assert.equal((await pending).events[0].kind, "agent.leaseReleased");
  page.assignedAgentId = "b";
  await assert.rejects(watches.start(pageId));
  page.assignedAgentId = "a";
  page.url = "https://news.test/login";
  await assert.rejects(watches.start(pageId));
  page.url = url;
  await watches.start(pageId);
  const disconnected = watches.call({ pageId, action: "wait", after: 0 });
  client.emit("close");
  assert.equal((await disconnected).events[0].kind, "disconnected");
  await assert.rejects(watches.call({ pageId, action: "wait", after: 0 }));
});
