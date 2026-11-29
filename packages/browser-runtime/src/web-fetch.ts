// Website fetching with direct reads and public-source proxy fallback.
// Direct browser fetch first; the website proxy is an automatic fallback
// for eligible public resources, without credentials. The caller supplies the
// proxy transport. Progress and diagnostics callbacks update the job view.

import type { ErrorTransport, Error as JobError, ResourceRequest } from "@dezoomify/wasm-bindings";
import type { DiagnosticRecorder } from "../../shared-ui/src/diagnostics.ts";
import { isValidInputUrl } from "../../shared-ui/src/source-url.ts";
import { readRequestedBytes, requestedByteRange } from "./byte-range.ts";
import { blockedReason, isJobError } from "./failure.ts";
import { readErrorPreview, retryAfterMs } from "./response-body.ts";
import { proxyRateLimitDelayMs, sleep } from "./tile-policy.ts";

/** The relay decides which destinations it can reach. Keep credentials out of its request. */
function canUseProxy(request: ResourceRequest): boolean {
  return (
    isValidInputUrl(request.uri) &&
    !request.headers?.some(({ name }) =>
      ["cookie", "authorization", "proxy-authorization"].includes(name.toLowerCase()),
    )
  );
}

const REQUEST_TIMEOUT_MS = 30_000;
const DIRECT_METADATA_MAX_BYTES = 8 * 1024 * 1024;
const DIRECT_TILE_MAX_BYTES = 64 * 1024 * 1024;

interface DirectOutcome {
  outcome:
    | "readable"
    | "http-error"
    | "network-error"
    | "timeout"
    | "cancelled"
    | "too-large"
    | "invalid-response";
  error?: JobError;
  finalUrl?: string;
  status?: number;
  bytes?: ArrayBuffer;
  retryAfterMs?: number;
  /** Bounded server signal from an HTTP error body (best effort). */
  preview?: string;
}

export interface ProxyOutcome {
  ok: boolean;
  status: number;
  bytes?: ArrayBuffer;
  code?: string;
  reason?: string;
  finalUrl?: string;
  retryAfterMs?: number;
  requestId?: string;
  preview?: string;
}

/** Request activity and repaint callbacks from the browser application. */
export interface WebFetchHooks {
  onRequestStart(): number;
  onRequestEnd(id: number, ok: boolean): void;
  onUpdate(): void;
}

export interface WebFetchDeps {
  diagnostics?: DiagnosticRecorder;
  fetchImpl?: typeof fetch;
  proxyTransport: {
    fetchViaProxy(request: ResourceRequest, signal: AbortSignal): Promise<ProxyOutcome>;
  };
  hooks: WebFetchHooks;
  sleepFn?: (ms: number) => Promise<void>;
}

export interface WebFetcher {
  fetchResource(
    request: ResourceRequest,
    signal: AbortSignal,
    allowProxy?: boolean,
  ): Promise<{ bytes: Uint8Array; finalUri?: string }>;
  getActiveTransport(): ErrorTransport | null;
}

/** Preserve the relay's observed facts in the typed error contract. */
export function classifyProxyFailure(proxied: {
  status: number;
  code?: string;
  reason?: string;
  preview?: string;
  retryAfterMs?: number;
}): JobError {
  const code = proxied.code ?? "PROXY_ERROR";
  const detail = proxyFailureDetail(code, proxied.reason);
  const reason = blockedReason(proxied.reason);
  const preview = proxied.preview || undefined;
  const retry_after_ms = proxied.retryAfterMs;
  if (code === "PROXY_POLICY_DENIED")
    return {
      kind: "policy-denied",
      blocked_reason: reason ?? "malformed",
      transport: "metadata-proxy",
      detail,
    };
  if (code === "PROXY_BUDGET_EXCEEDED") return { kind: "proxy-budget-exceeded" };
  if (code === "PROXY_RATE_LIMITED")
    return {
      kind: "rate-limited",
      transport: "metadata-proxy",
      ...(retry_after_ms === undefined ? {} : { retry_after_ms }),
      detail,
    };
  if (code === "TRANSPORT_HTTP_ERROR" || proxied.status === 401 || proxied.status === 403) {
    return {
      kind: "http-error",
      status: proxied.status || 502,
      transport: "metadata-proxy",
      ...(preview ? { preview } : {}),
      ...(retry_after_ms === undefined ? {} : { retry_after_ms }),
      detail,
    };
  }
  return { kind: "proxy-error", transport: "metadata-proxy", detail };
}

function proxyFailureDetail(code: string, reason?: string): string {
  return `proxy failure: ${code}${reason ? ` (${reason})` : ""}`;
}

function cancelledFailure(): JobError {
  return { kind: "cancelled" };
}

async function sleepUnlessAborted(
  ms: number,
  sleepFn: (ms: number) => Promise<void>,
  signal: AbortSignal,
): Promise<void> {
  if (signal.aborted) throw cancelledFailure();
  let detach = () => {};
  const aborted = new Promise<void>((resolve) => {
    const onAbort = () => resolve();
    signal.addEventListener("abort", onAbort, { once: true });
    detach = () => signal.removeEventListener("abort", onAbort);
  });
  try {
    await Promise.race([sleepFn(ms), aborted]);
    if (signal.aborted) throw cancelledFailure();
  } finally {
    detach();
  }
}

export function createWebFetcher(deps: WebFetchDeps): WebFetcher {
  const fetchImpl = deps.fetchImpl ?? globalThis.fetch;
  const sleepFn = deps.sleepFn ?? sleep;
  const hooks = deps.hooks;
  let activeTransport: ErrorTransport | null = null;

  async function fetchDirect(
    request: ResourceRequest,
    signal: AbortSignal,
    maxBytes: number,
  ): Promise<DirectOutcome> {
    const url = request.uri;
    const started = performance.now();
    deps.diagnostics?.count("requests");
    const reqId = hooks.onRequestStart();
    const deadline = AbortSignal.timeout(REQUEST_TIMEOUT_MS);
    const requestSignal = AbortSignal.any([signal, deadline]);
    let responseStatus: number | undefined;
    let ended = false;
    const end = (ok: boolean) => {
      if (ended) return;
      ended = true;
      hooks.onRequestEnd(reqId, ok);
    };
    const report = (fields: Record<string, unknown>, finalUrl?: string) => {
      if (signal.aborted) return;
      deps.diagnostics?.record(
        request.purpose === "metadata" || fields.outcome !== "readable" ? "debug" : "trace",
        "request",
        {
          purpose: request.purpose,
          transport: "direct",
          url,
          final_url: finalUrl,
          duration_ms: performance.now() - started,
          ...fields,
        },
      );
    };
    try {
      const range = requestedByteRange(request.headers);
      const res = await fetchImpl(url, {
        headers: Object.fromEntries(
          (request.headers ?? []).map(({ name, value }) => [name, value]),
        ),
        signal: requestSignal,
        credentials: "omit",
        redirect: "follow",
      });
      responseStatus = res.status;
      return await readDirectResponse(res, range);
    } catch (e) {
      end(false);
      return failedDirect(e);
    } finally {
      hooks.onUpdate();
    }
    async function readDirectResponse(
      res: Response,
      range: ReturnType<typeof requestedByteRange>,
    ): Promise<DirectOutcome> {
      if (!(res.status >= 200 && res.status <= 299)) {
        return await directHttpFailure(res);
      }
      if (range && res.status === 206 && res.type === "cors" && !res.headers.has("content-range")) {
        // CORS can expose the body without the header needed to locate it.
        // The relay can validate that header without accepting unlocated bytes.
        void res.body?.cancel().catch(() => {});
        end(false);
        deps.diagnostics?.count("request_failures");
        report(
          { outcome: "unreadable-headers", header: "content-range", http: res.status },
          res.url,
        );
        return { outcome: "network-error" };
      }
      const bytes = (await readRequestedBytes(res, range, maxBytes, requestSignal)).buffer;
      end(true);
      const contentType = res.headers.get("content-type") || undefined;
      deps.diagnostics?.count("bytes_fetched", bytes.byteLength);
      report(
        {
          outcome: "readable",
          http: res.status,
          bytes: bytes.byteLength,
          content_type: contentType,
        },
        res.url,
      );
      return {
        outcome: "readable",
        finalUrl: res.url || url,
        status: res.status,
        bytes,
      };
    }

    async function directHttpFailure(res: Response): Promise<DirectOutcome> {
      const preview = await readErrorPreview(res, requestSignal);
      // The status is authoritative even if its optional diagnostic body
      // stalls. Only cancellation by the caller overrides an HTTP refusal.
      signal.throwIfAborted();
      const retryAfter = retryAfterMs(res.headers.get("retry-after"));
      end(false);
      deps.diagnostics?.count("request_failures");
      report(
        {
          outcome: "http-error",
          http: res.status,
          preview,
          retry_after_ms: retryAfter,
          content_type: res.headers.get("content-type"),
        },
        res.url,
      );
      return {
        outcome: "http-error",
        finalUrl: res.url || url,
        status: res.status,
        ...(retryAfter === undefined ? {} : { retryAfterMs: retryAfter }),
        ...(preview ? { preview } : {}),
      };
    }

    function failedDirect(e: unknown): DirectOutcome {
      if (signal.aborted) return { outcome: "cancelled" };
      deps.diagnostics?.count("request_failures");
      if (isJobError(e) && e.kind === "bad-url") {
        report({ outcome: "invalid-response", http: responseStatus, error: e });
        return { outcome: "invalid-response", error: e };
      }
      if (isJobError(e) && e.kind === "size-limit") {
        report({ outcome: "too-large", limit_bytes: maxBytes, http: responseStatus });
        return { outcome: "too-large" };
      }
      if (deadline.aborted) {
        report({
          outcome: "timeout",
          timeout_ms: REQUEST_TIMEOUT_MS,
          http: responseStatus,
          error: e,
        });
        return { outcome: "timeout" };
      }
      report({ outcome: "network-or-cors", http: responseStatus, error: e });
      return { outcome: "network-error" };
    }
  }

  async function fetchViaProxy(
    request: ResourceRequest,
    signal: AbortSignal,
  ): Promise<ProxyOutcome> {
    if (signal.aborted) throw cancelledFailure();
    const started = performance.now();
    deps.diagnostics?.count("requests");
    const reqId = hooks.onRequestStart();
    const deadline = AbortSignal.timeout(REQUEST_TIMEOUT_MS);
    try {
      const res = await deps.proxyTransport.fetchViaProxy(
        request,
        AbortSignal.any([signal, deadline]),
      );
      deps.diagnostics?.record("debug", "request", {
        purpose: request.purpose,
        transport: "metadata-proxy",
        url: request.uri,
        final_url: res.finalUrl,
        http: res.status,
        code: res.code,
        reason: res.reason,
        proxy_request: res.requestId,
        timed_out: deadline.aborted,
        preview: res.preview,
        retry_after_ms: res.retryAfterMs,
        duration_ms: performance.now() - started,
        bytes: res.bytes?.byteLength,
      });
      if (res.ok) deps.diagnostics?.count("bytes_fetched", res.bytes?.byteLength ?? 0);
      else deps.diagnostics?.count("request_failures");
      hooks.onRequestEnd(reqId, res.ok);
      if (res.code === "TRANSPORT_CANCELLED" && deadline.aborted && !signal.aborted) {
        return { ok: false, status: 0, code: "PROXY_NETWORK_ERROR" };
      }
      return res;
    } catch (e) {
      hooks.onRequestEnd(reqId, false);
      if (signal.aborted) throw cancelledFailure();
      deps.diagnostics?.count("request_failures");
      deps.diagnostics?.record("debug", "proxy-failed", {
        url: request.uri,
        error: e,
        timeout_ms: REQUEST_TIMEOUT_MS,
      });
      return { ok: false, status: 502, code: "PROXY_NETWORK_ERROR" };
    } finally {
      hooks.onUpdate();
    }
  }

  /** Direct reads and eligible proxy fallback share one transport policy. */
  async function fetchResourceFor(
    request: ResourceRequest,
    signal: AbortSignal,
    allowProxy: boolean,
  ): Promise<{ bytes: ArrayBuffer; finalUri?: string }> {
    if (signal.aborted) throw cancelledFailure();
    const metadata = request.purpose === "metadata";
    const maxBytes = metadata ? DIRECT_METADATA_MAX_BYTES : DIRECT_TILE_MAX_BYTES;
    activeTransport = "direct";
    const direct = await fetchDirect(request, signal, maxBytes);
    if (
      allowProxy &&
      direct.outcome === "network-error" &&
      !signal.aborted &&
      canUseProxy(request)
    ) {
      return await fetchProxiedResource(request, signal);
    }
    return directResourceResult(direct, request, signal, maxBytes);
  }

  async function fetchProxiedResource(
    request: ResourceRequest,
    signal: AbortSignal,
  ): Promise<{ bytes: ArrayBuffer; finalUri?: string }> {
    activeTransport = "metadata-proxy";
    deps.diagnostics?.record("info", "transport-fallback", {
      from: "direct",
      to: "metadata-proxy",
      reason: "network-error",
      url: request.uri,
    });
    const proxied = await retryProxy(request, signal);
    if (signal.aborted || proxied.code === "TRANSPORT_CANCELLED") throw cancelledFailure();
    if (proxied.ok && proxied.bytes)
      return { bytes: proxied.bytes, finalUri: proxied.finalUrl || request.uri };
    throw classifyProxyFailure(proxied);
  }

  async function retryProxy(request: ResourceRequest, signal: AbortSignal): Promise<ProxyOutcome> {
    let proxied = await fetchViaProxy(request, signal);
    // Discovery has no tile retry scheduler. Acquisition retries remain in Rust.
    if (request.purpose === "metadata" && !proxied.ok && proxied.code === "PROXY_RATE_LIMITED") {
      const delay = proxyRateLimitDelayMs(proxied.retryAfterMs);
      if (delay !== null) {
        deps.diagnostics?.record("debug", "proxy-retry", { delay_ms: delay });
        await sleepUnlessAborted(delay, sleepFn, signal);
        proxied = await fetchViaProxy(request, signal);
      }
    }
    return proxied;
  }

  function directResourceResult(
    direct: DirectOutcome,
    request: ResourceRequest,
    signal: AbortSignal,
    maxBytes: number,
  ): { bytes: ArrayBuffer; finalUri?: string } {
    if (direct.outcome === "cancelled" || signal.aborted) throw cancelledFailure();
    if (direct.error) throw direct.error;
    if (direct.outcome === "readable" && direct.bytes)
      return { bytes: direct.bytes, finalUri: direct.finalUrl || request.uri };
    return failDirectResource(direct, request, maxBytes);
  }

  function failDirectResource(
    direct: DirectOutcome,
    request: ResourceRequest,
    maxBytes: number,
  ): never {
    if (direct.outcome === "too-large")
      throw {
        kind: "size-limit",
        max_bytes: maxBytes,
      } satisfies JobError;
    if (direct.outcome === "http-error" && direct.status === 429) {
      throw {
        kind: "rate-limited",
        transport: "direct",
        ...(direct.retryAfterMs === undefined ? {} : { retry_after_ms: direct.retryAfterMs }),
      } satisfies JobError;
    }
    if (direct.outcome === "http-error") {
      throw directHttpError(direct, request);
    }
    throw {
      kind: direct.outcome === "timeout" ? "timeout" : "network-failure",
      transport: "direct",
      detail: `${request.purpose} fetch: ${direct.outcome}`,
    } satisfies JobError;
  }

  function directHttpError(direct: DirectOutcome, request: ResourceRequest): JobError {
    return {
      kind: "http-error",
      status: direct.status ?? 502,
      request: request.uri,
      transport: "direct",
      ...(direct.preview ? { preview: direct.preview } : {}),
      ...(direct.retryAfterMs === undefined ? {} : { retry_after_ms: direct.retryAfterMs }),
      detail: `${request.purpose} fetch: ${direct.outcome}`,
    } satisfies JobError;
  }

  async function fetchResource(
    request: ResourceRequest,
    signal: AbortSignal,
    allowProxy = request.purpose === "metadata",
  ) {
    const result = await fetchResourceFor(request, signal, allowProxy);
    return { bytes: new Uint8Array(result.bytes), finalUri: result.finalUri };
  }

  return { fetchResource, getActiveTransport: () => activeTransport };
}
