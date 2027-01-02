import {
  SYNC_ROSTER_CHAT_PAGE_DEFAULT,
  SYNC_ROSTER_CHAT_PAGE_MAX,
} from "../../../../desktop/src/shared/types";
import type {
  AgentChatEventEnvelope,
  SyncRosterChat,
  SyncRosterChatsPayload,
  SyncRosterChatsRequestPayload,
  SyncRosterDeltaPayload,
  SyncRosterProject,
  SyncRosterProjectPatch,
  SyncRosterSnapshotPayload,
} from "../../../../desktop/src/shared/types";
import { isThreadCommentsOnlyMetaEvent } from "../../../../desktop/src/shared/threadComments";
import { createHash } from "node:crypto";
import type { Logger } from "../../../../desktop/src/main/services/logging/logger";

// All-projects roster (mobile hub) push cadence: trailing-edge debounce, hard
// max-wait cap so a steady event stream still flushes, and a slow safety poll
// that runs only while ≥1 peer is subscribed.
export const ROSTER_DEBOUNCE_MS = 250;
export const ROSTER_MAX_WAIT_MS = 1_000;
export const ROSTER_SAFETY_POLL_MS = 15_000;

// Remote commands that add/remove a roster-visible lane or chat row (possibly
// in a non-active project via projectId routing). A successful one nudges the
// coalesced roster flush; everything else relies on chat events + safety poll.
export const ROSTER_DIRTYING_COMMAND_ACTIONS: ReadonlySet<string> = new Set<string>([
  "chat.create",
  "work.startCliSession",
  "work.resumeCliSession",
  "lanes.create",
  "lanes.importBranch",
  "lanes.archive",
  "lanes.delete",
]);

/**
 * Streaming chat delta events that carry no roster-visible state change.
 * Active chat subscribers receive live `seq` directly via `chat_event`;
 * skipping these keeps a streaming turn from firing 1 Hz full machine-wide
 * roster rebuilds on every token while turn lifecycle events (`user_message`,
 * `done`, `error`, `status`, approvals/attention, tool-use start/end) and the
 * safety poll still update Hub promptly.
 */
export const ROSTER_NON_DIRTYING_CHAT_EVENT_TYPES: ReadonlySet<AgentChatEventEnvelope["event"]["type"]> = new Set<AgentChatEventEnvelope["event"]["type"]>([
  "text",
  "reasoning",
  "subagent_progress",
  "subagent.progress",
  "mission_progress",
  "tokens",
  "context_usage",
  "turn_diagnostics",
  "codex_safety_buffering",
  "codex_moderation_metadata",
  "api_retry",
  "step_boundary",
  "todo_update",
  "plan",
  "file_change",
  "user_message_reaction",
  "assistant_message_reaction",
]);

export function shouldMarkRosterDirtyForChatEvent(event: AgentChatEventEnvelope["event"]): boolean {
  if (isThreadCommentsOnlyMetaEvent(event)) return false;
  return !ROSTER_NON_DIRTYING_CHAT_EVENT_TYPES.has(event.type);
}

/**
 * Builds the machine-wide all-projects chat roster (mobile hub). Lives where
 * the project registry + project scope registry are both in scope (ade-cli
 * brain). Optional: a host without a roster provider (e.g. single-project
 * desktop) simply never answers `roster_subscribe`, so the phone falls back to
 * the project catalog with no cross-project chats.
 */
export type SyncRosterProvider = {
  buildSnapshot: () => Promise<SyncRosterProject[]>;
};

/** The per-socket roster state every ingress keeps on its peer record. */
export type SyncRosterPeerState = {
  rosterSubscribed: boolean;
  /** Identifies the current subscribe request across awaits, including a reconnect on this peer. */
  rosterSubscription?: symbol;
  /** Monotonic per-peer seq; a snapshot starts a new epoch at its own seq. */
  rosterSeq: number;
  /** projectId → digests of the project last delivered, for deltas. */
  rosterBaseline: Map<string, RosterProjectDigest>;
  /** A partial first snapshot holds this peer's deltas until this time. */
  rosterHoldUntilMs?: number;
  /** Optional focused project id; while set, steady-state deltas suppress preview/timestamp churn for other projects while still delivering turn-state/attention changes. */
  rosterFocusProjectId?: string | null;
  /** Monotonic build sequence last sent to this peer (prevents an older concurrent build from rewinding newer state). */
  rosterLastBuildSeq?: number;
};

/** Chats per project in a partial first snapshot (the rest follow). */
export const ROSTER_PRIORITY_SNAPSHOT_CHATS = 30;
/** How long after a partial snapshot the rest of the roster follows. */
export const ROSTER_PRIORITY_REST_DELAY_MS = 3_000;
/** A page request reuses a roster built this recently. */
export const ROSTER_CHAT_PAGE_REUSE_MS = 1_000;

/** A chat can point to itself or a deleted row in the shell attachment
 * column. Follow every surviving link once, even on a cycle. */
function includeRosterAncestors(
  ids: Set<string>, byId: ReadonlyMap<string, SyncRosterChat>, alreadySent?: ReadonlySet<string>,
  maxParents = Infinity,
): SyncRosterChat[] {
  const parents: SyncRosterChat[] = [];
  // Set iteration visits newly inserted ancestors too.
  for (const id of ids) {
    const chat = byId.get(id);
    if (!chat) continue;
    for (const link of [chat.chatSessionId, chat.orchestrationParentSessionId, chat.launchedBySessionId]) {
      const parentId = link?.trim();
      if (!parentId || ids.has(parentId) || alreadySent?.has(parentId)) continue;
      const parent = byId.get(parentId);
      if (!parent) continue;
      ids.add(parentId);
      parents.push(parent);
      if (parents.length >= maxParents) return parents;
    }
  }
  return parents;
}

/**
 * A project as a partial first snapshot (and a paged roster) carries it: every
 * chat a client shows in a column other than Done (running, waiting for input,
 * failed, snoozed, or with a scheduled wake), every pinned chat, every Lead
 * that is not archived (a client keeps Leads open at the top; a quiet one is
 * outside the cap, so many Leads never push recent chats off), then the most
 * recent others up to the cap, plus every ancestor of any chat kept (so a
 * subagent never shows without its parent), in the project's own order. So every chat
 * left out is a Done chat, and a client can count them from `chatTotal`.
 * Counts and lanes are unchanged.
 */
export function priorityRosterProject(project: SyncRosterProject, cap = ROSTER_PRIORITY_SNAPSHOT_CHATS): SyncRosterProject {
  if (project.chats.length <= cap) return project;
  const keep = new Set<string>();
  let quietLeads = 0;
  for (const chat of project.chats) {
    if (
      chat.status === "running"
      || chat.status === "awaiting"
      || chat.status === "failed"
      || chat.pinned
      || chat.awaitingInput
      || chat.snoozedUntil
      || chat.snoozedAt
      || chat.nextWakeAt
      || chat.awaitingOwnWorkAt
    ) {
      keep.add(chat.id);
    } else if (chat.lead && !chat.archived) {
      keep.add(chat.id);
      quietLeads += 1;
    }
  }
  const byId = new Map(project.chats.map((chat) => [chat.id, chat]));
  // Quiet same-lane subagents of a chat parent collapse under their parent row
  // on every client: skip them while filling the head cap so one lane with 40
  // settled subagents cannot crowd other Done lanes out of the initial roster.
  const isQuietNestedSubagent = (chat: SyncRosterChat): boolean => {
    if (chat.spawnKind !== "subagent") return false;
    const parentId = chat.orchestrationParentSessionId?.trim();
    if (!parentId || parentId === chat.id) return false;
    const parent = byId.get(parentId);
    if (!parent || parent.laneId !== chat.laneId || parent.archived) return false;
    return !keep.has(chat.id);
  };
  const byRecency = [...project.chats].sort((a, b) => (b.lastActivityAt ?? "").localeCompare(a.lastActivityAt ?? ""));
  for (const chat of byRecency) {
    if (keep.size - quietLeads >= cap) break;
    if (isQuietNestedSubagent(chat)) continue;
    keep.add(chat.id);
  }
  includeRosterAncestors(keep, byId);
  return { ...project, chats: project.chats.filter((chat) => keep.has(chat.id)) };
}

/**
 * A project as a paged roster carries it (`rosterChatPagesV1`): the head rows
 * of `priorityRosterProject`, and `chatTotal`, so the client knows how many
 * `roster_chats_request` can still return.
 */
const pagedRosterProjects = new WeakMap<SyncRosterProject, SyncRosterProject>();

export function pagedRosterProject(project: SyncRosterProject): SyncRosterProject {
  const known = pagedRosterProjects.get(project);
  if (known) return known;
  const paged = { ...priorityRosterProject(project), chatTotal: project.chats.length };
  pagedRosterProjects.set(project, paged);
  return paged;
}

/** Most recent first; ties by id, so a page cursor names one place. */
function compareChatRecency(
  left: { lastActivityAt?: string | null; id: string },
  right: { lastActivityAt?: string | null; id: string },
): number {
  const byTime = (right.lastActivityAt ?? "").localeCompare(left.lastActivityAt ?? "");
  return byTime !== 0 ? byTime : left.id.localeCompare(right.id);
}

/**
 * One `roster_chats_request` answer from a built roster: the chats the head
 * rows leave out, most recent first, after `before`; or the chats named by
 * `ids`. Cursor pages include parents outside the head rows. Exact lookups
 * only expand parents on request and have a separate cap for those extras.
 */
export function rosterChatsPage(
  projects: SyncRosterProject[],
  request: Partial<Record<keyof SyncRosterChatsRequestPayload, unknown>> | null | undefined,
): SyncRosterChatsPayload {
  const projectId = typeof request?.projectId === "string" ? request.projectId.trim() : "";
  const project = projectId ? projects.find((entry) => entry.projectId === projectId) : undefined;
  if (!project) return { projectId, chats: [], hasMore: false, total: 0 };
  const total = project.chats.length;
  if (Array.isArray(request?.ids)) {
    const wanted = new Set(
      request.ids
        .filter((id): id is string => typeof id === "string" && id.trim().length > 0)
        .slice(0, SYNC_ROSTER_CHAT_PAGE_MAX)
        .map((id) => id.trim()),
    );
    const chats = project.chats.filter((chat) => wanted.has(chat.id));
    if (request.includeAncestors !== true) return { projectId, chats, hasMore: false, total };
    const byId = new Map(project.chats.map((chat) => [chat.id, chat]));
    const parents = includeRosterAncestors(wanted, byId, undefined, SYNC_ROSTER_CHAT_PAGE_MAX);
    return { projectId, chats: [...chats, ...parents], hasMore: false, total };
  }
  const limitValue = typeof request?.limit === "number" && Number.isFinite(request.limit) ? Math.floor(request.limit) : SYNC_ROSTER_CHAT_PAGE_DEFAULT;
  const limit = Math.min(SYNC_ROSTER_CHAT_PAGE_MAX, Math.max(1, limitValue));
  const headIds = new Set(priorityRosterProject(project).chats.map((chat) => chat.id));
  const rest = project.chats.filter((chat) => !headIds.has(chat.id)).sort(compareChatRecency);
  const before = request?.before && typeof request.before === "object"
    ? request.before as { lastActivityAt?: unknown; id?: unknown }
    : null;
  let start = 0;
  if (before && typeof before.id === "string") {
    const cursor = {
      id: before.id,
      lastActivityAt: typeof before.lastActivityAt === "string" ? before.lastActivityAt : null,
    };
    start = rest.findIndex((chat) => compareChatRecency(chat, cursor) > 0);
    if (start < 0) start = rest.length;
  }
  const page = rest.slice(start, start + limit);
  const pageIds = new Set(page.map((chat) => chat.id));
  const byId = new Map(project.chats.map((chat) => [chat.id, chat]));
  const parents = includeRosterAncestors(pageIds, byId, headIds);
  const hasMore = start + limit < rest.length;
  const last = page.at(-1);
  return {
    projectId,
    chats: [...page, ...parents],
    hasMore,
    ...(hasMore && last ? { next: { lastActivityAt: last.lastActivityAt ?? null, id: last.id } } : {}),
    total,
  };
}

/**
 * What a client holds of one project, as digests: the whole project, its
 * head (every field but `chats`), each chat row, and the chat order.
 */
export type RosterProjectDigest = {
  digest: string;
  head: string;
  chats: Map<string, string>;
  order: string;
  /** Coarse turn-state/attention digest (no preview or lastActivityAt) so Activity, widgets, and Live Activity stay live across non-focused projects. */
  activity: string;
};

// Roster resume. A snapshot's seq is the start of an epoch drawn from a
// process-wide counter with a random start, and the epoch's deltas count up
// inside its span, so one seq names exactly one delivered roster state on this
// brain. The baseline behind every seq a client was last sent is kept for a
// while after its socket closes; a client that comes back with that seq as
// `sinceSeq` gets a delta against it (only the projects that changed, or an
// empty delta) instead of the whole roster again. Any seq the brain does not
// hold (restart, expiry, another device, an older brain's seq) gets a full
// snapshot, exactly as before. Older clients send no `sinceSeq` after a
// reconnect and never see a difference.
export const ROSTER_SEQ_EPOCH_SPAN = 2 ** 20;
export const ROSTER_RESUME_TTL_MS = 60 * 60 * 1000;
export const ROSTER_RESUME_MAX_ENTRIES = 32;
let rosterSeqEpoch = 1 + Math.floor(Math.random() * 2 ** 30);
type RosterResumeEntry = { identity: string; baseline: Map<string, RosterProjectDigest>; savedAtMs: number };
const rosterResumeBySeq = new Map<number, RosterResumeEntry>();

/**
 * The resume identity of an authenticated peer: its device id and socket role
 * (a phone's primary socket and its roster socket each keep their own seq).
 */
export function rosterResumeIdentity(
  authenticated: boolean,
  metadata: { deviceId?: string | null; syncRole?: string | null } | null | undefined,
): string | null {
  const deviceId = typeof metadata?.deviceId === "string" ? metadata.deviceId.trim() : "";
  if (!authenticated || !deviceId) return null;
  return `${deviceId}\u0000${metadata?.syncRole === "roster" ? "roster" : "primary"}`;
}

function nextRosterEpochSeq(): number {
  rosterSeqEpoch += 1;
  // Keep every seq inside Number.MAX_SAFE_INTEGER (and a Swift Int).
  if (rosterSeqEpoch >= 2 ** 32) rosterSeqEpoch = 1;
  return rosterSeqEpoch * ROSTER_SEQ_EPOCH_SPAN;
}

function sha1(text: string): string {
  return createHash("sha1").update(text).digest("base64");
}

function rosterProjectHead(project: SyncRosterProject): Omit<SyncRosterProject, "chats"> {
  const { chats: _chats, ...head } = project;
  return head;
}

// A roster project or chat object is never mutated after it is built. When the
// builder reuses unchanged references across ticks, per-chat and per-project
// digests hit O(1) without running `JSON.stringify` + SHA-1 over 500 resting rows.
const rosterProjectDigests = new WeakMap<SyncRosterProject, RosterProjectDigest>();
const rosterChatDigests = new WeakMap<SyncRosterChat, string>();

function digestRosterChat(chat: SyncRosterChat): string {
  const known = rosterChatDigests.get(chat);
  if (known !== undefined) return known;
  const digest = sha1(JSON.stringify(chat));
  rosterChatDigests.set(chat, digest);
  return digest;
}

function digestRosterProject(project: SyncRosterProject): RosterProjectDigest {
  const known = rosterProjectDigests.get(project);
  if (known) return known;
  const digest = computeRosterProjectDigest(project);
  rosterProjectDigests.set(project, digest);
  return digest;
}

function computeRosterProjectDigest(project: SyncRosterProject): RosterProjectDigest {
  const chats = new Map<string, string>();
  const chatActivityParts: string[] = [];
  for (const chat of project.chats) {
    chats.set(chat.id, digestRosterChat(chat));
    // Collapse `turnOpenWorkCount` into absent / 0 / >0 so non-focused projects
    // push immediately when silent-turn stall detection arms or clears (1→0 / 0→1)
    // without churning on every parallel tool start/finish.
    const openWorkBucket = chat.turnOpenWorkCount === 0 ? "0" : chat.turnOpenWorkCount != null ? "1" : "";
    // A mode switch or a parked watch can leave the coarse running status unchanged.
    const watchActivity = chat.restingPrWatch || chat.usageLimitResume
      ? JSON.stringify([chat.restingPrWatch, chat.backgroundWork, chat.backgroundWorkSince, chat.usageLimitResume])
      : "";
    chatActivityParts.push(
      `${chat.id}:${chat.status}:${chat.awaitingInput ? 1 : 0}:${chat.archived ? 1 : 0}:${chat.awaitingOwnWorkAt ? 1 : 0}:${openWorkBucket}${watchActivity}`,
    );
  }
  chatActivityParts.sort();
  const head = sha1(JSON.stringify(rosterProjectHead(project)));
  const order = sha1(project.chats.map((chat) => chat.id).join("\n"));
  const activity = sha1([
    String(project.booted ? 1 : 0),
    String(project.runningCount ?? 0),
    String(project.attentionCount ?? 0),
    ...chatActivityParts,
  ].join("|"));
  return { digest: sha1(`${head}|${order}|${[...chats.values()].join("|")}`), head, chats, order, activity };
}

/**
 * The per-chat patch that turns `base` into `project`, or null when the whole
 * project is the smaller send (most of its chats changed).
 */
function rosterProjectPatch(
  project: SyncRosterProject,
  base: RosterProjectDigest,
  next: RosterProjectDigest,
): SyncRosterProjectPatch | null {
  const chats: SyncRosterChat[] = [];
  for (const chat of project.chats) {
    if (base.chats.get(chat.id) !== next.chats.get(chat.id)) chats.push(chat);
  }
  const removedChatIds: string[] = [];
  for (const chatId of base.chats.keys()) {
    if (!next.chats.has(chatId)) removedChatIds.push(chatId);
  }
  if (chats.length * 2 > project.chats.length && project.chats.length > 8) return null;
  return {
    projectId: project.projectId,
    ...(base.head !== next.head ? { head: rosterProjectHead(project) } : {}),
    ...(chats.length > 0 ? { chats } : {}),
    ...(removedChatIds.length > 0 ? { removedChatIds } : {}),
    ...(base.order !== next.order ? { order: project.chats.map((chat) => chat.id) } : {}),
  };
}

function rememberRosterResume(previousSeq: number | null, seq: number, identity: string | null, baseline: Map<string, RosterProjectDigest>): void {
  if (previousSeq != null) rosterResumeBySeq.delete(previousSeq);
  if (!identity) return;
  rosterResumeBySeq.set(seq, { identity, baseline, savedAtMs: Date.now() });
  if (rosterResumeBySeq.size <= ROSTER_RESUME_MAX_ENTRIES) return;
  // Map order is insertion order: the first entries are the oldest.
  for (const key of rosterResumeBySeq.keys()) {
    rosterResumeBySeq.delete(key);
    if (rosterResumeBySeq.size <= ROSTER_RESUME_MAX_ENTRIES) break;
  }
}

function takeRosterResume(sinceSeq: unknown, identity: string | null): Map<string, RosterProjectDigest> | null {
  if (!identity || typeof sinceSeq !== "number" || !Number.isSafeInteger(sinceSeq)) return null;
  const entry = rosterResumeBySeq.get(sinceSeq);
  if (!entry || entry.identity !== identity) return null;
  rosterResumeBySeq.delete(sinceSeq);
  if (Date.now() - entry.savedAtMs > ROSTER_RESUME_TTL_MS) return null;
  return entry.baseline;
}

function normalizeRosterFocusProjectId(value: unknown): string | null {
  if (typeof value !== "string") return null;
  const trimmed = value.trim();
  return trimmed.length > 0 ? trimmed : null;
}

export function createSyncRosterPeerState(): SyncRosterPeerState {
  return { rosterSubscribed: false, rosterSeq: 0, rosterBaseline: new Map(), rosterFocusProjectId: null, rosterLastBuildSeq: 0 };
}

/**
 * The roster snapshot/delta contract, shared by the project sync host and the
 * brain fallback handler so a roster socket sees one wire regardless of which
 * ingress it landed on:
 *
 * - `roster_subscribe` → a full `roster_snapshot { seq, projects }`; the
 *   client adopts `seq` as its watermark.
 * - Later changes → `roster_delta { seq: lastSeq + 1, changed?, removed?,
 *   patched? }`: whole projects for most clients, per-chat patches for a
 *   client that declared `SYNC_ROSTER_CHAT_DELTA_CAPABILITY` (one streaming
 *   chat no longer resends a 1,000-chat project). A peer with nothing changed gets no send
 *   and its seq does not advance, so a client-side gap always means loss.
 * - A delta that cannot be queued rolls its seq back and forces the next flush
 *   to re-snapshot that peer.
 */
export function createSyncRosterFanout<P extends SyncRosterPeerState>(args: {
  provider: SyncRosterProvider | null | undefined;
  /** Authenticated, open, roster-subscribed peers right now. */
  subscribers: () => P[];
  send: (
    peer: P,
    type: "roster_snapshot" | "roster_delta",
    payload: SyncRosterSnapshotPayload | SyncRosterDeltaPayload,
    requestId?: string | null,
  ) => boolean;
  isDisposed: () => boolean;
  logger: Pick<Logger, "warn">;
  /** Log event for a failed snapshot build; each ingress keeps its own prefix. */
  buildFailedLogEvent: string;
  /**
   * Stable identity of the authenticated client behind a peer (its device id
   * and socket role), or null. Only a client with the same identity can resume
   * a seq; without it every subscribe gets a full snapshot.
   */
  resumeIdentity?: (peer: P) => string | null;
  /** The peer applies `roster_delta.patched` (`SYNC_ROSTER_CHAT_DELTA_CAPABILITY`). */
  acceptsChatPatches?: (peer: P) => boolean;
  /** The peer accepts a partial first snapshot (`SYNC_ROSTER_PRIORITY_SNAPSHOT_CAPABILITY`). */
  acceptsPrioritySnapshot?: (peer: P) => boolean;
  /** The peer takes head rows and pages the rest (`SYNC_ROSTER_CHAT_PAGES_CAPABILITY`). */
  acceptsChatPages?: (peer: P) => boolean;
}) {
  const resumeIdentity = (peer: P): string | null => args.resumeIdentity?.(peer) ?? null;
  let flushTimer: ReturnType<typeof setTimeout> | null = null;
  let maxWaitTimer: ReturnType<typeof setTimeout> | null = null;
  let safetyPollTimer: ReturnType<typeof setInterval> | null = null;
  let flushInFlight = false;
  // A flush that fired while another was building: it may carry a change the
  // in-flight build already missed, so one more flush runs when it ends.
  let flushRequestedInFlight = false;
  let nextBuildSeq = 0;
  // The last roster built, so a page request right after a flush or a
  // subscribe does not build it again.
  let lastBuild: { buildSeq: number; atMs: number; projects: SyncRosterProject[] } | null = null;

  // A successfully delivered empty roster is also a baseline.
  const hasBaseline = (peer: P) => (peer.rosterLastBuildSeq ?? 0) > 0 || peer.rosterBaseline.size > 0;
  function resetBaseline(peer: P): void {
    peer.rosterBaseline = new Map();
    peer.rosterLastBuildSeq = 0;
    peer.rosterHoldUntilMs = 0;
  }

  /** The roster one peer sees: whole projects, or head rows (`rosterChatPagesV1`). */
  type RosterView = { projects: SyncRosterProject[]; digests: Map<string, RosterProjectDigest> };
  function rosterViews(projects: SyncRosterProject[]): { full: () => RosterView; paged: () => RosterView } {
    let full: RosterView | null = null;
    let paged: RosterView | null = null;
    return {
      full: () => (full ??= { projects, digests: digestRosterProjects(projects) }),
      paged: () => {
        if (paged) return paged;
        const pagedProjects = projects.map(pagedRosterProject);
        paged = { projects: pagedProjects, digests: digestRosterProjects(pagedProjects) };
        return paged;
      },
    };
  }
  const viewFor = (peer: P, views: ReturnType<typeof rosterViews>): RosterView =>
    args.acceptsChatPages?.(peer) === true ? views.paged() : views.full();

  function stopSafetyPoll(): void {
    if (!safetyPollTimer) return;
    clearInterval(safetyPollTimer);
    safetyPollTimer = null;
  }

  function clearFlushTimers(): void {
    if (flushTimer) {
      clearTimeout(flushTimer);
      flushTimer = null;
    }
    if (maxWaitTimer) {
      clearTimeout(maxWaitTimer);
      maxWaitTimer = null;
    }
  }

  function ensureSafetyPoll(): void {
    if (safetyPollTimer || args.isDisposed()) return;
    // While ≥1 peer is subscribed, a slow poll catches out-of-band on-disk
    // changes in un-booted projects (e.g. a direct `ade` CLI run elsewhere)
    // that emit no in-process event.
    safetyPollTimer = setInterval(() => {
      if (args.subscribers().length === 0) {
        stopSafetyPoll();
        return;
      }
      markDirty();
    }, ROSTER_SAFETY_POLL_MS);
    safetyPollTimer.unref?.();
  }

  // Coalesced recompute+push: trailing-edge debounce with a hard max-wait cap
  // so a steady stream of events still flushes at least once per cap.
  function markDirty(): void {
    if (args.isDisposed() || !args.provider) return;
    if (args.subscribers().length === 0) return;
    if (flushTimer) clearTimeout(flushTimer);
    flushTimer = setTimeout(() => {
      void flush();
    }, ROSTER_DEBOUNCE_MS);
    flushTimer.unref?.();
    if (!maxWaitTimer) {
      maxWaitTimer = setTimeout(() => {
        void flush();
      }, ROSTER_MAX_WAIT_MS);
      maxWaitTimer.unref?.();
    }
  }

  // All consumers read lastBuild after the await. A slower build must not
  // rewind the paging source or deliver older rows under a fresh peer epoch.
  async function refreshProjects(): Promise<boolean> {
    if (!args.provider) return false;
    const buildSeq = ++nextBuildSeq;
    try {
      const projects = await args.provider.buildSnapshot();
      if (args.isDisposed()) return false;
      if (!lastBuild || buildSeq > lastBuild.buildSeq) {
        lastBuild = { buildSeq, atMs: Date.now(), projects };
      }
      return true;
    } catch (error) {
      args.logger.warn(args.buildFailedLogEvent, {
        error: error instanceof Error ? error.message : String(error),
      });
      return false;
    }
  }

  // Send a full snapshot and (re)seed the peer's per-project baseline so the
  // next flush can diff against it. A snapshot resets the peer's seq epoch (the
  // client adopts snapshot.seq as its new watermark), so it is always safe.
  function sendSnapshot(
    peer: P,
    { projects, digests }: RosterView,
    buildSeq: number,
    requestId?: string | null,
    partial = false,
  ): boolean {
    const previousSeq = peer.rosterSeq > 0 ? peer.rosterSeq : null;
    const seq = nextRosterEpochSeq();
    peer.rosterSeq = seq;
    const sent = args.send(
      peer,
      "roster_snapshot",
      { seq, projects, ...(partial ? { partial: true as const } : {}) } satisfies SyncRosterSnapshotPayload,
      requestId,
    );
    if (!sent) {
      // Backpressured/closed: drop the baseline so the next flush re-snapshots.
      resetBaseline(peer);
      rememberRosterResume(previousSeq, seq, null, peer.rosterBaseline);
      return false;
    }
    peer.rosterBaseline = digests;
    peer.rosterLastBuildSeq = buildSeq;
    peer.rosterHoldUntilMs = 0;
    rememberRosterResume(previousSeq, seq, resumeIdentity(peer), peer.rosterBaseline);
    return true;
  }

  function digestRosterProjects(projects: SyncRosterProject[]): Map<string, RosterProjectDigest> {
    return new Map(projects.map((project) => [project.projectId, digestRosterProject(project)]));
  }

  /**
   * Send `peer` what changed since its baseline, as `roster_delta` at
   * `rosterSeq + 1`. `always` sends an empty delta when nothing changed (a
   * resumed subscribe must answer, so the client knows the feed is live);
   * otherwise a peer with nothing changed gets no send and keeps its seq.
   */
  function sendDelta(
    peer: P,
    { projects, digests }: RosterView,
    buildSeq: number,
    always: boolean,
    requestId?: string | null,
  ): void {
    const focusProjectId = peer.rosterFocusProjectId ?? null;
    const changed: SyncRosterProject[] = [];
    const patched: SyncRosterProjectPatch[] = [];
    const patches = args.acceptsChatPatches?.(peer) === true;
    const nextBaseline = focusProjectId ? new Map(peer.rosterBaseline) : digests;
    for (const project of projects) {
      const base = peer.rosterBaseline.get(project.projectId);
      const next = digests.get(project.projectId)!;
      if (focusProjectId && project.projectId !== focusProjectId) {
        // Non-focused project: suppress preview / lastActivityAt churn while
        // still pushing turn-state, attention, or new-project transitions so
        // Activity, widgets, and Live Activity stay live across the fleet.
        if (base != null && base.activity === next.activity) continue;
      }
      if (focusProjectId) nextBaseline.set(project.projectId, next);
      if (base?.digest === next.digest) continue;
      const patch = patches && base ? rosterProjectPatch(project, base, next) : null;
      if (patch) patched.push(patch);
      else changed.push(project);
    }
    const removed: string[] = [];
    for (const projectId of peer.rosterBaseline.keys()) {
      if (!digests.has(projectId)) {
        removed.push(projectId);
        if (focusProjectId) nextBaseline.delete(projectId);
      }
    }
    if (changed.length === 0 && patched.length === 0 && removed.length === 0 && !always) {
      // Nothing changed for this peer: skip the send WITHOUT advancing its
      // seq, so its next delta still arrives as lastSeq+1 (no false gap).
      return;
    }
    if ((peer.rosterSeq + 1) % ROSTER_SEQ_EPOCH_SPAN === 0) {
      // The epoch's span is used up; a new epoch starts with a snapshot.
      sendSnapshot(peer, { projects, digests }, buildSeq, requestId);
      return;
    }
    const previousSeq = peer.rosterSeq;
    const seq = previousSeq + 1;
    const delta: SyncRosterDeltaPayload = {
      seq,
      ...(changed.length > 0 ? { changed } : {}),
      ...(removed.length > 0 ? { removed } : {}),
      ...(patched.length > 0 ? { patched } : {}),
    };
    const sent = args.send(peer, "roster_delta", delta, requestId);
    if (!sent) {
      // Backpressured: force a fresh snapshot next flush.
      resetBaseline(peer);
      rememberRosterResume(previousSeq, previousSeq, null, peer.rosterBaseline);
      return;
    }
    peer.rosterSeq = seq;
    peer.rosterBaseline = nextBaseline;
    peer.rosterLastBuildSeq = buildSeq;
    peer.rosterHoldUntilMs = 0;
    rememberRosterResume(previousSeq, seq, resumeIdentity(peer), nextBaseline);
  }

  async function refreshSubscribers(peers: P[]): Promise<void> {
    // Do not prime a subscription that started after this refresh.
    const targets = new Map<P, symbol | undefined>();
    for (const peer of peers) {
      if (peer.rosterSubscribed) targets.set(peer, peer.rosterSubscription);
    }
    if (!targets.size || !(await refreshProjects()) || !lastBuild || args.isDisposed()) return;
    const { projects, buildSeq } = lastBuild;
    const views = rosterViews(projects);
    const nowMs = Date.now();
    for (const peer of args.subscribers()) {
      if (!targets.has(peer) || targets.get(peer) !== peer.rosterSubscription) continue;
      if ((peer.rosterHoldUntilMs ?? 0) > nowMs) continue;
      if ((peer.rosterLastBuildSeq ?? 0) > buildSeq) continue;
      const view = viewFor(peer, views);
      if (hasBaseline(peer)) sendDelta(peer, view, buildSeq, false);
      else sendSnapshot(peer, view, buildSeq);
    }
  }

  async function flush(): Promise<void> {
    clearFlushTimers();
    if (args.isDisposed()) return;
    if (flushInFlight) {
      flushRequestedInFlight = true;
      return;
    }
    const subscribers = args.subscribers();
    if (subscribers.length === 0) {
      stopSafetyPoll();
      return;
    }
    flushInFlight = true;
    try {
      await refreshSubscribers(subscribers);
    } finally {
      flushInFlight = false;
      if (flushRequestedInFlight) {
        flushRequestedInFlight = false;
        // Re-armed through the debounce: one follow-up per missed request,
        // never a loop (a later request only comes from a new dirty mark).
        markDirty();
      }
    }
  }

  return {
    enabled: Boolean(args.provider),
    markDirty,
    async reprimePeers(peers: P[]): Promise<void> {
      if (!args.provider || !peers.some((peer) => peer.rosterSubscribed)) return;
      ensureSafetyPoll();
      await refreshSubscribers(peers);
    },
    /**
     * `roster_subscribe`: silent without a provider (the phone falls back).
     * A `sinceSeq` this brain still holds for the same client resumes with a
     * delta; anything else gets a full snapshot.
     */
    async subscribe(
      peer: P,
      requestId: string | null | undefined,
      sinceSeq?: unknown,
      focusProjectId?: unknown,
    ): Promise<void> {
      if (!args.provider) return;
      const nextFocusProjectId = normalizeRosterFocusProjectId(focusProjectId);
      // Same-socket in-place resume: tolerate an in-flight delta ahead of the
      // client's `sinceSeq` in the same epoch because TCP delivers the prior
      // delta to the client before this reply arrives.
      const inPlaceResume = peer.rosterSubscribed
        && typeof sinceSeq === "number"
        && Number.isSafeInteger(sinceSeq)
        && sinceSeq <= peer.rosterSeq
        && Math.floor(sinceSeq / ROSTER_SEQ_EPOCH_SPAN) === Math.floor(peer.rosterSeq / ROSTER_SEQ_EPOCH_SPAN)
        && hasBaseline(peer);
      const subscription = Symbol();
      peer.rosterSubscription = subscription;
      peer.rosterSubscribed = true;
      peer.rosterFocusProjectId = nextFocusProjectId;
      if (!inPlaceResume) resetBaseline(peer);
      ensureSafetyPoll();
      // A seq another live socket still extends cannot be resumed here: both
      // would write the same next seq with different baselines.
      const resumeBaseline = inPlaceResume
        ? null
        : (args.subscribers().some((other) => other !== peer && other.rosterSeq === sinceSeq)
            ? null
            : takeRosterResume(sinceSeq, resumeIdentity(peer)));
      if (!(await refreshProjects()) || !lastBuild || args.isDisposed()
          || !peer.rosterSubscribed || peer.rosterSubscription !== subscription) return;
      const { projects, buildSeq } = lastBuild;
      const view = viewFor(peer, rosterViews(projects));
      // A flush may have primed this peer during the scan. Reply on the
      // delivered epoch instead of restoring a resume or partial snapshot.
      if (!hasBaseline(peer) && resumeBaseline && resumeBaseline.size > 0) {
        peer.rosterSeq = sinceSeq as number;
        peer.rosterBaseline = resumeBaseline;
      }
      if (hasBaseline(peer)) {
        sendDelta(peer, view, buildSeq, true, requestId);
        return;
      }
      if (!args.acceptsChatPages?.(peer) && args.acceptsPrioritySnapshot?.(peer)) {
        // The first screen gets the chats it needs now; the rest follows as a
        // delta against this baseline once the hold ends, so it does not sit
        // in front of the client's first replies on a slow link.
        const priority = projects.map((project) => priorityRosterProject(project));
        const partial = priority.some((project, index) => project !== projects[index]);
        const initial = partial ? { projects: priority, digests: digestRosterProjects(priority) } : view;
        if (sendSnapshot(peer, initial, buildSeq, requestId, partial) && partial) {
          peer.rosterHoldUntilMs = Date.now() + ROSTER_PRIORITY_REST_DELAY_MS;
          const timer = setTimeout(() => markDirty(), ROSTER_PRIORITY_REST_DELAY_MS + 20);
          timer.unref?.();
        }
        return;
      }
      sendSnapshot(peer, view, buildSeq, requestId);
    },
    /**
     * `roster_chats_request`: older chats of one project, or chats by id. Reads
     * the roster built in the last second when there is one.
     */
    async chatPage(request: unknown): Promise<SyncRosterChatsPayload> {
      const reuse = lastBuild && Date.now() - lastBuild.atMs < ROSTER_CHAT_PAGE_REUSE_MS;
      const available = reuse || await refreshProjects();
      const projects = available && lastBuild ? lastBuild.projects : [];
      return rosterChatsPage(projects, request as Parameters<typeof rosterChatsPage>[1]);
    },
    unsubscribe(peer: P): void {
      peer.rosterSubscribed = false;
      peer.rosterSubscription = undefined;
      peer.rosterFocusProjectId = null;
      resetBaseline(peer);
      if (args.subscribers().length === 0) {
        stopSafetyPoll();
        clearFlushTimers();
      }
    },
    /** A subscribed peer left; stop the timers when it was the last one. */
    peerRemoved(): void {
      if (args.subscribers().length === 0) {
        stopSafetyPoll();
        clearFlushTimers();
      }
    },
    dispose(): void {
      stopSafetyPoll();
      clearFlushTimers();
    },
  };
}

export type SyncRosterFanout<P extends SyncRosterPeerState> = ReturnType<typeof createSyncRosterFanout<P>>;
