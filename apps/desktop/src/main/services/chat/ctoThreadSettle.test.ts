import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { AgentChatEvent, AgentChatEventEnvelope, AgentChatSendArgs, AgentChatSession } from "../../../shared/types/chat";
import type { CtoRefreshContextResult } from "../../../shared/types/cto";
import { createCtoThreadSettle, type CtoSettleSession } from "./ctoThreadSettle";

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
