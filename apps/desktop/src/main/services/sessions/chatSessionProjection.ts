import type {
  AgentChatCrossMachineHandoffRecord,
  AgentChatSessionSummary,
  ListSessionsArgs,
  SessionActiveGoal,
  TerminalSessionDetail,
  TerminalSessionSummary,
} from "../../../shared/types";
import { hiddenChatMarker, isTerminalSessionDone, isTrackedAgentCliToolType, type HiddenChatMarker } from "../../../shared/types/sessions";
import { isLeadSession } from "../../../shared/lead";
import { spawnTakeoverMark } from "../../../shared/sessionSpawnNesting";
import { parseForeignCallerSessionId } from "../../../shared/runtimeClientNames";
import { chatGoalFromSnapshot } from "../../../shared/chatGoals";
import { sanitizeResumeTargetId } from "../../utils/terminalSessionSignals";
import { getErrorMessage } from "../shared/utils";
import { chatRuntimeStatusFields } from "../../../shared/chatSessionRuntimeProjection";
import { filedInCloudLane, laneIdsListedAs, type CloudComputerLaneReader } from "../adeCloud/cloudComputerRules";
import type { SessionToolUseRecord } from "./sessionToolUseRecord";
import {
  compareSettledRecencyAsc,
  mergeSessionsByStartedAtDesc,
  pageOfMergedSessions,
  resolveSessionPageLimits,
  settledRoomFor,
} from "./sessionPagination";

type ChatProjectionServices = {
  sessionService: {
    list(args?: ListSessionsArgs): TerminalSessionSummary[];
    get(sessionId: string, options?: { rollUpFinishedSubagents: boolean }): TerminalSessionSummary | null;
    listMissingSpawnLineageSessionIds?(options?: { includeArchived?: boolean }): string[];
    listHiddenChatIds?(): string[];
    upsertSpawnLineage?(entries: ReadonlyArray<{
      sessionId: string;
      orchestrationParentSessionId?: string | null;
      spawnKind?: "subagent" | "peer" | null;
      isHidden?: boolean;
    }>): void;
  };
  ptyService?: {
    enrichSessions(sessions: TerminalSessionSummary[]): TerminalSessionSummary[];
    ensureResumeTargets?(sessionIds: string[]): Promise<void>;
    listAdditionalLiveSessionsForLane?(laneId: string): TerminalSessionSummary[];
  } | null;
  agentChatService?: {
    listSessions(
      laneId?: string,
      options?: { includeIdentity?: boolean; includeAutomation?: boolean; includeSideChats?: boolean; sessionIds?: readonly string[]; openOnly?: boolean },
    ): Promise<AgentChatSessionSummary[]>;
    getSessionSummary(sessionId: string): Promise<AgentChatSessionSummary | null>;
    /** Whose chat this is when it is never a Work row; null for a Work chat. */
    getHiddenChatMarker(sessionId: string): Promise<HiddenChatMarker | null>;
    scoutIdOfSession?(marker: HiddenChatMarker): string | null;
    listArchivedWorkingChats?(laneId: string): TerminalSessionSummary[];
    /** Each tracked agent CLI row's latest move to another machine (a chat's rides its summary). */
    getCliCrossMachineMoves?(sessionIds: readonly string[]): Map<string, AgentChatCrossMachineHandoffRecord>;
    /** Fast read-only lineage lookup for one-time lazy backfill of `session_spawn_lineage`. */
    readSpawnLineage?(sessionIds: readonly string[]): ReadonlyArray<{
      sessionId: string;
      orchestrationParentSessionId: string | null;
      spawnKind: "subagent" | "peer" | null;
      isHidden?: boolean;
    }>;
  } | null;
  /** The tools each session uses now (`sessionToolUseRecord.ts`); absent on a host without one. */
  sessionToolUse?: Pick<SessionToolUseRecord, "withToolUse"> | null;
  /** Files a cloud computer's main checkout rows in the lane it holds. */
  laneService?: CloudComputerLaneReader | null;
  logger: {
    warn(event: string, data: Record<string, unknown>): void;
  };
};

/**
 * Every row with the tools it uses now (`toolUse`): chat and CLI rows alike,
 * after their own projection. A row whose marks name other machines (a shell
 * there, or a device, screen or App Control there) also carries
 * `remoteWorkActiveMachineKeys`, the field apps older than the record read for
 * their other-machine badge.
 */
function withSessionToolUse<T extends TerminalSessionSummary>(services: ChatProjectionServices, rows: T[]): T[] {
  if (!services.sessionToolUse) return rows;
  return services.sessionToolUse.withToolUse(rows).map((row) => {
    const machineKeys = [...new Set((row.toolUse ?? []).flatMap((use) => (use.machineKey ? [use.machineKey] : [])))];
    if (!machineKeys.length) return row;
    return { ...row, remoteWorkActiveMachineKeys: machineKeys };
  });
}

function sessionNeedsResumeTargetHydration(session: TerminalSessionSummary): boolean {
  if (!session.tracked || session.status === "running") return false;
  if (sanitizeResumeTargetId(session.resumeMetadata?.targetId ?? null)) return false;
  return (
    session.toolType === "claude"
    || session.toolType === "codex"
    || session.toolType === "claude-orchestrated"
    || session.toolType === "codex-orchestrated"
  );
}

export function isChatToolType(toolType: string | null | undefined): boolean {
  if (!toolType) return false;
  const normalized = toolType.trim().toLowerCase();
  return normalized === "cursor" || normalized.endsWith("-chat");
}

const COPILOT_PLAN_MODE_ID = "https://agentclientprotocol.com/protocol/session-modes#plan";

function acpCurrentModeId(chat: AgentChatSessionSummary): string | null {
  const value = chat.acpConfigSnapshot?.currentModeId
    ?? chat.acpConfigSnapshot?.configOptions?.find((option) => option.id === "mode")?.currentValue;
  // ACP config values can also be booleans or numbers; only strings are mode ids.
  return typeof value === "string" ? value : null;
}

/**
 * Read Planning only from the provider's current structured mode. Permission
 * labels and prompt text are not evidence that a provider is in plan mode.
 */
function chatIsPlanning(chat: AgentChatSessionSummary): boolean {
  switch (chat.provider) {
    case "claude":
      return chat.interactionMode === "plan";
    case "codex":
      // Permission policy does not prove Plan. The Codex turn path stamps the
      // collaboration mode only after the app-server accepts turn/start.
      return chat.codexEffectiveCollaborationMode === "plan";
    case "cursor": {
      // A provider mode snapshot can lag the explicit session mode during a
      // transition. Only fall back to it when the host has not reported an id.
      if (chat.cursorModeIdWasCleared || chat.cursorModeId !== undefined) {
        return chat.cursorModeId === "plan";
      }
      return chat.cursorModeSnapshot?.currentModeId === "plan";
    }
    case "droid":
      // read-only is Droid's permission posture. The SDK's native Spec mode is
      // represented by the explicit interactionMode ADE sends to the SDK.
      return chat.interactionMode === "plan";
    case "opencode":
      return chat.opencodePermissionMode === "plan";
    case "qwen":
    case "kimi": {
      return acpCurrentModeId(chat) === "plan";
    }
    case "copilot":
      return acpCurrentModeId(chat) === COPILOT_PLAN_MODE_ID;
    // Grok launches with native plan mode disabled because that mode hangs
    // external hosts. Pi has no provider-native current-mode signal.
    case "grok":
    case "pi":
    default:
      return false;
  }
}

/**
 * Persisted chat rows stay "running" so they remain resumable across provider
 * restarts. If chat-state projection is unavailable, treat that storage state
 * as quiet rather than presenting a false live/green session.
 */
export function fallbackUnprojectedChatSession(
  session: TerminalSessionSummary,
): TerminalSessionSummary {
  if (!isChatToolType(session.toolType) || session.status !== "running") return session;
  return {
    ...session,
    runtimeState: session.pendingInputItemId ? "waiting-input" : "idle",
    currentTurnStartedAt: null,
    chatIdleSinceAt: session.chatIdleSinceAt ?? null,
  };
}

/** A goal still in play (not reached, cleared, or cancelled), or null. Every provider's record (`chatGoalFromSnapshot`). */
export function projectActiveGoal(chat: AgentChatSessionSummary): SessionActiveGoal | null {
  const goal = chatGoalFromSnapshot(chat);
  if (!goal || goal.status === "reached") return null;
  return { provider: chat.provider, objective: goal.objective, status: goal.status };
}

/**
 * The marker of a chat read by id alone, for when its summary could not be
 * read. When this fails too the row carries no marker, which is logged: the
 * reader then takes it for a Work chat.
 */
export async function readHiddenChatMarker(
  agentChatService: Pick<NonNullable<ChatProjectionServices["agentChatService"]>, "getHiddenChatMarker"> | null | undefined,
  sessionId: string,
  logger: ChatProjectionServices["logger"],
): Promise<HiddenChatMarker | null> {
  try {
    return await agentChatService?.getHiddenChatMarker(sessionId) ?? null;
  } catch (error) {
    logger.warn("sessions.chat_visibility_check_failed", { sessionId, uncheckedRows: 1, error: getErrorMessage(error) });
    return null;
  }
}

function cliParentId(row: TerminalSessionSummary): string | undefined {
  return row.tracked && isTrackedAgentCliToolType(row.toolType ?? null)
    ? row.orchestrationParentSessionId?.trim() || undefined
    : undefined;
}

/** CLI-only pages and additional live PTYs may have no chat summaries. Read each missing parent once. */
export async function withCliParentIdentity(
  { agentChatService, logger }: Pick<ChatProjectionServices, "agentChatService" | "logger">,
  rows: TerminalSessionSummary[],
): Promise<TerminalSessionSummary[]> {
  if (!agentChatService) return rows;
  const parents = new Map<string, ReturnType<typeof parentFields>>();
  for (const row of rows) {
    const id = cliParentId(row);
    if (!id || (row.parentIdentityKey && row.parentBotId) || parents.has(id)) continue;
    const marker = await readHiddenChatMarker(agentChatService, id, logger);
    parents.set(id, parentFields(marker, agentChatService));
  }
  if (!parents.size) return rows;
  return rows.map((row) => {
    const id = cliParentId(row);
    const fields = id ? parents.get(id) : undefined;
    return fields?.parentIdentityKey || fields?.parentBotId ? { ...row, ...fields } : row;
  });
}

function parentFields(parent: HiddenChatMarker | null, service?: ChatProjectionServices["agentChatService"]) {
  // A project CTO keeps its botless identity marker. Only its children name the registered Scout.
  const parentBotId = parent && (service?.scoutIdOfSession?.(parent) ?? parent.botId);
  return {
    ...(parent?.identityKey ? { parentIdentityKey: parent.identityKey } : {}),
    ...(parentBotId ? { parentBotId } : {}),
  };
}

/** Detail reads (including sync) distinguish a hidden shell owner from a visible CLI's spawn parent. */
export async function hiddenOwnerMarker(
  agentChatService: ChatProjectionServices["agentChatService"],
  terminal: TerminalSessionSummary,
  logger: ChatProjectionServices["logger"],
) {
  const ownerId = terminal.chatSessionId?.trim();
  const parentId = cliParentId(terminal);
  const owner = ownerId ? await readHiddenChatMarker(agentChatService, ownerId, logger) : null;
  if (!parentId) return owner;
  const parent = parentId === ownerId ? owner : await readHiddenChatMarker(agentChatService, parentId, logger);
  return { ...owner, ...parentFields(parent, agentChatService) };
}

/**
 * Project chat runtime state and spawn lineage onto its terminal row.
 * All desktop surfaces use this mapping so list, detail, and lane summaries do
 * not disagree about whether an agent is running or waiting.
 */
export function projectChatOntoSession(
  session: TerminalSessionSummary,
  chat: AgentChatSessionSummary,
  /**
   * Identity key of this chat's spawn parent, when the parent IS an
   * identity session (today: the CTO). Resolved by the caller from HOST state —
   * the same `listSessions` answer this projection is built from — because the
   * parent's identity is a fact about the parent row, and a renderer-side cache
   * of it would go stale the moment a chat is reparented or the CTO thread is
   * recreated.
   *
   * Passed in rather than read off `chat` for the same reason
   * `orchestrationParentSessionId` is: a summary describes ITSELF, and asking
   * one row to carry a claim about a different row is how the two drift.
   */
  parentIdentityKey?: string | null,
  parentBotId?: string | null,
): TerminalSessionSummary {
  const base: TerminalSessionSummary = {
    ...session,
    currentTurnStartedAt: chat.currentTurnStartedAt ?? null,
    nextWakeAt: chat.nextWakeAt,
    ...(chat.nextWakePurpose ? { nextWakePurpose: chat.nextWakePurpose } : {}),
    ...(chat.activePrWatch ? { activePrWatch: chat.activePrWatch } : {}),
    ...(chat.awaitingOwnWorkAt ? { awaitingOwnWorkAt: chat.awaitingOwnWorkAt } : {}),
    usageLimitParkedUntil: chat.usageLimitParkedUntil ?? null,
    usageLimitResume: chat.usageLimitResume ?? null,
    chatActivityMode: chatIsPlanning(chat) ? "planning" : null,
    activeBackgroundTaskCount: chat.activeBackgroundTaskCount ?? 0,
    ...(chat.turnOpenWorkCount != null ? { turnOpenWorkCount: chat.turnOpenWorkCount } : {}),
    ...(projectActiveGoal(chat) ? { activeGoal: projectActiveGoal(chat) } : {}),
    ...(chat.backgroundWork ? { backgroundWork: chat.backgroundWork } : {}),
    ...(chat.backgroundWorkSince ? { backgroundWorkSince: chat.backgroundWorkSince } : {}),
    ...(chat.runtimeProcesses?.length ? { runtimeProcesses: chat.runtimeProcesses } : {}),
    ...(chat.modelHandoffHistory?.length
      ? { modelHandoffHistory: chat.modelHandoffHistory }
      : {}),
    ...(chat.crossMachineHandoff ? { crossMachineHandoff: chat.crossMachineHandoff } : {}),
    ...(chat.crossMachineBatchApproval ? { crossMachineBatchApproval: chat.crossMachineBatchApproval } : {}),
    // Whatever the provider actually reported, and nothing more. A blank or
    // absent model must stay absent on the row: the card renders the chip only
    // when there is a real answer, so "we do not know" and "no model" have to
    // be the same value here rather than an empty string the UI has to re-test.
    ...(chat.model?.trim() ? { model: chat.model.trim() } : {}),
    ...(chat.modelId?.trim() ? { modelId: chat.modelId.trim() } : {}),
    // Null is an answer here (the chat has no level of its own); an undefined
    // one is not, and stays absent.
    ...(chat.reasoningEffort !== undefined ? { reasoningEffort: chat.reasoningEffort?.trim() || null } : {}),
    ...(chat.claudeTag !== undefined ? { claudeTag: chat.claudeTag } : {}),
    // Absent stays absent: a chat on the provider's default account has no id
    // to report, and writing an explicit null would make every row carry the
    // field so "default account" and "unknown" read the same.
    ...(chat.instanceId?.trim() ? { instanceId: chat.instanceId.trim() } : {}),
    // Same rule for the brain a preset named: absent stays absent, so a row
    // with no preset and a row whose preset could not be read are not made to
    // look alike by an explicit null.
    ...(chat.presetId?.trim() ? { presetId: chat.presetId.trim() } : {}),
    ...(chat.credentialId?.trim() ? { credentialId: chat.credentialId.trim() } : {}),
    ...(chat.orchestrationParentSessionId
      ? { orchestrationParentSessionId: chat.orchestrationParentSessionId }
      : {}),
    ...(chat.launchedBySessionId ? { launchedBySessionId: chat.launchedBySessionId } : {}),
    // Only stamped when there genuinely is an identity parent. Writing an
    // explicit `null` would make every ordinary spawned chat carry the field,
    // and "present but null" and "absent" would then have to mean the same
    // thing at every read site — one more invariant for no gain.
    // The caller's resolution wins, and the chat service's own field is the
    // fallback — either side may be the one that knows, and both read the same
    // host state, so they cannot disagree about a parent that exists.
    ...(chat.orchestrationParentSessionId && (parentIdentityKey ?? chat.parentIdentityKey)
      ? { parentIdentityKey: parentIdentityKey ?? chat.parentIdentityKey }
      : {}),
    ...(chat.orchestrationParentSessionId && (parentBotId ?? chat.parentBotId)
      ? { parentBotId: parentBotId ?? chat.parentBotId }
      : {}),
    ...hiddenChatMarker(chat),
    ...(chat.spawnKind ? { spawnKind: chat.spawnKind } : {}),
    ...spawnTakeoverMark(chat),
    ...(chat.sideChatSessionId ? { sideChatSessionId: chat.sideChatSessionId } : {}),
    ...(chat.sideChatSessionId && chat.sideChatTurnsBehind ? { sideChatTurnsBehind: chat.sideChatTurnsBehind } : {}),
    ...(chat.sideChatSessionId && chat.sideChatAnswering ? { sideChatAnswering: true } : {}),
    // Recent commands on other machines (their shells). Which of them the
    // chat uses now is a `toolUse` mark (`sessionToolUseRecord.ts`).
    ...(chat.remoteWork?.length ? { remoteWork: chat.remoteWork } : {}),
    ...(chat.steeringInput ? { steeringInput: true } : {}),
    ...(chat.asyncQuestion ? { asyncQuestion: true } : {}),
    ...(chat.promptCache ? { chatPromptCache: chat.promptCache } : {}),
    lastActivityAt: chat.lastActivityAt ?? session.lastActivityAt ?? null,
    ...(chat.cursorCloudAgentId ? { cursorCloudAgentId: chat.cursorCloudAgentId } : {}),
    ...(chat.cursorRuntime ? { cursorRuntime: chat.cursorRuntime } : {}),
  };
  // The shared mapping (`chatRuntimeStatusFields`), so the Lanes overview reads
  // a chat it only has the summary of the same way.
  const runtime = chatRuntimeStatusFields(session, chat);
  return runtime ? { ...base, ...runtime } : fallbackUnprojectedChatSession(base);
}

export function projectChatSummariesOntoSessions(
  sessions: TerminalSessionSummary[],
  allChats: AgentChatSessionSummary[],
  includeSideChats = false,
): TerminalSessionSummary[] {
  const hiddenSessionIds = new Set<string>();
  /**
   * Identity sessions, by id, so a CHILD can be told who its parent is.
   *
   * The identity rows are in `allChats` (the caller asks for the window's with
   * `includeIdentity: true`, and reads the page's others by id) and are indexed
   * here to be filtered OUT of the roster — the CTO thread is hidden from every session list. Keying their
   * identity here costs one map and makes the lineage stamp a pure function of
   * host state: no extra fetch, no renderer cache, and nothing to go stale.
   */
  const identityBySessionId = new Map<string, Pick<AgentChatSessionSummary, "identityKey" | "botId">>();
  const chatSummaryBySessionId = new Map<string, AgentChatSessionSummary>();
  for (const chat of allChats) {
    // Side chats are absent from Work but count when checking a lane's open work.
    if (chat.sideChatParentSessionId && !includeSideChats) {
      hiddenSessionIds.add(chat.sessionId);
      continue;
    }
    if (chat.identityKey) {
      hiddenSessionIds.add(chat.sessionId);
      identityBySessionId.set(chat.sessionId, chat);
    } else {
      chatSummaryBySessionId.set(chat.sessionId, chat);
    }
  }

  return sessions
    .filter((session) => !hiddenSessionIds.has(session.id))
    .map((session) => {
      if (!isChatToolType(session.toolType)) {
        const parentId = cliParentId(session);
        const parent = parentId && identityBySessionId.get(parentId);
        return parent ? { ...session, ...parentFields(parent) } : session;
      }
      const chat = chatSummaryBySessionId.get(session.id);
      if (!chat) return fallbackUnprojectedChatSession(session);
      const parent = chat.orchestrationParentSessionId
        ? identityBySessionId.get(chat.orchestrationParentSessionId)
        : undefined;
      return projectChatOntoSession(session, chat, parent?.identityKey ?? null, parent?.botId);
    });
}

/**
 * The chat rows a list must still hide when its chat summary read failed: the
 * CTO thread (it has its own page) and side chats (each lives inside its main
 * chat). Each row is checked by id. A row whose own check also fails stays
 * listed, as it did before, and the failures are logged once.
 */
export async function chatRowsHiddenAfterFailedRead(
  agentChatService: Pick<NonNullable<ChatProjectionServices["agentChatService"]>, "getHiddenChatMarker">,
  sessions: readonly TerminalSessionSummary[],
  logger: ChatProjectionServices["logger"],
): Promise<Set<string>> {
  const hidden = new Set<string>();
  let unchecked = 0;
  let firstError: string | null = null;
  for (const session of sessions) {
    if (!isChatToolType(session.toolType)) continue;
    try {
      if (await agentChatService.getHiddenChatMarker(session.id)) hidden.add(session.id);
    } catch (error) {
      unchecked += 1;
      firstError ??= getErrorMessage(error);
    }
  }
  if (unchecked) logger.warn("sessions.chat_visibility_check_failed", { uncheckedRows: unchecked, error: firstError });
  return hidden;
}

const MAX_SUBAGENT_PARENT_RESCUE_DEPTH = 8;
const MAX_SUBAGENT_PARENT_RESCUE_COUNT = 64;

/**
 * Keep a paged roster self-consistent for same-lane subagent nesting.
 *
 * When a `limit` or `settledLimit` page includes subagents whose same-lane
 * parent chat fell past the cutoff, Work's sidebar cannot nest them and
 * scatters every child as a standalone row. Pull those missing ancestors into
 * the page (single PK lookup per unique missing parent, one batched chat
 * summary read) and trim evictable leaf rows so `settledLimit` and `limit`
 * stay strictly bounded (older clients treat `settled > settledLimit` as a
 * legacy brain).
 */
export async function rescueTruncatedSubagentParents(
  services: Pick<ChatProjectionServices, "sessionService" | "ptyService" | "agentChatService">,
  args: ListSessionsArgs,
  laneId: string,
  sessions: TerminalSessionSummary[],
  allChats: AgentChatSessionSummary[],
): Promise<{ sessions: TerminalSessionSummary[]; allChats: AgentChatSessionSummary[] }> {
  if (
    args.openOnly
    || args.status
    || args.chatSessionId?.trim()
    || args.settledOnly
    || (args.workPage && args.workPage.rescueParents !== true)
    || Boolean(args.settledBefore)
    || sessions.length === 0
  ) {
    return { sessions, allChats };
  }
  const agentChatService = services.agentChatService;
  if (!agentChatService) return { sessions, allChats };

  const { effectiveLimit, effectiveSettledLimit } = resolveSessionPageLimits(args);
  const allowedToolTypes = Array.isArray(args.toolTypes) && args.toolTypes.length > 0
    ? new Set(args.toolTypes.map((toolType) => toolType.trim()).filter(Boolean))
    : null;

  const sessionById = new Map<string, TerminalSessionSummary>();
  for (const session of sessions) sessionById.set(session.id, session);
  const chatById = new Map<string, AgentChatSessionSummary>();
  for (const chat of allChats) chatById.set(chat.sessionId, chat);
  const visitedParentIds = new Set<string>();

  const enqueueIfMissingParent = (
    target: Map<string, Set<string> | null>,
    spawnKind: string | null | undefined,
    rawParentId: string | null | undefined,
    childLaneId: string,
  ) => {
    if (spawnKind !== "subagent") return;
    const parentId = rawParentId?.trim() ?? "";
    if (!parentId || sessionById.has(parentId) || visitedParentIds.has(parentId)) return;
    if (parseForeignCallerSessionId(parentId)) return;
    const existing = target.get(parentId);
    if (existing === null) return;
    if (existing) existing.add(childLaneId);
    else target.set(parentId, new Set([childLaneId]));
  };

  const enqueueAttachedChatParent = (
    target: Map<string, Set<string> | null>,
    session: TerminalSessionSummary,
  ) => {
    if (isChatToolType(session.toolType) || isTerminalSessionDone(session)) return;
    const chatParentId = session.chatSessionId?.trim() ?? "";
    if (!chatParentId || sessionById.has(chatParentId) || visitedParentIds.has(chatParentId)) return;
    if (parseForeignCallerSessionId(chatParentId)) return;
    // Attached shells nest under their chat across lanes regardless of Lead status;
    // setting `null` also relaxes any lane constraint added earlier by a subagent edge.
    target.set(chatParentId, null);
  };

  let frontier = new Map<string, Set<string> | null>();
  for (const session of sessions) {
    const chat = chatById.get(session.id);
    enqueueIfMissingParent(
      frontier,
      chat?.spawnKind ?? session.spawnKind,
      chat?.orchestrationParentSessionId ?? session.orchestrationParentSessionId,
      session.laneId,
    );
    enqueueAttachedChatParent(frontier, session);
  }
  if (frontier.size === 0) return { sessions, allChats };

  const unsettledCount = sessions.reduce((count, row) => count + (row.settledAt ? 0 : 1), 0);
  const maxSettledRescues = effectiveSettledLimit !== null
    ? settledRoomFor(effectiveSettledLimit, effectiveLimit, unsettledCount)
    : effectiveLimit !== null
      ? Math.max(0, effectiveLimit - unsettledCount)
      : null;
  const maxRescueCount = args.workPage || effectiveLimit === null
    ? MAX_SUBAGENT_PARENT_RESCUE_COUNT
    : Math.min(MAX_SUBAGENT_PARENT_RESCUE_COUNT, Math.max(1, effectiveLimit));

  const rescuedVisible: TerminalSessionSummary[] = [];
  const rescuedIds = new Set<string>();
  let rescuedSettledCount = 0;

  for (let depth = 0; depth < MAX_SUBAGENT_PARENT_RESCUE_DEPTH && frontier.size > 0; depth += 1) {
    const rawCandidates: TerminalSessionSummary[] = [];
    for (const [parentId, expectedLaneIds] of frontier) {
      if (visitedParentIds.has(parentId) || sessionById.has(parentId)) continue;
      if (rescuedVisible.length + rawCandidates.length >= maxRescueCount) break;
      const persisted = services.sessionService.get(parentId, {
        rollUpFinishedSubagents: args.excludeSettledSubagents === true && args.rollUpFinishedSubagents === true && !laneId,
      });
      if (!persisted) {
        visitedParentIds.add(parentId);
        continue;
      }
      if (expectedLaneIds !== null && !expectedLaneIds.has(persisted.laneId) && !isLeadSession(persisted)) continue;
      visitedParentIds.add(parentId);
      if (laneId && persisted.laneId !== laneId) continue;
      if (!isChatToolType(persisted.toolType)) continue;
      // Archived parents never render as active sidebar cards, so rescuing one
      // would only evict a visible row and leave its subagents unnested.
      if (persisted.archivedAt) continue;
      if (allowedToolTypes && (!persisted.toolType || !allowedToolTypes.has(persisted.toolType))) continue;
      if (!args.workPage && persisted.settledAt && maxSettledRescues !== null && rescuedSettledCount >= maxSettledRescues) continue;
      if (await agentChatService.getHiddenChatMarker(parentId)) continue;
      rawCandidates.push(persisted);
      if (persisted.settledAt) rescuedSettledCount += 1;
    }
    if (rawCandidates.length === 0) break;

    const enrichedCandidates = services.ptyService
      ? services.ptyService.enrichSessions(rawCandidates)
      : rawCandidates;
    const candidateIds = enrichedCandidates.map((row) => row.id);
    const candidateChats = await agentChatService.listSessions(laneId || undefined, {
      includeIdentity: true,
      includeAutomation: true,
      includeSideChats: true,
      sessionIds: candidateIds,
    });
    const candidateChatById = new Map<string, AgentChatSessionSummary>();
    for (const chat of candidateChats) candidateChatById.set(chat.sessionId, chat);
    for (const id of candidateIds) {
      if (candidateChatById.has(id)) continue;
      const summary = await agentChatService.getSessionSummary(id);
      if (summary) candidateChatById.set(summary.sessionId, summary);
    }

    const nextFrontier = new Map<string, Set<string> | null>();
    for (const row of enrichedCandidates) {
      const chat = candidateChatById.get(row.id);
      if (chat && !chatById.has(chat.sessionId)) {
        chatById.set(chat.sessionId, chat);
        allChats.push(chat);
      }
      if (chat?.identityKey || chat?.sideChatParentSessionId) {
        if (row.settledAt) rescuedSettledCount = Math.max(0, rescuedSettledCount - 1);
        continue;
      }
      const rescuedRow: TerminalSessionSummary = { ...row, rescuedSubagentParent: true };
      sessionById.set(row.id, rescuedRow);
      rescuedVisible.push(rescuedRow);
      rescuedIds.add(row.id);
      enqueueIfMissingParent(
        nextFrontier,
        chat?.spawnKind ?? row.spawnKind,
        chat?.orchestrationParentSessionId ?? row.orchestrationParentSessionId,
        row.laneId,
      );
    }
    frontier = nextFrontier;
  }

  if (rescuedVisible.length === 0) return { sessions, allChats };

  // History cursors require the entire creation-ordered prefix, including ties.
  if (args.workPage) return { sessions: [...sessions, ...rescuedVisible], allChats };

  let nextSessions = [...sessions, ...rescuedVisible];
  const protectedIds = new Set<string>(rescuedIds);
  const newestChildByRescuedParent = new Map<string, TerminalSessionSummary>();
  const protectParent = (parentId: string | undefined, row: TerminalSessionSummary) => {
    if (!parentId || !sessionById.has(parentId)) return;
    protectedIds.add(parentId);
    if (rescuedIds.has(parentId)) {
      const prev = newestChildByRescuedParent.get(parentId);
      if (!prev || compareSettledRecencyAsc(prev, row) < 0) {
        newestChildByRescuedParent.set(parentId, row);
      }
    }
  };
  for (const row of nextSessions) {
    const chat = chatById.get(row.id);
    const orchestrationParentId = (chat?.orchestrationParentSessionId ?? row.orchestrationParentSessionId)?.trim();
    protectParent(orchestrationParentId, row);
    if (!isChatToolType(row.toolType) && !isTerminalSessionDone(row)) {
      const chatParentId = row.chatSessionId?.trim();
      if (chatParentId && chatParentId !== orchestrationParentId) {
        protectParent(chatParentId, row);
      }
    }
  }
  // Keep at least one child per rescued parent so trimming does not drop the
  // sole subagent whose parent was just rescued when unrelated rows can yield.
  for (const child of newestChildByRescuedParent.values()) protectedIds.add(child.id);
  const isSubagentRow = (row: TerminalSessionSummary): boolean =>
    (chatById.get(row.id)?.spawnKind ?? row.spawnKind) === "subagent";

  // Always keep unsettled working chats ahead of settled rows when trimming to
  // the total page cap; among rows of the same settled class, evict unprotected
  // non-rescued excess subagents oldest-recency first.
  const compareEvictability = (left: TerminalSessionSummary, right: TerminalSessionSummary): number => (
    (Number(Boolean(right.settledAt)) - Number(Boolean(left.settledAt)))
    || (Number(protectedIds.has(left.id)) - Number(protectedIds.has(right.id)))
    || (Number(rescuedIds.has(left.id)) - Number(rescuedIds.has(right.id)))
    || (Number(isSubagentRow(right)) - Number(isSubagentRow(left)))
    || compareSettledRecencyAsc(left, right)
  );

  const evictedSettledRows: TerminalSessionSummary[] = [];
  const evictRows = (
    rows: TerminalSessionSummary[],
    candidates: TerminalSessionSummary[],
    excess: number,
  ): TerminalSessionSummary[] => {
    if (excess <= 0 || candidates.length === 0) return rows;
    const dropped = candidates.slice(0, excess);
    for (const row of dropped) {
      if (row.settledAt) evictedSettledRows.push(row);
    }
    const dropIds = new Set(dropped.map((row) => row.id));
    return rows.filter((row) => !dropIds.has(row.id));
  };

  if (effectiveSettledLimit !== null) {
    const settledRows = nextSessions.filter((row) => Boolean(row.settledAt));
    const settledExcess = settledRows.length - effectiveSettledLimit;
    if (settledExcess > 0) {
      nextSessions = evictRows(nextSessions, [...settledRows].sort(compareEvictability), settledExcess);
    }
  }

  if (effectiveLimit !== null && nextSessions.length > effectiveLimit) {
    const totalExcess = nextSessions.length - effectiveLimit;
    nextSessions = evictRows(nextSessions, [...nextSessions].sort(compareEvictability), totalExcess);
  }

  // If rescue trimming evicted a newer settled row while preserving an older
  // protected settled row (kept only because of an active child), exclude that
  // older protected row from the page-boundary cursor too so the evicted row is
  // never skipped when loading the next page.
  if (evictedSettledRows.length > 0) {
    let newestEvicted = evictedSettledRows[0]!;
    for (let index = 1; index < evictedSettledRows.length; index += 1) {
      const candidate = evictedSettledRows[index]!;
      if (compareSettledRecencyAsc(candidate, newestEvicted) > 0) newestEvicted = candidate;
    }
    nextSessions = nextSessions.map((row) => (
      row.settledAt
      && !row.rescuedSubagentParent
      && compareSettledRecencyAsc(row, newestEvicted) < 0
        ? { ...row, rescuedSubagentParent: true }
        : row
    ));
  }

  nextSessions.sort((left, right) => Date.parse(right.startedAt) - Date.parse(left.startedAt));
  return { sessions: nextSessions, allChats };
}

/**
 * Lazily populates the local SQLite `session_spawn_lineage` index for any chat
 * rows created before the index existed. Runs in O(missing rows) once per DB
 * and becomes an indexed 0-row check on every subsequent list read.
 */
export function ensureSpawnLineageIndexed(
  services: {
    sessionService: Pick<ChatProjectionServices["sessionService"], "listMissingSpawnLineageSessionIds" | "upsertSpawnLineage">;
    agentChatService?: Pick<NonNullable<ChatProjectionServices["agentChatService"]>, "readSpawnLineage"> | null;
    logger: ChatProjectionServices["logger"];
  },
  options?: { includeArchived?: boolean },
): void {
  const listMissing = services.sessionService.listMissingSpawnLineageSessionIds;
  const upsert = services.sessionService.upsertSpawnLineage;
  const readLineage = services.agentChatService?.readSpawnLineage;
  if (!listMissing || !upsert || !readLineage) return;
  try {
    const missingIds = listMissing(options);
    if (missingIds.length === 0) return;
    const entries = readLineage(missingIds);
    if (entries.length > 0) upsert(entries);
  } catch (error) {
    services.logger.warn("sessions.spawn_lineage_backfill_failed", {
      error: getErrorMessage(error),
    });
  }
}

/**
 * A lane's rows without the chats that have a place of their own
 * (`isHiddenFromWork`) and the terminals those chats opened: none of it is the
 * lane's work. Read from the index, so it holds for a chat older than the
 * newest-500 chat list and when that list cannot be read.
 */
export function withoutHiddenChats<T extends Pick<TerminalSessionSummary, "id" | "chatSessionId">>(
  services: Parameters<typeof ensureSpawnLineageIndexed>[0] & {
    sessionService: Pick<ChatProjectionServices["sessionService"], "listHiddenChatIds">;
  },
  rows: T[],
): T[] {
  ensureSpawnLineageIndexed(services);
  const hidden = new Set(services.sessionService.listHiddenChatIds?.() ?? []);
  if (!hidden.size) return rows;
  return rows.filter((row) => !hidden.has(row.id) && !hidden.has(row.chatSessionId ?? ""));
}

export async function listSessionsWithChatProjection(
  services: ChatProjectionServices,
  args: ListSessionsArgs = {},
): Promise<TerminalSessionSummary[]> {
  return listInCloudLane(services.laneService, args, (own) => projectSessionList(services, own));
}

/** One session list as clients get it on a DAEX Cloud computer (`filedInCloudLane`); as read anywhere else. */
export async function listInCloudLane(
  laneService: CloudComputerLaneReader | null | undefined,
  args: ListSessionsArgs,
  read: (args: ListSessionsArgs) => Promise<TerminalSessionSummary[]>,
): Promise<TerminalSessionSummary[]> {
  const laneIds = args.laneId ? laneIdsListedAs(laneService, args.laneId.trim()) : [];
  if (laneIds.length < 2) return filedInCloudLane(laneService, await read(args));
  const [own, fromMainCheckout] = await Promise.all(laneIds.map((laneId) => read({ ...args, laneId })));
  const rows = mergeSessionsByStartedAtDesc(own ?? [], fromMainCheckout ?? []);
  return filedInCloudLane(laneService, pageOfMergedSessions([...rows], args));
}

async function projectSessionList(
  services: ChatProjectionServices,
  args: ListSessionsArgs,
): Promise<TerminalSessionSummary[]> {
  if (
    (args.excludeSettledSubagents === true || args.settledOnly === true || Boolean(args.settledBefore))
    && !args.laneId
    && !args.chatSessionId
  ) {
    ensureSpawnLineageIndexed(services, { includeArchived: args.includeArchived });
  }
  const filterLiveStatus = Boolean(args.openOnly && args.status);
  let listedSessions = services.sessionService.list(filterLiveStatus
    ? { ...args, status: undefined, limit: null }
    : args);
  const missingResumeTargetIds = listedSessions
    .filter(sessionNeedsResumeTargetHydration)
    .slice(0, 10)
    .map((session) => session.id);
  if (!args.openOnly && missingResumeTargetIds.length > 0 && services.ptyService?.ensureResumeTargets) {
    try {
      await services.ptyService.ensureResumeTargets(missingResumeTargetIds);
      listedSessions = services.sessionService.list(args);
    } catch (error) {
      services.logger.warn("sessions.resume_target_hydration_failed", {
        sessionIds: missingResumeTargetIds,
        err: String(error),
      });
    }
  }
  let sessions = services.ptyService
    ? services.ptyService.enrichSessions(listedSessions)
    : listedSessions;
  const laneId = typeof args.laneId === "string" ? args.laneId.trim() : "";
  let allChats: AgentChatSessionSummary[] = [];
  if (services.agentChatService) {
    try {
      // Only the chats this page lists are summarized. The list reads only the
      // newest chats (of the lane, when one is given). A page chat it did not return
      // and a spawn parent it did not return (outside the page, in another lane, or
      // older than that window) are checked by id. Only an identity row or a side
      // chat is then summarized and kept: it is hidden from the roster (and an
      // identity row indexed as a parent).
      // Any other chat outside the window keeps its unprojected row, as on main.
      const shownChatIds = sessions
        .filter((session) => isChatToolType(session.toolType))
        .map((session) => session.id);
      if (shownChatIds.length > 0) {
        allChats = await services.agentChatService.listSessions(laneId || undefined, {
          includeIdentity: true,
          includeAutomation: true,
          includeSideChats: true,
          sessionIds: shownChatIds,
          ...(args.openOnly ? { openOnly: true } : {}),
        });
      }
      const rescued = await rescueTruncatedSubagentParents(services, args, laneId, sessions, allChats);
      sessions = rescued.sessions;
      allChats = rescued.allChats;
      const shownIdsAfterRescue = sessions
        .filter((session) => isChatToolType(session.toolType))
        .map((session) => session.id);
      if (shownIdsAfterRescue.length > 0 || allChats.length > 0) {
        const summarized = new Set(allChats.map((chat) => chat.sessionId));
        const readIds = new Set<string>(shownIdsAfterRescue.filter((id) => !summarized.has(id)));
        for (const chat of allChats) {
          const parentId = chat.orchestrationParentSessionId;
          if (parentId && !summarized.has(parentId)) readIds.add(parentId);
        }
        for (const id of readIds) {
          if (!(await services.agentChatService.getHiddenChatMarker(id))) continue;
          const chat = await services.agentChatService.getSessionSummary(id);
          if (chat) allChats.push(chat);
        }
      }
    } catch (error) {
      services.logger.warn("sessions.chat_projection_failed", {
        laneId: laneId || null,
        error: getErrorMessage(error),
      });
      if (args.openOnly) throw error;
      // The read failed, so nothing above hid the CTO thread or a side chat.
      // Check those rows one by one instead of listing them as Work chats.
      const summarized = new Set(allChats.map((chat) => chat.sessionId));
      const hidden = await chatRowsHiddenAfterFailedRead(
        services.agentChatService,
        sessions.filter((session) => !summarized.has(session.id)),
        services.logger,
      );
      if (hidden.size) sessions = sessions.filter((session) => !hidden.has(session.id));
    }
  }
  const projected = projectChatSummariesOntoSessions(sessions, allChats, args.openOnly);
  const finish = async (rows: TerminalSessionSummary[]) =>
    withSessionToolUse(services, withCliCrossMachineMoves(services, await withCliParentIdentity(services, rows)));
  if (!args.openOnly) return finish(projected);
  const matches = (row: TerminalSessionSummary) =>
    (!args.status || row.status === args.status)
    && (!args.toolTypes?.length || (row.toolType != null && args.toolTypes.includes(row.toolType)))
    && (!args.chatSessionId?.trim() || row.chatSessionId === args.chatSessionId.trim());
  const live = laneId ? [
    ...(services.ptyService?.listAdditionalLiveSessionsForLane?.(laneId) ?? []),
    ...(services.agentChatService?.listArchivedWorkingChats?.(laneId) ?? []),
  ] : [];
  if (!live.length && !filterLiveStatus) return finish(projected);
  // A chat may be archived or a PTY detached while the roster is being projected.
  const liveIds = new Set(live.map((session) => session.id));
  const combined = [...projected.filter((session) => !liveIds.has(session.id)), ...live].filter(matches);
  const limit = args.limit === null ? -1 : args.limit ?? 200;
  if (limit < 0) return finish(combined);
  return finish(combined.sort((left, right) => Date.parse(right.startedAt) - Date.parse(left.startedAt)).slice(0, limit));
}

/**
 * A tracked agent CLI row carries its latest move to another machine the way
 * a chat's row does (`crossMachineHandoff`): the Work menu, the row's chip
 * and its moved-away state read it.
 */
export function withCliCrossMachineMoves(
  services: ChatProjectionServices,
  sessions: TerminalSessionSummary[],
): TerminalSessionSummary[] {
  const read = services.agentChatService?.getCliCrossMachineMoves;
  if (!read) return sessions;
  const cliIds = sessions
    .filter((session) => session.tracked && isTrackedAgentCliToolType(session.toolType ?? null))
    .map((session) => session.id);
  if (!cliIds.length) return sessions;
  let moves: Map<string, AgentChatCrossMachineHandoffRecord>;
  try {
    moves = read.call(services.agentChatService, cliIds);
  } catch (error) {
    services.logger.warn("sessions.cli_move_projection_failed", { error: getErrorMessage(error) });
    return sessions;
  }
  if (!moves.size) return sessions;
  return sessions.map((session) => {
    const record = moves.get(session.id);
    return record ? { ...session, crossMachineHandoff: record } : session;
  });
}

/**
 * One row by id. It answers for a CTO's, a scout's or a side chat too, and for
 * a terminal one of them opened, which no Work list returns: such a row carries
 * its marker (`isHiddenFromWork`), and a caller that builds a list from by-id
 * reads must leave it out.
 */
export async function getSessionWithChatProjection(
  services: ChatProjectionServices,
  sessionId: string,
): Promise<TerminalSessionDetail | null> {
  ensureSpawnLineageIndexed(services, { includeArchived: false });
  let persisted = services.sessionService.get(sessionId);
  if (!persisted) return null;
  if (sessionNeedsResumeTargetHydration(persisted) && services.ptyService?.ensureResumeTargets) {
    try {
      await services.ptyService.ensureResumeTargets([sessionId]);
      persisted = services.sessionService.get(sessionId) ?? persisted;
    } catch (error) {
      services.logger.warn("sessions.resume_target_hydration_failed", {
        sessionIds: [sessionId],
        err: String(error),
      });
    }
  }
  const session = services.ptyService?.enrichSessions([persisted])[0] ?? persisted;
  const one = (row: TerminalSessionDetail): TerminalSessionDetail =>
    filedInCloudLane(services.laneService, withSessionToolUse(services, [row]))[0] ?? row;
  if (!isChatToolType(session.toolType)) {
    return one({
      ...(withCliCrossMachineMoves(services, [session])[0] ?? session),
      ...await hiddenOwnerMarker(services.agentChatService, session, services.logger),
    });
  }
  const unprojected = async (): Promise<TerminalSessionDetail> => one({
    ...fallbackUnprojectedChatSession(session),
    ...await readHiddenChatMarker(services.agentChatService, sessionId, services.logger),
  });
  try {
    const chat = await services.agentChatService?.getSessionSummary(sessionId);
    if (!chat) return await unprojected();
    // Same fact, same source, one row at a time: the detail path has no roster
    // to index, so it asks the host for the parent directly rather than letting
    // the caller supply an answer the list path derived.
    let parent: AgentChatSessionSummary | null = null;
    if (chat.orchestrationParentSessionId && services.agentChatService) {
      parent = await services.agentChatService.getSessionSummary(
        chat.orchestrationParentSessionId,
      );
    }
    return one(projectChatOntoSession(session, chat, parent?.identityKey ?? null, parent?.botId));
  } catch (error) {
    services.logger.warn("sessions.chat_projection_failed", {
      sessionId,
      error: getErrorMessage(error),
    });
    return await unprojected();
  }
}
