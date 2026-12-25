#!/usr/bin/env node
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

// npm runs in the app directory. Keep CI's explicit build info path and
// allow a full check with --incremental false.
const args = process.argv.slice(2).map(arg => arg.toLowerCase());
const incremental = args.findLastIndex(arg => arg === "--incremental" || arg === "-i");
if (incremental === -1) process.argv.push("--incremental");
if ((incremental === -1 || args[incremental + 1] !== "false") && !args.includes("--tsbuildinfofile")) {
  const file = `${path.basename(process.cwd())}.tsbuildinfo`;
  process.argv.push("--tsBuildInfoFile", path.resolve(import.meta.dirname, "../.ade/cache", file));
}

// Both TypeScripts publish a "tsc" bin. Use the alias's launcher, which
// execs the platform binary directly and handles Windows .exe paths.
await import(pathToFileURL(path.resolve("node_modules/typescript-native/bin/tsc")).href);
