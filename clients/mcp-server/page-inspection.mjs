import { context, publicSource, reject } from "./observe.mjs";

// Require the kernel to verify the current connection, not just a page name.
// The new inspection tools never promote, navigate or bypass a write policy.
export async function beginInspection(client, pageId) {
  const ctx = await context(client, pageId);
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
