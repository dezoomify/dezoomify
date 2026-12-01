// Wiring tests: the Pages Function adapter must expose the pure relay at /api/proxy.

import assert from "node:assert/strict";
import test from "node:test";
import { onRequestOptions, onRequestPost } from "../functions/api/proxy.ts";

const SITE_URL = "https://dezoomify.ophir.dev/api/proxy";

function postRequest(rawBody, extraHeaders = {}) {
  return new Request(SITE_URL, {
    method: "POST",
    headers: { "content-type": "application/json", ...extraHeaders },
    body: rawBody,
  });
}

function mockUpstream(upstreamImpl, t) {
  const impl = (url, init) => {
    const result = upstreamImpl(url, init) ?? {};
    return Promise.resolve(
      new Response(result.body ?? null, {
        status: result.status ?? 200,
        headers: result.headers ?? {},
      }),
    );
  };
  return t.mock.method(globalThis, "fetch", impl);
}

test("happy path: relays metadata JSON with CORS and content-type", async (t) => {
  const calls = mockUpstream(
    () => ({ status: 200, headers: { "content-type": "application/json" }, body: '{"x":1}' }),
    t,
  );
  const res = await onRequestPost({
    request: postRequest('{"targetUrl":"https://public.test/iiif.json","protocolVersion":1}', {
      origin: "https://dezoomify.ophir.dev",
    }),
  });
  assert.equal(res.status, 200);
  assert.equal(await res.text(), '{"x":1}');
  assert.equal(res.headers.get("content-type"), "application/octet-stream");
  assert.equal(res.headers.get("access-control-allow-origin"), "https://dezoomify.ophir.dev");
  assert.equal(res.headers.get("cache-control"), "no-store");
  assert.equal(calls.mock.calls[0].arguments[1].method, "GET");
  // The function must never let fetch follow redirects itself: the relay
  // revalidates every hop against the SSRF policy (see next test).
  assert.equal(calls.mock.calls[0].arguments[1].redirect, "manual");
});

test("redirect hops are revalidated by the relay, not followed by fetch", async (t) => {
  // A plain object instead of `new Response` because the Response headers
  // guard strips `location`, which would hide the redirect from the relay.
  const calls = t.mock.method(globalThis, "fetch", () =>
    Promise.resolve({
      status: 302,
      headers: {
        get: (name) =>
          name.toLowerCase() === "location" ? "http://169.254.169.254/latest/meta-data" : null,
      },
      arrayBuffer: () => Promise.resolve(new ArrayBuffer(0)),
    }),
  );
  const res = await onRequestPost({
    request: postRequest('{"targetUrl":"https://public.test/redirect.json","protocolVersion":1}'),
  });
  assert.equal(res.status, 403);
  // The private redirect target was never fetched.
  assert.equal(calls.mock.callCount(), 1);
  assert.equal(calls.mock.calls[0].arguments[1].redirect, "manual");
});

test("cross-origin request gets no CORS grant (browser blocks read)", async (t) => {
  mockUpstream(() => ({ status: 200, headers: { "content-type": "text/plain" }, body: "ok" }), t);
  const res = await onRequestPost({
    request: postRequest('{"targetUrl":"https://public.test/x.txt","protocolVersion":1}', {
      origin: "https://evil.example",
    }),
  });
  assert.equal(res.headers.get("access-control-allow-origin"), null);
});

test("malformed JSON body -> 400", async (_t) => {
  const res = await onRequestPost({ request: postRequest("{not json") });
  assert.equal(res.status, 400);
});

test("the proxy request body limit counts UTF-8 bytes without Content-Length", async (t) => {
  const calls = mockUpstream(() => ({ body: "unexpected" }), t);
  const rawBody = JSON.stringify({
    targetUrl: "https://public.test/iiif.json",
    protocolVersion: 1,
    ignored: "é".repeat(34_000),
  });
  const res = await onRequestPost({ request: postRequest(rawBody) });
  assert.equal(res.status, 400);
  assert.equal((await res.json()).reason, "malformed-body");
  assert.equal(calls.mock.callCount(), 0);
});

test("missing fields -> 422", async (_t) => {
  const res = await onRequestPost({ request: postRequest('{"protocolVersion":1}') });
  assert.equal(res.status, 422);
  assert.equal((await res.json()).code, "PROXY_POLICY_DENIED");
});

test("blocked loopback target -> 403 without upstream call", async (t) => {
  const calls = mockUpstream(() => ({ status: 200, headers: {}, body: "x" }), t);
  const res = await onRequestPost({
    request: postRequest('{"targetUrl":"http://127.0.0.1:8080/x.json","protocolVersion":1}'),
  });
  assert.equal(res.status, 403);
  assert.equal(calls.mock.callCount(), 0);
});

test("oversized declared body -> 413 budget", async (t) => {
  mockUpstream(
    () => ({
      status: 200,
      headers: { "content-type": "application/json", "content-length": String(10 * 1024 * 1024) },
      body: "{}",
    }),
    t,
  );
  const res = await onRequestPost({
    request: postRequest('{"targetUrl":"https://public.test/big.json","protocolVersion":1}'),
  });
  assert.equal(res.status, 413);
});

test("viewer HTML page (e.g. a Google Arts asset page) is relayed as metadata", async (t) => {
  mockUpstream(
    () => ({
      status: 200,
      headers: { "content-type": "text/html; charset=utf-8" },
      body: "<!doctype html><html><body>asset page</body></html>",
    }),
    t,
  );
  const res = await onRequestPost({
    request: postRequest('{"targetUrl":"https://public.test/asset","protocolVersion":1}'),
  });
  assert.equal(res.status, 200);
  assert.match(await res.text(), /asset page/);
  assert.equal(res.headers.get("content-type"), "application/octet-stream");
  assert.equal(res.headers.get("x-content-type-options"), "nosniff");
});

test("the Pages adapter forwards Range and exposes the partial response", async (t) => {
  const calls = mockUpstream(
    () => ({
      status: 206,
      headers: {
        "content-type": "image/tiff",
        "content-range": "bytes 4-7/20000000",
        "content-length": "4",
      },
      body: "4567",
    }),
    t,
  );
  const res = await onRequestPost({
    request: postRequest('{"targetUrl":"https://public.test/container","protocolVersion":1}', {
      Range: "bytes=4-7",
      Cookie: "secret",
    }),
  });
  assert.equal(res.status, 206);
  assert.equal(res.headers.get("content-range"), "bytes 4-7/20000000");
  assert.match(res.headers.get("access-control-expose-headers"), /content-range/);
  assert.equal(await res.text(), "4567");
  assert.equal(calls.mock.calls[0].arguments[1].headers.range, "bytes=4-7");
  assert.equal(calls.mock.calls[0].arguments[1].headers.cookie, undefined);
});

test("successful upstream bodyless statuses remain readable empty proxy payloads", async (t) => {
  for (const status of [204, 205]) {
    const calls = mockUpstream(() => ({ status, headers: { "content-type": "text/plain" } }), t);
    const res = await onRequestPost({
      request: postRequest('{"targetUrl":"https://public.test/empty","protocolVersion":1}'),
    });
    assert.equal(res.status, 200);
    assert.equal((await res.arrayBuffer()).byteLength, 0);
    calls.mock.restore();
  }
});

test("upstream throttling retains Retry-After without an extra request", async (t) => {
  const calls = mockUpstream(() => ({ status: 429, headers: { "retry-after": "120" } }), t);
  const response = await onRequestPost({
    request: postRequest('{"targetUrl":"https://public.test/busy.json","protocolVersion":1}'),
  });
  assert.equal(response.status, 429);
  assert.equal(response.headers.get("retry-after"), "120");
  assert.equal(calls.mock.callCount(), 1);
});

test("the relay fetches a YAML descriptor with its original URL", async (t) => {
  const url = "https://public.test/tiles.yaml?key=catalogue%26id%3D42&signature=example";
  const yaml = "url_template: https://public.test/tile.png\nvariables: []";
  const calls = mockUpstream(
    () => ({ headers: { "content-type": "application/yaml" }, body: yaml }),
    t,
  );
  const response = await onRequestPost({
    request: postRequest(JSON.stringify({ targetUrl: url, protocolVersion: 1 })),
  });
  assert.equal(response.status, 200);
  assert.equal(await response.text(), yaml);
  assert.equal(calls.mock.calls[0].arguments[0], url);
});

test("relay exposes the post-redirect upstream URL for relative tile bases", async (t) => {
  mockUpstream(
    () => ({ status: 200, headers: { "content-type": "application/xml" }, body: "<krpano/>" }),
    t,
  );
  const res = await onRequestPost({
    request: postRequest(
      '{"targetUrl":"https://public.test/galleria_04.xml","protocolVersion":1}',
      {
        origin: "https://dezoomify.ophir.dev",
      },
    ),
  });
  assert.equal(res.status, 200);
  // Relative tile URLs (krpano galleria_04.tiles/*) resolve against this;
  // without it the app fell back to an empty base and fetched tiles from the app origin, returning 404s.
  assert.equal(res.headers.get("x-proxy-upstream-url"), "https://public.test/galleria_04.xml");
  const exposed = res.headers.get("access-control-expose-headers") ?? "";
  assert.match(exposed.toLowerCase(), /x-proxy-upstream-url/);
});

test("OPTIONS preflight: same origin allowed, cross origin refused", async (_t) => {
  const ok = await onRequestOptions({
    request: new Request(SITE_URL, {
      method: "OPTIONS",
      headers: { origin: "https://dezoomify.ophir.dev" },
    }),
  });
  assert.equal(ok.status, 204);
  assert.equal(ok.headers.get("access-control-allow-origin"), "https://dezoomify.ophir.dev");
  const denied = await onRequestOptions({
    request: new Request(SITE_URL, {
      method: "OPTIONS",
      headers: { origin: "https://evil.example" },
    }),
  });
  assert.equal(denied.status, 403);
});
