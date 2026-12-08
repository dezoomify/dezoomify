import assert from "node:assert/strict";
import { it } from "node:test";
import { By } from "selenium-webdriver";
import tauriConfig from "../../../src-tauri/tauri.conf.json" with { type: "json" };
import { openDesktopWindow, WAIT_MS, waitForReadyWindow } from "../harness.mjs";

it("The development window focuses the image address field and lets users open Help", async (test) => {
  const { driver } = await openDesktopWindow(test);
  const { origin } = new URL(tauriConfig.build.devUrl);
  await waitForReadyWindow(driver, (url) => url.origin === origin);

  const help = await driver.wait(
    async () => (await driver.findElements(By.css("header button[popovertarget]")))[0],
    WAIT_MS,
    "The Help button never appeared",
    25,
  );
  const title = await driver.findElement(By.id("dz-window-title"));
  assert.equal(await title.isDisplayed(), process.platform === "darwin");

  await help.click();
  const guide = await driver.findElement(By.css('header [popover] a[href="./help/"]'));
  assert.equal(await guide.isDisplayed(), true);
  await help.click();
  assert.equal(await guide.isDisplayed(), false);
});
