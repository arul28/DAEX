#!/usr/bin/env node
/**
 * Runs a Node script with `--max-old-space-size` sized to this machine's RAM
 * (and Linux swap, including zram) instead of hardcoding 8192 MB, which OOM-kills
 * 4–8 GB DAEX Cloud computers running the brain and agent CLI alongside tsc/eslint.
 */
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { spawnSync } from "node:child_process";
import { pathToFileURL } from "node:url";

const MAX_CAP_MB = 8192;
const MIN_CAP_MB = 1536;

export function readLinuxSwapTotalMb() {
  if (process.platform !== "linux") return 0;
  try {
    const raw = fs.readFileSync("/proc/meminfo", "utf8");
    const match = /^SwapTotal:\s+(\d+)\s+kB$/m.exec(raw);
    return match ? Math.floor(Number(match[1]) / 1024) : 0;
  } catch {
    return 0;
  }
}

export function computeNodeMaxOldSpaceMb(totalMemMb, swapTotalMb) {
  const weighted = Math.floor(totalMemMb * 0.58 + swapTotalMb * 0.45);
  return Math.max(MIN_CAP_MB, Math.min(MAX_CAP_MB, weighted));
}

const args = process.argv.slice(2);
const isDirectRun = process.argv[1] != null && import.meta.url === pathToFileURL(path.resolve(process.argv[1])).href;
if (args.length > 0 && isDirectRun) {
  const existingNodeOpts = process.env.NODE_OPTIONS ?? "";
  const alreadyCapped = /--max-old-space-size(?:=|\s)\d+/.test(existingNodeOpts);
  const totalMemMb = Math.floor(os.totalmem() / (1024 * 1024));
  const swapTotalMb = readLinuxSwapTotalMb();
  const capMb = computeNodeMaxOldSpaceMb(totalMemMb, swapTotalMb);
  const nodeArgs = alreadyCapped ? args : [`--max-old-space-size=${capMb}`, ...args];
  const result = spawnSync(process.execPath, nodeArgs, { stdio: "inherit" });
  if (result.error) {
    console.error(result.error.message);
    process.exit(1);
  }
  if (result.signal) {
    process.kill(process.pid, result.signal);
  }
  process.exit(result.status ?? 1);
}
