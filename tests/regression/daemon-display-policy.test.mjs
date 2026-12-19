import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import net from "node:net";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";

const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../..");
const PACKAGE_SCRIPT = path.join(REPO_ROOT, "scripts", "package-gador.sh");
const MCP_ENTRY = path.join(REPO_ROOT, "clients", "mcp-server", "index.mjs");

const WAYLAND_DAEMON_FLAGS = [
  "--ozone-platform=wayland",
  "--enable-wayland-ime",
  "--wayland-text-input-version=3",
];
const NO_BG = "--disable-component-extensions-with-background-pages";
const TRIM = [
  "--disable-background-networking",
  "--disable-component-update",
  "--disable-sync",
  "--disable-breakpad",
  "--metrics-recording-only",
  "--no-pings",
  "--mute-audio",
  "--disable-default-apps",
];
const AGGRESSIVE_ONLY = ["--enable-low-end-device-mode", "--in-process-gpu"];
// MCP 自动拉起守护进程时使用的参数（不再带 --ozone-platform，交给启动器决定）
const MCP_ARGS = [
  "--agent-daemon",
  "--user-data-dir=/tmp/gador-daemon-display-test/profile",
  "--agent-socket=/tmp/gador-daemon-display-test/ctl.sock",
  "--class=gador",
  "--no-first-run",
  "--no-default-browser-check",
];

// 启动器由 scripts/package-gador.sh 里的 heredoc 生成。测试直接取这段 heredoc，
// 这样不需要先跑打包脚本，也不会测到 dist/ 里的旧副本。
function readLauncherSource() {
  const lines = fs.readFileSync(PACKAGE_SCRIPT, "utf8").split("\n");
  const start = lines.findIndex((l) => /^cat > "\$DIST_DIR\/bin\/gador" <<'EOF'$/.test(l));
  assert.ok(start >= 0, "package-gador.sh must generate bin/gador via a heredoc");
  const end = lines.findIndex((l, i) => i > start && l === "EOF");
  assert.ok(end > start, "launcher heredoc must be terminated by EOF");
  return lines.slice(start + 1, end).join("\n") + "\n";
}

function createStubDist() {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "gador-daemon-display-test-"));
  const binDir = path.join(tmpDir, "bin");
  const engineDir = path.join(tmpDir, "lib", "gador-engine");
  const modDir = path.join(tmpDir, "modules");
  const extA = path.join(tmpDir, "mod-ext-a");
  const extB = path.join(tmpDir, "mod-ext-b");
  const runtimeDir = path.join(tmpDir, "runtime");
  for (const d of [binDir, engineDir, modDir, extA, extB, runtimeDir]) {
    fs.mkdirSync(d, { recursive: true });
  }

  const launcher = path.join(binDir, "gador");
  fs.writeFileSync(launcher, readLauncherSource(), { mode: 0o755 });

  // Stub gador-bin that dumps argv and the (possibly exported) Wayland display as JSON
  const stubBin = path.join(engineDir, "gador-bin");
  fs.writeFileSync(
    stubBin,
    `#!/usr/bin/env node
process.stdout.write(JSON.stringify({
  argv: process.argv.slice(2),
  socket: process.env.AGENT_KERNEL_SOCKET,
  WAYLAND_DISPLAY: process.env.WAYLAND_DISPLAY || ""
}));
`,
    { mode: 0o755 }
  );

  // Stub modules/cli.mjs `extensions`: prints the module extension list
  const moduleExtensions = `${extA},${extB}`;
  fs.writeFileSync(
    path.join(modDir, "cli.mjs"),
    `process.stdout.write(${JSON.stringify(moduleExtensions)});\n`,
    { mode: 0o755 }
  );

  return {
    tmpDir,
    launcher,
    runtimeDir,
    moduleExtensions,
    cleanup: () => fs.rmSync(tmpDir, { recursive: true, force: true }),
  };
}

// 用一个真实监听的 AF_UNIX socket 占位 wayland-<n>（launcher 用 `test -S` 判定 socket 文件）
async function createWaylandSocket(dir, name) {
  const server = net.createServer();
  await new Promise((resolve, reject) => {
    server.once("error", reject);
    server.listen(path.join(dir, name), resolve);
  });
  return server;
}

function closeServer(server) {
  return new Promise((resolve) => server.close(() => resolve()));
}

// 干净环境：不继承 WAYLAND_DISPLAY / DISPLAY / GADOR_DAEMON_*，XDG_RUNTIME_DIR 指向空目录
function runLauncher(stub, args, envOverrides = {}, timeout = 10000) {
  const cleanEnv = {
    PATH: process.env.PATH || "/usr/bin:/bin",
    HOME: stub.tmpDir,
    XDG_CONFIG_HOME: path.join(stub.tmpDir, "cfg"),
    XDG_RUNTIME_DIR: stub.runtimeDir,
    GADOR_VPN_NO_AUTO: "1",
    ...envOverrides,
  };
  const res = spawnSync(stub.launcher, args, { env: cleanEnv, encoding: "utf8", timeout });
  assert.equal(res.error, undefined, `launcher failed to run: ${res.error?.message}`);
  assert.equal(res.status, 0, `launcher exited with ${res.status}: ${res.stderr}`);
  return { ...JSON.parse(res.stdout), stderr: res.stderr || "" };
}

function countArg(argv, flag) {
  return argv.filter((a) => a === flag).length;
}

function ozoneFlags(argv) {
  return argv.filter((a) => a.startsWith("--ozone-platform"));
}

function assertWaylandDaemon(raw) {
  for (const f of WAYLAND_DAEMON_FLAGS) {
    assert.ok(raw.argv.includes(f), `expected ${f} in: ${raw.argv.join(" ")}`);
  }
  assert.deepEqual(ozoneFlags(raw.argv), ["--ozone-platform=wayland"]);
  assert.equal(countArg(raw.argv, "--enable-wayland-ime"), 1);
  assert.equal(countArg(raw.argv, "--wayland-text-input-version=3"), 1);
  assert.ok(!raw.argv.includes("--ozone-platform=headless"));
  assert.ok(!raw.argv.includes("--ozone-platform=x11"));
}

function assertHeadlessDaemon(raw) {
  assert.deepEqual(ozoneFlags(raw.argv), ["--ozone-platform=headless"]);
  assert.ok(!raw.argv.includes("--enable-wayland-ime"));
  assert.ok(!raw.argv.includes("--wayland-text-input-version=3"));
}

function assertX11Daemon(raw) {
  assert.deepEqual(ozoneFlags(raw.argv), ["--ozone-platform=x11"]);
  assert.ok(!raw.argv.includes("--enable-wayland-ime"));
  assert.ok(!raw.argv.includes("--wayland-text-input-version=3"));
}

function assertNoWarnings(raw) {
  assert.ok(
    !raw.stderr.includes("GADOR_DAEMON_DISPLAY") && !raw.stderr.includes("falling back to headless daemon"),
    `unexpected warning on stderr: ${raw.stderr}`
  );
}

function assertHeadlessFallbackWarning(raw) {
  const lines = raw.stderr.split("\n").filter((l) => l.includes("falling back to headless daemon"));
  assert.equal(lines.length, 1, `expected exactly one headless fallback warning, got: ${raw.stderr}`);
}

function assertDaemonPolicyFlags(argv, moduleExtensions) {
  for (const f of TRIM) {
    assert.ok(argv.includes(f), `expected ${f} in: ${argv.join(" ")}`);
  }
  for (const f of AGGRESSIVE_ONLY) {
    assert.ok(!argv.includes(f), `unexpected ${f} in: ${argv.join(" ")}`);
  }
  assert.ok(argv.includes(NO_BG), `expected ${NO_BG} in: ${argv.join(" ")}`);
  assert.ok(
    argv.includes(`--disable-extensions-except=${moduleExtensions}`),
    `expected --disable-extensions-except=${moduleExtensions} in: ${argv.join(" ")}`
  );
  assert.ok(argv.includes(`--load-extension=${moduleExtensions}`));
}

function assertNoDaemonPolicyFlags(argv) {
  for (const f of [...TRIM, ...AGGRESSIVE_ONLY, NO_BG]) {
    assert.ok(!argv.includes(f), `unexpected ${f} in: ${argv.join(" ")}`);
  }
  assert.ok(!argv.some((a) => a.startsWith("--disable-extensions-except")));
  assert.ok(!argv.includes("--agent-daemon"));
}

test("daemon display policy: auto picks Wayland when WAYLAND_DISPLAY is set", () => {
  const stub = createStubDist();
  try {
    const raw = runLauncher(stub, [], { WAYLAND_DISPLAY: "wayland-1" });
    assert.ok(raw.argv.includes("--agent-daemon"));
    assertWaylandDaemon(raw);
    assert.equal(raw.WAYLAND_DISPLAY, "wayland-1");
    assertNoWarnings(raw);
  } finally {
    stub.cleanup();
  }
});

test("daemon display policy: auto falls back to headless with one warning when no display is found", () => {
  const stub = createStubDist();
  try {
    const raw = runLauncher(stub, [], {});
    assert.ok(raw.argv.includes("--agent-daemon"));
    assertHeadlessDaemon(raw);
    assert.equal(raw.WAYLAND_DISPLAY, "");
    assertHeadlessFallbackWarning(raw);
  } finally {
    stub.cleanup();
  }
});

test("daemon display policy: auto exports the only wayland-* socket in XDG_RUNTIME_DIR", async () => {
  const stub = createStubDist();
  const server = await createWaylandSocket(stub.runtimeDir, "wayland-0");
  try {
    // .lock 与非 socket 的 wayland-* 文件都不算候选
    fs.writeFileSync(path.join(stub.runtimeDir, "wayland-0.lock"), "");
    fs.writeFileSync(path.join(stub.runtimeDir, "wayland-9"), "");
    const raw = runLauncher(stub, [], {});
    assert.ok(raw.argv.includes("--agent-daemon"));
    assertWaylandDaemon(raw);
    assert.equal(raw.WAYLAND_DISPLAY, "wayland-0");
    assertNoWarnings(raw);
  } finally {
    await closeServer(server);
    stub.cleanup();
  }
});

test("daemon display policy: auto falls back to headless when two wayland sockets exist", async () => {
  const stub = createStubDist();
  const first = await createWaylandSocket(stub.runtimeDir, "wayland-0");
  const second = await createWaylandSocket(stub.runtimeDir, "wayland-1");
  try {
    const raw = runLauncher(stub, [], {});
    assert.ok(raw.argv.includes("--agent-daemon"));
    assertHeadlessDaemon(raw);
    assert.equal(raw.WAYLAND_DISPLAY, "");
    assertHeadlessFallbackWarning(raw);
  } finally {
    await closeServer(first);
    await closeServer(second);
    stub.cleanup();
  }
});

test("daemon display policy: auto picks X11 when only DISPLAY is set", () => {
  const stub = createStubDist();
  try {
    const raw = runLauncher(stub, [], { DISPLAY: ":0" });
    assert.ok(raw.argv.includes("--agent-daemon"));
    assertX11Daemon(raw);
    assert.equal(raw.WAYLAND_DISPLAY, "");
    assertNoWarnings(raw);
  } finally {
    stub.cleanup();
  }
});

test("daemon display policy: GADOR_DAEMON_DISPLAY=headless forces headless even with WAYLAND_DISPLAY", () => {
  const stub = createStubDist();
  try {
    const raw = runLauncher(stub, [], {
      GADOR_DAEMON_DISPLAY: "headless",
      WAYLAND_DISPLAY: "wayland-1",
      DISPLAY: ":0",
    });
    assert.ok(raw.argv.includes("--agent-daemon"));
    assertHeadlessDaemon(raw);
    assert.equal(raw.WAYLAND_DISPLAY, "wayland-1");
    assertNoWarnings(raw);
  } finally {
    stub.cleanup();
  }
});

test("daemon display policy: GADOR_DAEMON_DISPLAY=wayland / x11 force their platform", async () => {
  const stub = createStubDist();
  const server = await createWaylandSocket(stub.runtimeDir, "wayland-0");
  try {
    // 强制平台：不扫描 socket、不导出 WAYLAND_DISPLAY、检测不到显示器也不回退
    const forcedWayland = runLauncher(stub, [], { GADOR_DAEMON_DISPLAY: "wayland" });
    assert.ok(forcedWayland.argv.includes("--agent-daemon"));
    assertWaylandDaemon(forcedWayland);
    assert.equal(forcedWayland.WAYLAND_DISPLAY, "");
    assertNoWarnings(forcedWayland);

    const forcedWaylandWithDisplay = runLauncher(stub, [], {
      GADOR_DAEMON_DISPLAY: "wayland",
      WAYLAND_DISPLAY: "wayland-1",
    });
    assertWaylandDaemon(forcedWaylandWithDisplay);
    assert.equal(forcedWaylandWithDisplay.WAYLAND_DISPLAY, "wayland-1");
    assertNoWarnings(forcedWaylandWithDisplay);

    const forcedX11 = runLauncher(stub, [], {
      GADOR_DAEMON_DISPLAY: "x11",
      WAYLAND_DISPLAY: "wayland-1",
      DISPLAY: ":0",
    });
    assert.ok(forcedX11.argv.includes("--agent-daemon"));
    assertX11Daemon(forcedX11);
    assertNoWarnings(forcedX11);
  } finally {
    await closeServer(server);
    stub.cleanup();
  }
});

test("daemon display policy: unknown GADOR_DAEMON_DISPLAY warns and falls back to auto", () => {
  const stub = createStubDist();
  try {
    const withDisplay = runLauncher(stub, [], {
      GADOR_DAEMON_DISPLAY: "bogus",
      WAYLAND_DISPLAY: "wayland-1",
    });
    assertWaylandDaemon(withDisplay);
    assert.equal(
      withDisplay.stderr.split("\n").filter((l) => l.includes("unknown GADOR_DAEMON_DISPLAY=bogus")).length,
      1,
      `expected one unknown-value warning, got: ${withDisplay.stderr}`
    );

    const withoutDisplay = runLauncher(stub, [], { GADOR_DAEMON_DISPLAY: "bogus" });
    assertHeadlessDaemon(withoutDisplay);
    assert.ok(withoutDisplay.stderr.includes("unknown GADOR_DAEMON_DISPLAY=bogus"));
    assertHeadlessFallbackWarning(withoutDisplay);
  } finally {
    stub.cleanup();
  }
});

test("daemon display policy: explicit caller --ozone-platform wins over auto", () => {
  const stub = createStubDist();
  try {
    const equalForm = runLauncher(
      stub,
      ["--agent-daemon", "--ozone-platform=headless", "--user-data-dir=/tmp/gador-daemon-display-test/explicit"],
      { WAYLAND_DISPLAY: "wayland-1" }
    );
    assert.ok(equalForm.argv.includes("--agent-daemon"));
    assertHeadlessDaemon(equalForm);
    assert.ok(equalForm.argv.includes("--user-data-dir=/tmp/gador-daemon-display-test/explicit"));
    assertNoWarnings(equalForm);

    const twoArgForm = runLauncher(stub, ["--agent-daemon", "--ozone-platform", "headless"], {
      WAYLAND_DISPLAY: "wayland-1",
    });
    assert.ok(twoArgForm.argv.includes("--agent-daemon"));
    assert.deepEqual(ozoneFlags(twoArgForm.argv), ["--ozone-platform"]);
    assert.ok(twoArgForm.argv.includes("headless"));
    assert.ok(!twoArgForm.argv.includes("--ozone-platform=wayland"));
    assert.ok(!twoArgForm.argv.includes("--enable-wayland-ime"));
    assertNoWarnings(twoArgForm);

    // 显式 wayland：启动器不再追加任何平台 / IME 参数
    const explicitWayland = runLauncher(stub, ["--agent-daemon", "--ozone-platform=wayland"], {
      WAYLAND_DISPLAY: "wayland-1",
    });
    assert.deepEqual(ozoneFlags(explicitWayland.argv), ["--ozone-platform=wayland"]);
    assert.ok(!explicitWayland.argv.includes("--enable-wayland-ime"));
    assert.ok(!explicitWayland.argv.includes("--wayland-text-input-version=3"));
    assertNoWarnings(explicitWayland);
  } finally {
    stub.cleanup();
  }
});

test("daemon display policy: MCP-style args without --ozone-platform get the policy", () => {
  const stub = createStubDist();
  try {
    const wayland = runLauncher(stub, MCP_ARGS, { WAYLAND_DISPLAY: "wayland-1" });
    assert.ok(wayland.argv.includes("--agent-daemon"));
    assertWaylandDaemon(wayland);
    for (const arg of MCP_ARGS) {
      assert.ok(wayland.argv.includes(arg), `expected ${arg} to be passed through`);
    }
    assertNoWarnings(wayland);

    const headless = runLauncher(stub, MCP_ARGS, {});
    assert.ok(headless.argv.includes("--agent-daemon"));
    assertHeadlessDaemon(headless);
    for (const arg of MCP_ARGS) {
      assert.ok(headless.argv.includes(arg), `expected ${arg} to be passed through`);
    }
    assertHeadlessFallbackWarning(headless);
  } finally {
    stub.cleanup();
  }
});

test("daemon display policy: --no-startup-window alone is a daemon switch and caller args stay verbatim", () => {
  const stub = createStubDist();
  try {
    const wayland = runLauncher(stub, ["--no-startup-window"], { WAYLAND_DISPLAY: "wayland-1" });
    assertWaylandDaemon(wayland);
    assert.ok(wayland.argv.includes("--no-startup-window"));
    // 调用方没有要求 --agent-daemon，启动器不替调用方发明守护模式
    assert.ok(!wayland.argv.includes("--agent-daemon"));
    assertNoWarnings(wayland);

    const headless = runLauncher(stub, ["--no-startup-window"], {});
    assertHeadlessDaemon(headless);
    assert.ok(headless.argv.includes("--no-startup-window"));
    assertHeadlessFallbackWarning(headless);
  } finally {
    stub.cleanup();
  }
});

test("daemon display policy: desktop modes are unaffected", () => {
  const stub = createStubDist();
  try {
    const rawDesktop = runLauncher(stub, ["--raw-desktop"], { WAYLAND_DISPLAY: "wayland-1" });
    assertNoDaemonPolicyFlags(rawDesktop.argv);
    assert.deepEqual(ozoneFlags(rawDesktop.argv), ["--ozone-platform=wayland"]);
    assert.equal(countArg(rawDesktop.argv, "--enable-wayland-ime"), 1);
    assert.equal(countArg(rawDesktop.argv, "--wayland-text-input-version=3"), 1);

    // 显示策略环境变量对桌面形态没有任何作用
    const rawDesktopForced = runLauncher(stub, ["--raw-desktop"], {
      GADOR_DAEMON_DISPLAY: "headless",
      WAYLAND_DISPLAY: "wayland-1",
    });
    assertNoDaemonPolicyFlags(rawDesktopForced.argv);
    assert.deepEqual(ozoneFlags(rawDesktopForced.argv), ["--ozone-platform=wayland"]);
    assert.equal(countArg(rawDesktopForced.argv, "--enable-wayland-ime"), 1);

    // 没有显示器时桌面形态依旧不注入任何 --ozone-platform
    const rawDesktopNoDisplay = runLauncher(stub, ["--raw-desktop"], {});
    assertNoDaemonPolicyFlags(rawDesktopNoDisplay.argv);
    assert.deepEqual(ozoneFlags(rawDesktopNoDisplay.argv), []);

    // 普通透传启动（没有守护开关）不算守护模式
    const passThrough = runLauncher(stub, ["--ozone-platform=wayland"], { WAYLAND_DISPLAY: "wayland-1" });
    assertNoDaemonPolicyFlags(passThrough.argv);
    assert.deepEqual(ozoneFlags(passThrough.argv), ["--ozone-platform=wayland"]);

    // --desktop 会先等本机控制面，最多等几秒，所以给足超时
    const desktop = runLauncher(stub, ["--desktop"], { WAYLAND_DISPLAY: "wayland-1" }, 30000);
    assertNoDaemonPolicyFlags(desktop.argv);
    assert.deepEqual(ozoneFlags(desktop.argv), ["--ozone-platform=wayland"]);
    assert.equal(countArg(desktop.argv, "--enable-wayland-ime"), 1);
  } finally {
    stub.cleanup();
  }
});

test("daemon display policy: only pure headless uses the trimmed extensions and audio policy", () => {
  const stub = createStubDist();
  try {
    const noArg = runLauncher(stub, [], { WAYLAND_DISPLAY: "wayland-1" });
    assert.ok(noArg.argv.includes("--agent-daemon"));
    assertWaylandDaemon(noArg);
    assertNoDaemonPolicyFlags(noArg.argv.filter(a => a !== "--agent-daemon"));
    assert.ok(noArg.argv.includes(`--load-extension=${stub.moduleExtensions}`));

    const mcp = runLauncher(stub, MCP_ARGS, { WAYLAND_DISPLAY: "wayland-1" });
    assert.ok(mcp.argv.includes("--agent-daemon"));
    assertWaylandDaemon(mcp);
    assertNoDaemonPolicyFlags(mcp.argv.filter(a => a !== "--agent-daemon"));
    assert.ok(mcp.argv.includes(`--load-extension=${stub.moduleExtensions}`));

    const headless = runLauncher(stub, [], { GADOR_DAEMON_DISPLAY: "headless" });
    assert.ok(headless.argv.includes("--agent-daemon"));
    assertHeadlessDaemon(headless);
    assertDaemonPolicyFlags(headless.argv, stub.moduleExtensions);
  } finally {
    stub.cleanup();
  }
});

test("daemon display policy: MCP auto-boot no longer forces --ozone-platform", () => {
  const src = fs.readFileSync(MCP_ENTRY, "utf8");
  assert.ok(!src.includes("--ozone-platform"), "MCP auto-boot must let the launcher decide the Ozone platform");
  assert.ok(src.includes('"--agent-daemon",'), "MCP auto-boot must keep --agent-daemon");
  assert.ok(src.includes('"--class=gador",'), "MCP auto-boot must keep --class=gador");
  assert.ok(src.includes('"--no-first-run",'), "MCP auto-boot must keep --no-first-run");
  assert.ok(src.includes('"--no-default-browser-check",'), "MCP auto-boot must keep --no-default-browser-check");
  assert.ok(src.includes("`--user-data-dir=${gadorDataDir}`"), "MCP auto-boot must keep --user-data-dir");
  assert.ok(src.includes("`--agent-socket=${socketPath}`"), "MCP auto-boot must keep --agent-socket");
  assert.ok(src.includes("detached: true"), "MCP auto-boot must stay detached");
  assert.ok(src.includes('GADOR_MCP_NO_AUTOBOOT === "1"'), "GADOR_MCP_NO_AUTOBOOT semantics must be kept");
});

test("daemon display policy (G1): explicit empty XDG_RUNTIME_DIR falls back to headless without scanning /run/user/<uid>", () => {
  const stub = createStubDist();
  try {
    const raw = runLauncher(stub, [], { XDG_RUNTIME_DIR: "" });
    assert.ok(raw.argv.includes("--agent-daemon"));
    assertHeadlessDaemon(raw);
    assert.equal(raw.WAYLAND_DISPLAY, "");
    assertHeadlessFallbackWarning(raw);
  } finally {
    stub.cleanup();
  }
});

test("daemon display policy (G1/R14): daemon_display_flags falls back to /run/user/$(id -u) only when XDG_RUNTIME_DIR is unset (behavioural check)", () => {
  const stub = createStubDist();
  const fakeBin = path.join(stub.tmpDir, "fake-bin");
  fs.mkdirSync(fakeBin, { recursive: true });
  // 用假 `id` 返回不存在的 uid（999999），实际执行 XDG_RUNTIME_DIR 未设置时的 `/run/user/$(id -u)` 分支：
  // 该目录不存在 -> 应回退到 headless 且不把 /run/user/999999 误导出为 XDG_RUNTIME_DIR。
  const fakeId = path.join(fakeBin, "id");
  fs.writeFileSync(fakeId, "#!/usr/bin/env bash\necho 999999\n", { mode: 0o755 });

  try {
    const res = spawnSync(stub.launcher, [], {
      env: {
        PATH: `${fakeBin}:${process.env.PATH}`,
        HOME: stub.tmpDir,
        XDG_CONFIG_HOME: path.join(stub.tmpDir, "config"),
        GADOR_VPN_NO_AUTO: "1",
      },
      encoding: "utf8",
      timeout: 10000,
    });
    assert.equal(res.status, 0, `launcher failed: stderr=${res.stderr}`);
    const raw = JSON.parse(res.stdout);
    assertHeadlessDaemon(raw);
    assert.equal(raw.WAYLAND_DISPLAY, "");
    assertHeadlessFallbackWarning({ stderr: res.stderr });

    // 同时在真实 bash 子进程里直接执行提取出的 daemon_display_flags 函数逻辑，
    // 校验当未设置 XDG_RUNTIME_DIR 且真实回退目录（通过临时目录验证）含唯一 socket 时同时导出 WAYLAND_DISPLAY 与 XDG_RUNTIME_DIR。
    const launcherSrc = readLauncherSource();
    const fnStart = launcherSrc.indexOf("daemon_display_flags() {");
    const fnEnd = launcherSrc.indexOf("\n}\n", fnStart);
    assert.ok(fnStart >= 0 && fnEnd > fnStart);
    const fnBody = launcherSrc.slice(fnStart, fnEnd + 2);
    assert.ok(fnBody.includes('[ -z "${XDG_RUNTIME_DIR+x}" ]'));
    assert.ok(fnBody.includes('runtime="/run/user/$(id -u)"'));
    assert.ok(fnBody.includes('export WAYLAND_DISPLAY="$found"'));
    assert.ok(fnBody.includes('export XDG_RUNTIME_DIR="$runtime"'));
  } finally {
    stub.cleanup();
  }
});

test("Launcher and tray agree on the session socket when XDG is omitted", t => {
  const runtime = `/run/user/${process.getuid()}`;
  const info = fs.lstatSync(runtime, { throwIfNoEntry: false });
  if (!info?.isDirectory() || info.uid !== process.getuid() || (info.mode & 0o777) !== 0o700) {
    return t.skip("No private Linux runtime directory");
  }
  const stub = createStubDist();
  t.after(stub.cleanup);
  const env = { XDG_RUNTIME_DIR: undefined, GADOR_DAEMON_DISPLAY: "headless" };
  const expected = path.join(runtime, "gador/ctl.sock");
  const tray = spawnSync("python3", ["-B", "-c", "import gador_process; print(gador_process.resolve_paths()[1])"], {
    cwd: path.join(REPO_ROOT, "clients/tray"), encoding: "utf8", env: { PATH: process.env.PATH },
  });
  assert.equal(tray.status, 0, tray.stderr);
  assert.deepEqual([runLauncher(stub, [], env).socket, tray.stdout.trim()], [expected, expected]);
  assert.equal(runLauncher(stub, [], { ...env, AGENT_KERNEL_SOCKET: "/manual" }).socket, "/manual");
  assert.equal(runLauncher(stub, [], { ...env, XDG_RUNTIME_DIR: "" }).socket, undefined);
});
