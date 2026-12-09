/**
 * What a chat moving to another machine carries beyond its history, kept out
 * of agentChatService: its live PR watches and the person's messages a usage
 * limit held in its queue. The source packs the held messages (and refuses a
 * queue that can't travel), the capsule check bounds both, the destination
 * starts them once the arrival turn was handed over, and the source then
 * settles exactly what the destination took.
 */
import { randomUUID } from "node:crypto";
import { BRAND } from "../../../shared/brand";
import { isPlainPromptMessage, parseMessageAuthor } from "../../../shared/messageAuthor";
import type {
  AgentChatCrossMachineHandoffCapsule,
  AgentChatCrossMachineHeldMessage,
  AgentChatEvent,
  AgentChatEventEnvelope,
} from "../../../shared/types";
import type { Logger } from "../logging/logger";
import type { createPrService } from "../prs/prService";
import { getErrorMessage, nowIso } from "../shared/utils";
import type { ManagedChatSession, QueuedSteer } from "./agentChatService";
import type { CrossMachineHandoffRecord } from "./crossMachineHandoffDestination";
import { messageClearsAttentionMarkers } from "./spawnMissionOwnership";

/** How many live PR watches one move carries; any past it stay here, with a notice. */
export const CROSS_MACHINE_PR_WATCH_LIMIT = 20;
/** A watch's told state travels up to this size; past it the destination starts the watch fresh. */
export const CROSS_MACHINE_PR_WATCH_STATE_MAX_CHARS = 64 * 1024;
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
      if (watch.lastToldSummary != null) assertPortableText(watch.lastToldSummary, 500, "PR watch summary", { allowEmpty: true });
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
      heldBytes += Buffer.byteLength(message.text) + Buffer.byteLength(message.displayText ?? "");
    }
    if (heldBytes > CROSS_MACHINE_HELD_MESSAGES_MAX_BYTES) throw new Error("The handoff capsule's queued messages exceed their portable limit.");
  }
}

export type CrossMachineCarriedWorkDeps = {
  prService: Pick<ReturnType<typeof createPrService>, "startMovedChatWatch" | "stopMovedChatWatches"> | null;
  logger: Pick<Logger, "warn">;
  ensureManagedSession: (sessionId: string) => ManagedChatSession;
  tryManagedSession: (sessionId: string) => ManagedChatSession | null;
  /** Messages still on the runtime's queue under a usage limit join the held ones. */
  liftUsageLimitHeldSteers: (managed: ManagedChatSession) => void;
  readTranscriptEnvelopes: (managed: ManagedChatSession) => AgentChatEventEnvelope[];
  /** Writes a held message's `queued` row. */
  emitQueuedSteerRow: (managed: ManagedChatSession, steer: QueuedSteer) => void;
  /** Sends held messages that just joined a chat: behind its running turn, or now. */
  sendArrivedHeldSteers: (managed: ManagedChatSession, reason: string) => void;
  claimSteerSettlement: (managed: ManagedChatSession, steerId: string) => unknown;
  settleCancelledSteerRow: (managed: ManagedChatSession, steer: QueuedSteer) => void;
  emitChatEvent: (managed: ManagedChatSession, event: AgentChatEvent) => void;
  persistChatState: (managed: ManagedChatSession) => unknown;
  persistHandoffRecord: (record: CrossMachineHandoffRecord) => void;
  /** The machine a chat continues on, for a notice on the copy it left. */
  movedToMachineName: (sessionId: string) => string;
};

export function createCrossMachineCarriedWork(deps: CrossMachineCarriedWorkDeps) {
  const { prService, logger } = deps;

  /**
   * The messages a usage limit holds in this chat's queue, as a move to
   * another machine carries them, in order (null when none). Only the
   * person's own text travels: files stay on this machine, and an agent's, a
   * scout's or a guest's message would read as the person's own there, so a
   * queue holding one refuses the move. `sanitized`: `portable` changed a text.
   */
  const crossMachineHeldMessages = (
    managed: ManagedChatSession,
    portable: (text: string) => string,
  ): { messages: AgentChatCrossMachineHeldMessage[]; sanitized: boolean } | null => {
    // Messages still on the runtime's queue under the limit join the held ones.
    deps.liftUsageLimitHeldSteers(managed);
    const held = managed.usageLimitHeldSteers ?? [];
    if (!held.length) return null;
    if (!held.every(isPersonsOwnHeldMessage)) {
      throw new Error(
        "Some of this chat's queued messages can't move to another machine: they have files, or came from an agent, a scout or a guest. Remove them, or switch this chat's model or account so they send here, then move it.",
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
      };
    });
    return { messages, sanitized };
  };

  /**
   * The person's messages a usage limit held on the chat this one moved from
   * (`capsule.heldMessages`), queued here behind the arrival turn, in order,
   * as a local handoff moves them. Each keeps its id, so a fork's imported
   * queued row is the one that reads as sent.
   */
  const queueCarriedHeldMessages = (
    managed: ManagedChatSession,
    messages: readonly AgentChatCrossMachineHeldMessage[],
  ): void => {
    const queued = new Set(
      [...(managed.usageLimitHeldSteers ?? []), ...(managed.runtime?.pendingSteers ?? [])].map((steer) => steer.steerId),
    );
    const shown = new Set(deps.readTranscriptEnvelopes(managed).flatMap(({ event }) =>
      event.type === "user_message" && event.steerId ? [event.steerId] : []));
    const steers = messages.filter((message) => !queued.has(message.steerId)).map((message): QueuedSteer => ({
      steerId: message.steerId,
      uuid: randomUUID(),
      text: message.text,
      ...(message.displayText !== undefined ? { displayText: message.displayText } : {}),
      attachments: [],
      contextAttachments: [],
      resolvedAttachments: [],
      ...(message.plainPrompt ? { metadata: { plainPrompt: true as const } } : {}),
    }));
    if (!steers.length) return;
    for (const steer of steers) {
      if (!shown.has(steer.steerId)) deps.emitQueuedSteerRow(managed, steer);
    }
    managed.usageLimitHeldSteers = [...(managed.usageLimitHeldSteers ?? []), ...steers];
    deps.persistChatState(managed);
    deps.sendArrivedHeldSteers(managed, "cross_machine_handoff");
  };

  /**
   * What a moved chat brings beyond its history, started on the chat here
   * once its arrival turn was handed over (a wake or a queued message ahead
   * of it would reach the chat before its history or brief): its PR watches,
   * and the person's messages a usage limit held. Answers the source's ids of
   * what runs here now; the source drops exactly those. Safe to repeat: a
   * watch already running is only counted, and `heldMessagesQueuedAt` keeps
   * the messages from being queued twice.
   */
  const startCarriedArrivalWork = async (
    capsule: AgentChatCrossMachineHandoffCapsule,
    sessionId: string,
    record: CrossMachineHandoffRecord | null,
  ): Promise<{ prWatchIds: string[]; heldMessageIds: string[]; record: CrossMachineHandoffRecord | null }> => {
    const prWatchIds: string[] = [];
    for (const watch of capsule.prWatches ?? []) {
      if (prService && await prService.startMovedChatWatch(sessionId, watch)) prWatchIds.push(watch.id);
    }
    const heldMessages = capsule.heldMessages ?? [];
    if (heldMessages.length && !record?.heldMessagesQueuedAt) {
      queueCarriedHeldMessages(deps.ensureManagedSession(sessionId), heldMessages);
      if (record) {
        record = { ...record, heldMessagesQueuedAt: nowIso(), updatedAt: nowIso() };
        deps.persistHandoffRecord(record);
      }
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
   * chat's queue, each queued row saying where it went.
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
    deps.persistChatState(managed);
  };

  return {
    crossMachineHeldMessages,
    startCarriedArrivalWork,
    settleMovedPrWatches,
    settleMovedHeldMessages,
  };
}
