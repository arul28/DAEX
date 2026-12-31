import type { CloudLaneLaunchAttachmentSource } from "../../../../shared/cloudLaneLaunch";
import { isAccountAnsweredPin } from "../../../../shared/adeCloud/binding";
import type { AgentChatFileRef, ChatLaunchSnapshot, OpenProjectBinding } from "../../../../shared/types";
import { bytesToBase64 } from "../../../../shared/base64";
import { attachmentMachine, draftAttachmentSource } from "../draftAttachmentSources";
import { hasHeldAttachmentBytesInMemory, hasHeldAttachments, hydrateHeldAttachment, isHeldAttachmentPath } from "../heldChatAttachments";
import { getChatLaunchLocalRecord } from "../../../state/chatLaunchStore";
import { normalizePathForComparison } from "../../../lib/pathUtils";

function sameAttachmentPath(left: string, right: string): boolean {
  return left === right || normalizePathForComparison(left) === normalizePathForComparison(right);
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
  options: {
    authoritativeOwner?: OpenProjectBinding | null;
    authoritativeOwnersByPath?: ReadonlyMap<string, OpenProjectBinding>;
  } = {},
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
    const authoritative = options.authoritativeOwnersByPath?.get(file.path) ?? options.authoritativeOwner ?? null;
    const recordedMachine = attachmentMachine(file.path);
    const source = !authoritative || recordedMachine?.key === authoritative.key
      ? draftAttachmentSource(file.path)
      : null;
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
    const remote = remoteHintOf(authoritative ?? recordedMachine ?? fallbackOwner);
    if (remote) {
      out[file.path] = remote;
      count += 1;
    }
  }
  return count > 0 ? out : null;
}

/** The opening prompt's files as this window sent them, or null when another window or device started the launch. */
function sentPromptAttachments(launchId: string): AgentChatFileRef[] | null {
  const args = getChatLaunchLocalRecord(launchId)?.args;
  return args?.cloud ? args.attachments ?? args.chat?.message.attachments ?? null : null;
}

/**
 * The files a cloud launch's stand-in prompt bubble shows. The snapshot names
 * the copies on the new computer once that computer takes the launch, long
 * before this window can read from it, so the bubble keeps the files this
 * window sent. A completed launch has released its held bytes: the copies then.
 */
export function cloudLaunchPromptAttachments(snapshot: ChatLaunchSnapshot): AgentChatFileRef[] {
  const sent = snapshot.cloud ? sentPromptAttachments(snapshot.launchId) : null;
  if (!sent || (snapshot.phase === "completed" && hasHeldAttachments(sent))) return snapshot.prompt.attachments;
  return sent;
}

const LAUNCH_PROMPT_MESSAGE_PREFIX = "launch-prompt:";
const LAUNCH_QUEUED_MESSAGE_PREFIX = "launch-queued:";

/**
 * The machine to read a file in a cloud launch's synthetic chat message from,
 * when it was saved somewhere other than the chat's new computer: a file sent
 * with the launch (`launch-prompt:<launchId>`), or queued during its setup
 * (`launch-queued:<queuedMessageId>`). Scoped strictly by launch and synthetic
 * message id so queued attachments never override the opening prompt, warm
 * projects never collide, and real post-start transcript messages always read
 * from the chat's own machine.
 */
export function cloudLaunchAttachmentOwner(
  sessionId: string | null,
  path: string,
  launchMessageId: string | null = null,
): OpenProjectBinding | null {
  if (!sessionId || !launchMessageId) return null;
  const record = getChatLaunchLocalRecord(sessionId);
  if (!record?.args.cloud) return null;
  if (launchMessageId.startsWith(LAUNCH_QUEUED_MESSAGE_PREFIX)) {
    const queuedId = launchMessageId.slice(LAUNCH_QUEUED_MESSAGE_PREFIX.length);
    const queuedMatch = record.queuedAttachmentOwners?.[queuedId]?.find((entry) => sameAttachmentPath(entry.path, path));
    return queuedMatch?.owner ?? null;
  }
  if (launchMessageId.startsWith(LAUNCH_PROMPT_MESSAGE_PREFIX)) {
    return sentPromptAttachments(sessionId)?.some((file) => sameAttachmentPath(file.path, path))
      ? record.attachmentOwner ?? record.pin
      : null;
  }
  return null;
}

/**
 * Whether a non-image file can be uploaded directly from bytes currently held
 * in this window. After a reload, call `hydrateHeldAttachments` first.
 */
export function hasLocalCloudDraftBytes(file: AgentChatFileRef): boolean {
  if (file.type === "image-url") return true;
  if (isHeldAttachmentPath(file.path)) return hasHeldAttachmentBytesInMemory(file.path);
  const source = draftAttachmentSource(file.path);
  return source?.kind === "bytes" || source?.kind === "browser";
}
