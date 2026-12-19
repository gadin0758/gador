import { context, publicSource, reject } from "./observe.mjs";

// Derive the citation from the same verified frame as the inspection key.
// Never carry over arbitrary parameters, fragments or ambiguous document IDs.
function articleReference(url, source) {
  const ids = [...url.searchParams].filter(([name]) =>
    /^(?:id|(?:article|post|doc|document|news|report|notice)_?id|p)$/i.test(name));
  let articleSource = source;
  if (ids.length === 1) {
    const [name, value] = ids[0];
    if (/^(?:\d{1,18}|[a-z]{1,12}[-_]\d{1,12})$/i.test(value) &&
        !/^(?:token|auth|session|secret|password|user|account|key|otp)[-_]/i.test(value))
      articleSource += "?" + name + "=" + value;
  }
  return { articleSource, sourceSimplified: articleSource !== url.href };
}

// Require the kernel to verify the current connection, not just a page name.
// The new inspection tools never promote, navigate or bypass a write policy.
export async function beginInspection(client, pageId) {
  const ctx = await context(client, pageId, articleReference);
  if (ctx.policy !== "full") reject("Full page permission is required.");
  const { pages } = await client.call("page.list", {});
  const page = pages.find(p => p.pageId === pageId);
  if (!page?.assignedAgentId || publicSource(page.url) !== ctx.source)
    reject("An assigned page is required.");
  let host, route;
  try {
    const url = new URL(page.url);
    host = url.hostname;
    route = decodeURIComponent(url.pathname + "/" + url.hash);
  } catch { reject("Invalid page address."); }
  if (/^(?:admin|account|accounts|console|dash|dashboard|mail|webmail)\./i.test(host) ||
      /(?:^|[/#])(?:admin|account|accounts|billing|console|dashboard|inbox|settings|webmail)(?:[/?#]|$)/i.test(route))
    reject("Do not inspect private account or administration pages.");
  if (client.capabilities) {
    const caps = await client.capabilities();
    if (!caps.features?.includes("owner-only-page-events"))
      reject("This engine cannot verify page ownership.");
  }
  const snap = await client.call("page.snapshot", {
    pageId, requireAssigned: true, maxElements: 500, maxTextChars: 100,
  });
  if (!snap.builtinReadOnly || publicSource(snap.url) !== ctx.source ||
      !Array.isArray(snap.elements) || snap.elements.some(e => e.type === "password"))
    reject("Sensitive form or unavailable page.");
  if ((await context(client, pageId)).key !== ctx.key) reject();
  return { ...ctx, spaceId: page.spaceId };
}

export async function finishInspection(client, pageId, initial) {
  const now = await beginInspection(client, pageId);
  if (initial.key !== now.key) reject("Page changed. Review it again.");
}
