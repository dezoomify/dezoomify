import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "../../../../test/browser/fixtures.mjs";

const fixtures = new URL("../../../../test/browser/pages/", import.meta.url);
const origin = "https://viewer.fixture.test";

function prepare(mode) {
  const viewer = document.getElementById("viewer");
  const runtime = viewer.get("global");
  window.unsafeCalls = 0;
  const unsafe = () => {
    window.unsafeCalls++;
    throw new Error("unexpected page call");
  };
  window.fetch = unsafe;
  XMLHttpRequest.prototype.open = unsafe;
  window.genericAPI = { get: unsafe };
  document.body.appendChild(Object.assign(document.createElement("div"), { get: unsafe }));
  Object.defineProperty(window, "unsafeGetter", { get: unsafe });
  if (mode === "malformed") runtime.image.level.getArray()[0].tiledimagewidth = 0;
  else if (mode === "custom-path") runtime.customParseTilePath = unsafe;
  else if (mode === "getter") Object.defineProperty(runtime, "image", { get: unsafe });
  else {
    window.referenceFlood = Object.fromEntries(Array.from({ length: 20000 }, (_, i) => [i, i]));
    runtime.image.baseindex = 0;
    const levels = runtime.image.level.getArray();
    levels[0].flat.url = "%BASEDIR%large/%00h-%v.png?sig=exact%2B+value&v=two";
    levels.unshift({
      tiledimagewidth: "256",
      tiledimageheight: "256",
      flat: { url: "%BASEDIR%small/%h-%v.png" },
    });
    runtime.parsepath = (path) => path.replace("%BASEDIR%", "/images/");
  }
}

for (const mode of ["normalized", "malformed", "custom-path", "getter"]) {
  test(`krpano: ${mode}`, async ({ page, loadModule }) => {
    await page.route(`${origin}/**`, (route) => {
      const pathname = new URL(route.request().url()).pathname;
      if (route.request().isNavigationRequest())
        return route.fulfill({
          contentType: "text/html",
          body: readFileSync(new URL("memory-krpano.html", fixtures)),
        });
      assert.equal(pathname, "/private-runtime.js");
      return route.fulfill({
        contentType: "text/javascript",
        body: readFileSync(new URL("private-runtime.js", fixtures)),
      });
    });
    await page.goto(`${origin}/viewer.html?lang=en#scene`);
    await loadModule(page);
    await page.evaluate(prepare, mode);
    const inputs = await page.evaluate(async (mode) => {
      const { inputs } = await ViewerScanner.scanViewers();
      if (mode === "normalized") {
        const [level] = document.getElementById("viewer").get("global").image.level.getArray();
        level.tiledimagewidth = 1;
        level.flat.url = "/changed.png";
      }
      return inputs;
    }, mode);
    assert.equal(await page.evaluate(() => window.unsafeCalls), 0);
    if (mode !== "normalized") {
      assert.deepEqual(inputs, []);
      return;
    }
    assert.deepEqual(
      inputs.flatMap(({ entries }) => entries.map(({ source }) => source)),
      [
        {
          protocol: "krpano",
          tile_size: 256,
          base_index: 0,
          levels: [
            {
              width: 256,
              height: 256,
              shapes: [{ kind: "flat", url: `${origin}/images/small/%h-%v.png` }],
            },
            {
              width: 512,
              height: 512,
              shapes: [
                {
                  kind: "flat",
                  url: `${origin}/images/large/%00h-%v.png?sig=exact%2B+value&v=two`,
                },
              ],
            },
          ],
        },
      ],
    );
  });
}
