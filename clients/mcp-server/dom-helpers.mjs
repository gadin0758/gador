// DOM helpers shared by browser_snapshot / browser_type / browser_click.
//
// Every builder serializes a self-contained pure function into a
// Runtime.evaluate expression, so the exact same JS logic runs inside the page:
//
//   (${fn.toString()})(${JSON.stringify(opts)})
//
// The serialized functions below must stay self-contained (no outer-scope
// references, no outer-scope constants) and must never contain any of the
// strings blocked by the kernel's NormalizePayloadForSensitiveCheck()
// (kernel/core/security_guard.cc), which strips whitespace, quotes and
// backticks and then lowercases the whole CDP payload:
//   "type=password", "current-password", "new-password", "cc-number",
//   "cc-csc", "cc-exp", "cc-name", "navigator.credentials", "paymentrequest",
//   "creditcard", "card_number", "cardnumber".
// Comparing a variable (t === "password") is safe, while an attribute selector
// such as [type="password"] normalizes to "type=password" and is FORBIDDEN.
// They must also avoid literal http(s) URLs and quote+double-slash sequences,
// because ExtractNavigationTargetFromCdp() treats those as navigation targets
// as soon as a location sink (location.href) is present in the expression.

export const FRAME_SELECTOR_DELIMITER = " >>> ";

// `helpers` are extra self-contained pure functions passed as trailing
// arguments to the serialized page-side function, so shared logic (e.g.
// element semantics extraction) is not duplicated across builders.
function serialize(fn, opts, helpers = []) {
  const extra = helpers.map((helper) => `(${helper.toString()})`).join(", ");
  return `(${fn.toString()})(${JSON.stringify(opts)}${extra ? `, ${extra}` : ""})`;
}

// Page-side element semantics extractor (shared by browser_click locate/probe
// and browser_press_key Enter guard). It only READS labels/attributes and
// never reads password values. Returns the target element's (or its nearest
// button / a / [role=button] ancestor's) visible text plus aria-label, the
// nearest owning form action, and the nearest link target.
function semanticsOfElement(el) {
  const empty = { elementText: "", ariaLabel: "", formAction: "", href: "" };
  if (!el) return empty;

  const readAttr = (node, name) => {
    try {
      if (node && typeof node.getAttribute === "function") {
        const value = node.getAttribute(name);
        return value === null || value === undefined ? "" : String(value);
      }
    } catch (err) {}
    return "";
  };
  const tagOf = (node) =>
    node && node.tagName ? String(node.tagName).toLowerCase() : "";
  const isInteractive = (node) => {
    const tag = tagOf(node);
    if (tag === "button" || tag === "a") return true;
    return readAttr(node, "role").toLowerCase() === "button";
  };
  const squeeze = (raw) =>
    String(raw || "")
      .replace(/\s+/g, " ")
      .trim()
      .slice(0, 200);
  const textOf = (node) => {
    try {
      const tag = tagOf(node);
      const t = readAttr(node, "type").toLowerCase();
      if (t === "password") return "";
      if (tag === "input") {
        if (t === "submit" || t === "button" || t === "reset") {
          return squeeze(node.value);
        }
        return squeeze(readAttr(node, "placeholder") || readAttr(node, "name"));
      }
      if (tag === "textarea" || tag === "select") {
        return squeeze(readAttr(node, "placeholder") || readAttr(node, "name"));
      }
      return squeeze(node.innerText || node.textContent || "");
    } catch (err) {
      return "";
    }
  };

  let form = null;
  let action = null;
  let cur = el;
  let depth = 0;
  while (cur && depth < 16) {
    const tag = tagOf(cur);
    if (!form && tag === "form") form = cur;
    if (!action && isInteractive(cur)) action = cur;
    if (form && action) break;
    cur = cur.parentElement || null;
    depth += 1;
  }

  const labelNode = action || el;
  let formAction = "";
  if (form) {
    try {
      formAction = String(form.action || readAttr(form, "action") || "");
    } catch (err) {
      formAction = readAttr(form, "action");
    }
  }
  let href = "";
  if (action && tagOf(action) === "a") {
    try {
      const rawHref = action.href;
      if (typeof rawHref === "string") {
        href = rawHref;
      } else if (rawHref && typeof rawHref.baseVal === "string") {
        href = rawHref.baseVal;
      } else {
        href = readAttr(action, "href");
      }
    } catch (err) {
      href = readAttr(action, "href");
    }
  }

  return {
    elementText: textOf(labelNode),
    ariaLabel: readAttr(labelNode, "aria-label") || readAttr(el, "aria-label"),
    formAction,
    href,
  };
}

// Page-side snapshot walker: top-level document plus same-origin iframes
// (up to maxFrameDepth), with viewport offsets accumulated per frame hop.
function snapshotPage(opts) {
  const maxTextChars = Number(opts && opts.maxTextChars) || 4000;
  const maxElements = Number(opts && opts.maxElements) || 60;
  const maxFrameDepth = Number(opts && opts.maxFrameDepth) || 4;
  const DELIM = String((opts && opts.delimiter) || " >>> ");

  const CANDIDATE_SELECTOR =
    'a[href],button,input,textarea,select,[role="button"],[role="link"],[role="textbox"],[contenteditable]:not([contenteditable="false"])';

  const visited = new WeakSet();
  const elements = [];

  const attr = (el, name) => {
    try {
      if (el && typeof el.getAttribute === "function") {
        const value = el.getAttribute(name);
        return value === null || value === undefined ? null : String(value);
      }
    } catch (err) {
      return null;
    }
    return null;
  };

  const rectLeft = (r) => {
    if (!r) return 0;
    if (typeof r.left === "number") return r.left;
    if (typeof r.x === "number") return r.x;
    return 0;
  };
  const rectTop = (r) => {
    if (!r) return 0;
    if (typeof r.top === "number") return r.top;
    if (typeof r.y === "number") return r.y;
    return 0;
  };
  const rectWidth = (r) => (r && typeof r.width === "number" ? r.width : 0);
  const rectHeight = (r) => (r && typeof r.height === "number" ? r.height : 0);

  const escapeIdent = (value) => {
    if (typeof CSS !== "undefined" && CSS && typeof CSS.escape === "function") {
      return CSS.escape(value);
    }
    return String(value).replace(/[^a-zA-Z0-9_-]/g, (ch) => "\\" + ch);
  };

  const isUnique = (doc, selector) => {
    try {
      return doc.querySelectorAll(selector).length === 1;
    } catch (err) {
      return false;
    }
  };

  const cssPath = (el, doc) => {
    if (el === doc.body) return "body";
    const tag = el.tagName ? String(el.tagName).toLowerCase() : "div";
    const id = attr(el, "id");
    if (id) {
      const idSelector = "#" + escapeIdent(id);
      if (isUnique(doc, idSelector)) return idSelector;
    }
    const name = attr(el, "name");
    if (name) {
      const nameSelector =
        tag + "[name=" + JSON.stringify(name).replace(/>/g, "\\>") + "]";
      if (isUnique(doc, nameSelector)) return nameSelector;
    }
    const parts = [];
    let cur = el;
    while (cur && parts.length < 32) {
      if (cur === doc.body) {
        parts.unshift("body");
        break;
      }
      if (typeof cur.nodeType === "number" && cur.nodeType !== 1) break;
      const curId = attr(cur, "id");
      if (curId) {
        const curIdSelector = "#" + escapeIdent(curId);
        if (isUnique(doc, curIdSelector)) {
          parts.unshift(curIdSelector);
          break;
        }
      }
      let segment = cur.tagName ? String(cur.tagName).toLowerCase() : "div";
      const parent = cur.parentElement || null;
      if (parent) {
        const children = parent.children || [];
        let index = 0;
        let total = 0;
        for (let i = 0; i < children.length; i++) {
          const child = children[i];
          if (child && child.tagName === cur.tagName) {
            total += 1;
            if (child === cur) index = total;
          }
        }
        if (total > 1) segment += ":nth-of-type(" + index + ")";
      }
      parts.unshift(segment);
      cur = parent;
    }
    let start = Math.max(0, parts.length - 8);
    let selector = parts.slice(start).join(" > ");
    while (start > 0 && !isUnique(doc, selector)) {
      start -= 1;
      selector = parts.slice(start).join(" > ");
    }
    return selector;
  };

  const collect = (doc, offsetX, offsetY, frameSelectors, depth, hostRect) => {
    if (!doc || visited.has(doc)) return;
    visited.add(doc);
    if (elements.length >= maxElements) return;

    const view =
      doc.defaultView || (typeof window !== "undefined" ? window : null);
    const designModeOn = String(doc.designMode || "").toLowerCase() === "on";
    const body = doc.body || null;
    const bodyEditable = Boolean(
      body && (designModeOn || body.isContentEditable)
    );

    const seen = new Set();
    const nodes = [];
    let candidates = [];
    try {
      candidates = [...doc.querySelectorAll(CANDIDATE_SELECTOR)];
    } catch (err) {
      candidates = [];
    }
    for (const el of candidates) {
      if (el && !seen.has(el)) {
        seen.add(el);
        nodes.push(el);
      }
    }
    if (bodyEditable && body && !seen.has(body)) {
      seen.add(body);
      nodes.unshift(body);
    }

    for (const el of nodes) {
      if (elements.length >= maxElements) break;
      const tag = el.tagName ? String(el.tagName).toLowerCase() : "div";
      const isFormControl =
        tag === "input" || tag === "textarea" || tag === "select";
      const editableAttr = attr(el, "contenteditable");
      const attrEditable =
        editableAttr !== null && editableAttr.toLowerCase() !== "false";
      const isEditableNode =
        !isFormControl &&
        (attrEditable ||
          Boolean(el.isContentEditable) ||
          (el === body && bodyEditable));

      /* Nested editor children would spam the snapshot; only the editing root matters. */
      if (isEditableNode && el !== body) {
        const parent = el.parentElement || null;
        if (parent && parent.isContentEditable) continue;
      }

      let style = null;
      try {
        if (view && typeof view.getComputedStyle === "function") {
          style = view.getComputedStyle(el);
        }
      } catch (err) {
        style = null;
      }
      if (
        style &&
        (style.display === "none" || style.visibility === "hidden")
      ) {
        continue;
      }

      let rect = null;
      try {
        rect =
          typeof el.getBoundingClientRect === "function"
            ? el.getBoundingClientRect()
            : null;
      } catch (err) {
        rect = null;
      }
      if (!rect) continue;

      let x = offsetX + rectLeft(rect);
      let y = offsetY + rectTop(rect);
      let w = rectWidth(rect);
      let h = rectHeight(rect);
      if (!(w > 0) || !(h > 0)) {
        /* Empty editor body (e.g. UEditor) still owns the visible host iframe area. */
        if (
          el === body &&
          bodyEditable &&
          hostRect &&
          hostRect.w > 0 &&
          hostRect.h > 0
        ) {
          x = hostRect.x;
          y = hostRect.y;
          w = hostRect.w;
          h = hostRect.h;
        } else {
          continue;
        }
      }

      const t = (attr(el, "type") || "").toLowerCase();
      const meta =
        (attr(el, "autocomplete") || "") + " " + (attr(el, "name") || "");
      const sensitive =
        t === "password" || /password|cc-|card|cvv|cvc/i.test(meta);
      const label = attr(el, "aria-label") || attr(el, "placeholder") || "";
      let text = "";
      // The value of a text field is user data, not a fallback label.
      const buttonInput = tag === "input" && ["button", "reset", "submit"].includes(t);
      if (sensitive || (isFormControl && !buttonInput)) {
        text = label.trim().slice(0, 100);
      } else {
        let raw = "";
        try {
          raw = el.innerText || label || el.value || "";
        } catch (err) {
          raw = label;
        }
        text = String(raw).trim().slice(0, 100);
      }

      const localSelector = cssPath(el, doc);
      elements.push({
        ref: "e" + (elements.length + 1),
        tag,
        type: isEditableNode ? "contenteditable" : t || undefined,
        editable: isEditableNode ? true : undefined,
        frame: frameSelectors.length > 0 ? frameSelectors.join(DELIM) : undefined,
        sensitive,
        text,
        href:
          tag === "a"
            ? typeof el.href === "string"
              ? el.href
              : el.href && typeof el.href.baseVal === "string"
                ? el.href.baseVal
                : attr(el, "href") || undefined
            : undefined,
        selector: frameSelectors.concat(localSelector).join(DELIM),
        rect: {
          x: Math.round(x),
          y: Math.round(y),
          w: Math.round(w),
          h: Math.round(h),
        },
      });
    }

    if (depth >= maxFrameDepth) return;
    let frames = [];
    try {
      frames = [...doc.querySelectorAll("iframe,frame")];
    } catch (err) {
      frames = [];
    }
    for (const frame of frames) {
      if (elements.length >= maxElements) break;
      let frameStyle = null;
      try {
        if (view && typeof view.getComputedStyle === "function") {
          frameStyle = view.getComputedStyle(frame);
        }
      } catch (err) {
        frameStyle = null;
      }
      if (
        frameStyle &&
        (frameStyle.display === "none" || frameStyle.visibility === "hidden")
      ) {
        continue;
      }
      let frameRect = null;
      try {
        frameRect =
          typeof frame.getBoundingClientRect === "function"
            ? frame.getBoundingClientRect()
            : null;
      } catch (err) {
        frameRect = null;
      }
      const fw = rectWidth(frameRect);
      const fh = rectHeight(frameRect);
      if (!(fw > 0) || !(fh > 0)) continue;
      let childDoc = null;
      try {
        childDoc = frame.contentDocument;
      } catch (err) {
        childDoc = null;
      }
      if (!childDoc) continue;
      const childX = offsetX + rectLeft(frameRect) + (frame.clientLeft || 0);
      const childY = offsetY + rectTop(frameRect) + (frame.clientTop || 0);
      collect(
        childDoc,
        childX,
        childY,
        frameSelectors.concat(cssPath(frame, doc)),
        depth + 1,
        { x: childX, y: childY, w: fw, h: fh }
      );
    }
  };

  collect(document, 0, 0, [], 0, null);
  const bodyText =
    document.body && document.body.innerText ? document.body.innerText : "";
  const text = String(bodyText)
    .replace(/\s+/g, " ")
    .trim()
    .slice(0, maxTextChars);
  const pageUrl =
    (typeof location !== "undefined" && location && location.href) || "";
  return JSON.stringify({
    title: document.title,
    url: pageUrl,
    text,
    elements,
  });
}

// Page-side frame-piercing action used by browser_type (mode "focus") and
// browser_click (mode "locate"). Selector segments are split on the frame
// delimiter and resolved hop by hop through same-origin iframes.
function runFrameAction(opts, semanticsOfElement) {
  const mode = opts && opts.mode === "locate" ? "locate" : "focus";
  const maxFrameDepth = Number(opts && opts.maxFrameDepth) || 4;
  const shouldClear = Boolean(opts && opts.clear);
  const rawSelector = String((opts && opts.selector) || "");
  const query = String((opts && opts.text) || "").toLowerCase();
  const splitFrameSelector = (sel) => {
    const out = [];
    let buf = "";
    let quote = "";
    let escaped = false;
    for (let i = 0; i < sel.length; i += 1) {
      const ch = sel[i];
      if (escaped) {
        buf += ch;
        escaped = false;
        continue;
      }
      if (ch === "\\") {
        buf += ch;
        escaped = true;
        continue;
      }
      if (quote) {
        buf += ch;
        if (ch === quote) quote = "";
        continue;
      }
      if (ch === '"' || ch === "'") {
        quote = ch;
        buf += ch;
        continue;
      }
      if (ch === ">" && sel[i + 1] === ">" && sel[i + 2] === ">") {
        const trimmed = buf.trim();
        if (trimmed) out.push(trimmed);
        buf = "";
        i += 2;
        continue;
      }
      buf += ch;
    }
    const tail = buf.trim();
    if (tail) out.push(tail);
    return out;
  };
  const parts = splitFrameSelector(rawSelector);
  const TEXT_SELECTOR = 'a,button,[role="button"],input[type="submit"]';

  const fail = (reason) => JSON.stringify({ ok: false, reason });

  const rectLeft = (r) => {
    if (!r) return 0;
    if (typeof r.left === "number") return r.left;
    if (typeof r.x === "number") return r.x;
    return 0;
  };
  const rectTop = (r) => {
    if (!r) return 0;
    if (typeof r.top === "number") return r.top;
    if (typeof r.y === "number") return r.y;
    return 0;
  };
  const rectWidth = (r) => (r && typeof r.width === "number" ? r.width : 0);
  const rectHeight = (r) => (r && typeof r.height === "number" ? r.height : 0);

  const isFrameElement = (el) => {
    const tag = el && el.tagName ? String(el.tagName).toLowerCase() : "";
    return tag === "iframe" || tag === "frame";
  };

  const scrollIntoView = (el) => {
    try {
      if (el && typeof el.scrollIntoView === "function") {
        el.scrollIntoView({ block: "center", inline: "center" });
      }
    } catch (err) {}
  };

  const isVisibleFrame = (frame, doc) => {
    try {
      const view =
        doc.defaultView || (typeof window !== "undefined" ? window : null);
      if (view && typeof view.getComputedStyle === "function") {
        const style = view.getComputedStyle(frame);
        if (
          style &&
          (style.display === "none" || style.visibility === "hidden")
        ) {
          return false;
        }
      }
    } catch (err) {}
    let rect = null;
    try {
      rect =
        typeof frame.getBoundingClientRect === "function"
          ? frame.getBoundingClientRect()
          : null;
    } catch (err) {
      rect = null;
    }
    return rectWidth(rect) > 0 && rectHeight(rect) > 0;
  };

  const matchText = (doc) => {
    let nodes = [];
    try {
      nodes = [...doc.querySelectorAll(TEXT_SELECTOR)];
    } catch (err) {
      nodes = [];
    }
    return nodes.find((node) => {
      if (!isVisibleFrame(node, doc)) return false;
      let raw = "";
      try {
        raw =
          node.innerText ||
          node.value ||
          (typeof node.getAttribute === "function"
            ? node.getAttribute("aria-label")
            : "") ||
          "";
      } catch (err) {
        raw = "";
      }
      return String(raw).toLowerCase().includes(query);
    });
  };

  const visited = new WeakSet();
  const findByText = (doc, depth, hosts) => {
    if (!doc || visited.has(doc)) return null;
    visited.add(doc);
    const direct = matchText(doc);
    if (direct) return { el: direct, hosts, doc };
    if (depth >= maxFrameDepth) return null;
    let frames = [];
    try {
      frames = [...doc.querySelectorAll("iframe,frame")];
    } catch (err) {
      frames = [];
    }
    for (const frame of frames) {
      if (!isVisibleFrame(frame, doc)) continue;
      let childDoc = null;
      try {
        childDoc = frame.contentDocument;
      } catch (err) {
        childDoc = null;
      }
      if (!childDoc) continue;
      const found = findByText(childDoc, depth + 1, hosts.concat(frame));
      if (found) return found;
    }
    return null;
  };

  let doc = document;
  let hosts = [];
  let el = null;

  if (parts.length > 0) {
    for (let i = 0; i < parts.length - 1; i++) {
      let host = null;
      try {
        host = doc.querySelector(parts[i]);
      } catch (err) {
        host = null;
      }
      if (!host || !isFrameElement(host)) return fail("not_found");
      let childDoc = null;
      try {
        childDoc = host.contentDocument;
      } catch (err) {
        childDoc = null;
      }
      if (!childDoc) return fail("cross_origin_iframe");
      hosts.push(host);
      doc = childDoc;
    }
    try {
      el = doc.querySelector(parts[parts.length - 1]);
    } catch (err) {
      el = null;
    }
    if (!el) return fail("not_found");
  } else if (mode === "locate" && query) {
    const found = findByText(document, 0, []);
    if (!found) return fail("not_found");
    el = found.el;
    hosts = found.hosts;
    doc = found.doc;
  } else {
    return fail("not_found");
  }

  for (const host of hosts) scrollIntoView(host);
  scrollIntoView(el);

  if (mode === "focus") {
    const ownerDoc = el.ownerDocument || doc;
    try {
      const frameView = ownerDoc && ownerDoc.defaultView;
      if (frameView && typeof frameView.focus === "function") frameView.focus();
    } catch (err) {}
    try {
      if (typeof el.focus === "function") el.focus();
    } catch (err) {}

    const tag = el.tagName ? String(el.tagName).toLowerCase() : "";
    const isFormControl =
      tag === "input" || tag === "textarea" || tag === "select";
    const designModeOn =
      String((ownerDoc && ownerDoc.designMode) || "").toLowerCase() === "on";
    const isEditable =
      !isFormControl && Boolean(el.isContentEditable || designModeOn);

    const view =
      (ownerDoc && ownerDoc.defaultView) ||
      (typeof window !== "undefined" ? window : null);
    const EventCtor =
      (view && view.Event) || (typeof Event !== "undefined" ? Event : null);
    const dispatchInput = () => {
      try {
        if (EventCtor && typeof el.dispatchEvent === "function") {
          el.dispatchEvent(new EventCtor("input", { bubbles: true }));
        }
      } catch (err) {}
    };

    if (isEditable) {
      let selection = null;
      try {
        if (ownerDoc && typeof ownerDoc.getSelection === "function") {
          selection = ownerDoc.getSelection();
        }
      } catch (err) {
        selection = null;
      }
      const makeRange = () => {
        if (!ownerDoc || typeof ownerDoc.createRange !== "function") return null;
        try {
          return ownerDoc.createRange();
        } catch (err) {
          return null;
        }
      };
      if (shouldClear) {
        let deletedViaCmd = false;
        try {
          const range = makeRange();
          if (range && selection) {
            range.selectNodeContents(el);
            selection.removeAllRanges();
            selection.addRange(range);
            if (typeof ownerDoc.execCommand === "function") {
              deletedViaCmd = Boolean(ownerDoc.execCommand("delete", false));
            }
          }
        } catch (err) {}
        let fellBack = false;
        const remainingVisible =
          typeof el.innerText === "string"
            ? el.innerText
            : el.textContent || "";
        if (remainingVisible.replace(/[\u200b\r\n]/g, "").length > 0) {
          try {
            el.innerHTML = "";
            fellBack = true;
          } catch (err) {}
        }
        if (!deletedViaCmd || fellBack) {
          dispatchInput();
        }
      }
      try {
        const range = makeRange();
        if (range && selection) {
          range.selectNodeContents(el);
          range.collapse(false);
          selection.removeAllRanges();
          selection.addRange(range);
        }
      } catch (err) {}
    } else if (shouldClear && "value" in el) {
      const inputType = String(el.type || "").toLowerCase();
      let inputMeta = "";
      try {
        inputMeta =
          (el.getAttribute ? el.getAttribute("autocomplete") || "" : "") +
          " " +
          (el.getAttribute ? el.getAttribute("name") || "" : "");
      } catch (err) {
        inputMeta = "";
      }
      const isSensitiveInput =
        inputType === "password" || /password|cc-|card|cvv|cvc/i.test(inputMeta);
      if (!isSensitiveInput) {
      try {
        const proto =
          tag === "textarea"
            ? view && view.HTMLTextAreaElement && view.HTMLTextAreaElement.prototype
            : tag === "input"
              ? view && view.HTMLInputElement && view.HTMLInputElement.prototype
              : null;
        const desc = proto && Object.getOwnPropertyDescriptor(proto, "value");
        if (desc && typeof desc.set === "function") {
          desc.set.call(el, "");
        } else {
          el.value = "";
        }
      } catch (err) {
        try {
          el.value = "";
        } catch (err2) {}
      }
      dispatchInput();
      }
    }
    return JSON.stringify({ ok: true });
  }

  let offsetX = 0;
  let offsetY = 0;
  let lastHostRect = null;
  for (const host of hosts) {
    let hostRect = null;
    try {
      hostRect =
        typeof host.getBoundingClientRect === "function"
          ? host.getBoundingClientRect()
          : null;
    } catch (err) {
      hostRect = null;
    }
    offsetX += rectLeft(hostRect) + (host.clientLeft || 0);
    offsetY += rectTop(hostRect) + (host.clientTop || 0);
    lastHostRect = hostRect;
  }
  let rect = null;
  try {
    rect =
      typeof el.getBoundingClientRect === "function"
        ? el.getBoundingClientRect()
        : null;
  } catch (err) {
    rect = null;
  }
  if (!rect) return fail("not_found");
  let w = rectWidth(rect);
  let h = rectHeight(rect);
  const semantics =
    typeof semanticsOfElement === "function"
      ? semanticsOfElement(el)
      : { elementText: "", ariaLabel: "", formAction: "", href: "" };
  if (
    el === doc.body &&
    (w <= 0 || h <= 0) &&
    lastHostRect &&
    rectWidth(lastHostRect) > 0 &&
    rectHeight(lastHostRect) > 0
  ) {
    return JSON.stringify({
      ok: true,
      x: offsetX + rectWidth(lastHostRect) / 2,
      y: offsetY + rectHeight(lastHostRect) / 2,
      ...semantics,
    });
  }
  if (!(w > 0) || !(h > 0)) {
    return fail("not_found");
  }
  return JSON.stringify({
    ok: true,
    x: offsetX + rectLeft(rect) + w / 2,
    y: offsetY + rectTop(rect) + h / 2,
    ...semantics,
  });
}

// Page-side read-only probe for (x, y) viewport coordinates: resolves the
// topmost element (descending into same-origin iframes) and returns its
// interaction semantics. Used by browser_click before dispatching the click.
function elementSemanticsAtPoint(opts, semanticsOfElement) {
  const empty = {
    ok: false,
    elementText: "",
    ariaLabel: "",
    formAction: "",
    href: "",
  };
  const x = Number(opts && opts.x);
  const y = Number(opts && opts.y);
  if (!isFinite(x) || !isFinite(y)) return JSON.stringify(empty);

  let doc = document;
  let offsetX = 0;
  let offsetY = 0;
  let el = null;
  for (let depth = 0; depth < 4; depth++) {
    el = null;
    try {
      el = doc.elementFromPoint(x - offsetX, y - offsetY);
    } catch (err) {
      el = null;
    }
    if (!el) return JSON.stringify(empty);
    const tag = el.tagName ? String(el.tagName).toLowerCase() : "";
    if (tag !== "iframe" && tag !== "frame") break;
    let childDoc = null;
    try {
      childDoc = el.contentDocument;
    } catch (err) {
      childDoc = null;
    }
    if (!childDoc) return JSON.stringify(empty);
    let frameRect = null;
    try {
      frameRect =
        typeof el.getBoundingClientRect === "function"
          ? el.getBoundingClientRect()
          : null;
    } catch (err) {
      frameRect = null;
    }
    const left = frameRect
      ? typeof frameRect.left === "number"
        ? frameRect.left
        : frameRect.x || 0
      : 0;
    const top = frameRect
      ? typeof frameRect.top === "number"
        ? frameRect.top
        : frameRect.y || 0
      : 0;
    offsetX += left + (el.clientLeft || 0);
    offsetY += top + (el.clientTop || 0);
    doc = childDoc;
    el = null;
  }
  if (!el) return JSON.stringify(empty);
  const semantics =
    typeof semanticsOfElement === "function"
      ? semanticsOfElement(el)
      : { elementText: "", ariaLabel: "", formAction: "", href: "" };
  return JSON.stringify({ ok: true, ...semantics });
}

// Page-side read-only probe for the currently focused element (descending
// into focused same-origin iframes) and its owning form. Used by
// browser_press_key before sending Enter.
function activeFormSemantics(opts, semanticsOfElement) {
  const empty = {
    ok: false,
    elementText: "",
    ariaLabel: "",
    formAction: "",
    href: "",
  };
  try {
    let doc = document;
    let el = doc.activeElement || null;
    let depth = 0;
    while (el && depth < 4) {
      const tag = el.tagName ? String(el.tagName).toLowerCase() : "";
      if (tag !== "iframe" && tag !== "frame") break;
      let childDoc = null;
      try {
        childDoc = el.contentDocument;
      } catch (err) {
        childDoc = null;
      }
      if (!childDoc) {
        el = null;
        break;
      }
      doc = childDoc;
      el = childDoc.activeElement || null;
      depth += 1;
    }
    if (!el || el === doc.body || el === doc.documentElement) {
      return JSON.stringify(empty);
    }
    const semantics =
      typeof semanticsOfElement === "function"
        ? semanticsOfElement(el)
        : { elementText: "", ariaLabel: "", formAction: "", href: "" };
    if (
      !semantics.elementText &&
      !semantics.ariaLabel &&
      !semantics.formAction &&
      !semantics.href
    ) {
      return JSON.stringify(empty);
    }
    return JSON.stringify({ ok: true, ...semantics });
  } catch (err) {
    return JSON.stringify(empty);
  }
}

export function buildSnapshotExpression({
  maxTextChars,
  maxElements,
  maxFrameDepth = 4,
} = {}) {
  return serialize(snapshotPage, {
    maxTextChars: Number(maxTextChars) || 4000,
    maxElements: Number(maxElements) || 60,
    maxFrameDepth: Number(maxFrameDepth) || 4,
    delimiter: FRAME_SELECTOR_DELIMITER,
  });
}

export function buildTypeFocusExpression({ selector, clear = false } = {}) {
  return serialize(runFrameAction, {
    mode: "focus",
    selector: String(selector || ""),
    clear: Boolean(clear),
  });
}

export function buildClickLocateExpression({
  selector,
  text,
  maxFrameDepth = 4,
} = {}) {
  return serialize(
    runFrameAction,
    {
      mode: "locate",
      selector: selector ? String(selector) : "",
      text: text ? String(text) : "",
      maxFrameDepth: Number(maxFrameDepth) || 4,
    },
    [semanticsOfElement]
  );
}

// Lightweight read-only probes for the interaction guard.
export function buildElementSemanticsAtPointExpression(x, y) {
  return serialize(
    elementSemanticsAtPoint,
    { x: Number(x), y: Number(y) },
    [semanticsOfElement]
  );
}

export function buildActiveFormSemanticsExpression() {
  return serialize(activeFormSemantics, {}, [semanticsOfElement]);
}
