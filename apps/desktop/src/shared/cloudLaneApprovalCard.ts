/**
 * Shared contract for the DAEX Cloud lane-start approval card
 * (`providerMetadata.adeCloudLaneApproval`).
 *
 * The card always also sets `ADE_CLOUD_APPROVAL_METADATA_KEY: true` so every
 * build (old and new) treats it as a user-only consent card
 * (`isUserOnlyConsentCard`), and populates standard `questions[0].options` so
 * older apps that don't know this metadata still render "Start it" /
 * "Start the Mac" and Decline cleanly.
 */
import { normalizeCloudLinuxRefusedAt, type CloudAgentAlwaysAllowOs } from "./adeCloud";
import { BRAND } from "./brand";
import type { PendingInputRequest } from "./types/chat";

export const CLOUD_LANE_APPROVAL_METADATA_KEY = "adeCloudLaneApproval" as const;
export const CLOUD_LANE_APPROVAL_QUESTION_ID = "decision" as const;
/** The one-time question's size control. Left out of an answer: the size on the card. */
export const CLOUD_USE_SIZE_QUESTION_ID = "size" as const;

/** The account's one question about its Linux computers, and its three answers. */
export const CLOUD_USE_QUESTION = `Can agents use ${BRAND.CLOUD_NAME}?`;
export const CLOUD_USE_YES = "Yes, when they need it";
export const CLOUD_USE_ONCE = "Only this time";
export const CLOUD_USE_NO = "No, only my computers";
/** "No, only my computers" as the card sends it. "Only this time" is `yes`, "Yes, when they need it" is `always_all`. */
export const CLOUD_USE_NO_VALUE = "never" as const;

export type CloudLaneApprovalAlwaysOptionValue = "always_agent" | "always_project" | "always_all";
export type CloudLaneApprovalOptionValue = "yes" | typeof CLOUD_USE_NO_VALUE | CloudLaneApprovalAlwaysOptionValue;

export type CloudLaneApprovalAlwaysOption = {
  value: CloudLaneApprovalAlwaysOptionValue;
  label: string;
  hint?: string | null;
};

/** One size the one-time question offers. `rate`: its cost in the account's own unit words. */
export type CloudUseSize = { id: string; label: string; specs: string; rate: string };

/**
 * On the account's one question ("Can agents use DAEX Cloud?"). An older app
 * doesn't read it: it draws the same card as a start card, with "Only this
 * time" and "Yes, when they need it", and its Decline only closes the card.
 */
export type CloudUseQuestionDetails = {
  /** The chat whose agent asked: a helper's question shows in its Lead's chat. */
  askerChatId: string;
  /** Which start it is for, so "Only this time" covers that one alone, also after a restart. */
  startKey?: string | null;
  /** Which account it is for (a mark, not its id): an answer under another one is refused. */
  account?: string | null;
  /** The account's last "no" when the card opened: a newer one, or a yes, answers the card after a restart too. */
  lastNoAt?: number | null;
  /** The helper's name, when the card shows in another chat than its own. */
  askerName?: string | null;
  /** The agent's own reason, in its words. */
  why?: string | null;
  /** The lane or task it is for. */
  task?: string | null;
  /** "120 credits left". Left out when the account couldn't say. */
  creditsLeft?: string | null;
  sizes: CloudUseSize[];
  /** The size it starts at, one of `sizes`. */
  size?: string | null;
  /** The bigger sizes that start may move to by itself, with their rates. Not for a size the person picks. */
  sizeNote?: string | null;
};

export type CloudLaneApprovalCardMetadata = {
  v: 1;
  os: CloudAgentAlwaysAllowOs;
  question: string;
  /** Concise computer specs and credit rate. */
  specsLine: string;
  /** Optional extra detail (auto-size note for default Small, or Mac drive keep note). */
  detailLine?: string | null;
  /** Primary one-time confirm button label ("Start it" / "Start the Mac"). */
  confirmLabel: string;
  /** When shown because a limit blocked an already-allowed start, explains why. */
  limitNotice?: string | null;
  /** Secondary always-allow options (empty when already covered and blocked by a limit). */
  alwaysAllowOptions: CloudLaneApprovalAlwaysOption[];
  /** Plain-language explanation of what always-allow covers (explicit about Mac credits). */
  alwaysAllowNote: string;
  /** Set on the account's one question. */
  agentUse?: CloudUseQuestionDetails;
};

const ALWAYS_VALUES: ReadonlySet<string> = new Set<CloudLaneApprovalAlwaysOptionValue>([
  "always_agent",
  "always_project",
  "always_all",
]);

export function isCloudLaneApprovalAlwaysValue(value: unknown): value is CloudLaneApprovalAlwaysOptionValue {
  return typeof value === "string" && ALWAYS_VALUES.has(value);
}

const line = (value: unknown, max: number): string | null =>
  typeof value === "string" && value.trim() ? value.trim().slice(0, max) : null;

function readAgentUse(raw: unknown): CloudUseQuestionDetails | null {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return null;
  const entry = raw as Record<string, unknown>;
  const askerChatId = line(entry.askerChatId, 200);
  if (!askerChatId) return null;
  const sizes: CloudUseSize[] = [];
  for (const item of Array.isArray(entry.sizes) ? entry.sizes.slice(0, 12) : []) {
    const size = (item ?? {}) as Record<string, unknown>;
    const id = line(size.id, 40);
    const label = line(size.label, 60);
    if (id && label) sizes.push({ id, label, specs: line(size.specs, 80) ?? "", rate: line(size.rate, 80) ?? "" });
  }
  return {
    askerChatId,
    startKey: line(entry.startKey, 1_000),
    account: line(entry.account, 64),
    lastNoAt: normalizeCloudLinuxRefusedAt(entry.lastNoAt),
    askerName: line(entry.askerName, 120),
    why: line(entry.why, 200),
    task: line(entry.task, 120),
    creditsLeft: line(entry.creditsLeft, 60),
    sizes,
    size: sizes.find((size) => size.id === entry.size)?.id ?? sizes[0]?.id ?? null,
    sizeNote: line(entry.sizeNote, 300),
  };
}

/** The account's one question, on screen without holding the chat: it stays open when the turn ends. */
export function isCloudUseQuestionCard(request: Pick<PendingInputRequest, "providerMetadata" | "blocking"> | null | undefined): boolean {
  return request?.blocking === false && readCloudLaneApprovalCard(request)?.agentUse != null;
}

/** Parses `providerMetadata.adeCloudLaneApproval`, or returns null when absent/invalid. */
export function readCloudLaneApprovalCard(
  request: Pick<PendingInputRequest, "providerMetadata"> | null | undefined,
): CloudLaneApprovalCardMetadata | null {
  const raw = request?.providerMetadata?.[CLOUD_LANE_APPROVAL_METADATA_KEY];
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return null;
  const entry = raw as Record<string, unknown>;
  if (entry.v !== 1) return null;
  const os = entry.os === "mac" ? "mac" : entry.os === "linux" ? "linux" : entry.os === "iphone" ? "iphone" : null;
  const question = typeof entry.question === "string" ? entry.question.trim() : "";
  const specsLine = typeof entry.specsLine === "string" ? entry.specsLine.trim() : "";
  const confirmLabel = typeof entry.confirmLabel === "string" ? entry.confirmLabel.trim() : "";
  const alwaysAllowNote = typeof entry.alwaysAllowNote === "string" ? entry.alwaysAllowNote.trim() : "";
  if (!os || !question || !confirmLabel) return null;

  const rawOptions = Array.isArray(entry.alwaysAllowOptions) ? entry.alwaysAllowOptions : [];
  const alwaysAllowOptions: CloudLaneApprovalAlwaysOption[] = [];
  for (const item of rawOptions) {
    if (!item || typeof item !== "object" || Array.isArray(item)) continue;
    const option = item as Record<string, unknown>;
    if (!isCloudLaneApprovalAlwaysValue(option.value)) continue;
    const label = typeof option.label === "string" ? option.label.trim() : "";
    if (!label) continue;
    const hint = typeof option.hint === "string" && option.hint.trim() ? option.hint.trim() : null;
    alwaysAllowOptions.push({ value: option.value, label, ...(hint ? { hint } : {}) });
  }

  const detailLine = typeof entry.detailLine === "string" && entry.detailLine.trim() ? entry.detailLine.trim() : null;
  const agentUse = readAgentUse(entry.agentUse);
  const limitNotice = typeof entry.limitNotice === "string" && entry.limitNotice.trim() ? entry.limitNotice.trim() : null;

  return {
    v: 1,
    os,
    question,
    specsLine,
    ...(detailLine ? { detailLine } : {}),
    confirmLabel,
    ...(limitNotice ? { limitNotice } : {}),
    alwaysAllowOptions,
    alwaysAllowNote,
    ...(agentUse ? { agentUse } : {}),
  };
}
