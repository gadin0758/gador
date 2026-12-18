#include "hardware_profile_policy.h"

#include <cctype>
#include <cstdlib>
#include <string_view>

namespace agent_kernel::core {
namespace {

constexpr uint32_t kMinHardwareConcurrency = 1;
constexpr uint32_t kMaxHardwareConcurrency = 128;
constexpr int64_t kMinDeviceMemoryMB = 2048;
constexpr int64_t kMaxDeviceMemoryMB = 32768;

std::string TrimAscii(std::string_view input) {
  size_t begin = 0;
  while (begin < input.size() &&
         std::isspace(static_cast<unsigned char>(input[begin]))) {
    ++begin;
  }
  size_t end = input.size();
  while (end > begin &&
         std::isspace(static_cast<unsigned char>(input[end - 1]))) {
    --end;
  }
  return std::string(input.substr(begin, end - begin));
}

bool ParseUnsignedStrict(std::string_view text, uint64_t* out) {
  if (text.empty()) {
    return false;
  }
  uint64_t value = 0;
  for (char c : text) {
    if (c < '0' || c > '9') {
      return false;
    }
    uint64_t digit = static_cast<uint64_t>(c - '0');
    if (value > (UINT64_MAX - digit) / 10) {
      return false;
    }
    value = value * 10 + digit;
  }
  *out = value;
  return true;
}

// 跳过 JSON 字符串字面量（pos 指向开引号 '"'），返回闭引号之后的下标。
size_t SkipJsonString(std::string_view json, size_t pos) {
  if (pos >= json.size() || json[pos] != '"') {
    return pos;
  }
  ++pos;
  while (pos < json.size()) {
    if (json[pos] == '\\') {
      if (pos + 2 >= json.size()) {
        return json.size();
      }
      pos += 2;
      continue;
    }
    if (json[pos] == '"') {
      return pos + 1;
    }
    ++pos;
  }
  return json.size();
}

size_t SkipWhitespace(std::string_view s, size_t pos) {
  while (pos < s.size() &&
         std::isspace(static_cast<unsigned char>(s[pos]))) {
    ++pos;
  }
  return pos;
}

// 在一个 JSON 对象片段（object_text 从 '{' 到匹配的 '}'）的顶层查找 key 的值起始位置。
std::optional<size_t> FindTopLevelJsonKeyValuePos(std::string_view obj,
                                                  std::string_view key) {
  size_t pos = SkipWhitespace(obj, 0);
  if (pos >= obj.size() || obj[pos] != '{') {
    return std::nullopt;
  }
  ++pos;
  int brace_depth = 1;
  int bracket_depth = 0;

  while (pos < obj.size() && brace_depth > 0) {
    pos = SkipWhitespace(obj, pos);
    if (pos >= obj.size()) {
      break;
    }
    char c = obj[pos];
    if (c == '"') {
      size_t end_str = SkipJsonString(obj, pos);
      std::string_view token =
          (end_str > pos + 1) ? obj.substr(pos + 1, end_str - pos - 2)
                              : std::string_view();
      size_t after = SkipWhitespace(obj, end_str);
      if (brace_depth == 1 && bracket_depth == 0 && after < obj.size() &&
          obj[after] == ':') {
        size_t val_pos = SkipWhitespace(obj, after + 1);
        if (token == key) {
          return val_pos;
        }
        pos = val_pos;
        continue;
      }
      pos = end_str;
      continue;
    }
    if (c == '{') {
      ++brace_depth;
    } else if (c == '}') {
      --brace_depth;
    } else if (c == '[') {
      ++bracket_depth;
    } else if (c == ']') {
      --bracket_depth;
    }
    ++pos;
  }
  return std::nullopt;
}

std::optional<std::string_view> ExtractObjectAt(std::string_view json,
                                                size_t start_pos) {
  size_t pos = SkipWhitespace(json, start_pos);
  if (pos >= json.size() || json[pos] != '{') {
    return std::nullopt;
  }
  size_t begin = pos;
  int depth = 0;
  while (pos < json.size()) {
    char c = json[pos];
    if (c == '"') {
      pos = SkipJsonString(json, pos);
      continue;
    }
    if (c == '{') {
      ++depth;
    } else if (c == '}') {
      --depth;
      if (depth == 0) {
        return json.substr(begin, pos - begin + 1);
      }
    }
    ++pos;
  }
  return std::nullopt;
}

bool HasJsonValueBoundary(std::string_view tail, size_t token_len) {
  if (tail.size() == token_len) {
    return true;
  }
  const char next = tail[token_len];
  return next == ',' || next == '}' || next == ']' ||
         std::isspace(static_cast<unsigned char>(next));
}

std::optional<bool> ExtractTopLevelBool(std::string_view obj,
                                        std::string_view key) {
  auto pos = FindTopLevelJsonKeyValuePos(obj, key);
  if (!pos) {
    return std::nullopt;
  }
  std::string_view tail = obj.substr(*pos);
  if (tail.starts_with("true") && HasJsonValueBoundary(tail, 4)) {
    return true;
  }
  if (tail.starts_with("false") && HasJsonValueBoundary(tail, 5)) {
    return false;
  }
  return std::nullopt;
}

std::optional<std::string> ExtractTopLevelString(std::string_view obj,
                                                 std::string_view key) {
  auto pos = FindTopLevelJsonKeyValuePos(obj, key);
  if (!pos || *pos >= obj.size() || obj[*pos] != '"') {
    return std::nullopt;
  }
  size_t end_str = SkipJsonString(obj, *pos);
  if (end_str < *pos + 2 || end_str > obj.size() || obj[end_str - 1] != '"') {
    return std::nullopt;
  }
  return std::string(obj.substr(*pos + 1, end_str - *pos - 2));
}

}  // namespace

std::optional<HardwareProfileOverride> ParseHardwareProfileOverrideEnv(
    const std::string& raw) {
  std::string trimmed = TrimAscii(raw);
  if (trimmed.empty()) {
    return std::nullopt;
  }
  if (trimmed == "off" || trimmed == "OFF" || trimmed == "none" ||
      trimmed == "0:0") {
    return HardwareProfileOverride{0, 0};
  }
  size_t colon = trimmed.find(':');
  if (colon == std::string::npos || trimmed.find(':', colon + 1) != std::string::npos) {
    return std::nullopt;
  }
  uint64_t cores = 0;
  uint64_t mem_mb = 0;
  if (!ParseUnsignedStrict(std::string_view(trimmed).substr(0, colon), &cores) ||
      !ParseUnsignedStrict(std::string_view(trimmed).substr(colon + 1), &mem_mb)) {
    return std::nullopt;
  }
  if (cores < kMinHardwareConcurrency || cores > kMaxHardwareConcurrency) {
    return std::nullopt;
  }
  if (mem_mb < static_cast<uint64_t>(kMinDeviceMemoryMB) ||
      mem_mb > static_cast<uint64_t>(kMaxDeviceMemoryMB)) {
    return std::nullopt;
  }
  return HardwareProfileOverride{static_cast<uint32_t>(cores),
                                 static_cast<int64_t>(mem_mb)};
}

bool IsPrivacyShieldModuleEnabledInJson(const std::string& modules_json) {
  auto root_obj = ExtractObjectAt(modules_json, 0);
  if (!root_obj) {
    return false;
  }
  // 兼容顶层直接存放 "privacy-shield" 或包裹在 "modules": { "privacy-shield": ... }
  std::optional<std::string_view> ps_obj;
  if (auto modules_pos = FindTopLevelJsonKeyValuePos(*root_obj, "modules")) {
    if (auto modules_obj = ExtractObjectAt(*root_obj, *modules_pos)) {
      if (auto ps_pos =
              FindTopLevelJsonKeyValuePos(*modules_obj, "privacy-shield")) {
        ps_obj = ExtractObjectAt(*modules_obj, *ps_pos);
      }
    }
  }
  if (!ps_obj) {
    if (auto ps_pos =
            FindTopLevelJsonKeyValuePos(*root_obj, "privacy-shield")) {
      ps_obj = ExtractObjectAt(*root_obj, *ps_pos);
    }
  }
  if (!ps_obj) {
    return false;
  }

  auto installed = ExtractTopLevelBool(*ps_obj, "installed");
  auto enabled = ExtractTopLevelBool(*ps_obj, "enabled");
  // 若配置文件仅显式记录 enabled 字段，则默认视为已安装；若显式 installed:false 则拒绝。
  if (installed.has_value() && !*installed) {
    return false;
  }
  return enabled.value_or(false);
}

HardwareProfileOverride ResolveHardwareProfileFromPrivacyConfig(
    const std::string& privacy_json,
    bool module_enabled) {
  if (!module_enabled) {
    return HardwareProfileOverride{0, 0};
  }
  auto root_obj = ExtractObjectAt(privacy_json, 0);
  if (!root_obj) {
    // privacy-shield 模块已启用但尚未落盘配置文件时，对齐 standard 预设。
    return HardwareProfileOverride{8, 8192};
  }

  auto level = ExtractTopLevelString(*root_obj, "level");
  auto hw_norm = ExtractTopLevelBool(*root_obj, "hardwareNormalization");
  if (level.has_value() && *level == "off") {
    return HardwareProfileOverride{0, 0};
  }
  if (hw_norm.has_value() && !*hw_norm) {
    return HardwareProfileOverride{0, 0};
  }
  if (level.has_value() && *level == "strict") {
    return HardwareProfileOverride{4, 4096};
  }
  return HardwareProfileOverride{8, 8192};
}

bool ResolveGpcEnabledFromPrivacyConfig(const std::string& privacy_json,
                                        bool module_enabled) {
  if (!module_enabled) {
    return false;
  }
  auto root_obj = ExtractObjectAt(privacy_json, 0);
  if (!root_obj) {
    // privacy-shield 模块已启用但尚未落盘配置文件时，对齐 standard 预设（默认启用 GPC）。
    return true;
  }
  auto level = ExtractTopLevelString(*root_obj, "level");
  if (level.has_value() && *level == "off") {
    return false;
  }
  auto gpc = ExtractTopLevelBool(*root_obj, "gpcHeader");
  return gpc.value_or(true);
}

}  // namespace agent_kernel::core
