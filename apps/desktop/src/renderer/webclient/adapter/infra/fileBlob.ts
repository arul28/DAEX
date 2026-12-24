import type { FileContent, GetFileDiffArgs, WriteTextAtomicArgs } from "../../../../shared/types";
import type { SyncArtifactRange, SyncFileBlob } from "../../../../shared/types/sync";
import type { AdeSyncClient, SupportedFileAction } from "../../sync";
import type { AdapterProjectState } from "./projectState";

// Older hosts trim path and split POSIX backslashes. Omit path for those
// names so they refuse both the editable diff and the save. Never open a
// neighbor's content and let the user edit it under the selected name.
export function diffFileCommandArgs(args: GetFileDiffArgs | WriteTextAtomicArgs): Record<string, unknown> {
  if (typeof args?.path !== "string" || (args.path === args.path.trim() && !args.path.includes("\\"))) return args;
  const { path, ...rest } = args;
  return { ...rest, relPath: path };
}

export function fileContentFromBlob(blob: SyncFileBlob): FileContent {
  // Older hosts send a UTF-8 prefix without its byte offset. Don't use a
  // character count or guess how many source bytes a replacement consumed.
  const legacy = blob.isPartial && blob.nextOffset === undefined && blob.encoding === "utf-8";
  const restart = legacy && blob.content.includes("\uFFFD");
  return {
    content: restart ? "" : blob.content,
    encoding: blob.encoding,
    size: blob.size,
    languageId: blob.languageId ?? "plaintext",
    isBinary: blob.isBinary,
    previewKind: blob.previewKind,
    mimeType: blob.mimeType,
    dataUrl: blob.dataUrl,
    contentOmitted: blob.contentOmitted,
    omittedReason: blob.omittedReason,
    totalSize: blob.totalSize ?? blob.size,
    isPartial: blob.isPartial,
    nextOffset: legacy ? (restart ? 0 : new TextEncoder().encode(blob.content).length) : blob.nextOffset,
    ...(blob.textDecoding ? { textDecoding: blob.textDecoding } : {}),
    ...(blob.modifiedAtMs != null ? { modifiedAtMs: blob.modifiedAtMs } : {}),
  };
}

export function dataUrlFromBlob(blob: SyncFileBlob): string | null {
  if (blob.dataUrl) return blob.dataUrl;
  if (blob.encoding === "base64") {
    return `data:${blob.mimeType ?? "application/octet-stream"};base64,${blob.content}`;
  }
  return null;
}

export async function requestFileBlob(
  client: AdeSyncClient,
  state: AdapterProjectState,
  action: SupportedFileAction,
  args: Record<string, unknown>,
  timeoutMs?: number
): Promise<SyncFileBlob> {
  return (await client.requestFile(action, args as never, {
    projectId: state.getProjectId(),
    timeoutMs,
  })) as SyncFileBlob;
}

export async function requestDataUrl(
  client: AdeSyncClient,
  state: AdapterProjectState,
  action: SupportedFileAction,
  args: Record<string, unknown>
): Promise<string | null> {
  const blob = await requestFileBlob(client, state, action, args);
  return dataUrlFromBlob(blob);
}

/** One slice of a stored proof (`readArtifactRange`), for a file over the host's whole-file cap. */
export async function requestArtifactRange(
  client: AdeSyncClient,
  state: AdapterProjectState,
  args: { uri: string; offset: number; length?: number },
): Promise<SyncArtifactRange> {
  return (await client.requestFile("readArtifactRange", args as never, {
    projectId: state.getProjectId(),
  })) as SyncArtifactRange;
}
