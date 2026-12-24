import type {
  AgentChatApprovalDecision,
  AgentChatEventEnvelope,
  AgentChatTurnRecoveryAction,
  PendingInputRequest,
} from "../../../shared/types";
import {
  ownQuestionValue,
  QUESTION_SKIPPED_FOR_REPLY_ANSWER,
  splitAnswerForQuestion,
} from "../../../shared/pendingInputAnswers";
import { STALE_TURN_CODE } from "../../../shared/chatTranscript";
import { registerAccountOwnedCache } from "../../state/accountOwnedCaches";

/**
 * Exact pre-serialization `AskQuestionComposer` UI state captured at submit
 * time so a failed optimistic close restores exact picks, notes, and active
 * page even when a typed note matches another option's value.
 */
export type AskQuestionDraftState = {
  picksById: Record<string, string[]>;
  notesById: Record<string, string>;
  page: number;
};

/**
 * The user's submitted decision and draft payload for a pending-input card
 * closed optimistically at 0 ms. Held alongside the in-flight promise so that
 * if waking the computer or delivering the response fails, the card reopens
 * atomically with the exact picked answers / typed note / plan action intact
 * and its retry error shown inline.
 */
export type PendingInputSubmittedDraft = {
  decision: AgentChatApprovalDecision;
  answers?: Record<string, string | string[]>;
  askQuestionState?: AskQuestionDraftState | null;
  responseText?: string | null;
  planAction?: "new_chat" | null;
  errorMessage?: string | null;
};

type ClosingEntry = {
  sessionId: string;
  itemId: string;
  closed: Promise<boolean>;
  startedAtMs: number;
  draft: PendingInputSubmittedDraft | null;
  failureMessage: string | null;
};

/**
 * Atomic snapshot for `useSyncExternalStore`. Keeping `closing` (cards hidden
 * while their response is in flight) and `restored` (drafts + error messages
 * for cards whose delivery failed) in one immutable snapshot guarantees that a
 * failed optimistic close reopens the card and populates its restored draft on
 * the exact same render frame, with zero empty-card flash.
 */
export type ClosingInputsSnapshot = {
  readonly closing: ReadonlyMap<string, ClosingEntry>;
  readonly restored: ReadonlyMap<string, PendingInputSubmittedDraft>;
  /** Answers the host took, until the agent's turn ends: the transcript receipt's live half. */
  readonly answers: ReadonlyMap<string, CardAnswerEntry>;
  /** Clicks on turn-health cards (Restart, Keep waiting, Resume), keyed by card. */
  readonly recoveries: ReadonlyMap<string, TurnRecoveryClick>;
};

const EMPTY_SNAPSHOT: ClosingInputsSnapshot = {
  closing: new Map(),
  restored: new Map(),
  answers: new Map(),
  recoveries: new Map(),
};

let snapshot: ClosingInputsSnapshot = EMPTY_SNAPSHOT;
const listeners = new Set<() => void>();

const inputKey = (sessionId: string, itemId: string): string => `${sessionId}\u0000${itemId}`;

function publish(next: ClosingInputsSnapshot): void {
  snapshot = next;
  for (const listener of listeners) listener();
}

/**
 * Whether submitting a response to a pending-input card should hide it at 0 ms
 * and show the chat as working immediately while delivery (and any cloud wake)
 * runs in the background.
 *
 * Interactive native cards that validate credentials, OAuth flows, or computer
 * removals on the host stay open on accept so their immediate validation errors
 * stay inline; declining or cancelling any card, and answering any AskUserQuestion,
 * plan approval (including "Implement in a new chat"), approval, or typed-note
 * card closes optimistically at 0 ms and restores its draft on failure.
 */
export function shouldOptimisticallyClosePendingInput(args: {
  decision: AgentChatApprovalDecision;
  isNativeInputCard?: boolean;
  hasSecretQuestion?: boolean;
  inlineError?: boolean;
  planAction?: "new_chat" | null;
}): boolean {
  if (args.decision === "decline" || args.decision === "cancel") return true;
  if (args.isNativeInputCard || args.hasSecretQuestion) return false;
  // Non-native inline-error actions (e.g. `planAction: "new_chat"`) close at 0 ms
  // and restore their inline error on failure; unknown inline-error cards stay open.
  if (args.inlineError && !args.planAction) return false;
  return true;
}

/**
 * Hides the card at 0 ms until `answer` settles. `answer` resolves `true` when
 * delivered (or when the card already closed remotely) and `false` when it did
 * not go through and must reopen with its saved draft and error message.
 */
export function closePendingInputWhile(
  sessionId: string,
  itemId: string,
  answer: Promise<boolean>,
  options?: {
    draft?: PendingInputSubmittedDraft | null;
    startedAtMs?: number;
  },
): void {
  const key = inputKey(sessionId, itemId);
  const entry: ClosingEntry = {
    sessionId,
    itemId,
    closed: answer,
    startedAtMs: options?.startedAtMs ?? Date.now(),
    draft: options?.draft ?? null,
    failureMessage: null,
  };
  const nextClosing = new Map(snapshot.closing).set(key, entry);
  const nextRestored = snapshot.restored.has(key)
    ? (() => {
        const copy = new Map(snapshot.restored);
        copy.delete(key);
        return copy;
      })()
    : snapshot.restored;
  publish({ ...snapshot, closing: nextClosing, restored: nextRestored });

  const settle = (went: boolean) => {
    if (snapshot.closing.get(key) !== entry) return;
    const settledClosing = new Map(snapshot.closing);
    settledClosing.delete(key);
    const settledRestored = new Map(snapshot.restored);
    if (went) {
      settledRestored.delete(key);
    } else if (entry.draft || entry.failureMessage) {
      settledRestored.set(key, {
        ...(entry.draft ?? { decision: "accept" }),
        errorMessage: entry.failureMessage ?? entry.draft?.errorMessage ?? null,
      });
    }
    publish({ ...snapshot, closing: settledClosing, restored: settledRestored });
  };

  void answer.then(settle, () => settle(false));
}

/**
 * Attaches the failure message to an in-flight optimistic close right before
 * its promise resolves `false`, so the atomic reopen carries both the draft
 * and the inline error message on the same render.
 */
export function recordClosingPendingInputFailure(
  sessionId: string,
  itemId: string,
  errorMessage: string,
): void {
  const entry = snapshot.closing.get(inputKey(sessionId, itemId));
  if (entry) entry.failureMessage = errorMessage;
}

/**
 * One card answer, from the click until the agent's turn after it ends. The
 * composer and the transcript receipt both read it, so the two never
 * disagree about where an answer is: sending, sent (the host took it), the
 * agent continuing (its first event after), or failed (the card reopened
 * with its draft, `restored`).
 *
 * The timing marks are the breadcrumbs for "a click changes the screen at
 * once": click → card closed (the next frame) → host accepted → the
 * provider's first event after.
 */
export type CardAnswerEntry = {
  sessionId: string;
  itemId: string;
  decision: AgentChatApprovalDecision;
  clickedAtMs: number;
  closedAtMs: number | null;
  hostAcceptedAtMs: number | null;
  firstEventAtMs: number | null;
  /** The first provider event after the click, for the breadcrumb. */
  firstEventType: string | null;
  /** The agent's turn ended; it can land before the host's reply does. */
  turnEnded: boolean;
  /** The breadcrumb was written. */
  logged: boolean;
};

export type CardAnswerPhase = "sending" | "sent" | "continuing" | "failed";

type CardAnswerTimingLog = (event: string, payload: Record<string, unknown>) => void;
let logCardAnswerTiming: CardAnswerTimingLog = () => {};

/** Where the timing breadcrumbs go (the renderer debug log); set once by the pane. */
export function setCardAnswerTimingLog(log: CardAnswerTimingLog): void {
  logCardAnswerTiming = log;
}

const nowMs = (): number => (typeof performance !== "undefined" ? performance.now() : Date.now());

function putAnswer(key: string, entry: CardAnswerEntry): void {
  publish({ ...snapshot, answers: new Map(snapshot.answers).set(key, entry) });
}

/**
 * The person clicked an answer. Records the click and, on the next frame, the
 * moment the screen changed (the card closed or showed its busy state).
 */
export function beginCardAnswer(sessionId: string, itemId: string, decision: AgentChatApprovalDecision): void {
  const key = inputKey(sessionId, itemId);
  const entry: CardAnswerEntry = {
    sessionId,
    itemId,
    decision,
    clickedAtMs: nowMs(),
    closedAtMs: null,
    hostAcceptedAtMs: null,
    firstEventAtMs: null,
    firstEventType: null,
    turnEnded: false,
    logged: false,
  };
  putAnswer(key, entry);
  const markClosed = () => {
    const current = snapshot.answers.get(key);
    if (!current || current.clickedAtMs !== entry.clickedAtMs || current.closedAtMs != null) return;
    putAnswer(key, { ...current, closedAtMs: nowMs() });
  };
  if (typeof requestAnimationFrame === "function") requestAnimationFrame(markClosed);
  else markClosed();
}

/** The host took the answer; the receipt says Sent. */
export function markCardAnswerAccepted(sessionId: string, itemId: string): void {
  const key = inputKey(sessionId, itemId);
  const current = snapshot.answers.get(key);
  if (!current || current.hostAcceptedAtMs != null) return;
  const answers = new Map(snapshot.answers);
  reconcileAnswer(answers, key, { ...current, hostAcceptedAtMs: nowMs() });
  publish({ ...snapshot, answers });
}

/**
 * Writes the breadcrumb once both halves are known (the host took the answer,
 * and the agent moved), and ends the live phase once the turn ended. The two
 * halves arrive in either order: provider events and the answer's reply travel
 * separately, over a remote connection especially.
 */
function reconcileAnswer(answers: Map<string, CardAnswerEntry>, key: string, entry: CardAnswerEntry): void {
  let next = entry;
  if (next.hostAcceptedAtMs != null && next.firstEventAtMs != null && !next.logged) {
    logCardAnswerTiming("agent_chat.card_answer_timing", {
      sessionId: next.sessionId,
      itemId: next.itemId,
      decision: next.decision,
      firstEvent: next.firstEventType,
      clickToClosedMs: next.closedAtMs == null ? null : Math.round(next.closedAtMs - next.clickedAtMs),
      clickToHostAcceptedMs: Math.round(next.hostAcceptedAtMs - next.clickedAtMs),
      clickToFirstEventMs: Math.round(next.firstEventAtMs - next.clickedAtMs),
    });
    next = { ...next, logged: true };
  }
  if (next.hostAcceptedAtMs != null && next.turnEnded) answers.delete(key);
  else answers.set(key, next);
}

/** The answer did not go through: the card reopens with its draft (`restored`), which says why. */
export function dropCardAnswer(sessionId: string, itemId: string): void {
  const key = inputKey(sessionId, itemId);
  if (!snapshot.answers.has(key)) return;
  const answers = new Map(snapshot.answers);
  answers.delete(key);
  publish({ ...snapshot, answers });
}

/**
 * An event for the chat arrived. The first provider event after the click
 * moves the receipt to "continuing" once the host took the answer, and the
 * turn's end (`done`) ends the live phase so the receipt shows the card's
 * final outcome. Either can come before the host's reply; `reconcileAnswer`
 * settles them when it lands.
 */
export function noteCardAnswerChatEvent(sessionId: string, eventType: string): void {
  if (!snapshot.answers.size) return;
  const providerEvent = CARD_ANSWER_PROVIDER_EVENTS.has(eventType);
  const turnEnded = eventType === "done";
  if (!providerEvent && !turnEnded) return;
  let answers: Map<string, CardAnswerEntry> | null = null;
  for (const [key, entry] of snapshot.answers) {
    if (entry.sessionId !== sessionId) continue;
    const firstEvent = entry.firstEventAtMs == null;
    if (!firstEvent && !turnEnded) continue;
    answers ??= new Map(snapshot.answers);
    reconcileAnswer(answers, key, {
      ...entry,
      ...(firstEvent ? { firstEventAtMs: nowMs(), firstEventType: eventType } : {}),
      turnEnded: entry.turnEnded || turnEnded,
    });
  }
  if (answers) publish({ ...snapshot, answers });
}

/**
 * Settles answers whose turn already ended in the chat's loaded events: a
 * `done` after the card's `pending_input_resolved` receipt. The live feed
 * (`noteCardAnswerChatEvent`) only hears a chat while its pane listens, so a
 * person who left before the turn ended comes back to the saved outcome, not
 * a receipt stuck on Sent or continuing. Read by order, not clocks.
 */
export function settleCardAnswersFromHistory(sessionId: string, events: readonly AgentChatEventEnvelope[]): void {
  if (!snapshot.answers.size) return;
  let answers: Map<string, CardAnswerEntry> | null = null;
  for (const [key, entry] of snapshot.answers) {
    if (entry.sessionId !== sessionId) continue;
    let turnEndedAfter = false;
    let receiptFound = false;
    for (let index = events.length - 1; index >= 0; index -= 1) {
      const event = events[index]!.event;
      if (event.type === "done") turnEndedAfter = true;
      else if (event.type === "pending_input_resolved" && event.itemId === entry.itemId) {
        receiptFound = true;
        break;
      }
    }
    if (!receiptFound || !turnEndedAfter) continue;
    answers ??= new Map(snapshot.answers);
    answers.delete(key);
  }
  if (answers) publish({ ...snapshot, answers });
}

/** Events that show the agent working again after an answer. */
const CARD_ANSWER_PROVIDER_EVENTS: ReadonlySet<string> = new Set([
  "text",
  "reasoning",
  "tool_call",
  "tool_result",
  "file_change",
  "command",
  "plan",
  "activity",
  "web_search",
  "todo_update",
  "subagent_started",
  "subagent.started",
  // The agent asking the next thing is the agent moving on too.
  "approval_request",
  "structured_question",
  "error",
  "done",
]);

/** Where one card's answer is, for the composer and the transcript receipt alike; null when nobody answered it here. */
export function cardAnswerPhase(
  inputs: ClosingInputsSnapshot,
  sessionId: string | null | undefined,
  itemId: string | null | undefined,
): CardAnswerPhase | null {
  if (!sessionId || !itemId) return null;
  const key = inputKey(sessionId, itemId);
  const entry = inputs.answers.get(key);
  if (entry?.hostAcceptedAtMs != null) return entry.firstEventAtMs != null ? "continuing" : "sent";
  if (inputs.closing.has(key) || entry) return "sending";
  if (inputs.restored.get(key)?.errorMessage) return "failed";
  return null;
}

/** A stable `useSyncExternalStore` snapshot. */
export function peekClosingPendingInputs(): ClosingInputsSnapshot {
  return snapshot;
}

export function isPendingInputClosing(
  inputs: ClosingInputsSnapshot,
  sessionId: string,
  itemId: string,
): boolean {
  return inputs.closing.has(inputKey(sessionId, itemId));
}

/** The chat's answers still on their way; each resolves whether it went through. */
export function closingPendingInputsOf(
  inputs: ClosingInputsSnapshot,
  sessionId: string | null | undefined,
): Promise<boolean>[] {
  if (!sessionId) return [];
  const out: Promise<boolean>[] = [];
  for (const entry of inputs.closing.values()) {
    if (entry.sessionId === sessionId) out.push(entry.closed);
  }
  return out;
}

/**
 * Earliest timestamp (epoch ms) of an optimistically-closed card whose answer
 * is still in flight for `sessionId`, driving the live Working timer at 0 ms.
 */
export function closingPendingInputStartedAtMs(
  inputs: ClosingInputsSnapshot,
  sessionId: string | null | undefined,
): number | null {
  if (!sessionId) return null;
  let earliest: number | null = null;
  for (const entry of inputs.closing.values()) {
    if (entry.sessionId !== sessionId) continue;
    if (earliest == null || entry.startedAtMs < earliest) earliest = entry.startedAtMs;
  }
  return earliest;
}

/** Restored draft + error for a card whose previous optimistic close failed. */
export function restoredPendingInputDraft(
  inputs: ClosingInputsSnapshot,
  sessionId: string | null | undefined,
  itemId: string | null | undefined,
): PendingInputSubmittedDraft | null {
  if (!sessionId || !itemId) return null;
  return inputs.restored.get(inputKey(sessionId, itemId)) ?? null;
}

/** Clears a restored draft once the card is dismissed or resolved. */
export function clearRestoredPendingInputDraft(sessionId: string, itemId: string): void {
  const key = inputKey(sessionId, itemId);
  if (!snapshot.restored.has(key)) return;
  const nextRestored = new Map(snapshot.restored);
  nextRestored.delete(key);
  publish({ ...snapshot, restored: nextRestored });
}

/** Drops restored drafts for cards no longer open on sessions owned by `openBySession`. */
export function pruneRestoredPendingInputDrafts(
  openBySession: Readonly<Record<string, readonly { itemId: string }[]>>,
): void {
  if (!snapshot.restored.size) return;
  let changed = false;
  const nextRestored = new Map(snapshot.restored);
  for (const key of snapshot.restored.keys()) {
    const sep = key.indexOf("\u0000");
    if (sep < 0) continue;
    const sessionId = key.slice(0, sep);
    if (!Object.prototype.hasOwnProperty.call(openBySession, sessionId)) continue;
    const itemId = key.slice(sep + 1);
    const stillOpen = (openBySession[sessionId] ?? []).some((entry) => entry.itemId === itemId);
    if (!stillOpen) {
      nextRestored.delete(key);
      changed = true;
    }
  }
  if (changed) publish({ ...snapshot, restored: nextRestored });
}

export function subscribeClosingPendingInputs(listener: () => void): () => void {
  listeners.add(listener);
  return () => {
    listeners.delete(listener);
  };
}

/**
 * Reconstruct `AskQuestionComposer` state (`picksById`, `notesById`, and the
 * active page) from a restored draft (preferring exact pre-serialization
 * `askQuestionState` so a typed note that happens to match another option value
 * never turns into a selection) or from a serialized `answers` payload.
 */
export function hydrateAskQuestionDraft(
  request: Pick<PendingInputRequest, "questions" | "options">,
  restored:
    | Pick<PendingInputSubmittedDraft, "answers" | "askQuestionState">
    | Readonly<Record<string, string | string[]>>
    | null
    | undefined,
): {
  picksById: Record<string, string[]>;
  notesById: Record<string, string>;
  initialPage: number;
} {
  if (!restored) return { picksById: {}, notesById: {}, initialPage: 0 };
  const maxPage = Math.max(request.questions.length - 1, 0);
  const askState = "askQuestionState" in restored
    ? (restored as Pick<PendingInputSubmittedDraft, "askQuestionState">).askQuestionState
    : null;
  if (askState) {
    const picksById: Record<string, string[]> = {};
    const notesById: Record<string, string> = {};
    for (const question of request.questions) {
      const picks = ownQuestionValue(askState.picksById, question.id);
      if (Array.isArray(picks) && picks.length > 0) picksById[question.id] = [...picks];
      const note = ownQuestionValue(askState.notesById, question.id);
      if (typeof note === "string" && note.length > 0) notesById[question.id] = note;
    }
    return {
      picksById,
      notesById,
      initialPage: Math.min(Math.max(askState.page, 0), maxPage),
    };
  }
  const answers = "answers" in restored
    ? (restored as Pick<PendingInputSubmittedDraft, "answers">).answers
    : (restored as Readonly<Record<string, string | string[]>>);
  if (!answers) return { picksById: {}, notesById: {}, initialPage: 0 };
  const picksById: Record<string, string[]> = {};
  const notesById: Record<string, string> = {};
  let lastAnsweredPage = -1;
  request.questions.forEach((question, index) => {
    const raw = ownQuestionValue(answers, question.id);
    if (raw == null) return;
    if (typeof raw === "string" && raw === QUESTION_SKIPPED_FOR_REPLY_ANSWER) return;
    if (Array.isArray(raw) && raw.every((entry) => entry === QUESTION_SKIPPED_FOR_REPLY_ANSWER)) return;
    const { picks, note } = splitAnswerForQuestion(request, question, index, raw);
    if (picks.length > 0) picksById[question.id] = picks;
    if (note.length > 0) notesById[question.id] = note;
    if (picks.length > 0 || note.length > 0) lastAnsweredPage = index;
  });
  return {
    picksById,
    notesById,
    initialPage: lastAnsweredPage >= 0 ? lastAnsweredPage : 0,
  };
}

/**
 * One click on a turn-health card (agentCard `turn_health`): from the click
 * until the host answers, and why it failed if it did. Held here, not in the
 * card, so the busy label and the error survive the card scrolling out of
 * view or remounting. The progress after the host took it is the chat's own
 * `turn_recovery` events, which every device sees.
 */
export type TurnRecoveryClick = {
  sessionId: string;
  turnId: string;
  action: AgentChatTurnRecoveryAction;
  stale?: boolean;
  /** The card reading the click answered; a newer reading starts clean. */
  healthKey: string;
  clickedAtMs: number;
  /** The next frame after the click: when the card showed it. */
  shownAtMs: number | null;
  /** The host answered (either way). */
  settledAtMs: number | null;
  errorMessage: string | null;
};

const MAX_TURN_RECOVERY_CLICKS = 64;

const turnRecoveryKey = (sessionId: string, cardKey: string): string => `${sessionId}\u0000${cardKey}`;

function putTurnRecovery(key: string, entry: TurnRecoveryClick): void {
  const recoveries = new Map(snapshot.recoveries);
  recoveries.delete(key);
  recoveries.set(key, entry);
  while (recoveries.size > MAX_TURN_RECOVERY_CLICKS) {
    const [oldest] = recoveries.keys();
    if (oldest === undefined) break;
    recoveries.delete(oldest);
  }
  publish({ ...snapshot, recoveries });
}

/**
 * Runs one turn-health action: the card shows its in-progress label on this
 * render, an error stays on the card, and the timing breadcrumb
 * (`agent_chat.turn_recovery_timing`: click → shown → host answered) is
 * written once the host answers.
 */
export async function runTurnRecoveryClick<T>(
  args: { sessionId: string; cardKey: string; turnId: string; action: AgentChatTurnRecoveryAction; healthKey: string },
  run: () => Promise<T>,
  failureText: (error: unknown) => string,
): Promise<T | null> {
  const key = turnRecoveryKey(args.sessionId, args.cardKey);
  const current = snapshot.recoveries.get(key);
  if (current && current.settledAtMs == null) return null;
  const entry: TurnRecoveryClick = {
    sessionId: args.sessionId,
    turnId: args.turnId,
    action: args.action,
    healthKey: args.healthKey,
    clickedAtMs: nowMs(),
    shownAtMs: null,
    settledAtMs: null,
    errorMessage: null,
  };
  putTurnRecovery(key, entry);
  const markShown = () => {
    const live = snapshot.recoveries.get(key);
    if (!live || live.clickedAtMs !== entry.clickedAtMs || live.shownAtMs != null) return;
    putTurnRecovery(key, { ...live, shownAtMs: nowMs() });
  };
  if (typeof requestAnimationFrame === "function") requestAnimationFrame(markShown);
  else markShown();
  const settle = (errorMessage: string | null, stale = false) => {
    const live = snapshot.recoveries.get(key);
    if (!live || live.clickedAtMs !== entry.clickedAtMs) return;
    const settledAtMs = nowMs();
    logCardAnswerTiming("agent_chat.turn_recovery_timing", {
      sessionId: live.sessionId,
      turnId: live.turnId,
      action: live.action,
      ok: errorMessage == null,
      ...(errorMessage ? { error: errorMessage } : {}),
      clickToShownMs: live.shownAtMs == null ? null : Math.round(live.shownAtMs - live.clickedAtMs),
      clickToHostAnsweredMs: Math.round(settledAtMs - live.clickedAtMs),
    });
    putTurnRecovery(key, { ...live, settledAtMs, errorMessage, stale });
  };
  try {
    const result = await run();
    settle(null);
    return result;
  } catch (error) {
    // IPC and older hosts may preserve only the refusal text.
    const message = failureText(error);
    const stale = (error as { code?: unknown } | null)?.code === STALE_TURN_CODE
      || /\bstale_turn\b|This stalled Codex turn is no longer active\.|This [^\n.]+ turn is no longer running\.|This Cursor turn can no longer be resumed\.|This recovery turn does not belong to the active chat session\.|This turn belongs to a previous provider\./.test(message);
    settle(stale ? null : message, stale);
    return null;
  }
}

/** The last click on one turn-health card, or null. */
export function turnRecoveryClick(
  inputs: ClosingInputsSnapshot,
  sessionId: string | null | undefined,
  cardKey: string,
): TurnRecoveryClick | null {
  if (!sessionId) return null;
  return inputs.recoveries.get(turnRecoveryKey(sessionId, cardKey)) ?? null;
}

/** Test-only helper to clear module state between deterministic contract tests. */
export function resetClosingPendingInputsForTest(): void {
  publish(EMPTY_SNAPSHOT);
}

registerAccountOwnedCache("closingPendingInputs", () => publish(EMPTY_SNAPSHOT));
