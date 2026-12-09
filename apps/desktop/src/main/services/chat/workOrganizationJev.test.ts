import { describe, expect, it, vi } from "vitest";
import {
  createMergedPrFollowUpJudge,
  createTitleDriftRegen,
  createWorkGroupAutoMatcher,
} from "./workOrganizationJev";
import { classifyMergedPrFollowUp, type WorkGroupSummary } from "../../../shared/workGroups";
import type { JevService } from "../jev/jevService";
import type { Logger } from "../logging/logger";

function makeLogger(): Logger {
  return {
    debug: vi.fn(),
    info: vi.fn(),
    warn: vi.fn(),
    error: vi.fn(),
  } as unknown as Logger;
}

async function flushMicrotasks(): Promise<void> {
  for (let i = 0; i < 6; i += 1) {
    await Promise.resolve();
  }
}

describe("workOrganizationJev contracts", () => {
  it("title_drift respects manuallyNamed lock, confidence threshold, and stale-turn abort", async () => {
    const logger = makeLogger();
    const regenerateTitle = vi.fn().mockResolvedValue(undefined);
    let meta: { title: string; manuallyNamed?: boolean } = {
      title: "Asking which model",
      manuallyNamed: false,
    };
    const deferred: { resolve?: (v: { drifted: { noul: number } } | null) => void } = {};
    const decide = vi.fn().mockImplementation(
      () => new Promise<{ drifted: { noul: number } } | null>((resolve) => {
        deferred.resolve = resolve;
      }),
    ) as unknown as JevService["decide"];

    const run = createTitleDriftRegen({
      decide,
      logger,
      readTitleMeta: () => meta,
      regenerateTitle,
      nowMs: () => 1_000_000,
    });

    // Skip single-turn chats
    run({
      sessionId: "s-1",
      userTurnCount: 1,
      readTurn: () => ({ userMessage: "hi", reply: "hello" }),
      isUnchanged: () => true,
    });
    expect(decide).not.toHaveBeenCalled();

    // Skip manually named chats
    meta = { title: "My custom name", manuallyNamed: true };
    run({
      sessionId: "s-1",
      userTurnCount: 3,
      readTurn: () => ({ userMessage: "pivot", reply: "done" }),
      isUnchanged: () => true,
    });
    expect(decide).not.toHaveBeenCalled();

    // Race guard: user manually renames while Jev call is in flight -> abort regen
    meta = { title: "Asking which model", manuallyNamed: false };
    run({
      sessionId: "s-1",
      userTurnCount: 3,
      readTurn: () => ({ userMessage: "wire gravity pixel", reply: "wired" }),
      isUnchanged: () => true,
    });
    expect(decide).toHaveBeenCalledTimes(1);

    meta = { title: "Gravity pixel", manuallyNamed: true };
    deferred.resolve?.({ drifted: { noul: 0.91 } });
    await flushMicrotasks();
    expect(regenerateTitle).not.toHaveBeenCalled();

    // Below threshold (0.60 < 0.72) -> no regen
    meta = { title: "Old title", manuallyNamed: false };
    const lowDecide = vi.fn().mockResolvedValue({ drifted: { noul: 0.60 } }) as unknown as JevService["decide"];
    const runLow = createTitleDriftRegen({
      decide: lowDecide,
      logger,
      readTitleMeta: () => meta,
      regenerateTitle,
    });
    runLow({
      sessionId: "s-2",
      userTurnCount: 4,
      readTurn: () => ({ userMessage: "minor follow-up", reply: "fixed" }),
      isUnchanged: () => true,
    });
    await flushMicrotasks();
    expect(regenerateTitle).not.toHaveBeenCalled();

    // Above threshold + unchanged -> regenerates
    const highDecide = vi.fn().mockResolvedValue({ drifted: { noul: 0.88 } }) as unknown as JevService["decide"];
    const runHigh = createTitleDriftRegen({
      decide: highDecide,
      logger,
      readTitleMeta: () => meta,
      regenerateTitle,
    });
    runHigh({
      sessionId: "s-3",
      userTurnCount: 4,
      readTurn: () => ({ userMessage: "actually let's redesign billing", reply: "drafted plan" }),
      isUnchanged: () => true,
    });
    await flushMicrotasks();
    expect(regenerateTitle).toHaveBeenCalledWith("s-3");
  });

  it("work_group_match never overrides manual ungroup or existing group and enforces 0.80 bar", async () => {
    const logger = makeLogger();
    const assignWorkGroup = vi.fn().mockReturnValue(true);
    const groups: WorkGroupSummary[] = [
      {
        group: { id: "wg-sentry", name: "Sentry Triage", color: "amber", icon: "bug" },
        sessionIds: ["s-a", "s-b", "s-c"],
        totalCount: 3,
        activeCount: 3,
      },
    ];
    let manuallyUngrouped = false;
    let currentGroup: { id: string; name: string } | null = null;

    const decide = vi.fn().mockResolvedValue({
      group: { choice: "g_0", confidence: 0.91 },
    }) as unknown as JevService["decide"];

    const match = createWorkGroupAutoMatcher({
      decide,
      logger,
      readSession: () => ({
        title: "Fix brain crash",
        workGroup: currentGroup,
      }),
      isManuallyUngrouped: () => manuallyUngrouped,
      listWorkGroups: () => groups,
      assignWorkGroup,
    });

    // Respects manual ungroup opt-out
    manuallyUngrouped = true;
    match({
      sessionId: "s-1",
      readContext: () => ({ userMessage: "fix sentry", reply: "fixed" }),
      isUnchanged: () => true,
    });
    expect(decide).not.toHaveBeenCalled();

    // Respects low confidence (< 0.80)
    manuallyUngrouped = false;
    const lowDecide = vi.fn().mockResolvedValue({
      group: { choice: "g_0", confidence: 0.74 },
    }) as unknown as JevService["decide"];
    const matchLow = createWorkGroupAutoMatcher({
      decide: lowDecide,
      logger,
      readSession: () => ({ title: "Fix brain crash", workGroup: null }),
      isManuallyUngrouped: () => false,
      listWorkGroups: () => groups,
      assignWorkGroup,
    });
    matchLow({
      sessionId: "s-2",
      readContext: () => ({ userMessage: "maybe sentry", reply: "ok" }),
      isUnchanged: () => true,
    });
    await flushMicrotasks();
    expect(assignWorkGroup).not.toHaveBeenCalled();

    // Assigns cleanly on high confidence
    match({
      sessionId: "s-3",
      readContext: () => ({ userMessage: "triage ADE-BRAIN-B6", reply: "patched" }),
      isUnchanged: () => true,
    });
    await flushMicrotasks();
    expect(assignWorkGroup).toHaveBeenCalledWith("s-3", groups[0].group);

    // Never calls Jev when already grouped
    currentGroup = groups[0].group;
    match({
      sessionId: "s-4",
      readContext: () => ({ userMessage: "triage", reply: "patched" }),
      isUnchanged: () => true,
    });
    expect(decide).toHaveBeenCalledTimes(1);

    // Retries after a null (offline/disabled) Jev response instead of poisoning the signature cache
    const flakyDecide = vi.fn()
      .mockResolvedValueOnce(null)
      .mockResolvedValueOnce({ group: { choice: "g_0", confidence: 0.92 } }) as unknown as JevService["decide"];
    const retryAssign = vi.fn().mockReturnValue(true);
    const matchRetry = createWorkGroupAutoMatcher({
      decide: flakyDecide,
      logger,
      readSession: () => ({ title: "Fix brain crash", workGroup: null }),
      isManuallyUngrouped: () => false,
      listWorkGroups: () => groups,
      assignWorkGroup: retryAssign,
    });
    matchRetry({
      sessionId: "s-5",
      readContext: () => ({ userMessage: "fix sentry", reply: "fixed" }),
      isUnchanged: () => true,
    });
    await flushMicrotasks();
    expect(retryAssign).not.toHaveBeenCalled();
    matchRetry({
      sessionId: "s-5",
      readContext: () => ({ userMessage: "fix sentry", reply: "fixed" }),
      isUnchanged: () => true,
    });
    await flushMicrotasks();
    expect(flakyDecide).toHaveBeenCalledTimes(2);
    expect(retryAssign).toHaveBeenCalledWith("s-5", groups[0].group);
  });

  it("pr_followup verdict honors deterministic blockers and falls back cleanly when Jev returns null", async () => {
    const logger = makeLogger();
    const setVerdict = vi.fn();
    const decide = vi.fn().mockResolvedValue({
      followup: { choice: "clean_done", confidence: 0.85 },
    }) as unknown as JevService["decide"];

    const judge = createMergedPrFollowUpJudge({
      decide,
      logger,
      setVerdict,
      nowIso: () => "2026-12-09T05:00:00.000Z",
    });

    judge({
      sessionId: "s-1",
      prNumber: 3127,
      prTitle: "Fix updater",
      turnKey: "t-1",
      statusNote: "PR #3127 merged",
      reply: "All done and merged to main.",
      isUnchanged: () => true,
    });
    await flushMicrotasks();
    expect(setVerdict).toHaveBeenCalledWith("s-1", {
      kind: "clean_done",
      prNumber: 3127,
      updatedAt: "2026-12-09T05:00:00.000Z",
    });

    const verdict = setVerdict.mock.calls[0][1];

    // Deterministic hard blocker (dirty worktree) MUST override Jev clean_done
    expect(
      classifyMergedPrFollowUp({
        prState: "merged",
        prNumber: 3127,
        laneIsDirty: true,
        jevVerdict: verdict,
      }).kind,
    ).toBe("required_followup");

    // Clean lane with matching Jev clean_done verdict resolves as clean_done
    expect(
      classifyMergedPrFollowUp({
        prState: "merged",
        prNumber: 3127,
        statusNote: "follow up later if needed",
        jevVerdict: verdict,
      }).kind,
    ).toBe("clean_done");

    // Mismatched PR number or null Jev verdict falls back cleanly to deterministic cues
    expect(
      classifyMergedPrFollowUp({
        prState: "merged",
        prNumber: 9999,
        statusNote: "follow up later if needed",
        jevVerdict: verdict,
      }).kind,
    ).toBe("optional_followup");

    // Required post-merge cues must win even when completion text also appears
    expect(
      classifyMergedPrFollowUp({
        prState: "merged",
        prNumber: 3127,
        lastOutputPreview: "Cleanup done. Run the migration after merge.",
      }).kind,
    ).toBe("required_followup");
  });
});
