import { describe, expect, it } from "vitest";
import { SESSION_STALE_AFTER_MS } from "./sessionCanonicalState";
import { nextSessionStaleDeadlineMs, type SessionStaleInput } from "./sessionStatusPresentation";

const T0_ISO = "2026-12-25T10:00:00.000Z";
const T0_MS = Date.parse(T0_ISO);
const STALE_AT_MS = T0_MS + SESSION_STALE_AFTER_MS;

function makeRow(overrides: Partial<SessionStaleInput> = {}): SessionStaleInput {
  return {
    status: "running",
    runtimeState: "running",
    toolType: "claude-chat",
    lastActivityAt: T0_ISO,
    ...overrides,
  };
}

describe("nextSessionStaleDeadlineMs", () => {
  it("schedules 3h stale deadlines for live runs including open-work turns, CLIs, and detached live chat turns", () => {
    const nowMs = T0_MS + 10 * 60 * 1000;
    const laterIso = new Date(T0_MS + 5 * 60 * 1000).toISOString();
    const cases: SessionStaleInput[] = [
      // Live chat turn without a 5m turn-stall deadline
      makeRow({ lastActivityAt: laterIso }),
      // Tracked CLI with no turnOpenWorkCount
      makeRow({ toolType: "claude", runtimeState: "running", lastActivityAt: T0_ISO }),
      // Detached chat whose runtime still reports a live turn
      makeRow({ status: "detached", runtimeState: "running", lastActivityAt: laterIso }),
    ];

    expect(nextSessionStaleDeadlineMs(cases, nowMs)).toBe(STALE_AT_MS);
    expect(nextSessionStaleDeadlineMs([cases[0]!], nowMs)).toBe(Date.parse(laterIso) + SESSION_STALE_AFTER_MS);
    expect(nextSessionStaleDeadlineMs([cases[2]!], nowMs)).toBe(Date.parse(laterIso) + SESSION_STALE_AFTER_MS);
  });

  it("schedules stale deadlines for resting non-pr_watch background work and lets workingCount outrank prWatch", () => {
    const nowMs = T0_MS + 10 * 60 * 1000;
    const activePrWatch = { count: 1, startedAt: T0_ISO, githubPrNumber: 3925, title: "PR" };

    expect(
      nextSessionStaleDeadlineMs([
        makeRow({ runtimeState: "idle", backgroundWork: { workingCount: 1, monitoringCount: 0 } }),
      ], nowMs),
    ).toBe(STALE_AT_MS);

    expect(
      nextSessionStaleDeadlineMs([
        makeRow({ runtimeState: "idle", activeBackgroundTaskCount: 1 }),
      ], nowMs),
    ).toBe(STALE_AT_MS);

    expect(
      nextSessionStaleDeadlineMs([
        makeRow({ runtimeState: "idle", backgroundWork: { workingCount: 0, monitoringCount: 1 } }),
      ], nowMs),
    ).toBe(STALE_AT_MS);

    // workingCount > 0 outranks prWatch in canonicalSessionState (`restingLiveness === "background"`)
    expect(
      nextSessionStaleDeadlineMs([
        makeRow({
          runtimeState: "idle",
          backgroundWork: { workingCount: 1, monitoringCount: 0 },
          activePrWatch,
        }),
      ], nowMs),
    ).toBe(STALE_AT_MS);

    // settleOverride: "active" suppresses declared settle so resting background work still turns stale
    expect(
      nextSessionStaleDeadlineMs([
        makeRow({
          runtimeState: "idle",
          settledAt: T0_ISO,
          settleOverride: "active",
          backgroundWork: { workingCount: 1, monitoringCount: 0 },
        }),
      ], nowMs),
    ).toBe(STALE_AT_MS);
  });

  it("returns null for rows that cannot cross into stale after nowMs", () => {
    const nowMs = T0_MS + 10 * 60 * 1000;
    const activePrWatch = { count: 1, startedAt: T0_ISO, githubPrNumber: 3925, title: "PR" };
    const nonStaleEligible: SessionStaleInput[] = [
      // Plain resting chat
      makeRow({ runtimeState: "idle" }),
      // PR watch only (exempt from stale)
      makeRow({ runtimeState: "idle", activePrWatch }),
      // PR watch outranks monitoring-only background work -> stays `pr_watch`, never stale
      makeRow({ runtimeState: "idle", backgroundWork: { workingCount: 0, monitoringCount: 1 }, activePrWatch }),
      // Settled at rest with background work
      makeRow({ runtimeState: "idle", settledAt: T0_ISO, backgroundWork: { workingCount: 1, monitoringCount: 0 } }),
      // Needs you outranks stale
      makeRow({ pendingInputItemId: "ask-1" }),
      // Failed at rest
      makeRow({ runtimeState: null, lastTurnFailedAt: T0_ISO }),
      // Ended non-chat
      makeRow({ toolType: "claude", status: "completed", runtimeState: "exited" }),
      // Already past 3h at nowMs
      makeRow({ lastActivityAt: new Date(nowMs - SESSION_STALE_AFTER_MS).toISOString() }),
    ];

    expect(nextSessionStaleDeadlineMs(nonStaleEligible, nowMs)).toBeNull();
  });
});
