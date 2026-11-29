import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "../../../../test/browser/fixtures.mjs";

const cases = JSON.parse(
  readFileSync(new URL("../../../../test/browser/corpus/openlayers/cases.json", import.meta.url)),
);
const tile = readFileSync(new URL("../../../../fixtures/tiles/0-0.png", import.meta.url));
function createViewer(fixture) {
  const ol = OpenLayersFixture;
  const image = fixture.protocol !== "wms";
  const options = {
    size: [fixture.width, fixture.height],
    tileSize: fixture.tileSize,
    crossOrigin: "Anonymous",
  };
  const source =
    fixture.protocol === "iiif"
      ? new ol.IIIF({
          ...options,
          resolutions: fixture.resolutions,
          version: 2,
          format: "png",
          supports: ["regionByPx", "sizeByW"],
          url: `${location.origin}/iiif`,
        })
      : fixture.protocol === "zoomify"
        ? new ol.Zoomify({ ...options, url: `${location.origin}/zoomify/` })
        : new ol.TileWMS({ url: `${location.origin}/wms`, params: { LAYERS: "maps" } });
  const element = document.getElementById("viewer");
  const map = new ol.Map({
    target: element,
    layers: [
      new ol.LayerGroup({ layers: [new ol.TileLayer({ source }), new ol.TileLayer({ source })] }),
    ],
    view: new ol.View({
      center: image ? [fixture.width / 2, -fixture.height / 2] : [0, 0],
      resolution: image ? 16 : 10000,
    }),
  });
  // Match eMuseum's element data store while hiding the library namespace.
  if (fixture.ownership === "element-data") element.jQueryCorpusData = { map };
  else window.corpusMap = map;
  const position = () => JSON.stringify([map.getView().getCenter(), map.getView().getResolution()]);
  const before = position();
  window.corpusViewportUnchanged = () => before === position();
  window.corpusSuspendLoading = () => {
    source.setTileLoadFunction((tile) => {
      window.corpusFinishLoading = () =>
        new Promise((resolve, reject) => {
          const image = tile.getImage();
          image.addEventListener("load", () => resolve(image.naturalWidth), { once: true });
          image.addEventListener("error", reject, { once: true });
          image.src = `${location.origin}/viewer-cache.png`;
        });
    });
  };
  window.OpenLayersFixture = undefined;
}

for (const runtime of ["ol6", "ol"]) {
  for (const fixture of cases) {
    test(`${runtime}: ${fixture.name}`, async ({ page, loadModule }) => {
      await page.route("https://viewer.fixture.test/**", (route) => {
        if (route.request().isNavigationRequest())
          return route.fulfill({
            contentType: "text/html",
            body: '<div id="viewer" style="width:600px;height:500px"></div>',
          });
        return route.fulfill({ contentType: "image/png", body: tile });
      });
      await page.goto(`https://viewer.fixture.test/${fixture.name}`);
      await loadModule(page, `/test/browser/openlayers-${runtime}.ts`);
      await page.evaluate(createViewer, fixture);
      await loadModule(page);
      const result = await page.evaluate(() => ViewerScanner.scanViewers());
      if (fixture.protocol === "wms") {
        assert.equal(result.inputs.length, 0, "geographic WMS has no finite image pyramid");
        return;
      }
      assert.deepEqual(
        result.inputs.map(({ page_url }) => page_url),
        [page.url()],
      );
      assert.equal(result.inputs[0].entries.length, 1);
      const observed = result.inputs[0].entries[0].source;
      assert.equal(observed.protocol, "loader");
      const largest = observed.levels.at(-1);
      assert.deepEqual(largest.size, { width: fixture.width, height: fixture.height });
      assert.deepEqual(largest.tile_size, {
        width: fixture.tileSize,
        height: fixture.tileSize,
      });
      const loaded = await page.evaluate(
        async ({ handle, level, size, tileSize }) => {
          const request = { handle, source_url: location.href, level, column: 0, row: 0 };
          const extent = { width: 256, height: 256 };
          const x = Math.ceil(size.width / tileSize) - 1;
          const y = Math.ceil(size.height / tileSize) - 1;
          const width = size.width - x * tileSize;
          const height = size.height - y * tileSize;
          const edgeRequest = { ...request, column: x, row: y };
          const edges = [];
          // A second read must leave the cached drawable usable by its viewer.
          for (let attempt = 0; attempt < 2; attempt++) {
            const edge = await ViewerScanner.readViewerTile(edgeRequest, { width, height });
            if (!edge.ok) throw new Error(JSON.stringify(edge));
            edges.push({
              size: [edge.width, edge.height],
              pixel: [...new Uint8Array(edge.buffer, 0, 4)],
            });
          }
          corpusSuspendLoading();
          const pending = ViewerScanner.readViewerTile(request, extent);
          ViewerScanner.releaseViewerTiles([handle]);
          return {
            edges,
            cancelled: await pending,
            viewerTileWidth: await corpusFinishLoading(),
            retired: await ViewerScanner.readViewerTile(request, extent),
          };
        },
        {
          handle: observed.handle,
          level: largest.level,
          size: largest.size,
          tileSize: fixture.tileSize,
        },
      );
      assert.equal(loaded.retired.error?.blocked_reason, "source-document-lost");
      assert.equal(loaded.cancelled.error?.kind, "cancelled");
      assert.equal(
        loaded.viewerTileWidth,
        256,
        "cancelling the download leaves the viewer able to finish loading",
      );
      const edge = {
        size: [
          ((fixture.width - 1) % fixture.tileSize) + 1,
          ((fixture.height - 1) % fixture.tileSize) + 1,
        ],
        pixel: [196, 48, 48, 255],
      };
      assert.deepEqual(loaded.edges, [edge, edge]);
      assert.equal(await page.evaluate(() => corpusViewportUnchanged()), true);
    });
  }
}
