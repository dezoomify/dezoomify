import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "../../../../test/browser/fixtures.mjs";
import {
  seadragonLibrary,
  seadragonVersions,
} from "../../../../test/browser/seadragon-fixture.mjs";

const origin = "https://viewer.fixture.test";
const base = `${origin}/books/`;
const tile = readFileSync(new URL("../../../../fixtures/tiles/0-0.png", import.meta.url));

async function serveBook(page, version, holdDescriptor) {
  const requests = [];
  await page.route(`${origin}/**`, async (route) => {
    const url = new URL(route.request().url());
    if (route.request().isNavigationRequest())
      return route.fulfill({
        contentType: "text/html",
        body: '<base href="/books/"><div id="book" style="width:256px;height:256px"></div>',
      });
    requests.push(url.href);
    if (url.pathname.endsWith(".dzi") || url.searchParams.get("Deepzoom")?.endsWith(".dzi")) {
      await holdDescriptor;
      return route.fulfill({
        contentType: "application/xml",
        body: `<Image xmlns="http://schemas.microsoft.com/deepzoom/2008" TileSize="256" Overlap="0" Format="png" ${url.pathname.includes("shared") ? 'Url="shared-a_files/"' : ""}><Size Width="256" Height="256"/></Image>`,
      });
    }
    return route.fulfill({ contentType: "image/png", body: tile });
  });
  await page.goto(`${origin}/reader/view`);
  await page.addScriptTag({
    content: seadragonLibrary(seadragonVersions.find((r) => r.version === version)),
  });
  return requests;
}

async function openBook({ active, sources, replace }) {
  const viewer = OpenSeadragon({
    id: "book",
    sequenceMode: true,
    initialPage: active,
    tileSources: sources,
    showNavigationControl: false,
    showSequenceControl: false,
    showReferenceStrip: false,
  });
  const opened = () => new Promise((resolve) => viewer.addOnceHandler("open", resolve));
  await opened();
  if (replace) {
    const next = opened();
    viewer.open(replace);
    await next;
  }
  const item = viewer.world.getItemAt(0);
  if (!item.getFullyLoaded())
    await new Promise((resolve) =>
      item.addHandler("fully-loaded-change", (event) => {
        if (event.fullyLoaded) resolve();
      }),
    );
  // The opaque loader is the only source of this book's authenticated pixels.
  if (replace) {
    const stamp = document.createElement("canvas");
    stamp.width = stamp.height = 1;
    const brush = stamp.getContext("2d");
    brush.fillStyle = "#123456";
    brush.fillRect(0, 0, 1, 1);
    viewer.imageLoader.addJob = ({ callback }) => callback(stamp);
  }
  let effects = 0;
  const unsafe = () => {
    effects++;
    throw new Error("scan invoked page code");
  };
  // Install traps after OSD has consumed its initializer.
  viewer.tileSources.push(
    {
      get tileSource() {
        return unsafe();
      },
    },
    unsafe,
    "<Image/>",
    '{"type":"image"}',
    { type: "image", url: "original.png" },
    "javascript:ignored",
    "https://user:password@viewer.fixture.test/private.dzi",
    {
      tileSource: "private.dzi",
      ajaxHeaders: {
        get Authorization() {
          return unsafe();
        },
      },
    },
  );
  Object.defineProperty(viewer.tileSources, viewer.tileSources.length, { get: unsafe });
  if ("splitHashDataForPost" in viewer) {
    viewer.splitHashDataForPost = true;
    viewer.tileSources.push("post.dzi#distinct-request-body");
  }
  Object.defineProperty(viewer, "currentPage", { get: unsafe });
  viewer.addHandler("open", unsafe);
  viewer.addHandler("page", unsafe);
  viewer.canvas.bookViewer = viewer;
  const position = () => JSON.stringify([viewer.viewport.getZoom(), viewer.viewport.getCenter()]);
  const before = position();
  window.bookUnchanged = () =>
    !effects && before === position() && viewer.world.getItemAt(0) === item;
  delete window.OpenSeadragon;
}

for (const version of ["2.4.2", "6.1.1"]) {
  test(`OpenSeadragon ${version} reads ordered sequence declarations without opening pages`, async ({
    page,
    loadModule,
  }) => {
    const requests = await serveBook(page, version);
    await loadModule(page);
    const active =
      version === "2.4.2"
        ? "?Deepzoom=/book/folio.jp2.dzi"
        : "plate.dzi?session=exact%2B+value&v=2";
    await page.evaluate(openBook, {
      active: 3,
      sources: ["cover.dzi", active, { tileSource: "other?view=1%2F2+3" }, active, "cover.dzi"],
    });
    const before = [...requests];
    const result = await page.evaluate(async () => {
      const scan = await ViewerScanner.scanViewers();
      ViewerScanner.releaseViewerTiles(scan.handles);
      return scan;
    });
    assert.deepEqual(requests, before);
    assert.equal(await page.evaluate(() => bookUnchanged()), true);
    assert.equal(result.inputs.length, 1);
    const [{ page_url, entries }] = result.inputs;
    assert.equal(page_url, page.url());
    assert.deepEqual(
      entries.map((e) => [e.kind, e.url ?? e.descriptor_url]),
      [
        ["link", `${base}cover.dzi`],
        ["link", base + active],
        ["link", `${base}other?view=1%2F2+3`],
        ["loaded", base + active],
        ["link", `${base}cover.dzi`],
      ],
    );
    assert.equal(entries[3].source.protocol, version === "2.4.2" ? "dzi" : "loader");
    if (version === "2.4.2")
      assert.equal(entries[3].source.base, `${base}?Deepzoom=/book/folio.jp2_files/`);
    assert.equal(result.diagnostics.loaded, 1);
    assert.equal(result.diagnostics.deferred, 4);
  });
}

const iiifId = `${base}iiif/plate`;
const serviceInfo = `${iiifId}/info.json`;
const explicitInfo = `${base}descriptor.json?edition=2`;
const queryService = `${base}iipsrv?IIIF=scans/plate%2B1.tif`;
for (const [name, request, descriptor, id = iiifId] of [
  ["matches a declared service descriptor", serviceInfo, serviceInfo],
  ["prefers a retained request URL over the service descriptor", explicitInfo, explicitInfo],
  ["identifies a private inline loader by its service", null, serviceInfo],
  ["keeps an existing info.json URL", null, serviceInfo, serviceInfo],
  ["preserves a lone IIIF query value", null, `${queryService}/info.json`, queryService],
  ["leaves a signed service anonymous", null, undefined, `${iiifId}?signature=abc`],
  ["leaves a multi-argument IIIF service anonymous", null, undefined, `${queryService}&token=abc`],
  ["leaves a service with a fragment anonymous", null, undefined, `${iiifId}#view`],
]) {
  test(`an IIIF book ${name}`, async ({ page, loadModule }) => {
    await serveBook(page, "6.1.1");
    const source = {
      "@context": "http://iiif.io/api/image/3/context.json",
      protocol: "http://iiif.io/api/image",
      id,
      type: "ImageService3",
      profile: "level2",
      width: 256,
      height: 256,
      tiles: [{ width: 256, scaleFactors: [1] }],
      ...(request === explicitInfo ? { url: request } : {}),
    };
    if (request) await page.route(request, (route) => route.fulfill({ json: source }));
    const first = request === explicitInfo ? serviceInfo : `${base}cover.dzi`;
    await page.evaluate(openBook, {
      active: 1,
      sources: [first, request ?? { tileSource: source, loadTilesWithAjax: true }],
    });
    await loadModule(page);
    const entries = await page.evaluate(async () => {
      const scan = await ViewerScanner.scanViewers();
      ViewerScanner.releaseViewerTiles(scan.handles);
      return scan.inputs.flatMap((input) => input.entries);
    });
    assert.deepEqual(
      entries.map((e) => [e.kind, e.url ?? e.descriptor_url]),
      [
        ["link", first],
        ["loaded", descriptor],
      ],
    );
    assert.equal(entries[1].source.protocol, request ? "iiif" : "loader");
  });
}

test("a later open with a shared tile base does not acquire the stale slot's descriptor", async ({
  page,
  loadModule,
}) => {
  await serveBook(page, "2.4.2");
  await loadModule(page);
  await page.evaluate(openBook, {
    active: 1,
    sources: ["cover.dzi", "shared-a.dzi"],
    replace: "shared-b.dzi",
  });
  const { entries, pixel } = await page.evaluate(async () => {
    const scan = await ViewerScanner.scanViewers();
    const [{ entries, page_url }] = scan.inputs;
    try {
      const tile = await ViewerScanner.readViewerTile(
        { handle: entries.at(-1).source.handle, source_url: page_url, level: 0, column: 0, row: 0 },
        { width: 1, height: 1 },
      );
      return { entries, pixel: [...new Uint8Array(tile.buffer)] };
    } finally {
      ViewerScanner.releaseViewerTiles(scan.handles);
    }
  });
  assert.deepEqual(
    entries.map((e) => [e.kind, e.url ?? e.descriptor_url]),
    [
      ["link", `${base}cover.dzi`],
      ["link", `${base}shared-a.dzi`],
      ["loaded", undefined],
    ],
  );
  assert.equal(entries[2].source.protocol, "loader");
  assert.deepEqual(pixel, [0x12, 0x34, 0x56, 255]);
});

test("a book exposes its declared order while the first descriptor is still opening", async ({
  page,
  loadModule,
}) => {
  const gate = Promise.withResolvers();
  const requests = await serveBook(page, "2.4.2", gate.promise);
  await loadModule(page);
  try {
    const requested = page.waitForRequest(`${base}plate.dzi`);
    await page.evaluate(() => {
      const viewer = OpenSeadragon({
        id: "book",
        sequenceMode: true,
        tileSources: ["cover.dzi", "plate.dzi"],
        initialPage: 1,
        showSequenceControl: false,
        showNavigationControl: false,
      });
      viewer.canvas.bookViewer = viewer;
      window.bookOpened = new Promise((resolve) => viewer.addOnceHandler("open", resolve));
    });
    await requested;
    const scan = await page.evaluate(() => ViewerScanner.scanViewers());
    assert.deepEqual(scan.inputs, [
      {
        page_url: page.url(),
        entries: [
          { kind: "link", url: `${base}cover.dzi` },
          { kind: "link", url: `${base}plate.dzi` },
        ],
      },
    ]);
    assert.equal(scan.diagnostics.loaded, 0);
    assert.deepEqual(scan.handles, []);
    assert.deepEqual(requests, [`${base}plate.dzi`]);
  } finally {
    gate.resolve();
    await page.evaluate(async () => {
      await window.bookOpened;
    });
  }
});
