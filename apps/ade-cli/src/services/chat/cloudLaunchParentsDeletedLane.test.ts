import { expect, it, vi } from "vitest";
import { createCloudLaunchParents } from "./cloudLaunchParents";

/** What a parent hears of a cloud chat it started, once that launch's computer is gone. */
it.each([
  ["its agent had started and reported already: nothing", { phase: "completed", agentStarted: true, gone: true, working: false }, null],
  ["its agent was at work when the lane was deleted: it stops counting, without a wake", { phase: "completed", agentStarted: true, gone: true, working: true }, { resultStatus: "stopped", routeQuietly: true }],
  ["the lane was deleted before the agent started: the same", { phase: "cancelled", agentStarted: false, gone: true, working: true }, { resultStatus: "stopped", routeQuietly: true }],
  ["nobody deleted the computer, and no agent started: a failure, and the parent hears it", { phase: "failed", agentStarted: false, gone: true, working: true }, { resultStatus: "failed", routeQuietly: false }],
  ["its agent runs on: the chat reports for itself", { phase: "completed", agentStarted: true, gone: false, working: true }, null],
])("%s", (_label, { phase, agentStarted, gone, working }, told) => {
  const reportForRemoteChild = vi.fn((_report: Record<string, unknown>) => true);
  const parents = createCloudLaunchParents({
    chats: {
      remoteChild: () => ({ childSessionId: "launch-1", parentChatSessionId: "lead-1", cloud: true, working }),
      reportForRemoteChild,
      bindRemoteChild: () => undefined,
      markRemoteChildStarted: () => undefined,
      noteRemoteChildWorking: () => undefined,
    } as never,
    thisMachine: async () => null,
  });

  parents.launchChanged({ launchId: "launch-1", title: "Fix it", laneName: "Fix it", startedAt: "2026-12-26T00:00:00.000Z", error: null, phase, agentStarted, cloud: { computerGone: gone } } as never, false);

  expect(reportForRemoteChild.mock.calls.map(([report]) => ({ resultStatus: report.resultStatus, routeQuietly: report.routeQuietly === true }))).toEqual(told ? [told] : []);
});
