import { expect, test } from "../../../../test/browser/fixtures.mjs";
import { decodePngPixels, pixelAt } from "../../../../test/support/png.mjs";

async function barPixels(track) {
  const screenshot = decodePngPixels(await track.screenshot({ scale: "css" }));
  const centerY = Math.floor(screenshot.height / 2);
  return {
    background: pixelAt(screenshot, 0, 0),
    row: Array.from({ length: screenshot.width }, (_, x) => pixelAt(screenshot, x, centerY)),
  };
}

function colorDistance(a, b) {
  return Math.max(...a.slice(0, 3).map((value, channel) => Math.abs(value - b[channel])));
}

async function paintedRuns(track) {
  const { background, row } = await barPixels(track);
  const painted = row.map((pixel) => colorDistance(pixel, background) > 10);
  return painted.filter((fill, x) => fill && !painted[x - 1]).length;
}

test("tile progress stays solid at high density and separates tiles when there is room", async ({
  page,
  baseURL,
  loadModule,
}) => {
  await page.emulateMedia({ colorScheme: "dark", reducedMotion: "reduce" });
  await page.setViewportSize({ width: 1280, height: 720 });
  await page.goto(`${baseURL}/__agent/test/browser/index.html`);
  await page.setContent('<main class="dz-main"><div id="source-test"></div></main>');
  await loadModule(page, "/test/browser/source-view.ts");

  const render = (total) =>
    page.evaluate((total) => {
      const { renderView, presentProgress } = window.sourceTest;
      const progress = { phase: "acquisition", completed: 38, active_tiles: 12, total };
      renderView(document.querySelector("#source-test"), presentProgress(progress), {});
    }, total);
  const bar = page.getByRole("progressbar");

  await render(384);
  await expect(bar).toHaveAttribute("aria-valuetext", "38 done, 12 in progress, 334 remaining");
  const { row } = await barPixels(bar);
  const ranges = [
    [0.02, 0.08],
    [0.105, 0.12],
    [0.2, 0.95],
  ];
  const colors = ranges.map(([start, end]) => {
    const band = row.slice(Math.ceil(start * row.length), Math.floor(end * row.length));
    expect(Math.max(...band.map((pixel) => colorDistance(pixel, band[0])))).toBeLessThanOrEqual(2);
    return band[0];
  });
  expect(colorDistance(colors[0], colors[1])).toBeGreaterThan(10);
  expect(colorDistance(colors[1], colors[2])).toBeGreaterThan(10);
  expect(colorDistance(colors[2], colors[0])).toBeGreaterThan(10);

  await render(100);
  await expect.poll(() => paintedRuns(bar)).toBe(100);
  await page.setViewportSize({ width: 375, height: 720 });
  await expect.poll(() => paintedRuns(bar)).toBe(1);
  await page.setViewportSize({ width: 1280, height: 720 });
  await expect.poll(() => paintedRuns(bar)).toBe(100);
});
