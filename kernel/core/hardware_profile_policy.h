#ifndef CHROME_BROWSER_AGENT_KERNEL_CORE_HARDWARE_PROFILE_POLICY_H_
#define CHROME_BROWSER_AGENT_KERNEL_CORE_HARDWARE_PROFILE_POLICY_H_

#include <cstdint>
#include <optional>
#include <string>

namespace agent_kernel::core {

// 内核级硬件表面一致性覆盖参数。
// 任一字段为 0 表示不覆盖，沿用宿主真实硬件信息。
struct HardwareProfileOverride {
  uint32_t hardware_concurrency = 0;
  int64_t device_memory_mb = 0;

  bool IsActive() const {
    return hardware_concurrency > 0 || device_memory_mb > 0;
  }

  bool operator==(const HardwareProfileOverride& other) const = default;
};

// 解析环境变量 GADOR_HARDWARE_PROFILE_OVERRIDE。
// 支持格式：
//   - "off" / "0:0"：显式禁用覆盖（返回 {0, 0}）
//   - "<cores>:<mem_mb>"：cores ∈ [1, 128]，mem_mb ∈ [2048, 32768]
// 空值或非法格式返回 std::nullopt（回退配置文件策略）。
std::optional<HardwareProfileOverride> ParseHardwareProfileOverrideEnv(
    const std::string& raw);

// 从 ~/.config/gador/modules.json 文本中判定 privacy-shield 模块是否已安装且启用。
// 若 JSON 畸形、缺少字段或模块未启用，均 fail-closed 返回 false。
bool IsPrivacyShieldModuleEnabledInJson(const std::string& modules_json);

// 根据 privacy-shield.json 与模块启用状态推导统一的硬件归一化配置：
// - 模块未启用 / level=="off" / hardwareNormalization==false -> {0, 0}
// - level=="strict" -> {4, 4096}
// - 其他启用状态（standard）-> {8, 8192}
HardwareProfileOverride ResolveHardwareProfileFromPrivacyConfig(
    const std::string& privacy_json,
    bool module_enabled);

// 根据 privacy-shield.json 与模块启用状态推导是否原生开启 Global Privacy Control
// (navigator.globalPrivacyControl 与 Sec-GPC: 1)。
// 仅在 module_enabled == true 且 level != "off" 且 gpcHeader != false 时返回 true。
bool ResolveGpcEnabledFromPrivacyConfig(const std::string& privacy_json,
                                        bool module_enabled);

}  // namespace agent_kernel::core

#endif  // CHROME_BROWSER_AGENT_KERNEL_CORE_HARDWARE_PROFILE_POLICY_H_
