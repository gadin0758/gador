#ifndef CHROME_BROWSER_AGENT_KERNEL_AGENT_EGRESS_THROTTLE_H_
#define CHROME_BROWSER_AGENT_KERNEL_AGENT_EGRESS_THROTTLE_H_

#include <memory>
#include <optional>
#include <string>
#include <vector>

#include "base/functional/callback.h"
#include "content/public/browser/content_browser_client.h"
#include "content/public/browser/frame_tree_node_id.h"
#include "mojo/public/cpp/bindings/pending_remote.h"
#include "services/network/public/cpp/url_loader_factory_builder.h"
#include "services/network/public/mojom/web_transport.mojom-forward.h"
#include "services/network/public/mojom/websocket.mojom-forward.h"
#include "third_party/blink/public/common/loader/url_loader_throttle.h"
#include "url/gurl.h"
#include "url/origin.h"

namespace content {
class BrowserContext;
class RenderFrameHost;
class WebContents;
}  // namespace content

namespace net {
class SiteForCookies;
}  // namespace net

namespace network {
struct ResourceRequest;
}  // namespace network

namespace agent_kernel {

// 在 CreateURLLoaderThrottles / CreateURLLoaderThrottlesForKeepAlive 中挂载：
// 仅作用于 Agent 管理的 WebContents，个人标签页零开销直接跳过。
void MaybeAppendAgentEgressThrottles(
    content::BrowserContext* browser_context,
    const base::RepeatingCallback<content::WebContents*()>& wc_getter,
    content::FrameTreeNodeId frame_tree_node_id,
    bool force_keepalive,
    std::vector<std::unique_ptr<blink::URLLoaderThrottle>>* throttles);

// 在 WillCreateURLLoaderFactory 中挂载子资源与 Worker/SW 出站代理工厂：
// 覆盖文档子资源、DedicatedWorker、SharedWorker、ServiceWorker 脚本与子资源
// 及其 302 重定向；个人标签页直接跳过不挂载代理。
void MaybeProxyAgentSubresourceURLLoaderFactory(
    content::BrowserContext* browser_context,
    content::RenderFrameHost* frame,
    content::ContentBrowserClient::URLLoaderFactoryType type,
    const url::Origin& request_initiator,
    network::URLLoaderFactoryBuilder& factory_builder);

// 在 WillInterceptWebSocket 中判定是否为 Agent 管理页面。
bool ShouldInterceptAgentWebSocket(content::RenderFrameHost* frame);

// 在 CreateWebSocket 中对 Agent 页面的 WebSocket 做审计与拦截。
// 返回 true 表示已被 Gador 拦截（并已调用 handshake_client->OnFailure）；
// 返回 false 表示放行，调用方应继续原有扩展代理或直接调用 factory。
bool MaybeBlockAgentWebSocket(
    content::RenderFrameHost* frame,
    const GURL& url,
    mojo::PendingRemote<network::mojom::WebSocketHandshakeClient>*
        handshake_client);

// 在 WebSocketConnectorImpl 中针对无 frame 的 SharedWorker/ServiceWorker WebSocket 做审计与拦截：
// 按完整 initiator origin 精确匹配活跃 Agent 页（且避开存在同 origin 个人标签页的情况）。
bool MaybeBlockAgentWorkerWebSocket(
    content::BrowserContext* browser_context,
    const url::Origin& initiator_origin,
    const GURL& url,
    mojo::PendingRemote<network::mojom::WebSocketHandshakeClient>*
        handshake_client);

// 在 WillCreateWebTransport 中对 Agent 页面的 WebTransport 做审计与拦截。
// 返回 true 表示已被 Gador 拦截（并已调用 callback 传回 ERR_BLOCKED_BY_CLIENT）。
bool MaybeBlockAgentWebTransport(
    int process_id,
    int frame_routing_id,
    const GURL& url,
    const url::Origin& initiator_origin,
    mojo::PendingRemote<network::mojom::WebTransportHandshakeClient>*
        handshake_client,
    content::ContentBrowserClient::WillCreateWebTransportCallback* callback);

// 在 AllowServiceWorker 中拦截处于 enforce_strict 模式的 Agent 页面新注册 ServiceWorker。
bool ShouldBlockAgentServiceWorker(
    content::BrowserContext* context,
    const GURL& scope,
    const std::optional<url::Origin>& top_frame_origin);

}  // namespace agent_kernel

#endif  // CHROME_BROWSER_AGENT_KERNEL_AGENT_EGRESS_THROTTLE_H_
