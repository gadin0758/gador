#include <atomic>
#include <chrono>
#include <csignal>
#include <cstdlib>
#include <iostream>
#include <string>
#include <thread>

#include "kernel/core/rpc_router.h"
#include "kernel/core/uds_posix_server.h"

namespace {

std::atomic<bool> g_stop{false};

void HandleSignal(int) {
  g_stop.store(true);
}

}  // namespace

// Standalone native C++20 UDS Kernel Daemon using the exact same
// UdsPosixServer + RpcRouter + KernelState that runs inside Chromium 158.
// Used for cross-language C++ <-> Node P0/P1 regression gate verification.
int main(int argc, char** argv) {
  std::string socket_path = "/tmp/gador-daemon.sock";
  bool view_mount_available = false;
  bool socket_arg_set = false;
  for (int i = 1; i < argc; ++i) {
    std::string arg = argv[i];
    if (arg == "--view-mount-available") {
      view_mount_available = true;
    } else if (!socket_arg_set) {
      socket_path = std::move(arg);
      socket_arg_set = true;
    }
  }
  if (!socket_arg_set) {
    if (const char* env_sock = std::getenv("AGENT_KERNEL_SOCKET");
        env_sock && env_sock[0] != '\0') {
      socket_path = env_sock;
    }
  }

  std::signal(SIGINT, HandleSignal);
  std::signal(SIGTERM, HandleSignal);

  agent_kernel::core::UdsPosixServer* server_ptr = nullptr;
  agent_kernel::core::RpcRouter router(
      [&server_ptr](const std::string& event_json) {
        if (server_ptr) {
          server_ptr->Broadcast(event_json);
        }
      },
      agent_kernel::core::RuntimeMode::kDaemon);
  // 独立无界面核心守护进程默认无显示环境，诚实声明不可挂载视图；
  // 仅当显式传入 --view-mount-available（回归测试）时启用模拟挂载。
  router.SetViewMountAvailable(view_mount_available);

  // Seed one simulated personal session cookie for dual-auth E2E verification.
  router.SeedPersonalCookie("ba_session", "personal_logged_in_token");

  agent_kernel::core::UdsPosixServer server(
      socket_path,
      [&router](uint64_t conn_id, int32_t peer_pid, const std::string& req) {
        return router.HandleClientRequestJson(conn_id, peer_pid, req);
      },
      [&router]() { return router.BuildReconnectReplayEvents(); },
      [&router](uint64_t conn_id) { router.OnClientDisconnected(conn_id); });
  server_ptr = &server;

  std::string err;
  if (!server.Start(&err)) {
    std::cerr << "Failed to start C++ UDS kernel daemon: " << err << "\n";
    return 1;
  }

  std::cout << "READY " << socket_path << std::endl;
  int sweep_ticks = 0;
  while (!g_stop.load()) {
    std::this_thread::sleep_for(std::chrono::milliseconds(50));
    if (++sweep_ticks >= 40) {
      sweep_ticks = 0;
      router.SweepExpiredLeases();
    }
  }
  server.Stop();
  return 0;
}
