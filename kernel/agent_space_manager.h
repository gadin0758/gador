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

#include "base/functional/callback.h"
#include "base/memory/raw_ptr.h"
#include "base/memory/scoped_refptr.h"
#include "base/memory/weak_ptr.h"
#include "base/no_destructor.h"
#include "base/task/sequenced_task_runner.h"
#include "base/timer/timer.h"
#include "chrome/browser/agent_kernel/agent_web_contents_delegate.h"
#include "chrome/browser/agent_kernel/core/page_lifecycle_policy.h"
#include "chrome/browser/profiles/profile_keyed_service_factory.h"
#include "components/keep_alive_registry/scoped_keep_alive.h"
#include "components/keyed_service/core/keyed_service.h"
#include "ui/gfx/geometry/size.h"
#include "url/gurl.h"

class Profile;
class ScopedProfileKeepAlive;

namespace content {
class WebContents;
}  // namespace content

namespace agent_kernel {

class AgentOffscreenHost;
class AgentViewWindow;
class NativeTabLifecycleObserver;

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

  // Multi-agent exclusive lease, persistent always-open pool & domain lock.
  std::string assigned_agent_id;
  std::string assigned_agent_name;
  bool persistent_open = false;
  bool auto_claim = true;
  std::string locked_domain;
  std::vector<std::string> allowed_domains;

  content::WebContents* effective_web_contents() const {
    return native_tab_wc ? native_tab_wc.get() : web_contents.get();
  }
  bool is_native_tab() const { return native_tab_wc != nullptr; }
};

struct AgentSpaceRecord {
  std::string space_id;
  std::string name;
  AuthMode auth_mode = AuthMode::kShared;
  ControlState control_state = ControlState::kAgentRunning;
  gfx::Size default_viewport{1280, 800};
  // Original persistent Profile* for kShared, or unique OTR Profile* for kPrivate.
  raw_ptr<Profile> effective_profile = nullptr;
};

struct SpaceSnapshot {
  std::string space_id;
  std::string name;
  AuthMode auth_mode = AuthMode::kShared;
  ControlState control_state = ControlState::kAgentRunning;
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
                                           const std::string& params_json)>;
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

  void SetEventCallback(EventCallback callback);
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

  SpaceSnapshot CreateSpace(const std::string& name,
                            AuthMode auth_mode,
                            const gfx::Size& default_viewport = {1280, 800});
  KernelOpResult CloseSpace(const std::string& space_id);
  std::optional<SpaceSnapshot> GetSpace(const std::string& space_id) const;
  std::vector<SpaceSnapshot> ListSpaces() const;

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
      PendingNavApprovalInfo* out_resolved = nullptr);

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

 private:
  void UpdateKeepAlives();
  void SyncGlobalAiTabStates();
  void RefreshAgentStates();
  void EnsurePrivacyShieldIncognitoEnabled();
  void LoadPersistentGrants();
  void OnPersistentGrantsLoaded(std::vector<std::string> domains);
  void SavePersistentGrants() const;
  bool IsUrlPersistentlyGranted(const std::string& url) const;
  PageSnapshot BuildPageSnapshot(const AgentPageRecord& page) const;
  void EmitEvent(const std::string& event_name,
                 const std::string& params_json) const;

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
  // Timer callbacks (UI thread).
  void SweepIdlePages();
  void DiscardPage(AgentPageRecord* page);
  void EvaluateMemoryPressure();
  void OnProcessTreePssMeasured(int64_t total_pss_bytes);

  raw_ptr<Profile> owner_profile_;
  std::unique_ptr<AgentWebContentsDelegate> web_contents_delegate_;
  std::map<std::string, std::unique_ptr<AgentSpaceRecord>> spaces_;
  std::map<std::string, std::unique_ptr<AgentPageRecord>> pages_;
  std::map<std::string, AgentSessionInfo> agents_;
  std::map<std::string, PendingNavApprovalInfo> pending_navigations_;
  std::vector<std::string> persistent_granted_domains_;
  scoped_refptr<base::SequencedTaskRunner> grants_io_task_runner_;
  base::RepeatingTimer lease_sweep_timer_;
  base::RepeatingTimer idle_discard_timer_;
  base::RepeatingTimer memory_pressure_timer_;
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
  std::unique_ptr<ScopedKeepAlive> keep_alive_;
  std::unique_ptr<ScopedProfileKeepAlive> profile_keep_alive_;
  EventCallback event_callback_;
  PageDetachHook page_detach_hook_;
  uint64_t next_space_seq_ = 1;
  uint64_t next_page_seq_ = 1;
  size_t next_focus_ai_cursor_ = 0;
  base::WeakPtrFactory<AgentSpaceManager> weak_factory_{this};
};

class AgentSpaceManagerFactory : public ProfileKeyedServiceFactory {
 public:
  static AgentSpaceManager* GetForProfile(Profile* profile);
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
