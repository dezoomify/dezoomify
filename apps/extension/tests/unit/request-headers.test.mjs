import assert from "node:assert/strict";
import test from "node:test";
import {
  installJobHeaders,
  jobHeaderRuleId,
  removeJobHeaders,
} from "../../src/job/request-headers.ts";

function setup(tabId) {
  const calls = [];
  const api = {
    tabs: { getCurrent: async () => (tabId === undefined ? undefined : { id: tabId }) },
    declarativeNetRequest: {
      async updateSessionRules(update) {
        calls.push(update);
      },
    },
  };
  return { api, calls };
}

test("installs one tab-scoped session rule with the fetch metadata headers", async () => {
  const { api, calls } = setup(12);
  assert.equal(await installJobHeaders(api), jobHeaderRuleId(12));
  assert.deepEqual(calls, [
    {
      removeRuleIds: [jobHeaderRuleId(12)],
      addRules: [
        {
          id: jobHeaderRuleId(12),
          priority: 1,
          action: {
            type: "modifyHeaders",
            requestHeaders: [
              { header: "Sec-Fetch-Site", operation: "set", value: "same-site" },
              { header: "Sec-Fetch-Dest", operation: "set", value: "image" },
            ],
          },
          condition: { tabIds: [12], resourceTypes: ["xmlhttprequest"] },
        },
      ],
    },
  ]);
});

test("different tabs receive different rule ids", () => {
  assert.notEqual(jobHeaderRuleId(1), jobHeaderRuleId(2));
  assert.ok(jobHeaderRuleId(2_147_483_647) <= 2_147_483_647);
});

test("does nothing when the page is not running in a tab", async () => {
  const { api, calls } = setup(undefined);
  assert.equal(await installJobHeaders(api), undefined);
  assert.deepEqual(calls, []);
});

test("removes only a rule that was installed", async () => {
  const { api, calls } = setup(12);
  await removeJobHeaders(api, undefined);
  await removeJobHeaders(api, 7);
  assert.deepEqual(calls, [{ removeRuleIds: [7] }]);
});
