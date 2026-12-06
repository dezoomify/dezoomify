/**
 * Source document inspection and bounded HTTP reads.
 */

import {
  readErrorPreview,
  readResponseBytes,
  retryAfterMs,
  SOURCE_FETCH_BYTE_LIMIT,
} from "@dezoomify/browser-runtime";
import type { Error as JobError } from "@dezoomify/wasm-bindings";
import { browserChallengeError } from "../runtime/fetch.ts";

export type SourceRequest = {
  url: string;
  headers: Array<{ name: string; value: string }>;
  deadlineAt: number;
  rangeBytes?: number;
};

/** A finite permission-filtered probe, also used to bind Firefox 133 documents. */
export function inspectSourceDocument(includeFrames = false) {
  const world = globalThis as typeof globalThis & { __dezoomifyDocumentToken?: string };
  // getRandomValues also works on ordinary HTTP pages, unlike randomUUID.
  world.__dezoomifyDocumentToken ??= crypto.getRandomValues(new Uint32Array(4)).join("-");
  const frames = new Set<string>();
  const append = (value: unknown) => {
    if (frames.size >= 16 || typeof value !== "string" || value.length > 2048) return;
    try {
      const url = new URL(value);
      if (url.protocol === "http:" || url.protocol === "https:") frames.add(url.href);
    } catch {}
  };
  if (includeFrames) {
    collectFrameElements();
    collectFrameResources();
  }
  return {
    documentUrl: String(globalThis.location?.href ?? ""),
    token: world.__dezoomifyDocumentToken,
    frames: [...frames],
  };
  function collectFrameElements(): void {
    const roots: (Document | ShadowRoot)[] = [document];
    const dom = (
      globalThis as { chrome?: { dom?: { openOrClosedShadowRoot(e: Element): ShadowRoot | null } } }
    ).chrome?.dom;
    function shadowRootOf(
      element: Element & { openOrClosedShadowRoot?: ShadowRoot | null },
    ): ShadowRoot | null {
      let shadow = element.shadowRoot;
      try {
        // Chromium's extension DOM API rejects SVG elements. One such
        // element must not discard this document's entire inventory reply.
        shadow = dom?.openOrClosedShadowRoot(element) ?? element.openOrClosedShadowRoot ?? shadow;
      } catch {}
      return shadow;
    }
    let visited = 0;
    while (roots.length > 0 && visited < 2048 && frames.size < 16) {
      const root = roots.shift();
      if (!root) break;
      visitRoot(root);
    }
    function visitRoot(root: Document | ShadowRoot): void {
      const walker = document.createTreeWalker(root, NodeFilter.SHOW_ELEMENT);
      for (let node = walker.nextNode(); node && visited++ < 2048; node = walker.nextNode()) {
        visitElement(node);
        if (frames.size >= 16) break;
      }
    }
    function visitElement(node: Node): void {
      const element = node as Element & {
        src?: string;
        openOrClosedShadowRoot?: ShadowRoot | null;
      };
      if (element.localName === "iframe" || element.localName === "frame") append(element.src);
      const shadow = shadowRootOf(element);
      if (shadow) roots.push(shadow);
    }
  }

  function collectFrameResources(): void {
    let entries = 0;
    for (const entry of performance.getEntriesByType("resource")) {
      if (entries++ >= 2048 || frames.size >= 16) break;
      if ((entry as PerformanceResourceTiming).initiatorType === "iframe") append(entry.name);
    }
  }
}

/**
 * Fetch one source request in the source tab's origin and return only
 * bounded, structured-cloneable data. The job page validates URL
 * and headers before sending the request.
 * Credentials default to
 * same-origin: the page's session applies to its own origin, while public
 * cross-origin metadata uses ordinary CORS instead of credentialed CORS.
 * The source port returns the body as an ArrayBuffer. Cookies/session
 * credentials are never part of the reply.
 */
export async function fetchSource(
  request: SourceRequest,
  signal: AbortSignal,
): Promise<
  | { ok: false; error: JobError; documentUrl: string }
  | {
      ok: true;
      status: number;
      url: string;
      buffer: ArrayBuffer;
      documentUrl: string;
      contentType?: string;
      contentRange?: string;
      contentLength?: string;
    }
> {
  const maxBytes = Math.min(SOURCE_FETCH_BYTE_LIMIT, request.rangeBytes ?? SOURCE_FETCH_BYTE_LIMIT);
  const documentUrl = String(globalThis.location?.href ?? "");
  const fail = (error: JobError) => ({ ok: false as const, error, documentUrl });

  const headers = Object.fromEntries(request.headers.map(({ name, value }) => [name, value]));

  const { deadlineAt } = request;
  if (Date.now() >= deadlineAt)
    return fail({
      kind: "timeout",
      transport: "browser-session",
      detail: "the source request timed out",
    });
  if (signal.aborted) return fail({ kind: "cancelled" });
  const controller = new AbortController();
  let timedOut = false;
  const timer = setTimeout(
    () => {
      timedOut = true;
      controller.abort();
    },
    Math.max(0, deadlineAt - Date.now()),
  );
  const requestSignal = AbortSignal.any([signal, controller.signal]);
  try {
    const response = await fetch(request.url, {
      method: "GET",
      headers,
      signal: requestSignal,
    });
    const challenge = browserChallengeError(response, request.url);
    if (challenge) return fail(challenge.toJSON());
    if (!response.ok) return await httpFailure(response);
    return await readSourceResponse(response);
  } catch (error) {
    return classifyFailure(error);
  } finally {
    controller.abort();
    clearTimeout(timer);
  }

  async function httpFailure(response: Response) {
    const delay = retryAfterMs(response.headers.get("retry-after"));
    const preview = await readErrorPreview(response, requestSignal);
    return fail({
      kind: "http-error",
      status: response.status,
      request: request.url,
      transport: "browser-session",
      ...(delay === undefined ? {} : { retry_after_ms: Math.min(300_000, delay) }),
      ...(preview ? { preview } : {}),
    });
  }

  async function readSourceResponse(response: Response) {
    // Reject an ignored range before reading any body.
    if (request.rangeBytes !== undefined && response.status !== 206)
      return fail({
        kind: "bad-url",
        detail: `invalid byte-range response: expected HTTP 206, received ${response.status}`,
      });

    const bytes = await readResponseBytes(response, maxBytes, requestSignal);
    return {
      ok: true as const,
      status: response.status,
      contentType: (response.headers.get("content-type") ?? "").slice(0, 256),
      ...rangeResponseFacts(response),
      url: response.url || request.url,
      buffer: bytes.buffer,
      documentUrl,
    };
  }

  function rangeResponseFacts(response: Response): {
    contentRange?: string;
    contentLength?: string;
  } {
    return request.rangeBytes === undefined
      ? {}
      : {
          contentRange: response.headers.get("content-range")?.slice(0, 256),
          contentLength: response.headers.get("content-length") ?? undefined,
        };
  }

  function classifyFailure(error: unknown) {
    const caught = error as { kind?: unknown; name?: unknown };
    if (timedOut) {
      return fail({
        kind: "timeout",
        transport: "browser-session",
        detail: "the source request timed out",
      });
    }
    if (caught?.kind === "size-limit") return fail({ kind: "size-limit", max_bytes: maxBytes });
    return signal.aborted || caught?.name === "AbortError"
      ? fail({ kind: "cancelled" })
      : fail({
          kind: "network-failure",
          transport: "browser-session",
          detail: error instanceof Error ? error.message.slice(0, 4096) : "the source fetch failed",
        });
  }
}
