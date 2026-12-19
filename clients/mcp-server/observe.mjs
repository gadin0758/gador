// Per-connection observations. Never retain page text, URLs or input values.
import { createHash, randomBytes } from "node:crypto";

const cache = new WeakMap();
const digest = (data) =>
  createHash("sha256").update(JSON.stringify(data)).digest("hex");
const token = () => randomBytes(9).toString("base64url");
const ttl = 60000;
export function reject(
  message = "Page changed or reference expired. Observe again.",
) {
  throw Object.assign(new Error(message), { code: "ERR_INVALID_PARAMS" });
}
function stateFor(client) {
  if (!cache.has(client)) {
    const state = { pages: new Map(), epoch: 0 };
    const reset = () => {
      state.pages.clear();
      state.epoch++;
    };
    client.on("close", reset);
    client.on("event", ({ event }) => {
      if (
        [
          "takeover.changed",
          "page.closed",
          "agent.leaseReleased",
          "space.loginCompleted",
        ].includes(event)
      )
        reset();
    });
    cache.set(client, state);
  }
  return cache.get(client);
}

export function publicSource(raw) {
  let url, path;
  try {
    url = new URL(raw);
    path = decodeURIComponent(url.pathname + "/" + url.hash);
  } catch {
    reject("Invalid page URL.");
  }
  if (
    !["https:", "http:"].includes(url.protocol) ||
    url.username ||
    url.password ||
    /^(accounts\.google\.com|oidc\.iam\.cfapi\.net|payments\.google\.com)$/.test(
      url.hostname.replace(/\.$/, ""),
    ) ||
    /(?:^|[\/#])(?:login|log-in|sign-?in|signin-oidc|servicelogin|interactivelogin|oauth2?|auth|sso|oidc|saml|authorize|password|checkout|payments?|wallet|callback|2fa|mfa)(?:[/?#]|$)/i.test(
      path,
    ) ||
    /[#?&](?:code|access_token|id_token|refresh_token|samlresponse)=/i.test(path) ||
    [...url.searchParams.keys()].some((k) =>
      /^(code|access_token|id_token|refresh_token|samlresponse)$/i.test(k),
    )
  ) {
    reject("Sensitive or unsupported page. Use human takeover.");
  }
  return url.origin + url.pathname;
}

export async function context(client, pageId, reference) {
  if (typeof pageId !== "string" || !pageId) reject("pageId required");
  const { pages } = await client.call("page.list", {});
  const page = pages.find((p) => p.pageId === pageId);
  if (!page) reject("Page unavailable.");
  publicSource(page.url);
  const { spaces } = await client.call("space.list", {});
  const space = spaces.find((s) => s.spaceId === page.spaceId);
  if (!space || space.controlState !== "AGENT_RUNNING")
    reject("Human control or unknown space.");
  const policy =
    space.writePolicy ??
    (await client.call("egress.get_policy", { pageId })).writePolicy;
  const { frameTree } = await client.sendCdp(pageId, "Page.getFrameTree", {});
  const frame = frameTree?.frame;
  if (!frame?.id || !frame.loaderId) reject();
  const address = frame.url + (frame.urlFragment || "");
  const source = publicSource(address);
  return {
    ...(reference ? reference(new URL(address), source) : {}),
    source,
    frameId: frame.id,
    policy,
    key: digest([
      page.spaceId,
      page.assignedAgentId,
      frame.id,
      frame.loaderId,
      frame.url,
      frame.urlFragment,
      policy,
    ]),
  };
}

function itemOf(el, index) {
  const tag = String(el.tag || "").toLowerCase();
  const label = String(
    (["a", "button"].includes(tag) && el.text) || el.ariaLabel || "",
  )
    .trim()
    .slice(0, 120);
  return { index, tag, label };
}
// Use the same top-level DOM order as BuildBuiltinSnapshotExpression.
// A matching tag at the center may belong to a different, overlapping control.
async function snapshotNodes(client, pageId) {
  const { root } = await client.sendCdp(pageId, "DOM.getDocument", { depth: 0 });
  if (!root?.nodeId) reject();
  const { nodeIds } = await client.sendCdp(pageId, "DOM.querySelectorAll", {
    nodeId: root.nodeId,
    selector: 'a,button,input,textarea,select,[role="button"],[role="link"]',
  });
  if (!Array.isArray(nodeIds)) reject();
  return nodeIds;
}

async function target(client, pageId, ctx, el, nodeId) {
  if (!nodeId) return;
  const { x, y, width, height } = el.rect || {};
  if (![x, y, width, height].every(Number.isFinite) || width < 2 || height < 2)
    return;
  const point = { x: Math.floor(x + width / 2), y: Math.floor(y + height / 2) };
  if (point.x < 0 || point.y < 0) return;
  const hit = await client.sendCdp(pageId, "DOM.getNodeForLocation", point);
  if (!hit?.backendNodeId || hit.frameId !== ctx.frameId) return;
  const { node } = await client.sendCdp(pageId, "DOM.describeNode", {
    nodeId,
    depth: 0,
  });
  if (
    !node ||
    node.backendNodeId !== hit.backendNodeId ||
    node.localName !== el.tag ||
    node.attributes?.some(
      (v, i) =>
        i % 2 === 0 && ["disabled", "inert", "aria-disabled"].includes(v),
    )
  )
    return;
  return {
    ...point,
    signature: digest([
      ctx.key,
      hit.backendNodeId,
      el.tag,
      el.text,
      el.ariaLabel,
      el.href,
      el.rect,
      node.attributes,
    ]),
  };
}

export async function observe(
  client,
  { pageId, since, interactiveOnly = false },
) {
  const state = stateFor(client),
    epoch = state.epoch;
  const ctx = await context(client, pageId);
  const previous = state.pages.get(pageId);
  const snap = await client.call("page.snapshot", {
    pageId,
    maxElements: 60,
    maxTextChars: 4000,
  });
  if (!snap.builtinReadOnly || publicSource(snap.url) !== ctx.source) reject();
  if (snap.elements.some((el) => el.type === "password"))
    reject("Sensitive form present.");
  const text = interactiveOnly
    ? ""
    : String(snap.textExcerpt || "").slice(0, 4000);
  const elements = [],
    refs = new Map(),
    hashes = [];
  let probes = 0, nodes;
  for (const [index, el] of snap.elements.slice(0, 60).entries()) {
    const item = itemOf(el, index);
    if (
      ctx.policy === "full" &&
      ["a", "button"].includes(item.tag) &&
      item.label &&
      ++probes <= 10
    ) {
      let hit;
      try {
        nodes ??= await snapshotNodes(client, pageId);
        hit = await target(client, pageId, ctx, el, nodes[index]);
      } catch (err) {
        // Chromium reports a miss for off-viewport points.
        if (
          !/No node found|given location|No node with given id/i.test(
            err.message,
          )
        )
          throw err;
      }
      if (hit) {
        const prior = previous?.refs.get(index);
        const now = Date.now();
        const reuse = prior?.signature === hit.signature && prior.expires > now;
        const ref = reuse ? prior.ref : token();
        const expires = reuse ? prior.expires : now + ttl;
        refs.set(index, { ...hit, ref, expires });
        item.ref = ref;
      }
    }
    elements.push(item);
    hashes.push(digest(item));
  }
  if (
    (await context(client, pageId)).key !== ctx.key ||
    state.epoch !== epoch ||
    state.pages.get(pageId) !== previous
  )
    reject();
  const now = Date.now(),
    snapshotId = token(),
    textHash = digest(text);
  const lines = text.split("\n");
  const lineHashes = lines.length <= 256 ? lines.map(digest) : null;
  const delta = Boolean(
    previous &&
    previous.id === since &&
    previous.key === ctx.key &&
    previous.expires > now &&
    previous.interactiveOnly === interactiveOnly,
  );
  const result = {
    pageId,
    snapshotId,
    kind: delta ? "delta" : "full",
    untrusted: true,
    elements: delta
      ? elements.filter((_, i) => previous.hashes[i] !== hashes[i])
      : elements,
  };
  if (delta)
    result.removed = previous.hashes.map((_, i) => i).slice(elements.length);
  if (!delta || previous.textHash !== textHash) {
    if (!interactiveOnly) result.text = text;
    if (delta && lineHashes && previous.lineHashes) {
      const old = previous.lineHashes;
      let start = 0,
        end = 0;
      const limit = Math.min(old.length, lineHashes.length);
      while (start < limit && old[start] === lineHashes[start]) start++;
      while (
        end < limit - start &&
        old.at(-1 - end) === lineHashes.at(-1 - end)
      )
        end++;
      const patch = {
        startLine: start,
        deleteCount: old.length - start - end,
        lines: lines.slice(start, lines.length - end),
      };
      if (JSON.stringify(patch).length < text.length) {
        delete result.text;
        result.textPatch = patch;
      }
    }
  }
  if (!delta) result.source = ctx.source;
  state.pages.delete(pageId);
  if (state.pages.size >= 32)
    state.pages.delete(state.pages.keys().next().value);
  state.pages.set(pageId, {
    id: snapshotId,
    key: ctx.key,
    expires: now + ttl,
    hashes,
    textHash,
    lineHashes,
    refs,
    interactiveOnly,
  });
  return result;
}

export async function resolveRef(client, args) {
  const { pageId, ref } = args;
  if (!ref || ["selector", "text", "x", "y"].some((k) => args[k] !== undefined))
    reject("Supply ref alone.");
  const state = stateFor(client),
    previous = state.pages.get(pageId);
  const match = previous && [...previous.refs].find(([, v]) => v.ref === ref);
  if (!match || match[1].expires <= Date.now()) reject();
  const [index, expected] = match;
  const ctx = await context(client, pageId);
  if (ctx.key !== previous.key || ctx.policy !== "full") reject();
  const snap = await client.call("page.snapshot", {
    pageId,
    maxElements: 60,
    maxTextChars: 200,
  });
  if (snap.elements.some((el) => el.type === "password"))
    reject("Sensitive form present.");
  const el = snap.elements[index];
  if (!el || !snap.builtinReadOnly || publicSource(snap.url) !== ctx.source)
    reject();
  const nodes = await snapshotNodes(client, pageId);
  const hit = await target(client, pageId, ctx, el, nodes[index]);
  if (
    hit?.signature !== expected.signature ||
    state.pages.get(pageId) !== previous ||
    expected.expires <= Date.now()
  )
    reject();
  return hit;
}
