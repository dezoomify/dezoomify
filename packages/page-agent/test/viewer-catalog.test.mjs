import assert from "node:assert/strict";
import test from "node:test";
import { ViewerCollector } from "../src/viewers/collector.ts";
import { PageObject } from "../src/viewers/page-object.ts";
import { ScanState, scanLimits } from "../src/viewers/scan-state.ts";
import { readViewerTile, registerViewer, releaseViewerTiles } from "../src/viewers/session.ts";

const doc = { URL: "https://reader.test/view", baseURI: "https://reader.test/book/" };

function book(active, length) {
  const canvas = {};
  const source = Object.assign(Object.create({ getLevelScale() {}, getNumTiles() {} }), {
    width: 256,
    height: 256,
    tileSize: 256,
    minLevel: 0,
    maxLevel: 8,
    fileFormat: "png",
    Image: { Url: null },
    tilesUrl: `${active}_files/`,
    queryParams: "",
  });
  const viewer = PageObject.from({
    canvas,
    viewport: {},
    innerTracker: { element: canvas },
    world: { _items: [{ source }] },
    source,
    _opening: false,
    sequenceMode: true,
    _sequenceIndex: active,
    tileSources: Array.from({ length }, (_, i) => `${i}.dzi`),
  });
  return {
    viewer,
    access: {
      element: (value) => (value?.identity === canvas ? canvas : undefined),
      document: () => doc,
    },
  };
}

test("a long book retains its active image and keeps the surviving pages in book order", async () => {
  const active = 170;
  for (const referencesLeft of [scanLimits.references, 1]) {
    const state = new ScanState(doc.URL);
    for (let n = referencesLeft; n < scanLimits.references; n++) state.takeReference();
    const { viewer, access } = book(active, 300);
    await new ViewerCollector(state, access).read(viewer, doc);
    const {
      inputs: [{ entries }],
      diagnostics,
    } = state.result();
    const count = Math.min(referencesLeft, scanLimits.images);
    assert.equal(entries.length, count);
    assert.deepEqual(
      entries.slice(0, -1).map((e) => e.url),
      Array.from({ length: count - 1 }, (_, i) => `${doc.baseURI}${i}.dzi`),
    );
    assert.equal(entries.at(-1).source.protocol, "dzi");
    assert.equal(entries.at(-1).descriptor_url, `${doc.baseURI}${active}.dzi`);
    assert.equal(diagnostics.loaded, 1);
    assert.equal(diagnostics.deferred, count - 1);
    assert.equal(diagnostics.truncated, true);
  }
});

test("viewer-only descriptor credentials keep unopened pages private", async () => {
  const { viewer, access } = book(1, 3);
  viewer.identity.ajaxHeaders = { Authorization: "not-for-export" };
  const state = new ScanState(doc.URL);
  await new ViewerCollector(state, access).read(viewer, doc);
  const scan = state.result();
  assert.equal(scan.diagnostics.deferred, 0);
  assert.equal(scan.diagnostics.loaded, 1);
  assert.equal(scan.inputs[0].entries[0].descriptor_url, `${doc.baseURI}1.dzi`);
  assert.ok(!JSON.stringify(scan).includes("not-for-export"));
});

test("a loader that exceeds the remaining catalog payload is retired", () => {
  const state = new ScanState(doc.URL);
  const catalog = { page_url: doc.URL, entries: [] };
  const metadata = {
    kind: "loaded",
    source: {
      protocol: "google-arts",
      asset_id: "item",
      title: "Book",
      base_url: doc.baseURI,
      token: "",
      tile_info: "",
    },
  };
  const overhead = JSON.stringify({ ...catalog, entries: [metadata] }).length;
  metadata.source.tile_info = "x".repeat(scanLimits.bytes - overhead - 16);
  const size = { width: 1, height: 1 };
  const entry = registerViewer(
    [{ level: 0, size, tile_size: size, grid_size: size, overlap: { width: 0, height: 0 } }],
    () => {
      throw new Error("discarded loader ran");
    },
  );
  const { handle } = entry.source;
  try {
    state.collectCatalog(doc.URL, [
      { kind: "link", url: `${doc.baseURI}appendix.dzi` },
      metadata,
      entry,
    ]);
    assert.deepEqual(state.inputs[0].entries, [metadata]);
    assert.equal(state.diagnostics.stopped, "payload-limit");
    assert.deepEqual(state.result().handles, []);
    assert.equal(
      readViewerTile({ handle, source_url: doc.URL, level: 0, column: 0, row: 0 }, size).error
        .blocked_reason,
      "source-document-lost",
    );
  } finally {
    releaseViewerTiles([handle]);
  }
});
