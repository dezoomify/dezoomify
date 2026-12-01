import { spawn, spawnSync } from "node:child_process";
import { once } from "node:events";
import {
  closeSync,
  existsSync,
  mkdtempSync,
  openSync,
  readdirSync,
  rmdirSync,
  statSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";

export function run(command, args, options = {}) {
  const result = spawnSync(command, args, { stdio: "inherit", encoding: "utf8", ...options });
  // Spawn errors carry the argument list, which can include signing credentials.
  if (result.error) throw new Error(result.error.message);
  if (result.status !== 0)
    throw new Error(`${command} exited with ${result.signal ?? result.status}`);
  return result;
}

export function output(command, args) {
  return run(command, args, { stdio: ["ignore", "pipe", "inherit"] }).stdout.trim();
}

export function matching(dir, suffix) {
  return readdirSync(dir)
    .filter((name) => name.endsWith(suffix))
    .map((name) => join(dir, name));
}

export async function withDmg(dmg, inspect) {
  const mount = mkdtempSync(join(tmpdir(), "dezoomify-dmg-"));
  try {
    run("hdiutil", ["attach", dmg, "-nobrowse", "-readonly", "-mountpoint", mount], {
      input: "Y\n",
      stdio: ["pipe", "inherit", "inherit"],
    });
    try {
      await inspect(mount);
    } finally {
      run("hdiutil", ["detach", mount]);
    }
  } finally {
    if (existsSync(mount)) rmdirSync(mount);
  }
}

export function requireNonempty(path) {
  if (!statSync(path).size) throw new Error(`Empty ${path}`);
}

export async function checkLaunch(executable, log) {
  const fd = openSync(log, "w");
  const child = spawn(executable, [], { stdio: ["ignore", fd, fd] });
  closeSync(fd);
  const closed = once(child, "close");
  const timer = new AbortController();
  try {
    const early = await Promise.race([closed, delay(15000, null, { signal: timer.signal })]);
    if (early) throw new Error(`${executable} exited early (${early.join(", ")}); see ${log}`);
  } finally {
    timer.abort();
    child.kill("SIGKILL");
    await closed;
  }
}

export function macExecutable(app) {
  const name = output("/usr/libexec/PlistBuddy", [
    "-c",
    "Print CFBundleExecutable",
    join(app, "Contents/Info.plist"),
  ]);
  return join(app, "Contents/MacOS", name);
}
