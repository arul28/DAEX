#!/usr/bin/env node
/**
 * Runs a Node script with `--max-old-space-size` sized to this machine's RAM
 * (capped by Linux cgroups when containerized, plus Linux swap / zram) instead
 * of hardcoding 8192 MB, which OOM-kills 4–8 GB DAEX Cloud computers running
 * the brain and agent CLI alongside tsc/eslint.
 */
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";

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

/** Reads Linux cgroup v2/v1 memory ceiling in MB when finite, else null. */
export function readLinuxCgroupMemoryLimitMb() {
  if (process.platform !== "linux") return null;
  for (const candidate of ["/sys/fs/cgroup/memory.max", "/sys/fs/cgroup/memory/memory.limit_in_bytes"]) {
    try {
      const raw = fs.readFileSync(candidate, "utf8").trim();
      if (!raw || raw === "max") continue;
      const bytes = Number(raw);
      if (Number.isFinite(bytes) && bytes > 0 && bytes < Number.MAX_SAFE_INTEGER) {
        return Math.floor(bytes / (1024 * 1024));
      }
    } catch {
      // File absent on this cgroup hierarchy.
    }
  }
  return null;
}

export function effectiveTotalMemMb() {
  const hostMb = Math.floor(os.totalmem() / (1024 * 1024));
  const cgroupMb = readLinuxCgroupMemoryLimitMb();
  return cgroupMb != null && cgroupMb > 0 && cgroupMb < hostMb ? cgroupMb : hostMb;
}

export function computeNodeMaxOldSpaceMb(totalMemMb, swapTotalMb) {
  const weighted = Math.floor(totalMemMb * 0.58 + swapTotalMb * 0.45);
  return Math.max(MIN_CAP_MB, Math.min(MAX_CAP_MB, weighted));
}

function canonicalEntryPath(filePath) {
  const resolved = path.resolve(filePath);
  let canonical = resolved;
  try {
    canonical = fs.realpathSync.native(resolved);
  } catch {
    // Keep resolved path when realpath fails.
  }
  return process.platform === "win32" || process.platform === "darwin" ? canonical.toLowerCase() : canonical;
}

function isDirectRun() {
  if (!process.argv[1]) return false;
  return canonicalEntryPath(fileURLToPath(import.meta.url)) === canonicalEntryPath(process.argv[1]);
}

if (isDirectRun()) {
  const args = process.argv.slice(2);
  if (args.length === 0) {
    console.error("Usage: node scripts/run-node-sized.mjs <script> [args...]");
    process.exit(1);
  }
  const existingNodeOpts = process.env.NODE_OPTIONS ?? "";
  const alreadyCapped = /--max-old-space-size(?:=|\s)\d+/.test(existingNodeOpts);
  const capMb = computeNodeMaxOldSpaceMb(effectiveTotalMemMb(), readLinuxSwapTotalMb());
  const nodeArgs = alreadyCapped ? args : [`--max-old-space-size=${capMb}`, ...args];
  // Become the tool instead of waiting beside it: an idle launcher holds ~135 MB
  // for the whole typecheck or lint. Same pid, stdio, signals and exit code.
  // Windows has no execve, so there (and on an older Node) it stays the parent.
  if (process.platform !== "win32" && typeof process.execve === "function") {
    process.execve(process.execPath, [process.execPath, ...nodeArgs], process.env);
  }
  const result = spawnSync(process.execPath, nodeArgs, { stdio: "inherit", windowsHide: true });
  if (result.error) {
    console.error(result.error.message);
    process.exit(1);
  }
  if (result.signal) {
    try {
      process.kill(process.pid, result.signal);
    } catch {
      process.exit(1);
    }
  }
  process.exit(result.status ?? 1);
}
