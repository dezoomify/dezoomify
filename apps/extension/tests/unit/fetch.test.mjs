import assert from "node:assert/strict";
import { once } from "node:events";
import { createServer } from "node:http";
import test from "node:test";
import { fetchSource } from "../../src/job/source-operations.ts";
import { createExtensionFetcher } from "../../src/runtime/fetch.ts";

let origin;
const requests = [];
const challenges = {
  "/aws-challenge": [202, { "x-amzn-waf-action": "challenge" }],
  "/aws-captcha": [405, { "x-amzn-waf-action": "captcha" }],
  "/cloudflare-challenge": [403, { "cf-mitigated": "challenge" }],
  "/vercel-challenge": [429, { "x-vercel-mitigated": "challenge" }],
  "/datadome-slider": [403, { "x-dd-b": "1" }],
  "/datadome-device-check": [403, { "x-dd-b": "3" }],
  "/datadome-invisible-check": [403, { "x-dd-b": "259" }],
};
const server = createServer((request, response) => {
  requests.push(request);
  if (request.url === "/redirect") return response.writeHead(302, { location: "/image" }).end();
  if (request.url === "/stall")
    return response.writeHead(200, { "content-type": "image/png" }).write("first chunk");
  if (request.url === "/api/proxy-images/tiles.yaml")
    return response.writeHead(200, { "content-type": "application/yaml" }).end("width: 512\n");
  if (Object.hasOwn(challenges, request.url)) {
    const [status, headers] = challenges[request.url];
    return response.writeHead(status, { ...headers, "content-type": "text/html" }).end();
  }
  if (request.url === "/datadome-hard-block")
    return response.writeHead(403, { "x-dd-b": "2" }).end();
  response.writeHead(Number(request.url.slice(1)) || 200, {
    "content-type": "image/png",
    "retry-after": "3",
  });
  response.end("image bytes");
});
test.before(async () => {
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  origin = `http://127.0.0.1:${server.address().port}`;
});
test.after(() => {
  server.closeAllConnections();
  server.close();
});
const resource = (path, purpose = "tile") => ({ uri: origin + path, purpose, headers: [] });
const fetcher = (options = {}) => createExtensionFetcher({ hasPermission: () => true, ...options });
const signal = () => new AbortController().signal;

test("redirects retain their final URI and generated headers reach the network", async () => {
  const request = {
    ...resource("/redirect", "metadata"),
    headers: [
      { name: "Accept", value: "image/png" },
      { name: "Authorization", value: "must-not-leave" },
    ],
  };
  const result = await fetcher().fetchResource(request, signal());
  assert.equal(result.finalUri, `${origin}/image`);
  assert.equal(new TextDecoder().decode(result.bytes), "image bytes");
  assert.equal(requests.at(-1).headers.accept, "image/png");
  assert.equal(requests.at(-1).headers.authorization, undefined);
});

test("resources reach their parsers regardless of path or media type", async () => {
  const input = resource("/api/proxy-images/tiles.yaml", "metadata");
  const result = await fetcher().fetchResource(input, signal());
  assert.equal(result.finalUri, input.uri);
  assert.equal(new TextDecoder().decode(result.bytes), "width: 512\n");
});

test("HTTP refusals and throttles retain status without becoming permission requests", async () => {
  for (const status of [401, 403, 429, 503]) {
    await assert.rejects(fetcher().fetchResource(resource(`/${status}`), signal()), (error) => {
      assert.equal(error.status, status);
      assert.equal(Object.hasOwn(error, "retryable"), false);
      assert.notEqual(error.kind, "policy-denied");
      if (status === 429) assert.equal(error.retry_after_ms, 3000);
      return true;
    });
  }
});

test("both extension fetch paths report browser challenges instead of returning tile bytes", async () => {
  for (const [path, [status]] of Object.entries(challenges)) {
    const request = resource(path);
    const source = await fetchSource(
      { url: request.uri, headers: [], deadlineAt: Date.now() + 5000 },
      signal(),
    );
    assert.equal(source.ok, false, path);
    assert.equal(source.error.kind, "browser-challenge", path);
    assert.equal(source.error.status, status, path);
    await assert.rejects(fetcher().fetchResource(request, signal()), source.error);
  }
});

test("ordinary accepted responses and hard blocks keep their HTTP handling", async () => {
  const accepted = await fetcher().fetchResource(resource("/202"), signal());
  assert.equal(new TextDecoder().decode(accepted.bytes), "image bytes");
  await assert.rejects(fetcher().fetchResource(resource("/datadome-hard-block"), signal()), {
    kind: "http-error",
    status: 403,
  });
});

test("missing grants and forbidden URLs do not perform network requests", async () => {
  const before = requests.length;
  await assert.rejects(
    fetcher({ hasPermission: () => false }).fetchResource(resource("/image"), signal()),
    { kind: "policy-denied" },
  );
  await assert.rejects(
    fetcher().fetchResource({ ...resource("/image"), uri: "file:///etc/passwd" }, signal()),
    { kind: "bad-url" },
  );
  assert.equal(requests.length, before);
});

test("oversized response bodies fail before becoming image bytes", async () => {
  await assert.rejects(fetcher({ maxBytes: 4 }).fetchResource(resource("/image"), signal()), {
    kind: "size-limit",
  });
});

test("the attempt signal cancels a stalled real request", async () => {
  const controller = new AbortController();
  const arrived = once(server, "request");
  const pending = fetcher().fetchResource(resource("/stall"), controller.signal);
  await arrived;
  controller.abort();
  await assert.rejects(pending, { kind: "cancelled" });
});

test("a request deadline stays distinguishable from user cancellation", async () => {
  let expire;
  const arrived = once(server, "request");
  const pending = fetcher({
    setTimeoutFn: (fn) => {
      expire = fn;
      return 0;
    },
    clearTimeoutFn: () => {},
  }).fetchResource(resource("/stall"), signal());
  await arrived;
  expire();
  await assert.rejects(pending, { kind: "timeout" });
});

test("non-error fetch throws keep their payload instead of a generic message", async () => {
  const thrown = { code: "ECONNREFUSED" };
  const failing = fetcher({
    fetchImpl: () => {
      throw thrown;
    },
  });
  await assert.rejects(failing.fetchResource(resource("/image", "metadata"), signal()), (error) => {
    assert.equal(error.kind, "network-failure");
    assert.equal(error.detail, JSON.stringify(thrown));
    return true;
  });
});
