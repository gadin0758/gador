#ifndef CHROME_BROWSER_AGENT_KERNEL_CORE_AUTH_STATUS_H_
#define CHROME_BROWSER_AGENT_KERNEL_CORE_AUTH_STATUS_H_

#include <cstdint>
#include <optional>
#include <string>
#include <string_view>
#include <vector>

// Pure C++20 cookie-auth evaluation primitives for the agent kernel core.
// Zero Chromium dependencies: the exact same translation unit is compiled into
// the standalone kernel daemon, the kernel core unit tests, and (later) the
// Chromium glue (agent_space_manager.cc).
//
// HARD SECURITY BOUNDARY: cookie plaintext never enters kernel state. The
// CookieMeta struct below deliberately has NO `value` field, so no kernel API
// can store, log, serialize, or return a cookie value.

namespace agent_kernel::core {

enum class AuthStatusState {
  kLoggedIn,
  kLoggedOut,
  kUnknown,
};

// "logged_in" | "logged_out" | "unknown"
std::string AuthStatusStateToString(AuthStatusState s);

// Cookie metadata only — MUST NOT ever gain a `value` field.
struct CookieMeta {
  std::string name;
  std::string domain;
  bool http_only = false;
  bool secure = false;
  bool is_persistent = false;
  int64_t expires_at_ms = 0;
  bool is_expired = false;
  // True when the cookie carries NO Domain attribute (RFC6265 host-only
  // cookie): it applies ONLY to its exact host and must NEVER be inherited by
  // (or projected to) a subdomain. A cookie with a Domain attribute — which
  // Chromium stores with a leading "." — is a domain cookie and applies to the
  // whole dot-boundary subdomain tree. Chromium glue populates this from
  // net::CanonicalCookie::IsHostOnly(); CookieAppliesToDomain() additionally
  // treats a leading "." as an unambiguous domain cookie.
  bool is_host_only = false;
};

// Site-specific auth hint rule (host-provided knowledge about which cookies
// mean "logged in" / "logged out" for a domain).
struct AuthHintRule {
  std::string domain;
  std::vector<std::string> cookie_names;
  std::vector<std::string> cookie_prefixes;
  std::vector<std::string> logged_out_cookie_names;
  bool require_http_only = false;
  bool require_secure = false;
};

struct DomainAuthStatus {
  std::string domain;
  AuthStatusState status = AuthStatusState::kUnknown;
  std::optional<int64_t> expires_at_ms;
  std::string source;  // "site_rule" | "heuristic"
};

// Lowercases, trims whitespace, strips an accidental scheme/path/port/userinfo,
// and strips leading/trailing dots. Returns an empty string for empty input,
// wildcards, whitespace, and any character outside [a-z0-9._-].
std::string NormalizeDomain(std::string_view raw);

// RFC6265-like domain matching: exact match, or cookie_domain (without its
// leading dot) is a dot-boundary suffix of target_domain. ".github.com"
// matches "github.com" and "api.github.com" but NEVER "evilgithub.com".
//
// NOTE: this overload answers "does a DOMAIN cookie / auth-hint rule apply",
// so it always allows the dot-boundary subdomain match. Use the host-only
// aware overload (or CookieAppliesToDomain) for real cookie metadata.
bool DomainMatchesCookie(std::string_view target_domain,
                         std::string_view cookie_domain);

// Host-only aware matching: a host-only cookie (no Domain attribute) matches
// ONLY its exact host, never a subdomain; a domain cookie keeps the
// dot-boundary subdomain match. "gist.github.com" NEVER matches a host-only
// "github.com" cookie, while it DOES match a ".github.com" domain cookie.
bool DomainMatchesCookie(std::string_view target_domain,
                         std::string_view cookie_domain,
                         bool cookie_is_host_only);

// Host-only aware cookie applicability check (leading "." in the stored
// domain always wins as an unambiguous domain cookie).
bool CookieAppliesToDomain(std::string_view target_domain,
                           const CookieMeta& cookie);

// Strict allowlist for Named Identity Profile names:
//   ^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$  (length 1..64), no ".." substring, and
//   case-insensitively rejects Chromium's reserved profile names
//   ("default", "system profile", "guest profile", "identities").
bool ValidateIdentityName(std::string_view name, std::string* out_error = nullptr);

// Case-insensitive tracking / preference / WAF / CSRF cookie names.
bool IsAnonymousCookieName(std::string_view name);

// Case-insensitive auth keyword substring match (session/sid/auth/token/uid/
// login/logged_in/sso/jwt), excluding names matched by IsAnonymousCookieName.
bool HasHeuristicAuthKeyword(std::string_view name);

// True when the URL *path* (query/fragment excluded) looks like a login flow.
bool IsLikelyLoginPath(std::string_view url);

// Evaluates the login state of `domain` from cookie metadata only.
DomainAuthStatus EvaluateDomainAuthStatus(
    const std::string& domain,
    const std::vector<CookieMeta>& cookies,
    const std::vector<AuthHintRule>& auth_hints);

}  // namespace agent_kernel::core

#endif  // CHROME_BROWSER_AGENT_KERNEL_CORE_AUTH_STATUS_H_
