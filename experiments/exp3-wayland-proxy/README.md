# Exp-3: Wayland 代理与虚拟显示缓冲 PoC

在隔离 git worktree（分支 `exp/wayland-proxy-buffer`）中验证：
1. `headless-daemon`、`wayland-daemon` 与 `gamescope --backend headless` 内 `wayland-window` 三种基线的真实内存占用（PSS / RSS）与进程数；
2. 纯 Python 标准库 AF_UNIX Wayland 代理（`wl_proxy.py`，支持 `SCM_RIGHTS` fd 透传与零泄漏回收）对 `gador` 的透明转发能力与开销；
3. Wayland 代理的 `freeze / unfreeze` 容错与 **raw-socket 上游热切（hotswap）** 的二元可行性结论；
4. `gamescope --backend headless --expose-wayland` 作为离屏虚拟显示缓冲的实际开销与控制面稳定性。

## 文件清单

- `wl_proxy.py`：基于 `socket.recvmsg` / `sendmsg` + `SCM_RIGHTS` 的轻量级 Wayland AF_UNIX 代理；只读解析 Wayland 8 字节线协议头统计 `wl_messages` / `bytes_relayed` / `fds_passed`；每次 `sendmsg` 传输 `ancdata` 后立即 `os.close(fd)`，partial write 不重发 `ancdata`；提供独立控制面 UDS（`stats` / `freeze` / `unfreeze` / `disconnect` / `hotswap <sock>`）。
- `run_exp3.py`：全自动隔离编排器，支持 `--phase all|baseline|proxy|probe|gamescope` 与 `--out <report.json>`。
- `README.md`：本实验说明、复现命令、实测数据与工程结论。

## 隔离与清理保证

- **零宿主配置污染**：所有 `gador` 实例均强制设置 `XDG_CONFIG_HOME=/tmp/g3-<pid>/cfg-<case>`、`AGENT_KERNEL_SOCKET=/tmp/g3-<pid>/ctl-<case>.sock`、`GADOR_VPN_NO_AUTO=1`、`--user-data-dir=/tmp/g3-<pid>/prof-<case>`。
- **绝不调用 `gador --desktop`**：不会触碰 43118 端口，也不会 supersede 宿主守护进程。
- **零桌面弹窗**：
  - `wayland-daemon` 仅连接 `/run/user/1000/wayland-1-agent`（无可见窗口）；
  - `wayland-window` 在 `unset WAYLAND_DISPLAY DISPLAY` 环境下运行于 `gamescope --backend headless --expose-wayland`，不接触用户的 `wayland-1`。
- **进程组级清理**：所有子进程以 `start_new_session=True` 启动，在 `try ... finally` 及 `SIGINT` / `SIGTERM` 处理器中按 `os.killpg` 执行 `SIGTERM -> 3s -> SIGKILL`，并递归删除 `/tmp/g3-<pid>`。
- **内置本地测试页**：因 Gador 安全策略对 `data:text/html,...` 返回 `ERR_DOMAIN_DENIED`，`run_exp3.py` 内置 `127.0.0.1:0` 临时 HTTP 服务提供 `/exp3`（静态页）和 `/anim`（`requestAnimationFrame` 持续帧提交页），不依赖外网。

## 复现命令

```bash
# 运行全部 4 个阶段（baseline + proxy + probe + 隔离/清理校验）
python3 experiments/exp3-wayland-proxy/run_exp3.py \
  --phase all --out /tmp/exp3-report.json

# 按需单独运行某一阶段（如需指定其他 gador 可执行文件可设 GADOR_BIN=/path/to/gador）
python3 experiments/exp3-wayland-proxy/run_exp3.py --phase baseline
python3 experiments/exp3-wayland-proxy/run_exp3.py --phase proxy
python3 experiments/exp3-wayland-proxy/run_exp3.py --phase probe
python3 experiments/exp3-wayland-proxy/run_exp3.py --phase gamescope
```

## 实测数据（2026-12-14，Arch Linux / Intel Arc MTL / gamescope 3.17.1）

### 1. Phase 1 基线内存对比（`capabilities` + `space.create(private)` + `page.open` 后）

| 模式 | 启动耗时 | 进程数 | PSS (MiB) | RSS (MiB) | 工作负载 |
| :--- | ---: | ---: | ---: | ---: | :--- |
| `headless-daemon` (`--ozone-platform=headless`) | 0.789 s | 11 | **494.24** | **1600.38** | PASS |
| `wayland-daemon` (`--ozone-platform=wayland` -> `wayland-1-agent`) | 1.044 s | 10 | **545.73** | **1639.80** | PASS |
| `wayland-window` (`gador --raw-desktop` in headless `gamescope`) | 1.297 s | 15 (gador) / 5 (gamescope) / 20 (total) | **666.46** (gador) + **140.55** (gamescope) = **807.00** | **2576.34** (gador) + **264.94** (gamescope) = **2841.28** | PASS（控制面 3/3 稳定） |

- **`wayland-daemon - headless-daemon` 增量**：**+51.49 MiB PSS**（+52,729 KiB），**+39.41 MiB RSS**（+40,360 KiB）。
- **关于 `gamescope` 参数**：实测 `gamescope 3.17.1` 传入 `--xwayland-count 0` 会直接以 `rc=1` 退出（`gamescope: invalid value for --xwayland-count, must be at least 1`），因此采用 `--xwayland-count 1` 运行。

### 2. Phase 2 `wl_proxy.py` 透传实测

| 指标 | 实测值 |
| :--- | :--- |
| `gador` 启动与标准工作负载（`capabilities` + `space.create` + `page.open`） | PASS（1.045 s） |
| `gador` 进程树内存（10 进程） | PSS **537.70 MiB** / RSS **1635.12 MiB** |
| 代理透传字节数 `bytes_relayed` | **6,620 B**（c2u: 2,496 B / u2c: 4,124 B） |
| Wayland 消息数 `wl_messages` | **198**（c2u: 81 / u2c: 117） |
| `SCM_RIGHTS` 透传 fd 数 `fds_passed` / `fds_closed` | **4 / 4**（`open_fd_count`: 8 -> 12，仅增加 2 条会话的 4 个 socket fd，**无 fd 泄漏**） |
| `wl_proxy.py` 自身内存 | PSS **9.93 MiB**（< 30 MiB 门禁） / RSS **17.70 MiB** |

### 3. Phase 3 容错与热切探针实测

- **(3a) `freeze` 2.0 s -> `unfreeze`**：
  - 冻结期间 `gador` 存活：`true`；解冻后存活：`true`；解冻后 `capabilities` 探针 `rc=0`（PASS）。
- **(3b) Raw-socket 上游热切（`hotswap`）**：
  - **无窗口静默态（`--agent-daemon`）**：启动后无持续 Wayland 帧交互（`wl_messages` 保持 198 不变），因此在客户端下一次发送 Wayland 请求之前表面保持静默。
  - **活跃窗口态（`gamescope` headless -> `wl_proxy.py` -> `gador --raw-desktop`，`wl_messages=971`, `fds_passed=18`）**：执行 `hotswap` 重连上游并触发新窗口（`--new-window` 发送旧 `object_id` 的 Wayland 请求）后，**`gador` 立即以退出码 `134`（SIGABRT）崩溃**，`capabilities` 返回 `ECONNREFUSED`。关键 stderr：
    ```text
    [ERROR:ui/events/platform/wayland/wayland_event_watcher.cc:47] libwayland: wl_display#1: error 0: invalid object 8
    [FATAL:ui/events/platform/wayland/wayland_event_watcher.cc:330] Check failed: err == 32 || err == 104. Wayland protocol error.
    ```
  - **二元结论**：**UNSUPPORTED（不支持）**。Wayland 是强有状态协议，客户端与 compositor 维护严格同步的 `object_id` 分配表；仅在传输层做 raw-socket 重连无法重建对象图，客户端一旦发出引用旧 `object_id` 的请求就会触发 `wl_display#1: error 0: invalid object` 并导致 Chromium `WaylandEventWatcher` 致命退出。
- **(3c) `gamescope --backend headless --expose-wayland` 评估**：
  - 本机（Intel Arc MTL + Vulkan DRM format modifiers）完整可用，启动耗时约 **1.30 s**，`gamescope` 自身常驻开销约 **140.55 MiB PSS / 264.94 MiB RSS**（含 Xwayland），控制面连续探针 3/3 稳定。

### 4. Phase 4 隔离与清理验证

- `~/.config/gador`：实验前后 `ino=34215880`、`mtime_ns=1797216151878689002` 完全一致（`untouched=true`）。
- `/run/user/1000/gador/ctl.sock`：实验前后 `ino=10932`、`mtime_ns=1797215571120724448` 完全一致（`untouched=true`）。
- 端口 `43118`：前后监听状态一致（`untouched=true`）。
- 清理结果：0 个残留实验进程，`/tmp/g3-*` 临时目录已彻底删除。

## 工程结论

1. **轻量级 Wayland 透明代理可行**：纯 Python `recvmsg`/`sendmsg` 代理仅占 ~9.9 MiB PSS，可稳定透传 `SCM_RIGHTS` fd 且零泄漏，适合做流量观测、短时 `freeze/unfreeze` 背压控制。
2. **Raw-socket 热切 compositor 不可行**：因为 Wayland 协议状态（`object_id`、`wl_registry` globals、`wl_surface` / `xdg_toplevel` 生命周期）绑定在单条连接上，若要实现“后台虚拟缓冲 ↔ 前台桌面窗口”的无感切换，**不能**靠 raw-socket 重连，而必须在更高层实现：
   - 要么做**有状态协议翻译/嵌套 compositor**（类似 `waypipe` / `gamescope` / 自定义 wlroots compositor，对外暴露稳定 `wl_display`，对内管理输出迁移）；
   - 要么直接在 Chromium / Gador 内部保持离屏渲染并通过窗口挂载/分离或 headless `gamescope` PipeWire 流按需展示。
3. **`gamescope --backend headless` 的定位**：在需要真实 Wayland 窗口与 GPU/Vulkan 合成但不打扰用户桌面的场景下稳定可用，但会引入 ~140 MiB PSS 的额外常驻开销（加上桌面版 `gador` 总计 ~807 MiB PSS，比 `headless-daemon` 高约 313 MiB PSS），适合按需拉起而非长期常驻轻量化后台。
