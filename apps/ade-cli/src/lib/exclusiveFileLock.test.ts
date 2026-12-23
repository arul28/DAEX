import { spawn, spawnSync, type ChildProcess } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterAll, afterEach, beforeAll, describe, expect, it } from "vitest";
import {
  lockOwnerIsGone,
  processStartId,
  releaseLockFile,
  tryClaimLockFile,
  type LockFileClaim,
} from "../../../desktop/src/main/services/shared/lockFile";
import { ExclusiveFileLockTimeoutError, withExclusiveFileLock } from "./exclusiveFileLock";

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

  it("reaps a lock whose recorded pid was reused by a live process", async () => {
    const lockPath = tempLockPath();
    // The pid is alive, but it cannot be the writer: the lock predates this
    // boot, so whichever identity rule answers, the holder is gone.
    fs.writeFileSync(lockPath, JSON.stringify({ id: "older-owner", pid: process.pid }));
    const beforeBoot = new Date(Date.now() - os.uptime() * 1_000 - 120_000);
    fs.utimesSync(lockPath, beforeBoot, beforeBoot);
    let ran = false;

    await withExclusiveFileLock(lockPath, async () => {
      ran = true;
    }, { waitMs: 1_000, label: "test lock" });

    expect(ran).toBe(true);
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

  it("tells a live holder from a later process with the same id", () => {
    const pid = peer.pid!;
    const startId = processStartId(pid);
    // Held for hours by a process that still runs: never taken, whatever its age.
    expect(lockOwnerIsGone({ id: "a", pid, startId, createdAtMs: Date.now() - 14 * HOUR_MS })).toBe(false);
    if (process.platform === "win32") return;
    expect(startId).not.toBeNull();
    expect(lockOwnerIsGone({ id: "a", pid, startId: `${startId}0`, createdAtMs: Date.now() - 14 * HOUR_MS })).toBe(true);
    // An older build's lock names no start: written before this process began, so not by it.
    expect(lockOwnerIsGone({ id: null, pid, startId: null, createdAtMs: Date.now() - 14 * HOUR_MS })).toBe(true);
    expect(lockOwnerIsGone({ id: null, pid, startId: null, createdAtMs: Date.now() + HOUR_MS })).toBe(false);
  });

  it("leaves a live holder's lock alone, takes it once that process is killed, and keeps it against itself", async () => {
    expect(tryClaimLockFile(lockPath, isExists)).toHaveProperty("heldError");

    peer.kill("SIGKILL");
    await new Promise((resolve) => peer.once("exit", resolve));

    const claim = tryClaimLockFile(lockPath, isExists) as LockFileClaim;
    expect(claim).toHaveProperty("id");
    // This process's own id is on the lock, and here that does mean held.
    expect(tryClaimLockFile(lockPath, isExists)).toHaveProperty("heldError");
    releaseLockFile(claim);
    expect(fs.readdirSync(dir)).toEqual([]);
  });
});
