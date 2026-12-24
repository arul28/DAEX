import { spawn, spawnSync, type ChildProcess } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import {
  lockOwnerIsGone,
  processStartId,
  releaseLockFile,
  tryClaimLockFile,
  type LockFileClaim,
} from "../../../desktop/src/main/services/shared/lockFile";
import { ExclusiveFileLockTimeoutError, withExclusiveFileLock, withExclusiveFileLockSync } from "./exclusiveFileLock";

const tempDirs: string[] = [];

afterEach(() => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop();
    if (dir) fs.rmSync(dir, { recursive: true, force: true });
  }
});

function tempLockPath(): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "ade-exclusive-lock-"));
  tempDirs.push(dir);
  return path.join(dir, "service-install.lock");
}

describe("withExclusiveFileLock", () => {
  it("runs one holder at a time and reaps a lock left by a dead owner", async () => {
    const lockPath = tempLockPath();
    // A pid that has already exited: the lock a killed installer leaves behind.
    const deadPid = spawnSync(process.execPath, ["-e", ""]).pid;
    fs.writeFileSync(lockPath, JSON.stringify({ id: "left-behind", pid: deadPid }));
    const options = { waitMs: 5_000, label: "test lock" };
    const events: string[] = [];
    let release!: () => void;
    const held = new Promise<void>((resolve) => {
      release = resolve;
    });

    const first = withExclusiveFileLock(lockPath, async () => {
      events.push("first:start");
      await held;
      events.push("first:end");
    }, options);
    const second = withExclusiveFileLock(lockPath, async () => {
      events.push("second");
    }, options);
    release();
    await Promise.all([first, second]);

    expect(events).toEqual(["first:start", "first:end", "second"]);
    expect(fs.existsSync(lockPath)).toBe(false);
  });

  it("gives up with its named timeout error, and never runs the task, when the holder outlasts the wait", async () => {
    const lockPath = tempLockPath();
    let release!: () => void;
    const held = new Promise<void>((resolve) => {
      release = resolve;
    });
    const holder = withExclusiveFileLock(lockPath, () => held, { waitMs: 5_000, label: "test lock" });
    let ran = false;

    await expect(withExclusiveFileLock(lockPath, async () => {
      ran = true;
    }, { waitMs: 150, label: "test lock" })).rejects.toThrow(ExclusiveFileLockTimeoutError);
    expect(ran).toBe(false);

    release();
    await holder;
  });

  it.each([
    { refusal: "a lock that is being deleted", code: "EPERM", refusedForMs: 900, outcome: "ran" },
    { refusal: "a real denial", code: "EACCES", refusedForMs: Infinity, outcome: "EACCES" },
  ])("on Windows, waits a moment and no longer when `open` is refused: $refusal", ({ code, refusedForMs, outcome }) => {
    const lockPath = tempLockPath();
    const open = fs.openSync;
    let clockMs = 0;
    const mocks = [
      vi.spyOn(process, "platform", "get").mockReturnValue("win32"),
      vi.spyOn(performance, "now").mockImplementation(() => clockMs),
      vi.spyOn(fs, "openSync").mockImplementation((file, flags, mode) => {
        if (file !== lockPath || clockMs >= refusedForMs) return open(file, flags, mode);
        clockMs += 100;
        throw Object.assign(new Error(`${code}: operation not permitted, open`), { code });
      }),
    ];
    try {
      const run = () => {
        try {
          return withExclusiveFileLockSync(lockPath, () => "ran", { waitMs: 60_000, label: "test lock" });
        } catch (error) {
          return (error as NodeJS.ErrnoException).code;
        }
      };
      expect(run()).toBe(outcome);
      expect(clockMs).toBeLessThan(1_500);
    } finally {
      for (const mock of mocks) mock.mockRestore();
    }
  });
});

describe("the owner of a lock file", () => {
  const HOUR_MS = 3_600_000;
  const isExists = (error: unknown): boolean => (error as NodeJS.ErrnoException).code === "EEXIST";
  let dir = "";
  let lockPath = "";
  let peer: ChildProcess;

  beforeAll(async () => {
    dir = fs.mkdtempSync(path.join(os.tmpdir(), "daex-lock-file-"));
    lockPath = path.join(dir, "peer.lock");
    // A live process that holds the lock, as an older build writes it.
    peer = spawn(process.execPath, ["-e", `
      const fs = require("node:fs");
      const fd = fs.openSync(process.argv[1], "wx");
      fs.writeSync(fd, JSON.stringify({ pid: process.pid, createdAt: new Date().toISOString() }));
      process.stdout.write("held");
      setInterval(() => fd, 1000);
    `, lockPath], { stdio: ["ignore", "pipe", "ignore"] });
    await new Promise((resolve, reject) => {
      peer.stdout!.once("data", resolve);
      peer.once("exit", reject);
    });
  });

  afterAll(async () => {
    if (peer.exitCode === null && peer.signalCode === null) {
      peer.kill();
      await new Promise((resolve) => peer.once("exit", resolve));
    }
    fs.rmSync(dir, { recursive: true, force: true });
  });

  // Windows tells by the open file instead, as the next test shows.
  it.skipIf(process.platform === "win32")("tells a live holder from a later process with the same id", () => {
    const pid = peer.pid!;
    const startId = processStartId(pid);
    const createdAtMs = Date.now() - 14 * HOUR_MS;
    expect(startId).not.toBeNull();
    // Held for hours by a process that still runs: never taken, whatever its age.
    expect(lockOwnerIsGone({ id: "a", pid, startId, createdAtMs })).toBe(false);
    expect(lockOwnerIsGone({ id: "a", pid, startId: `${startId}0`, createdAtMs })).toBe(true);
    // An older build's lock names no start: written before this process began, so not by it.
    expect(lockOwnerIsGone({ id: null, pid, startId: null, createdAtMs })).toBe(true);
    expect(lockOwnerIsGone({ id: null, pid, startId: null, createdAtMs: Date.now() + HOUR_MS })).toBe(false);

    // Written about when this process began: the clocks cannot tell, so only its age ends it.
    const [now, uptime, ticks] = [Date.now(), os.uptime(), performance.now()];
    const start = Number(startId!.split(":").at(-1));
    const startedAtMs = process.platform === "linux" ? now - uptime * 1000 + start * 10 : start;
    // Five seconds after the start, the process is clearly the holder. macOS drops the part of a
    // second of a start, so at 200 ms it can be a later process, as it is at minus one second.
    const areGone = () => [5_000, 200, -1_000].map((offsetMs) =>
      lockOwnerIsGone({ id: null, pid, startId: null, createdAtMs: startedAtMs + offsetMs }));
    let laterMs = 5 * 60_000;
    const clocks = [
      vi.spyOn(Date, "now").mockImplementation(() => now + laterMs),
      vi.spyOn(os, "uptime").mockImplementation(() => uptime + laterMs / 1000),
      vi.spyOn(performance, "now").mockImplementation(() => ticks + laterMs),
    ];
    try {
      expect(areGone()).toEqual([false, false, false]);
      laterMs = 11 * 60_000;
      // The computer may have slept, and the holder with it: watch the lock first.
      expect(areGone()).toEqual([false, false, false]);
      laterMs += 6_000;
      expect(areGone()).toEqual([false, true, true]);
    } finally {
      for (const clock of clocks) clock.mockRestore();
    }
  });

  it("leaves a live holder's lock alone, takes it once that process is killed, and keeps it against itself", async () => {
    expect(tryClaimLockFile(lockPath, isExists)).toHaveProperty("heldError");

    peer.kill("SIGKILL");
    await new Promise((resolve) => peer.once("exit", resolve));
    // A lock younger than a second is waited for in any case.
    fs.writeFileSync(lockPath, JSON.stringify({ pid: peer.pid, createdAt: new Date(Date.now() - 5_000).toISOString() }));

    const claim = tryClaimLockFile(lockPath, isExists) as LockFileClaim;
    expect(claim).toHaveProperty("id");
    // This process's own id is on the lock, and here that does mean held.
    expect(tryClaimLockFile(lockPath, isExists)).toHaveProperty("heldError");
    releaseLockFile(claim);
    expect(fs.readdirSync(dir)).toEqual([]);
  });

  // Windows never removes a lock that is open, so there nobody can take it over meanwhile.
  it.skipIf(process.platform === "win32")("gives its claim up after a pause in which another process took the lock over", () => {
    const pausedPath = path.join(dir, "paused.lock");
    const now = Date.now;
    let pausedMs = 0;
    const other = JSON.stringify({ id: "other", pid: process.ppid, startId: processStartId(process.ppid) });
    // The computer sleeps right after the file is made and before its owner is in it.
    const clock = vi.spyOn(Date, "now").mockImplementation(() => {
      if (pausedMs === 0 && fs.existsSync(pausedPath)) {
        pausedMs = 60_000;
        fs.unlinkSync(pausedPath);
        fs.writeFileSync(pausedPath, other);
      }
      return now() + pausedMs;
    });
    try {
      expect(tryClaimLockFile(pausedPath, isExists)).toHaveProperty("heldError");
      expect(fs.readFileSync(pausedPath, "utf8")).toBe(other);
    } finally {
      clock.mockRestore();
      fs.rmSync(pausedPath, { force: true });
    }
  });
});
