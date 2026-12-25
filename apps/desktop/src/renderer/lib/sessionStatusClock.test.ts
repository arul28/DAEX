import { describe, expect, it } from "vitest";
import { SESSION_STALE_AFTER_MS } from "../../shared/sessionCanonicalState";
import { nextSessionStaleDeadlineMs, type SessionStaleInput } from "../../shared/sessionStatusPresentation";
import type { TerminalSessionSummary } from "../../shared/types/sessions";
import { threadStatusPresentation } from "../components/app/commandPaletteThreads";
import { sessionStatusChangeModel } from "./sessionStatusChange";

const T0_ISO = "2026-12-25T10:00:00.000Z";
const T0_MS = Date.parse(T0_ISO);
const STALE_AT_MS = T0_MS + SESSION_STALE_AFTER_MS;

function makeSummary(overrides: Partial<TerminalSessionSummary> = {}): TerminalSessionSummary {
  return {
    id: "sess-1",
    laneId: "lane-1",
    laneName: "Main",
    ptyId: "pty-1",
    toolType: "claude-chat",
    tracked: true,
    pinned: false,
    title: "Session",
    goal: null,
    status: "running",
    runtimeState: "running",
    startedAt: T0_ISO,
    endedAt: null,
    exitCode: null,
    lastActivityAt: T0_ISO,
    transcriptPath: "",
    headShaStart: null,
    headShaEnd: null,
    lastOutputPreview: "",
    summary: null,
    resumeCommand: null,
    ...overrides,
  };
}

describe("nextSessionStaleDeadlineMs", () => {
  it("schedules 3h stale deadlines for live runs including open-work turns, CLIs, and detached live chat turns", () => {
    const nowMs = T0_MS + 10 * 60 * 1000;
    const laterIso = new Date(T0_MS + 5 * 60 * 1000).toISOString();
    const cases: SessionStaleInput[] = [
      // Live chat turn with open work (never gets a 5m turn-stall deadline)
      makeSummary({ id: "open-work", turnOpenWorkCount: 2, lastActivityAt: laterIso }),
      // Tracked CLI with no turnOpenWorkCount
      makeSummary({ id: "cli-run", toolType: "claude", runtimeState: "running", lastActivityAt: T0_ISO }),
      // Detached chat whose runtime still reports a live turn
      makeSummary({ id: "detached-live", status: "detached", runtimeState: "running", lastActivityAt: laterIso }),
    ];

    expect(nextSessionStaleDeadlineMs(cases, nowMs)).toBe(STALE_AT_MS);
    expect(nextSessionStaleDeadlineMs([cases[0]!], nowMs)).toBe(Date.parse(laterIso) + SESSION_STALE_AFTER_MS);
    expect(nextSessionStaleDeadlineMs([cases[2]!], nowMs)).toBe(Date.parse(laterIso) + SESSION_STALE_AFTER_MS);
  });

  it("schedules stale deadlines for resting non-pr_watch background work and lets workingCount outrank prWatch", () => {
    const nowMs = T0_MS + 10 * 60 * 1000;
    const activePrWatch = { count: 1, startedAt: T0_ISO, githubPrNumber: 3918, title: "PR" };

    expect(
      nextSessionStaleDeadlineMs([
        makeSummary({ runtimeState: "idle", backgroundWork: { workingCount: 1, monitoringCount: 0 } }),
      ], nowMs),
    ).toBe(STALE_AT_MS);

    expect(
      nextSessionStaleDeadlineMs([
        makeSummary({ runtimeState: "idle", activeBackgroundTaskCount: 1 }),
      ], nowMs),
    ).toBe(STALE_AT_MS);

    expect(
      nextSessionStaleDeadlineMs([
        makeSummary({ runtimeState: "idle", backgroundWork: { workingCount: 0, monitoringCount: 1 } }),
      ], nowMs),
    ).toBe(STALE_AT_MS);

    // workingCount > 0 outranks prWatch in canonicalSessionState (`restingLiveness === "background"`)
    expect(
      nextSessionStaleDeadlineMs([
        makeSummary({
          runtimeState: "idle",
          backgroundWork: { workingCount: 1, monitoringCount: 0 },
          activePrWatch,
        }),
      ], nowMs),
    ).toBe(STALE_AT_MS);
  });

  it("returns null for rows that cannot cross into stale after nowMs", () => {
    const nowMs = T0_MS + 10 * 60 * 1000;
    const activePrWatch = { count: 1, startedAt: T0_ISO, githubPrNumber: 3918, title: "PR" };
    const nonStaleEligible: SessionStaleInput[] = [
      // Plain resting chat
      makeSummary({ runtimeState: "idle" }),
      // PR watch only (exempt from stale)
      makeSummary({ runtimeState: "idle", activePrWatch }),
      // PR watch outranks monitoring-only background work -> stays `pr_watch`, never stale
      makeSummary({ runtimeState: "idle", backgroundWork: { workingCount: 0, monitoringCount: 1 }, activePrWatch }),
      // Settled at rest with background work
      makeSummary({ runtimeState: "idle", settledAt: T0_ISO, backgroundWork: { workingCount: 1, monitoringCount: 0 } }),
      // Needs you outranks stale
      makeSummary({ pendingInputItemId: "ask-1" }),
      // Failed at rest
      makeSummary({ runtimeState: undefined, lastTurnFailedAt: T0_ISO }),
      // Ended non-chat
      makeSummary({ toolType: "claude", status: "completed", runtimeState: "exited" }),
      // Already past 3h at nowMs
      makeSummary({ lastActivityAt: new Date(nowMs - SESSION_STALE_AFTER_MS).toISOString() }),
    ];

    expect(nextSessionStaleDeadlineMs(nonStaleEligible, nowMs)).toBeNull();
  });
});

describe("deterministic nowMs forwarding across stale transitions", () => {
  it("evaluates sessionStatusChangeModel and threadStatusPresentation against the supplied nowMs instead of Date.now()", () => {
    const liveRun = makeSummary({
      id: "stale-boundary",
      status: "running",
      runtimeState: "running",
      lastActivityAt: T0_ISO,
    });
    const beforeStaleMs = STALE_AT_MS - 1_000;
    const atStaleMs = STALE_AT_MS;

    // Before 3h relative to T0: still working (even when wall-clock Date.now() is past T0 + 3h).
    const changeBefore = sessionStatusChangeModel({ session: liveRun, nowMs: beforeStaleMs });
    expect(changeBefore.options.find((option) => option.target === "working")?.current).toBe(true);
    expect(changeBefore.currentLabel).toBe("Working");
    const paletteBefore = threadStatusPresentation(liveRun, beforeStaleMs);
    expect(paletteBefore?.glyph).toBe("working");

    // At 3h relative to T0: transitions to stale (status menu leaves working; palette shows stale glyph).
    const changeAt = sessionStatusChangeModel({ session: liveRun, nowMs: atStaleMs });
    expect(changeAt.options.find((option) => option.target === "working")?.current).toBe(false);
    expect(changeAt.currentLabel).toBe("Done");
    const paletteAt = threadStatusPresentation(liveRun, atStaleMs);
    expect(paletteAt?.glyph).toBe("stale");
  });
});
