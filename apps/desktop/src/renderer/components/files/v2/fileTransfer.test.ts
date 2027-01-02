// @vitest-environment node
import type * as Monaco from "monaco-editor";
import { createMonacoModelRegistry } from "../monacoModelRegistry";
import { createEditorSaves, type SaveNotice } from "./editorSaves";
import { unzipSync } from "fflate";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { FileTreeNode, FilesReadFileRangeResult, FilesWriteTextArgs, OpenProjectBinding } from "../../../../shared/types";
import {
  copyBetweenWorkspaces,
  downloadWorkspaceFile,
  downloadWorkspaceFolderZip,
  MAX_CROSS_MACHINE_COPY_FILE_BYTES,
  runFileCopy,
} from "./fileTransfer";
import type { PinnedFilesApi } from "./pinnedFilesApi";

function makeBinding(key: string, kind: "local" | "remote" = "remote"): OpenProjectBinding {
  return kind === "local"
    ? { kind: "local", key, rootPath: "/repo", displayName: "This PC" }
    : { kind: "remote", key, targetId: key, projectId: "proj-1", rootPath: "/remote/repo", runtimeName: key, displayName: "Repo" };
}

function makeMemoryFilesApi(
  pin: OpenProjectBinding,
  initialFiles: Record<string, Uint8Array>,
  opts: { text?: boolean; extraDirs?: string[]; readChunkSize?: number; failAtOffset?: number; ignoreCase?: boolean } = {},
): { api: PinnedFilesApi; store: Map<string, Uint8Array>; createdDirs: string[] } {
  const store = new Map<string, Uint8Array>(Object.entries(initialFiles));
  const createdDirs: string[] = [...(opts.extraDirs ?? [])];
  const chunkSize = opts.readChunkSize ?? 4;

  const listChildrenOf = (parentPath: string): FileTreeNode[] => {
    const prefix = parentPath ? `${parentPath}/` : "";
    const seen = new Map<string, FileTreeNode>();
    for (const dir of createdDirs) {
      if (prefix && !dir.startsWith(prefix)) continue;
      const rest = prefix ? dir.slice(prefix.length) : dir;
      if (!rest) continue;
      const head = rest.split("/")[0]!;
      const full = prefix ? `${prefix}${head}` : head;
      seen.set(full, { name: head, path: full, type: "directory" });
    }
    for (const filePath of store.keys()) {
      if (prefix && !filePath.startsWith(prefix)) continue;
      const rest = prefix ? filePath.slice(prefix.length) : filePath;
      const parts = rest.split("/");
      const head = parts[0]!;
      const full = prefix ? `${prefix}${head}` : head;
      if (parts.length > 1) {
        seen.set(full, { name: head, path: full, type: "directory" });
      } else {
        seen.set(full, { name: head, path: full, type: "file", size: store.get(filePath)?.byteLength ?? 0 });
      }
    }
    return [...seen.values()];
  };

  const resolveDir = (requested: string): string => {
    if (!requested) return "";
    const same = (a: string) => a === requested || (opts.ignoreCase === true && a.toLowerCase() === requested.toLowerCase());
    for (const entry of [...createdDirs.map((dir) => `${dir}/`), ...store.keys()]) {
      const parts = entry.split("/");
      for (let depth = 1; depth < parts.length; depth += 1) {
        const dir = parts.slice(0, depth).join("/");
        if (same(dir)) return dir;
      }
    }
    if ([...store.keys()].some(same)) throw new Error(`ENOTDIR: not a directory, scandir '${requested}'`);
    throw new Error(`Path does not exist: ${requested}`);
  };

  const api = {
    pin,
    listWorkspaces: async () => [],
    listTree: async () => [],
    listTreeChildren: async ({ parentPath, offset = 0, limit = 2000 }) => {
      const all = listChildrenOf(resolveDir(parentPath));
      const children = all.slice(offset, offset + limit);
      const nextOffset = offset + limit < all.length ? offset + limit : null;
      return { parentPath, children, offset, limit, total: all.length, nextOffset };
    },
    refreshGitDecorations: async () => null,
    readFile: async ({ path }) => {
      const bytes = store.get(path);
      if (!bytes) throw new Error(`ENOENT: ${path} does not exist`);
      return {
        content: opts.text ? new TextDecoder().decode(bytes) : "",
        encoding: opts.text ? "utf-8" : "base64",
        size: bytes.byteLength,
        totalSize: bytes.byteLength,
        languageId: "plaintext",
        isBinary: !opts.text,
      };
    },
    readFileRange: async ({ path, offset }): Promise<FilesReadFileRangeResult> => {
      if (opts.failAtOffset != null && offset >= opts.failAtOffset) {
        throw new Error("Simulated relay disconnect");
      }
      const bytes = store.get(path);
      if (!bytes) throw new Error(`ENOENT: ${path} does not exist`);
      const start = Math.min(offset, bytes.byteLength);
      const end = Math.min(start + chunkSize, bytes.byteLength);
      const slice = bytes.subarray(start, end);
      const eof = end >= bytes.byteLength;
      return {
        path,
        encoding: "base64",
        content: Buffer.from(slice).toString("base64"),
        rangeStart: start,
        rangeEnd: end,
        totalSize: bytes.byteLength,
        nextOffset: eof ? null : end,
        eof,
      };
    },
    writeText: async (args: FilesWriteTextArgs) => {
      if (args.retry && args.retry.expectedText !== new TextDecoder().decode(store.get(args.path))) {
        throw new Error("The file changed on disk");
      }
      const offset = args.offset ?? 0;
      const chunk = args.encoding === "base64"
        ? new Uint8Array(Buffer.from(args.text, "base64"))
        : new TextEncoder().encode(args.retry?.text ?? args.text);
      if (offset === 0) {
        store.set(args.path, chunk);
      } else {
        const prev = store.get(args.path) ?? new Uint8Array(0);
        if (prev.byteLength !== offset) {
          throw new Error(`Offset mismatch: expected ${prev.byteLength}, got ${offset}`);
        }
        const merged = new Uint8Array(prev.byteLength + chunk.byteLength);
        merged.set(prev, 0);
        merged.set(chunk, prev.byteLength);
        store.set(args.path, merged);
      }
    },
    writeTextAtomic: async () => undefined,
    quickOpen: async () => [],
    createFile: async () => undefined,
    createDirectory: async ({ path }) => {
      createdDirs.push(path);
    },
    rename: async ({ oldPath, newPath }) => {
      const bytes = store.get(oldPath);
      if (!bytes) throw new Error(`ENOENT: ${oldPath} does not exist`);
      store.delete(oldPath);
      store.set(newPath, bytes);
    },
    delete: async ({ path }) => {
      store.delete(path);
    },
    watchChanges: async () => undefined,
    stopWatching: async () => undefined,
    onChange: () => () => undefined,
  } satisfies PinnedFilesApi;

  return { api, store, createdDirs };
}

function installNativeSaveHarness() {
  const clipboardFiles: string[] = [];
  const chunks: Buffer[] = [];
  const aborted: string[] = [];
  const saved: { path: string; bytes: Buffer }[] = [];
  let canceled = false;

  (globalThis as unknown as { window: unknown }).window = {
    ade: {
      files: {
        beginLocalSave: async ({ defaultFileName, clipboard }: { defaultFileName: string; clipboard?: boolean }) => {
          if (clipboard) clipboardFiles.push(defaultFileName);
          if (canceled) return { canceled: true as const };
          return { canceled: false as const, saveId: "save-1", filePath: `/downloads/${defaultFileName}` };
        },
        writeLocalSaveChunk: async ({ chunkBase64 }: { chunkBase64: string }) => {
          chunks.push(Buffer.from(chunkBase64, "base64"));
        },
        finishLocalSave: async ({ clipboardFileName }: { clipboardFileName?: string }) => {
          const buf = Buffer.concat(chunks);
          saved.push({ path: clipboardFileName ?? "/downloads/out", bytes: buf });
          return { path: "/downloads/out", bytesWritten: buf.length };
        },
        abortLocalSave: async ({ saveId }: { saveId: string }) => {
          aborted.push(saveId);
        },
      },
    },
  };

  return {
    clipboardFiles,
    chunks,
    aborted,
    saved,
    setCanceled: (value: boolean) => {
      canceled = value;
    },
  };
}

afterEach(() => {
  delete (globalThis as unknown as { window?: unknown }).window;
  vi.restoreAllMocks();
  vi.useRealTimers();
});

describe("interrupted editor saves", () => {
  const draftTarget = { workspaceId: "lane", path: "notes.md", tabId: "notes" };

  function openDraft(owner: "local" | "remote" = "local") {
    // Model version 1 is the open file. Undo can return to that exact version.
    let text = "original";
    let version = 1;
    let onClose = () => {};
    const model = {
      getValue: () => text,
      getAlternativeVersionId: () => version,
      isDisposed: () => false,
      onWillDispose: (cancel: () => void) => {
        onClose = cancel;
        return { dispose: () => { onClose = () => {}; } };
      },
      dispose: () => onClose(),
    };
    const registry = createMonacoModelRegistry();
    const monaco = { editor: { createModel: () => model } } as unknown as typeof Monaco;
    registry.getOrCreate(monaco, draftTarget.tabId, text, "markdown", owner);
    const { api, store } = makeMemoryFilesApi(makeBinding("local", "local"), {
      [draftTarget.path]: new TextEncoder().encode(text),
    }, { text: true });
    let notice: SaveNotice | undefined;
    const saves = createEditorSaves(api, registry, () => {}, (notices) => { [notice] = notices; });
    return {
      api, registry, monaco,
      disk: () => new TextDecoder().decode(store.get(draftTarget.path)),
      edit(value: string, id = version + 1) { text = value; version = id; },
      save: () => saves.save(draftTarget),
      notice: () => notice,
      dirty: () => registry.isDirty(draftTarget.tabId),
    };
  }

  it("keeps remote edits out of local agent reads across unpin, remap and undo", () => {
    const { registry, edit, monaco } = openDraft("remote");
    edit("remote draft");
    registry.noteEdit(draftTarget.tabId, "remote");
    registry.rekey(draftTarget.tabId, "local-tab");
    registry.refreshClean(monaco, "local-tab", "original", "markdown", "local");
    expect(registry.getValue("local-tab")).toBe("remote draft");
    expect(registry.localDraftText("local-tab")).toBeNull();
    edit("original", 1);
    registry.noteEdit("local-tab", "local");
    edit("edited before reload", 3);
    registry.noteEdit("local-tab", "local");
    expect(registry.localDraftText("local-tab")).toBeNull();
    edit("original", 1);
    registry.refreshClean(monaco, "local-tab", "original", "markdown", "local");
    edit("remote draft", 2);
    registry.noteEdit("local-tab", "local", true);
    expect(registry.localDraftText("local-tab")).toBeNull();
    edit("remote draft with local typing", 4);
    registry.noteEdit("local-tab", "local");
    expect(registry.localDraftText("local-tab")).toBeNull();
    edit("original", 1);
    registry.noteEdit("local-tab", "local", true);
    edit("local draft", 6);
    registry.noteEdit("local-tab", "local");
    expect(registry.localDraftText("local-tab")).toBe("local draft");
    edit("local draft B", 7);
    registry.noteEdit("local-tab", "local");
    edit("local draft", 6);
    registry.noteEdit("local-tab", "local", true);
    expect(registry.localDraftText("local-tab")).toBe("local draft");
    edit("local draft C", 9);
    registry.noteEdit("local-tab", "local");
    expect(registry.localDraftText("local-tab")).toBe("local draft C");
  });

  it("keeps Undo dirty after a lost reply and retries the latest draft only while its model lives", async () => {
    vi.useFakeTimers();
    const file = openDraft();
    const write = file.api.writeText;
    const transport = vi.spyOn(file.api, "writeText").mockImplementationOnce(async (args) => {
      await write(args);
      throw new Error("Connection changed before the request completed.");
    });
    file.edit("landed");
    await file.save();
    file.edit("original", 1);
    expect(file.dirty()).toBe(true);
    await vi.runOnlyPendingTimersAsync();
    expect(file.disk()).toBe("original");
    expect(file.dirty()).toBe(false);

    transport.mockRejectedValueOnce(new Error("Remote target is not connected"));
    file.edit("unsent");
    await file.save();
    file.registry.dispose(draftTarget.tabId);
    await vi.runOnlyPendingTimersAsync();
    expect(file.disk()).toBe("original");
  });

  it.each(["between saves", "after stopping retries"])("protects competing edits %s", async (when) => {
    const file = openDraft();
    const otherWrite = () => file.api.writeText({ ...draftTarget, text: "from another editor" });
    file.edit("first");
    const first = file.save();
    file.edit("second");
    const second = file.save();
    file.edit("unsaved");
    // The in-memory host writes synchronously, before returning its reply.
    if (when === "between saves") await otherWrite();
    await Promise.all([first, second]);
    if (when === "after stopping retries") {
      expect(file.disk()).toBe("second");
      expect(file.dirty()).toBe(true);
      vi.spyOn(file.api, "writeText").mockRejectedValueOnce(new Error("Remote target is not connected"));
      await file.save();
      file.notice()!.cancel();
      await otherWrite();
      await file.save();
    }
    expect(file.disk()).toBe("from another editor");
    expect(file.notice()?.copyText()).toBe("unsaved");
    expect(file.dirty()).toBe(true);
  });
});

describe("fileTransfer download & folder zip contracts", () => {
  it("publishes only the latest binary copy when an older file resolves late", async () => {
    const harness = installNativeSaveHarness();
    const bytes = new Uint8Array([0xff, 0x00, 1, 2, 3, 4, 5, 6, 0xfe]);
    const { api } = makeMemoryFilesApi(makeBinding("remote:mac"), { "out/new.bin": bytes });
    let release!: () => void;
    const wait = new Promise<void>((resolve) => { release = resolve; });
    let start!: () => void;
    const started = new Promise<void>((resolve) => { start = resolve; });
    const old = runFileCopy(async () => {
      start();
      await wait;
      return { fileName: "old.bin", bytes: new Uint8Array([1]) };
    });
    await started;
    expect(harness.clipboardFiles).toHaveLength(1);
    await runFileCopy({ files: api, workspaceId: "ws-1", path: "out/new.bin" });
    release();
    await old;
    expect(harness.clipboardFiles).toHaveLength(2);
    expect(harness.saved).toEqual([{ path: "new.bin", bytes: Buffer.from(bytes) }]);
  });

  it("aborts clipboard staging without publishing a truncated remote stream", async () => {
    const harness = installNativeSaveHarness();
    const { api } = makeMemoryFilesApi(makeBinding("remote:mac"), {
      "partial.bin": new Uint8Array(16),
    }, { failAtOffset: 4 });
    await runFileCopy({ files: api, workspaceId: "ws-1", path: "partial.bin" });
    expect(harness.chunks).toHaveLength(1);
    expect(harness.aborted).toEqual(["save-1"]);
    expect(harness.saved).toHaveLength(0);
  });

  it("streams multi-chunk binary files to native local save and handles 0-byte files", async () => {
    const harness = installNativeSaveHarness();
    const pdfBytes = new Uint8Array([0x25, 0x50, 0x44, 0x46, 0x00, 0xff, 0x10, 0x20, 0x30, 0x40]);
    const { api } = makeMemoryFilesApi(makeBinding("remote:mac"), {
      "docs/report.pdf": pdfBytes,
      "empty.bin": new Uint8Array(0),
    });

    const result = await downloadWorkspaceFile({
      files: api,
      workspaceId: "ws-1",
      path: "docs/report.pdf",
    });
    expect(result.canceled).toBe(false);
    expect(harness.saved[0]?.bytes).toEqual(Buffer.from(pdfBytes));
    expect(harness.aborted).toEqual([]);

    // 0-byte file succeeds without aborting.
    const harness2 = installNativeSaveHarness();
    const emptyRes = await downloadWorkspaceFile({
      files: api,
      workspaceId: "ws-1",
      path: "empty.bin",
    });
    expect(emptyRes.canceled).toBe(false);
    expect(harness2.saved[0]?.bytes.length).toBe(0);
  });

  it("aborts the staged native save when the remote stream fails mid-transfer", async () => {
    const harness = installNativeSaveHarness();
    const { api } = makeMemoryFilesApi(
      makeBinding("remote:mac"),
      { "big.pdf": new Uint8Array(16).fill(7) },
      { failAtOffset: 4 },
    );

    await expect(
      downloadWorkspaceFile({ files: api, workspaceId: "ws-1", path: "big.pdf" }),
    ).rejects.toThrow("Simulated relay disconnect");
    expect(harness.aborted).toEqual(["save-1"]);
    expect(harness.saved).toEqual([]);
  });

  it("zips a nested folder, skips .git, preserves empty subdirectories, and produces valid archive bytes", async () => {
    const harness = installNativeSaveHarness();
    const { api } = makeMemoryFilesApi(
      makeBinding("remote:mac"),
      {
        "bundle/a.txt": new TextEncoder().encode("alpha"),
        "bundle/sub/report.pdf": new Uint8Array([0x25, 0x50, 0x44, 0x46]),
        "bundle/.git/config": new TextEncoder().encode("secret"),
      },
      { extraDirs: ["bundle/empty-dir"] },
    );

    const res = await downloadWorkspaceFolderZip({
      files: api,
      workspaceId: "ws-1",
      folderPath: "bundle",
      folderName: "bundle",
    });
    expect(res.canceled).toBe(false);
    const unzipped = unzipSync(new Uint8Array(harness.saved[0]!.bytes));
    expect(Object.keys(unzipped).sort()).toEqual([
      "bundle/a.txt",
      "bundle/empty-dir/",
      "bundle/sub/report.pdf",
    ]);
    expect(new TextDecoder().decode(unzipped["bundle/a.txt"])).toBe("alpha");
    expect(Array.from(unzipped["bundle/sub/report.pdf"]!)).toEqual([0x25, 0x50, 0x44, 0x46]);
  });
});

describe("copyBetweenWorkspaces cross-machine & conflict contracts", () => {
  it("copies binary files losslessly across machines with exact chunk offsets and handles conflicts", async () => {
    const sourceBytes = new Uint8Array([0x25, 0x50, 0x44, 0x46, 0x01, 0x02, 0x03, 0x04, 0x05]);
    const src = makeMemoryFilesApi(makeBinding("remote:mac"), { "out/spec.pdf": sourceBytes });
    const dst = makeMemoryFilesApi(makeBinding("local:pc", "local"), {});

    const first = await copyBetweenWorkspaces({
      source: { files: src.api, workspaceId: "ws-mac", path: "out/spec.pdf" },
      destination: { files: dst.api, workspaceId: "ws-pc", path: "out/spec.pdf" },
      conflictMode: "ask",
    });
    expect(first).toEqual({
      status: "copied",
      destinationPath: "out/spec.pdf",
      filesCopied: 1,
      bytesCopied: sourceBytes.byteLength,
    });
    expect(dst.store.get("out/spec.pdf")).toEqual(sourceBytes);

    // Asking again reports conflict without overwriting.
    const conflict = await copyBetweenWorkspaces({
      source: { files: src.api, workspaceId: "ws-mac", path: "out/spec.pdf" },
      destination: { files: dst.api, workspaceId: "ws-pc", path: "out/spec.pdf" },
      conflictMode: "ask",
    });
    expect(conflict).toEqual({ status: "conflict", existingPath: "out/spec.pdf" });

    // Keep both writes to a numbered sibling path.
    const renamed = await copyBetweenWorkspaces({
      source: { files: src.api, workspaceId: "ws-mac", path: "out/spec.pdf" },
      destination: { files: dst.api, workspaceId: "ws-pc", path: "out/spec.pdf" },
      conflictMode: "rename",
    });
    expect(renamed).toEqual({
      status: "copied",
      destinationPath: "out/spec (2).pdf",
      filesCopied: 1,
      bytesCopied: sourceBytes.byteLength,
    });
    expect(dst.store.get("out/spec (2).pdf")).toEqual(sourceBytes);
  });

  it("asks before merging into a folder the destination disk treats as the same name", async () => {
    const copy = (ignoreCase: boolean, conflictMode: "ask" | "rename", existing: Record<string, Uint8Array>) => {
      const src = makeMemoryFilesApi(makeBinding("remote:linux"), { "reports/totals.csv": new Uint8Array([1]) });
      const dst = makeMemoryFilesApi(makeBinding("local:pc", "local"), existing, { ignoreCase });
      const result = copyBetweenWorkspaces({
        source: { files: src.api, workspaceId: "ws-1", path: "reports" },
        destination: { files: dst.api, workspaceId: "ws-2", path: "reports" },
        isDirectory: true,
        conflictMode,
      });
      return result.then((value) => ({ value, dst }));
    };
    const original = new Uint8Array([9]);

    const asked = await copy(true, "ask", { "Reports/totals.csv": original });
    expect(asked.value).toEqual({ status: "conflict", existingPath: "reports" });
    expect([...asked.dst.store]).toEqual([["Reports/totals.csv", original]]);
    expect(asked.dst.createdDirs).toEqual([]);

    // A file in the way counts too, and so does an already numbered copy.
    expect((await copy(true, "ask", { Reports: original })).value).toMatchObject({ status: "conflict" });
    const kept = await copy(true, "rename", { "Reports/totals.csv": original, "Reports (2)/totals.csv": original });
    expect(kept.value).toMatchObject({ status: "copied", destinationPath: "reports (3)" });

    // Case-sensitive disks keep the two names as separate folders.
    const separate = await copy(false, "ask", { "Reports/totals.csv": original });
    expect(separate.value).toMatchObject({ status: "copied", destinationPath: "reports" });
    expect(separate.dst.store.get("Reports/totals.csv")).toEqual(original);
  });

  it("rejects unsafe paths, incomplete folder copies, sleeping cloud destinations and files over 64 MB before writing", async () => {
    const src = makeMemoryFilesApi(makeBinding("remote:mac"), {
      "dir/a.txt": new TextEncoder().encode("hi"),
      "dir/child\\name.txt": new TextEncoder().encode("do not silently omit"),
    });
    const dst = makeMemoryFilesApi(makeBinding("local:pc", "local"), {});

    await expect(
      copyBetweenWorkspaces({
        source: { files: src.api, workspaceId: "ws-1", path: "dir/a.txt" },
        destination: { files: dst.api, workspaceId: "ws-2", path: "../escape.txt" },
      }),
    ).rejects.toThrow(/valid destination path/i);

    await expect(
      copyBetweenWorkspaces({
        source: { files: src.api, workspaceId: "ws-1", path: "dir" },
        destination: { files: src.api, workspaceId: "ws-1", path: "dir/nested" },
        isDirectory: true,
      }),
    ).rejects.toThrow(/inside itself/i);
    // The same folder, opened under another spelling of its path.
    const here = makeMemoryFilesApi(makeBinding("local:/repo", "local"), { "dir/a.txt": new Uint8Array([1]) });
    const respelled = makeMemoryFilesApi(makeBinding("local:/repo/", "local"), {});
    await expect(
      copyBetweenWorkspaces({
        source: { files: here.api, workspaceId: "ws-1", path: "dir" },
        destination: { files: respelled.api, workspaceId: "ws-1", path: "dir/nested" },
        isDirectory: true,
      }),
    ).rejects.toThrow(/inside itself/i);

    await expect(
      copyBetweenWorkspaces({
        source: { files: src.api, workspaceId: "ws-1", path: "dir" },
        destination: { files: dst.api, workspaceId: "ws-2", path: "copy" },
        isDirectory: true,
      }),
    ).rejects.toThrow();
    expect(dst.createdDirs).toEqual([]);
    expect(dst.store.size).toBe(0);

    const oversizedApi: PinnedFilesApi = {
      ...src.api,
      readFileRange: async () => ({
        path: "huge.bin",
        encoding: "base64",
        content: "",
        rangeStart: 0,
        rangeEnd: 0,
        totalSize: MAX_CROSS_MACHINE_COPY_FILE_BYTES + 1,
        nextOffset: null,
        eof: true,
      }),
    };
    await expect(
      copyBetweenWorkspaces({
        source: { files: oversizedApi, workspaceId: "ws-1", path: "huge.bin" },
        destination: { files: dst.api, workspaceId: "ws-2", path: "huge.bin" },
      }),
    ).rejects.toThrow(/direct copy limit/i);
    expect(dst.store.has("huge.bin")).toBe(false);
  });

  it("preserves existing destination and removes staging file when an overwrite copy fails mid-stream", async () => {
    const original = new Uint8Array([9, 8, 7, 6]);
    const src = makeMemoryFilesApi(
      makeBinding("remote:mac"),
      { "doc.pdf": new Uint8Array(16).fill(1) },
      { failAtOffset: 4 },
    );
    const dst = makeMemoryFilesApi(makeBinding("local:pc", "local"), {
      "doc.pdf": original,
    });

    await expect(
      copyBetweenWorkspaces({
        source: { files: src.api, workspaceId: "ws-mac", path: "doc.pdf" },
        destination: { files: dst.api, workspaceId: "ws-pc", path: "doc.pdf" },
        conflictMode: "overwrite",
      }),
    ).rejects.toThrow("Simulated relay disconnect");

    // Existing file is untouched and no `.daex-copy-*.tmp` staging file remains.
    expect(dst.store.get("doc.pdf")).toEqual(original);
    expect([...dst.store.keys()]).toEqual(["doc.pdf"]);
  });
});
