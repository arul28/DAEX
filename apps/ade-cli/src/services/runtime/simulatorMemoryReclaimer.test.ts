import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { connectSentry, type SentryApi } from "../../../../desktop/src/shared/sentry/capture";
import { forwardLogToSentry } from "../../../../desktop/src/shared/sentry/logBridge";
import { writeAppleDeviceMarker } from "../../../../desktop/src/main/services/ios/appleDeviceMarker";
import { appleDeviceFiles } from "../../../../desktop/src/main/services/ios/laneDeviceMaintenance";
import {
  SIMULATOR_RECLAIM_COOLDOWN_MS,
  SIMULATOR_RECLAIM_CRITICAL_COOLDOWN_MS,
} from "../../../../desktop/src/main/services/ios/simulatorMemoryReclaim";
import {
  createResourcePressureMonitor,
  resourcePressureFilePath,
  resourcePressureBreach,
  type ResourcePressureMemory,
  type ResourcePressureSample,
} from "./resourcePressureMonitor";
import { createSimulatorMemoryReclaimer } from "./simulatorMemoryReclaimer";

const tempDirs: string[] = [];

afterEach(() => {
  for (const dir of tempDirs.splice(0)) {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

const NOW = Date.parse("2026-12-23T20:00:00.000Z");
const MIN = 60_000;
const ADE_ORPHAN_UDID = "AAAAAAAA-1111-2222-3333-444444444444";
const FOREIGN_UDID = "BBBBBBBB-1111-2222-3333-444444444444";
const ATTACHED_UDID = "CCCCCCCC-1111-2222-3333-444444444444";
const KEPT_UDID = "DDDDDDDD-1111-2222-3333-444444444444";

function makeMemory(overrides: Partial<ResourcePressureMemory> = {}): ResourcePressureMemory {
  return {
    totalMb: 36_864,
    availableMb: 11_059,
    pressure: "normal",
    swapUsedMb: 2_048,
    swapTotalMb: 4_096,
    commitUsedMb: null,
    commitLimitMb: null,
    psiSomeAvg10: null,
    ...overrides,
  };
}

function makeSample(
  platform: NodeJS.Platform,
  memory: Partial<ResourcePressureMemory>,
): ResourcePressureSample {
  return {
    atMs: NOW,
    platform,
    memory: makeMemory(memory),
    walMb: [0],
    ownCpuPercent: 0,
  };
}

function simctlDevicesJson(devices: Array<{ udid: string; name: string; lastBootedAt: string }>): string {
  return JSON.stringify({
    devices: {
      "com.apple.CoreSimulator.SimRuntime.iOS-18-0": devices.map((device) => ({
        udid: device.udid,
        name: device.name,
        state: "Booted",
        isAvailable: true,
        lastBootedAt: device.lastBootedAt,
      })),
    },
  });
}

function makeDeviceRoot(udids: string[]): string {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "ade-sim-reclaim-"));
  tempDirs.push(root);
  for (const udid of udids) {
    fs.mkdirSync(path.join(root, udid), { recursive: true });
  }
  return root;
}

describe("resourcePressureBreach macOS critical swap escalation", () => {
  it("escalates severe macOS swap proportionally across RAM sizes while preserving Linux and Windows rules", () => {
    // 36 GB Mac: 16.5 GB swap (45% of RAM) + warn pressure -> critical.
    expect(
      resourcePressureBreach(
        makeSample("darwin", { totalMb: 36_864, availableMb: 11_059, pressure: "warn", swapUsedMb: 16_896 }),
        { hotCpuTicks: 0, lastWalMaxMb: null },
      ),
    ).toEqual({ kinds: ["swap"], severity: "critical" });

    // 36 GB Mac: 13.4 GB swap (36% of RAM) + warn pressure -> critical.
    expect(
      resourcePressureBreach(
        makeSample("darwin", { totalMb: 36_864, availableMb: 11_059, pressure: "warn", swapUsedMb: 13_722 }),
        { hotCpuTicks: 0, lastWalMaxMb: null },
      ),
    ).toEqual({ kinds: ["swap"], severity: "critical" });

    // 8 GB and 128 GB Macs: >40% swap alone (normal pressure, memory available) stays "warn".
    expect(
      resourcePressureBreach(
        makeSample("darwin", { totalMb: 8_192, availableMb: 2_500, pressure: "normal", swapUsedMb: 3_400 }),
        { hotCpuTicks: 0, lastWalMaxMb: null },
      ),
    ).toEqual({ kinds: ["swap"], severity: "warn" });
    expect(
      resourcePressureBreach(
        makeSample("darwin", { totalMb: 131_072, availableMb: 40_000, pressure: "normal", swapUsedMb: 54_000 }),
        { hotCpuTicks: 0, lastWalMaxMb: null },
      ),
    ).toEqual({ kinds: ["swap"], severity: "warn" });

    // The same swap with under 10% of RAM available is critical.
    expect(
      resourcePressureBreach(
        makeSample("darwin", { totalMb: 8_192, availableMb: 700, pressure: "normal", swapUsedMb: 3_400 }),
        { hotCpuTicks: 0, lastWalMaxMb: null },
      ),
    ).toEqual({ kinds: ["memory", "swap"], severity: "critical" });

    // 36 GB Mac: 35% swap with normal pressure stays gentle "warn".
    expect(
      resourcePressureBreach(
        makeSample("darwin", { totalMb: 36_864, availableMb: 11_059, pressure: "normal", swapUsedMb: 13_000 }),
        { hotCpuTicks: 0, lastWalMaxMb: null },
      ),
    ).toEqual({ kinds: ["swap"], severity: "warn" });

    // Healthy Mac with early macOS "warn" and low swap does not breach.
    expect(
      resourcePressureBreach(
        makeSample("darwin", { totalMb: 16_384, availableMb: 7_400, pressure: "warn", swapUsedMb: 2_048 }),
        { hotCpuTicks: 0, lastWalMaxMb: null },
      ),
    ).toBeNull();

    // Linux & Windows swap rules remain unchanged (warn, not critical).
    for (const platform of ["linux", "win32"] as const) {
      expect(
        resourcePressureBreach(
          makeSample(platform, { totalMb: 16_384, availableMb: 8_000, pressure: "normal", swapUsedMb: 3_800, swapTotalMb: 4_096 }),
          { hotCpuTicks: 0, lastWalMaxMb: null },
        ),
      ).toEqual({ kinds: ["swap"], severity: "warn" });
    }
  });
});

it("keeps opening severity and its trigger searchable on a single warning Log without raising an Issue", async () => {
  const warn = vi.fn();
  const withScope = vi.fn();
  connectSentry({
    withScope, captureException: vi.fn(), addBreadcrumb: vi.fn(), logger: { warn, error: vi.fn() },
  });
  try {
    const openings = [
      [makeSample("linux", { pressure: "critical", psiSomeAvg10: 42 }), "critical", "psi"],
      [makeSample("linux", { pressure: "warn", availableMb: 900 }), "critical", "available"],
      [makeSample("win32", { pressure: "critical", availableMb: 4_000 }), "critical", "os"],
      [makeSample("darwin", { pressure: "warn", swapUsedMb: 15_000, availableMb: 7_000 }), "critical", "swap"],
      [makeSample("darwin", { swapUsedMb: 15_000 }), "warn", "swap"],
    ] as const;
    for (const [sample, severity, signal] of openings) {
      const runtimeDir = fs.mkdtempSync(path.join(os.tmpdir(), "ade-pressure-"));
      tempDirs.push(runtimeDir);
      const monitor = createResourcePressureMonitor({
        runtimeDir, platform: sample.platform, now: () => NOW,
        logger: { warn: (event, meta) => forwardLogToSentry("warn", event, meta) },
        readMemory: async () => sample.memory, readWal: async () => [], readProcesses: async () => null, takeWrites: () => [],
      });
      await monitor.tick();
      await monitor.tick();
      expect(warn).toHaveBeenLastCalledWith("machine.resource_pressure", expect.objectContaining({
        severity, pressureSeverity: severity, pressureSignal: signal,
      }));
    }
    expect(warn).toHaveBeenCalledTimes(openings.length);
    expect(withScope).not.toHaveBeenCalled();
  } finally {
    connectSentry(null as unknown as SentryApi);
  }
});

it("reports repeated critical readings inside a warning episode once and retains the daily limit across restarts", async () => {
  const runtimeDir = fs.mkdtempSync(path.join(os.tmpdir(), "ade-pressure-"));
  tempDirs.push(runtimeDir);
  const warn = vi.fn();
  const capture = vi.fn();
  const captureException = vi.fn();
  const scope = { setTag: vi.fn(), setExtras: vi.fn(), setFingerprint: vi.fn(), setLevel: vi.fn() };
  let now = NOW;
  let pressure: ResourcePressureMemory["pressure"] = "warn";
  const start = () => createResourcePressureMonitor({
    runtimeDir, platform: "linux", logger: { warn }, capture, now: () => now,
    readMemory: async () => makeMemory({ pressure }),
    readWal: async () => [], readProcesses: async () => null, takeWrites: () => [],
  });
  let monitor = start();
  const sample = async (level: ResourcePressureMemory["pressure"], minutes = 5) => {
    now += minutes * MIN;
    pressure = level;
    await monitor.tick();
  };
  connectSentry({
    withScope: (callback) => callback(scope), captureException, addBreadcrumb: vi.fn(),
    logger: { warn: vi.fn(), error: vi.fn() },
  });
  try {
    await sample("warn");
    await sample("critical");
    await sample("warn");
    await sample("critical");
    await sample("critical", 60);
    await sample("critical");
    expect(captureException).not.toHaveBeenCalled();
    await sample("critical");
    expect(captureException).toHaveBeenCalledTimes(1);
    expect(scope.setFingerprint).toHaveBeenCalledWith(["machine", "resource_pressure", "linux"]);
    expect(scope.setLevel).toHaveBeenCalledWith("warning");
    expect(scope.setTag.mock.calls).toEqual([["pressure.signal", "os"], ["pressure.ram_gb", "33_64"]]);
    expect(scope.setExtras).not.toHaveBeenCalled();
    await sample("critical");
    monitor = start();
    await sample("normal", 30);
    for (let i = 0; i < 3; i++) await sample("critical");
    expect(captureException).toHaveBeenCalledTimes(1);
    expect(warn).toHaveBeenCalledTimes(2);
    expect(capture).toHaveBeenCalledTimes(2);
    await sample("normal", 24 * 60);
    for (let i = 0; i < 3; i++) await sample("critical");
    expect(captureException).toHaveBeenCalledTimes(2);
  } finally {
    connectSentry(null as unknown as SentryApi);
  }
});

it("summarizes only observed critical runs at close, without counting gaps, restarts or quiet time", async () => {
  const runtimeDir = fs.mkdtempSync(path.join(os.tmpdir(), "ade-pressure-"));
  tempDirs.push(runtimeDir);
  const info = vi.fn();
  const local = vi.fn();
  const withScope = vi.fn();
  const api = { withScope, captureException: vi.fn(), addBreadcrumb: vi.fn(), logger: { info, warn: vi.fn(), error: vi.fn() } };
  // The signal limiter uses the process clock. Start in a fresh daily window.
  let now = Date.now() + 25 * 60 * MIN;
  const clock = vi.spyOn(Date, "now").mockImplementation(() => now);
  let memory: ResourcePressureMemory | null = null;
  const start = () => createResourcePressureMonitor({
    runtimeDir, platform: "linux", now: () => now,
    logger: { warn: vi.fn(), info: (event, meta) => { local(event, meta); forwardLogToSentry("info", event, meta); } },
    readMemory: async () => memory, readWal: async () => [], readProcesses: async () => null, takeWrites: () => [],
  });
  let monitor = start();
  const tick = async (pressure: ResourcePressureMemory["pressure"], minutes = 5) => {
    now += minutes * MIN;
    memory = pressure === null ? null : makeMemory({ pressure });
    await monitor.tick();
  };
  const close = async () => {
    for (let i = 0; i < 6; i++) await tick("normal");
  };
  const ended = "machine.resource_pressure_ended";
  connectSentry(api);
  try {
    await tick("warn");
    await close();
    expect(local).toHaveBeenCalledWith(ended, { episodeId: expect.any(String) });
    expect(info).not.toHaveBeenCalled();

    await tick("warn");
    await tick("critical");
    await tick("warn");
    await tick("critical");
    expect(info).not.toHaveBeenCalled();
    await close();
    expect(info.mock.calls).toEqual([[ended, { criticalRunBucket: "1_tick", observationIncomplete: false }]]);

    await tick("critical");
    await tick("critical");
    monitor = start();
    await tick("critical");
    await close();
    monitor = start();
    await tick("normal");
    expect(info).toHaveBeenCalledTimes(2);
    expect(info).toHaveBeenLastCalledWith(ended, { criticalRunBucket: "2_ticks", observationIncomplete: true });

    for (const gap of [-5, 15]) {
      await tick("critical");
      await tick("critical", gap);
      await close();
      expect(info).toHaveBeenLastCalledWith(ended, { criticalRunBucket: "1_tick", observationIncomplete: true });
    }
    await tick("critical");
    await tick(null);
    await tick("critical");
    await close();
    expect(info).toHaveBeenCalledTimes(5);
    expect(info).toHaveBeenLastCalledWith(ended, { criticalRunBucket: "1_tick", observationIncomplete: true });
    expect(withScope).not.toHaveBeenCalled();

    // A mismatched open record must not attribute a saved peak to another episode.
    await tick("critical");
    const file = resourcePressureFilePath(runtimeDir);
    const record = JSON.parse(fs.readFileSync(file, "utf8"));
    record.state.open.id = "stale";
    fs.writeFileSync(file, JSON.stringify(record));
    monitor = start();
    await tick("normal", 30);
    connectSentry(null as unknown as SentryApi);
    await tick("critical");
    connectSentry(api);
    await close();
    expect(info).toHaveBeenCalledTimes(5);

    for (let i = 0; i < 13; i++) await tick("critical");
    await tick(null, 30);
    expect(info).toHaveBeenLastCalledWith(ended, { criticalRunBucket: "12_plus_ticks", observationIncomplete: true });
    expect(withScope).toHaveBeenCalledTimes(1);
    await tick("critical");
    await close();
    expect(info).toHaveBeenCalledTimes(6); // Existing daily signal budget.
    expect(local).toHaveBeenCalledTimes(10);
  } finally {
    clock.mockRestore();
    connectSentry(null as unknown as SentryApi);
  }
});

describe("createSimulatorMemoryReclaimer", () => {
  it("warns and reclaims ADE-marked simulators outside open project scopes while sparing kept and foreign simulators", async () => {
    const root = makeDeviceRoot([ADE_ORPHAN_UDID, KEPT_UDID, FOREIGN_UDID]);
    writeAppleDeviceMarker(root, ADE_ORPHAN_UDID, {
      version: 1,
      projectRoot: "/tmp/closed-project",
      laneId: "archived-lane",
      name: "DAEX · Archived",
      createdAt: new Date(NOW - 60 * MIN).toISOString(),
    });
    writeAppleDeviceMarker(root, KEPT_UDID, {
      version: 1,
      projectRoot: "/tmp/closed-project",
      laneId: "detached-lane",
      name: "DAEX · Kept",
      createdAt: new Date(NOW - 60 * MIN).toISOString(),
      keptAt: new Date(NOW - 30 * MIN).toISOString(),
    });
    const bootedAt = new Date(NOW - 8 * MIN).toISOString();
    const shutdowns: string[] = [];
    const run = vi.fn(async (file: string, args: string[]) => {
      if (file === "xcrun" && args[1] === "list") {
        return {
          stdout: simctlDevicesJson([
            { udid: ADE_ORPHAN_UDID, name: "DAEX · Archived", lastBootedAt: bootedAt },
            { udid: KEPT_UDID, name: "DAEX · Kept", lastBootedAt: bootedAt },
            { udid: FOREIGN_UDID, name: "iPhone 16 Pro", lastBootedAt: bootedAt },
          ]),
          stderr: "",
        };
      }
      if (file === "ps") return { stdout: "1 0 /sbin/launchd\n", stderr: "" };
      if (file === "xcrun" && args[1] === "shutdown") {
        shutdowns.push(args[2]!);
        return { stdout: "", stderr: "" };
      }
      return { stdout: "", stderr: "" };
    });

    const reclaimer = createSimulatorMemoryReclaimer({
      logger: { info: vi.fn(), warn: vi.fn() },
      run,
      readSimulatorMb: async () => 10_000,
      listScopes: () => [],
      platform: "darwin",
      env: {},
      deviceDataRoot: root,
    });

    const warnNote = await reclaimer.onSample({
      nowMs: NOW,
      episodeId: "ep-1",
      breach: { kinds: ["swap"], severity: "critical" },
      memory: { totalMb: 36_864, swapUsedMb: 16_896 },
      simulatorMb: 10_000,
      note: null,
    });

    expect(warnNote?.warnedDevices).toBe(1);
    const files = appleDeviceFiles(root);
    expect(files.takeMemoryWarning(ADE_ORPHAN_UDID)).not.toBeNull();
    expect(files.takeMemoryWarning(KEPT_UDID)).toBeNull();
    expect(files.takeMemoryWarning(FOREIGN_UDID)).toBeNull();

    // Next sample (5 min later) under critical pressure: ADE orphan (booted 13 min ago,
    // >5 min critical threshold) is shut down; user-kept and foreign simulators (<2h) stay on.
    const reclaimNote = await reclaimer.onSample({
      nowMs: NOW + 5 * MIN,
      episodeId: "ep-1",
      breach: { kinds: ["swap"], severity: "critical" },
      memory: { totalMb: 36_864, swapUsedMb: 16_896 },
      simulatorMb: 10_000,
      note: warnNote,
    });

    expect(shutdowns).toEqual([ADE_ORPHAN_UDID]);
    expect(reclaimNote).toMatchObject({ shutDown: 1, inUse: 2, failed: 0 });
    expect(files.readPowerOff(ADE_ORPHAN_UDID)?.reason).toBe("memory");
  });

  it("keeps attached non-ADE lane devices protected as foreign even under critical pressure", async () => {
    const root = makeDeviceRoot([ATTACHED_UDID]);
    const bootedAt = new Date(NOW - 20 * MIN).toISOString();
    const shutdowns: string[] = [];
    const run = vi.fn(async (file: string, args: string[]) => {
      if (file === "xcrun" && args[1] === "list") {
        return {
          stdout: simctlDevicesJson([{ udid: ATTACHED_UDID, name: "User iPhone", lastBootedAt: bootedAt }]),
          stderr: "",
        };
      }
      if (file === "ps") return { stdout: "/sbin/launchd\n", stderr: "" };
      if (file === "xcrun" && args[1] === "shutdown") {
        shutdowns.push(args[2]!);
        return { stdout: "", stderr: "" };
      }
      return { stdout: "", stderr: "" };
    });

    const reclaimer = createSimulatorMemoryReclaimer({
      logger: { info: vi.fn(), warn: vi.fn() },
      run,
      readSimulatorMb: async () => 6_000,
      listScopes: () => [{
        simulator: {
          memoryReclaimLaneDevices: () => [{
            udid: ATTACHED_UDID,
            name: "User iPhone",
            laneId: "lane-1",
            adeOwned: false,
            busyHere: false,
            bootedByChat: null,
          }],
        },
        chat: null,
        pty: null,
        sessions: null,
      }],
      platform: "darwin",
      env: {},
      deviceDataRoot: root,
    });

    const warnNote = await reclaimer.onSample({
      nowMs: NOW,
      episodeId: "ep-attached",
      breach: { kinds: ["swap"], severity: "critical" },
      memory: { totalMb: 36_864, swapUsedMb: 16_896 },
      simulatorMb: 6_000,
      note: null,
    });
    expect(warnNote?.warnedDevices).toBe(1);

    const reclaimNote = await reclaimer.onSample({
      nowMs: NOW + 5 * MIN,
      episodeId: "ep-attached",
      breach: { kinds: ["swap"], severity: "critical" },
      memory: { totalMb: 36_864, swapUsedMb: 16_896 },
      simulatorMb: 6_000,
      note: warnNote,
    });
    expect(shutdowns).toEqual([]);
    expect(reclaimNote).toMatchObject({ shutDown: 0, inUse: 1 });
  });

  it("uses the 15-minute critical cooldown instead of 60 minutes while keeping warn cooldown at 60 minutes", async () => {
    const root = makeDeviceRoot([ADE_ORPHAN_UDID]);
    writeAppleDeviceMarker(root, ADE_ORPHAN_UDID, {
      version: 1,
      projectRoot: "/tmp/p",
      laneId: "lane-1",
      name: "DAEX · Primary",
      createdAt: new Date(NOW - 60 * MIN).toISOString(),
    });
    const bootedAt = new Date(NOW - 30 * MIN).toISOString();
    let shutdownCalls = 0;
    const run = vi.fn(async (file: string, args: string[]) => {
      if (file === "xcrun" && args[1] === "list") {
        return {
          stdout: simctlDevicesJson([{ udid: ADE_ORPHAN_UDID, name: "DAEX · Primary", lastBootedAt: bootedAt }]),
          stderr: "",
        };
      }
      if (file === "ps") return { stdout: "/sbin/launchd\n", stderr: "" };
      if (file === "xcrun" && args[1] === "shutdown") {
        shutdownCalls += 1;
        return { stdout: "", stderr: "" };
      }
      return { stdout: "", stderr: "" };
    });

    const reclaimer = createSimulatorMemoryReclaimer({
      logger: { info: vi.fn(), warn: vi.fn() },
      run,
      readSimulatorMb: async () => 8_000,
      listScopes: () => [],
      platform: "darwin",
      env: {},
      deviceDataRoot: root,
    });

    const warned = await reclaimer.onSample({
      nowMs: NOW,
      episodeId: "ep-cool",
      breach: { kinds: ["swap"], severity: "critical" },
      memory: { totalMb: 36_864, swapUsedMb: 16_896 },
      simulatorMb: 8_000,
      note: null,
    });
    const firstPassAt = NOW + 5 * MIN;
    const firstPass = await reclaimer.onSample({
      nowMs: firstPassAt,
      episodeId: "ep-cool",
      breach: { kinds: ["swap"], severity: "critical" },
      memory: { totalMb: 36_864, swapUsedMb: 16_896 },
      simulatorMb: 8_000,
      note: warned,
    });
    expect(shutdownCalls).toBe(1);

    // At +15 min: warn severity is still cooled down (<60 min), critical runs again.
    const warnDuringCooldown = await reclaimer.onSample({
      nowMs: firstPassAt + SIMULATOR_RECLAIM_CRITICAL_COOLDOWN_MS,
      episodeId: "ep-cool",
      breach: { kinds: ["swap"], severity: "warn" },
      memory: { totalMb: 36_864, swapUsedMb: 13_000 },
      simulatorMb: 8_000,
      note: firstPass,
    });
    expect(warnDuringCooldown).toBeNull();
    expect(shutdownCalls).toBe(1);

    const criticalAfterCooldown = await reclaimer.onSample({
      nowMs: firstPassAt + SIMULATOR_RECLAIM_CRITICAL_COOLDOWN_MS,
      episodeId: "ep-cool",
      breach: { kinds: ["swap"], severity: "critical" },
      memory: { totalMb: 36_864, swapUsedMb: 16_896 },
      simulatorMb: 8_000,
      note: firstPass,
    });
    expect(criticalAfterCooldown?.shutDown).toBe(2);
    expect(shutdownCalls).toBe(2);

    // Warn still waits full 60 min after the second pass.
    const warnAfterFullCooldown = await reclaimer.onSample({
      nowMs: firstPassAt + SIMULATOR_RECLAIM_CRITICAL_COOLDOWN_MS + SIMULATOR_RECLAIM_COOLDOWN_MS,
      episodeId: "ep-cool",
      breach: { kinds: ["swap"], severity: "warn" },
      memory: { totalMb: 36_864, swapUsedMb: 13_000 },
      simulatorMb: 8_000,
      note: criticalAfterCooldown,
    });
    expect(warnAfterFullCooldown?.shutDown).toBe(3);
  });
});
