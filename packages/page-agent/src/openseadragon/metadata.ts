import type { ViewerIiifTile, ViewerSource } from "@dezoomify/wasm-bindings";
import { address, geometry, readTiledSource, type SourceGeometry } from "../viewers/metadata.ts";
import type { PageObject } from "../viewers/page-object.ts";

type IiifSource = Extract<ViewerSource, { protocol: "iiif" }>;

function readIiifTile(tile: PageObject): ViewerIiifTile {
  return {
    width: tile.number("width"),
    height: tile.number("height", tile.number("width")),
    scale_factors: tile.scaleFactors("scaleFactors"),
  };
}

function readIiifSource(
  source: PageObject,
  { size, format }: SourceGeometry,
  baseURI: string,
): IiifSource {
  const version = source.number("version", 2);
  if (
    (version !== 2 && version !== 3) ||
    source.matches("isLevel0", true) ||
    (source.truthy("tileQuality") && !source.matches("tileQuality", "default"))
  )
    throw new Error("unsupported IIIF service");
  const id = address(iiifId(source), baseURI);
  const tiles = source.objects("tiles", 64).map(readIiifTile);
  if (!tiles.length) throw new Error("untiled IIIF");
  return { protocol: "iiif", id, version, size, tiles, format };
}

function readIipSource(
  source: PageObject,
  { size, tileSize, format }: SourceGeometry,
  baseURI: string,
): Extract<ViewerSource, { protocol: "iip" }> {
  if (
    !["jpg", "jpeg"].includes(format) ||
    !tileSize.width ||
    !tileSize.height ||
    source.number("maxLevel") > 31
  )
    throw new Error("unsupported IIP pyramid");
  const server = address(source.string("iipsrv"), baseURI);
  const image = source.string("image");
  const transforms = readIipTransforms(source.reference("transform"));
  return {
    protocol: "iip",
    server,
    image,
    transforms,
    size,
    tile_size: tileSize,
    levels: source.number("maxLevel") + 1,
  };
}

function readIipTransforms(transform: PageObject | undefined): string {
  if (!transform) return "";
  for (const key of transform.keys()) {
    if (key !== "contrast" && key !== "twist" && transform.truthy(key))
      throw new Error("unsupported IIP transform");
  }
  // The viewer emits CNT before CTW regardless of the options' insertion order.
  const contrast = transform.scalar("contrast", 256);
  const twist = transform.scalar("twist", 256);
  return (
    (contrast === undefined ? "" : `&CNT=${contrast}`) +
    (twist === undefined ? "" : `&CTW=${twist}`)
  );
}

function iiifId(source: PageObject): string {
  return source.string("_id") || source.string("@id") || source.string("id");
}

export function readTileSource(source: PageObject, baseURI: string) {
  if (source.has("getTileUrl")) throw new Error("unsupported source");
  const shape = geometry(source);
  if (source.truthy("tilesUrl") && source.truthy("fileFormat"))
    return readTiledSource(source, shape, baseURI);
  if (source.truthy("tileFormat") && iiifId(source)) return readIiifSource(source, shape, baseURI);
  if (source.truthy("iipsrv") && source.truthy("image"))
    return readIipSource(source, shape, baseURI);
  throw new Error("unsupported protocol");
}
