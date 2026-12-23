import { afterEach, expect, it, vi } from "vitest";
import { createAndroidLiveInput } from "../../../../desktop/src/main/services/android/androidLiveInput";
import {
  createAppleStreamRelayForService,
  type AppleStreamOwningService,
} from "../../../../desktop/src/main/services/ios/appleStreamRelayForService";
import { ANDROID_SDK_PERSON_ONLY_ACTIONS } from "../../../../desktop/src/shared/types/androidEmulator";
import { createAndroidRemoteCommandHandlers, type AndroidDeviceRemoteService } from "./androidRemoteCommands";
import { tryRouteAppleStreamSocket } from "./appleStreamListenerRoute";
import { evaluateRemoteCommandPolicy } from "./syncRemoteCommandService";

afterEach(() => { vi.unstubAllEnvs(); });

function setup() {
  const install = vi.fn(async () => ({ state: "running" }));
  const service = { getStatus: async () => ({}), installSdk: install, installSystemImage: install } as unknown as AndroidDeviceRemoteService;
  const commands = createAndroidRemoteCommandHandlers({ service });
  const invoke = commands.find(({ action }) => action === "android.invoke")!;
  const status = commands.find(({ action }) => action === "android.status")!;
  const args = { acceptedLicense: true, acceptedLicenseIds: ["android-sdk-license"], id: "image" };
  return { install, invoke, status, args };
}

it("blocks every remote SDK write on personal computers even with forged capabilities and consent", async () => {
  const { invoke, status, args } = setup();
  vi.stubEnv("ADE_CLOUD_INSTANCE_ID", "");
  expect(await status.handler({ laneId: "lane" })).toMatchObject({ canSetupSdkRemotely: false });
  for (const method of ANDROID_SDK_PERSON_ONLY_ACTIONS) {
    await expect(invoke.handler({ method, args, canSetupSdkRemotely: true, controller: true })).rejects.toThrow(/desktop app/);
  }
});

it("allows paired Cloud controllers but refuses viewers and raw streaming commands", async () => {
  const { invoke, status, args } = setup();
  vi.stubEnv("ADE_CLOUD_INSTANCE_ID", "a012345678");
  expect(await status.handler({ laneId: "lane" })).toMatchObject({ canSetupSdkRemotely: true });
  const policy = (peerDeviceType: string) => evaluateRemoteCommandPolicy({
    action: invoke.action, descriptor: { scope: "project", policy: invoke.policy },
    requestedProjectId: "project", hostProjectId: "project",
    peer: { pairingRecord: { peerDeviceType } as never },
  });
  expect(policy("desktop")?.code).toBe("forbidden_command");
  expect(policy("browser")).toBeNull();
  for (const method of ["startStream", "stopStream", "sendTouch"]) {
    await expect(invoke.handler({ method, args })).rejects.toThrow(/does not allow/);
  }
});

it("requires explicit acceptance as well as the reviewed licence IDs for both Cloud installs", async () => {
  const { invoke, install, args } = setup();
  vi.stubEnv("ADE_CLOUD_INSTANCE_ID", "a012345678");
  for (const method of ["installSdk", "installSystemImage"]) {
    await expect(invoke.handler({ method, args: { acceptedLicenseIds: [] } })).rejects.toThrow(/acceptedLicense/);
    await expect(invoke.handler({ method, args: { ...args, acceptedLicense: "true" } })).rejects.toThrow(/acceptedLicense/);
    await expect(invoke.handler({ method, args: { acceptedLicense: true } })).rejects.toThrow(/acceptedLicenseIds/);
  }
  expect(install).not.toHaveBeenCalled();
  await invoke.handler({ method: "installSdk", args });
  expect(install).toHaveBeenCalledWith(expect.objectContaining({ acceptedLicenseIds: args.acceptedLicenseIds }));
});

/** The real commands, relay and emulator input over a fake scrcpy. `glass` is what reached the emulator. */
async function watching() {
  const glass: string[] = [];
  const lane = { avd: "lane-avd", lease: null as string | null };
  const live = createAndroidLiveInput({
    streams: {
      videoSize: () => ({ width: 400, height: 800 }) as never,
      sendLiveFingers: (_serial, fingers) => { glass.push(...fingers.map(({ action }) => action)); return true; },
    },
    laneAvd: () => lane.avd,
    laneOf: (avd) => (avd === lane.avd ? "lane-a" : null),
    liveStreamSerial: () => "emulator-5554",
    servesAvd: () => true,
    leaseOwner: () => lane.lease,
    followHinge: (_laneId, _avdName, angle) => { glass.push(`hinge ${angle}`); },
    onTouched: () => {},
    onGesture: () => {},
  });
  const relay = createAppleStreamRelayForService({
    service: {
      ...live.relay,
      getStreamStatus: () => ({ running: false }),
      startStream: async () => ({ profile: "remote", transport: { url: "http://127.0.0.1:52341/stream", token: "local" } }),
      stopStream: async () => {},
    } as unknown as AppleStreamOwningService,
    remoteBitrateKbpsCap: () => 4_000,
    connect: () => ({ onData: () => {}, onEnd: () => {}, close: () => {} }),
  });
  const commands = createAndroidRemoteCommandHandlers({
    service: {
      getStatus: async () => ({ lane: { state: "booted", device: { avdName: lane.avd } } }),
    } as unknown as AndroidDeviceRemoteService,
    streamRelay: relay,
  });
  const command = (action: string) => commands.find((candidate) => candidate.action === action)!;
  const ticket = await command("android.streamTicket").handler({ laneId: "lane-a" }, { peerId: "phone" }) as {
    path: string; token: string; viewerId: string; liveInput: boolean;
  };
  const listeners = new Map<string, (...args: unknown[]) => void>();
  const socket = {
    send: () => {},
    close: () => {},
    on: (event: string, listener: (...args: never[]) => void) => { listeners.set(event, listener as never); },
  };
  expect(tryRouteAppleStreamSocket(socket, { url: `${ticket.path}?token=${ticket.token}` }, relay)).toBe(true);
  const say = (message: unknown) => listeners.get("message")!(Buffer.from(JSON.stringify(message)), false);
  return {
    glass, lane, relay, ticket, command,
    touch: (p: string, g: number) => say({ t: "touch", g, p, s: [[0, 0.5, 0.5]] }),
    hinge: (a: number) => say({ t: "hinge", a }),
    hide: () => say({ t: "hidden" }),
    grant: (payload: Record<string, unknown> = {}, peerId = "phone") => command("android.controlGrant")
      .handler({ laneId: "lane-a", deviceUdid: "lane-avd", viewerId: ticket.viewerId, ...payload }, { peerId }),
  };
}

it("drives the emulator from a stream socket only while a controller's grant holds", async () => {
  const h = await watching();
  expect(h.ticket.liveInput).toBe(true);
  h.touch("begin", 1);
  h.hinge(90);
  expect(h.glass).toEqual([]);

  const grant = h.command("android.controlGrant");
  const refusal = (peer: object) => evaluateRemoteCommandPolicy({
    action: grant.action, descriptor: { scope: "project", policy: grant.policy },
    requestedProjectId: "project", hostProjectId: "project", peer: peer as never,
  })?.code ?? null;
  expect(refusal({ pairingRecord: { peerDeviceType: "desktop" } })).toBe("forbidden_command");
  expect(refusal({ pairingRecord: { peerDeviceType: "phone" } })).toBeNull();
  // A grant that waits in a queue would open control later, for nobody.
  expect(grant.policy).toEqual({ ...h.command("android.input").policy, queueable: false });

  await expect(h.grant({}, "another-phone")).rejects.toMatchObject({ code: "APPLE_STREAM_VIEWER_UNKNOWN" });
  await expect(h.grant({ deviceUdid: "another-avd" })).rejects.toThrow(/not this lane's own/);
  h.lane.lease = "agent-chat";
  await expect(h.grant()).rejects.toThrow(/another chat/);
  h.touch("begin", 2);
  expect(h.glass).toEqual([]);
  await expect(h.grant({ chatSessionId: "agent-chat" })).resolves.toEqual({ ok: true, expiresInMs: 30_000 });
  h.hinge(90);
  h.touch("begin", 3);
  expect(h.glass).toEqual(["hinge 90", "down"]);
  h.relay.dispose();
});

it.each<[string, (h: Awaited<ReturnType<typeof watching>>) => unknown]>([
  ["its grant is revoked", (h) => h.grant({ revoke: true })],
  ["it hides", (h) => h.hide()],
  // Both are seen on the next message, which is then not taken either.
  ["another chat takes the lease", (h) => { h.lane.lease = "agent-chat"; h.touch("move", 1); }],
  ["the lane moves to another emulator", (h) => { h.lane.avd = "another-avd"; h.touch("move", 1); }],
])("lifts a viewer's finger when %s", async (_reason, end) => {
  const h = await watching();
  await h.grant();
  h.touch("begin", 1);
  await end(h);
  expect(h.glass).toEqual(["down", "up"]);
  h.touch("begin", 2);
  expect(h.glass).toEqual(["down", "up"]);
  h.relay.dispose();
});
