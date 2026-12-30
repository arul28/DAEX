/* @vitest-environment jsdom */

import { createElement, type ReactNode } from "react";
import { act, renderHook } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { LaneSummary, OpenProjectBinding, RecentProjectSummary, TerminalSessionSummary } from "../../shared/types";
import { SESSIONS_INVALIDATED_SESSION_ID, type TerminalSessionChangedEvent } from "../../shared/types/sessions";
import { detectPushDivergence } from "../../shared/laneDivergence";
import { THIS_MACHINE_ID } from "../../shared/machineIdentity";
import { buildRepositoryCopies, type RepositoryTab } from "../../shared/repositoryTab";
import { withCtoFolder } from "../components/cto/ctoHomeMachine";
import { AppStoreProvider, createProjectAppStore, useAppStore, type CrossMachineMachineLanes } from "./appStore";
import { buildAllMachineLanes, createLaneMachineRouter } from "./laneMachineRouting";
import { rowShowsConnected, sessionOwnerBindings } from "./cloudRestingRows";
import { machineOnline, refreshCloudSavedChats, shouldHoldThreadCommentOnDevice } from "./cloudSavedChatsSync";
import { useCloudMachines } from "../components/remoteTargets/useCloudMachines";
import {
  buildCrossMachineLaneRows,
  cancelCrossMachineOptimisticChatSession,
  patchCrossMachineSessionsWorkGroup,
  reconcileCrossMachineOptimisticSessions,
  refreshCrossMachineSessionsForBinding,
  resetCrossMachineLaneSyncForTest,
  retainCrossMachineHydratedSession,
  selectOtherMachineBranchStates,
  startCrossMachineLaneSync,
  unionSlotIdForBinding,
  useCloudViewOnScreen,
  useCrossMachineLaneSync,
  useRetainedCrossMachineSlices,
  resolveThisMachineBindingForOrigin,
  resolveThisMachineCtoBinding,
} from "./crossMachineLanes";
import { createSessionFeeds } from "./crossMachineSessionFeeds";
import { publishAccountStatus } from "../lib/account";
import { accountScope } from "./accountScopedStorage";
import { forgetKeptSlices } from "./crossMachineLaneMemory";

const originalAde = globalThis.window.ade;

function makeLane(overrides: Partial<LaneSummary> = {}): LaneSummary {
  return {
    id: "lane-1",
    name: "Lane One",
    laneType: "worktree",
    baseRef: "main",
    branchRef: "feature/one",
    worktreePath: "/tmp/lane-one",
    isEditProtected: false,
    status: { dirty: false, ahead: 0, behind: 0, remoteBehind: 0, rebaseInProgress: false },
    color: null,
    icon: null,
    tags: [],
    createdAt: "2026-07-20T10:00:00.000Z",
    ...overrides,
  } as LaneSummary;
}

function makeSession(overrides: Partial<TerminalSessionSummary> = {}): TerminalSessionSummary {
  return {
    id: "session-1",
    laneId: "lane-1",
    laneName: "Lane One",
    ptyId: null,
    tracked: true,
    pinned: false,
    manuallyNamed: false,
    goal: null,
    toolType: "claude-chat",
    title: "Foreign chat",
    status: "running",
    startedAt: "2026-07-20T10:05:00.000Z",
    endedAt: null,
    exitCode: null,
    transcriptPath: null,
    headShaStart: null,
    headShaEnd: null,
    lastOutputPreview: null,
    lastActivityAt: null,
    summary: null,
    runtimeState: "running",
    resumeCommand: null,
    ...overrides,
  } as TerminalSessionSummary;
}

/** jsdom reports `visible` and has no API to change it. */
function setDocumentVisibility(state: "visible" | "hidden"): void {
  Object.defineProperty(document, "visibilityState", {
    configurable: true,
    get: () => state,
  });
  document.dispatchEvent(new Event("visibilitychange"));
}

beforeEach(() => {
  setDocumentVisibility("visible");
  useAppStore.setState({
    lanes: [],
    projectBinding: null,
    crossMachineLaneScopeKey: null,
    crossMachineLaneIntendedMachineIds: null,
    crossMachineLanesByMachineId: {},
  });
  resetCrossMachineLaneSyncForTest();
});

afterEach(() => {
  resetCrossMachineLaneSyncForTest();
  vi.useRealTimers();
  if (originalAde === undefined) {
    delete (globalThis.window as any).ade;
  } else {
    globalThis.window.ade = originalAde;
  }
});

describe("offline machines stay in the sidebar, dimmed", () => {

  it("keeps the last known lanes when a read fails", () => {
    const store = useAppStore.getState();
    store.mergeCrossMachineLanes({
      machineId: "target-studio",
      machineName: "Mac Studio (12)",
      online: true,
      lanes: [makeLane({ id: "lane-foreign" })],
    });
    // A failed read records the error and nothing else.
    useAppStore.getState().mergeCrossMachineLanes({
      machineId: "target-studio",
      machineName: "Mac Studio (12)",
      error: "lane.list timed out after 8000ms",
    });

    const entry = useAppStore.getState().crossMachineLanesByMachineId["target-studio"];
    expect(entry.error).toContain("timed out");
    expect(entry.lanes.map((lane) => lane.id)).toEqual(["lane-foreign"]);
  });

});

describe("selectOtherMachineBranchStates", () => {
  it("produces the branch state the push-divergence guard needs", () => {
    useAppStore.setState({
      lanes: [makeLane({ id: "lane-local", branchRef: "refs/heads/feature/shared" })],
      crossMachineLanesByMachineId: {
        "target-studio": {
          machineId: "target-studio",
          machineName: "Mac Studio (12)",
          targetId: "target-studio",
          projectId: "project-a",
          online: true,
          lanes: [
            makeLane({
              id: "lane-foreign",
              branchRef: "feature/shared",
              status: { dirty: false, ahead: 3, behind: 0, remoteBehind: 0, rebaseInProgress: false },
            }),
          ],
          sessions: [],
          prs: [],
          lastSyncedAtMs: 1,
          lanesSyncedAtMs: 1,
          error: null,
        },
      },
    });

    const others = selectOtherMachineBranchStates(useAppStore.getState(), "lane-local");
    expect(others).toEqual([
      {
        machineId: "target-studio",
        machineName: "Mac Studio (12)",
        branchRef: "feature/shared",
        headSha: null,
        ahead: 3,
        behind: 0,
      },
    ]);

    const warning = detectPushDivergence({
      current: {
        machineId: THIS_MACHINE_ID,
        machineName: "This computer",
        branchRef: "feature/shared",
        headSha: null,
        ahead: 1,
        behind: 0,
      },
      others,
    });
    expect(warning).toEqual({
      machineName: "Mac Studio (12)",
      aheadBy: 3,
      branchRef: "feature/shared",
    });
  });

  // Two clones on one computer both have a `primary` lane.
  it.each<[string, "a" | "b", string]>([
    ["the tab's own clone", "a", "b"],
    ["the other clone, from a chat pinned to it", "b", "a"],
  ])("warns %s about the unpushed clone beside it, never about itself", (_label, pushing, other) => {
    const binding = (name: string): OpenProjectBinding =>
      ({ kind: "local", key: `local:/repo-${name}`, rootPath: `/repo-${name}`, displayName: name });
    const primary = (ahead: number) => makeLane({
      id: "primary",
      branchRef: "main",
      status: { dirty: false, ahead, behind: 0, remoteBehind: 0, rebaseInProgress: false },
    });
    const aheadOf = { a: 2, b: 3 };
    useAppStore.setState({
      projectBinding: binding("a"),
      lanes: [primary(aheadOf.a)],
      crossMachineLanesByMachineId: {
        "this-mac#checkout:/repo-b": {
          machineId: "this-mac#checkout:/repo-b", machineName: "This computer", targetId: null, projectId: null, online: true,
          binding: binding("b"), lanes: [primary(aheadOf.b)], sessions: [], prs: [], lastSyncedAtMs: 1, lanesSyncedAtMs: 1, error: null,
        },
      },
    });
    const guard = binding(pushing);
    const others = selectOtherMachineBranchStates(useAppStore.getState(), "primary", guard);
    expect(others.map((entry) => entry.ahead)).toEqual([aheadOf[other as "a" | "b"]]);
    expect(detectPushDivergence({
      current: { machineId: unionSlotIdForBinding(guard), machineName: "This computer", branchRef: "main", headSha: null, ahead: aheadOf[pushing], behind: 0 },
      others,
    })).toMatchObject({ aheadBy: aheadOf[other as "a" | "b"] });
  });
});

describe("sessionOwnerBindings", () => {
  it("keeps the tab's own chat on the tab when a clone with a copied .ade lists the same id", () => {
    const own: OpenProjectBinding = { kind: "local", key: "local:/repo-a", rootPath: "/repo-a", displayName: "a" };
    const clone: OpenProjectBinding = { kind: "local", key: "local:/repo-b", rootPath: "/repo-b", displayName: "b" };
    const slice: CrossMachineMachineLanes = {
      machineId: "this-mac#checkout:/repo-b", machineName: "This computer", targetId: null, projectId: null, online: true, binding: clone,
      lanes: [], sessions: [makeSession({ id: "copied" }), makeSession({ id: "clone-only" })], prs: [], lastSyncedAtMs: 1, lanesSyncedAtMs: 1, error: null,
    };
    const owners = sessionOwnerBindings([slice], { binding: own, sessionIds: new Set(["copied"]) });
    expect(owners.get("copied")).toBe(own);
    expect(owners.get("clone-only")).toBe(clone);
  });
});

/** One pinned machine read, as the union issues it: which list, with what arguments. */
type MachineReadRequest = { domain: "lane" | "session" | "pr"; action: string; args?: unknown };

/**
 * The pinned list reads (`lanes.list`, `sessions.list`, `prs.listAll`) the
 * union sends with a machine's binding, all answered by one `read`, so a test
 * counts and answers every machine read in one place.
 */
function pinnedMachineReads(read: (request: MachineReadRequest, binding: unknown) => Promise<unknown>) {
  return {
    lanes: { list: vi.fn((args: unknown, binding: unknown) => read({ domain: "lane", action: "list", args }, binding)) },
    sessions: { list: vi.fn((args: unknown, binding: unknown) => read({ domain: "session", action: "list", args }, binding)) },
    prs: { listAll: vi.fn((binding: unknown) => read({ domain: "pr", action: "listAll" }, binding)) },
  };
}

describe("this computer's other checkouts of the tab's repository", () => {
  it("never answers with a Git worktree for the repository, also one marked main", () => {
    const origin = "git@github.com:acme/repo-a.git";
    const folder = (rootPath: string, extra: Partial<RecentProjectSummary> = {}): RecentProjectSummary =>
      ({ rootPath, displayName: "Repo A", lastOpenedAt: "", exists: true, kind: "local", gitOriginUrl: origin, ...extra });
    const worktree = folder("/work/wt", { isMain: true, worktreeOf: { rootPath: "/work/repo-a", displayName: "repo-a" } });
    const clone = folder("/work/repo-a");
    expect(resolveThisMachineBindingForOrigin([worktree, clone], origin)?.rootPath).toBe("/work/repo-a");
    expect(resolveThisMachineBindingForOrigin([worktree], origin, new Set([worktree.rootPath]))).toBeNull();
    // The CTO alone can live in one: another folder here would be a second, empty CTO.
    const ctoAt = (...folders: RecentProjectSummary[]) => resolveThisMachineCtoBinding(folders, ["https://github.com/acme/old-name", origin])?.rootPath ?? null;
    const main = { ...clone, isMain: true };
    const holder = { ...worktree, isMain: false, holdsCto: true };
    expect(ctoAt(main, holder)).toBe("/work/wt");
    expect(ctoAt(holder)).toBe("/work/wt");
    expect(ctoAt(worktree, folder("/work/second"), main)).toBe("/work/repo-a");
    expect(ctoAt(worktree)).toBeNull();
    expect(ctoAt(main, { ...holder, exists: false })).toBe("/work/repo-a");
    expect(ctoAt({ ...holder, gitOriginUrl: "git@github.com:acme/other.git" }, folder("/work/no-origin", { gitOriginUrl: null }))).toBeNull();
  });

  // The machine list says a computer with only a worktree has no copy, but every CTO call needs the CTO's folder there.
  it.each([
    ["reaches the CTO in a Git worktree that is the computer's only folder", true, { hasRepo: true, routable: true, rootPath: "/box/wt" }],
    ["never takes a worktree the CTO does not live in", false, { hasRepo: false, routable: false, rootPath: null }],
  ])("%s", (_label, holdsCto, expected) => {
    const tab: RepositoryTab = { kind: "account", id: "ap_1", displayName: "repo-a", iconDataUrl: null, host: "github.com", repoKeys: ["repo:github.com/acme/repo-a"] };
    const folders = buildRepositoryCopies(tab, {
      accountCopies: null,
      connections: [{
        state: "connected",
        target: { id: "box", name: "Box", hostname: "box" },
        projects: [{ projectId: "wt", rootPath: "/box/wt", displayName: "repo-a", gitOriginUrl: "git@github.com:acme/repo-a.git", exists: true, holdsCto, worktreeOf: { rootPath: "/gone/repo-a", displayName: "repo-a" } }],
      }],
      thisMachine: null,
    } as unknown as Parameters<typeof buildRepositoryCopies>[1], { withCtoWorktree: true });
    const box = { machineId: "box", machineName: "Box", online: true, pin: null, hasRepo: false, routable: false } as unknown as Parameters<typeof withCtoFolder>[0];
    const { hasRepo, routable, pin } = withCtoFolder(box, folders);
    expect({ hasRepo, routable, rootPath: pin?.rootPath ?? null }).toEqual(expected);
  });

  it("lists the chats of a clone only the brain registers, read from that clone, once the brain connects", async () => {
    const origin = "git@github.com:acme/repo-a.git";
    const folder = (rootPath: string, extra: Record<string, unknown> = {}) => ({
      rootPath, displayName: "Repo A", lastOpenedAt: "", exists: true, kind: "local", gitOriginUrl: origin, ...extra,
    });
    const status: { emit: ((next: unknown) => void) | null } = { emit: null };
    let brainAnswers = false;
    const readFrom = new Set<string>();
    window.ade = {
      ...pinnedMachineReads(async (request, binding) => {
        const key = (binding as OpenProjectBinding).key;
        readFrom.add(key);
        if (request.domain === "lane") return [makeLane()];
        return request.domain === "session" ? [makeSession({ id: `chat of ${key}` })] : [];
      }),
      app: { onRuntimeStatusChanged: (listener: (next: unknown) => void) => { status.emit = listener; return () => undefined; } },
      project: {
        listRecent: async () => [folder("C:\\Work\\repo-a")],
        // The brain spells the tab's own folder in its own way, and registers a lane's worktree too.
        listThisComputer: async () => (brainAnswers
          ? [
            folder("c:/work/repo-a"),
            folder("D:\\sandbox\\repo-a"),
            folder("D:\\lanes\\one", { worktreeOf: { rootPath: "C:\\Work\\repo-a", displayName: "Repo A" } }),
          ]
          : null),
      },
      remoteRuntime: {
        getConnectionSnapshot: async () => ({ connections: [], connectedCount: 0, updatedAt: 1 }),
        onConnectionSnapshotChanged: () => () => undefined,
      },
    } as unknown as typeof window.ade;
    useAppStore.setState({
      project: { rootPath: "C:\\Work\\repo-a", displayName: "Repo A", baseRef: "main" } as never,
      projectBinding: { kind: "local", key: "local:C:\\Work\\repo-a", rootPath: "C:\\Work\\repo-a", displayName: "Repo A" },
    });

    const surface = renderHook(() => useCrossMachineLaneSync(true));
    await act(async () => {});
    expect(readFrom).toEqual(new Set());

    brainAnswers = true;
    await act(async () => { status.emit?.({ connectionState: "connected", pid: 1 }); });
    await vi.waitFor(() => {
      const chats = Object.values(useAppStore.getState().crossMachineLanesByMachineId).flatMap((slice) => slice.sessions.map((session) => session.id));
      expect(chats).toEqual(["chat of local:D:\\sandbox\\repo-a"]);
    });
    expect(readFrom).toEqual(new Set(["local:D:\\sandbox\\repo-a"]));
    surface.unmount();
    useAppStore.setState({ project: null });
  });
});

describe("cross-machine refresh scheduling", () => {

  // Main refuses a local folder the window may not reach (its origin changed
  // since the tab resolved its folders, or main does not count it as the tab's
  // repository). The answer repeats on every read; it is not a machine failure.

  it("drops a read still on its way when the last account's slices are forgotten", async () => {
    vi.useFakeTimers();
    const firstRead: { answer: (() => void) | null } = { answer: null };
    let laneReads = 0;
    const machineRead = vi.fn(async (request: MachineReadRequest): Promise<unknown> => {
      if (request.domain !== "lane") return [];
      laneReads += 1;
      // The first read was asked for the last account; the next one never answers here.
      if (laneReads > 1) return new Promise(() => {});
      await new Promise<void>((resolve) => { firstRead.answer = resolve; });
      return [{ id: "lane-of-last-account", name: "Theirs", branchRef: "feature/theirs" }];
    });
    window.ade = {
      ...pinnedMachineReads(machineRead),
      remoteRuntime: {
        getConnectionSnapshot: vi.fn(async () => ({
          connections: [{
            state: "connected",
            target: { id: "target-studio", name: "Mac Studio (12)", hostname: "studio" },
            projects: [{
              projectId: "project-a",
              rootPath: "/repo-a",
              displayName: "Repo A",
              gitOriginUrl: "git@github.com:acme/repo-a.git",
            }],
          }],
          connectedCount: 1,
        })),
        onConnectionSnapshotChanged: vi.fn(() => () => {}),
      },
    } as unknown as typeof window.ade;

    const stop = startCrossMachineLaneSync({
      scopeKey: "local:/repo-a",
      repoDisplayName: "Repo A",
      repoOriginUrl: "git@github.com:acme/repo-a.git",
      boundTargetId: null,
      boundProjectId: null,
    });
    await Promise.resolve();
    await vi.advanceTimersByTimeAsync(400);
    expect(firstRead.answer).not.toBeNull();

    // A sign-out or another account, while that read is out.
    forgetKeptSlices();
    firstRead.answer?.();
    await vi.advanceTimersByTimeAsync(400);

    const slice = useAppStore.getState().crossMachineLanesByMachineId["target-studio"];
    expect(slice?.lanes.map((lane) => lane.id) ?? []).not.toContain("lane-of-last-account");

    stop();
  });

  it("a page in front keeps its repository when the tab behind it starts later, and gives it back", async () => {
    window.ade = {} as unknown as typeof window.ade;
    const scope = (name: string) => ({
      scopeKey: `remote:${name}`,
      repoDisplayName: name,
      repoOriginUrl: `git@github.com:acme/${name}.git`,
      boundTargetId: null,
      boundProjectId: null,
    });
    const scopeNow = () => useAppStore.getState().crossMachineLaneScopeKey;

    const stopFront = startCrossMachineLaneSync(scope("in-front"), { front: true });
    const stopTab = startCrossMachineLaneSync(scope("tab-behind"));
    expect(scopeNow()).toBe("remote:in-front");

    stopFront();
    await Promise.resolve();
    expect(scopeNow()).toBe("remote:tab-behind");
    stopTab();
  });

  // The bug this whole change exists to fix: a foreign machine's PR rows live in
  // ITS database, so they were never fetched and its cards/headers rendered no
  // PR badge until the project tab was rebound to that machine.

});

describe("believing a drop before a machine dims", () => {
  const CONNECTED_TARGET = {
    id: "target-studio",
    name: "Mac Studio (12)",
    hostname: "studio",
  };
  const PROJECTS = [{
    projectId: "project-a",
    rootPath: "/repo-a",
    displayName: "Repo A",
    gitOriginUrl: "git@github.com:acme/repo-a.git",
  }];

  function snapshot(state: string) {
    return {
      connections: [{ state, target: CONNECTED_TARGET, projects: PROJECTS }],
      connectedCount: state === "connected" ? 1 : 0,
    };
  }

  const entry = () =>
    useAppStore.getState().crossMachineLanesByMachineId["target-studio"];
  const isOnline = () => entry()?.online;

  // Seeded AFTER the sync starts: `startCrossMachineLaneSync` applies its repo
  // scope, which clears slices carried over from another scope.
  function seedMachine(): void {
    useAppStore.getState().mergeCrossMachineLanes({
      machineId: "target-studio",
      machineName: "Mac Studio (12)",
      targetId: "target-studio",
      projectId: "project-a",
      online: true,
      lanes: [makeLane({ id: "lane-foreign" })],
      sessions: [makeSession({ id: "session-foreign", laneId: "lane-foreign" })],
    });
  }

  it("does not let a read that was in flight across a disconnect resurrect the machine", async () => {
    vi.useFakeTimers();
    const pendingReads: Array<(value: { result: unknown }) => void> = [];
    const snapshots: { emit: ((next: unknown) => void) | null } = { emit: null };
    window.ade = {
      remoteRuntime: {
        callAction: vi.fn(
          () => new Promise<{ result: unknown }>((resolve) => pendingReads.push(resolve)),
        ),
        getConnectionSnapshot: vi.fn(async () => snapshot("connected")),
        onConnectionSnapshotChanged: vi.fn((listener: (next: unknown) => void) => {
          snapshots.emit = listener;
          return () => { snapshots.emit = null; };
        }),
      },
    } as unknown as typeof window.ade;
    const stop = startCrossMachineLaneSync({
      scopeKey: "local:/repo-a",
      repoDisplayName: "Repo A",
      repoOriginUrl: "git@github.com:acme/repo-a.git",
      boundTargetId: null,
      boundProjectId: null,
    });
    await Promise.resolve();
    await vi.advanceTimersByTimeAsync(400);
    seedMachine();

    // Machine drops while its lane/session read is still in flight, and its
    // reconnect attempt fails.
    snapshots.emit?.(snapshot("connecting"));
    snapshots.emit?.(snapshot("error"));
    await vi.advanceTimersByTimeAsync(46_000);
    expect(isOnline()).toBe(false);

    // The read finally lands. It must not flip the machine back on: nothing
    // would dim it again until an unrelated snapshot happened to fire.
    pendingReads.splice(0).forEach((resolve, index) => resolve({
      result: index % 2 === 0 ? { lanes: [] } : { sessions: [] },
    }));
    await Promise.resolve();
    await Promise.resolve();
    await vi.advanceTimersByTimeAsync(100);
    expect(isOnline()).toBe(false);

    stop();
  });

});

describe("the open tab's own ADE Cloud computer falls asleep", () => {
  // It has no slice while awake, so no row dims. Its saved chats must still take
  // over: the chat pane and a send read the computer as asleep only from them.
  it.each([
    { name: "while its relay stays connected", dropped: null, TARGET: "target-relay", startsAt: "2027-01-01T10:00:00Z" },
    { name: "and its connection drops", dropped: "connecting", TARGET: "target-drops", startsAt: "2027-01-01T12:00:00Z" },
    { name: "and the window hides before the read", dropped: "connecting", hides: true, TARGET: "target-hides", startsAt: "2027-01-01T14:00:00Z" },
    { name: "and the account never calls it asleep", dropped: "disconnected", unlisted: true, TARGET: "target-unlisted", startsAt: "2027-01-01T16:00:00Z" },
    { name: "and it is deleted before its connection drops", dropped: "disconnected", gone: "deleted", TARGET: "target-deleted", startsAt: "2027-01-01T18:00:00Z" },
    { name: "and it is not paired here any more", dropped: null, gone: "removed", TARGET: "target-removed", startsAt: "2027-01-01T20:00:00Z" },
    { name: "and the first read of them fails", dropped: null, gone: "removed", readFails: "all", TARGET: "target-read-fails", startsAt: "2027-01-01T22:00:00Z" },
    { name: "and only the page of them that lists it fails", dropped: null, gone: "removed", readFails: "later page", TARGET: "target-page-fails", startsAt: "2027-01-01T23:00:00Z" },
    { name: "but not to the account that signs in during the read", dropped: null, gone: "removed", accountChanges: true, TARGET: "target-account", startsAt: "2027-01-02T00:00:00Z" },
  ])("shows its saved chats $name, and leaves them when it wakes", async ({ dropped, hides, unlisted, gone, readFails, accountChanges, TARGET, startsAt }) => {
    vi.useFakeTimers({ now: new Date(startsAt) });
    const connection = (state: string, connectedAt: string) => ({
      connections: [{
        state,
        connectedAt,
        target: { id: TARGET, name: "Cloud", hostname: null, pairedMachine: { machineKey: "key-cloud" } },
        projects: [{ projectId: "proj", rootPath: "/repo", displayName: "repo", gitOriginUrl: "git@github.com:acme/repo.git" }],
      }],
      connectedCount: 1,
    });
    let boxState = "running";
    /** Runs before the next saved chats answer; `false` makes that read fail. */
    let beforeAnswer: (() => Promise<boolean>) | null = null;
    const signIn = (userId: string | null) => publishAccountStatus({ signedIn: userId != null, userId, email: null, name: null, expiresAt: null, provider: null, imageUrl: null } as never);
    if (accountChanges) {
      accountScope();
      signIn("user-a");
    }
    let emit!: (next: unknown) => void;
    const pin = { kind: "remote", key: `${TARGET}:proj`, targetId: TARGET, runtimeName: "Cloud", transport: "paired", projectId: "proj", rootPath: "/repo", displayName: "repo" } as OpenProjectBinding;
    // A comment wakes a computer, so it must stay here before the saved chats arrive.
    let commentHeldAtRead: boolean | null = null;
    window.ade = {
      cloudAccess: { read: async () => ({ enabled: true, state: "on" }), onChanged: () => () => undefined },
      cloud: {
        onStatusChanged: () => () => undefined,
        listMachines: async () => ({ state: "ok", machines: boxState === "deleted" ? [] : [{ machineKey: "key-cloud", instanceId: "i-cloud", state: boxState }] }),
        savedChats: {
          list: async (query: { cursor?: string }) => ((commentHeldAtRead = shouldHoldThreadCommentOnDevice(false, pin)), (await beforeAnswer?.()) === false ? (readFails === "later page" && !query.cursor ? { nextCursor: "more", chats: [] } : null) : {
            nextCursor: null,
            chats: [{
              machineKey: "key-cloud", chatId: "chat-1", instanceId: "i-cloud", lastSeq: 1, updatedAt: 1, title: "Chat",
              laneId: "lane-1", laneName: "Lane One", status: "active", toolType: "claude-chat", provider: null, model: null,
              projectKey: "github.com/acme/repo", projectId: "proj", projectRoot: "/repo", lastActivityAt: null, computer: { state: boxState === "deleted" ? "deleted" : "exists" },
            }],
          }),
        },
      },
      remoteRuntime: {
        callAction: vi.fn(async () => ({ result: {} })),
        getConnectionSnapshot: async () => connection("connected", "first"),
        onConnectionSnapshotChanged: (listener: typeof emit) => {
          emit = listener;
          return () => undefined;
        },
      },
    } as unknown as typeof window.ade;
    useAppStore.setState({ projectBinding: pin });
    const stop = startCrossMachineLaneSync({
      scopeKey: `remote:${TARGET}:proj`,
      repoDisplayName: "repo",
      repoOriginUrl: "git@github.com:acme/repo.git",
      boundTargetId: TARGET,
      boundProjectId: "proj",
    });
    // One that is not paired here any more has no connection to show them under.
    const savedCopies = (removed = gone === "removed") => useAppStore.getState().crossMachineLanesByMachineId[removed ? "cloud-saved:key-cloud" : TARGET]?.sessions.filter((session) => session.cloudSavedCopy).map((session) => session.id);
    await vi.advanceTimersByTimeAsync(5_000);
    expect(machineOnline(TARGET)).toBe(true);
    expect(savedCopies()).toBeUndefined();
    // The open chat counts as a cloud view once the first read named its computer.
    const view = renderHook(() => useCloudViewOnScreen(true));

    // The saved chats were just read, so only a forced read comes within 30 seconds.
    await vi.advanceTimersByTimeAsync(50_000);
    window.dispatchEvent(new Event("focus"));
    await vi.advanceTimersByTimeAsync(1_000);
    expect(savedCopies()).toBeUndefined();

    if (gone) {
      // The last read leaves the chats to the connection that still stands, and the next one is due in 30 seconds.
      if (gone === "deleted") {
        boxState = "deleted";
        await vi.advanceTimersByTimeAsync(31_000);
        window.dispatchEvent(new Event("focus"));
        await vi.advanceTimersByTimeAsync(1_000);
        expect(savedCopies()).toBeUndefined();
      }
      let answer: (() => void) | null = null;
      if (readFails) beforeAnswer = async () => false;
      if (accountChanges) beforeAnswer = () => new Promise((resolve) => { answer = () => resolve(true); });
      emit(dropped ? connection(dropped, "first") : { connections: [], connectedCount: 0 });
      await vi.advanceTimersByTimeAsync(2_000);
      expect(machineOnline(TARGET)).toBe(false);
      if (readFails) {
        expect(savedCopies()).toBeUndefined();
        beforeAnswer = null;
        // Nothing else happens in the window: the next try comes by itself.
        await vi.advanceTimersByTimeAsync(5_000);
      }
      if (accountChanges) {
        expect(answer).not.toBeNull();
        signIn("user-b");
        answer!();
        await vi.advanceTimersByTimeAsync(100);
        expect(savedCopies()).toBeUndefined();
        signIn(null);
        stop();
        view.unmount();
        return;
      }
      expect(savedCopies()).toEqual(["chat-1"]);
      stop();
      view.unmount();
      return;
    }

    boxState = unlisted ? "deleting" : "asleep";
    if (dropped) emit(connection(dropped, "first"));
    if (hides) {
      const visibility = vi.spyOn(document, "visibilityState", "get").mockReturnValue("hidden");
      await vi.advanceTimersByTimeAsync(2_000);
      expect(savedCopies()).toBeUndefined();
      visibility.mockRestore();
      document.dispatchEvent(new Event("visibilitychange"));
    }
    // With no word of sleep, its rows wait out a short drop first.
    if (unlisted) {
      await vi.advanceTimersByTimeAsync(30_000);
      expect(savedCopies()).toBeUndefined();
    }
    await vi.advanceTimersByTimeAsync(dropped ? (unlisted ? 12_000 : 2_000) : 12_000);
    expect(machineOnline(TARGET)).toBe(false);
    expect(savedCopies()).toEqual(["chat-1"]);
    expect(commentHeldAtRead).toBe(!unlisted);
    if (hides) {
      // Removed while it sleeps: its chats stay listed, whenever the last read was.
      emit({ connections: [], connectedCount: 0 });
      await vi.advanceTimersByTimeAsync(2_000);
      expect(savedCopies()).toBeUndefined();
      expect(savedCopies(true)).toEqual(["chat-1"]);
    }

    boxState = "running";
    emit(connection("connected", "second"));
    await vi.advanceTimersByTimeAsync(2_000);
    expect(machineOnline(TARGET)).toBe(true);
    expect(savedCopies()).toBeUndefined();
    expect(savedCopies(true)).toBeUndefined();
    stop();
    view.unmount();
  });
});

describe("pinned lane resolution reads the store that owns the union", () => {
  const pin: OpenProjectBinding = {
    kind: "remote",
    key: "remote:target-studio:project-a",
    targetId: "target-studio",
    projectId: "project-a",
    rootPath: "/Users/arul/repo",
    displayName: "Repo",
    runtimeName: "Mac Studio (12)",
    hostname: "studio.local",
  };

  function scopedWrapper() {
    // A project surface store, exactly as `App` builds one for a project tab.
    // `crossMachineLanesByMachineId` is written ONLY to the root store and is
    // deliberately not copied here, so any pinned read that resolves against
    // this store sees an empty union forever.
    const projectStore = createProjectAppStore(
      { rootPath: "/Users/arul/repo", displayName: "Repo", baseRef: "main" },
    );
    expect(projectStore.getState().crossMachineLanesByMachineId).toEqual({});
    return {
      projectStore,
      wrapper: ({ children }: { children: ReactNode }) =>
        createElement(AppStoreProvider, { store: projectStore, children }),
    };
  }

  it("does not copy the live union into another project's retain slot", () => {
    useAppStore.getState().applyCrossMachineLaneScope("/Users/arul/repo");
    useAppStore.getState().mergeCrossMachineLanes({
      machineId: "target-studio",
      machineName: "Mac Studio (12)",
      targetId: "target-studio",
      projectId: "project-a",
      binding: pin,
      online: true,
      lanes: [makeLane({ id: "lane-foreign", name: "Foreign Lane" })],
      sessions: [makeSession({ id: "session-foreign", laneId: "lane-foreign" })],
    });

    const owner = scopedWrapper();
    const ownerHook = renderHook(() => useRetainedCrossMachineSlices(), { wrapper: owner.wrapper });
    expect(ownerHook.result.current.map((machine) => machine.machineId)).toEqual(["target-studio"]);

    const otherStore = createProjectAppStore(
      { rootPath: "/other/repo", displayName: "Other", baseRef: "main" },
    );
    const otherHook = renderHook(
      () => useRetainedCrossMachineSlices(),
      {
        wrapper: ({ children }: { children: ReactNode }) =>
          createElement(AppStoreProvider, { store: otherStore, children }),
      },
    );
    expect(otherHook.result.current.map((machine) => machine.machineId)).toEqual([]);
  });

});

describe("lane actions resolve against the lane's machine", () => {
  const binding: OpenProjectBinding = {
    kind: "remote",
    key: "remote:target-studio:project-a",
    targetId: "target-studio",
    projectId: "project-a",
    rootPath: "/Users/arul/repo",
    displayName: "Repo",
    runtimeName: "Mac Studio",
    hostname: "studio.local",
  };

  const tabBinding: OpenProjectBinding = {
    kind: "local",
    key: "local:/Users/me/repo",
    rootPath: "/Users/me/repo",
    displayName: "Repo",
  };

  function routerForForeignLane(bindingOverride: OpenProjectBinding | null) {
    const all = buildAllMachineLanes({
      activeBinding: tabBinding,
      activeLanes: [makeLane({ id: "shared-lane", name: "Local lane" })],
      machines: {
        "target-studio": {
          machineId: "target-studio",
          machineName: "Mac Studio",
          targetId: "target-studio",
          projectId: "project-a",
          binding: bindingOverride,
          online: true,
          lanes: [makeLane({ id: "shared-lane", name: "Studio lane" })],
          sessions: [],
          prs: [],
          lastSyncedAtMs: Date.now(),
          lanesSyncedAtMs: Date.now(),
          error: null,
        },
      },
    });
    return createLaneMachineRouter(all);
  }

  it("pins duplicate lane ids to the requested owner and refuses missing or unroutable targets", () => {
    const routable = routerForForeignLane(binding);
    const local = routable.route("shared-lane");
    const foreign = routable.route("shared-lane", "target-studio");
    const unknownLane = routable.route("missing", "target-studio");
    const unknownMachine = routable.route("shared-lane", "not-listed");
    const unroutable = routerForForeignLane(null).route("shared-lane", "target-studio");

    // The tab's own lane routes to the tab's copy by its own address.
    expect(local).toMatchObject({ kind: "pinned", pin: tabBinding, machine: { isActiveBinding: true } });
    expect(foreign).toMatchObject({ kind: "pinned", pin: binding, machine: { machineId: "target-studio" } });
    expect(unknownLane.kind).toBe("unknown");
    expect(unknownMachine.kind).toBe("unknown");
    expect(unroutable.kind).toBe("unroutable");
  });

});

describe("a chat after its ADE Cloud computer moved", () => {
  const OLD = "target-old";
  const NEW = "target-new";
  const machineKeyOf: Record<string, string> = { [OLD]: "key-old", [NEW]: "key-new" };
  const bindingOf = (targetId: string) => ({
    kind: "remote",
    key: `${targetId}:proj`,
    targetId,
    runtimeName: targetId,
    transport: "paired",
    projectId: "proj",
    rootPath: "/repo",
    displayName: "repo",
  }) as OpenProjectBinding;

  // The saved copies come from the account's list, the live chat from the
  // computer that answers; the row that shows the chat is where a send goes.
  it.each<{
    name: string;
    savedOn: Array<[targetId: string, updatedAt: number]>;
    connected: string[];
    stillExists: string[];
    liveOn: string | null;
    owner: string;
    savedCopy: boolean;
    looksConnected: boolean;
  }>([
    {
      name: "the new computer's live chat wins over the old computer's saved copy",
      savedOn: [[OLD, 1]],
      connected: [NEW],
      stillExists: [OLD, NEW],
      liveOn: NEW,
      owner: NEW,
      savedCopy: false,
      looksConnected: true,
    },
    {
      name: "a saved copy of a computer that exists wins over a newer copy of a deleted one",
      savedOn: [[OLD, 2], [NEW, 1]],
      connected: [],
      stillExists: [NEW],
      liveOn: null,
      owner: NEW,
      savedCopy: true,
      looksConnected: true,
    },
    {
      name: "a deleted computer's chat stays on it and lists like an asleep one",
      savedOn: [[OLD, 1]],
      connected: [],
      stillExists: [NEW],
      liveOn: null,
      owner: OLD,
      savedCopy: true,
      looksConnected: true,
    },
  ])("$name", async ({ savedOn, connected, stillExists, liveOn, owner, savedCopy, looksConnected }) => {
    window.ade = {
      cloud: {
        onStatusChanged: () => () => undefined,
        listMachines: async () => ({
          state: "ok",
          machines: stillExists.map((id) => ({ machineKey: machineKeyOf[id], instanceId: `i-${id}`, state: "stopped" })),
        }),
        savedChats: {
          list: async () => ({
            nextCursor: null,
            chats: savedOn.map(([id, updatedAt]) => ({
              machineKey: machineKeyOf[id],
              chatId: "chat-1",
              instanceId: null,
              lastSeq: 1,
              updatedAt,
              title: "Chat",
              laneId: "lane-1",
              laneName: "Lane One",
              status: null,
              toolType: "claude-chat",
              provider: null,
              model: null,
              projectKey: "repo-key",
              projectId: "proj",
              projectRoot: "/repo",
              lastActivityAt: null,
            })),
          }),
        },
      },
    } as unknown as typeof window.ade;
    // The old computer is first in the store, so order alone would pick it.
    for (const id of [OLD, NEW]) {
      useAppStore.getState().mergeCrossMachineLanes({
        machineId: id,
        machineName: id,
        targetId: id,
        projectId: "proj",
        binding: bindingOf(id),
        online: connected.includes(id),
        lanes: [makeLane()],
        sessions: liveOn === id ? [makeSession({ id: "chat-1" })] : [],
      });
    }
    // A surface keeps the account's computer list current while it is open.
    const watch = renderHook(() => useCloudMachines(true));
    await act(async () => {});
    await refreshCloudSavedChats({
      projectKey: "repo-key",
      isActive: () => true,
      connections: [OLD, NEW].map((id) => ({
        target: { id, name: id, hostname: null, pairedMachine: { machineKey: machineKeyOf[id] } },
        state: connected.includes(id) ? "connected" : "disconnected",
        projects: [{ projectId: "proj", rootPath: "/repo", displayName: "repo" }],
      })) as never,
    });
    watch.unmount();

    const rows = buildCrossMachineLaneRows({ localLanes: [], machines: useAppStore.getState().crossMachineLanesByMachineId });
    const holders = rows.filter((row) => row.sessions.some((session) => session.id === "chat-1"));
    expect(holders.map((row) => (row.binding?.kind === "remote" ? row.binding.targetId : null))).toEqual([owner]);
    expect(holders[0]!.sessions.find((session) => session.id === "chat-1")!.cloudSavedCopy === true).toBe(savedCopy);
    expect(rowShowsConnected(holders[0]!)).toBe(looksConnected);
  });

  it("retains hydrated foreign sessions in startedAt order, evicts on delete, and clears on account drop", () => {
    const binding = bindingOf("target-studio");
    const newer = makeSession({ id: "newer-live", startedAt: "2026-07-20T12:00:00.000Z" });
    const olderHydrated = makeSession({
      id: "older-parent",
      startedAt: "2026-07-20T08:00:00.000Z",
      settledAt: "2026-07-20T11:00:00.000Z",
    });

    useAppStore.getState().mergeCrossMachineLanes({
      machineId: "target-studio",
      machineName: "Studio",
      targetId: "target-studio",
      projectId: "proj",
      binding,
      online: true,
      lanes: [makeLane()],
      sessions: [newer],
    });

    retainCrossMachineHydratedSession(olderHydrated, binding);
    const mergedAfterPoll = reconcileCrossMachineOptimisticSessions(binding, [newer]);
    expect(mergedAfterPoll.map((row) => row.id)).toEqual(["newer-live", "older-parent"]);

    cancelCrossMachineOptimisticChatSession(binding, "older-parent");
    expect(reconcileCrossMachineOptimisticSessions(binding, [newer]).map((row) => row.id)).toEqual(["newer-live"]);

    retainCrossMachineHydratedSession(olderHydrated, binding);
    accountScope();
    publishAccountStatus({ signedIn: true, userId: "user-a", email: null, name: null, expiresAt: null, provider: null, imageUrl: null } as never);
    publishAccountStatus({ signedIn: false, userId: null, email: null, name: null, expiresAt: null, provider: null, imageUrl: null } as never);
    expect(reconcileCrossMachineOptimisticSessions(binding, [newer]).map((row) => row.id)).toEqual(["newer-live"]);
  });

  it("patches foreign workGroup optimistically, holds over stale polls, and rolls back when released", () => {
    const binding = bindingOf("target-studio");
    const group = { id: "grp-1", name: "Release", icon: "rocket", color: "blue" };
    const grouped = makeSession({ id: "grouped-1", workGroup: group });
    useAppStore.getState().mergeCrossMachineLanes({
      machineId: "target-studio",
      machineName: "Studio",
      targetId: "target-studio",
      projectId: "proj",
      binding,
      online: true,
      lanes: [makeLane()],
      sessions: [grouped],
    });

    patchCrossMachineSessionsWorkGroup(binding, new Map([["grouped-1", null]]), "writing");
    expect(useAppStore.getState().crossMachineLanesByMachineId["target-studio"]?.sessions[0]?.workGroup).toBeNull();
    // Stale pre-mutation poll must not snap the ungrouped row back.
    expect(reconcileCrossMachineOptimisticSessions(binding, [grouped])[0]?.workGroup).toBeNull();

    // A landed write's hold keeps the optimistic value over a stale poll
    // and retires once an authoritative poll matches.
    patchCrossMachineSessionsWorkGroup(binding, new Map([["grouped-1", null]]), "landed");
    expect(reconcileCrossMachineOptimisticSessions(binding, [grouped])[0]?.workGroup).toBeNull();
    expect(reconcileCrossMachineOptimisticSessions(binding, [{ ...grouped, workGroup: null }])[0]?.workGroup).toBeNull();
    expect(reconcileCrossMachineOptimisticSessions(binding, [grouped])[0]?.workGroup).toEqual(group);

    // Rollback on RPC failure restores confirmed group and releases pending hold.
    patchCrossMachineSessionsWorkGroup(binding, new Map([["grouped-1", null]]), "writing");
    patchCrossMachineSessionsWorkGroup(binding, new Map([["grouped-1", group]]), "released");
    expect(useAppStore.getState().crossMachineLanesByMachineId["target-studio"]?.sessions[0]?.workGroup).toEqual(group);
    expect(reconcileCrossMachineOptimisticSessions(binding, [{ ...grouped, workGroup: null }])[0]?.workGroup).toBeNull();
  });

  it("isolates crossMachineMeta, LaneCatalog, and Prs sibling slices from foreign session-only ticks", () => {
    const binding = bindingOf("target-studio");
    const lane = makeLane();
    const s1 = makeSession({ id: "s1", lastActivityAt: "2026-07-20T12:00:00.000Z" });
    useAppStore.getState().mergeCrossMachineLanes({
      machineId: "target-studio",
      machineName: "Studio",
      targetId: "target-studio",
      projectId: "proj",
      binding,
      online: true,
      lanes: [lane],
      sessions: [s1],
      prs: [],
    });

    const beforeMeta = useAppStore.getState().crossMachineMetaByMachineId;
    const beforeCatalog = useAppStore.getState().crossMachineLaneCatalogByMachineId;
    const beforePrs = useAppStore.getState().crossMachinePrsByMachineId;

    // Session-only streaming tick must NOT change meta, lane-catalog, or PR slice references
    useAppStore.getState().mergeCrossMachineLanes({
      machineId: "target-studio",
      machineName: "Studio",
      sessions: [makeSession({ id: "s1", lastActivityAt: "2026-07-20T12:05:00.000Z" })],
    });
    expect(useAppStore.getState().crossMachineMetaByMachineId).toBe(beforeMeta);
    expect(useAppStore.getState().crossMachineLaneCatalogByMachineId).toBe(beforeCatalog);
    expect(useAppStore.getState().crossMachinePrsByMachineId).toBe(beforePrs);

    // Changing online status updates meta + catalog + prs atomically
    useAppStore.getState().mergeCrossMachineLanes({
      machineId: "target-studio",
      machineName: "Studio",
      online: false,
    });
    expect(useAppStore.getState().crossMachineMetaByMachineId).not.toBe(beforeMeta);
    expect(useAppStore.getState().crossMachineMetaByMachineId["target-studio"]?.online).toBe(false);
    expect(useAppStore.getState().crossMachineLaneCatalogByMachineId).not.toBe(beforeCatalog);
    expect(useAppStore.getState().crossMachinePrsByMachineId).not.toBe(beforePrs);
  });
});

describe("a change of another machine's sessions that names none (ADE Web's sync link)", () => {
  it("reads that machine's list at once, never a session by the placeholder id, and a busy machine's list only now and then", async () => {
    vi.useFakeTimers();
    const binding = { key: "remote:cloud-2:project-1" } as OpenProjectBinding;
    let changed!: (event: TerminalSessionChangedEvent) => void;
    const getSession = vi.fn(async () => null);
    window.ade = {
      sessions: {
        onChanged: (listener: typeof changed) => {
          changed = listener;
          return () => undefined;
        },
        get: getSession,
      },
    } as unknown as typeof window.ade;
    const listReads: string[] = [];
    let generation = 1;
    let refreshDuringRead = false;
    let readOut = false;
    const feeds = createSessionFeeds({
      attached: () => true,
      visible: () => true,
      generation: () => generation,
      connection: () => undefined,
      slice: () => ({ machineId: "cloud-2", machineName: "Cloud 2", lanes: [], sessions: [] }) as never,
      mergeSessions: () => undefined,
      callInFlight: () => readOut,
      trackCall: (_machineId, promise) => promise,
      withTimeout: (promise) => promise,
      readTimeoutMs: () => 5_000,
      bindingForSlot: () => binding,
      readSlot: async (slotId) => {
        listReads.push(slotId);
        if (refreshDuringRead) generation += 1;
        refreshDuringRead = false;
      },
      coalesceMs: 400,
    });
    feeds.syncSessionFeeds(new Map([[binding.key, { slotId: "cloud-2", binding }]]));
    const change = () => changed({ sessionId: SESSIONS_INVALIDATED_SESSION_ID, reason: "meta-updated" });

    change();
    await vi.advanceTimersByTimeAsync(500);
    expect(listReads).toEqual(["cloud-2"]);

    // A running turn writes its row all the time: a minute of that, then quiet.
    listReads.length = 0;
    for (let elapsedMs = 0; elapsedMs < 60_000; elapsedMs += 250) {
      change();
      await vi.advanceTimersByTimeAsync(250);
    }
    expect(listReads.length).toBeGreaterThanOrEqual(12);
    expect(listReads.length).toBeLessThanOrEqual(16);
    // The last change of the burst is read too.
    const beforeLast = listReads.length;
    await vi.advanceTimersByTimeAsync(5_000);
    expect(listReads.length).toBe(beforeLast + 1);
    await vi.advanceTimersByTimeAsync(60_000);
    expect(listReads.length).toBe(beforeLast + 1);
    // A refresh that starts during the read makes its answer void: read again.
    refreshDuringRead = true;
    change();
    await vi.advanceTimersByTimeAsync(60_000);
    expect(listReads.length).toBe(beforeLast + 3);

    // A list that takes longer than the wait is not followed by the next one at once.
    change();
    await vi.advanceTimersByTimeAsync(500);
    readOut = true;
    change();
    await vi.advanceTimersByTimeAsync(5_000);
    readOut = false;
    await vi.advanceTimersByTimeAsync(2_000);
    expect(listReads.length).toBe(beforeLast + 4);
    await vi.advanceTimersByTimeAsync(2_000);
    expect(listReads.length).toBe(beforeLast + 5);
    // The same when the change comes only after the wait, with that list still out.
    readOut = true;
    await vi.advanceTimersByTimeAsync(5_000);
    change();
    await vi.advanceTimersByTimeAsync(1_000);
    readOut = false;
    await vi.advanceTimersByTimeAsync(2_000);
    expect(listReads.length).toBe(beforeLast + 5);
    await vi.advanceTimersByTimeAsync(2_000);
    expect(listReads.length).toBe(beforeLast + 6);
    expect(getSession).not.toHaveBeenCalled();
    feeds.disposeSessionFeeds();
  });

  it("re-reads a foreign machine's session list when a hidden off-page settled nested Lead is pinned or promoted without changing settledAt", async () => {
    vi.useFakeTimers();
    const binding = { key: "remote:target-studio:proj" } as OpenProjectBinding;
    let changed!: (event: TerminalSessionChangedEvent) => void;
    let remoteRow = makeSession({
      id: "nested-lead",
      status: "completed",
      runtimeState: "idle",
      settledAt: "2026-07-20T11:00:00.000Z",
      pinned: false,
      lead: { enabled: true } as unknown as TerminalSessionSummary["lead"],
    });
    const listReads: string[] = [];
    window.ade = {
      sessions: {
        onChanged: vi.fn((cb: (event: TerminalSessionChangedEvent) => void) => {
          changed = cb;
          return () => {};
        }),
        get: vi.fn(async () => remoteRow),
      },
    } as never;

    const slice = {
      machineId: "target-studio",
      machineName: "Studio",
      targetId: "target-studio",
      projectId: "proj",
      binding,
      online: true,
      lanes: [makeLane()],
      sessions: [makeSession({ id: "parent-chat" })],
      prs: [],
      lastSyncedAtMs: 1,
      lanesSyncedAtMs: 1,
      error: null,
    };
    const feeds = createSessionFeeds({
      attached: () => true,
      visible: () => true,
      generation: () => 1,
      slice: () => slice,
      connection: () => ({ target: { id: "target-studio" }, connectedAt: "2026-07-20T10:00:00.000Z", state: "connected" } as never),
      readTimeoutMs: () => 5_000,
      withTimeout: (promise) => promise,
      trackCall: (_machineId, promise) => promise,
      callInFlight: () => false,
      bindingForSlot: () => binding,
      mergeSessions: () => undefined,
      readSlot: async (machineId) => {
        listReads.push(machineId);
        // Simulate compact list still omitting the unpinned settled nested Lead.
        feeds.noteListedSessions(machineId, slice.sessions);
      },
      coalesceMs: 100,
    });
    feeds.syncSessionFeeds(new Map([[binding.key, { slotId: "target-studio", binding }]]));

    // First change asks the list once, which omits it and caches its eligibility key in hidden.
    changed({ sessionId: "nested-lead", reason: "meta-updated" });
    await vi.advanceTimersByTimeAsync(500);
    expect(listReads).toEqual(["target-studio"]);

    // Repeated unchanged change does NOT trigger another full list read.
    changed({ sessionId: "nested-lead", reason: "meta-updated" });
    await vi.advanceTimersByTimeAsync(500);
    expect(listReads).toEqual(["target-studio"]);

    // Pinning the settled nested Lead (same settledAt!) lifts it out of compact exclusion -> triggers list read.
    remoteRow = { ...remoteRow, pinned: true };
    changed({ sessionId: "nested-lead", reason: "meta-updated" });
    await vi.advanceTimersByTimeAsync(500);
    expect(listReads).toEqual(["target-studio", "target-studio"]);

    // Same when a pinned settled subagent's lead status flips without changing settledAt.
    remoteRow = { ...remoteRow, lead: null };
    changed({ sessionId: "nested-lead", reason: "meta-updated" });
    await vi.advanceTimersByTimeAsync(500);
    expect(listReads).toEqual(["target-studio", "target-studio", "target-studio"]);

    // A rescued middle parent becomes a regular row when it resumes.
    slice.sessions.push({ ...remoteRow, settledAt: null, pinned: false, rolledUpSubagent: true });
    remoteRow = { ...remoteRow, settledAt: null, pinned: false, status: "running" };
    changed({ sessionId: "nested-lead", reason: "meta-updated" });
    await vi.advanceTimersByTimeAsync(500);
    expect(listReads).toHaveLength(4);
    changed({ sessionId: "nested-lead", reason: "deleted" });
    await vi.advanceTimersByTimeAsync(500);
    expect(listReads).toHaveLength(5);
    feeds.disposeSessionFeeds();
  });

  it("evicts deleted remote rows immediately across coalesced/hidden bursts and revalidates vanished hydrated Leads on full reads", async () => {
    vi.useFakeTimers();
    const binding = { kind: "remote", key: "remote:target-studio:proj", targetId: "target-studio", projectId: "proj", runtimeName: "Studio", transport: "paired", rootPath: "/repo", displayName: "repo" } as OpenProjectBinding;
    let changed!: (event: TerminalSessionChangedEvent) => void;
    let chatEvent!: (envelope: { sessionId: string; event: { type: string } }) => void;
    const dropped: string[][] = [];
    let visible = true;
    const deletedLead = makeSession({
      id: "lead-deleted",
      status: "running",
      runtimeState: "running",
      lead: { enabled: true } as unknown as TerminalSessionSummary["lead"],
    });
    const aliveOffPage = makeSession({
      id: "settled-alive",
      status: "running",
      runtimeState: "idle",
      settledAt: "2026-07-19T08:00:00.000Z",
    });
    const liveRow = makeSession({ id: "live-1", status: "running", runtimeState: "idle" });
    const getSession = vi.fn(async (id: string) => (id === "settled-alive" ? aliveOffPage : null));
    const listSessions = vi.fn(async () => [liveRow]);
    window.ade = {
      agentChat: {
        onEvent: vi.fn((cb: typeof chatEvent) => {
          chatEvent = cb;
          return () => {};
        }),
      },
      sessions: {
        onChanged: vi.fn((cb: typeof changed) => {
          changed = cb;
          return () => {};
        }),
        get: getSession,
        list: listSessions,
      },
    } as never;

    const feeds = createSessionFeeds({
      attached: () => true,
      visible: () => visible,
      generation: () => 1,
      slice: () => useAppStore.getState().crossMachineLanesByMachineId["target-studio"],
      connection: () => ({ target: { id: "target-studio" }, connectedAt: "2026-07-20T10:00:00.000Z", state: "connected" } as never),
      readTimeoutMs: () => 5_000,
      withTimeout: (promise) => promise,
      trackCall: (_machineId, promise) => promise,
      callInFlight: () => false,
      bindingForSlot: () => binding,
      mergeSessions: () => undefined,
      onSessionsDropped: (_binding, ids) => dropped.push([...ids]),
      readSlot: () => undefined,
      coalesceMs: 100,
    });
    feeds.syncSessionFeeds(new Map([[binding.key, { slotId: "target-studio", binding }]]));

    // Chat lifecycle event + deleted event in the same window, plus delete while hidden:
    // both must drop immediately before runEventReads coalesces or clears.
    chatEvent({ sessionId: "lead-deleted", event: { type: "turn_completed" } });
    changed({ sessionId: "lead-deleted", reason: "deleted" });
    visible = false;
    changed({ sessionId: "child-deleted-hidden", reason: "deleted" });
    await vi.advanceTimersByTimeAsync(200);
    expect(dropped).toEqual([["lead-deleted"], ["child-deleted-hidden"]]);
    feeds.disposeSessionFeeds();

    // Even when a delete event was completely missed, a full refresh revalidates
    // missing retained rows via sessions.get, evicts the gone Lead, and keeps live off-page rows.
    useAppStore.getState().mergeCrossMachineLanes({
      machineId: "target-studio",
      machineName: "Studio",
      targetId: "target-studio",
      projectId: "proj",
      binding,
      online: true,
      lanes: [makeLane()],
      sessions: [liveRow],
    });
    retainCrossMachineHydratedSession(deletedLead, binding);
    retainCrossMachineHydratedSession(aliveOffPage, binding);
    expect(useAppStore.getState().crossMachineLanesByMachineId["target-studio"]?.sessions.map((s) => s.id)).toContain("lead-deleted");

    refreshCrossMachineSessionsForBinding(binding);
    await vi.advanceTimersByTimeAsync(50);
    await Promise.resolve();
    const afterIds = useAppStore.getState().crossMachineLanesByMachineId["target-studio"]?.sessions.map((s) => s.id) ?? [];
    expect(afterIds).toContain("live-1");
    expect(afterIds).toContain("settled-alive");
    expect(afterIds).not.toContain("lead-deleted");
  });
});

describe("the lists kept on disk for the next launch", () => {
  const REPO = "repo:github.com/up/stream";
  /** The app starts: fresh modules over the same localStorage, then the account is known. */
  const launch = async (userId: string | null) => {
    vi.resetModules();
    const memory = await import("./crossMachineLaneMemory");
    const account = await import("../lib/account");
    const signIn = (id: string | null) => account.publishAccountStatus({
      signedIn: id != null, userId: id, email: null, name: null, expiresAt: null, provider: null, imageUrl: null,
    } as never);
    signIn(userId);
    return { ...memory, signIn, prs: () => memory.keptSeedForScope(REPO, { boundTargetId: null } as never, { savedOnly: true }).flatMap((slice) => slice.prs) };
  };

  it("brings a lane's pull request back as a bookmark, for the same account only", async () => {
    vi.useFakeTimers();
    window.localStorage.clear();
    const row = {
      id: "row-1", laneId: "lane-1", projectId: "proj", repoOwner: "up", repoName: "stream", githubPrNumber: 7,
      githubUrl: "https://github.com/up/stream/pull/7", githubNodeId: "node", title: "Fix it", state: "open",
      baseBranch: "main", headBranch: "daex/fix", checksStatus: "pending", reviewStatus: "approved", additions: 3, deletions: 1,
      lastSyncedAt: "2026-12-24T10:00:00.000Z", createdAt: "2026-12-23T10:00:00.000Z", updatedAt: "2026-12-24T09:00:00.000Z",
      chatSessionIds: ["chat-1"],
    };
    const slice = {
      machineId: "cloud-saved:key-1", machineName: "DAEX Cloud", targetId: null, projectId: "proj", binding: null, online: false,
      lanes: [makeLane()], sessions: [], prs: [row, { ...row, id: "row-2", githubPrNumber: 8, laneId: "lane-not-listed" }],
      lastSyncedAtMs: 1, lanesSyncedAtMs: 1, error: null,
    };
    const first = await launch("user-a");
    first.rememberRepoSlices(REPO, [slice as never], () => true);
    await vi.advanceTimersByTimeAsync(2_000);

    const second = await launch("user-a");
    expect(second.prs()).toMatchObject([{
      id: "gh:up/stream#7", unmapped: true, laneId: "lane-1", title: "Fix it", state: "open", headBranch: "daex/fix",
      checksStatus: "none", reviewStatus: "none", chatSessionIds: ["chat-1"],
    }]);
    second.signIn(null);
    expect(second.prs()).toEqual([]);
    expect((await launch("user-a")).prs(), "a sign-out removes it from the disk").toEqual([]);

    first.rememberRepoSlices(REPO, [{ ...slice, lanes: [makeLane()] } as never], () => true);
    await vi.advanceTimersByTimeAsync(2_000);
    expect((await launch("user-b")).prs()).toEqual([]);
  });
});
