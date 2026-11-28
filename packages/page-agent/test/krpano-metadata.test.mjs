import assert from "node:assert/strict";
import test from "node:test";
import { readTileSource } from "../src/krpano/metadata.ts";
import { PageObject } from "../src/viewers/page-object.ts";

test("krpano preserves detached levels and exact tile templates after the page changes", () => {
  const level = {
    tiledimagewidth: "512",
    tiledimageheight: "256",
    flat: { url: "tiles/%00h-%v.png?token=one%2Btwo+three&v=two" },
  };
  const image = { tilesize: 256, baseindex: 0, level: { getArray: () => [level] } };
  const runtime = { parsepath: (url) => url };
  const source = readTileSource(
    PageObject.from(runtime),
    PageObject.from(image),
    "https://viewer.example/page",
  );
  level.tiledimagewidth = "1";
  level.flat.url = "https://changed.example/";
  assert.deepEqual(source, {
    protocol: "krpano",
    tile_size: 256,
    base_index: 0,
    levels: [
      {
        width: 512,
        height: 256,
        shapes: [
          {
            kind: "flat",
            url: "https://viewer.example/tiles/%00h-%v.png?token=one%2Btwo+three&v=two",
          },
        ],
      },
    ],
  });
});
