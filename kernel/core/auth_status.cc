#include "auth_status.h"

#include <algorithm>
#include <array>
#include <cctype>

namespace agent_kernel::core {

namespace {

bool IsAsciiSpace(char c) {
  return c == ' ' || c == '\t' || c == '\n' || c == '\r' || c == '\f' ||
         c == '\v';
}

bool IsAsciiAlnum(char c) {
  return (c >= 'a' && c <= 'z') || (c >= 'A' && c <= 'Z') ||
         (c >= '0' && c <= '9');
}

char ToLowerAsciiChar(char c) {
  return static_cast<char>(std::tolower(static_cast<unsigned char>(c)));
}

std::string ToLowerAscii(std::string_view s) {
  std::string out;
  out.reserve(s.size());
  for (char c : s) {
    out.push_back(ToLowerAsciiChar(c));
  }
  return out;
}

bool IEquals(std::string_view a, std::string_view b) {
  if (a.size() != b.size()) {
    return false;
  }
  for (size_t i = 0; i < a.size(); ++i) {
    if (ToLowerAsciiChar(a[i]) != ToLowerAsciiChar(b[i])) {
      return false;
    }
  }
  return true;
}

bool IStartsWith(std::string_view s, std::string_view prefix) {
  if (prefix.empty() || s.size() < prefix.size()) {
    return false;
  }
  for (size_t i = 0; i < prefix.size(); ++i) {
    if (ToLowerAsciiChar(s[i]) != ToLowerAsciiChar(prefix[i])) {
      return false;
    }
  }
  return true;
}

bool IContains(std::string_view haystack, std::string_view needle) {
  if (needle.empty()) {
    return false;
  }
  const std::string h = ToLowerAscii(haystack);
  const std::string n = ToLowerAscii(needle);
  return h.find(n) != std::string::npos;
}

std::optional<int64_t> EarliestPersistentExpiry(
    const std::vector<const CookieMeta*>& cookies) {
  std::optional<int64_t> best;
  for (const CookieMeta* c : cookies) {
    if (!c->is_persistent || c->expires_at_ms <= 0) {
      continue;
    }
    if (!best.has_value() || c->expires_at_ms < *best) {
      best = c->expires_at_ms;
    }
  }
  return best;
}

}  // namespace

std::string AuthStatusStateToString(AuthStatusState s) {
  switch (s) {
    case AuthStatusState::kLoggedIn:
      return "logged_in";
    case AuthStatusState::kLoggedOut:
      return "logged_out";
    case AuthStatusState::kUnknown:
      return "unknown";
  }
  return "unknown";
}

std::string NormalizeDomain(std::string_view raw) {
  size_t begin = 0;
  size_t end = raw.size();
  while (begin < end && IsAsciiSpace(raw[begin])) {
    ++begin;
  }
  while (end > begin && IsAsciiSpace(raw[end - 1])) {
    --end;
  }
  std::string s = ToLowerAscii(raw.substr(begin, end - begin));
  if (s.empty()) {
    return "";
  }

  // Strip an accidentally provided scheme ("https://host/path" -> "host").
  if (size_t scheme = s.find("://"); scheme != std::string::npos) {
    s = s.substr(scheme + 3);
  } else if (s.rfind("//", 0) == 0) {
    s = s.substr(2);
  }
  // Strip path / query / fragment.
  if (size_t cut = s.find_first_of("/?#"); cut != std::string::npos) {
    s = s.substr(0, cut);
  }
  // Strip userinfo ("user@host").
  if (size_t at = s.rfind('@'); at != std::string::npos) {
    s = s.substr(at + 1);
  }
  // Strip port (IPv6 literals are rejected by the charset check below).
  if (size_t colon = s.find(':'); colon != std::string::npos) {
    s = s.substr(0, colon);
  }
  // Strip leading / trailing dots (".github.com." -> "github.com").
  while (!s.empty() && s.front() == '.') {
    s.erase(s.begin());
  }
  while (!s.empty() && s.back() == '.') {
    s.pop_back();
  }
  if (s.empty() || s.size() > 253) {
    return "";
  }

  bool has_alnum = false;
  size_t label_len = 0;
  for (char c : s) {
    if (c == '.') {
      if (label_len == 0) {
        return "";  // empty label ("a..b" / "..")
      }
      label_len = 0;
      continue;
    }
    if (!IsAsciiAlnum(c) && c != '-' && c != '_') {
      return "";  // wildcard, whitespace, brackets, control chars, ...
    }
    if (IsAsciiAlnum(c)) {
      has_alnum = true;
    }
    ++label_len;
    if (label_len > 63) {
      return "";
    }
  }
  if (label_len == 0 || !has_alnum) {
    return "";
  }
  return s;
}

bool DomainMatchesCookie(std::string_view target_domain,
                         std::string_view cookie_domain) {
  return DomainMatchesCookie(target_domain, cookie_domain,
                             /*cookie_is_host_only=*/false);
}

bool DomainMatchesCookie(std::string_view target_domain,
                         std::string_view cookie_domain,
                         bool cookie_is_host_only) {
  const std::string target = NormalizeDomain(target_domain);
  const std::string cookie = NormalizeDomain(cookie_domain);
  if (target.empty() || cookie.empty()) {
    return false;
  }
  if (target == cookie) {
    return true;
  }
  if (cookie_is_host_only) {
    // RFC6265 host-only cookie: it is sent ONLY to its exact host, so a
    // subdomain must never inherit (or project) it.
    return false;
  }
  // cookie_domain must be a dot-boundary suffix of target_domain.
  if (target.size() <= cookie.size()) {
    return false;
  }
  const size_t offset = target.size() - cookie.size();
  if (target.compare(offset, cookie.size(), cookie) != 0) {
    return false;
  }
  return target[offset - 1] == '.';
}

bool CookieAppliesToDomain(std::string_view target_domain,
                           const CookieMeta& cookie) {
  // A leading "." in the stored Domain attribute is an unambiguous domain
  // cookie even if the host-only flag was not populated by the caller.
  const bool leading_dot =
      !cookie.domain.empty() && cookie.domain.front() == '.';
  const bool host_only = cookie.is_host_only && !leading_dot;
  return DomainMatchesCookie(target_domain, cookie.domain, host_only);
}

bool ValidateIdentityName(std::string_view name, std::string* out_error) {
  auto fail = [out_error](const char* message) {
    if (out_error) {
      *out_error = message;
    }
    return false;
  };

  if (name.empty()) {
    return fail("identity must not be empty");
  }
  if (name.size() > 64) {
    return fail("identity must be at most 64 characters");
  }
  if (!IsAsciiAlnum(name[0])) {
    return fail("identity must start with a letter or digit");
  }
  for (size_t i = 1; i < name.size(); ++i) {
    const char c = name[i];
    if (!IsAsciiAlnum(c) && c != '.' && c != '_' && c != '-') {
      return fail("identity may only contain letters, digits, '.', '_' and '-'");
    }
  }
  if (name.find("..") != std::string_view::npos) {
    return fail("identity must not contain '..'");
  }

  static constexpr std::array<std::string_view, 4> kReservedNames = {
      "default",
      "system profile",
      "guest profile",
      "identities",
  };
  for (std::string_view reserved : kReservedNames) {
    if (IEquals(name, reserved)) {
      return fail("identity name is reserved by Chromium");
    }
  }

  if (out_error) {
    out_error->clear();
  }
  return true;
}

bool IsAnonymousCookieName(std::string_view name) {
  if (name.empty()) {
    return false;
  }
  static constexpr std::array<std::string_view, 24> kExact = {
      "_ga",
      "_gid",
      "_fbp",
      "_fbc",
      "lang",
      "locale",
      "language",
      "theme",
      "color_mode",
      "timezone",
      "tz",
      "cf_clearance",
      "__cf_bm",
      "consent",
      "csrftoken",
      "csrf_token",
      "xsrf-token",
      "_csrf",
      "device_id",
      "did",
      "visitor_id",
      "anon_id",
      "anonymous_id",
      "cookie_banner",
  };
  for (std::string_view exact : kExact) {
    if (IEquals(name, exact)) {
      return true;
    }
  }
  // Trailing "*" entries of the contract are prefix matches.
  static constexpr std::array<std::string_view, 11> kPrefixes = {
      "_ga_",         "_gat",     "_gcl_",    "cf_chl_", "cookieconsent",
      "optanon",      "ab_test",  "_ym_",     "hm_lvt_", "hm_lpvt_",
      "buvid",
  };
  for (std::string_view prefix : kPrefixes) {
    if (IStartsWith(name, prefix)) {
      return true;
    }
  }
  return false;
}

bool HasHeuristicAuthKeyword(std::string_view name) {
  if (name.empty()) {
    return false;
  }
  if (IsAnonymousCookieName(name)) {
    return false;
  }
  static constexpr std::array<std::string_view, 9> kKeywords = {
      "session", "sid", "auth", "token", "uid",
      "login",   "logged_in", "sso", "jwt",
  };
  for (std::string_view keyword : kKeywords) {
    if (IContains(name, keyword)) {
      return true;
    }
  }
  return false;
}

bool IsLikelyLoginPath(std::string_view url) {
  const std::string lower = ToLowerAscii(url);
  if (lower.empty()) {
    return false;
  }

  // Isolate the path component so query strings ("?redirect=/login") can never
  // fake a login path.
  size_t start = 0;
  size_t host_start = 0;
  bool has_authority = false;
  if (size_t scheme = lower.find("://"); scheme != std::string::npos) {
    host_start = scheme + 3;
    has_authority = true;
  } else if (lower.rfind("//", 0) == 0) {
    host_start = 2;
    has_authority = true;
  }
  if (has_authority) {
    size_t slash = lower.find('/', host_start);
    if (slash == std::string::npos) {
      return false;  // URL has no path at all
    }
    start = slash;
  }
  size_t end = lower.find_first_of("?#", start);
  const std::string_view path = (end == std::string::npos)
                                    ? std::string_view(lower).substr(start)
                                    : std::string_view(lower).substr(start,
                                                                     end - start);

  static constexpr std::array<std::string_view, 8> kLoginPathNeedles = {
      "/login", "/signin", "/sign-in", "/oauth",
      "/auth",  "/sso",    "/passport", "/account/login",
  };
  for (std::string_view needle : kLoginPathNeedles) {
    if (path.find(needle) != std::string_view::npos) {
      return true;
    }
  }
  return false;
}

DomainAuthStatus EvaluateDomainAuthStatus(
    const std::string& domain,
    const std::vector<CookieMeta>& cookies,
    const std::vector<AuthHintRule>& auth_hints) {
  DomainAuthStatus out;
  const std::string norm_domain = NormalizeDomain(domain);
  out.domain = norm_domain;
  if (norm_domain.empty()) {
    out.status = AuthStatusState::kUnknown;
    out.source = "heuristic";
    return out;
  }

  std::vector<const CookieMeta*> matched;
  matched.reserve(cookies.size());
  for (const CookieMeta& c : cookies) {
    if (c.is_expired) {
      continue;
    }
    // Host-only aware: a host-only cookie never leaks into a subdomain.
    if (!CookieAppliesToDomain(norm_domain, c)) {
      continue;
    }
    matched.push_back(&c);
  }

  // Priority 1: explicit site rule (exact domain wins over parent suffix).
  const AuthHintRule* rule = nullptr;
  size_t best_len = 0;
  for (const AuthHintRule& candidate : auth_hints) {
    const std::string rule_domain = NormalizeDomain(candidate.domain);
    if (rule_domain.empty()) {
      continue;
    }
    if (rule_domain == norm_domain) {
      rule = &candidate;
      best_len = rule_domain.size();
      break;
    }
    if (DomainMatchesCookie(norm_domain, rule_domain) &&
        rule_domain.size() > best_len) {
      rule = &candidate;
      best_len = rule_domain.size();
    }
  }

  if (rule != nullptr) {
    out.source = "site_rule";
    std::vector<const CookieMeta*> auth_cookies;
    bool logged_out_marker = false;
    for (const CookieMeta* c : matched) {
      bool name_hit = false;
      for (const std::string& expected : rule->cookie_names) {
        if (IEquals(c->name, expected)) {
          name_hit = true;
          break;
        }
      }
      if (!name_hit) {
        for (const std::string& prefix : rule->cookie_prefixes) {
          if (IStartsWith(c->name, prefix)) {
            name_hit = true;
            break;
          }
        }
      }
      if (name_hit && (!rule->require_http_only || c->http_only) &&
          (!rule->require_secure || c->secure)) {
        auth_cookies.push_back(c);
      }
      // loggedOutCookieNames: presence of an unexpired marker cookie for this
      // domain means the site itself declares the session logged out.
      for (const std::string& marker : rule->logged_out_cookie_names) {
        if (IEquals(c->name, marker)) {
          logged_out_marker = true;
          break;
        }
      }
    }

    if (!auth_cookies.empty()) {
      out.status = AuthStatusState::kLoggedIn;
      out.expires_at_ms = EarliestPersistentExpiry(auth_cookies);
      return out;
    }

    if (logged_out_marker) {
      out.status = AuthStatusState::kLoggedOut;
      return out;
    }

    if (!rule->cookie_names.empty() || !rule->cookie_prefixes.empty()) {
      // Site rule declared the session cookies, but none qualified: logged out.
      out.status = AuthStatusState::kLoggedOut;
      return out;
    }

    // The rule only declares logged-out markers (or nothing at all) and none
    // of them matched: never blindly claim logged_out — fall through to the
    // heuristic evaluation below.
  }

  // Priority 2: heuristic evaluation.
  out.source = "heuristic";
  if (matched.empty()) {
    out.status = AuthStatusState::kLoggedOut;
    return out;
  }

  std::vector<const CookieMeta*> heuristic_hits;
  for (const CookieMeta* c : matched) {
    if (c->http_only && c->secure && HasHeuristicAuthKeyword(c->name) &&
        !IsAnonymousCookieName(c->name)) {
      heuristic_hits.push_back(c);
    }
  }
  if (!heuristic_hits.empty()) {
    out.status = AuthStatusState::kLoggedIn;
    out.expires_at_ms = EarliestPersistentExpiry(heuristic_hits);
    return out;
  }

  bool all_anonymous = true;
  for (const CookieMeta* c : matched) {
    if (!IsAnonymousCookieName(c->name)) {
      all_anonymous = false;
      break;
    }
  }
  out.status =
      all_anonymous ? AuthStatusState::kLoggedOut : AuthStatusState::kUnknown;
  return out;
}

}  // namespace agent_kernel::core
