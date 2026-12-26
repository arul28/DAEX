import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { isSymlinkListTimeout, listSymlinks, relinkAbsoluteSymlinks, rootSpellings } from "./moveGitLinks";

let tmp: string;

beforeEach(() => {
  tmp = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "ade-move-git-links-")));
});

afterEach(() => {
  vi.useRealTimers();
  vi.restoreAllMocks();
  fs.rmSync(tmp, { recursive: true, force: true });
});

describe("moveGitLinks cross-platform symlink contracts", () => {
  it("repoints a directory link (junction on Windows) to the new root and leaves no temporary link", async () => {
    const oldRoot = path.join(tmp, "old-proj");
    const newRoot = path.join(tmp, "new-proj");
    const newData = path.join(newRoot, "data");
    fs.mkdirSync(newData, { recursive: true });
    fs.writeFileSync(path.join(newData, "marker.txt"), "ok\n");

    const linkPath = path.join(newRoot, ".ade");
    const chainedLinkPath = path.join(newRoot, ".a-chain");
    const linkType = process.platform === "win32" ? "junction" : "dir";
    fs.symlinkSync(path.join(oldRoot, "data"), linkPath, linkType);
    // Chained link (`.a-chain` -> `oldRoot/.ade` -> `oldRoot/data`) sorts before
    // `.ade` so it is repaired first and must still resolve as a directory junction.
    fs.symlinkSync(path.join(oldRoot, ".ade"), chainedLinkPath, linkType);

    const result = await relinkAbsoluteSymlinks({
      copyRoot: newRoot,
      finalRoot: newRoot,
      oldSpellings: rootSpellings(oldRoot),
    });

    expect(result).toEqual({ count: 2, failed: [] });
    expect(fs.lstatSync(linkPath).isSymbolicLink()).toBe(true);
    expect(fs.lstatSync(chainedLinkPath).isSymbolicLink()).toBe(true);
    expect(fs.readFileSync(path.join(linkPath, "marker.txt"), "utf8")).toBe("ok\n");
    expect(fs.readFileSync(path.join(chainedLinkPath, "marker.txt"), "utf8")).toBe("ok\n");
    expect(fs.readdirSync(newRoot).filter((name) => name.includes(".ade-move-"))).toEqual([]);
  });

  it("prunes named subdirectories below root without pruning a root named like a pruned folder", async () => {
    const root = path.join(tmp, "build");
    const keptTarget = path.join(root, "real-dir");
    const skippedDir = path.join(root, "build");
    fs.mkdirSync(keptTarget, { recursive: true });
    fs.mkdirSync(skippedDir, { recursive: true });

    const topLink = path.join(root, "top-link");
    const nestedSkippedLink = path.join(skippedDir, "ignored-link");
    const linkType = process.platform === "win32" ? "junction" : "dir";
    fs.symlinkSync(keptTarget, topLink, linkType);
    fs.symlinkSync(keptTarget, nestedSkippedLink, linkType);

    const found = await listSymlinks(root, { prune: ["build"] });
    expect(found).toEqual([topLink]);
  });

  it("rejects with SYMLINK_LIST_TIMEOUT while a directory read is stalled", async () => {
    vi.useFakeTimers();
    const root = path.join(tmp, "stalled");
    fs.mkdirSync(root, { recursive: true });
    vi.spyOn(fs.promises, "readdir").mockImplementation(() => new Promise<never>(() => {}));

    const pending = listSymlinks(root, { timeoutMs: 50 }).catch((error: unknown) => error);
    await vi.advanceTimersByTimeAsync(60);
    const error = await pending;
    expect(isSymlinkListTimeout(error)).toBe(true);
  });
});
