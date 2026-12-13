import { afterEach, describe, expect, it } from "vitest";
import { createAppleRemoteCommandHandlers, type AppleDeviceRemoteService } from "./appleRemoteCommands";
import { getSharedExpoMetroTunnelHost } from "./expoMetroTunnelHost";

describe("apple.sendPreviewToPhone", () => {
  afterEach(() => {
    const host = getSharedExpoMetroTunnelHost();
    host.dispose();
    host.attachRelayEndpoint(null);
  });

  it("is a controller's never-queued request that an agent's device claim cannot block, and no status carries the link", async () => {
    const host = getSharedExpoMetroTunnelHost();
    host.attachRelayEndpoint(() => ({ relayHttpUrl: "https://relay.example.test", machineKey: "a".repeat(32) }));
    const requests: unknown[] = [];
    const service = {
      getStatus: async () => ({ supported: false }),
      // An agent chat holds the lane's device.
      getControlOwner: () => "agent-chat",
      getClaimedDevice: () => null,
      // A Windows host's Metro, started for the lane with no phone link.
      expoPreviewStatus: async () => ({ servers: [{ projectDir: "C:\\work\\daily-planner", startedAt: "2026-12-12T10:00:00.000Z", pid: 4242, port: 8081 }] }),
      expoSendToPhone: async (args: { laneId: string; previewId: string | null }) => {
        requests.push(args);
        host.openTunnel({ laneId: args.laneId, port: 8081, metroPid: 4242 });
        return { ready: true, reason: null, message: null, projectName: "daily-planner", sdkMajor: 54, compatibleWithAppStoreExpoGo: true };
      },
    } as unknown as AppleDeviceRemoteService;
    const entries = createAppleRemoteCommandHandlers({ service, streamRelay: null });
    const entry = (action: string) => entries.find((candidate) => candidate.action === action)!;

    expect(entry("apple.sendPreviewToPhone").policy).toEqual({ viewerAllowed: false, controllerAllowed: true, queueable: false });
    expect(entry("apple.previewLink").policy.viewerAllowed).toBe(false);

    const before = (await entry("apple.status").handler({ laneId: "lane-w" })) as { expoPreview: unknown };
    expect(before.expoPreview).toEqual({
      active: false,
      running: true,
      previewId: "4242-8081",
      sdkMajor: null,
      projectName: "daily-planner",
      compatibleWithAppStoreExpoGo: null,
      mismatchReason: null,
    });

    const sent = await entry("apple.sendPreviewToPhone").handler({ laneId: "lane-w", previewId: "4242-8081", chatSessionId: null });
    expect(requests).toEqual([{ laneId: "lane-w", previewId: "4242-8081" }]);

    const links = (await entry("apple.previewLink").handler({ laneId: "lane-w" })) as { expUrl: string };
    expect(links.expUrl).toMatch(/^exps:\/\/relay\.example\.test\/e\//);
    const after = (await entry("apple.status").handler({ laneId: "lane-w" })) as { expoPreview: { active: boolean; running: boolean } };
    expect(after.expoPreview).toMatchObject({ active: true, running: true });
    const token = links.expUrl.split("/").pop()!;
    expect(JSON.stringify([sent, before, after])).not.toContain(token);
  });
});
