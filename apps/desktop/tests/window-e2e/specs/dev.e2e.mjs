import { it } from "node:test";
import tauriConfig from "../../../src-tauri/tauri.conf.json" with { type: "json" };
import { openDesktopWindow, waitForReadyWindow } from "../harness.mjs";

it("The development window opens with a focused image address field", async (test) => {
  const { driver } = await openDesktopWindow(test);
  const { origin } = new URL(tauriConfig.build.devUrl);
  await waitForReadyWindow(driver, (url) => url.origin === origin);
});
