import type { AgentChatSessionSummary } from "../../../shared/types/chat";
import { isUsageLimitFailureText } from "../../../shared/usageLimitResumePresentation";
import type { Logger } from "../logging/logger";
import { getErrorMessage } from "../shared/utils";
import type { KvDb as BotKvDb } from "./ctoStallJudge";

/**
 * The CTO's spawn guard: emergency circuit breaker in front of `spawnChat` and
 * `createLane`.
 *
 * Catches genuine unapproved runaway spawn loops while leaving plenty of
 * headroom for active user-configured scouts. Every spawn passes four checks,
 * in order:
 *
 * 1. Concurrency: at most `MAX_CONCURRENT_CTO_SPAWNS` live work chats or
 *    lanes the CTO started, and at most `MAX_CONCURRENT_CTO_HELPERS` live
 *    read-only helpers on its own lane.
 * 2. Duplicates: no second chat or lane with the same title while one made in
 *    the last `CTO_DUPLICATE_SPAWN_WINDOW_MS` is still live.
 * 3. Since the person: an unattended spawn is refused once
 *    `MAX_AUTONOMOUS_SPAWNS_SINCE_HUMAN` spawns happened since the person's
 *    last message.
 * 4. Rolling day: at most `MAX_AUTONOMOUS_SPAWNS_24H` unattended spawns in
 *    24 hours; the person's messages do not reset it.
 *
 * "Unattended" means the turn does not answer a message the person typed and
 * the person's last message is older than `CTO_UNATTENDED_AFTER_MS`.
 *
 * State lives in the scout's already-suffixed kv store (`cto:spawn-guard:v1`),
 * so a brain restart does not reset it.
 */

export const MAX_CONCURRENT_CTO_SPAWNS = 20;
export const MAX_CONCURRENT_CTO_HELPERS = 12;
export const MAX_AUTONOMOUS_SPAWNS_SINCE_HUMAN = 25;
export const MAX_AUTONOMOUS_SPAWNS_24H = 80;
export const CTO_DUPLICATE_SPAWN_WINDOW_MS = 10 * 60_000;
export const CTO_UNATTENDED_AFTER_MS = 10 * 60_000;
/** A child chat that has not moved in this long no longer counts as live work. */
export const CTO_ACTIVE_CHILD_WINDOW_MS = 24 * 60 * 60_000;
/** A spawn on another machine can't be read here: it counts as live this long. */
const REMOTE_SPAWN_LIVE_MS = 6 * 60 * 60_000;
const DAY_MS = 24 * 60 * 60_000;
const SPAWN_RECORDS_CAP = 100;

const SPAWN_STATE_KEY = "cto:spawn-guard:v1";

export type CtoSpawnGuardReason =
  | "concurrent_limit"
  | "helper_limit"
  | "duplicate"
  | "autonomous_burst_limit"
  | "autonomous_daily_limit";

// ── Spawn state ──────────────────────────────────────────────────────────────

type SpawnRecord = {
  atMs: number;
  tool: "spawnChat" | "createLane";
  unattended: boolean;
  title: string | null;
  laneId: string | null;
  sessionId: string | null;
  /** On another machine or DAEX Cloud: not readable here. */
  remote: boolean;
};

type CtoSpawnState = {
  lastHumanAtMs: number | null;
  spawns: SpawnRecord[];
  /**
   * Timestamps of unattended spawns in the last 24h, stored separately from the
   * mixed attended+unattended `spawns` history so attended spawns cannot evict
   * unattended records and bypass `MAX_AUTONOMOUS_SPAWNS_24H`.
   */
  unattendedSpawnAtMs?: number[];
  /**
   * Local lane IDs this CTO created with `createLane`, kept separately from
   * the 24-hour `spawns` history so unarchived lanes remain counted after 24h
   * until they are archived or deleted.
   */
  ownedLaneIds?: string[];
};

const OWNED_LANES_CAP = 200;
const UNATTENDED_DAILY_TIMESTAMPS_CAP = MAX_AUTONOMOUS_SPAWNS_24H + 40;

function readAllState(db: BotKvDb): Record<string, CtoSpawnState> {
  const raw = db.getJson(SPAWN_STATE_KEY);
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return {};
  const out: Record<string, CtoSpawnState> = {};
  for (const [cto, value] of Object.entries(raw as Record<string, unknown>)) {
    if (!value || typeof value !== "object") continue;
    const state = value as Partial<CtoSpawnState>;
    const spawns = Array.isArray(state.spawns)
      ? state.spawns.filter((spawn): spawn is SpawnRecord => Boolean(spawn) && typeof spawn.atMs === "number")
      : [];
    const unattendedSpawnAtMs = Array.isArray(state.unattendedSpawnAtMs)
      ? state.unattendedSpawnAtMs.filter((atMs): atMs is number => typeof atMs === "number" && Number.isFinite(atMs))
      : spawns.filter((spawn) => spawn.unattended).map((spawn) => spawn.atMs);
    out[cto] = {
      lastHumanAtMs: typeof state.lastHumanAtMs === "number" && Number.isFinite(state.lastHumanAtMs) ? state.lastHumanAtMs : null,
      spawns,
      unattendedSpawnAtMs,
      ownedLaneIds: Array.isArray(state.ownedLaneIds)
        ? state.ownedLaneIds.filter((id): id is string => typeof id === "string" && id.trim().length > 0)
        : [],
    };
  }
  return out;
}

function readState(db: BotKvDb, ctoSessionId: string): CtoSpawnState {
  return readAllState(db)[ctoSessionId] ?? { lastHumanAtMs: null, spawns: [], unattendedSpawnAtMs: [], ownedLaneIds: [] };
}

function writeState(db: BotKvDb, ctoSessionId: string, state: CtoSpawnState, nowMs: number): void {
  const all = readAllState(db);
  const unattendedTimestamps = (state.unattendedSpawnAtMs ?? state.spawns.filter((spawn) => spawn.unattended).map((spawn) => spawn.atMs))
    .filter((atMs) => nowMs - atMs <= DAY_MS)
    .slice(-UNATTENDED_DAILY_TIMESTAMPS_CAP);
  all[ctoSessionId] = {
    lastHumanAtMs: state.lastHumanAtMs,
    spawns: state.spawns.filter((spawn) => nowMs - spawn.atMs <= DAY_MS).slice(-SPAWN_RECORDS_CAP),
    unattendedSpawnAtMs: unattendedTimestamps,
    ownedLaneIds: [...new Set(state.ownedLaneIds ?? [])].slice(-OWNED_LANES_CAP),
  };
  db.setJson(SPAWN_STATE_KEY, all);
}

/**
 * The person sent the CTO a message: the "since the person" spawn count
 * starts again. Call it for a message the person typed only, never for a
 * stall nudge, a child's report, a follow or a scheduled wake. Never throws.
 */
export function noteHumanMessageToCto(
  db: BotKvDb | null | undefined,
  sessionId: string,
  atMs: number,
  logger?: Pick<Logger, "warn"> | null,
): void {
  const cto = sessionId.trim();
  if (!db || !cto || !Number.isFinite(atMs)) return;
  try {
    const state = readState(db, cto);
    if (state.lastHumanAtMs !== null && state.lastHumanAtMs >= atMs) return;
    writeState(db, cto, { ...state, lastHumanAtMs: atMs }, atMs);
  } catch (error) {
    logger?.warn("cto.spawn_guard.save_failed", { error: getErrorMessage(error) });
  }
}

// ── The checks ───────────────────────────────────────────────────────────────

export type CtoSpawnRequest = {
  tool: "spawnChat" | "createLane";
  title: string | null;
  modelId?: string | null;
  /** Account instance requested for `spawnChat`; enables usage-limit replacement on another account. */
  instanceId?: string | null;
  /** Resolved local destination lane (`spawnChat`), so a worker taking over an already-counted bare lane is neither double-counted nor rejected as a twin. */
  targetLaneId?: string | null;
  /** A read-only helper on the CTO's own lane: no new worktree. */
  readOnlyHelper: boolean;
  /** Runs on another machine or DAEX Cloud. */
  remote: boolean;
};

type PendingCtoSpawn = {
  id: number;
  atMs: number;
  tool: "spawnChat" | "createLane";
  title: string | null;
  targetLaneId: string | null;
  readOnlyHelper: boolean;
  remote: boolean;
  unattended: boolean;
};

type RecentlyCommittedCtoSpawn = {
  atMs: number;
  tool: "spawnChat" | "createLane";
  title: string | null;
  laneId: string | null;
  sessionId: string | null;
  targetLaneId: string | null;
  readOnlyHelper: boolean;
  remote: boolean;
};

/** Keep committed local spawns visible briefly so overlapping admission reads cannot miss them between snapshot and reserve. */
const RECENT_COMMIT_OVERLAY_MS = 60_000;

/** A CTO child as the guard counts it. */
export type CtoLiveChild = {
  sessionId: string;
  title: string | null;
  laneId: string | null;
  startedAtMs: number;
  readOnlyHelper: boolean;
  /** Account instance this child runs under, when known. */
  instanceId?: string | null;
  /** True when this child is currently blocked/failed on a provider usage limit. */
  usageLimitBlocked?: boolean;
};

export type CtoSpawnFacts = {
  /** The CTO's live child chats here (`ctoLiveChildren`). */
  liveChildren: readonly CtoLiveChild[];
  /** Non-archived lanes here, for lanes the CTO made with `createLane`. Null when unread. */
  liveLanes?: ReadonlyArray<{ id: string; name: string; createdAtMs: number }> | null;
  /** This turn answers a message the person typed. Null when not known. */
  personAskedThisTurn: boolean | null;
};

export type CtoSpawnDecision =
  | { allowed: true; unattended: boolean }
  | { allowed: false; unattended: boolean; reason: CtoSpawnGuardReason; message: string };

/** Lowercase words only, so "Fix: login bug" and "fix login-bug" are one title. */
export function normalizeCtoSpawnTitle(title: string | null | undefined): string {
  return (title ?? "").toLowerCase().replace(/[^\p{L}\p{N}]+/gu, " ").trim();
}

function normalizeInstanceId(value: string | null | undefined): string | null {
  const trimmed = value?.trim();
  return trimmed ? trimmed.toLowerCase() : null;
}

function isUsageLimitBlockedChildSummary(chat: AgentChatSessionSummary): boolean {
  if (chat.usageLimitResume || chat.usageLimitParkedUntil) return true;
  if (
    chat.completion
    && chat.completion.status === "blocked"
    && (isUsageLimitFailureText(chat.completion.blockerDescription) || isUsageLimitFailureText(chat.completion.summary))
  ) {
    return true;
  }
  return false;
}

/**
 * The CTO's children that still count as live work: not archived, not ended,
 * not settled, and moving (a turn running, a card waiting) or moved within
 * `CTO_ACTIVE_CHILD_WINDOW_MS`.
 */
export function ctoLiveChildren(args: {
  ctoSessionId: string;
  chats: readonly AgentChatSessionSummary[];
  settled: (sessionId: string) => boolean;
  primaryLaneIds: ReadonlySet<string>;
  nowMs: number;
}): CtoLiveChild[] {
  const out: CtoLiveChild[] = [];
  for (const chat of args.chats) {
    if (chat.orchestrationParentSessionId?.trim() !== args.ctoSessionId) continue;
    if (chat.sessionId === args.ctoSessionId) continue;
    if (chat.archivedAt || chat.status === "ended" || args.settled(chat.sessionId)) continue;
    const movedMs = Date.parse(chat.lastActivityAt || chat.startedAt);
    const moving = chat.status === "active" || Boolean(chat.currentTurnStartedAt) || Boolean(chat.awaitingInput);
    if (!moving && Number.isFinite(movedMs) && args.nowMs - movedMs > CTO_ACTIVE_CHILD_WINDOW_MS) continue;
    out.push({
      sessionId: chat.sessionId,
      title: chat.title ?? null,
      laneId: chat.laneId ?? null,
      startedAtMs: Date.parse(chat.startedAt),
      readOnlyHelper: chat.permissionMode === "plan" && args.primaryLaneIds.has(chat.laneId),
      instanceId: chat.instanceId?.trim() || null,
      usageLimitBlocked: isUsageLimitBlockedChildSummary(chat),
    });
  }
  return out;
}

const DO_NOT_WORK_AROUND =
  "Do not retry, and do not work around it with createLane, spawnChat on another machine, a terminal, or `daex new chat`. "
  + "Stop here and tell the person what is waiting for their go-ahead (setNeed or your reply).";

/** Decides one spawn from the stored state and the facts read now. Pure. */
export function evaluateCtoSpawn(args: {
  request: CtoSpawnRequest;
  facts: CtoSpawnFacts;
  state: CtoSpawnState;
  nowMs: number;
  pending?: readonly PendingCtoSpawn[];
  recentlyCommitted?: readonly RecentlyCommittedCtoSpawn[];
}): CtoSpawnDecision {
  const { request, facts, state, nowMs } = args;
  const pending = args.pending ?? [];
  const recentlyCommitted = (args.recentlyCommitted ?? []).filter((item) => nowMs - item.atMs <= RECENT_COMMIT_OVERLAY_MS);
  const lastHuman = state.lastHumanAtMs;
  const unattended = facts.personAskedThisTurn !== true
    && (lastHuman === null || nowMs - lastHuman > CTO_UNATTENDED_AFTER_MS);
  const refuse = (reason: CtoSpawnGuardReason, why: string): CtoSpawnDecision => ({
    allowed: false,
    unattended,
    reason,
    message: `${BLOCKED_PREFIX} ${why} ${DO_NOT_WORK_AROUND}`,
  });

  // 1. Concurrency.
  const liveIds = new Set(facts.liveChildren.map((child) => child.sessionId));
  const liveChildLanes = new Set(facts.liveChildren.map((child) => child.laneId).filter(Boolean));
  const liveLaneIds = facts.liveLanes ? new Set(facts.liveLanes.map((lane) => lane.id)) : null;
  // Overlay local children committed after a concurrent caller's roster snapshot
  // so commit-before-reserve races cannot slip past concurrent limits.
  let recentCommittedWorkers = 0;
  let recentCommittedHelpers = 0;
  const recentCommittedTitles: Array<{ title: string | null; label: string; sessionId: string | null }> = [];
  for (const item of recentlyCommitted) {
    if (item.remote || item.tool !== "spawnChat") continue;
    if (item.sessionId && liveIds.has(item.sessionId)) continue;
    if (item.laneId) liveChildLanes.add(item.laneId);
    if (item.sessionId) liveIds.add(item.sessionId);
    if (item.readOnlyHelper) recentCommittedHelpers += 1;
    else recentCommittedWorkers += 1;
    recentCommittedTitles.push({
      title: item.title,
      label: item.sessionId ? `chat ${item.sessionId}` : "a recently started chat",
      sessionId: item.sessionId,
    });
  }
  // Lanes the CTO made with createLane and has put no live chat in yet
  // (including lanes older than 24h via `ownedLaneIds`), plus spawns on other
  // machines and in-flight reserved spawns.
  const bareLaneIds = new Set<string>();
  for (const laneId of state.ownedLaneIds ?? []) {
    if (!laneId || liveChildLanes.has(laneId)) continue;
    if (!liveLaneIds || liveLaneIds.has(laneId)) bareLaneIds.add(laneId);
  }
  for (const spawn of state.spawns) {
    if (spawn.tool !== "createLane" || spawn.remote || !spawn.laneId) continue;
    if (liveChildLanes.has(spawn.laneId)) continue;
    if (liveLaneIds ? liveLaneIds.has(spawn.laneId) : nowMs - spawn.atMs <= REMOTE_SPAWN_LIVE_MS) {
      bareLaneIds.add(spawn.laneId);
    }
  }
  const targetLaneId = request.tool === "spawnChat" && !request.remote ? request.targetLaneId?.trim() || null : null;
  const pendingHelpers = pending.filter((item) => item.readOnlyHelper).length;
  // A pending spawnChat targeting a bare lane replaces that lane's slot instead of adding a new one.
  const pendingTakeoverLanes = new Set<string>();
  let pendingWorkers = 0;
  for (const item of pending) {
    if (item.readOnlyHelper) continue;
    if (item.tool === "spawnChat" && !item.remote && item.targetLaneId && bareLaneIds.has(item.targetLaneId) && !pendingTakeoverLanes.has(item.targetLaneId)) {
      pendingTakeoverLanes.add(item.targetLaneId);
      continue;
    }
    pendingWorkers += 1;
  }
  const requestTakesOverBareLane = Boolean(
    targetLaneId && bareLaneIds.has(targetLaneId) && !pendingTakeoverLanes.has(targetLaneId),
  );
  const bareLanes = Math.max(0, bareLaneIds.size - (requestTakesOverBareLane ? 1 : 0));
  const remoteLive = state.spawns.filter((spawn) => spawn.remote && nowMs - spawn.atMs <= REMOTE_SPAWN_LIVE_MS).length;
  const helpers = facts.liveChildren.filter((child) => child.readOnlyHelper).length + recentCommittedHelpers + pendingHelpers;
  const workers = facts.liveChildren.length - (helpers - pendingHelpers - recentCommittedHelpers) + recentCommittedWorkers + bareLanes + remoteLive + pendingWorkers;
  if (request.readOnlyHelper) {
    if (helpers >= MAX_CONCURRENT_CTO_HELPERS) {
      return refuse("helper_limit", `${helpers} read-only helpers you started are still live (limit ${MAX_CONCURRENT_CTO_HELPERS}). Read their results, then settle the finished ones (settleSession) before starting another.`);
    }
  } else if (workers >= MAX_CONCURRENT_CTO_SPAWNS) {
    return refuse("concurrent_limit", `${workers} chats or lanes you started are still live (limit ${MAX_CONCURRENT_CTO_SPAWNS}). Steer or finish one, and settle the finished ones (settleSession), before starting more. Launching a larger batch needs the person's go-ahead.`);
  }

  // 2. Duplicates.
  const title = normalizeCtoSpawnTitle(request.title);
  if (title) {
    const requestedInstanceId = request.tool === "spawnChat" ? normalizeInstanceId(request.instanceId) : null;
    // Exempt a child blocked on a provider usage limit when spawning a
    // replacement explicitly targeting a different account instance.
    const exemptUsageLimitChildIds = new Set<string>();
    if (requestedInstanceId) {
      for (const child of facts.liveChildren) {
        if (!child.usageLimitBlocked) continue;
        if (normalizeInstanceId(child.instanceId) !== requestedInstanceId) {
          exemptUsageLimitChildIds.add(child.sessionId);
        }
      }
    }
    const nonExemptLiveChildLanes = new Set<string>();
    for (const child of facts.liveChildren) {
      if (!exemptUsageLimitChildIds.has(child.sessionId) && child.laneId) {
        nonExemptLiveChildLanes.add(child.laneId);
      }
    }
    const exemptUsageLimitLaneIds = new Set<string>();
    for (const child of facts.liveChildren) {
      if (exemptUsageLimitChildIds.has(child.sessionId) && child.laneId && !nonExemptLiveChildLanes.has(child.laneId)) {
        exemptUsageLimitLaneIds.add(child.laneId);
      }
    }
    const recent = (atMs: number) => Number.isFinite(atMs) && nowMs - atMs <= CTO_DUPLICATE_SPAWN_WINDOW_MS;
    const twinChat = facts.liveChildren.find(
      (child) => !exemptUsageLimitChildIds.has(child.sessionId)
        && recent(child.startedAtMs)
        && normalizeCtoSpawnTitle(child.title) === title,
    );
    const twinLane = request.tool === "createLane"
      ? facts.liveLanes?.find((lane) => recent(lane.createdAtMs) && normalizeCtoSpawnTitle(lane.name) === title)
      : undefined;
    const twinRemote = state.spawns.find((spawn) => spawn.remote && recent(spawn.atMs) && normalizeCtoSpawnTitle(spawn.title) === title);
    const twinSpawn = state.spawns.find((spawn) => !spawn.remote && recent(spawn.atMs)
      && normalizeCtoSpawnTitle(spawn.title) === title
      && !(spawn.sessionId && exemptUsageLimitChildIds.has(spawn.sessionId))
      && !(request.tool === "spawnChat" && spawn.tool === "createLane" && spawn.laneId && exemptUsageLimitLaneIds.has(spawn.laneId))
      // Putting a worker into the bare lane that `createLane` just made is not a duplicate.
      && !(targetLaneId && spawn.tool === "createLane" && spawn.laneId === targetLaneId)
      && ((spawn.sessionId && liveIds.has(spawn.sessionId)) || (spawn.tool === "createLane" && spawn.laneId && liveLaneIds?.has(spawn.laneId))));
    const twinPending = pending.find((item) => normalizeCtoSpawnTitle(item.title) === title);
    const twinRecent = recentCommittedTitles.find(
      (item) => !(item.sessionId && exemptUsageLimitChildIds.has(item.sessionId))
        && normalizeCtoSpawnTitle(item.title) === title,
    );
    const twin = twinChat
      ? `chat ${twinChat.sessionId}`
      : twinLane ? `lane ${twinLane.id}`
        : twinSpawn ? (twinSpawn.sessionId ? `chat ${twinSpawn.sessionId}` : `lane ${twinSpawn.laneId}`)
          : twinRemote ? `${twinRemote.sessionId ? `chat ${twinRemote.sessionId}` : "a launch"} on another machine`
            : twinPending ? `an in-flight ${twinPending.tool}`
              : twinRecent ? twinRecent.label
                : null;
    if (twin) {
      return refuse("duplicate", `You already started "${request.title?.trim()}" in the last ${Math.round(CTO_DUPLICATE_SPAWN_WINDOW_MS / 60_000)} minutes (${twin}) and it is still live. Inspect it (getChatStatus, getChatTranscript) and steer it (sendChatMessage) instead of starting a copy.`);
    }
  }

  if (unattended) {
    // 3. Since the person's last message.
    const sinceHuman = state.spawns.filter((spawn) => lastHuman === null || spawn.atMs > lastHuman).length
      + pending.filter((item) => lastHuman === null || item.atMs > lastHuman).length;
    if (sinceHuman >= MAX_AUTONOMOUS_SPAWNS_SINCE_HUMAN) {
      return refuse("autonomous_burst_limit", `You started ${sinceHuman} chats or lanes since the person last wrote to you (limit ${MAX_AUTONOMOUS_SPAWNS_SINCE_HUMAN} without them).`);
    }
    // 4. The rolling day.
    const unattendedTimestamps = state.unattendedSpawnAtMs
      ?? state.spawns.filter((spawn) => spawn.unattended).map((spawn) => spawn.atMs);
    const today = unattendedTimestamps.filter((atMs) => nowMs - atMs <= DAY_MS).length
      + pending.filter((item) => item.unattended && nowMs - item.atMs <= DAY_MS).length;
    if (today >= MAX_AUTONOMOUS_SPAWNS_24H) {
      return refuse("autonomous_daily_limit", `You started ${today} chats or lanes on your own in the last 24 hours (limit ${MAX_AUTONOMOUS_SPAWNS_24H}).`);
    }
  }
  return { allowed: true, unattended };
}

const BLOCKED_PREFIX = "Blocked by the CTO spawn guard.";

export type CtoSpawnRefusal = {
  success: false;
  blockedByGuard: true;
  guardReason: CtoSpawnGuardReason;
  error: string;
};

export function ctoSpawnRefusal(decision: Extract<CtoSpawnDecision, { allowed: false }>): CtoSpawnRefusal {
  return { success: false, blockedByGuard: true, guardReason: decision.reason, error: decision.message };
}

export type CtoSpawnReservation =
  | {
      allowed: true;
      unattended: boolean;
      commit: (outcome: { laneId?: string | null; sessionId?: string | null; remote?: boolean; createdNewLane?: boolean }) => void;
      release: () => void;
    }
  | Extract<CtoSpawnDecision, { allowed: false }>;

export type CtoSpawnGuard = {
  /** Decides one spawn and logs a refusal. A read that fails lets the spawn through. */
  check: (args: { ctoSessionId: string; request: CtoSpawnRequest; facts: CtoSpawnFacts }) => CtoSpawnDecision;
  /** Atomically checks and reserves in-flight capacity across overlapping tool calls. */
  reserve?: (args: { ctoSessionId: string; request: CtoSpawnRequest; facts: CtoSpawnFacts }) => CtoSpawnReservation;
  /** A spawn the guard allowed happened: counted and logged. */
  recordSpawn: (args: {
    ctoSessionId: string;
    request: CtoSpawnRequest;
    unattended: boolean;
    laneId?: string | null;
    sessionId?: string | null;
    createdNewLane?: boolean;
  }) => void;
  noteHumanMessage: (ctoSessionId: string, atMs?: number) => void;
};

export function createCtoSpawnGuard(deps: {
  db: BotKvDb | null;
  logger?: Pick<Logger, "warn" | "info"> | null;
  now?: () => number;
}): CtoSpawnGuard {
  const now = deps.now ?? (() => Date.now());
  const { db, logger } = deps;
  const pendingByCto = new Map<string, PendingCtoSpawn[]>();
  const recentlyCommittedByCto = new Map<string, RecentlyCommittedCtoSpawn[]>();
  let nextPendingId = 1;
  const readRecentCommitted = (ctoSessionId: string, nowMs: number): RecentlyCommittedCtoSpawn[] => {
    const fresh = (recentlyCommittedByCto.get(ctoSessionId) ?? []).filter((item) => nowMs - item.atMs <= RECENT_COMMIT_OVERLAY_MS);
    if (fresh.length) recentlyCommittedByCto.set(ctoSessionId, fresh);
    else recentlyCommittedByCto.delete(ctoSessionId);
    return fresh;
  };

  const loadState = (ctoSessionId: string, facts: CtoSpawnFacts, nowMs: number): CtoSpawnState => {
    let state: CtoSpawnState = { lastHumanAtMs: null, spawns: [], ownedLaneIds: [] };
    try {
      if (db) {
        state = readState(db, ctoSessionId);
        // Prune archived/deleted lanes from `ownedLaneIds` once liveLanes confirms they're gone.
        if (facts.liveLanes && state.ownedLaneIds?.length) {
          const liveSet = new Set(facts.liveLanes.map((lane) => lane.id));
          const kept = state.ownedLaneIds.filter((id) => liveSet.has(id));
          if (kept.length !== state.ownedLaneIds.length) {
            state = { ...state, ownedLaneIds: kept };
            writeState(db, ctoSessionId, state, nowMs);
          }
        }
      }
    } catch (error) {
      logger?.warn("cto.spawn_guard.read_failed", { error: getErrorMessage(error) });
    }
    return state;
  };

  const recordSpawn: CtoSpawnGuard["recordSpawn"] = ({ ctoSessionId, request, unattended, laneId, sessionId, createdNewLane }) => {
    const nowMs = now();
    if (!db) return;
    try {
      const state = readState(db, ctoSessionId);
      state.spawns.push({
        atMs: nowMs,
        tool: request.tool,
        unattended,
        title: request.title?.trim() || null,
        laneId: laneId ?? null,
        sessionId: sessionId ?? null,
        remote: request.remote,
      });
      if (unattended) {
        state.unattendedSpawnAtMs = [...(state.unattendedSpawnAtMs ?? []), nowMs];
      }
      if ((request.tool === "createLane" || createdNewLane === true) && !request.remote && laneId) {
        state.ownedLaneIds = [...(state.ownedLaneIds ?? []), laneId];
      }
      writeState(db, ctoSessionId, state, nowMs);
      logger?.info("cto.spawn_guard.allowed", {
        ctoSessionId,
        tool: request.tool,
        unattended,
        laneId: laneId ?? null,
        sessionId: sessionId ?? null,
        modelId: request.modelId ?? null,
      });
    } catch (error) {
      logger?.warn("cto.spawn_guard.save_failed", { error: getErrorMessage(error) });
    }
  };

  const check: CtoSpawnGuard["check"] = ({ ctoSessionId, request, facts }) => {
    const nowMs = now();
    const state = loadState(ctoSessionId, facts, nowMs);
    const decision = evaluateCtoSpawn({
      request,
      facts,
      state,
      nowMs,
      pending: pendingByCto.get(ctoSessionId) ?? [],
      recentlyCommitted: readRecentCommitted(ctoSessionId, nowMs),
    });
    if (!decision.allowed) {
      logger?.info("cto.spawn_guard.blocked", {
        ctoSessionId,
        tool: request.tool,
        reason: decision.reason,
        unattended: decision.unattended,
        modelId: request.modelId ?? null,
      });
    }
    return decision;
  };

  const reserve: NonNullable<CtoSpawnGuard["reserve"]> = ({ ctoSessionId, request, facts }) => {
    const decision = check({ ctoSessionId, request, facts });
    if (!decision.allowed) return decision;
    const entry: PendingCtoSpawn = {
      id: nextPendingId++,
      atMs: now(),
      tool: request.tool,
      title: request.title?.trim() || null,
      targetLaneId: request.targetLaneId?.trim() || null,
      readOnlyHelper: request.readOnlyHelper,
      remote: request.remote,
      unattended: decision.unattended,
    };
    pendingByCto.set(ctoSessionId, [...(pendingByCto.get(ctoSessionId) ?? []), entry]);
    let settled = false;
    const removePending = () => {
      if (settled) return;
      settled = true;
      const list = (pendingByCto.get(ctoSessionId) ?? []).filter((item) => item.id !== entry.id);
      if (list.length) pendingByCto.set(ctoSessionId, list);
      else pendingByCto.delete(ctoSessionId);
    };
    return {
      allowed: true,
      unattended: decision.unattended,
      commit: ({ laneId, sessionId, remote, createdNewLane }) => {
        if (settled) return;
        const commitNowMs = now();
        const committedRemote = remote ?? request.remote;
        if (!committedRemote) {
          const fresh = readRecentCommitted(ctoSessionId, commitNowMs);
          fresh.push({
            atMs: commitNowMs,
            tool: request.tool,
            title: request.title?.trim() || null,
            laneId: laneId ?? null,
            sessionId: sessionId ?? null,
            targetLaneId: request.targetLaneId?.trim() || null,
            readOnlyHelper: request.readOnlyHelper,
            remote: false,
          });
          recentlyCommittedByCto.set(ctoSessionId, fresh.slice(-SPAWN_RECORDS_CAP));
        }
        removePending();
        recordSpawn({
          ctoSessionId,
          request: { ...request, remote: committedRemote },
          unattended: decision.unattended,
          laneId: laneId ?? null,
          sessionId: sessionId ?? null,
          ...(createdNewLane ? { createdNewLane: true } : {}),
        });
      },
      release: removePending,
    };
  };

  return {
    check,
    reserve,
    recordSpawn,
    noteHumanMessage: (ctoSessionId, atMs) => noteHumanMessageToCto(db, ctoSessionId, atMs ?? now(), logger),
  };
}
