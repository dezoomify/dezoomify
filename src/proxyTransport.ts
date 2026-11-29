// Browser-side proxy client: POST same-origin /api/proxy, credentials omit.
//
// The response-size budget is owned by the relay limit (`PROXY_MAX_BYTES` in
// `src/server/security.ts`): the server stays authoritative; a browser-side
// guard here would only fail closed early instead of buffering an
// over-budget body.

import type { ResourceRequest } from "@dezoomify/wasm-bindings";
import {
  readRequestedBytes,
  requestedByteRange,
} from "../packages/browser-runtime/src/byte-range.ts";
import { forwardCoreHeaders } from "../packages/browser-runtime/src/fetch-primitives.ts";
import { readResponseBytes, retryAfterMs } from "../packages/browser-runtime/src/response-body.ts";
import { isProxyEligible } from "../packages/browser-runtime/src/web-fetch.ts";

export const PROXY_UPSTREAM_URL_HEADER = "x-proxy-upstream-url";

export interface ProxyFetchResult {
  requestId?: string;
  preview?: string;
  ok: boolean;
  status: number;
  code?: string;
  /** Machine-readable policy reason from the relay (`scheme`,
   * `private-host`, `redirect-limit`, ...) or from the
   * client-side guard (`invalid-url`, `userinfo`). Present on
   * `PROXY_POLICY_DENIED` results so callers can tell our policy apart
   * from an upstream HTTP status. */
  reason?: string;
  bytes?: ArrayBuffer;
  contentType?: string;
  /** Post-redirect upstream URL reported by the relay (success only). */
  finalUrl?: string;
  /** Parsed Retry-After delay in ms (429 only, when the relay sent one). */
  retryAfterMs?: number;
}

export type ProxyFetchImpl = typeof fetch;

/**
 * Decode a relay error body (`{code, reason?}` JSON) without ever throwing.
 * Returns an empty object when the body is not a relay error payload, in
 * which case callers fall back to status-based classification.
 */
export function parseRelayError(bytes: ArrayBuffer): {
  code?: string;
  reason?: string;
  preview?: string;
} {
  try {
    if (bytes.byteLength === 0 || bytes.byteLength > 4096) return {};
    const text = new TextDecoder().decode(bytes);
    const parsed = JSON.parse(text) as { code?: unknown; reason?: unknown; preview?: unknown };
    if (typeof parsed?.code !== "string" || parsed.code === "") return {};
    const out: { code?: string; reason?: string; preview?: string } = { code: parsed.code };
    if (typeof parsed.reason === "string" && parsed.reason !== "") out.reason = parsed.reason;
    if (typeof parsed.preview === "string") out.preview = parsed.preview.slice(0, 300);
    return out;
  } catch {
    return {};
  }
}

export function createProxyTransport(
  fetchImpl: ProxyFetchImpl,
  opts: {
    protocolVersion: number;
    maxBytes: number;
    proxyPath?: string;
  },
): {
  fetchViaProxy(
    request: ResourceRequest,
    callOpts?: { signal?: AbortSignal },
  ): Promise<ProxyFetchResult>;
} {
  const proxyPath = opts.proxyPath ?? "/api/proxy";

  async function fetchViaProxy(
    request: ResourceRequest,
    callOpts?: { signal?: AbortSignal },
  ): Promise<ProxyFetchResult> {
    const admission = admitProxyRequest(request);
    if ("ok" in admission) return admission;
    const { range } = admission;
    if (callOpts?.signal?.aborted) {
      return { ok: false, status: 0, code: "TRANSPORT_CANCELLED" };
    }
    try {
      const targetUrl = new URL(request.uri).href;
      const response = await fetchImpl(proxyPath, {
        method: "POST",
        credentials: "omit",
        signal: callOpts?.signal,
        headers: {
          "content-type": "application/json",
          ...forwardCoreHeaders(request.headers, request.purpose),
        },
        // Only target URL + protocol version; no cookies/auth/referrer/user headers.
        body: JSON.stringify({ targetUrl, protocolVersion: opts.protocolVersion }),
      });
      return await readProxyResponse(response, range, callOpts?.signal);
    } catch {
      return callOpts?.signal?.aborted
        ? { ok: false, status: 0, code: "TRANSPORT_CANCELLED" }
        : { ok: false, status: 0, code: "TRANSPORT_NETWORK_ERROR" };
    }
  }

  function admitProxyRequest(
    request: ResourceRequest,
  ): ProxyFetchResult | { range: ReturnType<typeof requestedByteRange> } {
    if (!["metadata", "tile", "probe"].includes(request.purpose)) {
      return { ok: false, status: 0, code: "PROXY_POLICY_DENIED", reason: "method" };
    }
    const eligibility = isProxyEligible(request);
    if (!eligibility.eligible)
      return { ok: false, status: 0, code: "PROXY_POLICY_DENIED", reason: eligibility.reason };
    let range: ReturnType<typeof requestedByteRange>;
    try {
      range = requestedByteRange(request.headers);
    } catch {
      return { ok: false, status: 0, code: "PROXY_POLICY_DENIED", reason: "malformed-body" };
    }
    if (range && range.length > opts.maxBytes)
      return { ok: false, status: 413, code: "PROXY_BUDGET_EXCEEDED" };
    return { range };
  }

  async function readProxyResponse(
    response: Response,
    range: ReturnType<typeof requestedByteRange>,
    signal?: AbortSignal,
  ): Promise<ProxyFetchResult> {
    const requestId = response.headers.get("x-request-id") ?? undefined;
    const early = earlyProxyResponse(response, requestId, signal);
    if (early) return early;
    let bytes: ArrayBuffer;
    try {
      bytes = response.ok
        ? (await readRequestedBytes(response, range, opts.maxBytes, signal)).buffer
        : (await readResponseBytes(response, 4096, signal, true)).buffer;
    } catch (error) {
      return proxyReadFailure(error, response.status, requestId, signal);
    }
    if (response.status < 200 || response.status > 299) {
      return proxyHttpFailure(bytes, response.status, requestId);
    }
    const upstream = response.headers.get(PROXY_UPSTREAM_URL_HEADER);
    return {
      ok: true,
      requestId,
      status: response.status,
      bytes,
      contentType: response.headers.get("content-type") ?? undefined,
      ...(upstream ? { finalUrl: upstream } : {}),
    };
  }

  return { fetchViaProxy };
}

function earlyProxyResponse(
  response: Response,
  requestId: string | undefined,
  signal?: AbortSignal,
): ProxyFetchResult | undefined {
  if (signal?.aborted) {
    void response.body?.cancel().catch(() => {});
    return { ok: false, status: 0, code: "TRANSPORT_CANCELLED" };
  }
  if (response.status === 429) {
    void response.body?.cancel().catch(() => {});
    const delay = retryAfterMs(response.headers.get("retry-after"));
    return {
      ok: false,
      status: 429,
      code: "PROXY_RATE_LIMITED",
      requestId,
      ...(delay !== undefined ? { retryAfterMs: delay } : {}),
    };
  }
  if (response.status === 413) {
    void response.body?.cancel().catch(() => {});
    return { ok: false, status: 413, code: "PROXY_BUDGET_EXCEEDED", requestId };
  }
  return undefined;
}

function proxyReadFailure(
  error: unknown,
  status: number,
  requestId?: string,
  signal?: AbortSignal,
): ProxyFetchResult {
  if (signal?.aborted) return { ok: false, status: 0, code: "TRANSPORT_CANCELLED" };
  const code =
    (error as { kind?: string })?.kind === "size-limit"
      ? "PROXY_BUDGET_EXCEEDED"
      : "TRANSPORT_NETWORK_ERROR";
  const preview =
    (error as { kind?: string })?.kind === "bad-url"
      ? String((error as { detail?: string }).detail ?? "invalid relay response").slice(0, 300)
      : undefined;
  return { ok: false, status, code, requestId, ...(preview === undefined ? {} : { preview }) };
}

function proxyHttpFailure(
  bytes: ArrayBuffer,
  status: number,
  requestId?: string,
): ProxyFetchResult {
  const relay = parseRelayError(bytes);
  if (relay.code !== undefined)
    return {
      ok: false,
      status,
      code: relay.code,
      requestId,
      ...(relay.preview ? { preview: relay.preview } : {}),
      ...(relay.reason !== undefined ? { reason: relay.reason } : {}),
    };
  return {
    ok: false,
    status,
    code: status === 403 || status === 422 ? "PROXY_POLICY_DENIED" : "TRANSPORT_HTTP_ERROR",
    requestId,
  };
}
