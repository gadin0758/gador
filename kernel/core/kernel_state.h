#ifndef CHROME_BROWSER_AGENT_KERNEL_CORE_KERNEL_STATE_H_
#define CHROME_BROWSER_AGENT_KERNEL_CORE_KERNEL_STATE_H_

#include <cstdint>
#include <map>
#include <optional>
#include <string>
#include <string_view>
#include <vector>

namespace agent_kernel::core {

enum class AuthMode {
  kShared,
  kPrivate,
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
  std::string assigned_agent_id;
  std::string assigned_agent_name;
  bool persistent_open = false;
  bool auto_claim = true;
  std::string locked_domain;
  std::vector<std::string> allowed_domains;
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
  OpStatus CloseSpace(const std::string& space_id,
                      std::vector<std::string>* closed_pages = nullptr);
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
  OpStatus ResolveNavigationApproval(const std::string& request_id,
                                     const std::string& decision,
                                     PendingNavigationApproval* out_resolved = nullptr);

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

  // Computes the Chromium net::ProxyConfig rules string.
  // When strict_tunnel + fail_closed + !tunnel_healthy, returns a Fail-Closed
  // blackhole rule ("PROXY 0.0.0.0:0") so traffic NEVER silently falls back direct.
  static std::string ComputeEffectiveProxyRule(const TunnelPolicy& policy);

 private:
  void RefreshAgentStates();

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
};

const char* AuthModeToString(AuthMode mode);
const char* ControlStateToString(ControlState state);
const char* RouteModeToString(RouteMode mode);

}  // namespace agent_kernel::core

#endif  // CHROME_BROWSER_AGENT_KERNEL_CORE_KERNEL_STATE_H_
