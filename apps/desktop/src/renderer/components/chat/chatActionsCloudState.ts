/**
 * Shared last-known state, 3-state reachability, wake-then-act coordinator,
 * and post-wake destructive re-verification for the Chat Actions drawer.
 */

import {
  createContext, createElement, useCallback, useContext, useEffect, useMemo, useRef, useState, useSyncExternalStore,
  type MutableRefObject, type ReactNode,
} from "react";
import { BRAND } from "../../../shared/brand";
import { fnv1aHashHex } from "../../../shared/workGroups";
import { CHANGED_WHILE_WAKING_MESSAGE } from "../../../shared/chatActionsGuard";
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
import { cutSavedText, type SavedChatSummary } from "../../state/chatActionsCache";
import {
  adeCloudCloudComputersNow, adeCloudInstanceIdForMachine, adeCloudLaneComputerForMachine,
  adeCloudLaneComputersNow, subscribeAdeCloudLaneComputers,
  type AdeCloudComputerId, type AdeCloudLaneComputer,
} from "../../state/adeCloudLaneIndex";
import { noteCloudPersonStart } from "../../state/cloudAdsSent";
import {
  cloudConnectionMachineKey, isSavedChatsPin, savedChatLocationForSession, savedChatSummary,
} from "../../state/cloudSavedChats";
import { savedChatsMachineKey } from "../../../shared/cloudSavedChats";
import {
  awakeSessionPin, cloudComputerGone, cloudMachineKeyAtRest, machineOnline, subscribeCloudConnectionOnline,
} from "../../state/cloudSavedChatsSync";
import { showToast } from "../app/toast/toastStore";
import { useChatRuntimeScope } from "./ChatRuntimeScope";
import { cloudWakeFailureSentence, useChatMachineWake } from "./useChatMachineWake";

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

/** Whether the live schedule is still the one on the row the person clicked. A saved row's long texts are cut, so both are compared cut. */
export function liveScheduleMatchesShown(live: AgentChatScheduledWorkItem | undefined, shown: ChatScheduledWorkSnapshot): boolean {
  return live != null
    && live.status !== "cancelled"
    && live.status !== "completed"
    && live.id === shown.id
    && live.kind === shown.kind
    && (live.nextRunAt ?? null) === (shown.nextRunAt ?? null)
    && (live.cron ?? null) === (shown.cron ?? null)
    && live.createdAt === shown.createdAt
    && cutSavedText(live.title) === cutSavedText(shown.title)
    && (shown.savedPromptHash
      ? fnv1aHashHex(live.prompt.trim()) === shown.savedPromptHash
      : live.prompt.trim() === (shown.prompt ?? "").trim());
}

/** The account key of the cloud computer behind a pin: a saved chats pin and the live pin it becomes have the same one. */
const pinMachineKey = (pin: OpenProjectBinding | null | undefined): string | null => (pin?.kind === "remote"
  ? (savedChatsMachineKey(pin.targetId) ?? cloudConnectionMachineKey(pin.targetId))?.toLowerCase() ?? null
  : null);

/** Whether two pins of one chat reach the same computer. */
export function sameChatComputer(a: OpenProjectBinding | null | undefined, b: OpenProjectBinding | null | undefined): boolean {
  if (a?.kind !== "remote" || b?.kind !== "remote") return a?.key === b?.key;
  const key = pinMachineKey(a);
  return a.targetId === b.targetId || (key != null && key === pinMachineKey(b));
}

export type ChatListGeneration = {
  /** Goes up each time the chat's computer goes away, and for another chat, account or computer. */
  generation: number;
  /** The computer was away while this chat was open: a list with no live read since is the saved one. */
  slept: boolean;
};

/**
 * The one answer to "is this list live?". Each list on the screen (the summary,
 * the proof) carries the generation of the read that produced it. A list whose
 * generation is not the current one is saved: a change on one of its items
 * reads the whole list again first.
 */
export function useChatListGeneration(sessionId: string | null, pin: OpenProjectBinding | null, away: boolean): ChatListGeneration {
  const accountEpoch = useAccountOwnedDropEpoch(pin?.kind === "remote");
  const ref = useRef<ChatListGeneration & { sessionId: string | null; accountEpoch: number; pin: OpenProjectBinding | null; away: boolean } | null>(null);
  const previous = ref.current ??= { sessionId, accountEpoch, pin, away: false, generation: 0, slept: false };
  if (previous.sessionId !== sessionId || previous.accountEpoch !== accountEpoch || previous.pin !== pin || previous.away !== away) {
    const sameChat = previous.sessionId === sessionId && previous.accountEpoch === accountEpoch;
    const changed = !sameChat || !sameChatComputer(previous.pin, pin) || (away && !previous.away);
    ref.current = {
      sessionId, accountEpoch, pin, away,
      generation: previous.generation + (changed ? 1 : 0),
      slept: away || (sameChat && previous.slept),
    };
  }
  return ref.current;
}

export type ChatActionWakeRowKey = "goal" | "side-chat" | "fallback-chain" | "account" | "schedule" | "proof" | "opencode-key";
export type ChatActionRunContext = {
  livePin: OpenProjectBinding | null;
  woke: boolean;
  /** Re-check after every async read/verification before dispatching a mutation or updating state. */
  isCurrent: () => boolean;
  /**
   * Call right before a change is sent. It throws, and so nothing changes and
   * the row shows why, when the check that allowed the change is old: the
   * computer went away after the check started, or a newer read answered
   * before it (`newest` false).
   */
  assertCheckCurrent: (newest?: boolean) => void;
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
  runOnAwakeComputer: async (_rowKey, action) => await action({
    livePin: null, woke: false, isCurrent: () => true, assertCheckCurrent: () => undefined,
  }),
};

const ChatActionsAvailabilityContext = createContext<ChatActionsAvailability>(DEFAULT_AVAILABILITY);
export const useChatActionsAvailabilityContext = () => useContext(ChatActionsAvailabilityContext);

type WakeOutcome = { ok: true; livePin: OpenProjectBinding | null } | { ok: false; error: string };
type PendingEntry = { rowKey: ChatActionWakeRowKey; itemKey: string; waking: boolean; isCurrent: () => boolean; promise: Promise<unknown> };
const makeItemKey = (rowKey: ChatActionWakeRowKey, itemId?: string | null) => (itemId ? `${rowKey}\0${itemId}` : rowKey);

const NO_KEYS: ReadonlySet<string> = new Set();
const NOTHING_PENDING: { waking: ReadonlySet<string>; pending: ReadonlySet<string> } = { waking: NO_KEYS, pending: NO_KEYS };

function sameSet(a: ReadonlySet<string>, b: ReadonlySet<string>): boolean {
  if (a.size !== b.size) return false;
  for (const k of a) if (!b.has(k)) return false;
  return true;
}

/** Sees the computer behind `pin` go away, also while the pane still shows the saved pin of that computer. */
function watchComputerGoingAway(pin: OpenProjectBinding | null): { wentAway: () => boolean; stop: () => void } {
  if (pin?.kind !== "remote") return { wentAway: NO_FALSE, stop: () => undefined };
  let online = machineOnline(pin.targetId);
  let wentAway = false;
  const stop = subscribeCloudConnectionOnline(() => {
    const now = machineOnline(pin.targetId);
    if (online && !now) wentAway = true;
    online = now;
  });
  return { wentAway: () => wentAway, stop };
}

/** `wakeGeneration`: the pane's `useChatListGeneration`. */
export function useChatActionsAvailability(wakeGeneration: number): ChatActionsAvailability {
  const scope = useChatRuntimeScope();
  const machine = useChatMachineWake();
  const accountEpoch = useAccountOwnedDropEpoch(scope.isRemote);
  const [pendingUi, setPendingUi] = useState(NOTHING_PENDING);
  const opGenRef = useRef(0);
  const wakeGenerationRef = useRef(wakeGeneration);
  wakeGenerationRef.current = wakeGeneration;
  /** Made at the first click. */
  const pendingOpsRef = useRef<Map<string, PendingEntry> | null>(null);
  const wakeInFlightRef = useRef<{ isCurrent: () => boolean; promise: Promise<WakeOutcome> } | null>(null);
  const followCancelRef = useRef<(() => void) | null>(null);
  const sessionIdRef = useRef(scope.sessionId);
  sessionIdRef.current = scope.sessionId;
  const pinRef = useRef(scope.pin);
  pinRef.current = scope.pin;
  /** The woken computer to show the chat on, once no click is still under way. */
  const followRef = useRef<{ sessionId: string; machineKey: string } | null>(null);
  const machineErrorRef = useRef(machine.error);
  machineErrorRef.current = machine.error;

  const gone = scope.computerGone || machine.gone || cloudComputerGone(scope.pin);
  const watchCloudState = scope.isRemote && !scope.online && !gone && scope.scoutRests === undefined;
  const cloudComputers = useSyncExternalStore(
    watchCloudState ? subscribeAdeCloudLaneComputers : NOOP_SUBSCRIBE,
    watchCloudState ? adeCloudLaneComputersNow : NO_CLOUD_COMPUTERS,
    watchCloudState ? adeCloudLaneComputersNow : NO_CLOUD_COMPUTERS,
  );
  const reachState = scope.online && !gone && scope.scoutRests === undefined ? "awake" : resolveMachineReachState({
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
    for (const entry of pendingOpsRef.current?.values() ?? []) {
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

  // An operation belongs to the account and the chat; `isCurrent` adds the
  // computer. The pin is not here: a saved pin that becomes the live pin of the
  // same computer is still the same operation.
  useEffect(() => () => {
    opGenRef.current += 1;
    followRef.current = null;
    followCancelRef.current?.();
    followCancelRef.current = null;
    wakeInFlightRef.current = null;
    if (pendingOpsRef.current?.size) {
      pendingOpsRef.current.clear();
      setPendingUi(NOTHING_PENDING);
    }
  }, [accountEpoch, scope.sessionId]);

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
    const isCurrent = () => opGenRef.current === startGen && sameChatComputer(currentPin, pinRef.current);
    const itemKey = makeItemKey(rowKey, options?.itemId);
    const opKey = `${accountEpoch}\0${startSessionId ?? ""}\0${itemKey}`;

    // Always dedupe against any in-flight operation FIRST — even if the computer
    // just flipped online while a previous wake/verification is still running.
    const pendingOps = pendingOpsRef.current ??= new Map();
    const existingOp = pendingOps.get(opKey);
    if (existingOp?.isCurrent()) return existingOp.promise as Promise<T | undefined>;
    if (away && !canWake) return Promise.resolve(undefined);

    const reportError = (message: string) => {
      if (!isCurrent()) return;
      if (options?.onError) options.onError(message);
      else showToast({ tone: "error", title: options?.errorTitle ?? `Couldn't ${isMac ? "start" : "wake"}`, message });
    };

    const needsWake = away;
    let wakePromise: Promise<WakeOutcome> | null = null;
    if (needsWake) {
      wakePromise = wakeInFlightRef.current?.isCurrent() ? wakeInFlightRef.current.promise : null;
      if (!wakePromise) {
        wakePromise = (async (): Promise<WakeOutcome> => {
          try {
            let livePin: OpenProjectBinding | null = currentPin;
            const restingKey = cloudMachineKeyAtRest(currentPin) ?? (machine.resting ? (machine.cloudMachineKey ?? null) : null);
            if (currentPin && restingKey && startSessionId && hasCloudConnectApi) {
              await noteCloudPersonStart(adeCloudInstanceIdForMachine({ machineKey: restingKey }), startSessionId);
              livePin = await awakeSessionPin(currentPin, startSessionId);
              if (isCurrent() && isSavedChatsPin(currentPin)) followRef.current = { sessionId: startSessionId, machineKey: restingKey };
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
        const wakeSlot = { isCurrent, promise: wakePromise };
        wakeInFlightRef.current = wakeSlot;
        void wakePromise.finally(() => { if (wakeInFlightRef.current === wakeSlot) wakeInFlightRef.current = null; });
      }
    }

    const entry: PendingEntry = { rowKey, itemKey, waking: needsWake, isCurrent, promise: Promise.resolve(undefined) };
    const opPromise = (async (): Promise<T | undefined> => {
      try {
        let livePin = currentPin;
        if (wakePromise) {
          const wakeResult = await wakePromise;
          if (!isCurrent()) return undefined;
          if (!wakeResult.ok) { reportError(wakeResult.error); return undefined; }
          livePin = wakeResult.livePin;
        }
        const checkGeneration = wakeGenerationRef.current;
        const watch = watchComputerGoingAway(livePin);
        try {
          return await action({
            livePin, woke: needsWake, isCurrent,
            assertCheckCurrent: (newest = true) => {
              if (!newest || wakeGenerationRef.current !== checkGeneration || watch.wentAway()) {
                throw new Error(CHANGED_WHILE_WAKING_MESSAGE);
              }
            },
          });
        } finally {
          watch.stop();
        }
      } catch (error) {
        reportError(plainErrorText(error, "Please try again."));
        return undefined;
      } finally {
        if (pendingOps.get(opKey) === entry) {
          pendingOps.delete(opKey);
          if (opGenRef.current === startGen) syncPendingUi();
          const follow = pendingOps.size === 0 ? followRef.current : null;
          if (follow) {
            followRef.current = null;
            void import("../../lib/otherMachineNavigation").then(({ followSessionToMachine }) => {
              if (opGenRef.current !== startGen) return;
              followCancelRef.current?.();
              followCancelRef.current = followSessionToMachine(follow.sessionId, follow.machineKey);
            }).catch(() => undefined);
          }
        }
      }
    })();
    entry.promise = opPromise;
    pendingOps.set(opKey, entry);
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
  availabilityRef, wakeGeneration, children,
}: { availabilityRef?: MutableRefObject<ChatActionsAvailability | null>; wakeGeneration: number; children: ReactNode }) {
  const availability = useChatActionsAvailability(wakeGeneration);
  if (availabilityRef) availabilityRef.current = availability;
  return createElement(ChatActionsAvailabilityContext.Provider, { value: availability }, children);
}

/**
 * The chat's summary while its shown one is saved: what this pane holds, with
 * each missing action field filled from the part this device saved. Never
 * called for an awake chat with a live summary.
 */
export function resolveSavedChatSummary(args: {
  sessionId: string | null;
  held: AgentChatSessionSummary | null;
  saved: SavedChatSummary | null;
  fallbackRow?: TerminalSessionSummary | null;
  fallbackProvider?: string | null;
  laneId?: string | null;
  away: boolean;
}): AgentChatSessionSummary | null {
  const { sessionId, saved, away } = args;
  if (!sessionId) return null;
  const location = savedChatLocationForSession(sessionId);
  const row = args.fallbackRow ?? null;
  let base = args.held?.sessionId === sessionId ? args.held : location ? savedChatSummary(location) : null;
  if (!base && (row || saved)) {
    const iso = row?.lastActivityAt ?? row?.startedAt ?? "";
    base = {
      sessionId, laneId: row?.laneId ?? args.laneId ?? "",
      provider: args.fallbackProvider ?? (row?.toolType?.replace(/-(?:chat|cli|orchestrated)$/, "") || "claude"),
      model: "", title: row?.title ?? null, status: "idle", startedAt: row?.startedAt ?? iso, lastActivityAt: iso,
      endedAt: row?.endedAt ?? null, lastOutputPreview: row?.lastOutputPreview ?? null,
      summary: row?.summary ?? null, nextWakeAt: row?.nextWakeAt ?? null,
    };
  }
  if (!base) return null;
  const parentId = location?.row.parentChatId ?? row?.orchestrationParentSessionId;
  const spawnKind = location?.row.spawnKind ?? row?.spawnKind;
  const next: AgentChatSessionSummary = {
    ...base,
    ...(away ? { sideChatAnswering: false, ...(base.status === "active" ? { status: "idle" as const } : {}) } : {}),
  };
  const fill = (fields: Partial<AgentChatSessionSummary>) => {
    for (const [key, value] of Object.entries(fields)) if (value != null) (next as Record<string, unknown>)[key] ??= value;
  };
  fill({
    ...(parentId && parentId !== sessionId ? { orchestrationParentSessionId: parentId } : {}),
    ...(spawnKind === "subagent" || spawnKind === "peer" ? { spawnKind } : {}),
    sideChatSessionId: row?.sideChatSessionId ?? undefined,
    sideChatTurnsBehind: row?.sideChatTurnsBehind ?? undefined,
  });
  if (saved) {
    // The inventory and its transcript position belong to one read. In
    // particular, never attach a saved position to an older held list.
    const { scheduledWork, scheduledWorkCoverage, scheduledWorkPaused, ...other } = saved.fields;
    fill(other);
    // Both times come from this device. Never replace a confirmed change
    // with a read another window started before the acknowledgement.
    if (next.scheduledWorkConfirmedAtMs != null && (saved.readAtMs ?? 0) <= next.scheduledWorkConfirmedAtMs) return next;
    next.scheduledWorkPaused ??= scheduledWorkPaused;
    const held = next.scheduledWorkCoverage;
    const newer = scheduledWorkCoverage && (!held || scheduledWorkCoverage.changedAt > held.changedAt
      || (scheduledWorkCoverage.changedAt === held.changedAt
        && (scheduledWorkCoverage.throughSequence ?? -1) > (held.throughSequence ?? -1)));
    if (scheduledWork && (next.scheduledWork == null || newer)) {
      let work = scheduledWork;
      if (scheduledWorkCoverage?.complete === false && next.scheduledWork?.length) {
        // A clipped read can add or update a timer, but omission says
        // nothing about the held timers. Keep their original read position.
        const present = new Set(work.map((item) => item.id));
        const retained = next.scheduledWork.filter((item) => {
          const end = scheduledWorkCoverage.endedAt[item.id];
          return !present.has(item.id) && !(typeof end === "number" && end >= Date.parse(item.createdAt));
        });
        work = [...work, ...retained.map((item) => ({
          ...item, heldPosition: item.heldPosition ?? (held && { throughSequence: held.throughSequence, changedAt: held.changedAt }),
        }))];
      }
      next.scheduledWork = work;
      next.scheduledWorkPaused = scheduledWorkPaused;
      next.scheduledWorkCoverage = scheduledWorkCoverage;
    }
  }
  return next;
}

export const isCitationOnlyProofArtifact = (artifact: ComputerUseArtifactView) =>
  artifact.metadata?.citationOnly === true || artifact.metadata?.fromSavedTranscript === true;

/** A saved tile that only shows: it came from the transcript alone, or its address was too long to save. */
export const isShowOnlyProofArtifact = (artifact: ComputerUseArtifactView) =>
  isCitationOnlyProofArtifact(artifact) || artifact.metadata?.addressLeftOut === true;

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

/** The Proof section while its list is saved: the last snapshot this window read, else the saved part and what the transcript cites. */
export function resolveSavedProofSnapshot(args: {
  sessionId: string | null;
  held: ComputerUseOwnerSnapshot | null;
  saved: readonly ComputerUseArtifactView[] | null;
  events: readonly AgentChatEventEnvelope[];
}): ComputerUseOwnerSnapshot | null {
  if (args.held || !args.sessionId) return args.held;
  const byId = new Map((args.saved ?? []).map((artifact) => [artifact.id, artifact]));
  for (const artifact of synthesizeProofArtifactsFromEvents(args.events, args.sessionId)) {
    if (!byId.has(artifact.id)) byId.set(artifact.id, artifact);
  }
  if (byId.size === 0) return null;
  const artifacts = [...byId.values()];
  return {
    owner: { kind: "chat_session", id: args.sessionId }, backendStatus: EMPTY_BACKEND_STATUS,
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
