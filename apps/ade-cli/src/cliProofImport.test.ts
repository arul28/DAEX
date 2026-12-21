import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { importExternalProofMedia } from "./cliProofImport";

/**
 * Proof is synced and posted to PRs, so a file the import wrongly lets in is a
 * leak. These hold what may cross from outside the workspace into the cache.
 */
const PNG = Buffer.concat([Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]), Buffer.alloc(64)]);

describe("importExternalProofMedia", () => {
  let base: string;
  let roots: { projectRoot: string; workspaceRoot: string };

  beforeEach(() => {
    base = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), "ade-proof-import-")));
    const projectRoot = path.join(base, "project");
    const temp = path.join(base, "temp");
    for (const dir of [projectRoot, temp, path.join(base, "Desktop")]) fs.mkdirSync(dir);
    // The real temp folder is a workspace root; move it so `base` is outside.
    vi.spyOn(os, "tmpdir").mockReturnValue(temp);
    // On Linux the whole test folder sits under `/tmp`, itself a root.
    const realpath = fs.realpathSync.native;
    vi.spyOn(fs.realpathSync, "native").mockImplementation(((target: fs.PathLike) =>
      realpath(target === "/tmp" ? temp : target)) as typeof fs.realpathSync.native);
    roots = { projectRoot, workspaceRoot: projectRoot };
  });

  afterEach(() => {
    vi.restoreAllMocks();
    fs.rmSync(base, { recursive: true, force: true });
  });

  const write = (relative: string, bytes: Buffer | string): string => {
    const file = path.join(base, relative);
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, bytes);
    return file;
  };
  const cached = (): string[] => fs.readdirSync(base, { recursive: true, encoding: "utf8" })
    .filter((entry) => /proof-imports[\\/]./.test(entry));

  it("copies an outside picture into the project's cache and leaves the original", () => {
    const file = write("Desktop/after.txt", PNG);
    const result = importExternalProofMedia(file, roots);
    expect(result.imported).toBe(true);
    expect(path.extname(result.path)).toBe(".png");
    expect(path.relative(roots.projectRoot, result.path).startsWith("..")).toBe(false);
    expect(fs.readFileSync(result.path)).toEqual(PNG);
    expect(fs.existsSync(file)).toBe(true);
  });

  it.each([
    ["text named .png", "Desktop/key.png", "-----BEGIN PRIVATE KEY-----"],
    ["a PDF named .jpg", "Desktop/scan.jpg", "%PDF-1.7"],
    ["a picture in .ssh", ".ssh/shot.png", PNG],
    ["a picture in .AWS, any case", ".AWS/nested/shot.png", PNG],
    ["a picture in another channel's DAEX home", ".daex-beta/shot.png", PNG],
    ["a picture in .codex", ".codex/shot.png", PNG],
    ["a picture named .env.png", "Desktop/.env.png", PNG],
  ])("refuses %s and copies nothing", (_name, relative, bytes) => {
    const file = write(relative, bytes);
    expect(() => importExternalProofMedia(file, roots)).toThrow();
    expect(cached()).toEqual([]);
  });

  it("refuses a folder link that leads into a credentials folder", () => {
    write(".ssh/shot.png", PNG);
    fs.symlinkSync(path.join(base, ".ssh"), path.join(base, "Desktop", "pictures"), "junction");
    expect(() => importExternalProofMedia(path.join(base, "Desktop", "pictures", "shot.png"), roots)).toThrow(/credentials/);
    expect(cached()).toEqual([]);
  });

  it("refuses a network share before touching it", () => {
    const lstat = vi.spyOn(fs, "lstatSync");
    expect(() => importExternalProofMedia("\\\\server\\share\\shot.png", roots)).toThrow(/network share/);
    expect(lstat).not.toHaveBeenCalled();
  });
});
