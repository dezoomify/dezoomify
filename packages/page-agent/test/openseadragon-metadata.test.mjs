import assert from "node:assert/strict";
import test from "node:test";
import { openSeadragonImages } from "../src/openseadragon/images.ts";
import { readTileSource } from "../src/openseadragon/metadata.ts";
import { retainedDescriptor } from "../src/openseadragon/sequence.ts";
import { PageObject } from "../src/viewers/page-object.ts";
import { ScanState } from "../src/viewers/scan-state.ts";

const documentUrl = "https://viewer.example/page?image=1#plate-2";
const snapshot = (source) => readTileSource(PageObject.from(source), documentUrl);
const dzi = () => ({
  width: 1024,
  height: 768,
  tileSize: 256,
  fileFormat: "png",
  tilesUrl: "./tiles/",
  tileOverlap: 1,
  minLevel: 0,
  maxLevel: 10,
});
const iiif = {
  width: 1024,
  height: 768,
  version: 3,
  protocol: "http://iiif.io/api/image",
  tileFormat: "png",
  tiles: [{ width: 256, height: 128, scaleFactors: [1, 2, 4] }],
};

test("ordinary image sources expose their original and reject missing or non-HTTP URLs", () => {
  const source = { type: "image", width: 5132, height: 2772, url: "./original.jpg" };
  const viewer = PageObject.from({ source });
  const state = new ScanState(documentUrl);
  const [image] = openSeadragonImages(viewer, documentUrl, state);
  const read = () => image.read({ documentUrl, base: documentUrl });
  assert.deepEqual(read().image, {
    url: "https://viewer.example/original.jpg",
    width: 5132,
    height: 2772,
  });
  for (const url of ["", "javascript:bad"]) {
    source.url = url;
    assert.throws(read);
  }
});

test("an inline DZI supplies detached geometry and its exact tile prefix", () => {
  const pageSource = dzi();
  pageSource.tilesUrl = "./tiles%2fproxy?filename=folder+1/image_files/";
  const source = snapshot(pageSource);
  pageSource.width = 1;
  pageSource.tilesUrl = "https://changed.example/";
  assert.deepEqual(source, {
    protocol: "dzi",
    base: "https://viewer.example/tiles%2fproxy?filename=folder+1/image_files/",
    size: { width: 1024, height: 768 },
    tile_size: 256,
    overlap: 1,
    format: "png",
  });
});

test("DZI keeps the exact separator before the level and defers per-tile query suffixes", () => {
  for (const prefix of ["/view?tile=", "/view?tile=/", "/tiles//", "/prefix-", "/tiles/."]) {
    assert.equal(snapshot({ ...dzi(), tilesUrl: prefix }).base, `https://viewer.example${prefix}`);
  }
  for (const queryParams of ["?token=%2B", ["?token=%2B"]]) {
    assert.throws(() => snapshot({ ...dzi(), queryParams }), /unsupported DZI/);
  }
});

test("snapshotting ignores getters and rejects an executable tile URL override", () => {
  const source = dzi();
  let calls = 0;
  Object.defineProperty(source, "getTileUrl", {
    configurable: true,
    get() {
      calls++;
      throw new Error("page getter must not run");
    },
  });
  assert.equal(snapshot(source).protocol, "dzi");
  assert.equal(calls, 0);
  Object.defineProperty(source, "getTileUrl", {
    value() {
      throw new Error("custom URL must not run");
    },
  });
  assert.throws(() => snapshot(source), /unsupported source/);
  assert.throws(() => snapshot({ ...dzi(), downloadTileStart() {} }), /unsupported source/);
});

test("malformed IIIF arrays cannot become partially valid snapshots", () => {
  const [tile] = iiif.tiles;
  for (const tiles of [[tile, null], [{ ...tile, scaleFactors: [1, "2"] }]]) {
    assert.throws(() => snapshot({ ...iiif, _id: "/iiif", tiles }));
  }
});

test("IIIF preserves the service ID and tiled geometry across viewer versions", () => {
  for (const key of ["@id", "_id", "id"]) {
    const source = snapshot({ ...iiif, [key]: "/iipsrv?IIIF=/a%2Bb/image.tif" });
    assert.deepEqual(source, {
      protocol: "iiif",
      id: "https://viewer.example/iipsrv?IIIF=/a%2Bb/image.tif",
      version: 3,
      size: { width: 1024, height: 768 },
      tiles: [{ width: 256, height: 128, scale_factors: [1, 2, 4] }],
      format: "png",
    });
  }
});

test("IIIF service identity preserves query paths and leaves ambiguous addresses anonymous", () => {
  const service = "https://viewer.example/plate";
  const query = "https://viewer.example/iipsrv?IIIF=scans/plate%2B1.tif";
  for (const [id, expected] of [
    [`${service}/info.json`, `${service}/info.json`],
    [query, `${query}/info.json`],
    [`${service}?signature=abc`, undefined],
    [`${query}&token=abc`, undefined],
    [`${service}#view`, undefined],
  ]) {
    assert.equal(
      retainedDescriptor(PageObject.from({ ...iiif, id }), documentUrl)?.url,
      expected,
      id,
    );
  }
});

test("a full-length tile prefix or IIIF service remains usable", () => {
  const url = "https://viewer.example/".padEnd(2048, "a");
  assert.equal(snapshot({ ...dzi(), tilesUrl: url }).base, url);
  assert.equal(snapshot({ ...iiif, id: url }).id, url);
});

test("Zoomify preserves its tile count and exact proxy tile prefix", () => {
  const viewer = {
    width: 512,
    height: 384,
    tileSize: 256,
    fileFormat: "jpg",
    imageSizes: [
      { x: 256, y: 192 },
      { x: 512, y: 384 },
    ],
    gridSize: [
      { x: 1, y: 1 },
      { x: 2, y: 2 },
    ],
    tilesUrl: "/proxy?filename=dir%2Fimage/",
  };
  const source = snapshot(viewer);
  assert.deepEqual(source, {
    protocol: "zoomify",
    base: "https://viewer.example/proxy?filename=dir%2Fimage/",
    size: { width: 512, height: 384 },
    tile_size: 256,
    tile_count: 5,
  });
  viewer.fileFormat = "jpeg";
  assert.throws(() => snapshot(viewer));
});

test("IIP preserves the server, image and ordered transforms", () => {
  const source = snapshot({
    width: 1024,
    height: 512,
    _tileWidth: 256,
    _tileHeight: 128,
    maxLevel: 2,
    iipsrv: "/images%2Fproxy",
    image: "scans/blue%2Bgreen+1.tif",
    transform: { twist: "1%2C2", contrast: 2 },
  });
  assert.deepEqual(source, {
    protocol: "iip",
    server: "https://viewer.example/images%2Fproxy",
    image: "scans/blue%2Bgreen+1.tif",
    transforms: "&CNT=2&CTW=1%2C2",
    size: { width: 1024, height: 512 },
    tile_size: { width: 256, height: 128 },
    levels: 3,
  });
});
