import type { Size, ViewerTileRequest } from "@dezoomify/wasm-bindings";
import type { LoadedImage } from "./loaded-image.ts";
import type { SourceRequest } from "./source-operations.ts";

export type SourceQuery =
  | { kind: "http"; request: SourceRequest }
  | { kind: "original-image"; viewerImages: LoadedImage[] }
  | { kind: "canvas" }
  | { kind: "open-viewer"; viewer: string }
  | { kind: "tile"; viewer: string; request: ViewerTileRequest; extent: Size };

export type SourceMessage =
  | { type: "read"; id: number; query: SourceQuery }
  | { type: "cancel"; id: number };

export function sourcePortName(token: string) {
  return `dezoomify-source:${token}`;
}
