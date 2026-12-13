/**
 * Passing things on to a chat that moved to another machine, from the copy it
 * left here: a child's report, a scout's answer or an "awaiting you" notice
 * (`forwardToMovedParent`), or a message DAEX wrote for it, such as a chat
 * wait's wake or an automation step's message (`passMessageToMovedChat`).
 *
 * Each travels through the brain's durable outbox with the move's forwarding
 * token (`rememberMovedParentWakeToken`), which the destination accepts
 * through its moved-parent grant, and counts as passed on only once it is on
 * disk. What can't be passed on, or never arrives, is left on this copy as a
 * warning with the thing itself (`noteNotPassedOn`), so nothing is lost
 * without a trace. Deleting the copy keeps where the chat went
 * (`keepForwardingForDeletedMovedCopy`), so reports still find it.
 */
import { BRAND } from "../../../shared/brand";
import { cutTextAtCodePoint } from "../../../shared/codePointText";
import type { CrossMachineMoveLock } from "../../../shared/crossMachineMoveLock";
import { foreignCallerSessionId } from "../../../shared/runtimeClientNames";
import type { AgentChatEventMetadata, AgentChatNoticeDetail } from "../../../shared/types/chat";
import type { Logger } from "../logging/logger";
import { messageSourceNote } from "./agentRelayNote";
import { foreignMachineSegment, parseBotAskChildSessionId } from "./botAskRelay";
import {
  EXTERNAL_WAKE_TEXT_MAX,
  LOCAL_HOST_MESSAGE_TURN_ID,
  externalChatContext,
  getExternalParentRouter,
  hostMessageWake,
  movedParentWakeToken,
  rememberDeletedMovedCopy,
  rememberExternalChat,
  rememberForwardedParentWakeToken,
  type ExternalParentWake,
  type ExternalWakeUndeliveredReason,
  type HostForwardReason,
} from "./externalChats";

/**
 * `unsaved`: the router could not put it on disk, so the caller writes and
 * acknowledges nothing, and its own queued copy is tried again. A restart
 * must never find this copy's notice and take the thing as passed on.
 * `not_forwardable`: no target, token or router (an older destination, a move
 * from before forwarding existed, no brain router), or too long for the wire.
 */
export type MovedChatForwardResult = "forwarded" | "not_forwardable" | "unsaved";

/**
 * What passing DAEX's own message to a chat came to (`passMessageToMovedChat`):
 * a forward's result, `queued` while its move is being sent, or `not_moved`
 * when the chat is here and the caller sends it as usual.
 */
export type PassMessageToMovedChatResult = MovedChatForwardResult | "queued" | "not_moved";

/** What a warning on a moved chat's old copy calls the thing it holds. */
export type NotPassedOnNoun = "report" | "answer" | "message" | "notice";

export function notPassedOnNoun(wake: Pick<ExternalParentWake, "childSessionId" | "notice" | "hostReason">): NotPassedOnNoun {
  if (wake.hostReason) return "message";
  if (parseBotAskChildSessionId(wake.childSessionId)) return "answer";
  return wake.notice ? "notice" : "report";
}

/**
 * `hostMessageWake` for the brain's outbox here alone, with no wire limit: a
 * message longer than the wire keeps, queued whole while its chat's move is
 * being sent. Its turn id marks it (`isLocalOnlyHostMessage`), so it is
 * delivered here if the move fails and never passed on, where it would
 * arrive cut.
 */
function localHostMessageWake(input: Parameters<typeof hostMessageWake>[0]): Omit<ExternalParentWake, "parentSessionId"> | null {
  const wake = hostMessageWake({ ...input, text: "" });
  if (!wake) return null;
  const summary = cutTextAtCodePoint(input.text, 1_000);
  return {
    ...wake,
    summary,
    spawnCompletion: { ...wake.spawnCompletion, childTurnId: LOCAL_HOST_MESSAGE_TURN_ID, summary },
    wakeText: input.text,
  };
}

/** A host message that must not travel: queued here alone, or longer than the wire keeps. */
function isLocalOnlyHostMessage(wake: Pick<ExternalParentWake, "hostReason" | "wakeText" | "spawnCompletion">): boolean {
  return Boolean(wake.hostReason)
    && (wake.spawnCompletion.childTurnId === LOCAL_HOST_MESSAGE_TURN_ID || wake.wakeText.length > EXTERNAL_WAKE_TEXT_MAX);
}

/** The moved chat as this machine names it (`remote:<machine>:<chat>`), with the move's forwarding token; null when the move could never forward. */
function movedChatForwardTarget(
  sourceSessionId: string,
  lock: CrossMachineMoveLock,
): { movedChatId: string; machineKey: string; sessionId: string; wakeToken: string | null } | null {
  const machineKey = lock.targetMachineKey?.trim() || "";
  const sessionId = lock.targetSessionId?.trim() || "";
  if (!machineKey || !sessionId || sessionId === "unknown") return null;
  const movedChatId = foreignCallerSessionId(foreignMachineSegment(machineKey), sessionId);
  if (!movedChatId) return null;
  return { movedChatId, machineKey, sessionId, wakeToken: movedParentWakeToken(sourceSessionId, sessionId) };
}

export function createMovedChatForwarding(deps: {
  /** The project root of this chat service (the child's root on a host message). */
  projectRoot: string;
  logger: Pick<Logger, "info" | "warn">;
  /** The chat's move lock, noting a moved-away hold once per path. */
  moveLock: (sessionId: string, path: "chat_wait" | "message_session") => CrossMachineMoveLock | null;
  /** The chat's move lock, read quietly (a chat being deleted). */
  readMoveLock: (sessionId: string) => CrossMachineMoveLock | null;
  /** The chat's move to another machine is being sent right now. */
  moveSending: (sessionId: string) => boolean;
  /** A warning on a chat here; nothing for one that is gone. */
  emitWarning: (sessionId: string, message: string, detail?: AgentChatNoticeDetail) => void;
}) {
  const { logger } = deps;

  /**
   * Pass a report, a scout's answer or an "awaiting you" notice on to a chat
   * that moved to another machine. The destination dedupes a repeat by the
   * child's turn id; `forwardedFrom` lets the outbox warn this copy if it
   * never arrives.
   */
  const forwardToMovedParent = (
    parentSessionId: string,
    lock: CrossMachineMoveLock,
    wake: Omit<ExternalParentWake, "parentSessionId">,
  ): MovedChatForwardResult => {
    const logMeta = {
      parentSessionId,
      childSessionId: wake.childSessionId,
      childTurnId: wake.spawnCompletion.childTurnId ?? null,
      ...(wake.notice ? { notice: wake.notice } : {}),
    };
    // A message DAEX wrote that is longer than the wire keeps (queued here
    // whole while the move was sent): left whole on this copy, never cut there.
    if (isLocalOnlyHostMessage(wake)) {
      logger.info("agent_chat.moved_parent_forward_skipped", { ...logMeta, reason: "too_long" });
      return "not_forwardable";
    }
    const target = movedChatForwardTarget(parentSessionId, lock);
    if (!target) {
      logger.info("agent_chat.moved_parent_forward_skipped", { ...logMeta, reason: "missing_target" });
      return "not_forwardable";
    }
    const router = getExternalParentRouter();
    if (!target.wakeToken || !router) {
      logger.info("agent_chat.moved_parent_forward_skipped", {
        ...logMeta,
        targetMachineKey: target.machineKey,
        targetSessionId: target.sessionId,
        reason: !target.wakeToken ? "missing_wake_token" : "no_router",
      });
      return "not_forwardable";
    }
    rememberExternalChat(target.movedChatId, {
      scope: null,
      machineKey: target.machineKey,
      machineName: lock.targetMachineName,
      permissionLevel: null,
    });
    rememberForwardedParentWakeToken(target.movedChatId, target.wakeToken);
    const routed = router.route({ ...wake, parentSessionId: target.movedChatId }, { durable: true, forwardedFrom: parentSessionId });
    logger.info("agent_chat.moved_parent_forward_queued", {
      ...logMeta,
      targetMachineKey: target.machineKey,
      targetSessionId: target.sessionId,
      routed,
    });
    return routed ? "forwarded" : "unsaved";
  };

  /**
   * One warning on a moved chat's old copy for something DAEX could not pass
   * on to the chat there, with the thing itself. `not_forwardable`: it was
   * never sent; the others: it was sent and never arrived.
   */
  const noteNotPassedOn = (sessionId: string, input: {
    text: string;
    noun: NotPassedOnNoun;
    machineName: string | null;
    reason: "not_forwardable" | ExternalWakeUndeliveredReason;
    detail?: AgentChatNoticeDetail;
  }): void => {
    const where = input.machineName?.trim() || "the machine it moved to";
    const lead: Record<typeof input.reason, string> = {
      not_forwardable: `This chat continues on ${where}, and ${BRAND.NAME} couldn't pass this ${input.noun} on there:`,
      gave_up: `${BRAND.NAME} couldn't reach this chat on ${where} for a day, so this ${input.noun} never got there:`,
      refused: `${where} didn't accept this ${input.noun} for this chat:`,
      parent_gone: `This chat is no longer on ${where}, so this ${input.noun} never got there:`,
    };
    deps.emitWarning(sessionId, `${lead[input.reason]}\n\n${input.text}`, input.detail);
  };

  /**
   * A message DAEX would send this chat (a chat wait's wake or queued prompt,
   * an automation step's message), when the chat continues on another
   * machine: passed on there as a host-message wake (`hostMessageWake`), once
   * per `forwardId`. Who queued it (`messageSourceNote`) travels in the text,
   * since the metadata that says so stays here. One that can't be passed on,
   * including one longer than the wire keeps, is left whole on this copy.
   * While the move is being sent it is `queued` in the brain's outbox, which
   * holds it until the move ends, then passes it on, or delivers it here if
   * the move failed; one longer than the wire keeps is queued whole and,
   * once moved, left on this copy. `not_moved`: the chat is here; send it as
   * usual.
   */
  const passMessageToMovedChat = (input: {
    sessionId: string;
    reason: HostForwardReason;
    forwardId: string;
    text: string;
    metadata?: AgentChatEventMetadata | null;
  }): PassMessageToMovedChatResult => {
    const lock = deps.moveLock(input.sessionId, input.reason === "chat_wait" ? "chat_wait" : "message_session");
    const sending = !lock && deps.moveSending(input.sessionId);
    if (!lock && !sending) return "not_moved";
    // No "read that chat" pointer: the sender's chat is not on that machine.
    const sourceNote = messageSourceNote(input.metadata, (id) => externalChatContext(id)?.machineName, { readHint: false });
    const text = sourceNote ? `${sourceNote}\n\n${input.text}` : input.text;
    const wakeInput = { reason: input.reason, forwardId: input.forwardId, text, title: BRAND.NAME, projectRoot: deps.projectRoot };
    const wake = hostMessageWake(wakeInput);
    if (!lock) {
      // Only for the outbox here: one too long for the wire goes in whole.
      const queued = wake ?? localHostMessageWake(wakeInput);
      // No outbox: the caller's own retry runs.
      if (!queued) return "unsaved";
      return getExternalParentRouter()?.queueLocal?.({ ...queued, parentSessionId: input.sessionId }) === true ? "queued" : "unsaved";
    }
    const forwarded = wake ? forwardToMovedParent(input.sessionId, lock, wake) : "not_forwardable";
    if (forwarded === "not_forwardable") {
      noteNotPassedOn(input.sessionId, { text, noun: "message", machineName: lock.targetMachineName, reason: "not_forwardable" });
    }
    return forwarded;
  };

  /**
   * The old copy of a chat (or CLI) that continues on another machine is
   * being deleted: deleting it must not stop reports reaching the chat. Where
   * it went is kept (`rememberDeletedMovedCopy`), so its children here report
   * there and reports still on their way to the copy are passed on (the
   * brain's router). Nothing is kept for a move that could never forward.
   */
  const keepForwardingForDeletedMovedCopy = (sessionId: string): void => {
    const lock = deps.readMoveLock(sessionId);
    const target = lock ? movedChatForwardTarget(sessionId, lock) : null;
    if (!lock || !target?.wakeToken) return;
    const saved = rememberDeletedMovedCopy(sessionId, {
      movedChatId: target.movedChatId,
      machineKey: target.machineKey,
      machineName: lock.targetMachineName,
      wakeToken: target.wakeToken,
      projectRoot: deps.projectRoot,
    });
    const meta = { sessionId, targetMachineKey: target.machineKey, targetSessionId: target.sessionId };
    if (saved) {
      logger.info("agent_chat.deleted_moved_copy_kept_forwarding", meta);
    } else {
      // This process still forwards; a restart before the next save lands forgets where the chat went.
      logger.warn("agent_chat.moved_copy_forwarding_unsaved", meta);
    }
  };

  return { forwardToMovedParent, noteNotPassedOn, passMessageToMovedChat, keepForwardingForDeletedMovedCopy };
}
