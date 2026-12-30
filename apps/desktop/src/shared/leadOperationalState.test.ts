import { describe, expect, it } from "vitest";
import { createDefaultLeadConfig } from "./lead";
import {
  deriveLeadOperationalState,
  leadSidebarStatusLine,
  leadTurnPhaseLabel,
  resolveLeadTurnPhase,
  type LeadOperationalLiveContext,
} from "./leadOperationalState";
import { crewOf, managedChildrenByParent } from "../renderer/components/leads/leadApi";
import type { TerminalSessionSummary } from "./types";

const NOW_ISO = "2026-12-27T12:10:00.000Z";
const NOW_MS = Date.parse(NOW_ISO);

function makeSession(
  overrides: Partial<TerminalSessionSummary> & { id: string },
): TerminalSessionSummary {
  return {
    laneId: "lane-main",
    laneName: "Main",
    ptyId: null,
    tracked: true,
    pinned: false,
    goal: null,
    toolType: "claude-chat",
    title: overrides.id,
    status: "running",
    runtimeState: "idle",
    startedAt: "2026-12-27T08:00:00.000Z",
    endedAt: null,
    lastActivityAt: "2026-12-27T12:03:00.000Z",
    archivedAt: null,
    settledAt: null,
    settleOverride: null,
    statusNote: null,
    activityStatus: null,
    attentionRequestedAt: null,
    attentionMessage: null,
    attentionSource: null,
    lastTurnFailedAt: null,
    snoozedUntil: null,
    snoozedAt: null,
    exitCode: null,
    transcriptPath: "",
    headShaStart: null,
    headShaEnd: null,
    lastOutputPreview: null,
    summary: null,
    resumeCommand: null,
    pendingInputItemId: null,
    chatIdleSinceAt: "2026-12-27T12:03:00.000Z",
    nextWakeAt: null,
    nextWakePurpose: null,
    activePrWatch: undefined,
    backgroundWork: undefined,
    activeBackgroundTaskCount: 0,
    usageLimitResume: null,
    chatActivityMode: null,
    lead: null,
    ...overrides,
  };
}

const deterministicClock = (ms: number) => {
  const d = new Date(ms);
  const h = d.getUTCHours();
  const m = String(d.getUTCMinutes()).padStart(2, "0");
  const hour12 = h % 12 || 12;
  const ampm = h >= 12 ? "PM" : "AM";
  return `${hour12}:${m} ${ampm}`;
};

describe("deriveLeadOperationalState", () => {
  it("resolves the contradictory screenshot scenario: recovered historical failures never leave an idle waiting Lead red", () => {
    const lead = makeSession({
      id: "lead-release",
      title: "Entity Lifecycle, Leads & Cloud UX",
      lead: createDefaultLeadConfig({ seed: "lead-release", color: "#38bdf8", material: "fluffy" }),
      statusNote: "Beta matches Stable commit",
      // Clean reply at 12:03 after an earlier 08:30 failure marker (e.g. out-of-order remote status)
      lastTurnFailedAt: "2026-12-27T08:30:00.000Z",
      lastActivityAt: "2026-12-27T12:03:00.000Z",
      chatIdleSinceAt: "2026-12-27T12:03:00.000Z",
      nextWakeAt: "2026-12-27T13:32:00.000Z",
      nextWakePurpose: "Checking Apple review",
    });
    // Historical helper that failed hours earlier before the Lead moved on and finished the release
    const earlierFailedHelper = makeSession({
      id: "helper-old-fail",
      laneId: "lane-beta-check",
      title: "Beta smoke test",
      spawnKind: "subagent",
      orchestrationParentSessionId: "lead-release",
      lastTurnFailedAt: "2026-12-27T09:15:00.000Z",
      lastActivityAt: "2026-12-27T09:15:00.000Z",
    });
    // Finished lane helper (must never count as active work)
    const finishedHelper = makeSession({
      id: "helper-done",
      laneId: "lane-done",
      title: "Bump marketing version",
      spawnKind: "subagent",
      orchestrationParentSessionId: "lead-release",
      runtimeState: "idle",
      lastActivityAt: "2026-12-27T11:50:00.000Z",
    });

    const state = deriveLeadOperationalState(lead, [earlierFailedHelper, finishedHelper], NOW_MS, {
      formatClockTime: deterministicClock,
    });

    expect(state.hasFailed).toBe(false);
    expect(state.leadOwnFailed).toBe(false);
    expect(state.unresolvedFailedThreads).toEqual([]);
    expect(state.needsYou).toBe(false);
    expect(state.activeCrewCount).toBe(0);
    expect(state.mode).toBe("passive_wait");
    expect(state.isWaiting).toBe(true);
    expect(state.passiveWait).toMatchObject({
      kind: "scheduled_wake",
      label: "Checking Apple review at 1:32 PM",
      purpose: "Checking Apple review",
    });
    // Sidebar and thread share the exact same operational reading.
    expect(leadSidebarStatusLine(state)).toBe("Checking Apple review at 1:32 PM");
  });

  it("keeps genuine unresolved Lead and child failures visible and consistent across sidebar and thread, even with a scheduled timer or other active helpers", () => {
    const leadWithGenuineFailure = makeSession({
      id: "lead-fail",
      lead: createDefaultLeadConfig({ seed: "lead-fail" }),
      lastTurnFailedAt: "2026-12-27T12:08:00.000Z",
      lastActivityAt: "2026-12-27T12:08:00.000Z",
      chatIdleSinceAt: "2026-12-27T12:08:00.000Z",
      nextWakeAt: "2026-12-27T13:32:00.000Z",
      nextWakePurpose: "Checking Apple review",
    });

    const ownFailState = deriveLeadOperationalState(leadWithGenuineFailure, [], NOW_MS, {
      formatClockTime: deterministicClock,
    });
    expect(ownFailState.hasFailed).toBe(true);
    expect(ownFailState.leadOwnFailed).toBe(true);
    expect(ownFailState.mode).toBe("failed");
    expect(ownFailState.isWaiting).toBe(false);
    expect(leadSidebarStatusLine(ownFailState)).toBe("Failed");

    // Child fails AFTER Lead's last clean turn while another helper keeps running:
    const healthyLead = makeSession({
      id: "lead-ok",
      lead: createDefaultLeadConfig({ seed: "lead-ok" }),
      lastActivityAt: "2026-12-27T12:00:00.000Z",
      chatIdleSinceAt: "2026-12-27T12:00:00.000Z",
    });
    const newChildFailure = makeSession({
      id: "child-new-fail",
      title: "Android build",
      spawnKind: "subagent",
      orchestrationParentSessionId: "lead-ok",
      lastTurnFailedAt: "2026-12-27T12:06:00.000Z",
      lastActivityAt: "2026-12-27T12:06:00.000Z",
    });
    const activeHelper = makeSession({
      id: "child-running",
      title: "iOS build",
      spawnKind: "subagent",
      orchestrationParentSessionId: "lead-ok",
      runtimeState: "running",
      currentTurnStartedAt: "2026-12-27T12:01:00.000Z",
      activityStatus: { value: "testing", source: "detected", updatedAt: "2026-12-27T12:05:00.000Z" },
    });

    const alongsideState = deriveLeadOperationalState(healthyLead, [newChildFailure, activeHelper], NOW_MS);
    expect(alongsideState.mode).toBe("helpers_working");
    expect(alongsideState.hasFailed).toBe(true);
    expect(alongsideState.unresolvedFailedThreads.map((t) => t.id)).toEqual(["child-new-fail"]);
    expect(leadSidebarStatusLine(alongsideState)).toBe("iOS build · testing · 1 failed");

    // A failure during the Lead's running turn is not addressed yet. Output of
    // that turn (`lastActivityAt`) must NOT clear it:
    const runningLead = makeSession({
      id: "lead-ok",
      lead: createDefaultLeadConfig({ seed: "lead-ok" }),
      runtimeState: "running",
      currentTurnStartedAt: "2026-12-27T12:04:00.000Z",
      chatIdleSinceAt: null,
      lastActivityAt: "2026-12-27T12:09:00.000Z",
    });
    const activeTurnState = deriveLeadOperationalState(runningLead, [newChildFailure], NOW_MS);
    expect(activeTurnState.hasFailed).toBe(true);
    expect(activeTurnState.unresolvedFailedThreads.map((t) => t.id)).toEqual(["child-new-fail"]);

    // Own Lead failure remains visible in sidebar/state alongside active helpers,
    // and survives same-turn `done` / idle bookkeeping bumps to `lastActivityAt`:
    const ownFailedWithBookkeeping = makeSession({
      ...leadWithGenuineFailure,
      lastActivityAt: "2026-12-27T12:09:30.000Z", // newer bookkeeping timestamp
      chatIdleSinceAt: "2026-12-27T12:08:00.000Z", // aligned with failed turn end
    });
    const ownFailedWithHelper = deriveLeadOperationalState(ownFailedWithBookkeeping, [activeHelper], NOW_MS);
    expect(ownFailedWithHelper.hasFailed).toBe(true);
    expect(ownFailedWithHelper.leadOwnFailed).toBe(true);
    expect(leadSidebarStatusLine(ownFailedWithHelper)).toBe("iOS build · testing · last turn failed");

    // Idle bookkeeping on a healthy Lead (e.g. scheduled-work update advancing `lastActivityAt`)
    // must NOT clear an unresolved child failure newer than the Lead's last completed turn (`chatIdleSinceAt`):
    const idleBookkeepingLead = makeSession({
      ...healthyLead,
      chatIdleSinceAt: "2026-12-27T12:00:00.000Z",
      lastActivityAt: "2026-12-27T12:09:00.000Z",
    });
    const bookkeepingState = deriveLeadOperationalState(idleBookkeepingLead, [newChildFailure], NOW_MS);
    expect(bookkeepingState.hasFailed).toBe(true);
    expect(bookkeepingState.unresolvedFailedThreads.map((t) => t.id)).toEqual(["child-new-fail"]);

    // Usage-limit resume countdown on a child is NOT a red failure:
    const rateLimitedChild = makeSession({
      id: "child-rate-limit",
      title: "Docs sweep",
      spawnKind: "subagent",
      orchestrationParentSessionId: "lead-ok",
      lastTurnFailedAt: "2026-12-27T12:07:00.000Z",
      lastActivityAt: "2026-12-27T12:07:00.000Z",
      usageLimitResume: {
        state: "armed",
        fireAt: "2026-12-27T13:00:00.000Z",
        provider: "claude",
      } as TerminalSessionSummary["usageLimitResume"],
    });
    const rateLimitState = deriveLeadOperationalState(healthyLead, [rateLimitedChild], NOW_MS);
    expect(rateLimitState.hasFailed).toBe(false);
    expect(rateLimitState.mode).toBe("idle");
  });

  it("stops showing a helper failure once the Lead has moved on, in a later turn or with a newer helper, while its turn still runs", () => {
    const failedHelper = makeSession({
      id: "child-quota",
      title: "Quota check",
      spawnKind: "subagent",
      orchestrationParentSessionId: "lead-busy",
      startedAt: "2026-12-27T09:00:00.000Z",
      lastTurnFailedAt: "2026-12-27T09:01:00.000Z",
      lastActivityAt: "2026-12-27T09:01:00.000Z",
      chatIdleSinceAt: "2026-12-27T09:01:00.000Z",
    });
    const helperStartedAt = (startedAt: string, parentId = "lead-busy") => makeSession({
      id: `child-${startedAt}-${parentId}`,
      title: "Footer polish",
      spawnKind: "subagent",
      orchestrationParentSessionId: parentId,
      runtimeState: "running",
      startedAt,
      currentTurnStartedAt: startedAt,
    });
    // The host clears `chatIdleSinceAt` for as long as a turn runs.
    const leadInTurnSince = (currentTurnStartedAt: string) => makeSession({
      id: "lead-busy",
      lead: createDefaultLeadConfig({ seed: "lead-busy" }),
      runtimeState: "running",
      currentTurnStartedAt,
      chatIdleSinceAt: null,
    });
    const failedIds = (lead: TerminalSessionSummary, others: TerminalSessionSummary[] = []) =>
      deriveLeadOperationalState(lead, [failedHelper, ...others], NOW_MS).unresolvedFailedThreads.map((t) => t.id);

    // A later turn runs: the failure is history.
    expect(failedIds(leadInTurnSince("2026-12-27T12:00:00.000Z"))).toEqual([]);
    // One long turn: it is history once the Lead starts another helper of its own...
    const longTurn = leadInTurnSince("2026-12-27T08:55:00.000Z");
    expect(failedIds(longTurn)).toEqual(["child-quota"]);
    expect(failedIds(longTurn, [helperStartedAt("2026-12-27T09:30:00.000Z")])).toEqual([]);
    // ...but not for the rest of the same batch, nor a helper another helper started.
    expect(failedIds(longTurn, [helperStartedAt("2026-12-27T09:02:00.000Z")])).toEqual(["child-quota"]);
    expect(failedIds(longTurn, [helperStartedAt("2026-12-27T09:30:00.000Z", "child-quota")])).toEqual(["child-quota"]);
  });

  it("aggregates active helpers with stable ordering, separates waiting counts, and handles single-helper and generic fallbacks", () => {
    const lead = makeSession({
      id: "lead-agg",
      lead: createDefaultLeadConfig({ seed: "lead-agg" }),
    });
    const mkHelper = (
      id: string,
      title: string,
      activity: "testing" | "implementing" | "reviewing" | null,
    ) => makeSession({
      id,
      laneId: `lane-${id}`,
      title,
      spawnKind: "subagent",
      orchestrationParentSessionId: "lead-agg",
      runtimeState: "running",
      currentTurnStartedAt: "2026-12-27T12:00:00.000Z",
      activityStatus: activity
        ? { value: activity, source: "detected", updatedAt: "2026-12-27T12:05:00.000Z" }
        : null,
    });
    const waitingChild = makeSession({
      id: "helper-pr-wait",
      laneId: "lane-pr",
      title: "PR watcher",
      spawnKind: "subagent",
      orchestrationParentSessionId: "lead-agg",
      runtimeState: "idle",
      activePrWatch: { count: 1, githubPrNumber: 4133, startedAt: "2026-12-27T11:30:00.000Z" },
    });
    const idleShell = makeSession({
      id: "dev-server-shell",
      toolType: "shell",
      title: "npm run dev",
      runtimeState: "running",
    });

    // 4 active helpers (2 testing, 1 editing, 1 reviewing) + 1 passively waiting + 1 idle shell
    const fourState = deriveLeadOperationalState(
      lead,
      [
        mkHelper("h1", "Review pass", "reviewing"),
        mkHelper("h2", "Edit pass", "implementing"),
        mkHelper("h3", "Unit tests", "testing"),
        mkHelper("h4", "E2E tests", "testing"),
        waitingChild,
        idleShell,
      ],
      NOW_MS,
    );
    expect(fourState.mode).toBe("helpers_working");
    expect(fourState.activeCrewCount).toBe(4);
    expect(fourState.waitingCrewCount).toBe(1);
    expect(fourState.crewActivityLine?.head).toBe("4 agents working");
    expect(fourState.crewActivityLine?.detail).toBe("2 testing, 1 editing, 1 reviewing");
    expect(fourState.crewActivityLine?.waitingSuffix).toBe("1 waiting");
    expect(fourState.crewActivityLine?.full).toBe("4 agents working · 2 testing, 1 editing, 1 reviewing · 1 waiting");

    // Single active helper: name + known activity, or generic "working" fallback
    const oneKnown = deriveLeadOperationalState(lead, [mkHelper("h1", "Auth migration", "testing")], NOW_MS);
    expect(oneKnown.crewActivityLine?.full).toBe("Auth migration · testing");

    const oneUnknown = deriveLeadOperationalState(lead, [mkHelper("h1", "Auth migration", null)], NOW_MS);
    expect(oneUnknown.crewActivityLine?.full).toBe("Auth migration · working");

    // Multiple helpers with unknown activity: graceful generic fallback, no invented verbs
    const twoUnknown = deriveLeadOperationalState(
      lead,
      [mkHelper("h1", "A", null), mkHelper("h2", "B", null)],
      NOW_MS,
    );
    expect(twoUnknown.crewActivityLine?.head).toBe("2 agents working");
    expect(twoUnknown.crewActivityLine?.detail).toBeNull();
    expect(twoUnknown.crewActivityLine?.full).toBe("2 agents working");
  });

  it("handles nested/cross-lane deduplication, takeover, approval needs-you, explicit Stop, monitored tasks, and cancelled timers", () => {
    const lead = makeSession({
      id: "lead-edge",
      lead: createDefaultLeadConfig({ seed: "lead-edge" }),
    });
    const child = makeSession({
      id: "child-1",
      laneId: "lane-a",
      spawnKind: "subagent",
      orchestrationParentSessionId: "lead-edge",
      runtimeState: "running",
      currentTurnStartedAt: "2026-12-27T12:00:00.000Z",
    });
    const grandchild = makeSession({
      id: "grandchild-1",
      laneId: "lane-b",
      spawnKind: "subagent",
      orchestrationParentSessionId: "remote:mac-studio:child-1",
      runtimeState: "running",
      currentTurnStartedAt: "2026-12-27T12:02:00.000Z",
    });
    const takenOverPeer = makeSession({
      id: "peer-taken",
      laneId: "lane-c",
      spawnKind: "peer",
      reportingTakenOver: true,
      orchestrationParentSessionId: "lead-edge",
      runtimeState: "running",
    });

    // Deduplicated across duplicate slices + taken-over peer excluded via crewOf
    const idxA = managedChildrenByParent([lead, child, grandchild, takenOverPeer]);
    const idxB = managedChildrenByParent([child, grandchild]);
    const crew = crewOf("lead-edge", [idxA, idxB], true);
    expect(crew.map((s) => s.id)).toEqual(["child-1", "grandchild-1"]);

    // Child awaiting approval keeps needsYou active alongside running sibling
    const approvalChild = makeSession({
      id: "child-approval",
      title: "Prod migration",
      spawnKind: "subagent",
      orchestrationParentSessionId: "lead-edge",
      pendingInputItemId: "approve-1",
      attentionMessage: "Approve DB migration?",
    });
    const approvalState = deriveLeadOperationalState(lead, [approvalChild, child], NOW_MS);
    expect(approvalState.mode).toBe("needs_you");
    expect(approvalState.needsYou).toBe(true);
    expect(approvalState.activeCrewCount).toBe(1);
    expect(approvalState.waitingThread?.id).toBe("child-approval");
    expect(leadSidebarStatusLine(approvalState)).toBe("Needs you · 1 agent working");

    // Explicit Stop on Lead is neither failed nor done
    const stoppedLead = makeSession({
      id: "lead-stopped",
      lead: createDefaultLeadConfig({ seed: "lead-stopped" }),
      lastTurnInterrupted: true,
    });
    const stoppedState = deriveLeadOperationalState(stoppedLead, [], NOW_MS);
    expect(stoppedState.hasFailed).toBe(false);
    expect(stoppedState.isDone).toBe(false);
    expect(stoppedState.mode).toBe("idle");

    // Running monitored task on the Lead is represented explicitly
    const monitoredLead = makeSession({
      id: "lead-monitor",
      lead: createDefaultLeadConfig({ seed: "lead-monitor" }),
      backgroundWork: { workingCount: 0, monitoringCount: 1 },
      activeBackgroundTaskCount: 1,
    });
    const monitorState = deriveLeadOperationalState(monitoredLead, [], NOW_MS, {
      runningMonitorLabel: "Apple review status",
    });
    expect(monitorState.mode).toBe("passive_wait");
    expect(monitorState.isLeadMonitoring).toBe(true);
    expect(monitorState.passiveWait).toMatchObject({
      kind: "monitoring",
      label: "Monitoring Apple review status",
    });

    // Cancelled/paused timer disappears immediately; replaced timer updates time & purpose
    const scheduledLive: LeadOperationalLiveContext = {
      scheduledWork: [
        {
          status: "cancelled",
          title: "Old check",
          reason: "Old check",
          nextRunAt: "2026-12-27T13:00:00.000Z",
        },
        {
          status: "scheduled",
          title: "Apple review",
          reason: "Check TestFlight approval",
          nextRunAt: "2026-12-27T14:15:00.000Z",
        },
      ],
      formatClockTime: deterministicClock,
    };
    const replacedTimerState = deriveLeadOperationalState(lead, [], NOW_MS, scheduledLive);
    expect(replacedTimerState.mode).toBe("passive_wait");
    expect(replacedTimerState.waitsFor).toBe("Check TestFlight approval at 2:15 PM");

    const pausedTimerState = deriveLeadOperationalState(lead, [], NOW_MS, {
      ...scheduledLive,
      scheduledWorkPaused: true,
    });
    expect(pausedTimerState.mode).toBe("idle");
    expect(pausedTimerState.passiveWait).toBeNull();

    // Calm 6-phase Lead turn mapping collapses granular tool chatter into commanding phases
    expect(resolveLeadTurnPhase({ indicatorKind: "working", detectedBucket: null })).toBe("thinking");
    expect(resolveLeadTurnPhase({ indicatorKind: "reading", detectedBucket: null })).toBe("checking");
    expect(resolveLeadTurnPhase({ indicatorKind: "web_searching", detectedBucket: null })).toBe("checking");
    expect(resolveLeadTurnPhase({ indicatorKind: "editing", detectedBucket: null })).toBe("editing");
    expect(resolveLeadTurnPhase({ indicatorKind: "command", detectedBucket: null })).toBe("testing");
    expect(resolveLeadTurnPhase({ indicatorKind: "command", detectedBucket: "reviewing" })).toBe("reviewing");
    expect(resolveLeadTurnPhase({ indicatorKind: "subagent", detectedBucket: null })).toBe("delegating");
    expect(resolveLeadTurnPhase({ indicatorKind: "working", detectedBucket: "planning" })).toBe("thinking");
    expect(resolveLeadTurnPhase({ indicatorKind: "working", compacting: true })).toBe("compacting");
    expect(leadTurnPhaseLabel("checking")).toBe("Checking");
    expect(leadTurnPhaseLabel("delegating")).toBe("Delegating");
  });
});
