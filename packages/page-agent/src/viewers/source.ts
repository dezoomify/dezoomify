import type { ViewerLevel, ViewerSource } from "@dezoomify/wasm-bindings";
import type { ViewerImage } from "./adapter.ts";
import { registerViewer, type ViewerLoader } from "./session.ts";

export interface LiveViewerSource {
  levels: ViewerLevel[];
  load: ViewerLoader;
}

/** Describe an identified source without opening a session until read. Prefer
 * detached metadata when available; an unsupported projection falls back to the
 * library's live source. The collector owns deduplication and handle release. */
export function viewerImage(
  identity: object,
  open: (base: string) => LiveViewerSource,
  metadata?: (base: string) => Exclude<ViewerSource, { protocol: "loader" }>,
) {
  return {
    identity,
    read({ base }) {
      if (metadata) {
        try {
          return { entry: { kind: "loaded", source: metadata(base) } };
        } catch {
          // Source-specific URLs and loaders must retain their native behavior.
        }
      }
      const source = open(base);
      return { entry: registerViewer(source.levels, source.load) };
    },
  } satisfies ViewerImage;
}
