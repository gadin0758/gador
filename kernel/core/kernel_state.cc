#include "kernel_state.h"

#include <algorithm>
#include <cctype>
#include <cerrno>
#include <chrono>
#include <cmath>
#include <csignal>
#include <cstdio>
#include <cstdlib>
#include <filesystem>
#include <fstream>
#include <map>
#include <sstream>
#include <utility>
#include <variant>

#include <unistd.h>

#include "security_guard.h"

namespace agent_kernel::core {

namespace {

// ---------------------------------------------------------------------------
// Minimal JSON DOM used only for the on-disk grants file (version 1 format,
// shared with kernel/agent_space_manager.cc's ai-page-grants.json). Unknown
// fields such as "persistentDomains" are preserved verbatim on save.
// ---------------------------------------------------------------------------

struct GrantsJson;
using GrantsObject = std::map<std::string, GrantsJson>;
using GrantsArray = std::vector<GrantsJson>;

struct GrantsJson {
  std::variant<std::nullptr_t, bool, double, std::string, GrantsArray,
               GrantsObject>
      data = nullptr;

  bool IsNull() const { return std::holds_alternative<std::nullptr_t>(data); }
  bool IsBool() const { return std::holds_alternative<bool>(data); }
  bool IsNumber() const { return std::holds_alternative<double>(data); }
  bool IsString() const { return std::holds_alternative<std::string>(data); }
  bool IsArray() const { return std::holds_alternative<GrantsArray>(data); }
  bool IsObject() const { return std::holds_alternative<GrantsObject>(data); }

  const std::string& AsString() const {
    static const std::string kEmpty;
    return IsString() ? std::get<std::string>(data) : kEmpty;
  }
  const GrantsArray* AsArray() const {
    return IsArray() ? &std::get<GrantsArray>(data) : nullptr;
  }
  const GrantsObject* AsObject() const {
    return IsObject() ? &std::get<GrantsObject>(data) : nullptr;
  }
  const GrantsJson* Get(const std::string& key) const {
    const GrantsObject* obj = AsObject();
    if (!obj) {
      return nullptr;
    }
    auto it = obj->find(key);
    return it == obj->end() ? nullptr : &it->second;
  }
};

class GrantsJsonParser {
 public:
  explicit GrantsJsonParser(std::string_view src) : src_(src) {}

  bool Parse(GrantsJson* out) {
    SkipWs();
    if (!ParseValue(out)) {
      return false;
    }
    SkipWs();
    return pos_ == src_.size();
  }

 private:
  static constexpr int kMaxDepth = 32;

  void SkipWs() {
    while (pos_ < src_.size() &&
           std::isspace(static_cast<unsigned char>(src_[pos_]))) {
      ++pos_;
    }
  }

  bool ParseValue(GrantsJson* out) {
    SkipWs();
    if (pos_ >= src_.size() || depth_ >= kMaxDepth) {
      return false;
    }
    const char c = src_[pos_];
    if (c == '{') {
      return ParseObject(out);
    }
    if (c == '[') {
      return ParseArray(out);
    }
    if (c == '"') {
      std::string s;
      if (!ParseString(&s)) {
        return false;
      }
      out->data = std::move(s);
      return true;
    }
    if (c == 't' && src_.substr(pos_, 4) == "true") {
      pos_ += 4;
      out->data = true;
      return true;
    }
    if (c == 'f' && src_.substr(pos_, 5) == "false") {
      pos_ += 5;
      out->data = false;
      return true;
    }
    if (c == 'n' && src_.substr(pos_, 4) == "null") {
      pos_ += 4;
      out->data = nullptr;
      return true;
    }
    if (c == '-' || std::isdigit(static_cast<unsigned char>(c))) {
      return ParseNumber(out);
    }
    return false;
  }

  bool ParseObject(GrantsJson* out) {
    ++depth_;
    ++pos_;  // '{'
    GrantsObject obj;
    SkipWs();
    if (pos_ < src_.size() && src_[pos_] == '}') {
      ++pos_;
      --depth_;
      out->data = std::move(obj);
      return true;
    }
    while (pos_ < src_.size()) {
      SkipWs();
      std::string key;
      if (!ParseString(&key)) {
        --depth_;
        return false;
      }
      SkipWs();
      if (pos_ >= src_.size() || src_[pos_] != ':') {
        --depth_;
        return false;
      }
      ++pos_;
      GrantsJson value;
      if (!ParseValue(&value)) {
        --depth_;
        return false;
      }
      obj.insert_or_assign(std::move(key), std::move(value));
      SkipWs();
      if (pos_ >= src_.size()) {
        --depth_;
        return false;
      }
      if (src_[pos_] == '}') {
        ++pos_;
        --depth_;
        out->data = std::move(obj);
        return true;
      }
      if (src_[pos_] != ',') {
        --depth_;
        return false;
      }
      ++pos_;
    }
    --depth_;
    return false;
  }

  bool ParseArray(GrantsJson* out) {
    ++depth_;
    ++pos_;  // '['
    GrantsArray arr;
    SkipWs();
    if (pos_ < src_.size() && src_[pos_] == ']') {
      ++pos_;
      --depth_;
      out->data = std::move(arr);
      return true;
    }
    while (pos_ < src_.size()) {
      GrantsJson value;
      if (!ParseValue(&value)) {
        --depth_;
        return false;
      }
      arr.push_back(std::move(value));
      SkipWs();
      if (pos_ >= src_.size()) {
        --depth_;
        return false;
      }
      if (src_[pos_] == ']') {
        ++pos_;
        --depth_;
        out->data = std::move(arr);
        return true;
      }
      if (src_[pos_] != ',') {
        --depth_;
        return false;
      }
      ++pos_;
    }
    --depth_;
    return false;
  }

  bool ParseString(std::string* out) {
    if (pos_ >= src_.size() || src_[pos_] != '"') {
      return false;
    }
    ++pos_;
    std::string s;
    while (pos_ < src_.size()) {
      const char c = src_[pos_++];
      if (c == '"') {
        *out = std::move(s);
        return true;
      }
      if (c == '\\') {
        if (pos_ >= src_.size()) {
          return false;
        }
        const char esc = src_[pos_++];
        switch (esc) {
          case '"': s.push_back('"'); break;
          case '\\': s.push_back('\\'); break;
          case '/': s.push_back('/'); break;
          case 'b': s.push_back('\b'); break;
          case 'f': s.push_back('\f'); break;
          case 'n': s.push_back('\n'); break;
          case 'r': s.push_back('\r'); break;
          case 't': s.push_back('\t'); break;
          case 'u': {
            if (pos_ + 4 > src_.size()) {
              return false;
            }
            unsigned int cp = 0;
            for (int i = 0; i < 4; ++i) {
              const char h = src_[pos_++];
              cp <<= 4;
              if (h >= '0' && h <= '9') {
                cp |= static_cast<unsigned int>(h - '0');
              } else if (h >= 'a' && h <= 'f') {
                cp |= static_cast<unsigned int>(h - 'a' + 10);
              } else if (h >= 'A' && h <= 'F') {
                cp |= static_cast<unsigned int>(h - 'A' + 10);
              } else {
                return false;
              }
            }
            if (cp < 0x80) {
              s.push_back(static_cast<char>(cp));
            } else if (cp < 0x800) {
              s.push_back(static_cast<char>(0xC0 | (cp >> 6)));
              s.push_back(static_cast<char>(0x80 | (cp & 0x3F)));
            } else {
              s.push_back(static_cast<char>(0xE0 | (cp >> 12)));
              s.push_back(static_cast<char>(0x80 | ((cp >> 6) & 0x3F)));
              s.push_back(static_cast<char>(0x80 | (cp & 0x3F)));
            }
            break;
          }
          default:
            return false;
        }
      } else {
        s.push_back(c);
      }
    }
    return false;
  }

  bool ParseNumber(GrantsJson* out) {
    const size_t start = pos_;
    if (src_[pos_] == '-') {
      ++pos_;
    }
    while (pos_ < src_.size() &&
           std::isdigit(static_cast<unsigned char>(src_[pos_]))) {
      ++pos_;
    }
    if (pos_ < src_.size() && src_[pos_] == '.') {
      ++pos_;
      while (pos_ < src_.size() &&
             std::isdigit(static_cast<unsigned char>(src_[pos_]))) {
        ++pos_;
      }
    }
    if (pos_ < src_.size() && (src_[pos_] == 'e' || src_[pos_] == 'E')) {
      ++pos_;
      if (pos_ < src_.size() && (src_[pos_] == '+' || src_[pos_] == '-')) {
        ++pos_;
      }
      while (pos_ < src_.size() &&
             std::isdigit(static_cast<unsigned char>(src_[pos_]))) {
        ++pos_;
      }
    }
    const std::string token(src_.substr(start, pos_ - start));
    char* end_ptr = nullptr;
    errno = 0;
    const double value = std::strtod(token.c_str(), &end_ptr);
    if (errno == ERANGE || end_ptr != token.c_str() + token.size()) {
      return false;
    }
    out->data = value;
    return true;
  }

  std::string_view src_;
  size_t pos_ = 0;
  int depth_ = 0;
};

std::string EscapeGrantsJsonString(std::string_view s) {
  std::string out;
  out.reserve(s.size() + 2);
  out.push_back('"');
  for (unsigned char c : s) {
    switch (c) {
      case '"': out += "\\\""; break;
      case '\\': out += "\\\\"; break;
      case '\b': out += "\\b"; break;
      case '\f': out += "\\f"; break;
      case '\n': out += "\\n"; break;
      case '\r': out += "\\r"; break;
      case '\t': out += "\\t"; break;
      default:
        if (c < 0x20) {
          char buf[8];
          std::snprintf(buf, sizeof(buf), "\\u%04x", c);
          out += buf;
        } else {
          out.push_back(static_cast<char>(c));
        }
    }
  }
  out.push_back('"');
  return out;
}

void WriteGrantsJson(std::ostringstream& oss,
                     const GrantsJson& value,
                     int indent) {
  const std::string pad(static_cast<size_t>(indent) * 2, ' ');
  const std::string inner_pad(static_cast<size_t>(indent + 1) * 2, ' ');
  if (value.IsNull()) {
    oss << "null";
    return;
  }
  if (value.IsBool()) {
    oss << (std::get<bool>(value.data) ? "true" : "false");
    return;
  }
  if (value.IsNumber()) {
    const double d = std::get<double>(value.data);
    if (std::isfinite(d) && d == std::floor(d) && std::fabs(d) < 1e15) {
      oss << static_cast<long long>(d);
    } else {
      oss << d;
    }
    return;
  }
  if (value.IsString()) {
    oss << EscapeGrantsJsonString(std::get<std::string>(value.data));
    return;
  }
  if (const GrantsArray* arr = value.AsArray()) {
    if (arr->empty()) {
      oss << "[]";
      return;
    }
    oss << "[\n";
    for (size_t i = 0; i < arr->size(); ++i) {
      oss << inner_pad;
      WriteGrantsJson(oss, (*arr)[i], indent + 1);
      if (i + 1 < arr->size()) {
        oss << ",";
      }
      oss << "\n";
    }
    oss << pad << "]";
    return;
  }
  if (const GrantsObject* obj = value.AsObject()) {
    if (obj->empty()) {
      oss << "{}";
      return;
    }
    oss << "{\n";
    size_t i = 0;
    for (const auto& [key, val] : *obj) {
      oss << inner_pad << EscapeGrantsJsonString(key) << ": ";
      WriteGrantsJson(oss, val, indent + 1);
      if (++i < obj->size()) {
        oss << ",";
      }
      oss << "\n";
    }
    oss << pad << "}";
    return;
  }
}

std::string SerializeGrantsJson(const GrantsJson& value) {
  std::ostringstream oss;
  WriteGrantsJson(oss, value, 0);
  oss << "\n";
  return oss.str();
}

bool ReadWholeFile(const std::string& path, std::string* out) {
  std::ifstream in(path, std::ios::binary);
  if (!in) {
    return false;
  }
  std::ostringstream oss;
  oss << in.rdbuf();
  *out = oss.str();
  return true;
}

// Temp file + rename so a crash mid-write never truncates the grants file.
bool WriteFileAtomically(const std::string& path, const std::string& content) {
  if (path.empty()) {
    return false;
  }
  std::error_code ec;
  const std::filesystem::path fs_path(path);
  if (fs_path.has_parent_path()) {
    std::filesystem::create_directories(fs_path.parent_path(), ec);
  }
  const std::string tmp_path =
      path + ".tmp." + std::to_string(static_cast<long long>(::getpid()));
  {
    std::ofstream out(tmp_path, std::ios::binary | std::ios::trunc);
    if (!out) {
      return false;
    }
    out << content;
    out.flush();
    if (!out) {
      std::remove(tmp_path.c_str());
      return false;
    }
  }
  if (std::rename(tmp_path.c_str(), path.c_str()) != 0) {
    std::remove(tmp_path.c_str());
    return false;
  }
  return true;
}

int64_t NowMsForIdentityIdle() {
  return std::chrono::duration_cast<std::chrono::milliseconds>(
             std::chrono::system_clock::now().time_since_epoch())
      .count();
}

bool CookieNameEquals(std::string_view a, std::string_view b) {
  if (a.size() != b.size()) {
    return false;
  }
  for (size_t i = 0; i < a.size(); ++i) {
    if (std::tolower(static_cast<unsigned char>(a[i])) !=
        std::tolower(static_cast<unsigned char>(b[i]))) {
      return false;
    }
  }
  return true;
}

bool SameCookieIdentity(const CookieMeta& a, const CookieMeta& b) {
  // A host-only cookie and a domain cookie sharing name + domain are two
  // distinct cookies in Chromium, so the host-only flag is part of identity.
  return CookieNameEquals(a.name, b.name) &&
         NormalizeDomain(a.domain) == NormalizeDomain(b.domain) &&
         a.is_host_only == b.is_host_only;
}

}  // namespace

const char* AuthModeToString(AuthMode mode) {
  switch (mode) {
    case AuthMode::kShared:
      return "shared";
    case AuthMode::kPrivate:
      return "private";
    case AuthMode::kScoped:
      return "scoped";
    case AuthMode::kIdentity:
      return "identity";
  }
  return "shared";
}

const char* ControlStateToString(ControlState state) {
  switch (state) {
    case ControlState::kAgentRunning:
      return "AGENT_RUNNING";
    case ControlState::kUserObserving:
      return "USER_OBSERVING";
    case ControlState::kUserActive:
      return "USER_ACTIVE";
  }
  return "AGENT_RUNNING";
}

const char* RouteModeToString(RouteMode mode) {
  switch (mode) {
    case RouteMode::kStrictTunnel:
      return "strict_tunnel";
    case RouteMode::kDirectOnly:
      return "direct_only";
    case RouteMode::kCustom:
      return "custom";
  }
  return "direct_only";
}

ViewMountCapability ResolveViewMountCapability(std::string_view ozone_platform) {
  if (ozone_platform.empty() || ozone_platform == "headless") {
    return {false,
            "View mounting is unavailable on this Ozone platform (headless)"};
  }
  return {true, ""};
}

ControlState ResolveControlStateAfterUnmount(ControlState current,
                                             bool other_page_still_mounted,
                                             UnmountReason reason) {
  // 同空间仍有其他页面处于已挂载状态时，保持当前控制态不变。
  if (other_page_still_mounted) {
    return current;
  }
  if (reason == UnmountReason::kUserClosedWindow) {
    return ControlState::kAgentRunning;
  }
  if (current == ControlState::kUserObserving) {
    return ControlState::kAgentRunning;
  }
  return current;
}

KernelState::KernelState() {
  TunnelPolicy default_route;
  default_route.scope = "browser";
  default_route.mode = RouteMode::kDirectOnly;
  default_route.os_proxy_disabled = true;
  default_route.webrtc_policy = "disable_non_proxied_udp";
  default_route.fail_closed = false;
  default_route.tunnel_healthy = true;
  routes_.emplace("browser", std::move(default_route));

  // Disk persistence stays opt-in: only an explicit env override enables it,
  // so the default (unit tests, embedded in-memory use) never touches
  // ~/.config/gador/ai-page-grants.json.
  if (const char* grants_file = std::getenv("GADOR_AI_GRANTS_FILE");
      grants_file && grants_file[0] != '\0') {
    grants_file_path_ = grants_file;
    LoadGlobalAllowedDomainsFromDisk();
  }
}

KernelState::~KernelState() = default;

std::string KernelState::CreateSpace(const std::string& name,
                                     AuthMode auth_mode,
                                     Viewport default_viewport) {
  CreateSpaceOptions opts;
  opts.name = name;
  opts.auth_mode = auth_mode;
  opts.default_viewport = default_viewport;
  SpaceInfo info;
  if (!CreateSpaceWithOptions(opts, &info).ok) {
    // The legacy overload has no status channel; callers that need validation
    // must use CreateSpaceWithOptions.
    return "";
  }
  return info.space_id;
}

OpStatus KernelState::CreateSpaceWithOptions(const CreateSpaceOptions& opts,
                                             SpaceInfo* out_space) {
  CreateSpaceOptions eff = opts;

  if (!eff.identity.empty()) {
    std::string error;
    if (!ValidateIdentityName(eff.identity, &error)) {
      return OpStatus::Error("ERR_INVALID_PARAMS", "Invalid identity: " + error);
    }
    if (eff.auth_mode == AuthMode::kPrivate ||
        eff.auth_mode == AuthMode::kScoped) {
      return OpStatus::Error(
          "ERR_INVALID_PARAMS",
          "identity cannot be combined with authMode=private or authMode=scoped");
    }
    eff.auth_mode = AuthMode::kIdentity;
  } else if (eff.auth_mode == AuthMode::kIdentity) {
    return OpStatus::Error("ERR_INVALID_PARAMS",
                           "authMode=identity requires a non-empty identity");
  }

  std::vector<std::string> inherit;
  for (const std::string& raw : eff.inherit_domains) {
    const std::string norm = NormalizeDomain(raw);
    if (norm.empty()) {
      return OpStatus::Error("ERR_INVALID_PARAMS",
                             "inheritDomains contains an invalid domain");
    }
    if (std::find(inherit.begin(), inherit.end(), norm) == inherit.end()) {
      inherit.push_back(norm);
    }
  }

  if (eff.auth_mode == AuthMode::kScoped) {
    if (eff.write_back) {
      return OpStatus::Error(
          "ERR_INVALID_PARAMS",
          "writeBack is disabled for scoped spaces to protect the main profile");
    }
    if (inherit.empty()) {
      return OpStatus::Error(
          "ERR_INVALID_PARAMS",
          "authMode=scoped requires at least one valid inheritDomains entry");
    }
  }

  const std::string space_id = "sp_" + std::to_string(next_space_seq_++);
  SpaceInfo info;
  info.space_id = space_id;
  info.name = eff.name.empty() ? space_id : eff.name;
  info.auth_mode = eff.auth_mode;
  info.control_state = ControlState::kAgentRunning;
  // shared / scoped / identity 均承载登录态，默认 enforce_exfil；仅 private 默认 audit。
  info.egress_policy = (eff.auth_mode == AuthMode::kPrivate)
                           ? EgressPolicy::kAudit
                           : EgressPolicy::kEnforceExfil;
  info.write_policy = WritePolicy::kFull;
  info.default_viewport =
      (eff.default_viewport.width > 0 && eff.default_viewport.height > 0)
          ? eff.default_viewport
          : Viewport{1280, 800};
  info.identity = eff.identity;
  info.inherit_domains = inherit;
  info.write_back = eff.write_back;
  spaces_.emplace(space_id, info);

  switch (eff.auth_mode) {
    case AuthMode::kIdentity: {
      // Lazily load the named identity profile; its cookie jar persists across
      // space close/reopen.
      IdentityLoadState& load = loaded_identities_[eff.identity];
      load.active_spaces += 1;
      load.idle_since_ms = 0;
      identity_cookies_.try_emplace(eff.identity);
      break;
    }
    case AuthMode::kScoped: {
      // One-way read-only projection of the main profile's cookies.
      std::vector<CookieMeta>& bucket = space_cookies_[space_id];
      for (const CookieMeta& cookie : personal_cookies_meta_) {
        if (cookie.is_expired) {
          continue;
        }
        bool matches = false;
        for (const std::string& domain : inherit) {
          // 最小权限单向投影：仅拷贝适用于目标域名的 Cookie（不反向带出子域专属 Cookie）。
          // Host-only Cookie 只匹配精确域名，绝不外泄到子域。
          if (CookieAppliesToDomain(domain, cookie)) {
            matches = true;
            break;
          }
        }
        if (matches) {
          bucket.push_back(cookie);  // copy: later mutations never write back
        }
      }
      break;
    }
    case AuthMode::kPrivate:
      space_cookies_.try_emplace(space_id);
      break;
    case AuthMode::kShared:
      break;
  }

  if (out_space) {
    *out_space = info;
  }
  return OpStatus::Ok();
}

OpStatus KernelState::CloseSpace(const std::string& space_id,
                                 std::vector<std::string>* closed_pages,
                                 int64_t now_ms) {
  auto it = spaces_.find(space_id);
  if (it == spaces_.end()) {
    return OpStatus::Error("ERR_SPACE_NOT_FOUND", "Space not found");
  }
  for (auto pit = pages_.begin(); pit != pages_.end();) {
    if (pit->second.space_id == space_id) {
      if (closed_pages) {
        closed_pages->push_back(pit->first);
      }
      pit = pages_.erase(pit);
    } else {
      ++pit;
    }
  }
  egress_guard_.ClearSpace(space_id);
  routes_.erase("space:" + space_id);
  login_sessions_.erase(space_id);
  // Private / scoped jars die with the space; named identity jars persist.
  space_cookies_.erase(space_id);
  if (it->second.auth_mode == AuthMode::kIdentity &&
      !it->second.identity.empty()) {
    auto lit = loaded_identities_.find(it->second.identity);
    if (lit != loaded_identities_.end()) {
      lit->second.active_spaces = std::max(0, lit->second.active_spaces - 1);
      if (lit->second.active_spaces == 0) {
        lit->second.idle_since_ms =
            now_ms > 0 ? now_ms : NowMsForIdentityIdle();
      }
    }
  }
  spaces_.erase(it);
  RefreshAgentStates();
  return OpStatus::Ok();
}

std::optional<SpaceInfo> KernelState::GetSpace(
    const std::string& space_id) const {
  auto it = spaces_.find(space_id);
  if (it == spaces_.end()) {
    return std::nullopt;
  }
  return it->second;
}

std::vector<SpaceInfo> KernelState::ListSpaces() const {
  std::vector<SpaceInfo> out;
  out.reserve(spaces_.size());
  for (const auto& [id, space] : spaces_) {
    out.push_back(space);
  }
  return out;
}

OpStatus KernelState::OpenPage(const std::string& space_id,
                               const std::string& url,
                               std::optional<Viewport> viewport,
                               PageInfo* out_page,
                               const std::string& owner_agent_id) {
  return OpenPageInternal(space_id, url, viewport, out_page, owner_agent_id,
                          /*allow_user_active=*/false);
}

OpStatus KernelState::OpenPageInternal(const std::string& space_id,
                                       const std::string& url,
                                       std::optional<Viewport> viewport,
                                       PageInfo* out_page,
                                       const std::string& owner_agent_id,
                                       bool allow_user_active) {
  auto sit = spaces_.find(space_id);
  if (sit == spaces_.end()) {
    return OpStatus::Error("ERR_SPACE_NOT_FOUND", "Space not found");
  }
  if (!allow_user_active &&
      sit->second.control_state == ControlState::kUserActive) {
    return OpStatus::Error("ERR_HUMAN_IN_CONTROL",
                           "Space is under USER_ACTIVE control");
  }
  if (OpStatus net = CheckNetworkAllowedForSpace(space_id); !net.ok) {
    return net;
  }

  const std::string target_url = url.empty() ? "about:blank" : url;
  if (auto sec = CheckAgentUrlPolicy(target_url); !sec.Allowed()) {
    return OpStatus::Error("ERR_DOMAIN_DENIED", sec.message);
  }

  const Viewport vp = viewport.value_or(sit->second.default_viewport);
  if (vp.width <= 0 || vp.height <= 0) {
    return OpStatus::Error("ERR_INVALID_PARAMS", "Viewport must be non-zero");
  }

  const std::string page_id = "pg_" + std::to_string(next_page_seq_++);
  PageInfo page;
  page.page_id = page_id;
  page.space_id = space_id;
  page.url = target_url;
  page.viewport = vp;
  page.view_attached = false;
  page.mount_count = 0;
  page.in_personal_tab_strip = false;
  page.locked_domain = ExtractRegistrableDomain(ExtractUrlHost(target_url));
  if (!owner_agent_id.empty()) {
    auto ait = agents_.find(owner_agent_id);
    if (ait != agents_.end()) {
      page.assigned_agent_id = ait->second.agent_id;
      page.assigned_agent_name = ait->second.agent_name;
    }
  }
  pages_.emplace(page_id, page);
  RefreshAgentStates();
  if (out_page) {
    *out_page = std::move(page);
  }
  return OpStatus::Ok();
}

OpStatus KernelState::CapturePopupPage(const std::string& source_page_id,
                                       const std::string& target_url,
                                       PageInfo* out_page) {
  auto pit = pages_.find(source_page_id);
  if (pit == pages_.end()) {
    return OpStatus::Error("ERR_PAGE_NOT_FOUND", "Source page not found");
  }
  if (!target_url.empty() && target_url != "about:blank") {
    auto sec = CheckAgentUrlPolicy(target_url);
    if (!sec.Allowed()) {
      return OpStatus::Error("ERR_DOMAIN_DENIED", sec.message);
    }
  }
  const std::string page_id = "pg_" + std::to_string(next_page_seq_++);
  PageInfo child;
  child.page_id = page_id;
  child.space_id = pit->second.space_id;
  child.url = target_url.empty() ? "about:blank" : target_url;
  child.viewport = pit->second.viewport;
  child.view_attached = false;
  child.mount_count = 0;
  child.in_personal_tab_strip = false;
  child.released = pit->second.released;
  child.assigned_agent_id = pit->second.assigned_agent_id;
  child.assigned_agent_name = pit->second.assigned_agent_name;
  std::string child_dom = ExtractRegistrableDomain(ExtractUrlHost(child.url));
  child.locked_domain =
      child_dom.empty() ? pit->second.locked_domain : std::move(child_dom);
  child.allowed_domains = pit->second.allowed_domains;
  child.egress_policy_override = pit->second.egress_policy_override;
  pages_.emplace(page_id, child);
  RefreshAgentStates();
  if (out_page) {
    *out_page = std::move(child);
  }
  return OpStatus::Ok();
}

OpStatus KernelState::ClosePage(const std::string& page_id,
                                const std::string& caller_agent_id,
                                bool is_host) {
  auto pit = pages_.find(page_id);
  if (pit == pages_.end()) {
    return OpStatus::Error("ERR_PAGE_NOT_FOUND", "Page not found");
  }
  if (!is_host && !pit->second.assigned_agent_id.empty() &&
      pit->second.assigned_agent_id != caller_agent_id) {
    return OpStatus::Error("ERR_PAGE_LOCKED_BY_OTHER_AGENT",
                           "Page is exclusively assigned to another AI agent");
  }
  auto sit = spaces_.find(pit->second.space_id);
  if (sit != spaces_.end() &&
      sit->second.control_state == ControlState::kUserActive) {
    return OpStatus::Error("ERR_HUMAN_IN_CONTROL",
                           "Space is under USER_ACTIVE control");
  }
  for (auto nit = pending_navigations_.begin(); nit != pending_navigations_.end();) {
    if (nit->second.page_id == page_id) {
      nit = pending_navigations_.erase(nit);
    } else {
      ++nit;
    }
  }
  const std::string space_id = pit->second.space_id;
  pages_.erase(pit);
  egress_guard_.ClearPage(space_id, page_id);
  for (auto lit = login_sessions_.begin(); lit != login_sessions_.end();) {
    if (lit->second.page_id == page_id) {
      lit = login_sessions_.erase(lit);
    } else {
      ++lit;
    }
  }
  if (sit != spaces_.end()) {
    bool other_mounted = false;
    for (const auto& [id, p] : pages_) {
      if (p.space_id == space_id && p.view_mounted) {
        other_mounted = true;
        break;
      }
    }
    sit->second.control_state = ResolveControlStateAfterUnmount(
        sit->second.control_state, other_mounted, UnmountReason::kPageDestroyed);
  }
  RefreshAgentStates();
  return OpStatus::Ok();
}

std::optional<PageInfo> KernelState::GetPage(const std::string& page_id) const {
  auto it = pages_.find(page_id);
  if (it == pages_.end()) {
    return std::nullopt;
  }
  return it->second;
}

std::vector<PageInfo> KernelState::ListPages(
    const std::optional<std::string>& space_id) const {
  std::vector<PageInfo> out;
  for (const auto& [id, page] : pages_) {
    if (!space_id.has_value() || page.space_id == *space_id) {
      out.push_back(page);
    }
  }
  return out;
}

std::vector<PageInfo> KernelState::ListPagesForCaller(
    const std::optional<std::string>& space_id,
    const std::string& caller_agent_id,
    bool is_host) const {
  std::vector<PageInfo> out;
  for (const auto& [id, page] : pages_) {
    if (space_id.has_value() && page.space_id != *space_id) {
      continue;
    }
    if (!is_host && !page.assigned_agent_id.empty() &&
        page.assigned_agent_id != caller_agent_id) {
      // Strictly hide pages exclusively leased by another AI agent (no probing).
      continue;
    }
    out.push_back(page);
  }
  return out;
}

OpStatus KernelState::AttachView(const std::string& page_id,
                                 bool interactive,
                                 PageInfo* out_page,
                                 ControlState* out_state) {
  auto pit = pages_.find(page_id);
  if (pit == pages_.end()) {
    return OpStatus::Error("ERR_PAGE_NOT_FOUND", "Page not found");
  }
  auto sit = spaces_.find(pit->second.space_id);
  if (sit == spaces_.end()) {
    return OpStatus::Error("ERR_SPACE_NOT_FOUND", "Owning space missing");
  }
  // 不可挂载时必须在修改任何页面/空间状态前直接报错。
  if (!view_mount_available_) {
    return OpStatus::Error(
        "ERR_VIEW_MOUNT_UNAVAILABLE",
        "View mounting is unavailable in this runtime (headless)");
  }

  pit->second.view_attached = true;
  pit->second.view_mounted = true;
  pit->second.view_interactive = interactive;
  pit->second.mount_count += 1;
  if (interactive) {
    sit->second.control_state = ControlState::kUserActive;
  } else if (sit->second.control_state != ControlState::kUserActive) {
    sit->second.control_state = ControlState::kUserObserving;
  }

  if (out_page) {
    *out_page = pit->second;
  }
  if (out_state) {
    *out_state = sit->second.control_state;
  }
  return OpStatus::Ok();
}

OpStatus KernelState::DetachView(const std::string& page_id,
                                 PageInfo* out_page,
                                 ControlState* out_state) {
  auto pit = pages_.find(page_id);
  if (pit == pages_.end()) {
    return OpStatus::Error("ERR_PAGE_NOT_FOUND", "Page not found");
  }
  auto sit = spaces_.find(pit->second.space_id);
  if (sit == spaces_.end()) {
    return OpStatus::Error("ERR_SPACE_NOT_FOUND", "Owning space missing");
  }

  pit->second.view_attached = false;
  pit->second.view_mounted = false;
  pit->second.view_interactive = false;
  bool other_mounted = false;
  for (const auto& [id, p] : pages_) {
    if (p.space_id == pit->second.space_id && p.view_mounted) {
      other_mounted = true;
      break;
    }
  }
  sit->second.control_state = ResolveControlStateAfterUnmount(
      sit->second.control_state, other_mounted, UnmountReason::kAgentDetach);
  if (out_page) {
    *out_page = pit->second;
  }
  if (out_state) {
    *out_state = sit->second.control_state;
  }
  return OpStatus::Ok();
}

OpStatus KernelState::RequestTakeover(
    const std::string& space_id,
    const std::optional<std::string>& page_id) {
  auto sit = spaces_.find(space_id);
  if (sit == spaces_.end()) {
    return OpStatus::Error("ERR_SPACE_NOT_FOUND", "Space not found");
  }
  if (page_id.has_value() && !page_id->empty()) {
    auto pit = pages_.find(*page_id);
    if (pit == pages_.end()) {
      return OpStatus::Error("ERR_PAGE_NOT_FOUND", "Page not found");
    }
    if (pit->second.space_id != space_id) {
      return OpStatus::Error(
          "ERR_TARGET_OUT_OF_SCOPE",
          "Target page does not belong to the requested space");
    }
    if (!view_mount_available_) {
      return OpStatus::Error(
          "ERR_VIEW_MOUNT_UNAVAILABLE",
          "View mounting is unavailable in this runtime (headless)");
    }
    pit->second.view_attached = true;
    pit->second.view_mounted = true;
    pit->second.view_interactive = true;
  }
  sit->second.control_state = ControlState::kUserActive;
  return OpStatus::Ok();
}

OpStatus KernelState::EnforceSecurityTakeover(const std::string& space_id,
                                              const std::string& page_id) {
  auto st = RequestTakeover(space_id, page_id);
  if (!st.ok && st.error_code != "ERR_SPACE_NOT_FOUND" &&
      st.error_code != "ERR_PAGE_NOT_FOUND") {
    return RequestTakeover(space_id, std::nullopt);
  }
  return st;
}

OpStatus KernelState::ReleaseTakeover(const std::string& space_id) {
  auto sit = spaces_.find(space_id);
  if (sit == spaces_.end()) {
    return OpStatus::Error("ERR_SPACE_NOT_FOUND", "Space not found");
  }
  // Releasing control also abandons any in-flight human login handoff.
  login_sessions_.erase(space_id);
  sit->second.control_state = ControlState::kAgentRunning;

  // The human may have navigated the pages while in control: realign the
  // same-domain lock with wherever each page actually ended up.
  for (auto& [pid, page] : pages_) {
    if (page.space_id != space_id || page.url.empty()) {
      continue;
    }
    const std::string dom =
        ExtractRegistrableDomain(ExtractUrlHost(page.url));
    if (!dom.empty()) {
      page.locked_domain = dom;
    }
  }

  // Drop approval requests that were left behind by the human-driven session
  // (they describe a navigation the human already performed or abandoned).
  for (auto nit = pending_navigations_.begin();
       nit != pending_navigations_.end();) {
    auto pit = pages_.find(nit->second.page_id);
    const bool stale =
        (pit == pages_.end()) || pit->second.space_id == space_id;
    if (stale) {
      nit = pending_navigations_.erase(nit);
    } else {
      ++nit;
    }
  }
  return OpStatus::Ok();
}

OpStatus KernelState::NotifyViewWindowClosed(const std::string& page_id,
                                             ControlState* out_state,
                                             std::string* out_space_id) {
  auto pit = pages_.find(page_id);
  if (pit == pages_.end()) {
    return OpStatus::Error("ERR_PAGE_NOT_FOUND", "Page not found");
  }
  const std::string space_id = pit->second.space_id;
  pit->second.view_attached = false;
  pit->second.view_mounted = false;
  pit->second.view_interactive = false;

  // The human closed the login window: abandon the login handoff session.
  for (auto lit = login_sessions_.begin(); lit != login_sessions_.end();) {
    if (lit->second.page_id == page_id) {
      lit = login_sessions_.erase(lit);
    } else {
      ++lit;
    }
  }

  bool other_mounted = false;
  for (const auto& [id, p] : pages_) {
    if (p.space_id == space_id && p.view_mounted) {
      other_mounted = true;
      break;
    }
  }
  ControlState next = ControlState::kAgentRunning;
  if (auto sit = spaces_.find(space_id); sit != spaces_.end()) {
    next = ResolveControlStateAfterUnmount(sit->second.control_state,
                                           other_mounted,
                                           UnmountReason::kUserClosedWindow);
    sit->second.control_state = next;
  }
  if (out_state) {
    *out_state = next;
  }
  if (out_space_id) {
    *out_space_id = space_id;
  }
  return OpStatus::Ok();
}

OpStatus KernelState::AuthorizeAgentMutation(const std::string& page_id) const {
  auto pit = pages_.find(page_id);
  if (pit == pages_.end()) {
    return OpStatus::Error("ERR_TARGET_OUT_OF_SCOPE",
                           "Target is not an Agent-owned page");
  }
  auto sit = spaces_.find(pit->second.space_id);
  if (sit == spaces_.end()) {
    return OpStatus::Error("ERR_SPACE_NOT_FOUND", "Owning space missing");
  }
  if (sit->second.control_state == ControlState::kUserActive) {
    return OpStatus::Error("ERR_HUMAN_IN_CONTROL",
                           "Space is currently under USER_ACTIVE control");
  }
  return CheckNetworkAllowedForSpace(sit->first);
}

OpStatus KernelState::AuthorizeAgentPageAccess(
    const std::string& page_id,
    const std::string& caller_agent_id,
    bool is_host) const {
  if (auto base_st = AuthorizeAgentMutation(page_id); !base_st.ok) {
    return base_st;
  }
  auto pit = pages_.find(page_id);
  if (!is_host && pit != pages_.end() &&
      !pit->second.assigned_agent_id.empty() &&
      pit->second.assigned_agent_id != caller_agent_id) {
    return OpStatus::Error(
        "ERR_PAGE_LOCKED_BY_OTHER_AGENT",
        "Page is exclusively assigned to another AI agent; probing and "
        "mutation are blocked until released");
  }
  return OpStatus::Ok();
}

void KernelState::RefreshAgentStates() {
  for (auto& [aid, agent] : agents_) {
    size_t count = 0;
    for (const auto& [pid, page] : pages_) {
      if (page.assigned_agent_id == aid) {
        ++count;
      }
    }
    agent.assigned_page_count = count;
    agent.state = count > 0 ? "assigned" : "waiting";
  }
}

AgentSession KernelState::RegisterAgent(const std::string& agent_name,
                                        const std::string& client_type,
                                        uint64_t connection_id,
                                        int32_t peer_pid,
                                        int64_t now_ms,
                                        int64_t lease_ttl_ms,
                                        const std::string& preferred_agent_id) {
  // Reuse existing session if this UDS connection already registered (e.g.
  // updating agentName once MCP initialize provides clientInfo.name).
  if (connection_id != 0) {
    for (auto& [aid, existing] : agents_) {
      if (existing.connection_id == connection_id) {
        if (!agent_name.empty()) {
          existing.agent_name = agent_name;
          for (auto& [pid, page] : pages_) {
            if (page.assigned_agent_id == aid) {
              page.assigned_agent_name = agent_name;
            }
          }
        }
        if (!client_type.empty()) {
          existing.client_type = client_type;
        }
        if (peer_pid > 0) {
          existing.peer_pid = peer_pid;
        }
        existing.lease_ttl_ms = std::clamp<int64_t>(lease_ttl_ms, 1000, 3600000);
        existing.last_heartbeat_ms = now_ms;
        RefreshAgentStates();
        return existing;
      }
    }
  }

  std::string agent_id = preferred_agent_id;
  while (agent_id.empty() || agents_.contains(agent_id)) {
    agent_id = "ag_" + std::to_string(next_agent_seq_++);
  }

  AgentSession session;
  session.agent_id = agent_id;
  session.agent_name = agent_name.empty() ? agent_id : agent_name;
  session.client_type = client_type.empty() ? "mcp" : client_type;
  session.connection_id = connection_id;
  session.peer_pid = peer_pid;
  session.lease_ttl_ms = std::clamp<int64_t>(lease_ttl_ms, 1000, 3600000);
  session.connected_at_ms = now_ms;
  session.last_heartbeat_ms = now_ms;
  session.assigned_page_count = 0;
  session.state = "waiting";
  agents_.emplace(agent_id, session);
  RefreshAgentStates();
  return agents_.at(agent_id);
}

OpStatus KernelState::HeartbeatAgent(const std::string& agent_id,
                                     int64_t now_ms,
                                     AgentSession* out_session) {
  auto it = agents_.find(agent_id);
  if (it == agents_.end()) {
    return OpStatus::Error("ERR_AGENT_NOT_FOUND", "Agent session not found");
  }
  it->second.last_heartbeat_ms = now_ms;
  RefreshAgentStates();
  if (out_session) {
    *out_session = it->second;
  }
  return OpStatus::Ok();
}

OpStatus KernelState::UnregisterAgent(const std::string& agent_id,
                                      std::vector<std::string>* released_pages) {
  auto it = agents_.find(agent_id);
  if (it == agents_.end()) {
    return OpStatus::Error("ERR_AGENT_NOT_FOUND", "Agent session not found");
  }
  for (auto& [pid, page] : pages_) {
    if (page.assigned_agent_id == agent_id) {
      page.released = true;
      page.assigned_agent_id.clear();
      page.assigned_agent_name.clear();
      if (released_pages) {
        released_pages->push_back(pid);
      }
    }
  }
  for (auto nit = pending_navigations_.begin(); nit != pending_navigations_.end();) {
    if (nit->second.agent_id == agent_id) {
      nit = pending_navigations_.erase(nit);
    } else {
      ++nit;
    }
  }
  agents_.erase(it);
  RefreshAgentStates();
  return OpStatus::Ok();
}

std::vector<std::string> KernelState::OnConnectionDisconnected(
    uint64_t connection_id,
    std::string* out_agent_id) {
  std::vector<std::string> released;
  if (connection_id == 0) {
    return released;
  }
  std::string target_aid;
  for (const auto& [aid, session] : agents_) {
    if (session.connection_id == connection_id) {
      target_aid = aid;
      break;
    }
  }
  if (!target_aid.empty()) {
    if (out_agent_id) {
      *out_agent_id = target_aid;
    }
    UnregisterAgent(target_aid, &released);
  }
  return released;
}

std::vector<std::pair<std::string, std::string>>
KernelState::SweepExpiredAgents(int64_t now_ms, bool check_pid_liveness) {
  std::vector<std::string> expired_agents;
  for (const auto& [aid, session] : agents_) {
    bool expired = (now_ms - session.last_heartbeat_ms) > session.lease_ttl_ms;
    if (!expired && check_pid_liveness && session.peer_pid > 1) {
#if defined(__linux__)
      if (::kill(static_cast<pid_t>(session.peer_pid), 0) == -1 &&
          errno == ESRCH) {
        expired = true;
      }
#endif
    }
    if (expired) {
      expired_agents.push_back(aid);
    }
  }
  std::vector<std::pair<std::string, std::string>> released;
  for (const auto& aid : expired_agents) {
    std::vector<std::string> pages;
    UnregisterAgent(aid, &pages);
    for (const auto& pid : pages) {
      released.emplace_back(aid, pid);
    }
  }
  return released;
}

std::optional<AgentSession> KernelState::FindAgentByConnection(
    uint64_t connection_id) const {
  if (connection_id == 0) return std::nullopt;
  for (const auto& [aid, session] : agents_) {
    if (session.connection_id == connection_id) {
      return session;
    }
  }
  return std::nullopt;
}

std::optional<AgentSession> KernelState::GetAgent(
    const std::string& agent_id) const {
  auto it = agents_.find(agent_id);
  if (it == agents_.end()) return std::nullopt;
  return it->second;
}

std::vector<AgentSession> KernelState::ListAgents() const {
  std::vector<AgentSession> out;
  out.reserve(agents_.size());
  for (const auto& [aid, session] : agents_) {
    out.push_back(session);
  }
  return out;
}

OpStatus KernelState::AssignPage(
    const std::string& page_id,
    const std::string& agent_id,
    std::optional<bool> persistent_open,
    std::optional<bool> auto_claim,
    const std::vector<std::string>& extra_allowed_domains,
    PageInfo* out_page) {
  auto pit = pages_.find(page_id);
  if (pit == pages_.end()) {
    return OpStatus::Error("ERR_PAGE_NOT_FOUND", "Page not found");
  }
  auto ait = agents_.find(agent_id);
  if (ait == agents_.end()) {
    return OpStatus::Error("ERR_AGENT_NOT_FOUND", "Target agent not found");
  }
  pit->second.assigned_agent_id = ait->second.agent_id;
  pit->second.assigned_agent_name = ait->second.agent_name;
  if (persistent_open.has_value()) {
    pit->second.persistent_open = *persistent_open;
  }
  if (auto_claim.has_value()) {
    pit->second.auto_claim = *auto_claim;
  }
  for (const auto& dom : extra_allowed_domains) {
    std::string norm = ExtractRegistrableDomain(dom);
    if (!norm.empty() &&
        std::find(pit->second.allowed_domains.begin(),
                  pit->second.allowed_domains.end(),
                  norm) == pit->second.allowed_domains.end()) {
      pit->second.allowed_domains.push_back(norm);
    }
  }
  RefreshAgentStates();
  if (out_page) {
    *out_page = pit->second;
  }
  return OpStatus::Ok();
}

OpStatus KernelState::ReleasePage(const std::string& page_id,
                                  const std::string& caller_agent_id,
                                  bool is_host,
                                  std::optional<bool> keep_persistent,
                                  PageInfo* out_page) {
  auto pit = pages_.find(page_id);
  if (pit == pages_.end()) {
    return OpStatus::Error("ERR_PAGE_NOT_FOUND", "Page not found");
  }
  if (!is_host && !pit->second.assigned_agent_id.empty() &&
      pit->second.assigned_agent_id != caller_agent_id) {
    return OpStatus::Error("ERR_PAGE_LOCKED_BY_OTHER_AGENT",
                           "Cannot release a page leased by another AI agent");
  }
  pit->second.released = true;
  pit->second.assigned_agent_id.clear();
  pit->second.assigned_agent_name.clear();
  if (is_host && keep_persistent.has_value()) {
    pit->second.persistent_open = *keep_persistent;
  }
  for (auto nit = pending_navigations_.begin(); nit != pending_navigations_.end();) {
    if (nit->second.page_id == page_id) {
      nit = pending_navigations_.erase(nit);
    } else {
      ++nit;
    }
  }
  RefreshAgentStates();
  if (out_page) {
    *out_page = pit->second;
  }
  return OpStatus::Ok();
}

OpStatus KernelState::SetPagePersistent(
    const std::string& page_id,
    bool persistent_open,
    bool auto_claim,
    const std::vector<std::string>& extra_allowed_domains,
    PageInfo* out_page) {
  auto pit = pages_.find(page_id);
  if (pit == pages_.end()) {
    return OpStatus::Error("ERR_PAGE_NOT_FOUND", "Page not found");
  }
  pit->second.persistent_open = persistent_open;
  pit->second.auto_claim = auto_claim;
  for (const auto& dom : extra_allowed_domains) {
    std::string norm = ExtractRegistrableDomain(dom);
    if (!norm.empty() &&
        std::find(pit->second.allowed_domains.begin(),
                  pit->second.allowed_domains.end(),
                  norm) == pit->second.allowed_domains.end()) {
      pit->second.allowed_domains.push_back(norm);
    }
  }
  if (out_page) {
    *out_page = pit->second;
  }
  return OpStatus::Ok();
}

OpStatus KernelState::ClaimPage(
    const std::string& agent_id,
    const std::optional<std::string>& preferred_page_id,
    PageInfo* out_page,
    bool* out_assigned) {
  if (out_assigned) *out_assigned = false;
  auto ait = agents_.find(agent_id);
  if (ait == agents_.end()) {
    return OpStatus::Error("ERR_AGENT_NOT_FOUND",
                           "Agent must register before claiming a page");
  }

  // 1. If a specific pageId is requested, check whether it's already ours or
  //    an unassigned persistent always-open page.
  if (preferred_page_id.has_value() && !preferred_page_id->empty()) {
    auto pit = pages_.find(*preferred_page_id);
    if (pit == pages_.end()) {
      return OpStatus::Error("ERR_PAGE_NOT_FOUND", "Page not found");
    }
    if (!pit->second.assigned_agent_id.empty() &&
        pit->second.assigned_agent_id != agent_id) {
      return OpStatus::Error("ERR_PAGE_LOCKED_BY_OTHER_AGENT",
                             "Page is exclusively assigned to another AI agent");
    }
    if (pit->second.assigned_agent_id == agent_id) {
      if (out_page) *out_page = pit->second;
      if (out_assigned) *out_assigned = true;
      return OpStatus::Ok();
    }
    if (!pit->second.persistent_open || !pit->second.auto_claim) {
      return OpStatus::Error(
          "ERR_HOST_ASSIGNMENT_REQUIRED",
          "Page is not marked persistent/auto-claim; wait for host manual assignment");
    }
    pit->second.assigned_agent_id = ait->second.agent_id;
    pit->second.assigned_agent_name = ait->second.agent_name;
    RefreshAgentStates();
    if (out_page) *out_page = pit->second;
    if (out_assigned) *out_assigned = true;
    return OpStatus::Ok();
  }

  // 2. Return a page already manually assigned to this agent by the host.
  for (auto& [pid, page] : pages_) {
    if (page.assigned_agent_id == agent_id) {
      if (out_page) *out_page = page;
      if (out_assigned) *out_assigned = true;
      return OpStatus::Ok();
    }
  }

  // 3. Otherwise claim an unassigned persistent always-open page.
  for (auto& [pid, page] : pages_) {
    if (page.assigned_agent_id.empty() && page.persistent_open && page.auto_claim) {
      page.assigned_agent_id = ait->second.agent_id;
      page.assigned_agent_name = ait->second.agent_name;
      RefreshAgentStates();
      if (out_page) *out_page = page;
      if (out_assigned) *out_assigned = true;
      return OpStatus::Ok();
    }
  }

  // 4. Remain cleanly in the Waiting Room without error.
  return OpStatus::Ok();
}

OpStatus KernelState::CheckCrossDomainNavigation(
    const std::string& page_id,
    const std::string& caller_agent_id,
    bool is_host,
    const std::string& target_url,
    int64_t now_ms,
    PendingNavigationApproval* out_pending) {
  auto pit = pages_.find(page_id);
  if (pit == pages_.end()) {
    return OpStatus::Error("ERR_TARGET_OUT_OF_SCOPE",
                           "Target is not an Agent-owned page");
  }
  if (is_host || target_url.empty()) {
    return OpStatus::Ok();
  }

  // The human is driving this space: natural navigation is allowed and must
  // not raise a stale approval request. (AI cdp.send is already rejected
  // upstream by AuthorizeAgentPageAccess with ERR_HUMAN_IN_CONTROL.)
  if (auto sit = spaces_.find(pit->second.space_id);
      sit != spaces_.end() &&
      sit->second.control_state == ControlState::kUserActive) {
    return OpStatus::Ok();
  }

  const std::string current_ref =
      !pit->second.url.empty() && pit->second.url != "about:blank"
          ? pit->second.url
          : (!pit->second.locked_domain.empty()
                 ? ("https://" + pit->second.locked_domain)
                 : "");
  if (IsSameSiteOrSubdomain(current_ref, target_url,
                            pit->second.allowed_domains,
                            global_allowed_domains_)) {
    return OpStatus::Ok();
  }

  const std::string from_domain =
      !pit->second.locked_domain.empty()
          ? pit->second.locked_domain
          : ExtractRegistrableDomain(ExtractUrlHost(pit->second.url));
  const std::string target_domain =
      ExtractRegistrableDomain(ExtractUrlHost(target_url));

  PendingNavigationApproval req;
  req.request_id = "nav_" + std::to_string(next_nav_req_seq_++);
  req.page_id = page_id;
  req.agent_id = !caller_agent_id.empty() ? caller_agent_id
                                          : pit->second.assigned_agent_id;
  if (auto ait = agents_.find(req.agent_id); ait != agents_.end()) {
    req.agent_name = ait->second.agent_name;
  } else {
    req.agent_name = pit->second.assigned_agent_name;
  }
  req.from_url = pit->second.url;
  req.from_domain = from_domain;
  req.target_url = target_url;
  req.target_domain = target_domain;
  req.created_at_ms = now_ms;
  pending_navigations_.emplace(req.request_id, req);
  if (out_pending) {
    *out_pending = req;
  }
  return OpStatus::Error(
      "ERR_CROSS_DOMAIN_REQUIRES_HOST_APPROVAL",
      "Cross-domain navigation from " + from_domain + " to " + target_domain +
          " requires host approval (requestId=" + req.request_id + ")");
}

OpStatus KernelState::UpdatePageUrl(const std::string& page_id,
                                    const std::string& new_url,
                                    bool update_locked_domain) {
  auto pit = pages_.find(page_id);
  if (pit == pages_.end()) {
    return OpStatus::Error("ERR_PAGE_NOT_FOUND", "Page not found");
  }
  pit->second.url = new_url;
  if (update_locked_domain || pit->second.locked_domain.empty()) {
    std::string dom = ExtractRegistrableDomain(ExtractUrlHost(new_url));
    if (!dom.empty()) {
      pit->second.locked_domain = dom;
    }
  }
  return OpStatus::Ok();
}

std::vector<PendingNavigationApproval> KernelState::ListPendingNavigations()
    const {
  std::vector<PendingNavigationApproval> out;
  out.reserve(pending_navigations_.size());
  for (const auto& [rid, req] : pending_navigations_) {
    out.push_back(req);
  }
  return out;
}

OpStatus KernelState::ResolveNavigationApproval(
    const std::string& request_id,
    const std::string& decision,
    PendingNavigationApproval* out_resolved,
    bool persist_global) {
  auto it = pending_navigations_.find(request_id);
  if (it == pending_navigations_.end()) {
    return OpStatus::Error("ERR_INVALID_PARAMS",
                           "Pending navigation approval request not found");
  }
  PendingNavigationApproval req = it->second;
  if (decision != "allow_once" && decision != "allow_domain" &&
      decision != "deny") {
    return OpStatus::Error(
        "ERR_INVALID_PARAMS",
        "decision must be allow_once, allow_domain, or deny");
  }
  if (decision == "allow_once" || decision == "allow_domain") {
    if (auto pit = pages_.find(req.page_id); pit != pages_.end()) {
      if (!req.target_domain.empty() &&
          std::find(pit->second.allowed_domains.begin(),
                    pit->second.allowed_domains.end(),
                    req.target_domain) == pit->second.allowed_domains.end()) {
        pit->second.allowed_domains.push_back(req.target_domain);
      }
      if (decision == "allow_once") {
        pit->second.url = req.target_url;
        pit->second.locked_domain = req.target_domain;
      }
    }
    if (decision == "allow_domain" && persist_global &&
        !req.target_domain.empty()) {
      std::string norm = NormalizeAllowedDomain(req.target_domain);
      if (!norm.empty() &&
          std::find(global_allowed_domains_.begin(),
                    global_allowed_domains_.end(),
                    norm) == global_allowed_domains_.end()) {
        global_allowed_domains_.push_back(norm);
      }
      PersistGlobalAllowedDomains();
    }
  }
  pending_navigations_.erase(it);
  if (out_resolved) {
    *out_resolved = std::move(req);
  }
  return OpStatus::Ok();
}

std::vector<std::string> KernelState::GetGlobalAllowedDomains() const {
  return global_allowed_domains_;
}

OpStatus KernelState::AddGlobalAllowedDomain(const std::string& domain,
                                             std::string* added_out,
                                             bool* was_added_out) {
  if (was_added_out) {
    *was_added_out = false;
  }
  const std::string norm = NormalizeAllowedDomain(domain);
  if (norm.empty()) {
    return OpStatus::Error(
        "ERR_INVALID_PARAMS",
        "domain must be a hostname or http(s) URL without control characters");
  }
  if (added_out) {
    *added_out = norm;
  }
  if (std::find(global_allowed_domains_.begin(),
                global_allowed_domains_.end(),
                norm) == global_allowed_domains_.end()) {
    global_allowed_domains_.push_back(norm);
    if (was_added_out) {
      *was_added_out = true;
    }
    PersistGlobalAllowedDomains();
  }
  return OpStatus::Ok();
}

OpStatus KernelState::RemoveGlobalAllowedDomain(const std::string& domain,
                                                bool* removed_out) {
  const std::string norm = NormalizeAllowedDomain(domain);
  if (removed_out) {
    *removed_out = false;
  }
  if (norm.empty()) {
    return OpStatus::Error(
        "ERR_INVALID_PARAMS",
        "domain must be a hostname or http(s) URL without control characters");
  }
  auto it = std::find(global_allowed_domains_.begin(),
                      global_allowed_domains_.end(), norm);
  if (it != global_allowed_domains_.end()) {
    global_allowed_domains_.erase(it);
    if (removed_out) {
      *removed_out = true;
    }
    PersistGlobalAllowedDomains();
  }
  return OpStatus::Ok();
}

OpStatus KernelState::SetGlobalAllowedDomains(
    const std::vector<std::string>& domains) {
  std::vector<std::string> normalized;
  normalized.reserve(domains.size());
  for (const auto& domain : domains) {
    const std::string norm = NormalizeAllowedDomain(domain);
    if (norm.empty()) {
      return OpStatus::Error(
          "ERR_INVALID_PARAMS",
          "domains must be hostnames or http(s) URLs; invalid entry: " +
              domain);
    }
    if (std::find(normalized.begin(), normalized.end(), norm) ==
        normalized.end()) {
      normalized.push_back(norm);
    }
  }
  global_allowed_domains_ = std::move(normalized);
  PersistGlobalAllowedDomains();
  return OpStatus::Ok();
}

void KernelState::SetGrantsFilePath(const std::string& path) {
  grants_file_path_ = path;
  if (grants_file_path_.empty()) {
    return;
  }
  LoadGlobalAllowedDomainsFromDisk();
}

void KernelState::LoadGlobalAllowedDomainsFromDisk() {
  if (grants_file_path_.empty()) {
    return;
  }
  std::string raw;
  if (!ReadWholeFile(grants_file_path_, &raw)) {
    return;
  }
  GrantsJson parsed;
  if (!GrantsJsonParser(raw).Parse(&parsed)) {
    return;
  }
  const GrantsJson* domains = parsed.Get("globalAllowedDomains");
  if (!domains || !domains->IsArray()) {
    return;
  }
  std::vector<std::string> loaded;
  for (const auto& item : *domains->AsArray()) {
    if (!item.IsString()) {
      continue;
    }
    const std::string norm = NormalizeAllowedDomain(item.AsString());
    if (!norm.empty() &&
        std::find(loaded.begin(), loaded.end(), norm) == loaded.end()) {
      loaded.push_back(norm);
    }
  }
  global_allowed_domains_ = std::move(loaded);
}

void KernelState::PersistGlobalAllowedDomains() const {
  if (grants_file_path_.empty()) {
    return;
  }
  GrantsObject root;
  std::string raw;
  if (ReadWholeFile(grants_file_path_, &raw)) {
    GrantsJson parsed;
    if (GrantsJsonParser(raw).Parse(&parsed) && parsed.IsObject()) {
      root = std::get<GrantsObject>(parsed.data);
    }
  }
  if (!root.contains("version")) {
    GrantsJson version;
    version.data = 1.0;
    root.insert_or_assign("version", std::move(version));
  }
  GrantsArray arr;
  arr.reserve(global_allowed_domains_.size());
  for (const auto& domain : global_allowed_domains_) {
    GrantsJson item;
    item.data = domain;
    arr.push_back(std::move(item));
  }
  GrantsJson domains;
  domains.data = std::move(arr);
  root.insert_or_assign("globalAllowedDomains", std::move(domains));

  GrantsJson document;
  document.data = std::move(root);
  WriteFileAtomically(grants_file_path_, SerializeGrantsJson(document));
}

OpStatus KernelState::RecordDialogOpened(const std::string& page_id,
                                         OpenDialog dialog) {
  auto pit = pages_.find(page_id);
  if (pit == pages_.end()) {
    return OpStatus::Error("ERR_PAGE_NOT_FOUND", "Page not found");
  }
  pit->second.open_dialog = std::move(dialog);
  return OpStatus::Ok();
}

OpStatus KernelState::HandleDialog(
    const std::string& page_id,
    bool /*accept*/,
    const std::optional<std::string>& /*prompt_text*/,
    std::string* out_dialog_type) {
  auto pit = pages_.find(page_id);
  if (pit == pages_.end()) {
    return OpStatus::Error("ERR_PAGE_NOT_FOUND", "Page not found");
  }
  if (!pit->second.open_dialog.has_value()) {
    return OpStatus::Error("ERR_DIALOG_NOT_OPEN", "No open dialog on page");
  }
  if (out_dialog_type) {
    *out_dialog_type = pit->second.open_dialog->type;
  }
  pit->second.open_dialog.reset();
  return OpStatus::Ok();
}

std::vector<std::pair<std::string, OpenDialog>> KernelState::ListOpenDialogs()
    const {
  std::vector<std::pair<std::string, OpenDialog>> out;
  for (const auto& [pid, page] : pages_) {
    if (page.open_dialog.has_value()) {
      out.emplace_back(pid, *page.open_dialog);
    }
  }
  return out;
}

OpStatus KernelState::SetTunnelPolicy(TunnelPolicy policy,
                                      TunnelPolicy* out_effective) {
  if (policy.scope.empty()) {
    policy.scope = "browser";
  }
  if (policy.scope.rfind("space:", 0) == 0) {
    const std::string space_id = policy.scope.substr(6);
    auto sit = spaces_.find(space_id);
    if (sit == spaces_.end()) {
      return OpStatus::Error("ERR_SPACE_NOT_FOUND", "Space not found");
    }
    if (sit->second.auth_mode != AuthMode::kPrivate) {
      return OpStatus::Error(
          "ERR_INVALID_PARAMS",
          "Per-space tunnel override requires authMode=private");
    }
  } else if (policy.scope != "browser") {
    return OpStatus::Error("ERR_INVALID_PARAMS", "Invalid tunnel scope");
  }

  if (policy.mode == RouteMode::kStrictTunnel &&
      (!policy.endpoint.has_value() || policy.endpoint->empty())) {
    return OpStatus::Error("ERR_INVALID_PARAMS",
                           "strict_tunnel mode requires a tunnel endpoint");
  }

  policy.os_proxy_disabled = true;
  if (policy.webrtc_policy.empty()) {
    policy.webrtc_policy = "disable_non_proxied_udp";
  }
  if (policy.webrtc_policy != "disable_non_proxied_udp" &&
      policy.webrtc_policy != "default_public_interface_only" &&
      policy.webrtc_policy != "default_public_and_private_interfaces" &&
      policy.webrtc_policy != "default") {
    return OpStatus::Error(
        "ERR_INVALID_PARAMS",
        "Invalid webrtcPolicy (expected disable_non_proxied_udp, "
        "default_public_interface_only, default_public_and_private_interfaces, "
        "or default)");
  }
  if (policy.mode == RouteMode::kStrictTunnel &&
      policy.webrtc_policy != "disable_non_proxied_udp") {
    return OpStatus::Error(
        "ERR_INVALID_PARAMS",
        "strict_tunnel mode requires webrtcPolicy=disable_non_proxied_udp");
  }
  if (policy.ipv6_policy.empty()) {
    policy.ipv6_policy = "disable";
  }
  if (policy.ipv6_policy != "disable" &&
      policy.ipv6_policy != "prefer_ipv4" &&
      policy.ipv6_policy != "auto") {
    return OpStatus::Error(
        "ERR_INVALID_PARAMS",
        "Invalid ipv6Policy (expected disable, prefer_ipv4, or auto)");
  }
  policy.tunnel_healthy = true;
  routes_[policy.scope] = policy;
  if (out_effective) {
    *out_effective = std::move(policy);
  }
  return OpStatus::Ok();
}

OpStatus KernelState::SetTunnelHealth(const std::string& scope, bool healthy) {
  auto it = routes_.find(scope);
  if (it == routes_.end()) {
    return OpStatus::Error("ERR_INVALID_PARAMS", "Unknown tunnel scope");
  }
  it->second.tunnel_healthy = healthy;
  return OpStatus::Ok();
}

OpStatus KernelState::CheckNetworkAllowedForSpace(
    const std::string& space_id) const {
  auto it = routes_.find("space:" + space_id);
  if (it == routes_.end()) {
    it = routes_.find("browser");
  }
  if (it != routes_.end() && it->second.mode == RouteMode::kStrictTunnel &&
      it->second.fail_closed && !it->second.tunnel_healthy) {
    return OpStatus::Error("ERR_TUNNEL_DISCONNECTED_FAIL_CLOSED",
                           "Network blocked by Fail-Closed Kill-Switch");
  }
  return OpStatus::Ok();
}

std::vector<TunnelPolicy> KernelState::GetTunnelStatuses(
    const std::optional<std::string>& scope) const {
  std::vector<TunnelPolicy> out;
  for (const auto& [key, policy] : routes_) {
    if (!scope.has_value() || key == *scope) {
      out.push_back(policy);
    }
  }
  return out;
}

// static
std::string KernelState::ComputeEffectiveProxyRule(const TunnelPolicy& policy) {
  if (policy.mode == RouteMode::kDirectOnly) {
    return "direct://";
  }
  if (policy.mode == RouteMode::kStrictTunnel && policy.fail_closed &&
      !policy.tunnel_healthy) {
    // Non-routable blackhole proxy rule: guarantees Chromium never falls back
    // to host OS direct networking while VPN tunnel is disconnected.
    return "PROXY 0.0.0.0:0";
  }
  if (!policy.endpoint.has_value() || policy.endpoint->empty()) {
    return "direct://";
  }
  return *policy.endpoint;
}

OpStatus KernelState::SetSpaceEgressPolicy(const std::string& space_id,
                                           EgressPolicy policy) {
  auto it = spaces_.find(space_id);
  if (it == spaces_.end()) {
    return OpStatus::Error("ERR_SPACE_NOT_FOUND", "Space not found");
  }
  it->second.egress_policy = policy;
  return OpStatus::Ok();
}

OpStatus KernelState::SetPageEgressPolicy(
    const std::string& page_id,
    std::optional<EgressPolicy> policy_override) {
  auto it = pages_.find(page_id);
  if (it == pages_.end()) {
    return OpStatus::Error("ERR_PAGE_NOT_FOUND", "Page not found");
  }
  it->second.egress_policy_override = policy_override;
  return OpStatus::Ok();
}

OpStatus KernelState::SetSpaceWritePolicy(const std::string& space_id,
                                          WritePolicy policy) {
  auto it = spaces_.find(space_id);
  if (it == spaces_.end()) {
    return OpStatus::Error("ERR_SPACE_NOT_FOUND", "Space not found");
  }
  it->second.write_policy = policy;
  return OpStatus::Ok();
}

OpStatus KernelState::SetSpaceEgressAllowedDomains(
    const std::string& space_id,
    const std::vector<std::string>& domains) {
  auto it = spaces_.find(space_id);
  if (it == spaces_.end()) {
    return OpStatus::Error("ERR_SPACE_NOT_FOUND", "Space not found");
  }
  std::vector<std::string> normalized;
  for (const auto& raw : domains) {
    std::string norm = NormalizeAllowedDomain(raw);
    if (norm.empty()) {
      return OpStatus::Error("ERR_INVALID_PARAMS",
                             "Invalid allowed domain: " + raw);
    }
    if (std::find(normalized.begin(), normalized.end(), norm) ==
        normalized.end()) {
      normalized.push_back(std::move(norm));
    }
  }
  it->second.egress_allowed_domains = std::move(normalized);
  return OpStatus::Ok();
}

OpStatus KernelState::AddSpaceEgressAllowedDomain(const std::string& space_id,
                                                  const std::string& domain) {
  auto it = spaces_.find(space_id);
  if (it == spaces_.end()) {
    return OpStatus::Error("ERR_SPACE_NOT_FOUND", "Space not found");
  }
  std::string norm = NormalizeAllowedDomain(domain);
  if (norm.empty()) {
    return OpStatus::Error("ERR_INVALID_PARAMS",
                           "Invalid allowed domain: " + domain);
  }
  auto& list = it->second.egress_allowed_domains;
  if (std::find(list.begin(), list.end(), norm) == list.end()) {
    list.push_back(std::move(norm));
  }
  return OpStatus::Ok();
}

void KernelState::DiscardPage(const std::string& page_id) {
  auto pit = pages_.find(page_id);
  if (pit == pages_.end()) {
    return;
  }
  for (auto nit = pending_navigations_.begin();
       nit != pending_navigations_.end();) {
    if (nit->second.page_id == page_id) {
      nit = pending_navigations_.erase(nit);
    } else {
      ++nit;
    }
  }
  pages_.erase(pit);
  RefreshAgentStates();
}

std::vector<CookieMeta>* KernelState::MutableCookieBucketForSpace(
    const std::string& space_id) {
  auto sit = spaces_.find(space_id);
  if (sit == spaces_.end()) {
    return nullptr;
  }
  const SpaceInfo& space = sit->second;
  switch (space.auth_mode) {
    case AuthMode::kShared:
      return &personal_cookies_meta_;
    case AuthMode::kIdentity:
      return &identity_cookies_[space.identity];
    case AuthMode::kPrivate:
    case AuthMode::kScoped:
      return &space_cookies_[space_id];
  }
  return nullptr;
}

const std::vector<CookieMeta>* KernelState::CookieBucketForSpace(
    const std::string& space_id) const {
  auto sit = spaces_.find(space_id);
  if (sit == spaces_.end()) {
    return nullptr;
  }
  const SpaceInfo& space = sit->second;
  switch (space.auth_mode) {
    case AuthMode::kShared:
      return &personal_cookies_meta_;
    case AuthMode::kIdentity: {
      auto it = identity_cookies_.find(space.identity);
      return it == identity_cookies_.end() ? nullptr : &it->second;
    }
    case AuthMode::kPrivate:
    case AuthMode::kScoped: {
      auto it = space_cookies_.find(space_id);
      return it == space_cookies_.end() ? nullptr : &it->second;
    }
  }
  return nullptr;
}

void KernelState::SeedPersonalCookieMeta(const CookieMeta& cookie) {
  CookieMeta meta = cookie;
  meta.domain = NormalizeDomain(cookie.domain);
  for (CookieMeta& existing : personal_cookies_meta_) {
    if (SameCookieIdentity(existing, meta)) {
      existing = meta;
      return;
    }
  }
  personal_cookies_meta_.push_back(std::move(meta));
}

OpStatus KernelState::SetCookieMetaForSpace(const std::string& space_id,
                                            const CookieMeta& cookie) {
  if (cookie.name.empty()) {
    return OpStatus::Error("ERR_INVALID_PARAMS",
                           "Cookie name must not be empty");
  }
  std::vector<CookieMeta>* bucket = MutableCookieBucketForSpace(space_id);
  if (bucket == nullptr) {
    return OpStatus::Error("ERR_SPACE_NOT_FOUND", "Space not found");
  }
  CookieMeta meta = cookie;
  meta.domain = NormalizeDomain(cookie.domain);
  for (CookieMeta& existing : *bucket) {
    if (SameCookieIdentity(existing, meta)) {
      existing = meta;
      return OpStatus::Ok();
    }
  }
  bucket->push_back(std::move(meta));
  return OpStatus::Ok();
}

OpStatus KernelState::DeleteCookiesForSpace(const std::string& space_id,
                                            const std::string& domain,
                                            const std::string& name) {
  auto sit = spaces_.find(space_id);
  if (sit == spaces_.end()) {
    return OpStatus::Error("ERR_SPACE_NOT_FOUND", "Space not found");
  }
  // HARD INVARIANT: only a shared space may ever mutate the main profile jar.
  // Scoped / private / identity spaces operate strictly on their own bucket.
  std::vector<CookieMeta>* bucket = MutableCookieBucketForSpace(space_id);
  if (bucket == nullptr) {
    return OpStatus::Ok();
  }
  const std::string norm_domain = domain.empty() ? "" : NormalizeDomain(domain);
  if (!domain.empty() && norm_domain.empty()) {
    return OpStatus::Error("ERR_INVALID_PARAMS", "Invalid cookie domain");
  }
  std::erase_if(*bucket, [&](const CookieMeta& c) {
    if (!name.empty() && !CookieNameEquals(c.name, name)) {
      return false;
    }
    if (norm_domain.empty()) {
      return true;
    }
    return CookieAppliesToDomain(norm_domain, c);
  });
  return OpStatus::Ok();
}

std::vector<CookieMeta> KernelState::ListCookiesForSpace(
    const std::string& space_id) const {
  const std::vector<CookieMeta>* bucket = CookieBucketForSpace(space_id);
  if (bucket == nullptr) {
    return {};
  }
  return *bucket;
}

OpStatus KernelState::EvaluateSpaceAuthStatus(
    const std::string& space_id,
    const std::vector<std::string>& domains,
    const std::vector<AuthHintRule>& auth_hints,
    std::vector<DomainAuthStatus>* out_results) const {
  if (!spaces_.contains(space_id)) {
    return OpStatus::Error("ERR_SPACE_NOT_FOUND", "Space not found");
  }
  static const std::vector<CookieMeta> kEmptyBucket;
  const std::vector<CookieMeta>* bucket = CookieBucketForSpace(space_id);
  if (bucket == nullptr) {
    bucket = &kEmptyBucket;
  }
  std::vector<DomainAuthStatus> results;
  results.reserve(domains.size());
  for (const std::string& domain : domains) {
    results.push_back(EvaluateDomainAuthStatus(domain, *bucket, auth_hints));
  }
  if (out_results) {
    *out_results = std::move(results);
  }
  return OpStatus::Ok();
}

bool KernelState::IsIdentityLoaded(const std::string& identity) const {
  return loaded_identities_.contains(identity);
}

std::vector<std::string> KernelState::UnloadIdleIdentities(
    int64_t now_ms,
    int64_t idle_timeout_ms) {
  std::vector<std::string> unloaded;
  for (auto it = loaded_identities_.begin(); it != loaded_identities_.end();) {
    const bool idle = it->second.active_spaces <= 0 &&
                      it->second.idle_since_ms > 0 &&
                      (now_ms - it->second.idle_since_ms) >= idle_timeout_ms;
    if (idle) {
      // Only the in-memory "loaded" marker is dropped: the named identity's
      // persistent cookie jar survives until the profile is explicitly reset.
      unloaded.push_back(it->first);
      it = loaded_identities_.erase(it);
    } else {
      ++it;
    }
  }
  return unloaded;
}

OpStatus KernelState::AuthorizeHostPageSimulation(
    const std::string& page_id) const {
  auto pit = pages_.find(page_id);
  if (pit == pages_.end()) {
    return OpStatus::Error("ERR_TARGET_OUT_OF_SCOPE",
                           "Target is not an Agent-owned page");
  }
  if (!spaces_.contains(pit->second.space_id)) {
    return OpStatus::Error("ERR_SPACE_NOT_FOUND", "Owning space missing");
  }
  return OpStatus::Ok();
}

std::optional<LoginSession> KernelState::GetActiveLoginSession(
    const std::string& space_id) const {
  auto it = login_sessions_.find(space_id);
  if (it == login_sessions_.end()) {
    return std::nullopt;
  }
  return it->second;
}

LoginSession KernelState::FinishLoginSession(const std::string& space_id) {
  LoginSession session;
  auto it = login_sessions_.find(space_id);
  if (it != login_sessions_.end()) {
    session = it->second;
    login_sessions_.erase(it);
  }
  if (!session.page_id.empty()) {
    if (auto pit = pages_.find(session.page_id); pit != pages_.end()) {
      pit->second.view_attached = false;
      pit->second.view_mounted = false;
      pit->second.view_interactive = false;
    }
  }
  if (auto sit = spaces_.find(space_id); sit != spaces_.end()) {
    sit->second.control_state = ControlState::kAgentRunning;
  }
  return session;
}

OpStatus KernelState::RequestLogin(const std::string& space_id,
                                   const std::string& domain,
                                   const std::string& login_url,
                                   const std::vector<AuthHintRule>& auth_hints,
                                   int64_t stable_ms,
                                   PageInfo* out_page,
                                   std::string* out_login_url) {
  if (!spaces_.contains(space_id)) {
    return OpStatus::Error("ERR_SPACE_NOT_FOUND", "Space not found");
  }
  const std::string norm_domain = NormalizeDomain(domain);
  if (norm_domain.empty()) {
    return OpStatus::Error("ERR_INVALID_PARAMS",
                           "domain must be a valid hostname");
  }

  std::string target_url = login_url;
  if (target_url.empty()) {
    target_url = "https://" + norm_domain + "/";
  }
  if (auto sec = CheckAgentUrlPolicy(target_url); !sec.Allowed()) {
    return OpStatus::Error("ERR_DOMAIN_DENIED", sec.message);
  }

  // MUST be checked before any state mutation: a headless runtime cannot hand
  // a real view to the human, so nothing may change.
  if (!view_mount_available_) {
    return OpStatus::Error(
        "ERR_VIEW_MOUNT_UNAVAILABLE",
        "View mounting is unavailable in this runtime (headless); human login "
        "handoff requires a mountable view");
  }

  // Re-entrant requestLogin for the same space: finish the previous login
  // session FIRST so its mounted view is detached and its state cannot linger
  // (the old page would otherwise stay mounted/interactive forever).
  if (login_sessions_.contains(space_id)) {
    FinishLoginSession(space_id);
  }

  PageInfo page;
  OpStatus open_st = OpenPageInternal(space_id, target_url, std::nullopt, &page,
                                      /*owner_agent_id=*/"",
                                      /*allow_user_active=*/true);
  if (!open_st.ok) {
    return open_st;
  }

  PageInfo attached;
  ControlState control_state = ControlState::kAgentRunning;
  OpStatus attach_st =
      AttachView(page.page_id, /*interactive=*/true, &attached, &control_state);
  if (!attach_st.ok) {
    DiscardPage(page.page_id);
    return attach_st;
  }

  LoginSession session;
  session.space_id = space_id;
  session.page_id = page.page_id;
  session.domain = norm_domain;
  session.login_url = target_url;
  session.auth_hints = auth_hints;
  session.stable_ms = std::clamp<int64_t>(stable_ms, 0, kMaxLoginStableMs);
  session.logged_in_since_ms = 0;
  session.left_login_path = !IsLikelyLoginPath(target_url);
  login_sessions_[space_id] = std::move(session);

  if (out_page) {
    *out_page = attached;
  }
  if (out_login_url) {
    *out_login_url = target_url;
  }
  return OpStatus::Ok();
}

OpStatus KernelState::RemoveSpaceEgressAllowedDomain(
    const std::string& space_id,
    const std::string& domain) {
  auto it = spaces_.find(space_id);
  if (it == spaces_.end()) {
    return OpStatus::Error("ERR_SPACE_NOT_FOUND", "Space not found");
  }
  std::string norm = NormalizeAllowedDomain(domain);
  if (norm.empty()) {
    return OpStatus::Error("ERR_INVALID_PARAMS",
                           "Invalid allowed domain: " + domain);
  }
  auto& list = it->second.egress_allowed_domains;
  list.erase(std::remove(list.begin(), list.end(), norm), list.end());
  return OpStatus::Ok();
}

OpStatus KernelState::GetEffectiveSecurityPolicy(
    const std::optional<std::string>& space_id,
    const std::optional<std::string>& page_id,
    EffectiveSecurityPolicy* out_policy) const {
  if (!out_policy) {
    return OpStatus::Error("ERR_INVALID_PARAMS", "out_policy is required");
  }
  EffectiveSecurityPolicy res;
  std::string resolved_space_id = space_id.value_or("");
  const PageInfo* page_ptr = nullptr;
  if (page_id.has_value() && !page_id->empty()) {
    auto pit = pages_.find(*page_id);
    if (pit == pages_.end()) {
      return OpStatus::Error("ERR_PAGE_NOT_FOUND", "Page not found");
    }
    page_ptr = &pit->second;
    resolved_space_id = page_ptr->space_id;
    res.page_id = page_ptr->page_id;
    res.page_egress_policy_override = page_ptr->egress_policy_override;
    res.page_allowed_domains = page_ptr->allowed_domains;
  }
  if (resolved_space_id.empty()) {
    return OpStatus::Error("ERR_INVALID_PARAMS",
                           "spaceId or pageId is required");
  }
  auto sit = spaces_.find(resolved_space_id);
  if (sit == spaces_.end()) {
    return OpStatus::Error("ERR_SPACE_NOT_FOUND", "Space not found");
  }
  res.space_id = sit->second.space_id;
  res.space_egress_policy = sit->second.egress_policy;
  res.effective_egress_policy =
      res.page_egress_policy_override.value_or(sit->second.egress_policy);
  res.write_policy = sit->second.write_policy;
  res.space_allowed_domains = sit->second.egress_allowed_domains;
  res.global_allowed_domains = global_allowed_domains_;

  auto append_unique = [&](const std::vector<std::string>& src) {
    for (const auto& d : src) {
      if (std::find(res.effective_allowed_domains.begin(),
                    res.effective_allowed_domains.end(),
                    d) == res.effective_allowed_domains.end()) {
        res.effective_allowed_domains.push_back(d);
      }
    }
  };
  append_unique(res.space_allowed_domains);
  append_unique(res.page_allowed_domains);
  append_unique(res.global_allowed_domains);
  *out_policy = std::move(res);
  return OpStatus::Ok();
}

EgressDecision KernelState::EvaluateAndRecordEgress(
    const std::string& page_id,
    const std::string& target_url,
    const std::string& method,
    EgressRequestKind kind,
    bool is_keepalive,
    const std::vector<EgressHeader>& headers,
    int64_t timestamp_ms,
    bool original_method_is_write,
    bool original_is_keepalive,
    bool original_had_sensitive_header) {
  auto pit = pages_.find(page_id);
  if (pit == pages_.end()) {
    EgressDecision d;
    d.action = EgressAction::kAllow;
    d.reason = "page_not_found";
    return d;
  }
  auto sit = spaces_.find(pit->second.space_id);
  if (sit == spaces_.end()) {
    EgressDecision d;
    d.action = EgressAction::kAllow;
    d.reason = "space_not_found";
    return d;
  }

  EffectiveSecurityPolicy pol;
  GetEffectiveSecurityPolicy(sit->second.space_id, page_id, &pol);

  EgressRequestContext ctx;
  ctx.space_id = sit->second.space_id;
  ctx.page_id = page_id;
  ctx.page_url = pit->second.url;
  ctx.target_url = target_url;
  ctx.method = method;
  ctx.kind = kind;
  ctx.is_keepalive = is_keepalive;
  ctx.is_user_active = (sit->second.control_state == ControlState::kUserActive);
  ctx.original_method_is_write = original_method_is_write;
  ctx.original_is_keepalive = original_is_keepalive;
  ctx.original_had_sensitive_header = original_had_sensitive_header;
  ctx.egress_policy = pol.effective_egress_policy;
  ctx.write_policy = pol.write_policy;
  ctx.allowed_domains = std::move(pol.effective_allowed_domains);
  ctx.headers = headers;
  ctx.timestamp_ms = timestamp_ms;

  EgressDecision decision = egress_guard_.EvaluateAndRecord(ctx);
  if (decision.RequiresTakeover() &&
      sit->second.control_state != ControlState::kUserActive) {
    EnforceSecurityTakeover(sit->second.space_id, page_id);
  }
  return decision;
}

std::vector<EgressPageSummary> KernelState::GetEgressSummaries(
    const std::optional<std::string>& space_id,
    const std::optional<std::string>& page_id) const {
  return egress_guard_.GetSummaries(space_id, page_id);
}

std::vector<EgressEventRecord> KernelState::GetEgressEvents(
    const std::optional<std::string>& space_id,
    const std::optional<std::string>& page_id,
    size_t limit) const {
  return egress_guard_.GetEvents(space_id, page_id, limit);
}

OpStatus KernelState::CompleteLogin(const std::string& space_id,
                                    const std::string& trigger,
                                    LoginSession* out_completed) {
  (void)trigger;  // Recorded by the RPC layer; state only needs the handback.
  if (!spaces_.contains(space_id)) {
    return OpStatus::Error("ERR_SPACE_NOT_FOUND", "Space not found");
  }
  if (!login_sessions_.contains(space_id)) {
    return OpStatus::Error("ERR_NO_ACTIVE_LOGIN",
                           "No active login session for this space");
  }
  LoginSession session = FinishLoginSession(space_id);
  if (out_completed) {
    *out_completed = std::move(session);
  }
  return OpStatus::Ok();
}

OpStatus KernelState::EvaluateLoginAutoComplete(const std::string& space_id,
                                                int64_t now_ms,
                                                bool* out_completed,
                                                LoginSession* out_session) {
  if (out_completed) {
    *out_completed = false;
  }
  auto it = login_sessions_.find(space_id);
  if (it == login_sessions_.end()) {
    return OpStatus::Error("ERR_NO_ACTIVE_LOGIN",
                           "No active login session for this space");
  }

  std::vector<DomainAuthStatus> results;
  OpStatus st = EvaluateSpaceAuthStatus(space_id, {it->second.domain},
                                        it->second.auth_hints, &results);
  if (!st.ok) {
    return st;
  }

  const int64_t now = now_ms > 0 ? now_ms : 1;
  LoginSession& session = it->second;
  const bool logged_in = !results.empty() &&
                         results[0].status == AuthStatusState::kLoggedIn;
  const bool path_ok =
      session.left_login_path || !IsLikelyLoginPath(session.login_url);

  if (logged_in && path_ok) {
    if (session.logged_in_since_ms == 0) {
      session.logged_in_since_ms = now;
    }
  } else {
    // Status dropped (or still on the login path): restart the stable window.
    session.logged_in_since_ms = 0;
  }

  const bool stable = session.logged_in_since_ms > 0 &&
                      (now - session.logged_in_since_ms) >= session.stable_ms;
  if (!stable) {
    if (out_session) {
      *out_session = session;
    }
    return OpStatus::Ok();
  }

  const LoginSession completed = FinishLoginSession(space_id);
  if (out_completed) {
    *out_completed = true;
  }
  if (out_session) {
    *out_session = completed;
  }
  return OpStatus::Ok();
}

void KernelState::NotifyLoginPageNavigated(const std::string& space_id,
                                           const std::string& new_url) {
  auto it = login_sessions_.find(space_id);
  if (it == login_sessions_.end()) {
    return;
  }
  it->second.left_login_path = !IsLikelyLoginPath(new_url);
}

}  // namespace agent_kernel::core
