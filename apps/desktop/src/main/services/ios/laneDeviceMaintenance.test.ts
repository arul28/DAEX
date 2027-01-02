import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { AppleDeviceCleanupResult, AppleLaneDevice } from "../../../shared/types/iosSimulator";
import {
  APPLE_DEVICE_ACTIVITY_FILE,
  createLaneDeviceMaintenance,
  type LaneDeviceMaintenanceDeps,
} from "./laneDeviceMaintenance";
import type { LaneDeviceRegistry } from "./laneDeviceRegistry";

const HOUR = 60 * 60_000;
const DAY = 24 * HOUR;
const GIB = 1024 ** 3;
const NOW = Date.parse("2027-01-15T12:00:00Z");

const SIMULATOR_APP_PS = "100 1 /Applications/Xcode.app/Contents/Developer/Applications/Simulator.app/Contents/MacOS/Simulator";
const QUIET_PS = "10 1 /sbin/launchd\n20 1 /usr/libexec/CoreSimulatorService";

const tempRoots: string[] = [];

afterEach(() => {
  while (tempRoots.length > 0) {
    const dir = tempRoots.pop()!;
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

function makeTempRoot(): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "daex-sim-maint-"));
  tempRoots.push(dir);
  return dir;
}

type SimctlEntry = {
  udid: string;
  name: string;
  state: string;
  lastBootedAt?: string;
};

function simctlJson(entries: SimctlEntry[]): string {
  return JSON.stringify({
    devices: {
      "com.apple.CoreSimulator.SimRuntime.iOS-18-0": entries.map((entry) => ({
        udid: entry.udid,
        name: entry.name,
        state: entry.state,
        isAvailable: true,
        ...(entry.lastBootedAt ? { lastBootedAt: entry.lastBootedAt } : {}),
      })),
    },
  });
}

function makeDevice(overrides: Partial<AppleLaneDevice> & { udid: string; laneId: string }): AppleLaneDevice {
  return {
    name: `DAEX · ${overrides.laneId}`,
    origin: "created",
    family: "iphone",
    runtime: "iOS 18.0",
    createdAt: new Date(NOW - 30 * DAY).toISOString(),
    ...overrides,
  };
}

function createFakeRegistry(
  initial: AppleLaneDevice[],
  onSimctlDelete: (udid: string) => Promise<void>,
): { registry: LaneDeviceRegistry; remainingUdids: () => string[]; deletedCalls: Array<{ laneId: string; udid: string; extra: boolean }> } {
  const rows = new Map<string, AppleLaneDevice>();
  const extras = new Map<string, AppleLaneDevice>();
  for (const device of initial) {
    if (device.extra) extras.set(device.udid, device);
    else rows.set(device.laneId, device);
  }
  const deletedCalls: Array<{ laneId: string; udid: string; extra: boolean }> = [];
  const emptyCleanup: AppleDeviceCleanupResult = {
    deleted: [],
    poweredOff: [],
    forgottenRows: [],
    released: [],
    errors: [],
  };
  const registry = {
    list: () => [...rows.values(), ...extras.values()],
    get: (laneId: string) => rows.get(laneId) ?? null,
    extras: (laneId: string) => [...extras.values()].filter((device) => device.laneId === laneId),
    deviceDelete: vi.fn(async (args: { laneId: string; udid?: string | null }) => {
      const existing = rows.get(args.laneId);
      if (!existing) return;
      if (args.udid && existing.udid !== args.udid) return;
      if (existing.origin === "attached") throw new Error("Cannot delete attached device");
      await onSimctlDelete(existing.udid);
      rows.delete(args.laneId);
      deletedCalls.push({ laneId: args.laneId, udid: existing.udid, extra: false });
    }),
    deviceDeleteExtra: vi.fn(async (args: { laneId: string; udid: string }) => {
      const existing = extras.get(args.udid);
      if (!existing || existing.laneId !== args.laneId) return false;
      await onSimctlDelete(existing.udid);
      extras.delete(args.udid);
      deletedCalls.push({ laneId: args.laneId, udid: existing.udid, extra: true });
      return true;
    }),
    deviceDeleteIdle: vi.fn(async (args: {
      laneId: string;
      udid: string;
      extra?: boolean | null;
      beforeDelete?: () => Promise<boolean> | boolean;
    }) => {
      const existing = args.extra ? extras.get(args.udid) : rows.get(args.laneId);
      if (!existing || existing.laneId !== args.laneId || existing.udid !== args.udid) return false;
      if (existing.origin === "attached") return false;
      if (args.beforeDelete && !(await args.beforeDelete())) return false;
      try {
        await onSimctlDelete(existing.udid);
      } catch (error) {
        const message = error instanceof Error ? error.message : String(error);
        if (/Unable to delete device in current state|Booted|Booting|Shutting Down/i.test(message)) {
          return false;
        }
        throw error;
      }
      if (args.extra) extras.delete(existing.udid);
      else rows.delete(args.laneId);
      deletedCalls.push({ laneId: args.laneId, udid: existing.udid, extra: args.extra === true });
      return true;
    }),
    reconcile: vi.fn(async () => ({ ...emptyCleanup })),
  } as unknown as LaneDeviceRegistry;

  return {
    registry,
    remainingUdids: () => registry.list().map((device) => device.udid),
    deletedCalls,
  };
}

function writeDeviceActivity(dataRoot: string, udid: string, mtimeMs: number): void {
  const dir = path.join(dataRoot, udid);
  fs.mkdirSync(dir, { recursive: true });
  const filePath = path.join(dir, APPLE_DEVICE_ACTIVITY_FILE);
  fs.writeFileSync(filePath, new Date(mtimeMs).toISOString(), "utf8");
  const date = new Date(mtimeMs);
  fs.utimesSync(filePath, date, date);
}

function writeDeviceInstallChange(dataRoot: string, udid: string, mtimeMs: number): void {
  const appDir = path.join(dataRoot, udid, "data", "Containers", "Bundle", "Application");
  fs.mkdirSync(appDir, { recursive: true });
  const date = new Date(mtimeMs);
  fs.utimesSync(appDir, date, date);
}

function buildHarness(options: {
  devices: AppleLaneDevice[];
  simctl: SimctlEntry[];
  psOutput?: string | null;
  freeBytesSequence?: Array<number | null>;
  busyUdids?: ReadonlySet<string>;
  busyLaneIds?: ReadonlySet<string>;
  nowMs?: number;
  deviceDataRoot?: string;
}) {
  const dataRoot = options.deviceDataRoot ?? makeTempRoot();
  const simctlDeleted: string[] = [];
  const { registry, remainingUdids, deletedCalls } = createFakeRegistry(
    options.devices,
    async (udid) => {
      await run("xcrun", ["simctl", "delete", udid]);
    },
  );
  const run = vi.fn(async (command: string, args: string[]) => {
    if (command === "xcrun" && args[0] === "simctl" && args[1] === "list") {
      return { stdout: simctlJson(options.simctl), stderr: "" };
    }
    if (command === "xcrun" && args[0] === "simctl" && args[1] === "delete") {
      simctlDeleted.push(args[2]!);
      return { stdout: "", stderr: "" };
    }
    if (command === "ps") {
      if (options.psOutput === null) {
        throw new Error("ps unavailable");
      }
      return { stdout: options.psOutput ?? QUIET_PS, stderr: "" };
    }
    throw new Error(`Unexpected command: ${command} ${args.join(" ")}`);
  });

  const freeQueue = [...(options.freeBytesSequence ?? [100 * GIB])];
  const freeDiskBytes = vi.fn(async () => (freeQueue.length > 1 ? freeQueue.shift()! : freeQueue[0] ?? null));

  const powerOffDevice = vi.fn(async () => {});
  const deps: LaneDeviceMaintenanceDeps = {
    laneDevices: registry,
    run,
    powerOffDevice,
    isBusyHere: (udid) => Boolean(options.busyUdids?.has(udid)),
    isLaneBusy: (device) => Boolean(options.busyLaneIds?.has(device.laneId)),
    freeDiskBytes,
    deviceDataRoot: dataRoot,
    now: () => options.nowMs ?? NOW,
    logger: {
      info: vi.fn(),
      debug: vi.fn(),
      warn: vi.fn(),
    },
  };

  const maintenance = createLaneDeviceMaintenance(deps);
  return { maintenance, dataRoot, run, simctlDeleted, remainingUdids, deletedCalls, freeDiskBytes, registry, powerOffDevice };
}

describe("laneDeviceMaintenance 3-layer idle simulator disk cleanup", () => {
  it("never deletes booted, booting, shutting-down, busy, leased/lane-busy, externally-referenced, or user-created simulators even under low disk", async () => {
    const uBooted = "11111111-1111-1111-1111-111111111111";
    const uBooting = "22222222-2222-2222-2222-222222222222";
    const uShuttingDown = "33333333-3333-3333-3333-333333333333";
    const uBusyHere = "44444444-4444-4444-4444-444444444444";
    const uLaneBusy = "55555555-5555-5555-5555-555555555555";
    const uExternalTool = "66666666-6666-6666-6666-666666666666";
    const uUserAttached = "77777777-7777-7777-7777-777777777777";
    const uUnknownState = "88888888-8888-8888-8888-888888888888";

    const oldIso = new Date(NOW - 30 * DAY).toISOString();
    const devices: AppleLaneDevice[] = [
      makeDevice({ udid: uBooted, laneId: "remote-work-aaaaaaaaaaaa", createdAt: oldIso }),
      makeDevice({ udid: uBooting, laneId: "remote-work-bbbbbbbbbbbb", createdAt: oldIso }),
      makeDevice({ udid: uShuttingDown, laneId: "remote-work-cccccccccccc", createdAt: oldIso }),
      makeDevice({ udid: uBusyHere, laneId: "remote-work-dddddddddddd", createdAt: oldIso }),
      makeDevice({ udid: uLaneBusy, laneId: "lane-leased", createdAt: oldIso }),
      makeDevice({ udid: uExternalTool, laneId: "remote-work-eeeeeeeeeeee", createdAt: oldIso }),
      makeDevice({ udid: uUserAttached, laneId: "lane-attached", origin: "attached", createdAt: oldIso }),
      makeDevice({ udid: uUnknownState, laneId: "remote-work-ffffffffffff", createdAt: oldIso }),
    ];

    const harness = buildHarness({
      devices,
      simctl: [
        { udid: uBooted, name: "DAEX · booted", state: "Booted", lastBootedAt: oldIso },
        { udid: uBooting, name: "DAEX · booting", state: "Booting", lastBootedAt: oldIso },
        { udid: uShuttingDown, name: "DAEX · shutting-down", state: "Shutting Down", lastBootedAt: oldIso },
        { udid: uBusyHere, name: "DAEX · busy", state: "Shutdown", lastBootedAt: oldIso },
        { udid: uLaneBusy, name: "DAEX · leased", state: "Shutdown", lastBootedAt: oldIso },
        { udid: uExternalTool, name: "DAEX · external", state: "Shutdown", lastBootedAt: oldIso },
        { udid: uUserAttached, name: "My iPhone 16 Pro", state: "Shutdown", lastBootedAt: oldIso },
        { udid: uUnknownState, name: "DAEX · unknown", state: "Creating", lastBootedAt: oldIso },
      ],
      psOutput: `${QUIET_PS}\n501 1 /usr/bin/xcrun simctl install ${uExternalTool} /tmp/App.app`,
      busyUdids: new Set([uBusyHere]),
      busyLaneIds: new Set(["lane-leased"]),
      freeBytesSequence: [5 * GIB],
    });

    const result = await harness.maintenance.runIdleDiskCleanup();
    expect(result.deleted).toEqual([]);
    expect(result.errors).toEqual([]);
    expect(harness.simctlDeleted).toEqual([]);
    expect(harness.remainingUdids()).toHaveLength(devices.length);
  });

  it("never deletes any simulator when Simulator.app is open or ps is unavailable (fails closed) even under low disk", async () => {
    const oldIso = new Date(NOW - 30 * DAY).toISOString();
    const uRemote = "11111111-aaaa-aaaa-aaaa-111111111111";
    const devices = [makeDevice({ udid: uRemote, laneId: "remote-work-111111111111", createdAt: oldIso })];
    const simctl = [{ udid: uRemote, name: "DAEX · remote", state: "Shutdown", lastBootedAt: oldIso }];

    const openSimHarness = buildHarness({
      devices,
      simctl,
      psOutput: `${QUIET_PS}\n${SIMULATOR_APP_PS}`,
      freeBytesSequence: [4 * GIB],
    });
    const openResult = await openSimHarness.maintenance.runIdleDiskCleanup();
    expect(openResult.deleted).toEqual([]);
    expect(openResult.skipped).toBe("simulator-app-open");
    expect(openSimHarness.simctlDeleted).toEqual([]);

    const noPsHarness = buildHarness({
      devices,
      simctl,
      psOutput: null,
      freeBytesSequence: [4 * GIB],
    });
    const noPsResult = await noPsHarness.maintenance.runIdleDiskCleanup();
    expect(noPsResult.deleted).toEqual([]);
    expect(noPsResult.skipped).toBe("process-list-unavailable");
    expect(noPsHarness.simctlDeleted).toEqual([]);
  });

  it("Layer 1: deletes eligible unused shutdown remote-work sims idle > 48h while keeping recent ones", async () => {
    const uStaleOldest = "aaaa0001-0000-0000-0000-000000000001";
    const uStaleNewer = "aaaa0002-0000-0000-0000-000000000002";
    const uFreshActivity = "aaaa0003-0000-0000-0000-000000000003";
    const uFreshInstall = "aaaa0004-0000-0000-0000-000000000004";
    const uNoTimestamp = "aaaa0005-0000-0000-0000-000000000005";

    const dataRoot = makeTempRoot();
    writeDeviceActivity(dataRoot, uFreshActivity, NOW - 12 * HOUR);
    writeDeviceInstallChange(dataRoot, uFreshInstall, NOW - 24 * HOUR);

    const devices: AppleLaneDevice[] = [
      makeDevice({ udid: uStaleNewer, laneId: "remote-work-bbbbbbbbbbbb", createdAt: new Date(NOW - 50 * HOUR).toISOString() }),
      makeDevice({ udid: uStaleOldest, laneId: "remote-work-aaaaaaaaaaaa", createdAt: new Date(NOW - 72 * HOUR).toISOString() }),
      makeDevice({ udid: uFreshActivity, laneId: "remote-work-cccccccccccc", createdAt: new Date(NOW - 96 * HOUR).toISOString() }),
      makeDevice({ udid: uFreshInstall, laneId: "remote-work-dddddddddddd", createdAt: new Date(NOW - 96 * HOUR).toISOString() }),
      // Missing/invalid createdAt and no activity/boot timestamps -> falls back to startedAt (not prematurely deleted).
      makeDevice({ udid: uNoTimestamp, laneId: "remote-work-eeeeeeeeeeee", createdAt: "" }),
    ];

    const harness = buildHarness({
      devices,
      simctl: [
        { udid: uStaleNewer, name: "DAEX · rw-2", state: "Shutdown", lastBootedAt: new Date(NOW - 49 * HOUR).toISOString() },
        { udid: uStaleOldest, name: "DAEX · rw-1", state: "Shutdown", lastBootedAt: new Date(NOW - 70 * HOUR).toISOString() },
        { udid: uFreshActivity, name: "DAEX · rw-3", state: "Shutdown", lastBootedAt: new Date(NOW - 90 * HOUR).toISOString() },
        { udid: uFreshInstall, name: "DAEX · rw-4", state: "Shutdown", lastBootedAt: new Date(NOW - 90 * HOUR).toISOString() },
        { udid: uNoTimestamp, name: "DAEX · rw-5", state: "Shutdown" },
      ],
      freeBytesSequence: [60 * GIB],
      deviceDataRoot: dataRoot,
    });

    const result = await harness.maintenance.runIdleDiskCleanup();
    expect(result.errors).toEqual([]);
    // Oldest last-activity deleted first.
    expect(result.deleted.map((entry) => entry.udid)).toEqual([uStaleOldest, uStaleNewer]);
    expect(harness.simctlDeleted).toEqual([uStaleOldest, uStaleNewer]);
    expect(harness.remainingUdids()).toEqual([uFreshActivity, uFreshInstall, uNoTimestamp]);
    expect(harness.powerOffDevice).not.toHaveBeenCalled();
  });

  it("Layer 2: keeps the 4 most recently used shutdown lane sims and deletes beyond-4 sims idle > 7 days", async () => {
    const laneUdids = [
      "bbbb0001-0000-0000-0000-000000000001", // #1 newest: 1d ago (top 4 -> keep)
      "bbbb0002-0000-0000-0000-000000000002", // #2: 8d ago (top 4 -> keep even though > 7d!)
      "bbbb0003-0000-0000-0000-000000000003", // #3: 9d ago (top 4 -> keep)
      "bbbb0004-0000-0000-0000-000000000004", // #4: 10d ago (top 4 -> keep)
      "bbbb0005-0000-0000-0000-000000000005", // #5: 12d ago (beyond top 4 & > 7d -> delete)
      "bbbb0006-0000-0000-0000-000000000006", // #6: 15d ago (beyond top 4 & > 7d -> delete first!)
    ];
    const agesDays = [1, 8, 9, 10, 12, 15];

    const devices = laneUdids.map((udid, index) => makeDevice({
      udid,
      laneId: `lane-${index + 1}`,
      createdAt: new Date(NOW - agesDays[index]! * DAY).toISOString(),
    }));
    const simctl = laneUdids.map((udid, index) => ({
      udid,
      name: `DAEX · lane-${index + 1}`,
      state: "Shutdown",
      lastBootedAt: new Date(NOW - agesDays[index]! * DAY).toISOString(),
    }));

    const harness = buildHarness({
      devices,
      simctl,
      freeBytesSequence: [80 * GIB],
    });

    const result = await harness.maintenance.runCleanup();
    expect(result.errors).toEqual([]);
    // Oldest beyond top 4 deleted first, and lane rows forgotten.
    expect(result.deleted.map((entry) => entry.udid)).toEqual([laneUdids[5], laneUdids[4]]);
    expect(harness.simctlDeleted).toEqual([laneUdids[5], laneUdids[4]]);
    expect(harness.remainingUdids()).toEqual(laneUdids.slice(0, 4));

    // Beyond-4 sims that are <= 7 days idle are NOT deleted when disk is healthy.
    const recentBeyond4Udids = [
      "cccc0001-0000-0000-0000-000000000001",
      "cccc0002-0000-0000-0000-000000000002",
      "cccc0003-0000-0000-0000-000000000003",
      "cccc0004-0000-0000-0000-000000000004",
      "cccc0005-0000-0000-0000-000000000005", // #5: 5d ago (<= 7d -> keep)
    ];
    const recentHarness = buildHarness({
      devices: recentBeyond4Udids.map((udid, i) => makeDevice({
        udid,
        laneId: `lane-r-${i + 1}`,
        createdAt: new Date(NOW - (i + 1) * DAY).toISOString(),
      })),
      simctl: recentBeyond4Udids.map((udid, i) => ({
        udid,
        name: `DAEX · lane-r-${i + 1}`,
        state: "Shutdown",
        lastBootedAt: new Date(NOW - (i + 1) * DAY).toISOString(),
      })),
      freeBytesSequence: [80 * GIB],
    });
    const recentResult = await recentHarness.maintenance.runIdleDiskCleanup();
    expect(recentResult.deleted).toEqual([]);
    expect(recentHarness.remainingUdids()).toHaveLength(5);
  });

  it("Layer 3: triggers low-disk backstop (< 20 GiB), deletes oldest unused shutdown sims until >= 20 GiB, and stops", async () => {
    const uOldest = "dddd0001-0000-0000-0000-000000000001"; // 4h ago -> deleted 1st
    const uBusyOlder = "dddd0002-0000-0000-0000-000000000002"; // 6h ago but busy -> skipped!
    const uSecond = "dddd0003-0000-0000-0000-000000000003"; // 3h ago -> deleted 2nd (brings disk >= 20 GiB)
    const uNewest = "dddd0004-0000-0000-0000-000000000004"; // 1h ago -> kept once free disk >= 20 GiB

    const devices: AppleLaneDevice[] = [
      makeDevice({ udid: uNewest, laneId: "lane-newest", createdAt: new Date(NOW - 1 * HOUR).toISOString() }),
      makeDevice({ udid: uSecond, laneId: "lane-second", createdAt: new Date(NOW - 3 * HOUR).toISOString() }),
      makeDevice({ udid: uOldest, laneId: "lane-oldest", createdAt: new Date(NOW - 4 * HOUR).toISOString() }),
      makeDevice({ udid: uBusyOlder, laneId: "lane-busy", createdAt: new Date(NOW - 6 * HOUR).toISOString() }),
    ];

    const harness = buildHarness({
      devices,
      simctl: [
        { udid: uNewest, name: "DAEX · newest", state: "Shutdown", lastBootedAt: new Date(NOW - 1 * HOUR).toISOString() },
        { udid: uSecond, name: "DAEX · second", state: "Shutdown", lastBootedAt: new Date(NOW - 3 * HOUR).toISOString() },
        { udid: uOldest, name: "DAEX · oldest", state: "Shutdown", lastBootedAt: new Date(NOW - 4 * HOUR).toISOString() },
        { udid: uBusyOlder, name: "DAEX · busy", state: "Shutdown", lastBootedAt: new Date(NOW - 6 * HOUR).toISOString() },
      ],
      busyUdids: new Set([uBusyOlder]),
      // Start at 14 GiB -> after 1st delete 18 GiB (still < 20 GiB) -> after 2nd delete 22 GiB (>= 20 GiB -> stop!).
      freeBytesSequence: [14 * GIB, 18 * GIB, 22 * GIB],
    });

    const result = await harness.maintenance.runIdleDiskCleanup();
    expect(result.errors).toEqual([]);
    expect(result.deleted.map((entry) => entry.udid)).toEqual([uOldest, uSecond]);
    expect(harness.simctlDeleted).toEqual([uOldest, uSecond]);
    expect(harness.remainingUdids()).toEqual([uNewest, uBusyOlder]);
    expect(harness.freeDiskBytes).toHaveBeenCalledTimes(3);
  });

  it("re-checks fresh simctl state, activity timestamp, and ps right before each individual delete and never calls powerOffDevice", async () => {
    const uDeletedFirst = "eeee0001-0000-0000-0000-000000000001";
    const uBootedMidPass = "eeee0002-0000-0000-0000-000000000002";
    const uTouchedMidPass = "eeee0003-0000-0000-0000-000000000003";
    const uBlockedBySimApp = "eeee0004-0000-0000-0000-000000000004";

    const dataRoot = makeTempRoot();
    const devices: AppleLaneDevice[] = [
      makeDevice({ udid: uDeletedFirst, laneId: "remote-work-111111111111", createdAt: new Date(NOW - 96 * HOUR).toISOString() }),
      makeDevice({ udid: uBootedMidPass, laneId: "remote-work-222222222222", createdAt: new Date(NOW - 84 * HOUR).toISOString() }),
      makeDevice({ udid: uTouchedMidPass, laneId: "remote-work-333333333333", createdAt: new Date(NOW - 72 * HOUR).toISOString() }),
      makeDevice({ udid: uBlockedBySimApp, laneId: "remote-work-444444444444", createdAt: new Date(NOW - 60 * HOUR).toISOString() }),
    ];

    const simctlEntries: SimctlEntry[] = [
      { udid: uDeletedFirst, name: "DAEX · rw-1", state: "Shutdown", lastBootedAt: new Date(NOW - 96 * HOUR).toISOString() },
      { udid: uBootedMidPass, name: "DAEX · rw-2", state: "Shutdown", lastBootedAt: new Date(NOW - 84 * HOUR).toISOString() },
      { udid: uTouchedMidPass, name: "DAEX · rw-3", state: "Shutdown", lastBootedAt: new Date(NOW - 72 * HOUR).toISOString() },
      { udid: uBlockedBySimApp, name: "DAEX · rw-4", state: "Shutdown", lastBootedAt: new Date(NOW - 60 * HOUR).toISOString() },
    ];

    let psCallCount = 0;
    const simctlDeleted: string[] = [];
    const powerOffDevice = vi.fn(async () => {});
    const run = vi.fn(async (command: string, args: string[]) => {
      if (command === "xcrun" && args[0] === "simctl" && args[1] === "list") {
        return { stdout: simctlJson(simctlEntries), stderr: "" };
      }
      if (command === "xcrun" && args[0] === "simctl" && args[1] === "delete") {
        const udid = args[2]!;
        simctlDeleted.push(udid);
        // Simulate concurrent activity occurring right after the 1st delete:
        // #2 boots, #3 gets fresh disk activity, and Simulator.app opens before #4.
        simctlEntries[1]!.state = "Booted";
        writeDeviceActivity(dataRoot, uTouchedMidPass, NOW - 5 * 60_000);
        return { stdout: "", stderr: "" };
      }
      if (command === "ps") {
        psCallCount += 1;
        // 1st ps (uDeletedFirst): quiet; 2nd ps (uBootedMidPass): quiet; 3rd ps (uTouchedMidPass): quiet;
        // 4th ps (uBlockedBySimApp): Simulator.app just opened -> abort remaining!
        return {
          stdout: psCallCount >= 4 ? `${QUIET_PS}\n${SIMULATOR_APP_PS}` : QUIET_PS,
          stderr: "",
        };
      }
      throw new Error(`Unexpected command: ${command} ${args.join(" ")}`);
    });

    const { registry, remainingUdids } = createFakeRegistry(devices, async (udid) => {
      await run("xcrun", ["simctl", "delete", udid]);
    });
    const maintenance = createLaneDeviceMaintenance({
      laneDevices: registry,
      run,
      powerOffDevice,
      isBusyHere: () => false,
      isLaneBusy: () => false,
      freeDiskBytes: async () => 80 * GIB,
      deviceDataRoot: dataRoot,
      now: () => NOW,
      logger: { info: vi.fn(), debug: vi.fn(), warn: vi.fn() },
    });

    const result = await maintenance.runIdleDiskCleanup();
    expect(result.errors).toEqual([]);
    expect(result.skipped).toBe("simulator-app-open");
    expect(result.deleted.map((entry) => entry.udid)).toEqual([uDeletedFirst]);
    expect(simctlDeleted).toEqual([uDeletedFirst]);
    expect(remainingUdids()).toEqual([uBootedMidPass, uTouchedMidPass, uBlockedBySimApp]);
    expect(powerOffDevice).not.toHaveBeenCalled();
  });
});
