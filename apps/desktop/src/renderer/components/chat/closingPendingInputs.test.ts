import { beforeEach, describe, expect, it } from "vitest";
import type { PendingInputRequest } from "../../../shared/types";
import { buildAnswers, loneTypedReplyAnswers } from "../../../shared/pendingInputAnswers";
import {
  clearRestoredPendingInputDraft,
  closePendingInputWhile,
  closingPendingInputsOf,
  closingPendingInputStartedAtMs,
  hydrateAskQuestionDraft,
  isPendingInputClosing,
  peekClosingPendingInputs,
  pruneRestoredPendingInputDrafts,
  recordClosingPendingInputFailure,
  resetClosingPendingInputsForTest,
  restoredPendingInputDraft,
  shouldOptimisticallyClosePendingInput,
  subscribeClosingPendingInputs,
} from "./closingPendingInputs";

function deferred<T>() {
  let resolve!: (value: T) => void;
  let reject!: (reason?: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

function sampleQuestionRequest(): PendingInputRequest {
  return {
    requestId: "req-1",
    itemId: "item-1",
    source: "claude",
    kind: "structured_question",
    allowsFreeform: true,
    blocking: true,
    canProceedWithoutAnswer: false,
    questions: [
      {
        id: "db",
        header: "Database",
        question: "Which storage engine should we use?",
        options: [
          { label: "SQLite", value: "sqlite" },
          { label: "Postgres", value: "postgres" },
        ],
      },
      {
        id: "cache",
        header: "Cache",
        question: "Enable local caching?",
        multiSelect: true,
        options: [
          { label: "Memory", value: "mem" },
          { label: "Disk", value: "disk" },
        ],
      },
    ],
  };
}

describe("closingPendingInputs optimistic close & draft restore contracts", () => {
  beforeEach(() => {
    resetClosingPendingInputsForTest();
  });

  it("hides AskUserQuestion / plan / typed-note cards at 0ms while delivery is pending and clears cleanly on success", async () => {
    expect(shouldOptimisticallyClosePendingInput({ decision: "accept" })).toBe(true);
    expect(shouldOptimisticallyClosePendingInput({ decision: "accept", inlineError: true, planAction: "new_chat" })).toBe(true);
    expect(shouldOptimisticallyClosePendingInput({ decision: "accept", isNativeInputCard: true, inlineError: true })).toBe(false);
    expect(shouldOptimisticallyClosePendingInput({ decision: "accept", hasSecretQuestion: true })).toBe(false);
    expect(shouldOptimisticallyClosePendingInput({ decision: "decline", isNativeInputCard: true, inlineError: true })).toBe(true);

    const request = sampleQuestionRequest();
    const submittedAnswers = buildAnswers(
      request.questions,
      { db: ["postgres"], cache: ["mem", "disk"] },
      { db: "use pooling", cache: "with 5m ttl" },
    );
    const inFlight = deferred<boolean>();

    closePendingInputWhile("sess-1", "item-1", inFlight.promise, {
      startedAtMs: 1_700_000_000_000,
      draft: { decision: "accept", answers: submittedAnswers },
    });

    // Synchronously hidden at 0ms with active working timer and no restored draft yet.
    const duringFlight = peekClosingPendingInputs();
    expect(isPendingInputClosing(duringFlight, "sess-1", "item-1")).toBe(true);
    expect(closingPendingInputsOf(duringFlight, "sess-1")).toHaveLength(1);
    expect(closingPendingInputStartedAtMs(duringFlight, "sess-1")).toBe(1_700_000_000_000);
    expect(restoredPendingInputDraft(duringFlight, "sess-1", "item-1")).toBeNull();

    // Settling true removes the card from closing without keeping a restored draft.
    inFlight.resolve(true);
    await inFlight.promise;
    await Promise.resolve();

    const afterSuccess = peekClosingPendingInputs();
    expect(isPendingInputClosing(afterSuccess, "sess-1", "item-1")).toBe(false);
    expect(closingPendingInputStartedAtMs(afterSuccess, "sess-1")).toBeNull();
    expect(restoredPendingInputDraft(afterSuccess, "sess-1", "item-1")).toBeNull();
  });

  it("atomically reopens the card with exact submitted answers, notes, and error when delivery fails or rejects", async () => {
    const request = sampleQuestionRequest();
    const submittedAnswers = buildAnswers(
      request.questions,
      { db: ["postgres"], cache: ["mem", "disk"] },
      { db: "use pooling", cache: "with 5m ttl" },
    );
    const inFlight = deferred<boolean>();

    closePendingInputWhile("sess-cloud", "item-q1", inFlight.promise, {
      startedAtMs: 1_700_000_005_000,
      draft: {
        decision: "accept",
        answers: submittedAnswers,
        responseText: "keep migrations atomic",
      },
    });

    // Capture the exact snapshot seen on the first notification after failure:
    // closing=false and restored!=null must flip in ONE atomic publish.
    const transitions: Array<{ closing: boolean; hasRestored: boolean; error: string | null }> = [];
    const unsubscribe = subscribeClosingPendingInputs(() => {
      const snap = peekClosingPendingInputs();
      const restored = restoredPendingInputDraft(snap, "sess-cloud", "item-q1");
      transitions.push({
        closing: isPendingInputClosing(snap, "sess-cloud", "item-q1"),
        hasRestored: restored != null,
        error: restored?.errorMessage ?? null,
      });
    });

    recordClosingPendingInputFailure("sess-cloud", "item-q1", "Cloud machine timed out while waking.");
    inFlight.resolve(false);
    await inFlight.promise;
    await Promise.resolve();
    unsubscribe();

    expect(transitions).toEqual([
      { closing: false, hasRestored: true, error: "Cloud machine timed out while waking." },
    ]);

    const restored = restoredPendingInputDraft(peekClosingPendingInputs(), "sess-cloud", "item-q1");
    expect(restored).toEqual({
      decision: "accept",
      answers: submittedAnswers,
      responseText: "keep migrations atomic",
      errorMessage: "Cloud machine timed out while waking.",
    });

    // Hydrating AskQuestionComposer state restores every pick, note, and last answered page.
    const hydrated = hydrateAskQuestionDraft(request, restored?.answers);
    expect(hydrated).toEqual({
      picksById: { db: ["postgres"], cache: ["mem", "disk"] },
      notesById: { db: "use pooling", cache: "with 5m ttl" },
      initialPage: 1,
    });

    // Exact pre-serialization askQuestionState preserves picks vs notes even when a note matches another option value.
    const exactHydrated = hydrateAskQuestionDraft(request, {
      answers: { db: ["postgres", "sqlite"] },
      askQuestionState: {
        picksById: { db: ["postgres"] },
        notesById: { db: "sqlite" },
        page: 0,
      },
    });
    expect(exactHydrated).toEqual({
      picksById: { db: ["postgres"] },
      notesById: { db: "sqlite" },
      initialPage: 0,
    });

    // Lone typed reply skips the synthetic skip markers on unanswered pages.
    const loneAnswers = loneTypedReplyAnswers(request.questions, "db", "explain the trade-offs first");
    expect(hydrateAskQuestionDraft(request, loneAnswers)).toEqual({
      picksById: {},
      notesById: { db: "explain the trade-offs first" },
      initialPage: 0,
    });

    // Rejected promise also restores draft safely without unhandled rejection.
    const rejectedFlight = deferred<boolean>();
    closePendingInputWhile("sess-cloud", "item-plan", rejectedFlight.promise, {
      draft: { decision: "accept", planAction: "new_chat" },
    });
    recordClosingPendingInputFailure("sess-cloud", "item-plan", "Network disconnected.");
    rejectedFlight.reject(new Error("boom"));
    await rejectedFlight.promise.catch(() => {});
    await Promise.resolve();

    expect(restoredPendingInputDraft(peekClosingPendingInputs(), "sess-cloud", "item-plan")).toEqual({
      decision: "accept",
      planAction: "new_chat",
      errorMessage: "Network disconnected.",
    });

    // Pruning only touches sessions present in openBySession (never another pane's sessions).
    pruneRestoredPendingInputDrafts({ "sess-other-pane": [] });
    expect(restoredPendingInputDraft(peekClosingPendingInputs(), "sess-cloud", "item-plan")).not.toBeNull();
    expect(restoredPendingInputDraft(peekClosingPendingInputs(), "sess-cloud", "item-q1")).not.toBeNull();

    // Pruning drops drafts for cards no longer open on the host; explicit clear drops one.
    pruneRestoredPendingInputDrafts({ "sess-cloud": [{ itemId: "item-q1" }] });
    expect(restoredPendingInputDraft(peekClosingPendingInputs(), "sess-cloud", "item-plan")).toBeNull();
    expect(restoredPendingInputDraft(peekClosingPendingInputs(), "sess-cloud", "item-q1")).not.toBeNull();
    clearRestoredPendingInputDraft("sess-cloud", "item-q1");
    expect(restoredPendingInputDraft(peekClosingPendingInputs(), "sess-cloud", "item-q1")).toBeNull();
  });
});
