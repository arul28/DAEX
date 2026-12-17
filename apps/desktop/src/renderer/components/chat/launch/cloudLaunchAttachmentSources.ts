import type { CloudLaneLaunchAttachmentSource } from "../../../../shared/cloudLaneLaunch";
import { isAccountAnsweredPin } from "../../../../shared/adeCloud/binding";
import type { AgentChatFileRef, OpenProjectBinding } from "../../../../shared/types";
import { base64ToBytes } from "../../../lib/base64";
import { attachmentMachine, draftAttachmentSource } from "../draftAttachmentSources";
import { hydrateHeldAttachment, isHeldAttachmentPath } from "../heldChatAttachments";

const CONTENT_TYPES: Record<string, string> = {
  ".png": "image/png",
  ".jpg": "image/jpeg",
  ".jpeg": "image/jpeg",
  ".gif": "image/gif",
  ".webp": "image/webp",
  ".heic": "image/heic",
  ".pdf": "application/pdf",
  ".txt": "text/plain",
  ".md": "text/markdown",
  ".json": "application/json",
  ".csv": "text/csv",
};

function inferContentType(filename: string, mimeType: string | null | undefined, fileType: AgentChatFileRef["type"]): string {
  const explicit = mimeType?.trim().toLowerCase();
  if (explicit) return explicit;
  const dot = filename.lastIndexOf(".");
  if (dot >= 0) {
    const ext = filename.slice(dot).toLowerCase();
    if (CONTENT_TYPES[ext]) return CONTENT_TYPES[ext]!;
  }
  return fileType === "image" ? "image/png" : "application/octet-stream";
}

function remoteHintOf(
  binding: OpenProjectBinding | null | undefined,
): Extract<CloudLaneLaunchAttachmentSource, { kind: "remote" }> | null {
  if (!binding || binding.kind !== "remote" || isAccountAnsweredPin(binding)) return null;
  const targetId = binding.targetId?.trim();
  const projectId = binding.projectId?.trim();
  const rootPath = binding.rootPath?.trim();
  if (!targetId || !projectId || !rootPath) return null;
  return { kind: "remote", targetId, projectId, rootPath };
}

/**
 * Resolves where each non-URL attachment's bytes live so the desktop main
 * process can materialize them into the cloud launch folder before uploading
 * to DAEX Cloud:
 * 1. Held on this device (`ade-held:` in memory or IndexedDB) -> `bytes`
 * 2. In-window draft source (`draftAttachmentSource`) -> `bytes` or `local`
 * 3. Recorded remote machine (`attachmentMachine(path)` or `fallbackOwner`) -> `remote`
 *
 * Returns null when every attachment is a plain local file or URL with no
 * extra source hint needed.
 */
export async function resolveCloudLaunchAttachmentSources(
  attachments: readonly AgentChatFileRef[] | undefined,
  fallbackOwner: OpenProjectBinding | null = null,
): Promise<Record<string, CloudLaneLaunchAttachmentSource> | null> {
  if (!attachments?.length) return null;
  const out: Record<string, CloudLaneLaunchAttachmentSource> = {};
  let count = 0;
  for (const file of attachments) {
    if (file.type === "image-url" || out[file.path]) continue;
    if (isHeldAttachmentPath(file.path)) {
      const held = await hydrateHeldAttachment(file.path);
      if (held) {
        out[file.path] = {
          kind: "bytes",
          data: held.data,
          filename: held.filename,
          ...(held.mimeType ? { mimeType: held.mimeType } : {}),
        };
        count += 1;
      }
      continue;
    }
    const source = draftAttachmentSource(file.path);
    if (source?.kind === "bytes") {
      out[file.path] = { kind: "bytes", data: source.data, filename: source.filename };
      count += 1;
      continue;
    }
    if (source?.kind === "local") {
      out[file.path] = { kind: "local", sourcePath: source.sourcePath, filename: source.filename };
      count += 1;
      continue;
    }
    const remote = remoteHintOf(attachmentMachine(file.path) ?? fallbackOwner);
    if (remote) {
      out[file.path] = remote;
      count += 1;
    }
  }
  return count > 0 ? out : null;
}

/** Whether a non-image file can be uploaded directly from bytes already held in this window (DAEX Web). */
export function hasLocalCloudDraftBytes(file: AgentChatFileRef): boolean {
  if (file.type === "image-url") return true;
  if (isHeldAttachmentPath(file.path)) return true;
  return draftAttachmentSource(file.path)?.kind === "bytes";
}

/**
 * Reads a draft attachment's bytes for an account-server cloud launch (DAEX Web):
 * held bytes or in-memory paste bytes first, then falling back to reading from
 * the machine that staged the attachment.
 */
export async function readCloudDraftAttachmentBytes(
  file: AgentChatFileRef,
  fallbackOwner: OpenProjectBinding | null,
  readRemote: (filePath: string, pin: OpenProjectBinding | null) => Promise<{ bytes: Uint8Array; contentType: string }>,
): Promise<{ bytes: Uint8Array; contentType: string }> {
  if (isHeldAttachmentPath(file.path)) {
    const held = await hydrateHeldAttachment(file.path);
    if (!held) {
      const name = file.path.split(/[\\/]/).pop() || "a file";
      throw new Error(`"${name}" was kept on this device until you sent, and its file isn't here anymore. Remove it and attach it again.`);
    }
    return {
      bytes: base64ToBytes(held.data),
      contentType: inferContentType(held.filename, held.mimeType, file.type),
    };
  }
  const source = draftAttachmentSource(file.path);
  if (source?.kind === "bytes") {
    return {
      bytes: base64ToBytes(source.data),
      contentType: inferContentType(source.filename, null, file.type),
    };
  }
  return await readRemote(file.path, attachmentMachine(file.path) ?? fallbackOwner);
}
