/**
 * What a chat moving to another machine carries beyond its history, kept out
 * of agentChatService: its live PR watches and the person's messages a usage
 * limit held in its queue. The source packs both (and refuses a held queue
 * that can't travel), the capsule check bounds both, the destination
 * starts them once the arrival turn was handed over, and the source then
 * settles exactly what the destination took.
 */
import { randomUUID } from "node:crypto";
import { BRAND } from "../../../shared/brand";
import { cutTextAtCodePoint } from "../../../shared/codePointText";
import { isPlainPromptMessage, parseMessageAuthor } from "../../../shared/messageAuthor";
import { readSteerQueueStanding } from "../../../shared/chatTranscript";
import type {
  AgentChatCrossMachineHandoffCapsule,
  AgentChatCrossMachineHeldMessage,
  AgentChatCrossMachinePrWatch,
  AgentChatEvent,
  AgentChatEventEnvelope,
} from "../../../shared/types";
import type { Logger } from "../logging/logger";
import type { createPrService } from "../prs/prService";
import { evictOldestEntries, getErrorMessage, nowIso } from "../shared/utils";
import type { AdeDb } from "../state/kvDb";
import type { CrossMachineHandoffRecord } from "./crossMachineHandoffDestination";
import type { QueuedSteer } from "./queuedSteer";
import { messageClearsAttentionMarkers } from "./spawnMissionOwnership";

/** How many live PR watches one move carries; any past it stay here, with a notice. */
const CROSS_MACHINE_PR_WATCH_LIMIT = 20;
/** A watch's told state travels up to this size; past it the destination starts the watch fresh. */
const CROSS_MACHINE_PR_WATCH_STATE_MAX_CHARS = 64 * 1024;
/** What a watch last told travels cut to this length. */
const CROSS_MACHINE_PR_WATCH_SUMMARY_MAX_CHARS = 500;
const CROSS_MACHINE_HELD_MESSAGES_MAX = 50;
const CROSS_MACHINE_HELD_MESSAGES_MAX_BYTES = 256 * 1024;

/**
 * Metadata that makes a queued message someone else's words, or the host's
 * own prompt, beyond the host-written deliveries `messageClearsAttentionMarkers`
 * already refuses (a wake, a child's report, an agent's relay, a continuation,
 * a PR or terminal watch, an automation run). Any value counts, so a cto
 * `sentBy` and a board move into any column refuse too.
 */
const NOT_THE_PERSONS_MESSAGE_KEYS = [
  "laneShareGuestSend", "remoteMcp", "sentBy", "botReply", "spawnDispatch", "usageLimitResume",
  "boardMove", "ctoMidTask", "ctoResend", "ctoReactionAction", "sideChat",
] as const;

/**
 * Whether a held message can travel as the person's own text: no files, and
 * not a guest's, an agent's, a scout's or the host's words.
 */
function isPersonsOwnHeldMessage(steer: QueuedSteer): boolean {
  return !steer.attachments.length
    && !steer.contextAttachments.length
    && parseMessageAuthor(steer.metadata?.author)?.kind !== "guest"
    && messageClearsAttentionMarkers(steer.metadata)
    && !NOT_THE_PERSONS_MESSAGE_KEYS.some((key) => steer.metadata?.[key] != null);
}

type AssertPortableText = (
  field: unknown,
  maxLength: number,
  label: string,
  options?: { allowEmpty?: boolean },
) => string;

/**
 * The capsule check for what a move carries (`prWatches`, `heldMessages`),
 * part of `validateCrossMachineHandoffCapsule`, which passes its own text check.
 */
export function validateCrossMachineCarriedWork(
  capsule: AgentChatCrossMachineHandoffCapsule,
  assertPortableText: AssertPortableText,
): void {
  if (capsule.prWatches !== undefined) {
    if (!Array.isArray(capsule.prWatches) || capsule.prWatches.length > CROSS_MACHINE_PR_WATCH_LIMIT) {
      throw new Error("The handoff capsule has too many PR watches.");
    }
    const validTime = (value: unknown): boolean =>
      typeof value === "string" && value.length <= 64 && Number.isFinite(Date.parse(value));
    for (const watch of capsule.prWatches) {
      if (!watch || typeof watch !== "object") throw new Error("The handoff capsule has an invalid PR watch.");
      assertPortableText(watch.id, 300, "PR watch id");
      assertPortableText(watch.repoOwner, 200, "PR watch repository");
      assertPortableText(watch.repoName, 200, "PR watch repository");
      if (
        !Number.isSafeInteger(watch.githubPrNumber) || watch.githubPrNumber < 1
        || (watch.mode !== "watch" && watch.mode !== "ship")
        || (watch.armedBy !== "user" && watch.armedBy !== "agent")
        || !validTime(watch.startedAt)
        || (watch.lastToldAt != null && !validTime(watch.lastToldAt))
      ) {
        throw new Error("The handoff capsule has an invalid PR watch.");
      }
      if (watch.lastToldSummary != null) {
        assertPortableText(watch.lastToldSummary, CROSS_MACHINE_PR_WATCH_SUMMARY_MAX_CHARS, "PR watch summary", { allowEmpty: true });
      }
      // What the watch told is what GitHub already shows on the PR, which
      // the destination reads itself; only its shape and size are checked.
      if (
        watch.state !== undefined
        && (!watch.state || typeof watch.state !== "object" || Array.isArray(watch.state)
          || JSON.stringify(watch.state).length > CROSS_MACHINE_PR_WATCH_STATE_MAX_CHARS)
      ) {
        throw new Error("The handoff capsule has an invalid PR watch state.");
      }
    }
  }
  if (capsule.heldMessages !== undefined) {
    if (!Array.isArray(capsule.heldMessages) || capsule.heldMessages.length > CROSS_MACHINE_HELD_MESSAGES_MAX) {
      throw new Error("The handoff capsule has too many queued messages.");
    }
    let heldBytes = 0;
    for (const message of capsule.heldMessages) {
      if (!message || typeof message !== "object") throw new Error("The handoff capsule has an invalid queued message.");
      assertPortableText(message.steerId, 200, "queued message id");
      assertPortableText(message.text, CROSS_MACHINE_HELD_MESSAGES_MAX_BYTES, "queued message");
      if (message.displayText != null) {
        assertPortableText(message.displayText, CROSS_MACHINE_HELD_MESSAGES_MAX_BYTES, "queued message", { allowEmpty: true });
      }
      if (message.plainPrompt != null && message.plainPrompt !== true) throw new Error("The handoff capsule has an invalid queued message.");
      if (message.pendingInputAnswerItemId != null) assertPortableText(message.pendingInputAnswerItemId, 200, "queued message card");
      heldBytes += Buffer.byteLength(message.text) + Buffer.byteLength(message.displayText ?? "");
    }
    if (heldBytes > CROSS_MACHINE_HELD_MESSAGES_MAX_BYTES) throw new Error("The handoff capsule's queued messages exceed their portable limit.");
  }
}

const SETTLED_MOVED_STEERS_KV_KEY = "agent-chat:settled-moved-held-steers:v1";
const SETTLED_MOVED_STEERS_PER_CHAT_MAX = 200;
const SETTLED_MOVED_STEERS_CHATS_MAX = 200;

/**
 * Held messages this source settled as moved to another machine
 * (`settleMovedHeldMessages`), per chat, noted in the project's kv store
 * before the chat's emptied queue is saved: a save that fails, or a crash
 * before it, leaves them in the saved queue, and loading the chat drops them
 * rather than run them here too. A durable save of the chat clears its note.
 */
export type SettledMovedSteers = {
  read: (sessionId: string) => ReadonlySet<string>;
  add: (sessionId: string, steerIds: readonly string[]) => void;
  clear: (sessionId: string) => void;
};

export function createSettledMovedSteers(deps: {
  db: Pick<AdeDb, "getJson" | "setJson"> | null;
  logger: Pick<Logger, "warn">;
}): SettledMovedSteers {
  const readAll = (): Map<string, string[]> => {
    const all = new Map<string, string[]>();
    try {
      const stored = deps.db?.getJson<Record<string, unknown>>(SETTLED_MOVED_STEERS_KV_KEY);
      for (const [sessionId, ids] of Object.entries(stored && typeof stored === "object" ? stored : {})) {
        const list = Array.isArray(ids) ? ids.filter((id): id is string => typeof id === "string") : [];
        if (list.length) all.set(sessionId, list);
      }
    } catch (error) {
      deps.logger.warn("agent_chat.settled_moved_steers_read_failed", { error: getErrorMessage(error) });
    }
    return all;
  };
  const writeAll = (all: Map<string, string[]>): void => {
    try {
      deps.db?.setJson(SETTLED_MOVED_STEERS_KV_KEY, Object.fromEntries(all));
    } catch (error) {
      deps.logger.warn("agent_chat.settled_moved_steers_save_failed", { error: getErrorMessage(error) });
    }
  };
  return {
    read: (sessionId) => new Set(readAll().get(sessionId) ?? []),
    add: (sessionId, steerIds) => {
      if (!steerIds.length || !deps.db) return;
      const all = readAll();
      const ids = [...new Set([...(all.get(sessionId) ?? []), ...steerIds])].slice(-SETTLED_MOVED_STEERS_PER_CHAT_MAX);
      all.delete(sessionId);
      all.set(sessionId, ids);
      evictOldestEntries(all, SETTLED_MOVED_STEERS_CHATS_MAX);
      writeAll(all);
    },
    clear: (sessionId) => {
      if (!deps.db) return;
      const all = readAll();
      if (all.delete(sessionId)) writeAll(all);
    },
  };
}

/** What this module reads on a chat; agentChatService passes its own session record. */
export type CarriedWorkSession = {
  /** The messages a usage limit holds in the chat's queue. */
  usageLimitHeldSteers?: QueuedSteer[];
  /** Held messages being sent on their own right now, off that queue. */
  usageLimitHeldSteersSending?: QueuedSteer[];
  runtime?: { pendingSteers: readonly { steerId: string }[] } | null;
};

export type CrossMachineCarriedWorkDeps<TManaged extends CarriedWorkSession> = {
  prService: Pick<
    ReturnType<typeof createPrService>,
    "listMovableChatWatches" | "startMovedChatWatch" | "stopMovedChatWatches"
  > | null;
  logger: Pick<Logger, "warn">;
  ensureManagedSession: (sessionId: string) => TManaged;
  tryManagedSession: (sessionId: string) => TManaged | null;
  /** Messages still on the runtime's queue under a usage limit join the held ones. */
  liftUsageLimitHeldSteers: (managed: TManaged) => void;
  readTranscriptEnvelopes: (managed: TManaged) => AgentChatEventEnvelope[];
  /** Writes a held message's `queued` row. */
  emitQueuedSteerRow: (managed: TManaged, steer: QueuedSteer) => void;
  /** Sends held messages that just joined a chat: behind its running turn, or now. */
  sendArrivedHeldSteers: (managed: TManaged, reason: string) => void;
  claimSteerSettlement: (managed: TManaged, steerId: string) => unknown;
  settleCancelledSteerRow: (managed: TManaged, steer: QueuedSteer) => void;
  emitChatEvent: (managed: TManaged, event: AgentChatEvent) => void;
  /** Saves the chat's state; `fsync` writes it now and durably. False when it was not saved. */
  persistChatState: (managed: TManaged, options?: { fsync?: boolean }) => boolean;
  persistHandoffRecord: (record: CrossMachineHandoffRecord) => void;
  /** The machine a chat continues on, for a notice on the copy it left. */
  movedToMachineName: (sessionId: string) => string;
  /** Held messages settled as moved whose removal may not be saved yet; the chat's load drops them. */
  settledMovedSteers: SettledMovedSteers;
};

export function createCrossMachineCarriedWork<TManaged extends CarriedWorkSession>(deps: CrossMachineCarriedWorkDeps<TManaged>) {
  const { prService, logger } = deps;

  /**
   * The chat's live PR watches, as a move to another machine carries them:
   * each PR by its GitHub coordinates, at most `CROSS_MACHINE_PR_WATCH_LIMIT`.
   * What a watch told rides along while it is small. Empty when they can't be read.
   */
  const crossMachinePrWatches = (
    sourceSessionId: string,
    portable: (text: string) => string,
  ): AgentChatCrossMachinePrWatch[] => {
    if (!prService) return [];
    try {
      return prService.listMovableChatWatches(sourceSessionId).slice(0, CROSS_MACHINE_PR_WATCH_LIMIT).map(({ state, ...watch }) => ({
        ...watch,
        lastToldSummary: watch.lastToldSummary != null
          ? cutTextAtCodePoint(portable(watch.lastToldSummary), CROSS_MACHINE_PR_WATCH_SUMMARY_MAX_CHARS)
          : null,
        ...(state && JSON.stringify(state).length <= CROSS_MACHINE_PR_WATCH_STATE_MAX_CHARS ? { state } : {}),
      }));
    } catch (error) {
      logger.warn("agent_chat.cross_machine_pr_watches_unreadable", { sessionId: sourceSessionId, error: getErrorMessage(error) });
      return [];
    }
  };

  /**
   * The messages held in this chat's queue (a usage limit's, or a queue
   * restored after a restart), as a move to another machine carries them,
   * in order (null when none). Only the person's own text travels: files
   * stay on this machine, and an agent's, a scout's or a guest's message
   * would read as the person's own there, so a queue holding one refuses the
   * move. `sanitized`: `portable` changed a text.
   */
  const crossMachineHeldMessages = (
    managed: TManaged,
    portable: (text: string) => string,
  ): { messages: AgentChatCrossMachineHeldMessage[]; sanitized: boolean } | null => {
    // Messages still on the runtime's queue under the limit join the held ones.
    deps.liftUsageLimitHeldSteers(managed);
    const held = managed.usageLimitHeldSteers ?? [];
    if (!held.length) return null;
    if (!held.every(isPersonsOwnHeldMessage)) {
      throw new Error(
        "Some of this chat's queued messages can't move to another machine: they have files, or came from an agent, a scout or a guest. Remove them, or wait until they're sent, then move the chat.",
      );
    }
    const bytes = held.reduce((total, steer) => total + Buffer.byteLength(steer.text) + Buffer.byteLength(steer.displayText ?? ""), 0);
    if (held.length > CROSS_MACHINE_HELD_MESSAGES_MAX || bytes > CROSS_MACHINE_HELD_MESSAGES_MAX_BYTES) {
      throw new Error("This chat's queued messages are too long to move to another machine. Remove some of them, then move it again.");
    }
    let sanitized = false;
    const messages = held.map((steer): AgentChatCrossMachineHeldMessage => {
      const text = portable(steer.text);
      const displayText = steer.displayText !== undefined && steer.displayText !== steer.text ? portable(steer.displayText) : undefined;
      if (text !== steer.text || (displayText !== undefined && displayText !== steer.displayText)) sanitized = true;
      return {
        steerId: steer.steerId,
        text,
        ...(displayText !== undefined ? { displayText } : {}),
        ...(isPlainPromptMessage(steer.metadata) ? { plainPrompt: true as const } : {}),
        ...(typeof steer.metadata?.pendingInputAnswer?.itemId === "string"
          ? { pendingInputAnswerItemId: steer.metadata.pendingInputAnswer.itemId }
          : {}),
      };
    });
    return { messages, sanitized };
  };

  /**
   * The person's messages a usage limit held on the chat this one moved from
   * (`capsule.heldMessages`), queued here behind the arrival turn, in order,
   * as a local handoff moves them. Each keeps its id, so a fork's imported
   * queued row is the one that reads as sent, and a retry skips one this
   * chat still queues or already let go of (sent, or cancelled here: its
   * latest row with that id says so), whatever came first in a crash. One
   * that moved away from here and came back is queued again, its chip with
   * it. Nothing starts here (`releaseCarriedHeldMessages`). False when the
   * queue could not be saved durably: the source keeps them, and the retry
   * saves the ones staged here.
   */
  const queueCarriedHeldMessages = (
    managed: TManaged,
    messages: readonly AgentChatCrossMachineHeldMessage[],
  ): boolean => {
    const queued = new Set(
      [
        ...(managed.usageLimitHeldSteers ?? []),
        ...(managed.usageLimitHeldSteersSending ?? []),
        ...(managed.runtime?.pendingSteers ?? []),
      ].map((steer) => steer.steerId),
    );
    // A message that already went is never queued again. One whose latest
    // word here is that it moved away (it comes back) gets its row again.
    const transcript = deps.readTranscriptEnvelopes(managed).map((envelope) => envelope.event);
    const standing = readSteerQueueStanding(transcript);
    // A card answer stays hidden only beside its card. A brief move starts a
    // chat without the old transcript, so there the answer shows as sent.
    const cardIds = new Set(transcript.flatMap((event) => event.type === "approval_request" ? [event.itemId] : []));
    const steers = messages.filter((message) => !queued.has(message.steerId) && !standing.get(message.steerId)?.left).map((message): QueuedSteer => ({
      steerId: message.steerId,
      uuid: randomUUID(),
      text: message.text,
      ...(message.displayText !== undefined ? { displayText: message.displayText } : {}),
      attachments: [],
      contextAttachments: [],
      resolvedAttachments: [],
      ...(message.plainPrompt || message.pendingInputAnswerItemId
        ? {
          metadata: {
            ...(message.plainPrompt ? { plainPrompt: true as const } : {}),
            ...(message.pendingInputAnswerItemId && cardIds.has(message.pendingInputAnswerItemId)
              ? { pendingInputAnswer: { itemId: message.pendingInputAnswerItemId } }
              : {}),
          },
        }
        : {}),
    }));
    for (const steer of steers) {
      const seen = standing.get(steer.steerId);
      if (!seen?.shown || seen.movedAway) deps.emitQueuedSteerRow(managed, steer);
    }
    if (steers.length) managed.usageLimitHeldSteers = [...(managed.usageLimitHeldSteers ?? []), ...steers];
    // On disk before the source drops them: a write that failed, or waits
    // for later, would lose them in a restart here.
    return deps.persistChatState(managed, { fsync: true });
  };

  /** Starts the carried held messages still queued here: behind the chat's running turn, or now. */
  const releaseCarriedHeldMessages = (managed: TManaged, messages: readonly AgentChatCrossMachineHeldMessage[]): void => {
    const held = new Set((managed.usageLimitHeldSteers ?? []).map((steer) => steer.steerId));
    if (messages.some((message) => held.has(message.steerId))) deps.sendArrivedHeldSteers(managed, "cross_machine_handoff");
  };

  /**
   * What a moved chat brings beyond its history, started on the chat here
   * once its arrival turn was handed over (a wake or a queued message ahead
   * of it would reach the chat before its history or brief): its PR watches,
   * and the person's messages a usage limit held. Answers the source's ids of
   * what runs here now; the source drops exactly those. Safe to repeat: the
   * record's receipts (`heldMessagesQueuedAt`, `startedPrWatchIds`) answer
   * for what an earlier try started, so a retry neither queues a message
   * twice nor restarts a watch the person stopped or changed since. Throws
   * when the held messages or their receipt could not be saved, before any
   * of them starts; the accept is retried.
   */
  const startCarriedArrivalWork = async (
    capsule: AgentChatCrossMachineHandoffCapsule,
    sessionId: string,
    record: CrossMachineHandoffRecord | null,
  ): Promise<{ prWatchIds: string[]; heldMessageIds: string[]; record: CrossMachineHandoffRecord | null }> => {
    // First, so a queue that can't be saved fails the accept before any watch starts.
    const heldMessages = capsule.heldMessages ?? [];
    if (heldMessages.length) {
      const managed = deps.ensureManagedSession(sessionId);
      if (!record?.heldMessagesQueuedAt) {
        if (!queueCarriedHeldMessages(managed, heldMessages)) {
          throw new Error("Couldn't save the queued messages that moved with this chat. Retry when storage is available.");
        }
        // Saved with them: an earlier move's note of messages settled away
        // from this chat (`settledMovedSteers`) must not drop them at a load.
        deps.settledMovedSteers.clear(sessionId);
        // The receipt before any of them starts: one that can't be saved
        // fails the accept with nothing sent here (the source keeps them and
        // may still run them), and the retry finds them queued.
        if (record) {
          record = { ...record, heldMessagesQueuedAt: nowIso(), updatedAt: nowIso() };
          deps.persistHandoffRecord(record);
        }
      }
      // A retry too: a restart between the receipt and here left them queued.
      releaseCarriedHeldMessages(managed, heldMessages);
    }
    const started = new Set(record?.startedPrWatchIds ?? []);
    const prWatchIds: string[] = [];
    for (const watch of capsule.prWatches ?? []) {
      if (!started.has(watch.id)) {
        if (!prService || !await prService.startMovedChatWatch(sessionId, watch)) continue;
        started.add(watch.id);
        if (record) {
          record = { ...record, startedPrWatchIds: [...started], updatedAt: nowIso() };
          deps.persistHandoffRecord(record);
        }
      }
      prWatchIds.push(watch.id);
    }
    return { prWatchIds, heldMessageIds: heldMessages.map((message) => message.steerId), record };
  };

  /**
   * A move continued: the PR watches the destination started stop here. Any
   * it did not start stay parked here until the chat comes back, and this
   * copy says so: an agent driving that PR would otherwise wait for a wake
   * that never comes. `carriedIds` is absent from an older destination.
   */
  const settleMovedPrWatches = (sessionId: string, carriedIds: readonly string[] | undefined): void => {
    if (!prService) return;
    let keptPrNumbers: number[];
    try {
      keptPrNumbers = prService.stopMovedChatWatches(sessionId, carriedIds ?? []).keptPrNumbers;
    } catch (error) {
      logger.warn("agent_chat.cross_machine_pr_watch_stop_failed", { sessionId, error: getErrorMessage(error) });
      return;
    }
    const managed = keptPrNumbers.length ? deps.tryManagedSession(sessionId) : null;
    if (!managed) return;
    const machine = deps.movedToMachineName(sessionId);
    const prs = keptPrNumbers.map((prNumber) => `#${prNumber}`).join(", ");
    const why = carriedIds ? `${machine} couldn't watch it` : `${machine} needs a ${BRAND.NAME} update to take it`;
    deps.emitChatEvent(managed, {
      type: "system_notice",
      noticeKind: "warning",
      message: `PR Watch on ${prs} stays on this machine because ${why}. It picks up again if this chat comes back here.`,
    });
    deps.persistChatState(managed);
  };

  /**
   * A move continued: the held messages the destination queued leave this
   * chat's queue, each queued row saying where it went. Saved durably: a
   * queue restored with them after a restart could run them here too. They
   * are noted first (`settledMovedSteers`), so a save that fails, or a crash
   * before it, still drops them at the chat's next load.
   */
  const settleMovedHeldMessages = (sessionId: string, steerIds: readonly string[]): void => {
    if (!steerIds.length) return;
    const managed = deps.tryManagedSession(sessionId);
    if (!managed) return;
    deps.liftUsageLimitHeldSteers(managed);
    const held = managed.usageLimitHeldSteers ?? [];
    const moved = new Set(steerIds);
    if (!held.some((steer) => moved.has(steer.steerId))) return;
    const machine = deps.movedToMachineName(sessionId);
    deps.settledMovedSteers.add(sessionId, held.filter((steer) => moved.has(steer.steerId)).map((steer) => steer.steerId));
    const kept: QueuedSteer[] = [];
    for (const steer of held) {
      if (!moved.has(steer.steerId)) {
        kept.push(steer);
        continue;
      }
      deps.claimSteerSettlement(managed, steer.steerId);
      deps.settleCancelledSteerRow(managed, steer);
      deps.emitChatEvent(managed, {
        type: "system_notice",
        noticeKind: "info",
        steerId: steer.steerId,
        message: `Queued message moved to ${machine}.`,
      });
    }
    if (kept.length) managed.usageLimitHeldSteers = kept;
    else delete managed.usageLimitHeldSteers;
    if (deps.persistChatState(managed, { fsync: true })) {
      deps.settledMovedSteers.clear(sessionId);
    } else {
      logger.warn("agent_chat.cross_machine_held_settle_unsaved", { sessionId, count: held.length - kept.length });
    }
  };

  return {
    crossMachinePrWatches,
    crossMachineHeldMessages,
    startCarriedArrivalWork,
    settleMovedPrWatches,
    settleMovedHeldMessages,
  };
}
