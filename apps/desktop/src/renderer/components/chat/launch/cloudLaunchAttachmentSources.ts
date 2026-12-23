import type { CloudLaneLaunchAttachmentSource } from "../../../../shared/cloudLaneLaunch";
import { isAccountAnsweredPin } from "../../../../shared/adeCloud/binding";
import type { AgentChatFileRef, OpenProjectBinding } from "../../../../shared/types";
import { bytesToBase64 } from "../../../../shared/base64";
import { attachmentMachine, draftAttachmentSource } from "../draftAttachmentSources";
import { hasHeldAttachmentBytesInMemory, hydrateHeldAttachment, isHeldAttachmentPath } from "../heldChatAttachments";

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
 * Resolves where each non-URL attachment's bytes live, so whoever runs the
 * launch (the desktop's main process, or DAEX Web's `cloudChatLaunches.ts`)
 * can upload them to DAEX Cloud:
 * 1. Held on this device (`ade-held:` in memory or IndexedDB) -> `bytes`
 * 2. In-window draft source (`draftAttachmentSource`) -> `bytes` or `local`
 *    (a browser's own File is read here, so it goes as `bytes`)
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
  const out = Object.create(null) as Record<string, CloudLaneLaunchAttachmentSource>;
  let count = 0;
  for (const file of attachments) {
    if (file.type === "image-url" || Object.hasOwn(out, file.path)) continue;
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
    if (source?.kind === "browser") {
      const bytes = new Uint8Array(await source.file.arrayBuffer());
      out[file.path] = { kind: "bytes", data: bytesToBase64(bytes), filename: source.filename, ...(source.file.type ? { mimeType: source.file.type } : {}) };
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

/**
 * Whether a non-image file can be uploaded directly from bytes currently held
 * in this window (DAEX Web has no IndexedDB store for held attachments).
 */
export function hasLocalCloudDraftBytes(file: AgentChatFileRef): boolean {
  if (file.type === "image-url") return true;
  if (isHeldAttachmentPath(file.path)) return hasHeldAttachmentBytesInMemory(file.path);
  const source = draftAttachmentSource(file.path);
  return source?.kind === "bytes" || source?.kind === "browser";
}
