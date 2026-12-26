import { execFileSync } from "node:child_process";
import { EventEmitter } from "node:events";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { IPC } from "../../../shared/ipc";

const showSaveDialogMock = vi.fn();
const showItemInFolderMock = vi.fn();
const clipboardWriteMock = vi.fn();
let downloadsDir = "";

vi.mock("electron", () => ({
  app: { getPath: () => downloadsDir },
  BrowserWindow: { fromWebContents: () => null },
  clipboard: { write: (...args: unknown[]) => clipboardWriteMock(...args) },
  ClipboardItem: class {
    constructor(readonly items: Record<string, string>) {}
  },
  nativeImage: {},
  dialog: { showSaveDialog: (...args: unknown[]) => showSaveDialogMock(...args) },
  shell: { showItemInFolder: (...args: unknown[]) => showItemInFolderMock(...args) },
}));

import { registerLocalFileSaveIpc, sanitizeLocalSaveFileName } from "./localFileSaveIpc";

type Handler = (event: unknown, arg: unknown) => Promise<unknown>;

function makeSender(id: number) {
  const emitter = new EventEmitter();
  return Object.assign(emitter, { id });
}

describe("sanitizeLocalSaveFileName", () => {
  it.each([
    ["../../etc/passwd", "passwd"],
    ["C:\\Users\\bob\\report.pdf", "report.pdf"],
    ["bad<name>:|?*.pdf", "bad_name_____.pdf"],
    ["trailing.  ", "trailing"],
    ["CON.pdf", "_CON.pdf"],
    ["nul", "_nul"],
    ["COM¹ .txt", "_COM¹ .txt"],
    ["...", "download"],
    ["", "download"],
  ])("sanitizes %j -> %j", (input, expected) => {
    expect(sanitizeLocalSaveFileName(input)).toBe(expected);
  });
});

describe("registerLocalFileSaveIpc security & atomic save contract", () => {
  let tmpDir: string;
  let handlers: Map<string, Handler>;
  let trustedIds: Set<number>;

  const register = () => registerLocalFileSaveIpc({
    ipcMain: {
      handle: (channel: string, handler: Handler) => {
        handlers.set(channel, handler);
      },
    } as never,
    isTrustedSender: (event) => trustedIds.has((event as { sender: { id: number } }).sender.id),
  });

  beforeEach(() => {
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "daex-local-save-test-"));
    downloadsDir = tmpDir;
    handlers = new Map();
    trustedIds = new Set([101, 202]);
    showSaveDialogMock.mockReset();
    showItemInFolderMock.mockReset();
    clipboardWriteMock.mockReset().mockResolvedValue(undefined);
    register();
  });

  afterEach(() => {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  });

  it("streams chunks to a temp file, atomically renames on finish, and allows revealing only saved paths", async () => {
    const targetPath = path.join(tmpDir, "invoice.pdf");
    showSaveDialogMock.mockResolvedValue({ canceled: false, filePath: targetPath });

    const sender = makeSender(101);
    const event = { sender };

    const begun = (await handlers.get(IPC.filesBeginLocalSave)!(event, {
      defaultFileName: "dir/invoice.pdf",
    })) as { canceled: false; saveId: string; filePath: string };
    expect(begun.canceled).toBe(false);
    expect(begun.filePath).toBe(targetPath);
    // Target does not exist until finish (atomic staging).
    expect(fs.existsSync(targetPath)).toBe(false);

    const part1 = Buffer.from("%PDF-1.7\nhello ");
    const part2 = Buffer.from("world%%EOF");
    await handlers.get(IPC.filesWriteLocalSaveChunk)!(event, {
      saveId: begun.saveId,
      chunkBase64: part1.toString("base64"),
    });
    await handlers.get(IPC.filesWriteLocalSaveChunk)!(event, {
      saveId: begun.saveId,
      chunkBase64: part2.toString("base64"),
    });

    const finished = (await handlers.get(IPC.filesFinishLocalSave)!(event, {
      saveId: begun.saveId,
    })) as { path: string; bytesWritten: number };
    expect(finished).toEqual({ path: targetPath, bytesWritten: part1.length + part2.length });
    expect(fs.readFileSync(targetPath, "utf8")).toBe("%PDF-1.7\nhello world%%EOF");

    // Temp files must be gone.
    expect(fs.readdirSync(tmpDir)).toEqual(["invoice.pdf"]);

    // Owner can reveal saved path; arbitrary path and other sender are refused.
    await handlers.get(IPC.filesRevealLocalPath)!(event, { path: targetPath });
    expect(showItemInFolderMock).toHaveBeenCalledWith(targetPath);

    await expect(
      handlers.get(IPC.filesRevealLocalPath)!(event, { path: path.join(tmpDir, "other.txt") }),
    ).rejects.toThrow();
    await expect(
      handlers.get(IPC.filesRevealLocalPath)!({ sender: makeSender(202) }, { path: targetPath }),
    ).rejects.toThrow();
  });

  it("enforces sender isolation and cleans up staged temp files on abort or sender destroy", async () => {
    const targetPath = path.join(tmpDir, "secret.pdf");
    showSaveDialogMock.mockResolvedValue({ canceled: false, filePath: targetPath });

    // Untrusted sender rejected.
    await expect(
      handlers.get(IPC.filesBeginLocalSave)!({ sender: makeSender(999) }, { defaultFileName: "x.pdf" }),
    ).rejects.toThrow();

    const owner = makeSender(101);
    const other = makeSender(202);
    const begun = (await handlers.get(IPC.filesBeginLocalSave)!({ sender: owner }, {
      defaultFileName: "secret.pdf",
    })) as { canceled: false; saveId: string };

    // Another trusted sender cannot write to or finish owner's save.
    await expect(
      handlers.get(IPC.filesWriteLocalSaveChunk)!({ sender: other }, {
        saveId: begun.saveId,
        chunkBase64: Buffer.from("x").toString("base64"),
      }),
    ).rejects.toThrow();

    // Explicit abort closes handle and removes the staged temp file immediately (even on Windows).
    await handlers.get(IPC.filesAbortLocalSave)!({ sender: owner }, { saveId: begun.saveId });
    expect(fs.readdirSync(tmpDir)).toEqual([]);
    expect(fs.existsSync(targetPath)).toBe(false);

    // Destroying the sender also cleans up any active staged temp file.
    const begun2 = (await handlers.get(IPC.filesBeginLocalSave)!({ sender: owner }, {
      defaultFileName: "secret2.pdf",
    })) as { canceled: false; saveId: string };
    expect(begun2.canceled).toBe(false);
    owner.emit("destroyed");
    await vi.waitFor(() => {
      expect(fs.readdirSync(tmpDir)).toEqual([]);
    });
    expect(fs.existsSync(targetPath)).toBe(false);
  });

  describe("copying to the clipboard", () => {
    const event = { sender: makeSender(101) };
    const call = (channel: string, arg: unknown) => handlers.get(channel)!(event, arg);
    const beginCopy = async (defaultFileName: string, text: string) => {
      const begun = (await call(IPC.filesBeginLocalSave, { defaultFileName, clipboard: true })) as {
        saveId: string;
        filePath: string;
      };
      await call(IPC.filesWriteLocalSaveChunk, {
        saveId: begun.saveId,
        chunkBase64: Buffer.from(text).toString("base64"),
      });
      return begun;
    };
    const copiedPaths = () => clipboardWriteMock.mock.calls.map(
      ([[item]]) => fileURLToPath((item as { items: Record<string, string> }).items["text/uri-list"]!),
    );

    it("puts the finished file on the clipboard from a private folder, without a dialog", async () => {
      const begun = await beginCopy(`../${"é".repeat(190)} #1.pdf`, "hello");
      expect(clipboardWriteMock).not.toHaveBeenCalled();

      const finished = await call(IPC.filesFinishLocalSave, { saveId: begun.saveId });

      expect(finished).toEqual({ path: begun.filePath, bytesWritten: 5 });
      expect(showSaveDialogMock).not.toHaveBeenCalled();
      expect(copiedPaths()).toEqual([begun.filePath]);
      expect(fs.readFileSync(begun.filePath, "utf8")).toBe("hello");
      expect(path.extname(begun.filePath)).toBe(".pdf");
      expect(Buffer.byteLength(path.basename(begun.filePath))).toBeLessThanOrEqual(160);
      const dir = path.dirname(begun.filePath);
      expect(path.dirname(dir)).toBe(tmpDir);
      if (process.platform === "win32") {
        // One access entry: this user's.
        expect(execFileSync("icacls.exe", [dir], { encoding: "utf8" }).match(/:\(/g)).toHaveLength(1);
      } else {
        expect(fs.statSync(dir).mode & 0o777).toBe(0o700);
      }
    });

    it("never lets an older, slower copy replace a newer one", async () => {
      const older = await beginCopy("older.txt", "older");
      const newer = await beginCopy("download", "newer");
      // The older copy finishes while the newer one is still being written to the clipboard.
      let landNewer = () => {};
      clipboardWriteMock.mockImplementationOnce(() => new Promise<void>((resolve) => { landNewer = resolve; }));
      const newerDone = call(IPC.filesFinishLocalSave, { saveId: newer.saveId, clipboardFileName: "../newer.txt" });
      await vi.waitFor(() => expect(clipboardWriteMock).toHaveBeenCalledTimes(1));
      const olderDone = expect(call(IPC.filesFinishLocalSave, { saveId: older.saveId })).rejects.toThrow(/newer copy/);
      landNewer();
      await newerDone;
      await olderDone;

      expect(copiedPaths()).toEqual([path.join(path.dirname(newer.filePath), "newer.txt")]);
      expect(fs.readdirSync(tmpDir)).toEqual([path.basename(path.dirname(newer.filePath))]);
    });

    it("leaves nothing behind when a copy is canceled or the clipboard refuses it", async () => {
      const canceled = await beginCopy("canceled.txt", "x");
      await call(IPC.filesAbortLocalSave, { saveId: canceled.saveId });

      clipboardWriteMock.mockRejectedValueOnce(new Error("busy"));
      const refused = await beginCopy("refused.txt", "x");
      await expect(call(IPC.filesFinishLocalSave, { saveId: refused.saveId })).rejects.toThrow(/refused\.txt.*clipboard/);

      expect(fs.readdirSync(tmpDir)).toEqual([]);
    });

    it("removes old copies at the next start and keeps recent ones and other folders", async () => {
      const old = new Date(Date.now() - 25 * 60 * 60 * 1000);
      for (const name of ["daex-copied-file-oldOne", "daex-copied-file-newOne", "daex-copied-file-not-ours"]) {
        fs.mkdirSync(path.join(tmpDir, name));
        fs.writeFileSync(path.join(tmpDir, name, "a.txt"), "x");
        if (!name.endsWith("newOne")) fs.utimesSync(path.join(tmpDir, name), old, old);
      }

      register();

      await vi.waitFor(() => {
        expect(fs.readdirSync(tmpDir).sort()).toEqual(["daex-copied-file-newOne", "daex-copied-file-not-ours"]);
      });
    });
  });
});
