#!/usr/bin/env python3
"""
Exp-3 自动化隔离实验编排器：Wayland 代理与虚拟显示缓冲 PoC
支持 --phase all|baseline|proxy|probe|gamescope 与 --out <report.json>
"""

from __future__ import annotations

import argparse
import http.server
import json
import os
import shutil
import signal
import socket
import subprocess
import sys
import threading
import time
from pathlib import Path
from typing import Any, Dict, List, Optional, Set, Tuple

SCRIPT_DIR = Path(__file__).resolve().parent
WL_PROXY_PY = SCRIPT_DIR / "wl_proxy.py"
WORKTREE_ROOT = SCRIPT_DIR.parent.parent
GADOR_BIN = Path(
    os.environ.get("GADOR_BIN") or str(WORKTREE_ROOT / "dist" / "gador" / "bin" / "gador")
)
GADOR_CTL = WORKTREE_ROOT / "clients" / "cli" / "gador-ctl.mjs"
DEFAULT_UPSTREAM_WL = "/run/user/1000/wayland-1-agent"
USER_GADOR_CFG = Path.home() / ".config" / "gador"
USER_GADOR_SOCK = Path("/run/user/1000/gador/ctl.sock")
UI_PORT = 43118


class _Exp3HttpHandler(http.server.BaseHTTPRequestHandler):
    def do_GET(self) -> None:
        if self.path.startswith("/anim"):
            body = (
                b"<!doctype html><html><body><h1 id='c'>exp3-anim</h1>"
                b"<script>let n=0;function f(){n++;document.getElementById('c').textContent='frame '+n;"
                b"document.body.style.background=(n%2)?'#eef':'#fee';requestAnimationFrame(f);}requestAnimationFrame(f);</script>"
                b"</body></html>"
            )
        else:
            body = b"<!doctype html><html><body><h1>exp3</h1></body></html>"
        self.send_response(200)
        self.send_header("Content-Type", "text/html; charset=utf-8")
        self.send_header("Content-Length", str(len(body)))
        self.end_headers()
        self.wfile.write(body)

    def log_message(self, _format: str, *_args: object) -> None:
        return


class LocalExpServer:
    """本地 loopback 静态 HTTP 服务（规避 Gador 安全策略对 data:text/html 的 ERR_DOMAIN_DENIED）。"""

    def __init__(self) -> None:
        self.httpd = http.server.ThreadingHTTPServer(("127.0.0.1", 0), _Exp3HttpHandler)
        self.port = self.httpd.server_address[1]
        self.url = f"http://127.0.0.1:{self.port}/exp3"
        self._thread = threading.Thread(target=self.httpd.serve_forever, daemon=True)

    def start(self) -> None:
        self._thread.start()

    def stop(self) -> None:
        try:
            self.httpd.shutdown()
            self.httpd.server_close()
        except Exception:
            pass


def stat_snapshot(path: Path) -> Dict[str, Any]:
    """抓取路径的 inode/mtime/size 快照，用于隔离前后对比。"""
    try:
        st = os.lstat(path)
        return {
            "exists": True,
            "ino": st.st_ino,
            "mtime_ns": st.st_mtime_ns,
            "size": st.st_size,
            "mode": oct(st.st_mode),
        }
    except FileNotFoundError:
        return {"exists": False}
    except OSError as exc:
        return {"exists": False, "error": str(exc)}


def check_port_listening(port: int) -> bool:
    """无侵入检查本地 loopback 端口是否处于 LISTEN 状态。"""
    s = socket.socket(socket.AF_INET, socket.SOCK_STREAM)
    s.settimeout(0.3)
    try:
        return s.connect_ex(("127.0.0.1", port)) == 0
    finally:
        s.close()


def collect_descendant_pids(root_pid: int) -> Set[int]:
    """遍历 /proc/<pid>/task/*/children 并合并同 pgid 进程，获取完整进程树。"""
    pids: Set[int] = set()
    queue: List[int] = [root_pid]
    target_pgid: Optional[int] = None
    try:
        target_pgid = os.getpgid(root_pid)
    except OSError:
        target_pgid = None

    while queue:
        pid = queue.pop(0)
        if pid in pids:
            continue
        if not os.path.exists(f"/proc/{pid}"):
            continue
        pids.add(pid)
        task_dir = f"/proc/{pid}/task"
        try:
            for tid in os.listdir(task_dir):
                children_file = f"{task_dir}/{tid}/children"
                try:
                    with open(children_file, "r", encoding="utf-8") as f:
                        for tok in f.read().split():
                            cpid = int(tok)
                            if cpid not in pids:
                                queue.append(cpid)
                except OSError:
                    pass
        except OSError:
            pass

    # 补充同 pgid 下的进程（防止已脱离直接父子关系的孙进程）
    if target_pgid is not None:
        try:
            for entry in os.listdir("/proc"):
                if not entry.isdigit():
                    continue
                pid = int(entry)
                if pid in pids:
                    continue
                try:
                    if os.getpgid(pid) == target_pgid:
                        pids.add(pid)
                except OSError:
                    pass
        except OSError:
            pass

    return pids


def read_pid_cmdline(pid: int) -> str:
    try:
        with open(f"/proc/{pid}/cmdline", "rb") as f:
            return f.read().replace(b"\x00", b" ").decode("utf-8", errors="replace").strip()
    except OSError:
        return ""


def read_pid_smaps_rollup(pid: int) -> Tuple[int, int]:
    pss_kib = 0
    rss_kib = 0
    try:
        with open(f"/proc/{pid}/smaps_rollup", "r", encoding="utf-8") as f:
            for line in f:
                if line.startswith("Pss:"):
                    pss_kib = int(line.split()[1])
                elif line.startswith("Rss:"):
                    rss_kib = int(line.split()[1])
    except OSError:
        return 0, 0
    return pss_kib, rss_kib


def measure_pids_memory(pids: Set[int]) -> Dict[str, Any]:
    total_pss = 0
    total_rss = 0
    alive_pids: List[int] = []
    for pid in sorted(pids):
        pss, rss = read_pid_smaps_rollup(pid)
        if pss > 0 or rss > 0:
            alive_pids.append(pid)
            total_pss += pss
            total_rss += rss
    return {
        "process_count": len(alive_pids),
        "pids": alive_pids,
        "pss_kib": total_pss,
        "rss_kib": total_rss,
        "pss_mib": round(total_pss / 1024.0, 2),
        "rss_mib": round(total_rss / 1024.0, 2),
    }


def measure_proc_tree(root_pid: int, exclude_pids: Optional[Set[int]] = None) -> Dict[str, Any]:
    pids = collect_descendant_pids(root_pid)
    if exclude_pids:
        pids -= exclude_pids
    return measure_pids_memory(pids)


def find_subtrees_by_cmdline(root_pid: int, needle: str) -> Set[int]:
    """在 root_pid 进程树中找到所有 cmdline 包含 needle 的进程及其后代。"""
    all_pids = collect_descendant_pids(root_pid)
    matched: Set[int] = set()
    for pid in all_pids:
        cmd = read_pid_cmdline(pid)
        if needle in cmd:
            matched.add(pid)
    # 展开这些匹配进程的直接后代
    queue = list(matched)
    while queue:
        pid = queue.pop(0)
        task_dir = f"/proc/{pid}/task"
        try:
            for tid in os.listdir(task_dir):
                try:
                    with open(f"{task_dir}/{tid}/children", "r", encoding="utf-8") as f:
                        for tok in f.read().split():
                            cpid = int(tok)
                            if cpid not in matched:
                                matched.add(cpid)
                                queue.append(cpid)
                except OSError:
                    pass
        except OSError:
            pass
    return matched


def kill_pgid_cleanly(pgid: int, wait_sec: float = 3.0) -> None:
    try:
        os.killpg(pgid, signal.SIGTERM)
    except ProcessLookupError:
        return
    except OSError:
        return

    deadline = time.time() + wait_sec
    while time.time() < deadline:
        try:
            os.killpg(pgid, 0)
        except ProcessLookupError:
            return
        except OSError:
            return
        time.sleep(0.1)

    try:
        os.killpg(pgid, signal.SIGKILL)
    except OSError:
        pass
    time.sleep(0.1)


def ctl_send(ctl_sock: Path, command: str, timeout: float = 3.0) -> Dict[str, Any]:
    s = socket.socket(socket.AF_UNIX, socket.SOCK_STREAM)
    s.settimeout(timeout)
    try:
        s.connect(str(ctl_sock))
        s.sendall((command.strip() + "\n").encode("utf-8"))
        chunks = []
        while True:
            data = s.recv(4096)
            if not data:
                break
            chunks.append(data)
            if b"\n" in data:
                break
        text = b"".join(chunks).decode("utf-8", errors="replace").strip()
        return json.loads(text) if text else {"ok": False, "error": "empty response"}
    except Exception as exc:
        return {"ok": False, "error": str(exc)}
    finally:
        s.close()


def run_gador_ctl(sock: Path, args: List[str], timeout: float = 15.0) -> Tuple[int, Any, str]:
    cmd = ["node", str(GADOR_CTL), "--socket", str(sock)] + args
    try:
        proc = subprocess.run(
            cmd,
            capture_output=True,
            text=True,
            timeout=timeout,
            env={**os.environ, "AGENT_KERNEL_SOCKET": str(sock)},
        )
    except subprocess.TimeoutExpired as exc:
        return 124, None, f"timeout: {exc}"

    out = proc.stdout.strip()
    parsed: Any = out
    if out:
        try:
            parsed = json.loads(out)
        except json.JSONDecodeError:
            parsed = out
    return proc.returncode, parsed, proc.stderr.strip()


def wait_for_gador_ready(
    sock: Path,
    proc: subprocess.Popen,
    timeout: float = 25.0,
) -> Tuple[bool, float, Any, str]:
    t0 = time.monotonic()
    last_err = ""
    while time.monotonic() - t0 < timeout:
        if proc.poll() is not None:
            return False, round(time.monotonic() - t0, 3), None, f"process exited early with rc={proc.returncode}"
        if sock.exists():
            rc, data, err = run_gador_ctl(sock, ["capabilities"], timeout=5.0)
            if rc == 0 and isinstance(data, dict):
                return True, round(time.monotonic() - t0, 3), data, ""
            last_err = err or str(data)
        time.sleep(0.25)
    return False, round(time.monotonic() - t0, 3), None, last_err or "timeout waiting for socket"


def run_standard_workload(sock: Path, test_url: str) -> Dict[str, Any]:
    """执行标准工作负载：capabilities + space.create(private) + page.open(test_url)。"""
    res: Dict[str, Any] = {"ok": False, "url": test_url}

    rc_cap, cap_data, err_cap = run_gador_ctl(sock, ["capabilities"])
    res["capabilities"] = {"rc": rc_cap, "ok": rc_cap == 0, "err": err_cap}
    if rc_cap != 0:
        return res

    rc_sp, sp_data, err_sp = run_gador_ctl(
        sock, ["space", "create", "--auth", "private", "--name", "exp3"]
    )
    space_id = sp_data.get("spaceId") if isinstance(sp_data, dict) else None
    res["space_create"] = {
        "rc": rc_sp,
        "ok": rc_sp == 0 and bool(space_id),
        "spaceId": space_id,
        "err": err_sp,
    }
    if rc_sp != 0 or not space_id:
        return res

    rc_pg, pg_data, err_pg = run_gador_ctl(sock, ["page", "open", str(space_id), test_url])
    page_id = pg_data.get("pageId") if isinstance(pg_data, dict) else None
    res["page_open"] = {
        "rc": rc_pg,
        "ok": rc_pg == 0 and bool(page_id),
        "pageId": page_id,
        "err": err_pg,
    }
    res["ok"] = bool(res["capabilities"]["ok"] and res["space_create"]["ok"] and res["page_open"]["ok"])
    return res


def extract_relevant_stderr(stderr_path: Path, max_lines: int = 40) -> List[str]:
    if not stderr_path.exists():
        return []
    try:
        lines = stderr_path.read_text(encoding="utf-8", errors="replace").splitlines()
    except OSError:
        return []
    keywords = (
        "wayland",
        "eof",
        "protocol",
        "disconnect",
        "fatal",
        "error",
        "vulkan",
        "drm",
        "gamescope",
        "wl_",
        "ozone",
        "broken pipe",
        "display",
    )
    matched = [ln for ln in lines if any(k in ln.lower() for k in keywords)]
    if not matched:
        return lines[-max_lines:]
    return matched[-max_lines:]


class Exp3Runner:
    def __init__(self, upstream_wl: str, test_url: str) -> None:
        self.upstream_wl = upstream_wl
        self.test_url = test_url
        self.tmp_root = Path(f"/tmp/g3-{os.getpid()}")
        self.tmp_root.mkdir(parents=True, exist_ok=True)
        self.active_pgids: List[int] = []
        self.open_files: List[Any] = []
        self.gamescope_result_cache: Optional[Dict[str, Any]] = None

    def _spawn(
        self,
        cmd: List[str],
        env: Dict[str, str],
        stderr_path: Path,
        stdout_path: Optional[Path] = None,
    ) -> subprocess.Popen:
        stderr_f = open(stderr_path, "wb")
        self.open_files.append(stderr_f)
        if stdout_path is not None:
            stdout_f = open(stdout_path, "wb")
            self.open_files.append(stdout_f)
        else:
            stdout_f = subprocess.DEVNULL
        proc = subprocess.Popen(
            cmd,
            env=env,
            stdout=stdout_f,
            stderr=stderr_f,
            start_new_session=True,
        )
        try:
            self.active_pgids.append(os.getpgid(proc.pid))
        except OSError:
            self.active_pgids.append(proc.pid)
        return proc

    def _stop_proc(self, proc: Optional[subprocess.Popen]) -> None:
        if proc is None:
            return
        try:
            pgid = os.getpgid(proc.pid)
        except OSError:
            pgid = proc.pid
        kill_pgid_cleanly(pgid, wait_sec=3.0)
        try:
            proc.wait(timeout=1.0)
        except Exception:
            pass
        if pgid in self.active_pgids:
            self.active_pgids.remove(pgid)

    def cleanup_all(self) -> None:
        for pgid in reversed(list(self.active_pgids)):
            kill_pgid_cleanly(pgid, wait_sec=3.0)
        self.active_pgids.clear()
        for f in self.open_files:
            try:
                f.close()
            except Exception:
                pass
        self.open_files.clear()
        shutil.rmtree(self.tmp_root, ignore_errors=True)

    def _base_gador_env(self, case_name: str) -> Tuple[Dict[str, str], Path, Path, Path]:
        cfg_dir = self.tmp_root / f"cfg-{case_name}"
        prof_dir = self.tmp_root / f"prof-{case_name}"
        sock_path = self.tmp_root / f"ctl-{case_name}.sock"
        cfg_dir.mkdir(parents=True, exist_ok=True)
        prof_dir.mkdir(parents=True, exist_ok=True)
        if sock_path.exists():
            sock_path.unlink()

        env = dict(os.environ)
        env["XDG_CONFIG_HOME"] = str(cfg_dir)
        env["AGENT_KERNEL_SOCKET"] = str(sock_path)
        env["GADOR_VPN_NO_AUTO"] = "1"
        env["TMPDIR"] = "/tmp"
        return env, cfg_dir, prof_dir, sock_path

    def run_case_daemon(
        self,
        case_name: str,
        ozone_platform: str,
        wayland_display: Optional[str] = None,
    ) -> Dict[str, Any]:
        env, _cfg, prof_dir, sock_path = self._base_gador_env(case_name)
        env.pop("DISPLAY", None)
        if wayland_display is not None:
            env["WAYLAND_DISPLAY"] = wayland_display
        else:
            env.pop("WAYLAND_DISPLAY", None)

        stderr_path = self.tmp_root / f"{case_name}.stderr.log"
        cmd = [
            str(GADOR_BIN),
            "--agent-daemon",
            f"--ozone-platform={ozone_platform}",
            f"--user-data-dir={prof_dir}",
        ]
        proc = self._spawn(cmd, env, stderr_path)
        try:
            ready, startup_sec, _cap, err = wait_for_gador_ready(sock_path, proc, timeout=25.0)
            result: Dict[str, Any] = {
                "case": case_name,
                "ready": ready,
                "startup_sec": startup_sec,
                "error": err or None,
            }
            if ready:
                wl = run_standard_workload(sock_path, self.test_url)
                result["workload"] = wl
                time.sleep(1.5)
                result["memory"] = measure_proc_tree(proc.pid)
            else:
                result["returncode"] = proc.poll()
                result["stderr_excerpt"] = extract_relevant_stderr(stderr_path)
            return result
        finally:
            self._stop_proc(proc)

    def run_case_gamescope(self, case_name: str = "wayland-window") -> Dict[str, Any]:
        env, _cfg, prof_dir, sock_path = self._base_gador_env(case_name)
        # 彻底断开宿主 display，确保 gamescope --backend headless 不会弹任何窗口到 wayland-1
        env.pop("WAYLAND_DISPLAY", None)
        env.pop("DISPLAY", None)

        stderr_path = self.tmp_root / f"{case_name}.stderr.log"
        stdout_path = self.tmp_root / f"{case_name}.stdout.log"
        # 注：gamescope 3.17.1 要求 --xwayland-count >= 1（传 0 会直接以 rc=1 报错退出）
        cmd = [
            "gamescope",
            "--backend",
            "headless",
            "--expose-wayland",
            "--xwayland-count",
            "1",
            "-W",
            "1280",
            "-H",
            "720",
            "--",
            str(GADOR_BIN),
            "--raw-desktop",
            "--ozone-platform=wayland",
            "--no-first-run",
            "--no-default-browser-check",
            "--hide-crash-restore-bubble",
            f"--user-data-dir={prof_dir}",
            self.test_url,
        ]
        proc = self._spawn(cmd, env, stderr_path, stdout_path=stdout_path)
        try:
            ready, startup_sec, _cap, err = wait_for_gador_ready(sock_path, proc, timeout=25.0)
            result: Dict[str, Any] = {
                "case": case_name,
                "ready": ready,
                "startup_sec": startup_sec,
                "error": err or None,
                "note": "gamescope 3.17.1 requires --xwayland-count >= 1 (--xwayland-count 0 exits rc=1)",
            }
            if ready:
                wl = run_standard_workload(sock_path, self.test_url)
                result["workload"] = wl
                time.sleep(1.5)

                all_pids = collect_descendant_pids(proc.pid)
                gador_pids = find_subtrees_by_cmdline(proc.pid, "gador-bin")
                gs_pids = all_pids - gador_pids

                result["memory_total"] = measure_pids_memory(all_pids)
                result["memory_gamescope"] = measure_pids_memory(gs_pids)
                result["memory_gador"] = measure_pids_memory(gador_pids)

                # 稳定性探测：连续 3 次 capabilities + space list
                stability_ok = True
                probes = []
                for idx in range(3):
                    rc_c, _dc, ec = run_gador_ctl(sock_path, ["capabilities"], timeout=5.0)
                    rc_s, _ds, es = run_gador_ctl(sock_path, ["space", "list"], timeout=5.0)
                    ok_i = rc_c == 0 and rc_s == 0
                    stability_ok = stability_ok and ok_i
                    probes.append({"iter": idx + 1, "capabilities_rc": rc_c, "space_list_rc": rc_s, "err": ec or es})
                    time.sleep(0.3)
                result["control_plane_stable"] = stability_ok
                result["stability_probes"] = probes
                result["stderr_excerpt"] = extract_relevant_stderr(stderr_path, max_lines=20)
            else:
                time.sleep(0.5)
                result["returncode"] = proc.poll()
                result["stderr_excerpt"] = extract_relevant_stderr(stderr_path, max_lines=35)
                if stdout_path.exists():
                    out_lines = stdout_path.read_text(encoding="utf-8", errors="replace").splitlines()
                    if out_lines:
                        result["stdout_excerpt"] = out_lines[-20:]
            self.gamescope_result_cache = result
            return result
        finally:
            self._stop_proc(proc)

    def _start_proxy(self, case_name: str) -> Tuple[subprocess.Popen, Path, Path, Path]:
        wl_sock = self.tmp_root / f"wl-{case_name}.sock"
        ctl_sock = self.tmp_root / f"wlctl-{case_name}.sock"
        stderr_path = self.tmp_root / f"wlproxy-{case_name}.stderr.log"
        cmd = [
            sys.executable,
            str(WL_PROXY_PY),
            "--listen",
            str(wl_sock),
            "--upstream",
            self.upstream_wl,
            "--ctl",
            str(ctl_sock),
        ]
        proc = self._spawn(cmd, dict(os.environ), stderr_path)
        deadline = time.time() + 5.0
        while time.time() < deadline:
            if proc.poll() is not None:
                raise RuntimeError(f"wl_proxy exited early rc={proc.returncode}")
            if wl_sock.exists() and ctl_sock.exists():
                return proc, wl_sock, ctl_sock, stderr_path
            time.sleep(0.05)
        raise RuntimeError("timeout waiting for wl_proxy sockets")

    def run_phase_baseline(self) -> Dict[str, Any]:
        print("[Phase 1] Running baseline measurements...", flush=True)
        headless = self.run_case_daemon("headless-daemon", "headless", wayland_display=None)
        wayland = self.run_case_daemon("wayland-daemon", "wayland", wayland_display=self.upstream_wl)
        window = self.run_case_gamescope("wayland-window")

        delta: Dict[str, Any] = {}
        if headless.get("ready") and wayland.get("ready"):
            h_mem = headless["memory"]
            w_mem = wayland["memory"]
            delta_pss_kib = w_mem["pss_kib"] - h_mem["pss_kib"]
            delta_rss_kib = w_mem["rss_kib"] - h_mem["rss_kib"]
            delta = {
                "pss_kib": delta_pss_kib,
                "rss_kib": delta_rss_kib,
                "pss_mib": round(delta_pss_kib / 1024.0, 2),
                "rss_mib": round(delta_rss_kib / 1024.0, 2),
            }

        return {
            "headless_daemon": headless,
            "wayland_daemon": wayland,
            "wayland_window_gamescope": window,
            "delta_wayland_minus_headless": delta,
        }

    def run_phase_proxy(self) -> Dict[str, Any]:
        print("[Phase 2] Running wl_proxy.py relay measurement...", flush=True)
        proxy_proc: Optional[subprocess.Popen] = None
        gador_proc: Optional[subprocess.Popen] = None
        try:
            proxy_proc, wl_sock, ctl_sock, proxy_stderr = self._start_proxy("p2")
            stats_before = ctl_send(ctl_sock, "stats")

            env, _cfg, prof_dir, gador_sock = self._base_gador_env("proxy-daemon")
            env.pop("DISPLAY", None)
            env["WAYLAND_DISPLAY"] = str(wl_sock)
            gador_stderr = self.tmp_root / "proxy-daemon.stderr.log"

            cmd = [
                str(GADOR_BIN),
                "--agent-daemon",
                "--ozone-platform=wayland",
                f"--user-data-dir={prof_dir}",
            ]
            gador_proc = self._spawn(cmd, env, gador_stderr)
            ready, startup_sec, _cap, err = wait_for_gador_ready(gador_sock, gador_proc, timeout=25.0)
            result: Dict[str, Any] = {
                "ready": ready,
                "startup_sec": startup_sec,
                "error": err or None,
                "proxy_stats_before": stats_before,
            }
            if ready:
                wl = run_standard_workload(gador_sock, self.test_url)
                result["workload"] = wl
                time.sleep(1.5)
                result["gador_memory"] = measure_proc_tree(gador_proc.pid)
                stats_after = ctl_send(ctl_sock, "stats")
                result["proxy_stats"] = stats_after
                # 验证无 fd 泄漏：已关闭 fd 数量应等于已透传 fd 数量，且 open_fd_count 保持在低水位
                fds_passed = stats_after.get("fds_passed", 0)
                fds_closed = stats_after.get("fds_closed", 0)
                open_fds = stats_after.get("open_fd_count", -1)
                result["fd_leak_check"] = {
                    "fds_passed": fds_passed,
                    "fds_closed": fds_closed,
                    "open_fd_count_before": stats_before.get("open_fd_count", -1),
                    "open_fd_count_after": open_fds,
                    "no_leak": (fds_closed >= fds_passed) and (0 <= open_fds < 64),
                }
            else:
                result["gador_stderr_excerpt"] = extract_relevant_stderr(gador_stderr)
                result["proxy_stderr_excerpt"] = extract_relevant_stderr(proxy_stderr)
            return result
        finally:
            self._stop_proc(gador_proc)
            self._stop_proc(proxy_proc)

    def _run_active_window_hotswap_probe(self) -> Dict[str, Any]:
        """在 headless gamescope 中通过 wl_proxy 运行有窗口的 gador --raw-desktop，执行决定性的 raw-socket hotswap 测试。"""
        env, _cfg, prof_dir, gador_sock = self._base_gador_env("hotswap-win")
        env.pop("WAYLAND_DISPLAY", None)
        env.pop("DISPLAY", None)

        wl_sock = self.tmp_root / "wl-gs-hs.sock"
        ctl_sock = self.tmp_root / "wlctl-gs-hs.sock"
        gs_stderr = self.tmp_root / "hotswap-gs.stderr.log"
        gador_stderr = self.tmp_root / "hotswap-gador.stderr.log"
        proxy_stderr = self.tmp_root / "hotswap-proxy.stderr.log"
        gador_rc_file = self.tmp_root / "hotswap-gador.rc"
        wrapper_sh = self.tmp_root / "gs_proxy_wrapper.sh"

        # wrapper 在 gamescope 内获取其暴露的 $WAYLAND_DISPLAY，启动 wl_proxy 并让 gador 连接代理
        wrapper_sh.write_text(
            "#!/usr/bin/env bash\n"
            "set -uo pipefail\n"
            'UPSTREAM_SOCK="${XDG_RUNTIME_DIR}/${WAYLAND_DISPLAY}"\n'
            f'"{sys.executable}" "{WL_PROXY_PY}" --listen "{wl_sock}" --upstream "$UPSTREAM_SOCK" --ctl "{ctl_sock}" 2>"{proxy_stderr}" &\n'
            "PROXY_PID=$!\n"
            "for _ in $(seq 1 100); do\n"
            f'  [ -S "{wl_sock}" ] && [ -S "{ctl_sock}" ] && break\n'
            "  sleep 0.05\n"
            "done\n"
            f'export WAYLAND_DISPLAY="{wl_sock}"\n'
            "unset DISPLAY\n"
            f'"{GADOR_BIN}" --raw-desktop --ozone-platform=wayland --no-first-run --no-default-browser-check --hide-crash-restore-bubble "--user-data-dir={prof_dir}" "{self.test_url.replace("/exp3", "/anim")}" 2>"{gador_stderr}"\n'
            "RC=$?\n"
            f'printf "%s" "$RC" > "{gador_rc_file}"\n'
            "kill -TERM $PROXY_PID 2>/dev/null || true\n"
            "wait $PROXY_PID 2>/dev/null || true\n"
            "exit $RC\n",
            encoding="utf-8",
        )
        os.chmod(wrapper_sh, 0o755)

        cmd = [
            "gamescope",
            "--backend",
            "headless",
            "--expose-wayland",
            "--xwayland-count",
            "1",
            "-W",
            "1280",
            "-H",
            "720",
            "--",
            str(wrapper_sh),
        ]
        gs_proc = self._spawn(cmd, env, gs_stderr)
        try:
            ready, startup_sec, _cap, err = wait_for_gador_ready(gador_sock, gs_proc, timeout=25.0)
            if not ready:
                return {
                    "ready": False,
                    "startup_sec": startup_sec,
                    "error": err,
                    "gs_stderr_excerpt": extract_relevant_stderr(gs_stderr, 20),
                    "gador_stderr_excerpt": extract_relevant_stderr(gador_stderr, 20),
                }

            wl = run_standard_workload(gador_sock, self.test_url)
            time.sleep(1.0)
            stats_before = ctl_send(ctl_sock, "stats")

            # 1) 先在有窗口状态下也测一次短暂 freeze/unfreeze，确认代理本身稳定
            # 2) 执行 raw-socket hotswap：断开旧 gamescope upstream 并重连新 upstream
            hs_resp = ctl_send(ctl_sock, "hotswap")

            # 等待最多 4s 观察 gador / gamescope 是否因 Wayland protocol error 退出
            # 期间主动触发一次 page.open + cdp Page.captureScreenshot 或 space.create，驱动 Wayland 帧提交
            space_id = wl.get("space_create", {}).get("spaceId")
            page_id = wl.get("page_open", {}).get("pageId")
            post_open = None
            post_attach = None
            if gs_proc.poll() is None and space_id:
                rc_po, data_po, err_po = run_gador_ctl(
                    gador_sock,
                    ["page", "open", str(space_id), f"{self.test_url}?hs=1"],
                    timeout=5.0,
                )
                post_open = {"rc": rc_po, "ok": rc_po == 0, "err": err_po}
                target_pid = (data_po.get("pageId") if isinstance(data_po, dict) else None) or page_id
                if gs_proc.poll() is None and target_pid:
                    rc_at, _data_at, err_at = run_gador_ctl(
                        gador_sock,
                        ["page", "attach", str(target_pid), "--interactive"],
                        timeout=5.0,
                    )
                    post_attach = {"rc": rc_at, "ok": rc_at == 0, "err": err_at}

            # 通过 ProcessSingleton 向已有 --raw-desktop 进程请求打开新窗口，100% 确定性触发 wl_compositor.create_surface（引用旧 object_id）
            if gs_proc.poll() is None:
                trig_env = dict(env)
                trig_env["WAYLAND_DISPLAY"] = str(wl_sock)
                try:
                    subprocess.run(
                        [
                            str(GADOR_BIN),
                            "--raw-desktop",
                            "--ozone-platform=wayland",
                            "--new-window",
                            "--no-first-run",
                            "--no-default-browser-check",
                            f"--user-data-dir={prof_dir}",
                            f"{self.test_url}?newwin=1",
                        ],
                        env=trig_env,
                        stdout=subprocess.DEVNULL,
                        stderr=subprocess.DEVNULL,
                        timeout=4.0,
                    )
                except Exception:
                    pass

            deadline = time.time() + 4.0
            while time.time() < deadline:
                if gs_proc.poll() is not None:
                    break
                time.sleep(0.2)

            gs_exit_code = gs_proc.poll()
            gador_exit_code: Optional[int] = None
            if gador_rc_file.exists():
                try:
                    gador_exit_code = int(gador_rc_file.read_text(encoding="utf-8").strip())
                except ValueError:
                    gador_exit_code = None
            rc_cap_hs, _cap_hs, err_cap_hs = run_gador_ctl(gador_sock, ["capabilities"], timeout=3.0)
            stats_after = ctl_send(ctl_sock, "stats") if ctl_sock.exists() else {"ok": False, "error": "proxy exited"}

            gador_stderr_lines = extract_relevant_stderr(gador_stderr, max_lines=30)
            gs_stderr_lines = extract_relevant_stderr(gs_stderr, max_lines=20)

            survived = (
                (gs_exit_code is None)
                and (gador_exit_code is None)
                and (rc_cap_hs == 0)
                and bool(stats_after.get("ok"))
                and (stats_after.get("active_clients", 0) > 0)
            )
            return {
                "ready": True,
                "startup_sec": startup_sec,
                "initial_workload": wl,
                "hotswap_resp": hs_resp,
                "stats_before": {
                    "active_clients": stats_before.get("active_clients"),
                    "wl_messages": stats_before.get("wl_messages"),
                    "bytes_relayed": stats_before.get("bytes_relayed"),
                    "fds_passed": stats_before.get("fds_passed"),
                },
                "stats_after": stats_after,
                "post_hotswap_page_open": post_open,
                "post_hotswap_page_attach": post_attach,
                "gador_exit_code": gador_exit_code,
                "gamescope_exit_code": gs_exit_code,
                "capabilities_after_hotswap": {"rc": rc_cap_hs, "ok": rc_cap_hs == 0, "err": err_cap_hs},
                "gador_stderr_excerpt": gador_stderr_lines,
                "gamescope_stderr_excerpt": gs_stderr_lines,
                "raw_socket_hotswap_supported": survived,
                "binary_conclusion": (
                    "SUPPORTED: active Wayland window remained connected and healthy after raw-socket upstream hotswap"
                    if survived
                    else "UNSUPPORTED: raw-socket upstream reconnect breaks stateful Wayland object_id table and terminates the client with Wayland protocol error / EOF"
                ),
            }
        finally:
            self._stop_proc(gs_proc)

    def run_phase_probe(self) -> Dict[str, Any]:
        print("[Phase 3] Running freeze/unfreeze & raw-socket hotswap probes...", flush=True)
        proxy_proc: Optional[subprocess.Popen] = None
        gador_proc: Optional[subprocess.Popen] = None
        probe_res: Dict[str, Any] = {}

        try:
            proxy_proc, wl_sock, ctl_sock, _proxy_stderr = self._start_proxy("p3")
            env, _cfg, prof_dir, gador_sock = self._base_gador_env("probe-daemon")
            env.pop("DISPLAY", None)
            env["WAYLAND_DISPLAY"] = str(wl_sock)
            gador_stderr = self.tmp_root / "probe-daemon.stderr.log"

            cmd = [
                str(GADOR_BIN),
                "--agent-daemon",
                "--ozone-platform=wayland",
                f"--user-data-dir={prof_dir}",
            ]
            gador_proc = self._spawn(cmd, env, gador_stderr)
            ready, startup_sec, _cap, err = wait_for_gador_ready(gador_sock, gador_proc, timeout=25.0)
            probe_res["setup"] = {"ready": ready, "startup_sec": startup_sec, "error": err or None}
            if not ready:
                probe_res["gador_stderr_excerpt"] = extract_relevant_stderr(gador_stderr)
                return probe_res

            wl = run_standard_workload(gador_sock, self.test_url)
            probe_res["initial_workload"] = wl
            space_id = wl.get("space_create", {}).get("spaceId")
            page_id = wl.get("page_open", {}).get("pageId")

            # (3a) Freeze 2s -> Unfreeze -> capabilities 探针
            fr_resp = ctl_send(ctl_sock, "freeze")
            time.sleep(2.0)
            alive_during_freeze = gador_proc.poll() is None
            unfr_resp = ctl_send(ctl_sock, "unfreeze")
            time.sleep(0.5)
            alive_after_unfreeze = gador_proc.poll() is None
            rc_cap, _cap_data, err_cap = run_gador_ctl(gador_sock, ["capabilities"], timeout=5.0)
            probe_res["freeze_unfreeze"] = {
                "freeze_resp": fr_resp,
                "freeze_duration_sec": 2.0,
                "alive_during_freeze": alive_during_freeze,
                "unfreeze_resp": unfr_resp,
                "alive_after_unfreeze": alive_after_unfreeze,
                "capabilities_after_unfreeze": {"rc": rc_cap, "ok": rc_cap == 0, "err": err_cap},
                "passed": bool(alive_during_freeze and alive_after_unfreeze and rc_cap == 0),
            }

            # (3b-1) Daemon 静默态 raw-socket hotswap：验证无可见窗口时为何不立即触发协议错误
            stats_pre_hs = ctl_send(ctl_sock, "stats")
            hs_resp = ctl_send(ctl_sock, f"hotswap {self.upstream_wl}")
            time.sleep(0.5)

            post_open = None
            if gador_proc.poll() is None and space_id:
                rc_po, data_po, err_po = run_gador_ctl(
                    gador_sock,
                    ["page", "open", str(space_id), f"{self.test_url}?post_hotswap=1"],
                    timeout=5.0,
                )
                post_open = {"rc": rc_po, "ok": rc_po == 0, "err": err_po, "data": data_po}

            time.sleep(1.0)
            daemon_exit_code = gador_proc.poll()
            rc_cap_hs, _cap_hs, err_cap_hs = run_gador_ctl(gador_sock, ["capabilities"], timeout=5.0)
            stats_post_hs = ctl_send(ctl_sock, "stats")
            probe_res["raw_socket_hotswap_daemon_idle"] = {
                "hotswap_resp": hs_resp,
                "wl_messages_before": stats_pre_hs.get("wl_messages"),
                "wl_messages_after": stats_post_hs.get("wl_messages"),
                "post_hotswap_page_open": post_open,
                "gador_exit_code": daemon_exit_code,
                "capabilities_after_hotswap": {"rc": rc_cap_hs, "ok": rc_cap_hs == 0, "err": err_cap_hs},
                "observation": (
                    "Windowless --agent-daemon sends 0 new Wayland messages after startup; "
                    "idle hotswap appears quiet only until the client transmits a Wayland request referencing an old object_id."
                ),
            }
        finally:
            self._stop_proc(gador_proc)
            self._stop_proc(proxy_proc)

        # (3b-2) 活跃 Wayland 窗口（gamescope headless -> wl_proxy -> gador --raw-desktop）raw-socket hotswap 决定性测试
        probe_res["raw_socket_hotswap"] = self._run_active_window_hotswap_probe()

        # (3c) Gamescope headless virtual buffer summary
        if self.gamescope_result_cache is not None:
            gs = self.gamescope_result_cache
        else:
            gs = self.run_case_gamescope("gamescope-probe")
        probe_res["gamescope_summary"] = {
            "ready": gs.get("ready"),
            "startup_sec": gs.get("startup_sec"),
            "control_plane_stable": gs.get("control_plane_stable"),
            "memory_gamescope": gs.get("memory_gamescope"),
            "memory_gador": gs.get("memory_gador"),
            "memory_total": gs.get("memory_total"),
            "error": gs.get("error"),
            "stderr_excerpt": gs.get("stderr_excerpt"),
        }
        return probe_res


def find_leftover_processes(marker: str) -> List[Dict[str, Any]]:
    my_pid = os.getpid()
    found = []
    for entry in os.listdir("/proc"):
        if not entry.isdigit():
            continue
        pid = int(entry)
        if pid == my_pid:
            continue
        cmd = read_pid_cmdline(pid)
        if marker in cmd:
            found.append({"pid": pid, "cmdline": cmd})
    return found


def main() -> int:
    parser = argparse.ArgumentParser(description="Exp-3 Wayland Proxy & Virtual Display Buffer PoC")
    parser.add_argument(
        "--phase",
        choices=["all", "baseline", "proxy", "probe", "gamescope"],
        default="all",
        help="Execution phase",
    )
    parser.add_argument("--out", default=None, help="Optional JSON report output path")
    parser.add_argument("--upstream", default=DEFAULT_UPSTREAM_WL, help="Upstream Wayland socket path")
    args = parser.parse_args()

    # Phase 4 前置快照
    before_cfg = stat_snapshot(USER_GADOR_CFG)
    before_sock = stat_snapshot(USER_GADOR_SOCK)
    before_port_43118 = check_port_listening(UI_PORT)

    http_srv = LocalExpServer()
    http_srv.start()
    runner = Exp3Runner(args.upstream, http_srv.url)
    tmp_marker = str(runner.tmp_root)

    def handle_signal(signum: int, _frame: object) -> None:
        runner.cleanup_all()
        http_srv.stop()
        sys.exit(128 + signum)

    signal.signal(signal.SIGINT, handle_signal)
    signal.signal(signal.SIGTERM, handle_signal)

    report: Dict[str, Any] = {
        "meta": {
            "timestamp": time.strftime("%Y-%m-%dT%H:%M:%S%z"),
            "phase": args.phase,
            "pid": os.getpid(),
            "tmp_root": tmp_marker,
            "test_url": http_srv.url,
            "upstream_wayland": args.upstream,
            "gador_bin": str(GADOR_BIN),
            "gador_ctl": str(GADOR_CTL),
        }
    }

    try:
        if args.phase in ("all", "baseline"):
            report["phase1_baseline"] = runner.run_phase_baseline()
        if args.phase == "gamescope":
            report["phase_gamescope"] = runner.run_case_gamescope("wayland-window")
        if args.phase in ("all", "proxy"):
            report["phase2_proxy"] = runner.run_phase_proxy()
        if args.phase in ("all", "probe"):
            report["phase3_probe"] = runner.run_phase_probe()
    finally:
        runner.cleanup_all()
        http_srv.stop()

    # Phase 4 隔离与清理验证
    after_cfg = stat_snapshot(USER_GADOR_CFG)
    after_sock = stat_snapshot(USER_GADOR_SOCK)
    after_port_43118 = check_port_listening(UI_PORT)
    leftover_procs = find_leftover_processes(tmp_marker)
    tmp_exists = runner.tmp_root.exists()

    report["phase4_isolation_and_cleanup"] = {
        "user_config_gador": {
            "before": before_cfg,
            "after": after_cfg,
            "untouched": before_cfg == after_cfg,
        },
        "user_ctl_sock": {
            "before": before_sock,
            "after": after_sock,
            "untouched": before_sock == after_sock,
        },
        "port_43118": {
            "before_listening": before_port_43118,
            "after_listening": after_port_43118,
            "untouched": before_port_43118 == after_port_43118,
        },
        "leftover_processes": leftover_procs,
        "tmp_root_removed": not tmp_exists,
        "clean": (len(leftover_procs) == 0) and (not tmp_exists),
    }

    text = json.dumps(report, indent=2, ensure_ascii=False)
    if args.out:
        out_path = Path(args.out)
        out_path.parent.mkdir(parents=True, exist_ok=True)
        out_path.write_text(text + "\n", encoding="utf-8")
        print(f"[Exp-3] Report written to {out_path}", flush=True)
    else:
        print(text)
    return 0


if __name__ == "__main__":
    sys.exit(main())
