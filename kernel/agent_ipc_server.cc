#include "chrome/browser/agent_kernel/agent_ipc_server.h"

#include <chrono>
#include <cstdlib>
#include <optional>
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
#include "base/values.h"
#include "chrome/browser/agent_kernel/agent_cdp_bridge.h"
#include "chrome/browser/agent_kernel/agent_space_manager.h"
#include "chrome/browser/agent_kernel/core/page_lifecycle_policy.h"
#include "chrome/browser/agent_kernel/core/security_guard.h"
#include "chrome/browser/agent_kernel/core/uds_posix_server.h"
#include "chrome/browser/agent_kernel/network_tunnel_provider.h"
#include "chrome/browser/agent_kernel/ui/gador_native_ui_config.h"
#include "chrome/browser/profiles/keep_alive/profile_keep_alive_types.h"
#include "chrome/browser/profiles/keep_alive/scoped_profile_keep_alive.h"
#include "chrome/browser/profiles/profile.h"
#include "chrome/browser/themes/theme_service.h"
#include "chrome/browser/themes/theme_service_factory.h"
#include "chrome/common/pref_names.h"
#include "components/bookmarks/common/bookmark_pref_names.h"
#include "components/keep_alive_registry/keep_alive_types.h"
#include "components/prefs/pref_service.h"
#include "content/public/browser/browser_thread.h"
#include "third_party/skia/include/core/SkColor.h"
#include "ui/base/mojom/themes.mojom.h"

namespace agent_kernel {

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

base::DictValue SpaceToDict(const SpaceSnapshot& s) {
  base::DictValue d;
  d.Set("spaceId", s.space_id);
  d.Set("name", s.name);
  d.Set("authMode", AuthModeToString(s.auth_mode));
  d.Set("controlState", ControlStateToString(s.control_state));
  return d;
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

  // In windowless daemon mode, keep the browser and initial profile alive
  // silently in the background with zero visible windows.
  if (daemon_mode_) {
    if (!daemon_keep_alive_) {
      daemon_keep_alive_ = std::make_unique<ScopedKeepAlive>(
          KeepAliveOrigin::REMOTE_DEBUGGING, KeepAliveRestartOption::DISABLED);
    }
    if (!daemon_profile_keep_alive_) {
      daemon_profile_keep_alive_ = std::make_unique<ScopedProfileKeepAlive>(
          profile->GetOriginalProfile(),
          ProfileKeepAliveOrigin::kRemoteDebugging);
    }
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

    space_manager_->SetEventCallback([this](const std::string& event_name,
                                            const std::string& params_json) {
      if (!uds_server_) {
        return;
      }
      auto params_val =
          base::JSONReader::Read(params_json, base::JSON_PARSE_RFC);
      base::DictValue frame;
      frame.Set("event", event_name);
      frame.Set("params",
                params_val.has_value() ? std::move(*params_val)
                                       : base::Value(base::DictValue()));
      uds_server_->Broadcast(SerializeJson(frame));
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
  }
}

void ChromeBrowserMainExtraPartsAgentKernel::PostMainMessageLoopRun() {
  shutting_down_.store(true);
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
  daemon_profile_keep_alive_.reset();
  daemon_keep_alive_.reset();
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

  ui_task_runner_->PostTask(
      FROM_HERE,
      base::BindOnce(
          &ChromeBrowserMainExtraPartsAgentKernel::DispatchRequestOnUiThread,
          base::Unretained(this), connection_id, peer_pid, request_json,
          promise));

  if (future.wait_for(kUiDispatchTimeout) != std::future_status::ready) {
    return MakeErrorReply(0, "ERR_INTERNAL", "Kernel UI dispatch timed out");
  }
  return future.get();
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
             std::shared_ptr<std::promise<std::vector<std::string>>> p) {
            std::vector<std::string> out;
            if (!self->shutting_down_.load() && self->space_manager_) {
              for (const auto& [page_id, dialog] :
                   self->space_manager_->ListOpenDialogs()) {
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
            p->set_value(std::move(out));
          },
          base::Unretained(this), promise));

  if (future.wait_for(std::chrono::seconds(5)) != std::future_status::ready) {
    return {};
  }
  return future.get();
}

void ChromeBrowserMainExtraPartsAgentKernel::DispatchRequestOnUiThread(
    uint64_t connection_id,
    int32_t peer_pid,
    const std::string& request_json,
    std::shared_ptr<std::promise<std::string>> reply_promise) {
  if (shutting_down_.load() || !space_manager_) {
    reply_promise->set_value(
        MakeErrorReply(0, "ERR_INTERNAL", "AgentSpaceManager unavailable"));
    return;
  }

  auto parsed = base::JSONReader::ReadDict(request_json, base::JSON_PARSE_RFC);
  if (!parsed.has_value()) {
    reply_promise->set_value(
        MakeErrorReply(0, "ERR_INVALID_PARAMS", "Malformed JSON request"));
    return;
  }

  const int64_t id = parsed->FindInt("id").value_or(0);
  const std::string* method_ptr = parsed->FindString("method");
  if (!method_ptr || method_ptr->empty()) {
    reply_promise->set_value(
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
    features.Append("persistent-ai-page-pool");
    features.Append("cross-domain-host-approval");

    base::ListValue auth_modes;
    auth_modes.Append("shared");
    auth_modes.Append("private");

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
    res.Set("networkPolicies", std::move(net_policies));
    reply_promise->set_value(MakeOkReply(id, std::move(res)));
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
    }
    auto sess = space_manager_->RegisterAgent(name, ctype, connection_id,
                                              eff_pid, ttl, pref_id);
    reply_promise->set_value(MakeOkReply(id, AgentToDict(sess)));
    return;
  }

  if (method == "agent.heartbeat") {
    const std::string req_aid =
        params.FindString("agentId") ? *params.FindString("agentId") : "";
    if (is_latched_agent && !req_aid.empty() && req_aid != caller_agent_id) {
      reply_promise->set_value(MakeErrorReply(
          id, "ERR_HOST_ONLY_METHOD",
          "AI agent cannot send heartbeat on behalf of another agent"));
      return;
    }
    const std::string aid = !req_aid.empty() ? req_aid : caller_agent_id;
    AgentSessionInfo sess;
    auto st = space_manager_->HeartbeatAgent(aid, &sess);
    if (!st.ok) {
      reply_promise->set_value(MakeErrorReply(id, st.error_code, st.message));
      return;
    }
    reply_promise->set_value(MakeOkReply(id, AgentToDict(sess)));
    return;
  }

  if (method == "agent.unregister") {
    const std::string req_aid =
        params.FindString("agentId") ? *params.FindString("agentId") : "";
    if (is_latched_agent && !req_aid.empty() && req_aid != caller_agent_id) {
      reply_promise->set_value(MakeErrorReply(
          id, "ERR_HOST_ONLY_METHOD",
          "Only the host can forcibly unregister another AI agent"));
      return;
    }
    const std::string aid = !req_aid.empty() ? req_aid : caller_agent_id;
    std::vector<std::string> released;
    auto st = space_manager_->UnregisterAgent(aid, &released);
    if (!st.ok) {
      reply_promise->set_value(MakeErrorReply(id, st.error_code, st.message));
      return;
    }
    base::ListValue rel;
    for (const auto& pid : released) rel.Append(pid);
    base::DictValue res;
    res.Set("unregistered", true);
    res.Set("agentId", aid);
    res.Set("releasedPages", std::move(rel));
    reply_promise->set_value(MakeOkReply(id, std::move(res)));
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
    reply_promise->set_value(MakeOkReply(id, std::move(res)));
    return;
  }

  if (method == "page.assign") {
    if (!is_host_or_legacy) {
      reply_promise->set_value(MakeErrorReply(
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
      reply_promise->set_value(MakeErrorReply(id, st.error_code, st.message));
      return;
    }
    reply_promise->set_value(MakeOkReply(id, PageToDict(page)));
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
      reply_promise->set_value(MakeErrorReply(id, st.error_code, st.message));
      return;
    }
    reply_promise->set_value(MakeOkReply(id, PageToDict(page)));
    return;
  }

  if (method == "page.setPersistent") {
    if (!is_host_or_legacy) {
      reply_promise->set_value(MakeErrorReply(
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
      reply_promise->set_value(MakeErrorReply(id, st.error_code, st.message));
      return;
    }
    reply_promise->set_value(MakeOkReply(id, PageToDict(page)));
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
      reply_promise->set_value(MakeErrorReply(id, st.error_code, st.message));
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
    reply_promise->set_value(MakeOkReply(id, std::move(res)));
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
    reply_promise->set_value(MakeOkReply(id, std::move(res)));
    return;
  }

  if (method == "page.approveNavigation") {
    if (!is_host_or_legacy) {
      reply_promise->set_value(MakeErrorReply(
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
    PendingNavApprovalInfo resolved;
    auto st = space_manager_->ResolveNavigationApproval(req_id, decision,
                                                        execute_now, &resolved);
    if (!st.ok) {
      reply_promise->set_value(MakeErrorReply(id, st.error_code, st.message));
      return;
    }
    base::DictValue res;
    res.Set("resolved", true);
    res.Set("decision", decision);
    res.Set("request", PendingNavToDict(resolved));
    reply_promise->set_value(MakeOkReply(id, std::move(res)));
    return;
  }

  if (method == "space.create") {
    const std::string* am = params.FindString("authMode");
    if (!am || (*am != "shared" && *am != "private")) {
      reply_promise->set_value(MakeErrorReply(
          id, "ERR_INVALID_PARAMS", "authMode must be shared or private"));
      return;
    }
    AuthMode mode = (*am == "private") ? AuthMode::kPrivate : AuthMode::kShared;
    const std::string name =
        params.FindString("name") ? *params.FindString("name") : "";
    gfx::Size vp(1280, 800);
    if (const base::DictValue* v = params.FindDict("viewport")) {
      vp = gfx::Size(v->FindInt("width").value_or(1280),
                     v->FindInt("height").value_or(800));
    }
    SpaceSnapshot snap = space_manager_->CreateSpace(name, mode, vp);
    reply_promise->set_value(MakeOkReply(id, SpaceToDict(snap)));
    return;
  }

  if (method == "space.list") {
    base::ListValue list;
    for (const auto& s : space_manager_->ListSpaces()) {
      list.Append(SpaceToDict(s));
    }
    base::DictValue res;
    res.Set("spaces", std::move(list));
    reply_promise->set_value(MakeOkReply(id, std::move(res)));
    return;
  }

  if (method == "space.close") {
    const std::string sid =
        params.FindString("spaceId") ? *params.FindString("spaceId") : "";
    auto st = space_manager_->CloseSpace(sid);
    if (!st.ok) {
      reply_promise->set_value(MakeErrorReply(id, st.error_code, st.message));
      return;
    }
    base::DictValue res;
    res.Set("closed", true);
    reply_promise->set_value(MakeOkReply(id, std::move(res)));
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
      reply_promise->set_value(MakeErrorReply(id, st.error_code, st.message));
      return;
    }
    reply_promise->set_value(MakeOkReply(id, PageToDict(page)));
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
    reply_promise->set_value(MakeOkReply(id, std::move(res)));
    return;
  }

  if (method == "page.close") {
    const std::string pid =
        params.FindString("pageId") ? *params.FindString("pageId") : "";
    auto st = space_manager_->ClosePage(pid, caller_agent_id, is_host);
    if (!st.ok) {
      reply_promise->set_value(MakeErrorReply(id, st.error_code, st.message));
      return;
    }
    base::DictValue res;
    res.Set("closed", true);
    reply_promise->set_value(MakeOkReply(id, std::move(res)));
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
      reply_promise->set_value(MakeErrorReply(id, st.error_code, st.message));
      return;
    }
    base::DictValue res;
    res.Set("pageId", page.page_id);
    res.Set("viewAttached", true);
    res.Set("viewMounted", page.view_mounted);
    res.Set("controlState", ControlStateToString(cstate));
    res.Set("mountCount", static_cast<int>(page.mount_count));
    reply_promise->set_value(MakeOkReply(id, std::move(res)));
    return;
  }

  if (method == "page.detachView") {
    const std::string pid =
        params.FindString("pageId") ? *params.FindString("pageId") : "";
    PageSnapshot page;
    ControlState cstate = ControlState::kAgentRunning;
    auto st = space_manager_->DetachView(pid, &page, &cstate);
    if (!st.ok) {
      reply_promise->set_value(MakeErrorReply(id, st.error_code, st.message));
      return;
    }
    base::DictValue res;
    res.Set("pageId", page.page_id);
    res.Set("viewAttached", false);
    res.Set("viewMounted", false);
    res.Set("controlState", ControlStateToString(cstate));
    reply_promise->set_value(MakeOkReply(id, std::move(res)));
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
    reply_promise->set_value(MakeOkReply(id, std::move(res)));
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
      reply_promise->set_value(MakeErrorReply(id, st.error_code, st.message));
      return;
    }
    if (!caller_agent_id.empty() && page.assigned_agent_id.empty()) {
      space_manager_->AssignPage(page.page_id, caller_agent_id, std::nullopt,
                                 std::nullopt, {}, &page);
    }
    reply_promise->set_value(MakeOkReply(id, PageToDict(page)));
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
        reply_promise->set_value(MakeErrorReply(
            id, "ERR_INVALID_PARAMS", "pageId is required for AI detachTab"));
        return;
      }
      st = space_manager_->DetachNativeTab(space_manager_->GetActiveNativeTab());
    }
    if (!st.ok) {
      reply_promise->set_value(MakeErrorReply(id, st.error_code, st.message));
      return;
    }
    base::DictValue res;
    res.Set("detached", true);
    reply_promise->set_value(MakeOkReply(id, std::move(res)));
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
    reply_promise->set_value(MakeOkReply(id, std::move(res)));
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
    auto st = space_manager_->RequestTakeover(sid, pid, reason);
    if (!st.ok) {
      reply_promise->set_value(MakeErrorReply(id, st.error_code, st.message));
      return;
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
    reply_promise->set_value(MakeOkReply(id, std::move(res)));
    return;
  }

  if (method == "takeover.release") {
    const std::string sid =
        params.FindString("spaceId") ? *params.FindString("spaceId") : "";
    auto st = space_manager_->ReleaseTakeover(sid);
    if (!st.ok) {
      reply_promise->set_value(MakeErrorReply(id, st.error_code, st.message));
      return;
    }
    base::DictValue res;
    res.Set("spaceId", sid);
    res.Set("controlState", "AGENT_RUNNING");
    reply_promise->set_value(MakeOkReply(id, std::move(res)));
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
      reply_promise->set_value(MakeErrorReply(id, st.error_code, st.message));
      return;
    }
    base::DictValue res;
    res.Set("handled", true);
    res.Set("dialogType", dtype);
    reply_promise->set_value(MakeOkReply(id, std::move(res)));
    return;
  }

  if (method == "cdp.send") {
    const std::string pid =
        params.FindString("pageId") ? *params.FindString("pageId") : "";
    const std::string cdp_method =
        params.FindString("cdpMethod") ? *params.FindString("cdpMethod") : "";
    if (cdp_method.empty()) {
      reply_promise->set_value(
          MakeErrorReply(id, "ERR_INVALID_PARAMS", "Missing cdpMethod"));
      return;
    }

    auto auth = space_manager_->AuthorizeAgentPageAccess(pid, caller_agent_id,
                                                         is_host);
    if (!auth.ok) {
      reply_promise->set_value(
          MakeErrorReply(id, auth.error_code, auth.message));
      return;
    }
    if (!cdp_bridge_) {
      reply_promise->set_value(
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
    if (sec.verdict == core::SecurityVerdict::kDenyDomain) {
      reply_promise->set_value(
          MakeErrorReply(id, "ERR_DOMAIN_DENIED", sec.message));
      return;
    }
    if (sec.verdict == core::SecurityVerdict::kRequireHumanTakeover) {
      if (auto sid = space_manager_->GetSpaceIdForPage(pid); sid.has_value()) {
        auto tk_st = space_manager_->RequestTakeover(*sid, pid, sec.reason);
        if (!tk_st.ok) {
          LOG(WARNING) << "[gador] sensitive-action auto-takeover unavailable "
                          "for "
                       << pid << ": " << tk_st.error_code << " ("
                       << tk_st.message << ")";
        }
      }
      reply_promise->set_value(MakeErrorReply(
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
        reply_promise->set_value(
            MakeErrorReply(id, nav_st.error_code, nav_st.message));
        return;
      }
    }

    const bool was_discarded =
        (space_manager_->GetWebContentsByPageId(pid) == nullptr);
    if (!space_manager_->EnsurePageAwake(pid)) {
      reply_promise->set_value(MakeErrorReply(
          id, "ERR_TARGET_OUT_OF_SCOPE",
          "Failed to restore discarded Agent page before CDP dispatch"));
      return;
    }
    space_manager_->NotePageActivity(pid);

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
                               PendingCdpCall{id, pid, reply_promise});

    if (was_discarded && ui_task_runner_) {
      // Give the newly recreated offscreen WebContents a brief window to spin
      // up its renderer and default JS execution context before dispatching
      // the first CDP call, without blocking the UI thread.
      ui_task_runner_->PostDelayedTask(
          FROM_HERE,
          base::BindOnce(
              [](ChromeBrowserMainExtraPartsAgentKernel* self,
                 int64_t pending_id, std::string page_id,
                 std::string msg_payload) {
                if (self->shutting_down_.load(std::memory_order_relaxed) ||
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
                  if (prom) {
                    prom->set_value(MakeErrorReply(
                        req_id, "ERR_TARGET_OUT_OF_SCOPE",
                        "Failed to attach in-process DevToolsAgentHost to "
                        "target"));
                  }
                }
              },
              base::Unretained(this), cdp_id, pid, payload),
          base::Milliseconds(700));
      return;
    }

    if (!cdp_bridge_->DispatchMessage(pid, base::as_byte_span(payload))) {
      pending_cdp_calls_.erase(cdp_id);
      reply_promise->set_value(MakeErrorReply(
          id, "ERR_TARGET_OUT_OF_SCOPE",
          "Failed to attach in-process DevToolsAgentHost to target"));
    }
    return;
  }

  if (method == "network.setTunnel") {
    if (!network_tunnel_provider_) {
      reply_promise->set_value(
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
        reply_promise->set_value(
            MakeErrorReply(id, "ERR_SPACE_NOT_FOUND", "Space not found"));
        return;
      }
      if (sp->auth_mode != AuthMode::kPrivate) {
        reply_promise->set_value(MakeErrorReply(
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
      reply_promise->set_value(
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
        reply_promise->set_value(MakeErrorReply(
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
      reply_promise->set_value(MakeErrorReply(
          id, "ERR_INVALID_PARAMS",
          "strict_tunnel mode requires webrtcPolicy=disable_non_proxied_udp"));
      return;
    }
    if (const std::string* v6 = params.FindString("ipv6Policy")) {
      if (*v6 != "disable" && *v6 != "prefer_ipv4" && *v6 != "auto") {
        reply_promise->set_value(MakeErrorReply(
            id, "ERR_INVALID_PARAMS",
            "Invalid ipv6Policy (expected disable, prefer_ipv4, or auto)"));
        return;
      }
      cfg.ipv6_policy = *v6;
    }
    cfg.fail_closed = params.FindBool("failClosed")
                          .value_or(cfg.mode == RouteMode::kStrictTunnel);

    if (!network_tunnel_provider_->SetTunnel(cfg)) {
      reply_promise->set_value(MakeErrorReply(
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
      reply_promise->set_value(
          MakeErrorReply(id, "ERR_INTERNAL", "Tunnel status unavailable"));
      return;
    }
    reply_promise->set_value(MakeOkReply(id, TunnelToDict(statuses[0])));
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
    reply_promise->set_value(MakeOkReply(id, std::move(res)));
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
    reply_promise->set_value(MakeOkReply(id, std::move(res)));
    return;
  }

  if (method == "ui.setAppearance") {
    if (!profile_) {
      reply_promise->set_value(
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
    reply_promise->set_value(MakeOkReply(id, std::move(res)));
    return;
  }

  reply_promise->set_value(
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

    if (const base::DictValue* err = parsed->FindDict("error")) {
      const std::string msg =
          err->FindString("message") ? *err->FindString("message") : "CDP error";
      pending.promise->set_value(
          MakeErrorReply(pending.rpc_id, "ERR_INTERNAL", msg));
    } else if (base::Value* result = parsed->Find("result")) {
      pending.promise->set_value(
          MakeOkReply(pending.rpc_id, std::move(*result)));
    } else {
      pending.promise->set_value(
          MakeOkReply(pending.rpc_id, base::DictValue()));
    }
    return;
  }

  // Unsolicited CDP event -> broadcast to connected UDS clients.
  if (uds_server_) {
    base::DictValue params;
    params.Set("pageId", page_id);
    params.Set("payload", std::move(*parsed));

    base::DictValue frame;
    frame.Set("event", "cdp.event");
    frame.Set("params", std::move(params));
    uds_server_->Broadcast(SerializeJson(frame));
  }
}

void ChromeBrowserMainExtraPartsAgentKernel::
    FailPendingCdpCallsForPageOnUiThread(const std::string& page_id) {
  for (auto it = pending_cdp_calls_.begin(); it != pending_cdp_calls_.end();) {
    if (it->second.page_id == page_id) {
      it->second.promise->set_value(MakeErrorReply(
          it->second.rpc_id, "ERR_PAGE_NOT_FOUND", "Page closed during CDP"));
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
    pending.promise->set_value(MakeErrorReply(
        pending.rpc_id, "ERR_INTERNAL", "Browser shutting down"));
  }
  pending_cdp_calls_.clear();
}

}  // namespace agent_kernel
