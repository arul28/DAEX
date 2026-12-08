import type { AgentChatSessionSummary } from "../../../shared/types/chat";
import type { UsageSnapshot, UsageWindow } from "../../../shared/types/usage";
import type { Logger } from "../logging/logger";
import { getErrorMessage } from "../shared/utils";
import { findUsageAccount } from "../usage/usageAccountId";

/**
 * The CTO's spawn guard: the circuit breaker in front of `spawnChat` and
 * `createLane`, and the CTO's activity log.
 *
 * A CTO that runs unattended (child reports, stall nudges, schedules) can
 * otherwise start chat after chat, each in its own worktree, until the week's
 * quota is gone. Every spawn passes five checks, in order:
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
 * 5. Quota: an unattended spawn is refused when the account it would run on
 *    has `CTO_QUOTA_LOW_PERCENT_USED`% or more of its weekly (or monthly)
 *    quota used.
 *
 * "Unattended" means the turn does not answer a message the person typed and
 * the person's last message is older than `CTO_UNATTENDED_AFTER_MS`.
 *
 * State lives in the kv store (`cto:spawn-guard:v1`, `cto:activity-log:v1`,
 * each with the scout's `kvSuffix`), so a brain restart does not reset it.
 */

export const MAX_CONCURRENT_CTO_SPAWNS = 6;
export const MAX_CONCURRENT_CTO_HELPERS = 4;
export const MAX_AUTONOMOUS_SPAWNS_SINCE_HUMAN = 6;
export const MAX_AUTONOMOUS_SPAWNS_24H = 15;
export const CTO_DUPLICATE_SPAWN_WINDOW_MS = 6 * 60 * 60_000;
export const CTO_UNATTENDED_AFTER_MS = 10 * 60_000;
export const CTO_QUOTA_LOW_PERCENT_USED = 85;
export const CTO_ACTIVITY_LOG_CAP = 200;
/** A child chat that has not moved in this long no longer counts as live work. */
export const CTO_ACTIVE_CHILD_WINDOW_MS = 24 * 60 * 60_000;
/** A spawn on another machine can't be read here: it counts as live this long. */
const REMOTE_SPAWN_LIVE_MS = 6 * 60 * 60_000;
const DAY_MS = 24 * 60 * 60_000;
const SPAWN_RECORDS_CAP = 100;

const SPAWN_STATE_KEY = "cto:spawn-guard:v1";
const ACTIVITY_LOG_KEY = "cto:activity-log:v1";

export type CtoKvDb = { getJson: (key: string) => unknown; setJson: (key: string, value: unknown) => void };

const kvKey = (key: string, kvSuffix: string | null | undefined): string => `${key}${kvSuffix ?? ""}`;

// ── Activity log ─────────────────────────────────────────────────────────────

export type CtoSpawnGuardReason =
  | "concurrent_limit"
  | "helper_limit"
  | "duplicate"
  | "autonomous_burst_limit"
  | "autonomous_daily_limit"
  | "quota_low";

export type CtoActivityKind =
  | "spawn_allowed"
  | "spawn_blocked"
  | "stall_nudge"
  | "stall_nudges_paused";

/** One line of "why was the CTO active, and what did it start or run into". */
export type CtoActivityEntry = {
  at: string;
  atMs: number;
  ctoSessionId: string;
  kind: CtoActivityKind;
  tool?: "spawnChat" | "createLane";
  reason?: CtoSpawnGuardReason;
  /** One sentence: what happened. */
  detail?: string;
  title?: string | null;
  modelId?: string | null;
  laneId?: string | null;
  sessionId?: string | null;
  /** The spawn ran with nobody watching. */
  unattended?: boolean;
  /** Stall nudges: the children named and what each is stuck on. */
  children?: Array<{ sessionId: string; kind: string }>;
};

function readLog(db: CtoKvDb, kvSuffix: string | null | undefined): CtoActivityEntry[] {
  const raw = db.getJson(kvKey(ACTIVITY_LOG_KEY, kvSuffix));
  if (!Array.isArray(raw)) return [];
  return raw.filter((item): item is CtoActivityEntry =>
    Boolean(item) && typeof item === "object"
    && typeof (item as CtoActivityEntry).ctoSessionId === "string"
    && typeof (item as CtoActivityEntry).atMs === "number"
    && typeof (item as CtoActivityEntry).kind === "string");
}

/** Adds one entry to the CTO's activity log, keeping the newest `CTO_ACTIVITY_LOG_CAP`. Never throws. */
export function appendCtoActivity(
  db: CtoKvDb | null | undefined,
  kvSuffix: string | null | undefined,
  entry: Omit<CtoActivityEntry, "at"> & { at?: string },
  logger?: Pick<Logger, "warn"> | null,
): void {
  if (!db) return;
  try {
    const log = readLog(db, kvSuffix);
    log.push({ ...entry, at: entry.at ?? new Date(entry.atMs).toISOString() });
    db.setJson(kvKey(ACTIVITY_LOG_KEY, kvSuffix), log.slice(-CTO_ACTIVITY_LOG_CAP));
  } catch (error) {
    logger?.warn("cto.activity_log.save_failed", { error: getErrorMessage(error) });
  }
}

/** The CTO's activity log, oldest first; one CTO's when `ctoSessionId` is given. */
export function getCtoActivityLog(
  db: CtoKvDb | null | undefined,
  kvSuffix: string | null | undefined,
  options: { ctoSessionId?: string | null; limit?: number } = {},
): CtoActivityEntry[] {
  if (!db) return [];
  const cto = options.ctoSessionId?.trim();
  const log = readLog(db, kvSuffix).filter((entry) => !cto || entry.ctoSessionId === cto);
  return options.limit && options.limit > 0 ? log.slice(-options.limit) : log;
}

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

type CtoSpawnState = { lastHumanAtMs: number | null; spawns: SpawnRecord[] };

function readAllState(db: CtoKvDb, kvSuffix: string | null | undefined): Record<string, CtoSpawnState> {
  const raw = db.getJson(kvKey(SPAWN_STATE_KEY, kvSuffix));
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return {};
  const out: Record<string, CtoSpawnState> = {};
  for (const [cto, value] of Object.entries(raw as Record<string, unknown>)) {
    if (!value || typeof value !== "object") continue;
    const state = value as Partial<CtoSpawnState>;
    out[cto] = {
      lastHumanAtMs: typeof state.lastHumanAtMs === "number" && Number.isFinite(state.lastHumanAtMs) ? state.lastHumanAtMs : null,
      spawns: Array.isArray(state.spawns)
        ? state.spawns.filter((spawn): spawn is SpawnRecord => Boolean(spawn) && typeof spawn.atMs === "number")
        : [],
    };
  }
  return out;
}

function readState(db: CtoKvDb, kvSuffix: string | null | undefined, ctoSessionId: string): CtoSpawnState {
  return readAllState(db, kvSuffix)[ctoSessionId] ?? { lastHumanAtMs: null, spawns: [] };
}

function writeState(db: CtoKvDb, kvSuffix: string | null | undefined, ctoSessionId: string, state: CtoSpawnState, nowMs: number): void {
  const all = readAllState(db, kvSuffix);
  all[ctoSessionId] = {
    lastHumanAtMs: state.lastHumanAtMs,
    spawns: state.spawns.filter((spawn) => nowMs - spawn.atMs <= DAY_MS).slice(-SPAWN_RECORDS_CAP),
  };
  db.setJson(kvKey(SPAWN_STATE_KEY, kvSuffix), all);
}

/**
 * The person sent the CTO a message: the "since the person" spawn count
 * starts again. Call it for a message the person typed only, never for a
 * stall nudge, a child's report, a follow or a scheduled wake. Never throws.
 */
export function noteHumanMessageToCto(
  db: CtoKvDb | null | undefined,
  kvSuffix: string | null | undefined,
  sessionId: string,
  atMs: number,
  logger?: Pick<Logger, "warn"> | null,
): void {
  const cto = sessionId.trim();
  if (!db || !cto || !Number.isFinite(atMs)) return;
  try {
    const state = readState(db, kvSuffix, cto);
    if (state.lastHumanAtMs !== null && state.lastHumanAtMs >= atMs) return;
    writeState(db, kvSuffix, cto, { ...state, lastHumanAtMs: atMs }, atMs);
  } catch (error) {
    logger?.warn("cto.spawn_guard.save_failed", { error: getErrorMessage(error) });
  }
}

// ── The checks ───────────────────────────────────────────────────────────────

export type CtoSpawnRequest = {
  tool: "spawnChat" | "createLane";
  title: string | null;
  modelId?: string | null;
  /** The chat's provider (`spawnChat`), for the quota check. */
  provider?: string | null;
  /** The account the person or the CTO named, if any. */
  instanceId?: string | null;
  /** A read-only helper on the CTO's own lane: no new worktree. */
  readOnlyHelper: boolean;
  /** Runs on another machine or DAEX Cloud. */
  remote: boolean;
};

/** A CTO child as the guard counts it. */
export type CtoLiveChild = {
  sessionId: string;
  title: string | null;
  laneId: string | null;
  startedAtMs: number;
  readOnlyHelper: boolean;
};

export type CtoSpawnFacts = {
  /** The CTO's live child chats here (`ctoLiveChildren`). */
  liveChildren: readonly CtoLiveChild[];
  /** Non-archived lanes here, for lanes the CTO made with `createLane`. Null when unread. */
  liveLanes?: ReadonlyArray<{ id: string; name: string; createdAtMs: number }> | null;
  /** This turn answers a message the person typed. Null when not known. */
  personAskedThisTurn: boolean | null;
  usage?: UsageSnapshot | null;
};

export type CtoSpawnDecision =
  | { allowed: true; unattended: boolean }
  | { allowed: false; unattended: boolean; reason: CtoSpawnGuardReason; message: string };

/** Lowercase words only, so "Fix: login bug" and "fix login-bug" are one title. */
export function normalizeCtoSpawnTitle(title: string | null | undefined): string {
  return (title ?? "").toLowerCase().replace(/[^\p{L}\p{N}]+/gu, " ").trim();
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
    });
  }
  return out;
}

const USAGE_PROVIDERS = new Set(["claude", "codex", "cursor", "copilot", "grok", "opencode", "kimi", "muse", "antigravity"]);

/**
 * The fullest long window (weekly, else monthly) of the account the chat would
 * run on: the named account, else smart balance's next pick, else the
 * provider's emptiest account (the best case). Null when nothing is known.
 */
export function ctoSpawnQuotaWindow(
  usage: UsageSnapshot | null | undefined,
  provider: string | null | undefined,
  instanceId: string | null | undefined,
): UsageWindow | null {
  if (!usage?.windows?.length || !provider || !USAGE_PROVIDERS.has(provider)) return null;
  const long = usage.windows.filter((window) =>
    window.provider === provider
    && (window.windowType === "weekly" || window.windowType === "monthly")
    && !window.unlimited
    && Number.isFinite(window.percentUsed));
  if (!long.length) return null;
  const pickedInstance = instanceId?.trim()
    || usage.balanceNext?.find((next) => next.provider === provider)?.instanceId
    || null;
  const fullest = (windows: UsageWindow[]): UsageWindow | null =>
    windows.reduce<UsageWindow | null>((best, window) => (!best || window.percentUsed > best.percentUsed ? window : best), null);
  if (pickedInstance) {
    const accountId = findUsageAccount(usage.accounts, provider, pickedInstance)?.id ?? `${provider}:${pickedInstance}`;
    const mine = long.filter((window) => window.accountId === accountId);
    if (mine.length) return fullest(mine);
    // Hosts that predate account attribution: the one account there is.
    const unattributed = long.filter((window) => !window.accountId);
    if (unattributed.length) return fullest(unattributed);
    return null;
  }
  // No account named: the account with the most room still left.
  const byAccount = new Map<string, UsageWindow[]>();
  for (const window of long) {
    const key = window.accountId ?? "";
    byAccount.set(key, [...(byAccount.get(key) ?? []), window]);
  }
  let best: UsageWindow | null = null;
  for (const windows of byAccount.values()) {
    const worst = fullest(windows);
    if (worst && (!best || worst.percentUsed < best.percentUsed)) best = worst;
  }
  return best;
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
}): CtoSpawnDecision {
  const { request, facts, state, nowMs } = args;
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
  // Lanes the CTO made with createLane and has put no live chat in yet, and
  // spawns on other machines (unreadable here, so live for a while).
  const bareLanes = state.spawns.filter((spawn) =>
    spawn.tool === "createLane" && !spawn.remote && spawn.laneId
    && (liveLaneIds ? liveLaneIds.has(spawn.laneId) : nowMs - spawn.atMs <= REMOTE_SPAWN_LIVE_MS)
    && !liveChildLanes.has(spawn.laneId)).length;
  const remoteLive = state.spawns.filter((spawn) => spawn.remote && nowMs - spawn.atMs <= REMOTE_SPAWN_LIVE_MS).length;
  const helpers = facts.liveChildren.filter((child) => child.readOnlyHelper).length;
  const workers = facts.liveChildren.length - helpers + bareLanes + remoteLive;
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
    const recent = (atMs: number) => Number.isFinite(atMs) && nowMs - atMs <= CTO_DUPLICATE_SPAWN_WINDOW_MS;
    const twinChat = facts.liveChildren.find((child) => recent(child.startedAtMs) && normalizeCtoSpawnTitle(child.title) === title);
    const twinLane = request.tool === "createLane"
      ? facts.liveLanes?.find((lane) => recent(lane.createdAtMs) && normalizeCtoSpawnTitle(lane.name) === title)
      : undefined;
    const twinRemote = state.spawns.find((spawn) => spawn.remote && recent(spawn.atMs) && normalizeCtoSpawnTitle(spawn.title) === title);
    const twinSpawn = state.spawns.find((spawn) => !spawn.remote && recent(spawn.atMs)
      && normalizeCtoSpawnTitle(spawn.title) === title
      && ((spawn.sessionId && liveIds.has(spawn.sessionId)) || (spawn.tool === "createLane" && spawn.laneId && liveLaneIds?.has(spawn.laneId))));
    const twin = twinChat
      ? `chat ${twinChat.sessionId}`
      : twinLane ? `lane ${twinLane.id}`
        : twinSpawn ? (twinSpawn.sessionId ? `chat ${twinSpawn.sessionId}` : `lane ${twinSpawn.laneId}`)
          : twinRemote ? `${twinRemote.sessionId ? `chat ${twinRemote.sessionId}` : "a launch"} on another machine`
            : null;
    if (twin) {
      return refuse("duplicate", `You already started "${request.title?.trim()}" in the last ${CTO_DUPLICATE_SPAWN_WINDOW_MS / 3_600_000} hours (${twin}) and it is still live. Inspect it (getChatStatus, getChatTranscript) and steer it (sendChatMessage) instead of starting a copy.`);
    }
  }

  if (unattended) {
    // 3. Since the person's last message.
    const sinceHuman = state.spawns.filter((spawn) => lastHuman === null || spawn.atMs > lastHuman).length;
    if (sinceHuman >= MAX_AUTONOMOUS_SPAWNS_SINCE_HUMAN) {
      return refuse("autonomous_burst_limit", `You started ${sinceHuman} chats or lanes since the person last wrote to you (limit ${MAX_AUTONOMOUS_SPAWNS_SINCE_HUMAN} without them).`);
    }
    // 4. The rolling day.
    const today = state.spawns.filter((spawn) => spawn.unattended && nowMs - spawn.atMs <= DAY_MS).length;
    if (today >= MAX_AUTONOMOUS_SPAWNS_24H) {
      return refuse("autonomous_daily_limit", `You started ${today} chats or lanes on your own in the last 24 hours (limit ${MAX_AUTONOMOUS_SPAWNS_24H}).`);
    }
    // 5. Quota headroom.
    if (request.tool === "spawnChat") {
      const window = ctoSpawnQuotaWindow(facts.usage, request.provider, request.instanceId);
      if (window && window.percentUsed >= CTO_QUOTA_LOW_PERCENT_USED) {
        const used = Math.round(window.percentUsed);
        const period = window.windowType === "monthly" ? "monthly" : "weekly";
        const level = used >= 100 ? `is used up (${used}%)` : `is ${used}% used (${Math.max(0, 100 - used)}% left)`;
        return refuse("quota_low", `The ${request.provider} account this chat would run on ${level} on its ${period} quota, resetting ${window.resetsAt}. Starting unattended work now would drain what is left of the person's ${period} usage.`);
      }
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

export type CtoSpawnGuard = {
  /** Decides one spawn and logs a refusal. A read that fails lets the spawn through. */
  check: (args: { ctoSessionId: string; request: CtoSpawnRequest; facts: CtoSpawnFacts }) => CtoSpawnDecision;
  /** A spawn the guard allowed happened: counted and logged. */
  recordSpawn: (args: {
    ctoSessionId: string;
    request: CtoSpawnRequest;
    unattended: boolean;
    laneId?: string | null;
    sessionId?: string | null;
  }) => void;
  noteHumanMessage: (ctoSessionId: string, atMs?: number) => void;
  activityLog: (options?: { ctoSessionId?: string | null; limit?: number }) => CtoActivityEntry[];
};

export function createCtoSpawnGuard(deps: {
  db: CtoKvDb | null;
  kvSuffix?: string | null;
  logger?: Pick<Logger, "warn" | "info"> | null;
  now?: () => number;
}): CtoSpawnGuard {
  const now = deps.now ?? (() => Date.now());
  const { db, kvSuffix, logger } = deps;
  return {
    check: ({ ctoSessionId, request, facts }) => {
      const nowMs = now();
      let state: CtoSpawnState = { lastHumanAtMs: null, spawns: [] };
      try {
        if (db) state = readState(db, kvSuffix, ctoSessionId);
      } catch (error) {
        logger?.warn("cto.spawn_guard.read_failed", { error: getErrorMessage(error) });
      }
      const decision = evaluateCtoSpawn({ request, facts, state, nowMs });
      if (!decision.allowed) {
        logger?.info("cto.spawn_guard.blocked", { ctoSessionId, tool: request.tool, reason: decision.reason });
        appendCtoActivity(db, kvSuffix, {
          atMs: nowMs,
          ctoSessionId,
          kind: "spawn_blocked",
          tool: request.tool,
          reason: decision.reason,
          detail: decision.message,
          title: request.title,
          modelId: request.modelId ?? null,
          unattended: decision.unattended,
        }, logger);
      }
      return decision;
    },
    recordSpawn: ({ ctoSessionId, request, unattended, laneId, sessionId }) => {
      const nowMs = now();
      if (!db) return;
      try {
        const state = readState(db, kvSuffix, ctoSessionId);
        state.spawns.push({
          atMs: nowMs,
          tool: request.tool,
          unattended,
          title: request.title?.trim() || null,
          laneId: laneId ?? null,
          sessionId: sessionId ?? null,
          remote: request.remote,
        });
        writeState(db, kvSuffix, ctoSessionId, state, nowMs);
      } catch (error) {
        logger?.warn("cto.spawn_guard.save_failed", { error: getErrorMessage(error) });
      }
      appendCtoActivity(db, kvSuffix, {
        atMs: nowMs,
        ctoSessionId,
        kind: "spawn_allowed",
        tool: request.tool,
        title: request.title?.trim() || null,
        modelId: request.modelId ?? null,
        laneId: laneId ?? null,
        sessionId: sessionId ?? null,
        unattended,
      }, logger);
    },
    noteHumanMessage: (ctoSessionId, atMs) => noteHumanMessageToCto(db, kvSuffix, ctoSessionId, atMs ?? now(), logger),
    activityLog: (options) => getCtoActivityLog(db, kvSuffix, options),
  };
}
