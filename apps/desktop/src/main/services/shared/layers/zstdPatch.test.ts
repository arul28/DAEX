import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";

import {
  buildUstarArchive,
  extractTarToDirectory,
  parseTarArchive,
  TarRefusedError,
  zstdCompress,
  zstdDecompress,
} from "./zstdPatch";

const tempDirs: string[] = [];

function makeTempDir(prefix: string): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

afterEach(() => {
  while (tempDirs.length > 0) fs.rmSync(tempDirs.pop()!, { recursive: true, force: true });
});

/** Rewrites one header's typeflag (and checksum) to forge entries a builder never makes. */
function withTypeflag(tar: Buffer, flag: string, headerOffset = 0): Buffer {
  const copy = Buffer.from(tar);
  copy.write(flag, headerOffset + 156, 1, "ascii");
  copy.fill(0x20, headerOffset + 148, headerOffset + 156);
  let sum = 0;
  for (let i = 0; i < 512; i += 1) sum += copy[headerOffset + i]!;
  copy.write(`${sum.toString(8).padStart(6, "0")}\0 `, headerOffset + 148, 8, "ascii");
  return copy;
}

function expectRefused(run: () => unknown, reason: string): void {
  try {
    run();
  } catch (error) {
    expect(error).toBeInstanceOf(TarRefusedError);
    expect((error as TarRefusedError).reason).toBe(reason);
    return;
  }
  throw new Error(`expected refusal ${reason}`);
}

describe("zstdPatch", () => {
  it("rebuilds a multi-MB release tar from a small dictionary delta patch and refuses the wrong base", () => {
    const shared = crypto.randomBytes(3 * 1024 * 1024);
    const baseTar = buildUstarArchive([
      { path: "main.cjs", data: shared.subarray(0, 2 * 1024 * 1024) },
      { path: "renderer/assets/index.js", data: shared.subarray(2 * 1024 * 1024) },
    ]);
    const nextTar = buildUstarArchive([
      { path: "main.cjs", data: Buffer.concat([shared.subarray(0, 1024 * 1024), Buffer.from("changed"), shared.subarray(1024 * 1024, 2 * 1024 * 1024)]) },
      { path: "renderer/assets/index.js", data: shared.subarray(2 * 1024 * 1024) },
      { path: "renderer/assets/new.js", data: Buffer.from("export const added = 1;\n") },
    ]);

    const patch = zstdCompress(nextTar, { dictionary: baseTar, level: 9 });
    const full = zstdCompress(nextTar, { level: 3 });
    // Random payload: the full archive barely compresses, the delta is tiny.
    expect(full.length).toBeGreaterThan(2 * 1024 * 1024);
    expect(patch.length).toBeLessThan(64 * 1024);

    const rebuilt = zstdDecompress(patch, { dictionary: baseTar, maxOutputBytes: nextTar.length });
    expect(rebuilt.equals(nextTar)).toBe(true);
    expect(zstdDecompress(full, { maxOutputBytes: nextTar.length }).equals(nextTar)).toBe(true);

    // A wrong or missing base never yields the release tar (throws, or the
    // signed tar SHA-256 the applier checks next cannot match).
    for (const dictionary of [crypto.randomBytes(baseTar.length), null]) {
      let wrong: Buffer | null = null;
      try {
        wrong = zstdDecompress(patch, { dictionary, maxOutputBytes: nextTar.length });
      } catch {
        wrong = null;
      }
      expect(wrong?.equals(nextTar) ?? false).toBe(false);
    }
    // The output cap holds even for a valid frame.
    expect(() => zstdDecompress(full, { maxOutputBytes: 1024 })).toThrow();
  });

  it("extracts only regular files and refuses symlinks, links, devices and unsafe paths before writing", () => {
    const good = buildUstarArchive([
      { path: "a.txt", data: Buffer.from("a") },
      { path: "dir/b.bin", data: Buffer.from("b"), mode: 0o755 },
      { path: `deep/${"x".repeat(120)}.js`, data: Buffer.from("long name") },
    ]);
    const dest = makeTempDir("daex-zstd-tar-");
    const result = extractTarToDirectory(good, path.join(dest, "ok"));
    expect(result.files.sort()).toEqual(["a.txt", `deep/${"x".repeat(120)}.js`, "dir/b.bin"].sort());
    expect(fs.readFileSync(path.join(dest, "ok", "dir", "b.bin"), "utf8")).toBe("b");

    const twoEntries = buildUstarArchive([
      { path: "safe.txt", data: Buffer.from("written first?") },
      { path: "link", data: Buffer.alloc(0) },
    ]);
    const secondHeader = 512 + 512;
    const cases: Array<{ tar: Buffer; reason: string }> = [
      { tar: withTypeflag(twoEntries, "2", secondHeader), reason: "symlink_refused" },
      { tar: withTypeflag(twoEntries, "1", secondHeader), reason: "hardlink_refused" },
      { tar: withTypeflag(twoEntries, "3", secondHeader), reason: "device_refused" },
      { tar: withTypeflag(twoEntries, "6", secondHeader), reason: "device_refused" },
      { tar: buildUstarArchive([{ path: "../escape.txt", data: Buffer.from("x") }]), reason: "path_traversal_refused" },
      { tar: buildUstarArchive([{ path: "/etc/escape.txt", data: Buffer.from("x") }]), reason: "path_traversal_refused" },
      { tar: buildUstarArchive([{ path: "a\\b.txt", data: Buffer.from("x") }]), reason: "path_traversal_refused" },
      { tar: buildUstarArchive([{ path: "Dup.txt", data: Buffer.from("1") }, { path: "dup.txt", data: Buffer.from("2") }]), reason: "duplicate_entry" },
    ];
    for (const [index, { tar, reason }] of cases.entries()) {
      const target = path.join(dest, `refused-${index}`);
      expectRefused(() => extractTarToDirectory(tar, target), reason);
      // Validation runs before any write: nothing (not even safe.txt) lands.
      expect(fs.existsSync(target)).toBe(false);
    }
  });

  it("enforces entry, byte and count caps", () => {
    const big = buildUstarArchive([{ path: "big.bin", data: Buffer.alloc(4096) }]);
    expectRefused(() => parseTarArchive(big, { maxEntryBytes: 1024 }), "entry_too_large");
    const many = buildUstarArchive(Array.from({ length: 5 }, (_, i) => ({ path: `f${i}.txt`, data: Buffer.from("x") })));
    expectRefused(() => parseTarArchive(many, { maxEntries: 3 }), "too_many_entries");
    const total = buildUstarArchive([{ path: "a", data: Buffer.alloc(800) }, { path: "b", data: Buffer.alloc(800) }]);
    expectRefused(() => parseTarArchive(total, { maxTotalBytes: 1000 }), "archive_too_large");
    const corrupt = Buffer.from(big);
    corrupt[10] = corrupt[10]! ^ 0xff;
    expectRefused(() => parseTarArchive(corrupt), "corrupt_archive");
  });
});
