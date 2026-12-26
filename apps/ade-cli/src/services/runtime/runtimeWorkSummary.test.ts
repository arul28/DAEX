import { describe, expect, it, vi } from "vitest";
import { summarizeRuntimeActivity } from "./runtimeWorkSummary";

function makeRuntime(overrides: Record<string, unknown> = {}) {
  return {
    projectId: "proj-1",
    ptyService: { list: () => [] },
    agentChatService: { hasActiveWorkloads: () => false },
    chatLaunchService: { list: () => [] },
    terminalWatchService: { listActiveWatchedTerminalIds: () => [] },
    prWatchService: { listActiveWatchSnapshots: () => [] },
    appControlService: { hasActiveRecording: () => false },
    logger: { warn: vi.fn() },
    ...overrides,
  } as never;
}

describe("summarizeRuntimeActivity", () => {
  it("reports running lane setups, watched terminals, active PR watches, and active recordings", () => {
    const runtime = makeRuntime({
      chatLaunchService: {
        list: () => [{ phase: "running" }, { phase: "completed" }],
      },
      terminalWatchService: {
        listActiveWatchedTerminalIds: () => ["term-1", "term-2"],
      },
      prWatchService: {
        listActiveWatchSnapshots: () => [{ repoOwner: "a", repoName: "b", githubPrNumber: 7 }],
      },
      appControlService: {
        hasActiveRecording: () => true,
      },
    });

    expect(summarizeRuntimeActivity(runtime)).toEqual({
      activeAgentTurns: 0,
      activeWorkSessions: 0,
      laneSetups: 1,
      watchedTerminals: 2,
      activePrWatches: 1,
      activeRecordings: 1,
    });
  });

  it("fails closed as busy when lane setup, terminal watch, PR watch, or recording reads throw", () => {
    const warn = vi.fn();
    const runtime = makeRuntime({
      chatLaunchService: {
        list: () => {
          throw new Error("launch read failed");
        },
      },
      terminalWatchService: {
        listActiveWatchedTerminalIds: () => {
          throw new Error("watch read failed");
        },
      },
      prWatchService: {
        listActiveWatchSnapshots: () => {
          throw new Error("pr watch read failed");
        },
      },
      appControlService: {
        hasActiveRecording: () => {
          throw new Error("recording read failed");
        },
      },
      logger: { warn },
    });

    expect(summarizeRuntimeActivity(runtime)).toEqual({
      activeAgentTurns: 0,
      activeWorkSessions: 0,
      laneSetups: 1,
      watchedTerminals: 1,
      activePrWatches: 1,
      activeRecordings: 1,
    });
    expect(warn).toHaveBeenCalledTimes(4);
  });

  it("excludes chats waiting on a person from keep-awake activeAgentTurns while keeping them in waitingOnPersonTurns", () => {
    const runtime = makeRuntime({
      agentChatService: {
        hasActiveWorkloads: () => true,
        hasKeepAwakeWorkloads: () => false,
      },
    });

    expect(summarizeRuntimeActivity(runtime)).toEqual({
      activeAgentTurns: 0,
      waitingOnPersonTurns: 1,
      runningAgents: 1,
      activeWorkSessions: 0,
    });
  });
});
