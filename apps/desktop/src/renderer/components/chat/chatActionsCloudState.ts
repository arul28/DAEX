/**
 * Shared last-known state & wake-on-action coordinator for the Chat Actions drawer.
 *
 * One place answers two questions for every row (parent, agents, goal, side chat,
 * fallback chain, pop out, account, proof, sources):
 *  1. "What does this chat last know?" — merges live session state with the
 *     account's saved copy (`cloudSavedChats.ts`), the Work sidebar row, and
 *     the account-scoped cache (`cloudTranscriptDiskCache.ts`), without ever
 *     inventing live running states while the computer is asleep.
 *  2. "Can this row act right now, or does it wake the computer first?" —
 *     read-only rows never wake; mutating rows wake via `awakeSessionPin` /
 *     `ChatMachineWake`, mark their own row as waking while waiting, and run on
 *     the live pin once awake. Unwakeable rows stay visible, dimmed, with a
 *     short plain reason.
 */

import {
  createContext,
  createElement,
  useCallback,
  useContext,
  useEffect,
  useMemo,
  useRef,
  useState,
  type MutableRefObject,
  type ReactNode,
} from "react";
import { BRAND } from "../../../shared/brand";
import { parseProofCitationUrl, proofCompareBlocks } from "../../../shared/proofCitation";
import { readChatTurns } from "../../../shared/proofDrawerModel";
import { attachedShellNestParentId } from "../../../shared/sessionSpawnNesting";
import { isChatToolType } from "../../lib/sessions";
import type {
  AgentChatEventEnvelope,
  AgentChatSessionSummary,
  ComputerUseArtifactView,
  ComputerUseOwnerSnapshot,
  OpenProjectBinding,
  TerminalSessionSummary,
} from "../../../shared/types";
import { isAdeAvailable } from "../../lib/adeAvailability";
import { plainErrorText } from "../../lib/plainError";
import { noteCloudPersonStart } from "../../state/cloudAdsSent";
import {
  isSavedChatsPin,
  savedChatLocationForSession,
  savedChatSummary,
  type SavedChatLocation,
} from "../../state/cloudSavedChats";
import {
  awakeSessionPin,
  cloudComputerGone,
  cloudMachineKeyAtRest,
} from "../../state/cloudSavedChatsSync";
import {
  cachedActionsFromSessionSummary,
  cachedProofArtifactsFromSnapshot,
  peekCachedChatActions,
  updateCloudTranscriptDiskCacheActions,
  type CloudTranscriptCachedActions,
} from "../../state/cloudTranscriptDiskCache";
import { showToast } from "../app/toast/toastStore";
import { useChatRuntimeScope } from "./ChatRuntimeScope";
import { cloudWakeFailureSentence, useChatMachineWake } from "./useChatMachineWake";

/** Row keys that can wake a sleeping computer when the person acts on them. */
export type ChatActionWakeRowKey =
  | "goal"
  | "side-chat"
  | "fallback-chain"
  | "account"
  | "schedule"
  | "proof";

export type ChatActionsAvailability = {
  /** True when the chat's computer is asleep, offline, or deleted. */
  away: boolean;
  /** True when the computer is asleep or temporarily unreachable (not deleted). */
  resting: boolean;
  /** True when the computer was deleted. */
  gone: boolean;
  /** True when the computer is a DAEX Cloud Mac (Start/Starting copy). */
  isMac: boolean;
  /** True when a mutating row can wake this computer on user action. */
  canWake: boolean;
  /** True while this drawer (or the chat) is waking the computer. */
  waking: boolean;
  /** Which row initiated the current wake, so it shows "Waking…" in its own row. */
  wakingRow: ChatActionWakeRowKey | null;
  /** Short plain progress label while a row waits for wake. */
  wakingLabel: string;
  /** Short plain status reason when `away && !canWake` (for dimmed rows). */
  blockedReason: string | null;
  /** Full tooltip explaining why a dimmed row can't act right now. */
  blockedTitle: string | null;
  /**
   * Run a mutating action on an awake computer.
   * - When live: runs `action(scope.pin)` immediately.
   * - When asleep and wakeable: marks `rowKey` as waking, wakes the computer,
   *   resolves its live pin, and runs `action(livePin)`.
   * - When unwakeable: no-op.
   */
  runOnAwakeComputer: <T>(
    rowKey: ChatActionWakeRowKey,
    action: (livePin: OpenProjectBinding | null) => Promise<T> | T,
    options?: {
      onError?: (message: string) => void;
      errorTitle?: string;
    },
  ) => Promise<T | undefined>;
};

const DEFAULT_AVAILABILITY: ChatActionsAvailability = {
  away: false,
  resting: false,
  gone: false,
  isMac: false,
  canWake: false,
  waking: false,
  wakingRow: null,
  wakingLabel: "Waking…",
  blockedReason: null,
  blockedTitle: null,
  runOnAwakeComputer: async (_rowKey, action) => await action(null),
};

const ChatActionsAvailabilityContext = createContext<ChatActionsAvailability>(DEFAULT_AVAILABILITY);

/** Read the surrounding chat's Chat Actions availability & wake coordinator. */
export function useChatActionsAvailabilityContext(): ChatActionsAvailability {
  return useContext(ChatActionsAvailabilityContext);
}

/**
 * Derive Chat Actions availability and a wake-on-action runner from the
 * surrounding `ChatRuntimeScope` and `ChatMachineWakeProvider`.
 */
export function useChatActionsAvailability(): ChatActionsAvailability {
  const scope = useChatRuntimeScope();
  const machine = useChatMachineWake();
  const [wakingRow, setWakingRow] = useState<ChatActionWakeRowKey | null>(null);
  const wakingRowRef = useRef<ChatActionWakeRowKey | null>(null);
  wakingRowRef.current = wakingRow;

  const sessionIdRef = useRef(scope.sessionId);
  sessionIdRef.current = scope.sessionId;
  const pinRef = useRef(scope.pin);
  pinRef.current = scope.pin;
  const machineErrorRef = useRef(machine.error);
  machineErrorRef.current = machine.error;
  // Share one in-flight wake per session so a second action submitted during
  // wake joins the same wake instead of being silently dropped.
  const wakeInFlightRef = useRef<{
    sessionId: string | null;
    promise: Promise<{ ok: true; livePin: OpenProjectBinding | null } | { ok: false }>;
  } | null>(null);
  // Cancel any pending follow-to-live-machine subscription if the user leaves
  // the originating chat or unmounts the pane.
  const followCancelRef = useRef<(() => void) | null>(null);

  // Switching chats or coming online clears any stale row-level waking badge.
  const gone = scope.computerGone || machine.gone || cloudComputerGone(scope.pin);
  const resting = !gone && (scope.machineRests || machine.resting || !scope.online);
  const away = gone || resting;
  const signedOut = Boolean(machine.signedOutInstanceId);
  const isMac = machine.mac === true;
  const wakingLabel = isMac ? "Starting…" : "Waking…";

  useEffect(() => {
    if (!away || !scope.sessionId) setWakingRow(null);
  }, [away, scope.sessionId]);

  useEffect(() => () => {
    followCancelRef.current?.();
    followCancelRef.current = null;
  }, [scope.sessionId]);

  const hasCloudConnectApi = isAdeAvailable(window.ade?.machines?.connect);
  const hasRemoteConnectApi = isAdeAvailable(window.ade?.remoteRuntime?.connect);
  const cloudKeyAtRest = cloudMachineKeyAtRest(scope.pin) ?? (machine.resting ? (machine.cloudMachineKey ?? null) : null);
  const isCloudWakeTarget = Boolean(cloudKeyAtRest) || machine.cloud === true || isSavedChatsPin(scope.pin);
  const canWake = away
    && !gone
    && !signedOut
    && (isCloudWakeTarget
      ? hasCloudConnectApi && (machine.resting || Boolean(cloudKeyAtRest) || isSavedChatsPin(scope.pin))
      : hasRemoteConnectApi && machine.resting);

  let blockedReason: string | null = null;
  let blockedTitle: string | null = null;
  if (away && !canWake) {
    if (gone) {
      blockedReason = "Deleted";
      blockedTitle = "This computer was deleted, so this chat is read-only.";
    } else if (signedOut) {
      blockedReason = "Sign in";
      blockedTitle = `Sign in on your ${BRAND.CLOUD_NAME} computer to make changes.`;
    } else if (scope.isRemote && !scope.online) {
      blockedReason = "Offline";
      blockedTitle = "Unavailable while this computer is offline.";
    } else {
      blockedReason = "Unavailable";
      blockedTitle = "Can't wake right now.";
    }
  }

  const runOnAwakeComputer = useCallback(async <T,>(
    rowKey: ChatActionWakeRowKey,
    action: (livePin: OpenProjectBinding | null) => Promise<T> | T,
    options?: {
      onError?: (message: string) => void;
      errorTitle?: string;
    },
  ): Promise<T | undefined> => {
    const startSessionId = sessionIdRef.current;
    const currentPin = pinRef.current;
    if (!away) {
      return await action(currentPin);
    }
    if (!canWake) return undefined;

    const reportError = (message: string) => {
      if (options?.onError) options.onError(message);
      else showToast({ tone: "error", title: options?.errorTitle ?? `Couldn't ${isMac ? "start" : "wake"}`, message });
    };

    // If a wake for this same chat is already in flight, join it instead of
    // dropping the second action or starting a duplicate wake.
    const existingWake = wakeInFlightRef.current;
    if (existingWake && existingWake.sessionId === startSessionId) {
      // Ignore duplicate clicks on the same row that already started waking.
      if (wakingRowRef.current === rowKey) return undefined;
      const result = await existingWake.promise;
      if (!result.ok || sessionIdRef.current !== startSessionId) return undefined;
      try {
        return await action(result.livePin);
      } catch (error) {
        if (sessionIdRef.current === startSessionId) {
          reportError(plainErrorText(error, "Please try again."));
        }
        return undefined;
      }
    }

    setWakingRow(rowKey);
    const wakePromise = (async (): Promise<{ ok: true; livePin: OpenProjectBinding | null } | { ok: false }> => {
      try {
        let livePin: OpenProjectBinding | null = currentPin;
        const restingMachineKey = cloudMachineKeyAtRest(currentPin) ?? (machine.resting ? (machine.cloudMachineKey ?? null) : null);
        if (currentPin && restingMachineKey && startSessionId && hasCloudConnectApi) {
          await noteCloudPersonStart(null);
          livePin = await awakeSessionPin(currentPin, startSessionId);
          // Only follow the session to the newly connected machine if the
          // person is still viewing the same chat; cancel if they leave later.
          if (isSavedChatsPin(currentPin) && sessionIdRef.current === startSessionId) {
            void import("../../lib/otherMachineNavigation")
              .then(({ followSessionToMachine }) => {
                if (sessionIdRef.current !== startSessionId) return;
                followCancelRef.current?.();
                followCancelRef.current = followSessionToMachine(startSessionId, restingMachineKey);
              })
              .catch(() => undefined);
          }
        } else {
          const woke = await machine.wake({ pressed: true });
          if (!woke) {
            const message = machineErrorRef.current || cloudWakeFailureSentence(null, isMac);
            reportError(message);
            return { ok: false };
          }
          livePin = pinRef.current;
        }
        return { ok: true, livePin };
      } catch (error) {
        if (sessionIdRef.current === startSessionId) {
          const message = cloudWakeFailureSentence(error, isMac) || plainErrorText(error, "Please try again.");
          reportError(message);
        }
        return { ok: false };
      }
    })();

    const inFlightEntry = { sessionId: startSessionId, promise: wakePromise };
    wakeInFlightRef.current = inFlightEntry;
    try {
      const result = await wakePromise;
      if (!result.ok || sessionIdRef.current !== startSessionId) return undefined;
      return await action(result.livePin);
    } catch (error) {
      if (sessionIdRef.current === startSessionId) {
        reportError(plainErrorText(error, "Please try again."));
      }
      return undefined;
    } finally {
      if (wakeInFlightRef.current === inFlightEntry) wakeInFlightRef.current = null;
      setWakingRow((current) => (current === rowKey ? null : current));
    }
  }, [away, canWake, hasCloudConnectApi, isMac, machine]);

  return useMemo<ChatActionsAvailability>(() => ({
    away,
    resting,
    gone,
    isMac,
    canWake,
    waking: wakingRow !== null || machine.waking,
    wakingRow,
    wakingLabel,
    blockedReason,
    blockedTitle,
    runOnAwakeComputer,
  }), [away, blockedReason, blockedTitle, canWake, gone, isMac, machine.waking, resting, runOnAwakeComputer, wakingLabel, wakingRow]);
}

/** Provider exposing `useChatActionsAvailability()` to every section and footer row inside the drawer. */
export function ChatActionsAvailabilityProvider({
  availabilityRef,
  children,
}: {
  availabilityRef?: MutableRefObject<ChatActionsAvailability | null>;
  children: ReactNode;
}) {
  const availability = useChatActionsAvailability();
  if (availabilityRef) availabilityRef.current = availability;
  return createElement(ChatActionsAvailabilityContext.Provider, { value: availability }, children);
}

/**
 * Record live Chat Actions metadata into the account-scoped cache so it stays
 * immediately visible if the chat's computer later goes to sleep.
 */
export function useRecordChatActionsLastKnown(args: {
  sessionId: string | null;
  liveSession: AgentChatSessionSummary | null;
  liveProofSnapshot: ComputerUseOwnerSnapshot | null;
  computerAway: boolean;
}): void {
  const { sessionId, liveSession, liveProofSnapshot, computerAway } = args;
  useEffect(() => {
    if (!sessionId || !liveSession || computerAway) return;
    if (liveSession.sessionId !== sessionId) return;
    const actions = cachedActionsFromSessionSummary(liveSession, { authoritative: true });
    if (actions) updateCloudTranscriptDiskCacheActions(sessionId, actions);
  }, [
    computerAway,
    liveSession?.chatGoal,
    liveSession?.claudeGoal,
    liveSession?.codexGoal,
    liveSession?.credentialId,
    liveSession?.fallbackChain,
    liveSession?.fallbackChainState,
    liveSession?.instanceId,
    liveSession?.orchestrationParentReachable,
    liveSession?.orchestrationParentSessionId,
    liveSession?.parentBotId,
    liveSession?.parentIdentityKey,
    liveSession?.scheduledWork,
    liveSession?.scheduledWorkPaused,
    liveSession?.sessionId,
    liveSession?.sideChatSessionId,
    liveSession?.sideChatTurnsBehind,
    liveSession?.spawnKind,
    sessionId,
  ]);

  useEffect(() => {
    if (!sessionId || !liveProofSnapshot || computerAway) return;
    if (liveProofSnapshot.owner?.kind !== "chat_session" || liveProofSnapshot.owner.id !== sessionId) return;
    // Persist explicit `null` when an authoritative live snapshot has zero
    // artifacts so deleted proofs are cleared instead of reappearing on sleep.
    const proofArtifacts = cachedProofArtifactsFromSnapshot(liveProofSnapshot);
    updateCloudTranscriptDiskCacheActions(sessionId, { proofArtifacts });
  }, [computerAway, liveProofSnapshot, sessionId]);
}

/**
 * Resolve the one authoritative summary for a chat when its live session list
 * has not answered yet or its computer is asleep/unreachable.
 *
 * Order of truth:
 * 1. Live `liveSession` (enriched with cached action metadata when the live
 *    summary is a bare saved copy from `savedChatSummary`).
 * 2. Saved copy summary (`savedChatSummary(savedLocation)`).
 * 3. Synthesized summary from the Work sidebar row (`fallbackRow`) + cached
 *    actions (`peekCachedChatActions`).
 *
 * Never invents live running status (`status: "idle"`, `sideChatAnswering: false`)
 * when `computerAway` is true.
 */
export function resolveEffectiveChatSummary(args: {
  sessionId: string | null;
  liveSession: AgentChatSessionSummary | null;
  savedLocation?: SavedChatLocation | null;
  cachedActions?: CloudTranscriptCachedActions | null;
  fallbackRow?: TerminalSessionSummary | null;
  fallbackProvider?: string | null;
  laneId?: string | null;
  computerAway: boolean;
}): AgentChatSessionSummary | null {
  const { sessionId, liveSession, computerAway } = args;
  if (!sessionId) return null;
  const cached = args.cachedActions !== undefined ? args.cachedActions : peekCachedChatActions(sessionId);
  const savedLocation = args.savedLocation !== undefined ? args.savedLocation : savedChatLocationForSession(sessionId);

  let base: AgentChatSessionSummary | null = liveSession && liveSession.sessionId === sessionId ? liveSession : null;
  if (!base && savedLocation) {
    base = savedChatSummary(savedLocation);
  }
  if (!base && (args.fallbackRow || cached)) {
    const row = args.fallbackRow ?? null;
    const provider = args.fallbackProvider
      ?? (row?.toolType?.replace(/-(?:chat|cli|orchestrated)$/, "") || null)
      ?? cached?.account?.provider
      ?? "claude";
    const iso = row?.lastActivityAt ?? row?.startedAt ?? "";
    base = {
      sessionId,
      laneId: row?.laneId ?? args.laneId ?? "",
      provider,
      model: "",
      title: row?.title ?? null,
      status: "idle",
      startedAt: row?.startedAt ?? iso,
      lastActivityAt: iso,
      endedAt: row?.endedAt ?? null,
      lastOutputPreview: row?.lastOutputPreview ?? null,
      summary: row?.summary ?? null,
      nextWakeAt: row?.nextWakeAt ?? null,
      ...(row?.orchestrationParentSessionId ? { orchestrationParentSessionId: row.orchestrationParentSessionId } : {}),
      ...(row?.spawnKind === "subagent" || row?.spawnKind === "peer" ? { spawnKind: row.spawnKind } : {}),
      ...(row?.sideChatSessionId ? { sideChatSessionId: row.sideChatSessionId } : {}),
      ...(typeof row?.sideChatTurnsBehind === "number" ? { sideChatTurnsBehind: row.sideChatTurnsBehind } : {}),
    };
  }
  if (!base) return null;

  // While awake, trust live session fields directly (only fill parent/spawn if absent).
  if (!computerAway) return base;

  // While asleep/unreachable: fill any missing action fields from cached actions
  // or the sidebar row, and never claim live execution.
  const row = args.fallbackRow ?? null;
  const parentId = base.orchestrationParentSessionId
    ?? (savedLocation?.row.parentChatId && savedLocation.row.parentChatId !== sessionId ? savedLocation.row.parentChatId : null)
    ?? row?.orchestrationParentSessionId
    ?? cached?.orchestrationParentSessionId
    ?? undefined;
  const spawnKind = base.spawnKind
    ?? (savedLocation?.row.spawnKind === "subagent" || savedLocation?.row.spawnKind === "peer" ? savedLocation.row.spawnKind : undefined)
    ?? (row?.spawnKind === "subagent" || row?.spawnKind === "peer" ? row.spawnKind : undefined)
    ?? cached?.spawnKind
    ?? undefined;
  const sideChatSessionId = base.sideChatSessionId ?? row?.sideChatSessionId ?? cached?.sideChatSessionId ?? undefined;
  const sideChatTurnsBehind = base.sideChatTurnsBehind ?? row?.sideChatTurnsBehind ?? cached?.sideChatTurnsBehind ?? undefined;

  return {
    ...base,
    status: base.status === "active" ? "idle" : base.status,
    sideChatAnswering: false,
    ...(parentId ? { orchestrationParentSessionId: parentId } : {}),
    ...(base.orchestrationParentReachable === undefined && typeof cached?.orchestrationParentReachable === "boolean"
      ? { orchestrationParentReachable: cached.orchestrationParentReachable }
      : {}),
    ...(spawnKind ? { spawnKind } : {}),
    ...(base.parentIdentityKey == null && cached?.parentIdentityKey ? { parentIdentityKey: cached.parentIdentityKey } : {}),
    ...(base.parentBotId == null && cached?.parentBotId ? { parentBotId: cached.parentBotId } : {}),
    ...(base.fallbackChain === undefined && cached?.fallbackChain !== undefined ? { fallbackChain: cached.fallbackChain } : {}),
    ...(base.fallbackChainState === undefined && cached?.fallbackChainState !== undefined
      ? { fallbackChainState: cached.fallbackChainState }
      : {}),
    ...(sideChatSessionId ? { sideChatSessionId } : {}),
    ...(sideChatTurnsBehind !== undefined ? { sideChatTurnsBehind } : {}),
    ...(base.instanceId == null && cached?.instanceId ? { instanceId: cached.instanceId } : {}),
    ...(base.credentialId == null && cached?.credentialId ? { credentialId: cached.credentialId } : {}),
    ...(base.codexGoal === undefined && cached?.codexGoal !== undefined ? { codexGoal: cached.codexGoal } : {}),
    ...(base.claudeGoal === undefined && cached?.claudeGoal !== undefined ? { claudeGoal: cached.claudeGoal } : {}),
    ...(base.chatGoal === undefined && cached?.chatGoal !== undefined ? { chatGoal: cached.chatGoal } : {}),
    ...(base.scheduledWork === undefined && cached?.scheduledWork ? { scheduledWork: cached.scheduledWork } : {}),
    ...(base.scheduledWorkPaused === undefined && typeof cached?.scheduledWorkPaused === "boolean"
      ? { scheduledWorkPaused: cached.scheduledWorkPaused }
      : {}),
  };
}

/**
 * Extract lightweight proof artifact entries directly from a saved transcript's
 * `![caption](ade-proof://<id>)` citations and `proof-compare` blocks so the
 * Proof section still populates even when the computer fell asleep before a
 * live `getOwnerSnapshot` ever ran on this device.
 */
export function synthesizeProofArtifactsFromEvents(
  events: readonly AgentChatEventEnvelope[],
  sessionId: string,
): ComputerUseArtifactView[] {
  if (!events.length) return [];
  const turns = readChatTurns(events);
  const byId = new Map<string, ComputerUseArtifactView>();
  const addArtifact = (id: string, title: string | null, turnId: string, createdAt: string) => {
    if (!id || byId.has(id)) return;
    byId.set(id, {
      id,
      kind: "screenshot",
      backendStyle: "local_fallback",
      backendName: "saved-transcript",
      sourceToolName: null,
      originalType: null,
      title: title?.trim() || "Proof",
      description: null,
      uri: `ade-proof://${id}`,
      storageKind: "file",
      mimeType: "image/webp",
      metadata: { turnId, fromSavedTranscript: true },
      createdAt,
      links: [{
        id: `saved:${sessionId}:${id}`,
        artifactId: id,
        ownerKind: "chat_session",
        ownerId: sessionId,
        relation: "attached_to",
        metadata: null,
        createdAt,
      }],
      reviewState: "pending",
      workflowState: "evidence_only",
      reviewNote: null,
      availability: "available",
    });
  };
  for (const turn of turns) {
    const at = turn.endedAt ?? turn.startedAt;
    for (const match of turn.answerText.matchAll(/!\[([^\]]*)\]\(\s*<?(ade-proof:[^)\s>]+)>?[^)]*\)/gi)) {
      const id = parseProofCitationUrl(match[2]);
      if (id) addArtifact(id, match[1] ?? null, turn.turnId, at);
    }
    for (const block of proofCompareBlocks(turn.answerText)) {
      addArtifact(block.before.artifactId, block.before.label ?? "Before", turn.turnId, at);
      addArtifact(block.after.artifactId, block.after.label ?? "After", turn.turnId, at);
    }
  }
  return [...byId.values()];
}

const EMPTY_BACKEND_STATUS: ComputerUseOwnerSnapshot["backendStatus"] = {
  backends: [],
  localFallback: {
    available: false,
    detail: "Saved copy",
    supportedKinds: ["screenshot", "video_recording"],
  },
};

/**
 * Resolve the Proof drawer's snapshot: live first, then RAM cache, then
 * disk-cached proof artifacts merged with any `ade-proof://` citations in the
 * saved transcript. Never wakes the computer.
 */
export function resolveEffectiveProofSnapshot(args: {
  sessionId: string | null;
  liveSnapshot: ComputerUseOwnerSnapshot | null;
  cachedSnapshot: ComputerUseOwnerSnapshot | null;
  cachedArtifacts?: readonly ComputerUseArtifactView[] | null;
  events: readonly AgentChatEventEnvelope[];
}): ComputerUseOwnerSnapshot | null {
  if (args.liveSnapshot) return args.liveSnapshot;
  if (args.cachedSnapshot) return args.cachedSnapshot;
  const sessionId = args.sessionId?.trim();
  if (!sessionId) return null;
  const diskArtifacts = args.cachedArtifacts !== undefined
    ? args.cachedArtifacts
    : (peekCachedChatActions(sessionId)?.proofArtifacts ?? null);
  const transcriptArtifacts = synthesizeProofArtifactsFromEvents(args.events, sessionId);
  const merged = new Map<string, ComputerUseArtifactView>();
  for (const artifact of diskArtifacts ?? []) merged.set(artifact.id, artifact);
  for (const artifact of transcriptArtifacts) {
    if (!merged.has(artifact.id)) merged.set(artifact.id, artifact);
  }
  if (merged.size === 0) return null;
  const artifacts = [...merged.values()];
  return {
    owner: { kind: "chat_session", id: sessionId },
    backendStatus: EMPTY_BACKEND_STATUS,
    summary: `${artifacts.length} saved proof item${artifacts.length === 1 ? "" : "s"}`,
    activeBackend: null,
    artifacts,
    recentArtifacts: artifacts,
    activity: [],
  };
}

const NO_NESTING: ReadonlyMap<string, string> = new Map();

/**
 * Saved shells belonging to `chatSessionId` from the chat machine's saved
 * session slice (never wakes the computer).
 */
export function savedAttachedShellsForChat(
  machineSessions: readonly TerminalSessionSummary[] | null | undefined,
  chatSessionId: string | null | undefined,
): TerminalSessionSummary[] {
  const id = chatSessionId?.trim();
  if (!id || !machineSessions?.length) return [];
  return machineSessions.filter((row) => (
    !row.archivedAt
    && !isChatToolType(row.toolType ?? null)
    && attachedShellNestParentId(row, NO_NESTING) === id
  ));
}
