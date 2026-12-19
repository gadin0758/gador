"""Gador 进程巡检、内存统计、UDS 状态探测与安全启停工具模块。

纯 Python 3 标准库实现，不依赖任何 GTK/GI 绑定，供启动器、
命令行状态检查及自动化测试复用。
"""

from __future__ import annotations

import errno
import json
import os
import shlex
import signal
import socket
import stat
import struct
import time
from typing import Any

MAX_FRAME_BYTES = 64 * 1024 * 1024  # 与 clients/protocol/framing.mjs 保持一致
_SINGLETON_FILES = ("SingletonLock", "SingletonSocket", "SingletonCookie")


def _normalize_dir(path: str) -> str:
    """安全归一化目录路径（展开 ~ 并解析符号链接）。"""
    expanded = os.path.expanduser(path)
    try:
        return os.path.normpath(os.path.realpath(expanded))
    except OSError:
        return os.path.normpath(os.path.abspath(expanded))


def _normalize_socket_path(path: str) -> str:
    """归一化 UDS 路径，不强行解析不存在的末尾节点。"""
    expanded = os.path.expanduser(path)
    return os.path.normpath(expanded)


def resolve_paths(
    data_dir: str | None = None,
    socket_path: str | None = None,
) -> tuple[str, str]:
    """解析并归一化 Gador 数据目录与 UDS 控制套接字路径。

    默认值与 bin/gador 启动脚本保持一致。
    """
    if not data_dir:
        xdg_config = os.environ.get("XDG_CONFIG_HOME") or os.path.expanduser("~/.config")
        data_dir = os.environ.get("GADOR_DATA_DIR") or os.path.join(xdg_config, "gador")

    if not socket_path:
        xdg_runtime = os.environ.get("XDG_RUNTIME_DIR")
        if xdg_runtime is None:
            candidate = f"/run/user/{os.getuid()}"
            try:
                info = os.lstat(candidate)
                if (stat.S_ISDIR(info.st_mode) and info.st_uid == os.getuid()
                        and info.st_mode & 0o777 == 0o700):
                    xdg_runtime = candidate
            except OSError:
                pass
        socket_path = os.environ.get("AGENT_KERNEL_SOCKET") or os.path.join(
            xdg_runtime or "/tmp", "gador", "ctl.sock"
        )

    return _normalize_dir(data_dir), _normalize_socket_path(socket_path)


def _read_cmdline(pid: int, proc_root: str) -> list[str] | None:
    """读取 /proc/<pid>/cmdline 并拆分为参数列表；不可读或已退出返回 None。"""
    try:
        with open(os.path.join(proc_root, str(pid), "cmdline"), "rb") as fp:
            raw = fp.read()
    except OSError:
        return None
    if not raw:
        return []
    parts = [p for p in raw.split(b"\x00") if p]
    decoded = [p.decode("utf-8", errors="surrogateescape") for p in parts]
    # Chromium 在 Linux 上会将整个 argv 用空格拼入单个 NUL 槽位，需进一步拆分
    if len(decoded) == 1 and " " in decoded[0]:
        try:
            return shlex.split(decoded[0])
        except ValueError:
            return decoded[0].split()
    return decoded


def _read_status_fields(pid: int, proc_root: str) -> dict[str, str] | None:
    """读取 /proc/<pid>/status 中的关键字段（State、PPid、VmRSS）。"""
    try:
        with open(
            os.path.join(proc_root, str(pid), "status"),
            "r",
            encoding="utf-8",
            errors="replace",
        ) as fp:
            lines = fp.readlines()
    except OSError:
        return None

    fields: dict[str, str] = {}
    for line in lines:
        if ":" not in line:
            continue
        key, val = line.split(":", 1)
        if key in ("State", "PPid", "VmRSS"):
            fields[key] = val.strip()
    return fields


def _is_zombie_state(state: str | None) -> bool:
    return bool(state) and state.lstrip().startswith("Z")


def _parse_int_prefix(value: str | None) -> int | None:
    if not value:
        return None
    token = value.strip().split()[0]
    try:
        return int(token)
    except ValueError:
        return None


def _build_excluded_pids(proc_root: str) -> set[int]:
    """构建自保排除集合：当前进程及其沿 PPid 向上直到 1 的所有祖先进程。"""
    excluded: set[int] = set()
    cur = os.getpid()
    while cur > 1 and cur not in excluded:
        excluded.add(cur)
        fields = _read_status_fields(cur, proc_root)
        if not fields:
            break
        ppid = _parse_int_prefix(fields.get("PPid"))
        if ppid is None or ppid <= 1:
            break
        cur = ppid
    return excluded


def _extract_flag_value(argv: list[str], flag: str) -> str | None:
    """从命令行参数中提取 --flag=val 或 --flag val 形式的参数值。"""
    prefix = flag + "="
    for idx, arg in enumerate(argv):
        if arg.startswith(prefix):
            return arg[len(prefix) :]
        if arg == flag and idx + 1 < len(argv):
            return argv[idx + 1]
    return None


def _is_gador_bin_argv(argv: list[str]) -> bool:
    """判断命令行是否指向 gador-bin 可执行文件。"""
    if not argv:
        return False
    return os.path.basename(argv[0]) == "gador-bin"


def _is_descendant_target_argv(argv: list[str]) -> bool:
    """判断子进程是否属于 gador-bin 或其 crashpad 处理器。"""
    if not argv:
        return False
    base = os.path.basename(argv[0])
    return base in ("gador-bin", "chrome_crashpad_handler")


def _matches_user_data_dir(argv: list[str], target_data_dir: str) -> bool:
    """检查命令行中的 --user-data-dir 是否归一化匹配目标目录。"""
    raw_dir = _extract_flag_value(argv, "--user-data-dir")
    if not raw_dir:
        return False
    return _normalize_dir(raw_dir) == target_data_dir


def _is_ui_server_argv(argv: list[str]) -> bool:
    """判断命令行是否为 Gador UI node 服务（clients/ui/server.mjs）。"""
    if not argv:
        return False
    base = os.path.basename(argv[0])
    if base not in ("node", "nodejs"):
        return False
    return any("clients/ui/server.mjs" in arg for arg in argv[1:])


def _classify_mode(argv: list[str] | None) -> str:
    """根据主进程命令行参数判断运行模式。"""
    if not argv:
        return "stopped"
    ozone = _extract_flag_value(argv, "--ozone-platform")
    is_daemon = ("--agent-daemon" in argv) or (ozone == "headless")
    if is_daemon:
        if ozone == "headless":
            return "daemon-headless"
        if ozone == "wayland":
            return "daemon-wayland"
        if ozone == "x11":
            return "daemon-x11"
        return "daemon"
    return "desktop"


def _parse_singleton_lock_pid(data_dir: str) -> tuple[bool, int | None]:
    """读取 SingletonLock 悬空符号链接，返回 (是否存在, 解析出的 PID)。"""
    lock_path = os.path.join(data_dir, "SingletonLock")
    if not os.path.lexists(lock_path):
        return False, None
    try:
        target = os.readlink(lock_path)
    except OSError:
        return True, None
    if "-" not in target:
        return True, None
    tail = target.rsplit("-", 1)[-1]
    if tail.isdigit():
        return True, int(tail)
    return True, None


def aggregate_memory_kb(
    pids: list[int],
    proc_root: str = "/proc",
) -> tuple[int, str]:
    """汇总目标进程树的内存占用（单位 kB）。

    优先读取 smaps_rollup 中的 Pss，不可用时回退至 status 中的 VmRSS。
    返回 (total_kb, source)，source 为 "pss" / "rss" / "none"。
    """
    total_kb = 0
    pss_hits = 0
    rss_hits = 0

    for pid in pids:
        pid_dir = os.path.join(proc_root, str(pid))
        pss_val: int | None = None
        try:
            with open(
                os.path.join(pid_dir, "smaps_rollup"),
                "r",
                encoding="utf-8",
                errors="replace",
            ) as fp:
                for line in fp:
                    if line.startswith("Pss:"):
                        pss_val = _parse_int_prefix(line.split(":", 1)[1])
                        break
        except OSError:
            pss_val = None

        if pss_val is not None:
            total_kb += pss_val
            pss_hits += 1
            continue

        fields = _read_status_fields(pid, proc_root)
        if fields and "VmRSS" in fields:
            rss_val = _parse_int_prefix(fields["VmRSS"])
            if rss_val is not None:
                total_kb += rss_val
                rss_hits += 1

    if pss_hits == 0 and rss_hits == 0:
        return 0, "none"
    if pss_hits > 0 and rss_hits == 0:
        return total_kb, "pss"
    if rss_hits > 0 and pss_hits == 0:
        return total_kb, "rss"
    return total_kb, "pss"


def inspect_gador_processes(
    data_dir: str,
    include_ui: bool = False,
    proc_root: str = "/proc",
) -> dict[str, Any]:
    """巡检指定 data_dir 对应的 Gador 进程树、锁状态与内存占用。"""
    norm_data_dir = _normalize_dir(data_dir)
    excluded = _build_excluded_pids(proc_root)

    # 1) 检查 SingletonLock
    lock_exists, lock_pid = _parse_singleton_lock_pid(norm_data_dir)
    valid_lock_pid: int | None = None
    stale_lock = False
    if lock_exists:
        if lock_pid is not None and lock_pid not in excluded:
            lock_status = _read_status_fields(lock_pid, proc_root)
            lock_argv = _read_cmdline(lock_pid, proc_root)
            if (
                lock_status is not None
                and not _is_zombie_state(lock_status.get("State"))
                and lock_argv is not None
                and _is_gador_bin_argv(lock_argv)
                and _matches_user_data_dir(lock_argv, norm_data_dir)
            ):
                valid_lock_pid = lock_pid
            else:
                stale_lock = True
        else:
            stale_lock = True

    # 2) 扫描 proc_root 下所有存活、非僵尸且不在自保链上的进程
    proc_argv: dict[int, list[str]] = {}
    children_map: dict[int, list[int]] = {}
    root_pids: list[int] = []
    ui_pids: list[int] = []

    try:
        entries = os.listdir(proc_root)
    except OSError:
        entries = []

    for entry in entries:
        if not entry.isdigit():
            continue
        pid = int(entry)
        if pid in excluded:
            continue
        status = _read_status_fields(pid, proc_root)
        if status is None or _is_zombie_state(status.get("State")):
            continue
        argv = _read_cmdline(pid, proc_root)
        if argv is None:
            continue

        proc_argv[pid] = argv
        ppid = _parse_int_prefix(status.get("PPid"))
        if ppid is not None:
            children_map.setdefault(ppid, []).append(pid)

        if _is_gador_bin_argv(argv) and _matches_user_data_dir(argv, norm_data_dir):
            root_pids.append(pid)
        elif include_ui and _is_ui_server_argv(argv):
            ui_pids.append(pid)

    # 3) 确定主进程 PID（优先 SingletonLock 指向的有效主进程，其次无 --type= 的根进程）
    main_pid: int | None = None
    if valid_lock_pid is not None and valid_lock_pid in proc_argv:
        main_pid = valid_lock_pid
    elif root_pids:
        browser_roots = [
            p
            for p in sorted(root_pids)
            if not any(arg.startswith("--type=") for arg in proc_argv.get(p, []))
        ]
        main_pid = browser_roots[0] if browser_roots else sorted(root_pids)[0]

    # 4) 从匹配的根进程沿 parent->children 收集全部 gador-bin / crashpad 后代
    matched_set: set[int] = set(root_pids)
    if main_pid is not None:
        matched_set.add(main_pid)

    queue = list(matched_set)
    visited = set(matched_set)
    while queue:
        cur = queue.pop(0)
        for child in children_map.get(cur, ()):
            if child in visited or child in excluded:
                continue
            visited.add(child)
            child_argv = proc_argv.get(child, [])
            if _is_descendant_target_argv(child_argv):
                matched_set.add(child)
            # 继续遍历以覆盖经由中间子进程派生的 crashpad / helper
            queue.append(child)

    pids = sorted(matched_set)
    ui_pids = sorted(set(ui_pids))
    mode = _classify_mode(proc_argv.get(main_pid) if main_pid is not None else None)

    total_kb, memory_source = aggregate_memory_kb(pids, proc_root=proc_root)
    memory_mb = round(total_kb / 1024.0, 2) if memory_source != "none" else 0.0

    return {
        "running": bool(pids),
        "mode": mode,
        "main_pid": main_pid,
        "pids": pids,
        "ui_pids": ui_pids,
        "process_count": len(pids),
        "stale_lock": stale_lock,
        "memory_mb": memory_mb,
        "memory_source": memory_source,
        "data_dir": norm_data_dir,
    }


def _recv_exact(sock: socket.socket, size: int, deadline: float) -> bytes:
    """在截止时间前精确读取指定字节数。"""
    chunks: list[bytes] = []
    remaining = size
    while remaining > 0:
        left = deadline - time.monotonic()
        if left <= 0:
            raise TimeoutError("uds_timeout")
        sock.settimeout(left)
        data = sock.recv(remaining)
        if not data:
            raise ConnectionError("uds_eof")
        chunks.append(data)
        remaining -= len(data)
    return b"".join(chunks)


def _send_frame(sock: socket.socket, payload: dict[str, Any], deadline: float) -> None:
    """按 4 字节大端长度前缀协议发送 JSON 帧。"""
    body = json.dumps(payload, separators=(",", ":")).encode("utf-8")
    if len(body) > MAX_FRAME_BYTES:
        raise ValueError("frame_too_large")
    frame = struct.pack(">I", len(body)) + body
    left = deadline - time.monotonic()
    if left <= 0:
        raise TimeoutError("uds_timeout")
    sock.settimeout(left)
    sock.sendall(frame)


def _recv_frame(sock: socket.socket, deadline: float) -> dict[str, Any]:
    """按 4 字节大端长度前缀协议读取单帧 JSON 对象。"""
    header = _recv_exact(sock, 4, deadline)
    (length,) = struct.unpack(">I", header)
    if length > MAX_FRAME_BYTES:
        raise ValueError(f"incoming_frame_too_large:{length}")
    body = _recv_exact(sock, length, deadline)
    parsed = json.loads(body.decode("utf-8"))
    if not isinstance(parsed, dict):
        raise ValueError("invalid_frame_payload")
    return parsed


def _count_pages_from_spaces(spaces: list[Any]) -> int:
    """从 space.list 返回的 spaces 列表中统计页面总数。"""
    total = 0
    for item in spaces:
        if not isinstance(item, dict):
            continue
        if isinstance(item.get("pageCount"), int):
            total += item["pageCount"]
        elif isinstance(item.get("pages"), list):
            total += len(item["pages"])
        elif isinstance(item.get("pageIds"), list):
            total += len(item["pageIds"])
    return total


def query_uds_status(
    socket_path: str,
    timeout_sec: float = 0.8,
) -> dict[str, Any]:
    """通过 UDS 查询 Gador 内核能力与 AgentSpace 概要，绝不抛出异常。"""
    norm_sock = _normalize_socket_path(socket_path)
    try:
        st = os.lstat(norm_sock)
    except OSError:
        return {"reachable": False, "error": "socket_missing"}
    if not stat.S_ISSOCK(st.st_mode):
        return {"reachable": False, "error": "socket_missing"}

    deadline = time.monotonic() + max(0.05, float(timeout_sec))
    sock = socket.socket(socket.AF_UNIX, socket.SOCK_STREAM)
    try:
        sock.settimeout(max(0.05, deadline - time.monotonic()))
        sock.connect(norm_sock)

        _send_frame(
            sock,
            {"id": 1, "method": "agent.capabilities", "params": {}},
            deadline,
        )
        _send_frame(
            sock,
            {"id": 2, "method": "space.list", "params": {}},
            deadline,
        )

        responses: dict[int, dict[str, Any]] = {}
        while len(responses) < 2:
            if time.monotonic() >= deadline:
                raise TimeoutError("uds_timeout")
            msg = _recv_frame(sock, deadline)
            msg_id = msg.get("id")
            # 跳过不含匹配 id 的异步事件推送帧
            if isinstance(msg_id, int) and msg_id in (1, 2):
                responses[msg_id] = msg

        cap_msg = responses[1]
        space_msg = responses[2]
        if cap_msg.get("error"):
            err = cap_msg["error"]
            detail = err.get("message") if isinstance(err, dict) else str(err)
            return {"reachable": False, "error": str(detail or "capabilities_error")}
        if space_msg.get("error"):
            err = space_msg["error"]
            detail = err.get("message") if isinstance(err, dict) else str(err)
            return {"reachable": False, "error": str(detail or "space_list_error")}

        cap_res = cap_msg.get("result")
        cap_res = cap_res if isinstance(cap_res, dict) else {}
        space_res = space_msg.get("result")
        spaces = space_res.get("spaces") if isinstance(space_res, dict) else []
        if not isinstance(spaces, list):
            spaces = []

        return {
            "reachable": True,
            "runtime_mode": cap_res.get("runtimeMode"),
            "view_mount_available": cap_res.get("viewMountAvailable"),
            "space_count": len(spaces),
            "page_count": _count_pages_from_spaces(spaces),
        }
    except Exception as exc:
        return {"reachable": False, "error": str(exc)}
    finally:
        try:
            sock.close()
        except OSError:
            pass


def _is_pid_alive(pid: int, proc_root: str) -> bool:
    """判断 PID 是否仍存活（已退出或僵尸状态视为已结束）。"""
    fields = _read_status_fields(pid, proc_root)
    if fields is None:
        return False
    return not _is_zombie_state(fields.get("State"))


def _send_signal_safe(pid: int, sig: int) -> bool:
    """安全向 PID 发送信号；若进程已不存在返回 False。"""
    try:
        os.kill(pid, sig)
        return True
    except ProcessLookupError:
        return False
    except PermissionError:
        return True


def _is_stale_socket(socket_path: str) -> bool:
    """确认路径为 UDS 套接字且已无活跃监听（仅 ECONNREFUSED/ENOENT 视为失效）。"""
    try:
        st = os.lstat(socket_path)
    except OSError:
        return False
    if not stat.S_ISSOCK(st.st_mode):
        return False

    probe = socket.socket(socket.AF_UNIX, socket.SOCK_STREAM)
    try:
        probe.settimeout(0.2)
        probe.connect(socket_path)
        return False
    except OSError as exc:
        return exc.errno in (errno.ECONNREFUSED, errno.ENOENT)
    finally:
        try:
            probe.close()
        except OSError:
            pass


def stop_gador(
    data_dir: str,
    socket_path: str,
    graceful: bool = True,
    timeout_sec: float = 5.0,
    include_ui: bool = False,
    proc_root: str = "/proc",
) -> dict[str, Any]:
    """停止指定 data_dir 下的 Gador 进程树，并在确认退出后清理残留锁与失效 UDS。"""
    norm_data_dir = _normalize_dir(data_dir)
    norm_sock = _normalize_socket_path(socket_path)
    excluded = _build_excluded_pids(proc_root)

    info = inspect_gador_processes(
        norm_data_dir, include_ui=include_ui, proc_root=proc_root
    )
    gador_pids = [p for p in info["pids"] if p not in excluded]
    ui_pids = [p for p in info["ui_pids"] if p not in excluded] if include_ui else []

    ordered_targets: list[int] = []
    main_pid = info["main_pid"]
    if main_pid is not None and main_pid in gador_pids:
        ordered_targets.append(main_pid)
    for pid in gador_pids:
        if pid not in ordered_targets:
            ordered_targets.append(pid)
    for pid in ui_pids:
        if pid not in ordered_targets:
            ordered_targets.append(pid)

    stopped_pids: list[int] = []
    killed_pids: list[int] = []

    if ordered_targets:
        if graceful:
            # 优先只向主进程与 UI 根进程发 SIGTERM，让 Chromium 主进程有序关闭子进程，
            # 避免提前打断 GPU/NetworkService/Zygote 导致主进程在退出流程中卡死。
            graceful_roots: list[int] = []
            if main_pid is not None and main_pid in ordered_targets:
                graceful_roots.append(main_pid)
            else:
                for pid in gador_pids:
                    argv = _read_cmdline(pid, proc_root) or []
                    if not any(arg.startswith("--type=") for arg in argv):
                        graceful_roots.append(pid)
            for pid in ui_pids:
                if pid not in graceful_roots:
                    graceful_roots.append(pid)
            if not graceful_roots:
                graceful_roots = list(ordered_targets)

            for pid in graceful_roots:
                _send_signal_safe(pid, signal.SIGTERM)

            deadline = time.monotonic() + max(0.0, float(timeout_sec))
            survivors = list(ordered_targets)
            while survivors and time.monotonic() < deadline:
                survivors = [p for p in survivors if _is_pid_alive(p, proc_root)]
                if not survivors:
                    break
                time.sleep(0.05)

            survivors = [p for p in ordered_targets if _is_pid_alive(p, proc_root)]
            survivor_set = set(survivors)
            stopped_pids = [p for p in ordered_targets if p not in survivor_set]

            # 二次扫描以捕获主进程退出期间新派生/过继的残留子进程，全部强制 SIGKILL
            extra_info = inspect_gador_processes(
                norm_data_dir, include_ui=include_ui, proc_root=proc_root
            )
            extra_survivors = [
                p
                for p in (extra_info["pids"] + (extra_info["ui_pids"] if include_ui else []))
                if p not in excluded and p not in survivor_set and _is_pid_alive(p, proc_root)
            ]
            all_kill_targets = survivors + extra_survivors

            if all_kill_targets:
                for pid in all_kill_targets:
                    _send_signal_safe(pid, signal.SIGKILL)
                kill_deadline = time.monotonic() + 2.0
                while time.monotonic() < kill_deadline:
                    if not any(_is_pid_alive(p, proc_root) for p in all_kill_targets):
                        break
                    time.sleep(0.05)
                killed_pids = [
                    p for p in all_kill_targets if not _is_pid_alive(p, proc_root)
                ]
        else:
            for pid in ordered_targets:
                _send_signal_safe(pid, signal.SIGKILL)
            kill_deadline = time.monotonic() + 2.0
            while time.monotonic() < kill_deadline:
                if not any(_is_pid_alive(p, proc_root) for p in ordered_targets):
                    break
                time.sleep(0.05)
            killed_pids = [
                p for p in ordered_targets if not _is_pid_alive(p, proc_root)
            ]

    remaining_pids = [p for p in ordered_targets if _is_pid_alive(p, proc_root)]
    gador_remaining = [p for p in gador_pids if _is_pid_alive(p, proc_root)]

    cleaned_files: list[str] = []
    if not gador_remaining:
        # 清理前二次确认没有新实例在等待期间启动，避免误删新实例锁文件
        recheck = inspect_gador_processes(
            norm_data_dir, include_ui=False, proc_root=proc_root
        )
        if not recheck["running"]:
            for name in _SINGLETON_FILES:
                fpath = os.path.join(norm_data_dir, name)
                if os.path.lexists(fpath):
                    try:
                        os.unlink(fpath)
                        cleaned_files.append(fpath)
                    except OSError:
                        pass

        if os.path.lexists(norm_sock) and _is_stale_socket(norm_sock):
            try:
                os.unlink(norm_sock)
                cleaned_files.append(norm_sock)
            except OSError:
                pass

    return {
        "stopped_pids": stopped_pids,
        "killed_pids": killed_pids,
        "cleaned_files": cleaned_files,
        "remaining_pids": remaining_pids,
    }


def get_full_status(
    data_dir: str | None = None,
    socket_path: str | None = None,
    include_ui: bool = False,
    uds_timeout: float = 0.8,
) -> dict[str, Any]:
    """合并路径解析、进程树巡检与 UDS 状态查询的便捷入口。"""
    resolved_data_dir, resolved_socket_path = resolve_paths(data_dir, socket_path)
    proc_info = inspect_gador_processes(resolved_data_dir, include_ui=include_ui)
    uds_info = query_uds_status(resolved_socket_path, timeout_sec=uds_timeout)
    return {
        **proc_info,
        "socket_path": resolved_socket_path,
        "uds": uds_info,
    }

if __name__ == "__main__":
    import argparse

    parser = argparse.ArgumentParser(description="查看 Gador 进程与空间状态")
    parser.add_argument("--data-dir")
    parser.add_argument("--socket")
    args = parser.parse_args()
    print(json.dumps(get_full_status(args.data_dir, args.socket), ensure_ascii=False, indent=2))
