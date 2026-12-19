#ifndef CHROME_BROWSER_AGENT_KERNEL_CORE_UDS_POSIX_SERVER_H_
#define CHROME_BROWSER_AGENT_KERNEL_CORE_UDS_POSIX_SERVER_H_

#include <atomic>
#include <cstdint>
#include <deque>
#include <functional>
#include <memory>
#include <mutex>
#include <optional>
#include <string>
#include <thread>
#include <vector>

namespace agent_kernel::core {

// Linux POSIX Unix Domain Socket server with:
//  - 0700 parent directory + 0600 socket permissions
//  - SO_PEERCRED verification (rejects any peer whose UID != geteuid())
//  - uint32 BE length-prefixed framing (via FrameDecoder / EncodeFrame)
//  - Per-client bounded async outbound queues drained by a non-blocking
//    POLLOUT writer loop so burst events (e.g. CDP Network.enable) never kill
//    healthy clients and slow readers never stall Broadcast() or other clients.
class UdsPosixServer {
 public:
  using RequestHandler = std::function<std::string(const std::string& request_json)>;
  using ClientRequestHandler = std::function<std::string(
      uint64_t connection_id,
      int32_t peer_pid,
      const std::string& request_json)>;
  using ConnectCallback = std::function<std::vector<std::string>()>;
  using DisconnectCallback = std::function<void(uint64_t connection_id)>;

  UdsPosixServer(std::string socket_path,
                 RequestHandler handler,
                 ConnectCallback on_connect_events = {});
  UdsPosixServer(std::string socket_path,
                 ClientRequestHandler client_handler,
                 ConnectCallback on_connect_events = {},
                 DisconnectCallback on_disconnect = {});
  UdsPosixServer(const UdsPosixServer&) = delete;
  UdsPosixServer& operator=(const UdsPosixServer&) = delete;
  ~UdsPosixServer();

  bool Start(std::string* out_error = nullptr);
  void Stop();
  // Target 0 is reserved for legacy, never-registered clients. Real
  // connection ids are monotonic and never derived from a name or PID.
  void MarkAgent(uint64_t connection_id);
  void SendEventTo(uint64_t connection_id, const std::string& event_json);
  void Broadcast(const std::string& event_json);

  const std::string& socket_path() const { return socket_path_; }

 private:
  struct ClientChannel {
    ClientChannel(int socket_fd, uint64_t id);
    const uint64_t connection_id;
    bool agent = false;  // guarded by clients_mu_, latched until disconnect
    ~ClientChannel();

    int fd = -1;
    std::mutex mu;
    // High-priority RPC replies & connect-replay events (never dropped).
    std::deque<std::vector<uint8_t>> reply_queue;
    // Bounded broadcast events (whole-frame drop on slow-consumer overflow).
    std::deque<std::vector<uint8_t>> event_queue;
    size_t event_queue_bytes = 0;

    // Frame currently mid-write on fd; accessed exclusively by WriterLoop.
    std::vector<uint8_t> active_frame;
    size_t active_offset = 0;

    std::atomic<bool> dead{false};
  };

  struct WorkerSlot {
    int fd = -1;
    std::shared_ptr<std::atomic<bool>> done;
    std::thread thread;
  };

  static constexpr size_t kMaxConcurrentClients = 128;
  static constexpr size_t kMaxEventQueueFrames = 4096;
  static constexpr size_t kMaxEventQueueBytes = 16 * 1024 * 1024;

  void QueueEvent(std::optional<uint64_t> recipient, const std::string& json);
  void AcceptLoop();
  void WriterLoop();
  void WakeWriter();
  void ReapFinishedWorkersLocked();
  void EnqueueReply(const std::shared_ptr<ClientChannel>& channel,
                    std::vector<uint8_t> frame);
  void HandleClient(std::shared_ptr<ClientChannel> channel,
                    uint64_t connection_id,
                    int32_t peer_pid,
                    std::shared_ptr<std::atomic<bool>> done_flag);
  static bool VerifyPeerSameUid(int client_fd, int32_t* out_peer_pid = nullptr);

  std::string socket_path_;
  ClientRequestHandler client_handler_;
  ConnectCallback on_connect_events_;
  DisconnectCallback on_disconnect_;

  int listen_fd_ = -1;
  int wake_pipe_[2] = {-1, -1};
  std::atomic<bool> running_{false};
  std::atomic<uint64_t> next_connection_id_{1};
  std::thread accept_thread_;
  std::thread writer_thread_;

  std::mutex clients_mu_;
  std::vector<std::shared_ptr<ClientChannel>> clients_;
  std::vector<WorkerSlot> workers_;
};

}  // namespace agent_kernel::core

#endif  // CHROME_BROWSER_AGENT_KERNEL_CORE_UDS_POSIX_SERVER_H_
