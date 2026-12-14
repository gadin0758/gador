# Site Plugin（站点语义插件）规范 v0.1

当某个高频网站尚未原生支持 **WebMCP** 时，可通过 `clients/site-plugins/<domain>/plugin.json` 为该站点补充一层声明式语义工具。插件加载器会自动把这些工具注册到 MCP Server 的工具列表以及 `agent.capabilities` 中，帮助任意 AI Agent 读懂并稳定操控该站点。

## 目录结构

```text
clients/site-plugins/
└── example.com/
    ├── plugin.json        # 工具清单、匹配域名、所需 authMode、可选 authHint 与输入 Schema
    └── actions/           # 声明式步骤或受控脚本（仅使用稳定语义定位器，禁止硬编码像素坐标）
```

## 可选 `authHint`（登录态判定与登录页定位）

插件可以在清单顶层声明 `authHint`，供 `space.authStatus`、`space.list(domains)` 与 `space.requestLogin` 使用：

```json
{
  "domain": "github.com",
  "authMode": "shared",
  "authHint": {
    "domain": "github.com",
    "loginUrl": "https://github.com/login",
    "cookieNames": ["user_session", "__Host-user_session_same_site", "logged_in"],
    "cookiePrefixes": ["user_session"],
    "requireHttpOnly": false,
    "requireSecure": true
  },
  "tools": []
}
```

| 字段 | 必填 | 说明 |
| :--- | :--- | :--- |
| `domain` | 否（默认取插件 `domain`） | 规则适用的主域名；子域名按父域名匹配（`gist.github.com` → `github.com`） |
| `loginUrl` | 否 | 该站点的登录页，`space.requestLogin` 未显式传 `loginUrl` 时使用（仅允许 http/https） |
| `cookieNames` | 否 | 存在即视为 `logged_in` 的会话 Cookie 名 |
| `cookiePrefixes` | 否 | 同上，按名称前缀匹配 |
| `loggedOutCookieNames` | 否 | 存在即视为 `logged_out` 的 Cookie 名 |
| `requireHttpOnly` | 否（默认 `false`） | 仅在显式 `true` 时要求 Cookie 带 HttpOnly |
| `requireSecure` | 否（默认 `false`） | 仅在显式 `true` 时要求 Cookie 带 Secure |

**硬约束**：`authHint` 只能声明 Cookie **名称/前缀与属性要求**，严禁写入任何 Cookie 值、Token、账号或密码；登录态接口也永不回传 Cookie 明文。

加载器侧对应导出（`clients/mcp-server/site-plugins.mjs`）：

- `collectSiteAuthHints(pluginsDir?)`：从所有合法且声明了 `authHint` 的站点插件返回规范化规则数组 `{ domain, loginUrl?, cookieNames, cookiePrefixes, loggedOutCookieNames, requireHttpOnly, requireSecure }`（损坏的清单会被跳过而不是抛错）；
- `findSiteLoginUrl(domain, pluginsDir?)`：按精确域名或父域名匹配（优先最具体的规则）返回 `authHint.loginUrl`，无匹配或非 http(s) 时返回 `null`；
- 加载后的插件对象会保留规范化后的 `authHint`。

## 约束红线

1. **禁止硬编码凭证或私密 Token**：认证一律依托浏览器的 `authMode: "shared"` 持久化 Profile，或在无登录场景显式声明 `authMode: "private"`。
2. **禁止脆性像素坐标**：必须优先使用 ARIA Role/Name、稳定 `data-testid`、语义选择器或站点自带 WebMCP 工具。
3. **敏感动作显式标注**：涉及提交、删除、转账、权限变更的工具必须声明 `"requiresConfirmation": true`，触发人工接管或确认。
4. **必须附带 Fixture 回归用例**：每个站点插件应提供最小 HTML Fixture 验证定位器唯一性，确保页面改版时能第一时间发现失效。
