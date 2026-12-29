import { describe, expect, it, vi } from "vitest";
import type { CloudMachine } from "../../shared/adeCloud";
import type { RemoteRuntimeConnectionStatus } from "../../shared/types/remoteRuntime";
import { describeAppleError, makeAppleWakeRefusalError } from "../components/apple/appleErrors";
import { retryRoutedNotCloud } from "../components/chat/sponsored/sponsoredTurn";
import { resolveCloudTurnCutShort } from "../components/chat/chatTurnState";
import { inlineCodeWorkspacePath, looksLikeWorkspacePath } from "../components/chat/chatWorkspacePaths";
import { shouldGateCloudTool } from "../components/terminals/cloudToolGate";
import type { AdeCloudLaneComputer } from "../state/adeCloudLaneIndex";
import { selectUnpairedRunningCloudLaneKeys } from "../state/crossMachineLanes";
import { connectOnlineUnconnectedMachinesForTarget, findOnOtherMachines, type OtherMachines } from "./otherMachineNavigation";
import { readCloudKeys } from "./readCloudKeys";

it("uses only the selected Cloud key's eligibility and revision for draft billing", async () => {
  const personal = { provider: "antigravity-gemini", availableOnCloud: true, useForCloudChats: true, keyVersion: "a".repeat(32) };
  const claude = "bbbbbbbb-bbbb-bbbb-bbbb-bbbbbbbbbbbb";
  const antigravity = "vault:" + "c".repeat(64);
  const eligible = { saved: true, eligibleForExplicitUse: true, eligibleForAutomaticUse: true, useForCloudChats: true };
  const legacy = async () => ({ saved: [{ id: "codex", saved: true }] });
  const apiCredentials = { listAccount: async () => [personal] };
  const providerKeys = async () => [
    { id: "codex", saved: false, eligibleForExplicitUse: false, useForCloudChats: false },
    { id: "antigravity", ...eligible, keyVersion: antigravity, useForCloudChats: false, eligibleForAutomaticUse: false },
    { id: "claude", ...eligible, keyVersion: claude },
  ];
  try {
    vi.stubGlobal("window", { ade: { apiCredentials, cloud: { cloudSignInStatus: legacy, providerKeys } } });
    expect(await readCloudKeys()).toEqual({
      codex: "absent", antigravity: "manual", claude: "saved", versions: { claude, antigravity },
    });
    vi.stubGlobal("window", { ade: {
      apiCredentials: { listAccount: async () => [{ provider: "anthropic", availableOnCloud: false, settingsIssue: "unreadable" }] },
      cloud: { providerKeys: async () => [{ id: "codex", ...eligible }, { id: "antigravity", ...eligible, keyVersion: "malformed" }] },
    } });
    expect(await readCloudKeys()).toEqual({ codex: "unknown", antigravity: "unknown", claude: "unknown", versions: {} });
    vi.stubGlobal("window", { ade: { cloud: { cloudSignInStatus: legacy } } });
    expect(await readCloudKeys()).toEqual({
      codex: "unknown", antigravity: "unknown", claude: "unknown", versions: {},
    });
  } finally {
    vi.unstubAllGlobals();
  }
});

describe("Bug B4: sleeping cloud simulator gating and backoff error routing", () => {
  const linuxCloudBox = { instanceId: "box-1", os: "linux", state: "stopped" } as unknown as CloudMachine;

  it("gates ios on a sleeping Linux cloud box unless explicitly routed to a peer Mac", () => {
    expect(shouldGateCloudTool("ios", linuxCloudBox, false)).toBe(true);
    expect(shouldGateCloudTool("ios", linuxCloudBox, null)).toBe(true);
    expect(shouldGateCloudTool("ios", linuxCloudBox, true)).toBe(false);
  });

  it("classifies sleeping-computer and remote connect backoff errors as calm notices", () => {
    const asleepErr = Object.assign(
      new Error("Remote DAEX service connection failed recently (the computer is asleep). Retrying in 274s."),
      { code: "REMOTE_CONNECT_BACKOFF" },
    );
    const described = describeAppleError(asleepErr);
    expect(described.notice).toBe(true);
    expect(described.action).toBe("wake");
    expect(described.sentence).toMatch(/asleep/i);

    const genericBackoff = Object.assign(
      new Error("Remote DAEX service connection failed recently (unreachable). Retrying in 45s."),
      { code: "REMOTE_CONNECT_BACKOFF" },
    );
    const describedBackoff = describeAppleError(genericBackoff);
    expect(describedBackoff.notice).toBe(true);
    expect(describedBackoff.action).toBe("reconnect");

    // M13: Structured cloud wake refusal surfaces its exact server sentence.
    const refusal = describeAppleError(makeAppleWakeRefusalError("You have used all your cloud hours this month."));
    expect(refusal.sentence).toBe("You have used all your cloud hours this month.");
  });
});

describe("Bug B5: auto-attach only already-running unpaired cloud lane computers", () => {
  const makeComputer = (overrides: Partial<AdeCloudLaneComputer>): AdeCloudLaneComputer => ({
    instanceId: "inst-1",
    laneId: "lane-1",
    laneName: "feat-cloud",
    projectOrigin: "github.com/org/repo",
    machineKey: "mk-running",
    state: "running",
    ...overrides,
  });

  it("selects running unpaired matching cloud lanes and NEVER selects sleeping, stopped, or starting boxes", () => {
    const computers: AdeCloudLaneComputer[] = [
      makeComputer({ instanceId: "i1", machineKey: "mk-running", state: "running" }),
      makeComputer({ instanceId: "i2", machineKey: "mk-stopped", state: "stopped" }),
      makeComputer({ instanceId: "i3", machineKey: "mk-starting", state: "starting" }),
      makeComputer({ instanceId: "i4", machineKey: "mk-paired", state: "running" }),
      makeComputer({ instanceId: "i5", machineKey: "mk-other-repo", projectOrigin: "github.com/org/other", state: "running" }),
    ];
    const connections = [
      {
        state: "connected",
        target: { id: "t-paired", pairedMachine: { machineKey: "mk-paired" } },
      },
    ] as unknown as RemoteRuntimeConnectionStatus[];

    const selected = selectUnpairedRunningCloudLaneKeys({
      computers,
      connections,
      projectKey: "github.com/org/repo",
      isForgotten: () => false,
      matchesRepo: (a, b) => a === b,
    });

    expect(selected).toEqual(["mk-running"]);
  });
});

describe("Bug B6: deeplink auto-connect for online-but-unconnected cloud machines", () => {
  it("background-connects an online-but-unconnected cloud machine targeting the session", async () => {
    const connectMachine = vi.fn().mockResolvedValue({ ok: true, address: { kind: "remote", machineKey: "mk-online", targetId: "t-1", name: "Cloud" } });

    const result = await connectOnlineUnconnectedMachinesForTarget(
      { sessionId: "sess-1", accountMachineKey: "mk-online" },
      {
        getConnectionSnapshot: async () => ({ connections: [] } as never),
        listCloudMachines: async () => ({
          state: "ok",
          machines: [{ instanceId: "i1", machineKey: "mk-online", state: "running" }],
        } as never),
        listAccountMachines: async () => ({ state: "ok", machines: [] } as never),
        listSavedChats: async () => ({ chats: [] } as never),
        connectMachine,
      },
    );

    expect(result).toEqual({ kind: "connected", machineKeys: ["mk-online"], targetIds: ["t-1"] });
    expect(connectMachine).toHaveBeenCalledTimes(1);
    expect(connectMachine).toHaveBeenCalledWith("mk-online", { background: true });
  });

  it("treats explicit accountMachineKey as authoritative (M8), paginates saved chats & recovers after failed live connect (M9), and respects lane replacement selection (M10)", async () => {
    // M8: Explicit owner + another running box sharing laneId -> ONLY explicit owner is dialed.
    const connectExplicit = vi.fn().mockResolvedValue({
      ok: true,
      address: { kind: "remote", machineKey: "mk-owner", targetId: "t-owner", name: "Owner" },
    });
    const rExplicit = await connectOnlineUnconnectedMachinesForTarget(
      { laneId: "shared-lane", accountMachineKey: "mk-owner", repoOrigin: "github.com/org/repo" },
      {
        getConnectionSnapshot: async () => ({ connections: [] } as never),
        listCloudMachines: async () => ({
          state: "ok",
          machines: [
            { instanceId: "i1", machineKey: "mk-owner", state: "running", lane: { laneId: "shared-lane", laneName: "l", projectOrigin: "github.com/org/repo" } },
            { instanceId: "i2", machineKey: "mk-other", state: "running", lane: { laneId: "shared-lane", laneName: "l", projectOrigin: "github.com/org/other" } },
          ],
        } as never),
        listAccountMachines: async () => ({ state: "ok", machines: [] } as never),
        listSavedChats: async () => ({ chats: [], nextCursor: null } as never),
        connectMachine: connectExplicit,
      },
    );
    expect(rExplicit).toEqual({ kind: "connected", machineKeys: ["mk-owner"], targetIds: ["t-owner"] });
    expect(connectExplicit).toHaveBeenCalledTimes(1);

    // M9: Paginated saved-chat lookup reaches past page 10, and recovers saved-copy when live connect fails!
    const connectFailing = vi.fn().mockResolvedValue({ ok: false, reason: "unreachable", machineKey: "mk-flaky", message: "down" });
    let savedPageCall = 0;
    const listSavedPaged = vi.fn(async () => {
      savedPageCall += 1;
      if (savedPageCall < 11) {
        return { chats: [{ chatId: `other-${savedPageCall}`, machineKey: "mk-flaky", laneId: "l1" }], nextCursor: `page-${savedPageCall + 1}` };
      }
      return { chats: [{ chatId: "sess-page11", machineKey: "mk-flaky", laneId: "l2" }], nextCursor: null };
    });
    const rFallback = await connectOnlineUnconnectedMachinesForTarget(
      { sessionId: "sess-page11", accountMachineKey: "mk-flaky" },
      {
        getConnectionSnapshot: async () => ({ connections: [] } as never),
        listCloudMachines: async () => ({
          state: "ok",
          machines: [{ instanceId: "i3", machineKey: "mk-flaky", state: "running" }],
        } as never),
        listAccountMachines: async () => ({ state: "ok", machines: [] } as never),
        listSavedChats: listSavedPaged as never,
        connectMachine: connectFailing,
      },
    );
    expect(connectFailing).toHaveBeenCalledTimes(1);
    expect(listSavedPaged).toHaveBeenCalledTimes(11);
    expect(rFallback).toMatchObject({ kind: "saved-copy", sessionId: "sess-page11", laneId: "l2" });
    expect(rFallback.kind === "saved-copy" ? rFallback.savedRow?.chatId : null).toBe("sess-page11");

    // M10: Cold discovery uses `laneComputersOf` so an in-progress replacement box does not hijack the active lane.
    const connectMove = vi.fn().mockResolvedValue({
      ok: true,
      address: { kind: "remote", machineKey: "mk-old", targetId: "t-old", name: "Old" },
    });
    const rMove = await connectOnlineUnconnectedMachinesForTarget(
      { laneId: "moving-lane", repoOrigin: "github.com/org/repo" },
      {
        getConnectionSnapshot: async () => ({ connections: [] } as never),
        listCloudMachines: async () => ({
          state: "ok",
          machines: [
            { instanceId: "old-box", machineKey: "mk-old", state: "running", lane: { laneId: "moving-lane", laneName: "m", projectOrigin: "github.com/org/repo" } },
            { instanceId: "new-box", machineKey: "mk-new", state: "running", replacesInstanceId: "old-box", lane: { laneId: "moving-lane", laneName: "m", projectOrigin: "github.com/org/repo" } },
          ],
        } as never),
        listAccountMachines: async () => ({ state: "ok", machines: [] } as never),
        listSavedChats: async () => ({ chats: [], nextCursor: null } as never),
        connectMachine: connectMove,
        matchesRepo: (a, b) => a === b,
      },
    );
    expect(rMove).toEqual({ kind: "connected", machineKeys: ["mk-old"], targetIds: ["t-old"] });
    expect(connectMove).toHaveBeenCalledTimes(1);
  });

  it("never wakes a sleeping cloud machine and falls back to saved-copy when a saved chat matches", async () => {
    const connectMachine = vi.fn();

    const result = await connectOnlineUnconnectedMachinesForTarget(
      { sessionId: "sess-asleep", repoOrigin: "github.com/org/repo" },
      {
        getConnectionSnapshot: async () => ({ connections: [] } as never),
        listCloudMachines: async () => ({
          state: "ok",
          machines: [{ instanceId: "i2", machineKey: "mk-asleep", state: "stopped" }],
        } as never),
        listAccountMachines: async () => ({ state: "ok", machines: [] } as never),
        listSavedChats: async () => ({
          chats: [{ chatId: "sess-asleep", machineKey: "mk-asleep", laneId: "lane-9" }],
        } as never),
        connectMachine,
      },
    );

    expect(connectMachine).not.toHaveBeenCalled();
    expect(result).toMatchObject({ kind: "saved-copy", sessionId: "sess-asleep", laneId: "lane-9" });
    expect(result.kind === "saved-copy" ? result.savedRow?.chatId : null).toBe("sess-asleep");
  });

  it("checks saved-copy for a sleeping cloud machine even when accountMachineKey is explicit", async () => {
    const connectMachine = vi.fn();
    const listSavedChats = vi.fn().mockResolvedValue({
      chats: [{ chatId: "sess-explicit-asleep", machineKey: "mk-asleep", laneId: "lane-11" }],
    });

    const result = await connectOnlineUnconnectedMachinesForTarget(
      { sessionId: "sess-explicit-asleep", accountMachineKey: "mk-asleep" },
      {
        getConnectionSnapshot: async () => ({ connections: [] } as never),
        listCloudMachines: async () => ({
          state: "ok",
          machines: [{ instanceId: "i2", machineKey: "mk-asleep", state: "stopped" }],
        } as never),
        listAccountMachines: async () => ({ state: "ok", machines: [] } as never),
        listSavedChats,
        connectMachine,
      },
    );

    expect(connectMachine).not.toHaveBeenCalled();
    expect(listSavedChats).toHaveBeenCalledWith({ machineKey: "mk-asleep", limit: 500 });
    expect(result).toMatchObject({ kind: "saved-copy", sessionId: "sess-explicit-asleep", laneId: "lane-11" });
    expect(result.kind === "saved-copy" ? result.savedRow?.chatId : null).toBe("sess-explicit-asleep");
  });

  it("skips connect when the target machine is already connected", async () => {
    const connectMachine = vi.fn();

    const result = await connectOnlineUnconnectedMachinesForTarget(
      { sessionId: "sess-2", accountMachineKey: "mk-already" },
      {
        getConnectionSnapshot: async () => ({
          connections: [{ state: "connected", target: { id: "t-already", pairedMachine: { machineKey: "mk-already" } } }],
        } as never),
        listCloudMachines: async () => ({ state: "ok", machines: [] } as never),
        listAccountMachines: async () => ({ state: "ok", machines: [] } as never),
        listSavedChats: async () => ({ chats: [] } as never),
        connectMachine,
      },
    );

    expect(connectMachine).not.toHaveBeenCalled();
    // M8: When explicit owner is already connected under a distinct targetId, surface that
    // targetId so the caller checks that exact live connection before saved-copy fallback.
    expect(result).toEqual({ kind: "connected", machineKeys: ["mk-already"], targetIds: ["t-already"] });
  });
});

describe("Bug B10: chat link routing accepts ~/ harness artifacts while rejecting other ~/ paths", () => {
  it("lets allowlisted ~/ harness artifact paths through looksLikeWorkspacePath and inlineCodeWorkspacePath", () => {
    expect(looksLikeWorkspacePath("~/.claude/plans/plan.md")).toBe(true);
    expect(inlineCodeWorkspacePath("~/.claude/plans/plan.md")?.path).toBe("~/.claude/plans/plan.md");
    expect(inlineCodeWorkspacePath("~/.gemini/antigravity-cli/brain/conv-1/plan.md")?.path).toBe(
      "~/.gemini/antigravity-cli/brain/conv-1/plan.md",
    );

    // Other ~/ paths stay rejected.
    expect(looksLikeWorkspacePath("~/.ssh/id_rsa")).toBe(false);
    expect(inlineCodeWorkspacePath("~/.ssh/id_rsa")).toBeNull();
    expect(inlineCodeWorkspacePath("~/.gemini/antigravity-cli/brain/conv-1/.system_generated/a.md")).toBeNull();
  });
});

describe("Cloud open UX: cut-short suppression while awaiting live history & 0 ms allowedMachineIds miss", () => {
  it("suppresses false 'stopped' cut-short banner while awake cloud chat awaits live history, while keeping 'slept' immediate", () => {
    const base = {
      hasSession: true,
      renderedMatchesSelected: true,
      subagentView: false,
      turnActive: false,
      usageLimitLive: false,
      cloudBackgroundWorking: false,
      sendStarting: false,
      launchStartingFirstTurn: false,
      cloudWaking: false,
      cloudQueueWait: false,
      awaitingInput: false,
      closingInput: false,
      computerGone: false,
      chatCold: false,
      detachedFromTail: false,
      cloudConversationPending: false,
      sending: false,
      optimisticOutgoing: false,
      isCloudChat: true,
      events: [
        { sessionId: "c1", timestamp: "2026-12-23T00:00:00.000Z", event: { type: "user_message" as const, text: "hi", turnId: "t1" } },
        { sessionId: "c1", timestamp: "2026-12-23T00:00:01.000Z", event: { type: "reasoning" as const, text: "thinking...", turnId: "t1" } },
      ],
    };

    // Awake + stale cache ahead of live openBundle -> suppress false "stopped".
    expect(resolveCloudTurnCutShort({ ...base, computerResting: false, awaitingLiveHistory: true })).toBeNull();
    // Once live history settles and confirms an interrupted turn -> show "stopped".
    expect(resolveCloudTurnCutShort({ ...base, computerResting: false, awaitingLiveHistory: false })).toBe("stopped");
    // Resting cloud computer -> show "slept" immediately even without live history.
    expect(resolveCloudTurnCutShort({ ...base, computerResting: true, awaitingLiveHistory: true })).toBe("slept");
  });

  it("returns null immediately from findOnOtherMachines when allowedMachineIds is not among online connections", async () => {
    const prevWindow = (globalThis as { window?: unknown }).window;
    (globalThis as { window?: unknown }).window = {
      ade: {
        remoteRuntime: {
          getConnectionSnapshot: vi.fn(async () => ({
            connections: [
              { state: "connected", target: { id: "t-unrelated", pairedMachine: { machineKey: "mk-unrelated" } } },
            ],
          })),
        },
      },
    };
    try {
      const other: OtherMachines = {
        machineIdForLane: () => null,
        hasSession: () => false,
        hasLiveSession: () => false,
        isActiveMachine: () => false,
      };
      const onWaitChange = vi.fn();
      const hit = await findOnOtherMachines(
        () => other,
        () => null,
        onWaitChange,
        { allowedMachineIds: ["mk-cloud-target"] },
      );
      expect(hit).toBeNull();
      // Never enters the 3 s wait because the explicit target machine is not online yet.
      expect(onWaitChange).not.toHaveBeenCalled();
    } finally {
      (globalThis as { window?: unknown }).window = prevWindow;
    }
  });
});

it("bounds routed not_cloud retries for a CLI with no chat events", () => {
  const turn = { turnId: "turn", submittedAt: 1000, active: true, origin: "cloud" as const };
  expect(retryRoutedNotCloud(3, [], null, 2000)).toBe(true);
  expect(retryRoutedNotCloud(4, [], null, 2000)).toBe(false);
  expect(retryRoutedNotCloud(4, [], turn, 2000)).toBe(true);
  expect(retryRoutedNotCloud(4, [], { ...turn, endedAt: 1500 }, 2000)).toBe(false);
  expect(retryRoutedNotCloud(4, [], turn, 1000 + 15 * 60_000)).toBe(false);
  expect(retryRoutedNotCloud(4, [], undefined, 2000)).toBe(true);
});
