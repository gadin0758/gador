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
