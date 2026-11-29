import type { ResourceRequest } from "@dezoomify/wasm-bindings";
import {
  readRequestedBytes,
  requestedByteRange,
} from "../packages/browser-runtime/src/byte-range.ts";
import { forwardCoreHeaders } from "../packages/browser-runtime/src/fetch-primitives.ts";
import { readResponseBytes, retryAfterMs } from "../packages/browser-runtime/src/response-body.ts";
import type { ProxyOutcome } from "../packages/browser-runtime/src/web-fetch.ts";

export const PROXY_UPSTREAM_URL_HEADER = "x-proxy-upstream-url";

/**
 * Decode a relay error body (`{code, reason?}` JSON) without ever throwing.
 * Returns an empty object when the body is not a relay error payload, in
 * which case callers fall back to status-based classification.
 */
function parseRelayError(bytes: ArrayBuffer): {
  code?: string;
  reason?: string;
  preview?: string;
} {
  try {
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

export function createProxyTransport(fetchImpl: typeof fetch, maxBytes: number) {
  async function fetchViaProxy(
    request: ResourceRequest,
    signal: AbortSignal,
  ): Promise<ProxyOutcome> {
    if (signal.aborted) {
      return { ok: false, status: 0, code: "TRANSPORT_CANCELLED" };
    }
    try {
      const range = requestedByteRange(request.headers);
      const targetUrl = new URL(request.uri).href;
      const response = await fetchImpl("/api/proxy", {
        method: "POST",
        credentials: "omit",
        signal,
        headers: {
          "content-type": "application/json",
          ...forwardCoreHeaders(request.headers),
        },
        body: JSON.stringify({ targetUrl, protocolVersion: 1 }),
      });
      return await readProxyResponse(response, range, signal);
    } catch {
      return signal.aborted
        ? { ok: false, status: 0, code: "TRANSPORT_CANCELLED" }
        : { ok: false, status: 0, code: "TRANSPORT_NETWORK_ERROR" };
    }
  }

  async function readProxyResponse(
    response: Response,
    range: ReturnType<typeof requestedByteRange>,
    signal: AbortSignal,
  ): Promise<ProxyOutcome> {
    const requestId = response.headers.get("x-request-id") ?? undefined;
    const early = earlyProxyResponse(response, requestId, signal);
    if (early) return early;
    let bytes: ArrayBuffer;
    try {
      bytes = response.ok
        ? (await readRequestedBytes(response, range, maxBytes, signal)).buffer
        : (await readResponseBytes(response, 4096, signal, true)).buffer;
    } catch (error) {
      return proxyReadFailure(error, response.status, requestId, signal);
    }
    if (!response.ok) {
      return proxyHttpFailure(bytes, response.status, requestId);
    }
    const upstream = response.headers.get(PROXY_UPSTREAM_URL_HEADER);
    return {
      ok: true,
      requestId,
      status: response.status,
      bytes,
      ...(upstream ? { finalUrl: upstream } : {}),
    };
  }

  return { fetchViaProxy };
}

function earlyProxyResponse(
  response: Response,
  requestId: string | undefined,
  signal: AbortSignal,
): ProxyOutcome | undefined {
  if (signal.aborted) {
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
  requestId: string | undefined,
  signal: AbortSignal,
): ProxyOutcome {
  if (signal.aborted) return { ok: false, status: 0, code: "TRANSPORT_CANCELLED" };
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

function proxyHttpFailure(bytes: ArrayBuffer, status: number, requestId?: string): ProxyOutcome {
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
