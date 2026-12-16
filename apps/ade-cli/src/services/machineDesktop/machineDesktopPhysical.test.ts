import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { encodeVideoRecord } from "../../../../desktop/src/main/services/media/videoRecords";
import type { MacDesktopSyncStreamSink } from "../../../../desktop/src/main/services/macDesktop/macDesktopSyncStream";
import { VIDEO_RECORD_TYPE_ACCESS_UNIT, VIDEO_RECORD_TYPE_CONFIG } from "../../../../desktop/src/shared/types/videoRecords";
import type { MachineDesktopCapabilities, MachineDesktopSession } from "../../../../desktop/src/shared/types/machineDesktop";
import { runShareScreen } from "../../commands/shareScreen";
import { createMachineDesktopHost } from "./machineDesktopHost";
import { createMachineDesktopPhysical } from "./machineDesktopPhysical";
import { clearPhysicalConsent, physicalConsentPath, readPhysicalConsent, writePhysicalConsent } from "./machineDesktopPhysicalConsent";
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

function fakeDriver() {
  const events: Array<(event: PhysicalDriverEvent) => void> = [];
  const exits: Array<() => void> = [];
  const videos: Array<(chunk: Buffer) => void> = [];
  const requests: Array<{ op: string; fields: Record<string, unknown> }> = [];
  const driver: PhysicalDriver = {
    request: vi.fn(async (op: string, fields: Record<string, unknown> = {}) => {
      requests.push({ op, fields });
      if (op === "physical.hello") return { protocol: 1, permissions: { screenRecording: "granted", accessibility: "granted" }, locked: false };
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

function harness(platform: NodeJS.Platform = "darwin", options: { onWatchStarted?: () => void } = {}) {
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
      available: () => true,
      consent: () => readPhysicalConsent(adeDir),
      startDriver: async () => {
        const created = fakeDriver();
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

  it("stays unsupported off macOS even with a permission on disk", async () => {
    writePhysicalConsent(adeDir, { control: true, expiresAtMs: null });
    for (const platform of ["win32", "linux"] as const) {
      const h = harness(platform);
      await expect(h.start()).rejects.toMatchObject({ code: "MACHINE_DESKTOP_PHYSICAL_UNSUPPORTED" });
      expect((await h.call<MachineDesktopCapabilities>("machineDesktop.capabilities")).physical.supported).toBe(false);
      expect(h.drivers).toHaveLength(0);
    }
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

  it("sends input only for the lease holder's socket, target-local and whitelisted, and stops when the Mac locks", async () => {
    writePhysicalConsent(adeDir, { control: true, expiresAtMs: null });
    const h = harness();
    const { sessionId } = await h.start();
    const driver = h.drivers[0]!;
    const press = (args: Record<string, unknown>, context = {}) =>
      h.call("machineDesktop.input", { sessionId, call: { kind: "press", args: { controllerId: "tab", ...args } } }, context);
    await h.call("machineDesktop.takeControl", { sessionId, controllerId: "tab" });
    await expect(press({ key: "c" }, { connectionId: "conn-b" })).rejects.toMatchObject({ code: "MACHINE_DESKTOP_LEASE_HELD" });
    await expect(h.call("machineDesktop.takeControl", { sessionId, controllerId: "tab" }, { connectionId: "conn-b" })).rejects.toMatchObject({ code: "MACHINE_DESKTOP_LEASE_HELD" });
    await press({ key: "c", modifiers: ["opt", "cmd"], target: { type: "display", id: 2 }, laneId: "lane" });
    // The helper has no `fn`: sent on, the key would mean something else.
    await expect(press({ key: "c", modifiers: ["fn"] })).rejects.toMatchObject({ code: "MACHINE_DESKTOP_INVALID_ARGS" });
    await expect(h.call("machineDesktop.input", { sessionId, call: { kind: "click", args: { controllerId: "tab", x: 1513, y: 1 } } })).rejects.toMatchObject({ code: "MACHINE_DESKTOP_POINT_OUTSIDE" });
    expect(driver.sent("physical.input").map(({ fields }) => fields)).toEqual([
      { kind: "press", key: "c", modifiers: ["alt", "cmd"], holderId: "machine:conn-a:tab" },
    ]);
    driver.emit({ event: "physical.changed", width: 1512, height: 982, scale: 2, name: "Built-in", locked: true });
    await expect(press({ key: "c" })).rejects.toMatchObject({ code: "MACHINE_DESKTOP_LEASE_REQUIRED" });
    expect(await h.call("machineDesktop.status", { sessionId })).toMatchObject({ locked: true, controller: { held: false } });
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
