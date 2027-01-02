/* eslint-disable @typescript-eslint/no-explicit-any */

/**
 * `?mockLeadFooter=working|needs-you&sessionId=mock-lead-footer`: a Lead in a
 * turn, with one helper at work and one that failed hours before this turn (so
 * it is history). `needs-you` adds a helper that waits for an answer, beside
 * one that failed during this turn (so it still shows).
 */
const LEAD_ID = "mock-lead-footer";
const TURN_ID = "mock-lead-footer-turn-2";

export function browserMockLeadFooterMode(): "working" | "needs-you" | null {
  if (typeof window === "undefined") return null;
  const value = new URLSearchParams(window.location.search).get("mockLeadFooter");
  return value === "working" || value === "needs-you" ? value : null;
}

const loadedAt = Date.now();
const iso = (minutesAgo: number) => new Date(loadedAt - minutesAgo * 60_000).toISOString();

function row(id: string, title: string, provider: string, model: string, startedMinutesAgo: number, extra: Record<string, unknown>): any {
  return {
    id,
    chatSessionId: id,
    laneId: "lane-main",
    laneName: "main",
    ptyId: null,
    tracked: true,
    pinned: false,
    manuallyNamed: true,
    goal: title,
    toolType: `${provider}-chat`,
    title,
    status: "running",
    runtimeState: "running",
    startedAt: iso(startedMinutesAgo),
    endedAt: null,
    archivedAt: null,
    exitCode: null,
    transcriptPath: `.ade/transcripts/${id}.chat.jsonl`,
    headShaStart: null,
    headShaEnd: null,
    lastOutputPreview: null,
    summary: null,
    resumeCommand: null,
    resumeMetadata: { provider, model, targetKind: "session", targetId: id, launch: {} },
    ...(id === LEAD_ID ? {} : { spawnKind: "subagent", orchestrationParentSessionId: LEAD_ID }),
    ...extra,
  };
}

/** Puts the Lead and its helpers in the session list. */
export function applyBrowserMockLeadFooter(store: { sessions: any[] }): void {
  const mode = browserMockLeadFooterMode();
  if (!mode) return;
  const failed = (minutesAgo: number) => ({
    status: "failed", runtimeState: "failed", endedAt: iso(minutesAgo), lastTurnFailedAt: iso(minutesAgo), lastActivityAt: iso(minutesAgo),
  });
  store.sessions.unshift(
    row(LEAD_ID, "Checkout relaunch", "opencode", "opencode/big-pickle", 300, {
      currentTurnStartedAt: iso(4),
      lastActivityAt: iso(0),
      lead: {
        v: 1,
        promotedAt: iso(290),
        avatar: { definition: null, color: "#8b5cf6", material: "flat" },
        quietBackgroundWakes: false,
        childReportMode: "on_milestone",
      },
    }),
    row("mock-lead-footer-tax", "Fix the tax rounding", "codex", "gpt-6-luna", 3, { currentTurnStartedAt: iso(3) }),
    row("mock-lead-footer-rules", "Read the store rules", "claude", "claude-opus-5-5", 185, failed(182)),
    ...(mode === "needs-you" ? [
      row("mock-lead-footer-coupons", "Move the coupon codes", "claude", "claude-sonnet-5-5", 3, {
        attentionRequestedAt: iso(1),
        attentionMessage: "Can I delete the 14 expired coupons, or should I archive them first?",
        attentionSource: "agent",
      }),
      row("mock-lead-footer-refunds", "Check the refund emails", "codex", "gpt-6-luna", 3, failed(1)),
    ] : []),
  );
}

/** The Lead's thread: one finished turn, then the one it is in. */
export function browserMockLeadFooterEvents(sessionId: string): any[] {
  if (sessionId !== LEAD_ID || !browserMockLeadFooterMode()) return [];
  const at = (minutesAgo: number, event: Record<string, unknown>) => ({ sessionId, timestamp: iso(minutesAgo), event });
  const first = "mock-lead-footer-turn-1";
  return [
    at(190, { type: "user_message", text: "Read the store rules before we touch checkout.", turnId: first }),
    at(190, { type: "status", turnStatus: "started", turnId: first }),
    at(181, { type: "text", text: "That helper hit its limit, so I read the rules myself. Nothing in them blocks the new checkout.", messageId: `${first}:m1`, turnId: first }),
    at(181, { type: "status", turnStatus: "completed", turnId: first }),
    at(181, { type: "done", turnId: first, status: "completed", model: "opencode/big-pickle", modelId: "opencode/big-pickle" }),
    at(4, { type: "user_message", text: "Good. Now get checkout ready to ship.", turnId: TURN_ID }),
    at(4, { type: "status", turnStatus: "started", turnId: TURN_ID }),
    at(3.5, { type: "text", text: "I split the rest into separate helpers. I'll check each one as it finishes.", messageId: `${TURN_ID}:m1`, turnId: TURN_ID }),
  ];
}
