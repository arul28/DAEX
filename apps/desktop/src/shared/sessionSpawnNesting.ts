import {
  canonicalStateFromSummary,
  isSessionFiledAsSnoozed,
  type CanonicalSessionPhase,
} from "./sessionCanonicalState";
import {
  scheduledWakeState,
  sessionStatusPresentation,
  sessionStatusShoutsLabel,
  sessionTurnStallMs,
  type SessionStatusTone,
} from "./sessionStatusPresentation";
import { isChatToolType, isHiddenFromWork, isTrackedAgentCliToolType, type TerminalSessionSummary } from "./types/sessions";
import { isLeadSession } from "./lead";
import { pluralCount } from "./formatting";
import { parseForeignCallerSessionId } from "./runtimeClientNames";

/**
 * Same-lane `spawnKind: "subagent"` chats (and tracked CLI `--type subagent`
 * sessions) of a parent CHAT are filed under that parent in the by-lane Work
 * list: they leave the top-level rows, the parent row carries one mark for
 * them (`nestedSubagentMark`), and the parent's actions pane lists them
 * (`filedSubagentsOf`). Peers stay top-level, except in a DAEX Lead's crew:
 * everything the crew starts stays under the Lead (`crewLeadIdOf`). This module is the one filing
 * rule desktop and the iOS mirror consult so a demote, a
 * quiet-parent pull-up, or a grandchild flatten cannot disagree across
 * surfaces.
 *
 * Quiet parent (snoozed / settled): not-done children (starting, running,
 * needs_you, failed, stale) stay top-level rows. Done children stay filed and
 * follow the parent into the quiet tails.
 *
 * Grandchildren file under the root parent, so one mark and one pane cover a
 * whole tree.
 */

export type SpawnNestingSession = Pick<
  TerminalSessionSummary,
  | "id"
  | "laneId"
  | "rolledUpSubagent"
  | "spawnKind"
  | "orchestrationParentSessionId"
  | "reportingTakenOver"
  | "chatSessionId"
  | "status"
  | "runtimeState"
  | "toolType"
  | "pendingInputItemId"
  | "attentionSource"
  | "lastOutputPreview"
  | "lastActivityAt"
  | "exitCode"
  | "settledAt"
  | "settleOverride"
  | "attentionRequestedAt"
  | "lastTurnFailedAt"
  | "snoozedUntil"
  | "snoozedAt"
  | "backgroundWork"
  | "activeBackgroundTaskCount"
  | "activePrWatch"
  | "startedAt"
  | "usageLimitResume"
  | "chatActivityMode"
  | "nextWakeAt"
  | "currentTurnStartedAt"
  | "turnOpenWorkCount"
  | "archivedAt"
  | "identityKey"
  | "sideChatParentSessionId"
  | "lead"
> & Partial<Pick<TerminalSessionSummary, "pinned">>;

export type SpawnNestingIndex<T extends SpawnNestingSession = SpawnNestingSession> = {
  childrenByRootParentId: Map<string, T[]>;
  nestedChildIds: Set<string>;
  nestedChildToRootParentId: Map<string, string>;
};

export type WorkNesting<T extends SpawnNestingSession = SpawnNestingSession> = {
  subagentsByParentId: Map<string, T[]>;
  attachedShellsByParentId: Map<string, T[]>;
  nestedChildIds: Set<string>;
  nestedChildToRootParentId: Map<string, string>;
  excludedTopLevelIds: Set<string>;
};

export function emptySpawnNestingIndex<
  T extends SpawnNestingSession = SpawnNestingSession,
>(): SpawnNestingIndex<T> {
  return {
    childrenByRootParentId: new Map(),
    nestedChildIds: new Set(),
    nestedChildToRootParentId: new Map(),
  };
}

/**
 * Match renderer `isChatToolType` so Cursor and every `*-chat` tool type are
 * chats; tracked CLI subagents are not. Owned here because filing lives in
 * shared, not the renderer.
 */
/**
 * The person took this chat over (Stop reports), the one rule the chat service
 * and the CTO's tools read. Older peers recorded only the banner timestamp:
 * that counts while the parent is live, so another coordinator may still
 * adopt a legacy orphan whose parent is gone.
 */
export function spawnReportingTakenOver(
  session: { spawnKind?: string | null; reportingTakenOver?: boolean | null; subagentTakeoverPromptShownAt?: string | null },
  parentLive = true,
): boolean {
  return session.spawnKind === "peer"
    && (session.reportingTakenOver ?? (parentLive && Boolean(session.subagentTakeoverPromptShownAt)));
}

/**
 * What a list row says about that takeover. Only a peer carries it. A row
 * without a value comes from an older host, or from a chat restored from one's
 * copy (`takeoverUnknown`): nobody can say whether a person took it out.
 */
export function spawnTakeoverMark(
  session: Parameters<typeof spawnReportingTakenOver>[0] & { takeoverUnknown?: boolean },
): Pick<TerminalSessionSummary, "reportingTakenOver"> {
  if (session.spawnKind !== "peer" || (session.takeoverUnknown && session.reportingTakenOver == null)) return {};
  return { reportingTakenOver: spawnReportingTakenOver(session) };
}

/**
 * Whether a session still belongs with the chat that started it, for display
 * only: a subagent, or a peer nobody took out by hand. A peer reports to
 * nobody either way.
 */
export function staysWithSpawner(session: Pick<TerminalSessionSummary, "spawnKind" | "reportingTakenOver">): boolean {
  return session.spawnKind === "subagent"
    || (session.spawnKind === "peer" && session.reportingTakenOver === false);
}

export { isChatToolType } from "./types/sessions";

/** A chat with an agent behind it: every chat row but read-only T3 Code and archived Cursor copies. */
export function isLiveChatToolType(toolType: string | null | undefined): boolean {
  if (!toolType || !isChatToolType(toolType)) return false;
  const normalized = toolType.trim().toLowerCase();
  return normalized !== "t3-chat" && normalized !== "cursor";
}

/** Agent chats and tracked agent CLIs; plain shells are not agents. */
export function isWorkAgentSession(session: Pick<TerminalSessionSummary, "toolType">): boolean {
  return isChatToolType(session.toolType) || isTrackedAgentCliToolType(session.toolType);
}

/** What a session is, in the words lane surfaces use: an agent chat, an agent CLI in a terminal, or a shell. */
export type SessionActiveKind = "chat" | "cli" | "terminal";

export function sessionActiveKind(toolType: string | null | undefined): SessionActiveKind {
  if (isChatToolType(toolType)) return "chat";
  return !toolType || toolType === "shell" ? "terminal" : "cli";
}

/** The provider of an ADE chat's tool type (`claude-chat` → `claude`); null for a session that is not a chat. */
export function chatToolProvider(toolType: string | null | undefined): string | null {
  if (!toolType || !isChatToolType(toolType)) return null;
  const normalized = toolType.trim().toLowerCase();
  return normalized === "cursor" ? "cursor" : normalized.slice(0, -"-chat".length);
}

/** A session's canonical phase, as the nesting rules read it. */
export function spawnNestingPhase(session: SpawnNestingSession, nowMs: number = Date.now()): CanonicalSessionPhase {
  return canonicalStateFromSummary(session, nowMs).phase;
}

function isQuietParent(session: SpawnNestingSession, nowMs: number): boolean {
  const phase = spawnNestingPhase(session, nowMs);
  if (isSessionFiledAsSnoozed(session, phase, nowMs)) return true;
  return phase === "settled" && !session.pinned;
}

function isNotDone(session: SpawnNestingSession, nowMs: number): boolean {
  const phase = spawnNestingPhase(session, nowMs);
  switch (phase) {
    case "starting":
    case "running":
    case "needs_you":
    case "failed":
    case "stale":
      return true;
    case "stopped":
    case "ready":
    case "idle":
    case "ended":
    case "settled":
      return false;
    default: {
      const exhaustive: never = phase;
      return exhaustive;
    }
  }
}

function compareNestedChildren(a: SpawnNestingSession, b: SpawnNestingSession): number {
  const aTime = Date.parse(a.startedAt);
  const bTime = Date.parse(b.startedAt);
  const aOk = Number.isFinite(aTime);
  const bOk = Number.isFinite(bTime);
  if (aOk && bOk && aTime !== bTime) return aTime - bTime;
  if (a.startedAt !== b.startedAt) return a.startedAt < b.startedAt ? -1 : 1;
  if (a.id < b.id) return -1;
  if (a.id > b.id) return 1;
  return 0;
}

function sortNestedChildren<T extends SpawnNestingSession>(children: T[]): T[] {
  return children.sort(compareNestedChildren);
}

function immediateSubagentParentId<T extends SpawnNestingSession>(
  session: T,
  localById: ReadonlyMap<string, T>,
  parentSessions: ReadonlyMap<string, T> | undefined,
  isLead: (session: T) => boolean,
): string | null {
  if (session.spawnKind !== "subagent") return null;
  const rawParentId = session.orchestrationParentSessionId?.trim() ?? "";
  if (!rawParentId) return null;
  const foreignCaller = parseForeignCallerSessionId(rawParentId);
  const lookup = (id: string): T | undefined => localById.get(id) ?? parentSessions?.get(id);
  // Unwrap `remote:<deviceId>:<chatId>` so a Lead on one machine can tuck its
  // managed lanes even when they carry a cross-machine parent reference.
  const rawParent = lookup(rawParentId);
  const parentId = rawParent ? rawParentId : (foreignCaller?.chatSessionId ?? "");
  if (!parentId || parentId === session.id) return null;
  const parent = rawParent ?? lookup(parentId);
  if (!parent) return null;
  // Only a chat lists its subagents (its actions pane). A child of a tracked
  // CLI or a shell stays a top-level row, or nothing would show it.
  if (!isChatToolType(parent.toolType)) return null;
  // A DAEX Lead tucks its managed children across lanes and across machines
  // into Chat Actions -> Managing.
  if (isLead(parent)) return parent.id;
  // Ordinary Work chats file only same-lane subagents on the same machine:
  // reject cross-machine references, parents only present in an external
  // cross-machine/cross-lane lookup (whose lane id could collide across
  // machines), and different-lane parents.
  if (foreignCaller !== null) return null;
  if (!localById.has(parent.id)) return null;
  if (parent.laneId !== session.laneId) return null;
  return parent.id;
}

/**
 * The Lead whose crew `session` belongs to: the first Lead up its chain of
 * parents, across lanes and machines, at any depth. Null when a person took a
 * chat on the way out, or when the chain leaves the listed sessions: the row
 * then stands on its own, never hidden.
 */
export function crewLeadIdOf<T extends SpawnNestingSession>(
  session: T,
  lookup: (id: string) => T | undefined,
  isLead: (session: T) => boolean = isLeadSession,
): string | null {
  const seen = new Set<string>([session.id]);
  let current = session;
  while (staysWithSpawner(current)) {
    const rawId = current.orchestrationParentSessionId?.trim() ?? "";
    const parent = lookup(rawId) ?? lookup(unwrapParentSessionId(rawId) ?? "");
    if (!parent || seen.has(parent.id) || parent.archivedAt) return null;
    if (isLead(parent) && isChatToolType(parent.toolType)) return parent.id;
    seen.add(parent.id);
    current = parent;
  }
  return null;
}

export function indexNestedSubagents<T extends SpawnNestingSession>(
  sessions: readonly T[],
  options?: {
    nowMs?: number;
    /** The opened chat owns its own subtree even when Work also lists it under a Lead. */
    openedChatId?: string;
    /**
     * Session ids that currently render as cards. A child whose (flattened)
     * parent is filtered out of this set stays top-level so it remains
     * reachable. Defaults to every id in `sessions` (plus `parentSessions`).
     */
    visibleParentIds?: ReadonlySet<string>;
    /**
     * Additional sessions (e.g. across lanes or machines) that may resolve as a
     * Lead parent for subagents in `sessions`. Ordinary non-Lead parents still
     * require a same-lane match within `sessions` itself.
     */
    parentSessions?: ReadonlyMap<string, T>;
    /**
     * Optional override for checking whether a session is an effective Lead
     * (for example, to honor optimistic promote/demote state) when deciding
     * Lead parents, active-Lead top-level exemption, and Lead flattening stops.
     * Defaults to `isLeadSession`.
     */
    isLead?: (session: T) => boolean;
  },
): SpawnNestingIndex<T> {
  if (sessions.length === 0) return emptySpawnNestingIndex<T>();
  const nowMs = options?.nowMs ?? Date.now();
  const isLead = options?.isLead ?? isLeadSession;
  const parentSessions = options?.parentSessions;
  const localById = new Map<string, T>();
  for (const session of sessions) localById.set(session.id, session);
  const lookupParent = (id: string): T | undefined => localById.get(id) ?? parentSessions?.get(id);
  const visibleParentIds = options?.visibleParentIds;
  const isParentVisible = (id: string): boolean => (
    visibleParentIds
      ? visibleParentIds.has(id)
      : (localById.has(id) || Boolean(parentSessions?.has(id)))
  );

  const isActiveEffectiveLead = (session: T): boolean => {
    if (!isLead(session) || session.archivedAt || isHiddenFromWork(session)) return false;
    const phase = spawnNestingPhase(session, nowMs);
    if (isSessionFiledAsSnoozed(session, phase, nowMs)) return false;
    // Matches `filesAsSettled`: a pinned+settled unsnoozed Lead stays on the
    // top Leads shelf instead of filing as quiet.
    return phase !== "settled" || Boolean(session.pinned);
  };
  const isEffectiveLeadId = (id: string): boolean => {
    const candidate = lookupParent(id);
    return Boolean(candidate && isLead(candidate));
  };

  const nestUnderImmediate = new Map<string, string>();
  for (const session of sessions) {
    if (session.id === options?.openedChatId || !staysWithSpawner(session)) continue;
    // Active Leads render on the top Leads shelf and own their own subtree, so
    // they must not tuck under their spawner.
    if (isActiveEffectiveLead(session)) continue;
    const holds = (parentId: string | null): parentId is string => {
      const parent = parentId ? lookupParent(parentId) : undefined;
      // A filtered-out Lead can connect two visible rows, but cannot own
      // the displayed subtree of a helper that is still visible.
      return parent != null && isParentVisible(parent.id)
        // An archived row leaves the list: what it started must not leave with it.
        && !(parent.archivedAt && !session.archivedAt)
        && !(isQuietParent(parent, nowMs) && isNotDone(session, nowMs));
    };
    const spawnerId = immediateSubagentParentId(session, localById, parentSessions, isLead);
    if (holds(spawnerId)) {
      nestUnderImmediate.set(session.id, spawnerId);
      continue;
    }
    // Its own spawner doesn't file it (a peer, another lane, or a quiet spawner): the Lead above does.
    const leadId = crewLeadIdOf(session, lookupParent, isLead);
    if (holds(leadId)) nestUnderImmediate.set(session.id, leadId);
  }

  // Multi-level quiet-parent pull-up: prune top-down (shallowest ancestor depth
  // first) so a live/asking/failed/stale grandchild under a done child whose
  // root ancestor is quiet (snoozed/settled) breaks free as a top-level row
  // while keeping its own descendants nested under it, independent of input
  // session order.
  const depthById = new Map<string, number>();
  const depthOf = (sessionId: string): number => {
    const cached = depthById.get(sessionId);
    if (cached !== undefined) return cached;
    const path: string[] = [];
    const indexByNode = new Map<string, number>();
    let current = sessionId;
    while (true) {
      const known = depthById.get(current);
      if (known !== undefined) {
        for (let index = path.length - 1, depth = known + 1; index >= 0; index -= 1, depth += 1) {
          depthById.set(path[index]!, depth);
        }
        return depthById.get(sessionId)!;
      }
      if (indexByNode.has(current)) {
        // Corrupted parent loop: match the exact traversal without caching a
        // truncated chain.
        for (const node of path) {
          if (depthById.has(node)) continue;
          let depth = 0;
          let walk = node;
          const seen = new Set<string>([node]);
          while (true) {
            const parentId = nestUnderImmediate.get(walk);
            if (!parentId || seen.has(parentId)) break;
            seen.add(parentId);
            depth += 1;
            if (isEffectiveLeadId(parentId)) break;
            walk = parentId;
          }
          depthById.set(node, depth);
        }
        return depthById.get(sessionId)!;
      }
      indexByNode.set(current, path.length);
      path.push(current);
      const parentId = nestUnderImmediate.get(current);
      if (!parentId) {
        for (let index = path.length - 1, depth = 0; index >= 0; index -= 1, depth += 1) {
          depthById.set(path[index]!, depth);
        }
        return depthById.get(sessionId)!;
      }
      if (isEffectiveLeadId(parentId)) {
        for (let index = path.length - 1, depth = 1; index >= 0; index -= 1, depth += 1) {
          depthById.set(path[index]!, depth);
        }
        return depthById.get(sessionId)!;
      }
      current = parentId;
    }
  };
  const candidateIds = [...nestUnderImmediate.keys()].sort((a, b) => depthOf(a) - depthOf(b));
  const rootCache = new Map<string, string | null>();
  const rootOf = (sessionId: string): string | null => {
    const cached = rootCache.get(sessionId);
    if (cached !== undefined) return cached;
    const deferred: string[] = [];
    const seen = new Set<string>();
    let current = sessionId;
    let result: string | null;
    while (true) {
      const known = rootCache.get(current);
      if (known !== undefined) {
        result = known;
        break;
      }
      if (seen.has(current)) {
        result = null;
        break;
      }
      seen.add(current);
      const parentId = nestUnderImmediate.get(current);
      if (!parentId) {
        result = null;
        break;
      }
      if (!nestUnderImmediate.has(parentId) || isEffectiveLeadId(parentId)) {
        rootCache.set(current, parentId);
        result = parentId;
        break;
      }
      deferred.push(current);
      current = parentId;
    }
    for (const node of deferred) rootCache.set(node, result);
    rootCache.set(sessionId, result);
    return result;
  };
  for (const sessionId of candidateIds) {
    const rootParentId = rootOf(sessionId);
    if (!rootParentId) continue;
    const rootParent = lookupParent(rootParentId);
    const child = localById.get(sessionId);
    if (rootParent && child && isQuietParent(rootParent, nowMs) && isNotDone(child, nowMs)) {
      nestUnderImmediate.delete(sessionId);
      rootCache.clear();
    }
  }

  const childrenByRootParentId = new Map<string, T[]>();
  const nestedChildIds = new Set<string>();
  const nestedChildToRootParentId = new Map<string, string>();

  for (const session of sessions) {
    const rootParentId = rootOf(session.id);
    if (!rootParentId) continue;
    if (!isParentVisible(rootParentId)) continue;
    nestedChildIds.add(session.id);
    nestedChildToRootParentId.set(session.id, rootParentId);
    const list = childrenByRootParentId.get(rootParentId) ?? [];
    list.push(session);
    childrenByRootParentId.set(rootParentId, list);
  }

  for (const list of childrenByRootParentId.values()) sortNestedChildren(list);

  return { childrenByRootParentId, nestedChildIds, nestedChildToRootParentId };
}

/**
 * The chat an attached shell (`chatSessionId`) files under: its own chat, or
 * that chat's root parent when the chat is itself a filed subagent.
 */
export function attachedShellNestParentId(
  session: Pick<SpawnNestingSession, "id" | "chatSessionId" | "toolType">,
  nestedChildToRootParentId?: ReadonlyMap<string, string>,
): string | null {
  if (isChatToolType(session.toolType)) return null;
  const parentId = session.chatSessionId?.trim() ?? "";
  if (!parentId || parentId === session.id) return null;
  return nestedChildToRootParentId?.get(parentId) ?? parentId;
}

export function groupAttachedShellsByParentId<T extends SpawnNestingSession>(
  sessions: readonly T[],
  nestedChildToRootParentId: ReadonlyMap<string, string>,
  visibleParentIds?: ReadonlySet<string>,
  nowMs?: number,
  parentSessions?: ReadonlyMap<string, T>,
  isLead: (session: T) => boolean = isLeadSession,
): Map<string, T[]> {
  const map = new Map<string, T[]>();
  if (sessions.length === 0) return map;
  let localById: Map<string, T> | null = null;
  const getLocalById = (): Map<string, T> => {
    if (!localById) {
      localById = new Map<string, T>();
      for (const candidate of sessions) localById.set(candidate.id, candidate);
    }
    return localById;
  };
  const isParentVisible = (id: string): boolean => (
    visibleParentIds
      ? visibleParentIds.has(id)
      : Boolean(getLocalById().has(id) || parentSessions?.has(id))
  );
  for (const session of sessions) {
    const directParentId = attachedShellNestParentId(session);
    if (!directParentId) continue;
    const directParent = getLocalById().get(directParentId) ?? parentSessions?.get(directParentId);
    // Keep attached shells bound to an effective Lead (even if quiet/nested)
    // instead of hopping past the Lead to its outer spawner.
    const parentId = directParent && isLead(directParent)
      ? directParentId
      : (nestedChildToRootParentId.get(directParentId) ?? directParentId);
    if (!isParentVisible(parentId)) continue;
    if (nowMs !== undefined) {
      const parent = parentId === directParentId
        ? directParent
        : (getLocalById().get(parentId) ?? parentSessions?.get(parentId));
      if (parent && isQuietParent(parent, nowMs) && spawnNestingPhase(session, nowMs) === "needs_you") continue;
    }
    const list = map.get(parentId) ?? [];
    list.push(session);
    map.set(parentId, list);
  }
  for (const list of map.values()) sortNestedChildren(list);
  return map;
}

export function buildWorkNesting<T extends SpawnNestingSession>(
  sessions: readonly T[],
  options?: {
    nowMs?: number;
    visibleParentIds?: ReadonlySet<string>;
    parentSessions?: ReadonlyMap<string, T>;
    isLead?: (session: T) => boolean;
    nestSubagents?: boolean;
  },
): WorkNesting<T> {
  const nowMs = options?.nowMs ?? Date.now();
  const nestSubagents = options?.nestSubagents !== false;
  const index = nestSubagents
    ? indexNestedSubagents(sessions, { ...options, nowMs })
    : emptySpawnNestingIndex<T>();
  const attachedShellsByParentId = groupAttachedShellsByParentId(
    sessions,
    index.nestedChildToRootParentId,
    options?.visibleParentIds,
    nowMs,
    options?.parentSessions,
    options?.isLead,
  );
  // Attached shells and filed subagents are listed in their chat's actions
  // pane, so here they only leave the top-level rows.
  const excludedTopLevelIds = new Set(index.nestedChildIds);
  for (const list of attachedShellsByParentId.values()) {
    for (const child of list) excludedTopLevelIds.add(child.id);
  }
  const localSessionIds = new Set(sessions.map((session) => session.id));
  // A shell a chat on another machine runs here (`remote:<device>:<chat>`)
  // belongs to that chat, which lists it on its own machine. Its chat is never
  // a row of this machine's list, so it would otherwise stand alone in the
  // primary lane, one row per command. The same goes for a terminal the CTO, a
  // scout or a side chat opened: that chat's own page lists it, and here it is
  // at most an open tab.
  for (const session of sessions) {
    if (parseForeignCallerSessionId(session.chatSessionId) || isHiddenFromWork(session)) {
      excludedTopLevelIds.add(session.id);
      continue;
    }
    // A full Work page can contain a chat's idle or stopped shells but have
    // no room for the settled chat until history loads. Keep those shells
    // off the lane. A known owner hidden by a filter still releases its rows.
    if (nestSubagents && session.toolType === "shell" && !excludedTopLevelIds.has(session.id)) {
      const ownerId = attachedShellNestParentId(session);
      if (
        ownerId
        && !options?.parentSessions?.has(ownerId)
        && !localSessionIds.has(ownerId)
        && !isNotDone(session, nowMs)
      ) {
        excludedTopLevelIds.add(session.id);
      }
    }
  }
  return {
    subagentsByParentId: index.childrenByRootParentId,
    attachedShellsByParentId,
    nestedChildIds: index.nestedChildIds,
    nestedChildToRootParentId: index.nestedChildToRootParentId,
    excludedTopLevelIds,
  };
}

/**
 * Does this subagent keep its parent's work open? True while it is mid-turn or
 * parked on a scheduled wake that has not come due (`scheduledWakeState`): it
 * reports back and wakes its parent when that turn ends, so the parent's real
 * Done is still to come. An archived, snoozed, settled, stale/stalled, finished,
 * or failed child does not — a stale run, or a live turn silent past the stall
 * bar with no open work (`sessionTurnStallMs`), must not lift a resting
 * cross-lane or cross-machine parent into Waiting and bury the parent/group in
 * Working.
 */
export function subagentKeepsParentBusy(child: SpawnNestingSession, nowMs: number = Date.now()): boolean {
  if (child.archivedAt) return false;
  const phase = spawnNestingPhase(child, nowMs);
  if (isSessionFiledAsSnoozed(child, phase, nowMs)) return false;
  if (phase === "starting" || phase === "running") {
    // A live turn that went silent past the stall bar with no open work may be
    // dead (`sessionTurnStallMs`), long before the three-hour stale bar moves
    // its phase. Treat it like a stale run unless a scheduled wake still
    // promises a report; a turn with open work never stalls, so a legitimate
    // long-running command keeps its parent busy.
    return sessionTurnStallMs(child, nowMs) === null
      || scheduledWakeState(child.nextWakeAt, nowMs) === "pending";
  }
  return (phase === "ready" || phase === "idle") && scheduledWakeState(child.nextWakeAt, nowMs) === "pending";
}

/**
 * Unwrap a direct or cross-machine (`remote:<deviceId>:<chatId>`) parent id
 * into its underlying session id.
 */
export function unwrapParentSessionId(raw: string | null | undefined): string | null {
  const trimmed = raw?.trim() ?? "";
  if (!trimmed) return null;
  return parseForeignCallerSessionId(trimmed)?.chatSessionId ?? trimmed;
}

/**
 * The chat that owns or launched `session`, across lanes and across machines
 * (`remote:<deviceId>:<chatId>` unwrapped).
 */
export function sessionParentOrLauncherId(
  session: {
    orchestrationParentSessionId?: string | null;
    launchedBySessionId?: string | null;
  },
): string | null {
  return unwrapParentSessionId(session.orchestrationParentSessionId)
    ?? unwrapParentSessionId(session.launchedBySessionId);
}

export type CrossLaneSpawnSession = SpawnNestingSession & {
  launchedBySessionId?: string | null;
  awaitingOwnWorkAt?: string | null;
};

/**
 * Chats kept busy by at least one live subagent across same-lane, cross-lane,
 * OR cross-machine (`remote:<deviceId>:<chatId>`) boundaries, plus resting
 * chats whose Jev `awaitingOwnWorkAt` verdict is backed by a busy launched
 * child. Does not change visual same-lane nesting (`indexNestedSubagents`).
 */
export function parentsWithAnyBusySubagents<T extends CrossLaneSpawnSession>(
  sessions: readonly T[],
  nowMs: number = Date.now(),
): Set<string> {
  const parents = new Set<string>();
  if (sessions.length === 0) return parents;
  const byId = new Map<string, T>();
  for (const session of sessions) byId.set(session.id, session);
  for (const session of sessions) {
    const directParentId = session.spawnKind === "subagent"
      ? unwrapParentSessionId(session.orchestrationParentSessionId)
      : null;
    const launcherId = sessionParentOrLauncherId(session);
    if ((!directParentId || directParentId === session.id) && (!launcherId || launcherId === session.id)) {
      continue;
    }
    if (!subagentKeepsParentBusy(session, nowMs)) continue;
    if (directParentId && directParentId !== session.id) {
      let cursor: string | null = directParentId;
      const seen = new Set<string>([session.id]);
      while (cursor && !seen.has(cursor)) {
        seen.add(cursor);
        const parent = byId.get(cursor);
        if (!parent || !isChatToolType(parent.toolType)) break;
        parents.add(parent.id);
        cursor = parent.spawnKind === "subagent"
          ? unwrapParentSessionId(parent.orchestrationParentSessionId)
          : null;
      }
    }
    if (launcherId && launcherId !== session.id) {
      const launcher = byId.get(launcherId);
      if (launcher && isChatToolType(launcher.toolType) && launcher.awaitingOwnWorkAt) {
        parents.add(launcher.id);
      }
    }
  }
  return parents;
}

export type NestedSubagentStatus = "failed" | "needs_you" | "running";

/** How each subagent status reads on every surface: one word, one tone. */
export const NESTED_SUBAGENT_STATUS_PRESENTATION: Record<
  NestedSubagentStatus,
  { label: string; tone: SessionStatusTone }
> = {
  failed: { label: "Failed", tone: "red" },
  needs_you: { label: "Needs you", tone: "amber" },
  running: { label: "Running", tone: "blue" },
};

const NESTED_SUBAGENT_STATUS_RANK: Record<NestedSubagentStatus, number> = {
  running: 1,
  needs_you: 2,
  failed: 3,
};

/**
 * One child's contribution to its parent's mark. Failed and needs you are the
 * words the child's own row shouts (`sessionStatusShoutsLabel`), so a
 * usage-limit resume that remaps a failed phase off red counts as nothing.
 * Ended and done children add nothing.
 */
function nestedSubagentStatus(
  child: SpawnNestingSession,
  nowMs: number,
  phase: CanonicalSessionPhase = spawnNestingPhase(child, nowMs),
): NestedSubagentStatus | null {
  const presentation = sessionStatusPresentation(
    phase,
    { snoozed: isSessionFiledAsSnoozed(child, phase, nowMs) },
    {
      nowMs,
      usageLimitResume: child.usageLimitResume,
      chatActivityMode: child.chatActivityMode,
      nextWakeAt: child.nextWakeAt,
      backgroundWork: child.backgroundWork,
    },
  );
  if (presentation && sessionStatusShoutsLabel(presentation)) {
    return presentation.tone === "red" ? "failed" : "needs_you";
  }
  return phase === "running" || phase === "starting" ? "running" : null;
}

/** The parent row's one mark for its filed subagents: how many, and the worst state. */
export type NestedSubagentMark = {
  count: number;
  /** Worst child state: failed, then needs you, then running. Null when none. */
  status: NestedSubagentStatus | null;
  /** How many children are in that worst state. 0 when `status` is null. */
  statusCount: number;
};

/** Null for a parent with no filed subagents. One pass over the children. */
export function nestedSubagentMark(
  children: readonly SpawnNestingSession[],
  nowMs: number = Date.now(),
  settledSubagentCount?: number | null,
  rolledUpSubagentCount?: number | null,
): NestedSubagentMark | null {
  const hostSettledCount = typeof settledSubagentCount === "number"
    && Number.isFinite(settledSubagentCount)
    && settledSubagentCount > 0
    ? Math.trunc(settledSubagentCount)
    : 0;
  const hostRolledUpCount = Number.isSafeInteger(rolledUpSubagentCount) ? Math.max(0, rolledUpSubagentCount ?? 0) : 0;
  let status: NestedSubagentStatus | null = null;
  let statusCount = 0;
  let inListSettled = 0;
  let inListRolledUp = 0;
  for (const child of children) {
    const phase = spawnNestingPhase(child, nowMs);
    if (child.rolledUpSubagent) inListRolledUp += 1;
    else if (phase === "settled") inListSettled += 1;
    const childStatus = nestedSubagentStatus(child, nowMs, phase);
    if (!childStatus) continue;
    if (!status || NESTED_SUBAGENT_STATUS_RANK[childStatus] > NESTED_SUBAGENT_STATUS_RANK[status]) {
      status = childStatus;
      statusCount = 1;
    } else if (childStatus === status) {
      statusCount += 1;
    }
  }
  const count = children.length + Math.max(0, hostSettledCount - inListSettled)
    + Math.max(0, hostRolledUpCount - inListRolledUp);
  if (count <= 0) return null;
  return { count, status, statusCount };
}

const MARK_STATUS_WORDS: Record<NestedSubagentStatus, [one: string, many: string]> = {
  failed: ["failed", "failed"],
  needs_you: ["needs you", "need you"],
  running: ["running", "running"],
};

/** The mark's spoken form, e.g. "2 subagents, 1 needs you". */
export function nestedSubagentMarkLabel(mark: NestedSubagentMark): string {
  const base = pluralCount(mark.count, "subagent");
  if (!mark.status || mark.statusCount === 0) return base;
  const [one, many] = MARK_STATUS_WORDS[mark.status];
  return `${base}, ${mark.statusCount} ${mark.statusCount === 1 ? one : many}`;
}

/**
 * The subagent chats a parent's actions pane lists from the machine's session
 * list: every session the Work list files under this parent, grandchildren
 * included. The list leaves them out, so the pane is where they are reached. A
 * quiet parent's unfinished children are top-level rows and are not here.
 */
export function filedSubagentsOf<T extends SpawnNestingSession>(
  sessions: readonly T[],
  parentId: string | null | undefined,
  nowMs: number = Date.now(),
): T[] {
  const id = parentId?.trim();
  if (!id || sessions.length === 0) return [];
  return indexNestedSubagents(sessions, { nowMs, openedChatId: id }).childrenByRootParentId.get(id) ?? [];
}

/** The actions-pane status of a child chat with this canonical phase. */
export function childChatPaneStatus(
  phase: CanonicalSessionPhase,
): "running" | "completed" | "failed" | "stopped" {
  switch (phase) {
    case "starting":
    case "running":
    case "stale":
    case "needs_you":
      return "running";
    case "failed":
      return "failed";
    case "stopped":
      return "stopped";
    case "ready":
    case "idle":
    case "ended":
    case "settled":
      return "completed";
    default: {
      const exhaustive: never = phase;
      return exhaustive;
    }
  }
}
