import { EventEmitter } from "node:events";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { PassThrough } from "node:stream";
import type { ChildProcess, spawn } from "node:child_process";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  __testSetIosSimulatorProcessHooks,
  createIosSimulatorService,
} from "./iosSimulatorService";
import { __testResetSharedSimHelperClients } from "./simHelperClient";
import { __testResetXcodeBuildGate, createXcodeBuildGate } from "./xcodeBuildGate";
import { processTreeCpuMs, runStreamedCommand, XCODEBUILD_STALL_MS } from "./xcodebuildProcess";
import { APPLE_TEST_RUN_BUSY_CODE } from "../../../shared/types/iosSimulator";
import type { IosSimulatorEventPayload } from "../../../shared/types";
import type { Logger } from "../logging/logger";

vi.mock("../shared/pathCompare", async (importOriginal) => {
  const real = await importOriginal<typeof import("../shared/pathCompare")>();
  const host = process.platform;
  return {
    ...real,
    isPathInside: (...[file, root, platform = host]: Parameters<typeof real.isPathInside>) =>
      real.isPathInside(file, root, platform),
  };
});

const noopLogger: Logger = {
  debug: () => {},
  info: () => {},
  warn: () => {},
  error: () => {},
};

const simulatorDevicesJson = JSON.stringify({
  devices: {
    "com.apple.CoreSimulator.SimRuntime.iOS-26-3": [
      {
        name: "iPhone 17 Pro",
        udid: "device-1",
        state: "Booted",
        isAvailable: true,
        deviceTypeIdentifier: "com.apple.CoreSimulator.SimDeviceType.iPhone-17-Pro",
      },
    ],
  },
});

const simulatorRuntimesJson = JSON.stringify({
  runtimes: [
    {
      identifier: "com.apple.CoreSimulator.SimRuntime.iOS-26-3",
      name: "iOS 26.3",
      version: "26.3",
      isAvailable: true,
      supportedDeviceTypes: [
        {
          identifier: "com.apple.CoreSimulator.SimDeviceType.iPhone-17-Pro",
          name: "iPhone 17 Pro",
          productFamily: "iPhone",
        },
      ],
    },
  ],
});

function writeMinimalXcodeProject(projectRoot: string, projectName = "Prox"): void {
  const targetId = "PROXTARGET00000000000001";
  const projectPath = path.join(projectRoot, `${projectName}.xcodeproj`);
  fs.mkdirSync(projectPath, { recursive: true });
  fs.writeFileSync(path.join(projectPath, "project.pbxproj"), `// !$*UTF8*$!
{
	objects = {
		${targetId} /* ${projectName} */ = {
			isa = PBXNativeTarget;
			buildConfigurationList = PROXCONFIG00000000000001;
			buildPhases = ();
			buildRules = ();
			dependencies = ();
			name = ${projectName};
			productName = ${projectName};
			productReference = PROXPRODUCT0000000000001;
			productType = "com.apple.product-type.application";
		};
	};
}
`);
  const schemeDir = path.join(projectPath, "xcshareddata", "xcschemes");
  fs.mkdirSync(schemeDir, { recursive: true });
  fs.writeFileSync(path.join(schemeDir, `${projectName}.xcscheme`), `<?xml version="1.0" encoding="UTF-8"?>
<Scheme version="1.7">
  <BuildAction>
    <BuildActionEntries>
      <BuildActionEntry buildForTesting="YES" buildForRunning="YES">
        <BuildableReference BuildableIdentifier="primary" BlueprintIdentifier="${targetId}" BuildableName="${projectName}.app" BlueprintName="${projectName}" ReferencedContainer="container:${projectName}.xcodeproj" />
      </BuildActionEntry>
    </BuildActionEntries>
  </BuildAction>
</Scheme>
`);
}

function makeSimulatorRunMock(
  onBuild?: (commandArgs: string[], runOptions?: { cwd?: string; signal?: AbortSignal }) => Promise<void> | void,
) {
  return vi.fn(async (command: string, commandArgs: string[], runOptions?: { cwd?: string; signal?: AbortSignal }) => {
    if (command === "ps" || command === "sh") return { stdout: "", stderr: "" };
    if (command === "xcodebuild" && commandArgs[0] === "-version") {
      return { stdout: "Xcode 26.3\nBuild version 17C52\n", stderr: "" };
    }
    if (command === "xcodebuild") {
      await onBuild?.(commandArgs, runOptions);
      const derivedDataPath = commandArgs[commandArgs.indexOf("-derivedDataPath") + 1]!;
      const appPath = path.join(derivedDataPath, "Build", "Products", "Debug-iphonesimulator", "Prox.app");
      fs.mkdirSync(appPath, { recursive: true });
      fs.writeFileSync(path.join(appPath, "Info.plist"), "<plist />");
      return { stdout: "", stderr: "" };
    }
    if (command === "xcrun" && commandArgs.join(" ") === "simctl list devices available --json") {
      return { stdout: simulatorDevicesJson, stderr: "" };
    }
    if (command === "xcrun" && commandArgs.join(" ") === "simctl list runtimes available --json") {
      return { stdout: simulatorRuntimesJson, stderr: "" };
    }
    if (command === "xcrun" && commandArgs[0] === "simctl" && commandArgs[1] === "create") {
      return { stdout: "device-1\n", stderr: "" };
    }
    if (command === "/usr/libexec/PlistBuddy" && commandArgs[1]?.includes("CFBundleIdentifier")) {
      return { stdout: "com.prox.app\n", stderr: "" };
    }
    return { stdout: "", stderr: "" };
  });
}

describe("xcodeBuildGate & abortable xcodebuild teardown", () => {
  afterEach(() => {
    __testResetXcodeBuildGate();
    __testResetSharedSimHelperClients();
  });

  it("serializes xcodebuild builds FIFO across projects, emits waiting progress, and removes aborted waiters from the queue", async () => {
    const platformSpy = vi.spyOn(process, "platform", "get").mockReturnValue("darwin");
    const rootA = fs.mkdtempSync(path.join(os.tmpdir(), "ade-ios-gate-a-"));
    const rootB = fs.mkdtempSync(path.join(os.tmpdir(), "ade-ios-gate-b-"));
    const rootC = fs.mkdtempSync(path.join(os.tmpdir(), "ade-ios-gate-c-"));
    writeMinimalXcodeProject(rootA);
    writeMinimalXcodeProject(rootB);
    writeMinimalXcodeProject(rootC);

    let activeBuilds = 0;
    let maxConcurrentBuilds = 0;
    const buildOrder: string[] = [];
    let markAStarted!: () => void;
    const aStarted = new Promise<void>((resolve) => { markAStarted = resolve; });
    let releaseA!: () => void;
    const aRelease = new Promise<void>((resolve) => { releaseA = resolve; });

    const run = makeSimulatorRunMock(async (_args, runOptions) => {
      activeBuilds += 1;
      maxConcurrentBuilds = Math.max(maxConcurrentBuilds, activeBuilds);
      const cwd = runOptions?.cwd ?? "";
      buildOrder.push(cwd);
      try {
        if (cwd === rootA) {
          markAStarted();
          await aRelease;
        }
      } finally {
        activeBuilds -= 1;
      }
    });
    const restoreHooks = __testSetIosSimulatorProcessHooks({ run, commandExists: () => true });
    const eventsB: IosSimulatorEventPayload[] = [];
    const serviceA = createIosSimulatorService({ projectRoot: rootA, logger: noopLogger });
    const serviceB = createIosSimulatorService({
      projectRoot: rootB,
      logger: noopLogger,
      onEvent: (event) => eventsB.push(event),
    });
    const serviceC = createIosSimulatorService({ projectRoot: rootC, logger: noopLogger });

    try {
      const launchA = serviceA.launch({ projectRoot: rootA, build: true });
      await aStarted;

      const launchB = serviceB.launch({ projectRoot: rootB, build: true });
      await vi.waitFor(() => {
        expect(
          eventsB.some((e) => e.type === "launch-progress" && e.progress.message === "Waiting for another Xcode build to finish..."),
        ).toBe(true);
      });

      const launchC = serviceC.launch({ projectRoot: rootC, build: true });
      await vi.waitFor(() => expect(buildOrder).toEqual([rootA]));
      serviceC.dispose();
      await expect(launchC).rejects.toThrow(/disposed/i);

      releaseA();
      await expect(launchA).resolves.toMatchObject({ bundleId: "com.prox.app" });
      await expect(launchB).resolves.toMatchObject({ bundleId: "com.prox.app" });
      expect(maxConcurrentBuilds).toBe(1);
      expect(buildOrder).toEqual([rootA, rootB]);
    } finally {
      releaseA();
      serviceA.dispose();
      serviceB.dispose();
      serviceC.dispose();
      restoreHooks();
      platformSpy.mockRestore();
      fs.rmSync(rootA, { recursive: true, force: true });
      fs.rmSync(rootB, { recursive: true, force: true });
      fs.rmSync(rootC, { recursive: true, force: true });
    }
  });

  it("queues claimTestRun FIFO with bounded timeout, noWait, and AbortSignal cancellation", async () => {
    const gate = createXcodeBuildGate();
    const first = await gate.claimTestRun("lane-1");
    expect(first).not.toBeNull();
    expect(gate.activeTestRun()).toEqual({ label: "lane-1" });

    // `noWait: true` returns null immediately when another run holds the lock.
    expect(await gate.claimTestRun("lane-nowait", { noWait: true })).toBeNull();

    // Bounded waitTimeoutMs returns null when the active run does not finish in time.
    expect(await gate.claimTestRun("lane-timeout", { waitTimeoutMs: 25 })).toBeNull();

    // Queued waiters are granted in strict FIFO order, and aborted waiters leave the queue.
    const order: string[] = [];
    const onWaiting = vi.fn();
    const queuedA = gate.claimTestRun("lane-a", { onWaiting }).then((claim) => {
      order.push("lane-a");
      return claim;
    });
    const abortB = new AbortController();
    const queuedB = gate.claimTestRun("lane-b", { signal: abortB.signal });
    const queuedC = gate.claimTestRun("lane-c").then((claim) => {
      order.push("lane-c");
      return claim;
    });

    expect(onWaiting).toHaveBeenCalledWith({ label: "lane-1" });
    abortB.abort("cancelled");
    await expect(queuedB).rejects.toMatchObject({ name: "AbortError", message: "cancelled" });

    first!.release();
    const claimA = await queuedA;
    expect(claimA).not.toBeNull();
    expect(gate.activeTestRun()).toEqual({ label: "lane-a" });
    expect(order).toEqual(["lane-a"]);

    claimA!.release();
    const claimC = await queuedC;
    expect(claimC).not.toBeNull();
    expect(gate.activeTestRun()).toEqual({ label: "lane-c" });
    expect(order).toEqual(["lane-a", "lane-c"]);
    claimC!.release();
    expect(gate.activeTestRun()).toBeNull();
  });

  it("serializes runTests behind active builds, queues concurrent runTests FIFO across projects, rejects invalid schemes before waiting, and aborts tests on dispose", async () => {
    const platformSpy = vi.spyOn(process, "platform", "get").mockReturnValue("darwin");
    const rootA = fs.mkdtempSync(path.join(os.tmpdir(), "ade-ios-testgate-a-"));
    const rootB = fs.mkdtempSync(path.join(os.tmpdir(), "ade-ios-testgate-b-"));
    writeMinimalXcodeProject(rootA);
    writeMinimalXcodeProject(rootB);

    let markBuildStarted!: () => void;
    const buildStarted = new Promise<void>((resolve) => { markBuildStarted = resolve; });
    let releaseBuild!: () => void;
    const buildRelease = new Promise<void>((resolve) => { releaseBuild = resolve; });
    const timeline: string[] = [];

    const run = makeSimulatorRunMock(async () => {
      timeline.push("build:start");
      markBuildStarted();
      await buildRelease;
      timeline.push("build:end");
    });
    const spawnedChildren: ChildProcess[] = [];
    const spawnSpy = vi.fn((_cmd: string, args: readonly string[] = []) => {
      const child = Object.assign(new EventEmitter(), {
        stdout: new PassThrough(),
        stderr: new PassThrough(),
        pid: undefined as number | undefined,
        exitCode: null as number | null,
        signalCode: null as NodeJS.Signals | null,
        kill: vi.fn(() => true),
      }) as unknown as ChildProcess;
      spawnedChildren.push(child);
      timeline.push(`test:spawn:${args.includes("build-for-testing") ? "build-only" : spawnedChildren.length}`);
      return child;
    }) as unknown as typeof spawn;

    const restoreHooks = __testSetIosSimulatorProcessHooks({ run, spawn: spawnSpy, commandExists: () => true });
    const serviceA = createIosSimulatorService({ projectRoot: rootA, logger: noopLogger, resolveLaneWorktreePath: () => rootA });
    const serviceB = createIosSimulatorService({ projectRoot: rootB, logger: noopLogger, resolveLaneWorktreePath: () => rootB });
    try {
      const launchA = serviceA.launch({ projectRoot: rootA, build: true });
      await buildStarted;

      const testsB = serviceB.runTests({ laneId: "lane-b", scheme: "Prox" });
      await vi.waitFor(() => {
        expect(timeline).toEqual(["build:start"]);
      });

      // Invalid project/scheme fails immediately without waiting behind testsB.
      await expect(
        serviceA.runTests({ laneId: "lane-a", projectPath: "Missing.xcodeproj" }),
      ).rejects.toThrow(/No \.xcodeproj or \.xcworkspace/);

      // A concurrent valid run queues FIFO behind testsB instead of failing immediately.
      const testsA = serviceA.runTests({ laneId: "lane-a", scheme: "Prox" });
      expect(spawnSpy).not.toHaveBeenCalled();

      releaseBuild();
      await expect(launchA).resolves.toMatchObject({ bundleId: "com.prox.app" });
      await vi.waitFor(() => expect(spawnSpy).toHaveBeenCalledTimes(1));
      expect(timeline).toEqual(["build:start", "build:end", "test:spawn:1"]);

      // Aborting testsB hands the FIFO test lock to queued testsA.
      serviceB.dispose();
      await expect(testsB).rejects.toMatchObject({ name: "AbortError" });
      expect(spawnedChildren[0]!.kill).toHaveBeenCalledWith("SIGTERM");

      await vi.waitFor(() => expect(spawnSpy).toHaveBeenCalledTimes(2));
      expect(timeline).toEqual(["build:start", "build:end", "test:spawn:1", "test:spawn:2"]);

      // Finish testsA cleanly.
      const childA = spawnedChildren[1]!;
      (childA.stdout as PassThrough).end("Test Suite 'All tests' passed.\nExecuted 1 test, with 0 failures\n** TEST SUCCEEDED **\n");
      (childA.stderr as PassThrough).end();
      childA.emit("close", 0);
      await expect(testsA).resolves.toMatchObject({ passed: true, testsExecuted: 1 });
    } finally {
      releaseBuild();
      serviceA.dispose();
      serviceB.dispose();
      restoreHooks();
      platformSpy.mockRestore();
      fs.rmSync(rootA, { recursive: true, force: true });
      fs.rmSync(rootB, { recursive: true, force: true });
    }
  });

  it("skips simulator boot on runTests --build-only and uses 180s first-boot timeout with daex apple stop hint", async () => {
    const platformSpy = vi.spyOn(process, "platform", "get").mockReturnValue("darwin");
    const root = fs.mkdtempSync(path.join(os.tmpdir(), "ade-ios-buildonly-"));
    writeMinimalXcodeProject(root);

    const shutdownDevicesJson = JSON.stringify({
      devices: {
        "com.apple.CoreSimulator.SimRuntime.iOS-26-3": [
          {
            name: "iPhone 17 Pro",
            udid: "device-fresh",
            state: "Shutdown",
            isAvailable: true,
            deviceTypeIdentifier: "com.apple.CoreSimulator.SimDeviceType.iPhone-17-Pro",
          },
        ],
      },
    });
    const simctlCalls: Array<{ args: string[]; timeoutMs?: number }> = [];
    const run = vi.fn(async (command: string, commandArgs: string[], runOptions?: { timeoutMs?: number }) => {
      if (command === "xcrun" && commandArgs[0] === "simctl") {
        simctlCalls.push({ args: commandArgs, timeoutMs: runOptions?.timeoutMs });
        if (commandArgs.join(" ") === "simctl list devices available --json") return { stdout: shutdownDevicesJson, stderr: "" };
        if (commandArgs.join(" ") === "simctl list runtimes available --json") return { stdout: simulatorRuntimesJson, stderr: "" };
        if (commandArgs[1] === "create") return { stdout: "device-fresh\n", stderr: "" };
        if (commandArgs[1] === "bootstatus") {
          const err = Object.assign(new Error("timed out"), { killed: true, signal: "SIGTERM", stderr: "" });
          throw err;
        }
      }
      return { stdout: "", stderr: "" };
    });
    const spawnSpy = vi.fn(() => {
      const child = Object.assign(new EventEmitter(), {
        stdout: new PassThrough(),
        stderr: new PassThrough(),
        pid: undefined as number | undefined,
        exitCode: null as number | null,
        signalCode: null as NodeJS.Signals | null,
        kill: vi.fn(() => true),
      }) as unknown as ChildProcess;
      queueMicrotask(() => {
        (child.stdout as PassThrough).end("** TEST BUILD SUCCEEDED **\n");
        (child.stderr as PassThrough).end();
        child.emit("close", 0);
      });
      return child;
    }) as unknown as typeof spawn;

    const restoreHooks = __testSetIosSimulatorProcessHooks({ run, spawn: spawnSpy, commandExists: () => true });
    const service = createIosSimulatorService({ projectRoot: root, logger: noopLogger, resolveLaneWorktreePath: () => root });
    try {
      const result = await service.runTests({ laneId: "lane-buildonly", scheme: "Prox", buildOnly: true });
      expect(result.passed).toBe(true);
      expect((result as { buildOnly?: boolean }).buildOnly).toBe(true);
      // Must NOT boot or wait on bootstatus for --build-only.
      expect(simctlCalls.some((c) => c.args[1] === "boot" || c.args[1] === "bootstatus")).toBe(false);

      // Now run a full test on that freshly created simulator: bootstatus gets 180s timeout and names `daex apple stop`.
      await expect(service.runTests({ laneId: "lane-buildonly", scheme: "Prox" }))
        .rejects.toThrow(/180s.*daex apple stop/);
      const bootstatusCall = simctlCalls.find((c) => c.args[1] === "bootstatus");
      expect(bootstatusCall?.timeoutMs).toBe(180_000);
    } finally {
      service.dispose();
      restoreHooks();
      platformSpy.mockRestore();
      fs.rmSync(root, { recursive: true, force: true });
    }
  });

  it("aborts in-flight streamed xcodebuild process groups (SIGTERM -> SIGKILL), destroys pipes, and skips pre-aborted commands", async () => {
    const preAborted = new AbortController();
    preAborted.abort("already cancelled");
    const neverSpawn = vi.fn();
    await expect(runStreamedCommand("xcodebuild", ["build"], {
      signal: preAborted.signal,
      spawnProcess: neverSpawn as unknown as typeof spawn,
    })).rejects.toMatchObject({ name: "AbortError", message: "already cancelled" });
    expect(neverSpawn).not.toHaveBeenCalled();

    vi.useFakeTimers();
    let probeBehavior: "alive" | "eperm" | "esrch" = "alive";
    const killSpy = vi.spyOn(process, "kill").mockImplementation((_pid: number, sig?: string | number) => {
      if (sig === 0) {
        if (probeBehavior === "esrch") throw Object.assign(new Error("ESRCH"), { code: "ESRCH" });
        if (probeBehavior === "eperm") throw Object.assign(new Error("EPERM"), { code: "EPERM" });
      }
      return true as const;
    });
    let child!: ChildProcess;
    const spawnSpy = vi.fn(() => {
      const c = new EventEmitter() as ChildProcess;
      c.stdout = new PassThrough();
      c.stderr = new PassThrough();
      Object.assign(c, { pid: 535353, exitCode: null, signalCode: null });
      c.kill = vi.fn(() => true) as unknown as ChildProcess["kill"];
      child = c;
      return c;
    }) as unknown as typeof spawn;
    try {
      const controller = new AbortController();
      let teardownDone = false;
      let teardownPromise: Promise<void> | null = null;
      const unconfirmedSpy = vi.fn();
      const promise = runStreamedCommand("xcodebuild", ["build"], {
        platform: "darwin",
        signal: controller.signal,
        spawnProcess: spawnSpy,
        onTeardownPending: (done) => {
          teardownPromise = done.then(() => {
            teardownDone = true;
          });
        },
        onUnconfirmedTeardown: unconfirmedSpy,
      });
      expect(spawnSpy).toHaveBeenCalledTimes(1);

      controller.abort("superseded launch");
      await expect(promise).rejects.toMatchObject({ name: "AbortError", message: "superseded launch" });
      expect(killSpy).toHaveBeenCalledWith(-535353, "SIGTERM");
      expect(child.stdout?.destroyed).toBe(true);
      expect(child.stderr?.destroyed).toBe(true);
      expect(teardownPromise).not.toBeNull();
      expect(teardownDone).toBe(false);

      // SIGKILL delivery alone does not mark teardown complete, and EPERM is not proof of exit.
      vi.advanceTimersByTime(5_000);
      expect(killSpy).toHaveBeenCalledWith(-535353, "SIGKILL");
      probeBehavior = "eperm";
      vi.advanceTimersByTime(100);
      await Promise.resolve();
      expect(teardownDone).toBe(false);

      // Only ESRCH confirms the process group exited and settles teardown cleanly.
      probeBehavior = "esrch";
      vi.advanceTimersByTime(50);
      await teardownPromise;
      expect(teardownDone).toBe(true);
      expect(unconfirmedSpy).not.toHaveBeenCalled();

      // Windows path uses the injected child-tree terminator instead of spawning taskkill on synthetic PIDs.
      const winTreeKill = vi.fn(() => true);
      let winChild!: ChildProcess;
      const winSpawn = vi.fn(() => {
        const c = new EventEmitter() as ChildProcess;
        c.stdout = new PassThrough();
        c.stderr = new PassThrough();
        Object.assign(c, { pid: 757575, exitCode: null, signalCode: null });
        c.kill = vi.fn(() => true) as unknown as ChildProcess["kill"];
        winChild = c;
        return c;
      }) as unknown as typeof spawn;
      const winController = new AbortController();
      let winDone = false;
      let winTeardown: Promise<void> | null = null;
      const winPromise = runStreamedCommand("xcodebuild", ["build"], {
        platform: "win32",
        signal: winController.signal,
        spawnProcess: winSpawn,
        signalChildTree: winTreeKill,
        onTeardownPending: (done) => {
          winTeardown = done.then(() => {
            winDone = true;
          });
        },
      });
      winController.abort("windows cancel");
      await expect(winPromise).rejects.toMatchObject({ name: "AbortError", message: "windows cancel" });
      expect(winTreeKill).toHaveBeenCalledWith(winChild, "SIGTERM");
      Object.assign(winChild, { exitCode: 1 });
      winChild.emit("exit", 1, null);
      await winTeardown;
      expect(winDone).toBe(true);

      // Clean exit on SIGTERM clears the armed SIGKILL timer (PID-reuse guard) and settles teardown immediately.
      killSpy.mockClear();
      probeBehavior = "alive";
      let cleanChild!: ChildProcess;
      const cleanSpawn = vi.fn(() => {
        const c = new EventEmitter() as ChildProcess;
        c.stdout = new PassThrough();
        c.stderr = new PassThrough();
        Object.assign(c, { pid: 646464, exitCode: null, signalCode: null });
        c.kill = vi.fn(() => true) as unknown as ChildProcess["kill"];
        cleanChild = c;
        return c;
      }) as unknown as typeof spawn;
      const cleanController = new AbortController();
      let cleanDone = false;
      let cleanTeardown: Promise<void> | null = null;
      const cleanPromise = runStreamedCommand("xcodebuild", ["build"], {
        platform: "darwin",
        signal: cleanController.signal,
        spawnProcess: cleanSpawn,
        onTeardownPending: (done) => {
          cleanTeardown = done.then(() => {
            cleanDone = true;
          });
        },
      });
      cleanController.abort("cancelled cleanly");
      await expect(cleanPromise).rejects.toMatchObject({ name: "AbortError", message: "cancelled cleanly" });
      expect(cleanDone).toBe(false);
      probeBehavior = "esrch";
      Object.assign(cleanChild, { signalCode: "SIGTERM" });
      cleanChild.emit("exit", null, "SIGTERM");
      await cleanTeardown;
      expect(cleanDone).toBe(true);
      vi.advanceTimersByTime(5_000);
      expect(killSpy).not.toHaveBeenCalledWith(-646464, "SIGKILL");

      // Aborting after child emitted `exit` (before `close`) must settle teardown immediately without deadlocking.
      let raceChild!: ChildProcess;
      const raceSpawn = vi.fn(() => {
        const c = new EventEmitter() as ChildProcess;
        c.stdout = new PassThrough();
        c.stderr = new PassThrough();
        Object.assign(c, { pid: 747474, exitCode: null, signalCode: null });
        c.kill = vi.fn(() => true) as unknown as ChildProcess["kill"];
        raceChild = c;
        return c;
      }) as unknown as typeof spawn;
      const raceController = new AbortController();
      let raceDone = false;
      let raceTeardown: Promise<void> | null = null;
      const racePromise = runStreamedCommand("xcodebuild", ["build"], {
        platform: "darwin",
        signal: raceController.signal,
        spawnProcess: raceSpawn,
        onTeardownPending: (done) => {
          raceTeardown = done.then(() => {
            raceDone = true;
          });
        },
      });
      probeBehavior = "esrch";
      Object.assign(raceChild, { exitCode: 0 });
      raceChild.emit("exit", 0, null);
      raceController.abort("aborted between exit and close");
      await expect(racePromise).rejects.toMatchObject({ name: "AbortError", message: "aborted between exit and close" });
      await raceTeardown;
      expect(raceDone).toBe(true);
    } finally {
      killSpy.mockRestore();
      vi.useRealTimers();
    }
  });

  it("stops a quiet build only when its compilers are idle too, and ends one that loops for ever", async () => {
    // Xcode 27's real tree: every tool has its own process group, so only the parent links find it.
    const listing = (compilerTime: string) => [
      "    1     0     1 179:18.88",
      "  500    20   500   0:05.19",
      "  501   500   501   0:29.59",
      `  502   501   502 ${compilerTime}`,
      "  503     1   500   0:01.00",
      "  900     1   900 990:00.00",
    ].join("\n");
    expect(processTreeCpuMs(listing("1-01:02:03"), 500)).toEqual(
      new Map([[500, 5_190], [501, 29_590], [502, 90_123_000], [503, 1_000]]),
    );

    const minute = 60_000;
    const limit = XCODEBUILD_STALL_MS / minute;
    vi.useFakeTimers();
    let child!: ChildProcess;
    const killSpy = vi.spyOn(process, "kill").mockImplementation((_pid: number, sig?: string | number) => {
      if (sig === 0) throw Object.assign(new Error("ESRCH"), { code: "ESRCH" });
      queueMicrotask(() => child.emit("close", null, "SIGTERM"));
      return true as const;
    });
    /** Minutes until the build was stopped, and what it said. */
    const stoppedAfter = async (busyMinutes: number, outputAtMinute: number | null = null) => {
      const startedAt = Date.now();
      let cpuSeconds = 0;
      const run = runStreamedCommand("xcodebuild", ["build"], {
        platform: "darwin",
        stallTimeoutMs: XCODEBUILD_STALL_MS,
        spawnProcess: (() => {
          child = new EventEmitter() as ChildProcess;
          child.stdout = new PassThrough();
          child.stderr = new PassThrough();
          return Object.assign(child, { pid: 500, exitCode: null, signalCode: null });
        }) as unknown as typeof spawn,
        readTreeCpuMs: async (rootPid) => {
          if (Date.now() - startedAt <= busyMinutes * minute) cpuSeconds += 10;
          return processTreeCpuMs(listing(`0:${cpuSeconds}`), rootPid);
        },
      });
      let stopped: { at: number; message: string } | null = null;
      run.catch((error: Error) => { stopped = { at: Math.floor((Date.now() - startedAt) / minute), message: error.message }; });
      for (let at = 0; !stopped && at < limit * 6; at += 1) {
        if (at === outputAtMinute) child.stdout?.emit("data", "CompileSwift normal arm64\n");
        await vi.advanceTimersByTimeAsync(minute);
      }
      return stopped as { at: number; message: string } | null;
    };
    try {
      expect(await stoppedAfter(0)).toMatchObject({
        at: limit,
        message: expect.stringContaining(`printed nothing for ${limit} minutes and used no processor time`),
      });
      expect((await stoppedAfter(0, 10))?.at).toBe(limit + 10);
      expect((await stoppedAfter(limit + 5))?.at).toBe(limit * 2 + 5);
      expect(await stoppedAfter(Infinity)).toMatchObject({
        at: limit * 4,
        message: expect.stringMatching(new RegExp(`printed nothing for ${limit * 4} minutes, so`, "u")),
      });
    } finally {
      killSpy.mockRestore();
      vi.useRealTimers();
    }
  });
});
