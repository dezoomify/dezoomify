import assert from "node:assert/strict";
import test from "node:test";
import { isValidInputUrl } from "../packages/shared-ui/src/index.ts";

test("website input accepts ordinary HTTP(S) URLs only", () => {
  for (const bad of [
    "",
    "file:///etc/passwd",
    "https://user:pass@example.com/x",
    "https://:pass@example.com/x",
    42,
  ])
    assert.equal(isValidInputUrl(bad), false);
  assert.equal(isValidInputUrl("  https://example.com/first  "), true);
  assert.equal(isValidInputUrl("https://@example.com/"), true);
  assert.equal(isValidInputUrl("https://example.com#page@2"), true);
  assert.equal(isValidInputUrl(`https://example.com/item?fields=${"a".repeat(2500)}`), true);
});
