import assert from "node:assert/strict";
import test from "node:test";
import { runInNewContext } from "node:vm";
import { hasSensitiveForm } from "../../clients/mcp-server/public-form.mjs";

const query = { type: "search", name: "q" };
const submit = { tag: "button", type: "submit" };
function field({ tag = "input", ...attrs } = {}) {
  return {
    localName: tag, type: attrs.type || (tag === "button" ? "submit" : "text"),
    getAttribute(name) {
      assert.notEqual(name, "value");
      return attrs[name] ?? null;
    },
    hasAttribute(name) { return Object.hasOwn(attrs, name); },
    get value() { throw Error("Never read form values"); },
  };
}
function form(attrs, ...controls) {
  return Object.assign(field({ tag: "form", ...attrs }), { elements: controls.map(field) });
}
function inspect(forms, extra = []) {
  const inputs = [...forms.flatMap(f => f.elements), ...extra.map(field)]
    .filter(el => el.localName === "input");
  const location = new URL("https://public.test/article");
  const document = {
    baseURI: location.href,
    querySelector: () => null,
    querySelectorAll(selector) {
      if (selector === "form") return forms;
      if (selector === "input") return inputs;
      throw Error("Unknown selector " + selector);
    },
  };
  return runInNewContext("(" + hasSensitiveForm.toString() + ")()", { document, location, URL });
}

test("a single ordinary site search does not require an ARIA role", () => {
  for (const page of [
    [],
    [form({}, { type: "search" })],
    [form({}, { name: "q" }, submit)],
    [form({ method: "GET", action: "/search" }, { name: "query" }, submit)],
    [form({ role: "search", action: "/" }, { name: "s" }, { type: "submit" })],
    [form({ action: "/docs/search/" }, { name: "keyword" })],
    [form({}, query), form({}, { type: "search" })],
  ]) assert.equal(inspect(page), false);
  assert.equal(inspect([], [{}]), false);
});

test("search decoration does not authorize unrelated forms or destinations", () => {
  for (const attrs of [
    { method: "post" }, { action: "/login" }, { action: "/account/search" },
    { action: "https://external.test/search" }, { action: "/payment" },
    { action: "/checkout" }, { action: "/custom-handler" },
    { action: "/search?token=private" }, { action: "/%6cogin" },
  ]) assert.equal(inspect([form({ role: "search", ...attrs }, query)]), true);
  for (const controls of [
    [], [{}], [{ name: "username" }], [{ name: "otp" }], [query, query],
    [query, { type: "hidden", name: "session" }], [query, { tag: "textarea" }],
    [query, { tag: "select" }], [query, { ...submit, formaction: "/login" }],
    [query, { ...submit, formmethod: "post" }],
  ]) assert.equal(inspect([form({}, ...controls)]), true);
  assert.equal(inspect([form({}, query), form({}, { name: "customer" })]), true);
});

test("sensitive fields are denied inside or outside a claimed search form", () => {
  for (const bad of [
    { type: "password" }, { type: "file" }, { type: "email" }, { type: "tel" },
    { name: "username" }, { name: "otp" }, { name: "verification_code" },
    { autocomplete: "section-auth one-time-code" }, { autocomplete: "section-blue cc-number" },
    { autocomplete: "username" }, { type: "search", name: "account" },
    { type: "text", placeholder: "验证码" },
  ]) {
    assert.equal(inspect([form({role: "search"}, bad)]), true, JSON.stringify(bad));
    assert.equal(inspect([form({}, query)], [bad]), true, JSON.stringify(bad));
  }
});

test("the serialized guard is independent of Node and avoids credential operations", () => {
  const js = hasSensitiveForm.toString().replace(/[\s"'`]/g, "").toLowerCase();
  assert.doesNotMatch(js, /type=password|current-password|new-password|cc-(number|csc|exp|name)|navigator\.credentials|paymentrequest|creditcard|card_number|cardnumber/);
  assert.doesNotMatch(js, /\.value\b|\.submit\(|\.click\(|\.focus\(|\.innerhtml\b|\.textcontent\b/);
});
