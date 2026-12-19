import test from "node:test";
import assert from "node:assert/strict";
import { beginInspection, finishInspection } from "../../clients/mcp-server/page-inspection.mjs";

test("inspection is limited to assigned full-control pages and checks handoff again", async () => {
  let url = "https://news.test/report?private=hidden", owner = "agent", policy = "full", loader = "l";
  const c = {
    async call(name, params) {
      if (name === "page.list") return { pages: [{ pageId:"p", assignedAgentId:owner, spaceId:"s", url }] };
      if (name === "space.list") return { spaces: [{ spaceId:"s", controlState:"AGENT_RUNNING", writePolicy:policy }] };
      assert.equal(name, "page.snapshot");
      assert.equal(params.requireAssigned, true);
      return { builtinReadOnly:true, url, elements:[] };
    },
    async sendCdp() { return { frameTree:{ frame:{ id:"f", loaderId:loader, url } } }; },
  };
  const first = await beginInspection(c, "p");
  assert.equal(first.source,"https://news.test/report");
  loader = "new";
  await assert.rejects(finishInspection(c,"p",first));
  owner = "";
  await assert.rejects(beginInspection(c,"p"));
  owner = "agent";
  for (policy of ["read_only", "confirm", undefined]) await assert.rejects(beginInspection(c,"p"));
  policy = "full";
  for (url of ["https://accounts.google.com/", "https://site.test/oauth/consent", "https://site.test/#access_token=x", "https://site.test/checkout", "https://dash.cloudflare.com/home", "https://app.test/#/dashboard"]) await assert.rejects(beginInspection(c,"p"));
});

test("public article references keep a single plain document identifier and drop private or ambiguous fields", async () => {
  let url;
  const client = {
    async call(method) {
      if(method === "page.list") return {pages:[{pageId:"p",spaceId:"s",assignedAgentId:"owner",url}]};
      if(method === "space.list") return {spaces:[{spaceId:"s",controlState:"AGENT_RUNNING",writePolicy:"full"}]};
      return {url,builtinReadOnly:true,elements:[]};
    },
    async sendCdp() { return {frameTree:{frame:{id:"f",loaderId:"d",url}}}; },
  };
  const base="https://news.test/article";
  for (const [tail,kept,simplified] of [
    ["","",false],
    ["?id=sample-42","?id=sample-42",false],
    ["?articleId=1927&session=PRIVATE#draft","?articleId=1927",true],
    ["?token=PRIVATE&doc_id=31","?doc_id=31",true],
    ["?id=9&id=10","",true],
    ["?id=1&ID=2","",true],
    ["?id=9&articleId=10","",true],
    ["?id=PRIVATE","",true],
    ["?id=1234567890123456789012","",true],
    ["?id=https%3A%2F%2Fother.test%2F","",true],
    ["?user_id=88&email=PRIVATE#avatar","",true],
  ]) {
    url=base+tail;
    const ctx=await beginInspection(client,"p");
    assert.equal(ctx.source,base);
    assert.equal(ctx.articleSource,base+kept);
    assert.equal(ctx.sourceSimplified,simplified);
    assert.doesNotMatch(JSON.stringify(ctx),/PRIVATE/);
  }
  url=base+"?id=42&code=PRIVATE";
  await assert.rejects(beginInspection(client,"p"));
});
