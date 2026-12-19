// Passed by source to Runtime.evaluate. Keep this self-contained and read only
// control metadata. Never inspect what a user has entered in a search box.
export function hasSensitiveForm() {
  const attr = (el, key) => (el.getAttribute(key) || "").trim().toLowerCase();
  const privateHint = el => {
    const hints = ["name", "id", "aria-label", "placeholder"].map(k => attr(el, k)).join(" ");
    return /account|user[-_ ]?name|login|sign[-_ ]?in|password|passcode|payment|checkout|billing|card|cvv|cvc|captcha|otp|one[-_ ]?time|verification|security[-_ ]?code|2fa|mfa|token|session|邮箱|手机|账户|账号|登录|注册|密码|验证码|支付|银行卡/i.test(hints);
  };

  if (document.querySelector('textarea,[contenteditable]:not([contenteditable="false" i])'))
    return true;
  for (const input of document.querySelectorAll("input")) {
    if (!["search", "text", "button", "submit", "hidden", "reset", "radio", "checkbox", "range"].includes(input.type) ||
        !["", "off", "on", "search"].includes(attr(input, "autocomplete")) ||
        privateHint(input)) return true;
  }

  for (const form of document.querySelectorAll("form")) {
    if (!["", "get"].includes(attr(form, "method")) ||
        !["", "search"].includes(attr(form, "role")) || privateHint(form)) return true;
    const action = attr(form, "action");
    let searchAction = false;
    if (action) {
      try {
        const url = new URL(form.getAttribute("action"), document.baseURI);
        if (url.origin !== location.origin || url.username || url.password ||
            url.search || url.hash) return true;
        const route = decodeURIComponent(url.pathname);
        searchAction = /^\/(?:[a-z]{2}(?:-[a-z]{2})?\/)?(?:(?:docs|site|blog|wiki)\/)?(?:search|find|s|special:search)\/?$/i.test(route);
        if (!searchAction && route !== "/") return true;
      } catch { return true; }
    }

    // form.elements includes controls associated via form="..." outside the
    // form's subtree. Require exactly one query and no hidden or extra inputs.
    let queries = 0;
    for (const el of form.elements) {
      if (el.hasAttribute("formaction") || el.hasAttribute("formmethod") ||
          privateHint(el)) return true;
      if (["button", "input"].includes(el.localName) &&
          ["submit", "reset", "button"].includes(el.type)) continue;
      if (el.localName !== "input" || !["text", "search"].includes(el.type) ||
          !["", "text", "search"].includes(attr(el, "type"))) return true;
      const name = attr(el, "name").replace(/[-_]/g, "");
      const queryName = /^(?:q|s|wd|query|keywords?|keys|search|sitesearch|searchterm|searchquery|searchtext|querytext)$/.test(name);
      if (name ? !queryName : el.type !== "search" && !searchAction &&
          attr(form, "role") !== "search" && attr(el, "role") !== "searchbox") return true;
      queries++;
    }
    if (queries !== 1) return true;
  }
  return false;
}
