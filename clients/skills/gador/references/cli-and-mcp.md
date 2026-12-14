# `gador` CLI、MCP 与通用 Agent 插件接入指南

## 1. 启动 `gador`（推荐桌面无窗口守护模式）

```bash
# 打包后默认无窗口后台常驻（不弹出任何窗口）
./dist/gador/bin/gador

# 需要桌面窗口时显式启动
./dist/gador/bin/gador --desktop
```

默认控制面 Socket：`$XDG_RUNTIME_DIR/gador/ctl.sock`（权限 `0600`，同 UID `SO_PEERCRED` 校验；可用 `AGENT_KERNEL_SOCKET` 覆盖）。

---

## 2. MCP Server 配置（Claude Code / Cursor / Codex / Antigravity / Windsurf）

在客户端 MCP 配置中加入：

```json
{
  "mcpServers": {
    "gador": {
      "command": "node",
      "args": ["/path/to/gador/clients/mcp-server/index.mjs"]
    }
  }
}
```

打包后可直接指向 `./dist/gador/bin/gador-mcp`。MCP Server 同时暴露：
- **Tools**：内核原语 + 高层网页自操作工具 + 模块发现工具（`module_list`）+ VPN 独立模块工具 + 隐私指纹防护独立模块工具（`privacy_shield_get`、`privacy_shield_set`、`privacy_audit_page`）+ 身份/登录态工具（`space_create` 具名身份与作用域投影、`space_list` 带 `domains` 的 `authSummary`、`space_auth_status`、`space_request_login`）+ 自动加载的 `clients/site-plugins/` 站点工具；
- **Resources**：`gador://skill`、`gador://spaces`、`gador://pages`、`gador://network`、`gador://vpn-profiles`、`gador://privacy-shield`、`gador://modules`；
- **Prompts**：`start_shared_task`、`start_private_vpn_task`、`request_human_takeover`、`debug_environment_privacy`。

---

## 2.1 空间认证模式、登录态查询与人工登录交接（协议与 MCP 对照）

| 能力 | 协议方法 | MCP 工具 | 说明 |
| :--- | :--- | :--- | :--- |
| 创建空间 | `space.create` | `space_create` | `authMode`: `shared` / `private` / `scoped` / `identity`；提供 `identity`（具名档案 `user-data-dir/identities/<name>/`）时 `authMode` 可省略；`scoped` 必填 `inheritDomains`；`writeBack` 默认 `false`，必须保持 `false`（单向只读 Cookie 投影） |
| 列出空间 | `space.list` | `space_list` | 传入 `domains` 时自动附带站点插件 `authHints`，每个空间返回 `authSummary`（不含 Cookie 值） |
| 登录态查询 | `space.authStatus` | `space_auth_status` | `{ spaceId, domains: [{ domain, status, expiresAt?, source }] }`，`status` 为 `logged_in` / `logged_out` / `unknown`，`source` 为 `site_rule` / `heuristic`；**永不返回 Cookie 明文或 Token** |
| 人工登录交接 | `space.requestLogin` | `space_request_login` | 打开登录页并冻结 Agent 写入（`USER_ACTIVE`），弹出可见窗口与「我已登录，交回 AI」按钮，Cookie/导航稳定 `stableMs`（500..5000）后自动交回；无窗口环境诚实返回 `ERR_VIEW_MOUNT_UNAVAILABLE` |
| 交回控制 | `space.completeLogin` | （内核侧/宿主按钮） | `{ ok, spaceId, controlState, trigger }`，`trigger` 为 `manual_button` / `auto_cookie_stable` / `auto_navigation_stable`，并推送事件 `space.loginCompleted` |

```js
// 具名身份档案
await client.createSpace({ name: "work", identity: "work-acct" });

// 主档案只读 Cookie 投影（单向，不回写）
await client.createSpace({
  name: "github-readonly",
  authMode: "scoped",
  inheritDomains: ["github.com"],
  writeBack: false,
});

// 登录态查询（结果不含任何 Cookie 值）
await client.spaceAuthStatus(spaceId, ["github.com"], authHints);

// 人工登录交接 + 交回
await client.requestLogin(spaceId, "github.com", "https://github.com/login", {
  authHints,
  stableMs: 1500,
});
await client.completeLogin(spaceId, "manual_button");
```

`agent.capabilities` 的 `supportedAuthModes` 给出当前内核支持的完整集合（旧内核可能仅在 `authModes` 中返回 `shared` / `private`）。

---

## 3. Shell CLI（`gador-ctl`，适合无 MCP 的 Shell 型 Agent / 脚本）

```bash
# 自检内核能力与运行模式
node clients/cli/gador-ctl.mjs capabilities

# 创建共享登录空间并静默打开页面（默认 1280x800 非零视口）
node clients/cli/gador-ctl.mjs space create --auth shared --name work
node clients/cli/gador-ctl.mjs page open sp_1 https://github.com

# 创建私密零 Cookie 空间并绑定独立 Fail-Closed VPN 出口
node clients/cli/gador-ctl.mjs space create --auth private --name anon
node clients/cli/gador-ctl.mjs network set --scope space:sp_2 --mode strict_tunnel --endpoint socks5://127.0.0.1:10808 --fail-closed

# 按需热挂载视图 / 人工接管 / 交回
node clients/cli/gador-ctl.mjs page attach pg_1 --interactive
node clients/cli/gador-ctl.mjs takeover release sp_1
node clients/cli/gador-ctl.mjs page detach pg_1

# 隐私与指纹防护配置及受管页面环境体检（需先安装 privacy-shield 模块）
node clients/cli/gador-ctl.mjs privacy get
node clients/cli/gador-ctl.mjs privacy set --level strict
node clients/cli/gador-ctl.mjs privacy audit pg_1

# 独立可选模块安装与整合（gador-mod）
node modules/cli.mjs list
node modules/cli.mjs install vpn
node modules/cli.mjs install privacy-shield
node modules/cli.mjs doctor
```

---

## 4. 通用 Function-Calling SDK 插件（OpenAI / Gemini / Anthropic / 自己写的框架）

```js
import { createGadorPlugin } from "./clients/plugin/sdk.mjs";

const plugin = createGadorPlugin();
await plugin.connect();

const systemPrompt = plugin.getSystemSkillPrompt();
const openaiTools = plugin.toOpenAITools();       // OpenAI / Gemini / DeepSeek
const anthropicTools = plugin.toAnthropicTools(); // Anthropic Claude

const result = await plugin.executeTool("browser_capabilities", {});
await plugin.close();
```

---

## 5. 一键安装 Skill 到本地 Agent 目录

```bash
# 预览安装路径（不写入磁盘）
node clients/plugin/install.mjs --all --dry-run

# 安装到 ~/.agents/skills/gador、~/.claude/skills/gador、~/.codex/skills/gador
node clients/plugin/install.mjs --all
```
