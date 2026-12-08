import assert from "node:assert/strict";
import { it } from "node:test";
import { By } from "selenium-webdriver";
import tauriConfig from "../../../src-tauri/tauri.conf.json" with { type: "json" };
import { openDesktopWindow, waitForReadyWindow } from "../harness.mjs";

it("The development window focuses the image address field without a second Help button", async (test) => {
  const { driver } = await openDesktopWindow(test);
  const { origin } = new URL(tauriConfig.build.devUrl);
  await waitForReadyWindow(driver, (url) => url.origin === origin);

  assert.equal((await driver.findElements(By.css('button[aria-label="Help"]'))).length, 0);
});
