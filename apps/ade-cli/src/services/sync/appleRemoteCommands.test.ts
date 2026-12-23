import { afterEach, describe, expect, it } from "vitest";
import {
  createAppleStreamRelayForService,
  type AppleStreamOwningService,
} from "../../../../desktop/src/main/services/ios/appleStreamRelayForService";
import { createAppleRemoteCommandHandlers, type AppleDeviceRemoteService } from "./appleRemoteCommands";
import { tryRouteAppleStreamSocket } from "./appleStreamListenerRoute";
import { getSharedExpoMetroTunnelHost } from "./expoMetroTunnelHost";
import { evaluateRemoteCommandPolicy } from "./syncRemoteCommandService";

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

describe("live input on the stream socket", () => {
  const PHONE = "phone";

  /** The real commands and the real relay over a fake device. `device` is what reached it. */
  async function watching() {
    const device: unknown[][] = [];
    const lane = { owner: null as string | null, udid: "lane-device" as string | null };
    const service = {
      getControlOwner: () => lane.owner,
      getClaimedDevice: () => lane.udid,
      getStreamStatus: () => ({ running: false }),
      startStream: async () => ({
        profile: "remote",
        transport: { url: "http://127.0.0.1:52341/stream", token: "helper-token" },
      }),
      stopStream: async () => {},
      supportsLiveInput: () => true,
      sendLiveTouch: (udid: string, input: { p: string }) => { device.push(["touch", udid, input.p]); return true; },
      sendLiveHinge: (udid: string, input: { angle?: number | null }) => { device.push(["hinge", udid, input.angle]); return true; },
      releaseLiveTouch: (udid: string) => { device.push(["lift", udid]); return true; },
    } as unknown as AppleDeviceRemoteService & AppleStreamOwningService;
    const relay = createAppleStreamRelayForService({
      service,
      remoteBitrateKbpsCap: () => 8_000,
      connect: () => ({ onData: () => {}, onEnd: () => {}, close: () => {} }),
    });
    const entries = createAppleRemoteCommandHandlers({ service, streamRelay: relay });
    const entry = (action: string) => entries.find((candidate) => candidate.action === action)!;

    const ticket = (await entry("apple.streamTicket").handler({ laneId: "lane-a" }, { peerId: PHONE })) as {
      path: string; token: string; viewerId: string; liveInput: boolean;
    };
    const listeners = new Map<string, (...args: unknown[]) => void>();
    const socket = {
      send: () => {},
      close: () => {},
      on: (event: string, listener: (...args: never[]) => void) => {
        listeners.set(event, listener as (...args: unknown[]) => void);
      },
    };
    expect(tryRouteAppleStreamSocket(socket, { url: `${ticket.path}?token=${ticket.token}` }, relay)).toBe(true);
    const say = (message: unknown) => listeners.get("message")!(Buffer.from(JSON.stringify(message)), false);
    return {
      device,
      lane,
      relay,
      ticket,
      entry,
      touch: (p: string, g = 1) => say({ t: "touch", g, p, s: [[0, 0.5, 0.5]] }),
      hinge: (a: number) => say({ t: "hinge", a }),
      closeSocket: () => listeners.get("close")!(),
      grant: (payload: Record<string, unknown> = {}, peerId: string | null = PHONE) =>
        entry("apple.controlGrant").handler({ laneId: "lane-a", viewerId: ticket.viewerId, ...payload }, { peerId }),
    };
  }

  it("does nothing for a viewer that holds only a stream ticket, and works for a granted controller until its socket closes", async () => {
    const h = await watching();
    expect(h.ticket.liveInput).toBe(true);

    h.touch("begin");
    h.touch("move");
    h.touch("end");
    h.hinge(90);
    expect(h.device).toEqual([]);

    // A viewer may take the ticket and may not take the grant.
    const refusal = (action: string, peer: object) => evaluateRemoteCommandPolicy({
      action,
      descriptor: { scope: "project", policy: h.entry(action).policy },
      requestedProjectId: "project",
      hostProjectId: "project",
      peer: peer as never,
    })?.code ?? null;
    const viewer = { pairingRecord: { peerDeviceType: "desktop" } };
    expect(refusal("apple.streamTicket", viewer)).toBeNull();
    expect(refusal("apple.controlGrant", viewer)).toBe("forbidden_command");
    expect(refusal("apple.controlGrant", { ...viewer, laneShareGuest: {} })).toBe("forbidden_command");
    expect(refusal("apple.controlGrant", { pairingRecord: { peerDeviceType: "browser" } })).toBeNull();
    expect(h.entry("apple.controlGrant").policy).toEqual({ ...h.entry("apple.input").policy, queueable: false });

    await expect(h.grant({ deviceUdid: "lane-device" })).resolves.toEqual({ ok: true, expiresInMs: 30_000 });
    h.touch("begin");
    h.hinge(90);
    expect(h.device).toEqual([["touch", "lane-device", "begin"], ["hinge", "lane-device", 90]]);
    h.closeSocket();
    expect(h.device.at(-1)).toEqual(["lift", "lane-device"]);
    // The viewer is gone, and its id opens nothing again.
    await expect(h.grant()).rejects.toMatchObject({ code: "APPLE_STREAM_VIEWER_UNKNOWN" });
    h.relay.dispose();
  });

  it("refuses the grant wherever apple.input refuses, and for a viewer that is not the asker's own", async () => {
    const h = await watching();
    await expect(h.grant({}, "another-phone")).rejects.toMatchObject({ code: "APPLE_STREAM_VIEWER_UNKNOWN" });
    await expect(h.grant({}, null)).rejects.toMatchObject({ code: "APPLE_STREAM_VIEWER_UNKNOWN" });
    await expect(h.grant({ laneId: "lane-b" })).rejects.toMatchObject({ code: "APPLE_STREAM_VIEWER_UNKNOWN" });
    await expect(h.grant({ viewerId: "guess" })).rejects.toMatchObject({ code: "APPLE_STREAM_VIEWER_UNKNOWN" });
    await expect(h.grant({ deviceUdid: "other-device" })).rejects.toMatchObject({ code: "APPLE_NO_LANE_DEVICE" });
    h.lane.udid = null;
    await expect(h.grant()).rejects.toMatchObject({ code: "APPLE_NO_LANE_DEVICE" });
    h.lane.udid = "lane-device";
    h.lane.owner = "agent-chat";
    await expect(h.grant()).rejects.toMatchObject({ code: "APPLE_OWNED_BY_OTHER_SESSION" });
    h.touch("begin");
    expect(h.device).toEqual([]);

    // The owning chat's own viewer may. Another device cannot take that away, and its own revoke can.
    await h.grant({ chatSessionId: "agent-chat" });
    h.touch("begin");
    await h.grant({ revoke: true }, "another-phone");
    h.touch("end");
    h.touch("begin", 2);
    expect(h.device.map(([, , phase]) => phase)).toEqual(["begin", "end", "begin"]);
    await expect(h.grant({ revoke: true })).resolves.toEqual({ ok: true, expiresInMs: 0 });
    expect(h.device.at(-1)).toEqual(["lift", "lane-device"]);
    h.touch("begin", 3);
    expect(h.device).toHaveLength(4);
    h.relay.dispose();
  });
});
