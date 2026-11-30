import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { once } from "node:events";
import { mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { rm } from "node:fs/promises";
import net from "node:net";
import { tmpdir } from "node:os";
import path from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { Builder } from "selenium-webdriver";

export const WAIT_MS = 15_000;

export async function waitForReadyWindow(driver, matchesUrl) {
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

async function webdriverPort() {
  const probe = net.createServer().listen(0, "127.0.0.1");
  await once(probe, "listening");
  const { port } = probe.address();
  await new Promise((resolve, reject) => {
    probe.close((error) => (error ? reject(error) : resolve()));
  });
  return port;
}

function profileEnv(home) {
  const env = {
    HOME: home,
    XDG_CONFIG_HOME: path.join(home, ".config"),
    XDG_DATA_HOME: path.join(home, ".local/share"),
    XDG_CACHE_HOME: path.join(home, ".cache"),
    MESA_SHADER_CACHE_DISABLE: "1",
  };
  if (process.platform === "linux") {
    mkdirSync(env.XDG_CONFIG_HOME);
    writeFileSync(
      path.join(env.XDG_CONFIG_HOME, "user-dirs.dirs"),
      'XDG_DOWNLOAD_DIR="$HOME/Downloads"\n',
    );
  } else if (process.platform === "win32") {
    Object.assign(env, {
      USERPROFILE: home,
      APPDATA: path.join(home, "AppData", "Roaming"),
      LOCALAPPDATA: path.join(home, "AppData", "Local"),
      TEMP: path.join(home, "Temp"),
      WEBVIEW2_USER_DATA_FOLDER: path.join(home, "AppData", "Local", "WebView2"),
    });
    env.TMP = env.TEMP;
    for (const dir of [env.APPDATA, env.LOCALAPPDATA, env.TEMP]) {
      mkdirSync(dir, { recursive: true });
    }
  }
  return env;
}

async function waitForDriver(url, appFailure) {
  const deadline = performance.now() + 60_000;
  let status = "no response";
  while (!appFailure() && performance.now() < deadline) {
    try {
      const response = await fetch(`${url}/status`, { signal: AbortSignal.timeout(2_000) });
      if (response.ok) {
        const { value } = await response.json();
        if (value?.ready) return;
        status = value?.message ?? "waiting for the window";
      } else {
        status = `HTTP ${response.status}`;
      }
    } catch (error) {
      status = error.cause?.message ?? error.message;
    }
    await delay(250);
  }
  throw new Error(
    appFailure() ?? `WebDriver at ${url} was not ready within 60 seconds (${status})`,
  );
}

export async function openDesktopWindow(test) {
  const binary = process.env.DEZOOMIFY_WINDOW_E2E_APP_BIN;
  if (!binary)
    throw new Error("Run cargo xtask test desktop --e2e-window to build the test window");
  const port = await webdriverPort();
  const home = mkdtempSync(path.join(tmpdir(), "dezoomify-window-"));
  const downloads = path.join(home, "Downloads");
  let driver;
  let app;
  let closed;
  let logs = "";
  test.after(async () => {
    try {
      await driver?.quit();
    } finally {
      if (app && app.exitCode === null && app.signalCode === null) {
        app.kill();
        if (!(await Promise.race([closed, delay(2000, false, { ref: false })]))) {
          app.kill("SIGKILL");
        }
      }
      await closed;
      if (logs) test.diagnostic(logs.trim());
      // WebView2 subprocesses can still hold profile files after the app exits.
      await rm(home, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 });
    }
  });
  mkdirSync(downloads);
  app = spawn(binary, [], {
    env: { ...process.env, ...profileEnv(home), TAURI_WEBDRIVER_PORT: String(port) },
    stdio: ["ignore", "pipe", "pipe"],
  });
  let startupFailure;
  closed = new Promise((resolve) => app.once("close", () => resolve(true)));
  app.once("error", (error) => {
    startupFailure = error.message;
  });
  app.once("exit", (code, signal) => {
    startupFailure = `The desktop app exited before WebDriver was ready (${code ?? signal})`;
  });
  for (const stream of [app.stdout, app.stderr]) {
    stream.on("data", (data) => {
      logs = (logs + data).slice(-4000);
    });
  }

  const url = `http://127.0.0.1:${port}`;
  await waitForDriver(url, () => startupFailure);
  driver = await new Builder().usingServer(url).withCapabilities({ browserName: "wry" }).build();
  await driver.manage().setTimeouts({ script: 20_000, pageLoad: 20_000, implicit: 0 });
  return { driver, downloads };
}
