import { spawn } from "node:child_process";
import { createHash } from "node:crypto";
import { once } from "node:events";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { describe, expect, it, vi } from "vitest";
import {
  closeFolderWorkspaces,
  handleFolderWorkspace,
  type FolderWorkspaceOpen,
} from "../../desktop/src/main/services/remoteWork/workspaceFolder";
import {
  findRemoteFolderCopy,
  markRemoteFolderInstalled,
} from "../../desktop/src/main/services/remoteWork/remoteWorkFolders";
import {
  markFolderInstalled,
  remoteFolderId,
  runningFollower,
  stopFolderFollower,
  syncFolderToMachine,
} from "./cliRemoteFolder";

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

describe("named app folder two-way sync", () => {
  it("syncs both directions, preserves exclusions, tracks installs and keeps source state in ADE_HOME", async () => {
    const previousHome = process.env.ADE_HOME;
    const temp = fs.mkdtempSync(path.join(os.tmpdir(), "ade-folder-sync-"));
    const adeHome = path.join(temp, "ade-home");
    const root = path.join(temp, "My App");
    fs.mkdirSync(root, { recursive: true });
    fs.writeFileSync(path.join(root, "App.txt"), "v1");
    fs.writeFileSync(path.join(root, "package.json"), "{\"dependencies\":{\"a\":\"1\"}}");
    fs.writeFileSync(path.join(root, ".env"), "SECRET");
    fs.mkdirSync(path.join(root, "node_modules", "x"), { recursive: true });
    fs.writeFileSync(path.join(root, "node_modules", "x", "index.js"), "dep");
    fs.mkdirSync(path.join(root, "nested", ".git"), { recursive: true });
    fs.writeFileSync(path.join(root, "nested", "other.txt"), "other repo");
    if (process.platform !== "win32") fs.symlinkSync("App.txt", path.join(root, "link.tsx"));
    process.env.ADE_HOME = adeHome;
    let token = "";
    const call = (async (args: Record<string, unknown>) => {
      const folder = args.folder as { id?: unknown; name?: unknown } | undefined;
      if (args.op === "folder_state") {
        const opened = await handleFolderWorkspace({
          peerDeviceId: "device-a",
          folderId: folder?.id,
          sourceName: folder?.name,
          machineName: "Mac",
          request: { type: "open" },
          adeHome,
        }) as FolderWorkspaceOpen;
        token = opened.token;
        return opened;
      }
      if (args.op === "folder_workspace") {
        return await handleFolderWorkspace({
          peerDeviceId: "device-a",
          folderId: folder?.id,
          machineName: "Mac",
          request: args.request,
          adeHome,
        });
      }
      if (args.op === "folder_installed") {
        const copy = findRemoteFolderCopy("device-a", folder?.id, adeHome)!;
        const marked = await markRemoteFolderInstalled(copy, args.installedDeps, args.epoch);
        return { installedDeps: copy.installedDeps, epoch: marked.epoch, recorded: marked.recorded };
      }
      throw new Error(`unexpected folder op ${String(args.op)}`);
    }) as never;
    try {
      const first = await syncFolderToMachine(call, root);
      expect(first.oneWay).toBeUndefined();
      expect(first.sent).toBeGreaterThan(0);
      expect(first.dependenciesStale).toBe(false);
      expect(token).toMatch(/^[0-9a-f]{64}$/);
      const stateDir = path.join(adeHome, "remote-work", "folder-sources", token);
      expect(fs.existsSync(stateDir)).toBe(true);
      expect(fs.existsSync(path.join(root, ".ade"))).toBe(false);
      expect(fs.existsSync(path.join(root, ".daex"))).toBe(false);
      const copy = findRemoteFolderCopy("device-a", remoteFolderId(root), adeHome)!;
      expect(fs.readFileSync(path.join(copy.path, "App.txt"), "utf8")).toBe("v1");
      expect(fs.existsSync(path.join(copy.path, "package.json"))).toBe(true);
      expect(fs.existsSync(path.join(copy.path, ".env"))).toBe(false);
      expect(fs.existsSync(path.join(copy.path, "node_modules"))).toBe(false);
      expect(fs.existsSync(path.join(copy.path, "nested"))).toBe(false);
      expect(fs.existsSync(path.join(copy.path, "link.tsx"))).toBe(false);

      await markFolderInstalled(call, root, first.dependencies);
      expect(findRemoteFolderCopy("device-a", remoteFolderId(root), adeHome)!.installedDeps).toBe(first.dependencies);

      // Runner edit and a new runner file travel back; a package change here is detected there.
      fs.writeFileSync(path.join(copy.path, "App.txt"), "from runner");
      fs.writeFileSync(path.join(copy.path, "Generated.txt"), "new");
      fs.writeFileSync(path.join(root, "package.json"), "{\"dependencies\":{\"a\":\"2\"}}");
      const second = await syncFolderToMachine(call, root);
      expect(second.dependenciesStale).toBe(true);
      expect(second.dependencies).not.toBe(first.dependencies);
      expect(fs.readFileSync(path.join(root, "App.txt"), "utf8")).toBe("from runner");
      expect(fs.readFileSync(path.join(root, "Generated.txt"), "utf8")).toBe("new");
      expect(fs.readFileSync(path.join(copy.path, "package.json"), "utf8")).toBe("{\"dependencies\":{\"a\":\"2\"}}");
    } finally {
      closeFolderWorkspaces();
      if (previousHome === undefined) delete process.env.ADE_HOME;
      else process.env.ADE_HOME = previousHome;
      fs.rmSync(temp, { recursive: true, force: true });
    }
  });

  it("falls back to the one-way path only on an explicit legacy reply and says so", async () => {
    const temp = fs.mkdtempSync(path.join(os.tmpdir(), "ade-folder-legacy-"));
    fs.writeFileSync(path.join(temp, "app.txt"), "hello");
    const ops: Array<Record<string, unknown>> = [];
    const stderr = vi.spyOn(process.stderr, "write").mockImplementation(() => true);
    try {
      const result = await syncFolderToMachine((async (args: Record<string, unknown>) => {
        ops.push(args);
        if (args.op === "folder_state") {
          return {
            manifest: {},
            archiveName: "sync.tar.gz",
            revision: 0,
            laneId: "remote-work-folder",
            path: "/remote-work/folders/0123456789abcdef01234567/files",
            installedDeps: null,
            chunkBytes: 1024,
          };
        }
        if (args.op === "push_begin") return { transferId: "t1", chunkBytes: 1024 };
        if (args.op === "push_chunk") return { ok: true };
        if (args.op === "push_commit") return { path: args.path, bytes: 10, sha256: "x" };
        if (args.op === "folder_apply") return { laneId: "remote-work-folder", stale: false, revision: 1 };
        throw new Error(`unexpected folder op ${String(args.op)}`);
      }) as never, temp);
      expect(result.oneWay).toBe(true);
      expect(result.sent).toBe(1);
      expect(ops[0]).toMatchObject({ op: "folder_state", workspaceSync: 1 });
      expect(ops.some((entry) => entry.op === "folder_apply")).toBe(true);
      expect(ops.some((entry) => entry.op === "folder_workspace")).toBe(false);
      const notice = stderr.mock.calls.map((call) => String(call[0])).join("");
      expect(notice).toMatch(/older DAEX/i);
      expect(notice).toMatch(/one[- ]way/i);
    } finally {
      stderr.mockRestore();
      fs.rmSync(temp, { recursive: true, force: true });
    }
  });
});
