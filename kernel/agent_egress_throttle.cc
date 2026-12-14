#include "chrome/browser/agent_kernel/agent_egress_throttle.h"

#include <utility>
#include <vector>

#include "base/functional/bind.h"
#include "base/memory/self_deleting.h"
#include "base/memory/weak_ptr.h"
#include "chrome/browser/agent_kernel/agent_space_manager.h"
#include "chrome/browser/agent_kernel/core/egress_guard.h"
#include "content/public/browser/browser_context.h"
#include "content/public/browser/global_routing_id.h"
#include "content/public/browser/render_frame_host.h"
#include "content/public/browser/render_process_host.h"
#include "content/public/browser/web_contents.h"
#include "mojo/public/cpp/bindings/pending_receiver.h"
#include "mojo/public/cpp/bindings/receiver.h"
#include "mojo/public/cpp/bindings/remote.h"
#include "mojo/public/cpp/bindings/self_owned_receiver.h"
#include "net/base/net_errors.h"
#include "net/http/http_request_headers.h"
#include "net/url_request/redirect_info.h"
#include "services/network/public/cpp/resource_request.h"
#include "services/network/public/cpp/self_deleting_url_loader_factory.h"
#include "services/network/public/cpp/url_loader_completion_status.h"
#include "services/network/public/mojom/early_hints.mojom.h"
#include "services/network/public/mojom/fetch_api.mojom.h"
#include "services/network/public/mojom/url_loader.mojom.h"
#include "services/network/public/mojom/url_loader_factory.mojom.h"
#include "services/network/public/mojom/url_response_head.mojom.h"
#include "services/network/public/mojom/web_transport.mojom.h"
#include "services/network/public/mojom/websocket.mojom.h"

namespace agent_kernel {

namespace {

std::vector<core::EgressHeader> ConvertHeaders(
    const net::HttpRequestHeaders& headers) {
  std::vector<core::EgressHeader> out;
  net::HttpRequestHeaders::Iterator it(headers);
  while (it.GetNext()) {
    out.push_back({it.name(), it.value()});
  }
  return out;
}

core::EgressRequestKind ClassifyRequestKind(
    const network::ResourceRequest& request,
    bool force_keepalive) {
  if (force_keepalive || request.keepalive) {
    return core::EgressRequestKind::kBeacon;
  }
  switch (request.destination) {
    case network::mojom::RequestDestination::kDocument:
    case network::mojom::RequestDestination::kIframe:
    case network::mojom::RequestDestination::kFencedframe:
      return core::EgressRequestKind::kNavigation;
    case network::mojom::RequestDestination::kImage:
    case network::mojom::RequestDestination::kAudio:
    case network::mojom::RequestDestination::kVideo:
    case network::mojom::RequestDestination::kTrack:
    case network::mojom::RequestDestination::kFont:
      return core::EgressRequestKind::kImageOrMedia;
    case network::mojom::RequestDestination::kServiceWorker:
      return core::EgressRequestKind::kServiceWorker;
    default:
      return core::EgressRequestKind::kFetchOrXhr;
  }
}

content::WebContents* ResolveWebContents(
    const base::RepeatingCallback<content::WebContents*()>& wc_getter,
    content::FrameTreeNodeId frame_tree_node_id) {
  content::WebContents* wc = wc_getter ? wc_getter.Run() : nullptr;
  if (!wc && !frame_tree_node_id.is_null()) {
    wc = content::WebContents::FromFrameTreeNodeId(frame_tree_node_id);
  }
  return wc;
}

// 1. 导航 / KeepAlive / 重定向链路 URLLoaderThrottle。
class AgentEgressURLLoaderThrottle : public blink::URLLoaderThrottle {
 public:
  AgentEgressURLLoaderThrottle(
      base::WeakPtr<content::WebContents> web_contents,
      bool force_keepalive)
      : web_contents_(std::move(web_contents)),
        force_keepalive_(force_keepalive) {}

  ~AgentEgressURLLoaderThrottle() override = default;

  void WillStartRequest(network::ResourceRequest* request,
                        bool* defer) override {
    if (!request) {
      return;
    }
    if (!web_contents_) {
      delegate_->CancelWithError(net::ERR_BLOCKED_BY_CLIENT,
                                 "gador_egress_detached");
      return;
    }
    auto* mgr = AgentSpaceManager::GetForBrowserContext(
        web_contents_->GetBrowserContext(), /*create=*/false);
    if (!mgr) {
      delegate_->CancelWithError(net::ERR_BLOCKED_BY_CLIENT,
                                 "gador_egress_detached");
      return;
    }
    auto headers = ConvertHeaders(request->headers);
    original_method_is_write_ = !core::IsReadOnlyHttpMethod(request->method);
    original_is_keepalive_ = force_keepalive_ || request->keepalive;
    original_had_sensitive_header_ = core::HasSensitiveCredentialHeader(headers);

    auto kind = ClassifyRequestKind(*request, force_keepalive_);
    auto decision = mgr->EvaluateAndRecordEgress(
        web_contents_.get(), request->url.spec(), request->method, kind,
        original_is_keepalive_, headers);
    if (!decision.Allowed()) {
      delegate_->CancelWithError(net::ERR_BLOCKED_BY_CLIENT,
                                 "gador_egress_blocked");
    }
  }

  void WillRedirectRequest(
      net::RedirectInfo* redirect_info,
      const network::mojom::URLResponseHead& response_head,
      bool* defer,
      network::HttpRequestHeadersUpdateParams* headers_update_params) override {
    if (!redirect_info) {
      return;
    }
    if (!web_contents_) {
      delegate_->CancelWithError(net::ERR_BLOCKED_BY_CLIENT,
                                 "gador_egress_detached");
      return;
    }
    auto* mgr = AgentSpaceManager::GetForBrowserContext(
        web_contents_->GetBrowserContext(), /*create=*/false);
    if (!mgr) {
      delegate_->CancelWithError(net::ERR_BLOCKED_BY_CLIENT,
                                 "gador_egress_detached");
      return;
    }
    auto decision = mgr->EvaluateAndRecordEgress(
        web_contents_.get(), redirect_info->new_url.spec(),
        redirect_info->new_method, core::EgressRequestKind::kRedirect,
        original_is_keepalive_, {}, original_method_is_write_,
        original_is_keepalive_, original_had_sensitive_header_);
    if (!decision.Allowed()) {
      delegate_->CancelWithError(net::ERR_BLOCKED_BY_CLIENT,
                                 "gador_egress_redirect_blocked");
    }
  }

 private:
  base::WeakPtr<content::WebContents> web_contents_;
  bool force_keepalive_ = false;
  bool original_method_is_write_ = false;
  bool original_is_keepalive_ = false;
  bool original_had_sensitive_header_ = false;
};

// 2. 子资源/Worker 302 重定向代理 URLLoaderClient（持有 WebContents WeakPtr，失效即 fail-closed）。
class AgentEgressRedirectClientProxy : public network::mojom::URLLoaderClient {
 public:
  AgentEgressRedirectClientProxy(
      mojo::PendingRemote<network::mojom::URLLoaderClient> target_client,
      base::WeakPtr<content::WebContents> web_contents,
      bool original_method_is_write,
      bool original_is_keepalive,
      bool original_had_sensitive_header)
      : target_client_(std::move(target_client)),
        web_contents_(std::move(web_contents)),
        original_method_is_write_(original_method_is_write),
        original_is_keepalive_(original_is_keepalive),
        original_had_sensitive_header_(original_had_sensitive_header) {}

  ~AgentEgressRedirectClientProxy() override = default;

  void OnReceiveEarlyHints(network::mojom::EarlyHintsPtr early_hints) override {
    if (!blocked_ && target_client_.is_bound()) {
      target_client_->OnReceiveEarlyHints(std::move(early_hints));
    }
  }

  void OnReceiveResponse(
      network::mojom::URLResponseHeadPtr head,
      mojo::ScopedDataPipeConsumerHandle body,
      std::optional<mojo_base::BigBuffer> cached_metadata) override {
    if (!blocked_ && target_client_.is_bound()) {
      target_client_->OnReceiveResponse(std::move(head), std::move(body),
                                        std::move(cached_metadata));
    }
  }

  void OnReceiveRedirect(const net::RedirectInfo& redirect_info,
                         network::mojom::URLResponseHeadPtr head) override {
    if (blocked_ || !target_client_.is_bound()) {
      return;
    }
    content::WebContents* wc = web_contents_.get();
    auto* mgr = wc ? AgentSpaceManager::GetForBrowserContext(
                         wc->GetBrowserContext(), /*create=*/false)
                   : nullptr;
    if (!wc || !mgr) {
      // Fail-closed：无法解析所属 Agent 页面时不得放行未知重定向。
      blocked_ = true;
      target_client_->OnComplete(
          network::URLLoaderCompletionStatus(net::ERR_BLOCKED_BY_CLIENT));
      target_client_.reset();
      return;
    }
    auto decision = mgr->EvaluateAndRecordEgress(
        wc, redirect_info.new_url.spec(), redirect_info.new_method,
        core::EgressRequestKind::kRedirect, original_is_keepalive_, {},
        original_method_is_write_, original_is_keepalive_,
        original_had_sensitive_header_);
    if (!decision.Allowed()) {
      blocked_ = true;
      target_client_->OnComplete(
          network::URLLoaderCompletionStatus(net::ERR_BLOCKED_BY_CLIENT));
      target_client_.reset();
      return;
    }
    target_client_->OnReceiveRedirect(redirect_info, std::move(head));
  }

  void OnUploadProgress(int64_t current_position,
                        int64_t total_size,
                        OnUploadProgressCallback callback) override {
    if (!blocked_ && target_client_.is_bound()) {
      target_client_->OnUploadProgress(current_position, total_size,
                                       std::move(callback));
    } else {
      std::move(callback).Run();
    }
  }

  void OnTransferSizeUpdated(int32_t transfer_size_diff) override {
    if (!blocked_ && target_client_.is_bound()) {
      target_client_->OnTransferSizeUpdated(transfer_size_diff);
    }
  }

  void OnComplete(const network::URLLoaderCompletionStatus& status) override {
    if (!blocked_ && target_client_.is_bound()) {
      target_client_->OnComplete(status);
    }
  }

 private:
  mojo::Remote<network::mojom::URLLoaderClient> target_client_;
  base::WeakPtr<content::WebContents> web_contents_;
  bool original_method_is_write_ = false;
  bool original_is_keepalive_ = false;
  bool original_had_sensitive_header_ = false;
  bool blocked_ = false;
};

// 3. 子资源与 Worker/SW 代理 URLLoaderFactory（仅在确认归属 Agent 页时挂载）。
class AgentEgressProxyingURLLoaderFactory
    : public network::SelfDeletingURLLoaderFactory {
 public:
  AgentEgressProxyingURLLoaderFactory(
      mojo::PendingReceiver<network::mojom::URLLoaderFactory> loader_receiver,
      mojo::PendingRemote<network::mojom::URLLoaderFactory>
          target_factory_remote,
      content::GlobalRenderFrameHostId frame_id,
      base::WeakPtr<content::WebContents> fallback_wc,
      base::SelfDeletingPassKey pass_key)
      : network::SelfDeletingURLLoaderFactory(std::move(loader_receiver),
                                              pass_key),
        frame_id_(frame_id),
        fallback_wc_(std::move(fallback_wc)) {
    target_factory_.Bind(std::move(target_factory_remote));
    target_factory_.set_disconnect_handler(
        base::BindOnce(&AgentEgressProxyingURLLoaderFactory::OnTargetFactoryError,
                       base::Unretained(this)));
  }

  AgentEgressProxyingURLLoaderFactory(
      const AgentEgressProxyingURLLoaderFactory&) = delete;
  AgentEgressProxyingURLLoaderFactory& operator=(
      const AgentEgressProxyingURLLoaderFactory&) = delete;

  void CreateLoaderAndStart(
      mojo::PendingReceiver<network::mojom::URLLoader> loader_receiver,
      int32_t request_id,
      uint32_t options,
      const network::ResourceRequest& request,
      mojo::PendingRemote<network::mojom::URLLoaderClient> client,
      const net::MutableNetworkTrafficAnnotationTag& traffic_annotation)
      override {
    content::WebContents* wc = nullptr;
    if (frame_id_) {
      if (content::RenderFrameHost* frame =
              content::RenderFrameHost::FromID(frame_id_)) {
        wc = content::WebContents::FromRenderFrameHost(frame);
      }
    }
    if (!wc) {
      wc = fallback_wc_.get();
    }
    auto* mgr = wc ? AgentSpaceManager::GetForBrowserContext(
                         wc->GetBrowserContext(), /*create=*/false)
                   : nullptr;

    if (!mgr || !wc || !mgr->IsAgentOwnedWebContents(wc)) {
      // 该工厂仅在创建时已确认归属 Agent 页才挂载；若关联页已销毁则 fail-closed 拦截。
      mojo::Remote<network::mojom::URLLoaderClient> client_remote(
          std::move(client));
      client_remote->OnComplete(
          network::URLLoaderCompletionStatus(net::ERR_BLOCKED_BY_CLIENT));
      return;
    }

    auto headers = ConvertHeaders(request.headers);
    const bool orig_write = !core::IsReadOnlyHttpMethod(request.method);
    const bool orig_keepalive = request.keepalive;
    const bool orig_sens_hdr = core::HasSensitiveCredentialHeader(headers);
    auto kind = ClassifyRequestKind(request, /*force_keepalive=*/false);

    auto decision = mgr->EvaluateAndRecordEgress(
        wc, request.url.spec(), request.method, kind, orig_keepalive, headers);
    if (!decision.Allowed()) {
      mojo::Remote<network::mojom::URLLoaderClient> client_remote(
          std::move(client));
      client_remote->OnComplete(
          network::URLLoaderCompletionStatus(net::ERR_BLOCKED_BY_CLIENT));
      return;
    }

    // 放行初始请求后，包一层轻量 RedirectClientProxy 以拦截子资源/Worker 302 跨站重定向。
    mojo::PendingRemote<network::mojom::URLLoaderClient> proxy_client_remote;
    mojo::MakeSelfOwnedReceiver(
        std::make_unique<AgentEgressRedirectClientProxy>(
            std::move(client), wc->GetWeakPtr(), orig_write, orig_keepalive,
            orig_sens_hdr),
        proxy_client_remote.InitWithNewPipeAndPassReceiver());

    target_factory_->CreateLoaderAndStart(
        std::move(loader_receiver), request_id, options, request,
        std::move(proxy_client_remote), traffic_annotation);
  }

 private:
  ~AgentEgressProxyingURLLoaderFactory() override = default;

  void OnTargetFactoryError() { DisconnectReceiversAndDestroy(); }

  mojo::Remote<network::mojom::URLLoaderFactory> target_factory_;
  const content::GlobalRenderFrameHostId frame_id_;
  base::WeakPtr<content::WebContents> fallback_wc_;
};

}  // namespace

void MaybeAppendAgentEgressThrottles(
    content::BrowserContext* browser_context,
    const base::RepeatingCallback<content::WebContents*()>& wc_getter,
    content::FrameTreeNodeId frame_tree_node_id,
    bool force_keepalive,
    std::vector<std::unique_ptr<blink::URLLoaderThrottle>>* throttles) {
  if (!browser_context || !throttles) {
    return;
  }
  auto* mgr = AgentSpaceManager::GetForBrowserContext(browser_context,
                                                      /*create=*/false);
  if (!mgr || !mgr->HasAnyAgentPages()) {
    return;
  }
  content::WebContents* wc = ResolveWebContents(wc_getter, frame_tree_node_id);
  if (!wc || !mgr->IsAgentOwnedWebContents(wc)) {
    return;
  }
  throttles->push_back(std::make_unique<AgentEgressURLLoaderThrottle>(
      wc->GetWeakPtr(), force_keepalive));
}

void MaybeProxyAgentSubresourceURLLoaderFactory(
    content::BrowserContext* browser_context,
    content::RenderFrameHost* frame,
    content::ContentBrowserClient::URLLoaderFactoryType type,
    const url::Origin& request_initiator,
    network::URLLoaderFactoryBuilder& factory_builder) {
  using FactoryType = content::ContentBrowserClient::URLLoaderFactoryType;
  const bool supported_type =
      (type == FactoryType::kDocumentSubResource ||
       type == FactoryType::kWorkerMainResource ||
       type == FactoryType::kWorkerSubResource ||
       type == FactoryType::kServiceWorkerScript ||
       type == FactoryType::kServiceWorkerSubResource);
  if (!supported_type) {
    return;
  }
  content::BrowserContext* ctx =
      frame ? frame->GetBrowserContext() : browser_context;
  if (!ctx) {
    return;
  }
  auto* mgr = AgentSpaceManager::GetForBrowserContext(ctx, /*create=*/false);
  if (!mgr || !mgr->HasAnyAgentPages()) {
    return;
  }

  content::WebContents* wc = nullptr;
  content::GlobalRenderFrameHostId frame_id;
  if (frame) {
    wc = content::WebContents::FromRenderFrameHost(frame);
    if (!wc || !mgr->IsAgentOwnedWebContents(wc)) {
      return;
    }
    frame_id = frame->GetGlobalId();
  } else {
    // SharedWorker / ServiceWorker 工厂无关联 frame：按 BrowserContext + 完整 origin
    // 精确匹配活跃 Agent 页（隔离 OTR private 空间且避开同 origin 个人标签页）。
    wc = mgr->FindAgentWebContentsForOrigin(request_initiator, ctx);
    if (!wc) {
      return;
    }
  }

  auto [receiver, remote] = factory_builder.Append();
  base::MakeSelfDeleting<AgentEgressProxyingURLLoaderFactory>(
      std::move(receiver), std::move(remote), frame_id, wc->GetWeakPtr());
}

bool ShouldInterceptAgentWebSocket(content::RenderFrameHost* frame) {
  if (!frame) {
    return false;
  }
  auto* mgr = AgentSpaceManager::GetForBrowserContext(
      frame->GetBrowserContext(), /*create=*/false);
  if (!mgr || !mgr->HasAnyAgentPages()) {
    return false;
  }
  content::WebContents* wc = content::WebContents::FromRenderFrameHost(frame);
  return wc && mgr->IsAgentOwnedWebContents(wc);
}

bool MaybeBlockAgentWebSocket(
    content::RenderFrameHost* frame,
    const GURL& url,
    mojo::PendingRemote<network::mojom::WebSocketHandshakeClient>*
        handshake_client) {
  if (!frame) {
    return false;
  }
  auto* mgr = AgentSpaceManager::GetForBrowserContext(
      frame->GetBrowserContext(), /*create=*/false);
  if (!mgr || !mgr->HasAnyAgentPages()) {
    return false;
  }
  content::WebContents* wc = content::WebContents::FromRenderFrameHost(frame);
  if (!wc || !mgr->IsAgentOwnedWebContents(wc)) {
    return false;
  }
  auto decision = mgr->EvaluateAndRecordEgress(
      wc, url.spec(), "GET", core::EgressRequestKind::kWebSocket,
      /*is_keepalive=*/false, {});
  if (!decision.Allowed()) {
    if (handshake_client && handshake_client->is_valid()) {
      mojo::Remote<network::mojom::WebSocketHandshakeClient> client_remote(
          std::move(*handshake_client));
      client_remote->OnFailure("Blocked by Gador egress policy",
                               net::ERR_BLOCKED_BY_CLIENT, -1);
    }
    return true;
  }
  return false;
}

bool MaybeBlockAgentWorkerWebSocket(
    content::BrowserContext* browser_context,
    const url::Origin& initiator_origin,
    const GURL& url,
    mojo::PendingRemote<network::mojom::WebSocketHandshakeClient>*
        handshake_client) {
  if (!browser_context || initiator_origin.opaque()) {
    return false;
  }
  auto* mgr = AgentSpaceManager::GetForBrowserContext(browser_context,
                                                      /*create=*/false);
  if (!mgr || !mgr->HasAnyAgentPages()) {
    return false;
  }
  content::WebContents* wc =
      mgr->FindAgentWebContentsForOrigin(initiator_origin, browser_context);
  if (!wc) {
    return false;
  }
  auto decision = mgr->EvaluateAndRecordEgress(
      wc, url.spec(), "GET", core::EgressRequestKind::kWebSocket,
      /*is_keepalive=*/false, {});
  if (!decision.Allowed()) {
    if (handshake_client && handshake_client->is_valid()) {
      mojo::Remote<network::mojom::WebSocketHandshakeClient> client_remote(
          std::move(*handshake_client));
      client_remote->OnFailure("Blocked by Gador egress policy",
                               net::ERR_BLOCKED_BY_CLIENT, -1);
    }
    return true;
  }
  return false;
}

bool MaybeBlockAgentWebTransport(
    int process_id,
    int frame_routing_id,
    const GURL& url,
    const url::Origin& initiator_origin,
    mojo::PendingRemote<network::mojom::WebTransportHandshakeClient>*
        handshake_client,
    content::ContentBrowserClient::WillCreateWebTransportCallback* callback) {
  content::WebContents* wc = nullptr;
  AgentSpaceManager* mgr = nullptr;
  if (content::RenderFrameHost* frame =
          content::RenderFrameHost::FromID(process_id, frame_routing_id)) {
    mgr = AgentSpaceManager::GetForBrowserContext(frame->GetBrowserContext(),
                                                  /*create=*/false);
    if (!mgr || !mgr->HasAnyAgentPages()) {
      return false;
    }
    wc = content::WebContents::FromRenderFrameHost(frame);
    if (!wc || !mgr->IsAgentOwnedWebContents(wc)) {
      return false;
    }
  } else if (content::RenderProcessHost* rph =
                 content::RenderProcessHost::FromID(process_id)) {
    mgr = AgentSpaceManager::GetForBrowserContext(rph->GetBrowserContext(),
                                                  /*create=*/false);
    if (!mgr || !mgr->HasAnyAgentPages()) {
      return false;
    }
    wc = mgr->FindAgentWebContentsForOrigin(initiator_origin,
                                            rph->GetBrowserContext());
    if (!wc) {
      return false;
    }
  } else {
    return false;
  }

  auto decision = mgr->EvaluateAndRecordEgress(
      wc, url.spec(), "GET", core::EgressRequestKind::kWebTransport,
      /*is_keepalive=*/false, {});
  if (!decision.Allowed()) {
    if (callback && *callback) {
      auto err = network::mojom::WebTransportError::New(
          net::ERR_BLOCKED_BY_CLIENT, 0, "Blocked by Gador egress policy",
          false);
      std::move(*callback).Run(
          handshake_client ? std::move(*handshake_client) : mojo::NullRemote(),
          std::move(err));
    }
    return true;
  }
  return false;
}

bool ShouldBlockAgentServiceWorker(
    content::BrowserContext* context,
    const GURL& scope,
    const std::optional<url::Origin>& top_frame_origin) {
  if (!context) {
    return false;
  }
  auto* mgr =
      AgentSpaceManager::GetForBrowserContext(context, /*create=*/false);
  if (!mgr || !mgr->HasAnyAgentPages()) {
    return false;
  }
  return mgr->ShouldBlockServiceWorkerForOrigin(context, scope,
                                                top_frame_origin);
}

}  // namespace agent_kernel
