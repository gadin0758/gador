import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";

const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../..");
const PACKAGE_SCRIPT = path.join(REPO_ROOT, "scripts", "package-gador.sh");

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
const MCP_ARGS = [
  "--agent-daemon",
  "--ozone-platform=headless",
  "--user-data-dir=/tmp/gador-daemon-mem-test/profile",
  "--agent-socket=/tmp/gador-daemon-mem-test/ctl.sock",
  "--class=gador",
  "--no-first-run",
  "--no-default-browser-check",
];

// 启动器由 scripts/package-gador.sh 里的 heredoc 生成；直接取 heredoc，不依赖 dist/。
function readLauncherSource() {
  const lines = fs.readFileSync(PACKAGE_SCRIPT, "utf8").split("\n");
  const start = lines.findIndex((l) => /^cat > "\$DIST_DIR\/bin\/gador" <<'EOF'$/.test(l));
  assert.ok(start >= 0, "package-gador.sh must generate bin/gador via a heredoc");
  const end = lines.findIndex((l, i) => i > start && l === "EOF");
  assert.ok(end > start, "launcher heredoc must be terminated by EOF");
  return lines.slice(start + 1, end).join("\n") + "\n";
}

function createStubDist() {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "gador-daemon-mem-test-"));
  const binDir = path.join(tmpDir, "bin");
  const engineDir = path.join(tmpDir, "lib", "gador-engine");
  const modDir = path.join(tmpDir, "modules");
  for (const d of [binDir, engineDir, modDir]) {
    fs.mkdirSync(d, { recursive: true });
  }

  const launcher = path.join(binDir, "gador");
  fs.writeFileSync(launcher, readLauncherSource(), { mode: 0o755 });

  const stubBin = path.join(engineDir, "gador-bin");
  fs.writeFileSync(
    stubBin,
    `#!/usr/bin/env node
process.stdout.write(JSON.stringify({ argv: process.argv.slice(2) }));
`,
    { mode: 0o755 }
  );
  fs.writeFileSync(path.join(modDir, "cli.mjs"), 'process.stdout.write("");\n', { mode: 0o755 });

  return {
    launcher,
    cleanup: () => fs.rmSync(tmpDir, { recursive: true, force: true }),
  };
}

function runLauncher(launcher, args, envOverrides) {
  const cleanEnv = {
    PATH: process.env.PATH || "/usr/bin:/bin",
    HOME: os.tmpdir(),
    XDG_CONFIG_HOME: path.join(os.tmpdir(), "gador-test-cfg"),
    XDG_RUNTIME_DIR: os.tmpdir(),
    GADOR_VPN_NO_AUTO: "1",
    ...envOverrides,
  };
  const out = execFileSync(launcher, args, { env: cleanEnv, encoding: "utf8", timeout: 10000 });
  return JSON.parse(out);
}

function assertTrim(argv) {
  for (const f of TRIM) {
    assert.ok(argv.includes(f), `expected ${f} in: ${argv.join(" ")}`);
  }
  for (const f of AGGRESSIVE_ONLY) {
    assert.ok(!argv.includes(f), `unexpected ${f} in: ${argv.join(" ")}`);
  }
}

function assertNoMemoryFlags(argv) {
  for (const f of [...TRIM, ...AGGRESSIVE_ONLY]) {
    assert.ok(!argv.includes(f), `unexpected ${f} in: ${argv.join(" ")}`);
  }
}

test("daemon memory flags: default profile is trim for the windowless daemon", () => {
  const stub = createStubDist();
  try {
    // 无参守护现在按 GADOR_DAEMON_DISPLAY 选平台（默认 auto），这里显式钉住 headless 以继续验证内存档位
    const raw = runLauncher(stub.launcher, [], { GADOR_DAEMON_DISPLAY: "headless" });
    assert.ok(raw.argv.includes("--agent-daemon"));
    assertTrim(raw.argv);
  } finally {
    stub.cleanup();
  }
});

test("daemon memory flags: default profile is trim for MCP-style headless args", () => {
  const stub = createStubDist();
  try {
    const raw = runLauncher(stub.launcher, MCP_ARGS, {});
    assertTrim(raw.argv);
    for (const arg of MCP_ARGS) {
      assert.ok(raw.argv.includes(arg), `expected ${arg} to be passed through`);
    }
  } finally {
    stub.cleanup();
  }
});

test("daemon memory flags: GADOR_DAEMON_MEMORY=off adds nothing", () => {
  const stub = createStubDist();
  try {
    const raw = runLauncher(stub.launcher, [], {
      GADOR_DAEMON_DISPLAY: "headless",
      GADOR_DAEMON_MEMORY: "off",
    });
    assert.ok(raw.argv.includes("--agent-daemon"));
    assertNoMemoryFlags(raw.argv);

    const mcp = runLauncher(stub.launcher, MCP_ARGS, { GADOR_DAEMON_MEMORY: "off" });
    assertNoMemoryFlags(mcp.argv);
  } finally {
    stub.cleanup();
  }
});

test("daemon memory flags: GADOR_DAEMON_MEMORY=aggressive adds low-end mode and in-process GPU", () => {
  const stub = createStubDist();
  try {
    const raw = runLauncher(stub.launcher, [], {
      GADOR_DAEMON_DISPLAY: "headless",
      GADOR_DAEMON_MEMORY: "aggressive",
    });
    for (const f of [...TRIM, ...AGGRESSIVE_ONLY]) {
      assert.ok(raw.argv.includes(f), `expected ${f} in: ${raw.argv.join(" ")}`);
    }

    const mcp = runLauncher(stub.launcher, MCP_ARGS, { GADOR_DAEMON_MEMORY: "aggressive" });
    for (const f of [...TRIM, ...AGGRESSIVE_ONLY]) {
      assert.ok(mcp.argv.includes(f), `expected ${f} in: ${mcp.argv.join(" ")}`);
    }
  } finally {
    stub.cleanup();
  }
});

test("daemon memory flags: unknown GADOR_DAEMON_MEMORY falls back to trim", () => {
  const stub = createStubDist();
  try {
    const raw = runLauncher(stub.launcher, [], {
      GADOR_DAEMON_DISPLAY: "headless",
      GADOR_DAEMON_MEMORY: "bogus",
    });
    assertTrim(raw.argv);
  } finally {
    stub.cleanup();
  }
});

test("daemon memory flags: desktop modes are unaffected", () => {
  const stub = createStubDist();
  try {
    const rawDesktop = runLauncher(stub.launcher, ["--raw-desktop"], { WAYLAND_DISPLAY: "wayland-1" });
    assertNoMemoryFlags(rawDesktop.argv);
    assert.ok(!rawDesktop.argv.some((a) => a.includes("AutofillDisableFilling") || a.includes("ActorLogin")));

    const wayland = runLauncher(stub.launcher, ["--ozone-platform=wayland"], { WAYLAND_DISPLAY: "wayland-1" });
    assertNoMemoryFlags(wayland.argv);
    assert.ok(!wayland.argv.some((a) => a.includes("AutofillDisableFilling") || a.includes("ActorLogin")));
  } finally {
    stub.cleanup();
  }
});

test("daemon memory flags: extension policy flags are still present", () => {
  const stub = createStubDist();
  try {
    const raw = runLauncher(stub.launcher, MCP_ARGS, {});
    assert.ok(raw.argv.includes("--disable-component-extensions-with-background-pages"));
    assert.ok(raw.argv.some((a) => a.startsWith("--disable-extensions-except=")));
    assertTrim(raw.argv);
  } finally {
    stub.cleanup();
  }
});
