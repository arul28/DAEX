import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { LaneSummary, OpenProjectBinding, TerminalSessionSummary } from "../../shared/types";
import type { SessionWorkGroup } from "../../shared/workGroups";
import { useAppStore } from "./appStore";
import {
  patchCrossMachineSessionsWorkGroup,
  reconcileCrossMachineOptimisticSessions,
  resetCrossMachineLaneSyncForTest,
} from "./crossMachineLanes";
import {
  applyHeldWorkGroup,
  createWorkGroupWriter,
  holdWorkGroups,
  WORK_GROUP_WRITE_MAX_MS,
  workGroupWriteOrigin,
  type HeldWorkGroup,
  type WorkGroupChanges,
} from "./workGroupWrites";

const machine = (name: string) => ({
  kind: "remote",
  key: `remote:${name}:proj`,
  targetId: name,
  runtimeName: name,
  projectId: "proj",
  rootPath: "/repo",
  displayName: "repo",
}) as OpenProjectBinding;

const studio = machine("studio");
const laptop = machine("laptop");
const group = (id: string): SessionWorkGroup => ({ id, name: id, icon: null, color: null });
const chat = (id: string, workGroup: SessionWorkGroup | null) => ({
  id,
  laneId: "lane-1",
  startedAt: "2026-07-20T10:05:00.000Z",
  workGroup,
}) as TerminalSessionSummary;

/**
 * A Work tab on the studio, with one chat of its own and one on the laptop.
 * The studio is offline: only the tab's binding still names it.
 */
function openTab() {
  const origin = workGroupWriteOrigin(useAppStore.getState());
  const tab = {
    shows: origin,
    group: group("start") as SessionWorkGroup | null,
    /** The group in the list kept for the tab's project. */
    kept: group("start") as SessionWorkGroup | null,
    held: new Map<string, HeldWorkGroup>(),
  };
  const writer = createWorkGroupWriter({
    tab: () => tab.shows,
    keepTabRows: (changes) => { tab.kept = changes.get("own") ?? null; },
    showTabRows: (changes, state) => {
      tab.group = [...changes.values()][0] ?? null;
      holdWorkGroups(tab.held, changes, state, Date.now());
    },
    showForeignRows: patchCrossMachineSessionsWorkGroup,
  });
  const move = (next: SessionWorkGroup | null, send: (confirmed: WorkGroupChanges) => Promise<WorkGroupChanges>) => writer.write(
    origin,
    [
      { sessionId: "own", binding: studio, current: tab.group, next },
      { sessionId: "far", binding: laptop, current: laptopGroup(), next },
    ],
    send,
  );
  return { tab, move };
}

const laptopGroup = () =>
  useAppStore.getState().crossMachineLanesByMachineId.laptop?.sessions.find((row) => row.id === "far")?.workGroup ?? null;
/** What the list shows after the laptop answers a read with `workGroup`. */
const laptopReads = (workGroup: SessionWorkGroup | null) =>
  reconcileCrossMachineOptimisticSessions(laptop, [chat("far", workGroup)])[0]?.workGroup ?? null;

function deferred() {
  let resolve!: (landed: WorkGroupChanges) => void;
  const promise = new Promise<WorkGroupChanges>((done) => { resolve = done; });
  return { promise, resolve };
}

const bothTook = (workGroup: SessionWorkGroup | null): WorkGroupChanges => new Map([["own", workGroup], ["far", workGroup]]);
const nobodyTook: WorkGroupChanges = new Map();

beforeEach(() => {
  resetCrossMachineLaneSyncForTest();
  useAppStore.setState({ projectBinding: studio, crossMachineLaneScopeKey: null, crossMachineLaneIntendedMachineIds: null, crossMachineLanesByMachineId: {} });
  useAppStore.getState().mergeCrossMachineLanes({
    machineId: "laptop",
    machineName: "Laptop",
    targetId: "laptop",
    projectId: "proj",
    binding: laptop,
    online: true,
    lanes: [{ id: "lane-1", name: "Lane" } as LaneSummary],
    sessions: [chat("far", group("start"))],
  });
});

afterEach(() => {
  resetCrossMachineLaneSyncForTest();
  useAppStore.setState({ projectBinding: null });
  vi.useRealTimers();
});

describe("createWorkGroupWriter", () => {
  it.each([
    ["in one tab", 1],
    ["from two open tabs", 2],
  ])("sends overlapping changes to a chat in order, %s, and rolls the last back to what an earlier one landed", async (_where, tabs) => {
    const one = openTab();
    const two = tabs === 2 ? openTab() : one;
    const slow = deferred();
    const sent: Array<[string, WorkGroupChanges]> = [];
    const first = one.move(group("first"), (confirmed) => {
      sent.push(["first", confirmed]);
      return slow.promise;
    });
    const second = two.move(group("second"), async (confirmed) => {
      sent.push(["second", confirmed]);
      return nobodyTook;
    });
    // The newest choice shows at once, but waits its turn.
    expect(two.tab.group).toEqual(group("second"));
    expect(laptopGroup()).toEqual(group("second"));
    await new Promise(setImmediate);
    expect(sent).toEqual([["first", bothTook(group("start"))]]);

    slow.resolve(bothTook(group("first")));
    await Promise.all([first, second]);
    expect(sent[1]).toEqual(["second", bothTook(group("first"))]);
    expect(one.tab.group).toEqual(group("first"));
    expect(two.tab.group).toEqual(group("first"));
    expect(laptopGroup()).toEqual(group("first"));
    expect(two.tab.held.size).toBe(0);
  });

  it.each([
    ["another project", { projectStateKey: "local:/other-project", binding: null }, group("on screen")],
    ["the laptop's copy, so the laptop's chat is its own", { projectStateKey: laptop.key, binding: laptop }, group("start")],
  ])("ends a failed change after the tab moved to %s", async (_where, shows, onScreen) => {
    const { tab, move } = openTab();
    const answer = deferred();
    const write = move(null, () => answer.promise);
    expect(laptopReads(group("start"))).toBeNull();

    tab.shows = shows;
    tab.group = group("on screen");
    answer.resolve(nobodyTook);
    await write;

    expect(tab.group).toEqual(onScreen);
    expect(tab.kept).toEqual(group("start"));
    expect(laptopGroup()).toEqual(group("start"));
    // No hold is left over the laptop's own answer.
    expect(laptopReads(group("moved since"))).toEqual(group("moved since"));
  });

  it("undoes a change whose sending throws, and does not block the next one", async () => {
    const { tab, move } = openTab();
    await expect(move(null, async () => { throw new Error("connection dropped"); })).rejects.toThrow("connection dropped");
    expect(tab.group).toEqual(group("start"));
    expect(laptopGroup()).toEqual(group("start"));

    await move(group("next"), async () => bothTook(group("next")));
    expect(tab.group).toEqual(group("next"));
    expect(laptopReads(group("start"))).toEqual(group("next"));
  });

  it("gives up on an unanswered change: the next one goes out, and the machine's answers show again", async () => {
    vi.useFakeTimers({ toFake: ["Date", "setTimeout", "clearTimeout"] });
    const { tab, move } = openTab();
    const ownReads = () => applyHeldWorkGroup(tab.held, chat("own", group("start")), Date.now()).workGroup;
    const sent: string[] = [];
    const neverAnswers = (name: string) => () => {
      sent.push(name);
      return new Promise<WorkGroupChanges>(() => undefined);
    };
    const first = move(null, neverAnswers("first"));
    const second = move(group("second"), neverAnswers("second"));

    await vi.advanceTimersByTimeAsync(WORK_GROUP_WRITE_MAX_MS - 1);
    expect(sent).toEqual(["first"]);
    expect(ownReads()).toEqual(group("second"));
    expect(laptopReads(group("start"))).toEqual(group("second"));
    await vi.advanceTimersByTimeAsync(1);
    await first;
    expect(sent).toEqual(["first", "second"]);
    // The change still has its own time: the wait did not use it up.
    expect(ownReads()).toEqual(group("second"));
    expect(laptopReads(group("start"))).toEqual(group("second"));

    await vi.advanceTimersByTimeAsync(WORK_GROUP_WRITE_MAX_MS);
    await second;
    expect(ownReads()).toEqual(group("start"));
    expect(laptopReads(group("start"))).toEqual(group("start"));
  });
});
