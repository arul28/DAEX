import { createPersistedRateWindow, type RateWindowKv } from "../shared/persistedRateWindow";

/**
 * Limits on chats that agents start (`chat.createSession` from an agent,
 * `daex new chat`, an orchestrated child). A person's own creates never pass
 * through here.
 *
 * Without them any agent could start chat after chat, or chats that start
 * chats, on any provider, until the week's quota was gone. Three checks, in
 * order:
 *
 * 1. Depth: the person's chat is depth 0, its children 1, theirs 2. A chat at
 *    depth `MAX_AGENT_SPAWN_DEPTH - 1` cannot start another.
 * 2. Live children: at most `MAX_LIVE_CHILDREN_PER_PARENT` live chats under
 *    the caller, and `MAX_LIVE_CHILDREN_PER_ROOT` live chats anywhere under
 *    the person's chat the caller descends from.
 * 3. Burst: at most `MAX_AGENT_SPAWNS_PER_HOUR` starts by the caller in a
 *    rolling hour since the person last wrote in the caller's chat.
 */

export const MAX_AGENT_SPAWN_DEPTH = 5;
export const MAX_LIVE_CHILDREN_PER_PARENT = 25;
export const MAX_LIVE_CHILDREN_PER_ROOT = 40;
export const MAX_AGENT_SPAWNS_PER_HOUR = 60;
export const AGENT_SPAWN_WINDOW_MS = 60 * 60_000;
/** An idle child that moved this recently still counts as live work. */
export const LIVE_CHILD_RECENT_MS = 10 * 60_000;

/** A loaded chat as the guard sees it. */
export type AgentSpawnNode = {
  id: string;
  /** The chat that started it (`orchestrationParentSessionId`, else `launchedBySessionId`). */
  parentId: string | null;
  /** Running, or moved within `LIVE_CHILD_RECENT_MS`, and not archived or deleted. */
  live: boolean;
};

export type AgentSpawnRefusal = {
  ok: false;
  reason: "depth" | "live_children" | "live_tree" | "burst";
  message: string;
};

export type AgentSpawnCheck = { ok: true; depth: number } | AgentSpawnRefusal;

/** True when a child counts as live work. */
export function isLiveSpawnChild(args: {
  deleted?: boolean;
  archivedAt?: string | null;
  running: boolean;
  lastActivityAt?: string | null;
  nowMs: number;
}): boolean {
  if (args.deleted || args.archivedAt) return false;
  if (args.running) return true;
  const at = args.lastActivityAt ? Date.parse(args.lastActivityAt) : Number.NaN;
  return Number.isFinite(at) && args.nowMs - at < LIVE_CHILD_RECENT_MS;
}

/**
 * The chain from `sessionId` up to the chat no agent started, nearest first
 * (`sessionId` itself included). A loop in the links ends the walk.
 */
export function spawnAncestry(sessionId: string, parentOf: (id: string) => string | null): string[] {
  const chain: string[] = [];
  const seen = new Set<string>();
  let current: string | null = sessionId.trim() || null;
  while (current && !seen.has(current) && chain.length <= 64) {
    seen.add(current);
    chain.push(current);
    const parent = parentOf(current)?.trim() || null;
    current = parent && parent !== current ? parent : null;
  }
  return chain;
}

/** Spawn starts in the window, newest last. */
export function recentSpawnTimes(times: readonly number[] | undefined, nowMs: number): number[] {
  return (times ?? []).filter((at) => nowMs - at < AGENT_SPAWN_WINDOW_MS);
}

/** Rolling per-parent spawn timestamp tracker cleared when the person writes. */
export type AgentSpawnBurstTracker = {
  recent: (callerSessionId: string, nowMs?: number) => number[];
  note: (callerSessionId: string, nowMs?: number) => void;
  clear: (callerSessionId: string) => void;
};

/** kv key of the spawn burst tracker's times, so a restart keeps them. */
export const AGENT_SPAWN_BURST_KV_KEY = "agent-chat:spawn-burst:v1";
/** kv key of the agent lane guard's hourly times, so a restart keeps them. */
export const AGENT_LANE_BURST_KV_KEY = "agent-lanes:burst:v1";

/** `db`: the project kv; the times then survive a restart. */
export function createAgentSpawnBurstTracker(options: { db?: RateWindowKv | null } = {}): AgentSpawnBurstTracker {
  const spawnTimes = createPersistedRateWindow({
    db: options.db,
    key: AGENT_SPAWN_BURST_KV_KEY,
    windowMs: AGENT_SPAWN_WINDOW_MS,
    maxIds: 256,
    maxPerId: MAX_AGENT_SPAWNS_PER_HOUR * 2,
  });
  return {
    recent: (callerSessionId, nowMs = Date.now()) => spawnTimes.recent(callerSessionId, nowMs),
    note: (callerSessionId, nowMs = Date.now()) => spawnTimes.note(callerSessionId, nowMs),
    clear: (callerSessionId) => spawnTimes.clear(callerSessionId),
  };
}

/**
 * Ceiling on worktrees/lanes an agent may create via the CLI/action surface
 * (`lane.create`, `lane.importBranch`, `chat.startLaunch`). Never applies to
 * human callers.
 */
export const MAX_AGENT_LANES_PER_HOUR = 40;
export const MAX_AGENT_ACTIVE_FEATURE_LANES = 50;
export const AGENT_LANE_BURST_WINDOW_MS = 60 * 60_000;

export type AgentLaneCreateCheck =
  | { ok: true }
  | { ok: false; reason: "lane_burst" | "active_feature_lanes"; message: string };

export type AgentLaneCreateReservation = {
  /** Check project-wide feature-lane capacity including concurrent pending creates. */
  checkProjectCapacity: (activeFeatureLanes: number | null) => AgentLaneCreateCheck;
  /** Commit the hourly timestamp and clear in-flight pending counts. Idempotent. */
  commit: (nowMs?: number) => void;
  /** Release in-flight pending counts without recording a created lane. Idempotent. */
  release: () => void;
};

export type AgentLaneCreateGuard = {
  /** Atomically check the per-caller hourly burst and reserve a pending slot before awaiting `laneService.list`. */
  reserve: (args: {
    projectKey: string;
    callerKey: string;
    nowMs?: number;
  }) => { ok: true; reservation: AgentLaneCreateReservation } | Extract<AgentLaneCreateCheck, { ok: false }>;
};

/** `db`: the project kv; the hourly lane times then survive a restart. */
export function createAgentLaneCreateGuard(options: { db?: RateWindowKv | null } = {}): AgentLaneCreateGuard {
  const timesByCaller = createPersistedRateWindow({
    db: options.db,
    key: AGENT_LANE_BURST_KV_KEY,
    windowMs: AGENT_LANE_BURST_WINDOW_MS,
    maxIds: 256,
    maxPerId: MAX_AGENT_LANES_PER_HOUR * 2,
  });
  const pendingByCaller = new Map<string, number>();
  const pendingByProject = new Map<string, number>();
  const recentFor = (callerKey: string, nowMs: number): number[] => timesByCaller.recent(callerKey, nowMs);
  const bump = (map: Map<string, number>, key: string, delta: number): void => {
    const next = (map.get(key) ?? 0) + delta;
    if (next > 0) map.set(key, next);
    else map.delete(key);
  };
  return {
    reserve: ({ projectKey, callerKey, nowMs = Date.now() }) => {
      const recent = recentFor(callerKey, nowMs);
      const inflightForCaller = pendingByCaller.get(callerKey) ?? 0;
      if (recent.length + inflightForCaller >= MAX_AGENT_LANES_PER_HOUR) {
        return {
          ok: false,
          reason: "lane_burst",
          message: `Refused to create another lane: this agent already created ${recent.length + inflightForCaller} lanes in the last hour (limit ${MAX_AGENT_LANES_PER_HOUR}). `
            + "Reuse an existing lane or ask the person before creating more worktrees.",
        };
      }
      bump(pendingByCaller, callerKey, 1);
      bump(pendingByProject, projectKey, 1);
      let settled = false;
      const clearPending = () => {
        if (settled) return;
        settled = true;
        bump(pendingByCaller, callerKey, -1);
        bump(pendingByProject, projectKey, -1);
      };
      return {
        ok: true,
        reservation: {
          checkProjectCapacity: (activeFeatureLanes) => {
            if (activeFeatureLanes == null) return { ok: true };
            // Subtract 1 for this caller's own pending reservation so 24 active
            // + 1 self is allowed while a concurrent 2nd caller sees 24 + 1 = 25.
            const otherPending = Math.max(0, (pendingByProject.get(projectKey) ?? 1) - 1);
            const effectiveActive = activeFeatureLanes + otherPending;
            if (effectiveActive >= MAX_AGENT_ACTIVE_FEATURE_LANES) {
              return {
                ok: false,
                reason: "active_feature_lanes",
                message: `Refused to create another lane: this project already has ${effectiveActive} active non-archived feature lanes (agent limit ${MAX_AGENT_ACTIVE_FEATURE_LANES}). `
                  + "Archive finished lanes or ask the person before creating more worktrees.",
              };
            }
            return { ok: true };
          },
          commit: (commitNowMs = Date.now()) => {
            if (settled) return;
            clearPending();
            timesByCaller.note(callerKey, commitNowMs);
          },
          release: () => {
            clearPending();
          },
        },
      };
    },
  };
}

/**
 * Whether the chat `callerSessionId` may start one more chat. `parentOf`
 * answers for any chat, loaded or not; `nodes` are the loaded chats, whose
 * `live` flags the counts read.
 */
export function checkAgentSpawn(args: {
  callerSessionId: string;
  parentOf: (id: string) => string | null;
  nodes: readonly AgentSpawnNode[];
  callerSpawnTimes: readonly number[] | undefined;
  nowMs: number;
}): AgentSpawnCheck {
  const ancestry = spawnAncestry(args.callerSessionId, args.parentOf);
  const caller = ancestry[0] ?? args.callerSessionId;
  // The caller's own depth is its ancestors; the new chat sits one below.
  const depth = ancestry.length;
  if (depth >= MAX_AGENT_SPAWN_DEPTH) {
    return {
      ok: false,
      reason: "depth",
      message: `Refused: this chat is already ${depth - 1} level${depth - 1 === 1 ? "" : "s"} below the person's chat, and chats started by agents can nest at most ${MAX_AGENT_SPAWN_DEPTH - 1} deep. Do this work in this chat, or hand it back to the chat that started you.`,
    };
  }

  const liveChildren = args.nodes.filter((node) => node.live && node.parentId === caller).length;
  if (liveChildren >= MAX_LIVE_CHILDREN_PER_PARENT) {
    return {
      ok: false,
      reason: "live_children",
      message: `Refused: this chat already has ${liveChildren} chats running (the limit is ${MAX_LIVE_CHILDREN_PER_PARENT}). Wait for one to finish, or stop one you no longer need, before starting another.`,
    };
  }

  const root = ancestry[ancestry.length - 1] ?? caller;
  const childrenOf = new Map<string, string[]>();
  for (const node of args.nodes) {
    if (!node.parentId) continue;
    childrenOf.set(node.parentId, [...(childrenOf.get(node.parentId) ?? []), node.id]);
  }
  const liveById = new Map(args.nodes.map((node) => [node.id, node.live]));
  let liveInTree = 0;
  const seen = new Set<string>([root]);
  const queue = [...(childrenOf.get(root) ?? [])];
  while (queue.length) {
    const id = queue.shift()!;
    if (seen.has(id)) continue;
    seen.add(id);
    if (liveById.get(id)) liveInTree += 1;
    queue.push(...(childrenOf.get(id) ?? []));
  }
  if (liveInTree >= MAX_LIVE_CHILDREN_PER_ROOT) {
    return {
      ok: false,
      reason: "live_tree",
      message: `Refused: ${liveInTree} chats are already running under the person's chat this work started from (the limit is ${MAX_LIVE_CHILDREN_PER_ROOT}). Wait for some to finish before starting more.`,
    };
  }

  const recent = recentSpawnTimes(args.callerSpawnTimes, args.nowMs);
  if (recent.length >= MAX_AGENT_SPAWNS_PER_HOUR) {
    return {
      ok: false,
      reason: "burst",
      message: `Refused: this chat started ${recent.length} chats in the last hour (the limit is ${MAX_AGENT_SPAWNS_PER_HOUR} until the person writes here again). Finish with the chats you have, or ask the person before starting more.`,
    };
  }
  return { ok: true, depth };
}
