#include "rpc_router.h"

#include <algorithm>
#include <chrono>
#include <cctype>
#include <cerrno>
#include <cmath>
#include <cstdint>
#include <cstdlib>
#include <sstream>
#include <utility>
#include <variant>

#include "security_guard.h"

namespace agent_kernel::core {

namespace {

// Self-contained minimal JSON DOM (RFC 8259) with zero third-party dependencies.
struct JsonValue;
using JsonObject = std::map<std::string, JsonValue>;
using JsonArray = std::vector<JsonValue>;

struct JsonValue {
  using Storage =
      std::variant<std::nullptr_t, bool, double, std::string, JsonArray, JsonObject>;
  Storage data = nullptr;

  bool IsNull() const { return std::holds_alternative<std::nullptr_t>(data); }
  bool IsBool() const { return std::holds_alternative<bool>(data); }
  bool IsNumber() const { return std::holds_alternative<double>(data); }
  bool IsString() const { return std::holds_alternative<std::string>(data); }
  bool IsArray() const { return std::holds_alternative<JsonArray>(data); }
  bool IsObject() const { return std::holds_alternative<JsonObject>(data); }

  bool AsBool(bool def = false) const {
    return IsBool() ? std::get<bool>(data) : def;
  }
  double AsNumber(double def = 0.0) const {
    return IsNumber() ? std::get<double>(data) : def;
  }
  int64_t AsInt(int64_t def = 0) const {
    return IsNumber() ? static_cast<int64_t>(std::get<double>(data)) : def;
  }
  std::string AsString(const std::string& def = "") const {
    return IsString() ? std::get<std::string>(data) : def;
  }
  const JsonObject* AsObject() const {
    return IsObject() ? &std::get<JsonObject>(data) : nullptr;
  }
  const JsonArray* AsArray() const {
    return IsArray() ? &std::get<JsonArray>(data) : nullptr;
  }

  const JsonValue* Get(const std::string& key) const {
    const auto* obj = AsObject();
    if (!obj) return nullptr;
    auto it = obj->find(key);
    return it == obj->end() ? nullptr : &it->second;
  }
};

class JsonParser {
 public:
  explicit JsonParser(std::string_view src) : src_(src) {}

  bool Parse(JsonValue* out) {
    SkipWs();
    if (!ParseValue(out)) return false;
    SkipWs();
    return pos_ == src_.size();
  }

 private:
  void SkipWs() {
    while (pos_ < src_.size() &&
           std::isspace(static_cast<unsigned char>(src_[pos_]))) {
      ++pos_;
    }
  }

  static constexpr int kMaxJsonDepth = 64;

  bool ParseValue(JsonValue* out) {
    SkipWs();
    if (pos_ >= src_.size()) return false;
    if (depth_ >= kMaxJsonDepth) return false;
    char c = src_[pos_];
    if (c == '{') return ParseObject(out);
    if (c == '[') return ParseArray(out);
    if (c == '"') {
      std::string s;
      if (!ParseString(&s)) return false;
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

  bool ParseObject(JsonValue* out) {
    if (depth_ >= kMaxJsonDepth) return false;
    ++depth_;
    ++pos_;  // '{'
    JsonObject obj;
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
      JsonValue val;
      if (!ParseValue(&val)) {
        --depth_;
        return false;
      }
      obj.emplace(std::move(key), std::move(val));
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

  bool ParseArray(JsonValue* out) {
    if (depth_ >= kMaxJsonDepth) return false;
    ++depth_;
    ++pos_;  // '['
    JsonArray arr;
    SkipWs();
    if (pos_ < src_.size() && src_[pos_] == ']') {
      ++pos_;
      --depth_;
      out->data = std::move(arr);
      return true;
    }
    while (pos_ < src_.size()) {
      JsonValue val;
      if (!ParseValue(&val)) {
        --depth_;
        return false;
      }
      arr.push_back(std::move(val));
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
    if (pos_ >= src_.size() || src_[pos_] != '"') return false;
    ++pos_;
    std::string s;
    while (pos_ < src_.size()) {
      char c = src_[pos_++];
      if (c == '"') {
        *out = std::move(s);
        return true;
      }
      if (c == '\\') {
        if (pos_ >= src_.size()) return false;
        char esc = src_[pos_++];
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
            if (pos_ + 4 > src_.size()) return false;
            unsigned int cp = 0;
            for (int i = 0; i < 4; ++i) {
              char h = src_[pos_++];
              cp <<= 4;
              if (h >= '0' && h <= '9') cp |= static_cast<unsigned int>(h - '0');
              else if (h >= 'a' && h <= 'f') cp |= static_cast<unsigned int>(h - 'a' + 10);
              else if (h >= 'A' && h <= 'F') cp |= static_cast<unsigned int>(h - 'A' + 10);
              else return false;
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
          default: return false;
        }
      } else {
        s.push_back(c);
      }
    }
    return false;
  }

  bool ParseNumber(JsonValue* out) {
    size_t start = pos_;
    if (src_[pos_] == '-') ++pos_;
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
      if (pos_ < src_.size() && (src_[pos_] == '+' || src_[pos_] == '-')) ++pos_;
      while (pos_ < src_.size() &&
             std::isdigit(static_cast<unsigned char>(src_[pos_]))) {
        ++pos_;
      }
    }
    std::string token(src_.substr(start, pos_ - start));
    char* end_ptr = nullptr;
    errno = 0;
    double value = std::strtod(token.c_str(), &end_ptr);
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

std::string EscapeJson(std::string_view s) {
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

std::string MakeErrorReply(int64_t id,
                           const std::string& code,
                           const std::string& message) {
  std::ostringstream oss;
  oss << "{\"id\":" << id << ",\"error\":{\"code\":" << EscapeJson(code)
      << ",\"message\":" << EscapeJson(message) << "}}";
  return oss.str();
}

std::string MakeOkReply(int64_t id, const std::string& result_json) {
  std::ostringstream oss;
  oss << "{\"id\":" << id << ",\"result\":" << result_json << "}";
  return oss.str();
}

std::string SerializeStringArray(const std::vector<std::string>& items);

std::string SerializeSpace(const SpaceInfo& s,
                           const std::string& auth_summary_json = "") {
  std::ostringstream oss;
  oss << "{\"spaceId\":" << EscapeJson(s.space_id)
      << ",\"name\":" << EscapeJson(s.name)
      << ",\"authMode\":" << EscapeJson(AuthModeToString(s.auth_mode))
      << ",\"controlState\":" << EscapeJson(ControlStateToString(s.control_state))
      << ",\"egressPolicy\":" << EscapeJson(EgressPolicyToString(s.egress_policy))
      << ",\"writePolicy\":" << EscapeJson(WritePolicyToString(s.write_policy));
  if (!s.identity.empty()) {
    oss << ",\"identity\":" << EscapeJson(s.identity);
  }
  if (!s.inherit_domains.empty()) {
    oss << ",\"inheritDomains\":" << SerializeStringArray(s.inherit_domains);
  }
  if (s.auth_mode == AuthMode::kScoped || s.auth_mode == AuthMode::kIdentity) {
    oss << ",\"writeBack\":" << (s.write_back ? "true" : "false");
  }
  if (!auth_summary_json.empty()) {
    oss << ",\"authSummary\":" << auth_summary_json;
  }
  oss << "}";
  return oss.str();
}

int64_t NowMs() {
  return std::chrono::duration_cast<std::chrono::milliseconds>(
             std::chrono::system_clock::now().time_since_epoch())
      .count();
}

std::vector<std::string> ExtractStringArray(const JsonValue* val) {
  std::vector<std::string> out;
  if (!val || !val->IsArray()) return out;
  for (const auto& item : *val->AsArray()) {
    if (item.IsString() && !item.AsString().empty()) {
      out.push_back(item.AsString());
    }
  }
  return out;
}

std::string SerializeStringArray(const std::vector<std::string>& items) {
  std::ostringstream oss;
  oss << "[";
  for (size_t i = 0; i < items.size(); ++i) {
    if (i > 0) oss << ",";
    oss << EscapeJson(items[i]);
  }
  oss << "]";
  return oss.str();
}

// Faithful recursive JSON re-serialization (used for CDP payload policy
// inspection so numeric/boolean/nested values survive the round trip).
std::string SerializeJsonValue(const JsonValue& v) {
  if (v.IsNull()) {
    return "null";
  }
  if (v.IsBool()) {
    return v.AsBool() ? "true" : "false";
  }
  if (v.IsNumber()) {
    std::ostringstream oss;
    oss << v.AsNumber();
    return oss.str();
  }
  if (v.IsString()) {
    return EscapeJson(v.AsString());
  }
  if (v.IsArray()) {
    std::ostringstream oss;
    oss << "[";
    const JsonArray& arr = *v.AsArray();
    for (size_t i = 0; i < arr.size(); ++i) {
      if (i > 0) oss << ",";
      oss << SerializeJsonValue(arr[i]);
    }
    oss << "]";
    return oss.str();
  }
  if (v.IsObject()) {
    std::ostringstream oss;
    oss << "{";
    bool first = true;
    for (const auto& [key, value] : *v.AsObject()) {
      if (!first) oss << ",";
      first = false;
      oss << EscapeJson(key) << ":" << SerializeJsonValue(value);
    }
    oss << "}";
    return oss.str();
  }
  return "null";
}

// Cookie metadata ONLY — there is no `value` field anywhere in kernel state.
std::string SerializeCookieMeta(const CookieMeta& c) {
  std::ostringstream oss;
  oss << "{\"name\":" << EscapeJson(c.name)
      << ",\"domain\":" << EscapeJson(c.domain)
      << ",\"httpOnly\":" << (c.http_only ? "true" : "false")
      << ",\"secure\":" << (c.secure ? "true" : "false")
      << ",\"persistent\":" << (c.is_persistent ? "true" : "false")
      << ",\"expired\":" << (c.is_expired ? "true" : "false");
  if (c.is_persistent && c.expires_at_ms > 0) {
    oss << ",\"expiresAt\":" << c.expires_at_ms;
  }
  oss << "}";
  return oss.str();
}

std::string SerializeDomainAuthStatus(const DomainAuthStatus& d) {
  std::ostringstream oss;
  oss << "{\"domain\":" << EscapeJson(d.domain)
      << ",\"status\":" << EscapeJson(AuthStatusStateToString(d.status))
      << ",\"source\":" << EscapeJson(d.source);
  if (d.expires_at_ms.has_value()) {
    oss << ",\"expiresAt\":" << *d.expires_at_ms;
  }
  oss << "}";
  return oss.str();
}

// space.list authSummary: map of normalized domain -> status string.
std::string SerializeAuthSummary(const std::vector<DomainAuthStatus>& results) {
  std::ostringstream oss;
  oss << "{";
  for (size_t i = 0; i < results.size(); ++i) {
    if (i > 0) oss << ",";
    oss << EscapeJson(results[i].domain) << ":"
        << EscapeJson(AuthStatusStateToString(results[i].status));
  }
  oss << "}";
  return oss.str();
}

std::string JsonStringField(const JsonValue* obj,
                           const std::string& key,
                           const std::string& def = "") {
  if (obj == nullptr) {
    return def;
  }
  const JsonValue* v = obj->Get(key);
  return (v != nullptr && v->IsString()) ? v->AsString() : def;
}

bool JsonBoolField(const JsonValue* obj, const std::string& key, bool def) {
  if (obj == nullptr) {
    return def;
  }
  const JsonValue* v = obj->Get(key);
  return (v != nullptr && v->IsBool()) ? v->AsBool() : def;
}

double JsonNumberField(const JsonValue* obj, const std::string& key, double def) {
  if (obj == nullptr) {
    return def;
  }
  const JsonValue* v = obj->Get(key);
  return (v != nullptr && v->IsNumber()) ? v->AsNumber(def) : def;
}

std::vector<AuthHintRule> ExtractAuthHints(const JsonValue* val) {
  std::vector<AuthHintRule> out;
  if (val == nullptr || !val->IsArray()) {
    return out;
  }
  for (const JsonValue& item : *val->AsArray()) {
    if (!item.IsObject()) {
      continue;
    }
    AuthHintRule rule;
    if (const auto* d = item.Get("domain"); d && d->IsString()) {
      rule.domain = d->AsString();
    }
    rule.cookie_names = ExtractStringArray(item.Get("cookieNames"));
    rule.cookie_prefixes = ExtractStringArray(item.Get("cookiePrefixes"));
    rule.logged_out_cookie_names =
        ExtractStringArray(item.Get("loggedOutCookieNames"));
    if (const auto* h = item.Get("requireHttpOnly"); h && h->IsBool()) {
      rule.require_http_only = h->AsBool();
    }
    if (const auto* s = item.Get("requireSecure"); s && s->IsBool()) {
      rule.require_secure = s->AsBool();
    }
    if (rule.domain.empty()) {
      continue;
    }
    out.push_back(std::move(rule));
  }
  return out;
}

std::string SerializePage(const PageInfo& p) {
  std::ostringstream oss;
  oss << "{\"pageId\":" << EscapeJson(p.page_id)
      << ",\"spaceId\":" << EscapeJson(p.space_id)
      << ",\"url\":" << EscapeJson(p.url)
      << ",\"viewport\":{\"width\":" << p.viewport.width
      << ",\"height\":" << p.viewport.height << "}"
      << ",\"viewAttached\":" << (p.view_attached ? "true" : "false")
      << ",\"viewMounted\":" << (p.view_mounted ? "true" : "false")
      << ",\"mountCount\":" << p.mount_count
      << ",\"hasOpenDialog\":" << (p.open_dialog.has_value() ? "true" : "false")
      << ",\"assignedAgentId\":" << EscapeJson(p.assigned_agent_id)
      << ",\"assignedAgentName\":" << EscapeJson(p.assigned_agent_name)
      << ",\"persistentOpen\":" << (p.persistent_open ? "true" : "false")
      << ",\"autoClaim\":" << (p.auto_claim ? "true" : "false")
      << ",\"lockedDomain\":" << EscapeJson(p.locked_domain)
      << ",\"allowedDomains\":" << SerializeStringArray(p.allowed_domains)
      << "}";
  return oss.str();
}

std::string SerializeAgent(const AgentSession& a) {
  std::ostringstream oss;
  oss << "{\"agentId\":" << EscapeJson(a.agent_id)
      << ",\"agentName\":" << EscapeJson(a.agent_name)
      << ",\"clientType\":" << EscapeJson(a.client_type)
      << ",\"peerPid\":" << a.peer_pid
      << ",\"leaseTtlMs\":" << a.lease_ttl_ms
      << ",\"connectedAtMs\":" << a.connected_at_ms
      << ",\"lastHeartbeatMs\":" << a.last_heartbeat_ms
      << ",\"assignedPageCount\":" << a.assigned_page_count
      << ",\"state\":" << EscapeJson(a.state) << "}";
  return oss.str();
}

std::string SerializePendingNav(const PendingNavigationApproval& r) {
  std::ostringstream oss;
  oss << "{\"requestId\":" << EscapeJson(r.request_id)
      << ",\"pageId\":" << EscapeJson(r.page_id)
      << ",\"agentId\":" << EscapeJson(r.agent_id)
      << ",\"agentName\":" << EscapeJson(r.agent_name)
      << ",\"fromUrl\":" << EscapeJson(r.from_url)
      << ",\"fromDomain\":" << EscapeJson(r.from_domain)
      << ",\"targetUrl\":" << EscapeJson(r.target_url)
      << ",\"targetDomain\":" << EscapeJson(r.target_domain)
      << ",\"createdAtMs\":" << r.created_at_ms << "}";
  return oss.str();
}

std::string SerializeEgressPolicyInfo(const EffectiveSecurityPolicy& p) {
  std::ostringstream oss;
  oss << "{\"spaceId\":" << EscapeJson(p.space_id);
  if (!p.page_id.empty()) {
    oss << ",\"pageId\":" << EscapeJson(p.page_id);
  }
  oss << ",\"spaceEgressPolicy\":"
      << EscapeJson(EgressPolicyToString(p.space_egress_policy))
      << ",\"pageEgressPolicyOverride\":";
  if (p.page_egress_policy_override.has_value()) {
    oss << EscapeJson(EgressPolicyToString(*p.page_egress_policy_override));
  } else {
    oss << "null";
  }
  oss << ",\"egressPolicy\":"
      << EscapeJson(EgressPolicyToString(p.effective_egress_policy))
      << ",\"writePolicy\":" << EscapeJson(WritePolicyToString(p.write_policy))
      << ",\"spaceAllowedDomains\":"
      << SerializeStringArray(p.space_allowed_domains)
      << ",\"pageAllowedDomains\":"
      << SerializeStringArray(p.page_allowed_domains)
      << ",\"globalAllowedDomains\":"
      << SerializeStringArray(p.global_allowed_domains)
      << ",\"allowedDomains\":"
      << SerializeStringArray(p.effective_allowed_domains) << "}";
  return oss.str();
}

std::string SerializeEgressPageSummary(const EgressPageSummary& s) {
  std::ostringstream oss;
  oss << "{\"spaceId\":" << EscapeJson(s.space_id)
      << ",\"pageId\":" << EscapeJson(s.page_id)
      << ",\"totalRequests\":" << s.total_requests
      << ",\"crossSiteRequests\":" << s.cross_site_requests
      << ",\"blockedRequests\":" << s.blocked_requests
      << ",\"evictedHosts\":" << s.evicted_hosts << ",\"hosts\":[";
  for (size_t i = 0; i < s.hosts.size(); ++i) {
    if (i > 0) oss << ",";
    const auto& h = s.hosts[i];
    oss << "{\"host\":" << EscapeJson(h.host)
        << ",\"registrableDomain\":" << EscapeJson(h.registrable_domain)
        << ",\"crossSite\":" << (h.cross_site ? "true" : "false")
        << ",\"totalRequests\":" << h.total_requests
        << ",\"blockedRequests\":" << h.blocked_requests
        << ",\"firstSeenMs\":" << h.first_seen_ms
        << ",\"lastSeenMs\":" << h.last_seen_ms
        << ",\"methods\":" << SerializeStringArray(h.methods)
        << ",\"kinds\":" << SerializeStringArray(h.kinds) << "}";
  }
  oss << "]}";
  return oss.str();
}

std::string SerializeEgressEvent(const EgressEventRecord& e) {
  std::ostringstream oss;
  oss << "{\"timestampMs\":" << e.timestamp_ms
      << ",\"spaceId\":" << EscapeJson(e.space_id)
      << ",\"pageId\":" << EscapeJson(e.page_id)
      << ",\"url\":" << EscapeJson(e.url)
      << ",\"host\":" << EscapeJson(e.host)
      << ",\"registrableDomain\":" << EscapeJson(e.registrable_domain)
      << ",\"method\":" << EscapeJson(e.method)
      << ",\"kind\":" << EscapeJson(EgressRequestKindToString(e.kind))
      << ",\"crossSite\":" << (e.cross_site ? "true" : "false")
      << ",\"highRisk\":" << (e.high_risk ? "true" : "false")
      << ",\"action\":" << EscapeJson(EgressActionToString(e.action))
      << ",\"egressPolicy\":" << EscapeJson(EgressPolicyToString(e.policy))
      << ",\"writePolicy\":" << EscapeJson(WritePolicyToString(e.write_policy))
      << ",\"reason\":" << EscapeJson(e.reason) << "}";
  return oss.str();
}

// Named identity profiles are unloaded after 5 minutes without an open space.
constexpr int64_t kIdleIdentityUnloadTimeoutMs = 5 * 60 * 1000;

std::string SerializeTunnel(const TunnelPolicy& t) {
  std::ostringstream oss;
  oss << "{\"scope\":" << EscapeJson(t.scope)
      << ",\"mode\":" << EscapeJson(RouteModeToString(t.mode))
      << ",\"osProxyDisabled\":" << (t.os_proxy_disabled ? "true" : "false")
      << ",\"webrtcPolicy\":" << EscapeJson(t.webrtc_policy)
      << ",\"ipv6Policy\":" << EscapeJson(t.ipv6_policy)
      << ",\"failClosed\":" << (t.fail_closed ? "true" : "false")
      << ",\"tunnelHealthy\":" << (t.tunnel_healthy ? "true" : "false")
      << "}";
  return oss.str();
}

// Extracts the numeric sequence of ids like "nav_12" so the newest pending
// request wins (std::map orders "nav_10" before "nav_2" lexicographically).
uint64_t NavRequestSequence(const std::string& request_id) {
  const size_t pos = request_id.rfind('_');
  if (pos == std::string::npos || pos + 1 >= request_id.size()) {
    return 0;
  }
  uint64_t value = 0;
  for (size_t i = pos + 1; i < request_id.size(); ++i) {
    if (!std::isdigit(static_cast<unsigned char>(request_id[i]))) {
      return 0;
    }
    value = value * 10 + static_cast<uint64_t>(request_id[i] - '0');
  }
  return value;
}

}  // namespace

RpcRouter::RpcRouter(EventCallback on_event, RuntimeMode runtime_mode)
    : on_event_(std::move(on_event)), runtime_mode_(runtime_mode) {}

void RpcRouter::SetRuntimeMode(RuntimeMode mode) {
  std::lock_guard<std::mutex> lock(mu_);
  runtime_mode_ = mode;
}

RuntimeMode RpcRouter::runtime_mode() const {
  std::lock_guard<std::mutex> lock(mu_);
  return runtime_mode_;
}

void RpcRouter::SeedPersonalCookie(const std::string& name,
                                   const std::string& value,
                                   const std::string& domain) {
  std::lock_guard<std::mutex> lock(mu_);
  // The cookie plaintext `value` is intentionally DISCARDED: the kernel only
  // keeps CookieMeta, which by design has no `value` field, so no RPC surface
  // can ever return cookie plaintext.
  (void)value;
  CookieMeta meta;
  meta.name = name;
  meta.domain = NormalizeDomain(domain);
  meta.http_only = true;
  meta.secure = true;
  state_.SeedPersonalCookieMeta(meta);
}

std::optional<uint64_t> RpcRouter::PageRecipient(const std::string& pid) const {
  auto page = state_.GetPage(pid);
  if (!page) return std::nullopt;
  if (page->assigned_agent_id.empty() && !page->released) return 0;
  for (const auto& a : state_.ListAgents()) {
    if (a.agent_id == page->assigned_agent_id && a.connection_id)
      return a.connection_id;
  }
  return std::nullopt;
}

void RpcRouter::EmitEvent(const std::string& event_name,
                          const std::string& params_json,
                          std::optional<uint64_t> target) {
  if (!on_event_ && !deliver_) return;
  std::ostringstream oss;
  oss << "{\"event\":" << EscapeJson(event_name)
      << ",\"params\":" << params_json << "}";
  if (on_event_) on_event_(oss.str());
  if (!deliver_) return;
  JsonValue params;
  if (!JsonParser(params_json).Parse(&params)) return;
  if (target) {
    deliver_(*target, oss.str());
  } else if (const auto* pid = params.Get("pageId")) {
    if (event_name == "agent.leaseReleased") return;
    if (auto owner = PageRecipient(pid->AsString())) deliver_(*owner, oss.str());
  } else if (const auto* aid = params.Get("agentId")) {
    for (const auto& a : state_.ListAgents()) {
      if (a.agent_id == aid->AsString() && a.connection_id)
        deliver_(a.connection_id, oss.str());
    }
  } else if (event_name == "takeover.changed" && params.Get("spaceId")) {
    std::set<uint64_t> targets{0};
    for (const auto& p : state_.ListPages(params.Get("spaceId")->AsString())) {
      if (auto id = PageRecipient(p.page_id)) targets.insert(*id);
    }
    for (auto id : targets) deliver_(id, oss.str());
  } else if (event_name == "network.tunnelStateChanged") {
    deliver_(0, oss.str());
  }
}

std::vector<std::string> RpcRouter::BuildReconnectReplayEvents() const {
  std::lock_guard<std::mutex> lock(mu_);
  std::vector<std::string> out;
  for (const auto& [page_id, dialog] : state_.ListOpenDialogs()) {
    if (PageRecipient(page_id) != 0) continue;
    std::ostringstream oss;
    oss << "{\"event\":\"dialog.opened\",\"params\":{"
        << "\"pageId\":" << EscapeJson(page_id)
        << ",\"type\":" << EscapeJson(dialog.type)
        << ",\"message\":" << EscapeJson(dialog.message)
        << ",\"defaultPrompt\":" << EscapeJson(dialog.default_prompt)
        << ",\"url\":" << EscapeJson(dialog.url)
        << ",\"replayed\":true}}";
    out.push_back(oss.str());
  }
  return out;
}

OpStatus RpcRouter::NotifyPopupCaptured(const std::string& source_page_id,
                                        const std::string& target_url,
                                        PageInfo* out_page) {
  PageInfo child;
  std::lock_guard<std::mutex> lock(mu_);
  {
    auto st = state_.CapturePopupPage(source_page_id, target_url, &child);
    if (!st.ok) return st;
  }
  if (out_page) *out_page = child;
  std::ostringstream oss;
  oss << "{\"pageId\":" << EscapeJson(child.page_id)
      << ",\"spaceId\":" << EscapeJson(child.space_id)
      << ",\"url\":" << EscapeJson(child.url)
      << ",\"openerPageId\":" << EscapeJson(source_page_id)
      << ",\"capturedFromPopup\":true}";
  EmitEvent("page.created", oss.str());
  return OpStatus::Ok();
}

OpStatus RpcRouter::NotifyDialogOpened(const std::string& page_id,
                                       OpenDialog dialog) {
  std::lock_guard<std::mutex> lock(mu_);
  {
    auto st = state_.RecordDialogOpened(page_id, dialog);
    if (!st.ok) return st;
  }
  std::ostringstream oss;
  oss << "{\"pageId\":" << EscapeJson(page_id)
      << ",\"type\":" << EscapeJson(dialog.type)
      << ",\"message\":" << EscapeJson(dialog.message)
      << ",\"defaultPrompt\":" << EscapeJson(dialog.default_prompt)
      << ",\"url\":" << EscapeJson(dialog.url) << "}";
  EmitEvent("dialog.opened", oss.str());
  return OpStatus::Ok();
}

OpStatus RpcRouter::NotifyTunnelHealth(const std::string& scope, bool healthy) {
  bool blocked = false;
  {
    std::lock_guard<std::mutex> lock(mu_);
    auto st = state_.SetTunnelHealth(scope, healthy);
    if (!st.ok) return st;
    auto list = state_.GetTunnelStatuses(scope);
    if (!list.empty()) {
      blocked = list[0].mode == RouteMode::kStrictTunnel &&
                list[0].fail_closed && !healthy;
    }
  }
  std::ostringstream oss;
  oss << "{\"scope\":" << EscapeJson(scope)
      << ",\"tunnelHealthy\":" << (healthy ? "true" : "false")
      << ",\"blockedByFailClosed\":" << (blocked ? "true" : "false") << "}";
  EmitEvent("network.tunnelStateChanged", oss.str());
  return OpStatus::Ok();
}

void RpcRouter::SetViewMountAvailable(bool available) {
  std::lock_guard<std::mutex> lock(mu_);
  state_.set_view_mount_available(available);
}

bool RpcRouter::view_mount_available() const {
  std::lock_guard<std::mutex> lock(mu_);
  return state_.view_mount_available();
}

OpStatus RpcRouter::NotifyViewWindowClosed(const std::string& page_id) {
  ControlState next = ControlState::kAgentRunning;
  std::string space_id;
  std::lock_guard<std::mutex> lock(mu_);
  {
    auto st = state_.NotifyViewWindowClosed(page_id, &next, &space_id);
    if (!st.ok) return st;
  }
  std::ostringstream oss;
  oss << "{\"spaceId\":" << EscapeJson(space_id)
      << ",\"pageId\":" << EscapeJson(page_id)
      << ",\"controlState\":" << EscapeJson(ControlStateToString(next))
      << ",\"reason\":\"view_closed_by_user\"}";
  EmitEvent("takeover.changed", oss.str());
  return OpStatus::Ok();
}

void RpcRouter::OnClientDisconnected(uint64_t connection_id) {
  std::string agent_id;
  std::vector<std::string> released;
  std::lock_guard<std::mutex> lock(mu_);
  {
    latched_agent_conns_.erase(connection_id);
    released = state_.OnConnectionDisconnected(connection_id, &agent_id);
  }
  if (!agent_id.empty()) {
    for (const auto& pid : released) {
      EmitEvent("agent.leaseReleased",
                "{\"agentId\":" + EscapeJson(agent_id) +
                    ",\"pageId\":" + EscapeJson(pid) +
                    ",\"reason\":\"client_disconnected\"}");
    }
    EmitEvent("agent.updated",
              "{\"agentId\":" + EscapeJson(agent_id) +
                  ",\"event\":\"disconnected\"}");
  }
}

void RpcRouter::SweepExpiredLeases() {
  std::vector<std::pair<std::string, std::string>> released;
  std::lock_guard<std::mutex> lock(mu_);
  {
    released = state_.SweepExpiredAgents(NowMs(), true);
  }
  for (const auto& [aid, pid] : released) {
    EmitEvent("agent.leaseReleased",
              "{\"agentId\":" + EscapeJson(aid) +
                  ",\"pageId\":" + EscapeJson(pid) +
                  ",\"reason\":\"lease_expired\"}");
  }
}

std::string RpcRouter::HandleRequestJson(const std::string& request_json) {
  return HandleClientRequestJson(0, 0, request_json);
}

std::string RpcRouter::HandleClientRequestJson(
    uint64_t connection_id,
    int32_t peer_pid,
    const std::string& request_json) {
  JsonValue root;
  if (!JsonParser(request_json).Parse(&root) || !root.IsObject()) {
    return MakeErrorReply(0, "ERR_INVALID_PARAMS", "Malformed JSON request");
  }

  const int64_t id = root.Get("id") ? root.Get("id")->AsInt(0) : 0;
  const JsonValue* method_val = root.Get("method");
  if (!method_val || !method_val->IsString()) {
    return MakeErrorReply(id, "ERR_INVALID_PARAMS", "Missing method");
  }
  const std::string method = method_val->AsString();
  const JsonValue empty_obj{JsonObject{}};
  const JsonValue& params =
      (root.Get("params") && root.Get("params")->IsObject())
          ? *root.Get("params")
          : empty_obj;

  std::optional<uint64_t> previous;
  std::string pending_event_name;
  std::string pending_event_params;
  // Additional events emitted after the primary pending event, in order.
  std::vector<std::pair<std::string, std::string>> extra_events;
  std::string reply;
  const int64_t now_ms = NowMs();

  {
    std::lock_guard<std::mutex> lock(mu_);
    state_.SweepExpiredAgents(now_ms, true);
    // Named identity profiles stay loaded while idle so reopening a space is
    // instant; they are unloaded after the idle timeout (cookies persist).
    state_.UnloadIdleIdentities(now_ms, kIdleIdentityUnloadTimeoutMs);

    std::string caller_agent_id;
    const bool is_latched_agent =
        connection_id != 0 && latched_agent_conns_.contains(connection_id);
    if (auto sess = state_.FindAgentByConnection(connection_id); sess.has_value()) {
      caller_agent_id = sess->agent_id;
      state_.HeartbeatAgent(caller_agent_id, now_ms);
    } else if (!is_latched_agent) {
      if (const auto* aid_p = params.Get("callerAgentId");
          aid_p && aid_p->IsString() && !aid_p->AsString().empty()) {
        caller_agent_id = aid_p->AsString();
        state_.HeartbeatAgent(caller_agent_id, now_ms);
      }
    }
    // Security invariant: a UDS connection that registered as an AI Agent is
    // permanently latched as non-host and can NEVER elevate via `fromHost: true`.
    const bool explicit_host =
        !is_latched_agent && params.Get("fromHost") &&
        params.Get("fromHost")->AsBool(false);
    const bool caller_marked_agent =
        params.Get("callerRole") &&
        params.Get("callerRole")->AsString() == "agent";
    const bool is_host =
        explicit_host && !caller_marked_agent && caller_agent_id.empty();
    const bool is_host_or_legacy =
        is_host || (!is_latched_agent && !caller_marked_agent &&
                    caller_agent_id.empty());

    if (method == "agent.capabilities") {
      const bool is_daemon = (runtime_mode_ == RuntimeMode::kDaemon);
      const bool view_mount_ok = state_.view_mount_available();
      std::ostringstream oss;
      oss << "{\"protocolVersion\":\"0.1.0\","
          << "\"chromiumVersion\":\"158.0.8127.36-cpp-core\","
          << "\"runtimeMode\":" << (is_daemon ? "\"daemon\"" : "\"desktop\"")
          << ",\"windowShownByDefault\":" << (is_daemon ? "false" : "true")
          << ",\"viewMountAvailable\":" << (view_mount_ok ? "true" : "false")
          << ",\"features\":[\"dual-mode-auth\",\"detached-agent-space\","
          << (view_mount_ok ? "\"hot-view-mount\"," : "")
          << "\"non-blocking-dialogs\","
          << "\"independent-vpn-tunnel\",\"ipv6-optimization\",\"webmcp-ready\","
          << "\"windowless-daemon\",\"credential-payment-guard\","
          << "\"multi-agent-waiting-room\",\"exclusive-page-lease\",\"owner-only-page-events\","
          << "\"persistent-ai-page-pool\",\"cross-domain-host-approval\","
          << "\"global-allowed-domains\",\"takeover-approve-pending-navigation\","
          << "\"egress-domain-audit-guard\",\"space-write-policy\","
          << "\"account-sensitive-guard\",\"builtin-readonly-snapshot\","
          << "\"named-identity-profile\",\"scoped-cookie-projection\","
          << "\"cookie-auth-status\",\"request-login-handoff\"],"
          << "\"authModes\":[\"shared\",\"private\"],"
          << "\"supportedAuthModes\":[\"shared\",\"private\",\"scoped\",\"identity\"],"
          << "\"egressPolicies\":[\"audit\",\"enforce_exfil\",\"enforce_strict\"],"
          << "\"writePolicies\":[\"read_only\",\"confirm\",\"full\"],"
          << "\"networkPolicies\":[\"strict_tunnel\",\"direct_only\",\"custom\"]}";
      reply = MakeOkReply(id, oss.str());
    } else if (method == "agent.register") {
      std::string name = params.Get("agentName")
                             ? params.Get("agentName")->AsString()
                             : "";
      std::string client_type = params.Get("clientType")
                                    ? params.Get("clientType")->AsString("mcp")
                                    : "mcp";
      int64_t ttl = params.Get("leaseTtlMs")
                        ? params.Get("leaseTtlMs")->AsInt(30000)
                        : 30000;
      std::string pref_id = params.Get("agentId")
                                ? params.Get("agentId")->AsString()
                                : "";
      int32_t eff_pid =
          peer_pid > 0 ? peer_pid
                       : static_cast<int32_t>(params.Get("peerPid")
                                                  ? params.Get("peerPid")->AsInt(0)
                                                  : 0);
      if (connection_id != 0) {
        latched_agent_conns_.insert(connection_id);
        if (mark_agent_) mark_agent_(connection_id);
      }
      AgentSession sess = state_.RegisterAgent(name, client_type, connection_id,
                                               eff_pid, now_ms, ttl, pref_id);
      reply = MakeOkReply(id, SerializeAgent(sess));
      pending_event_name = "agent.updated";
      pending_event_params = SerializeAgent(sess);
    } else if (method == "agent.heartbeat") {
      std::string req_aid =
          params.Get("agentId") && params.Get("agentId")->IsString()
              ? params.Get("agentId")->AsString()
              : "";
      if (is_latched_agent && !req_aid.empty() && req_aid != caller_agent_id) {
        reply = MakeErrorReply(
            id, "ERR_HOST_ONLY_METHOD",
            "AI agent cannot send heartbeat on behalf of another agent");
      } else {
        std::string aid = !req_aid.empty() ? req_aid : caller_agent_id;
        AgentSession sess;
        auto st = state_.HeartbeatAgent(aid, now_ms, &sess);
        if (!st.ok) {
          reply = MakeErrorReply(id, st.error_code, st.message);
        } else {
          reply = MakeOkReply(id, SerializeAgent(sess));
        }
      }
    } else if (method == "agent.unregister") {
      std::string req_aid =
          params.Get("agentId") && params.Get("agentId")->IsString()
              ? params.Get("agentId")->AsString()
              : "";
      if (is_latched_agent && !req_aid.empty() && req_aid != caller_agent_id) {
        reply = MakeErrorReply(
            id, "ERR_HOST_ONLY_METHOD",
            "Only the host can forcibly unregister another AI agent");
      } else {
        std::string aid = !req_aid.empty() ? req_aid : caller_agent_id;
        std::vector<std::string> released;
        auto st = state_.UnregisterAgent(aid, &released);
        if (!st.ok) {
          reply = MakeErrorReply(id, st.error_code, st.message);
        } else {
          reply = MakeOkReply(
              id, "{\"unregistered\":true,\"agentId\":" + EscapeJson(aid) +
                      ",\"releasedPages\":" + SerializeStringArray(released) + "}");
          pending_event_name = "agent.updated";
          pending_event_params =
              "{\"agentId\":" + EscapeJson(aid) + ",\"event\":\"unregistered\"}";
        }
      }
    } else if (method == "agent.list") {
      auto agents = state_.ListAgents();
      std::ostringstream oss;
      oss << "{\"agents\":[";
      bool first = true;
      size_t waiting_count = 0;
      for (const auto& a : agents) {
        if (a.state == "waiting") ++waiting_count;
        if (!is_host && (!caller_agent_id.empty() || is_latched_agent) &&
            a.agent_id != caller_agent_id) {
          continue;
        }
        if (!first) oss << ",";
        first = false;
        oss << SerializeAgent(a);
      }
      oss << "],\"waitingCount\":" << waiting_count
          << ",\"totalCount\":" << agents.size() << "}";
      reply = MakeOkReply(id, oss.str());
    } else if (method == "page.assign") {
      if (!is_host_or_legacy) {
        reply = MakeErrorReply(
            id, "ERR_HOST_ONLY_METHOD",
            "page.assign is restricted to the host (AI agents cannot self-assign or steal pages)");
      } else {
        std::string pid = params.Get("pageId") ? params.Get("pageId")->AsString() : "";
        std::string aid = params.Get("agentId") ? params.Get("agentId")->AsString() : "";
        std::optional<bool> persist;
        if (const auto* p = params.Get("persistent"); p && p->IsBool()) {
          persist = p->AsBool();
        }
        std::optional<bool> auto_c;
        if (const auto* ac = params.Get("autoClaim"); ac && ac->IsBool()) {
          auto_c = ac->AsBool();
        }
        auto extra_domains = ExtractStringArray(params.Get("allowedDomains"));
        PageInfo page;
        const auto old = PageRecipient(pid);
        auto st = state_.AssignPage(pid, aid, persist, auto_c, extra_domains, &page);
        if (!st.ok) {
          reply = MakeErrorReply(id, st.error_code, st.message);
        } else {
          reply = MakeOkReply(id, SerializePage(page));
          if (old && *old && old != PageRecipient(pid)) {
            EmitEvent("agent.leaseReleased", "{\"pageId\":" + EscapeJson(pid) +
                      ",\"reason\":\"reassigned\"}", old);
          }
          pending_event_name = "agent.updated";
          pending_event_params =
              "{\"event\":\"page_assigned\",\"pageId\":" + EscapeJson(page.page_id) +
              ",\"agentId\":" + EscapeJson(page.assigned_agent_id) + "}";
        }
      }
    } else if (method == "page.release") {
      std::string pid = params.Get("pageId") ? params.Get("pageId")->AsString() : "";
      std::optional<bool> keep_persist;
      if (const auto* kp = params.Get("keepPersistent"); kp && kp->IsBool()) {
        keep_persist = kp->AsBool();
      }
      PageInfo page;
      previous = PageRecipient(pid);
      auto st = state_.ReleasePage(pid, caller_agent_id, is_host, keep_persist, &page);
      if (!st.ok) {
        reply = MakeErrorReply(id, st.error_code, st.message);
      } else {
        reply = MakeOkReply(id, SerializePage(page));
        pending_event_name = "agent.leaseReleased";
        pending_event_params =
            "{\"pageId\":" + EscapeJson(page.page_id) +
            ",\"reason\":" + EscapeJson(is_host ? "host_reclaimed" : "agent_released") + "}";
      }
    } else if (method == "page.setPersistent") {
      if (!is_host_or_legacy) {
        reply = MakeErrorReply(
            id, "ERR_HOST_ONLY_METHOD",
            "page.setPersistent is restricted to the host");
      } else {
        std::string pid = params.Get("pageId") ? params.Get("pageId")->AsString() : "";
        bool persist = params.Get("persistent") ? params.Get("persistent")->AsBool(true) : true;
        bool auto_c = params.Get("autoClaim") ? params.Get("autoClaim")->AsBool(true) : true;
        auto extra_domains = ExtractStringArray(params.Get("allowedDomains"));
        PageInfo page;
        auto st = state_.SetPagePersistent(pid, persist, auto_c, extra_domains, &page);
        if (!st.ok) {
          reply = MakeErrorReply(id, st.error_code, st.message);
        } else {
          reply = MakeOkReply(id, SerializePage(page));
        }
      }
    } else if (method == "page.claim") {
      std::string aid =
          !is_latched_agent && params.Get("agentId") &&
                  params.Get("agentId")->IsString()
              ? params.Get("agentId")->AsString()
              : caller_agent_id;
      std::optional<std::string> pref_pid;
      if (const auto* p = params.Get("pageId"); p && p->IsString() && !p->AsString().empty()) {
        pref_pid = p->AsString();
      }
      PageInfo page;
      bool assigned = false;
      auto st = state_.ClaimPage(aid, pref_pid, &page, &assigned);
      if (!st.ok) {
        reply = MakeErrorReply(id, st.error_code, st.message);
      } else if (assigned) {
        reply = MakeOkReply(
            id, "{\"assigned\":true,\"waiting\":false,\"page\":" +
                    SerializePage(page) + "}");
      } else {
        reply = MakeOkReply(
            id, "{\"assigned\":false,\"waiting\":true,\"agentId\":" +
                    EscapeJson(aid) +
                    ",\"message\":\"Agent is in the Waiting Room; please assign a tab from the Gador toolbar or Settings -> AI\"}");
      }
    } else if (method == "page.listPendingNavigations") {
      auto reqs = state_.ListPendingNavigations();
      std::ostringstream oss;
      oss << "{\"requests\":[";
      bool first = true;
      for (const auto& r : reqs) {
        if (!is_host && !caller_agent_id.empty() && r.agent_id != caller_agent_id) {
          continue;
        }
        if (!first) oss << ",";
        first = false;
        oss << SerializePendingNav(r);
      }
      oss << "]}";
      reply = MakeOkReply(id, oss.str());
    } else if (method == "page.approveNavigation") {
      if (!is_host_or_legacy) {
        reply = MakeErrorReply(
            id, "ERR_HOST_ONLY_METHOD",
            "page.approveNavigation is restricted to the host (AI agents cannot self-approve cross-domain jumps)");
      } else {
        std::string req_id =
            params.Get("requestId") ? params.Get("requestId")->AsString() : "";
        std::string decision =
            params.Get("decision") ? params.Get("decision")->AsString("allow_once")
                                   : "allow_once";
        const bool persist_global =
            params.Get("persistGlobal")
                ? params.Get("persistGlobal")->AsBool(false)
                : false;
        PendingNavigationApproval resolved;
        auto st = state_.ResolveNavigationApproval(req_id, decision, &resolved,
                                                   persist_global);
        if (!st.ok) {
          reply = MakeErrorReply(id, st.error_code, st.message);
        } else {
          reply = MakeOkReply(
              id, "{\"resolved\":true,\"decision\":" + EscapeJson(decision) +
                      ",\"persistGlobal\":" +
                      (persist_global ? "true" : "false") +
                      ",\"request\":" + SerializePendingNav(resolved) + "}");
          pending_event_name = "navigation.approvalResolved";
          pending_event_params =
              "{\"requestId\":" + EscapeJson(req_id) +
              ",\"decision\":" + EscapeJson(decision) +
              ",\"pageId\":" + EscapeJson(resolved.page_id) + "}";
        }
      }
    } else if (method == "navigation.getAllowedDomains") {
      if (!is_host) {
        reply = MakeErrorReply(
            id, "ERR_HOST_ONLY_METHOD",
            "navigation.getAllowedDomains is restricted to the host");
      } else {
        reply = MakeOkReply(
            id, "{\"domains\":" +
                    SerializeStringArray(state_.GetGlobalAllowedDomains()) +
                    "}");
      }
    } else if (method == "navigation.addAllowedDomain") {
      if (!is_host) {
        reply = MakeErrorReply(
            id, "ERR_HOST_ONLY_METHOD",
            "navigation.addAllowedDomain is restricted to the host (AI agents cannot widen their own domain scope)");
      } else {
        const JsonValue* domain_val = params.Get("domain");
        if (!domain_val || !domain_val->IsString() ||
            domain_val->AsString().empty()) {
          reply = MakeErrorReply(id, "ERR_INVALID_PARAMS",
                                 "domain is required");
        } else {
          std::string normalized;
          bool was_added = false;
          auto st = state_.AddGlobalAllowedDomain(domain_val->AsString(),
                                                  &normalized, &was_added);
          if (!st.ok) {
            reply = MakeErrorReply(id, st.error_code, st.message);
          } else {
            reply = MakeOkReply(
                id, "{\"added\":" +
                        std::string(was_added ? "true" : "false") +
                        ",\"domain\":" + EscapeJson(normalized) +
                        ",\"domains\":" +
                        SerializeStringArray(state_.GetGlobalAllowedDomains()) +
                        "}");
          }
        }
      }
    } else if (method == "navigation.removeAllowedDomain") {
      if (!is_host) {
        reply = MakeErrorReply(
            id, "ERR_HOST_ONLY_METHOD",
            "navigation.removeAllowedDomain is restricted to the host");
      } else {
        const JsonValue* domain_val = params.Get("domain");
        if (!domain_val || !domain_val->IsString() ||
            domain_val->AsString().empty()) {
          reply = MakeErrorReply(id, "ERR_INVALID_PARAMS",
                                 "domain is required");
        } else {
          bool removed = false;
          auto st = state_.RemoveGlobalAllowedDomain(domain_val->AsString(),
                                                     &removed);
          if (!st.ok) {
            reply = MakeErrorReply(id, st.error_code, st.message);
          } else {
            reply = MakeOkReply(
                id, "{\"domains\":" +
                        SerializeStringArray(state_.GetGlobalAllowedDomains()) +
                        ",\"removed\":" + (removed ? "true" : "false") + "}");
          }
        }
      }
    } else if (method == "navigation.setAllowedDomains") {
      if (!is_host) {
        reply = MakeErrorReply(
            id, "ERR_HOST_ONLY_METHOD",
            "navigation.setAllowedDomains is restricted to the host");
      } else {
        const JsonValue* domains_val = params.Get("domains");
        if (!domains_val || !domains_val->IsArray()) {
          reply = MakeErrorReply(id, "ERR_INVALID_PARAMS",
                                 "domains must be an array of strings");
        } else {
          auto st =
              state_.SetGlobalAllowedDomains(ExtractStringArray(domains_val));
          if (!st.ok) {
            reply = MakeErrorReply(id, st.error_code, st.message);
          } else {
            reply = MakeOkReply(
                id, "{\"domains\":" +
                        SerializeStringArray(state_.GetGlobalAllowedDomains()) +
                        "}");
          }
        }
      }
    } else if (method == "space.create") {
      const auto* am = params.Get("authMode");
      const bool has_auth_mode = am != nullptr && am->IsString();
      const std::string identity =
          (params.Get("identity") && params.Get("identity")->IsString())
              ? params.Get("identity")->AsString()
              : "";
      if (!has_auth_mode && identity.empty()) {
        reply = MakeErrorReply(
            id, "ERR_INVALID_PARAMS",
            "authMode must be shared, private, scoped, or identity");
      } else {
        CreateSpaceOptions opts;
        bool mode_valid = true;
        std::string am_str;
        if (has_auth_mode) {
          am_str = am->AsString();
          if (am_str == "shared") {
            opts.auth_mode = AuthMode::kShared;
          } else if (am_str == "private") {
            opts.auth_mode = AuthMode::kPrivate;
          } else if (am_str == "scoped") {
            opts.auth_mode = AuthMode::kScoped;
          } else if (am_str == "identity") {
            opts.auth_mode = AuthMode::kIdentity;
          } else {
            mode_valid = false;
          }
        } else {
          // authMode omitted + identity present -> named identity profile.
          opts.auth_mode = AuthMode::kIdentity;
        }

        // An explicitly provided authMode other than "identity" must NEVER be
        // silently overridden by a named identity (matches mock-kernel-server).
        if (!mode_valid) {
          reply = MakeErrorReply(
              id, "ERR_INVALID_PARAMS",
              "authMode must be shared, private, scoped, or identity");
        } else if (has_auth_mode && !identity.empty() && am_str != "identity") {
          reply = MakeErrorReply(
              id, "ERR_INVALID_PARAMS",
              "identity requires authMode=identity (or omit authMode)");
        } else {
          opts.name =
              params.Get("name") ? params.Get("name")->AsString() : "";
          opts.identity = identity;
          opts.inherit_domains = ExtractStringArray(params.Get("inheritDomains"));
          opts.write_back = params.Get("writeBack")
                                ? params.Get("writeBack")->AsBool(false)
                                : false;
          if (const auto* v = params.Get("viewport"); v && v->IsObject()) {
            opts.default_viewport.width = static_cast<int>(
                v->Get("width") ? v->Get("width")->AsInt(1280) : 1280);
            opts.default_viewport.height = static_cast<int>(
                v->Get("height") ? v->Get("height")->AsInt(800) : 800);
          }
          SpaceInfo info;
          auto st = state_.CreateSpaceWithOptions(opts, &info);
          if (!st.ok) {
            reply = MakeErrorReply(id, st.error_code, st.message);
          } else {
            reply = MakeOkReply(id, SerializeSpace(info));
          }
        }
      }
    } else if (method == "space.list") {
      const auto domains = ExtractStringArray(params.Get("domains"));
      const auto auth_hints = ExtractAuthHints(params.Get("authHints"));
      std::ostringstream oss;
      oss << "{\"spaces\":[";
      auto spaces = state_.ListSpaces();
      for (size_t i = 0; i < spaces.size(); ++i) {
        if (i > 0) oss << ",";
        std::string auth_summary;
        if (!domains.empty()) {
          std::vector<DomainAuthStatus> results;
          if (state_.EvaluateSpaceAuthStatus(spaces[i].space_id, domains,
                                            auth_hints, &results)
                  .ok) {
            auth_summary = SerializeAuthSummary(results);
          }
        }
        oss << SerializeSpace(spaces[i], auth_summary);
      }
      oss << "]}";
      reply = MakeOkReply(id, oss.str());
    } else if (method == "space.authStatus") {
      const std::string sid =
          params.Get("spaceId") ? params.Get("spaceId")->AsString() : "";
      const JsonValue* domains_val = params.Get("domains");
      if (domains_val == nullptr || !domains_val->IsArray()) {
        reply = MakeErrorReply(id, "ERR_INVALID_PARAMS",
                               "domains must be an array of strings");
      } else {
        const auto domains = ExtractStringArray(domains_val);
        if (domains.empty()) {
          reply = MakeErrorReply(id, "ERR_INVALID_PARAMS",
                                 "domains must be a non-empty array of strings");
        } else {
          const auto auth_hints = ExtractAuthHints(params.Get("authHints"));
          std::vector<DomainAuthStatus> results;
          auto st = state_.EvaluateSpaceAuthStatus(sid, domains, auth_hints,
                                                   &results);
          if (!st.ok) {
            reply = MakeErrorReply(id, st.error_code, st.message);
          } else {
            // Cookie metadata only: no cookie plaintext is ever serialized.
            std::ostringstream oss;
            oss << "{\"spaceId\":" << EscapeJson(sid) << ",\"domains\":[";
            for (size_t i = 0; i < results.size(); ++i) {
              if (i > 0) oss << ",";
              oss << SerializeDomainAuthStatus(results[i]);
            }
            oss << "]}";
            reply = MakeOkReply(id, oss.str());
          }
        }
      }
    } else if (method == "space.requestLogin") {
      const std::string sid =
          params.Get("spaceId") ? params.Get("spaceId")->AsString() : "";
      const std::string domain =
          params.Get("domain") ? params.Get("domain")->AsString() : "";
      const std::string login_url =
          (params.Get("loginUrl") && params.Get("loginUrl")->IsString())
              ? params.Get("loginUrl")->AsString()
              : "";
      const auto auth_hints = ExtractAuthHints(params.Get("authHints"));
      // Guard the double -> int64_t cast: NaN / +-inf / huge values would be
      // undefined behavior, so clamp in double space first.
      const double raw_stable_ms =
          params.Get("stableMs") ? params.Get("stableMs")->AsNumber(1500.0)
                                 : 1500.0;
      const int64_t stable_ms = static_cast<int64_t>(std::clamp(
          std::isfinite(raw_stable_ms) ? raw_stable_ms : 1500.0, 0.0,
          static_cast<double>(kMaxLoginStableMs)));

      PageInfo page;
      std::string effective_url;
      auto st = state_.RequestLogin(sid, domain, login_url, auth_hints,
                                    stable_ms, &page, &effective_url);
      if (!st.ok) {
        reply = MakeErrorReply(id, st.error_code, st.message);
      } else {
        std::ostringstream oss;
        oss << "{\"ok\":true,\"spaceId\":" << EscapeJson(sid)
            << ",\"pageId\":" << EscapeJson(page.page_id)
            << ",\"domain\":" << EscapeJson(NormalizeDomain(domain))
            << ",\"loginUrl\":" << EscapeJson(effective_url)
            << ",\"controlState\":\"USER_ACTIVE\""
            << ",\"viewMounted\":" << (page.view_mounted ? "true" : "false")
            << "}";
        reply = MakeOkReply(id, oss.str());
        extra_events.emplace_back(
            "page.created",
            "{\"pageId\":" + EscapeJson(page.page_id) +
                ",\"spaceId\":" + EscapeJson(page.space_id) +
                ",\"url\":" + EscapeJson(page.url) +
                ",\"capturedFromPopup\":false}");
        extra_events.emplace_back(
            "takeover.changed",
            "{\"spaceId\":" + EscapeJson(sid) +
                ",\"pageId\":" + EscapeJson(page.page_id) +
                ",\"reason\":\"request_login\",\"controlState\":\"USER_ACTIVE\"}");
      }
    } else if (method == "space.completeLogin") {
      // Security invariant: an AI agent must NEVER be able to hand a human
      // takeover back by itself (USER_ACTIVE bypass).
      if (!is_host_or_legacy) {
        reply = MakeErrorReply(
            id, "ERR_HOST_ONLY_METHOD",
            "space.completeLogin is restricted to the host (AI agents cannot release a human takeover)");
      } else {
        const std::string sid =
            params.Get("spaceId") ? params.Get("spaceId")->AsString() : "";
        const std::string trigger =
            (params.Get("trigger") && params.Get("trigger")->IsString() &&
             !params.Get("trigger")->AsString().empty())
                ? params.Get("trigger")->AsString()
                : "manual";
        auto space = state_.GetSpace(sid);
        if (!space.has_value()) {
          reply = MakeErrorReply(id, "ERR_SPACE_NOT_FOUND", "Space not found");
        } else {
          LoginSession completed;
          auto st = state_.CompleteLogin(sid, trigger, &completed);
          if (st.ok) {
            reply = MakeOkReply(
                id, "{\"ok\":true,\"spaceId\":" + EscapeJson(sid) +
                        ",\"controlState\":\"AGENT_RUNNING\",\"trigger\":" +
                        EscapeJson(trigger) + "}");
            extra_events.emplace_back(
                "takeover.changed",
                "{\"spaceId\":" + EscapeJson(sid) +
                    ",\"pageId\":" + EscapeJson(completed.page_id) +
                    ",\"reason\":" + EscapeJson(trigger) +
                    ",\"controlState\":\"AGENT_RUNNING\"}");
            extra_events.emplace_back(
                "space.loginCompleted",
                "{\"spaceId\":" + EscapeJson(sid) +
                    ",\"pageId\":" + EscapeJson(completed.page_id) +
                    ",\"domain\":" + EscapeJson(completed.domain) +
                    ",\"trigger\":" + EscapeJson(trigger) +
                    ",\"controlState\":\"AGENT_RUNNING\"}");
          } else if (st.error_code == "ERR_NO_ACTIVE_LOGIN" &&
                     space->control_state == ControlState::kUserActive) {
            // A human takeover that did NOT originate from a login handoff
            // must never be released through space.completeLogin: only
            // takeover.release may end it.
            reply = MakeErrorReply(
                id, "ERR_NO_ACTIVE_LOGIN",
                "No active login session; refusing to release a non-login USER_ACTIVE takeover (use takeover.release)");
          } else if (st.error_code == "ERR_NO_ACTIVE_LOGIN") {
            // Nothing to hand back: idempotent success, no spurious events.
            reply = MakeOkReply(
                id, "{\"ok\":true,\"spaceId\":" + EscapeJson(sid) +
                        ",\"controlState\":\"AGENT_RUNNING\",\"trigger\":" +
                        EscapeJson(trigger) + "}");
          } else {
            reply = MakeErrorReply(id, st.error_code, st.message);
          }
        }
      }
    } else if (method == "space.close") {
      std::string sid =
          params.Get("spaceId") ? params.Get("spaceId")->AsString() : "";
      std::map<std::string, uint64_t> recipients;
      for (const auto& page : state_.ListPages(sid)) {
        if (auto target = PageRecipient(page.page_id)) recipients.emplace(page.page_id, *target);
      }
      auto st = state_.CloseSpace(sid, nullptr, now_ms);
      if (st.ok) {
        for (const auto& [pid, target] : recipients)
          EmitEvent("page.closed", "{\"pageId\":" + EscapeJson(pid) + "}", target);
      }
      if (!st.ok) {
        reply = MakeErrorReply(id, st.error_code, st.message);
      } else {
        reply = MakeOkReply(id, "{\"closed\":true}");
      }
    } else if (method == "page.open") {
      std::string sid =
          params.Get("spaceId") ? params.Get("spaceId")->AsString() : "";
      std::string url =
          params.Get("url") ? params.Get("url")->AsString() : "about:blank";
      std::optional<Viewport> vp;
      if (const auto* v = params.Get("viewport"); v && v->IsObject()) {
        vp = Viewport{
            static_cast<int>(v->Get("width") ? v->Get("width")->AsInt(0) : 0),
            static_cast<int>(v->Get("height") ? v->Get("height")->AsInt(0) : 0)};
      }
      PageInfo page;
      auto st = state_.OpenPage(sid, url, vp, &page, caller_agent_id);
      if (!st.ok) {
        reply = MakeErrorReply(id, st.error_code, st.message);
      } else {
        reply = MakeOkReply(id, SerializePage(page));
        pending_event_name = "page.created";
        pending_event_params =
            "{\"pageId\":" + EscapeJson(page.page_id) +
            ",\"spaceId\":" + EscapeJson(page.space_id) +
            ",\"url\":" + EscapeJson(page.url) +
            ",\"capturedFromPopup\":false}";
      }
    } else if (method == "page.list") {
      std::optional<std::string> sid;
      if (const auto* s = params.Get("spaceId"); s && s->IsString()) {
        sid = s->AsString();
      }
      auto pages = state_.ListPagesForCaller(sid, caller_agent_id, is_host);
      std::ostringstream oss;
      oss << "{\"pages\":[";
      for (size_t i = 0; i < pages.size(); ++i) {
        if (i > 0) oss << ",";
        oss << SerializePage(pages[i]);
      }
      oss << "]}";
      reply = MakeOkReply(id, oss.str());
    } else if (method == "page.close") {
      std::string pid =
          params.Get("pageId") ? params.Get("pageId")->AsString() : "";
      previous = PageRecipient(pid);
      auto st = state_.ClosePage(pid, caller_agent_id, is_host);
      if (!st.ok) {
        reply = MakeErrorReply(id, st.error_code, st.message);
      } else {
        pending_event_name = "page.closed";
        pending_event_params = "{\"pageId\":" + EscapeJson(pid) + "}";
        reply = MakeOkReply(id, "{\"closed\":true}");
      }
    } else if (method == "page.attachView") {
      std::string pid =
          params.Get("pageId") ? params.Get("pageId")->AsString() : "";
      bool interactive =
          params.Get("interactive") ? params.Get("interactive")->AsBool(false) : false;
      PageInfo page;
      ControlState cstate = ControlState::kAgentRunning;
      auto st = state_.AttachView(pid, interactive, &page, &cstate);
      if (!st.ok) {
        reply = MakeErrorReply(id, st.error_code, st.message);
      } else {
        std::ostringstream oss;
        oss << "{\"pageId\":" << EscapeJson(page.page_id)
            << ",\"viewAttached\":true"
            << ",\"viewMounted\":" << (page.view_mounted ? "true" : "false")
            << ",\"controlState\":" << EscapeJson(ControlStateToString(cstate))
            << ",\"mountCount\":" << page.mount_count << "}";
        reply = MakeOkReply(id, oss.str());
      }
    } else if (method == "page.detachView") {
      std::string pid =
          params.Get("pageId") ? params.Get("pageId")->AsString() : "";
      PageInfo page;
      ControlState cstate = ControlState::kAgentRunning;
      auto st = state_.DetachView(pid, &page, &cstate);
      if (!st.ok) {
        reply = MakeErrorReply(id, st.error_code, st.message);
      } else {
        std::ostringstream oss;
        oss << "{\"pageId\":" << EscapeJson(page.page_id)
            << ",\"viewAttached\":false"
            << ",\"viewMounted\":false"
            << ",\"controlState\":" << EscapeJson(ControlStateToString(cstate))
            << "}";
        reply = MakeOkReply(id, oss.str());
      }
    } else if (method == "takeover.request") {
      std::string sid =
          params.Get("spaceId") ? params.Get("spaceId")->AsString() : "";
      std::optional<std::string> pid;
      if (const auto* p = params.Get("pageId"); p && p->IsString() && !p->AsString().empty()) {
        pid = p->AsString();
      }
      const bool approve_pending =
          params.Get("approvePendingNavigation")
              ? params.Get("approvePendingNavigation")->AsBool(false)
              : false;
      const std::string req_id =
          params.Get("requestId") ? params.Get("requestId")->AsString() : "";

      // Strict host gate: only a genuine host connection may approve a pending
      // cross-domain navigation while taking over. A rejected caller must not
      // change control_state and must not resolve any pending request.
      if (approve_pending && !is_host) {
        reply = MakeErrorReply(
            id, "ERR_HOST_ONLY_METHOD",
            "takeover.request with approvePendingNavigation is restricted to "
            "the host (AI agents cannot approve their own cross-domain "
            "navigation)");
      } else {
        // When an explicit requestId is provided, verify it belongs to the
        // target space (and target page, if specified) before mutating state.
        bool request_scope_ok = true;
        if (approve_pending && !req_id.empty()) {
          for (const auto& req : state_.ListPendingNavigations()) {
            if (req.request_id == req_id) {
              if (pid.has_value() && !pid->empty() && req.page_id != *pid) {
                request_scope_ok = false;
              } else {
                auto owner = state_.GetPage(req.page_id);
                if (!owner.has_value() || owner->space_id != sid) {
                  request_scope_ok = false;
                }
              }
              break;
            }
          }
        }
        if (!request_scope_ok) {
          reply = MakeErrorReply(
              id, "ERR_TARGET_OUT_OF_SCOPE",
              "requestId does not belong to the target space/page");
        } else {
        auto st = state_.RequestTakeover(sid, pid);
        if (!st.ok) {
          reply = MakeErrorReply(id, st.error_code, st.message);
        } else {
          std::vector<std::string> resolved_ids;
          if (approve_pending) {
            std::string target_rid = req_id;
            if (target_rid.empty()) {
              // Latest pending request on the target page, else on the space.
              bool have_best = false;
              int64_t best_ms = 0;
              uint64_t best_seq = 0;
              for (const auto& req : state_.ListPendingNavigations()) {
                if (pid.has_value() && !pid->empty()) {
                  if (req.page_id != *pid) {
                    continue;
                  }
                } else {
                  auto owner = state_.GetPage(req.page_id);
                  if (!owner.has_value() || owner->space_id != sid) {
                    continue;
                  }
                }
                const uint64_t seq = NavRequestSequence(req.request_id);
                if (!have_best || req.created_at_ms > best_ms ||
                    (req.created_at_ms == best_ms && seq > best_seq)) {
                  have_best = true;
                  best_ms = req.created_at_ms;
                  best_seq = seq;
                  target_rid = req.request_id;
                }
              }
            }
            if (!target_rid.empty()) {
              PendingNavigationApproval resolved;
              auto rs = state_.ResolveNavigationApproval(target_rid,
                                                         "allow_once",
                                                         &resolved);
              if (rs.ok) {
                resolved_ids.push_back(resolved.request_id);
                extra_events.emplace_back(
                    "navigation.approvalResolved",
                    "{\"requestId\":" + EscapeJson(resolved.request_id) +
                        ",\"decision\":\"allow_once\",\"pageId\":" +
                        EscapeJson(resolved.page_id) + "}");
              }
            }
          }
          bool mounted = false;
          if (pid.has_value()) {
            if (auto pinfo = state_.GetPage(*pid); pinfo.has_value()) {
              mounted = pinfo->view_mounted;
            }
          }
          reply = MakeOkReply(
              id, "{\"spaceId\":" + EscapeJson(sid) +
                      ",\"controlState\":\"USER_ACTIVE\",\"viewMounted\":" +
                      (mounted ? "true" : "false") +
                      ",\"approvedNavigationCount\":" +
                      std::to_string(resolved_ids.size()) +
                      ",\"resolvedRequestIds\":" +
                      SerializeStringArray(resolved_ids) + "}");
        }
        }
      }
    } else if (method == "takeover.release") {
      std::string sid =
          params.Get("spaceId") ? params.Get("spaceId")->AsString() : "";
      auto st = state_.ReleaseTakeover(sid);
      if (!st.ok) {
        reply = MakeErrorReply(id, st.error_code, st.message);
      } else {
        reply = MakeOkReply(
            id, "{\"spaceId\":" + EscapeJson(sid) +
                    ",\"controlState\":\"AGENT_RUNNING\"}");
      }
    } else if (method == "dialog.handle") {
      std::string pid =
          params.Get("pageId") ? params.Get("pageId")->AsString() : "";
      bool accept =
          params.Get("accept") ? params.Get("accept")->AsBool(false) : false;
      std::optional<std::string> prompt_text;
      if (const auto* pt = params.Get("promptText"); pt && pt->IsString()) {
        prompt_text = pt->AsString();
      }
      std::string dtype;
      auto st = state_.HandleDialog(pid, accept, prompt_text, &dtype);
      if (!st.ok) {
        reply = MakeErrorReply(id, st.error_code, st.message);
      } else {
        reply = MakeOkReply(
            id, "{\"handled\":true,\"dialogType\":" + EscapeJson(dtype) + "}");
      }
    } else if (method == "cdp.send") {
      std::string pid =
          params.Get("pageId") ? params.Get("pageId")->AsString() : "";
      std::string cdp_method =
          params.Get("cdpMethod") ? params.Get("cdpMethod")->AsString() : "";
      const bool host_simulated_method =
          cdp_method == "Network.setCookie" ||
          cdp_method == "Network.deleteCookies" ||
          cdp_method == "Network.clearBrowserCookies" ||
          cdp_method == "Page.navigate";
      // Host-only simulation (daemon regression harness): a `fromHost: true`
      // caller may simulate the human browser acting inside a USER_ACTIVE space
      // (e.g. typing a password and receiving a session cookie). AI agents stay
      // strictly blocked by ERR_HUMAN_IN_CONTROL.
      const bool host_simulation = is_host && host_simulated_method;
      auto st = host_simulation
                    ? state_.AuthorizeHostPageSimulation(pid)
                    : state_.AuthorizeAgentPageAccess(pid, caller_agent_id,
                                                      is_host);
      if (!st.ok) {
        reply = MakeErrorReply(id, st.error_code, st.message);
      } else {
        auto page = state_.GetPage(pid);
        auto space = state_.GetSpace(page->space_id);
        const JsonValue* cp = params.Get("cdpParams");
        const std::string cdp_params_raw =
            (cp != nullptr && cp->IsObject()) ? SerializeJsonValue(*cp) : "{}";

        auto maybe_auto_complete_login = [&](const std::string& space_id) {
          bool completed = false;
          LoginSession session;
          if (!state_.GetActiveLoginSession(space_id).has_value()) {
            return false;
          }
          if (!state_.EvaluateLoginAutoComplete(space_id, now_ms, &completed,
                                                &session)
                   .ok ||
              !completed) {
            return false;
          }
          extra_events.emplace_back(
              "takeover.changed",
              "{\"spaceId\":" + EscapeJson(space_id) +
                  ",\"pageId\":" + EscapeJson(session.page_id) +
                  ",\"reason\":\"login_auto_complete\""
                  ",\"controlState\":\"AGENT_RUNNING\"}");
          extra_events.emplace_back(
              "space.loginCompleted",
              "{\"spaceId\":" + EscapeJson(space_id) +
                  ",\"pageId\":" + EscapeJson(session.page_id) +
                  ",\"domain\":" + EscapeJson(session.domain) +
                  ",\"trigger\":\"auto\",\"controlState\":\"AGENT_RUNNING\"}");
          return true;
        };

        auto sec = CheckCdpPolicy(cdp_method, cdp_params_raw, page->url, false);
        if (sec.Allowed() && space.has_value()) {
          sec = CheckWritePolicyForCdp(space->write_policy, cdp_method,
                                       cdp_params_raw);
        }
        if (sec.verdict == SecurityVerdict::kDenyDomain) {
          reply = MakeErrorReply(id, "ERR_DOMAIN_DENIED", sec.message);
        } else if (sec.verdict == SecurityVerdict::kDenyWritePolicy) {
          reply = MakeErrorReply(id, "ERR_WRITE_POLICY_DENIED", sec.message);
        } else if (sec.verdict == SecurityVerdict::kRequireHumanTakeover) {
          auto tk_st = state_.EnforceSecurityTakeover(page->space_id, pid);
          if (tk_st.ok) {
            pending_event_name = "takeover.changed";
            pending_event_params =
                "{\"spaceId\":" + EscapeJson(page->space_id) +
                ",\"pageId\":" + EscapeJson(pid) +
                ",\"reason\":" + EscapeJson(sec.reason) +
                ",\"controlState\":\"USER_ACTIVE\"}";
          }
          reply = MakeErrorReply(id, "ERR_SENSITIVE_ACTION_REQUIRES_HUMAN",
                                 sec.message);
        } else {
          // Enforce same-domain / subdomain navigation lock for AI agents
          std::string nav_target =
              ExtractNavigationTargetFromCdp(cdp_method, cdp_params_raw);
          PendingNavigationApproval nav_req;
          auto nav_st =
              nav_target.empty()
                  ? OpStatus::Ok()
                  : state_.CheckCrossDomainNavigation(
                        pid, caller_agent_id, is_host,
                        nav_target, now_ms, &nav_req);
          if (!nav_st.ok) {
            pending_event_name = "navigation.approvalRequired";
            pending_event_params = SerializePendingNav(nav_req);
            reply = MakeErrorReply(id, nav_st.error_code, nav_st.message);
          } else if (cdp_method == "Network.getCookies") {
            // Metadata only: cookie plaintext is never stored or returned.
            auto cookies = state_.ListCookiesForSpace(space->space_id);
            std::ostringstream oss;
            oss << "{\"cookies\":[";
            for (size_t i = 0; i < cookies.size(); ++i) {
              if (i > 0) oss << ",";
              oss << SerializeCookieMeta(cookies[i]);
            }
            oss << "]}";
            reply = MakeOkReply(id, oss.str());
          } else if (cdp_method == "Network.setCookie") {
            // Simulated cookie write: ONLY CookieMeta is stored; the CDP
            // `value` field is read-and-discarded and never enters state.
            const std::string cname = JsonStringField(cp, "name");
            const std::string cdomain = JsonStringField(cp, "domain");
            const std::string curl = JsonStringField(cp, "url");
            std::string dom = NormalizeDomain(cdomain);
            if (dom.empty() && !curl.empty()) {
              dom = NormalizeDomain(ExtractUrlHost(curl));
            }
            if (cname.empty() || dom.empty()) {
              reply = MakeErrorReply(
                  id, "ERR_INVALID_PARAMS",
                  "Network.setCookie requires name plus domain or url");
            } else {
              CookieMeta meta;
              meta.name = cname;
              meta.domain = dom;
              meta.http_only = JsonBoolField(cp, "httpOnly", false);
              meta.secure = JsonBoolField(cp, "secure", false);
              // Mirror Chromium's CanonicalCookie::IsHostOnly(): a Domain
              // attribute written with a leading "." is a domain cookie
              // (subdomain tree), anything else (bare domain or url-derived)
              // stays host-only and must never be inherited by subdomains.
              std::string raw_dom_trimmed = cdomain;
              while (!raw_dom_trimmed.empty() &&
                     std::isspace(static_cast<unsigned char>(
                         raw_dom_trimmed.front()))) {
                raw_dom_trimmed.erase(raw_dom_trimmed.begin());
              }
              meta.is_host_only = raw_dom_trimmed.empty() ||
                                  raw_dom_trimmed.front() != '.';
              const double expires = JsonNumberField(cp, "expires", 0.0);
              if (expires > 0) {
                meta.is_persistent = true;
                meta.expires_at_ms = static_cast<int64_t>(expires * 1000.0);
                meta.is_expired = meta.expires_at_ms <= now_ms;
              }
              auto set_st = state_.SetCookieMetaForSpace(space->space_id, meta);
              if (!set_st.ok) {
                reply = MakeErrorReply(id, set_st.error_code, set_st.message);
              } else {
                const bool login_completed =
                    maybe_auto_complete_login(space->space_id);
                reply = MakeOkReply(
                    id, std::string("{\"success\":true,\"ok\":true,\"method\":"
                                    "\"Network.setCookie\",\"loginCompleted\":") +
                            (login_completed ? "true" : "false") + "}");
              }
            }
          } else if (cdp_method == "Network.deleteCookies") {
            const std::string cname = JsonStringField(cp, "name");
            const std::string cdomain = JsonStringField(cp, "domain");
            const std::string curl = JsonStringField(cp, "url");
            std::string dom = NormalizeDomain(cdomain);
            if (dom.empty() && !curl.empty()) {
              dom = NormalizeDomain(ExtractUrlHost(curl));
            }
            auto del_st =
                state_.DeleteCookiesForSpace(space->space_id, dom, cname);
            if (!del_st.ok) {
              reply = MakeErrorReply(id, del_st.error_code, del_st.message);
            } else {
              maybe_auto_complete_login(space->space_id);
              reply = MakeOkReply(
                  id, "{\"ok\":true,\"method\":" + EscapeJson(cdp_method) + "}");
            }
          } else if (cdp_method == "Network.clearBrowserCookies") {
            // Scoped / private / identity spaces clear ONLY their own bucket.
            auto del_st = state_.DeleteCookiesForSpace(space->space_id, "", "");
            if (!del_st.ok) {
              reply = MakeErrorReply(id, del_st.error_code, del_st.message);
            } else {
              maybe_auto_complete_login(space->space_id);
              reply = MakeOkReply(
                  id, "{\"ok\":true,\"method\":" + EscapeJson(cdp_method) + "}");
            }
          } else if (cdp_method == "Page.navigate") {
            if (!nav_target.empty()) {
              state_.UpdatePageUrl(pid, nav_target, false);
              state_.NotifyLoginPageNavigated(page->space_id, nav_target);
              maybe_auto_complete_login(page->space_id);
            }
            reply = MakeOkReply(
                id, "{\"frameId\":" + EscapeJson("frame_" + pid) + "}");
          } else {
            reply = MakeOkReply(
                id, "{\"ok\":true,\"method\":" + EscapeJson(cdp_method) + "}");
          }
        }
      }
    } else if (method == "network.setTunnel") {
      TunnelPolicy pol;
      pol.scope = params.Get("scope") ? params.Get("scope")->AsString("browser")
                                      : "browser";
      std::string mode_str =
          params.Get("mode") ? params.Get("mode")->AsString("strict_tunnel")
                             : "strict_tunnel";
      if (mode_str == "strict_tunnel") {
        pol.mode = RouteMode::kStrictTunnel;
      } else if (mode_str == "direct_only") {
        pol.mode = RouteMode::kDirectOnly;
      } else if (mode_str == "custom") {
        pol.mode = RouteMode::kCustom;
      } else {
        reply = MakeErrorReply(id, "ERR_INVALID_PARAMS", "Invalid route mode");
      }
      if (reply.empty()) {
        if (const auto* ep = params.Get("endpoint"); ep && ep->IsString()) {
          pol.endpoint = ep->AsString();
        }
        if (const auto* doh = params.Get("dohServer"); doh && doh->IsString()) {
          pol.doh_server = doh->AsString();
        }
        if (const auto* wp = params.Get("webrtcPolicy"); wp && wp->IsString()) {
          pol.webrtc_policy = wp->AsString();
        }
        if (const auto* v6 = params.Get("ipv6Policy"); v6 && v6->IsString()) {
          pol.ipv6_policy = v6->AsString();
        }
        pol.fail_closed = params.Get("failClosed")
                              ? params.Get("failClosed")->AsBool(true)
                              : (pol.mode == RouteMode::kStrictTunnel);
        TunnelPolicy effective;
        auto st = state_.SetTunnelPolicy(std::move(pol), &effective);
        if (!st.ok) {
          reply = MakeErrorReply(id, st.error_code, st.message);
        } else {
          reply = MakeOkReply(id, SerializeTunnel(effective));
        }
      }
    } else if (method == "network.getStatus") {
      std::optional<std::string> scope;
      if (const auto* sc = params.Get("scope"); sc && sc->IsString()) {
        scope = sc->AsString();
      }
      auto list = state_.GetTunnelStatuses(scope);
      std::ostringstream oss;
      oss << "{\"routes\":[";
      for (size_t i = 0; i < list.size(); ++i) {
        if (i > 0) oss << ",";
        oss << SerializeTunnel(list[i]);
      }
      oss << "]}";
      reply = MakeOkReply(id, oss.str());
    } else if (method == "page.snapshot") {
      std::string pid =
          params.Get("pageId") ? params.Get("pageId")->AsString() : "";
      auto st = state_.AuthorizeAgentPageAccess(pid, caller_agent_id, is_host);
      if (!st.ok) {
        reply = MakeErrorReply(id, st.error_code, st.message);
      } else if (params.Get("requireAssigned") && params.Get("requireAssigned")->AsBool() &&
                 (!connection_id || PageRecipient(pid) != connection_id)) {
        reply = MakeErrorReply(id, "ERR_HOST_ASSIGNMENT_REQUIRED",
                               "Snapshot requires an active page lease");
      } else {
        auto page = state_.GetPage(pid);
        reply = MakeOkReply(
            id, "{\"pageId\":" + EscapeJson(pid) +
                    ",\"url\":" + EscapeJson(page ? page->url : "") +
                    ",\"title\":\"\",\"textExcerpt\":\"\",\"elements\":[],"
                    "\"builtinReadOnly\":true}");
      }
    } else if (method == "page.checkInteraction") {
      std::string pid =
          params.Get("pageId") ? params.Get("pageId")->AsString() : "";
      auto st = state_.AuthorizeAgentPageAccess(pid, caller_agent_id, is_host);
      if (!st.ok) {
        reply = MakeErrorReply(id, st.error_code, st.message);
      } else {
        std::string text = params.Get("elementText")
                               ? params.Get("elementText")->AsString()
                               : "";
        std::string aria = params.Get("ariaLabel")
                               ? params.Get("ariaLabel")->AsString()
                               : "";
        std::string action = params.Get("formAction")
                                 ? params.Get("formAction")->AsString()
                                 : "";
        std::string href =
            params.Get("href") ? params.Get("href")->AsString() : "";
        auto sec =
            CheckAccountSensitiveInteraction(text, aria, action, href);
        if (sec.verdict == SecurityVerdict::kRequireHumanTakeover) {
          auto page = state_.GetPage(pid);
          if (page.has_value()) {
            auto tk_st = state_.EnforceSecurityTakeover(page->space_id, pid);
            if (tk_st.ok) {
              pending_event_name = "takeover.changed";
              pending_event_params =
                  "{\"spaceId\":" + EscapeJson(page->space_id) +
                  ",\"pageId\":" + EscapeJson(pid) +
                  ",\"reason\":" + EscapeJson(sec.reason) +
                  ",\"controlState\":\"USER_ACTIVE\"}";
            }
          }
          reply = MakeErrorReply(id, "ERR_SENSITIVE_ACTION_REQUIRES_HUMAN",
                                 sec.message);
        } else {
          reply = MakeOkReply(id, "{\"allowed\":true}");
        }
      }
    } else if (method == "egress.get_summary") {
      std::optional<std::string> sid;
      std::optional<std::string> pid;
      if (const auto* s = params.Get("spaceId"); s && s->IsString() && !s->AsString().empty()) {
        sid = s->AsString();
      }
      if (const auto* p = params.Get("pageId"); p && p->IsString() && !p->AsString().empty()) {
        pid = p->AsString();
      }
      if (pid.has_value() && !is_host) {
        auto pg = state_.GetPage(*pid);
        if (pg.has_value() && !pg->assigned_agent_id.empty() &&
            pg->assigned_agent_id != caller_agent_id) {
          reply = MakeErrorReply(id, "ERR_PAGE_LOCKED_BY_OTHER_AGENT",
                                 "Page is exclusively assigned to another AI agent");
        }
      }
      if (reply.empty()) {
        auto summaries = state_.GetEgressSummaries(sid, pid);
        std::ostringstream oss;
        oss << "{\"summaries\":[";
        bool first = true;
        for (const auto& s : summaries) {
          if (!is_host) {
            auto pg = state_.GetPage(s.page_id);
            if (!pg.has_value() ||
                (!pg->assigned_agent_id.empty() &&
                 pg->assigned_agent_id != caller_agent_id)) {
              continue;
            }
          }
          if (!first) oss << ",";
          first = false;
          oss << SerializeEgressPageSummary(s);
        }
        oss << "]}";
        reply = MakeOkReply(id, oss.str());
      }
    } else if (method == "egress.get_events") {
      std::optional<std::string> sid;
      std::optional<std::string> pid;
      if (const auto* s = params.Get("spaceId"); s && s->IsString() && !s->AsString().empty()) {
        sid = s->AsString();
      }
      if (const auto* p = params.Get("pageId"); p && p->IsString() && !p->AsString().empty()) {
        pid = p->AsString();
      }
      size_t limit = 100;
      if (const auto* lim = params.Get("limit"); lim && lim->IsNumber()) {
        int64_t lv = lim->AsInt(100);
        if (lv > 0) {
          limit = static_cast<size_t>(std::min<int64_t>(lv, 500));
        }
      }
      if (pid.has_value() && !is_host) {
        auto pg = state_.GetPage(*pid);
        if (pg.has_value() && !pg->assigned_agent_id.empty() &&
            pg->assigned_agent_id != caller_agent_id) {
          reply = MakeErrorReply(id, "ERR_PAGE_LOCKED_BY_OTHER_AGENT",
                                 "Page is exclusively assigned to another AI agent");
        }
      }
      if (reply.empty()) {
        // 非宿主查询先传 limit=0 拉取全量事件，按可见页 fail-closed 过滤后再截断至 limit，
        // 避免他方页面事件挤占配额或已移除页面残留桶被读取。
        auto events = state_.GetEgressEvents(sid, pid, is_host ? limit : 0);
        std::vector<EgressEventRecord> filtered;
        filtered.reserve(events.size());
        for (const auto& ev : events) {
          if (!is_host) {
            auto pg = state_.GetPage(ev.page_id);
            if (!pg.has_value() ||
                (!pg->assigned_agent_id.empty() &&
                 pg->assigned_agent_id != caller_agent_id)) {
              continue;
            }
          }
          filtered.push_back(ev);
        }
        if (filtered.size() > limit) {
          filtered.erase(filtered.begin(),
                         filtered.begin() + (filtered.size() - limit));
        }
        std::ostringstream oss;
        oss << "{\"events\":[";
        bool first = true;
        for (const auto& ev : filtered) {
          if (!first) oss << ",";
          first = false;
          oss << SerializeEgressEvent(ev);
        }
        oss << "]}";
        reply = MakeOkReply(id, oss.str());
      }
    } else if (method == "egress.get_policy") {
      std::optional<std::string> sid;
      std::optional<std::string> pid;
      if (const auto* s = params.Get("spaceId"); s && s->IsString() && !s->AsString().empty()) {
        sid = s->AsString();
      }
      if (const auto* p = params.Get("pageId"); p && p->IsString() && !p->AsString().empty()) {
        pid = p->AsString();
      }
      if (pid.has_value() && !is_host) {
        auto pg = state_.GetPage(*pid);
        if (pg.has_value() && !pg->assigned_agent_id.empty() &&
            pg->assigned_agent_id != caller_agent_id) {
          reply = MakeErrorReply(id, "ERR_PAGE_LOCKED_BY_OTHER_AGENT",
                                 "Page is exclusively assigned to another AI agent");
        }
      }
      if (reply.empty()) {
        if (!sid.has_value() && !pid.has_value()) {
          auto spaces = state_.ListSpaces();
          std::ostringstream oss;
          oss << "{\"policies\":[";
          bool first = true;
          for (const auto& sp : spaces) {
            if (!is_host) {
              auto sp_pages = state_.ListPages(sp.space_id);
              bool has_accessible = sp_pages.empty();
              for (const auto& pg : sp_pages) {
                if (pg.assigned_agent_id.empty() ||
                    pg.assigned_agent_id == caller_agent_id) {
                  has_accessible = true;
                  break;
                }
              }
              if (!has_accessible) {
                continue;
              }
            }
            if (!first) oss << ",";
            first = false;
            EffectiveSecurityPolicy pol;
            state_.GetEffectiveSecurityPolicy(sp.space_id, std::nullopt, &pol);
            oss << SerializeEgressPolicyInfo(pol);
          }
          oss << "]}";
          reply = MakeOkReply(id, oss.str());
        } else {
          if (!is_host && sid.has_value() && !pid.has_value()) {
            auto sp_pages = state_.ListPages(*sid);
            bool has_accessible = sp_pages.empty();
            for (const auto& pg : sp_pages) {
              if (pg.assigned_agent_id.empty() ||
                  pg.assigned_agent_id == caller_agent_id) {
                has_accessible = true;
                break;
              }
            }
            if (!has_accessible) {
              reply = MakeErrorReply(
                  id, "ERR_PAGE_LOCKED_BY_OTHER_AGENT",
                  "Space contains only pages exclusively assigned to another AI agent");
            }
          }
          if (reply.empty()) {
            EffectiveSecurityPolicy pol;
            auto st = state_.GetEffectiveSecurityPolicy(sid, pid, &pol);
            if (!st.ok) {
              reply = MakeErrorReply(id, st.error_code, st.message);
            } else {
              reply = MakeOkReply(id, SerializeEgressPolicyInfo(pol));
            }
          }
        }
      }
    } else if (method == "egress.set_policy") {
      if (!is_host) {
        reply = MakeErrorReply(
            id, "ERR_HOST_ONLY_METHOD",
            "egress.set_policy is restricted to the host (AI agents cannot "
            "modify egressPolicy, writePolicy, or allowlists)");
      } else {
        std::optional<std::string> sid;
        std::optional<std::string> pid;
        if (const auto* s = params.Get("spaceId"); s && s->IsString() && !s->AsString().empty()) {
          sid = s->AsString();
        }
        if (const auto* p = params.Get("pageId"); p && p->IsString() && !p->AsString().empty()) {
          pid = p->AsString();
        }
        if (!sid.has_value() && pid.has_value()) {
          if (auto pg = state_.GetPage(*pid); pg.has_value()) {
            sid = pg->space_id;
          }
        }
        if (!sid.has_value() && !pid.has_value()) {
          reply = MakeErrorReply(id, "ERR_INVALID_PARAMS",
                                 "spaceId or pageId is required");
        } else {
          OpStatus st = OpStatus::Ok();
          const JsonValue* ep_val = params.Get("egressPolicy");
          if (!ep_val) {
            ep_val = params.Get("policy");
          }
          if (params.Get("clearPageOverride") &&
              params.Get("clearPageOverride")->AsBool(false)) {
            if (!pid.has_value()) {
              st = OpStatus::Error("ERR_INVALID_PARAMS",
                                   "pageId is required for clearPageOverride");
            } else {
              st = state_.SetPageEgressPolicy(*pid, std::nullopt);
            }
          } else if (ep_val && ep_val->IsString()) {
            auto parsed = ParseEgressPolicy(ep_val->AsString());
            if (!parsed.has_value()) {
              st = OpStatus::Error(
                  "ERR_INVALID_PARAMS",
                  "Invalid egressPolicy (expected audit, enforce_exfil, or enforce_strict)");
            } else if (pid.has_value()) {
              st = state_.SetPageEgressPolicy(*pid, *parsed);
            } else {
              st = state_.SetSpaceEgressPolicy(*sid, *parsed);
            }
          }
          if (st.ok) {
            if (const auto* wp = params.Get("writePolicy");
                wp && wp->IsString()) {
              auto parsed = ParseWritePolicy(wp->AsString());
              if (!parsed.has_value()) {
                st = OpStatus::Error(
                    "ERR_INVALID_PARAMS",
                    "Invalid writePolicy (expected read_only, confirm, or full)");
              } else {
                st = state_.SetSpaceWritePolicy(*sid, *parsed);
              }
            }
          }
          if (st.ok) {
            if (const auto* domains = params.Get("allowedDomains");
                domains && domains->IsArray()) {
              st = state_.SetSpaceEgressAllowedDomains(
                  *sid, ExtractStringArray(domains));
            }
          }
          if (st.ok) {
            if (const auto* adds = params.Get("addAllowedDomains");
                adds && adds->IsArray()) {
              for (const auto& d : ExtractStringArray(adds)) {
                st = state_.AddSpaceEgressAllowedDomain(*sid, d);
                if (!st.ok) break;
              }
            }
          }
          if (st.ok) {
            if (const auto* rems = params.Get("removeAllowedDomains");
                rems && rems->IsArray()) {
              for (const auto& d : ExtractStringArray(rems)) {
                st = state_.RemoveSpaceEgressAllowedDomain(*sid, d);
                if (!st.ok) break;
              }
            }
          }
          if (!st.ok) {
            reply = MakeErrorReply(id, st.error_code, st.message);
          } else {
            EffectiveSecurityPolicy eff;
            auto gst = state_.GetEffectiveSecurityPolicy(sid, pid, &eff);
            if (!gst.ok) {
              reply = MakeErrorReply(id, gst.error_code, gst.message);
            } else {
              reply = MakeOkReply(id, SerializeEgressPolicyInfo(eff));
            }
          }
        }
      }
    } else if (method == "page.listNativeTabs") {
      reply = MakeOkReply(id, "{\"tabs\":[]}");
    } else if (method == "page.attachActiveTab") {
      reply = MakeErrorReply(id, "ERR_PAGE_NOT_FOUND",
                             "No active desktop browser tab in daemon mode");
    } else if (method == "page.detachTab") {
      reply = MakeOkReply(id, "{\"detached\":true}");
    } else if (method == "page.focusTab") {
      reply = MakeOkReply(id, "{\"focused\":false}");
    } else if (method == "ui.getAppearance") {
      reply = MakeOkReply(
          id,
          "{\"theme\":\"system\",\"accentColor\":\"\",\"layout\":\"chrome\","
          "\"compact\":false,\"showBookmarkBar\":true,\"nativeUi\":{"
          "\"windowTitleSuffix\":\"Gador\",\"aiAuraEnabled\":true}}");
    } else if (method == "ui.setAppearance") {
      reply = MakeOkReply(id, "{\"applied\":true,\"nativeUi\":{\"windowTitleSuffix\":\"Gador\"}}");
    } else {
      reply = MakeErrorReply(id, "ERR_METHOD_NOT_FOUND",
                             "Unknown method: " + method);
    }
    // Resolve delivery while the same lock still protects the lease.
    if (!pending_event_name.empty()) {
      EmitEvent(pending_event_name, pending_event_params, previous);
    }
    for (const auto& [event_name, event_params] : extra_events) {
      EmitEvent(event_name, event_params);
    }
  }
  return reply;
}

EgressDecision RpcRouter::NotifyEgressRequestForTest(
    const std::string& page_id,
    const std::string& target_url,
    const std::string& method,
    EgressRequestKind kind,
    int64_t timestamp_ms) {
  std::lock_guard<std::mutex> lock(mu_);
  return state_.EvaluateAndRecordEgress(page_id, target_url, method, kind,
                                        false, {}, timestamp_ms);
}

}  // namespace agent_kernel::core
