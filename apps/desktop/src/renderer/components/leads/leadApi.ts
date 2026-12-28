import { useMemo, useSyncExternalStore } from "react";
import { useShallow } from "zustand/react/shallow";
import {
  createDefaultLeadConfig,
  type GenerateLeadAvatarArgs,
  type SessionLeadConfig,
  type SetSessionLeadArgs,
} from "../../../shared/lead";
import { machineIdForBinding } from "../../../shared/machineIdentity";
import { crewWaitsForLine, leadWaitsForLine } from "../../../shared/leadRestLine";
import { isSessionSnoozed } from "../../../shared/sessionCanonicalState";
import { scheduledWakeState } from "../../../shared/sessionStatusPresentation";
import { staysWithSpawner, subagentKeepsParentBusy, unwrapParentSessionId } from "../../../shared/sessionSpawnNesting";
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
} from "../../lib/terminalAttention";
import {
  subscribeAdeCloudLaneComputers,
  adeCloudLaneComputersNow,
  useMachineLabelForBinding,
} from "../../state/adeCloudLaneIndex";
import {
  localProjectBindingForRoot,
  projectStateKeyForBinding,
  useAppStore,
} from "../../state/appStore";
import { isSavedChatsMachineId } from "../../state/cloudSavedChats";
import { cloudComputerGone, machineOnline, subscribeCloudConnectionOnline } from "../../state/cloudSavedChatsSync";
import { savedTerminalAddress } from "../../state/cloudSavedTerminals";
import { showToast } from "../app/toast/toastStore";

export type LeadCrossMachineSlice = {
  machineId: string;
  machineName: string;
  binding?: OpenProjectBinding | null;
  online?: boolean;
  computerGone?: boolean;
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
   * started (plus any superseded optimistic value). Never mutated during render.
   */
  readonly baselines: readonly (SessionLeadConfig | null)[];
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
const optimisticMembershipListeners = new Set<() => void>();
let optimisticVersion = 0;
let optimisticMembershipVersion = 0;
let optimisticExpiryTimer: ReturnType<typeof setTimeout> | null = null;

/** Signature of an entry's Lead-membership effect (`null` vs non-`null`), ignoring cosmetic avatar edits. */
function membershipOverlaySignature(entry: OptimisticEntry | null | undefined): string {
  if (!entry) return "";
  const isLead = Boolean(entry.lead);
  const flipsMembership = entry.baselines.some((baseline) => Boolean(baseline) !== isLead);
  return flipsMembership ? (isLead ? "promote" : "demote") : "";
}

/** One timer, for the entry that runs out first. */
function scheduleOptimisticExpiry(): void {
  if (optimisticExpiryTimer != null) clearTimeout(optimisticExpiryTimer);
  optimisticExpiryTimer = null;
  if (optimisticLeads.size === 0) return;
  const nextMs = Math.min(...[...optimisticLeads.values()].map((entry) => entry.expiresAtMs));
  optimisticExpiryTimer = setTimeout(() => {
    const now = Date.now();
    let membershipChanged = false;
    for (const [id, entry] of optimisticLeads) {
      if (entry.expiresAtMs <= now) {
        if (membershipOverlaySignature(entry)) membershipChanged = true;
        optimisticLeads.delete(id);
      }
    }
    emitOptimisticLeads(membershipChanged);
  }, Math.max(0, nextMs - Date.now()));
}

function emitOptimisticLeads(membershipChanged = false): void {
  optimisticVersion += 1;
  if (membershipChanged) optimisticMembershipVersion += 1;
  scheduleOptimisticExpiry();
  for (const listener of optimisticListeners) listener();
  if (membershipChanged) {
    for (const listener of optimisticMembershipListeners) listener();
  }
}

function subscribeOptimisticLeads(listener: () => void): () => void {
  optimisticListeners.add(listener);
  return () => optimisticListeners.delete(listener);
}

function getOptimisticVersion(): number {
  return optimisticVersion;
}

function subscribeOptimisticLeadMembership(listener: () => void): () => void {
  optimisticMembershipListeners.add(listener);
  return () => optimisticMembershipListeners.delete(listener);
}

function getOptimisticMembershipVersion(): number {
  return optimisticMembershipVersion;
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
): readonly (SessionLeadConfig | null)[] {
  const now = Date.now();
  const prev = previousEntry ?? optimisticLeads.get(sessionId) ?? null;
  const activePrev = prev && prev.expiresAtMs > now ? prev : null;
  const collected: (SessionLeadConfig | null)[] = [];

  if (activePrev) {
    for (const baseline of activePrev.baselines) appendUniqueBaseline(collected, baseline);
    // An earlier optimistic write could still arrive out-of-order after a newer edit.
    if (!isStructurallyEqual(activePrev.lead, nextLead)) {
      appendUniqueBaseline(collected, activePrev.lead);
    }
  }

  if (explicitBaseline !== undefined) {
    appendUniqueBaseline(collected, explicitBaseline);
  }

  return collected.filter((baseline) => !isStructurallyEqual(baseline, nextLead));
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
  const prevSig = membershipOverlaySignature(optimisticLeads.get(sessionId));
  const entry: OptimisticEntry = {
    lead,
    baselines: buildOptimisticBaselines(sessionId, lead, options.baseline, options.previousEntry),
    writing: options.writing === true,
    expiresAtMs: Date.now() + (options.ttlMs ?? OPTIMISTIC_TTL_MS),
  };
  optimisticLeads.set(sessionId, entry);
  emitOptimisticLeads(membershipOverlaySignature(entry) !== prevSig);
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
  fallbackBaseline?: SessionLeadConfig | null,
): void {
  if (entry && optimisticLeads.get(sessionId) !== entry) return;
  if (updated) {
    putOptimisticLead(sessionId, updated.lead ?? null, {
      previousEntry: entry,
      ...(entry ? {} : { baseline: fallbackBaseline }),
    });
  } else {
    const prevSig = membershipOverlaySignature(optimisticLeads.get(sessionId));
    if (optimisticLeads.delete(sessionId)) {
      emitOptimisticLeads(prevSig !== "");
    }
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
  return entry.baselines.some((baseline) => isStructurallyEqual(persisted, baseline))
    ? entry.lead
    : persisted;
}

/** Whether `session` is currently a Lead after applying any optimistic promote/demote overlay. */
export function isEffectiveLeadSession(session: Pick<TerminalSessionSummary, "id" | "lead">): boolean {
  return Boolean(resolveEffectiveLead(session.id, session.lead));
}

/** Subscribe to optimistic Lead updates for React components. */
export function useOptimisticLeadVersion(): number {
  return useSyncExternalStore(subscribeOptimisticLeads, getOptimisticVersion, getOptimisticVersion);
}

/** Subscribe only to optimistic Lead membership changes (promote/demote/expiry), ignoring cosmetic avatar edits. */
export function useOptimisticLeadMembershipVersion(): number {
  return useSyncExternalStore(
    subscribeOptimisticLeadMembership,
    getOptimisticMembershipVersion,
    getOptimisticMembershipVersion,
  );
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
  pin: OpenProjectBinding | null | undefined,
  currentLead: SessionLeadConfig | null,
): Promise<TerminalSessionSummary | null> {
  const api = getSessionsLeadApi();
  if (typeof api?.setLead !== "function") {
    throw new Error("This version of DAEX doesn't support Leads yet.");
  }
  const entry = putOptimisticLead(args.sessionId, args.lead, {
    writing: true,
    baseline: currentLead,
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
  pin: OpenProjectBinding | null | undefined,
  currentLead: SessionLeadConfig | null,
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
    settleOptimisticLead(args.sessionId, entry, updated ?? null, currentLead);
    return updated ?? null;
  } catch (error) {
    settleOptimisticLead(args.sessionId, entry, null);
    throw error;
  }
}

/* ── How a Lead and its crew are doing ── */

type ChildIndex = ReadonlyMap<string, readonly TerminalSessionSummary[]>;

/** Every listed session still with the chat that started it, by that chat. Read once per list, not once per Lead. */
export function managedChildrenByParent(sessions: Iterable<TerminalSessionSummary>): ChildIndex {
  const byParent = new Map<string, TerminalSessionSummary[]>();
  const seen = new Set<string>();
  for (const session of sessions) {
    if (!staysWithSpawner(session) || session.archivedAt || seen.has(session.id)) continue;
    const parentId = unwrapParentSessionId(session.orchestrationParentSessionId);
    if (!parentId || parentId === session.id) continue;
    seen.add(session.id);
    const siblings = byParent.get(parentId);
    if (siblings) siblings.push(session);
    else byParent.set(parentId, [session]);
  }
  return byParent;
}

/**
 * Everything a Lead runs, across every list given: its threads, and what they
 * started in turn, at any depth. The same crew Work files under it
 * (`crewLeadIdOf`): a Lead in it keeps its own, and a list earlier in `indexes`
 * wins when two name the same session. A chat that is no Lead (`isLead: false`)
 * has only the subagents that report straight to it.
 */
export function crewOf(leadId: string | null | undefined, indexes: readonly ChildIndex[], isLead = true): readonly TerminalSessionSummary[] {
  if (!leadId) return NO_CHILDREN;
  const crew: TerminalSessionSummary[] = [];
  const seen = new Set<string>([leadId]);
  const parents = [leadId];
  for (let next = 0; next < parents.length; next += 1) {
    for (const index of indexes) {
      for (const child of index.get(parents[next]!) ?? NO_CHILDREN) {
        // A sleeping CLI is listed by its saved copy's id; what it started names its own.
        const rawId = savedTerminalAddress(child.id)?.sessionId ?? child.id;
        if (seen.has(child.id) || seen.has(rawId) || (!isLead && child.spawnKind !== "subagent")) continue;
        seen.add(child.id).add(rawId);
        crew.push(child);
        if (isLead && !isEffectiveLeadSession(child)) parents.push(rawId);
      }
    }
  }
  return crew.length > 0 ? crew : NO_CHILDREN;
}

const NOOP_SUBSCRIBE = () => () => undefined;
const ALWAYS_TRUE = () => true;
const ALWAYS_FALSE = () => false;
const ALWAYS_NULL = () => null;

const NO_CHILDREN: readonly TerminalSessionSummary[] = [];
const NO_LANES: readonly LaneSummary[] = [];
const childrenBySessions = new WeakMap<readonly TerminalSessionSummary[], ChildIndex>();
const childrenBySlices = new WeakMap<object, ChildIndex>();

/**
 * The active tab's effective project binding and state key (`null` when `enabled` is false).
 * Subscribes only to project binding/root/name — never to `sessionsCacheByProject` or `lanes`.
 */
export function useActiveTabBinding(
  enabled = true,
  fallbackRootPath?: string | null,
): { binding: OpenProjectBinding | null; stateKey: string | null } {
  const tab = useAppStore(useShallow((state) => {
    if (!enabled) {
      return {
        binding: null as OpenProjectBinding | null,
        projectRoot: null as string | null,
        projectName: null as string | null,
        stateKey: null as string | null,
      };
    }
    const key = projectStateKeyForBinding(state.projectBinding, state.project?.rootPath ?? fallbackRootPath ?? null);
    return {
      binding: state.projectBinding,
      projectRoot: state.project?.rootPath ?? null,
      projectName: state.project?.displayName ?? null,
      stateKey: key || null,
    };
  }));
  const binding = useMemo<OpenProjectBinding | null>(() => {
    if (!enabled) return null;
    if (tab.binding) return tab.binding;
    if (tab.projectRoot) {
      return localProjectBindingForRoot(tab.projectRoot, tab.projectName || tab.projectRoot);
    }
    return null;
  }, [enabled, tab.binding, tab.projectName, tab.projectRoot]);
  return useMemo(() => ({ binding, stateKey: tab.stateKey }), [binding, tab.stateKey]);
}

/**
 * The active tab's bound machine as a `LeadCrossMachineSlice`, only when `enabled`
 * (viewing a remote/Cloud Lead whose machine is NOT the active tab's bound machine).
 * `crossMachineLanesByMachineId` excludes the active tab's bound machine, so without
 * this slice any managed children living on the bound machine vanish from Managing.
 */
export function useActiveTabBoundMachineSlice(enabled: boolean): LeadCrossMachineSlice | null {
  const { binding } = useActiveTabBinding(enabled);
  const { lanes, sessions } = useAppStore(useShallow((state) => {
    if (!enabled) {
      return {
        lanes: NO_LANES,
        sessions: null as readonly TerminalSessionSummary[] | null,
      };
    }
    const key = projectStateKeyForBinding(state.projectBinding, state.project?.rootPath ?? null);
    return {
      lanes: state.lanes,
      sessions: key ? state.sessionsCacheByProject[key] ?? null : null,
    };
  }));
  const machineName = useMachineLabelForBinding(binding);
  const remoteTargetId = enabled && binding?.kind === "remote" ? binding.targetId : null;
  const syncedOnline = useSyncExternalStore(
    remoteTargetId ? subscribeCloudConnectionOnline : NOOP_SUBSCRIBE,
    remoteTargetId ? () => machineOnline(remoteTargetId) : ALWAYS_TRUE,
    remoteTargetId ? () => machineOnline(remoteTargetId) : ALWAYS_TRUE,
  );
  const syncedGone = useSyncExternalStore(
    remoteTargetId ? subscribeCloudConnectionOnline : NOOP_SUBSCRIBE,
    remoteTargetId && binding ? () => cloudComputerGone(binding) : ALWAYS_FALSE,
    remoteTargetId && binding ? () => cloudComputerGone(binding) : ALWAYS_FALSE,
  );
  const cloudComputers = useSyncExternalStore(
    remoteTargetId ? subscribeAdeCloudLaneComputers : NOOP_SUBSCRIBE,
    remoteTargetId ? adeCloudLaneComputersNow : ALWAYS_NULL,
    ALWAYS_NULL,
  );
  return useMemo<LeadCrossMachineSlice | null>(() => {
    if (!enabled || !sessions?.length) return null;
    const isRemote = binding?.kind === "remote";
    const gone = isRemote ? (syncedGone || cloudComputerGone(binding)) : false;
    const online = isRemote
      ? (!gone && !isSavedChatsMachineId(binding.targetId) && syncedOnline)
      : true;
    return {
      machineId: machineIdForBinding(binding),
      machineName,
      binding,
      online,
      computerGone: gone,
      lanes,
      sessions,
    };
  }, [binding, cloudComputers, enabled, lanes, machineName, sessions, syncedGone, syncedOnline]);
}

const NO_INDEX: ChildIndex = new Map();

/** {@link managedChildrenByParent} of one session list, cached per list reference. */
export function childIndexOfSessions(sessions: readonly TerminalSessionSummary[] | null | undefined): ChildIndex {
  if (!sessions?.length) return NO_INDEX;
  let index = childrenBySessions.get(sessions);
  if (!index) childrenBySessions.set(sessions, index = managedChildrenByParent(sessions));
  return index;
}

/** The same over the other machines' lists. Every open chat asks, so each store update is indexed once. */
export function childIndexOfMachines(slices: Readonly<Record<string, Pick<LeadCrossMachineSlice, "sessions">>>): ChildIndex {
  let index = childrenBySlices.get(slices);
  if (!index) childrenBySlices.set(slices, index = managedChildrenByParent(Object.values(slices).flatMap((slice) => slice.sessions)));
  return index;
}

export type LeadCrewSummary = {
  isLeadRunning: boolean;
  /** Child chats at work, in any lane, and the subagents running inside the Lead's own session. One that only waits is not at work. */
  activeCrewCount: number;
  totalCrewCount: number;
  /** The child chats among the active crew. */
  activeThreads: readonly TerminalSessionSummary[];
  /** The first child chat that waits for the person and has no card in the Lead's own thread. */
  waitingThread: TerminalSessionSummary | null;
  /** How many such child chats there are. */
  waitingThreadCount: number;
  needsYou: boolean;
  /** Something failed and nobody works on: a crew at work outranks an old failure. */
  hasFailed: boolean;
  /** At rest with nothing left to do. */
  isDone: boolean;
  /** It, or a child of it, is parked on a scheduled wake or only watches a pull request or a monitor. */
  isWaiting: boolean;
  /** What it waits for then, in words; null when there is nothing to name. */
  waitsFor: string | null;
};

/** What a chat that needs the person asks, in its agent's own words. */
export function askWordsOf(session: Pick<TerminalSessionSummary, "attentionMessage" | "signInNeeded">): string {
  return session.attentionMessage?.replace(/\s+/g, " ").trim() || (session.signInNeeded ? "Sign in needed" : "Open to answer");
}

/**
 * One reading of a Lead and its crew for every place that shows it. What it
 * says is ranked: needs you, then at work, then failed. `live` is what an open
 * chat pane knows before the session list does.
 */
export function summarizeLeadCrew(
  lead: TerminalSessionSummary | null,
  children: readonly TerminalSessionSummary[],
  nowMs: number,
  live: {
    isTurnRunning?: boolean;
    needsInput?: boolean;
    nativeSubagentCount?: number;
    /** The child chats whose card the Lead's own thread shows. */
    shownCardIds?: ReadonlySet<string>;
  } = {},
): LeadCrewSummary {
  const leadInput = lead ? canonicalInputFromSummary(lead, nowMs) : null;
  const leadState = leadInput ? sessionCanonicalUiState(leadInput) : null;
  const phase = leadState?.phase ?? null;
  // The canonical phase calls a watch on a pull request or a monitor `running` too.
  const watching = leadState?.liveness === "pr_watch" || leadState?.liveness === "monitoring";
  const isLeadRunning = live.isTurnRunning
    ?? ((phase === "running" || phase === "starting") && !watching);

  const activeThreads: TerminalSessionSummary[] = [];
  const restingThreads: TerminalSessionSummary[] = [];
  let waitingThread: TerminalSessionSummary | null = null;
  let waitingThreadCount = 0;
  let anyWaiting = false;
  let anyFailed = phase === "failed";
  for (const child of children) {
    const input = canonicalInputFromSummary(child, nowMs);
    const { phase: childPhase, liveness } = sessionCanonicalUiState(input);
    if (childPhase === "needs_you" || sessionNeedsYou(input)) {
      anyWaiting = true;
      if (live.shownCardIds?.has(child.id)) continue;
      waitingThread ??= child;
      waitingThreadCount += 1;
      continue;
    }
    if (childPhase === "failed") anyFailed = true;
    // `stale` is none: its turn or its background job has said nothing for hours.
    if ((childPhase === "running" || childPhase === "starting") && liveness !== "pr_watch" && liveness !== "monitoring") {
      activeThreads.push(child);
    } else if (subagentKeepsParentBusy(child, nowMs)) {
      restingThreads.push(child);
    }
  }

  const activeCrewCount = activeThreads.length + (live.nativeSubagentCount ?? 0);
  const atWork = isLeadRunning || activeCrewCount > 0;
  const needsYou = live.needsInput === true
    || anyWaiting
    || phase === "needs_you"
    || Boolean(leadInput && sessionNeedsYou(leadInput));
  const hasFailed = anyFailed && !needsYou && !atWork;
  const isWaiting = lead != null && !isLeadRunning
    && (watching || restingThreads.length > 0 || isSessionSnoozed(lead, nowMs) || scheduledWakeState(lead.nextWakeAt, nowMs) === "pending");
  return {
    isLeadRunning,
    activeCrewCount,
    totalCrewCount: children.length,
    activeThreads,
    waitingThread,
    waitingThreadCount,
    needsYou,
    hasFailed,
    isDone: !atWork && !needsYou && !hasFailed && !isWaiting
      && (phase === "ready" || phase === "idle" || phase === "ended"),
    isWaiting,
    waitsFor: (lead && leadWaitsForLine(lead, nowMs)) ?? crewWaitsForLine(restingThreads, nowMs)
      ?? (leadState?.liveness === "monitoring" ? "Waiting for a background job" : null),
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

/* ── "Show every step": the parts of a Lead's thread it keeps quiet about, per chat ── */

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
