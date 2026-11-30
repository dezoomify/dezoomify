import assert from "node:assert/strict";
import { once } from "node:events";
import { readdirSync, readFileSync, unlinkSync } from "node:fs";
import { createServer } from "node:http";
import path from "node:path";
import { it } from "node:test";
import { By } from "selenium-webdriver";
import { decodePngPixels, pixelAt, QUADRANTS } from "../../../../../test/support/png.mjs";
import { openDesktopWindow } from "../harness.mjs";

const WAIT_MS = 15_000;

async function waitForReadyWindow(driver, matchesUrl) {
  await driver.wait(
    async () => matchesUrl(new URL(await driver.getCurrentUrl())),
    WAIT_MS,
    "The window never loaded the expected frontend",
    25,
  );
  await driver.wait(
    () =>
      driver.executeScript(() => {
        const input = document.querySelector("#dz-url-input");
        return (
          input &&
          input.getBoundingClientRect().width > 0 &&
          document.querySelector("#dz-desktop-settings .dz-quick-button")?.textContent.trim() ===
            "Downloads"
        );
      }),
    WAIT_MS,
    "The image address field and default Downloads folder never appeared",
    25,
  );
  assert.equal(await driver.executeScript(() => document.activeElement?.id), "dz-url-input");
}

async function selectPng(driver) {
  const pngButton = "button[span[1]='PNG']";
  const menu = await driver.findElement(By.xpath(`//details[fieldset//${pngButton}]/summary`));
  await menu.click();
  const png = await driver.findElement(By.xpath(`//fieldset//${pngButton}`));
  await driver.executeScript((option) => {
    option.scrollIntoView({ behavior: "instant", block: "nearest", inline: "nearest" });
  }, png);
  await driver.wait(
    () =>
      driver.executeScript((option) => {
        const { left, top, width, height } = option.getBoundingClientRect();
        return option.contains(document.elementFromPoint(left + width / 2, top + height / 2));
      }, png),
    WAIT_MS,
    "The PNG choice is clipped or overlapped",
    25,
  );
  await png.click();
  assert.equal(await menu.findElement(By.css(".dz-choice-selected")).getText(), "PNG");
}

async function oneTileImage(test) {
  const tile = readFileSync(
    new URL("../../../../../fixtures/deepzoom/basic/image_files/9/0_0.png", import.meta.url),
  );
  const server = createServer((request, response) => {
    switch (request.url) {
      case "/image.dzi":
        response.setHeader("Content-Type", "application/xml");
        response.end(
          '<Image TileSize="256" Overlap="0" Format="png"><Size Width="256" Height="256" /></Image>',
        );
        break;
      case "/image_files/8/0_0.png":
        response.setHeader("Content-Type", "image/png");
        response.end(tile);
        break;
      default:
        response.writeHead(404).end();
    }
  });
  test.after(
    () =>
      new Promise((resolve, reject) => {
        server.close((error) => (error ? reject(error) : resolve()));
        server.closeAllConnections();
      }),
  );
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  return `http://127.0.0.1:${server.address().port}/image.dzi`;
}

async function waitForSave(driver) {
  const error = await driver.executeAsyncScript((timeout, done) => {
    const observer = new MutationObserver(check);
    const deadline = setTimeout(() => finish("The save never reached completion"), timeout);
    function finish(message) {
      observer.disconnect();
      clearTimeout(deadline);
      done(message);
    }
    function check() {
      const error = document.querySelector(".dz-error-section");
      if (error) finish(error.textContent.trim());
      else if (document.querySelector(".dz-completed-section")) finish(null);
    }
    observer.observe(document.body, { childList: true, subtree: true });
    check();
  }, WAIT_MS);
  assert.equal(error, null);
}

it("Embedded desktop window selects PNG, saves to Downloads, and detects deletion in history", async (test) => {
  const { driver, downloads } = await openDesktopWindow(test);
  await waitForReadyWindow(
    driver,
    ({ protocol, hostname }) =>
      (protocol === "tauri:" && hostname === "localhost") || hostname === "tauri.localhost",
  );
  const url = await oneTileImage(test);
  await selectPng(driver);
  await driver.executeScript((value) => {
    const input = document.querySelector("#dz-url-input");
    input.value = value;
    input.dispatchEvent(new Event("input", { bubbles: true }));
  }, url);
  await (await driver.findElement(By.css(".dz-button-row .dz-btn-tactile"))).click();
  await waitForSave(driver);

  const files = readdirSync(downloads);
  assert.equal(files.length, 1);
  const [file] = files;
  assert.equal(path.extname(file), ".png");
  const image = decodePngPixels(readFileSync(path.join(downloads, file)));
  assert.equal(image.width, 256);
  assert.equal(image.height, 256);
  assert.deepEqual(pixelAt(image, 128, 128), [...QUADRANTS[0].rgb, 255]);

  await (await driver.findElement(By.id("dz-btn-another"))).click();
  const history = () => driver.findElements(By.css(".dz-history-output"));
  const entry = await driver.wait(
    async () => (await history())[0],
    WAIT_MS,
    "Saved image missing from history",
    25,
  );
  assert.equal(await entry.getText(), file);
  await driver.wait(
    () => entry.isEnabled(),
    WAIT_MS,
    "Saved history entry never became enabled",
    25,
  );
  unlinkSync(path.join(downloads, file));
  await driver.executeScript(() => window.dispatchEvent(new Event("focus")));
  await driver.wait(
    async () => !(await entry.isEnabled()),
    WAIT_MS,
    "Deleted history entry is still enabled",
    25,
  );
});
