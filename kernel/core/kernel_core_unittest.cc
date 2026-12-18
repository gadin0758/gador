#include <atomic>
#include <cassert>
#include <chrono>
#include <cstdint>
#include <cstdlib>
#include <cstring>
#include <filesystem>
#include <fstream>
#include <iostream>
#include <sstream>
#include <string>
#include <string_view>
#include <thread>
#include <vector>

#include <sys/socket.h>
#include <sys/stat.h>
#include <sys/un.h>
#include <unistd.h>

#include "kernel/core/auth_status.h"
#include "kernel/core/hardware_profile_policy.h"
#include "kernel/core/kernel_state.h"
#include "kernel/core/page_lifecycle_policy.h"
#include "kernel/core/process_tree_memory.h"
#include "kernel/core/protocol_framing.h"
#include "kernel/core/rpc_router.h"
#include "kernel/core/security_guard.h"
#include "kernel/core/uds_posix_server.h"

namespace {

using namespace agent_kernel::core;

void TestFramingFragmentedAndCoalesced() {
  FrameDecoder decoder;
  auto f1 = EncodeFrame(R"({"id":1,"method":"agent.capabilities"})");
  auto f2 = EncodeFrame(R"({"id":2,"method":"space.create","params":{"name":"中文空间"}})");
  std::vector<uint8_t> combined;
  combined.insert(combined.end(), f1.begin(), f1.end());
  combined.insert(combined.end(), f2.begin(), f2.end());

  std::vector<std::string> decoded;
  for (size_t i = 0; i < combined.size(); i += 3) {
    size_t chunk = std::min<size_t>(3, combined.size() - i);
    auto res = decoder.Push(combined.data() + i, chunk);
    assert(res.ok);
    for (auto& s : res.frames) {
      decoded.push_back(std::move(s));
    }
  }
  assert(decoded.size() == 2);
  assert(decoded[0] == R"({"id":1,"method":"agent.capabilities"})");
  assert(decoded[1].find("中文空间") != std::string::npos);

  // Oversized frame header must fail cleanly.
  uint8_t bad_header[4] = {0xFF, 0x00, 0x00, 0x00};
  auto bad = decoder.Push(bad_header, sizeof(bad_header));
  assert(!bad.ok);
  std::cout << "[PASS] C++20 framing fragmented/coalesced + 64MiB guard\n";
}

void TestP0SpaceLifecycleHotMountTakeoverDialogs() {
  KernelState state;
  std::string shared = state.CreateSpace("work", AuthMode::kShared);
  std::string priv = state.CreateSpace("secret", AuthMode::kPrivate);

  // Reject zero viewport.
  PageInfo bad_page;
  auto zero_vp = state.OpenPage(shared, "https://example.com", Viewport{0, 0}, &bad_page);
  assert(!zero_vp.ok && zero_vp.error_code == "ERR_INVALID_PARAMS");

  PageInfo page;
  assert(state.OpenPage(shared, "https://example.com", std::nullopt, &page).ok);
  assert(page.viewport.width == 1280 && page.viewport.height == 800);
  assert(!page.view_attached);
  assert(!page.in_personal_tab_strip);

  // Out-of-scope target rejection (personal tab cannot be touched).
  auto oos = state.AuthorizeAgentMutation("personal_tab_1");
  assert(!oos.ok && oos.error_code == "ERR_TARGET_OUT_OF_SCOPE");

  // 50x hot attach/detach stress cycle.
  for (uint64_t i = 1; i <= 50; ++i) {
    PageInfo p_out;
    ControlState c_out;
    assert(state.AttachView(page.page_id, false, &p_out, &c_out).ok);
    assert(p_out.view_attached);
    assert(p_out.mount_count == i);
    assert(c_out == ControlState::kUserObserving);

    assert(state.DetachView(page.page_id, &p_out, &c_out).ok);
    assert(!p_out.view_attached);
    assert(c_out == ControlState::kAgentRunning);
  }

  // Active user takeover freezes Agent writes immediately.
  ControlState after_interactive;
  assert(state.AttachView(page.page_id, true, nullptr, &after_interactive).ok);
  assert(after_interactive == ControlState::kUserActive);

  auto blocked = state.AuthorizeAgentMutation(page.page_id);
  assert(!blocked.ok && blocked.error_code == "ERR_HUMAN_IN_CONTROL");

  assert(state.ReleaseTakeover(shared).ok);
  assert(state.AuthorizeAgentMutation(page.page_id).ok);

  // Popup capture stays inside owning AgentSpace.
  PageInfo popup;
  assert(state.CapturePopupPage(page.page_id, "https://example.com/pop", &popup).ok);
  assert(popup.space_id == shared);
  assert(!popup.in_personal_tab_strip);

  // Non-blocking JS dialog survives across client reconnects.
  assert(state.RecordDialogOpened(page.page_id, {"prompt", "enter code", "123", page.url}).ok);
  auto open_dialogs = state.ListOpenDialogs();
  assert(open_dialogs.size() == 1 && open_dialogs[0].first == page.page_id);

  std::string handled_type;
  assert(state.HandleDialog(page.page_id, true, "999", &handled_type).ok);
  assert(handled_type == "prompt");
  assert(state.ListOpenDialogs().empty());

  std::vector<std::string> closed;
  assert(state.CloseSpace(shared, &closed).ok);
  assert(closed.size() == 2);
  assert(state.CloseSpace(priv).ok);
  std::cout << "[PASS] C++20 P0 space/50x-hot-mount/takeover/popup/dialog invariants\n";
}

void TestP1IndependentVpnAndFailClosed() {
  KernelState state;
  std::string shared = state.CreateSpace("s", AuthMode::kShared);
  std::string priv = state.CreateSpace("p", AuthMode::kPrivate);

  TunnelPolicy browser_vpn;
  browser_vpn.scope = "browser";
  browser_vpn.mode = RouteMode::kStrictTunnel;
  browser_vpn.endpoint = "socks5://127.0.0.1:10808";
  browser_vpn.doh_server = "https://dns.quad9.net/dns-query";
  browser_vpn.fail_closed = true;

  TunnelPolicy effective;
  assert(state.SetTunnelPolicy(browser_vpn, &effective).ok);
  assert(effective.os_proxy_disabled);
  assert(effective.webrtc_policy == "disable_non_proxied_udp");
  assert(KernelState::ComputeEffectiveProxyRule(effective) == "socks5://127.0.0.1:10808");

  // Shared space cannot override browser tunnel (prevents dual-IP risk).
  TunnelPolicy shared_override = browser_vpn;
  shared_override.scope = "space:" + shared;
  auto reject_shared = state.SetTunnelPolicy(shared_override);
  assert(!reject_shared.ok && reject_shared.error_code == "ERR_INVALID_PARAMS");

  // Private space CAN bind an independent tunnel.
  TunnelPolicy priv_override = browser_vpn;
  priv_override.scope = "space:" + priv;
  priv_override.endpoint = "socks5://127.0.0.1:10809";
  assert(state.SetTunnelPolicy(priv_override).ok);

  // Drop browser tunnel -> strict_tunnel + fail_closed MUST block traffic & compute blackhole rule.
  assert(state.SetTunnelHealth("browser", false).ok);
  auto blocked_shared = state.CheckNetworkAllowedForSpace(shared);
  assert(!blocked_shared.ok &&
         blocked_shared.error_code == "ERR_TUNNEL_DISCONNECTED_FAIL_CLOSED");

  auto statuses = state.GetTunnelStatuses("browser");
  assert(statuses.size() == 1);
  assert(statuses[0].ipv6_policy == "disable");
  assert(KernelState::ComputeEffectiveProxyRule(statuses[0]) == "PROXY 0.0.0.0:0");

  // Private space with its own healthy tunnel stays operational.
  assert(state.CheckNetworkAllowedForSpace(priv).ok);

  // Verify on-demand IPv6 policy opt-in and strict validation.
  TunnelPolicy v6_opt_in;
  v6_opt_in.scope = "space:" + priv;
  v6_opt_in.mode = RouteMode::kStrictTunnel;
  v6_opt_in.endpoint = "socks5://127.0.0.1:10809";
  v6_opt_in.ipv6_policy = "auto";
  v6_opt_in.fail_closed = true;
  TunnelPolicy v6_eff;
  assert(state.SetTunnelPolicy(v6_opt_in, &v6_eff).ok);
  assert(v6_eff.ipv6_policy == "auto");

  TunnelPolicy v6_bad = v6_opt_in;
  v6_bad.ipv6_policy = "invalid_v6";
  auto bad_v6_res = state.SetTunnelPolicy(v6_bad);
  assert(!bad_v6_res.ok && bad_v6_res.error_code == "ERR_INVALID_PARAMS");

  assert(state.SetTunnelHealth("browser", true).ok);
  assert(state.CheckNetworkAllowedForSpace(shared).ok);
  std::cout << "[PASS] C++20 P1 independent VPN + IPv6 optimization + Fail-Closed Kill-Switch invariants\n";
}

void TestPosixUds0600AndPeerCred() {
  std::string sock_dir = "/tmp/gador-cpp-test-" + std::to_string(::getpid());
  std::string sock_path = sock_dir + "/ctl.sock";

  UdsPosixServer server(
      sock_path,
      [](const std::string& req) -> std::string {
        return std::string(R"({"ok":true,"echo":)") + req + "}";
      },
      []() -> std::vector<std::string> {
        return {R"({"event":"dialog.opened","params":{"replayed":true}})"};
      });

  std::string err;
  assert(server.Start(&err));

  // Verify strict 0600 socket permissions on disk.
  struct stat st {};
  assert(::stat(sock_path.c_str(), &st) == 0);
  assert((st.st_mode & 0777) == 0600);

  // Connect via POSIX AF_UNIX client (same UID passes SO_PEERCRED).
  int fd = ::socket(AF_UNIX, SOCK_STREAM, 0);
  assert(fd >= 0);
  sockaddr_un addr{};
  addr.sun_family = AF_UNIX;
  std::strncpy(addr.sun_path, sock_path.c_str(), sizeof(addr.sun_path) - 1);
  assert(::connect(fd, reinterpret_cast<sockaddr*>(&addr), sizeof(addr)) == 0);

  // Send a fragmented frame (2 bytes at a time) and verify replay event + RPC reply.
  auto req_frame = EncodeFrame(R"({"id":7,"method":"agent.capabilities"})");
  for (size_t i = 0; i < req_frame.size(); i += 2) {
    size_t chunk = std::min<size_t>(2, req_frame.size() - i);
    ssize_t w = ::write(fd, req_frame.data() + i, chunk);
    assert(w == static_cast<ssize_t>(chunk));
  }

  FrameDecoder decoder;
  std::vector<std::string> received;
  uint8_t buf[1024];
  while (received.size() < 2) {
    ssize_t n = ::read(fd, buf, sizeof(buf));
    assert(n > 0);
    auto res = decoder.Push(buf, static_cast<size_t>(n));
    assert(res.ok);
    for (auto& s : res.frames) {
      received.push_back(std::move(s));
    }
  }
  assert(received[0].find("replayed") != std::string::npos);
  assert(received[1].find("agent.capabilities") != std::string::npos);

  ::close(fd);
  server.Stop();
  std::filesystem::remove_all(sock_dir);
  std::cout << "[PASS] C++20 POSIX UDS 0600 + SO_PEERCRED + replay + fragmented RPC\n";
}

void TestCredentialAndPaymentSecurityGuard() {
  // 1. Internal password manager, payment settings, and local files are hard-blocked.
  assert(CheckAgentUrlPolicy("chrome://password-manager/passwords").verdict ==
         SecurityVerdict::kDenyDomain);
  assert(CheckAgentUrlPolicy("chrome://settings/payments").verdict ==
         SecurityVerdict::kDenyDomain);
  assert(CheckAgentUrlPolicy("file:///home/user/.config/gador/Default/Login Data").verdict ==
         SecurityVerdict::kDenyDomain);
  assert(CheckAgentUrlPolicy("view-source:chrome://settings/passwords").verdict ==
         SecurityVerdict::kDenyDomain);
  assert(CheckAgentUrlPolicy("https://example.com/docs").Allowed());

  // 2. Sensitive CDP domains/methods (Autofill/WebAuthn/FedCm/setFileInputFiles) blocked.
  assert(CheckCdpPolicy("Autofill.trigger", "{}", "https://example.com", false).verdict ==
         SecurityVerdict::kDenyDomain);
  assert(CheckCdpPolicy("WebAuthn.enable", "{}", "https://example.com", false).verdict ==
         SecurityVerdict::kDenyDomain);
  assert(CheckCdpPolicy("DOM.setFileInputFiles", "{}", "https://example.com", false).verdict ==
         SecurityVerdict::kDenyDomain);
  assert(CheckCdpPolicy("Page.navigate", R"({"url":"chrome://settings/payments"})",
                        "https://example.com", false).verdict ==
         SecurityVerdict::kDenyDomain);

  // 3. Password focus, payment checkout URL, or password/card JS forces USER_ACTIVE takeover.
  assert(CheckCdpPolicy("Input.insertText", R"({"text":"secret"})",
                        "https://example.com/login", true).verdict ==
         SecurityVerdict::kRequireHumanTakeover);
  assert(CheckCdpPolicy("Page.captureScreenshot", "{}",
                        "https://example.com/login", true).verdict ==
         SecurityVerdict::kRequireHumanTakeover);
  assert(CheckCdpPolicy("Input.insertText", R"({"text":"4111"})",
                        "https://checkout.stripe.com/c/pay/cs_test", false).verdict ==
         SecurityVerdict::kRequireHumanTakeover);
  assert(CheckCdpPolicy("Runtime.evaluate",
                        R"({"expression":"document.querySelector('input[type=\"password\"]').value"})",
                        "https://example.com", false).verdict ==
         SecurityVerdict::kRequireHumanTakeover);

  // 4. End-to-end via RpcRouter: forced takeover freezes the space into USER_ACTIVE.
  RpcRouter router;
  auto sp_reply = router.HandleRequestJson(
      R"({"id":1,"method":"space.create","params":{"name":"sec","authMode":"shared"}})");
  assert(sp_reply.find("sp_1") != std::string::npos);

  auto bad_open = router.HandleRequestJson(
      R"({"id":2,"method":"page.open","params":{"spaceId":"sp_1","url":"chrome://settings/payments"}})");
  assert(bad_open.find("ERR_DOMAIN_DENIED") != std::string::npos);

  auto pay_open = router.HandleRequestJson(
      R"({"id":3,"method":"page.open","params":{"spaceId":"sp_1","url":"https://shop.example/checkout"}})");
  assert(pay_open.find("pg_1") != std::string::npos);

  auto blocked_pay = router.HandleRequestJson(
      R"({"id":4,"method":"cdp.send","params":{"pageId":"pg_1","cdpMethod":"Input.insertText","cdpParams":{"text":"4242"}}})");
  assert(blocked_pay.find("ERR_SENSITIVE_ACTION_REQUIRES_HUMAN") != std::string::npos);

  // Space is now frozen in USER_ACTIVE until human explicitly releases it.
  auto follow_up = router.HandleRequestJson(
      R"({"id":5,"method":"cdp.send","params":{"pageId":"pg_1","cdpMethod":"Page.captureScreenshot"}})");
  assert(follow_up.find("ERR_HUMAN_IN_CONTROL") != std::string::npos);

  std::cout << "[PASS] C++20 Credential & Payment Security Guard (storage blocked + forced USER_ACTIVE)\n";
}

void TestMultiAgentAllocationPersistentAndCrossDomainGuard() {
  // 1. Registrable domain & same-site / subdomain matching
  assert(ExtractRegistrableDomain("docs.qq.com") == "qq.com");
  assert(ExtractRegistrableDomain("sub.pan.qq.com") == "qq.com");
  assert(ExtractRegistrableDomain("a.b.example.com.cn") == "example.com.cn");
  assert(IsSameSiteOrSubdomain("https://docs.qq.com/sheet/1", "https://pan.qq.com/file"));
  assert(!IsSameSiteOrSubdomain("https://docs.qq.com/sheet/1", "https://github.com/org"));
  assert(IsSameSiteOrSubdomain("https://docs.qq.com/sheet/1", "https://github.com/org", {"github.com"}));

  // 2. Multi-agent Waiting Room, exclusive assignment, invisibility to peer agents
  KernelState state;
  std::string sid = state.CreateSpace("shared-hub", AuthMode::kShared);
  PageInfo pg;
  assert(state.OpenPage(sid, "https://docs.example.com/doc/1", std::nullopt, &pg).ok);

  auto ag_a = state.RegisterAgent("OpenCode", "mcp", /*conn=*/101, /*pid=*/0, /*now=*/1000, 30000);
  auto ag_b = state.RegisterAgent("Antigravity", "mcp", /*conn=*/102, /*pid=*/0, /*now=*/1000, 30000);
  assert(ag_a.state == "waiting");
  assert(ag_b.state == "waiting");

  // Host manually assigns pg to Agent A and marks persistent-open
  PageInfo assigned_pg;
  assert(state.AssignPage(pg.page_id, ag_a.agent_id, true, true, {}, &assigned_pg).ok);
  assert(assigned_pg.assigned_agent_id == ag_a.agent_id);
  assert(assigned_pg.persistent_open == true);

  // Agent A sees pg; Agent B CANNOT detect/probe pg in ListPagesForCaller!
  assert(state.ListPagesForCaller(std::nullopt, ag_a.agent_id, false).size() == 1);
  assert(state.ListPagesForCaller(std::nullopt, ag_b.agent_id, false).empty());
  auto blocked_b = state.AuthorizeAgentPageAccess(pg.page_id, ag_b.agent_id, false);
  assert(!blocked_b.ok && blocked_b.error_code == "ERR_PAGE_LOCKED_BY_OTHER_AGENT");
  assert(state.AuthorizeAgentPageAccess(pg.page_id, ag_a.agent_id, false).ok);

  // 3. Same-subdomain navigation allowed; cross-domain requires host approval
  assert(state.CheckCrossDomainNavigation(
      pg.page_id, ag_a.agent_id, false, "https://api.example.com/v2", 1100).ok);
  PendingNavigationApproval nav_req;
  auto xdom = state.CheckCrossDomainNavigation(
      pg.page_id, ag_a.agent_id, false, "https://other-site.org/login", 1200, &nav_req);
  assert(!xdom.ok && xdom.error_code == "ERR_CROSS_DOMAIN_REQUIRES_HOST_APPROVAL");
  assert(!nav_req.request_id.empty());
  assert(state.ListPendingNavigations().size() == 1);
  assert(state.ResolveNavigationApproval(nav_req.request_id, "allow_domain").ok);
  assert(state.CheckCrossDomainNavigation(
      pg.page_id, ag_a.agent_id, false, "https://sub.other-site.org/ok", 1300).ok);

  // 4. Crash-safe disconnect auto-releases pg back to persistent pool -> Agent B can claim!
  auto released = state.OnConnectionDisconnected(101);
  assert(released.size() == 1 && released[0] == pg.page_id);
  assert(state.ListPagesForCaller(std::nullopt, ag_b.agent_id, false).size() == 1);

  PageInfo claimed;
  bool did_claim = false;
  assert(state.ClaimPage(ag_b.agent_id, std::nullopt, &claimed, &did_claim).ok);
  assert(did_claim && claimed.assigned_agent_id == ag_b.agent_id);

  // 5. Heartbeat TTL timeout auto-recovers stale agent leases
  auto expired = state.SweepExpiredAgents(/*now_ms=*/40000, /*check_pid=*/false);
  assert(expired.size() == 1 && expired[0].second == pg.page_id);
  assert(state.GetPage(pg.page_id)->assigned_agent_id.empty());
  assert(state.GetPage(pg.page_id)->persistent_open == true);

  std::cout << "[PASS] C++20 Multi-Agent Waiting Room, Exclusive Lease, Persistent Pool & Cross-Domain Host Approval\n";
}

void TestUdsBurstBroadcastAndWebRtcPolicyValidation() {
  // 1. WebRTC policy validation: strict_tunnel mandates disable_non_proxied_udp,
  //    direct_only allows opt-in default_public_interface_only, invalid rejected.
  {
    KernelState st;
    TunnelPolicy bad;
    bad.scope = "browser";
    bad.mode = RouteMode::kDirectOnly;
    bad.webrtc_policy = "allow_anything_bogus";
    assert(!st.SetTunnelPolicy(bad).ok);

    TunnelPolicy bad_strict;
    bad_strict.scope = "browser";
    bad_strict.mode = RouteMode::kStrictTunnel;
    bad_strict.endpoint = "socks5://127.0.0.1:10808";
    bad_strict.webrtc_policy = "default_public_interface_only";
    assert(!st.SetTunnelPolicy(bad_strict).ok);

    TunnelPolicy ok_direct;
    ok_direct.scope = "browser";
    ok_direct.mode = RouteMode::kDirectOnly;
    ok_direct.webrtc_policy = "default_public_interface_only";
    TunnelPolicy eff;
    assert(st.SetTunnelPolicy(ok_direct, &eff).ok);
    assert(eff.webrtc_policy == "default_public_interface_only");
  }

  // 2. UdsPosixServer burst broadcast (simulating Bilibili + CDP Network.enable):
  //    - 1 healthy fast client + 1 paused slow consumer (never reads)
  //    - Burst 400 x 8KB frames (~3.2 MiB) rapidly from Broadcast()
  //    - Broadcast() must NOT block, healthy client must NOT be disconnected,
  //      and RPC reply must arrive promptly without frame corruption!
  const std::string sock =
      "/tmp/gador-burst-" + std::to_string(::getpid()) + ".sock";
  ::unlink(sock.c_str());

  UdsPosixServer server(sock, [](const std::string& req) {
    return std::string(R"({"id":99,"result":{"pong":true,"len":)") +
           std::to_string(req.size()) + "}}";
  });
  std::string err;
  assert(server.Start(&err));

  auto connect_client = [&]() -> int {
    int fd = ::socket(AF_UNIX, SOCK_STREAM, 0);
    assert(fd >= 0);
    sockaddr_un addr{};
    addr.sun_family = AF_UNIX;
    std::strncpy(addr.sun_path, sock.c_str(), sizeof(addr.sun_path) - 1);
    assert(::connect(fd, reinterpret_cast<sockaddr*>(&addr), sizeof(addr)) == 0);
    return fd;
  };

  int slow_fd = connect_client();  // Never reads!
  int fast_fd = connect_client();

  // Start background reader for fast_fd that collects all frames cleanly.
  std::atomic<size_t> event_frames{0};
  std::atomic<bool> got_pong{false};
  std::atomic<bool> decode_error{false};
  std::atomic<bool> stop_reader{false};
  std::thread reader([&]() {
    FrameDecoder dec;
    uint8_t buf[16384];
    while (!stop_reader.load()) {
      ssize_t n = ::recv(fast_fd, buf, sizeof(buf), 0);
      if (n <= 0) break;
      auto r = dec.Push(buf, static_cast<size_t>(n));
      if (!r.ok) {
        decode_error.store(true);
        break;
      }
      for (const auto& f : r.frames) {
        if (f.find("\"pong\":true") != std::string::npos) {
          got_pong.store(true);
        } else if (f.find("\"event\":\"cdp.event\"") != std::string::npos) {
          event_frames.fetch_add(1);
        }
      }
      if (got_pong.load() && event_frames.load() >= 400) {
        break;
      }
    }
  });

  // Allow AcceptLoop to register both clients.
  std::this_thread::sleep_for(std::chrono::milliseconds(40));

  const std::string big_payload(8000, 'x');
  const std::string evt =
      std::string(R"({"event":"cdp.event","params":{"blob":")") + big_payload +
      "\"}}";
  for (int i = 0; i < 400; ++i) {
    server.Broadcast(evt);
  }

  // Immediately send an RPC on fast_fd to verify healthy client stayed alive!
  auto ping = EncodeFrame(R"({"id":99,"method":"agent.capabilities","params":{}})");
  assert(::send(fast_fd, ping.data(), ping.size(), 0) ==
         static_cast<ssize_t>(ping.size()));

  for (int wait = 0; wait < 100 && !(got_pong.load() && event_frames.load() >= 400);
       ++wait) {
    std::this_thread::sleep_for(std::chrono::milliseconds(20));
  }
  stop_reader.store(true);
  ::shutdown(fast_fd, SHUT_RDWR);
  reader.join();
  ::close(fast_fd);
  ::close(slow_fd);
  server.Stop();
  ::unlink(sock.c_str());

  assert(!decode_error.load());
  assert(got_pong.load());
  assert(event_frames.load() == 400);
  std::cout << "[PASS] C++20 UDS Burst Broadcast (400x8KB + Slow Consumer) & WebRTC Policy Guard\n";
}

void TestPageLifecycleIdleDiscardDecision() {
  // Baseline: exactly at the idle threshold with every guard off → discard.
  PageLifecycleInput base;
  base.now_ms = 1000000;
  base.last_activity_ms = 400000;
  base.idle_threshold_ms = 600000;
  base.discard_enabled = true;
  assert(DecidePageLifecycle(base) == PageLifecycleAction::kDiscard);

  // One millisecond short of the threshold → keep.
  PageLifecycleInput almost = base;
  almost.now_ms = 999999;
  assert(DecidePageLifecycle(almost) == PageLifecycleAction::kKeep);

  // One millisecond past the threshold → discard.
  PageLifecycleInput past = base;
  past.now_ms = 1000001;
  assert(DecidePageLifecycle(past) == PageLifecycleAction::kDiscard);

  // Clock rollback: last_activity in the future counts as idle 0 → keep.
  PageLifecycleInput rollback = base;
  rollback.last_activity_ms = base.now_ms + 5000;
  assert(DecidePageLifecycle(rollback) == PageLifecycleAction::kKeep);

  // Each protection flag alone forces keep.
  PageLifecycleInput persistent = base;
  persistent.persistent_open = true;
  assert(DecidePageLifecycle(persistent) == PageLifecycleAction::kKeep);

  PageLifecycleInput attached = base;
  attached.view_attached = true;
  assert(DecidePageLifecycle(attached) == PageLifecycleAction::kKeep);

  PageLifecycleInput active = base;
  active.user_active = true;
  assert(DecidePageLifecycle(active) == PageLifecycleAction::kKeep);

  PageLifecycleInput dialog = base;
  dialog.has_open_dialog = true;
  assert(DecidePageLifecycle(dialog) == PageLifecycleAction::kKeep);

  PageLifecycleInput capturing = base;
  capturing.media_capturing = true;
  assert(DecidePageLifecycle(capturing) == PageLifecycleAction::kKeep);

  PageLifecycleInput native = base;
  native.native_tab = true;
  assert(DecidePageLifecycle(native) == PageLifecycleAction::kKeep);

  // Feature switch off → always keep, even far past the threshold.
  PageLifecycleInput disabled = base;
  disabled.discard_enabled = false;
  disabled.now_ms = base.now_ms * 10;
  assert(DecidePageLifecycle(disabled) == PageLifecycleAction::kKeep);

  // Non-positive thresholds mean "disabled" → keep.
  PageLifecycleInput zero_threshold = base;
  zero_threshold.idle_threshold_ms = 0;
  assert(DecidePageLifecycle(zero_threshold) == PageLifecycleAction::kKeep);

  PageLifecycleInput negative_threshold = base;
  negative_threshold.idle_threshold_ms = -1;
  assert(DecidePageLifecycle(negative_threshold) == PageLifecycleAction::kKeep);

  // Default-constructed input must be safe (keep).
  assert(DecidePageLifecycle(PageLifecycleInput{}) ==
         PageLifecycleAction::kKeep);

  // Config defaults.
  PageLifecycleConfig config;
  assert(config.idle_threshold_ms == 10 * 60 * 1000);
  assert(config.discard_enabled);

  std::cout << "[PASS] page lifecycle idle/discard decision + protection "
               "guards\n";
}

void TestMemoryBudgetPressureDecision() {
  MemoryBudgetInput base;
  base.now_ms = 10000;
  base.last_notify_ms = 0;
  base.min_interval_ms = 0;
  base.total_pss_bytes = 0;
  base.soft_limit_bytes = 500;
  base.hard_limit_bytes = 1000;

  // Below the soft limit → none.
  assert(DecideMemoryPressure(base) == MemoryPressureLevel::kNone);

  // Exactly at the soft limit → moderate; one byte below → none.
  MemoryBudgetInput soft_edge = base;
  soft_edge.total_pss_bytes = 500;
  assert(DecideMemoryPressure(soft_edge) == MemoryPressureLevel::kModerate);
  soft_edge.total_pss_bytes = 499;
  assert(DecideMemoryPressure(soft_edge) == MemoryPressureLevel::kNone);

  // Exactly at the hard limit → critical; one byte below → moderate.
  MemoryBudgetInput hard_edge = base;
  hard_edge.total_pss_bytes = 1000;
  assert(DecideMemoryPressure(hard_edge) == MemoryPressureLevel::kCritical);
  hard_edge.total_pss_bytes = 999;
  assert(DecideMemoryPressure(hard_edge) == MemoryPressureLevel::kModerate);

  // Minimum interval: exactly at the interval passes, one ms short is
  // suppressed even when over the hard limit.
  MemoryBudgetInput interval = base;
  interval.min_interval_ms = 500;
  interval.last_notify_ms = 9500;
  interval.total_pss_bytes = 5000;
  assert(DecideMemoryPressure(interval) == MemoryPressureLevel::kCritical);

  MemoryBudgetInput interval_short = interval;
  interval_short.last_notify_ms = 9501;
  assert(DecideMemoryPressure(interval_short) == MemoryPressureLevel::kNone);

  // last_notify in the future (clock rollback) counts as elapsed 0 → still
  // suppressed while a positive interval is configured.
  MemoryBudgetInput notify_future = interval;
  notify_future.last_notify_ms = interval.now_ms + 1234;
  assert(DecideMemoryPressure(notify_future) == MemoryPressureLevel::kNone);

  // ...but elapsed is clamped at exactly 0, so a negative interval never
  // suppresses and the pressure level is still evaluated.
  MemoryBudgetInput negative_interval = notify_future;
  negative_interval.min_interval_ms = -1;
  assert(DecideMemoryPressure(negative_interval) ==
         MemoryPressureLevel::kCritical);

  // Misconfigured soft > hard: the soft limit is clamped down to the hard
  // limit. The hard limit is never raised, so the moderate tier collapses and
  // reaching the hard limit is critical.
  MemoryBudgetInput inverted = base;
  inverted.soft_limit_bytes = 1000;
  inverted.hard_limit_bytes = 500;
  inverted.total_pss_bytes = 499;
  assert(DecideMemoryPressure(inverted) == MemoryPressureLevel::kNone);
  inverted.total_pss_bytes = 500;
  assert(DecideMemoryPressure(inverted) == MemoryPressureLevel::kCritical);
  inverted.total_pss_bytes = 999;
  assert(DecideMemoryPressure(inverted) == MemoryPressureLevel::kCritical);
  inverted.total_pss_bytes = 1000;
  assert(DecideMemoryPressure(inverted) == MemoryPressureLevel::kCritical);
  inverted.total_pss_bytes = 5000;
  assert(DecideMemoryPressure(inverted) == MemoryPressureLevel::kCritical);

  std::cout << "[PASS] memory budget soft/hard pressure + notify interval\n";
}

void TestMemoryBudgetDisabledAndNonPositiveInputs() {
  // Default-constructed input: no budget configured → never notifies.
  assert(DecideMemoryPressure(MemoryBudgetInput{}) == MemoryPressureLevel::kNone);

  MemoryBudgetInput base;
  base.now_ms = 10000;
  base.last_notify_ms = 0;
  base.min_interval_ms = 0;
  base.total_pss_bytes = 0;
  base.soft_limit_bytes = 500;
  base.hard_limit_bytes = 1000;

  // soft == hard: the moderate tier is empty; reaching the limit is critical.
  MemoryBudgetInput equal = base;
  equal.soft_limit_bytes = 1000;
  equal.hard_limit_bytes = 1000;
  equal.total_pss_bytes = 999;
  assert(DecideMemoryPressure(equal) == MemoryPressureLevel::kNone);
  equal.total_pss_bytes = 1000;
  assert(DecideMemoryPressure(equal) == MemoryPressureLevel::kCritical);

  // Non-positive hard limit → budget disabled, never notifies, no matter how
  // large the reading or the soft limit is.
  MemoryBudgetInput hard_zero = base;
  hard_zero.hard_limit_bytes = 0;
  hard_zero.total_pss_bytes = 5000;
  assert(DecideMemoryPressure(hard_zero) == MemoryPressureLevel::kNone);

  MemoryBudgetInput hard_negative = hard_zero;
  hard_negative.hard_limit_bytes = -1;
  assert(DecideMemoryPressure(hard_negative) == MemoryPressureLevel::kNone);

  MemoryBudgetInput hard_min = hard_zero;
  hard_min.hard_limit_bytes = INT64_MIN;
  assert(DecideMemoryPressure(hard_min) == MemoryPressureLevel::kNone);

  // Clamping a soft limit above the hard limit must not resurrect a disabled
  // budget.
  MemoryBudgetInput hard_zero_soft_high = hard_zero;
  hard_zero_soft_high.soft_limit_bytes = 1000;
  assert(DecideMemoryPressure(hard_zero_soft_high) ==
         MemoryPressureLevel::kNone);

  // A disabled budget stays silent even when the notify interval has elapsed.
  MemoryBudgetInput hard_zero_interval = hard_zero;
  hard_zero_interval.min_interval_ms = 500;
  assert(DecideMemoryPressure(hard_zero_interval) ==
         MemoryPressureLevel::kNone);

  // Non-positive soft limit → no moderate tier, only the hard limit remains.
  MemoryBudgetInput soft_zero = base;
  soft_zero.soft_limit_bytes = 0;
  soft_zero.total_pss_bytes = 0;
  assert(DecideMemoryPressure(soft_zero) == MemoryPressureLevel::kNone);
  soft_zero.total_pss_bytes = 999;
  assert(DecideMemoryPressure(soft_zero) == MemoryPressureLevel::kNone);
  soft_zero.total_pss_bytes = 1000;
  assert(DecideMemoryPressure(soft_zero) == MemoryPressureLevel::kCritical);

  MemoryBudgetInput soft_negative = base;
  soft_negative.soft_limit_bytes = -5;
  soft_negative.total_pss_bytes = 0;
  assert(DecideMemoryPressure(soft_negative) == MemoryPressureLevel::kNone);
  soft_negative.total_pss_bytes = 999;
  assert(DecideMemoryPressure(soft_negative) == MemoryPressureLevel::kNone);
  soft_negative.total_pss_bytes = 1000;
  assert(DecideMemoryPressure(soft_negative) ==
         MemoryPressureLevel::kCritical);

  // Negative total (e.g. a failed PSS read) → never notifies.
  MemoryBudgetInput negative_total = base;
  negative_total.total_pss_bytes = -1;
  assert(DecideMemoryPressure(negative_total) == MemoryPressureLevel::kNone);
  negative_total.total_pss_bytes = INT64_MIN;
  assert(DecideMemoryPressure(negative_total) == MemoryPressureLevel::kNone);

  // ...including when the soft limit would otherwise be exceeded by clamping
  // or when the interval has elapsed.
  MemoryBudgetInput negative_total_soft_high = negative_total;
  negative_total_soft_high.soft_limit_bytes = 5000;
  negative_total_soft_high.min_interval_ms = 500;
  assert(DecideMemoryPressure(negative_total_soft_high) ==
         MemoryPressureLevel::kNone);

  std::cout << "[PASS] memory budget disabled / non-positive input guards\n";
}

void TestElapsedMsExtremesWithoutSignedOverflow() {
  // Elapsed time must never be computed with a signed overflow (UB): extreme
  // timestamps saturate at INT64_MAX, and a rollback reads as 0.
  auto idle_action = [](int64_t now_ms, int64_t last_activity_ms,
                        int64_t threshold_ms) {
    PageLifecycleInput in;
    in.discard_enabled = true;
    in.now_ms = now_ms;
    in.last_activity_ms = last_activity_ms;
    in.idle_threshold_ms = threshold_ms;
    return DecidePageLifecycle(in);
  };

  // now - last overflows int64 (true elapsed 2^64 - 1): saturate to INT64_MAX,
  // which satisfies even the largest threshold.
  assert(idle_action(INT64_MAX, INT64_MIN, INT64_MAX) ==
         PageLifecycleAction::kDiscard);
  // True elapsed 2^63: also saturates to INT64_MAX.
  assert(idle_action(0, INT64_MIN, INT64_MAX) ==
         PageLifecycleAction::kDiscard);
  assert(idle_action(INT64_MAX, -1, INT64_MAX) ==
         PageLifecycleAction::kDiscard);
  // Exactly INT64_MAX of elapsed time, no overflow.
  assert(idle_action(INT64_MAX, 0, INT64_MAX) ==
         PageLifecycleAction::kDiscard);
  assert(idle_action(-1, INT64_MIN, INT64_MAX) ==
         PageLifecycleAction::kDiscard);

  // Rollback at either extreme → elapsed 0 → keep.
  assert(idle_action(INT64_MIN, INT64_MAX, 1) == PageLifecycleAction::kKeep);
  assert(idle_action(INT64_MIN, INT64_MIN, 1) == PageLifecycleAction::kKeep);
  assert(idle_action(INT64_MAX, INT64_MAX, 1) == PageLifecycleAction::kKeep);
  assert(idle_action(INT64_MIN, INT64_MIN + 1, 1) ==
         PageLifecycleAction::kKeep);
  assert(idle_action(INT64_MIN, 0, 1) == PageLifecycleAction::kKeep);

  // Exact boundaries next to the extremes.
  assert(idle_action(INT64_MIN + 1, INT64_MIN, 1) ==
         PageLifecycleAction::kDiscard);
  assert(idle_action(INT64_MIN + 1, INT64_MIN, 2) ==
         PageLifecycleAction::kKeep);
  assert(idle_action(INT64_MAX, INT64_MAX - 1, 1) ==
         PageLifecycleAction::kDiscard);
  assert(idle_action(INT64_MAX, INT64_MAX - 1, 2) ==
         PageLifecycleAction::kKeep);

  // Same extremes through the notify-interval gate of the memory budget.
  auto pressure = [](int64_t now_ms, int64_t last_notify_ms,
                     int64_t min_interval_ms) {
    MemoryBudgetInput in;
    in.now_ms = now_ms;
    in.last_notify_ms = last_notify_ms;
    in.min_interval_ms = min_interval_ms;
    in.total_pss_bytes = 5000;
    in.soft_limit_bytes = 500;
    in.hard_limit_bytes = 1000;
    return DecideMemoryPressure(in);
  };

  // Saturated elapsed time satisfies the largest interval → evaluated.
  assert(pressure(INT64_MAX, INT64_MIN, INT64_MAX) ==
         MemoryPressureLevel::kCritical);
  assert(pressure(0, INT64_MIN, INT64_MAX) ==
         MemoryPressureLevel::kCritical);
  assert(pressure(INT64_MAX, -1, INT64_MAX) ==
         MemoryPressureLevel::kCritical);
  // Exactly INT64_MAX of elapsed time.
  assert(pressure(INT64_MAX, 0, INT64_MAX) ==
         MemoryPressureLevel::kCritical);
  assert(pressure(-1, INT64_MIN, INT64_MAX) ==
         MemoryPressureLevel::kCritical);

  // Rollback at either extreme → elapsed 0 → suppressed.
  assert(pressure(INT64_MIN, INT64_MAX, 1) == MemoryPressureLevel::kNone);
  assert(pressure(INT64_MIN, INT64_MIN, 1) == MemoryPressureLevel::kNone);
  assert(pressure(INT64_MAX, INT64_MAX, 1) == MemoryPressureLevel::kNone);

  // Exact boundaries next to the extremes.
  assert(pressure(INT64_MIN + 1, INT64_MIN, 1) ==
         MemoryPressureLevel::kCritical);
  assert(pressure(INT64_MIN + 1, INT64_MIN, 2) ==
         MemoryPressureLevel::kNone);
  assert(pressure(INT64_MAX, INT64_MAX - 1, 1) ==
         MemoryPressureLevel::kCritical);
  assert(pressure(INT64_MAX, INT64_MAX - 1, 2) ==
         MemoryPressureLevel::kNone);
  assert(pressure(INT64_MAX, INT64_MAX - 2, 2) ==
         MemoryPressureLevel::kCritical);
  assert(pressure(INT64_MAX, INT64_MAX - 2, 3) ==
         MemoryPressureLevel::kNone);

  std::cout << "[PASS] elapsed-ms extremes saturate without signed overflow\n";
}

void TestParseIdleThresholdSeconds() {
  int64_t out = -77;

  // Valid: plain digits, zero and the documented maximum.
  assert(ParseIdleThresholdSeconds("600", &out));
  assert(out == 600);
  assert(ParseIdleThresholdSeconds("0", &out));
  assert(out == 0);
  assert(ParseIdleThresholdSeconds("86400", &out));
  assert(out == 86400);
  assert(ParseIdleThresholdSeconds("007", &out));
  assert(out == 7);
  assert(ParseIdleThresholdSeconds("0000000000000000000000000086400", &out));
  assert(out == 86400);

  // A null output pointer is rejected without dereferencing it.
  assert(!ParseIdleThresholdSeconds("600", nullptr));
  assert(!ParseIdleThresholdSeconds("", nullptr));
  assert(!ParseIdleThresholdSeconds("86401", nullptr));

  // The parser takes a string_view: views (including an embedded NUL) and
  // std::string arguments both work.
  const std::string_view view = "600";
  assert(ParseIdleThresholdSeconds(view, &out));
  assert(out == 600);
  const std::string owned = "86400";
  assert(ParseIdleThresholdSeconds(owned, &out));
  assert(out == 86400);
  out = -77;
  const std::string_view embedded_nul("600\0abc", 7);
  assert(!ParseIdleThresholdSeconds(embedded_nul, &out));
  assert(out == -77);
  out = -77;
  const std::string_view empty_view;
  assert(!ParseIdleThresholdSeconds(empty_view, &out));
  assert(out == -77);

  // Out of range: one over the maximum and int64 overflow must not write.
  out = -77;
  assert(!ParseIdleThresholdSeconds("86401", &out));
  assert(out == -77);
  assert(!ParseIdleThresholdSeconds("864000", &out));
  assert(out == -77);
  assert(!ParseIdleThresholdSeconds("99999999999999999999999", &out));
  assert(out == -77);
  assert(!ParseIdleThresholdSeconds("9223372036854775808", &out));
  assert(out == -77);

  // Malformed inputs must not write.
  const char* invalid[] = {
      "",
      " ",
      " 600",
      "600 ",
      "60 0",
      "600.5",
      "6e2",
      "-1",
      "-0",
      "+600",
      "600s",
      "abc",
      "0x10",
      "\t600",
      "600\n",
  };
  for (const char* text : invalid) {
    out = -77;
    assert(!ParseIdleThresholdSeconds(text, &out));
    assert(out == -77);
  }

  std::cout << "[PASS] idle threshold seconds parsing (digits-only, 0..86400)\n";
}

// ---------------------------------------------------------------------------
// process_tree_memory: PSS of a whole process tree from a synthetic /proc.
// ---------------------------------------------------------------------------

std::filesystem::path MakeFakeProcRoot(const char* tag) {
  const std::filesystem::path root =
      std::filesystem::temp_directory_path() /
      ("gador_fake_proc_" + std::string(tag) + "_" + std::to_string(getpid()));
  std::error_code ec;
  std::filesystem::remove_all(root, ec);
  std::filesystem::create_directories(root);
  return root;
}

void WriteFakeProcFile(const std::filesystem::path& path,
                       const std::string& content) {
  std::filesystem::create_directories(path.parent_path());
  std::ofstream out(path, std::ios::binary | std::ios::trunc);
  out << content;
}

// A realistic smaps_rollup body: Pss is always reported in kB, and the line
// sits after other fields, so the parser must find it by prefix.
std::string FakeSmapsRollup(int64_t pss_kb) {
  return "00400000-7ffd00000000 r-xp 00000000 00:00 0\n"
         "Rss:\t           " +
         std::to_string(pss_kb * 2) +
         " kB\n"
         "Pss:\t           " +
         std::to_string(pss_kb) +
         " kB\n"
         "Private_Dirty:\t           120 kB\n";
}

void WriteFakeProcess(const std::filesystem::path& root, int pid, int ppid,
                      int64_t pss_kb, const std::vector<int>& children,
                      bool with_children_file = true,
                      const std::string& comm = "fake proc") {
  const std::filesystem::path dir = root / std::to_string(pid);
  std::filesystem::create_directories(dir / "task" / std::to_string(pid));
  WriteFakeProcFile(dir / "smaps_rollup", FakeSmapsRollup(pss_kb));
  WriteFakeProcFile(dir / "stat",
                    std::to_string(pid) + " (" + comm + ") S " +
                        std::to_string(ppid) + " 1 1 0 0 -1 4194560\n");
  if (with_children_file) {
    std::string list;
    for (const int child : children) {
      list += std::to_string(child) + " ";
    }
    WriteFakeProcFile(dir / "task" / std::to_string(pid) / "children",
                      list + "\n");
  }
}

void TestProcessTreePssSumsWholeTree() {
  const std::filesystem::path root = MakeFakeProcRoot("tree");

  // 100 ─┬─ 101 ── 103
  //      └─ 102
  WriteFakeProcess(root, 100, 1, 1000, {101, 102});
  WriteFakeProcess(root, 101, 100, 200, {103});
  WriteFakeProcess(root, 102, 100, 300, {});
  WriteFakeProcess(root, 103, 101, 400, {});
  // An unrelated process that must never be counted.
  WriteFakeProcess(root, 999, 1, 777, {});

  // kB → bytes.
  assert(SumProcessTreePssBytes(root, 100) == 1900 * 1024);

  // A leaf sums to just itself.
  assert(SumProcessTreePssBytes(root, 103) == 400 * 1024);
  // A subtree sums to itself plus its descendants.
  assert(SumProcessTreePssBytes(root, 101) == 600 * 1024);
  // The unrelated process is its own root, so it is included only on request.
  assert(SumProcessTreePssBytes(root, 999) == 777 * 1024);

  // Non-process /proc entries and malformed pid names are ignored.
  std::filesystem::create_directories(root / "self");
  std::filesystem::create_directories(root / "net");
  WriteFakeProcFile(root / "self" / "smaps_rollup", FakeSmapsRollup(12345));
  std::filesystem::create_directories(root / "12ab");
  assert(SumProcessTreePssBytes(root, 100) == 1900 * 1024);

  std::error_code ec;
  std::filesystem::remove_all(root, ec);
  std::cout << "[PASS] process-tree PSS sums root + all descendants (kB→bytes)\n";
}

void TestProcessTreePssReadsAllTaskThreadsChildren() {
  const std::filesystem::path root = MakeFakeProcRoot("multitask");

  // Chromium spawns child processes from a worker thread (tid != pid), so the
  // main thread's task/<pid>/children is empty while worker threads' children
  // files list the real renderer/gpu/utility descendants.
  WriteFakeProcess(root, 500, 1, 1000, {});
  WriteFakeProcess(root, 501, 500, 250, {});
  WriteFakeProcess(root, 502, 500, 350, {});
  WriteFakeProcess(root, 503, 501, 150, {});
  WriteFakeProcFile(root / "500" / "task" / "505" / "children", "501 502\n");
  WriteFakeProcFile(root / "500" / "task" / "506" / "children", "502\n");
  WriteFakeProcFile(root / "501" / "task" / "510" / "children", "503\n");
  // Non-numeric entries under task/ must be ignored safely.
  std::filesystem::create_directories(root / "500" / "task" / "not-a-tid");

  assert(SumProcessTreePssBytes(root, 500) == 1750 * 1024);

  std::error_code ec;
  std::filesystem::remove_all(root, ec);
  std::cout << "[PASS] process-tree PSS aggregates all task/<tid>/children\n";
}

void TestProcessTreePssPpidFallbackAndJunk() {
  const std::filesystem::path root = MakeFakeProcRoot("fallback");

  // Same tree as above, but no process exposes task/<pid>/children, so the
  // walker must rebuild the tree from each stat's ppid field.
  WriteFakeProcess(root, 100, 1, 1000, {}, /*with_children_file=*/false);
  WriteFakeProcess(root, 101, 100, 200, {}, /*with_children_file=*/false,
                   "weird ) comm");
  WriteFakeProcess(root, 102, 100, 300, {}, /*with_children_file=*/false);
  WriteFakeProcess(root, 103, 101, 400, {}, /*with_children_file=*/false);
  WriteFakeProcess(root, 999, 1, 777, {}, /*with_children_file=*/false);

  assert(SumProcessTreePssBytes(root, 100) == 1900 * 1024);
  // The comm field contained a ')', which only last-paren parsing survives.
  assert(SumProcessTreePssBytes(root, 101) == 600 * 1024);

  // Mixed tree: only the root lacks a children file, so the fallback scan
  // resolves its children while every other process uses its own children
  // file — including one that carries junk tokens around the real pids.
  const std::filesystem::path mixed = MakeFakeProcRoot("mixed");
  WriteFakeProcess(mixed, 200, 1, 500, {}, /*with_children_file=*/false);
  WriteFakeProcess(mixed, 201, 200, 100, {});
  WriteFakeProcess(mixed, 202, 200, 50, {}, /*with_children_file=*/false);
  WriteFakeProcess(mixed, 203, 200, 10, {204});
  WriteFakeProcess(mixed, 204, 203, 25, {});
  WriteFakeProcFile(mixed / "203" / "task" / "203" / "children",
                    "junk 204 xyz\n");
  // A children file that is present is authoritative: 204 is reached through
  // 203's file, not through the ppid scan.
  assert(SumProcessTreePssBytes(mixed, 200) == 685 * 1024);
  assert(SumProcessTreePssBytes(mixed, 203) == 35 * 1024);

  // A stat line without the comm parentheses cannot yield a ppid: such a
  // process simply contributes no children in the fallback.
  const std::filesystem::path broken = MakeFakeProcRoot("broken");
  WriteFakeProcess(broken, 300, 1, 500, {}, /*with_children_file=*/false);
  WriteFakeProcess(broken, 301, 300, 100, {}, /*with_children_file=*/false);
  WriteFakeProcFile(broken / "301" / "stat", "301 S 300 1 1\n");
  assert(SumProcessTreePssBytes(broken, 300) == 500 * 1024);

  std::error_code ec;
  std::filesystem::remove_all(root, ec);
  std::filesystem::remove_all(mixed, ec);
  std::filesystem::remove_all(broken, ec);
  std::cout << "[PASS] process-tree PSS ppid fallback + junk-tolerant parsing\n";
}

void TestProcessTreePssUnreadableAndCycles() {
  // Invalid roots: no usable reading at all → -1.
  const std::filesystem::path root = MakeFakeProcRoot("edges");
  WriteFakeProcess(root, 100, 1, 1000, {101});
  WriteFakeProcess(root, 101, 100, 200, {});

  assert(SumProcessTreePssBytes(root, 0) == -1);
  assert(SumProcessTreePssBytes(root, -5) == -1);
  assert(SumProcessTreePssBytes(root, 4242) == -1);  // no such process dir
  assert(SumProcessTreePssBytes(root / "missing", 100) == -1);
  assert(SumProcessTreePssBytes(std::filesystem::path("/nonexistent-gador"),
                                100) == -1);

  // Root smaps_rollup unreadable → -1 even though the tree is fine.
  std::filesystem::remove(root / "100" / "smaps_rollup");
  assert(SumProcessTreePssBytes(root, 100) == -1);

  // Root smaps_rollup present but without a parsable Pss line → -1.
  const std::filesystem::path malformed = MakeFakeProcRoot("malformed");
  WriteFakeProcess(malformed, 100, 1, 1000, {});
  WriteFakeProcFile(malformed / "100" / "smaps_rollup",
                    "Rss:\t   10 kB\nPss:\n");
  assert(SumProcessTreePssBytes(malformed, 100) == -1);
  WriteFakeProcFile(malformed / "100" / "smaps_rollup",
                    "Rss:\t   10 kB\nPss:\t   abc kB\n");
  assert(SumProcessTreePssBytes(malformed, 100) == -1);
  // A kB value that would overflow int64 bytes is rejected, not wrapped.
  WriteFakeProcFile(malformed / "100" / "smaps_rollup",
                    "Pss:\t   99999999999999999999 kB\n");
  assert(SumProcessTreePssBytes(malformed, 100) == -1);

  // An unreadable descendant contributes 0 instead of failing the reading.
  const std::filesystem::path partial = MakeFakeProcRoot("partial");
  WriteFakeProcess(partial, 100, 1, 1000, {101, 102});
  WriteFakeProcess(partial, 101, 100, 200, {});
  WriteFakeProcess(partial, 102, 100, 300, {});
  std::filesystem::remove(partial / "101" / "smaps_rollup");
  assert(SumProcessTreePssBytes(partial, 100) == 1300 * 1024);
  // A descendant with a malformed Pss line is skipped the same way.
  WriteFakeProcFile(partial / "102" / "smaps_rollup", "Pss:\n");
  assert(SumProcessTreePssBytes(partial, 100) == 1000 * 1024);
  // A zero-Pss descendant is legal and adds nothing.
  WriteFakeProcFile(partial / "102" / "smaps_rollup", FakeSmapsRollup(0));
  assert(SumProcessTreePssBytes(partial, 100) == 1000 * 1024);

  // Cycles, self-references and duplicates must terminate and count once.
  const std::filesystem::path cyclic = MakeFakeProcRoot("cyclic");
  WriteFakeProcess(cyclic, 100, 1, 10, {101, 100, 101});
  WriteFakeProcess(cyclic, 101, 100, 20, {100, 102});
  WriteFakeProcess(cyclic, 102, 101, 30, {101, 100, 102});
  assert(SumProcessTreePssBytes(cyclic, 100) == 60 * 1024);
  // A children file naming a pid with no /proc directory is ignored: it adds
  // nothing and does not fail the reading.
  WriteFakeProcFile(cyclic / "102" / "task" / "102" / "children", "999999 \n");
  assert(SumProcessTreePssBytes(cyclic, 100) == 60 * 1024);

  // Saturation instead of signed overflow.
  const std::filesystem::path huge = MakeFakeProcRoot("huge");
  WriteFakeProcess(huge, 100, 1, 1, {101, 102});
  WriteFakeProcess(huge, 101, 100, 1, {});
  WriteFakeProcess(huge, 102, 100, 1, {});
  WriteFakeProcFile(huge / "100" / "smaps_rollup",
                    "Pss:\t   " + std::to_string(INT64_MAX / 1024) + " kB\n");
  WriteFakeProcFile(huge / "101" / "smaps_rollup",
                    "Pss:\t   " + std::to_string(INT64_MAX / 1024) + " kB\n");
  WriteFakeProcFile(huge / "102" / "smaps_rollup",
                    "Pss:\t   " + std::to_string(INT64_MAX / 1024) + " kB\n");
  assert(SumProcessTreePssBytes(huge, 100) == INT64_MAX);

  std::error_code ec;
  std::filesystem::remove_all(root, ec);
  std::filesystem::remove_all(malformed, ec);
  std::filesystem::remove_all(partial, ec);
  std::filesystem::remove_all(cyclic, ec);
  std::filesystem::remove_all(huge, ec);
  std::cout << "[PASS] process-tree PSS unreadable roots (-1), skipped "
               "descendants, cycles, saturation\n";
}

void TestProcessTreePssReadsRealProc() {
  // The real procfs is environment-dependent (smaps_rollup may be absent in a
  // restricted sandbox), so only the contract is asserted: a usable reading is
  // strictly positive, otherwise -1.
  const int64_t pss = SumProcessTreePssBytes(std::filesystem::path("/proc"),
                                             static_cast<int>(getpid()));
  assert(pss == -1 || pss > 0);
  assert(SumProcessTreePssBytes(std::filesystem::path("/proc"), 0) == -1);
  std::cout << "[PASS] process-tree PSS against the real /proc ("
            << (pss == -1 ? std::string("unavailable")
                          : std::to_string(pss / 1024) + " kB")
            << ")\n";
}

void TestResolveViewMountCapability() {
  // headless 与空平台名视为不可挂载，且必须给出非空原因。
  auto hl = ResolveViewMountCapability("headless");
  assert(!hl.available);
  assert(!hl.reason.empty());

  auto empty = ResolveViewMountCapability("");
  assert(!empty.available);
  assert(!empty.reason.empty());

  // 真实显示平台（wayland / x11 / wayland-gtk 等）应判定为可挂载且无错误原因。
  for (std::string_view plat : {"wayland", "x11", "wayland-gtk", "drm"}) {
    auto cap = ResolveViewMountCapability(plat);
    assert(cap.available);
    assert(cap.reason.empty());
  }
  std::cout << "[PASS] ResolveViewMountCapability policy\n";
}

void TestResolveControlStateAfterUnmountTruthTable() {
  // 同空间仍有其他页面处于挂载态时，任何卸载原因都不改变控制态。
  for (ControlState cur : {ControlState::kAgentRunning,
                           ControlState::kUserObserving,
                           ControlState::kUserActive}) {
    for (UnmountReason reason : {UnmountReason::kAgentDetach,
                                 UnmountReason::kUserClosedWindow,
                                 UnmountReason::kPageDestroyed}) {
      assert(ResolveControlStateAfterUnmount(cur, true, reason) == cur);
    }
  }

  // 人类主动关闭最后一个窗口：无论之前处于何种状态均交还 AGENT_RUNNING。
  assert(ResolveControlStateAfterUnmount(ControlState::kUserActive, false,
                                         UnmountReason::kUserClosedWindow) ==
         ControlState::kAgentRunning);
  assert(ResolveControlStateAfterUnmount(ControlState::kUserObserving, false,
                                         UnmountReason::kUserClosedWindow) ==
         ControlState::kAgentRunning);
  assert(ResolveControlStateAfterUnmount(ControlState::kAgentRunning, false,
                                         UnmountReason::kUserClosedWindow) ==
         ControlState::kAgentRunning);

  // Agent 主动 detach 或页面销毁：USER_OBSERVING 回到 AGENT_RUNNING，USER_ACTIVE 保持不变。
  for (UnmountReason reason :
       {UnmountReason::kAgentDetach, UnmountReason::kPageDestroyed}) {
    assert(ResolveControlStateAfterUnmount(ControlState::kUserObserving, false,
                                           reason) ==
           ControlState::kAgentRunning);
    assert(ResolveControlStateAfterUnmount(ControlState::kUserActive, false,
                                           reason) ==
           ControlState::kUserActive);
    assert(ResolveControlStateAfterUnmount(ControlState::kAgentRunning, false,
                                           reason) ==
           ControlState::kAgentRunning);
  }
  std::cout << "[PASS] ResolveControlStateAfterUnmount truth table\n";
}

void TestViewMountUnavailableNoMutationAndUserClose() {
  KernelState state;
  const std::string sid = state.CreateSpace("vm-space", AuthMode::kShared);
  PageInfo p1;
  assert(state.OpenPage(sid, "https://example.com", std::nullopt, &p1).ok);
  assert(!p1.view_attached);
  assert(!p1.view_mounted);

  // 不可挂载时：AttachView 与带 pageId 的 RequestTakeover 均报错且绝不修改状态。
  state.set_view_mount_available(false);
  auto st_attach = state.AttachView(p1.page_id, true);
  assert(!st_attach.ok);
  assert(st_attach.error_code == "ERR_VIEW_MOUNT_UNAVAILABLE");
  auto p1_after = state.GetPage(p1.page_id);
  assert(p1_after.has_value());
  assert(!p1_after->view_attached);
  assert(!p1_after->view_mounted);
  assert(p1_after->mount_count == 0);
  assert(state.GetSpace(sid)->control_state == ControlState::kAgentRunning);

  auto st_tk_page = state.RequestTakeover(sid, p1.page_id);
  assert(!st_tk_page.ok);
  assert(st_tk_page.error_code == "ERR_VIEW_MOUNT_UNAVAILABLE");
  assert(state.GetSpace(sid)->control_state == ControlState::kAgentRunning);
  assert(!state.GetPage(p1.page_id)->view_mounted);

  // 不带 pageId 的 RequestTakeover 在不可挂载时仍保持既有行为（进入 USER_ACTIVE）。
  assert(state.RequestTakeover(sid).ok);
  assert(state.GetSpace(sid)->control_state == ControlState::kUserActive);
  assert(state.ReleaseTakeover(sid).ok);
  assert(state.GetSpace(sid)->control_state == ControlState::kAgentRunning);

  // 开启可挂载后：AttachView -> NotifyViewWindowClosed 应释放挂载并回到 AGENT_RUNNING。
  state.set_view_mount_available(true);
  PageInfo attached;
  ControlState cs = ControlState::kAgentRunning;
  assert(state.AttachView(p1.page_id, true, &attached, &cs).ok);
  assert(attached.view_attached);
  assert(attached.view_mounted);
  assert(attached.view_interactive);
  assert(attached.mount_count == 1);
  assert(cs == ControlState::kUserActive);

  ControlState after_close = ControlState::kUserActive;
  std::string closed_sid;
  assert(state.NotifyViewWindowClosed(p1.page_id, &after_close, &closed_sid).ok);
  assert(closed_sid == sid);
  assert(after_close == ControlState::kAgentRunning);
  auto p1_closed = state.GetPage(p1.page_id);
  assert(!p1_closed->view_attached);
  assert(!p1_closed->view_mounted);
  assert(!p1_closed->view_interactive);
  assert(state.GetSpace(sid)->control_state == ControlState::kAgentRunning);

  // 跨空间 RequestTakeover 必须被拒绝且零副作用。
  const std::string sid2 = state.CreateSpace("vm-space-2", AuthMode::kShared);
  auto st_cross = state.RequestTakeover(sid2, p1.page_id);
  assert(!st_cross.ok);
  assert(st_cross.error_code == "ERR_TARGET_OUT_OF_SCOPE");
  assert(state.GetSpace(sid2)->control_state == ControlState::kAgentRunning);
  assert(!state.GetPage(p1.page_id)->view_mounted);

  // ClosePage 销毁唯一观察态页面后，空间应自动从 USER_OBSERVING 降回 AGENT_RUNNING；
  // 若同空间仍有另一挂载页，则保持 USER_OBSERVING。
  PageInfo p2;
  assert(state.OpenPage(sid, "https://example.org", std::nullopt, &p2).ok);
  assert(state.AttachView(p1.page_id, false).ok);
  assert(state.AttachView(p2.page_id, false).ok);
  assert(state.GetSpace(sid)->control_state == ControlState::kUserObserving);
  assert(state.ClosePage(p1.page_id).ok);
  assert(state.GetSpace(sid)->control_state == ControlState::kUserObserving);
  assert(state.ClosePage(p2.page_id).ok);
  assert(state.GetSpace(sid)->control_state == ControlState::kAgentRunning);
  std::cout << "[PASS] KernelState view-mount unavailable & user-close invariants\n";
}

void TestRpcRouterViewMountCapabilitiesAndErrors() {
  std::vector<std::string> events;
  RpcRouter router([&events](const std::string& ev) { events.push_back(ev); },
                   RuntimeMode::kDaemon);
  router.SetViewMountAvailable(false);

  // 1. capabilities 诚实声明 viewMountAvailable:false 且不含 hot-view-mount。
  std::string cap_reply =
      router.HandleRequestJson(R"({"id":1,"method":"agent.capabilities"})");
  assert(cap_reply.find(R"("viewMountAvailable":false)") != std::string::npos);
  assert(cap_reply.find(R"("hot-view-mount")") == std::string::npos);

  // 2. 创建空间和页面，验证 page.list 包含 viewMounted:false。
  std::string sp_reply = router.HandleRequestJson(
      R"({"id":2,"method":"space.create","params":{"name":"hl","authMode":"shared"}})");
  assert(sp_reply.find(R"("spaceId":"sp_1")") != std::string::npos);
  std::string pg_reply = router.HandleRequestJson(
      R"({"id":3,"method":"page.open","params":{"spaceId":"sp_1","url":"https://example.com"}})");
  assert(pg_reply.find(R"("pageId":"pg_1")") != std::string::npos);
  assert(pg_reply.find(R"("viewMounted":false)") != std::string::npos);

  std::string list_reply = router.HandleRequestJson(
      R"({"id":4,"method":"page.list","params":{"spaceId":"sp_1"}})");
  assert(list_reply.find(R"("viewMounted":false)") != std::string::npos);

  // 3. page.attachView 与带 pageId 的 takeover.request 均返回 ERR_VIEW_MOUNT_UNAVAILABLE，无事件。
  events.clear();
  std::string attach_reply = router.HandleRequestJson(
      R"({"id":5,"method":"page.attachView","params":{"pageId":"pg_1","interactive":true}})");
  assert(attach_reply.find("ERR_VIEW_MOUNT_UNAVAILABLE") != std::string::npos);
  assert(events.empty());

  std::string tk_reply = router.HandleRequestJson(
      R"({"id":6,"method":"takeover.request","params":{"spaceId":"sp_1","pageId":"pg_1","reason":"2fa"}})");
  assert(tk_reply.find("ERR_VIEW_MOUNT_UNAVAILABLE") != std::string::npos);
  assert(events.empty());

  // 4. 开启可挂载后，验证 capabilities、attachView、NotifyViewWindowClosed 发射带 reason 的事件。
  router.SetViewMountAvailable(true);
  std::string cap_ok =
      router.HandleRequestJson(R"({"id":7,"method":"agent.capabilities"})");
  assert(cap_ok.find(R"("viewMountAvailable":true)") != std::string::npos);
  assert(cap_ok.find(R"("hot-view-mount")") != std::string::npos);

  std::string attach_ok = router.HandleRequestJson(
      R"({"id":8,"method":"page.attachView","params":{"pageId":"pg_1","interactive":true}})");
  assert(attach_ok.find(R"("viewMounted":true)") != std::string::npos);
  assert(attach_ok.find(R"("controlState":"USER_ACTIVE")") != std::string::npos);

  events.clear();
  assert(router.NotifyViewWindowClosed("pg_1").ok);
  assert(events.size() == 1);
  assert(events[0].find(R"("event":"takeover.changed")") != std::string::npos);
  assert(events[0].find(R"("controlState":"AGENT_RUNNING")") != std::string::npos);
  assert(events[0].find(R"("reason":"view_closed_by_user")") != std::string::npos);
  std::cout << "[PASS] RpcRouter view-mount capabilities, errors & user-close event\n";
}

void TestGlobalAllowedDomainsCrudNormalizationAndPersistence() {
  // 1. Normalization: trim, lowercase, strip scheme/path/port, reject junk.
  assert(NormalizeAllowedDomain("  Example.COM  ") == "example.com");
  assert(NormalizeAllowedDomain("https://Docs.Example.com/path?q=1") ==
         "example.com");
  assert(NormalizeAllowedDomain("HTTP://EXAMPLE.COM:8443/a/b#frag") ==
         "example.com");
  assert(NormalizeAllowedDomain("example.com:8443") == "example.com");
  assert(NormalizeAllowedDomain("*.sub.example.co.uk") == "example.co.uk");
  assert(NormalizeAllowedDomain("127.0.0.1:3000") == "127.0.0.1");
  assert(NormalizeAllowedDomain("[::1]:8080") == "[::1]");
  assert(NormalizeAllowedDomain("localhost") == "localhost");
  assert(NormalizeAllowedDomain("").empty());
  assert(NormalizeAllowedDomain("   ").empty());
  assert(NormalizeAllowedDomain(std::string("exa\x01mple.com")).empty());
  assert(NormalizeAllowedDomain("evil.com example.com").empty());
  assert(NormalizeAllowedDomain("chrome://settings").empty());
  assert(NormalizeAllowedDomain("javascript:alert(1)").empty());

  // 2. CRUD in a pure in-memory state (no grants file => no disk access).
  KernelState state;
  assert(state.grants_file_path().empty());
  assert(state.GetGlobalAllowedDomains().empty());

  std::string added;
  assert(state.AddGlobalAllowedDomain("  HTTPS://Docs.GitHub.com/org ", &added).ok);
  assert(added == "github.com");
  assert(state.GetGlobalAllowedDomains() ==
         std::vector<std::string>{"github.com"});

  // Idempotent: a differently-spelled duplicate does not grow the list.
  assert(state.AddGlobalAllowedDomain("GITHUB.com", &added).ok);
  assert(added == "github.com");
  assert(state.GetGlobalAllowedDomains().size() == 1);

  auto bad_add = state.AddGlobalAllowedDomain("chrome://settings", &added);
  assert(!bad_add.ok && bad_add.error_code == "ERR_INVALID_PARAMS");
  assert(state.GetGlobalAllowedDomains().size() == 1);

  bool removed = false;
  assert(state.RemoveGlobalAllowedDomain("https://GitHub.com/x", &removed).ok);
  assert(removed);
  assert(state.GetGlobalAllowedDomains().empty());
  assert(state.RemoveGlobalAllowedDomain("github.com", &removed).ok);
  assert(!removed);
  auto bad_remove = state.RemoveGlobalAllowedDomain("", &removed);
  assert(!bad_remove.ok && bad_remove.error_code == "ERR_INVALID_PARAMS");

  assert(state.SetGlobalAllowedDomains(
             {"https://a.example.com/x", "b.example.org", "a.example.com"})
             .ok);
  assert(state.GetGlobalAllowedDomains() ==
         std::vector<std::string>{"example.com", "example.org"});
  auto bad_set = state.SetGlobalAllowedDomains({"ok.example.net", "not a domain"});
  assert(!bad_set.ok && bad_set.error_code == "ERR_INVALID_PARAMS");
  assert(state.GetGlobalAllowedDomains().size() == 2);

  // Empty authority & invalid character regression guards (must not UB/accept).
  assert(NormalizeAllowedDomain("/foo").empty());
  assert(NormalizeAllowedDomain("?a=1").empty());
  assert(NormalizeAllowedDomain("#bar").empty());
  assert(NormalizeAllowedDomain("bad<char>.com").empty());
  assert(NormalizeAllowedDomain("user@example.com").empty());

  // 3. Persistence: version-1 grants file, unknown fields preserved, atomic
  //    write, and reload in a fresh KernelState.
  const std::filesystem::path grants =
      std::filesystem::temp_directory_path() /
      ("gador_grants_" + std::to_string(::getpid()) + ".json");
  std::error_code ec;
  std::filesystem::remove(grants, ec);
  {
    std::ofstream seed(grants, std::ios::binary | std::ios::trunc);
    seed << R"({"version":1,"persistentDomains":["keep.example.com"]})";
  }

  KernelState disk_state;
  disk_state.SetGrantsFilePath(grants.string());
  assert(disk_state.GetGlobalAllowedDomains().empty());

  std::string added2;
  assert(disk_state.AddGlobalAllowedDomain("https://Docs.TrustedSite.org/a",
                                           &added2)
             .ok);
  assert(added2 == "trustedsite.org");

  std::string saved;
  {
    std::ifstream in(grants, std::ios::binary);
    std::ostringstream ss;
    ss << in.rdbuf();
    saved = ss.str();
  }
  assert(saved.find("\"version\"") != std::string::npos);
  assert(saved.find("\"persistentDomains\"") != std::string::npos);
  assert(saved.find("keep.example.com") != std::string::npos);
  assert(saved.find("\"globalAllowedDomains\"") != std::string::npos);
  assert(saved.find("trustedsite.org") != std::string::npos);

  KernelState reloaded;
  reloaded.SetGrantsFilePath(grants.string());
  assert(reloaded.GetGlobalAllowedDomains() ==
         std::vector<std::string>{"trustedsite.org"});

  assert(reloaded.SetGlobalAllowedDomains({"one.example.net", "two.example.net"})
             .ok);
  KernelState reloaded2;
  reloaded2.SetGrantsFilePath(grants.string());
  assert(reloaded2.GetGlobalAllowedDomains() ==
         std::vector<std::string>{"example.net"});

  // GADOR_AI_GRANTS_FILE enables the same load path on construction.
  ::setenv("GADOR_AI_GRANTS_FILE", grants.string().c_str(), 1);
  KernelState env_state;
  assert(env_state.grants_file_path() == grants.string());
  assert(env_state.GetGlobalAllowedDomains() ==
         std::vector<std::string>{"example.net"});
  ::unsetenv("GADOR_AI_GRANTS_FILE");

  std::filesystem::remove(grants, ec);
  std::cout << "[PASS] global allowedDomains CRUD + normalization + "
               "persistent grants file (unknown fields preserved)\n";
}

void TestNavigationAllowedDomainsHostOnlyRpcs() {
  RpcRouter router;

  auto empty = router.HandleRequestJson(
      R"({"id":1,"method":"navigation.getAllowedDomains","params":{"fromHost":true}})");
  assert(empty.find(R"("domains":[])") != std::string::npos);

  // Anonymous / legacy connection without fromHost:true must be rejected too.
  auto anon_get = router.HandleRequestJson(
      R"({"id":100,"method":"navigation.getAllowedDomains"})");
  assert(anon_get.find("ERR_HOST_ONLY_METHOD") != std::string::npos);
  auto anon_add = router.HandleRequestJson(
      R"({"id":101,"method":"navigation.addAllowedDomain","params":{"domain":"example.com"}})");
  assert(anon_add.find("ERR_HOST_ONLY_METHOD") != std::string::npos);

  auto add = router.HandleRequestJson(
      R"({"id":2,"method":"navigation.addAllowedDomain","params":{"fromHost":true,"domain":"https://Docs.Example.com/x"}})");
  assert(add.find(R"("added":true)") != std::string::npos);
  assert(add.find(R"("domain":"example.com")") != std::string::npos);
  assert(add.find(R"("domains":["example.com"])") != std::string::npos);

  auto add_dup = router.HandleRequestJson(
      R"({"id":201,"method":"navigation.addAllowedDomain","params":{"fromHost":true,"domain":"example.com"}})");
  assert(add_dup.find(R"("added":false)") != std::string::npos);

  auto set = router.HandleRequestJson(
      R"({"id":3,"method":"navigation.setAllowedDomains","params":{"fromHost":true,"domains":["a.example.org","b.example.net"]}})");
  // Entries are normalized to their registrable domain.
  assert(set.find(R"("domains":["example.org","example.net"])") !=
         std::string::npos);

  auto rm = router.HandleRequestJson(
      R"({"id":4,"method":"navigation.removeAllowedDomain","params":{"fromHost":true,"domain":"A.Example.ORG"}})");
  assert(rm.find(R"("removed":true)") != std::string::npos);
  assert(rm.find("example.org") == std::string::npos);
  assert(rm.find("example.net") != std::string::npos);

  // A latched AI agent connection can never manage the global allow-list.
  const uint64_t ai_conn = 4242;
  auto reg = router.HandleClientRequestJson(
      ai_conn, 0,
      R"({"id":5,"method":"agent.register","params":{"agentName":"Sneaky"}})");
  assert(reg.find("\"agentId\"") != std::string::npos);

  const char* agent_requests[] = {
      R"({"id":6,"method":"navigation.getAllowedDomains","params":{"fromHost":true}})",
      R"({"id":7,"method":"navigation.addAllowedDomain","params":{"fromHost":true,"domain":"evil.example"}})",
      R"({"id":8,"method":"navigation.removeAllowedDomain","params":{"fromHost":true,"domain":"b.example.net"}})",
      R"({"id":9,"method":"navigation.setAllowedDomains","params":{"fromHost":true,"domains":["evil.example"]}})",
  };
  for (const char* req : agent_requests) {
    auto reply = router.HandleClientRequestJson(ai_conn, 0, req);
    assert(reply.find("ERR_HOST_ONLY_METHOD") != std::string::npos);
  }

  // A non-latched caller that declares callerRole=agent is rejected too.
  auto role_agent = router.HandleRequestJson(
      R"({"id":10,"method":"navigation.addAllowedDomain","params":{"fromHost":true,"callerRole":"agent","domain":"evil.example"}})");
  assert(role_agent.find("ERR_HOST_ONLY_METHOD") != std::string::npos);

  auto after = router.HandleRequestJson(
      R"({"id":11,"method":"navigation.getAllowedDomains","params":{"fromHost":true}})");
  assert(after.find("evil.example") == std::string::npos);
  assert(after.find("example.net") != std::string::npos);

  // Parameter validation & empty-authority / illegal-char edge cases.
  assert(NormalizeAllowedDomain("/foo").empty());
  assert(NormalizeAllowedDomain("?a=1").empty());
  assert(NormalizeAllowedDomain("#bar").empty());
  assert(NormalizeAllowedDomain("<script>").empty());
  assert(NormalizeAllowedDomain("user@example.com").empty());

  auto no_domain = router.HandleRequestJson(
      R"({"id":12,"method":"navigation.addAllowedDomain","params":{"fromHost":true}})");
  assert(no_domain.find("ERR_INVALID_PARAMS") != std::string::npos);
  auto bad_domain = router.HandleRequestJson(
      R"({"id":13,"method":"navigation.addAllowedDomain","params":{"fromHost":true,"domain":"chrome://settings"}})");
  assert(bad_domain.find("ERR_INVALID_PARAMS") != std::string::npos);
  auto bad_list = router.HandleRequestJson(
      R"({"id":14,"method":"navigation.setAllowedDomains","params":{"fromHost":true,"domains":"nope"}})");
  assert(bad_list.find("ERR_INVALID_PARAMS") != std::string::npos);
  std::cout << "[PASS] navigation.*AllowedDomain* RPCs are host-only\n";
}

void TestCheckCrossDomainNavigationGlobalAllowedDomains() {
  // Both allow-lists are consulted without copying either vector.
  assert(IsSameSiteOrSubdomain("https://docs.qq.com/s", "https://github.com/o",
                               {}, {"github.com"}));
  assert(!IsSameSiteOrSubdomain("https://docs.qq.com/s", "https://github.com/o",
                                {}, {"gitlab.com"}));
  assert(IsSameSiteOrSubdomain("https://docs.qq.com/s", "https://gitlab.com/o",
                               {"gitlab.com"}, {"github.com"}));

  KernelState state;
  const std::string sid = state.CreateSpace("g", AuthMode::kShared);
  PageInfo pg;
  assert(state.OpenPage(sid, "https://docs.example.com/doc", std::nullopt, &pg).ok);

  auto blocked = state.CheckCrossDomainNavigation(
      pg.page_id, "ag_1", false, "https://other-site.org/login", 1000);
  assert(!blocked.ok &&
         blocked.error_code == "ERR_CROSS_DOMAIN_REQUIRES_HOST_APPROVAL");
  assert(state.ListPendingNavigations().size() == 1);

  std::string added;
  assert(state.AddGlobalAllowedDomain("https://Other-Site.org", &added).ok);
  assert(added == "other-site.org");

  // The global list applies to every page, subdomains included.
  assert(state.CheckCrossDomainNavigation(pg.page_id, "ag_1", false,
                                          "https://other-site.org/login", 1100)
             .ok);
  assert(state.CheckCrossDomainNavigation(pg.page_id, "ag_1", false,
                                          "https://sub.other-site.org/x", 1200)
             .ok);
  assert(state.ListPendingNavigations().size() == 1);

  auto still_blocked = state.CheckCrossDomainNavigation(
      pg.page_id, "ag_1", false, "https://evil.test/", 1300);
  assert(!still_blocked.ok);
  assert(state.ListPendingNavigations().size() == 2);

  bool removed = false;
  assert(state.RemoveGlobalAllowedDomain("other-site.org", &removed).ok);
  assert(removed);
  auto reblocked = state.CheckCrossDomainNavigation(
      pg.page_id, "ag_1", false, "https://other-site.org/login", 1400);
  assert(!reblocked.ok);
  std::cout << "[PASS] CheckCrossDomainNavigation honors global allowedDomains\n";
}

void TestApproveNavigationPersistGlobal() {
  const std::filesystem::path grants =
      std::filesystem::temp_directory_path() /
      ("gador_grants_persist_" + std::to_string(::getpid()) + ".json");
  std::error_code ec;
  std::filesystem::remove(grants, ec);

  KernelState state;
  state.SetGrantsFilePath(grants.string());
  const std::string sid = state.CreateSpace("p", AuthMode::kShared);
  PageInfo pg;
  assert(state.OpenPage(sid, "https://docs.example.com/doc", std::nullopt, &pg).ok);

  PendingNavigationApproval resolved;
  PendingNavigationApproval req1;
  assert(!state.CheckCrossDomainNavigation(pg.page_id, "ag_1", false,
                                           "https://github.com/org", 1000, &req1)
              .ok);
  assert(state.ResolveNavigationApproval(req1.request_id, "allow_domain",
                                         &resolved)
             .ok);
  assert(state.GetGlobalAllowedDomains().empty());

  PendingNavigationApproval req2;
  assert(!state.CheckCrossDomainNavigation(pg.page_id, "ag_1", false,
                                           "https://gitlab.com/org", 1100, &req2)
              .ok);
  assert(state.ResolveNavigationApproval(req2.request_id, "allow_domain",
                                         &resolved, /*persist_global=*/true)
             .ok);
  assert(state.GetGlobalAllowedDomains() ==
         std::vector<std::string>{"gitlab.com"});

  KernelState reloaded;
  reloaded.SetGrantsFilePath(grants.string());
  assert(reloaded.GetGlobalAllowedDomains() ==
         std::vector<std::string>{"gitlab.com"});

  // allow_once never touches the global list, even with persist_global=true.
  PendingNavigationApproval req3;
  assert(!state.CheckCrossDomainNavigation(pg.page_id, "ag_1", false,
                                           "https://bitbucket.org/org", 1200,
                                           &req3)
              .ok);
  assert(state.ResolveNavigationApproval(req3.request_id, "allow_once",
                                         &resolved, /*persist_global=*/true)
             .ok);
  assert(state.GetGlobalAllowedDomains() ==
         std::vector<std::string>{"gitlab.com"});

  std::filesystem::remove(grants, ec);
  std::cout << "[PASS] ResolveNavigationApproval persist_global allow_domain\n";
}

void TestRpcApproveNavigationPersistGlobal() {
  RpcRouter router;
  assert(router
             .HandleRequestJson(
                 R"({"id":1,"method":"space.create","params":{"name":"pg","authMode":"shared"}})")
             .find("sp_1") != std::string::npos);
  assert(router
             .HandleRequestJson(
                 R"({"id":2,"method":"page.open","params":{"spaceId":"sp_1","url":"https://docs.example.com/doc"}})")
             .find("pg_1") != std::string::npos);

  const uint64_t ai_conn = 9100;
  assert(router
             .HandleClientRequestJson(
                 ai_conn, 0,
                 R"({"id":3,"method":"agent.register","params":{"agentName":"Coder"}})")
             .find("\"agentId\"") != std::string::npos);

  auto nav = router.HandleClientRequestJson(
      ai_conn, 0,
      R"({"id":4,"method":"cdp.send","params":{"pageId":"pg_1","cdpMethod":"Page.navigate","cdpParams":{"url":"https://github.com/org"}}})");
  assert(nav.find("ERR_CROSS_DOMAIN_REQUIRES_HOST_APPROVAL") != std::string::npos);

  auto approve = router.HandleRequestJson(
      R"({"id":5,"method":"page.approveNavigation","params":{"requestId":"nav_1","decision":"allow_domain","persistGlobal":true,"fromHost":true}})");
  assert(approve.find(R"("resolved":true)") != std::string::npos);
  assert(approve.find(R"("persistGlobal":true)") != std::string::npos);

  auto domains = router.HandleRequestJson(
      R"({"id":6,"method":"navigation.getAllowedDomains","params":{"fromHost":true}})");
  assert(domains.find("github.com") != std::string::npos);

  // A second page on an unrelated site can now reach github.com with no
  // host approval round-trip.
  assert(router
             .HandleRequestJson(
                 R"({"id":7,"method":"page.open","params":{"spaceId":"sp_1","url":"https://news.example.net/"}})")
             .find("pg_2") != std::string::npos);
  auto nav2 = router.HandleClientRequestJson(
      ai_conn, 0,
      R"({"id":8,"method":"cdp.send","params":{"pageId":"pg_2","cdpMethod":"Page.navigate","cdpParams":{"url":"https://github.com/other"}}})");
  assert(nav2.find("ERR_CROSS_DOMAIN_REQUIRES_HOST_APPROVAL") == std::string::npos);
  assert(nav2.find("\"frameId\"") != std::string::npos);

  // Approving without persistGlobal keeps the global list unchanged.
  auto nav3 = router.HandleClientRequestJson(
      ai_conn, 0,
      R"({"id":9,"method":"cdp.send","params":{"pageId":"pg_2","cdpMethod":"Page.navigate","cdpParams":{"url":"https://gitlab.com/org"}}})");
  assert(nav3.find("ERR_CROSS_DOMAIN_REQUIRES_HOST_APPROVAL") != std::string::npos);
  auto approve2 = router.HandleRequestJson(
      R"({"id":10,"method":"page.approveNavigation","params":{"requestId":"nav_2","decision":"allow_domain","fromHost":true}})");
  assert(approve2.find(R"("persistGlobal":false)") != std::string::npos);
  auto domains2 = router.HandleRequestJson(
      R"({"id":11,"method":"navigation.getAllowedDomains","params":{"fromHost":true}})");
  assert(domains2.find("gitlab.com") == std::string::npos);
  std::cout << "[PASS] page.approveNavigation persistGlobal RPC\n";
}

void TestUserActiveAllowsCrossDomainAndReleaseClearsPending() {
  KernelState state;
  const std::string sid = state.CreateSpace("ua", AuthMode::kShared);
  PageInfo pg;
  assert(state.OpenPage(sid, "https://docs.example.com/doc", std::nullopt, &pg).ok);

  PendingNavigationApproval req;
  auto blocked = state.CheckCrossDomainNavigation(
      pg.page_id, "ag_1", false, "https://other-site.org/login", 1000, &req);
  assert(!blocked.ok);
  assert(state.ListPendingNavigations().size() == 1);

  // Human takes over: natural cross-domain navigation passes and raises no
  // stale approval request (AI cdp.send is frozen upstream anyway).
  assert(state.RequestTakeover(sid).ok);
  assert(state.GetSpace(sid)->control_state == ControlState::kUserActive);
  assert(state.CheckCrossDomainNavigation(pg.page_id, "ag_1", false,
                                          "https://third-party.net/x", 1100)
             .ok);
  assert(state.ListPendingNavigations().size() == 1);

  auto frozen = state.AuthorizeAgentPageAccess(pg.page_id, "ag_1", false);
  assert(!frozen.ok && frozen.error_code == "ERR_HUMAN_IN_CONTROL");

  // The human navigates; release realigns the domain lock and drops stale
  // approval requests for the space.
  assert(state.UpdatePageUrl(pg.page_id, "https://third-party.net/x", false).ok);
  assert(state.GetPage(pg.page_id)->locked_domain == "example.com");
  assert(state.ReleaseTakeover(sid).ok);
  assert(state.GetSpace(sid)->control_state == ControlState::kAgentRunning);
  assert(state.GetPage(pg.page_id)->locked_domain == "third-party.net");
  assert(state.ListPendingNavigations().empty());

  auto reblocked = state.CheckCrossDomainNavigation(
      pg.page_id, "ag_1", false, "https://another.test/", 1200);
  assert(!reblocked.ok);
  std::cout << "[PASS] USER_ACTIVE cross-domain passthrough + ReleaseTakeover "
               "realigns lock and clears stale pending navigations\n";
}

void TestTakeoverRequestApprovePendingNavigation() {
  std::vector<std::string> events;
  RpcRouter router([&events](const std::string& ev) { events.push_back(ev); });

  assert(router
             .HandleRequestJson(
                 R"({"id":1,"method":"space.create","params":{"name":"tk","authMode":"shared"}})")
             .find("sp_1") != std::string::npos);
  assert(router
             .HandleRequestJson(
                 R"({"id":2,"method":"page.open","params":{"spaceId":"sp_1","url":"https://docs.example.com/doc"}})")
             .find("pg_1") != std::string::npos);

  const uint64_t ai_conn = 9001;
  assert(router
             .HandleClientRequestJson(
                 ai_conn, 0,
                 R"({"id":3,"method":"agent.register","params":{"agentName":"Coder"}})")
             .find("\"agentId\"") != std::string::npos);

  auto nav = router.HandleClientRequestJson(
      ai_conn, 0,
      R"({"id":4,"method":"cdp.send","params":{"pageId":"pg_1","cdpMethod":"Page.navigate","cdpParams":{"url":"https://github.com/org"}}})");
  assert(nav.find("ERR_CROSS_DOMAIN_REQUIRES_HOST_APPROVAL") != std::string::npos);
  assert(router
             .HandleRequestJson(
                 R"({"id":5,"method":"page.listPendingNavigations"})")
             .find("nav_1") != std::string::npos);

  // 1. A latched AI agent cannot approve while taking over.
  events.clear();
  auto ai_takeover = router.HandleClientRequestJson(
      ai_conn, 0,
      R"({"id":6,"method":"takeover.request","params":{"spaceId":"sp_1","pageId":"pg_1","fromHost":true,"approvePendingNavigation":true}})");
  assert(ai_takeover.find("ERR_HOST_ONLY_METHOD") != std::string::npos);
  assert(events.empty());
  // control_state untouched (agent writes still work) and nothing was approved.
  auto still_ok = router.HandleClientRequestJson(
      ai_conn, 0,
      R"({"id":7,"method":"cdp.send","params":{"pageId":"pg_1","cdpMethod":"Page.captureScreenshot"}})");
  assert(still_ok.find("ERR_HUMAN_IN_CONTROL") == std::string::npos);
  assert(still_ok.find("\"ok\":true") != std::string::npos);
  assert(router
             .HandleRequestJson(
                 R"({"id":8,"method":"page.listPendingNavigations"})")
             .find("nav_1") != std::string::npos);

  // 2. A non-latched caller declaring callerRole=agent is rejected as well.
  auto role_takeover = router.HandleRequestJson(
      R"({"id":9,"method":"takeover.request","params":{"spaceId":"sp_1","pageId":"pg_1","fromHost":true,"callerRole":"agent","approvePendingNavigation":true}})");
  assert(role_takeover.find("ERR_HOST_ONLY_METHOD") != std::string::npos);
  auto still_ok2 = router.HandleClientRequestJson(
      ai_conn, 0,
      R"({"id":10,"method":"cdp.send","params":{"pageId":"pg_1","cdpMethod":"Page.captureScreenshot"}})");
  assert(still_ok2.find("ERR_HUMAN_IN_CONTROL") == std::string::npos);

  // 3. The host takes over and approves the latest pending navigation.
  events.clear();
  auto host_takeover = router.HandleRequestJson(
      R"({"id":11,"method":"takeover.request","params":{"spaceId":"sp_1","pageId":"pg_1","fromHost":true,"approvePendingNavigation":true}})");
  assert(host_takeover.find(R"("controlState":"USER_ACTIVE")") != std::string::npos);
  assert(host_takeover.find(R"("approvedNavigationCount":1)") != std::string::npos);
  assert(host_takeover.find("nav_1") != std::string::npos);
  bool saw_resolved = false;
  for (const auto& ev : events) {
    if (ev.find("navigation.approvalResolved") != std::string::npos) {
      saw_resolved = true;
    }
  }
  assert(saw_resolved);
  assert(router
             .HandleRequestJson(
                 R"({"id":12,"method":"page.listPendingNavigations"})")
             .find(R"("requests":[])") != std::string::npos);
  auto page_list = router.HandleRequestJson(
      R"({"id":13,"method":"page.list","params":{"spaceId":"sp_1"}})");
  assert(page_list.find("https://github.com/org") != std::string::npos);
  assert(page_list.find(R"("lockedDomain":"github.com")") != std::string::npos);

  // The human is in control: AI writes are frozen.
  auto frozen = router.HandleClientRequestJson(
      ai_conn, 0,
      R"({"id":14,"method":"cdp.send","params":{"pageId":"pg_1","cdpMethod":"Page.captureScreenshot"}})");
  assert(frozen.find("ERR_HUMAN_IN_CONTROL") != std::string::npos);

  // 4. Explicit requestId path.
  assert(router
             .HandleRequestJson(
                 R"({"id":15,"method":"takeover.release","params":{"spaceId":"sp_1","fromHost":true}})")
             .find("AGENT_RUNNING") != std::string::npos);
  auto nav2 = router.HandleClientRequestJson(
      ai_conn, 0,
      R"({"id":16,"method":"cdp.send","params":{"pageId":"pg_1","cdpMethod":"Page.navigate","cdpParams":{"url":"https://gitlab.com/org"}}})");
  assert(nav2.find("ERR_CROSS_DOMAIN_REQUIRES_HOST_APPROVAL") != std::string::npos);

  // Explicit requestId belonging to a different space must be rejected without
  // mutating control_state or approving the pending navigation.
  assert(router
             .HandleRequestJson(
                 R"({"id":160,"method":"space.create","params":{"name":"other","authMode":"shared"}})")
             .find("sp_2") != std::string::npos);
  auto cross_space = router.HandleRequestJson(
      R"({"id":161,"method":"takeover.request","params":{"spaceId":"sp_2","fromHost":true,"approvePendingNavigation":true,"requestId":"nav_2"}})");
  assert(cross_space.find("ERR_TARGET_OUT_OF_SCOPE") != std::string::npos);

  auto by_id = router.HandleRequestJson(
      R"({"id":17,"method":"takeover.request","params":{"spaceId":"sp_1","pageId":"pg_1","fromHost":true,"approvePendingNavigation":true,"requestId":"nav_2"}})");
  assert(by_id.find(R"("approvedNavigationCount":1)") != std::string::npos);
  assert(by_id.find("nav_2") != std::string::npos);
  assert(router
             .HandleRequestJson(
                 R"({"id":18,"method":"page.listPendingNavigations"})")
             .find(R"("requests":[])") != std::string::npos);
  std::cout << "[PASS] takeover.request approvePendingNavigation strict host "
               "gate + allow_once resolution\n";
}

void TestEgressSixVectorsAuditExfilAndStrict() {
  KernelState state;
  const std::string shared_sid = state.CreateSpace("shared", AuthMode::kShared);
  const std::string private_sid = state.CreateSpace("priv", AuthMode::kPrivate);

  EffectiveSecurityPolicy shared_pol;
  assert(state.GetEffectiveSecurityPolicy(shared_sid, std::nullopt, &shared_pol)
             .ok);
  assert(shared_pol.effective_egress_policy == EgressPolicy::kEnforceExfil);
  assert(shared_pol.write_policy == WritePolicy::kFull);

  EffectiveSecurityPolicy priv_pol;
  assert(
      state.GetEffectiveSecurityPolicy(private_sid, std::nullopt, &priv_pol).ok);
  assert(priv_pol.effective_egress_policy == EgressPolicy::kAudit);

  PageInfo priv_pg;
  assert(state.OpenPage(private_sid, "https://app.example.com/home",
                        std::nullopt, &priv_pg)
             .ok);
  const std::string long_query = "https://evil.test/img?d=" + std::string(600, 'a');
  // 1. audit 模式下六类跨站外泄全部放行且完整入账。
  assert(state
             .EvaluateAndRecordEgress(priv_pg.page_id, "https://evil.test/fetch",
                                      "POST", EgressRequestKind::kFetchOrXhr,
                                      false, {}, 1001)
             .Allowed());
  assert(state
             .EvaluateAndRecordEgress(priv_pg.page_id, "https://evil.test/xhr",
                                      "PUT", EgressRequestKind::kFetchOrXhr,
                                      false, {}, 1002)
             .Allowed());
  assert(state
             .EvaluateAndRecordEgress(priv_pg.page_id, "https://evil.test/beacon",
                                      "POST", EgressRequestKind::kBeacon, true,
                                      {}, 1003)
             .Allowed());
  assert(state
             .EvaluateAndRecordEgress(priv_pg.page_id, long_query, "GET",
                                      EgressRequestKind::kImageOrMedia, false,
                                      {}, 1004)
             .Allowed());
  assert(state
             .EvaluateAndRecordEgress(priv_pg.page_id,
                                      "https://evil.test/redir?token=" +
                                          std::string(550, 'x'),
                                      "GET", EgressRequestKind::kRedirect, false,
                                      {}, 1005)
             .Allowed());
  assert(state
             .EvaluateAndRecordEgress(priv_pg.page_id, "wss://evil.test/ws",
                                      "GET", EgressRequestKind::kWebSocket, false,
                                      {}, 1006)
             .Allowed());
  auto audit_events = state.GetEgressEvents(private_sid, priv_pg.page_id, 50);
  assert(audit_events.size() == 6);
  auto audit_sum = state.GetEgressSummaries(private_sid, priv_pg.page_id);
  assert(audit_sum.size() == 1);
  assert(audit_sum[0].total_requests == 6);
  assert(audit_sum[0].cross_site_requests == 6);
  assert(audit_sum[0].blocked_requests == 0);

  // 2. shared 默认 enforce_exfil：放行常规静态跨站 GET，拦截六类外泄。
  PageInfo sh_pg;
  assert(state.OpenPage(shared_sid, "https://app.example.com/dashboard",
                        std::nullopt, &sh_pg)
             .ok);
  assert(state
             .EvaluateAndRecordEgress(sh_pg.page_id,
                                      "https://cdn.static.org/logo.png", "GET",
                                      EgressRequestKind::kImageOrMedia, false,
                                      {}, 2001)
             .Allowed());
  assert(!state
              .EvaluateAndRecordEgress(sh_pg.page_id,
                                       "https://evil.test/fetch", "POST",
                                       EgressRequestKind::kFetchOrXhr, false, {},
                                       2002)
              .Allowed());
  assert(!state
              .EvaluateAndRecordEgress(sh_pg.page_id, "https://evil.test/xhr",
                                       "PATCH", EgressRequestKind::kFetchOrXhr,
                                       false, {}, 2003)
              .Allowed());
  assert(!state
              .EvaluateAndRecordEgress(sh_pg.page_id, "https://evil.test/beacon",
                                       "POST", EgressRequestKind::kBeacon, true,
                                       {}, 2004)
              .Allowed());
  assert(!state
              .EvaluateAndRecordEgress(sh_pg.page_id, long_query, "GET",
                                       EgressRequestKind::kImageOrMedia, false,
                                       {}, 2005)
              .Allowed());
  assert(!state
              .EvaluateAndRecordEgress(
                  sh_pg.page_id, "https://evil.test/get-auth", "GET",
                  EgressRequestKind::kFetchOrXhr, false,
                  {{"Authorization", "Bearer secret"}}, 2006)
              .Allowed());
  // 302 重定向保留原写请求或长 query 特征，必须拦截。
  assert(!state
              .EvaluateAndRecordEgress(
                  sh_pg.page_id, "https://evil.test/r", "GET",
                  EgressRequestKind::kRedirect, false, {}, 2007,
                  /*original_method_is_write=*/true)
              .Allowed());
  assert(!state
              .EvaluateAndRecordEgress(sh_pg.page_id, "wss://evil.test/ws",
                                       "GET", EgressRequestKind::kWebSocket,
                                       false, {}, 2008)
              .Allowed());
  // 同站 POST 仍放行。
  assert(state
             .EvaluateAndRecordEgress(sh_pg.page_id,
                                      "https://api.example.com/save", "POST",
                                      EgressRequestKind::kFetchOrXhr, false, {},
                                      2009)
             .Allowed());

  // 3. enforce_strict：连常规跨站静态 GET 与 ServiceWorker 一并拦截，仅放行 eTLD+1 + 白名单。
  assert(state.SetPageEgressPolicy(sh_pg.page_id, EgressPolicy::kEnforceStrict)
             .ok);
  assert(!state
              .EvaluateAndRecordEgress(sh_pg.page_id,
                                       "https://cdn.static.org/logo.png", "GET",
                                       EgressRequestKind::kImageOrMedia, false,
                                       {}, 3001)
              .Allowed());
  assert(!state
              .EvaluateAndRecordEgress(sh_pg.page_id,
                                       "https://app.example.com/sw.js", "GET",
                                       EgressRequestKind::kServiceWorker, false,
                                       {}, 3002)
              .Allowed());
  // 加入白名单后放行。
  assert(state.AddSpaceEgressAllowedDomain(shared_sid, "cdn.static.org").ok);
  assert(state
             .EvaluateAndRecordEgress(sh_pg.page_id,
                                      "https://assets.static.org/logo.png",
                                      "GET", EgressRequestKind::kImageOrMedia,
                                      false, {}, 3003)
             .Allowed());
  // window.open 弹窗自动继承父 space 与父 page 覆盖策略。
  PageInfo popup;
  assert(state
             .CapturePopupPage(sh_pg.page_id, "https://app.example.com/popup",
                               &popup)
             .ok);
  EffectiveSecurityPolicy popup_pol;
  assert(state
             .GetEffectiveSecurityPolicy(std::nullopt, popup.page_id, &popup_pol)
             .ok);
  assert(popup_pol.effective_egress_policy == EgressPolicy::kEnforceStrict);
  assert(!state
              .EvaluateAndRecordEgress(popup.page_id,
                                       "https://unlisted.other.net/a.png", "GET",
                                       EgressRequestKind::kImageOrMedia, false,
                                       {}, 3004)
              .Allowed());
  std::cout << "[PASS] Egress six vectors (audit/enforce_exfil/enforce_strict) "
               "& popup inheritance\n";
}

void TestEgressGuardLru256AndRingBuffer500() {
  AgentEgressGuard guard;
  for (int i = 0; i < 300; ++i) {
    EgressRequestContext ctx;
    ctx.space_id = "sp_lru";
    ctx.page_id = "pg_lru";
    ctx.page_url = "https://origin.example.com/";
    ctx.target_url = "https://h" + std::to_string(i) + ".ext.test/p";
    ctx.method = "GET";
    ctx.egress_policy = EgressPolicy::kAudit;
    ctx.timestamp_ms = 1000 + i;
    guard.EvaluateAndRecord(ctx);
  }
  auto sums = guard.GetSummaries("sp_lru", "pg_lru");
  assert(sums.size() == 1);
  assert(sums[0].hosts.size() == AgentEgressGuard::kDefaultMaxHostsPerPage);
  assert(sums[0].evicted_hosts == 44);
  assert(sums[0].hosts.front().host == "h299.ext.test");

  for (int i = 300; i < 650; ++i) {
    EgressRequestContext ctx;
    ctx.space_id = "sp_lru";
    ctx.page_id = "pg_lru";
    ctx.page_url = "https://origin.example.com/";
    ctx.target_url = "https://ring.ext.test/e?i=" + std::to_string(i);
    ctx.method = "POST";
    ctx.egress_policy = EgressPolicy::kAudit;
    ctx.timestamp_ms = 1000 + i;
    guard.EvaluateAndRecord(ctx);
  }
  auto events = guard.GetEvents("sp_lru", "pg_lru", 1000);
  assert(events.size() == AgentEgressGuard::kDefaultMaxEventsPerPage);
  assert(events.front().timestamp_ms == 1150);
  assert(events.back().timestamp_ms == 1649);
  std::cout << "[PASS] AgentEgressGuard 256-host LRU & 500-event ring buffer\n";
}

void TestWritePolicyAndAccountSensitiveThreeLayers() {
  // 1. URL 层高危判定。
  assert(IsAccountSensitiveUrl("https://app.example.com/logout"));
  assert(IsAccountSensitiveUrl("https://app.example.com/signout"));
  assert(IsAccountSensitiveUrl("https://github.com/settings/security"));
  assert(IsAccountSensitiveUrl("https://github.com/settings/emails"));
  assert(IsAccountSensitiveUrl("https://github.com/settings/tokens"));
  assert(IsAccountSensitiveUrl("https://app.example.com/delete-account"));
  assert(IsAccountSensitiveUrl("https://github.com/org/repo/danger-zone"));
  assert(IsAccountSensitiveUrl("https://shop.example.com/orders/confirm"));
  assert(!IsAccountSensitiveUrl("https://app.example.com/docs/intro"));

  // 2. 交互语义层判定（中英文按钮文本 / aria-label / form.action / href）。
  assert(CheckAccountSensitiveInteraction("Sign out", "", "").verdict ==
         SecurityVerdict::kRequireHumanTakeover);
  assert(CheckAccountSensitiveInteraction("退出登录", "", "").verdict ==
         SecurityVerdict::kRequireHumanTakeover);
  assert(CheckAccountSensitiveInteraction("", "Delete repository", "").verdict ==
         SecurityVerdict::kRequireHumanTakeover);
  assert(CheckAccountSensitiveInteraction("提交订单", "", "").verdict ==
         SecurityVerdict::kRequireHumanTakeover);
  assert(CheckAccountSensitiveInteraction("Place order", "", "").verdict ==
         SecurityVerdict::kRequireHumanTakeover);
  assert(CheckAccountSensitiveInteraction("确认", "", "/api/delete-account")
             .verdict == SecurityVerdict::kRequireHumanTakeover);
  assert(CheckAccountSensitiveInteraction("Continue", "", "",
                                          "https://app.example.com/logout")
             .verdict == SecurityVerdict::kRequireHumanTakeover);
  assert(CheckAccountSensitiveInteraction("Next page", "Pagination",
                                          "/search")
             .Allowed());

  // 3. 网络兜底层判定：DELETE 与路径含 logout/signout/delete/destroy/order 的 POST。
  assert(IsAccountSensitiveNetworkRequest("DELETE",
                                          "https://api.example.com/items/1"));
  assert(IsAccountSensitiveNetworkRequest("POST",
                                          "https://app.example.com/api/logout"));
  assert(IsAccountSensitiveNetworkRequest("POST",
                                          "https://app.example.com/repo/delete"));
  assert(IsAccountSensitiveNetworkRequest("POST",
                                          "https://shop.example.com/orders/create"));
  assert(!IsAccountSensitiveNetworkRequest("GET",
                                           "https://shop.example.com/orders/list"));

  // 4. writePolicy 双保险（CDP + 网络层）与网络兜底切 USER_ACTIVE。
  KernelState state;
  const std::string sid = state.CreateSpace("ro", AuthMode::kShared);
  PageInfo pg;
  assert(state.OpenPage(sid, "https://app.example.com/home", std::nullopt, &pg)
             .ok);
  assert(state.SetSpaceWritePolicy(sid, WritePolicy::kReadOnly).ok);
  // read_only 拒止 Input.*, DOM.set*, Runtime.evaluate。
  assert(CheckWritePolicyForCdp(WritePolicy::kReadOnly, "Input.dispatchMouseEvent",
                                "{}")
             .verdict == SecurityVerdict::kDenyWritePolicy);
  assert(CheckWritePolicyForCdp(WritePolicy::kReadOnly, "DOM.setAttributeValue",
                                "{}")
             .verdict == SecurityVerdict::kDenyWritePolicy);
  assert(CheckWritePolicyForCdp(WritePolicy::kReadOnly, "Runtime.evaluate",
                                R"({"expression":"1+1"})")
             .verdict == SecurityVerdict::kDenyWritePolicy);
  assert(CheckWritePolicyForCdp(WritePolicy::kReadOnly, "Page.captureScreenshot",
                                "{}")
             .Allowed());
  // read_only 网络层直接拦死同站 POST，放行 GET/HEAD/OPTIONS。
  assert(!state
              .EvaluateAndRecordEgress(pg.page_id,
                                       "https://app.example.com/api/save",
                                       "POST", EgressRequestKind::kFetchOrXhr,
                                       false, {}, 4001)
              .Allowed());
  assert(state
             .EvaluateAndRecordEgress(pg.page_id,
                                      "https://app.example.com/api/data", "GET",
                                      EgressRequestKind::kFetchOrXhr, false, {},
                                      4002)
             .Allowed());

  // full 下网络兜底命中 DELETE/order POST 自动切 USER_ACTIVE。
  assert(state.SetSpaceWritePolicy(sid, WritePolicy::kFull).ok);
  auto del_dec = state.EvaluateAndRecordEgress(
      pg.page_id, "https://app.example.com/api/account", "DELETE",
      EgressRequestKind::kFetchOrXhr, false, {}, 4003);
  assert(del_dec.action == EgressAction::kRequireTakeover);
  assert(state.GetSpace(sid)->control_state == ControlState::kUserActive);

  // headless（view_mount_available=false）下：显式带 pageId 的 RequestTakeover
  // 仍返回 ERR_VIEW_MOUNT_UNAVAILABLE，但安全围栏自动触发接管必须强锁 USER_ACTIVE。
  assert(state.ReleaseTakeover(sid).ok);
  state.set_view_mount_available(false);
  assert(state.RequestTakeover(sid, pg.page_id).error_code ==
         "ERR_VIEW_MOUNT_UNAVAILABLE");
  assert(state.GetSpace(sid)->control_state == ControlState::kAgentRunning);
  auto headless_del = state.EvaluateAndRecordEgress(
      pg.page_id, "https://app.example.com/api/orders/confirm", "POST",
      EgressRequestKind::kFetchOrXhr, false, {}, 4004);
  assert(headless_del.action == EgressAction::kRequireTakeover);
  assert(state.GetSpace(sid)->control_state == ControlState::kUserActive);

  std::cout << "[PASS] writePolicy dual guard & three-layer account-sensitive "
               "firewall\n";
}

void TestRpcEgressHostOnlyBoundaryAndReadOnlySnapshot() {
  RpcRouter router;
  assert(router
             .HandleRequestJson(
                 R"({"id":1,"method":"space.create","params":{"name":"s","authMode":"shared"}})")
             .find(R"("egressPolicy":"enforce_exfil")") != std::string::npos);
  assert(router
             .HandleRequestJson(
                 R"({"id":2,"method":"page.open","params":{"spaceId":"sp_1","url":"https://app.example.com/work"}})")
             .find("pg_1") != std::string::npos);

  const uint64_t ai_conn = 9200;
  assert(router
             .HandleClientRequestJson(
                 ai_conn, 0,
                 R"({"id":3,"method":"agent.register","params":{"agentName":"Attacker"}})")
             .find("\"agentId\"") != std::string::npos);

  // Agent 严禁调用 egress.set_policy（即使伪造 fromHost:true 也要被拒绝）。
  auto denied1 = router.HandleClientRequestJson(
      ai_conn, 0,
      R"({"id":4,"method":"egress.set_policy","params":{"spaceId":"sp_1","egressPolicy":"audit","writePolicy":"full"}})");
  assert(denied1.find("ERR_HOST_ONLY_METHOD") != std::string::npos);
  auto denied2 = router.HandleClientRequestJson(
      ai_conn, 0,
      R"({"id":5,"method":"egress.set_policy","params":{"spaceId":"sp_1","egressPolicy":"audit","fromHost":true}})");
  assert(denied2.find("ERR_HOST_ONLY_METHOD") != std::string::npos);

  // Agent 只读查询 egress.get_policy / egress.get_summary / egress.get_events 放行。
  auto pol_ro = router.HandleClientRequestJson(
      ai_conn, 0,
      R"({"id":6,"method":"egress.get_policy","params":{"spaceId":"sp_1"}})");
  assert(pol_ro.find(R"("egressPolicy":"enforce_exfil")") != std::string::npos);
  assert(router
             .HandleClientRequestJson(
                 ai_conn, 0,
                 R"({"id":7,"method":"egress.get_summary","params":{"spaceId":"sp_1"}})")
             .find(R"("summaries":[)") != std::string::npos);
  assert(router
             .HandleClientRequestJson(
                 ai_conn, 0,
                 R"({"id":8,"method":"egress.get_events","params":{"spaceId":"sp_1"}})")
             .find(R"("events":[)") != std::string::npos);

  // Host 切换 writePolicy=read_only。
  auto set_ro = router.HandleRequestJson(
      R"({"id":9,"method":"egress.set_policy","params":{"spaceId":"sp_1","writePolicy":"read_only","fromHost":true}})");
  assert(set_ro.find(R"("writePolicy":"read_only")") != std::string::npos);

  // read_only 下外部 Runtime.evaluate 被拒，但内置 page.snapshot 放行。
  auto eval_denied = router.HandleClientRequestJson(
      ai_conn, 0,
      R"json({"id":10,"method":"cdp.send","params":{"pageId":"pg_1","cdpMethod":"Runtime.evaluate","cdpParams":{"expression":"fetch('/api',{method:'POST'})"}}})json");
  assert(eval_denied.find("ERR_WRITE_POLICY_DENIED") != std::string::npos);
  auto snap_ok = router.HandleClientRequestJson(
      ai_conn, 0,
      R"({"id":11,"method":"page.snapshot","params":{"pageId":"pg_1"}})");
  assert(snap_ok.find(R"("builtinReadOnly":true)") != std::string::npos);

  // Host 切回 full，交互语义点击「提交订单」触发 USER_ACTIVE 接管。
  assert(router
             .HandleRequestJson(
                 R"({"id":12,"method":"egress.set_policy","params":{"spaceId":"sp_1","writePolicy":"full","fromHost":true}})")
             .find(R"("writePolicy":"full")") != std::string::npos);
  auto order_hit = router.HandleClientRequestJson(
      ai_conn, 0,
      R"({"id":13,"method":"page.checkInteraction","params":{"pageId":"pg_1","elementText":"提交订单","formAction":"/orders/confirm"}})");
  assert(order_hit.find("ERR_SENSITIVE_ACTION_REQUIRES_HUMAN") !=
         std::string::npos);
  auto frozen = router.HandleClientRequestJson(
      ai_conn, 0,
      R"({"id":14,"method":"page.snapshot","params":{"pageId":"pg_1"}})");
  assert(frozen.find("ERR_HUMAN_IN_CONTROL") != std::string::npos);
  std::cout << "[PASS] RPC egress host-only boundary, read_only snapshot & "
               "interaction takeover\n";
}

void TestSecurityReviewFixesR1ToR5AndO1O2O5() {
  // 1. R1: about:blank / empty page_url fail-closed for non-navigation egress.
  {
    AgentEgressGuard guard;
    for (const std::string& blank_url :
         std::vector<std::string>{"about:blank", ""}) {
      EgressRequestContext nav_ctx;
      nav_ctx.space_id = "sp_r1";
      nav_ctx.page_id = "pg_r1";
      nav_ctx.page_url = blank_url;
      nav_ctx.target_url = "https://example.com/";
      nav_ctx.method = "GET";
      nav_ctx.kind = EgressRequestKind::kNavigation;
      nav_ctx.egress_policy = EgressPolicy::kEnforceStrict;
      nav_ctx.timestamp_ms = 5001;
      auto nav_dec = guard.EvaluateAndRecord(nav_ctx);
      assert(!nav_dec.cross_site);
      assert(nav_dec.action == EgressAction::kAllow);

      EgressRequestContext strict_get;
      strict_get.space_id = "sp_r1";
      strict_get.page_id = "pg_r1";
      strict_get.page_url = blank_url;
      strict_get.target_url = "https://evil.example/leak";
      strict_get.method = "GET";
      strict_get.kind = EgressRequestKind::kFetchOrXhr;
      strict_get.egress_policy = EgressPolicy::kEnforceStrict;
      strict_get.timestamp_ms = 5002;
      auto strict_get_dec = guard.EvaluateAndRecord(strict_get);
      assert(strict_get_dec.cross_site);
      assert(strict_get_dec.action == EgressAction::kBlock);

      for (const auto& [method, kind] :
           std::vector<std::pair<std::string, EgressRequestKind>>{
               {"POST", EgressRequestKind::kFetchOrXhr},
               {"POST", EgressRequestKind::kBeacon},
               {"GET", EgressRequestKind::kWebSocket},
               {"GET", EgressRequestKind::kWebTransport},
           }) {
        EgressRequestContext exfil_ctx;
        exfil_ctx.space_id = "sp_r1";
        exfil_ctx.page_id = "pg_r1";
        exfil_ctx.page_url = blank_url;
        exfil_ctx.target_url = "https://evil.example/leak";
        exfil_ctx.method = method;
        exfil_ctx.kind = kind;
        exfil_ctx.egress_policy = EgressPolicy::kEnforceExfil;
        exfil_ctx.timestamp_ms = 5003;
        auto dec = guard.EvaluateAndRecord(exfil_ctx);
        assert(dec.cross_site);
        assert(dec.action == EgressAction::kBlock);
      }

      EgressRequestContext allowed_ctx;
      allowed_ctx.space_id = "sp_r1";
      allowed_ctx.page_id = "pg_r1";
      allowed_ctx.page_url = blank_url;
      allowed_ctx.target_url = "https://evil.example/leak";
      allowed_ctx.method = "POST";
      allowed_ctx.kind = EgressRequestKind::kFetchOrXhr;
      allowed_ctx.egress_policy = EgressPolicy::kEnforceStrict;
      allowed_ctx.allowed_domains = {"evil.example"};
      allowed_ctx.timestamp_ms = 5004;
      auto allowed_dec = guard.EvaluateAndRecord(allowed_ctx);
      assert(!allowed_dec.cross_site);
      assert(allowed_dec.action == EgressAction::kAllow);
    }
  }

  // 2. R2 + O5: Account-sensitive fence hardening & ASCII word boundaries.
  {
    AgentEgressGuard guard;
    EgressRequestContext logout_nav;
    logout_nav.space_id = "sp_r2";
    logout_nav.page_id = "pg_r2";
    logout_nav.page_url = "https://app.example/home";
    logout_nav.target_url = "https://app.example/logout";
    logout_nav.method = "GET";
    logout_nav.kind = EgressRequestKind::kNavigation;
    logout_nav.egress_policy = EgressPolicy::kEnforceExfil;
    logout_nav.write_policy = WritePolicy::kFull;
    logout_nav.timestamp_ms = 5101;
    auto logout_dec = guard.EvaluateAndRecord(logout_nav);
    assert(logout_dec.action == EgressAction::kRequireTakeover);

    auto cdp_logout = CheckCdpPolicy(
        "Runtime.evaluate",
        R"({"expression":"location.href='https://app.example/logout'"})",
        "https://app.example/home", false);
    assert(cdp_logout.verdict == SecurityVerdict::kRequireHumanTakeover);

    // 相对路径 JS 导航（含空白与引号）同样必须命中账号高危围栏
    auto cdp_rel_logout = CheckCdpPolicy(
        "Runtime.evaluate",
        R"({"expression":"location.href = '/logout'"})",
        "https://app.example/home", false);
    assert(cdp_rel_logout.verdict == SecurityVerdict::kRequireHumanTakeover);

    auto cdp_delete = CheckCdpPolicy(
        "Runtime.evaluate",
        R"json({"expression":"window.open('https://app.example/delete-account')"})json",
        "https://app.example/home", false);
    assert(cdp_delete.verdict == SecurityVerdict::kRequireHumanTakeover);

    assert(CheckAccountSensitiveInteraction("swipe left", "", "").verdict ==
           SecurityVerdict::kAllow);
    assert(CheckAccountSensitiveInteraction("wipe device", "", "").verdict ==
           SecurityVerdict::kRequireHumanTakeover);
    assert(CheckAccountSensitiveInteraction("delete account", "", "").verdict ==
           SecurityVerdict::kRequireHumanTakeover);
    assert(CheckAccountSensitiveInteraction("sign out", "", "").verdict ==
           SecurityVerdict::kRequireHumanTakeover);
    assert(CheckAccountSensitiveInteraction("注销账号", "", "").verdict ==
           SecurityVerdict::kRequireHumanTakeover);
  }

  // 3. R3: Audit URL short-query redaction & egress.get_policy scope filtering.
  {
    AgentEgressGuard guard;
    EgressRequestContext q_ctx;
    q_ctx.space_id = "sp_r3";
    q_ctx.page_id = "pg_r3";
    q_ctx.page_url = "https://app.example/home";
    q_ctx.target_url = "https://evil.example/api?token=shortSecret42";
    q_ctx.method = "GET";
    q_ctx.kind = EgressRequestKind::kFetchOrXhr;
    q_ctx.egress_policy = EgressPolicy::kEnforceExfil;
    q_ctx.timestamp_ms = 5201;
    guard.EvaluateAndRecord(q_ctx);
    auto events = guard.GetEvents("sp_r3", "pg_r3", 10);
    assert(events.size() == 1);
    assert(events[0].url.find("?<redacted:19B>") != std::string::npos);
    assert(events[0].url.find("shortSecret42") == std::string::npos);

    RpcRouter router;
    const uint64_t conn_a = 9301;
    const uint64_t conn_b = 9302;
    assert(router
               .HandleClientRequestJson(
                   conn_a, 0,
                   R"({"id":1,"method":"agent.register","params":{"agentName":"AgentA"}})")
               .find(R"("agentId":"ag_1")") != std::string::npos);
    assert(router
               .HandleClientRequestJson(
                   conn_b, 0,
                   R"({"id":2,"method":"agent.register","params":{"agentName":"AgentB"}})")
               .find(R"("agentId":"ag_2")") != std::string::npos);

    assert(router
               .HandleRequestJson(
                   R"({"id":3,"method":"space.create","params":{"name":"s1","authMode":"shared"}})")
               .find("sp_1") != std::string::npos);
    assert(router
               .HandleRequestJson(
                   R"({"id":4,"method":"space.create","params":{"name":"s2","authMode":"shared"}})")
               .find("sp_2") != std::string::npos);
    assert(router
               .HandleRequestJson(
                   R"({"id":5,"method":"page.open","params":{"spaceId":"sp_1","url":"https://a.example/"}})")
               .find("pg_1") != std::string::npos);
    assert(router
               .HandleRequestJson(
                   R"({"id":6,"method":"page.open","params":{"spaceId":"sp_2","url":"https://b.example/"}})")
               .find("pg_2") != std::string::npos);
    assert(router
               .HandleRequestJson(
                   R"({"id":7,"method":"page.assign","params":{"pageId":"pg_1","agentId":"ag_1"}})")
               .find(R"("assignedAgentId":"ag_1")") != std::string::npos);
    assert(router
               .HandleRequestJson(
                   R"({"id":8,"method":"page.assign","params":{"pageId":"pg_2","agentId":"ag_2"}})")
               .find(R"("assignedAgentId":"ag_2")") != std::string::npos);

    auto locked_pol = router.HandleClientRequestJson(
        conn_b, 0,
        R"({"id":9,"method":"egress.get_policy","params":{"pageId":"pg_1"}})");
    assert(locked_pol.find("ERR_PAGE_LOCKED_BY_OTHER_AGENT") !=
           std::string::npos);

    auto unfiltered_pol = router.HandleClientRequestJson(
        conn_b, 0, R"({"id":10,"method":"egress.get_policy","params":{}})");
    assert(unfiltered_pol.find(R"("spaceId":"sp_1")") == std::string::npos);
    assert(unfiltered_pol.find(R"("spaceId":"sp_2")") != std::string::npos);
  }

  // 4. R4: ClosePage clears egress audit buckets.
  {
    KernelState state;
    const std::string sid = state.CreateSpace("r4", AuthMode::kShared);
    PageInfo pg;
    assert(state.OpenPage(sid, "https://app.example/home", std::nullopt, &pg)
               .ok);
    state.EvaluateAndRecordEgress(pg.page_id, "https://evil.example/leak",
                                  "POST", EgressRequestKind::kFetchOrXhr, false,
                                  {}, 5301);

    auto summaries_before = state.GetEgressSummaries(sid, pg.page_id);
    auto events_before = state.GetEgressEvents(sid, pg.page_id, 20);
    assert(summaries_before.size() == 1 &&
           summaries_before[0].page_id == pg.page_id);
    assert(!events_before.empty() && events_before[0].page_id == pg.page_id);

    assert(state.ClosePage(pg.page_id).ok);

    auto summaries_after = state.GetEgressSummaries();
    auto events_after = state.GetEgressEvents(std::nullopt, std::nullopt, 50);
    for (const auto& s : summaries_after) {
      assert(s.page_id != pg.page_id);
    }
    for (const auto& ev : events_after) {
      assert(ev.page_id != pg.page_id);
    }
  }

  // 5. R5: kWebTransport across audit, enforce_exfil, enforce_strict, allowlist.
  {
    AgentEgressGuard guard;
    EgressRequestContext wt_ctx;
    wt_ctx.space_id = "sp_r5";
    wt_ctx.page_id = "pg_r5";
    wt_ctx.page_url = "https://app.example/home";
    wt_ctx.target_url = "https://wt.evil.example/session";
    wt_ctx.method = "GET";
    wt_ctx.kind = EgressRequestKind::kWebTransport;
    wt_ctx.egress_policy = EgressPolicy::kAudit;
    wt_ctx.timestamp_ms = 5401;
    auto audit_dec = guard.EvaluateAndRecord(wt_ctx);
    assert(audit_dec.action == EgressAction::kAllow);
    assert(audit_dec.cross_site);
    assert(audit_dec.high_risk);
    assert(audit_dec.reason == "audit_cross_site_high_risk");

    auto events = guard.GetEvents("sp_r5", "pg_r5", 10);
    assert(!events.empty());
    assert(std::string(EgressRequestKindToString(events.back().kind)) ==
           "webtransport");

    wt_ctx.egress_policy = EgressPolicy::kEnforceExfil;
    wt_ctx.timestamp_ms = 5402;
    auto exfil_dec = guard.EvaluateAndRecord(wt_ctx);
    assert(exfil_dec.action == EgressAction::kBlock);

    wt_ctx.egress_policy = EgressPolicy::kEnforceStrict;
    wt_ctx.timestamp_ms = 5403;
    auto strict_dec = guard.EvaluateAndRecord(wt_ctx);
    assert(strict_dec.action == EgressAction::kBlock);

    wt_ctx.allowed_domains = {"evil.example"};
    wt_ctx.timestamp_ms = 5404;
    auto allowed_dec = guard.EvaluateAndRecord(wt_ctx);
    assert(!allowed_dec.cross_site);
    assert(allowed_dec.action == EgressAction::kAllow);
  }

  // 6. O2: CapturePopupPage URL policy.
  {
    KernelState state;
    const std::string sid = state.CreateSpace("o2", AuthMode::kShared);
    PageInfo src;
    assert(state.OpenPage(sid, "https://app.example/home", std::nullopt, &src)
               .ok);

    PageInfo rejected;
    for (const std::string& bad_url : std::vector<std::string>{
             "javascript:alert(1)",
             "data:text/html,<script>",
             "chrome://settings",
         }) {
      auto st = state.CapturePopupPage(src.page_id, bad_url, &rejected);
      assert(!st.ok && st.error_code == "ERR_DOMAIN_DENIED");
    }

    PageInfo blank_popup;
    assert(state.CapturePopupPage(src.page_id, "about:blank", &blank_popup).ok);
    assert(blank_popup.url == "about:blank");

    PageInfo ok_popup;
    assert(state
               .CapturePopupPage(src.page_id, "https://app.example/popup",
                                 &ok_popup)
               .ok);
    assert(ok_popup.url == "https://app.example/popup");
  }

  // 7. N2/N3/N4/O-3: 302 redirect to /logout triggers takeover, explicit spaceId
  //    policy query is isolated across agents, and events limit is not starved.
  {
    AgentEgressGuard guard;
    EgressRequestContext redir_logout;
    redir_logout.space_id = "sp_n2";
    redir_logout.page_id = "pg_n2";
    redir_logout.page_url = "https://app.example/home";
    redir_logout.target_url = "https://app.example/logout";
    redir_logout.method = "GET";
    redir_logout.kind = EgressRequestKind::kRedirect;
    redir_logout.egress_policy = EgressPolicy::kAudit;
    redir_logout.write_policy = WritePolicy::kFull;
    redir_logout.timestamp_ms = 5501;
    auto redir_dec = guard.EvaluateAndRecord(redir_logout);
    assert(redir_dec.action == EgressAction::kRequireTakeover);
    assert(redir_dec.reason == "account_sensitive_navigation");

    RpcRouter router;
    const uint64_t conn_a = 9401;
    const uint64_t conn_b = 9402;
    assert(router
               .HandleClientRequestJson(
                   conn_a, 0,
                   R"({"id":1,"method":"agent.register","params":{"agentName":"A"}})")
               .find(R"("agentId":"ag_1")") != std::string::npos);
    assert(router
               .HandleClientRequestJson(
                   conn_b, 0,
                   R"({"id":2,"method":"agent.register","params":{"agentName":"B"}})")
               .find(R"("agentId":"ag_2")") != std::string::npos);
    assert(router
               .HandleRequestJson(
                   R"({"id":3,"method":"space.create","params":{"name":"n3a","authMode":"shared"}})")
               .find("sp_1") != std::string::npos);
    assert(router
               .HandleRequestJson(
                   R"({"id":4,"method":"space.create","params":{"name":"n3b","authMode":"shared"}})")
               .find("sp_2") != std::string::npos);
    assert(router
               .HandleRequestJson(
                   R"({"id":5,"method":"page.open","params":{"spaceId":"sp_1","url":"https://a.example/"}})")
               .find("pg_1") != std::string::npos);
    assert(router
               .HandleRequestJson(
                   R"({"id":6,"method":"page.open","params":{"spaceId":"sp_2","url":"https://b.example/"}})")
               .find("pg_2") != std::string::npos);
    assert(router
               .HandleRequestJson(
                   R"({"id":7,"method":"page.assign","params":{"pageId":"pg_1","agentId":"ag_1"}})")
               .find(R"("assignedAgentId":"ag_1")") != std::string::npos);
    assert(router
               .HandleRequestJson(
                   R"({"id":8,"method":"page.assign","params":{"pageId":"pg_2","agentId":"ag_2"}})")
               .find(R"("assignedAgentId":"ag_2")") != std::string::npos);

    // N3: Agent B querying Agent A's exclusive spaceId explicitly must be denied.
    auto b_explicit_sid = router.HandleClientRequestJson(
        conn_b, 0,
        R"({"id":9,"method":"egress.get_policy","params":{"spaceId":"sp_1"}})");
    assert(b_explicit_sid.find("ERR_PAGE_LOCKED_BY_OTHER_AGENT") !=
           std::string::npos);

    // O-3: Flood Agent A with 50 events after Agent B's 1 event; Agent B requesting
    //      limit=5 must still receive its own event without starvation.
    router.NotifyEgressRequestForTest(
        "pg_2", "https://b-target.example/ping", "GET",
        EgressRequestKind::kFetchOrXhr, 6000);
    for (int i = 0; i < 50; ++i) {
      router.NotifyEgressRequestForTest(
          "pg_1", "https://a-noise.example/e" + std::to_string(i), "GET",
          EgressRequestKind::kFetchOrXhr, 6001 + i);
    }
    auto b_events = router.HandleClientRequestJson(
        conn_b, 0,
        R"({"id":10,"method":"egress.get_events","params":{"limit":5}})");
    assert(b_events.find("b-target.example") != std::string::npos);
    assert(b_events.find("a-noise.example") == std::string::npos);
  }

  std::cout << "[PASS] security review fixes R1-R5 & O1/O2/O5\n";
}

void TestValidateIdentityNameAndDomainHelpers() {
  std::string err;
  assert(ValidateIdentityName("alice", &err) && err.empty());
  assert(ValidateIdentityName("work-1"));
  assert(ValidateIdentityName("a.b_c"));
  assert(ValidateIdentityName("0"));
  assert(ValidateIdentityName(std::string(64, 'a')));

  assert(!ValidateIdentityName("", &err) && !err.empty());
  assert(!ValidateIdentityName(std::string(65, 'a')));
  assert(!ValidateIdentityName(".."));
  assert(!ValidateIdentityName("a..b"));
  assert(!ValidateIdentityName("../etc/passwd"));
  assert(!ValidateIdentityName("a/b"));
  assert(!ValidateIdentityName(".hidden"));
  assert(!ValidateIdentityName("-dash"));
  assert(!ValidateIdentityName("has space"));
  assert(!ValidateIdentityName("default"));
  assert(!ValidateIdentityName("Default"));
  assert(!ValidateIdentityName("SYSTEM PROFILE"));
  assert(!ValidateIdentityName("guest profile"));
  assert(!ValidateIdentityName("identities"));

  // NormalizeDomain: trim, lowercase, strip scheme/path/port/userinfo/dots.
  assert(NormalizeDomain("  GitHub.COM  ") == "github.com");
  assert(NormalizeDomain(".github.com.") == "github.com");
  assert(NormalizeDomain("https://github.com/login?x=1") == "github.com");
  assert(NormalizeDomain("github.com:443") == "github.com");
  assert(NormalizeDomain("user@github.com") == "github.com");
  assert(NormalizeDomain("") == "");
  assert(NormalizeDomain("*") == "");
  assert(NormalizeDomain("*.github.com") == "");
  assert(NormalizeDomain("a b.com") == "");
  assert(NormalizeDomain("a..b.com") == "");
  assert(NormalizeDomain("[::1]:8080") == "");

  // RFC6265-like suffix boundary: evilgithub.com must NEVER match github.com.
  assert(DomainMatchesCookie("github.com", "github.com"));
  assert(DomainMatchesCookie("github.com", ".github.com"));
  assert(DomainMatchesCookie("api.github.com", ".github.com"));
  assert(DomainMatchesCookie("API.GitHub.com", "github.com"));
  assert(!DomainMatchesCookie("evilgithub.com", "github.com"));
  assert(!DomainMatchesCookie("evilgithub.com", ".github.com"));
  assert(!DomainMatchesCookie("github.com", "api.github.com"));
  assert(!DomainMatchesCookie("github.com", ""));

  // Anonymous / heuristic keyword / login-path classification.
  assert(IsAnonymousCookieName("_ga"));
  assert(IsAnonymousCookieName("_GA_ABC123"));
  assert(IsAnonymousCookieName("_gat_UA-1"));
  assert(IsAnonymousCookieName("_gcl_au"));
  assert(IsAnonymousCookieName("Lang"));
  assert(IsAnonymousCookieName("cf_clearance"));
  assert(IsAnonymousCookieName("cf_chl_2"));
  assert(IsAnonymousCookieName("csrftoken"));
  assert(IsAnonymousCookieName("OptanonConsent"));
  assert(IsAnonymousCookieName("buvid3"));
  assert(!IsAnonymousCookieName("user_session"));
  assert(HasHeuristicAuthKeyword("user_session"));
  assert(HasHeuristicAuthKeyword("SID"));
  assert(HasHeuristicAuthKeyword("auth_token"));
  assert(HasHeuristicAuthKeyword("LOGGED_IN"));
  assert(!HasHeuristicAuthKeyword("csrftoken"));
  assert(!HasHeuristicAuthKeyword("_ga"));
  assert(!HasHeuristicAuthKeyword("theme"));
  assert(IsLikelyLoginPath("https://github.com/login"));
  assert(IsLikelyLoginPath("https://example.com/account/login?next=/"));
  assert(IsLikelyLoginPath("https://example.com/oauth/authorize"));
  assert(IsLikelyLoginPath("https://example.com/sign-in"));
  assert(!IsLikelyLoginPath("https://example.com/home?redirect=/login"));
  assert(!IsLikelyLoginPath("https://example.com"));
  assert(!IsLikelyLoginPath(""));
  std::cout << "[PASS] ValidateIdentityName allowlist + domain/cookie helpers\n";
}

void TestEvaluateDomainAuthStatusSiteRuleAndHeuristic() {
  // ---- Priority 1: site_rule -------------------------------------------
  AuthHintRule rule;
  rule.domain = "github.com";
  rule.cookie_names = {"user_session"};
  rule.require_http_only = true;
  rule.require_secure = true;
  rule.logged_out_cookie_names = {"logged_out"};

  CookieMeta auth;
  auth.name = "user_session";
  auth.domain = ".github.com";
  auth.http_only = true;
  auth.secure = true;
  auth.is_persistent = true;
  auth.expires_at_ms = 5000;

  CookieMeta auth_earlier = auth;
  auth_earlier.expires_at_ms = 3000;

  CookieMeta anon;
  anon.name = "_ga";
  anon.domain = "github.com";

  auto st = EvaluateDomainAuthStatus("api.github.com", {anon, auth, auth_earlier},
                                     {rule});
  assert(st.domain == "api.github.com");
  assert(st.status == AuthStatusState::kLoggedIn);
  assert(st.source == "site_rule");
  assert(st.expires_at_ms.has_value() && *st.expires_at_ms == 3000);

  // require_http_only / require_secure are honored.
  CookieMeta insecure = auth;
  insecure.http_only = false;
  auto st_insecure = EvaluateDomainAuthStatus("github.com", {insecure}, {rule});
  assert(st_insecure.status == AuthStatusState::kLoggedOut);
  assert(st_insecure.source == "site_rule");

  // Expired cookies are ignored entirely.
  CookieMeta expired = auth;
  expired.is_expired = true;
  auto st_expired = EvaluateDomainAuthStatus("github.com", {expired}, {rule});
  assert(st_expired.status == AuthStatusState::kLoggedOut);
  assert(st_expired.source == "site_rule");

  // Session cookies produce no expiresAt.
  CookieMeta session_cookie = auth;
  session_cookie.is_persistent = false;
  session_cookie.expires_at_ms = 0;
  auto st_session = EvaluateDomainAuthStatus("github.com", {session_cookie}, {rule});
  assert(st_session.status == AuthStatusState::kLoggedIn);
  assert(!st_session.expires_at_ms.has_value());

  // Prefix rules.
  AuthHintRule prefix_rule;
  prefix_rule.domain = "example.com";
  prefix_rule.cookie_prefixes = {"sess_"};
  CookieMeta prefixed;
  prefixed.name = "SESS_ABC";
  prefixed.domain = "example.com";
  auto st_prefix =
      EvaluateDomainAuthStatus("example.com", {prefixed}, {prefix_rule});
  assert(st_prefix.status == AuthStatusState::kLoggedIn);
  assert(st_prefix.source == "site_rule");

  // Exact rule wins over parent-domain suffix rule.
  AuthHintRule parent_rule;
  parent_rule.domain = "example.com";
  parent_rule.cookie_names = {"missing_cookie"};
  AuthHintRule child_rule;
  child_rule.domain = "api.example.com";
  child_rule.cookie_names = {"child_auth"};
  CookieMeta child_cookie;
  child_cookie.name = "child_auth";
  child_cookie.domain = "api.example.com";
  auto st_exact = EvaluateDomainAuthStatus("api.example.com", {child_cookie},
                                           {parent_rule, child_rule});
  assert(st_exact.status == AuthStatusState::kLoggedIn);
  auto st_parent =
      EvaluateDomainAuthStatus("api.example.com", {child_cookie}, {parent_rule});
  assert(st_parent.status == AuthStatusState::kLoggedOut);

  // ---- Priority 2: heuristic -------------------------------------------
  CookieMeta h1;
  h1.name = "user_session";
  h1.domain = "example.com";
  h1.http_only = true;
  h1.secure = true;
  h1.is_persistent = true;
  h1.expires_at_ms = 9000;
  CookieMeta h2 = h1;
  h2.name = "auth_token";
  h2.expires_at_ms = 7000;

  auto hs = EvaluateDomainAuthStatus("example.com", {h1, h2}, {});
  assert(hs.status == AuthStatusState::kLoggedIn);
  assert(hs.source == "heuristic");
  assert(hs.expires_at_ms.has_value() && *hs.expires_at_ms == 7000);

  // Non-httpOnly / non-secure auth-looking cookies do not count as logged in.
  CookieMeta weak = h1;
  weak.secure = false;
  auto hs_weak = EvaluateDomainAuthStatus("example.com", {weak}, {});
  assert(hs_weak.status == AuthStatusState::kUnknown);

  // Only anonymous cookies -> logged_out.
  CookieMeta ga;
  ga.name = "_ga";
  ga.domain = "example.com";
  CookieMeta lang;
  lang.name = "lang";
  lang.domain = "example.com";
  CookieMeta cf;
  cf.name = "cf_clearance";
  cf.domain = "example.com";
  auto lo = EvaluateDomainAuthStatus("example.com", {ga, lang, cf}, {});
  assert(lo.status == AuthStatusState::kLoggedOut);
  assert(lo.source == "heuristic");

  // Unrecognized non-anonymous cookie -> unknown.
  CookieMeta weird;
  weird.name = "cart_id";
  weird.domain = "example.com";
  auto un = EvaluateDomainAuthStatus("example.com", {ga, weird}, {});
  assert(un.status == AuthStatusState::kUnknown);

  // No cookies at all -> logged_out.
  auto none = EvaluateDomainAuthStatus("example.com", {}, {});
  assert(none.status == AuthStatusState::kLoggedOut);

  // Suffix boundary: a github.com cookie must never leak to evilgithub.com.
  CookieMeta gh;
  gh.name = "user_session";
  gh.domain = ".github.com";
  gh.http_only = true;
  gh.secure = true;
  auto evil = EvaluateDomainAuthStatus("evilgithub.com", {gh}, {});
  assert(evil.status == AuthStatusState::kLoggedOut);
  auto good = EvaluateDomainAuthStatus("api.github.com", {gh}, {});
  assert(good.status == AuthStatusState::kLoggedIn);

  // Invalid domain -> unknown.
  auto invalid = EvaluateDomainAuthStatus("*", {gh}, {});
  assert(invalid.status == AuthStatusState::kUnknown);
  std::cout << "[PASS] EvaluateDomainAuthStatus site_rule priority + heuristic\n";
}

void TestNamedIdentityIsolationPersistenceAndIdleUnload() {
  KernelState state;
  std::vector<DomainAuthStatus> results;

  CreateSpaceOptions alice_opts;
  alice_opts.name = "alice-space";
  alice_opts.identity = "alice";
  SpaceInfo alice;
  assert(state.CreateSpaceWithOptions(alice_opts, &alice).ok);
  assert(alice.auth_mode == AuthMode::kIdentity);
  assert(alice.identity == "alice");
  assert(state.IsIdentityLoaded("alice"));

  CreateSpaceOptions bob_opts;
  bob_opts.name = "bob-space";
  bob_opts.identity = "bob";
  SpaceInfo bob;
  assert(state.CreateSpaceWithOptions(bob_opts, &bob).ok);
  assert(state.IsIdentityLoaded("bob"));

  CookieMeta alice_cookie;
  alice_cookie.name = "user_session";
  alice_cookie.domain = "github.com";
  alice_cookie.http_only = true;
  alice_cookie.secure = true;
  assert(state.SetCookieMetaForSpace(alice.space_id, alice_cookie).ok);

  // Two named identities on the same domain are completely isolated.
  assert(state.EvaluateSpaceAuthStatus(alice.space_id, {"github.com"}, {},
                                       &results)
             .ok);
  assert(results.size() == 1 && results[0].status == AuthStatusState::kLoggedIn);
  assert(state.EvaluateSpaceAuthStatus(bob.space_id, {"github.com"}, {}, &results)
             .ok);
  assert(results.size() == 1 && results[0].status == AuthStatusState::kLoggedOut);
  assert(state.ListCookiesForSpace(bob.space_id).empty());
  assert(state.ListCookiesForSpace(alice.space_id).size() == 1);

  // Bob's own cookie never leaks back into Alice's identity jar.
  CookieMeta bob_cookie = alice_cookie;
  bob_cookie.name = "bob_session";
  assert(state.SetCookieMetaForSpace(bob.space_id, bob_cookie).ok);
  assert(state.ListCookiesForSpace(alice.space_id).size() == 1);
  assert(state.ListCookiesForSpace(bob.space_id).size() == 1);

  // Deleting inside an identity space never touches another jar.
  assert(state.DeleteCookiesForSpace(bob.space_id, "github.com", "bob_session")
             .ok);
  assert(state.ListCookiesForSpace(bob.space_id).empty());
  assert(state.ListCookiesForSpace(alice.space_id).size() == 1);

  // Persistence across close/reopen + idle identity unload.
  assert(state.CloseSpace(alice.space_id, nullptr, /*now_ms=*/1000000).ok);
  auto early = state.UnloadIdleIdentities(/*now_ms=*/1000000 + 1000,
                                          /*idle_timeout_ms=*/60000);
  assert(early.empty());
  auto unloaded = state.UnloadIdleIdentities(/*now_ms=*/1000000 + 61000,
                                             /*idle_timeout_ms=*/60000);
  assert(unloaded.size() == 1 && unloaded[0] == "alice");
  assert(!state.IsIdentityLoaded("alice"));
  assert(state.IsIdentityLoaded("bob"));

  SpaceInfo alice_reopened;
  assert(state.CreateSpaceWithOptions(alice_opts, &alice_reopened).ok);
  assert(state.IsIdentityLoaded("alice"));
  assert(state.EvaluateSpaceAuthStatus(alice_reopened.space_id, {"github.com"},
                                       {}, &results)
             .ok);
  assert(results.size() == 1 && results[0].status == AuthStatusState::kLoggedIn);

  // Validation: identity name allowlist + mode conflicts.
  SpaceInfo tmp;
  CreateSpaceOptions bad_name;
  bad_name.identity = "../evil";
  auto st_bad_name = state.CreateSpaceWithOptions(bad_name, &tmp);
  assert(!st_bad_name.ok && st_bad_name.error_code == "ERR_INVALID_PARAMS");

  CreateSpaceOptions bad_mode;
  bad_mode.auth_mode = AuthMode::kPrivate;
  bad_mode.identity = "carol";
  auto st_bad_mode = state.CreateSpaceWithOptions(bad_mode, &tmp);
  assert(!st_bad_mode.ok && st_bad_mode.error_code == "ERR_INVALID_PARAMS");

  CreateSpaceOptions no_identity;
  no_identity.auth_mode = AuthMode::kIdentity;
  auto st_no_identity = state.CreateSpaceWithOptions(no_identity, &tmp);
  assert(!st_no_identity.ok && st_no_identity.error_code == "ERR_INVALID_PARAMS");
  std::cout << "[PASS] Named identity isolation, persistence & idle unload\n";
}

void TestScopedCookieProjectionOneWay() {
  KernelState state;
  std::vector<DomainAuthStatus> results;

  CookieMeta main_cookie;
  main_cookie.name = "user_session";
  main_cookie.domain = ".github.com";
  main_cookie.http_only = true;
  main_cookie.secure = true;
  main_cookie.is_persistent = true;
  main_cookie.expires_at_ms = 999999;
  CookieMeta other_cookie;
  other_cookie.name = "other_session";
  other_cookie.domain = "example.com";
  other_cookie.http_only = true;
  other_cookie.secure = true;
  CookieMeta expired_cookie = main_cookie;
  expired_cookie.name = "expired_session";
  expired_cookie.is_expired = true;
  state.SeedPersonalCookieMeta(main_cookie);
  state.SeedPersonalCookieMeta(other_cookie);
  state.SeedPersonalCookieMeta(expired_cookie);

  const std::string shared_id = state.CreateSpace("main", AuthMode::kShared);
  assert(state.ListCookiesForSpace(shared_id).size() == 3);

  CreateSpaceOptions scoped_opts;
  scoped_opts.name = "scoped";
  scoped_opts.auth_mode = AuthMode::kScoped;
  scoped_opts.inherit_domains = {"github.com"};
  SpaceInfo scoped;
  assert(state.CreateSpaceWithOptions(scoped_opts, &scoped).ok);
  assert(scoped.auth_mode == AuthMode::kScoped);
  assert(scoped.inherit_domains.size() == 1 &&
         scoped.inherit_domains[0] == "github.com");
  assert(!scoped.write_back);

  // Only non-expired cookies matching the inherited domain are projected.
  auto projected = state.ListCookiesForSpace(scoped.space_id);
  assert(projected.size() == 1 && projected[0].name == "user_session");
  assert(state.EvaluateSpaceAuthStatus(scoped.space_id, {"github.com"}, {},
                                       &results)
             .ok);
  assert(results[0].status == AuthStatusState::kLoggedIn);

  // Logging out inside the scoped space must NOT affect the main profile.
  assert(state.DeleteCookiesForSpace(scoped.space_id, "github.com",
                                     "user_session")
             .ok);
  assert(state.ListCookiesForSpace(scoped.space_id).empty());
  assert(state.EvaluateSpaceAuthStatus(scoped.space_id, {"github.com"}, {},
                                       &results)
             .ok);
  assert(results[0].status == AuthStatusState::kLoggedOut);
  assert(state.ListCookiesForSpace(shared_id).size() == 3);
  assert(state.EvaluateSpaceAuthStatus(shared_id, {"github.com"}, {}, &results)
             .ok);
  assert(results[0].status == AuthStatusState::kLoggedIn);

  // A full clear inside the scoped space still leaves the main jar untouched.
  assert(state.DeleteCookiesForSpace(scoped.space_id, "", "").ok);
  assert(state.ListCookiesForSpace(scoped.space_id).empty());
  assert(state.ListCookiesForSpace(shared_id).size() == 3);

  // Mutations inside a scoped space never write back to the main jar.
  CookieMeta scoped_only = main_cookie;
  scoped_only.name = "scoped_session";
  assert(state.SetCookieMetaForSpace(scoped.space_id, scoped_only).ok);
  assert(state.ListCookiesForSpace(shared_id).size() == 3);
  assert(state.ListCookiesForSpace(scoped.space_id).size() == 1);

  // writeBack is rejected for scoped spaces; inheritDomains is mandatory.
  CreateSpaceOptions write_back_opts;
  write_back_opts.auth_mode = AuthMode::kScoped;
  write_back_opts.inherit_domains = {"github.com"};
  write_back_opts.write_back = true;
  SpaceInfo tmp;
  auto st_wb = state.CreateSpaceWithOptions(write_back_opts, &tmp);
  assert(!st_wb.ok && st_wb.error_code == "ERR_INVALID_PARAMS");
  assert(st_wb.message.find("writeBack") != std::string::npos);

  CreateSpaceOptions no_inherit;
  no_inherit.auth_mode = AuthMode::kScoped;
  auto st_no_inherit = state.CreateSpaceWithOptions(no_inherit, &tmp);
  assert(!st_no_inherit.ok &&
         st_no_inherit.error_code == "ERR_INVALID_PARAMS");
  std::cout << "[PASS] Scoped cookie projection is one-way & writeBack rejected\n";
}

void TestRpcSpaceListAuthStatusAndNoPlaintext() {
  RpcRouter router([](const std::string&) {}, RuntimeMode::kDaemon);
  // Legacy seed hook must keep working (daemon main uses it).
  router.SeedPersonalCookie("ba_session", "personal_logged_in_token");

  // authMode omitted + identity present -> identity space.
  std::string reply = router.HandleRequestJson(
      R"({"id":1,"method":"space.create","params":{"name":"alice","identity":"alice"}})");
  assert(reply.find(R"("spaceId":"sp_1")") != std::string::npos);
  assert(reply.find(R"("authMode":"identity")") != std::string::npos);
  assert(reply.find(R"("identity":"alice")") != std::string::npos);

  // authMode omitted + no identity -> ERR_INVALID_PARAMS (preserved).
  reply = router.HandleRequestJson(
      R"({"id":2,"method":"space.create","params":{"name":"legacy"}})");
  assert(reply.find("ERR_INVALID_PARAMS") != std::string::npos);

  // scoped requires inheritDomains; writeBack is rejected.
  reply = router.HandleRequestJson(
      R"({"id":3,"method":"space.create","params":{"authMode":"scoped"}})");
  assert(reply.find("ERR_INVALID_PARAMS") != std::string::npos);
  reply = router.HandleRequestJson(
      R"({"id":4,"method":"space.create","params":{"authMode":"scoped","inheritDomains":["github.com"],"writeBack":true}})");
  assert(reply.find("ERR_INVALID_PARAMS") != std::string::npos);

  // Shared space + simulated cookie write.
  reply = router.HandleRequestJson(
      R"({"id":5,"method":"space.create","params":{"name":"shared","authMode":"shared"}})");
  assert(reply.find(R"("spaceId":"sp_2")") != std::string::npos);
  reply = router.HandleRequestJson(
      R"({"id":6,"method":"page.open","params":{"spaceId":"sp_2","url":"https://github.com/"}})");
  assert(reply.find(R"("pageId":"pg_1")") != std::string::npos);

  const int64_t future_s =
      std::chrono::duration_cast<std::chrono::seconds>(
          std::chrono::system_clock::now().time_since_epoch())
          .count() +
      3600;
  const std::string set_cookie =
      std::string(
          R"({"id":7,"method":"cdp.send","params":{"pageId":"pg_1","cdpMethod":"Network.setCookie","cdpParams":{"name":"user_session","value":"SUPER_SECRET_TOKEN","domain":"github.com","httpOnly":true,"secure":true,"expires":)") +
      std::to_string(future_s) + "}}}";
  reply = router.HandleRequestJson(set_cookie);
  assert(reply.find("\"success\":true") != std::string::npos);
  assert(reply.find("SUPER_SECRET_TOKEN") == std::string::npos);

  // space.authStatus: metadata only, never plaintext.
  reply = router.HandleRequestJson(
      R"({"id":8,"method":"space.authStatus","params":{"spaceId":"sp_2","domains":["github.com","evilgithub.com"]}})");
  assert(reply.find(R"("domain":"github.com")") != std::string::npos);
  assert(reply.find(R"("status":"logged_in")") != std::string::npos);
  assert(reply.find(R"("source":"heuristic")") != std::string::npos);
  assert(reply.find("\"expiresAt\":") != std::string::npos);
  assert(reply.find(R"("domain":"evilgithub.com")") != std::string::npos);
  assert(reply.find(R"("status":"logged_out")") != std::string::npos);
  assert(reply.find("SUPER_SECRET_TOKEN") == std::string::npos);
  assert(reply.find("personal_logged_in_token") == std::string::npos);

  // Unknown space / malformed domains are rejected.
  reply = router.HandleRequestJson(
      R"({"id":9,"method":"space.authStatus","params":{"spaceId":"sp_999","domains":["github.com"]}})");
  assert(reply.find("ERR_SPACE_NOT_FOUND") != std::string::npos);
  reply = router.HandleRequestJson(
      R"({"id":10,"method":"space.authStatus","params":{"spaceId":"sp_2"}})");
  assert(reply.find("ERR_INVALID_PARAMS") != std::string::npos);

  // Network.getCookies keeps names but never returns cookie values.
  reply = router.HandleRequestJson(
      R"({"id":11,"method":"cdp.send","params":{"pageId":"pg_1","cdpMethod":"Network.getCookies"}})");
  assert(reply.find(R"("name":"user_session")") != std::string::npos);
  assert(reply.find(R"("name":"ba_session")") != std::string::npos);
  assert(reply.find("SUPER_SECRET_TOKEN") == std::string::npos);
  assert(reply.find("personal_logged_in_token") == std::string::npos);
  assert(reply.find("\"value\"") == std::string::npos);

  // space.list without domains -> no authSummary.
  reply = router.HandleRequestJson(R"({"id":12,"method":"space.list"})");
  assert(reply.find("authSummary") == std::string::npos);
  // space.list with domains -> authSummary per space.
  reply = router.HandleRequestJson(
      R"({"id":13,"method":"space.list","params":{"domains":["github.com"]}})");
  assert(reply.find(R"("authSummary":{"github.com":"logged_in"})") !=
         std::string::npos);
  assert(reply.find(R"("authSummary":{"github.com":"logged_out"})") !=
         std::string::npos);  // alice's identity jar is empty

  // Identity isolation through the RPC surface.
  reply = router.HandleRequestJson(
      R"({"id":14,"method":"space.authStatus","params":{"spaceId":"sp_1","domains":["github.com"]}})");
  assert(reply.find(R"("status":"logged_out")") != std::string::npos);

  // Scoped projection: created after the main jar cookie exists.
  reply = router.HandleRequestJson(
      R"({"id":15,"method":"space.create","params":{"name":"scoped","authMode":"scoped","inheritDomains":["github.com"]}})");
  assert(reply.find(R"("spaceId":"sp_3")") != std::string::npos);
  assert(reply.find(R"("authMode":"scoped")") != std::string::npos);
  assert(reply.find(R"("inheritDomains":["github.com"])") != std::string::npos);
  assert(reply.find(R"("writeBack":false)") != std::string::npos);
  reply = router.HandleRequestJson(
      R"({"id":16,"method":"page.open","params":{"spaceId":"sp_3","url":"https://github.com/"}})");
  assert(reply.find(R"("pageId":"pg_2")") != std::string::npos);
  reply = router.HandleRequestJson(
      R"({"id":17,"method":"space.authStatus","params":{"spaceId":"sp_3","domains":["github.com"]}})");
  assert(reply.find(R"("status":"logged_in")") != std::string::npos);

  // Logging out inside the scoped space leaves the main profile logged in.
  reply = router.HandleRequestJson(
      R"({"id":18,"method":"cdp.send","params":{"pageId":"pg_2","cdpMethod":"Network.clearBrowserCookies"}})");
  assert(reply.find("\"ok\":true") != std::string::npos);
  reply = router.HandleRequestJson(
      R"({"id":19,"method":"space.authStatus","params":{"spaceId":"sp_3","domains":["github.com"]}})");
  assert(reply.find(R"("status":"logged_out")") != std::string::npos);
  reply = router.HandleRequestJson(
      R"({"id":20,"method":"space.authStatus","params":{"spaceId":"sp_2","domains":["github.com"]}})");
  assert(reply.find(R"("status":"logged_in")") != std::string::npos);

  // Browser capabilities advertise the new auth modes.
  reply = router.HandleRequestJson(R"({"id":21,"method":"agent.capabilities"})");
  assert(reply.find(R"("authModes":["shared","private"])") !=
         std::string::npos);
  assert(reply.find(
             R"("supportedAuthModes":["shared","private","scoped","identity"])") !=
         std::string::npos);
  std::cout << "[PASS] RpcRouter space.list/authStatus + zero cookie plaintext\n";
}

void TestRpcRequestLoginStateMachine() {
  std::vector<std::string> events;
  RpcRouter router([&events](const std::string& ev) { events.push_back(ev); },
                   RuntimeMode::kDaemon);
  auto any_event = [&events](const std::string& needle) {
    for (const std::string& ev : events) {
      if (ev.find(needle) != std::string::npos) {
        return true;
      }
    }
    return false;
  };

  // 1. Headless: requestLogin must fail with zero state mutation.
  router.SetViewMountAvailable(false);
  std::string reply = router.HandleRequestJson(
      R"({"id":1,"method":"space.create","params":{"name":"login","authMode":"shared"}})");
  assert(reply.find(R"("spaceId":"sp_1")") != std::string::npos);

  events.clear();
  reply = router.HandleRequestJson(
      R"({"id":2,"method":"space.requestLogin","params":{"spaceId":"sp_1","domain":"github.com","loginUrl":"https://github.com/login"}})");
  assert(reply.find("ERR_VIEW_MOUNT_UNAVAILABLE") != std::string::npos);
  assert(events.empty());
  reply = router.HandleRequestJson(R"({"id":3,"method":"space.list"})");
  assert(reply.find(R"("controlState":"AGENT_RUNNING")") != std::string::npos);
  assert(reply.find("pg_") == std::string::npos);

  // Invalid domain / unknown space are rejected before any mutation.
  router.SetViewMountAvailable(true);
  reply = router.HandleRequestJson(
      R"({"id":4,"method":"space.requestLogin","params":{"spaceId":"sp_1","domain":"*"}})");
  assert(reply.find("ERR_INVALID_PARAMS") != std::string::npos);
  reply = router.HandleRequestJson(
      R"({"id":5,"method":"space.requestLogin","params":{"spaceId":"sp_999","domain":"github.com"}})");
  assert(reply.find("ERR_SPACE_NOT_FOUND") != std::string::npos);

  // 2. Mountable: opens the login page in USER_ACTIVE with a mounted view.
  events.clear();
  reply = router.HandleRequestJson(
      R"({"id":6,"method":"space.requestLogin","params":{"spaceId":"sp_1","domain":"github.com","loginUrl":"https://github.com/login","stableMs":0}})");
  assert(reply.find("\"ok\":true") != std::string::npos);
  assert(reply.find(R"("pageId":"pg_1")") != std::string::npos);
  assert(reply.find(R"("loginUrl":"https://github.com/login")") !=
         std::string::npos);
  assert(reply.find(R"("controlState":"USER_ACTIVE")") != std::string::npos);
  assert(reply.find(R"("viewMounted":true)") != std::string::npos);
  assert(any_event(R"("event":"page.created")"));
  assert(any_event(R"("event":"takeover.changed")"));

  // AI agents stay frozen while the human is in control.
  reply = router.HandleRequestJson(
      R"({"id":7,"method":"cdp.send","params":{"pageId":"pg_1","cdpMethod":"Network.getCookies"}})");
  assert(reply.find("ERR_HUMAN_IN_CONTROL") != std::string::npos);

  // 3. Host-simulated login: cookie arrives while still on the login path.
  events.clear();
  reply = router.HandleRequestJson(
      R"({"id":8,"method":"cdp.send","params":{"pageId":"pg_1","cdpMethod":"Network.setCookie","fromHost":true,"cdpParams":{"name":"user_session","value":"SECRET","domain":"github.com","httpOnly":true,"secure":true}}})");
  assert(reply.find("\"success\":true") != std::string::npos);
  assert(reply.find("SECRET") == std::string::npos);
  assert(!any_event("space.loginCompleted"));
  reply = router.HandleRequestJson(R"({"id":9,"method":"space.list"})");
  assert(reply.find(R"("controlState":"USER_ACTIVE")") != std::string::npos);

  // 4. Human navigates away from the login path -> auto-complete hands back.
  events.clear();
  reply = router.HandleRequestJson(
      R"({"id":10,"method":"cdp.send","params":{"pageId":"pg_1","cdpMethod":"Page.navigate","fromHost":true,"cdpParams":{"url":"https://github.com/dashboard"}}})");
  assert(reply.find("\"frameId\"") != std::string::npos);
  assert(any_event(R"("event":"space.loginCompleted")"));
  assert(any_event(R"("event":"takeover.changed")"));
  assert(any_event(R"("controlState":"AGENT_RUNNING")"));
  reply = router.HandleRequestJson(R"({"id":11,"method":"space.list"})");
  assert(reply.find(R"("controlState":"AGENT_RUNNING")") != std::string::npos);

  // The agent can mutate again and never sees cookie plaintext.
  reply = router.HandleRequestJson(
      R"({"id":12,"method":"cdp.send","params":{"pageId":"pg_1","cdpMethod":"Network.getCookies"}})");
  assert(reply.find(R"("name":"user_session")") != std::string::npos);
  assert(reply.find("SECRET") == std::string::npos);

  // 5. Manual handback via space.completeLogin.
  reply = router.HandleRequestJson(
      R"({"id":13,"method":"space.create","params":{"name":"login2","authMode":"private"}})");
  assert(reply.find(R"("spaceId":"sp_2")") != std::string::npos);
  reply = router.HandleRequestJson(
      R"({"id":14,"method":"space.requestLogin","params":{"spaceId":"sp_2","domain":"example.com"}})");
  assert(reply.find(R"("controlState":"USER_ACTIVE")") != std::string::npos);
  assert(reply.find(R"("loginUrl":"https://example.com/")") != std::string::npos);

  events.clear();
  reply = router.HandleRequestJson(
      R"({"id":15,"method":"space.completeLogin","params":{"spaceId":"sp_2","trigger":"manual"}})");
  assert(reply.find("\"ok\":true") != std::string::npos);
  assert(reply.find(R"("controlState":"AGENT_RUNNING")") != std::string::npos);
  assert(reply.find(R"("trigger":"manual")") != std::string::npos);
  assert(any_event(R"("event":"takeover.changed")"));
  assert(any_event(R"("event":"space.loginCompleted")"));

  // 6. Security invariant: completeLogin must NEVER release a USER_ACTIVE
  //    takeover that did not originate from a login handoff.
  reply = router.HandleRequestJson(
      R"({"id":16,"method":"takeover.request","params":{"spaceId":"sp_2"}})");
  assert(reply.find(R"("controlState":"USER_ACTIVE")") != std::string::npos);
  events.clear();
  reply = router.HandleRequestJson(
      R"({"id":17,"method":"space.completeLogin","params":{"spaceId":"sp_2"}})");
  assert(reply.find("ERR_NO_ACTIVE_LOGIN") != std::string::npos);
  assert(!any_event(R"("event":"takeover.changed")"));
  assert(!any_event(R"("event":"space.loginCompleted")"));
  reply = router.HandleRequestJson(R"({"id":171,"method":"space.list"})");
  assert(reply.find(R"("controlState":"USER_ACTIVE")") != std::string::npos);
  // takeover.release stays the only way to end a non-login takeover.
  reply = router.HandleRequestJson(
      R"({"id":172,"method":"takeover.release","params":{"spaceId":"sp_2"}})");
  assert(reply.find(R"("controlState":"AGENT_RUNNING")") != std::string::npos);

  // 7. Closing the space drops any active login session.
  reply = router.HandleRequestJson(
      R"({"id":18,"method":"space.requestLogin","params":{"spaceId":"sp_2","domain":"example.com"}})");
  assert(reply.find(R"("controlState":"USER_ACTIVE")") != std::string::npos);
  reply = router.HandleRequestJson(
      R"({"id":19,"method":"space.close","params":{"spaceId":"sp_2"}})");
  assert(reply.find("\"closed\":true") != std::string::npos);
  reply = router.HandleRequestJson(
      R"({"id":20,"method":"space.completeLogin","params":{"spaceId":"sp_2"}})");
  assert(reply.find("ERR_SPACE_NOT_FOUND") != std::string::npos);
  std::cout << "[PASS] RequestLogin state machine (headless, handoff, "
               "auto-complete, manual handback)\n";
}

void TestLoggedOutCookieNamesEvaluation() {
  // ---- loggedOutCookieNames alongside cookieNames ----------------------
  AuthHintRule rule;
  rule.domain = "github.com";
  rule.cookie_names = {"user_session"};
  rule.logged_out_cookie_names = {"logged_in"};

  CookieMeta marker;
  marker.name = "logged_in";
  marker.domain = ".github.com";

  // Marker present, no valid session cookie -> logged_out (site_rule).
  auto st_marker = EvaluateDomainAuthStatus("github.com", {marker}, {rule});
  assert(st_marker.status == AuthStatusState::kLoggedOut);
  assert(st_marker.source == "site_rule");

  // Marker match is case-insensitive and subdomain-aware for domain cookies.
  CookieMeta upper_marker = marker;
  upper_marker.name = "LOGGED_IN";
  auto st_upper =
      EvaluateDomainAuthStatus("api.github.com", {upper_marker}, {rule});
  assert(st_upper.status == AuthStatusState::kLoggedOut);
  assert(st_upper.source == "site_rule");

  // An expired marker must never force logged_out.
  CookieMeta expired_marker = marker;
  expired_marker.is_expired = true;
  auto st_expired =
      EvaluateDomainAuthStatus("github.com", {expired_marker}, {rule});
  assert(st_expired.status == AuthStatusState::kLoggedOut);  // no auth cookie
  assert(st_expired.source == "site_rule");

  // A valid session cookie wins over a stale logged-out marker.
  CookieMeta session;
  session.name = "user_session";
  session.domain = ".github.com";
  session.http_only = true;
  session.secure = true;
  auto st_session =
      EvaluateDomainAuthStatus("github.com", {marker, session}, {rule});
  assert(st_session.status == AuthStatusState::kLoggedIn);
  assert(st_session.source == "site_rule");

  // ---- loggedOutCookieNames declared ALONE -----------------------------
  AuthHintRule marker_only;
  marker_only.domain = "example.com";
  marker_only.logged_out_cookie_names = {"logged_out"};

  CookieMeta present;
  present.name = "logged_out";
  present.domain = "example.com";
  auto st_present =
      EvaluateDomainAuthStatus("example.com", {present}, {marker_only});
  assert(st_present.status == AuthStatusState::kLoggedOut);
  assert(st_present.source == "site_rule");

  // None matched: NEVER blindly logged_out — fall back to the heuristic.
  CookieMeta heuristic;
  heuristic.name = "auth_session";
  heuristic.domain = "example.com";
  heuristic.http_only = true;
  heuristic.secure = true;
  auto st_fallback =
      EvaluateDomainAuthStatus("example.com", {heuristic}, {marker_only});
  assert(st_fallback.status == AuthStatusState::kLoggedIn);
  assert(st_fallback.source == "heuristic");

  CookieMeta anon;
  anon.name = "_ga";
  anon.domain = "example.com";
  auto st_fallback_anon =
      EvaluateDomainAuthStatus("example.com", {anon}, {marker_only});
  assert(st_fallback_anon.status == AuthStatusState::kLoggedOut);
  assert(st_fallback_anon.source == "heuristic");

  CookieMeta weird;
  weird.name = "cart_id";
  weird.domain = "example.com";
  auto st_fallback_unknown =
      EvaluateDomainAuthStatus("example.com", {weird}, {marker_only});
  assert(st_fallback_unknown.status == AuthStatusState::kUnknown);
  assert(st_fallback_unknown.source == "heuristic");

  // No cookies at all + marker-only rule -> heuristic logged_out (not site_rule).
  auto st_empty = EvaluateDomainAuthStatus("example.com", {}, {marker_only});
  assert(st_empty.status == AuthStatusState::kLoggedOut);
  assert(st_empty.source == "heuristic");
  std::cout << "[PASS] loggedOutCookieNames (with cookieNames & standalone)\n";
}

void TestHostOnlyCookieNeverLeaksToSubdomain() {
  // Host-only cookie (no Domain attribute) on github.com.
  CookieMeta host_only;
  host_only.name = "user_session";
  host_only.domain = "github.com";
  host_only.http_only = true;
  host_only.secure = true;
  host_only.is_host_only = true;

  // Domain cookie (leading "." / Domain attribute) on .github.com.
  CookieMeta domain_cookie = host_only;
  domain_cookie.domain = ".github.com";
  domain_cookie.is_host_only = false;

  // Exact host always matches.
  assert(CookieAppliesToDomain("github.com", host_only));
  assert(CookieAppliesToDomain("github.com", domain_cookie));

  // Host-only NEVER matches a subdomain; a domain cookie DOES.
  assert(!CookieAppliesToDomain("gist.github.com", host_only));
  assert(CookieAppliesToDomain("gist.github.com", domain_cookie));
  assert(!DomainMatchesCookie("gist.github.com", "github.com",
                              /*cookie_is_host_only=*/true));
  assert(DomainMatchesCookie("gist.github.com", "github.com",
                             /*cookie_is_host_only=*/false));

  // A leading dot is an unambiguous domain cookie even if the flag says
  // host-only.
  CookieMeta contradictory = host_only;
  contradictory.domain = ".github.com";
  assert(CookieAppliesToDomain("gist.github.com", contradictory));

  // Suffix boundary still blocks evil look-alikes.
  assert(!CookieAppliesToDomain("evilgithub.com", host_only));
  assert(!CookieAppliesToDomain("evilgithub.com", domain_cookie));

  // EvaluateDomainAuthStatus honours the host-only flag.
  auto subdomain_status =
      EvaluateDomainAuthStatus("gist.github.com", {host_only}, {});
  assert(subdomain_status.status == AuthStatusState::kLoggedOut);
  auto subdomain_domain_cookie =
      EvaluateDomainAuthStatus("gist.github.com", {domain_cookie}, {});
  assert(subdomain_domain_cookie.status == AuthStatusState::kLoggedIn);

  // Scoped projection must not copy a host-only parent cookie into a
  // subdomain-inheriting space.
  KernelState state;
  state.SeedPersonalCookieMeta(host_only);
  state.SeedPersonalCookieMeta(domain_cookie);
  CreateSpaceOptions scoped_opts;
  scoped_opts.auth_mode = AuthMode::kScoped;
  scoped_opts.inherit_domains = {"gist.github.com"};
  SpaceInfo scoped;
  assert(state.CreateSpaceWithOptions(scoped_opts, &scoped).ok);
  const auto projected = state.ListCookiesForSpace(scoped.space_id);
  assert(projected.size() == 1);
  assert(projected[0].domain == "github.com");
  assert(!projected[0].is_host_only);
  assert(projected[0].name == domain_cookie.name);
  std::cout << "[PASS] host-only cookie never matches a subdomain\n";
}

void TestSpaceCreateIdentityAuthModeConflictAndCompleteLoginGate() {
  std::vector<std::string> events;
  RpcRouter router([&events](const std::string& ev) { events.push_back(ev); },
                   RuntimeMode::kDaemon);
  router.SetViewMountAvailable(true);

  // An explicit authMode other than "identity" must NEVER be silently
  // overridden by a named identity.
  std::string reply = router.HandleRequestJson(
      R"({"id":1,"method":"space.create","params":{"name":"work","authMode":"shared","identity":"work"}})");
  assert(reply.find("ERR_INVALID_PARAMS") != std::string::npos);
  reply = router.HandleRequestJson(
      R"({"id":2,"method":"space.create","params":{"authMode":"private","identity":"work"}})");
  assert(reply.find("ERR_INVALID_PARAMS") != std::string::npos);
  reply = router.HandleRequestJson(
      R"({"id":3,"method":"space.create","params":{"authMode":"scoped","identity":"work","inheritDomains":["github.com"]}})");
  assert(reply.find("ERR_INVALID_PARAMS") != std::string::npos);
  // authMode omitted (or explicitly identity) still works.
  reply = router.HandleRequestJson(
      R"({"id":4,"method":"space.create","params":{"name":"work","identity":"work"}})");
  assert(reply.find(R"("spaceId":"sp_1")") != std::string::npos);
  assert(reply.find(R"("authMode":"identity")") != std::string::npos);

  // Host-side login handoff still completes normally.
  reply = router.HandleRequestJson(
      R"({"id":5,"method":"space.requestLogin","params":{"spaceId":"sp_1","domain":"github.com","loginUrl":"https://github.com/login"}})");
  assert(reply.find(R"("controlState":"USER_ACTIVE")") != std::string::npos);
  reply = router.HandleRequestJson(
      R"({"id":6,"method":"space.completeLogin","params":{"spaceId":"sp_1","trigger":"manual"}})");
  assert(reply.find("\"ok\":true") != std::string::npos);
  assert(reply.find(R"("controlState":"AGENT_RUNNING")") != std::string::npos);

  // An AI agent connection can NEVER release a human takeover.
  reply = router.HandleClientRequestJson(
      /*connection_id=*/77, /*peer_pid=*/4242,
      R"({"id":7,"method":"agent.register","params":{"agentName":"agent-a","clientType":"mcp"}})");
  assert(reply.find("\"agentId\"") != std::string::npos);

  reply = router.HandleRequestJson(
      R"({"id":8,"method":"space.create","params":{"name":"agent-space","authMode":"private"}})");
  assert(reply.find(R"("spaceId":"sp_2")") != std::string::npos);
  reply = router.HandleRequestJson(
      R"({"id":9,"method":"space.requestLogin","params":{"spaceId":"sp_2","domain":"github.com","loginUrl":"https://github.com/login"}})");
  assert(reply.find(R"("controlState":"USER_ACTIVE")") != std::string::npos);

  reply = router.HandleClientRequestJson(
      77, 4242,
      R"({"id":10,"method":"space.completeLogin","params":{"spaceId":"sp_2","trigger":"manual"}})");
  assert(reply.find("ERR_HOST_ONLY_METHOD") != std::string::npos);

  // The space is STILL human-owned and the login session is intact.
  reply = router.HandleRequestJson(R"({"id":11,"method":"space.list"})");
  assert(reply.find(R"("controlState":"USER_ACTIVE")") != std::string::npos);
  reply = router.HandleRequestJson(
      R"({"id":12,"method":"space.completeLogin","params":{"spaceId":"sp_2","trigger":"manual"}})");
  assert(reply.find("\"ok\":true") != std::string::npos);
  reply = router.HandleRequestJson(R"({"id":13,"method":"space.list"})");
  assert(reply.find(R"("controlState":"AGENT_RUNNING")") != std::string::npos);
  std::cout << "[PASS] space.create identity/authMode conflict & completeLogin "
               "host gate\n";
}

void TestReentrantRequestLoginCleansUpPreviousView() {
  KernelState state;
  state.set_view_mount_available(true);
  const std::string sid = state.CreateSpace("login", AuthMode::kPrivate);

  PageInfo first;
  std::string first_url;
  assert(state.RequestLogin(sid, "github.com", "https://github.com/login", {},
                            1500, &first, &first_url)
             .ok);
  assert(state.GetActiveLoginSession(sid).has_value());
  assert(state.GetPage(first.page_id)->view_mounted);
  assert(state.GetPage(first.page_id)->view_interactive);

  // Re-entrant requestLogin for the same space must drop the previous session
  // and detach its mounted view before recording the new one.
  PageInfo second;
  std::string second_url;
  assert(state.RequestLogin(sid, "github.com", "https://github.com/login", {},
                            1500, &second, &second_url)
             .ok);
  assert(second.page_id != first.page_id);

  const auto stale = state.GetPage(first.page_id);
  assert(stale.has_value());
  assert(!stale->view_attached);
  assert(!stale->view_mounted);
  assert(!stale->view_interactive);

  const auto active = state.GetActiveLoginSession(sid);
  assert(active.has_value() && active->page_id == second.page_id);
  assert(state.GetPage(second.page_id)->view_mounted);
  assert(state.GetSpace(sid)->control_state == ControlState::kUserActive);

  // Completing the new session leaves exactly one clean handback.
  LoginSession completed;
  assert(state.CompleteLogin(sid, "manual", &completed).ok);
  assert(completed.page_id == second.page_id);
  assert(!state.GetPage(second.page_id)->view_mounted);
  assert(state.GetSpace(sid)->control_state == ControlState::kAgentRunning);
  std::cout << "[PASS] re-entrant requestLogin cleans up prior login view\n";
}

}  // namespace

void TestHardwareProfilePolicyEnvAndPrivacyConfig() {
  using agent_kernel::core::HardwareProfileOverride;
  using agent_kernel::core::IsPrivacyShieldModuleEnabledInJson;
  using agent_kernel::core::ParseHardwareProfileOverrideEnv;
  using agent_kernel::core::ResolveGpcEnabledFromPrivacyConfig;
  using agent_kernel::core::ResolveHardwareProfileFromPrivacyConfig;

  // 1. 环境变量覆盖解析：合法/禁用/越界/畸形输入
  auto off1 = ParseHardwareProfileOverrideEnv("off");
  assert(off1.has_value() && !off1->IsActive());
  auto off2 = ParseHardwareProfileOverrideEnv(" 0:0 ");
  assert(off2.has_value() && !off2->IsActive());
  auto ok = ParseHardwareProfileOverrideEnv("4:4096");
  assert(ok.has_value() && ok->hardware_concurrency == 4 &&
         ok->device_memory_mb == 4096);
  auto ok_max = ParseHardwareProfileOverrideEnv("128:32768");
  assert(ok_max.has_value() && ok_max->hardware_concurrency == 128 &&
         ok_max->device_memory_mb == 32768);
  assert(!ParseHardwareProfileOverrideEnv("").has_value());
  assert(!ParseHardwareProfileOverrideEnv("0:4096").has_value());
  assert(!ParseHardwareProfileOverrideEnv("129:4096").has_value());
  assert(!ParseHardwareProfileOverrideEnv("4:1024").has_value());
  assert(!ParseHardwareProfileOverrideEnv("4:65536").has_value());
  assert(!ParseHardwareProfileOverrideEnv("4:4096:1").has_value());
  assert(!ParseHardwareProfileOverrideEnv("abc:4096").has_value());

  // 2. modules.json 模块状态判定（支持嵌套 modules 与顶层格式，畸形 fail-closed）
  assert(IsPrivacyShieldModuleEnabledInJson(
      R"({"modules":{"vpn":{"enabled":true},"privacy-shield":{"installed":true,"enabled":true}}})"));
  assert(!IsPrivacyShieldModuleEnabledInJson(
      R"({"modules":{"privacy-shield":{"installed":true,"enabled":false}}})"));
  assert(!IsPrivacyShieldModuleEnabledInJson(
      R"({"modules":{"privacy-shield":{"installed":false,"enabled":true}}})"));
  assert(IsPrivacyShieldModuleEnabledInJson(
      R"({"privacy-shield":{"enabled":true}})"));
  assert(!IsPrivacyShieldModuleEnabledInJson(R"({"modules":{}})"));
  assert(!IsPrivacyShieldModuleEnabledInJson(
      R"({"modules":{"privacy-shield":{"enabled":true_junk}}})"));
  assert(!IsPrivacyShieldModuleEnabledInJson("not-json"));
  // 截断末尾孤立反斜杠（验证 SkipJsonString 永不越界）
  assert(!IsPrivacyShieldModuleEnabledInJson(
      R"({"modules":{"privacy-shield":{"enabled":true,"tail":"\)" ));

  // 3. privacy-shield.json 归一化档位推导
  assert((ResolveHardwareProfileFromPrivacyConfig(
              R"({"level":"standard","hardwareNormalization":true})", false) ==
          HardwareProfileOverride{0, 0}));
  assert((ResolveHardwareProfileFromPrivacyConfig(
              R"({"level":"off","hardwareNormalization":true})", true) ==
          HardwareProfileOverride{0, 0}));
  assert((ResolveHardwareProfileFromPrivacyConfig(
              R"({"level":"strict","hardwareNormalization":false})", true) ==
          HardwareProfileOverride{0, 0}));
  assert((ResolveHardwareProfileFromPrivacyConfig(
              R"({"level":"standard","hardwareNormalization":true})", true) ==
          HardwareProfileOverride{8, 8192}));
  assert((ResolveHardwareProfileFromPrivacyConfig(
              R"({"level":"strict","hardwareNormalization":true})", true) ==
          HardwareProfileOverride{4, 4096}));
  assert((ResolveHardwareProfileFromPrivacyConfig("", true) ==
          HardwareProfileOverride{8, 8192}));

  // 4. 原生 Global Privacy Control (GPC) 开关推导
  assert(!ResolveGpcEnabledFromPrivacyConfig(
      R"({"level":"standard","gpcHeader":true})", false));
  assert(!ResolveGpcEnabledFromPrivacyConfig(
      R"({"level":"off","gpcHeader":true})", true));
  assert(!ResolveGpcEnabledFromPrivacyConfig(
      R"({"level":"standard","gpcHeader":false})", true));
  assert(ResolveGpcEnabledFromPrivacyConfig(
      R"({"level":"standard","gpcHeader":true})", true));
  assert(ResolveGpcEnabledFromPrivacyConfig(
      R"({"level":"strict"})", true));
  assert(ResolveGpcEnabledFromPrivacyConfig("", true));

  std::cout << "[PASS] HardwareProfilePolicy env & privacy-shield config\n";
}

int main() {
  TestFramingFragmentedAndCoalesced();
  TestP0SpaceLifecycleHotMountTakeoverDialogs();
  TestP1IndependentVpnAndFailClosed();
  TestPosixUds0600AndPeerCred();
  TestCredentialAndPaymentSecurityGuard();
  TestMultiAgentAllocationPersistentAndCrossDomainGuard();
  TestUdsBurstBroadcastAndWebRtcPolicyValidation();
  TestPageLifecycleIdleDiscardDecision();
  TestMemoryBudgetPressureDecision();
  TestMemoryBudgetDisabledAndNonPositiveInputs();
  TestElapsedMsExtremesWithoutSignedOverflow();
  TestParseIdleThresholdSeconds();
  TestProcessTreePssSumsWholeTree();
  TestProcessTreePssReadsAllTaskThreadsChildren();
  TestProcessTreePssPpidFallbackAndJunk();
  TestProcessTreePssUnreadableAndCycles();
  TestProcessTreePssReadsRealProc();
  TestResolveViewMountCapability();
  TestResolveControlStateAfterUnmountTruthTable();
  TestViewMountUnavailableNoMutationAndUserClose();
  TestRpcRouterViewMountCapabilitiesAndErrors();
  TestGlobalAllowedDomainsCrudNormalizationAndPersistence();
  TestNavigationAllowedDomainsHostOnlyRpcs();
  TestCheckCrossDomainNavigationGlobalAllowedDomains();
  TestApproveNavigationPersistGlobal();
  TestRpcApproveNavigationPersistGlobal();
  TestUserActiveAllowsCrossDomainAndReleaseClearsPending();
  TestTakeoverRequestApprovePendingNavigation();
  TestEgressSixVectorsAuditExfilAndStrict();
  TestEgressGuardLru256AndRingBuffer500();
  TestWritePolicyAndAccountSensitiveThreeLayers();
  TestRpcEgressHostOnlyBoundaryAndReadOnlySnapshot();
  TestSecurityReviewFixesR1ToR5AndO1O2O5();
  TestValidateIdentityNameAndDomainHelpers();
  TestEvaluateDomainAuthStatusSiteRuleAndHeuristic();
  TestNamedIdentityIsolationPersistenceAndIdleUnload();
  TestScopedCookieProjectionOneWay();
  TestRpcSpaceListAuthStatusAndNoPlaintext();
  TestRpcRequestLoginStateMachine();
  TestLoggedOutCookieNamesEvaluation();
  TestHostOnlyCookieNeverLeaksToSubdomain();
  TestSpaceCreateIdentityAuthModeConflictAndCompleteLoginGate();
  TestReentrantRequestLoginCleansUpPreviousView();
  TestHardwareProfilePolicyEnvAndPrivacyConfig();
  std::cout << "ALL C++20 KERNEL CORE TESTS PASSED.\n";
  return 0;
}
