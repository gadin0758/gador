#include "chrome/browser/agent_kernel/agent_space_manager.h"

#include <algorithm>
#include <atomic>
#include <cerrno>
#include <csignal>
#include <cstdlib>
#include <filesystem>
#include <unordered_map>
#include <unordered_set>
#include <utility>

#include "base/barrier_closure.h"
#include "base/command_line.h"
#include "base/files/file_path.h"
#include "base/files/file_util.h"
#include "base/functional/bind.h"
#include "base/functional/callback_helpers.h"
#include "base/json/json_reader.h"
#include "base/json/json_writer.h"
#include "base/logging.h"
#include "base/memory/memory_pressure_listener.h"
#include "base/no_destructor.h"
#include "base/one_shot_event.h"
#include "base/process/process.h"
#include "base/task/sequenced_task_runner.h"
#include "base/task/task_traits.h"
#include "base/task/thread_pool.h"
#include "base/time/time.h"
#include "base/values.h"
#include "build/build_config.h"
#include "chrome/browser/agent_kernel/agent_offscreen_host.h"
#include "chrome/browser/agent_kernel/core/auth_status.h"
#include "chrome/browser/agent_kernel/core/kernel_state.h"
#include "chrome/browser/agent_kernel/core/page_lifecycle_policy.h"
#include "chrome/browser/agent_kernel/core/process_tree_memory.h"
#include "chrome/browser/agent_kernel/core/security_guard.h"
#include "chrome/browser/agent_kernel/network_tunnel_provider.h"
#include "chrome/browser/agent_kernel/ui/agent_view_window.h"
#include "chrome/browser/lifetime/termination_notification.h"
#include "chrome/browser/profiles/keep_alive/profile_keep_alive_types.h"
#include "chrome/browser/profiles/keep_alive/scoped_profile_keep_alive.h"
#include "chrome/browser/profiles/profile.h"
#include "chrome/browser/profiles/profile_destroyer.h"
#include "chrome/browser/profiles/profile_selections.h"
#include "chrome/common/pref_names.h"
#include "components/history/core/common/pref_names.h"
#include "components/keep_alive_registry/keep_alive_types.h"
#include "components/prefs/pref_service.h"
#include "components/sync/base/pref_names.h"
#include "content/browser/renderer_host/render_process_host_impl.h"
#include "content/browser/renderer_host/text_input_manager.h"
#include "content/browser/web_contents/web_contents_impl.h"
#include "content/public/browser/navigation_controller.h"
#include "content/public/browser/navigation_handle.h"
#include "content/public/browser/render_frame_host.h"
#include "content/public/browser/render_process_host.h"
#include "content/public/browser/storage_partition.h"
#include "content/public/browser/web_contents.h"
#include "content/public/browser/web_contents_observer.h"
#include "content/public/browser/web_contents_user_data.h"
#include "content/public/common/child_process_id.h"
#include "extensions/browser/disable_reason.h"
#include "extensions/browser/extension_prefs.h"
#include "extensions/browser/extension_registrar.h"
#include "extensions/browser/extension_registry.h"
#include "extensions/browser/extension_system.h"
#include "extensions/browser/pref_names.h"
#include "extensions/common/extension.h"
#include "extensions/common/mojom/manifest.mojom-shared.h"
#include "mojo/public/cpp/bindings/callback_helpers.h"
#include "mojo/public/cpp/bindings/receiver.h"
#include "net/cookies/canonical_cookie.h"
#include "net/cookies/cookie_access_result.h"
#include "net/cookies/cookie_change_dispatcher.h"
#include "net/cookies/cookie_options.h"
#include "net/cookies/cookie_util.h"
#include "services/network/public/mojom/cookie_manager.mojom.h"
#include "ui/base/ime/mojom/text_input_state.mojom.h"
#include "ui/base/ime/text_input_type.h"
#include "ui/gfx/geometry/rect.h"
#if BUILDFLAG(IS_OZONE)
#include "ui/ozone/platform_selection.h"
#endif
#include "url/gurl.h"

namespace agent_kernel {

namespace {

constexpr int64_t kPrivateOtrDestroyTimeoutSeconds = 30;

// Idle page discard sweep period and memory budget sampling period.
constexpr base::TimeDelta kIdleDiscardSweepInterval = base::Seconds(30);
constexpr base::TimeDelta kMemoryPressureSampleInterval = base::Seconds(60);
// At most one pressure notification per minute.
constexpr int64_t kMemoryPressureMinIntervalMs = 60 * 1000;

core::ControlState ToCoreControlState(ControlState state) {
  switch (state) {
    case ControlState::kAgentRunning:
      return core::ControlState::kAgentRunning;
    case ControlState::kUserObserving:
      return core::ControlState::kUserObserving;
    case ControlState::kUserActive:
      return core::ControlState::kUserActive;
  }
  return core::ControlState::kAgentRunning;
}

ControlState FromCoreControlState(core::ControlState state) {
  switch (state) {
    case core::ControlState::kAgentRunning:
      return ControlState::kAgentRunning;
    case core::ControlState::kUserObserving:
      return ControlState::kUserObserving;
    case core::ControlState::kUserActive:
      return ControlState::kUserActive;
  }
  return ControlState::kAgentRunning;
}

// Ensures detached hidden Agent WebContents maintain foreground scheduling
// priority (kUserBlocking) across main-frame process swaps without forcing
// compositor rendering while collapsed.
class AgentBackgroundBoostObserver
    : public content::WebContentsObserver,
      public content::WebContentsUserData<AgentBackgroundBoostObserver> {
 public:
  ~AgentBackgroundBoostObserver() override { SetTrackedProcess(nullptr); }

  void RenderFrameHostChanged(content::RenderFrameHost* old_host,
                              content::RenderFrameHost* new_host) override {
    if (new_host && new_host->IsInPrimaryMainFrame()) {
      SetTrackedProcess(new_host->GetProcess());
    }
  }

  void DidStartNavigation(
      content::NavigationHandle* navigation_handle) override {
    if (!navigation_handle || !navigation_handle->IsInPrimaryMainFrame()) {
      return;
    }
    const std::string& spec = navigation_handle->GetURL().spec();
    if (!core::CheckAgentUrlPolicy(spec).Allowed()) {
      web_contents()->Stop();
      content::NavigationController::LoadURLParams blank(GURL("about:blank"));
      web_contents()->GetController().LoadURLWithParams(blank);
    }
  }

 private:
  friend class content::WebContentsUserData<AgentBackgroundBoostObserver>;

  explicit AgentBackgroundBoostObserver(content::WebContents* web_contents)
      : content::WebContentsObserver(web_contents),
        content::WebContentsUserData<AgentBackgroundBoostObserver>(
            *web_contents) {
    SetTrackedProcess(web_contents->GetPrimaryMainFrame()->GetProcess());
  }

  void SetTrackedProcess(content::RenderProcessHost* new_process) {
    content::ChildProcessId new_id =
        new_process ? new_process->GetID() : content::ChildProcessId();
    if (tracked_process_id_ == new_id) {
      return;
    }
    if (content::RenderProcessHost* old_process =
            content::RenderProcessHost::FromID(tracked_process_id_)) {
      static_cast<content::RenderProcessHostImpl*>(old_process)
          ->OnBoostForBackgroundExecutionRemoved();
    }
    tracked_process_id_ = new_id;
    if (new_process) {
      static_cast<content::RenderProcessHostImpl*>(new_process)
          ->OnBoostForBackgroundExecutionAdded();
    }
  }

  content::ChildProcessId tracked_process_id_;
  WEB_CONTENTS_USER_DATA_KEY_DECL();
};

WEB_CONTENTS_USER_DATA_KEY_IMPL(AgentBackgroundBoostObserver);

// Minimal Agent TabHelper attachment: intentionally omits HistoryTabHelper and
// SessionTabHelper so shared-login Agent browsing never pollutes personal
// browser history or session restore.
void AttachMinimalAgentTabHelpers(content::WebContents* web_contents,
                                  AuthMode /*auth_mode*/) {
  AgentBackgroundBoostObserver::CreateForWebContents(web_contents);
}

std::string DictToJson(const base::DictValue& dict) {
  return base::WriteJson(dict).value_or("{}");
}

NativeTabHostHooks& GlobalNativeTabHostHooks() {
  static base::NoDestructor<NativeTabHostHooks> hooks;
  return *hooks;
}

std::unordered_map<const content::WebContents*, TabAiBadge>&
GlobalAiTabBadgeRegistry() {
  static base::NoDestructor<
      std::unordered_map<const content::WebContents*, TabAiBadge>>
      registry;
  return *registry;
}

std::atomic<uint64_t>& GlobalAiTabGeneration() {
  static std::atomic<uint64_t> gen{1};
  return gen;
}

int64_t CurrentEpochMs() {
  return base::Time::Now().InMillisecondsSinceUnixEpoch();
}

int64_t MonotonicNowMs() {
  return base::TimeTicks::Now().since_origin().InMilliseconds();
}

base::FilePath ResolvePersistentGrantsPath() {
  if (const char* override_path = std::getenv("GADOR_AI_GRANTS_FILE");
      override_path && override_path[0] != '\0') {
    return base::FilePath(override_path);
  }
  if (const char* xdg = std::getenv("XDG_CONFIG_HOME");
      xdg && xdg[0] != '\0') {
    return base::FilePath(xdg)
        .AppendASCII("gador")
        .AppendASCII("ai-page-grants.json");
  }
  if (const char* home = std::getenv("HOME"); home && home[0] != '\0') {
    return base::FilePath(home)
        .AppendASCII(".config")
        .AppendASCII("gador")
        .AppendASCII("ai-page-grants.json");
  }
  return base::FilePath("/tmp/gador-ai-page-grants.json");
}

}  // namespace

// Observe both detached and native pages without enabling DevTools domains.
class PageFeedbackObserver final : public content::WebContentsObserver {
 public:
  PageFeedbackObserver(AgentSpaceManager* manager, const std::string& id,
                       content::WebContents* wc)
      : content::WebContentsObserver(wc), manager_(manager), id_(id) {}
  void DidFinishNavigation(content::NavigationHandle* handle) override {
    if (handle->IsInPrimaryMainFrame() && handle->HasCommitted())
      manager_->NotifyPageChange(id_, "navigation");
  }
  void DidStopLoading() override { manager_->NotifyPageChange(id_, "loaded"); }
  void TitleWasSet(content::NavigationEntry*) override {
    manager_->NotifyPageChange(id_, "title");
  }

 private:
  raw_ptr<AgentSpaceManager> manager_;
  const std::string id_;
};

class NativeTabLifecycleObserver : public content::WebContentsObserver {
 public:
  NativeTabLifecycleObserver(AgentSpaceManager* manager,
                             std::string page_id,
                             content::WebContents* wc)
      : content::WebContentsObserver(wc),
        manager_(manager),
        page_id_(std::move(page_id)) {}
  ~NativeTabLifecycleObserver() override = default;

  void DidStartNavigation(
      content::NavigationHandle* navigation_handle) override {
    if (!navigation_handle || !navigation_handle->IsInPrimaryMainFrame() ||
        !manager_) {
      return;
    }
    // While the human owns the space (USER_ACTIVE) every navigation is
    // natural: SSO/OAuth redirects, login form posts and meta-refresh chains
    // must never be intercepted or queued for host approval.
    if (manager_->IsPageInUserActiveSpace(page_id_)) {
      return;
    }
    const std::string spec = navigation_handle->GetURL().spec();
    // Only intercept renderer-initiated navigations (link clicks / JS redirects /
    // meta-refresh / form submits) without human user gesture when an AI agent
    // holds the page; human address-bar navigations remain unaffected.
    if (navigation_handle->IsRendererInitiated() &&
        !navigation_handle->HasUserGesture()) {
      auto nav_st = manager_->CheckCrossDomainNavigation(
          page_id_, "", /*is_host=*/false, spec, nullptr);
      if (!nav_st.ok) {
        web_contents()->Stop();
      }
    }
  }

  void DidFinishNavigation(
      content::NavigationHandle* navigation_handle) override {
    if (!navigation_handle || !manager_) {
      return;
    }
    if (!navigation_handle->IsInPrimaryMainFrame() ||
        !navigation_handle->HasCommitted() ||
        navigation_handle->IsErrorPage()) {
      return;
    }
    // Keep page->url / page->locked_domain aligned with where the human
    // actually landed while in control (e.g. the IdP page of an SSO flow).
    if (manager_->IsPageInUserActiveSpace(page_id_)) {
      manager_->SyncPageDomainFromCommit(page_id_,
                                         navigation_handle->GetURL().spec());
    }
  }

  void WebContentsDestroyed() override {
    if (manager_) {
      AgentSpaceManager* mgr = manager_.get();
      std::string id = page_id_;
      manager_ = nullptr;
      Observe(nullptr);
      mgr->OnNativeTabDestroyed(id);
    }
  }

 private:
  raw_ptr<AgentSpaceManager> manager_;
  std::string page_id_;
};

NativeTabHostHooks::NativeTabHostHooks() = default;
NativeTabHostHooks::NativeTabHostHooks(const NativeTabHostHooks&) = default;
NativeTabHostHooks& NativeTabHostHooks::operator=(const NativeTabHostHooks&) =
    default;
NativeTabHostHooks::NativeTabHostHooks(NativeTabHostHooks&&) = default;
NativeTabHostHooks& NativeTabHostHooks::operator=(NativeTabHostHooks&&) =
    default;
NativeTabHostHooks::~NativeTabHostHooks() = default;

// static
void AgentSpaceManager::SetNativeTabHostHooks(NativeTabHostHooks hooks) {
  GlobalNativeTabHostHooks() = std::move(hooks);
}

// static
TabAiState AgentSpaceManager::GetWebContentsAiState(
    const content::WebContents* web_contents) {
  return GetWebContentsAiBadge(web_contents).state;
}

// static
TabAiBadge AgentSpaceManager::GetWebContentsAiBadge(
    const content::WebContents* web_contents) {
  if (!web_contents) {
    return {};
  }
  const auto& reg = GlobalAiTabBadgeRegistry();
  auto it = reg.find(web_contents);
  return it != reg.end() ? it->second : TabAiBadge{};
}

// static
uint64_t AgentSpaceManager::GetAiTabStateGeneration() {
  return GlobalAiTabGeneration().load(std::memory_order_relaxed);
}

AgentPageRecord::AgentPageRecord() = default;

AgentPageRecord::~AgentPageRecord() {
  // 必须最先释放顶层视图窗口，确保 WebContents 原生视图在自身析构前脱离 Widget。
  view_window.reset();
  native_tab_observer.reset();
  native_tab_wc = nullptr;
  // Destroy WebContents before tearing down the offscreen WindowTreeHost so
  // its native aura::Window detaches cleanly before compositor teardown.
  web_contents.reset();
  if (offscreen_host) {
    if (base::SequencedTaskRunner::HasCurrentDefault()) {
      base::SequencedTaskRunner::GetCurrentDefault()->DeleteSoon(
          FROM_HERE, std::move(offscreen_host));
    } else {
      offscreen_host.reset();
    }
  }
}

// 将 CanonicalCookie 列表转换为纯元数据（绝不读取或传播 cookie.Value()）。
std::vector<core::CookieMeta> CanonicalCookiesToMeta(
    const net::CookieList& cookies) {
  const base::Time now = base::Time::Now();
  std::vector<core::CookieMeta> out;
  out.reserve(cookies.size());
  for (const auto& c : cookies) {
    core::CookieMeta meta;
    meta.name = c.Name();
    meta.domain = c.Domain();
    meta.http_only = c.IsHttpOnly();
    meta.secure = c.SecureAttribute();
    meta.is_persistent = c.IsPersistent();
    // Host-only cookies (no Domain attribute) must NEVER be inherited by or
    // projected to a subdomain.
    meta.is_host_only = !c.IsDomainCookie();
    if (c.IsPersistent()) {
      meta.expires_at_ms = c.ExpiryDate().InMillisecondsSinceUnixEpoch();
    }
    meta.is_expired = c.IsExpired(now);
    out.push_back(std::move(meta));
  }
  return out;
}

int64_t ResolveIdentityIdleTimeoutMs() {
  constexpr int64_t kDefaultSec = 300;
  std::string raw;
  if (const auto* cmd = base::CommandLine::ForCurrentProcess();
      cmd && cmd->HasSwitch("agent-identity-idle-sec")) {
    raw = cmd->GetSwitchValueASCII("agent-identity-idle-sec");
  } else if (const char* env = std::getenv("AGENT_IDENTITY_IDLE_SEC");
             env && env[0] != '\0') {
    raw = env;
  }
  int64_t sec = 0;
  if (!raw.empty() && core::ParseIdleThresholdSeconds(raw, &sec) && sec > 0) {
    return sec * 1000;
  }
  return kDefaultSec * 1000;
}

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

struct AgentSpaceManager::LoadedIdentityEntry {
  struct PendingRequest {
    CreateSpaceOptions options;
    CreateSpaceCallback callback;
  };

  std::string name;
  base::FilePath profile_path;
  std::unique_ptr<Profile> profile;
  bool initialized = false;
  bool in_create_call = false;
  bool sync_ready_pending = false;
  bool sync_ready_success = false;
  bool unloading = false;
  int ref_count = 0;
  int64_t idle_since_ms = 0;
  std::vector<PendingRequest> pending_requests;
};

namespace {

constexpr char kIdentityUnloadSentinelKey[] =
    "gador_agent_identity_unload_sentinel";

// 挂载于待卸载 Profile 的 SupportsUserData；仅当 ~ProfileImpl -> ~BrowserContext
// 彻底释放全部 KeyedServices 与 Cookie SQLite 句柄后析构，并通过 PostTask 通知
// AgentSpaceManager，彻底杜绝销毁窗口内双 Profile 同时挂载同一目录。
class IdentityUnloadSentinel : public base::SupportsUserData::Data {
 public:
  IdentityUnloadSentinel(
      base::WeakPtr<AgentSpaceManager> manager,
      std::string identity,
      base::OnceCallback<void(const std::string&)> on_destroyed)
      : manager_(std::move(manager)),
        identity_(std::move(identity)),
        on_destroyed_(std::move(on_destroyed)) {}

  ~IdentityUnloadSentinel() override {
    if (!on_destroyed_ || !manager_) {
      return;
    }
    if (base::SequencedTaskRunner::HasCurrentDefault()) {
      base::SequencedTaskRunner::GetCurrentDefault()->PostTask(
          FROM_HERE, base::BindOnce(std::move(on_destroyed_), identity_));
    }
  }

 private:
  base::WeakPtr<AgentSpaceManager> manager_;
  std::string identity_;
  base::OnceCallback<void(const std::string&)> on_destroyed_;
};

}  // namespace

class AgentSpaceManager::IdentityProfileDelegate : public Profile::Delegate {
 public:
  explicit IdentityProfileDelegate(AgentSpaceManager* manager)
      : manager_(manager) {}
  ~IdentityProfileDelegate() override = default;

  void RegisterPath(const base::FilePath& path, const std::string& identity) {
    path_to_identity_[path] = identity;
  }

  void UnregisterPath(const base::FilePath& path) {
    path_to_identity_.erase(path);
  }

  void OnProfileCreationStarted(Profile* /*profile*/,
                                Profile::CreateMode /*create_mode*/) override {}

  void OnProfileCreationFinished(Profile* profile,
                                 Profile::CreateMode /*create_mode*/,
                                 bool success,
                                 bool /*is_new_profile*/) override {
    if (!manager_ || !profile) {
      return;
    }
    auto it = path_to_identity_.find(profile->GetPath());
    if (it == path_to_identity_.end()) {
      return;
    }
    const std::string identity = it->second;
    manager_->OnIdentityProfileReady(identity, profile, success);
  }

 private:
  raw_ptr<AgentSpaceManager> manager_;
  std::map<base::FilePath, std::string> path_to_identity_;
};

// 双保险人工登录交回监听器：
// 1. 监听目标空间 CookieManager 变更 + 主帧导航离开登录路径，
//    当 authStatus(domain) 变为 logged_in 且稳定 stable_ms 后自动交回 AI；
// 2. 顶栏「我已登录，交回 AI」手动按钮兜底调用 CompleteLogin。
class AgentSpaceManager::LoginHandoffWatcher
    : public content::WebContentsObserver,
      public network::mojom::CookieChangeListener {
 public:
  LoginHandoffWatcher(AgentSpaceManager* manager,
                      std::string space_id,
                      std::string page_id,
                      std::string domain,
                      std::string initial_login_url,
                      std::vector<core::AuthHintRule> auth_hints,
                      int64_t stable_ms,
                      content::WebContents* web_contents)
      : content::WebContentsObserver(web_contents),
        manager_(manager),
        space_id_(std::move(space_id)),
        page_id_(std::move(page_id)),
        domain_(std::move(domain)),
        initial_login_url_(std::move(initial_login_url)),
        auth_hints_(std::move(auth_hints)),
        stable_ms_(std::clamp<int64_t>(stable_ms, 500, 5000)) {
    if (auto* cm = ResolveCookieManager()) {
      cm->AddGlobalChangeListener(cookie_receiver_.BindNewPipeAndPassRemote());
    }
  }

  ~LoginHandoffWatcher() override {
    stable_timer_.Stop();
    cookie_receiver_.reset();
    Observe(nullptr);
  }

  const std::string& page_id() const { return page_id_; }
  const std::string& domain() const { return domain_; }

  // network::mojom::CookieChangeListener:
  void OnCookieChange(const net::CookieChangeInfo& change) override {
    // Host-only aware: a host-only cookie change on a subdomain must never
    // wake up this domain's login watcher.
    core::CookieMeta meta;
    meta.domain = change.cookie.Domain();
    meta.is_host_only = !change.cookie.IsDomainCookie();
    if (!core::CookieAppliesToDomain(domain_, meta)) {
      return;
    }
    EvaluateAuthNow(/*from_stability_timer=*/false);
  }

  // content::WebContentsObserver:
  void DidFinishNavigation(content::NavigationHandle* handle) override {
    if (!handle || !handle->IsInPrimaryMainFrame() || !handle->HasCommitted() ||
        handle->IsErrorPage()) {
      return;
    }
    EvaluateAuthNow(/*from_stability_timer=*/false);
  }

  void WebContentsDestroyed() override {
    stable_timer_.Stop();
    cookie_receiver_.reset();
    Observe(nullptr);
  }

 private:
  network::mojom::CookieManager* ResolveCookieManager() const {
    if (!manager_) {
      return nullptr;
    }
    Profile* profile = manager_->GetProfileForSpace(space_id_);
    if (!profile) {
      return nullptr;
    }
    auto* partition = profile->GetDefaultStoragePartition();
    return partition ? partition->GetCookieManagerForBrowserProcess() : nullptr;
  }

  void EvaluateAuthNow(bool from_stability_timer) {
    if (completing_) {
      return;
    }
    if (eval_in_flight_) {
      pending_reeval_ = true;
      pending_from_timer_ = pending_from_timer_ || from_stability_timer;
      return;
    }
    auto* cm = ResolveCookieManager();
    if (!cm) {
      return;
    }
    eval_in_flight_ = true;
    // A dropped Mojo callback (pipe disconnect / Profile teardown) must still
    // clear eval_in_flight_ instead of wedging the watcher forever.
    cm->GetAllCookies(mojo::WrapCallbackWithDefaultInvokeIfNotRun(
        base::BindOnce(&LoginHandoffWatcher::OnCookiesFetched,
                       weak_factory_.GetWeakPtr(), from_stability_timer),
        net::CookieList()));
  }

  // Mirrors KernelState::EvaluateLoginAutoComplete: while the human is still
  // on a login / 2FA / OAuth path the session must NEVER auto-complete.
  bool IsStillOnLoginPath() const {
    if (!core::IsLikelyLoginPath(initial_login_url_)) {
      return false;
    }
    const GURL current =
        web_contents() ? web_contents()->GetLastCommittedURL() : GURL();
    if (current.is_empty()) {
      // Nothing committed yet: still the initial login URL.
      return true;
    }
    return core::IsLikelyLoginPath(current.spec());
  }

  void OnCookiesFetched(bool from_stability_timer,
                        const net::CookieList& cookies) {
    eval_in_flight_ = false;
    if (completing_ || !manager_) {
      return;
    }
    const auto metas = CanonicalCookiesToMeta(cookies);
    const auto status =
        core::EvaluateDomainAuthStatus(domain_, metas, auth_hints_);
    const bool on_login_path = IsStillOnLoginPath();
    if (status.status == core::AuthStatusState::kLoggedIn && !on_login_path) {
      if (from_stability_timer) {
        completing_ = true;
        // CompleteLogin 会销毁当前 watcher，此后绝不可访问任何成员。
        manager_->CompleteLogin(space_id_, "auto",
                                /*defer_view_destroy=*/false);
        return;
      }
      if (!stable_timer_.IsRunning()) {
        stable_timer_.Start(
            FROM_HERE, base::Milliseconds(stable_ms_),
            base::BindOnce(&LoginHandoffWatcher::EvaluateAuthNow,
                           weak_factory_.GetWeakPtr(),
                           /*from_stability_timer=*/true));
      }
    } else {
      // Not logged in yet, or 2FA/OAuth still in progress: never cut the
      // human's login flow short.
      stable_timer_.Stop();
    }

    if (pending_reeval_) {
      const bool retry_from_timer = pending_from_timer_;
      pending_reeval_ = false;
      pending_from_timer_ = false;
      EvaluateAuthNow(retry_from_timer);
    }
  }

  raw_ptr<AgentSpaceManager> manager_;
  std::string space_id_;
  std::string page_id_;
  std::string domain_;
  std::string initial_login_url_;
  std::vector<core::AuthHintRule> auth_hints_;
  int64_t stable_ms_ = 1500;
  bool completing_ = false;
  bool eval_in_flight_ = false;
  bool pending_reeval_ = false;
  bool pending_from_timer_ = false;
  mojo::Receiver<network::mojom::CookieChangeListener> cookie_receiver_{this};
  base::OneShotTimer stable_timer_;
  base::WeakPtrFactory<LoginHandoffWatcher> weak_factory_{this};
};

AgentSpaceManager::AgentSpaceManager(Profile* owner_profile)
    : owner_profile_(owner_profile),
      web_contents_delegate_(std::make_unique<AgentWebContentsDelegate>(this)),
      identity_profile_delegate_(
          std::make_unique<IdentityProfileDelegate>(this)),
      grants_io_task_runner_(base::ThreadPool::CreateSequencedTaskRunner(
          {base::MayBlock(), base::TaskPriority::USER_VISIBLE,
           base::TaskShutdownBehavior::BLOCK_SHUTDOWN})),
      identity_idle_timeout_ms_(ResolveIdentityIdleTimeoutMs()) {
  // Destroy offscreen WebContents before ProfileManager tears down OTR
  // profiles. Waiting for the regular KeyedService shutdown is too late.
  terminating_subscription_ = browser_shutdown::AddAppTerminatingCallback(
      base::BindOnce(&AgentSpaceManager::Shutdown, base::Unretained(this)));
  // Idle discard and the memory budget stay off until the control plane
  // explicitly configures them.
  lifecycle_config_.discard_enabled = false;
  LoadPersistentGrants();
  if (owner_profile_) {
    Profile* original = owner_profile_->GetOriginalProfile();
    if (auto* ext_sys = extensions::ExtensionSystem::Get(original)) {
      ext_sys->ready().Post(
          FROM_HERE,
          base::BindOnce(&AgentSpaceManager::EnsurePrivacyShieldIncognitoEnabled,
                         weak_factory_.GetWeakPtr()));
    }
  }
  lease_sweep_timer_.Start(
      FROM_HERE, base::Seconds(5),
      base::BindRepeating(&AgentSpaceManager::SweepExpiredAgents,
                          base::Unretained(this)));
  const int64_t sweep_sec =
      std::clamp<int64_t>(identity_idle_timeout_ms_ / 2000, 1, 30);
  identity_unload_timer_.Start(
      FROM_HERE, base::Seconds(sweep_sec),
      base::BindRepeating(&AgentSpaceManager::SweepIdleIdentities,
                          base::Unretained(this)));
}

AgentSpaceManager::~AgentSpaceManager() {
  lease_sweep_timer_.Stop();
  idle_discard_timer_.Stop();
  memory_pressure_timer_.Stop();
  identity_unload_timer_.Stop();
}

void AgentSpaceManager::SetEventCallback(EventCallback callback) {
  event_callback_ = std::move(callback);
}

void AgentSpaceManager::SetPageDetachHook(PageDetachHook hook) {
  page_detach_hook_ = std::move(hook);
}

void AgentSpaceManager::SetPageBusyQueryHook(PageBusyQueryHook hook) {
  page_busy_query_hook_ = std::move(hook);
}

void AgentSpaceManager::SetPageLifecycleConfig(
    const core::PageLifecycleConfig& config) {
  lifecycle_config_ = config;
  if (lifecycle_config_.discard_enabled &&
      lifecycle_config_.idle_threshold_ms > 0) {
    if (!idle_discard_timer_.IsRunning()) {
      idle_discard_timer_.Start(
          FROM_HERE, kIdleDiscardSweepInterval,
          base::BindRepeating(&AgentSpaceManager::SweepIdlePages,
                              base::Unretained(this)));
    }
  } else {
    idle_discard_timer_.Stop();
  }
}

void AgentSpaceManager::SetMemoryBudgetLimits(int64_t soft_limit_bytes,
                                              int64_t hard_limit_bytes) {
  mem_soft_limit_bytes_ = soft_limit_bytes;
  mem_hard_limit_bytes_ = hard_limit_bytes;
  if (mem_hard_limit_bytes_ > 0) {
    if (!memory_pressure_timer_.IsRunning()) {
      memory_pressure_timer_.Start(
          FROM_HERE, kMemoryPressureSampleInterval,
          base::BindRepeating(&AgentSpaceManager::EvaluateMemoryPressure,
                              base::Unretained(this)));
    }
  } else {
    memory_pressure_timer_.Stop();
    if (memory_pressure_active_) {
      memory_pressure_active_ = false;
      base::MemoryPressureListener::NotifyMemoryPressure(
          base::MEMORY_PRESSURE_LEVEL_NONE);
    }
  }
}

void AgentSpaceManager::NotePageActivity(const std::string& page_id) {
  auto it = pages_.find(page_id);
  if (it != pages_.end()) {
    it->second->last_activity_ms = MonotonicNowMs();
  }
}

std::optional<uint64_t> AgentSpaceManager::PageRecipient(
    const std::string& page_id) const {
  auto page = pages_.find(page_id);
  if (page == pages_.end()) return std::nullopt;
  const auto& owner = page->second->assigned_agent_id;
  if (owner.empty() && !page->second->released) return 0;
  auto agent = agents_.find(owner);
  if (agent == agents_.end() || !agent->second.connection_id) return std::nullopt;
  return agent->second.connection_id;
}

void AgentSpaceManager::NotifyPageChange(const std::string& page_id,
                                          const char* kind) {
  auto recipient = PageRecipient(page_id);
  if (!recipient || !*recipient || IsPageInUserActiveSpace(page_id)) return;
  base::DictValue evt;
  evt.Set("pageId", page_id);
  evt.Set("kind", kind);
  EmitEvent("page.changed", DictToJson(evt), recipient);
}

void AgentSpaceManager::EmitEvent(const std::string& event_name,
                                  const std::string& params_json,
                                  std::optional<uint64_t> recipient) const {
  if (event_callback_) {
    event_callback_(event_name, params_json, recipient);
  }
}

void AgentSpaceManager::Shutdown() {
  if (terminating_) {
    return;
  }
  terminating_ = true;
  lease_sweep_timer_.Stop();
  idle_discard_timer_.Stop();
  memory_pressure_timer_.Stop();
  identity_unload_timer_.Stop();
  weak_factory_.InvalidateWeakPtrs();
  active_logins_.clear();
  agents_.clear();
  pending_navigations_.clear();
  for (auto& [page_id, page] : pages_) {
    UnmountPageView(page.get(), /*readopt=*/false, /*defer_destroy=*/false);
    if (page_detach_hook_) {
      page_detach_hook_(page_id);
    }
    if (page->web_contents) {
      web_contents_delegate_->ClearDialogsForWebContents(
          page->web_contents.get());
      page->web_contents->SetDelegate(nullptr);
    }
  }
  pages_.clear();
  SyncGlobalAiTabStates();
  for (auto& [id, space] : spaces_) {
    if (auto* tunnel = NetworkTunnelProvider::GetGlobalInstance()) {
      tunnel->RemoveSpaceScope(id);
    }
    Profile* otr_to_destroy = nullptr;
    if ((space->auth_mode == AuthMode::kPrivate ||
         space->auth_mode == AuthMode::kScoped) &&
        space->effective_profile &&
        space->effective_profile->IsOffTheRecord()) {
      otr_to_destroy = space->effective_profile;
    }
    space->effective_profile = nullptr;
    if (otr_to_destroy) {
      ProfileDestroyer::DestroyOTRProfileWhenAppropriateWithTimeout(
          otr_to_destroy,
          base::Seconds(kPrivateOtrDestroyTimeoutSeconds));
    }
  }
  spaces_.clear();
  for (auto& [ident_name, entry] : loaded_identities_) {
    for (auto& pending : entry->pending_requests) {
      if (pending.callback) {
        std::move(pending.callback)
            .Run(KernelOpResult::Error("ERR_INTERNAL",
                                       "AgentSpaceManager shutting down"),
                 std::nullopt);
      }
    }
    entry->pending_requests.clear();
    if (identity_profile_delegate_) {
      identity_profile_delegate_->UnregisterPath(entry->profile_path);
    }
    if (entry->profile) {
      ProfileDestroyer::DestroyOriginalProfileWhenAppropriate(
          std::move(entry->profile));
    }
  }
  loaded_identities_.clear();
  profile_keep_alive_.reset();
  keep_alive_.reset();
}

SpaceSnapshot AgentSpaceManager::BuildSpaceSnapshot(
    const AgentSpaceRecord& space) const {
  SpaceSnapshot snap;
  snap.space_id = space.space_id;
  snap.name = space.name;
  snap.auth_mode = space.auth_mode;
  snap.control_state = space.control_state;
  snap.egress_policy = space.egress_policy;
  snap.write_policy = space.write_policy;
  snap.identity = space.identity;
  snap.inherit_domains = space.inherit_domains;
  snap.write_back = space.write_back;
  return snap;
}

void AgentSpaceManager::ConfigureRestrictedIdentityPrefs(Profile* profile) {
  if (!profile) {
    return;
  }
  PrefService* prefs = profile->GetPrefs();
  if (!prefs) {
    return;
  }
  // 受限持久化身份 Profile：禁用历史记录、Sync、后台常驻与扩展安装。
  if (prefs->FindPreference(prefs::kSavingBrowserHistoryDisabled)) {
    prefs->SetBoolean(prefs::kSavingBrowserHistoryDisabled, true);
  }
  if (prefs->FindPreference(syncer::prefs::internal::kSyncManaged)) {
    prefs->SetBoolean(syncer::prefs::internal::kSyncManaged, true);
  }
  if (prefs->FindPreference(prefs::kBackgroundModeEnabled)) {
    prefs->SetBoolean(prefs::kBackgroundModeEnabled, false);
  }
  if (prefs->FindPreference(extensions::pref_names::kInstallDenyList)) {
    base::ListValue deny_all;
    deny_all.Append("*");
    prefs->SetList(extensions::pref_names::kInstallDenyList,
                   std::move(deny_all));
  }
}

void AgentSpaceManager::StartIdentityProfileLoad(LoadedIdentityEntry* entry) {
  if (!entry || !identity_profile_delegate_) {
    return;
  }
  const std::string safe_identity = entry->name;
  entry->initialized = false;
  entry->unloading = false;
  entry->in_create_call = true;
  entry->sync_ready_pending = false;
  entry->sync_ready_success = false;
  identity_profile_delegate_->RegisterPath(entry->profile_path, safe_identity);

  std::unique_ptr<Profile> created = Profile::CreateProfile(
      entry->profile_path, identity_profile_delegate_.get(),
      Profile::CreateMode::kAsynchronous);

  // CreateProfile 返回后重新查表并赋值，避免同步回调提前修改或释放 entry。
  auto it = loaded_identities_.find(safe_identity);
  if (it == loaded_identities_.end()) {
    if (created) {
      ProfileDestroyer::DestroyOriginalProfileWhenAppropriate(
          std::move(created));
    }
    return;
  }
  LoadedIdentityEntry* live = it->second.get();
  live->in_create_call = false;
  live->profile = std::move(created);

  if (!live->profile) {
    OnIdentityProfileReady(safe_identity, nullptr, false);
  } else if (live->sync_ready_pending) {
    const bool ok = live->sync_ready_success;
    live->sync_ready_pending = false;
    OnIdentityProfileReady(safe_identity, live->profile.get(), ok);
  }
}

void AgentSpaceManager::OnIdentityProfileReady(const std::string& identity,
                                               Profile* profile,
                                               bool success) {
  const std::string safe_identity = identity;
  auto it = loaded_identities_.find(safe_identity);
  if (it == loaded_identities_.end()) {
    return;
  }
  if (it->second->in_create_call) {
    // 回调发生在 CreateProfile 同步栈内：先暂存结果，等 CreateProfile 返回
    // 完成 entry->profile 赋值后再统一收口，防止 UAF 或误判空指针。
    it->second->sync_ready_pending = true;
    it->second->sync_ready_success = success && (profile != nullptr);
    return;
  }
  auto pending = std::move(it->second->pending_requests);
  it->second->pending_requests.clear();

  if (!success || !profile) {
    if (identity_profile_delegate_) {
      identity_profile_delegate_->UnregisterPath(it->second->profile_path);
    }
    auto dead = std::move(it->second);
    loaded_identities_.erase(it);
    if (dead && dead->profile) {
      ProfileDestroyer::DestroyOriginalProfileWhenAppropriate(
          std::move(dead->profile));
    }
    for (auto& req : pending) {
      if (req.callback) {
        std::move(req.callback)
            .Run(KernelOpResult::Error(
                     "ERR_INTERNAL",
                     "Failed to initialize named identity profile"),
                 std::nullopt);
      }
    }
    return;
  }

  ConfigureRestrictedIdentityPrefs(profile);
  it->second->initialized = true;
  it->second->idle_since_ms = 0;

  for (auto& req : pending) {
    CompleteIdentitySpaceCreation(safe_identity, req.options,
                                  std::move(req.callback));
  }
}

void AgentSpaceManager::OnIdentityProfileDestroyed(const std::string& identity) {
  const std::string safe_identity = identity;
  auto it = loaded_identities_.find(safe_identity);
  if (it == loaded_identities_.end() || !it->second->unloading) {
    return;
  }
  LoadedIdentityEntry* entry = it->second.get();
  if (entry->pending_requests.empty()) {
    loaded_identities_.erase(it);
    return;
  }
  // 旧 Profile 已彻底析构（Cookie SQLite 已关闭），现在安全启动新一轮加载。
  StartIdentityProfileLoad(entry);
}

void AgentSpaceManager::CompleteIdentitySpaceCreation(
    const std::string& identity,
    const CreateSpaceOptions& options,
    CreateSpaceCallback callback) {
  auto it = loaded_identities_.find(identity);
  if (it == loaded_identities_.end() || !it->second->initialized ||
      !it->second->profile) {
    std::move(callback).Run(
        KernelOpResult::Error("ERR_INTERNAL", "Identity profile unavailable"),
        std::nullopt);
    return;
  }

  std::string space_id = "sp_" + std::to_string(next_space_seq_++);
  auto record = std::make_unique<AgentSpaceRecord>();
  record->space_id = space_id;
  record->name = options.name.empty() ? space_id : options.name;
  record->auth_mode = AuthMode::kIdentity;
  record->identity = identity;
  record->write_back = false;
  record->control_state = ControlState::kAgentRunning;
  record->egress_policy = core::EgressPolicy::kEnforceExfil;
  record->write_policy = core::WritePolicy::kFull;
  record->default_viewport =
      (options.default_viewport.width() > 0 &&
       options.default_viewport.height() > 0)
          ? options.default_viewport
          : gfx::Size(1280, 800);
  record->effective_profile = it->second->profile.get();

  it->second->ref_count += 1;
  it->second->idle_since_ms = 0;

  SpaceSnapshot snap = BuildSpaceSnapshot(*record);
  spaces_.emplace(space_id, std::move(record));
  UpdateKeepAlives();
  std::move(callback).Run(KernelOpResult::Ok(), snap);
}

void AgentSpaceManager::SweepIdleIdentities() {
  const int64_t now_ms = MonotonicNowMs();
  for (auto it = loaded_identities_.begin(); it != loaded_identities_.end();
       ++it) {
    LoadedIdentityEntry* entry = it->second.get();
    if (entry && entry->initialized && !entry->unloading &&
        entry->ref_count <= 0 && entry->idle_since_ms > 0 &&
        (now_ms - entry->idle_since_ms) >= identity_idle_timeout_ms_) {
      const std::string name = entry->name;
      if (identity_profile_delegate_) {
        identity_profile_delegate_->UnregisterPath(entry->profile_path);
      }
      entry->initialized = false;
      entry->unloading = true;
      entry->idle_since_ms = 0;
      std::unique_ptr<Profile> to_destroy = std::move(entry->profile);
      if (to_destroy) {
        LOG(INFO) << "[gador] unloading idle named identity profile: " << name;
        to_destroy->SetUserData(
            kIdentityUnloadSentinelKey,
            std::make_unique<IdentityUnloadSentinel>(
                weak_factory_.GetWeakPtr(), name,
                base::BindOnce(&AgentSpaceManager::OnIdentityProfileDestroyed,
                               weak_factory_.GetWeakPtr())));
        ProfileDestroyer::DestroyOriginalProfileWhenAppropriate(
            std::move(to_destroy));
      } else {
        OnIdentityProfileDestroyed(name);
        return;
      }
    }
  }
}

SpaceSnapshot AgentSpaceManager::CreateSpace(
    const std::string& name,
    AuthMode auth_mode,
    const gfx::Size& default_viewport) {
  std::string space_id = "sp_" + std::to_string(next_space_seq_++);

  auto record = std::make_unique<AgentSpaceRecord>();
  record->space_id = space_id;
  record->name = name.empty() ? space_id : name;
  record->auth_mode = auth_mode;
  record->control_state = ControlState::kAgentRunning;
  record->egress_policy = (auth_mode == AuthMode::kShared)
                              ? core::EgressPolicy::kEnforceExfil
                              : core::EgressPolicy::kAudit;
  record->write_policy = core::WritePolicy::kFull;
  record->default_viewport =
      (default_viewport.width() > 0 && default_viewport.height() > 0)
          ? default_viewport
          : gfx::Size(1280, 800);

  if (auth_mode == AuthMode::kShared) {
    record->effective_profile = owner_profile_->GetOriginalProfile();
  } else {
    EnsurePrivacyShieldIncognitoEnabled();
    Profile::OTRProfileID otr_id =
        Profile::OTRProfileID::CreateUnique("AgentPrivate");
    record->effective_profile =
        owner_profile_->GetOriginalProfile()->GetOffTheRecordProfile(
            otr_id, /*create_if_needed=*/true);
    if (auto* tunnel = NetworkTunnelProvider::GetGlobalInstance();
        tunnel && record->effective_profile) {
      tunnel->RegisterSpaceContextAlias(space_id,
                                        record->effective_profile->UniqueId());
    }
  }

  SpaceSnapshot snap = BuildSpaceSnapshot(*record);
  spaces_.emplace(space_id, std::move(record));
  UpdateKeepAlives();
  return snap;
}

void AgentSpaceManager::CreateSpaceWithOptions(const CreateSpaceOptions& options,
                                               CreateSpaceCallback callback) {
  if (!owner_profile_) {
    std::move(callback).Run(
        KernelOpResult::Error("ERR_INTERNAL", "Owner profile unavailable"),
        std::nullopt);
    return;
  }

  CreateSpaceOptions eff = options;
  if (!eff.identity.empty()) {
    if (eff.auth_mode == AuthMode::kPrivate ||
        eff.auth_mode == AuthMode::kScoped) {
      std::move(callback).Run(
          KernelOpResult::Error(
              "ERR_INVALID_PARAMS",
              "identity cannot be combined with private or scoped authMode"),
          std::nullopt);
      return;
    }
    std::string id_err;
    if (!core::ValidateIdentityName(eff.identity, &id_err)) {
      std::move(callback).Run(
          KernelOpResult::Error("ERR_INVALID_PARAMS", id_err), std::nullopt);
      return;
    }
    eff.auth_mode = AuthMode::kIdentity;
  } else if (eff.auth_mode == AuthMode::kIdentity) {
    std::move(callback).Run(
        KernelOpResult::Error("ERR_INVALID_PARAMS",
                              "identity is required when authMode=identity"),
        std::nullopt);
    return;
  }

  if (eff.auth_mode == AuthMode::kShared ||
      eff.auth_mode == AuthMode::kPrivate) {
    SpaceSnapshot snap =
        CreateSpace(eff.name, eff.auth_mode, eff.default_viewport);
    std::move(callback).Run(KernelOpResult::Ok(), snap);
    return;
  }

  if (eff.auth_mode == AuthMode::kIdentity) {
    auto it = loaded_identities_.find(eff.identity);
    if (it != loaded_identities_.end()) {
      if (it->second->initialized && !it->second->unloading &&
          it->second->profile) {
        CompleteIdentitySpaceCreation(eff.identity, eff, std::move(callback));
      } else {
        // 正在异步初始化或等待旧 Profile 彻底销毁：排队等待，绝不并发挂载。
        it->second->pending_requests.push_back({eff, std::move(callback)});
      }
      return;
    }

    // 按需在 <user-data-dir>/identities/<name>/ 惰性加载受限持久化 Profile。
    base::FilePath user_data_dir =
        owner_profile_->GetOriginalProfile()->GetPath().DirName();
    base::FilePath identity_path =
        user_data_dir.AppendASCII("identities").AppendASCII(eff.identity);

    auto entry = std::make_unique<LoadedIdentityEntry>();
    entry->name = eff.identity;
    entry->profile_path = identity_path;
    entry->pending_requests.push_back({eff, std::move(callback)});

    auto* entry_ptr = entry.get();
    loaded_identities_.emplace(eff.identity, std::move(entry));
    StartIdentityProfileLoad(entry_ptr);
    return;
  }

  // AuthMode::kScoped: 单向只读 Cookie 投影到全新 OTR Profile，严禁回写。
  if (eff.write_back) {
    std::move(callback).Run(
        KernelOpResult::Error(
            "ERR_INVALID_PARAMS",
            "writeBack=true is disallowed in scoped mode to protect main "
            "profile cookies"),
        std::nullopt);
    return;
  }
  std::vector<std::string> normalized_domains;
  std::unordered_set<std::string> seen;
  for (const auto& raw_dom : eff.inherit_domains) {
    const std::string norm = core::NormalizeDomain(raw_dom);
    if (norm.empty()) {
      std::move(callback).Run(
          KernelOpResult::Error("ERR_INVALID_PARAMS",
                                "inheritDomains contains an invalid domain"),
          std::nullopt);
      return;
    }
    if (seen.insert(norm).second) {
      normalized_domains.push_back(norm);
    }
  }
  if (normalized_domains.empty()) {
    std::move(callback).Run(
        KernelOpResult::Error(
            "ERR_INVALID_PARAMS",
            "inheritDomains must contain at least one valid domain when "
            "authMode=scoped"),
        std::nullopt);
    return;
  }

  EnsurePrivacyShieldIncognitoEnabled();
  std::string space_id = "sp_" + std::to_string(next_space_seq_++);
  Profile::OTRProfileID otr_id =
      Profile::OTRProfileID::CreateUnique("AgentScoped");
  Profile* otr_profile =
      owner_profile_->GetOriginalProfile()->GetOffTheRecordProfile(
          otr_id, /*create_if_needed=*/true);
  if (!otr_profile) {
    std::move(callback).Run(
        KernelOpResult::Error("ERR_INTERNAL",
                              "Failed to create scoped OTR profile"),
        std::nullopt);
    return;
  }

  auto record = std::make_unique<AgentSpaceRecord>();
  record->space_id = space_id;
  record->name = eff.name.empty() ? space_id : eff.name;
  record->auth_mode = AuthMode::kScoped;
  record->inherit_domains = normalized_domains;
  record->write_back = false;
  record->control_state = ControlState::kAgentRunning;
  record->egress_policy = core::EgressPolicy::kEnforceExfil;
  record->write_policy = core::WritePolicy::kFull;
  record->default_viewport =
      (eff.default_viewport.width() > 0 && eff.default_viewport.height() > 0)
          ? eff.default_viewport
          : gfx::Size(1280, 800);
  record->effective_profile = otr_profile;

  if (auto* tunnel = NetworkTunnelProvider::GetGlobalInstance()) {
    tunnel->RegisterSpaceContextAlias(space_id, otr_profile->UniqueId());
  }

  SpaceSnapshot snap = BuildSpaceSnapshot(*record);
  spaces_.emplace(space_id, std::move(record));
  UpdateKeepAlives();

  auto* source_cm = owner_profile_->GetOriginalProfile()
                        ->GetDefaultStoragePartition()
                        ->GetCookieManagerForBrowserProcess();
  if (!source_cm) {
    std::move(callback).Run(KernelOpResult::Ok(), snap);
    return;
  }

  source_cm->GetAllCookies(mojo::WrapCallbackWithDefaultInvokeIfNotRun(
      base::BindOnce(
          [](base::WeakPtr<AgentSpaceManager> self, std::string sid,
             SpaceSnapshot snapshot, std::vector<std::string> inherit_doms,
             CreateSpaceCallback done, const net::CookieList& source_cookies) {
        if (!self) {
          std::move(done).Run(
              KernelOpResult::Error("ERR_INTERNAL", "Kernel shutting down"),
              std::nullopt);
          return;
        }
        auto sit = self->spaces_.find(sid);
        if (sit == self->spaces_.end() || !sit->second->effective_profile) {
          std::move(done).Run(
              KernelOpResult::Error("ERR_SPACE_NOT_FOUND",
                                    "Space closed during scoped projection"),
              std::nullopt);
          return;
        }
        auto* target_cm = sit->second->effective_profile
                              ->GetDefaultStoragePartition()
                              ->GetCookieManagerForBrowserProcess();
        if (!target_cm) {
          std::move(done).Run(KernelOpResult::Ok(), snapshot);
          return;
        }
        const base::Time now = base::Time::Now();
        std::vector<net::CanonicalCookie> to_copy;
        for (const auto& c : source_cookies) {
          if (c.IsExpired(now)) {
            continue;
          }
          // 最小权限：host-only Cookie 只匹配精确域名，绝不投影到子域。
          core::CookieMeta meta;
          meta.domain = c.Domain();
          meta.is_host_only = !c.IsDomainCookie();
          bool matched = false;
          for (const auto& dom : inherit_doms) {
            if (core::CookieAppliesToDomain(dom, meta)) {
              matched = true;
              break;
            }
          }
          if (matched) {
            to_copy.push_back(c);
          }
        }
        if (to_copy.empty()) {
          std::move(done).Run(KernelOpResult::Ok(), snapshot);
          return;
        }
        base::RepeatingClosure barrier = base::BarrierClosure(
            to_copy.size(),
            base::BindOnce(std::move(done), KernelOpResult::Ok(), snapshot));
        for (const auto& c : to_copy) {
          GURL source_url = net::cookie_util::SimulatedCookieSource(
              c, c.SecureAttribute() ? "https" : "http");
          // A dropped SetCanonicalCookie reply (pipe disconnect / OTR profile
          // teardown) must still tick the barrier, else space.create hangs.
          target_cm->SetCanonicalCookie(
              c, source_url, net::CookieOptions::MakeAllInclusive(),
              mojo::WrapCallbackWithDefaultInvokeIfNotRun(
                  base::OnceCallback<void(net::CookieAccessResult)>(
                      base::IgnoreArgs<net::CookieAccessResult>(barrier)),
                  net::CookieAccessResult()));
        }
      },
      weak_factory_.GetWeakPtr(), space_id, snap,
      std::move(normalized_domains), std::move(callback)),
      net::CookieList()));
}

KernelOpResult AgentSpaceManager::CloseSpace(const std::string& space_id) {
  const std::string safe_space_id = space_id;
  auto it = spaces_.find(safe_space_id);
  if (it == spaces_.end()) {
    return KernelOpResult::Error("ERR_SPACE_NOT_FOUND", "Space not found");
  }

  CancelLoginWatcher(safe_space_id);

  std::vector<std::pair<std::string, std::optional<uint64_t>>> closed_page_ids;
  std::vector<content::WebContents*> native_tabs_to_close;
  for (auto pit = pages_.begin(); pit != pages_.end();) {
    if (pit->second->space_id == safe_space_id) {
      std::string pid = pit->first;
      closed_page_ids.emplace_back(pid, PageRecipient(pid));
      if (page_detach_hook_) {
        page_detach_hook_(pid);
      }
      auto removed = std::move(pit->second);
      pit = pages_.erase(pit);
      UnmountPageView(removed.get(), /*readopt=*/false,
                      /*defer_destroy=*/false);
      if (removed->web_contents) {
        web_contents_delegate_->ClearDialogsForWebContents(
            removed->web_contents.get());
        removed->web_contents->SetDelegate(nullptr);
      } else if (removed->native_tab_wc) {
        if (removed->owned_native_tab) {
          native_tabs_to_close.push_back(removed->native_tab_wc.get());
        }
        removed->native_tab_observer.reset();
        removed->native_tab_wc = nullptr;
      }
      removed.reset();
    } else {
      ++pit;
    }
  }
  SyncGlobalAiTabStates();

  if (GlobalNativeTabHostHooks().close_native_tab) {
    for (content::WebContents* to_close : native_tabs_to_close) {
      GlobalNativeTabHostHooks().close_native_tab.Run(to_close);
    }
  }

  if (auto* tunnel = NetworkTunnelProvider::GetGlobalInstance()) {
    tunnel->RemoveSpaceScope(safe_space_id);
  }

  Profile* otr_to_destroy = nullptr;
  if ((it->second->auth_mode == AuthMode::kPrivate ||
       it->second->auth_mode == AuthMode::kScoped) &&
      it->second->effective_profile &&
      it->second->effective_profile->IsOffTheRecord()) {
    otr_to_destroy = it->second->effective_profile;
  } else if (it->second->auth_mode == AuthMode::kIdentity &&
             !it->second->identity.empty()) {
    if (auto id_it = loaded_identities_.find(it->second->identity);
        id_it != loaded_identities_.end()) {
      id_it->second->ref_count = std::max(0, id_it->second->ref_count - 1);
      if (id_it->second->ref_count == 0) {
        id_it->second->idle_since_ms = MonotonicNowMs();
      }
    }
  }
  egress_guard_.ClearSpace(safe_space_id);
  it->second->effective_profile = nullptr;
  spaces_.erase(it);
  if (otr_to_destroy) {
    ProfileDestroyer::DestroyOTRProfileWhenAppropriateWithTimeout(
        otr_to_destroy,
        base::Seconds(kPrivateOtrDestroyTimeoutSeconds));
  }
  UpdateKeepAlives();

  for (const auto& [pid, recipient] : closed_page_ids) {
    base::DictValue evt;
    evt.Set("pageId", pid);
    evt.Set("spaceId", safe_space_id);
    EmitEvent("page.closed", DictToJson(evt), recipient);
  }
  return KernelOpResult::Ok();
}

std::optional<SpaceSnapshot> AgentSpaceManager::GetSpace(
    const std::string& space_id) const {
  auto it = spaces_.find(space_id);
  if (it == spaces_.end()) {
    return std::nullopt;
  }
  return BuildSpaceSnapshot(*it->second);
}

std::vector<SpaceSnapshot> AgentSpaceManager::ListSpaces() const {
  std::vector<SpaceSnapshot> out;
  out.reserve(spaces_.size());
  for (const auto& [id, space] : spaces_) {
    out.push_back(BuildSpaceSnapshot(*space));
  }
  return out;
}

void AgentSpaceManager::EvaluateSpaceAuthStatusAsync(
    const std::string& space_id,
    const std::vector<std::string>& domains,
    const std::vector<core::AuthHintRule>& auth_hints,
    AuthStatusCallback callback) {
  auto sit = spaces_.find(space_id);
  if (sit == spaces_.end() || !sit->second->effective_profile) {
    std::move(callback).Run(
        KernelOpResult::Error("ERR_SPACE_NOT_FOUND", "Space not found"), {});
    return;
  }
  auto* cm = sit->second->effective_profile->GetDefaultStoragePartition()
                 ->GetCookieManagerForBrowserProcess();
  if (!cm) {
    std::vector<core::DomainAuthStatus> empty_results;
    for (const auto& dom : domains) {
      empty_results.push_back(
          core::EvaluateDomainAuthStatus(dom, {}, auth_hints));
    }
    std::move(callback).Run(KernelOpResult::Ok(), std::move(empty_results));
    return;
  }
  cm->GetAllCookies(mojo::WrapCallbackWithDefaultInvokeIfNotRun(
      base::BindOnce(
          [](std::vector<std::string> req_domains,
             std::vector<core::AuthHintRule> hints, AuthStatusCallback done,
             const net::CookieList& cookies) {
            const auto metas = CanonicalCookiesToMeta(cookies);
            std::vector<core::DomainAuthStatus> results;
            results.reserve(req_domains.size());
            for (const auto& dom : req_domains) {
              results.push_back(
                  core::EvaluateDomainAuthStatus(dom, metas, hints));
            }
            std::move(done).Run(KernelOpResult::Ok(), std::move(results));
          },
          domains, auth_hints, std::move(callback)),
      net::CookieList()));
}

void AgentSpaceManager::ListSpacesWithAuthAsync(
    const std::vector<std::string>& domains,
    const std::vector<core::AuthHintRule>& auth_hints,
    ListSpacesWithAuthCallback callback) {
  auto spaces = ListSpaces();
  if (domains.empty() || spaces.empty()) {
    std::vector<SpaceWithAuthSummary> out;
    out.reserve(spaces.size());
    for (auto& sp : spaces) {
      out.push_back({std::move(sp), {}});
    }
    std::move(callback).Run(std::move(out));
    return;
  }

  auto results =
      std::make_shared<std::vector<SpaceWithAuthSummary>>(spaces.size());
  for (size_t i = 0; i < spaces.size(); ++i) {
    (*results)[i].space = spaces[i];
  }
  base::RepeatingClosure barrier = base::BarrierClosure(
      spaces.size(),
      base::BindOnce(
          [](std::shared_ptr<std::vector<SpaceWithAuthSummary>> res,
             ListSpacesWithAuthCallback done) {
            std::move(done).Run(std::move(*res));
          },
          results, std::move(callback)));

  for (size_t i = 0; i < spaces.size(); ++i) {
    EvaluateSpaceAuthStatusAsync(
        spaces[i].space_id, domains, auth_hints,
        base::BindOnce(
            [](std::shared_ptr<std::vector<SpaceWithAuthSummary>> res,
               size_t idx, base::RepeatingClosure tick, KernelOpResult st,
               std::vector<core::DomainAuthStatus> statuses) {
              if (st.ok) {
                (*res)[idx].auth_statuses = std::move(statuses);
              }
              tick.Run();
            },
            results, i, barrier));
  }
}

void AgentSpaceManager::CancelLoginWatcher(const std::string& space_id) {
  active_logins_.erase(space_id);
  for (auto& [pid, page] : pages_) {
    if (page->space_id == space_id && page->view_window) {
      page->view_window->ClearLoginBanner();
    }
  }
}

void AgentSpaceManager::ResetLoginSessionForSpace(
    const std::string& space_id) {
  auto lit = active_logins_.find(space_id);
  if (lit == active_logins_.end()) {
    // No login session: never touch a non-login human takeover.
    return;
  }
  const std::string previous_page_id = lit->second->page_id();
  active_logins_.erase(lit);
  for (auto& [pid, page] : pages_) {
    if (page->space_id == space_id && page->view_window) {
      page->view_window->ClearLoginBanner();
    }
  }
  if (auto pit = pages_.find(previous_page_id); pit != pages_.end()) {
    AgentPageRecord* page = pit->second.get();
    if (page->view_window) {
      UnmountPageView(page, /*readopt=*/true, /*defer_destroy=*/false);
    }
    page->view_attached = false;
    page->view_interactive = false;
  }
  if (auto sit = spaces_.find(space_id); sit != spaces_.end()) {
    sit->second->control_state = ControlState::kAgentRunning;
  }
  SyncGlobalAiTabStates();
}

void AgentSpaceManager::OnManualLoginCompleteClicked(
    const std::string& space_id) {
  // 在按钮点击回调栈中必须 defer_view_destroy=true，避免同步析构正在触发的 Widget。
  CompleteLogin(space_id, "manual_button", /*defer_view_destroy=*/true);
}

KernelOpResult AgentSpaceManager::RequestLogin(
    const std::string& space_id,
    const std::string& domain,
    const std::string& login_url,
    const std::vector<core::AuthHintRule>& auth_hints,
    int64_t stable_ms,
    PageSnapshot* out_page,
    std::string* out_effective_url) {
  auto sit = spaces_.find(space_id);
  if (sit == spaces_.end() || !sit->second->effective_profile) {
    return KernelOpResult::Error("ERR_SPACE_NOT_FOUND", "Space not found");
  }
  const std::string norm_domain = core::NormalizeDomain(domain);
  if (norm_domain.empty()) {
    return KernelOpResult::Error("ERR_INVALID_PARAMS",
                                 "domain must be a valid hostname");
  }
  const std::string effective_url =
      login_url.empty() ? ("https://" + norm_domain + "/") : login_url;
  if (auto sec = core::CheckAgentUrlPolicy(effective_url); !sec.Allowed()) {
    return KernelOpResult::Error("ERR_DOMAIN_DENIED", sec.message);
  }
  // 无头 / 无显示环境直接如实报错，绝不假死也不修改空间状态。
  if (!PlatformSupportsViewMount()) {
    return KernelOpResult::Error(
        "ERR_VIEW_MOUNT_UNAVAILABLE",
        "View mounting is unavailable on this Ozone platform (headless); "
        "cannot display interactive login window");
  }

  // Re-entrant requestLogin for the same space: cleanly drop the previous
  // login session and unmount its view before creating the new one.
  ResetLoginSessionForSpace(space_id);

  PageSnapshot page_snap;
  auto open_st = OpenPageInternal(space_id, effective_url, std::nullopt,
                                  &page_snap, "", /*allow_user_active=*/true);
  if (!open_st.ok) {
    return open_st;
  }

  ControlState cstate = ControlState::kAgentRunning;
  // emit_event=false: RequestLogin emits exactly ONE takeover.changed below.
  auto attach_st = AttachViewInternal(page_snap.page_id, /*interactive=*/true,
                                      &page_snap, &cstate, /*emit_event=*/false,
                                      "request_login");
  if (!attach_st.ok) {
    // 挂载失败时清理刚打开的临时登录页，保持零状态泄漏。
    // allow_user_active=true：即使空间已被人类接管也必须回收临时登录页。
    ClosePageInternal(page_snap.page_id, "", /*is_host=*/true,
                      /*allow_user_active=*/true);
    return attach_st;
  }

  CancelLoginWatcher(space_id);

  auto pit = pages_.find(page_snap.page_id);
  if (pit != pages_.end()) {
    if (pit->second->view_window) {
      pit->second->view_window->SetLoginBanner(
          norm_domain,
          base::BindRepeating(&AgentSpaceManager::OnManualLoginCompleteClicked,
                              weak_factory_.GetWeakPtr(), space_id));
    }
    if (content::WebContents* wc = pit->second->effective_web_contents()) {
      active_logins_[space_id] = std::make_unique<LoginHandoffWatcher>(
          this, space_id, page_snap.page_id, norm_domain, effective_url,
          auth_hints, stable_ms, wc);
    }
  }

  if (out_page) {
    *out_page = page_snap;
  }
  if (out_effective_url) {
    *out_effective_url = effective_url;
  }

  base::DictValue evt;
  evt.Set("spaceId", space_id);
  evt.Set("pageId", page_snap.page_id);
  evt.Set("reason", "request_login");
  evt.Set("controlState", ControlStateToString(ControlState::kUserActive));
  EmitEvent("takeover.changed", DictToJson(evt));
  return KernelOpResult::Ok();
}

KernelOpResult AgentSpaceManager::CompleteLogin(const std::string& space_id,
                                                const std::string& trigger,
                                                bool defer_view_destroy) {
  // 调用方可能是即将被 active_logins_.erase 析构的 LoginHandoffWatcher（传入其
  // 成员 space_id_），必须在任何删除前按值拷贝，杜绝 Heap UAF。
  const std::string safe_space_id = space_id;
  const std::string safe_trigger = trigger.empty() ? "manual" : trigger;
  auto sit = spaces_.find(safe_space_id);
  if (sit == spaces_.end()) {
    return KernelOpResult::Error("ERR_SPACE_NOT_FOUND", "Space not found");
  }
  std::string login_page_id;
  std::string login_domain;
  bool had_session = false;
  if (auto lit = active_logins_.find(safe_space_id);
      lit != active_logins_.end()) {
    had_session = true;
    login_page_id = lit->second->page_id();
    login_domain = lit->second->domain();
    active_logins_.erase(lit);
  }

  const bool was_user_active =
      sit->second->control_state == ControlState::kUserActive;
  if (!had_session && !was_user_active) {
    // 无活跃登录且非 USER_ACTIVE：幂等成功，不发多余事件。
    return KernelOpResult::Ok();
  }
  if (!had_session) {
    // 安全红线：非登录来源的 USER_ACTIVE 接管绝不允许通过
    // space.completeLogin 释放（只能走 takeover.release）。
    return KernelOpResult::Error(
        "ERR_NO_ACTIVE_LOGIN",
        "No active login session; refusing to release a non-login USER_ACTIVE "
        "takeover (use takeover.release)");
  }

  for (auto& [pid, page] : pages_) {
    if (page->space_id != safe_space_id) {
      continue;
    }
    if (page->view_window) {
      page->view_window->ClearLoginBanner();
      UnmountPageView(page.get(), /*readopt=*/true, defer_view_destroy);
      page->view_attached = false;
    }
  }
  sit->second->control_state = ControlState::kAgentRunning;
  SyncGlobalAiTabStates();

  base::DictValue tk_evt;
  tk_evt.Set("spaceId", safe_space_id);
  tk_evt.Set("pageId", login_page_id);
  tk_evt.Set("reason", safe_trigger);
  tk_evt.Set("controlState", ControlStateToString(ControlState::kAgentRunning));
  EmitEvent("takeover.changed", DictToJson(tk_evt));

  base::DictValue login_evt;
  login_evt.Set("spaceId", safe_space_id);
  login_evt.Set("pageId", login_page_id);
  login_evt.Set("domain", login_domain);
  login_evt.Set("trigger", safe_trigger);
  login_evt.Set("controlState",
                ControlStateToString(ControlState::kAgentRunning));
  EmitEvent("space.loginCompleted", DictToJson(login_evt));
  return KernelOpResult::Ok();
}

KernelOpResult AgentSpaceManager::OpenPage(const std::string& space_id,
                                           const std::string& url,
                                           std::optional<gfx::Size> viewport,
                                           PageSnapshot* out_page,
                                           const std::string& owner_agent_id) {
  return OpenPageInternal(space_id, url, std::move(viewport), out_page,
                          owner_agent_id, /*allow_user_active=*/false);
}

KernelOpResult AgentSpaceManager::OpenPageInternal(
    const std::string& space_id,
    const std::string& url,
    std::optional<gfx::Size> viewport,
    PageSnapshot* out_page,
    const std::string& owner_agent_id,
    bool allow_user_active) {
  auto sit = spaces_.find(space_id);
  if (sit == spaces_.end() || !sit->second->effective_profile) {
    return KernelOpResult::Error("ERR_SPACE_NOT_FOUND", "Space not found");
  }
  if (!allow_user_active &&
      sit->second->control_state == ControlState::kUserActive) {
    return KernelOpResult::Error(
        "ERR_HUMAN_IN_CONTROL",
        "Space is currently under USER_ACTIVE human control");
  }
  if (auto* tunnel = NetworkTunnelProvider::GetGlobalInstance();
      tunnel && !tunnel->CheckNetworkAllowedForSpace(space_id)) {
    return KernelOpResult::Error(
        "ERR_TUNNEL_DISCONNECTED_FAIL_CLOSED",
        "Network blocked by Fail-Closed VPN Kill-Switch");
  }

  const std::string target_url_str = url.empty() ? "about:blank" : url;
  if (auto sec = core::CheckAgentUrlPolicy(target_url_str); !sec.Allowed()) {
    return KernelOpResult::Error("ERR_DOMAIN_DENIED", sec.message);
  }

  gfx::Size effective_viewport = sit->second->default_viewport;
  if (viewport.has_value()) {
    if (viewport->width() <= 0 || viewport->height() <= 0) {
      return KernelOpResult::Error("ERR_INVALID_PARAMS",
                                   "Viewport dimensions must be positive");
    }
    effective_viewport = *viewport;
  }

  std::string page_id = "pg_" + std::to_string(next_page_seq_++);
  auto record = std::make_unique<AgentPageRecord>();
  record->page_id = page_id;
  record->space_id = space_id;
  record->viewport = effective_viewport;
  record->locked_domain =
      core::ExtractRegistrableDomain(core::ExtractUrlHost(target_url_str));
  if (IsUrlPersistentlyGranted(target_url_str)) {
    record->persistent_open = true;
    record->auto_claim = true;
  }
  if (!owner_agent_id.empty()) {
    if (auto ait = agents_.find(owner_agent_id); ait != agents_.end()) {
      record->assigned_agent_id = ait->second.agent_id;
      record->assigned_agent_name = ait->second.agent_name;
    }
  }

  GURL target_url(target_url_str);
  const bool is_daemon =
      base::CommandLine::ForCurrentProcess()->HasSwitch("agent-daemon");
  content::WebContents* native_wc = nullptr;
  if (!is_daemon && GlobalNativeTabHostHooks().open_native_tab) {
    native_wc = GlobalNativeTabHostHooks().open_native_tab.Run(
        sit->second->effective_profile, target_url);
  }

  record->saved_url = target_url_str;
  record->last_activity_ms = MonotonicNowMs();

  if (native_wc) {
    record->native_tab_wc = native_wc;
    record->feedback = std::make_unique<PageFeedbackObserver>(this, page_id, native_wc);
    record->owned_native_tab = true;
    record->view_attached = true;
    record->native_tab_observer =
        std::make_unique<NativeTabLifecycleObserver>(this, page_id, native_wc);
  } else if (!BuildOffscreenWebContents(record.get(), target_url)) {
    return KernelOpResult::Error("ERR_SPACE_NOT_FOUND", "Space not found");
  }

  PageSnapshot snap = BuildPageSnapshot(*record);
  snap.url = target_url_str;
  pages_.emplace(page_id, std::move(record));
  RefreshAgentStates();
  SyncGlobalAiTabStates();

  if (out_page) {
    *out_page = snap;
  }

  base::DictValue evt;
  evt.Set("pageId", snap.page_id);
  evt.Set("spaceId", snap.space_id);
  evt.Set("url", snap.url);
  evt.Set("capturedFromPopup", false);
  EmitEvent("page.created", DictToJson(evt));

  return KernelOpResult::Ok();
}

content::WebContents* AgentSpaceManager::CapturePopupWebContents(
    content::WebContents* source,
    std::unique_ptr<content::WebContents> new_contents,
    const std::string& target_url) {
  auto source_page_id = FindPageIdByWebContents(source);
  if (!source_page_id.has_value() || !new_contents) {
    return nullptr;
  }
  auto pit = pages_.find(*source_page_id);
  if (pit == pages_.end()) {
    return nullptr;
  }
  if (!target_url.empty() && target_url != "about:blank") {
    auto sec = core::CheckAgentUrlPolicy(target_url);
    if (!sec.Allowed()) {
      return nullptr;
    }
  }
  const std::string space_id = pit->second->space_id;
  const gfx::Size viewport = pit->second->viewport;
  auto sit = spaces_.find(space_id);
  if (sit == spaces_.end()) {
    return nullptr;
  }

  content::WebContents* raw = new_contents.get();
  auto offscreen_host = std::make_unique<AgentOffscreenHost>(viewport);
  offscreen_host->AdoptWebContents(raw, viewport);
  raw->Resize(gfx::Rect(viewport));
  raw->SetDelegate(web_contents_delegate_.get());
  AttachMinimalAgentTabHelpers(raw, sit->second->auth_mode);
  if (raw->GetPrimaryMainFrame() && raw->GetPrimaryMainFrame()->GetProcess()) {
    raw->GetPrimaryMainFrame()->GetProcess()->SetIsUsed();
  }

  std::string page_id = "pg_" + std::to_string(next_page_seq_++);
  auto record = std::make_unique<AgentPageRecord>();
  record->page_id = page_id;
  record->space_id = space_id;
  record->viewport = viewport;
  record->web_contents = std::move(new_contents);
  record->feedback = std::make_unique<PageFeedbackObserver>(this, page_id, record->web_contents.get());
  record->released = pit->second->released;
  record->offscreen_host = std::move(offscreen_host);
  const bool is_blank_popup = target_url.empty() || target_url == "about:blank";
  record->saved_url =
      is_blank_popup ? GetPageUrl(*source_page_id) : target_url;
  record->url = target_url;
  record->last_activity_ms = MonotonicNowMs();
  record->assigned_agent_id = pit->second->assigned_agent_id;
  record->assigned_agent_name = pit->second->assigned_agent_name;
  std::string popup_dom =
      core::ExtractRegistrableDomain(core::ExtractUrlHost(target_url));
  record->locked_domain =
      popup_dom.empty() ? pit->second->locked_domain : std::move(popup_dom);
  record->allowed_domains = pit->second->allowed_domains;
  record->egress_policy_override = pit->second->egress_policy_override;
  pages_.emplace(page_id, std::move(record));

  base::DictValue evt;
  evt.Set("pageId", page_id);
  evt.Set("spaceId", space_id);
  evt.Set("url", target_url);
  evt.Set("openerPageId", *source_page_id);
  evt.Set("capturedFromPopup", true);
  EmitEvent("page.created", DictToJson(evt));

  return raw;
}

void AgentSpaceManager::CloseWebContents(content::WebContents* web_contents) {
  auto page_id = FindPageIdByWebContents(web_contents);
  if (page_id.has_value()) {
    ClosePage(*page_id);
  }
}

KernelOpResult AgentSpaceManager::ClosePage(
    const std::string& page_id,
    const std::string& caller_agent_id,
    bool is_host) {
  return ClosePageInternal(page_id, caller_agent_id, is_host,
                           /*allow_user_active=*/false);
}

KernelOpResult AgentSpaceManager::ClosePageInternal(
    const std::string& page_id,
    const std::string& caller_agent_id,
    bool is_host,
    bool allow_user_active) {
  const std::string safe_page_id = page_id;
  auto it = pages_.find(safe_page_id);
  if (it == pages_.end()) {
    return KernelOpResult::Error("ERR_PAGE_NOT_FOUND", "Page not found");
  }
  if (!is_host && !it->second->assigned_agent_id.empty() &&
      it->second->assigned_agent_id != caller_agent_id) {
    return KernelOpResult::Error(
        "ERR_PAGE_LOCKED_BY_OTHER_AGENT",
        "Page is exclusively assigned to another AI agent");
  }
  const std::string space_id = it->second->space_id;
  if (!allow_user_active) {
    if (auto sit = spaces_.find(space_id);
        sit != spaces_.end() &&
        sit->second->control_state == ControlState::kUserActive) {
      return KernelOpResult::Error(
          "ERR_HUMAN_IN_CONTROL",
          "Space is currently under USER_ACTIVE human control");
    }
  }
  for (auto nit = pending_navigations_.begin();
       nit != pending_navigations_.end();) {
    if (nit->second.page_id == safe_page_id) {
      nit = pending_navigations_.erase(nit);
    } else {
      ++nit;
    }
  }
  if (auto lit = active_logins_.find(space_id);
      lit != active_logins_.end() && lit->second->page_id() == safe_page_id) {
    active_logins_.erase(lit);
  }
  if (page_detach_hook_) {
    page_detach_hook_(safe_page_id);
  }
  const auto recipient = PageRecipient(safe_page_id);
  auto removed = std::move(it->second);
  pages_.erase(it);
  egress_guard_.ClearPage(space_id, safe_page_id);
  UnmountPageView(removed.get(), /*readopt=*/false, /*defer_destroy=*/false);

  // 关闭空间内最后一个挂载页时，通过统一状态机将 USER_OBSERVING 降回 AGENT_RUNNING。
  bool control_state_changed = false;
  ControlState next_control_state = ControlState::kAgentRunning;
  if (auto sit = spaces_.find(space_id); sit != spaces_.end()) {
    bool other_mounted = false;
    for (const auto& [id, p] : pages_) {
      if (p->space_id == space_id && p->view_window) {
        other_mounted = true;
        break;
      }
    }
    const ControlState prev = sit->second->control_state;
    next_control_state = FromCoreControlState(core::ResolveControlStateAfterUnmount(
        ToCoreControlState(prev), other_mounted,
        core::UnmountReason::kPageDestroyed));
    if (next_control_state != prev) {
      sit->second->control_state = next_control_state;
      control_state_changed = true;
    }
  }

  content::WebContents* to_close = nullptr;
  if (removed->web_contents) {
    web_contents_delegate_->ClearDialogsForWebContents(
        removed->web_contents.get());
    removed->web_contents->SetDelegate(nullptr);
  } else if (removed->native_tab_wc) {
    to_close = removed->owned_native_tab ? removed->native_tab_wc.get() : nullptr;
    removed->native_tab_observer.reset();
    removed->native_tab_wc = nullptr;
  }
  removed.reset();
  RefreshAgentStates();
  SyncGlobalAiTabStates();

  if (to_close && GlobalNativeTabHostHooks().close_native_tab) {
    GlobalNativeTabHostHooks().close_native_tab.Run(to_close);
  }

  if (control_state_changed) {
    base::DictValue tk_evt;
    tk_evt.Set("spaceId", space_id);
    tk_evt.Set("pageId", safe_page_id);
    tk_evt.Set("reason", "page_closed");
    tk_evt.Set("controlState", ControlStateToString(next_control_state));
    EmitEvent("takeover.changed", DictToJson(tk_evt), recipient);
  }

  base::DictValue evt;
  evt.Set("pageId", safe_page_id);
  evt.Set("spaceId", space_id);
  EmitEvent("page.closed", DictToJson(evt), recipient);
  return KernelOpResult::Ok();
}

std::optional<PageSnapshot> AgentSpaceManager::GetPage(
    const std::string& page_id) const {
  auto it = pages_.find(page_id);
  if (it == pages_.end()) {
    return std::nullopt;
  }
  return BuildPageSnapshot(*it->second);
}

std::vector<PageSnapshot> AgentSpaceManager::ListPages(
    const std::optional<std::string>& space_id) const {
  std::vector<PageSnapshot> out;
  for (const auto& [id, page] : pages_) {
    if (!space_id.has_value() || page->space_id == *space_id) {
      out.push_back(BuildPageSnapshot(*page));
    }
  }
  return out;
}

std::vector<PageSnapshot> AgentSpaceManager::ListPagesForCaller(
    const std::optional<std::string>& space_id,
    const std::string& caller_agent_id,
    bool is_host) const {
  std::vector<PageSnapshot> out;
  for (const auto& [id, page] : pages_) {
    if (space_id.has_value() && page->space_id != *space_id) {
      continue;
    }
    if (!is_host && !page->assigned_agent_id.empty() &&
        page->assigned_agent_id != caller_agent_id) {
      continue;
    }
    out.push_back(BuildPageSnapshot(*page));
  }
  return out;
}

// static
bool AgentSpaceManager::PlatformSupportsViewMount() {
#if BUILDFLAG(IS_OZONE)
  static const bool kAvailable = [] {
    const char* raw_name = ::ui::GetOzonePlatformName();
    std::string_view name = raw_name ? raw_name : "";
    return core::ResolveViewMountCapability(name).available;
  }();
  return kAvailable;
#else
  return true;
#endif
}

bool AgentSpaceManager::IsViewMountAvailable() const {
  return PlatformSupportsViewMount();
}

bool AgentSpaceManager::MountPageView(AgentPageRecord* page) {
  if (!page || !page->web_contents) {
    return false;
  }
  auto sit = spaces_.find(page->space_id);
  if (sit == spaces_.end() || !sit->second->effective_profile) {
    return false;
  }
  auto win = AgentViewWindow::Create(
      owner_profile_ ? owner_profile_->GetOriginalProfile()
                     : sit->second->effective_profile->GetOriginalProfile(),
      page->page_id, page->web_contents.get(), page->viewport,
      base::BindRepeating(&AgentSpaceManager::OnViewWindowClosed,
                          weak_factory_.GetWeakPtr(), page->page_id));
  if (!win) {
    return false;
  }
  page->view_window = std::move(win);
  return true;
}

void AgentSpaceManager::UnmountPageView(AgentPageRecord* page,
                                        bool readopt,
                                        bool defer_destroy) {
  if (!page || !page->view_window) {
    return;
  }
  std::unique_ptr<AgentViewWindow> win = std::move(page->view_window);
  win->Detach();
  if (readopt && page->offscreen_host && page->web_contents) {
    page->offscreen_host->AdoptWebContents(page->web_contents.get(),
                                           page->viewport);
  }
  page->view_interactive = false;
  if (defer_destroy && base::SequencedTaskRunner::HasCurrentDefault()) {
    // 禁止在 Widget 自身回调栈内同步析构 Widget，延后到下一次事件循环销毁。
    base::SequencedTaskRunner::GetCurrentDefault()->DeleteSoon(
        FROM_HERE, std::move(win));
  } else {
    win.reset();
  }
}

KernelOpResult AgentSpaceManager::AttachView(const std::string& page_id,
                                             bool interactive,
                                             PageSnapshot* out_page,
                                             ControlState* out_state) {
  return AttachViewInternal(page_id, interactive, out_page, out_state,
                            /*emit_event=*/true, /*reason=*/"");
}

KernelOpResult AgentSpaceManager::AttachViewInternal(
    const std::string& page_id,
    bool interactive,
    PageSnapshot* out_page,
    ControlState* out_state,
    bool emit_event,
    const std::string& reason) {
  auto it = pages_.find(page_id);
  if (it == pages_.end()) {
    return KernelOpResult::Error("ERR_PAGE_NOT_FOUND", "Page not found");
  }
  AgentPageRecord* page = it->second.get();

  // 桌面原生标签页绝不额外创建顶层窗口，直接聚焦原标签页即可。
  if (page->is_native_tab()) {
    if (GlobalNativeTabHostHooks().focus_native_tab) {
      GlobalNativeTabHostHooks().focus_native_tab.Run(
          page->native_tab_wc.get());
    }
  } else {
    // 必须先完成平台校验与真实窗口挂载，成功后再修改任何页面或空间状态。
    if (!PlatformSupportsViewMount()) {
      return KernelOpResult::Error(
          "ERR_VIEW_MOUNT_UNAVAILABLE",
          "View mounting is unavailable on this Ozone platform (headless)");
    }
    if (page->discarded && !EnsurePageAwake(page_id)) {
      return KernelOpResult::Error(
          "ERR_TARGET_OUT_OF_SCOPE",
          "Failed to restore discarded Agent page for view attachment");
    }
    if (!page->view_window && !MountPageView(page)) {
      return KernelOpResult::Error("ERR_VIEW_MOUNT_UNAVAILABLE",
                                   "Failed to create the Agent view window");
    }
    page->view_window->ActivateAndFocus();
  }

  NotePageActivity(page_id);
  page->view_attached = true;
  page->view_interactive = interactive && !page->is_native_tab();
  page->mount_count += 1;

  ControlState state = ControlState::kAgentRunning;
  if (auto sit = spaces_.find(page->space_id); sit != spaces_.end()) {
    if (interactive) {
      sit->second->control_state = ControlState::kUserActive;
    } else if (sit->second->control_state != ControlState::kUserActive) {
      sit->second->control_state = ControlState::kUserObserving;
    }
    state = sit->second->control_state;
  }
  SyncGlobalAiTabStates();

  if (out_page) {
    *out_page = BuildPageSnapshot(*page);
  }
  if (out_state) {
    *out_state = state;
  }

  if (emit_event) {
    base::DictValue evt;
    evt.Set("spaceId", page->space_id);
    evt.Set("pageId", page_id);
    evt.Set("controlState", ControlStateToString(state));
    if (!reason.empty()) {
      evt.Set("reason", reason);
    }
    EmitEvent("takeover.changed", DictToJson(evt));
  }
  return KernelOpResult::Ok();
}

KernelOpResult AgentSpaceManager::DetachView(const std::string& page_id,
                                             PageSnapshot* out_page,
                                             ControlState* out_state) {
  auto it = pages_.find(page_id);
  if (it == pages_.end()) {
    return KernelOpResult::Error("ERR_PAGE_NOT_FOUND", "Page not found");
  }
  AgentPageRecord* page = it->second.get();
  page->view_attached = false;
  if (page->view_window) {
    UnmountPageView(page, /*readopt=*/true, /*defer_destroy=*/false);
  } else if (page->offscreen_host && page->web_contents) {
    page->offscreen_host->AdoptWebContents(page->web_contents.get(),
                                           page->viewport);
  }

  bool other_mounted = false;
  for (const auto& [id, p] : pages_) {
    if (p->space_id == page->space_id && p->view_window) {
      other_mounted = true;
      break;
    }
  }
  ControlState state = ControlState::kAgentRunning;
  if (auto sit = spaces_.find(page->space_id); sit != spaces_.end()) {
    state = FromCoreControlState(core::ResolveControlStateAfterUnmount(
        ToCoreControlState(sit->second->control_state), other_mounted,
        core::UnmountReason::kAgentDetach));
    sit->second->control_state = state;
  }
  SyncGlobalAiTabStates();

  if (out_page) {
    *out_page = BuildPageSnapshot(*page);
  }
  if (out_state) {
    *out_state = state;
  }
  return KernelOpResult::Ok();
}

KernelOpResult AgentSpaceManager::RequestTakeover(
    const std::string& space_id,
    const std::optional<std::string>& page_id,
    const std::string& reason) {
  auto sit = spaces_.find(space_id);
  if (sit == spaces_.end()) {
    return KernelOpResult::Error("ERR_SPACE_NOT_FOUND", "Space not found");
  }
  if (page_id.has_value() && !page_id->empty()) {
    auto pit = pages_.find(*page_id);
    if (pit == pages_.end()) {
      return KernelOpResult::Error("ERR_PAGE_NOT_FOUND", "Page not found");
    }
    AgentPageRecord* page = pit->second.get();
    if (page->space_id != space_id) {
      return KernelOpResult::Error(
          "ERR_TARGET_OUT_OF_SCOPE",
          "Target page does not belong to the requested space");
    }
    if (page->is_native_tab()) {
      if (GlobalNativeTabHostHooks().focus_native_tab) {
        GlobalNativeTabHostHooks().focus_native_tab.Run(
            page->native_tab_wc.get());
      }
    } else {
      if (!PlatformSupportsViewMount()) {
        return KernelOpResult::Error(
            "ERR_VIEW_MOUNT_UNAVAILABLE",
            "View mounting is unavailable on this Ozone platform (headless)");
      }
      if (page->discarded && !EnsurePageAwake(*page_id)) {
        return KernelOpResult::Error(
            "ERR_TARGET_OUT_OF_SCOPE",
            "Failed to restore discarded Agent page for human takeover");
      }
      if (!page->view_window && !MountPageView(page)) {
        return KernelOpResult::Error("ERR_VIEW_MOUNT_UNAVAILABLE",
                                     "Failed to create the Agent view window");
      }
      page->view_window->ActivateAndFocus();
      page->view_attached = true;
      page->view_interactive = true;
      NotePageActivity(*page_id);
    }
  }
  sit->second->control_state = ControlState::kUserActive;
  SyncGlobalAiTabStates();

  base::DictValue evt;
  evt.Set("spaceId", space_id);
  if (page_id.has_value()) {
    evt.Set("pageId", *page_id);
  }
  evt.Set("reason", reason.empty() ? "user_requested" : reason);
  evt.Set("controlState", ControlStateToString(ControlState::kUserActive));
  EmitEvent("takeover.changed", DictToJson(evt));
  return KernelOpResult::Ok();
}

KernelOpResult AgentSpaceManager::EnforceSecurityTakeover(
    const std::string& space_id,
    const std::string& page_id,
    const std::string& reason) {
  auto st = RequestTakeover(space_id, page_id, reason);
  if (!st.ok && st.error_code != "ERR_SPACE_NOT_FOUND" &&
      st.error_code != "ERR_PAGE_NOT_FOUND") {
    return RequestTakeover(space_id, std::nullopt, reason);
  }
  return st;
}

void AgentSpaceManager::OnViewWindowClosed(const std::string& page_id) {
  auto it = pages_.find(page_id);
  if (it == pages_.end()) {
    return;
  }
  AgentPageRecord* page = it->second.get();
  if (!page->view_window) {
    return;
  }
  const std::string space_id = page->space_id;
  if (auto lit = active_logins_.find(space_id);
      lit != active_logins_.end() && lit->second->page_id() == page_id) {
    active_logins_.erase(lit);
  }
  UnmountPageView(page, /*readopt=*/true, /*defer_destroy=*/true);
  page->view_attached = false;

  bool other_mounted = false;
  for (const auto& [id, p] : pages_) {
    if (p->space_id == space_id && p->view_window) {
      other_mounted = true;
      break;
    }
  }
  ControlState prev = ControlState::kAgentRunning;
  ControlState next = ControlState::kAgentRunning;
  if (auto sit = spaces_.find(space_id); sit != spaces_.end()) {
    prev = sit->second->control_state;
    next = FromCoreControlState(core::ResolveControlStateAfterUnmount(
        ToCoreControlState(prev), other_mounted,
        core::UnmountReason::kUserClosedWindow));
    sit->second->control_state = next;
  }
  if (prev == ControlState::kUserActive &&
      next == ControlState::kAgentRunning) {
    for (auto& [pid, p] : pages_) {
      if (p->space_id != space_id) {
        continue;
      }
      if (content::WebContents* wc = p->effective_web_contents()) {
        const GURL& committed = wc->GetLastCommittedURL();
        if (committed.is_valid()) {
          SyncPageDomainFromCommit(pid, committed.spec());
        }
      }
    }
    for (auto nit = pending_navigations_.begin();
         nit != pending_navigations_.end();) {
      auto pit = pages_.find(nit->second.page_id);
      if (pit != pages_.end() && pit->second->space_id == space_id) {
        nit = pending_navigations_.erase(nit);
      } else {
        ++nit;
      }
    }
  }
  NotePageActivity(page_id);
  SyncGlobalAiTabStates();

  base::DictValue evt;
  evt.Set("spaceId", space_id);
  evt.Set("pageId", page_id);
  evt.Set("controlState", ControlStateToString(next));
  evt.Set("reason", "view_closed_by_user");
  EmitEvent("takeover.changed", DictToJson(evt));
}

KernelOpResult AgentSpaceManager::ReleaseTakeover(const std::string& space_id) {
  auto sit = spaces_.find(space_id);
  if (sit == spaces_.end()) {
    return KernelOpResult::Error("ERR_SPACE_NOT_FOUND", "Space not found");
  }
  // Hand the space back exactly where the human left it: re-sync every page's
  // URL / domain lock from its last committed navigation (SSO chains end on a
  // different domain than the one the AI was locked to).
  for (auto& [pid, page] : pages_) {
    if (page->space_id != space_id) {
      continue;
    }
    if (content::WebContents* wc = page->effective_web_contents()) {
      const GURL& committed = wc->GetLastCommittedURL();
      if (committed.is_valid()) {
        SyncPageDomainFromCommit(pid, committed.spec());
      }
    }
  }

  // Drop cross-domain approval requests that went stale while the human was
  // driving the page; executing them after the handback would replay a
  // navigation the human has already superseded.
  for (auto nit = pending_navigations_.begin();
       nit != pending_navigations_.end();) {
    auto pit = pages_.find(nit->second.page_id);
    const bool belongs_to_space =
        pit != pages_.end() && pit->second->space_id == space_id;
    if (belongs_to_space) {
      nit = pending_navigations_.erase(nit);
    } else {
      ++nit;
    }
  }

  CancelLoginWatcher(space_id);
  sit->second->control_state = ControlState::kAgentRunning;
  SyncGlobalAiTabStates();

  base::DictValue evt;
  evt.Set("spaceId", space_id);
  evt.Set("controlState", ControlStateToString(ControlState::kAgentRunning));
  EmitEvent("takeover.changed", DictToJson(evt));
  return KernelOpResult::Ok();
}

bool AgentSpaceManager::IsPageInUserActiveSpace(
    const std::string& page_id) const {
  auto pit = pages_.find(page_id);
  if (pit == pages_.end()) {
    return false;
  }
  auto sit = spaces_.find(pit->second->space_id);
  return sit != spaces_.end() &&
         sit->second->control_state == ControlState::kUserActive;
}

void AgentSpaceManager::SyncPageDomainFromCommit(
    const std::string& page_id,
    const std::string& committed_url) {
  auto pit = pages_.find(page_id);
  if (pit == pages_.end() || committed_url.empty()) {
    return;
  }
  const GURL url(committed_url);
  if (!url.is_valid()) {
    return;
  }
  AgentPageRecord* page = pit->second.get();
  page->url = committed_url;
  const std::string dom = core::ExtractRegistrableDomain(
      core::ExtractUrlHost(committed_url));
  if (!dom.empty()) {
    page->locked_domain = dom;
  }
}

void AgentSpaceManager::NotifyDialogOpened(content::WebContents* web_contents,
                                           const PendingDialogInfo& info) {
  auto page_id = FindPageIdByWebContents(web_contents);
  if (!page_id.has_value()) {
    return;
  }
  base::DictValue evt;
  evt.Set("pageId", *page_id);
  evt.Set("type", info.type);
  evt.Set("message", info.message);
  evt.Set("defaultPrompt", info.default_prompt);
  evt.Set("url", info.url);
  EmitEvent("dialog.opened", DictToJson(evt));
}

KernelOpResult AgentSpaceManager::HandleDialog(
    const std::string& page_id,
    bool accept,
    const std::optional<std::string>& prompt_text,
    std::string* out_dialog_type) {
  auto it = pages_.find(page_id);
  if (it == pages_.end() || !it->second->web_contents) {
    return KernelOpResult::Error("ERR_PAGE_NOT_FOUND", "Page not found");
  }
  std::string dtype;
  if (!web_contents_delegate_->HandleOpenDialog(
          it->second->web_contents.get(), accept, prompt_text, &dtype)) {
    return KernelOpResult::Error("ERR_DIALOG_NOT_OPEN",
                                 "No open dialog on page");
  }
  if (out_dialog_type) {
    *out_dialog_type = dtype;
  }

  base::DictValue evt;
  evt.Set("pageId", page_id);
  evt.Set("dialogType", dtype);
  evt.Set("accepted", accept);
  if (prompt_text.has_value()) {
    evt.Set("promptText", *prompt_text);
  }
  EmitEvent("dialog.closed", DictToJson(evt));
  return KernelOpResult::Ok();
}

std::vector<std::pair<std::string, PendingDialogInfo>>
AgentSpaceManager::ListOpenDialogs() const {
  std::vector<std::pair<std::string, PendingDialogInfo>> out;
  for (const auto& [page_id, page] : pages_) {
    if (!page->web_contents) {
      continue;
    }
    auto info =
        web_contents_delegate_->GetOpenDialogInfo(page->web_contents.get());
    if (info.has_value()) {
      out.emplace_back(page_id, std::move(*info));
    }
  }
  return out;
}

KernelOpResult AgentSpaceManager::AuthorizeAgentMutation(
    const std::string& page_id) const {
  auto it = pages_.find(page_id);
  if (it == pages_.end() ||
      (!it->second->effective_web_contents() && !it->second->discarded)) {
    return KernelOpResult::Error("ERR_TARGET_OUT_OF_SCOPE",
                                 "Target is not an Agent-owned page");
  }
  auto sit = spaces_.find(it->second->space_id);
  if (sit == spaces_.end()) {
    return KernelOpResult::Error("ERR_SPACE_NOT_FOUND", "Space not found");
  }
  if (sit->second->control_state == ControlState::kUserActive) {
    return KernelOpResult::Error(
        "ERR_HUMAN_IN_CONTROL",
        "Space is currently under USER_ACTIVE human control");
  }
  if (auto* tunnel = NetworkTunnelProvider::GetGlobalInstance();
      tunnel && !tunnel->CheckNetworkAllowedForSpace(it->second->space_id)) {
    return KernelOpResult::Error(
        "ERR_TUNNEL_DISCONNECTED_FAIL_CLOSED",
        "Network blocked by Fail-Closed VPN Kill-Switch");
  }
  return KernelOpResult::Ok();
}

KernelOpResult AgentSpaceManager::AuthorizeAgentPageAccess(
    const std::string& page_id,
    const std::string& caller_agent_id,
    bool is_host) const {
  if (auto base_st = AuthorizeAgentMutation(page_id); !base_st.ok) {
    return base_st;
  }
  auto it = pages_.find(page_id);
  if (!is_host && it != pages_.end() &&
      !it->second->assigned_agent_id.empty() &&
      it->second->assigned_agent_id != caller_agent_id) {
    return KernelOpResult::Error(
        "ERR_PAGE_LOCKED_BY_OTHER_AGENT",
        "Page is exclusively assigned to another AI agent; probing and "
        "mutation are blocked until released");
  }
  return KernelOpResult::Ok();
}

KernelOpResult AgentSpaceManager::AttachNativeTab(
    const std::string& space_id,
    content::WebContents* web_contents,
    PageSnapshot* out_page,
    bool from_host) {
  if (!web_contents) {
    return KernelOpResult::Error("ERR_PAGE_NOT_FOUND",
                                 "No active browser tab available");
  }
  if (auto existing = FindPageIdByWebContents(web_contents);
      existing.has_value()) {
    if (out_page) {
      *out_page = BuildPageSnapshot(*pages_.at(*existing));
    }
    return KernelOpResult::Ok();
  }

  const GURL& visible_url = web_contents->GetVisibleURL();
  const std::string url_str =
      visible_url.is_valid() ? visible_url.spec() : "about:blank";
  if (auto sec = core::CheckAgentUrlPolicy(url_str); !sec.Allowed()) {
    return KernelOpResult::Error("ERR_DOMAIN_DENIED", sec.message);
  }
  const bool granted_persistent = IsUrlPersistentlyGranted(url_str);
  if (!from_host && !granted_persistent) {
    return KernelOpResult::Error(
        "ERR_HOST_ASSIGNMENT_REQUIRED",
        "Personal tabs cannot be attached by AI directly; please assign the "
        "tab from the Gador toolbar or Settings -> AI");
  }

  std::string target_space_id = space_id;
  if (target_space_id.empty()) {
    for (const auto& [sid, sp] : spaces_) {
      if (sp->auth_mode == AuthMode::kShared) {
        target_space_id = sid;
        break;
      }
    }
    if (target_space_id.empty()) {
      target_space_id = CreateSpace("AI Space", AuthMode::kShared).space_id;
    }
  } else if (!spaces_.contains(target_space_id)) {
    return KernelOpResult::Error("ERR_SPACE_NOT_FOUND", "Space not found");
  }

  std::string page_id = "pg_" + std::to_string(next_page_seq_++);
  auto record = std::make_unique<AgentPageRecord>();
  record->page_id = page_id;
  record->space_id = target_space_id;
  record->native_tab_wc = web_contents;
  record->feedback = std::make_unique<PageFeedbackObserver>(this, page_id, web_contents);
  record->owned_native_tab = false;
  record->view_attached = true;
  record->locked_domain =
      core::ExtractRegistrableDomain(core::ExtractUrlHost(url_str));
  record->persistent_open = granted_persistent;
  record->auto_claim = true;
  record->saved_url = url_str;
  record->last_activity_ms = CurrentEpochMs();
  record->viewport = web_contents->GetSize().IsEmpty()
                         ? gfx::Size(1280, 800)
                         : web_contents->GetSize();
  record->native_tab_observer =
      std::make_unique<NativeTabLifecycleObserver>(this, page_id, web_contents);

  PageSnapshot snap = BuildPageSnapshot(*record);
  pages_.emplace(page_id, std::move(record));
  RefreshAgentStates();
  SyncGlobalAiTabStates();

  if (out_page) {
    *out_page = snap;
  }

  base::DictValue evt;
  evt.Set("pageId", snap.page_id);
  evt.Set("spaceId", snap.space_id);
  evt.Set("url", snap.url);
  evt.Set("attachedFromNativeTab", true);
  EmitEvent("page.created", DictToJson(evt));
  return KernelOpResult::Ok();
}

KernelOpResult AgentSpaceManager::DetachNativeTab(
    content::WebContents* web_contents) {
  auto page_id = FindPageIdByWebContents(web_contents);
  if (!page_id.has_value()) {
    return KernelOpResult::Error("ERR_PAGE_NOT_FOUND",
                                 "Tab is not attached to AI");
  }
  return DetachNativeTabByPageId(*page_id, "", true);
}

KernelOpResult AgentSpaceManager::DetachNativeTabByPageId(
    const std::string& page_id,
    const std::string& caller_agent_id,
    bool is_host) {
  const std::string safe_page_id = page_id;
  auto it = pages_.find(safe_page_id);
  if (it == pages_.end()) {
    return KernelOpResult::Error("ERR_PAGE_NOT_FOUND", "Page not found");
  }
  if (!is_host && !it->second->assigned_agent_id.empty() &&
      it->second->assigned_agent_id != caller_agent_id) {
    return KernelOpResult::Error(
        "ERR_PAGE_LOCKED_BY_OTHER_AGENT",
        "Page is exclusively assigned to another AI agent");
  }
  // If an AI agent calls detachTab on a persistent always-open page, release
  // its exclusive lease while keeping the page open in the AI pool!
  if (!is_host && it->second->persistent_open) {
    return ReleasePage(safe_page_id, caller_agent_id, false, std::nullopt,
                       nullptr);
  }
  const std::string space_id = it->second->space_id;
  for (auto nit = pending_navigations_.begin();
       nit != pending_navigations_.end();) {
    if (nit->second.page_id == safe_page_id) {
      nit = pending_navigations_.erase(nit);
    } else {
      ++nit;
    }
  }
  if (page_detach_hook_) {
    page_detach_hook_(safe_page_id);
  }
  const auto recipient = PageRecipient(safe_page_id);
  auto removed = std::move(it->second);
  pages_.erase(it);
  egress_guard_.ClearPage(space_id, safe_page_id);
  UnmountPageView(removed.get(), /*readopt=*/false, /*defer_destroy=*/false);
  removed->native_tab_observer.reset();
  removed->native_tab_wc = nullptr;
  removed.reset();
  RefreshAgentStates();
  SyncGlobalAiTabStates();

  base::DictValue evt;
  evt.Set("pageId", safe_page_id);
  evt.Set("spaceId", space_id);
  evt.Set("detachedNativeTab", true);
  EmitEvent("page.closed", DictToJson(evt), recipient);
  return KernelOpResult::Ok();
}

void AgentSpaceManager::OnNativeTabDestroyed(const std::string& page_id) {
  const std::string safe_page_id = page_id;
  auto it = pages_.find(safe_page_id);
  if (it == pages_.end()) {
    return;
  }
  const std::string space_id = it->second->space_id;
  if (page_detach_hook_) {
    page_detach_hook_(safe_page_id);
  }
  const auto recipient = PageRecipient(safe_page_id);
  auto removed = std::move(it->second);
  pages_.erase(it);
  egress_guard_.ClearPage(space_id, safe_page_id);
  UnmountPageView(removed.get(), /*readopt=*/false, /*defer_destroy=*/false);
  removed->native_tab_wc = nullptr;
  removed->native_tab_observer.reset();
  removed.reset();
  SyncGlobalAiTabStates();

  base::DictValue evt;
  evt.Set("pageId", safe_page_id);
  evt.Set("spaceId", space_id);
  EmitEvent("page.closed", DictToJson(evt), recipient);
}

std::vector<NativeTabInfo> AgentSpaceManager::ListNativeTabs() const {
  std::vector<NativeTabInfo> tabs;
  if (!GlobalNativeTabHostHooks().list_native_tabs || !owner_profile_) {
    return tabs;
  }
  tabs = GlobalNativeTabHostHooks().list_native_tabs.Run(
      owner_profile_->GetOriginalProfile());
  for (auto& tab : tabs) {
    if (auto pid = FindPageIdByWebContents(tab.web_contents.get());
        pid.has_value()) {
      tab.ai_controlled = true;
      tab.page_id = *pid;
      if (auto pit = pages_.find(*pid); pit != pages_.end()) {
        tab.space_id = pit->second->space_id;
        tab.assigned_agent_id = pit->second->assigned_agent_id;
        tab.assigned_agent_name = pit->second->assigned_agent_name;
        tab.persistent_open = pit->second->persistent_open;
        tab.auto_claim = pit->second->auto_claim;
        tab.locked_domain = pit->second->locked_domain;
        tab.allowed_domains = pit->second->allowed_domains;
        for (const auto& [rid, req] : pending_navigations_) {
          if (req.page_id == *pid) {
            ++tab.pending_nav_count;
          }
        }
      }
      tab.ai_state = GetWebContentsAiState(tab.web_contents.get());
    } else if (IsUrlPersistentlyGranted(tab.url)) {
      tab.persistent_open = true;
    }
  }
  return tabs;
}

std::vector<NativeTabInfo> AgentSpaceManager::ListNativeTabsForCaller(
    const std::string& caller_agent_id,
    bool is_host) const {
  auto all = ListNativeTabs();
  if (is_host) {
    return all;
  }
  std::vector<NativeTabInfo> filtered;
  for (auto& tab : all) {
    if (!tab.ai_controlled) {
      // Never expose non-AI personal tabs to AI agents unless persistently granted.
      if (tab.persistent_open) {
        filtered.push_back(std::move(tab));
      }
      continue;
    }
    if (!tab.assigned_agent_id.empty() &&
        tab.assigned_agent_id != caller_agent_id) {
      // Strictly hide tabs exclusively assigned to another AI agent!
      continue;
    }
    filtered.push_back(std::move(tab));
  }
  return filtered;
}

content::WebContents* AgentSpaceManager::GetActiveNativeTab() const {
  if (!GlobalNativeTabHostHooks().get_active_native_tab || !owner_profile_) {
    return nullptr;
  }
  return GlobalNativeTabHostHooks().get_active_native_tab.Run(
      owner_profile_->GetOriginalProfile());
}

bool AgentSpaceManager::FocusNativeTabByIndex(int tab_index) {
  if (!GlobalNativeTabHostHooks().focus_native_tab) {
    return false;
  }
  for (const auto& tab : ListNativeTabs()) {
    if (tab.tab_index == tab_index && tab.web_contents) {
      return GlobalNativeTabHostHooks().focus_native_tab.Run(
          tab.web_contents.get());
    }
  }
  return false;
}

bool AgentSpaceManager::FocusNativeTabByPageId(const std::string& page_id) {
  if (!GlobalNativeTabHostHooks().focus_native_tab) {
    return false;
  }
  auto it = pages_.find(page_id);
  if (it == pages_.end() || !it->second->native_tab_wc) {
    return false;
  }
  return GlobalNativeTabHostHooks().focus_native_tab.Run(
      it->second->native_tab_wc.get());
}

bool AgentSpaceManager::FocusNextAiNativeTab() {
  if (!GlobalNativeTabHostHooks().focus_native_tab) {
    return false;
  }
  std::vector<content::WebContents*> ai_tabs;
  for (const auto& [id, page] : pages_) {
    if (page->native_tab_wc) {
      ai_tabs.push_back(page->native_tab_wc.get());
    }
  }
  if (ai_tabs.empty()) {
    return false;
  }
  content::WebContents* target =
      ai_tabs[next_focus_ai_cursor_++ % ai_tabs.size()];
  return GlobalNativeTabHostHooks().focus_native_tab.Run(target);
}

void AgentSpaceManager::SyncGlobalAiTabStates() {
  auto& reg = GlobalAiTabBadgeRegistry();
  reg.clear();
  for (const auto& [id, page] : pages_) {
    content::WebContents* wc = page->effective_web_contents();
    if (!wc) {
      continue;
    }
    TabAiBadge badge;
    badge.state = TabAiState::kRunning;
    if (auto sit = spaces_.find(page->space_id);
        sit != spaces_.end() &&
        sit->second->control_state == ControlState::kUserActive) {
      badge.state = TabAiState::kPaused;
    }
    badge.agent_id = page->assigned_agent_id;
    badge.agent_name = page->assigned_agent_name;
    badge.persistent_open = page->persistent_open;
    for (const auto& [rid, req] : pending_navigations_) {
      if (req.page_id == id) {
        badge.has_pending_nav = true;
        break;
      }
    }
    reg[wc] = std::move(badge);
  }
  GlobalAiTabGeneration().fetch_add(1, std::memory_order_relaxed);
}

void AgentSpaceManager::RefreshAgentStates() {
  for (auto& [aid, agent] : agents_) {
    size_t count = 0;
    for (const auto& [pid, page] : pages_) {
      if (page->assigned_agent_id == aid) {
        ++count;
      }
    }
    agent.assigned_page_count = count;
    agent.state = count > 0 ? "assigned" : "waiting";
  }
}

void AgentSpaceManager::EnsurePrivacyShieldIncognitoEnabled() {
  if (!owner_profile_) {
    return;
  }
  Profile* original = owner_profile_->GetOriginalProfile();
  auto* registry = extensions::ExtensionRegistry::Get(original);
  auto* prefs = extensions::ExtensionPrefs::Get(original);
  auto* registrar = extensions::ExtensionRegistrar::Get(original);
  if (!registry || !prefs) {
    return;
  }

  std::vector<std::string> to_enable;
  for (const auto& ext : registry->enabled_extensions()) {
    if (!ext) continue;
    const auto loc = ext->location();
    if (loc != extensions::mojom::ManifestLocation::kCommandLine &&
        loc != extensions::mojom::ManifestLocation::kUnpacked) {
      continue;
    }
    const std::string ext_path = ext->path().AsUTF8Unsafe();
    if (ext_path.find("privacy-shield/extension") == std::string::npos &&
        ext_path.find("privacy-shield\\extension") == std::string::npos) {
      continue;
    }
    if (!prefs->IsIncognitoEnabled(ext->id())) {
      to_enable.push_back(ext->id());
    }
  }

  for (const auto& ext_id : to_enable) {
    if (registrar) {
      // Toggle disabled -> enable in-memory so Chromium re-activates the
      // already-loaded --load-extension with incognito_enabled=true without
      // invoking UnpackedInstaller (which fails when developer mode is off).
      registrar->DisableExtension(
          ext_id, {extensions::disable_reason::DISABLE_USER_ACTION});
      prefs->SetIsIncognitoEnabled(ext_id, true);
      registrar->EnableExtension(ext_id);
    } else {
      prefs->SetIsIncognitoEnabled(ext_id, true);
    }
  }
}

Profile* AgentSpaceManager::GetProfileForSpace(
    const std::string& space_id) const {
  auto it = spaces_.find(space_id);
  if (it == spaces_.end() || !it->second) {
    return nullptr;
  }
  return it->second->effective_profile.get();
}

void AgentSpaceManager::LoadPersistentGrants() {
  if (!grants_io_task_runner_) {
    return;
  }
  base::FilePath path = ResolvePersistentGrantsPath();
  grants_io_task_runner_->PostTaskAndReplyWithResult(
      FROM_HERE,
      base::BindOnce(
          [](base::FilePath grants_path) -> PersistentGrantsData {
            PersistentGrantsData data;
            std::string raw;
            if (!base::ReadFileToString(grants_path, &raw)) {
              return data;
            }
            auto parsed = base::JSONReader::ReadDict(raw, base::JSON_PARSE_RFC);
            if (!parsed.has_value()) {
              return data;
            }
            if (const base::ListValue* doms =
                    parsed->FindList("persistentDomains")) {
              for (const auto& v : *doms) {
                if (v.is_string() && !v.GetString().empty()) {
                  data.persistent_domains.push_back(v.GetString());
                }
              }
            }
            if (const base::ListValue* doms =
                    parsed->FindList("globalAllowedDomains")) {
              for (const auto& v : *doms) {
                if (v.is_string() && !v.GetString().empty()) {
                  data.global_allowed_domains.push_back(v.GetString());
                }
              }
            }
            return data;
          },
          std::move(path)),
      base::BindOnce(&AgentSpaceManager::OnPersistentGrantsLoaded,
                     weak_factory_.GetWeakPtr()));
}

void AgentSpaceManager::OnPersistentGrantsLoaded(PersistentGrantsData data) {
  for (const auto& d : data.persistent_domains) {
    if (!d.empty() &&
        std::find(persistent_granted_domains_.begin(),
                  persistent_granted_domains_.end(),
                  d) == persistent_granted_domains_.end()) {
      persistent_granted_domains_.push_back(d);
    }
  }
  if (!global_allowed_domains_dirty_) {
    for (const auto& d : data.global_allowed_domains) {
      const std::string norm = NormalizeAllowedDomain(d);
      if (!norm.empty() &&
          std::find(global_allowed_domains_.begin(),
                    global_allowed_domains_.end(),
                    norm) == global_allowed_domains_.end()) {
        global_allowed_domains_.push_back(norm);
      }
    }
  }
}

void AgentSpaceManager::SavePersistentGrants() const {
  if (!grants_io_task_runner_) {
    return;
  }
  base::FilePath path = ResolvePersistentGrantsPath();
  base::DictValue root;
  root.Set("version", 1);
  base::ListValue doms;
  for (const auto& d : persistent_granted_domains_) {
    doms.Append(d);
  }
  root.Set("persistentDomains", std::move(doms));
  base::ListValue global_doms;
  for (const auto& d : global_allowed_domains_) {
    global_doms.Append(d);
  }
  root.Set("globalAllowedDomains", std::move(global_doms));
  auto serialized =
      base::WriteJsonWithOptions(root, base::OPTIONS_PRETTY_PRINT);
  if (!serialized.has_value()) {
    return;
  }
  grants_io_task_runner_->PostTask(
      FROM_HERE,
      base::BindOnce(
          [](base::FilePath grants_path, std::string payload) {
            base::CreateDirectory(grants_path.DirName());
            base::FilePath tmp_path =
                grants_path.AddExtension(FILE_PATH_LITERAL("tmp"));
            if (base::WriteFile(tmp_path, payload)) {
              base::File::Error replace_err = base::File::FILE_OK;
              if (!base::ReplaceFile(tmp_path, grants_path, &replace_err)) {
                base::DeleteFile(tmp_path);
                base::WriteFile(grants_path, payload);
              }
            }
          },
          std::move(path), std::move(*serialized)));
}

// static
std::string AgentSpaceManager::NormalizeAllowedDomain(
    const std::string& input) {
  return core::NormalizeAllowedDomain(input);
}

std::vector<std::string> AgentSpaceManager::GetGlobalAllowedDomains() const {
  return global_allowed_domains_;
}

KernelOpResult AgentSpaceManager::AddGlobalAllowedDomain(
    const std::string& domain,
    std::string* out_normalized,
    bool* out_was_added) {
  if (out_was_added) {
    *out_was_added = false;
  }
  const std::string norm = NormalizeAllowedDomain(domain);
  if (out_normalized) {
    *out_normalized = norm;
  }
  if (norm.empty()) {
    return KernelOpResult::Error(
        "ERR_INVALID_PARAMS",
        "domain must be a valid host or http(s)/ws(s) URL");
  }
  if (std::find(global_allowed_domains_.begin(),
                global_allowed_domains_.end(),
                norm) == global_allowed_domains_.end()) {
    global_allowed_domains_.push_back(norm);
    global_allowed_domains_dirty_ = true;
    if (out_was_added) {
      *out_was_added = true;
    }
    SavePersistentGrants();
  }
  return KernelOpResult::Ok();
}

KernelOpResult AgentSpaceManager::RemoveGlobalAllowedDomain(
    const std::string& domain,
    bool* out_removed) {
  if (out_removed) {
    *out_removed = false;
  }
  const std::string norm = NormalizeAllowedDomain(domain);
  if (norm.empty()) {
    return KernelOpResult::Error(
        "ERR_INVALID_PARAMS",
        "domain must be a valid host or http(s)/ws(s) URL");
  }
  auto it = std::find(global_allowed_domains_.begin(),
                      global_allowed_domains_.end(), norm);
  if (it != global_allowed_domains_.end()) {
    global_allowed_domains_.erase(it);
    global_allowed_domains_dirty_ = true;
    if (out_removed) {
      *out_removed = true;
    }
    SavePersistentGrants();
  }
  return KernelOpResult::Ok();
}

KernelOpResult AgentSpaceManager::SetGlobalAllowedDomains(
    const std::vector<std::string>& domains) {
  std::vector<std::string> next;
  next.reserve(domains.size());
  for (const auto& d : domains) {
    const std::string norm = NormalizeAllowedDomain(d);
    if (norm.empty()) {
      return KernelOpResult::Error(
          "ERR_INVALID_PARAMS",
          "domains must be valid hosts or http(s)/ws(s) URLs; invalid entry: " +
              d);
    }
    if (std::find(next.begin(), next.end(), norm) == next.end()) {
      next.push_back(norm);
    }
  }
  global_allowed_domains_ = std::move(next);
  global_allowed_domains_dirty_ = true;
  SavePersistentGrants();
  return KernelOpResult::Ok();
}

bool AgentSpaceManager::IsUrlPersistentlyGranted(const std::string& url) const {
  std::string dom =
      core::ExtractRegistrableDomain(core::ExtractUrlHost(url));
  if (dom.empty()) {
    return false;
  }
  return std::find(persistent_granted_domains_.begin(),
                   persistent_granted_domains_.end(),
                   dom) != persistent_granted_domains_.end();
}

AgentSessionInfo AgentSpaceManager::RegisterAgent(
    const std::string& agent_name,
    const std::string& client_type,
    uint64_t connection_id,
    int32_t peer_pid,
    int64_t lease_ttl_ms,
    const std::string& preferred_agent_id) {
  const int64_t now_ms = CurrentEpochMs();
  if (connection_id != 0) {
    for (auto& [aid, existing] : agents_) {
      if (existing.connection_id == connection_id) {
        if (!agent_name.empty()) {
          existing.agent_name = agent_name;
          for (auto& [pid, page] : pages_) {
            if (page->assigned_agent_id == aid) {
              page->assigned_agent_name = agent_name;
            }
          }
        }
        if (!client_type.empty()) existing.client_type = client_type;
        if (peer_pid > 0) existing.peer_pid = peer_pid;
        existing.lease_ttl_ms = std::clamp<int64_t>(lease_ttl_ms, 1000, 3600000);
        existing.last_heartbeat_ms = now_ms;
        RefreshAgentStates();
        SyncGlobalAiTabStates();
        return existing;
      }
    }
  }
  std::string aid = preferred_agent_id;
  while (aid.empty() || agents_.contains(aid)) {
    aid = "ag_" + std::to_string(next_agent_seq_++);
  }
  AgentSessionInfo info;
  info.agent_id = aid;
  info.agent_name = agent_name.empty() ? aid : agent_name;
  info.client_type = client_type.empty() ? "mcp" : client_type;
  info.connection_id = connection_id;
  info.peer_pid = peer_pid;
  info.lease_ttl_ms = std::clamp<int64_t>(lease_ttl_ms, 1000, 3600000);
  info.connected_at_ms = now_ms;
  info.last_heartbeat_ms = now_ms;
  info.state = "waiting";
  agents_.emplace(aid, info);
  RefreshAgentStates();

  base::DictValue evt;
  evt.Set("agentId", info.agent_id);
  evt.Set("agentName", info.agent_name);
  evt.Set("state", info.state);
  EmitEvent("agent.updated", DictToJson(evt));
  return agents_.at(aid);
}

KernelOpResult AgentSpaceManager::HeartbeatAgent(
    const std::string& agent_id,
    AgentSessionInfo* out_session) {
  auto it = agents_.find(agent_id);
  if (it == agents_.end()) {
    return KernelOpResult::Error("ERR_AGENT_NOT_FOUND",
                                 "Agent session not found");
  }
  it->second.last_heartbeat_ms = CurrentEpochMs();
  RefreshAgentStates();
  if (out_session) {
    *out_session = it->second;
  }
  return KernelOpResult::Ok();
}

KernelOpResult AgentSpaceManager::UnregisterAgent(
    const std::string& agent_id,
    std::vector<std::string>* released_pages) {
  auto it = agents_.find(agent_id);
  if (it == agents_.end()) {
    return KernelOpResult::Error("ERR_AGENT_NOT_FOUND",
                                 "Agent session not found");
  }
  for (auto& [pid, page] : pages_) {
    if (page->assigned_agent_id == agent_id) {
      if (page_detach_hook_) page_detach_hook_(pid);
      page->released = true;
      page->assigned_agent_id.clear();
      page->assigned_agent_name.clear();
      if (released_pages) {
        released_pages->push_back(pid);
      }
      base::DictValue evt;
      evt.Set("agentId", agent_id);
      evt.Set("pageId", pid);
      evt.Set("reason", "agent_exited");
      EmitEvent("agent.leaseReleased", DictToJson(evt), it->second.connection_id);
    }
  }
  for (auto nit = pending_navigations_.begin();
       nit != pending_navigations_.end();) {
    if (nit->second.agent_id == agent_id) {
      nit = pending_navigations_.erase(nit);
    } else {
      ++nit;
    }
  }
  agents_.erase(it);
  RefreshAgentStates();
  SyncGlobalAiTabStates();
  return KernelOpResult::Ok();
}

void AgentSpaceManager::OnConnectionDisconnected(uint64_t connection_id) {
  if (connection_id == 0) {
    return;
  }
  std::string target_aid;
  for (const auto& [aid, sess] : agents_) {
    if (sess.connection_id == connection_id) {
      target_aid = aid;
      break;
    }
  }
  if (!target_aid.empty()) {
    UnregisterAgent(target_aid, nullptr);
  }
}

void AgentSpaceManager::SweepExpiredAgents() {
  const int64_t now_ms = CurrentEpochMs();
  std::vector<std::string> expired;
  for (const auto& [aid, sess] : agents_) {
    bool is_dead = (now_ms - sess.last_heartbeat_ms) > sess.lease_ttl_ms;
    if (!is_dead && sess.peer_pid > 1) {
#if defined(__linux__)
      if (::kill(static_cast<pid_t>(sess.peer_pid), 0) == -1 &&
          errno == ESRCH) {
        is_dead = true;
      }
#endif
    }
    if (is_dead) {
      expired.push_back(aid);
    }
  }
  for (const auto& aid : expired) {
    UnregisterAgent(aid, nullptr);
  }
}

std::optional<AgentSessionInfo> AgentSpaceManager::FindAgentByConnection(
    uint64_t connection_id) const {
  if (connection_id == 0) {
    return std::nullopt;
  }
  for (const auto& [aid, sess] : agents_) {
    if (sess.connection_id == connection_id) {
      return sess;
    }
  }
  return std::nullopt;
}

std::vector<AgentSessionInfo> AgentSpaceManager::ListAgents() const {
  std::vector<AgentSessionInfo> out;
  out.reserve(agents_.size());
  for (const auto& [aid, sess] : agents_) {
    out.push_back(sess);
  }
  return out;
}

KernelOpResult AgentSpaceManager::AssignPage(
    const std::string& page_id,
    const std::string& agent_id,
    std::optional<bool> persistent_open,
    std::optional<bool> auto_claim,
    const std::vector<std::string>& extra_allowed_domains,
    PageSnapshot* out_page) {
  auto pit = pages_.find(page_id);
  if (pit == pages_.end()) {
    return KernelOpResult::Error("ERR_PAGE_NOT_FOUND", "Page not found");
  }
  auto ait = agents_.find(agent_id);
  if (ait == agents_.end()) {
    return KernelOpResult::Error("ERR_AGENT_NOT_FOUND",
                                 "Target agent not found in Waiting Room");
  }
  if (pit->second->assigned_agent_id != agent_id) {
    const auto old = PageRecipient(page_id);
    if (page_detach_hook_) page_detach_hook_(page_id);
    if (old && *old) {
      base::DictValue released;
      released.Set("pageId", page_id);
      released.Set("reason", "reassigned");
      EmitEvent("agent.leaseReleased", DictToJson(released), old);
    }
  }
  pit->second->assigned_agent_id = ait->second.agent_id;
  pit->second->assigned_agent_name = ait->second.agent_name;
  if (pit->second->locked_domain.empty()) {
    pit->second->locked_domain = core::ExtractRegistrableDomain(
        core::ExtractUrlHost(GetPageUrl(page_id)));
  }
  if (persistent_open.has_value()) {
    pit->second->persistent_open = *persistent_open;
  }
  if (auto_claim.has_value()) {
    pit->second->auto_claim = *auto_claim;
  }
  for (const auto& dom : extra_allowed_domains) {
    std::string norm = core::ExtractRegistrableDomain(dom);
    if (!norm.empty() &&
        std::find(pit->second->allowed_domains.begin(),
                  pit->second->allowed_domains.end(),
                  norm) == pit->second->allowed_domains.end()) {
      pit->second->allowed_domains.push_back(norm);
    }
  }
  RefreshAgentStates();
  SyncGlobalAiTabStates();
  if (out_page) {
    *out_page = BuildPageSnapshot(*pit->second);
  }
  base::DictValue evt;
  evt.Set("event", "page_assigned");
  evt.Set("pageId", page_id);
  evt.Set("agentId", ait->second.agent_id);
  evt.Set("agentName", ait->second.agent_name);
  EmitEvent("agent.updated", DictToJson(evt));
  return KernelOpResult::Ok();
}

KernelOpResult AgentSpaceManager::AssignNativeTab(
    content::WebContents* web_contents,
    const std::string& agent_id,
    std::optional<bool> persistent_open,
    std::optional<bool> auto_claim,
    const std::vector<std::string>& extra_allowed_domains,
    PageSnapshot* out_page) {
  PageSnapshot attached;
  auto st = AttachNativeTab("", web_contents, &attached, /*from_host=*/true);
  if (!st.ok) {
    return st;
  }
  return AssignPage(attached.page_id, agent_id, persistent_open, auto_claim,
                    extra_allowed_domains, out_page);
}

KernelOpResult AgentSpaceManager::ReleasePage(
    const std::string& page_id,
    const std::string& caller_agent_id,
    bool is_host,
    std::optional<bool> keep_persistent,
    PageSnapshot* out_page) {
  auto pit = pages_.find(page_id);
  if (pit == pages_.end()) {
    return KernelOpResult::Error("ERR_PAGE_NOT_FOUND", "Page not found");
  }
  if (!is_host && !pit->second->assigned_agent_id.empty() &&
      pit->second->assigned_agent_id != caller_agent_id) {
    return KernelOpResult::Error(
        "ERR_PAGE_LOCKED_BY_OTHER_AGENT",
        "Cannot release a page exclusively leased by another AI agent");
  }
  const auto previous = PageRecipient(page_id);
  if (page_detach_hook_) page_detach_hook_(page_id);
  pit->second->released = true;
  pit->second->assigned_agent_id.clear();
  pit->second->assigned_agent_name.clear();
  if (is_host && keep_persistent.has_value()) {
    pit->second->persistent_open = *keep_persistent;
  }
  for (auto nit = pending_navigations_.begin();
       nit != pending_navigations_.end();) {
    if (nit->second.page_id == page_id) {
      nit = pending_navigations_.erase(nit);
    } else {
      ++nit;
    }
  }
  RefreshAgentStates();
  SyncGlobalAiTabStates();
  if (out_page) {
    *out_page = BuildPageSnapshot(*pit->second);
  }
  base::DictValue evt;
  evt.Set("pageId", page_id);
  evt.Set("reason", is_host ? "host_reclaimed" : "agent_released");
  EmitEvent("agent.leaseReleased", DictToJson(evt), previous);
  return KernelOpResult::Ok();
}

KernelOpResult AgentSpaceManager::SetPagePersistent(
    const std::string& page_id,
    bool persistent_open,
    bool auto_claim,
    const std::vector<std::string>& extra_allowed_domains,
    PageSnapshot* out_page) {
  auto pit = pages_.find(page_id);
  if (pit == pages_.end()) {
    return KernelOpResult::Error("ERR_PAGE_NOT_FOUND", "Page not found");
  }
  pit->second->persistent_open = persistent_open;
  pit->second->auto_claim = auto_claim;
  for (const auto& dom : extra_allowed_domains) {
    std::string norm = core::ExtractRegistrableDomain(dom);
    if (!norm.empty() &&
        std::find(pit->second->allowed_domains.begin(),
                  pit->second->allowed_domains.end(),
                  norm) == pit->second->allowed_domains.end()) {
      pit->second->allowed_domains.push_back(norm);
    }
  }
  std::string dom = !pit->second->locked_domain.empty()
                        ? pit->second->locked_domain
                        : core::ExtractRegistrableDomain(
                              core::ExtractUrlHost(GetPageUrl(page_id)));
  if (!dom.empty()) {
    auto it = std::find(persistent_granted_domains_.begin(),
                        persistent_granted_domains_.end(), dom);
    if (persistent_open && it == persistent_granted_domains_.end()) {
      persistent_granted_domains_.push_back(dom);
      SavePersistentGrants();
    } else if (!persistent_open && it != persistent_granted_domains_.end()) {
      persistent_granted_domains_.erase(it);
      SavePersistentGrants();
    }
  }
  SyncGlobalAiTabStates();
  if (out_page) {
    *out_page = BuildPageSnapshot(*pit->second);
  }
  return KernelOpResult::Ok();
}

KernelOpResult AgentSpaceManager::SetNativeTabPersistent(
    content::WebContents* web_contents,
    bool persistent_open,
    bool auto_claim,
    const std::vector<std::string>& extra_allowed_domains,
    PageSnapshot* out_page) {
  PageSnapshot attached;
  auto st = AttachNativeTab("", web_contents, &attached, /*from_host=*/true);
  if (!st.ok) {
    return st;
  }
  return SetPagePersistent(attached.page_id, persistent_open, auto_claim,
                           extra_allowed_domains, out_page);
}

KernelOpResult AgentSpaceManager::ClaimPage(
    const std::string& agent_id,
    const std::optional<std::string>& preferred_page_id,
    PageSnapshot* out_page,
    bool* out_assigned) {
  if (out_assigned) *out_assigned = false;
  auto ait = agents_.find(agent_id);
  if (ait == agents_.end()) {
    return KernelOpResult::Error("ERR_AGENT_NOT_FOUND",
                                 "Agent must register before claiming a page");
  }
  if (preferred_page_id.has_value() && !preferred_page_id->empty()) {
    auto pit = pages_.find(*preferred_page_id);
    if (pit == pages_.end()) {
      return KernelOpResult::Error("ERR_PAGE_NOT_FOUND", "Page not found");
    }
    if (!pit->second->assigned_agent_id.empty() &&
        pit->second->assigned_agent_id != agent_id) {
      return KernelOpResult::Error(
          "ERR_PAGE_LOCKED_BY_OTHER_AGENT",
          "Page is exclusively assigned to another AI agent");
    }
    if (pit->second->assigned_agent_id == agent_id) {
      if (out_page) *out_page = BuildPageSnapshot(*pit->second);
      if (out_assigned) *out_assigned = true;
      return KernelOpResult::Ok();
    }
    if (!pit->second->persistent_open || !pit->second->auto_claim) {
      return KernelOpResult::Error(
          "ERR_HOST_ASSIGNMENT_REQUIRED",
          "Page is not persistent/auto-claim; wait for host assignment");
    }
    pit->second->assigned_agent_id = ait->second.agent_id;
    pit->second->assigned_agent_name = ait->second.agent_name;
    RefreshAgentStates();
    SyncGlobalAiTabStates();
    if (out_page) *out_page = BuildPageSnapshot(*pit->second);
    if (out_assigned) *out_assigned = true;
    return KernelOpResult::Ok();
  }
  for (auto& [pid, page] : pages_) {
    if (page->assigned_agent_id == agent_id) {
      if (out_page) *out_page = BuildPageSnapshot(*page);
      if (out_assigned) *out_assigned = true;
      return KernelOpResult::Ok();
    }
  }
  for (auto& [pid, page] : pages_) {
    if (page->assigned_agent_id.empty() && page->persistent_open &&
        page->auto_claim) {
      page->assigned_agent_id = ait->second.agent_id;
      page->assigned_agent_name = ait->second.agent_name;
      RefreshAgentStates();
      SyncGlobalAiTabStates();
      if (out_page) *out_page = BuildPageSnapshot(*page);
      if (out_assigned) *out_assigned = true;
      return KernelOpResult::Ok();
    }
  }
  return KernelOpResult::Ok();
}

KernelOpResult AgentSpaceManager::CheckCrossDomainNavigation(
    const std::string& page_id,
    const std::string& caller_agent_id,
    bool is_host,
    const std::string& target_url,
    PendingNavApprovalInfo* out_pending) {
  auto pit = pages_.find(page_id);
  if (pit == pages_.end()) {
    return KernelOpResult::Error("ERR_TARGET_OUT_OF_SCOPE",
                                 "Target is not an Agent-owned page");
  }
  // USER_ACTIVE: the human owns the page, so every navigation (including
  // renderer-initiated SSO redirects without a user gesture) is natural and
  // must neither be blocked nor queued for host approval.
  if (IsPageInUserActiveSpace(page_id)) {
    return KernelOpResult::Ok();
  }
  if (is_host || target_url.empty()) {
    return KernelOpResult::Ok();
  }
  const std::string cur_url = GetPageUrl(page_id);
  const std::string current_ref =
      !cur_url.empty() && cur_url != "about:blank"
          ? cur_url
          : (!pit->second->locked_domain.empty()
                 ? ("https://" + pit->second->locked_domain)
                 : "");
  if (core::IsSameSiteOrSubdomain(current_ref, target_url,
                                  pit->second->allowed_domains) ||
      core::IsSameSiteOrSubdomain(current_ref, target_url,
                                  global_allowed_domains_)) {
    return KernelOpResult::Ok();
  }

  const std::string from_domain =
      !pit->second->locked_domain.empty()
          ? pit->second->locked_domain
          : core::ExtractRegistrableDomain(core::ExtractUrlHost(cur_url));
  const std::string target_domain =
      core::ExtractRegistrableDomain(core::ExtractUrlHost(target_url));

  PendingNavApprovalInfo req;
  req.request_id = "nav_" + std::to_string(next_nav_req_seq_++);
  req.page_id = page_id;
  req.agent_id = !caller_agent_id.empty() ? caller_agent_id
                                          : pit->second->assigned_agent_id;
  if (auto ait = agents_.find(req.agent_id); ait != agents_.end()) {
    req.agent_name = ait->second.agent_name;
  } else {
    req.agent_name = pit->second->assigned_agent_name;
  }
  req.from_url = cur_url;
  req.from_domain = from_domain;
  req.target_url = target_url;
  req.target_domain = target_domain;
  req.created_at_ms = CurrentEpochMs();
  pending_navigations_.emplace(req.request_id, req);
  SyncGlobalAiTabStates();

  base::DictValue evt;
  evt.Set("requestId", req.request_id);
  evt.Set("pageId", req.page_id);
  evt.Set("agentId", req.agent_id);
  evt.Set("agentName", req.agent_name);
  evt.Set("fromDomain", req.from_domain);
  evt.Set("targetDomain", req.target_domain);
  evt.Set("targetUrl", req.target_url);
  EmitEvent("navigation.approvalRequired", DictToJson(evt));

  if (out_pending) {
    *out_pending = req;
  }
  return KernelOpResult::Error(
      "ERR_CROSS_DOMAIN_REQUIRES_HOST_APPROVAL",
      "Cross-domain navigation from " + from_domain + " to " + target_domain +
          " requires host approval (requestId=" + req.request_id + ")");
}

std::vector<PendingNavApprovalInfo> AgentSpaceManager::ListPendingNavigations(
    const std::optional<std::string>& page_id) const {
  std::vector<PendingNavApprovalInfo> out;
  for (const auto& [rid, req] : pending_navigations_) {
    if (!page_id.has_value() || req.page_id == *page_id) {
      out.push_back(req);
    }
  }
  return out;
}

KernelOpResult AgentSpaceManager::ResolveNavigationApproval(
    const std::string& request_id,
    const std::string& decision,
    bool execute_now,
    PendingNavApprovalInfo* out_resolved,
    bool persist_global) {
  auto it = pending_navigations_.find(request_id);
  if (it == pending_navigations_.end()) {
    return KernelOpResult::Error("ERR_INVALID_PARAMS",
                                 "Pending navigation request not found");
  }
  if (decision != "allow_once" && decision != "allow_domain" &&
      decision != "deny") {
    return KernelOpResult::Error(
        "ERR_INVALID_PARAMS",
        "decision must be allow_once, allow_domain, or deny");
  }
  PendingNavApprovalInfo req = it->second;
  // Erase before invoking LoadURLWithParams to avoid iterator invalidation /
  // UAF if navigation synchronously destroys the page or mutates the map.
  pending_navigations_.erase(it);
  if (decision == "allow_once" || decision == "allow_domain") {
    if (auto pit = pages_.find(req.page_id); pit != pages_.end()) {
      if (!req.target_domain.empty() &&
          std::find(pit->second->allowed_domains.begin(),
                    pit->second->allowed_domains.end(),
                    req.target_domain) == pit->second->allowed_domains.end()) {
        pit->second->allowed_domains.push_back(req.target_domain);
      }
      if (decision == "allow_once") {
        pit->second->locked_domain = req.target_domain;
      }
      if (execute_now) {
        if (pit->second->discarded) {
          EnsurePageAwake(req.page_id);
        }
        NotePageActivity(req.page_id);
        if (content::WebContents* wc = pit->second->effective_web_contents()) {
          content::NavigationController::LoadURLParams load_params(
              GURL(req.target_url));
          wc->GetController().LoadURLWithParams(load_params);
        }
      }
    }
    // allow_domain + persist_global: remember the target domain for every
    // Agent page (not only this one) and write it to ai-page-grants.json.
    if (decision == "allow_domain" && persist_global &&
        !req.target_domain.empty()) {
      const std::string norm = NormalizeAllowedDomain(req.target_domain);
      if (!norm.empty() &&
          std::find(global_allowed_domains_.begin(),
                    global_allowed_domains_.end(),
                    norm) == global_allowed_domains_.end()) {
        global_allowed_domains_.push_back(norm);
        SavePersistentGrants();
      }
    }
  }
  SyncGlobalAiTabStates();

  base::DictValue evt;
  evt.Set("requestId", req.request_id);
  evt.Set("pageId", req.page_id);
  evt.Set("decision", decision);
  EmitEvent("navigation.approvalResolved", DictToJson(evt));

  if (out_resolved) {
    *out_resolved = std::move(req);
  }
  return KernelOpResult::Ok();
}

bool AgentSpaceManager::IsAgentOwnedWebContents(
    const content::WebContents* web_contents) const {
  return FindPageIdByWebContents(web_contents).has_value();
}

content::WebContents* AgentSpaceManager::GetWebContentsByPageId(
    const std::string& page_id) const {
  auto it = pages_.find(page_id);
  if (it == pages_.end()) {
    return nullptr;
  }
  return it->second->effective_web_contents();
}

std::optional<std::string> AgentSpaceManager::FindPageIdByWebContents(
    const content::WebContents* web_contents) const {
  if (!web_contents) {
    return std::nullopt;
  }
  for (const auto& [id, page] : pages_) {
    if (page->effective_web_contents() == web_contents) {
      return id;
    }
  }
  return std::nullopt;
}

std::optional<std::string> AgentSpaceManager::GetSpaceIdForPage(
    const std::string& page_id) const {
  auto it = pages_.find(page_id);
  if (it == pages_.end()) {
    return std::nullopt;
  }
  return it->second->space_id;
}

std::string AgentSpaceManager::GetPageUrl(const std::string& page_id) const {
  auto it = pages_.find(page_id);
  if (it == pages_.end()) {
    return "";
  }
  if (content::WebContents* wc = it->second->effective_web_contents()) {
    const GURL& current = wc->GetVisibleURL();
    return current.is_valid() ? current.spec() : "";
  }
  if (it->second->discarded && !it->second->saved_url.empty()) {
    return it->second->saved_url;
  }
  // No live WebContents: fall back to the last committed URL mirrored while
  // the human was in control (empty when nothing was ever committed).
  return it->second->url;
}

bool AgentSpaceManager::IsPasswordInputFocused(
    const std::string& page_id) const {
  auto it = pages_.find(page_id);
  if (it == pages_.end() || !it->second->effective_web_contents()) {
    return false;
  }
  auto* impl = static_cast<content::WebContentsImpl*>(
      it->second->effective_web_contents());
  content::TextInputManager* tim = impl ? impl->GetTextInputManager() : nullptr;
  if (!tim) {
    return false;
  }
  const ::ui::mojom::TextInputState* state = tim->GetTextInputState();
  return state && state->type == ::ui::TEXT_INPUT_TYPE_PASSWORD;
}

PageSnapshot AgentSpaceManager::BuildPageSnapshot(
    const AgentPageRecord& page) const {
  PageSnapshot snap;
  snap.page_id = page.page_id;
  snap.space_id = page.space_id;
  snap.viewport = page.viewport;
  snap.view_attached = page.view_attached;
  snap.view_mounted = page.view_window != nullptr;
  snap.mount_count = page.mount_count;
  snap.assigned_agent_id = page.assigned_agent_id;
  snap.assigned_agent_name = page.assigned_agent_name;
  snap.persistent_open = page.persistent_open;
  snap.auto_claim = page.auto_claim;
  snap.locked_domain = page.locked_domain;
  snap.allowed_domains = page.allowed_domains;
  content::WebContents* wc = page.effective_web_contents();
  if (wc) {
    const GURL& current = wc->GetVisibleURL();
    snap.url = current.is_valid() ? current.spec() : "about:blank";
    snap.has_open_dialog = web_contents_delegate_->HasOpenDialog(wc);
  } else if (page.discarded && !page.saved_url.empty()) {
    // A discarded page keeps reporting the URL it will reload on wake.
    snap.url = page.saved_url;
  } else {
    snap.url = "about:blank";
  }
  return snap;
}

bool AgentSpaceManager::BuildOffscreenWebContents(AgentPageRecord* page,
                                                  const GURL& url) {
  auto sit = spaces_.find(page->space_id);
  if (sit == spaces_.end() || !sit->second->effective_profile) {
    return false;
  }
  const gfx::Size viewport = page->viewport;

  content::WebContents::CreateParams create_params(
      sit->second->effective_profile);

  std::unique_ptr<content::WebContents> web_contents =
      content::WebContents::Create(create_params);
  auto offscreen_host = std::make_unique<AgentOffscreenHost>(viewport);
  offscreen_host->AdoptWebContents(web_contents.get(), viewport);
  web_contents->Resize(gfx::Rect(viewport));
  web_contents->SetDelegate(web_contents_delegate_.get());
  AttachMinimalAgentTabHelpers(web_contents.get(), sit->second->auth_mode);

  content::NavigationController::LoadURLParams load_params(url);
  web_contents->GetController().LoadURLWithParams(load_params);
  if (web_contents->GetPrimaryMainFrame() &&
      web_contents->GetPrimaryMainFrame()->GetProcess()) {
    web_contents->GetPrimaryMainFrame()->GetProcess()->SetIsUsed();
  }

  page->feedback = std::make_unique<PageFeedbackObserver>(this, page->page_id, web_contents.get());
  page->web_contents = std::move(web_contents);
  page->offscreen_host = std::move(offscreen_host);
  return true;
}

bool AgentSpaceManager::EnsurePageAwake(const std::string& page_id) {
  auto it = pages_.find(page_id);
  if (it == pages_.end()) {
    return false;
  }
  AgentPageRecord* page = it->second.get();
  if (!page->discarded) {
    return true;
  }
  if (auto* tunnel = NetworkTunnelProvider::GetGlobalInstance();
      tunnel && !tunnel->CheckNetworkAllowedForSpace(page->space_id)) {
    return false;
  }
  // 防御性卸载：已丢弃页面不应存在挂载窗口。
  UnmountPageView(page, /*readopt=*/false, /*defer_destroy=*/false);
  // Native tabs are never discarded, so only owned offscreen pages get here.
  const std::string url_str =
      page->saved_url.empty() ? std::string("about:blank") : page->saved_url;
  if (!BuildOffscreenWebContents(page, GURL(url_str))) {
    return false;
  }
  page->discarded = false;
  page->last_activity_ms = MonotonicNowMs();
  SyncGlobalAiTabStates();
  LOG(INFO) << "[gador] woke discarded Agent page " << page_id
            << " (url=" << url_str << ")";
  return true;
}

void AgentSpaceManager::SweepIdlePages() {
  if (!lifecycle_config_.discard_enabled) {
    return;
  }
  const int64_t now_ms = MonotonicNowMs();
  std::unordered_set<std::string> pages_with_pending_nav;
  for (const auto& [rid, req] : pending_navigations_) {
    pages_with_pending_nav.insert(req.page_id);
  }

  std::vector<std::string> to_discard;
  for (const auto& [page_id, page] : pages_) {
    if (page->discarded || !page->web_contents) {
      continue;
    }
    if (pages_with_pending_nav.contains(page_id)) {
      continue;
    }
    content::WebContents* wc = page->web_contents.get();

    core::PageLifecycleInput input;
    input.now_ms = now_ms;
    input.last_activity_ms = page->last_activity_ms;
    input.idle_threshold_ms = lifecycle_config_.idle_threshold_ms;
    input.persistent_open = page->persistent_open;
    input.view_attached = page->view_attached;
    auto sit = spaces_.find(page->space_id);
    // Anything other than AGENT_RUNNING (human observing / human active)
    // protects the page; an unknown space protects it too.
    input.user_active =
        sit == spaces_.end() ||
        sit->second->control_state != ControlState::kAgentRunning;
    input.has_open_dialog = web_contents_delegate_->HasOpenDialog(wc);
    input.media_capturing = wc->IsBeingCaptured() || wc->IsCurrentlyAudible();
    input.native_tab = page->is_native_tab();
    input.discard_enabled = lifecycle_config_.discard_enabled;
    if (core::DecidePageLifecycle(input) !=
        core::PageLifecycleAction::kDiscard) {
      continue;
    }
    // In-flight control-plane work (e.g. an unfinished CDP call) must never be
    // interrupted by a discard.
    if (page_busy_query_hook_ && page_busy_query_hook_(page_id)) {
      continue;
    }
    to_discard.push_back(page_id);
  }

  bool discarded_any = false;
  for (const std::string& page_id : to_discard) {
    auto it = pages_.find(page_id);
    if (it == pages_.end() || it->second->discarded ||
        !it->second->web_contents) {
      continue;
    }
    DiscardPage(it->second.get());
    discarded_any = true;
  }
  if (discarded_any) {
    // The badge registry is keyed by raw WebContents pointers.
    SyncGlobalAiTabStates();
  }
}

void AgentSpaceManager::DiscardPage(AgentPageRecord* page) {
  content::WebContents* wc = page->web_contents.get();
  if (!wc || page->is_native_tab()) {
    return;
  }

  const GURL committed = wc->GetLastCommittedURL();
  if (committed.is_valid() && !committed.spec().empty()) {
    page->saved_url = committed.spec();
  }
  if (page->saved_url.empty()) {
    page->saved_url = "about:blank";
  }

  // Let the control plane fail its pending calls and detach the in-process
  // CDP session before the WebContents goes away.
  if (page_detach_hook_) {
    page_detach_hook_(page->page_id);
  }
  UnmountPageView(page, /*readopt=*/false, /*defer_destroy=*/false);
  web_contents_delegate_->ClearDialogsForWebContents(wc);
  wc->SetDelegate(nullptr);
  page->web_contents.reset();
  // Same teardown order as ~AgentPageRecord: the WebContents must be gone
  // before the offscreen WindowTreeHost so its native aura::Window detaches
  // cleanly before compositor teardown.
  if (page->offscreen_host) {
    if (base::SequencedTaskRunner::HasCurrentDefault()) {
      base::SequencedTaskRunner::GetCurrentDefault()->DeleteSoon(
          FROM_HERE, std::move(page->offscreen_host));
    } else {
      page->offscreen_host.reset();
    }
  }
  page->discarded = true;
  LOG(INFO) << "[gador] discarded idle Agent page " << page->page_id
            << " (url=" << page->saved_url << ")";
}

void AgentSpaceManager::EvaluateMemoryPressure() {
  if (mem_hard_limit_bytes_ <= 0) {
    return;  // budget disabled
  }
  // Reading /proc for a whole process tree can block, so it runs off the UI
  // thread and comes back on it before any pressure is notified.
  base::ThreadPool::PostTaskAndReplyWithResult(
      FROM_HERE, {base::MayBlock(), base::TaskPriority::BEST_EFFORT},
      base::BindOnce(&core::SumProcessTreePssBytes,
                     std::filesystem::path("/proc"),
                     base::Process::Current().Pid()),
      base::BindOnce(&AgentSpaceManager::OnProcessTreePssMeasured,
                     weak_factory_.GetWeakPtr()));
}

void AgentSpaceManager::OnProcessTreePssMeasured(int64_t total_pss_bytes) {
  core::MemoryBudgetInput input;
  input.now_ms = MonotonicNowMs();
  input.last_notify_ms = last_memory_notify_ms_;
  input.min_interval_ms = kMemoryPressureMinIntervalMs;
  input.total_pss_bytes = total_pss_bytes;
  input.soft_limit_bytes = mem_soft_limit_bytes_;
  input.hard_limit_bytes = mem_hard_limit_bytes_;
  const core::MemoryPressureLevel level = core::DecideMemoryPressure(input);
  if (level == core::MemoryPressureLevel::kNone) {
    if (memory_pressure_active_ && total_pss_bytes >= 0) {
      core::MemoryBudgetInput unthrottled = input;
      unthrottled.min_interval_ms = 0;
      if (core::DecideMemoryPressure(unthrottled) ==
          core::MemoryPressureLevel::kNone) {
        memory_pressure_active_ = false;
        base::MemoryPressureListener::NotifyMemoryPressure(
            base::MEMORY_PRESSURE_LEVEL_NONE);
        LOG(INFO) << "[gador] memory pressure NONE (recovered, process tree PSS "
                  << total_pss_bytes / (1024 * 1024) << " MiB)";
      }
    }
    return;
  }
  last_memory_notify_ms_ = input.now_ms;
  memory_pressure_active_ = true;
  base::MemoryPressureListener::NotifyMemoryPressure(
      level == core::MemoryPressureLevel::kCritical
          ? base::MEMORY_PRESSURE_LEVEL_CRITICAL
          : base::MEMORY_PRESSURE_LEVEL_MODERATE);
  LOG(INFO) << "[gador] memory pressure "
            << (level == core::MemoryPressureLevel::kCritical ? "CRITICAL"
                                                              : "MODERATE")
            << " (process tree PSS " << total_pss_bytes / (1024 * 1024)
            << " MiB)";
}

void AgentSpaceManager::UpdateKeepAlives() {
  if (terminating_) {
    return;
  }
  if (!spaces_.empty()) {
    if (!keep_alive_) {
      keep_alive_ = std::make_unique<ScopedKeepAlive>(
          KeepAliveOrigin::REMOTE_DEBUGGING, KeepAliveRestartOption::DISABLED);
    }
    if (!profile_keep_alive_ && owner_profile_) {
      profile_keep_alive_ = std::make_unique<ScopedProfileKeepAlive>(
          owner_profile_->GetOriginalProfile(),
          ProfileKeepAliveOrigin::kRemoteDebugging);
    }
  } else {
    profile_keep_alive_.reset();
    keep_alive_.reset();
  }
}

// static
AgentSpaceManager* AgentSpaceManager::GetForBrowserContext(
    content::BrowserContext* context,
    bool create) {
  if (!context) {
    return nullptr;
  }
  Profile* profile = Profile::FromBrowserContext(context);
  if (!profile) {
    return nullptr;
  }
  Profile* original = profile->GetOriginalProfile();
  if (!original) {
    return nullptr;
  }
  return create ? AgentSpaceManagerFactory::GetForProfile(original)
                : AgentSpaceManagerFactory::GetForProfileIfExists(original);
}

KernelOpResult AgentSpaceManager::SetSpaceEgressPolicy(
    const std::string& space_id,
    core::EgressPolicy policy) {
  auto it = spaces_.find(space_id);
  if (it == spaces_.end()) {
    return KernelOpResult::Error("ERR_SPACE_NOT_FOUND", "Space not found");
  }
  it->second->egress_policy = policy;
  return KernelOpResult::Ok();
}

KernelOpResult AgentSpaceManager::SetPageEgressPolicy(
    const std::string& page_id,
    std::optional<core::EgressPolicy> policy_override) {
  auto it = pages_.find(page_id);
  if (it == pages_.end()) {
    return KernelOpResult::Error("ERR_PAGE_NOT_FOUND", "Page not found");
  }
  it->second->egress_policy_override = policy_override;
  return KernelOpResult::Ok();
}

KernelOpResult AgentSpaceManager::SetSpaceWritePolicy(
    const std::string& space_id,
    core::WritePolicy policy) {
  auto it = spaces_.find(space_id);
  if (it == spaces_.end()) {
    return KernelOpResult::Error("ERR_SPACE_NOT_FOUND", "Space not found");
  }
  it->second->write_policy = policy;
  return KernelOpResult::Ok();
}

KernelOpResult AgentSpaceManager::SetSpaceEgressAllowedDomains(
    const std::string& space_id,
    const std::vector<std::string>& domains) {
  auto it = spaces_.find(space_id);
  if (it == spaces_.end()) {
    return KernelOpResult::Error("ERR_SPACE_NOT_FOUND", "Space not found");
  }
  std::vector<std::string> normalized;
  for (const auto& raw : domains) {
    std::string norm = core::NormalizeAllowedDomain(raw);
    if (norm.empty()) {
      return KernelOpResult::Error("ERR_INVALID_PARAMS",
                                   "Invalid allowed domain: " + raw);
    }
    if (std::find(normalized.begin(), normalized.end(), norm) ==
        normalized.end()) {
      normalized.push_back(std::move(norm));
    }
  }
  it->second->egress_allowed_domains = std::move(normalized);
  return KernelOpResult::Ok();
}

KernelOpResult AgentSpaceManager::AddSpaceEgressAllowedDomain(
    const std::string& space_id,
    const std::string& domain) {
  auto it = spaces_.find(space_id);
  if (it == spaces_.end()) {
    return KernelOpResult::Error("ERR_SPACE_NOT_FOUND", "Space not found");
  }
  std::string norm = core::NormalizeAllowedDomain(domain);
  if (norm.empty()) {
    return KernelOpResult::Error("ERR_INVALID_PARAMS",
                                 "Invalid allowed domain: " + domain);
  }
  auto& list = it->second->egress_allowed_domains;
  if (std::find(list.begin(), list.end(), norm) == list.end()) {
    list.push_back(std::move(norm));
  }
  return KernelOpResult::Ok();
}

KernelOpResult AgentSpaceManager::RemoveSpaceEgressAllowedDomain(
    const std::string& space_id,
    const std::string& domain) {
  auto it = spaces_.find(space_id);
  if (it == spaces_.end()) {
    return KernelOpResult::Error("ERR_SPACE_NOT_FOUND", "Space not found");
  }
  std::string norm = core::NormalizeAllowedDomain(domain);
  if (norm.empty()) {
    return KernelOpResult::Error("ERR_INVALID_PARAMS",
                                 "Invalid allowed domain: " + domain);
  }
  auto& list = it->second->egress_allowed_domains;
  list.erase(std::remove(list.begin(), list.end(), norm), list.end());
  return KernelOpResult::Ok();
}

KernelOpResult AgentSpaceManager::GetEffectiveEgressPolicy(
    const std::optional<std::string>& space_id,
    const std::optional<std::string>& page_id,
    EffectiveEgressPolicyInfo* out_policy) const {
  if (!out_policy) {
    return KernelOpResult::Error("ERR_INVALID_PARAMS",
                                 "out_policy is required");
  }
  EffectiveEgressPolicyInfo res;
  std::string resolved_space_id = space_id.value_or("");
  const AgentPageRecord* page_ptr = nullptr;
  if (page_id.has_value() && !page_id->empty()) {
    auto pit = pages_.find(*page_id);
    if (pit == pages_.end()) {
      return KernelOpResult::Error("ERR_PAGE_NOT_FOUND", "Page not found");
    }
    page_ptr = pit->second.get();
    resolved_space_id = page_ptr->space_id;
    res.page_id = page_ptr->page_id;
    res.page_egress_policy_override = page_ptr->egress_policy_override;
    res.page_allowed_domains = page_ptr->allowed_domains;
  }
  if (resolved_space_id.empty()) {
    return KernelOpResult::Error("ERR_INVALID_PARAMS",
                                 "spaceId or pageId is required");
  }
  auto sit = spaces_.find(resolved_space_id);
  if (sit == spaces_.end()) {
    return KernelOpResult::Error("ERR_SPACE_NOT_FOUND", "Space not found");
  }
  res.space_id = sit->second->space_id;
  res.space_egress_policy = sit->second->egress_policy;
  res.effective_egress_policy =
      res.page_egress_policy_override.value_or(sit->second->egress_policy);
  res.write_policy = sit->second->write_policy;
  res.space_allowed_domains = sit->second->egress_allowed_domains;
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
  return KernelOpResult::Ok();
}

core::WritePolicy AgentSpaceManager::GetWritePolicyForPage(
    const std::string& page_id) const {
  auto pit = pages_.find(page_id);
  if (pit == pages_.end()) {
    return core::WritePolicy::kFull;
  }
  auto sit = spaces_.find(pit->second->space_id);
  if (sit == spaces_.end()) {
    return core::WritePolicy::kFull;
  }
  return sit->second->write_policy;
}

core::EgressDecision AgentSpaceManager::EvaluateAndRecordEgress(
    const content::WebContents* web_contents,
    const std::string& target_url,
    const std::string& method,
    core::EgressRequestKind kind,
    bool is_keepalive,
    const std::vector<core::EgressHeader>& headers,
    bool original_method_is_write,
    bool original_is_keepalive,
    bool original_had_sensitive_header) {
  if (!web_contents || pages_.empty()) {
    return {};
  }
  auto page_id = FindPageIdByWebContents(web_contents);
  if (!page_id.has_value()) {
    return {};
  }
  auto pit = pages_.find(*page_id);
  if (pit == pages_.end()) {
    return {};
  }
  auto sit = spaces_.find(pit->second->space_id);
  if (sit == spaces_.end()) {
    return {};
  }

  EffectiveEgressPolicyInfo pol;
  GetEffectiveEgressPolicy(sit->second->space_id, *page_id, &pol);

  std::string page_url = GetPageUrl(*page_id);
  if ((page_url.empty() || page_url == "about:blank") &&
      !pit->second->saved_url.empty() &&
      pit->second->saved_url != "about:blank") {
    page_url = pit->second->saved_url;
  }

  core::EgressRequestContext ctx;
  ctx.space_id = sit->second->space_id;
  ctx.page_id = *page_id;
  ctx.page_url = page_url;
  ctx.target_url = target_url;
  ctx.method = method;
  ctx.kind = kind;
  ctx.is_keepalive = is_keepalive;
  ctx.is_user_active = (sit->second->control_state == ControlState::kUserActive);
  ctx.original_method_is_write = original_method_is_write;
  ctx.original_is_keepalive = original_is_keepalive;
  ctx.original_had_sensitive_header = original_had_sensitive_header;
  ctx.egress_policy = pol.effective_egress_policy;
  ctx.write_policy = pol.write_policy;
  ctx.allowed_domains = std::move(pol.effective_allowed_domains);
  ctx.headers = headers;
  ctx.timestamp_ms =
      static_cast<int64_t>(base::Time::Now().InMillisecondsSinceUnixEpoch());

  core::EgressDecision decision = egress_guard_.EvaluateAndRecord(ctx);
  if (decision.RequiresTakeover() &&
      sit->second->control_state != ControlState::kUserActive) {
    EnforceSecurityTakeover(sit->second->space_id, *page_id, decision.reason);
  }
  return decision;
}

bool AgentSpaceManager::HasPersonalTabForOrigin(
    const url::Origin& origin) const {
  if (origin.opaque() || !owner_profile_ || owner_profile_->IsOffTheRecord()) {
    return false;
  }
  if (!GlobalNativeTabHostHooks().list_native_tabs) {
    return false;
  }
  auto tabs = GlobalNativeTabHostHooks().list_native_tabs.Run(
      owner_profile_->GetOriginalProfile());
  for (const auto& tab : tabs) {
    if (!tab.web_contents || IsAgentOwnedWebContents(tab.web_contents.get())) {
      continue;
    }
    GURL tab_url = tab.web_contents->GetLastCommittedURL();
    if (!tab_url.is_valid()) {
      tab_url = tab.web_contents->GetVisibleURL();
    }
    if (tab_url.is_valid() &&
        url::Origin::Create(tab_url).IsSameOriginWith(origin)) {
      return true;
    }
  }
  return false;
}

content::WebContents* AgentSpaceManager::FindAgentWebContentsForOrigin(
    const url::Origin& origin,
    content::BrowserContext* browser_context) const {
  if (pages_.empty() || origin.opaque()) {
    return nullptr;
  }
  // 仅当在默认 Profile（非 OTR）运行时才可能存在个人标签页；
  // 若检测到同 origin 个人标签页，绝不将共享 worker 流量写入 Agent 审计桶。
  const bool is_otr_context =
      browser_context && browser_context->IsOffTheRecord();
  if (!is_otr_context && HasPersonalTabForOrigin(origin)) {
    return nullptr;
  }
  auto policy_rank = [](core::EgressPolicy p) -> int {
    switch (p) {
      case core::EgressPolicy::kEnforceStrict:
        return 3;
      case core::EgressPolicy::kEnforceExfil:
        return 2;
      case core::EgressPolicy::kAudit:
        return 1;
    }
    return 0;
  };
  content::WebContents* best_wc = nullptr;
  int best_rank = -1;
  for (const auto& [pid, page] : pages_) {
    if (!page) {
      continue;
    }
    content::WebContents* wc = page->effective_web_contents();
    if (!wc) {
      continue;
    }
    if (browser_context && wc->GetBrowserContext() != browser_context) {
      continue;
    }
    std::string page_url = GetPageUrl(pid);
    if ((page_url.empty() || page_url == "about:blank") &&
        !page->saved_url.empty() && page->saved_url != "about:blank") {
      page_url = page->saved_url;
    }
    const GURL parsed_page_url(page_url);
    if (!parsed_page_url.is_valid() ||
        !url::Origin::Create(parsed_page_url).IsSameOriginWith(origin)) {
      continue;
    }
    auto sit = spaces_.find(page->space_id);
    if (sit == spaces_.end()) {
      continue;
    }
    core::EgressPolicy eff =
        page->egress_policy_override.value_or(sit->second->egress_policy);
    int rank = policy_rank(eff);
    if (rank > best_rank) {
      best_rank = rank;
      best_wc = wc;
    }
  }
  return best_wc;
}

bool AgentSpaceManager::ShouldBlockServiceWorkerForOrigin(
    content::BrowserContext* browser_context,
    const GURL& scope,
    const std::optional<url::Origin>& top_frame_origin) {
  if (pages_.empty()) {
    return false;
  }
  const url::Origin target_origin =
      (top_frame_origin.has_value() && !top_frame_origin->opaque())
          ? *top_frame_origin
          : url::Origin::Create(scope);
  const bool is_otr_context =
      browser_context && browser_context->IsOffTheRecord();
  if (target_origin.opaque() ||
      (!is_otr_context && HasPersonalTabForOrigin(target_origin))) {
    return false;
  }

  for (const auto& [pid, page] : pages_) {
    if (!page) {
      continue;
    }
    content::WebContents* wc = page->effective_web_contents();
    if (browser_context && (!wc || wc->GetBrowserContext() != browser_context)) {
      continue;
    }
    auto sit = spaces_.find(page->space_id);
    if (sit == spaces_.end()) {
      continue;
    }
    core::EgressPolicy eff =
        page->egress_policy_override.value_or(sit->second->egress_policy);
    if (eff != core::EgressPolicy::kEnforceStrict) {
      continue;
    }
    const std::string page_url = GetPageUrl(pid);
    const GURL parsed_page_url(page_url);
    if (parsed_page_url.is_valid() &&
        url::Origin::Create(parsed_page_url).IsSameOriginWith(target_origin)) {
      core::EgressRequestContext ctx;
      ctx.space_id = page->space_id;
      ctx.page_id = pid;
      ctx.page_url = page_url;
      ctx.target_url = scope.spec();
      ctx.method = "GET";
      ctx.kind = core::EgressRequestKind::kServiceWorker;
      ctx.is_user_active =
          (sit->second->control_state == ControlState::kUserActive);
      ctx.egress_policy = eff;
      ctx.write_policy = sit->second->write_policy;
      ctx.timestamp_ms = static_cast<int64_t>(
          base::Time::Now().InMillisecondsSinceUnixEpoch());
      auto decision = egress_guard_.EvaluateAndRecord(ctx);
      if (!decision.Allowed()) {
        return true;
      }
    }
  }
  return false;
}

std::vector<core::EgressPageSummary> AgentSpaceManager::GetEgressSummaries(
    const std::optional<std::string>& space_id,
    const std::optional<std::string>& page_id) const {
  return egress_guard_.GetSummaries(space_id, page_id);
}

std::vector<core::EgressEventRecord> AgentSpaceManager::GetEgressEvents(
    const std::optional<std::string>& space_id,
    const std::optional<std::string>& page_id,
    size_t limit) const {
  return egress_guard_.GetEvents(space_id, page_id, limit);
}

// static
AgentSpaceManager* AgentSpaceManagerFactory::GetForProfile(Profile* profile) {
  return static_cast<AgentSpaceManager*>(
      GetInstance()->GetServiceForBrowserContext(profile, /*create=*/true));
}

// static
AgentSpaceManager* AgentSpaceManagerFactory::GetForProfileIfExists(
    Profile* profile) {
  return static_cast<AgentSpaceManager*>(
      GetInstance()->GetServiceForBrowserContext(profile, /*create=*/false));
}

// static
AgentSpaceManagerFactory* AgentSpaceManagerFactory::GetInstance() {
  static base::NoDestructor<AgentSpaceManagerFactory> instance;
  return instance.get();
}

AgentSpaceManagerFactory::AgentSpaceManagerFactory()
    : ProfileKeyedServiceFactory(
          "AgentSpaceManager",
          ProfileSelections::Builder()
              .WithRegular(ProfileSelection::kOriginalOnly)
              .Build()) {}

AgentSpaceManagerFactory::~AgentSpaceManagerFactory() = default;

std::unique_ptr<KeyedService>
AgentSpaceManagerFactory::BuildServiceInstanceForBrowserContext(
    content::BrowserContext* context) const {
  return std::make_unique<AgentSpaceManager>(
      Profile::FromBrowserContext(context));
}

}  // namespace agent_kernel
