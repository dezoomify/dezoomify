import {
  decodeBase64Payload,
  errorFromPayload,
  InternalError,
  isJobError,
  isPublicHttpUrl,
  originOfUrl,
  requestedByteRange,
  SizeLimitError,
  SOURCE_FETCH_BYTE_LIMIT,
  type TilePixels,
  TimeoutError,
  VIEWER_TILE_BYTE_LIMIT,
  validateByteRangeLength,
  validateByteRangeResponse,
  validateRequestHeaders,
} from "@dezoomify/browser-runtime";
import type {
  Interaction,
  JobInput,
  ResourceRequest,
  Size,
  ViewerCatalog,
  ViewerTileRequest,
} from "@dezoomify/wasm-bindings";
import type { PublicPath, WxtBrowser } from "wxt/browser";
import { transportError } from "../runtime/fetch.ts";
import { findImageDownloadLink, findLoadedImage, type LoadedImage } from "./loaded-image.ts";
import {
  isHandle,
  isRecord,
  isSourceUrl,
  loaderHandles,
  MAX_VIEWER_IMAGES,
  validSnapshotInputs,
  viewerCatalogs,
} from "./scan-inputs.ts";
import { cancelSourceFetch, fetchSource, inspectSourceDocument } from "./source-operations.ts";
import { collectCandidates, type SourceSnapshot, sourceSnapshotLimits } from "./source-snapshot.ts";
import { createViewerChannel, installViewerBridge } from "./viewer-channel.ts";

type SourceApi = Pick<WxtBrowser, "tabs" | "scripting">;
type SourceFrame = { frameId: number; documentUrl: string; token?: string; documentId?: string };
type DiagnosticValue = number | boolean | string | string[];
type MemoryDiagnostics = Record<string, DiagnosticValue>;
interface CandidateSnapshot extends SourceSnapshot<JobInput> {
  memory?: MemoryDiagnostics;
}
type SourceRequest = Parameters<typeof fetchSource>[0];
type InspectionReply = {
  frameId: number;
  documentId?: string;
  result?: ReturnType<typeof inspectSourceDocument>;
};
type FetchResult = Awaited<ReturnType<typeof fetchSource>>;
type SourceScript<Args extends unknown[], Result> =
  | {
      func: (...args: Args) => Result;
      args: Args | ((token: string) => Args);
      world?: "ISOLATED" | "MAIN";
    }
  | { files: Extract<PublicPath, `${string}.js`>[]; world: "MAIN" };

const MAX_URL_LENGTH = sourceSnapshotLimits.urlLength;
const MAX_DOM_BYTES = sourceSnapshotLimits.documentBytes;
const MAX_BASE64_CHARS = Math.ceil((SOURCE_FETCH_BYTE_LIMIT + 2) / 3) * 4;

/** Page replies may name only an ordinary image GET. Credentials and arbitrary
 * headers stay with page loaders; transports still enforce origin permissions. */
function viewerResource(uri: unknown): ResourceRequest {
  if (!isSourceUrl(uri)) throw new InternalError("Invalid viewer tile URL");
  const url = new URL(uri);
  if (url.username || url.password) throw new InternalError("Viewer tile URL contains credentials");
  return { uri, headers: [], purpose: "tile" };
}

function viewerPixels(result: Record<string, unknown>, extent: Size): TilePixels {
  const { width, height, buffer } = result;
  if (
    result.ok !== true ||
    typeof width !== "number" ||
    typeof height !== "number" ||
    !Number.isSafeInteger(width) ||
    !Number.isSafeInteger(height) ||
    width < 1 ||
    height < 1 ||
    width > extent.width ||
    height > extent.height ||
    !(buffer instanceof ArrayBuffer) ||
    buffer.byteLength > VIEWER_TILE_BYTE_LIMIT ||
    buffer.byteLength !== width * height * 4
  )
    throw new InternalError("Invalid viewer tile pixel payload");
  return { width, height, buffer };
}

function sameDocumentUrl(a: string, b: string): boolean {
  try {
    const left = new URL(a);
    const right = new URL(b);
    left.hash = "";
    right.hash = "";
    return left.href === right.href;
  } catch {
    return a === b;
  }
}

function validSnapshot(value: unknown, expectedUrl: string): value is SourceSnapshot {
  return (
    isRecord(value) &&
    value.ok === true &&
    isSourceUrl(value.documentUrl) &&
    sameDocumentUrl(value.documentUrl, expectedUrl) &&
    Array.isArray(value.inputs) &&
    validSnapshotInputs(value.inputs, value.documentUrl)
  );
}

function validImage(value: unknown): value is LoadedImage | undefined {
  return (
    value === undefined ||
    (isRecord(value) &&
      typeof value.url === "string" &&
      ((value.url.length <= MAX_URL_LENGTH && isPublicHttpUrl(value.url)) ||
        (value.url.length <= MAX_DOM_BYTES && /^data:image\/[^;,]+;base64,/.test(value.url))) &&
      typeof value.width === "number" &&
      Number.isSafeInteger(value.width) &&
      value.width > 0 &&
      typeof value.height === "number" &&
      Number.isSafeInteger(value.height) &&
      value.height > 0)
  );
}

function validFetchResult(value: unknown, expectedUrl: string): value is FetchResult {
  if (!isRecord(value) || typeof value.documentUrl !== "string") return false;
  if (!sameDocumentUrl(value.documentUrl, expectedUrl)) return false;
  if (value.ok === false) return isJobError(value.error);
  return (
    value.ok === true &&
    (value.contentType === undefined ||
      (typeof value.contentType === "string" && value.contentType.length <= 256)) &&
    (value.contentRange === undefined ||
      (typeof value.contentRange === "string" && value.contentRange.length <= 256)) &&
    (value.contentLength === undefined ||
      (typeof value.contentLength === "string" && value.contentLength.length <= 256)) &&
    typeof value.data === "string" &&
    value.data.length <= MAX_BASE64_CHARS &&
    typeof value.bytes === "number" &&
    Number.isSafeInteger(value.bytes) &&
    value.bytes >= 0 &&
    value.bytes <= SOURCE_FETCH_BYTE_LIMIT &&
    typeof value.status === "number" &&
    Number.isInteger(value.status) &&
    value.status >= 200 &&
    value.status < 300 &&
    typeof value.url === "string" &&
    value.url.length <= MAX_URL_LENGTH &&
    isPublicHttpUrl(value.url)
  );
}

function readSourcePayload(
  result: unknown,
  expectedUrl: string,
  range: ReturnType<typeof requestedByteRange>,
) {
  if (!validFetchResult(result, expectedUrl))
    throw transportError("bad-url", "invalid source fetch result");
  if (!result.ok) throw errorFromPayload(result.error);
  if (range) {
    validateByteRangeResponse(range, result.status, result.contentRange, result.contentLength);
    validateByteRangeLength(range, result.bytes);
  }
  const bytes = decodeBase64Payload(result.data, SOURCE_FETCH_BYTE_LIMIT);
  if (!bytes || bytes.byteLength !== result.bytes)
    throw transportError("bad-url", "invalid source payload");
  return { bytes, finalUri: result.url, http: result.status, contentType: result.contentType };
}

function validMemoryValue(value: unknown): value is DiagnosticValue {
  if (typeof value === "number") return Number.isFinite(value) && value >= 0;
  if (typeof value === "boolean") return true;
  if (typeof value === "string") return value.length <= 1024;
  return (
    Array.isArray(value) &&
    value.length <= 16 &&
    value.every((item) => typeof item === "string" && item.length <= 2048)
  );
}

function memoryDiagnostics(value: unknown): MemoryDiagnostics | undefined {
  if (!isRecord(value)) return undefined;
  const memory: MemoryDiagnostics = {};
  for (const key of [
    "documents",
    "nodes",
    "references",
    "viewers",
    "probes",
    "rejected",
    "bytes",
    "truncated",
    "elapsedMs",
    "versions",
    "stopped",
    "frames",
  ]) {
    const field = value[key];
    if (validMemoryValue(field)) memory[key] = field;
  }
  for (const key of ["loaded", "deferred"]) {
    const count = value[key];
    if (
      typeof count === "number" &&
      Number.isSafeInteger(count) &&
      count >= 0 &&
      count <= MAX_VIEWER_IMAGES
    )
      memory[key] = count;
  }
  return memory;
}

function memoryScanReply(
  reply: Record<string, unknown>,
  pageUrl: string,
): {
  observed: ViewerCatalog[];
  images: LoadedImage[];
  memory?: MemoryDiagnostics;
} {
  if (reply.ok !== true || !Array.isArray(reply.inputs) || reply.inputs.length > MAX_VIEWER_IMAGES)
    return { observed: [], images: [] };
  const observed = viewerCatalogs(reply.inputs, reply.handles, pageUrl);
  const slots = observed.reduce((total, catalog) => total + catalog.entries.length, 0);
  const images =
    Array.isArray(reply.images) && reply.images.length <= MAX_VIEWER_IMAGES
      ? reply.images
          .filter(
            (image): image is LoadedImage =>
              validImage(image) && image !== undefined && isSourceUrl(image.url),
          )
          .slice(0, MAX_VIEWER_IMAGES - slots)
          .map(({ url, width, height }) => ({ url, width, height }))
      : [];
  return {
    observed,
    images,
    memory: memoryDiagnostics(reply.diagnostics),
  };
}

/**
 * Bind access to one document, not a reusable frame ID. Chromium document IDs
 * and Firefox isolated-world tokens reject navigation races before accepting
 * replies. Navigation permanently invalidates this object; callers must create
 * a new one for the replacement page. Page replies remain untrusted even after
 * identity checks: this boundary validates payloads before Rust sees them.
 */
export function createSourceAccess(
  browserApi: SourceApi,
  reference: { tabId: number; documentUrl: string },
  options: { timeoutMs?: number } = {},
) {
  if (!Number.isSafeInteger(reference.tabId) || reference.tabId < 0)
    throw transportError("bad-url", "invalid source tab id");
  if (!isPublicHttpUrl(reference.documentUrl) || reference.documentUrl.length > MAX_URL_LENGTH)
    throw transportError("bad-url", "invalid source document URL");

  const { tabId, documentUrl } = reference;
  const sourceOrigin = originOfUrl(documentUrl);
  const rootFrame: SourceFrame = { frameId: 0, documentUrl };
  const sessionFrames = new Map<string, SourceFrame>([[sourceOrigin, rootFrame]]);
  type ViewerChannel = ReturnType<typeof createViewerChannel>;
  // Handles route to their own channel, so concurrent scans of one frame can
  // never answer for each other's viewers.
  const tileChannels = new Map<string, ViewerChannel>();
  const singleImageFrames = new Map<number, { frame: SourceFrame; images: LoadedImage[] }>();
  const timeoutMs = options.timeoutMs ?? 30_000;
  const lifetime = new AbortController();
  const onUpdated = (updatedTabId: number, changeInfo: { status?: string; url?: string }) => {
    if (updatedTabId !== tabId) return;
    if (changeInfo.status === "loading") {
      invalidate();
      return;
    }
    if (typeof changeInfo.url === "string" && !sameDocumentUrl(changeInfo.url, documentUrl))
      invalidate();
  };
  const onRemoved = (removedTabId: number) => {
    if (removedTabId === tabId) invalidate();
  };
  function invalidate() {
    lifetime.abort(transportError("source-lost", "source document changed"));
  }
  browserApi.tabs.onUpdated.addListener(onUpdated);
  browserApi.tabs.onRemoved.addListener(onRemoved);

  function assertLive() {
    lifetime.signal.throwIfAborted();
  }

  async function checkSourceTab(signal: AbortSignal) {
    const tab = await browserApi.tabs.get(tabId).catch(() => null);
    signal.throwIfAborted();
    assertLive();
    if (!tab?.url || !sameDocumentUrl(tab.url, documentUrl)) {
      invalidate();
      throw transportError(
        "source-lost",
        tab ? "source document changed" : "source tab is unavailable",
      );
    }
  }

  function target(frame: SourceFrame) {
    return frame.documentId
      ? { tabId, documentIds: [frame.documentId] }
      : { tabId, frameIds: [frame.frameId] };
  }

  function lostFrame(frame: SourceFrame) {
    if (frame.frameId === 0) invalidate();
    return transportError("source-lost", "source operation belongs to another document");
  }

  async function inspect(frame: SourceFrame, signal: AbortSignal) {
    const replies = await browserApi.scripting
      .executeScript({
        target: target(frame),
        func: inspectSourceDocument,
        args: [],
      })
      .catch((cause: unknown) => {
        throw transportError(
          "network-failure",
          cause instanceof Error ? cause.message : String(cause),
        );
      });
    signal.throwIfAborted();
    assertLive();
    const reply = replies[0];
    const value = reply?.result;
    if (
      replies.length !== 1 ||
      reply?.frameId !== frame.frameId ||
      !value ||
      typeof value.token !== "string" ||
      value.token.length === 0 ||
      value.token.length > 128 ||
      !sameDocumentUrl(value.documentUrl, frame.documentUrl) ||
      (frame.token !== undefined && frame.token !== value.token)
    )
      throw lostFrame(frame);
    frame.token = value.token;
    if (reply.documentId) frame.documentId = reply.documentId;
  }

  async function injectUnchecked<Args extends unknown[], Result>(
    script: SourceScript<Args, Result>,
    signal: AbortSignal,
    onLaunch?: () => void,
    frame = rootFrame,
  ): Promise<Awaited<Result>> {
    assertLive();
    signal.throwIfAborted();
    await checkSourceTab(signal);
    // Native document targets reject replacement documents atomically. Older
    // Firefox uses isolated-world tokens, checked again before accepting data.
    if (!frame.documentId) await inspect(frame, signal);
    signal.throwIfAborted();
    onLaunch?.();
    const executable =
      "files" in script
        ? script
        : {
            ...script,
            args: typeof script.args === "function" ? script.args(frame.token ?? "") : script.args,
          };
    const results = await browserApi.scripting
      .executeScript<Args, Result>({
        target: target(frame),
        ...executable,
      })
      .catch((cause: unknown) => {
        assertLive();
        throw transportError(
          "network-failure",
          cause instanceof Error ? cause.message : String(cause),
        );
      });
    signal.throwIfAborted();
    assertLive();
    if (!Array.isArray(results) || results.length !== 1 || results[0]?.frameId !== frame.frameId)
      throw transportError("bad-url", "source operation returned an invalid result");
    const result = results[0].result;
    await checkInjectionDocument(result, results[0].documentId, frame, signal);
    return result as Awaited<Result>;
  }

  /** Bound the whole browser operation, including a lost executeScript reply. */
  async function bounded<Result>(
    run: (signal: AbortSignal, onLaunch: () => void) => Promise<Result>,
    signal?: AbortSignal,
    onAbort?: () => Promise<void>,
    deadlineAt = Date.now() + timeoutMs,
  ): Promise<Result> {
    assertLive();
    const deadline = new AbortController();
    const timeout = new TimeoutError("the source operation timed out", {
      transport: "browser-session",
    });
    if (Date.now() >= deadlineAt) throw timeout;
    let reachDeadline = () => {};
    const deadlineReached = new Promise<void>((resolve) => {
      reachDeadline = resolve;
    });
    const timer = setTimeout(
      () => {
        deadline.abort(timeout);
        reachDeadline();
      },
      Math.max(0, deadlineAt - Date.now()),
    );
    const combined = AbortSignal.any([
      lifetime.signal,
      deadline.signal,
      ...(signal ? [signal] : []),
    ]);
    let rejectAbort: (reason: unknown) => void = () => {};
    const aborted = new Promise<never>((_, reject) => {
      rejectAbort = reject;
    });
    let launched = false;
    let operationDone = Promise.resolve();
    const abort = () => {
      const reason = signal?.aborted
        ? transportError("cancelled", "source fetch cancelled")
        : combined.reason;
      if (onAbort && launched) {
        const cleanup = Promise.resolve()
          .then(onAbort)
          .catch(() => operationDone);
        void Promise.race([cleanup, operationDone, deadlineReached]).then(() =>
          rejectAbort(reason),
        );
      } else rejectAbort(reason);
    };
    combined.addEventListener("abort", abort, { once: true });
    try {
      if (combined.aborted) {
        void abort();
        return await aborted;
      }
      const operation = run(combined, () => {
        launched = true;
      });
      operationDone = operation.then(
        () => {},
        () => {},
      );
      return await Promise.race([operation, aborted]);
    } catch (error) {
      if (combined.aborted) return await aborted;
      throw error;
    } finally {
      clearTimeout(timer);
      combined.removeEventListener("abort", abort);
    }
  }

  function inject<Args extends unknown[] = [], Result = unknown>(
    script: SourceScript<Args, Result>,
    signal?: AbortSignal,
    onAbort?: () => Promise<void>,
    deadlineAt = Date.now() + timeoutMs,
    frame = rootFrame,
  ) {
    return bounded(
      (owned, launched) => injectUnchecked(script, owned, launched, frame),
      signal,
      onAbort,
      deadlineAt,
    );
  }

  /** Establish the frame's one Port only if a scan found live viewer handles.
   * The initial scanner and bridge installations still use their existing
   * document checks, and the Port handshake confirms the receiving document. */
  async function connectFrameViewerChannel(
    frame: SourceFrame,
    pageUrl: string,
    channelId: unknown,
    handles: string[],
    signal: AbortSignal | undefined,
    deadlineAt: number,
  ): Promise<void> {
    if (!isHandle(channelId)) throw new InternalError("Invalid viewer channel ID");
    const channel = await bounded(
      async (owned) => {
        await injectUnchecked(
          { func: installViewerBridge, args: [channelId], world: "ISOLATED" },
          owned,
          undefined,
          frame,
        );
        const port = browserApi.tabs.connect(tabId, {
          ...(frame.documentId ? { documentId: frame.documentId } : { frameId: frame.frameId }),
          name: `dezoomify-viewer:${channelId}`,
        });
        const connected = createViewerChannel(port, pageUrl);
        const abort = () => connected.dispose();
        owned.addEventListener("abort", abort, { once: true });
        try {
          const ready = await connected.ready;
          if (!isRecord(ready) || ready.documentUrl !== pageUrl) throw lostFrame(frame);
          return connected;
        } catch (error) {
          connected.dispose();
          throw error;
        } finally {
          owned.removeEventListener("abort", abort);
        }
      },
      signal,
      undefined,
      deadlineAt,
    );
    if (handles.some((handle) => tileChannels.has(handle))) {
      channel.dispose();
      throw new InternalError("Viewer handle is already bound to another scan");
    }
    for (const handle of handles) tileChannels.set(handle, channel);
  }

  async function scan(signal?: AbortSignal, frame = rootFrame): Promise<CandidateSnapshot> {
    const scanDeadline = Date.now() + timeoutMs;
    let reply: unknown;
    let observed: ViewerCatalog[] = [];
    let images: LoadedImage[] = [];
    let memory: MemoryDiagnostics | undefined;
    try {
      reply = await inject(
        { files: ["/viewer-scanner.js"], world: "MAIN" },
        signal,
        undefined,
        scanDeadline,
        frame,
      );
    } catch (error) {
      memory = unavailable(error);
    }
    const snapshot = await inject(
      { func: collectCandidates, args: [sourceSnapshotLimits] },
      signal,
      undefined,
      scanDeadline,
      frame,
    );
    if (!validSnapshot(snapshot, frame.documentUrl))
      throw transportError("bad-url", "invalid source scan result");
    if (isRecord(reply) && reply.documentUrl === snapshot.documentUrl) {
      try {
        ({ observed, images, memory } = memoryScanReply(reply, snapshot.documentUrl));
        const handles = observed.flatMap(loaderHandles);
        if (handles.length)
          await connectFrameViewerChannel(
            frame,
            snapshot.documentUrl,
            reply.channelId,
            handles,
            signal,
            scanDeadline,
          );
      } catch (error) {
        observed = observed.flatMap(({ page_url, entries }) => {
          const available = entries.filter(
            (entry) => entry.kind === "link" || entry.source.protocol !== "loader",
          );
          return available.length ? [{ page_url, entries: available }] : [];
        });
        memory = unavailable(error);
      }
    }
    assertLive();
    singleImageFrames.set(frame.frameId, { frame, images });
    return {
      ...snapshot,
      inputs: [
        ...snapshot.inputs.map((input) =>
          frame.frameId !== 0 && (input.kind ?? "source") === "source"
            ? { ...input, kind: "observed-document" as const }
            : input,
        ),
        ...observed,
      ],
      ...(memory ? { memory } : {}),
    };

    function unavailable(error: unknown): MemoryDiagnostics {
      assertLive();
      signal?.throwIfAborted();
      return {
        unavailable: true,
        detail: String(
          isRecord(error) ? (error.detail ?? error.kind ?? "memory scan failed") : error,
        ).slice(0, 2048),
      };
    }
  }

  async function checkInjectionDocument(
    result: unknown,
    resultDocumentId: string | undefined,
    frame: SourceFrame,
    signal: AbortSignal,
  ): Promise<void> {
    if (frame.documentId && resultDocumentId !== frame.documentId) throw lostFrame(frame);
    if (!frame.documentId) await inspect(frame, signal);
    await checkSourceTab(signal);
    const resultDocumentUrl =
      isRecord(result) && typeof result.documentUrl === "string" ? result.documentUrl : null;
    if (!resultDocumentUrl || !sameDocumentUrl(resultDocumentUrl, frame.documentUrl)) {
      throw lostFrame(frame);
    }
  }

  function inventoryFrame(reply: InspectionReply): SourceFrame | undefined {
    const value = reply.result;
    if (
      !Number.isSafeInteger(reply.frameId) ||
      reply.frameId < 0 ||
      !value ||
      typeof value.documentUrl !== "string" ||
      value.documentUrl.length > MAX_URL_LENGTH ||
      !isPublicHttpUrl(value.documentUrl) ||
      typeof value.token !== "string" ||
      value.token.length === 0 ||
      value.token.length > 128 ||
      !Array.isArray(value.frames) ||
      value.frames.length > 16
    )
      return undefined;
    return {
      frameId: reply.frameId,
      documentUrl: value.documentUrl,
      token: value.token,
      ...(reply.documentId ? { documentId: reply.documentId } : {}),
    };
  }

  function collectOrigins(
    value: ReturnType<typeof inspectSourceDocument> | undefined,
    origins: Set<string>,
  ): void {
    if (!value) return;
    for (const url of [value.documentUrl, ...value.frames]) {
      if (
        origins.size < 16 &&
        typeof url === "string" &&
        url.length <= MAX_URL_LENGTH &&
        isPublicHttpUrl(url)
      )
        origins.add(originOfUrl(url));
    }
  }

  function inventoryReplies(replies: InspectionReply[]) {
    const frames: SourceFrame[] = [];
    const origins = new Set<string>();
    for (const reply of replies) {
      const value = reply.result;
      if (frames.length >= 16) break;
      const frame = inventoryFrame(reply);
      if (!frame) continue;
      frames.push(frame);
      collectOrigins(value, origins);
    }
    return { frames, origins };
  }

  function inventory(signal: AbortSignal) {
    return bounded(async (owned) => {
      if (!rootFrame.token) await inspect(rootFrame, owned);
      const replies = await browserApi.scripting
        .executeScript({
          target: { tabId, allFrames: true },
          func: inspectSourceDocument,
          args: [true],
        })
        .catch((cause: unknown) => {
          throw transportError(
            "network-failure",
            cause instanceof Error ? cause.message : String(cause),
          );
        });
      owned.throwIfAborted();
      assertLive();
      const root = replies.find((reply) => reply.frameId === 0);
      if (
        !root?.result ||
        root.result.token !== rootFrame.token ||
        !sameDocumentUrl(root.result.documentUrl, documentUrl)
      )
        throw lostFrame(rootFrame);
      await checkSourceTab(owned);
      return inventoryReplies(replies);
    }, signal);
  }

  /** One lazy traversal per Rust invocation. Batch accessible frames together so
   * discovery can offer sibling viewers before requesting more permissions. */
  function observations(access: {
    hasPermission(origin: string): Promise<boolean>;
    ensurePermission(origin: string, signal: AbortSignal): Promise<void>;
    scanned(snapshot: CandidateSnapshot): void;
    failed(frame: SourceFrame, error: unknown): void;
  }) {
    const seen = new Set<string>();
    const requested = new Set<string>();
    async function scanAvailable(frames: SourceFrame[], signal: AbortSignal): Promise<JobInput[]> {
      const inputs: JobInput[] = [];
      for (const frame of frames) {
        const snapshot = await scanObservedFrame(frame, signal);
        if (snapshot) inputs.push(...snapshot.inputs);
      }
      return inputs;
    }

    async function scanObservedFrame(
      frame: SourceFrame,
      signal: AbortSignal,
    ): Promise<CandidateSnapshot | undefined> {
      const key = `${frame.frameId}:${frame.token}`;
      if (frame.frameId === 0 || seen.has(key) || seen.size >= 16) return undefined;
      const origin = originOfUrl(frame.documentUrl);
      // A successful isolated-world probe is the browser's access check.
      // Rechecking a match pattern can disagree with activeTab or older
      // Firefox's handling of explicit ports.
      signal.throwIfAborted();
      seen.add(key);
      try {
        const snapshot = await scan(signal, frame);
        if (origin !== sourceOrigin) sessionFrames.set(origin, frame);
        access.scanned(snapshot);
        return snapshot;
      } catch (error) {
        assertLive();
        signal.throwIfAborted();
        access.failed(frame, error);
      }
      return undefined;
    }

    async function nextOrigin(
      available: ReturnType<typeof inventoryReplies>,
    ): Promise<string | undefined> {
      for (const origin of available.origins) {
        if (
          origin !== sourceOrigin &&
          !requested.has(origin) &&
          !available.frames.some((frame) => originOfUrl(frame.documentUrl) === origin) &&
          !(await access.hasPermission(origin))
        ) {
          return origin;
        }
      }
      return undefined;
    }

    async function grantNextOrigin(
      available: ReturnType<typeof inventoryReplies>,
      interaction: Interaction,
      signal: AbortSignal,
    ): Promise<boolean> {
      if (interaction === "forbidden" || requested.size >= 16) return false;
      const next = await nextOrigin(available);
      signal.throwIfAborted();
      if (!next) return false;
      requested.add(next);
      await access.ensurePermission(next, signal);
      return true;
    }

    return async (interaction: Interaction, signal: AbortSignal): Promise<JobInput[]> => {
      signal = AbortSignal.any([signal, lifetime.signal]);
      assertLive();
      signal.throwIfAborted();
      // A metadata fetch may have acquired access since the previous batch.
      // Re-probe live frames without repeating already-scanned documents.
      let available = await inventory(signal);
      while (seen.size < 16) {
        const inputs = await scanAvailable(available.frames, signal);
        if (inputs.length) return inputs;
        if (!(await grantNextOrigin(available, interaction, signal))) return [];
        available = await inventory(signal);
      }
      return [];
    };
  }

  async function fetch(request: Pick<ResourceRequest, "uri" | "headers">, signal: AbortSignal) {
    assertLive();
    if (signal.aborted) throw transportError("cancelled", "source fetch cancelled");
    if (!isSourceUrl(request.uri)) throw transportError("bad-url", "invalid source request URL");
    return fetchHttp(request, signal);
  }

  async function fetchHttp(request: Pick<ResourceRequest, "uri" | "headers">, signal: AbortSignal) {
    const headers = validateRequestHeaders(request.headers ?? []);
    if (!headers) throw transportError("bad-url", "invalid source request headers");
    const range = requestedByteRange(headers);
    if (range && range.length > SOURCE_FETCH_BYTE_LIMIT)
      throw new SizeLimitError(SOURCE_FETCH_BYTE_LIMIT);

    const operationId = crypto.randomUUID();
    const frame = sessionFrames.get(originOfUrl(request.uri)) ?? rootFrame;
    const deadlineAt = Date.now() + timeoutMs;
    const sourceRequest = {
      url: request.uri,
      headers,
      operationId,
      deadlineAt,
      ...(range ? { rangeBytes: range.length } : {}),
    };
    const cancel = () => {
      return browserApi.scripting
        .executeScript({
          target: target(frame),
          func: cancelSourceFetch,
          args: [operationId, deadlineAt, frame.token ?? ""],
        })
        .then(() => undefined);
    };
    const result = await inject(
      {
        func: fetchSource,
        args: (documentToken): [SourceRequest] => [{ ...sourceRequest, documentToken }],
      },
      signal,
      cancel,
      deadlineAt,
      frame,
    );
    if (signal.aborted) throw transportError("cancelled", "source fetch cancelled");
    assertLive();
    return readSourcePayload(result, frame.documentUrl, range);
  }

  /** Resolve a job-owned handle in its exact live frame; cancellation stops
   * waiting without cancelling the page viewer's loader or cache. */
  async function loadViewerTile(
    request: ViewerTileRequest,
    extent: Size,
    signal: AbortSignal,
  ): Promise<TilePixels | ResourceRequest> {
    assertLive();
    signal.throwIfAborted();
    const channel = tileChannels.get(request.handle);
    if (!channel || request.source_url !== channel.documentUrl)
      throw transportError("source-lost", "viewer source is no longer available");
    // One Port per scanned session, with bounded and independently cancellable
    // request/reply calls; the page's loader is not aborted when a caller stops waiting.
    const result = await bounded((owned) => channel.readTile(request, extent, owned), signal);
    if (!isRecord(result)) throw new InternalError("Invalid viewer tile response");
    if (result.ok === false && isJobError(result.error)) throw errorFromPayload(result.error);
    if (result.ok === true && "url" in result) return viewerResource(result.url);
    return viewerPixels(result, extent);
  }

  function dispose() {
    releaseTiles();
    invalidate();
    browserApi.tabs.onUpdated.removeListener(onUpdated);
    browserApi.tabs.onRemoved.removeListener(onRemoved);
  }

  /** Retire page tile handles and single-image candidates before the next job scans. */
  function releaseTiles() {
    singleImageFrames.clear();
    const channels = new Set(tileChannels.values());
    tileChannels.clear();
    for (const channel of channels) channel.dispose();
  }

  return {
    scan,
    loadedImage,
    async imageDownloadLink(signal: AbortSignal) {
      const reply = await inject({ func: findImageDownloadLink, args: [] }, signal);
      if (
        reply.url !== undefined &&
        (typeof reply.url !== "string" ||
          reply.url.length > MAX_URL_LENGTH ||
          !isPublicHttpUrl(reply.url))
      )
        throw transportError("bad-url", "invalid image download link");
      return reply.url;
    },
    observations,
    fetch,
    loadViewerTile,
    releaseTiles,
    hasOrigin(origin: string) {
      return sessionFrames.has(origin);
    },
    dispose,
    get documentUrl() {
      return documentUrl;
    },
    get origin() {
      return sourceOrigin;
    },
  };

  /** Revalidate contributing documents before selecting a viewer original or
   * the source page's current large DOM image. Never use a navigated frame's URL. */
  function loadedImage(signal: AbortSignal) {
    return bounded(async (owned) => {
      const images: LoadedImage[] = [];
      for (const { frame, images: candidates } of singleImageFrames.values()) {
        if (!candidates.length) continue;
        images.push(...(await liveImages(frame, candidates, owned)));
      }
      const reply = await injectUnchecked({ func: findLoadedImage, args: [images] }, owned);
      if (!validImage(reply.image)) throw transportError("bad-url", "invalid loaded image result");
      return reply.image;
    }, signal);
  }

  async function liveImages(frame: SourceFrame, images: LoadedImage[], signal: AbortSignal) {
    try {
      await inspect(frame, signal);
      return images;
    } catch (error) {
      assertLive();
      signal.throwIfAborted();
      if (frame.frameId === 0) throw error;
      return [];
    }
  }
}
