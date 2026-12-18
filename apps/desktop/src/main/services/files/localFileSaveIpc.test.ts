import { EventEmitter } from "node:events";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { IPC } from "../../../shared/ipc";

const showSaveDialogMock = vi.fn();
const showItemInFolderMock = vi.fn();
let downloadsDir = "";

vi.mock("electron", () => ({
  app: { getPath: () => downloadsDir },
  BrowserWindow: { fromWebContents: () => null },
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

  beforeEach(() => {
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "daex-local-save-test-"));
    downloadsDir = tmpDir;
    handlers = new Map();
    trustedIds = new Set([101, 202]);
    showSaveDialogMock.mockReset();
    showItemInFolderMock.mockReset();

    registerLocalFileSaveIpc({
      ipcMain: {
        handle: (channel: string, handler: Handler) => {
          handlers.set(channel, handler);
        },
      } as never,
      isTrustedSender: (event) => trustedIds.has((event as { sender: { id: number } }).sender.id),
    });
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
});
