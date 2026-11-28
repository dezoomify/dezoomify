import type { ViewerCatalog, ViewerEntry } from "@dezoomify/wasm-bindings";
import { releaseViewerTiles } from "./session.ts";
import type { LoadedImage, ScanDiagnostics, ScanResult, StopReason } from "./types.ts";

export const scanLimits = {
  documents: 16,
  nodes: 5000,
  references: 12000,
  images: 100,
  bytes: 1024 * 1024,
  sliceSteps: 128,
} as const;

function yieldTask(): Promise<void> {
  return new Promise((resolve) => {
    // Posted-message tasks avoid background-tab timer throttling.
    const channel = new MessageChannel();
    channel.port1.onmessage = () => {
      channel.port1.close();
      channel.port2.close();
      resolve();
    };
    channel.port2.postMessage(null);
  });
}

/** One scan shares budgets across adapters and frames. Charge inspected work,
 * including failed probes, so hostile object graphs cannot replenish limits.
 * Yielding affects responsiveness only; elapsed time never selects findings. */
export class ScanState {
  readonly inputs: ViewerCatalog[] = [];
  readonly images: LoadedImage[] = [];
  readonly handles = new Set<string>();
  readonly diagnostics: ScanDiagnostics = {
    documents: 0,
    nodes: 0,
    references: 0,
    viewers: 0,
    loaded: 0,
    deferred: 0,
    probes: 0,
    rejected: 0,
    bytes: 0,
    truncated: false,
    elapsedMs: 0,
    versions: "",
    stopped: "",
    frames: [],
  };
  private readonly started = performance.now();
  private steps = 0;
  private readonly encoder = new TextEncoder();
  private readonly stops = new Set<StopReason>();

  readonly documentUrl: string;

  constructor(documentUrl: string) {
    this.documentUrl = documentUrl;
  }

  truncate(reason: StopReason): void {
    this.stops.add(reason);
    this.diagnostics.truncated = true;
    this.diagnostics.stopped = [...this.stops].join(",");
  }

  full(): boolean {
    if (this.diagnostics.references >= scanLimits.references) {
      this.truncate("reference-limit");
      return true;
    }
    if (this.remainingImages() === 0) {
      this.truncate("image-limit");
      return true;
    }
    return false;
  }

  remainingImages(): number {
    return (
      scanLimits.images - this.images.length - this.diagnostics.loaded - this.diagnostics.deferred
    );
  }

  /** Charge every inspected reference slot, including scalars and duplicates. */
  takeReference(): boolean {
    if (this.full()) return false;
    this.diagnostics.references++;
    return true;
  }

  async yieldSlice(): Promise<void> {
    if (++this.steps % scanLimits.sliceSteps === 0) await yieldTask();
  }

  collectImage(image: LoadedImage): void {
    if (this.images.some(({ url }) => url === image.url)) return;
    if (this.remainingImages()) this.images.push(image);
    else this.truncate("image-limit");
  }

  /** Takes ownership of all loaders. Reserve slots and bytes for loaded sources
   * before admitting links, then emit accepted entries in their viewer's order. */
  collectCatalog(pageUrl: string, entries: ViewerEntry[]): void {
    if (!entries.length) return;
    const catalog: ViewerCatalog = { page_url: pageUrl, entries: [] };
    const header = this.encoder.encode(JSON.stringify(catalog)).byteLength;
    const accepted = new Set<number>();
    for (const kind of ["loaded", "link"] as const) {
      for (const [index, entry] of entries.entries()) {
        if (entry.kind === kind && this.acceptEntry(entry, accepted.size ? 1 : header))
          accepted.add(index);
      }
    }
    if (accepted.size) {
      catalog.entries = entries.filter((_, i) => accepted.has(i));
      this.inputs.push(catalog);
    }
  }

  private acceptEntry(entry: ViewerEntry, overhead: number): boolean {
    const handle =
      entry.kind === "loaded" && entry.source.protocol === "loader"
        ? entry.source.handle
        : undefined;
    const bytes = this.entryCost(entry, overhead);
    if (bytes === undefined) {
      if (handle) releaseViewerTiles([handle]);
      return false;
    }
    this.diagnostics.bytes += bytes;
    if (entry.kind === "loaded") this.diagnostics.loaded++;
    else this.diagnostics.deferred++;
    if (handle) this.handles.add(handle);
    return true;
  }

  private entryCost(entry: ViewerEntry, overhead: number): number | undefined {
    if (!this.remainingImages()) {
      this.truncate("image-limit");
      return;
    }
    try {
      const bytes = this.encoder.encode(JSON.stringify(entry)).byteLength + overhead;
      if (this.diagnostics.bytes + bytes <= scanLimits.bytes) return bytes;
      this.truncate("payload-limit");
    } catch {
      this.diagnostics.rejected++;
    }
  }

  result(): ScanResult {
    this.diagnostics.elapsedMs = performance.now() - this.started;
    return {
      ok: true,
      documentUrl: this.documentUrl,
      inputs: this.inputs,
      images: this.images,
      handles: [...this.handles],
      diagnostics: this.diagnostics,
    };
  }
}
