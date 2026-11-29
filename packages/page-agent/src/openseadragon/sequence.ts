import type { PageObject } from "../viewers/page-object.ts";
import type { ScanState } from "../viewers/scan-state.ts";

export interface DeclaredPage {
  index: number;
  source?: object;
  url?: string;
  followable: boolean;
}

export interface RetainedDescriptor {
  kind: "explicit" | "iiif-service";
  url: string;
}

function urlOf(value: string | undefined, base: string): string | undefined {
  const text = value?.trim();
  // OSD also accepts inline XML/JSON strings and callable source specifiers.
  if (!text || /^[<{[#]/.test(text) || /[<>\r\n\t]/.test(text)) return undefined;
  try {
    const url = new URL(text, base);
    if (
      ["http:", "https:"].includes(url.protocol) &&
      !url.username &&
      !url.password &&
      url.href.length <= 2048
    )
      return url.href;
  } catch {}
  return undefined;
}

function publicMetadata(options: PageObject): boolean {
  try {
    const headers = options.reference("ajaxHeaders");
    const cors = options.boundedString("crossOriginPolicy", 16)?.toLowerCase();
    return (
      (options.absent("ajaxWithCredentials") || options.matches("ajaxWithCredentials", false)) &&
      (options.absent("crossOriginPolicy") ||
        options.matches("crossOriginPolicy", false) ||
        options.matches("crossOriginPolicy", null) ||
        cors === "anonymous") &&
      (options.absent("ajaxHeaders") ||
        options.matches("ajaxHeaders", null) ||
        (!!headers && isOptions(headers) && headers.keys().length === 0))
    );
  } catch {
    return false;
  }
}

function isOptions(value: PageObject): boolean {
  if (typeof value.identity !== "object") return false;
  const prototype = Object.getPrototypeOf(value.identity);
  return !prototype || Object.getPrototypeOf(prototype) === null;
}

function declaredPage(
  sources: PageObject,
  key: number | string,
  index: number,
  base: string,
  publicViewer: boolean,
  mayPost: boolean,
): DeclaredPage {
  const value = sources.reference(key);
  // A TiledImage options record wraps the specifier in `tileSource`; `url`
  // on other objects may be an original image or a tile endpoint.
  const wrapper = value && isOptions(value) ? value : undefined;
  const raw = sources.boundedString(key, 2048) ?? wrapper?.boundedString("tileSource", 2048);
  const url = mayPost && raw?.includes("#") ? undefined : urlOf(raw, base);
  return {
    index,
    source: (wrapper?.reference("tileSource") ?? value)?.identity,
    url,
    followable: !!url && publicViewer && (!wrapper || publicMetadata(wrapper)),
  };
}

/** Read a finite prefix and the selected slot, retaining their original indexes. */
export function declaredPages(
  viewer: PageObject,
  base: string,
  state: ScanState,
  active: number,
): DeclaredPage[] {
  const array = viewer.isArray("tileSources");
  const sources = array ? viewer.reference("tileSources") : viewer;
  if (!sources) return [];
  const length = array ? sources.number("length") : 1;
  const count = Math.min(length, state.remainingImages());
  const publicViewer = publicMetadata(viewer);
  const mayPost =
    !viewer.absent("splitHashDataForPost") && !viewer.matches("splitHashDataForPost", false);
  const pages: DeclaredPage[] = [];
  if (count < length) state.truncate("image-limit");
  const read = (index: number) => {
    try {
      pages.push(
        declaredPage(sources, array ? index : "tileSources", index, base, publicViewer, mayPost),
      );
    } catch {
      state.diagnostics.rejected++;
      pages.push({ index, followable: false });
    }
  };
  // The selected page is inspected first even if only one reference remains.
  if (active >= 0 && active < length && count && state.takeReference()) read(active);
  for (let index = 0; index < length && pages.length < count; index++) {
    if (index === active) continue;
    if (!state.takeReference()) break;
    read(index);
  }
  return pages.sort((a, b) => a.index - b.index);
}

// A DZI request with a query may survive as the input of OSD's RegExp match.
function dziRequestUrl(source: PageObject, base: string): string | undefined {
  if (!source.isArray("queryParams")) return undefined;
  const query = source.reference("queryParams");
  const input = query?.boundedString("input", 2048);
  const start = input?.indexOf("?") ?? -1;
  return input &&
    start >= 0 &&
    query?.number("index", -1) === start &&
    query.matches(0, input.slice(start))
    ? urlOf(input, base)
    : undefined;
}

function iiifDescriptorUrl(source: PageObject, base: string): string | undefined {
  const id =
    source.boundedString("_id", 2048) ??
    source.boundedString("@id", 2048) ??
    source.boundedString("id", 2048);
  const service = urlOf(id, base);
  if (!service || service.includes("#")) return;
  const { origin } = new URL(service);
  const resource = service.slice(origin.length).replace(/\/+$/, "");
  const query = resource.indexOf("?");
  // Only a lone IIIF parameter is itself a service path. Keep its encoding intact.
  if (query >= 0 && !/^IIIF=[^&;?]+$/i.test(resource.slice(query + 1))) return;
  return urlOf(`${origin}${resource}${resource.endsWith("/info.json") ? "" : "/info.json"}`, base);
}

/** Service identity can match a declared IIIF page or identify an opaque
 * loader. A tile prefix or an original image URL does not identify a descriptor. */
export function retainedDescriptor(
  source: PageObject,
  base: string,
): RetainedDescriptor | undefined {
  const iiif =
    source.truthy("tileFormat") && source.matches("protocol", "http://iiif.io/api/image");
  const dzi = source.truthy("fileFormat") && source.reference("Image");
  if (!iiif && !dzi) return;
  const explicit =
    urlOf(source.boundedString("url", 2048), base) ?? (dzi && dziRequestUrl(source, base));
  if (explicit) return { kind: "explicit", url: explicit };
  if (iiif) {
    const url = iiifDescriptorUrl(source, base);
    if (url) return { kind: "iiif-service", url };
  }
}

function implicitPrefix(url: string | undefined): string | undefined {
  // The DZI configurator keeps a separate query suffix only after a descriptor
  // extension. A query such as ?Deepzoom=/book/folio.jp2.dzi is part of the prefix.
  if (!url || /\.(?:dzi|xml|js)\?/.test(url)) return undefined;
  return url.replace(/([^/]+?)(\.(?:dzi|xml|js)?(?:\?[^/]*)?)?\/?$/, "$1_files/");
}

/** Without a query suffix, OSD discards the DZI descriptor URL. Corroborate the selected declaration
 * against the native implicit tile prefix. An explicit tile base can be shared
 * by unrelated descriptors and supplies no such evidence. */
export function matchesSelectedDzi(
  source: PageObject,
  page: DeclaredPage,
  pages: DeclaredPage[],
  base: string,
): boolean {
  const image = source.reference("Image");
  const expected = implicitPrefix(page.url);
  return (
    !!expected &&
    !!image &&
    (image.absent("Url") || image.matches("Url", null) || image.matches("Url", "")) &&
    source.truthy("fileFormat") &&
    source.matches("queryParams", "") &&
    urlOf(source.boundedString("tilesUrl", 2048), base) === expected &&
    !pages.some((other) => other.url !== page.url && implicitPrefix(other.url) === expected)
  );
}
