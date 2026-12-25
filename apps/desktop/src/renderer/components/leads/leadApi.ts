import { useMemo, useSyncExternalStore } from "react";
import { useShallow } from "zustand/react/shallow";
import {
  createDefaultLeadConfig,
  type GenerateLeadAvatarArgs,
  type SessionLeadConfig,
  type SetSessionLeadArgs,
} from "../../../shared/lead";
import { machineIdForBinding } from "../../../shared/machineIdentity";
import { isSessionSnoozed } from "../../../shared/sessionCanonicalState";
import { subagentKeepsParentBusy, unwrapParentSessionId } from "../../../shared/sessionSpawnNesting";
import type {
  LaneSummary,
  OpenProjectBinding,
  TerminalSessionSummary,
} from "../../../shared/types";
import { plainErrorText } from "../../lib/plainError";
import { primarySessionLabel } from "../../lib/sessions";
import { isStructurallyEqual } from "../../lib/stableIdentity";
import {
  canonicalInputFromSummary,
  sessionCanonicalUiState,
  sessionNeedsYou,
  sessionStatusBucket,
} from "../../lib/terminalAttention";
import { useMachineLabelForBinding } from "../../state/adeCloudLaneIndex";
import {
  localProjectBindingForRoot,
  projectStateKeyForBinding,
  rootAppStoreApi,
  useAppStore,
} from "../../state/appStore";
import { showToast } from "../app/toast/toastStore";

export type LeadCrossMachineSlice = {
  machineId: string;
  machineName: string;
  binding?: OpenProjectBinding | null;
  lanes: readonly LaneSummary[];
  sessions: readonly TerminalSessionSummary[];
};

type SessionsLeadApi = {
  setLead?: (
    args: SetSessionLeadArgs,
    pin?: OpenProjectBinding | null,
  ) => Promise<TerminalSessionSummary | null>;
  generateLeadAvatar?: (
    args: GenerateLeadAvatarArgs,
    pin?: OpenProjectBinding | null,
  ) => Promise<TerminalSessionSummary | null>;
};

function getSessionsLeadApi(): SessionsLeadApi | null {
  if (typeof window === "undefined") return null;
  const sessions = window.ade?.sessions as (typeof window.ade.sessions & SessionsLeadApi) | undefined;
  return sessions ?? null;
}

export function isLeadApiAvailable(): boolean {
  return typeof getSessionsLeadApi()?.setLead === "function";
}

/* ── Optimistic Lead config overlay ──
 * Keeps swatch, finish and shape clicks instant while the write and the
 * `sessions:changed` push settle. A session's own config takes over as soon as
 * it moves on from what it was when the overlay was set, so a change made
 * elsewhere (the drawing finished, another window) never waits for a timeout.
 */

type OptimisticEntry = {
  readonly lead: SessionLeadConfig | null;
  /**
   * Immutable pre-write saved value(s) recorded when the optimistic write
   * started (plus any superseded optimistic value). `null` only when no
   * pre-write value was known at write time. Never mutated during render.
   */
  readonly baselines: readonly (SessionLeadConfig | null)[] | null;
  /** A write is on its way: what the push says may still be the change before it. */
  readonly writing: boolean;
  readonly expiresAtMs: number;
};

const OPTIMISTIC_TTL_MS = 15_000;
/** Only for a drawing still under way: longer than the backend may take, so its ring never drops out early. */
const OPTIMISTIC_GENERATING_TTL_MS = 50_000;
/** A chat started on a new lane or a new cloud computer: its own row can take minutes. */
export const OPTIMISTIC_LAUNCH_TTL_MS = 10 * 60_000;
const optimisticLeads = new Map<string, OptimisticEntry>();
const optimisticListeners = new Set<() => void>();
let optimisticVersion = 0;
let optimisticExpiryTimer: ReturnType<typeof setTimeout> | null = null;

/** One timer, for the entry that runs out first. */
function scheduleOptimisticExpiry(): void {
  if (optimisticExpiryTimer != null) clearTimeout(optimisticExpiryTimer);
  optimisticExpiryTimer = null;
  if (optimisticLeads.size === 0) return;
  const nextMs = Math.min(...[...optimisticLeads.values()].map((entry) => entry.expiresAtMs));
  optimisticExpiryTimer = setTimeout(() => {
    const now = Date.now();
    for (const [id, entry] of optimisticLeads) {
      if (entry.expiresAtMs <= now) optimisticLeads.delete(id);
    }
    emitOptimisticLeads();
  }, Math.max(0, nextMs - Date.now()));
}

function emitOptimisticLeads(): void {
  optimisticVersion += 1;
  scheduleOptimisticExpiry();
  for (const listener of optimisticListeners) listener();
}

function subscribeOptimisticLeads(listener: () => void): () => void {
  optimisticListeners.add(listener);
  return () => optimisticListeners.delete(listener);
}

function getOptimisticVersion(): number {
  return optimisticVersion;
}

function readKnownPersistedLead(
  sessionId: string,
): { found: true; lead: SessionLeadConfig | null } | { found: false } {
  try {
    const state = rootAppStoreApi.getState();
    for (const sessions of Object.values(state.sessionsCacheByProject)) {
      const match = sessions?.find((session) => session.id === sessionId);
      if (match) return { found: true, lead: match.lead ?? null };
    }
    for (const slice of Object.values(state.crossMachineLanesByMachineId)) {
      const match = slice?.sessions?.find((session) => session.id === sessionId);
      if (match) return { found: true, lead: match.lead ?? null };
    }
  } catch {
    // Store unavailable in minimal environments.
  }
  return { found: false };
}

function appendUniqueBaseline(
  list: (SessionLeadConfig | null)[],
  candidate: SessionLeadConfig | null,
): void {
  if (!list.some((existing) => isStructurallyEqual(existing, candidate))) {
    list.push(candidate);
  }
}

function buildOptimisticBaselines(
  sessionId: string,
  nextLead: SessionLeadConfig | null,
  explicitBaseline?: SessionLeadConfig | null,
  previousEntry?: OptimisticEntry | null,
): readonly (SessionLeadConfig | null)[] | null {
  const now = Date.now();
  const prev = previousEntry ?? optimisticLeads.get(sessionId) ?? null;
  const activePrev = prev && prev.expiresAtMs > now ? prev : null;
  const collected: (SessionLeadConfig | null)[] = [];
  let known = false;

  if (activePrev) {
    if (activePrev.baselines !== null) {
      known = true;
      for (const baseline of activePrev.baselines) appendUniqueBaseline(collected, baseline);
    }
    // An earlier optimistic write could still arrive out-of-order after a newer edit.
    if (!isStructurallyEqual(activePrev.lead, nextLead)) {
      known = true;
      appendUniqueBaseline(collected, activePrev.lead);
    }
  }

  if (explicitBaseline !== undefined) {
    known = true;
    appendUniqueBaseline(collected, explicitBaseline);
  } else if (!known) {
    const stored = readKnownPersistedLead(sessionId);
    if (stored.found) {
      known = true;
      appendUniqueBaseline(collected, stored.lead);
    }
  }

  if (!known) return null;
  return collected.filter((baseline) => !isStructurallyEqual(baseline, nextLead));
}

function isStrictlyNewerLead(
  persisted: SessionLeadConfig | null,
  target: SessionLeadConfig | null,
): boolean {
  if (!persisted || !target) return false;
  if (persisted.promotedAt > target.promotedAt) return true;
  const persistedUpgraded = persisted.avatar.autoUpgradedAt ?? null;
  const targetUpgraded = target.avatar.autoUpgradedAt ?? null;
  return Boolean(persistedUpgraded && (!targetUpgraded || persistedUpgraded > targetUpgraded));
}

function putOptimisticLead(
  sessionId: string,
  lead: SessionLeadConfig | null,
  options: {
    ttlMs?: number;
    writing?: boolean;
    baseline?: SessionLeadConfig | null;
    previousEntry?: OptimisticEntry | null;
  } = {},
): OptimisticEntry {
  const entry: OptimisticEntry = {
    lead,
    baselines: buildOptimisticBaselines(sessionId, lead, options.baseline, options.previousEntry),
    writing: options.writing === true,
    expiresAtMs: Date.now() + (options.ttlMs ?? OPTIMISTIC_TTL_MS),
  };
  optimisticLeads.set(sessionId, entry);
  emitOptimisticLeads();
  return entry;
}

/** Shows a chat as a Lead from the moment it is sent until its own row says so. */
export function showLaunchedLead(sessionId: string, lead: SessionLeadConfig, ttlMs = OPTIMISTIC_TTL_MS): void {
  if (sessionId) putOptimisticLead(sessionId, lead, { ttlMs, baseline: null });
}

/** What a call answered replaces its own overlay, never the one of a later change. */
function settleOptimisticLead(
  sessionId: string,
  entry: OptimisticEntry | null,
  updated: TerminalSessionSummary | null,
): void {
  if (entry && optimisticLeads.get(sessionId) !== entry) return;
  if (updated) {
    putOptimisticLead(sessionId, updated.lead ?? null, { previousEntry: entry });
  } else if (optimisticLeads.delete(sessionId)) {
    emitOptimisticLeads();
  }
}

export function resolveEffectiveLead(
  sessionId: string | null | undefined,
  persistedLead: SessionLeadConfig | null | undefined,
): SessionLeadConfig | null {
  const persisted = persistedLead ?? null;
  const entry = sessionId ? optimisticLeads.get(sessionId) : undefined;
  if (!entry || entry.expiresAtMs <= Date.now()) return persisted;
  if (entry.writing) return entry.lead;
  if (isStructurallyEqual(persisted, entry.lead)) return persisted;
  if (isStrictlyNewerLead(persisted, entry.lead)) return persisted;
  if (entry.baselines === null) return entry.lead;
  return entry.baselines.some((baseline) => isStructurallyEqual(persisted, baseline))
    ? entry.lead
    : persisted;
}

/** Subscribe to optimistic Lead updates for React components. */
export function useOptimisticLeadVersion(): number {
  return useSyncExternalStore(subscribeOptimisticLeads, getOptimisticVersion, getOptimisticVersion);
}

export function useEffectiveSessionLead(
  sessionId: string | null | undefined,
  persistedLead: SessionLeadConfig | null | undefined,
): SessionLeadConfig | null {
  useOptimisticLeadVersion();
  return resolveEffectiveLead(sessionId, persistedLead);
}

export async function setSessionLead(
  args: SetSessionLeadArgs,
  pin?: OpenProjectBinding | null,
  currentLead?: SessionLeadConfig | null,
): Promise<TerminalSessionSummary | null> {
  const api = getSessionsLeadApi();
  if (typeof api?.setLead !== "function") {
    throw new Error("This version of DAEX doesn't support Leads yet.");
  }
  const entry = putOptimisticLead(args.sessionId, args.lead, {
    writing: true,
    ...(currentLead !== undefined ? { baseline: currentLead } : {}),
  });
  try {
    const updated = await api.setLead(args, pin ?? null);
    settleOptimisticLead(args.sessionId, entry, updated ?? null);
    return updated ?? null;
  } catch (error) {
    settleOptimisticLead(args.sessionId, entry, null);
    throw error;
  }
}

/** Turns a chat into a Lead and says so when it could not. True when it is one. */
export async function promoteSessionToLead(
  session: TerminalSessionSummary,
  pin?: OpenProjectBinding | null,
): Promise<boolean> {
  try {
    await setSessionLead(
      {
        sessionId: session.id,
        lead: createDefaultLeadConfig({ seed: primarySessionLabel(session) || session.id, generating: true }),
        generateAvatar: true,
      },
      pin,
      session.lead ?? null,
    );
    return true;
  } catch (error) {
    showToast({
      title: "Couldn't turn this chat into a Lead",
      message: plainErrorText(error, "Please try again."),
      tone: "error",
    });
    return false;
  }
}

export async function generateSessionLeadAvatar(
  args: GenerateLeadAvatarArgs,
  pin?: OpenProjectBinding | null,
  currentLead?: SessionLeadConfig | null,
): Promise<TerminalSessionSummary | null> {
  const api = getSessionsLeadApi();
  if (typeof api?.generateLeadAvatar !== "function") {
    throw new Error("This version of DAEX doesn't support Lead avatar generation yet.");
  }
  // Not `writing`: the drawing takes a while, and the saved config says first when it ends.
  const entry = currentLead
    ? putOptimisticLead(args.sessionId, {
      ...currentLead,
      avatar: {
        ...currentLead.avatar,
        ...(args.color ? { color: args.color } : {}),
        ...(args.material ? { material: args.material } : {}),
        ...(args.prompt !== undefined ? { prompt: args.prompt } : {}),
        generating: true,
      },
    }, { ttlMs: OPTIMISTIC_GENERATING_TTL_MS, baseline: currentLead })
    : null;
  try {
    const updated = await api.generateLeadAvatar(args, pin ?? null);
    settleOptimisticLead(args.sessionId, entry, updated ?? null);
    return updated ?? null;
  } catch (error) {
    settleOptimisticLead(args.sessionId, entry, null);
    throw error;
  }
}

/* ── How a Lead and its crew are doing ── */

/** Every chat's managed children, by the chat they report to. Read once per list, not once per Lead. */
export function managedChildrenByParent(
  sessions: Iterable<TerminalSessionSummary>,
): ReadonlyMap<string, readonly TerminalSessionSummary[]> {
  const byParent = new Map<string, TerminalSessionSummary[]>();
  const seen = new Set<string>();
  for (const session of sessions) {
    if (session.spawnKind !== "subagent" || session.archivedAt || seen.has(session.id)) continue;
    const parentId = unwrapParentSessionId(session.orchestrationParentSessionId);
    if (!parentId || parentId === session.id) continue;
    seen.add(session.id);
    const siblings = byParent.get(parentId);
    if (siblings) siblings.push(session);
    else byParent.set(parentId, [session]);
  }
  return byParent;
}

const NO_CHILDREN: readonly TerminalSessionSummary[] = [];
const NO_LANES: readonly LaneSummary[] = [];
const childrenBySlices = new WeakMap<object, ReadonlyMap<string, readonly TerminalSessionSummary[]>>();

/**
 * The active tab's bound machine as a `LeadCrossMachineSlice`, only when `enabled`
 * (viewing a remote/Cloud Lead whose machine is NOT the active tab's bound machine).
 * `crossMachineLanesByMachineId` excludes the active tab's bound machine, so without
 * this slice any managed children living on the bound machine vanish from Managing.
 */
export function useActiveTabBoundMachineSlice(enabled: boolean): LeadCrossMachineSlice | null {
  const tabBound = useAppStore(useShallow((state) => {
    if (!enabled) {
      return {
        binding: null as OpenProjectBinding | null,
        projectRoot: null as string | null,
        projectName: null as string | null,
        lanes: NO_LANES,
        sessions: null as readonly TerminalSessionSummary[] | null,
      };
    }
    const key = projectStateKeyForBinding(state.projectBinding, state.project?.rootPath ?? null);
    return {
      binding: state.projectBinding,
      projectRoot: state.project?.rootPath ?? null,
      projectName: state.project?.displayName ?? null,
      lanes: state.lanes,
      sessions: key ? state.sessionsCacheByProject[key] ?? null : null,
    };
  }));
  const binding = useMemo<OpenProjectBinding | null>(() => {
    if (!enabled) return null;
    if (tabBound.binding) return tabBound.binding;
    if (tabBound.projectRoot) {
      return localProjectBindingForRoot(tabBound.projectRoot, tabBound.projectName || tabBound.projectRoot);
    }
    return null;
  }, [enabled, tabBound.binding, tabBound.projectName, tabBound.projectRoot]);
  const machineName = useMachineLabelForBinding(binding);
  return useMemo<LeadCrossMachineSlice | null>(() => {
    if (!enabled || !tabBound.sessions?.length) return null;
    return {
      machineId: machineIdForBinding(binding),
      machineName,
      binding,
      lanes: tabBound.lanes,
      sessions: tabBound.sessions,
    };
  }, [binding, enabled, machineName, tabBound.lanes, tabBound.sessions]);
}

/** A chat's managed children on other machines. Every open chat asks, so each store update is indexed once. */
export function managedChildrenOnOtherMachines(
  slices: Readonly<Record<string, Pick<LeadCrossMachineSlice, "sessions">>>,
  parentSessionId: string | null | undefined,
): readonly TerminalSessionSummary[] {
  if (!parentSessionId) return NO_CHILDREN;
  let index = childrenBySlices.get(slices);
  if (!index) {
    index = managedChildrenByParent(Object.values(slices).flatMap((slice) => slice.sessions));
    childrenBySlices.set(slices, index);
  }
  return index.get(parentSessionId) ?? NO_CHILDREN;
}

export type LeadCrewSummary = {
  isLeadRunning: boolean;
  /** Child chats at work, in any lane, and the subagents running inside the Lead's own session. */
  activeCrewCount: number;
  totalCrewCount: number;
  /** The child chats among the active crew. */
  activeThreads: readonly TerminalSessionSummary[];
  /** The first child chat that waits for the person. */
  waitingThread: TerminalSessionSummary | null;
  needsYou: boolean;
  /** Something failed and nobody works on: a crew at work outranks an old failure. */
  hasFailed: boolean;
  /** At rest with nothing left to do. */
  isDone: boolean;
  /** Snoozed, or only watching a pull request or a monitor. */
  isWaiting: boolean;
};

/**
 * One reading of a Lead and its crew for every place that shows it. What it
 * says is ranked: needs you, then at work, then failed. `live` is what an open
 * chat pane knows before the session list does.
 */
export function summarizeLeadCrew(
  lead: TerminalSessionSummary | null,
  children: readonly TerminalSessionSummary[],
  nowMs: number,
  live: { isTurnRunning?: boolean; needsInput?: boolean; nativeSubagentCount?: number } = {},
): LeadCrewSummary {
  const leadInput = lead ? canonicalInputFromSummary(lead) : null;
  const leadState = leadInput ? sessionCanonicalUiState(leadInput) : null;
  const phase = leadState?.phase ?? null;
  // The canonical phase calls a watch on a pull request or a monitor `running` too.
  const watching = leadState?.liveness === "pr_watch" || leadState?.liveness === "monitoring";
  const isLeadRunning = live.isTurnRunning
    ?? ((phase === "running" || phase === "starting") && !watching);

  const activeThreads: TerminalSessionSummary[] = [];
  let waitingThread: TerminalSessionSummary | null = null;
  let anyFailed = phase === "failed";
  for (const child of children) {
    const input = canonicalInputFromSummary(child);
    const childPhase = sessionCanonicalUiState(input).phase;
    if (childPhase === "needs_you" || sessionNeedsYou(input)) {
      waitingThread ??= child;
      continue;
    }
    if (childPhase === "failed") anyFailed = true;
    if (subagentKeepsParentBusy(child, nowMs) || sessionStatusBucket(input) === "running") {
      activeThreads.push(child);
    }
  }

  const activeCrewCount = activeThreads.length + (live.nativeSubagentCount ?? 0);
  const atWork = isLeadRunning || activeCrewCount > 0;
  const needsYou = live.needsInput === true
    || waitingThread != null
    || phase === "needs_you"
    || Boolean(leadInput && sessionNeedsYou(leadInput));
  const hasFailed = anyFailed && !needsYou && !atWork;
  const isWaiting = lead != null && !isLeadRunning && (watching || isSessionSnoozed(lead, nowMs));
  return {
    isLeadRunning,
    activeCrewCount,
    totalCrewCount: children.length,
    activeThreads,
    waitingThread,
    needsYou,
    hasFailed,
    isDone: !atWork && !needsYou && !hasFailed && !isWaiting
      && (phase === "ready" || phase === "idle" || phase === "ended"),
    isWaiting,
  };
}

/* ── Cross-lane / cross-machine Lead crew discovery (store reads only, zero polling) ── */

export type LeadManagedChildEntry = {
  session: TerminalSessionSummary;
  lane: LaneSummary | null;
  binding: OpenProjectBinding | null;
  machineId: string | null;
  machineName: string | null;
};

export function collectLeadManagedChildren(args: {
  leadSessionId: string;
  localSessions: readonly TerminalSessionSummary[];
  localLanes: readonly LaneSummary[];
  localBinding?: OpenProjectBinding | null;
  crossMachineSlices?: Readonly<Record<string, LeadCrossMachineSlice>> | null;
}): LeadManagedChildEntry[] {
  const leadId = args.leadSessionId.trim();
  if (!leadId) return [];

  const localLaneById = new Map<string, LaneSummary>();
  for (const lane of args.localLanes) localLaneById.set(lane.id, lane);

  const byId = new Map<string, LeadManagedChildEntry>();

  const consider = (
    session: TerminalSessionSummary,
    lane: LaneSummary | null,
    binding: OpenProjectBinding | null,
    machineId: string | null,
    machineName: string | null,
  ) => {
    if (session.id === leadId || session.archivedAt) return;
    if (session.spawnKind !== "subagent") return;
    if (byId.has(session.id)) return;
    const parentId = unwrapParentSessionId(session.orchestrationParentSessionId);
    if (parentId !== leadId) return;
    byId.set(session.id, { session, lane, binding, machineId, machineName });
  };

  for (const session of args.localSessions) {
    consider(
      session,
      localLaneById.get(session.laneId) ?? null,
      args.localBinding ?? null,
      null,
      null,
    );
  }

  if (args.crossMachineSlices) {
    for (const slice of Object.values(args.crossMachineSlices)) {
      const sliceLaneById = new Map<string, LaneSummary>();
      for (const lane of slice.lanes) sliceLaneById.set(lane.id, lane);
      for (const session of slice.sessions) {
        consider(
          session,
          sliceLaneById.get(session.laneId) ?? null,
          slice.binding ?? null,
          slice.machineId,
          slice.machineName,
        );
      }
    }
  }

  return [...byId.values()].sort((a, b) =>
    a.session.startedAt < b.session.startedAt
      ? -1
      : a.session.startedAt > b.session.startedAt
        ? 1
        : a.session.id.localeCompare(b.session.id),
  );
}

/* ── "Show background activity": the parts of a Lead's thread it keeps quiet about, per chat ── */

const BACKGROUND_ACTIVITY_KEY = "ade.lead.showBackgroundActivity.v1";
const BACKGROUND_ACTIVITY_MAX = 100;
let backgroundActivityIds: ReadonlySet<string> | null = null;
const backgroundActivityListeners = new Set<() => void>();

function shownBackgroundActivity(): ReadonlySet<string> {
  if (backgroundActivityIds) return backgroundActivityIds;
  let ids: string[] = [];
  try {
    const saved: unknown = JSON.parse(window.localStorage.getItem(BACKGROUND_ACTIVITY_KEY) ?? "[]");
    if (Array.isArray(saved)) ids = saved.filter((id): id is string => typeof id === "string");
  } catch {
    // Unreadable: every Lead stays quiet, the default.
  }
  backgroundActivityIds = new Set(ids);
  return backgroundActivityIds;
}

export function setLeadBackgroundActivityShown(sessionId: string, shown: boolean): void {
  const ids = [...shownBackgroundActivity()].filter((id) => id !== sessionId);
  if (shown) ids.push(sessionId);
  const kept = ids.slice(-BACKGROUND_ACTIVITY_MAX);
  backgroundActivityIds = new Set(kept);
  try {
    window.localStorage.setItem(BACKGROUND_ACTIVITY_KEY, JSON.stringify(kept));
  } catch {
    // Kept for this window only.
  }
  for (const listener of [...backgroundActivityListeners]) listener();
}

export function useLeadBackgroundActivityShown(sessionId: string | null | undefined): boolean {
  return useSyncExternalStore(
    (listener) => {
      backgroundActivityListeners.add(listener);
      return () => backgroundActivityListeners.delete(listener);
    },
    () => Boolean(sessionId && shownBackgroundActivity().has(sessionId)),
  );
}
