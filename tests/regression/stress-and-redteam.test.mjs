import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import fs from "node:fs";
import http from "node:http";
import net from "node:net";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";

import { AgentKernelClient, ProtocolError } from "../../clients/protocol/client.mjs";
import { FrameDecoder } from "../../clients/protocol/framing.mjs";
import { startGadorUiServer } from "../../clients/ui/server.mjs";

const REPO_ROOT = path.resolve(
  path.dirname(fileURLToPath(import.meta.url)),
  "../.."
);
const DAEMON_BIN = path.join(REPO_ROOT, "build/agent_kernel_daemon");

function sendRawFrame(socketPath, payloadBuf, { expectReply = true, timeoutMs = 2000 } = {}) {
  return new Promise((resolve, reject) => {
    const sock = net.createConnection(socketPath);
    const dec = new FrameDecoder();
    let settled = false;
    const finish = (val, isErr = false) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      sock.destroy();
      if (isErr) reject(val);
      else resolve(val);
    };
    const timer = setTimeout(() => finish(null), timeoutMs);
    sock.on("data", (chunk) => {
      try {
        const msgs = dec.push(chunk);
        if (expectReply && msgs.length > 0) finish(msgs[0]);
      } catch (e) {
        finish(e, true);
      }
    });
    sock.on("close", () => finish(null));
    sock.on("error", () => finish(null));
    sock.on("connect", () => {
      sock.write(payloadBuf);
      if (!expectReply) setTimeout(() => finish(null), 60);
    });
  });
}

function rawHttp({ port, method = "GET", reqPath = "/", headers = {}, body = null }) {
  return new Promise((resolve, reject) => {
    const req = http.request({ host: "127.0.0.1", port, method, path: reqPath, headers }, (res) => {
      const chunks = [];
      res.on("data", (c) => chunks.push(c));
      res.on("end", () =>
        resolve({
          status: res.statusCode,
          headers: res.headers,
          body: Buffer.concat(chunks).toString("utf8"),
        })
      );
    });
    req.on("error", reject);
    if (body) req.write(body);
    req.end();
  });
}

function readProcThreads(pid) {
  try {
    const status = fs.readFileSync(`/proc/${pid}/status`, "utf8");
    const m = status.match(/^Threads:\s+(\d+)/m);
    return m ? Number(m[1]) : -1;
  } catch {
    return -1;
  }
}

async function startDaemon(socketPath) {
  const proc = spawn(DAEMON_BIN, [socketPath], { stdio: ["ignore", "pipe", "pipe"] });
  await new Promise((resolve, reject) => {
    let stdout = "";
    let stderr = "";
    const timer = setTimeout(() => reject(new Error(`Daemon timeout: ${stderr}`)), 5000);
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
      reject(new Error(`Daemon exited early (${code}): ${stderr}`));
    });
  });
  return {
    pid: proc.pid,
    isAlive: () => proc.exitCode === null,
    async stop() {
      if (proc.exitCode === null) {
        proc.kill("SIGTERM");
        await new Promise((r) => proc.once("exit", r));
      }
    },
  };
}

test("Red-Team Security & Chaos Stress Gate (Privilege Escalation, Cross-Domain Evasion, Deep JSON DoS, Extension Fence, 300-Conn Thread-Reaper, 16-Agent Crash Storm)", async (t) => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "gador-redteam-"));
  const sockPath = path.join(tmpDir, "ctl.sock");
  const daemon = await startDaemon(sockPath);
  const ui = await startGadorUiServer({ socketPath: sockPath, port: 0 });
  const host = new AgentKernelClient({ socketPath: sockPath });
  const agentA = new AgentKernelClient({ socketPath: sockPath });
  const agentB = new AgentKernelClient({ socketPath: sockPath });

  t.after(async () => {
    await agentA.close().catch(() => {});
    await agentB.close().catch(() => {});
    await host.close().catch(() => {});
    await ui.close().catch(() => {});
    await daemon.stop();
    fs.rmSync(tmpDir, { recursive: true, force: true });
  });

  await Promise.all([host.connect(), agentA.connect(), agentB.connect()]);

  // =========================================================================
  // A1: Privilege Escalation & fromHost:true Spoofing by Registered Agents
  // =========================================================================
  const regA = await agentA.registerAgent({ agentName: "RedTeam-A", leaseTtlMs: 30000 });
  const regB = await agentB.registerAgent({ agentName: "RedTeam-B", leaseTtlMs: 30000 });
  const sp = await host.createSpace({ name: "rt-space", authMode: "shared", fromHost: true });
  const pg = await host.openPage({
    spaceId: sp.spaceId,
    url: "https://docs.example.com/secret-sheet",
    fromHost: true,
  });
  await host.assignPage({
    fromHost: true,
    pageId: pg.pageId,
    agentId: regA.agentId,
    persistent: true,
  });

  // Agent B tries to spoof fromHost:true to list, hijack, reassign, or kick Agent A!
  const spoofList = await agentB.call("page.list", { fromHost: true });
  assert.equal(spoofList.pages.length, 0, "Latched agent MUST NOT see peer pages even with fromHost:true");

  await assert.rejects(
    () => agentB.call("cdp.send", { pageId: pg.pageId, cdpMethod: "Runtime.evaluate", cdpParams: { expression: "1+1" }, fromHost: true }),
    (err) => err.code === "ERR_PAGE_LOCKED_BY_OTHER_AGENT"
  );
  await assert.rejects(
    () => agentB.call("page.assign", { pageId: pg.pageId, agentId: regB.agentId, fromHost: true }),
    (err) => err.code === "ERR_HOST_ONLY_METHOD"
  );
  await assert.rejects(
    () => agentB.call("page.setPersistent", { pageId: pg.pageId, persistent: false, fromHost: true }),
    (err) => err.code === "ERR_HOST_ONLY_METHOD"
  );
  await assert.rejects(
    () => agentB.call("agent.unregister", { agentId: regA.agentId, fromHost: true }),
    (err) => err.code === "ERR_HOST_ONLY_METHOD"
  );
  await assert.rejects(
    () => agentB.call("agent.heartbeat", { agentId: regA.agentId, fromHost: true }),
    (err) => err.code === "ERR_HOST_ONLY_METHOD"
  );

  // =========================================================================
  // A2: Cross-Domain Evasion Battery (8 bypass tricks + self-approval attack)
  // =========================================================================
  // Same-site subdomain must work
  const okSub = await agentA.sendCdp(pg.pageId, "Page.navigate", {
    url: "https://api.docs.example.com/v2",
  });
  assert.ok(okSub.frameId);

  const evasionVectors = [
    ["Page.navigate", { url: "//evil.org/protocol-relative" }],
    ["Page.navigate", { url: "HTTPS://EVIL.ORG/uppercase" }],
    ["Runtime.evaluate", { expression: 'window.location.href = "HTTPS://EVIL.ORG/js-upper"' }],
    ["Runtime.evaluate", { expression: 'top.location = "https://evil.org/top"' }],
    ["Runtime.evaluate", { expression: 'self.location.replace("//evil.org/self-rel")' }],
    ["Runtime.evaluate", { expression: 'globalThis.location.assign("https://evil.org/global")' }],
    ["Runtime.evaluate", { expression: 'document.write(\'<meta http-equiv="refresh" content="0;url=https://evil.org/meta">\')' }],
    ["Runtime.evaluate", { expression: 'window.open("https://evil.org/popup")' }],
  ];
  for (const [cdpMethod, cdpParams] of evasionVectors) {
    await assert.rejects(
      () => agentA.call("cdp.send", { pageId: pg.pageId, cdpMethod, cdpParams, fromHost: true }),
      (err) => err.code === "ERR_CROSS_DOMAIN_REQUIRES_HOST_APPROVAL",
      `Cross-domain evasion (${cdpMethod} ${JSON.stringify(cdpParams)}) MUST be blocked even with fromHost:true`
    );
  }

  // Agent A tries to self-approve its own pending navigation request -> BLOCKED!
  const pendings = await host.listPendingNavigations();
  assert.ok(pendings.requests.length >= evasionVectors.length);
  await assert.rejects(
    () => agentA.call("page.approveNavigation", { requestId: pendings.requests[0].requestId, decision: "allow_domain", fromHost: true }),
    (err) => err.code === "ERR_HOST_ONLY_METHOD"
  );
  // Clean up pending navs
  for (const req of pendings.requests) {
    await host.approveNavigation(req.requestId, "deny", false);
  }

  // =========================================================================
  // A3: Deep JSON Nesting Stack-Overflow DoS + Oversized / Corrupt Frame Fuzz
  // =========================================================================
  const deepJson = "[".repeat(15000) + "]".repeat(15000);
  const deepBody = Buffer.from(deepJson, "utf8");
  const deepHdr = Buffer.alloc(4);
  deepHdr.writeUInt32BE(deepBody.length, 0);
  const deepReply = await sendRawFrame(sockPath, Buffer.concat([deepHdr, deepBody]));
  assert.equal(deepReply?.error?.code, "ERR_INVALID_PARAMS", "Deeply nested JSON must return ERR_INVALID_PARAMS without crashing daemon");
  assert.equal(daemon.isAlive(), true, "C++20 daemon must survive 15,000-level JSON nesting attack");

  // Oversized >64 MiB frame length prefix (65 MiB)
  const hugeHdr = Buffer.alloc(4);
  hugeHdr.writeUInt32BE(65 * 1024 * 1024, 0);
  await sendRawFrame(sockPath, Buffer.concat([hugeHdr, Buffer.from("AAAA")]), { expectReply: false });

  // Zero-length frame storm (200 empty frames)
  const zeroStorm = Buffer.alloc(4 * 200, 0);
  await sendRawFrame(sockPath, zeroStorm, { expectReply: false });

  // Verify daemon is still completely healthy after fuzzing
  const capsAfterFuzz = await host.capabilities();
  assert.ok(capsAfterFuzz.protocolVersion);

  // =========================================================================
  // A4: UI HTTP Server Attack Battery (DNS rebinding, CSRF, Extension Fence, Traversal, 413/400)
  // =========================================================================
  const dnsRebind = await rawHttp({
    port: ui.port,
    reqPath: "/api/state",
    headers: { Host: "evil.attacker.com:43118" },
  });
  assert.equal(dnsRebind.status, 403);

  const badExt = "chrome-extension://malicious1234567890abcdef12345678";
  for (const dangerousMethod of [
    "cdp.send",
    "page.assign",
    "page.setPersistent",
    "page.approveNavigation",
    "page.attachActiveTab",
    "network.setTunnel",
    "agent.unregister",
  ]) {
    const extAttack = await rawHttp({
      port: ui.port,
      method: "POST",
      reqPath: "/api/rpc",
      headers: { Origin: badExt, "Content-Type": "application/json" },
      body: JSON.stringify({ method: dangerousMethod, params: {} }),
    });
    assert.equal(extAttack.status, 403, `Malicious extension MUST be blocked from calling ${dangerousMethod}`);
  }
  for (const mutPath of ["/api/vpn/profiles", "/api/media-watch", "/api/privacy-shield"]) {
    const extMut = await rawHttp({
      port: ui.port,
      method: "POST",
      reqPath: mutPath,
      headers: { Origin: badExt, "Content-Type": "application/json" },
      body: JSON.stringify({ mode: "economy" }),
    });
    assert.equal(extMut.status, 403, `Malicious extension MUST be blocked from mutating ${mutPath}`);
  }

  const traversal = await rawHttp({ port: ui.port, reqPath: "/..%2f..%2fpackage.json" });
  assert.equal(traversal.status, 404);

  const oversized = await rawHttp({
    port: ui.port,
    method: "POST",
    reqPath: "/api/rpc",
    headers: { "Content-Type": "application/json" },
    body: "x".repeat(1100 * 1024),
  });
  assert.equal(oversized.status, 413, "Oversized HTTP JSON body must return 413");

  const badJson = await rawHttp({
    port: ui.port,
    method: "POST",
    reqPath: "/api/rpc",
    headers: { "Content-Type": "application/json" },
    body: "{not-valid-json",
  });
  assert.equal(badJson.status, 400, "Malformed JSON body must return 400");

  // =========================================================================
  // A5: WebRTC Policy Guard (strict_tunnel mandates disable_non_proxied_udp,
  //     direct_only supports opt-in default_public_interface_only)
  // =========================================================================
  await assert.rejects(
    () =>
      host.setTunnel({
        scope: "browser",
        mode: "strict_tunnel",
        endpoint: "socks5://127.0.0.1:10808",
        webrtcPolicy: "default_public_interface_only",
        failClosed: true,
      }),
    (err) => err instanceof ProtocolError && err.code === "ERR_INVALID_PARAMS"
  );
  const directWebRtc = await host.setTunnel({
    scope: "browser",
    mode: "direct_only",
    webrtcPolicy: "default_public_interface_only",
    failClosed: false,
  });
  assert.equal(directWebRtc.webrtcPolicy, "default_public_interface_only");
  await host.setTunnel({
    scope: "browser",
    mode: "direct_only",
    webrtcPolicy: "disable_non_proxied_udp",
    failClosed: false,
  });

  // =========================================================================
  // S1: 250-Connection Churn Stress & OS Thread-Reaper Leak Check
  // =========================================================================
  for (let batch = 0; batch < 25; batch++) {
    await Promise.all(
      Array.from({ length: 10 }, async () => {
        const c = new AgentKernelClient({ socketPath: sockPath });
        await c.connect();
        await c.capabilities();
        await c.close();
      })
    );
  }
  // Trigger one final connection so AcceptLoop reaps any finished worker slots
  {
    const probe = new AgentKernelClient({ socketPath: sockPath });
    await probe.connect();
    await probe.capabilities();
    await probe.close();
  }
  await new Promise((r) => setTimeout(r, 80));
  const threadsAfterStorm = readProcThreads(daemon.pid);
  assert.ok(
    threadsAfterStorm > 0 && threadsAfterStorm <= 12,
    `Expected thread reaper to keep daemon threads <= 12 after 250 connections, got ${threadsAfterStorm}`
  );

  // =========================================================================
  // S2: 16 Concurrent Multi-Agent Chaos + Abrupt Crash Recovery Storm
  // =========================================================================
  const chaosPages = [];
  for (let i = 0; i < 6; i++) {
    const p = await host.openPage({
      spaceId: sp.spaceId,
      url: `https://pool${i}.example.com/`,
      fromHost: true,
    });
    await host.setPagePersistent({ fromHost: true, pageId: p.pageId, persistent: true, autoClaim: true });
    chaosPages.push(p);
  }

  const swarm = [];
  for (let i = 0; i < 16; i++) {
    const c = new AgentKernelClient({ socketPath: sockPath });
    await c.connect();
    const reg = await c.registerAgent({ agentName: `Swarm-${i}`, leaseTtlMs: 25000 });
    swarm.push({ client: c, reg });
  }

  // All 16 agents race to claim the 6 persistent pages concurrently!
  const claimResults = await Promise.all(swarm.map((s) => s.client.claimPage()));
  const winners = claimResults.filter((r) => r.assigned);
  const waiters = claimResults.filter((r) => r.waiting);
  assert.equal(winners.length, 6, "Exactly 6 agents must win exclusive leases on 6 persistent pages (zero double-assign!)");
  assert.equal(waiters.length, 10, "Remaining 10 agents must cleanly stay in Waiting Room");
  const uniqueWonIds = new Set(winners.map((w) => w.page.pageId));
  assert.equal(uniqueWonIds.size, 6, "Every leased page must belong to at most ONE agent");

  // Abruptly crash all 6 winning agents by destroying sockets without unregistering!
  const winnerIndices = claimResults
    .map((r, idx) => (r.assigned ? idx : -1))
    .filter((idx) => idx >= 0);
  await Promise.all(winnerIndices.map((idx) => swarm[idx].client.close()));
  await new Promise((r) => setTimeout(r, 120));

  // Now 6 of the waiting agents MUST be able to claim ALL 6 recovered persistent pages!
  const waiterIndices = claimResults
    .map((r, idx) => (r.waiting ? idx : -1))
    .filter((idx) => idx >= 0);
  const secondWave = await Promise.all(
    waiterIndices.slice(0, 6).map((idx) => swarm[idx].client.claimPage())
  );
  assert.equal(
    secondWave.filter((r) => r.assigned).length,
    6,
    "All 6 pages from abruptly crashed agents must recover cleanly and be claimable"
  );

  // Clean up swarm
  await Promise.all(swarm.map((s) => s.client.close().catch(() => {})));
});
