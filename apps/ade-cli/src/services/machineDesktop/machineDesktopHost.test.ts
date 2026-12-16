import { describe, expect, it, vi } from "vitest";

import type { MacDesktopDisplay, MacDesktopEventPayload, MacDesktopStatus, MacDesktopWindow } from "../../../../desktop/src/shared/types/macDesktop";
import type { MacDesktopSyncStreamSink } from "../../../../desktop/src/main/services/macDesktop/macDesktopSyncStream";
import { createMachineDesktopHost, type MachineDesktopSeat, type MachineDesktopStreamFanout } from "./machineDesktopHost";
import { runMachineDesktopRemoteCommand } from "./machineDesktopRemoteCommands";

/**
 * Machine Desktop isolation contracts, through the sync command seam the two
 * ingresses call (`runMachineDesktopRemoteCommand`): who may call, that only a
 * private seat ever starts (never the physical screen), that input needs the
 * caller's own lease on its own socket and stays on the session's display,
 * and that a closed socket gives control back at once. The computer's own screen
 * is `machineDesktopPhysical.test.ts`.
 */

const PHONE = { pairingRecord: { peerPlatform: "iOS", peerDeviceType: "phone" } };
const ORIGIN = { x: 5000, y: 3000 };

function display(laneId: string, overrides: Partial<MacDesktopDisplay> = {}): MacDesktopDisplay {
  return {
    laneId,
    displayId: 7,
    name: "DAEX · desktop",
    mode: "virtual",
    width: 1440,
    height: 900,
    scale: 2,
    origin: ORIGIN,
    createdAt: new Date(0).toISOString(),
    windowCount: 0,
    lastActivityAt: new Date(0).toISOString(),
    ...overrides,
  };
}

function harness(options: {
  platform?: NodeJS.Platform;
  displayOverrides?: Partial<MacDesktopDisplay>;
  statusOverrides?: Partial<MacDesktopStatus>;
  windows?: (laneId: string) => MacDesktopWindow[];
  /** Holds every seat start until it resolves. */
  startGate?: Promise<void>;
} = {}) {
  const listeners = new Set<(event: MacDesktopEventPayload) => void>();
  let clock = 1_000_000;
  let sweep: (() => void) | null = null;
  let ids = 0;
  const leaseFor = (laneId: string, holderId: string) => ({
    laneId,
    holder: "user" as const,
    holderId,
    holderLabel: "Phone",
    grantedAt: new Date(clock).toISOString(),
    expiresAt: new Date(clock + 30_000).toISOString(),
  });
  const seat = {
    getStatus: vi.fn(async () => ({ supported: true, unsupportedReason: null, permissions: { screenRecording: "granted", accessibility: "granted" } }) as unknown as MacDesktopStatus),
    start: vi.fn(async (args: { laneId: string }) => {
      await options.startGate;
      return {
      supported: true,
      display: display(args.laneId, options.displayOverrides),
      ...options.statusOverrides,
      } as unknown as MacDesktopStatus;
    }),
    startWithInitialSize: vi.fn(async (args: { laneId: string }, size: { width: number; height: number }) => ({
      supported: true,
      display: display(args.laneId, { ...size, ...options.displayOverrides }),
      ...options.statusOverrides,
    }) as unknown as MacDesktopStatus),
    stop: vi.fn(async () => ({ stopped: true, releasedWindows: 0, appsLeftOpen: [] })),
    getDisplay: vi.fn(),
    listWindows: vi.fn(async (args?: { laneId?: string | null }) => options.windows?.(args?.laneId ?? "") ?? []),
    open: vi.fn(async () => ({})),
    closeWindow: vi.fn(async () => ({})),
    takeControl: vi.fn(async (args: { laneId: string; controllerId: string }) => leaseFor(args.laneId, args.controllerId)),
    returnControl: vi.fn(async () => null),
    renewLease: vi.fn(async (args: { laneId: string; holderId: string }) => leaseFor(args.laneId, args.holderId)),
    click: vi.fn(async () => ({ ok: true })),
    move: vi.fn(async () => ({ ok: true })),
    scroll: vi.fn(async () => ({ ok: true })),
    type: vi.fn(async () => ({ ok: true })),
    press: vi.fn(async () => ({ ok: true })),
    drag: vi.fn(async () => ({ ok: true })),
    pointerButton: vi.fn(async () => ({ ok: true })),
    releaseInput: vi.fn(async () => ({ ok: true })),
    subscribe: vi.fn((listener: (event: MacDesktopEventPayload) => void) => {
      listeners.add(listener);
      return () => listeners.delete(listener);
    }),
    dispose: vi.fn(),
  };
  const stream = {
    subscribe: vi.fn(async () => ({ ok: true, width: 1440, height: 900, codec: "avc1" })),
    unsubscribe: vi.fn(() => ({ ok: true })),
    releaseConnection: vi.fn(),
    dispose: vi.fn(),
  };
  const host = createMachineDesktopHost({
    platform: options.platform ?? "darwin",
    createSeat: () => seat as unknown as MachineDesktopSeat,
    createStream: () => stream as unknown as MachineDesktopStreamFanout,
    logger: { info: () => {}, warn: () => {} },
    now: () => clock,
    setInterval: (callback) => {
      sweep = callback;
      return 1;
    },
    clearInterval: () => {
      sweep = null;
    },
    idleTimeoutMs: 60_000,
    maxSessions: 2,
    newSessionId: () => `mdesk-${(++ids).toString(16).padStart(16, "0")}`,
  });
  const call = (
    action: Parameters<typeof runMachineDesktopRemoteCommand>[1],
    payload: Record<string, unknown> = {},
    context: Partial<Parameters<typeof runMachineDesktopRemoteCommand>[3]> = {},
  ) => runMachineDesktopRemoteCommand(host, action, payload, {
    peer: PHONE,
    connectionId: "conn-a",
    deviceId: "phone-1",
    ...context,
  });
  return {
    host,
    seat,
    stream,
    call,
    emit: (event: MacDesktopEventPayload) => listeners.forEach((listener) => listener(event)),
    advance: (ms: number) => {
      clock += ms;
    },
    runSweep: () => sweep?.(),
  };
}

async function startedSession(h: ReturnType<typeof harness>) {
  return (await h.call("machineDesktop.start", { label: "Remote" })) as { sessionId: string };
}

describe("machine desktop callers", () => {
  it("refuses every peer that is not the owner's paired phone or browser, before touching the seat", async () => {
    const h = harness();
    const refusals = [
      { pairingRecord: null },
      { pairingRecord: { peerPlatform: "macOS", peerDeviceType: "desktop" } },
      { pairingRecord: { peerPlatform: "iOS", peerDeviceType: "phone" }, laneShareGuest: true },
    ];
    for (const peer of refusals) {
      await expect(h.call("machineDesktop.start", {}, { peer })).rejects.toMatchObject({ code: "forbidden_command" });
      await expect(h.call("machineDesktop.capabilities", {}, { peer })).rejects.toMatchObject({ code: "forbidden_command" });
    }
    expect(h.seat.start).not.toHaveBeenCalled();
    expect(h.seat.getStatus).not.toHaveBeenCalled();
  });
});

describe("machine desktop seats", () => {
  it("never falls back to a seat for the physical screen when this computer has no backend for it", async () => {
    const h = harness();
    await expect(h.call("machineDesktop.start", { kind: "physical", target: { type: "display", id: 1 } }))
      .rejects.toMatchObject({ code: "MACHINE_DESKTOP_PHYSICAL_UNSUPPORTED" });
    expect(h.seat.start).not.toHaveBeenCalled();
  });

  it("stops and refuses a Mac session that is not a private virtual display", async () => {
    for (const options of [
      { displayOverrides: { mode: "offscreen-region" as const } },
      { statusOverrides: { cloudMac: true } },
    ]) {
      const h = harness(options);
      await expect(startedSession(h)).rejects.toMatchObject({ code: "MACHINE_DESKTOP_UNSUPPORTED" });
      expect(h.seat.stop).toHaveBeenCalledTimes(1);
      expect((await h.call("machineDesktop.list")) as { sessions: unknown[] }).toEqual({ sessions: [] });
    }
  });

  it("asks Windows for the private seat only and refuses the user's main desktop", async () => {
    const h = harness({ platform: "win32", displayOverrides: { seatMode: "shared" } });
    await expect(startedSession(h)).rejects.toMatchObject({ code: "MACHINE_DESKTOP_UNSUPPORTED" });
    expect(h.seat.start).toHaveBeenCalledWith(expect.objectContaining({ seatMode: "private", sharedDesktopConsent: false }));
    expect(h.seat.stop).toHaveBeenCalledTimes(1);
  });

  it("starts a fitted size through the seat's sized start: unattended, on Windows' private seat only", async () => {
    const h = harness({ platform: "win32", displayOverrides: { seatMode: "private", scale: 1 } });
    const fit = { width: 1180, height: 820 };
    for (const payload of [
      { resolution: "fit", fit: { width: 1181, height: 820 } },
      { resolution: "fit", fit: { width: 958, height: 820 } },
      { resolution: "fit", fit: { width: 1180, height: 1442 } },
      { resolution: "fit", fit: { width: "1180", height: 820 } },
      { resolution: "fit" },
      { resolution: "1080p", fit },
    ]) {
      await expect(h.call("machineDesktop.start", payload)).rejects.toMatchObject({ code: "MACHINE_DESKTOP_INVALID_ARGS" });
    }
    expect(h.seat.startWithInitialSize).not.toHaveBeenCalled();
    const session = (await h.call("machineDesktop.start", { resolution: "fit", fit: { width: 960, height: 1440 } })) as { sessionId: string };
    expect(h.seat.startWithInitialSize).toHaveBeenCalledWith(
      { laneId: session.sessionId, laneName: expect.any(String), seatMode: "private", sharedDesktopConsent: false },
      { width: 960, height: 1440 },
      { unattended: true },
    );
    expect(session).toMatchObject({ display: { width: 960, height: 1440 } });
    expect(h.seat.start).not.toHaveBeenCalled();
    // No saved password: refused with the code a client branches on, and nothing left running.
    h.seat.startWithInitialSize.mockRejectedValueOnce(Object.assign(
      new Error("WINDOWS_DESKTOP_SETUP_REQUIRED: This PC's private screen needs a sign-in at the PC first."),
      { code: "WINDOWS_DESKTOP_SETUP_REQUIRED" },
    ));
    await expect(h.call("machineDesktop.start", { resolution: "fit", fit }))
      .rejects.toMatchObject({ code: "MACHINE_DESKTOP_SETUP_REQUIRED", message: "This PC's private screen needs a sign-in at the PC first." });
    expect(h.seat.stop).toHaveBeenCalledTimes(1);
    // A seat with no sized start is refused before any display is made.
    const older = harness();
    delete (older.seat as Partial<typeof older.seat>).startWithInitialSize;
    await expect(older.call("machineDesktop.start", { resolution: "fit", fit })).rejects.toMatchObject({ code: "MACHINE_DESKTOP_FIT_UNSUPPORTED" });
    expect(older.seat.start).not.toHaveBeenCalled();
  });

  it("reads a cold Linux or Windows seat once with its helper up, never starting a display", async () => {
    const base = { supported: true, unsupportedReason: null, permissions: {} };
    const cases = [
      { platform: "linux" as const, warm: { linuxDesktop: { missing: ["xvfb"] }, seat: { setupDone: false, nextStep: "install" } }, expected: { setupRequired: true } },
      { platform: "win32" as const, warm: { windowsDesktop: { passwordSaved: true } }, expected: { fitSupported: true } },
    ];
    for (const { platform, warm, expected } of cases) {
      const h = harness({ platform });
      h.seat.getStatus.mockImplementation((async (args?: { startDriver?: boolean }) =>
        (args?.startDriver === false ? base : { ...base, ...warm })) as unknown as typeof h.seat.getStatus);
      expect(((await h.call("machineDesktop.capabilities")) as { private: object }).private).toMatchObject(expected);
      expect(h.seat.getStatus.mock.calls).toEqual([[{ startDriver: false }], []]);
      expect(h.seat.start).not.toHaveBeenCalled();
      expect(h.seat.startWithInitialSize).not.toHaveBeenCalled();
    }
  });

  it("lists and closes only the session's own windows", async () => {
    const h = harness({
      windows: (laneId) => [
        { id: 1, laneId, appName: "Terminal", title: "zsh" },
        { id: 2, laneId: "lane-of-a-project", appName: "Mail", title: "Inbox" },
      ] as unknown as MacDesktopWindow[],
    });
    const { sessionId } = await startedSession(h);
    expect(await h.call("machineDesktop.windows", { sessionId })).toEqual({ windows: [{ id: 1, appName: "Terminal", title: "zsh" }] });
    expect(h.seat.listWindows).toHaveBeenCalledWith({ laneId: sessionId });
    await expect(h.call("machineDesktop.closeWindow", { sessionId, windowId: 2 })).rejects.toMatchObject({ code: "MACHINE_DESKTOP_INVALID_ARGS" });
    expect(h.seat.closeWindow).not.toHaveBeenCalled();
  });

  it("holds at most the session limit, and the idle backstop ends an unwatched session", async () => {
    const h = harness();
    const { sessionId } = await startedSession(h);
    await startedSession(h);
    await expect(startedSession(h)).rejects.toMatchObject({ code: "MACHINE_DESKTOP_SESSION_LIMIT" });
    h.advance(61_000);
    h.runSweep();
    await vi.waitFor(() => expect(h.seat.stop).toHaveBeenCalledTimes(2));
    expect(await h.call("machineDesktop.status", { sessionId })).toMatchObject({ state: "ended", endedReason: "idle" });
  });
});

describe("machine desktop lifecycle", () => {
  it("leaves no desktop running when the brain shuts down during a start, and takes no new one", async () => {
    let open: () => void = () => {};
    const h = harness({ startGate: new Promise<void>((resolve) => { open = resolve; }) });
    const starting = startedSession(h);
    await vi.waitFor(() => expect(h.seat.start).toHaveBeenCalledTimes(1));
    const disposed = h.host.dispose();
    await expect(startedSession(h)).rejects.toMatchObject({ code: "MACHINE_DESKTOP_UNSUPPORTED" });
    open();
    await expect(starting).rejects.toMatchObject({ code: "MACHINE_DESKTOP_UNSUPPORTED" });
    await disposed;
    expect(h.seat.stop).toHaveBeenCalledWith({ laneId: "mdesk-0000000000000001" });
    expect(h.host.list({ connectionId: "conn-a", deviceId: null })).toEqual({ sessions: [] });
    expect(h.seat.start).toHaveBeenCalledTimes(1);
  });
});

describe("machine desktop input", () => {
  it("needs the caller's own live lease on its own socket", async () => {
    const h = harness();
    const { sessionId } = await startedSession(h);
    const click = { sessionId, call: { kind: "click", args: { controllerId: "tab-1", x: 10, y: 10 } } };
    await expect(h.call("machineDesktop.input", click)).rejects.toMatchObject({ code: "MACHINE_DESKTOP_LEASE_REQUIRED" });
    await h.call("machineDesktop.takeControl", { sessionId, controllerId: "tab-1" });
    // The same token on another socket is someone else.
    await expect(h.call("machineDesktop.input", click, { connectionId: "conn-b" }))
      .rejects.toMatchObject({ code: "MACHINE_DESKTOP_LEASE_HELD" });
    await h.call("machineDesktop.input", click);
    expect(h.seat.click).toHaveBeenCalledTimes(1);
    // Past the lease's deadline without a renewal, input stops.
    h.advance(31_000);
    await expect(h.call("machineDesktop.input", click)).rejects.toMatchObject({ code: "MACHINE_DESKTOP_LEASE_REQUIRED" });
  });

  it("keeps points on the session's display and forwards only whitelisted fields", async () => {
    const h = harness();
    const { sessionId } = await startedSession(h);
    await h.call("machineDesktop.takeControl", { sessionId, controllerId: "tab-1" });
    await expect(h.call("machineDesktop.input", { sessionId, call: { kind: "click", args: { controllerId: "tab-1", x: 1441, y: 10 } } }))
      .rejects.toMatchObject({ code: "MACHINE_DESKTOP_POINT_OUTSIDE" });
    await expect(h.call("machineDesktop.input", { sessionId, call: { kind: "drag", args: { controllerId: "tab-1", from: { x: 1, y: 1 }, to: { x: -5, y: 1 } } } }))
      .rejects.toMatchObject({ code: "MACHINE_DESKTOP_POINT_OUTSIDE" });
    await h.call("machineDesktop.input", {
      sessionId,
      call: {
        kind: "click",
        args: {
          controllerId: "tab-1", x: 100, y: 50,
          laneId: "lane-of-a-project", chatSessionId: "chat-1", holderId: "agent", homeX: 0, homeY: 0,
        },
      },
    });
    const forwarded = (h.seat.click.mock.calls as unknown as Array<[Record<string, unknown>]>)[0]![0];
    expect(forwarded).toEqual({
      x: ORIGIN.x + 100,
      y: ORIGIN.y + 50,
      button: "left",
      count: 1,
      mode: "real",
      laneId: sessionId,
      controllerId: "machine:conn-a:tab-1",
      silent: true,
    });
  });

  it("holds a press only on a Mac's private desktop, and lifts it before a stop", async () => {
    const h = harness();
    const { sessionId } = await startedSession(h);
    await h.call("machineDesktop.takeControl", { sessionId, controllerId: "tab-1" });
    const held = (kind: string, args: Record<string, unknown> = {}) =>
      h.call("machineDesktop.input", { sessionId, call: { kind, args: { controllerId: "tab-1", x: 10, y: 20, ...args } } });
    expect((await h.call("machineDesktop.capabilities")) as { inputKinds: string[] }).toMatchObject({
      inputKinds: expect.arrayContaining(["mouseDown", "mouseUp"]),
    });
    await held("mouseDown", { modifiers: ["opt", "cmd"], laneId: "lane-of-a-project", local: true });
    expect(h.seat.pointerButton).toHaveBeenCalledWith({
      x: ORIGIN.x + 10, y: ORIGIN.y + 20, button: "left", modifiers: ["option", "cmd"], state: "down",
      laneId: sessionId, controllerId: "machine:conn-a:tab-1", silent: true,
    });
    await expect(held("mouseUp", { x: 1441 })).rejects.toMatchObject({ code: "MACHINE_DESKTOP_POINT_OUTSIDE" });
    await h.call("machineDesktop.stop", { sessionId });
    expect(h.seat.releaseInput).toHaveBeenCalledWith({ laneId: sessionId, controllerId: "machine:conn-a:tab-1", silent: true });
    expect(h.seat.releaseInput.mock.invocationCallOrder[0]!).toBeLessThan(h.seat.stop.mock.invocationCallOrder[0]!);

    // Elsewhere the kind is refused by name, so the phone sends one atomic drag.
    const windows = harness({ platform: "win32", displayOverrides: { seatMode: "private" } });
    const other = await startedSession(windows);
    expect(((await windows.call("machineDesktop.capabilities")) as { inputKinds: string[] }).inputKinds).not.toContain("mouseDown");
    await expect(windows.call("machineDesktop.input", { sessionId: other.sessionId, call: { kind: "mouseDown", args: { controllerId: "tab-1", x: 1, y: 1 } } }))
      .rejects.toMatchObject({ code: "MACHINE_DESKTOP_INVALID_ARGS", message: "input does not support 'mouseDown'." });
    expect(windows.seat.pointerButton).not.toHaveBeenCalled();
  });

  it("lets a desktop go idle when its viewer disconnects while the stream starts", async () => {
    const h = harness();
    const { sessionId } = await startedSession(h);
    const sink = { connectionId: "conn-a", sendRecord: () => true, sendEnded: () => {}, pendingBytes: () => 0 };
    h.stream.subscribe.mockImplementationOnce(async () => {
      // The fan-out releases its pending owner but still returns the start result.
      h.host.releaseConnection("conn-a");
      return { ok: true, width: 1440, height: 900, codec: "avc1" };
    });
    await h.call("machineDesktop.streamSubscribe", { sessionId, subscriptionId: "pending" }, { sink });
    const status = () => h.call("machineDesktop.status", { sessionId }, { connectionId: "conn-b" });
    expect(await status()).toMatchObject({ state: "running", viewers: 0 });
    h.advance(61_000);
    h.runSweep();
    await vi.waitFor(() => expect(h.seat.stop).toHaveBeenCalledTimes(1));
    expect(await status()).toMatchObject({ state: "ended", endedReason: "idle" });
  });

  it("gives control back and ends streams the moment the socket closes", async () => {
    const h = harness();
    const { sessionId } = await startedSession(h);
    const sink = { connectionId: "conn-a", sendRecord: () => true, sendEnded: () => {}, pendingBytes: () => 0 } as MacDesktopSyncStreamSink;
    await h.call("machineDesktop.streamSubscribe", { sessionId, subscriptionId: "sub-1" }, { sink });
    await h.call("machineDesktop.takeControl", { sessionId, controllerId: "tab-1" });
    expect(await h.call("machineDesktop.status", { sessionId })).toMatchObject({ viewers: 1, controller: { held: true, byYou: true } });
    h.host.releaseConnection("conn-a");
    expect(h.stream.releaseConnection).toHaveBeenCalledWith("conn-a");
    expect(h.seat.returnControl).toHaveBeenCalledWith({ laneId: sessionId, controllerId: "machine:conn-a:tab-1" });
    expect(await h.call("machineDesktop.status", { sessionId }, { connectionId: "conn-b" }))
      .toMatchObject({ state: "running", viewers: 0, controller: { held: false } });
  });
});
