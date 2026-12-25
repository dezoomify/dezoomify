import assert from "node:assert/strict";
import test from "node:test";
import { collectCandidates, sourceSnapshotLimits } from "../../src/job/source-snapshot.ts";

test("Google Arts navigation drops evidence from the initial artwork", (t) => {
  const initial = "https://artsandculture.google.com/asset/first/first-id?hl=en";
  const html = "<html><body>Initial artwork metadata</body></html>";
  const resource = "https://lh3.googleusercontent.com/ci/first=g";
  const previous = {
    document: globalThis.document,
    location: globalThis.location,
    performance: globalThis.performance,
  };
  t.after(() => Object.assign(globalThis, previous));
  globalThis.document = {
    contentType: "text/html",
    documentElement: { outerHTML: html },
  };
  globalThis.performance = {
    getEntriesByType: (type) => [{ name: type === "navigation" ? initial : resource }],
  };

  globalThis.location = { href: `${initial}#details` };
  assert.deepEqual(collectCandidates(sourceSnapshotLimits).inputs, [
    { url: globalThis.location.href, kind: "source", contents: html },
    { url: resource, kind: "observed-resource" },
  ]);

  for (const current of [
    "https://artsandculture.google.com/asset/second/second-id?hl=en",
    `${initial}&childAssetId=supplemental-id`,
  ]) {
    globalThis.location = { href: current };
    assert.deepEqual(collectCandidates(sourceSnapshotLimits), {
      ok: true,
      documentUrl: current,
      inputs: [{ url: current, kind: "source" }],
    });
  }
});
