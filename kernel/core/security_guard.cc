#include "security_guard.h"

#include <algorithm>
#include <array>
#include <cctype>
#include <string>
#include <string_view>

namespace agent_kernel::core {

namespace {

std::string ToLowerTrimmed(std::string_view input) {
  size_t start = 0;
  while (start < input.size() &&
         std::isspace(static_cast<unsigned char>(input[start]))) {
    ++start;
  }
  size_t end = input.size();
  while (end > start &&
         std::isspace(static_cast<unsigned char>(input[end - 1]))) {
    --end;
  }
  std::string out;
  out.reserve(end - start);
  for (size_t i = start; i < end; ++i) {
    out.push_back(
        static_cast<char>(std::tolower(static_cast<unsigned char>(input[i]))));
  }
  return out;
}

bool StartsWith(std::string_view s, std::string_view prefix) {
  return s.size() >= prefix.size() && s.substr(0, prefix.size()) == prefix;
}

bool ContainsAny(std::string_view haystack,
                 const std::initializer_list<std::string_view>& needles) {
  for (std::string_view n : needles) {
    if (haystack.find(n) != std::string_view::npos) {
      return true;
    }
  }
  return false;
}

int HexValue(char c) {
  if (c >= '0' && c <= '9') return c - '0';
  if (c >= 'a' && c <= 'f') return 10 + (c - 'a');
  if (c >= 'A' && c <= 'F') return 10 + (c - 'A');
  return -1;
}

// Decode JSON string escapes (including \u00XX ASCII Unicode escapes) so
// bypasses like "\u0063hrome://..." or "\u0070assword" cannot evade checks.
std::string DecodeJsonEscapes(std::string_view input) {
  std::string out;
  out.reserve(input.size());
  for (size_t i = 0; i < input.size(); ++i) {
    if (input[i] == '\\' && i + 1 < input.size()) {
      char next = input[i + 1];
      if (next == 'u' && i + 5 < input.size()) {
        int h0 = HexValue(input[i + 2]);
        int h1 = HexValue(input[i + 3]);
        int h2 = HexValue(input[i + 4]);
        int h3 = HexValue(input[i + 5]);
        if (h0 >= 0 && h1 >= 0 && h2 >= 0 && h3 >= 0) {
          unsigned int codepoint = (h0 << 12) | (h1 << 8) | (h2 << 4) | h3;
          if (codepoint <= 0x7F) {
            out.push_back(static_cast<char>(codepoint));
          }
          i += 5;
          continue;
        }
      }
      switch (next) {
        case '"': out.push_back('"'); ++i; continue;
        case '\\': out.push_back('\\'); ++i; continue;
        case '/': out.push_back('/'); ++i; continue;
        case 't': out.push_back('\t'); ++i; continue;
        case 'r': out.push_back('\r'); ++i; continue;
        case 'n': out.push_back('\n'); ++i; continue;
        default: break;
      }
    }
    out.push_back(input[i]);
  }
  return out;
}

// Strip all ASCII control chars and whitespace before URL scheme comparison
// (blocks browsers' lenient parsing of "java\tscript:", "ch\nrome://", etc.).
std::string NormalizeUrlForPolicy(std::string_view raw_url) {
  std::string decoded = DecodeJsonEscapes(raw_url);
  std::string out;
  out.reserve(decoded.size());
  for (unsigned char c : decoded) {
    if (c <= 0x20 || c == 0x7F) {
      continue;
    }
    out.push_back(static_cast<char>(std::tolower(c)));
  }
  return out;
}

// Normalize JS/DOM payloads by decoding nested escapes, lowercasing, and
// stripping whitespace/quotes so `type = "\u0070assword"` normalizes to `type=password`.
std::string NormalizePayloadForSensitiveCheck(std::string_view raw_json) {
  // Decode twice to catch JSON-encoded JS strings like "\\u0070assword"
  std::string d1 = DecodeJsonEscapes(raw_json);
  std::string d2 = DecodeJsonEscapes(d1);
  std::string compact;
  compact.reserve(d2.size());
  for (unsigned char c : d2) {
    if (std::isspace(c) || c == '"' || c == '\'' || c == '`') {
      continue;
    }
    compact.push_back(static_cast<char>(std::tolower(c)));
  }
  return compact;
}

// Lightweight JSON string field extractor for checking `"url":"..."` in
// Page.navigate parameters without external dependencies.
std::string ExtractJsonStringField(std::string_view json,
                                   std::string_view key) {
  std::string needle = "\"";
  needle.append(key);
  needle.push_back('"');
  size_t pos = json.find(needle);
  if (pos == std::string_view::npos) {
    return "";
  }
  pos = json.find(':', pos + needle.size());
  if (pos == std::string_view::npos) {
    return "";
  }
  ++pos;
  while (pos < json.size() &&
         std::isspace(static_cast<unsigned char>(json[pos]))) {
    ++pos;
  }
  if (pos >= json.size() || json[pos] != '"') {
    return "";
  }
  ++pos;
  std::string raw_value;
  while (pos < json.size()) {
    char c = json[pos++];
    if (c == '\\' && pos < json.size()) {
      raw_value.push_back(c);
      raw_value.push_back(json[pos++]);
      continue;
    }
    if (c == '"') {
      return DecodeJsonEscapes(raw_value);
    }
    raw_value.push_back(c);
  }
  return "";
}

bool IsMutatingOrInspectingCdpMethod(std::string_view method) {
  return StartsWith(method, "Input.") ||
         StartsWith(method, "Runtime.") ||
         StartsWith(method, "DOM.") ||
         method == "Page.captureScreenshot" ||
         method == "Page.startScreencast";
}

bool IsMutatingCdpMethod(std::string_view method) {
  return StartsWith(method, "Input.") ||
         method == "Runtime.evaluate" ||
         method == "Runtime.callFunctionOn" ||
         method == "DOM.focus" ||
         method == "DOM.setAttributeValue" ||
         method == "DOM.setAttributesAsText" ||
         method == "DOM.setNodeValue" ||
         method == "DOM.setOuterHTML";
}

}  // namespace

SecurityDecision CheckAgentUrlPolicy(std::string_view raw_url) {
  std::string url = NormalizeUrlForPolicy(raw_url);
  if (url.empty() || url == "about:blank") {
    return {};
  }

  // Strip nested view-source: wrappers to prevent bypasses like
  // view-source:chrome://password-manager or view-source:file:///...
  while (StartsWith(url, "view-source:")) {
    url.erase(0, 12);
  }

  static constexpr std::array<std::string_view, 12> kBlockedPrefixes = {
      "chrome://",
      "chrome-untrusted://",
      "chrome-extension://",
      "chrome-search://",
      "chrome-error://",
      "devtools://",
      "file://",
      "filesystem:",
      "blob:chrome://",
      "blob:file://",
      "data:text/html",
      "data:image/svg+xml",
  };

  for (std::string_view prefix : kBlockedPrefixes) {
    if (StartsWith(url, prefix)) {
      return {
          SecurityVerdict::kDenyDomain,
          "blocked_internal_or_local_scheme",
          "Access to browser internals, password/payment storage, executable "
          "data documents, and local files is strictly forbidden for AI Agents",
      };
    }
  }

  if (StartsWith(url, "javascript:") || StartsWith(url, "vbscript:") ||
      StartsWith(url, "data:application/xhtml")) {
    return {
        SecurityVerdict::kDenyDomain,
        "blocked_javascript_navigation",
        "Direct script/active-document navigation URLs are blocked for AI Agents",
    };
  }

  return {};
}

bool IsSensitivePaymentOrCredentialUrl(std::string_view raw_url) {
  std::string url = ToLowerTrimmed(raw_url);
  if (url.empty() || url == "about:blank" || StartsWith(url, "data:")) {
    return false;
  }

  // Strip query & fragment for host/path inspection while keeping host+path.
  size_t qpos = url.find_first_of("?#");
  std::string_view base = (qpos == std::string_view::npos)
                              ? std::string_view(url)
                              : std::string_view(url).substr(0, qpos);

  // Known dedicated payment/wallet hosts.
  if (ContainsAny(base, {
                            "://checkout.stripe.com",
                            "://billing.stripe.com",
                            "://pay.google.com",
                            "://payments.google.com",
                            "://checkout.paypal.com",
                            "://cashier.alipay.com",
                            "://pay.weixin.qq.com",
                            "://wx.tenpay.com",
                            "://checkout.shopify.com",
                        })) {
    return true;
  }

  // Extract path portion after scheme://host.
  size_t scheme_end = base.find("://");
  if (scheme_end == std::string_view::npos) {
    return false;
  }
  size_t path_start = base.find('/', scheme_end + 3);
  if (path_start == std::string_view::npos) {
    return false;
  }
  std::string_view path = base.substr(path_start);

  return ContainsAny(path, {
                               "/checkout",
                               "/payment",
                               "/payments",
                               "/billing",
                               "/pay/",
                               "/wallet",
                               "/credit-card",
                               "/add-card",
                               "/password",
                               "/passwords",
                               "/change-password",
                               "/reset-password",
                           });
}

bool ContainsAccountSensitivePath(std::string_view hay) {
  return ContainsAny(hay, {
                              "/logout",
                              "/signout",
                              "/sign-out",
                              "/log-out",
                              "/settings/security",
                              "/settings/emails",
                              "/settings/tokens",
                              "/settings/keys",
                              "/settings/sessions",
                              "/delete-account",
                              "/delete_account",
                              "/close-account",
                              "/deactivate-account",
                              "/danger-zone",
                              "/danger_zone",
                              "/orders/confirm",
                              "/order/confirm",
                              "/place-order",
                          });
}

bool IsAccountSensitiveUrl(std::string_view raw_url) {
  std::string url = ToLowerTrimmed(raw_url);
  if (url.empty() || url == "about:blank" || StartsWith(url, "data:")) {
    return false;
  }
  size_t qpos = url.find_first_of("?#");
  std::string_view base = (qpos == std::string_view::npos)
                              ? std::string_view(url)
                              : std::string_view(url).substr(0, qpos);
  size_t scheme_end = base.find("://");
  std::string_view path;
  if (scheme_end != std::string_view::npos) {
    size_t path_start = base.find('/', scheme_end + 3);
    if (path_start == std::string_view::npos) {
      return false;
    }
    path = base.substr(path_start);
  } else if (!base.empty() && base[0] == '/') {
    path = base;
  } else {
    return false;
  }

  return ContainsAccountSensitivePath(path);
}

SecurityDecision CheckAccountSensitiveInteraction(
    std::string_view element_text,
    std::string_view aria_label,
    std::string_view form_action,
    std::string_view href) {
  auto normalize_label = [](std::string_view raw) {
    std::string out;
    out.reserve(raw.size());
    bool prev_space = true;
    for (unsigned char c : raw) {
      if (std::isspace(c)) {
        if (!prev_space) {
          out.push_back(' ');
          prev_space = true;
        }
      } else {
        out.push_back(static_cast<char>(std::tolower(c)));
        prev_space = false;
      }
    }
    while (!out.empty() && out.back() == ' ') {
      out.pop_back();
    }
    return out;
  };

  const std::string text_norm = normalize_label(element_text);
  const std::string aria_norm = normalize_label(aria_label);
  const std::string combined =
      text_norm.empty()
          ? aria_norm
          : (aria_norm.empty() ? text_norm : (text_norm + " " + aria_norm));

  static constexpr std::array<std::string_view, 34> kSensitiveLabels = {
      "退出登录",
      "退出账号",
      "注销",
      "删除账号",
      "删除账户",
      "删除仓库",
      "永久删除",
      "改绑",
      "解绑",
      "清空",
      "提交订单",
      "确认下单",
      "立即支付",
      "确认支付",
      "确认付款",
      "sign out",
      "log out",
      "logout",
      "signout",
      "delete account",
      "delete repository",
      "delete repo",
      "delete this repository",
      "close account",
      "deactivate account",
      "unbind",
      "unlink",
      "clear all",
      "wipe",
      "place order",
      "submit order",
      "confirm order",
      "pay now",
      "destroy",
  };

  auto is_ascii_word_char = [](unsigned char c) {
    return (c >= 'a' && c <= 'z') || (c >= '0' && c <= '9');
  };
  auto is_pure_ascii = [](std::string_view s) {
    for (unsigned char c : s) {
      if (c >= 0x80) {
        return false;
      }
    }
    return true;
  };
  auto matches_keyword = [&](const std::string& hay, std::string_view kw) {
    if (hay.empty() || kw.empty()) {
      return false;
    }
    const bool ascii_kw = is_pure_ascii(kw);
    size_t pos = 0;
    while ((pos = hay.find(kw, pos)) != std::string::npos) {
      if (!ascii_kw) {
        return true;
      }
      const bool left_ok =
          (pos == 0 || !is_ascii_word_char(static_cast<unsigned char>(hay[pos - 1])));
      const size_t after = pos + kw.size();
      const bool right_ok =
          (after == hay.size() ||
           !is_ascii_word_char(static_cast<unsigned char>(hay[after])));
      if (left_ok && right_ok) {
        return true;
      }
      pos += 1;
    }
    return false;
  };

  for (std::string_view kw : kSensitiveLabels) {
    if (matches_keyword(combined, kw)) {
      return {
          SecurityVerdict::kRequireHumanTakeover,
          "account_sensitive_interaction_requires_human",
          "Account-sensitive interactive action detected ('" +
              std::string(kw) +
              "'); space locked into USER_ACTIVE for human confirmation",
      };
    }
  }

  auto check_target_url = [&](std::string_view target,
                              std::string_view label) -> SecurityDecision {
    if (target.empty()) {
      return {};
    }
    if (IsAccountSensitiveUrl(target) ||
        IsSensitivePaymentOrCredentialUrl(target) ||
        IsAccountSensitiveNetworkRequest("POST", target)) {
      return {
          SecurityVerdict::kRequireHumanTakeover,
          "account_sensitive_form_or_link_requires_human",
          "Account-sensitive " + std::string(label) +
              " target detected; space locked into USER_ACTIVE for human "
              "confirmation",
      };
    }
    return {};
  };

  if (auto d = check_target_url(form_action, "form.action"); !d.Allowed()) {
    return d;
  }
  if (auto d = check_target_url(href, "href"); !d.Allowed()) {
    return d;
  }
  return {};
}

SecurityDecision CheckWritePolicyForCdp(WritePolicy write_policy,
                                        std::string_view cdp_method,
                                        std::string_view /*cdp_params_json*/) {
  if (write_policy == WritePolicy::kFull) {
    return {};
  }

  const bool is_write_or_exec_cdp =
      StartsWith(cdp_method, "Input.") ||
      StartsWith(cdp_method, "DOM.set") ||
      cdp_method == "DOM.focus" ||
      cdp_method == "DOM.removeNode" ||
      cdp_method == "DOM.removeAttribute" ||
      cdp_method == "Runtime.evaluate" ||
      cdp_method == "Runtime.callFunctionOn" ||
      cdp_method == "Runtime.compileScript" ||
      cdp_method == "Runtime.runScript";

  if (!is_write_or_exec_cdp) {
    return {};
  }

  if (write_policy == WritePolicy::kReadOnly) {
    return {
        SecurityVerdict::kDenyWritePolicy,
        "write_policy_read_only_cdp_denied",
        "Space writePolicy is read_only; Input.*, DOM.set*, and external "
        "Runtime.evaluate are blocked (use built-in page.snapshot for "
        "read-only inspection)",
    };
  }

  // write_policy == WritePolicy::kConfirm
  return {
      SecurityVerdict::kRequireHumanTakeover,
      "write_policy_confirm_requires_human",
      "Space writePolicy is confirm; mutating CDP command requires host "
      "confirmation (space switched to USER_ACTIVE)",
  };
}

SecurityDecision CheckCdpPolicy(std::string_view cdp_method,
                                std::string_view cdp_params_json,
                                std::string_view current_page_url,
                                bool password_field_focused) {
  // 1. Hard-deny CDP domains and methods that touch Autofill cards/addresses,
  //    WebAuthn/Passkeys, FedCM, local files, script injection, interception,
  //    debugger inspection, or browser-level targets.
  static constexpr std::array<std::string_view, 10> kBlockedDomains = {
      "Autofill.",
      "WebAuthn.",
      "FedCm.",
      "Browser.",
      "FileSystem.",
      "IO.",
      "SystemInfo.",
      "Tethering.",
      "Debugger.",
      "Fetch.",
  };
  for (std::string_view dom : kBlockedDomains) {
    if (StartsWith(cdp_method, dom)) {
      return {
          SecurityVerdict::kDenyDomain,
          "blocked_sensitive_cdp_domain",
          "CDP domain is blocked to protect saved passwords, payment methods, "
          "passkeys, network interception, and local files",
      };
    }
  }

  if (cdp_method == "DOM.setFileInputFiles" ||
      cdp_method == "Target.createTarget" ||
      cdp_method == "Target.attachToTarget" ||
      cdp_method == "Target.attachToBrowserTarget" ||
      cdp_method == "Target.exposeDevToolsProtocol" ||
      cdp_method == "Storage.getSharedStorageEntries" ||
      cdp_method == "Page.addScriptToEvaluateOnNewDocument" ||
      cdp_method == "Page.setDocumentContent" ||
      cdp_method == "Page.createIsolatedWorld") {
    return {
        SecurityVerdict::kDenyDomain,
        "blocked_sensitive_cdp_method",
        "CDP method is blocked to protect local files, script injection, and "
        "browser internals",
    };
  }

  // 2. Enforce URL policy & account-sensitive direct navigation guard on
  //    Page.navigate and JS navigation sinks (location.* / window.open).
  {
    std::string target_url =
        (cdp_method == "Page.navigate")
            ? ExtractJsonStringField(cdp_params_json, "url")
            : ExtractNavigationTargetFromCdp(cdp_method, cdp_params_json);
    if (!target_url.empty()) {
      auto url_decision = CheckAgentUrlPolicy(target_url);
      if (!url_decision.Allowed()) {
        return url_decision;
      }
      if (IsAccountSensitiveUrl(target_url)) {
        return {
            SecurityVerdict::kRequireHumanTakeover,
            "account_sensitive_url_requires_human",
            "Account-sensitive target URL detected; space locked into "
            "USER_ACTIVE for mandatory human operation",
        };
      }
    } else if (cdp_method == "Runtime.evaluate" ||
               cdp_method == "Runtime.callFunctionOn") {
      // 拦截相对路径 JS 导航到账号高危路由（例如 location.href = '/logout'）。
      std::string expr = ExtractJsonStringField(cdp_params_json, "expression");
      if (expr.empty()) {
        expr = ExtractJsonStringField(cdp_params_json, "functionDeclaration");
      }
      if (!expr.empty()) {
        std::string decoded = DecodeJsonEscapes(expr);
        std::string compact = NormalizePayloadForSensitiveCheck(decoded);
        const bool has_nav_sink =
            compact.find("location.href") != std::string::npos ||
            compact.find("location.assign") != std::string::npos ||
            compact.find("location.replace") != std::string::npos ||
            compact.find("window.location") != std::string::npos ||
            compact.find("document.location") != std::string::npos ||
            compact.find("top.location") != std::string::npos ||
            compact.find("location=") != std::string::npos ||
            compact.find("window.open") != std::string::npos;
        if (has_nav_sink &&
            (IsAccountSensitiveUrl(decoded) ||
             ContainsAccountSensitivePath(compact))) {
          return {
              SecurityVerdict::kRequireHumanTakeover,
              "account_sensitive_url_requires_human",
              "Account-sensitive JS navigation detected; space locked into "
              "USER_ACTIVE for mandatory human operation",
          };
        }
      }
    }
  }

  // 3. Real Blink password-input focus guard: if a password field is currently
  //    focused, force immediate human takeover before any input/DOM/JS/capture.
  if (password_field_focused && IsMutatingOrInspectingCdpMethod(cdp_method)) {
    return {
        SecurityVerdict::kRequireHumanTakeover,
        "password_input_requires_human",
        "Password input detected; space locked into USER_ACTIVE for mandatory "
        "human operation",
    };
  }

  // 4. Sensitive payment/checkout/password/account page guard for mutating commands.
  if (IsMutatingCdpMethod(cdp_method) &&
      (IsSensitivePaymentOrCredentialUrl(current_page_url) ||
       IsAccountSensitiveUrl(current_page_url))) {
    return {
        SecurityVerdict::kRequireHumanTakeover,
        IsAccountSensitiveUrl(current_page_url)
            ? "account_sensitive_url_requires_human"
            : "payment_or_credential_page_requires_human",
        "Payment, password, or account-sensitive page detected; space locked "
        "into USER_ACTIVE for mandatory human operation",
    };
  }

  // 5. Payload inspection on JS evaluation & DOM mutation to block scripted
  //    password/credit-card/PaymentRequest/WebAuthn interaction (escape- & whitespace-resistant).
  if (cdp_method == "Runtime.evaluate" ||
      cdp_method == "Runtime.callFunctionOn" ||
      cdp_method == "DOM.setAttributeValue" ||
      cdp_method == "DOM.setAttributesAsText" ||
      cdp_method == "DOM.setNodeValue") {
    std::string compact_params = NormalizePayloadForSensitiveCheck(cdp_params_json);
    if (ContainsAny(compact_params, {
                                        "type=password",
                                        "current-password",
                                        "new-password",
                                        "cc-number",
                                        "cc-csc",
                                        "cc-exp",
                                        "cc-name",
                                        "navigator.credentials",
                                        "paymentrequest",
                                        "creditcard",
                                        "card_number",
                                        "cardnumber",
                                    })) {
      return {
          SecurityVerdict::kRequireHumanTakeover,
          "credential_or_payment_field_requires_human",
          "Password, credential, or payment field interaction is forbidden for "
          "AI Agents; space locked into USER_ACTIVE for human operation",
      };
    }
  }

  return {};
}

std::string ExtractUrlHost(std::string_view raw_url) {
  std::string url = NormalizeUrlForPolicy(raw_url);
  if (url.empty() || url == "about:blank") {
    return "";
  }
  while (StartsWith(url, "view-source:")) {
    url.erase(0, 12);
  }
  size_t host_start = 0;
  if (StartsWith(url, "//")) {
    // Handle protocol-relative URLs (e.g. "//evil.com/path") so they cannot
    // bypass same-site/subdomain navigation checks.
    host_start = 2;
  } else {
    size_t scheme_pos = url.find("://");
    if (scheme_pos == std::string::npos) {
      return "";
    }
    host_start = scheme_pos + 3;
  }
  size_t host_end = url.find_first_of("/?#", host_start);
  std::string authority =
      (host_end == std::string::npos)
          ? url.substr(host_start)
          : url.substr(host_start, host_end - host_start);
  // Strip userinfo@ if present.
  if (size_t at = authority.rfind('@'); at != std::string::npos) {
    authority = authority.substr(at + 1);
  }
  if (authority.empty()) {
    return "";
  }
  // IPv6 literal [::1]:8080
  if (authority.front() == '[') {
    size_t close = authority.find(']');
    if (close != std::string::npos) {
      return authority.substr(0, close + 1);
    }
    return authority;
  }
  // Strip :port
  if (size_t colon = authority.find(':'); colon != std::string::npos) {
    authority = authority.substr(0, colon);
  }
  while (!authority.empty() && authority.back() == '.') {
    authority.pop_back();
  }
  return authority;
}

std::string ExtractRegistrableDomain(std::string_view raw_host) {
  std::string host = ToLowerTrimmed(raw_host);
  while (!host.empty() && host.back() == '.') {
    host.pop_back();
  }
  if (host.empty() || host == "localhost") {
    return host;
  }
  if (host.front() == '[') {
    return host;
  }
  // IPv4 literal check (digits and dots only)
  bool all_ipv4_chars = true;
  for (char c : host) {
    if (!std::isdigit(static_cast<unsigned char>(c)) && c != '.') {
      all_ipv4_chars = false;
      break;
    }
  }
  if (all_ipv4_chars) {
    return host;
  }

  std::vector<std::string_view> labels;
  size_t start = 0;
  while (start < host.size()) {
    size_t dot = host.find('.', start);
    if (dot == std::string::npos) {
      labels.push_back(std::string_view(host).substr(start));
      break;
    }
    labels.push_back(std::string_view(host).substr(start, dot - start));
    start = dot + 1;
  }
  if (labels.size() <= 2) {
    return host;
  }

  std::string last2 =
      std::string(labels[labels.size() - 2]) + "." + std::string(labels.back());
  static constexpr std::array<std::string_view, 18> kMultiPartTlds = {
      "com.cn", "net.cn", "org.cn", "gov.cn", "edu.cn", "ac.cn",
      "co.uk",  "org.uk", "ac.uk",  "gov.uk", "co.jp",  "ne.jp",
      "or.jp",  "com.hk", "com.tw", "com.au", "co.kr",  "com.sg",
  };
  bool is_multi = false;
  for (std::string_view s : kMultiPartTlds) {
    if (last2 == s) {
      is_multi = true;
      break;
    }
  }
  if (is_multi && labels.size() >= 3) {
    return std::string(labels[labels.size() - 3]) + "." + last2;
  }
  return last2;
}

std::string NormalizeAllowedDomain(std::string_view raw) {
  size_t start = 0;
  while (start < raw.size() &&
         std::isspace(static_cast<unsigned char>(raw[start]))) {
    ++start;
  }
  size_t end = raw.size();
  while (end > start &&
         std::isspace(static_cast<unsigned char>(raw[end - 1]))) {
    --end;
  }
  if (start >= end) {
    return "";
  }
  const std::string_view trimmed = raw.substr(start, end - start);

  // Control characters and embedded whitespace can never appear in a legal
  // host; reject instead of silently stripping them (which could otherwise
  // turn "evil.com example.com" into a different domain than the host typed).
  for (unsigned char c : trimmed) {
    if (c < 0x20 || c == 0x7F ||
        std::isspace(static_cast<unsigned char>(c))) {
      return "";
    }
  }

  std::string value;
  value.reserve(trimmed.size());
  for (unsigned char c : trimmed) {
    value.push_back(static_cast<char>(std::tolower(c)));
  }
  // Drop a leading wildcard label ("*.example.com" == "example.com").
  if (value.rfind("*.", 0) == 0) {
    value.erase(0, 2);
  }
  if (value.empty()) {
    return "";
  }

  std::string url;
  const size_t scheme_pos = value.find("://");
  if (scheme_pos != std::string::npos) {
    const std::string_view scheme(value.data(), scheme_pos);
    if (scheme != "http" && scheme != "https" && scheme != "ws" &&
        scheme != "wss") {
      return "";
    }
    url = value;
  } else if (value.rfind("//", 0) == 0) {
    url = "https:" + value;
  } else {
    // Bare host (optionally with :port or an IPv6 literal). Reject anything
    // that looks like a non-web scheme (e.g. "javascript:alert(1)").
    const size_t authority_end = value.find_first_of("/?#");
    const std::string_view authority =
        (authority_end == std::string::npos)
            ? std::string_view(value)
            : std::string_view(value).substr(0, authority_end);
    if (authority.empty() || authority.find('@') != std::string_view::npos) {
      return "";
    }
    if (authority.front() != '[') {
      const size_t colon = authority.find(':');
      if (colon != std::string_view::npos) {
        const std::string_view port = authority.substr(colon + 1);
        if (port.empty()) {
          return "";
        }
        for (char c : port) {
          if (!std::isdigit(static_cast<unsigned char>(c))) {
            return "";
          }
        }
      }
    }
    url = "https://" + value;
  }

  const std::string host = ExtractUrlHost(url);
  if (host.empty()) {
    return "";
  }
  const std::string domain = ExtractRegistrableDomain(host);
  if (domain.empty()) {
    return "";
  }
  for (char c : domain) {
    const bool allowed_char =
        (c >= 'a' && c <= 'z') || (c >= '0' && c <= '9') || c == '.' ||
        c == '-' || c == '_' || c == '[' || c == ']' || c == ':';
    if (!allowed_char) {
      return "";
    }
  }
  return domain;
}

bool MatchesAllowedDomainList(const std::vector<std::string>& allowed_domains,
                              const std::string& target_host,
                              const std::string& target_domain) {
  for (const auto& allowed : allowed_domains) {
    if (allowed.empty()) {
      continue;
    }
    const std::string norm = ExtractRegistrableDomain(allowed);
    if (!norm.empty() && (norm == target_domain || target_host == allowed)) {
      return true;
    }
  }
  return false;
}

bool IsSameSiteOrSubdomain(
    std::string_view current_url,
    std::string_view target_url,
    const std::vector<std::string>& page_allowed_domains,
    const std::vector<std::string>& global_allowed_domains) {
  const std::string cur_host = ExtractUrlHost(current_url);
  const std::string tgt_host = ExtractUrlHost(target_url);
  if (cur_host.empty() || tgt_host.empty()) {
    return true;
  }
  const std::string cur_dom = ExtractRegistrableDomain(cur_host);
  const std::string tgt_dom = ExtractRegistrableDomain(tgt_host);
  if (cur_dom.empty() || tgt_dom.empty() || cur_dom == tgt_dom) {
    return true;
  }
  return MatchesAllowedDomainList(page_allowed_domains, tgt_host, tgt_dom) ||
         MatchesAllowedDomainList(global_allowed_domains, tgt_host, tgt_dom);
}

bool IsSameSiteOrSubdomain(
    std::string_view current_url,
    std::string_view target_url,
    const std::vector<std::string>& extra_allowed_domains) {
  static const std::vector<std::string> kNoGlobalDomains;
  return IsSameSiteOrSubdomain(current_url, target_url, extra_allowed_domains,
                               kNoGlobalDomains);
}

std::string ExtractNavigationTargetFromCdp(std::string_view cdp_method,
                                           std::string_view cdp_params_json) {
  if (cdp_method == "Page.navigate") {
    return ExtractJsonStringField(cdp_params_json, "url");
  }
  if (cdp_method == "Runtime.evaluate" ||
      cdp_method == "Runtime.callFunctionOn") {
    std::string expr = ExtractJsonStringField(cdp_params_json, "expression");
    if (expr.empty()) {
      expr = ExtractJsonStringField(cdp_params_json, "functionDeclaration");
    }
    if (expr.empty()) {
      return "";
    }
    std::string decoded = DecodeJsonEscapes(expr);
    std::string lower = ToLowerTrimmed(decoded);
    std::string compact = NormalizePayloadForSensitiveCheck(decoded);
    bool has_nav_sink =
        compact.find("location.href") != std::string::npos ||
        compact.find("location.assign") != std::string::npos ||
        compact.find("location.replace") != std::string::npos ||
        compact.find("window.location") != std::string::npos ||
        compact.find("document.location") != std::string::npos ||
        compact.find("top.location") != std::string::npos ||
        compact.find("self.location") != std::string::npos ||
        compact.find("parent.location") != std::string::npos ||
        compact.find("globalthis.location") != std::string::npos ||
        compact.find("location=") != std::string::npos ||
        compact.find("window.open") != std::string::npos ||
        compact.find("http-equiv=refresh") != std::string::npos;
    if (!has_nav_sink) {
      return "";
    }
    // Search case-insensitively on lowercased decoded expression so
    // "HTTPS://EVIL.COM" or "//evil.com" cannot bypass detection.
    size_t pos = lower.find("https://");
    if (pos == std::string::npos) {
      pos = lower.find("http://");
    }
    if (pos == std::string::npos) {
      // Check quoted protocol-relative URLs like "//evil.com/path"
      for (const char* pat : {"\"//", "'//", "`//"}) {
        size_t qpos = lower.find(pat);
        if (qpos != std::string::npos) {
          pos = qpos + 1;
          break;
        }
      }
    }
    if (pos == std::string::npos) {
      return "";
    }
    size_t end = pos;
    while (end < lower.size()) {
      char c = lower[end];
      if (c == '\'' || c == '"' || c == '`' || c == ')' || c == ';' ||
          c == '<' || c == '>' ||
          std::isspace(static_cast<unsigned char>(c))) {
        break;
      }
      ++end;
    }
    return lower.substr(pos, end - pos);
  }
  return "";
}

}  // namespace agent_kernel::core
