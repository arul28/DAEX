/* @vitest-environment jsdom */

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { OpenProjectBinding, TerminalSessionSummary } from "../../shared/types";
import { WOKEN_MACHINE_CONNECT_WAIT_MS } from "../../shared/wokenMachine";
import { useAppStore } from "./appStore";
import { SAVED_CHATS_MACHINE_PREFIX } from "../../shared/cloudSavedChats";
import {
  beginSavedChatRead,
  cloudMachineKeyAtRest,
  holdSliceUntilSavedRead,
  hydrateSavedChatRowInUnion,
  machineOnline,
  markCloudWakeForSend,
  noteCloudConnectionStates,
  noteCloudSavedChatsDeleted,
  noteLiveMachineRead,
  patchCloudSavedChatRows,
  refreshCloudSavedChats,
  routedSavedChatMachineKey,
  sendWithCloudWakeMark,
  shouldHoldThreadCommentOnDevice,
} from "./cloudSavedChatsSync";
import { PartialSavedChatsSettleError, editRestingWorkGroup, settleSavedCloudChats } from "./cloudSavedSessionEdits";
import { buildWorkNesting } from "../../shared/sessionSpawnNesting";
import { replaceCloudConnectionTargets, replaceSavedChatLocations, savedChatLocation, savedChatLocationForSession, savedChatSession } from "./cloudSavedChats";
import { SAVED_TERMINAL_PREFIX, savedTerminalSession } from "./cloudSavedTerminals";
import { noteCloudLaneMachines } from "./adeCloudLaneIndex";
import { act, cleanup, renderHook } from "@testing-library/react";
import { useCloudMachines, watchedCloudMachines } from "../components/remoteTargets/useCloudMachines";
import { lookupSavedCopyForSession, waitForSavedCopyListing } from "../lib/otherMachineNavigation";

const originalAde = globalThis.window.ade;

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

const ASLEEP = bindingOf("target-asleep");
const CONNECTED = bindingOf("target-connected");
const DELETED_MACHINE_ID = `${SAVED_CHATS_MACHINE_PREFIX}key-deleted`;
const TIMEOUT = new Error("Remote ADE service timed out waiting for method agentChat.send");

const waking = (sessionId = "chat-asleep") => useAppStore.getState().cloudWakingSinceBySessionId[sessionId];

/** The woken computer's own row for the chat, with a turn started at `turnStartedAt`. */
function putLiveRow(turnStartedAt: string, lastActivityAt: string): void {
  useAppStore.getState().mergeCrossMachineLanes({
    machineId: "target-new",
    machineName: "New computer",
    targetId: "target-new",
    online: false,
    lanes: [],
    sessions: [{
      id: "chat-asleep",
      laneId: "lane-1",
      toolType: "claude-chat",
      status: "running",
      runtimeState: "running",
      currentTurnStartedAt: turnStartedAt,
      chatIdleSinceAt: null,
      endedAt: null,
      lastActivityAt,
    } as TerminalSessionSummary],
  });
}

beforeEach(async () => {
  useAppStore.setState({ projectBinding: null, crossMachineLanesByMachineId: {}, cloudWakingSinceBySessionId: {} });
  noteCloudConnectionStates(null);
  // A sleeping computer and a connected one keep their connections; the
  // deleted computer has none, so its chats stay as saved copies.
  for (const [binding, online] of [[ASLEEP, false], [CONNECTED, true]] as const) {
    useAppStore.getState().mergeCrossMachineLanes({
      machineId: binding.kind === "remote" ? binding.targetId : "",
      machineName: "Computer",
      targetId: binding.kind === "remote" ? binding.targetId : null,
      projectId: "proj",
      binding,
      online,
      lanes: [],
      sessions: [],
    });
  }
  const row = (machineKey: string, chatId: string) => ({
    machineKey,
    chatId,
    instanceId: null,
    lastSeq: 1,
    updatedAt: 1,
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
  });
  window.ade = {
    cloud: {
      savedChats: {
        list: async () => ({
          nextCursor: null,
          chats: [row("key-asleep", "chat-asleep"), row("key-connected", "chat-connected"), row("key-deleted", "chat-deleted")],
        }),
      },
    },
  } as unknown as typeof window.ade;
  const connection = (targetId: string, machineKey: string, state: string) => ({
    target: { id: targetId, name: targetId, hostname: null, pairedMachine: { machineKey } },
    state,
    projects: [{ projectId: "proj", rootPath: "/repo", displayName: "repo" }],
  });
  // A fresh read of the account's computers, which no longer lists the deleted one.
  noteCloudLaneMachines([]);
  await refreshCloudSavedChats({
    projectKey: "repo-key",
    isActive: () => true,
    connections: [
      connection("target-asleep", "key-asleep", "disconnected"),
      connection("target-connected", "key-connected", "connected"),
    ] as never,
  });
  vi.useFakeTimers();
});

afterEach(() => {
  cleanup();
  noteCloudLaneMachines([]);
  vi.useRealTimers();
  if (originalAde === undefined) delete (globalThis.window as { ade?: unknown }).ade;
  else globalThis.window.ade = originalAde;
});

describe("the waking mark of a send that wakes a cloud computer", () => {
  // The submit path settles in its catch, then again in `finally`: the second
  // call must not undo what the first decided.
  it.each<{ name: string; failure: unknown; messageLeft: boolean; keptUntilTimeout: boolean }>([
    { name: "a send that went through ends it", failure: undefined, messageLeft: true, keptUntilTimeout: false },
    { name: "a refusal ends it", failure: new Error("over_plan_disk: Your disk is above the free plan."), messageLeft: true, keptUntilTimeout: false },
    { name: "a timeout before the message left ends it", failure: TIMEOUT, messageLeft: false, keptUntilTimeout: false },
    { name: "a timeout after the message left keeps it until the wake's time is up", failure: TIMEOUT, messageLeft: true, keptUntilTimeout: true },
  ])("$name", ({ failure, messageLeft, keptUntilTimeout }) => {
    const mark = markCloudWakeForSend("chat-asleep", ASLEEP);
    expect(waking()).toEqual(expect.any(String));
    mark!.settle(failure, messageLeft);
    mark!.settle();
    expect(waking() !== undefined).toBe(keptUntilTimeout);
    vi.advanceTimersByTime(WOKEN_MACHINE_CONNECT_WAIT_MS - 1);
    expect(waking() !== undefined).toBe(keptUntilTimeout);
    vi.advanceTimersByTime(1);
    expect(waking()).toBeUndefined();
  });

  it("marks only a sleeping computer, holds through overlapping sends, ends on a new turn only, and never outlives its backstop", async () => {
    // A connected computer wakes nothing; a deleted one can't wake.
    const deletedPin = useAppStore.getState().crossMachineLanesByMachineId[DELETED_MACHINE_ID]?.binding;
    expect(deletedPin).toBeTruthy();
    expect(markCloudWakeForSend("chat-connected", CONNECTED)).toBeNull();
    expect(markCloudWakeForSend("chat-deleted", deletedPin)).toBeNull();

    // Two sends at once: the mark lasts until the last one settles.
    let finishFirst!: () => void;
    let finishSecond!: () => void;
    const first = sendWithCloudWakeMark("chat-asleep", ASLEEP, () => new Promise<void>((resolve) => { finishFirst = resolve; }));
    const second = sendWithCloudWakeMark("chat-asleep", ASLEEP, () => new Promise<void>((resolve) => { finishSecond = resolve; }));
    const since = waking();
    expect(since).toEqual(expect.any(String));
    finishFirst();
    await first;
    expect(waking()).toBe(since);
    finishSecond();
    await second;
    expect(waking()).toBeUndefined();

    // A turn the woken machine showed before the send does not end the mark;
    // a new one does, before the send settles.
    putLiveRow("2026-11-10T10:00:00.000Z", "2026-11-10T10:00:00.000Z");
    const mark = markCloudWakeForSend("chat-asleep", ASLEEP);
    const before = useAppStore.getState().crossMachineLanesByMachineId;
    putLiveRow("2026-11-10T10:00:00.000Z", "2026-11-10T10:01:00.000Z");
    expect(useAppStore.getState().crossMachineLanesByMachineId).not.toBe(before);
    expect(waking()).toEqual(expect.any(String));
    putLiveRow("2026-11-10T10:02:00.000Z", "2026-11-10T10:02:00.000Z");
    expect(waking()).toBeUndefined();
    mark!.settle(TIMEOUT);
    vi.runOnlyPendingTimers();
    expect(waking()).toBeUndefined();

    // A send that never settles still ends its mark, at twice the wake's time.
    markCloudWakeForSend("chat-asleep", ASLEEP);
    vi.advanceTimersByTime(2 * WOKEN_MACHINE_CONNECT_WAIT_MS - 1);
    expect(waking()).toEqual(expect.any(String));
    vi.advanceTimersByTime(1);
    expect(waking()).toBeUndefined();
  });
});

describe("the server's answer for a saved chat's computer", () => {
  const MACHINE_ID = `${SAVED_CHATS_MACHINE_PREFIX}key-told`;
  const told = (chatId: string, updatedAt: number, computer: unknown) => ({
    machineKey: "key-told",
    chatId,
    instanceId: null,
    lastSeq: 1,
    updatedAt,
    title: "Chat",
    laneId: "lane-told",
    laneName: "Lane Told",
    status: null,
    toolType: "claude-chat",
    provider: null,
    model: null,
    projectKey: "repo-key",
    projectId: "proj",
    projectRoot: "/repo",
    lastActivityAt: null,
    computer,
  });
  const DELETED = { state: "deleted", deletedAt: 1, reason: "idle" };
  const EXISTS = { state: "exists" };

  // No connection on this desktop: the server's answer, then the open computer list (or, without either, a
  // fresh lane index) decides. A computer the server says exists stays live, so its rows never jump, and a
  // computer list that lacks it (a short or kept read) never sends its next message to a new computer.
  it.each<[string, unknown[], boolean, boolean, boolean?]>([
    ["a deleted computer is gone, even with no fresh lane index", [told("chat-1", 2, DELETED)], false, true],
    ["a computer that exists is not gone, though a fresh index lists no lane computer for it", [told("chat-1", 2, EXISTS)], true, false],
    ["one row that says it exists outweighs a newer row that says deleted", [told("chat-1", 3, DELETED), told("chat-2", 2, EXISTS)], true, false],
    ["a computer that exists is not gone, though the open computer list lacks it", [told("chat-1", 2, EXISTS)], true, false, true],
    ["a deleted computer the open computer list lacks is gone", [told("chat-1", 2, DELETED)], true, true, true],
    ["with no answer from the server, the open computer list that lacks it decides", [told("chat-1", 2, undefined)], true, true, true],
  ])("%s", async (_label, chats, indexFresh, gone, listOpen = false) => {
    if (!indexFresh) vi.setSystemTime(Date.now() + 11 * 60_000);
    window.ade = {
      cloud: {
        savedChats: { list: async () => ({ nextCursor: null, chats }) },
        listMachines: async () => ({ state: "ok", machines: [], instanceCount: 0, runningCount: 0, account: null, message: null }),
      },
    } as unknown as typeof window.ade;
    // A surface keeps the account's computer list current (`watchedCloudMachines`); it lacks this computer.
    const watching = listOpen ? renderHook(() => useCloudMachines(true)) : null;
    if (watching) await act(async () => {});
    expect(watchedCloudMachines()?.machines ?? null).toEqual(listOpen ? [] : null);

    await refreshCloudSavedChats({ projectKey: "repo-key", isActive: () => true, connections: [] as never });

    const slice = useAppStore.getState().crossMachineLanesByMachineId[MACHINE_ID];
    expect(slice, "the saved chats get a slice").toBeTruthy();
    expect(slice!.computerGone === true).toBe(gone);
    expect(slice!.sessions.map((session) => session.id).sort()).toEqual(chats.map((chat) => (chat as { chatId: string }).chatId).sort());
    watching?.unmount();
  });

  // A copy no ADE Cloud computer saved, chat or CLI, moved to the person's own machine with its lane. A subagent's
  // transcript is no chat: listed, every subagent of a chat became a row of its own while its computer slept.
  it("lists nowhere a copy that moved away with its lane, or a subagent's transcript", async () => {
    const chats = [told("chat-1", 2, null), { ...told("chat-1:sub:agent-1", 2, EXISTS), parentChatId: "chat-1", spawnKind: "native_subagent" }];
    const cli = {
      machineKey: "key-told", sessionId: "cli-1", instanceId: null, lineCount: 1, bytes: 1, updatedAt: 2,
      title: "CLI", laneId: "lane-1", laneName: "Lane", toolType: "claude-code", projectKey: "repo-key", projectId: null,
      parentChatId: null, status: "exited", lastActivityAt: null,
    };
    window.ade = {
      cloud: { savedChats: { list: async () => ({ nextCursor: null, chats }) } },
      adeCloud: { projectOverview: async () => ({ origin: "repo-key", lanes: [], truncated: false, chats, nextChatCursor: null, sessions: [cli], git: [], deletingSoon: [], checkedAt: 2 }) },
    } as unknown as typeof window.ade;

    await refreshCloudSavedChats({ projectKey: "repo-key", isActive: () => true, connections: [] as never });

    expect(useAppStore.getState().crossMachineLanesByMachineId[MACHINE_ID]).toBeUndefined();
  });
});

describe("the pull requests the account knows of a resting lane", () => {
  it("shows them on resting lanes only, writes nothing when nothing changed, and never takes a merge back", async () => {
    const pull = { number: 7, title: "Fix it", state: "open", repoOwner: "up", repoName: "stream", headBranch: "daex/fix", baseBranch: "main", headRepoFullName: "me/stream", updatedAt: 1_000, chatSessionIds: ["chat-deleted"] };
    const lane = (machineKey: string, prs?: unknown[]) => ({
      laneId: "lane-1", laneName: "Lane One", branch: "daex/fix", machineKey, computer: null, withoutComputer: null, prState: null, ...(prs ? { prs } : {}),
    });
    const bridge = window.ade as unknown as Record<string, unknown>;
    const savedChats = (bridge.cloud as { savedChats: { list: () => Promise<{ chats: unknown[] }> } }).savedChats;
    const { chats } = await savedChats.list();
    const read = async (lanes: unknown[]) => {
      window.ade = {
        ...bridge,
        adeCloud: { projectOverview: async () => ({ origin: "repo-key", lanes, truncated: false, chats, nextChatCursor: null, sessions: [], git: [], deletingSoon: [], checkedAt: 2 }) },
      } as unknown as typeof window.ade;
      await refreshCloudSavedChats({
        projectKey: "repo-key",
        isActive: () => true,
        connections: [{
          target: { id: "target-connected", name: "Connected", hostname: null, pairedMachine: { machineKey: "key-connected" } },
          state: "connected",
          projects: [],
        }] as never,
      });
      return useAppStore.getState().crossMachineLanesByMachineId;
    };

    const first = await read([lane("key-deleted", [pull]), lane("key-connected", [pull])]);
    expect(first[DELETED_MACHINE_ID]!.lanes[0]!.branchRef).toBe("refs/heads/daex/fix");
    expect(first[DELETED_MACHINE_ID]!.prs).toMatchObject([{
      unmapped: true, laneId: "lane-1", githubPrNumber: 7, githubUrl: "https://github.com/up/stream/pull/7",
      state: "open", checksStatus: "none", reviewStatus: "none", chatSessionIds: ["chat-deleted"],
    }]);
    expect(first["target-connected"]!.prs, "a live computer has its own rows").toEqual([]);

    const again = await read([lane("key-deleted", [pull])]);
    expect(again[DELETED_MACHINE_ID]!.prs).toBe(first[DELETED_MACHINE_ID]!.prs);

    // The account heard of the merge; a computer's older save and an older server (no list) follow.
    await read([lane("key-deleted", [{ ...pull, state: "merged" }])]);
    await read([lane("key-deleted", [pull])]);
    const last = await read([lane("key-deleted")]);
    expect(last[DELETED_MACHINE_ID]!.prs.map((pr) => pr.state)).toEqual(["merged"]);

    // A row read live before the sleep. The lane index knows only its number, so the chat links stay and no old check result does.
    const live = { ...last[DELETED_MACHINE_ID]!.prs[0]!, id: "row-7", unmapped: undefined, state: "open" as const, checksStatus: "passing" as const, dismissedChatSessionIds: ["chat-unlinked"] };
    useAppStore.getState().mergeCrossMachineLanes({ machineId: DELETED_MACHINE_ID, machineName: "DAEX Cloud", prs: [live] });
    const bare = await read([lane("key-deleted", [{ number: 7, title: null, state: "draft", repoOwner: "up", repoName: "stream", headBranch: null, baseBranch: null, headRepoFullName: null, updatedAt: null }])]);
    expect(bare[DELETED_MACHINE_ID]!.prs).toMatchObject([{ id: "row-7", state: "open", checksStatus: "none", chatSessionIds: ["chat-deleted"], dismissedChatSessionIds: ["chat-unlinked"] }]);
    // The computer's own save names no unlink any more: the chat was linked again.
    const relinked = await read([lane("key-deleted", [pull])]);
    expect(relinked[DELETED_MACHINE_ID]!.prs).toMatchObject([{ id: "row-7", chatSessionIds: ["chat-deleted"] }]);
    expect(relinked[DELETED_MACHINE_ID]!.prs[0]!.dismissedChatSessionIds).toBeUndefined();
  });
});

describe("a computer that wakes", () => {
  it("keeps its saved rows until its own list is read, never past that, and never for the tab's own computer", async () => {
    const read = (boundTargetId?: string) => refreshCloudSavedChats({
      projectKey: "repo-key",
      isActive: () => true,
      boundTargetId,
      connections: [["target-asleep", "key-asleep"], ["target-back", "key-deleted"]].map(([id, machineKey]) => ({
        target: { id, name: id, hostname: null, pairedMachine: { machineKey } },
        state: "connected",
        projects: [{ projectId: "proj", rootPath: "/repo", displayName: "repo" }],
      })) as never,
    });
    const listed = (machineId: string) => useAppStore.getState().crossMachineLanesByMachineId[machineId]?.sessions.map((session) => session.id) ?? [];

    // Connected, its list still on the way: a read in that window leaves the rows.
    useAppStore.getState().setCrossMachineMachinesOnline(["target-asleep"]);
    await read();
    await read();
    expect([listed("target-asleep"), listed(DELETED_MACHINE_ID)]).toEqual([["chat-asleep"], ["chat-deleted"]]);

    // Its list landed under its connection: the copy from before leaves with it, and stays away.
    noteLiveMachineRead("target-back", "key-deleted");
    expect(listed(DELETED_MACHINE_ID)).toEqual([]);
    await read();
    expect([listed("target-asleep"), listed(DELETED_MACHINE_ID)]).toEqual([["chat-asleep"], []]);

    // The tab's own computer lists in the tab itself: nothing would ever replace its rows here.
    await read("target-asleep");
    expect(listed("target-asleep")).toEqual([]);
  });
});

describe("a saved chats read that gets only a part", () => {
  it("removes no row of its project, keeps what an older server leaves out, and lets a whole read or a delete remove", async () => {
    const row = (chatId: string, more: Record<string, unknown> = {}) => ({
      machineKey: "key-asleep", chatId, instanceId: null, lastSeq: 1, updatedAt: 1, title: "Chat", laneId: "lane-1", laneName: "Lane One",
      status: null, toolType: "claude-chat", provider: null, model: null, projectKey: "repo-key", projectId: "proj", projectRoot: "/repo",
      lastActivityAt: "2026-07-02T00:00:00.000Z", ...more,
    });
    const peer = { parentChatId: "lead", spawnKind: "peer" };
    let pages: Array<ReturnType<typeof row>[] | null> = [];
    window.ade.cloud!.savedChats!.list = (async ({ cursor }: { cursor?: string | null }) => {
      const at = cursor ? Number(cursor) : 0;
      if (!pages[at]) throw new Error("busy");
      return { chats: pages[at], nextCursor: at + 1 < pages.length ? String(at + 1) : null };
    }) as never;
    const read = (state: string, projectKey = "repo-key") => refreshCloudSavedChats({
      projectKey,
      isActive: () => true,
      connections: [{
        target: { id: "target-asleep", name: "Computer", hostname: null, pairedMachine: { machineKey: "key-asleep" } },
        state,
        projects: [{ projectId: "proj", rootPath: "/repo", displayName: "repo" }],
      }] as never,
    });
    const sessions = () => useAppStore.getState().crossMachineLanesByMachineId["target-asleep"]?.sessions ?? [];
    const listed = () => sessions().map((session) => session.id).sort();

    pages = [[row("child", { ...peer, startedAt: "2026-07-01T00:00:00.000Z", reportingTakenOver: false })], [row("lead"), row("old")]];
    await read("disconnected");
    expect(listed()).toEqual(["child", "lead", "old"]);

    // Asleep, then awake with its own list still on the way: the page with the Lead fails both times.
    // The page that came is from an older server: no start, and no word on who took the peer over.
    pages = [[row("child", peer)], null];
    await read("disconnected");
    useAppStore.getState().setCrossMachineMachinesOnline(["target-asleep"]);
    await read("connected");
    expect(listed()).toEqual(["child", "lead", "old"]);
    expect(sessions().find((session) => session.id === "child")).toMatchObject({ startedAt: "2026-07-01T00:00:00.000Z", reportingTakenOver: false });
    expect(savedChatLocationForSession("lead")?.machineKey).toBe("key-asleep");

    // Deleted here: gone at once, also from a part. Another project's part keeps none of these.
    noteCloudSavedChatsDeleted({ chatIds: ["old"] });
    await read("connected");
    expect(listed()).toEqual(["child", "lead"]);
    // More pages than one read takes: the Lead is on one it never reached.
    pages = [[row("child", peer)], ...Array.from({ length: 12 }, () => [] as ReturnType<typeof row>[])];
    await read("connected");
    expect(listed()).toEqual(["child", "lead"]);
    pages = [[row("child", peer)]];
    await read("connected");
    expect(listed()).toEqual(["child"]);
    pages = [[row("elsewhere", { projectKey: "other-key" })], null];
    await read("connected", "other-key");
    expect(listed()).not.toContain("child");

    // A CLI its computer listed itself, then only its saved copy: one row, also when a chat page fails,
    // whether the connection is down or gone. Another computer's CLI of the same id is not it.
    const cli = (machineKey: string) => ({ ...row("cli"), machineKey, sessionId: "cli", kind: "cli", toolType: "claude", status: "running" });
    const slice = () => useAppStore.getState().crossMachineLanesByMachineId["target-asleep"]!;
    const live = { ...slice().sessions[0], id: "cli", toolType: "claude" } as TerminalSessionSummary;
    const shown = () => Object.values(useAppStore.getState().crossMachineLanesByMachineId).flatMap((entry) => entry.sessions.map((session) => session.id)).filter((id) => id.endsWith("cli"));
    for (const [savedOn, gone, expected] of [
      ["key-asleep", false, ["cloud-saved-terminal:key-asleep:cli"]],
      ["key-asleep", true, ["cloud-saved-terminal:key-asleep:cli"]],
      ["key-other", true, ["cli", "cloud-saved-terminal:key-other:cli"]],
    ] as const) {
      noteCloudLaneMachines([]);
      useAppStore.setState({ crossMachineLanesByMachineId: { "target-asleep": { ...slice(), accountMachineKey: "key-asleep", sessions: [live] } } });
      (window.ade as { adeCloud?: unknown }).adeCloud = { projectOverview: async () => ({
        origin: "repo-key", lanes: [{ laneId: "lane-1", laneName: "Lane One", machineKey: savedOn, computer: null }], truncated: false,
        chats: [], nextChatCursor: "1", sessions: [cli(savedOn)], git: [], deletingSoon: [], checkedAt: 1,
      }) };
      pages = [[], null];
      if (gone) holdSliceUntilSavedRead("target-asleep");
      await (gone ? refreshCloudSavedChats({ projectKey: "repo-key", isActive: () => true, connections: [] }) : read("disconnected"));
      expect(shown().sort()).toEqual(expected);
    }
    // The server lists only the newest CLIs: one that is not among them stays while it says there are more.
    const overview = await (window.ade.adeCloud!.projectOverview!)({ origin: "repo-key" });
    for (const [nextSessionCursor, kept] of [["more", true], [null, false]] as const) {
      window.ade.adeCloud!.projectOverview = async () => ({ ...overview!, chats: [], nextChatCursor: null, sessions: [], nextSessionCursor });
      await refreshCloudSavedChats({ projectKey: "repo-key", isActive: () => true, connections: [] });
      expect(shown().includes("cloud-saved-terminal:key-other:cli")).toBe(kept);
    }
  });
});

describe("a lane deleted while a saved chats read is out", () => {
  const MACHINE_ID = `${SAVED_CHATS_MACHINE_PREFIX}key-gone`;
  const chat = (chatId: string, laneId: string) => ({
    machineKey: "key-gone",
    chatId,
    instanceId: null,
    lastSeq: 1,
    updatedAt: 1,
    title: "Chat",
    laneId,
    laneName: laneId,
    status: null,
    toolType: "claude-chat",
    provider: null,
    model: null,
    projectKey: "repo-key",
    projectId: "proj",
    projectRoot: "/repo",
    lastActivityAt: null,
    computer: { state: "deleted", deletedAt: 1, reason: "freed" },
  });
  const BOTH = [chat("chat-deleted-lane", "lane-deleted"), chat("chat-other-lane", "lane-other")];
  const read = () => refreshCloudSavedChats({ projectKey: "repo-key", isActive: () => true, connections: [] as never });
  const listed = () => {
    const slice = useAppStore.getState().crossMachineLanesByMachineId[MACHINE_ID];
    return { lanes: slice?.lanes.map((lane) => lane.id).sort() ?? [], chats: slice?.sessions.map((session) => session.id).sort() ?? [] };
  };

  it("leaves it out of a read that started before the delete, lists what a later read returns, and drops a lane whose chats are gone", async () => {
    let answer: Promise<unknown> = Promise.resolve({ nextCursor: null, chats: BOTH });
    window.ade = { cloud: { savedChats: { list: () => answer } } } as unknown as typeof window.ade;
    await read();
    expect(listed().lanes).toEqual(["lane-deleted", "lane-other"]);

    // A read goes out; the server confirms the delete before its answer lands.
    let land!: (value: unknown) => void;
    answer = new Promise((resolve) => { land = resolve; });
    const early = read();
    noteCloudSavedChatsDeleted({ laneIds: ["lane-deleted"], chatIds: ["chat-deleted-lane"] });
    const slice = useAppStore.getState().crossMachineLanesByMachineId[MACHINE_ID]!;
    useAppStore.getState().mergeCrossMachineLanes({
      ...slice,
      lanes: slice.lanes.filter((lane) => lane.id !== "lane-deleted"),
      sessions: slice.sessions.filter((session) => session.laneId !== "lane-deleted"),
    });
    land({ nextCursor: null, chats: BOTH });
    await early;
    expect(listed(), "the early answer can't bring the lane back").toEqual({ lanes: ["lane-other"], chats: ["chat-other-lane"] });

    // A read that started after the delete is the server's answer: what it returns lists.
    answer = Promise.resolve({ nextCursor: null, chats: BOTH });
    await read();
    expect(listed().lanes).toEqual(["lane-deleted", "lane-other"]);

    // A deleted computer's lane goes once none of its chats is returned.
    answer = Promise.resolve({ nextCursor: null, chats: [BOTH[1]] });
    await read();
    expect(listed()).toEqual({ lanes: ["lane-other"], chats: ["chat-other-lane"] });
  });

  it("ignores orphaned terminal copies of a deleted unkept cloud computer with no saved chats", async () => {
    const orphanMachineId = `${SAVED_CHATS_MACHINE_PREFIX}key-orphan-term`;
    window.ade = {
      cloud: { savedChats: { list: async () => ({ nextCursor: null, chats: [] }) } },
      adeCloud: {
        projectOverview: async () => ({
          origin: "repo-key",
          lanes: [],
          truncated: false,
          chats: [],
          nextChatCursor: null,
          sessions: [{
            machineKey: "key-orphan-term",
            sessionId: "shell-1",
            instanceId: "nmj0hbrr94",
            laneId: "lane-orphan",
            laneName: "Chat Load Error Investigation",
            laneColor: null,
            kind: "shell",
            toolType: "shell",
            title: "App Control",
            status: "exited",
            updatedAt: 2,
            lastActivityAt: 2,
            projectKey: "repo-key",
            format: "text",
          }],
          git: [],
          deletingSoon: [],
          checkedAt: 2,
        }),
      },
    } as unknown as typeof window.ade;
    // Mark lane index fresh with no live computer matching key-orphan-term.
    const { noteCloudLaneMachines } = await import("./adeCloudLaneIndex");
    noteCloudLaneMachines([]);

    await refreshCloudSavedChats({ projectKey: "repo-key", isActive: () => true, connections: [] as never });

    expect(useAppStore.getState().crossMachineLanesByMachineId[orphanMachineId]).toBeUndefined();
  });
});

describe("settling a saved cloud chat with no live computer", () => {
  const sessionOf = (id: string) =>
    Object.values(useAppStore.getState().crossMachineLanesByMachineId)
      .flatMap((slice) => slice.sessions)
      .find((session) => session.id === id);

  it("settles on the account for a resting or deleted computer, keeps a live one on its runtime, and patches only the rows the server changed", async () => {
    const deletedPin = useAppStore.getState().crossMachineLanesByMachineId[DELETED_MACHINE_ID]?.binding;
    const asleepSlice = Object.values(useAppStore.getState().crossMachineLanesByMachineId)
      .find((slice) => slice.sessions.some((session) => session.id === "chat-asleep"));
    expect(asleepSlice, "the resting computer's saved chat is in the store").toBeTruthy();
    expect(deletedPin, "the deleted computer has a saved-chats pin").toBeTruthy();

    // A connected computer settles through its own runtime; a resting or
    // deleted one has none to dial, so its machine key goes to the account.
    expect(cloudMachineKeyAtRest(CONNECTED)).toBeNull();
    expect(cloudMachineKeyAtRest(ASLEEP)).toBe("key-asleep");
    expect(cloudMachineKeyAtRest(deletedPin)).toBe("key-deleted");

    // A second chat on the resting computer: a server answer that leaves it
    // out must not mark it settled locally.
    useAppStore.getState().mergeCrossMachineLanes({
      ...asleepSlice!,
      sessions: [...asleepSlice!.sessions, { ...asleepSlice!.sessions[0]!, id: "chat-kept", title: "Kept" }],
    });
    const settle = vi.fn(async (
      { chatIds, settled }: { chatIds: string[]; settled: boolean },
    ): Promise<{ ok: true; chatIds: string[]; settledAt: string | null }> => ({
      ok: true,
      chatIds: chatIds.filter((id) => id === "chat-asleep"),
      settledAt: settled ? "2026-12-04T08:00:00.000Z" : null,
    }));
    window.ade = { cloud: { savedChats: { settle } } } as unknown as typeof window.ade;

    const changed = await settleSavedCloudChats("key-asleep", ["chat-asleep", "chat-kept"], true);

    expect(settle).toHaveBeenCalledWith({ machineKey: "key-asleep", chatIds: ["chat-asleep", "chat-kept"], settled: true });
    expect(changed).toEqual(["chat-asleep"]);
    expect(sessionOf("chat-asleep")?.settledAt).toBe("2026-12-04T08:00:00.000Z");
    expect(sessionOf("chat-kept")?.settledAt).toBeUndefined();

    // Unsettle is the way out: the timestamp goes and an optimistic settled
    // override on the row goes with it, so it leaves the Settled shelf now.
    const settledSlice = Object.values(useAppStore.getState().crossMachineLanesByMachineId)
      .find((slice) => slice.sessions.some((session) => session.id === "chat-asleep"))!;
    useAppStore.getState().mergeCrossMachineLanes({
      ...settledSlice,
      sessions: settledSlice.sessions.map((session) => (
        session.id === "chat-asleep" ? { ...session, settleOverride: "settled" as const } : session
      )),
    });
    settle.mockImplementationOnce(async ({ chatIds }) => ({ ok: true as const, chatIds, settledAt: null }));
    await settleSavedCloudChats("key-asleep", ["chat-asleep"], false);
    expect(sessionOf("chat-asleep")?.settledAt).toBeNull();
    expect(sessionOf("chat-asleep")?.settleOverride ?? null).toBeNull();

    // Ungrouping goes to the account by row, also once the row already shows no group; a connected computer does its own.
    const edit = vi.fn(async ({ sessionIds }: { sessionIds: string[] }) => ({ ok: true, sessionIds }));
    window.ade = { cloud: { savedChats: { settle, edit } } } as unknown as typeof window.ade;
    expect(sessionOf("chat-asleep")?.workGroup ?? null).toBeNull();
    expect(await editRestingWorkGroup(ASLEEP, ["chat-asleep"], null)).toBe(true);
    expect(edit).toHaveBeenCalledWith({ machineKey: "key-asleep", sessionIds: ["chat-asleep"], edit: { workGroup: null } });
    expect(await editRestingWorkGroup(CONNECTED, ["chat-asleep"], null)).toBeNull();
    expect(edit).toHaveBeenCalledTimes(1);

    // A chat whose lane moved is listed under the new computer but its copy
    // stays at the old key until the move saves: the settle must name that copy.
    replaceSavedChatLocations([{
      pinKey: ASLEEP.key,
      location: {
        machineKey: "key-asleep",
        readMachineKey: "key-old",
        chatId: "chat-moved",
        machineId: "target-asleep",
        computerGone: false,
        row: {} as never,
      },
    }]);
    settle.mockClear();
    await settleSavedCloudChats("key-asleep", ["chat-moved"], true, ASLEEP);
    expect(settle).toHaveBeenCalledWith({ machineKey: "key-old", chatIds: ["chat-moved"], settled: true });

    // A deleted computer whose connection this window still has: its copies are still the account's to change.
    const gone = { ...ASLEEP, key: "remote:target-gone", targetId: "target-gone" } as typeof ASLEEP;
    expect(cloudMachineKeyAtRest(gone)).toBeNull();
    replaceSavedChatLocations([{
      pinKey: gone.key,
      location: { machineKey: "key-gone", readMachineKey: "key-gone", chatId: "chat-gone", machineId: "target-gone", computerGone: true, row: {} as never },
    }]);
    expect(cloudMachineKeyAtRest(gone)).toBe("key-gone");
    // Only a CLI or shell copy is left of it.
    replaceSavedChatLocations([]);
    useAppStore.getState().mergeCrossMachineLanes({
      ...asleepSlice!,
      machineId: "target-gone",
      targetId: "target-gone",
      binding: gone,
      computerGone: true,
      sessions: [{ ...asleepSlice!.sessions[0]!, id: `${SAVED_TERMINAL_PREFIX}key-gone:cli-1`, toolType: "codex" }],
    });
    expect(cloudMachineKeyAtRest(gone)).toBe("key-gone");
  });

  it("treats the active remote cloud tab as online when connected, and at rest when disconnected, relay-asleep, synthetic, or deleted", async () => {
    const activePin = bindingOf("target-active-cloud");
    const edit = vi.fn(async ({ sessionIds }: { sessionIds: string[] }) => ({ ok: true, sessionIds }));
    window.ade = { cloud: { savedChats: { edit } } } as unknown as typeof window.ade;

    // The active remote tab's own target is excluded from `crossMachineLanesByMachineId`,
    // yet registered in `cloudConnectionTargets`. Before a snapshot arrives and while
    // connected, it must stay live so group/lifecycle writes use live RPCs.
    useAppStore.setState({ projectBinding: activePin });
    replaceCloudConnectionTargets([["target-active-cloud", "key-active-cloud"]]);
    expect(useAppStore.getState().crossMachineLanesByMachineId["target-active-cloud"]).toBeUndefined();
    expect(machineOnline("target-active-cloud")).toBe(true);
    expect(cloudMachineKeyAtRest(activePin)).toBeNull();
    expect(await editRestingWorkGroup(activePin, ["chat-1"], null)).toBeNull();
    expect(edit).not.toHaveBeenCalled();

    // Connected snapshot confirms it stays online.
    const activeConn = {
      target: { id: "target-active-cloud", name: "Active Cloud", hostname: null, pairedMachine: { machineKey: "key-active-cloud" } },
      state: "connected" as const,
      projects: [{ projectId: "proj", rootPath: "/repo", displayName: "repo" }],
    };
    noteCloudConnectionStates([activeConn as never]);
    expect(machineOnline("target-active-cloud")).toBe(true);
    expect(cloudMachineKeyAtRest(activePin)).toBeNull();

    // Disconnecting or an account-confirmed sleep on a stale relay immediately routes writes at rest.
    // A comment wakes a computer, so it stays here once the account says asleep, not at each short drop.
    noteCloudConnectionStates([{ ...activeConn, state: "disconnected" } as never], new Set(["target-active-cloud"]));
    expect(shouldHoldThreadCommentOnDevice(false, activePin)).toBe(true);
    noteCloudConnectionStates([{ ...activeConn, state: "disconnected" } as never]);
    expect(shouldHoldThreadCommentOnDevice(false, activePin)).toBe(false);
    expect(machineOnline("target-active-cloud")).toBe(false);
    expect(cloudMachineKeyAtRest(activePin)).toBe("key-active-cloud");
    expect(await editRestingWorkGroup(activePin, ["chat-1"], null)).toBe(true);
    expect(edit).toHaveBeenCalledWith({ machineKey: "key-active-cloud", sessionIds: ["chat-1"], edit: { workGroup: null } });

    noteCloudConnectionStates([activeConn as never], new Set(["target-active-cloud"]));
    expect(machineOnline("target-active-cloud")).toBe(false);
    expect(cloudMachineKeyAtRest(activePin)).toBe("key-active-cloud");

    // Reconnecting without an asleep mark returns the active tab to live RPCs.
    noteCloudConnectionStates([activeConn as never]);
    expect(machineOnline("target-active-cloud")).toBe(true);
    expect(cloudMachineKeyAtRest(activePin)).toBeNull();

    // A computer removed from the connections does not read as online again.
    noteCloudConnectionStates([]);
    expect(machineOnline("target-active-cloud")).toBe(false);
    // Nor does one that was removed before this window's first snapshot. Until that snapshot, nothing is known.
    noteCloudConnectionStates(null);
    noteCloudConnectionStates([], undefined, false);
    expect(machineOnline("target-active-cloud")).toBe(true);
    noteCloudConnectionStates([]);
    expect(machineOnline("target-active-cloud")).toBe(false);
    // A window that stopped listening knows no more what is paired.
    noteCloudConnectionStates([], undefined, false);
    expect(machineOnline("target-active-cloud")).toBe(true);
    noteCloudConnectionStates([activeConn as never]);

    // A synthetic `cloud-saved:` active tab and a deleted computer are always at rest.
    const syntheticActive = bindingOf(`${SAVED_CHATS_MACHINE_PREFIX}key-repoless`);
    useAppStore.setState({ projectBinding: syntheticActive });
    expect(machineOnline(syntheticActive.kind === "remote" ? syntheticActive.targetId : "")).toBe(false);
    expect(cloudMachineKeyAtRest(syntheticActive)).toBe("key-repoless");

    useAppStore.setState({ projectBinding: activePin });
    replaceSavedChatLocations([{
      pinKey: activePin.key,
      location: { machineKey: "key-active-cloud", readMachineKey: "key-active-cloud", chatId: "chat-1", machineId: "target-active-cloud", computerGone: true, row: {} as never },
    }]);
    expect(machineOnline("target-active-cloud")).toBe(false);
    expect(cloudMachineKeyAtRest(activePin)).toBe("key-active-cloud");

    // In-flight saved-chats reads must never overwrite a newer disconnect/wake
    // snapshot with stale connection state.
    replaceSavedChatLocations([]);
    let resolveList!: (value: unknown) => void;
    let answer: Promise<unknown> = new Promise((resolve) => { resolveList = resolve; });
    const savedRow = {
      machineKey: "key-active-cloud", chatId: "chat-active", instanceId: null, lastSeq: 1, updatedAt: 1,
      title: "Active", laneId: "lane-1", laneName: "Lane One", status: null, toolType: "claude-chat",
      provider: null, model: null, projectKey: "repo-key", projectId: "proj", projectRoot: "/repo",
      lastActivityAt: null, computer: { state: "exists" },
    };
    window.ade = {
      cloud: { savedChats: { list: () => answer } },
    } as unknown as typeof window.ade;
    let liveConnections: unknown[] = [{ ...activeConn, state: "disconnected" }];
    noteCloudConnectionStates(liveConnections as never);
    const wakeRead = refreshCloudSavedChats({
      projectKey: "repo-key",
      isActive: () => true,
      get connections() { return liveConnections as never; },
    });
    // Tab wakes mid-read: live getter shows connected, so no resting slice is written.
    liveConnections = [activeConn];
    noteCloudConnectionStates(liveConnections as never);
    resolveList({ nextCursor: null, chats: [savedRow] });
    await wakeRead;
    expect(useAppStore.getState().crossMachineLanesByMachineId["target-active-cloud"]).toBeUndefined();
    expect(machineOnline("target-active-cloud")).toBe(true);
    expect(cloudMachineKeyAtRest(activePin)).toBeNull();

    // Reverse direction: a static older `connections` snapshot finishing after a disconnect
    // must not mark the disconnected active tab online again.
    answer = new Promise((resolve) => { resolveList = resolve; });
    const sleepRead = refreshCloudSavedChats({
      projectKey: "repo-key",
      isActive: () => true,
      connections: [activeConn] as never,
    });
    noteCloudConnectionStates([{ ...activeConn, state: "disconnected" } as never]);
    resolveList({ nextCursor: null, chats: [savedRow] });
    await sleepRead;
    expect(machineOnline("target-active-cloud")).toBe(false);
    expect(cloudMachineKeyAtRest(activePin)).toBe("key-active-cloud");
  });

  it("keeps the ids the account already changed when a later batch fails", async () => {
    // One machine's group is bigger than the server's 200-id cap: the first
    // batch lands, the second fails. The first batch stays settled so its
    // rows keep their Undo; the rest is reported.
    const ids = Array.from({ length: 250 }, (_, index) => `chat-batch-${index}`);
    const settle = vi.fn(async (
      { chatIds, settled }: { chatIds: string[]; settled: boolean },
    ): Promise<{ ok: true; chatIds: string[]; settledAt: string | null }> => {
      if (chatIds.includes("chat-batch-200")) throw new Error("network");
      return { ok: true, chatIds, settledAt: settled ? "2026-12-04T09:00:00.000Z" : null };
    });
    window.ade = { cloud: { savedChats: { settle } } } as unknown as typeof window.ade;

    const outcome = await settleSavedCloudChats("key-asleep", ids, true)
      .then(() => null, (error: unknown) => error);
    expect(outcome).toBeInstanceOf(PartialSavedChatsSettleError);
    expect((outcome as PartialSavedChatsSettleError).changed).toEqual(ids.slice(0, 200));
    expect((outcome as PartialSavedChatsSettleError).failed).toEqual(ids.slice(200));
    expect(settle).toHaveBeenCalledTimes(2);
  });

  it("nests sleeping lane CLI subagents and attached shells under their parent saved chat", () => {
    const parentChat = savedChatSession({
      machineKey: "key-asleep",
      chatId: "chat-parent-1",
      instanceId: "inst-1",
      title: "Coordinator",
      laneId: "lane-1",
      laneName: "fix-bug",
      provider: "claude",
      model: "claude-opus-5-6",
      toolType: "claude-chat",
      projectKey: "github.com/acme/repo",
      projectId: "proj-1",
      projectRoot: "/repo",
      parentChatId: null,
      status: "completed",
      lastActivityAt: "2026-12-24T10:00:00.000Z",
      lastSeq: 1,
      updatedAt: Date.parse("2026-12-24T10:00:00.000Z"),
    }, false, true);
    const cliSubagent = savedTerminalSession({
      machineKey: "key-asleep",
      sessionId: "cli-sub-1",
      instanceId: "inst-1",
      kind: "cli",
      title: "impl:fix",
      laneId: "lane-1",
      laneName: "fix-bug",
      toolType: "codex",
      projectKey: "github.com/acme/repo",
      projectId: "proj-1",
      parentChatId: "chat-parent-1",
      spawnKind: "subagent",
      chatSessionId: null,
      status: "exited",
      lastActivityAt: "2026-12-24T10:01:00.000Z",
      lineCount: 10,
      bytes: 200,
      updatedAt: Date.parse("2026-12-24T10:01:00.000Z"),
    });
    const attachedShell = savedTerminalSession({
      machineKey: "key-asleep",
      sessionId: "shell-1",
      instanceId: "inst-1",
      kind: "shell",
      title: "Shell",
      laneId: "lane-1",
      laneName: "fix-bug",
      toolType: null,
      projectKey: "github.com/acme/repo",
      projectId: "proj-1",
      parentChatId: null,
      spawnKind: null,
      chatSessionId: "chat-parent-1",
      status: "exited",
      lastActivityAt: "2026-12-24T10:01:00.000Z",
      lineCount: 5,
      bytes: 100,
      updatedAt: Date.parse("2026-12-24T10:01:00.000Z"),
    });

    const nesting = buildWorkNesting([parentChat, cliSubagent, attachedShell], { nestSubagents: true });
    expect(nesting.excludedTopLevelIds.has(cliSubagent.id)).toBe(true);
    expect(nesting.excludedTopLevelIds.has(attachedShell.id)).toBe(true);
    expect(nesting.excludedTopLevelIds.has(parentChat.id)).toBe(false);
    expect(nesting.subagentsByParentId.get(parentChat.id)?.map((s) => s.id)).toEqual([cliSubagent.id]);
  });

  it("indexes transcript-named sleeping peer CLI copies under both raw and prefixed ids in buildChatChildRoster", async () => {
    const { buildChatChildRoster } = await import("../components/chat/chatSubagentRoster");
    const peerCli = savedTerminalSession({
      machineKey: "key-asleep",
      sessionId: "cli-peer-1",
      instanceId: "inst-1",
      kind: "cli",
      title: "peer-cli",
      laneId: "lane-1",
      laneName: "fix-bug",
      toolType: "codex",
      projectKey: "github.com/acme/repo",
      projectId: "proj-1",
      parentChatId: "chat-parent-1",
      spawnKind: "peer",
      chatSessionId: null,
      status: "exited",
      lastActivityAt: "2026-12-24T10:01:00.000Z",
      lineCount: 10,
      bytes: 200,
      updatedAt: Date.parse("2026-12-24T10:01:00.000Z"),
    });

    const roster = buildChatChildRoster([peerCli], "chat-parent-1", ["cli-peer-1"], "lane-1");
    expect(roster.byId.get("cli-peer-1")?.session.id).toBe(peerCli.id);
    expect(roster.byId.get(peerCli.id)?.session.spawnKind).toBe("peer");

    const interruptedCli = savedTerminalSession({
      machineKey: "key-asleep",
      sessionId: "cli-running-1",
      instanceId: "inst-1",
      kind: "cli",
      title: "still-running",
      laneId: "lane-1",
      laneName: "fix-bug",
      toolType: "codex",
      projectKey: "github.com/acme/repo",
      projectId: "proj-1",
      parentChatId: "chat-parent-1",
      spawnKind: "subagent",
      chatSessionId: null,
      status: "running",
      lastActivityAt: "2026-12-24T10:01:00.000Z",
      lineCount: 10,
      bytes: 200,
      updatedAt: Date.parse("2026-12-24T10:01:00.000Z"),
    });
    expect(interruptedCli.status).toBe("disposed");
  });

  it("hydrates deleted-computer rows as computerGone, lets existence clear gone, routes moved lanes, and preserves deletes/edits across concurrent refreshes", async () => {
    const baseRow = {
      machineKey: "key-del-hydrate",
      chatId: "chat-del-1",
      instanceId: "inst-del-1",
      lastSeq: 3,
      updatedAt: Date.parse("2026-12-25T10:00:00.000Z"),
      title: "Deleted box chat",
      laneId: "lane-del-1",
      laneName: "Lane Del",
      status: "waiting",
      toolType: "claude-chat",
      provider: "claude",
      model: null,
      projectKey: "github.com/acme/repo",
      projectId: "proj-1",
      projectRoot: "/repo",
      lastActivityAt: "2026-12-25T10:00:00.000Z",
      computer: { state: "deleted" as const, deletedAt: Date.parse("2026-12-25T10:01:00.000Z"), reason: "you" as const },
    };

    // 1. Deleted computer answer on a fresh lookup hydrates with computerGone: true (status disposed, not waiting).
    const hydratedDeleted = hydrateSavedChatRowInUnion(baseRow);
    expect(hydratedDeleted).not.toBeNull();
    expect(hydratedDeleted?.status).toBe("disposed");
    expect(useAppStore.getState().crossMachineLanesByMachineId[`${SAVED_CHATS_MACHINE_PREFIX}key-del-hydrate`]?.computerGone).toBe(true);

    // 1b. Fresh existence evidence (`computer.state === "exists"`) clears an earlier `computerGone: true` on the slice.
    const hydratedExists = hydrateSavedChatRowInUnion({
      ...baseRow,
      chatId: "chat-del-1",
      computer: { state: "exists" as const },
    });
    expect(hydratedExists?.status).toBe("completed");
    expect(useAppStore.getState().crossMachineLanesByMachineId[`${SAVED_CHATS_MACHINE_PREFIX}key-del-hydrate`]?.computerGone).not.toBe(true);

    // 2. Active on-demand read retains deletion and edit markers even if a newer bulk refresh runs before hydration commits.
    const savedRead = beginSavedChatRead();
    try {
      noteCloudSavedChatsDeleted({ chatIds: ["chat-del-race"] });
      patchCloudSavedChatRows(new Set(["chat-edit-race"]), { settledAt: "2026-12-25T11:00:00.000Z", pinned: true });
      window.ade = {
        ...originalAde,
        cloud: {
          ...originalAde?.cloud,
          savedChats: { list: vi.fn().mockResolvedValue({ chats: [], nextCursor: null }) },
        },
      } as unknown as Window["ade"];
      await refreshCloudSavedChats({ projectKey: "github.com/acme/repo", isActive: () => true, connections: [] as never });

      const revived = hydrateSavedChatRowInUnion(
        { ...baseRow, chatId: "chat-del-race", computer: { state: "exists" } },
        { startDeleteTick: savedRead.tick },
      );
      expect(revived).toBeNull();

      const patched = hydrateSavedChatRowInUnion(
        { ...baseRow, chatId: "chat-edit-race", settledAt: null, pinned: false, computer: { state: "exists" } },
        { startDeleteTick: savedRead.tick },
      );
      expect(patched?.settledAt).toBe("2026-12-25T11:00:00.000Z");
      expect(patched?.pinned).toBe(true);
    } finally {
      savedRead.end();
    }

    // 3. A chat whose lane moved to a new computer routes to the new computer and is NOT marked computerGone by the old box's deleted answer.
    noteCloudLaneMachines([{
      instanceId: "inst-new-box",
      machineKey: "key-new-box",
      state: "stopped",
      lane: {
        laneId: "lane-moved-1",
        laneName: "Moved Lane",
        projectOrigin: "github.com/acme/repo",
      },
    } as never]);
    const movedRow = {
      ...baseRow,
      machineKey: "key-old-box",
      chatId: "chat-moved-1",
      laneId: "lane-moved-1",
    };
    expect(routedSavedChatMachineKey(movedRow)).toBe("key-new-box");
    const hydratedMoved = hydrateSavedChatRowInUnion(movedRow, { computerGone: true });
    expect(hydratedMoved?.status).toBe("completed");
    const movedSlice = useAppStore.getState().crossMachineLanesByMachineId[`${SAVED_CHATS_MACHINE_PREFIX}key-new-box`];
    expect(movedSlice?.computerGone).not.toBe(true);
    expect(movedSlice?.sessions.some((s) => s.id === "chat-moved-1")).toBe(true);
    noteCloudLaneMachines([]);
  });
});

describe("on-demand saved-chat hydration and replay", () => {
  beforeEach(() => {
    vi.useRealTimers();
  });

  const repo = "github.com/acme/wave70";
  const mkRow = (overrides: Record<string, unknown> = {}) => ({
    machineKey: "key-w70-old",
    chatId: "chat-w70-1",
    instanceId: "inst-w70-old",
    lastSeq: 2,
    updatedAt: Date.parse("2026-12-25T12:00:00Z"),
    title: "Wave 70 Chat",
    laneId: "lane-w70-1",
    laneName: "Wave 70 Lane",
    status: "waiting",
    toolType: "claude-chat",
    provider: "claude",
    model: null,
    projectKey: repo,
    projectId: "proj-w70",
    projectRoot: "/repo",
    lastActivityAt: "2026-12-25T12:00:00Z",
    computer: { state: "exists" as const },
    ...overrides,
  });

  it("rejects non-cloud rows, respects lane index when cloudBoxes lags, and preserves sourceRow across chained moves", async () => {
    window.ade = {
      ...originalAde,
      cloud: {
        ...originalAde?.cloud,
        listMachines: vi.fn().mockResolvedValue({ state: "ok", machines: [] }),
        savedChats: { list: vi.fn().mockResolvedValue({ chats: [], nextCursor: null }) },
      },
    } as unknown as Window["ade"];
    const { unmount } = renderHook(() => useCloudMachines(true));
    try {
      await vi.waitFor(() => expect(watchedCloudMachines()?.state).toBe("ok"));

      // Non-cloud rows (`computer: null`, no box/laneComputer) never hydrate as deleted DAEX Cloud computers.
      const nonCloud = hydrateSavedChatRowInUnion(mkRow({
        machineKey: "key-laptop-own",
        chatId: "chat-own-laptop",
        instanceId: null,
        computer: null,
      }));
      expect(nonCloud).toBeNull();
      expect(useAppStore.getState().crossMachineLanesByMachineId[`${SAVED_CHATS_MACHINE_PREFIX}key-laptop-own`]).toBeUndefined();

      // Newly moved live lane computer in `adeCloudLaneIndex` is NOT marked `computerGone: true` even while `watchedCloudMachines()` lags (`[]`).
      noteCloudLaneMachines([{
        instanceId: "inst-w70-new",
        machineKey: "key-w70-new",
        state: "stopped",
        formerMachineKeys: ["key-w70-old"],
        lane: { laneId: "lane-w70-moved", laneName: "Moved W70", projectOrigin: repo },
      } as never]);
      const movedRow = mkRow({
        machineKey: "key-w70-old",
        chatId: "chat-w70-moved",
        laneId: "lane-w70-moved",
        computer: { state: "deleted" as const, deletedAt: Date.parse("2026-12-25T12:01:00Z"), reason: "you" as const },
      });
      const hydratedLagging = hydrateSavedChatRowInUnion(movedRow);
      expect(hydratedLagging?.status).toBe("completed");
      expect(useAppStore.getState().crossMachineLanesByMachineId[`${SAVED_CHATS_MACHINE_PREFIX}key-w70-new`]?.computerGone).not.toBe(true);
      const movedLoc = savedChatLocationForSession("chat-w70-moved");
      expect(movedLoc?.machineKey).toBe("key-w70-new");
      expect(movedLoc?.readMachineKey).toBe("key-w70-old");
      expect(movedLoc?.row.instanceId).toBe("inst-w70-new");
      expect(movedLoc?.sourceRow?.machineKey).toBe("key-w70-old");

      // Refresh while `cloudBoxes` still lags must keep `facts.gone` false on the moved lane computer too.
      window.ade = {
        ...originalAde,
        cloud: {
          ...originalAde?.cloud,
          listMachines: vi.fn().mockResolvedValue({ state: "ok", machines: [] }),
          savedChats: { list: vi.fn().mockResolvedValue({ chats: [movedRow], nextCursor: null }) },
        },
      } as unknown as Window["ade"];
      await refreshCloudSavedChats({ projectKey: repo, isActive: () => true, connections: [] as never });
      expect(useAppStore.getState().crossMachineLanesByMachineId[`${SAVED_CHATS_MACHINE_PREFIX}key-w70-new`]?.computerGone).not.toBe(true);

      // Chained move (A -> B -> C): re-hydrating from `location.sourceRow` preserves `readMachineKey === "key-w70-old"`.
      noteCloudLaneMachines([{
        instanceId: "inst-w70-c",
        machineKey: "key-w70-c",
        state: "stopped",
        formerMachineKeys: ["key-w70-old", "key-w70-new"],
        lane: { laneId: "lane-w70-moved", laneName: "Moved W70", projectOrigin: repo },
      } as never]);
      hydrateSavedChatRowInUnion(movedLoc!.sourceRow!);
      const chainedLoc = savedChatLocationForSession("chat-w70-moved");
      expect(chainedLoc?.machineKey).toBe("key-w70-c");
      expect(chainedLoc?.readMachineKey).toBe("key-w70-old");
    } finally {
      unmount();
      noteCloudLaneMachines([]);
    }
  });

  it("wakes waitForSavedCopyListing on paired locations, later lane-index moves, and abort signals, and resolves moved keys in lookupSavedCopyForSession", async () => {
    useAppStore.setState({ crossMachineLanesByMachineId: {} });
    replaceSavedChatLocations([]);
    noteCloudLaneMachines([]);

    // 1. Listed under new computer BEFORE `formerMachineKeys` arrives: later `noteCloudLaneMachines` wakes the wait immediately.
    useAppStore.getState().mergeCrossMachineLanes({
      machineId: `${SAVED_CHATS_MACHINE_PREFIX}key-later-new`,
      machineName: "DAEX Cloud",
      targetId: null,
      accountMachineKey: "key-later-new",
      online: false,
      lanes: [],
      sessions: [{ id: "chat-later-move", laneId: "lane-later", toolType: "claude-chat", status: "completed", cloudSavedCopy: true } as TerminalSessionSummary],
    });
    const waitLaterMove = waitForSavedCopyListing("chat-later-move", () => {}, () => {}, "key-later-old");
    noteCloudLaneMachines([{
      instanceId: "inst-later-new",
      machineKey: "key-later-new",
      state: "stopped",
      formerMachineKeys: ["key-later-old"],
      lane: { laneId: "lane-later", laneName: "Later", projectOrigin: repo },
    } as never]);
    await expect(waitLaterMove).resolves.toBe(true);

    // 2. AbortSignal cancels `waitForSavedCopyListing` immediately (0 ms).
    const ac = new AbortController();
    const waitAborted = waitForSavedCopyListing("chat-never-lists", () => {}, () => {}, "key-missing", undefined, ac.signal);
    ac.abort();
    await expect(waitAborted).resolves.toBe(false);

    // 3. Paired-connection saved chat wakes via `subscribeSavedChatLocations` + `accountMachineKey`.
    useAppStore.setState({ crossMachineLanesByMachineId: {} });
    replaceSavedChatLocations([]);
    const pairedConn = {
      target: { id: "env-paired-w70", name: "DAEX Cloud Paired", pairedMachine: { machineKey: "key-later-new" } },
      state: "disconnected",
      projects: [{ projectId: "proj-w70", rootPath: "/repo", displayName: "wave70" }],
    };
    window.ade = {
      ...originalAde,
      cloud: {
        ...originalAde?.cloud,
        savedChats: {
          list: vi.fn().mockResolvedValue({
            chats: [mkRow({ machineKey: "key-later-new", chatId: "chat-paired-wait", laneId: "lane-later", instanceId: "inst-later-new" })],
            nextCursor: null,
          }),
        },
      },
    } as unknown as Window["ade"];
    await expect(
      waitForSavedCopyListing(
        "chat-paired-wait",
        () => { void refreshCloudSavedChats({ projectKey: repo, isActive: () => true, connections: [pairedConn as never] }); },
        () => {},
        "key-later-old",
      ),
    ).resolves.toBe(true);
    expect(useAppStore.getState().crossMachineLanesByMachineId["env-paired-w70"]?.accountMachineKey).toBe("key-later-new");

    // 4. `lookupSavedCopyForSession` retries moved/former keys when the explicit owner key misses.
    const queriedKeys: Array<string | null | undefined> = [];
    const hit = await lookupSavedCopyForSession(
      { sessionId: "chat-on-old-copy", accountMachineKey: "key-later-new", repoOrigin: repo },
      async (args) => {
        queriedKeys.push(args.machineKey);
        if (args.machineKey === "key-later-old") {
          return { chats: [mkRow({ machineKey: "key-later-old", chatId: "chat-on-old-copy" })], nextCursor: null };
        }
        return { chats: [], nextCursor: null };
      },
    );
    expect(queriedKeys).toEqual(["key-later-new", "key-later-old"]);
    expect(hit?.row.chatId).toBe("chat-on-old-copy");
  });

  it("replays hydrated rows cleanly: preserves computerGone across project switch & grouped chats, keeps archived chats on connected machines, scopes repo-less lanes, and avoids live/paired duplicates", async () => {
    window.ade = {
      ...originalAde,
      cloud: {
        ...originalAde?.cloud,
        listMachines: vi.fn().mockResolvedValue({ state: "ok", machines: [] }),
        savedChats: { list: vi.fn().mockResolvedValue({ chats: [], nextCursor: null }) },
      },
    } as unknown as Window["ade"];
    const { unmount } = renderHook(() => useCloudMachines(true));
    try {
      await vi.waitFor(() => expect(watchedCloudMachines()?.state).toBe("ok"));

      // Two waiting hydrated chats on the same deleted computer (one repo-less matching by projectId).
      const goneRow1 = mkRow({
        machineKey: "key-w70-gone",
        chatId: "chat-w70-gone-1",
        laneId: "lane-w70-gone",
        projectKey: null,
        projectId: "proj-w70",
        computer: { state: "deleted" as const, deletedAt: Date.parse("2026-12-25T12:01:00Z"), reason: "you" as const },
      });
      const goneRow2 = mkRow({
        machineKey: "key-w70-gone",
        chatId: "chat-w70-gone-2",
        laneId: "lane-w70-gone",
        projectKey: repo,
        computer: { state: "deleted" as const, deletedAt: Date.parse("2026-12-25T12:01:00Z"), reason: "you" as const },
      });
      expect(hydrateSavedChatRowInUnion(goneRow1)?.status).toBe("disposed");
      expect(hydrateSavedChatRowInUnion(goneRow2)?.status).toBe("disposed");

      // Repo-less row from an UNRELATED computer with a colliding laneId must NOT leak into this project.
      expect(hydrateSavedChatRowInUnion(mkRow({
        machineKey: "key-other-computer",
        chatId: "chat-foreign-repoless",
        laneId: "lane-shared-name",
        projectKey: null,
        projectId: "proj-other",
      }))).not.toBeNull();

      // Paired resting computer row + live connected computer rows (one live, one archived not listed live).
      expect(hydrateSavedChatRowInUnion(mkRow({
        machineKey: "key-w70-paired-rest",
        chatId: "chat-w70-paired-rest",
        laneId: "lane-w70-paired-rest",
      }))).not.toBeNull();
      expect(hydrateSavedChatRowInUnion(mkRow({
        machineKey: "key-w70-live",
        chatId: "chat-w70-live",
        laneId: "lane-w70-live",
      }))).not.toBeNull();
      const archivedOnLiveRow = mkRow({
        machineKey: "key-w70-live",
        chatId: "chat-w70-archived-on-live",
        laneId: "lane-w70-live",
      });
      expect(hydrateSavedChatRowInUnion(archivedOnLiveRow)).not.toBeNull();

      // Simulate switching away and back (wipes crossMachineLanesByMachineId) while `env-live-w70` lists only `chat-w70-live`.
      useAppStore.setState({ crossMachineLanesByMachineId: {} });
      useAppStore.getState().mergeCrossMachineLanes({
        machineId: "env-live-w70",
        machineName: "Live Cloud",
        targetId: "env-live-w70",
        accountMachineKey: "key-w70-live",
        projectId: "proj-w70",
        binding: bindingOf("env-live-w70"),
        online: true,
        lanes: [],
        sessions: [{ id: "chat-w70-live", laneId: "lane-w70-live", toolType: "claude-chat", status: "running" } as TerminalSessionSummary],
      });
      window.ade = {
        ...originalAde,
        adeCloud: {
          ...originalAde?.adeCloud,
          projectOverview: vi.fn().mockResolvedValue({
            lanes: [{ laneId: "lane-shared-name", machineKey: "key-this-project-box", laneName: "Shared", branch: null, laneColor: null, computer: null }],
            chats: [archivedOnLiveRow],
            nextChatCursor: null,
            sessions: [],
            git: [],
          }),
        },
        cloud: {
          ...originalAde?.cloud,
          listMachines: vi.fn().mockResolvedValue({ state: "ok", machines: [] }),
          savedChats: { list: vi.fn().mockResolvedValue({ chats: [archivedOnLiveRow], nextCursor: null }) },
        },
      } as unknown as Window["ade"];
      await refreshCloudSavedChats({
        projectKey: repo,
        projectId: "proj-w70",
        isActive: () => true,
        connections: [
          { target: { id: "env-paired-rest", name: "Paired Rest", pairedMachine: { machineKey: "key-w70-paired-rest" } }, state: "disconnected", projects: [{ projectId: "proj-w70", rootPath: "/repo", displayName: "wave70" }] } as never,
          { target: { id: "env-live-w70", name: "Live Cloud", pairedMachine: { machineKey: "key-w70-live" } }, state: "connected", projects: [{ projectId: "proj-w70", rootPath: "/repo", displayName: "wave70" }] } as never,
        ],
      });

      const afterReplay = useAppStore.getState().crossMachineLanesByMachineId;
      // Both gone chats replayed with `computerGone: true` and `status: "disposed"` in one grouped merge.
      const goneSlice = afterReplay[`${SAVED_CHATS_MACHINE_PREFIX}key-w70-gone`];
      expect(goneSlice?.computerGone).toBe(true);
      expect(goneSlice?.sessions.find((s) => s.id === "chat-w70-gone-1")?.status).toBe("disposed");
      expect(goneSlice?.sessions.find((s) => s.id === "chat-w70-gone-2")?.status).toBe("disposed");
      expect(savedChatLocation(goneSlice?.binding ?? null, "chat-w70-gone-1", () => false)?.computerGone).toBe(true);

      // Foreign repo-less chat with colliding laneId on another machine was NOT replayed into this project.
      expect(afterReplay[`${SAVED_CHATS_MACHINE_PREFIX}key-other-computer`]).toBeUndefined();

      // Paired resting computer received its replayed chat on its paired slice (no duplicate synthetic slice).
      expect(afterReplay["env-paired-rest"]?.sessions.some((s) => s.id === "chat-w70-paired-rest")).toBe(true);
      expect(afterReplay[`${SAVED_CHATS_MACHINE_PREFIX}key-w70-paired-rest`]).toBeUndefined();

      // Live connected machine: `chat-w70-live` is NOT duplicated onto synthetic slice, while `chat-w70-archived-on-live`
      // (absent from live sessions) IS preserved on synthetic `cloud-saved:key-w70-live`!
      const liveSynthetic = afterReplay[`${SAVED_CHATS_MACHINE_PREFIX}key-w70-live`];
      expect(liveSynthetic?.sessions.some((s) => s.id === "chat-w70-live")).toBe(false);
      expect(liveSynthetic?.sessions.some((s) => s.id === "chat-w70-archived-on-live")).toBe(true);
    } finally {
      unmount();
      noteCloudLaneMachines([]);
    }
  });

  it("never overwrites fresher listed rows, dedupes/prunes moved hydrated chats across slices, and detects deletions when cloudBoxes is unmounted", async () => {
    const t0 = Date.now() + 60_000;
    const nowSpy = vi.spyOn(Date, "now").mockReturnValue(t0);
    try {
      // 1. Fresher server-listed row wins over an older hydrated row (and refreshes the cache for later empty refreshes).
      const olderHydrated = mkRow({
        machineKey: "key-h1-box",
        chatId: "chat-h1-fresh",
        laneId: "lane-h1",
        status: "running",
        updatedAt: t0 - 60_000,
        lastActivityAt: new Date(t0 - 60_000).toISOString(),
        computer: { state: "exists" as const },
      });
      const newerListed = mkRow({
        machineKey: "key-h1-box",
        chatId: "chat-h1-fresh",
        laneId: "lane-h1",
        status: "waiting",
        title: "Fresh Listed Title",
        updatedAt: t0,
        lastActivityAt: new Date(t0).toISOString(),
        computer: { state: "exists" as const },
      });
      expect(hydrateSavedChatRowInUnion(olderHydrated)).not.toBeNull();
      window.ade = {
        ...originalAde,
        cloud: {
          ...originalAde?.cloud,
          savedChats: { list: vi.fn().mockResolvedValue({ chats: [newerListed], nextCursor: null }) },
        },
      } as unknown as Window["ade"];
      await refreshCloudSavedChats({ projectKey: repo, isActive: () => true, connections: [] as never });
      const sliceAfterList = useAppStore.getState().crossMachineLanesByMachineId[`${SAVED_CHATS_MACHINE_PREFIX}key-h1-box`];
      expect(sliceAfterList?.sessions.find((s) => s.id === "chat-h1-fresh")).toMatchObject({
        status: "completed",
        title: "Fresh Listed Title",
      });

      // Subsequent empty refresh replays the refreshed newer row (not the stale older one).
      window.ade = {
        ...originalAde,
        cloud: {
          ...originalAde?.cloud,
          savedChats: { list: vi.fn().mockResolvedValue({ chats: [], nextCursor: null }) },
        },
      } as unknown as Window["ade"];
      await refreshCloudSavedChats({ projectKey: repo, isActive: () => true, connections: [] as never });
      const sliceAfterEmpty = useAppStore.getState().crossMachineLanesByMachineId[`${SAVED_CHATS_MACHINE_PREFIX}key-h1-box`];
      expect(sliceAfterEmpty?.sessions.find((s) => s.id === "chat-h1-fresh")).toMatchObject({
        status: "completed",
        title: "Fresh Listed Title",
      });

      // 2. Hydrating the same chat from old box A then new box B after a move dedupes to 1 session on B
      // AND prunes the stale copy from box A even while another chat keeps box A's slice alive.
      const chatXOnA = mkRow({
        machineKey: "key-move-a",
        chatId: "chat-move-x",
        laneId: "lane-move-x",
        title: "Old X on A",
        updatedAt: t0 - 10_000,
      });
      const chatYOnA = mkRow({
        machineKey: "key-move-a",
        chatId: "chat-stay-y",
        laneId: "lane-stay-y",
        title: "Stay Y on A",
        updatedAt: t0 - 5_000,
      });
      expect(hydrateSavedChatRowInUnion(chatXOnA)).not.toBeNull();
      expect(hydrateSavedChatRowInUnion(chatYOnA)).not.toBeNull();
      noteCloudLaneMachines([
        {
          instanceId: "inst-move-a",
          machineKey: "key-move-a",
          state: "stopped",
          lane: { laneId: "lane-stay-y", laneName: "Stay Y", projectOrigin: repo },
        } as never,
        {
          instanceId: "inst-move-b",
          machineKey: "key-move-b",
          state: "stopped",
          formerMachineKeys: ["key-move-a"],
          lane: { laneId: "lane-move-x", laneName: "Moved X", projectOrigin: repo },
        } as never,
      ]);
      const chatXOnB = mkRow({
        machineKey: "key-move-b",
        chatId: "chat-move-x",
        instanceId: "inst-move-b",
        laneId: "lane-move-x",
        title: "New X on B",
        updatedAt: t0,
      });
      expect(hydrateSavedChatRowInUnion(chatXOnB)).not.toBeNull();
      await refreshCloudSavedChats({ projectKey: repo, isActive: () => true, connections: [] as never });

      const sliceA = useAppStore.getState().crossMachineLanesByMachineId[`${SAVED_CHATS_MACHINE_PREFIX}key-move-a`];
      const sliceB = useAppStore.getState().crossMachineLanesByMachineId[`${SAVED_CHATS_MACHINE_PREFIX}key-move-b`];
      expect(sliceA?.sessions.map((s) => s.id)).toEqual(["chat-stay-y"]);
      expect(sliceB?.sessions.filter((s) => s.id === "chat-move-x")).toHaveLength(1);
      expect(sliceB?.sessions.find((s) => s.id === "chat-move-x")?.title).toBe("New X on B");
      expect(savedChatLocationForSession("chat-move-x")?.readMachineKey).toBe("key-move-b");

      // 3. When `watchedCloudMachines()` is NOT mounted (`cloudBoxes === null`), a newer empty `adeCloudLaneIndex`
      // read overrides an older hydrated row's stale `computer: { state: "exists" }` answer and marks it `computerGone`.
      expect(watchedCloudMachines()).toBeNull();
      const staleExistsRow = mkRow({
        machineKey: "key-m3-gone",
        chatId: "chat-m3-gone",
        laneId: "lane-m3-gone",
        status: "waiting",
        updatedAt: t0,
        computer: { state: "exists" as const },
      });
      expect(hydrateSavedChatRowInUnion(staleExistsRow)?.status).toBe("completed");
      nowSpy.mockReturnValue(t0 + 5_000);
      noteCloudLaneMachines([]);
      await refreshCloudSavedChats({ projectKey: repo, isActive: () => true, connections: [] as never });
      const m3Slice = useAppStore.getState().crossMachineLanesByMachineId[`${SAVED_CHATS_MACHINE_PREFIX}key-m3-gone`];
      expect(m3Slice?.computerGone).toBe(true);
      expect(m3Slice?.sessions.find((s) => s.id === "chat-m3-gone")?.status).toBe("disposed");

      // 4. Bare/personal DAEX Cloud computer (present in `state.cloudComputers`, not `state.computers`) stays
      // alive/sleeping across replay even when `watchedCloudMachines()` is unmounted and a newer cloud read runs,
      // and transitions to `computerGone` once actually deleted from the index.
      const bareRow = mkRow({
        machineKey: "key-bare-cloud",
        instanceId: "inst-bare-cloud",
        chatId: "chat-bare-cloud",
        laneId: "lane-bare-cloud",
        status: "waiting",
        updatedAt: t0,
        computer: { state: "exists" as const },
      });
      expect(hydrateSavedChatRowInUnion(bareRow)?.status).toBe("completed");
      nowSpy.mockReturnValue(t0 + 10_000);
      noteCloudLaneMachines([
        {
          instanceId: "inst-bare-cloud",
          machineKey: "key-bare-cloud",
          state: "stopped",
        } as never,
      ]);
      await refreshCloudSavedChats({ projectKey: repo, isActive: () => true, connections: [] as never });
      const bareAliveSlice = useAppStore.getState().crossMachineLanesByMachineId[`${SAVED_CHATS_MACHINE_PREFIX}key-bare-cloud`];
      expect(bareAliveSlice?.computerGone).not.toBe(true);
      expect(bareAliveSlice?.sessions.find((s) => s.id === "chat-bare-cloud")?.status).toBe("completed");

      nowSpy.mockReturnValue(t0 + 15_000);
      noteCloudLaneMachines([]);
      await refreshCloudSavedChats({ projectKey: repo, isActive: () => true, connections: [] as never });
      const bareDeletedSlice = useAppStore.getState().crossMachineLanesByMachineId[`${SAVED_CHATS_MACHINE_PREFIX}key-bare-cloud`];
      expect(bareDeletedSlice?.computerGone).toBe(true);
      expect(bareDeletedSlice?.sessions.find((s) => s.id === "chat-bare-cloud")?.status).toBe("disposed");
    } finally {
      nowSpy.mockRestore();
      noteCloudLaneMachines([]);
    }
  });
});
