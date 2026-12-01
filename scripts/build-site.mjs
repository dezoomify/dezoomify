#!/usr/bin/env node
// Single website builder: regenerates every derived artifact (help pages,
// wasm glue) and assembles the deployable website under dist/.
// The website-deploy workflow runs this on GitHub Actions and
// uploads dist/ to Cloudflare Pages with wrangler; `cargo xtask build web`
// runs the same script locally. Nothing under dist/ is committed.
//
// Usage:
//   node scripts/build-site.mjs            # full build (help, wasm glue,
//                                           # Vite app, dist/)
//   node scripts/build-site.mjs --no-wasm  # help + Vite + dist/, using the
//                                           # existing wasm/ glue)
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const ROOT = path.dirname(path.dirname(fileURLToPath(import.meta.url)));
const DIST = path.join(ROOT, "dist");
const DIST_MAX_BYTES = 32 * 1024 * 1024;
const JS_WARN_BYTES = 750_000;
const JS_MAX_BYTES = 1_000_000;

// _routes.json in the output directory keeps every other path static-only.
const ROUTES = { version: 1, include: ["/api/proxy"], exclude: [] };

function run(cmd, args, opts = {}) {
  const res = spawnSync(cmd, args, { stdio: "inherit", cwd: ROOT, ...opts });
  if (res.status !== 0) {
    throw new Error(`${cmd} ${args.join(" ")} failed (exit ${res.status})`);
  }
}

// Copy a whole source tree into dist/ (destRel drops the source prefix).
function copyTree(srcRel, destRel) {
  fs.cpSync(path.join(ROOT, srcRel), path.join(DIST, destRel), { recursive: true });
}

/** The entry bundle, imported glue, and referenced binary must all be present. */
function hasViteAssets() {
  const assets = path.join(DIST, "assets");
  if (!fs.existsSync(assets)) return false;
  const names = fs.readdirSync(assets);
  return [/^index-.+\.js$/, /^dezoomify-wasm-.+\.js$/, /^dezoomify-wasm_bg-.+\.wasm$/].every(
    (pattern) => names.some((name) => pattern.test(name)),
  );
}

function checkSizeBudgets() {
  const assetPrefix = path.join(DIST, "assets") + path.sep;
  let total = 0;
  let javascript = 0;
  for (const entry of fs.readdirSync(DIST, { recursive: true, withFileTypes: true })) {
    if (entry.isDirectory()) continue;
    const file = path.join(entry.parentPath, entry.name);
    const bytes = fs.statSync(file).size;
    total += bytes;
    if (file.startsWith(assetPrefix) && file.endsWith(".js")) javascript += bytes;
  }
  if (total > DIST_MAX_BYTES)
    throw new Error(`dist/ is ${total} bytes, over the ${DIST_MAX_BYTES}-byte budget`);
  if (javascript > JS_MAX_BYTES)
    throw new Error(`dist/assets JS is ${javascript} bytes, over the ${JS_MAX_BYTES}-byte budget`);
  if (javascript > JS_WARN_BYTES)
    console.warn(`dist/assets JS is ${javascript} bytes, over the ${JS_WARN_BYTES}-byte warning`);
  console.log(`build-site: dist/ assembled (${total} bytes, ${javascript} bytes of JavaScript)`);
}

function main() {
  const noWasm = process.argv.includes("--no-wasm");

  // 1. Help pages from docs/user.
  run(process.execPath, ["scripts/build-help.mjs"]);

  // 2. Regenerate the release WASM and glue shared with the extension.
  if (!noWasm) run("cargo", ["xtask", "build", "wasm", "--web"]);

  // 3. Vite production build: hashed JavaScript and WASM assets under dist/assets/.
  fs.rmSync(DIST, { recursive: true, force: true });
  run(process.execPath, ["node_modules/vite/bin/vite.js", "build"]);

  // 4. Assemble help and Function routes.
  for (const name of ["favicon.svg", "favicon.png"]) {
    // Help pages at /help/ reference their parent directory's favicon.
    copyTree(name, name);
  }
  copyTree("help", "help");
  fs.writeFileSync(path.join(DIST, "_routes.json"), `${JSON.stringify(ROUTES, null, 2)}\n`);

  // 5. Sanity: the served tree must contain the deployed contract's keys.
  for (const must of [
    "index.html",
    "404.html",
    "privacy.html",
    "terms.html",
    "help/index.html",
    "_redirects",
    "_routes.json",
  ]) {
    if (!fs.existsSync(path.join(DIST, must))) {
      throw new Error(`assembled dist/ is missing ${must}`);
    }
  }
  if (!hasViteAssets()) {
    throw new Error("assembled dist/assets is missing the entry bundle or WASM assets");
  }
  checkSizeBudgets();
}

main();
