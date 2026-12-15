import assert from "node:assert/strict";
import { spawn, spawnSync } from "node:child_process";
import fs from "node:fs";
import net from "node:net";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { encodeFrame, FrameDecoder } from "../../clients/protocol/framing.mjs";

const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../..");
const PACKAGE_SCRIPT = path.join(REPO_ROOT, "scripts", "package-gador.sh");
const TRAY_DIR = path.join(REPO_ROOT, "clients", "tray");
const BG_WINDOW_SCRIPT = path.join(TRAY_DIR, "gador-bg-window.py");

function readLauncherSource() {
  const lines = fs.readFileSync(PACKAGE_SCRIPT, "utf8").split("\n");
  const start = lines.findIndex((l) => /^cat > "\$DIST_DIR\/bin\/gador" <<'EOF'$/.test(l));
  assert.ok(start >= 0, "package-gador.sh must generate bin/gador via a heredoc");
  const end = lines.findIndex((l, i) => i > start && l === "EOF");
  assert.ok(end > start, "launcher heredoc must be terminated by EOF");
  return lines.slice(start + 1, end).join("\n") + "\n";
}

function runPythonAsync(code, args = [], envOverrides = {}, timeoutMs = 10000) {
  return new Promise((resolve, reject) => {
    const child = spawn("python3", ["-c", code, ...args], {
      env: { ...process.env, PYTHONPATH: TRAY_DIR, ...envOverrides },
      stdio: ["ignore", "pipe", "pipe"],
    });
    let stdout = "";
    let stderr = "";
    let settled = false;
    const timer = setTimeout(() => {
      if (!settled) {
        settled = true;
        child.kill("SIGKILL");
        reject(new Error(`python3 timed out after ${timeoutMs}ms\nstdout: ${stdout}\nstderr: ${stderr}`));
      }
    }, timeoutMs);

    child.stdout.on("data", (chunk) => {
      stdout += chunk.toString("utf8");
    });
    child.stderr.on("data", (chunk) => {
      stderr += chunk.toString("utf8");
    });
    child.on("error", (err) => {
      if (!settled) {
        settled = true;
        clearTimeout(timer);
        reject(err);
      }
    });
    child.on("close", (codeVal, signal) => {
      if (!settled) {
        settled = true;
        clearTimeout(timer);
        resolve({ status: codeVal, signal, stdout, stderr });
      }
    });
  });
}

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

async function waitForFile(filePath, timeoutMs = 2000, intervalMs = 25) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (fs.existsSync(filePath)) {
      return fs.readFileSync(filePath, "utf8");
    }
    await sleep(intervalMs);
  }
  return null;
}

function createStubDistWithBg() {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "gador-bg-launcher-"));
  const binDir = path.join(tmpDir, "bin");
  const engineDir = path.join(tmpDir, "lib", "gador-engine");
  const modDir = path.join(tmpDir, "modules");
  const trayDir = path.join(tmpDir, "clients", "tray");
  const runtimeDir = path.join(tmpDir, "runtime");
  for (const d of [binDir, engineDir, modDir, trayDir, runtimeDir]) {
    fs.mkdirSync(d, { recursive: true });
  }

  const launcher = path.join(binDir, "gador");
  fs.writeFileSync(launcher, readLauncherSource(), { mode: 0o755 });

  // 占位 clients/tray/gador-bg-window.py（maybe_autostart_bg_tray 会检查其存在）
  fs.writeFileSync(path.join(trayDir, "gador-bg-window.py"), "#!/usr/bin/env python3\n", {
    mode: 0o755,
  });

  // Stub bin/gador-bg：既输出 JSON 到 stdout（供 --bg/--monitor 同步断言），
  // 也在设置了 STUB_BG_MARKER 时原子写入参数文件（供异步 --tray 断言）。
  const stubBg = path.join(binDir, "gador-bg");
  fs.writeFileSync(
    stubBg,
    `#!/usr/bin/env node
const fs = require("fs");
const payload = JSON.stringify({
  argv: process.argv.slice(2),
  WAYLAND_DISPLAY: process.env.WAYLAND_DISPLAY || "",
  DISPLAY: process.env.DISPLAY || "",
});
const marker = process.env.STUB_BG_MARKER;
if (marker) {
  const tmp = marker + ".tmp." + process.pid;
  fs.writeFileSync(tmp, payload, "utf8");
  fs.renameSync(tmp, marker);
}
process.stdout.write(payload);
`,
    { mode: 0o755 }
  );

  // Stub lib/gador-engine/gador-bin
  const stubEngine = path.join(engineDir, "gador-bin");
  fs.writeFileSync(
    stubEngine,
    `#!/usr/bin/env node
process.stdout.write(JSON.stringify({ argv: process.argv.slice(2) }));
`,
    { mode: 0o755 }
  );

  // Stub modules/cli.mjs
  fs.writeFileSync(path.join(modDir, "cli.mjs"), `process.stdout.write("");\n`, {
    mode: 0o755,
  });

  return {
    tmpDir,
    launcher,
    runtimeDir,
    cleanup: () => fs.rmSync(tmpDir, { recursive: true, force: true }),
  };
}

// ============================================================================
// G1 — Pure logic & safety guards (python3 unittest against mock proc_root)
// ============================================================================
test("G1: gador_process pure logic, mode classification, zombie/stale-lock/memory/scope/self-guard", () => {
  const pyUnittest = `
import os
import sys
import tempfile
import unittest

sys.path.insert(0, ${JSON.stringify(TRAY_DIR)})
import gador_process as gp


def write_mock_proc(proc_root, pid, argv, state="S (sleeping)", ppid=1, vm_rss_kb=None, pss_kb=None):
    pdir = os.path.join(proc_root, str(pid))
    os.makedirs(pdir, exist_ok=True)
    with open(os.path.join(pdir, "cmdline"), "wb") as fp:
        if argv is not None:
            fp.write(b"\\x00".join(a.encode("utf-8") for a in argv) + b"\\x00")
    status_lines = [
        f"Name:\\tgador-bin\\n",
        f"State:\\t{state}\\n",
        f"PPid:\\t{ppid}\\n",
    ]
    if vm_rss_kb is not None:
        status_lines.append(f"VmRSS:\\t{vm_rss_kb} kB\\n")
    with open(os.path.join(pdir, "status"), "w", encoding="utf-8") as fp:
        fp.writelines(status_lines)
    if pss_kb is not None:
        with open(os.path.join(pdir, "smaps_rollup"), "w", encoding="utf-8") as fp:
            fp.write(f"Rss:\\t{pss_kb + 512} kB\\nPss:\\t{pss_kb} kB\\n")


class TestGadorProcessLogic(unittest.TestCase):
    def setUp(self):
        self.tmp = tempfile.TemporaryDirectory(prefix="gador-g1-")
        self.proc_root = os.path.join(self.tmp.name, "proc")
        self.data_dir = os.path.join(self.tmp.name, "profile-a")
        self.other_dir = os.path.join(self.tmp.name, "profile-b")
        os.makedirs(self.proc_root, exist_ok=True)
        os.makedirs(self.data_dir, exist_ok=True)
        os.makedirs(self.other_dir, exist_ok=True)

    def tearDown(self):
        self.tmp.cleanup()

    def test_mode_classification(self):
        cases = [
            (["/opt/gador/gador-bin", "--agent-daemon", "--ozone-platform=wayland", f"--user-data-dir={self.data_dir}"], "daemon-wayland"),
            (["/opt/gador/gador-bin", "--agent-daemon", "--ozone-platform=x11", f"--user-data-dir={self.data_dir}"], "daemon-x11"),
            (["/opt/gador/gador-bin", "--agent-daemon", "--ozone-platform=headless", f"--user-data-dir={self.data_dir}"], "daemon-headless"),
            (["/opt/gador/gador-bin", "--ozone-platform=wayland", f"--user-data-dir={self.data_dir}"], "desktop"),
        ]
        for idx, (argv, expected_mode) in enumerate(cases, start=1):
            sub_proc = os.path.join(self.tmp.name, f"proc-mode-{idx}")
            os.makedirs(sub_proc, exist_ok=True)
            write_mock_proc(sub_proc, 10000 + idx, argv, vm_rss_kb=2048)
            res = gp.inspect_gador_processes(self.data_dir, proc_root=sub_proc)
            self.assertTrue(res["running"])
            self.assertEqual(res["mode"], expected_mode)
            self.assertEqual(res["main_pid"], 10000 + idx)

        # stopped
        empty_proc = os.path.join(self.tmp.name, "proc-empty")
        os.makedirs(empty_proc, exist_ok=True)
        res_stopped = gp.inspect_gador_processes(self.data_dir, proc_root=empty_proc)
        self.assertFalse(res_stopped["running"])
        self.assertEqual(res_stopped["mode"], "stopped")
        self.assertIsNone(res_stopped["main_pid"])
        self.assertEqual(res_stopped["pids"], [])
        self.assertEqual(res_stopped["process_count"], 0)

    def test_zombie_filtered(self):
        write_mock_proc(
            self.proc_root,
            20001,
            ["/opt/gador/gador-bin", "--agent-daemon", "--ozone-platform=wayland", f"--user-data-dir={self.data_dir}"],
            state="Z (zombie)",
            vm_rss_kb=1024,
        )
        res = gp.inspect_gador_processes(self.data_dir, proc_root=self.proc_root)
        self.assertFalse(res["running"])
        self.assertEqual(res["mode"], "stopped")
        self.assertEqual(res["pids"], [])

        # Add an alive main process and a zombie child
        write_mock_proc(
            self.proc_root,
            20002,
            ["/opt/gador/gador-bin", "--agent-daemon", "--ozone-platform=wayland", f"--user-data-dir={self.data_dir}"],
            state="S (sleeping)",
            vm_rss_kb=2048,
        )
        write_mock_proc(
            self.proc_root,
            20003,
            ["/opt/gador/gador-bin", "--type=renderer"],
            state="Z (zombie)",
            ppid=20002,
            vm_rss_kb=1024,
        )
        res2 = gp.inspect_gador_processes(self.data_dir, proc_root=self.proc_root)
        self.assertTrue(res2["running"])
        self.assertEqual(res2["pids"], [20002])
        self.assertEqual(res2["main_pid"], 20002)

    def test_stale_singleton_lock_dead_and_unrelated_pid(self):
        lock_path = os.path.join(self.data_dir, "SingletonLock")
        # 1) Dangling symlink pointing to dead PID
        os.symlink("test-host-999991", lock_path)
        res_dead = gp.inspect_gador_processes(self.data_dir, proc_root=self.proc_root)
        self.assertTrue(res_dead["stale_lock"])
        self.assertFalse(res_dead["running"])
        self.assertEqual(res_dead["pids"], [])

        # 2) Dangling symlink pointing to an alive unrelated PID
        os.unlink(lock_path)
        write_mock_proc(self.proc_root, 30001, ["/usr/bin/sleep", "999"], vm_rss_kb=512)
        os.symlink("test-host-30001", lock_path)
        res_unrelated = gp.inspect_gador_processes(self.data_dir, proc_root=self.proc_root)
        self.assertTrue(res_unrelated["stale_lock"])
        self.assertFalse(res_unrelated["running"])
        self.assertIsNone(res_unrelated["main_pid"])
        self.assertEqual(res_unrelated["pids"], [])

        # 3) Dangling symlink pointing to a gador-bin with a DIFFERENT user-data-dir
        os.unlink(lock_path)
        write_mock_proc(
            self.proc_root,
            30002,
            ["/opt/gador/gador-bin", "--agent-daemon", f"--user-data-dir={self.other_dir}"],
            vm_rss_kb=2048,
        )
        os.symlink("test-host-30002", lock_path)
        res_other_dir = gp.inspect_gador_processes(self.data_dir, proc_root=self.proc_root)
        self.assertTrue(res_other_dir["stale_lock"])
        self.assertFalse(res_other_dir["running"])
        self.assertEqual(res_other_dir["pids"], [])

    def test_memory_pss_and_rss_fallback(self):
        # All PSS
        proc_pss = os.path.join(self.tmp.name, "proc-pss")
        write_mock_proc(
            proc_pss,
            40001,
            ["/opt/gador/gador-bin", "--agent-daemon", "--ozone-platform=wayland", f"--user-data-dir={self.data_dir}"],
            vm_rss_kb=8192,
            pss_kb=2048,
        )
        write_mock_proc(
            proc_pss,
            40002,
            ["/opt/gador/gador-bin", "--type=renderer"],
            ppid=40001,
            vm_rss_kb=4096,
            pss_kb=1024,
        )
        res_pss = gp.inspect_gador_processes(self.data_dir, proc_root=proc_pss)
        self.assertEqual(res_pss["memory_source"], "pss")
        self.assertEqual(res_pss["memory_mb"], 3.0)
        self.assertEqual(res_pss["pids"], [40001, 40002])

        # Fallback to VmRSS when smaps_rollup missing
        proc_rss = os.path.join(self.tmp.name, "proc-rss")
        write_mock_proc(
            proc_rss,
            40011,
            ["/opt/gador/gador-bin", "--agent-daemon", "--ozone-platform=wayland", f"--user-data-dir={self.data_dir}"],
            vm_rss_kb=4096,
            pss_kb=None,
        )
        write_mock_proc(
            proc_rss,
            40012,
            ["/opt/gador/chrome_crashpad_handler", "--database=/tmp/db"],
            ppid=40011,
            vm_rss_kb=1024,
            pss_kb=None,
        )
        res_rss = gp.inspect_gador_processes(self.data_dir, proc_root=proc_rss)
        self.assertEqual(res_rss["memory_source"], "rss")
        self.assertEqual(res_rss["memory_mb"], 5.0)
        self.assertEqual(res_rss["pids"], [40011, 40012])

    def test_strict_data_dir_scope_and_self_ancestor_exclusion(self):
        self_pid = os.getpid()
        fake_ancestor_pid = 50001 if self_pid != 50001 else 50002
        # Pretend both self and ancestor look like matching gador-bin processes
        write_mock_proc(
            self.proc_root,
            fake_ancestor_pid,
            ["/opt/gador/gador-bin", "--agent-daemon", f"--user-data-dir={self.data_dir}"],
            ppid=1,
            vm_rss_kb=2048,
        )
        write_mock_proc(
            self.proc_root,
            self_pid,
            ["/opt/gador/gador-bin", "--agent-daemon", f"--user-data-dir={self.data_dir}"],
            ppid=fake_ancestor_pid,
            vm_rss_kb=2048,
        )
        # Bystander gador-bin with another --user-data-dir
        write_mock_proc(
            self.proc_root,
            50010,
            ["/opt/gador/gador-bin", "--agent-daemon", f"--user-data-dir={self.other_dir}"],
            ppid=1,
            vm_rss_kb=2048,
        )
        # Genuine target gador-bin
        write_mock_proc(
            self.proc_root,
            50020,
            ["/opt/gador/gador-bin", "--agent-daemon", "--ozone-platform=wayland", f"--user-data-dir={self.data_dir}"],
            ppid=1,
            vm_rss_kb=2048,
        )

        res = gp.inspect_gador_processes(self.data_dir, proc_root=self.proc_root)
        self.assertEqual(res["pids"], [50020])
        self.assertNotIn(self_pid, res["pids"])
        self.assertNotIn(fake_ancestor_pid, res["pids"])
        self.assertNotIn(50010, res["pids"])

    def test_chromium_space_joined_cmdline(self):
        """Chromium on Linux packs all argv tokens separated by spaces inside one NUL slot."""
        pdir = os.path.join(self.proc_root, "60001")
        os.makedirs(pdir, exist_ok=True)
        joined = f"/opt/gador/gador-bin --user-data-dir={self.data_dir} --ozone-platform=wayland --class=gador"
        with open(os.path.join(pdir, "cmdline"), "wb") as fp:
            fp.write(joined.encode("utf-8") + b"\\x00\\x00\\x00")
        with open(os.path.join(pdir, "status"), "w", encoding="utf-8") as fp:
            fp.write("Name:\\tgador-bin\\nState:\\tS (sleeping)\\nPPid:\\t1\\nVmRSS:\\t4096 kB\\n")
        os.symlink(f"testhost-60001", os.path.join(self.data_dir, "SingletonLock"))

        res = gp.inspect_gador_processes(self.data_dir, proc_root=self.proc_root)
        self.assertTrue(res["running"])
        self.assertEqual(res["mode"], "desktop")
        self.assertEqual(res["main_pid"], 60001)
        self.assertFalse(res["stale_lock"])
        self.assertEqual(res["pids"], [60001])


suite = unittest.defaultTestLoader.loadTestsFromTestCase(TestGadorProcessLogic)
runner = unittest.TextTestRunner(verbosity=2)
result = runner.run(suite)
sys.exit(0 if result.wasSuccessful() else 1)
`;

  const res = spawnSync("python3", ["-c", pyUnittest], {
    encoding: "utf8",
    timeout: 10000,
  });
  assert.equal(res.error, undefined, `python3 unittest failed to spawn: ${res.error?.message}`);
  assert.equal(res.status, 0, `G1 python3 unittest failed:\n${res.stdout}\n${res.stderr}`);
});

// ============================================================================
// G2 — UDS lightweight probe & timeout protection
// ============================================================================
test("G2: query_uds_status handles missing socket, interleaved events, and silent hang timeout", async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "gador-g2-"));
  const missingSock = path.join(tmpDir, "missing.sock");
  const liveSock = path.join(tmpDir, "live.sock");
  const hangSock = path.join(tmpDir, "hang.sock");

  const queryPy = `
import json, sys, time
import gador_process as gp
sock_path = sys.argv[1]
timeout_sec = float(sys.argv[2])
t0 = time.monotonic()
res = gp.query_uds_status(sock_path, timeout_sec=timeout_sec)
elapsed_ms = (time.monotonic() - t0) * 1000.0
print(json.dumps({"result": res, "elapsed_ms": elapsed_ms}))
`;

  // 1) Missing socket
  const missingRes = await runPythonAsync(queryPy, [missingSock, "0.5"]);
  assert.equal(missingRes.status, 0, `missing socket probe crashed: ${missingRes.stderr}`);
  const missingData = JSON.parse(missingRes.stdout);
  assert.equal(missingData.result.reachable, false);
  assert.equal(missingData.result.error, "socket_missing");

  // 2) Real AF_UNIX server with interleaved async events before RPC responses
  const liveServer = net.createServer((conn) => {
    const decoder = new FrameDecoder();
    conn.on("data", (chunk) => {
      for (const msg of decoder.push(chunk)) {
        if (msg.method === "agent.capabilities") {
          // Interleave async event frame before capabilities response
          conn.write(
            encodeFrame({
              event: "takeover.changed",
              spaceId: "space-1",
              state: "USER_ACTIVE",
            })
          );
          conn.write(
            encodeFrame({
              id: msg.id,
              result: {
                runtimeMode: "daemon",
                viewMountAvailable: true,
              },
            })
          );
        } else if (msg.method === "space.list") {
          // Interleave another async event frame before space.list response
          conn.write(
            encodeFrame({
              event: "takeover.changed",
              spaceId: "space-1",
              state: "AGENT_RUNNING",
            })
          );
          conn.write(
            encodeFrame({
              id: msg.id,
              result: {
                spaces: [
                  { spaceId: "space-1", pageCount: 2 },
                  { spaceId: "space-2", pages: [{ pageId: "p3" }, { pageId: "p4" }, { pageId: "p5" }] },
                ],
              },
            })
          );
        }
      }
    });
  });

  // 3) Silent hanging UDS server (accepts connection, never writes back)
  const hangConns = new Set();
  const hangServer = net.createServer((conn) => {
    hangConns.add(conn);
    conn.on("close", () => hangConns.delete(conn));
  });

  try {
    await new Promise((resolve, reject) => {
      liveServer.once("error", reject);
      liveServer.listen(liveSock, resolve);
    });
    await new Promise((resolve, reject) => {
      hangServer.once("error", reject);
      hangServer.listen(hangSock, resolve);
    });

    const liveRes = await runPythonAsync(queryPy, [liveSock, "1.5"]);
    assert.equal(liveRes.status, 0, `live UDS probe failed: ${liveRes.stderr}`);
    const liveData = JSON.parse(liveRes.stdout);
    assert.equal(liveData.result.reachable, true);
    assert.equal(liveData.result.runtime_mode, "daemon");
    assert.equal(liveData.result.view_mount_available, true);
    assert.equal(liveData.result.space_count, 2);
    assert.equal(liveData.result.page_count, 5);

    const tStart = Date.now();
    const hangRes = await runPythonAsync(queryPy, [hangSock, "0.4"]);
    const wallMs = Date.now() - tStart;
    assert.equal(hangRes.status, 0, `hang UDS probe crashed: ${hangRes.stderr}`);
    const hangData = JSON.parse(hangRes.stdout);
    assert.equal(hangData.result.reachable, false);
    assert.ok(
      hangData.elapsed_ms < 1500 && wallMs < 1500,
      `expected hang timeout < 1500ms, got python=${hangData.elapsed_ms.toFixed(1)}ms wall=${wallMs}ms`
    );
  } finally {
    for (const c of hangConns) {
      c.destroy();
    }
    await new Promise((r) => liveServer.close(() => r()));
    await new Promise((r) => hangServer.close(() => r()));
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

// ============================================================================
// G3 — Real isolated process-tree stop/kill & cleanup
// ============================================================================
test("G3: stop_gador terminates target tree (graceful + SIGKILL escalation & immediate kill), cleans locks/socket, spares bystander", async () => {
  const pyBin = spawnSync("which", ["python3"], { encoding: "utf8" }).stdout.trim();
  assert.ok(pyBin && fs.existsSync(pyBin), "python3 executable must exist");

  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "gador-g3-"));
  const fakeGadorBin = path.join(tmpDir, "gador-bin");
  // 通过指向 python3 的符号链接 gador-bin 启动，使真实 /proc/<pid>/cmdline 的 argv[0] basename 为 gador-bin
  fs.symlinkSync(pyBin, fakeGadorBin);

  const dataDirGraceful = path.join(tmpDir, "data-graceful");
  const dataDirKill = path.join(tmpDir, "data-kill");
  const dataDirBystander = path.join(tmpDir, "data-bystander");
  for (const d of [dataDirGraceful, dataDirKill, dataDirBystander]) {
    fs.mkdirSync(d, { recursive: true });
  }

  const sockGraceful = path.join(tmpDir, "graceful.sock");
  const sockKill = path.join(tmpDir, "kill.sock");

  // 辅助脚本：创建一个真实 AF_UNIX 失效 socket 文件（bind 后立即 close）
  const createDeadSocket = (sockPath) => {
    const r = spawnSync(
      "python3",
      [
        "-c",
        `import socket, sys; s = socket.socket(socket.AF_UNIX, socket.SOCK_STREAM); s.bind(sys.argv[1]); s.close()`,
        sockPath,
      ],
      { encoding: "utf8" }
    );
    assert.equal(r.status, 0, `failed to create dead socket: ${r.stderr}`);
  };

  // 目标主进程脚本：接收 --user-data-dir=...，可选择派生一个忽略 SIGTERM 的顽固子 gador-bin
  const parentCode = `
import os, signal, subprocess, sys, time
ready_file = os.environ["G3_READY_FILE"]
spawn_stubborn = os.environ.get("G3_SPAWN_STUBBORN", "0") == "1"

child_pid = None
if spawn_stubborn:
    child_code = "import signal, time; signal.signal(signal.SIGTERM, signal.SIG_IGN); time.sleep(60)"
    child = subprocess.Popen([os.environ["G3_BIN"], "-c", child_code, "--type=renderer"])
    child_pid = child.pid

def on_term(_signum, _frame):
    os._exit(0)

signal.signal(signal.SIGTERM, on_term)
with open(ready_file + ".tmp", "w", encoding="utf-8") as fp:
    fp.write(f"{os.getpid()},{child_pid or ''}")
os.replace(ready_file + ".tmp", ready_file)
time.sleep(60)
`;

  const spawnedProcs = [];
  const spawnFakeTree = async (dataDir, spawnStubborn) => {
    const readyFile = path.join(dataDir, "ready.txt");
    const proc = spawn(
      fakeGadorBin,
      ["-c", parentCode, "--agent-daemon", "--ozone-platform=wayland", `--user-data-dir=${dataDir}`],
      {
        env: {
          ...process.env,
          G3_BIN: fakeGadorBin,
          G3_READY_FILE: readyFile,
          G3_SPAWN_STUBBORN: spawnStubborn ? "1" : "0",
        },
        stdio: "ignore",
      }
    );
    spawnedProcs.push(proc);
    const content = await waitForFile(readyFile, 3000, 20);
    assert.ok(content, `fake gador-bin tree failed to become ready in ${dataDir}`);
    const [mainStr, childStr] = content.trim().split(",");
    return {
      proc,
      mainPid: Number(mainStr),
      childPid: childStr ? Number(childStr) : null,
    };
  };

  const isPidAlive = (pid) => {
    try {
      process.kill(pid, 0);
      // 进一步检查是否已成为僵尸
      const status = fs.readFileSync(`/proc/${pid}/status`, "utf8");
      const line = status.split("\n").find((l) => l.startsWith("State:"));
      return !(line && line.includes("Z"));
    } catch {
      return false;
    }
  };

  let bystander = null;
  let tree1 = null;
  let tree2 = null;

  try {
    // 0) 启动旁观者进程（指向不同 --user-data-dir）
    bystander = await spawnFakeTree(dataDirBystander, false);
    assert.ok(isPidAlive(bystander.mainPid), "bystander must be alive initially");

    // 1) 测试 stop_gador(graceful=True, timeout_sec=0.6)
    tree1 = await spawnFakeTree(dataDirGraceful, true);
    assert.ok(tree1.childPid && isPidAlive(tree1.childPid), "stubborn child must be alive initially");
    const lock1 = path.join(dataDirGraceful, "SingletonLock");
    fs.symlinkSync(`${os.hostname()}-${tree1.mainPid}`, lock1);
    createDeadSocket(sockGraceful);

    const stopPy = `
import json, sys
import gador_process as gp
res = gp.stop_gador(
    data_dir=sys.argv[1],
    socket_path=sys.argv[2],
    graceful=(sys.argv[3] == "true"),
    timeout_sec=float(sys.argv[4]),
)
print(json.dumps(res))
`;

    const res1 = await runPythonAsync(stopPy, [dataDirGraceful, sockGraceful, "true", "0.6"]);
    assert.equal(res1.status, 0, `stop_gador(graceful=True) failed: ${res1.stderr}`);
    const out1 = JSON.parse(res1.stdout);

    assert.ok(out1.stopped_pids.includes(tree1.mainPid), `mainPid should be gracefully stopped: ${res1.stdout}`);
    assert.ok(out1.killed_pids.includes(tree1.childPid), `stubborn child should be escalated to SIGKILL: ${res1.stdout}`);
    assert.deepEqual(out1.remaining_pids, []);
    assert.throws(
      () => fs.lstatSync(lock1),
      { code: "ENOENT" },
      "SingletonLock symlink must be removed after graceful stop",
    );
    assert.ok(out1.cleaned_files.includes(lock1), "cleaned_files must record removed SingletonLock");
    assert.throws(
      () => fs.lstatSync(sockGraceful),
      { code: "ENOENT" },
      "dead socket must be removed after graceful stop",
    );
    assert.ok(!isPidAlive(tree1.mainPid), "mainPid must no longer be alive");
    assert.ok(!isPidAlive(tree1.childPid), "stubborn child must no longer be alive");
    assert.ok(isPidAlive(bystander.mainPid), "bystander gador-bin MUST stay alive after graceful stop");

    // 2) 测试 stop_gador(graceful=False) 立即 SIGKILL 另一棵隔离进程树
    tree2 = await spawnFakeTree(dataDirKill, true);
    assert.ok(tree2.childPid && isPidAlive(tree2.childPid), "tree2 child must be alive initially");
    const lock2 = path.join(dataDirKill, "SingletonLock");
    fs.symlinkSync(`${os.hostname()}-${tree2.mainPid}`, lock2);
    createDeadSocket(sockKill);

    const res2 = await runPythonAsync(stopPy, [dataDirKill, sockKill, "false", "0.6"]);
    assert.equal(res2.status, 0, `stop_gador(graceful=False) failed: ${res2.stderr}`);
    const out2 = JSON.parse(res2.stdout);

    assert.deepEqual(out2.stopped_pids, []);
    assert.ok(out2.killed_pids.includes(tree2.mainPid), `tree2 mainPid should be in killed_pids: ${res2.stdout}`);
    assert.ok(out2.killed_pids.includes(tree2.childPid), `tree2 childPid should be in killed_pids: ${res2.stdout}`);
    assert.deepEqual(out2.remaining_pids, []);
    assert.throws(
      () => fs.lstatSync(lock2),
      { code: "ENOENT" },
      "SingletonLock symlink must be removed after force kill",
    );
    assert.ok(out2.cleaned_files.includes(lock2), "cleaned_files must record removed SingletonLock");
    assert.throws(
      () => fs.lstatSync(sockKill),
      { code: "ENOENT" },
      "dead socket must be removed after force kill",
    );
    assert.ok(!isPidAlive(tree2.mainPid), "tree2 mainPid must no longer be alive");
    assert.ok(!isPidAlive(tree2.childPid), "tree2 childPid must no longer be alive");
    assert.ok(isPidAlive(bystander.mainPid), "bystander gador-bin MUST stay alive after force kill");
  } finally {
    for (const p of spawnedProcs) {
      try {
        p.kill("SIGKILL");
      } catch {}
    }
    for (const pid of [tree1?.childPid, tree2?.childPid, bystander?.mainPid]) {
      if (pid) {
        try {
          process.kill(pid, "SIGKILL");
        } catch {}
      }
    }
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

// ============================================================================
// G4 — CLI --status & headless guard + Stub launcher integration
// ============================================================================
test("G4: CLI --status JSON output and headless display guard", () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "gador-g4-cli-"));
  const emptyDataDir = path.join(tmpDir, "empty-profile");
  const missingSock = path.join(tmpDir, "missing.sock");
  fs.mkdirSync(emptyDataDir, { recursive: true });

  try {
    // 1) --status 无头输出合法 JSON
    const statusRes = spawnSync(
      "python3",
      [BG_WINDOW_SCRIPT, "--status", "--data-dir", emptyDataDir, "--socket", missingSock],
      {
        env: { PATH: process.env.PATH || "/usr/bin:/bin", HOME: tmpDir },
        encoding: "utf8",
        timeout: 10000,
      }
    );
    assert.equal(statusRes.error, undefined);
    assert.equal(statusRes.status, 0, `--status exited ${statusRes.status}: ${statusRes.stderr}`);
    const parsed = JSON.parse(statusRes.stdout);
    assert.equal(parsed.running, false);
    assert.equal(parsed.mode, "stopped");
    assert.equal(parsed.uds.reachable, false);

    // 2) 无 WAYLAND_DISPLAY 且无 DISPLAY 时，直接启动 GUI 模式应非零退出并输出清晰 stderr
    const headlessRes = spawnSync(
      "python3",
      [BG_WINDOW_SCRIPT, "--data-dir", emptyDataDir, "--socket", missingSock],
      {
        env: { PATH: process.env.PATH || "/usr/bin:/bin", HOME: tmpDir },
        encoding: "utf8",
        timeout: 10000,
      }
    );
    assert.equal(headlessRes.error, undefined);
    assert.notEqual(headlessRes.status, 0, "GUI launch without display must exit non-zero");
    assert.match(
      headlessRes.stderr,
      /WAYLAND_DISPLAY|DISPLAY|图形会话/,
      `expected clear display guard message on stderr, got: ${headlessRes.stderr}`
    );
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test("G4: bin/gador launcher forwards --bg/--monitor and autostart-triggers bg tray with guards", async () => {
  const stub = createStubDistWithBg();
  const baseEnv = () => ({
    PATH: process.env.PATH || "/usr/bin:/bin",
    HOME: stub.tmpDir,
    XDG_CONFIG_HOME: path.join(stub.tmpDir, "cfg"),
    XDG_RUNTIME_DIR: stub.runtimeDir,
    GADOR_VPN_NO_AUTO: "1",
  });

  try {
    // 1) gador --bg --status -> 转发给 bin/gador-bg --status
    const bgRes = spawnSync(stub.launcher, ["--bg", "--status"], {
      env: baseEnv(),
      encoding: "utf8",
      timeout: 10000,
    });
    assert.equal(bgRes.status, 0, `--bg failed: ${bgRes.stderr}`);
    assert.deepEqual(JSON.parse(bgRes.stdout).argv, ["--status"]);

    // 2) gador --monitor --foo -> 转发给 bin/gador-bg --foo
    const monRes = spawnSync(stub.launcher, ["--monitor", "--foo"], {
      env: baseEnv(),
      encoding: "utf8",
      timeout: 10000,
    });
    assert.equal(monRes.status, 0, `--monitor failed: ${monRes.stderr}`);
    assert.deepEqual(JSON.parse(monRes.stdout).argv, ["--foo"]);

    // 3) 默认 Wayland daemon 应自动触发 bin/gador-bg --tray --data-dir ... --socket ...
    const markerWayland = path.join(stub.tmpDir, "tray-wayland.json");
    const expectedDataDir = path.join(stub.tmpDir, "cfg", "gador");
    const expectedSocket = path.join(stub.runtimeDir, "gador", "ctl.sock");
    const daemonRes = spawnSync(stub.launcher, [], {
      env: {
        ...baseEnv(),
        WAYLAND_DISPLAY: "wayland-1",
        STUB_BG_MARKER: markerWayland,
      },
      encoding: "utf8",
      timeout: 10000,
    });
    assert.equal(daemonRes.status, 0, `default daemon failed: ${daemonRes.stderr}`);
    const markerContent = await waitForFile(markerWayland, 2500, 25);
    assert.ok(markerContent, "expected bin/gador-bg to be autostarted in Wayland daemon mode");
    const trayPayload = JSON.parse(markerContent);
    assert.deepEqual(trayPayload.argv, [
      "--tray",
      "--data-dir",
      expectedDataDir,
      "--socket",
      expectedSocket,
    ]);

    // 4) GADOR_BG_TRAY=0 禁止自动拉起 bin/gador-bg
    const markerDisabled = path.join(stub.tmpDir, "tray-disabled.json");
    const disabledRes = spawnSync(stub.launcher, [], {
      env: {
        ...baseEnv(),
        WAYLAND_DISPLAY: "wayland-1",
        GADOR_BG_TRAY: "0",
        STUB_BG_MARKER: markerDisabled,
      },
      encoding: "utf8",
      timeout: 10000,
    });
    assert.equal(disabledRes.status, 0, `GADOR_BG_TRAY=0 failed: ${disabledRes.stderr}`);
    await sleep(300);
    assert.equal(fs.existsSync(markerDisabled), false, "bin/gador-bg must NOT be invoked when GADOR_BG_TRAY=0");

    // 5) GADOR_DAEMON_DISPLAY=headless 禁止自动拉起 bin/gador-bg
    const markerHeadless = path.join(stub.tmpDir, "tray-headless.json");
    const headlessRes = spawnSync(stub.launcher, [], {
      env: {
        ...baseEnv(),
        WAYLAND_DISPLAY: "wayland-1",
        GADOR_DAEMON_DISPLAY: "headless",
        STUB_BG_MARKER: markerHeadless,
      },
      encoding: "utf8",
      timeout: 10000,
    });
    assert.equal(headlessRes.status, 0, `headless daemon failed: ${headlessRes.stderr}`);
    await sleep(300);
    assert.equal(
      fs.existsSync(markerHeadless),
      false,
      "bin/gador-bg must NOT be invoked in headless daemon mode"
    );
  } finally {
    stub.cleanup();
  }
});

// ============================================================================
// G6 — supersede_headless_daemon cleans stale locks & stuck desktop blockers,
//      while preserving healthy responsive desktop instances
// ============================================================================
test("G6: launcher supersedes stuck unresponsive desktop gador-bin and dead locks, spares healthy desktop", async () => {
  const pyBin = spawnSync("which", ["python3"], { encoding: "utf8" }).stdout.trim();
  assert.ok(pyBin && fs.existsSync(pyBin), "python3 executable must exist");

  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "gador-g6-"));
  const launcherPath = path.join(tmpDir, "bin", "gador");
  const trayDir = path.join(tmpDir, "clients", "tray");
  fs.mkdirSync(path.dirname(launcherPath), { recursive: true });
  fs.mkdirSync(trayDir, { recursive: true });
  fs.writeFileSync(launcherPath, readLauncherSource(), { mode: 0o755 });
  fs.copyFileSync(path.join(TRAY_DIR, "gador_process.py"), path.join(trayDir, "gador_process.py"));

  // 提取 supersede_headless_daemon 函数并在隔离环境中异步调用（避免阻塞同进程 mockUds 事件循环）
  const runSupersede = (dataDir, sockPath) =>
    new Promise((resolve, reject) => {
      const script = `
        set -euo pipefail
        ROOT="${tmpDir}"
        eval "$(awk '/^supersede_headless_daemon\\(\\) \\{/,/^\\}/' "${launcherPath}")"
        supersede_headless_daemon "$1" "$2"
      `;
      const child = spawn("bash", ["-c", script, "_", dataDir, sockPath], {
        stdio: ["ignore", "pipe", "pipe"],
      });
      let stdout = "";
      let stderr = "";
      const timer = setTimeout(() => {
        child.kill("SIGKILL");
        reject(new Error(`runSupersede timed out: ${stderr}`));
      }, 10000);
      child.stdout.on("data", (d) => (stdout += d.toString("utf8")));
      child.stderr.on("data", (d) => (stderr += d.toString("utf8")));
      child.on("error", (err) => {
        clearTimeout(timer);
        reject(err);
      });
      child.on("close", (status) => {
        clearTimeout(timer);
        resolve({ status, stdout, stderr });
      });
    });

  const fakeGadorBin = path.join(tmpDir, "gador-bin");
  fs.symlinkSync(pyBin, fakeGadorBin);

  const isPidAlive = (pid) => {
    try {
      process.kill(pid, 0);
      const status = fs.readFileSync(`/proc/${pid}/status`, "utf8");
      const line = status.split("\n").find((l) => l.startsWith("State:"));
      return !(line && line.includes("Z"));
    } catch {
      return false;
    }
  };

  const procs = [];
  try {
    // 1) 死锁文件（指向不存在的 PID）：应被自动清理
    const deadDir = path.join(tmpDir, "dead-data");
    fs.mkdirSync(deadDir, { recursive: true });
    const deadLock = path.join(deadDir, "SingletonLock");
    fs.symlinkSync(`${os.hostname()}-99999999`, deadLock);
    const deadRes = await runSupersede(deadDir, path.join(tmpDir, "dead.sock"));
    assert.equal(deadRes.status, 0, `dead lock supersede failed: ${deadRes.stderr}`);
    assert.equal(fs.existsSync(deadLock), false, "dead SingletonLock must be removed");

    // 2) 卡死的桌面 gador-bin（无 UDS 响应）：应被自动清理终止
    const stuckDir = path.join(tmpDir, "stuck-data");
    fs.mkdirSync(stuckDir, { recursive: true });
    const stuckSock = path.join(tmpDir, "stuck.sock");
    const stuckProc = spawn(
      fakeGadorBin,
      ["-c", "import time; time.sleep(60)", "--ozone-platform=wayland", `--user-data-dir=${stuckDir}`],
      { stdio: "ignore" }
    );
    procs.push(stuckProc);
    await sleep(150);
    assert.ok(isPidAlive(stuckProc.pid), "stuck fake gador-bin should be alive initially");
    const stuckLock = path.join(stuckDir, "SingletonLock");
    fs.symlinkSync(`${os.hostname()}-${stuckProc.pid}`, stuckLock);

    const stuckRes = await runSupersede(stuckDir, stuckSock);
    assert.equal(stuckRes.status, 0, `stuck desktop supersede failed: ${stuckRes.stderr}`);
    assert.ok(!isPidAlive(stuckProc.pid), "stuck unresponsive desktop gador-bin must be terminated");
    assert.equal(fs.existsSync(stuckLock), false, "stuck SingletonLock must be removed");

    // 3) 健康的桌面 gador-bin（UDS 可达）：绝不能被误杀
    const healthyDir = path.join(tmpDir, "healthy-data");
    fs.mkdirSync(healthyDir, { recursive: true });
    const healthySock = path.join(tmpDir, "healthy.sock");
    const mockUds = net.createServer((conn) => {
      const dec = new FrameDecoder();
      conn.on("data", (chunk) => {
        for (const msg of dec.push(chunk)) {
          if (msg.method === "agent.capabilities") {
            conn.write(encodeFrame({ id: msg.id, result: { runtimeMode: "desktop", viewMountAvailable: true } }));
          } else if (msg.method === "space.list") {
            conn.write(encodeFrame({ id: msg.id, result: { spaces: [] } }));
          }
        }
      });
    });
    await new Promise((resolve) => mockUds.listen(healthySock, resolve));
    try {
      const healthyProc = spawn(
        fakeGadorBin,
        ["-c", "import time; time.sleep(60)", "--ozone-platform=wayland", `--user-data-dir=${healthyDir}`],
        { stdio: "ignore" }
      );
      procs.push(healthyProc);
      await sleep(150);
      const healthyLock = path.join(healthyDir, "SingletonLock");
      fs.symlinkSync(`${os.hostname()}-${healthyProc.pid}`, healthyLock);

      const healthyRes = await runSupersede(healthyDir, healthySock);
      assert.equal(healthyRes.status, 0, `healthy desktop check failed: ${healthyRes.stderr}`);
      assert.ok(isPidAlive(healthyProc.pid), "healthy responsive desktop gador-bin MUST stay alive");
      assert.ok(fs.lstatSync(healthyLock).isSymbolicLink(), "healthy SingletonLock MUST remain intact");
    } finally {
      await new Promise((resolve) => mockUds.close(resolve));
    }
  } finally {
    for (const p of procs) {
      try {
        process.kill(p.pid, "SIGKILL");
      } catch {}
    }
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});
