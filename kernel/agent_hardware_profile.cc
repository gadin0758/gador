#include "chrome/browser/agent_kernel/agent_hardware_profile.h"

#include <cstdlib>
#include <fstream>
#include <mutex>
#include <sstream>
#include <string>

#include "base/time/time.h"

namespace agent_kernel {
namespace {

constexpr size_t kMaxConfigBytes = 64 * 1024;
constexpr base::TimeDelta kCacheTtl = base::Seconds(2);

std::string ReadSmallFileBestEffort(const std::string& file_path) {
  std::ifstream in(file_path, std::ios::in | std::ios::binary);
  if (!in.is_open()) {
    return {};
  }
  std::ostringstream ss;
  char buf[4096];
  size_t total = 0;
  while (in && total < kMaxConfigBytes) {
    in.read(buf, sizeof(buf));
    std::streamsize n = in.gcount();
    if (n <= 0) {
      break;
    }
    size_t take = static_cast<size_t>(n);
    if (total + take > kMaxConfigBytes) {
      take = kMaxConfigBytes - total;
    }
    ss.write(buf, static_cast<std::streamsize>(take));
    total += take;
  }
  return ss.str();
}

std::string ResolveConfigDir() {
  if (const char* xdg = std::getenv("XDG_CONFIG_HOME"); xdg && *xdg) {
    return std::string(xdg) + "/gador";
  }
  if (const char* home = std::getenv("HOME"); home && *home) {
    return std::string(home) + "/.config/gador";
  }
  return {};
}

std::string ResolveModulesFilePath() {
  if (const char* env = std::getenv("GADOR_MODULES_FILE"); env && *env) {
    return std::string(env);
  }
  std::string dir = ResolveConfigDir();
  return dir.empty() ? std::string() : (dir + "/modules.json");
}

std::string ResolvePrivacyShieldFilePath() {
  if (const char* env = std::getenv("GADOR_PRIVACY_SHIELD_FILE");
      env && *env) {
    return std::string(env);
  }
  std::string dir = ResolveConfigDir();
  return dir.empty() ? std::string() : (dir + "/privacy-shield.json");
}

struct CachedPrivacyProfile {
  std::mutex mu;
  base::TimeTicks last_refresh;
  core::HardwareProfileOverride hardware_value;
  bool gpc_enabled = false;
};

struct ResolvedPrivacySnapshot {
  core::HardwareProfileOverride hardware;
  bool gpc_enabled = false;
};

ResolvedPrivacySnapshot GetCachedPrivacySnapshot() {
  static CachedPrivacyProfile cache;
  std::lock_guard<std::mutex> lock(cache.mu);
  const base::TimeTicks now = base::TimeTicks::Now();
  if (!cache.last_refresh.is_null() && (now - cache.last_refresh) < kCacheTtl) {
    return {cache.hardware_value, cache.gpc_enabled};
  }

  const std::string modules_path = ResolveModulesFilePath();
  const std::string modules_json =
      modules_path.empty() ? std::string() : ReadSmallFileBestEffort(modules_path);
  const bool ps_enabled =
      core::IsPrivacyShieldModuleEnabledInJson(modules_json);

  core::HardwareProfileOverride resolved_hw;
  bool resolved_gpc = false;
  if (ps_enabled) {
    const std::string ps_path = ResolvePrivacyShieldFilePath();
    const std::string ps_json =
        ps_path.empty() ? std::string() : ReadSmallFileBestEffort(ps_path);
    resolved_hw =
        core::ResolveHardwareProfileFromPrivacyConfig(ps_json, /*module_enabled=*/true);
    resolved_gpc =
        core::ResolveGpcEnabledFromPrivacyConfig(ps_json, /*module_enabled=*/true);
  }

  cache.hardware_value = resolved_hw;
  cache.gpc_enabled = resolved_gpc;
  cache.last_refresh = now;
  return {resolved_hw, resolved_gpc};
}

}  // namespace

core::HardwareProfileOverride GetHardwareProfileOverrideForContext(
    content::BrowserContext* /*browser_context*/) {
  // 环境变量覆盖拥有最高优先级且零磁盘 I/O（便于离线测试与按需调试，不经命令行暴露）。
  if (const char* env = std::getenv("GADOR_HARDWARE_PROFILE_OVERRIDE");
      env && *env) {
    if (auto parsed = core::ParseHardwareProfileOverrideEnv(env);
        parsed.has_value()) {
      return *parsed;
    }
  }
  return GetCachedPrivacySnapshot().hardware;
}

void ResolveAgentHardwareProfileForContent(
    content::BrowserContext* browser_context,
    uint32_t* hardware_concurrency,
    int64_t* device_memory_mb) {
  const auto profile = GetHardwareProfileOverrideForContext(browser_context);
  if (hardware_concurrency) {
    *hardware_concurrency = profile.hardware_concurrency;
  }
  if (device_memory_mb) {
    *device_memory_mb = profile.device_memory_mb;
  }
}

bool ResolveAgentGpcEnabledForContent() {
  return GetCachedPrivacySnapshot().gpc_enabled;
}

}  // namespace agent_kernel
