import assert from "node:assert/strict";
import test from "node:test";
import { openSeadragonImages } from "../src/openseadragon/images.ts";
import { readTileSource } from "../src/openseadragon/metadata.ts";
import { PageObject } from "../src/viewers/page-object.ts";
import { ScanState } from "../src/viewers/scan-state.ts";

const documentUrl = "https://viewer.example/page?image=1#plate-2";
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
  const source = readTileSource(PageObject.from(pageSource), documentUrl);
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
    const source = PageObject.from({ ...dzi(), tilesUrl: prefix });
    assert.equal(readTileSource(source, documentUrl).base, `https://viewer.example${prefix}`);
  }
  for (const queryParams of ["?token=%2B", ["?token=%2B"]]) {
    const source = PageObject.from({ ...dzi(), queryParams });
    assert.throws(() => readTileSource(source, documentUrl), /unsupported DZI/);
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
  assert.equal(readTileSource(PageObject.from(source), documentUrl).protocol, "dzi");
  assert.equal(calls, 0);
  Object.defineProperty(source, "getTileUrl", {
    value() {
      throw new Error("custom URL must not run");
    },
  });
  assert.throws(() => readTileSource(PageObject.from(source), documentUrl), /unsupported source/);
  assert.throws(
    () => readTileSource(PageObject.from({ ...dzi(), downloadTileStart() {} }), documentUrl),
    /unsupported source/,
  );
});

test("malformed IIIF arrays cannot become partially valid snapshots", () => {
  const tile = { width: 256, scaleFactors: [1, 2, 4] };
  const source = { width: 1024, height: 768, tileFormat: "png", _id: "/iiif", version: 3 };
  for (const tiles of [[tile, null], [tile, 7], [{ ...tile, scaleFactors: [1, "2"] }]]) {
    assert.throws(() => readTileSource(PageObject.from({ ...source, tiles }), documentUrl));
  }
});

test("IIIF preserves the service ID and tiled geometry across viewer versions", () => {
  for (const key of ["@id", "_id", "id"]) {
    const source = {
      width: 1024,
      height: 768,
      version: 3,
      tileFormat: "png",
      [key]: "/iipsrv?IIIF=/a%2Bb/image.tif",
      tiles: [{ width: 256, height: 128, scaleFactors: [1, 2, 4] }],
    };
    const snapshot = readTileSource(PageObject.from(source), documentUrl);
    const id = "https://viewer.example/iipsrv?IIIF=/a%2Bb/image.tif";
    assert.deepEqual(snapshot, {
      protocol: "iiif",
      id,
      version: 3,
      size: { width: 1024, height: 768 },
      tiles: [{ width: 256, height: 128, scale_factors: [1, 2, 4] }],
      format: "png",
    });
  }
});

test("a full-length tile prefix or IIIF service remains usable", () => {
  const url = "https://viewer.example/".padEnd(2048, "a");
  const dziSource = PageObject.from({ ...dzi(), tilesUrl: url });
  assert.equal(readTileSource(dziSource, documentUrl).base, url);
  const iiif = PageObject.from({
    width: 512,
    height: 512,
    tileFormat: "jpg",
    id: url,
    tiles: [{ width: 256, scaleFactors: [1, 2] }],
  });
  assert.equal(readTileSource(iiif, documentUrl).id, url);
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
  const source = readTileSource(PageObject.from(viewer), documentUrl);
  assert.deepEqual(source, {
    protocol: "zoomify",
    base: "https://viewer.example/proxy?filename=dir%2Fimage/",
    size: { width: 512, height: 384 },
    tile_size: 256,
    tile_count: 5,
  });
  viewer.fileFormat = "jpeg";
  assert.throws(() => readTileSource(PageObject.from(viewer), documentUrl));
});

test("IIP preserves the server, image and ordered transforms", () => {
  const viewer = PageObject.from({
    width: 1024,
    height: 512,
    _tileWidth: 256,
    _tileHeight: 128,
    maxLevel: 2,
    iipsrv: "/images%2Fproxy",
    image: "scans/blue%2Bgreen+1.tif",
    transform: { twist: "1%2C2", contrast: 2 },
  });
  const source = readTileSource(viewer, documentUrl);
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
