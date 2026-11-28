import type { ViewerCatalog, ViewerEntry } from "@dezoomify/wasm-bindings";

/** Candidate original image discovered in an inspected viewer. */
export interface LoadedImage {
  url: string;
  width: number;
  height: number;
}

export type ViewerEvidence = { entry: ViewerEntry } | { image: LoadedImage };

export type StopReason =
  | "image-limit"
  | "payload-limit"
  | "frame-limit"
  | "node-limit"
  | "reference-limit";

export interface ScanDiagnostics {
  documents: number;
  nodes: number;
  references: number;
  viewers: number;
  loaded: number;
  deferred: number;
  probes: number;
  rejected: number;
  bytes: number;
  truncated: boolean;
  elapsedMs: number;
  versions: string;
  stopped: string;
  frames: string[];
}

export interface ScanResult {
  ok: true;
  documentUrl: string;
  inputs: ViewerCatalog[];
  images: LoadedImage[];
  handles: string[];
  /** Job-scoped page channel for live tile requests, generated and attached
   * by the host after a scan finds handles; absent if it found none. */
  channelId?: string;
  diagnostics: ScanDiagnostics;
}

export type PageRealm = Window & typeof globalThis;
