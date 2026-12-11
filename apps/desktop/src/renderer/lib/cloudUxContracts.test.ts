import { describe, expect, it, vi } from "vitest";
import type { CloudMachine } from "../../shared/adeCloud";
import type { RemoteRuntimeConnectionStatus } from "../../shared/types/remoteRuntime";
import { describeAppleError } from "../components/apple/appleErrors";
import { shouldGateCloudTool } from "../components/terminals/cloudToolGate";
import type { AdeCloudLaneComputer } from "../state/adeCloudLaneIndex";
import { selectUnpairedRunningCloudLaneKeys } from "../state/crossMachineLanes";
import { connectOnlineUnconnectedMachinesForTarget } from "./otherMachineNavigation";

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

    expect(result).toEqual({ kind: "connected", machineKeys: ["mk-online"] });
    expect(connectMachine).toHaveBeenCalledTimes(1);
    expect(connectMachine).toHaveBeenCalledWith("mk-online", { background: true });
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
    expect(result).toEqual({ kind: "saved-copy", sessionId: "sess-asleep", laneId: "lane-9" });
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
    expect(result).toEqual({ kind: "none" });
  });
});
