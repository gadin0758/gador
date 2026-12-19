<img src="assets/icon.svg" width="64" height="64" alt="Gador">

# Gador

> **免责声明 / 叠个甲**：本项目主要由 **AI 辅助制作**，**纯粹是为了自己使用而写的小工具**（因为需要一个可以让 AI 介入且顺手的浏览器，但一直没找到自己喜欢的，就干脆基于 Chromium 自己拼了一个）。目前仅提供 **Linux x86_64** 发行包，代码和文档按个人使用习惯编写，不保证适配所有环境，也不提供商业级保障；欢迎参考或按需自改，使用前请自行评估风险。

**AI-Agent 原生 Linux Chromium 浏览器**（基于 Chromium `158.0.8127.36` 内核构建，最新发行版：**`v0.1.3`**）。

Gador 将日常桌面浏览与 AI 自动化控制面原生融合，提供**桌面无窗口守护模式（`--agent-daemon`）与按需热晋升（`--promote`）**、**四态物理隔离 AgentSpace（`shared` / `private` / `scoped` / `identity`）**、**出站域名审计/拦截 + `writePolicy` + 账号级/密码/支付硬围栏与即时人工接管（`USER_ACTIVE`）**、**原生光效界面（Optical Lightfield）**以及**开箱即用的 Wayland + Fcitx5 中文输入法与 VA-API/HEVC 硬件解码**。

---

## 最新主线与版本亮点

### 当前 main 的更新（尚未发布到发行包）

- **关窗与退出**　有图形会话时，关闭最后一个浏览器窗口会保留后台任务。点击原生托盘或运行 `gador --desktop` 可唤回同一实例。在应用菜单或托盘选择「退出 Gador」会先处理关闭确认，再释放档案锁、控制套接字和随浏览器启动的设置服务。旧版 GTK 后台面板已移除。
- **图形与视频**　当离屏绘制或共享图像绑定暂时失败时，在有效的图形上下文中尝试恢复。同步状态无法确认时保留原有保护。离屏页播放视频时提高合成频率，暂停或移除最后一段视频后恢复到 60 Hz。播放期间可能增加耗电。
- **页面观察与快照**　支持增量观察、文章阅读和页面变化通知。首次读取会等待页面就绪，快照支持同源内嵌表单。详见[页面观察与集成验证](docs/gador-integration-lab.md)。
- **本机设置服务**　请求体超过 1 MiB 时返回 HTTP 413，并停止缓存多余数据，避免提前中止输入流影响下一次请求。

这些改动需要更新浏览器引擎、启动器和配套客户端。直接下载旧发行包不会获得上述改动。请参阅[常驻、图形和视频复测方法](docs/graphics-and-resident.md)。

### `v0.1.3` 更新亮点

- **安全底座（出站审计/拦截 + `writePolicy` + 账号级三层围栏）**：在 Chromium 浏览器进程网络层（`patches/0012`）接入按页/按空间出站审计与拦截（`audit` / `enforce_exfil` / `enforce_strict`，弹窗自动继承）；提供 `space` 级 `writePolicy`（`read_only` / `confirm` / `full`）CDP + 网络层双保险；对退出登录、删号/删库、改密、提交订单等账号级高危操作实施 URL + 交互语义 + 网络三层拦截并强制切入 `USER_ACTIVE` 人工接管；策略修改仅限宿主机本地 UI/工具栏/`gador-ctl`，MCP 端严格只读。
- **多账号具名身份与登录态体检**：新增 `identity`（独立持久化具名账号档案，同站工作号/个人号并存）与 `scoped`（按域单向只读 Cookie 投影，严格区分 host-only 与 domain cookie 且禁止写回污染主档案）；提供零 Cookie 明文泄露的 `space.authStatus`、`space.requestLogin`（含 2FA/OAuth 登录路径守卫的自动交回）与宿主专用的 `space.completeLogin`。
- **高层 MCP 操控与守护热晋升**：新增 `browser_wait_for`（`visible`/`hidden`/`present`/`absent` 四态多元素等待、支持 `AbortSignal` 取消、超时返回结构化结果不抛错）；`browser_snapshot` / `browser_type` / `browser_click` 原生支持同源 `iframe` 表单与 `contenteditable`/`designMode` 富文本编辑器（`iframeSelector >>> innerSelector`）；支持 SSO 跨站登录接管与持久化全局允许域名，以及无窗口守护进程热晋升为可见桌面态（`gador --promote` / `gador-ctl promote`）。

### `v0.1.2` 更新亮点

- **按需显示 AI 页面**。有图形会话时可按需挂载真实 `AgentViewWindow`。纯无头环境返回 `ERR_VIEW_MOUNT_UNAVAILABLE`。

### `v0.1.1` 更新亮点

- **重 DOM / 视频站点稳定性根治**：关闭全局 `dcheck_always_on = false` 重编 Chromium 158，彻底消除 Bilibili 等重 DOM 站点因 `EXPENSIVE_DCHECKS`（如 `inline_node.cc:2299` 1px 浮点舍入差）触发的渲染进程 `SIGSEGV` 崩溃与排版性能拖累；打包脚本 `scripts/package-gador.sh` 新增 `-DDCHECK_ALWAYS_ON=1` 自动拦截守卫。
- **Wayland 中文输入法（Fcitx5）与后台稳定性**：修复 `text-input-v3` 死锁补丁（`patches/0009`）与 Wayland 后台/遮挡窗口超过 60 帧时的 Presentation Callback 缓冲区溢出补丁（`patches/0008`）；桌面启动器自动注入 `--ozone-platform=wayland --enable-wayland-ime --wayland-text-input-version=3`。
- **硬件解码与媒体感知**：默认启用 `use_vaapi = true` 与 `enable_platform_hevc = true`（VA-API / H.265 硬解），附带独立可插拔双模视频流感知模块 `media-watch` 与 IPv6 默认关闭防卡顿策略。

---

## 核心文档索引

| 文档 | 内容说明 |
| :--- | :--- |
| [使用说明文档（User Guide）](docs/user-guide.md) | 发行包/源码安装、启动形态、Wayland IME、桌面设置项、模块驱动的自定义设置权限、AI 客户端接入与常见排障 |
| [完整接口文档（API Reference）](docs/api-reference.md) | UDS 0600 二进制协议、内核 RPC、事件与错误码、MCP Server、本机 HTTP API、CLI 与 SDK 全量参考 |
| [模块设计与整合指南（Module Architecture）](docs/module-architecture.md) | 独立可插拔模块架构、清单规范、互斥槽位、轻量 `bubblewrap` 沙箱与按模块动态授权自定义设置机制 |
| [自定义模块开发与签名指南（Module Developer Guide）](docs/module-developer-guide.md) | 明文模块制作脚手架（`gador-mod init`）、自定义设置权限声明（`settingsSchema`）、仅敏感资料 AES-256-GCM 加密密库、自定义 Ed25519 密钥签发与统一验证教程 |
| [开发规范（Development Guide）](docs/development-guide.md) | 洁净室开发原则、Skill-First 同步规范、C++20/Node/TrustedTypes 编码红线、增量构建打包与高危回归门禁 |
| [架构蓝图（Architecture）](docs/architecture.md) | 底层 Chromium 内核架构与 P0/P1 核心设计真相来源 |
| [Agent Skill 操作规范（SKILL.md）](clients/skills/gador/SKILL.md) | 面向外部 AI Agent 的标准化接入指南与自描述能力契约 |

---

## 快速开始

### 1. 安装核心浏览器与工具链

**方式 A：直接安装 GitHub Release 预编译发行包（推荐，Linux x86_64）**

从 [Releases (`v0.1.3`)](https://github.com/gadin0758/gador/releases/tag/v0.1.3) 下载 `gador-v0.1.3-linux-x86_64.tar.xz` 与 `SHA256SUMS.txt`：

```bash
sha256sum -c SHA256SUMS.txt --ignore-missing
tar -xJf gador-v0.1.3-linux-x86_64.tar.xz
cd gador-v0.1.3-linux-x86_64 && ./install.sh
```

**方式 B　从主线源码构建并安装**

更新本地源码后，先按[开发指南](docs/development-guide.md)应用 Chromium 补丁并编译匹配的引擎。以下安装命令使用现有构建产物，旧引擎需要先重新构建。

```bash
# 增量打包并安装核心浏览器至 ~/.local/share/gador，创建 ~/.local/bin/gador* 命令
npm run install:local
```

安装完成后提供以下命令：
- `gador` — 默认以桌面无窗口守护模式（`--agent-daemon`）常驻后台
- `gador --desktop` — 启动原生桌面浏览器（单层原生 UI + AI 光效 + Wayland IME + 4 引擎新标签页）
- `gador --promote` — 将运行中的无窗口守护进程热晋升为可挂载真实窗口的桌面运行态
- `gador --status` — 查看浏览器进程与空间状态，输出 JSON，不会启动浏览器
- `gador-ui` — 独立启动本机控制面桥接服务（`http://127.0.0.1:43118`）
- `gador-mcp` — 标准 stdio MCP Server（自动接入 Claude Code / Codex / Cursor / Antigravity）
- `gador-ctl` — 零依赖内核命令行控制工具
- `gador-mod` — 独立可选模块安装与整合管理器

### 2. 自定义模块与按需开放的自定义设置权限

核心浏览器默认保持精简与最小权限面，不预置额外高权限功能开关。用户可按 [自定义模块开发与签名指南](docs/module-developer-guide.md) 自行开发或导入经 Ed25519 签名验证的模块；**仅当对应模块加入并启用后**，浏览器设置页与 `gador-mod settings` 才会依据该模块 `module.json` 中声明的功能清单（`settingsSchema`）向用户动态开放对应的自定义设置权限：

```bash
# 查看当前模块状态与规范
gador-mod list
gador-mod spec

# 查询已启用模块向用户开放的自定义设置面板与当前值
gador-mod settings list
gador-mod settings <moduleId> get
gador-mod settings <moduleId> set <key> <value>

# 检查所有已安装模块的签名、沙箱与整合健康度
gador-mod doctor
```

### 3. 运行高危回归门禁测试

```bash
# 仅运行 C++20 内核核心单测
npm run test:cpp

# 运行全量 P0/P1 回归门禁（含 Skill 同步、MCP、模块安装、真实引擎测试）
npm run test:gate

# 对运行中的真实 Gador 引擎 Socket 执行全量门禁
AGENT_KERNEL_SOCKET="$XDG_RUNTIME_DIR/gador/ctl.sock" npm run test:gate
```
