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
  holdWorkGroup,
  WORK_GROUP_WRITE_HOLD_MAX_MS,
  type HeldWorkGroup,
  type WorkGroupChanges,
  type WorkGroupWriteOrigin,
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

const projectA: WorkGroupWriteOrigin = { projectStateKey: studio.key, binding: studio };

/**
 * A Work tab on the studio, with one chat of its own and one on the laptop.
 * The studio may be offline: nothing here reads the tab's live address.
 */
function openTab() {
  const tab = {
    shows: projectA.projectStateKey,
    group: group("start") as SessionWorkGroup | null,
    held: new Map<string, HeldWorkGroup>(),
  };
  const writer = createWorkGroupWriter({
    projectStateKey: () => tab.shows,
    showTabRows: (changes, state) => {
      for (const [id, workGroup] of changes) {
        tab.group = workGroup;
        if (state === "released") tab.held.delete(id);
        else tab.held.set(id, holdWorkGroup(workGroup, state === "writing", Date.now()));
      }
    },
    showForeignRows: (binding, changes, state) => {
      patchCrossMachineSessionsWorkGroup(binding, changes, { writing: state === "writing", clearPending: state === "released" });
    },
  });
  const move = (next: SessionWorkGroup | null, send: (confirmed: WorkGroupChanges) => Promise<WorkGroupChanges>) => writer.write(
    projectA,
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
  useAppStore.setState({ projectBinding: null, crossMachineLaneScopeKey: null, crossMachineLaneIntendedMachineIds: null, crossMachineLanesByMachineId: {} });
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
  vi.useRealTimers();
});

describe("createWorkGroupWriter", () => {
  it("sends overlapping changes to a chat in order, and rolls the last back to what an earlier one landed", async () => {
    const { tab, move } = openTab();
    const slow = deferred();
    const sent: Array<[string, WorkGroupChanges]> = [];
    const first = move(group("first"), (confirmed) => {
      sent.push(["first", confirmed]);
      return slow.promise;
    });
    const second = move(group("second"), async (confirmed) => {
      sent.push(["second", confirmed]);
      return nobodyTook;
    });
    // The newest choice shows at once, but waits its turn.
    expect(tab.group).toEqual(group("second"));
    expect(laptopGroup()).toEqual(group("second"));
    await new Promise(setImmediate);
    expect(sent).toEqual([["first", bothTook(group("start"))]]);

    slow.resolve(bothTook(group("first")));
    expect(await first).toEqual([]);
    expect(await second).toEqual([]);
    expect(sent[1]).toEqual(["second", bothTook(group("first"))]);
    expect(tab.group).toEqual(group("first"));
    expect(laptopGroup()).toEqual(group("first"));
    expect(tab.held.size).toBe(0);
  });

  it("ends a failed change on the machine that owns the chat after the tab moved to another project", async () => {
    const { tab, move } = openTab();
    const answer = deferred();
    const write = move(null, () => answer.promise);
    expect(laptopReads(group("start"))).toBeNull();

    tab.shows = "local:/other-project";
    tab.group = group("other project's chat");
    answer.resolve(nobodyTook);
    await write;

    expect(tab.group).toEqual(group("other project's chat"));
    expect(laptopGroup()).toEqual(group("start"));
    // No hold is left over the laptop's own answer.
    expect(laptopReads(group("moved since"))).toEqual(group("moved since"));
  });

  it("undoes a change whose sending throws, and does not block the next one", async () => {
    const { tab, move } = openTab();
    await expect(move(null, async () => { throw new Error("connection dropped"); })).rejects.toThrow("connection dropped");
    expect(tab.group).toEqual(group("start"));
    expect(laptopGroup()).toEqual(group("start"));

    const landed = await move(group("next"), async () => bothTook(group("next")));
    expect(landed.map((target) => target.sessionId)).toEqual(["own", "far"]);
    expect(tab.group).toEqual(group("next"));
    expect(laptopReads(group("start"))).toEqual(group("next"));
  });

  it("stops holding a change over its machine's answers when the write never ends", () => {
    vi.useFakeTimers({ toFake: ["Date"] });
    const { tab, move } = openTab();
    void move(null, () => new Promise(() => undefined));
    const ownReads = () => applyHeldWorkGroup(tab.held, chat("own", group("start")), Date.now()).workGroup;

    vi.setSystemTime(Date.now() + WORK_GROUP_WRITE_HOLD_MAX_MS - 1);
    expect(ownReads()).toBeNull();
    expect(laptopReads(group("start"))).toBeNull();
    vi.setSystemTime(Date.now() + 1);
    expect(ownReads()).toEqual(group("start"));
    expect(laptopReads(group("start"))).toEqual(group("start"));
  });
});
