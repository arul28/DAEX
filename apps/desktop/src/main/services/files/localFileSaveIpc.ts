import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import type { IpcMain, IpcMainInvokeEvent } from "electron";
import { app, BrowserWindow, dialog, shell } from "electron";
import { IPC } from "../../../shared/ipc";
import { AdeExpectedError } from "../../../shared/expectedError";
import { captureProblem } from "../../../shared/sentry/capture";
import { BRAND } from "../../../shared/brand";
import type {
  FilesAbortLocalSaveArgs,
  FilesBeginLocalSaveArgs,
  FilesBeginLocalSaveResult,
  FilesFinishLocalSaveArgs,
  FilesFinishLocalSaveResult,
  FilesRevealLocalPathArgs,
  FilesWriteLocalSaveChunkArgs,
} from "../../../shared/types/files";
import { writeClipboardFile } from "../shared/electronClipboard";
import { createPrivateTempDirectory } from "../shared/trustedWindowsTools";

const MAX_CHUNK_BASE64_LENGTH = 4 * 1024 * 1024;
const MAX_ACTIVE_SAVES_PER_SENDER = 16;
const MAX_REVEALABLE_PATHS_PER_SENDER = 100;
const WINDOWS_RESERVED_NAME_RE = /^(?:CON|PRN|AUX|NUL|CONIN\$|CONOUT\$|COM[1-9¹²³]|LPT[1-9¹²³]) *(?:\.|$)/i;
const CLIPBOARD_DIR_PREFIX = "daex-copied-file-";
const CLIPBOARD_DIR_RE = /^daex-copied-file-[A-Za-z0-9]{6}$/;
/** A copied file must outlive the copy (and a restart) to be pasted, so it is removed by age. */
const CLIPBOARD_DIR_TTL_MS = 24 * 60 * 60 * 1000;
/** Keeps the whole path under Windows' 260 characters and the name under Linux's 255 bytes. */
const MAX_CLIPBOARD_NAME_BYTES = 160;

type ActiveLocalSave = {
  saveId: string;
  senderId: number;
  targetPath: string;
  tempPath: string;
  stream: fs.WriteStream;
  bytesWritten: number;
  streamError: Error | null;
  closed: boolean;
  /** Set when the file goes to the clipboard: its private folder, and its place in the order copies were asked for. */
  clipboardCopy: { dir: string; order: number } | null;
};

/**
 * Sanitize a suggested download filename for both POSIX and Windows Save As
 * dialogs. Always returns a single safe basename with no path separators.
 */
export function sanitizeLocalSaveFileName(raw: unknown, fallback = "download"): string {
  const input = typeof raw === "string" ? raw : "";
  const segments = input.split(/[\\/]+/).filter(Boolean);
  const last = segments.length > 0 ? segments[segments.length - 1]! : "";
  // eslint-disable-next-line no-control-regex
  let cleaned = last.replace(/[\x00-\x1f\x7f<>:"/\\|?*]/g, "_").trim();
  cleaned = cleaned.replace(/[. ]+$/g, "");
  if (!cleaned || cleaned === "." || cleaned === "..") {
    return fallback;
  }
  if (WINDOWS_RESERVED_NAME_RE.test(cleaned)) {
    cleaned = `_${cleaned}`;
  }
  if (cleaned.length > 200) {
    const extIdx = cleaned.lastIndexOf(".");
    const ext = extIdx > 0 && cleaned.length - extIdx <= 20 ? cleaned.slice(extIdx) : "";
    cleaned = `${cleaned.slice(0, 200 - ext.length)}${ext}`.replace(/[. ]+$/g, "");
    if (!cleaned || cleaned === "." || cleaned === "..") {
      return fallback;
    }
  }
  return cleaned;
}

function unlinkQuietly(filePath: string): Promise<void> {
  return fs.promises.unlink(filePath).catch(() => undefined);
}

/** The person never picks a copied file's name, so one that is too long is shortened, keeping its extension. */
function clipboardFileName(raw: unknown): string {
  // The round trip replaces half characters, which a file:// address cannot carry.
  const name = Buffer.from(sanitizeLocalSaveFileName(raw), "utf8").toString("utf8");
  if (Buffer.byteLength(name) <= MAX_CLIPBOARD_NAME_BYTES) return name;
  const rawExt = path.extname(name);
  const ext = Buffer.byteLength(rawExt) <= 20 ? rawExt : "";
  let room = MAX_CLIPBOARD_NAME_BYTES - Buffer.byteLength(ext);
  let stem = "";
  for (const char of name.slice(0, name.length - ext.length)) {
    room -= Buffer.byteLength(char);
    if (room < 0) break;
    stem += char;
  }
  return `${stem}${ext}`.replace(/[. ]+$/g, "") || "download";
}

async function removeClipboardDir(dir: string, onFailure?: (error: unknown) => void): Promise<void> {
  // A paste still reading the file can hold it open on Windows; the age sweep gets it later.
  await fs.promises.rm(dir, { recursive: true, force: true }).catch((error) => onFailure?.(error));
}

/** Remove copied files past their age, whichever run of the app left them, except the ones in `keep`. */
async function sweepClipboardDirs(keep: ReadonlySet<string>, onFailure: (error: unknown) => void): Promise<void> {
  const root = app.getPath("temp");
  const uid = process.getuid?.();
  for (const entry of await fs.promises.readdir(root, { withFileTypes: true })) {
    if (!entry.isDirectory() || !CLIPBOARD_DIR_RE.test(entry.name)) continue;
    const dir = path.join(root, entry.name);
    if (keep.has(dir)) continue;
    const stat = await fs.promises.lstat(dir).catch(onFailure);
    if (!stat?.isDirectory() || (uid !== undefined && stat.uid !== uid)) continue;
    if (Date.now() - stat.mtimeMs > CLIPBOARD_DIR_TTL_MS) await removeClipboardDir(dir, onFailure);
  }
}

async function closeStreamQuietly(save: ActiveLocalSave): Promise<void> {
  save.closed = true;
  if (save.stream.closed) return;
  await new Promise<void>((resolve) => {
    save.stream.once("close", () => resolve());
    if (!save.stream.destroyed) {
      save.stream.destroy();
    }
  });
}

async function discardSave(save: ActiveLocalSave): Promise<void> {
  await closeStreamQuietly(save);
  await unlinkQuietly(save.tempPath);
  if (save.clipboardCopy) await removeClipboardDir(save.clipboardCopy.dir);
}

function waitForDrain(save: ActiveLocalSave): Promise<void> {
  const { stream } = save;
  return new Promise<void>((resolve, reject) => {
    const cleanup = () => {
      stream.off("drain", onDrain);
      stream.off("error", onError);
      stream.off("close", onClose);
    };
    const onDrain = () => {
      cleanup();
      resolve();
    };
    const onError = (err: Error) => {
      cleanup();
      reject(err);
    };
    const onClose = () => {
      cleanup();
      reject(save.closed && save.clipboardCopy
        ? new AdeExpectedError("Copy canceled.", "user")
        : new Error("The download stream closed before finishing."));
    };
    stream.once("drain", onDrain);
    stream.once("error", onError);
    stream.once("close", onClose);
  });
}

/**
 * Registers trusted local-disk streaming save IPC for downloading files and
 * folder zips from any machine (local, paired remote, or DAEX Cloud) to this
 * computer via the native Save As dialog (defaulting to Downloads), or onto its
 * clipboard as a file.
 */
export function registerLocalFileSaveIpc(deps: {
  ipcMain: IpcMain;
  isTrustedSender: (event: IpcMainInvokeEvent) => boolean;
}): void {
  const { ipcMain, isTrustedSender } = deps;
  const activeSaves = new Map<string, ActiveLocalSave>();
  const revealablePathsBySender = new Map<number, Set<string>>();
  const trackedSenders = new Set<number>();
  let lastCopyOrder = 0;
  /** The copy this app last put on the clipboard. */
  let copiedFile: { dir: string; order: number } | null = null;
  let clipboardWrites: Promise<void> = Promise.resolve();

  let reportedCleanupError = false;
  const reportCleanupError = (error: unknown): void => {
    const code = (error as NodeJS.ErrnoException | null)?.code;
    if (reportedCleanupError || code === "ENOENT") return;
    reportedCleanupError = true;
    captureProblem("Could not remove expired clipboard files", {
      level: "warning", tags: { code }, fingerprint: ["clipboard-copy-cleanup"],
    });
  };
  const sweepOldCopies = (): void => {
    const keep = new Set<string>();
    if (copiedFile) keep.add(copiedFile.dir);
    for (const save of activeSaves.values()) {
      if (save.clipboardCopy) keep.add(save.clipboardCopy.dir);
    }
    void sweepClipboardDirs(keep, reportCleanupError).catch(reportCleanupError);
  };
  sweepOldCopies();

  /** A slow copy must not take the clipboard back from one the person asked for later. */
  const assertNewestCopy = (save: ActiveLocalSave): void => {
    if (save.clipboardCopy && copiedFile && save.clipboardCopy.order < copiedFile.order) {
      throw new AdeExpectedError("A newer copy is already on the clipboard, so this one was dropped.", "user");
    }
  };

  /** One write at a time, so the order check still holds when the write lands. */
  const putOnClipboard = (save: ActiveLocalSave): Promise<void> => {
    const write = clipboardWrites.then(async () => {
      assertNewestCopy(save);
      try {
        await writeClipboardFile(save.targetPath);
      } catch (cause) {
        throw new Error(`Could not put "${path.basename(save.targetPath)}" on the clipboard. Try again.`, { cause });
      }
      copiedFile = save.clipboardCopy;
    });
    clipboardWrites = write.catch(() => undefined);
    return write;
  };

  const cleanupSender = (senderId: number): void => {
    trackedSenders.delete(senderId);
    revealablePathsBySender.delete(senderId);
    for (const [saveId, save] of activeSaves) {
      if (save.senderId !== senderId) continue;
      activeSaves.delete(saveId);
      void discardSave(save);
    }
  };

  const trackSender = (event: IpcMainInvokeEvent): void => {
    const senderId = event.sender.id;
    if (trackedSenders.has(senderId)) return;
    trackedSenders.add(senderId);
    event.sender.once("destroyed", () => cleanupSender(senderId));
  };

  const rememberRevealablePath = (senderId: number, filePath: string): void => {
    let paths = revealablePathsBySender.get(senderId);
    if (!paths) {
      paths = new Set<string>();
      revealablePathsBySender.set(senderId, paths);
    }
    paths.delete(filePath);
    paths.add(filePath);
    while (paths.size > MAX_REVEALABLE_PATHS_PER_SENDER) {
      const oldest = paths.values().next().value;
      if (typeof oldest === "string") paths.delete(oldest);
      else break;
    }
  };

  const assertTrusted = (event: IpcMainInvokeEvent): void => {
    if (!isTrustedSender(event)) {
      throw new Error(`Downloading files is only available to the ${BRAND.NAME} window.`);
    }
  };

  const getOwnedSave = (event: IpcMainInvokeEvent, saveId: unknown): ActiveLocalSave => {
    if (typeof saveId !== "string" || !saveId) {
      throw new Error("Missing download session identifier.");
    }
    const save = activeSaves.get(saveId);
    if (!save || save.senderId !== event.sender.id) {
      throw new Error("That download session is no longer active.");
    }
    return save;
  };

  ipcMain.handle(
    IPC.filesBeginLocalSave,
    async (event, arg: FilesBeginLocalSaveArgs): Promise<FilesBeginLocalSaveResult> => {
      assertTrusted(event);
      const senderId = event.sender.id;
      let activeForSender = 0;
      for (const save of activeSaves.values()) {
        if (save.senderId === senderId) activeForSender += 1;
      }
      if (activeForSender >= MAX_ACTIVE_SAVES_PER_SENDER) {
        throw new Error("Too many downloads are already in progress. Wait for one to finish and try again.");
      }

      let targetPath: string;
      let clipboardCopy: ActiveLocalSave["clipboardCopy"] = null;
      if (arg?.clipboard === true) {
        // Numbered before anything is awaited, so the order is the order of the requests.
        const order = ++lastCopyOrder;
        sweepOldCopies();
        const dir = await createPrivateTempDirectory(path.join(app.getPath("temp"), CLIPBOARD_DIR_PREFIX));
        clipboardCopy = { dir, order };
        targetPath = path.join(dir, clipboardFileName(arg.defaultFileName));
      } else {
        const fileName = sanitizeLocalSaveFileName(arg?.defaultFileName);
        const title = typeof arg?.title === "string" && arg.title.trim() ? arg.title.trim() : "Save file";
        const downloadsDir = app.getPath("downloads");
        const defaultPath = path.join(downloadsDir, fileName);
        const win = BrowserWindow.fromWebContents(event.sender) ?? undefined;
        const options = { title, defaultPath };
        const choice = win ? await dialog.showSaveDialog(win, options) : await dialog.showSaveDialog(options);
        if (choice.canceled || !choice.filePath || event.sender.isDestroyed?.()) {
          return { canceled: true };
        }
        targetPath = choice.filePath;
      }

      const targetDir = path.dirname(targetPath);
      await fs.promises.mkdir(targetDir, { recursive: true });
      const saveId = crypto.randomUUID();
      const tempPath = path.join(targetDir, `.daex-save-${saveId}.tmp`);
      const stream = fs.createWriteStream(tempPath, { flags: "wx" });
      const record: ActiveLocalSave = {
        saveId,
        senderId,
        targetPath,
        tempPath,
        stream,
        bytesWritten: 0,
        streamError: null,
        closed: false,
        clipboardCopy,
      };
      stream.on("error", (err) => {
        record.streamError = err instanceof Error ? err : new Error(String(err));
      });
      await new Promise<void>((resolve, reject) => {
        const onOpen = () => {
          stream.off("error", onOpenError);
          resolve();
        };
        const onOpenError = (err: Error) => {
          stream.off("open", onOpen);
          reject(err);
        };
        stream.once("open", onOpen);
        stream.once("error", onOpenError);
      }).catch(async (err) => {
        await discardSave(record);
        throw err;
      });

      if (event.sender.isDestroyed?.()) {
        await discardSave(record);
        return { canceled: true };
      }

      trackSender(event);
      activeSaves.set(saveId, record);
      return { canceled: false, saveId, filePath: targetPath };
    },
  );

  ipcMain.handle(
    IPC.filesWriteLocalSaveChunk,
    async (event, arg: FilesWriteLocalSaveChunkArgs): Promise<void> => {
      assertTrusted(event);
      const save = getOwnedSave(event, arg?.saveId);
      if (save.closed) throw new Error("This download has already ended.");
      if (save.streamError) throw save.streamError;
      assertNewestCopy(save);
      const chunkBase64 = typeof arg?.chunkBase64 === "string" ? arg.chunkBase64 : "";
      if (chunkBase64.length > MAX_CHUNK_BASE64_LENGTH) {
        throw new Error("Download chunk exceeded the safety limit.");
      }
      if (!chunkBase64.length) return;
      const buf = Buffer.from(chunkBase64, "base64");
      if (!buf.length) return;
      save.bytesWritten += buf.length;
      if (!save.stream.write(buf)) {
        await waitForDrain(save);
      }
      if (save.streamError) throw save.streamError;
    },
  );

  ipcMain.handle(
    IPC.filesFinishLocalSave,
    async (event, arg: FilesFinishLocalSaveArgs): Promise<FilesFinishLocalSaveResult> => {
      assertTrusted(event);
      const save = getOwnedSave(event, arg?.saveId);
      activeSaves.delete(save.saveId);
      if (save.closed) {
        await discardSave(save);
        throw new Error("This download has already ended.");
      }
      if (save.streamError) {
        await discardSave(save);
        throw save.streamError;
      }

      try {
        if (!save.stream.closed) {
          await new Promise<void>((resolve, reject) => {
            // Wait for "close" (not just "finish") so Windows releases the file
            // handle completely before the atomic rename runs.
            const onClose = () => {
              save.stream.off("error", onError);
              save.closed = true;
              resolve();
            };
            const onError = (err: Error) => {
              save.stream.off("close", onClose);
              reject(err);
            };
            save.stream.once("close", onClose);
            save.stream.once("error", onError);
            save.stream.end();
          });
        } else {
          save.closed = true;
        }
        if (save.clipboardCopy && arg.clipboardFileName) {
          save.targetPath = path.join(save.clipboardCopy.dir, clipboardFileName(arg.clipboardFileName));
        }
        await fs.promises.rename(save.tempPath, save.targetPath);
        if (save.clipboardCopy) await putOnClipboard(save);
      } catch (err) {
        await discardSave(save);
        const code = (err as NodeJS.ErrnoException | null)?.code;
        if (!save.clipboardCopy && (code === "EPERM" || code === "EBUSY" || code === "EACCES")) {
          const name = path.basename(save.targetPath);
          throw new Error(`Could not overwrite "${name}" because it is open in another app or write-protected.`);
        }
        throw err;
      }

      // A copied file is temporary, so it is not one to show in its folder.
      if (!save.clipboardCopy) rememberRevealablePath(save.senderId, save.targetPath);
      return { path: save.targetPath, bytesWritten: save.bytesWritten };
    },
  );

  ipcMain.handle(
    IPC.filesAbortLocalSave,
    async (event, arg: FilesAbortLocalSaveArgs): Promise<void> => {
      assertTrusted(event);
      if (typeof arg?.saveId !== "string" || !arg.saveId) return;
      const save = activeSaves.get(arg.saveId);
      if (!save || save.senderId !== event.sender.id) return;
      activeSaves.delete(save.saveId);
      await discardSave(save);
    },
  );

  ipcMain.handle(
    IPC.filesRevealLocalPath,
    async (event, arg: FilesRevealLocalPathArgs): Promise<void> => {
      assertTrusted(event);
      const targetPath = typeof arg?.path === "string" ? arg.path : "";
      const allowed = revealablePathsBySender.get(event.sender.id);
      if (!targetPath || !allowed?.has(targetPath)) {
        throw new Error("Only files saved in this session can be revealed here.");
      }
      shell.showItemInFolder(targetPath);
    },
  );
}
