import assert from "node:assert/strict";
import { once } from "node:events";
import fs from "node:fs";
import net from "node:net";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { AgentKernelClient, encodeFrame, FrameDecoder } from "../../clients/protocol/index.mjs";
import { resolveDefaultSocketPath } from "../../clients/protocol/daemon-promote.mjs";

test("Minimal client environments find only the current user's private runtime directory", () => {
  const uid = 1042;
  const resolve = (env, overrides = {}) => resolveDefaultSocketPath(env, {
    uid, fsModule: { lstatSync: (name) => {
      assert.equal(name, "/run/user/1042");
      return { uid, mode: 0o40700, isDirectory: () => true, ...overrides };
    } },
  });
  assert.equal(resolve({}), "/run/user/1042/gador/ctl.sock");
  assert.equal(resolve({ XDG_RUNTIME_DIR: "" }), "/tmp/gador/ctl.sock");
  assert.equal(resolve({ XDG_RUNTIME_DIR: "/custom" }), "/custom/gador/ctl.sock");
  assert.equal(resolve({ AGENT_KERNEL_SOCKET: "/manual", XDG_RUNTIME_DIR: "/custom" }), "/manual");
  for (const invalid of [{ uid: 2001 }, { mode: 0o40777 }, { isDirectory: () => false }]) {
    assert.equal(resolve({}, invalid), "/tmp/gador/ctl.sock");
  }
});

async function withPeer(t, onRequest) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "gador-rpc-"));
  const socketPath = path.join(dir, "test.sock");
  const server = net.createServer((peer) => {
    const decoder = new FrameDecoder();
    peer.on("data", chunk => {
      for (const msg of decoder.push(chunk)) onRequest(peer, msg);
    });
  });
  server.listen(socketPath);
  await once(server, "listening");
  const client = new AgentKernelClient({ socketPath, autoReconnect: true, timeoutMs: 1500 });
  t.after(async () => {
    await client.close();
    await new Promise(resolve => server.close(resolve));
    fs.rmSync(dir, { recursive: true, force: true });
  });
  await client.connect();
  return client;
}

test("A lost response never duplicates a page open, and the next call reconnects", async t => {
  let opens = 0;
  const client = await withPeer(t, (peer, msg) => {
    if (msg.method === "page.open") {
      opens++;
      peer.destroy();
    } else peer.write(encodeFrame({ id: msg.id, result: { runtimeMode: "daemon" } }));
  });
  await assert.rejects(client.call("page.open", { url: "about:blank" }), /closed|reset/i);
  assert.equal(opens, 1);
  assert.equal((await client.capabilities()).runtimeMode, "daemon");
});

test("Concurrent capability reads survive one disconnect together", async t => {
  let received = 0;
  const client = await withPeer(t, (peer, msg) => {
    received++;
    if (received === 2) peer.destroy();
    if (received > 2) peer.write(encodeFrame({ id: msg.id, result: true }));
  });
  assert.deepEqual(await Promise.all([client.capabilities(), client.capabilities()]), [true, true]);
  assert.equal(received, 4);
});

test("Explicit close settles outstanding calls as closed rather than timing out", async t => {
  const arrived = Promise.withResolvers();
  const client = await withPeer(t, () => arrived.resolve());
  const result = assert.rejects(client.capabilities(), { code: "ERR_CLIENT_CLOSED" });
  await arrived.promise;
  await client.close();
  await result;
});
