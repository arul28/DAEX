#!/usr/bin/env node
// Lets a release packaging job package the JS that release-core.yml's
// build-js-layers job built once, instead of building it again, so every
// platform ships the exact bytes of the signed JS layers.
//
// `npm run build` (and its prebuild hook) call this first:
//
//   node ./scripts/prebuilt-js.mjs check || (node ./scripts/prebuilt-js.mjs assert-not-prebuilt && <build>)
//
// - check: exit 0 when ADE_PREBUILT_JS_BUILD=1 and apps/desktop/dist, the
//   built CLI bundles and the brain's text resources (agent-skills,
//   ade-cli-help.txt, docs/triage) match ../prebuilt-js-manifest.json file for
//   file (no file missing, changed or extra), so the build is skipped. The
//   comparison takes the file list from the same prebuiltJsManifest() that
//   wrote the manifest. Exit 1 when the variable is not set, so the normal
//   build runs.
// - assert-not-prebuilt: exit 1 when ADE_PREBUILT_JS_BUILD=1. With the
//   variable set, a failed check must stop the job, never fall back to a
//   second build whose bytes the layers do not describe.
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

const desktopDir = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const repoRoot = path.resolve(desktopDir, "..", "..");
const manifestPath = path.join(repoRoot, "apps", "prebuilt-js-manifest.json");
const prebuilt = process.env.ADE_PREBUILT_JS_BUILD === "1";

async function checkPrebuiltJs() {
  if (!fs.existsSync(manifestPath)) return [`${manifestPath} is missing`];
  const expected = JSON.parse(fs.readFileSync(manifestPath, "utf8"));
  const { prebuiltJsManifest } = await import(
    pathToFileURL(path.join(repoRoot, "scripts", "release-tools", "layers", "build-signed-layers.mjs")).href
  );
  const version = JSON.parse(fs.readFileSync(path.join(desktopDir, "package.json"), "utf8")).version;
  const actual = prebuiltJsManifest(repoRoot, version);
  const problems = [];
  if (expected.version !== version) problems.push(`prebuilt JS is ${expected.version}, this checkout is stamped ${version}`);
  const want = expected.files ?? {};
  if (Object.keys(want).length === 0) problems.push("the prebuilt JS manifest lists no files");
  for (const [rel, digest] of Object.entries(actual.files)) {
    if (!Object.hasOwn(want, rel)) problems.push(`${rel} is not part of the prebuilt JS`);
    else if (want[rel] !== digest) problems.push(`${rel} differs from the prebuilt JS`);
  }
  for (const rel of Object.keys(want)) if (!Object.hasOwn(actual.files, rel)) problems.push(`${rel} is missing`);
  return problems;
}

const command = process.argv[2];
if (command === "check") {
  if (!prebuilt) process.exit(1);
  const problems = await checkPrebuiltJs();
  if (problems.length > 0) {
    for (const problem of problems.slice(0, 50)) console.error(`[prebuilt-js] ${problem}`);
    console.error(`[prebuilt-js] ${problems.length} problem(s); refusing to package JS the signed layers do not describe.`);
    process.exit(1);
  }
  console.log("[prebuilt-js] Packaging the JS built once by build-js-layers (all files match).");
  process.exit(0);
} else if (command === "assert-not-prebuilt") {
  if (prebuilt) {
    console.error("[prebuilt-js] ADE_PREBUILT_JS_BUILD=1 but the prebuilt JS check failed; not building it again.");
    process.exit(1);
  }
  process.exit(0);
} else {
  console.error("Usage: prebuilt-js.mjs <check|assert-not-prebuilt>");
  process.exit(2);
}
