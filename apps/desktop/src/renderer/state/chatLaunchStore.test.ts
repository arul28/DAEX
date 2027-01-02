/* @vitest-environment jsdom */

import { act, renderHook } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { ChatLaunchSnapshot, ChatLaunchStage, OpenProjectBinding, TerminalSessionSummary } from "../../shared/types";
import {
  applyChatLaunchEvent,
  applyChatLaunchSnapshot,
  buildOptimisticChatLaunchSnapshot,
  chatLaunchAckMark,
  chatLaunchRowSourcesNow,
  chatLaunchStore,
  claimChatLaunchWorkGroupFlush,
  clearChatLaunchPendingWorkGroup,
  dismissChatLaunches,
  getChatLaunchEntry,
  getChatLaunchOriginClientId,
  getChatLaunchPendingWorkGroup,
  hydrateChatLaunches,
  hydrateChatLaunchFromHost,
  insertOptimisticChatLaunch,
  launchBackgroundSetup,
  markChatLaunchStartFailed,
  noteChatLaunchSourceRead,
  registerChatLaunchLocalRecord,
  resetChatLaunchStartFailure,
  resetChatLaunchStoreForTests,
  retireChatLaunchBridges,
  setChatLaunchPendingWorkGroup,
  settleChatLaunchWorkGroupFlush,
  useChatLaunchForPane,
  useChatLaunchRowSources,
  useChatLaunchRowState,
  useChatLaunchStatusLine,
} from "./chatLaunchStore";
import { createChatLaunchEventCoalescer } from "./useChatLaunchSync";
import { foundLaunchSnapshot } from "../../shared/cloudChatLaunchFound";
import { adoptBrainLaunchSnapshot, newCloudLaunchState } from "../../shared/cloudLaunchCard";
import { cloudLaunchAttachmentOwner } from "../components/chat/launch/cloudLaunchAttachmentSources";
import { queueChatLaunchMessage } from "../components/chat/launch/chatLaunchActions";
import {
  forgetDraftAttachmentSource,
  rememberAttachmentMachine,
  rememberDraftAttachmentSource,
} from "../components/chat/draftAttachmentSources";
import { createDefaultLeadConfig } from "../../shared/lead";
import {
  buildChatLaunchThreadEvents,
  mergeChatLaunchRows,
  selectRosterChatLaunches,
} from "../components/chat/launch/chatLaunchSynthetic";
import { useChatLaunchPaneLifecycle } from "../components/chat/launch/useChatLaunchPaneState";
import {
  resetChatLaunchDraftRestoreForTests,
  subscribeChatLaunchClosed,
  type ChatLaunchClosedNotice,
} from "../components/chat/launch/chatLaunchDraftRestore";

const BINDING_A: OpenProjectBinding = { kind: "local", key: "local:/a", rootPath: "/a", displayName: "a" };
const BINDING_B: OpenProjectBinding = { kind: "local", key: "local:/b", rootPath: "/b", displayName: "b" };

function optimistic(launchId: string, overrides: Partial<ChatLaunchSnapshot> = {}): ChatLaunchSnapshot {
  return {
    ...buildOptimisticChatLaunchSnapshot({
      launch: {
        kind: "chat",
        mode: "foreground",
        launchId,
        laneId: `lane-${launchId}`,
        laneName: "Fix Login Redirect",
        prompt: "Fix the login redirect",
        originClientId: "window-1",
      },
      includeFetch: true,
      nowIso: "2026-09-22T10:00:00.000Z",
    }),
    ...overrides,
  };
}

afterEach(() => {
  resetChatLaunchStoreForTests();
  resetChatLaunchDraftRestoreForTests();
});

describe("chatLaunchStore", () => {
  it("predicts fetch/checkout/agent stages and reserves the session id for a chat", () => {
    const snapshot = optimistic("launch-1");
    expect(snapshot.stages.map((stage) => [stage.id, stage.status])).toEqual([
      ["fetch", "pending"],
      ["checkout", "pending"],
      ["agent", "pending"],
    ]);
    expect(snapshot.sessionId).toBe("launch-1");
    expect(snapshot.phase).toBe("running");
    const local = buildOptimisticChatLaunchSnapshot({
      launch: { kind: "cli", mode: "background", launchId: "l2", laneId: "x", laneName: "y", prompt: "p" },
      includeFetch: false,
    });
    expect(local.stages.map((stage) => stage.id)).toEqual(["checkout", "agent"]);
    expect(local.sessionId).toBeNull();
  });

  it("lets the host's first snapshot replace the optimistic one, then only newer ones", () => {
    insertOptimisticChatLaunch(BINDING_A, optimistic("launch-1", { sequence: 5 }));
    applyChatLaunchSnapshot(BINDING_A, optimistic("launch-1", { sequence: 0, laneName: "Host name" }));
    expect(getChatLaunchEntry("launch-1")?.snapshot.laneName).toBe("Host name");
    expect(getChatLaunchEntry("launch-1")?.hostSeen).toBe(true);

    applyChatLaunchSnapshot(BINDING_A, optimistic("launch-1", { sequence: 3, laneName: "Newer" }));
    applyChatLaunchSnapshot(BINDING_A, optimistic("launch-1", { sequence: 2, laneName: "Stale" }));
    expect(getChatLaunchEntry("launch-1")?.snapshot.laneName).toBe("Newer");
    // An optimistic insert never overwrites a snapshot the host already sent.
    insertOptimisticChatLaunch(BINDING_A, optimistic("launch-1", { laneName: "Local" }));
    expect(getChatLaunchEntry("launch-1")?.snapshot.laneName).toBe("Newer");
  });

  it("hydrates one binding without dropping another binding's or unacknowledged launches", () => {
    insertOptimisticChatLaunch(BINDING_A, optimistic("pending-start"));
    applyChatLaunchSnapshot(BINDING_A, optimistic("host-dropped", { sequence: 1 }));
    applyChatLaunchSnapshot(BINDING_B, optimistic("other-machine", { sequence: 1 }));

    hydrateChatLaunches(BINDING_A, [optimistic("listed", { sequence: 4 })]);

    const ids = Object.keys(chatLaunchStore.getState().entries).sort();
    expect(ids).toEqual(["listed", "other-machine", "pending-start"]);
    expect(getChatLaunchEntry("listed")?.bindingKey).toBe(BINDING_A.key);
  });

  it("keeps a launch the start reply acknowledged after the host list was sent", () => {
    insertOptimisticChatLaunch(BINDING_B, optimistic("launch-1"));
    const sentBeforeAck = chatLaunchAckMark();
    applyChatLaunchSnapshot(BINDING_B, optimistic("launch-1", { sequence: 1 }));

    // Sent before the start reply: the host may not have had the launch yet.
    hydrateChatLaunches(BINDING_B, [], sentBeforeAck);
    expect(getChatLaunchEntry("launch-1")?.hostSeen).toBe(true);

    // A list sent after the acknowledgement that still lacks it is the host's answer.
    hydrateChatLaunches(BINDING_B, [], chatLaunchAckMark());
    expect(getChatLaunchEntry("launch-1")).toBeNull();
  });

  it("removes a launch on launch-removed", () => {
    applyChatLaunchSnapshot(BINDING_A, optimistic("launch-1", { sequence: 1 }));
    applyChatLaunchEvent(BINDING_A, { type: "launch-removed", launchId: "launch-1" });
    expect(getChatLaunchEntry("launch-1")).toBeNull();
  });

  it("marks a rejected start as failed without blaming a step it never ran, and can reset it for retry", () => {
    insertOptimisticChatLaunch(BINDING_A, optimistic("launch-1"));
    markChatLaunchStartFailed("launch-1", "Runtime disconnected");
    const failed = getChatLaunchEntry("launch-1")!;
    expect(failed.startError).toBe("Runtime disconnected");
    expect(failed.snapshot.phase).toBe("failed");
    expect(failed.snapshot.error).toBe("Runtime disconnected");
    // The refusal came before any step ran: every step reads not started.
    expect(failed.snapshot.stages.every((stage) => stage.status === "pending" && stage.error == null)).toBe(true);

    resetChatLaunchStartFailure("launch-1");
    const reset = getChatLaunchEntry("launch-1")!;
    expect(reset.startError).toBeNull();
    expect(reset.snapshot.phase).toBe("running");
    expect(reset.snapshot.error).toBeNull();
    expect(reset.snapshot.stages[0]?.status).toBe("pending");
  });

  it("announces a launch closed once, when a host snapshot first moves it to cancelled", () => {
    const notices: ChatLaunchClosedNotice[] = [];
    const unsubscribe = subscribeChatLaunchClosed((notice) => notices.push(notice));
    // A launch first seen already cancelled (window start-up) has no tab to close.
    hydrateChatLaunches(BINDING_A, [optimistic("old", { phase: "cancelled", sequence: 3 })]);
    applyChatLaunchSnapshot(BINDING_A, optimistic("launch-1", { sequence: 1 }));
    expect(notices).toEqual([]);

    applyChatLaunchEvent(BINDING_A, { type: "launch-updated", launch: optimistic("launch-1", { phase: "cancelled", sequence: 2 }) });
    hydrateChatLaunches(BINDING_A, [optimistic("launch-1", { phase: "cancelled", sequence: 2 })]);
    expect(notices).toEqual([{
      launchId: "launch-1",
      sessionId: "launch-1",
      kind: "chat",
      bindingKey: BINDING_A.key,
      projectRoot: BINDING_A.rootPath,
      restoresPrompt: false,
    }]);

    applyChatLaunchSnapshot(BINDING_A, optimistic("launch-2", { sequence: 1 }));
    hydrateChatLaunches(BINDING_A, [optimistic("launch-2", { phase: "cancelled", sequence: 4 })]);
    expect(notices.map((notice) => notice.launchId)).toEqual(["launch-1", "launch-2"]);
    unsubscribe();
  });

  it("keeps one origin client id per window", () => {
    const first = getChatLaunchOriginClientId();
    expect(first).toMatch(/^desktop-window:/);
    expect(getChatLaunchOriginClientId()).toBe(first);
    expect(window.sessionStorage.getItem("ade.chatLaunch.originClientId")).toBe(first);
  });
});

describe("chat launch stand-ins", () => {
  const realRow = { id: "launch-1", laneId: "lane-launch-1", title: "Real", startedAt: "2026-09-22T10:00:01.000Z" } as TerminalSessionSummary;

  it("lists a pending chat under its reserved id until the real row arrives", () => {
    const pending = { snapshot: optimistic("launch-1") };
    const merged = mergeChatLaunchRows([], [pending]);
    expect(merged).toHaveLength(1);
    expect(merged[0]).toMatchObject({ id: "launch-1", laneId: "lane-launch-1", laneName: "Fix Login Redirect" });

    const withReal = mergeChatLaunchRows([realRow], [pending]);
    expect(withReal).toEqual([realRow]);
    expect(mergeChatLaunchRows([], [pending], new Set(["launch-1"]))).toEqual([]);
    const cancelled = optimistic("launch-1", { phase: "cancelled" });
    expect(selectRosterChatLaunches([{ snapshot: cancelled, binding: BINDING_A, bindingKey: BINDING_A.key }], BINDING_A.key, new Set())).toEqual([]);
    expect(mergeChatLaunchRows([], [{ snapshot: optimistic("launch-1", { sessionCreated: true }) }])).toHaveLength(1);
    // Once the chat exists and the agent runs, the host's row takes over; the stand-in bridges
    // until the host lists the chat or the reads end it (see chatLaunchAwaitsHostRow).
    const started = optimistic("launch-1", { sessionCreated: true, agentStarted: true, phase: "completed" });
    const startedAtMs = Date.parse("2026-09-22T10:00:00.000Z");
    const bridging = [{ snapshot: started, binding: BINDING_A, bindingKey: BINDING_A.key, pendingEndedAtMs: startedAtMs }];
    expect(selectRosterChatLaunches(bridging, BINDING_A.key, new Set())).toHaveLength(1);
  });

  it("carries workGroup from a cloud launch record through stand-in rows and older-brain handoff", () => {
    const group = { id: "grp_cloud_perf", name: "Cloud & Repo Perf", icon: "layers" as const };
    const lead = createDefaultLeadConfig();
    const found = foundLaunchSnapshot({
      launchId: "launch-wg",
      kind: "chat",
      state: "making",
      sizeId: "medium",
      laneId: "lane-wg",
      laneName: "b1-cloud-resize-moves",
      projectOrigin: "github.com/acme/widgets",
      createdAt: Date.parse("2026-09-22T10:00:00.000Z"),
      stages: [],
      request: {
        launchId: "launch-wg",
        kind: "chat",
        sizeId: "medium",
        project: { origin: "github.com/acme/widgets" },
        lane: { id: "lane-wg", name: "b1-cloud-resize-moves" },
        chat: { provider: "claude", modelId: "anthropic/claude-opus-5-6", permissions: "full-auto", prompt: "Ship B1" },
        madeBy: { kind: "agent", agent: "chat", chatSessionId: "parent-chat" },
        launch: {
          kind: "chat",
          mode: "background",
          launchId: "launch-wg",
          chat: {
            create: { provider: "claude", model: "anthropic/claude-opus-5-6", workGroup: group, lead, orchestrationParentSessionId: "parent-chat" },
            message: { text: "" },
          },
        },
      },
    } as never);
    expect(found?.workGroup).toEqual(group);

    // Older remote brain snapshot omits `workGroup`: handoff preserves the local launch's group.
    const olderBrain = { ...optimistic("launch-wg", { sequence: 2 }), workGroup: undefined };
    const adopted = adoptBrainLaunchSnapshot(found!, olderBrain, { sequenceBase: found!.sequence, stillHere: [] });
    expect(adopted.workGroup).toEqual(group);

    const [row] = mergeChatLaunchRows([], [{ snapshot: adopted }]);
    expect(row?.workGroup).toEqual(group);
    // A Lead started by another chat is a Lead, under that chat, from its first row.
    expect(row).toMatchObject({ orchestrationParentSessionId: "parent-chat", spawnKind: "subagent", lead });

    // Pending group edits made while booting (rename, dissolve, clear, cancel) apply to stand-in rows immediately.
    applyChatLaunchSnapshot(BINDING_A, adopted);
    const renamed = { id: "grp_cloud_perf", name: "Cloud Perf v2", icon: "layers" as const };
    setChatLaunchPendingWorkGroup("launch-wg", renamed);
    expect(getChatLaunchPendingWorkGroup("launch-wg")).toEqual({ workGroup: renamed });
    expect(mergeChatLaunchRows([], chatLaunchRowSourcesNow())[0]?.workGroup).toEqual(renamed);

    // Dissolving clears the group on the stand-in row immediately.
    setChatLaunchPendingWorkGroup("launch-wg", null);
    expect(mergeChatLaunchRows([], chatLaunchRowSourcesNow())[0]?.workGroup).toBeUndefined();

    // Cancelling the launch drops the pending edit cleanly.
    applyChatLaunchSnapshot(BINDING_A, { ...adopted, phase: "cancelled", sequence: adopted.sequence + 1 });
    expect(getChatLaunchPendingWorkGroup("launch-wg")).toBeUndefined();
    clearChatLaunchPendingWorkGroup("launch-wg");
  });

  it("keeps a started chat outside the Work page until its host confirms it is gone", async () => {
    applyChatLaunchSnapshot(BINDING_A, optimistic("launch-1", { sessionCreated: true, sequence: 1 }));
    applyChatLaunchSnapshot(BINDING_A, optimistic("launch-1", { sessionCreated: true, agentStarted: true, phase: "completed", sequence: 2 }));
    const at = getChatLaunchEntry("launch-1")?.pendingEndedAtMs ?? Number.NaN;
    const roster = () => selectRosterChatLaunches(chatLaunchRowSourcesNow(), BINDING_A.key, new Set());
    const finished = { ...realRow, status: "completed", runtimeState: "idle", settledAt: "2026-09-22T10:03:00.000Z" };
    // A read from before the start, another binding's read, and a read that listed the chat do not count.
    const get = vi.fn().mockResolvedValueOnce(finished).mockRejectedValueOnce(new Error("offline")).mockResolvedValue(null);
    vi.stubGlobal("ade", { sessions: { get } });
    try {
      await noteChatLaunchSourceRead(BINDING_A.key, at, new Set());
      await noteChatLaunchSourceRead(BINDING_B.key, at + 1, new Set());
      await noteChatLaunchSourceRead(BINDING_A.key, at + 1, new Set(["launch-1"]));
      await noteChatLaunchSourceRead(BINDING_A.key, at + 1, new Set());
      expect(get).not.toHaveBeenCalled();
      await noteChatLaunchSourceRead(BINDING_A.key, at + 2, new Set());
      expect(get).toHaveBeenCalledWith("launch-1", BINDING_A, { authoritative: true });
      expect(mergeChatLaunchRows([], roster())).toEqual([finished]);
      expect(mergeChatLaunchRows([realRow], roster())).toEqual([realRow]);
      await noteChatLaunchSourceRead(BINDING_A.key, at + 3, new Set());
      expect(get).toHaveBeenCalledTimes(1);
      await noteChatLaunchSourceRead(BINDING_A.key, at + 31_000, new Set());
      expect(mergeChatLaunchRows([], roster())).toEqual([finished]);
      await noteChatLaunchSourceRead(BINDING_A.key, at + 62_000, new Set());
      expect(mergeChatLaunchRows([], roster())).toEqual([]);
    } finally {
      vi.unstubAllGlobals();
    }
  });

  it("lists a launching CLI under its own id until its terminal's row is there, and drops one the person hid", () => {
    const cli = (over: Partial<ChatLaunchSnapshot>) => optimistic("launch-1", { kind: "cli", sessionId: null, ...over });
    const roster = () => selectRosterChatLaunches(chatLaunchRowSourcesNow(), BINDING_A.key, new Set());
    applyChatLaunchSnapshot(BINDING_A, cli({ sequence: 1 }));
    expect(mergeChatLaunchRows([], roster())).toMatchObject([{ id: "launch-1", toolType: "claude", ptyId: null, status: "running" }]);

    // Started, and its computer has not listed it yet: the row stays, and the real one wins once it is there.
    applyChatLaunchSnapshot(BINDING_A, cli({ sessionId: "launch-1", sessionCreated: true, agentStarted: true, phase: "completed", sequence: 2 }));
    expect(mergeChatLaunchRows([], roster()).map((row) => row.id)).toEqual(["launch-1"]);
    expect(mergeChatLaunchRows([realRow], roster())).toEqual([realRow]);

    applyChatLaunchSnapshot(BINDING_A, optimistic("launch-2", { kind: "cli", sessionId: null, phase: "failed", sequence: 1 }));
    retireChatLaunchBridges(["launch-1"]);
    expect(roster().map((source) => source.snapshot.launchId)).toEqual(["launch-2"]);
    dismissChatLaunches(["launch-2"], "notice");
    expect(roster()).toHaveLength(1);
    dismissChatLaunches(["launch-2"]);
    expect(roster()).toEqual([]);
  });

  it("sends an off-page chat's group edit once, then lets the host's own group show and win", async () => {
    const [a, b, c] = ["A", "B", "C"].map((name) => ({ id: `grp_${name}`, name }));
    applyChatLaunchSnapshot(BINDING_A, optimistic("launch-1", { sessionCreated: true, sequence: 1 }));
    applyChatLaunchSnapshot(BINDING_A, optimistic("launch-1", { sessionCreated: true, agentStarted: true, phase: "completed", sequence: 2 }));
    const at = getChatLaunchEntry("launch-1")?.pendingEndedAtMs ?? Number.NaN;
    let host: typeof a | null = a!;
    vi.stubGlobal("ade", { sessions: { get: vi.fn(async () => ({ ...realRow, workGroup: host })) } });
    const hostGroup = () => chatLaunchRowSourcesNow()[0]?.hostRow?.workGroup ?? null;
    const shown = () => mergeChatLaunchRows([], chatLaunchRowSourcesNow())[0]?.workGroup ?? null;
    const claim = () => claimChatLaunchWorkGroupFlush("launch-1", hostGroup());
    try {
      await noteChatLaunchSourceRead(BINDING_A.key, at + 1, new Set());
      await noteChatLaunchSourceRead(BINDING_A.key, at + 2, new Set());
      expect(shown()).toEqual(a);

      // Two tabs of the project see the edit; one sends it.
      setChatLaunchPendingWorkGroup("launch-1", b!);
      const toB = claim()!;
      expect(toB.workGroup).toEqual(b);
      expect(claim()).toBeNull();
      host = b!;
      settleChatLaunchWorkGroupFlush(toB, true);
      expect(getChatLaunchPendingWorkGroup("launch-1")).toBeUndefined();
      expect(shown()).toEqual(b);

      // A failed next edit goes back to the confirmed group, not the one from before it.
      setChatLaunchPendingWorkGroup("launch-1", c!);
      settleChatLaunchWorkGroupFlush(claim()!, false);
      expect(shown()).toEqual(b);

      // Another client ungroups the chat: the next lookup shows it, and nothing is sent over it.
      host = null;
      await noteChatLaunchSourceRead(BINDING_A.key, at + 31_000, new Set());
      expect(shown()).toBeNull();
      expect(claim()).toBeNull();

      // Changed and changed back before the host answered: the way back is sent too.
      setChatLaunchPendingWorkGroup("launch-1", a!);
      const there = claim()!;
      setChatLaunchPendingWorkGroup("launch-1", null);
      const back = claim()!;
      expect(back.workGroup).toBeNull();
      settleChatLaunchWorkGroupFlush(there, true);
      expect(shown()).toBeNull();
      settleChatLaunchWorkGroupFlush(back, true);
      expect(hostGroup()).toBeNull();
      expect(getChatLaunchPendingWorkGroup("launch-1")).toBeUndefined();

      // Another client's change that a lookup reads before the answer to ours stays.
      setChatLaunchPendingWorkGroup("launch-1", b!);
      const overtaken = claim()!;
      host = c!;
      await noteChatLaunchSourceRead(BINDING_A.key, at + 62_000, new Set());
      settleChatLaunchWorkGroupFlush(overtaken, true);
      expect(shown()).toEqual(c);
      expect(claim()).toBeNull();
    } finally {
      vi.unstubAllGlobals();
    }
  });

  it("lists launches of this binding and of the same project on another machine only", () => {
    const source = (launchId: string, binding: OpenProjectBinding) => ({
      snapshot: optimistic(launchId),
      binding,
      bindingKey: binding.key,
    });
    const selected = selectRosterChatLaunches(
      [source("mine", BINDING_A), source("studio", BINDING_B), source("elsewhere", { ...BINDING_B, key: "local:/c" })],
      BINDING_A.key,
      new Set([BINDING_B.key]),
    );
    expect(selected.map((source) => source.snapshot.launchId)).toEqual(["mine", "studio"]);
  });

  it("renders the prompt, the setup card and queued messages until the transcript has them", () => {
    const snapshot = optimistic("launch-1", {
      queuedMessages: [{ id: "q1", text: "Also check the logout", createdAt: "2026-09-22T10:00:02.000Z" }],
    });
    const events = buildChatLaunchThreadEvents(snapshot, []);
    expect(events.map((envelope) => envelope.event.type)).toEqual(["user_message", "ade_card", "user_message"]);
    expect(events[1]?.event).toMatchObject({ type: "ade_card", variant: "lane_setup", cardId: "lane-setup:launch-1" });
    expect(events[2]?.event).toMatchObject({ deliveryState: "queued", text: "Also check the logout" });

    const real = [
      { sessionId: "launch-1", timestamp: "t", event: { type: "user_message" as const, text: "Fix the login redirect" } },
      { sessionId: "launch-1", timestamp: "t", event: { ...events[1]!.event, title: "real" } as never },
    ];
    const replaced = buildChatLaunchThreadEvents({ ...snapshot, agentStarted: true }, real);
    expect(replaced).toEqual(real);
  });

  it("keeps a cloud launch's own files scoped per launch without cross-project bleed or real-message override", async () => {
    const attachments = [{ path: "ade-held:1/shot.png", type: "image" as const }];
    const copies = [{ path: "/home/node/p/.ade/attachments/launch-c1/f-1/shot.png", type: "image" as const }];
    const sharedPath = "C:\\Users\\Dev\\project\\.ade\\attachments\\shot.png";
    const sharedPathLower = "c:/users/dev/project/.ade/attachments/shot.png";
    const REMOTE_A: OpenProjectBinding = { kind: "remote", key: "remote:t1:p1", targetId: "t1", runtimeName: "Mac A", projectId: "p1", rootPath: "/p1", displayName: "p1" };
    const REMOTE_B: OpenProjectBinding = { kind: "remote", key: "remote:t2:p2", targetId: "t2", runtimeName: "Mac B", projectId: "p2", rootPath: "/p2", displayName: "p2" };
    const launch = { kind: "chat" as const, mode: "foreground" as const, launchId: "c1", laneId: "lane-c1", laneName: "Shot", prompt: "Look", cloud: { sizeId: "standard" }, attachments };
    const cloud = newCloudLaunchState({ sizeId: "standard" }, "");
    const promptOf = (overrides: Partial<ChatLaunchSnapshot>) => (
      buildChatLaunchThreadEvents(optimistic("c1", { cloud, prompt: { text: "Look", displayText: null, attachments: copies }, ...overrides }), [])[0]?.event
    );
    // Another window's launch: only the snapshot's paths are known.
    expect(promptOf({})).toMatchObject({ attachments: copies });

    registerChatLaunchLocalRecord("c1", { args: launch, pin: BINDING_B, attachmentOwner: BINDING_A, draftSnapshot: null, cli: null });
    expect(promptOf({})).toMatchObject({ attachments, metadata: { launchPromptPending: true } });
    expect(promptOf({ agentStarted: true })).toMatchObject({ attachments, metadata: { launchPromptPending: false } });
    expect(promptOf({ agentStarted: true, phase: "completed" })).toMatchObject({ attachments: copies });

    // Two warm cloud launches stage the exact same path on different machines; each keeps its own owner.
    registerChatLaunchLocalRecord("c1", { args: { ...launch, attachments: [{ path: sharedPath, type: "image" }] }, pin: BINDING_B, attachmentOwner: BINDING_A, draftSnapshot: null, cli: null });
    registerChatLaunchLocalRecord("c2", { args: { ...launch, launchId: "c2", attachments: [{ path: sharedPath, type: "image" }] }, pin: BINDING_A, attachmentOwner: BINDING_B, draftSnapshot: null, cli: null });
    applyChatLaunchSnapshot(BINDING_B, optimistic("c1", { cloud, sequence: 1 }));
    // Pre-enqueue collision + mixed-machine draft:
    // - `sharedPath` was captured by project A's draft pane on REMOTE_A, then project B
    //   overwrote both the global machine map AND cached bytes BEFORE enqueue;
    // - `mixedPath` was staged on REMOTE_A without a map override while fallback is REMOTE_B;
    // - `fallbackPath` has no per-file entry and falls back to draft-wide REMOTE_B.
    const mixedPath = "C:\\Users\\Dev\\project\\.ade\\attachments\\mixed.png";
    const fallbackPath = "C:\\Users\\Dev\\project\\.ade\\attachments\\fallback.png";
    rememberAttachmentMachine(sharedPath, REMOTE_B);
    rememberDraftAttachmentSource(sharedPath, { kind: "bytes", data: "cHJvamVjdC1iLWJ5dGVz", filename: "wrong.png" });
    rememberAttachmentMachine(mixedPath, REMOTE_A);
    let resolveQueue!: (snapshot: ChatLaunchSnapshot) => void;
    let markQueueCalled!: () => void;
    let capturedClientSendId = "";
    const queueCalled = new Promise<void>((resolve) => {
      markQueueCalled = resolve;
    });
    const queueMessage = vi.fn((args: { clientSendId?: string }) => {
      capturedClientSendId = args.clientSendId ?? "";
      markQueueCalled();
      return new Promise<ChatLaunchSnapshot>((resolve) => {
        resolveQueue = resolve;
      });
    });
    const prevAde = (window as unknown as { ade?: unknown }).ade;
    (window as unknown as { ade: unknown }).ade = { chatLaunch: { queueMessage } };
    try {
      const pending = queueChatLaunchMessage(
        "c1",
        {
          text: "Queued",
          attachments: [
            { path: sharedPath, type: "image" },
            { path: mixedPath, type: "image" },
            { path: fallbackPath, type: "image" },
          ],
        },
        {
          attachmentOwner: REMOTE_B,
          attachmentOwnersByPath: new Map([[sharedPath, REMOTE_A]]),
        },
      );
      const optimisticId = getChatLaunchEntry("c1")?.snapshot.queuedMessages[0]?.id;
      expect(optimisticId?.startsWith("local:")).toBe(true);
      // Opening prompt keeps BINDING_A; queued files keep their exact per-file owners.
      expect(cloudLaunchAttachmentOwner("c1", sharedPathLower, "launch-prompt:c1")).toEqual(BINDING_A);
      expect(cloudLaunchAttachmentOwner("c1", sharedPath, `launch-queued:${optimisticId}`)).toEqual(REMOTE_A);
      expect(cloudLaunchAttachmentOwner("c1", mixedPath, `launch-queued:${optimisticId}`)).toEqual(REMOTE_A);
      expect(cloudLaunchAttachmentOwner("c1", fallbackPath, `launch-queued:${optimisticId}`)).toEqual(REMOTE_B);
      expect(cloudLaunchAttachmentOwner("c2", sharedPath, "launch-prompt:c2")).toEqual(BINDING_B);

      await queueCalled;
      // Upload skips project B's colliding cached bytes for sharedPath and resolves each file to its true owner.
      expect(queueMessage).toHaveBeenCalledWith(
        expect.objectContaining({ launchId: "c1", text: "Queued" }),
        BINDING_B,
        {
          [sharedPath]: { kind: "remote", targetId: "t1", projectId: "p1", rootPath: "/p1" },
          [mixedPath]: { kind: "remote", targetId: "t1", projectId: "p1", rootPath: "/p1" },
          [fallbackPath]: { kind: "remote", targetId: "t2", projectId: "p2", rootPath: "/p2" },
        },
      );
      expect(capturedClientSendId).not.toBe("");
      // Host response includes BOTH a concurrent message from another window and our send.
      resolveQueue(optimistic("c1", {
        cloud,
        sequence: 2,
        queuedMessages: [
          { id: "other-window-q", text: "From other window", createdAt: "2026-09-22T10:00:01.000Z", attachments: [{ path: sharedPath, type: "image" }] },
          { id: capturedClientSendId, text: "Queued", createdAt: "2026-09-22T10:00:02.000Z", attachments: [{ path: sharedPath, type: "image" }] },
        ],
      }));
      await pending;
      expect(cloudLaunchAttachmentOwner("c1", sharedPath, `launch-queued:${optimisticId}`)).toBeNull();
      expect(cloudLaunchAttachmentOwner("c1", sharedPath, "launch-queued:other-window-q")).toBeNull();
      expect(cloudLaunchAttachmentOwner("c1", sharedPath, `launch-queued:${capturedClientSendId}`)).toEqual(REMOTE_A);

      // A queued send without an explicit attachmentOwner still freezes its enqueue-time
      // owner across an async wait even when another project overwrites the path mid-flight.
      const deferredPath = "C:\\Users\\Dev\\project\\.ade\\attachments\\deferred.png";
      rememberAttachmentMachine(deferredPath, REMOTE_A);
      insertOptimisticChatLaunch(BINDING_B, optimistic("c2", { cloud, sequence: 0 }));
      queueMessage.mockResolvedValueOnce(optimistic("c2", {
        cloud,
        sequence: 1,
        queuedMessages: [{ id: "deferred-host-q", text: "Deferred", createdAt: "2026-09-22T10:00:03.000Z", attachments: [{ path: deferredPath, type: "image" }] }],
      }));
      const deferredPending = queueChatLaunchMessage("c2", {
        text: "Deferred",
        attachments: [{ path: deferredPath, type: "image" }],
      });
      // Overwrite the global map and cached bytes BEFORE host acceptance unblocks the send.
      rememberAttachmentMachine(deferredPath, REMOTE_B);
      rememberDraftAttachmentSource(deferredPath, { kind: "bytes", data: "b3ZlcndyaXR0ZW4=", filename: "overwritten.png" });
      applyChatLaunchSnapshot(BINDING_B, optimistic("c2", { cloud, sequence: 1 }));
      await deferredPending;
      expect(queueMessage).toHaveBeenLastCalledWith(
        expect.objectContaining({ launchId: "c2", text: "Deferred" }),
        BINDING_B,
        { [deferredPath]: { kind: "remote", targetId: "t1", projectId: "p1", rootPath: "/p1" } },
      );

      // A rejected queue send removes its optimistic attachment owner instead of leaking it.
      queueMessage.mockRejectedValueOnce(new Error("rejected"));
      const rejectedPath = "/queued/fail.png";
      const rejectedSend = queueChatLaunchMessage(
        "c1",
        { text: "Fail", attachments: [{ path: rejectedPath, type: "image" }] },
        { attachmentOwner: REMOTE_B },
      );
      const rejectedId = getChatLaunchEntry("c1")?.snapshot.queuedMessages.find((entry) => entry.id.startsWith("local:"))?.id;
      expect(cloudLaunchAttachmentOwner("c1", rejectedPath, `launch-queued:${rejectedId}`)).toEqual(REMOTE_B);
      await expect(rejectedSend).rejects.toThrow("rejected");
      expect(getChatLaunchEntry("c1")?.snapshot.queuedMessages.map((entry) => entry.id)).toEqual(["other-window-q", capturedClientSendId]);
      expect(cloudLaunchAttachmentOwner("c1", rejectedPath, `launch-queued:${rejectedId}`)).toBeNull();
    } finally {
      forgetDraftAttachmentSource(sharedPath);
      forgetDraftAttachmentSource("C:\\Users\\Dev\\project\\.ade\\attachments\\mixed.png");
      forgetDraftAttachmentSource("C:\\Users\\Dev\\project\\.ade\\attachments\\deferred.png");
      (window as unknown as { ade?: unknown }).ade = prevAde;
    }

    // Real post-start transcript messages and unrelated paths always read from the chat's machine.
    expect(cloudLaunchAttachmentOwner("c1", sharedPath, null)).toBeNull();
    expect(cloudLaunchAttachmentOwner("c1", copies[0]!.path, "launch-prompt:c1")).toBeNull();
    expect(cloudLaunchAttachmentOwner("other", sharedPath, "launch-prompt:other")).toBeNull();
  });

  it("keeps undelivered queued messages after the agent started, the failed one as failed-to-send", () => {
    const real = [
      { sessionId: "launch-1", timestamp: "t", event: { type: "user_message" as const, text: "Fix the login redirect" } },
    ];
    const started = optimistic("launch-1", {
      agentStarted: true,
      sessionCreated: true,
      phase: "completed",
      queuedMessages: [
        { id: "q1", text: "Also check the logout", createdAt: "2026-09-22T10:00:02.000Z", deliveryError: "Session is busy." },
        { id: "q2", text: "And the signup", createdAt: "2026-09-22T10:00:03.000Z" },
      ],
    });
    const queued = buildChatLaunchThreadEvents(started, real)
      .filter((envelope) => envelope.event.type === "user_message" && envelope.event.messageId?.startsWith("launch-queued:"))
      .map((envelope) => envelope.event);
    expect(queued).toEqual([
      expect.objectContaining({ text: "Also check the logout", deliveryState: "failed", metadata: { launchDeliveryError: "Session is busy." } }),
      expect.objectContaining({ text: "And the signup", deliveryState: "queued" }),
    ]);

    // Mid-delivery with nothing failed: the real rows are about to land, so no stand-ins.
    const delivering = { ...started, queuedMessages: [{ id: "q3", text: "One more", createdAt: "2026-09-22T10:00:04.000Z" }] };
    expect(buildChatLaunchThreadEvents(delivering, real).some((envelope) => (
      envelope.event.type === "user_message" && envelope.event.messageId === "launch-queued:q3"
    ))).toBe(false);
  });

  it("re-renders a pane when a queued message's delivery fails", () => {
    applyChatLaunchSnapshot(BINDING_A, optimistic("launch-1", {
      sequence: 1,
      agentStarted: true,
      queuedMessages: [{ id: "q1", text: "x", createdAt: "2026-09-22T10:00:02.000Z" }],
    }));
    const { result } = renderHook(() => useChatLaunchForPane("launch-1"));
    const before = result.current;
    act(() => {
      applyChatLaunchSnapshot(BINDING_A, optimistic("launch-1", {
        sequence: 2,
        agentStarted: true,
        queuedMessages: [{ id: "q1", text: "x", createdAt: "2026-09-22T10:00:02.000Z", deliveryError: "boom" }],
      }));
    });
    expect(result.current).not.toBe(before);
    expect(result.current?.queuedMessages[0]?.deliveryError).toBe("boom");
  });
});

describe("chat launch render isolation", () => {
  function checkoutAt(launchId: string, percent: number, sequence: number): ChatLaunchSnapshot {
    const stages: ChatLaunchStage[] = [
      { id: "fetch", status: "done", startedAt: "2026-09-22T10:00:00.000Z", endedAt: "2026-09-22T10:00:00.300Z", percent: null, detail: "origin/main at 524a0ac", error: null },
      { id: "checkout", status: "running", startedAt: "2026-09-22T10:00:00.300Z", endedAt: null, percent, detail: null, error: null },
      { id: "agent", status: "pending", startedAt: null, endedAt: null, percent: null, detail: null, error: null },
    ];
    // Fresh objects every time, as a snapshot that crossed IPC would be.
    return optimistic(launchId, { sequence, stages: JSON.parse(JSON.stringify(stages)) });
  }

  it("keeps unchanged stage objects across snapshots so memoized rows skip", () => {
    applyChatLaunchSnapshot(BINDING_A, checkoutAt("launch-1", 10, 1));
    const before = getChatLaunchEntry("launch-1")!.snapshot;
    applyChatLaunchSnapshot(BINDING_A, checkoutAt("launch-1", 11, 2));
    const after = getChatLaunchEntry("launch-1")!.snapshot;
    expect(after).not.toBe(before);
    expect(after.stages).not.toBe(before.stages);
    expect(after.stages[0]).toBe(before.stages[0]);
    expect(after.stages[1]).not.toBe(before.stages[1]);
    expect(after.stages[1]?.percent).toBe(11);
    expect(after.stages[2]).toBe(before.stages[2]);

    // A snapshot whose stages did not move keeps the stage array itself.
    applyChatLaunchSnapshot(BINDING_A, { ...checkoutAt("launch-1", 11, 3), laneName: "Renamed" });
    expect(getChatLaunchEntry("launch-1")!.snapshot.stages).toBe(after.stages);
  });

  it("does not re-render the Work roster, the sidebar row or the chat pane on a checkout tick", () => {
    applyChatLaunchSnapshot(BINDING_A, checkoutAt("launch-1", 10, 1));
    applyChatLaunchSnapshot(BINDING_A, checkoutAt("launch-2", 50, 1));
    const renders = { roster: 0, row: 0, pane: 0, status: 0 };
    const roster = renderHook(() => { renders.roster += 1; return useChatLaunchRowSources(); });
    const row = renderHook(() => { renders.row += 1; return useChatLaunchRowState("launch-2"); });
    const pane = renderHook(() => { renders.pane += 1; return useChatLaunchForPane("launch-2"); });
    const status = renderHook(() => { renders.status += 1; return useChatLaunchStatusLine("launch-2"); });
    const first = { roster: roster.result.current, row: row.result.current, pane: pane.result.current };
    const baseline = { ...renders };

    act(() => {
      for (let i = 2; i <= 9; i += 1) applyChatLaunchSnapshot(BINDING_A, checkoutAt("launch-1", 10 + i, i));
      for (let i = 2; i <= 9; i += 1) applyChatLaunchSnapshot(BINDING_A, checkoutAt("launch-2", 50 + i, i));
    });

    expect(roster.result.current).toBe(first.roster);
    expect(row.result.current).toBe(first.row);
    expect(pane.result.current).toBe(first.pane);
    expect(renders.roster).toBe(baseline.roster);
    expect(renders.row).toBe(baseline.row);
    expect(renders.pane).toBe(baseline.pane);
    // Only the status text follows the ticks of its own launch.
    expect(status.result.current).toBe("Checking out files · 59%");
    expect(renders.status).toBeGreaterThan(baseline.status);
    expect(renders.status).toBeLessThanOrEqual(baseline.status + 8);
  });

  it("coalesces a burst of launch events into one store write per launch", () => {
    vi.useFakeTimers();
    try {
      const applied: string[] = [];
      const coalescer = createChatLaunchEventCoalescer((_binding, event) => {
        applied.push(event.type === "launch-updated" ? `${event.launch.launchId}@${event.launch.sequence}` : `-${event.launchId}`);
      }, 50);
      coalescer.push(BINDING_A, { type: "launch-updated", launch: checkoutAt("a", 10, 1) });
      coalescer.push(BINDING_A, { type: "launch-updated", launch: checkoutAt("a", 20, 3) });
      coalescer.push(BINDING_A, { type: "launch-updated", launch: checkoutAt("a", 15, 2) });
      coalescer.push(BINDING_A, { type: "launch-updated", launch: checkoutAt("b", 10, 1) });
      coalescer.push(BINDING_A, { type: "launch-removed", launchId: "b" });
      expect(applied).toEqual([]);
      vi.advanceTimersByTime(60);
      expect(applied).toEqual(["a@3", "-b"]);
      coalescer.dispose();
    } finally {
      vi.useRealTimers();
    }
  });
});

describe("hydrateChatLaunchFromHost", () => {
  afterEach(() => {
    delete (window as unknown as { ade?: unknown }).ade;
  });

  it("fetches a failed launch from the chat's machine and installs it as host-seen", async () => {
    const failed = optimistic("launch-remote", {
      phase: "failed",
      error: "Claude Code is detected, but ADE chat could not authenticate it.",
      stages: [
        { id: "fetch", status: "done", startedAt: null, endedAt: null, percent: null, detail: null, error: null },
        { id: "checkout", status: "done", startedAt: null, endedAt: null, percent: null, detail: null, error: null },
        { id: "agent", status: "failed", startedAt: null, endedAt: null, percent: null, detail: null, error: "not signed in" },
      ],
    });
    const get = vi.fn(async () => failed);
    (window as unknown as { ade: unknown }).ade = { chatLaunch: { get } };

    await act(async () => {
      hydrateChatLaunchFromHost("launch-remote", BINDING_B);
    });

    expect(get).toHaveBeenCalledWith({ launchId: "launch-remote" }, BINDING_B);
    const entry = getChatLaunchEntry("launch-remote");
    // Host-seen and bound to the machine that answered, so Retry targets it
    // and the live card replaces the transcript payload.
    expect(entry?.hostSeen).toBe(true);
    expect(entry?.binding).toEqual(BINDING_B);
    expect(entry?.snapshot.phase).toBe("failed");
  });

  it("asks an unknown launch once, then waits out the cooldown instead of polling", async () => {
    const get = vi.fn(async () => null);
    (window as unknown as { ade: unknown }).ade = { chatLaunch: { get } };

    await act(async () => {
      hydrateChatLaunchFromHost("launch-missing", BINDING_B);
    });
    await act(async () => {
      hydrateChatLaunchFromHost("launch-missing", BINDING_B);
    });

    expect(get).toHaveBeenCalledTimes(1);
    expect(getChatLaunchEntry("launch-missing")).toBeNull();
  });

  it("does not re-read a launch the store already holds", async () => {
    applyChatLaunchSnapshot(BINDING_A, optimistic("launch-known", { phase: "failed", sequence: 1 }));
    const get = vi.fn(async () => null);
    (window as unknown as { ade: unknown }).ade = { chatLaunch: { get } };

    await act(async () => {
      hydrateChatLaunchFromHost("launch-known", BINDING_A);
    });

    expect(get).not.toHaveBeenCalled();
    expect(getChatLaunchEntry("launch-known")?.binding).toEqual(BINDING_A);
  });
});

describe("launchBackgroundSetup", () => {
  it("reports running background setup after Start now even when template steps lack phase=background", () => {
    const startedEarly = optimistic("launch-start-now", {
      phase: "running",
      agentStarted: true,
      sessionCreated: true,
      templateName: "Web app",
      stages: [
        { id: "checkout", status: "done", startedAt: null, endedAt: null, percent: null, detail: null, error: null },
        {
          id: "environment",
          status: "running",
          startedAt: "2026-09-22T10:00:00.000Z",
          endedAt: null,
          percent: null,
          detail: "Web app",
          error: null,
          steps: [
            { id: "deps", kind: "dependencies", label: "Install dependencies", status: "running", startedAt: "2026-09-22T10:00:01.000Z" },
            { id: "build", kind: "setup-script", label: "Warm cache", status: "pending" },
          ],
        },
        { id: "agent", status: "done", startedAt: "2026-09-22T10:00:02.000Z", endedAt: "2026-09-22T10:00:03.000Z", percent: null, detail: null, error: null },
      ],
    });
    expect(launchBackgroundSetup(startedEarly)).toEqual({
      launchId: "launch-start-now",
      laneId: "lane-launch-start-now",
      state: "running",
      done: 0,
      total: 2,
      currentLabel: "Install dependencies",
      since: "2026-09-22T10:00:01.000Z",
      failedLabel: null,
      error: null,
    });
  });
});

describe("useChatLaunchPaneLifecycle", () => {
  it("re-seeds composer model and settings when switching away and back to an active launch, even after sessionCreated", () => {
    const launch = optimistic("launch-reseed", {
      modelId: "anthropic/claude-opus-5-5",
      sessionCreated: false,
      agentStarted: false,
    });
    const seedComposer = vi.fn(() => true);
    const setModelId = vi.fn();
    const refreshSessions = vi.fn(async () => undefined);
    const optimisticSessionIdsRef = { current: new Set<string>() };
    const knownSessionIdsRef = { current: new Set<string>() };

    const initialProps: { chatLaunch: ChatLaunchSnapshot | null; launchAwaitingSession: boolean; hasSelectedSession: boolean } = {
      chatLaunch: launch,
      launchAwaitingSession: true,
      hasSelectedSession: false,
    };
    const { rerender } = renderHook(
      (props: { chatLaunch: ChatLaunchSnapshot | null; launchAwaitingSession: boolean; hasSelectedSession: boolean }) =>
        useChatLaunchPaneLifecycle({
          ...props,
          refreshSessions,
          setModelId,
          seedComposer,
          optimisticSessionIdsRef,
          knownSessionIdsRef,
        }),
      { initialProps },
    );
    expect(seedComposer).toHaveBeenCalledTimes(1);

    // User switches away to another chat (no chatLaunch) and then switches back
    // after `sessionCreated` flipped true while the remote summary is still hydrating.
    rerender({ chatLaunch: null, launchAwaitingSession: false, hasSelectedSession: true });
    rerender({
      chatLaunch: { ...launch, sessionCreated: true, agentStarted: true },
      launchAwaitingSession: false,
      hasSelectedSession: false,
    });
    expect(seedComposer).toHaveBeenCalledTimes(2);
    expect(setModelId).not.toHaveBeenCalled();
  });
});
