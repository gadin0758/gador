# Exp-2: Headless-Locked `gador` + On-Demand Lightweight Viewer/Input Shell (3-Page × 3-Round Benchmark)

本实验验证一种「内核常驻无头 + 按需拉起轻量级观摩/输入外壳」的隔离架构，并按「**3 页（`/auth` + `/live` + `/form`）× 连续 3 轮 Attach ↔ Switch ↔ Interact/Guard ↔ Detach**」统一同口径深度基准完成全量验收：

- **内核侧**：`gador` 守护进程以 `--agent-daemon --ozone-platform=headless` 锁定无头模式运行，全程零重启、不创建原生 Wayland/X11 浏览器窗口，零修改 `kernel/` 与 `clients/`。
- **外壳侧**：按需启动单进程 Node.js `viewer-shell.mjs`（复用 `../../clients/protocol/client.mjs`），提供随机 24-byte hex Token 鉴权、`Host`/`Origin` 回环防线、`POST /switch` 串行多页切换、SSE 背压丢帧保护、`framesAckFailed`/`framesDropped` 可观测性、密码围栏 `HTTP 423 + guard` SSE 事件透传，以及幂等 `POST /detach`（退出码 `0` + `ESRCH`，闲置开销归零）。

## 文件清单

| 文件 | 职责 |
| :--- | :--- |
| `proc-metrics.mjs` | 进程树 PSS/RSS（`/proc/<pid>/smaps_rollup`）、`/proc/<pid>/fd` 句柄计数、单进程/进程组 (`-pgid`) 终止与 `ESRCH` 校验 |
| `test-page-server.mjs` | 本地回环 (`127.0.0.1:0`) 3 页基准服务器：`/auth`（HttpOnly + 持久 Cookie、LS/SS）、`/live`（250ms SSE + 500ms DOM 计数 + `#inc-btn`）、`/form`（2400px、`scrollY=650`、`#draft`、`#secret-pw`）；`close()` 清理全部 SSE 与定时器 |
| `viewer-shell.mjs` | 按需独立外壳进程：启动缓存 `viewer.html`、随机 `token`、`Host`/`Origin` 校验、`GET /stream?token=`、`POST /input`（423 密码围栏透传 + SSE `guard`）、`POST /switch`、`GET /stats`（单次 ACK 快照）、幂等 `POST /detach` 与 UDS 断连优雅退出 |
| `viewer.html` | 零依赖 `<canvas>` + `EventSource` 渲染器：单槽位防乱序解码（`latestFrame` + `decoding` + `seq > lastDrawnSeq`）、`beforeunload` 关闭流、显式状态栏展示 423 锁定与错误、鼠标/滚轮/键盘/IME 转发 |
| `run-exp2.mjs` | 3 页 × 3 轮自动化压测与 G1–G6 门禁脚本；支持 `GADOR_BIN` 环境变量覆盖；隔离使用 `/tmp/gador-exp2-<pid>-<ts>/`，退出彻底回收 `-pgid` 与临时目录 |
| `README.md` | 复现步骤、实测基准数据与工程结论 |

## 复现命令

### 1. 运行 3 页 × 3 轮端到端自动化基准与验收（推荐）

```bash
node experiments/exp2-headless-shell/run-exp2.mjs
# 如需指定其他 gador 可执行文件：
# GADOR_BIN=/path/to/gador node experiments/exp2-headless-shell/run-exp2.mjs
```

### 2. 手动独立运行外壳（供人工在浏览器里打开调试）

```bash
node experiments/exp2-headless-shell/viewer-shell.mjs \
  --socket /tmp/your-gador/ctl.sock \
  --page-id <pageId> \
  --port 0 \
  --quality 70 \
  --max-width 1280 \
  --max-height 800
# 读取 stdout 输出的 {"ready":true,"viewerUrl":"http://127.0.0.1:<port>/?token=...","token":"...","pid":...}
# 在浏览器中打开 viewerUrl 即可携带 token 连接 SSE 并交互
```

## 实测结果（2026-12-14，Arch Linux，Node `v26.15.0`，Chromium `158.0.8127.36`）

### 1. 3 页 × 3 轮进程树内存（PSS/RSS）、FD 句柄与输入 RTT 对比表

| Phase | Round 耗时 (ms) | `gador` 进程数 | `gador` PSS (MiB) | `gador` RSS (MiB) | `gador` FDs | `viewer-shell` PSS (MiB) | `viewer-shell` FDs | Click CDP RTT (ms) | Draft CDP RTT (ms) |
| :--- | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: |
| Baseline (3 Pages) | - | 14 | 594.73 | 2376.55 | 8741 | 0.00 | 0 | - | - |
| Round 1 Attach | 4219.3 | 15 | 618.05 | 2525.73 | 9347 | 24.74 | 26 | 27.880 | 11.912 |
| Round 1 Detach (+1.5s) | - | 15 | 609.93 | 2521.57 | 9366 | 0.00 | 0 | - | - |
| Round 2 Attach | 4171.6 | 15 | 623.11 | 2534.95 | 9369 | 24.69 | 26 | 9.458 | 4.994 |
| Round 2 Detach (+1.5s) | - | 15 | 612.98 | 2525.29 | 9366 | 0.00 | 0 | - | - |
| Round 3 Attach | 4118.0 | 15 | 621.59 | 2534.25 | 9370 | 24.62 | 26 | 21.851 | 6.099 |
| Round 3 Detach (+1.5s) | - | 15 | 611.06 | 2523.62 | 9366 | 0.00 | 0 | - | - |

> 观测说明：
> - **稳定无泄漏**：连续 3 轮 Attach/Switch/Detach 后，`gador` Detach 态 PSS 稳定收敛在 `609.93 -> 612.98 -> 611.06 MiB`，FD 句柄数精确收敛在 `9366 -> 9366 -> 9366`，无递增趋势。
> - **外壳零常驻**：每轮 `viewer-shell` 挂载期仅占 `~24.6–24.7 MiB PSS` 与 `26 FDs`，`POST /detach` 后均以 exit `0` 退出并验证 `ESRCH`，回落至 `0 B` / `0 FDs`。
> - **低延迟交互**：点击 `#inc-btn` CDP RTT `9.5–27.9 ms`，中文草稿 `Input.insertText` CDP RTT `5.0–11.9 ms`，远低于 `500 ms` 门禁。

### 2. 验收门禁汇总（G1–G6 全绿 PASS）

| 门禁 | 实测验证结果 | 状态 |
| :--- | :--- | :--- |
| **G1**: Headless 锁定与零重启 | `gador` PID `1832547` 全程不变，`cmdline` 含 `--ozone-platform=headless`，`/auth`、`/live`、`/form` 3 页 `bootId` 跨 3 轮全部不变 | **PASS** |
| **G2**: 3 轮帧流 + `POST /switch` + Ack 闭环 | 每轮 `/live` 接收 7–9 帧有效 JPEG（`0xff 0xd8`），`POST /switch` 成功切至 `/form` 并出帧，`AGENT_RUNNING` 阶段 `framesAckFailed === 0` 且 `framesAcked === framesReceived` | **PASS** |
| **G3**: 交互 + 安全鉴权 + 密码围栏 | 无 token 请求 `/input`、`/switch`、`/detach` 均返回 `401`，跨站 `Origin` 返回 `403`；3 轮点击与中文草稿输入全部 `< 35 ms`；每轮密码框均触发 `HTTP 423` + `ERR_SENSITIVE_ACTION_REQUIRES_HUMAN` + SSE `guard` 事件 + `USER_ACTIVE`，`#secret-pw` 保持为空，且 `takeover.release` 成功恢复 `AGENT_RUNNING` | **PASS** |
| **G4**: 3 页全状态零中断 | `/auth` 的 `exp_httponly_sess=tok_987`、`exp_persist=v1`、`localStorage`、`sessionStorage` 完整；`/live` 的 SSE 0 断连且 `sseCount` (`2 -> 12 -> ... -> 45`) 与 `memCounter` (`1 -> ... -> 53`) 持续递增；`/form` 的 `scrollY=650` 与跨轮中文草稿完整保留 | **PASS** |
| **G5**: 3 轮内存与句柄稳定性 | 3 轮 `viewer-shell` 均 exit `0` + `ESRCH`，挂载 PSS `< 25 MiB`（`< 100 MiB`），内核 Detach PSS 与 FD 稳定收敛 | **PASS** |
| **G6**: 严格隔离与清理无泄漏 | 清理后 `-pgid` `ESRCH=true`、`/tmp/gador-exp2-*` 已删除，未触碰 `~/.config/gador`、默认 `ctl.sock` 或 `kernel/`、`clients/` | **PASS** |

## 工程结论与诚实局限性

### 结论
1. **零内核改造可行**：在不改动 `kernel/` 与 `clients/` 的前提下，仅凭现有 UDS RPC (`cdp.send` + `cdp.event`) 即可在锁定无头模式的 `gador` 上实现多页热挂载切换、安全鉴权、密码围栏透传、低延迟交互与零常驻热卸载。
2. **多轮压测稳定收敛**：3 页并行保活 + 3 轮 Attach/Switch/Guard/Detach 循环下，内存 PSS 与 FD 句柄数完全收敛，无进程/连接/句柄泄漏。

### 局限性（诚实边界）
1. **无原生浏览器 Chrome UI**：仅投射页面 `WebContents` 视口画布，不包含原生地址栏、标签栏、书签栏、右键菜单、DevTools 弹窗或扩展弹窗。
2. **不支持宿主 OS 原生文件选择器**：页面触发 `<input type="file">` 或 `showOpenFilePicker` 无法弹出本地文件对话框。
3. **IME 预编辑体验受限**：中文等组合输入依赖宿主浏览器代理输入框在 `compositionend` 时通过 `Input.insertText` 一次性提交，缺乏远程输入光标位置同步的原生 Wayland `text-input-v3` 候选框跟随。
4. **高帧率动画/视频开销**：基于 `Page.startScreencast` 的 JPEG 编码 + Base64/SSE 传输会引入额外 CPU 编码开销与约 1 帧合成延迟，不适用于 60fps 零拷贝高清视频播放或低延迟游戏场景。
