import assert from "node:assert/strict";
import test from "node:test";
import { createWebFetcher } from "../packages/browser-runtime/src/web-fetch.ts";
import { createDiagnosticRecorder } from "../packages/shared-ui/src/diagnostics.ts";
import { createProxyTransport } from "../src/proxyTransport.ts";

function okBytes(...values) {
  return new Uint8Array(values).buffer;
}

function request(uri, purpose = "metadata", headers = []) {
  return { uri, purpose, headers };
}

const attemptSignal = new AbortController().signal;

function directImpl(bytes = okBytes(1), status = 200) {
  return {
    calls: 0,
    async fetchImpl() {
      this.calls += 1;
      return new Response(bytes.slice(0), { status });
    },
  };
}

function directCorsFail() {
  return {
    calls: 0,
    async fetchImpl() {
      this.calls += 1;
      throw new Error("Failed to fetch");
    },
  };
}

function proxyImpl(bytes = okBytes(9)) {
  return {
    calls: 0,
    async fetchViaProxy() {
      this.calls += 1;
      return { ok: true, status: 200, bytes: bytes.slice(0) };
    },
  };
}

function webDeps({ direct, proxy }) {
  const attempts = [];
  let started = 0;
  const deps = {
    fetchImpl: (...args) => direct.fetchImpl(...args),
    proxyTransport: { fetchViaProxy: (...args) => proxy.fetchViaProxy(...args) },
    diagnostics: createDiagnosticRecorder({
      id: "fetch",
      now: () => 0,
      sink(record) {
        if (record.event === "request") attempts.push(record.fields);
      },
    }),
    hooks: {
      onRequestStart: () => {
        started += 1;
        return started;
      },
      onRequestEnd() {},
      onUpdate() {},
    },
  };
  return { deps, attempts };
}

test("direct is always first; proxy not called on direct success", async () => {
  const direct = directImpl();
  const proxy = proxyImpl();
  const { deps, attempts } = webDeps({ direct, proxy });
  const fetcher = createWebFetcher(deps);
  await fetcher.fetchResource(request("https://public.test/image.json"), attemptSignal);
  assert.equal(direct.calls, 1);
  assert.equal(proxy.calls, 0);
  assert.equal(fetcher.getActiveTransport(), "direct");
  assert.deepEqual(
    attempts.map((a) => a.transport),
    ["direct"],
  );
});

test("a public hostname beginning with a number can use the relay", async () => {
  const direct = directCorsFail();
  const proxy = proxyImpl();
  const { deps, attempts } = webDeps({ direct, proxy });
  const fetcher = createWebFetcher(deps);
  await fetcher.fetchResource(request("https://10.images.test/info.json"), attemptSignal);
  assert.equal(direct.calls, 1);
  assert.equal(proxy.calls, 1);
  assert.equal(fetcher.getActiveTransport(), "metadata-proxy");
  assert.deepEqual(
    attempts.map((a) => a.transport),
    ["direct", "metadata-proxy"],
  );
});

test("no proxy for http-error, ineligible targets, or cancelled requests", async () => {
  // HTTP refusals never fall back: the failure is authoritative, not a CORS gap.
  {
    const direct = directImpl(okBytes(7), 404);
    const proxy = proxyImpl();
    const { deps } = webDeps({ direct, proxy });
    const fetcher = createWebFetcher(deps);
    await assert.rejects(
      fetcher.fetchResource(request("https://public.test/x"), attemptSignal),
      (error) => error.kind === "http-error" && error.status === 404,
    );
    assert.equal(proxy.calls, 0);
  }
  for (const input of [
    request("https://user:pw@public.test/x"),
    request("https://public.test/x", "metadata", [{ name: "Authorization", value: "Bearer x" }]),
  ]) {
    const direct = directCorsFail();
    const proxy = proxyImpl();
    const { deps } = webDeps({ direct, proxy });
    const fetcher = createWebFetcher(deps);
    await assert.rejects(
      fetcher.fetchResource(input, attemptSignal),
      (error) => error.kind === "network-failure",
    );
    assert.equal(proxy.calls, 0);
  }
  // A retired job never falls back to the proxy.
  {
    const direct = directCorsFail();
    const proxy = proxyImpl();
    const { deps } = webDeps({ direct, proxy });
    const fetcher = createWebFetcher(deps);
    const ctrl = new AbortController();
    ctrl.abort();
    await assert.rejects(
      fetcher.fetchResource(request("https://public.test/x"), ctrl.signal),
      (error) => error.kind === "cancelled",
    );
    assert.equal(proxy.calls, 0);
  }
});

test("ordinary tile and probe reads leave the proxy untouched", async () => {
  for (const purpose of ["tile", "probe"]) {
    const direct = directCorsFail();
    const proxy = proxyImpl();
    const { deps } = webDeps({ direct, proxy });
    const fetcher = createWebFetcher(deps);
    await assert.rejects(
      fetcher.fetchResource(request("https://public.test/0_0.jpg", purpose), attemptSignal),
      { kind: "network-failure" },
    );
    assert.equal(proxy.calls, 0);
  }
});

test("proxyTransport posts only targetUrl+protocolVersion, credentials omit, size guard", async () => {
  let seen;
  const fetchImpl = async (url, init) => {
    seen = { url, init };
    assert.equal(url, "/api/proxy");
    assert.equal(init.method, "POST");
    assert.equal(init.credentials, "omit");
    const body = JSON.parse(init.body);
    assert.deepEqual(Object.keys(body).sort(), ["protocolVersion", "targetUrl"]);
    assert.ok(!("cookie" in (init.headers ?? {})));
    return new Response(new Uint8Array([1, 2]), {
      headers: { "content-type": "application/json" },
    });
  };
  const pt = createProxyTransport(fetchImpl, 1024);
  const r = await pt.fetchViaProxy(request("https://public.test/x.json"), attemptSignal);
  assert.equal(r.ok, true);
  assert.equal(seen.init.headers["content-type"], "application/json");
  const withAccept = await pt.fetchViaProxy(
    request("https://public.test/x.json", "metadata", [
      { name: "Accept", value: "application/json" },
    ]),
    attemptSignal,
  );
  assert.equal(withAccept.ok, true);
  assert.equal(seen.init.headers.accept, "application/json");
  // Oversize mapped to budget code.
  const pt3 = createProxyTransport(async () => new Response(new Uint8Array(2048)), 1024);
  const big = await pt3.fetchViaProxy(request("https://public.test/x.json"), attemptSignal);
  assert.equal(big.code, "PROXY_BUDGET_EXCEEDED");
  // Cancellation.
  const ctrl = new AbortController();
  ctrl.abort();
  const cancelled = await pt.fetchViaProxy(request("https://public.test/x.json"), ctrl.signal);
  assert.equal(cancelled.code, "TRANSPORT_CANCELLED");
});

test("proxyTransport loads a page with an accented URL and an escaped query value", async () => {
  const transport = createProxyTransport(async (_url, init) => {
    const { targetUrl } = JSON.parse(init.body);
    return targetUrl === "https://public.test/adora%C3%A7%C3%A3o?key=a%26b"
      ? new Response("asset page")
      : new Response(null, { status: 400 });
  }, 1024);
  const result = await transport.fetchViaProxy(
    request("https://public.test/adoração?key=a%26b"),
    attemptSignal,
  );
  assert.equal(result.status, 200);
  assert.equal(new TextDecoder().decode(result.bytes), "asset page");
});

test("proxyTransport surfaces Retry-After on 429 so callers can back off once", async () => {
  const withHint = createProxyTransport(
    async () => new Response(new Uint8Array([1]), { status: 429, headers: { "retry-after": "2" } }),
    1024,
  );
  const hinted = await withHint.fetchViaProxy(
    request("https://public.test/busy.json"),
    attemptSignal,
  );
  assert.equal(hinted.ok, false);
  assert.equal(hinted.code, "PROXY_RATE_LIMITED");
  assert.equal(hinted.retryAfterMs, 2000);
  const bare = createProxyTransport(
    async () => new Response(new Uint8Array([1]), { status: 429 }),
    1024,
  );
  const unhinted = await bare.fetchViaProxy(
    request("https://public.test/busy.json"),
    attemptSignal,
  );
  assert.equal(unhinted.code, "PROXY_RATE_LIMITED");
  assert.equal(unhinted.retryAfterMs, undefined);
});

test("proxyTransport surfaces the upstream URL so proxied metadata keeps its tile base", async () => {
  const fetchImpl = async () =>
    new Response(new Uint8Array([1]), {
      headers: {
        "content-type": "application/xml",
        "x-proxy-upstream-url": "https://public.test/galleria_04.xml",
      },
    });
  const pt = createProxyTransport(fetchImpl, 1024);
  const r = await pt.fetchViaProxy(request("https://public.test/galleria_04.xml"), attemptSignal);
  assert.equal(r.ok, true);
  assert.equal(r.finalUrl, "https://public.test/galleria_04.xml");
  // Missing header: no finalUrl, callers fall back to the requested URL.
  const bare = createProxyTransport(async () => new Response(new Uint8Array([1])), 1024);
  const r2 = await bare.fetchViaProxy(
    request("https://public.test/galleria_04.xml"),
    attemptSignal,
  );
  assert.equal(r2.ok, true);
  assert.equal(r2.finalUrl, undefined);
});

test("proxy client forwards safe headers and preserves partial responses for every resource purpose", async () => {
  const expected = new Uint8Array([10, 11, 12, 13]);
  const transport = createProxyTransport(
    async (_path, init) => {
      const body = JSON.parse(init.body);
      assert.deepEqual(Object.keys(body).sort(), ["protocolVersion", "targetUrl"]);
      assert.equal(init.headers.range, "bytes=10-13");
      assert.equal(init.headers.referer, undefined);
      assert.equal(init.headers["x-custom"], undefined);
      return new Response(expected.slice(), {
        status: 206,
        headers: {
          "content-type": "image/tiff",
          "content-range": "bytes 10-13/100",
          "x-proxy-upstream-url": "https://public.test/final.zif",
        },
      });
    },
    2 * 1024 * 1024,
  );
  for (const purpose of ["metadata", "tile", "probe"]) {
    const result = await transport.fetchViaProxy(
      request("https://public.test/image.zif", purpose, [
        { name: "Range", value: "bytes=10-13" },
        { name: "Referer", value: "https://public.test/viewer" },
        { name: "X-Custom", value: "must-not-leave" },
      ]),
      attemptSignal,
    );
    assert.equal(result.ok, true);
    assert.equal(result.status, 206);
    assert.equal(result.finalUrl, "https://public.test/final.zif");
    assert.deepEqual(new Uint8Array(result.bytes), expected);
  }
});

test("proxy client retains invalid range response causes", async () => {
  const transport = createProxyTransport(async () => new Response("whole file"), 4);
  const result = await transport.fetchViaProxy(
    request("https://public.test/image.zif", "tile", [{ name: "Range", value: "bytes=10-13" }]),
    attemptSignal,
  );
  assert.equal(result.code, "TRANSPORT_NETWORK_ERROR");
  assert.match(result.preview, /expected HTTP 206/);
});

test("ranged proxy requests preserve HTTP refusals and relay error previews", async () => {
  for (const [status, body, code] of [
    [416, "range refused", "TRANSPORT_HTTP_ERROR"],
    [
      502,
      JSON.stringify({ code: "TRANSPORT_NETWORK_ERROR", preview: "original upstream failure" }),
      "TRANSPORT_NETWORK_ERROR",
    ],
  ]) {
    const transport = createProxyTransport(
      async () => new Response(body, { status, headers: { "retry-after": "2" } }),
      4,
    );
    const result = await transport.fetchViaProxy(
      request("https://public.test/image.zif", "probe", [{ name: "Range", value: "bytes=10-13" }]),
      attemptSignal,
    );
    assert.equal(result.ok, false);
    assert.equal(result.status, status);
    assert.equal(result.code, code);
    if (status === 502) assert.equal(result.preview, "original upstream failure");
  }
});
