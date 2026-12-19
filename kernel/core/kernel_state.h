#ifndef CHROME_BROWSER_AGENT_KERNEL_CORE_KERNEL_STATE_H_
#define CHROME_BROWSER_AGENT_KERNEL_CORE_KERNEL_STATE_H_

#include <cstdint>
#include <map>
#include <optional>
#include <string>
#include <string_view>
#include <vector>

#include "auth_status.h"
#include "egress_guard.h"

namespace agent_kernel::core {

// shared   : reuses the user's personal profile (main jar).
// private  : fully isolated throw-away OTR jar.
// scoped   : read-only one-way projection of the main jar for inherit_domains.
// identity : persistent named identity profile (own jar, survives close).
enum class AuthMode {
  kShared,
  kPrivate,
  kScoped,
  kIdentity,
};

enum class ControlState {
  kAgentRunning,
  kUserObserving,
  kUserActive,
};

// 页面视图卸载原因：决定卸载后所在 AgentSpace 的控制态流转。
enum class UnmountReason {
  kAgentDetach,
  kUserClosedWindow,
  kPageDestroyed,
};

// 当前 Ozone 平台是否支持真实顶层视图挂载。
struct ViewMountCapability {
  bool available = true;
  std::string reason;
};

// 根据已解析的 Ozone 平台名称判断真实视图挂载能力（headless 或空视为不可用）。
ViewMountCapability ResolveViewMountCapability(std::string_view ozone_platform);

// 纯策略：计算单个页面停止视图挂载后，其所属空间应进入的控制态。
ControlState ResolveControlStateAfterUnmount(ControlState current,
                                             bool other_page_still_mounted,
                                             UnmountReason reason);

enum class RouteMode {
  kStrictTunnel,
  kDirectOnly,
  kCustom,
};

struct Viewport {
  int width = 1280;
  int height = 800;
};

struct OpenDialog {
  std::string type;  // alert | confirm | prompt | beforeunload
  std::string message;
  std::string default_prompt;
  std::string url;
};

struct SpaceInfo {
  std::string space_id;
  std::string name;
  AuthMode auth_mode = AuthMode::kShared;
  ControlState control_state = ControlState::kAgentRunning;
  Viewport default_viewport;
  // 安全底座默认策略：shared 默认 enforce_exfil，private 默认 audit。
  EgressPolicy egress_policy = EgressPolicy::kEnforceExfil;
  WritePolicy write_policy = WritePolicy::kFull;
  std::vector<std::string> egress_allowed_domains;

  // Named Identity Profile (auth_mode == kIdentity) and Scoped Cookie
  // Projection (auth_mode == kScoped).
  std::string identity;
  std::vector<std::string> inherit_domains;
  bool write_back = false;
};

// Active human-login handoff session for one AgentSpace.
struct LoginSession {
  std::string space_id;
  std::string page_id;
  std::string domain;
  std::string login_url;
  std::vector<AuthHintRule> auth_hints;
  int64_t stable_ms = 1500;
  int64_t logged_in_since_ms = 0;
  bool left_login_path = false;
};

// Upper bound of the login auto-complete stability window. The Chromium glue
// clamps the raw RPC input to [500, kMaxLoginStableMs] before it reaches the
// LoginHandoffWatcher; the core keeps the same ceiling (its floor stays 0 so
// the daemon regression harness can exercise immediate handback).
inline constexpr int64_t kMaxLoginStableMs = 5000;

struct CreateSpaceOptions {
  std::string name;
  AuthMode auth_mode = AuthMode::kShared;
  Viewport default_viewport;
  std::string identity;
  std::vector<std::string> inherit_domains;
  bool write_back = false;
};

struct PageInfo {
  std::string page_id;
  std::string space_id;
  std::string url;
  Viewport viewport;
  bool view_attached = false;
  bool view_mounted = false;
  bool view_interactive = false;
  uint64_t mount_count = 0;
  bool in_personal_tab_strip = false;  // Invariant: always false
  std::optional<OpenDialog> open_dialog;

  // Multi-agent allocation, persistent-open grant, and same-site domain lock.
  bool released = false;
  std::string assigned_agent_id;
  std::string assigned_agent_name;
  bool persistent_open = false;
  bool auto_claim = true;
  std::string locked_domain;
  std::vector<std::string> allowed_domains;
  std::optional<EgressPolicy> egress_policy_override;
};

struct EffectiveSecurityPolicy {
  std::string space_id;
  std::string page_id;
  EgressPolicy space_egress_policy = EgressPolicy::kEnforceExfil;
  std::optional<EgressPolicy> page_egress_policy_override;
  EgressPolicy effective_egress_policy = EgressPolicy::kEnforceExfil;
  WritePolicy write_policy = WritePolicy::kFull;
  std::vector<std::string> space_allowed_domains;
  std::vector<std::string> page_allowed_domains;
  std::vector<std::string> global_allowed_domains;
  std::vector<std::string> effective_allowed_domains;
};

struct AgentSession {
  std::string agent_id;
  std::string agent_name;
  std::string client_type = "mcp";
  uint64_t connection_id = 0;
  int32_t peer_pid = 0;
  int64_t lease_ttl_ms = 30000;
  int64_t connected_at_ms = 0;
  int64_t last_heartbeat_ms = 0;
  size_t assigned_page_count = 0;
  std::string state = "waiting";  // "waiting" | "assigned"
};

struct PendingNavigationApproval {
  std::string request_id;
  std::string page_id;
  std::string agent_id;
  std::string agent_name;
  std::string from_url;
  std::string from_domain;
  std::string target_url;
  std::string target_domain;
  int64_t created_at_ms = 0;
};

struct TunnelPolicy {
  std::string scope = "browser";  // "browser" or "space:<spaceId>"
  RouteMode mode = RouteMode::kDirectOnly;
  std::optional<std::string> endpoint;
  std::optional<std::string> doh_server;
  std::vector<std::string> bypass_list = {"localhost", "127.0.0.1", "::1"};
  std::string webrtc_policy = "disable_non_proxied_udp";
  std::string ipv6_policy = "disable";  // disable | prefer_ipv4 | auto
  bool os_proxy_disabled = true;
  bool fail_closed = false;
  bool tunnel_healthy = true;
};

struct OpStatus {
  bool ok = true;
  std::string error_code;
  std::string message;

  static OpStatus Ok() { return {}; }
  static OpStatus Error(std::string code, std::string msg) {
    return {false, std::move(code), std::move(msg)};
  }
};

// Pure C++20 core kernel state machine shared by Chromium glue and standalone
// host tests. Enforces all P0/P1 invariants:
//  - Dual-mode auth isolation (shared vs private)
//  - Strict non-zero viewport and detached-from-TabStrip invariant
//  - Hot attach/detach view & USER_ACTIVE write-freeze (ERR_HUMAN_IN_CONTROL)
//  - Cross-connection JS dialog persistence
//  - Independent VPN policy & Fail-Closed Kill-Switch
class KernelState {
 public:
  KernelState();
  ~KernelState();

  std::string CreateSpace(const std::string& name,
                          AuthMode auth_mode,
                          Viewport default_viewport = {});
  // Validates identity / scoped invariants and returns ERR_INVALID_PARAMS on
  // violation. Named identities are lazily marked loaded and keep their cookie
  // jar across space close/reopen; scoped spaces receive a one-way read-only
  // projection of the main profile's cookies for their inherit_domains.
  OpStatus CreateSpaceWithOptions(const CreateSpaceOptions& opts,
                                  SpaceInfo* out_space);
  OpStatus CloseSpace(const std::string& space_id,
                      std::vector<std::string>* closed_pages = nullptr,
                      int64_t now_ms = 0);
  std::optional<SpaceInfo> GetSpace(const std::string& space_id) const;
  std::vector<SpaceInfo> ListSpaces() const;

  OpStatus OpenPage(const std::string& space_id,
                    const std::string& url,
                    std::optional<Viewport> viewport,
                    PageInfo* out_page,
                    const std::string& owner_agent_id = "");
  OpStatus CapturePopupPage(const std::string& source_page_id,
                            const std::string& target_url,
                            PageInfo* out_page);
  OpStatus ClosePage(const std::string& page_id,
                     const std::string& caller_agent_id = "",
                     bool is_host = true);
  std::optional<PageInfo> GetPage(const std::string& page_id) const;
  std::vector<PageInfo> ListPages(
      const std::optional<std::string>& space_id = std::nullopt) const;
  std::vector<PageInfo> ListPagesForCaller(
      const std::optional<std::string>& space_id,
      const std::string& caller_agent_id,
      bool is_host) const;

  // 设置/查询当前运行时是否允许真实视图挂载。
  void set_view_mount_available(bool available) {
    view_mount_available_ = available;
  }
  bool view_mount_available() const { return view_mount_available_; }

  // Hot-mount into AgentSpaceWindow WebView (zero-copy) or detach to dock.
  OpStatus AttachView(const std::string& page_id,
                      bool interactive,
                      PageInfo* out_page = nullptr,
                      ControlState* out_state = nullptr);
  OpStatus DetachView(const std::string& page_id,
                      PageInfo* out_page = nullptr,
                      ControlState* out_state = nullptr);

  OpStatus RequestTakeover(
      const std::string& space_id,
      const std::optional<std::string>& page_id = std::nullopt);
  // 安全围栏自动触发接管：桌面模式优先挂视图并锁 USER_ACTIVE；无头模式
  // ERR_VIEW_MOUNT_UNAVAILABLE 时强制降级为空间级 USER_ACTIVE 锁，绝不放过。
  OpStatus EnforceSecurityTakeover(const std::string& space_id,
                                   const std::string& page_id);
  OpStatus ReleaseTakeover(const std::string& space_id);

  // 人类主动关闭视图窗口后的状态收口（与 Chromium 侧 OnViewWindowClosed 对齐）。
  OpStatus NotifyViewWindowClosed(const std::string& page_id,
                                  ControlState* out_state = nullptr,
                                  std::string* out_space_id = nullptr);

  // Multi-agent Waiting Room, exclusive page lease, persistent-open pool, and
  // crash-safe disconnect/heartbeat/PID recovery.
  AgentSession RegisterAgent(const std::string& agent_name,
                             const std::string& client_type,
                             uint64_t connection_id,
                             int32_t peer_pid,
                             int64_t now_ms,
                             int64_t lease_ttl_ms = 30000,
                             const std::string& preferred_agent_id = "");
  OpStatus HeartbeatAgent(const std::string& agent_id,
                          int64_t now_ms,
                          AgentSession* out_session = nullptr);
  OpStatus UnregisterAgent(const std::string& agent_id,
                           std::vector<std::string>* released_pages = nullptr);
  std::vector<std::string> OnConnectionDisconnected(
      uint64_t connection_id,
      std::string* out_agent_id = nullptr);
  std::vector<std::pair<std::string, std::string>> SweepExpiredAgents(
      int64_t now_ms,
      bool check_pid_liveness = true);
  std::optional<AgentSession> FindAgentByConnection(uint64_t connection_id) const;
  std::optional<AgentSession> GetAgent(const std::string& agent_id) const;
  std::vector<AgentSession> ListAgents() const;

  OpStatus AssignPage(const std::string& page_id,
                      const std::string& agent_id,
                      std::optional<bool> persistent_open,
                      std::optional<bool> auto_claim,
                      const std::vector<std::string>& extra_allowed_domains,
                      PageInfo* out_page = nullptr);
  OpStatus ReleasePage(const std::string& page_id,
                       const std::string& caller_agent_id,
                       bool is_host,
                       std::optional<bool> keep_persistent = std::nullopt,
                       PageInfo* out_page = nullptr);
  OpStatus SetPagePersistent(const std::string& page_id,
                             bool persistent_open,
                             bool auto_claim,
                             const std::vector<std::string>& extra_allowed_domains,
                             PageInfo* out_page = nullptr);
  OpStatus ClaimPage(const std::string& agent_id,
                     const std::optional<std::string>& preferred_page_id,
                     PageInfo* out_page,
                     bool* out_assigned);

  // Validates scope (ERR_TARGET_OUT_OF_SCOPE), multi-agent exclusive lease
  // (ERR_PAGE_LOCKED_BY_OTHER_AGENT), control state (ERR_HUMAN_IN_CONTROL),
  // and network Kill-Switch (ERR_TUNNEL_DISCONNECTED_FAIL_CLOSED).
  OpStatus AuthorizeAgentMutation(const std::string& page_id) const;
  OpStatus AuthorizeAgentPageAccess(const std::string& page_id,
                                    const std::string& caller_agent_id,
                                    bool is_host) const;

  // Enforces same-domain/subdomain navigation lock; cross-domain navigation
  // creates a pending host approval request instead of navigating directly.
  OpStatus CheckCrossDomainNavigation(const std::string& page_id,
                                      const std::string& caller_agent_id,
                                      bool is_host,
                                      const std::string& target_url,
                                      int64_t now_ms,
                                      PendingNavigationApproval* out_pending = nullptr);
  OpStatus UpdatePageUrl(const std::string& page_id,
                         const std::string& new_url,
                         bool update_locked_domain = false);
  std::vector<PendingNavigationApproval> ListPendingNavigations() const;
  OpStatus ResolveNavigationApproval(
      const std::string& request_id,
      const std::string& decision,
      PendingNavigationApproval* out_resolved = nullptr,
      bool persist_global = false);

  // Host-managed global cross-domain allow-list that applies to every Agent
  // page (in addition to each page's own allowed_domains).
  std::vector<std::string> GetGlobalAllowedDomains() const;
  // Adds (or normalizes) one domain; added_out receives the normalized value,
  // and was_added_out reports whether the domain was newly inserted.
  OpStatus AddGlobalAllowedDomain(const std::string& domain,
                                  std::string* added_out = nullptr,
                                  bool* was_added_out = nullptr);
  OpStatus RemoveGlobalAllowedDomain(const std::string& domain,
                                     bool* removed_out = nullptr);
  // Replaces the whole list; invalid entries reject the call without any
  // partial mutation.
  OpStatus SetGlobalAllowedDomains(const std::vector<std::string>& domains);

  // Disk persistence is opt-in: it is only enabled when GADOR_AI_GRANTS_FILE
  // is non-empty in the environment or SetGrantsFilePath() is called, so
  // in-memory tests never touch ~/.config/gador/ai-page-grants.json.
  void SetGrantsFilePath(const std::string& path);
  const std::string& grants_file_path() const { return grants_file_path_; }

  // Non-blocking JS dialog lifecycle (survives client disconnects/reconnects).
  OpStatus RecordDialogOpened(const std::string& page_id, OpenDialog dialog);
  OpStatus HandleDialog(const std::string& page_id,
                        bool accept,
                        const std::optional<std::string>& prompt_text,
                        std::string* out_dialog_type = nullptr);
  std::vector<std::pair<std::string, OpenDialog>> ListOpenDialogs() const;

  // Independent VPN / Tunnel policy engine.
  OpStatus SetTunnelPolicy(TunnelPolicy policy, TunnelPolicy* out_effective = nullptr);
  OpStatus SetTunnelHealth(const std::string& scope, bool healthy);
  OpStatus CheckNetworkAllowedForSpace(const std::string& space_id) const;
  std::vector<TunnelPolicy> GetTunnelStatuses(
      const std::optional<std::string>& scope = std::nullopt) const;

  // 出站策略、写策略与审计查询（修改接口仅限宿主机调用，由 RPC 路由层硬拦截）。
  OpStatus SetSpaceEgressPolicy(const std::string& space_id,
                                EgressPolicy policy);
  OpStatus SetPageEgressPolicy(const std::string& page_id,
                               std::optional<EgressPolicy> policy_override);
  OpStatus SetSpaceWritePolicy(const std::string& space_id, WritePolicy policy);
  OpStatus SetSpaceEgressAllowedDomains(
      const std::string& space_id,
      const std::vector<std::string>& domains);
  OpStatus AddSpaceEgressAllowedDomain(const std::string& space_id,
                                       const std::string& domain);
  OpStatus RemoveSpaceEgressAllowedDomain(const std::string& space_id,
                                          const std::string& domain);
  OpStatus GetEffectiveSecurityPolicy(
      const std::optional<std::string>& space_id,
      const std::optional<std::string>& page_id,
      EffectiveSecurityPolicy* out_policy) const;
  EgressDecision EvaluateAndRecordEgress(
      const std::string& page_id,
      const std::string& target_url,
      const std::string& method,
      EgressRequestKind kind,
      bool is_keepalive,
      const std::vector<EgressHeader>& headers,
      int64_t timestamp_ms,
      bool original_method_is_write = false,
      bool original_is_keepalive = false,
      bool original_had_sensitive_header = false);
  std::vector<EgressPageSummary> GetEgressSummaries(
      const std::optional<std::string>& space_id = std::nullopt,
      const std::optional<std::string>& page_id = std::nullopt) const;
  std::vector<EgressEventRecord> GetEgressEvents(
      const std::optional<std::string>& space_id = std::nullopt,
      const std::optional<std::string>& page_id = std::nullopt,
      size_t limit = 100) const;

  // Computes the Chromium net::ProxyConfig rules string.
  // When strict_tunnel + fail_closed + !tunnel_healthy, returns a Fail-Closed
  // blackhole rule ("PROXY 0.0.0.0:0") so traffic NEVER silently falls back direct.
  static std::string ComputeEffectiveProxyRule(const TunnelPolicy& policy);

  // ---------------------------------------------------------------------
  // Cookie metadata buckets (CookieMeta has NO `value` field by design).
  //  - kShared   -> personal_cookies_meta_ (the user's main profile jar)
  //  - kIdentity -> identity_cookies_[identity] (persistent named jar)
  //  - kPrivate  -> space_cookies_[space_id] (throw-away)
  //  - kScoped   -> space_cookies_[space_id] (one-way projection snapshot)
  // ---------------------------------------------------------------------
  void SeedPersonalCookieMeta(const CookieMeta& cookie);
  OpStatus SetCookieMetaForSpace(const std::string& space_id,
                                 const CookieMeta& cookie);
  // Empty `name` clears every cookie for `domain`; empty `domain` clears the
  // whole bucket of that space. NEVER touches the main profile jar when called
  // on a scoped / private / identity space.
  OpStatus DeleteCookiesForSpace(const std::string& space_id,
                                 const std::string& domain,
                                 const std::string& name = "");
  std::vector<CookieMeta> ListCookiesForSpace(const std::string& space_id) const;
  OpStatus EvaluateSpaceAuthStatus(const std::string& space_id,
                                   const std::vector<std::string>& domains,
                                   const std::vector<AuthHintRule>& auth_hints,
                                   std::vector<DomainAuthStatus>* out_results)
      const;

  // Named identity lifecycle (idle unload keeps the persistent cookie jar).
  bool IsIdentityLoaded(const std::string& identity) const;
  std::vector<std::string> UnloadIdleIdentities(int64_t now_ms,
                                                int64_t idle_timeout_ms);

  // ---------------------------------------------------------------------
  // RequestLogin state machine: hand a mountable view to the human, detect
  // login completion from cookie metadata, and hand control back.
  // ---------------------------------------------------------------------
  OpStatus RequestLogin(const std::string& space_id,
                        const std::string& domain,
                        const std::string& login_url,
                        const std::vector<AuthHintRule>& auth_hints,
                        int64_t stable_ms,
                        PageInfo* out_page,
                        std::string* out_login_url);
  OpStatus CompleteLogin(const std::string& space_id,
                         const std::string& trigger,
                         LoginSession* out_completed);
  OpStatus EvaluateLoginAutoComplete(const std::string& space_id,
                                     int64_t now_ms,
                                     bool* out_completed,
                                     LoginSession* out_session);
  void NotifyLoginPageNavigated(const std::string& space_id,
                                const std::string& new_url);
  std::optional<LoginSession> GetActiveLoginSession(
      const std::string& space_id) const;

  // Host-only simulation path used by the daemon regression harness: validates
  // that the page exists inside an AgentSpace but intentionally does NOT
  // enforce the USER_ACTIVE write-freeze or agent lease, so a host/test caller
  // can simulate the human browser logging in while the space is human-owned.
  // AI agents never reach this path.
  OpStatus AuthorizeHostPageSimulation(const std::string& page_id) const;

 private:
  void RefreshAgentStates();
  void LoadGlobalAllowedDomainsFromDisk();
  void PersistGlobalAllowedDomains() const;

  struct IdentityLoadState {
    int active_spaces = 0;
    int64_t idle_since_ms = 0;
  };

  OpStatus OpenPageInternal(const std::string& space_id,
                            const std::string& url,
                            std::optional<Viewport> viewport,
                            PageInfo* out_page,
                            const std::string& owner_agent_id,
                            bool allow_user_active);
  void DiscardPage(const std::string& page_id);
  std::vector<CookieMeta>* MutableCookieBucketForSpace(const std::string& space_id);
  const std::vector<CookieMeta>* CookieBucketForSpace(
      const std::string& space_id) const;
  LoginSession FinishLoginSession(const std::string& space_id);

  bool view_mount_available_ = true;
  uint64_t next_space_seq_ = 1;
  uint64_t next_page_seq_ = 1;
  uint64_t next_agent_seq_ = 1;
  uint64_t next_nav_req_seq_ = 1;
  std::map<std::string, SpaceInfo> spaces_;
  std::map<std::string, PageInfo> pages_;
  std::map<std::string, TunnelPolicy> routes_;
  std::map<std::string, AgentSession> agents_;
  std::map<std::string, PendingNavigationApproval> pending_navigations_;
  std::vector<std::string> global_allowed_domains_;
  std::string grants_file_path_;
  AgentEgressGuard egress_guard_;
  std::map<std::string, LoginSession> login_sessions_;
  std::map<std::string, IdentityLoadState> loaded_identities_;
  std::vector<CookieMeta> personal_cookies_meta_;
  std::map<std::string, std::vector<CookieMeta>> identity_cookies_;
  std::map<std::string, std::vector<CookieMeta>> space_cookies_;
};

const char* AuthModeToString(AuthMode mode);
const char* ControlStateToString(ControlState state);
const char* RouteModeToString(RouteMode mode);

}  // namespace agent_kernel::core

#endif  // CHROME_BROWSER_AGENT_KERNEL_CORE_KERNEL_STATE_H_
