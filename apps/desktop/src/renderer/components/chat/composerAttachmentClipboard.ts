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
    if (!replacements.has(match.token)) continue;
    const replacement = replacements.get(match.token) ?? "";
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
 *
 * Held (`ade-held:`) attachments always keep independent ownership across
 * composers: if the destination already owns that exact path we reuse it,
 * otherwise we allocate a fresh held copy and refuse to alias the source path
 * when the held budget or snapshot cannot hold an independent copy.
 */
export function restoreCopiedComposerAttachments(args: {
  text: string;
  refs: readonly ComposerClipboardAttachmentRef[];
  existingAttachments: readonly AgentChatFileRef[];
  maxAdded?: number;
}): {
  text: string;
  added: AgentChatFileRef[];
  dropped: AgentChatFileRef[];
  limitSkipped: AgentChatFileRef[];
} {
  const nextAttachments = [...args.existingAttachments];
  const added: AgentChatFileRef[] = [];
  const dropped: AgentChatFileRef[] = [];
  const limitSkipped: AgentChatFileRef[] = [];
  const tokenMap = new Map<string, AgentChatFileRef>();
  const removedTokens = new Set<string>();
  const maxAdded = typeof args.maxAdded === "number" && Number.isFinite(args.maxAdded)
    ? Math.max(0, Math.floor(args.maxAdded))
    : null;
  for (const ref of args.refs) {
    const entry = copiedComposerAttachments.get(ref.id);
    if (!entry) {
      // Cache miss (cross-window paste, post-reload, or >32-entry LRU eviction):
      // report it as dropped and strip the dead `[File #k: ...]` placeholder so
      // the caller warns the user instead of silently sending a broken token.
      const parsed = parseAttachmentTokens(ref.token)[0];
      const fallbackType: AgentChatFileRef["type"] = parsed?.kind === "image" ? "image" : "file";
      const fallbackName = parsed?.name?.trim() || (fallbackType === "image" ? "image" : "attachment");
      dropped.push({ type: fallbackType, path: fallbackName });
      removedTokens.add(ref.token);
      continue;
    }
    // Refresh LRU order on read so actively pasted attachments evict last.
    copiedComposerAttachments.delete(ref.id);
    copiedComposerAttachments.set(ref.id, entry);
    const existingSamePath = nextAttachments.find((candidate) => candidate.path === entry.attachment.path);
    if (existingSamePath) {
      tokenMap.set(ref.token, existingSamePath);
      continue;
    }
    if (maxAdded !== null && added.length >= maxAdded) {
      limitSkipped.push(entry.attachment);
      removedTokens.add(ref.token);
      continue;
    }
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
      // Never alias another composer's held path when an independent copy
      // cannot be kept: removing or sending the source chip would wipe both.
      if (!resolved) {
        dropped.push(entry.attachment);
        removedTokens.add(ref.token);
        continue;
      }
    } else {
      resolved = { ...entry.attachment };
    }
    const existing = nextAttachments.find((candidate) => candidate.path === resolved.path);
    if (existing) {
      tokenMap.set(ref.token, existing);
    } else {
      nextAttachments.push(resolved);
      added.push(resolved);
      tokenMap.set(ref.token, resolved);
    }
  }
  if (tokenMap.size === 0 && removedTokens.size === 0) {
    return { text: args.text, added, dropped, limitSkipped };
  }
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
  for (const token of removedTokens) {
    replacements.set(token, "");
  }
  return {
    text: rewritePastedAttachmentTokens(args.text, replacements),
    added,
    dropped,
    limitSkipped,
  };
}
