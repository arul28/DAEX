import { AdeExpectedError } from "./expectedError";
import { compareTextNatural } from "./formatting";
import { compareBySortMode, compareDescNullsLast, type WorkLaneSortMode } from "./workSort";
import type { PrSummary } from "./types/prs";
import type { LaneSummary } from "./types/lanes";
import type { TerminalSessionSummary } from "./types/sessions";

/**
 * Workstream Group metadata attached directly to a session (`terminal_sessions.work_group_json`).
 *
 * Decentralized by design: there is no central groups table to replicate across
 * machines or projects. Two threads on different machines join the same group
 * simply by carrying the same `id`.
 */
export type SessionWorkGroup = {
  id: string;
  name: string;
  icon?: string | null;
  color?: string | null;
};

export const UNGROUPED_WORK_GROUP_KEY = "__ungrouped__";

export function isLaneStatusDirty(
  lane?: Pick<LaneSummary, "status"> | null,
): boolean {
  const status = lane?.status;
  if (!status) return false;
  return Boolean(
    status.dirty
    || (status.changedFileCount ?? 0) > 0
    || (status.staged ?? 0) > 0
    || (status.unstaged ?? 0) > 0
    || (status.untracked ?? 0) > 0,
  );
}

/**
 * Canonical cross-machine identity key for a Workstream Group.
 *
 * Two machines that independently created a group with the same name (e.g.
 * `grp_daex-cloud-machine-cards_x2n537qu` on Windows and
 * `grp_daex_cloud_machine_cards` on Mac) normalize to the same key so they
 * render, filter, and edit as one unified group instead of splitting in two.
 */
export function workGroupCanonicalKey(
  group: Pick<SessionWorkGroup, "id" | "name"> | null | undefined,
): string | null {
  if (!group) return null;
  const normalizedName = normalizeWorkGroupName(group.name)?.toLowerCase();
  if (normalizedName) return `name:${normalizedName}`;
  const normalizedId = normalizeWorkGroupId(group.id);
  return normalizedId ? `id:${normalizedId}` : null;
}

/** Non-null canonical key for a Workstream Group (falls back to raw `group.id`). */
export function workGroupKey(group: Pick<SessionWorkGroup, "id" | "name">): string {
  return workGroupCanonicalKey(group) ?? group.id;
}

export function sameWorkGroup(
  a: Pick<SessionWorkGroup, "id" | "name"> | null | undefined,
  b: Pick<SessionWorkGroup, "id" | "name"> | null | undefined,
): boolean {
  if (!a || !b) return false;
  if (a.id === b.id) return true;
  const keyA = workGroupCanonicalKey(a);
  return Boolean(keyA && keyA === workGroupCanonicalKey(b));
}

export function collectWorkGroups(
  sessions: ReadonlyArray<Pick<TerminalSessionSummary, "workGroup">>,
): SessionWorkGroup[] {
  const byKey = new Map<string, SessionWorkGroup>();
  for (const session of sessions) {
    const g = session.workGroup;
    if (!g) continue;
    const key = workGroupCanonicalKey(g) ?? g.id;
    const existing = byKey.get(key);
    if (!existing) {
      byKey.set(key, g);
    } else {
      const deterministicId = createSessionWorkGroupId(existing.name);
      const preferredId = existing.id === deterministicId
        ? existing.id
        : g.id === deterministicId
          ? g.id
          : existing.id;
      byKey.set(key, {
        id: preferredId,
        name: existing.name,
        icon: existing.icon ?? g.icon ?? null,
        color: existing.color ?? g.color ?? null,
      });
    }
  }
  return [...byKey.values()].sort((a, b) => a.name.localeCompare(b.name));
}

export type WorkGroupSummary = {
  group: SessionWorkGroup;
  sessionIds: string[];
  activeCount: number;
  totalCount: number;
};

export const WORK_GROUP_ICON_KEYS = [
  "layers",
  "shield",
  "flame",
  "palette",
  "rocket",
  "bug",
  "cloud",
  "wrench",
  "sparkle",
  "compass",
  "bolt",
  "folder",
] as const;

export type WorkGroupIconKey = (typeof WORK_GROUP_ICON_KEYS)[number];

export const WORK_GROUP_COLOR_KEYS = [
  "indigo",
  "violet",
  "blue",
  "cyan",
  "emerald",
  "amber",
  "orange",
  "rose",
] as const;

export type WorkGroupColorKey = (typeof WORK_GROUP_COLOR_KEYS)[number];

export const WORK_GROUP_COLOR_HEX: Record<WorkGroupColorKey, string> = {
  indigo: "#6366f1",
  violet: "#8b5cf6",
  blue: "#3b82f6",
  cyan: "#06b6d4",
  emerald: "#10b981",
  amber: "#f59e0b",
  orange: "#f97316",
  rose: "#f43f5e",
};

const WORK_GROUP_ID_PATTERN = /^[a-zA-Z0-9_-]{1,64}$/;
const MAX_WORK_GROUP_NAME_CHARS = 80;
const CONTROL_CHAR_PATTERN = /[\u0000-\u001f\u007f]/g;

export function normalizeWorkGroupId(raw: unknown): string | null {
  if (typeof raw !== "string") return null;
  const trimmed = raw.trim();
  if (!trimmed || !WORK_GROUP_ID_PATTERN.test(trimmed)) return null;
  return trimmed;
}

export function normalizeWorkGroupName(raw: unknown): string | null {
  if (typeof raw !== "string") return null;
  const cleaned = raw.replace(CONTROL_CHAR_PATTERN, " ").replace(/\s+/g, " ").trim();
  if (!cleaned) return null;
  return cleaned.slice(0, MAX_WORK_GROUP_NAME_CHARS);
}

export function normalizeWorkGroupIcon(raw: unknown): string | null {
  if (typeof raw !== "string") return null;
  const trimmed = raw.trim().toLowerCase();
  if (!trimmed || trimmed.length > 32) return null;
  return trimmed.replace(/[^a-z0-9_-]/g, "") || null;
}

export function normalizeWorkGroupColor(raw: unknown): string | null {
  if (typeof raw !== "string") return null;
  const trimmed = raw.trim().toLowerCase();
  if (!trimmed) return null;
  if ((WORK_GROUP_COLOR_KEYS as readonly string[]).includes(trimmed)) return trimmed;
  if (/^#[0-9a-f]{6}$/i.test(trimmed)) return trimmed;
  return null;
}

export function resolveWorkGroupAccentColor(color: string | null | undefined): string | null {
  if (!color) return null;
  const key = color.trim().toLowerCase();
  if (key in WORK_GROUP_COLOR_HEX) {
    return WORK_GROUP_COLOR_HEX[key as WorkGroupColorKey];
  }
  if (/^#[0-9a-f]{6}$/i.test(key)) return key;
  return null;
}

export function normalizeSessionWorkGroup(raw: unknown): SessionWorkGroup | null {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return null;
  const record = raw as Record<string, unknown>;
  const id = normalizeWorkGroupId(record.id);
  const name = normalizeWorkGroupName(record.name);
  if (!id || !name) return null;
  const icon = normalizeWorkGroupIcon(record.icon);
  const color = normalizeWorkGroupColor(record.color);
  return {
    id,
    name,
    ...(icon ? { icon } : {}),
    ...(color ? { color } : {}),
  };
}

/**
 * The `workGroup` a caller sent with a new chat: a group, `null` to leave the
 * chat ungrouped (its parent's group is not inherited), or `undefined` when the
 * caller said nothing. A malformed value is refused, never dropped: a dropped
 * one would put the chat in its parent's group.
 */
export function readRequestedWorkGroup(raw: unknown): SessionWorkGroup | null | undefined {
  if (raw === undefined || raw === null) return raw;
  const group = normalizeSessionWorkGroup(raw);
  if (!group) {
    throw new AdeExpectedError("Invalid workGroup: pass { id, name } with non-empty strings, or null to leave ungrouped.", "user");
  }
  return group;
}

/** The group as it leaves this machine for the account: its name without secrets, like a chat's title. */
export function redactedWorkGroup(group: SessionWorkGroup | null | undefined, redact: (text: string) => string): SessionWorkGroup | null {
  return group ? normalizeSessionWorkGroup({ ...group, name: redact(group.name) }) : null;
}

export function parseSessionWorkGroupJson(raw: string | null | undefined): SessionWorkGroup | null {
  if (!raw || typeof raw !== "string") return null;
  const trimmed = raw.trim();
  if (!trimmed) return null;
  try {
    return normalizeSessionWorkGroup(JSON.parse(trimmed));
  } catch {
    return null;
  }
}

export function serializeSessionWorkGroup(group: SessionWorkGroup | null | undefined): string | null {
  const normalized = normalizeSessionWorkGroup(group);
  if (!normalized) return null;
  return JSON.stringify(normalized);
}

export function fnv1aHashHex(input: string): string {
  // Two independent 32-bit FNV-1a passes -> 12-char hex (48 bits) deterministic
  // hash of the full normalized name, avoiding collisions on non-Latin text,
  // punctuation differences, or long names sharing a prefix.
  let h1 = 0x811c9dc5;
  let h2 = 0x01000193;
  for (let i = 0; i < input.length; i += 1) {
    const code = input.charCodeAt(i);
    h1 ^= code;
    h1 = Math.imul(h1, 0x01000193);
    h2 ^= code ^ ((i + 1) & 0xff);
    h2 = Math.imul(h2, 0x85ebca6b);
  }
  return (h1 >>> 0).toString(16).padStart(8, "0") + ((h2 >>> 0) & 0xffff).toString(16).padStart(4, "0");
}

/**
 * Deterministic id for a Workstream Group name (`grp_<slug>_<hash12>`), so two
 * machines or agents naming the same workstream converge on the exact same id
 * without colliding on non-Latin names, punctuation, or long shared prefixes.
 * An explicit `randomSuffix` overrides the hash when callers need a distinct id.
 */
export function createSessionWorkGroupId(name: string, randomSuffix?: string): string {
  const normalized = normalizeWorkGroupName(name)?.toLowerCase() ?? name.trim().toLowerCase();
  const slug = normalized
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "")
    .slice(0, 36) || "group";
  if (randomSuffix) {
    const suffix = randomSuffix.replace(/[^a-z0-9]/gi, "").slice(0, 8);
    if (suffix) return `grp_${slug}_${suffix}`.slice(0, 64);
  }
  const hash = fnv1aHashHex(normalized);
  return `grp_${slug}_${hash}`.slice(0, 64);
}

export type WorkGroupMemberFocusInput = {
  /** Actively running (or active PR watch without an overdue wake). */
  isRunning: boolean;
  /** Waiting on subagents, a pending scheduled wake, or own launched work. */
  isWaiting: boolean;
  /** Needs the user right now (needs_you, unacknowledged failure, stale/stalled, overdue wake, or pinned lane). */
  holdsOut: boolean;
};

/**
 * Focus-mode folding rule for a Workstream Group, matching normal-lane folding
 * (`summarizeLaneFocus`: "Done is not a request"):
 * - Any live member that holds out (`needs_you`, unacknowledged failure,
 *   stale/stalled, overdue wake, a nested child holding out, or membership in a
 *   pinned lane) keeps the whole group anchored upstairs.
 * - Running and Waiting agent members (including coordinators lifted to Waiting
 *   by busy subagents, pending scheduled wakes, or `awaitingOwnWorkAt`) count as busy.
 * - Cleanly finished / stopped / ended sibling chats do NOT hold a busy group
 *   out of Working.
 * - A group with zero busy agents (e.g. empty or all Done) stays upstairs in
 *   Active so the user sees finished work.
 */
export function workGroupFolds(
  members: readonly WorkGroupMemberFocusInput[],
): boolean {
  let hasBusy = false;
  for (const member of members) {
    if (member.holdsOut) return false;
    if (member.isRunning || member.isWaiting) hasBusy = true;
  }
  return hasBusy;
}

export type WorkGroupOrderInput = {
  canonicalKey: string;
  name: string;
  /** True when the group contains at least one pinned lane. */
  hasPinnedLane: boolean;
  /** Newest valid `startedAt` timestamp (ms) across the group's members, or null if none. */
  createdMs: number | null;
  /** Newest valid activity timestamp (ms) across the group's members, or null if none. */
  latestMs: number | null;
};

export type WorkGroupLaneClusterOrderInput = {
  laneKey: string;
  laneName: string;
  lanePinned: boolean;
  /** Newest valid `startedAt` timestamp (ms) in this lane cluster, or null if none. */
  createdMs: number | null;
  /** Newest valid activity timestamp (ms) in this lane cluster, or null if none. */
  latestMs: number | null;
};

export type WorkGroupMemberOrderInput = {
  id: string;
  pinned?: boolean | null;
  /** Parsed `startedAt` timestamp (ms), or null if absent/invalid. */
  startedAtMs: number | null;
};

/**
 * Total, deterministic comparator for Workstream Groups within the same shelf:
 * 1. Groups containing a pinned lane sort above unpinned groups.
 * 2. Active sort mode:
 *    - `"created"` (default) and `"manual"`: `createdMs` desc (immune to live
 *      streaming `lastActivityAt` ticks).
 *    - `"name"`: natural case-insensitive name order (`compareTextNatural`).
 *    - `"activity"`: `latestMs` desc (explicit opt-in only).
 * 3. Deterministic tie-breakers: `createdMs` desc -> natural name -> `canonicalKey`.
 */
export function compareWorkGroupOrder(
  a: WorkGroupOrderInput,
  b: WorkGroupOrderInput,
  mode: WorkLaneSortMode,
): number {
  if (a.hasPinnedLane !== b.hasPinnedLane) {
    return a.hasPinnedLane ? -1 : 1;
  }

  const modeDelta = compareBySortMode(a, b, mode);
  if (modeDelta !== 0) return modeDelta;

  const createdDelta = compareDescNullsLast(a.createdMs, b.createdMs);
  if (createdDelta !== 0) return createdDelta;

  const nameDelta = compareTextNatural(a.name, b.name);
  if (nameDelta !== 0) return nameDelta;

  return a.canonicalKey.localeCompare(b.canonicalKey);
}

/**
 * Total, deterministic comparator for lane clusters inside a Workstream Group
 * so cluster order never depends on which sidebar shelf a lane currently sits in:
 * 1. Pinned lanes first.
 * 2. Active sort mode (`"created"`/`"manual"`: newest cluster `startedAt` desc;
 *    `"name"`: natural lane name; `"activity"`: cluster `latestMs` desc).
 * 3. Deterministic tie-breakers: cluster `createdMs` desc -> `laneKey` asc.
 */
export function compareWorkGroupLaneClusterOrder(
  a: WorkGroupLaneClusterOrderInput,
  b: WorkGroupLaneClusterOrderInput,
  mode: WorkLaneSortMode,
): number {
  if (a.lanePinned !== b.lanePinned) {
    return a.lanePinned ? -1 : 1;
  }

  const modeDelta = compareBySortMode(
    { name: a.laneName, createdMs: a.createdMs, latestMs: a.latestMs },
    { name: b.laneName, createdMs: b.createdMs, latestMs: b.latestMs },
    mode,
  );
  if (modeDelta !== 0) return modeDelta;

  const createdDelta = compareDescNullsLast(a.createdMs, b.createdMs);
  if (createdDelta !== 0) return createdDelta;

  return a.laneKey.localeCompare(b.laneKey);
}

/**
 * Total, deterministic comparator for sessions inside a Workstream Group lane
 * cluster (or flat quiet list):
 * 1. Pinned chats first.
 * 2. `startedAt` desc (newest created first; immune to live streaming ticks).
 * 3. `id` asc.
 */
export function compareWorkGroupMemberOrder(
  a: WorkGroupMemberOrderInput,
  b: WorkGroupMemberOrderInput,
): number {
  const aPinned = Boolean(a.pinned);
  const bPinned = Boolean(b.pinned);
  if (aPinned !== bPinned) return aPinned ? -1 : 1;

  const startedDelta = compareDescNullsLast(a.startedAtMs, b.startedAtMs);
  if (startedDelta !== 0) return startedDelta;

  return a.id.localeCompare(b.id);
}

/**
 * Deterministic, zero-LLM follow-up classification for sessions whose linked PR
 * has already merged.
 */
export type MergedPrFollowUpKind =
  | "none"
  | "clean_done"
  | "optional_followup"
  | "required_followup";

export type MergedPrFollowUpInfo = {
  kind: MergedPrFollowUpKind;
  label: string | null;
  reason: string | null;
};

/**
 * Optional Jev-judged follow-up verdict projected onto a session in memory.
 * Overrides regex heuristics when present for the same merged PR (deterministic
 * blockers like dirty worktrees, live turns, and attention requests still win).
 */
export type SessionPrFollowUpVerdict = {
  kind: Exclude<MergedPrFollowUpKind, "none">;
  prNumber: number | null;
  label?: string | null;
  updatedAt: string;
};

const CLEAN_DONE_CUE =
  /\b(?:done-clean|safe to delete|nothing in (?:them|it|this lane) is still needed|no further action(?: is)? needed|cleanup done|nothing remains|all clean|fully shipped)\b/i;

const REQUIRED_POST_MERGE_CUE =
  /\b(?:building on ci|once it publishes|update your desktop|wake [a-z0-9]{6,}|resume your chat|post-merge|verify (?:in )?prod|run (?:the )?migration|still needs to be|blocked on|next:\s*\S)/i;

const OPTIONAL_FOLLOWUP_CUE =
  /\b(?:let me know if|want me to|would you like me to|optional:|follow[- ]?up|leftover|deferred|exception is|not in this pr|still ununified|spin off|next video|cut a fresh)\b/i;

function clipInline(text: string | null | undefined, maxChars: number): string | null {
  if (!text) return null;
  const cleaned = text.replace(/\s+/g, " ").trim();
  if (!cleaned) return null;
  return cleaned.length > maxChars ? `${cleaned.slice(0, maxChars - 1).trimEnd()}…` : cleaned;
}

function extractFollowUpSnippet(
  statusNote: string | null | undefined,
  lastOutputPreview: string | null | undefined,
  fallback: string,
): string {
  const note = clipInline(statusNote, 76);
  const preview = clipInline(lastOutputPreview, 100);
  if (preview && (OPTIONAL_FOLLOWUP_CUE.test(preview) || REQUIRED_POST_MERGE_CUE.test(preview) || preview.endsWith("?"))) {
    return preview;
  }
  if (note && (OPTIONAL_FOLLOWUP_CUE.test(note) || REQUIRED_POST_MERGE_CUE.test(note))) {
    return note;
  }
  return note || preview || fallback;
}

export function classifyMergedPrFollowUp(args: {
  prState?: string | null;
  prNumber?: number | null;
  laneIsDirty?: boolean;
  hasActiveWork?: boolean;
  attentionRequestedAt?: string | null;
  attentionMessage?: string | null;
  statusNote?: string | null;
  lastOutputPreview?: string | null;
  jevVerdict?: SessionPrFollowUpVerdict | null;
}): MergedPrFollowUpInfo {
  if (args.prState !== "merged") {
    return { kind: "none", label: null, reason: null };
  }
  const prTag = args.prNumber ? `PR #${args.prNumber}` : "PR";
  if (args.laneIsDirty) {
    return {
      kind: "required_followup",
      label: `${prTag} merged · uncommitted changes in lane`,
      reason: "dirty_worktree",
    };
  }
  if (args.hasActiveWork) {
    return {
      kind: "required_followup",
      label: clipInline(args.statusNote, 72) || `${prTag} merged · active post-merge work`,
      reason: "active_work",
    };
  }
  if (args.attentionRequestedAt) {
    return {
      kind: "required_followup",
      label: clipInline(args.attentionMessage, 76) || `${prTag} merged · waiting on you`,
      reason: "attention_requested",
    };
  }

  // Honor a Jev verdict for this exact PR when available; fall back cleanly to
  // deterministic cues when Jev returned null, is disabled, or hasn't judged yet.
  if (
    args.jevVerdict
    && (args.jevVerdict.prNumber == null || args.prNumber == null || args.jevVerdict.prNumber === args.prNumber)
  ) {
    if (args.jevVerdict.kind === "clean_done") {
      return {
        kind: "clean_done",
        label: args.jevVerdict.label || `${prTag} merged · ready to settle`,
        reason: "jev_clean_done",
      };
    }
    if (args.jevVerdict.kind === "required_followup") {
      return {
        kind: "required_followup",
        label: args.jevVerdict.label || extractFollowUpSnippet(args.statusNote, args.lastOutputPreview, `${prTag} merged · post-merge step pending`),
        reason: "jev_required_followup",
      };
    }
    return {
      kind: "optional_followup",
      label: args.jevVerdict.label || extractFollowUpSnippet(args.statusNote, args.lastOutputPreview, `${prTag} merged · optional follow-up`),
      reason: "jev_optional_followup",
    };
  }

  const combined = `${args.statusNote ?? ""}\n${args.lastOutputPreview ?? ""}`.trim();
  if (combined && REQUIRED_POST_MERGE_CUE.test(combined)) {
    return {
      kind: "required_followup",
      label: extractFollowUpSnippet(args.statusNote, args.lastOutputPreview, `${prTag} merged · post-merge step pending`),
      reason: "post_merge_step",
    };
  }
  if (combined && CLEAN_DONE_CUE.test(combined)) {
    return {
      kind: "clean_done",
      label: `${prTag} merged · ready to settle`,
      reason: "clean_confirmation",
    };
  }
  const previewTrimmed = (args.lastOutputPreview ?? "").trim();
  if (combined && (OPTIONAL_FOLLOWUP_CUE.test(combined) || previewTrimmed.endsWith("?"))) {
    return {
      kind: "optional_followup",
      label: extractFollowUpSnippet(args.statusNote, args.lastOutputPreview, `${prTag} merged · optional follow-up`),
      reason: "optional_cue",
    };
  }
  return {
    kind: "clean_done",
    label: `${prTag} merged · ready to settle`,
    reason: "merged_clean",
  };
}

/**
 * Deterministic, zero-LLM Living Brief model for the Canvas Hover Card and Kanban v2.
 * Synthesized directly from live in-memory session, lane, PR, diff, and subagent state.
 */
export type SessionBriefTaskItem = {
  id: string;
  label: string;
  tone: "running" | "needs_you" | "done" | "muted";
  detail?: string | null;
};

export type SessionLivingBrief = {
  asked: string | null;
  liveNote: string | null;
  latestOutput: string | null;
  waitingOnYou: string | null;
  activeTasks: SessionBriefTaskItem[];
  followUp: MergedPrFollowUpInfo;
};

/** Only a confirmed Ship order warrants the rocket. Keep both counts on mixed rows. */
export function prWatchActivity(watch: NonNullable<TerminalSessionSummary["activePrWatch"]>) {
  const { count, shipCount = 0 } = watch;
  const shipping = Number.isInteger(shipCount) && shipCount > 0 && shipCount <= count;
  if (shipping && shipCount < count) {
    return {
      shipping,
      label: `Ship ${shipCount} · Watch ${count - shipCount}`,
      detail: `Shipping ${shipCount} · Watching ${count - shipCount}`,
    };
  }
  const target = count > 1 ? `${count} PRs` : watch.githubPrNumber != null ? `PR #${watch.githubPrNumber}` : "a PR";
  const verb = shipping ? "Shipping" : "Watching";
  return {
    shipping,
    label: count > 1 ? `${verb} ×${count}` : verb,
    detail: `${verb} ${target}`,
  };
}

export function buildSessionLivingBrief(args: {
  session: Pick<
    TerminalSessionSummary,
    | "id"
    | "title"
    | "goal"
    | "summary"
    | "statusNote"
    | "lastOutputPreview"
    | "attentionRequestedAt"
    | "attentionMessage"
    | "activityStatus"
    | "activeGoal"
    | "backgroundWork"
    | "activePrWatch"
    | "nextWakeAt"
    | "toolUse"
    | "prFollowUpVerdict"
  >;
  lane?: Pick<LaneSummary, "name" | "branchRef" | "status"> | null;
  primaryPr?: Pick<PrSummary, "githubPrNumber" | "state" | "title"> | null;
  nestedSubagents?: ReadonlyArray<{
    id: string;
    title: string;
    tone: "running" | "needs_you" | "done" | "muted";
    note?: string | null;
  }>;
  hasActiveWork?: boolean;
}): SessionLivingBrief {
  const { session, lane, primaryPr, nestedSubagents = [], hasActiveWork = false } = args;
  const laneIsDirty = isLaneStatusDirty(lane);

  const followUp = classifyMergedPrFollowUp({
    prState: primaryPr?.state ?? null,
    prNumber: primaryPr?.githubPrNumber ?? null,
    laneIsDirty,
    hasActiveWork,
    attentionRequestedAt: session.attentionRequestedAt ?? null,
    attentionMessage: session.attentionMessage ?? null,
    statusNote: session.statusNote ?? null,
    lastOutputPreview: session.lastOutputPreview ?? null,
    jevVerdict: session.prFollowUpVerdict ?? null,
  });

  const asked = clipInline(session.activeGoal?.objective, 180)
    || clipInline(session.goal, 180)
    || clipInline(session.summary, 180)
    || null;

  const liveNote = clipInline(session.statusNote, 120);
  const rawOutput = clipInline(session.lastOutputPreview, 220);
  const latestOutput = rawOutput && rawOutput.toLowerCase() !== (liveNote ?? "").toLowerCase()
    ? rawOutput
    : null;

  const waitingOnYou = session.attentionRequestedAt
    ? clipInline(session.attentionMessage, 180) || "Waiting for your response"
    : null;

  const activeTasks: SessionBriefTaskItem[] = [];

  if (session.activityStatus?.value) {
    const activityLabel = session.activityStatus.value.charAt(0).toUpperCase()
      + session.activityStatus.value.slice(1);
    activeTasks.push({
      id: "activity",
      label: clipInline(session.activityStatus.failDetail || activityLabel, 96) ?? activityLabel,
      tone: session.activityStatus.failDetail ? "needs_you" : "running",
      detail: session.activityStatus.failDetail ? activityLabel : null,
    });
  }

  if (session.activePrWatch) {
    activeTasks.push({
      id: "pr-watch",
      label: prWatchActivity(session.activePrWatch).detail,
      tone: "running",
      detail: "PR watch",
    });
  }

  if (
    session.backgroundWork
    && (session.backgroundWork.workingCount > 0 || session.backgroundWork.monitoringCount > 0)
  ) {
    const parts: string[] = [];
    if (session.backgroundWork.workingCount > 0) {
      parts.push(
        `${session.backgroundWork.workingCount} background ${session.backgroundWork.workingCount === 1 ? "task" : "tasks"}`,
      );
    }
    if (session.backgroundWork.monitoringCount > 0) {
      parts.push(
        `${session.backgroundWork.monitoringCount} ${session.backgroundWork.monitoringCount === 1 ? "monitor" : "monitors"}`,
      );
    }
    activeTasks.push({
      id: "bg-work",
      label: parts.join(" · "),
      tone: "running",
    });
  }

  if (session.nextWakeAt) {
    activeTasks.push({
      id: "wake",
      label: "Scheduled wake armed",
      tone: "muted",
    });
  }

  if (session.toolUse && session.toolUse.length > 0) {
    const activeTools = session.toolUse
      .map((entry) => String(entry.tool ?? ""))
      .filter((tool) => tool.length > 0);
    if (activeTools.length > 0) {
      activeTasks.push({
        id: "tool-use",
        label: `Using ${activeTools.slice(0, 3).join(", ")}`,
        tone: "running",
      });
    }
  }

  for (const child of nestedSubagents.slice(0, 4)) {
    activeTasks.push({
      id: `sub:${child.id}`,
      label: clipInline(child.title, 72) || "Subagent",
      tone: child.tone,
      detail: clipInline(child.note, 56),
    });
  }

  return {
    asked,
    liveNote,
    latestOutput,
    waitingOnYou,
    activeTasks,
    followUp,
  };
}
