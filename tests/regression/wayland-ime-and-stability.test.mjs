import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";

const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../..");

function createStubDist() {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "gador-launcher-test-"));
  const binDir = path.join(tmpDir, "bin");
  const engineDir = path.join(tmpDir, "lib", "gador-engine");
  const modDir = path.join(tmpDir, "modules");
  fs.mkdirSync(binDir, { recursive: true });
  fs.mkdirSync(engineDir, { recursive: true });
  fs.mkdirSync(modDir, { recursive: true });

  // Copy real generated launcher script from dist/gador/bin/gador
  const distLauncher = path.join(REPO_ROOT, "dist", "gador", "bin", "gador");
  assert.ok(fs.existsSync(distLauncher), "dist/gador/bin/gador must exist (run scripts/package-gador.sh)");
  fs.copyFileSync(distLauncher, path.join(binDir, "gador"));
  fs.chmodSync(path.join(binDir, "gador"), 0o755);

  // Stub gador-bin that dumps env & argv as JSON
  const stubBin = path.join(engineDir, "gador-bin");
  fs.writeFileSync(
    stubBin,
    `#!/usr/bin/env node
process.stdout.write(JSON.stringify({
  argv: process.argv.slice(2),
  GTK_IM_MODULE: process.env.GTK_IM_MODULE || "",
  WAYLAND_DISPLAY: process.env.WAYLAND_DISPLAY || "",
  XMODIFIERS: process.env.XMODIFIERS || ""
}));
`,
    { mode: 0o755 }
  );

  // Stub modules/cli.mjs returning no extensions
  fs.writeFileSync(path.join(modDir, "cli.mjs"), "process.exit(0);\n", { mode: 0o755 });

  return {
    tmpDir,
    launcher: path.join(binDir, "gador"),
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
  const out = execFileSync(launcher, args, {
    env: cleanEnv,
    encoding: "utf8",
    timeout: 10000,
  });
  return JSON.parse(out);
}

test("Wayland IME launcher flags: enables ozone wayland + text-input-v3 even when DISPLAY is set and XDG_SESSION_TYPE is unset", () => {
  const stub = createStubDist();
  try {
    const raw = runLauncher(stub.launcher, ["--raw-desktop", "https://example.com"], {
      WAYLAND_DISPLAY: "wayland-1",
      DISPLAY: ":0",
      XMODIFIERS: "@im=fcitx",
    });
    assert.ok(raw.argv.includes("--ozone-platform=wayland"), `expected --ozone-platform=wayland in ${raw.argv.join(" ")}`);
    assert.ok(raw.argv.includes("--enable-wayland-ime"), `expected --enable-wayland-ime in ${raw.argv.join(" ")}`);
    assert.ok(
      raw.argv.includes("--wayland-text-input-version=3"),
      `expected --wayland-text-input-version=3 in ${raw.argv.join(" ")}`
    );
    assert.equal(raw.GTK_IM_MODULE, "", "Wayland mode must not force GTK_IM_MODULE");

    // Direct URL passthrough branch also gets Wayland IME flags
    const direct = runLauncher(stub.launcher, ["https://example.com"], {
      WAYLAND_DISPLAY: "wayland-1",
      DISPLAY: ":0",
    });
    assert.ok(direct.argv.includes("--ozone-platform=wayland"));
    assert.ok(direct.argv.includes("--enable-wayland-ime"));
    assert.ok(direct.argv.includes("--wayland-text-input-version=3"));
  } finally {
    stub.cleanup();
  }
});

test("Wayland IME launcher flags: respects explicit X11 / headless / disable overrides", () => {
  const stub = createStubDist();
  try {
    // Explicit X11 with fcitx falls back to GTK_IM_MODULE=fcitx and omits Wayland IME flags
    const x11 = runLauncher(stub.launcher, ["--raw-desktop", "--ozone-platform=x11"], {
      WAYLAND_DISPLAY: "wayland-1",
      DISPLAY: ":0",
      XMODIFIERS: "@im=fcitx",
    });
    assert.ok(!x11.argv.includes("--ozone-platform=wayland"));
    assert.ok(!x11.argv.includes("--enable-wayland-ime"));
    assert.equal(x11.GTK_IM_MODULE, "fcitx");

    // Explicit --disable-wayland-ime keeps Wayland ozone but omits IME flags
    const noIme = runLauncher(stub.launcher, ["--raw-desktop", "--disable-wayland-ime"], {
      WAYLAND_DISPLAY: "wayland-1",
    });
    assert.ok(noIme.argv.includes("--ozone-platform=wayland"));
    assert.ok(!noIme.argv.includes("--enable-wayland-ime"));

    // Windowless daemon mode omits desktop IME flags（显式钉住 headless；默认 auto 会按显示器选平台）
    const daemon = runLauncher(stub.launcher, [], {
      WAYLAND_DISPLAY: "wayland-1",
      GADOR_DAEMON_DISPLAY: "headless",
    });
    assert.ok(daemon.argv.includes("--ozone-platform=headless"));
    assert.ok(!daemon.argv.includes("--enable-wayland-ime"));
  } finally {
    stub.cleanup();
  }
});

test("Chromium 158 Wayland patches cover both presentation buffer overflow sites and text-input-v3 IME deadlock", () => {
  const p0008 = fs.readFileSync(
    path.join(REPO_ROOT, "patches", "0008-fix-wayland-presentation-buffer-overflow.patch"),
    "utf8"
  );
  assert.ok(p0008.includes("cc/trees/presentation_time_callback_buffer.cc"));
  assert.ok(p0008.includes("third_party/blink/renderer/platform/widget/compositing/layer_tree_view.cc"));
  assert.ok(p0008.includes("callbacks.pop_front()"));

  const p0009 = fs.readFileSync(
    path.join(REPO_ROOT, "patches", "0009-fix-wayland-text-input-v3-ime.patch"),
    "utf8"
  );
  assert.ok(p0009.includes("ui/ozone/platform/wayland/host/zwp_text_input_v3.h"));
  assert.ok(p0009.includes("ui/ozone/platform/wayland/host/zwp_text_input_v3.cc"));
  assert.ok(p0009.includes("ui/ozone/platform/wayland/host/wayland_input_method_context.cc"));
  assert.ok(p0009.includes("bool enabled_ = false;"));
  assert.ok(p0009.includes("GetCurrentTextInputFocusedWindow()"));
});

test("Chromium 158 release-like stability guard: dcheck_always_on=false enforced in build & packaging", () => {
  const buildScript = fs.readFileSync(path.join(REPO_ROOT, "scripts", "build-chromium.sh"), "utf8");
  assert.match(buildScript, /^\s*dcheck_always_on\s*=\s*false\s*$/m, "build-chromium.sh must enforce dcheck_always_on = false");

  const pkgScript = fs.readFileSync(path.join(REPO_ROOT, "scripts", "package-gador.sh"), "utf8");
  assert.ok(
    pkgScript.includes("-DDCHECK_ALWAYS_ON=1"),
    "package-gador.sh must guard against accidentally packaging a DCHECK_ALWAYS_ON=1 build"
  );

  const outDir = path.join(REPO_ROOT, "sources", "chromium-158.0.8127.36", "out", "AgentDev");
  const argsGn = path.join(outDir, "args.gn");
  if (fs.existsSync(argsGn)) {
    const argsText = fs.readFileSync(argsGn, "utf8");
    assert.match(argsText, /^\s*dcheck_always_on\s*=\s*false\s*$/m, "out/AgentDev/args.gn must set dcheck_always_on = false");
  }
  const baseNinja = path.join(outDir, "obj", "base", "base.ninja");
  if (fs.existsSync(baseNinja)) {
    const ninjaText = fs.readFileSync(baseNinja, "utf8");
    assert.ok(
      !ninjaText.includes("-DDCHECK_ALWAYS_ON=1"),
      "out/AgentDev/obj/base/base.ninja must not define -DDCHECK_ALWAYS_ON=1"
    );
  }
});
