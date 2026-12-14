#include "rpc_router.h"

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

std::string SerializeSpace(const SpaceInfo& s) {
  std::ostringstream oss;
  oss << "{\"spaceId\":" << EscapeJson(s.space_id)
      << ",\"name\":" << EscapeJson(s.name)
      << ",\"authMode\":" << EscapeJson(AuthModeToString(s.auth_mode))
      << ",\"controlState\":" << EscapeJson(ControlStateToString(s.control_state))
      << "}";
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
                                   const std::string& value) {
  std::lock_guard<std::mutex> lock(mu_);
  personal_cookies_[name] = value;
}

void RpcRouter::EmitEvent(const std::string& event_name,
                          const std::string& params_json) {
  if (!on_event_) return;
  std::ostringstream oss;
  oss << "{\"event\":" << EscapeJson(event_name)
      << ",\"params\":" << params_json << "}";
  on_event_(oss.str());
}

std::vector<std::string> RpcRouter::BuildReconnectReplayEvents() const {
  std::lock_guard<std::mutex> lock(mu_);
  std::vector<std::string> out;
  for (const auto& [page_id, dialog] : state_.ListOpenDialogs()) {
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
  {
    std::lock_guard<std::mutex> lock(mu_);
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
  {
    std::lock_guard<std::mutex> lock(mu_);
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
  {
    std::lock_guard<std::mutex> lock(mu_);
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
  {
    std::lock_guard<std::mutex> lock(mu_);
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
  {
    std::lock_guard<std::mutex> lock(mu_);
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

  std::string pending_event_name;
  std::string pending_event_params;
  std::string reply;
  const int64_t now_ms = NowMs();

  {
    std::lock_guard<std::mutex> lock(mu_);
    state_.SweepExpiredAgents(now_ms, true);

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
          << "\"multi-agent-waiting-room\",\"exclusive-page-lease\","
          << "\"persistent-ai-page-pool\",\"cross-domain-host-approval\"],"
          << "\"authModes\":[\"shared\",\"private\"],"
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
        auto st = state_.AssignPage(pid, aid, persist, auto_c, extra_domains, &page);
        if (!st.ok) {
          reply = MakeErrorReply(id, st.error_code, st.message);
        } else {
          reply = MakeOkReply(id, SerializePage(page));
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
        PendingNavigationApproval resolved;
        auto st = state_.ResolveNavigationApproval(req_id, decision, &resolved);
        if (!st.ok) {
          reply = MakeErrorReply(id, st.error_code, st.message);
        } else {
          reply = MakeOkReply(
              id, "{\"resolved\":true,\"decision\":" + EscapeJson(decision) +
                      ",\"request\":" + SerializePendingNav(resolved) + "}");
          pending_event_name = "navigation.approvalResolved";
          pending_event_params =
              "{\"requestId\":" + EscapeJson(req_id) +
              ",\"decision\":" + EscapeJson(decision) +
              ",\"pageId\":" + EscapeJson(resolved.page_id) + "}";
        }
      }
    } else if (method == "space.create") {
      const auto* am = params.Get("authMode");
      if (!am || !am->IsString()) {
        reply = MakeErrorReply(id, "ERR_INVALID_PARAMS",
                               "authMode must be shared or private");
      } else {
        const std::string am_str = am->AsString();
        if (am_str != "shared" && am_str != "private") {
          reply = MakeErrorReply(id, "ERR_INVALID_PARAMS",
                                 "authMode must be shared or private");
        } else {
          AuthMode mode =
              (am_str == "private") ? AuthMode::kPrivate : AuthMode::kShared;
          std::string name =
              params.Get("name") ? params.Get("name")->AsString() : "";
          Viewport vp;
          if (const auto* v = params.Get("viewport"); v && v->IsObject()) {
            vp.width = static_cast<int>(v->Get("width") ? v->Get("width")->AsInt(1280) : 1280);
            vp.height = static_cast<int>(v->Get("height") ? v->Get("height")->AsInt(800) : 800);
          }
          std::string sid = state_.CreateSpace(name, mode, vp);
          auto info = state_.GetSpace(sid);
          reply = MakeOkReply(id, SerializeSpace(*info));
        }
      }
    } else if (method == "space.list") {
      std::ostringstream oss;
      oss << "{\"spaces\":[";
      auto spaces = state_.ListSpaces();
      for (size_t i = 0; i < spaces.size(); ++i) {
        if (i > 0) oss << ",";
        oss << SerializeSpace(spaces[i]);
      }
      oss << "]}";
      reply = MakeOkReply(id, oss.str());
    } else if (method == "space.close") {
      std::string sid =
          params.Get("spaceId") ? params.Get("spaceId")->AsString() : "";
      auto st = state_.CloseSpace(sid);
      if (!st.ok) {
        reply = MakeErrorReply(id, st.error_code, st.message);
      } else {
        private_cookies_.erase(sid);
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
      auto st = state_.ClosePage(pid, caller_agent_id, is_host);
      if (!st.ok) {
        reply = MakeErrorReply(id, st.error_code, st.message);
      } else {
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
      auto st = state_.RequestTakeover(sid, pid);
      if (!st.ok) {
        reply = MakeErrorReply(id, st.error_code, st.message);
      } else {
        bool mounted = false;
        if (pid.has_value()) {
          if (auto pinfo = state_.GetPage(*pid); pinfo.has_value()) {
            mounted = pinfo->view_mounted;
          }
        }
        reply = MakeOkReply(
            id, "{\"spaceId\":" + EscapeJson(sid) +
                    ",\"controlState\":\"USER_ACTIVE\",\"viewMounted\":" +
                    (mounted ? "true" : "false") + "}");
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
      auto st = state_.AuthorizeAgentPageAccess(pid, caller_agent_id, is_host);
      if (!st.ok) {
        reply = MakeErrorReply(id, st.error_code, st.message);
      } else {
        auto page = state_.GetPage(pid);
        auto space = state_.GetSpace(page->space_id);
        std::string cdp_params_raw = "{}";
        if (const auto* cp = params.Get("cdpParams"); cp && cp->IsObject()) {
          std::ostringstream coss;
          coss << "{";
          bool first = true;
          for (const auto& [k, v] : *cp->AsObject()) {
            if (!first) coss << ",";
            first = false;
            coss << EscapeJson(k) << ":";
            if (v.IsString()) {
              coss << EscapeJson(v.AsString());
            } else if (v.IsBool()) {
              coss << (v.AsBool() ? "true" : "false");
            } else {
              coss << "\"\"";
            }
          }
          coss << "}";
          cdp_params_raw = coss.str();
        }
        auto sec = CheckCdpPolicy(cdp_method, cdp_params_raw, page->url, false);
        if (sec.verdict == SecurityVerdict::kDenyDomain) {
          reply = MakeErrorReply(id, "ERR_DOMAIN_DENIED", sec.message);
        } else if (sec.verdict == SecurityVerdict::kRequireHumanTakeover) {
          auto tk_st = state_.RequestTakeover(page->space_id, pid);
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
            const auto& jar = (space->auth_mode == AuthMode::kShared)
                                  ? personal_cookies_
                                  : private_cookies_[space->space_id];
            std::ostringstream oss;
            oss << "{\"cookies\":[";
            bool first = true;
            for (const auto& [k, v] : jar) {
              if (!first) oss << ",";
              first = false;
              oss << "{\"name\":" << EscapeJson(k)
                  << ",\"value\":" << EscapeJson(v) << "}";
            }
            oss << "]}";
            reply = MakeOkReply(id, oss.str());
          } else if (cdp_method == "Page.navigate") {
            if (!nav_target.empty()) {
              state_.UpdatePageUrl(pid, nav_target, false);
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
  }

  if (!pending_event_name.empty()) {
    EmitEvent(pending_event_name, pending_event_params);
  }
  return reply;
}

}  // namespace agent_kernel::core
