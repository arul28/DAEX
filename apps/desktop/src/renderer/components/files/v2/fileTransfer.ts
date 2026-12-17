import type { FileTreeNode } from "../../../../shared/types";
import { isAccountAnsweredPin } from "../../../../shared/adeCloud/binding";
import { BRAND } from "../../../../shared/brand";
import { formatBytes } from "../../../../shared/formatting";
import { base64ToBytes, bytesToBase64 } from "../../../lib/base64";
import { plainErrorText } from "../../../lib/plainError";
import { revealLabel } from "../../../lib/platform";
import { showToast } from "../../app/toast/toastStore";
import type { PinnedFilesApi } from "./pinnedFilesApi";

/** Matches fileService's max range length (`512 KB`). */
const TRANSFER_CHUNK_BYTES = 512 * 1024;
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

function normalizeRelativeTransferPath(rawPath: string): string {
  return rawPath
    .replace(/\\/g, "/")
    .replace(/^\/+/, "")
    .replace(/\/+$/, "")
    .replace(/\/{2,}/g, "/");
}

function assertSafeRelativeTransferPath(rawPath: string): string {
  const normalized = normalizeRelativeTransferPath(rawPath);
  if (!normalized) {
    throw new Error("Enter a destination path.");
  }
  const segments = normalized.split("/");
  for (const segment of segments) {
    if (!segment || segment === "." || segment === ".." || segment === ".git") {
      throw new Error(`"${rawPath}" is not a valid destination path.`);
    }
    if (segment.includes("\0")) {
      throw new Error(`"${rawPath}" contains an invalid character.`);
    }
  }
  return normalized;
}

export function basenameOfPath(filePath: string, fallback = "download"): string {
  const normalized = normalizeRelativeTransferPath(filePath);
  const last = normalized.split("/").filter(Boolean).pop();
  return last && last.trim() ? last.trim() : fallback;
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

function hasNativeLocalSave(): boolean {
  const api = typeof window !== "undefined" ? window.ade?.files : undefined;
  return (
    typeof api?.beginLocalSave === "function"
    && typeof api?.writeLocalSaveChunk === "function"
    && typeof api?.finishLocalSave === "function"
    && typeof api?.abortLocalSave === "function"
  );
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
  // Defer revoke so browsers finish initiating the save stream before releasing the blob.
  window.setTimeout(() => URL.revokeObjectURL(url), 60_000);
  return blob.size;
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

  while (offset != null) {
    throwIfAborted(opts.signal);
    const page = await files.readFileRange({
      workspaceId,
      path,
      offset,
      length: TRANSFER_CHUNK_BYTES,
    });
    throwIfAborted(opts.signal);
    sawAnyPage = true;

    const declaredTotal = typeof page.totalSize === "number" && Number.isFinite(page.totalSize)
      ? page.totalSize
      : 0;
    if (opts.maxBytes != null && declaredTotal > opts.maxBytes) {
      throw new Error(
        opts.maxBytesMessage
          ? opts.maxBytesMessage(declaredTotal)
          : `File is too large (${formatBytes(declaredTotal)}; limit is ${formatBytes(opts.maxBytes)}).`,
      );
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
        await onChunk(bytes, declaredTotal);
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
  return { totalBytes: totalWritten };
}

/**
 * Download a single file from any workspace (local, paired remote, or DAEX Cloud)
 * to the user's current computer.
 *
 * - On Desktop: opens the native Save As dialog (defaulting to Downloads) and
 *   streams chunks directly to disk with constant memory.
 * - On Web: streams into a Blob and triggers a browser download.
 */
export async function downloadWorkspaceFile(args: {
  files: PinnedFilesApi;
  workspaceId: string;
  path: string;
  fileName?: string;
  onProgress?: (progress: FileTransferProgress) => void;
  signal?: AbortSignal;
}): Promise<DownloadResult> {
  const { files, workspaceId, path, onProgress, signal } = args;
  const fileName = args.fileName?.trim() || basenameOfPath(path);

  if (hasNativeLocalSave()) {
    const api = window.ade.files;
    const begun = await api.beginLocalSave!({ defaultFileName: fileName, title: "Download file" });
    if (begun.canceled) return { canceled: true };

    let finished = false;
    try {
      let bytesTransferred = 0;
      await forEachFileChunk(
        files,
        workspaceId,
        path,
        async (bytes, totalSize) => {
          await api.writeLocalSaveChunk!({
            saveId: begun.saveId,
            chunkBase64: bytesToBase64(bytes),
          });
          bytesTransferred += bytes.byteLength;
          onProgress?.({
            filesDone: 0,
            totalFiles: 1,
            bytesTransferred,
            totalBytes: totalSize || null,
            currentPath: path,
          });
        },
        { signal },
      );
      const result = await api.finishLocalSave!({ saveId: begun.saveId });
      finished = true;
      onProgress?.({
        filesDone: 1,
        totalFiles: 1,
        bytesTransferred: result.bytesWritten,
        totalBytes: result.bytesWritten,
        currentPath: path,
      });
      return {
        canceled: false,
        fileName: basenameOfPath(result.path, fileName),
        savedPath: result.path,
        bytesWritten: result.bytesWritten,
      };
    } catch (error) {
      if (!finished) {
        await api.abortLocalSave!({ saveId: begun.saveId }).catch(() => undefined);
      }
      if (isAbortError(error)) return { canceled: true };
      throw error;
    }
  }

  // Web client fallback.
  const parts: Uint8Array<ArrayBuffer>[] = [];
  let bytesTransferred = 0;
  try {
    await forEachFileChunk(
      files,
      workspaceId,
      path,
      (bytes, totalSize) => {
        const copy = new Uint8Array(new ArrayBuffer(bytes.byteLength));
        copy.set(bytes);
        parts.push(copy);
        bytesTransferred += bytes.byteLength;
        onProgress?.({
          filesDone: 0,
          totalFiles: 1,
          bytesTransferred,
          totalBytes: totalSize || null,
          currentPath: path,
        });
      },
      {
        signal,
        maxBytes: WEB_MAX_DOWNLOAD_BYTES,
        maxBytesMessage: (size) =>
          `"${fileName}" is ${formatBytes(size)}, which exceeds the ${formatBytes(WEB_MAX_DOWNLOAD_BYTES)} browser download limit. Download it from the ${BRAND.NAME} desktop app instead.`,
      },
    );
  } catch (error) {
    if (isAbortError(error)) return { canceled: true };
    throw error;
  }

  const bytesWritten = triggerBrowserBlobDownload(parts, fileName);
  onProgress?.({
    filesDone: 1,
    totalFiles: 1,
    bytesTransferred: bytesWritten,
    totalBytes: bytesWritten,
    currentPath: path,
  });
  return { canceled: false, fileName, savedPath: null, bytesWritten };
}

type WalkedFolder = {
  files: Array<{ sourcePath: string; relativePath: string }>;
  emptyDirs: string[];
};

async function listAllChildrenInFolder(
  files: PinnedFilesApi,
  workspaceId: string,
  parentPath: string,
  signal?: AbortSignal,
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
    if (page.nextOffset == null || page.nextOffset <= offset) break;
    offset = page.nextOffset;
    if (++guard > 200) break;
  }
  return all;
}

async function walkWorkspaceFolder(
  files: PinnedFilesApi,
  workspaceId: string,
  folderPath: string,
  signal?: AbortSignal,
): Promise<WalkedFolder> {
  const root = normalizeRelativeTransferPath(folderPath);
  const collectedFiles: Array<{ sourcePath: string; relativePath: string }> = [];
  const emptyDirs: string[] = [];
  const visited = new Set<string>();

  const visit = async (currentPath: string, relPrefix: string, depth: number): Promise<void> => {
    if (depth > MAX_FOLDER_TRANSFER_DEPTH) {
      throw new Error(`Folder nesting exceeds ${MAX_FOLDER_TRANSFER_DEPTH} levels.`);
    }
    if (visited.has(currentPath)) return;
    visited.add(currentPath);

    const children = await listAllChildrenInFolder(files, workspaceId, currentPath, signal);
    let keptChildCount = 0;
    for (const child of children) {
      throwIfAborted(signal);
      if (child.name === ".git") continue;
      const childSourcePath = normalizeRelativeTransferPath(child.path);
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

  await visit(root, "", 0);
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
  onProgress?: (progress: FileTransferProgress) => void;
  signal?: AbortSignal;
}): Promise<DownloadResult> {
  const { files, workspaceId, folderPath, onProgress, signal } = args;
  const folderName = args.folderName?.trim() || basenameOfPath(folderPath, "folder");
  const zipFileName = folderName.toLowerCase().endsWith(".zip") ? folderName : `${folderName}.zip`;
  const nativeSave = hasNativeLocalSave();
  const maxTotalBytes = nativeSave ? MAX_FOLDER_ZIP_DESKTOP_BYTES : MAX_FOLDER_ZIP_WEB_BYTES;

  // Ask where to save BEFORE walking a potentially large remote tree.
  let saveId: string | null = null;
  if (nativeSave) {
    const begun = await window.ade.files.beginLocalSave!({
      defaultFileName: zipFileName,
      title: "Download folder as zip",
    });
    if (begun.canceled) return { canceled: true };
    saveId = begun.saveId;
  }

  let finished = false;
  try {
    const [{ Zip, ZipDeflate, ZipPassThrough }, walked] = await Promise.all([
      import("fflate"),
      walkWorkspaceFolder(files, workspaceId, folderPath, signal),
    ]);
    throwIfAborted(signal);

    const webParts: Uint8Array<ArrayBuffer>[] = [];
    let writeQueue: Promise<void> = Promise.resolve();
    let streamWriteError: unknown = null;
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
      if (data && data.byteLength > 0) {
        if (saveId) {
          const copy = new Uint8Array(data.byteLength);
          copy.set(data);
          writeQueue = writeQueue
            .then(() => window.ade.files.writeLocalSaveChunk!({
              saveId: saveId!,
              chunkBase64: bytesToBase64(copy),
            }))
            .catch((writeErr) => {
              if (!streamWriteError) streamWriteError = writeErr;
            });
        } else {
          const copy = new Uint8Array(new ArrayBuffer(data.byteLength));
          copy.set(data);
          webParts.push(copy);
        }
      }
      if (final) {
        resolveZipDone();
      }
    });

    // Preserve empty subfolders inside the archive.
    for (const dirRel of walked.emptyDirs) {
      const dirEntry = new ZipPassThrough(`${folderName}/${dirRel}/`);
      zip.add(dirEntry);
      dirEntry.push(new Uint8Array(0), true);
    }

    let bytesReadTotal = 0;
    let filesDone = 0;
    const totalFiles = walked.files.length;

    for (const entry of walked.files) {
      throwIfAborted(signal);
      if (streamWriteError) throw streamWriteError;

      const archivePath = `${folderName}/${entry.relativePath}`;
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
          // Apply backpressure to the serialized IPC write queue between chunks.
          await writeQueue;
          if (streamWriteError) throw streamWriteError;
          onProgress?.({
            filesDone,
            totalFiles,
            bytesTransferred: bytesReadTotal,
            totalBytes: null,
            currentPath: entry.relativePath,
          });
        },
        { signal },
      );

      streamEntry.push(new Uint8Array(0), true);
      filesDone += 1;
      onProgress?.({
        filesDone,
        totalFiles,
        bytesTransferred: bytesReadTotal,
        totalBytes: null,
        currentPath: entry.relativePath,
      });
    }

    zip.end();
    await zipDone;
    await writeQueue;
    if (streamWriteError) throw streamWriteError;

    if (saveId) {
      const result = await window.ade.files.finishLocalSave!({ saveId });
      finished = true;
      return {
        canceled: false,
        fileName: basenameOfPath(result.path, zipFileName),
        savedPath: result.path,
        bytesWritten: result.bytesWritten,
      };
    }

    const bytesWritten = triggerBrowserBlobDownload(webParts, zipFileName, "application/zip");
    return { canceled: false, fileName: zipFileName, savedPath: null, bytesWritten };
  } catch (error) {
    if (saveId && !finished) {
      await window.ade.files.abortLocalSave!({ saveId }).catch(() => undefined);
    }
    if (isAbortError(error)) return { canceled: true };
    throw error;
  }
}

async function destinationPathExists(
  files: PinnedFilesApi,
  workspaceId: string,
  relPath: string,
  isDirectory: boolean,
): Promise<boolean> {
  const normalized = normalizeRelativeTransferPath(relPath);
  if (!isDirectory) {
    try {
      await files.readFile({ workspaceId, path: normalized });
      return true;
    } catch (error) {
      return !isNotFoundError(error);
    }
  }
  const slash = normalized.lastIndexOf("/");
  const parentPath = slash >= 0 ? normalized.slice(0, slash) : "";
  const name = slash >= 0 ? normalized.slice(slash + 1) : normalized;
  try {
    const children = await listAllChildrenInFolder(files, workspaceId, parentPath);
    return children.some((child) => child.name === name);
  } catch {
    return false;
  }
}

async function resolveNonCollidingPath(
  files: PinnedFilesApi,
  workspaceId: string,
  relPath: string,
  isDirectory: boolean,
): Promise<string> {
  for (let index = 2; index <= 50; index += 1) {
    const candidate = numberedDuplicatePath(relPath, index, isDirectory);
    if (!(await destinationPathExists(files, workspaceId, candidate, isDirectory))) {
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
  let writeOffset = 0;
  let wroteChunk = false;

  await forEachFileChunk(
    args.sourceFiles,
    args.sourceWorkspaceId,
    args.sourcePath,
    async (bytes, totalSize) => {
      await args.destFiles.writeText({
        workspaceId: args.destWorkspaceId,
        path: args.destPath,
        text: bytesToBase64(bytes),
        encoding: "base64",
        offset: writeOffset,
      });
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

  // Preserve 0-byte files cleanly.
  if (!wroteChunk) {
    await args.destFiles.writeText({
      workspaceId: args.destWorkspaceId,
      path: args.destPath,
      text: "",
      encoding: "base64",
      offset: 0,
    });
  }

  return writeOffset;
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
  if (isAccountAnsweredPin(destination.files.pin)) {
    throw new Error(`Wake this ${BRAND.CLOUD_NAME} computer from its chat before copying files to it.`);
  }

  const sourcePath = normalizeRelativeTransferPath(source.path);
  let destPath = assertSafeRelativeTransferPath(destination.path);
  const sameWorkspace =
    source.files.pin.key === destination.files.pin.key
    && source.workspaceId === destination.workspaceId;

  if (sameWorkspace) {
    if (sourcePath === destPath) {
      if (conflictMode === "rename") {
        destPath = await resolveNonCollidingPath(destination.files, destination.workspaceId, destPath, isDirectory);
      } else {
        throw new Error("Choose a different destination path or another computer/lane.");
      }
    } else if (isDirectory && destPath.startsWith(`${sourcePath}/`)) {
      throw new Error("A folder can't be copied inside itself.");
    }
  }

  // Conflict check before mutating anything on the destination.
  const exists = await destinationPathExists(destination.files, destination.workspaceId, destPath, isDirectory);
  if (exists) {
    if (conflictMode === "ask") {
      return { status: "conflict", existingPath: destPath };
    }
    if (conflictMode === "rename") {
      destPath = await resolveNonCollidingPath(destination.files, destination.workspaceId, destPath, isDirectory);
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

  // Folder copy: walk source, create empty dirs, copy every file.
  const walked = await walkWorkspaceFolder(source.files, source.workspaceId, sourcePath, signal);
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
      totalFiles,
      bytesTransferred: bytesCopied,
      totalBytes: null,
      currentPath: entry.relativePath,
    });
  }

  return { status: "copied", destinationPath: destPath, filesCopied, bytesCopied };
}

/** Show the standard post-download toast with a Reveal action on Desktop. */
export function showDownloadSavedToast(result: Extract<DownloadResult, { canceled: false }>): void {
  const savedPath = result.savedPath;
  const canReveal = Boolean(savedPath && typeof window.ade?.files?.revealLocalPath === "function");
  showToast({
    tone: "success",
    title: `Saved ${result.fileName}`,
    message: result.bytesWritten > 0 ? formatBytes(result.bytesWritten) : undefined,
    actions: canReveal && savedPath
      ? [{
          label: revealLabel,
          onClick: () => {
            void window.ade.files.revealLocalPath?.({ path: savedPath }).catch(() => undefined);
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
  });
}
