import { createHash } from "node:crypto";
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { createLocalWorkspacePeer, createWorkspaceSession } from "./workspaceSession";

import { sameWorkspaceEntry, type WorkspaceEntry } from "../../../shared/types/workspaceSync";
import { createWorkspaceIndex, isWorkspacePathAllowed } from "./workspaceIndex";

const cleanups: (() => void)[] = [];
afterEach(() => {
  for (const run of cleanups.splice(0).reverse()) run();
});

function copies() {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "daex-two-way-"));
  cleanups.push(() => fs.rmSync(root, { recursive: true, force: true }));
  const left = path.join(root, "source");
  const right = path.join(root, "runner");
  fs.mkdirSync(left);
  fs.mkdirSync(right);
  const open = (fresh = false, loseAck = false) => {
    const local = createLocalWorkspacePeer({ root: left, stateDir: path.join(root, "local-index") });
    const remote = createLocalWorkspacePeer({ root: right, stateDir: path.join(root, "remote-index") });
    if (loseAck) {
      const apply = remote.apply;
      remote.apply = async (...args) => {
        await apply(...args);
        throw new Error("link lost after write");
      };
    }
    const session = createWorkspaceSession({ local, remote, stateDir: path.join(root, "sync"), fresh });
    cleanups.push(session.close);
    return session;
  };
  return { left, right, open };
}

describe("workspace barriers across two real filesystems", () => {
  it("joins parallel preparations and reconciles generated files and deletions after reconnect", async () => {
    const { left, right, open } = copies();
    fs.writeFileSync(path.join(left, "app"), "local");
    fs.writeFileSync(path.join(left, ".env"), "excluded");
    fs.writeFileSync(path.join(right, "deleted"), "from seed");
    const session = open(true);
    const barrier = session.sync();
    expect(session.sync()).toBe(barrier);
    expect(await barrier).toMatchObject({ sent: 2, received: 0, conflicts: [] });
    expect(fs.readdirSync(right)).toEqual(["app"]);
    session.close();
    fs.unlinkSync(path.join(right, "app"));
    fs.writeFileSync(path.join(right, "migration.sql"), "new");
    const reconnect = open();
    expect(await reconnect.sync()).toMatchObject({ sent: 0, received: 2, conflicts: [] });
    expect(fs.readFileSync(path.join(left, "migration.sql"), "utf8")).toBe("new");
    expect(fs.existsSync(path.join(left, "app"))).toBe(false);
    expect(await reconnect.consumeLocalEcho()).toBe(true);
    expect(await reconnect.sync()).toMatchObject({ sent: 0, received: 0 });
  });

  it("pauses a linked worktree during a Git operation and then reconciles the runner edit", async () => {
    const { left, right, open } = copies();
    const metadata = path.join(path.dirname(left), "git-worktree");
    git(left, "init", "-q", "--separate-git-dir", metadata);
    const session = open(true);
    const marker = path.join(metadata, "index.lock");
    fs.writeFileSync(marker, "");
    await expect(session.sync()).rejects.toMatchObject({
      code: "workspace_git_busy",
      gitMarker: "index.lock",
      message: expect.stringMatching(/index\.lock on .+/),
    });
    fs.unlinkSync(marker);
    // A leftover REBASE_HEAD without rebase-merge or rebase-apply must not pause sync.
    fs.writeFileSync(path.join(metadata, "REBASE_HEAD"), "0000000000000000000000000000000000000000\n");
    await session.sync();
    session.close();
    fs.writeFileSync(path.join(right, "runner.txt"), "after rebase");
    const resumed = open();
    fs.mkdirSync(path.join(metadata, "rebase-merge"));
    await expect(resumed.sync()).rejects.toMatchObject({
      code: "workspace_git_busy",
      gitMarker: "rebase-merge",
      message: expect.stringMatching(/rebase-merge on .+/),
    });
    expect(fs.existsSync(path.join(left, "runner.txt"))).toBe(false);
    fs.rmdirSync(path.join(metadata, "rebase-merge"));
    expect((await resumed.sync()).received).toBe(1);
  });

  it("preserves divergent edits outside the tree, including a local deletion", async () => {
    const { left, right, open } = copies();
    fs.writeFileSync(path.join(left, "file"), "base");
    const session = open(true);
    await session.sync();
    session.close();
    fs.unlinkSync(path.join(left, "file"));
    fs.writeFileSync(path.join(right, "file"), "runner");
    const resumed = open();
    const report = await resumed.sync();
    expect(report.conflicts).toEqual(["file"]);
    const dir = report.conflictDir!;
    const saved = fs.readdirSync(dir).find((name) => name.endsWith(".bin"))!;
    expect(fs.readFileSync(path.join(dir, saved), "utf8")).toBe("runner");
    expect(fs.readdirSync(left)).toEqual([]);
    resumed.close();
    expect((await open().sync()).conflicts).toEqual(["file"]);
  });

  it("only honors a conflict decision for the exact versions reviewed", async () => {
    const { left, right, open } = copies();
    const local = path.join(left, "readme");
    const runner = path.join(right, "readme");
    fs.writeFileSync(local, "base");
    const first = open(true);
    await first.sync();
    first.close();
    fs.writeFileSync(local, "left");
    fs.writeFileSync(runner, "right");
    const conflict = open();
    const dir = (await conflict.sync()).conflictDir!;
    conflict.close();
    const choose = (name: string, resolve: string) => {
      const record = path.join(dir, name);
      const metadata = JSON.parse(fs.readFileSync(record, "utf8"));
      fs.writeFileSync(record, JSON.stringify({ ...metadata, resolve }));
    };
    const original = fs.readdirSync(dir).find((name) => name.endsWith(".json"))!;
    choose(original, "local");
    fs.writeFileSync(runner, "newer");
    const resumed = open();
    expect((await resumed.sync()).conflicts).toEqual(["readme"]);
    expect(fs.readFileSync(runner, "utf8")).toBe("newer");
    const current = fs.readdirSync(dir).find((name) => name !== original && name.endsWith(".json"))!;
    choose(current, "runner");
    expect(await resumed.sync()).toMatchObject({ received: 1, conflicts: [] });
    expect(fs.readFileSync(local, "utf8")).toBe("newer");
    expect(fs.readFileSync(path.join(dir, current.replace(".json", ".local.bin")), "utf8")).toBe("left");
  });

  it("does not replay a write after a lost acknowledgement and a subsequent runner edit", async () => {
    const { left, right, open } = copies();
    fs.writeFileSync(path.join(left, "file"), "source");
    const session = open(true, true);
    await expect(session.sync()).rejects.toThrow("link lost");
    session.close();
    fs.writeFileSync(path.join(right, "file"), "updated");
    expect((await open().sync()).conflicts).toEqual(["file"]);
    expect(fs.readFileSync(path.join(right, "file"), "utf8")).toBe("updated");
    expect(fs.readFileSync(path.join(left, "file"), "utf8")).toBe("source");
  });
});

const sha = (value: string | Buffer): string => createHash("sha256").update(value).digest("hex");
const dirs: string[] = [];

function tempDir(prefix: string): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  dirs.push(dir);
  return dir;
}

function write(root: string, relative: string, data: string | Buffer): void {
  const file = path.join(root, ...relative.split("/"));
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, data);
}

function git(cwd: string, ...args: string[]): string {
  return execFileSync("git", args, { cwd, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] });
}

afterEach(() => {
  for (const dir of dirs.splice(0)) fs.rmSync(dir, { recursive: true, force: true });
});

describe("workspace index", () => {
  it("indexes allowed files from git and non-git trees with attributes, links, policies and cursors", async () => {
    expect(isWorkspacePathAllowed("src/main.ts")).toBe(true);
    expect(isWorkspacePathAllowed(".git/config")).toBe(false);
    expect(isWorkspacePathAllowed(".env")).toBe(false);
    expect(isWorkspacePathAllowed(".env.example")).toBe(true);
    expect(isWorkspacePathAllowed("node_modules/pkg/index.js")).toBe(false);
    expect(isWorkspacePathAllowed("dist/out.js")).toBe(false);
    expect(isWorkspacePathAllowed("dist/out.js", { artifacts: ["dist/out.js"] })).toBe(true);
    expect(isWorkspacePathAllowed(".env", { privateFiles: [".env"] })).toBe(true);
    expect(isWorkspacePathAllowed(".git/config", { privateFiles: [".git/config"] })).toBe(false);

    const temp = tempDir("ade-workspace-index-");
    const root = path.join(temp, "repo");
    const stateDir = path.join(temp, "state");
    fs.mkdirSync(root, { recursive: true });
    git(root, "init", "-q");
    git(root, "config", "user.name", "Index Test");
    git(root, "config", "user.email", "index@example.invalid");
    write(root, ".gitattributes", "* text=auto\n*.bin -text\n*.sh text eol=lf\n");
    write(root, ".gitignore", "*.log\n.env\n.env.local\ndist/\n");
    write(root, "README.md", "hello\r\nworld\r\n");
    write(root, "src/main.ts", "export const a = 1;\n");
    write(root, "src/untracked.ts", "export const b = 2;\n");
    write(root, "scripts/run.sh", "#!/bin/sh\necho hi\n");
    write(root, "data.bin", Buffer.from([0, 13, 10, 1, 255]));
    write(root, ".env", "SECRET=1\n");
    write(root, ".env.local", "LOCAL=1\n");
    write(root, ".env.example", "EXAMPLE=1\n");
    write(root, "ignored.log", "ignored\n");
    write(root, "node_modules/pkg/index.js", "module.exports = 1;\n");
    write(root, "dist/out.js", "console.log(1);\n");
    write(root, "extra/local.json", "{}\n");
    write(root, "vault.key", "private\n");
    const links: string[] = [];
    if (process.platform !== "win32") {
      fs.mkdirSync(path.join(root, "links"));
      fs.symlinkSync("../src/main.ts", path.join(root, "links", "inside"));
      fs.writeFileSync(path.join(temp, "outside.txt"), "outside");
      fs.symlinkSync("../outside.txt", path.join(root, "escape"));
      links.push("links/inside");
    }
    if (process.platform !== "win32") {
      fs.chmodSync(path.join(root, "scripts", "run.sh"), 0o755);
    }
    git(root, "add", "-A");
    git(root, "update-index", "--chmod=+x", "scripts/run.sh");
    git(root, "commit", "-qm", "init");

    const policy = { privateFiles: [".env.local", "extra/local.json"], artifacts: ["dist/out.js"] };
    const index = createWorkspaceIndex({ root, stateDir, policy });
    const full = await index.scan("");
    expect(full.reset).toBe(true);
    expect(full.deleted).toEqual([]);
    const expectedPaths = [
      ".env.example",
      ".env.local",
      ".gitattributes",
      ".gitignore",
      "README.md",
      "data.bin",
      "dist/out.js",
      "extra/local.json",
      "scripts/run.sh",
      "src/main.ts",
      "src/untracked.ts",
      ...links,
    ].sort();
    expect(full.entries.map((entry) => entry.path)).toEqual(expectedPaths);

    const byPath = new Map(full.entries.map((entry) => [entry.path, entry]));
    expect(byPath.has(".env")).toBe(false);
    expect(byPath.has("vault.key")).toBe(false);
    expect(byPath.has("ignored.log")).toBe(false);
    expect(byPath.has("node_modules/pkg/index.js")).toBe(false);
    expect(byPath.has("escape")).toBe(false);
    expect(byPath.get("scripts/run.sh")?.kind).toBe("executable");
    expect(byPath.get("src/main.ts")?.sha256).toBe(sha("export const a = 1;\n"));
    const readme = byPath.get("README.md")!;
    expect(readme.sha256).toBe(sha("hello\r\nworld\r\n"));
    expect(readme.textHash).toBe(sha("hello\nworld\n"));
    expect(sameWorkspaceEntry(readme, { ...readme, sha256: sha("hello\nworld\n") })).toBe(true);
    const binary = byPath.get("data.bin")!;
    expect(binary.sha256).toBe(sha(Buffer.from([0, 13, 10, 1, 255])));
    expect(binary.textHash).toBeUndefined();
    if (process.platform !== "win32") {
      expect(byPath.get("links/inside")).toMatchObject({ kind: "symlink", target: "../src/main.ts" });
    }

    const noop = await index.scan(full.cursor);
    expect(noop).toEqual({ cursor: full.cursor, reset: false, entries: [], deleted: [] });
    index.close();

    const reopened = createWorkspaceIndex({ root, stateDir, policy });
    expect(await reopened.scan(full.cursor)).toEqual(noop);

    const stat = fs.statSync(path.join(root, "src", "main.ts"));
    fs.writeFileSync(path.join(root, "src", "main.ts"), "export const a = 2;\n");
    fs.utimesSync(path.join(root, "src", "main.ts"), stat.atime, stat.mtime);
    reopened.invalidate(["src/main.ts"]);
    const edited = await reopened.scan(full.cursor);
    expect(edited.reset).toBe(false);
    expect(edited.deleted).toEqual([]);
    expect(edited.entries.find((entry) => entry.path === "src/main.ts")?.sha256).toBe(sha("export const a = 2;\n"));

    fs.rmSync(path.join(root, "src", "untracked.ts"));
    reopened.invalidate(["src/untracked.ts"]);
    const removed = await reopened.scan(edited.cursor);
    expect(removed.reset).toBe(false);
    expect(removed.deleted).toEqual(["src/untracked.ts"]);
    expect(removed.entries).toEqual([]);

    const reset = await reopened.scan("ws1:another-generation:1");
    expect(reset.reset).toBe(true);
    expect(reset.entries.some((entry: WorkspaceEntry) => entry.path === "src/main.ts")).toBe(true);
    reopened.close();

    // A non-Git folder uses the same policy, ignores its .gitignore and skips a nested repository.
    const folder = path.join(temp, "folder");
    const folderState = path.join(folder, ".sync-state");
    fs.mkdirSync(folder, { recursive: true });
    write(folder, ".gitignore", "ignored/\n*.log\n.env\n.env.local\n");
    write(folder, ".gitattributes", "*.txt text\n*.bin -text\n");
    write(folder, "note.txt", "one\r\ntwo\r\n");
    write(folder, "data.bin", Buffer.from([0, 13, 10, 1]));
    write(folder, "package.json", "{}\n");
    write(folder, "ignored/secret.txt", "skip");
    write(folder, "debug.log", "skip");
    write(folder, ".env", "skip");
    write(folder, ".env.local", "LOCAL=1\n");
    write(folder, "vendor/other/.git/HEAD", "ref: refs/heads/main\n");
    write(folder, "vendor/other/file.ts", "skip");
    write(folder, "node_modules/pkg/index.js", "skip");
    write(folder, "dist/bundle.js", "skip");
    write(folder, "run.sh", "#!/bin/sh\n");
    if (process.platform !== "win32") fs.chmodSync(path.join(folder, "run.sh"), 0o755);
    const folderIndex = createWorkspaceIndex({
      root: folder,
      stateDir: folderState,
      policy: { privateFiles: [".env.local"], artifacts: ["dist/bundle.js"] },
    });
    const folderScan = await folderIndex.scan();
    expect(folderScan.reset).toBe(true);
    expect(folderScan.entries.map((entry) => entry.path)).toEqual([
      ".env.local",
      ".gitattributes",
      ".gitignore",
      "data.bin",
      "dist/bundle.js",
      "note.txt",
      "package.json",
      "run.sh",
    ]);
    expect(folderScan.entries.find((entry) => entry.path === "run.sh")?.kind).toBe(
      process.platform === "win32" ? "file" : "executable",
    );
    expect(folderScan.entries.find((entry) => entry.path === "note.txt")?.textHash).toBe(sha("one\ntwo\n"));
    expect(folderScan.entries.find((entry) => entry.path === "data.bin")?.textHash).toBeUndefined();
    folderIndex.close();
  });

  it("watches allowed edits and deletion, filters ignored trees and rechecks an invalidated racy edit", async () => {
    const temp = tempDir("ade-workspace-index-watch-");
    const root = path.join(temp, "work");
    const stateDir = path.join(temp, "state");
    fs.mkdirSync(root, { recursive: true });
    write(root, ".gitignore", "ignored/\n*.skip\n");
    write(root, "app.txt", "one\n");
    let resolveDirty: (() => void) | null = null;
    let dirtyCount = 0;
    const nextDirty = (): Promise<void> => new Promise((resolve) => {
      resolveDirty = resolve;
    });
    const index = createWorkspaceIndex({
      root,
      stateDir,
      policy: { privateFiles: [".env"] },
      onDirty: () => {
        dirtyCount += 1;
        resolveDirty?.();
        resolveDirty = null;
      },
    });
    try {
      const full = await index.scan("");
      expect(full.entries.map((entry) => entry.path)).toEqual([".gitignore", "app.txt"]);
      const cursor = full.cursor;
      expect(await index.scan(cursor)).toEqual({ cursor, reset: false, entries: [], deleted: [] });

      const editedDirty = nextDirty();
      fs.writeFileSync(path.join(root, "app.txt"), "two\n");
      write(root, ".env", "BASE=1\n");
      await editedDirty;
      const edited = await index.scan(cursor);
      expect(edited.reset).toBe(false);
      expect(edited.entries.find((entry) => entry.path === "app.txt")?.sha256).toBe(sha("two\n"));
      expect(edited.entries.some((entry) => entry.path === ".env")).toBe(true);
      expect(edited.deleted).toEqual([]);

      const stat = fs.statSync(path.join(root, "app.txt"));
      const racyDirty = nextDirty();
      fs.writeFileSync(path.join(root, "app.txt"), "six\n");
      fs.utimesSync(path.join(root, "app.txt"), stat.atime, stat.mtime);
      await racyDirty;
      const racy = await index.scan(edited.cursor);
      expect(racy.entries.find((entry) => entry.path === "app.txt")?.sha256).toBe(sha("six\n"));
      const racyCursor = racy.cursor;

      const ignoredDirty = nextDirty();
      write(root, "node_modules/pkg/index.js", "skip\n");
      write(root, "ignored/file.txt", "skip\n");
      write(root, "note.skip", "skip\n");
      write(root, "later.txt", "later\n");
      await ignoredDirty;
      const burst = await index.scan(racyCursor);
      expect(burst.entries.map((entry) => entry.path)).toEqual(["later.txt"]);
      expect(burst.deleted).toEqual([]);

      const deleteDirty = nextDirty();
      fs.rmSync(path.join(root, "app.txt"));
      await deleteDirty;
      const deleted = await index.scan(burst.cursor);
      expect(deleted.reset).toBe(false);
      expect(deleted.deleted).toEqual(["app.txt"]);
      expect(deleted.entries).toEqual([]);
      expect(dirtyCount).toBeGreaterThanOrEqual(4);
    } finally {
      index.close();
    }
  });

  it("matches private directory grants and keeps symlinked trees out of the watched workspace", async () => {
    const { isPrivateFilePath } = await import("./workspaceIndex");
    expect(isPrivateFilePath("config/secrets/key", { privateFiles: ["config/secrets"] })).toBe(true);
    expect(isPrivateFilePath("config/secrets", { privateFiles: ["./config\\secrets/"] })).toBe(true);
    expect(isPrivateFilePath("config/secrets2/key", { privateFiles: ["config/secrets"] })).toBe(false);
    expect(isPrivateFilePath(".env", { privateFiles: [".env"] })).toBe(true);
    expect(isPrivateFilePath("src/main.ts", { privateFiles: [".env"] })).toBe(false);

    const temp = tempDir("ade-workspace-index-symlink-");
    const root = path.join(temp, "work");
    const outside = path.join(temp, "outside");
    const stateDir = path.join(temp, "state");
    fs.mkdirSync(root, { recursive: true });
    fs.mkdirSync(outside, { recursive: true });
    write(root, "app.txt", "one\n");
    write(outside, "secret.txt", "outside\n");
    const link = path.join(root, "linked");
    if (process.platform !== "win32") fs.symlinkSync(outside, link, "dir");
    let resolveDirty: (() => void) | null = null;
    const nextDirty = (): Promise<void> => new Promise((resolve) => {
      resolveDirty = resolve;
    });
    const index = createWorkspaceIndex({
      root,
      stateDir,
      onDirty: () => {
        resolveDirty?.();
        resolveDirty = null;
      },
    });
    try {
      const full = await index.scan("");
      expect(full.entries.map((entry) => entry.path)).toEqual(["app.txt"]);
      if (process.platform !== "win32") {
        expect(fs.lstatSync(link).isSymbolicLink()).toBe(true);
        write(outside, "secret.txt", "changed outside\n");
        const dirty = nextDirty();
        write(root, "app.txt", "two\n");
        await dirty;
        const edited = await index.scan(full.cursor);
        expect(edited.entries.map((entry) => entry.path)).toEqual(["app.txt"]);
        expect(edited.entries[0]?.sha256).toBe(sha("two\n"));
        expect(edited.deleted).toEqual([]);
      }
    } finally {
      index.close();
    }
  });

  it("reconciles immediate post-apply deletes, reverts, and recreates via fresh barrier scans", async () => {
    const temp = tempDir("ade-workspace-post-apply-");
    const localRoot = path.join(temp, "local");
    const remoteRoot = path.join(temp, "remote");
    fs.mkdirSync(localRoot, { recursive: true });
    fs.mkdirSync(remoteRoot, { recursive: true });
    write(localRoot, "ephemeral.txt", "v1\n");
    write(localRoot, "revert-me.txt", "v1\n");
    write(localRoot, "recreate-me.txt", "v1\n");

    const localPeer = createLocalWorkspacePeer({ root: localRoot, stateDir: path.join(temp, "l-state") });
    const remotePeer = createLocalWorkspacePeer({ root: remoteRoot, stateDir: path.join(temp, "r-state") });
    const session = createWorkspaceSession({ local: localPeer, remote: remotePeer, stateDir: path.join(temp, "s-state"), fresh: true });
    try {
      await session.sync({ fresh: true });
      write(localRoot, "revert-me.txt", "v2\n");
      fs.unlinkSync(path.join(localRoot, "recreate-me.txt"));
      await session.sync({ fresh: true });

      // Mutate remote immediately after apply, before any intermediate scan or watcher debounce.
      fs.unlinkSync(path.join(remoteRoot, "ephemeral.txt"));
      write(remoteRoot, "revert-me.txt", "v1\n");
      write(remoteRoot, "recreate-me.txt", "v1\n");

      const result = await session.sync({ fresh: true });
      expect(result.conflicts).toEqual([]);
      expect(result.received).toBe(3);
      expect(fs.existsSync(path.join(localRoot, "ephemeral.txt"))).toBe(false);
      expect(fs.readFileSync(path.join(localRoot, "revert-me.txt"), "utf8")).toBe("v1\n");
      expect(fs.readFileSync(path.join(localRoot, "recreate-me.txt"), "utf8")).toBe("v1\n");
    } finally {
      session.close();
    }
  });
});
