import { expect, it, vi } from "vitest";
import { createCloudLaunchParents } from "./cloudLaunchParents";

/** What a parent hears of a cloud chat it started, once that chat's computer is gone. It never waits for good, and never hears it twice. */
const harness = (working: boolean, launchStatus?: () => Promise<unknown>) => {
  const child = { childSessionId: "launch-1", parentChatSessionId: "lead-1", machineName: "Fix it", cloud: true, working };
  const told: Array<{ status: unknown; says: unknown; quietly: boolean }> = [];
  const parents = createCloudLaunchParents({
    chats: {
      remoteChild: () => child,
      workingCloudChildren: () => (child.working ? [child] : []),
      reportForRemoteChild: (report: Record<string, unknown>) => {
        child.working = false;
        told.push({ status: report.resultStatus, says: report.wakeText, quietly: report.routeQuietly === true });
        return true;
      },
      bindRemoteChild: () => undefined,
      markRemoteChildStarted: () => undefined,
      noteRemoteChildWorking: () => undefined,
    } as never,
    thisMachine: async () => null,
    ...(launchStatus ? { launchStatus: launchStatus as never } : {}),
  });
  return { parents, told };
};
const DELETED = { status: "stopped", says: "The lane of \"Fix it\" was deleted.", quietly: false };
const LOST = { status: "stopped", says: "The computer of \"Fix it\" is gone. Check what it finished.", quietly: false };

it.each([
  ["reported already", { phase: "completed", agentStarted: true, working: false, cloud: { computerGone: true, computerDeletedBy: "person" } }, []],
  ["at work, its lane deleted by a person", { phase: "completed", agentStarted: true, working: true, cloud: { computerGone: true, computerDeletedBy: "person" } }, [DELETED]],
  ["not started, its lane deleted by a person", { phase: "cancelled", agentStarted: false, working: true, cloud: { computerGone: true, computerDeletedBy: "person" } }, [DELETED]],
  ["at work, its computer lost", { phase: "completed", agentStarted: true, working: true, cloud: { computerGone: true, computerDeletedBy: "other" } }, [LOST]],
  ["its computer lost while the agent started", { phase: "failed", agentStarted: false, working: true, cloud: { computerGone: true, computerDeletedBy: "other", retryRefused: true } }, [LOST]],
  ["its agent runs on", { phase: "completed", agentStarted: true, working: true, cloud: {} }, []],
  ["an old failure, published again at the start of the app", { phase: "failed", agentStarted: false, working: false, cloud: { computerGone: true, computerDeletedBy: "other" } }, []],
])("a launch that ended: %s", (_label, { working, ...launch }, heard) => {
  const { parents, told } = harness(working);
  const changed = { launchId: "launch-1", title: "Fix it", laneName: "Fix it", startedAt: "2026-12-26T00:00:00.000Z", error: null, ...launch } as never;
  parents.launchChanged(changed, false);
  parents.launchChanged(changed, false);
  expect(told).toEqual(heard);
});

it("a computer lost long after its launch ended wakes the parent once, and one that is there does not", async () => {
  vi.useFakeTimers();
  try {
    const status = vi.fn(async (): Promise<unknown> => ({ laneName: "Fix it", updatedAt: 1 }));
    const { parents, told } = harness(true, status);
    await parents.checkLostComputers();
    expect(told).toEqual([]);
    status.mockResolvedValue({ laneName: "Fix it", updatedAt: 1, computerDeletedBy: "other" });
    await parents.checkLostComputers();
    await parents.checkLostComputers();
    expect(told).toEqual([LOST]);
    expect(status).toHaveBeenCalledTimes(2);
  } finally {
    vi.useRealTimers();
  }
});
