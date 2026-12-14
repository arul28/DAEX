import { spawn } from "node:child_process";
import { createHash } from "node:crypto";
import { once } from "node:events";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { remoteFolderId, runningFollower, stopFolderFollower } from "./cliRemoteFolder";

/** This user's own folder in the temp folder, holding the follower locks. */
const stateDir = path.join(os.tmpdir(), typeof process.getuid === "function" ? `daex-folder-${process.getuid()}` : "daex-folder");

/** The lock a follower writes and `daex expo stop` reads (two processes): one per folder and Mac. */
function followLock(machine: string, root: string): string {
  const key = createHash("sha256").update(`${machine.toLowerCase()}\n${remoteFolderId(root)}`).digest("hex").slice(0, 24);
  fs.mkdirSync(stateDir, { recursive: true, mode: 0o700 });
  return path.join(stateDir, `follow-${key}.json`);
}

describe("the follower of a person's own folder", () => {
  it("is stopped by a lock it keeps fresh, and a lock nobody refreshed never names a process to kill", async () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), "daex-follow-root-"));
    const machine = "Mac Studio";
    const lock = followLock(machine, root);
    // Stands in for a follower, and later for an unrelated process that got a dead follower's pid.
    const other = spawn(process.execPath, ["-e", "setInterval(() => {}, 1 << 30)"], { stdio: "ignore", windowsHide: true });
    await once(other, "spawn");
    try {
      fs.writeFileSync(lock, JSON.stringify({ pid: other.pid, startedAt: new Date().toISOString() }));
      expect(runningFollower(machine, root)).toBe(other.pid);

      // Unrefreshed for ten minutes: its follower was killed or crashed, so the pid is not trusted.
      const old = new Date(Date.now() - 10 * 60_000);
      fs.utimesSync(lock, old, old);
      expect(runningFollower(machine, root)).toBeNull();
      expect(stopFolderFollower(machine, root)).toBe(false);
      expect(other.exitCode).toBeNull();
      expect(() => process.kill(other.pid!, 0)).not.toThrow();

      // Fresh, but in a folder other accounts can write to (a shared `/tmp`): anyone may have planted it.
      const now = new Date();
      fs.utimesSync(lock, now, now);
      if (process.platform !== "win32") {
        fs.chmodSync(stateDir, 0o777);
        try {
          expect(runningFollower(machine, root)).toBeNull();
          expect(stopFolderFollower(machine, root)).toBe(false);
          expect(() => process.kill(other.pid!, 0)).not.toThrow();
        } finally {
          fs.chmodSync(stateDir, 0o700);
        }
      }

      // Fresh in this user's own folder: a live follower. Stopping ends it and removes the lock it can no longer clear.
      const exited = once(other, "exit");
      expect(stopFolderFollower(machine, root)).toBe(true);
      await exited;
      expect(fs.existsSync(lock)).toBe(false);
      expect(runningFollower(machine, root)).toBeNull();
    } finally {
      other.kill();
      fs.rmSync(lock, { force: true });
      fs.rmSync(root, { recursive: true, force: true });
    }
  });
});
