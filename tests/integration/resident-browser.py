"""Opt-in Wayland/Niri integration test. Uses only a disposable profile and its PID."""
import json
import os
from pathlib import Path
import socket
import struct
import subprocess
import sys
import tempfile
import time

import dbus


def wait_for(fn, label, timeout=12):
    until = time.monotonic() + timeout
    while time.monotonic() < until:
        value = fn()
        if value:
            return value
        time.sleep(0.1)
    raise AssertionError(label)


def request(sock, method, **params):
    body = json.dumps(dict(id=1, method=method, params=params)).encode()
    with socket.socket(socket.AF_UNIX) as client:
        client.settimeout(3)
        client.connect(str(sock))
        client.sendall(struct.pack(">I", len(body)) + body)
        with client.makefile("rb") as stream:
            while True:
                length, = struct.unpack(">I", stream.read(4))
                msg = json.loads(stream.read(length))
                if "id" in msg:
                    assert "result" in msg, msg
                    return msg["result"]


def windows(pid):
    items = json.loads(subprocess.check_output(["niri", "msg", "-j", "windows"]))
    return [w["id"] for w in items if w["pid"] == pid]


def close_window(pid):
    ids = wait_for(lambda: windows(pid), "no test window")
    assert len(ids) == 1, ids
    subprocess.run(["niri", "msg", "action", "close-window", "--id", str(ids[0])], check=True)
    wait_for(lambda: not windows(pid), "window still visible")
    time.sleep(0.7)


def tray_for(bus, pid):
    for name in bus.list_names():
        if not name.startswith(":"):
            continue
        try:
            if bus.call_blocking("org.freedesktop.DBus", "/org/freedesktop/DBus", "org.freedesktop.DBus", "GetConnectionUnixProcessID", "s", (name,)) != pid:
                continue
            obj = bus.get_object(name, "/StatusNotifierItem", introspect=False)
            path = obj.Get("org.kde.StatusNotifierItem", "Menu",
                           dbus_interface="org.freedesktop.DBus.Properties", timeout=1)
            menu = dbus.Interface(bus.get_object(name, path), "com.canonical.dbusmenu")
            _, tree = menu.GetLayout(0, -1, dbus.Array(["label"], signature="s"))
            actions = {str(props["label"]): key for key, props, _ in tree[2] if "label" in props}
            if "退出 Gador" in actions:
                return dbus.Interface(obj, "org.kde.StatusNotifierItem"), menu, actions
        except dbus.DBusException:
            continue


def check(launcher, background):
    with tempfile.TemporaryDirectory(prefix="gador-resident-") as tmp:
        root = Path(tmp)
        sock = root / "ctl.sock"
        with socket.socket() as free:
            free.bind(("127.0.0.1", 0))
            port = free.getsockname()[1]
        env = dict(os.environ, HOME=tmp, XDG_CONFIG_HOME=tmp, XDG_DATA_HOME=tmp,
                   GADOR_DATA_DIR=str(root / "profile"), GADOR_UI_PORT=str(port),
                   GADOR_BG_TRAY="1", GADOR_VPN_NO_AUTO="1", AGENT_KERNEL_SOCKET=str(sock))
        args = [launcher] if background else [launcher, "--desktop", "about:blank"]
        proc = subprocess.Popen(args, env=env)
        try:
            pid = proc.pid
            wait_for(lambda: sock.exists(), "missing control socket")
            caps = request(sock, "agent.capabilities")
            print("started", pid, caps["runtimeMode"], flush=True)
            assert caps["runtimeMode"] == ("daemon" if background else "desktop")
            if not background:
                close_window(pid)
                assert proc.poll() is None, "closing the last window stopped Gador"
            assert not windows(pid)
            sid = request(sock, "space.create", name="resident-check", authMode="private")["spaceId"]
            page = request(sock, "page.open", spaceId=sid, url="about:blank")["pageId"]
            bus = dbus.SessionBus()
            item, menu, actions = wait_for(lambda: tray_for(bus, pid), "no in-process Gador tray")
            print("tray", list(actions), flush=True)
            item.Activate(0, 0)
            wait_for(lambda: windows(pid), "tray did not open window")
            item.Activate(0, 0)
            close_window(pid)
            subprocess.run([launcher, "--desktop", "about:blank"], env=env, timeout=15, check=True)
            wait_for(lambda: windows(pid), "desktop launcher did not reuse browser")
            assert proc.poll() is None
            pages = request(sock, "page.list", spaceId=sid)["pages"]
            assert page in [p["pageId"] for p in pages], pages
            print("same PID and private page after reopening", pid, page, flush=True)
            if background:
                close_window(pid)
            menu.Event(actions["退出 Gador"], "clicked", dbus.Int32(0, variant_level=1), dbus.UInt32(0))
            assert proc.wait(timeout=12) == 0
            assert not sock.exists()
            assert not (root / "profile/SingletonLock").is_symlink()
            def closed():
                with socket.socket() as probe:
                    return probe.connect_ex(("127.0.0.1", port)) != 0
            wait_for(closed, "settings server left running")
            print("normal exit, no socket, lock or settings server", flush=True)
        finally:
            if proc.poll() is None:
                proc.terminate()
                try:
                    proc.wait(timeout=5)
                except subprocess.TimeoutExpired:
                    proc.kill()
                    proc.wait()


if __name__ == "__main__":
    check(sys.argv[1], False)
    check(sys.argv[1], True)
