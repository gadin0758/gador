import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";

import { GadorMcpServer } from "../../clients/mcp-server/server.mjs";
import { AgentKernelClient } from "../../clients/protocol/index.mjs";

const REPO_ROOT = path.resolve(
  path.dirname(fileURLToPath(import.meta.url)),
  "../.."
);
const DAEMON_BIN = path.join(REPO_ROOT, "build/agent_kernel_daemon");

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

test("Multi-Agent Waiting Room, Exclusive Lease Anti-Probe, Persistent Pool, Cross-Domain Approval & Crash Recovery Gate", async (t) => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "gador-multi-agent-"));
  const socketPath = path.join(tmpDir, "ctl.sock");
  const daemon = await startCppDaemon(socketPath);

  const host = new AgentKernelClient({ socketPath });
  const agentA = new AgentKernelClient({ socketPath });
  const agentB = new AgentKernelClient({ socketPath });
  const mcpC = new GadorMcpServer({
    socketPath,
    agentName: "OpenCode-MCP",
    autoReconnect: false,
  });

  t.after(async () => {
    await mcpC.close().catch(() => {});
    await agentA.close().catch(() => {});
    await agentB.close().catch(() => {});
    await host.close().catch(() => {});
    await daemon.stop();
    fs.rmSync(tmpDir, { recursive: true, force: true });
  });

  await Promise.all([
    host.connect(),
    agentA.connect(),
    agentB.connect(),
    mcpC.connectKernel(),
  ]);

  // 1. Agents register into the unified Waiting Room before any page allocation
  const regA = await agentA.registerAgent({ agentName: "Agent-Alpha", leaseTtlMs: 25000 });
  const regB = await agentB.registerAgent({ agentName: "Agent-Beta", leaseTtlMs: 25000 });
  assert.equal(regA.state, "waiting");
  assert.equal(regB.state, "waiting");

  const hostAgents = await host.listAgents({ fromHost: true });
  assert.ok(hostAgents.totalCount >= 3, "Host must see Agent-Alpha, Agent-Beta, and OpenCode-MCP in Waiting Room");
  assert.ok(hostAgents.agents.some((a) => a.agentName === "OpenCode-MCP"));

  // Claiming before host assigns returns waiting=true cleanly
  const waitClaim = await agentA.claimPage();
  assert.equal(waitClaim.assigned, false);
  assert.equal(waitClaim.waiting, true);

  // 2. Host creates a page and manually assigns it exclusively to Agent-Alpha (with persistent=true)
  const sp = await host.createSpace({ name: "work", authMode: "shared", fromHost: true });
  const pg = await host.openPage({
    spaceId: sp.spaceId,
    url: "https://docs.example.com/sheet/1",
    fromHost: true,
  });

  const assigned = await host.assignPage({
    fromHost: true,
    pageId: pg.pageId,
    agentId: regA.agentId,
    persistent: true,
    autoClaim: true,
  });
  assert.equal(assigned.assignedAgentId, regA.agentId);
  assert.equal(assigned.assignedAgentName, "Agent-Alpha");
  assert.equal(assigned.persistentOpen, true);

  // 3. Anti-probing isolation: Agent-Alpha sees the page; Agent-Beta CANNOT detect or mutate it
  const pagesA = await agentA.listPages();
  assert.equal(pagesA.pages.length, 1);
  assert.equal(pagesA.pages[0].pageId, pg.pageId);

  const pagesB = await agentB.listPages();
  assert.equal(pagesB.pages.length, 0, "Peer agent must NOT be able to detect pages assigned to another AI");

  await assert.rejects(
    () => agentB.sendCdp(pg.pageId, "Runtime.evaluate", { expression: "document.title" }),
    (err) => err.code === "ERR_PAGE_LOCKED_BY_OTHER_AGENT"
  );
  await assert.rejects(
    () => agentB.closePage(pg.pageId),
    (err) => err.code === "ERR_PAGE_LOCKED_BY_OTHER_AGENT"
  );
  await assert.rejects(
    () => agentB.releasePage(pg.pageId),
    (err) => err.code === "ERR_PAGE_LOCKED_BY_OTHER_AGENT"
  );

  // 4. Same-domain & subdomain navigation allowed; cross-domain requires host approval
  const subNav = await agentA.sendCdp(pg.pageId, "Page.navigate", {
    url: "https://api.example.com/v1/export",
  });
  assert.ok(subNav.frameId);

  await assert.rejects(
    () => agentA.sendCdp(pg.pageId, "Page.navigate", { url: "https://external-site.org/dashboard" }),
    (err) => err.code === "ERR_CROSS_DOMAIN_REQUIRES_HOST_APPROVAL"
  );
  await assert.rejects(
    () =>
      agentA.sendCdp(pg.pageId, "Runtime.evaluate", {
        expression: 'window.location.href = "https://another-domain.net/"',
      }),
    (err) => err.code === "ERR_CROSS_DOMAIN_REQUIRES_HOST_APPROVAL"
  );

  const pending = await host.listPendingNavigations();
  assert.ok(pending.requests.length >= 1);
  const firstReq = pending.requests.find((r) => r.targetDomain === "external-site.org");
  assert.ok(firstReq);

  // Host approves domain -> Agent-Alpha can now navigate within external-site.org and its subdomains
  const resolved = await host.approveNavigation(firstReq.requestId, "allow_domain", true);
  assert.equal(resolved.resolved, true);
  const approvedNav = await agentA.sendCdp(pg.pageId, "Page.navigate", {
    url: "https://sub.external-site.org/ok",
  });
  assert.ok(approvedNav.frameId);

  // 5. Crash-safe recovery: Agent-Alpha drops its UDS socket unexpectedly -> lease auto-released immediately
  await agentA.close();
  // Give kernel UDS worker thread a brief beat to process EOF disconnect
  await new Promise((r) => setTimeout(r, 80));

  // Page was marked persistentOpen=true, so it stays alive and is now discoverable & claimable by Agent-Beta!
  const pagesBAfterCrash = await agentB.listPages();
  assert.equal(pagesBAfterCrash.pages.length, 1);
  assert.equal(pagesBAfterCrash.pages[0].pageId, pg.pageId);
  assert.equal(pagesBAfterCrash.pages[0].assignedAgentId, "");

  const claimedB = await agentB.claimPage();
  assert.equal(claimedB.assigned, true);
  assert.equal(claimedB.page.pageId, pg.pageId);
  assert.equal(claimedB.page.assignedAgentId, regB.agentId);

  // 6. Explicit release by Agent-Beta keeps persistent page open for MCP Agent-C to claim!
  const relB = await agentB.releasePage(pg.pageId);
  assert.equal(relB.assignedAgentId, "");
  assert.equal(relB.persistentOpen, true);

  const mcpClaimReply = await mcpC.handleRpcMessage({
    jsonrpc: "2.0",
    id: 11,
    method: "tools/call",
    params: { name: "page_claim", arguments: {} },
  });
  const mcpClaimPayload = JSON.parse(mcpClaimReply.result.content[0].text);
  assert.equal(mcpClaimPayload.assigned, true);
  assert.equal(mcpClaimPayload.page.pageId, pg.pageId);
  assert.equal(mcpClaimPayload.page.assignedAgentName, "OpenCode-MCP");
});
