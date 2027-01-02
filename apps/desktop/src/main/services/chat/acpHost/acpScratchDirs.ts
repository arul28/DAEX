/**
 * Per-launch temp directories ADE owns for an ACP agent.
 *
 * Antigravity's server is a Python zip app that unpacks itself into the system
 * temp directory on every launch (about 1 GB once a session runs) and leaves
 * it there when it is force-killed. ADE points the agent's TMPDIR (TEMP/TMP on
 * Windows) at a directory of its own instead, deletes it when the process
 * exits, and sweeps the ones a crashed ADE left behind.
 *
 * Layout: `<os.tmpdir()>/ade-agent-tmp/<ADE pid>-<provider>-<random>`. The
 * leading pid names the ADE process that owns the directory, so a sweep from
 * any ADE (stable, beta, a headless brain) removes only directories whose
 * owner is gone, never one a live ADE is using. The path stays short: the
 * agent unpacks members up to ~120 characters deep, and Windows keeps a
 * 260-character limit.
 */

import { randomBytes } from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { processWide } from "../../shared/processWide";

const SCRATCH_ROOT_NAME = "ade-agent-tmp";
const OWNER_PATTERN = /^(\d+)-[a-z0-9]+-[0-9a-f]+$/;

function isOwnedSafeDirectory(dirPath: string): boolean {
  try {
    const stat = fs.lstatSync(dirPath);
    if (stat.isSymbolicLink() || !stat.isDirectory()) return false;
    if (typeof process.getuid === "function" && stat.uid !== process.getuid()) return false;
    return true;
  } catch {
    return false;
  }
}

function darwinScratchRoot(uid: number | null | undefined = process.getuid?.()): string {
  const suffix = typeof uid === "number" && Number.isInteger(uid) && uid >= 0 ? String(uid) : "u";
  return `/tmp/ade-${suffix}`;
}

/**
 * Root directory for per-launch ACP scratch dirs.
 *
 * On macOS (`darwin`), `os.tmpdir()` lives under `/var/folders/xx/.../T`
 * (~49 bytes), which leaves too little headroom under macOS's 104-byte
 * `AF_UNIX sun_path` limit once a launch dir and child socket filename are
 * appended. Using a per-UID root `/tmp/ade-<uid>` keeps allocated paths short
 * (~30 bytes) without colliding on `0o700` permissions across macOS users.
 */
export function acpScratchRoot(
  platform: NodeJS.Platform = process.platform,
  uid: number | null | undefined = process.getuid?.(),
): string {
  if (platform === "darwin") return darwinScratchRoot(uid);
  return path.join(os.tmpdir(), SCRATCH_ROOT_NAME);
}

/** The directories this process handed out. Any other under its pid is from an earlier process with the same pid. */
const ownDirNames = processWide("acpScratchDirs.own", () => new Set<string>());

/** A fresh path for one launch. Nothing is created until the spawn. */
export function allocateAcpScratchDir(
  provider: string,
  platform: NodeJS.Platform = process.platform,
  uid: number | null | undefined = process.getuid?.(),
): string {
  const safeProvider = provider.toLowerCase().replace(/[^a-z0-9]/g, "") || "agent";
  if (platform === "darwin") {
    const shortProvider = safeProvider.slice(0, 3);
    const name = `${process.pid}-${shortProvider}-${randomBytes(3).toString("hex")}`;
    ownDirNames.add(name);
    return path.posix.join(darwinScratchRoot(uid), name);
  }
  const name = `${process.pid}-${safeProvider}-${randomBytes(4).toString("hex")}`;
  ownDirNames.add(name);
  return path.join(acpScratchRoot(platform, uid), name);
}

function processIsAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    // EPERM: the process exists but belongs to someone else.
    return (error as NodeJS.ErrnoException)?.code === "EPERM";
  }
}

let sweepStarted = false;

/**
 * Remove scratch directories whose owning ADE process is gone. Best effort and
 * in the background: a failure leaves the directory for the next sweep.
 */
export async function sweepStaleAcpScratchDirs(root: string = acpScratchRoot()): Promise<number> {
  if (!isOwnedSafeDirectory(root)) return 0;
  let names: string[];
  try {
    names = await fs.promises.readdir(root);
  } catch {
    return 0;
  }
  let removed = 0;
  for (const name of names) {
    const match = OWNER_PATTERN.exec(name);
    if (!match) continue;
    const owner = Number(match[1]);
    if (!Number.isSafeInteger(owner) || owner <= 0) continue;
    if (owner === process.pid ? ownDirNames.has(name) : processIsAlive(owner)) continue;
    const candidate = path.join(root, name);
    try {
      const entryStat = await fs.promises.lstat(candidate);
      if (entryStat.isSymbolicLink() || !entryStat.isDirectory()) continue;
      if (typeof process.getuid === "function" && entryStat.uid !== process.getuid()) continue;
      await fs.promises.rm(candidate, { recursive: true, force: true, maxRetries: 3 });
      removed += 1;
    } catch {
      // Still in use on Windows, or permissions; the next sweep retries.
    }
  }
  return removed;
}

/** Run the stale sweep once per process, off the hot path. */
export function startAcpScratchSweepOnce(): void {
  if (sweepStarted) return;
  sweepStarted = true;
  const activeRoot = acpScratchRoot();
  void sweepStaleAcpScratchDirs(activeRoot).catch(() => undefined);
  if (process.platform === "darwin") {
    const legacyRoot = path.join(os.tmpdir(), SCRATCH_ROOT_NAME);
    if (legacyRoot !== activeRoot) {
      void sweepStaleAcpScratchDirs(legacyRoot).catch(() => undefined);
    }
  }
}

/** Create the launch's directory (0700) right before the spawn. */
export function prepareAcpScratchDir(dir: string): void {
  const root = path.dirname(dir);
  let rootExists = false;
  try {
    fs.lstatSync(root);
    rootExists = true;
  } catch {
    rootExists = false;
  }
  if (rootExists) {
    if (!isOwnedSafeDirectory(root)) {
      throw new Error(`Refusing to use unsafe ACP scratch root: ${root}`);
    }
  } else {
    fs.mkdirSync(root, { recursive: true, mode: 0o700 });
    if (!isOwnedSafeDirectory(root)) {
      throw new Error(`Refusing to use unsafe ACP scratch root: ${root}`);
    }
  }
  try {
    fs.mkdirSync(dir, { mode: 0o700 });
  } catch (error) {
    if ((error as NodeJS.ErrnoException)?.code !== "EEXIST") throw error;
  }
  if (!isOwnedSafeDirectory(dir)) {
    throw new Error(`Refusing to use unsafe ACP scratch dir: ${dir}`);
  }
  startAcpScratchSweepOnce();
}

/** Delete the launch's directory after the process exits. Never throws. */
export function removeAcpScratchDir(dir: string): void {
  // Only ever a directory this module allocated.
  if (path.dirname(dir) !== acpScratchRoot()) return;
  fs.promises.rm(dir, { recursive: true, force: true, maxRetries: 3 }).catch(() => undefined);
}
