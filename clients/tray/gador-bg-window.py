#!/usr/bin/env python3
"""Gador 后台管理面板与系统托盘入口。

支持：
- `--status`：无头输出 JSON 状态并退出（不导入 GTK/GI）
- `--tray`：若系统支持 AyatanaAppIndicator3 则最小化驻留托盘
- 按 data_dir 单实例加锁，重复唤起时通过 SIGUSR1 置顶已有窗口
"""

from __future__ import annotations

import argparse
import fcntl
import hashlib
import json
import os
import shutil
import signal
import subprocess
import sys
import threading
from typing import Any

# 允许直接执行脚本时导入同目录的 gador_process 模块
_SCRIPT_DIR = os.path.dirname(os.path.abspath(__file__))
if _SCRIPT_DIR not in sys.path:
    sys.path.insert(0, _SCRIPT_DIR)

from gador_process import get_full_status, resolve_paths, stop_gador


def _parse_args(argv: list[str] | None = None) -> argparse.Namespace:
    parser = argparse.ArgumentParser(description="Gador 后台管理窗口与系统托盘")
    parser.add_argument(
        "--tray",
        action="store_true",
        help="最小化到系统托盘启动（需 AyatanaAppIndicator3）",
    )
    parser.add_argument("--data-dir", dest="data_dir", default=None, help="覆盖 GADOR_DATA_DIR")
    parser.add_argument("--socket", dest="socket_path", default=None, help="覆盖 AGENT_KERNEL_SOCKET")
    parser.add_argument(
        "--status",
        action="store_true",
        help="以 JSON 输出当前 Gador 状态并退出（无需图形环境）",
    )
    return parser.parse_args(argv)


def _is_gador_bg_process(pid: int) -> bool:
    """校验目标 PID 是否确实为 gador-bg-window.py，避免向 PID 复用进程误发信号。"""
    try:
        with open(f"/proc/{pid}/cmdline", "rb") as f:
            raw = f.read()
    except OSError:
        return False
    return b"gador-bg-window.py" in raw


def _acquire_single_instance_lock(real_data_dir: str, start_in_tray: bool) -> int | None:
    """按 data_dir 获取单实例文件锁；若已有实例则按需发送 SIGUSR1 唤起并返回 None。"""
    runtime_base = os.environ.get("XDG_RUNTIME_DIR") or "/tmp"
    lock_dir = os.path.join(runtime_base, "gador")
    os.makedirs(lock_dir, mode=0o700, exist_ok=True)
    digest = hashlib.sha256(real_data_dir.encode("utf-8")).hexdigest()[:12]
    lock_path = os.path.join(lock_dir, f"bg-control-{digest}.lock")

    open_flags = os.O_CREAT | os.O_RDWR | getattr(os, "O_NOFOLLOW", 0)
    fd = os.open(lock_path, open_flags, 0o600)
    try:
        fcntl.flock(fd, fcntl.LOCK_EX | fcntl.LOCK_NB)
    except BlockingIOError:
        try:
            os.lseek(fd, 0, os.SEEK_SET)
            raw = os.read(fd, 64).decode("utf-8", errors="ignore").strip()
            existing_pid = int(raw) if raw.isdigit() else None
        except OSError:
            existing_pid = None
        finally:
            os.close(fd)

        if (
            not start_in_tray
            and existing_pid
            and existing_pid != os.getpid()
            and _is_gador_bg_process(existing_pid)
        ):
            try:
                os.kill(existing_pid, signal.SIGUSR1)
            except OSError:
                pass
        return None

    os.ftruncate(fd, 0)
    os.lseek(fd, 0, os.SEEK_SET)
    os.write(fd, f"{os.getpid()}\n".encode("utf-8"))
    return fd


def _locate_gador_binary() -> str | None:
    """定位 gador 启动脚本：优先脚本相对路径 ../../bin/gador，回退 PATH。"""
    candidate = os.path.normpath(os.path.join(_SCRIPT_DIR, "..", "..", "bin", "gador"))
    if os.path.isfile(candidate) and os.access(candidate, os.X_OK):
        return candidate
    return shutil.which("gador")


def _locate_icon_path() -> str | None:
    """定位 assets/icon.svg（兼容源码仓库与打包安装布局）。"""
    for rel in (
        os.path.join("..", "..", "assets", "icon.svg"),
        os.path.join("..", "assets", "icon.svg"),
    ):
        candidate = os.path.normpath(os.path.join(_SCRIPT_DIR, rel))
        if os.path.isfile(candidate):
            return candidate
    return None


def _launch_gador_detached(
    data_dir: str,
    socket_path: str,
    desktop: bool = False,
) -> tuple[bool, str]:
    """脱离当前进程组启动 gador（守护模式或桌面窗口模式）。"""
    gador_bin = _locate_gador_binary()
    if not gador_bin:
        return False, "未找到可执行文件 gador"

    env = os.environ.copy()
    env["GADOR_DATA_DIR"] = data_dir
    env["AGENT_KERNEL_SOCKET"] = socket_path
    cmd = [gador_bin]
    if desktop:
        cmd.append("--desktop")
    else:
        env["GADOR_BG_TRAY"] = "0"

    setsid_bin = shutil.which("setsid")
    launch_cmd = [setsid_bin, "-f", *cmd] if setsid_bin else cmd

    try:
        proc = subprocess.Popen(
            launch_cmd,
            env=env,
            stdin=subprocess.DEVNULL,
            stdout=subprocess.DEVNULL,
            stderr=subprocess.DEVNULL,
            start_new_session=not bool(setsid_bin),
            close_fds=True,
        )
        # 后台回收子进程退出状态，避免常驻托盘下残留僵尸进程
        threading.Thread(target=proc.wait, daemon=True).start()
        return True, "已启动桌面窗口" if desktop else "已启动后台守护"
    except OSError as exc:
        return False, f"启动失败：{exc}"


def _format_mode_label(mode: str) -> str:
    mapping = {
        "daemon-headless": "无头守护 (headless)",
        "daemon-wayland": "Wayland 守护",
        "daemon-x11": "X11 守护",
        "daemon": "后台守护",
        "desktop": "桌面窗口模式",
        "stopped": "未运行",
    }
    return mapping.get(mode, mode)


def _badge_for_status(status: dict[str, Any]) -> tuple[str, str]:
    """返回 (状态徽章文案, CSS class)。"""
    if status.get("running"):
        if status.get("mode") == "desktop":
            return "桌面模式", "badge-desktop"
        return "运行中", "badge-running"
    if status.get("stale_lock"):
        return "锁残留", "badge-stale"
    return "已停止", "badge-stopped"


def _run_gui(data_dir: str, socket_path: str, start_in_tray: bool) -> int:
    if not (os.environ.get("WAYLAND_DISPLAY") or os.environ.get("DISPLAY")):
        print(
            "[gador-bg] 未检测到图形会话（WAYLAND_DISPLAY / DISPLAY 均未设置），无法启动图形窗口。",
            file=sys.stderr,
        )
        return 1

    try:
        import gi

        gi.require_version("Gdk", "3.0")
        gi.require_version("Gtk", "3.0")
        from gi.repository import Gdk, GLib, Gtk, Pango
    except Exception as exc:
        print(f"[gador-bg] 加载 GTK3 失败：{exc}", file=sys.stderr)
        return 1

    # 必须在 Gtk.init_check 之前设置 prgname，Wayland 才会将 xdg_toplevel app_id 设为 gador-bg
    GLib.set_prgname("gador-bg")

    ok, _ = Gtk.init_check([])
    if not ok:
        print("[gador-bg] Gtk.init_check 失败，当前显示服务器不可用。", file=sys.stderr)
        return 1

    # 在获取单实例锁前接管 SIGUSR1，避免窗口构建期间收到唤醒信号触发默认终止
    pending_raise = [False]

    def _stash_sigusr1(_signum: int, _frame: Any) -> None:
        pending_raise[0] = True

    signal.signal(signal.SIGUSR1, _stash_sigusr1)

    lock_fd = _acquire_single_instance_lock(data_dir, start_in_tray=start_in_tray)
    if lock_fd is None:
        return 0

    # 可选加载系统托盘 AyatanaAppIndicator3
    AppIndicator = None
    try:
        gi.require_version("AyatanaAppIndicator3", "0.1")
        from gi.repository import AyatanaAppIndicator3 as AppIndicator
    except Exception:
        AppIndicator = None

    css = b"""
    .gador-badge {
        border-radius: 999px;
        padding: 3px 10px;
        font-weight: 600;
        font-size: 12px;
        color: #ffffff;
    }
    .badge-running { background-color: #2e7d32; }
    .badge-desktop { background-color: #1565c0; }
    .badge-stale   { background-color: #ef6c00; }
    .badge-stopped { background-color: #616161; }
    .gador-muted   { opacity: 0.72; }
    .gador-title   { font-weight: 700; font-size: 15px; }
    """
    provider = Gtk.CssProvider()
    provider.load_from_data(css)
    screen = Gdk.Screen.get_default()
    if screen is not None:
        Gtk.StyleContext.add_provider_for_screen(
            screen, provider, Gtk.STYLE_PROVIDER_PRIORITY_APPLICATION
        )

    class GadorBgApp:
        def __init__(self) -> None:
            self.data_dir = data_dir
            self.socket_path = socket_path
            self.busy = False
            self.confirm_open = False
            self.refresh_in_flight = False
            self.quit_pending = False
            self.active_action_thread: threading.Thread | None = None
            self.timer_id: int | None = None
            self.tray_active = False
            self.indicator = None
            self.tray_status_item = None
            self.action_buttons: list[Gtk.Widget] = []
            self.action_menu_items: list[Gtk.Widget] = []

            self.window = Gtk.Window(title="Gador 后台管理")
            self.window.set_wmclass("gador-bg", "gador-bg")
            self.window.set_default_size(420, -1)
            self.window.set_resizable(False)
            self.window.set_border_width(14)

            icon_path = _locate_icon_path()
            if icon_path:
                try:
                    self.window.set_icon_from_file(icon_path)
                except Exception:
                    pass

            self.window.connect("delete-event", self._on_delete_event)
            self.window.connect("key-press-event", self._on_key_press)

            self._build_ui()
            if AppIndicator is not None:
                self._setup_tray(icon_path)

            GLib.unix_signal_add(
                GLib.PRIORITY_DEFAULT, signal.SIGUSR1, self._on_sigusr1
            )
            GLib.unix_signal_add(
                GLib.PRIORITY_DEFAULT, signal.SIGINT, self._on_terminate_signal
            )
            GLib.unix_signal_add(
                GLib.PRIORITY_DEFAULT, signal.SIGTERM, self._on_terminate_signal
            )

            if start_in_tray and self.tray_active and not pending_raise[0]:
                self.window.hide()
                self._reschedule_timer(10000)
            else:
                pending_raise[0] = False
                self.window.show_all()
                self._reschedule_timer(3000)

            self._trigger_refresh()

        def _on_terminate_signal(self) -> bool:
            self._request_quit()
            return False

        def _build_ui(self) -> None:
            root = Gtk.Box(orientation=Gtk.Orientation.VERTICAL, spacing=12)
            self.window.add(root)

            # 顶部标题与状态徽章
            header = Gtk.Box(orientation=Gtk.Orientation.HORIZONTAL, spacing=8)
            title_lbl = Gtk.Label(label="Gador 后台状态")
            title_lbl.set_xalign(0.0)
            title_lbl.get_style_context().add_class("gador-title")
            header.pack_start(title_lbl, True, True, 0)

            self.badge_lbl = Gtk.Label(label="检测中…")
            self.badge_lbl.get_style_context().add_class("gador-badge")
            self.badge_lbl.get_style_context().add_class("badge-stopped")
            header.pack_end(self.badge_lbl, False, False, 0)
            root.pack_start(header, False, False, 0)

            root.pack_start(Gtk.Separator(orientation=Gtk.Orientation.HORIZONTAL), False, False, 0)

            # 信息网格
            grid = Gtk.Grid(column_spacing=12, row_spacing=6)
            self.val_mode = self._add_row(grid, 0, "运行模式")
            self.val_pid = self._add_row(grid, 1, "主进程 / 进程数")
            self.val_mem = self._add_row(grid, 2, "内存占用")
            self.val_uds = self._add_row(grid, 3, "UDS / AgentSpaces")
            self.val_profile = self._add_row(grid, 4, "配置目录", ellipsize=True)
            root.pack_start(grid, False, False, 0)

            # 反馈提示栏
            self.hint_lbl = Gtk.Label(label="")
            self.hint_lbl.set_xalign(0.0)
            self.hint_lbl.set_ellipsize(Pango.EllipsizeMode.END)
            self.hint_lbl.get_style_context().add_class("gador-muted")
            root.pack_start(self.hint_lbl, False, False, 0)

            root.pack_start(Gtk.Separator(orientation=Gtk.Orientation.HORIZONTAL), False, False, 0)

            # 操作按钮区（两行紧凑排版）
            row1 = Gtk.Box(orientation=Gtk.Orientation.HORIZONTAL, spacing=8)
            btn_desktop = Gtk.Button(label="打开桌面窗口")
            btn_desktop.connect("clicked", lambda *_: self._run_open_desktop())
            btn_daemon = Gtk.Button(label="启动/重启守护")
            btn_daemon.connect("clicked", lambda *_: self._run_restart_daemon())
            btn_refresh = Gtk.Button(label="刷新")
            btn_refresh.connect("clicked", lambda *_: self._trigger_refresh())
            row1.pack_start(btn_desktop, True, True, 0)
            row1.pack_start(btn_daemon, True, True, 0)
            row1.pack_start(btn_refresh, False, False, 0)
            root.pack_start(row1, False, False, 0)

            row2 = Gtk.Box(orientation=Gtk.Orientation.HORIZONTAL, spacing=8)
            btn_stop = Gtk.Button(label="停止 Gador")
            btn_stop.connect("clicked", lambda *_: self._run_stop(graceful=True))
            btn_kill = Gtk.Button(label="强制杀死")
            btn_kill.get_style_context().add_class("destructive-action")
            btn_kill.connect("clicked", lambda *_: self._confirm_force_kill())
            row2.pack_start(btn_stop, True, True, 0)
            row2.pack_start(btn_kill, True, True, 0)
            root.pack_start(row2, False, False, 0)

            self.action_buttons = [btn_desktop, btn_daemon, btn_stop, btn_kill]

        def _add_row(
            self,
            grid: Gtk.Grid,
            row: int,
            label_text: str,
            ellipsize: bool = False,
        ) -> Gtk.Label:
            key_lbl = Gtk.Label(label=f"{label_text}：")
            key_lbl.set_xalign(0.0)
            key_lbl.get_style_context().add_class("gador-muted")
            val_lbl = Gtk.Label(label="-")
            val_lbl.set_xalign(0.0)
            val_lbl.set_hexpand(True)
            val_lbl.set_selectable(True)
            if ellipsize:
                val_lbl.set_ellipsize(Pango.EllipsizeMode.MIDDLE)
                val_lbl.set_max_width_chars(34)
            grid.attach(key_lbl, 0, row, 1, 1)
            grid.attach(val_lbl, 1, row, 1, 1)
            return val_lbl

        def _setup_tray(self, icon_path: str | None) -> None:
            icon_name = "network-server"
            if icon_path:
                icon_name = icon_path
            else:
                theme = Gtk.IconTheme.get_default()
                if theme is not None and theme.has_icon("gador"):
                    icon_name = "gador"

            try:
                ind = AppIndicator.Indicator.new(
                    "gador-bg",
                    icon_name,
                    AppIndicator.IndicatorCategory.APPLICATION_STATUS,
                )
                ind.set_status(AppIndicator.IndicatorStatus.ACTIVE)
                ind.set_title("Gador 后台管理")
            except Exception:
                return

            menu = Gtk.Menu()
            self.tray_status_item = Gtk.MenuItem(label="状态：检测中…")
            self.tray_status_item.set_sensitive(False)
            menu.append(self.tray_status_item)
            menu.append(Gtk.SeparatorMenuItem())

            item_open_bg = Gtk.MenuItem(label="打开后台窗口")
            item_open_bg.connect("activate", lambda *_: self._show_window())
            menu.append(item_open_bg)

            item_desktop = Gtk.MenuItem(label="打开桌面窗口")
            item_desktop.connect("activate", lambda *_: self._run_open_desktop())
            menu.append(item_desktop)

            item_daemon = Gtk.MenuItem(label="启动/重启守护")
            item_daemon.connect("activate", lambda *_: self._run_restart_daemon())
            menu.append(item_daemon)

            item_stop = Gtk.MenuItem(label="停止 Gador")
            item_stop.connect("activate", lambda *_: self._run_stop(graceful=True))
            menu.append(item_stop)

            item_kill = Gtk.MenuItem(label="强制杀死全部")
            item_kill.connect("activate", lambda *_: self._confirm_force_kill())
            menu.append(item_kill)

            menu.append(Gtk.SeparatorMenuItem())
            item_quit = Gtk.MenuItem(label="退出后台面板")
            item_quit.connect("activate", lambda *_: self._request_quit())
            menu.append(item_quit)

            menu.show_all()
            ind.set_menu(menu)
            self.indicator = ind
            self.tray_active = True
            self.action_menu_items = [item_desktop, item_daemon, item_stop, item_kill]

        def _reschedule_timer(self, interval_ms: int) -> None:
            if self.timer_id is not None:
                GLib.source_remove(self.timer_id)
                self.timer_id = None
            self.timer_id = GLib.timeout_add(interval_ms, self._on_timer_tick)

        def _on_timer_tick(self) -> bool:
            self._trigger_refresh()
            return True

        def _on_sigusr1(self) -> bool:
            self._show_window()
            return True

        def _show_window(self) -> None:
            self.window.show_all()
            self.window.present()
            self._reschedule_timer(3000)
            self._trigger_refresh()

        def _request_quit(self) -> None:
            # 若后台正在执行停止/重启 Gador 操作，先隐藏窗口并等操作彻底完成后再退出，
            # 防止半途截断 stop_gador 留下半关闭/卡死的 Gador 进程与残留锁。
            if self.busy:
                self.quit_pending = True
                self.window.hide()
                return
            Gtk.main_quit()

        def _hide_or_quit(self) -> bool:
            if self.tray_active:
                self.window.hide()
                self._reschedule_timer(10000)
                return True
            self._request_quit()
            return True

        def _on_delete_event(self, *_args: Any) -> bool:
            return self._hide_or_quit()

        def _on_key_press(self, _widget: Gtk.Widget, event: Gdk.EventKey) -> bool:
            if event.keyval == Gdk.KEY_Escape:
                self._hide_or_quit()
                return True
            return False

        def _set_busy(self, busy: bool, hint: str = "") -> None:
            self.busy = busy
            for btn in self.action_buttons:
                btn.set_sensitive(not busy)
            for item in self.action_menu_items:
                item.set_sensitive(not busy)
            if hint:
                self.hint_lbl.set_text(hint)

        def _trigger_refresh(self) -> None:
            if self.refresh_in_flight:
                return
            self.refresh_in_flight = True

            def worker() -> None:
                try:
                    status = get_full_status(
                        data_dir=self.data_dir,
                        socket_path=self.socket_path,
                    )
                except Exception as exc:
                    status = {
                        "running": False,
                        "mode": "stopped",
                        "main_pid": None,
                        "pids": [],
                        "process_count": 0,
                        "stale_lock": False,
                        "memory_mb": 0.0,
                        "memory_source": "none",
                        "data_dir": self.data_dir,
                        "socket_path": self.socket_path,
                        "uds": {"reachable": False, "error": str(exc)},
                    }
                GLib.idle_add(self._apply_status, status)

            threading.Thread(target=worker, daemon=True).start()

        def _apply_status(self, status: dict[str, Any]) -> bool:
            self.refresh_in_flight = False
            badge_text, badge_cls = _badge_for_status(status)
            ctx = self.badge_lbl.get_style_context()
            for old in ("badge-running", "badge-desktop", "badge-stale", "badge-stopped"):
                ctx.remove_class(old)
            ctx.add_class(badge_cls)
            self.badge_lbl.set_text(badge_text)

            mode_text = _format_mode_label(str(status.get("mode", "stopped")))
            self.val_mode.set_text(mode_text)

            main_pid = status.get("main_pid")
            proc_count = status.get("process_count", 0)
            if main_pid is not None:
                self.val_pid.set_text(f"PID {main_pid}（共 {proc_count} 个进程）")
            else:
                self.val_pid.set_text("无运行进程")

            mem_mb = status.get("memory_mb", 0.0)
            mem_src = status.get("memory_source", "none")
            if mem_src != "none":
                self.val_mem.set_text(f"{mem_mb:.1f} MB ({mem_src.upper()})")
            else:
                self.val_mem.set_text("0.0 MB")

            uds = status.get("uds") or {}
            if uds.get("reachable"):
                spaces = uds.get("space_count", 0)
                pages = uds.get("page_count", 0)
                self.val_uds.set_text(f"已连接 · {spaces} 个空间 / {pages} 个页面")
            else:
                err = uds.get("error") or "未连接"
                self.val_uds.set_text(f"未连接 ({err})")

            profile_dir = str(status.get("data_dir") or self.data_dir)
            self.val_profile.set_text(profile_dir)
            self.val_profile.set_tooltip_text(profile_dir)

            if self.tray_status_item is not None:
                summary = f"状态：{badge_text} · {proc_count} 进程 · {mem_mb:.0f} MB"
                self.tray_status_item.set_label(summary)

            return False

        def _run_background_action(self, hint: str, fn: Any) -> None:
            if self.busy:
                return
            self._set_busy(True, hint)

            def worker() -> None:
                try:
                    msg = fn()
                except Exception as exc:
                    msg = f"操作失败：{exc}"
                GLib.idle_add(self._finish_action, msg)

            t = threading.Thread(target=worker, daemon=False)
            self.active_action_thread = t
            t.start()

        def _finish_action(self, message: str) -> bool:
            self.active_action_thread = None
            self._set_busy(False, message)
            if self.quit_pending:
                Gtk.main_quit()
                return False
            self._trigger_refresh()
            return False

        def _run_stop(self, graceful: bool) -> None:
            label = "正在优雅停止 Gador…" if graceful else "正在强制杀死 Gador…"

            def action() -> str:
                res = stop_gador(
                    self.data_dir,
                    self.socket_path,
                    graceful=graceful,
                )
                total = len(res["stopped_pids"]) + len(res["killed_pids"])
                rem = len(res["remaining_pids"])
                cleaned = len(res["cleaned_files"])
                if rem > 0:
                    return f"已终止 {total} 个进程，仍有 {rem} 个残留"
                if total == 0 and cleaned > 0:
                    return f"已清理 {cleaned} 个残留锁/套接字文件"
                if total == 0:
                    return "当前无运行中的 Gador 进程"
                return f"已停止 {total} 个进程，清理 {cleaned} 个文件"

            self._run_background_action(label, action)

        def _confirm_force_kill(self) -> None:
            if self.busy or self.confirm_open:
                return
            self.confirm_open = True
            dialog = Gtk.MessageDialog(
                transient_for=self.window if self.window.get_visible() else None,
                flags=0,
                message_type=Gtk.MessageType.WARNING,
                buttons=Gtk.ButtonsType.NONE,
                text="确认强制杀死全部 Gador 进程？",
            )
            dialog.format_secondary_text(
                "将直接发送 SIGKILL 终止当前配置目录下的全部 Gador 进程，未保存的网页状态可能会丢失。"
            )
            dialog.add_button("取消", Gtk.ResponseType.CANCEL)
            kill_btn = dialog.add_button("强制杀死", Gtk.ResponseType.OK)
            kill_btn.get_style_context().add_class("destructive-action")
            try:
                resp = dialog.run()
            finally:
                dialog.destroy()
                self.confirm_open = False
            if resp == Gtk.ResponseType.OK:
                self._run_stop(graceful=False)

        def _run_open_desktop(self) -> None:
            def action() -> str:
                _ok, msg = _launch_gador_detached(
                    self.data_dir, self.socket_path, desktop=True
                )
                return msg

            self._run_background_action("正在打开 Gador 桌面窗口…", action)

        def _run_restart_daemon(self) -> None:
            def action() -> str:
                stop_gador(self.data_dir, self.socket_path, graceful=True, timeout_sec=3.0)
                _ok, msg = _launch_gador_detached(
                    self.data_dir, self.socket_path, desktop=False
                )
                return msg

            self._run_background_action("正在启动/重启后台守护…", action)

    app = GadorBgApp()
    try:
        Gtk.main()
    finally:
        t = app.active_action_thread
        if t is not None and t.is_alive():
            t.join(timeout=8.0)
        try:
            os.close(lock_fd)
        except OSError:
            pass
    return 0


def main(argv: list[str] | None = None) -> int:
    args = _parse_args(argv)
    data_dir, socket_path = resolve_paths(args.data_dir, args.socket_path)

    if args.status:
        status = get_full_status(data_dir=data_dir, socket_path=socket_path)
        print(json.dumps(status, ensure_ascii=False, indent=2))
        return 0

    return _run_gui(data_dir=data_dir, socket_path=socket_path, start_in_tray=args.tray)


if __name__ == "__main__":
    sys.exit(main())
