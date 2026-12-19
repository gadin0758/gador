import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { createKnowledgeTool } from "../../clients/mcp-server/knowledge.mjs";

function fixture(t) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(),"gador-notes-"));
  t.after(() => fs.rmSync(root,{force:true,recursive:true}));
  for (const n of ["AI","金融","使用指南","收件箱"]) fs.mkdirSync(path.join(root,n));
  fs.symlinkSync(os.tmpdir(),path.join(root,"out"));
  let url = "https://news.test/report?private=hidden";
  const client = {
    async call(name, args) {
      if(name==="page.list") return {pages:[{pageId:"p",spaceId:"s",assignedAgentId:"agent",url}]};
      if(name==="space.list") return {spaces:[{spaceId:"s",writePolicy:"full",controlState:"AGENT_RUNNING"}]};
      assert.equal(args.requireAssigned,true);
      return {builtinReadOnly:true,url,elements:[]};
    },
    async sendCdp(){return {frameTree:{frame:{id:"f",loaderId:"doc",url}}};}
  };
  const doc = {title:"测试 / ../年度报告", text:"经核对，营业收入为 123 万元。".repeat(15)+"\n![[private]]\n<script>abc</script>",author:"来源",date:"2025-10-10",method:"trafilatura",source:"https://news.test/report"};
  const tool = createKnowledgeTool({root,read:async()=>doc});
  const invoke = (args,on=client)=>tool.invoke(on,{pageId:"p",...args});
  const review = ()=>invoke({action:"review"});
  const details = {action:"save",collection:"金融",kind:"reference",summary:"报告给出年度经营数据，可用于核对营业收入。",points:["营业收入为 123 万元"],tags:["财务报告"],reason:"数据有原始来源，适合长期核对。"};
  return {client,root,review,invoke,details,doc,change:()=>{url="https://news.test/login";}};
}
test("AI reviews before writing and saves by topic with provenance, no active page markup, deduplicated across collections", async t=>{
  const {review,invoke,details,root,client}=fixture(t);
  const a=await review();
  assert.deepEqual(a.collections.sort(),["AI","金融"]);
  assert.equal(fs.readdirSync(path.join(root,"金融")).length,0);
  await assert.rejects(invoke({...details,reviewId:a.reviewId},{...client}));
  for(const collection of ["../","使用指南","out"]) await assert.rejects(invoke({...details,reviewId:a.reviewId,collection}));
  const saved=await invoke({...details,reviewId:a.reviewId});
  const file=path.join(root,saved.relativePath);
  assert.equal(path.dirname(file),path.join(root,"金融"));
  assert.equal(fs.statSync(file).mode & 0o777,0o600);
  const md=fs.readFileSync(file,"utf8");
  assert.match(md,/123 万元/);
  assert.match(md,/AI 提炼/);
  assert.match(md,/https:\/\/news.test\/report/);
  assert.doesNotMatch(md,/private=hidden|<script>|!\[\[private\]\]/);
  fs.appendFileSync(file,"我的批注");
  const second=await review();
  const duplicate=await invoke({...details,collection:"AI",reviewId:second.reviewId});
  assert.equal(duplicate.status,"duplicate");
  assert.ok(fs.readFileSync(file,"utf8").endsWith("我的批注"));
  assert.equal(fs.readdirSync(path.join(root,"AI")).length,0);
});
test("AI can skip or defer to inbox, rejects stale reviews, sensitive pages, missing rationale and unreviewed writes",async t=>{
  const {review,invoke,details,root,doc,change}=fixture(t);
  await assert.rejects(invoke(details));
  const a=await review();
  await assert.rejects(invoke({...details,reason:"",reviewId:a.reviewId}));
  assert.equal((await invoke({action:"skip",reviewId:a.reviewId,reason:"临时资料"})).status,"skipped");
  await assert.rejects(invoke({...details,reviewId:a.reviewId}));
  const b=await review();
  doc.text += "updated";
  await assert.rejects(invoke({...details,reviewId:b.reviewId}));
  const c=await review();
  const saved=await invoke({...details,reviewId:c.reviewId,action:"inbox"});
  assert.equal(path.dirname(saved.relativePath),"收件箱");
  assert.equal(fs.readdirSync(path.join(root,"金融")).length,0);
  const d=await review();
  change();
  await assert.rejects(invoke({...details,reviewId:d.reviewId}));
  await assert.rejects(review());
});

test("a disconnect, manual takeover or released lease invalidates a pending AI review", async t => {
  const {client,review,invoke,details,root}=fixture(t);
  const { EventEmitter } = await import("node:events");
  const bus = new EventEmitter();
  client.on = bus.on.bind(bus);
  for (const event of ["close","takeover.changed","agent.leaseReleased","space.loginCompleted","page.closed"]) {
    const { reviewId } = await review();
    if (event === "close") bus.emit("close");
    else bus.emit("event", {event, params:{pageId:"p",spaceId:"s"}});
    await assert.rejects(invoke({...details,reviewId}),/Review/);
  }
  assert.equal(bus.listenerCount("close"),1);
  assert.equal(bus.listenerCount("event"),1);
  assert.deepEqual(fs.readdirSync(path.join(root,"金融")),[]);
  const next=await review();
  assert.equal((await invoke({...details,reviewId:next.reviewId})).status,"saved");
});

test("AI review cannot span a control handoff or a table layout change", async t => {
  const {client,review,invoke,details,doc}=fixture(t);
  const { EventEmitter } = await import("node:events");
  const bus = new EventEmitter();
  client.on = bus.on.bind(bus);
  const inFlight=review();
  bus.emit("event",{event:"takeover.changed"});
  await assert.rejects(inFlight,/Review/);
  const {reviewId}=await review();
  doc.mergedCells=true;
  await assert.rejects(invoke({...details,reviewId}),/Article changed/);
});

test("the current agent distinguishes a financial report from a tutorial about the same companies", async t=>{
  const {review,invoke,details,doc,root}=fixture(t);
  doc.title="腾讯业务及 AI 投入（虚构财报）";
  const first=await review();
  const report=await invoke({...details,kind:"financial_report",tags:["腾讯","财报"],
    reviewId:first.reviewId,reason:"核心内容是经营业绩。"});
  assert.equal(path.dirname(report.relativePath),"金融");
  const body=fs.readFileSync(path.join(root,report.relativePath),"utf8");
  assert.match(body,/资料类型为财务报告/);
  assert.match(body,/tags:\n  - "腾讯"\n  - "财报"/);
  doc.title="用腾讯财报训练文本分类器（示例）";
  doc.text="教程演示训练、验证和评估的步骤。";
  const second=await review();
  const guide=await invoke({...details,kind:"tutorial",collection:"AI",tags:["文本分类"],
    reviewId:second.reviewId,summary:"模型训练示例。",points:["区分训练和验证集。"],reason:"讲解文本分类。"});
  assert.equal(path.dirname(guide.relativePath),"AI");
  assert.equal(fs.readdirSync(path.join(root,"金融")).length,1);
});

test("a decision must use a topic offered during review and still available when publishing",async t=>{
  const {review,invoke,details,root}=fixture(t);
  const a=await review();
  fs.mkdirSync(path.join(root,"新专题"));
  await assert.rejects(invoke({...details,reviewId:a.reviewId,collection:"新专题"}));
  fs.rmdirSync(path.join(root,"金融"));
  await assert.rejects(invoke({...details,reviewId:a.reviewId}));
  assert.equal(fs.existsSync(path.join(root,"金融")),false);
  assert.equal((await invoke({...details,action:"inbox",reviewId:a.reviewId})).collection,"收件箱");
});

test("events for other pages and spaces do not discard the active page's review",async t=>{
  const {client,review,invoke,details}=fixture(t);
  const {EventEmitter}=await import("node:events");
  const bus=new EventEmitter();
  client.on=bus.on.bind(bus);
  const reading=review();
  bus.emit("event",{event:"page.closed",params:{pageId:"other"}});
  const {reviewId}=await reading;
  for (const event of ["page.closed","agent.leaseReleased"])
    bus.emit("event",{event,params:{pageId:"other",spaceId:"s"}});
  for (const event of ["takeover.changed","space.loginCompleted"])
    bus.emit("event",{event,params:{spaceId:"other"}});
  assert.equal((await invoke({...details,reviewId})).status,"saved");
  const next=await review();
  bus.emit("event",{event:"takeover.changed",params:{spaceId:"s",pageId:"other"}});
  await assert.rejects(invoke({...details,reviewId:next.reviewId}),/Review/);
});

test("a local client disconnect invalidates a review even if agent and document IDs are reused",async t=>{
  const {client:page,doc,root,details}=fixture(t);
  const {AgentKernelClient,FrameDecoder,encodeFrame}=await import("../../clients/protocol/index.mjs");
  const {createServer}=await import("node:net");
  const {once}=await import("node:events");
  const socketPath=path.join(root,"test.sock");
  const server=createServer(peer=>{
    const decoder=new FrameDecoder();
    peer.on("data",async bytes=>{
      for (const {id,method,params} of decoder.push(bytes)) {
        const result=method==="agent.capabilities" ? {features:["owner-only-page-events"]} :
          method==="cdp.send" ? await page.sendCdp() : await page.call(method,params);
        peer.write(encodeFrame({id,result}));
      }
    });
  });
  const client=new AgentKernelClient({socketPath,timeoutMs:1500});
  t.after(async()=>{await client.close(); server.close();});
  const ready=once(server,"listening");
  server.listen(socketPath);
  await ready;
  const tool=createKnowledgeTool({root,read:async()=>doc});
  await client.connect();
  const {reviewId}=await tool.invoke(client,{pageId:"p",action:"review"});
  await client.close();
  await client.connect();
  await assert.rejects(tool.invoke(client,{pageId:"p",...details,reviewId}),/Review/);
});

test("trailing blank lines do not duplicate a note, while a revised figure makes a new version",async t=>{
  const {review,invoke,details,doc,root}=fixture(t);
  const first=await review();
  await invoke({...details,reviewId:first.reviewId});
  doc.text+=" \n\n";
  const again=await review();
  assert.equal(again.duplicate,true);
  assert.equal((await invoke({...details,reviewId:again.reviewId})).status,"duplicate");
  doc.text=doc.text.replaceAll("123 万元","124 万元");
  const next=await review();
  assert.equal(next.duplicate,false);
  assert.equal((await invoke({...details,reviewId:next.reviewId,points:["营业收入为 124 万元"]})).status,"saved");
  assert.equal(fs.readdirSync(path.join(root,"金融")).length,2);
});

test("changed content during archiving cannot publish an unreviewed attachment",async t=>{
  const {client,doc,root,details}=fixture(t);
  const tool=createKnowledgeTool({root,read:async()=>doc,archive:async()=>{
    doc.text+="物价已经更新";
    return {source:doc.source,content:"<html>updated</html>"};
  }});
  const {reviewId}=await tool.invoke(client,{pageId:"p",action:"review"});
  await assert.rejects(tool.invoke(client,{...details,pageId:"p",reviewId,includeArchive:true}),/Article changed/);
  assert.deepEqual(fs.readdirSync(path.join(root,"金融")),[]);
});

test("an interrupted attachment write leaves neither a note nor a partial HTML file",async t=>{
  const {client,doc,root,details}=fixture(t);
  const tool=createKnowledgeTool({root,read:async()=>doc,archive:async()=>({source:doc.source,content:"<html>ok</html>"})});
  const {reviewId}=await tool.invoke(client,{pageId:"p",action:"review"});
  const write=fs.writeFileSync;
  const fail=t.mock.method(fs,"writeFileSync",function(file,data,options){
    if (typeof file==="string" && file.startsWith(root+path.sep) && Buffer.isBuffer(data)) {
      write(file,data.subarray(0,4),options);
      throw Object.assign(new Error("simulated short write"),{code:"ENOSPC"});
    }
    return write(file,data,options);
  });
  await assert.rejects(tool.invoke(client,{...details,pageId:"p",reviewId,includeArchive:true}),/simulated short write/);
  fail.mock.restore();
  assert.ok(!fs.readdirSync(root).some(name=>name.endsWith(".lock")));
  assert.deepEqual(fs.readdirSync(path.join(root,"金融")),["附件"]);
  assert.deepEqual(fs.readdirSync(path.join(root,"金融","附件")),[]);
});

test("revoking a review during capture drops the attachment and the pending write",async t=>{
  const {client,doc,root,details}=fixture(t);
  const started=Promise.withResolvers(), ready=Promise.withResolvers();
  const tool=createKnowledgeTool({root,read:async()=>doc,archive:async()=>{
    started.resolve();
    await ready.promise;
    return {source:doc.source,content:"<html>cancelled</html>"};
  }});
  const {reviewId}=await tool.invoke(client,{pageId:"p",action:"review"});
  const saving=tool.invoke(client,{...details,pageId:"p",reviewId,includeArchive:true});
  await started.promise;
  await tool.invoke(client,{pageId:"p",reviewId,action:"skip",reason:"取消保存"});
  ready.resolve();
  await assert.rejects(saving,/Review expired/);
  assert.deepEqual(fs.readdirSync(path.join(root,"金融")),[]);
});

test("two agents submitting different classifications publish a single note and attachment",async t=>{
  const {client,doc,root,details}=fixture(t);
  const tool=createKnowledgeTool({root,read:async()=>doc,
    archive:async()=>({source:doc.source,content:"<html>fixture</html>"})});
  const agents=[client,{...client}];
  const results=await Promise.all(agents.map(async (agent,i)=>{
    const {reviewId}=await tool.invoke(agent,{pageId:"p",action:"review"});
    return tool.invoke(agent,{...details,pageId:"p",reviewId,collection:i?"AI":"金融",includeArchive:true});
  }));
  assert.deepEqual(results.map(r=>r.status).sort(),["duplicate","saved"]);
  assert.equal(results[0].relativePath,results[1].relativePath);
  const entries=["AI","金融"].flatMap(name=>fs.readdirSync(path.join(root,name),{recursive:true}));
  assert.equal(entries.filter(name=>name.endsWith(".md")).length,1);
  assert.equal(entries.filter(name=>name.endsWith(".html")).length,1);
});

test("an unrelated space event during the initial ownership check does not cancel the review",async t=>{
  const {client,review,invoke,details}=fixture(t);
  const {EventEmitter}=await import("node:events");
  const bus=new EventEmitter();
  client.on=bus.on.bind(bus);
  for(const event of ["takeover.changed","space.loginCompleted"]) {
    const before=review();
    bus.emit("event",{event,params:{spaceId:"other"}});
    const {reviewId}=await before;
    await invoke({action:"skip",reviewId,reason:"模拟放弃"});
    const same=review();
    bus.emit("event",{event,params:{spaceId:"s"}});
    await assert.rejects(same,/Review/);
  }
});

test("a revised tail beyond the display limit invalidates the review and becomes a new revision",async t=>{
  const {review,invoke,details,doc,root}=fixture(t);
  doc.truncated=true;
  doc.text="甲".repeat(20000);
  doc.contentDigest="a".repeat(64);
  const old=await review();
  const original=await invoke({...details,reviewId:old.reviewId});
  const pending=await review();
  assert.ok(pending.duplicate);
  doc.contentDigest="b".repeat(64);
  await assert.rejects(invoke({...details,reviewId:pending.reviewId}),/Article changed/);
  const next=await review();
  assert.equal(next.duplicate,false);
  const revised=await invoke({...details,reviewId:next.reviewId});
  assert.notEqual(revised.relativePath,original.relativePath);
  assert.equal(fs.readdirSync(path.join(root,"金融")).length,2);
});

test("an incomplete projection cannot be approved or saved as a verified article",async t=>{
  const {review,invoke,details,doc,root}=fixture(t);
  const first=await review();
  doc.incomplete=true;
  doc.truncated=true;
  await assert.rejects(invoke({...details,reviewId:first.reviewId}));
  await assert.rejects(review(),/incomplete/i);
  delete doc.incomplete;
  await assert.rejects(review(),/incomplete/i);
  assert.deepEqual(fs.readdirSync(path.join(root,"金融")),[]);
});

test("the attachment receives only the approved excerpt and a simplified reference is marked",async t=>{
  const {doc,client,root,details}=fixture(t);
  doc.sourceSimplified=true;
  const tool=createKnowledgeTool({root,read:async()=>doc,archive:async(c,args,approved)=>{
    assert.deepEqual(approved,doc);
    return {source:approved.source,content:"<html>reviewed text only</html>"};
  }});
  const {reviewId}=await tool.invoke(client,{pageId:"p",action:"review"});
  const saved=await tool.invoke(client,{pageId:"p",reviewId,...details,includeArchive:true});
  const note=fs.readFileSync(path.join(root,saved.relativePath),"utf8");
  assert.match(note,/来源链接已简化/);
  assert.match(note,/审阅摘录/);
});

test("new full-content reviews recognize pre-upgrade short notes", async t => {
  const {review,invoke,details,doc}=fixture(t);
  const original=await invoke({...details,reviewId:(await review()).reviewId});
  doc.contentDigest="e".repeat(64);
  const next=await review();
  assert.equal(next.duplicate,true);
  const saved=await invoke({...details,reviewId:next.reviewId});
  assert.equal(saved.status,"duplicate");
  assert.equal(saved.relativePath,original.relativePath);
});
