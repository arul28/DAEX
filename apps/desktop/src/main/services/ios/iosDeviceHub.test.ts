import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterAll, afterEach, describe, expect, it, vi } from "vitest";
import { createTestDirectoryLink } from "../../../test/symlinks";

import {
  IOS_SIMULATOR_OWNED_BY_OTHER_SESSION_CODE,
  type IosScreenElement,
  type IosScreenSnapshot,
  type IosSimulatorDevice,
  type IosSimulatorEventPayload,
  type IosSimulatorScreenshot,
} from "../../../shared/types/iosSimulator";
import { createIosDeviceHub, type IosDeviceHubDeps } from "./iosDeviceHub";
import { isLaunchedAppInFront } from "./iosDeviceTools";
import { createSimulatorPower } from "./simulatorPower";
import type { IosEventLogProcess } from "./iosEventLog";
import {
  buildLogPredicate,
  createIosEventLog,
  type IosEventLogDeps,
} from "./iosEventLog";

const UDID = "1B2C3D4E-0000-1111-2222-333344445555";
const OTHER_UDID = "9A8B7C6D-0000-1111-2222-333344445555";
/**
 * A second simulator, so a test can name a device the hub does not track.
 *
 * Built per call because the harness moves a device's state when it boots or
 * shuts one down, and a shared object would carry that into the next test.
 */
function otherDevice(): IosSimulatorDevice {
  return {
    udid: OTHER_UDID,
    name: "iPhone 17",
    state: "Shutdown",
    runtime: "iOS 26.0",
    isAvailable: true,
  };
}
const BUILD_ROOT = path.join(path.sep, "workspace", "lane-1");
const FIXED_NOW = new Date("2026-09-11T10:00:00.000Z");

type RecordedRun = { file: string; args: string[]; timeoutMs: number | undefined };

function makeElement(overrides: Partial<IosScreenElement> = {}): IosScreenElement {
  const frame = overrides.frame ?? { x: 10, y: 20, width: 100, height: 40 };
  return {
    id: "accessibility:0.1",
    source: "accessibility",
    layer: "accessibility",
    label: null,
    value: null,
    role: null,
    elementType: null,
    identifier: null,
    frame,
    pixelFrame: {
      x: frame.x * 2,
      y: frame.y * 2,
      width: frame.width * 2,
      height: frame.height * 2,
    },
    componentId: null,
    sourceFile: null,
    sourceLine: null,
    metadata: {},
    ...overrides,
  };
}

const CONTINUE_BUTTON = makeElement({ role: "button", label: "Continue" });

const SCREENSHOT: IosSimulatorScreenshot = {
  deviceUdid: UDID,
  dataUrl: "data:image/png;base64,AAAA",
  filePath: path.join(BUILD_ROOT, "screen.png"),
  width: 1170,
  height: 2532,
  capturedAt: FIXED_NOW.toISOString(),
};

function makeSnapshot(elements: IosScreenElement[]): IosScreenSnapshot {
  return {
    deviceUdid: UDID,
    capturedAt: FIXED_NOW.toISOString(),
    screenshot: SCREENSHOT,
    screen: { width: 390, height: 844, scale: 3 },
    elements,
    hitElement: null,
    providers: [{ source: "accessibility", available: true, elementCount: elements.length }],
    inspectorSnapshot: null,
  };
}

type Harness = {
  hub: ReturnType<typeof createIosDeviceHub>;
  runs: RecordedRun[];
  runArgs: () => string[][];
  /** Every tap and type, in the order the hub made them. */
  interactions: Array<{ kind: "tap" | "long-press" | "type"; detail: string; secure?: boolean }>;
  openSimulatorApp: ReturnType<typeof vi.fn>;
  events: IosSimulatorEventPayload[];
  writes: Array<{ filePath: string; contents: string }>;
  mkdirs: string[];
  /** Queues one snapshot per call; the last queued one repeats. */
  queueSnapshots: (snapshots: IosScreenSnapshot[]) => void;
  /** Puts one line on the running log stream. */
  emitLogLine: (line: string) => void;
  /** The predicate of every log stream the hub has spawned, in order. */
  logPredicates: Array<string | null>;
};

function createHarness(options: {
  device?: Partial<IosSimulatorDevice>;
  /** Devices `resolveDevice` can find besides the default one. */
  otherDevices?: IosSimulatorDevice[];
  elements?: IosScreenElement[];
  now?: () => Date;
  appSessionOwner?: string | null;
  /** The device the app session runs on, when a test sets an app owner. */
  appSessionDeviceUdid?: string | null;
  /** Sees every helper reset the power module sends. */
  resetHelperDevice?: (udid: string) => Promise<void>;
  /** What a `simctl` call prints; nothing when it answers undefined. */
  simctlOutput?: (args: string[]) => string | undefined;
  waitForForeground?: IosDeviceHubDeps["waitForForeground"];
} = {}): Harness {
  const runs: RecordedRun[] = [];
  /** One entry per spawned log stream, so a test can see what it filters on. */
  const logPredicates: Array<string | null> = [];
  let logLineHandler: ((line: string) => void) | null = null;
  const interactions: Array<{ kind: "tap" | "long-press" | "type"; detail: string; secure?: boolean }> = [];
  const events: IosSimulatorEventPayload[] = [];
  const writes: Array<{ filePath: string; contents: string }> = [];
  const mkdirs: string[] = [];
  let snapshots: IosScreenSnapshot[] = [makeSnapshot(options.elements ?? [CONTINUE_BUTTON])];

  const device: IosSimulatorDevice = {
    udid: UDID,
    name: "iPhone 17 Pro",
    state: "Shutdown",
    runtime: "iOS 26.0",
    isAvailable: true,
    ...options.device,
  };

  const openSimulatorApp = vi.fn();
  // The hub cannot see the app session, so the host tells it who holds one.
  // Tests that exercise the uninstall guard set this.
  const appSessionOwner = options.appSessionOwner ?? null;

  const catalog: IosSimulatorDevice[] = [device, ...(options.otherDevices ?? [])];

  const run: IosDeviceHubDeps["run"] = async (file, args, runOptions) => {
    runs.push({ file, args, timeoutMs: runOptions?.timeoutMs });
    // A booted device reports itself booted on the next read. Without that
    // the fixture would let a second open see a shut-down device, which is
    // the one state the ownership rules never have to deal with.
    if (file === "xcrun" && args[0] === "simctl" && (args[1] === "boot" || args[1] === "shutdown")) {
      const target = catalog.find((entry) => entry.udid === args[2]);
      if (target) target.state = args[1] === "boot" ? "Booted" : "Shutdown";
    }
    return { stdout: options.simctlOutput?.(args) ?? "", stderr: "" };
  };
  // The real power module over the fake `run`, so boot and shutdown land in
  // `runs` the way the service's would.
  const power = createSimulatorPower({
    run,
    waitForBootStatus: async (target) => {
      await run("xcrun", ["simctl", "bootstatus", target.udid, "-b"], { timeoutMs: 120_000 });
    },
    invalidateDeviceList: () => {},
    resetHelperDevice: async (udid) => {
      await options.resetHelperDevice?.(udid);
    },
    stopDeviceRecording: async () => {},
  });

  const deps: IosDeviceHubDeps = {
    bootDevice: (target) => power.bootDevice(target),
    powerOffDevice: (udid) => power.powerOffDevice(udid, "hub-power"),
    getAppSessionOwner: () => appSessionOwner,
    getAppSessionDeviceUdid: () => options.appSessionDeviceUdid ?? null,
    run,
    // A log stream the test drives by hand, so a case can put a line on the
    // wire without forking `simctl`.
    spawnLogStream: (_deviceUdid, predicate): IosEventLogProcess => {
      logPredicates.push(predicate);
      return {
        onLine: (handler) => { logLineHandler = handler; },
        onError: () => {},
        onExit: () => {},
        kill: () => { logLineHandler = null; },
      };
    },
    openSimulatorApp,
    resolveDevice: async (deviceUdid) => {
      if (!deviceUdid) return device;
      const found = catalog.find((entry) => entry.udid === deviceUdid);
      if (!found) throw new Error(`Simulator device ${deviceUdid} is not available.`);
      return found;
    },
    resolveControlDeviceUdid: async (deviceUdid) => deviceUdid ?? UDID,
    getScreenSnapshot: async () => {
      const next = snapshots.length > 1 ? snapshots.shift() : snapshots[0];
      if (!next) throw new Error("No snapshot queued.");
      return next;
    },
    // The real screenshot follows the device it is given, so the fixture does
    // too. A device-blind fixture hid every rule that compares the captured
    // device with something else.
    screenshot: async (args) => ({ ...SCREENSHOT, deviceUdid: args.deviceUdid ?? UDID }),
    tap: async ({ x, y }) => {
      interactions.push({ kind: "tap", detail: `${x},${y}` });
    },
    longPress: async ({ x, y, durationMs }) => {
      interactions.push({ kind: "long-press", detail: `${x},${y},${durationMs}` });
    },
    typeText: async ({ text, secure }) => {
      interactions.push({ kind: "type", detail: text, ...(secure !== undefined ? { secure } : {}) });
    },
    readElementAt: async () => null,
    ...(options.waitForForeground ? { waitForForeground: options.waitForForeground } : {}),
    resolveBuildRoot: async () => BUILD_ROOT,
    emit: (payload) => events.push(payload),
    logger: { info: () => {}, debug: () => {} },
    now: options.now ?? (() => FIXED_NOW),
    fileSystem: {
      mkdir: async (dir) => {
        mkdirs.push(dir);
      },
      writeFile: async (filePath, contents) => {
        writes.push({ filePath, contents });
      },
    },
  };

  const hub = createIosDeviceHub(deps);
  hubs.push(hub);

  return {
    hub,
    runs,
    runArgs: () => runs.map((run) => run.args),
    interactions,
    openSimulatorApp,
    events,
    writes,
    mkdirs,
    queueSnapshots: (next) => {
      snapshots = next;
    },
    emitLogLine: (line: string) => {
      expect(logLineHandler, "the log stream must be running").toBeTruthy();
      logLineHandler?.(line);
    },
    logPredicates,
  };
}

const hubs: Array<ReturnType<typeof createIosDeviceHub>> = [];

afterEach(() => {
  for (const hub of hubs.splice(0)) hub.dispose();
  vi.useRealTimers();
});

/* ------------------------------------------------------------------------- *
 * Device sessions
 * ------------------------------------------------------------------------- */

describe("iosDeviceHub relaunch", () => {
  const app = "com.example.demo";
  /** A simulator where the app runs as pid 41, and as 42 once launched again. */
  const simulator = (launchPrints: string) => {
    let pid: number | null = 41;
    return (args: string[]) => {
      if (args[1] === "terminate") pid = null;
      if (args[1] === "launch") {
        pid = 42;
        return launchPrints;
      }
      return args.includes("launchctl") && pid ? `${pid}\t0\tUIKitApplication:${app}[ab12][rb-legacy]\n` : undefined;
    };
  };

  it.each([`${app}: 42\n`, ""])("answers once the new process is in front, not the one it replaced (launch printed %j)", async (launchPrints) => {
    // Accessibility still names the old process, then nothing, then the new one.
    const front = [{ bundleId: app, pid: 41 }, null, { bundleId: "com.example.other", pid: 7 }, { bundleId: app, pid: 42 }];
    const { hub } = createHarness({
      device: { state: "Booted" },
      simctlOutput: simulator(launchPrints),
      waitForForeground: async (_udid, bundleId, pids) => {
        while (front.length && !isLaunchedAppInFront(front.shift()!, bundleId, pids));
      },
    });
    expect(await hub.relaunchApp({ bundleId: app })).toMatchObject({ running: true, pid: 42 });
    expect(front).toEqual([]);
    expect(isLaunchedAppInFront({ bundleId: app, pid: null }, app, { expectedPid: 42, previousPid: 41 })).toBe(false);
    expect(isLaunchedAppInFront({ bundleId: app, pid: null }, app, { expectedPid: 42, previousPid: null })).toBe(true);
    expect(isLaunchedAppInFront({ bundleId: app, pid: null }, app, { expectedPid: null, previousPid: 41 })).toBe(false);
  });

  it("still reports the relaunched app when the helper is missing or fails", async () => {
    for (const waitForForeground of [undefined, async () => { throw new Error("The helper timed out."); }]) {
      const { hub } = createHarness({ device: { state: "Booted" }, simctlOutput: simulator(`${app}: 42\n`), waitForForeground });
      expect(await hub.relaunchApp({ bundleId: app })).toMatchObject({ running: true, pid: 42 });
    }
  });

  it("gives up early on the old pid, and relaunches without it", async () => {
    const prints = simulator("");
    let lookups = 0;
    const waited: unknown[] = [];
    const { hub, runs } = createHarness({
      device: { state: "Booted" },
      simctlOutput: (args) => {
        if (args.includes("launchctl") && lookups++ === 0) throw new Error("simctl timed out.");
        return prints(args);
      },
      waitForForeground: async (_udid, _bundleId, pids) => { waited.push(pids); },
    });
    expect(await hub.relaunchApp({ bundleId: app })).toMatchObject({ running: true, pid: 42 });
    expect(waited).toEqual([{ expectedPid: null, previousPid: null }]);
    expect(runs.find((run) => run.args.includes("launchctl"))!.timeoutMs).toBeLessThanOrEqual(2_000);
  });
});

describe("iosDeviceHub device sessions", () => {
  it("boots a shut-down device and records that ADE booted it", async () => {
    const harness = createHarness();
    const session = await harness.hub.openDevice({ chatSessionId: "chat-a", laneId: "lane-1" });

    expect(harness.runs).toEqual([
      { file: "xcrun", args: ["simctl", "boot", UDID], timeoutMs: 120_000 },
      { file: "xcrun", args: ["simctl", "bootstatus", UDID, "-b"], timeoutMs: 120_000 },
    ]);
    expect(session).toMatchObject({
      deviceUdid: UDID,
      deviceName: "iPhone 17 Pro",
      chatSessionId: "chat-a",
      laneId: "lane-1",
      bootedByAde: true,
    });
    // Headless unless asked: Simulator.app would give every booted simulator a window.
    expect(harness.openSimulatorApp).not.toHaveBeenCalled();
    expect(harness.events[0]).toEqual({ type: "device-session-started", deviceSession: session });
  });

  it("resets the helper's session for a device it boots and before it shuts one down, never for one it adopts", async () => {
    // A helper session is bound to the boot it was built against (live bug,
    // 2026-09-23: taps answered ok and never landed after a power cycle).
    // Each reset records how many simctl calls had run when it was sent, so
    // the assertion below pins it between boot/bootstatus and shutdown.
    const resetsAfterRun: string[] = [];
    const harness: Harness = createHarness({
      resetHelperDevice: async (udid) => { resetsAfterRun.push(`${harness.runs.length}:${udid}`); },
    });
    await harness.hub.openDevice({ chatSessionId: "chat-a" });
    await harness.hub.closeDevice({ chatSessionId: "chat-a" });

    expect(harness.runs.map((run) => run.args[1])).toEqual(["boot", "bootstatus", "shutdown"]);
    // After boot + bootstatus (2 runs), and before shutdown (still 2 runs).
    expect(resetsAfterRun).toEqual([`2:${UDID}`, `2:${UDID}`]);

    const adoptedResets: string[] = [];
    const adopted = createHarness({
      device: { state: "Booted" },
      resetHelperDevice: async (udid) => { adoptedResets.push(udid); },
    });
    await adopted.hub.openDevice({ chatSessionId: "chat-a" });
    await adopted.hub.closeDevice({ chatSessionId: "chat-a" });
    expect(adoptedResets).toEqual([]);
  });

  it("adopts a device that is already booted", async () => {
    const harness = createHarness({ device: { state: "Booted" } });
    const session = await harness.hub.openDevice({ chatSessionId: "chat-a" });

    // No boot. `bootstatus` still runs, and returns at once for a booted device.
    expect(harness.runArgs()).toEqual([["simctl", "bootstatus", UDID, "-b"]]);
    expect(session.bootedByAde).toBe(false);
  });

  it("opens Simulator.app only when the caller asks for the window", async () => {
    const harness = createHarness();
    await harness.hub.openDevice({ chatSessionId: "chat-a", openWindow: false });
    expect(harness.openSimulatorApp).not.toHaveBeenCalled();
    await harness.hub.openDevice({ chatSessionId: "chat-a", openWindow: true });
    expect(harness.openSimulatorApp).toHaveBeenCalledTimes(1);
  });

  it("shuts the device down on close only when ADE booted it", async () => {
    const harness = createHarness();
    await harness.hub.openDevice({ chatSessionId: "chat-a" });
    const result = await harness.hub.closeDevice({ chatSessionId: "chat-a" });

    expect(harness.runs.at(-1)).toEqual({
      file: "xcrun",
      args: ["simctl", "shutdown", UDID],
      timeoutMs: 60_000,
    });
    expect(result).toMatchObject({ released: true, shutdown: true });
    expect(harness.hub.getDeviceSession()).toBeNull();
  });

  it("leaves a device the user started running", async () => {
    const harness = createHarness({ device: { state: "Booted" } });
    await harness.hub.openDevice({ chatSessionId: "chat-a" });
    const result = await harness.hub.closeDevice({ chatSessionId: "chat-a" });

    // Shutting this one down would kill a simulator the user opened for
    // something else, which is the whole reason `bootedByAde` exists.
    expect(harness.runArgs()).not.toContainEqual(["simctl", "shutdown", UDID]);
    expect(result.shutdown).toBe(false);
  });

  it("shuts down a device ADE did not boot when the caller insists", async () => {
    const harness = createHarness({ device: { state: "Booted" } });
    await harness.hub.openDevice({ chatSessionId: "chat-a" });
    const result = await harness.hub.closeDevice({ chatSessionId: "chat-a", shutdownDevice: true });

    expect(harness.runArgs()).toContainEqual(["simctl", "shutdown", UDID]);
    expect(result.shutdown).toBe(true);
  });

  it("closes nothing when the caller names a device that is not the open one", async () => {
    // The CLI forwards `close-device --device <udid>`. Before this the hub
    // ignored that value and released whatever it tracked, so naming device B
    // shut down device A.
    const harness = createHarness();
    await harness.hub.openDevice({ chatSessionId: "chat-a" });

    const result = await harness.hub.closeDevice({ chatSessionId: "chat-a", deviceUdid: OTHER_UDID });
    expect(result).toEqual({ released: false, shutdown: false, previousDeviceSession: null });
    expect(harness.runArgs()).not.toContainEqual(["simctl", "shutdown", UDID]);
    expect(harness.hub.getDeviceSession()?.deviceUdid).toBe(UDID);

    // Naming the device that IS open still closes it.
    const closed = await harness.hub.closeDevice({ chatSessionId: "chat-a", deviceUdid: UDID });
    expect(closed.released).toBe(true);
    expect(harness.runArgs()).toContainEqual(["simctl", "shutdown", UDID]);
  });

  it("keeps ADE's shutdown claim when the same device is opened twice", async () => {
    const harness = createHarness();
    const first = await harness.hub.openDevice({ chatSessionId: "chat-a" });
    expect(first.bootedByAde).toBe(true);

    // The second call finds the device booted, so reading the state alone
    // recorded `bootedByAde: false` and left the simulator ADE started running
    // after the close.
    const second = await harness.hub.openDevice({ chatSessionId: "chat-a" });
    expect(second.bootedByAde).toBe(true);

    const result = await harness.hub.closeDevice({ chatSessionId: "chat-a" });
    expect(result.shutdown).toBe(true);
    expect(harness.runArgs()).toContainEqual(["simctl", "shutdown", UDID]);
  });

  it("shuts the previous simulator down when a takeover names another device", async () => {
    const harness = createHarness({ otherDevices: [otherDevice()] });
    await harness.hub.openDevice({ chatSessionId: "chat-a" });

    const taken = await harness.hub.openDevice({
      chatSessionId: "chat-b",
      deviceUdid: OTHER_UDID,
      force: true,
    });

    expect(taken.deviceUdid).toBe(OTHER_UDID);
    // The old session is gone from the hub, so nothing would ever shut this
    // device down again. It is released here instead of being orphaned.
    expect(harness.runArgs()).toContainEqual(["simctl", "shutdown", UDID]);
    expect(harness.events.map((event) => event.type)).toEqual([
      "device-session-started",
      "device-session-released",
      "device-session-started",
    ]);
    expect(harness.events[1]).toMatchObject({
      type: "device-session-released",
      previousDeviceSession: { deviceUdid: UDID },
    });
  });

  it("leaves a user-started simulator running when a takeover names another device", async () => {
    const harness = createHarness({ device: { state: "Booted" }, otherDevices: [otherDevice()] });
    await harness.hub.openDevice({ chatSessionId: "chat-a" });

    await harness.hub.openDevice({ chatSessionId: "chat-b", deviceUdid: OTHER_UDID, force: true });

    expect(harness.runArgs()).not.toContainEqual(["simctl", "shutdown", UDID]);
    expect(harness.events.some((event) => event.type === "device-session-released")).toBe(true);
  });

  it("refuses a second chat and names the owner", async () => {
    const harness = createHarness();
    await harness.hub.openDevice({ chatSessionId: "chat-a" });

    await expect(harness.hub.openDevice({ chatSessionId: "chat-b" })).rejects.toMatchObject({
      code: IOS_SIMULATOR_OWNED_BY_OTHER_SESSION_CODE,
      ownerChatSessionId: "chat-a",
    });
    await expect(harness.hub.closeDevice({ chatSessionId: "chat-b" })).rejects.toMatchObject({
      code: IOS_SIMULATOR_OWNED_BY_OTHER_SESSION_CODE,
    });
    expect(harness.hub.getDeviceSession()?.chatSessionId).toBe("chat-a");
  });

  it("serializes two overlapping opens so the second sees the first chat's session", async () => {
    // The ownership check ran before the resolve and the boot, so two calls
    // that started together both read an empty session and both passed. Each
    // booted a simulator, the second assignment dropped the first session, and
    // the simulator it named stayed booted with no session left to close it.
    const harness = createHarness({ otherDevices: [otherDevice()] });

    const first = harness.hub.openDevice({ chatSessionId: "chat-a", deviceUdid: UDID });
    const second = harness.hub.openDevice({ chatSessionId: "chat-b", deviceUdid: OTHER_UDID });

    await expect(first).resolves.toMatchObject({ chatSessionId: "chat-a", deviceUdid: UDID });
    await expect(second).rejects.toMatchObject({
      code: IOS_SIMULATOR_OWNED_BY_OTHER_SESSION_CODE,
      ownerChatSessionId: "chat-a",
    });
    expect(harness.hub.getDeviceSession()?.deviceUdid).toBe(UDID);
    // The device the losing call named was never booted, so nothing leaked.
    expect(harness.runArgs()).not.toContainEqual(["simctl", "boot", OTHER_UDID]);
  });

  it("refuses an event log with no app scope", async () => {
    // `log stream` reads the whole device. Without a bundle id the predicate is
    // empty, so the rows handed back are every other app's and the system's.
    const harness = createHarness();

    await expect(harness.hub.startEventLog({ deviceUdid: UDID, bundleId: "" }))
      .rejects.toThrow(/without a bundle id/);
    await expect(harness.hub.startEventLog({ deviceUdid: UDID, bundleId: "   " }))
      .rejects.toThrow(/without a bundle id/);
    await expect(harness.hub.getEventLog({ deviceUdid: UDID })).resolves.toMatchObject({ running: false });
  });

  it("refuses an event-log start and stop from a chat that does not own the device", async () => {
    // One log process serves the whole host, so a second chat that could start
    // or stop it would take the first chat's log away. Disabling the drawer
    // control is not the guard: the IPC method is callable on its own.
    const harness = createHarness();
    await harness.hub.openDevice({ chatSessionId: "chat-a" });
    await harness.hub.startEventLog({
      deviceUdid: UDID,
      bundleId: "com.example.app",
      chatSessionId: "chat-a",
    });

    await expect(harness.hub.startEventLog({
      deviceUdid: UDID,
      bundleId: "com.other.app",
      chatSessionId: "chat-b",
    })).rejects.toMatchObject({ code: IOS_SIMULATOR_OWNED_BY_OTHER_SESSION_CODE });
    expect(() => harness.hub.stopEventLog({ chatSessionId: "chat-b" }))
      .toThrow(expect.objectContaining({ code: IOS_SIMULATOR_OWNED_BY_OTHER_SESSION_CODE }));

    // The owner still reads its own rows, so the guard refused the other chat
    // rather than killing the stream.
    harness.emitLogLine("2026-09-11 11:24:03.512 Df MyApp[1:2] still here");
    const page = await harness.hub.getEventLog({ deviceUdid: UDID });
    expect(page.rows.at(-1)?.message).toContain("still here");
    expect(harness.hub.stopEventLog({ chatSessionId: "chat-a" }).running).toBe(false);
  });

  it("guards the event log against the app-session owner, not only the device owner", async () => {
    // The common shape is a chat that ran `launch`: it holds an APP session and
    // no device session at all. A guard that only knew about device sessions
    // returned early for every caller in exactly the case the log is most used,
    // so a second chat could take the host's one log process.
    const harness = createHarness({ appSessionOwner: "chat-app" });

    await expect(harness.hub.startEventLog({
      deviceUdid: UDID,
      bundleId: "com.example.app",
      chatSessionId: "chat-other",
    })).rejects.toMatchObject({ code: IOS_SIMULATOR_OWNED_BY_OTHER_SESSION_CODE });
    expect(() => harness.hub.stopEventLog({ chatSessionId: "chat-other" }))
      .toThrow(expect.objectContaining({ code: IOS_SIMULATOR_OWNED_BY_OTHER_SESSION_CODE }));

    // The lane-scoped surface drives a simulator it does not own on purpose.
    await expect(harness.hub.startEventLog({
      deviceUdid: UDID,
      bundleId: "com.example.app",
      chatSessionId: "chat-other",
      force: true,
    })).resolves.toMatchObject({ running: true });
  });

  it("follows the new app when the log is restarted with another bundle id", async () => {
    // A start for the device that is already streaming was answered as a
    // no-op without comparing the predicate, so moving to another app kept the
    // old `subsystem BEGINSWITH` filter while reporting `running: true`. The
    // bundle id is required precisely so a log is scoped to one app, and this
    // path defeated that scoping with no signal.
    const harness = createHarness();
    await harness.hub.startEventLog({ deviceUdid: UDID, bundleId: "com.example.a" });
    harness.emitLogLine("2026-09-11 11:24:03.512 Df AppA[1:2] from the first app");
    await harness.hub.startEventLog({ deviceUdid: UDID, bundleId: "com.example.b" });

    expect(harness.logPredicates).toEqual([
      'subsystem BEGINSWITH "com.example.a"',
      'subsystem BEGINSWITH "com.example.b"',
    ]);
    // The first app's rows go with it. Left in the ring they render under the
    // second app's header, which is the same lie as mixing two devices.
    const page = await harness.hub.getEventLog({ deviceUdid: UDID });
    expect(page.rows.map((row) => row.message).join("\n")).not.toContain("from the first app");

    // The drawer re-mounting with the same app still must not restart it.
    harness.emitLogLine("2026-09-11 11:24:04.512 Df AppB[1:2] from the second app");
    await harness.hub.startEventLog({ deviceUdid: UDID, bundleId: "com.example.b" });
    expect(harness.logPredicates).toHaveLength(2);
    const kept = await harness.hub.getEventLog({ deviceUdid: UDID });
    expect(kept.rows.map((row) => row.message).join("\n")).toContain("from the second app");

    // Through a stop, too. `stop` keeps the device and the rows, so keying the
    // clear on the session alone let the second app's rows survive into a
    // third app — and closing the tools column stops the log, which makes this
    // the ordinary path, not a corner.
    harness.hub.stopEventLog();
    await harness.hub.startEventLog({ deviceUdid: UDID, bundleId: "com.example.c" });
    const afterStop = await harness.hub.getEventLog({ deviceUdid: UDID });
    expect(afterStop.rows.map((row) => row.message).join("\n")).not.toContain("from the second app");
  });

  it("does not let a proof capture eat the drawer's dropped-row count", async () => {
    // `read` resets the counter, and the drawer's poll is the reader that
    // shows the gap. A proof capture that consumed it left the next page
    // reporting no gap for rows the reader never saw.
    const harness = createHarness();
    await harness.hub.startEventLog({ deviceUdid: UDID, bundleId: "com.example.app" });
    // The ring holds 500, so this overruns it and leaves a real gap to report.
    for (let index = 0; index < 520; index += 1) {
      harness.emitLogLine(`2026-09-11 11:24:03.512 Df MyApp[1:2] row ${index}`);
    }

    await harness.hub.captureProofBundle({ deviceUdid: UDID });

    // The gap is the 20 rows the ring pushed out. A count near zero means the
    // proof consumed it and the drawer is about to hide a gap it never saw.
    // `toBeGreaterThan(0)` is not enough: the proof writes its own `ade` rows
    // into a full ring, which drops a row or two and puts the count back above
    // zero either way.
    const page = await harness.hub.getEventLog({ deviceUdid: UDID });
    expect(page.dropped).toBeGreaterThanOrEqual(20);
  });

  it("leaves a simulator running when another chat runs an app on it", async () => {
    // The two sessions can name the same simulator and belong to different
    // chats. A chat that goes away releases its own claim; shutting the device
    // down would hand the app-session chat a dead device and a session that
    // still says it is running.
    const harness = createHarness({
      appSessionOwner: "chat-app",
      appSessionDeviceUdid: UDID,
    });
    await harness.hub.openDevice({ chatSessionId: "chat-device" });

    const released = await harness.hub.releaseDeviceIfOwnedBy("chat-device");

    expect(released.released).toBe(true);
    expect(released.shutdown).toBe(false);
    expect(harness.runArgs()).not.toContainEqual(["simctl", "shutdown", UDID]);
  });

  it("does not let ignore-ownership shut down a simulator another chat runs an app on", async () => {
    // `--force` and `--ignore-ownership` are different claims. `--force` says
    // "take this from another chat"; `--ignore-ownership` says only "step
    // around the device-session guard in my own name", which is the
    // lane-scoped drawer's intent. Only the first may end another chat's app.
    const harness = createHarness({
      appSessionOwner: "chat-app",
      appSessionDeviceUdid: UDID,
    });
    await harness.hub.openDevice({ chatSessionId: "chat-device" });

    const closed = await harness.hub.closeDevice({
      chatSessionId: "chat-lane",
      shutdownDevice: true,
      ignoreOwnership: true,
    });

    expect(closed.released).toBe(true);
    expect(closed.shutdown).toBe(false);
    expect(harness.runArgs()).not.toContainEqual(["simctl", "shutdown", UDID]);
  });

  it("keeps the event log with the chat that started it, not either stakeholder", async () => {
    // The device session and the app session can belong to different chats,
    // and there is one log process per host. A guard that accepted either
    // owner let each of them stop the other's log.
    const harness = createHarness({
      appSessionOwner: "chat-app",
      appSessionDeviceUdid: UDID,
    });
    await harness.hub.openDevice({ chatSessionId: "chat-device" });
    await harness.hub.startEventLog({
      deviceUdid: UDID,
      bundleId: "com.example.app",
      chatSessionId: "chat-device",
    });

    // The app-session owner has a stake in the simulator and still cannot take
    // the log the other chat started.
    expect(() => harness.hub.stopEventLog({ chatSessionId: "chat-app" }))
      .toThrow(expect.objectContaining({ code: IOS_SIMULATOR_OWNED_BY_OTHER_SESSION_CODE }));
    await expect(harness.hub.startEventLog({
      deviceUdid: UDID,
      bundleId: "com.other.app",
      chatSessionId: "chat-app",
    })).rejects.toMatchObject({ code: IOS_SIMULATOR_OWNED_BY_OTHER_SESSION_CODE });

    // Its own starter still owns it, and once stopped the log is free to take.
    expect(harness.hub.stopEventLog({ chatSessionId: "chat-device" }).running).toBe(false);
    await expect(harness.hub.startEventLog({
      deviceUdid: UDID,
      bundleId: "com.other.app",
      chatSessionId: "chat-app",
    })).resolves.toMatchObject({ running: true });
  });

  it("still honours an explicit forced shutdown while another chat runs an app", async () => {
    // The guard protects implicit cleanup, not the human. `close-device
    // --force` says it closes a device another chat owns, and this release is
    // the only place in ADE that runs `simctl shutdown`, so an absolute guard
    // would leave a simulator no command could shut down.
    const harness = createHarness({
      appSessionOwner: "chat-app",
      appSessionDeviceUdid: UDID,
    });
    await harness.hub.openDevice({ chatSessionId: "chat-device" });

    const closed = await harness.hub.closeDevice({
      chatSessionId: "chat-device",
      shutdownDevice: true,
      force: true,
    });

    expect(closed.shutdown).toBe(true);
    expect(harness.runArgs()).toContainEqual(["simctl", "shutdown", UDID]);
  });

  it("still shuts down its own simulator when the app session is elsewhere", async () => {
    // The guard above must not keep every simulator alive. An app session on
    // ANOTHER device is no reason to leave this one booted.
    const harness = createHarness({
      appSessionOwner: "chat-app",
      appSessionDeviceUdid: OTHER_UDID,
    });
    await harness.hub.openDevice({ chatSessionId: "chat-device" });

    const released = await harness.hub.releaseDeviceIfOwnedBy("chat-device");

    expect(released.shutdown).toBe(true);
    expect(harness.runArgs()).toContainEqual(["simctl", "shutdown", UDID]);
  });

  it("leaves another device's rows out of a proof bundle", async () => {
    // The log follows one device and a proof can name another. Rows from a
    // device the screenshot did not come from are not evidence for it.
    const harness = createHarness({ otherDevices: [otherDevice()] });
    await harness.hub.startEventLog({ deviceUdid: UDID, bundleId: "com.example.app" });
    harness.emitLogLine("2026-09-11 11:24:03.512 Df MyApp[1:2] hello");

    const bundle = await harness.hub.captureProofBundle({ deviceUdid: OTHER_UDID });

    expect(bundle.logPath).toBeNull();
    const metadata = harness.writes.find((write) => write.filePath === bundle.metadataPath);
    expect(JSON.parse(metadata?.contents ?? "{}").logOmittedReason).toContain(UDID);

    // The device the log does follow still gets its rows.
    const owned = await harness.hub.captureProofBundle({ deviceUdid: UDID });
    expect(owned.logPath).not.toBeNull();
  });

  it("guards uninstall against the app-session owner, not only the device owner", async () => {
    // The common shape: a chat ran `launch`, so it holds an APP session and no
    // device session at all. A guard that only knew about device sessions
    // protected nothing in exactly that case, and an uninstall is the one
    // device tool that cannot be undone.
    const harness = createHarness({ appSessionOwner: "chat-app" });

    await expect(harness.hub.uninstallApp({ bundleId: "com.example.app", chatSessionId: "chat-other" }))
      .rejects.toMatchObject({ code: IOS_SIMULATOR_OWNED_BY_OTHER_SESSION_CODE });
    // An anonymous caller is not the owner either.
    await expect(harness.hub.uninstallApp({ bundleId: "com.example.app" }))
      .rejects.toMatchObject({ code: IOS_SIMULATOR_OWNED_BY_OTHER_SESSION_CODE });
    expect(harness.runs.some((call) => call.args.includes("uninstall"))).toBe(false);

    // The owner itself, and a caller that insists, both get through.
    await harness.hub.uninstallApp({ bundleId: "com.example.app", chatSessionId: "chat-app" });
    await harness.hub.uninstallApp({ bundleId: "com.example.app", force: true });
    expect(harness.runs.filter((call) => call.args.includes("uninstall"))).toHaveLength(2);
  });

  it("lets an unowned simulator be uninstalled by anyone", async () => {
    // No app session and no device session means nobody has staked a claim, so
    // the cooperative rule has nothing to protect.
    const harness = createHarness();
    await harness.hub.uninstallApp({ bundleId: "com.example.app" });
    expect(harness.runs.some((call) => call.args.includes("uninstall"))).toBe(true);
  });

  it("answers an event-log read for a device the log is not following with no rows", async () => {
    // Switching the drawer to another device used to keep appending the old
    // device's lines under the new device's header. Reading the page also
    // consumes the dropped-row counter, so the check has to happen first or the
    // legitimate reader silently loses a gap it was owed.
    const harness = createHarness();
    await harness.hub.startEventLog({ deviceUdid: "DEVICE-A", bundleId: "com.example.app" });
    harness.emitLogLine("2026-09-11 11:24:03.512 Df MyApp[1:2] hello");

    const other = await harness.hub.getEventLog({ deviceUdid: "DEVICE-B" });
    expect(other.rows).toEqual([]);
    expect(other.deviceUdid).toBe("DEVICE-A");
    expect(other.dropped).toBe(0);

    // The device it IS following still gets its rows, and its drop count.
    const owned = await harness.hub.getEventLog({ deviceUdid: "DEVICE-A" });
    expect(owned.rows).toHaveLength(1);
    expect(owned.rows[0]?.message).toContain("hello");
  });

  it("lets a second chat take the device over", async () => {
    const harness = createHarness();
    await harness.hub.openDevice({ chatSessionId: "chat-a" });

    const taken = await harness.hub.openDevice({ chatSessionId: "chat-b", force: true });
    expect(taken.chatSessionId).toBe("chat-b");

    const closed = await harness.hub.closeDevice({ chatSessionId: "chat-c", ignoreOwnership: true });
    expect(closed.released).toBe(true);
  });

  it("releases only the session the departing chat owns", async () => {
    const harness = createHarness();
    await harness.hub.openDevice({ chatSessionId: "chat-a" });

    expect(await harness.hub.releaseDeviceIfOwnedBy("chat-b")).toEqual({
      released: false,
      shutdown: false,
      previousDeviceSession: null,
    });
    expect(harness.hub.getDeviceSession()?.chatSessionId).toBe("chat-a");

    const released = await harness.hub.releaseDeviceIfOwnedBy("chat-a");
    expect(released.released).toBe(true);
    expect(harness.hub.getDeviceSession()).toBeNull();
  });

  it("hints `daex apple stop` or shuts down an active apple launch session when closeDevice finds no open-device session", async () => {
    const harness = createHarness({
      device: { state: "Booted" },
      appSessionOwner: "chat-a",
      appSessionDeviceUdid: UDID,
    });
    const withoutShutdown = await harness.hub.closeDevice({ chatSessionId: "chat-a" });
    expect(withoutShutdown).toMatchObject({
      released: false,
      shutdown: false,
      previousDeviceSession: null,
      hint: expect.stringContaining("daex apple stop"),
    });
    expect(harness.runArgs()).not.toContainEqual(["simctl", "shutdown", UDID]);

    // Another chat cannot shut down chat-a's launch session without --force.
    await expect(harness.hub.closeDevice({ chatSessionId: "chat-b", shutdownDevice: true }))
      .rejects.toMatchObject({ code: IOS_SIMULATOR_OWNED_BY_OTHER_SESSION_CODE });

    // Owner passing shutdownDevice: true shuts down the simulator cleanly.
    const withShutdown = await harness.hub.closeDevice({ chatSessionId: "chat-a", shutdownDevice: true });
    expect(withShutdown).toMatchObject({ released: true, shutdown: true, previousDeviceSession: null });
    expect(harness.runArgs()).toContainEqual(["simctl", "shutdown", UDID]);
  });
});

describe("captureProofBundle containment", () => {
  const roots: string[] = [];
  const make = (prefix: string) => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
    roots.push(dir);
    return dir;
  };

  afterAll(() => {
    for (const dir of roots) fs.rmSync(dir, { recursive: true, force: true });
  });

  /**
   * A hub on the real filesystem.
   *
   * The containment rule is about real paths, so these cases cannot use the
   * injected `fileSystem` the rest of the file uses: a fake writer cannot tell
   * a symlink from a directory.
   */
  const hubFor = (buildRoot: string) => createIosDeviceHub({
    run: async () => ({ stdout: "", stderr: "" }),
    bootDevice: async () => false,
    powerOffDevice: async () => false,
    spawnLogStream: (): IosEventLogProcess => {
      throw new Error("No containment test starts the log stream.");
    },
    openSimulatorApp: () => {},
    resolveDevice: async () => { throw new Error("unused"); },
    resolveControlDeviceUdid: async () => "UDID",
    getScreenSnapshot: async () => { throw new Error("unused"); },
    screenshot: async (args) => ({
      deviceUdid: "UDID",
      dataUrl: "",
      filePath: String(args.outPath),
      width: 1,
      height: 1,
      capturedAt: "2026-01-01T00:00:00.000Z",
    }),
    tap: async () => {},
    longPress: async () => {},
    typeText: async () => {},
    readElementAt: async () => null,
    resolveBuildRoot: async () => buildRoot,
    getAppSessionOwner: () => null,
    getAppSessionDeviceUdid: () => null,
    emit: () => {},
    logger: { info: () => {}, debug: () => {} },
  });

  it("writes into the build root by default", async () => {
    const root = make("ade-real-");
    const bundle = await hubFor(root).captureProofBundle({ includeElements: false, logRowLimit: 0 });
    expect(bundle.dir.startsWith(root)).toBe(true);
  });

  it("accepts a build root reached through a symlink", async () => {
    // The macOS case: the caller names /tmp/... and the real path is
    // /private/tmp/.... Resolving only one side would reject every path.
    const real = make("ade-real-");
    const link = path.join(make("ade-link-"), "root");
    createTestDirectoryLink(real, link);
    const bundle = await hubFor(link).captureProofBundle({ includeElements: false, logRowLimit: 0 });
    expect(bundle.dir.startsWith(link)).toBe(true);
  });

  it("refuses a relative path that climbs out of the build root", async () => {
    const root = make("ade-real-");
    await expect(hubFor(root).captureProofBundle({ outDir: "../escape" }))
      .rejects.toThrow(/IOS_SIMULATOR_OUT_PATH_OUTSIDE_ROOT/);
  });

  it("refuses an absolute path outside the build root", async () => {
    const root = make("ade-real-");
    const outside = make("ade-out-");
    await expect(hubFor(root).captureProofBundle({ outDir: outside }))
      .rejects.toThrow(/IOS_SIMULATOR_OUT_PATH_OUTSIDE_ROOT/);
  });

  it("refuses a symlink inside the build root that points outside it", async () => {
    // The case the lexical check cannot see: every segment is under the root,
    // and the write still lands wherever the link points.
    const root = make("ade-real-");
    const outside = make("ade-out-");
    createTestDirectoryLink(outside, path.join(root, "escape"));
    await expect(hubFor(root).captureProofBundle({ outDir: "escape/bundle" }))
      .rejects.toThrow(/IOS_SIMULATOR_OUT_PATH_OUTSIDE_ROOT/);
  });
});

type LogFakeProcess = IosEventLogProcess & {
  deviceUdid: string;
  predicate: string | null;
  kills: number;
  emitLine: (line: string) => void;
  emitError: (error: Error) => void;
  emitExit: (code: number | null) => void;
};

function logCreateFakeProcess(deviceUdid: string, predicate: string | null): LogFakeProcess {
  const lineHandlers: ((line: string) => void)[] = [];
  const errorHandlers: ((error: Error) => void)[] = [];
  const exitHandlers: ((code: number | null) => void)[] = [];
  const fake: LogFakeProcess = {
    deviceUdid,
    predicate,
    kills: 0,
    onLine: (handler) => {
      lineHandlers.push(handler);
    },
    onError: (handler) => {
      errorHandlers.push(handler);
    },
    onExit: (handler) => {
      exitHandlers.push(handler);
    },
    kill: () => {
      fake.kills += 1;
    },
    emitLine: (line) => {
      for (const handler of lineHandlers) {
        handler(line);
      }
    },
    emitError: (error) => {
      for (const handler of errorHandlers) {
        handler(error);
      }
    },
    emitExit: (code) => {
      for (const handler of exitHandlers) {
        handler(code);
      }
    },
  };
  return fake;
}

function logCreateHarness(overrides: Partial<IosEventLogDeps> = {}) {
  const spawned: LogFakeProcess[] = [];
  let tick = 0;
  const deps: IosEventLogDeps = {
    spawnLogStream: (deviceUdid, predicate) => {
      const fake = logCreateFakeProcess(deviceUdid, predicate);
      spawned.push(fake);
      return fake;
    },
    now: () => {
      tick += 1;
      return new Date(Date.UTC(2026, 8, 11, 11, 0, 0) + tick * 1_000);
    },
    ...overrides,
  };
  const log = createIosEventLog(deps);
  const last = (): LogFakeProcess => {
    const process = spawned[spawned.length - 1];
    if (!process) {
      throw new Error("No log stream was spawned.");
    }
    return process;
  };
  return { log, spawned, last };
}

describe("buildLogPredicate", () => {

  it("rejects a bundle id that can break out of the predicate string", () => {
    expect(() => buildLogPredicate({ bundleId: 'com.acme" OR process == "Evil' })).toThrow(
      /quote or a backslash/,
    );
    expect(() => buildLogPredicate({ bundleId: "com.acme\\app" })).toThrow(
      /quote or a backslash/,
    );
  });

  it.each([
    [{ bundleId: "com.acme.app.dev", process: "Acme" }, '(subsystem BEGINSWITH "com.acme.app.dev" OR process == "Acme")'],
    [{ bundleId: "com.acme.app.dev", subsystem: "com.acme.app" }, 'subsystem BEGINSWITH "com.acme.app"'],
    [{ bundleId: "com.acme.app.dev", subsystem: "com.acme", process: "My App" }, '(subsystem BEGINSWITH "com.acme" OR process == "My App")'],
  ])("keeps the app's subsystem or its process: %j", (args, expected) => {
    expect(buildLogPredicate(args)).toBe(expected);
  });

  it.each([
    { bundleId: "com.acme", subsystem: 'x" OR 1 == 1 OR subsystem == "y' },
    { bundleId: "com.acme", process: 'Acme" OR process == "Other' },
    { bundleId: "com.acme", process: "Acme\nOR" },
    { bundleId: "com.acme", process: "Acme)(" },
  ])("refuses a subsystem or process that can add a clause: %j", (args) => {
    expect(() => buildLogPredicate(args)).toThrow(/Refusing to build a log predicate/);
  });
});

describe("createIosEventLog", () => {
  it("refuses to start with a bundle id that can break the predicate", () => {
    const { log, spawned } = logCreateHarness();
    expect(() => log.start({ deviceUdid: "UDID-A", bundleId: 'a" OR 1 == "1' })).toThrow(
      /quote or a backslash/,
    );
    expect(spawned).toHaveLength(0);
  });
});

describe("IosDeviceHub CUA contracts (N-07, O-15, L-09)", () => {
  it("returns ok: false when fillElement readback reports typed === 'not-seen'", async () => {
    const field = makeElement({
      role: "TextField",
      elementType: "TextField",
      label: "Email",
      value: "",
      identifier: "email-field",
      frame: { x: 20, y: 200, width: 300, height: 44 },
    });
    const hub = createIosDeviceHub({
      run: vi.fn(async () => ({ stdout: "", stderr: "" })),
      spawnLogStream: () => { throw new Error("unused"); },
      openSimulatorApp: () => {},
      resolveDevice: async () => ({ udid: UDID, name: "iPhone 17", state: "Booted", runtime: "iOS 26.0", isAvailable: true }),
      resolveControlDeviceUdid: async () => UDID,
      getScreenSnapshot: async () => makeSnapshot([field]),
      screenshot: async () => SCREENSHOT,
      tap: vi.fn(async () => ({ ok: true })),
      longPress: vi.fn(async () => ({ ok: true })),
      typeText: vi.fn(async () => ({ ok: true })),
      readElementAt: async () => [field], // Still reads empty string after typing
      resolveBuildRoot: async () => BUILD_ROOT,
      getAppSessionOwner: () => null,
      getAppSessionDeviceUdid: () => null,
      emit: () => {},
      bootDevice: async () => false,
      powerOffDevice: async () => false,
      logger: { info: () => {}, debug: () => {} },
      now: () => FIXED_NOW,
    });
    const res = await hub.fillElement({ query: { identifier: "email-field" }, text: "ada@example.com" });
    expect(res.typed).toBe("not-seen");
    expect(res.ok).toBe(false);
    expect(res.message).toMatch(/not seen/i);
  });

  it("surfaces accessibility truncation in No element errors and auto-scrolls offscreen targets into view before tapping", async () => {
    const truncatedSnap: IosScreenSnapshot = {
      ...makeSnapshot([CONTINUE_BUTTON]),
      truncated: true,
      providers: [{ source: "accessibility", available: true, elementCount: 500, truncated: true, truncatedBy: ["elements"] }],
    };
    const offscreenButton = makeElement({
      role: "Button",
      label: "Sign Out",
      identifier: "sign-out-btn",
      frame: { x: 20, y: 1200, width: 300, height: 44 },
    });
    const onscreenButton = makeElement({
      role: "Button",
      label: "Sign Out",
      identifier: "sign-out-btn",
      frame: { x: 20, y: 500, width: 300, height: 44 },
    });
    let scrolled = 0;
    const tapped: Array<{ x: number; y: number }> = [];
    let snapshotMode: "truncated" | "scroll" = "truncated";
    const hub = createIosDeviceHub({
      run: vi.fn(async () => ({ stdout: "", stderr: "" })),
      spawnLogStream: () => { throw new Error("unused"); },
      openSimulatorApp: () => {},
      resolveDevice: async () => ({ udid: UDID, name: "iPhone 17", state: "Booted", runtime: "iOS 26.0", isAvailable: true }),
      resolveControlDeviceUdid: async () => UDID,
      getScreenSnapshot: async () => snapshotMode === "truncated"
        ? truncatedSnap
        : makeSnapshot([scrolled > 0 ? onscreenButton : offscreenButton]),
      screenshot: async () => SCREENSHOT,
      tap: async (args) => { tapped.push({ x: args.x, y: args.y }); return { ok: true }; },
      longPress: async () => ({ ok: true }),
      scroll: async () => { scrolled += 1; return { ok: true }; },
      typeText: async () => ({ ok: true }),
      readElementAt: async () => null,
      resolveBuildRoot: async () => BUILD_ROOT,
      getAppSessionOwner: () => null,
      getAppSessionDeviceUdid: () => null,
      emit: () => {},
      bootDevice: async () => false,
      powerOffDevice: async () => false,
      logger: { info: () => {}, debug: () => {} },
      now: () => FIXED_NOW,
    });

    // O-15: truncation surfaced when element is missing
    const missing = await hub.findElement({ query: { label: "Missing Control" } });
    expect(missing.ok).toBe(false);
    expect(missing.message).toMatch(/truncated/i);

    // L-09: offscreen button is auto-scrolled into viewport, reacquired, and tapped at its new on-screen coordinates
    snapshotMode = "scroll";
    const tapRes = await hub.tapElement({ query: { identifier: "sign-out-btn" } });
    expect(tapRes.ok).toBe(true);
    expect(scrolled).toBe(1);
    expect(tapped).toEqual([{ x: 170, y: 522 }]);
  });

  it("scrolls a bottom-edge target clear of a bar that covers it, and never for the app's full-screen container", async () => {
    const messageBox = makeElement({
      role: "TextView",
      label: "Message",
      frame: { x: 20, y: 780, width: 300, height: 40 },
    });
    const clearedBox = { ...messageBox, frame: { ...messageBox.frame, y: 400 } };
    const tapWith = async (covering: IosScreenElement) => {
      let scrolled = 0;
      const tapped: Array<{ x: number; y: number }> = [];
      const hub = createIosDeviceHub({
        run: vi.fn(async () => ({ stdout: "", stderr: "" })),
        spawnLogStream: () => { throw new Error("unused"); },
        openSimulatorApp: () => {},
        resolveDevice: async () => ({ udid: UDID, name: "iPhone 17", state: "Booted", runtime: "iOS 26.0", isAvailable: true }),
        resolveControlDeviceUdid: async () => UDID,
        getScreenSnapshot: async () => makeSnapshot([scrolled > 0 ? clearedBox : messageBox]),
        screenshot: async () => SCREENSHOT,
        tap: async (args) => { tapped.push({ x: args.x, y: args.y }); return { ok: true }; },
        longPress: async () => ({ ok: true }),
        scroll: async () => { scrolled += 1; return { ok: true }; },
        typeText: async () => ({ ok: true }),
        readElementAt: async () => [covering],
        resolveBuildRoot: async () => BUILD_ROOT,
        getAppSessionOwner: () => null,
        getAppSessionDeviceUdid: () => null,
        emit: () => {},
        bootDevice: async () => false,
        powerOffDevice: async () => false,
        logger: { info: () => {}, debug: () => {} },
        now: () => FIXED_NOW,
      });
      const result = await hub.tapElement({ query: { label: "Message" } });
      return { scrolled, tapped, message: result.message };
    };

    const container = await tapWith(makeElement({
      role: "Group", label: null, frame: { x: 0, y: 0, width: 390, height: 844 },
    }));
    expect(container).toMatchObject({ scrolled: 0, tapped: [{ x: 170, y: 800 }] });

    const bar = await tapWith(makeElement({
      role: "Group", label: "Cookie notice", frame: { x: 0, y: 744, width: 390, height: 100 },
    }));
    expect(bar).toMatchObject({ scrolled: 1, tapped: [{ x: 170, y: 420 }] });
    expect(bar.message).toMatch(/scrolled first/i);
  });

  // `ax-hit` answers with the topmost element at the point, never its parents.
  it("refuses a tap that another control covers at any height, and no tap on the target's own parts", async () => {
    const at = (y: number, height: number) => ({ x: 16, y, width: 358, height });
    const row = makeElement({ id: "accessibility:0.4", role: "Button", label: "Item 5", frame: { x: 0, y: 380, width: 390, height: 80 } });
    const pinned = makeElement({ id: "accessibility:0.9", role: "Button", label: "Continue", frame: at(396, 50) });
    const run = async (target: IosScreenElement, over: IosScreenElement, scrolls: boolean, { answers = Infinity, others = [] as IosScreenElement[], othersLeave = false, index = 0, act = "tap" as "tap" | "press" | "fill" } = {}) => {
      let reads = 0;
      let offset = 0;
      let scrolled = 0;
      const tapped: number[] = [];
      const typed: string[] = [];
      const now = () => ({ ...target, frame: { ...target.frame, y: target.frame.y - offset } });
      const hub = createIosDeviceHub({
        run: async () => ({ stdout: "", stderr: "" }),
        spawnLogStream: () => { throw new Error("unused"); },
        openSimulatorApp: () => {},
        resolveDevice: async () => ({ udid: UDID, name: "iPhone 17", state: "Booted", runtime: "iOS 26.0", isAvailable: true }),
        resolveControlDeviceUdid: async () => UDID,
        getScreenSnapshot: async () => makeSnapshot([...(othersLeave && scrolled ? [] : others), now(), over]),
        screenshot: async () => SCREENSHOT,
        tap: async ({ y }) => { tapped.push(y); return { ok: true }; },
        longPress: async ({ y }) => { tapped.push(y); return { ok: true }; },
        scroll: async ({ direction }) => { scrolled += 1; if (scrolls) offset += direction === "down" ? 160 : -160; return { ok: true }; },
        typeText: async ({ text }) => { typed.push(text); return { ok: true }; },
        readElementAt: async (_udid, _x, y) => (reads += 1) > answers ? null : [y >= over.frame.y && y <= over.frame.y + over.frame.height ? over : now()],
        resolveBuildRoot: async () => BUILD_ROOT,
        getAppSessionOwner: () => null,
        getAppSessionDeviceUdid: () => null,
        emit: () => {},
        bootDevice: async () => false,
        powerOffDevice: async () => false,
        logger: { info: () => {}, debug: () => {} },
        now: () => FIXED_NOW,
      });
      const query = { label: target.label!, index };
      const answer = act === "fill"
        ? hub.fillElement({ query, text: "ada@example.com" })
        : hub.tapElement({ query, ...(act === "press" ? { holdMs: 600 } : {}) });
      await vi.runAllTimersAsync();
      const { ok, message } = await answer;
      return { ok, message, tapped, typed, scrolled };
    };

    vi.useFakeTimers();
    try {
      const stuck = await run(row, pinned, false);
      expect(stuck).toMatchObject({ ok: false, tapped: [] });
      expect(stuck.message).toMatch(/"Continue".* covers .*"Item 5".*target was not tapped/);
      // A long press and a fill touch the same point, and a fill would type into what covers it.
      expect(await run(row, pinned, false, { act: "press" })).toMatchObject({ ok: false, tapped: [] });
      const field = makeElement({ id: "accessibility:0.4", role: "TextField", label: "Email", value: "", frame: at(410, 60) });
      expect(await run(field, pinned, false, { act: "fill" })).toMatchObject({ ok: false, tapped: [], typed: [] });
      expect(await run(field, pinned, true, { act: "fill" })).toMatchObject({ scrolled: 1, typed: ["ada@example.com"] });
      // A button over the whole field, in its place or larger, that the tree keeps apart from it.
      for (const frame of [at(412, 56), at(380, 120)]) {
        expect(await run(field, { ...pinned, frame }, false, { act: "fill" })).toMatchObject({ ok: false, tapped: [], typed: [] });
      }
      const cleared = await run(row, pinned, true);
      expect(cleared).toMatchObject({ ok: true, scrolled: 1 });
      expect(cleared.tapped).toHaveLength(1);
      // Rows that share one identifier: the row that was asked for, not the first one.
      const shared = { ...row, identifier: "item-row" };
      const first = makeElement({ ...shared, id: "accessibility:0.1", label: "Item 1", frame: { ...row.frame, y: 100 } });
      expect((await run(shared, pinned, true, { others: [first] })).tapped).toEqual(cleared.tapped);
      // The row above leaves the list in the scroll, so the index no longer counts to the target.
      const above = { ...row, id: "accessibility:0.2", value: "sold", frame: { ...row.frame, y: 200 } };
      expect((await run(row, pinned, true, { index: 1, others: [above], othersLeave: true })).tapped).toEqual(cleared.tapped);
      // Two of the same: after a scroll nothing tells them apart, so none is tapped.
      expect(await run(row, pinned, true, { index: 1, others: [{ ...above, value: row.value }] }))
        .toMatchObject({ ok: false, tapped: [], scrolled: 0 });
      // The second look gets no answer: the cover it just saw still counts.
      expect(await run(row, pinned, false, { answers: 1 })).toMatchObject({ ok: false, tapped: [] });
      // Another control with the same name, partly over the target.
      expect(await run({ ...row, label: "Continue" }, { ...pinned, frame: at(410, 60) }, false)).toMatchObject({ ok: false, tapped: [] });
      // Text the pinned button only partly hides.
      expect(await run(makeElement({ id: "accessibility:0.4", role: "StaticText", label: "Total", frame: at(430, 40) }), { ...pinned, frame: at(410, 50) }, false))
        .toMatchObject({ ok: false, tapped: [] });
      // Text wholly behind a bar that is not its parent, and behind a key.
      const total = makeElement({ id: "accessibility:0.4", role: "StaticText", label: "Total", frame: at(410, 20) });
      expect(await run(total, { ...pinned, role: "Toolbar" }, false)).toMatchObject({ ok: false, tapped: [] });
      expect(await run(total, { ...pinned, role: "Key", label: "t" }, false)).toMatchObject({ ok: false, tapped: [] });

      for (const [target, over] of [
        // A row's own button, a text inside its button, a child in the tree, a button named after its text, a title in its own bar.
        [{ ...row, role: "Cell" }, pinned],
        [makeElement({ id: "accessibility:0.4", role: "StaticText", label: "Pay now", frame: at(410, 20) }), pinned],
        [row, { ...pinned, id: "accessibility:0.4.1", frame: at(440, 40) }],
        [row, { ...pinned, label: "Item 5, details" }],
        [row, { ...pinned, role: "Group" }],
        [{ ...total, id: "accessibility:0.9.1" }, { ...pinned, role: "Toolbar" }],
      ] as Array<[IosScreenElement, IosScreenElement]>) {
        expect(await run(target, over, false), `${target.role} under ${over.label}`).toMatchObject({ ok: true, scrolled: 0 });
      }
    } finally {
      vi.useRealTimers();
    }
  });

  it("sends nothing for an element that is not there, and says when a tap closed the keyboard", async () => {
    const heading = makeElement({ role: "StaticText", label: "Profile", frame: { x: 20, y: 100, width: 200, height: 30 } });
    const keyboard = makeElement({ role: "Keyboard", label: null, frame: { x: 0, y: 500, width: 390, height: 344 } });
    const save = makeElement({ role: "Button", label: "Save", frame: { x: 20, y: 700, width: 300, height: 44 } });
    const { hub, interactions, queueSnapshots } = createHarness({ device: { state: "Booted" }, elements: [heading, keyboard] });

    // The keyboard can hide a target, but a guess tapped another control.
    const missed = await hub.tapElement({ query: { label: "Missing Control" } });
    expect(interactions).toEqual([]);
    expect(missed).toMatchObject({ ok: false, effect: { reason: "nothing was sent" } });
    expect(missed.message).toMatch(/keyboard is open/i);

    // The target was there, and it left after the tap that closed the keyboard.
    queueSnapshots([makeSnapshot([heading, keyboard, save]), makeSnapshot([heading])]);
    expect(await hub.tapElement({ query: { label: "Save" } }))
      .toMatchObject({ ok: false, effect: { reason: "the keyboard was closed, and nothing else was sent" } });
    expect(interactions).toEqual([{ kind: "tap", detail: "120,115" }]);

    // No free point to close it at: the app can use the tap itself for that.
    const row = makeElement({ role: "Button", label: "Row 2", frame: { x: 0, y: 0, width: 390, height: 400 } });
    queueSnapshots([makeSnapshot([row, keyboard])]);
    expect(await hub.tapElement({ query: { label: "Row 2" } })).toMatchObject({ ok: true, message: expect.stringMatching(/keyboard was open/i) });
  });

  // Shapes captured from SwiftUI on iOS 27: a Toggle is one CheckBox the width
  // of its row, and only the switch at one end of it answers a touch.
  describe("switch rows and placeholder fields", () => {
    const row = makeElement({
      role: "CheckBox", elementType: "CheckBox", label: "Wi-Fi", value: "0", frame: { x: 16, y: 102, width: 370, height: 52 },
    });
    /** A screen whose switch flips only for a tap inside `[from, to]`; `onMiss` is what any other tap brings up. */
    const switchHub = (from: number, to: number, onMiss: IosScreenElement[] = []) => {
      let value = "0";
      let extra: IosScreenElement[] = [];
      const taps: number[] = [];
      const typed: string[] = [];
      const now = () => ({ ...row, value });
      const hub = createIosDeviceHub({
        run: async () => ({ stdout: "", stderr: "" }),
        spawnLogStream: () => { throw new Error("unused"); },
        openSimulatorApp: () => {},
        resolveDevice: async () => ({ udid: UDID, name: "iPhone 17", state: "Booted", runtime: "iOS 27.0", isAvailable: true }),
        resolveControlDeviceUdid: async () => UDID,
        getScreenSnapshot: async () => makeSnapshot([now(), PLACEHOLDER_FIELD, ...extra]),
        screenshot: async () => SCREENSHOT,
        tap: async () => ({ ok: true }),
        // The pixels move on every tap (another switch still animating): that alone says nothing.
        tapWithEffect: async ({ x }) => {
          taps.push(x);
          if (x >= from && x <= to) value = value === "0" ? "1" : "0";
          else extra = onMiss;
          return from < 0 ? { status: "unconfirmed", reason: "no change" } : { status: "observed", reason: "the screen image changed" };
        },
        longPress: async () => ({ ok: true }),
        typeText: async ({ text }) => { typed.push(text); return { ok: true }; },
        readElementAt: async () => [now()],
        resolveBuildRoot: async () => BUILD_ROOT,
        getAppSessionOwner: () => null,
        getAppSessionDeviceUdid: () => null,
        emit: () => {},
        bootDevice: async () => false,
        powerOffDevice: async () => false,
        logger: { info: () => {}, debug: () => {} },
        now: () => FIXED_NOW,
      });
      return { hub, taps, typed };
    };
    const PLACEHOLDER_FIELD = makeElement({
      role: "TextField", elementType: "TextField", label: null, value: "Email address", frame: { x: 32, y: 468, width: 338, height: 22 },
    });

    it("flips the switch at either end of its row, and never taps again once something new is on screen", async () => {
      const trailing = switchHub(309, 370);
      expect(await trailing.hub.tapElement({ query: { label: "Wi-Fi" } })).toMatchObject({ ok: true, effect: { status: "observed", reason: "the switch is now on" } });
      expect(trailing.taps).toHaveLength(1);

      // Right to left: the switch is at the other end, and nothing on the screen says so.
      const leading = switchHub(32, 93);
      expect(await leading.hub.tapElement({ query: { label: "Wi-Fi" } })).toMatchObject({ ok: true, effect: { reason: "the switch is now on" } });
      expect(leading.taps).toHaveLength(2);

      const dead = switchHub(-1, -1);
      expect(await dead.hub.tapElement({ query: { label: "Wi-Fi" } })).toMatchObject({ ok: false, effect: { status: "unconfirmed" } });

      const asks = switchHub(-1, -1, [makeElement({ role: "Button", label: "Turn On", frame: { x: 200, y: 500, width: 100, height: 44 } })]);
      expect((await asks.hub.tapElement({ query: { label: "Wi-Fi" } })).ok).toBe(true);
      expect(asks.taps).toHaveLength(1);
    });

    it("lets a fill, and only a fill, name an unlabelled field by the placeholder it shows", async () => {
      const { hub, taps, typed } = switchHub(0, 0);
      await hub.fillElement({ query: { label: "Email address" }, text: "ada@example.com" });
      expect(typed).toEqual(["ada@example.com"]);
      expect((await hub.tapElement({ query: { label: "Email address" } })).ok).toBe(false);
      expect((await hub.findElement({ query: { label: "Email address" } })).ok).toBe(false);
      expect(taps).toEqual([]);
    });
  });
});
