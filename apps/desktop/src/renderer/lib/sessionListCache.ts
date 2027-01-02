import type { ListSessionsArgs, OpenProjectBinding, SavedListOptions, TerminalSessionSummary } from "../../shared/types";
import type { SessionWorkGroup } from "../../shared/workGroups";
import { normalizeSettledCursor } from "../../shared/sessionPagination";
import { isChatToolType } from "../../shared/sessionSpawnNesting";
import { isHiddenFromWork } from "../../shared/types/sessions";
import {
  selectActiveProjectRoot,
  selectActiveProjectStateKey,
  useAppStore,
} from "../state/appStore";
import { isWebClientMode } from "./webClientMode";
import { deleteAccountOwnedKeys, registerAccountOwnedCache } from "../state/accountOwnedCaches";

type SessionToolType = NonNullable<ListSessionsArgs["toolTypes"]>[number];

type CacheEntry = {
  value: TerminalSessionSummary[] | null;
  timestamp: number;
  fetchedLimit: number | null;
  inFlight: Promise<TerminalSessionSummary[]> | null;
  inFlightLimit: number | null;
};

const DEFAULT_SESSION_LIST_TTL_MS = 1_500;
/**
 * Shared Work / Attention / Notch session list query so all three live host
 * readers share one cache entry and coalesce concurrent in-flight IPC reads.
 */
export const WORK_SESSION_LIST_QUERY: Readonly<ListSessionsArgs> = Object.freeze({
  limit: 500,
  settledLimit: 60,
  includeArchived: false,
  excludeSettledSubagents: true,
  rollUpFinishedSubagents: true,
});
const cache = new Map<string, CacheEntry>();
const savedRowsTried = new Set<string>();
const inFlightSessionGet = new Map<string, Promise<TerminalSessionSummary | null>>();
type SessionListCacheScope = {
  projectRoot?: string | null;
  laneId?: string | null;
};

function normalizeArgs(args?: ListSessionsArgs): ListSessionsArgs {
  if (!args) return {};
  const normalized: ListSessionsArgs = {};
  if (typeof args.laneId === "string" && args.laneId.trim().length > 0) normalized.laneId = args.laneId.trim();
  if (typeof args.status === "string" && args.status.trim().length > 0) normalized.status = args.status;
  if (args.limit === null) {
    normalized.limit = null;
  } else if (typeof args.limit === "number" && Number.isFinite(args.limit) && args.limit > 0) {
    normalized.limit = Math.floor(args.limit);
  }
  if (typeof args.settledLimit === "number" && Number.isFinite(args.settledLimit) && args.settledLimit >= 0) {
    normalized.settledLimit = Math.floor(args.settledLimit);
  }
  if (typeof args.chatSessionId === "string" && args.chatSessionId.trim().length > 0) {
    normalized.chatSessionId = args.chatSessionId.trim();
  }
  if (args.includeArchived === false) normalized.includeArchived = false;
  if (args.openOnly === true) normalized.openOnly = true;
  if (args.rollUpFinishedSubagents === true) normalized.rollUpFinishedSubagents = true;
  if (args.excludeSettledSubagents === true) normalized.excludeSettledSubagents = true;
  if (args.settledOnly === true) normalized.settledOnly = true;
  const normalizedCursor = normalizeSettledCursor(args.settledBefore);
  if (normalizedCursor) normalized.settledBefore = normalizedCursor;
  if (Array.isArray(args.toolTypes)) {
    const toolTypes = Array.from(
      new Set(
        args.toolTypes
          .map((toolType) => toolType.trim())
          .filter((toolType): toolType is SessionToolType => toolType.length > 0),
      ),
    ).sort();
    if (toolTypes.length > 0) normalized.toolTypes = toolTypes;
  }
  return normalized;
}

function cacheKey(args: ListSessionsArgs | undefined, pin: OpenProjectBinding): string {
  const normalized = normalizeArgs(args);
  const state = useAppStore.getState();
  return JSON.stringify({
    projectRoot: selectActiveProjectRoot(state),
    projectKey: selectActiveProjectStateKey(state),
    // Each machine's sessions are a list of their own.
    machine: pin.key,
    laneId: normalized.laneId ?? null,
    status: normalized.status ?? null,
    chatSessionId: normalized.chatSessionId ?? null,
    includeArchived: normalized.includeArchived ?? null,
    openOnly: normalized.openOnly ?? null,
    settledLimit: normalized.settledLimit ?? null,
    rollUpFinishedSubagents: normalized.rollUpFinishedSubagents ?? null,
    excludeSettledSubagents: normalized.excludeSettledSubagents ?? null,
    settledOnly: normalized.settledOnly ?? null,
    settledBefore: normalized.settledBefore ?? null,
    toolTypes: normalized.toolTypes ?? null,
  });
}

/** The machine copy a `cacheKey` names (its `machine`), read back for the account drop. */
function copyKeyOf(key: string): string | null {
  try {
    return (JSON.parse(key) as { machine?: string | null }).machine ?? null;
  } catch {
    return null;
  }
}

function requestedLimit(args?: ListSessionsArgs): number | null {
  const normalized = normalizeArgs(args);
  return typeof normalized.limit === "number" && Number.isFinite(normalized.limit) && normalized.limit > 0
    ? normalized.limit
    : null;
}

function canSatisfyLimit(availableLimit: number | null, nextLimit: number | null): boolean {
  if (availableLimit == null) return true;
  if (nextLimit == null) return false;
  return availableLimit >= nextLimit;
}

function sliceRows(rows: TerminalSessionSummary[], limit: number | null): TerminalSessionSummary[] {
  if (limit == null || rows.length <= limit) return rows;
  return rows.slice(0, limit);
}

/** `pin`: the machine whose sessions to list. Null: none is online, so the list is empty. */
export async function listSessionsCached(
  args: ListSessionsArgs | undefined,
  options: ({ force?: boolean; ttlMs?: number } & SavedListOptions) | undefined,
  pin: OpenProjectBinding | null,
): Promise<TerminalSessionSummary[]> {
  if (!pin) return [];
  // History belongs to the visible Work list. Never cache a cursor page
  // under the head key or retain a second copy of every page in this cache.
  if (args?.workPage) return window.ade.sessions.list(args, pin, { authoritative: true });
  const key = cacheKey(args, pin);
  // Only the web client saves rows, and only a list's first read shows them.
  // That one answer goes to its caller alone: a read that needs the host's
  // rows must not take it from this cache.
  if (options?.allowSaved && isWebClientMode() && !savedRowsTried.has(key)) {
    savedRowsTried.add(key);
    return sliceRows(
      await window.ade.sessions.list(normalizeArgs(args), pin, { allowSaved: true }),
      requestedLimit(args),
    );
  }
  const ttlMs = options?.ttlMs ?? DEFAULT_SESSION_LIST_TTL_MS;
  const limit = requestedLimit(args);
  const now = Date.now();
  const existing = cache.get(key);

  const force = options?.force === true;

  if (!force && existing?.value && now - existing.timestamp < ttlMs && canSatisfyLimit(existing.fetchedLimit, limit)) {
    return sliceRows(existing.value, limit);
  }
  if (!force && existing?.inFlight && canSatisfyLimit(existing.inFlightLimit, limit)) {
    return existing.inFlight.then((rows) => sliceRows(rows, limit));
  }

  let request: Promise<TerminalSessionSummary[]> | null = null;
  request = window.ade.sessions.list(normalizeArgs(args), pin).then((rows) => {
    const current = cache.get(key);
    if (current?.inFlight === request) {
      cache.set(key, {
        value: rows,
        timestamp: Date.now(),
        fetchedLimit: limit,
        inFlight: null,
        inFlightLimit: null,
      });
    }
    return rows;
  }).catch((error) => {
    const current = cache.get(key);
    if (current?.inFlight === request) {
      cache.set(key, {
        value: current.value,
        timestamp: current.timestamp,
        fetchedLimit: current.fetchedLimit,
        inFlight: null,
        inFlightLimit: null,
      });
    }
    throw error;
  });

  cache.set(key, {
    value: existing?.value ?? null,
    timestamp: existing?.timestamp ?? 0,
    fetchedLimit: existing?.fetchedLimit ?? null,
    inFlight: request,
    inFlightLimit: limit,
  });

  return request.then((rows) => sliceRows(rows, limit));
}

/** Every session this window has listed and still holds, on any machine or on `pinKey`'s. Reads nothing; a row can be there twice. */
export function cachedSessionsNow(pinKey?: string): TerminalSessionSummary[] {
  return [...cache].flatMap(([key, entry]) => (pinKey === undefined || copyKeyOf(key) === pinKey ? entry.value ?? [] : []));
}

export function invalidateSessionListCache(scope?: SessionListCacheScope): void {
  const projectRootFilter = scope
    ? scope.projectRoot === undefined ? undefined : scope.projectRoot?.trim() || null
    : undefined;
  const laneIdFilter = scope
    ? scope.laneId === undefined ? undefined : scope.laneId?.trim() || null
    : undefined;

  for (const key of [...cache.keys()]) {
    let parsed: { projectRoot?: string | null; laneId?: string | null };
    try {
      parsed = JSON.parse(key) as { projectRoot?: string | null; laneId?: string | null };
    } catch {
      cache.delete(key);
      continue;
    }

    if (projectRootFilter !== undefined && parsed.projectRoot !== projectRootFilter) continue;
    if (laneIdFilter !== undefined && parsed.laneId !== laneIdFilter) continue;

    // A mutation invalidates the snapshot represented by an in-flight list
    // call too. Delete the entry so the next caller starts a fresh read; the
    // superseded promise can still resolve for its original caller, but its
    // identity guard above prevents it from repopulating this cache key.
    cache.delete(key);
  }
}

/**
 * Coalesce concurrent authoritative `sessions.get(sessionId)` reads triggered
 * by the SAME synchronous `sessions.onChanged` dispatch wave (e.g.
 * `useWorkSessions` and `useAppWideSessionAttention` reacting to one event).
 *
 * The coalescing key is cleared on the immediately following microtask so any
 * later `sessions.onChanged` arriving on a subsequent IPC turn ALWAYS starts a
 * fresh authoritative read instead of riding a pre-mutation in-flight promise.
 *
 * It reads rows for lists, so a chat no list shows (`isHiddenFromWork`) answers
 * null, like a deleted one: a list that somehow holds it drops it. A terminal
 * such a chat opened still answers, for the tab it may be open in.
 */
export function getSessionAuthoritativeCoalesced(
  sessionId: string,
  pin: OpenProjectBinding | null,
): Promise<TerminalSessionSummary | null> {
  if (!pin || typeof window === "undefined" || typeof window.ade?.sessions?.get !== "function") {
    return Promise.resolve(null);
  }
  const key = `${pin.key}\0${sessionId}`;
  const existing = inFlightSessionGet.get(key);
  if (existing) return existing;
  const request = Promise.resolve(
    window.ade.sessions.get(sessionId, pin, { authoritative: true }),
  ).then((row) => (row && isHiddenFromWork(row) && isChatToolType(row.toolType) ? null : row)).finally(() => {
    if (inFlightSessionGet.get(key) === request) {
      inFlightSessionGet.delete(key);
    }
  });
  inFlightSessionGet.set(key, request);
  queueMicrotask(() => {
    if (inFlightSessionGet.get(key) === request) {
      inFlightSessionGet.delete(key);
    }
  });
  return request;
}

function isSettledNestedSubagentSession(session: TerminalSessionSummary): boolean {
  return Boolean(
    session.settledAt
    && session.spawnKind === "subagent"
    && session.settleOverride !== "active"
    && !session.attentionRequestedAt
    && session.attentionSource !== "provider_structured",
  );
}

/**
 * Patch a known session row across cached session lists for the active project
 * and machine binding after a single-row `sessions.get` read, avoiding a full
 * `sessions.list` refetch when only an existing row's metadata changed.
 *
 * Preserves each cache entry's original `timestamp` so single-row ticks never
 * indefinitely extend the full-list TTL, and invalidates filtered entries when
 * a previously absent row now satisfies their filter.
 */
export function patchSessionListCacheRow(
  pin: OpenProjectBinding | null,
  session: TerminalSessionSummary,
): boolean {
  if (!pin) return false;
  const state = useAppStore.getState();
  const activeProjectRoot = selectActiveProjectRoot(state);
  const activeProjectKey = selectActiveProjectStateKey(state);
  let patchedAny = false;

  for (const key of [...cache.keys()]) {
    let parsed: {
      projectRoot?: string | null;
      projectKey?: string | null;
      machine?: string | null;
      laneId?: string | null;
      status?: string | null;
      chatSessionId?: string | null;
      includeArchived?: boolean | null;
      openOnly?: boolean | null;
      settledLimit?: number | null;
      excludeSettledSubagents?: boolean | null;
      rollUpFinishedSubagents?: boolean | null;
      settledOnly?: boolean | null;
      toolTypes?: string[] | null;
    };
    try {
      parsed = JSON.parse(key) as typeof parsed;
    } catch {
      continue;
    }
    if (
      parsed.machine !== pin.key
      || parsed.projectRoot !== activeProjectRoot
      || parsed.projectKey !== activeProjectKey
    ) {
      continue;
    }
    const entry = cache.get(key);
    if (!entry) continue;
    if (entry.inFlight) {
      // An in-flight full list read may carry pre-mutation state; drop it so
      // the next caller fetches fresh data instead of caching stale rows.
      cache.delete(key);
      continue;
    }
    if (!entry.value) continue;

    const excluded = Boolean(
      (parsed.includeArchived === false && session.archivedAt)
      || (parsed.openOnly === true && session.endedAt)
      || (parsed.laneId != null && session.laneId !== parsed.laneId)
      || (parsed.status != null && session.status !== parsed.status)
      || (parsed.chatSessionId != null && session.chatSessionId !== parsed.chatSessionId)
      || (parsed.settledOnly === true && !session.settledAt)
      || (
        parsed.excludeSettledSubagents === true
        && parsed.laneId == null
        && parsed.chatSessionId == null
        && (isSettledNestedSubagentSession(session)
          || (parsed.rollUpFinishedSubagents === true && session.rolledUpSubagent))
      )
      || (
        Array.isArray(parsed.toolTypes)
        && (!session.toolType || !parsed.toolTypes.includes(session.toolType))
      ),
    );

    const index = entry.value.findIndex((row) => row.id === session.id);
    if (index < 0) {
      // A row not previously in a filtered cache entry may now match that
      // filter (e.g. settled into `settledOnly`, or status transitioned into
      // `status: "running"`); invalidate so the next read includes it.
      const hasNarrowFilter = Boolean(
        parsed.laneId != null
        || parsed.status != null
        || parsed.chatSessionId != null
        || parsed.openOnly === true
        || parsed.settledOnly === true
        || parsed.settledLimit != null
        || parsed.excludeSettledSubagents === true
        || Array.isArray(parsed.toolTypes),
      );
      if (hasNarrowFilter && !excluded) {
        cache.delete(key);
      }
      continue;
    }

    const previous = entry.value[index]!;
    // For settled-paged lists (`settledLimit != null`), changing a row's
    // settlement membership or excluding a settled row shifts the settled page
    // count that `useWorkSessions` uses for its older-history paging heuristic;
    // invalidate that paged cache entry instead of mutating its settled count.
    if (
      parsed.settledLimit != null
      && (
        Boolean(previous.settledAt) !== Boolean(session.settledAt)
        || (excluded && Boolean(previous.settledAt))
      )
    ) {
      cache.delete(key);
      continue;
    }

    const nextValue = excluded
      ? entry.value.filter((row) => row.id !== session.id)
      : entry.value.map((row, rowIndex) => (rowIndex === index ? session : row));
    cache.set(key, {
      ...entry,
      value: nextValue,
    });
    patchedAny = true;
  }

  return patchedAny;
}

/**
 * Remove a deleted or archived session row across cached lists for the active
 * project and machine binding (preserving each entry's original TTL timestamp).
 */
export function removeSessionListCacheRow(
  pin: OpenProjectBinding | null,
  sessionId: string,
): boolean {
  if (!pin) return false;
  const state = useAppStore.getState();
  const activeProjectRoot = selectActiveProjectRoot(state);
  const activeProjectKey = selectActiveProjectStateKey(state);
  let removedAny = false;

  for (const key of [...cache.keys()]) {
    let parsed: {
      projectRoot?: string | null;
      projectKey?: string | null;
      machine?: string | null;
      settledLimit?: number | null;
    };
    try {
      parsed = JSON.parse(key) as typeof parsed;
    } catch {
      continue;
    }
    if (
      parsed.machine !== pin.key
      || parsed.projectRoot !== activeProjectRoot
      || parsed.projectKey !== activeProjectKey
    ) {
      continue;
    }
    const entry = cache.get(key);
    if (!entry) continue;
    if (entry.inFlight) {
      cache.delete(key);
      continue;
    }
    if (!entry.value) continue;
    const existing = entry.value.find((row) => row.id === sessionId);
    if (!existing) continue;
    if (parsed.settledLimit != null && Boolean(existing.settledAt)) {
      cache.delete(key);
      continue;
    }
    cache.set(key, {
      ...entry,
      value: entry.value.filter((row) => row.id !== sessionId),
    });
    removedAny = true;
  }

  return removedAny;
}

/** Value equality for two optional Workstream Group snapshots. */
export function sameSessionWorkGroupValue(
  a: SessionWorkGroup | null | undefined,
  b: SessionWorkGroup | null | undefined,
): boolean {
  if (!a && !b) return true;
  if (!a || !b) return false;
  return a.id === b.id
    && a.name === b.name
    && (a.icon ?? null) === (b.icon ?? null)
    && (a.color ?? null) === (b.color ?? null);
}

/** `rows` with each changed chat in its new group; the same array when nothing changed. */
export function withSessionWorkGroups(
  rows: TerminalSessionSummary[],
  changes: ReadonlyMap<string, SessionWorkGroup | null>,
): TerminalSessionSummary[] {
  let changed = false;
  const next = rows.map((row) => {
    const workGroup = changes.get(row.id);
    if (workGroup === undefined || sameSessionWorkGroupValue(row.workGroup, workGroup)) return row;
    changed = true;
    return { ...row, workGroup };
  });
  return changed ? next : rows;
}

/** {@link withSessionWorkGroups} for rows kept by id. */
export function setSessionWorkGroups(
  rows: Map<string, TerminalSessionSummary> | undefined,
  changes: ReadonlyMap<string, SessionWorkGroup | null>,
): void {
  for (const [id, workGroup] of changes) {
    const row = rows?.get(id);
    if (row && !sameSessionWorkGroupValue(row.workGroup, workGroup)) rows?.set(id, { ...row, workGroup });
  }
}

/**
 * Patch `workGroup` across the cached session lists of one project and machine,
 * on screen or not, so an optimistic group assignment/ungroup/dissolve is never
 * overwritten by a cached pre-mutation list read, and a failed one is not kept.
 */
export function patchSessionListCacheWorkGroups(
  pin: OpenProjectBinding | null,
  projectKey: string | null,
  changes: ReadonlyMap<string, SessionWorkGroup | null>,
): void {
  if (!pin || changes.size === 0) return;
  for (const [key, entry] of [...cache]) {
    let parsed: { projectKey?: string | null; machine?: string | null };
    try {
      parsed = JSON.parse(key) as typeof parsed;
    } catch {
      continue;
    }
    if (parsed.machine !== pin.key || parsed.projectKey !== projectKey) continue;
    if (entry.inFlight) {
      cache.delete(key);
      continue;
    }
    const value = entry.value && withSessionWorkGroups(entry.value, changes);
    if (value !== entry.value) cache.set(key, { ...entry, value });
  }
}

/**
 * A sign-out or another account: the session lists of other machines' copies
 * go. A read on its way writes only into its own entry (`inFlight === request`
 * above), so one that started before the change cannot refill it.
 */
registerAccountOwnedCache("sessionListCache", () => {
  deleteAccountOwnedKeys(cache, copyKeyOf);
  deleteAccountOwnedKeys(inFlightSessionGet, (key) => {
    const sep = key.indexOf("\0");
    return sep >= 0 ? key.slice(0, sep) : null;
  });
});
