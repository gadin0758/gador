#ifndef CHROME_BROWSER_AGENT_KERNEL_AGENT_IPC_SERVER_H_
#define CHROME_BROWSER_AGENT_KERNEL_AGENT_IPC_SERVER_H_

#include <atomic>
#include <cstdint>
#include <future>
#include <map>
#include <memory>
#include <set>
#include <string>
#include <string_view>
#include <utility>
#include <vector>

#include "base/containers/span.h"
#include "base/files/file_path.h"
#include "base/functional/callback.h"
#include "base/memory/raw_ptr.h"
#include "base/memory/scoped_refptr.h"
#include "base/task/sequenced_task_runner.h"
#include "base/values.h"
#include "chrome/browser/chrome_browser_main_extra_parts.h"
#include "components/keep_alive_registry/scoped_keep_alive.h"

class Profile;
class ScopedProfileKeepAlive;

namespace agent_kernel {

namespace core {
class UdsPosixServer;
}  // namespace core

class AgentCdpBridge;
class AgentSpaceManager;
class NetworkTunnelProvider;

// Builds one JSON-RPC error reply frame (defined in agent_ipc_server.cc).
std::string MakeKernelErrorReply(int64_t id,
                                 std::string_view code,
                                 std::string_view message);

// RAII guard around a reply promise: guarantees the promise is fulfilled
// EXACTLY ONCE. When an async kernel operation is dropped — posted task
// destroyed without ever running, Mojo pipe disconnect, profile teardown or
// an early return path — the destructor resolves the promise with
// ERR_INTERNAL so a waiting worker thread can NEVER observe
// std::future_error / broken_promise and abort the browser process.
class ScopedReplyPromise {
 public:
  ScopedReplyPromise() = default;
  explicit ScopedReplyPromise(
      std::shared_ptr<std::promise<std::string>> promise)
      : promise_(std::move(promise)) {}
  ScopedReplyPromise(ScopedReplyPromise&& other) noexcept
      : id_(other.id_), promise_(std::move(other.promise_)) {}
  ScopedReplyPromise& operator=(ScopedReplyPromise&& other) noexcept {
    if (this != &other) {
      id_ = other.id_;
      promise_ = std::move(other.promise_);
    }
    return *this;
  }
  ScopedReplyPromise(const ScopedReplyPromise&) = delete;
  ScopedReplyPromise& operator=(const ScopedReplyPromise&) = delete;
  ~ScopedReplyPromise() {
    Resolve(MakeKernelErrorReply(id_, "ERR_INTERNAL",
                                 "Async kernel operation aborted"));
  }

  void set_id(int64_t id) { id_ = id; }

  // Fulfils the promise and disarms the destructor fallback.
  void Resolve(std::string reply) {
    std::shared_ptr<std::promise<std::string>> promise = std::move(promise_);
    promise_.reset();
    if (!promise) {
      return;
    }
    promise->set_value(std::move(reply));
  }

  // Hands the raw promise over to a longer-lived owner (pending CDP call) and
  // disarms the destructor fallback.
  std::shared_ptr<std::promise<std::string>> Release() {
    return std::move(promise_);
  }

 private:
  int64_t id_ = 0;
  std::shared_ptr<std::promise<std::string>> promise_;
};

// Browser-process ExtraParts hosting the 0600 Unix Domain Socket control plane
// ($XDG_RUNTIME_DIR/gador/ctl.sock) with SO_PEERCRED UID verification and
// uint32 BE length-prefixed JSON framing bridged onto Chromium's UI thread.
// Supports desktop windowless daemon mode (--agent-daemon / --no-startup-window /
// AGENT_KERNEL_DAEMON=1), keeping Chromium alive in the background with zero
// visible windows unless explicitly attached/expanded by the user.
class ChromeBrowserMainExtraPartsAgentKernel
    : public ChromeBrowserMainExtraParts {
 public:
  ChromeBrowserMainExtraPartsAgentKernel();
  ChromeBrowserMainExtraPartsAgentKernel(
      const ChromeBrowserMainExtraPartsAgentKernel&) = delete;
  ChromeBrowserMainExtraPartsAgentKernel& operator=(
      const ChromeBrowserMainExtraPartsAgentKernel&) = delete;
  ~ChromeBrowserMainExtraPartsAgentKernel() override;

  // ChromeBrowserMainExtraParts:
  void PostEarlyInitialization() override;
  void PostProfileInit(Profile* profile, bool is_initial_profile) override;
  void PostMainMessageLoopRun() override;

  const base::FilePath& socket_path() const { return socket_path_; }
  bool daemon_mode() const { return daemon_mode_; }
  NetworkTunnelProvider* network_tunnel_provider() {
    return network_tunnel_provider_.get();
  }

 private:
  struct PendingCdpCall {
    int64_t rpc_id = 0;
    std::string page_id;
    std::shared_ptr<std::promise<std::string>> promise;
    // 可选自定义处理器：用于内核内置只读快照（page.snapshot）及
    // Input.* 点击/回车前的交互语义探查。
    base::OnceCallback<void(base::DictValue)> custom_handler;
  };

  // Called on POSIX UDS worker thread; bridges cleanly to Chromium UI thread.
  std::string HandleUdsRequestOnWorkerThread(uint64_t connection_id,
                                             int32_t peer_pid,
                                             const std::string& request_json);
  void HandleUdsDisconnectOnWorkerThread(uint64_t connection_id);
  std::vector<std::string> BuildReconnectReplayEventsOnWorkerThread();

  // Executed strictly on Chromium UI thread.
  void DispatchRequestOnUiThread(uint64_t connection_id,
                                 int32_t peer_pid,
                                 const std::string& request_json,
                                 ScopedReplyPromise reply_guard);
  void OnCdpMessageOnUiThread(const std::string& page_id,
                              base::span<const uint8_t> payload);
  void FailPendingCdpCallsForPageOnUiThread(const std::string& page_id);
  bool HasPendingCdpCallsForPageOnUiThread(const std::string& page_id) const;
  void FailAllPendingCdpCallsOnUiThread();

  base::FilePath socket_path_;
  bool daemon_mode_ = false;
  std::atomic<bool> shutting_down_{false};

  raw_ptr<Profile> profile_ = nullptr;
  raw_ptr<AgentSpaceManager> space_manager_ = nullptr;
  scoped_refptr<base::SequencedTaskRunner> ui_task_runner_;
  std::unique_ptr<NetworkTunnelProvider> network_tunnel_provider_;
  std::unique_ptr<AgentCdpBridge> cdp_bridge_;
  std::unique_ptr<core::UdsPosixServer> uds_server_;
  std::unique_ptr<ScopedKeepAlive> daemon_keep_alive_;
  std::unique_ptr<ScopedProfileKeepAlive> daemon_profile_keep_alive_;

  int64_t next_cdp_id_ = 1;
  std::map<int64_t, PendingCdpCall> pending_cdp_calls_;
  std::set<uint64_t> latched_agent_conns_;
};

}  // namespace agent_kernel

#endif  // CHROME_BROWSER_AGENT_KERNEL_AGENT_IPC_SERVER_H_
