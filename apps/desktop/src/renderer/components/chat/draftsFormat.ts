import type { AgentChatFileRef, DraftEntry, DraftStatus } from "../../../shared/types";
import { parseMessageAuthor } from "../../../shared/messageAuthor";

/**
 * The draft list's pure presentation helpers: text shaping, relative time, and
 * the one line that states a row's status. Kept out of the panel component so
 * the component is about behaviour and this is about wording.
 */

const DRAFT_SNIPPET_MAX_CHARS = 110;

export function promptSnippet(text: string): string {
  const normalized = text.trim().replace(/\s+/g, " ");
  if (normalized.length <= DRAFT_SNIPPET_MAX_CHARS) return normalized;
  return `${normalized.slice(0, DRAFT_SNIPPET_MAX_CHARS)}…`;
}

export function relativeTime(iso: string): string {
  const timestamp = Date.parse(iso);
  if (!Number.isFinite(timestamp)) return "";
  const seconds = Math.max(0, Math.round((Date.now() - timestamp) / 1000));
  if (seconds < 45) return "now";
  const minutes = Math.round(seconds / 60);
  if (minutes < 60) return `${minutes}m`;
  const hours = Math.round(minutes / 60);
  if (hours < 24) return `${hours}h`;
  const days = Math.round(hours / 24);
  return `${days}d`;
}

import { wallClockAsUtc } from "../../../shared/formatting";

const CLOCK_TIME_FORMATTER = new Intl.DateTimeFormat(undefined, { hour: "numeric", minute: "2-digit", timeZone: "UTC" });
const SHORT_DATE_FORMATTER = new Intl.DateTimeFormat(undefined, { month: "short", day: "numeric", timeZone: "UTC" });

/** "9:00 AM", "9:00 AM tomorrow", or a date once it is further out. */
export function fireTimeLabel(iso: string | null | undefined): string {
  if (!iso) return "";
  const fireAt = Date.parse(iso);
  if (!Number.isFinite(fireAt)) return "";
  const when = new Date(fireAt);
  const utcWhen = wallClockAsUtc(when);
  const clock = CLOCK_TIME_FORMATTER.format(utcWhen);
  const dayKey = (date: Date) => `${date.getFullYear()}-${date.getMonth()}-${date.getDate()}`;
  const today = new Date();
  const tomorrow = new Date(today.getTime() + 24 * 60 * 60 * 1000);
  if (dayKey(when) === dayKey(today)) return clock;
  if (dayKey(when) === dayKey(tomorrow)) return `${clock} tomorrow`;
  const date = SHORT_DATE_FORMATTER.format(utcWhen);
  return `${date}, ${clock}`;
}

export function providerLabel(entry: DraftEntry): string | null {
  const provider = entry.provider?.trim();
  if (!provider) return null;
  return provider.charAt(0).toUpperCase() + provider.slice(1);
}

export function attachmentName(path: string): string {
  return path.split(/[/\\]/).pop() || path;
}

export function sameAttachment(left: AgentChatFileRef, right: AgentChatFileRef): boolean {
  return left.path === right.path
    && left.type === right.type
    && (left.type !== "image-url" || right.type !== "image-url" || left.url === right.url);
}

export function draftAttachments(entry: DraftEntry): AgentChatFileRef[] {
  return entry.attachments ?? [];
}

export function isDraftableAttachment(attachment: AgentChatFileRef): boolean {
  return attachment.type === "image" || attachment.type === "image-url";
}

export function base64FromDataUrl(dataUrl: string): string {
  const separator = dataUrl.indexOf(",");
  if (separator < 0 || !/;base64$/i.test(dataUrl.slice(0, separator))) {
    throw new Error("The attached image could not be prepared for saving.");
  }
  const base64 = dataUrl.slice(separator + 1);
  if (!base64) throw new Error("The attached image is empty.");
  return base64;
}

export function draftEntryLabel(entry: DraftEntry, attachments: AgentChatFileRef[]): string {
  const snippet = promptSnippet(entry.text);
  if (snippet) return snippet;
  if (attachments.length === 1) return attachmentName(attachments[0]!.path);
  const attachmentCount = draftAttachmentCount(entry);
  return attachmentCount === 1 ? "1 image" : `${attachmentCount} images`;
}

export function draftAttachmentCount(entry: DraftEntry): number {
  return entry.attachmentCount ?? draftAttachments(entry).length;
}

export function draftAttachmentsUnavailable(entry: DraftEntry): boolean {
  return entry.attachmentsAvailable === false && draftAttachmentCount(entry) > 0;
}

export function isScheduledEntry(entry: DraftEntry): boolean {
  return entry.kind === "scheduled";
}

/** A send the user has to act on: it could not go out, or it never happened. */
export function needsAttention(entry: DraftEntry): boolean {
  return entry.status === "blocked" || entry.status === "missed";
}

export function isPendingSchedule(entry: DraftEntry): boolean {
  return entry.status === "scheduled" || entry.status === "sending" || entry.status === "blocked";
}

/** What a row says on its second line. Never blank: it is the row's status. */
export function draftMetaLine(entry: DraftEntry): string {
  if (needsAttention(entry)) return entry.lastError?.trim() || "Could not be sent.";
  if (isScheduledEntry(entry)) {
    const status: DraftStatus = entry.status ?? "scheduled";
    if (status === "sent") return `Sent ${relativeTime(entry.firedAt ?? entry.scheduledAt ?? entry.createdAt)}`;
    if (status === "cancelled") return "Cancelled";
    if (status === "sending") return "Sending now…";
    const fireTime = fireTimeLabel(entry.scheduledAt);
    return fireTime ? `Sends ${fireTime}` : "Scheduled";
  }
  // Lane sharing: a guest's draft names its author (set by the host); only the owner sends it.
  const author = parseMessageAuthor(entry.author);
  const when = relativeTime(entry.updatedAt ?? entry.createdAt);
  return author?.kind === "guest" ? `From ${author.name?.trim() || "a guest"} · ${when}` : when;
}

/** A finished scheduled send: it went out or was cancelled. Kept as history. */
export function isFinishedSend(entry: DraftEntry): boolean {
  return isScheduledEntry(entry) && (entry.status === "sent" || entry.status === "cancelled");
}

/**
 * Whether the runtime lets this row go into a composer (`claimDraft`). An armed,
 * blocked or missed send is refused there, so the UI never offers it.
 */
export function isAttachableEntry(entry: DraftEntry): boolean {
  return !isScheduledEntry(entry) || isFinishedSend(entry);
}

export type DraftSectionKey = "needs-you" | "scheduled" | "drafts" | "finished";

export type DraftSection = {
  key: DraftSectionKey;
  label: string;
  entries: DraftEntry[];
};

const DRAFT_SECTION_LABELS: Record<DraftSectionKey, string> = {
  "needs-you": "Needs you",
  scheduled: "Scheduled sends",
  drafts: "Unsent drafts",
  finished: "Sent and cancelled",
};

export function draftSectionKey(entry: DraftEntry): DraftSectionKey {
  if (needsAttention(entry)) return "needs-you";
  if (isFinishedSend(entry)) return "finished";
  if (isScheduledEntry(entry)) return "scheduled";
  return "drafts";
}

/**
 * The list in the order a person reads it: what needs them, then what goes out
 * next (soonest first), then unsent text, then history. Empty sections are left
 * out. Every other section keeps the runtime's newest-first order.
 */
export function groupDraftEntries(entries: readonly DraftEntry[]): DraftSection[] {
  const buckets: Record<DraftSectionKey, DraftEntry[]> = {
    "needs-you": [],
    scheduled: [],
    drafts: [],
    finished: [],
  };
  for (const entry of entries) buckets[draftSectionKey(entry)].push(entry);
  const fireAt = (entry: DraftEntry) => {
    const parsed = Date.parse(entry.scheduledAt ?? "");
    return Number.isFinite(parsed) ? parsed : Number.POSITIVE_INFINITY;
  };
  buckets.scheduled.sort((left, right) => fireAt(left) - fireAt(right));
  return (["needs-you", "scheduled", "drafts", "finished"] as const)
    .filter((key) => buckets[key].length > 0)
    .map((key) => ({ key, label: DRAFT_SECTION_LABELS[key], entries: buckets[key] }));
}

/** Case-insensitive match on the prompt, its images' names, provider and model. */
export function draftMatchesQuery(entry: DraftEntry, query: string): boolean {
  const needle = query.trim().toLowerCase();
  if (!needle) return true;
  const haystack = [
    entry.text,
    entry.provider ?? "",
    entry.modelId ?? entry.model ?? "",
    ...draftAttachments(entry).map((attachment) => attachmentName(attachment.path)),
  ].join("\n").toLowerCase();
  return haystack.includes(needle);
}

/** The fields that change when another device edits, sends or re-arms a row. */
export function draftEntrySignature(entry: DraftEntry): string {
  return [
    entry.text,
    entry.kind ?? "",
    entry.status ?? "",
    entry.scheduledAt ?? "",
    entry.updatedAt ?? "",
    entry.lastError ?? "",
    entry.firedAt ?? "",
    String(draftAttachmentCount(entry)),
    String(entry.attachmentsAvailable ?? ""),
  ].join("\u0000");
}

/** The kind label a row or the opened draft shows. */
export function draftKindLabel(entry: DraftEntry): string {
  if (needsAttention(entry)) return entry.status === "missed" ? "Missed send" : "Blocked send";
  if (isFinishedSend(entry)) return entry.status === "sent" ? "Sent" : "Cancelled send";
  if (isScheduledEntry(entry)) return "Scheduled send";
  return "Draft";
}
