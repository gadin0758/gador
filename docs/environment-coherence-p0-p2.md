# Gador 环境一致性与标记清理集成记录（P0 + P1 + P2）

> 日期：2026-12-18  
> 适用内核：Chromium `158.0.8127.36`（`is_component_build = true`，Linux x86_64）  
> 合规边界：本方案仅用于主流浏览器标准的环境一致性、自动化/无头非标准标记清理、隐私保护与离线回归自检；**严禁**用于绕过 CAPTCHA、2FA 或访问控制（遇到人机验证仍须通过 `takeover.request` 交由人类完成）。

---

## 1. 开源方案调研与选型取舍

调研了五个主流 Chromium 底层修改项目后，按「最小侵入、最高内部自洽、零破坏现有功能」原则挑取最契合 Gador 架构的部分：

| 参考项目 | 吸收的优点 | 明确摒弃的做法 |
| :--- | :--- | :--- |
| **Clearcote Browser** (`clearcotelabs/clearcote-browser`) | 1) 「不乱加噪、先保自洽」原则；2) 离线自指不变量门禁（`worker-vs-main`、`1/512` 网格、`bcr-vs-range`、Canvas 平铺与子矩形一致、WebGL clear 一致）；3) Render-Backend Rule（绝不在软渲上伪造独显字符串）；4) 消除 C++ getter 计时异常 | 不引入全量 50+ 补丁重框架，避免与 Gador Chromium 158 升级产生高昂 rebase 成本 |
| **Fortress** (`tiliondev/fortress`) | 1) 通过 `content/common/renderer.mojom::InitializeRenderer` 走 Mojo IPC 按 `BrowserContext` 下发硬件策略，命令行零痕迹；2) 四层边界模型（Driver / CDP / Engine C++ / Network）；3) 单职责小补丁 | 不做闭源二进制分发，全部可从补丁树复现 |
| **FingerprintChromium** (`adryfish/fingerprint-chromium`) | 1) 精简 C++ 源码切入点参考；2) 模块化可关闭开关思想 | **摒弃**粗暴破坏 `v8-runtime-agent-impl.cc`（会废掉人类 DevTools Console 与 `Runtime.addBinding`）；**摒弃**全局单一种子 |
| **BotBrowser** (`botswin/BotBrowser`) | 1) 无头与有头保持同一套内核级行为；2) `removeHeadless.diff` 极简切入点 | 保持 Gador 独立 VPN 模块解耦，暂不改动网络栈 QUIC 代理底层 |
| **CloakBrowser** (`CloakHQ/CloakBrowser`) | 认清纯 `headless` 极限——印证 Gador 默认优先真实 Wayland 无窗口态 + 按需热挂载真实顶层窗口路线的合理性 | 不引入黑盒闭源二进制 |

---

## 2. 集成清单（P0 + P1 + P2）

### P0：Chromium 158 C++ 层标准环境标记清理
- **补丁文件**：`patches/0015-clean-headless-and-automation-markers.patch`
- **精确改动**：
  1. `components/embedder_support/user_agent_utils.cc`：在 `GetUserAgentInternal()` 中移除 `--headless` 时插入 `"Headless"` 前缀的逻辑，使 `navigator.userAgent` 与 `Sec-CH-UA` 保持桌面 Chrome 一致。
  2. `headless/lib/browser/headless_browser_impl.cc`：将 `kHeadlessProductName` 从 `"HeadlessChrome"` 改为 `"Chrome"`，同步修正 `HeadlessBrowser::GetProductNameAndVersion()` 与 `GetUserAgentMetadata()`。
  3. `content/child/runtime_features.cc`：移除由 `--enable-automation`、`--headless`、`--remote-debugging-pipe`、`--remote-debugging-port=0` 自动激活 `WebRuntimeFeatures::EnableAutomationControlled(true)` 的 4 处触发路径。
  4. **有意保留**：
     - 保留 `third_party/blink/renderer/core/frame/navigator.cc` 原实现（默认 `navigator.webdriver === false` 且为原生 C++ getter，仍兼容显式 probe 覆写）；
     - 保留 `v8/src/inspector/v8-runtime-agent-impl.cc` 原实现（不破坏 DevTools Console，继续依靠 Gador `AgentCdpBridge` 默认不发 `Runtime.enable` 避免 CDP 副作用）；
     - 核实 `scripts/build-chromium.sh` 与 `out/AgentDev/args.gn` 已启用 `proprietary_codecs = true` 与 `ffmpeg_branding = "Chrome"`。

### P1：内核级同源硬件属性一致性（Mojo IPC + 扩展自洽清理）
- **零 Chromium 依赖纯策略层**：
  - `kernel/core/hardware_profile_policy.h` / `.cc`：解析 `GADOR_HARDWARE_PROFILE_OVERRIDE`（格式 `cores:mem_mb` 或 `0:0`/`off`，越界 fail-closed）与 `~/.config/gador/modules.json` + `privacy-shield.json`（模块未启用 / `level=="off"` / `hardwareNormalization==false` → `{0, 0}` 保持真实硬件；`standard` → `{8, 8192}`；`strict` → `{4, 4096}`）。
  - 单元测试：`kernel/core/kernel_core_unittest.cc` 新增 `TestHardwareProfilePolicyEnvAndPrivacyConfig()`。
- **Chromium 集成层**：
  - `kernel/agent_hardware_profile.h` / `.cc`：带 2 秒 TTL 内存缓存与互斥锁保护，按 `BrowserContext` 解析硬件策略，零热路径磁盘 I/O。
  - 注册进 `kernel/BUILD.gn`。
- **Chromium 158 补丁**：`patches/0016-kernel-coherent-hardware-profile-ipc.patch`
  - `third_party/blink/public/common/device_memory/approximated_device_memory.{h,cc}`：
    - 提炼无状态纯函数 `ApproximateMemoryMB(int64_t)`（复用 W3C 2 的幂取整与 `[2.0, 32.0]` GB 限幅）；
    - 新增进程内线程安全原子覆盖（`std::atomic<uint32_t>` / `std::atomic<float>`，`memory_order_relaxed`）：`SetHardwareProfileOverrideForProcess()` 与 `GetHardwareConcurrencyOverride()`。
  - `third_party/blink/renderer/core/frame/navigator_concurrent_hardware.cc`：零锁原子读取覆盖值（天然同步覆盖主帧、iframe、Web Worker、Service Worker，消除 getter 计时差异）。
  - `content/public/browser/hardware_profile_hook.{h,cc}` & `content/public/browser/BUILD.gn`：沿用 Gador 既有 `agent_worker_websocket_hook` 架构范式，新增独立轻量回调钩子 `SetAgentHardwareProfileCallback` / `RunAgentHardwareProfileCallback`（不侵入 `content_browser_client.h` 等全局高频头文件，避免上游升级冲突），由 `kernel/agent_ipc_server.cc` 在浏览器启动时注册并在 `PostMainMessageLoopRun` 清理。
  - `content/common/renderer.mojom`、`content/browser/renderer_host/render_process_host_impl.cc`、`content/renderer/render_thread_impl.{h,cc}`：通过 `InitializeRenderer` Mojo IPC 在渲染进程初始化时下发 `(hardware_concurrency_override, device_memory_mb_override)`，命令行零痕迹。
  - `content/browser/client_hints/client_hints.cc`：`AddDeviceMemoryHeader` 接入 `BrowserContext*`，通过同一 `RunAgentHardwareProfileCallback` + `ApproximateMemoryMB` 计算导航头 `Sec-CH-Device-Memory`（不污染 Browser 全局静态状态），实现 **Browser 导航头 == Renderer 子资源头 == Main Thread JS == Web Worker JS** 四路同源一致。
- **MV3 扩展清理与重签**：
  - `modules/privacy-shield/extension/privacy-shield-main.js`：移除 `Function.prototype.toString` 篡改、移除 `navigator.webdriver` / `hardwareConcurrency` / `deviceMemory` 的 JS `Object.defineProperty` 覆写、移除破坏纯色填充和子矩形一致性的 Canvas/WebGL/Audio JS 扰动及破坏 `bcr-vs-range` 的 `getBoundingClientRect` 偏移；仅保留与 `background.js` `Sec-GPC: 1` 请求头协同的 `navigator.globalPrivacyControl`。
  - 使用 `gador-official-v1` 私钥重新签名 `modules/privacy-shield/signature.json` 并通过 `verifyModulePackage` 校验。

### P2：离线环境自洽回归门禁
- **测试文件**：`tests/regression/environment-coherence.test.mjs`（已接入 `package.json` 的 `npm run test:gate`）
- **覆盖范围**：
  1. **静态契约门禁**：验证 `0015`/`0016` 补丁存在且 `scripts/apply-patches.sh` 幂等通过；验证 `build-chromium.sh` 编解码参数；验证 `privacy-shield-main.js` 不含 `toString`/navigator/DOMRect 篡改且 Ed25519 签名有效。
  2. **实机离线自洽门禁（零外网，本地 `127.0.0.1` fixture + 真实 Gador 引擎 UDS 驱动）**：
     - Case A（`GADOR_HARDWARE_PROFILE_OVERRIDE=0:0` 真实硬件）：校验无 `HeadlessChrome` UA、UA 与 HTTP/`Sec-CH-UA` 一致、`navigator.webdriver === false`、跨 iframe realm `Function.prototype.toString` 全为 `[native code]`、Main vs Worker 一致（`userAgent`/`hardwareConcurrency`/`deviceMemory`/`OffscreenCanvas.measureText`）、`measureText` 1/512 网格、`bcr-vs-range` 一致、Canvas 纯色填充与子矩形重叠字节一致、WebGL clear 回读均匀。
     - Case B（`GADOR_HARDWARE_PROFILE_OVERRIDE=4:4096` Mojo IPC 归一化）：校验 Main/Worker `hardwareConcurrency === 4`、`deviceMemory === 4`、跨 iframe 原生性保持、Browser 导航头与 Renderer 子资源头 `Sec-CH-Device-Memory === 4`。

---

## 3. 已知限制与后续演进建议

1. **硬件配置动态热更新**：当前 `InitializeRenderer` 在渲染进程创建时下发硬件策略；修改 `privacy-shield.json` 后对**新创建的渲染进程/新导航站点**生效，已存活的旧渲染进程需刷新或新开页面才会拿到新值（2 秒缓存 TTL）。
2. **多 AgentSpace 独立硬件画像**：`GetHardwareProfileOverride(BrowserContext*)` 接口已预留 `BrowserContext*` 参数，后续可直接按 `AgentSpace`（如 `private`/`identity` 空间）绑定差异化策略而无需改动 Mojo 接口。
3. **验证与实机结果**：见下方第 4 节实测记录。

---

## 4. 验证与实机检测结果（2026-12-18）

| 门禁 | 执行命令 | 实测结果 |
| :--- | :--- | :--- |
| **G1 补丁幂等** | `bash scripts/apply-patches.sh sources/chromium-158.0.8127.36` | **PASS**（exit 0，16/16 补丁 `0001`–`0016` 全部幂等匹配，与 `0012` 零上下文重叠） |
| **G2a C++20 纯策略单测** | `npm run test:cpp` | **PASS**（exit 0，`-Wall -Wextra -Werror` 零警告，`HardwareProfilePolicy env & privacy-shield config` 通过） |
| **G2b 扩展重签校验** | `node modules/cli.mjs verify modules/privacy-shield` | **PASS**（`valid: true`，`keyId: gador-official-v1`，`packageDigest: 16e6fcb77699...`） |
| **G3 Chromium 158 增量构建** | `ninja -C sources/chromium-158.0.8127.36/out/AgentDev chrome` | **PASS**（exit 0，`[60/60] LINK ./chrome` 完成，`vaapi-component-linkage` 门禁通过） |
| **G4 P2 离线实机自洽门禁** | `node --test tests/regression/environment-coherence.test.mjs` | **PASS**（2/2 pass, 0 fail, 0 skipped, 7.61s；实机验证 Case A 真实硬件 `0:0`、Case B Mojo IPC `4:4096` 四路一致、Case C 真实 `privacy-shield.json(standard)` + 加载重签扩展 `8核/8GB + GPC=true + 跨 iframe 原生`、Case D `--headless=new` 无 `HeadlessChrome` 与 `webdriver=false`） |
| **G5 全量回归门禁** | `npm run test:gate` | **PASS**（exit 0，C++20 全部通过 + Node 回归 `175 tests: 174 pass, 0 fail, 1 skipped`） |

### 代码审查中发现并已当场修复的 4 个问题
1. **Required（补丁上下文冲突）**：初版将 `#include "agent_hardware_profile.h"` 贴在 `0012` 补丁行旁导致 `patch -R` 误判；后重构为独立轻量钩子 `content/public/browser/hardware_profile_hook.{h,cc}`，彻底脱离 `content_browser_client.h` 与 `chrome_content_browser_client.cc`，既消除补丁冲突又把未来增量编译面从 600+ 文件压至十余文件。
2. **Required（测试假绿风险）**：初版 `environment-coherence.test.mjs` 对 `Sec-CH-Device-Memory` 头用了 `if (browserMemHeader)` 条件断言；已改为强制断言并在实机 Case B/C 中验证 Browser 导航头与 Renderer 子资源头确实发出且严格等于 `4` / `8`。
3. **Required（Chromium 编译约束）**：`base::NoDestructor<CachedHardwareProfile>` 因 `CachedHardwareProfile` 平凡可析构触发 Chromium `static_assert`；已改为函数内 `static CachedHardwareProfile cache`。
4. **Nit（JSON 词法边界）**：加固 `hardware_profile_policy.cc` 的布尔值边界校验（拒绝 `true_junk` 等畸形 token）与未闭合字符串校验，并补齐 C++20 单测。

---

## 5. 第二批增量集成（#1–#5：`patches/0017`–`0020`，2026-12-18）

在完成 P0 + P1 + P2 并部署回本机后，进一步从 Clearcote / Fortress / BotBrowser 中精选吸收了 5 项高价值能力（经评估跳过 #6 全量 De-Google 砍组件，以免影响 Gador 桌面日常共享登录体验）：

| 补丁 | 对应特性 | 核心实现 |
| :--- | :--- | :--- |
| `patches/0017-strip-debugger-input-marker.patch` | **#1 剥离合成手势 `kFromDebugger` 标记** | 在 `content/common/input/synthetic_{mouse,touch,pen}_driver.cc` 与 `synthetic_smooth_move_gesture.cc` 移除 `kFromDebugger` 置位；刻意保留 `content/browser/devtools/protocol/input_handler.cc:849` 的内部 ack 校验，确保 CDP `Input.*` 回调不挂死。 |
| `patches/0018-otr-storage-quota-and-offscreen-geometry.patch` | **#2 OTR Storage Quota 正常化 + #3 离屏窗口几何自洽** | 1) `storage_manager.cc`：检测 Chromium 158 OTR 特征配额（`<= 16 GiB`，实测默认 OTR 恰好返回 `10 GiB`）并温和对齐至 `32 GiB` 下限（支持 `GADOR_STORAGE_QUOTA_MB`，保证 `quota >= usage`）；2) `screen.cc` & `local_dom_window.cc`：仅当检测到离屏占位屏幕（`800x600` 无任务栏或小于视口）或无 OS 边框（`outer <= inner`）时，自动补齐 `1920x1080`（含 40px 任务栏）、`outerWidth = innerWidth + 16`、`outerHeight = innerHeight + 88` 与非零 `screenX/Y`，对真实有头桌面窗口零影响。 |
| `patches/0019-headless-media-devices-fallback.patch` | **#4 无外设环境合规媒体设备占位** | 在 `content/browser/renderer_host/media/media_devices_manager.cc` 的 `DevicesEnumerated()` 中，仅当 `!use_fake_devices_ && snapshot.empty()` 时在匿名化管线之前注入标准桌面默认占位设备；后续仍完整经过 Chromium 原生 per-origin HMAC 盐哈希与「未授权 `getUserMedia` 前强制 `label == ""`」权限门禁；有真实外设的主机 100% 透传。 |
| `patches/0020-socks5-udp-associate-relay.patch` | **#5 网络栈原生 SOCKS5 UDP ASSOCIATE** | 实现 RFC 1928 §7 `net::SOCKS5UDPSocket` 装饰器 + `SOCKS5ClientSocket` UDP ASSOCIATE (`CMD=0x03`) 与 `BND.ADDR/BND.PORT` 解析，挂载到 `services/network/p2p/socket_udp.cc` 的 `DefaultSocketFactory`（由 `--socks5-udp` + `--proxy-server=socks5://ip:port` 显式启用，未启用零开销直通），并通过 `content/browser/service_host/utility_process_host.cc` 转发参数至 Network Service。 |

### 第二批放回本机后的实机全量验证
- `bash scripts/apply-patches.sh sources/chromium-158.0.8127.36`：**PASS**（20/20 补丁 `0001`–`0020` 全部幂等匹配）；
- `ninja -C sources/chromium-158.0.8127.36/out/AgentDev chrome`：**PASS**（exit 0，零报错）；
- `npm run install:local`：已增量打包 `dist/gador` 并同步安装到 `~/.local/share/gador`；
- `GADOR_COHERENCE_CHROME_BIN=~/.local/share/gador/lib/gador-engine/gador-bin node --test tests/regression/environment-coherence.test.mjs`：**PASS**（`2/2 pass, 0 fail, 0 skipped`, 10.37s），含 Case A–E 全部实机断言：
  - Case A 校验了 #2（`private` OTR 空间 `quota >= 32 GiB`）、#3（`1920x1080`、`availHeight < height`、`outer > inner`、`screenX/Y > 0`）、#4（非空媒体设备且未授权前 `label === ""`）；
  - Case E 在本地 Mock SOCKS5 代理 + UDP 中继上由真实 `RTCPeerConnection` 触发 ICE STUN，实机验证 Network Service 发出真实 **RFC 1928 `CMD=0x03` 握手**与 **RFC 1928 封装 UDP 数据报**；
- `npm run test:gate`：**PASS**（`exit 0`，C++20 全部通过 + Node 回归 `175 tests: 174 pass, 0 fail, 1 skipped`，含最新 `dist/gador` 的 `vaapi-component-linkage` 门禁）。

---

## 6. 隔离红队攻击审计与 F1–F6 根治加固（2026-12-19）

在完全隔离的临时沙箱与本地 `127.0.0.1` 对抗靶场上对 `0015`–`0020`、`kernel/` 与 `privacy-shield` 进行了三大战区红队攻击测试，发现并根治了 6 个真实缺陷（全部已固化为 `tests/regression/environment-coherence.test.mjs` 回归断言）：

| 编号 | 级别 | 根治方案与涉及补丁 | 实机红队验收 |
| :--- | :--- | :--- | :--- |
| **F1** | Critical | `patches/0020`（`services/network/p2p/socket_udp.cc`）：支持 `socks5://` / `socks5h://` / `socks://`、`localhost`、多代理列表与 `user:pass@`；显式 `--socks5-udp` 而代理不可解析时强制 **Fail-Closed**，杜绝回退裸 `UDPServerSocket` 泄露真实 IP。 | `socks5://localhost:<port>` 全部经代理转发（诱饵裸包 `0`）；不可解析代理名 `decoyDirectPackets: 0` 且进程存活。 |
| **F2** | Critical | `patches/0016` + `kernel/agent_hardware_profile.{h,cc}` + `kernel/agent_ipc_server.cc`：将 `navigator.globalPrivacyControl` 与 `Sec-GPC: 1` 下沉至 Chromium 158 原生 C++（通过 `InitializeRenderer` Mojo IPC 同步 `gpc_enabled`，覆盖 `Navigator` + `WorkerNavigator`）；删除 `privacy-shield` MAIN world JS 注入与 `__gador_privacy_cfg_update__` 事件通道并重签扩展。 | `Object.getOwnPropertyDescriptor(Navigator.prototype, 'globalPrivacyControl').get.toString()` 为原生 `[native code]`；Main / iframe / Worker 均为 `true` 且免疫页面自定义事件篡改。 |
| **F3** | Critical | `patches/0018`：将离屏默认屏尺寸下沉至 Ozone 源头 `ui/ozone/platform/headless/headless_screen.cc`（`1920x1080` + 底部 `40px` work area，仍尊重显式 `--screen-info` / `--ozone-override-screen-size`），移除 `screen.cc` 表层 JS hack；精简 `local_dom_window.cc` 为单一 `IsFramelessOffscreenWindow` 并避开全屏态。 | `window.screen` 与 CSS `matchMedia('(min-device-width/height)')` 均为 `1920x1080`（`mmDeviceMatchesScreen: true`）。 |
| **F4** | Required | `patches/0018`（`storage_manager.cc`）：严格限制 `GADOR_STORAGE_QUOTA_MB` 范围为 `0`（显式禁用）或 `1..1048576`（1 TiB），越界安全回退默认 `32 GiB`，防止 64 位有符号乘法溢出绕过下限。 | `GADOR_STORAGE_QUOTA_MB=99999999999999` 返回 `34359738368`（32 GiB）。 |
| **F5** | Required | `patches/0020`（`net/socket/socks5_udp_socket.{h,cc}`）：增加 TCP 控制连接 `Read` 断连监测（断开即中止 UDP 发送，符合 RFC 1928 §7）；`RecvFrom` 校验 `relay_seen_ == relay_` 丢弃陌生源伪造包且不中断会话；补齐 `buf_len` / `IPAddress` / 64 条队列上限及 `Close()` / `!transport_` Fail-Closed 收敛。 | TCP 控制连接 RST 后 `packetsAfterRst: 0`，陌生 UDP 源伪造注入被丢弃且进程不崩溃。 |
| **F6** | Required | `patches/0016`（`hardware_profile_hook.cc`）为全局回调注册/调用补加 `base::Lock`（拷贝后锁外调用）消除跨线程数据竞争；`kernel/core/hardware_profile_policy.cc` 修复 `SkipJsonString` 截断末尾 `\` 越界并补 C++20 单测。 | `npm run test:cpp`（`-Wall -Wextra -Werror`）44/44 全绿；隔离红队审计 **20 PASS / 0 VULN**；`npm run test:gate` 0 失败。 |
