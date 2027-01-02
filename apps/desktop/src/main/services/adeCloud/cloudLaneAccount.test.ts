import { describe, expect, it, vi } from "vitest";
import * as sentry from "../../../shared/sentry/capture";
import { CloudProviderError } from "./cloudProvider";
import { createCloudLaneAccount } from "./cloudLaneAccount";
import { CLOUD_MACHINE_KEY_METADATA } from "./cloudMachines";
import type { CloudInstance, CloudProvider } from "./cloudProvider";

function makeInstance(overrides: Partial<CloudInstance> = {}): CloudInstance {
  return {
    id: "box-1",
    name: "box-1",
    status: "running",
    type: "default",
    shape: "4x8",
    region: "us-east",
    createdAt: "2026-12-22T00:00:00.000Z",
    metadata: { [CLOUD_MACHINE_KEY_METADATA]: "mk-box-1" },
    ...overrides,
  } as CloudInstance;
}

it("reports a failed work check once while preserving missing and transient answers", async () => {
  const active = vi.spyOn(sentry, "isSentryActive").mockReturnValue(true);
  const capture = vi.spyOn(sentry, "captureProblem").mockImplementation(() => {});
  const getInstance = vi.fn().mockRejectedValue(new CloudProviderError("private-message", "private-code", 500));
  const account = createCloudLaneAccount({
    machines: { run: vi.fn(), runPushWork: vi.fn() } as never,
    client: async () => ({ getInstance } as unknown as CloudProvider),
    forgetMachineConnections: vi.fn(), changed: vi.fn(), logger: {},
  });
  const check = () => account.workState({ instanceId: "private-instance" });
  try {
    for (const status of [0, 401, 404, 429, 503]) {
      getInstance.mockRejectedValueOnce(new CloudProviderError("private-message", "private-code", status));
      expect((await check()).unpushed).toBeNull();
    }
    expect(capture).not.toHaveBeenCalled();
    expect((await check()).unpushed).toBeNull();
    await check();
    expect(capture).toHaveBeenCalledTimes(1);
    expect(capture.mock.calls[0]?.[1]?.tags).toMatchObject({
      stage: "cloud_lane", failure_kind: "read_instance", reason: "http_500", outcome: "unknown",
    });
    expect(JSON.stringify(capture.mock.calls)).not.toContain("private-");
  } finally {
    active.mockRestore();
    capture.mockRestore();
  }
});

describe("createCloudLaneAccount.agentWork", () => {
  it("prefers live paired readLiveAgentWork over provider exec and caches machineKey across polls", async () => {
    const getInstance = vi.fn(async () => makeInstance());
    const exec = vi.fn(async () => ({ exitCode: 0, stdout: JSON.stringify({ busy: true, reasons: ["chat"] }), stderr: "" }));
    const readLiveAgentWork = vi.fn<[string], Promise<"idle" | "busy" | "unknown">>()
      .mockResolvedValueOnce("busy")
      .mockResolvedValueOnce("idle");

    const account = createCloudLaneAccount({
      machines: { run: vi.fn(), runPushWork: vi.fn() } as never,
      client: async () => ({ getInstance, exec } as unknown as CloudProvider),
      readLiveAgentWork,
      forgetMachineConnections: vi.fn(),
      changed: vi.fn(),
      logger: {},
    });

    // First poll with only instanceId discovers machineKey via getInstance, then uses live RPC without exec.
    expect(await account.agentWork("box-1")).toBe("busy");
    expect(getInstance).toHaveBeenCalledTimes(1);
    expect(readLiveAgentWork).toHaveBeenCalledWith("mk-box-1");
    expect(exec).not.toHaveBeenCalled();

    // Second poll hits cached machineKey directly via live RPC with zero getInstance or exec calls.
    expect(await account.agentWork("box-1")).toBe("idle");
    expect(getInstance).toHaveBeenCalledTimes(1);
    expect(readLiveAgentWork).toHaveBeenCalledTimes(2);
    expect(exec).not.toHaveBeenCalled();
  });

  it("falls back to exec when readLiveAgentWork returns unknown and swallows transient getInstance errors", async () => {
    const getInstance = vi.fn<[string], Promise<CloudInstance>>()
      .mockRejectedValueOnce(new Error("503 Service Unavailable"))
      .mockResolvedValueOnce(makeInstance());
    const exec = vi.fn(async () => ({ exitCode: 0, stdout: JSON.stringify({ busy: false, reasons: [] }), stderr: "" }));
    const readLiveAgentWork = vi.fn(async () => "unknown" as const);

    const account = createCloudLaneAccount({
      machines: { run: vi.fn(), runPushWork: vi.fn() } as never,
      client: async () => ({ getInstance, exec } as unknown as CloudProvider),
      readLiveAgentWork,
      forgetMachineConnections: vi.fn(),
      changed: vi.fn(),
      logger: {},
    });

    // Transient getInstance failure returns "unknown" instead of aborting waitForAgent.
    expect(await account.agentWork("box-1", "mk-box-1")).toBe("unknown");

    // When live probe returns "unknown" and getInstance succeeds, exec fallback resolves "idle".
    expect(await account.agentWork("box-1", "mk-box-1")).toBe("idle");
    expect(exec).toHaveBeenCalledTimes(1);
  });

  it("treats resting instances as idle without exec and clears cached machineKey on forgetConnections", async () => {
    const getInstance = vi.fn<[string], Promise<CloudInstance>>()
      .mockResolvedValueOnce(makeInstance({ status: "stopped" }))
      .mockResolvedValueOnce(makeInstance({ metadata: { [CLOUD_MACHINE_KEY_METADATA]: "mk-box-2" } }));
    const exec = vi.fn(async () => ({ exitCode: 0, stdout: JSON.stringify({ busy: false, reasons: [] }), stderr: "" }));
    const readLiveAgentWork = vi.fn(async () => "idle" as const);

    const account = createCloudLaneAccount({
      machines: { run: vi.fn(), runPushWork: vi.fn() } as never,
      client: async () => ({ getInstance, exec } as unknown as CloudProvider),
      readLiveAgentWork,
      forgetMachineConnections: vi.fn(),
      changed: vi.fn(),
      logger: {},
    });

    // Stopped computer is immediately idle without calling live RPC or exec.
    expect(await account.agentWork("box-1")).toBe("idle");
    expect(exec).not.toHaveBeenCalled();

    // Evicting connections drops the cached machineKey so a replacement re-reads it.
    account.forgetConnections("mk-box-1", "box-1");
    expect(await account.agentWork("box-1")).toBe("idle");
    expect(readLiveAgentWork).toHaveBeenCalledWith("mk-box-2");
  });
});
