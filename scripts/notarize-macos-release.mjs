import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import config from "../apps/desktop/src-tauri/tauri.conf.json" with { type: "json" };
import {
  checkLaunch,
  macExecutable,
  matching,
  requireNonempty,
  run,
  withDmg,
} from "./desktop-bundle.mjs";

const dist = process.argv[2];
assert.ok(dist, "Missing release artifact directory");
const { APPLE_TEAM_ID: team, APPLE_ID: id, APPLE_PASSWORD: password } = process.env;
assert.ok(team && id && password, "Missing Apple notarization credentials");
const requirement = `anchor apple generic and certificate leaf[subject.OU] = "${team}"`;

function artifact(suffix) {
  const files = matching(dist, suffix);
  assert.equal(files.length, 1, `Expected one ${suffix} in ${dist}`);
  return files[0];
}

async function verifyInstalled(source, directory, staging) {
  const app = join(staging, "installed", `${config.productName}.app`);
  mkdirSync(join(staging, "installed"), { recursive: true });
  run("ditto", [join(directory, `${config.productName}.app`), app]);
  run("codesign", [
    "--verify",
    "--deep",
    "--strict",
    "--verbose=4",
    `-R=${requirement} and identifier "${config.identifier}"`,
    app,
  ]);
  const details = run("codesign", ["--display", "--verbose=4", app], {
    stdio: ["ignore", "inherit", "pipe"],
  });
  assert.match(details.stderr, /flags=.*\(.*runtime.*\)/);
  run("xcrun", ["stapler", "validate", app]);
  run("spctl", ["--assess", "--type", "execute", "--verbose=4", app]);
  await checkLaunch(macExecutable(app), `target/macos-signing/${source}.log`);
  rmSync(app, { recursive: true });
}

const dmg = artifact(".dmg");
const archive = artifact(".app.tar.gz");
requireNonempty(`${archive}.sig`);
run("xcrun", [
  "notarytool",
  "submit",
  dmg,
  "--apple-id",
  id,
  "--password",
  password,
  "--team-id",
  team,
  "--wait",
]);
run("xcrun", ["stapler", "staple", dmg]);
run("codesign", ["--verify", "--strict", "--verbose=4", `-R=${requirement}`, dmg]);
run("xcrun", ["stapler", "validate", dmg]);
run("spctl", [
  "--assess",
  "--type",
  "open",
  "--context",
  "context:primary-signature",
  "--verbose=4",
  dmg,
]);

const staging = mkdtempSync(join(tmpdir(), "dezoomify-updater-"));
try {
  run("tar", ["-xzf", archive, "-C", staging]);
  mkdirSync("target/macos-signing", { recursive: true });
  await withDmg(dmg, (mount) => verifyInstalled("installer", mount, staging));
  await verifyInstalled("updater", staging, staging);
} finally {
  rmSync(staging, { recursive: true, force: true });
}
