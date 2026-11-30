/**
 * Fetch Metadata headers for extension-origin requests.
 *
 * `fetch` from an extension page sends `Sec-Fetch-Site: none`, which some CDNs
 * reject even when the extension holds a host grant. A session rule scoped to
 * the job tab rewrites the request to the same-site image shape tile hosts
 * expect. Rules are per tab so parallel jobs never replace one another.
 */

import type { WxtBrowser } from "wxt/browser";

type Api = Pick<WxtBrowser, "declarativeNetRequest" | "tabs">;

// Keep ids in the positive int32 range; the namespace leaves room for every
// realistic tab id without colliding with rules from another extension.
const RULE_ID_NAMESPACE = 0x4000_0000;
const RULE_ID_RANGE = 0x3fff_ffff;

export function jobHeaderRuleId(tabId: number): number {
  return RULE_ID_NAMESPACE + (tabId % RULE_ID_RANGE);
}

export async function installJobHeaders(api: Api): Promise<number | undefined> {
  const tab = await api.tabs.getCurrent();
  if (tab?.id === undefined) return undefined;
  const id = jobHeaderRuleId(tab.id);
  await api.declarativeNetRequest.updateSessionRules({
    removeRuleIds: [id],
    addRules: [
      {
        id,
        priority: 1,
        action: {
          type: "modifyHeaders",
          requestHeaders: [
            { header: "Sec-Fetch-Site", operation: "set", value: "same-site" },
            { header: "Sec-Fetch-Dest", operation: "set", value: "image" },
          ],
        },
        condition: { tabIds: [tab.id], resourceTypes: ["xmlhttprequest"] },
      },
    ],
  });
  return id;
}

export async function removeJobHeaders(api: Api, id: number | undefined): Promise<void> {
  if (id === undefined) return;
  await api.declarativeNetRequest.updateSessionRules({ removeRuleIds: [id] });
}
