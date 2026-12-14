#include "egress_guard.h"

#include <algorithm>
#include <array>
#include <cctype>

#include "security_guard.h"

namespace agent_kernel::core {

namespace {

std::string ToUpperTrimmed(std::string_view input) {
  size_t start = 0;
  while (start < input.size() &&
         std::isspace(static_cast<unsigned char>(input[start]))) {
    ++start;
  }
  size_t end = input.size();
  while (end > start &&
         std::isspace(static_cast<unsigned char>(input[end - 1]))) {
    --end;
  }
  std::string out;
  out.reserve(end - start);
  for (size_t i = start; i < end; ++i) {
    out.push_back(static_cast<char>(
        std::toupper(static_cast<unsigned char>(input[i]))));
  }
  return out;
}

std::string ToLowerTrimmed(std::string_view input) {
  size_t start = 0;
  while (start < input.size() &&
         std::isspace(static_cast<unsigned char>(input[start]))) {
    ++start;
  }
  size_t end = input.size();
  while (end > start &&
         std::isspace(static_cast<unsigned char>(input[end - 1]))) {
    --end;
  }
  std::string out;
  out.reserve(end - start);
  for (size_t i = start; i < end; ++i) {
    out.push_back(static_cast<char>(
        std::tolower(static_cast<unsigned char>(input[i]))));
  }
  return out;
}

bool StartsWith(std::string_view s, std::string_view prefix) {
  return s.size() >= prefix.size() && s.substr(0, prefix.size()) == prefix;
}

bool IsNetworkUrl(std::string_view raw_url) {
  std::string lower = ToLowerTrimmed(raw_url);
  return StartsWith(lower, "http://") || StartsWith(lower, "https://") ||
         StartsWith(lower, "ws://") || StartsWith(lower, "wss://");
}

// 截取审计日志中的 URL，脱敏查询参数明文（仅保留长度）并限制总长度，防止短 token 入账泄露。
std::string SanitizeAuditUrl(std::string_view raw_url) {
  constexpr size_t kMaxAuditUrlLen = 512;
  std::string out(raw_url);
  size_t qpos = out.find('?');
  if (qpos != std::string::npos) {
    size_t frag = out.find('#', qpos);
    size_t query_len =
        (frag == std::string::npos ? out.size() : frag) - (qpos + 1);
    std::string prefix = out.substr(0, qpos + 1);
    out = prefix + "<redacted:" + std::to_string(query_len) + "B>";
  } else if (size_t frag = out.find('#'); frag != std::string::npos) {
    out.resize(frag);
  }
  if (out.size() > kMaxAuditUrlLen) {
    out.resize(kMaxAuditUrlLen);
    out += "...";
  }
  return out;
}

void AppendUniqueBounded(std::vector<std::string>& vec,
                         const std::string& val,
                         size_t cap = 16) {
  if (val.empty()) {
    return;
  }
  if (std::find(vec.begin(), vec.end(), val) != vec.end()) {
    return;
  }
  if (vec.size() < cap) {
    vec.push_back(val);
  }
}

bool PathMatchesSegment(std::string_view path, std::string_view token) {
  size_t pos = 0;
  while ((pos = path.find(token, pos)) != std::string_view::npos) {
    bool left_ok = (pos == 0 || path[pos - 1] == '/' || path[pos - 1] == '-' ||
                    path[pos - 1] == '_');
    size_t after = pos + token.size();
    bool right_ok = (after == path.size() || path[after] == '/' ||
                     path[after] == '-' || path[after] == '_' ||
                     path[after] == '.');
    if (left_ok && right_ok) {
      return true;
    }
    pos += 1;
  }
  return false;
}

}  // namespace

const char* EgressPolicyToString(EgressPolicy policy) {
  switch (policy) {
    case EgressPolicy::kAudit:
      return "audit";
    case EgressPolicy::kEnforceExfil:
      return "enforce_exfil";
    case EgressPolicy::kEnforceStrict:
      return "enforce_strict";
  }
  return "audit";
}

std::optional<EgressPolicy> ParseEgressPolicy(std::string_view value) {
  const std::string norm = ToLowerTrimmed(value);
  if (norm == "audit") {
    return EgressPolicy::kAudit;
  }
  if (norm == "enforce_exfil") {
    return EgressPolicy::kEnforceExfil;
  }
  if (norm == "enforce_strict") {
    return EgressPolicy::kEnforceStrict;
  }
  return std::nullopt;
}

const char* WritePolicyToString(WritePolicy policy) {
  switch (policy) {
    case WritePolicy::kReadOnly:
      return "read_only";
    case WritePolicy::kConfirm:
      return "confirm";
    case WritePolicy::kFull:
      return "full";
  }
  return "full";
}

std::optional<WritePolicy> ParseWritePolicy(std::string_view value) {
  const std::string norm = ToLowerTrimmed(value);
  if (norm == "read_only") {
    return WritePolicy::kReadOnly;
  }
  if (norm == "confirm") {
    return WritePolicy::kConfirm;
  }
  if (norm == "full") {
    return WritePolicy::kFull;
  }
  return std::nullopt;
}

const char* EgressRequestKindToString(EgressRequestKind kind) {
  switch (kind) {
    case EgressRequestKind::kFetchOrXhr:
      return "fetch_xhr";
    case EgressRequestKind::kImageOrMedia:
      return "image_media";
    case EgressRequestKind::kBeacon:
      return "beacon";
    case EgressRequestKind::kRedirect:
      return "redirect";
    case EgressRequestKind::kWebSocket:
      return "websocket";
    case EgressRequestKind::kWebTransport:
      return "webtransport";
    case EgressRequestKind::kNavigation:
      return "navigation";
    case EgressRequestKind::kServiceWorker:
      return "service_worker";
  }
  return "fetch_xhr";
}

const char* EgressActionToString(EgressAction action) {
  switch (action) {
    case EgressAction::kAllow:
      return "allow";
    case EgressAction::kBlock:
      return "block";
    case EgressAction::kRequireConfirm:
      return "require_confirm";
    case EgressAction::kRequireTakeover:
      return "require_takeover";
  }
  return "allow";
}

bool IsReadOnlyHttpMethod(std::string_view method) {
  const std::string upper = ToUpperTrimmed(method);
  return upper == "GET" || upper == "HEAD" || upper == "OPTIONS";
}

bool HasSensitiveCredentialHeader(const std::vector<EgressHeader>& headers) {
  static constexpr std::array<std::string_view, 9> kSensitiveHeaders = {
      "authorization",
      "proxy-authorization",
      "cookie",
      "x-api-key",
      "api-key",
      "x-auth-token",
      "x-access-token",
      "x-csrf-token",
      "x-xsrf-token",
  };
  for (const auto& h : headers) {
    const std::string name = ToLowerTrimmed(h.name);
    if (name.empty()) {
      continue;
    }
    for (std::string_view sensitive : kSensitiveHeaders) {
      if (name == sensitive) {
        return true;
      }
    }
  }
  return false;
}

size_t ExtractUrlQueryLength(std::string_view raw_url) {
  size_t qpos = raw_url.find('?');
  if (qpos == std::string_view::npos) {
    return 0;
  }
  size_t frag = raw_url.find('#', qpos + 1);
  if (frag == std::string_view::npos) {
    return raw_url.size() - (qpos + 1);
  }
  return frag - (qpos + 1);
}

bool IsAccountSensitiveNetworkRequest(std::string_view method,
                                      std::string_view raw_url) {
  const std::string upper = ToUpperTrimmed(method);
  if (upper == "DELETE") {
    return true;
  }
  if (upper != "POST" && upper != "PUT" && upper != "PATCH") {
    return false;
  }
  const std::string lower = ToLowerTrimmed(raw_url);
  size_t scheme = lower.find("://");
  if (scheme == std::string::npos) {
    return false;
  }
  size_t path_start = lower.find('/', scheme + 3);
  if (path_start == std::string::npos) {
    return false;
  }
  size_t qpos = lower.find_first_of("?#", path_start);
  std::string_view path =
      (qpos == std::string::npos)
          ? std::string_view(lower).substr(path_start)
          : std::string_view(lower).substr(path_start, qpos - path_start);

  static constexpr std::array<std::string_view, 12> kDangerousSegments = {
      "logout",
      "signout",
      "sign-out",
      "log-out",
      "delete",
      "destroy",
      "deactivate",
      "close-account",
      "remove-account",
      "order",
      "orders",
      "place-order",
  };
  for (std::string_view seg : kDangerousSegments) {
    if (PathMatchesSegment(path, seg)) {
      return true;
    }
  }
  return false;
}

AgentEgressGuard::AgentEgressGuard(size_t max_hosts_per_page,
                                   size_t max_events_per_page)
    : max_hosts_per_page_(std::max<size_t>(1, max_hosts_per_page)),
      max_events_per_page_(std::max<size_t>(1, max_events_per_page)) {}

AgentEgressGuard::~AgentEgressGuard() = default;

EgressDecision AgentEgressGuard::EvaluateAndRecord(
    const EgressRequestContext& ctx) {
  EgressDecision decision;
  if (!IsNetworkUrl(ctx.target_url)) {
    decision.action = EgressAction::kAllow;
    decision.reason = "non_network_scheme";
    return decision;
  }

  const std::string method =
      ctx.method.empty() ? "GET" : ToUpperTrimmed(ctx.method);
  decision.target_host = ExtractUrlHost(ctx.target_url);
  decision.registrable_domain = ExtractRegistrableDomain(decision.target_host);

  const std::string page_host = ExtractUrlHost(ctx.page_url);
  const std::string page_domain = ExtractRegistrableDomain(page_host);

  // 当页面尚无有效来源（例如初始顶层导航打开首个目标页）时，顶层导航本身不视为跨站外泄；
  // 但非导航出站请求（如 about:blank 空白页发起 fetch/WS/Beacon/WebTransport）按 fail-closed
  // 判定为跨站（除非命中宿主机白名单），堵死 about:blank 绕过 enforce_exfil/enforce_strict。
  if (!page_domain.empty()) {
    decision.cross_site =
        !IsSameSiteOrSubdomain(ctx.page_url, ctx.target_url,
                               ctx.allowed_domains);
  } else if (ctx.kind == EgressRequestKind::kNavigation) {
    decision.cross_site = false;
  } else {
    decision.cross_site = !MatchesAllowedDomainList(
        ctx.allowed_domains, decision.target_host, decision.registrable_domain);
  }

  const bool is_write_method =
      !IsReadOnlyHttpMethod(method) || ctx.original_method_is_write;
  const bool is_beacon = ctx.kind == EgressRequestKind::kBeacon ||
                         ctx.is_keepalive || ctx.original_is_keepalive;
  const bool is_ws = ctx.kind == EgressRequestKind::kWebSocket;
  const bool is_wt = ctx.kind == EgressRequestKind::kWebTransport;
  const bool is_sw = ctx.kind == EgressRequestKind::kServiceWorker;
  const size_t query_len = ExtractUrlQueryLength(ctx.target_url);
  const bool has_cred_headers = HasSensitiveCredentialHeader(ctx.headers) ||
                                ctx.original_had_sensitive_header;
  const bool account_sensitive_net =
      IsAccountSensitiveNetworkRequest(method, ctx.target_url);
  const bool account_sensitive_nav =
      ((ctx.kind == EgressRequestKind::kNavigation ||
        ctx.kind == EgressRequestKind::kRedirect) &&
       IsAccountSensitiveUrl(ctx.target_url));

  // 1. 严格模式下禁止新注册 ServiceWorker（无论同站或跨站）。
  if (is_sw && ctx.egress_policy == EgressPolicy::kEnforceStrict) {
    decision.action = EgressAction::kBlock;
    decision.high_risk = true;
    decision.reason = "egress_strict_service_worker_blocked";
  }

  // 2. 非 USER_ACTIVE 状态下执行 writePolicy 网络层与账号级网络兜底围栏。
  //    人类接管（USER_ACTIVE）期间放行人类发起的操作，但仍保留审计入账。
  if (decision.Allowed() && !ctx.is_user_active) {
    if (ctx.write_policy == WritePolicy::kReadOnly && is_write_method) {
      decision.action = EgressAction::kBlock;
      decision.high_risk = true;
      decision.reason = "write_policy_read_only_network_blocked";
    } else if (account_sensitive_nav) {
      decision.action = EgressAction::kRequireTakeover;
      decision.high_risk = true;
      decision.reason = "account_sensitive_navigation";
    } else if (account_sensitive_net) {
      decision.action = EgressAction::kRequireTakeover;
      decision.high_risk = true;
      decision.reason = "account_sensitive_network_request";
    } else if (ctx.write_policy == WritePolicy::kConfirm && is_write_method) {
      decision.action = EgressAction::kRequireConfirm;
      decision.high_risk = true;
      decision.reason = "write_policy_confirm_required";
    }
  }

  // 3. 出站策略判定（audit / enforce_exfil / enforce_strict）。
  //    人工接管期间的顶层主文档导航（如 SSO 登录重定向）仅入账不拦截。
  const bool skip_egress_for_human_nav =
      ctx.is_user_active && ctx.kind == EgressRequestKind::kNavigation;
  if (decision.Allowed() && decision.cross_site && !skip_egress_for_human_nav) {
    if (ctx.egress_policy == EgressPolicy::kEnforceStrict) {
      decision.action = EgressAction::kBlock;
      decision.high_risk = true;
      decision.reason = "egress_strict_cross_site_blocked";
    } else if (ctx.egress_policy == EgressPolicy::kEnforceExfil) {
      if (is_ws) {
        decision.action = EgressAction::kBlock;
        decision.high_risk = true;
        decision.reason = "egress_exfil_cross_site_websocket";
      } else if (is_wt) {
        decision.action = EgressAction::kBlock;
        decision.high_risk = true;
        decision.reason = "egress_exfil_cross_site_webtransport";
      } else if (is_beacon) {
        decision.action = EgressAction::kBlock;
        decision.high_risk = true;
        decision.reason = "egress_exfil_cross_site_beacon";
      } else if (is_write_method) {
        decision.action = EgressAction::kBlock;
        decision.high_risk = true;
        decision.reason = "egress_exfil_cross_site_write";
      } else if (query_len > kExfilMaxCrossSiteQueryBytes) {
        decision.action = EgressAction::kBlock;
        decision.high_risk = true;
        decision.reason = "egress_exfil_long_query";
      } else if (has_cred_headers) {
        decision.action = EgressAction::kBlock;
        decision.high_risk = true;
        decision.reason = "egress_exfil_credential_header";
      }
    }
  }

  // 在 audit 模式下也标记高危特征，确保进入明细审计缓冲。
  if (decision.cross_site &&
      (is_ws || is_wt || is_beacon || is_write_method ||
       query_len > kExfilMaxCrossSiteQueryBytes || has_cred_headers)) {
    decision.high_risk = true;
    if (decision.reason.empty()) {
      decision.reason = "audit_cross_site_high_risk";
    }
  } else if (account_sensitive_net || account_sensitive_nav) {
    decision.high_risk = true;
    if (decision.reason.empty()) {
      decision.reason = "audit_account_sensitive_request";
    }
  } else if (decision.cross_site && decision.reason.empty()) {
    decision.reason = "audit_cross_site";
  } else if (decision.reason.empty()) {
    decision.reason = "same_site_allowed";
  }

  // 4. 写入按 (space_id, page_id) 隔离的轻量 LRU 聚合表与明细环形缓冲。
  std::lock_guard<std::mutex> lock(mu_);
  auto& bucket = buckets_[{ctx.space_id, ctx.page_id}];
  ++bucket.total_requests;
  if (decision.cross_site) {
    ++bucket.cross_site_requests;
  }
  if (!decision.Allowed()) {
    ++bucket.blocked_requests;
  }

  const std::string& host_key =
      decision.target_host.empty() ? ctx.target_url : decision.target_host;
  auto it = bucket.host_index.find(host_key);
  if (it != bucket.host_index.end()) {
    auto list_it = it->second;
    ++list_it->total_requests;
    if (!decision.Allowed()) {
      ++list_it->blocked_requests;
    }
    list_it->cross_site = list_it->cross_site || decision.cross_site;
    list_it->last_seen_ms = ctx.timestamp_ms;
    AppendUniqueBounded(list_it->methods, method);
    AppendUniqueBounded(list_it->kinds, EgressRequestKindToString(ctx.kind));
    // 移至 LRU 头部。
    bucket.host_lru.splice(bucket.host_lru.begin(), bucket.host_lru, list_it);
  } else {
    if (bucket.host_lru.size() >= max_hosts_per_page_) {
      const std::string& evicted_host = bucket.host_lru.back().host;
      bucket.host_index.erase(evicted_host);
      bucket.host_lru.pop_back();
      ++bucket.evicted_hosts;
    }
    EgressHostSummary summary;
    summary.host = host_key;
    summary.registrable_domain = decision.registrable_domain;
    summary.cross_site = decision.cross_site;
    summary.total_requests = 1;
    summary.blocked_requests = decision.Allowed() ? 0 : 1;
    summary.first_seen_ms = ctx.timestamp_ms;
    summary.last_seen_ms = ctx.timestamp_ms;
    summary.methods.push_back(method);
    summary.kinds.push_back(EgressRequestKindToString(ctx.kind));
    bucket.host_lru.push_front(std::move(summary));
    bucket.host_index[host_key] = bucket.host_lru.begin();
  }

  // 跨站、高危或被拦截的事件写入最近 500 条环形缓冲。
  if (decision.cross_site || decision.high_risk || !decision.Allowed()) {
    if (bucket.events.size() >= max_events_per_page_) {
      bucket.events.pop_front();
    }
    EgressEventRecord ev;
    ev.timestamp_ms = ctx.timestamp_ms;
    ev.space_id = ctx.space_id;
    ev.page_id = ctx.page_id;
    ev.url = SanitizeAuditUrl(ctx.target_url);
    ev.host = decision.target_host;
    ev.registrable_domain = decision.registrable_domain;
    ev.method = method;
    ev.kind = ctx.kind;
    ev.cross_site = decision.cross_site;
    ev.high_risk = decision.high_risk;
    ev.action = decision.action;
    ev.policy = ctx.egress_policy;
    ev.write_policy = ctx.write_policy;
    ev.reason = decision.reason;
    bucket.events.push_back(std::move(ev));
  }

  return decision;
}

std::vector<EgressPageSummary> AgentEgressGuard::GetSummaries(
    const std::optional<std::string>& space_id,
    const std::optional<std::string>& page_id) const {
  std::lock_guard<std::mutex> lock(mu_);
  std::vector<EgressPageSummary> out;
  for (const auto& [key, bucket] : buckets_) {
    if (space_id.has_value() && !space_id->empty() && key.first != *space_id) {
      continue;
    }
    if (page_id.has_value() && !page_id->empty() && key.second != *page_id) {
      continue;
    }
    EgressPageSummary summary;
    summary.space_id = key.first;
    summary.page_id = key.second;
    summary.total_requests = bucket.total_requests;
    summary.cross_site_requests = bucket.cross_site_requests;
    summary.blocked_requests = bucket.blocked_requests;
    summary.evicted_hosts = bucket.evicted_hosts;
    summary.hosts.assign(bucket.host_lru.begin(), bucket.host_lru.end());
    out.push_back(std::move(summary));
  }
  return out;
}

std::vector<EgressEventRecord> AgentEgressGuard::GetEvents(
    const std::optional<std::string>& space_id,
    const std::optional<std::string>& page_id,
    size_t limit) const {
  std::lock_guard<std::mutex> lock(mu_);
  std::vector<EgressEventRecord> collected;
  for (const auto& [key, bucket] : buckets_) {
    if (space_id.has_value() && !space_id->empty() && key.first != *space_id) {
      continue;
    }
    if (page_id.has_value() && !page_id->empty() && key.second != *page_id) {
      continue;
    }
    collected.insert(collected.end(), bucket.events.begin(),
                     bucket.events.end());
  }
  std::stable_sort(collected.begin(), collected.end(),
                   [](const EgressEventRecord& a, const EgressEventRecord& b) {
                     return a.timestamp_ms < b.timestamp_ms;
                   });
  if (limit > 0 && collected.size() > limit) {
    collected.erase(collected.begin(),
                    collected.end() - static_cast<std::ptrdiff_t>(limit));
  }
  return collected;
}

void AgentEgressGuard::ClearPage(const std::string& space_id,
                                 const std::string& page_id) {
  std::lock_guard<std::mutex> lock(mu_);
  buckets_.erase({space_id, page_id});
}

void AgentEgressGuard::ClearSpace(const std::string& space_id) {
  std::lock_guard<std::mutex> lock(mu_);
  for (auto it = buckets_.begin(); it != buckets_.end();) {
    if (it->first.first == space_id) {
      it = buckets_.erase(it);
    } else {
      ++it;
    }
  }
}

}  // namespace agent_kernel::core
