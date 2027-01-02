/**
 * A child's blocking card (a question, an approval), shown in its parent's
 * composer on another machine, and the person's answer on its way back.
 *
 * Both travel as `machines.deliverWake`, the one method machines already use
 * to talk about a child, authenticated by the child's wake token. A brain that
 * predates cards finds no wake in the payload and answers "refused": the
 * parent then has the plain "the child waits on you" notice, as before.
 *
 * Best effort: nothing here blocks the child, and a parent's machine that is
 * asleep or offline is never started for a card.
 */
import type {
  ExternalChildPendingInputEvent,
  ExternalWakeDeliveryResult,
} from "../../../../desktop/src/main/services/chat/externalChats";
import { mirroredChildCardItemId } from "../../../../desktop/src/main/services/chat/scoutMirroredChildCards";
import type { AgentChatRespondToInputArgs, PendingInputKind } from "../../../../desktop/src/shared/types";
import { errorMessage, isRecord } from "../account/machineBridge";

type OpenEvent = Extract<ExternalChildPendingInputEvent, { kind: "open" }>;
type ResolvedEvent = Extract<ExternalChildPendingInputEvent, { kind: "resolved" }>;

/** A card as it travels: the receiver fills in its own parent id, and no folder of the child's machine goes along. */
export type RemoteCard =
  | Omit<OpenEvent, "parentSessionId" | "childProjectRoot">
  | Omit<ResolvedEvent, "parentSessionId">;

export type RemoteCardPayload = {
  parentChatSessionId: string;
  wakeToken: string;
  /** The child's machine, for a parent that started it before that machine existed. */
  fromMachineKey: string | null;
  card: RemoteCard;
  /** Marks it as a notice, so it never starts a sleeping computer (`deliverWake`). */
  wake: { notice: "awaiting_user" };
};

export type RemoteCardAnswer = {
  childSessionId: string;
  childItemId: string;
  response: Pick<AgentChatRespondToInputArgs, "decision" | "answers" | "responseText">;
};

/** No `wake`: a person's answer is work, so it may start the child's sleeping computer. */
export type RemoteCardAnswerPayload = {
  parentChatSessionId: string;
  wakeToken: string;
  cardAnswer: RemoteCardAnswer;
};

const MAX_CARD_BYTES = 256 * 1024;
const FIRST_RETRY_MS = 30_000;
const MAX_RETRY_MS = 5 * 60_000;
/** An open card is told again this often, so a parent machine that restarted shows it again. */
export const REPEAT_OPEN_MS = 5 * 60_000;
/** A resolution nobody took for this long is dropped: the child's own report closes the card too. */
const RESOLVED_GIVE_UP_MS = 24 * 60 * 60_000;

const CARD_KINDS: ReadonlySet<string> = new Set<PendingInputKind>([
  "approval", "question", "structured_question", "permissions", "plan_approval", "model_selection",
]);
const EVENT_KINDS: ReadonlySet<string> = new Set<OpenEvent["eventKind"]>(["command", "tool_call", "file_change"]);
const RESOLUTIONS: ReadonlySet<string> = new Set<ResolvedEvent["resolution"]>(["accepted", "declined", "cancelled"]);
const DECISIONS: ReadonlySet<string> = new Set<NonNullable<AgentChatRespondToInputArgs["decision"]>>([
  "accept", "accept_for_session", "decline", "cancel",
]);

const text = (value: unknown): string => (typeof value === "string" ? value.trim() : "");

function readAnswers(value: unknown): Record<string, string | string[]> | null {
  if (!isRecord(value)) return null;
  const answers = Object.entries(value).filter((entry): entry is [string, string | string[]] =>
    typeof entry[1] === "string" || (Array.isArray(entry[1]) && entry[1].every((item) => typeof item === "string")));
  return Object.fromEntries(answers);
}

/** A card another machine sent, or null when it is not one this build can show. */
export function readRemoteCard(value: unknown): RemoteCard | null {
  if (!isRecord(value) || JSON.stringify(value).length > MAX_CARD_BYTES) return null;
  const childSessionId = text(value.childSessionId);
  const childItemId = text(value.childItemId);
  if (!childSessionId || !childItemId) return null;
  if (value.kind === "resolved") {
    if (!RESOLUTIONS.has(text(value.resolution))) return null;
    const answers = readAnswers(value.answers);
    return {
      kind: "resolved",
      childSessionId,
      childItemId,
      resolution: value.resolution as ResolvedEvent["resolution"],
      ...(answers ? { answers } : {}),
    };
  }
  const request = value.request;
  if (value.kind !== "open" || !EVENT_KINDS.has(text(value.eventKind)) || !isRecord(request)) return null;
  if (!CARD_KINDS.has(text(request.kind)) || !Array.isArray(request.questions)) return null;
  if (!request.questions.every((question) => isRecord(question) && typeof question.id === "string" && typeof question.question === "string")) return null;
  // The parent routes an answer by this id: always the child's own, never what the card claims.
  const mirroredId = mirroredChildCardItemId(childSessionId, childItemId);
  return {
    kind: "open",
    childSessionId,
    childItemId,
    ...(text(value.childTurnId) ? { childTurnId: text(value.childTurnId) } : {}),
    ...(value.fromPeer === true ? { fromPeer: true as const } : {}),
    eventKind: value.eventKind as OpenEvent["eventKind"],
    ...(CARD_KINDS.has(text(value.requestKind)) ? { requestKind: value.requestKind as PendingInputKind } : {}),
    description: typeof value.description === "string" ? value.description : "",
    detail: isRecord(value.detail) ? value.detail : null,
    request: { ...request, requestId: mirroredId, itemId: mirroredId } as unknown as OpenEvent["request"],
  };
}

export function readRemoteCardAnswer(value: unknown): RemoteCardAnswer | null {
  if (!isRecord(value) || !isRecord(value.response)) return null;
  const childSessionId = text(value.childSessionId);
  const childItemId = text(value.childItemId);
  if (!childSessionId || !childItemId) return null;
  const { decision, responseText } = value.response;
  if (decision !== undefined && !DECISIONS.has(text(decision))) return null;
  const answers = readAnswers(value.response.answers);
  return {
    childSessionId,
    childItemId,
    // Only what a person can choose: who answered is never the sender's word.
    response: {
      ...(decision !== undefined ? { decision: decision as AgentChatRespondToInputArgs["decision"] } : {}),
      ...(answers ? { answers } : {}),
      ...(typeof responseText === "string" ? { responseText } : {}),
    },
  };
}

type Outgoing = {
  event: ExternalChildPendingInputEvent;
  machineKey: string;
  parentChatSessionId: string;
  attempts: number;
  queuedAt: number;
  nextAttemptAt: number;
  sending: boolean;
};

/** The child's side: tells the parent's machine about each card, its latest state last. */
export function createRemoteCardSender(deps: {
  send(machineKey: string, payload: RemoteCardPayload): Promise<ExternalWakeDeliveryResult>;
  tokenOf(childSessionId: string): string | null;
  thisMachineKey(): string | null;
  now(): number;
  logger?: { info(event: string, meta?: Record<string, unknown>): void } | null;
}) {
  const cards = new Map<string, Outgoing>();

  const sendOnce = async (card: Outgoing): Promise<ExternalWakeDeliveryResult> => {
    const { event } = card;
    const wakeToken = deps.tokenOf(event.childSessionId);
    // The create that brings the token may not have returned here yet.
    if (!wakeToken) return "pending";
    const { parentSessionId: _parent, ...rest } = event;
    const { childProjectRoot: _root, ...wire } = rest as typeof rest & { childProjectRoot?: string };
    try {
      return await deps.send(card.machineKey, {
        parentChatSessionId: card.parentChatSessionId,
        wakeToken,
        fromMachineKey: deps.thisMachineKey(),
        card: wire as RemoteCard,
        wake: { notice: "awaiting_user" },
      });
    } catch (error) {
      deps.logger?.info("cross_scope_chats.remote_card_unsent", { childSessionId: event.childSessionId, kind: event.kind, error: errorMessage(error) });
      return "failed";
    }
  };

  const flush = async (key: string): Promise<void> => {
    const card = cards.get(key);
    if (!card || card.sending) return;
    card.sending = true;
    try {
      for (;;) {
        const sent = card.event;
        const result = await sendOnce(card);
        // Answered or closed while it was on its way: that goes next, in order.
        if (cards.get(key) === card && card.event !== sent && result === "delivered") continue;
        if (result === "refused" || result === "parent_gone") {
          deps.logger?.info("cross_scope_chats.remote_card_refused", { childSessionId: sent.childSessionId, result });
          cards.delete(key);
        } else if (result === "delivered") {
          if (sent.kind === "resolved") cards.delete(key);
          card.attempts = 0;
          card.nextAttemptAt = deps.now() + REPEAT_OPEN_MS;
        } else {
          card.attempts += 1;
          card.nextAttemptAt = deps.now() + Math.min(MAX_RETRY_MS, FIRST_RETRY_MS * 2 ** (card.attempts - 1));
          if (card.event.kind === "resolved" && deps.now() - card.queuedAt > RESOLVED_GIVE_UP_MS) cards.delete(key);
        }
        return;
      }
    } finally {
      card.sending = false;
    }
  };

  return {
    push(event: ExternalChildPendingInputEvent, target: { machineKey: string; parentChatSessionId: string }): void {
      const key = `${event.childSessionId}\0${event.childItemId}`;
      const known = cards.get(key);
      if (event.kind === "open" && JSON.stringify(event).length > MAX_CARD_BYTES) {
        deps.logger?.info("cross_scope_chats.remote_card_too_big", { childSessionId: event.childSessionId });
        return;
      }
      const at = deps.now();
      if (known) Object.assign(known, { event, queuedAt: at, nextAttemptAt: at, attempts: 0 });
      else cards.set(key, { event, ...target, attempts: 0, queuedAt: at, nextAttemptAt: at, sending: false });
      void flush(key);
    },
    /** The parent id an open card went to, by the chat that brought it there. */
    openParentOf(childSessionId: string, childItemId: string): string | null {
      const card = cards.get(`${childSessionId}\0${childItemId}`);
      return card?.event.kind === "open" ? card.event.parentSessionId : null;
    },
    /** Sends what is due: a card that did not arrive, or an open one worth saying again. */
    async retryDue(): Promise<void> {
      await Promise.all([...cards].filter(([, card]) => card.nextAttemptAt <= deps.now()).map(([key]) => flush(key)));
    },
    clear: (): void => cards.clear(),
  };
}
