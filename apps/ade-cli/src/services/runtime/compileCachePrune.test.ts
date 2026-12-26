import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  ACTIVE_COMPILE_CACHE_MAX_BYTES,
  COMPILE_CACHE_MAX_AGE_MS,
  pruneActiveCompileCache,
  pruneStaleCompileCacheTags,
  scheduleStaleCompileCachePrune,
} from "./compileCachePrune";
import { createTestDirectoryLink, symlinksSupported } from "../../test/symlinks";
import { connectSentry, type SentryApi } from "../../../../desktop/src/shared/sentry/capture";

const CURRENT = "v24.15.0-arm64-e27d4a24-501";
const OLD = "v24.14.0-arm64-9e3ad1fa-501";
const NEWER = "v24.13.0-arm64-bbbbbbbb-501";
const OLDER = "v22.13.1-arm64-aaaaaaaa-501";
const HOUR = 60 * 60 * 1000;
const DAY = 24 * HOUR;

let fixtureRoot: string;
let root: string;
beforeEach(() => {
  fixtureRoot = fs.mkdtempSync(path.join(os.tmpdir(), "ade-compile-cache-prune-"));
  root = path.join(fixtureRoot, "cache");
  fs.mkdirSync(root);
});
afterEach(() => { fs.rmSync(fixtureRoot, { recursive: true, force: true }); });

function makeTag(name: string, ageMs = 0) {
  fs.mkdirSync(path.join(root, name));
  fs.writeFileSync(path.join(root, name, "blob.bin"), "compiled");
  const when = new Date(Date.now() - ageMs);
  fs.utimesSync(path.join(root, name, "blob.bin"), when, when);
  fs.utimesSync(path.join(root, name), when, when);
}

describe("pruneStaleCompileCacheTags", () => {
  // Data safety: only a stale cache tag is deleted, never the active build, a recent one, or a non-tag directory.
  it("removes a stale build and nothing else", async () => {
    makeTag(CURRENT);
    makeTag(NEWER, HOUR);
    makeTag(OLDER, 2 * HOUR);
    makeTag(OLD, 40 * DAY);
    makeTag("notes", 40 * DAY);

    expect(await pruneStaleCompileCacheTags(path.join(root, CURRENT))).toEqual([OLD]);
    expect(fs.readdirSync(root).sort()).toEqual([CURRENT, NEWER, OLDER, "notes"].sort());
    expect(fs.existsSync(path.join(root, CURRENT, "blob.bin"))).toBe(true);
  });

  // The two recent siblings keep the stale-looking link inside the removable range, so only the symlink check protects it.
  it.skipIf(!symlinksSupported)("never follows or removes a symlink out of the root", async () => {
    makeTag(CURRENT);
    makeTag(NEWER, HOUR);
    makeTag(OLDER, 2 * HOUR);
    const outside = path.join(fixtureRoot, "outside");
    fs.mkdirSync(outside);
    const old = new Date(Date.now() - 40 * DAY);
    fs.writeFileSync(path.join(outside, "keep.txt"), "keep");
    fs.utimesSync(path.join(outside, "keep.txt"), old, old);
    createTestDirectoryLink(outside, path.join(root, OLD));
    fs.lutimesSync(path.join(root, OLD), old, old);

    expect(await pruneStaleCompileCacheTags(path.join(root, CURRENT))).toEqual([]);
    expect(fs.existsSync(path.join(outside, "keep.txt"))).toBe(true);
  });
});

describe("scheduleStaleCompileCachePrune", () => {
  it("never prunes an explicitly configured cache outside the expected root", async () => {
    makeTag(CURRENT);
    makeTag(NEWER, HOUR);
    makeTag(OLDER, 2 * HOUR);
    makeTag(OLD, 40 * DAY);
    const onPruned = vi.fn();

    scheduleStaleCompileCachePrune(path.join(root, CURRENT), { delayMs: 0, expectedRoot: path.join(root, "other-root"), onPruned });
    await new Promise((resolve) => setTimeout(resolve, 20));
    expect(onPruned).not.toHaveBeenCalled();

    // The same cache prunes once it sits in the expected root, so the wait above is not vacuous.
    scheduleStaleCompileCachePrune(path.join(root, CURRENT), { delayMs: 0, expectedRoot: root, onPruned });
    await vi.waitFor(() => expect(onPruned).toHaveBeenCalledWith([OLD]));
  });

  it("also prunes oversized active compile-cache entries via onActivePruned", async () => {
    const activeDir = path.join(root, CURRENT);
    fs.mkdirSync(activeDir);
    const now = Date.now();
    const write = (name: string, bytes: number, ageMs: number) => {
      const target = path.join(activeDir, name);
      fs.writeFileSync(target, Buffer.alloc(bytes, 1));
      const when = new Date(now - ageMs);
      fs.utimesSync(target, when, when);
    };
    write("oldest.bin", 600, 5 * HOUR);
    write("newest.bin", 600, HOUR);

    const onActivePruned = vi.fn();
    scheduleStaleCompileCachePrune(activeDir, {
      delayMs: 0,
      expectedRoot: root,
      active: { maxBytes: 700, nowMs: now },
      onActivePruned,
    });
    await vi.waitFor(() => expect(onActivePruned).toHaveBeenCalledWith(expect.objectContaining({
      removedFiles: 1,
      removedBySize: 1,
      reclaimedBytes: 600,
    })));
    expect(fs.existsSync(path.join(activeDir, "oldest.bin"))).toBe(false);
    expect(fs.existsSync(path.join(activeDir, "newest.bin"))).toBe(true);
  });
});

describe("pruneActiveCompileCache", () => {
  function writeActiveFile(activeDir: string, relativePath: string, bytes: number, ageMs: number, nowMs: number) {
    const target = path.join(activeDir, relativePath);
    fs.mkdirSync(path.dirname(target), { recursive: true });
    fs.writeFileSync(target, Buffer.alloc(bytes, 7));
    const when = new Date(nowMs - ageMs);
    fs.utimesSync(target, when, when);
    return target;
  }

  it("evicts entries older than 14 days while keeping fresh entries within the 128 MiB default cap", async () => {
    expect(COMPILE_CACHE_MAX_AGE_MS).toBe(14 * DAY);
    expect(ACTIVE_COMPILE_CACHE_MAX_BYTES).toBe(128 * 1024 * 1024);

    const nowMs = Date.now();
    const activeDir = path.join(root, CURRENT);
    fs.mkdirSync(activeDir);
    const expired = writeActiveFile(activeDir, "expired.bin", 256, 15 * DAY, nowMs);
    const nestedExpired = writeActiveFile(activeDir, path.join("shard", "old.bin"), 128, 20 * DAY, nowMs);
    const fresh = writeActiveFile(activeDir, "fresh.bin", 512, 2 * DAY, nowMs);

    const result = await pruneActiveCompileCache(activeDir, { nowMs });
    expect(result).toEqual({
      removedFiles: 2,
      removedByAge: 2,
      removedBySize: 0,
      reclaimedBytes: 384,
      remainingBytes: 512,
    });
    expect(fs.existsSync(expired)).toBe(false);
    expect(fs.existsSync(nestedExpired)).toBe(false);
    expect(fs.existsSync(fresh)).toBe(true);
  });

  it("enforces the size cap by evicting oldest-mtime entries first until under budget", async () => {
    const nowMs = Date.now();
    const activeDir = path.join(root, CURRENT);
    fs.mkdirSync(activeDir);
    const oldest = writeActiveFile(activeDir, "a.bin", 400, 6 * HOUR, nowMs);
    const middle = writeActiveFile(activeDir, "b.bin", 400, 4 * HOUR, nowMs);
    const newest = writeActiveFile(activeDir, "c.bin", 400, HOUR, nowMs);

    const result = await pruneActiveCompileCache(activeDir, { maxBytes: 500, nowMs });
    expect(result).toEqual({
      removedFiles: 2,
      removedByAge: 0,
      removedBySize: 2,
      reclaimedBytes: 800,
      remainingBytes: 400,
    });
    expect(fs.existsSync(oldest)).toBe(false);
    expect(fs.existsSync(middle)).toBe(false);
    expect(fs.existsSync(newest)).toBe(true);
  });

  it("ignores non-cache-tag directories and never follows symlinks outside the active cache", async () => {
    const nowMs = Date.now();
    const nonTagDir = path.join(root, "not-a-cache-tag");
    const keepFile = writeActiveFile(nonTagDir, "keep.bin", 512, 30 * DAY, nowMs);
    expect(await pruneActiveCompileCache(nonTagDir, { maxBytes: 100, nowMs })).toEqual({
      removedFiles: 0,
      removedByAge: 0,
      removedBySize: 0,
      reclaimedBytes: 0,
      remainingBytes: 0,
    });
    expect(fs.existsSync(keepFile)).toBe(true);

    if (symlinksSupported) {
      const activeDir = path.join(root, CURRENT);
      fs.mkdirSync(activeDir);
      const outside = path.join(fixtureRoot, "outside");
      const outsideFile = writeActiveFile(outside, "victim.bin", 512, 30 * DAY, nowMs);
      createTestDirectoryLink(outside, path.join(activeDir, "linked-dir"));
      await pruneActiveCompileCache(activeDir, { maxBytes: 0, nowMs });
      expect(fs.existsSync(outsideFile)).toBe(true);
    }
  });

  it("tolerates Windows file-lock errors (EBUSY/EPERM/ENOENT) without crashing and captures unexpected errors scrubbed", async () => {
    const nowMs = Date.now();
    const activeDir = path.join(root, CURRENT);
    fs.mkdirSync(activeDir);
    const locked = writeActiveFile(activeDir, "locked.bin", 400, 20 * DAY, nowMs);
    const removable = writeActiveFile(activeDir, "removable.bin", 400, 2 * HOUR, nowMs);
    const ioErrorFile = writeActiveFile(activeDir, "ioerr.bin", 400, 3 * HOUR, nowMs);

    const capturedErrors: Error[] = [];
    const capturedFingerprints: string[][] = [];
    const fakeSentry: SentryApi = {
      withScope: (cb) => cb({
        setTag: vi.fn(),
        setExtras: vi.fn(),
        setFingerprint: (fp) => { capturedFingerprints.push(fp); },
        setLevel: vi.fn(),
      }),
      captureException: (err) => {
        if (err instanceof Error) capturedErrors.push(err);
        return "evt-prune";
      },
      addBreadcrumb: vi.fn(),
      logger: { warn: vi.fn(), error: vi.fn() },
    };
    connectSentry(fakeSentry);

    const realUnlink = fs.promises.unlink.bind(fs.promises);
    const unlinkSpy = vi.spyOn(fs.promises, "unlink").mockImplementation(async (target) => {
      const targetStr = String(target);
      if (targetStr === locked) {
        const err = Object.assign(new Error(`EBUSY: resource busy ${targetStr}`), { code: "EBUSY" });
        throw err;
      }
      if (targetStr === ioErrorFile) {
        const err = Object.assign(new Error(`EIO: disk failure ${targetStr}`), { code: "EIO" });
        throw err;
      }
      return realUnlink(target);
    });

    try {
      const result = await pruneActiveCompileCache(activeDir, { maxBytes: 500, nowMs });
      // `locked` stays on disk (400B, EBUSY skipped), `ioerr` stays on disk (400B, EIO reported once),
      // and `removable` is unlinked cleanly to reduce usage toward the cap.
      expect(result.removedFiles).toBe(1);
      expect(result.removedBySize).toBe(1);
      expect(fs.existsSync(locked)).toBe(true);
      expect(fs.existsSync(removable)).toBe(false);
      // Only the unexpected EIO (not EBUSY) is captured to Sentry, with zero user path leakage.
      expect(capturedErrors).toHaveLength(1);
      expect(capturedErrors[0].message).not.toContain(root);
      expect(capturedErrors[0].message).toContain("EIO");
      expect(capturedFingerprints).toEqual([["compile_cache", "unlink_size", "EIO"]]);
    } finally {
      unlinkSpy.mockRestore();
      connectSentry(null as unknown as SentryApi);
    }
  });
});
