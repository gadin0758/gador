// Isolated real-engine integration lab. Only .test sites and loopback fixtures.
import assert from "node:assert/strict";
import { spawn, execFileSync } from "node:child_process";
import { once } from "node:events";
import { createHash, X509Certificate } from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import os from "node:os";
import { fileURLToPath, pathToFileURL } from "node:url";
import { createInterface } from "node:readline";
import { setTimeout as delay } from "node:timers/promises";
import { AgentKernelClient } from "../../clients/protocol/client.mjs";

const root = fileURLToPath(new URL("../../", import.meta.url));
const engine =
  process.env.GADOR_BIN ||
  path.join(os.homedir(), ".local/share/gador/lib/gador-engine/gador-bin");
const toolsRoot = process.env.GADOR_TEST_CLIENT_ROOT || root;
const { CORE_MCP_TOOLS } = await import(
  pathToFileURL(path.join(toolsRoot, "clients/mcp-server/tools.mjs"))
);
const { chromium } = await import(process.env.GADOR_PLAYWRIGHT || "playwright");
const wpt =
  process.env.GADOR_WPT_ROOT ||
  path.join(root, "sources/chromium-158.0.8127.36/third_party/wpt_tools/wpt");
const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "gador-lab-"));
const socketPath = path.join(tmp, "ctl.sock");
const output =
  process.env.GADOR_LAB_OUT ||
  fs.mkdtempSync(path.join(os.tmpdir(), "gador-results-"));
fs.mkdirSync(output, { recursive: true, mode: 0o700 });
const report = { login: [], samples: [] };
let server, browser, client;
const invoke = (name, args) =>
  CORE_MCP_TOOLS.find((t) => t.name === name).invoke(client, args);
const bytes = (obj) => Buffer.byteLength(JSON.stringify(obj));

async function testLogin(page, app, scenario) {
  await page.goto(app + "/login?case=" + scenario);
  if (scenario === "same") {
    await page.click("#open");
    await page.click("#finish");
    await page.waitForURL("**/callback?*");
    assert.equal(await page.locator("output").textContent(), "ok");
  } else {
    const [popup] = await Promise.all([
      page.context().waitForEvent("page"),
      page.click("#open"),
    ]);
    await popup.waitForSelector("#finish");
    assert.equal(await popup.locator("#gador-ai-light-host").count(), 0);
    if (scenario === "close") await popup.close();
    else if (scenario === "coop") {
      assert.equal(await popup.evaluate(() => window.opener === null), true);
      await popup.close();
    } else {
      await Promise.all([popup.waitForEvent("close"), popup.click("#finish")]);
    }
    const expected = {
      ok: "ok",
      deny: "cancelled",
      wrong: "state-mismatch",
      missing: "no-session",
      coop: "pending",
      close: "pending",
    };
    await page.waitForFunction(
      (value) => document.querySelector("output").textContent === value,
      expected[scenario],
    );
  }
  report.login.push(scenario);
  console.log("login passed", scenario);
}

// Optional external provider. Never accept a remote issuer or send real credentials.
async function mockLogin(page, app) {
  const issuer = process.env.GADOR_MOCK_ISSUER;
  if (!issuer) {
    report.mockOAuth = "not configured";
    return;
  }
  const base = new URL(issuer);
  assert.ok(
    base.protocol === "http:" &&
      base.hostname === "127.0.0.1" &&
      !base.username &&
      !base.password,
  );
  const response = await fetch(issuer + "/.well-known/openid-configuration", {
    redirect: "error",
    signal: AbortSignal.timeout(5000),
  });
  assert.ok(response.ok);
  const auth = new URL((await response.json()).authorization_endpoint);
  assert.equal(auth.origin, base.origin);
  auth.search = new URLSearchParams({
    client_id: "gador-lab",
    response_type: "code",
    scope: "openid",
    redirect_uri: app + "/callback",
    state: "test-only",
    nonce: "test-only",
  });
  await page.goto(app + "/login");
  await page.goto(auth.href);
  if (new URL(page.url()).origin === base.origin) {
    assert.match(await page.title(), /mock-oauth2-server/);
    const form = page.locator("form").first();
    const name = form.locator("input[name=username],input[type=text]").first();
    if (await name.count()) await name.fill("synthetic-user");
    await form.evaluate((node) => node.requestSubmit());
  }
  await page.waitForURL(app + "/callback?*");
  assert.equal(await page.locator("output").textContent(), "ok");
  report.mockOAuth = "authorization code redirect passed";
}

// The same test origin must identify two private spaces independently.
async function testPrivateSessions(app) {
  const spaces = [];
  async function check(spaceId, action, expected) {
    const { pageId } = await client.openPage({
      spaceId,
      url: app + "/fixture-session/" + action,
    });
    for (let n = 0; n < 60; n++) {
      const { title } = await client.call("page.snapshot", { pageId });
      if (title?.startsWith("Fixture: ")) {
        assert.equal(title, "Fixture: " + expected);
        return;
      }
      await delay(50);
    }
    assert.fail("No response from synthetic session fixture");
  }
  try {
    for (const name of ["A", "B"]) {
      const { spaceId } = await client.createSpace({
        name: "Fixture " + name,
        authMode: "private",
      });
      spaces.push(spaceId);
      await check(spaceId, "status", "empty");
      await check(spaceId, name, name);
    }
    await check(spaces[0], "status", "A");
    await check(spaces[1], "status", "B");
    await check(spaces[0], "clear", "empty");
    await check(spaces[0], "status", "empty");
    await check(spaces[1], "status", "B");
    report.privateSessions = "independent sign-in and sign-out passed";
  } finally {
    for (const id of spaces) await client.closeSpace(id);
  }
}

async function testWebTools(app, spaceId) {
  // Force a disposable vault and an archive folder, even when the host is configured.
  const root = path.join(tmp, "vault");
  for (const name of ["AI", "金融", "收件箱"]) fs.mkdirSync(path.join(root, name), { recursive: true });
  process.env.GADOR_KNOWLEDGE_DIR = root;
  process.env.GADOR_ARCHIVE_DIR = path.join(tmp, "archives");
  const { pageId } = await client.openPage({spaceId,url:app+"/research?id=sample-42&session=NEVER-SEND"});
  for (let i=0;i<80;i++) {
    if ((await client.call("page.snapshot",{pageId})).title==="Research") break;
    await delay(100);
  }
  const diagnostics = await invoke("browser_diagnose",{pageId,sampleMs:650});
  assert.equal(diagnostics.performance.navigationStatus,200);
  assert.ok(diagnostics.network.failures.some(r=>r.status===404));
  assert.ok(diagnostics.errors.script>0);
  assert.doesNotMatch(JSON.stringify(diagnostics),/NEVER-SEND/);
  console.log("web tools diagnostics passed");
  const basic=await invoke("browser_read_article",{pageId});
  assert.ok(basic.text.trim());
  assert.doesNotMatch(basic.text,/NEVER-SEND/);
  const review = await invoke("browser_knowledge",{pageId,action:"review"});
  const doc = review.article;
  assert.equal(doc.method,"trafilatura");
  assert.equal(doc.author,"夏月");
  assert.equal(doc.date,"2025-11-23");
  assert.deepEqual(doc.tables[0],[["项目","金额（万元）"],["营业收入","123.45"]]);
  assert.equal(doc.source,app+"/research?id=sample-42");
  assert.equal(doc.sourceSimplified,true);
  assert.doesNotMatch(JSON.stringify(doc),/NEVER-SEND|DEMO-READER-42/);
  assert.deepEqual(fs.readdirSync(path.join(root,"金融")),[]);
  await assert.rejects(()=>invoke("browser_save_offline",{pageId,confirm:false}));
  assert.ok(review.collections.includes("金融"));
  const decision={pageId,action:"save",collection:"金融",kind:"financial_report",
    summary:"这是一份虚构经营数据表，可用于练习核对金额单位。",points:["营业收入为 123.45 万元。"],
    reason:"有来源和带单位的数据表，归入金融。",tags:["财务分析"]};
  const note=await invoke("browser_knowledge",{...decision,reviewId:review.reviewId,includeArchive:true});
  assert.equal(note.status,"saved");
  const file=path.join(root,note.relativePath);
  const body=fs.readFileSync(file,"utf8");
  assert.match(body,/AI 提炼/);
  assert.match(body,/原表摘录/);
  assert.match(body,/资料类型为财务报告/);
  assert.equal(path.dirname(note.relativePath),"金融");
  assert.deepEqual(fs.readdirSync(path.join(root,"AI")),[]);
  assert.ok(!fs.existsSync(process.env.GADOR_ARCHIVE_DIR) ||
    fs.readdirSync(process.env.GADOR_ARCHIVE_DIR).length===0);
  assert.ok(body.includes(doc.source));
  assert.match(body,/来源链接已简化/);
  assert.doesNotMatch(body,/NEVER-SEND|DEMO-READER-42/);
  const attachment=path.join(path.dirname(file),note.attachment);
  const html=fs.readFileSync(attachment,"utf8");
  assert.match(html,/Content-Security-Policy/);
  assert.doesNotMatch(html,/NEVER-SEND|<script\b|<form\b|<input\b/i);
  assert.match(html,/123\.45/);
  assert.doesNotMatch(html,/DEMO-READER-42|data:image\//);
  assert.equal(fs.statSync(attachment).mode & 0o777,0o600);
  assert.equal(fs.readdirSync(path.dirname(attachment)).length,1);
  const next=await invoke("browser_knowledge",{pageId,action:"review"});
  assert.ok(next.duplicate);
  assert.equal((await invoke("browser_knowledge",{...decision,reviewId:next.reviewId})).status,"duplicate");
  const standalone=await invoke("browser_save_offline",{pageId,confirm:true});
  const fullPage=fs.readFileSync(standalone.path,"utf8");
  assert.match(fullPage,/data:image\/png;base64,/);
  assert.doesNotMatch(fullPage,/NEVER-SEND/);
  const login=await client.openPage({spaceId,url:app+"/login"});
  for (const tool of ["browser_diagnose","browser_read_deep","browser_save_offline","browser_knowledge"])
    await assert.rejects(()=>invoke(tool,{pageId:login.pageId,...(tool==="browser_save_offline"?{confirm:true}:tool==="browser_knowledge"?{action:"review"}:{})}));
  report.webTools={diagnostics:"404 and script errors",reader:doc.method,archive:"singlefile",notes:1,topic:note.collection,kind:decision.kind,attachments:1,standaloneCopies:0,explicitStandaloneImages:"preserved",duplicate:"blocked",sensitivePages:"blocked"};
}


async function testAssistant(app) {
  client = new AgentKernelClient({ socketPath });
  await client.connect();
  const caps = await client.capabilities();
  assert.ok(caps.protocolVersion);
  await client.registerAgent({ agentName: "GadorLab", clientType: "mcp" });
  const { spaceId } = await client.createSpace({
    name: "Temporary lab",
    authMode: "private",
  });
  const { pageId } = await client.openPage({
    spaceId,
    url: app + "/story?session=FAKE",
  });
  for (let i = 0; i < 100; i++) {
    if (
      (await client.call("page.snapshot", { pageId }).catch(() => ({})))
        .title === "Report"
    )
      break;
    await delay(100);
  }
  const a = await invoke("browser_observe", { pageId });
  assert.equal(a.elements[0]?.label, "More");
  assert.ok(a.elements[0].ref);
  assert.doesNotMatch(JSON.stringify(a), /FAKE|NEVER-EXPORT/);
  const b = await invoke("browser_observe", { pageId, since: a.snapshotId });
  assert.equal(b.kind, "delta");
  assert.equal(b.elements.length, 0);
  console.log("compact snapshot passed");
  const article = await invoke("browser_read_article", { pageId });
  assert.equal(article.method, "readability");
  assert.match(article.text, /123 万元/);
  assert.doesNotMatch(article.text, /EXCLUDE-|NEVER-EXPORT/);
  assert.ok(article.untrusted);
  assert.equal(
    (await client.call("page.snapshot", { pageId })).elements[0].text,
    "More",
  );
  console.log("article passed");
  await invoke("browser_click", { pageId, ref: a.elements[0].ref });
  const updated = await invoke("browser_observe", {
    pageId,
    since: b.snapshotId,
  });
  assert.equal(updated.elements[0].label, "Opened");
  await assert.rejects(() =>
    invoke("browser_click", { pageId, ref: a.elements[0].ref }),
  );
  assert.ok(bytes(updated) < bytes(a) / 2);
  report.assistant = {
    fullBytes: bytes(a),
    unchangedBytes: bytes(b),
    changedBytes: bytes(updated),
    reader: article.method,
    articleChars: article.text.length,
  };
  // The rear button has the same tag and rectangle as the front button.
  const { pageId: layered } = await client.openPage({
    spaceId,
    url: app + "/overlap",
  });
  for (let i = 0; i < 70; i++) {
    const { title } = await client.call("page.snapshot", { pageId: layered });
    if (title === "Overlap") break;
    await delay(80);
  }
  const controls = await invoke("browser_observe", { pageId: layered });
  assert.deepEqual(controls.elements.map((item) => item.label), ["Back", "Front"]);
  assert.equal(controls.elements[0].ref, undefined, "covered button has a ref");
  assert.ok(controls.elements[1].ref);
  await invoke("browser_click", { pageId: layered, ref: controls.elements[1].ref });
  const front = await client.call("page.snapshot", { pageId: layered });
  assert.equal(front.title, "Front");
  report.assistant.overlap = "only the front button was clickable by ref";
  if (process.env.GADOR_WEB_TOOLS === '1') await testWebTools(app, spaceId);
  await client.closeSpace(spaceId);
  await testPrivateSessions(app);
}

async function record(cdp) {
  const done = once(cdp, "Tracing.tracingComplete", {
    signal: AbortSignal.timeout(20000),
  });
  await cdp.send("Tracing.end");
  const [{ stream }] = await done;
  const file = path.join(output, "browser.pftrace");
  const fd = fs.openSync(file, "wx", 0o600);
  try {
    for (;;) {
      const { data, base64Encoded, eof } = await cdp.send("IO.read", {
        handle: stream,
      });
      fs.writeFileSync(
        fd,
        Buffer.from(data, base64Encoded ? "base64" : "utf8"),
      );
      if (eof) break;
    }
  } finally {
    fs.closeSync(fd);
    await cdp.send("IO.close", { handle: stream });
  }
  report.traceBytes = fs.statSync(file).size;
  assert.ok(report.traceBytes > 256);
  assert.equal(fs.readFileSync(file)[0], 0x0a);
}
async function sample(cdp, phase) {
  const { processInfo } = await cdp.send("SystemInfo.getProcessInfo");
  const byType = {};
  let measured = 0;
  for (const { type, id } of processInfo) {
    try {
      const value = Number(
        fs
          .readFileSync("/proc/" + id + "/smaps_rollup", "utf8")
          .match(/^Pss:\s+(\d+)/m)[1],
      );
      byType[type] = (byType[type] || 0) + value;
      measured++;
    } catch {
      /* process exited or access unavailable */
    }
  }
  report.samples.push({
    phase,
    processes: processInfo.length,
    measured,
    pssKiB: byType,
  });
}
try {
  const key = path.join(tmp, "key.pem"),
    cert = path.join(tmp, "cert.pem");
  execFileSync(
    "openssl",
    [
      "req",
      "-x509",
      "-newkey",
      "rsa:2048",
      "-nodes",
      "-days",
      "1",
      "-subj",
      "/CN=app.web-platform.test",
      "-addext",
      "subjectAltName=DNS:app.web-platform.test,DNS:idp.not-web-platform.test",
      "-keyout",
      key,
      "-out",
      cert,
    ],
    { stdio: "ignore" },
  );
  const pin = createHash("sha256")
    .update(
      new X509Certificate(fs.readFileSync(cert)).publicKey.export({
        type: "spki",
        format: "der",
      }),
    )
    .digest("base64");
  server = spawn(
    "python3",
    [
      "-B",
      path.join(root, "tests/integration/wpt-login.py"),
      wpt,
      key,
      cert,
      process.env.GADOR_WPT_CASES || path.join(root, "build/wpt-cases"),
    ],
    { cwd: tmp, stdio: ["pipe", "pipe", "inherit"] },
  );
  const lines = createInterface({ input: server.stdout });
  const [port] = await once(lines, "line", {
    signal: AbortSignal.timeout(7000),
  });
  assert.ok(Number(port) > 0);
  const app = "https://app.web-platform.test:" + port;
  const ext = path.join(tmp, "extension");
  fs.cpSync(path.join(toolsRoot, "clients/extension"), ext, {
    recursive: true,
  });
  // Substitute only the local status bridge. Never contact the user's live control port.
  fs.writeFileSync(
    path.join(ext, "background.js"),
    'chrome.runtime.onMessage.addListener((m,s,reply)=>{if(m.type==="GET_AI_STATUS")reply({status:{state:"AGENT_RUNNING",pageCount:1,runningCount:1}});});',
  );
  browser = await chromium.launchPersistentContext(path.join(tmp, "profile"), {
    executablePath: engine,
    headless: false,
    chromiumSandbox: true,
    timeout: 30000,
    ignoreDefaultArgs: [
      "--disable-extensions",
      "--disable-component-extensions-with-background-pages",
    ],
    env: {
      ...process.env,
      HOME: tmp,
      XDG_CONFIG_HOME: tmp,
      AGENT_KERNEL_SOCKET: socketPath,
      LD_LIBRARY_PATH: path.dirname(engine),
    },
    args: [
      "--agent-socket=" + socketPath,
      "--ozone-platform=headless",
      "--disable-gpu",
      "--no-proxy-server",
      "--disable-background-networking",
      "--load-extension=" + ext,
      "--disable-extensions-except=" + ext,
      "--ignore-certificate-errors-spki-list=" + pin,
      "--host-resolver-rules=MAP app.web-platform.test 127.0.0.1, MAP idp.not-web-platform.test 127.0.0.1, EXCLUDE 127.0.0.1, MAP * ~NOTFOUND",
    ],
  });
  browser.setDefaultTimeout(7000);
  const cdp = await browser.browser().newBrowserCDPSession();
  await cdp.send("Tracing.start", {
    transferMode: "ReturnAsStream",
    streamFormat: "proto",
    traceConfig: {
      recordMode: "recordContinuously",
      includedCategories: [
        "toplevel",
        "blink.user_timing",
        "v8",
        "renderer.scheduler",
      ],
    },
  });
  await sample(cdp, "start");
  const page = await browser.newPage();
  await page.goto(app + "/story");
  await page.waitForSelector("#gador-ai-light-host", { state: "attached" });
  await page.evaluate(() => history.pushState({}, "", "/login"));
  await page.waitForSelector("#gador-ai-light-host", { state: "detached" });
  for (const scenario of [
    "ok",
    "deny",
    "wrong",
    "missing",
    "close",
    "coop",
    "same",
    "ok",
  ])
    await testLogin(page, app, scenario);
  await mockLogin(page, app);
  report.wpt = [];
  for (const file of [
    "webmessaging/global-postMessage.html",
    "webmessaging/MessageEvent-trusted.window.html",
    "html/browsers/the-window-object/close-method.window.html",
  ]) {
    await page.goto(app + "/" + file);
    await page.waitForFunction(() => Boolean(window.labResults));
    const { status, tests } = await page.evaluate(() => window.labResults);
    assert.equal(status, 0, file);
    assert.ok(tests.length > 0);
    for (const [name, code] of tests) {
      assert.equal(code, 0, name);
      report.wpt.push(name);
    }
  }
  console.log("WPT passed", report.wpt.length);
  await sample(cdp, "after-login");
  await testAssistant(app);
  await sample(cdp, "after-agent");
  await record(cdp);
  fs.writeFileSync(
    path.join(output, "report.json"),
    JSON.stringify(report, null, 2),
    { mode: 0o600, flag: "wx" },
  );
  console.log(JSON.stringify({ output, ...report }));
} finally {
  await client?.close().catch(() => {});
  await browser?.close().catch(() => {});
  server?.stdin.end();
  if (server && server.exitCode === null) server.kill();
  fs.rmSync(tmp, { recursive: true, force: true });
}
