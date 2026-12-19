/**
 * Window-private registry of attachment chips copied from a composer.
 *
 * The OS clipboard carries only an opaque random handle (`id`), never a
 * filesystem path, so no external application can craft a clipboard payload
 * that attaches arbitrary files from disk. Held (`ade-held:`) files snapshot
 * their bytes so cut-and-paste or cross-composer copy-and-paste keeps working
 * after the source chip is removed.
 */

import type { AgentChatFileRef, OpenProjectBinding } from "../../../shared/types";
import { labelAttachments, parseAttachmentTokens } from "../../../shared/attachmentLabels";
import type { ComposerClipboardAttachmentRef } from "../../../shared/composerClipboard";
import { registerAccountOwnedCache } from "../../state/accountOwnedCaches";
import { attachmentMachine, rememberAttachmentMachine } from "./draftAttachmentSources";
import {
  hasHeldAttachmentBytesInMemory,
  heldAttachmentsToCarry,
  holdAttachmentBytes,
  isHeldAttachmentPath,
  type CarriedHeldAttachment,
} from "./heldChatAttachments";

type CopiedComposerAttachmentEntry = {
  attachment: AgentChatFileRef;
  carriedHeld: CarriedHeldAttachment | null;
};

const MAX_COPIED_COMPOSER_ATTACHMENTS = 32;
const MAX_COPIED_HELD_BYTES_CHARS = 16 * 1024 * 1024;
/** Total base64 characters retained across all copied held attachments (matches `MAX_HELD_CHARS`). */
const MAX_COPIED_TOTAL_CHARS = 64 * 1024 * 1024;

const copiedComposerAttachments = new Map<string, CopiedComposerAttachmentEntry>();
let copiedTotalChars = 0;

function copiedEntryChars(entry: CopiedComposerAttachmentEntry): number {
  return entry.carriedHeld?.data.length ?? 0;
}

registerAccountOwnedCache("copiedComposerAttachments", () => {
  copiedComposerAttachments.clear();
  copiedTotalChars = 0;
});

export function rememberCopiedComposerAttachment(
  attachment: AgentChatFileRef,
  machine: OpenProjectBinding | null,
): string {
  if (attachment.type !== "image-url" && !isHeldAttachmentPath(attachment.path) && !attachmentMachine(attachment.path)) {
    rememberAttachmentMachine(attachment.path, machine);
  }
  const carriedHeld = isHeldAttachmentPath(attachment.path)
    ? (heldAttachmentsToCarry([attachment.path], MAX_COPIED_HELD_BYTES_CHARS)[0] ?? null)
    : null;
  const id = typeof crypto !== "undefined" && typeof crypto.randomUUID === "function"
    ? crypto.randomUUID()
    : `${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 12)}`;
  const entry: CopiedComposerAttachmentEntry = { attachment: { ...attachment }, carriedHeld };
  copiedComposerAttachments.set(id, entry);
  copiedTotalChars += copiedEntryChars(entry);
  for (const [oldestId, oldest] of copiedComposerAttachments) {
    if (
      copiedComposerAttachments.size <= MAX_COPIED_COMPOSER_ATTACHMENTS
      && copiedTotalChars <= MAX_COPIED_TOTAL_CHARS
    ) {
      break;
    }
    if (oldestId === id) break;
    copiedComposerAttachments.delete(oldestId);
    copiedTotalChars -= copiedEntryChars(oldest);
  }
  return id;
}

export function rewritePastedAttachmentTokens(
  text: string,
  replacements: ReadonlyMap<string, string>,
): string {
  if (!replacements.size) return text;
  const matches = parseAttachmentTokens(text);
  if (!matches.length) return text;
  let out = "";
  let cursor = 0;
  for (const match of matches) {
    const replacement = replacements.get(match.token);
    if (!replacement) continue;
    out += text.slice(cursor, match.start) + replacement;
    cursor = match.end;
  }
  return out + text.slice(cursor);
}

/**
 * Snapshot attachment chips referenced in a copied selection and return their
 * token -> opaque clipboard-handle mapping.
 */
export function collectCopiedComposerAttachmentIds(
  text: string,
  attachments: readonly AgentChatFileRef[],
  machine: OpenProjectBinding | null,
): Map<string, string> {
  const attachmentIds = new Map<string, string>();
  if (attachments.length === 0 || !text.includes("[")) return attachmentIds;
  const labeled = labelAttachments(attachments);
  for (let index = 0; index < labeled.length; index += 1) {
    const label = labeled[index];
    const attachment = attachments[index];
    if (!label || !attachment || !text.includes(label.token)) continue;
    attachmentIds.set(label.token, rememberCopiedComposerAttachment(attachment, machine));
  }
  return attachmentIds;
}

/**
 * Resolve opaque attachment handles from a pasted ADE clipboard payload into
 * destination composer attachments, rewriting any renumbered inline tokens.
 */
export function restoreCopiedComposerAttachments(args: {
  text: string;
  refs: readonly ComposerClipboardAttachmentRef[];
  existingAttachments: readonly AgentChatFileRef[];
}): { text: string; added: AgentChatFileRef[] } {
  const nextAttachments = [...args.existingAttachments];
  const added: AgentChatFileRef[] = [];
  const tokenMap = new Map<string, AgentChatFileRef>();
  for (const ref of args.refs) {
    const entry = copiedComposerAttachments.get(ref.id);
    if (!entry) continue;
    // Refresh LRU order on read so actively pasted attachments evict last.
    copiedComposerAttachments.delete(ref.id);
    copiedComposerAttachments.set(ref.id, entry);
    let resolved: AgentChatFileRef | null = null;
    if (isHeldAttachmentPath(entry.attachment.path)) {
      if (entry.carriedHeld) {
        const heldPath = holdAttachmentBytes({
          data: entry.carriedHeld.data,
          filename: entry.carriedHeld.filename,
          mimeType: entry.carriedHeld.mimeType,
        });
        if (heldPath) resolved = { ...entry.attachment, path: heldPath };
      }
      // If the 64 MB held budget is full (`holdAttachmentBytes` returned null)
      // or bytes were not carried, reuse the live in-memory held copy instead
      // of silently dropping the attachment.
      if (!resolved && hasHeldAttachmentBytesInMemory(entry.attachment.path)) {
        resolved = { ...entry.attachment };
      }
    } else {
      resolved = { ...entry.attachment };
    }
    if (!resolved) continue;
    const existing = nextAttachments.find((candidate) => candidate.path === resolved.path);
    if (existing) {
      tokenMap.set(ref.token, existing);
    } else {
      nextAttachments.push(resolved);
      added.push(resolved);
      tokenMap.set(ref.token, resolved);
    }
  }
  if (tokenMap.size === 0) return { text: args.text, added };
  const nextLabels = labelAttachments(nextAttachments);
  const tokenByPath = new Map<string, string>();
  for (let index = 0; index < nextAttachments.length; index += 1) {
    const item = nextAttachments[index];
    const label = nextLabels[index];
    if (item && label && !tokenByPath.has(item.path)) tokenByPath.set(item.path, label.token);
  }
  const replacements = new Map<string, string>();
  for (const [sourceToken, resolved] of tokenMap) {
    const destToken = tokenByPath.get(resolved.path);
    if (destToken && destToken !== sourceToken) replacements.set(sourceToken, destToken);
  }
  return {
    text: rewritePastedAttachmentTokens(args.text, replacements),
    added,
  };
}
