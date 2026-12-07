import type { AgentChatApprovalDecision, PendingInputRequest } from "../../../shared/types";
import {
  ownQuestionValue,
  QUESTION_SKIPPED_FOR_REPLY_ANSWER,
  splitAnswerForQuestion,
} from "../../../shared/pendingInputAnswers";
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
};

const EMPTY_SNAPSHOT: ClosingInputsSnapshot = {
  closing: new Map(),
  restored: new Map(),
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
  publish({ closing: nextClosing, restored: nextRestored });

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
    publish({ closing: settledClosing, restored: settledRestored });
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
  publish({ closing: snapshot.closing, restored: nextRestored });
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
  if (changed) publish({ closing: snapshot.closing, restored: nextRestored });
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

/** Test-only helper to clear module state between deterministic contract tests. */
export function resetClosingPendingInputsForTest(): void {
  publish(EMPTY_SNAPSHOT);
}

registerAccountOwnedCache("closingPendingInputs", () => publish(EMPTY_SNAPSHOT));
