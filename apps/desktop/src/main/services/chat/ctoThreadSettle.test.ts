import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { AgentChatEvent, AgentChatEventEnvelope, AgentChatSendArgs, AgentChatSession } from "../../../shared/types/chat";
import type { CtoRefreshContextResult } from "../../../shared/types/cto";
import { createCtoThreadSettle, type CtoSettleSession, type CtoWakeAhead } from "./ctoThreadSettle";

type Done = Extract<AgentChatEvent, { type: "done" }>;

describe("CTO overflow resend", () => {
  beforeEach(() => {
    vi.useFakeTimers();
  });
  afterEach(() => {
    vi.useRealTimers();
  });

  it("keeps a newer overflow's deferred resend when an older overflow finishes waiting after it", async () => {
    const sessionId = "cto-1";
    const managed: CtoSettleSession = {
      session: { id: sessionId } as AgentChatSession,
      closed: false,
      deleted: false,
      lastTurnFailure: null,
      lastUserMessageSequence: 1,
      ctoPendingSettledAction: null,
    };
    let busy = true;
    let transcript: AgentChatEventEnvelope[] = [];
    const userMessage = (turnId: string, text: string): AgentChatEventEnvelope =>
      ({ sessionId, timestamp: "2026-12-10T00:00:00Z", event: { type: "user_message", text, turnId } }) as AgentChatEventEnvelope;
    // The newer overflow's refresh is refused once (another refresh runs), then refreshes.
    const refreshAnswers: CtoRefreshContextResult[] = [{ refreshed: false, retryable: true }];
    const refreshCtoProviderThread = vi.fn((): CtoRefreshContextResult => refreshAnswers.shift() ?? { refreshed: true });
    const sent: AgentChatSendArgs[] = [];
    const settle = createCtoThreadSettle<CtoSettleSession>({
      logger: { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() } as never,
      ctoThreadIsBusy: () => busy,
      ctoWakeAhead: () => null,
      refreshCtoProviderThread,
      persistChatState: () => undefined,
      readRecentTranscriptEnvelopes: () => transcript,
      switchAccount: vi.fn() as never,
      sendMessage: async (args) => {
        sent.push(args);
      },
    });
    const overflow = (turnId: string): Done => {
      managed.lastTurnFailure = { kind: "context_overflow", turnId } as CtoSettleSession["lastTurnFailure"];
      return { type: "done", turnId, status: "failed" } as Done;
    };

    // The older overflow settles while the thread is still busy: it waits.
    transcript = [userMessage("t1", "first ask")];
    settle.onCtoTurnSettled(managed, overflow("t1"), { occupancyPct: null });

    // A newer message overflows too; the thread reads idle for it, its
    // refresh is refused for now, so its resend is deferred.
    managed.lastUserMessageSequence = 2;
    transcript = [userMessage("t1", "first ask"), userMessage("t2", "second ask")];
    busy = false;
    settle.onCtoTurnSettled(managed, overflow("t2"), { occupancyPct: null });
    await vi.advanceTimersByTimeAsync(0);
    expect(managed.ctoPendingSettledAction?.userMessageSequence, "newer resend deferred").toBe(2);
    expect(sent).toHaveLength(0);

    // The older overflow's wait ends now. It must not drop the newer resend.
    await vi.advanceTimersByTimeAsync(250);
    expect(sent.map((args) => args.text)).toEqual(["second ask"]);
    expect(sent[0]?.metadata?.ctoResend).toEqual({ reason: "overflow" });
    expect(managed.ctoPendingSettledAction).toBeNull();
  });
});

describe("CTO refresh and a background job", () => {
  beforeEach(() => {
    vi.useFakeTimers();
  });
  afterEach(() => {
    vi.useRealTimers();
  });

  /** One completed turn past the refresh limit, on a thread whose state the test drives. */
  function harness(state: { busy: boolean; wake: CtoWakeAhead | null }) {
    const managed: CtoSettleSession = {
      session: { id: "cto-1" } as AgentChatSession,
      closed: false,
      deleted: false,
      lastTurnFailure: null,
    };
    const refresh = vi.fn((): CtoRefreshContextResult => ({ refreshed: true }));
    const settle = createCtoThreadSettle<CtoSettleSession>({
      logger: { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() } as never,
      ctoThreadIsBusy: () => state.busy,
      ctoWakeAhead: () => state.wake,
      refreshCtoProviderThread: refresh,
      persistChatState: () => undefined,
      readRecentTranscriptEnvelopes: () => [],
      switchAccount: vi.fn() as never,
      sendMessage: vi.fn() as never,
    });
    const done = (turnId: string) =>
      settle.onCtoTurnSettled(managed, { type: "done", turnId, status: "completed" } as Done, { occupancyPct: 60 });
    return { done, refresh };
  }

  it("never refreshes between a job's end and the turn it wakes, and refreshes once after that turn", async () => {
    const state: { busy: boolean; wake: CtoWakeAhead | null } = { busy: false, wake: "job-ended" };
    const { done, refresh } = harness(state);
    done("t1");
    await vi.advanceTimersByTimeAsync(3_000);
    expect(refresh, "the wake would be lost").not.toHaveBeenCalled();

    // The woken turn runs and settles. The job's end is still recent then.
    state.busy = true;
    await vi.advanceTimersByTimeAsync(1_000);
    state.busy = false;
    done("woken");
    await vi.advanceTimersByTimeAsync(3_000);
    expect(refresh).not.toHaveBeenCalled();
    state.wake = null;
    await vi.advanceTimersByTimeAsync(10_000);
    expect(refresh).toHaveBeenCalledTimes(1);
  });

  it("leaves the refresh to a later turn while a job runs", async () => {
    const state: { busy: boolean; wake: CtoWakeAhead | null } = { busy: true, wake: "job-runs" };
    const { done, refresh } = harness(state);
    done("t1");
    await vi.advanceTimersByTimeAsync(500);
    Object.assign(state, { busy: false, wake: null });
    await vi.advanceTimersByTimeAsync(10_000);
    expect(refresh).not.toHaveBeenCalled();
    done("woken");
    await vi.advanceTimersByTimeAsync(0);
    expect(refresh).toHaveBeenCalledTimes(1);
  });
});
