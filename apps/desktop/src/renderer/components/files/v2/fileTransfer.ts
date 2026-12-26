import type { FileTreeNode, OpenProjectBinding } from "../../../../shared/types";
import { isAccountAnsweredPin } from "../../../../shared/adeCloud/binding";
import { BRAND } from "../../../../shared/brand";
import { formatBytes } from "../../../../shared/formatting";
import { isAdeAvailable } from "../../../lib/adeAvailability";
import { base64ToBytes, bytesToBase64 } from "../../../lib/base64";
import { sameBindingKey } from "../../../lib/pathUtils";
import { plainErrorText } from "../../../lib/plainError";
import { revealLabel } from "../../../lib/platform";
import { dismissToast, showToast, updateToast } from "../../app/toast/toastStore";
import type { PinnedFilesApi } from "./pinnedFilesApi";

/** Matches fileService's max range length (`512 KB`). */
const TRANSFER_CHUNK_BYTES = 512 * 1024;
/** Stay well under localFileSaveIpc's 4 MiB base64 ceiling (~2.67 MiB base64 per 2 MiB raw). */
const MAX_IPC_RAW_CHUNK_BYTES = 2 * 1024 * 1024;
/** Matches fileService's `CHUNKED_WRITE_MAX_BYTES` (`64 MB`). */
export const MAX_CROSS_MACHINE_COPY_FILE_BYTES = 64 * 1024 * 1024;
/** Web browser in-memory download ceiling to avoid tab OOM. */
const WEB_MAX_DOWNLOAD_BYTES = 250 * 1024 * 1024;
/** Folder download safety ceilings. */
const MAX_FOLDER_TRANSFER_FILES = 3_000;
const MAX_FOLDER_TRANSFER_DEPTH = 32;
const MAX_FOLDER_ZIP_DESKTOP_BYTES = 512 * 1024 * 1024;
const MAX_FOLDER_ZIP_WEB_BYTES = 200 * 1024 * 1024;
const TREE_PAGE_LIMIT = 2_000;
const ALREADY_COMPRESSED_EXT = /\.(?:zip|gz|tgz|bz2|xz|7z|rar|png|jpe?g|gif|webp|avif|heic|mp4|mov|webm|mkv|mp3|aac|ogg|flac|pdf|docx|xlsx|pptx|jar|apk|ipa|woff2?)$/i;

export type FileTransferProgress = {
  /** Actual root, including any suffix chosen by Keep both. */
  destinationPath?: string;
  filesDone: number;
  totalFiles: number;
  bytesTransferred: number;
  totalBytes: number | null;
  currentPath?: string;
};

export type DownloadResult =
  | { canceled: true }
  | { canceled: false; fileName: string; savedPath: string | null; bytesWritten: number };

export type TransferEndpoint = {
  files: PinnedFilesApi;
  workspaceId: string;
  path: string;
};

export type CopyConflictMode = "ask" | "overwrite" | "rename";

export type CopyBetweenWorkspacesResult =
  | { status: "conflict"; existingPath: string }
  | { status: "copied"; destinationPath: string; filesCopied: number; bytesCopied: number };

type NativeLocalSaveApi = {
  beginLocalSave: NonNullable<Window["ade"]["files"]["beginLocalSave"]>;
  writeLocalSaveChunk: NonNullable<Window["ade"]["files"]["writeLocalSaveChunk"]>;
  finishLocalSave: NonNullable<Window["ade"]["files"]["finishLocalSave"]>;
  abortLocalSave: NonNullable<Window["ade"]["files"]["abortLocalSave"]>;
};

type DownloadSink = {
  readonly isNative: boolean;
  write: (bytes: Uint8Array) => Promise<void>;
  finish: (clipboardFileName?: string) => Promise<Extract<DownloadResult, { canceled: false }>>;
  abort: () => Promise<void>;
};

function normalizeRelativeTransferPath(rawPath: string): string {
  return rawPath
    .replace(/\\/g, "/")
    .replace(/^\/+/, "")
    .replace(/\/+$/, "")
    .replace(/\/{2,}/g, "/");
}

function isSafeSingleSegment(name: string): boolean {
  return Boolean(name) && name !== "." && name !== ".." && name !== ".git" && !name.includes("/") && !name.includes("\\") && !name.includes("\0");
}

function assertSafeRelativeTransferPath(rawPath: string): string {
  const normalized = normalizeRelativeTransferPath(rawPath);
  if (!normalized) {
    throw new Error("Enter a destination path.");
  }
  const segments = normalized.split("/");
  for (const segment of segments) {
    if (!isSafeSingleSegment(segment)) {
      throw new Error(`"${rawPath}" is not a valid destination path.`);
    }
  }
  return normalized;
}

export function basenameOfPath(filePath: string, fallback = "download"): string {
  const normalized = normalizeRelativeTransferPath(filePath);
  const last = normalized.split("/").filter(Boolean).pop();
  return last && last.trim() ? last : fallback;
}

export function formatTransferSourceLabel(
  pin: OpenProjectBinding | null | undefined,
  workspaceName?: string | null,
): string | undefined {
  const machine = pin?.kind === "remote" ? pin.runtimeName : null;
  const label = [machine, workspaceName ?? null].filter(Boolean).join(" · ");
  return label || undefined;
}

function splitNameAndExtension(fileName: string, isDirectory: boolean): { stem: string; ext: string } {
  if (isDirectory) return { stem: fileName, ext: "" };
  const dot = fileName.lastIndexOf(".");
  if (dot <= 0) return { stem: fileName, ext: "" };
  return { stem: fileName.slice(0, dot), ext: fileName.slice(dot) };
}

function numberedDuplicatePath(relPath: string, index: number, isDirectory: boolean): string {
  const normalized = normalizeRelativeTransferPath(relPath);
  const slash = normalized.lastIndexOf("/");
  const dir = slash >= 0 ? normalized.slice(0, slash) : "";
  const base = slash >= 0 ? normalized.slice(slash + 1) : normalized;
  const { stem, ext } = splitNameAndExtension(base, isDirectory);
  const candidateName = `${stem} (${index})${ext}`;
  return dir ? `${dir}/${candidateName}` : candidateName;
}

function isAbortError(error: unknown): boolean {
  return error instanceof DOMException && error.name === "AbortError";
}

function throwIfAborted(signal?: AbortSignal): void {
  if (signal?.aborted) {
    throw new DOMException("Transfer canceled.", "AbortError");
  }
}

function isNotFoundError(error: unknown): boolean {
  const text = error instanceof Error ? error.message : String(error ?? "");
  return /ENOENT|does not exist|no such file|not found|404/i.test(text);
}

function getNativeLocalSaveApi(): NativeLocalSaveApi | null {
  const api = typeof window !== "undefined" ? window.ade?.files : undefined;
  // Use `isAdeAvailable` because the web client wraps missing desktop methods in
  // callable stubs that throw when invoked; plain `typeof === "function"` passes.
  if (
    isAdeAvailable(api?.beginLocalSave)
    && isAdeAvailable(api?.writeLocalSaveChunk)
    && isAdeAvailable(api?.finishLocalSave)
    && isAdeAvailable(api?.abortLocalSave)
  ) {
    return {
      beginLocalSave: api.beginLocalSave,
      writeLocalSaveChunk: api.writeLocalSaveChunk,
      finishLocalSave: api.finishLocalSave,
      abortLocalSave: api.abortLocalSave,
    };
  }
  return null;
}

function triggerBrowserBlobDownload(parts: BlobPart[], fileName: string, mimeType = "application/octet-stream"): number {
  const blob = new Blob(parts, { type: mimeType });
  const url = URL.createObjectURL(blob);
  const anchor = document.createElement("a");
  anchor.href = url;
  anchor.download = fileName;
  anchor.rel = "noopener";
  document.body.appendChild(anchor);
  anchor.click();
  anchor.remove();
  window.setTimeout(() => URL.revokeObjectURL(url), 60_000);
  return blob.size;
}

async function openDownloadSink(args: {
  defaultFileName: string;
  dialogTitle: string;
  mimeType?: string;
  clipboard?: boolean;
  signal?: AbortSignal;
}): Promise<DownloadSink | null> {
  const native = getNativeLocalSaveApi();
  if (native) {
    const begun = await native.beginLocalSave({
      defaultFileName: args.defaultFileName,
      title: args.dialogTitle,
      ...(args.clipboard ? { clipboard: true } : {}),
    });
    if (begun.canceled) return null;
    let settled = false;
    return {
      isNative: true,
      write: async (bytes) => {
        for (let offset = 0; offset < bytes.byteLength; offset += MAX_IPC_RAW_CHUNK_BYTES) {
          throwIfAborted(args.signal);
          const slice = bytes.subarray(offset, Math.min(offset + MAX_IPC_RAW_CHUNK_BYTES, bytes.byteLength));
          await native.writeLocalSaveChunk({
            saveId: begun.saveId,
            chunkBase64: bytesToBase64(slice),
          });
        }
      },
      finish: async (clipboardFileName) => {
        settled = true;
        const result = await native.finishLocalSave({
          saveId: begun.saveId,
          ...(args.clipboard && clipboardFileName ? { clipboardFileName } : {}),
        });
        return {
          canceled: false,
          fileName: basenameOfPath(result.path, args.defaultFileName),
          savedPath: result.path,
          bytesWritten: result.bytesWritten,
        };
      },
      abort: async () => {
        if (settled) return;
        settled = true;
        await native.abortLocalSave({ saveId: begun.saveId }).catch(() => undefined);
      },
    };
  }

  if (args.clipboard) throw new Error("Copy file is available in the desktop app.");
  const parts: Uint8Array<ArrayBuffer>[] = [];
  return {
    isNative: false,
    write: async (bytes) => {
      if (bytes.byteLength === 0) return;
      const copy = new Uint8Array(new ArrayBuffer(bytes.byteLength));
      copy.set(bytes);
      parts.push(copy);
    },
    finish: async () => {
      const bytesWritten = triggerBrowserBlobDownload(parts, args.defaultFileName, args.mimeType);
      return {
        canceled: false,
        fileName: args.defaultFileName,
        savedPath: null,
        bytesWritten,
      };
    },
    abort: async () => {
      parts.length = 0;
    },
  };
}

export function canCopyFile(): boolean {
  return getNativeLocalSaveApi() !== null;
}

export type CopyFileSource =
  | (TransferEndpoint & { isDirectory?: boolean; fileName?: string })
  | { bytes: Uint8Array; fileName: string }
  | { stream: ReadableStream<Uint8Array>; fileName: string; totalSize?: number };

// Resolve paths *after* taking ownership. Otherwise an old, slow remote lookup
// could overwrite the file the person picked next.
let pendingCopy: AbortController | undefined;

export async function runFileCopy(source: CopyFileSource | ((signal: AbortSignal) => Promise<CopyFileSource | null>)): Promise<void> {
  pendingCopy?.abort();
  const controller = new AbortController();
  pendingCopy = controller;
  const { signal } = controller;
  const id = showToast({
    title: "Preparing file…",
    durationMs: 0,
    actions: [{ label: "Cancel", onClick: () => controller.abort() }],
  });
  let sink: DownloadSink | null = null;
  let reader: ReadableStreamDefaultReader<Uint8Array> | undefined;
  const cancelRead = () => { void reader?.cancel().catch(() => undefined); };
  const onAbort = () => {
    dismissToast(id);
    cancelRead();
    void sink?.abort();
  };
  signal.addEventListener("abort", onAbort);
  try {
    // Main orders copies across windows. Reserve the slot before a slow
    // lookup, then supply the resolved name only when publishing the file.
    const target = await openDownloadSink({ defaultFileName: "download", dialogTitle: "Copy file", clipboard: true, signal });
    if (!target) return;
    sink = target;
    throwIfAborted(signal);
    const file = typeof source === "function" ? await source(signal) : source;
    if (!file) return;
    if ("stream" in file) reader = file.stream.getReader();
    throwIfAborted(signal);
    if ("files" in file && file.isDirectory) throw new Error("Choose a file, or use Download as zip for a folder.");
    const name = basenameOfPath(file.fileName || ("files" in file ? file.path : "download"));
    updateToast(id, { title: `Copying ${name}…`, replayMask: { title: true } });
    let written = 0;
    let lastProgress = 0;
    const write = async (bytes: Uint8Array, total?: number) => {
      await target.write(bytes);
      written += bytes.byteLength;
      if (Date.now() - lastProgress >= 150) {
        lastProgress = Date.now();
        updateToast(id, { message: total ? `${formatBytes(written)} of ${formatBytes(total)}` : formatBytes(written) });
      }
    };
    if ("files" in file) {
      await forEachFileChunk(file.files, file.workspaceId, file.path, write, { signal });
    } else if ("bytes" in file) {
      await write(file.bytes, file.bytes.byteLength);
    } else if (reader) {
      for (;;) {
        const chunk = await reader.read();
        if (chunk.done) break;
        await write(chunk.value, file.totalSize);
      }
      if (file.totalSize != null && written !== file.totalSize) throw new Error("The file changed or ended early during transfer.");
    }
    throwIfAborted(signal);
    updateToast(id, { actions: [], title: "Finishing copy…" });
    await target.finish(name);
    sink = null;
    if (!signal.aborted) showToast({ tone: "success", title: `Copied ${name}`, message: "Ready to paste.", replayMask: { title: true } });
  } catch (error) {
    if (!signal.aborted && !isAbortError(error)) {
      showToast({ tone: "error", title: "Could not copy file", message: plainErrorText(error, "Try downloading the file instead.") });
    }
  } finally {
    signal.removeEventListener("abort", onAbort);
    cancelRead();
    reader?.releaseLock();
    dismissToast(id);
    if (pendingCopy === controller) pendingCopy = undefined;
    await sink?.abort();
  }
}

/**
 * Save already-held raw bytes (e.g., locally staged chat attachments) through
 * the same native Save As dialog on Desktop or browser download on Web.
 */
export async function downloadRawBytes(args: {
  bytes: Uint8Array;
  fileName: string;
  mimeType?: string;
  title?: string;
}): Promise<DownloadResult> {
  const fileName = basenameOfPath(args.fileName);
  const sink = await openDownloadSink({
    defaultFileName: fileName,
    dialogTitle: args.title ?? "Download file",
    mimeType: args.mimeType,
  });
  if (!sink) return { canceled: true };
  try {
    await sink.write(args.bytes);
    return await sink.finish();
  } catch (error) {
    await sink.abort();
    throw error;
  }
}

/**
 * Stream a file's raw bytes chunk by chunk from `files.readFileRange`.
 * Handles both base64 and utf-8 pages safely, guards against non-advancing offsets,
 * and invokes `onChunk` with exact `Uint8Array` slices.
 */
async function forEachFileChunk(
  files: PinnedFilesApi,
  workspaceId: string,
  path: string,
  onChunk: (bytes: Uint8Array, totalSize: number) => Promise<void> | void,
  opts: {
    signal?: AbortSignal;
    maxBytes?: number;
    maxBytesMessage?: (totalSize: number) => string;
  } = {},
): Promise<{ totalBytes: number }> {
  let offset: number | null = 0;
  let totalWritten = 0;
  let guard = 0;
  let sawAnyPage = false;
  let expectedTotalSize: number | null = null;

  while (offset != null) {
    throwIfAborted(opts.signal);
    const page = await files.readFileRange({
      workspaceId,
      path,
      offset,
      length: TRANSFER_CHUNK_BYTES,
      raw: true,
    });
    throwIfAborted(opts.signal);
    sawAnyPage = true;

    const declaredTotal = typeof page.totalSize === "number" && Number.isFinite(page.totalSize) && page.totalSize >= 0
      ? page.totalSize
      : null;
    if (declaredTotal != null) {
      if (expectedTotalSize == null) {
        expectedTotalSize = declaredTotal;
      } else if (declaredTotal !== expectedTotalSize) {
        throw new Error("The file changed while it was being transferred. Please try again.");
      }
      if (opts.maxBytes != null && declaredTotal > opts.maxBytes) {
        throw new Error(
          opts.maxBytesMessage
            ? opts.maxBytesMessage(declaredTotal)
            : `File is too large (${formatBytes(declaredTotal)}; limit is ${formatBytes(opts.maxBytes)}).`,
        );
      }
    }

    if (page.content) {
      const bytes = page.encoding === "base64"
        ? base64ToBytes(page.content)
        : new TextEncoder().encode(page.content);
      if (opts.maxBytes != null && totalWritten + bytes.byteLength > opts.maxBytes) {
        throw new Error(
          opts.maxBytesMessage
            ? opts.maxBytesMessage(totalWritten + bytes.byteLength)
            : `File exceeded the ${formatBytes(opts.maxBytes)} limit.`,
        );
      }
      if (bytes.byteLength > 0) {
        await onChunk(bytes, declaredTotal ?? 0);
        throwIfAborted(opts.signal);
        totalWritten += bytes.byteLength;
      }
    }

    const next = page.nextOffset;
    if (next == null || page.eof) break;
    if (next <= offset) {
      throw new Error("The file stream stopped advancing before reaching the end of the file.");
    }
    offset = next;
    if (++guard > 100_000) {
      throw new Error("The file stream exceeded the chunk safety limit.");
    }
  }

  if (!sawAnyPage) {
    throw new Error("Could not read any data from the file.");
  }
  if (expectedTotalSize != null && totalWritten !== expectedTotalSize) {
    throw new Error("The file changed or ended early during transfer. Please try again.");
  }
  return { totalBytes: totalWritten };
}

/**
 * Download a single file from any workspace (local, paired remote, or DAEX Cloud)
 * to the user's current computer.
 */
export async function downloadWorkspaceFile(args: {
  files: PinnedFilesApi;
  workspaceId: string;
  path: string;
  fileName?: string;
  signal?: AbortSignal;
}): Promise<DownloadResult> {
  const { files, workspaceId, path, signal } = args;
  const fileName = basenameOfPath(args.fileName?.trim() || path);
  const sink = await openDownloadSink({
    defaultFileName: fileName,
    dialogTitle: "Download file",
  });
  if (!sink) return { canceled: true };

  try {
    await forEachFileChunk(
      files,
      workspaceId,
      path,
      async (bytes) => {
        await sink.write(bytes);
      },
      {
        signal,
        ...(sink.isNative
          ? {}
          : {
              maxBytes: WEB_MAX_DOWNLOAD_BYTES,
              maxBytesMessage: (size: number) =>
                `"${fileName}" is ${formatBytes(size)}, which exceeds the ${formatBytes(WEB_MAX_DOWNLOAD_BYTES)} browser download limit. Download it from the ${BRAND.NAME} desktop app instead.`,
            }),
      },
    );
    throwIfAborted(signal);
    return await sink.finish();
  } catch (error) {
    await sink.abort();
    if (isAbortError(error)) return { canceled: true };
    throw error;
  }
}

type WalkedFolder = {
  files: Array<{ sourcePath: string; relativePath: string }>;
  emptyDirs: string[];
};

const MAX_FOLDER_TRANSFER_ENTRIES = MAX_FOLDER_TRANSFER_FILES * 2;
const GITHUB_CONTENTS_DIR_CAP = 1000;

async function listAllChildrenInFolder(
  files: PinnedFilesApi,
  workspaceId: string,
  parentPath: string,
  signal?: AbortSignal,
  budget?: { remaining: number },
): Promise<FileTreeNode[]> {
  const all: FileTreeNode[] = [];
  let offset = 0;
  let guard = 0;
  while (true) {
    throwIfAborted(signal);
    const page = await files.listTreeChildren({
      workspaceId,
      parentPath,
      offset,
      limit: TREE_PAGE_LIMIT,
      includeIgnored: true,
    });
    throwIfAborted(signal);
    all.push(...page.children);
    if (budget) {
      budget.remaining -= page.children.length;
      if (budget.remaining < 0) {
        throw new Error(`This folder has too many entries (over ${MAX_FOLDER_TRANSFER_ENTRIES.toLocaleString()}). Zip or archive it on that computer first.`);
      }
    }
    if (page.nextOffset == null) break;
    if (page.nextOffset <= offset) {
      throw new Error("The folder listing stopped advancing before reaching the end of the directory.");
    }
    offset = page.nextOffset;
    if (++guard > 200) {
      throw new Error("This folder has too many entries to list completely. Zip or archive it on that computer first.");
    }
  }
  // GitHub's Contents API silently truncates directories at 1,000 entries for sleeping cloud lanes.
  if (isAccountAnsweredPin(files.pin) && all.length >= GITHUB_CONTENTS_DIR_CAP) {
    throw new Error(
      `This folder has ${GITHUB_CONTENTS_DIR_CAP.toLocaleString()} or more items, which exceeds what can be read while the ${BRAND.CLOUD_NAME} computer is asleep. Wake the lane's computer to transfer the full folder.`,
    );
  }
  return all;
}

async function walkWorkspaceFolder(
  files: PinnedFilesApi,
  workspaceId: string,
  folderPath: string,
  signal?: AbortSignal,
): Promise<WalkedFolder> {
  const collectedFiles: Array<{ sourcePath: string; relativePath: string }> = [];
  const emptyDirs: string[] = [];
  const visited = new Set<string>();
  const budget = { remaining: MAX_FOLDER_TRANSFER_ENTRIES };

  const visit = async (currentPath: string, relPrefix: string, depth: number): Promise<void> => {
    if (depth > MAX_FOLDER_TRANSFER_DEPTH) {
      throw new Error(`Folder nesting exceeds ${MAX_FOLDER_TRANSFER_DEPTH} levels.`);
    }
    if (visited.has(currentPath)) return;
    visited.add(currentPath);

    const children = await listAllChildrenInFolder(files, workspaceId, currentPath, signal, budget);
    let keptChildCount = 0;
    for (const child of children) {
      throwIfAborted(signal);
      if (child.name === ".git") continue;
      // A backslash can be part of a POSIX name, but both the destination
      // path parser and ZIP consumers can interpret it as a separator.
      if (!isSafeSingleSegment(child.name)) {
        throw new Error(`Cannot transfer "${child.path}". Rename this entry on the source computer and try again.`);
      }
      const childSourcePath = child.path;
      const childRel = relPrefix ? `${relPrefix}/${child.name}` : child.name;
      keptChildCount += 1;

      if (child.type === "directory") {
        await visit(childSourcePath, childRel, depth + 1);
      } else {
        if (collectedFiles.length >= MAX_FOLDER_TRANSFER_FILES) {
          throw new Error(`This folder has more than ${MAX_FOLDER_TRANSFER_FILES.toLocaleString()} files. Zip or archive it on that computer first.`);
        }
        collectedFiles.push({ sourcePath: childSourcePath, relativePath: childRel });
      }
    }
    if (keptChildCount === 0 && relPrefix) {
      emptyDirs.push(relPrefix);
    }
  };

  await visit(folderPath, "", 0);
  return { files: collectedFiles, emptyDirs };
}

/**
 * Download an entire folder from any workspace as a streaming `.zip` archive.
 * Uses `fflate.Zip` (loaded lazily) so Desktop streams straight to disk without
 * holding the entire archive in memory.
 */
export async function downloadWorkspaceFolderZip(args: {
  files: PinnedFilesApi;
  workspaceId: string;
  folderPath: string;
  folderName?: string;
  signal?: AbortSignal;
}): Promise<DownloadResult> {
  const { files, workspaceId, folderPath, signal } = args;
  const safeFolderName = basenameOfPath(args.folderName?.trim() || folderPath, "folder");
  const zipFileName = safeFolderName.toLowerCase().endsWith(".zip") ? safeFolderName : `${safeFolderName}.zip`;
  const sink = await openDownloadSink({
    defaultFileName: zipFileName,
    dialogTitle: "Download folder as zip",
    mimeType: "application/zip",
  });
  if (!sink) return { canceled: true };

  const maxTotalBytes = sink.isNative ? MAX_FOLDER_ZIP_DESKTOP_BYTES : MAX_FOLDER_ZIP_WEB_BYTES;
  let writeQueue: Promise<void> = Promise.resolve();
  let streamWriteError: unknown = null;

  try {
    const [{ Zip, ZipDeflate, ZipPassThrough }, walked] = await Promise.all([
      import("fflate"),
      walkWorkspaceFolder(files, workspaceId, folderPath, signal),
    ]);
    throwIfAborted(signal);

    let resolveZipDone!: () => void;
    let rejectZipDone!: (err: unknown) => void;
    const zipDone = new Promise<void>((resolve, reject) => {
      resolveZipDone = resolve;
      rejectZipDone = reject;
    });

    const zip = new Zip((err, data, final) => {
      if (err) {
        streamWriteError = err;
        rejectZipDone(err);
        return;
      }
      if (data && data.byteLength > 0 && !streamWriteError && !signal?.aborted) {
        const copy = new Uint8Array(data.byteLength);
        copy.set(data);
        writeQueue = writeQueue
          .then(async () => {
            if (streamWriteError || signal?.aborted) return;
            await sink.write(copy);
          })
          .catch((writeErr) => {
            if (!streamWriteError) streamWriteError = writeErr;
          });
      }
      if (final) {
        resolveZipDone();
      }
    });

    for (const dirRel of walked.emptyDirs) {
      const dirEntry = new ZipPassThrough(`${safeFolderName}/${dirRel}/`);
      zip.add(dirEntry);
      dirEntry.push(new Uint8Array(0), true);
    }

    let bytesReadTotal = 0;
    for (const entry of walked.files) {
      throwIfAborted(signal);
      if (streamWriteError) throw streamWriteError;

      const archivePath = `${safeFolderName}/${entry.relativePath}`;
      const streamEntry = ALREADY_COMPRESSED_EXT.test(entry.relativePath)
        ? new ZipPassThrough(archivePath)
        : new ZipDeflate(archivePath, { level: 1 });
      zip.add(streamEntry);

      await forEachFileChunk(
        files,
        workspaceId,
        entry.sourcePath,
        async (bytes) => {
          bytesReadTotal += bytes.byteLength;
          if (bytesReadTotal > maxTotalBytes) {
            throw new Error(`This folder exceeds the ${formatBytes(maxTotalBytes)} zip download limit.`);
          }
          streamEntry.push(bytes, false);
          await writeQueue;
          if (streamWriteError) throw streamWriteError;
        },
        { signal },
      );

      streamEntry.push(new Uint8Array(0), true);
    }

    zip.end();
    await zipDone;
    await writeQueue;
    if (streamWriteError) throw streamWriteError;
    throwIfAborted(signal);

    return await sink.finish();
  } catch (error) {
    // Drain any in-flight IPC write chunk before aborting the staged save handle.
    await writeQueue.catch(() => undefined);
    await sink.abort();
    if (isAbortError(error)) return { canceled: true };
    throw error;
  }
}

async function destinationPathExists(
  files: PinnedFilesApi,
  workspaceId: string,
  relPath: string,
  isDirectory: boolean,
  signal?: AbortSignal,
): Promise<boolean> {
  throwIfAborted(signal);
  const normalized = normalizeRelativeTransferPath(relPath);
  if (!isDirectory) {
    try {
      // Read 1 byte instead of pulling the entire file body across the wire.
      await files.readFileRange({ workspaceId, path: normalized, offset: 0, length: 1 });
      return true;
    } catch (error) {
      if (isNotFoundError(error)) return false;
      throw error;
    }
  }
  const slash = normalized.lastIndexOf("/");
  const parentPath = slash >= 0 ? normalized.slice(0, slash) : "";
  const name = slash >= 0 ? normalized.slice(slash + 1) : normalized;
  try {
    const children = await listAllChildrenInFolder(files, workspaceId, parentPath, signal);
    if (children.some((child) => child.name === name)) return true;
  } catch (error) {
    if (isNotFoundError(error)) return false;
    throw error;
  }
  // No exact name, but the disk may still open this path as another spelling
  // (`Reports` for `reports`). Only that computer knows, so ask it.
  throwIfAborted(signal);
  try {
    await files.listTreeChildren({ workspaceId, parentPath: normalized, offset: 0, limit: 1, includeIgnored: true });
    return true;
  } catch (error) {
    // The parent listed fine, so this means the path itself is a file.
    if (/ENOTDIR|not a directory/i.test(error instanceof Error ? error.message : String(error))) return true;
    if (isNotFoundError(error)) return false;
    throw error;
  }
}

async function resolveNonCollidingPath(
  files: PinnedFilesApi,
  workspaceId: string,
  relPath: string,
  isDirectory: boolean,
  signal?: AbortSignal,
): Promise<string> {
  for (let index = 2; index <= 50; index += 1) {
    const candidate = numberedDuplicatePath(relPath, index, isDirectory);
    if (!(await destinationPathExists(files, workspaceId, candidate, isDirectory, signal))) {
      return candidate;
    }
  }
  const stamp = Date.now().toString(36);
  const { stem, ext } = splitNameAndExtension(basenameOfPath(relPath), isDirectory);
  const slash = relPath.lastIndexOf("/");
  const dir = slash >= 0 ? relPath.slice(0, slash) : "";
  const fallback = `${stem}-${stamp}${ext}`;
  return dir ? `${dir}/${fallback}` : fallback;
}

function stagingPathBeside(destPath: string): string {
  const normalized = normalizeRelativeTransferPath(destPath);
  const slash = normalized.lastIndexOf("/");
  const dir = slash >= 0 ? normalized.slice(0, slash) : "";
  const token = typeof crypto !== "undefined" && typeof crypto.randomUUID === "function"
    ? crypto.randomUUID().slice(0, 12)
    : `${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 8)}`;
  const tmpName = `.daex-copy-${token}.tmp`;
  return dir ? `${dir}/${tmpName}` : tmpName;
}

async function streamSingleFileCopy(args: {
  sourceFiles: PinnedFilesApi;
  sourceWorkspaceId: string;
  sourcePath: string;
  destFiles: PinnedFilesApi;
  destWorkspaceId: string;
  destPath: string;
  signal?: AbortSignal;
  onBytes?: (deltaBytes: number, totalSize: number) => void;
}): Promise<number> {
  // Stage into a sibling temp file and rename atomically on completion so a
  // canceled or interrupted transfer never leaves a partial file or destroys an
  // existing destination during Replace.
  const stagingPath = stagingPathBeside(args.destPath);
  let writeOffset = 0;
  let wroteChunk = false;
  let stagedCreated = false;

  try {
    await forEachFileChunk(
      args.sourceFiles,
      args.sourceWorkspaceId,
      args.sourcePath,
      async (bytes, totalSize) => {
        await args.destFiles.writeText({
          workspaceId: args.destWorkspaceId,
          path: stagingPath,
          text: bytesToBase64(bytes),
          encoding: "base64",
          offset: writeOffset,
        });
        stagedCreated = true;
        writeOffset += bytes.byteLength;
        wroteChunk = true;
        args.onBytes?.(bytes.byteLength, totalSize);
      },
      {
        signal: args.signal,
        maxBytes: MAX_CROSS_MACHINE_COPY_FILE_BYTES,
        maxBytesMessage: (size) =>
          `"${basenameOfPath(args.sourcePath)}" is ${formatBytes(size)}, above the ${formatBytes(MAX_CROSS_MACHINE_COPY_FILE_BYTES)} direct copy limit. Download it to your computer instead.`,
      },
    );

    throwIfAborted(args.signal);
    if (!wroteChunk) {
      await args.destFiles.writeText({
        workspaceId: args.destWorkspaceId,
        path: stagingPath,
        text: "",
        encoding: "base64",
        offset: 0,
      });
      stagedCreated = true;
    }

    throwIfAborted(args.signal);
    await args.destFiles.rename({
      workspaceId: args.destWorkspaceId,
      oldPath: stagingPath,
      newPath: args.destPath,
    });
    return writeOffset;
  } catch (error) {
    if (stagedCreated) {
      await args.destFiles.delete({ workspaceId: args.destWorkspaceId, path: stagingPath }).catch(() => undefined);
    }
    throw error;
  }
}

/**
 * Copy a file or folder directly between any two workspaces — across machines,
 * across lanes, or to a new path in the same lane. Uses lossless base64 chunked
 * streaming (`readFileRange` -> `writeText(encoding: "base64", offset)`).
 */
export async function copyBetweenWorkspaces(args: {
  source: TransferEndpoint;
  destination: TransferEndpoint;
  isDirectory?: boolean;
  conflictMode?: CopyConflictMode;
  onProgress?: (progress: FileTransferProgress) => void;
  signal?: AbortSignal;
}): Promise<CopyBetweenWorkspacesResult> {
  const { source, destination, isDirectory = false, conflictMode = "ask", onProgress, signal } = args;
  throwIfAborted(signal);
  if (isAccountAnsweredPin(destination.files.pin)) {
    throw new Error(`Wake this ${BRAND.CLOUD_NAME} computer from its chat before copying files to it.`);
  }

  // A workspace returns its own paths. A POSIX backslash must reach the
  // source unchanged, even when the destination is on Windows.
  const sourcePath = source.path;
  let destPath = assertSafeRelativeTransferPath(destination.path);
  const sameWorkspace =
    sameBindingKey(source.files.pin.key, destination.files.pin.key)
    && source.workspaceId === destination.workspaceId;

  if (sameWorkspace) {
    const foldedSource = normalizeRelativeTransferPath(sourcePath).toLowerCase();
    const foldedDest = destPath.toLowerCase();
    if (foldedSource === foldedDest) {
      if (conflictMode === "rename") {
        destPath = await resolveNonCollidingPath(destination.files, destination.workspaceId, destPath, isDirectory, signal);
      } else {
        throw new Error("Choose a different destination path or another computer/lane.");
      }
    } else if (isDirectory && foldedDest.startsWith(`${foldedSource}/`)) {
      throw new Error("A folder can't be copied inside itself.");
    }
  }

  const exists = await destinationPathExists(destination.files, destination.workspaceId, destPath, isDirectory, signal);
  if (exists) {
    if (conflictMode === "ask") {
      return { status: "conflict", existingPath: destPath };
    }
    if (conflictMode === "rename") {
      destPath = await resolveNonCollidingPath(destination.files, destination.workspaceId, destPath, isDirectory, signal);
    }
  }

  if (!isDirectory) {
    let bytesCopied = 0;
    bytesCopied = await streamSingleFileCopy({
      sourceFiles: source.files,
      sourceWorkspaceId: source.workspaceId,
      sourcePath,
      destFiles: destination.files,
      destWorkspaceId: destination.workspaceId,
      destPath,
      signal,
      onBytes: (delta, totalSize) => {
        bytesCopied += delta;
        onProgress?.({
          filesDone: 0,
          totalFiles: 1,
          bytesTransferred: bytesCopied,
          totalBytes: totalSize || null,
          currentPath: destPath,
        });
      },
    });
    onProgress?.({
      filesDone: 1,
      totalFiles: 1,
      bytesTransferred: bytesCopied,
      totalBytes: bytesCopied,
      currentPath: destPath,
    });
    return { status: "copied", destinationPath: destPath, filesCopied: 1, bytesCopied };
  }

  const walked = await walkWorkspaceFolder(source.files, source.workspaceId, sourcePath, signal);
  throwIfAborted(signal);
  await destination.files.createDirectory({ workspaceId: destination.workspaceId, path: destPath });
  for (const emptyDir of walked.emptyDirs) {
    throwIfAborted(signal);
    await destination.files.createDirectory({
      workspaceId: destination.workspaceId,
      path: `${destPath}/${emptyDir}`,
    });
  }

  let filesCopied = 0;
  let bytesCopied = 0;
  const totalFiles = walked.files.length;
  for (const entry of walked.files) {
    throwIfAborted(signal);
    const targetFilePath = `${destPath}/${entry.relativePath}`;
    const copied = await streamSingleFileCopy({
      sourceFiles: source.files,
      sourceWorkspaceId: source.workspaceId,
      sourcePath: entry.sourcePath,
      destFiles: destination.files,
      destWorkspaceId: destination.workspaceId,
      destPath: targetFilePath,
      signal,
    });
    bytesCopied += copied;
    filesCopied += 1;
    onProgress?.({
      filesDone: filesCopied,
      destinationPath: destPath,
      totalFiles,
      bytesTransferred: bytesCopied,
      totalBytes: null,
      currentPath: entry.relativePath,
    });
  }

  return { status: "copied", destinationPath: destPath, filesCopied, bytesCopied };
}

/** Shared fire-and-toast wrapper for single file and folder zip downloads. */
export async function runWorkspaceDownload(args: {
  files: PinnedFilesApi;
  workspaceId: string;
  path: string;
  isDirectory?: boolean;
  fileName?: string;
}): Promise<void> {
  const name = args.fileName?.trim() || basenameOfPath(args.path, args.isDirectory ? "folder" : "download");
  try {
    const result = args.isDirectory
      ? await downloadWorkspaceFolderZip({
          files: args.files,
          workspaceId: args.workspaceId,
          folderPath: args.path,
          folderName: name,
        })
      : await downloadWorkspaceFile({
          files: args.files,
          workspaceId: args.workspaceId,
          path: args.path,
          fileName: name,
        });
    if (!result.canceled) {
      showDownloadSavedToast(result);
    }
  } catch (error) {
    showDownloadErrorToast(args.isDirectory ? `${name}.zip` : name, error);
  }
}

/** Show the standard post-download toast with a Reveal action on Desktop. */
export function showDownloadSavedToast(result: Extract<DownloadResult, { canceled: false }>): void {
  const savedPath = result.savedPath;
  const canReveal = Boolean(savedPath && isAdeAvailable(window.ade?.files?.revealLocalPath));
  showToast({
    tone: "success",
    title: `Saved ${result.fileName}`,
    message: result.bytesWritten > 0 ? formatBytes(result.bytesWritten) : undefined,
    replayMask: { title: true },
    actions: canReveal && savedPath
      ? [{
          label: revealLabel,
          onClick: () => {
            void window.ade.files.revealLocalPath?.({ path: savedPath }).catch((err) => {
              showToast({
                tone: "error",
                title: `Could not open ${result.fileName}`,
                message: plainErrorText(err, `${BRAND.NAME} couldn't reveal the saved file.`),
                replayMask: { title: true },
              });
            });
          },
        }]
      : undefined,
  });
}

/** Show a clean download failure toast without silent swallowing. */
export function showDownloadErrorToast(fileName: string, error: unknown): void {
  if (isAbortError(error)) return;
  showToast({
    tone: "error",
    title: `Could not download ${fileName}`,
    message: plainErrorText(error, `${BRAND.NAME} couldn't save the file.`),
    replayMask: { title: true },
  });
}
