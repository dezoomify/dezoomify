// Real-webapp E2E (Chromium): open the actual website served on loopback,
// paste a fixture-server zoomable image URL, let the shared async WASM function
// discover and download the tiles, then save real bytes and verify the PNG.
const { test, expect, chromium } = require("@playwright/test");
const fs = require("node:fs");
const path = require("node:path");
const assert = require("node:assert/strict");
// Match the in-process fixture server's native ESM loading of these helpers.
let replayUrl;
test.beforeAll(async () => {
  ({ replayUrl } = await import("../../../../test/fixture-files.mjs"));
});
const {
  assertSavedPyramid,
  decodePngPixels,
  decodePngSize,
  pixelAt,
} = require("../../../../test/support/png.mjs");

const ADDR = process.env.DEZOOMIFY_E2E_ADDR;
const { formats } = require("../../../../test/support/formats.cjs");
const { chooseFixtureImages } = require("../../../../test/support/image-choice.mjs");
const {
  relayFixtureRequest,
  startPublicFixtureSource,
} = require("../../../../test/support/public-relay.mjs");

for (const colorScheme of ["light", "dark"]) {
  test(`page text and navigation links have AA contrast in ${colorScheme} mode`, async ({ page }) => {
    await page.emulateMedia({ colorScheme });
    await page.goto(`${ADDR}/`);
    await expect(page.getByRole("button", { name: "More links", exact: true })).toBeVisible();
    const pairs = await page.locator("body").evaluate((body) => {
      const page = getComputedStyle(body);
      const nav = getComputedStyle(body.querySelector(".dz-nav"));
      const link = getComputedStyle(body.querySelector(".help-link"));
      const navBackgrounds = nav.backgroundImage.match(/rgba?\([^)]+\)/g) ?? [nav.backgroundColor];
      return [
        ["text", page.color, page.backgroundColor],
        ...navBackgrounds.map((background) => ["link", link.color, background]),
      ];
    });
    const luminance = (color) => {
      const [r, g, b] = color.match(/[\d.]+/g).slice(0, 3).map((channel) => {
        const value = Number(channel) / 255;
        return value <= 0.04045 ? value / 12.92 : ((value + 0.055) / 1.055) ** 2.4;
      });
      return 0.2126 * r + 0.7152 * g + 0.0722 * b;
    };
    for (const [role, color, surface] of pairs) {
      const foreground = luminance(color), background = luminance(surface);
      const contrast = (Math.max(foreground, background) + 0.05) /
        (Math.min(foreground, background) + 0.05);
      expect(contrast, `${role}: ${color} on ${surface}`).toBeGreaterThanOrEqual(4.5);
    }
  });
}

test("website saves a no-CORS ZIF URL through real public-data relay policies", async () => {
  const source = await startPublicFixtureSource();
  const resource = "/fixtures/zif/approximate-direct/image.zif";
  const publicUrl = source.publicOrigin + resource;
  let browser;
  try {
    const fullFile = await fetch(source.origin + resource);
    assert.equal(fullFile.status, 400, "the source refuses unbounded full-file GETs");
    assert.equal(fullFile.headers.get("access-control-allow-origin"), null);
    await fullFile.arrayBuffer();
    browser = await chromium.launch({ args: [
      `--host-resolver-rules=MAP source.test 127.0.0.1:${source.port}`,
      "--no-proxy-server",
    ] });
    const page = await browser.newPage({ acceptDownloads: true });
    const relayed = [];
    const directFailures = [];
    page.on("requestfailed", (request) => {
      if (request.url() === publicUrl) directFailures.push(request.failure().errorText);
    });
    await page.route("**/api/proxy", (route) => relayFixtureRequest(route, source, ADDR, relayed));
    await page.goto(`${ADDR}/`);
    await page.locator("#dz-url-input").fill(publicUrl);
    await page.getByRole("button", { name: /find image/i }).click();
    await expect(page.locator(".dz-completed-section, .dz-error-section, .dz-retry-section"))
      .toBeVisible({ timeout: 60000 });
    const diagnostics = await page.locator("#dz-job-diagnostics").textContent();
    await expect(page.locator(".dz-completed-section"), JSON.stringify({
      relayed, diagnostics: diagnostics.split("\nTimeline")[0],
    }))
      .toBeVisible({ timeout: 1000 });
    const pending = page.waitForEvent("download");
    await page.getByRole("button", { name: "Save image" }).click();
    assertSavedPyramid(fs.readFileSync(await (await pending).path()), 2);

    assert.ok(directFailures.length > 0, "the browser cannot read the separate source without CORS");
    assert.ok(source.requests.some(({ origin, range }) => origin === ADDR && range === "bytes=0-15"),
      "direct requests really reach the separate source before relay fallback");
    assert.ok(relayed.every(({ target, status, range }) => target === publicUrl &&
      (range === undefined ? status === 400 : status === 206 && /^bytes=\d+-\d+$/.test(range))),
      "only exact byte ranges succeed; discovery's unbounded guesses are refused");
    assert.ok(relayed.some(({ range }) => range === "bytes=0-15"), "relay reads container metadata");
    assert.ok(relayed.some(({ range }) => range && Number(range.match(/\d+/)[0]) >= 9 * 1024 * 1024),
      "relay reaches the metadata index beyond the full-file metadata limit");
    assert.equal(relayed.filter(({ jpeg }) => jpeg).length, 4,
      "all four encoded tile ranges pass through the real relay");
  } finally {
    await browser?.close();
    await source.close();
  }
});

test("the archive is linked from help and the mobile navigation works in French", async ({ page }) => {
  const archive = "https://dezoomify-legacy.ophir.dev/";
  await page.addInitScript(() => {
    Object.defineProperty(navigator, "languages", { get: () => ["fr-FR"] });
  });
  await page.goto(`${ADDR}/`);
  await page.setViewportSize({ width: 320, height: 600 });
  const more = page.getByRole("button", { name: "Autres liens" });
  const nav = page.getByRole("navigation", { name: "Navigation principale" });
  for (const name of ["Extension de navigateur", "Application de bureau", "Aide", "Faire un don"]) {
    await expect(nav.getByRole("link", { name, exact: true })).toBeInViewport({ ratio: 1 });
  }
  await expect(page.locator('a[href^="https://dezoomify-legacy.ophir.dev"], a[href^="/legacy"]'))
    .toHaveCount(0);
  await more.focus();
  await page.keyboard.press("Enter");
  const faq = page.getByRole("link", { name: "Questions fréquentes" });
  await expect(faq).toBeVisible();
  await page.keyboard.press("Escape");
  await expect(faq).toBeHidden();
  await expect(more).toBeFocused();
  await expect(page.locator("#dz-url-input")).toBeVisible();
  for (const topic of ["website", "troubleshooting"]) {
    await page.goto(`${ADDR}/help/${topic}.html`);
    await expect(page.getByRole("link", { name: /archived Dezoomify website/i }))
      .toHaveAttribute("href", archive);
  }
});

for (const [locale, width, moreName] of [["de", 320, "Weitere Links"], ["it", 801, "Altri link"]]) {
  test(`all ${locale} navigation controls fit at ${width}px`, async ({ page }) => {
    await page.setViewportSize({ width, height: 600 });
    await page.addInitScript((language) => {
      Object.defineProperty(navigator, "languages", { get: () => [language] });
    }, locale);
    await page.goto(ADDR + "/");
    const nav = page.getByRole("navigation");
    const more = nav.getByRole("button", { name: moreName });
    await expect(more).toBeVisible();
    const links = nav.getByRole("link");
    await expect(links).toHaveCount(4);
    for (const control of [...await links.all(), more]) {
      await expect(control).toBeInViewport({ ratio: 1 });
      const { width: targetWidth, height } = await control.boundingBox();
      assert.ok(targetWidth >= 44 && height >= 44, "each toolbar control has a full touch target");
    }
  });
}

test.describe("touch layout", () => {
  test.use({
    viewport: { width: 320, height: 600 },
    isMobile: true,
    hasTouch: true,
    colorScheme: "dark",
    reducedMotion: "reduce",
  });

  test("the source, menu, and dialog controls stay reachable on a narrow phone", async ({ page }) => {
    async function expectCenteredIcon(button) {
      await expect(button).toBeInViewport({ ratio: 1 });
      const target = await button.boundingBox();
      const icon = await button.locator("svg").boundingBox();
      expect(target.width).toBeGreaterThanOrEqual(44);
      expect(target.height).toBe(target.width);
      expect(icon.x + icon.width / 2).toBeCloseTo(target.x + target.width / 2, 1);
      expect(icon.y + icon.height / 2).toBeCloseTo(target.y + target.height / 2, 1);
    }

    await page.goto(ADDR + "/");
    const source = page.getByRole("textbox", { name: "Source" });
    await expect(page.getByRole("region", { name: "How Dezoomify works" })).toBeVisible();
    await expect(source).toBeVisible();
    await expect(source).not.toBeFocused();
    await source.tap();
    await expect(source).toBeFocused();
    await source.fill("https://fixtures.test/cli/pyramid.dzi");
    await expectCenteredIcon(page.getByRole("button", { name: "Find image" }));
    const clear = page.locator("#dz-btn-clear");
    await expectCenteredIcon(clear);
    await clear.tap();
    await expect(source).toHaveValue("");
    await expect(clear).toBeHidden();

    const more = page.getByRole("button", { name: "More links" });
    await expectCenteredIcon(more);
    await more.tap();
    const menu = page.getByRole("region", { name: "More links" });
    await expect(menu).toBeInViewport({ ratio: 1 });
    await page.keyboard.press("Escape");
    await expect(menu).toBeHidden();
    await expect(more).toBeFocused();

    await page.setViewportSize({ width: 320, height: 420 });
    await page.getByRole("navigation").getByRole("link", { name: "Browser extension" }).tap();
    const dialog = page.getByRole("dialog");
    const close = dialog.getByRole("button", { name: "Close dialog" });
    await expectCenteredIcon(close);
    await expect(dialog.getByRole("heading", { level: 2 })).toBeInViewport({ ratio: 1 });
    await close.tap();
    await expect(dialog).toBeHidden();
    expect(await page.locator("html").evaluate((root) => root.scrollWidth - root.clientWidth)).toBe(0);
  });
});

test("the source is ready for typing unless another control already has focus", async ({ page }) => {
  await page.goto(ADDR + "/");
  const source = page.locator("#dz-url-input");
  await expect(source).toBeFocused();
  await page.keyboard.type("https://fixtures.test/cli/pyramid.dzi");
  await expect(source).toHaveValue("https://fixtures.test/cli/pyramid.dzi");

  await page.addInitScript(() => {
    document.addEventListener("readystatechange", () => {
      if (document.readyState === "interactive") {
        document.querySelector("#dz-nav-btn-extension").focus();
      }
    });
  });
  await page.reload();
  await expect(page.getByRole("region", { name: "How Dezoomify works" })).toBeVisible();
  const nav = page.getByRole("navigation");
  await expect(nav.getByRole("link", { name: "Browser extension", exact: true })).toBeFocused();
});

test("the large logo settles into a centered title as the source moves up and history appears", async ({ page }) => {
  const release = Promise.withResolvers();
  const loadingAsset = "/startup-load.gif";
  await page.route(`**${loadingAsset}`, async (route) => {
    await release.promise;
    await route.abort();
  });
  await page.addInitScript((asset) => {
    localStorage.setItem("dezoomify.history.v2", JSON.stringify([
      { url: "https://fixtures.test/image.dzi", origin: "https://fixtures.test", at: Date.now() },
    ]));
    document.addEventListener("DOMContentLoaded", () => {
      const image = new Image();
      image.hidden = true;
      image.src = asset;
      document.body.append(image);
    });
  }, loadingAsset);

  const title = page.getByRole("heading", { level: 1, name: "Dezoomify" });
  const mark = title.locator("img");
  const source = page.getByRole("textbox", { name: "Source" });
  const history = page.locator("#dz-history");
  const formBounds = () => source.evaluate(({ form }) => form.getBoundingClientRect().toJSON());
  const historyTop = () => history.evaluate((section) => section.getBoundingClientRect().top);
  const center = ({ x, width }) => x + width / 2;
  let loading;
  try {
    await page.goto(ADDR + "/", { waitUntil: "domcontentloaded" });
    await expect(source).toBeVisible();
    await expect(source).not.toBeFocused();
    await expect(history).toBeHidden();
    await expect(mark).toBeVisible();
    loading = {
      mark: await mark.boundingBox(),
      form: await formBounds(),
      historyTop: await historyTop(),
    };
    expect(center(loading.mark)).toBeCloseTo(center(loading.form), 0);
  } finally {
    release.resolve();
  }

  await expect(source).toBeFocused();
  await expect(page.getByRole("region", { name: "Recent images" })).toBeVisible();
  await expect(history).toHaveCSS("opacity", "1");
  const readyForm = await formBounds();
  const readyMark = await mark.boundingBox();
  expect(readyForm.y).toBeLessThan(loading.form.y);
  expect(await historyTop()).toBeLessThan(loading.historyTop);
  expect(readyMark.width).toBeLessThan(loading.mark.width);
  expect(center(readyMark)).toBeLessThan(center(loading.mark));
  expect(center(await title.boundingBox())).toBeCloseTo(center(readyForm), 0);
  await expect(page.getByRole("navigation").getByText("Dezoomify", { exact: true })).toHaveCount(0);
});

test("website guide links still open their help pages without JavaScript", async ({ browser }) => {
  const context = await browser.newContext({ javaScriptEnabled: false });
  try {
    const page = await context.newPage();
    for (const [name, stem] of [["Browser Extension", "browser-extension"], ["Desktop App", "desktop-app"]]) {
      await page.goto(`${ADDR}/`);
      await page.getByRole("link", { name, exact: true }).click();
      await expect(page).toHaveURL(`${ADDR}/help/${stem}.html`);
      await expect(page.getByRole("heading", { level: 1 })).toBeVisible();
    }
  } finally {
    await context.close();
  }
});

for (const fixture of formats) {
  test(`website saves ${fixture.name} pixels`, async ({ page }) => {
    await page.goto(`${ADDR}/`);
    await page.locator("#dz-url-input").fill(ADDR + fixture.input);
    await page.getByRole("button", { name: /find image/i }).click();
    await page.waitForFunction(chooseFixtureImages, fixture.choice, { timeout: 30000 });
    await expect(page.locator(".dz-completed-section")).toBeVisible({ timeout: 30000 });
    await expect(page.locator("html")).not.toHaveAttribute("data-viewer-ready", "true");
    const pending = page.waitForEvent("download");
    await page.getByRole("button", { name: "Save image" }).click();
    assertSavedPyramid(fs.readFileSync(await (await pending).path()), fixture.tolerance);
  });
}

test("the image picker supports selecting URLs, cancelling, and clicking anywhere on a row", async ({ page }) => {
  await page.setViewportSize({ width: 390, height: 320 });
  await page.goto(ADDR + "/");
  const heading = page.getByRole("heading", { name: "Choose an image" });
  const cancel = page.getByRole("button", { name: "Cancel", exact: true });
  const first = page.getByRole("button", { name: "Choose Two pages - First (image 1)" });
  const openPicker = async () => {
    await page.locator("#dz-url-input").fill(ADDR + "/fixtures/iiif/catalog/manifest.json");
    await page.getByRole("button", { name: "Find image" }).click();
    await expect(heading).toBeFocused();
  };
  await openPicker();
  await expect(cancel).toBeInViewport({ ratio: 1 });
  const address = first.getByText(ADDR + "/fixtures/iiif/catalog/first/info.json");
  const { x, y, width, height } = await address.boundingBox();
  await page.mouse.move(x + 2, y + height / 2);
  await page.mouse.down();
  await page.mouse.move(x + width - 2, y + height / 2, { steps: 8 });
  await page.mouse.up();
  expect(await page.evaluate(() => getSelection().toString())).toContain("http");
  await expect(heading).toBeVisible();
  await first.press("Escape");
  await expect(page.getByRole("textbox", { name: "Source" })).toBeVisible();
  await expect(page.getByText("Cancelled", { exact: true })).toBeVisible();

  await openPicker();
  await first.click({ position: { x: 12, y: 4 } });
  await expect(page.getByRole("button", { name: "Save image" })).toBeVisible();
});

test("discovery centers one status and shows a source address that fits", async ({ page }) => {
  const source = `${ADDR}/held-source`;
  const release = Promise.withResolvers();
  await page.route(source, async (route) => {
    await release.promise;
    await route.abort();
  });
  try {
    await page.emulateMedia({ reducedMotion: "reduce" });
    await page.setViewportSize({ width: 1100, height: 900 });
    await page.goto(ADDR + "/");
    await page.locator("#dz-url-input").fill(source);
    await page.getByRole("button", { name: /find image/i }).click();
    const status = page.locator(".dz-job-section").getByRole("status");
    await expect(status).toHaveText("Finding the zoomable image…");
    const url = page.locator("#dz-job-source-url");
    await expect(url).toHaveText(source);
    expect(await url.evaluate((element) => element.scrollWidth)).toBe(
      await url.evaluate((element) => element.clientWidth),
    );
    const job = await page.locator(".dz-job-section").boundingBox();
    const nav = await page.locator("header").boundingBox();
    const diagnostics = await page.getByRole("button", { name: "Diagnostics", exact: true }).boundingBox();
    const upperSpace = job.y - (nav.y + nav.height);
    const lowerSpace = diagnostics.y - (job.y + job.height);
    expect(Math.abs(upperSpace - lowerSpace), `${upperSpace}px above and ${lowerSpace}px below`).toBeLessThan(80);
  } finally {
    release.resolve();
    await page.unrouteAll({ behavior: "wait" });
  }
});

test("direct acquisition shows its preview while tile responses are held", async ({ page }) => {
  await page.setViewportSize({ width: 390, height: 844 });
  await page.emulateMedia({ colorScheme: "dark", reducedMotion: "reduce" });
  const tiles = (url) => url.href.includes("pyramid_files");
  const releaseTiles = Promise.withResolvers();
  await page.route(tiles, async (route) => {
    await releaseTiles.promise;
    await route.continue();
  });
  try {
    const attempts = [];
    let proxyRequests = 0;
    await page.route("**/api/proxy", (route) => {
      if (route.request().method() === "POST") proxyRequests += 1;
      route.continue();
    });
    await page.goto(ADDR + "/", { waitUntil: "networkidle" });
    const input = page.locator("#dz-url-input");
    await expect(input).toBeVisible();
    const url = `${ADDR}/fetch?url=https://fixtures.test/cli/pyramid.dzi&fields=${"x".repeat(2500)}%2B`;
    await page.route((requestUrl) => requestUrl.href === url, (route) => {
      attempts.push("direct");
      route.continue();
    });
    await input.fill(url);

    const requestedTile = page.waitForRequest((request) => tiles(new URL(request.url())));
    await page.getByRole("button", { name: /find image/i }).click();
    await requestedTile;

    const canvas = page.locator("#rendering-canvas");
    await expect(canvas).toBeVisible({ timeout: 30000 });
    const progress = page.getByRole("progressbar");
    await expect(progress).toHaveAttribute("aria-valuemax", "4");
    await expect(progress).toHaveAttribute("aria-valuetext", /0 done, [1-4] in progress, [0-3] remaining/);
    await expect(page.locator(".dz-completed-section")).toHaveCount(0);
    assert.deepEqual(
      await canvas.evaluate((el) => ({ width: el.width, height: el.height })),
      { width: 512, height: 512 },
      "the declared preview surface is present while tiles are still in flight",
    );

    releaseTiles.resolve();
    // Completion must follow the held responses, independently of machine speed.
    await expect(page.locator(".dz-completed-section")).toBeVisible({ timeout: 60000 });
    await expect(page.locator(".dz-completed-section")).toContainText(/512/);
    const zoomOut = page.getByRole("button", { name: "Zoom out" });
    const zoomIn = page.getByRole("button", { name: "Zoom in" });
    const zoom = page.getByRole("slider", { name: "Zoom level" });
    await expect(zoomOut).toBeDisabled();
    await page.mouse.move(0, 0);
    const rest = decodePngPixels(await zoomIn.screenshot({ scale: "css" }));
    await zoomIn.hover();
    const hovered = decodePngPixels(await zoomIn.screenshot({ scale: "css" }));
    const midline = Math.floor(rest.height / 2);
    expect(pixelAt(hovered, 6, midline), "hover leaves the pill visible around the icon").toEqual(
      pixelAt(rest, 6, midline),
    );
    const fitTransform = await canvas.evaluate((el) => getComputedStyle(el).transform);
    await zoomIn.click();
    await expect(zoomOut).toBeEnabled();
    await expect.poll(() => canvas.evaluate((el) => getComputedStyle(el).transform))
      .not.toBe(fitTransform);
    await zoom.press("End");
    await expect(zoom).toHaveAttribute("aria-valuetext", "100%");
    await expect(zoomIn).toBeDisabled();
    await zoom.press("Home");
    await expect(zoomOut).toBeDisabled();
    await expect.poll(() => canvas.evaluate((el) => getComputedStyle(el).transform))
      .toBe(fitTransform);
    await zoom.click();
    await expect(zoomOut).toBeEnabled();
    await expect(zoomIn).toBeEnabled();
    const diagnostics = page.getByRole("button", { name: "Diagnostics", exact: true });
    const previewBottom = await page.locator("#canvas-wrapper").evaluate((el) => el.getBoundingClientRect().bottom);
    expect(await diagnostics.evaluate((el) => el.getBoundingClientRect().top)).toBeGreaterThan(previewBottom);
    for (const key of ["End", "Home"]) {
      await zoom.press(key);
      const preview = await page.locator("#canvas-wrapper").boundingBox();
      const workspace = await page.getByRole("main").boundingBox();
      expect(preview.x).toBeCloseTo(workspace.x, 0);
      expect(preview.width).toBeCloseTo(workspace.width, 0);
      const root = page.locator("html");
      expect(await root.evaluate((el) => el.scrollWidth - el.clientWidth)).toBe(0);
    }
    await page.locator("#canvas-wrapper").hover({ position: { x: 25, y: 25 } });
    await page.mouse.wheel(0, -100);
    await expect(zoomOut).toBeEnabled();
    const report = await page.locator("#dz-job-diagnostics").textContent();
    assert.match(report, /^Outcome: .*completed/);
    assert.ok(report.includes(`canonical: ${url}`));
    assert.match(report, /first_tile: source.kind=resource source.uri=.*pyramid_files/);
    await diagnostics.click();
    const fitsWidth = await page.locator("#dz-job-diagnostics").evaluate(
      (element) => element.scrollWidth <= element.clientWidth,
    );
    assert.ok(fitsWidth, "long diagnostic URLs are readable without horizontal scrolling");
    await diagnostics.click();
    assert.deepEqual(attempts, ["direct"]);
    assert.equal(proxyRequests, 0);
  } finally {
    releaseTiles.resolve();
    await page.unrouteAll({ behavior: "wait" });
  }
});

test("mobile discovery failure suggests the extension before offering a diagnostic report", async ({ page }) => {
  await page.setViewportSize({ width: 320, height: 640 });
  await page.emulateMedia({ reducedMotion: "reduce" });
  await page.goto(ADDR + "/", { waitUntil: "networkidle" });
  const input = page.locator("#dz-url-input");
  await expect(input).toBeVisible();
  const url = `${ADDR}/fetch?url=https://fixtures.test/cli/plain.html`;
  await input.fill(url);
  await page.getByRole("button", { name: /find image/i }).click();
  await expect(page.locator(".dz-error-section")).toBeVisible({ timeout: 30000 });
  const body = await page.locator("#app").innerText();
  assert.match(body, /No zoomable image was found/i);
  const extension = page.getByRole("button", { name: "Try the browser extension" });
  const issue = page.getByRole("link", { name: "Still no image? Report on GitHub" });
  const startOver = page.getByRole("button", { name: "Start over" });
  await expect(extension).toBeInViewport({ ratio: 1 });
  await expect(issue).toBeInViewport({ ratio: 1 });
  const mark = await page.locator(".dz-outcome-mark").boundingBox();
  const title = await page.getByRole("heading", { name: "Download failed" }).boundingBox();
  expect(mark.x + mark.width).toBeLessThan(title.x);
  expect((await extension.boundingBox()).y).toBeLessThan((await issue.boundingBox()).y);
  expect((await issue.boundingBox()).y).toBeLessThan((await startOver.boundingBox()).y);
  expect(await page.locator("html").evaluate((el) => el.scrollWidth)).toBe(320);
  const draft = new URL(await issue.getAttribute("href"));
  expect(draft.origin + draft.pathname).toBe("https://github.com/dezoomify/dezoomify/issues/new");
  expect(draft.searchParams.get("body")).toContain(url);
  expect(draft.searchParams.get("body")).toContain("Error code:");

  const toggle = page.getByRole("button", { name: "Diagnostics", exact: true });
  const save = page.getByRole("button", { name: "Save diagnostic report" });
  await page.evaluate(() => window.scrollTo(0, document.documentElement.scrollHeight));
  const diagnostics = await toggle.boundingBox();
  expect(diagnostics.y + diagnostics.height).toBeGreaterThan(600);
  await expect(toggle).toHaveAttribute("aria-expanded", "false");
  await expect(page.locator("#dz-job-diagnostics")).toBeHidden();
  await expect(save).toBeVisible();
  const downloading = page.waitForEvent("download");
  await save.click();
  const download = await downloading;
  expect(download.suggestedFilename()).toMatch(/\.json$/);
  expect(JSON.parse(fs.readFileSync(await download.path(), "utf8")).context.input).toBe(url);
  await expect(toggle).toHaveAttribute("aria-expanded", "false");

  await page.setViewportSize({ width: 320, height: 420 });
  await page.evaluate(() => window.scrollTo(0, 0));
  await page.evaluate(() => window.scrollTo(0, document.documentElement.scrollHeight));
  await expect.poll(() => page.evaluate(() => window.scrollY)).toBeGreaterThan(0);
  await startOver.click();
  await input.fill("view-source:https://www.britishmuseum.org/collection/example");
  await page.getByRole("button", { name: /find image/i }).click();
  const report = await page.locator("#dz-job-diagnostics").textContent();
  assert.match(report, /input: view-source:https:\/\/www.britishmuseum.org/);
  assert.match(report, /kind=invalid-url/);
});

const fzpGolden = JSON.parse(fs.readFileSync(
  path.resolve(__dirname, "../../../../testdata/scenarios/formats/fzp/expected/result.json"), "utf8",
));
test("FreezoomPack computed Lime paths discover an index and save browser pixels", async ({ page }) => {
  await page.route("**/fzp/views/reported.html?*", (route) => route.fulfill({
    contentType: "text/html",
    body: `<script src="../limescripts/lime.js"></script><script>lime('reported','xml');</script>`,
  }));
  await page.route("**/fzp/limescripts/lime.js", (route) => route.fulfill({
    contentType: "text/javascript",
    body: `var lime_depth = limeGetScriptDepth();
      jime_vars.ResourcePath = lime_depth['dir'] + "resources/";
      jime_vars.IndexPath = lime_depth['dir'] + "xmls/";`,
  }));
  await page.route("**/fzp/xmls/reported.xml", (route) => route.fulfill({
    contentType: "application/xml",
    body: `<item title="Reported viewer"><item resource="floor" ext="fzp" label="1/1"/></item>`,
  }));
  await page.goto(`${ADDR}/`, { waitUntil: "networkidle" });
  await page.locator("#dz-url-input").fill(`${ADDR}/fzp/views/reported.html?l=1&amp;n=6`);
  await page.getByRole("button", { name: /find image/i }).click();
  await expect(page.locator(".dz-completed-section")).toBeVisible({ timeout: 60000 });
  const pending = page.waitForEvent("download");
  await page.getByRole("button", { name: "Save image" }).click();
  const decoded = decodePngPixels(fs.readFileSync(await (await pending).path()));
  const golden = fzpGolden.floor.find((level) => level.level === 0);
  assert.equal(decoded.width, golden.width);
  assert.equal(decoded.height, golden.height);
  golden.gray_pixels.forEach((gray, index) => {
    assert.deepEqual([...decoded.pixels.subarray(index * decoded.bpp, index * decoded.bpp + 3)], [gray, gray, gray]);
  });
});
for (const [profile, levels] of Object.entries(fzpGolden)) {
  for (const golden of levels) {
    test(`FreezoomPack ${profile} level ${golden.level} saves pixels matching native output`, async ({ page }) => {
      const requests = [];
      page.on("request", (request) => {
        const pathname = new URL(request.url()).pathname;
        if (pathname.startsWith(`/fzp/resources/${profile}/`) && pathname.endsWith(".jpg")) {
          requests.push(pathname);
        }
      });
      if (golden.level === 1) {
        // Expose just the stored reduced level to the product's automatic picker.
        await page.route(`**/fzp/resources/${profile}/root.xml`, async (route) => {
          const response = await route.fetch();
          await route.fulfill({ response, body: (await response.text()).replace('min="0"', 'min="1"') });
        });
      }
      await page.goto(`${ADDR}/`, { waitUntil: "networkidle" });
      await page.locator("#dz-url-input").fill(`${ADDR}/fzp/resources/${profile}/root.xml`);
      await page.getByRole("button", { name: /find image/i }).click();
      await expect(page.locator(".dz-completed-section")).toBeVisible({ timeout: 60000 });
      assert.deepEqual(requests.sort(), [...golden.requests].sort());
      const pending = page.waitForEvent("download");
      await page.getByRole("button", { name: "Save image" }).click();
      const download = await pending;
      const bytes = fs.readFileSync(await download.path());
      const decoded = decodePngPixels(bytes);
      assert.equal(decoded.width, golden.width);
      assert.equal(decoded.height, golden.height);
      golden.gray_pixels.forEach((gray, index) => {
        assert.deepEqual([...decoded.pixels.subarray(index * decoded.bpp, index * decoded.bpp + 3)], [gray, gray, gray]);
      });
    });
  }
}

const FAILED_METADATA_URL = "https://fixtures.test/errors/info.json";

test("metadata proxy failure reaches the error UI with its complete typed context", async ({ page }) => {
  let proxyPosts = 0;
  await page.route((url) => url.href === FAILED_METADATA_URL, (route) => route.abort());
  await page.route("**/api/proxy", (route) => {
    if (route.request().method() === "POST") proxyPosts += 1;
    route.fulfill({
      status: 406,
      contentType: "application/json",
      headers: { "x-request-id": "proxy-example" },
      body: JSON.stringify({ code: "TRANSPORT_HTTP_ERROR", preview: "Cloudflare challenge" }),
    });
  });
  await page.goto(ADDR + "/", { waitUntil: "networkidle" });
  await page.locator("#dz-url-input").fill(FAILED_METADATA_URL);
  await page.getByRole("button", { name: /find image/i }).click();
  await expect(page.locator(".dz-error-section")).toBeVisible({ timeout: 30000 });
  assert.equal(proxyPosts, 1, "the failed direct metadata request falls back exactly once");

  const diagnostics = await page.locator("#dz-job-diagnostics").textContent();
  assert.ok(diagnostics);
  assert.match(diagnostics, /code=TRANSPORT_HTTP_ERROR\b/);
  assert.match(diagnostics, /kind=http-error\b/);
  assert.match(diagnostics, /transport=metadata-proxy\b/);
  assert.match(diagnostics, /status=406\b/);
  assert.match(diagnostics, /proxy-example/);
  assert.match(diagnostics, /Cloudflare challenge/);
  assert.doesNotMatch(diagnostics, /binding\.invalid-value/);
  await expect(page.locator("#dz-error-message")).toContainText(/The site refused to send this file to Dezoomify’s server \(HTTP 406\)/i);
  await expect(page.locator("#dz-error-message")).toContainText(/your own internet connection/i);
});

// Production topology of a Google Arts & Culture asset page: the page is
// not CORS-readable (direct fetch fails) while tile-info and signed,
// AES-CBC-encrypted tiles are; the metadata proxy relays the page.
const ARTS_PAGE_URL = "https://artsandculture.google.com/asset/liza-kottou-0113.html";

test("webapp downloads a no-CORS Google Arts & Culture image through the relay", async ({ page }) => {
  // The asset page is not CORS-readable: the direct fetch fails like in
  // production, so discovery must fall back to the metadata proxy.
  await page.route((url) => url.href === ARTS_PAGE_URL, (route) => route.abort());

  // Test double of the /api/proxy Pages Function (always relays as GET).
  const proxyTargets = [];
  const relayToFixture = async (route, targetUrl) => {
    const response = await route.fetch({
      url: replayUrl(ADDR, targetUrl),
      method: "GET",
    });
    await route.fulfill({ response });
  };
  await page.route("**/api/proxy", async (route) => {
    const body = route.request().postDataJSON();
    proxyTargets.push(body.targetUrl);
    await relayToFixture(route, body.targetUrl);
  });

  const isEncryptedTile = (url) =>
    url.host === "fixtures.test" && url.pathname.startsWith("/arts/gap/path=x");
  await page.route(isEncryptedTile, (route) => route.abort());

  await page.goto(ADDR + "/", { waitUntil: "networkidle" });
  await page.locator("#dz-url-input").fill(ARTS_PAGE_URL);
  await page.getByRole("button", { name: /find image/i }).click();

  await expect(page.locator(".dz-completed-section")).toBeVisible({ timeout: 60000 });
  const downloadPromise = page.waitForEvent("download", { timeout: 30000 });
  await page.getByRole("button", { name: "Save image" }).click();
  const download = await downloadPromise;
  const target = path.join(__dirname, "downloads", `arts-${Date.now()}.png`);
  await download.saveAs(target);
  const bytes = fs.readFileSync(target);
  const { width, height } = decodePngSize(bytes);
  assert.equal(width, 100, "saved image width clips the padded final column");
  assert.equal(height, 50, "saved image height clips the padded final row");
  // The final signed tile decrypts (in wasm) to a full 64×64 PNG whose
  // useful 36×50 region is red and whose right/bottom padding is black.
  // Nonzero empty_pels metadata pins 1:1 cropping: scaling the full decoded
  // tile into the planned extent would pull black padding into these sampled
  // output pixels. Two tiles also pin concurrent downloads plus serialized
  // worker-side decrypt processing.
  const decoded = decodePngPixels(bytes);
  for (const [x, y] of [[0, 0], [63, 0], [64, 32], [99, 49], [0, 49], [99, 0]]) {
    assert.deepEqual(pixelAt(decoded, x, y), [200, 48, 48, 255], `solid tile color at ${x},${y}`);
  }
  assert.ok(
    proxyTargets.includes(ARTS_PAGE_URL),
    "the asset page must have been fetched through the metadata proxy",
  );
  assert.equal(proxyTargets.filter((url) => isEncryptedTile(new URL(url))).length, 2);
});

test("public no-CORS metadata uses the relay and ordinary tiles load directly", async ({ page }) => {
  const source = "https://source.test";
  const url = source + "/cli/pyramid.dzi";
  const relayed = [];
  let readableRequests = 0;
  let imageRequests = 0;
  const fixture = (target) => replayUrl(ADDR, target.replace(source, "https://fixtures.test"));
  await page.route(source + "/**", async (route) => {
    const request = route.request();
    if (request.resourceType() !== "image") {
      if (request.url().includes("pyramid_files")) readableRequests += 1;
      await route.abort();
      return;
    }
    imageRequests += 1;
    const response = await route.fetch({ url: fixture(request.url()) });
    await route.fulfill({ response });
  });
  await page.route("**/api/proxy", async (route) => {
    const { targetUrl } = route.request().postDataJSON();
    relayed.push(targetUrl);
    assert.equal(new URL(targetUrl).origin, source);
    const response = await route.fetch({ url: fixture(targetUrl), method: "GET" });
    await route.fulfill({ response, headers: { "x-proxy-upstream-url": targetUrl } });
  });
  await page.goto(ADDR + "/", { waitUntil: "networkidle" });
  await page.locator("#dz-url-input").fill(url);
  await page.getByRole("button", { name: /find image/i }).click();

  await expect(page.locator(".dz-notice-section")).toBeVisible({ timeout: 60000 });
  await expect(page.getByRole("heading", { name: /Showing preview/i })).toBeVisible();
  await expect(page.getByText(/Right-click.*Save Image As/i)).toBeVisible();
  await expect(page.locator(".dz-error-section")).toHaveCount(0);
  await expect(page.getByRole("button", { name: "Save image" })).toHaveCount(0);
  const canvas = page.locator("#rendering-canvas");
  await expect(canvas).toBeVisible();
  const size = await canvas.evaluate((el) => ({ width: el.width, height: el.height }));
  assert.equal(size.width, 512, "displayed image width");
  assert.equal(size.height, 512, "displayed image height");
  assert.deepEqual(relayed, [url]);
  assert.ok(readableRequests > 0 && readableRequests < imageRequests);
  assert.equal(imageRequests, 4);
});

// IIIF Presentation manifests name an image service rather than a plan. The
// catalog surfaces that entry as an ImageRequest to the service info.json,
// which the website follows with a fresh bounded attempt before it can plan
// and download the tiles. Nothing here is stubbed beyond the fixtures.test
// host being relayed to the deterministic fixture server.
test("webapp follows a deferred IIIF manifest request to the info.json and tiles", async ({ page }) => {
  await page.route(
    (url) => url.host === "fixtures.test",
    async (route) => {
      const response = await route.fetch({
        url: replayUrl(ADDR, route.request().url()),
        method: "GET",
      });
      await route.fulfill({ response });
    },
  );
  await page.goto(ADDR + "/", { waitUntil: "networkidle" });
  const manifest = `${ADDR}/fetch?url=https://fixtures.test/iiif-presentation/manifest.json`;
  await page.locator("#dz-url-input").fill(manifest);
  await page.getByRole("button", { name: /find image/i }).click();

  await expect(page.locator(".dz-completed-section")).toBeVisible({ timeout: 60000 });
  const canvas = page.locator("#rendering-canvas");
  assert.deepEqual(
    await canvas.evaluate((el) => ({ width: el.width, height: el.height })),
    { width: 512, height: 512 },
    "the followed info.json plans the full 512x512 pyramid",
  );
});

// One DZI pyramid whose maximum level (40000x1000) exceeds the browser
// canvas side limit while the level below (20000x500) fits: automatic
// selection takes the smaller level, and one notice opens the desktop handoff
// while tiles are in flight or after completion. The
// fixture is served entirely from this test: metadata inline, tiles as one
// held 1x1 PNG, so the only real pipeline runs unmodified.
const TINY_PNG = Buffer.from(
  "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNkYAAAAAYAAjCB0C8AAAAASUVORK5CYII=",
  "base64",
);
const RESOLUTION_DZI =
  '<Image xmlns="http://schemas.microsoft.com/deepzoom/2008" TileSize="10000" Overlap="0" Format="jpg">' +
  '<Size Width="40000" Height="1000"/></Image>';

test("desktop guidance downloads directly without leaving the website", async ({ page }) => {
  let apiRequests = 0;
  await page.route("https://api.github.com/**", (route) => {
    apiRequests++;
    return route.abort();
  });
  const installerUrl = "https://github.com/dezoomify/dezoomify/releases/latest/download/dezoomify-desktop.exe";
  await page.route(installerUrl, (route) => route.fulfill({
    contentType: "application/octet-stream",
    headers: { "content-disposition": 'attachment; filename="dezoomify-test.exe"' },
    body: "Mock installer bytes",
  }));
  await page.goto(`${ADDR}/`, { waitUntil: "networkidle" });
  await page.getByRole("navigation").getByRole("link", { name: "Desktop app", exact: true }).click();
  const dialog = page.getByRole("dialog");
  const downloads = dialog.locator(".dz-modal-download-box");
  await expect(downloads.getByRole("link")).toHaveCount(3);
  const windows = downloads.getByRole("link", { name: "Windows installer · x64 (NSIS)" });
  await expect(windows).toHaveAttribute("href", installerUrl);
  await expect(downloads.getByRole("link", { name: "macOS installer · Apple Silicon (DMG)" })).toHaveAttribute("href", /\/releases\/latest\/download\/dezoomify-desktop\.dmg$/);
  await expect(downloads.getByRole("link", { name: "Linux x64 (AppImage)" })).toHaveAttribute("href", /\/releases\/latest\/download\/dezoomify-desktop\.AppImage$/);
  const pending = page.waitForEvent("download");
  await windows.click();
  expect((await pending).suggestedFilename()).toBe("dezoomify-test.exe");
  await expect(page).toHaveURL(`${ADDR}/`);
  expect(apiRequests).toBe(0);
});

test("lower resolution opens a desktop handoff with the exact URL and keyboard navigation", async ({ page, context }) => {
  await context.grantPermissions(["clipboard-read", "clipboard-write"]);
  let releaseTiles;
  const tilesReady = new Promise((resolve) => { releaseTiles = resolve; });
  await page.route(
    (url) => url.host === "fixtures.test",
    async (route) => {
      if (route.request().url().includes("_files/")) {
        // Hold tile responses so the notice is observable mid-fetch.
        await tilesReady;
        await route.fulfill({ status: 200, contentType: "image/png", body: TINY_PNG });
        return;
      }
      await route.fulfill({
        status: 200,
        contentType: "text/xml",
        headers: { "access-control-allow-origin": "*" },
        body: RESOLUTION_DZI,
      });
    },
  );
  await page.goto(ADDR + "/", { waitUntil: "networkidle" });
  await page.locator("#dz-url-input").fill("https://fixtures.test/resolution/big.dzi");
  await page.getByRole("button", { name: /find image/i }).click();

  // The notice names the selected and maximum resolutions while tiles are
  // still being fetched; the smaller job keeps downloading behind it.
  const notice = page.locator("#dz-resolution-notice");
  await expect(notice).toBeVisible({ timeout: 30000 });
  await expect(page.locator(".dz-completed-section")).toHaveCount(0);
  await expect(notice.getByRole("button")).toHaveCount(1);
  const sizes = await page.locator("#dz-resolution-message").textContent();
  assert.match(sizes ?? "", /20000×500/, "selected resolution");
  assert.match(sizes ?? "", /40000×1000/, "maximum resolution");

  const action = page.locator("#dz-btn-download-desktop");
  await action.click();
  const dialog = page.getByRole("dialog");
  await expect(dialog).toBeVisible();
  await expect(dialog.getByRole("link")).toHaveCount(3);
  await expect(dialog.getByRole("link", { name: "Linux x64 (AppImage)" })).toHaveAttribute("href", /\/releases\/latest\/download\/dezoomify-desktop\.AppImage$/);
  const source = dialog.getByRole("textbox");
  await expect(source).toHaveValue("https://fixtures.test/resolution/big.dzi");
  await expect(source).toHaveAttribute("readonly", "");
  const close = dialog.getByRole("button", { name: "Close dialog" });
  await expect(close).toBeFocused();
  await page.keyboard.press("Shift+Tab");
  const copy = dialog.getByRole("button", { name: "Copy address" });
  await expect(copy).toBeFocused();
  await page.keyboard.press("Tab");
  await expect(close).toBeFocused();
  await copy.click();
  await expect(dialog.getByRole("status")).toContainText("Address copied");
  expect(await page.evaluate(() => navigator.clipboard.readText())).toBe(
    "https://fixtures.test/resolution/big.dzi",
  );
  await page.keyboard.press("Escape");
  await expect(dialog).toHaveCount(0);
  await expect(action).toBeFocused();
  releaseTiles();
  await expect(page.locator(".dz-completed-section")).toBeVisible({ timeout: 60000 });
  await action.click();
  await expect(source).toHaveValue("https://fixtures.test/resolution/big.dzi");
  await close.click();
  await expect(page.getByRole("button", { name: "Save image" })).toBeVisible();
});

// website/proxy-fallback flow contract: a non-readable metadata URL takes
// the automatic direct-then-proxy request order. Exactly one metadata
// request needs the relay; this source's tiles are directly readable and
// the assembled canvas saves origin-clean.
test("webapp proxy fallback matches the website/proxy-fallback flow contract", async ({ page }) => {
  const golden = JSON.parse(
    fs.readFileSync(
      path.resolve(__dirname, "../../../../testdata/scenarios/website/proxy-fallback/expected/result.json"),
      "utf8",
    ),
  );
  const METADATA_URL = "https://fixtures.test/cli/pyramid.dzi";
  const attempts = [];
  const proxyTargets = [];
  const relayToFixture = async (route, targetUrl) => {
    const response = await route.fetch({
      url: replayUrl(ADDR, targetUrl),
      method: "GET",
    });
    await route.fulfill({ response });
  };
  // The direct browser fetch fails like a missing CORS grant; the attempt is
  // observed before the automatic metadata proxy fallback.
  await page.route((url) => url.href === METADATA_URL, (route) => {
    attempts.push("direct");
    route.abort();
  });
  await page.route("**/api/proxy", async (route) => {
    const body = route.request().postDataJSON();
    attempts.push("proxy");
    proxyTargets.push(body.targetUrl);
    await relayToFixture(route, body.targetUrl);
  });
  // This source grants readable tile egress, so its tile requests succeed
  // directly and never need the relay.
  await page.route(
    (url) => url.host === "fixtures.test" && url.pathname.includes("pyramid_files"),
    async (route) => relayToFixture(route, route.request().url()),
  );
  await page.goto(ADDR + "/", { waitUntil: "networkidle" });
  await page.locator("#dz-url-input").fill(METADATA_URL);
  await page.getByRole("button", { name: /find image/i }).click();

  await expect(page.locator(".dz-completed-section")).toBeVisible({ timeout: 60000 });
  const downloadPromise = page.waitForEvent("download", { timeout: 30000 });
  await page.getByRole("button", { name: "Save image" }).click();
  const download = await downloadPromise;
  const target = path.join(__dirname, "downloads", `proxy-${Date.now()}.png`);
  await download.saveAs(target);
  const { width, height } = decodePngSize(fs.readFileSync(target));
  assert.equal(width, 512, "proxy-fallback save width");
  assert.equal(height, 512, "proxy-fallback save height");

  assert.deepEqual(attempts, golden.attempts, "website/proxy-fallback attempts");
  assert.equal(proxyTargets.length, golden.proxyRequests, "website/proxy-fallback proxyRequests");
  assert.equal(golden.proxyScope, "metadata-only", "website/proxy-fallback proxyScope");
  assert.ok(
    proxyTargets.every((targetUrl) => !targetUrl.includes("pyramid_files")),
    "this source's directly readable tiles do not need the relay",
  );
  // The save exported real bytes, so the canvas is origin-clean.
  assert.equal(golden.originClean, true, "website/proxy-fallback originClean");
});

// This source's public metadata needs the relay, while its private-origin
// tiles cannot use it. Failed readable tile requests can still fall back to
// ordinary image display and finish with the "visible" transport.
test("post-cutover proxy fallback with ordinary tiles keeps the visible transport", async ({ page }) => {
  const golden = JSON.parse(
    fs.readFileSync(
      path.resolve(__dirname, "../../../../testdata/scenarios/post-cutover/taint/expected/result.json"),
      "utf8",
    ),
  );
  const METADATA_URL = "https://fixtures.test/cli/pyramid.dzi";
  const privateTileOrigin = new URL(ADDR);
  privateTileOrigin.protocol = "https:";
  privateTileOrigin.port = String(Number(privateTileOrigin.port) === 65535 ? 65534 : Number(privateTileOrigin.port) + 1);
  const transcript = [];
  const tileTraffic = [];
  page.on("requestfailed", (request) => {
    if (new URL(request.url()).origin === privateTileOrigin.origin)
      tileTraffic.push({ type: request.resourceType(), error: request.failure().errorText });
  });
  const relayToFixture = async (route, targetUrl) => {
    const response = await route.fetch({
      url: replayUrl(ADDR, targetUrl),
      method: "GET",
    });
    assert.equal(response.status(), 200, `fixture image ${targetUrl}`);
    await route.fulfill({ response });
  };
  await page.route((url) => url.href === METADATA_URL, (route) => {
    transcript.push("direct");
    route.abort();
  });
  await page.route("**/api/proxy", async (route) => {
    const body = route.request().postDataJSON();
    assert.equal(body.targetUrl, METADATA_URL, "private-origin tiles never enter the public relay");
    transcript.push("proxy-metadata-only");
    const response = await route.fetch({ url: replayUrl(ADDR, body.targetUrl), method: "GET" });
    await route.fulfill({ response, body: (await response.text()).replace(
      /<Image\b/, `<Image Url="${privateTileOrigin.origin}/pyramid_files/"`,
    ) });
  });
  // Readable tile fetches fail (missing CORS grant) while plain <img> loads
  // for the same URLs succeed as ordinary image display.
  await page.route(
    (url) => url.origin === privateTileOrigin.origin && url.pathname.startsWith("/pyramid_files/"),
    async (route) => {
      if (route.request().resourceType() === "image") {
        await relayToFixture(route, `https://fixtures.test/cli${new URL(route.request().url()).pathname}`);
      } else {
        await route.abort();
      }
    },
  );
  await page.goto(ADDR + "/", { waitUntil: "networkidle" });
  await page.locator("#dz-url-input").fill(METADATA_URL);
  await page.getByRole("button", { name: /find image/i }).click();

  await expect(page.locator(".dz-notice-section, .dz-error-section, .dz-retry-section"))
    .toBeVisible({ timeout: 60000 });
  const diagnostics = await page.locator("#dz-job-diagnostics").textContent();
  await expect(page.locator(".dz-notice-section"), JSON.stringify({
    tileTraffic, diagnostics: diagnostics.split("\nTimeline")[0],
  }))
    .toBeVisible({ timeout: 1000 });
  await expect(page.getByRole("heading", { name: /Showing preview/i })).toBeVisible();
  await expect(page.locator(".dz-error-section")).toHaveCount(0);
  await expect(page.getByRole("button", { name: "Save image" })).toHaveCount(0);
  const transport = "visible";
  assert.deepEqual(transcript, golden.transcript, "post-cutover/taint transcript");
  assert.equal(transport, golden.transport, "post-cutover/taint transport");
});
