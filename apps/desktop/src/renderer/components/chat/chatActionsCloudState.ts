/**
 * Shared last-known state, 3-state reachability, wake-then-act coordinator,
 * and post-wake destructive re-verification for the Chat Actions drawer.
 */

import {
  createContext, createElement, useCallback, useContext, useEffect, useMemo, useRef, useState, useSyncExternalStore,
  type MutableRefObject, type ReactNode,
} from "react";
import { BRAND } from "../../../shared/brand";
import { parseProofCitationUrl, proofCompareBlocks } from "../../../shared/proofCitation";
import { readChatTurns } from "../../../shared/proofDrawerModel";
import { attachedShellNestParentId } from "../../../shared/sessionSpawnNesting";
import { isChatToolType } from "../../lib/sessions";
import type {
  AgentChatEventEnvelope, AgentChatScheduledWorkItem, AgentChatSessionSummary,
  ComputerUseArtifactView, ComputerUseOwnerSnapshot, OpenProjectBinding, TerminalSessionSummary,
} from "../../../shared/types";
import type { ChatScheduledWorkSnapshot } from "../../../shared/chatScheduledWork";
import { isAdeAvailable } from "../../lib/adeAvailability";
import { plainErrorText } from "../../lib/plainError";
import { useAccountOwnedDropEpoch } from "../../state/accountOwnedCaches";
import {
  adeCloudCloudComputersNow, adeCloudInstanceIdForMachine, adeCloudLaneComputerForMachine,
  adeCloudLaneComputersNow, subscribeAdeCloudLaneComputers,
  type AdeCloudComputerId, type AdeCloudLaneComputer,
} from "../../state/adeCloudLaneIndex";
import { noteCloudPersonStart } from "../../state/cloudAdsSent";
import {
  isSavedChatsPin, savedChatLocationForSession, savedChatSummary, type SavedChatLocation,
} from "../../state/cloudSavedChats";
import { awakeSessionPin, cloudComputerGone, cloudMachineKeyAtRest } from "../../state/cloudSavedChatsSync";
import {
  cachedActionsSummaryFields, peekCachedChatActions, recordChatActionsProof, recordChatActionsSummary,
  type ChatActionsCachedData,
} from "../../state/chatActionsCache";
import { showToast } from "../app/toast/toastStore";
import { useChatRuntimeScope } from "./ChatRuntimeScope";
import { cloudWakeFailureSentence, useChatMachineWake } from "./useChatMachineWake";

/** Exact copy shown when a destructive action finds the live item changed during sleep. */
export const CHANGED_WHILE_ASLEEP_MESSAGE = "This changed while the computer slept. Look again.";

/** The four distinct states of a chat's computer (never conflate asleep and disconnected). */
export type ChatMachineReachState = "awake" | "asleep" | "disconnected" | "deleted";

export function resolveMachineReachState(args: {
  online: boolean;
  computerGone: boolean;
  binding?: OpenProjectBinding | null;
  machineId?: string | null;
  laneId?: string | null;
  cloudComputers?: readonly AdeCloudLaneComputer[];
  bareCloudComputers?: readonly AdeCloudComputerId[];
  scoutRests?: boolean;
  /** True ONLY when cloud machine facts confirmed sleep/stop (never inferred from a synthetic saved-chat ID). */
  confirmedAsleep?: boolean;
}): ChatMachineReachState {
  if (args.computerGone) return "deleted";
  if (args.scoutRests !== undefined) return args.scoutRests ? "asleep" : "awake";
  if (args.online) return "awake";
  const targetId = args.machineId ?? (args.binding?.kind === "remote" ? args.binding.targetId : null);
  const hostname = args.binding?.kind === "remote" ? args.binding.hostname ?? null : null;
  const computers = args.cloudComputers ?? adeCloudLaneComputersNow();
  const bare = args.bareCloudComputers ?? adeCloudCloudComputersNow();
  const ref = { hostname, targetId };
  const laneState = (targetId || hostname ? adeCloudLaneComputerForMachine(ref, computers)?.state : null)
    ?? (args.laneId ? computers.find((entry) => entry.laneId === args.laneId)?.state : null)
    ?? null;
  let cloudState: string | null = laneState;
  if (!cloudState && (targetId || hostname)) {
    const instanceId = adeCloudInstanceIdForMachine(ref, { computers, cloudComputers: bare });
    if (instanceId) cloudState = bare.find((entry) => entry.instanceId === instanceId)?.facts?.state ?? null;
  }
  if (cloudState === "asleep" || cloudState === "stopped" || cloudState === "stopping") return "asleep";
  if (cloudState === "running" || cloudState === "starting") return "disconnected";
  return args.confirmedAsleep ? "asleep" : "disconnected";
}

export function awayRunningWorkLabel(state: ChatMachineReachState): "paused" | "last seen running" | "stopped" | null {
  return state === "asleep" ? "paused" : state === "disconnected" ? "last seen running" : state === "deleted" ? "stopped" : null;
}

/** True when a live schedule matches the cached item the person clicked to cancel. */
export function liveScheduleMatchesCached(
  live: AgentChatScheduledWorkItem | null | undefined,
  cached: Pick<ChatScheduledWorkSnapshot, "id" | "kind" | "nextRunAt" | "cron" | "createdAt">,
): boolean {
  return live != null
    && live.id === cached.id
    && live.status !== "cancelled"
    && live.status !== "completed"
    && live.kind === cached.kind
    && (live.nextRunAt ?? null) === (cached.nextRunAt ?? null)
    && (live.cron ?? null) === (cached.cron ?? null)
    && (live.createdAt ?? null) === (cached.createdAt ?? null);
}

export type ChatActionWakeRowKey = "goal" | "side-chat" | "fallback-chain" | "account" | "schedule" | "proof";
export type ChatActionRunContext = {
  livePin: OpenProjectBinding | null;
  woke: boolean;
  /** Re-check after every async read/verification before dispatching a mutation or updating state. */
  isCurrent: () => boolean;
};
export type ChatActionRunOptions = { itemId?: string | null; onError?: (message: string) => void; errorTitle?: string };

export type ChatActionsAvailability = {
  reachState: ChatMachineReachState;
  away: boolean;
  asleep: boolean;
  disconnected: boolean;
  gone: boolean;
  isMac: boolean;
  canWake: boolean;
  waking: boolean;
  wakingLabel: string;
  isRowWaking: (rowKey: ChatActionWakeRowKey) => boolean;
  isItemWaking: (rowKey: ChatActionWakeRowKey, itemId?: string | null) => boolean;
  isItemPending: (rowKey: ChatActionWakeRowKey, itemId?: string | null) => boolean;
  blockedReason: string | null;
  blockedTitle: string | null;
  runOnAwakeComputer: <T>(
    rowKey: ChatActionWakeRowKey,
    action: (ctx: ChatActionRunContext) => Promise<T> | T,
    options?: ChatActionRunOptions,
  ) => Promise<T | undefined>;
};

const NO_FALSE = () => false;
const NOOP_SUBSCRIBE = () => () => undefined;
const EMPTY_CLOUD_COMPUTERS: readonly AdeCloudLaneComputer[] = [];
const NO_CLOUD_COMPUTERS = () => EMPTY_CLOUD_COMPUTERS;
const DEFAULT_AVAILABILITY: ChatActionsAvailability = {
  reachState: "awake", away: false, asleep: false, disconnected: false, gone: false, isMac: false, canWake: false,
  waking: false, wakingLabel: "Waking…", isRowWaking: NO_FALSE, isItemWaking: NO_FALSE, isItemPending: NO_FALSE,
  blockedReason: null, blockedTitle: null,
  runOnAwakeComputer: async (_rowKey, action) => await action({ livePin: null, woke: false, isCurrent: () => true }),
};

const ChatActionsAvailabilityContext = createContext<ChatActionsAvailability>(DEFAULT_AVAILABILITY);
export const useChatActionsAvailabilityContext = () => useContext(ChatActionsAvailabilityContext);

type WakeOutcome = { ok: true; livePin: OpenProjectBinding | null } | { ok: false; error: string };
type PendingEntry = { rowKey: ChatActionWakeRowKey; itemKey: string; waking: boolean; promise: Promise<unknown> };
const makeItemKey = (rowKey: ChatActionWakeRowKey, itemId?: string | null) => (itemId ? `${rowKey}\0${itemId}` : rowKey);

function sameSet(a: ReadonlySet<string>, b: ReadonlySet<string>): boolean {
  if (a.size !== b.size) return false;
  for (const k of a) if (!b.has(k)) return false;
  return true;
}

export function useChatActionsAvailability(): ChatActionsAvailability {
  const scope = useChatRuntimeScope();
  const machine = useChatMachineWake();
  const accountEpoch = useAccountOwnedDropEpoch();
  const [pendingUi, setPendingUi] = useState<{ waking: ReadonlySet<string>; pending: ReadonlySet<string> }>(
    () => ({ waking: new Set(), pending: new Set() }),
  );
  const opGenRef = useRef(0);
  const pendingOpsRef = useRef<Map<string, PendingEntry>>(new Map());
  const wakeInFlightRef = useRef<{ gen: number; promise: Promise<WakeOutcome> } | null>(null);
  const followCancelRef = useRef<(() => void) | null>(null);
  const sessionIdRef = useRef(scope.sessionId);
  sessionIdRef.current = scope.sessionId;
  const pinRef = useRef(scope.pin);
  pinRef.current = scope.pin;
  const pinKey = scope.pin?.key ?? scope.binding?.key ?? null;
  const machineErrorRef = useRef(machine.error);
  machineErrorRef.current = machine.error;

  const gone = scope.computerGone || machine.gone || cloudComputerGone(scope.pin);
  const watchCloudState = scope.isRemote && !scope.online && !gone && scope.scoutRests === undefined;
  const cloudComputers = useSyncExternalStore(
    watchCloudState ? subscribeAdeCloudLaneComputers : NOOP_SUBSCRIBE,
    watchCloudState ? adeCloudLaneComputersNow : NO_CLOUD_COMPUTERS,
    watchCloudState ? adeCloudLaneComputersNow : NO_CLOUD_COMPUTERS,
  );
  const reachState = resolveMachineReachState({
    online: scope.online,
    computerGone: gone,
    binding: scope.pin ?? scope.binding,
    laneId: scope.laneId,
    cloudComputers,
    scoutRests: scope.scoutRests,
    confirmedAsleep: machine.resting && !machine.waking,
  });
  const asleep = reachState === "asleep";
  const disconnected = reachState === "disconnected";
  const away = reachState !== "awake";
  const signedOut = Boolean(machine.signedOutInstanceId);
  const isMac = machine.mac === true;
  const wakingLabel = isMac ? "Starting…" : "Waking…";

  const syncPendingUi = useCallback(() => {
    const nextWaking = new Set<string>();
    const nextPending = new Set<string>();
    for (const entry of pendingOpsRef.current.values()) {
      nextPending.add(entry.rowKey);
      nextPending.add(entry.itemKey);
      if (entry.waking) {
        nextWaking.add(entry.rowKey);
        nextWaking.add(entry.itemKey);
      }
    }
    setPendingUi((prev) => (
      sameSet(prev.waking, nextWaking) && sameSet(prev.pending, nextPending)
        ? prev
        : { waking: nextWaking, pending: nextPending }
    ));
  }, []);

  useEffect(() => () => {
    opGenRef.current += 1;
    followCancelRef.current?.();
    followCancelRef.current = null;
    wakeInFlightRef.current = null;
    if (pendingOpsRef.current.size > 0) {
      pendingOpsRef.current.clear();
      setPendingUi((prev) => (prev.waking.size === 0 && prev.pending.size === 0 ? prev : { waking: new Set(), pending: new Set() }));
    }
  }, [accountEpoch, pinKey, scope.sessionId]);

  const hasCloudConnectApi = isAdeAvailable(window.ade?.machines?.connect);
  const hasRemoteConnectApi = isAdeAvailable(window.ade?.remoteRuntime?.connect);
  const cloudKeyAtRest = cloudMachineKeyAtRest(scope.pin) ?? (machine.resting ? (machine.cloudMachineKey ?? null) : null);
  const isCloudWakeTarget = Boolean(cloudKeyAtRest) || machine.cloud === true || isSavedChatsPin(scope.pin);
  const canWake = (asleep || machine.resting) && !gone && !signedOut && (isCloudWakeTarget ? hasCloudConnectApi : hasRemoteConnectApi);

  const [blockedReason, blockedTitle]: [string | null, string | null] = !away || canWake ? [null, null]
    : gone ? ["Deleted", "This computer was deleted, so this chat is read-only."]
    : signedOut ? ["Sign in", `Sign in on your ${BRAND.CLOUD_NAME} computer to make changes.`]
    : disconnected || (scope.isRemote && !scope.online) ? ["Offline", "Unavailable while this computer is disconnected."]
    : ["Unavailable", "Can't wake right now."];

  const runOnAwakeComputer = useCallback(<T,>(
    rowKey: ChatActionWakeRowKey,
    action: (ctx: ChatActionRunContext) => Promise<T> | T,
    options?: ChatActionRunOptions,
  ): Promise<T | undefined> => {
    const startGen = opGenRef.current;
    const startSessionId = sessionIdRef.current;
    const currentPin = pinRef.current;
    const isCurrent = () => opGenRef.current === startGen;
    const itemKey = makeItemKey(rowKey, options?.itemId);
    const opKey = `${accountEpoch}\0${startSessionId ?? ""}\0${itemKey}`;

    // Always dedupe against any in-flight operation FIRST — even if the computer
    // just flipped online while a previous wake/verification is still running.
    const existingOp = pendingOpsRef.current.get(opKey);
    if (existingOp) return existingOp.promise as Promise<T | undefined>;
    if (away && !canWake) return Promise.resolve(undefined);

    const reportError = (message: string) => {
      if (!isCurrent()) return;
      if (options?.onError) options.onError(message);
      else showToast({ tone: "error", title: options?.errorTitle ?? `Couldn't ${isMac ? "start" : "wake"}`, message });
    };

    const needsWake = away;
    let wakePromise: Promise<WakeOutcome> | null = null;
    if (needsWake) {
      wakePromise = wakeInFlightRef.current?.gen === startGen ? wakeInFlightRef.current.promise : null;
      if (!wakePromise) {
        wakePromise = (async (): Promise<WakeOutcome> => {
          try {
            let livePin: OpenProjectBinding | null = currentPin;
            const restingKey = cloudMachineKeyAtRest(currentPin) ?? (machine.resting ? (machine.cloudMachineKey ?? null) : null);
            if (currentPin && restingKey && startSessionId && hasCloudConnectApi) {
              await noteCloudPersonStart(null);
              livePin = await awakeSessionPin(currentPin, startSessionId);
              if (isCurrent() && isSavedChatsPin(currentPin)) {
                void import("../../lib/otherMachineNavigation").then(({ followSessionToMachine }) => {
                  if (!isCurrent()) return;
                  followCancelRef.current?.();
                  followCancelRef.current = followSessionToMachine(startSessionId, restingKey);
                }).catch(() => undefined);
              }
            } else {
              const woke = await machine.wake({ pressed: true });
              if (!woke) return { ok: false, error: machineErrorRef.current || cloudWakeFailureSentence(null, isMac) };
              livePin = pinRef.current;
            }
            return { ok: true, livePin };
          } catch (error) {
            return { ok: false, error: cloudWakeFailureSentence(error, isMac) || plainErrorText(error, "Please try again.") };
          }
        })();
        const wakeSlot = { gen: startGen, promise: wakePromise };
        wakeInFlightRef.current = wakeSlot;
        void wakePromise.finally(() => { if (wakeInFlightRef.current === wakeSlot) wakeInFlightRef.current = null; });
      }
    }

    const entry: PendingEntry = { rowKey, itemKey, waking: needsWake, promise: Promise.resolve(undefined) };
    const opPromise = (async (): Promise<T | undefined> => {
      try {
        let livePin = currentPin;
        if (wakePromise) {
          const wakeResult = await wakePromise;
          if (!isCurrent()) return undefined;
          if (!wakeResult.ok) { reportError(wakeResult.error); return undefined; }
          livePin = wakeResult.livePin;
        }
        return await action({ livePin, woke: needsWake, isCurrent });
      } catch (error) {
        reportError(plainErrorText(error, "Please try again."));
        return undefined;
      } finally {
        if (pendingOpsRef.current.get(opKey) === entry) {
          pendingOpsRef.current.delete(opKey);
          if (isCurrent()) syncPendingUi();
        }
      }
    })();
    entry.promise = opPromise;
    pendingOpsRef.current.set(opKey, entry);
    syncPendingUi();
    return opPromise;
  }, [accountEpoch, away, canWake, hasCloudConnectApi, isMac, machine, syncPendingUi]);

  const isRowWaking = useCallback((rowKey: ChatActionWakeRowKey) => pendingUi.waking.has(rowKey), [pendingUi.waking]);
  const isItemWaking = useCallback(
    (rowKey: ChatActionWakeRowKey, itemId?: string | null) => pendingUi.waking.has(makeItemKey(rowKey, itemId)),
    [pendingUi.waking],
  );
  const isItemPending = useCallback(
    (rowKey: ChatActionWakeRowKey, itemId?: string | null) => pendingUi.pending.has(makeItemKey(rowKey, itemId)),
    [pendingUi.pending],
  );

  return useMemo<ChatActionsAvailability>(() => ({
    reachState, away, asleep, disconnected, gone, isMac, canWake,
    waking: pendingUi.waking.size > 0 || machine.waking, wakingLabel,
    isRowWaking, isItemWaking, isItemPending, blockedReason, blockedTitle, runOnAwakeComputer,
  }), [
    asleep, away, blockedReason, blockedTitle, canWake, disconnected, gone,
    isItemPending, isItemWaking, isMac, isRowWaking, machine.waking,
    pendingUi.waking.size, reachState, runOnAwakeComputer, wakingLabel,
  ]);
}

export function ChatActionsAvailabilityProvider({
  availabilityRef, children,
}: { availabilityRef?: MutableRefObject<ChatActionsAvailability | null>; children: ReactNode }) {
  const availability = useChatActionsAvailability();
  if (availabilityRef) availabilityRef.current = availability;
  return createElement(ChatActionsAvailabilityContext.Provider, { value: availability }, children);
}

/** Record live Chat Actions metadata into the dedicated actions cache for remote chats only. */
export function useRecordChatActionsLastKnown(args: {
  sessionId: string | null;
  liveSession: AgentChatSessionSummary | null;
  liveProofSnapshot: ComputerUseOwnerSnapshot | null;
  isRemote: boolean;
  computerAway: boolean;
}): void {
  const { sessionId, liveSession, liveProofSnapshot, isRemote, computerAway } = args;
  useEffect(() => {
    if (!isRemote || !sessionId || !liveSession || computerAway || liveSession.sessionId !== sessionId) return;
    recordChatActionsSummary(sessionId, liveSession);
  }, [
    computerAway, isRemote, sessionId, liveSession,
  ]);
  useEffect(() => {
    if (!isRemote || !sessionId || !liveProofSnapshot || computerAway) return;
    if (liveProofSnapshot.owner?.kind !== "chat_session" || liveProofSnapshot.owner.id !== sessionId) return;
    recordChatActionsProof(sessionId, liveProofSnapshot);
  }, [computerAway, isRemote, liveProofSnapshot, sessionId]);
}

/** Resolve the authoritative summary for a chat. Zero saved/cache lookups on awake chats. */
export function resolveEffectiveChatSummary(args: {
  sessionId: string | null;
  liveSession: AgentChatSessionSummary | null;
  savedLocation?: SavedChatLocation | null;
  cachedActions?: ChatActionsCachedData | null;
  fallbackRow?: TerminalSessionSummary | null;
  fallbackProvider?: string | null;
  laneId?: string | null;
  computerAway: boolean;
}): AgentChatSessionSummary | null {
  const { sessionId, liveSession, computerAway } = args;
  if (!sessionId) return null;
  if (!computerAway) return liveSession && liveSession.sessionId === sessionId ? liveSession : null;

  const cached = args.cachedActions !== undefined ? args.cachedActions : peekCachedChatActions(sessionId);
  const savedLocation = args.savedLocation !== undefined ? args.savedLocation : savedChatLocationForSession(sessionId);
  const row = args.fallbackRow ?? null;
  let base: AgentChatSessionSummary | null = liveSession && liveSession.sessionId === sessionId ? liveSession : null;
  if (!base && savedLocation) base = savedChatSummary(savedLocation);
  if (!base && (row || cached)) {
    const iso = row?.lastActivityAt ?? row?.startedAt ?? "";
    base = {
      sessionId, laneId: row?.laneId ?? args.laneId ?? "",
      provider: args.fallbackProvider ?? (row?.toolType?.replace(/-(?:chat|cli|orchestrated)$/, "") || null) ?? cached?.account?.provider ?? "claude",
      model: "", title: row?.title ?? null, status: "idle", startedAt: row?.startedAt ?? iso, lastActivityAt: iso,
      endedAt: row?.endedAt ?? null, lastOutputPreview: row?.lastOutputPreview ?? null,
      summary: row?.summary ?? null, nextWakeAt: row?.nextWakeAt ?? null,
    };
  }
  if (!base) return null;

  const cachedFields = cachedActionsSummaryFields(cached);
  const parentId = base.orchestrationParentSessionId
    ?? (savedLocation?.row.parentChatId && savedLocation.row.parentChatId !== sessionId ? savedLocation.row.parentChatId : null)
    ?? row?.orchestrationParentSessionId ?? cachedFields.orchestrationParentSessionId;
  const spawnKind = base.spawnKind
    ?? (savedLocation?.row.spawnKind === "subagent" || savedLocation?.row.spawnKind === "peer" ? savedLocation.row.spawnKind : undefined)
    ?? (row?.spawnKind === "subagent" || row?.spawnKind === "peer" ? row.spawnKind : undefined)
    ?? cachedFields.spawnKind;
  const sideChatSessionId = base.sideChatSessionId ?? row?.sideChatSessionId ?? cachedFields.sideChatSessionId;
  const sideChatTurnsBehind = base.sideChatTurnsBehind ?? row?.sideChatTurnsBehind ?? cachedFields.sideChatTurnsBehind;
  return {
    ...cachedFields, ...base,
    status: base.status === "active" ? "idle" : base.status,
    sideChatAnswering: false,
    ...(parentId ? { orchestrationParentSessionId: parentId } : {}),
    ...(spawnKind ? { spawnKind } : {}),
    ...(sideChatSessionId ? { sideChatSessionId } : {}),
    ...(sideChatTurnsBehind !== undefined ? { sideChatTurnsBehind } : {}),
  };
}

export const isCitationOnlyProofArtifact = (artifact: ComputerUseArtifactView) =>
  artifact.metadata?.citationOnly === true || artifact.metadata?.fromSavedTranscript === true;

/** True when a cached proof tile cannot be mutated offline (citation-only OR truncated address). */
export const isReadOnlyCachedProofArtifact = (artifact: ComputerUseArtifactView) =>
  isCitationOnlyProofArtifact(artifact) || artifact.metadata?.truncatedAddress === true;

const citedProofCacheByEvents = new WeakMap<readonly AgentChatEventEnvelope[], Map<string, ComputerUseArtifactView[]>>();

export function synthesizeProofArtifactsFromEvents(
  events: readonly AgentChatEventEnvelope[],
  sessionId: string,
): ComputerUseArtifactView[] {
  if (!events.length) return [];
  let bySession = citedProofCacheByEvents.get(events);
  const hit = bySession?.get(sessionId);
  if (hit) return hit;

  const byId = new Map<string, ComputerUseArtifactView>();
  const add = (id: string, title: string | null, turnId: string, createdAt: string) => {
    if (!id || byId.has(id)) return;
    byId.set(id, {
      id, kind: "screenshot", backendStyle: "local_fallback", backendName: "saved-transcript",
      sourceToolName: null, originalType: null, title: title?.trim() || "Proof", description: null,
      uri: `ade-proof://${id}`, storageKind: "file", mimeType: "image/webp",
      metadata: { turnId, fromSavedTranscript: true, citationOnly: true }, createdAt,
      links: [{ id: `saved:${sessionId}:${id}`, artifactId: id, ownerKind: "chat_session", ownerId: sessionId, relation: "attached_to", metadata: null, createdAt }],
      reviewState: "pending", workflowState: "evidence_only", reviewNote: null, availability: "available",
    });
  };
  for (const turn of readChatTurns(events)) {
    const at = turn.endedAt ?? turn.startedAt;
    for (const match of turn.answerText.matchAll(/!\[([^\]]*)\]\(\s*<?(ade-proof:[^)\s>]+)>?[^)]*\)/gi)) {
      const id = parseProofCitationUrl(match[2]);
      if (id) add(id, match[1] ?? null, turn.turnId, at);
    }
    for (const block of proofCompareBlocks(turn.answerText)) {
      add(block.before.artifactId, block.before.label ?? "Before", turn.turnId, at);
      add(block.after.artifactId, block.after.label ?? "After", turn.turnId, at);
    }
  }
  const result = [...byId.values()];
  if (!bySession) { bySession = new Map(); citedProofCacheByEvents.set(events, bySession); }
  bySession.set(sessionId, result);
  return result;
}

const EMPTY_BACKEND_STATUS: ComputerUseOwnerSnapshot["backendStatus"] = {
  backends: [],
  localFallback: { available: false, detail: "Saved copy", supportedKinds: ["screenshot", "video_recording"] },
};

/** Resolve the Proof drawer's snapshot. Zero cache peeks or citation scans on awake chats. */
export function resolveEffectiveProofSnapshot(args: {
  sessionId: string | null;
  liveSnapshot: ComputerUseOwnerSnapshot | null;
  cachedSnapshot: ComputerUseOwnerSnapshot | null;
  cachedArtifacts?: readonly ComputerUseArtifactView[] | null;
  events: readonly AgentChatEventEnvelope[];
  computerAway: boolean;
}): ComputerUseOwnerSnapshot | null {
  if (args.liveSnapshot) return args.liveSnapshot;
  if (args.cachedSnapshot) return args.cachedSnapshot;
  if (!args.computerAway) return null;
  const sessionId = args.sessionId?.trim();
  if (!sessionId) return null;
  const diskArtifacts = args.cachedArtifacts !== undefined
    ? args.cachedArtifacts
    : (peekCachedChatActions(sessionId)?.proofArtifacts ?? null);
  const merged = new Map<string, ComputerUseArtifactView>();
  for (const a of diskArtifacts ?? []) merged.set(a.id, a);
  for (const a of synthesizeProofArtifactsFromEvents(args.events, sessionId)) if (!merged.has(a.id)) merged.set(a.id, a);
  if (merged.size === 0) return null;
  const artifacts = [...merged.values()];
  return {
    owner: { kind: "chat_session", id: sessionId }, backendStatus: EMPTY_BACKEND_STATUS,
    summary: `${artifacts.length} saved proof item${artifacts.length === 1 ? "" : "s"}`,
    activeBackend: null, artifacts, recentArtifacts: artifacts, activity: [],
  };
}

const NO_NESTING: ReadonlyMap<string, string> = new Map();
export const EMPTY_SAVED_SHELLS: TerminalSessionSummary[] = [];

export function savedAttachedShellsForChat(
  machineSessions: readonly TerminalSessionSummary[] | null | undefined,
  chatSessionId: string | null | undefined,
  computerAway = true,
): TerminalSessionSummary[] {
  if (!computerAway) return EMPTY_SAVED_SHELLS;
  const id = chatSessionId?.trim();
  if (!id || !machineSessions?.length) return EMPTY_SAVED_SHELLS;
  const matched = machineSessions.filter((row) => (
    !row.archivedAt && !isChatToolType(row.toolType ?? null) && attachedShellNestParentId(row, NO_NESTING) === id
  ));
  return matched.length > 0 ? matched : EMPTY_SAVED_SHELLS;
}
