import type { Size, ViewerSource } from "@dezoomify/wasm-bindings";
import type { PageObject } from "./page-object.ts";

export interface SourceGeometry {
  size: Size;
  tileSize: Size;
  format: string;
}

const maxAddressLength = 2048;

export function address(value: string, baseURI: string): string {
  return httpAddress(value, baseURI, maxAddressLength);
}

function httpAddress(value: string, baseURI: string, limit: number): string {
  const url = new URL(value, baseURI);
  if (url.href.length > limit || !["http:", "https:"].includes(url.protocol))
    throw new Error("unsupported address");
  return url.href;
}

export function geometry(source: PageObject): SourceGeometry {
  const dimensions = source.reference("dimensions");
  const width = dimensions?.number("x", source.number("width")) ?? source.number("width");
  const height = dimensions?.number("y", source.number("height")) ?? source.number("height");
  if (!width || !height || source.matches("ready", false) || source.has("downloadTileStart"))
    throw new Error("unsupported source");
  const format = source.string(
    "fileFormat",
    source.string("tileFormat", source.string("format", "jpg")),
  );
  if (!/^[a-z0-9]{1,64}$/i.test(format)) throw new Error("unsupported format");
  return {
    size: { width, height },
    format,
    tileSize: {
      width: source.number("_tileWidth", source.number("tileSize")),
      height: source.number("_tileHeight", source.number("tileSize")),
    },
  };
}

export function readTiledSource(
  source: PageObject,
  { size, tileSize, format }: SourceGeometry,
  baseURI: string,
  tilesUrl = source.string("tilesUrl"),
): Extract<ViewerSource, { protocol: "dzi" | "zoomify" }> {
  if (!tileSize.width || tileSize.width !== tileSize.height) throw new Error("unsupported tiles");
  const base = tilePrefix(tilesUrl, baseURI);
  if (source.isArray("imageSizes")) {
    if (format !== "jpg") throw new Error("unsupported Zoomify format");
    const tileCount = source
      .objects("gridSize", 33)
      .reduce((total, grid) => total + grid.number("x") * grid.number("y"), 0);
    if (!tileCount || !Number.isSafeInteger(tileCount))
      throw new Error("unsupported Zoomify tile count");
    return {
      protocol: "zoomify",
      base,
      size,
      tile_size: tileSize.width,
      tile_count: tileCount,
    };
  }
  if (
    source.arrayLength("displayRects", 256) ||
    source.queryPresent("queryParams") ||
    source.number("minLevel") !== 0 ||
    source.number("maxLevel") !== Math.ceil(Math.log2(Math.max(size.width, size.height)))
  )
    throw new Error("unsupported DZI pyramid");
  return {
    protocol: "dzi",
    base,
    size,
    tile_size: tileSize.width,
    overlap: source.number("tileOverlap"),
    format,
  };
}

// The viewer appends the tile name before URL resolution. Keep empty and
// dot-ending relative prefixes from resolving as if they were complete URLs.
function tilePrefix(value: string, baseURI: string): string {
  const url = httpAddress(`${value}0`, baseURI, maxAddressLength + 1);
  if (!url.endsWith("0")) throw new Error("unsupported tile prefix");
  return url.slice(0, -1);
}
