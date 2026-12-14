#ifndef CHROME_BROWSER_AGENT_KERNEL_CORE_EGRESS_GUARD_H_
#define CHROME_BROWSER_AGENT_KERNEL_CORE_EGRESS_GUARD_H_

#include <cstddef>
#include <cstdint>
#include <deque>
#include <list>
#include <map>
#include <mutex>
#include <optional>
#include <string>
#include <string_view>
#include <unordered_map>
#include <utility>
#include <vector>

namespace agent_kernel::core {

// 出站网络治理策略（space 级默认、page 级可覆盖）。
enum class EgressPolicy {
  // 仅记录不拦截（private space 默认）。
  kAudit,
  // 放行常规跨站静态 GET，拦截跨站写请求、sendBeacon/keepalive、WebSocket、
  // 超长 query (>512B) 或带敏感凭证头的跨站 GET（shared space 默认）。
  kEnforceExfil,
  // 仅放行当前页 eTLD+1 与宿主机白名单，其余全部返回 ERR_BLOCKED_BY_CLIENT，
  // 且禁止严格模式下新注册 ServiceWorker（并拦截跨站 WebSocket / WebTransport）。
  // 注：WebRTC UDP/STUN/TURN 走独立传输栈不经 URLLoaderFactory，严格隔离场景
  // 需配合 network.setTunnel 的 disable_non_proxied_udp 或 Privacy Shield 生效。
  kEnforceStrict,
};

// Space 级写策略（CDP + 网络层双保险）。
enum class WritePolicy {
  // CDP 拒绝 Input.* / DOM.set* / 外部 Runtime.evaluate（仅内置只读快照放行），
  // 网络层直接拦截非 GET/HEAD/OPTIONS 请求。
  kReadOnly,
  // 写请求或高危动作挂起/拦截，切入 USER_ACTIVE 交宿主机确认。
  kConfirm,
  // 常规交互放行，但账号级硬围栏与出站策略仍生效。
  kFull,
};

// 出站请求分类（覆盖 fetch/XHR/img/sendBeacon/302/WebSocket/WebTransport/Navigation/SW）。
enum class EgressRequestKind {
  kFetchOrXhr,
  kImageOrMedia,
  kBeacon,
  kRedirect,
  kWebSocket,
  kWebTransport,
  kNavigation,
  kServiceWorker,
};

// 网络层治理动作。
enum class EgressAction {
  kAllow,
  kBlock,
  kRequireConfirm,
  kRequireTakeover,
};

struct EgressHeader {
  std::string name;
  std::string value;
};

struct EgressRequestContext {
  std::string space_id;
  std::string page_id;
  std::string page_url;
  std::string target_url;
  std::string method = "GET";
  EgressRequestKind kind = EgressRequestKind::kFetchOrXhr;
  bool is_keepalive = false;
  bool is_user_active = false;
  // 用于 302/303 重定向链：即使重定向把 POST 降级为 GET，也保留原始请求的高危特征。
  bool original_method_is_write = false;
  bool original_is_keepalive = false;
  bool original_had_sensitive_header = false;
  EgressPolicy egress_policy = EgressPolicy::kAudit;
  WritePolicy write_policy = WritePolicy::kFull;
  std::vector<std::string> allowed_domains;
  std::vector<EgressHeader> headers;
  int64_t timestamp_ms = 0;
};

struct EgressDecision {
  EgressAction action = EgressAction::kAllow;
  bool cross_site = false;
  bool high_risk = false;
  std::string reason;
  std::string target_host;
  std::string registrable_domain;

  bool Allowed() const { return action == EgressAction::kAllow; }
  bool RequiresTakeover() const {
    return action == EgressAction::kRequireConfirm ||
           action == EgressAction::kRequireTakeover;
  }
};

struct EgressHostSummary {
  std::string host;
  std::string registrable_domain;
  bool cross_site = false;
  uint64_t total_requests = 0;
  uint64_t blocked_requests = 0;
  int64_t first_seen_ms = 0;
  int64_t last_seen_ms = 0;
  std::vector<std::string> methods;
  std::vector<std::string> kinds;
};

struct EgressEventRecord {
  int64_t timestamp_ms = 0;
  std::string space_id;
  std::string page_id;
  std::string url;
  std::string host;
  std::string registrable_domain;
  std::string method;
  EgressRequestKind kind = EgressRequestKind::kFetchOrXhr;
  bool cross_site = false;
  bool high_risk = false;
  EgressAction action = EgressAction::kAllow;
  EgressPolicy policy = EgressPolicy::kAudit;
  WritePolicy write_policy = WritePolicy::kFull;
  std::string reason;
};

struct EgressPageSummary {
  std::string space_id;
  std::string page_id;
  uint64_t total_requests = 0;
  uint64_t cross_site_requests = 0;
  uint64_t blocked_requests = 0;
  uint64_t evicted_hosts = 0;
  std::vector<EgressHostSummary> hosts;
};

// 字符串与枚举转换辅助。
const char* EgressPolicyToString(EgressPolicy policy);
std::optional<EgressPolicy> ParseEgressPolicy(std::string_view value);
const char* WritePolicyToString(WritePolicy policy);
std::optional<WritePolicy> ParseWritePolicy(std::string_view value);
const char* EgressRequestKindToString(EgressRequestKind kind);
const char* EgressActionToString(EgressAction action);

// 判断 HTTP 方法是否为只读方法（GET / HEAD / OPTIONS）。
bool IsReadOnlyHttpMethod(std::string_view method);

// 判断请求头集合中是否包含敏感凭证头（Authorization / Cookie / X-Api-Key 等）。
bool HasSensitiveCredentialHeader(const std::vector<EgressHeader>& headers);

// 计算 URL 查询串长度（不含 '?' 与 '#fragment'）。
size_t ExtractUrlQueryLength(std::string_view raw_url);

// 网络层账号级高危写请求判定（DELETE 或路径含 logout/signout/delete/destroy/order 的 POST）。
bool IsAccountSensitiveNetworkRequest(std::string_view method,
                                      std::string_view raw_url);

// 线程安全的出站域名审计与拦截引擎：
// 按 (space_id, page_id) 维护：
//  1. 轻量域名聚合表（每页最多 max_hosts_per_page=256 个 host，LRU 淘汰）；
//  2. 跨站/高危明细环形缓冲（每页最多 max_events_per_page=500 条）。
class AgentEgressGuard {
 public:
  static constexpr size_t kDefaultMaxHostsPerPage = 256;
  static constexpr size_t kDefaultMaxEventsPerPage = 500;
  static constexpr size_t kExfilMaxCrossSiteQueryBytes = 512;

  explicit AgentEgressGuard(
      size_t max_hosts_per_page = kDefaultMaxHostsPerPage,
      size_t max_events_per_page = kDefaultMaxEventsPerPage);
  ~AgentEgressGuard();

  AgentEgressGuard(const AgentEgressGuard&) = delete;
  AgentEgressGuard& operator=(const AgentEgressGuard&) = delete;

  // 对单条出站请求做策略判定并写入聚合表与明细环形缓冲。
  EgressDecision EvaluateAndRecord(const EgressRequestContext& ctx);

  // 只读查询聚合表：可按 space_id 与可选 page_id 过滤。
  std::vector<EgressPageSummary> GetSummaries(
      const std::optional<std::string>& space_id = std::nullopt,
      const std::optional<std::string>& page_id = std::nullopt) const;

  // 只读查询跨站/高危明细事件（按时间升序返回最近 limit 条）。
  std::vector<EgressEventRecord> GetEvents(
      const std::optional<std::string>& space_id = std::nullopt,
      const std::optional<std::string>& page_id = std::nullopt,
      size_t limit = 100) const;

  void ClearPage(const std::string& space_id, const std::string& page_id);
  void ClearSpace(const std::string& space_id);

 private:
  using PageKey = std::pair<std::string, std::string>;

  struct PageAuditBucket {
    uint64_t total_requests = 0;
    uint64_t cross_site_requests = 0;
    uint64_t blocked_requests = 0;
    uint64_t evicted_hosts = 0;

    // front = 最近访问，back = 最久未访问（LRU 淘汰端）。
    std::list<EgressHostSummary> host_lru;
    std::unordered_map<std::string, std::list<EgressHostSummary>::iterator>
        host_index;

    // 跨站/高危明细定长环形缓冲。
    std::deque<EgressEventRecord> events;
  };

  size_t max_hosts_per_page_;
  size_t max_events_per_page_;
  mutable std::mutex mu_;
  std::map<PageKey, PageAuditBucket> buckets_;
};

}  // namespace agent_kernel::core

#endif  // CHROME_BROWSER_AGENT_KERNEL_CORE_EGRESS_GUARD_H_
