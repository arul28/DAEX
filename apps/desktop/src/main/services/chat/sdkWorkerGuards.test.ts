import { describe, expect, it, vi } from "vitest";
import {
  createSdkWorkerExit,
  readSdkOwnerPid,
  sdkOwnerPidArg,
  sdkOwnerStillOwns,
} from "./sdkWorkerGuards";

describe("createSdkWorkerExit", () => {
  it("exits at the deadline when dispose never settles", () => {
    const timers: Array<{ callback: () => void; ms: number; unref: ReturnType<typeof vi.fn> }> = [];
    const exit = vi.fn();
    const exitWorker = createSdkWorkerExit({
      dispose: () => new Promise<void>(() => {}),
      exit,
      deadlineMs: 2_000,
      setTimer: (callback, ms) => {
        const timer = { callback, ms, unref: vi.fn() };
        timers.push(timer);
        return timer;
      },
    });

    exitWorker(1);

    expect(timers).toHaveLength(1);
    expect(timers[0]?.ms).toBe(2_000);
    expect(timers[0]?.unref).toHaveBeenCalled();
    expect(exit).not.toHaveBeenCalled();
    timers[0]!.callback();
    expect(exit).toHaveBeenCalledWith(1);
  });

  it("exits once dispose settles, and only the first trigger counts", async () => {
    const timers: Array<() => void> = [];
    const dispose = vi.fn(async () => {});
    const exited = new Promise<number>((resolve) => {
      const exitWorker = createSdkWorkerExit({
        dispose,
        exit: resolve,
        setTimer: (callback) => {
          timers.push(callback);
          return {};
        },
      });
      exitWorker(0);
      exitWorker(1);
    });

    expect(await exited).toBe(0);
    expect(dispose).toHaveBeenCalledTimes(1);
    expect(timers).toHaveLength(1);
  });

  it("still exits when dispose rejects", async () => {
    const exited = new Promise<number>((resolve) => {
      createSdkWorkerExit({
        dispose: async () => {
          throw new Error("agent close failed");
        },
        exit: resolve,
        setTimer: () => ({}),
      })(0);
    });
    expect(await exited).toBe(0);
  });
});

describe("SDK owner pid", () => {
  it("round-trips through argv and a process command line", () => {
    expect(readSdkOwnerPid(["/usr/bin/node", "/x/copilotSdkWorker.cjs", sdkOwnerPidArg(4321)])).toBe(4321);
    expect(readSdkOwnerPid("\"C:\\ADE\\ADE.exe\" \"C:\\ADE\\droidSdkWorker.cjs\" --ade-owner-pid=77")).toBe(77);
  });

  it("rejects a missing or malformed owner pid", () => {
    expect(readSdkOwnerPid(["node", "copilotSdkWorker.cjs"])).toBeNull();
    expect(readSdkOwnerPid("--ade-owner-pid=12abc")).toBeNull();
    expect(readSdkOwnerPid("--ade-owner-pid=0")).toBeNull();
    expect(readSdkOwnerPid("--ade-owner-pid=")).toBeNull();
  });
});

describe("sdkOwnerStillOwns", () => {
  const isAlive = (pid: number) => pid === 10;

  it("reports the owner gone once the IPC channel is closed", () => {
    expect(sdkOwnerStillOwns({
      ownerPid: 10,
      proc: { connected: false, ppid: 10 },
      platform: "darwin",
      isAlive,
    })).toBe(false);
  });

  it("reports the owner gone on POSIX once the worker is reparented, even if the pid is reused", () => {
    expect(sdkOwnerStillOwns({
      ownerPid: 10,
      proc: { connected: true, ppid: 1 },
      platform: "linux",
      isAlive,
    })).toBe(false);
  });

  it("ignores the ppid on Windows and probes the owner pid", () => {
    expect(sdkOwnerStillOwns({
      ownerPid: 10,
      proc: { connected: true, ppid: 99 },
      platform: "win32",
      isAlive,
    })).toBe(true);
    expect(sdkOwnerStillOwns({
      ownerPid: 11,
      proc: { connected: true, ppid: 11 },
      platform: "win32",
      isAlive,
    })).toBe(false);
  });
});
