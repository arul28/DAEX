import { EventEmitter } from "node:events";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { PassThrough } from "node:stream";
import type { ChildProcess } from "node:child_process";
import { describe, it, expect, vi, afterEach } from "vitest";
import {
  __testResetSharedSimHelperClients,
  __testSetSharedSimHelperFactory,
  acquireSharedSimHelperClient,
  APPLE_HELPER_UNAVAILABLE_CODE,
  createSimHelperClient,
  resolveSimHelperExecutablePath,
  simHelperExecutableCandidates,
  SIM_HELPER_EXITED_EVENT,
  SimHelperError,
} from "./simHelperClient";
import {
  __testSetIosSimulatorProcessHooks,
  createIosSimulatorService,
} from "./iosSimulatorService";

const noopLogger = {
  info: () => {},
  debug: () => {},
  warn: () => {},
  error: () => {},
};

/**
 * A stand-in for the Swift helper: a child whose stdin this test can read and
 * whose stdout it can write. Everything below asserts on the NDJSON that
 * crosses that boundary, because that IS the contract.
 */
function fakeHelperProcess(pid?: number): ChildProcess & { writeLine: (value: unknown) => void; lines: () => string[] } {
  const child = new EventEmitter() as ChildProcess & { writeLine: (value: unknown) => void; lines: () => string[] };
  const stdin = new PassThrough();
  const stdout = new PassThrough();
  const stderr = new PassThrough();
  const written: string[] = [];
  stdin.on("data", (chunk: Buffer) => {
    for (const line of chunk.toString("utf8").split("\n")) {
      if (line.trim()) written.push(line.trim());
    }
  });
  child.stdin = stdin as unknown as ChildProcess["stdin"];
  child.stdout = stdout as unknown as ChildProcess["stdout"];
  child.stderr = stderr as unknown as ChildProcess["stderr"];
  // Default to no synthetic OS pid so dispose()'s delayed kill timer never
  // sends SIGKILL to a real process group; mirror Node's ChildProcess by
  // stamping exitCode/signalCode when exit fires.
  Object.assign(child, { pid, exitCode: null, signalCode: null });
  child.on("exit", (code: number | null, signal: NodeJS.Signals | null) => {
    Object.assign(child, { exitCode: code, signalCode: signal });
  });
  child.kill = (() => true) as ChildProcess["kill"];
  child.writeLine = (value: unknown) => stdout.write(`${JSON.stringify(value)}\n`);
  child.lines = () => [...written];
  return child;
}

describe("simHelperClient binary resolution", () => {
  it("prefers the override, then the packaged drop, then a dev swift build", () => {
    const candidates = simHelperExecutableCandidates({
      resourcesPath: "/Applications/ADE.app/Contents/Resources",
      searchRoots: ["/repo/apps/desktop"],
      env: { ADE_SIM_HELPER_PATH: "/tmp/mine" },
    });

    expect(candidates[0]).toBe("/tmp/mine");
    expect(candidates[1]).toBe("/Applications/ADE.app/Contents/Resources/native/ade-sim-helper");
    expect(candidates).toContain("/repo/apps/desktop/resources/native/ade-sim-helper");
    // `npm run build:sim-helper` is not part of `dev`, so the raw swift build
    // product has to be reachable or the whole surface is dead in a checkout.
    expect(candidates).toContain("/repo/apps/desktop/native/ADESimHelper/.build/release/ADESimHelper");
  });

  it("answers a concrete absent path when nothing exists, so the error names a file", () => {
    const resolved = resolveSimHelperExecutablePath({
      resourcesPath: "/res",
      searchRoots: [],
      env: {},
      exists: () => false,
      spotlight: () => null,
    });

    expect(resolved).toBe("/res/native/ade-sim-helper");
  });
});

describe("simHelperClient protocol", () => {
  it("correlates replies by id, not by arrival order", async () => {
    // One helper drives every simulator on the Mac, so two devices' replies
    // interleave. Correlating by order is the obvious way to hand device A's
    // accessibility tree to device B.
    const child = fakeHelperProcess();
    const client = createSimHelperClient({
      binaryPath: __filename,
      logger: noopLogger,
      platform: "darwin",
      spawnHelper: () => child,
    });

    try {
      const first = client.send({ type: "ax-describe", udid: "device-1" });
      const second = client.send({ type: "ax-describe", udid: "device-2" });
      await vi.waitFor(() => expect(child.lines()).toHaveLength(2));
      const ids = child.lines().map((line) => JSON.parse(line).id as string);

      // Answered in reverse.
      child.writeLine({ type: "ok", id: ids[1], tree: "second" });
      child.writeLine({ type: "ok", id: ids[0], tree: "first" });

      expect(await first).toMatchObject({ tree: "first" });
      expect(await second).toMatchObject({ tree: "second" });
    } finally {
      client.dispose();
    }
  });

  it("writes nothing between a gesture's steps, and frees the line when a step fails", async () => {
    // The helper reads one line at a time: a snapshot written between a tap's
    // begin and end held the finger down for as long as the snapshot took.
    const child = fakeHelperProcess();
    const client = createSimHelperClient({
      binaryPath: __filename,
      logger: noopLogger,
      platform: "darwin",
      spawnHelper: () => child,
    });
    const answerLast = () => {
      const last = JSON.parse(child.lines().at(-1)!) as { id: string; type: string };
      child.writeLine({ type: "ok", id: last.id, echo: last.type });
    };
    try {
      const tap = client.sendGesture(async (send) => {
        await send({ type: "touch", udid: "device-1", phase: "begin" });
        await send({ type: "touch", udid: "device-1", phase: "end" });
        return "tapped";
      });
      await vi.waitFor(() => expect(child.lines()).toHaveLength(1));
      const snapshot = client.send({ type: "ax-describe", udid: "device-2" });
      answerLast();
      await vi.waitFor(() => expect(child.lines()).toHaveLength(2));
      expect(JSON.parse(child.lines()[1]!)).toMatchObject({ type: "touch", phase: "end" });
      answerLast();
      expect(await tap).toBe("tapped");
      await vi.waitFor(() => expect(child.lines()).toHaveLength(3));
      expect(JSON.parse(child.lines()[2]!)).toMatchObject({ type: "ax-describe" });
      answerLast();
      expect(await snapshot).toMatchObject({ echo: "ax-describe" });

      // A gesture whose step fails does not keep later commands waiting.
      const failed = client.sendGesture(async (send) => {
        await send({ type: "touch", udid: "device-1", phase: "begin" });
        throw new Error("finger slipped");
      });
      await vi.waitFor(() => expect(child.lines()).toHaveLength(4));
      answerLast();
      await expect(failed).rejects.toThrow("finger slipped");
      const after = client.send({ type: "ax-describe", udid: "device-2" });
      await vi.waitFor(() => expect(child.lines()).toHaveLength(5));
      answerLast();
      expect(await after).toMatchObject({ echo: "ax-describe" });
    } finally {
      client.dispose();
    }
  });

  it("rejects with the helper's own code and message", async () => {
    const child = fakeHelperProcess();
    const client = createSimHelperClient({
      binaryPath: __filename,
      logger: noopLogger,
      platform: "darwin",
      spawnHelper: () => child,
    });

    try {
      const pending = client.send({ type: "touch", udid: "nope" });
      await vi.waitFor(() => expect(child.lines()).toHaveLength(1));
      const id = JSON.parse(child.lines()[0]).id as string;
      child.writeLine({ type: "error", id, code: "unknown-device", message: "No simulator with UDID nope." });

      await expect(pending).rejects.toMatchObject({ code: "unknown-device" });
      await expect(pending).rejects.toBeInstanceOf(SimHelperError);
    } finally {
      client.dispose();
    }
  });

  it("fans out unsolicited events and reports ready", async () => {
    const child = fakeHelperProcess();
    const client = createSimHelperClient({
      binaryPath: __filename,
      logger: noopLogger,
      platform: "darwin",
      spawnHelper: () => child,
    });
    const seen: string[] = [];
    client.onEvent((event) => seen.push(event.type));

    try {
      // A send is what starts the child; nothing subscribes to a dead process.
      void client.send({ type: "list-devices" }).catch(() => {});
      child.writeLine({ type: "ready", protocol: 1, pid: 5150 });
      await vi.waitFor(() => expect(client.isReady()).toBe(true));
      expect(client.protocolVersion()).toBe(1);

      // Unit 2C's record-* events have no request id and must still arrive.
      child.writeLine({ type: "record-stopped", udid: "device-1", path: "/tmp/a.mp4" });
      await vi.waitFor(() => expect(seen).toContain("record-stopped"));
      expect(seen).toContain("ready");
    } finally {
      client.dispose();
    }
  });

  it("answers waitUntilReady only once the capabilities are read, also across a restart, and gives up in time", async () => {
    // The first stream after a restart asked for the capabilities before the
    // `ready` line, read none, and started the wrong encoder.
    const children = [fakeHelperProcess(), fakeHelperProcess()];
    let spawned = 0;
    const client = createSimHelperClient({
      binaryPath: __filename,
      logger: noopLogger,
      platform: "darwin",
      restartDelayMs: 1,
      spawnHelper: () => children[spawned++]!,
    });
    try {
      expect(await client.waitUntilReady(5)).toBe(false);
      const waited = client.waitUntilReady().then((isReady) => [isReady, client.hasCapability?.("streamProfiles")]);
      children[0]!.emit("exit", 1, null);
      await vi.waitFor(() => expect(spawned).toBe(2));
      children[1]!.writeLine({ type: "ready", protocol: 1, pid: 5151, capabilities: ["streamProfiles"] });
      expect(await waited).toEqual([true, true]);
    } finally {
      client.dispose();
    }
    expect(await client.waitUntilReady()).toBe(false);
  });

  it("posts live input at once, in the middle of a gesture, with no request id", async () => {
    const child = fakeHelperProcess();
    const client = createSimHelperClient({
      binaryPath: __filename,
      logger: noopLogger,
      platform: "darwin",
      spawnHelper: () => child,
    });
    try {
      // It never starts a helper: there is nothing live to send input to.
      expect(client.post({ type: "touch-live", udid: "device-1" })).toBe(false);
      const gesture = client.sendGesture((send) => send({ type: "touch", udid: "device-1", phase: "begin" }));
      void gesture.catch(() => {});
      await vi.waitFor(() => expect(child.lines()).toHaveLength(1));
      expect(client.post({ type: "touch-live", udid: "device-1", g: 1 })).toBe(true);
      await vi.waitFor(() => expect(child.lines()).toHaveLength(2));
      expect(JSON.parse(child.lines()[1]!)).toEqual({ type: "touch-live", udid: "device-1", g: 1 });
    } finally {
      client.dispose();
    }
    expect(client.post({ type: "touch-live", udid: "device-1" })).toBe(false);
  });

  it("stops a helper that speaks another protocol and does not restart it", async () => {
    // A standalone brain may find an ADE.app helper from another release. A
    // helper on another protocol would mis-parse every command; it is stopped
    // at its ready line, every waiting command fails with the reason, and the
    // same binary is not spawned again.
    const child = fakeHelperProcess();
    const spawnHelper = vi.fn(() => child);
    const client = createSimHelperClient({
      binaryPath: __filename,
      logger: noopLogger,
      platform: "darwin",
      restartDelayMs: 1,
      spawnHelper,
    });

    try {
      const pending = client.send({ type: "list-devices" });
      await vi.waitFor(() => expect(child.lines()).toHaveLength(1));
      child.writeLine({ type: "ready", protocol: 2, pid: 5150 });

      await expect(pending).rejects.toMatchObject({ code: APPLE_HELPER_UNAVAILABLE_CODE, message: expect.stringContaining("protocol 2") });
      expect(client.isReady()).toBe(false);
      expect(client.refusedProtocol()).toBe(2);
      await expect(client.send({ type: "list-devices" })).rejects.toMatchObject({ message: expect.stringContaining("protocol 2") });
      expect(spawnHelper).toHaveBeenCalledTimes(1);
    } finally {
      client.dispose();
    }
  });

  it("fails every in-flight request when the helper dies", async () => {
    // A command whose helper died did not run. Resolving it after the restart
    // would report a tap that never landed.
    const child = fakeHelperProcess();
    const client = createSimHelperClient({
      binaryPath: __filename,
      logger: noopLogger,
      platform: "darwin",
      restartDelayMs: 10_000,
      spawnHelper: () => child,
    });

    try {
      const pending = client.send({ type: "ax-describe", udid: "device-1" });
      await vi.waitFor(() => expect(child.lines()).toHaveLength(1));
      child.emit("exit", 1, null);

      await expect(pending).rejects.toMatchObject({ code: APPLE_HELPER_UNAVAILABLE_CODE });
      expect(client.isReady()).toBe(false);
      expect(client.pid()).toBeNull();
    } finally {
      client.dispose();
    }
  });

  it("announces an unexpected exit with the dead pid, and stays quiet on dispose", async () => {
    // The service keys stream state on the helper's pid. Without this event a
    // restarted helper left the lane saying `running` on a dead port.
    const child = fakeHelperProcess(5150);
    const client = createSimHelperClient({
      binaryPath: __filename,
      logger: noopLogger,
      platform: "darwin",
      restartDelayMs: 10_000,
      spawnHelper: () => child,
    });
    const seen: Array<Record<string, unknown>> = [];
    client.onEvent((event) => seen.push(event));

    try {
      void client.send({ type: "list-devices" }).catch(() => {});
      await vi.waitFor(() => expect(child.lines()).toHaveLength(1));
      child.emit("exit", null, "SIGKILL");

      expect(seen).toContainEqual({ type: SIM_HELPER_EXITED_EVENT, hadPending: true, pid: 5150, code: null, signal: "SIGKILL" });
    } finally {
      client.dispose();
    }

    const disposedChild = fakeHelperProcess();
    const disposedClient = createSimHelperClient({
      binaryPath: __filename,
      logger: noopLogger,
      platform: "darwin",
      spawnHelper: () => disposedChild,
    });
    const disposedSeen: string[] = [];
    disposedClient.onEvent((event) => disposedSeen.push(event.type));
    void disposedClient.send({ type: "list-devices" }).catch(() => {});
    await vi.waitFor(() => expect(disposedChild.lines()).toHaveLength(1));
    disposedClient.dispose();
    disposedChild.emit("exit", 0, null);
    expect(disposedSeen).not.toContain(SIM_HELPER_EXITED_EVENT);
  });

  it("refuses off macOS instead of spawning anything", async () => {
    const spawnHelper = vi.fn();
    const client = createSimHelperClient({
      binaryPath: __filename,
      logger: noopLogger,
      platform: "win32",
      spawnHelper: spawnHelper as never,
    });

    try {
      await expect(client.send({ type: "list-devices" })).rejects.toMatchObject({
        code: APPLE_HELPER_UNAVAILABLE_CODE,
      });
      expect(spawnHelper).not.toHaveBeenCalled();
    } finally {
      client.dispose();
    }
  });

  it("sends an in-band quit before any signal on dispose", async () => {
    const child = fakeHelperProcess();
    const client = createSimHelperClient({
      binaryPath: __filename,
      logger: noopLogger,
      platform: "darwin",
      spawnHelper: () => child,
    });
    void client.send({ type: "list-devices" }).catch(() => {});
    await vi.waitFor(() => expect(child.lines()).toHaveLength(1));

    client.dispose();

    await vi.waitFor(() => {
      expect(child.lines().map((line) => JSON.parse(line).type)).toContain("quit");
    });
  });
});

describe("simHelperClient shared refcounted pool", () => {
  afterEach(() => {
    __testResetSharedSimHelperClients();
  });

  it("shares one helper client by normalized binaryPath, isolates listeners, and disposes only when refCount hits zero", async () => {
    const children: Array<ReturnType<typeof fakeHelperProcess>> = [];
    const spawnSpy = vi.fn(() => {
      const child = fakeHelperProcess();
      children.push(child);
      return child;
    });
    const restoreFactory = __testSetSharedSimHelperFactory((opts) =>
      createSimHelperClient({ ...opts, platform: "darwin", spawnHelper: spawnSpy }),
    );
    try {
      const leaseA = acquireSharedSimHelperClient({
        binaryPath: __filename,
        logger: noopLogger,
        platform: "darwin",
      });
      // Non-canonical path pointing to the exact same binary shares the same entry.
      const leaseB = acquireSharedSimHelperClient({
        binaryPath: `${__filename}/../${__filename.split(/[\\/]/).pop()}`,
        logger: noopLogger,
        platform: "darwin",
      });

      expect(leaseA.client.send).toBe(leaseB.client.send);
      expect(leaseA.client.dispose).toBe(leaseA.release);
      expect(leaseB.client.dispose).toBe(leaseB.release);

      const eventsA: string[] = [];
      const eventsB: string[] = [];
      const offA = leaseA.client.onEvent((event) => eventsA.push(event.type));
      const offB = leaseB.client.onEvent((event) => eventsB.push(event.type));

      const reqA = leaseA.client.send({ type: "list-devices" });
      await vi.waitFor(() => expect(children[0]?.lines()).toHaveLength(1));
      expect(spawnSpy).toHaveBeenCalledTimes(1);
      const idA = JSON.parse(children[0]!.lines()[0]!).id as string;
      children[0]!.writeLine({ type: "ok", id: idA, devices: [] });
      await expect(reqA).resolves.toMatchObject({ devices: [] });

      // Release A via lease.client.dispose() (plus idempotent double-release): B must keep working.
      offA();
      leaseA.client.dispose();
      leaseA.release();

      children[0]!.writeLine({ type: "record-stopped", udid: "device-1" });
      await vi.waitFor(() => expect(eventsB).toContain("record-stopped"));
      expect(eventsA).not.toContain("record-stopped");

      const reqB = leaseB.client.send({ type: "list-devices" });
      await vi.waitFor(() => expect(children[0]!.lines()).toHaveLength(2));
      const idB = JSON.parse(children[0]!.lines()[1]!).id as string;
      children[0]!.writeLine({ type: "ok", id: idB, devices: ["still-up"] });
      await expect(reqB).resolves.toMatchObject({ devices: ["still-up"] });

      // Last holder releasing disposes the shared helper (sends quit).
      offB();
      leaseB.release();
      await vi.waitFor(() => {
        expect(children[0]!.lines().map((line) => JSON.parse(line).type)).toContain("quit");
      });

      // Acquiring again after refCount reached 0 creates a fresh client.
      const leaseC = acquireSharedSimHelperClient({
        binaryPath: __filename,
        logger: noopLogger,
        platform: "darwin",
      });
      expect(leaseC.client.send).not.toBe(leaseA.client.send);
      leaseC.release();
    } finally {
      restoreFactory();
    }
  });

  it("bypasses the shared pool when spawnHelper is injected and never spawns off macOS", async () => {
    const childA = fakeHelperProcess();
    const childB = fakeHelperProcess();
    const leaseA = acquireSharedSimHelperClient({
      binaryPath: __filename,
      logger: noopLogger,
      platform: "darwin",
      spawnHelper: () => childA,
    });
    const leaseB = acquireSharedSimHelperClient({
      binaryPath: __filename,
      logger: noopLogger,
      platform: "darwin",
      spawnHelper: () => childB,
    });
    expect(leaseA.client).not.toBe(leaseB.client);
    leaseA.release();
    leaseB.release();

    const winSpawn = vi.fn();
    const restoreFactory = __testSetSharedSimHelperFactory((opts) =>
      createSimHelperClient({ ...opts, spawnHelper: winSpawn as never }),
    );
    try {
      const winLease = acquireSharedSimHelperClient({
        binaryPath: __filename,
        logger: noopLogger,
        platform: "win32",
      });
      await expect(winLease.client.send({ type: "list-devices" })).rejects.toMatchObject({
        code: APPLE_HELPER_UNAVAILABLE_CODE,
      });
      expect(winSpawn).not.toHaveBeenCalled();
      winLease.release();
    } finally {
      restoreFactory();
    }
  });

  it("shares one helper across two createIosSimulatorService instances and disposes only when the last project disposes", async () => {
    const platformSpy = vi.spyOn(process, "platform", "get").mockReturnValue("darwin");
    const rootA = fs.mkdtempSync(path.join(os.tmpdir(), "ade-ios-shared-a-"));
    const rootB = fs.mkdtempSync(path.join(os.tmpdir(), "ade-ios-shared-b-"));
    const child = fakeHelperProcess();
    const nonEmptyTree = JSON.stringify([
      { type: "Application", AXLabel: "Settings", frame: { x: 0, y: 0, width: 393, height: 852 }, children: [] },
    ]);
    child.stdin!.on("data", (chunk: Buffer) => {
      for (const raw of chunk.toString("utf8").split("\n")) {
        const trimmed = raw.trim();
        if (!trimmed) continue;
        const parsed = JSON.parse(trimmed) as Record<string, unknown>;
        if (typeof parsed.id === "string" && parsed.type !== "quit") {
          child.writeLine({
            type: "ok",
            id: parsed.id,
            tree: nonEmptyTree,
            pointWidth: 393,
            pointHeight: 852,
            scale: 3,
            frameSeq: 1,
            frameHash: "h1",
          });
        }
      }
    });
    const spawnSpy = vi.fn(() => {
      queueMicrotask(() => child.writeLine({ type: "ready", protocol: 1, pid: 5150 }));
      return child;
    });
    const factorySpy = vi.fn((opts: Parameters<typeof createSimHelperClient>[0]) =>
      createSimHelperClient({ ...opts, binaryPath: __filename, platform: "darwin", spawnHelper: spawnSpy }),
    );
    const restoreSharedFactory = __testSetSharedSimHelperFactory(factorySpy);
    const restoreHooks = __testSetIosSimulatorProcessHooks({
      run: async (command, commandArgs) => {
        if (command === "xcrun" && commandArgs.join(" ") === "simctl list devices available --json") {
          return {
            stdout: JSON.stringify({
              devices: {
                "com.apple.CoreSimulator.SimRuntime.iOS-26-3": [
                  { name: "iPhone 17 Pro", udid: "device-1", state: "Booted", isAvailable: true },
                ],
              },
            }),
            stderr: "",
          };
        }
        return { stdout: "", stderr: "" };
      },
      commandExists: () => true,
    });

    const eventsB: Array<{ type: string } & Record<string, unknown>> = [];
    const serviceA = createIosSimulatorService({ projectRoot: rootA, logger: noopLogger, resolveLaneWorktreePath: () => rootA });
    const serviceB = createIosSimulatorService({
      projectRoot: rootB,
      logger: noopLogger,
      resolveLaneWorktreePath: () => rootB,
      onEvent: (event) => eventsB.push(event as { type: string } & Record<string, unknown>),
    });
    try {
      await serviceA.getScreenSnapshot({ laneId: "lane-a", deviceUdid: "device-1", includeScreenshot: false });
      await serviceB.getScreenSnapshot({ laneId: "lane-b", deviceUdid: "device-1", includeScreenshot: false });
      expect(factorySpy).toHaveBeenCalledTimes(1);
      expect(spawnSpy).toHaveBeenCalledTimes(1);

      // Posture events for a device not owned or streamed by Project B must not bleed into Project B.
      child.writeLine({ type: "posture-changed", udid: "other-project-duo", pose: "open", panel: "inner" });
      await serviceB.getScreenSnapshot({ laneId: "lane-b", deviceUdid: "device-1", includeScreenshot: false });
      expect(eventsB.some((event) => event.type === "apple.device.posture" && event.udid === "other-project-duo")).toBe(false);

      serviceA.dispose();
      expect(child.lines().some((line) => JSON.parse(line).type === "quit")).toBe(false);

      await expect(
        serviceB.getScreenSnapshot({ laneId: "lane-b", deviceUdid: "device-1", includeScreenshot: false }),
      ).resolves.toMatchObject({ screen: { width: 393, height: 852, scale: 3 } });

      serviceB.dispose();
      await vi.waitFor(() => {
        expect(child.lines().some((line) => JSON.parse(line).type === "quit")).toBe(true);
      });
    } finally {
      serviceA.dispose();
      serviceB.dispose();
      restoreHooks();
      restoreSharedFactory();
      platformSpy.mockRestore();
      fs.rmSync(rootA, { recursive: true, force: true });
      fs.rmSync(rootB, { recursive: true, force: true });
    }
  });

  it("coordinates shared capture stops, pending start disposal cleanup, and cross-project recording slots on the pooled helper", async () => {
    const platformSpy = vi.spyOn(process, "platform", "get").mockReturnValue("darwin");
    const rootA = fs.mkdtempSync(path.join(os.tmpdir(), "ade-ios-coord-a-"));
    const rootB = fs.mkdtempSync(path.join(os.tmpdir(), "ade-ios-coord-b-"));
    const child = fakeHelperProcess();
    const sentCommands: Array<Record<string, unknown>> = [];
    let holdNextCaptureStart = false;
    let releaseHeldCaptureStart: (() => void) | null = null;
    child.stdin!.on("data", (chunk: Buffer) => {
      for (const raw of chunk.toString("utf8").split("\n")) {
        const trimmed = raw.trim();
        if (!trimmed) continue;
        const parsed = JSON.parse(trimmed) as Record<string, unknown>;
        sentCommands.push(parsed);
        if (typeof parsed.id !== "string" || parsed.type === "quit") continue;
        if (parsed.type === "capture-start") {
          const reply = () => child.writeLine({
            type: "capture-started",
            id: parsed.id,
            udid: parsed.udid,
            url: "ws://127.0.0.1:45123",
            token: "tok-1",
            pixelWidth: 1179,
            pixelHeight: 2556,
            pointWidth: 393,
            pointHeight: 852,
          });
          if (holdNextCaptureStart) {
            holdNextCaptureStart = false;
            releaseHeldCaptureStart = reply;
          } else {
            reply();
          }
          continue;
        }
        child.writeLine({ type: "ok", id: parsed.id });
      }
    });
    const spawnSpy = vi.fn(() => {
      queueMicrotask(() => child.writeLine({ type: "ready", protocol: 1, pid: 6160, capabilities: ["streamProfiles"] }));
      return child;
    });
    const restoreSharedFactory = __testSetSharedSimHelperFactory((opts) =>
      createSimHelperClient({ ...opts, binaryPath: __filename, platform: "darwin", spawnHelper: spawnSpy }),
    );
    const restoreHooks = __testSetIosSimulatorProcessHooks({
      run: async (command, commandArgs) => {
        if (command === "xcrun" && commandArgs.join(" ") === "simctl list devices available --json") {
          return {
            stdout: JSON.stringify({
              devices: {
                "com.apple.CoreSimulator.SimRuntime.iOS-26-3": [
                  { name: "iPhone 17 Pro", udid: "shared-sim-1", state: "Booted", isAvailable: true },
                ],
              },
            }),
            stderr: "",
          };
        }
        return { stdout: "", stderr: "" };
      },
      commandExists: () => true,
    });

    const serviceA = createIosSimulatorService({ projectRoot: rootA, logger: noopLogger, resolveLaneWorktreePath: () => rootA });
    const serviceB = createIosSimulatorService({ projectRoot: rootB, logger: noopLogger, resolveLaneWorktreePath: () => rootB });
    try {
      // Both projects stream the same simulator: stopping A must NOT tear down B's native capture.
      await serviceA.startStream({ laneId: "lane-a", deviceUdid: "shared-sim-1" });
      await serviceB.startStream({ laneId: "lane-b", deviceUdid: "shared-sim-1" });
      await serviceA.stopStream({ laneId: "lane-a" });
      expect(sentCommands.filter((cmd) => cmd.type === "capture-stop")).toHaveLength(0);

      // Stopping the last owner (B) sends capture-stop.
      await serviceB.stopStream({ laneId: "lane-b" });
      expect(sentCommands.filter((cmd) => cmd.type === "capture-stop" && cmd.udid === "shared-sim-1")).toHaveLength(1);

      // Cross-project recording slot: B records shared-sim-1; A must get already-recording without stopping B.
      await serviceB.recordStart({ laneId: "lane-b", chatSessionId: "chat-b" });
      const stopsBeforeConflict = sentCommands.filter((cmd) => cmd.type === "record-stop").length;
      await expect(serviceA.recordStart({ laneId: "lane-a", chatSessionId: "chat-a" })).rejects.toMatchObject({
        code: "APPLE_DEVICE_ALREADY_RECORDING",
      });
      expect(sentCommands.filter((cmd) => cmd.type === "record-stop")).toHaveLength(stopsBeforeConflict);

      // Pending capture-start during disposal on shared helper sends compensating capture-stop on late reply.
      const stopsBeforeDispose = sentCommands.filter((cmd) => cmd.type === "capture-stop").length;
      holdNextCaptureStart = true;
      const pendingStart = serviceA.startStream({ laneId: "lane-a", deviceUdid: "shared-sim-1" });
      await vi.waitFor(() => expect(releaseHeldCaptureStart).not.toBeNull());
      serviceA.dispose();
      releaseHeldCaptureStart!();
      await expect(pendingStart).rejects.toThrow(/disposed/i);
      await vi.waitFor(() => {
        expect(sentCommands.filter((cmd) => cmd.type === "capture-stop").length).toBeGreaterThan(stopsBeforeDispose);
      });
    } finally {
      serviceA.dispose();
      serviceB.dispose();
      restoreHooks();
      restoreSharedFactory();
      platformSpy.mockRestore();
      fs.rmSync(rootA, { recursive: true, force: true });
      fs.rmSync(rootB, { recursive: true, force: true });
    }
  });
});
