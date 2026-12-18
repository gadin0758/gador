#ifndef CHROME_BROWSER_AGENT_KERNEL_AGENT_HARDWARE_PROFILE_H_
#define CHROME_BROWSER_AGENT_KERNEL_AGENT_HARDWARE_PROFILE_H_

#include "chrome/browser/agent_kernel/core/hardware_profile_policy.h"

namespace content {
class BrowserContext;
}  // namespace content

namespace agent_kernel {

// 按 BrowserContext 解析内核级硬件一致性覆盖配置（带短 TTL 内存缓存，不阻塞热路径）。
// 返回 {0, 0} 表示保持宿主真实硬件参数。
core::HardwareProfileOverride GetHardwareProfileOverrideForContext(
    content::BrowserContext* browser_context);

// 供 content::SetAgentHardwareProfileCallback 绑定的适配器。
void ResolveAgentHardwareProfileForContent(
    content::BrowserContext* browser_context,
    uint32_t* hardware_concurrency,
    int64_t* device_memory_mb);

// 供 content/ 与 chrome/ 原生 Global Privacy Control 钩子调用：
// 返回是否应原生开启 navigator.globalPrivacyControl 与 Sec-GPC: 1。
bool ResolveAgentGpcEnabledForContent();

}  // namespace agent_kernel

#endif  // CHROME_BROWSER_AGENT_KERNEL_AGENT_HARDWARE_PROFILE_H_
