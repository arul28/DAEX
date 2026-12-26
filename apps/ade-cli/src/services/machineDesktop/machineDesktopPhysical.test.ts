import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { encodeVideoRecord } from "../../../../desktop/src/main/services/media/videoRecords";
import type { MacDesktopSyncStreamSink } from "../../../../desktop/src/main/services/macDesktop/macDesktopSyncStream";
import { VIDEO_RECORD_TYPE_ACCESS_UNIT, VIDEO_RECORD_TYPE_CONFIG, VIDEO_RECORD_TYPE_SYSTEM_AUDIO } from "../../../../desktop/src/shared/types/videoRecords";
import type { MachineDesktopCapabilities, MachineDesktopSession } from "../../../../desktop/src/shared/types/machineDesktop";
import { runShareScreen } from "../../commands/shareScreen";
import { createMachineDesktopHost } from "./machineDesktopHost";
import { createMachineDesktopPhysical } from "./machineDesktopPhysical";
import { clearPhysicalConsent, connectAccountScreens, enrollSignedInAccountScreens, physicalConsentPath, readPhysicalConsent, rememberPhysicalConsent, writePhysicalConsent } from "./machineDesktopPhysicalConsent";
import type { PhysicalDriver, PhysicalDriverEvent } from "./machineDesktopPhysicalDriver";
import { runMachineDesktopRemoteCommand } from "./machineDesktopRemoteCommands";

/**
 * Sharing the computer's own screen, through the sync command seam and with
 * the real permission file. The native helper is a fake: no test lists or
 * captures a screen. The helper's own gates are `PhysicalScreenPolicyTests.swift`.
 */

const PHONE = { pairingRecord: { peerPlatform: "iOS", peerDeviceType: "phone" } };
const TARGET = { type: "display", id: 1 };
let adeDir: string;

beforeEach(() => {
  adeDir = fs.mkdtempSync(path.join(os.tmpdir(), "physical-screen-"));
});
afterEach(() => {
  fs.rmSync(adeDir, { recursive: true, force: true });
});

function fakeDriver(hello: Record<string, unknown> = {}) {
  const events: Array<(event: PhysicalDriverEvent) => void> = [];
  const exits: Array<() => void> = [];
  const videos: Array<(chunk: Buffer) => void> = [];
  const requests: Array<{ op: string; fields: Record<string, unknown> }> = [];
  const snapshot = () => ({
    protocol: 1, permissions: { screenRecording: "granted", accessibility: "granted" }, locked: false, ...hello,
  });
  const driver: PhysicalDriver = {
    initialHello: snapshot(),
    canSetCursor: hello.canSetCursor === true,
    liveDrag: hello.liveDrag === true,
    request: vi.fn(async (op: string, fields: Record<string, unknown> = {}) => {
      requests.push({ op, fields });
      if (op === "physical.hello") return snapshot();
      if (op === "physical.stream.audio") return { enabled: fields.enabled };
      if (op === "physical.stream.start" && !fields.fit) return { displayMode: "shared", width: 1512, height: 982, scale: 2, name: "Built-in", locked: false, systemAudioAvailable: true };
      if (op === "physical.stream.start" && fields.fit) return { width: 1688, height: 1200, scale: 1, name: "Built-in", locked: false };
      if (op === "physical.stream.display" && fields.fit) {
        return { ...(fields.fit as object), displayMode: "virtual", scale: 1, name: "Built-in", locked: false };
      }
      if (op === "physical.targets") return { displays: [{ id: 1 }], windows: [] };
      return { width: 1512, height: 982, scale: 2, name: "Built-in", locked: false };
    }),
    onEvent: (listener) => { events.push(listener); },
    onExit: (listener) => { exits.push(listener); },
    onVideo: (listener) => { videos.push(listener); },
    close: vi.fn(async () => { for (const listener of exits) listener(); }),
  };
  return {
    driver,
    requests,
    sent: (op: string) => requests.filter((request) => request.op === op),
    emit: (event: PhysicalDriverEvent) => events.forEach((listener) => listener(event)),
    video: (chunk: Uint8Array) => videos.forEach((listener) => listener(Buffer.from(chunk))),
  };
}

function harness(platform: NodeJS.Platform = "darwin", options: { signedInUserId?: () => string | null; onWatchStarted?: () => void; hello?: Record<string, unknown>; available?: boolean } = {}) {
  const drivers: Array<ReturnType<typeof fakeDriver>> = [];
  let checkConsent: () => void = () => {};
  const logger = { debug: () => {}, info: () => {}, warn: () => {}, error: () => {} };
  const createSeat = vi.fn(() => { throw new Error("The private seat must not start."); });
  const host = createMachineDesktopHost({
    platform,
    createSeat,
    createStream: () => { throw new Error("unused"); },
    physical: createMachineDesktopPhysical({
      platform,
      available: () => options.available ?? true,
      consent: () => readPhysicalConsent(adeDir),
      signedInUserId: options.signedInUserId,
      startDriver: async () => {
        const created = fakeDriver(options.hello);
        drivers.push(created);
        return created.driver;
      },
      logger: logger as never,
      // The consent watch starts as the helper's answer goes back to the host.
      setInterval: (callback) => { checkConsent = callback; options.onWatchStarted?.(); return 1; },
      clearInterval: () => {},
    }),
    logger,
    setInterval: () => 1,
    clearInterval: () => {},
  });
  const call = <T = unknown>(
    action: Parameters<typeof runMachineDesktopRemoteCommand>[1],
    payload: Record<string, unknown> = {},
    context: Partial<Parameters<typeof runMachineDesktopRemoteCommand>[3]> = {},
  ) => runMachineDesktopRemoteCommand(host, action, payload, {
    peer: PHONE, connectionId: "conn-a", deviceId: "phone-1", ...context,
  }) as Promise<T>;
  return { call, createSeat, drivers, host, checkConsent: () => checkConsent(), start: () => call<MachineDesktopSession>("machineDesktop.start", { kind: "physical", target: TARGET }) };
}

describe("the permission", () => {
  it("binds desktop sign-in to the pairing owner and cuts a live share on account loss", async () => {
    let signedIn: string | null = "owner";
    const h = harness("darwin", { signedInUserId: () => signedIn });
    connectAccountScreens(adeDir, "owner");
    const status = () => runShareScreen({ action: "status", control: false, durationMs: null }, {
      adeDir, fromChat: true, binary: () => "test", signedInUserId: () => signedIn,
    });
    expect((await status()).sharing).toBe("control");
    const peer = (accountOwnerUserId: string) => ({ peer: { pairingRecord: { ...PHONE.pairingRecord, accountOwnerUserId } } });
    for (const context of [{ peer: PHONE }, peer("other")]) {
      await expect(h.call("machineDesktop.targets", { accountOwnerUserId: "owner" }, context))
        .rejects.toMatchObject({ code: "MACHINE_DESKTOP_PHYSICAL_NOT_ALLOWED" });
    }
    expect(h.drivers).toHaveLength(0);
    await h.call("machineDesktop.start", { kind: "physical", target: TARGET }, peer("owner"));
    signedIn = null;
    expect((await status()).sharing).toBe("off");
    h.checkConsent();
    expect(h.drivers[0]!.driver.close).toHaveBeenCalled();
    signedIn = "other";
    expect((await status()).sharing).toBe("off");
    await expect(h.call("machineDesktop.targets", {}, peer("other"))).rejects.toMatchObject({ code: "MACHINE_DESKTOP_PHYSICAL_NOT_ALLOWED" });
  });

  it("disconnects a manual pairing when sharing becomes account-only", async () => {
    const h = harness("darwin", { signedInUserId: () => "owner" });
    writePhysicalConsent(adeDir, { control: true, expiresAtMs: null });
    await h.start();
    writePhysicalConsent(adeDir, { accountOwnerUserId: "owner", control: true, expiresAtMs: null });
    h.checkConsent();
    expect(h.drivers[0]!.driver.close).toHaveBeenCalled();
  });

  it("auto-enrolls personal Mac and Windows machines once, skips Linux/cloud/signed-out, and respects prior choices", () => {
    expect(enrollSignedInAccountScreens({ adeDir, userId: "owner", platform: "linux", isCloud: false })).toBe(false);
    expect(enrollSignedInAccountScreens({ adeDir, userId: "owner", platform: "darwin", isCloud: true })).toBe(false);
    expect(enrollSignedInAccountScreens({ adeDir, userId: null, platform: "win32", isCloud: false })).toBe(false);
    expect(readPhysicalConsent(adeDir)).toBeNull();
    expect(enrollSignedInAccountScreens({ adeDir, userId: "owner", platform: "win32", isCloud: false })).toBe(true);
    expect(readPhysicalConsent(adeDir)).toMatchObject({ accountOwnerUserId: "owner", control: true, systemAudio: true, expiresAtMs: null });
    expect(enrollSignedInAccountScreens({ adeDir, userId: "owner", platform: "darwin", isCloud: false })).toBe(false);
    clearPhysicalConsent(adeDir);
    expect(enrollSignedInAccountScreens({ adeDir, userId: "owner", platform: "darwin", isCloud: false })).toBe(false);
    expect(readPhysicalConsent(adeDir)).toBeNull();
  });

  it("cannot undo a local restriction, expiry or native Stop on subsequent logins", () => {
    writePhysicalConsent(adeDir, { control: false, expiresAtMs: null });
    connectAccountScreens(adeDir, "owner");
    expect(readPhysicalConsent(adeDir)?.control).toBe(false);
    writePhysicalConsent(adeDir, { control: true, expiresAtMs: 1 });
    connectAccountScreens(adeDir, "owner");
    expect(readPhysicalConsent(adeDir)).toBeNull();
    fs.unlinkSync(physicalConsentPath(adeDir));
    connectAccountScreens(adeDir, "owner");
    expect(readPhysicalConsent(adeDir)).toBeNull();
    // Legacy grant without `.configured` migrates once, then returns false without re-locking on repeat probes.
    const legacyDir = fs.mkdtempSync(path.join(os.tmpdir(), "daex-legacy-consent-"));
    try {
      const legacyFile = physicalConsentPath(legacyDir);
      fs.mkdirSync(path.dirname(legacyFile), { recursive: true });
      fs.writeFileSync(legacyFile, JSON.stringify({ version: 1, allow: true, control: true, expiresAtMs: null }));
      expect(rememberPhysicalConsent(legacyDir)).toBe(true);
      expect(rememberPhysicalConsent(legacyDir)).toBe(false);
    } finally {
      fs.rmSync(legacyDir, { recursive: true, force: true });
    }
  });

  it("only forwards a requested missing grant from an authorized phone and never grants it remotely", async () => {
    const hello = { canRequestPermissions: true, permissions: { screenRecording: "denied", accessibility: "denied" } };
    const h = harness("darwin", { hello });
    const request = { kind: "physical", permission: "screenRecording", allowPrompt: true };
    const attempts = () => h.drivers.flatMap(d => d.sent("physical.requestPermission"));
    await expect(h.call("machineDesktop.setup", request)).rejects.toMatchObject({ code: "MACHINE_DESKTOP_PHYSICAL_NOT_ALLOWED" });
    writePhysicalConsent(adeDir, { control: false, expiresAtMs: null });
    const browser = { peer: { pairingRecord: { peerPlatform: "iOS", peerDeviceType: "browser" } } };
    await expect(h.call("machineDesktop.setup", request, browser)).rejects.toMatchObject({ code: "MACHINE_DESKTOP_PHYSICAL_NOT_ALLOWED" });
    await expect(h.call("machineDesktop.setup", { ...request, permission: "accessibility" })).rejects.toMatchObject({ code: "MACHINE_DESKTOP_PHYSICAL_NOT_ALLOWED" });
    await expect(h.call("machineDesktop.setup", { ...request, allowPrompt: false })).rejects.toMatchObject({ code: "MACHINE_DESKTOP_INVALID_ARGS" });
    const before = await h.call<MachineDesktopCapabilities>("machineDesktop.capabilities");
    expect(before.physical).toMatchObject({ missingPermissions: ["screenRecording"], canRequestPermissions: true });
    expect(attempts()).toEqual([]);
    await expect(h.call("machineDesktop.setup", request)).resolves.toMatchObject({ setupRequired: true, control: false });
    expect(attempts()).toHaveLength(1);
    hello.permissions.screenRecording = "granted";
    expect((await h.call<MachineDesktopCapabilities>("machineDesktop.capabilities")).physical)
      .toMatchObject({ enabled: true, control: false, targets: ["display", "window"] });
  });

  it("offers view only without Accessibility and cannot prompt a locked Mac", async () => {
    writePhysicalConsent(adeDir, { control: true, expiresAtMs: null });
    const hello = { canRequestPermissions: true, permissions: { screenRecording: "granted", accessibility: "denied" }, locked: false };
    const h = harness("darwin", { hello });
    expect((await h.call<MachineDesktopCapabilities>("machineDesktop.capabilities")).physical)
      .toMatchObject({ enabled: true, control: false, missingPermissions: ["accessibility"] });
    const { sessionId, viewOnly } = await h.start();
    expect(viewOnly).toBe(true);
    const driver = h.drivers.at(-1)!;
    hello.locked = true;
    await h.call("machineDesktop.setup", { kind: "physical", permission: "accessibility", allowPrompt: true });
    expect(h.drivers.flatMap(d => d.sent("physical.requestPermission"))).toEqual([]);
    hello.locked = false;
    expect((await h.call<MachineDesktopCapabilities>("machineDesktop.capabilities")).physical)
      .toMatchObject({ missingPermissions: ["accessibility"], targets: ["display", "window"] });
    const access = (accessibilityGranted: boolean) => driver.emit({
      event: "physical.changed", width: 1512, height: 982, locked: false, accessibilityGranted,
    });
    access(true);
    await expect(h.call("machineDesktop.status", { sessionId })).resolves.toMatchObject({ viewOnly: false });
    await h.call("machineDesktop.takeControl", { sessionId, controllerId: "tab" });
    access(false);
    await expect(h.call("machineDesktop.status", { sessionId })).resolves.toMatchObject({
      viewOnly: true, controller: { held: false },
    });
  });

  it("starts no helper and shows nothing while sharing is off, lapsed or damaged", async () => {
    const h = harness();
    const refuses = async () => {
      await expect(h.call("machineDesktop.targets")).rejects.toMatchObject({ code: "MACHINE_DESKTOP_PHYSICAL_NOT_ALLOWED" });
      await expect(h.start()).rejects.toMatchObject({ code: "MACHINE_DESKTOP_PHYSICAL_NOT_ALLOWED" });
      expect((await h.call<MachineDesktopCapabilities>("machineDesktop.capabilities")).physical).toMatchObject({ supported: true, enabled: false, control: false });
    };
    await refuses();
    writePhysicalConsent(adeDir, { control: true, expiresAtMs: Date.now() - 1 });
    await refuses();
    for (const damaged of ["", "{}", "{\"allow\":true}", "{\"version\":1,\"allow\":true,\"control\":true}"]) {
      fs.writeFileSync(physicalConsentPath(adeDir), damaged);
      await refuses();
    }
    expect(h.drivers).toHaveLength(0);
  });

  it("refuses unsupported platforms and missing helpers even with a permission on disk", async () => {
    writePhysicalConsent(adeDir, { control: true, expiresAtMs: null });
    for (const platform of ["win32", "linux"] as const) {
      const h = harness(platform, { available: platform !== "win32" });
      await expect(h.start()).rejects.toMatchObject({ code: "MACHINE_DESKTOP_PHYSICAL_UNSUPPORTED" });
      expect((await h.call<MachineDesktopCapabilities>("machineDesktop.capabilities")).physical.supported).toBe(false);
      expect(h.drivers).toHaveLength(0);
    }
  });

  it("offers display-only Windows sharing only on the unlocked console, without opening a private seat", async () => {
    writePhysicalConsent(adeDir, { control: true, expiresAtMs: null });
    for (const hello of [{}, { inConsoleSession: false }, { inConsoleSession: true, locked: true }]) {
      const h = harness("win32", { hello });
      const { physical } = await h.call<MachineDesktopCapabilities>("machineDesktop.capabilities");
      expect(physical).toMatchObject({ targets: [], control: false });
    }
    const hello = { inConsoleSession: true, locked: true };
    const h = harness("win32", { hello });
    expect((await h.call<MachineDesktopCapabilities>("machineDesktop.capabilities")).physical.targets).toEqual([]);
    hello.locked = false;
    const { physical } = await h.call<MachineDesktopCapabilities>("machineDesktop.capabilities");
    expect(physical).toMatchObject({ enabled: true, control: true, targets: ["display"] });
    await expect(h.call("machineDesktop.start", { kind: "physical", target: { type: "window", id: 1 } }))
      .rejects.toMatchObject({ code: "MACHINE_DESKTOP_PHYSICAL_UNSUPPORTED" });
    await expect(h.start()).resolves.toMatchObject({ kind: "physical" });
    clearPhysicalConsent(adeDir);
    h.checkConsent();
    expect(h.drivers.at(-1)?.driver.close).toHaveBeenCalled();
  });

  it("is written only after the person at the computer confirms, and never from a chat", async () => {
    const confirmOwner = vi.fn(async () => ({ ok: false, message: "Canceled." }));
    const deps = { adeDir, binary: () => "/helper", confirmOwner };
    const on = { action: "on" as const, control: true, durationMs: null };
    expect(await runShareScreen(on, { ...deps, fromChat: true })).toMatchObject({ ok: false, sharing: "off" });
    expect(confirmOwner).not.toHaveBeenCalled();
    expect(await runShareScreen(on, { ...deps, fromChat: false })).toMatchObject({ ok: false, sharing: "off" });
    expect(fs.existsSync(physicalConsentPath(adeDir))).toBe(false);

    confirmOwner.mockResolvedValue({ ok: true, message: null as never });
    expect(await runShareScreen(on, { ...deps, fromChat: false })).toMatchObject({ ok: true, sharing: "control" });
    if (process.platform !== "win32") expect(fs.statSync(physicalConsentPath(adeDir)).mode & 0o777).toBe(0o600);
    // Ending access needs no one, an agent included.
    expect(await runShareScreen({ ...on, action: "off" }, { ...deps, fromChat: true })).toMatchObject({ ok: true, sharing: "off" });
    expect(readPhysicalConsent(adeDir)).toBeNull();
  });

  it("cuts off a live session when it is taken back", async () => {
    writePhysicalConsent(adeDir, { control: true, expiresAtMs: null });
    const h = harness();
    const { sessionId } = await h.start();
    const ended = vi.fn();
    const sink = { connectionId: "conn-a", sendRecord: () => true, sendEnded: ended, pendingBytes: () => 0 } as MacDesktopSyncStreamSink;
    await h.call("machineDesktop.streamSubscribe", { sessionId, subscriptionId: "s" }, { sink });
    await h.call("machineDesktop.takeControl", { sessionId, controllerId: "tab" });
    clearPhysicalConsent(adeDir);
    // Input stops at once, before any check runs.
    await expect(h.call("machineDesktop.input", { sessionId, call: { kind: "click", args: { controllerId: "tab", x: 1, y: 1 } } }))
      .rejects.toMatchObject({ code: "MACHINE_DESKTOP_PHYSICAL_NOT_ALLOWED" });
    expect(h.drivers[0]!.sent("physical.input")).toHaveLength(0);
    h.checkConsent();
    expect(h.drivers[0]!.driver.close).toHaveBeenCalled();
    expect(ended).toHaveBeenCalledTimes(1);
    // The viewer learns why, not just that the picture stopped.
    expect(ended).toHaveBeenCalledWith(expect.objectContaining({ subscriptionId: "s", reason: "revoked" }));
    expect(await h.call("machineDesktop.status", { sessionId })).toMatchObject({ state: "ended", endedReason: "revoked" });
  });

  it("is never shown to, or reached by, anything but the owner's iPhone or iPad app", async () => {
    writePhysicalConsent(adeDir, { control: true, expiresAtMs: null });
    const h = harness();
    const browser = { peer: { pairingRecord: { peerPlatform: "macOS", peerDeviceType: "browser" } }, connectionId: "conn-b" };
    // Even a browser that claims the iOS platform.
    const spoof = { peer: { pairingRecord: { peerPlatform: "iOS", peerDeviceType: "browser" } }, connectionId: "conn-c" };
    for (const context of [browser, spoof]) {
      expect((await h.call<MachineDesktopCapabilities>("machineDesktop.capabilities", {}, context)).physical)
        .toMatchObject({ supported: false, enabled: false });
      await expect(h.call("machineDesktop.targets", {}, context)).rejects.toMatchObject({ code: "MACHINE_DESKTOP_PHYSICAL_NOT_ALLOWED" });
      await expect(h.call("machineDesktop.start", { kind: "physical", target: TARGET }, context))
        .rejects.toMatchObject({ code: "MACHINE_DESKTOP_PHYSICAL_NOT_ALLOWED" });
    }
    expect(h.drivers).toHaveLength(0);
    const { sessionId } = await h.start();
    const sink = { connectionId: "conn-b", sendRecord: () => true, sendEnded: () => {}, pendingBytes: () => 0 } as MacDesktopSyncStreamSink;
    expect(await h.call("machineDesktop.list", {}, browser)).toEqual({ sessions: [] });
    for (const [action, payload] of [
      ["status", { sessionId }],
      ["streamSubscribe", { sessionId, subscriptionId: "s" }],
      ["takeControl", { sessionId, controllerId: "tab" }],
      ["input", { sessionId, call: { kind: "releaseInput", args: { controllerId: "tab" } } }],
      ["stop", { sessionId }],
    ] as const) {
      await expect(h.call(`machineDesktop.${action}`, payload, { ...browser, sink }))
        .rejects.toMatchObject({ code: "MACHINE_DESKTOP_PHYSICAL_NOT_ALLOWED" });
    }
    expect(h.drivers[0]!.requests.filter(({ op }) => /lease|input|stream/.test(op))).toEqual([]);
    expect(await h.call("machineDesktop.status", { sessionId })).toMatchObject({ state: "running" });
  });

  it("leaves no session behind when the helper ends while the share is starting", async () => {
    writePhysicalConsent(adeDir, { control: false, expiresAtMs: null });
    let endEarly = true;
    // The helper answered `physical.open`, then ends before the host takes the answer.
    const h = harness("darwin", {
      onWatchStarted: () => {
        if (endEarly) h.drivers.at(-1)!.emit({ event: "physical.ended", reason: "target_lost" });
      },
    });
    await expect(h.start()).rejects.toMatchObject({ code: "MACHINE_DESKTOP_SESSION_NOT_FOUND" });
    expect(await h.call("machineDesktop.list")).toEqual({ sessions: [] });
    // Nothing blocks the next share.
    endEarly = false;
    await expect(h.start()).resolves.toMatchObject({ state: "running" });
  });
});

describe("a shared screen", () => {
  it("needs an explicit target and never touches the private seat", async () => {
    writePhysicalConsent(adeDir, { control: false, expiresAtMs: null });
    const h = harness();
    for (const payload of [{}, { target: { type: "display" } }, { target: { type: "lane", id: 1 } }, { target: TARGET, open: "terminal" }]) {
      await expect(h.call("machineDesktop.start", { kind: "physical", ...payload })).rejects.toMatchObject({ code: "MACHINE_DESKTOP_INVALID_ARGS" });
    }
    const session = await h.start();
    expect(session).toMatchObject({ kind: "physical", viewOnly: true, target: { ...TARGET, name: "Built-in" }, display: { width: 1512, height: 982 } });
    await expect(h.start()).rejects.toMatchObject({ code: "MACHINE_DESKTOP_SESSION_LIMIT" });
    for (const [action, payload] of [["open", { target: "terminal" }], ["windows", {}], ["closeWindow", { windowId: 4 }]] as const) {
      await expect(h.call(`machineDesktop.${action}`, { sessionId: session.sessionId, ...payload })).rejects.toMatchObject({ code: "MACHINE_DESKTOP_UNSUPPORTED" });
    }
    await h.call("machineDesktop.stop", { sessionId: session.sessionId });
    expect(h.drivers[0]!.driver.close).toHaveBeenCalled();
    expect(h.createSeat).not.toHaveBeenCalled();
  });

  it("takes no input on a view-only permission", async () => {
    writePhysicalConsent(adeDir, { control: false, expiresAtMs: null });
    const h = harness();
    const { sessionId } = await h.start();
    await expect(h.call("machineDesktop.takeControl", { sessionId, controllerId: "tab" })).rejects.toMatchObject({ code: "MACHINE_DESKTOP_PHYSICAL_NOT_ALLOWED" });
    await expect(h.call("machineDesktop.input", { sessionId, call: { kind: "type", args: { controllerId: "tab", text: "x" } } })).rejects.toBeTruthy();
    expect(h.drivers[0]!.requests.filter(({ op }) => /lease|input/.test(op))).toEqual([]);
  });

  it.each(["darwin", "win32"] as const)("sends only the holder's platform shortcuts and stops on lock (%s)", async (platform) => {
    writePhysicalConsent(adeDir, { control: true, expiresAtMs: null });
    const h = harness(platform);
    const { sessionId } = await h.start();
    const driver = h.drivers[0]!;
    const press = (args: Record<string, unknown>, context = {}) =>
      h.call("machineDesktop.input", { sessionId, call: { kind: "press", args: { controllerId: "tab", ...args } } }, context);
    await h.call("machineDesktop.takeControl", { sessionId, controllerId: "tab" });
    await expect(press({ key: "c" }, { connectionId: "conn-b" })).rejects.toMatchObject({ code: "MACHINE_DESKTOP_LEASE_HELD" });
    await expect(h.call("machineDesktop.takeControl", { sessionId, controllerId: "tab" }, { connectionId: "conn-b" })).rejects.toMatchObject({ code: "MACHINE_DESKTOP_LEASE_HELD" });
    await press({ key: "c", modifiers: ["opt", "cmd"], target: { type: "display", id: 2 }, laneId: "lane" });
    for (const name of ["win", "super", "meta"]) await press({ key: "d", modifiers: [name] });
    // The helper has no `fn`: sent on, the key would mean something else.
    await expect(press({ key: "c", modifiers: ["fn"] })).rejects.toMatchObject({ code: "MACHINE_DESKTOP_INVALID_ARGS" });
    await expect(h.call("machineDesktop.input", { sessionId, call: { kind: "click", args: { controllerId: "tab", x: 1513, y: 1 } } })).rejects.toMatchObject({ code: "MACHINE_DESKTOP_POINT_OUTSIDE" });
    expect(driver.sent("physical.input").map(({ fields }) => fields)).toEqual([
      { kind: "press", key: "c", modifiers: ["alt", "cmd"], holderId: "machine:conn-a:tab" },
      ...Array(3).fill({ kind: "press", key: "d", modifiers: [platform === "win32" ? "win" : "cmd"], holderId: "machine:conn-a:tab" }),
    ]);
    driver.emit({ event: "physical.changed", width: 1512, height: 982, scale: 2, name: "Built-in", locked: true });
    await expect(press({ key: "c" })).rejects.toMatchObject({ code: "MACHINE_DESKTOP_LEASE_REQUIRED" });
    expect(await h.call("machineDesktop.status", { sessionId })).toMatchObject({ locked: true, controller: { held: false } });
  });

  it.each(["darwin", "win32"] as const)("binds fitting to authorized watchers and restores geometry on the last disconnect (%s)", async (platform) => {
    const fit = { width: 1688, height: 1200 };
    const request = { kind: "physical", target: TARGET, resolution: "fit", fit };
    for (const control of [false, true]) {
      writePhysicalConsent(adeDir, { control, expiresAtMs: null });
      const h = harness(platform, { hello: { fitSupported: true, inConsoleSession: true } });
      const { physical } = await h.call<MachineDesktopCapabilities>("machineDesktop.capabilities");
      expect(!!physical.fitSupported).toBe(control);
      for (const invalid of [{ fit: { ...fit, width: 999 } }, { target: { type: "window", id: 1 } }]) {
        await expect(h.call("machineDesktop.start", { ...request, ...invalid })).rejects.toMatchObject({ code: "MACHINE_DESKTOP_INVALID_ARGS" });
      }
      const { sessionId } = await h.call<MachineDesktopSession>("machineDesktop.start", request);
      const driver = h.drivers.at(-1)!;
      expect(driver.sent("physical.open")[0]?.fields).not.toHaveProperty("fit");
      expect(driver.sent("physical.stream.start")).toHaveLength(0);
      const status = () => h.call<MachineDesktopSession>("machineDesktop.status", { sessionId });
      for (const connectionId of ["conn-a", "conn-b"]) {
        const sink = { connectionId, sendRecord: () => true, sendEnded: () => {}, pendingBytes: () => 0 } as unknown as MacDesktopSyncStreamSink;
        await h.call("machineDesktop.streamSubscribe", { sessionId, subscriptionId: "s" }, { sink, connectionId });
      }
      expect(driver.sent("physical.stream.start").map(r => r.fields)).toEqual([control ? { fit } : {}]);
      h.host.releaseConnection("conn-a");
      expect((await status()).display?.width).toBe(control ? 1688 : 1512);
      expect(driver.sent("physical.stream.stop")).toHaveLength(0);
      h.host.releaseConnection("conn-b");
      await vi.waitFor(async () => {
        expect(driver.sent("physical.stream.stop")).toHaveLength(1);
        expect((await status()).display?.width).toBe(1512);
      });
    }
  });

  it("ends the screen on explicit last-viewer Stop without kicking another viewer off", async () => {
    writePhysicalConsent(adeDir, { control: true, expiresAtMs: null });
    const h = harness("darwin");
    const { sessionId } = await h.start();
    const args = { sessionId, subscriptionId: "screen" };
    for (const connectionId of ["conn-a", "conn-b"]) {
      const sink: MacDesktopSyncStreamSink = { connectionId, sendRecord: () => true, sendEnded: () => {}, pendingBytes: () => 0 };
      await h.call("machineDesktop.streamSubscribe", args, { connectionId, sink });
    }
    const leave = (connectionId: string) => h.call("machineDesktop.streamUnsubscribe", { ...args, endIfLast: true }, { connectionId });
    await leave("conn-a");
    expect(await h.call("machineDesktop.status", { sessionId })).toMatchObject({ state: "running" });
    await leave("conn-b");
    await vi.waitFor(async () => {
      expect((await h.call<MachineDesktopCapabilities>("machineDesktop.capabilities")).sessions).toHaveLength(0);
    });
  });

  it.each(["darwin", "win32"] as const)("only lets the subscribed controller resize the shared computer, including after a disconnect (%s)", async (platform) => {
    writePhysicalConsent(adeDir, { control: true, expiresAtMs: null });
    const h = harness(platform, { hello: { inConsoleSession: true } });
    const { sessionId } = await h.start();
    const sink: MacDesktopSyncStreamSink = { connectionId: "conn-a", sendRecord: () => true, sendEnded: () => {}, pendingBytes: () => 0 };
    const watch = { sessionId, subscriptionId: "screen", controllerId: "tab" };
    const change = { ...watch, displayMode: "virtual", fit: platform === "darwin" ? { width: 800, height: 1600 } : { width: 1200, height: 800 } };
    const resize = () => h.call("machineDesktop.streamSubscribe", change, { sink });
    const requests = () => h.drivers[0]!.sent("physical.stream.display");
    await h.call("machineDesktop.streamSubscribe", watch, { sink });
    await expect(resize()).rejects.toMatchObject({ code: "MACHINE_DESKTOP_LEASE_REQUIRED" });
    await h.call("machineDesktop.takeControl", { sessionId, controllerId: "tab" });
    await expect(h.call("machineDesktop.streamSubscribe", { ...change, fit: { width: 800, height: 1922 } }, { sink })).rejects.toThrow();
    expect(requests()).toHaveLength(0);
    await expect(resize()).resolves.toMatchObject({ displayMode: "virtual", ...change.fit });
    const laptop = { width: 960, height: 684 };
    const resized = await h.call<{ displayMode?: string; displayUnchanged?: boolean }>(
      "machineDesktop.streamSubscribe",
      { ...change, fit: laptop },
      { sink },
    );
    expect(resized).toMatchObject({ displayMode: "virtual", ...laptop });
    expect(resized.displayUnchanged).toBeUndefined();
    // Repeating the active virtual fit is a host no-op and signals displayUnchanged without re-invoking the driver.
    await expect(h.call("machineDesktop.streamSubscribe", { ...change, fit: laptop }, { sink }))
      .resolves.toMatchObject({ displayMode: "virtual", displayUnchanged: true, ...laptop });
    const plain = await h.call<{ displayMode?: string; displayUnchanged?: boolean }>(
      "machineDesktop.streamSubscribe",
      watch,
      { sink },
    );
    expect(plain).toMatchObject({ displayMode: "virtual", ...laptop });
    expect(plain.displayUnchanged).toBeUndefined();
    await expect(h.call("machineDesktop.status", { sessionId }))
      .resolves.toMatchObject({ display: laptop, displayMode: "virtual", controller: { held: true } });
    const shared = await h.call<{ displayMode?: string; displayUnchanged?: boolean }>(
      "machineDesktop.streamSubscribe",
      { ...watch, displayMode: "shared" },
      { sink },
    );
    expect(shared).toMatchObject({ displayMode: "shared", width: 1512, height: 982 });
    expect(shared.displayUnchanged).toBeUndefined();
    await expect(h.call("machineDesktop.streamSubscribe", { ...watch, displayMode: "shared" }, { sink }))
      .resolves.toMatchObject({ displayMode: "shared", displayUnchanged: true, width: 1512, height: 982 });
    await expect(h.call("machineDesktop.status", { sessionId }))
      .resolves.toMatchObject({ displayMode: "shared" });
    if (platform === "win32") {
      // The Windows helper's snapshot() omits `displayMode` on `physical.changed`;
      // an unlocked resize out of virtual mode still reverts status to shared.
      await resize();
      h.drivers[0]!.emit({ event: "physical.changed", width: 5120, height: 1440, scale: 1, locked: false });
      await expect(h.call("machineDesktop.status", { sessionId }))
        .resolves.toMatchObject({ displayMode: "shared", display: { width: 5120, height: 1440 } });
      await expect(h.call("machineDesktop.streamSubscribe", watch, { sink }))
        .resolves.toMatchObject({ displayMode: "shared", width: 5120, height: 1440 });
    } else {
      await resize();
    }
    await h.call("machineDesktop.streamUnsubscribe", { subscriptionId: "screen" });
    expect((await h.call<MachineDesktopSession>("machineDesktop.status", { sessionId })).displayMode).toBeUndefined();
    await vi.waitFor(() => expect(h.drivers[0]!.sent("physical.stream.stop")).toHaveLength(1));
    await expect(resize()).rejects.toThrow();
    expect(requests()).toHaveLength(4);
  });

  it.each(["darwin", "win32"] as const)("only allows a negotiated display drag on the controlling connection and clears it on disconnect (%s)", async (platform) => {
    writePhysicalConsent(adeDir, { control: true, expiresAtMs: null });
    for (const liveDrag of [false, true]) {
      const h = harness(platform, { hello: { liveDrag, inConsoleSession: true } });
      const { sessionId } = await h.start();
      const sink: MacDesktopSyncStreamSink = { connectionId: "conn-a", sendRecord: () => true, sendEnded: () => {}, pendingBytes: () => 0 };
      const reply = await h.call<{ liveDrag?: boolean }>("machineDesktop.streamSubscribe",
        { sessionId, subscriptionId: "drag" }, { sink });
      expect(reply.liveDrag === true).toBe(liveDrag);
      const driver = h.drivers[0]!;
      const input = (kind: string, x: number, connectionId = "conn-a", modifiers: string[] = []) =>
        h.call("machineDesktop.input", { sessionId, call: { kind, args: { controllerId: "tab", x, y: 40, button: "left", modifiers } } }, { connectionId });
      await h.call("machineDesktop.takeControl", { sessionId, controllerId: "tab" });
      if (liveDrag) {
        await expect(input("mouseDown", 10, "conn-b")).rejects.toMatchObject({ code: "MACHINE_DESKTOP_LEASE_HELD" });
        await expect(input("mouseDown", 10, "conn-a", ["cmd"])).rejects.toMatchObject({ code: "MACHINE_DESKTOP_INVALID_ARGS" });
        await input("mouseDown", 10);
        await input("move", 20);
        await input("mouseUp", 30);
        await input("mouseDown", 40);
        expect(driver.sent("physical.input").map(({ fields }) => [fields.kind, fields.x])).toEqual([
          ["mouseDown", 10], ["move", 20], ["mouseUp", 30], ["mouseDown", 40],
        ]);
      } else {
        await expect(input("mouseDown", 10)).rejects.toMatchObject({ code: "MACHINE_DESKTOP_INVALID_ARGS" });
        expect(driver.sent("physical.input")).toHaveLength(0);
      }
      h.host.releaseConnection("conn-a");
      expect(driver.sent("physical.lease.clear")).toHaveLength(1);
      await h.host.dispose();
    }
  });

  it("only hides the captured pointer for a sole controlling subscriber and restores it on release", async () => {
    writePhysicalConsent(adeDir, { control: true, expiresAtMs: null });
    const h = harness("darwin", { hello: { canSetCursor: true } });
    const { sessionId } = await h.start();
    const driver = h.drivers[0]!;
    const watch = (connectionId: string, localCursor?: boolean) => {
      const sink: MacDesktopSyncStreamSink = { connectionId, sendRecord: () => true, sendEnded: () => {}, pendingBytes: () => 0 };
      return h.call("machineDesktop.streamSubscribe",
        { sessionId, subscriptionId: "s", controllerId: "tab", localCursor }, { sink, connectionId });
    };
    const visible = () => driver.sent("physical.stream.cursor").map(({ fields }) => fields.visible);
    await expect(watch("conn-a")).resolves.toMatchObject({ canSetCursor: true, orderedInput: true });
    await expect(watch("conn-a", true)).rejects.toMatchObject({ code: "MACHINE_DESKTOP_LEASE_REQUIRED" });
    await h.call("machineDesktop.takeControl", { sessionId, controllerId: "tab" });
    await watch("conn-a", true);
    expect(visible()).toEqual([false]);
    await watch("conn-b");
    await expect(watch("conn-b", true)).rejects.toMatchObject({ code: "MACHINE_DESKTOP_LEASE_HELD" });
    expect(visible()).toEqual([false, true]);
    await h.call("machineDesktop.streamUnsubscribe", { subscriptionId: "s" }, { connectionId: "conn-b" });
    await watch("conn-a", true);
    expect(visible()).toEqual([false, true, false]);
    await h.call("machineDesktop.returnControl", { sessionId, controllerId: "tab" });
    expect(visible()).toEqual([false, true, false, true]);
    await h.host.dispose();
  });

  it.each(["darwin", "win32"] as const)("isolates system audio by live connection, leaving video sequence and other viewers intact (%s)", async (platform) => {
    writePhysicalConsent(adeDir, { control: true, systemAudio: true, expiresAtMs: null });
    const h = harness(platform, { hello: { inConsoleSession: true } });
    const { sessionId } = await h.start();
    const driver = h.drivers[0]!;
    const watch = (connectionId: string) => {
      const records: string[] = [];
      const sink: MacDesktopSyncStreamSink = {
        connectionId,
        sendRecord: r => { records.push(r.kind + r.seq); return true; },
        sendEnded: () => {},
        pendingBytes: () => 0,
      };
      const subscribe = (systemAudioEnabled?: boolean) => h.call("machineDesktop.streamSubscribe",
        { sessionId, subscriptionId: "same-id", systemAudioEnabled }, { sink, connectionId });
      return { records, subscribe };
    };
    const a = watch("conn-a"), b = watch("conn-b");
    await a.subscribe();
    await expect(b.subscribe(true)).rejects.toMatchObject({ code: expect.any(String) });
    await b.subscribe();
    driver.video(encodeVideoRecord(VIDEO_RECORD_TYPE_CONFIG, Buffer.from("{}")));
    driver.video(encodeVideoRecord(VIDEO_RECORD_TYPE_ACCESS_UNIT, Buffer.of(1), { keyframe: true }));
    const packet = encodeVideoRecord(VIDEO_RECORD_TYPE_SYSTEM_AUDIO, Buffer.of(1, 2));
    driver.video(packet);
    await a.subscribe(true);
    driver.video(packet.subarray(0, 5));
    driver.video(packet.subarray(5));
    driver.video(encodeVideoRecord(VIDEO_RECORD_TYPE_ACCESS_UNIT, Buffer.of(2)));
    expect(a.records.filter(x => x.startsWith("audio"))).toEqual(["audio0"]);
    expect(a.records.filter(x => !x.startsWith("audio"))).toEqual(b.records);
    expect(b.records).toHaveLength(3);
    await b.subscribe(true);
    await a.subscribe(false);
    const lock = (locked: boolean) => driver.emit({ event: "physical.changed", width: 1512, height: 982, locked });
    lock(true);
    driver.video(packet);
    expect(b.records).toHaveLength(3);
    lock(false);
    driver.video(packet);
    expect(a.records).toHaveLength(4);
    expect(b.records.at(-1)).toBe("audio0");
    expect(driver.sent("physical.stream.audio")).toHaveLength(1);
    h.host.releaseConnection("conn-b");
    await vi.waitFor(() => expect(driver.sent("physical.stream.audio").map(x => x.fields.enabled)).toEqual([true, false]));
    driver.video(packet);
    expect(b.records).toHaveLength(4);
    h.host.releaseConnection("conn-a");
  });

  it("drops delayed and split pictures across a PC lock and resumes at a fresh keyframe", async () => {
    writePhysicalConsent(adeDir, { control: true, expiresAtMs: null });
    const h = harness("win32", { hello: { inConsoleSession: true } });
    const { sessionId } = await h.start();
    const driver = h.drivers[0]!;
    const frames: number[] = [];
    let pending = 0;
    let acknowledge: (id: number) => boolean = () => false;
    let receipt = 0;
    const sink: MacDesktopSyncStreamSink = {
      connectionId: "conn-a", pendingBytes: () => pending, sendEnded: () => {},
      registerAckHandler: (_, handler) => { acknowledge = handler; return () => {}; },
      sendRecord(record) {
        if (record.kind === "frame") frames.push(Buffer.from(record.data, "base64").readUInt8(0));
        receipt = record.ackId ?? 0;
        return true;
      },
    };
    await h.call("machineDesktop.streamSubscribe", { sessionId, subscriptionId: "pc", acknowledgements: true }, { sink });
    const lock = (locked: boolean) => driver.emit({ event: "physical.changed", width: 1512, height: 982, locked });
    const frame = (value: number, keyframe = true) =>
      encodeVideoRecord(VIDEO_RECORD_TYPE_ACCESS_UNIT, Buffer.of(value), { keyframe });
    driver.video(encodeVideoRecord(VIDEO_RECORD_TYPE_CONFIG, Buffer.from("{}")));
    driver.video(frame(1));
    pending = 4 * 1024 * 1024;
    driver.video(frame(2));
    expect(frames).toEqual([1]);
    lock(true);
    pending = 0;
    expect(acknowledge(receipt)).toBe(true);
    driver.video(frame(3));
    const split = frame(4);
    driver.video(split.subarray(0, 5));
    lock(false);
    driver.video(split.subarray(5, 8));
    driver.video(Buffer.concat([split.subarray(8), frame(5, false), frame(6), frame(7, false)]));
    expect(frames).toEqual([1, 6, 7]);
    h.host.releaseConnection("conn-a");
  });

  it("keeps legacy grants and windows silent and stops audio on revocation", async () => {
    for (const [target, audio] of [[{ type: "window", id: 42 }, true], [TARGET, false], [TARGET, true]] as const) {
      writePhysicalConsent(adeDir, { control: true, systemAudio: audio, expiresAtMs: null });
      const h = harness();
      const { sessionId } = await h.call<MachineDesktopSession>("machineDesktop.start", { kind: "physical", target });
      const driver = h.drivers[0]!;
      const records: string[] = [];
      const sink: MacDesktopSyncStreamSink = {
        connectionId: "conn-a", sendRecord: r => { records.push(r.kind); return true; },
        sendEnded: () => {}, pendingBytes: () => 0,
      };
      const args = { sessionId, subscriptionId: "audio-test" };
      await h.call("machineDesktop.streamSubscribe", args, { sink });
      const unmute = h.call("machineDesktop.streamSubscribe", { ...args, systemAudioEnabled: true }, { sink });
      if (target.type === "window" || !audio) {
        await expect(unmute).rejects.toMatchObject({ code: expect.any(String) });
        expect(driver.sent("physical.stream.audio")).toHaveLength(0);
      } else {
        await unmute;
        clearPhysicalConsent(adeDir);
      }
      driver.video(encodeVideoRecord(VIDEO_RECORD_TYPE_SYSTEM_AUDIO, Buffer.of(1, 2)));
      expect(records).toEqual([]);
      h.host.releaseConnection("conn-a");
      await h.host.dispose();
    }
  });

  it("captures only while someone watches, and starts a late viewer on a keyframe", async () => {
    writePhysicalConsent(adeDir, { control: false, expiresAtMs: null });
    const h = harness();
    const { sessionId } = await h.start();
    const driver = h.drivers[0]!;
    expect(driver.sent("physical.stream.start")).toHaveLength(0);
    const watch = async (connectionId: string) => {
      const kinds: string[] = [];
      const sink = {
        connectionId,
        sendRecord: (record: { kind: string; keyframe?: boolean }) => { kinds.push(record.keyframe ? "keyframe" : record.kind); return true; },
        sendEnded: () => {},
        pendingBytes: () => 0,
      } as unknown as MacDesktopSyncStreamSink;
      await h.call("machineDesktop.streamSubscribe", { sessionId, subscriptionId: "s" }, { sink, connectionId });
      return kinds;
    };
    const frame = (keyframe: boolean) => driver.video(encodeVideoRecord(VIDEO_RECORD_TYPE_ACCESS_UNIT, Buffer.from([1]), { keyframe }));
    const first = await watch("conn-a");
    driver.video(encodeVideoRecord(VIDEO_RECORD_TYPE_CONFIG, Buffer.from("{\"codec\":\"avc1.4d0028\"}")));
    frame(true);
    frame(false);
    const second = await watch("conn-b");
    await vi.waitFor(() => expect(second).toEqual(["config"]));
    frame(false);
    frame(true);
    expect(first).toEqual(["config", "keyframe", "frame", "frame", "keyframe"]);
    expect(second).toEqual(["config", "keyframe"]);
    expect(driver.sent("physical.stream.start")).toHaveLength(1);
    h.host.releaseConnection("conn-a");
    h.host.releaseConnection("conn-b");
    await vi.waitFor(() => expect(driver.sent("physical.stream.stop")).toHaveLength(1));
  });
});
