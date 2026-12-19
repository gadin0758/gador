#include "chrome/browser/agent_kernel/agent_ipc_server.h"

#include <algorithm>
#include <chrono>
#include <cmath>
#include <cstdlib>
#include <optional>
#include <set>
#include <string>
#include <string_view>
#include <utility>

#include "base/command_line.h"
#include "base/containers/span.h"
#include "base/files/file_path.h"
#include "base/functional/bind.h"
#include "base/json/json_reader.h"
#include "base/json/json_writer.h"
#include "base/logging.h"
#include "base/strings/utf_string_conversions.h"
#include "base/values.h"
#include "chrome/browser/agent_kernel/agent_cdp_bridge.h"
#include "chrome/browser/agent_kernel/agent_egress_throttle.h"
#include "chrome/browser/agent_kernel/agent_hardware_profile.h"
#include "chrome/browser/agent_kernel/agent_space_manager.h"
#include "chrome/browser/agent_kernel/core/auth_status.h"
#include "chrome/browser/agent_kernel/core/page_lifecycle_policy.h"
#include "chrome/browser/agent_kernel/core/security_guard.h"
#include "chrome/browser/agent_kernel/core/uds_posix_server.h"
#include "chrome/browser/agent_kernel/network_tunnel_provider.h"
#include "chrome/browser/agent_kernel/ui/gador_background.h"
#include "chrome/browser/agent_kernel/ui/gador_native_ui_config.h"
#include "chrome/browser/profiles/profile.h"
#include "chrome/browser/themes/theme_service.h"
#include "chrome/browser/themes/theme_service_factory.h"
#include "chrome/common/pref_names.h"
#include "components/bookmarks/common/bookmark_pref_names.h"
#include "components/prefs/pref_service.h"
#include "content/public/browser/agent_worker_websocket_hook.h"
#include "content/public/browser/browser_thread.h"
#include "content/public/browser/hardware_profile_hook.h"
#include "content/public/browser/render_frame_host.h"
#include "content/public/browser/web_contents.h"
#include "content/public/common/isolated_world_ids.h"
#include "third_party/skia/include/core/SkColor.h"
#include "ui/base/mojom/themes.mojom.h"

namespace agent_kernel {

// Out-of-line definition backing ScopedReplyPromise's destructor fallback.
std::string MakeKernelErrorReply(int64_t id,
                                 std::string_view code,
                                 std::string_view message) {
  base::DictValue err;
  err.Set("code", code);
  err.Set("message", message);
  base::DictValue root;
  root.Set("id", static_cast<int>(id));
  root.Set("error", std::move(err));
  return base::WriteJson(root).value_or("{}");
}

namespace {

constexpr char kAgentDaemonSwitch[] = "agent-daemon";
constexpr char kNoStartupWindowSwitch[] = "no-startup-window";
constexpr char kIdleDiscardSwitch[] = "agent-idle-discard";
constexpr char kIdleThresholdSecSwitch[] = "agent-idle-threshold-sec";
constexpr char kMemSoftMbSwitch[] = "agent-mem-soft-mb";
constexpr char kMemHardMbSwitch[] = "agent-mem-hard-mb";
constexpr int64_t kDefaultIdleThresholdSec = 600;
constexpr int64_t kDefaultMemSoftMb = 900;
constexpr int64_t kDefaultMemHardMb = 1600;
constexpr auto kUiDispatchTimeout = std::chrono::seconds(20);

// --agent-idle-discard=0|1 (default 1) and --agent-idle-threshold-sec=N
// (default 600). An illegal threshold keeps the default; 0 is a legal
// threshold and turns idle discarding into a no-op (see
// core::DecidePageLifecycle).
core::PageLifecycleConfig ResolvePageLifecycleConfig() {
  core::PageLifecycleConfig config;
  config.idle_threshold_ms = kDefaultIdleThresholdSec * 1000;
  config.discard_enabled = true;

  const auto* cmd_line = base::CommandLine::ForCurrentProcess();
  if (!cmd_line) {
    return config;
  }
  if (cmd_line->HasSwitch(kIdleDiscardSwitch)) {
    const std::string value = cmd_line->GetSwitchValueASCII(kIdleDiscardSwitch);
    config.discard_enabled = !(value == "0" || value == "false");
  }
  if (cmd_line->HasSwitch(kIdleThresholdSecSwitch)) {
    int64_t seconds = 0;
    if (core::ParseIdleThresholdSeconds(
            cmd_line->GetSwitchValueASCII(kIdleThresholdSecSwitch),
            &seconds)) {
      config.idle_threshold_ms = seconds * 1000;
    }
  }
  return config;
}

// --agent-mem-soft-mb=N / --agent-mem-hard-mb=N (defaults 900 / 1600).
// Digits only, at most 7 digits (≈9.5 TiB); anything else keeps the default.
// 0 is a legal value: a 0 hard limit disables the whole memory budget, a 0
// soft limit leaves only the critical tier.
int64_t ParseMegabytesSwitch(const base::CommandLine* cmd_line,
                             const char* switch_name, int64_t default_mb) {
  if (!cmd_line || !cmd_line->HasSwitch(switch_name)) {
    return default_mb;
  }
  const std::string text = cmd_line->GetSwitchValueASCII(switch_name);
  if (text.empty() || text.size() > 7) {
    return default_mb;
  }
  int64_t value = 0;
  for (const char c : text) {
    if (c < '0' || c > '9') {
      return default_mb;
    }
    value = value * 10 + (c - '0');
  }
  return value;
}

bool IsAgentIpcDisabled() {
  const auto* cmd_line = base::CommandLine::ForCurrentProcess();
  if (cmd_line && cmd_line->HasSwitch("disable-agent-ipc")) {
    return true;
  }
  if (const char* env_disable = std::getenv("AGENT_KERNEL_DISABLE_IPC");
      env_disable && (std::string(env_disable) == "1" ||
                      std::string(env_disable) == "true")) {
    return true;
  }
  return false;
}

bool IsDaemonModeRequested() {
  const auto* cmd_line = base::CommandLine::ForCurrentProcess();
  if (cmd_line && (cmd_line->HasSwitch(kAgentDaemonSwitch) ||
                   cmd_line->HasSwitch(kNoStartupWindowSwitch))) {
    return true;
  }
  if (const char* env_daemon = std::getenv("AGENT_KERNEL_DAEMON");
      env_daemon && (std::string(env_daemon) == "1" ||
                     std::string(env_daemon) == "true")) {
    return true;
  }
  return false;
}

base::FilePath ResolveDefaultSocketPath() {
  if (const auto* cmd_line = base::CommandLine::ForCurrentProcess();
      cmd_line && cmd_line->HasSwitch("agent-socket")) {
    base::FilePath cli_path = cmd_line->GetSwitchValuePath("agent-socket");
    if (!cli_path.empty()) {
      return cli_path;
    }
  }
  if (const char* override_path = std::getenv("AGENT_KERNEL_SOCKET");
      override_path && override_path[0] != '\0') {
    return base::FilePath(override_path);
  }
  if (const char* runtime_dir = std::getenv("XDG_RUNTIME_DIR");
      runtime_dir && runtime_dir[0] != '\0') {
    return base::FilePath(runtime_dir)
        .AppendASCII("gador")
        .AppendASCII("ctl.sock");
  }
  return base::FilePath("/tmp/gador/ctl.sock");
}

std::string SerializeJson(const base::DictValue& dict) {
  return base::WriteJson(dict).value_or("{}");
}

std::string MakeErrorReply(int64_t id,
                           std::string_view code,
                           std::string_view message) {
  base::DictValue err;
  err.Set("code", code);
  err.Set("message", message);
  base::DictValue root;
  root.Set("id", static_cast<int>(id));
  root.Set("error", std::move(err));
  return SerializeJson(root);
}

std::string MakeOkReply(int64_t id, base::Value result) {
  base::DictValue root;
  root.Set("id", static_cast<int>(id));
  root.Set("result", std::move(result));
  return SerializeJson(root);
}

std::string MakeOkReply(int64_t id, base::DictValue result) {
  return MakeOkReply(id, base::Value(std::move(result)));
}

// Fulfils a raw pending promise without ever throwing: a dropped CDP reply
// must never abort the browser process with std::future_error.
void FulfillPendingPromise(
    const std::shared_ptr<std::promise<std::string>>& promise,
    std::string reply) {
  if (!promise) {
    return;
  }
  promise->set_value(std::move(reply));
}

// RAII guard around the reconnect-replay promise: a dropped task must never
// leave a waiting worker thread with a broken promise.
class ScopedReplayPromise {
 public:
  explicit ScopedReplayPromise(
      std::shared_ptr<std::promise<std::vector<std::string>>> promise)
      : promise_(std::move(promise)) {}
  ScopedReplayPromise(ScopedReplayPromise&& other) noexcept
      : promise_(std::move(other.promise_)) {}
  ScopedReplayPromise(const ScopedReplayPromise&) = delete;
  ScopedReplayPromise& operator=(const ScopedReplayPromise&) = delete;
  ~ScopedReplayPromise() { Resolve({}); }

  void Resolve(std::vector<std::string> value) {
    std::shared_ptr<std::promise<std::vector<std::string>>> promise =
        std::move(promise_);
    promise_.reset();
    if (!promise) {
      return;
    }
    promise->set_value(std::move(value));
  }

 private:
  std::shared_ptr<std::promise<std::vector<std::string>>> promise_;
};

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

base::DictValue SpaceToDict(
    const SpaceSnapshot& s,
    const std::vector<core::DomainAuthStatus>* auth_statuses = nullptr) {
  base::DictValue d;
  d.Set("spaceId", s.space_id);
  d.Set("name", s.name);
  d.Set("authMode", AuthModeToString(s.auth_mode));
  d.Set("controlState", ControlStateToString(s.control_state));
  d.Set("egressPolicy", core::EgressPolicyToString(s.egress_policy));
  d.Set("writePolicy", core::WritePolicyToString(s.write_policy));
  if (!s.identity.empty()) {
    d.Set("identity", s.identity);
  }
  if (!s.inherit_domains.empty()) {
    base::ListValue doms;
    for (const auto& dom : s.inherit_domains) {
      doms.Append(dom);
    }
    d.Set("inheritDomains", std::move(doms));
  }
  if (s.auth_mode == AuthMode::kScoped || s.auth_mode == AuthMode::kIdentity) {
    d.Set("writeBack", s.write_back);
  }
  if (auth_statuses && !auth_statuses->empty()) {
    base::DictValue summary;
    for (const auto& st : *auth_statuses) {
      if (!st.domain.empty()) {
        summary.Set(st.domain, core::AuthStatusStateToString(st.status));
      }
    }
    d.Set("authSummary", std::move(summary));
  }
  return d;
}

base::DictValue DomainAuthStatusToDict(const core::DomainAuthStatus& st) {
  base::DictValue d;
  d.Set("domain", st.domain);
  d.Set("status", core::AuthStatusStateToString(st.status));
  if (st.expires_at_ms.has_value()) {
    d.Set("expiresAt", static_cast<double>(*st.expires_at_ms));
  }
  d.Set("source", st.source);
  return d;
}

base::ListValue StringsToList(const std::vector<std::string>& items) {
  base::ListValue list;
  for (const auto& s : items) {
    list.Append(s);
  }
  return list;
}

base::DictValue EgressPolicyToDict(const EffectiveEgressPolicyInfo& p) {
  base::DictValue d;
  d.Set("spaceId", p.space_id);
  if (!p.page_id.empty()) {
    d.Set("pageId", p.page_id);
  }
  d.Set("spaceEgressPolicy", core::EgressPolicyToString(p.space_egress_policy));
  if (p.page_egress_policy_override.has_value()) {
    d.Set("pageEgressPolicyOverride",
          core::EgressPolicyToString(*p.page_egress_policy_override));
  } else {
    d.Set("pageEgressPolicyOverride", base::Value());
  }
  d.Set("egressPolicy", core::EgressPolicyToString(p.effective_egress_policy));
  d.Set("writePolicy", core::WritePolicyToString(p.write_policy));
  d.Set("spaceAllowedDomains", StringsToList(p.space_allowed_domains));
  d.Set("pageAllowedDomains", StringsToList(p.page_allowed_domains));
  d.Set("globalAllowedDomains", StringsToList(p.global_allowed_domains));
  d.Set("allowedDomains", StringsToList(p.effective_allowed_domains));
  return d;
}

base::DictValue EgressPageSummaryToDict(const core::EgressPageSummary& s) {
  base::ListValue hosts;
  for (const auto& h : s.hosts) {
    base::DictValue hd;
    hd.Set("host", h.host);
    hd.Set("registrableDomain", h.registrable_domain);
    hd.Set("crossSite", h.cross_site);
    hd.Set("totalRequests", static_cast<double>(h.total_requests));
    hd.Set("blockedRequests", static_cast<double>(h.blocked_requests));
    hd.Set("firstSeenMs", static_cast<double>(h.first_seen_ms));
    hd.Set("lastSeenMs", static_cast<double>(h.last_seen_ms));
    hd.Set("methods", StringsToList(h.methods));
    hd.Set("kinds", StringsToList(h.kinds));
    hosts.Append(std::move(hd));
  }
  base::DictValue d;
  d.Set("spaceId", s.space_id);
  d.Set("pageId", s.page_id);
  d.Set("totalRequests", static_cast<double>(s.total_requests));
  d.Set("crossSiteRequests", static_cast<double>(s.cross_site_requests));
  d.Set("blockedRequests", static_cast<double>(s.blocked_requests));
  d.Set("evictedHosts", static_cast<double>(s.evicted_hosts));
  d.Set("hosts", std::move(hosts));
  return d;
}

base::DictValue EgressEventToDict(const core::EgressEventRecord& e) {
  base::DictValue d;
  d.Set("timestampMs", static_cast<double>(e.timestamp_ms));
  d.Set("spaceId", e.space_id);
  d.Set("pageId", e.page_id);
  d.Set("url", e.url);
  d.Set("host", e.host);
  d.Set("registrableDomain", e.registrable_domain);
  d.Set("method", e.method);
  d.Set("kind", core::EgressRequestKindToString(e.kind));
  d.Set("crossSite", e.cross_site);
  d.Set("highRisk", e.high_risk);
  d.Set("action", core::EgressActionToString(e.action));
  d.Set("egressPolicy", core::EgressPolicyToString(e.policy));
  d.Set("writePolicy", core::WritePolicyToString(e.write_policy));
  d.Set("reason", e.reason);
  return d;
}

// 内核内置只读快照脚本（不接受外部 JS，仅接受数值限制参数，read_only 下放行）。
std::string BuildBuiltinSnapshotExpression(int max_elements,
                                           int max_text_chars) {
  return "(function(){"
         "const maxEl=" +
         std::to_string(std::clamp(max_elements, 1, 500)) +
         ";const maxTxt=" +
         std::to_string(std::clamp(max_text_chars, 100, 50000)) +
         ";"
         "const txt=(document.body&&document.body.innerText?document.body.innerText:'').slice(0,maxTxt);"
         "const nodes=Array.from(document.querySelectorAll('a,button,input,textarea,select,[role=\"button\"],[role=\"link\"]')).slice(0,maxEl);"
         "const els=nodes.map((el,i)=>{"
         "const r=el.getBoundingClientRect();"
         "const tag=el.tagName.toLowerCase();"
         "const tp=(el.getAttribute('type')||'').toLowerCase();"
         "const isSecret=(tp==='pass'+'word');"
         "return {index:i,tag:tag,type:tp||undefined,text:isSecret?'[REDACTED]':(el.innerText||el.value||'').trim().slice(0,120),"
         "ariaLabel:(el.getAttribute('aria-label')||'').slice(0,120),"
         "href:tag==='a'?(el.getAttribute('href')||''):undefined,"
         "value:isSecret?'[REDACTED]':undefined,"
         "rect:{x:Math.round(r.x),y:Math.round(r.y),width:Math.round(r.width),height:Math.round(r.height)}};"
         "});"
         "return JSON.stringify({url:location.href,title:document.title,textExcerpt:txt,elements:els,builtinReadOnly:true});"
         "})()";
}

// 隔离世界 ID（与 chrome/common/chrome_isolated_world_ids.h 中 ISOLATED_WORLD_ID_CHROME_INTERNAL 对齐）。
constexpr int32_t kGadorInteractionProbeWorldId =
    content::ISOLATED_WORLD_ID_CONTENT_END + 3;

// 内核交互语义探查脚本：在派发点击/触摸/回车/空格前反查目标元素文本、aria-label、
// title/alt、form.action 与 href；支持同源 iframe 下钻（扣除 clientLeft/clientTop 边框偏移），
// 跨源 iframe 返回 opaqueFrame=true；直接返回普通对象（不依赖 JSON.stringify，免疫主世界篡改）。
std::string BuildInteractionProbeExpression(std::optional<double> x,
                                            std::optional<double> y) {
  std::string locate_js;
  if (x.has_value() && y.has_value()) {
    locate_js =
        "let doc=document,cx=" + std::to_string(*x) +
        ",cy=" + std::to_string(*y) + ",el=null,opaqueFrame=false,iframeSrc='';"
        "for(let d=0;d<6;d++){"
        "el=doc.elementFromPoint(cx,cy);"
        "if(!el)break;"
        "if(el.tagName==='IFRAME'||el.tagName==='FRAME'){"
        "const r=el.getBoundingClientRect();"
        "try{const idoc=el.contentDocument;if(!idoc){opaqueFrame=true;iframeSrc=el.getAttribute('src')||'';break;}"
        "doc=idoc;cx-=r.left+(el.clientLeft||0);cy-=r.top+(el.clientTop||0);continue;}"
        "catch(e){opaqueFrame=true;iframeSrc=el.getAttribute('src')||'';break;}"
        "}break;}";
  } else {
    locate_js =
        "let doc=document,el=doc.activeElement,opaqueFrame=false,iframeSrc='';"
        "for(let d=0;d<6&&el&&(el.tagName==='IFRAME'||el.tagName==='FRAME');d++){"
        "try{const idoc=el.contentDocument;if(!idoc){opaqueFrame=true;iframeSrc=el.getAttribute('src')||'';break;}"
        "doc=idoc;el=doc.activeElement;}"
        "catch(e){opaqueFrame=true;iframeSrc=el.getAttribute('src')||'';break;}"
        "}";
  }
  return "(function(){" + locate_js +
         "if(!el)return {ok:true,elementText:'',ariaLabel:'',formAction:'',href:'',opaqueFrame:opaqueFrame,iframeSrc:String(iframeSrc).slice(0,300)};"
         "const clickable=(el.closest&&el.closest('button,a,[role=\"button\"],input[type=\"submit\"],input[type=\"button\"]'))||el;"
         "const form=clickable.form||(clickable.closest&&clickable.closest('form'))||null;"
         "const tp=((clickable.getAttribute&&clickable.getAttribute('type'))||'').toLowerCase();"
         "const isSecret=(tp==='pass'+'word');"
         "let text=(clickable.innerText||clickable.textContent||'').trim();"
         "if(!text&&!isSecret&&clickable.value&&clickable.tagName==='INPUT')text=String(clickable.value);"
         "if(!text&&form){const sb=form.querySelector('button[type=\"submit\"],input[type=\"submit\"],button:not([type])');if(sb){const stp=(sb.getAttribute('type')||'').toLowerCase();if(stp!=='pass'+'word')text=(sb.innerText||sb.value||'').trim();}}"
         "const getA=(n,k)=>(n&&n.getAttribute&&n.getAttribute(k))||'';"
         "const aria=[getA(clickable,'aria-label'),getA(el,'aria-label'),getA(clickable,'title'),getA(el,'title'),getA(clickable,'alt'),getA(el,'alt')].filter(Boolean).join(' ');"
         "const formAction=form?(form.getAttribute('action')||form.action||''):'';"
         "const href=getA(clickable,'href');"
         "return {ok:true,elementText:text.slice(0,200),ariaLabel:String(aria).slice(0,200),formAction:String(formAction).slice(0,300),href:String(href).slice(0,300),opaqueFrame:opaqueFrame,iframeSrc:String(iframeSrc).slice(0,300)};"
         "})()";
}

base::DictValue PageToDict(const PageSnapshot& p) {
  base::DictValue vp;
  vp.Set("width", p.viewport.width());
  vp.Set("height", p.viewport.height());

  base::ListValue allowed;
  for (const auto& dom : p.allowed_domains) {
    allowed.Append(dom);
  }

  base::DictValue d;
  d.Set("pageId", p.page_id);
  d.Set("spaceId", p.space_id);
  d.Set("url", p.url);
  d.Set("viewport", std::move(vp));
  d.Set("viewAttached", p.view_attached);
  d.Set("viewMounted", p.view_mounted);
  d.Set("mountCount", static_cast<int>(p.mount_count));
  d.Set("hasOpenDialog", p.has_open_dialog);
  d.Set("assignedAgentId", p.assigned_agent_id);
  d.Set("assignedAgentName", p.assigned_agent_name);
  d.Set("persistentOpen", p.persistent_open);
  d.Set("autoClaim", p.auto_claim);
  d.Set("lockedDomain", p.locked_domain);
  d.Set("allowedDomains", std::move(allowed));
  return d;
}

base::DictValue AgentToDict(const AgentSessionInfo& a) {
  base::DictValue d;
  d.Set("agentId", a.agent_id);
  d.Set("agentName", a.agent_name);
  d.Set("clientType", a.client_type);
  d.Set("peerPid", a.peer_pid);
  d.Set("leaseTtlMs", static_cast<double>(a.lease_ttl_ms));
  d.Set("connectedAtMs", static_cast<double>(a.connected_at_ms));
  d.Set("lastHeartbeatMs", static_cast<double>(a.last_heartbeat_ms));
  d.Set("assignedPageCount", static_cast<int>(a.assigned_page_count));
  d.Set("state", a.state);
  return d;
}

base::DictValue PendingNavToDict(const PendingNavApprovalInfo& r) {
  base::DictValue d;
  d.Set("requestId", r.request_id);
  d.Set("pageId", r.page_id);
  d.Set("agentId", r.agent_id);
  d.Set("agentName", r.agent_name);
  d.Set("fromUrl", r.from_url);
  d.Set("fromDomain", r.from_domain);
  d.Set("targetUrl", r.target_url);
  d.Set("targetDomain", r.target_domain);
  d.Set("createdAtMs", static_cast<double>(r.created_at_ms));
  return d;
}

std::vector<std::string> ExtractStringList(const base::ListValue* list) {
  std::vector<std::string> out;
  if (!list) return out;
  for (const auto& v : *list) {
    if (v.is_string() && !v.GetString().empty()) {
      out.push_back(v.GetString());
    }
  }
  return out;
}

base::ListValue DomainsToList(const std::vector<std::string>& domains) {
  base::ListValue list;
  for (const auto& d : domains) {
    list.Append(d);
  }
  return list;
}

std::vector<core::AuthHintRule> ExtractAuthHints(const base::ListValue* list) {
  std::vector<core::AuthHintRule> out;
  if (!list) return out;
  for (const auto& item : *list) {
    const base::DictValue* dict = item.GetIfDict();
    if (!dict) continue;
    const std::string* dom = dict->FindString("domain");
    if (!dom || dom->empty()) continue;
    core::AuthHintRule rule;
    rule.domain = *dom;
    rule.cookie_names = ExtractStringList(dict->FindList("cookieNames"));
    rule.cookie_prefixes = ExtractStringList(dict->FindList("cookiePrefixes"));
    rule.logged_out_cookie_names =
        ExtractStringList(dict->FindList("loggedOutCookieNames"));
    rule.require_http_only = dict->FindBool("requireHttpOnly").value_or(false);
    rule.require_secure = dict->FindBool("requireSecure").value_or(false);
    out.push_back(std::move(rule));
  }
  return out;
}

base::DictValue TunnelToDict(const TunnelStatus& t) {
  base::DictValue d;
  d.Set("scope", t.config.scope);
  d.Set("mode", RouteModeToString(t.config.mode));
  d.Set("osProxyDisabled", t.os_proxy_disabled);
  d.Set("webrtcPolicy", t.config.webrtc_policy);
  d.Set("ipv6Policy", t.config.ipv6_policy);
  d.Set("failClosed", t.config.fail_closed);
  d.Set("tunnelHealthy", t.tunnel_healthy);
  return d;
}

}  // namespace

ChromeBrowserMainExtraPartsAgentKernel::ChromeBrowserMainExtraPartsAgentKernel()
    : socket_path_(ResolveDefaultSocketPath()),
      network_tunnel_provider_(std::make_unique<NetworkTunnelProvider>()) {
  NetworkTunnelProvider::SetGlobalInstance(network_tunnel_provider_.get());
}

ChromeBrowserMainExtraPartsAgentKernel::
    ~ChromeBrowserMainExtraPartsAgentKernel() {
  shutting_down_.store(true);
  if (uds_server_) {
    uds_server_->Stop();
  }
  NetworkTunnelProvider::SetGlobalInstance(nullptr);
}

void ChromeBrowserMainExtraPartsAgentKernel::PostEarlyInitialization() {
  daemon_mode_ = IsDaemonModeRequested();
  if (daemon_mode_) {
    auto* cmd_line = base::CommandLine::ForCurrentProcess();
    if (cmd_line && !cmd_line->HasSwitch(kNoStartupWindowSwitch)) {
      cmd_line->AppendSwitch(kNoStartupWindowSwitch);
    }
    LOG(INFO) << "[gador] Desktop windowless daemon mode enabled "
                 "(no startup window will be shown)";
  }
}

void ChromeBrowserMainExtraPartsAgentKernel::PostProfileInit(
    Profile* profile,
    bool is_initial_profile) {
  if (IsAgentIpcDisabled()) {
    return;
  }
  if (!is_initial_profile || !profile || profile->IsOffTheRecord()) {
    return;
  }

  ui_task_runner_ = content::GetUIThreadTaskRunner({});
  profile_ = profile;
  space_manager_ = AgentSpaceManagerFactory::GetForProfile(profile);

  const bool resident = base::CommandLine::ForCurrentProcess()->HasSwitch(
      "gador-background");
  if (daemon_mode_ || resident) {
    const char* tray = std::getenv("GADOR_BG_TRAY");
    background_ = std::make_unique<GadorBackground>(
        profile->GetOriginalProfile(),
        resident && space_manager_ && space_manager_->IsViewMountAvailable() &&
            (!tray || std::string_view(tray) != "0"));
  }

  if (space_manager_) {
    // Idle page discard + periodic memory pressure (pure policy in
    // core/page_lifecycle_policy.h, driven by AgentSpaceManager timers).
    space_manager_->SetPageLifecycleConfig(ResolvePageLifecycleConfig());
    const auto* cmd_line = base::CommandLine::ForCurrentProcess();
    const int64_t soft_mb = ParseMegabytesSwitch(cmd_line, kMemSoftMbSwitch,
                                                 kDefaultMemSoftMb);
    const int64_t hard_mb = ParseMegabytesSwitch(cmd_line, kMemHardMbSwitch,
                                                 kDefaultMemHardMb);
    space_manager_->SetMemoryBudgetLimits(soft_mb * 1024 * 1024,
                                          hard_mb * 1024 * 1024);

    cdp_bridge_ = std::make_unique<AgentCdpBridge>(
        space_manager_,
        base::BindRepeating(
            &ChromeBrowserMainExtraPartsAgentKernel::OnCdpMessageOnUiThread,
            base::Unretained(this)),
        base::BindRepeating(&ChromeBrowserMainExtraPartsAgentKernel::
                                FailPendingCdpCallsForPageOnUiThread,
                            base::Unretained(this)));

    space_manager_->SetPageDetachHook([this](const std::string& page_id) {
      FailPendingCdpCallsForPageOnUiThread(page_id);
      if (cdp_bridge_) {
        cdp_bridge_->Detach(page_id);
      }
    });

    space_manager_->SetPageBusyQueryHook([this](const std::string& page_id) {
      return HasPendingCdpCallsForPageOnUiThread(page_id);
    });

    space_manager_->SetEventCallback(
        [this](const std::string& event_name, const std::string& params_json,
               std::optional<uint64_t> recipient) {
          if (!uds_server_ || !space_manager_) return;
          auto params = base::JSONReader::ReadDict(params_json, base::JSON_PARSE_RFC);
          if (!params) return;
          // Resolve on the UI thread before enqueuing. Close/release paths
          // capture the old connection before removing the page or its lease.
          const auto* pid = params->FindString("pageId");
          if (!recipient && pid) recipient = space_manager_->PageRecipient(*pid);
          if (!recipient && !pid && event_name == "agent.updated") {
            if (const auto* aid = params->FindString("agentId")) {
              for (const auto& agent : space_manager_->ListAgents()) {
                if (agent.agent_id == *aid) recipient = agent.connection_id;
              }
            }
          }
          const bool page_scoped = pid != nullptr;
          base::DictValue frame;
          frame.Set("event", event_name);
          frame.Set("params", std::move(*params));
          if (recipient) {
            uds_server_->SendEventTo(*recipient, SerializeJson(frame));
          } else if (!page_scoped && event_name == "takeover.changed") {
            // A space-wide state transition contains no page payload.
            const auto* sid = frame.FindDict("params")->FindString("spaceId");
            if (!sid) return;
            std::set<uint64_t> recipients{0};
            for (const auto& page : space_manager_->ListPages(*sid)) {
              auto target = space_manager_->PageRecipient(page.page_id);
              if (target) recipients.insert(*target);
            }
            const auto json = SerializeJson(frame);
            for (auto id : recipients) uds_server_->SendEventTo(id, json);
          }
        });
  }

  if (!uds_server_) {
    uds_server_ = std::make_unique<core::UdsPosixServer>(
        socket_path_.value(),
        [this](uint64_t conn_id, int32_t peer_pid, const std::string& req) {
          return HandleUdsRequestOnWorkerThread(conn_id, peer_pid, req);
        },
        [this]() { return BuildReconnectReplayEventsOnWorkerThread(); },
        [this](uint64_t conn_id) {
          HandleUdsDisconnectOnWorkerThread(conn_id);
        });

    std::string err;
    if (!uds_server_->Start(&err)) {
      LOG(ERROR) << "[gador] Failed to start UDS server on "
                 << socket_path_.value() << ": " << err;
      uds_server_.reset();
    } else {
      LOG(INFO) << "[gador] UDS control plane listening (0600) at "
                << socket_path_.value();
    }
    content::SetAgentWorkerWebSocketBlockCallback(
        base::BindRepeating(&MaybeBlockAgentWorkerWebSocket));
    content::SetAgentHardwareProfileCallback(
        base::BindRepeating(&ResolveAgentHardwareProfileForContent));
    content::SetAgentGpcEnabledCallback(
        base::BindRepeating(&ResolveAgentGpcEnabledForContent));
  }
}

void ChromeBrowserMainExtraPartsAgentKernel::PostMainMessageLoopRun() {
  shutting_down_.store(true);
  content::SetAgentWorkerWebSocketBlockCallback({});
  content::SetAgentHardwareProfileCallback({});
  content::SetAgentGpcEnabledCallback({});
  FailAllPendingCdpCallsOnUiThread();
  if (space_manager_) {
    space_manager_->SetEventCallback({});
    space_manager_->SetPageDetachHook({});
    space_manager_->SetPageBusyQueryHook({});
  }
  if (uds_server_) {
    uds_server_->Stop();
    uds_server_.reset();
  }
  cdp_bridge_.reset();
  space_manager_ = nullptr;
  profile_ = nullptr;
  background_.reset();
  network_tunnel_provider_.reset();
}

std::string
ChromeBrowserMainExtraPartsAgentKernel::HandleUdsRequestOnWorkerThread(
    uint64_t connection_id,
    int32_t peer_pid,
    const std::string& request_json) {
  if (shutting_down_.load() || !ui_task_runner_) {
    return MakeErrorReply(0, "ERR_INTERNAL", "Browser kernel is shutting down");
  }
  auto promise = std::make_shared<std::promise<std::string>>();
  auto future = promise->get_future();

  // The RAII guard lives INSIDE the posted task: if the task is dropped
  // (queue teardown, PostTask failure) its destructor still fulfils the
  // promise, so future.get() below can never throw broken_promise.
  ui_task_runner_->PostTask(
      FROM_HERE,
      base::BindOnce(
          &ChromeBrowserMainExtraPartsAgentKernel::DispatchRequestOnUiThread,
          base::Unretained(this), connection_id, peer_pid, request_json,
          ScopedReplyPromise(std::move(promise))));

  // 分片等待 UI 线程回复，确保 PostMainMessageLoopRun 置位 shutting_down_ 后
  // 工作线程在 25ms 内立即退出，避免与 UdsPosixServer::Stop() 的 thread::join 死锁。
  const auto deadline = std::chrono::steady_clock::now() + kUiDispatchTimeout;
  constexpr auto kShutdownPollSlice = std::chrono::milliseconds(25);
  while (true) {
    if (shutting_down_.load(std::memory_order_acquire)) {
      return MakeErrorReply(0, "ERR_INTERNAL", "Browser kernel is shutting down");
    }
    const auto now = std::chrono::steady_clock::now();
    if (now >= deadline) {
      return MakeErrorReply(0, "ERR_INTERNAL", "Kernel UI dispatch timed out");
    }
    const auto remaining = deadline - now;
    const auto slice =
        remaining < kShutdownPollSlice ? remaining : kShutdownPollSlice;
    if (future.wait_for(slice) == std::future_status::ready) {
      return future.get();
    }
  }
}

void ChromeBrowserMainExtraPartsAgentKernel::HandleUdsDisconnectOnWorkerThread(
    uint64_t connection_id) {
  if (shutting_down_.load() || !ui_task_runner_) {
    return;
  }
  ui_task_runner_->PostTask(
      FROM_HERE,
      base::BindOnce(
          [](ChromeBrowserMainExtraPartsAgentKernel* self, uint64_t cid) {
            if (!self->shutting_down_.load()) {
              self->latched_agent_conns_.erase(cid);
              if (self->space_manager_) {
                self->space_manager_->OnConnectionDisconnected(cid);
              }
            }
          },
          base::Unretained(this), connection_id));
}

std::vector<std::string> ChromeBrowserMainExtraPartsAgentKernel::
    BuildReconnectReplayEventsOnWorkerThread() {
  if (shutting_down_.load() || !ui_task_runner_) {
    return {};
  }
  auto promise = std::make_shared<std::promise<std::vector<std::string>>>();
  auto future = promise->get_future();

  ui_task_runner_->PostTask(
      FROM_HERE,
      base::BindOnce(
          [](ChromeBrowserMainExtraPartsAgentKernel* self,
             ScopedReplayPromise guard) {
            std::vector<std::string> out;
            if (!self->shutting_down_.load() && self->space_manager_) {
              for (const auto& [page_id, dialog] :
                   self->space_manager_->ListOpenDialogs()) {
                // A fresh socket has no Agent identity. Only legacy dialogs
                // that have never belonged to an Agent can be replayed here.
                if (self->space_manager_->PageRecipient(page_id) != 0) continue;
                base::DictValue params;
                params.Set("pageId", page_id);
                params.Set("type", dialog.type);
                params.Set("message", dialog.message);
                params.Set("defaultPrompt", dialog.default_prompt);
                params.Set("url", dialog.url);
                params.Set("replayed", true);

                base::DictValue evt;
                evt.Set("event", "dialog.opened");
                evt.Set("params", std::move(params));
                out.push_back(SerializeJson(evt));
              }
            }
            guard.Resolve(std::move(out));
          },
          base::Unretained(this), ScopedReplayPromise(std::move(promise))));

  const auto deadline =
      std::chrono::steady_clock::now() + std::chrono::seconds(5);
  constexpr auto kShutdownPollSlice = std::chrono::milliseconds(25);
  while (true) {
    if (shutting_down_.load(std::memory_order_acquire)) {
      return {};
    }
    const auto now = std::chrono::steady_clock::now();
    if (now >= deadline) {
      return {};
    }
    const auto remaining = deadline - now;
    const auto slice =
        remaining < kShutdownPollSlice ? remaining : kShutdownPollSlice;
    if (future.wait_for(slice) == std::future_status::ready) {
      return future.get();
    }
  }
}

void ChromeBrowserMainExtraPartsAgentKernel::DispatchRequestOnUiThread(
    uint64_t connection_id,
    int32_t peer_pid,
    const std::string& request_json,
    ScopedReplyPromise reply_guard) {
  if (shutting_down_.load() || !space_manager_ ||
      space_manager_->is_terminating()) {
    reply_guard.Resolve(
        MakeErrorReply(0, "ERR_INTERNAL", "AgentSpaceManager unavailable"));
    return;
  }

  auto parsed = base::JSONReader::ReadDict(request_json, base::JSON_PARSE_RFC);
  if (!parsed.has_value()) {
    reply_guard.Resolve(
        MakeErrorReply(0, "ERR_INVALID_PARAMS", "Malformed JSON request"));
    return;
  }

  const int64_t id = parsed->FindInt("id").value_or(0);
  reply_guard.set_id(id);
  const std::string* method_ptr = parsed->FindString("method");
  if (!method_ptr || method_ptr->empty()) {
    reply_guard.Resolve(
        MakeErrorReply(id, "ERR_INVALID_PARAMS", "Missing method"));
    return;
  }
  const std::string& method = *method_ptr;
  const base::DictValue empty_params;
  const base::DictValue& params =
      parsed->FindDict("params") ? *parsed->FindDict("params") : empty_params;

  space_manager_->SweepExpiredAgents();

  std::string caller_agent_id;
  const bool is_latched_agent =
      connection_id != 0 && latched_agent_conns_.contains(connection_id);
  if (auto sess = space_manager_->FindAgentByConnection(connection_id);
      sess.has_value()) {
    caller_agent_id = sess->agent_id;
    space_manager_->HeartbeatAgent(caller_agent_id);
  } else if (!is_latched_agent) {
    if (const std::string* caid = params.FindString("callerAgentId");
        caid && !caid->empty()) {
      caller_agent_id = *caid;
      space_manager_->HeartbeatAgent(caller_agent_id);
    }
  }
  const bool explicit_host =
      !is_latched_agent && params.FindBool("fromHost").value_or(false);
  const std::string* caller_role = params.FindString("callerRole");
  const bool caller_marked_agent = caller_role && *caller_role == "agent";
  const bool is_host =
      explicit_host && !caller_marked_agent && caller_agent_id.empty();
  const bool is_host_or_legacy =
      is_host || (!is_latched_agent && !caller_marked_agent &&
                  caller_agent_id.empty());

  if (method == "agent.capabilities") {
    const bool view_mount_available =
        space_manager_ && space_manager_->IsViewMountAvailable();
    base::ListValue features;
    features.Append("dual-mode-auth");
    features.Append("detached-agent-space");
    if (view_mount_available) {
      features.Append("hot-view-mount");
    }
    features.Append("non-blocking-dialogs");
    features.Append("independent-vpn-tunnel");
    features.Append("ipv6-optimization");
    features.Append("webmcp-ready");
    features.Append("windowless-daemon");
    features.Append("credential-payment-guard");
    features.Append("native-views-ui-bridge");
    features.Append("multi-agent-waiting-room");
    features.Append("exclusive-page-lease");
    features.Append("owner-only-page-events");
    features.Append("page-change-events");
    features.Append("persistent-ai-page-pool");
    features.Append("cross-domain-host-approval");
    features.Append("global-allowed-domains");
    features.Append("takeover-approve-pending-navigation");
    features.Append("egress-domain-audit-guard");
    features.Append("space-write-policy");
    features.Append("account-sensitive-guard");
    features.Append("builtin-readonly-snapshot");
    features.Append("named-identity-profile");
    features.Append("scoped-cookie-projection");
    features.Append("cookie-auth-status");
    features.Append("request-login-handoff");

    base::ListValue auth_modes;
    auth_modes.Append("shared");
    auth_modes.Append("private");

    base::ListValue supported_auth_modes;
    supported_auth_modes.Append("shared");
    supported_auth_modes.Append("private");
    supported_auth_modes.Append("scoped");
    supported_auth_modes.Append("identity");

    base::ListValue egress_policies;
    egress_policies.Append("audit");
    egress_policies.Append("enforce_exfil");
    egress_policies.Append("enforce_strict");

    base::ListValue write_policies;
    write_policies.Append("read_only");
    write_policies.Append("confirm");
    write_policies.Append("full");

    base::ListValue net_policies;
    net_policies.Append("strict_tunnel");
    net_policies.Append("direct_only");
    net_policies.Append("custom");

    base::DictValue res;
    res.Set("protocolVersion", "0.1.0");
    res.Set("chromiumVersion", "158.0.8127.36");
    res.Set("runtimeMode", daemon_mode_ ? "daemon" : "desktop");
    res.Set("windowShownByDefault", !daemon_mode_);
    res.Set("viewMountAvailable", view_mount_available);
    res.Set("features", std::move(features));
    res.Set("authModes", std::move(auth_modes));
    res.Set("supportedAuthModes", std::move(supported_auth_modes));
    res.Set("egressPolicies", std::move(egress_policies));
    res.Set("writePolicies", std::move(write_policies));
    res.Set("networkPolicies", std::move(net_policies));
    reply_guard.Resolve(MakeOkReply(id, std::move(res)));
    return;
  }

  if (method == "agent.register") {
    const std::string name =
        params.FindString("agentName") ? *params.FindString("agentName") : "";
    const std::string ctype = params.FindString("clientType")
                                  ? *params.FindString("clientType")
                                  : "mcp";
    const int64_t ttl =
        static_cast<int64_t>(params.FindDouble("leaseTtlMs").value_or(30000));
    const std::string pref_id =
        params.FindString("agentId") ? *params.FindString("agentId") : "";
    const int32_t eff_pid =
        peer_pid > 0 ? peer_pid : params.FindInt("peerPid").value_or(0);
    if (connection_id != 0) {
      latched_agent_conns_.insert(connection_id);
      if (uds_server_) uds_server_->MarkAgent(connection_id);
    }
    auto sess = space_manager_->RegisterAgent(name, ctype, connection_id,
                                              eff_pid, ttl, pref_id);
    reply_guard.Resolve(MakeOkReply(id, AgentToDict(sess)));
    return;
  }

  if (method == "agent.heartbeat") {
    const std::string req_aid =
        params.FindString("agentId") ? *params.FindString("agentId") : "";
    if (is_latched_agent && !req_aid.empty() && req_aid != caller_agent_id) {
      reply_guard.Resolve(MakeErrorReply(
          id, "ERR_HOST_ONLY_METHOD",
          "AI agent cannot send heartbeat on behalf of another agent"));
      return;
    }
    const std::string aid = !req_aid.empty() ? req_aid : caller_agent_id;
    AgentSessionInfo sess;
    auto st = space_manager_->HeartbeatAgent(aid, &sess);
    if (!st.ok) {
      reply_guard.Resolve(MakeErrorReply(id, st.error_code, st.message));
      return;
    }
    reply_guard.Resolve(MakeOkReply(id, AgentToDict(sess)));
    return;
  }

  if (method == "agent.unregister") {
    const std::string req_aid =
        params.FindString("agentId") ? *params.FindString("agentId") : "";
    if (is_latched_agent && !req_aid.empty() && req_aid != caller_agent_id) {
      reply_guard.Resolve(MakeErrorReply(
          id, "ERR_HOST_ONLY_METHOD",
          "Only the host can forcibly unregister another AI agent"));
      return;
    }
    const std::string aid = !req_aid.empty() ? req_aid : caller_agent_id;
    std::vector<std::string> released;
    auto st = space_manager_->UnregisterAgent(aid, &released);
    if (!st.ok) {
      reply_guard.Resolve(MakeErrorReply(id, st.error_code, st.message));
      return;
    }
    base::ListValue rel;
    for (const auto& pid : released) rel.Append(pid);
    base::DictValue res;
    res.Set("unregistered", true);
    res.Set("agentId", aid);
    res.Set("releasedPages", std::move(rel));
    reply_guard.Resolve(MakeOkReply(id, std::move(res)));
    return;
  }

  if (method == "agent.list") {
    auto agents = space_manager_->ListAgents();
    base::ListValue list;
    int waiting_count = 0;
    for (const auto& a : agents) {
      if (a.state == "waiting") ++waiting_count;
      if (!is_host && (!caller_agent_id.empty() || is_latched_agent) &&
          a.agent_id != caller_agent_id) {
        continue;
      }
      list.Append(AgentToDict(a));
    }
    base::DictValue res;
    res.Set("agents", std::move(list));
    res.Set("waitingCount", waiting_count);
    res.Set("totalCount", static_cast<int>(agents.size()));
    reply_guard.Resolve(MakeOkReply(id, std::move(res)));
    return;
  }

  if (method == "page.assign") {
    if (!is_host_or_legacy) {
      reply_guard.Resolve(MakeErrorReply(
          id, "ERR_HOST_ONLY_METHOD",
          "page.assign is restricted to the host"));
      return;
    }
    const std::string aid =
        params.FindString("agentId") ? *params.FindString("agentId") : "";
    const std::string pid =
        params.FindString("pageId") ? *params.FindString("pageId") : "";
    std::optional<bool> persist = params.FindBool("persistent");
    std::optional<bool> auto_c = params.FindBool("autoClaim");
    auto extra = ExtractStringList(params.FindList("allowedDomains"));

    PageSnapshot page;
    KernelOpResult st;
    if (!pid.empty()) {
      st = space_manager_->AssignPage(pid, aid, persist, auto_c, extra, &page);
    } else if (std::optional<int> idx = params.FindInt("tabIndex");
               idx.has_value()) {
      content::WebContents* target_wc = nullptr;
      for (const auto& t : space_manager_->ListNativeTabs()) {
        if (t.tab_index == *idx) {
          target_wc = t.web_contents.get();
          break;
        }
      }
      st = space_manager_->AssignNativeTab(target_wc, aid, persist, auto_c,
                                           extra, &page);
    } else {
      st = space_manager_->AssignNativeTab(space_manager_->GetActiveNativeTab(),
                                           aid, persist, auto_c, extra, &page);
    }
    if (!st.ok) {
      reply_guard.Resolve(MakeErrorReply(id, st.error_code, st.message));
      return;
    }
    reply_guard.Resolve(MakeOkReply(id, PageToDict(page)));
    return;
  }

  if (method == "page.release") {
    const std::string pid =
        params.FindString("pageId") ? *params.FindString("pageId") : "";
    std::optional<bool> keep_p = params.FindBool("keepPersistent");
    PageSnapshot page;
    auto st = space_manager_->ReleasePage(pid, caller_agent_id, is_host, keep_p,
                                          &page);
    if (!st.ok) {
      reply_guard.Resolve(MakeErrorReply(id, st.error_code, st.message));
      return;
    }
    reply_guard.Resolve(MakeOkReply(id, PageToDict(page)));
    return;
  }

  if (method == "page.setPersistent") {
    if (!is_host_or_legacy) {
      reply_guard.Resolve(MakeErrorReply(
          id, "ERR_HOST_ONLY_METHOD",
          "page.setPersistent is restricted to the host"));
      return;
    }
    const std::string pid =
        params.FindString("pageId") ? *params.FindString("pageId") : "";
    const bool persist = params.FindBool("persistent").value_or(true);
    const bool auto_c = params.FindBool("autoClaim").value_or(true);
    auto extra = ExtractStringList(params.FindList("allowedDomains"));
    PageSnapshot page;
    KernelOpResult st;
    if (!pid.empty()) {
      st = space_manager_->SetPagePersistent(pid, persist, auto_c, extra, &page);
    } else if (std::optional<int> idx = params.FindInt("tabIndex");
               idx.has_value()) {
      content::WebContents* target_wc = nullptr;
      for (const auto& t : space_manager_->ListNativeTabs()) {
        if (t.tab_index == *idx) {
          target_wc = t.web_contents.get();
          break;
        }
      }
      st = space_manager_->SetNativeTabPersistent(target_wc, persist, auto_c,
                                                  extra, &page);
    } else {
      st = space_manager_->SetNativeTabPersistent(
          space_manager_->GetActiveNativeTab(), persist, auto_c, extra, &page);
    }
    if (!st.ok) {
      reply_guard.Resolve(MakeErrorReply(id, st.error_code, st.message));
      return;
    }
    reply_guard.Resolve(MakeOkReply(id, PageToDict(page)));
    return;
  }

  if (method == "page.claim") {
    const std::string aid =
        !is_latched_agent && params.FindString("agentId")
            ? *params.FindString("agentId")
            : caller_agent_id;
    std::optional<std::string> pref_pid;
    if (const std::string* p = params.FindString("pageId"); p && !p->empty()) {
      pref_pid = *p;
    }
    PageSnapshot page;
    bool assigned = false;
    auto st = space_manager_->ClaimPage(aid, pref_pid, &page, &assigned);
    if (!st.ok) {
      reply_guard.Resolve(MakeErrorReply(id, st.error_code, st.message));
      return;
    }
    base::DictValue res;
    res.Set("assigned", assigned);
    res.Set("waiting", !assigned);
    if (assigned) {
      res.Set("page", PageToDict(page));
    } else {
      res.Set("agentId", aid);
      res.Set("message",
              "Agent is in the Waiting Room; please assign a tab from the "
              "Gador toolbar or Settings -> AI");
    }
    reply_guard.Resolve(MakeOkReply(id, std::move(res)));
    return;
  }

  if (method == "page.listPendingNavigations") {
    std::optional<std::string> pid;
    if (const std::string* p = params.FindString("pageId"); p && !p->empty()) {
      pid = *p;
    }
    base::ListValue list;
    for (const auto& req : space_manager_->ListPendingNavigations(pid)) {
      if (!is_host && !caller_agent_id.empty() && req.agent_id != caller_agent_id) {
        continue;
      }
      list.Append(PendingNavToDict(req));
    }
    base::DictValue res;
    res.Set("requests", std::move(list));
    reply_guard.Resolve(MakeOkReply(id, std::move(res)));
    return;
  }

  if (method == "page.approveNavigation") {
    if (!is_host_or_legacy) {
      reply_guard.Resolve(MakeErrorReply(
          id, "ERR_HOST_ONLY_METHOD",
          "page.approveNavigation is restricted to the host"));
      return;
    }
    const std::string req_id =
        params.FindString("requestId") ? *params.FindString("requestId") : "";
    const std::string decision = params.FindString("decision")
                                     ? *params.FindString("decision")
                                     : "allow_once";
    const bool execute_now = params.FindBool("executeNow").value_or(true);
    const bool persist_global = params.FindBool("persistGlobal").value_or(false);
    PendingNavApprovalInfo resolved;
    auto st = space_manager_->ResolveNavigationApproval(
        req_id, decision, execute_now, &resolved, persist_global);
    if (!st.ok) {
      reply_guard.Resolve(MakeErrorReply(id, st.error_code, st.message));
      return;
    }
    base::DictValue res;
    res.Set("resolved", true);
    res.Set("decision", decision);
    res.Set("persistGlobal", persist_global);
    res.Set("request", PendingNavToDict(resolved));
    reply_guard.Resolve(MakeOkReply(id, std::move(res)));
    return;
  }

  if (method == "navigation.getAllowedDomains") {
    if (!is_host) {
      reply_guard.Resolve(MakeErrorReply(
          id, "ERR_HOST_ONLY_METHOD",
          "navigation.getAllowedDomains is restricted to the host"));
      return;
    }
    base::DictValue res;
    res.Set("domains",
            DomainsToList(space_manager_->GetGlobalAllowedDomains()));
    reply_guard.Resolve(MakeOkReply(id, std::move(res)));
    return;
  }

  if (method == "navigation.addAllowedDomain") {
    if (!is_host) {
      reply_guard.Resolve(MakeErrorReply(
          id, "ERR_HOST_ONLY_METHOD",
          "navigation.addAllowedDomain is restricted to the host"));
      return;
    }
    const std::string domain =
        params.FindString("domain") ? *params.FindString("domain") : "";
    std::string normalized;
    bool was_added = false;
    auto st = space_manager_->AddGlobalAllowedDomain(domain, &normalized,
                                                     &was_added);
    if (!st.ok) {
      reply_guard.Resolve(MakeErrorReply(id, st.error_code, st.message));
      return;
    }
    base::DictValue res;
    res.Set("added", was_added);
    res.Set("domain", normalized);
    res.Set("domains",
            DomainsToList(space_manager_->GetGlobalAllowedDomains()));
    reply_guard.Resolve(MakeOkReply(id, std::move(res)));
    return;
  }

  if (method == "navigation.removeAllowedDomain") {
    if (!is_host) {
      reply_guard.Resolve(MakeErrorReply(
          id, "ERR_HOST_ONLY_METHOD",
          "navigation.removeAllowedDomain is restricted to the host"));
      return;
    }
    const std::string domain =
        params.FindString("domain") ? *params.FindString("domain") : "";
    bool removed = false;
    auto st = space_manager_->RemoveGlobalAllowedDomain(domain, &removed);
    if (!st.ok) {
      reply_guard.Resolve(MakeErrorReply(id, st.error_code, st.message));
      return;
    }
    base::DictValue res;
    res.Set("removed", removed);
    res.Set("domains",
            DomainsToList(space_manager_->GetGlobalAllowedDomains()));
    reply_guard.Resolve(MakeOkReply(id, std::move(res)));
    return;
  }

  if (method == "navigation.setAllowedDomains") {
    if (!is_host) {
      reply_guard.Resolve(MakeErrorReply(
          id, "ERR_HOST_ONLY_METHOD",
          "navigation.setAllowedDomains is restricted to the host"));
      return;
    }
    const base::ListValue* list = params.FindList("domains");
    if (!list) {
      reply_guard.Resolve(MakeErrorReply(
          id, "ERR_INVALID_PARAMS", "domains must be an array of strings"));
      return;
    }
    std::vector<std::string> domains;
    domains.reserve(list->size());
    for (const auto& entry : *list) {
      if (!entry.is_string()) {
        reply_guard.Resolve(MakeErrorReply(
            id, "ERR_INVALID_PARAMS", "domains must be an array of strings"));
        return;
      }
      domains.push_back(entry.GetString());
    }
    auto st = space_manager_->SetGlobalAllowedDomains(domains);
    if (!st.ok) {
      reply_guard.Resolve(MakeErrorReply(id, st.error_code, st.message));
      return;
    }
    base::DictValue res;
    res.Set("domains",
            DomainsToList(space_manager_->GetGlobalAllowedDomains()));
    reply_guard.Resolve(MakeOkReply(id, std::move(res)));
    return;
  }

  if (method == "space.create") {
    const std::string* am = params.FindString("authMode");
    const std::string identity =
        params.FindString("identity") ? *params.FindString("identity") : "";
    if (!am && identity.empty()) {
      reply_guard.Resolve(MakeErrorReply(
          id, "ERR_INVALID_PARAMS",
          "authMode must be shared, private, scoped, or identity"));
      return;
    }
    // An explicitly provided authMode other than "identity" must NEVER be
    // silently overridden by a named identity (matches mock-kernel-server).
    if (am && !identity.empty() && *am != "identity") {
      reply_guard.Resolve(MakeErrorReply(
          id, "ERR_INVALID_PARAMS",
          "identity requires authMode=identity (or omit authMode)"));
      return;
    }

    CreateSpaceOptions opts;
    if (am) {
      if (*am == "shared") {
        opts.auth_mode = AuthMode::kShared;
      } else if (*am == "private") {
        opts.auth_mode = AuthMode::kPrivate;
      } else if (*am == "scoped") {
        opts.auth_mode = AuthMode::kScoped;
      } else if (*am == "identity") {
        opts.auth_mode = AuthMode::kIdentity;
      } else {
        reply_guard.Resolve(MakeErrorReply(
            id, "ERR_INVALID_PARAMS",
            "authMode must be shared, private, scoped, or identity"));
        return;
      }
    } else {
      opts.auth_mode = AuthMode::kIdentity;
    }

    opts.name = params.FindString("name") ? *params.FindString("name") : "";
    opts.identity = identity;
    opts.inherit_domains = ExtractStringList(params.FindList("inheritDomains"));
    opts.write_back = params.FindBool("writeBack").value_or(false);
    if (const base::DictValue* v = params.FindDict("viewport")) {
      opts.default_viewport = gfx::Size(v->FindInt("width").value_or(1280),
                                        v->FindInt("height").value_or(800));
    }

    space_manager_->CreateSpaceWithOptions(
        opts, base::BindOnce(
                  [](int64_t req_id, ScopedReplyPromise guard, KernelOpResult st,
                     std::optional<SpaceSnapshot> snap) {
                    if (!st.ok || !snap.has_value()) {
                      guard.Resolve(
                          MakeErrorReply(req_id, st.error_code, st.message));
                      return;
                    }
                    guard.Resolve(MakeOkReply(req_id, SpaceToDict(*snap)));
                  },
                  id, std::move(reply_guard)));
    return;
  }

  if (method == "space.list") {
    auto domains = ExtractStringList(params.FindList("domains"));
    auto auth_hints = ExtractAuthHints(params.FindList("authHints"));
    if (domains.empty()) {
      base::ListValue list;
      for (const auto& s : space_manager_->ListSpaces()) {
        list.Append(SpaceToDict(s));
      }
      base::DictValue res;
      res.Set("spaces", std::move(list));
      reply_guard.Resolve(MakeOkReply(id, std::move(res)));
      return;
    }
    space_manager_->ListSpacesWithAuthAsync(
        domains, auth_hints,
        base::BindOnce(
            [](int64_t req_id, ScopedReplyPromise guard,
               std::vector<SpaceWithAuthSummary> entries) {
              base::ListValue list;
              for (const auto& entry : entries) {
                list.Append(SpaceToDict(entry.space, &entry.auth_statuses));
              }
              base::DictValue res;
              res.Set("spaces", std::move(list));
              guard.Resolve(MakeOkReply(req_id, std::move(res)));
            },
            id, std::move(reply_guard)));
    return;
  }

  if (method == "space.authStatus") {
    const std::string sid =
        params.FindString("spaceId") ? *params.FindString("spaceId") : "";
    const base::ListValue* domains_list = params.FindList("domains");
    if (!domains_list) {
      reply_guard.Resolve(MakeErrorReply(
          id, "ERR_INVALID_PARAMS", "domains must be an array of strings"));
      return;
    }
    auto domains = ExtractStringList(domains_list);
    if (domains.empty()) {
      reply_guard.Resolve(MakeErrorReply(
          id, "ERR_INVALID_PARAMS",
          "domains must be a non-empty array of strings"));
      return;
    }
    auto auth_hints = ExtractAuthHints(params.FindList("authHints"));
    space_manager_->EvaluateSpaceAuthStatusAsync(
        sid, domains, auth_hints,
        base::BindOnce(
            [](int64_t req_id, std::string space_id, ScopedReplyPromise guard,
               KernelOpResult st,
               std::vector<core::DomainAuthStatus> statuses) {
              if (!st.ok) {
                guard.Resolve(
                    MakeErrorReply(req_id, st.error_code, st.message));
                return;
              }
              base::ListValue list;
              for (const auto& item : statuses) {
                list.Append(DomainAuthStatusToDict(item));
              }
              base::DictValue res;
              res.Set("spaceId", space_id);
              res.Set("domains", std::move(list));
              guard.Resolve(MakeOkReply(req_id, std::move(res)));
            },
            id, sid, std::move(reply_guard)));
    return;
  }

  if (method == "space.requestLogin") {
    const std::string sid =
        params.FindString("spaceId") ? *params.FindString("spaceId") : "";
    const std::string domain =
        params.FindString("domain") ? *params.FindString("domain") : "";
    const std::string login_url =
        params.FindString("loginUrl") ? *params.FindString("loginUrl") : "";
    auto auth_hints = ExtractAuthHints(params.FindList("authHints"));
    // Guard the double -> int64_t cast: NaN / +-inf / huge values would be
    // undefined behavior, so clamp in double space first (same window as
    // LoginHandoffWatcher).
    const double raw_stable_ms = params.FindDouble("stableMs").value_or(1500.0);
    const int64_t stable_ms = static_cast<int64_t>(
        std::clamp(std::isfinite(raw_stable_ms) ? raw_stable_ms : 1500.0, 500.0,
                   5000.0));

    PageSnapshot page;
    std::string effective_url;
    auto st = space_manager_->RequestLogin(
        sid, domain, login_url, auth_hints, stable_ms, &page, &effective_url);
    if (!st.ok) {
      reply_guard.Resolve(MakeErrorReply(id, st.error_code, st.message));
      return;
    }
    base::DictValue res;
    res.Set("ok", true);
    res.Set("spaceId", sid);
    res.Set("pageId", page.page_id);
    res.Set("domain", core::NormalizeDomain(domain));
    res.Set("loginUrl", effective_url);
    res.Set("controlState", "USER_ACTIVE");
    res.Set("viewMounted", page.view_mounted);
    reply_guard.Resolve(MakeOkReply(id, std::move(res)));
    return;
  }

  if (method == "space.completeLogin") {
    // Security invariant: an AI agent must NEVER be able to hand a human
    // takeover back by itself (USER_ACTIVE bypass).
    if (!is_host_or_legacy) {
      reply_guard.Resolve(MakeErrorReply(
          id, "ERR_HOST_ONLY_METHOD",
          "space.completeLogin is restricted to the host (AI agents cannot "
          "release a human takeover)"));
      return;
    }
    const std::string sid =
        params.FindString("spaceId") ? *params.FindString("spaceId") : "";
    const std::string trigger =
        (params.FindString("trigger") && !params.FindString("trigger")->empty())
            ? *params.FindString("trigger")
            : "manual";
    auto st = space_manager_->CompleteLogin(sid, trigger,
                                            /*defer_view_destroy=*/false);
    if (!st.ok) {
      reply_guard.Resolve(MakeErrorReply(id, st.error_code, st.message));
      return;
    }
    base::DictValue res;
    res.Set("ok", true);
    res.Set("spaceId", sid);
    res.Set("controlState", "AGENT_RUNNING");
    res.Set("trigger", trigger);
    reply_guard.Resolve(MakeOkReply(id, std::move(res)));
    return;
  }

  if (method == "space.close") {
    const std::string sid =
        params.FindString("spaceId") ? *params.FindString("spaceId") : "";
    auto st = space_manager_->CloseSpace(sid);
    if (!st.ok) {
      reply_guard.Resolve(MakeErrorReply(id, st.error_code, st.message));
      return;
    }
    base::DictValue res;
    res.Set("closed", true);
    reply_guard.Resolve(MakeOkReply(id, std::move(res)));
    return;
  }

  if (method == "page.open") {
    const std::string sid =
        params.FindString("spaceId") ? *params.FindString("spaceId") : "";
    const std::string url =
        params.FindString("url") ? *params.FindString("url") : "about:blank";
    std::optional<gfx::Size> vp;
    if (const base::DictValue* v = params.FindDict("viewport")) {
      vp = gfx::Size(v->FindInt("width").value_or(0),
                     v->FindInt("height").value_or(0));
    }
    PageSnapshot page;
    auto st = space_manager_->OpenPage(sid, url, vp, &page, caller_agent_id);
    if (!st.ok) {
      reply_guard.Resolve(MakeErrorReply(id, st.error_code, st.message));
      return;
    }
    reply_guard.Resolve(MakeOkReply(id, PageToDict(page)));
    return;
  }

  if (method == "page.list") {
    std::optional<std::string> sid;
    if (const std::string* s = params.FindString("spaceId")) {
      sid = *s;
    }
    base::ListValue list;
    for (const auto& p :
         space_manager_->ListPagesForCaller(sid, caller_agent_id, is_host)) {
      list.Append(PageToDict(p));
    }
    base::DictValue res;
    res.Set("pages", std::move(list));
    reply_guard.Resolve(MakeOkReply(id, std::move(res)));
    return;
  }

  if (method == "page.close") {
    const std::string pid =
        params.FindString("pageId") ? *params.FindString("pageId") : "";
    auto st = space_manager_->ClosePage(pid, caller_agent_id, is_host);
    if (!st.ok) {
      reply_guard.Resolve(MakeErrorReply(id, st.error_code, st.message));
      return;
    }
    base::DictValue res;
    res.Set("closed", true);
    reply_guard.Resolve(MakeOkReply(id, std::move(res)));
    return;
  }

  if (method == "page.attachView") {
    const std::string pid =
        params.FindString("pageId") ? *params.FindString("pageId") : "";
    const bool interactive = params.FindBool("interactive").value_or(false);
    PageSnapshot page;
    ControlState cstate = ControlState::kAgentRunning;
    auto st = space_manager_->AttachView(pid, interactive, &page, &cstate);
    if (!st.ok) {
      reply_guard.Resolve(MakeErrorReply(id, st.error_code, st.message));
      return;
    }
    base::DictValue res;
    res.Set("pageId", page.page_id);
    res.Set("viewAttached", true);
    res.Set("viewMounted", page.view_mounted);
    res.Set("controlState", ControlStateToString(cstate));
    res.Set("mountCount", static_cast<int>(page.mount_count));
    reply_guard.Resolve(MakeOkReply(id, std::move(res)));
    return;
  }

  if (method == "page.detachView") {
    const std::string pid =
        params.FindString("pageId") ? *params.FindString("pageId") : "";
    PageSnapshot page;
    ControlState cstate = ControlState::kAgentRunning;
    auto st = space_manager_->DetachView(pid, &page, &cstate);
    if (!st.ok) {
      reply_guard.Resolve(MakeErrorReply(id, st.error_code, st.message));
      return;
    }
    base::DictValue res;
    res.Set("pageId", page.page_id);
    res.Set("viewAttached", false);
    res.Set("viewMounted", false);
    res.Set("controlState", ControlStateToString(cstate));
    reply_guard.Resolve(MakeOkReply(id, std::move(res)));
    return;
  }

  if (method == "page.listNativeTabs") {
    base::ListValue list;
    for (const auto& t :
         space_manager_->ListNativeTabsForCaller(caller_agent_id, is_host)) {
      base::DictValue d;
      d.Set("tabIndex", t.tab_index);
      d.Set("url", t.url);
      d.Set("title", t.title);
      d.Set("active", t.active);
      d.Set("aiControlled", t.ai_controlled);
      if (!t.page_id.empty()) {
        d.Set("pageId", t.page_id);
      }
      if (!t.space_id.empty()) {
        d.Set("spaceId", t.space_id);
      }
      d.Set("assignedAgentId", t.assigned_agent_id);
      d.Set("assignedAgentName", t.assigned_agent_name);
      d.Set("persistentOpen", t.persistent_open);
      d.Set("autoClaim", t.auto_claim);
      d.Set("lockedDomain", t.locked_domain);
      base::ListValue adoms;
      for (const auto& dom : t.allowed_domains) adoms.Append(dom);
      d.Set("allowedDomains", std::move(adoms));
      d.Set("pendingNavCount", static_cast<int>(t.pending_nav_count));
      d.Set("aiState", t.ai_state == TabAiState::kRunning
                           ? "AGENT_RUNNING"
                           : (t.ai_state == TabAiState::kPaused ? "USER_ACTIVE"
                                                                : "HUMAN"));
      list.Append(std::move(d));
    }
    base::DictValue res;
    res.Set("tabs", std::move(list));
    reply_guard.Resolve(MakeOkReply(id, std::move(res)));
    return;
  }

  if (method == "page.attachActiveTab") {
    const std::string sid =
        params.FindString("spaceId") ? *params.FindString("spaceId") : "";
    content::WebContents* target_wc = nullptr;
    if (std::optional<int> idx = params.FindInt("tabIndex"); idx.has_value()) {
      for (const auto& t : space_manager_->ListNativeTabs()) {
        if (t.tab_index == *idx) {
          target_wc = t.web_contents.get();
          break;
        }
      }
    } else {
      target_wc = space_manager_->GetActiveNativeTab();
    }
    PageSnapshot page;
    auto st =
        space_manager_->AttachNativeTab(sid, target_wc, &page, is_host);
    if (!st.ok) {
      reply_guard.Resolve(MakeErrorReply(id, st.error_code, st.message));
      return;
    }
    if (!caller_agent_id.empty() && page.assigned_agent_id.empty()) {
      space_manager_->AssignPage(page.page_id, caller_agent_id, std::nullopt,
                                 std::nullopt, {}, &page);
    }
    reply_guard.Resolve(MakeOkReply(id, PageToDict(page)));
    return;
  }

  if (method == "page.detachTab") {
    const std::string pid =
        params.FindString("pageId") ? *params.FindString("pageId") : "";
    KernelOpResult st;
    if (!pid.empty()) {
      st = space_manager_->DetachNativeTabByPageId(pid, caller_agent_id,
                                                   is_host);
    } else {
      if (!is_host) {
        reply_guard.Resolve(MakeErrorReply(
            id, "ERR_INVALID_PARAMS", "pageId is required for AI detachTab"));
        return;
      }
      st = space_manager_->DetachNativeTab(space_manager_->GetActiveNativeTab());
    }
    if (!st.ok) {
      reply_guard.Resolve(MakeErrorReply(id, st.error_code, st.message));
      return;
    }
    base::DictValue res;
    res.Set("detached", true);
    reply_guard.Resolve(MakeOkReply(id, std::move(res)));
    return;
  }

  if (method == "page.focusTab") {
    bool focused = false;
    if (const std::string* pid = params.FindString("pageId");
        pid && !pid->empty()) {
      focused = space_manager_->FocusNativeTabByPageId(*pid);
    } else if (std::optional<int> idx = params.FindInt("tabIndex");
               idx.has_value()) {
      focused = space_manager_->FocusNativeTabByIndex(*idx);
    } else {
      focused = space_manager_->FocusNextAiNativeTab();
    }
    base::DictValue res;
    res.Set("focused", focused);
    reply_guard.Resolve(MakeOkReply(id, std::move(res)));
    return;
  }

  if (method == "takeover.request") {
    const std::string sid =
        params.FindString("spaceId") ? *params.FindString("spaceId") : "";
    std::optional<std::string> pid;
    if (const std::string* p = params.FindString("pageId")) {
      pid = *p;
    }
    const std::string reason = params.FindString("reason")
                                   ? *params.FindString("reason")
                                   : "user_requested";
    const bool approve_pending =
        params.FindBool("approvePendingNavigation").value_or(false);
    const std::string nav_req_id =
        params.FindString("requestId") ? *params.FindString("requestId") : "";
    // Approving a queued cross-domain navigation is a host-only privilege:
    // reject before touching the control state or the pending queue.
    if (approve_pending && !is_host) {
      reply_guard.Resolve(MakeErrorReply(
          id, "ERR_HOST_ONLY_METHOD",
          "takeover.request with approvePendingNavigation is restricted to "
          "the host"));
      return;
    }
    if (approve_pending && !nav_req_id.empty()) {
      for (const auto& req : space_manager_->ListPendingNavigations()) {
        if (req.request_id == nav_req_id) {
          const bool page_mismatch =
              pid.has_value() && !pid->empty() && req.page_id != *pid;
          auto req_space = space_manager_->GetSpaceIdForPage(req.page_id);
          const bool space_mismatch = !req_space.has_value() || *req_space != sid;
          if (page_mismatch || space_mismatch) {
            reply_guard.Resolve(MakeErrorReply(
                id, "ERR_TARGET_OUT_OF_SCOPE",
                "requestId does not belong to the target space/page"));
            return;
          }
          break;
        }
      }
    }
    auto st = space_manager_->RequestTakeover(sid, pid, reason);
    if (!st.ok) {
      reply_guard.Resolve(MakeErrorReply(id, st.error_code, st.message));
      return;
    }

    int approved_nav_count = 0;
    std::vector<std::string> resolved_nav_ids;
    if (approve_pending) {
      // Target: the explicit requestId when given, otherwise the most recent
      // pending navigation of pageId (or of the whole space when no pageId).
      auto nav_seq = [](const std::string& rid) -> uint64_t {
        if (rid.rfind("nav_", 0) != 0) {
          return 0;
        }
        uint64_t seq = 0;
        for (size_t i = 4; i < rid.size(); ++i) {
          if (rid[i] < '0' || rid[i] > '9') {
            return 0;
          }
          seq = seq * 10 + static_cast<uint64_t>(rid[i] - '0');
        }
        return seq;
      };
      std::optional<PendingNavApprovalInfo> target;
      if (!nav_req_id.empty()) {
        for (const auto& req : space_manager_->ListPendingNavigations()) {
          if (req.request_id == nav_req_id) {
            target = req;
            break;
          }
        }
      } else {
        const bool has_page = pid.has_value() && !pid->empty();
        uint64_t best_seq = 0;
        for (const auto& req : space_manager_->ListPendingNavigations(
                 has_page ? pid : std::nullopt)) {
          if (!has_page) {
            auto req_space = space_manager_->GetSpaceIdForPage(req.page_id);
            if (!req_space.has_value() || *req_space != sid) {
              continue;
            }
          }
          const uint64_t seq = nav_seq(req.request_id);
          if (!target.has_value() ||
              req.created_at_ms > target->created_at_ms ||
              (req.created_at_ms == target->created_at_ms && seq > best_seq)) {
            target = req;
            best_seq = seq;
          }
        }
      }
      if (target.has_value()) {
        PendingNavApprovalInfo resolved;
        auto nav_st = space_manager_->ResolveNavigationApproval(
            target->request_id, "allow_once", /*execute_now=*/true, &resolved);
        if (nav_st.ok) {
          ++approved_nav_count;
          resolved_nav_ids.push_back(resolved.request_id);
        } else {
          LOG(WARNING) << "[gador] merged takeover could not resolve pending "
                          "navigation "
                       << target->request_id << ": " << nav_st.error_code
                       << " (" << nav_st.message << ")";
        }
      }
    }

    bool mounted = false;
    if (pid.has_value() && !pid->empty()) {
      if (auto pinfo = space_manager_->GetPage(*pid); pinfo.has_value()) {
        mounted = pinfo->view_mounted;
      }
    }
    base::DictValue res;
    res.Set("spaceId", sid);
    res.Set("controlState", "USER_ACTIVE");
    res.Set("viewMounted", mounted);
    res.Set("approvedNavigationCount", approved_nav_count);
    base::ListValue resolved_list;
    for (const auto& rid : resolved_nav_ids) {
      resolved_list.Append(rid);
    }
    res.Set("resolvedRequestIds", std::move(resolved_list));
    reply_guard.Resolve(MakeOkReply(id, std::move(res)));
    return;
  }

  if (method == "takeover.release") {
    const std::string sid =
        params.FindString("spaceId") ? *params.FindString("spaceId") : "";
    auto st = space_manager_->ReleaseTakeover(sid);
    if (!st.ok) {
      reply_guard.Resolve(MakeErrorReply(id, st.error_code, st.message));
      return;
    }
    base::DictValue res;
    res.Set("spaceId", sid);
    res.Set("controlState", "AGENT_RUNNING");
    reply_guard.Resolve(MakeOkReply(id, std::move(res)));
    return;
  }

  if (method == "dialog.handle") {
    const std::string pid =
        params.FindString("pageId") ? *params.FindString("pageId") : "";
    const bool accept = params.FindBool("accept").value_or(false);
    std::optional<std::string> prompt_text;
    if (const std::string* pt = params.FindString("promptText")) {
      prompt_text = *pt;
    }
    std::string dtype;
    auto st = space_manager_->HandleDialog(pid, accept, prompt_text, &dtype);
    if (!st.ok) {
      reply_guard.Resolve(MakeErrorReply(id, st.error_code, st.message));
      return;
    }
    base::DictValue res;
    res.Set("handled", true);
    res.Set("dialogType", dtype);
    reply_guard.Resolve(MakeOkReply(id, std::move(res)));
    return;
  }

  if (method == "cdp.send") {
    const std::string pid =
        params.FindString("pageId") ? *params.FindString("pageId") : "";
    const std::string cdp_method =
        params.FindString("cdpMethod") ? *params.FindString("cdpMethod") : "";
    if (cdp_method.empty()) {
      reply_guard.Resolve(
          MakeErrorReply(id, "ERR_INVALID_PARAMS", "Missing cdpMethod"));
      return;
    }

    auto auth = space_manager_->AuthorizeAgentPageAccess(pid, caller_agent_id,
                                                         is_host);
    if (!auth.ok) {
      reply_guard.Resolve(
          MakeErrorReply(id, auth.error_code, auth.message));
      return;
    }
    if (!cdp_bridge_) {
      reply_guard.Resolve(
          MakeErrorReply(id, "ERR_INTERNAL", "AgentCdpBridge not initialized"));
      return;
    }

    const base::DictValue* cdp_params = params.FindDict("cdpParams");
    const std::string cdp_params_json =
        cdp_params ? SerializeJson(*cdp_params) : "{}";
    const std::string page_url = space_manager_->GetPageUrl(pid);
    const bool password_focused = space_manager_->IsPasswordInputFocused(pid);
    auto sec = core::CheckCdpPolicy(cdp_method, cdp_params_json, page_url,
                                    password_focused);
    if (sec.Allowed()) {
      const core::WritePolicy wp = space_manager_->GetWritePolicyForPage(pid);
      sec = core::CheckWritePolicyForCdp(wp, cdp_method, cdp_params_json);
    }
    if (sec.verdict == core::SecurityVerdict::kDenyDomain) {
      reply_guard.Resolve(
          MakeErrorReply(id, "ERR_DOMAIN_DENIED", sec.message));
      return;
    }
    if (sec.verdict == core::SecurityVerdict::kDenyWritePolicy) {
      reply_guard.Resolve(
          MakeErrorReply(id, "ERR_WRITE_POLICY_DENIED", sec.message));
      return;
    }
    if (sec.verdict == core::SecurityVerdict::kRequireHumanTakeover) {
      if (auto sid = space_manager_->GetSpaceIdForPage(pid); sid.has_value()) {
        auto tk_st =
            space_manager_->EnforceSecurityTakeover(*sid, pid, sec.reason);
        if (!tk_st.ok) {
          LOG(WARNING) << "[gador] sensitive-action auto-takeover failed "
                          "for "
                       << pid << ": " << tk_st.error_code << " ("
                       << tk_st.message << ")";
        }
      }
      reply_guard.Resolve(MakeErrorReply(
          id, "ERR_SENSITIVE_ACTION_REQUIRES_HUMAN", sec.message));
      return;
    }

    // Enforce same-domain/subdomain navigation lock for AI agents:
    // cross-domain redirects require explicit host approval.
    const std::string nav_target =
        core::ExtractNavigationTargetFromCdp(cdp_method, cdp_params_json);
    if (!nav_target.empty() && !explicit_host) {
      auto nav_st = space_manager_->CheckCrossDomainNavigation(
          pid, caller_agent_id, explicit_host, nav_target, nullptr);
      if (!nav_st.ok) {
        reply_guard.Resolve(
            MakeErrorReply(id, nav_st.error_code, nav_st.message));
        return;
      }
    }

    const bool was_discarded =
        (space_manager_->GetWebContentsByPageId(pid) == nullptr);
    if (!space_manager_->EnsurePageAwake(pid)) {
      reply_guard.Resolve(MakeErrorReply(
          id, "ERR_TARGET_OUT_OF_SCOPE",
          "Failed to restore discarded Agent page before CDP dispatch"));
      return;
    }
    space_manager_->NotePageActivity(pid);

    // 交互语义层内核兜底：拦截鼠标点击、触摸点击与回车/空格激活，
    // 在派发前反查目标元素文本/aria-label/title/form.action/href（支持同源 iframe 下钻，跨源 iframe fail-closed）。
    const bool is_mouse_press =
        ((cdp_method == "Input.dispatchMouseEvent" ||
          cdp_method == "Input.emulateTouchFromMouseEvent") &&
         cdp_params && cdp_params->FindString("type") &&
         *cdp_params->FindString("type") == "mousePressed");
    const bool is_touch_start =
        (cdp_method == "Input.dispatchTouchEvent" && cdp_params &&
         cdp_params->FindString("type") &&
         *cdp_params->FindString("type") == "touchStart");
    const bool is_activate_key =
        (cdp_method == "Input.dispatchKeyEvent" && cdp_params &&
         cdp_params->FindString("type") &&
         (*cdp_params->FindString("type") == "keyDown" ||
          *cdp_params->FindString("type") == "rawKeyDown") &&
         ((cdp_params->FindString("key") &&
           (*cdp_params->FindString("key") == "Enter" ||
            *cdp_params->FindString("key") == " " ||
            *cdp_params->FindString("key") == "Space")) ||
          cdp_params->FindInt("windowsVirtualKeyCode").value_or(0) == 13 ||
          cdp_params->FindInt("windowsVirtualKeyCode").value_or(0) == 32));
    if (!was_discarded && (is_mouse_press || is_touch_start || is_activate_key)) {
      std::optional<double> px;
      std::optional<double> py;
      if (is_mouse_press && cdp_params) {
        px = cdp_params->FindDouble("x");
        py = cdp_params->FindDouble("y");
      } else if (is_touch_start && cdp_params) {
        if (const base::ListValue* pts = cdp_params->FindList("touchPoints");
            pts && !pts->empty() && (*pts)[0].is_dict()) {
          const base::DictValue& pt = (*pts)[0].GetDict();
          px = pt.FindDouble("x");
          py = pt.FindDouble("y");
        }
      }
      base::DictValue orig_params =
          cdp_params ? cdp_params->Clone() : base::DictValue();
      std::string orig_session_id =
          params.FindString("sessionId") ? *params.FindString("sessionId") : "";
      std::shared_ptr<std::promise<std::string>> reply_promise =
          reply_guard.Release();

      auto handle_probe_meta = base::BindOnce(
          [](base::WeakPtr<ChromeBrowserMainExtraPartsAgentKernel> self,
             int64_t rpc_id,
             std::string page_id,
             std::string orig_method,
             base::DictValue orig_cdp_params,
             std::string session_id,
             std::shared_ptr<std::promise<std::string>> prom,
             std::optional<base::DictValue> meta) {
            if (!self || self->shutting_down_.load(std::memory_order_relaxed) ||
                !self->space_manager_ || !self->cdp_bridge_) {
              if (prom) {
                prom->set_value(MakeErrorReply(
                    rpc_id, "ERR_INTERNAL", "Browser shutting down"));
              }
              return;
            }
            core::SecurityDecision inter_sec;
            if (!meta.has_value() || !meta->FindBool("ok").value_or(false)) {
              // 探查失败/异常按 fail-closed 切 USER_ACTIVE，绝不放行未验证的交互事件。
              inter_sec = {
                  core::SecurityVerdict::kRequireHumanTakeover,
                  "interaction_probe_failed_fail_closed",
                  "Interaction target inspection failed (fail-closed); space "
                  "locked into USER_ACTIVE for human confirmation",
              };
            } else {
              std::string el_text, aria, form_action, href, iframe_src;
              if (const std::string* s = meta->FindString("elementText"))
                el_text = *s;
              if (const std::string* s = meta->FindString("ariaLabel"))
                aria = *s;
              if (const std::string* s = meta->FindString("formAction"))
                form_action = *s;
              if (const std::string* s = meta->FindString("href"))
                href = *s;
              if (const std::string* s = meta->FindString("iframeSrc"))
                iframe_src = *s;
              const bool opaque_frame =
                  meta->FindBool("opaqueFrame").value_or(false);
              inter_sec = core::CheckAccountSensitiveInteraction(
                  el_text, aria, form_action, href);
              if (inter_sec.Allowed() && opaque_frame) {
                // 跨源 iframe 内部语义不可见，按 fail-closed 切 USER_ACTIVE 交人工接管。
                inter_sec = {
                    core::SecurityVerdict::kRequireHumanTakeover,
                    "cross_origin_iframe_interaction_requires_human",
                    "Cross-origin iframe interaction cannot be inspected" +
                        (iframe_src.empty() ? std::string()
                                            : (" (" + iframe_src + ")")) +
                        "; space locked into USER_ACTIVE for human confirmation",
                };
              }
            }
            if (inter_sec.verdict ==
                core::SecurityVerdict::kRequireHumanTakeover) {
              if (auto sid = self->space_manager_->GetSpaceIdForPage(page_id);
                  sid.has_value()) {
                self->space_manager_->EnforceSecurityTakeover(*sid, page_id,
                                                              inter_sec.reason);
              }
              if (prom) {
                prom->set_value(MakeErrorReply(
                    rpc_id, "ERR_SENSITIVE_ACTION_REQUIRES_HUMAN",
                    inter_sec.message));
              }
              return;
            }
            // 安全：继续派发原始 Input.* CDP 命令。
            const int64_t real_cdp_id = self->next_cdp_id_++;
            base::DictValue real_req;
            real_req.Set("id", static_cast<int>(real_cdp_id));
            real_req.Set("method", orig_method);
            real_req.Set("params", std::move(orig_cdp_params));
            if (!session_id.empty()) {
              real_req.Set("sessionId", session_id);
            }
            const std::string real_payload = SerializeJson(real_req);
            self->pending_cdp_calls_.emplace(
                real_cdp_id, PendingCdpCall{rpc_id, page_id, prom, {}});
            if (!self->cdp_bridge_->DispatchMessage(
                    page_id, base::as_byte_span(real_payload))) {
              self->pending_cdp_calls_.erase(real_cdp_id);
              if (prom) {
                prom->set_value(MakeErrorReply(
                    rpc_id, "ERR_TARGET_OUT_OF_SCOPE",
                    "Failed to attach in-process DevToolsAgentHost to target"));
              }
            }
          },
          weak_factory_.GetWeakPtr(), id, pid, cdp_method,
          std::move(orig_params), orig_session_id, reply_promise);

      const std::string probe_expr = BuildInteractionProbeExpression(px, py);
      // 优先在 Chromium 隔离世界中执行交互探查，免疫页面 JS 对 DOM/原型链/JSON.stringify 的篡改。
      content::WebContents* target_wc =
          orig_session_id.empty() ? space_manager_->GetWebContentsByPageId(pid)
                                  : nullptr;
      content::RenderFrameHost* main_rfh =
          target_wc ? target_wc->GetPrimaryMainFrame() : nullptr;
      if (main_rfh && main_rfh->IsRenderFrameLive()) {
        main_rfh->ExecuteJavaScriptInIsolatedWorld(
            base::UTF8ToUTF16(probe_expr),
            base::BindOnce(
                [](base::OnceCallback<void(std::optional<base::DictValue>)> cb,
                   base::Value val) {
                  if (val.is_dict()) {
                    std::move(cb).Run(std::move(val).TakeDict());
                  } else {
                    std::move(cb).Run(std::nullopt);
                  }
                },
                std::move(handle_probe_meta)),
            kGadorInteractionProbeWorldId);
        return;
      }

      // 指定子 session（如 OOPIF flat-session）或主帧不可直接执行时，走带同 sessionId 的 CDP 探查；
      // 依然按 returnByValue 返回原生对象并在任何错误/解析失败时 fail-closed。
      const int64_t probe_cdp_id = next_cdp_id_++;
      base::DictValue probe_params;
      probe_params.Set("expression", probe_expr);
      probe_params.Set("returnByValue", true);
      base::DictValue probe_req;
      probe_req.Set("id", static_cast<int>(probe_cdp_id));
      probe_req.Set("method", "Runtime.evaluate");
      probe_req.Set("params", std::move(probe_params));
      if (!orig_session_id.empty()) {
        probe_req.Set("sessionId", orig_session_id);
      }
      const std::string probe_payload = SerializeJson(probe_req);

      PendingCdpCall probe_call;
      probe_call.rpc_id = id;
      probe_call.page_id = pid;
      probe_call.promise = reply_promise;
      probe_call.custom_handler = base::BindOnce(
          [](base::OnceCallback<void(std::optional<base::DictValue>)> cb,
             base::DictValue probe_resp) {
            if (probe_resp.FindDict("error")) {
              std::move(cb).Run(std::nullopt);
              return;
            }
            if (const base::DictValue* res = probe_resp.FindDict("result")) {
              if (res->FindDict("exceptionDetails")) {
                std::move(cb).Run(std::nullopt);
                return;
              }
              if (const base::DictValue* inner = res->FindDict("result")) {
                if (const base::DictValue* val = inner->FindDict("value")) {
                  std::move(cb).Run(val->Clone());
                  return;
                }
              }
            }
            std::move(cb).Run(std::nullopt);
          },
          std::move(handle_probe_meta));

      pending_cdp_calls_.emplace(probe_cdp_id, std::move(probe_call));
      if (!cdp_bridge_->DispatchMessage(pid, base::as_byte_span(probe_payload))) {
        pending_cdp_calls_.erase(probe_cdp_id);
        reply_promise->set_value(MakeErrorReply(
            id, "ERR_TARGET_OUT_OF_SCOPE",
            "Failed to attach in-process DevToolsAgentHost to target"));
      }
      return;
    }

    const int64_t cdp_id = next_cdp_id_++;
    base::DictValue cdp_req;
    cdp_req.Set("id", static_cast<int>(cdp_id));
    cdp_req.Set("method", cdp_method);
    if (cdp_params) {
      cdp_req.Set("params", cdp_params->Clone());
    } else {
      cdp_req.Set("params", base::DictValue());
    }
    if (const std::string* session_id = params.FindString("sessionId");
        session_id && !session_id->empty()) {
      cdp_req.Set("sessionId", *session_id);
    }

    const std::string payload = SerializeJson(cdp_req);
    pending_cdp_calls_.emplace(cdp_id,
                               PendingCdpCall{id, pid, reply_guard.Release()});

    if (was_discarded && ui_task_runner_) {
      // Give the newly recreated offscreen WebContents a brief window to spin
      // up its renderer and default JS execution context before dispatching
      // the first CDP call, without blocking the UI thread.
      ui_task_runner_->PostDelayedTask(
          FROM_HERE,
          base::BindOnce(
              [](base::WeakPtr<ChromeBrowserMainExtraPartsAgentKernel> self,
                 int64_t pending_id, std::string page_id,
                 std::string msg_payload) {
                if (!self ||
                    self->shutting_down_.load(std::memory_order_relaxed) ||
                    !self->cdp_bridge_) {
                  return;
                }
                auto it = self->pending_cdp_calls_.find(pending_id);
                if (it == self->pending_cdp_calls_.end()) {
                  return;
                }
                if (!self->cdp_bridge_->DispatchMessage(
                        page_id, base::as_byte_span(msg_payload))) {
                  auto req_id = it->second.rpc_id;
                  auto prom = std::move(it->second.promise);
                  self->pending_cdp_calls_.erase(it);
                  FulfillPendingPromise(
                      prom, MakeErrorReply(
                                req_id, "ERR_TARGET_OUT_OF_SCOPE",
                                "Failed to attach in-process DevToolsAgentHost "
                                "to target"));
                }
              },
              weak_factory_.GetWeakPtr(), cdp_id, pid, payload),
          base::Milliseconds(700));
      return;
    }

    if (!cdp_bridge_->DispatchMessage(pid, base::as_byte_span(payload))) {
      pending_cdp_calls_.erase(cdp_id);
      reply_guard.Resolve(MakeErrorReply(
          id, "ERR_TARGET_OUT_OF_SCOPE",
          "Failed to attach in-process DevToolsAgentHost to target"));
    }
    return;
  }

  if (method == "network.setTunnel") {
    if (!network_tunnel_provider_) {
      reply_guard.Resolve(
          MakeErrorReply(id, "ERR_INTERNAL", "NetworkTunnelProvider missing"));
      return;
    }
    TunnelConfig cfg;
    cfg.scope = params.FindString("scope") ? *params.FindString("scope")
                                           : "browser";

    if (cfg.scope.rfind("space:", 0) == 0) {
      const std::string sid = cfg.scope.substr(6);
      auto sp = space_manager_->GetSpace(sid);
      if (!sp.has_value()) {
        reply_guard.Resolve(
            MakeErrorReply(id, "ERR_SPACE_NOT_FOUND", "Space not found"));
        return;
      }
      if (sp->auth_mode != AuthMode::kPrivate) {
        reply_guard.Resolve(MakeErrorReply(
            id, "ERR_INVALID_PARAMS",
            "Per-space tunnel override requires authMode=private"));
        return;
      }
    }

    const std::string mode_str = params.FindString("mode")
                                     ? *params.FindString("mode")
                                     : "strict_tunnel";
    if (mode_str == "strict_tunnel") {
      cfg.mode = RouteMode::kStrictTunnel;
    } else if (mode_str == "direct_only") {
      cfg.mode = RouteMode::kDirectOnly;
    } else if (mode_str == "custom") {
      cfg.mode = RouteMode::kCustom;
    } else {
      reply_guard.Resolve(
          MakeErrorReply(id, "ERR_INVALID_PARAMS", "Invalid route mode"));
      return;
    }

    if (const std::string* ep = params.FindString("endpoint")) {
      cfg.endpoint = *ep;
    }
    if (const std::string* doh = params.FindString("dohServer")) {
      cfg.doh_server = *doh;
    }
    if (const base::ListValue* bypass = params.FindList("bypassList")) {
      cfg.bypass_list.clear();
      for (const auto& entry : *bypass) {
        if (entry.is_string()) {
          cfg.bypass_list.push_back(entry.GetString());
        }
      }
    }
    if (const std::string* wp = params.FindString("webrtcPolicy")) {
      if (!NetworkTunnelProvider::IsValidWebRtcPolicy(*wp)) {
        reply_guard.Resolve(MakeErrorReply(
            id, "ERR_INVALID_PARAMS",
            "Invalid webrtcPolicy (expected disable_non_proxied_udp, "
            "default_public_interface_only, "
            "default_public_and_private_interfaces, or default)"));
        return;
      }
      cfg.webrtc_policy = *wp;
    }
    if (cfg.mode == RouteMode::kStrictTunnel &&
        cfg.webrtc_policy != "disable_non_proxied_udp") {
      reply_guard.Resolve(MakeErrorReply(
          id, "ERR_INVALID_PARAMS",
          "strict_tunnel mode requires webrtcPolicy=disable_non_proxied_udp"));
      return;
    }
    if (const std::string* v6 = params.FindString("ipv6Policy")) {
      if (*v6 != "disable" && *v6 != "prefer_ipv4" && *v6 != "auto") {
        reply_guard.Resolve(MakeErrorReply(
            id, "ERR_INVALID_PARAMS",
            "Invalid ipv6Policy (expected disable, prefer_ipv4, or auto)"));
        return;
      }
      cfg.ipv6_policy = *v6;
    }
    cfg.fail_closed = params.FindBool("failClosed")
                          .value_or(cfg.mode == RouteMode::kStrictTunnel);

    if (!network_tunnel_provider_->SetTunnel(cfg)) {
      reply_guard.Resolve(MakeErrorReply(
          id, "ERR_INVALID_PARAMS",
          "strict_tunnel mode requires a non-empty endpoint"));
      return;
    }

    // Apply live WebRTC IP handling policy to the target profile so explicit
    // opt-in (e.g. default_public_interface_only for direct video meetings)
    // or strict anti-leak (disable_non_proxied_udp) takes effect immediately.
    if (cfg.scope == "browser" && profile_) {
      NetworkTunnelProvider::ApplyWebRtcPolicyToProfile(profile_,
                                                        cfg.webrtc_policy);
    } else if (cfg.scope.rfind("space:", 0) == 0 && space_manager_) {
      if (Profile* space_profile =
              space_manager_->GetProfileForSpace(cfg.scope.substr(6))) {
        NetworkTunnelProvider::ApplyWebRtcPolicyToProfile(space_profile,
                                                          cfg.webrtc_policy);
      }
    }

    auto statuses = network_tunnel_provider_->GetStatus(cfg.scope);
    if (statuses.empty()) {
      reply_guard.Resolve(
          MakeErrorReply(id, "ERR_INTERNAL", "Tunnel status unavailable"));
      return;
    }
    reply_guard.Resolve(MakeOkReply(id, TunnelToDict(statuses[0])));
    return;
  }

  if (method == "network.getStatus") {
    std::optional<std::string> scope;
    if (const std::string* s = params.FindString("scope")) {
      scope = *s;
    }
    base::ListValue routes;
    if (network_tunnel_provider_) {
      for (const auto& t : network_tunnel_provider_->GetStatus(scope)) {
        routes.Append(TunnelToDict(t));
      }
    }
    base::DictValue res;
    res.Set("routes", std::move(routes));
    reply_guard.Resolve(MakeOkReply(id, std::move(res)));
    return;
  }

  if (method == "ui.getAppearance") {
    base::DictValue res;
    if (profile_) {
      if (auto* theme_service = ThemeServiceFactory::GetForProfile(profile_)) {
        std::string theme = "system";
        switch (theme_service->GetBrowserColorScheme()) {
          case ThemeService::BrowserColorScheme::kLight:
            theme = "light";
            break;
          case ThemeService::BrowserColorScheme::kDark:
            theme = "dark";
            break;
          default:
            theme = "system";
            break;
        }
        res.Set("theme", theme);
        if (auto c = theme_service->GetUserColor(); c.has_value()) {
          res.Set("accentColor", views_ui::GadorNativeUiConfig::FormatHexColor(*c));
        } else {
          res.Set("accentColor", "");
        }
      }
      if (auto* prefs = profile_->GetPrefs()) {
        const bool vertical = prefs->GetBoolean(prefs::kVerticalTabsEnabled);
        res.Set("layout", vertical ? "sidebar" : "chrome");
        res.Set("compact", prefs->GetBoolean(prefs::kVerticalTabsCollapsedState));
        res.Set("showBookmarkBar",
                prefs->GetBoolean(bookmarks::prefs::kShowBookmarkBar));
      }
    }
    res.Set("nativeUi", views_ui::GadorNativeUiConfig::GetInstance()->ToDict());
    reply_guard.Resolve(MakeOkReply(id, std::move(res)));
    return;
  }

  if (method == "ui.setAppearance") {
    if (!profile_) {
      reply_guard.Resolve(
          MakeErrorReply(id, "ERR_INTERNAL", "Profile unavailable"));
      return;
    }
    if (params.FindBool("resetDefaults").value_or(false)) {
      if (auto* theme_service = ThemeServiceFactory::GetForProfile(profile_)) {
        theme_service->SetBrowserColorScheme(
            ThemeService::BrowserColorScheme::kSystem);
        theme_service->SetUserColor(std::nullopt);
      }
      if (auto* prefs = profile_->GetPrefs()) {
        prefs->SetBoolean(prefs::kVerticalTabsEnabled, false);
        prefs->SetBoolean(prefs::kVerticalTabsCollapsedState, false);
        prefs->SetBoolean(bookmarks::prefs::kShowBookmarkBar, true);
      }
      views_ui::GadorNativeUiConfig::GetInstance()->ResetDefaults();
    } else {
      if (auto* theme_service = ThemeServiceFactory::GetForProfile(profile_)) {
        if (const std::string* theme = params.FindString("theme")) {
          if (*theme == "light") {
            theme_service->SetBrowserColorScheme(
                ThemeService::BrowserColorScheme::kLight);
          } else if (*theme == "dark") {
            theme_service->SetBrowserColorScheme(
                ThemeService::BrowserColorScheme::kDark);
          } else {
            theme_service->SetBrowserColorScheme(
                ThemeService::BrowserColorScheme::kSystem);
          }
        }
        if (const std::string* accent = params.FindString("accentColor")) {
          if (accent->empty() || *accent == "adaptive") {
            theme_service->SetUserColor(std::nullopt);
            base::DictValue patch;
            patch.Set("tabAccentColor", "#7d98ff");
            views_ui::GadorNativeUiConfig::GetInstance()->UpdateAndPersist(patch);
          } else {
            SkColor c;
            if (views_ui::GadorNativeUiConfig::ParseHexColor(*accent, &c)) {
              const std::string* req_variant = params.FindString("colorVariant");
              std::string variant_str =
                  req_variant ? *req_variant
                              : views_ui::GadorNativeUiConfig::GetInstance()
                                    ->Get()
                                    .color_variant;
              ::ui::mojom::BrowserColorVariant color_variant =
                  ::ui::mojom::BrowserColorVariant::kNeutral;
              if (variant_str == "tonal") {
                color_variant = ::ui::mojom::BrowserColorVariant::kTonalSpot;
              } else if (variant_str == "vibrant") {
                color_variant = ::ui::mojom::BrowserColorVariant::kVibrant;
              }
              theme_service->SetUserColorAndBrowserColorVariant(c, color_variant);
              base::DictValue patch;
              patch.Set("tabAccentColor",
                        views_ui::GadorNativeUiConfig::FormatHexColor(c));
              if (req_variant) {
                patch.Set("colorVariant", *req_variant);
              }
              views_ui::GadorNativeUiConfig::GetInstance()->UpdateAndPersist(
                  patch);
            }
          }
        } else if (const std::string* req_variant =
                       params.FindString("colorVariant")) {
          base::DictValue patch;
          patch.Set("colorVariant", *req_variant);
          views_ui::GadorNativeUiConfig::GetInstance()->UpdateAndPersist(patch);
          if (auto c = theme_service->GetUserColor(); c.has_value()) {
            ::ui::mojom::BrowserColorVariant color_variant =
                ::ui::mojom::BrowserColorVariant::kNeutral;
            if (*req_variant == "tonal") {
              color_variant = ::ui::mojom::BrowserColorVariant::kTonalSpot;
            } else if (*req_variant == "vibrant") {
              color_variant = ::ui::mojom::BrowserColorVariant::kVibrant;
            }
            theme_service->SetUserColorAndBrowserColorVariant(*c, color_variant);
          }
        }
      }
      if (auto* prefs = profile_->GetPrefs()) {
        if (const std::string* layout = params.FindString("layout")) {
          const bool vertical = (*layout == "sidebar" || *layout == "vertical");
          prefs->SetBoolean(prefs::kVerticalTabsEnabled, vertical);
        }
        if (std::optional<bool> compact = params.FindBool("compact");
            compact.has_value()) {
          prefs->SetBoolean(prefs::kVerticalTabsCollapsedState, *compact);
        }
        if (std::optional<bool> bm = params.FindBool("showBookmarkBar");
            bm.has_value()) {
          prefs->SetBoolean(bookmarks::prefs::kShowBookmarkBar, *bm);
        }
      }
      if (const base::DictValue* native_ui = params.FindDict("nativeUi")) {
        views_ui::GadorNativeUiConfig::GetInstance()->UpdateAndPersist(*native_ui);
      } else {
        // Also accept flat aura keys directly
        views_ui::GadorNativeUiConfig::GetInstance()->UpdateAndPersist(params);
      }
    }

    base::DictValue res;
    res.Set("applied", true);
    res.Set("nativeUi", views_ui::GadorNativeUiConfig::GetInstance()->ToDict());
    if (auto* prefs = profile_->GetPrefs()) {
      res.Set("layout", prefs->GetBoolean(prefs::kVerticalTabsEnabled)
                            ? "sidebar"
                            : "chrome");
      res.Set("compact", prefs->GetBoolean(prefs::kVerticalTabsCollapsedState));
      res.Set("showBookmarkBar",
              prefs->GetBoolean(bookmarks::prefs::kShowBookmarkBar));
    }
    reply_guard.Resolve(MakeOkReply(id, std::move(res)));
    return;
  }

  if (method == "page.snapshot") {
    const std::string pid =
        params.FindString("pageId") ? *params.FindString("pageId") : "";
    auto auth = space_manager_->AuthorizeAgentPageAccess(pid, caller_agent_id,
                                                         is_host);
    if (!auth.ok) {
      reply_guard.Resolve(
          MakeErrorReply(id, auth.error_code, auth.message));
      return;
    }
    if (params.FindBool("requireAssigned").value_or(false) &&
        (!connection_id || space_manager_->PageRecipient(pid) != connection_id)) {
      reply_guard.Resolve(MakeErrorReply(id, "ERR_HOST_ASSIGNMENT_REQUIRED",
                                        "Snapshot requires an active page lease"));
      return;
    }
    if (!cdp_bridge_ || !space_manager_->EnsurePageAwake(pid)) {
      reply_guard.Resolve(MakeErrorReply(
          id, "ERR_TARGET_OUT_OF_SCOPE",
          "Failed to wake Agent page for built-in read-only snapshot"));
      return;
    }
    space_manager_->NotePageActivity(pid);
    const int max_el = params.FindInt("maxElements").value_or(80);
    const int max_txt = params.FindInt("maxTextChars").value_or(8000);
    const int64_t snap_cdp_id = next_cdp_id_++;
    base::DictValue eval_params;
    eval_params.Set("expression",
                    BuildBuiltinSnapshotExpression(max_el, max_txt));
    eval_params.Set("returnByValue", true);
    base::DictValue eval_req;
    eval_req.Set("id", static_cast<int>(snap_cdp_id));
    eval_req.Set("method", "Runtime.evaluate");
    eval_req.Set("params", std::move(eval_params));
    const std::string payload = SerializeJson(eval_req);

    std::shared_ptr<std::promise<std::string>> reply_promise =
        reply_guard.Release();
    PendingCdpCall call;
    call.rpc_id = id;
    call.page_id = pid;
    call.promise = reply_promise;
    call.custom_handler = base::BindOnce(
        [](int64_t rpc_id, std::string page_id,
           std::shared_ptr<std::promise<std::string>> prom,
           base::DictValue resp) {
          if (!prom) return;
          if (const base::DictValue* err = resp.FindDict("error")) {
            const std::string msg = err->FindString("message")
                                        ? *err->FindString("message")
                                        : "Snapshot CDP error";
            prom->set_value(MakeErrorReply(rpc_id, "ERR_INTERNAL", msg));
            return;
          }
          if (const base::DictValue* res = resp.FindDict("result")) {
            if (const base::DictValue* inner = res->FindDict("result")) {
              if (const std::string* val = inner->FindString("value")) {
                if (auto parsed_snap = base::JSONReader::ReadDict(
                        *val, base::JSON_PARSE_RFC);
                    parsed_snap.has_value()) {
                  parsed_snap->Set("pageId", page_id);
                  parsed_snap->Set("builtinReadOnly", true);
                  prom->set_value(
                      MakeOkReply(rpc_id, std::move(*parsed_snap)));
                  return;
                }
              }
            }
          }
          base::DictValue fallback;
          fallback.Set("pageId", page_id);
          fallback.Set("builtinReadOnly", true);
          fallback.Set("elements", base::ListValue());
          prom->set_value(MakeOkReply(rpc_id, std::move(fallback)));
        },
        id, pid, reply_promise);

    pending_cdp_calls_.emplace(snap_cdp_id, std::move(call));
    if (!cdp_bridge_->DispatchMessage(pid, base::as_byte_span(payload))) {
      pending_cdp_calls_.erase(snap_cdp_id);
      reply_promise->set_value(MakeErrorReply(
          id, "ERR_TARGET_OUT_OF_SCOPE",
          "Failed to attach in-process DevToolsAgentHost to target"));
    }
    return;
  }

  if (method == "page.checkInteraction") {
    const std::string pid =
        params.FindString("pageId") ? *params.FindString("pageId") : "";
    auto auth = space_manager_->AuthorizeAgentPageAccess(pid, caller_agent_id,
                                                         is_host);
    if (!auth.ok) {
      reply_guard.Resolve(
          MakeErrorReply(id, auth.error_code, auth.message));
      return;
    }
    const std::string text = params.FindString("elementText")
                                 ? *params.FindString("elementText")
                                 : "";
    const std::string aria = params.FindString("ariaLabel")
                                 ? *params.FindString("ariaLabel")
                                 : "";
    const std::string action = params.FindString("formAction")
                                   ? *params.FindString("formAction")
                                   : "";
    const std::string href =
        params.FindString("href") ? *params.FindString("href") : "";
    auto sec =
        core::CheckAccountSensitiveInteraction(text, aria, action, href);
    if (sec.verdict == core::SecurityVerdict::kRequireHumanTakeover) {
      if (auto sid = space_manager_->GetSpaceIdForPage(pid); sid.has_value()) {
        space_manager_->EnforceSecurityTakeover(*sid, pid, sec.reason);
      }
      reply_guard.Resolve(MakeErrorReply(
          id, "ERR_SENSITIVE_ACTION_REQUIRES_HUMAN", sec.message));
      return;
    }
    base::DictValue res;
    res.Set("allowed", true);
    reply_guard.Resolve(MakeOkReply(id, std::move(res)));
    return;
  }

  if (method == "egress.get_summary") {
    std::optional<std::string> sid;
    std::optional<std::string> pid;
    if (const std::string* s = params.FindString("spaceId"); s && !s->empty()) {
      sid = *s;
    }
    if (const std::string* p = params.FindString("pageId"); p && !p->empty()) {
      pid = *p;
    }
    if (pid.has_value() && !is_host) {
      auto pg = space_manager_->GetPage(*pid);
      if (pg.has_value() && !pg->assigned_agent_id.empty() &&
          pg->assigned_agent_id != caller_agent_id) {
        reply_guard.Resolve(MakeErrorReply(
            id, "ERR_PAGE_LOCKED_BY_OTHER_AGENT",
            "Page is exclusively assigned to another AI agent"));
        return;
      }
    }
    auto summaries = space_manager_->GetEgressSummaries(sid, pid);
    base::ListValue list;
    for (const auto& s : summaries) {
      if (!is_host) {
        auto pg = space_manager_->GetPage(s.page_id);
        if (!pg.has_value() ||
            (!pg->assigned_agent_id.empty() &&
             pg->assigned_agent_id != caller_agent_id)) {
          continue;
        }
      }
      list.Append(EgressPageSummaryToDict(s));
    }
    base::DictValue res;
    res.Set("summaries", std::move(list));
    reply_guard.Resolve(MakeOkReply(id, std::move(res)));
    return;
  }

  if (method == "egress.get_events") {
    std::optional<std::string> sid;
    std::optional<std::string> pid;
    if (const std::string* s = params.FindString("spaceId"); s && !s->empty()) {
      sid = *s;
    }
    if (const std::string* p = params.FindString("pageId"); p && !p->empty()) {
      pid = *p;
    }
    size_t limit = 100;
    if (auto lim = params.FindInt("limit"); lim.has_value() && *lim > 0) {
      limit = static_cast<size_t>(std::min(*lim, 500));
    }
    if (pid.has_value() && !is_host) {
      auto pg = space_manager_->GetPage(*pid);
      if (pg.has_value() && !pg->assigned_agent_id.empty() &&
          pg->assigned_agent_id != caller_agent_id) {
        reply_guard.Resolve(MakeErrorReply(
            id, "ERR_PAGE_LOCKED_BY_OTHER_AGENT",
            "Page is exclusively assigned to another AI agent"));
        return;
      }
    }
    // 非宿主查询传 limit=0 拉取全量缓冲，按可见页 fail-closed 过滤后再截断至 limit，
    // 防止他方事件挤占配额或已移除页面残留桶被读取。
    const size_t fetch_limit = is_host ? limit : 0;
    auto events = space_manager_->GetEgressEvents(sid, pid, fetch_limit);
    std::vector<core::EgressEventRecord> filtered;
    filtered.reserve(events.size());
    for (const auto& ev : events) {
      if (!is_host) {
        auto pg = space_manager_->GetPage(ev.page_id);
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
    base::ListValue list;
    for (const auto& ev : filtered) {
      list.Append(EgressEventToDict(ev));
    }
    base::DictValue res;
    res.Set("events", std::move(list));
    reply_guard.Resolve(MakeOkReply(id, std::move(res)));
    return;
  }

  if (method == "egress.get_policy") {
    std::optional<std::string> sid;
    std::optional<std::string> pid;
    if (const std::string* s = params.FindString("spaceId"); s && !s->empty()) {
      sid = *s;
    }
    if (const std::string* p = params.FindString("pageId"); p && !p->empty()) {
      pid = *p;
    }
    if (pid.has_value() && !is_host) {
      auto pg = space_manager_->GetPage(*pid);
      if (pg.has_value() && !pg->assigned_agent_id.empty() &&
          pg->assigned_agent_id != caller_agent_id) {
        reply_guard.Resolve(MakeErrorReply(
            id, "ERR_PAGE_LOCKED_BY_OTHER_AGENT",
            "Page is exclusively assigned to another AI agent"));
        return;
      }
    }
    if (!sid.has_value() && !pid.has_value()) {
      base::ListValue list;
      for (const auto& sp : space_manager_->ListSpaces()) {
        if (!is_host) {
          auto sp_pages = space_manager_->ListPages(sp.space_id);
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
        EffectiveEgressPolicyInfo pol;
        if (space_manager_->GetEffectiveEgressPolicy(sp.space_id, std::nullopt,
                                                     &pol)
                .ok) {
          list.Append(EgressPolicyToDict(pol));
        }
      }
      base::DictValue res;
      res.Set("policies", std::move(list));
      reply_guard.Resolve(MakeOkReply(id, std::move(res)));
      return;
    }
    if (!is_host && sid.has_value() && !pid.has_value()) {
      auto sp_pages = space_manager_->ListPages(*sid);
      bool has_accessible = sp_pages.empty();
      for (const auto& pg : sp_pages) {
        if (pg.assigned_agent_id.empty() ||
            pg.assigned_agent_id == caller_agent_id) {
          has_accessible = true;
          break;
        }
      }
      if (!has_accessible) {
        reply_guard.Resolve(MakeErrorReply(
            id, "ERR_PAGE_LOCKED_BY_OTHER_AGENT",
            "Space contains only pages exclusively assigned to another AI agent"));
        return;
      }
    }
    EffectiveEgressPolicyInfo pol;
    auto st = space_manager_->GetEffectiveEgressPolicy(sid, pid, &pol);
    if (!st.ok) {
      reply_guard.Resolve(MakeErrorReply(id, st.error_code, st.message));
      return;
    }
    reply_guard.Resolve(MakeOkReply(id, EgressPolicyToDict(pol)));
    return;
  }

  if (method == "egress.set_policy") {
    if (!is_host) {
      reply_guard.Resolve(MakeErrorReply(
          id, "ERR_HOST_ONLY_METHOD",
          "egress.set_policy is restricted to the host (AI agents cannot "
          "modify egressPolicy, writePolicy, or allowlists)"));
      return;
    }
    std::optional<std::string> sid;
    std::optional<std::string> pid;
    if (const std::string* s = params.FindString("spaceId"); s && !s->empty()) {
      sid = *s;
    }
    if (const std::string* p = params.FindString("pageId"); p && !p->empty()) {
      pid = *p;
    }
    if (!sid.has_value() && pid.has_value()) {
      sid = space_manager_->GetSpaceIdForPage(*pid);
    }
    if (!sid.has_value() && !pid.has_value()) {
      reply_guard.Resolve(MakeErrorReply(
          id, "ERR_INVALID_PARAMS", "spaceId or pageId is required"));
      return;
    }
    KernelOpResult st = KernelOpResult::Ok();
    const std::string* ep_str = params.FindString("egressPolicy");
    if (!ep_str) {
      ep_str = params.FindString("policy");
    }
    if (params.FindBool("clearPageOverride").value_or(false)) {
      if (!pid.has_value()) {
        st = KernelOpResult::Error("ERR_INVALID_PARAMS",
                                   "pageId is required for clearPageOverride");
      } else {
        st = space_manager_->SetPageEgressPolicy(*pid, std::nullopt);
      }
    } else if (ep_str) {
      auto parsed_ep = core::ParseEgressPolicy(*ep_str);
      if (!parsed_ep.has_value()) {
        st = KernelOpResult::Error(
            "ERR_INVALID_PARAMS",
            "Invalid egressPolicy (expected audit, enforce_exfil, or "
            "enforce_strict)");
      } else if (pid.has_value()) {
        st = space_manager_->SetPageEgressPolicy(*pid, *parsed_ep);
      } else {
        st = space_manager_->SetSpaceEgressPolicy(*sid, *parsed_ep);
      }
    }
    if (st.ok) {
      if (const std::string* wp_str = params.FindString("writePolicy")) {
        auto parsed_wp = core::ParseWritePolicy(*wp_str);
        if (!parsed_wp.has_value()) {
          st = KernelOpResult::Error(
              "ERR_INVALID_PARAMS",
              "Invalid writePolicy (expected read_only, confirm, or full)");
        } else {
          st = space_manager_->SetSpaceWritePolicy(*sid, *parsed_wp);
        }
      }
    }
    if (st.ok) {
      if (const base::ListValue* domains = params.FindList("allowedDomains")) {
        std::vector<std::string> list;
        for (const auto& entry : *domains) {
          if (!entry.is_string()) {
            st = KernelOpResult::Error("ERR_INVALID_PARAMS",
                                       "allowedDomains must contain strings");
            break;
          }
          list.push_back(entry.GetString());
        }
        if (st.ok) {
          st = space_manager_->SetSpaceEgressAllowedDomains(*sid, list);
        }
      }
    }
    if (st.ok) {
      if (const base::ListValue* adds = params.FindList("addAllowedDomains")) {
        for (const auto& entry : *adds) {
          if (!entry.is_string()) continue;
          st = space_manager_->AddSpaceEgressAllowedDomain(*sid,
                                                           entry.GetString());
          if (!st.ok) break;
        }
      }
    }
    if (st.ok) {
      if (const base::ListValue* rems =
              params.FindList("removeAllowedDomains")) {
        for (const auto& entry : *rems) {
          if (!entry.is_string()) continue;
          st = space_manager_->RemoveSpaceEgressAllowedDomain(
              *sid, entry.GetString());
          if (!st.ok) break;
        }
      }
    }
    if (!st.ok) {
      reply_guard.Resolve(MakeErrorReply(id, st.error_code, st.message));
      return;
    }
    EffectiveEgressPolicyInfo eff;
    auto gst = space_manager_->GetEffectiveEgressPolicy(sid, pid, &eff);
    if (!gst.ok) {
      reply_guard.Resolve(MakeErrorReply(id, gst.error_code, gst.message));
      return;
    }
    reply_guard.Resolve(MakeOkReply(id, EgressPolicyToDict(eff)));
    return;
  }

  reply_guard.Resolve(
      MakeErrorReply(id, "ERR_METHOD_NOT_FOUND", "Unknown method: " + method));
}

void ChromeBrowserMainExtraPartsAgentKernel::OnCdpMessageOnUiThread(
    const std::string& page_id,
    base::span<const uint8_t> payload) {
  std::string_view json_str(reinterpret_cast<const char*>(payload.data()),
                            payload.size());
  auto parsed = base::JSONReader::ReadDict(json_str, base::JSON_PARSE_RFC);
  if (!parsed.has_value()) {
    return;
  }

  if (std::optional<int> cdp_id = parsed->FindInt("id"); cdp_id.has_value()) {
    auto it = pending_cdp_calls_.find(*cdp_id);
    if (it == pending_cdp_calls_.end()) {
      return;
    }
    PendingCdpCall pending = std::move(it->second);
    pending_cdp_calls_.erase(it);
    // A CDP call returning means the page was in use just now.
    if (space_manager_) {
      space_manager_->NotePageActivity(page_id);
    }

    if (pending.custom_handler) {
      std::move(pending.custom_handler).Run(std::move(*parsed));
      return;
    }

    if (const base::DictValue* err = parsed->FindDict("error")) {
      const std::string msg =
          err->FindString("message") ? *err->FindString("message") : "CDP error";
      FulfillPendingPromise(pending.promise,
                            MakeErrorReply(pending.rpc_id, "ERR_INTERNAL", msg));
    } else if (base::Value* result = parsed->Find("result")) {
      FulfillPendingPromise(pending.promise,
                            MakeOkReply(pending.rpc_id, std::move(*result)));
    } else {
      FulfillPendingPromise(pending.promise,
                            MakeOkReply(pending.rpc_id, base::DictValue()));
    }
    return;
  }

  // Never fan out CDP payloads across Agent connections.
  if (uds_server_ && space_manager_) {
    auto recipient = space_manager_->PageRecipient(page_id);
    if (!recipient || space_manager_->IsPageInUserActiveSpace(page_id)) return;
    base::DictValue params;
    params.Set("pageId", page_id);
    params.Set("payload", std::move(*parsed));

    base::DictValue frame;
    frame.Set("event", "cdp.event");
    frame.Set("params", std::move(params));
    uds_server_->SendEventTo(*recipient, SerializeJson(frame));
  }
}

void ChromeBrowserMainExtraPartsAgentKernel::
    FailPendingCdpCallsForPageOnUiThread(const std::string& page_id) {
  for (auto it = pending_cdp_calls_.begin(); it != pending_cdp_calls_.end();) {
    if (it->second.page_id == page_id) {
      FulfillPendingPromise(it->second.promise,
                            MakeErrorReply(it->second.rpc_id,
                                           "ERR_PAGE_NOT_FOUND",
                                           "Page closed during CDP"));
      it = pending_cdp_calls_.erase(it);
    } else {
      ++it;
    }
  }
}

bool ChromeBrowserMainExtraPartsAgentKernel::
    HasPendingCdpCallsForPageOnUiThread(const std::string& page_id) const {
  for (const auto& [cdp_id, pending] : pending_cdp_calls_) {
    if (pending.page_id == page_id) {
      return true;
    }
  }
  return false;
}

void ChromeBrowserMainExtraPartsAgentKernel::FailAllPendingCdpCallsOnUiThread() {
  for (auto& [cdp_id, pending] : pending_cdp_calls_) {
    FulfillPendingPromise(
        pending.promise,
        MakeErrorReply(pending.rpc_id, "ERR_INTERNAL", "Browser shutting down"));
  }
  pending_cdp_calls_.clear();
}

}  // namespace agent_kernel
