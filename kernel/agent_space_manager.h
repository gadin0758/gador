#ifndef CHROME_BROWSER_AGENT_KERNEL_AGENT_SPACE_MANAGER_H_
#define CHROME_BROWSER_AGENT_KERNEL_AGENT_SPACE_MANAGER_H_

#include <cstdint>
#include <functional>
#include <map>
#include <memory>
#include <optional>
#include <string>
#include <utility>
#include <vector>

#include "base/callback_list.h"
#include "base/files/file_path.h"
#include "base/functional/callback.h"
#include "base/memory/raw_ptr.h"
#include "base/memory/scoped_refptr.h"
#include "base/memory/weak_ptr.h"
#include "base/no_destructor.h"
#include "base/task/sequenced_task_runner.h"
#include "base/timer/timer.h"
#include "chrome/browser/agent_kernel/agent_web_contents_delegate.h"
#include "chrome/browser/agent_kernel/core/auth_status.h"
#include "chrome/browser/agent_kernel/core/egress_guard.h"
#include "chrome/browser/agent_kernel/core/page_lifecycle_policy.h"
#include "chrome/browser/profiles/profile_keyed_service_factory.h"
#include "components/keep_alive_registry/scoped_keep_alive.h"
#include "components/keyed_service/core/keyed_service.h"
#include "ui/gfx/geometry/size.h"
#include "url/gurl.h"
#include "url/origin.h"

class Profile;
class ScopedProfileKeepAlive;

namespace content {
class BrowserContext;
class WebContents;
}  // namespace content

namespace agent_kernel {

class AgentOffscreenHost;
class AgentViewWindow;
class NativeTabLifecycleObserver;
class PageFeedbackObserver;

enum class TabAiState {
  kNone,
  kRunning,
  kPaused,
};

struct TabAiBadge {
  TabAiState state = TabAiState::kNone;
  std::string agent_id;
  std::string agent_name;
  bool persistent_open = false;
  bool has_pending_nav = false;
};

struct AgentSessionInfo {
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

struct PendingNavApprovalInfo {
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

struct NativeTabInfo {
  raw_ptr<content::WebContents> web_contents = nullptr;
  std::string url;
  std::string title;
  bool active = false;
  int tab_index = -1;
  bool ai_controlled = false;
  std::string page_id;
  std::string space_id;
  TabAiState ai_state = TabAiState::kNone;
  std::string assigned_agent_id;
  std::string assigned_agent_name;
  bool persistent_open = false;
  bool auto_claim = true;
  std::string locked_domain;
  std::vector<std::string> allowed_domains;
  size_t pending_nav_count = 0;
};

struct NativeTabHostHooks {
  NativeTabHostHooks();
  NativeTabHostHooks(const NativeTabHostHooks&);
  NativeTabHostHooks& operator=(const NativeTabHostHooks&);
  NativeTabHostHooks(NativeTabHostHooks&&);
  NativeTabHostHooks& operator=(NativeTabHostHooks&&);
  ~NativeTabHostHooks();

  base::RepeatingCallback<content::WebContents*(Profile*, const GURL&)>
      open_native_tab;
  base::RepeatingCallback<void(content::WebContents*)> close_native_tab;
  base::RepeatingCallback<content::WebContents*(Profile*)> get_active_native_tab;
  base::RepeatingCallback<std::vector<NativeTabInfo>(Profile*)> list_native_tabs;
  base::RepeatingCallback<bool(content::WebContents*)> focus_native_tab;
};

enum class AuthMode {
  // Single-process shared persistent Profile* (cookies/storage/extensions shared,
  // personal HistoryTabHelper and SessionService intentionally excluded).
  kShared,
  // Isolated ephemeral OTRProfileID (zero shared login state, destroyed on close).
  kPrivate,
  // Isolated ephemeral OTRProfileID seeded with a one-way read-only cookie
  // projection from the owner profile for explicitly listed domains.
  kScoped,
  // Lazy-loaded restricted persistent Profile under user-data-dir/identities/<name>/.
  kIdentity,
};

enum class ControlState {
  kAgentRunning,
  kUserObserving,
  kUserActive,
};

struct AgentPageRecord {
  AgentPageRecord();
  ~AgentPageRecord();

  std::string page_id;
  std::string space_id;
  // Owned offscreen WebContents (used in headless/daemon mode).
  std::unique_ptr<content::WebContents> web_contents;
  std::unique_ptr<AgentOffscreenHost> offscreen_host;
  // 声明在 web_contents/offscreen_host 之后，析构时优先释放真实顶层窗口。
  std::unique_ptr<AgentViewWindow> view_window;
  // Non-owning pointer when hosted directly as a native Browser tab.
  raw_ptr<content::WebContents> native_tab_wc = nullptr;
  std::unique_ptr<NativeTabLifecycleObserver> native_tab_observer;
  std::unique_ptr<PageFeedbackObserver> feedback;
  bool released = false;
  bool owned_native_tab = false;
  gfx::Size viewport{1280, 800};
  bool view_attached = false;
  bool view_interactive = false;
  uint64_t mount_count = 0;

  // Idle lifecycle (see core::DecidePageLifecycle). last_activity_ms is the
  // epoch-ms of the last request/CDP activity on this page; discarded is true
  // while the WebContents + offscreen host have been released for memory;
  // saved_url is the URL to reload on wake (the open-time URL, refreshed with
  // the last committed URL at discard time).
  int64_t last_activity_ms = 0;
  bool discarded = false;
  std::string saved_url;
  // Mirror of the last committed URL seen while the human was in control
  // (USER_ACTIVE). The live URL is always read from effective_web_contents();
  // this cache only keeps page->url / page->locked_domain in sync with the
  // human's final landing page (e.g. after an SSO redirect chain) and serves
  // as a fallback when no WebContents is alive.
  std::string url;

  // Multi-agent exclusive lease, persistent always-open pool & domain lock.
  std::string assigned_agent_id;
  std::string assigned_agent_name;
  bool persistent_open = false;
  bool auto_claim = true;
  std::string locked_domain;
  std::vector<std::string> allowed_domains;
  std::optional<core::EgressPolicy> egress_policy_override;

  content::WebContents* effective_web_contents() const {
    return native_tab_wc ? native_tab_wc.get() : web_contents.get();
  }
  bool is_native_tab() const { return native_tab_wc != nullptr; }
};

struct CreateSpaceOptions {
  std::string name;
  AuthMode auth_mode = AuthMode::kShared;
  std::string identity;
  std::vector<std::string> inherit_domains;
  bool write_back = false;
  gfx::Size default_viewport{1280, 800};
};

struct AgentSpaceRecord {
  std::string space_id;
  std::string name;
  AuthMode auth_mode = AuthMode::kShared;
  std::string identity;
  std::vector<std::string> inherit_domains;
  bool write_back = false;
  ControlState control_state = ControlState::kAgentRunning;
  core::EgressPolicy egress_policy = core::EgressPolicy::kEnforceExfil;
  core::WritePolicy write_policy = core::WritePolicy::kFull;
  std::vector<std::string> egress_allowed_domains;
  gfx::Size default_viewport{1280, 800};
  // Original persistent Profile* for kShared, restricted identity Profile* for
  // kIdentity, or unique OTR Profile* for kPrivate / kScoped.
  raw_ptr<Profile> effective_profile = nullptr;
};

struct SpaceSnapshot {
  std::string space_id;
  std::string name;
  AuthMode auth_mode = AuthMode::kShared;
  ControlState control_state = ControlState::kAgentRunning;
  core::EgressPolicy egress_policy = core::EgressPolicy::kEnforceExfil;
  core::WritePolicy write_policy = core::WritePolicy::kFull;
  std::string identity;
  std::vector<std::string> inherit_domains;
  bool write_back = false;
};

struct EffectiveEgressPolicyInfo {
  std::string space_id;
  std::string page_id;
  core::EgressPolicy space_egress_policy = core::EgressPolicy::kEnforceExfil;
  std::optional<core::EgressPolicy> page_egress_policy_override;
  core::EgressPolicy effective_egress_policy = core::EgressPolicy::kEnforceExfil;
  core::WritePolicy write_policy = core::WritePolicy::kFull;
  std::vector<std::string> space_allowed_domains;
  std::vector<std::string> page_allowed_domains;
  std::vector<std::string> global_allowed_domains;
  std::vector<std::string> effective_allowed_domains;
};

struct SpaceWithAuthSummary {
  SpaceSnapshot space;
  std::vector<core::DomainAuthStatus> auth_statuses;
};

struct PageSnapshot {
  std::string page_id;
  std::string space_id;
  std::string url;
  gfx::Size viewport{1280, 800};
  bool view_attached = false;
  bool view_mounted = false;
  uint64_t mount_count = 0;
  bool has_open_dialog = false;
  std::string assigned_agent_id;
  std::string assigned_agent_name;
  bool persistent_open = false;
  bool auto_claim = true;
  std::string locked_domain;
  std::vector<std::string> allowed_domains;
};

struct KernelOpResult {
  bool ok = true;
  std::string error_code;
  std::string message;

  static KernelOpResult Ok() { return {}; }
  static KernelOpResult Error(std::string code, std::string msg) {
    return {false, std::move(code), std::move(msg)};
  }
};

// Owns all AgentSpaces and detached Agent WebContents for a regular Profile.
// Agent WebContents are NEVER added to any personal Browser TabStripModel.
class AgentSpaceManager : public KeyedService {
 public:
  using EventCallback = std::function<void(const std::string& event_name,
                                           const std::string& params_json,
                                           std::optional<uint64_t> recipient)>;
  using PageDetachHook = std::function<void(const std::string& page_id)>;
  // Returns true while |page_id| still has in-flight work that must not be
  // interrupted (e.g. an unfinished CDP call); such a page is never discarded.
  using PageBusyQueryHook = std::function<bool(const std::string& page_id)>;

  explicit AgentSpaceManager(Profile* owner_profile);
  AgentSpaceManager(const AgentSpaceManager&) = delete;
  AgentSpaceManager& operator=(const AgentSpaceManager&) = delete;
  ~AgentSpaceManager() override;

  // KeyedService:
  void Shutdown() override;
  bool is_terminating() const { return terminating_; }

  void SetEventCallback(EventCallback callback);
  // nullopt drops stale events. 0 is only for never-leased legacy pages.
  std::optional<uint64_t> PageRecipient(const std::string& page_id) const;
  void NotifyPageChange(const std::string& page_id, const char* kind);
  void SetPageDetachHook(PageDetachHook hook);
  void SetPageBusyQueryHook(PageBusyQueryHook hook);

  // Idle page discard + periodic memory pressure (pure policy lives in
  // core/page_lifecycle_policy.h). Both are driven by internal timers and
  // never add, remove or change any RPC, event, lease or error code.
  void SetPageLifecycleConfig(const core::PageLifecycleConfig& config);
  void SetMemoryBudgetLimits(int64_t soft_limit_bytes,
                             int64_t hard_limit_bytes);
  // Rebuilds the WebContents + offscreen host of a discarded page under the
  // same pageId (same space, assignment, viewport and domain lock) and
  // reloads its saved URL. Returns true when the page is awake afterwards.
  bool EnsurePageAwake(const std::string& page_id);
  // Refreshes the page's idle clock (called on every pageId-scoped request
  // and whenever a CDP call returns).
  void NotePageActivity(const std::string& page_id);

  using CreateSpaceCallback =
      base::OnceCallback<void(KernelOpResult, std::optional<SpaceSnapshot>)>;
  using AuthStatusCallback =
      base::OnceCallback<void(KernelOpResult,
                              std::vector<core::DomainAuthStatus>)>;
  using ListSpacesWithAuthCallback =
      base::OnceCallback<void(std::vector<SpaceWithAuthSummary>)>;

  SpaceSnapshot CreateSpace(const std::string& name,
                            AuthMode auth_mode,
                            const gfx::Size& default_viewport = {1280, 800});
  void CreateSpaceWithOptions(const CreateSpaceOptions& options,
                              CreateSpaceCallback callback);
  KernelOpResult CloseSpace(const std::string& space_id);
  std::optional<SpaceSnapshot> GetSpace(const std::string& space_id) const;
  std::vector<SpaceSnapshot> ListSpaces() const;

  // Cookie-metadata-only auth status inspection (zero cookie plaintext).
  void EvaluateSpaceAuthStatusAsync(
      const std::string& space_id,
      const std::vector<std::string>& domains,
      const std::vector<core::AuthHintRule>& auth_hints,
      AuthStatusCallback callback);
  void ListSpacesWithAuthAsync(
      const std::vector<std::string>& domains,
      const std::vector<core::AuthHintRule>& auth_hints,
      ListSpacesWithAuthCallback callback);

  // Interactive human login handoff with dual-safety return (CookieChange +
  // navigation stability debounce AND top-bar manual button fallback).
  KernelOpResult RequestLogin(const std::string& space_id,
                              const std::string& domain,
                              const std::string& login_url,
                              const std::vector<core::AuthHintRule>& auth_hints,
                              int64_t stable_ms,
                              PageSnapshot* out_page,
                              std::string* out_effective_url = nullptr);
  KernelOpResult CompleteLogin(const std::string& space_id,
                               const std::string& trigger,
                               bool defer_view_destroy = false);
  void SweepIdleIdentities();

  // Creates a detached WebContents (initially_hidden=true, foreground scheduler
  // boost enabled via OnBoostForBackgroundExecutionAdded, non-zero viewport).
  KernelOpResult OpenPage(const std::string& space_id,
                          const std::string& url,
                          std::optional<gfx::Size> viewport,
                          PageSnapshot* out_page,
                          const std::string& owner_agent_id = "");
  KernelOpResult ClosePage(const std::string& page_id,
                           const std::string& caller_agent_id = "",
                           bool is_host = true);
  std::optional<PageSnapshot> GetPage(const std::string& page_id) const;
  std::vector<PageSnapshot> ListPages(
      const std::optional<std::string>& space_id = std::nullopt) const;
  std::vector<PageSnapshot> ListPagesForCaller(
      const std::optional<std::string>& space_id,
      const std::string& caller_agent_id,
      bool is_host) const;

  // Called by AgentWebContentsDelegate when a page triggers window.open/_blank
  // or window.close(). Keeps popups 100% captured inside the owning AgentSpace.
  content::WebContents* CapturePopupWebContents(
      content::WebContents* source,
      std::unique_ptr<content::WebContents> new_contents,
      const std::string& target_url);
  void CloseWebContents(content::WebContents* web_contents);

  // Hot-mount / unmount into the expandable AgentSpaceWindow WebView.
  KernelOpResult AttachView(const std::string& page_id,
                            bool interactive,
                            PageSnapshot* out_page,
                            ControlState* out_state);
  KernelOpResult DetachView(const std::string& page_id,
                            PageSnapshot* out_page,
                            ControlState* out_state);

  // Explicit control handoff (also triggered automatically on direct user input).
  KernelOpResult RequestTakeover(const std::string& space_id,
                                 const std::optional<std::string>& page_id,
                                 const std::string& reason);
  // 安全围栏自动接管：支持挂载视图时直接弹窗并切 USER_ACTIVE；无头模式下
  // ERR_VIEW_MOUNT_UNAVAILABLE 时回退为空间级 USER_ACTIVE 锁，确保阻断生效。
  KernelOpResult EnforceSecurityTakeover(const std::string& space_id,
                                         const std::string& page_id,
                                         const std::string& reason);
  KernelOpResult ReleaseTakeover(const std::string& space_id);

  // 人类主动关闭 AgentViewWindow 顶层窗口时的 UI 线程回调。
  void OnViewWindowClosed(const std::string& page_id);
  // 当前 Ozone 平台是否支持真实顶层视图挂载（headless 下返回 false）。
  bool IsViewMountAvailable() const;

  // Non-blocking JS dialog governance (survives client disconnects/reconnects).
  void NotifyDialogOpened(content::WebContents* web_contents,
                          const PendingDialogInfo& info);
  KernelOpResult HandleDialog(const std::string& page_id,
                              bool accept,
                              const std::optional<std::string>& prompt_text,
                              std::string* out_dialog_type);
  std::vector<std::pair<std::string, PendingDialogInfo>> ListOpenDialogs()
      const;

  // Native desktop tab bridge (lets AI pages run directly as native browser
  // tabs with tab-level optical glow, and lets users hand existing tabs to AI).
  static void SetNativeTabHostHooks(NativeTabHostHooks hooks);
  static TabAiState GetWebContentsAiState(
      const content::WebContents* web_contents);
  static TabAiBadge GetWebContentsAiBadge(
      const content::WebContents* web_contents);
  static uint64_t GetAiTabStateGeneration();

  KernelOpResult AttachNativeTab(const std::string& space_id,
                                 content::WebContents* web_contents,
                                 PageSnapshot* out_page,
                                 bool from_host = true);
  KernelOpResult DetachNativeTab(content::WebContents* web_contents);
  KernelOpResult DetachNativeTabByPageId(const std::string& page_id,
                                         const std::string& caller_agent_id = "",
                                         bool is_host = true);
  void OnNativeTabDestroyed(const std::string& page_id);
  std::vector<NativeTabInfo> ListNativeTabs() const;
  std::vector<NativeTabInfo> ListNativeTabsForCaller(
      const std::string& caller_agent_id,
      bool is_host) const;
  content::WebContents* GetActiveNativeTab() const;
  bool FocusNativeTabByIndex(int tab_index);
  bool FocusNativeTabByPageId(const std::string& page_id);
  bool FocusNextAiNativeTab();

  // Multi-agent Waiting Room, exclusive leases, persistent-open pool, and
  // crash-safe automatic lease recovery.
  AgentSessionInfo RegisterAgent(const std::string& agent_name,
                                 const std::string& client_type,
                                 uint64_t connection_id,
                                 int32_t peer_pid,
                                 int64_t lease_ttl_ms = 30000,
                                 const std::string& preferred_agent_id = "");
  KernelOpResult HeartbeatAgent(const std::string& agent_id,
                                AgentSessionInfo* out_session = nullptr);
  KernelOpResult UnregisterAgent(const std::string& agent_id,
                                 std::vector<std::string>* released_pages = nullptr);
  void OnConnectionDisconnected(uint64_t connection_id);
  void SweepExpiredAgents();
  std::optional<AgentSessionInfo> FindAgentByConnection(uint64_t connection_id) const;
  std::vector<AgentSessionInfo> ListAgents() const;

  KernelOpResult AssignPage(const std::string& page_id,
                            const std::string& agent_id,
                            std::optional<bool> persistent_open,
                            std::optional<bool> auto_claim,
                            const std::vector<std::string>& extra_allowed_domains,
                            PageSnapshot* out_page = nullptr);
  KernelOpResult AssignNativeTab(content::WebContents* web_contents,
                                 const std::string& agent_id,
                                 std::optional<bool> persistent_open,
                                 std::optional<bool> auto_claim,
                                 const std::vector<std::string>& extra_allowed_domains,
                                 PageSnapshot* out_page = nullptr);
  KernelOpResult ReleasePage(const std::string& page_id,
                             const std::string& caller_agent_id,
                             bool is_host,
                             std::optional<bool> keep_persistent = std::nullopt,
                             PageSnapshot* out_page = nullptr);
  KernelOpResult SetPagePersistent(const std::string& page_id,
                                   bool persistent_open,
                                   bool auto_claim,
                                   const std::vector<std::string>& extra_allowed_domains,
                                   PageSnapshot* out_page = nullptr);
  KernelOpResult SetNativeTabPersistent(content::WebContents* web_contents,
                                        bool persistent_open,
                                        bool auto_claim,
                                        const std::vector<std::string>& extra_allowed_domains,
                                        PageSnapshot* out_page = nullptr);
  KernelOpResult ClaimPage(const std::string& agent_id,
                           const std::optional<std::string>& preferred_page_id,
                           PageSnapshot* out_page,
                           bool* out_assigned);

  // Cross-domain navigation guard: same domain + subdomain allowed, cross-domain
  // requires explicit host approval.
  KernelOpResult CheckCrossDomainNavigation(
      const std::string& page_id,
      const std::string& caller_agent_id,
      bool is_host,
      const std::string& target_url,
      PendingNavApprovalInfo* out_pending = nullptr);
  std::vector<PendingNavApprovalInfo> ListPendingNavigations(
      const std::optional<std::string>& page_id = std::nullopt) const;
  KernelOpResult ResolveNavigationApproval(
      const std::string& request_id,
      const std::string& decision,
      bool execute_now = true,
      PendingNavApprovalInfo* out_resolved = nullptr,
      bool persist_global = false);

  // Profile-wide cross-domain allowlist shared by every Agent page (persisted
  // in ai-page-grants.json next to the persistent-open domains). Entries are
  // normalized to their registrable domain (eTLD+1) and de-duplicated.
  std::vector<std::string> GetGlobalAllowedDomains() const;
  KernelOpResult AddGlobalAllowedDomain(const std::string& domain,
                                        std::string* out_normalized = nullptr,
                                        bool* out_was_added = nullptr);
  KernelOpResult RemoveGlobalAllowedDomain(const std::string& domain,
                                           bool* out_removed = nullptr);
  KernelOpResult SetGlobalAllowedDomains(
      const std::vector<std::string>& domains);

  // USER_ACTIVE helpers used by NativeTabLifecycleObserver: while the human
  // owns the space, natural navigation (including SSO redirects without a user
  // gesture) must never be intercepted, and the page's URL/domain lock must
  // follow the human's final committed page.
  bool IsPageInUserActiveSpace(const std::string& page_id) const;
  void SyncPageDomainFromCommit(const std::string& page_id,
                                const std::string& committed_url);

  // Enforces ERR_TARGET_OUT_OF_SCOPE, ERR_PAGE_LOCKED_BY_OTHER_AGENT,
  // ERR_HUMAN_IN_CONTROL, and ERR_TUNNEL_DISCONNECTED_FAIL_CLOSED.
  KernelOpResult AuthorizeAgentMutation(const std::string& page_id) const;
  KernelOpResult AuthorizeAgentPageAccess(const std::string& page_id,
                                          const std::string& caller_agent_id,
                                          bool is_host) const;

  // Strict scope check used by AgentCdpBridge to block personal tab inspection.
  bool IsAgentOwnedWebContents(const content::WebContents* web_contents) const;
  content::WebContents* GetWebContentsByPageId(
      const std::string& page_id) const;
  std::optional<std::string> FindPageIdByWebContents(
      const content::WebContents* web_contents) const;
  std::optional<std::string> GetSpaceIdForPage(
      const std::string& page_id) const;
  Profile* GetProfileForSpace(const std::string& space_id) const;
  std::string GetPageUrl(const std::string& page_id) const;
  bool IsPasswordInputFocused(const std::string& page_id) const;

  // 网络层零开销查询入口：穿透 private OTR Profile 找到主 Profile 的
  // AgentSpaceManager；create=false 保证网络热路径不产生副作用。
  static AgentSpaceManager* GetForBrowserContext(
      content::BrowserContext* context,
      bool create = false);

  bool HasAnyAgentPages() const { return !pages_.empty(); }
  // 当 Worker / ServiceWorker / WebTransport 无绑定 RenderFrameHost 时，按 origin
  // 与 BrowserContext 反查策略最严格的活跃 Agent WebContents（隔离不同 OTR private 空间）。
  content::WebContents* FindAgentWebContentsForOrigin(
      const url::Origin& origin,
      content::BrowserContext* browser_context = nullptr) const;

  // 出站策略、写策略与审计查询（设置接口仅允许宿主机本地调用）。
  KernelOpResult SetSpaceEgressPolicy(const std::string& space_id,
                                      core::EgressPolicy policy);
  KernelOpResult SetPageEgressPolicy(
      const std::string& page_id,
      std::optional<core::EgressPolicy> policy_override);
  KernelOpResult SetSpaceWritePolicy(const std::string& space_id,
                                     core::WritePolicy policy);
  KernelOpResult SetSpaceEgressAllowedDomains(
      const std::string& space_id,
      const std::vector<std::string>& domains);
  KernelOpResult AddSpaceEgressAllowedDomain(const std::string& space_id,
                                             const std::string& domain);
  KernelOpResult RemoveSpaceEgressAllowedDomain(const std::string& space_id,
                                                const std::string& domain);
  KernelOpResult GetEffectiveEgressPolicy(
      const std::optional<std::string>& space_id,
      const std::optional<std::string>& page_id,
      EffectiveEgressPolicyInfo* out_policy) const;
  core::WritePolicy GetWritePolicyForPage(const std::string& page_id) const;

  // Chromium 网络层钩子专用评估入口（仅对 Agent 管理的 WebContents 生效）。
  core::EgressDecision EvaluateAndRecordEgress(
      const content::WebContents* web_contents,
      const std::string& target_url,
      const std::string& method,
      core::EgressRequestKind kind,
      bool is_keepalive,
      const std::vector<core::EgressHeader>& headers,
      bool original_method_is_write = false,
      bool original_is_keepalive = false,
      bool original_had_sensitive_header = false);
  bool ShouldBlockServiceWorkerForOrigin(
      content::BrowserContext* browser_context,
      const GURL& scope,
      const std::optional<url::Origin>& top_frame_origin);

  std::vector<core::EgressPageSummary> GetEgressSummaries(
      const std::optional<std::string>& space_id = std::nullopt,
      const std::optional<std::string>& page_id = std::nullopt) const;
  std::vector<core::EgressEventRecord> GetEgressEvents(
      const std::optional<std::string>& space_id = std::nullopt,
      const std::optional<std::string>& page_id = std::nullopt,
      size_t limit = 100) const;

 private:
  bool HasPersonalTabForOrigin(const url::Origin& origin) const;
  void UpdateKeepAlives();
  void SyncGlobalAiTabStates();
  void RefreshAgentStates();
  void EnsurePrivacyShieldIncognitoEnabled();
  void LoadPersistentGrants();
  struct PersistentGrantsData {
    std::vector<std::string> persistent_domains;
    std::vector<std::string> global_allowed_domains;
  };
  void OnPersistentGrantsLoaded(PersistentGrantsData data);
  void SavePersistentGrants() const;
  static std::string NormalizeAllowedDomain(const std::string& input);
  bool IsUrlPersistentlyGranted(const std::string& url) const;
  PageSnapshot BuildPageSnapshot(const AgentPageRecord& page) const;
  void EmitEvent(const std::string& event_name,
                 const std::string& params_json,
                 std::optional<uint64_t> recipient = std::nullopt) const;

  // 统一视图挂载/卸载收口：所有卸载路径均经由 UnmountPageView。
  bool MountPageView(AgentPageRecord* page);
  void UnmountPageView(AgentPageRecord* page,
                       bool readopt,
                       bool defer_destroy);
  static bool PlatformSupportsViewMount();

  // Creates (or recreates after a discard) the owned detached WebContents and
  // its offscreen host for |page|, loads |url| and restores the delegate and
  // the minimal Agent tab helpers. Returns false when the owning space or its
  // profile is gone, leaving the record untouched.
  bool BuildOffscreenWebContents(AgentPageRecord* page, const GURL& url);
  class IdentityProfileDelegate;
  class LoginHandoffWatcher;
  struct LoadedIdentityEntry;

  KernelOpResult OpenPageInternal(const std::string& space_id,
                                  const std::string& url,
                                  std::optional<gfx::Size> viewport,
                                  PageSnapshot* out_page,
                                  const std::string& owner_agent_id,
                                  bool allow_user_active);
  KernelOpResult ClosePageInternal(const std::string& page_id,
                                   const std::string& caller_agent_id,
                                   bool is_host,
                                   bool allow_user_active);
  KernelOpResult AttachViewInternal(const std::string& page_id,
                                    bool interactive,
                                    PageSnapshot* out_page,
                                    ControlState* out_state,
                                    bool emit_event,
                                    const std::string& reason);
  // Drops an active login session for |space_id| AND cleanly unmounts its
  // view. A no-op when no login session exists, so a non-login human takeover
  // is never released by a re-entrant requestLogin.
  void ResetLoginSessionForSpace(const std::string& space_id);
  SpaceSnapshot BuildSpaceSnapshot(const AgentSpaceRecord& space) const;
  void OnIdentityProfileReady(const std::string& identity,
                              Profile* profile,
                              bool success);
  void OnIdentityProfileDestroyed(const std::string& identity);
  void StartIdentityProfileLoad(LoadedIdentityEntry* entry);
  void ConfigureRestrictedIdentityPrefs(Profile* profile);
  void CompleteIdentitySpaceCreation(const std::string& identity,
                                     const CreateSpaceOptions& options,
                                     CreateSpaceCallback callback);
  void OnManualLoginCompleteClicked(const std::string& space_id);
  void CancelLoginWatcher(const std::string& space_id);

  // Timer callbacks (UI thread).
  void SweepIdlePages();
  void DiscardPage(AgentPageRecord* page);
  void EvaluateMemoryPressure();
  void OnProcessTreePssMeasured(int64_t total_pss_bytes);

  raw_ptr<Profile> owner_profile_;
  std::unique_ptr<AgentWebContentsDelegate> web_contents_delegate_;
  std::unique_ptr<IdentityProfileDelegate> identity_profile_delegate_;
  std::map<std::string, std::unique_ptr<LoadedIdentityEntry>> loaded_identities_;
  std::map<std::string, std::unique_ptr<LoginHandoffWatcher>> active_logins_;
  std::map<std::string, std::unique_ptr<AgentSpaceRecord>> spaces_;
  std::map<std::string, std::unique_ptr<AgentPageRecord>> pages_;
  std::map<std::string, AgentSessionInfo> agents_;
  std::map<std::string, PendingNavApprovalInfo> pending_navigations_;
  std::vector<std::string> persistent_granted_domains_;
  std::vector<std::string> global_allowed_domains_;
  bool global_allowed_domains_dirty_ = false;
  scoped_refptr<base::SequencedTaskRunner> grants_io_task_runner_;
  base::RepeatingTimer lease_sweep_timer_;
  base::RepeatingTimer idle_discard_timer_;
  base::RepeatingTimer memory_pressure_timer_;
  base::RepeatingTimer identity_unload_timer_;
  int64_t identity_idle_timeout_ms_ = 5 * 60 * 1000;
  // Both stay inert (no discard, no pressure) until the control plane pushes
  // a configuration through SetPageLifecycleConfig / SetMemoryBudgetLimits.
  core::PageLifecycleConfig lifecycle_config_;
  int64_t mem_soft_limit_bytes_ = 0;
  int64_t mem_hard_limit_bytes_ = 0;
  int64_t last_memory_notify_ms_ = 0;
  bool memory_pressure_active_ = false;
  PageBusyQueryHook page_busy_query_hook_;
  uint64_t next_agent_seq_ = 1;
  uint64_t next_nav_req_seq_ = 1;
  bool terminating_ = false;
  base::CallbackListSubscription terminating_subscription_;
  std::unique_ptr<ScopedKeepAlive> keep_alive_;
  std::unique_ptr<ScopedProfileKeepAlive> profile_keep_alive_;
  EventCallback event_callback_;
  PageDetachHook page_detach_hook_;
  uint64_t next_space_seq_ = 1;
  uint64_t next_page_seq_ = 1;
  size_t next_focus_ai_cursor_ = 0;
  core::AgentEgressGuard egress_guard_;
  base::WeakPtrFactory<AgentSpaceManager> weak_factory_{this};
};

class AgentSpaceManagerFactory : public ProfileKeyedServiceFactory {
 public:
  static AgentSpaceManager* GetForProfile(Profile* profile);
  static AgentSpaceManager* GetForProfileIfExists(Profile* profile);
  static AgentSpaceManagerFactory* GetInstance();

 private:
  friend base::NoDestructor<AgentSpaceManagerFactory>;
  AgentSpaceManagerFactory();
  ~AgentSpaceManagerFactory() override;

  std::unique_ptr<KeyedService> BuildServiceInstanceForBrowserContext(
      content::BrowserContext* context) const override;
};

const char* AuthModeToString(AuthMode mode);
const char* ControlStateToString(ControlState state);

}  // namespace agent_kernel

#endif  // CHROME_BROWSER_AGENT_KERNEL_AGENT_SPACE_MANAGER_H_
