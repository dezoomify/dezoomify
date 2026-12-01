import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { closeSync, mkdtempSync, openSync, readFileSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import {
  checkLaunch,
  macExecutable,
  matching,
  output,
  requireNonempty,
  run,
  withDmg,
} from "./desktop-bundle.mjs";

function newest(dir, suffix) {
  const files = matching(resolve("target/release/bundle", dir), suffix);
  if (!files.length) throw new Error(`Missing ${suffix} bundle in ${dir}`);
  return files.sort((a, b) => statSync(b).mtimeMs - statSync(a).mtimeMs)[0];
}

function xvfbLaunch(executable, log, env = process.env) {
  const fd = openSync(log, "w");
  try {
    const result = spawnSync("xvfb-run", ["-a", "timeout", "20", executable], {
      stdio: ["ignore", fd, fd],
      env,
    });
    if (result.error) throw result.error;
    assert.equal(result.status, 124, `Expected ${executable} to stay open; see ${log}`);
  } finally {
    closeSync(fd);
  }
}

function linux() {
  const deb = newest("deb", ".deb");
  run("sudo", ["apt-get", "install", "-y", deb]);
  const pkg = output("dpkg-deb", ["-f", deb, "Package"]);
  const bin = output("dpkg", ["-L", pkg])
    .split("\n")
    .find((path) => path.endsWith("/dezoomify-desktop"));
  assert.ok(bin, `Missing desktop executable in ${pkg}`);
  xvfbLaunch(bin, "bundle-launch.log");
  xvfbLaunch(newest("appimage", ".AppImage"), "appimage-launch.log", {
    ...process.env,
    APPIMAGE_EXTRACT_AND_RUN: "1",
  });
}

async function macos() {
  await withDmg(newest("dmg", ".dmg"), async (mount) => {
    const [app] = matching(mount, ".app");
    assert.ok(app, "Missing app in DMG");
    assert.ok(
      readFileSync("target/desktop-dmg/background.png").equals(
        readFileSync(join(mount, ".background/background.png")),
      ),
      "DMG background mismatch",
    );
    requireNonempty(join(mount, ".DS_Store"));
    const signature = spawnSync(
      "codesign",
      ["--verify", "--deep", "--strict", "--verbose=4", app],
      { encoding: "utf8" },
    );
    if (signature.error) throw signature.error;
    writeFileSync("signature.log", signature.stderr);
    process.stderr.write(signature.stderr);
    assert.equal(signature.status, 0, "Invalid app signature");
    run("open", ["-a", "Finder", mount]);
    await delay(2000);
    run("screencapture", ["-x", "dmg-installation.png"]);
    await checkLaunch(macExecutable(app), "bundle-launch.log");
  });
}

async function windows() {
  const dir = mkdtempSync(join(tmpdir(), "dezoomify-install-"));
  // NSIS requires /D to be the last argument, unquoted even with spaces.
  run(newest("nsis", ".exe"), ["/S", `/D=${dir}`], { windowsVerbatimArguments: true });
  await checkLaunch(join(dir, "dezoomify-desktop.exe"), "bundle-launch.log");
}

await { linux, darwin: macos, win32: windows }[process.platform]();
