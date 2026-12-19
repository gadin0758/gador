import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { createHash } from "node:crypto";
import { archiveTool, saveOffline } from "../../clients/mcp-server/archive.mjs";
import { renderArchive, readBundle } from "../../clients/mcp-server/archive-render.mjs";

const args = { pageId: "p", confirm: true };
const content = "<!doctype html><html><head></head><body>Fixture</body></html>";
const project = () => ({
  title: "Fixture",
  rows: [[-1, "p", 0], [0, "#text", "Fixture"]],
  styles: [[]],
  skippedImages: 0,
});
function fixture() {
  return {
    doc: "d", url: "https://site.test/article?session=PRIVATE", calls: 0, policy: "full",
    async call(method) {
      if (method === "page.list")
        return { pages: [{ pageId: "p", spaceId: "s", assignedAgentId: "a", url: this.url }] };
      if (method === "space.list")
        return { spaces: [{ spaceId: "s", controlState: "AGENT_RUNNING", writePolicy: this.policy }] };
      assert.equal(method, "page.snapshot");
      return { url: this.url, builtinReadOnly: true, elements: [] };
    },
    async sendCdp(pageId, method) {
      assert.equal(pageId, "p");
      if (method === "Page.getFrameTree")
        return { frameTree: { frame: { id: "f", loaderId: this.doc, url: this.url } } };
      assert.equal(method, "Runtime.evaluate");
      this.calls++;
      return { result: { value: this.data || project() } };
    },
  };
}

async function workspace(t) {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), "gador-archive-test-"));
  const old = process.env.GADOR_ARCHIVE_DIR;
  process.env.GADOR_ARCHIVE_DIR = dir;
  t.after(async () => {
    if (old === undefined) delete process.env.GADOR_ARCHIVE_DIR;
    else process.env.GADOR_ARCHIVE_DIR = old;
    await fs.rm(dir, { recursive: true, force: true });
  });
  return dir;
}

test("archive requires explicit confirmation, a safe page and a host-controlled path", async t => {
  await workspace(t);
  const c = fixture();
  for (const input of [{ pageId: "p" }, { ...args, confirm: "true" },
    { ...args, path: "/tmp/other" }, { ...args, filename: "../other" }])
    await assert.rejects(() => archiveTool.invoke(c, input));
  c.url = "https://site.test/oauth2/authorize";
  await assert.rejects(() => archiveTool.invoke(c, args));
  for (const url of [
    "https://dash.cloudflare.com/tenant/home",
    "https://app.test/#/dashboard",
    "https://example.test/account/settings",
    "https://mail.google.com/mail/u/0/",
  ]) {
    c.url = url;
    await assert.rejects(() => saveOffline(c, args, async () => ({ content })), /private|account|sensitive/i);
  }
  c.url = "https://site.test/article";
  c.policy = "read_only";
  await assert.rejects(() => archiveTool.invoke(c, args));
  assert.equal(c.calls, 0);
});

test("archive rejects changed documents, sensitive or oversized projections and failed renders", async t => {
  const dir = await workspace(t);
  const c = fixture();
  await assert.rejects(() => saveOffline(c, args, async () => {
    c.doc = "new";
    return { content, images: 0, skippedImages: 0 };
  }));
  for (const data of [{ ...project(), rows: [[-1, "body", 0]] }, { sensitive: true }, { limit: true }, { ...project(), title: "x".repeat(8500000) }]) {
    c.data = data;
    await assert.rejects(() => saveOffline(c, args, async () => ({ content })));
  }
  c.data = project();
  await assert.rejects(() => saveOffline(c, args, async () => { throw Error("render failed"); }));
  assert.deepEqual(await fs.readdir(dir), []);
});

test("archive writes only a unique private file, exposes a digest and omits URL secrets", async t => {
  const dir = await workspace(t);
  const c = fixture();
  const render = async () => ({ content, images: 0, skippedImages: 0 });
  const a = await saveOffline(c, args, render);
  const b = await saveOffline(c, args, render);
  assert.notEqual(a.path, b.path);
  assert.equal(path.dirname(a.path), dir);
  assert.equal((await fs.stat(a.path)).mode & 0o777, 0o600);
  const bytes = await fs.readFile(a.path);
  assert.equal(a.bytes, bytes.length);
  assert.equal(a.sha256, createHash("sha256").update(bytes).digest("hex"));
  assert.equal(a.method, "singlefile");
  assert.doesNotMatch(JSON.stringify(a), /PRIVATE/);
  assert.equal(a.source, "https://site.test/article");
  const linked = path.join(dir, "linked");
  await fs.symlink(dir, linked);
  process.env.GADOR_ARCHIVE_DIR = linked;
  await assert.rejects(() => saveOffline(c, args, render));
});

test("archive rejects a modified SingleFile bundle before starting a renderer", async t => {
  const dir = await workspace(t);
  const bundle = path.join(dir, "untrusted.js");
  await fs.writeFile(bundle, "throw new Error('untrusted');");
  await assert.rejects(() => readBundle(bundle), /integrity/);
});

if (process.env.GADOR_ARCHIVE_E2E === "1") {
  test("SingleFile offline renderer preserves static styles, image and text with a strict CSP", async () => {
    const input = project();
    input.styles = [[["color", "rgb(174, 16, 32)"]]];
    input.rows.push([-1, "img", 0, { src: "data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVQIW2P4z8DwHwAFAAH/VscvDQAAAABJRU5ErkJggg==", alt: "Picture" }]);
    input.rows.push([0, "#text", "<script>window.test = true</script>"]);
    const result = await renderArchive(input);
    assert.match(result.content, /Fixture/);
    assert.match(result.content, /174,\s*16,\s*32|#ae1020/i);
    assert.match(result.content, /data:image\/png;base64,/i);
    assert.match(result.content, /Content-Security-Policy/i);
    assert.doesNotMatch(result.content, /<script\b|<iframe\b|<input\b/i);
    assert.equal(result.images, 1);
  });
}

test("capturing a knowledge attachment produces no standalone download",async t=>{
  const dir=await workspace(t);
  const {captureOffline}=await import("../../clients/mcp-server/archive.mjs");
  const result=await captureOffline(fixture(),args,async()=>({content,images:0,skippedImages:0}));
  assert.equal(result.content,content);
  assert.equal(result.source,"https://site.test/article");
  assert.deepEqual(await fs.readdir(dir),[]);
});
