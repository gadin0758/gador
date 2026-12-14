#!/usr/bin/env python3
"""
轻量级 Wayland AF_UNIX 代理（Exp-3 PoC）
- 仅使用 Python 标准库（socket.recvmsg / sendmsg + SCM_RIGHTS fd 透传）
- 严格 fd 卫生：每次 sendmsg 成功传输 ancdata 后立即 os.close(fd)，partial write 不重发 ancdata
- 只读解析 Wayland 线协议头（object_id: u32, size_opcode: u32）统计消息数、字节数与 fd 数
- 提供独立控制面 UDS（freeze / unfreeze / disconnect / hotswap <sock> / stats）
"""

from __future__ import annotations

import argparse
import array
import collections
import errno
import json
import os
import selectors
import signal
import socket
import struct
import sys
import time
from typing import Deque, Dict, List, Optional, Tuple

MAX_FDS_PER_MSG = 64
CMSG_BUF_SIZE = socket.CMSG_SPACE(MAX_FDS_PER_MSG * array.array("i").itemsize)
RECV_BUF_SIZE = 65536


def read_self_smaps_rollup() -> Tuple[int, int]:
    """读取当前进程 /proc/self/smaps_rollup 的 Pss 和 Rss（单位 KiB）。"""
    pss_kib = 0
    rss_kib = 0
    try:
        with open("/proc/self/smaps_rollup", "r", encoding="utf-8") as f:
            for line in f:
                if line.startswith("Pss:"):
                    pss_kib = int(line.split()[1])
                elif line.startswith("Rss:"):
                    rss_kib = int(line.split()[1])
    except OSError:
        pass
    return pss_kib, rss_kib


def count_open_fds() -> int:
    """统计当前进程 /proc/self/fd 打开的文件描述符数量。"""
    try:
        return len(os.listdir("/proc/self/fd"))
    except OSError:
        return -1


class WaylandWireCounter:
    """只读 Wayland 线协议帧计数器（不修改任何字节）。"""

    def __init__(self) -> None:
        self._buf = bytearray()
        self.messages = 0
        self.desync_skips = 0

    def feed(self, data: bytes) -> int:
        if not data:
            return 0
        self._buf.extend(data)
        counted = 0
        while len(self._buf) >= 8:
            _obj_id, size_opcode = struct.unpack_from("<II", self._buf, 0)
            msg_size = (size_opcode >> 16) & 0xFFFF
            if msg_size < 8:
                # 防止异常流导致死循环：跳过 4 字节尝试重新对齐
                del self._buf[:4]
                self.desync_skips += 1
                continue
            if len(self._buf) < msg_size:
                break
            del self._buf[:msg_size]
            self.messages += 1
            counted += 1
        return counted

    def reset(self) -> None:
        self._buf.clear()


class ClientSession:
    """单个 Wayland 客户端与其上游连接之间的双向转发会话。"""

    def __init__(self, sid: int, client_sock: socket.socket, upstream_sock: socket.socket) -> None:
        self.sid = sid
        self.client = client_sock
        self.upstream: Optional[socket.socket] = upstream_sock
        # 待发队列元素：(剩余字节, 尚未发出的 fds 列表)
        self.c2u_queue: Deque[Tuple[bytes, List[int]]] = collections.deque()
        self.u2c_queue: Deque[Tuple[bytes, List[int]]] = collections.deque()
        self.c2u_parser = WaylandWireCounter()
        self.u2c_parser = WaylandWireCounter()
        self.closed = False

    def clear_queue(self, q: Deque[Tuple[bytes, List[int]]]) -> int:
        closed_cnt = 0
        while q:
            _data, fds = q.popleft()
            for fd in fds:
                try:
                    os.close(fd)
                    closed_cnt += 1
                except OSError:
                    pass
        return closed_cnt


class WaylandProxy:
    def __init__(self, listen_path: str, upstream_path: str, ctl_path: Optional[str]) -> None:
        self.listen_path = listen_path
        self.upstream_path = upstream_path
        self.ctl_path = ctl_path
        self.sel = selectors.DefaultSelector()
        self.running = True
        self.frozen = False

        self.listen_sock: Optional[socket.socket] = None
        self.ctl_sock: Optional[socket.socket] = None

        self._next_sid = 1
        self.sessions: Dict[int, ClientSession] = {}
        self.sock_to_role: Dict[socket.socket, Tuple[ClientSession, str]] = {}

        # 统计字段
        self.started_at = time.time()
        self.total_clients = 0
        self.c2u_bytes = 0
        self.u2c_bytes = 0
        self.c2u_messages = 0
        self.u2c_messages = 0
        self.c2u_fds = 0
        self.u2c_fds = 0
        self.fds_closed = 0
        self.hotswap_count = 0
        self.disconnect_count = 0
        self.last_error: Optional[str] = None

    def _safe_unlink(self, path: Optional[str]) -> None:
        if not path:
            return
        try:
            if os.path.exists(path):
                os.unlink(path)
        except OSError:
            pass

    def _connect_upstream(self, path: str) -> socket.socket:
        s = socket.socket(socket.AF_UNIX, socket.SOCK_STREAM)
        s.setblocking(True)
        s.connect(path)
        s.setblocking(False)
        return s

    def start(self) -> None:
        os.makedirs(os.path.dirname(os.path.abspath(self.listen_path)), exist_ok=True)
        self._safe_unlink(self.listen_path)
        ls = socket.socket(socket.AF_UNIX, socket.SOCK_STREAM)
        ls.bind(self.listen_path)
        os.chmod(self.listen_path, 0o600)
        ls.listen(32)
        ls.setblocking(False)
        self.listen_sock = ls
        self.sel.register(ls, selectors.EVENT_READ, data=("listen", None))

        if self.ctl_path:
            os.makedirs(os.path.dirname(os.path.abspath(self.ctl_path)), exist_ok=True)
            self._safe_unlink(self.ctl_path)
            cs = socket.socket(socket.AF_UNIX, socket.SOCK_STREAM)
            cs.bind(self.ctl_path)
            os.chmod(self.ctl_path, 0o600)
            cs.listen(16)
            cs.setblocking(False)
            self.ctl_sock = cs
            self.sel.register(cs, selectors.EVENT_READ, data=("ctl_listen", None))

    def _update_session_events(self, sess: ClientSession) -> None:
        if sess.closed:
            return
        # 客户端 socket 事件
        c_events = 0
        if not self.frozen:
            c_events |= selectors.EVENT_READ
            if sess.u2c_queue:
                c_events |= selectors.EVENT_WRITE
        self._reregister(sess.client, c_events, ("session", sess, "client"))

        # 上游 socket 事件
        if sess.upstream is not None:
            u_events = 0
            if not self.frozen:
                u_events |= selectors.EVENT_READ
                if sess.c2u_queue:
                    u_events |= selectors.EVENT_WRITE
            self._reregister(sess.upstream, u_events, ("session", sess, "upstream"))

    def _reregister(self, sock: socket.socket, events: int, data: object) -> None:
        try:
            key = self.sel.get_key(sock)
            if events == 0:
                self.sel.unregister(sock)
            elif key.events != events:
                self.sel.modify(sock, events, data=data)
        except KeyError:
            if events != 0:
                self.sel.register(sock, events, data=data)

    def _accept_client(self) -> None:
        assert self.listen_sock is not None
        while True:
            try:
                client_sock, _ = self.listen_sock.accept()
            except BlockingIOError:
                break
            except OSError as exc:
                self.last_error = f"accept_client: {exc}"
                break

            client_sock.setblocking(False)
            try:
                upstream_sock = self._connect_upstream(self.upstream_path)
            except OSError as exc:
                self.last_error = f"connect_upstream({self.upstream_path}): {exc}"
                try:
                    client_sock.close()
                except OSError:
                    pass
                continue

            sid = self._next_sid
            self._next_sid += 1
            sess = ClientSession(sid, client_sock, upstream_sock)
            self.sessions[sid] = sess
            self.sock_to_role[client_sock] = (sess, "client")
            self.sock_to_role[upstream_sock] = (sess, "upstream")
            self.total_clients += 1
            self._update_session_events(sess)

    def _close_session(self, sess: ClientSession) -> None:
        if sess.closed:
            return
        sess.closed = True
        self.fds_closed += sess.clear_queue(sess.c2u_queue)
        self.fds_closed += sess.clear_queue(sess.u2c_queue)

        for sock in (sess.client, sess.upstream):
            if sock is None:
                continue
            self.sock_to_role.pop(sock, None)
            try:
                self.sel.unregister(sock)
            except (KeyError, ValueError):
                pass
            try:
                sock.close()
            except OSError:
                pass
        sess.upstream = None
        self.sessions.pop(sess.sid, None)

    def _recv_with_fds(self, sock: socket.socket) -> Tuple[Optional[bytes], List[int]]:
        """非阻塞接收字节与 SCM_RIGHTS fds。返回 (None, []) 表示需要关闭。"""
        fds: List[int] = []
        try:
            data, ancdata, _flags, _addr = sock.recvmsg(RECV_BUF_SIZE, CMSG_BUF_SIZE)
        except BlockingIOError:
            return b"", []
        except OSError as exc:
            if exc.errno in (errno.EAGAIN, errno.EWOULDBLOCK):
                return b"", []
            self.last_error = f"recvmsg: {exc}"
            return None, []

        for cmsg_level, cmsg_type, cmsg_data in ancdata:
            if cmsg_level == socket.SOL_SOCKET and cmsg_type == socket.SCM_RIGHTS:
                arr = array.array("i")
                usable = len(cmsg_data) - (len(cmsg_data) % arr.itemsize)
                arr.frombytes(cmsg_data[:usable])
                fds.extend(arr.tolist())

        if data == b"" and not fds:
            return None, []
        return data, fds

    def _flush_queue(
        self,
        dst: socket.socket,
        q: Deque[Tuple[bytes, List[int]]],
        direction: str,
    ) -> bool:
        """发送队列中的字节和 fds。返回 False 表示对端异常/断开。"""
        while q:
            data, fds = q[0]
            ancdata = []
            if fds:
                arr = array.array("i", fds)
                ancdata = [(socket.SOL_SOCKET, socket.SCM_RIGHTS, arr)]
            try:
                sent = dst.sendmsg([data], ancdata)
            except BlockingIOError:
                return True
            except OSError as exc:
                if exc.errno in (errno.EAGAIN, errno.EWOULDBLOCK):
                    return True
                self.last_error = f"sendmsg({direction}): {exc}"
                return False

            if sent == 0:
                return False

            # 一旦 sendmsg 成功发送 >=1 字节，内核已接收 ancdata，立即关闭代理持有的 fds 防止泄漏
            if fds:
                for fd in fds:
                    try:
                        os.close(fd)
                        self.fds_closed += 1
                    except OSError:
                        pass
                if direction == "c2u":
                    self.c2u_fds += len(fds)
                else:
                    self.u2c_fds += len(fds)

            if direction == "c2u":
                self.c2u_bytes += sent
            else:
                self.u2c_bytes += sent

            if sent < len(data):
                # partial write：仅保留剩余字节，绝不重复发送已传递的 ancdata
                q[0] = (data[sent:], [])
                return True
            else:
                q.popleft()
        return True

    def _handle_session_io(self, sess: ClientSession, role: str, mask: int) -> None:
        if sess.closed or self.frozen:
            return

        if role == "client":
            if mask & selectors.EVENT_READ:
                data, fds = self._recv_with_fds(sess.client)
                if data is None:
                    self._close_session(sess)
                    return
                if data or fds:
                    self.c2u_messages += sess.c2u_parser.feed(data)
                    sess.c2u_queue.append((data, fds))
                    if sess.upstream is not None:
                        if not self._flush_queue(sess.upstream, sess.c2u_queue, "c2u"):
                            self._close_session(sess)
                            return
            if not sess.closed and (mask & selectors.EVENT_WRITE):
                if not self._flush_queue(sess.client, sess.u2c_queue, "u2c"):
                    self._close_session(sess)
                    return
        else:
            if sess.upstream is None:
                return
            if mask & selectors.EVENT_READ:
                data, fds = self._recv_with_fds(sess.upstream)
                if data is None:
                    self._close_session(sess)
                    return
                if data or fds:
                    self.u2c_messages += sess.u2c_parser.feed(data)
                    sess.u2c_queue.append((data, fds))
                    if not self._flush_queue(sess.client, sess.u2c_queue, "u2c"):
                        self._close_session(sess)
                        return
            if not sess.closed and (mask & selectors.EVENT_WRITE):
                if not self._flush_queue(sess.upstream, sess.c2u_queue, "c2u"):
                    self._close_session(sess)
                    return

        if not sess.closed:
            self._update_session_events(sess)

    def _set_frozen(self, state: bool) -> None:
        self.frozen = state
        for sess in list(self.sessions.values()):
            self._update_session_events(sess)

    def _cmd_disconnect(self) -> Dict[str, object]:
        self.disconnect_count += 1
        closed = len(self.sessions)
        for sess in list(self.sessions.values()):
            self._close_session(sess)
        return {"ok": True, "action": "disconnect", "closed_sessions": closed}

    def _cmd_hotswap(self, new_upstream: str) -> Dict[str, object]:
        """保持 client socket 不断开，断开旧 upstream 并重新连接到新 upstream。"""
        self.hotswap_count += 1
        self.upstream_path = new_upstream
        reconnected = 0
        failed = 0
        errors: List[str] = []

        for sess in list(self.sessions.values()):
            # 清理旧 upstream 及其待发队列中的 fds
            self.fds_closed += sess.clear_queue(sess.c2u_queue)
            self.fds_closed += sess.clear_queue(sess.u2c_queue)
            sess.c2u_parser.reset()
            sess.u2c_parser.reset()

            if sess.upstream is not None:
                old_u = sess.upstream
                self.sock_to_role.pop(old_u, None)
                try:
                    self.sel.unregister(old_u)
                except (KeyError, ValueError):
                    pass
                try:
                    old_u.close()
                except OSError:
                    pass
                sess.upstream = None

            try:
                new_u = self._connect_upstream(new_upstream)
                sess.upstream = new_u
                self.sock_to_role[new_u] = (sess, "upstream")
                self._update_session_events(sess)
                reconnected += 1
            except OSError as exc:
                failed += 1
                errors.append(f"sid={sess.sid}: {exc}")
                self._close_session(sess)

        return {
            "ok": failed == 0,
            "action": "hotswap",
            "upstream": new_upstream,
            "reconnected_clients": reconnected,
            "failed_clients": failed,
            "errors": errors,
        }

    def get_stats(self) -> Dict[str, object]:
        pss_kib, rss_kib = read_self_smaps_rollup()
        return {
            "ok": True,
            "pid": os.getpid(),
            "uptime_sec": round(time.time() - self.started_at, 3),
            "frozen": self.frozen,
            "listen": self.listen_path,
            "upstream": self.upstream_path,
            "active_clients": len(self.sessions),
            "total_clients": self.total_clients,
            "bytes_relayed": self.c2u_bytes + self.u2c_bytes,
            "c2u_bytes": self.c2u_bytes,
            "u2c_bytes": self.u2c_bytes,
            "wl_messages": self.c2u_messages + self.u2c_messages,
            "c2u_messages": self.c2u_messages,
            "u2c_messages": self.u2c_messages,
            "fds_passed": self.c2u_fds + self.u2c_fds,
            "c2u_fds": self.c2u_fds,
            "u2c_fds": self.u2c_fds,
            "fds_closed": self.fds_closed,
            "open_fd_count": count_open_fds(),
            "pss_kib": pss_kib,
            "rss_kib": rss_kib,
            "pss_mib": round(pss_kib / 1024.0, 2),
            "rss_mib": round(rss_kib / 1024.0, 2),
            "hotswap_count": self.hotswap_count,
            "disconnect_count": self.disconnect_count,
            "last_error": self.last_error,
        }

    def _handle_ctl_accept(self) -> None:
        assert self.ctl_sock is not None
        while True:
            try:
                conn, _ = self.ctl_sock.accept()
            except BlockingIOError:
                break
            except OSError:
                break
            try:
                conn.settimeout(1.0)
                raw = b""
                while b"\n" not in raw and len(raw) < 4096:
                    chunk = conn.recv(1024)
                    if not chunk:
                        break
                    raw += chunk
                line = raw.decode("utf-8", errors="replace").strip()
                resp = self._dispatch_ctl(line)
                conn.sendall((json.dumps(resp) + "\n").encode("utf-8"))
            except OSError:
                pass
            finally:
                try:
                    conn.close()
                except OSError:
                    pass

    def _dispatch_ctl(self, line: str) -> Dict[str, object]:
        parts = line.split(maxsplit=1)
        if not parts:
            return {"ok": False, "error": "empty command"}
        cmd = parts[0].lower()
        arg = parts[1].strip() if len(parts) > 1 else ""

        if cmd == "stats":
            return self.get_stats()
        if cmd == "freeze":
            self._set_frozen(True)
            return {"ok": True, "action": "freeze", "frozen": self.frozen}
        if cmd == "unfreeze":
            self._set_frozen(False)
            return {"ok": True, "action": "unfreeze", "frozen": self.frozen}
        if cmd == "disconnect":
            return self._cmd_disconnect()
        if cmd == "hotswap":
            target = arg or self.upstream_path
            return self._cmd_hotswap(target)
        if cmd == "quit":
            self.running = False
            return {"ok": True, "action": "quit"}
        return {"ok": False, "error": f"unknown command: {cmd}"}

    def serve_forever(self) -> None:
        while self.running:
            events = self.sel.select(timeout=0.2)
            for key, mask in events:
                tag = key.data[0]
                if tag == "listen":
                    self._accept_client()
                elif tag == "ctl_listen":
                    self._handle_ctl_accept()
                elif tag == "session":
                    _, sess, role = key.data
                    self._handle_session_io(sess, role, mask)

    def shutdown(self) -> None:
        for sess in list(self.sessions.values()):
            self._close_session(sess)
        for sock in (self.listen_sock, self.ctl_sock):
            if sock is not None:
                try:
                    self.sel.unregister(sock)
                except (KeyError, ValueError):
                    pass
                try:
                    sock.close()
                except OSError:
                    pass
        self.sel.close()
        self._safe_unlink(self.listen_path)
        self._safe_unlink(self.ctl_path)


def main() -> int:
    parser = argparse.ArgumentParser(description="Lightweight Wayland AF_UNIX proxy with SCM_RIGHTS support")
    parser.add_argument("--listen", required=True, help="Proxy Wayland listening Unix socket path")
    parser.add_argument(
        "--upstream",
        default="/run/user/1000/wayland-1-agent",
        help="Upstream Wayland compositor socket path",
    )
    parser.add_argument("--ctl", default=None, help="Control Unix socket path for freeze/unfreeze/hotswap/stats")
    args = parser.parse_args()

    proxy = WaylandProxy(args.listen, args.upstream, args.ctl)

    def handle_stop(_signum: int, _frame: object) -> None:
        proxy.running = False

    def handle_freeze(_signum: int, _frame: object) -> None:
        proxy._set_frozen(True)

    def handle_unfreeze(_signum: int, _frame: object) -> None:
        proxy._set_frozen(False)

    signal.signal(signal.SIGINT, handle_stop)
    signal.signal(signal.SIGTERM, handle_stop)
    signal.signal(signal.SIGUSR1, handle_freeze)
    signal.signal(signal.SIGUSR2, handle_unfreeze)

    proxy.start()
    try:
        proxy.serve_forever()
    finally:
        proxy.shutdown()
    return 0


if __name__ == "__main__":
    sys.exit(main())
