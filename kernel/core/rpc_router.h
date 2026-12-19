#ifndef CHROME_BROWSER_AGENT_KERNEL_CORE_RPC_ROUTER_H_
#define CHROME_BROWSER_AGENT_KERNEL_CORE_RPC_ROUTER_H_

#include <functional>
#include <map>
#include <mutex>
#include <set>
#include <string>
#include <utility>
#include <vector>

#include "kernel_state.h"

namespace agent_kernel::core {

enum class RuntimeMode {
  kDesktop,
  kDaemon,
};

// Minimal clean-room JSON-RPC router translating length-prefixed JSON requests
// into KernelState operations and structured JSON responses / events matching
// clients/protocol/schema.json.
class RpcRouter {
 public:
  using EventCallback = std::function<void(const std::string& event_json)>;

  explicit RpcRouter(EventCallback on_event = {},
                     RuntimeMode runtime_mode = RuntimeMode::kDesktop);

  // Set before serving. Both callbacks enqueue only and never re-enter the router.
  using Delivery = std::function<void(uint64_t, const std::string&)>;
  void SetDelivery(Delivery delivery, std::function<void(uint64_t)> mark_agent) {
    deliver_ = std::move(delivery);
    mark_agent_ = std::move(mark_agent);
  }
  void SetRuntimeMode(RuntimeMode mode);
  RuntimeMode runtime_mode() const;
  void SetViewMountAvailable(bool available);
  bool view_mount_available() const;

  // Thread-safe RPC entrypoint invoked by UdsPosixServer workers.
  std::string HandleRequestJson(const std::string& request_json);
  std::string HandleClientRequestJson(uint64_t connection_id,
                                      int32_t peer_pid,
                                      const std::string& request_json);
  void OnClientDisconnected(uint64_t connection_id);
  void SweepExpiredLeases();

  // Returns serialized dialog.opened events to replay to newly connected clients.
  std::vector<std::string> BuildReconnectReplayEvents() const;

  // Test/runtime hooks for browser-originated events.
  // Legacy seed hook: the cookie plaintext `value` is deliberately DISCARDED —
  // kernel state only ever stores CookieMeta (which has no `value` field), so
  // no RPC surface can leak cookie plaintext. `domain` may be supplied so the
  // seeded metadata participates in auth-status evaluation.
  void SeedPersonalCookie(const std::string& name,
                          const std::string& value,
                          const std::string& domain = "");
  OpStatus NotifyPopupCaptured(const std::string& source_page_id,
                               const std::string& target_url,
                               PageInfo* out_page = nullptr);
  OpStatus NotifyDialogOpened(const std::string& page_id, OpenDialog dialog);
  OpStatus NotifyTunnelHealth(const std::string& scope, bool healthy);
  OpStatus NotifyViewWindowClosed(const std::string& page_id);
  EgressDecision NotifyEgressRequestForTest(
      const std::string& page_id,
      const std::string& target_url,
      const std::string& method,
      EgressRequestKind kind,
      int64_t timestamp_ms);

 private:
  std::optional<uint64_t> PageRecipient(const std::string& pid) const;
  void EmitEvent(const std::string& event_name, const std::string& params_json,
                 std::optional<uint64_t> target = std::nullopt);
  Delivery deliver_;
  std::function<void(uint64_t)> mark_agent_;

  mutable std::mutex mu_;
  KernelState state_;
  EventCallback on_event_;
  RuntimeMode runtime_mode_ = RuntimeMode::kDesktop;
  std::set<uint64_t> latched_agent_conns_;
};

}  // namespace agent_kernel::core

#endif  // CHROME_BROWSER_AGENT_KERNEL_CORE_RPC_ROUTER_H_
