#include <atomic>
#include <cassert>
#include <chrono>
#include <cstdint>
#include <cstring>
#include <filesystem>
#include <fstream>
#include <iostream>
#include <string>
#include <string_view>
#include <thread>
#include <vector>

#include <sys/socket.h>
#include <sys/stat.h>
#include <sys/un.h>
#include <unistd.h>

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

}  // namespace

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
  std::cout << "ALL C++20 KERNEL CORE TESTS PASSED.\n";
  return 0;
}
