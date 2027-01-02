import { createHash } from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  WORKSPACE_CHUNK_BYTES,
  type WorkspaceChange,
  type WorkspaceEntry,
  type WorkspacePolicy,
} from "../../../shared/types/workspaceSync";
import { applyWorkspaceChanges, readWorkspaceChunk } from "./workspaceApply";
import { createWorkspaceIndex } from "./workspaceIndex";

const dirs: string[] = [];
const tempDir = (prefix: string): string => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  dirs.push(dir);
  return dir;
};
afterEach(() => {
  for (const dir of dirs.splice(0)) fs.rmSync(dir, { recursive: true, force: true });
});

const sha = (bytes: Buffer | string): string => createHash("sha256").update(bytes).digest("hex");

function entryOf(root: string, relative: string, kind: WorkspaceEntry["kind"] = "file"): WorkspaceEntry {
  const absolute = path.join(root, ...relative.split("/"));
  if (kind === "symlink") {
    const target = fs.readlinkSync(absolute);
    return { path: relative, kind, size: Buffer.byteLength(target), sha256: sha(target), target };
  }
  const bytes = fs.readFileSync(absolute);
  const executable = process.platform !== "win32" && (fs.statSync(absolute).mode & 0o111) !== 0;
  return {
    path: relative,
    kind: kind === "executable" || executable ? "executable" : "file",
    size: bytes.length,
    sha256: sha(bytes),
  };
}

function fileEntry(relative: string, bytes: Buffer | string): WorkspaceEntry {
  const buffer = typeof bytes === "string" ? Buffer.from(bytes, "utf8") : bytes;
  return { path: relative, kind: "file", size: buffer.length, sha256: sha(buffer) };
}

function writeTree(root: string, files: Record<string, string | Buffer>): void {
  for (const [relative, body] of Object.entries(files)) {
    const absolute = path.join(root, ...relative.split("/"));
    fs.mkdirSync(path.dirname(absolute), { recursive: true });
    fs.writeFileSync(absolute, body);
  }
}

function rootReader(sourceRoot: string): (entry: WorkspaceEntry, offset: number, length: number) => Promise<Buffer> {
  return (entry, offset, length) => readWorkspaceChunk(sourceRoot, entry, offset, length);
}

describe("bidirectional workspace receiver", () => {
  it("accepts only one of two runners replacing the same version in a local lane", async () => {
    const root = tempDir("ade-ws-lane-");
    const name = "generated.ts";
    writeTree(root, { [name]: "base" });
    const expected = entryOf(root, name);
    const results = await Promise.all(["mac", "linux"].map((body) =>
      applyWorkspaceChanges({
        root, stateDir: tempDir("ade-ws-runner-"),
        changes: [{ path: name, expected, next: fileEntry(name, body) }],
        read: async () => Buffer.from(body),
      }),
    ));
    expect(results.flatMap((result) => result.applied)).toEqual([name]);
    expect(results.flatMap((result) => result.stale)).toEqual([name]);
    expect(fs.readFileSync(path.join(root, name), "utf8")).toBe(results[0].applied.length ? "mac" : "linux");
  });

  it("stages, verifies and applies files, executables, replacements and expected deletions", async () => {
    const source = tempDir("ade-ws-src-");
    const root = tempDir("ade-ws-root-");
    const stateDir = tempDir("ade-ws-state-");
    writeTree(source, {
      "src/a.txt": "hello\n",
      "bin/run.sh": "#!/bin/sh\necho ok\n",
      "gone/old.txt": "remove me",
    });
    fs.chmodSync(path.join(source, "bin/run.sh"), 0o755);
    const aEntry = entryOf(source, "src/a.txt");
    const runEntry = entryOf(source, "bin/run.sh");
    const oldEntry = entryOf(source, "gone/old.txt");
    const changes: WorkspaceChange[] = [
      { path: "src/a.txt", expected: null, next: aEntry },
      { path: "bin/run.sh", expected: null, next: runEntry },
    ];
    const first = await applyWorkspaceChanges({ root, stateDir, changes, read: rootReader(source) });
    expect(first).toEqual({ applied: ["src/a.txt", "bin/run.sh"], stale: [] });
    expect(fs.readFileSync(path.join(root, "src", "a.txt"), "utf8")).toBe("hello\n");
    expect(fs.readFileSync(path.join(root, "bin", "run.sh"), "utf8")).toBe("#!/bin/sh\necho ok\n");
    if (process.platform !== "win32") {
      expect(fs.statSync(path.join(root, "bin", "run.sh")).mode & 0o111).not.toBe(0);
    }

    // Replacing an existing file keeps its restricted permission bits.
    if (process.platform !== "win32") fs.chmodSync(path.join(root, "src", "a.txt"), 0o600);
    writeTree(source, { "src/a.txt": "updated\n" });
    const updated = entryOf(source, "src/a.txt");
    const replaced = await applyWorkspaceChanges({
      root,
      stateDir,
      changes: [{ path: "src/a.txt", expected: aEntry, next: updated }],
      read: rootReader(source),
    });
    expect(replaced).toEqual({ applied: ["src/a.txt"], stale: [] });
    expect(fs.readFileSync(path.join(root, "src", "a.txt"), "utf8")).toBe("updated\n");
    if (process.platform !== "win32") {
      expect(fs.statSync(path.join(root, "src", "a.txt")).mode & 0o777).toBe(0o600);
    }

    // A lost acknowledgement retries idempotently instead of becoming stale.
    const retried = await applyWorkspaceChanges({
      root,
      stateDir,
      changes: [{ path: "src/a.txt", expected: aEntry, next: updated }],
      read: rootReader(source),
    });
    expect(retried).toEqual({ applied: ["src/a.txt"], stale: [] });

    // Delete only when the raw destination hash still matches what was expected.
    fs.writeFileSync(path.join(root, "src", "a.txt"), "concurrent edit\n");
    const staleDelete = await applyWorkspaceChanges({
      root,
      stateDir,
      changes: [{ path: "src/a.txt", expected: updated, next: null }],
      read: rootReader(source),
    });
    expect(staleDelete).toEqual({ applied: [], stale: ["src/a.txt"] });
    expect(fs.readFileSync(path.join(root, "src", "a.txt"), "utf8")).toBe("concurrent edit\n");

    // A matching delete removes the file, prunes an empty parent and retries safely.
    const deleted = await applyWorkspaceChanges({
      root,
      stateDir,
      changes: [{ path: "gone/old.txt", expected: oldEntry, next: null }],
      read: rootReader(source),
    });
    expect(deleted).toEqual({ applied: ["gone/old.txt"], stale: [] });
    expect(fs.existsSync(path.join(root, "gone"))).toBe(false);
    const deletedRetry = await applyWorkspaceChanges({
      root,
      stateDir,
      changes: [{ path: "gone/old.txt", expected: oldEntry, next: null }],
      read: rootReader(source),
    });
    expect(deletedRetry).toEqual({ applied: ["gone/old.txt"], stale: [] });

    // Stale write leaves a concurrent edit untouched.
    const staleWrite = await applyWorkspaceChanges({
      root,
      stateDir,
      changes: [{ path: "src/a.txt", expected: updated, next: fileEntry("src/a.txt", "from-peer") }],
      read: async () => { throw new Error("stale changes must not be read"); },
    });
    expect(staleWrite).toEqual({ applied: [], stale: ["src/a.txt"] });
    expect(fs.readFileSync(path.join(root, "src", "a.txt"), "utf8")).toBe("concurrent edit\n");
  });

  it("streams bounded chunks, verifies raw hashes and rejects bad transfers without installing bytes", async () => {
    const source = tempDir("ade-ws-src-");
    const root = tempDir("ade-ws-root-");
    const stateDir = tempDir("ade-ws-state-");
    const big = Buffer.alloc(WORKSPACE_CHUNK_BYTES * 2 + 777, 0);
    for (let index = 0; index < big.length; index += 1) big[index] = (index * 31) & 0xff;
    fs.mkdirSync(source, { recursive: true });
    fs.writeFileSync(path.join(source, "big.bin"), big);
    const bigEntry = entryOf(source, "big.bin");

    const seen: Array<{ offset: number; length: number }> = [];
    const result = await applyWorkspaceChanges({
      root,
      stateDir,
      changes: [{ path: "big.bin", expected: null, next: bigEntry }],
      read: async (entry, offset, length) => {
        seen.push({ offset, length });
        expect(length).toBeLessThanOrEqual(WORKSPACE_CHUNK_BYTES);
        return readWorkspaceChunk(source, entry, offset, length);
      },
    });
    expect(result).toEqual({ applied: ["big.bin"], stale: [] });
    expect(seen.length).toBe(3);
    expect(seen.map((item) => item.length)).toEqual([WORKSPACE_CHUNK_BYTES, WORKSPACE_CHUNK_BYTES, 777]);
    expect(fs.readFileSync(path.join(root, "big.bin")).equals(big)).toBe(true);

    const slashed = await readWorkspaceChunk(source, bigEntry, 0, WORKSPACE_CHUNK_BYTES * 4);
    expect(slashed.length).toBe(WORKSPACE_CHUNK_BYTES);
    const tail = await readWorkspaceChunk(source, bigEntry, big.length - 5, 50);
    expect(tail.equals(big.subarray(big.length - 5))).toBe(true);

    // A corrupted transfer is hashed and refused, with no checkout file and no temp left behind.
    const wrong = { ...bigEntry, path: "bad.bin", sha256: sha("not the bytes") };
    await expect(applyWorkspaceChanges({
      root,
      stateDir,
      changes: [{ path: "bad.bin", expected: null, next: wrong }],
      read: async () => Buffer.from("wrong"),
    })).rejects.toMatchObject({ code: "read_failed" });
    await expect(applyWorkspaceChanges({
      root,
      stateDir,
      changes: [{ path: "bad.bin", expected: null, next: { ...fileEntry("bad.bin", "abc"), sha256: sha("xyz") } }],
      read: async () => Buffer.from("abc"),
    })).rejects.toMatchObject({ code: "hash_mismatch" });
    expect(fs.existsSync(path.join(root, "bad.bin"))).toBe(false);
    expect(fs.readdirSync(root).filter((name) => name.startsWith(".ade-workspace-sync-"))).toEqual([]);
    expect(fs.readdirSync(path.join(stateDir, "workspace-apply"))).toEqual([]);

    await expect(readWorkspaceChunk(source, bigEntry, -1, 10)).rejects.toMatchObject({ code: "invalid_change" });
    await expect(readWorkspaceChunk(source, bigEntry, 0, -1)).rejects.toMatchObject({ code: "invalid_change" });
  });

  it("rejects traversal, metadata, collisions and conflicting prefixes before writing any change", async () => {
    const source = tempDir("ade-ws-src-");
    const root = tempDir("ade-ws-root-");
    const stateDir = tempDir("ade-ws-state-");
    writeTree(source, { "ok.txt": "ok", "a.txt": "a", "b.txt": "b" });
    const ok = entryOf(source, "ok.txt");
    const a = entryOf(source, "a.txt");
    const b = entryOf(source, "b.txt");
    const badChanges: Array<[unknown, string]> = [
      [[{ path: "../outside.txt", expected: null, next: { ...ok, path: "../outside.txt" } }], "invalid_path"],
      [[{ path: "/etc/passwd", expected: null, next: { ...ok, path: "/etc/passwd" } }], "invalid_path"],
      [[{ path: "a\\b.txt", expected: null, next: { ...ok, path: "a\\b.txt" } }], "invalid_path"],
      [[{ path: ".git/config", expected: null, next: { ...ok, path: ".git/config" } }], "invalid_path"],
      [[{ path: ".ade/state", expected: null, next: { ...ok, path: ".ade/state" } }], "invalid_path"],
      [[{ path: "ok.txt", expected: null, next: ok }, { path: "ok.txt", expected: null, next: ok }], "invalid_change"],
      [[{ path: "Case.txt", expected: null, next: { ...ok, path: "Case.txt" } }, { path: "case.txt", expected: null, next: { ...ok, path: "case.txt" } }], "invalid_change"],
      [[{ path: "src", expected: null, next: { ...ok, path: "src" } }, { path: "src/a.txt", expected: null, next: { ...ok, path: "src/a.txt" } }], "invalid_change"],
      [[{ path: "node_modules/pkg/index.js", expected: null, next: { ...ok, path: "node_modules/pkg/index.js" } }], "invalid_path"],
      [[{ path: ".env", expected: null, next: { ...ok, path: ".env" } }], "invalid_path"],
      [[{ path: "ok.txt", expected: null, next: { ...ok, kind: "symlink", target: "../../escape" } }], "invalid_change"],
      [[{ path: "ok.txt", expected: null, next: { ...ok, sha256: "not-a-hash" } }], "invalid_change"],
    ];
    for (const [changes, code] of badChanges) {
      await expect(applyWorkspaceChanges({
        root,
        stateDir,
        changes: changes as WorkspaceChange[],
        read: rootReader(source),
      })).rejects.toMatchObject({ code });
      expect(fs.readdirSync(root)).toEqual([]);
    }

    // An explicit grant lets a private file through the shared index's default policy.
    const granted = await applyWorkspaceChanges({
      root,
      stateDir,
      policy: { privateFiles: ["ok.txt"] },
      changes: [{ path: "ok.txt", expected: null, next: ok }],
      read: rootReader(source),
    });
    expect(granted).toEqual({ applied: ["ok.txt"], stale: [] });
    expect(fs.readFileSync(path.join(root, "ok.txt"), "utf8")).toBe("ok");
    fs.rmSync(path.join(root, "ok.txt"));

    // A case-full collision against an existing destination entry is stale, not overwritten.
    fs.writeFileSync(path.join(root, "Existing.txt"), "local");
    const collision = await applyWorkspaceChanges({
      root,
      stateDir,
      changes: [{ path: "existing.txt", expected: null, next: { ...a, path: "existing.txt" } }],
      read: rootReader(source),
    });
    expect(collision).toEqual({ applied: [], stale: ["existing.txt"] });
    expect(fs.readFileSync(path.join(root, "Existing.txt"), "utf8")).toBe("local");

    // Case-only rename as delete + add works through the delete-first order.
    fs.writeFileSync(path.join(root, "Old.txt"), "old bytes");
    const oldEntry = entryOf(root, "Old.txt");
    const newEntry = fileEntry("old.txt", "old bytes");
    const renamed = await applyWorkspaceChanges({
      root,
      stateDir,
      changes: [
        { path: "old.txt", expected: null, next: newEntry },
        { path: "Old.txt", expected: oldEntry, next: null },
      ],
      read: async () => Buffer.from("old bytes"),
    });
    expect(renamed).toEqual({ applied: ["old.txt", "Old.txt"], stale: [] });
    expect(fs.readdirSync(root).filter((name) => name.toLowerCase() === "old.txt")).toEqual(["old.txt"]);
  });

  it("never follows symlink parents or files and stores only internal links", async () => {
    const source = tempDir("ade-ws-src-");
    const outside = tempDir("ade-ws-outside-");
    const root = tempDir("ade-ws-root-");
    const stateDir = tempDir("ade-ws-state-");
    writeTree(source, { "target.txt": "new bytes" });
    writeTree(outside, { "secret.txt": "do not touch" });
    const targetEntry = entryOf(source, "target.txt");
    fs.symlinkSync(outside, path.join(root, "escape-dir"), "dir");
    fs.symlinkSync(path.join(outside, "secret.txt"), path.join(root, "escape-file.txt"));

    const throughParent = await applyWorkspaceChanges({
      root,
      stateDir,
      changes: [{ path: "escape-dir/pwn.txt", expected: null, next: { ...targetEntry, path: "escape-dir/pwn.txt" } }],
      read: rootReader(source),
    });
    expect(throughParent).toEqual({ applied: [], stale: ["escape-dir/pwn.txt"] });
    expect(fs.existsSync(path.join(outside, "pwn.txt"))).toBe(false);

    // An existing symlink is never replaced or written through unless the expected entry describes it.
    const overLink = await applyWorkspaceChanges({
      root,
      stateDir,
      changes: [{ path: "escape-file.txt", expected: null, next: { ...targetEntry, path: "escape-file.txt" } }],
      read: rootReader(source),
    });
    expect(overLink).toEqual({ applied: [], stale: ["escape-file.txt"] });
    expect(fs.readFileSync(path.join(outside, "secret.txt"), "utf8")).toBe("do not touch");

    await expect(readWorkspaceChunk(root, {
      path: "escape-dir/secret.txt",
      kind: "file",
      size: Buffer.byteLength("do not touch"),
      sha256: sha("do not touch"),
    }, 0, 100)).rejects.toMatchObject({ code: "unsafe_path" });
    await expect(readWorkspaceChunk(root, {
      path: "escape-file.txt",
      kind: "file",
      size: Buffer.byteLength("do not touch"),
      sha256: sha("do not touch"),
    }, 0, 100)).rejects.toMatchObject({ code: "not_a_file" });

    if (process.platform !== "win32") {
      const linkEntry: WorkspaceEntry = {
        path: "links/inside.txt",
        kind: "symlink",
        size: Buffer.byteLength("../target.txt"),
        sha256: sha("../target.txt"),
        target: "../target.txt",
      };
      writeTree(source, { "target.txt": "new bytes" });
      const linked = await applyWorkspaceChanges({
        root,
        stateDir,
        changes: [
          { path: "target.txt", expected: null, next: targetEntry },
          { path: "links/inside.txt", expected: null, next: linkEntry },
        ],
        read: rootReader(source),
      });
      expect(linked).toEqual({ applied: ["target.txt", "links/inside.txt"], stale: [] });
      const linkPath = path.join(root, "links", "inside.txt");
      expect(fs.lstatSync(linkPath).isSymbolicLink()).toBe(true);
      expect(fs.readlinkSync(linkPath)).toBe("../target.txt");
      // A link is not traversed for a child write.
      const throughLink = await applyWorkspaceChanges({
        root,
        stateDir,
        changes: [{ path: "links/inside.txt/child.txt", expected: null, next: { ...targetEntry, path: "links/inside.txt/child.txt" } }],
        read: rootReader(source),
      });
      expect(throughLink).toEqual({ applied: [], stale: ["links/inside.txt/child.txt"] });
    }
  });

  it("recovers a crashed staging temp and an interrupted case rename from the journal", async () => {
    const source = tempDir("ade-ws-src-");
    const root = tempDir("ade-ws-root-");
    const stateDir = tempDir("ade-ws-state-");
    const workDir = path.join(stateDir, "workspace-apply");
    fs.mkdirSync(workDir, { recursive: true });
    writeTree(root, {
      "old.txt": "",
    });
    // Simulate a crash after old.txt was moved to a tombstone and a staged temp remained.
    fs.rmSync(path.join(root, "old.txt"));
    const tombName = ".ade-workspace-sync-old-crash.part";
    const tempName = ".ade-workspace-sync-stage-crash.part";
    fs.writeFileSync(path.join(root, tombName), "old bytes");
    fs.writeFileSync(path.join(root, tempName), "partial new bytes");
    fs.writeFileSync(path.join(workDir, "journal.ndjson"), [
      JSON.stringify({ t: "root", root: fs.realpathSync(root) }),
      JSON.stringify({ t: "op", id: "stage-1", op: "stage", path: "old2.txt", temp: tempName }),
      JSON.stringify({ t: "op", id: "tomb-1", op: "tombstone", from: "old.txt", to: "old2.txt", tombstone: tombName }),
    ].join("\n") + "\n");

    writeTree(source, { "other.txt": "other" });
    const other = entryOf(source, "other.txt");
    const result = await applyWorkspaceChanges({
      root,
      stateDir,
      changes: [{ path: "other.txt", expected: null, next: other }],
      read: rootReader(source),
    });
    expect(result).toEqual({ applied: ["other.txt"], stale: [] });
    expect(fs.readFileSync(path.join(root, "old.txt"), "utf8")).toBe("old bytes");
    expect(fs.existsSync(path.join(root, tombName))).toBe(false);
    expect(fs.existsSync(path.join(root, tempName))).toBe(false);
    expect(fs.existsSync(path.join(workDir, "journal.ndjson"))).toBe(false);
    expect(fs.readFileSync(path.join(root, "other.txt"), "utf8")).toBe("other");

    // A crash after the new spelling landed removes the old tombstone instead of restoring it.
    fs.writeFileSync(path.join(root, "new-name.txt"), "new bytes");
    fs.writeFileSync(path.join(root, tombName), "old bytes");
    fs.writeFileSync(path.join(workDir, "journal.ndjson"), [
      JSON.stringify({ t: "root", root: fs.realpathSync(root) }),
      JSON.stringify({ t: "op", id: "tomb-2", op: "tombstone", from: "old.txt", to: "new-name.txt", tombstone: tombName }),
    ].join("\n") + "\n");
    const recovered = await applyWorkspaceChanges({
      root,
      stateDir,
      changes: [{ path: "other.txt", expected: other, next: fileEntry("other.txt", "other2") }],
      read: async () => Buffer.from("other2"),
    });
    expect(recovered).toEqual({ applied: ["other.txt"], stale: [] });
    expect(fs.readFileSync(path.join(root, "new-name.txt"), "utf8")).toBe("new bytes");
    expect(fs.existsSync(path.join(root, tombName))).toBe(false);
  });

  it("writes receiver .gitattributes line endings for text entries and keeps binary bytes raw", async () => {
    const source = tempDir("ade-ws-src-");
    const root = tempDir("ade-ws-root-");
    const stateDir = tempDir("ade-ws-state-");
    writeTree(root, { ".gitattributes": "*.sh text eol=lf\n*.bat text eol=crlf\n*.bin -text\n" });
    const lfScript = "#!/bin/sh\necho hi\n";
    const crlfScript = "#!/bin/sh\r\necho hi\r\n";
    const scriptEntry: WorkspaceEntry = {
      path: "run.sh",
      kind: "file",
      size: Buffer.byteLength(crlfScript),
      sha256: sha(crlfScript),
      textHash: sha(lfScript),
    };
    const scriptBytes = Buffer.from(crlfScript);
    const applied = await applyWorkspaceChanges({
      root,
      stateDir,
      changes: [{ path: "run.sh", expected: null, next: scriptEntry }],
      read: async (_, offset, length) => scriptBytes.subarray(offset, offset + length),
    });
    expect(applied).toEqual({ applied: ["run.sh"], stale: [] });
    expect(fs.readFileSync(path.join(root, "run.sh"), "utf8")).toBe(lfScript);

    // A retry of the Windows sender's raw bytes matches by text hash and stays idempotent.
    const retried = await applyWorkspaceChanges({
      root,
      stateDir,
      changes: [{ path: "run.sh", expected: null, next: scriptEntry }],
      read: async () => { throw new Error("retry must not read bytes"); },
    });
    expect(retried).toEqual({ applied: ["run.sh"], stale: [] });

    const lfBat = "echo hi\n";
    const batEntry: WorkspaceEntry = {
      path: "tool.bat",
      kind: "file",
      size: Buffer.byteLength(lfBat),
      sha256: sha(lfBat),
      textHash: sha(lfBat),
    };
    const batBytes = Buffer.from(lfBat);
    expect(await applyWorkspaceChanges({
      root,
      stateDir,
      changes: [{ path: "tool.bat", expected: null, next: batEntry }],
      read: async (_, offset, length) => batBytes.subarray(offset, offset + length),
    })).toEqual({ applied: ["tool.bat"], stale: [] });
    expect(fs.readFileSync(path.join(root, "tool.bat"), "utf8")).toBe("echo hi\r\n");

    const binary = Buffer.from([13, 10, 0, 1, 13, 10]);
    const binaryEntry: WorkspaceEntry = {
      path: "data.bin",
      kind: "file",
      size: binary.length,
      sha256: sha(binary),
    };
    expect(await applyWorkspaceChanges({
      root,
      stateDir,
      changes: [{ path: "data.bin", expected: null, next: binaryEntry }],
      read: async (_, offset, length) => binary.subarray(offset, offset + length),
    })).toEqual({ applied: ["data.bin"], stale: [] });
    expect(fs.readFileSync(path.join(root, "data.bin")).equals(binary)).toBe(true);
  });

  it("keeps Windows executable intent and link placeholders when symlink creation is refused", async () => {
    const originalPlatform = process.platform;
    Object.defineProperty(process, "platform", { value: "win32", configurable: true });
    const symlinkSpy = vi.spyOn(fs.promises, "symlink").mockRejectedValue(
      Object.assign(new Error("operation not permitted"), { code: "EPERM" }),
    );
    try {
      const root = tempDir("ade-ws-win-root-");
      const stateDir = tempDir("ade-ws-win-state-");
      const script = Buffer.from("#!/bin/sh\necho ok\n");
      const linkEntry: WorkspaceEntry = {
        path: "links/target.txt",
        kind: "symlink",
        size: Buffer.byteLength("../run.sh"),
        sha256: sha("../run.sh"),
        target: "../run.sh",
      };
      const scriptEntry: WorkspaceEntry = {
        path: "run.sh",
        kind: "executable",
        size: script.length,
        sha256: sha(script),
      };
      const result = await applyWorkspaceChanges({
        root,
        stateDir,
        changes: [
          { path: "links/target.txt", expected: null, next: linkEntry },
          { path: "run.sh", expected: null, next: scriptEntry },
        ],
        read: async () => script,
      });
      expect(result).toEqual({ applied: ["links/target.txt", "run.sh"], stale: [] });
      expect(fs.readFileSync(path.join(root, "links", "target.txt"), "utf8")).toBe("../run.sh");
      // Windows has no execute bit; removing it still reads as executable from the host intent.
      fs.chmodSync(path.join(root, "run.sh"), 0o644);

      const index = createWorkspaceIndex({ root, stateDir });
      try {
        const scan = await index.scan("");
        expect(scan.entries.find((entry) => entry.path === "links/target.txt")).toMatchObject({
          kind: "symlink",
          target: "../run.sh",
        });
        expect(scan.entries.find((entry) => entry.path === "run.sh")?.kind).toBe("executable");
      } finally {
        index.close();
      }

      const deleted = await applyWorkspaceChanges({
        root,
        stateDir,
        changes: [{ path: "links/target.txt", expected: linkEntry, next: null }],
        read: async () => Buffer.alloc(0),
      });
      expect(deleted).toEqual({ applied: ["links/target.txt"], stale: [] });
      expect(fs.existsSync(path.join(root, "links", "target.txt"))).toBe(false);
    } finally {
      symlinkSpy.mockRestore();
      Object.defineProperty(process, "platform", { value: originalPlatform, configurable: true });
    }
  });
});
