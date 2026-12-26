import { execFileSync } from "node:child_process";
import { createHash, randomBytes } from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  createRemoteWorkCopyService,
  registerRemoteWorkShellCheck,
  releaseChatRemoteWork,
  remoteWorkCopiesInRepo,
  sweepRemoteWorkBundles,
} from "./remoteWorkCopyService";
import { REMOTE_WORK_MAX_SYNC_BYTES } from "../../../shared/types/remoteWork";
import { createRemoteWorkFiles } from "./remoteWorkFiles";

const GIT_ENV = {
  ...process.env,
  GIT_AUTHOR_NAME: "ADE Test",
  GIT_AUTHOR_EMAIL: "test@ade.invalid",
  GIT_COMMITTER_NAME: "ADE Test",
  GIT_COMMITTER_EMAIL: "test@ade.invalid",
};
const git = (cwd: string, ...args: string[]): string =>
  execFileSync("git", args, { cwd, env: GIT_ENV, encoding: "utf8" }).trim();

describe("remote work copy", () => {
  it("never syncs over work made in the copy that is not pushed, and syncs once it is", async () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), "ade-remote-work-"));
    const origin = path.join(root, "origin.git");
    const projectRoot = path.join(root, "project");
    try {
      git(root, "init", "--bare", "-b", "main", origin);
      git(root, "clone", origin, projectRoot);
      fs.writeFileSync(path.join(projectRoot, "app.txt"), "v1\n");
      git(projectRoot, "add", "-A");
      git(projectRoot, "commit", "-m", "first");
      git(projectRoot, "push", "origin", "HEAD:main");
      const head = git(projectRoot, "rev-parse", "HEAD");

      const service = createRemoteWorkCopyService({ projectRoot, adeHome: path.join(root, "ade-home"), freeBytes: () => null });
      const owner = "remote:machine-a:chat-1";
      const source = { head, fetchRef: "main", branch: "main" };
      const first = await service.prepare(owner, source);
      first.done();
      expect(first.created).toBe(true);

      // A file made there that git does not track (an xcodegen project) is
      // not work to protect from a sync: it stays, and the sync goes ahead.
      fs.writeFileSync(path.join(first.path, "generated.txt"), "made by a tool\n");
      const kept = await service.prepare(owner, source);
      kept.done();
      expect(kept.synced).toBe(true);
      expect(kept.keptFiles).toEqual(["generated.txt"]);
      expect(fs.readFileSync(path.join(first.path, "generated.txt"), "utf8")).toBe("made by a tool\n");

      // The chat's next commit has a file of the same name: the sync is
      // refused, naming it, and the file made there is left as it was.
      fs.writeFileSync(path.join(projectRoot, "generated.txt"), "the chat's own\n");
      git(projectRoot, "add", "-A");
      git(projectRoot, "commit", "-m", "same name");
      const clashing = { ...source, head: git(projectRoot, "rev-parse", "HEAD") };
      await expect(service.prepare(owner, clashing)).rejects.toMatchObject({
        code: "copy_has_unsynced_work",
        message: expect.stringContaining("generated.txt"),
      });
      expect(fs.readFileSync(path.join(first.path, "generated.txt"), "utf8")).toBe("made by a tool\n");
      expect(git(first.path, "rev-parse", "HEAD")).toBe(head);

      // An agent edits a tracked file in the copy and commits it there, without a push.
      fs.writeFileSync(path.join(first.path, "app.txt"), "work\n");
      await expect(service.prepare(owner, source)).rejects.toMatchObject({
        code: "copy_has_unsynced_work",
        message: expect.stringContaining("app.txt"),
      });
      git(first.path, "add", "-A");
      git(first.path, "commit", "-m", "made there");
      await expect(service.prepare(owner, source)).rejects.toMatchObject({ code: "copy_has_unsynced_work" });
      // An automatic cleanup keeps it too.
      await expect(service.release(owner, { keepUnsynced: true })).resolves.toBe(false);
      expect(fs.readFileSync(path.join(first.path, "app.txt"), "utf8")).toBe("work\n");

      // Pushed, the work is safe on origin: the sync goes ahead and resets the copy.
      git(first.path, "push", "origin", "HEAD:refs/heads/made-there");
      const synced = await service.prepare(owner, source);
      synced.done();
      expect(synced).toMatchObject({ created: false, synced: true, path: first.path });
      expect(git(first.path, "rev-parse", "HEAD")).toBe(head);
      // trimEnd: a Windows checkout writes it back with CRLF.
      expect(fs.readFileSync(path.join(first.path, "app.txt"), "utf8").trimEnd()).toBe("v1");

      // The copy loses its git link. It sits inside the main checkout, so git
      // there now means the main checkout, which has the person's own
      // uncommitted edit: neither a reuse nor a sync may ever touch it.
      fs.writeFileSync(path.join(projectRoot, "app.txt"), "mine, not committed\n");
      const mainHead = git(projectRoot, "rev-parse", "HEAD");
      const parent = path.dirname(first.path);
      const unlinked = () => fs.readdirSync(parent).filter((name) => name.includes(".unlinked-"));
      fs.writeFileSync(path.join(first.path, "left-there.txt"), "kept\n");
      // Only its `.git` file gone: git still lists it, so it is repaired in place.
      fs.rmSync(path.join(first.path, ".git"));
      const repaired = await service.prepare(owner, source, "none");
      repaired.done();
      expect(path.normalize(git(first.path, "rev-parse", "--show-toplevel"))).toBe(fs.realpathSync(first.path));
      expect(fs.existsSync(path.join(first.path, "left-there.txt"))).toBe(true);
      // Also pruned from git's list: set aside with its files, and a new copy made.
      for (const mode of ["none", "sync"] as const) {
        fs.rmSync(path.join(first.path, ".git"));
        git(projectRoot, "worktree", "prune");
        const again = await service.prepare(owner, source, mode);
        again.done();
        expect(again).toMatchObject({ path: first.path, created: true });
        expect(path.normalize(git(first.path, "rev-parse", "--show-toplevel"))).toBe(fs.realpathSync(first.path));
      }
      expect(fs.readFileSync(path.join(projectRoot, "app.txt"), "utf8")).toBe("mine, not committed\n");
      expect(git(projectRoot, "rev-parse", "HEAD")).toBe(mainHead);
      expect(unlinked()).toHaveLength(2);
      expect(unlinked().some((name) => fs.existsSync(path.join(parent, name, "left-there.txt")))).toBe(true);
    } finally {
      fs.rmSync(root, { recursive: true, force: true });
    }
  });

  // `--code as-is` ran on an old commit and reported success, so a caller
  // believed it built its change: the answer must name the commit it ran on.
  it("answers an as-is call with the commit the copy is on, not the caller's", async () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), "ade-remote-work-head-"));
    const origin = path.join(root, "origin.git");
    const projectRoot = path.join(root, "project");
    try {
      git(root, "init", "--bare", "-b", "main", origin);
      git(root, "clone", origin, projectRoot);
      fs.writeFileSync(path.join(projectRoot, "app.txt"), "v1\n");
      git(projectRoot, "add", "-A");
      git(projectRoot, "commit", "-m", "old one");
      git(projectRoot, "push", "origin", "HEAD:main");
      const oldHead = git(projectRoot, "rev-parse", "HEAD");
      const service = createRemoteWorkCopyService({ projectRoot, adeHome: path.join(root, "ade-home"), freeBytes: () => null });
      const owner = "remote:machine-a:chat-1";
      const made = await service.prepare(owner, { head: oldHead, fetchRef: "main", branch: "main" });
      made.done();

      fs.writeFileSync(path.join(projectRoot, "app.txt"), "v2\n");
      git(projectRoot, "add", "-A");
      git(projectRoot, "commit", "-m", "the change");
      git(projectRoot, "push", "origin", "HEAD:main");
      const newSource = { head: git(projectRoot, "rev-parse", "HEAD"), fetchRef: "main", branch: "main" };

      const asIs = await service.prepare(owner, newSource, "none", { describeCopy: true });
      asIs.done();
      expect(asIs.copyHead).toEqual({ head: oldHead, subject: "old one", uncommitted: false });
      fs.writeFileSync(path.join(made.path, "app.txt"), "edited there\n");
      const edited = await service.prepare(owner, newSource, "none", { describeCopy: true });
      edited.done();
      expect(edited.copyHead).toMatchObject({ head: oldHead, uncommitted: true });
      // A tap or screenshot does not ask, so it runs no git for it.
      const tap = await service.prepare(owner, newSource, "none");
      tap.done();
      expect(tap.copyHead).toBeUndefined();
    } finally {
      fs.rmSync(root, { recursive: true, force: true });
    }
  });
});

/**
 * A chat on another machine deleting its own copies here: `ade shell clean
 * --machine` (only in checkouts of the repository the call landed in), or its
 * brain saying the chat was archived or deleted (`ended`: every copy it has
 * here). Never another chat's copy, never work nobody pushed when asked to
 * keep it, and a busy copy is kept without failing the rest.
 */
describe("a chat on another machine releasing its copies here", () => {
  const owner = "remote:machine-a:chat-1";
  const otherOwner = "remote:machine-a:chat-2";
  let root = "";
  let adeHome = "";
  const offShellChecks: Array<() => void> = [];

  /** A bare origin and `checkouts` clones of it, each pushed to once. */
  const makeRepo = (name: string, checkouts: string[]) => {
    const origin = path.join(root, `${name}.git`);
    git(root, "init", "--bare", "-b", "main", origin);
    const roots = checkouts.map((checkout) => {
      const projectRoot = path.join(root, checkout);
      git(root, "clone", "-q", origin, projectRoot);
      return projectRoot;
    });
    fs.writeFileSync(path.join(roots[0]!, "app.txt"), "v1\n");
    git(roots[0]!, "add", "-A");
    git(roots[0]!, "commit", "-m", "first");
    git(roots[0]!, "push", "-q", "origin", "HEAD:main");
    for (const other of roots.slice(1)) git(other, "pull", "-q", "origin", "main");
    return { roots, head: git(roots[0]!, "rev-parse", "HEAD") };
  };
  const serviceFor = (projectRoot: string) => createRemoteWorkCopyService({ projectRoot, adeHome, freeBytes: () => null });
  const makeCopy = async (projectRoot: string, copyOwner: string, head: string): Promise<string> => {
    const prepared = await serviceFor(projectRoot).prepare(copyOwner, { head, fetchRef: "main", branch: "main" });
    prepared.done();
    return prepared.path;
  };
  const roots = (copies: ReadonlyArray<{ projectRoot: string }>) => copies.map((copy) => copy.projectRoot).sort();

  beforeEach(() => {
    root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "ade-remote-work-release-")));
    adeHome = path.join(root, "ade-home");
  });
  afterEach(() => {
    for (const off of offShellChecks.splice(0)) off();
    fs.rmSync(root, { recursive: true, force: true });
  });

  it("`ade shell clean` removes the chat's copies in every checkout of the repository, and nothing else", async () => {
    const repo = makeRepo("repo", ["main-checkout", "sandbox-checkout"]);
    const [here, sandbox] = repo.roots as [string, string];
    const other = makeRepo("other", ["other-checkout"]);
    const [elsewhere] = other.roots as [string];
    const mineHere = await makeCopy(here, owner, repo.head);
    const mineInSandbox = await makeCopy(sandbox, owner, repo.head);
    const mineInOtherRepo = await makeCopy(elsewhere, owner, other.head);
    const theirsInSandbox = await makeCopy(sandbox, otherOwner, repo.head);

    // A list written while the project was in another folder: the copy is still the one beside the list.
    const oldPlace = path.join(root, "old-place");
    fs.mkdirSync(oldPlace);
    const listFile = path.join(path.dirname(mineInSandbox), "copies.json");
    fs.writeFileSync(listFile, fs.readFileSync(listFile, "utf8").replace(JSON.stringify(mineInSandbox), JSON.stringify(oldPlace)));
    expect(fs.readFileSync(listFile, "utf8")).toContain("old-place");

    // What `find_remote_work_copy` answers: this repository's checkouts holding this chat's copy, this one first.
    expect(remoteWorkCopiesInRepo(here, owner, adeHome).map((copy) => copy.projectRoot)).toEqual([here, sandbox]);

    const { removed, kept } = await releaseChatRemoteWork({ projectRoot: here, owner, ended: false, keepUnsynced: false, adeHome });

    expect(roots(removed)).toEqual([here, sandbox].sort());
    expect(kept).toEqual([]);
    expect(fs.existsSync(mineHere)).toBe(false);
    expect(fs.existsSync(mineInSandbox)).toBe(false);
    expect(fs.existsSync(oldPlace)).toBe(true);
    // Another repository's copy, and another chat's, are not this call's to delete.
    expect(fs.existsSync(mineInOtherRepo)).toBe(true);
    expect(serviceFor(elsewhere).get(owner)).not.toBeNull();
    expect(fs.existsSync(theirsInSandbox)).toBe(true);
    expect(serviceFor(sandbox).get(otherOwner)).not.toBeNull();
  });

  it("an ended chat's copies go from every project, its shells there stopped, keeping unpushed work and a copy still busy", async () => {
    const repo = makeRepo("repo", ["main-checkout", "sandbox-checkout", "busy-checkout"]);
    const [here, sandbox, busy] = repo.roots as [string, string, string];
    const other = makeRepo("other", ["other-checkout"]);
    const [elsewhere] = other.roots as [string];
    const clean = await makeCopy(here, owner, repo.head);
    const withShell = await makeCopy(sandbox, owner, repo.head);
    const withUnpushedWork = await makeCopy(elsewhere, owner, other.head);
    const stillBusy = await makeCopy(busy, owner, repo.head);
    const theirs = await makeCopy(here, otherOwner, repo.head);
    fs.writeFileSync(path.join(withUnpushedWork, "app.txt"), "work\n");

    // The sandbox runtime runs the chat's shell and can stop it; the busy one's shell does not stop.
    let shellRuns = true;
    offShellChecks.push(registerRemoteWorkShellCheck(
      sandbox,
      (shellOwner) => shellRuns && shellOwner === owner,
      (shellOwner) => { if (shellOwner === owner) shellRuns = false; },
    ));
    offShellChecks.push(registerRemoteWorkShellCheck(busy, (shellOwner) => shellOwner === owner));

    const { removed, kept } = await releaseChatRemoteWork({ projectRoot: here, owner, ended: true, keepUnsynced: true, adeHome });

    expect(roots(removed)).toEqual([here, sandbox].sort());
    expect(roots(kept)).toEqual([busy, elsewhere].sort());
    expect(shellRuns).toBe(false);
    expect(fs.existsSync(clean)).toBe(false);
    expect(fs.existsSync(withShell)).toBe(false);
    expect(fs.readFileSync(path.join(withUnpushedWork, "app.txt"), "utf8")).toBe("work\n");
    expect(fs.existsSync(stillBusy)).toBe(true);
    expect(fs.existsSync(theirs)).toBe(true);
    expect(serviceFor(here).get(otherOwner)).not.toBeNull();
  });
});

describe("files pushed into a work copy", () => {
  const owner = "remote:machine-a:chat-1";
  let root = "";
  let copy = "";
  const sha = (bytes: Buffer): string => createHash("sha256").update(bytes).digest("hex");
  /** Every file under the temp root with its content, so any stray write shows. */
  const snapshot = (): Record<string, string> => {
    const files: Record<string, string> = {};
    const walk = (dir: string): void => {
      for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
        const full = path.join(dir, entry.name);
        if (entry.isSymbolicLink()) files[path.relative(root, full)] = `-> ${fs.readlinkSync(full)}`;
        else if (entry.isDirectory()) walk(full);
        else files[path.relative(root, full)] = fs.readFileSync(full, "utf8");
      }
    };
    walk(root);
    return files;
  };

  beforeEach(() => {
    root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "ade-remote-work-files-")));
    copy = path.join(root, "copy");
    fs.mkdirSync(path.join(copy, ".git"), { recursive: true });
    fs.writeFileSync(path.join(copy, ".git", "config"), "[core]\n");
    fs.mkdirSync(path.join(root, "outside"));
    fs.symlinkSync(path.join(root, "outside"), path.join(copy, "out"), process.platform === "win32" ? "junction" : "dir");
  });
  afterEach(() => {
    fs.rmSync(root, { recursive: true, force: true });
  });

  it.each([
    "../x",
    "/abs/x",
    "C:\\x",
    ".git/config",
    ".git./config",
    "dir/NUL",
    "a:b",
    "out/x",
  ])("refuses a push to %s and writes nothing anywhere", (requested) => {
    const files = createRemoteWorkFiles();
    const bytes = Buffer.from("payload");
    const before = snapshot();

    let refusal: unknown;
    try {
      files.beginPush({ owner, copyRoot: copy, path: requested, size: bytes.length, sha256: sha(bytes) });
    } catch (error) {
      refusal = error;
    }

    expect(refusal).toMatchObject({ code: "invalid_path" });
    expect(snapshot()).toEqual(before);
    expect(fs.readdirSync(path.join(root, "outside"))).toEqual([]);
  });

  it("lands a nested push byte-identical, and writes nothing when the hash does not match", () => {
    const files = createRemoteWorkFiles();
    const bytes = randomBytes(4096);

    const push = files.beginPush({ owner, copyRoot: copy, path: "in\\dir/file.bin", size: bytes.length, sha256: sha(bytes) });
    files.writeChunk(owner, push.transferId, 0, bytes.toString("base64"));
    expect(files.commitPush(owner, push.transferId)).toMatchObject({ path: "in/dir/file.bin", bytes: bytes.length });
    expect(fs.readFileSync(path.join(copy, "in", "dir", "file.bin")).equals(bytes)).toBe(true);

    const other = randomBytes(4096);
    const bad = files.beginPush({ owner, copyRoot: copy, path: "in/dir/bad.bin", size: other.length, sha256: sha(bytes) });
    files.writeChunk(owner, bad.transferId, 0, other.toString("base64"));
    expect(() => files.commitPush(owner, bad.transferId)).toThrow(expect.objectContaining({ code: "hash_mismatch" }));
    // Neither the file nor its temp is left behind; only the good push is there.
    expect(fs.readdirSync(path.join(copy, "in", "dir"))).toEqual(["file.bin"]);
    expect(fs.readFileSync(path.join(copy, "in", "dir", "file.bin")).equals(bytes)).toBe(true);
  });
});

describe("unpushed git bundle sync for remote work copies", () => {
  it("unpacks unpushed detached commits + patch without running repo hooks and cleans temp refs and bundle dirs", async () => {
    const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "ade-remote-work-bundle-")));
    const origin = path.join(root, "origin.git");
    const sender = path.join(root, "sender");
    const receiver = path.join(root, "receiver");
    const adeHome = path.join(root, "ade-home");
    const hookMarker = path.join(root, "hook-ran.txt");
    try {
      git(root, "init", "--bare", "-b", "main", origin);
      git(root, "clone", "-q", origin, sender);
      fs.writeFileSync(path.join(sender, "app.txt"), "v1\n");
      git(sender, "add", "-A");
      git(sender, "commit", "-m", "base");
      git(sender, "push", "-q", "origin", "HEAD:main");
      git(root, "clone", "-q", origin, receiver);

      // Plant a post-checkout hook on the receiver: the hardened empty no-hooks dir must stop it from ever firing.
      const hooksDir = path.join(receiver, ".git", "hooks");
      fs.mkdirSync(hooksDir, { recursive: true });
      const hookPath = path.join(hooksDir, "post-checkout");
      fs.writeFileSync(hookPath, `#!/bin/sh\necho ran > ${JSON.stringify(hookMarker)}\n`, { mode: 0o755 });

      // Sender makes an unpushed commit on a detached HEAD plus an uncommitted edit.
      git(sender, "checkout", "--detach", "HEAD");
      fs.writeFileSync(path.join(sender, "app.txt"), "v2-unpushed\n");
      git(sender, "add", "-A");
      git(sender, "commit", "-m", "unpushed detached commit");
      const unpushedHead = git(sender, "rev-parse", "HEAD");
      const bundleFile = path.join(root, "send.bundle");
      git(sender, "bundle", "create", "-q", bundleFile, "HEAD", "--not", "origin/main");
      const bundleBase64 = fs.readFileSync(bundleFile).toString("base64");

      fs.writeFileSync(path.join(sender, "app.txt"), "v2-unpushed-plus-dirty\n");
      const patchRaw = execFileSync("git", ["diff", "--binary", "HEAD"], { cwd: sender, env: GIT_ENV });
      const patchBase64 = patchRaw.toString("base64");

      const service = createRemoteWorkCopyService({ projectRoot: receiver, adeHome, freeBytes: () => null });
      const prepared = await service.prepare("remote:win-pc:chat-1", {
        head: unpushedHead,
        fetchRef: "main",
        branch: null,
        bundleBase64,
        patchBase64,
      });
      prepared.done();

      expect(git(prepared.path, "rev-parse", "HEAD")).toBe(unpushedHead);
      expect(fs.readFileSync(path.join(prepared.path, "app.txt"), "utf8").trimEnd()).toBe("v2-unpushed-plus-dirty");
      expect(fs.existsSync(hookMarker)).toBe(false);

      // Temp ref and temp bundle dir are gone after prepare() completes.
      const tempRefs = git(receiver, "for-each-ref", "refs/ade/remote-work");
      expect(tempRefs).toBe("");
      const bundlesDir = path.join(adeHome, "remote-work", "bundles");
      expect(fs.existsSync(bundlesDir) ? fs.readdirSync(bundlesDir) : []).toEqual([]);
    } finally {
      fs.rmSync(root, { recursive: true, force: true });
    }
  });

  it("rejects oversized, malformed, multi-head, mismatched, or submodule bundles and sweeps only stale real dirs", async () => {
    const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "ade-remote-work-bundle-sec-")));
    const origin = path.join(root, "origin.git");
    const sender = path.join(root, "sender");
    const receiver = path.join(root, "receiver");
    const adeHome = path.join(root, "ade-home");
    try {
      git(root, "init", "--bare", "-b", "main", origin);
      git(root, "clone", "-q", origin, sender);
      fs.writeFileSync(path.join(sender, "app.txt"), "v1\n");
      git(sender, "add", "-A");
      git(sender, "commit", "-m", "base");
      git(sender, "push", "-q", "origin", "HEAD:main");
      git(root, "clone", "-q", origin, receiver);

      fs.writeFileSync(path.join(sender, "app.txt"), "v2\n");
      git(sender, "add", "-A");
      git(sender, "commit", "-m", "second");
      const head2 = git(sender, "rev-parse", "HEAD");
      git(sender, "branch", "extra-branch");

      const service = createRemoteWorkCopyService({ projectRoot: receiver, adeHome, freeBytes: () => null });
      const owner = "remote:win-pc:chat-sec";

      // 1. Invalid base64 rejected before decoding.
      await expect(service.prepare(owner, { head: head2, bundleBase64: "not valid base64!!!" }))
        .rejects.toMatchObject({ code: "invalid_source" });

      // 2. Combined bundle + patch exceeding 16 MiB rejected pre-decode without writing to disk.
      const hugeChunk = "AAAA".repeat(Math.ceil((REMOTE_WORK_MAX_SYNC_BYTES / 2 + 1024) / 3));
      await expect(service.prepare(owner, { head: head2, bundleBase64: hugeChunk, patchBase64: hugeChunk }))
        .rejects.toMatchObject({ code: "patch_too_large" });

      // 3. Invalid bundle header rejected.
      await expect(service.prepare(owner, { head: head2, bundleBase64: Buffer.from("not a git bundle\n").toString("base64") }))
        .rejects.toMatchObject({ code: "invalid_bundle" });

      // 4. Multi-head bundle rejected.
      const multiBundle = path.join(root, "multi.bundle");
      git(sender, "bundle", "create", "-q", multiBundle, "HEAD", "extra-branch", "--not", "origin/main");
      await expect(service.prepare(owner, { head: head2, bundleBase64: fs.readFileSync(multiBundle).toString("base64") }))
        .rejects.toMatchObject({ code: "invalid_bundle" });

      // 5. Mismatched head SHA rejected.
      const singleBundle = path.join(root, "single.bundle");
      git(sender, "bundle", "create", "-q", singleBundle, "HEAD", "--not", "origin/main");
      const wrongSha = "a".repeat(40);
      await expect(service.prepare(owner, { head: wrongSha, bundleBase64: fs.readFileSync(singleBundle).toString("base64") }))
        .rejects.toMatchObject({ code: "invalid_bundle" });

      // 6. Submodule gitlink (mode 160000) in bundle is refused by refuseUnportablePaths.
      const subSender = path.join(root, "sub-sender");
      git(root, "clone", "-q", origin, subSender);
      const baseTree = git(subSender, "rev-parse", "HEAD^{tree}");
      const subHead = git(subSender, "rev-parse", "HEAD");
      const treeEntries = `${git(subSender, "ls-tree", baseTree)}\n160000 commit ${subHead}\text-sub\n`;
      const subTree = execFileSync("git", ["mktree"], { cwd: subSender, env: GIT_ENV, input: treeEntries, encoding: "utf8" }).trim();
      const subCommit = git(subSender, "commit-tree", subTree, "-p", subHead, "-m", "add submodule");
      git(subSender, "checkout", "--detach", subCommit);
      const subBundle = path.join(root, "sub.bundle");
      git(subSender, "bundle", "create", "-q", subBundle, "HEAD", "--not", "origin/main");
      await expect(service.prepare(owner, { head: subCommit, bundleBase64: fs.readFileSync(subBundle).toString("base64") }))
        .rejects.toMatchObject({ code: "invalid_bundle" });

      // 7. Interrupted create recovery (M5): worktree exists at unpushed head with matching pending journal -> adopts cleanly.
      const crashOwner = "remote:win-pc:chat-crash";
      const okCopy = await service.prepare(crashOwner, { head: head2, bundleBase64: fs.readFileSync(singleBundle).toString("base64") });
      okCopy.done();
      const expectedTree = git(okCopy.path, "rev-parse", "HEAD^{tree}");
      const copyParent = path.dirname(okCopy.path);
      const copySlug = path.basename(okCopy.path);
      // Simulate crash between `worktree add` and `updateCopy`: remove copies.json, restore pending marker.
      fs.rmSync(path.join(copyParent, "copies.json"), { force: true });
      fs.writeFileSync(
        path.join(copyParent, `.pending-${copySlug}.json`),
        JSON.stringify({ owner: crashOwner, head: head2, expectedTree, createdAt: new Date().toISOString() }),
      );
      const recovered = await service.prepare(crashOwner, { head: head2, bundleBase64: fs.readFileSync(singleBundle).toString("base64") });
      recovered.done();
      expect(recovered.synced).toBe(true);
      expect(git(recovered.path, "rev-parse", "HEAD")).toBe(head2);

      // 7b. Interrupted create with non-empty patch (M3): `createCopy` pre-computes & journals BOTH committed
      // and patched trees BEFORE touching the checkout, so even a crash right after `git apply` (before
      // `workingTree()`/`updateCopy`) recovers cleanly without refusing ordinary sync.
      const patchedOwner = "remote:win-pc:chat-crash-patch";
      const patchText = [
        "diff --git a/local-edit.txt b/local-edit.txt",
        "new file mode 100644",
        "--- /dev/null",
        "+++ b/local-edit.txt",
        "@@ -0,0 +1 @@",
        "+local-uncommitted-edit",
        "",
      ].join("\n");
      const patchBase64 = Buffer.from(patchText, "utf8").toString("base64");
      // Capture the ACTUAL pre-checkout journal written by `createCopy` BEFORE `worktree add` / `syncCopy` runs.
      const capturedJournals: Array<{ owner: string; head: string; expectedTrees: string[] }> = [];
      const origRenameSync = fs.renameSync;
      const renameSpy = vi.spyOn(fs, "renameSync").mockImplementation((oldPath, newPath) => {
        const dest = String(newPath);
        if (path.basename(dest).startsWith(".pending-") && dest.endsWith(".json")) {
          capturedJournals.push(JSON.parse(fs.readFileSync(String(oldPath), "utf8")));
        }
        return origRenameSync(oldPath, newPath);
      });
      let patchedCopy: Awaited<ReturnType<typeof service.prepare>>;
      try {
        patchedCopy = await service.prepare(patchedOwner, {
          head: head2,
          bundleBase64: fs.readFileSync(singleBundle).toString("base64"),
          patchBase64,
        });
      } finally {
        renameSpy.mockRestore();
      }
      patchedCopy.done();
      const patchedParent = path.dirname(patchedCopy.path);
      const patchedSlug = path.basename(patchedCopy.path);
      const savedList = JSON.parse(fs.readFileSync(path.join(patchedParent, "copies.json"), "utf8")) as {
        copies: Array<{ owner: string; syncedTree: string | null }>;
      };
      const patchedSyncedTree = savedList.copies.find((c) => c.owner === patchedOwner)?.syncedTree ?? null;
      expect(patchedSyncedTree).toBeTruthy();
      expect(patchedSyncedTree).not.toBe(expectedTree);
      // Verify the FIRST journal written (before `worktree add` / `syncCopy`) ALREADY held BOTH committed & patched trees!
      expect(capturedJournals.length).toBe(1);
      expect(capturedJournals[0]).toMatchObject({
        owner: patchedOwner,
        head: head2,
        expectedTrees: [expectedTree, patchedSyncedTree],
      });
      // And verify a bad/corrupt patch fails closed during precomputation before touching or creating a checkout.
      await expect(service.prepare("remote:win-pc:chat-bad-patch", {
        head: head2,
        bundleBase64: fs.readFileSync(singleBundle).toString("base64"),
        patchBase64: Buffer.from("diff --git a/missing.txt b/missing.txt\n--- a/missing.txt\n+++ b/missing.txt\n@@ -1 +1 @@\n-nope\n+yes\n", "utf8").toString("base64"),
      })).rejects.toMatchObject({ code: "git_failed" });
      // Verify `adoptUnlistedCopy` recovers using that exact pre-checkout journal and refuses unexpected user edits.
      const crashDuringApplyOwner = "remote:win-pc:chat-crash-prepatch";
      const prePatchProbe = await service.prepare(crashDuringApplyOwner, {
        head: head2,
        bundleBase64: fs.readFileSync(singleBundle).toString("base64"),
        patchBase64,
      });
      prePatchProbe.done();
      const prePatchSlug = path.basename(prePatchProbe.path);
      fs.rmSync(path.join(patchedParent, "copies.json"), { force: true });
      const pendingPatchFile = path.join(patchedParent, `.pending-${patchedSlug}.json`);
      fs.writeFileSync(pendingPatchFile, JSON.stringify(capturedJournals[0]));
      const recoveredPatched = await service.prepare(patchedOwner, {
        head: head2,
        bundleBase64: fs.readFileSync(singleBundle).toString("base64"),
        patchBase64,
      });
      recoveredPatched.done();
      expect(recoveredPatched.synced).toBe(true);
      expect(fs.existsSync(pendingPatchFile)).toBe(false);
      expect(fs.readFileSync(path.join(recoveredPatched.path, "local-edit.txt"), "utf8")).toContain("local-uncommitted-edit");

      // Unexpected user edit in an interrupted patched checkout is STILL preserved (refuses to overwrite).
      fs.rmSync(path.join(patchedParent, "copies.json"), { force: true });
      fs.writeFileSync(path.join(prePatchProbe.path, "user-surprise.txt"), "do not lose me\n");
      fs.writeFileSync(
        path.join(patchedParent, `.pending-${prePatchSlug}.json`),
        JSON.stringify({ ...capturedJournals[0], owner: crashDuringApplyOwner }),
      );
      await expect(service.prepare(crashDuringApplyOwner, {
        head: head2,
        bundleBase64: fs.readFileSync(singleBundle).toString("base64"),
        patchBase64,
      })).rejects.toMatchObject({ code: "copy_has_unsynced_work" });

      // 8. Sweep removes stale real dirs (>1h) while skipping fresh dirs and links (junction on Windows).
      const bundlesDir = path.join(adeHome, "remote-work", "bundles");
      fs.mkdirSync(bundlesDir, { recursive: true });
      const staleDir = path.join(bundlesDir, "op-stale");
      const freshDir = path.join(bundlesDir, "op-fresh");
      const outsideTarget = path.join(root, "outside-precious");
      const symlinkEntry = path.join(bundlesDir, "op-link");
      fs.mkdirSync(staleDir);
      fs.writeFileSync(path.join(staleDir, "leftover.bundle"), "x");
      fs.mkdirSync(freshDir);
      fs.mkdirSync(outsideTarget);
      fs.writeFileSync(path.join(outsideTarget, "keep.txt"), "precious");
      fs.symlinkSync(outsideTarget, symlinkEntry, process.platform === "win32" ? "junction" : "dir");
      const twoHoursAgo = new Date(Date.now() - 2 * 60 * 60_000);
      fs.utimesSync(staleDir, twoHoursAgo, twoHoursAgo);
      fs.utimesSync(outsideTarget, twoHoursAgo, twoHoursAgo);

      const swept = sweepRemoteWorkBundles(adeHome);
      expect(swept).toBe(1);
      expect(fs.existsSync(staleDir)).toBe(false);
      expect(fs.existsSync(freshDir)).toBe(true);
      expect(fs.lstatSync(symlinkEntry).isSymbolicLink()).toBe(true);
      expect(fs.readFileSync(path.join(outsideTarget, "keep.txt"), "utf8")).toBe("precious");
    } finally {
      fs.rmSync(root, { recursive: true, force: true });
    }
  });
});
