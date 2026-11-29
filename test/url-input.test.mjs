import assert from "node:assert/strict";
import test from "node:test";
import { isValidInputUrl, readInitialUrl } from "../packages/shared-ui/src/index.ts";

test("website input accepts ordinary HTTP(S) URLs only", () => {
  for (const bad of [
    "",
    "file:///etc/passwd",
    "https://user:pass@example.com/x",
    `https://example.com/${"a".repeat(2048)}`,
    42,
  ])
    assert.equal(isValidInputUrl(bad), false);
  assert.equal(isValidInputUrl("  https://example.com/first  "), true);
});

test("prefill preserves source URLs with query parameters and escapes", () => {
  const source = "https://example.com/item?key=public%26id%3D42&signature=example#page";
  for (const loc of [
    { search: `?url=${encodeURIComponent(source)}` },
    { hash: `#url=${encodeURIComponent(source)}` },
    { hash: `#${source}` },
  ])
    assert.equal(readInitialUrl(loc), source);
});
