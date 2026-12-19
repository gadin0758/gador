#include "uds_posix_server.h"

#include <cerrno>
#include <cstring>
#include <filesystem>

#include <fcntl.h>
#include <poll.h>
#include <sys/socket.h>
#include <sys/stat.h>
#include <sys/un.h>
#include <unistd.h>

#include "protocol_framing.h"

namespace agent_kernel::core {

UdsPosixServer::ClientChannel::ClientChannel(int socket_fd, uint64_t id)
    : connection_id(id), fd(socket_fd) {}

UdsPosixServer::ClientChannel::~ClientChannel() {
  if (fd >= 0) {
    ::close(fd);
    fd = -1;
  }
}

UdsPosixServer::UdsPosixServer(std::string socket_path,
                               RequestHandler handler,
                               ConnectCallback on_connect_events)
    : socket_path_(std::move(socket_path)),
      client_handler_(
          [h = std::move(handler)](uint64_t, int32_t, const std::string& req) {
            return h ? h(req) : std::string();
          }),
      on_connect_events_(std::move(on_connect_events)) {}

UdsPosixServer::UdsPosixServer(std::string socket_path,
                               ClientRequestHandler client_handler,
                               ConnectCallback on_connect_events,
                               DisconnectCallback on_disconnect)
    : socket_path_(std::move(socket_path)),
      client_handler_(std::move(client_handler)),
      on_connect_events_(std::move(on_connect_events)),
      on_disconnect_(std::move(on_disconnect)) {}

UdsPosixServer::~UdsPosixServer() {
  Stop();
}

bool UdsPosixServer::Start(std::string* out_error) {
  if (running_.load()) {
    return true;
  }

  std::filesystem::path sock_path(socket_path_);
  std::error_code ec;
  if (sock_path.has_parent_path()) {
    std::filesystem::create_directories(sock_path.parent_path(), ec);
    ::chmod(sock_path.parent_path().c_str(), 0700);
  }
  ::unlink(socket_path_.c_str());

  if (::pipe2(wake_pipe_, O_NONBLOCK | O_CLOEXEC) < 0) {
    if (out_error) *out_error = std::strerror(errno);
    return false;
  }

  listen_fd_ = ::socket(AF_UNIX, SOCK_STREAM | SOCK_CLOEXEC, 0);
  if (listen_fd_ < 0) {
    if (out_error) *out_error = std::strerror(errno);
    ::close(wake_pipe_[0]);
    ::close(wake_pipe_[1]);
    wake_pipe_[0] = wake_pipe_[1] = -1;
    return false;
  }

  sockaddr_un addr{};
  addr.sun_family = AF_UNIX;
  if (socket_path_.size() >= sizeof(addr.sun_path)) {
    ::close(listen_fd_);
    listen_fd_ = -1;
    ::close(wake_pipe_[0]);
    ::close(wake_pipe_[1]);
    wake_pipe_[0] = wake_pipe_[1] = -1;
    if (out_error) *out_error = "Unix domain socket path exceeds sun_path limit";
    return false;
  }
  std::strncpy(addr.sun_path, socket_path_.c_str(), sizeof(addr.sun_path) - 1);

  if (::bind(listen_fd_, reinterpret_cast<sockaddr*>(&addr), sizeof(addr)) < 0) {
    if (out_error) *out_error = std::strerror(errno);
    ::close(listen_fd_);
    listen_fd_ = -1;
    ::close(wake_pipe_[0]);
    ::close(wake_pipe_[1]);
    wake_pipe_[0] = wake_pipe_[1] = -1;
    return false;
  }

  // Enforce strict 0600 permissions before accepting any connection.
  if (::chmod(socket_path_.c_str(), 0600) < 0) {
    if (out_error) *out_error = std::strerror(errno);
    ::close(listen_fd_);
    listen_fd_ = -1;
    ::close(wake_pipe_[0]);
    ::close(wake_pipe_[1]);
    wake_pipe_[0] = wake_pipe_[1] = -1;
    ::unlink(socket_path_.c_str());
    return false;
  }

  if (::listen(listen_fd_, 32) < 0) {
    if (out_error) *out_error = std::strerror(errno);
    ::close(listen_fd_);
    listen_fd_ = -1;
    ::close(wake_pipe_[0]);
    ::close(wake_pipe_[1]);
    wake_pipe_[0] = wake_pipe_[1] = -1;
    ::unlink(socket_path_.c_str());
    return false;
  }

  running_.store(true);
  writer_thread_ = std::thread(&UdsPosixServer::WriterLoop, this);
  accept_thread_ = std::thread(&UdsPosixServer::AcceptLoop, this);
  return true;
}

void UdsPosixServer::Stop() {
  if (!running_.exchange(false)) {
    return;
  }
  if (listen_fd_ >= 0) {
    ::shutdown(listen_fd_, SHUT_RDWR);
    ::close(listen_fd_);
    listen_fd_ = -1;
  }
  if (accept_thread_.joinable()) {
    accept_thread_.join();
  }

  std::vector<WorkerSlot> to_join;
  {
    std::lock_guard<std::mutex> lock(clients_mu_);
    for (const auto& c : clients_) {
      c->dead.store(true, std::memory_order_release);
      ::shutdown(c->fd, SHUT_RDWR);
    }
    to_join = std::move(workers_);
    workers_.clear();
  }
  WakeWriter();
  if (writer_thread_.joinable()) {
    writer_thread_.join();
  }
  for (auto& w : to_join) {
    if (w.thread.joinable()) {
      w.thread.join();
    }
  }
  {
    std::lock_guard<std::mutex> lock(clients_mu_);
    clients_.clear();
  }
  if (wake_pipe_[0] >= 0) {
    ::close(wake_pipe_[0]);
    wake_pipe_[0] = -1;
  }
  if (wake_pipe_[1] >= 0) {
    ::close(wake_pipe_[1]);
    wake_pipe_[1] = -1;
  }
  ::unlink(socket_path_.c_str());
}

void UdsPosixServer::WakeWriter() {
  if (wake_pipe_[1] >= 0) {
    const uint8_t b = 1;
    ssize_t ignored = ::write(wake_pipe_[1], &b, 1);
    (void)ignored;
  }
}

void UdsPosixServer::ReapFinishedWorkersLocked() {
  for (auto it = workers_.begin(); it != workers_.end();) {
    if (it->done && it->done->load(std::memory_order_acquire)) {
      if (it->thread.joinable()) {
        it->thread.join();
      }
      it = workers_.erase(it);
    } else {
      ++it;
    }
  }
}

void UdsPosixServer::EnqueueReply(const std::shared_ptr<ClientChannel>& channel,
                                  std::vector<uint8_t> frame) {
  if (!channel || frame.empty() || channel->dead.load(std::memory_order_acquire)) {
    return;
  }
  {
    std::lock_guard<std::mutex> lock(channel->mu);
    channel->reply_queue.push_back(std::move(frame));
  }
  WakeWriter();
}

void UdsPosixServer::MarkAgent(uint64_t connection_id) {
  std::lock_guard<std::mutex> lock(clients_mu_);
  for (const auto& c : clients_) {
    if (c->connection_id == connection_id) {
      c->agent = true;
      return;
    }
  }
}

void UdsPosixServer::SendEventTo(uint64_t connection_id,
                                 const std::string& event_json) {
  QueueEvent(connection_id, event_json);
}

void UdsPosixServer::Broadcast(const std::string& event_json) {
  QueueEvent(std::nullopt, event_json);
}

void UdsPosixServer::QueueEvent(std::optional<uint64_t> recipient,
                                const std::string& event_json) {
  auto frame = EncodeFrame(event_json);
  if (frame.empty() || !running_.load(std::memory_order_acquire)) {
    return;
  }
  // Enqueue into each client's bounded outbound queue without ever performing
  // socket syscalls on the caller (Chromium UI) thread. Slow/stalled readers
  // drop excess whole broadcast frames without corrupting framing or killing
  // healthy clients during burst CDP events (e.g. Network.enable).
  bool any_enqueued = false;
  {
    std::lock_guard<std::mutex> lock(clients_mu_);
    for (const auto& c : clients_) {
      if (!c || c->dead.load(std::memory_order_acquire)) continue;
      if (recipient && (*recipient == 0 ? c->agent : c->connection_id != *recipient))
        continue;
      std::lock_guard<std::mutex> qlock(c->mu);
      if (frame.size() > kMaxEventQueueBytes) {
        continue;
      }
      while (!c->event_queue.empty() &&
             (c->event_queue.size() >= kMaxEventQueueFrames ||
              c->event_queue_bytes + frame.size() > kMaxEventQueueBytes)) {
        c->event_queue_bytes -= c->event_queue.front().size();
        c->event_queue.pop_front();
      }
      c->event_queue_bytes += frame.size();
      c->event_queue.push_back(frame);
      any_enqueued = true;
    }
  }
  if (any_enqueued) {
    WakeWriter();
  }
}

void UdsPosixServer::WriterLoop() {
  std::vector<std::shared_ptr<ClientChannel>> snapshot;
  std::vector<std::shared_ptr<ClientChannel>> active_clients;
  std::vector<pollfd> pfds;

  while (running_.load(std::memory_order_acquire)) {
    snapshot.clear();
    {
      std::lock_guard<std::mutex> lock(clients_mu_);
      snapshot = clients_;
    }

    active_clients.clear();
    pfds.clear();
    pfds.push_back(pollfd{wake_pipe_[0], POLLIN, 0});

    for (auto& c : snapshot) {
      if (!c || c->dead.load(std::memory_order_acquire)) {
        continue;
      }
      bool has_pending = !c->active_frame.empty();
      if (!has_pending) {
        std::lock_guard<std::mutex> qlock(c->mu);
        has_pending = !c->reply_queue.empty() || !c->event_queue.empty();
      }
      if (has_pending) {
        active_clients.push_back(c);
        pfds.push_back(pollfd{c->fd, POLLOUT, 0});
      }
    }

    int rc = ::poll(pfds.data(), pfds.size(), 250);
    if (rc < 0) {
      if (errno == EINTR) continue;
      break;
    }
    if (rc == 0) {
      continue;
    }

    if (pfds[0].revents & POLLIN) {
      uint8_t drain[64];
      while (::read(wake_pipe_[0], drain, sizeof(drain)) > 0) {}
    }

    for (size_t i = 0; i < active_clients.size(); ++i) {
      const short revents = pfds[i + 1].revents;
      if (revents == 0) continue;
      auto& c = active_clients[i];
      if (c->dead.load(std::memory_order_acquire)) continue;

      if (revents & (POLLERR | POLLHUP | POLLNVAL)) {
        c->dead.store(true, std::memory_order_release);
        ::shutdown(c->fd, SHUT_RDWR);
        continue;
      }

      if (!(revents & POLLOUT)) continue;

      // Drain queued frames non-blockingly until queue empty or EAGAIN.
      // Always finish active_frame first, then prioritize reply_queue over
      // event_queue so RPC replies are never starved by CDP event bursts.
      while (!c->dead.load(std::memory_order_acquire)) {
        if (c->active_frame.empty()) {
          std::lock_guard<std::mutex> qlock(c->mu);
          if (!c->reply_queue.empty()) {
            c->active_frame = std::move(c->reply_queue.front());
            c->reply_queue.pop_front();
            c->active_offset = 0;
          } else if (!c->event_queue.empty()) {
            c->active_frame = std::move(c->event_queue.front());
            c->event_queue_bytes -= c->active_frame.size();
            c->event_queue.pop_front();
            c->active_offset = 0;
          } else {
            break;
          }
        }

        const uint8_t* ptr = c->active_frame.data() + c->active_offset;
        const size_t remaining = c->active_frame.size() - c->active_offset;
        ssize_t n = ::send(c->fd, ptr, remaining, MSG_NOSIGNAL | MSG_DONTWAIT);
        if (n > 0) {
          c->active_offset += static_cast<size_t>(n);
          if (c->active_offset >= c->active_frame.size()) {
            c->active_frame.clear();
            c->active_offset = 0;
          }
          continue;
        }
        if (n < 0 && errno == EINTR) {
          continue;
        }
        if (n < 0 && (errno == EAGAIN || errno == EWOULDBLOCK)) {
          // Kernel send buffer temporarily full; retain active_frame and
          // active_offset intact and resume on next POLLOUT without closing!
          break;
        }
        // Hard transport error (EPIPE / ECONNRESET / EBADF).
        c->dead.store(true, std::memory_order_release);
        ::shutdown(c->fd, SHUT_RDWR);
        break;
      }
    }
  }
}

void UdsPosixServer::AcceptLoop() {
  while (running_.load()) {
    int client_fd = ::accept4(listen_fd_, nullptr, nullptr, SOCK_CLOEXEC);
    if (client_fd < 0) {
      if (errno == EINTR) continue;
      break;
    }
    int32_t peer_pid = 0;
    if (!VerifyPeerSameUid(client_fd, &peer_pid)) {
      ::close(client_fd);
      continue;
    }
    // Give UDS client generous send buffer headroom for CDP bursts.
    int sndbuf = 1024 * 1024;
    ::setsockopt(client_fd, SOL_SOCKET, SO_SNDBUF, &sndbuf, sizeof(sndbuf));

    const uint64_t conn_id = next_connection_id_.fetch_add(1);
    {
      std::lock_guard<std::mutex> lock(clients_mu_);
      ReapFinishedWorkersLocked();
      if (clients_.size() >= kMaxConcurrentClients) {
        ::close(client_fd);
        continue;
      }
      auto channel = std::make_shared<ClientChannel>(client_fd, conn_id);
      clients_.push_back(channel);
      auto done_flag = std::make_shared<std::atomic<bool>>(false);
      WorkerSlot slot;
      slot.fd = client_fd;
      slot.done = done_flag;
      slot.thread = std::thread(&UdsPosixServer::HandleClient, this,
                                std::move(channel), conn_id, peer_pid,
                                done_flag);
      workers_.push_back(std::move(slot));
    }
  }
}

void UdsPosixServer::HandleClient(
    std::shared_ptr<ClientChannel> channel,
    uint64_t connection_id,
    int32_t peer_pid,
    std::shared_ptr<std::atomic<bool>> done_flag) {
  if (on_connect_events_) {
    for (const auto& evt : on_connect_events_()) {
      auto frame = EncodeFrame(evt);
      if (!frame.empty()) {
        EnqueueReply(channel, std::move(frame));
      }
    }
  }

  FrameDecoder decoder;
  uint8_t buf[8192];
  while (running_.load() && !channel->dead.load(std::memory_order_acquire)) {
    ssize_t n = ::read(channel->fd, buf, sizeof(buf));
    if (n <= 0) {
      if (n < 0 && errno == EINTR) continue;
      break;
    }
    auto res = decoder.Push(buf, static_cast<size_t>(n));
    if (!res.ok) {
      break;
    }
    for (const auto& req : res.frames) {
      std::string reply =
          client_handler_ ? client_handler_(connection_id, peer_pid, req)
                          : std::string();
      if (!reply.empty()) {
        auto frame = EncodeFrame(reply);
        if (!frame.empty()) {
          EnqueueReply(channel, std::move(frame));
        }
      }
    }
  }

  channel->dead.store(true, std::memory_order_release);
  ::shutdown(channel->fd, SHUT_RDWR);

  if (on_disconnect_) {
    on_disconnect_(connection_id);
  }
  {
    std::lock_guard<std::mutex> lock(clients_mu_);
    for (auto it = clients_.begin(); it != clients_.end(); ++it) {
      if (it->get() == channel.get()) {
        clients_.erase(it);
        break;
      }
    }
  }
  // Wake WriterLoop so it promptly drops any local shared_ptr to this channel
  // and ~ClientChannel() closes fd once zero references remain.
  WakeWriter();

  if (done_flag) {
    done_flag->store(true, std::memory_order_release);
  }
}

// static
bool UdsPosixServer::VerifyPeerSameUid(int client_fd, int32_t* out_peer_pid) {
#if defined(__linux__)
  ucred cred{};
  socklen_t len = sizeof(cred);
  if (::getsockopt(client_fd, SOL_SOCKET, SO_PEERCRED, &cred, &len) != 0) {
    return false;
  }
  if (out_peer_pid) {
    *out_peer_pid = static_cast<int32_t>(cred.pid);
  }
  return cred.uid == ::geteuid();
#else
  (void)client_fd;
  if (out_peer_pid) {
    *out_peer_pid = 0;
  }
  return true;
#endif
}

}  // namespace agent_kernel::core
