import fs from "node:fs";
import { AdeExpectedError } from "../../../shared/expectedError";
import {
  SIDE_CHAT_MAIN_MODEL_ONLY_MESSAGE,
  SIDE_CHAT_UNSUPPORTED_MESSAGE,
  SIDE_CHAT_WAIT_FOR_TURN_MESSAGE,
  buildSideChatFirstPrompt,
  buildSideChatMainMessage,
  extractSideChatSendToMain,
  isSideChatReuse,
  providerSupportsSideChatWhileBusy,
  sideChatUnavailableReason,
} from "../../../shared/sideChat";
import type {
  AgentChatCreateArgs,
  AgentChatEndSideChatArgs,
  AgentChatEndSideChatResult,
  AgentChatEvent,
  AgentChatEventEnvelope,
  AgentChatEventMetadata,
  AgentChatProvider,
  AgentChatSendArgs,
  AgentChatSession,
  AgentChatStartSideChatArgs,
  AgentChatStartSideChatResult,
  AgentChatSteerArgs,
  AgentChatSteerResult,
  ClaudeRetainedMedia,
} from "../../../shared/types";
import {
  cursorSessionRunsInCloud,
  defaultActiveTurnDispatchMode,
  supportsActiveTurnDispatchMode,
} from "../../../shared/types/chat";
import { resolveCopilotSessionAuth } from "../ai/copilotAccountAuth";
import type { Logger } from "../logging/logger";
import { markFeatureFound } from "../onboarding/featureFound";
import type { OpenCodeLaunchPin } from "../opencode/openCodeLaunchBinding";
import { nowIso } from "../shared/utils";
import { findLastTurnUserMessage } from "./chatRerunLastTurn";
import type { ChatProviderFork, ChatProviderForkFailure, ChatProviderForkPointer } from "./chatProviderFork";
import { resolveClaudeSdkTranscriptPath } from "./claudeThinkingTranscriptRepair";
import { codexServerSupportsForkBeforeTurn } from "./codexAppServerFeatures";
import type { ChatSideChatOutcome } from "../analytics/agentTurnProductAnalytics";
import { assertNewSessionConnection } from "./sessionConnectionAdmission";
import { claudeSideChatCut } from "./sideChatClaudeCut";

// Side chats (`/side`, shared/sideChat.ts). A read-only fork of a chat, shown
// inside it. Its parent link is its own pair of fields
// (`sideChatParentSessionId` / `sideChatSessionId`), never the spawn lineage:
// a side chat is not a child that reports, wakes or nests.

type SideChatManaged = {
  session: AgentChatSession;
  laneWorktreePath: string;
  deleted: boolean;
  closed: boolean;
  recentConversationEntries: Array<{ role: "user" | "assistant"; text: string; turnId?: string }>;
  /** PDFs and images the Claude history carries; a fork carries them too. */
  claudeRetainedMedia?: ClaudeRetainedMedia;
};

type SideChatFork<TManaged> = {
  wasClosed: boolean;
  pointToFork: ChatProviderForkPointer<TManaged>;
  /** Copilot mid-turn: no fork; the side chat asks the main chat's session, on its model. */
  asksMain: boolean;
};

/** The model and the payer that an OpenCode side chat starts with. */
type OpenCodeSideChatStart = { model: string; modelId?: string; pin: OpenCodeLaunchPin };

type SideChatLineage = { sideChatParentSessionId?: string; sideChatSessionId?: string; sideChatTurnsBehind?: number };

type SideChatClaudeRuntime = {
  activeTurnId: string | null;
  forkFromSdkSessionId: string | null;
  forkResumeSessionAt?: string | null;
};

const MAIN_CHAT_CLOSED_MESSAGE = "The main chat was closed while its side chat was opening.";

/** Provider settings that keep a side chat read-only. Applied at creation and held by `updateSession`. */
export function sideChatReadOnlySettings(provider: AgentChatProvider): Partial<AgentChatCreateArgs> {
  switch (provider) {
    case "claude":
      return { claudePermissionMode: "default", interactionMode: "default" };
    case "codex":
      // `on-request`, so a read the sandbox blocks (`daex`, `gh`) is asked for;
      // DAEX answers it itself and refuses the rest (`handleCodexServerRequest`).
      return { codexApprovalPolicy: "on-request", codexSandbox: "read-only", codexConfigSource: "flags" };
    case "opencode":
      return { opencodePermissionMode: "plan" };
    case "droid":
      return { droidPermissionMode: "read-only" };
    case "copilot":
      return { copilotPermissionMode: "plan" };
    case "muse":
      return { musePermissionMode: "denyUnmatched" };
    case "pi":
      return { permissionMode: "plan" };
    case "kimi":
    case "antigravity":
      // Kimi and Antigravity plan modes refuse edits themselves; the ACP fence
      // in `presentAcpPermissionRequest` refuses leaving read-only mode.
      return { acpPermissionMode: "plan" };
    default:
      return {};
  }
}

export type SideChatServiceDeps<
  TManaged extends SideChatManaged,
  TClaudeRuntime extends SideChatClaudeRuntime,
  TPersisted extends SideChatLineage & { updatedAt?: string },
> = {
  logger: Logger;
  /** The chat when it is loaded; never loads it. */
  loadedSession: (sessionId: string) => TManaged | undefined;
  ensureManagedSession: (sessionId: string) => TManaged;
  /** Whether the session store has a row for this id. */
  sessionRowExists: (sessionId: string) => boolean;
  /** Whether a parent chat is still there to deliver to. */
  parentChatStillExists: (sessionId: string) => boolean;
  /** The chat's row is archived (the in-memory session never carries it). */
  isChatArchived: (sessionId: string) => boolean;
  /** Content-free analytics hook (`captureChatSideChatAnalytics`); keyed by the main chat. */
  onSideChatOutcome?: (event: { sessionId: string; outcome: ChatSideChatOutcome; provider: string }) => void;
  readPersistedState: (sessionId: string) => TPersisted | null;
  /** Rewrite the chat's state file; throws when the write fails. */
  writePersistedState: (sessionId: string, next: TPersisted) => void;
  persistChatState: (managed: TManaged) => void;
  emitTransientChatEnvelope: (sessionId: string, event: AgentChatEvent) => void;
  emitChatEvent: (managed: TManaged, event: AgentChatEvent) => void;
  readTranscriptEnvelopes: (managed: TManaged, options?: { includeBuffered?: boolean }) => AgentChatEventEnvelope[];
  runtimeMidTurn: (managed: TManaged) => boolean;
  activeTurnIdFor: (managed: TManaged) => string | null;
  hasLivePendingInput: (managed: TManaged) => boolean;
  /** Inherit only a choice that still matches the side chat's model. */
  openCodePinForSideChat: (parent: TManaged, modelId?: string | null) => OpenCodeLaunchPin;
  /** This computer's key in the account's connection preferences. */
  localMachineKey: () => string;
  /** The provider account the chat runs as, which its side chat keeps. */
  instanceIdOf: (managed: TManaged) => string | undefined;
  isUnattended: (managed: TManaged, actor?: AgentChatStartSideChatArgs["runtimeActor"]) => boolean;
  /**
   * The model a side chat of `parent` may use for `modelId`: one of the main
   * chat's provider's models. Throws for an unknown model or another provider.
   */
  resolveSideChatModel: (parent: TManaged, modelId: string) => Promise<{ model: string; modelId: string }>;
  /** Switch an existing side chat's model (`updateSession`, which holds the provider). */
  switchSideChatModel: (side: TManaged, modelId: string) => Promise<void>;
  /**
   * The side chat answers through the main chat's own session (Copilot's
   * quick-question side chat; `AgentChatSessionSummary.sideChatAsksMain`), so
   * it is never behind.
   */
  sideChatAsksMain: (side: TManaged) => boolean;
  createSession: (args: AgentChatCreateArgs) => Promise<AgentChatSession>;
  deleteSession: (args: { sessionId: string }) => Promise<unknown>;
  sendMessage: (args: AgentChatSendArgs, options: { routeActiveToSteer: true }) => Promise<unknown>;
  steer: (args: AgentChatSteerArgs, options: { allowPendingInput: true }) => Promise<AgentChatSteerResult>;
  assertChatRuntimeOwnedHere: (sessionId: string, action: string) => void;
  turnInFlightError: (message: string) => Error;
  unsupportedError: (message: string) => Error;
  providerFork: ChatProviderFork<TManaged>;
  claude: {
    ensureRuntime: (managed: TManaged) => TClaudeRuntime;
    /** The runtime's thread id once Claude has written it; a warm-up's is not on disk yet. */
    writtenSessionId: (runtime: TClaudeRuntime) => string | null;
    configHome: (managed: TManaged) => string | null;
    /** End the runtime's query and drop its own thread id. */
    resetQuerySession: (managed: TManaged, runtime: TClaudeRuntime) => Promise<void>;
  };
};

/** Keyed by the failure's provider union, so a new provider needs its message here. */
const SIDE_CHAT_NO_FORK_ID: Record<Extract<ChatProviderForkFailure, { kind: "no_fork_id" }>["provider"], string> = {
  codex: "Codex did not return a session for the side chat.",
  opencode: "OpenCode did not return a session for the side chat.",
  droid: "Droid did not return a session for the side chat.",
  muse: "Muse did not return a session for the side chat.",
};

export function createSideChatService<
  TManaged extends SideChatManaged,
  TClaudeRuntime extends SideChatClaudeRuntime,
  TPersisted extends SideChatLineage & { updatedAt?: string },
>(deps: SideChatServiceDeps<TManaged, TClaudeRuntime, TPersisted>) {
  const { logger } = deps;

  /** The last side-chat start per main chat (`serializeSideChatStart`). */
  const sideChatStartsInFlight = new Map<string, Promise<unknown>>();
  /** `<side>:<turn>` already delivered to the main chat. */
  const sideChatForwardedTurns = new Set<string>();
  /** Side chats whose main chat last heard "answering". */
  const sideChatsAnswering = new Set<string>();
  /** Main chat → its turns that finished while its side chat was being opened. */
  const turnsMissedWhileOpening = new Map<string, number>();

  /** A main chat's side chat is answering now (`AgentChatSessionSummary.sideChatAnswering`). */
  const sideChatAnsweringFor = (sideSessionId: string | null | undefined): boolean => {
    const id = sideSessionId?.trim();
    return Boolean(id && deps.loadedSession(id)?.session.status === "active");
  };

  /**
   * A chat's status changed. For a side chat that started or stopped
   * answering, tell its main chat, whose mark shows a spinner meanwhile. Sent
   * only on a change.
   */
  const noteSideChatStatusChange = (managed: TManaged): void => {
    const parentId = managed.session.sideChatParentSessionId?.trim();
    if (!parentId) return;
    const answering = managed.session.status === "active";
    if (sideChatsAnswering.has(managed.session.id) === answering) return;
    if (answering) sideChatsAnswering.add(managed.session.id);
    else sideChatsAnswering.delete(managed.session.id);
    deps.emitTransientChatEnvelope(parentId, { type: "session_meta_updated", sideChatAnswering: answering });
  };

  /**
   * A side chat's first message carries its role (`buildSideChatFirstPrompt`)
   * ahead of what the user typed, whichever surface sent it. The transcript
   * shows only the user's text.
   */
  const withSideChatRole = (managed: TManaged, args: AgentChatSendArgs): AgentChatSendArgs => {
    if (!managed.session.sideChatParentSessionId) return args;
    if (args.metadata?.sideChatRole === true) return args;
    const hasUserTurn = managed.recentConversationEntries.some((entry) => entry.role === "user")
      || deps.readTranscriptEnvelopes(managed, { includeBuffered: true }).some((envelope) => envelope.event.type === "user_message");
    if (hasUserTurn) return args;
    return {
      ...args,
      text: buildSideChatFirstPrompt(args.text),
      displayText: args.displayText ?? args.text,
      metadata: { ...(args.metadata ?? {}), hideFullPrompt: true, sideChatRole: true },
    };
  };

  const sideChatLineageOf = (sessionId: string): SideChatLineage | null =>
    deps.loadedSession(sessionId)?.session ?? deps.readPersistedState(sessionId) ?? null;

  /**
   * Point a main chat at its side chat, or clear it. The lineage merge in
   * `persistChatState` falls back to the file for a key the live session lacks,
   * so the file is rewritten first; otherwise an idle main chat would keep
   * showing a side chat that was ended.
   */
  const writeSideChatPointer = (parent: TManaged, sideSessionId: string | null): void => {
    if (parent.deleted) return;
    const current = deps.readPersistedState(parent.session.id);
    if (current && ((current.sideChatSessionId ?? null) !== sideSessionId || current.sideChatTurnsBehind)) {
      const next: TPersisted = { ...current, updatedAt: nowIso() };
      if (sideSessionId) next.sideChatSessionId = sideSessionId;
      else delete next.sideChatSessionId;
      delete next.sideChatTurnsBehind;
      try {
        deps.writePersistedState(parent.session.id, next);
      } catch (error) {
        logger.warn("agent_chat.side_chat_pointer_write_failed", {
          sessionId: parent.session.id,
          error: error instanceof Error ? error.message : String(error),
        });
      }
    }
    if (sideSessionId) parent.session.sideChatSessionId = sideSessionId;
    else delete parent.session.sideChatSessionId;
    // A new side chat forks from the latest finished turn; none has no lag.
    delete parent.session.sideChatTurnsBehind;
    deps.persistChatState(parent);
    deps.emitTransientChatEnvelope(parent.session.id, {
      type: "session_meta_updated",
      sideChatSessionId: sideSessionId,
      sideChatTurnsBehind: 0,
      // A side chat that was answering and is now replaced or gone said so to
      // no one: its delete forgets it first. The new one has not been asked yet.
      sideChatAnswering: false,
    });
  };

  /**
   * The main chat finished a turn its side chat did not see: one more turn
   * behind. A side chat that reads the main chat's live session never lags.
   */
  const noteMainTurnFinished = (parent: TManaged): void => {
    if (parent.deleted || parent.session.sideChatParentSessionId) return;
    const parentId = parent.session.id;
    // A side chat being opened forked before this turn finished: it will be
    // behind by it once it exists (`createSideChat` applies the count).
    const missed = turnsMissedWhileOpening.get(parentId);
    if (missed !== undefined) {
      turnsMissedWhileOpening.set(parentId, missed + 1);
      return;
    }
    const sideSessionId = parent.session.sideChatSessionId?.trim();
    if (!sideSessionId || !deps.sessionRowExists(sideSessionId)) return;
    // Only a Copilot side chat can answer through the main chat's session, and
    // telling needs it loaded; any other side chat is not loaded just to count.
    const side = deps.loadedSession(sideSessionId)
      ?? (parent.session.provider === "copilot" ? deps.ensureManagedSession(sideSessionId) : null);
    if (side && (side.deleted || deps.sideChatAsksMain(side))) return;
    setTurnsBehind(parent, (parent.session.sideChatTurnsBehind ?? 0) + 1);
  };

  const setTurnsBehind = (parent: TManaged, turnsBehind: number): void => {
    parent.session.sideChatTurnsBehind = turnsBehind;
    deps.persistChatState(parent);
    deps.emitTransientChatEnvelope(parent.session.id, { type: "session_meta_updated", sideChatTurnsBehind: turnsBehind });
  };

  const turnsBehindOf = (parent: TManaged, side: TManaged): number =>
    deps.sideChatAsksMain(side) ? 0 : Math.max(0, parent.session.sideChatTurnsBehind ?? 0);

  /** The main chat's live side chat, or null. A pointer to a chat that is gone is cleared. */
  const liveSideChatOf = (parent: TManaged): TManaged | null => {
    const sideSessionId = parent.session.sideChatSessionId?.trim();
    if (!sideSessionId) return null;
    const side = deps.sessionRowExists(sideSessionId)
      ? deps.loadedSession(sideSessionId) ?? deps.ensureManagedSession(sideSessionId)
      : null;
    if (!side || side.deleted || side.session.sideChatParentSessionId !== parent.session.id) {
      writeSideChatPointer(parent, null);
      return null;
    }
    return side;
  };

  /**
   * Fork the main chat's provider history for its side chat, before the side
   * chat exists, and return how to point the new chat at the fork. A main chat
   * mid-turn forks at its last finished turn where the provider can cut there.
   */
  const forkMainChatForSide = async (parent: TManaged): Promise<ChatProviderForkPointer<TManaged>> => {
    const provider = parent.session.provider;
    const busy = parent.session.status === "active" || deps.runtimeMidTurn(parent);
    if (busy && !providerSupportsSideChatWhileBusy(provider)) {
      throw deps.turnInFlightError(SIDE_CHAT_WAIT_FOR_TURN_MESSAGE);
    }
    const needsHistory = "The main chat has no finished turn yet. Send it a message first, then open a side chat.";
    if (provider === "claude") {
      const runtime = deps.claude.ensureRuntime(parent);
      const sourceSdkSessionId = deps.claude.writtenSessionId(runtime);
      if (!sourceSdkSessionId) throw new AdeExpectedError(needsHistory, "user");
      let resumeAt: string | null = null;
      if (busy) {
        // The running turn's own prompt: a turn a queued steer started has
        // only steer rows, which `findLastTurnUserMessage` skips.
        const envelopes = deps.readTranscriptEnvelopes(parent, { includeBuffered: true });
        const activeTurnId = runtime.activeTurnId;
        const runningText = (activeTurnId
          ? envelopes.find((envelope) => envelope.event.type === "user_message"
            && envelope.event.turnId === activeTurnId
            && envelope.event.deliveryState !== "queued")?.event
          : undefined)
          ?? findLastTurnUserMessage(envelopes)?.event;
        const transcriptPath = resolveClaudeSdkTranscriptPath(sourceSdkSessionId, parent.laneWorktreePath, deps.claude.configHome(parent));
        // Without the running prompt or the session file there is no safe
        // cut, and a whole-file fork would carry the unfinished turn (a tool
        // call with no result): wait for the turn instead.
        if (runningText?.type !== "user_message" || !transcriptPath) {
          throw deps.turnInFlightError(SIDE_CHAT_WAIT_FOR_TURN_MESSAGE);
        }
        let transcript: string;
        try {
          transcript = await fs.promises.readFile(transcriptPath, "utf8");
        } catch {
          throw deps.turnInFlightError(SIDE_CHAT_WAIT_FOR_TURN_MESSAGE);
        }
        const cut = claudeSideChatCut(transcript, runningText.text);
        if (cut.kind === "no_finished_turn") throw new AdeExpectedError(needsHistory, "user");
        if (cut.kind === "cut") resumeAt = cut.uuid;
      }
      return async (created) => {
        const createdRuntime = deps.claude.ensureRuntime(created);
        await deps.claude.resetQuerySession(created, createdRuntime);
        // Only the fork source: the main chat's id must never become this
        // chat's own pointer, or a resume before the first send would write
        // into the main chat's thread.
        createdRuntime.forkFromSdkSessionId = sourceSdkSessionId;
        createdRuntime.forkResumeSessionAt = resumeAt;
        // The fork starts with the main chat's history, documents included.
        if (parent.claudeRetainedMedia) created.claudeRetainedMedia = { ...parent.claudeRetainedMedia };
        deps.persistChatState(created);
      };
    }
    // Copilot cannot fork a session mid-turn. Its side chat then has no
    // session of its own and asks Copilot's quick questions of the main one
    // (`ui.ephemeralQuery`), which never enter the main chat's history.
    if (provider === "copilot" && busy) return async () => {};
    const failure = (refusal: ChatProviderForkFailure): unknown => {
      switch (refusal.kind) {
        case "no_history":
          return new AdeExpectedError(needsHistory, "user");
        case "start_failed":
          return refusal.error;
        case "not_started":
          return new Error("Unable to start OpenCode to fork the main chat.");
        case "busy":
          return deps.turnInFlightError(SIDE_CHAT_WAIT_FOR_TURN_MESSAGE);
        case "no_fork_id":
          return new Error(SIDE_CHAT_NO_FORK_ID[refusal.provider]);
      }
    };
    const pointer = await deps.providerFork.forkProviderHistory(parent, {
      codexGoal: "clear_fork_after",
      codexBeforeTurnId: (serverVersion) => {
        if (!busy) return null;
        const beforeTurnId = deps.activeTurnIdFor(parent);
        if (!beforeTurnId || !codexServerSupportsForkBeforeTurn(serverVersion)) {
          throw deps.turnInFlightError(SIDE_CHAT_WAIT_FOR_TURN_MESSAGE);
        }
        return beforeTurnId;
      },
      museSideChat: { sourceBusy: busy },
      failure,
    });
    if (!pointer) throw deps.unsupportedError(SIDE_CHAT_UNSUPPORTED_MESSAGE);
    return pointer;
  };

  /** Deleted, archived, or closed since `wasClosed` was read. */
  const mainChatClosed = (parent: TManaged, wasClosed: boolean): boolean =>
    parent.deleted || (!wasClosed && parent.closed) || deps.isChatArchived(parent.session.id);

  /**
   * A side chat is a new chat, so `createSession` refuses a Copilot connection
   * that is off for new chats. Ask first: Copilot writes its fork to disk, where
   * DAEX cannot delete it, and a fresh start ends the old side chat before that.
   */
  const assertCopilotTakesSideChat = async (
    parent: TManaged,
    pickedModel: { model: string; modelId: string } | null,
  ): Promise<void> => {
    const { provider, model, modelId, presetId, credentialId, githubUserId } = parent.session;
    if (provider !== "copilot") return;
    const wasClosed = parent.closed;
    await assertNewSessionConnection({
      provider,
      mode: "chat",
      ...(pickedModel ?? { model, modelId }),
      presetId,
      credentialId,
      implicit: false,
    });
    if (!presetId && !credentialId && githubUserId != null) {
      const auth = await resolveCopilotSessionAuth({ env: process.env, githubUserId, allowAutomaticPat: false, forExistingChat: false });
      if (auth.kind !== "oauth") {
        throw new AdeExpectedError("This GitHub account is not available for new Copilot chats on this computer. Turn it on or reconnect it in Settings, or choose another account.", "user");
      }
    }
    if (mainChatClosed(parent, wasClosed)) throw new Error(MAIN_CHAT_CLOSED_MESSAGE);
  };

  /** Read now, because the main chat can change while its side chat opens. */
  const openCodeSideChatStart = (
    parent: TManaged,
    pickedModel: { model: string; modelId: string } | null,
  ): OpenCodeSideChatStart | null => {
    const { provider, model, modelId } = parent.session;
    if (provider !== "opencode") return null;
    const pin = deps.openCodePinForSideChat(parent, pickedModel?.modelId);
    if (pickedModel) return { ...pickedModel, pin };
    // A saved connection starts only on its full model ID. An older chat can
    // still have the short name in `model`.
    if (modelId && pin.connectionKeyVersion && !pin.openCodeSelection) return { model: modelId, modelId, pin };
    return { model, ...(modelId ? { modelId } : {}), pin };
  };

  /**
   * `createSession` refuses an OpenCode connection that changed or is off for
   * new chats. Ask before OpenCode copies the history, and again before a fresh
   * start deletes the old side chat.
   */
  const assertOpenCodeTakesSideChat = async (
    parent: TManaged,
    pickedModel: { model: string; modelId: string } | null,
    start: OpenCodeSideChatStart,
    wasClosed: boolean,
  ): Promise<void> => {
    const { presetId, credentialId } = parent.session;
    const recheck = await assertNewSessionConnection({
      provider: "opencode",
      mode: "chat",
      model: start.model,
      modelId: start.modelId,
      presetId,
      credentialId,
      openCodeSelection: start.pin.openCodeSelection,
      keyVersion: start.pin.connectionKeyVersion,
      machineKey: deps.localMachineKey(),
    });
    if (mainChatClosed(parent, wasClosed)) throw new Error(MAIN_CHAT_CLOSED_MESSAGE);
    const now = parent.session;
    if (now.presetId !== presetId || now.credentialId !== credentialId
      || JSON.stringify(openCodeSideChatStart(parent, pickedModel)) !== JSON.stringify(start)) {
      throw new AdeExpectedError("The main chat’s connection changed. Open the side chat again.", "user");
    }
    recheck();
  };

  /**
   * Fork the main chat for a new side chat. A main chat that was already
   * closed (ended, or loaded idle) can still take one; only one that closes
   * while the fork runs cannot, so the fork remembers which it was.
   */
  const forkForNewSideChat = async (parent: TManaged): Promise<SideChatFork<TManaged>> => {
    const wasClosed = parent.closed;
    const asksMain = parent.session.provider === "copilot"
      && (parent.session.status === "active" || deps.runtimeMidTurn(parent));
    return { wasClosed, asksMain, pointToFork: await forkMainChatForSide(parent) };
  };

  const createSideChat = async (
    parent: TManaged,
    runtimeActor: AgentChatStartSideChatArgs["runtimeActor"],
    pickedModel: { model: string; modelId: string } | null,
    fork: SideChatFork<TManaged>,
    openCodeStart: OpenCodeSideChatStart | null,
  ): Promise<TManaged> => {
    const { wasClosed, pointToFork } = fork;
    const parentSession = parent.session;
    // Resolving a login can pin a default account even on a key-backed chat.
    const instanceId = parentSession.presetId || parentSession.credentialId ? undefined : deps.instanceIdOf(parent);
    const created = await deps.createSession({
      laneId: parentSession.laneId,
      disableAutomaticApiKey: true,
      ...openCodeStart?.pin,
      ...(deps.isUnattended(parent, runtimeActor) ? { inheritedUnattended: true as const } : {}),
      ...(runtimeActor ? { runtimeActor } : {}),
      provider: parentSession.provider,
      ...(openCodeStart
        ? { model: openCodeStart.model, ...(openCodeStart.modelId ? { modelId: openCodeStart.modelId } : {}) }
        : pickedModel
        ? { model: pickedModel.model, modelId: pickedModel.modelId }
        : { model: parentSession.model, ...(parentSession.modelId ? { modelId: parentSession.modelId } : {}) }),
      ...(instanceId ? { instanceId } : {}),
      ...(parentSession.presetId ? { presetId: parentSession.presetId } : {}),
      ...(parentSession.credentialId ? { credentialId: parentSession.credentialId } : {}),
      ...(parentSession.provider === "copilot" && !parentSession.presetId && !parentSession.credentialId && parentSession.githubUserId != null
        ? { githubUserId: parentSession.githubUserId } : {}),
      title: "Side chat",
      sessionProfile: parentSession.sessionProfile,
      reasoningEffort: parentSession.reasoningEffort ?? null,
      fastMode: parentSession.fastMode === true,
      ...(parentSession.fastMode === true && parentSession.fastTier === "ultrafast" ? { fastTier: "ultrafast" as const } : {}),
      ...(parentSession.provider === "codex" && parentSession.codexDaybreak === true ? { codexDaybreak: true } : {}),
      ...(parentSession.copilotContextTier ? { copilotContextTier: parentSession.copilotContextTier } : {}),
      ...sideChatReadOnlySettings(parentSession.provider),
      surface: parentSession.surface,
      rememberLaunchDefaults: false,
    });
    const side = deps.ensureManagedSession(created.id);
    side.session.sideChatParentSessionId = parentSession.id;
    deps.persistChatState(side);
    try {
      await pointToFork(side);
      deps.persistChatState(side);
      // The main chat may have been deleted or archived while the fork ran;
      // its cleanup could not see this chat yet, so it would stay hidden for good.
      if (mainChatClosed(parent, wasClosed)) throw new Error(MAIN_CHAT_CLOSED_MESSAGE);
    } catch (error) {
      await deps.deleteSession({ sessionId: side.session.id }).catch((cleanupError: unknown) => {
        logger.warn("agent_chat.side_chat_cleanup_failed", {
          sessionId: side.session.id,
          error: cleanupError instanceof Error ? cleanupError.message : String(cleanupError),
        });
      });
      throw error;
    }
    writeSideChatPointer(parent, side.session.id);
    deps.onSideChatOutcome?.({ sessionId: parentSession.id, outcome: "started", provider: parentSession.provider });
    markFeatureFound("side-chats");
    logger.info("agent_chat.side_chat_started", {
      sessionId: side.session.id,
      parentSessionId: parentSession.id,
      provider: parentSession.provider,
    });
    return side;
  };

  /**
   * Runs one main chat's side-chat starts one at a time: a phone and a desktop
   * racing `/side` get one side chat, and a fresh start never ends the side
   * chat another start just made.
   */
  const serializeSideChatStart = <T>(parentId: string, run: () => Promise<T>): Promise<T> => {
    const previous = sideChatStartsInFlight.get(parentId) ?? Promise.resolve();
    const next = previous.catch(() => undefined).then(run);
    sideChatStartsInFlight.set(parentId, next);
    void next.catch(() => undefined).finally(() => {
      if (sideChatStartsInFlight.get(parentId) === next) sideChatStartsInFlight.delete(parentId);
    });
    return next;
  };

  const startSideChat = async (args: AgentChatStartSideChatArgs): Promise<AgentChatStartSideChatResult> => {
    const parentId = typeof args.sessionId === "string" ? args.sessionId.trim() : "";
    if (!parentId) throw new Error("A chat is required to open a side chat.");
    const text = typeof args.text === "string" ? args.text.trim() : "";
    const reuse = isSideChatReuse(args.reuse) ? args.reuse : "continue";
    const requestedModelId = typeof args.modelId === "string" ? args.modelId.trim() : "";
    const expected = typeof args.expectedSideSessionId === "string" ? args.expectedSideSessionId.trim() : "";
    deps.assertChatRuntimeOwnedHere(parentId, "open a side chat for");
    const parent = deps.ensureManagedSession(parentId);
    const unavailable = sideChatUnavailableReason(parent.session);
    if (unavailable) throw deps.unsupportedError(unavailable);
    const pickedModel = requestedModelId ? await deps.resolveSideChatModel(parent, requestedModelId) : null;

    // The model switch and the send run inside the start's turn, so a fresh
    // start from another client never ends a side chat this one is messaging.
    const sendTo = async (side: TManaged, existed: boolean): Promise<void> => {
      // Older side chats have no spawn parent for the turn gate to follow.
      if (existed && !side.session.inheritedUnattended && deps.isUnattended(parent)) {
        side.session.inheritedUnattended = true;
        deps.persistChatState(side);
      }
      if (existed && pickedModel && pickedModel.modelId !== side.session.modelId) {
        await deps.switchSideChatModel(side, pickedModel.modelId);
      }
      if (text) await deps.sendMessage({ sessionId: side.session.id, text }, { routeActiveToSteer: true });
    };

    const opened = await serializeSideChatStart(parentId, async () => {
      const existing = liveSideChatOf(parent);
      if (existing && reuse !== "fresh") {
        const turnsBehind = turnsBehindOf(parent, existing);
        const needsChoice = reuse === "ask" && turnsBehind > 0;
        if (!needsChoice) await sendTo(existing, true);
        if (!needsChoice && turnsBehind > 0) {
          deps.onSideChatOutcome?.({ sessionId: parentId, outcome: "continued", provider: parent.session.provider });
        }
        return { side: existing, created: false, turnsBehind, needsChoice, endedSessionId: null };
      }
      if (existing && expected && expected !== existing.session.id) {
        throw new Error("This chat has a different side chat now. Open it before starting a fresh one.");
      }
      await assertCopilotTakesSideChat(parent, pickedModel);
      const openCodeStart = openCodeSideChatStart(parent, pickedModel);
      if (openCodeStart) await assertOpenCodeTakesSideChat(parent, pickedModel, openCodeStart, parent.closed);
      // Turns that finish from the fork on are ones the new side chat misses.
      turnsMissedWhileOpening.set(parentId, 0);
      let opened = false;
      try {
        // Fork first: a fresh start that cannot fork (the main chat is mid-turn
        // on a provider that forks only between turns) keeps the old side chat.
        const fork = await forkForNewSideChat(parent);
        if (fork.asksMain && pickedModel && pickedModel.modelId !== parent.session.modelId) {
          throw deps.unsupportedError(SIDE_CHAT_MAIN_MODEL_ONLY_MESSAGE);
        }
        let endedSessionId: string | null = null;
        if (existing) {
          if (openCodeStart) await assertOpenCodeTakesSideChat(parent, pickedModel, openCodeStart, fork.wasClosed);
          endedSessionId = existing.session.id;
          await deps.deleteSession({ sessionId: existing.session.id });
          // The delete clears the pointer; make sure, so the new fork is the only one.
          if (parent.session.sideChatSessionId === endedSessionId) writeSideChatPointer(parent, null);
        }
        const side = await createSideChat(parent, args.runtimeActor, pickedModel, fork, openCodeStart);
        opened = true;
        if (endedSessionId) deps.onSideChatOutcome?.({ sessionId: parentId, outcome: "refreshed", provider: parent.session.provider });
        const missed = turnsMissedWhileOpening.get(parentId) ?? 0;
        if (missed > 0 && !deps.sideChatAsksMain(side)) setTurnsBehind(parent, missed);
        await sendTo(side, false);
        return { side, created: true, turnsBehind: parent.session.sideChatTurnsBehind ?? 0, needsChoice: false, endedSessionId };
      } finally {
        const missed = turnsMissedWhileOpening.get(parentId) ?? 0;
        turnsMissedWhileOpening.delete(parentId);
        // A fresh start that failed before it ended the old side chat leaves
        // that one in place: the turns it missed meanwhile still count.
        if (!opened && missed > 0 && existing && parent.session.sideChatSessionId === existing.session.id) {
          setTurnsBehind(parent, (parent.session.sideChatTurnsBehind ?? 0) + missed);
        }
      }
    });
    const { side } = opened;
    if (opened.needsChoice) {
      return { session: side.session, created: false, turnsBehind: opened.turnsBehind, needsChoice: true };
    }
    return {
      session: side.session,
      created: opened.created,
      turnsBehind: opened.turnsBehind,
      ...(opened.endedSessionId ? { endedSessionId: opened.endedSessionId } : {}),
    };
  };

  /** Delete a main chat's side chat, if it has one; a failure is logged, not thrown. */
  const deleteSideChatOf = async (mainSessionId: string): Promise<void> => {
    const sideId = sideChatLineageOf(mainSessionId)?.sideChatSessionId?.trim();
    if (!sideId || sideId === mainSessionId) return;
    await deps.deleteSession({ sessionId: sideId }).catch((error: unknown) => {
      logger.warn("agent_chat.side_chat_delete_with_main_failed", {
        sessionId: mainSessionId,
        sideSessionId: sideId,
        error: error instanceof Error ? error.message : String(error),
      });
    });
  };

  /** Forget what was tracked of a deleted side chat: delivered turns, answering. */
  const forgetForwardedTurnsOf = (sideSessionId: string): void => {
    sideChatsAnswering.delete(sideSessionId);
    for (const key of sideChatForwardedTurns) {
      if (key.startsWith(`${sideSessionId}:`)) sideChatForwardedTurns.delete(key);
    }
  };

  const endSideChat = async (args: AgentChatEndSideChatArgs): Promise<AgentChatEndSideChatResult> => {
    const id = typeof args.sessionId === "string" ? args.sessionId.trim() : "";
    if (!id) throw new Error("A chat is required to end its side chat.");
    // An End that races a start ends the side chat that start makes, rather
    // than finding none and letting it appear a moment later.
    await sideChatStartsInFlight.get(id)?.catch(() => undefined);
    const lineage = sideChatLineageOf(id);
    const sideId = lineage?.sideChatParentSessionId ? id : lineage?.sideChatSessionId?.trim() || null;
    if (!sideId) return { endedSessionId: null };
    const expected = typeof args.expectedSideSessionId === "string" ? args.expectedSideSessionId.trim() : "";
    if (expected && expected !== sideId) {
      throw new Error("This chat has a different side chat now. Open it, then end it there.");
    }
    await deps.deleteSession({ sessionId: sideId });
    return { endedSessionId: sideId };
  };

  /**
   * When a side chat finishes a turn, deliver each `<send_to_main>` block in
   * its reply to its main chat. A running main turn is steered; an idle main
   * chat starts one.
   */
  const deliverSideChatMessageToMain = async (sideSessionId: string, parentId: string, message: string): Promise<void> => {
    if (!deps.parentChatStillExists(parentId)) throw new Error("The main chat is gone.");
    const parent = deps.ensureManagedSession(parentId);
    if (parent.deleted) throw new Error("The main chat is gone.");
    const text = buildSideChatMainMessage(message);
    const metadata: AgentChatEventMetadata = { sideChat: { sideSessionId }, hideFullPrompt: true };
    const active = parent.session.status === "active" || deps.runtimeMidTurn(parent);
    if (active || deps.hasLivePendingInput(parent)) {
      const provider = parent.session.provider;
      const dispatchMode = !cursorSessionRunsInCloud(parent.session) && supportsActiveTurnDispatchMode(provider, "inline")
        ? "inline"
        : active ? defaultActiveTurnDispatchMode(provider) : "queue";
      const result = await deps.steer({
        sessionId: parentId,
        text,
        displayText: message,
        metadata,
        ...(dispatchMode === "queue" ? {} : { dispatchMode }),
      }, { allowPendingInput: true });
      if (result.reason === "queue_full") throw new Error("The main chat's queue is full.");
      return;
    }
    await deps.sendMessage({ sessionId: parentId, text, displayText: message, metadata }, { routeActiveToSteer: true });
  };

  const forwardSideChatSendsToMain = (side: TManaged, turnId: string | undefined): void => {
    const parentId = side.session.sideChatParentSessionId?.trim();
    if (!parentId) return;
    const resolvedTurnId = turnId?.trim()
      || [...side.recentConversationEntries].reverse().find((entry) => entry.role === "assistant")?.turnId?.trim()
      || "";
    if (!resolvedTurnId) return;
    const key = `${side.session.id}:${resolvedTurnId}`;
    if (sideChatForwardedTurns.has(key)) return;
    const reply = side.recentConversationEntries
      .filter((entry) => entry.role === "assistant" && entry.turnId === resolvedTurnId)
      .map((entry) => entry.text)
      .join("\n");
    const messages = extractSideChatSendToMain(reply);
    if (!messages.length) return;
    sideChatForwardedTurns.add(key);
    void (async () => {
      for (const message of messages) {
        try {
          await deliverSideChatMessageToMain(side.session.id, parentId, message);
          deps.emitChatEvent(side, {
            type: "system_notice",
            noticeKind: "info",
            message: "Sent to the main chat.",
            turnId: resolvedTurnId,
          });
          logger.info("agent_chat.side_chat_sent_to_main", { sessionId: side.session.id, parentSessionId: parentId });
          deps.onSideChatOutcome?.({ sessionId: parentId, outcome: "delivered", provider: side.session.provider });
        } catch (error) {
          const reason = error instanceof Error ? error.message : String(error);
          deps.emitChatEvent(side, {
            type: "system_notice",
            noticeKind: "warning",
            severity: "warning",
            message: "Couldn't send this to the main chat.",
            detail: reason,
            turnId: resolvedTurnId,
          });
          logger.warn("agent_chat.side_chat_send_to_main_failed", {
            sessionId: side.session.id,
            parentSessionId: parentId,
            error: reason,
          });
          deps.onSideChatOutcome?.({ sessionId: parentId, outcome: "failed", provider: side.session.provider });
        }
      }
    })();
  };

  return {
    withSideChatRole,
    sideChatLineageOf,
    writeSideChatPointer,
    startSideChat,
    endSideChat,
    deleteSideChatOf,
    forgetForwardedTurnsOf,
    forwardSideChatSendsToMain,
    noteMainTurnFinished,
    noteSideChatStatusChange,
    sideChatAnsweringFor,
  };
}
