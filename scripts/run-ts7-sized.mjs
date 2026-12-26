#!/usr/bin/env node
import { createHash } from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { pathToFileURL } from "node:url";
import { computeNodeMaxOldSpaceMb, effectiveTotalMemMb, readLinuxSwapTotalMb } from "./run-node-sized.mjs";

// Reuse the repo's RAM headroom for Go's soft GC limit. Linux can report
// host swap in /proc/meminfo even when the container cannot use it.
function swapBudgetMb(ramMb) {
  const swapMb = readLinuxSwapTotalMb();
  if (!swapMb) return 0;
  for (const [file, includedRam] of [
    ["/sys/fs/cgroup/memory.swap.max", 0],
    ["/sys/fs/cgroup/memory/memory.memsw.limit_in_bytes", ramMb],
  ]) {
    try {
      const bytes = Number(fs.readFileSync(file, "utf8").trim());
      if (Number.isFinite(bytes)) return Math.min(swapMb, Math.max(0, Math.floor(bytes / 2 ** 20) - includedRam));
    } catch {
      // This cgroup hierarchy may not have a swap controller.
    }
  }
  return swapMb;
}

if (!process.env.GOMEMLIMIT) {
  const ramMb = effectiveTotalMemMb();
  process.env.GOMEMLIMIT = `${computeNodeMaxOldSpaceMb(ramMb, swapBudgetMb(ramMb))}MiB`;
}

/** Where `dir` really is: Node resolves the link this script was reached by, but not the one in the working folder. */
function realFolder(dir) {
  try {
    return fs.realpathSync.native(dir);
  } catch {
    return path.resolve(dir);
  }
}

const repoRoot = realFolder(path.join(import.meta.dirname, ".."));
const NATIVE_TSC = path.join("node_modules", "typescript-native", "bin", "tsc");
/** A build (`tsc -b`) refuses `--tsBuildInfoFile` and keeps its own build info; the rest check nothing. */
const NOT_ONE_CHECK = ["-b", "--build", "-v", "--version", "-h", "--help", "--all", "--init", "--showconfig"];
/** `--flag=value`, which tsc takes for no option at all: it wants two arguments. */
const FLAG_WITH_VALUE = /^(--?[a-z]+)=(.*)$/is;

/** `from` and its parents, stopping at the repo root: a lane worktree sits inside another checkout. */
function* ancestors(from) {
  for (let dir = path.resolve(from); ; dir = path.dirname(dir)) {
    yield dir;
    if (!path.relative(repoRoot, dir) || dir === path.dirname(dir)) return;
  }
}

/**
 * The TypeScript 7 launcher this package uses: its own install, or one an
 * ancestor holds (npm hoists the Workers workspace's to the repo root). Both
 * TypeScripts publish a "tsc" bin, so the alias's launcher is named by path;
 * it execs the platform binary directly and handles Windows .exe paths.
 */
function resolveNativeTsc(cwd) {
  for (const dir of ancestors(cwd)) {
    const candidate = path.join(dir, NATIVE_TSC);
    if (fs.existsSync(candidate)) return candidate;
  }
  return null;
}

/** Where `npm install` brings TypeScript 7 in: the nearest package.json that asks for it. */
function installDirFor(cwd) {
  for (const dir of ancestors(cwd)) {
    try {
      const { dependencies, devDependencies } = JSON.parse(fs.readFileSync(path.join(dir, "package.json"), "utf8"));
      if (dependencies?.["typescript-native"] || devDependencies?.["typescript-native"]) return dir;
    } catch {
      // No readable package.json here.
    }
  }
  return cwd;
}

const slug = (value) => value.replace(/[^A-Za-z0-9._]+/g, "-").replace(/^-+|-+$/g, "");

/** One build info per package and tsconfig: `apps/web` checks two, and they must not overwrite each other. */
function buildInfoName(cwd, project) {
  const resolved = path.resolve(cwd, project ?? ".");
  const config = resolved.toLowerCase().endsWith(".json") ? resolved : path.join(resolved, "tsconfig.json");
  const configKey = path.relative(cwd, config).replace(/\.json$/i, "");
  const packageKey = path.relative(repoRoot, cwd);
  // `api/tsconfig.json` and `api-tsconfig.json` read the same once their slashes are gone.
  const hash = createHash("sha256").update(JSON.stringify([packageKey, configKey])).digest("hex").slice(0, 8);
  return `${slug(packageKey) || "root"}__${slug(configKey)}-${hash}.tsbuildinfo`;
}

const args = process.argv.slice(2).flatMap((arg) => FLAG_WITH_VALUE.exec(arg)?.slice(1) ?? [arg]);
const flags = args.map((arg) => arg.toLowerCase());
const lastFlag = (...names) => flags.findLastIndex((flag) => names.includes(flag));

// npm runs in the app directory. Keep CI's explicit build info path and
// allow a full check with --incremental false.
const cwd = realFolder(process.cwd());
if (lastFlag(...NOT_ONE_CHECK) === -1) {
  const incremental = lastFlag("--incremental", "-i");
  const project = lastFlag("--project", "-p");
  if (incremental === -1) args.push("--incremental");
  if ((incremental === -1 || flags[incremental + 1] !== "false") && lastFlag("--tsbuildinfofile") === -1) {
    args.push(
      "--tsBuildInfoFile",
      path.join(repoRoot, ".ade", "cache", buildInfoName(cwd, project === -1 ? null : args[project + 1])),
    );
  }
}

const nativeTsc = resolveNativeTsc(cwd);
if (!nativeTsc) {
  console.error(`TypeScript 7 (typescript-native) is not installed for ${cwd}. Run npm install in ${installDirFor(cwd)}.`);
  process.exit(1);
}
process.argv.splice(2, Infinity, ...args);
await import(pathToFileURL(nativeTsc).href);
