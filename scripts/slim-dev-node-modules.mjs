/**
 * Makes a dev checkout's node_modules smaller on glibc Linux x64: a developer's
 * machine or a DAEX Cloud lane. Never a release or CI job.
 *
 * npm installs every Linux x64 build of two agent CLIs, because their packages
 * do not say which libc or CPU level they need. One of each can run here, so in
 * apps/desktop and apps/ade-cli this:
 *
 *   1. removes the builds that cannot be the one in use: OpenCode's musl and
 *      no-AVX2 builds and Copilot's musl build (about 2 GB in all);
 *   2. makes the remaining agent CLI binaries, which are the same bytes in both
 *      apps, one file with two names (hard links, about 1.2 GB).
 *
 * The lockfiles do not change: the next `npm ci` or `npm install` puts
 * everything back, and running this again takes it away again. A hard link is
 * safe because nothing writes into these files: npm and OpenCode's postinstall
 * unlink a file before they write it, and scripts/ci/slim-core-node-modules.sh
 * renames a new file over it.
 *
 * Run it after an `npm ci`, not in a lane template that copies node_modules
 * from another checkout: DAEX records those copies for reuse as it makes them,
 * and a later change to one stops the reuse.
 *
 *   node scripts/slim-dev-node-modules.mjs
 *
 * `npm run setup` runs it. DAEX_KEEP_ALL_AGENT_BINARIES=1 turns it off.
 */
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

const APPS = ["apps/desktop", "apps/ade-cli"];
/** Binaries only: smaller files (scripts, schemas) stay separate. */
const LINK_MIN_BYTES = 5 * 1024 * 1024;

const OPENCODE = { name: "@opencode/cli-linux-x64", binary: "bin/opencode" };
const COPILOT = { name: "@microsoft/copilot-sdk-linux-x64", binary: "prebuilds/linux-x64/copilot-runtime" };

/** A package to remove, and the one that must be installed and runnable for that. */
const UNUSED = [
  { name: "@opencode/cli-linux-x64-baseline", usedInstead: OPENCODE },
  { name: "@opencode/cli-linux-x64-musl", usedInstead: OPENCODE },
  { name: "@opencode/cli-linux-x64-baseline-musl", usedInstead: OPENCODE },
  { name: "@microsoft/copilot-sdk-linuxmusl-x64", usedInstead: COPILOT },
];

/** Packages with the same agent CLI binaries in both apps. */
const SHARED = [
  "@openai/codex-linux-x64",
  "@anthropic-ai/claude-agent-sdk-linux-x64",
  "@microsoft/copilot-sdk-linux-x64",
  "@opencode/cli-linux-x64",
  // Its postinstall hard-links the binary above to bin/opencode.exe.
  "@opencode/cli",
];

/** Set by CI and by the jobs and commands that build something to publish. */
const RELEASE_ENV = ["CI", "GITHUB_ACTIONS", "ADE_RELEASE_TAG", "ADE_DESKTOP_VERSION", "ADE_PACKAGE_CHANNEL"];

function readCpuFlags() {
  try {
    return fs.readFileSync("/proc/cpuinfo", "utf8");
  } catch {
    return "";
  }
}

function glibcVersion() {
  if (process.platform !== "linux") return null;
  process.report.excludeNetwork = true;
  return process.report.getReport().header.glibcVersionRuntime ?? null;
}

/** Why this computer or job must keep every package, or null when it can be slimmed. */
export function reasonToKeepAll({
  env = process.env,
  platform = process.platform,
  arch = process.arch,
  glibc = glibcVersion(),
  cpuInfo = readCpuFlags(),
} = {}) {
  if (platform !== "linux" || arch !== "x64") return `${platform}-${arch} is not Linux x64`;
  if (!glibc) return "this Linux does not use glibc";
  // Without AVX2 OpenCode's postinstall picks the `-baseline` build.
  if (!/\bavx2\b/.test(cpuInfo)) return "this CPU has no AVX2";
  const releaseVariable = RELEASE_ENV.find((name) => env[name] && env[name] !== "false" && env[name] !== "0");
  if (releaseVariable) return `${releaseVariable} is set (CI and release jobs keep every package)`;
  if (env.DAEX_KEEP_ALL_AGENT_BINARIES === "1") return "DAEX_KEEP_ALL_AGENT_BINARIES=1";
  // npm reads these names in any case, and sets them for the scripts it runs:
  // `npm run setup -- --dry-run` arrives here as one, not as an argument.
  const npmVariable = Object.keys(env).find((name) => (
    /^npm_config_(?:os|cpu|libc|dry_run|package_lock_only)$/i.test(name) && env[name] && env[name] !== "false"
  ));
  if (npmVariable) return `${npmVariable} is set (npm installs nothing here, or for another platform)`;
  return null;
}

/** `lstat` of a real folder; null for a missing path or a symlink, which can lead to another checkout. */
function isRealDirectory(target) {
  return Boolean(fs.lstatSync(target, { throwIfNoEntry: false })?.isDirectory());
}

/** The package's folder when it and every folder above it in node_modules is real. */
function installedPackageDir(nodeModules, name) {
  const [scope, base] = name.split("/");
  const directory = path.join(nodeModules, scope, base);
  return [nodeModules, path.join(nodeModules, scope), directory].every(isRealDirectory) ? directory : null;
}

function versionOf(packageDir) {
  try {
    return JSON.parse(fs.readFileSync(path.join(packageDir, "package.json"), "utf8")).version ?? null;
  } catch {
    return null;
  }
}

function isRunnable(file) {
  const stat = fs.lstatSync(file, { throwIfNoEntry: false });
  return Boolean(stat?.isFile() && stat.size > 0 && (stat.mode & 0o111));
}

function* filesIn(directory) {
  for (const entry of fs.readdirSync(directory, { withFileTypes: true })) {
    const full = path.join(directory, entry.name);
    if (entry.isDirectory()) yield* filesIn(full);
    else if (entry.isFile()) yield full;
  }
}

function sameBytes(left, right) {
  const size = 4 * 1024 * 1024;
  const buffers = [Buffer.allocUnsafe(size), Buffer.allocUnsafe(size)];
  const files = [];
  try {
    for (const file of [left, right]) files.push(fs.openSync(file, "r"));
    for (;;) {
      const [a, b] = files.map((file, index) => buffers[index].subarray(0, readFully(file, buffers[index])));
      if (!a.equals(b)) return false;
      if (a.length < size) return true;
    }
  } finally {
    for (const file of files) fs.closeSync(file);
  }
}

function readFully(file, buffer) {
  let filled = 0;
  while (filled < buffer.length) {
    const count = fs.readSync(file, buffer, filled, buffer.length - filled, null);
    if (count === 0) break;
    filled += count;
  }
  return filled;
}

/** Makes `target` another name of `source`. False on a disk that cannot. */
function hardLinkOver(source, target) {
  const temp = `${target}.${process.pid}.link`;
  try {
    fs.linkSync(source, temp);
    fs.renameSync(temp, target);
    return true;
  } catch (error) {
    if (["EXDEV", "EPERM", "ENOTSUP", "EOPNOTSUPP", "EMLINK", "ENOSYS"].includes(error.code)) return false;
    throw error;
  } finally {
    fs.rmSync(temp, { force: true });
  }
}

function removeUnused(nodeModules) {
  const removed = [];
  for (const { name, usedInstead } of UNUSED) {
    const directory = installedPackageDir(nodeModules, name);
    const kept = installedPackageDir(nodeModules, usedInstead.name);
    if (!directory || !kept) continue;
    if (versionOf(kept) === null || versionOf(kept) !== versionOf(directory)) continue;
    if (!isRunnable(path.join(kept, usedInstead.binary))) continue;
    fs.rmSync(directory, { recursive: true, force: true });
    removed.push(name);
  }
  return removed;
}

function linkShared(fromModules, toModules) {
  let linked = 0;
  for (const name of SHARED) {
    const from = installedPackageDir(fromModules, name);
    const to = installedPackageDir(toModules, name);
    if (!from || !to || versionOf(from) === null || versionOf(from) !== versionOf(to)) continue;
    for (const source of filesIn(from)) {
      const target = path.join(to, path.relative(from, source));
      const [a, b] = [source, target].map((file) => fs.lstatSync(file, { throwIfNoEntry: false }));
      if (!b?.isFile() || a.size < LINK_MIN_BYTES || a.size !== b.size || a.mode !== b.mode || a.uid !== b.uid) continue;
      if (a.dev !== b.dev || a.ino === b.ino || !sameBytes(source, target)) continue;
      // An npm install running at the same time may have replaced either file.
      const unchanged = [[source, a], [target, b]].every(([file, before]) => {
        const now = fs.lstatSync(file, { throwIfNoEntry: false });
        return now?.ino === before.ino && now.mtimeMs === before.mtimeMs && now.size === before.size;
      });
      if (!unchanged) continue;
      if (!hardLinkOver(source, target)) return linked;
      linked += 1;
    }
  }
  return linked;
}

/** @returns {{ skipped: string | null, removed: string[], linked: number }} */
export function slimDevNodeModules({ repoRoot, host = {}, log = console.log } = {}) {
  const skipped = reasonToKeepAll(host);
  if (skipped) {
    log(`[slim-dev-node-modules] kept every package: ${skipped}`);
    return { skipped, removed: [], linked: 0 };
  }
  const trees = APPS.map((app) => path.join(repoRoot, app, "node_modules"));
  const removed = trees.flatMap((nodeModules, index) => removeUnused(nodeModules).map((name) => `${APPS[index]}: ${name}`));
  const linked = linkShared(trees[0], trees[1]);
  log(`[slim-dev-node-modules] removed ${removed.length} unused agent CLI build(s), shared ${linked} file(s) between the two apps`);
  return { skipped: null, removed, linked };
}

if (process.argv[1] && pathToFileURL(path.resolve(process.argv[1])).href === import.meta.url) {
  slimDevNodeModules({ repoRoot: path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..") });
}
