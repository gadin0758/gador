#include "kernel_state.h"

#include <algorithm>
#include <cerrno>
#include <csignal>
#include <utility>

#include "security_guard.h"

namespace agent_kernel::core {

const char* AuthModeToString(AuthMode mode) {
  switch (mode) {
    case AuthMode::kShared:
      return "shared";
    case AuthMode::kPrivate:
      return "private";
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
}

KernelState::~KernelState() = default;

std::string KernelState::CreateSpace(const std::string& name,
                                     AuthMode auth_mode,
                                     Viewport default_viewport) {
  const std::string space_id = "sp_" + std::to_string(next_space_seq_++);
  SpaceInfo info;
  info.space_id = space_id;
  info.name = name.empty() ? space_id : name;
  info.auth_mode = auth_mode;
  info.control_state = ControlState::kAgentRunning;
  info.default_viewport =
      (default_viewport.width > 0 && default_viewport.height > 0)
          ? default_viewport
          : Viewport{1280, 800};
  spaces_.emplace(space_id, std::move(info));
  return space_id;
}

OpStatus KernelState::CloseSpace(const std::string& space_id,
                                 std::vector<std::string>* closed_pages) {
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
  routes_.erase("space:" + space_id);
  spaces_.erase(it);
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
  auto sit = spaces_.find(space_id);
  if (sit == spaces_.end()) {
    return OpStatus::Error("ERR_SPACE_NOT_FOUND", "Space not found");
  }
  if (sit->second.control_state == ControlState::kUserActive) {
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
  const std::string page_id = "pg_" + std::to_string(next_page_seq_++);
  PageInfo child;
  child.page_id = page_id;
  child.space_id = pit->second.space_id;
  child.url = target_url.empty() ? "about:blank" : target_url;
  child.viewport = pit->second.viewport;
  child.view_attached = false;
  child.mount_count = 0;
  child.in_personal_tab_strip = false;
  child.assigned_agent_id = pit->second.assigned_agent_id;
  child.assigned_agent_name = pit->second.assigned_agent_name;
  child.locked_domain = ExtractRegistrableDomain(ExtractUrlHost(child.url));
  child.allowed_domains = pit->second.allowed_domains;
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

OpStatus KernelState::ReleaseTakeover(const std::string& space_id) {
  auto sit = spaces_.find(space_id);
  if (sit == spaces_.end()) {
    return OpStatus::Error("ERR_SPACE_NOT_FOUND", "Space not found");
  }
  sit->second.control_state = ControlState::kAgentRunning;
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
  if (agent_id.empty() || agents_.contains(agent_id)) {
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

  const std::string current_ref =
      !pit->second.url.empty() && pit->second.url != "about:blank"
          ? pit->second.url
          : (!pit->second.locked_domain.empty()
                 ? ("https://" + pit->second.locked_domain)
                 : "");
  if (IsSameSiteOrSubdomain(current_ref, target_url, pit->second.allowed_domains)) {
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
    PendingNavigationApproval* out_resolved) {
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
  }
  pending_navigations_.erase(it);
  if (out_resolved) {
    *out_resolved = std::move(req);
  }
  return OpStatus::Ok();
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

}  // namespace agent_kernel::core
