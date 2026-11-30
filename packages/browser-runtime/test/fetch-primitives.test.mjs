import assert from "node:assert/strict";
import test from "node:test";
import {
  forwardCoreHeaders,
  isPublicHttpUrl,
  normalizeErrorPreviewText,
  originOfUrl,
  sanitizeHeaderPair,
  validateRequestHeaders,
} from "../src/fetch-primitives.ts";

test("public URL check accepts http(s) and rejects the rest", () => {
  assert.equal(isPublicHttpUrl("https://gallery.example/info.json"), true);
  assert.equal(isPublicHttpUrl("http://127.0.0.1:9/tile.png"), true);
  for (const bad of [
    "ftp://gallery.example/f",
    "data:text/plain,x",
    "chrome-extension://id/page",
    "",
    null,
    42,
    "https://exa mple.com/",
  ]) {
    assert.equal(isPublicHttpUrl(bad), false, String(bad));
  }
});

test("origin helpers separate strict comparison from public origins", () => {
  assert.equal(originOfUrl("https://Gallery.Example:443/a?b=c"), "https://gallery.example");
  assert.equal(originOfUrl("http://127.0.0.1:8080/t.png"), "http://127.0.0.1:8080");
  assert.equal(originOfUrl("not a url"), "");
  assert.equal(originOfUrl(null), "");
});

test("request header validation accepts well-formed pairs and rejects the rest", () => {
  assert.deepEqual(validateRequestHeaders([{ name: "Accept", value: "application/json" }]), [
    { name: "Accept", value: "application/json" },
  ]);
  assert.equal(validateRequestHeaders([]).length, 0);
  assert.equal(validateRequestHeaders([{ name: "", value: "x" }]), null);
  assert.equal(validateRequestHeaders([{ name: "A", value: "b\rc" }]), null);
  assert.equal(validateRequestHeaders([{ name: "A" }]), null);
  assert.equal(validateRequestHeaders("Accept: x"), null);
  assert.equal(validateRequestHeaders(new Array(65).fill({ name: "A", value: "b" })), null);
  assert.equal(validateRequestHeaders([{ name: "A".repeat(257), value: "b" }]), null);
  assert.equal(sanitizeHeaderPair("A", "b")?.value, "b");
  assert.equal(sanitizeHeaderPair("A", "b\n"), null);
});

test("core header forwarding keeps the allowlist and drops credentials", () => {
  const supplied = [
    { name: "Accept", value: "application/xml" },
    { name: "Range", value: "bytes=0-4" },
    { name: "If-None-Match", value: "etag" },
    { name: "Cookie", value: "session=1" },
    { name: "Authorization", value: "Bearer x" },
    { name: "Referer", value: "https://gallery.example/" },
    { name: "X-Custom", value: "yes" },
  ];
  assert.deepEqual(forwardCoreHeaders(supplied), {
    accept: "application/xml",
    range: "bytes=0-4",
  });
});

test("error preview text strips markup, collapses, truncates, and rejects binary", () => {
  assert.equal(
    normalizeErrorPreviewText("<html><body>  Access   Denied  </body></html>", 300),
    "Access Denied",
  );
  assert.equal(normalizeErrorPreviewText("a\0b", 300), "");
  assert.equal(normalizeErrorPreviewText("", 300), "");
  assert.equal(normalizeErrorPreviewText("x".repeat(400), 300).length, 300);
});
