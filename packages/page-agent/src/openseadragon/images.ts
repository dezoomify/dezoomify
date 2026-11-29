import type { ViewerImage, ViewerItem } from "../viewers/adapter.ts";
import { address } from "../viewers/metadata.ts";
import type { PageObject } from "../viewers/page-object.ts";
import { type ScanState, scanLimits } from "../viewers/scan-state.ts";
import { viewerImage } from "../viewers/source.ts";
import { readTileSource } from "./metadata.ts";
import {
  type DeclaredPage,
  declaredPages,
  matchesSelectedDzi,
  type RetainedDescriptor,
  retainedDescriptor,
} from "./sequence.ts";
import { openTileSource } from "./session.ts";
import { usesDefaultTileLoading } from "./tile-loader.ts";

interface WorldImage {
  owner: PageObject;
  source: PageObject;
  descriptor?: RetainedDescriptor;
}

/** 1.x keeps one source on the viewer; 2.x+ gives each world item its own loader.
 * A sequence's index selects a declaration, not an index into the world. */
export function openSeadragonImages(
  viewer: PageObject,
  base: string,
  state: ScanState,
): ViewerItem[] {
  const world = viewer.reference("world");
  const items = world ? world.objects("_items", scanLimits.images) : [viewer];
  const loaded = items.flatMap((owner) => {
    const source = owner.reference("source");
    return source ? [{ owner, source, descriptor: retainedDescriptor(source, base) }] : [];
  });
  if (!world || !viewer.truthy("tileSources")) return loaded.map((item) => sourceImage(item));

  const sequence = viewer.matches("sequenceMode", true) && viewer.isArray("tileSources");
  // A non-sequence array opens a world of layers. Layers can be removed,
  // reordered or replaced independently of the configuration.
  if (!sequence && (loaded.length !== 1 || hasMultipleDeclarations(viewer)))
    return loaded.map((item) => sourceImage(item));

  const activeIndex = sequence ? viewer.number("_sequenceIndex", -1) : 0;
  const pages = declaredPages(viewer, base, state, loaded.length ? activeIndex : -1);
  const selected = pages.find((page) => page.index === activeIndex);
  const settled =
    loaded.length === 1 &&
    viewer.matches("_opening", false) &&
    viewer.matches("source", loaded[0].source.identity);
  const matches = new Map<DeclaredPage, ViewerImage>();
  const remaining: ViewerImage[] = [];
  for (const item of loaded) {
    const page = matchingPage(item, selected, pages, base, settled);
    if (page && !matches.has(page)) matches.set(page, sourceImage(item, page));
    else remaining.push(sourceImage(item));
  }
  return pages
    .flatMap<ViewerItem>((page) => {
      const item = matches.get(page);
      if (item) return [item];
      return sequence && page.followable && page.url ? [{ kind: "link", url: page.url }] : [];
    })
    .concat(remaining);
}

function hasMultipleDeclarations(viewer: PageObject): boolean {
  return viewer.isArray("tileSources") && viewer.reference("tileSources")?.number("length") !== 1;
}

function matchingPage(
  item: WorldImage,
  selected: DeclaredPage | undefined,
  pages: DeclaredPage[],
  base: string,
  settled: boolean,
): DeclaredPage | undefined {
  const url = item.descriptor?.url;
  const same = (page: DeclaredPage) =>
    item.source.identity === page.source || (!!url && url === page.url);
  if (selected && same(selected)) return selected;
  const exact = pages.find(same);
  if (exact || url || !selected || !settled) return exact;
  return matchesSelectedDzi(item.source, selected, pages, base) ? selected : undefined;
}

function sourceImage({ source, owner, descriptor }: WorldImage, page?: DeclaredPage): ViewerImage {
  // ImageTileSource keeps its original URL even when its display pyramid is
  // generated from canvases. Download the original rather than reading pixels.
  if (
    source.matches("type", "image") &&
    !source.has("getTileUrl") &&
    !source.has("downloadTileStart")
  )
    return {
      identity: source.identity,
      read({ base }) {
        const url = source.string("url");
        const width = source.number("width");
        const height = source.number("height");
        if (!url || !width || !height || source.matches("ready", false))
          throw new Error("image source is not ready");
        return {
          image: {
            url: address(url, base),
            width,
            height,
          },
        };
      },
    };
  const image = viewerImage(
    source.identity,
    (base) => openTileSource(source.identity, owner.identity, base),
    usesDefaultTileLoading(source.identity, owner.identity)
      ? (base) => readTileSource(source, base)
      : undefined,
  );
  const explicit = page?.url ?? (descriptor?.kind === "explicit" ? descriptor.url : undefined);
  const url = explicit ?? descriptor?.url;
  if (!url) return image;
  return {
    identity: source.identity,
    read(document) {
      try {
        const { entry } = image.read(document);
        return explicit || entry.source.protocol === "loader"
          ? { entry: { ...entry, descriptor_url: url } }
          : { entry };
      } catch (error) {
        if (!page?.followable) throw error;
        return { entry: { kind: "link", url } };
      }
    },
  };
}
