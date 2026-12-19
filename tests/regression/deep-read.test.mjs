import assert from "node:assert/strict";
import test from "node:test";
import { deepReadTool } from "../../clients/mcp-server/deep-read.mjs";

const sentence = "营业收入按人民币万元计量，与去年同期相比温和增长。";
const table = [["项目", "金额（万元）"], ["营业收入", "123.45"]];
const read = (client, opts = {}) =>
  deepReadTool.invoke(client, { pageId: "p", ...opts });

function fixture() {
  const c = {
    policy: "full",
    doc: "d",
    calls: 0,
    url: "https://example.test/report?session=PRIVATE",
    projection: {
      title: "季度报告",
      author: "夏月",
      date: "2025-11-23T08:00:00+08:00",
      blocks: [["h1", "季度报告"], ["p", sentence.repeat(20)], ["table", table]],
    },
    async call(method) {
      if (method === "page.list")
        return { pages: [{ pageId: "p", spaceId: "s", assignedAgentId: "a", url: c.url }] };
      if (method === "space.list")
        return { spaces: [{ spaceId: "s", controlState: "AGENT_RUNNING", writePolicy: c.policy }] };
      assert.equal(method, "page.snapshot");
      return { builtinReadOnly: true, url: c.url, title: "季度报告", elements: [], textExcerpt: sentence };
    },
    async sendCdp(_, method, params) {
      if (method === "Page.getFrameTree")
        return { frameTree: { frame: { id: "f", loaderId: c.doc, url: c.url } } };
      assert.equal(method, "Runtime.evaluate");
      c.calls++;
      if (c.navigate) c.doc = "next";
      assert.match(params.expression, /projectArticle/);
      return { result: { value: c.projection } };
    },
  };
  return c;
}

function withInterpreter(t, bin) {
  const old = process.env.GADOR_TRAFILATURA_PYTHON;
  process.env.GADOR_TRAFILATURA_PYTHON = bin;
  t.after(() => {
    if (old === undefined) delete process.env.GADOR_TRAFILATURA_PYTHON;
    else process.env.GADOR_TRAFILATURA_PYTHON = old;
  });
}

test("deep reader enforces limits and never falls back on permission or identity errors", async (t) => {
  withInterpreter(t, "/nonexistent/gador-optional/bin/python");
  for (const options of [
    { url: "https://example.test/login" },
    { policy: "read_only" },
    { policy: "confirm" },
    { navigate: true },
    { projection: { sensitive: true } },
  ]) {
    const client = Object.assign(fixture(), options);
    await assert.rejects(() => read(client));
    assert.equal(client.calls, options.navigate || options.projection ? 1 : 0);
  }
  for (const maxChars of [0, 199, "8000", 20001]) {
    const c = fixture();
    await assert.rejects(() => read(c, { maxChars }));
    assert.equal(c.calls, 0);
  }
});

test("deep reader labels an unavailable optional runtime and does not leak page state", async (t) => {
  withInterpreter(t, "/nonexistent/gador-optional/bin/python");
  const client = fixture();
  const result = await read(client);
  assert.equal(client.calls, 1, "fallback must not evaluate the page again");
  assert.match(result.method, /^(readability|visible_text)$/);
  assert.equal(result.author, "夏月");
  assert.deepEqual(result.tables, [table]);
  assert.equal(result.fallbackReason, "trafilatura_unavailable");
  assert.ok(result.untrusted);
  assert.match(result.text, /营业收入/);
  assert.doesNotMatch(JSON.stringify(result), /PRIVATE|nonexistent/);
});

test("deep reader only forwards known text and table fields to the offline extractor", async () => {
  const c = fixture();
  c.projection.blocks.push(["script", "SECRET"]);
  await assert.rejects(() => read(c));
  assert.equal(c.calls, 1);
});

test("deep reader keeps Chinese units, metadata and table cells under the configured runtime", async () => {
  const result = await read(fixture(), { maxChars: 200 });
  if (!process.env.GADOR_TRAFILATURA_PYTHON && result.method !== "trafilatura") {
    assert.equal(result.fallbackReason, "trafilatura_unavailable");
    return;
  }
  assert.equal(result.method, "trafilatura");
  assert.match(result.title, /季度报告/);
  assert.equal(result.author, "夏月");
  assert.equal(result.date, "2025-11-23");
  assert.deepEqual(result.tables, [table]);
  assert.match(result.text, /营业收入/);
  assert.equal(result.truncated, true);
  assert.equal(result.text.length, 200);
  assert.equal(result.untrusted, true);
  assert.doesNotMatch(JSON.stringify(result), /PRIVATE/);
});

test("deep reader marks merged cells and drops oversize tables as a unit", async (t) => {
  withInterpreter(t, "/nonexistent/gador-optional/bin/python");
  const c = fixture();
  c.projection.mergedCells = true;
  c.projection.blocks.push(["table", [["表头"], ["金额".repeat(150)]]]);
  const result = await read(c, { maxChars: 200 });
  assert.deepEqual(result.tables, [table]);
  assert.equal(result.truncated, true);
  assert.equal(result.mergedCells, true);
});
