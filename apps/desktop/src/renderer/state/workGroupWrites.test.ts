import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { LaneSummary, OpenProjectBinding, TerminalSessionSummary } from "../../shared/types";
import type { SessionWorkGroup } from "../../shared/workGroups";
import { withSessionWorkGroups } from "../lib/sessionListCache";
import {
  createProjectAppStore,
  registerProjectSurfaceStore,
  releaseProjectAppStore,
  retainProjectAppStoreState,
  useAppStore,
} from "./appStore";
import {
  patchCrossMachineSessionsWorkGroup,
  reconcileCrossMachineOptimisticSessions,
  resetCrossMachineLaneSyncForTest,
} from "./crossMachineLanes";
import {
  applyHeldWorkGroup,
  createWorkGroupWriter,
  holdWorkGroups,
  keepWorkGroups,
  WORK_GROUP_WRITE_MAX_MS,
  workGroupWriteOrigin,
  type HeldWorkGroup,
  type WorkGroupChanges,
  type WorkGroupSend,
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

/** The lists kept for every tab, by project and chat. */
const keptLists = new Map<string, SessionWorkGroup | null>();
const keptOf = (project: OpenProjectBinding, sessionId: string) => keptLists.get(`${project.key} ${sessionId}`);

/** Closes the Work pages a test opened. */
const openPages: Array<() => void> = [];

/**
 * A Work tab on the studio, with one chat of its own and one on the laptop.
 * The studio is offline: only the tab's binding still names it.
 */
function openTab(on: OpenProjectBinding = studio) {
  const origin = workGroupWriteOrigin({ project: null, projectBinding: on });
  const tab = {
    shows: origin,
    group: group("start") as SessionWorkGroup | null,
    held: new Map<string, HeldWorkGroup>(),
  };
  const writer = createWorkGroupWriter({
    tab: () => tab.shows,
    keepTabRows: (changes, owner) => {
      for (const [sessionId, workGroup] of changes) keptLists.set(`${owner.projectStateKey} ${sessionId}`, workGroup);
    },
    showTabRows: (changes, state) => {
      tab.group = [...changes.values()][0] ?? null;
      holdWorkGroups(tab.held, changes, state, Date.now());
    },
    showForeignRows: patchCrossMachineSessionsWorkGroup,
  });
  openPages.push(writer.attach());
  const move = (next: SessionWorkGroup | null, send: WorkGroupSend) => writer.write(
    origin,
    [
      { sessionId: "own", binding: studio, current: tab.group, next },
      { sessionId: "far", binding: laptop, current: laptopGroup(), next },
    ],
    send,
  );
  return { tab, move, writer, origin };
}

const laptopGroup = () =>
  useAppStore.getState().crossMachineLanesByMachineId.laptop?.sessions.find((row) => row.id === "far")?.workGroup ?? null;
/** What the list shows after the laptop answers a read with `workGroup`. */
const laptopReads = (workGroup: SessionWorkGroup | null) =>
  reconcileCrossMachineOptimisticSessions(laptop, [chat("far", workGroup)])[0]?.workGroup ?? null;

function deferred() {
  let resolve!: () => void;
  const promise = new Promise<void>((done) => { resolve = done; });
  return { promise, resolve };
}

const both = (workGroup: SessionWorkGroup | null): WorkGroupChanges => new Map([["own", workGroup], ["far", workGroup]]);

beforeEach(() => {
  resetCrossMachineLaneSyncForTest();
  keptLists.clear();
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
  for (const close of openPages.splice(0)) close();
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
    const first = one.move(group("first"), async ({ confirmed, landed }) => {
      sent.push(["first", confirmed]);
      await slow.promise;
      landed.set("own", group("first")).set("far", group("first"));
    });
    const second = two.move(group("second"), async ({ confirmed }) => { sent.push(["second", confirmed]); });
    // The newest choice shows at once, but waits its turn.
    expect(two.tab.group).toEqual(group("second"));
    expect(laptopGroup()).toEqual(group("second"));
    await new Promise(setImmediate);
    expect(sent).toEqual([["first", both(group("start"))]]);

    slow.resolve();
    await Promise.all([first, second]);
    expect(sent[1]).toEqual(["second", both(group("first"))]);
    expect(one.tab.group).toEqual(group("first"));
    expect(two.tab.group).toEqual(group("first"));
    expect(laptopGroup()).toEqual(group("first"));
    // Also in the tab whose change was overtaken: its hold would hide the newer group.
    expect([one.tab.held.size, two.tab.held.size]).toEqual([0, 0]);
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
    answer.resolve();
    await write;

    expect(tab.group).toEqual(onScreen);
    expect(keptOf(studio, "own")).toEqual(group("start"));
    expect(laptopGroup()).toEqual(group("start"));
    // No hold is left over the laptop's own answer.
    expect(laptopReads(group("moved since"))).toEqual(group("moved since"));
  });

  it.each([
    ["on the same machine", studio],
    ["on another machine", laptop],
  ])("keeps the newer change in the lists when the tab that made it is %s", async (_where, machineOfTwo) => {
    const one = openTab();
    const two = openTab(machineOfTwo);
    const target = (next: SessionWorkGroup) => [{ sessionId: "own", binding: studio, current: group("start"), next }];
    const slow = { first: deferred(), second: deferred() };
    const first = one.writer.write(one.origin, target(group("first")), async ({ landed }) => {
      await slow.first.promise;
      landed.set("own", group("first"));
    });
    const second = two.writer.write(two.origin, target(group("second")), async ({ landed }) => {
      await slow.second.promise;
      landed.set("own", group("second"));
    });
    const kept = [keptOf(studio, "own")];
    // The overtaken change ends while the newer one is still on its way.
    slow.first.resolve();
    await first;
    kept.push(keptOf(studio, "own"));
    slow.second.resolve();
    await second;
    kept.push(keptOf(studio, "own"));
    expect(kept).toEqual([group("second"), group("second"), group("second")]);
    expect(keptOf(laptop, "own")).toBeUndefined();
  });

  it("shows a newer change from another tab in the chat's own tab, and keeps it when that tab leaves memory", async () => {
    const rows = { [studio.key]: [chat("own", group("start"))] };
    useAppStore.setState({ sessionsCacheByProject: rows });
    /** A Work page with its project's own store, where it mirrors the rows on screen. */
    const openPage = (on: OpenProjectBinding) => {
      const store = createProjectAppStore({ rootPath: on.rootPath, displayName: "repo", baseRef: "main" }, on);
      registerProjectSurfaceStore(on.key, store);
      const origin = workGroupWriteOrigin({ project: null, projectBinding: on });
      const writer = createWorkGroupWriter({
        tab: () => origin,
        keepTabRows: (changes, owner) => keepWorkGroups(store, changes, owner),
        showTabRows: (changes) => store.setState((prev) => ({
          sessionsCacheByProject: {
            ...prev.sessionsCacheByProject,
            [on.key]: withSessionWorkGroups(prev.sessionsCacheByProject[on.key] ?? [], changes),
          },
        })),
        showForeignRows: patchCrossMachineSessionsWorkGroup,
      });
      openPages.push(writer.attach());
      const move = (next: SessionWorkGroup, send: WorkGroupSend) =>
        writer.write(origin, [{ sessionId: "own", binding: studio, current: group("start"), next }], send);
      return { store, move };
    };
    const own = openPage(studio);
    const other = openPage(laptop);
    own.store.setState({ sessionsCacheByProject: rows });
    const shown = () => own.store.getState().sessionsCacheByProject[studio.key]?.[0]?.workGroup;

    const slow = { first: deferred(), second: deferred() };
    const first = own.move(group("first"), () => slow.first.promise);
    const second = other.move(group("second"), async ({ landed }) => {
      await slow.second.promise;
      landed.set("own", group("second"));
    });
    expect(shown()).toEqual(group("second"));
    // The overtaken change fails, which says nothing about the newer one.
    slow.first.resolve();
    await first;
    expect(shown()).toEqual(group("second"));
    slow.second.resolve();
    await second;
    expect(shown()).toEqual(group("second"));

    retainProjectAppStoreState(own.store, studio);
    releaseProjectAppStore(own.store, studio);
    releaseProjectAppStore(other.store, laptop);
    expect(useAppStore.getState().sessionsCacheByProject[studio.key]?.[0]?.workGroup).toEqual(group("second"));
  });

  it.each([
    ["a local tab while another machine's copy with the same folder is in front", {
      kind: "local", key: "/repo", rootPath: "/repo", displayName: "repo",
    } as OpenProjectBinding, "/repo"],
    ["a tab behind an Upstream chat that has its key", studio, studio.key],
  ])("changes the rows of %s", (_label, owner, key) => {
    // The root store has the studio's copy in front, also at "/repo".
    useAppStore.setState({ project: { rootPath: "/repo", displayName: "repo", baseRef: "main" } });
    const rows = { [key]: [chat("own", group("start"))] };
    const open = (on: OpenProjectBinding) => {
      const store = createProjectAppStore({ rootPath: on.rootPath, displayName: "repo", baseRef: "main" }, on, { register: false });
      registerProjectSurfaceStore(on.key, store);
      store.setState({ sessionsCacheByProject: rows });
      return store;
    };
    const tab = open(owner);
    const front = open(studio);
    try {
      keepWorkGroups(front, new Map([["own", group("next")]]), { projectStateKey: key, binding: owner });
      expect(tab.getState().sessionsCacheByProject[key]?.[0]?.workGroup).toEqual(group("next"));
    } finally {
      releaseProjectAppStore(front, studio);
      releaseProjectAppStore(tab, owner);
      useAppStore.setState({ project: null });
    }
  });

  it("shows a change on its way in a page that opens meanwhile, over what its first read says", async () => {
    const slow = deferred();
    const moved = openTab().move(group("next"), async () => { await slow.promise; throw new Error("offline"); });
    const { tab } = openTab();
    const reads = () => applyHeldWorkGroup(tab.held, chat("own", group("start")), Date.now()).workGroup;
    expect([tab.group, reads()]).toEqual([group("next"), group("next")]);
    slow.resolve();
    await moved.catch(() => undefined);
    expect([tab.group, reads()]).toEqual([group("start"), group("start")]);
  });

  it("undoes a change whose sending throws, and does not block the next one", async () => {
    const { tab, move } = openTab();
    await expect(move(null, async () => { throw new Error("connection dropped"); })).rejects.toThrow("connection dropped");
    expect(tab.group).toEqual(group("start"));
    expect(laptopGroup()).toEqual(group("start"));

    await move(group("next"), async ({ landed }) => { landed.set("own", group("next")).set("far", group("next")); });
    expect(tab.group).toEqual(group("next"));
    expect(laptopReads(group("start"))).toEqual(group("next"));
  });

  it("gives up on a machine that never answers: what the other one took stays, and the next change goes out", async () => {
    vi.useFakeTimers({ toFake: ["Date", "setTimeout", "clearTimeout"] });
    const { tab, move, writer, origin } = openTab();
    const ownReads = () => applyHeldWorkGroup(tab.held, chat("own", group("start")), Date.now()).workGroup;
    const sent: Array<Parameters<WorkGroupSend>[0]> = [];
    const first = move(null, (write) => {
      sent.push(write);
      write.landed.set("own", null);
      return new Promise(() => undefined);
    });
    const second = move(group("second"), (write) => {
      sent.push(write);
      return new Promise(() => undefined);
    });
    // A chat that moved has the same id on the laptop. That copy has its own group, and its own queue.
    let laptopCopy: WorkGroupChanges | undefined;
    void writer.write(
      origin,
      [{ sessionId: "own", binding: laptop, current: group("elsewhere"), next: null }],
      async ({ confirmed }) => { laptopCopy = confirmed; },
    );
    await vi.advanceTimersByTimeAsync(0);
    expect(laptopCopy).toEqual(new Map([["own", group("elsewhere")]]));

    await vi.advanceTimersByTimeAsync(WORK_GROUP_WRITE_MAX_MS - 1);
    expect(sent).toHaveLength(1);
    expect(sent[0]!.signal.aborted).toBe(false);
    expect(ownReads()).toEqual(group("second"));
    expect(laptopReads(group("start"))).toEqual(group("second"));
    await vi.advanceTimersByTimeAsync(1);
    await first;
    // The first one may still wake up: it is told to send nothing more.
    expect(sent.map(({ signal }) => signal.aborted)).toEqual([true, false]);
    expect(sent[1]!.confirmed).toEqual(new Map([["own", null], ["far", group("start")]]));
    // The change still has its own time: the wait did not use it up.
    expect(ownReads()).toEqual(group("second"));
    expect(laptopReads(group("start"))).toEqual(group("second"));

    await vi.advanceTimersByTimeAsync(WORK_GROUP_WRITE_MAX_MS);
    await second;
    expect(tab.group).toBeNull();
    expect(laptopGroup()).toEqual(group("start"));
    expect(ownReads()).toEqual(group("start"));
    expect(laptopReads(group("start"))).toEqual(group("start"));
  });
});
