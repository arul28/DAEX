import fs from "node:fs";
import { syncBuiltinESMExports } from "node:module";
import os from "node:os";
import path from "node:path";

// Test-only. The CLI and desktop suites use the same Node worker for many
// files. Install once on the actual fs object, even across Vitest module resets.
const installed = Symbol.for("daex.testTempSafety");

export function installTestTempSafety(): () => void {
  const host = fs as typeof fs & { [installed]?: () => void };
  if (host[installed]) return host[installed];

  const temp = fs.realpathSync.native(os.tmpdir());
  const owned = new Map<string, fs.BigIntStats>();
  const cleanup = new Set<string>();
  const realpath = fs.realpathSync.native;
  const lstat = fs.lstatSync;

  function remember(created: string | Buffer): void {
    const dir = realpath(created);
    owned.set(dir, lstat(dir, { bigint: true }));
    // Keep the existing automatic cleanup convention. Other fixtures have
    // their own lifetimes, including worker-wide database templates.
    if (path.basename(dir).startsWith("ade-") && dir.startsWith(temp + path.sep)) cleanup.add(dir);
  }

  function check(target: fs.PathLike, options?: fs.RmOptions): void {
    if (!options?.recursive) return;
    const stat = lstat(target, { throwIfNoEntry: false });
    if (!stat?.isDirectory()) return; // rm unlinks a final symlink without descending.
    // Resolve intermediates before comparing. A link under a fixture may
    // point back into a real checkout. Reject a replaced fixture root too.
    const resolved = realpath(target);
    for (let dir = resolved; ; dir = path.dirname(dir)) {
      const created = owned.get(dir);
      if (created) {
        const now = lstat(dir, { bigint: true });
        if (now.dev === created.dev && now.ino === created.ino && now.isDirectory()) return;
      }
      if (dir === path.dirname(dir)) break;
    }
    throw new Error(`Refusing recursive test removal outside a directory created by mkdtemp: ${resolved}`);
  }

  const { mkdtempSync, rmSync, rm } = fs;
  const { mkdtemp, rm: rmAsync } = fs.promises;
  fs.mkdtempSync = ((...args: Parameters<typeof mkdtempSync>) => {
    const dir = mkdtempSync(...args);
    remember(dir);
    return dir;
  }) as typeof mkdtempSync;
  fs.promises.mkdtemp = (async (...args: Parameters<typeof mkdtemp>) => {
    const dir = await mkdtemp(...args);
    remember(dir);
    return dir;
  }) as typeof mkdtemp;
  fs.rmSync = (target, options) => {
    check(target, options);
    return rmSync(target, options);
  };
  fs.promises.rm = async (target, options) => {
    check(target, options);
    return rmAsync(target, options);
  };
  fs.rm = ((target: fs.PathLike, options: fs.RmOptions | fs.NoParamCallback, callback?: fs.NoParamCallback) => {
    if (typeof options === "function") return rm(target, options);
    try {
      check(target, options);
    } catch (error) {
      return process.nextTick(callback!, error);
    }
    return rm(target, options, callback!);
  }) as typeof rm;
  syncBuiltinESMExports();

  function cleanupTrackedTempDirs(): void {
    for (const dir of [...cleanup].sort((a, b) => b.length - a.length)) {
      try {
        fs.rmSync(dir, { recursive: true, force: true });
        cleanup.delete(dir);
        owned.delete(dir);
      } catch {
        // A locked file can be retried at exit.
      }
    }
  }
  host[installed] = cleanupTrackedTempDirs;
  process.once("exit", cleanupTrackedTempDirs);
  return cleanupTrackedTempDirs;
}
