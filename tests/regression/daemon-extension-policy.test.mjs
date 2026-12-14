import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";

const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../..");
const PACKAGE_SCRIPT = path.join(REPO_ROOT, "scripts", "package-gador.sh");

const NO_BG = "--disable-component-extensions-with-background-pages";
const MCP_ARGS = [
  "--agent-daemon",
  "--ozone-platform=headless",
  "--user-data-dir=/tmp/gador-daemon-ext-test/profile",
  "--agent-socket=/tmp/gador-daemon-ext-test/ctl.sock",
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

function createStubDist(moduleExtensions) {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "gador-daemon-ext-test-"));
  const binDir = path.join(tmpDir, "bin");
  const engineDir = path.join(tmpDir, "lib", "gador-engine");
  const modDir = path.join(tmpDir, "modules");
  const extA = path.join(tmpDir, "mod-ext-a");
  const extB = path.join(tmpDir, "mod-ext-b");
  for (const d of [binDir, engineDir, modDir, extA, extB]) {
    fs.mkdirSync(d, { recursive: true });
  }

  const launcher = path.join(binDir, "gador");
  fs.writeFileSync(launcher, readLauncherSource(), { mode: 0o755 });

  // Stub gador-bin that dumps argv as JSON
  const stubBin = path.join(engineDir, "gador-bin");
  fs.writeFileSync(
    stubBin,
    `#!/usr/bin/env node
process.stdout.write(JSON.stringify({ argv: process.argv.slice(2) }));
`,
    { mode: 0o755 }
  );

  // Stub modules/cli.mjs `extensions`: prints the module extension list
  const list = moduleExtensions === undefined ? `${extA},${extB}` : moduleExtensions;
  fs.writeFileSync(path.join(modDir, "cli.mjs"), `process.stdout.write(${JSON.stringify(list)});\n`, {
    mode: 0o755,
  });

  return {
    tmpDir,
    launcher,
    moduleExtensions: list,
    cleanup: () => fs.rmSync(tmpDir, { recursive: true, force: true }),
  };
}

function runLauncher(launcher, args, envOverrides, timeout = 10000) {
  const cleanEnv = {
    PATH: process.env.PATH || "/usr/bin:/bin",
    HOME: os.tmpdir(),
    XDG_CONFIG_HOME: path.join(os.tmpdir(), "gador-test-cfg"),
    XDG_RUNTIME_DIR: os.tmpdir(),
    GADOR_VPN_NO_AUTO: "1",
    ...envOverrides,
  };
  const out = execFileSync(launcher, args, { env: cleanEnv, encoding: "utf8", timeout });
  return JSON.parse(out);
}

function assertPolicy(argv, exempted) {
  assert.ok(argv.includes(NO_BG), `expected ${NO_BG} in: ${argv.join(" ")}`);
  assert.ok(
    argv.includes(`--disable-extensions-except=${exempted}`),
    `expected --disable-extensions-except=${exempted} in: ${argv.join(" ")}`
  );
}

function assertNoPolicy(argv) {
  assert.ok(
    !argv.some((a) => a.startsWith("--disable-extensions-except")),
    `unexpected --disable-extensions-except in: ${argv.join(" ")}`
  );
  assert.ok(!argv.includes(NO_BG), `unexpected ${NO_BG} in: ${argv.join(" ")}`);
}

function assertNoDaemonPrivacyPolicy(argv) {
  assert.ok(!argv.some((a) => a.includes("AutofillDisableFilling") || a.includes("ActorLogin")));
}

test("daemon extension policy: default windowless daemon keeps only module extensions", () => {
  const stub = createStubDist();
  try {
    // 无参守护现在按 GADOR_DAEMON_DISPLAY 选平台（默认 auto），这里显式钉住 headless 以继续验证扩展策略
    const raw = runLauncher(stub.launcher, [], { GADOR_DAEMON_DISPLAY: "headless" });
    assert.ok(raw.argv.includes("--agent-daemon"));
    assert.ok(raw.argv.includes("--ozone-platform=headless"));
    assertPolicy(raw.argv, stub.moduleExtensions);
    assert.ok(raw.argv.includes(`--load-extension=${stub.moduleExtensions}`));
  } finally {
    stub.cleanup();
  }
});

test("daemon extension policy: MCP-style headless args get the same flags", () => {
  const stub = createStubDist();
  try {
    const raw = runLauncher(stub.launcher, MCP_ARGS, {});
    assertPolicy(raw.argv, stub.moduleExtensions);
    assert.ok(raw.argv.includes(`--load-extension=${stub.moduleExtensions}`));
    // 不改写调用方已经给出的参数
    for (const arg of MCP_ARGS) {
      assert.ok(raw.argv.includes(arg), `expected ${arg} to be passed through`);
    }
  } finally {
    stub.cleanup();
  }
});

test("daemon extension policy: desktop modes are unaffected", () => {
  const stub = createStubDist();
  try {
    const rawDesktop = runLauncher(stub.launcher, ["--raw-desktop"], { WAYLAND_DISPLAY: "wayland-1" });
    assertNoPolicy(rawDesktop.argv);
    assertNoDaemonPrivacyPolicy(rawDesktop.argv);
    assert.ok(rawDesktop.argv.includes(`--load-extension=${stub.moduleExtensions}`));

    const wayland = runLauncher(stub.launcher, ["--ozone-platform=wayland"], { WAYLAND_DISPLAY: "wayland-1" });
    assertNoPolicy(wayland.argv);
    assertNoDaemonPrivacyPolicy(wayland.argv);

    // --desktop 会先等本机控制面，最多等几秒，所以给足超时
    const desktop = runLauncher(stub.launcher, ["--desktop"], { WAYLAND_DISPLAY: "wayland-1" }, 30000);
    assertNoPolicy(desktop.argv);
    assertNoDaemonPrivacyPolicy(desktop.argv);
    assert.ok(desktop.argv.includes(`--load-extension=${stub.moduleExtensions}`));
  } finally {
    stub.cleanup();
  }
});

test("daemon extension policy: two-argument --ozone-platform headless is detected", () => {
  const stub = createStubDist();
  try {
    const raw = runLauncher(stub.launcher, ["--ozone-platform", "headless"], { WAYLAND_DISPLAY: "wayland-1" });
    assertPolicy(raw.argv, stub.moduleExtensions);
    assert.ok(!raw.argv.includes("--enable-wayland-ime"));
  } finally {
    stub.cleanup();
  }
});

test("daemon extension policy: GADOR_DAEMON_FULL_EXTENSIONS=1 restores all extensions", () => {
  const stub = createStubDist();
  try {
    const raw = runLauncher(stub.launcher, [], {
      GADOR_DAEMON_DISPLAY: "headless",
      GADOR_DAEMON_FULL_EXTENSIONS: "1",
    });
    assert.ok(raw.argv.includes("--agent-daemon"));
    assertNoPolicy(raw.argv);
    assert.ok(raw.argv.includes(`--load-extension=${stub.moduleExtensions}`));

    const mcp = runLauncher(stub.launcher, MCP_ARGS, { GADOR_DAEMON_FULL_EXTENSIONS: "1" });
    assertNoPolicy(mcp.argv);
  } finally {
    stub.cleanup();
  }
});

test("daemon extension policy: module extensions stay exempted with caller --load-extension", () => {
  const stub = createStubDist();
  try {
    const callerExt = path.join(stub.tmpDir, "caller-ext");
    const raw = runLauncher(stub.launcher, [...MCP_ARGS, `--load-extension=${callerExt}`], {});
    // 调用方的列表原样透传；模块扩展并入豁免列表，不会被显式禁用
    assert.ok(raw.argv.includes(`--load-extension=${callerExt}`));
    assert.ok(!raw.argv.includes(`--load-extension=${stub.moduleExtensions}`));
    const excepts = raw.argv.filter((a) => a.startsWith("--disable-extensions-except="));
    assert.deepEqual(excepts, [`--disable-extensions-except=${callerExt},${stub.moduleExtensions}`]);
    assert.ok(raw.argv.includes(NO_BG));
  } finally {
    stub.cleanup();
  }
});

test("daemon extension policy: two-argument caller --load-extension keeps module extensions exempted", () => {
  const stub = createStubDist();
  try {
    const callerExt = path.join(stub.tmpDir, "caller-ext");
    const raw = runLauncher(stub.launcher, [...MCP_ARGS, "--load-extension", callerExt], {});
    assert.ok(raw.argv.includes("--load-extension"));
    assert.ok(raw.argv.includes(callerExt));
    const excepts = raw.argv.filter((a) => a.startsWith("--disable-extensions-except="));
    assert.deepEqual(excepts, [`--disable-extensions-except=${callerExt},${stub.moduleExtensions}`]);
  } finally {
    stub.cleanup();
  }
});

test("daemon extension policy: caller --disable-extensions-except is not duplicated", () => {
  const stub = createStubDist();
  try {
    const raw = runLauncher(stub.launcher, [...MCP_ARGS, "--disable-extensions-except=/tmp/gador-daemon-ext-test/own"], {});
    const excepts = raw.argv.filter((a) => a.startsWith("--disable-extensions-except"));
    assert.deepEqual(excepts, ["--disable-extensions-except=/tmp/gador-daemon-ext-test/own"]);
    assert.ok(raw.argv.includes(NO_BG));
  } finally {
    stub.cleanup();
  }
});

test("daemon extension policy: no module extensions still disables profile extensions", () => {
  const stub = createStubDist("");
  try {
    const raw = runLauncher(stub.launcher, [], { GADOR_DAEMON_DISPLAY: "headless" });
    assertPolicy(raw.argv, "");
  } finally {
    stub.cleanup();
  }
});
