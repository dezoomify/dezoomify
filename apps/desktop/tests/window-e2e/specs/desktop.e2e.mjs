import assert from "node:assert/strict";
import { once } from "node:events";
import { readdirSync, readFileSync, unlinkSync } from "node:fs";
import { createServer } from "node:http";
import path from "node:path";
import { it } from "node:test";
import { By } from "selenium-webdriver";
import { decodePngPixels, pixelAt, QUADRANTS } from "../../../../../test/support/png.mjs";
import { openDesktopWindow, WAIT_MS, waitForReadyWindow } from "../harness.mjs";

function isEmbedded({ protocol, hostname }) {
  return (protocol === "tauri:" && hostname === "localhost") || hostname === "tauri.localhost";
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
  await waitForReadyWindow(driver, isEmbedded);
  const url = await oneTileImage(test);
  await selectPng(driver);
  await (await driver.findElement(By.id("dz-url-input"))).sendKeys(url);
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

it("Advanced settings stays centered and lets users reach every control in a short window", async (test) => {
  const { driver } = await openDesktopWindow(test);
  await waitForReadyWindow(driver, isEmbedded);
  const opener = await driver.findElement(By.css('button[aria-label="More settings"]'));
  await opener.click();
  const dialog = await driver.wait(
    async () => (await driver.findElements(By.css("dialog[open]")))[0],
    WAIT_MS,
    "Advanced settings did not open",
    25,
  );
  const checkCentered = async () => {
    const [left, right, top, bottom] = await driver.executeScript((element) => {
      const rect = element.getBoundingClientRect();
      // The fixed dialog centers in the layout viewport, which excludes classic scrollbars.
      const { clientWidth, clientHeight } = document.documentElement;
      return [rect.left, clientWidth - rect.right, rect.top, clientHeight - rect.bottom];
    }, dialog);
    assert.ok(Math.min(left, right, top, bottom) > 0, "Settings extends beyond the window");
    assert.ok(Math.abs(left - right) <= 1, `Uneven side margins: ${left}px and ${right}px`);
    assert.ok(Math.abs(top - bottom) <= 1, `Uneven vertical margins: ${top}px and ${bottom}px`);
  };
  await checkCentered();
  const controls = await driver.executeScript((element) => {
    return [
      ...element.querySelectorAll(
        'input[name="max_height"], input[aria-label="Retries"], .dz-preference-row button',
      ),
    ].map((control) => control.getBoundingClientRect().right);
  }, dialog);
  assert.equal(controls.length, 3);
  assert.ok(Math.max(...controls) - Math.min(...controls) <= 1, "Settings controls do not align");

  await driver.manage().window().setRect({ width: 520, height: 410 });
  await driver.wait(
    () => driver.executeScript(() => innerHeight < 450),
    WAIT_MS,
    "The webview did not resize to a short window",
    25,
  );
  await checkCentered();
  const done = await dialog.findElement(By.xpath('.//button[normalize-space(.)="Done"]'));
  const doneTop = await driver.executeScript((button) => button.getBoundingClientRect().top, done);
  await (
    await dialog.findElement(By.xpath('.//summary[normalize-space(.)="Request headers"]'))
  ).click();
  const addHeader = await dialog.findElement(
    By.xpath('.//button[normalize-space(.)="Add header"]'),
  );
  await addHeader.click();
  const reset = await dialog.findElement(
    By.xpath('.//button[normalize-space(.)="Reset settings"]'),
  );
  await driver.executeScript((button) => button.focus(), reset);
  await driver.wait(
    () =>
      driver.executeScript(
        (doneButton, resetButton) =>
          [doneButton, resetButton].every((button) => {
            const { left, top, width, height } = button.getBoundingClientRect();
            return button.contains(document.elementFromPoint(left + width / 2, top + height / 2));
          }),
        done,
        reset,
      ),
    WAIT_MS,
    "Scrolling to Reset settings hides Done or leaves Reset settings clipped",
    25,
  );
  assert.equal(
    await driver.executeScript((button) => button.getBoundingClientRect().top, done),
    doneTop,
  );
  await done.click();
  await driver.wait(
    () => driver.executeScript((button) => document.activeElement === button, opener),
    WAIT_MS,
    "Closing settings did not return focus to More settings",
    25,
  );
});
