#ifndef CHROME_BROWSER_AGENT_KERNEL_CORE_SECURITY_GUARD_H_
#define CHROME_BROWSER_AGENT_KERNEL_CORE_SECURITY_GUARD_H_

#include <string>
#include <string_view>
#include <vector>

#include "egress_guard.h"

namespace agent_kernel::core {

enum class SecurityVerdict {
  kAllow,
  kDenyDomain,
  kDenyWritePolicy,
  kRequireHumanTakeover,
};

struct SecurityDecision {
  SecurityVerdict verdict = SecurityVerdict::kAllow;
  std::string reason;
  std::string message;

  bool Allowed() const { return verdict == SecurityVerdict::kAllow; }
};

// Hard-blocks internal browser URLs (chrome://password-manager,
// chrome://settings/payments, chrome://wallet, devtools://, chrome-extension://)
// and local filesystem access (file://) so AI Agents can NEVER open or read
// saved passwords, saved payment methods, or profile SQLite files.
SecurityDecision CheckAgentUrlPolicy(std::string_view raw_url);

// Returns true when the URL corresponds to a payment checkout, card/billing
// entry, or password-management flow that requires mandatory human control.
bool IsSensitivePaymentOrCredentialUrl(std::string_view raw_url);

// 账号级高危页面 URL 判定（/logout、/signout、/settings/security、
// /settings/emails、/settings/tokens、/delete-account、/danger-zone、
// /orders/confirm 等）。
bool IsAccountSensitiveUrl(std::string_view raw_url);

// 交互语义层判定（browser_click / 表单提交 / 内核坐标反查）：
// 校验元素文本、aria-label、form.action 与 href，命中高危账号动作即切 USER_ACTIVE。
SecurityDecision CheckAccountSensitiveInteraction(
    std::string_view element_text,
    std::string_view aria_label,
    std::string_view form_action,
    std::string_view href = "");

// Space 级 writePolicy 对 CDP 命令的门禁校验（read_only / confirm / full）。
SecurityDecision CheckWritePolicyForCdp(WritePolicy write_policy,
                                        std::string_view cdp_method,
                                        std::string_view cdp_params_json);

// Evaluates a CDP command against the kernel credential/payment firewall.
//  - Hard-denies Autofill.*, WebAuthn.*, FedCm.*, Browser.*, FileSystem.*, IO.*,
//    DOM.setFileInputFiles, and internal/file Page.navigate targets.
//  - Forces USER_ACTIVE human takeover (ERR_SENSITIVE_ACTION_REQUIRES_HUMAN)
//    whenever a password input is focused in Blink, the page is a payment/auth
//    or account-sensitive flow, or the CDP payload targets sensitive fields.
SecurityDecision CheckCdpPolicy(std::string_view cdp_method,
                                std::string_view cdp_params_json,
                                std::string_view current_page_url,
                                bool password_field_focused);

// Extracts normalized lowercase host from an HTTP(S)/WS(S) URL (without port).
std::string ExtractUrlHost(std::string_view raw_url);

// Extracts the registrable domain (eTLD+1) from a host, handling localhost,
// IPv4/IPv6 literals, and common multi-part public suffixes (.com.cn, .co.uk, etc.).
std::string ExtractRegistrableDomain(std::string_view host);

// Normalizes a host-managed allow-list entry into a registrable domain.
// Accepts bare hosts ("example.com"), hosts with ports ("example.com:8443"),
// wildcard labels ("*.example.com") and full URLs ("https://docs.example.com/a?b"),
// trims surrounding whitespace and lowercases everything. The scheme, path,
// query, fragment, userinfo and port are stripped; when no scheme is present
// "https://" is assumed. Returns an empty string when the entry cannot be
// normalized (empty, control characters, embedded whitespace, or a non-web
// scheme such as chrome:// / javascript:).
std::string NormalizeAllowedDomain(std::string_view raw);

// Returns true when target_host or its registrable domain matches any entry
// in allowed_domains.
bool MatchesAllowedDomainList(const std::vector<std::string>& allowed_domains,
                              const std::string& target_host,
                              const std::string& target_domain);

// Returns true when target_url stays on the same domain or subdomain as
// current_url, or matches one of the per-page or global allow-lists approved
// by the host. Blank/initial URLs (empty or about:blank) are always allowed.
bool IsSameSiteOrSubdomain(
    std::string_view current_url,
    std::string_view target_url,
    const std::vector<std::string>& page_allowed_domains,
    const std::vector<std::string>& global_allowed_domains);

// Convenience overload without a global allow-list.
bool IsSameSiteOrSubdomain(
    std::string_view current_url,
    std::string_view target_url,
    const std::vector<std::string>& extra_allowed_domains = {});

// Extracts an explicit navigation target URL from a CDP command when present
// (Page.navigate url, or JS location.href/assign/replace/window.open redirects).
std::string ExtractNavigationTargetFromCdp(std::string_view cdp_method,
                                           std::string_view cdp_params_json);

}  // namespace agent_kernel::core

#endif  // CHROME_BROWSER_AGENT_KERNEL_CORE_SECURITY_GUARD_H_
