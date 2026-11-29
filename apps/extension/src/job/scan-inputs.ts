import { isPublicHttpUrl } from "@dezoomify/browser-runtime";
import type { ViewerCatalog, ViewerEntry, ViewerSource } from "@dezoomify/wasm-bindings";
import { sourceSnapshotLimits } from "./source-snapshot.ts";

export const MAX_VIEWER_IMAGES = 100;
const MAX_VIEWER_BYTES = 1024 * 1024;
const encoder = new TextEncoder();

export function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null;
}

export function isSourceUrl(value: unknown): value is string {
  return (
    typeof value === "string" &&
    value.length <= sourceSnapshotLimits.urlLength &&
    isPublicHttpUrl(value)
  );
}

/** Only the scanned document can supply a body. Resource timing entries name
 * URLs, never additional documents or page-owned capabilities. */
export function validSnapshotInputs(inputs: unknown[], documentUrl: string): boolean {
  return inputs.every((input, index) => {
    if (!isRecord(input) || !isSourceUrl(input.url) || "entries" in input || "page_url" in input)
      return false;
    if (index !== 0) return input.kind === "observed-resource" && input.contents === undefined;
    return (
      (input.kind === undefined || input.kind === "source") &&
      input.url === documentUrl &&
      (input.contents === undefined ||
        (typeof input.contents === "string" &&
          input.contents.length > 0 &&
          input.contents.length <= sourceSnapshotLimits.documentBytes &&
          encoder.encode(input.contents).byteLength <= sourceSnapshotLimits.documentBytes))
    );
  });
}

const protocols = {
  dzi: true,
  zoomify: true,
  iiif: true,
  iip: true,
  krpano: true,
  "google-arts": true,
  loader: true,
} satisfies Record<ViewerSource["protocol"], true>;

export function isHandle(value: unknown): value is string {
  return typeof value === "string" && /^[\w-]{1,128}$/.test(value);
}

/** The binding decodes protocol fields and Rust validates their meaning.
 * Only loader capabilities require a matching announcement on this scan. */
function transportSource(source: unknown, handles: Set<string>): source is ViewerSource {
  if (
    !isRecord(source) ||
    typeof source.protocol !== "string" ||
    !Object.hasOwn(protocols, source.protocol)
  )
    return false;
  return (
    source.protocol !== "loader" ||
    (isHandle(source.handle) &&
      handles.has(source.handle) &&
      Array.isArray(source.levels) &&
      source.levels.length > 0 &&
      source.levels.length <= 64)
  );
}

function readEntry(value: unknown, handles: Set<string>): ViewerEntry | undefined {
  if (!isRecord(value)) return;
  if (value.kind === "link" && isSourceUrl(value.url)) return { kind: "link", url: value.url };
  if (value.kind !== "loaded" || !transportSource(value.source, handles)) return;
  if (value.descriptor_url === undefined) return { kind: "loaded", source: value.source };
  if (isSourceUrl(value.descriptor_url))
    return { kind: "loaded", descriptor_url: value.descriptor_url, source: value.source };
}

function readCatalog(
  value: unknown,
  pageUrl: string,
  handles: Set<string>,
  remaining: number,
): ViewerCatalog | undefined {
  if (
    !isRecord(value) ||
    value.page_url !== pageUrl ||
    !Array.isArray(value.entries) ||
    value.entries.length === 0 ||
    value.entries.length > remaining
  )
    return;
  const entries: ViewerEntry[] = [];
  for (const item of value.entries) {
    const entry = readEntry(item, handles);
    if (!entry) return;
    entries.push(entry);
  }
  return { page_url: pageUrl, entries };
}

function byteLength(catalog: ViewerCatalog, limit: number): number {
  try {
    const json = JSON.stringify(catalog);
    return json.length <= limit ? encoder.encode(json).byteLength : Infinity;
  } catch {
    // Structured-clone replies can contain cyclic or non-JSON protocol facts.
    return Infinity;
  }
}

/** Bound the total slots and UTF-8 bytes across this frame's catalogs. Keep
 * valid sequences intact, including repeated links and their original order. */
export function viewerCatalogs(
  inputs: unknown[],
  announced: unknown,
  pageUrl: string,
): ViewerCatalog[] {
  const handles = new Set(
    Array.isArray(announced) && announced.length <= MAX_VIEWER_IMAGES
      ? announced.filter(isHandle)
      : [],
  );
  const catalogs: ViewerCatalog[] = [];
  let remaining = MAX_VIEWER_IMAGES;
  let bytes = MAX_VIEWER_BYTES;
  for (const input of inputs) {
    const catalog = readCatalog(input, pageUrl, handles, remaining);
    if (!catalog) continue;
    const length = byteLength(catalog, bytes);
    if (length > bytes) continue;
    catalogs.push(catalog);
    bytes -= length;
    remaining -= catalog.entries.length;
  }
  return catalogs;
}

export function loaderHandles(catalog: ViewerCatalog): string[] {
  return catalog.entries.flatMap((entry) =>
    entry.kind === "loaded" && entry.source.protocol === "loader" ? [entry.source.handle] : [],
  );
}
