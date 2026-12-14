import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";

const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../..");
const PACKAGE_SCRIPT = process.env.GADOR_TEST_LAUNCHER_FILE || path.join(REPO_ROOT, "scripts", "package-gador.sh");

const PRIVACY_ENABLE_FEATURES = ["AutofillDisableFilling", "AutofillDisableAddressImport"];
const PRIVACY_DISABLE_FEATURES = [
  "AutofillServerCommunication",
  "ActorLogin",
  "ActorLoginConflictingPermissionCleanup",
  "ActorLoginLocalClassificationModel",
  "ActorLoginSyncsPasswordPermissions",
  "ActorFormFillingServiceEnableAddress",
  "ActorFormFillingServiceEnableCreditCard",
  "AutofillActorMode",
];
const FORBIDDEN_FLAGS = ["--enable-automation", "--password-store", "--headless", "--import-passwords"];
const MCP_ARGS = [
  "--agent-daemon",
  "--ozone-platform=headless",
  "--user-data-dir=/tmp/gador-daemon-privacy-test/profile",
  "--agent-socket=/tmp/gador-daemon-privacy-test/ctl.sock",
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
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "gador-daemon-privacy-test-"));
  const binDir = path.join(tmpDir, "bin");
  const engineDir = path.join(tmpDir, "lib", "gador-engine");
  const modDir = path.join(tmpDir, "modules");
  const runtimeDir = path.join(tmpDir, "runtime");
  for (const d of [binDir, engineDir, modDir, runtimeDir]) {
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
    tmpDir,
    launcher,
    runtimeDir,
    cleanup: () => fs.rmSync(tmpDir, { recursive: true, force: true }),
  };
}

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

function collectFeatureFlags(argv, flagName) {
  const matches = [];
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (arg === flagName) {
      matches.push(argv[i + 1] ?? "");
      i++;
    } else if (arg.startsWith(`${flagName}=`)) {
      matches.push(arg.slice(flagName.length + 1));
    }
  }
  return matches;
}

function parseSingleFeatureList(argv, flagName) {
  const matches = collectFeatureFlags(argv, flagName);
  assert.equal(matches.length, 1, `expected exactly one ${flagName}, got ${matches.length} in: ${argv.join(" ")}`);
  const items = matches[0].split(",").filter(Boolean);
  assert.equal(new Set(items).size, items.length, `expected deduplicated ${flagName}, got: ${matches[0]}`);
  return items;
}

function assertPrivacyFeaturesPresent(argv) {
  const enabled = parseSingleFeatureList(argv, "--enable-features");
  const disabled = parseSingleFeatureList(argv, "--disable-features");
  for (const f of PRIVACY_ENABLE_FEATURES) {
    assert.ok(enabled.includes(f), `expected ${f} in --enable-features=${enabled.join(",")}`);
  }
  for (const f of PRIVACY_DISABLE_FEATURES) {
    assert.ok(disabled.includes(f), `expected ${f} in --disable-features=${disabled.join(",")}`);
  }
  return { enabled, disabled };
}

function assertNoPrivacyFeatures(argv) {
  const allEnable = collectFeatureFlags(argv, "--enable-features").flatMap((s) => s.split(","));
  const allDisable = collectFeatureFlags(argv, "--disable-features").flatMap((s) => s.split(","));
  for (const f of PRIVACY_ENABLE_FEATURES) {
    assert.ok(!allEnable.includes(f), `unexpected ${f} in --enable-features: ${argv.join(" ")}`);
  }
  for (const f of PRIVACY_DISABLE_FEATURES) {
    assert.ok(!allDisable.includes(f), `unexpected ${f} in --disable-features: ${argv.join(" ")}`);
  }
}

function assertNoForbiddenFlags(argv) {
  for (const forbidden of FORBIDDEN_FLAGS) {
    assert.ok(
      !argv.some((a) => a === forbidden || a.startsWith(`${forbidden}=`)),
      `forbidden flag ${forbidden} found in: ${argv.join(" ")}`
    );
  }
}

test("daemon privacy flags: default windowless daemon disables autofill server, autofill filling/import and actor login", () => {
  const stub = createStubDist();
  try {
    const raw = runLauncher(stub, [], { WAYLAND_DISPLAY: "wayland-1" });
    assert.ok(raw.argv.includes("--agent-daemon"));
    assertPrivacyFeaturesPresent(raw.argv);
  } finally {
    stub.cleanup();
  }
});

test("daemon privacy flags: MCP-style headless args get the same flags", () => {
  const stub = createStubDist();
  try {
    const raw = runLauncher(stub, MCP_ARGS, {});
    assertPrivacyFeaturesPresent(raw.argv);
    for (const arg of MCP_ARGS) {
      assert.ok(raw.argv.includes(arg), `expected ${arg} to be passed through`);
    }
    assert.equal(raw.argv.filter((a) => a === "--no-first-run").length, 1);
    assert.equal(raw.argv.filter((a) => a === "--no-default-browser-check").length, 1);
  } finally {
    stub.cleanup();
  }
});

test("daemon privacy flags: exactly one --enable-features and one --disable-features (merged with the IPv6 policy)", () => {
  const stub = createStubDist();
  try {
    const noArg = runLauncher(stub, [], { WAYLAND_DISPLAY: "wayland-1" });
    const { enabled, disabled } = assertPrivacyFeaturesPresent(noArg.argv);
    assert.ok(enabled.includes("HappyEyeballsV3"));
    assert.ok(disabled.includes("EnableIPv6ReachabilityOverride"));

    const mcp = runLauncher(stub, MCP_ARGS, {});
    const mcpFeatures = assertPrivacyFeaturesPresent(mcp.argv);
    assert.ok(mcpFeatures.enabled.includes("HappyEyeballsV3"));
    assert.ok(mcpFeatures.disabled.includes("EnableIPv6ReachabilityOverride"));
  } finally {
    stub.cleanup();
  }
});

test("daemon privacy flags: GADOR_IPV6_POLICY=auto moves EnableIPv6ReachabilityOverride into the enable list", () => {
  const stub = createStubDist();
  try {
    const raw = runLauncher(stub, [], { WAYLAND_DISPLAY: "wayland-1", GADOR_IPV6_POLICY: "auto" });
    const { enabled, disabled } = assertPrivacyFeaturesPresent(raw.argv);
    assert.ok(enabled.includes("HappyEyeballsV3"));
    assert.ok(enabled.includes("EnableIPv6ReachabilityOverride"));
    assert.ok(!disabled.includes("EnableIPv6ReachabilityOverride"));
  } finally {
    stub.cleanup();
  }
});

test("daemon privacy flags: caller-supplied --disable-features is merged, not duplicated or dropped", () => {
  const stub = createStubDist();
  try {
    const equalForm = runLauncher(
      stub,
      [...MCP_ARGS, "--disable-features=CallerCustomDisable,ActorLogin", "--enable-features=CallerCustomEnable"],
      {}
    );
    const { enabled, disabled } = assertPrivacyFeaturesPresent(equalForm.argv);
    assert.ok(enabled.includes("HappyEyeballsV3"));
    assert.ok(enabled.includes("CallerCustomEnable"));
    assert.ok(disabled.includes("EnableIPv6ReachabilityOverride"));
    assert.ok(disabled.includes("CallerCustomDisable"));
    assert.equal(disabled.filter((f) => f === "ActorLogin").length, 1);

    const twoArgForm = runLauncher(
      stub,
      [...MCP_ARGS, "--disable-features", "TwoArgDisableA,TwoArgDisableB", "--enable-features", "TwoArgEnable"],
      {}
    );
    const mergedTwoArg = assertPrivacyFeaturesPresent(twoArgForm.argv);
    assert.ok(mergedTwoArg.enabled.includes("TwoArgEnable"));
    assert.ok(mergedTwoArg.disabled.includes("TwoArgDisableA"));
    assert.ok(mergedTwoArg.disabled.includes("TwoArgDisableB"));
    assert.ok(!twoArgForm.argv.includes("--disable-features"));
    assert.ok(!twoArgForm.argv.includes("--enable-features"));
  } finally {
    stub.cleanup();
  }
});

test("daemon privacy flags: desktop modes are unaffected (--desktop, --raw-desktop, --ozone-platform=wayland)", () => {
  const stub = createStubDist();
  try {
    const rawDesktop = runLauncher(stub, ["--raw-desktop"], { WAYLAND_DISPLAY: "wayland-1" });
    assertNoPrivacyFeatures(rawDesktop.argv);
    assert.ok(rawDesktop.argv.includes("--enable-features=HappyEyeballsV3"));
    assert.ok(rawDesktop.argv.includes("--disable-features=EnableIPv6ReachabilityOverride"));
    assert.ok(!rawDesktop.argv.includes("--no-first-run"));
    assert.ok(!rawDesktop.argv.includes("--no-default-browser-check"));

    const wayland = runLauncher(stub, ["--ozone-platform=wayland"], { WAYLAND_DISPLAY: "wayland-1" });
    assertNoPrivacyFeatures(wayland.argv);
    assert.ok(wayland.argv.includes("--enable-features=HappyEyeballsV3"));
    assert.ok(wayland.argv.includes("--disable-features=EnableIPv6ReachabilityOverride"));

    const desktop = runLauncher(stub, ["--desktop"], { WAYLAND_DISPLAY: "wayland-1" }, 30000);
    assertNoPrivacyFeatures(desktop.argv);
    assert.ok(desktop.argv.includes("--enable-features=HappyEyeballsV3"));
    assert.ok(desktop.argv.includes("--disable-features=EnableIPv6ReachabilityOverride"));
  } finally {
    stub.cleanup();
  }
});

test("daemon privacy flags: never passes --enable-automation, --password-store, --headless or --import-passwords", () => {
  const stub = createStubDist();
  try {
    const noArg = runLauncher(stub, [], { WAYLAND_DISPLAY: "wayland-1" });
    assertNoForbiddenFlags(noArg.argv);

    const headless = runLauncher(stub, [], { GADOR_DAEMON_DISPLAY: "headless" });
    assertNoForbiddenFlags(headless.argv);

    const mcp = runLauncher(stub, MCP_ARGS, {});
    assertNoForbiddenFlags(mcp.argv);
  } finally {
    stub.cleanup();
  }
});

test("daemon privacy flags: --no-first-run and --no-default-browser-check are present in the default daemon path", () => {
  const stub = createStubDist();
  try {
    const noArg = runLauncher(stub, [], { WAYLAND_DISPLAY: "wayland-1" });
    assert.equal(noArg.argv.filter((a) => a === "--no-first-run").length, 1);
    assert.equal(noArg.argv.filter((a) => a === "--no-default-browser-check").length, 1);

    const bareDaemon = runLauncher(stub, ["--agent-daemon"], { WAYLAND_DISPLAY: "wayland-1" });
    assert.equal(bareDaemon.argv.filter((a) => a === "--no-first-run").length, 1);
    assert.equal(bareDaemon.argv.filter((a) => a === "--no-default-browser-check").length, 1);
  } finally {
    stub.cleanup();
  }
});

test("daemon privacy flags: opt-out switch restores the previous behaviour", () => {
  const stub = createStubDist();
  try {
    const offNoArg = runLauncher(stub, [], { WAYLAND_DISPLAY: "wayland-1", GADOR_DAEMON_PRIVACY: "off" });
    assertNoPrivacyFeatures(offNoArg.argv);
    assert.deepEqual(collectFeatureFlags(offNoArg.argv, "--enable-features"), ["HappyEyeballsV3"]);
    assert.deepEqual(collectFeatureFlags(offNoArg.argv, "--disable-features"), ["EnableIPv6ReachabilityOverride"]);
    assert.ok(!offNoArg.argv.includes("--no-first-run"));
    assert.ok(!offNoArg.argv.includes("--no-default-browser-check"));

    const offAutoIpv6 = runLauncher(stub, [], {
      WAYLAND_DISPLAY: "wayland-1",
      GADOR_IPV6_POLICY: "auto",
      GADOR_DAEMON_PRIVACY: "off",
    });
    assertNoPrivacyFeatures(offAutoIpv6.argv);
    assert.deepEqual(collectFeatureFlags(offAutoIpv6.argv, "--enable-features"), [
      "HappyEyeballsV3,EnableIPv6ReachabilityOverride",
    ]);
    assert.deepEqual(collectFeatureFlags(offAutoIpv6.argv, "--disable-features"), []);

    const offMcp = runLauncher(stub, MCP_ARGS, { GADOR_DAEMON_PRIVACY: "off" });
    assertNoPrivacyFeatures(offMcp.argv);

    const unknown = runLauncher(stub, [], { WAYLAND_DISPLAY: "wayland-1", GADOR_DAEMON_PRIVACY: "bogus" });
    assertPrivacyFeaturesPresent(unknown.argv);
    assert.ok(unknown.stderr.includes("unknown GADOR_DAEMON_PRIVACY=bogus"));
  } finally {
    stub.cleanup();
  }
});
