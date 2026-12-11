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
//   file (no file missing, changed or extra), so the build is skipped. Exit 1 when the
//   variable is not set, so the normal build runs.
// - assert-not-prebuilt: exit 1 when ADE_PREBUILT_JS_BUILD=1. With the
//   variable set, a failed check must stop the job, never fall back to a
//   second build whose bytes the layers do not describe.
import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const desktopDir = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const appsDir = path.dirname(desktopDir);
const repoRoot = path.dirname(appsDir);
const manifestPath = path.join(appsDir, "prebuilt-js-manifest.json");
const prebuilt = process.env.ADE_PREBUILT_JS_BUILD === "1";

function listFiles(absDir, relPrefix, accept, out) {
  if (!fs.existsSync(absDir)) return;
  for (const entry of fs.readdirSync(absDir, { withFileTypes: true })) {
    const abs = path.join(absDir, entry.name);
    const rel = `${relPrefix}/${entry.name}`;
    if (entry.isDirectory()) listFiles(abs, rel, accept, out);
    else if (accept(rel, entry.name)) out.push(rel);
  }
}

export function checkPrebuiltJs() {
  if (!fs.existsSync(manifestPath)) return [`${manifestPath} is missing`];
  const manifest = JSON.parse(fs.readFileSync(manifestPath, "utf8"));
  const problems = [];
  const expected = manifest.files ?? {};
  const pkgVersion = JSON.parse(fs.readFileSync(path.join(desktopDir, "package.json"), "utf8")).version;
  if (manifest.version !== pkgVersion) problems.push(`prebuilt JS is ${manifest.version}, this checkout is stamped ${pkgVersion}`);
  const present = [];
  listFiles(path.join(desktopDir, "dist"), "apps/desktop/dist", (_rel, name) => !name.endsWith(".map") && name !== ".DS_Store", present);
  listFiles(path.join(appsDir, "ade-cli", "dist"), "apps/ade-cli/dist", (rel, name) => name.endsWith(".cjs") && rel.split("/").length === 4, present);
  // electron-builder's filter skips dotfiles; agent-skills opts .claude-plugin back in.
  const visible = (rel, prefix, allowed) => rel.slice(prefix.length + 1).split("/").every((part) => !part.startsWith(".") || allowed.includes(part));
  listFiles(path.join(desktopDir, "resources", "agent-skills"), "apps/desktop/resources/agent-skills", (rel) => visible(rel, "apps/desktop/resources/agent-skills", [".claude-plugin"]), present);
  listFiles(path.join(repoRoot, "docs", "triage"), "docs/triage", (rel) => visible(rel, "docs/triage", []), present);
  if (fs.existsSync(path.join(desktopDir, "resources", "ade-cli-help.txt"))) present.push("apps/desktop/resources/ade-cli-help.txt");
  for (const rel of present) {
    if (!Object.hasOwn(expected, rel)) {
      problems.push(`${rel} is not part of the prebuilt JS`);
      continue;
    }
    const digest = crypto.createHash("sha256").update(fs.readFileSync(path.join(repoRoot, ...rel.split("/")))).digest("hex");
    if (digest !== expected[rel]) problems.push(`${rel} differs from the prebuilt JS`);
  }
  const presentSet = new Set(present);
  for (const rel of Object.keys(expected)) if (!presentSet.has(rel)) problems.push(`${rel} is missing`);
  if (Object.keys(expected).length === 0) problems.push("the prebuilt JS manifest lists no files");
  return problems;
}

const command = process.argv[2];
if (command === "check") {
  if (!prebuilt) process.exit(1);
  const problems = checkPrebuiltJs();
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
