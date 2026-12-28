import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { CLOUD_BACKUP_MAX_REPORT_LANES, SAVED_STASHES_LINE_ID } from "../../../../account-directory/src/cloud/contract";
import { fakeServer, setOriginUrl, treeOf } from "../../test/cloudLaneBackupServer";
import { pushCloudComputerWork, saveStashesAfterPush, withStashLine } from "../power/cloudPushWork";
import { CloudApiError, type CloudApiClient } from "../../../../desktop/src/shared/cloudApiClient";
import { initializeOrRepairAdeProject } from "../../../../desktop/src/main/services/projects/adeProjectService";
import { buildAdeGitignore } from "../../../../desktop/src/shared/adeLayout";
import { windowsScaledTimeout } from "../../../vitest.timeouts";
import { removeDeletedLaneSnapshot, saveDeletedLaneSnapshot } from "../../../../desktop/src/main/services/lanes/deletedLaneSnapshots";
import { unownedBranchId } from "../../../../desktop/src/main/services/git/unownedBranches";
import { restoredFilesAtSetupStart } from "../../../../desktop/src/main/services/git/setupFiles";
import { ignoredCopyId, mainFolderIgnoredCopyId } from "./cloudIgnoredCopy";
import { readGitOriginUrl } from "../../../../desktop/src/main/services/projects/recentProjectSummary";
import { normalizeGitRemoteIdentity } from "../../../../desktop/src/shared/crossMachineHandoff";
import { createBackupLaneLister, prepareLaneBranchFromBackup, restoreLaneBackupIfNeeded, restoreUnownedBranches, runLaneBackups } from "./cloudLaneBackup";
import { restoreKeptLaneBranch } from "./keptLaneRestore";
import { symlinksSupported } from "../../test/symlinks";
import { FIRST_COMMIT } from "../../../../account-directory/src/artifacts/contract";

/**
 * A lane's unpushed work lives only in its backup once its computer is
 * deleted, so this proves with real git that the backup holds all of it and
 * the restore puts it back exactly, never over newer work and never by a
 * push. Only the account server is faked (the network boundary).
 */

const LANE = "lane-pricing";
const BRANCH = "ade/pricing";
const TEST_TIMEOUT_MS = windowsScaledTimeout(30_000);
const silent = () => {};
const logger = { info: silent, warn: silent };

let templateRoot: string;
let templateOrigin: string;
let templateSource: string;
let root: string;
const git = (cwd: string, ...args: string[]) => execFileSync("git", args, {
  cwd,
  encoding: "utf8",
  env: {
    ...process.env,
    GIT_CONFIG_COUNT: "1",
    GIT_CONFIG_KEY_0: "core.autocrlf",
    GIT_CONFIG_VALUE_0: "false",
    GIT_AUTHOR_NAME: "t",
    GIT_AUTHOR_EMAIL: "t@t",
    GIT_COMMITTER_NAME: "t",
    GIT_COMMITTER_EMAIL: "t@t",
  },
}).trim();
const write = (dir: string, file: string, content: string | Buffer) => {
  fs.mkdirSync(path.dirname(path.join(dir, file)), { recursive: true });
  fs.writeFileSync(path.join(dir, file), content);
};

/** GitHub as a bare repository with `main` and the lane's branch at one pushed commit, copied from the once-seeded template. */
function seedOrigin(): { origin: string; source: string } {
  const origin = path.join(root, "origin.git").replace(/\\/g, "/");
  const source = path.join(root, "source");
  fs.cpSync(templateOrigin, origin, { recursive: true });
  fs.cpSync(templateSource, source, { recursive: true });
  setOriginUrl(source, origin);
  return { origin, source };
}

/** A clean checkout of `origin` at `BRANCH` without spawning `git clone` (safe whenever `origin` is unchanged). */
function copyBranchClone(origin: string, name = "target"): string {
  const target = path.join(root, name);
  fs.cpSync(templateSource, target, { recursive: true });
  setOriginUrl(target, origin);
  return target;
}

/** The lane's work that only this computer has: two commits, and every kind of uncommitted change. */
function makeUnpushedWork(source: string): void {
  write(source, "feature.ts", "export const a = 1;\n");
  git(source, "add", "-A");
  git(source, "commit", "-q", "-m", "one");
  write(source, "feature.ts", "export const a = 2;\n");
  git(source, "commit", "-q", "-am", "two");
  write(source, "edit.txt", "v2 staged\n");
  git(source, "add", "edit.txt");
  write(source, "feature.ts", "export const a = 2; // unstaged\n");
  fs.rmSync(path.join(source, "gone.txt"));
  write(source, "notes/new file.md", "untracked\n");
  write(source, "image.bin", Buffer.from([0, 1, 2, 255, 254, 0, 10]));
  write(source, "latin1.txt", Buffer.from([0x63, 0x61, 0x66, 0xe9, 0x0a]));
  fs.symlinkSync("README.md", path.join(source, "link-to-readme"));
  write(source, ".gitignore", "secret.env\n");
  write(source, "secret.env", "TOKEN=ignored\n");
}

const projectKeyOf = (folder: string) => normalizeGitRemoteIdentity(readGitOriginUrl(folder));
const backupLanes = (worktreePath: string, projectKey = projectKeyOf(worktreePath)) => async () => ({ complete: true, lanes: [{ laneId: LANE, laneName: "pricing", worktreePath, branch: BRANCH, projectKey }] });
const save = (server: ReturnType<typeof fakeServer>, worktreePath: string, machineKey = "key-old", projectKey?: string) =>
  runLaneBackups({ api: server.api, instanceId: "box", machineKey, logger, lanes: backupLanes(worktreePath, projectKey), mayGoOn: () => true, retryPauseMs: 0 });

/** A local move, also on retry when the lane is already here. */
const moveHere = (server: ReturnType<typeof fakeServer>, target: string) => restoreKeptLaneBranch({
  api: server.api, machineKey: "local", projectRoot: target, branchRef: BRANCH, logger,
  kept: {
    laneId: LANE, laneName: "pricing", branchRef: BRANCH, projectOrigin: projectKeyOf(target),
    formerMachineKey: "key-old", formerInstanceId: "box", reason: "freed", type: "default", cpu: 2, memoryGb: 4, since: 1,
  },
  lanes: {
    list: async () => [{ id: LANE, branchRef: BRANCH, worktreePath: target, primary: false, archived: false }],
    importBranch: async () => { throw new Error("The lane is already here."); },
  },
});

beforeAll(() => {
  templateRoot = fs.mkdtempSync(path.join(os.tmpdir(), "ade-lane-backup-template-"));
  templateOrigin = path.join(templateRoot, "origin.git");
  git(templateRoot, "init", "--bare", "-q", "-b", "main", templateOrigin);
  templateSource = path.join(templateRoot, "source");
  git(templateRoot, "clone", "-q", templateOrigin, templateSource);
  write(templateSource, "README.md", "hello\n");
  write(templateSource, "gone.txt", "to be deleted\n");
  write(templateSource, "edit.txt", "v1\n");
  git(templateSource, "add", "-A");
  git(templateSource, "commit", "-q", "-m", "base");
  git(templateSource, "push", "-q", "origin", "HEAD:main");
  git(templateSource, "checkout", "-q", "-b", BRANCH);
  git(templateSource, "push", "-q", "-u", "origin", BRANCH);
}, TEST_TIMEOUT_MS);

afterAll(() => {
  if (templateRoot) fs.rmSync(templateRoot, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
});

beforeEach(() => {
  root = fs.mkdtempSync(path.join(os.tmpdir(), "ade-lane-backup-test-"));
  // The host's git config, not the product: Git for Windows turns on core.autocrlf system-wide, so a
  // checkout here writes CRLF while the test writes LF, and equal trees compare unequal. Off for every
  // git this test starts, its own and the code's (`runGit` passes process.env on, off-thread too).
  vi.stubEnv("GIT_CONFIG_COUNT", "1");
  vi.stubEnv("GIT_CONFIG_KEY_0", "core.autocrlf");
  vi.stubEnv("GIT_CONFIG_VALUE_0", "false");
});

afterEach(() => {
  vi.unstubAllEnvs();
  fs.rmSync(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
});

describe("lane backups", () => {
  it.skipIf(!symlinksSupported)("a new computer gets the lane's work back exactly: commits, staged, unstaged, deleted, untracked, binary and symlink; ignored files stay out; nothing reaches GitHub", async () => {
    const { origin, source } = seedOrigin();
    // As on every real computer: DAEX has the project open, so its folder is there and git is told to ignore it.
    initializeOrRepairAdeProject(source);
    makeUnpushedWork(source);
    write(source, " leading space/new.txt", "untracked\n");
    const originBefore = git(origin, "for-each-ref");
    const server = fakeServer();

    const saved = await save(server, source);

    expect(saved).toMatchObject({ state: "current", saved: 1 });
    expect(server.reports.at(-1)!.lanes).toEqual([expect.objectContaining({ laneId: LANE, state: "saved" }), expect.objectContaining({ laneId: ignoredCopyId(LANE), state: "saved" })]);
    // Nothing pushed, no branch or ref left behind, the person's staging as it was.
    expect(git(origin, "for-each-ref")).toBe(originBefore);
    expect(git(source, "for-each-ref", "--format=%(refname)").split("\n").filter((ref) => ref.includes("ade-backup"))).toEqual([]);
    expect(git(source, "diff", "--cached", "--name-only")).toBe("edit.txt");
    // A second save of the same work uploads nothing.
    const again = await save(server, source);
    expect(again).toMatchObject({ state: "current", saved: 0, unchanged: 1 });

    // A new computer clones GitHub's copy of the branch and the lane starts there.
    const target = copyBranchClone(origin);
    const outcome = await restoreLaneBackupIfNeeded({ api: server.api, instanceId: "box2", machineKey: "key-new", laneId: LANE, worktreePath: target, projectRoot: target, logger });

    expect(outcome).toBe("applied");
    const expected = Object.fromEntries(Object.entries(treeOf(source)).filter(([file]) => file !== "secret.env" && !/^\.(?:ade|daex)\b/.test(file)));
    expect(treeOf(target)).toEqual(expected);
    expect(git(target, "log", "--format=%s", "-3")).toBe(git(source, "log", "--format=%s", "-3"));
    expect(git(target, "rev-parse", "HEAD")).toBe(git(source, "rev-parse", "HEAD"));
    expect(git(origin, "for-each-ref")).toBe(originBefore);
    // The restored backup is marked, and once the new computer's lane is on GitHub, its backups go.
    expect(server.rows.get(`key-old/${LANE}`)!.restoredByMachineKey).toBe("key-new");
    git(target, "add", "-A");
    git(target, "commit", "-q", "-m", "done");
    git(target, "push", "-q", "origin", BRANCH);
    const clean = await runLaneBackups({ api: server.api, instanceId: "box2", machineKey: "key-new", logger, lanes: backupLanes(target), mayGoOn: () => true });
    expect(clean).toMatchObject({ state: "current", clean: 1 });
    // The file git ignores is on no branch: its copy stays until a computer has put it back.
    expect([...server.rows.keys()]).toEqual([`key-old/${ignoredCopyId(LANE)}`]);
  }, TEST_TIMEOUT_MS);

  it.skipIf(!symlinksSupported).each<[string, (target: string) => void]>([
    ["uncommitted work of its own", (target) => write(target, "mine.txt", "newer\n")],
    ["a commit past the backup's base that the backup lacks", (target) => {
      write(target, "other.txt", "other\n");
      git(target, "add", "-A");
      git(target, "commit", "-q", "-m", "elsewhere");
    }],
  ])("a lane with %s is left as it is, and the backup stays", async (_label, change) => {
    const { origin, source } = seedOrigin();
    makeUnpushedWork(source);
    const server = fakeServer();
    await save(server, source);
    const target = copyBranchClone(origin);
    change(target);
    const before = treeOf(target);
    const head = git(target, "rev-parse", "HEAD");
    const report = vi.fn().mockRejectedValue(new Error("offline"));
    server.api.reportCloudRestore = report;

    const outcome = await restoreLaneBackupIfNeeded({ api: server.api, instanceId: "box2", machineKey: "key-new", laneId: LANE, worktreePath: target, projectRoot: target, logger });

    expect(["kept_newer_local_work", "kept_branch_differs"]).toContain(outcome);
    expect(report).toHaveBeenCalledWith("box2", outcome);
    expect([treeOf(target), git(target, "rev-parse", "HEAD")]).toEqual([before, head]);
    expect(server.rows.get(`key-old/${LANE}`)!.restoredByMachineKey).toBeNull();
  }, TEST_TIMEOUT_MS);

  it.skipIf(!symlinksSupported)("a lane at the backup's commit: one that holds the work is left alone and marked restored; one with other uncommitted work keeps it", async () => {
    const { source } = seedOrigin();
    makeUnpushedWork(source);
    const server = fakeServer();
    await save(server, source);
    const restore = () => restoreLaneBackupIfNeeded({ api: server.api, instanceId: "box2", machineKey: "key-new", laneId: LANE, worktreePath: source, projectRoot: source, logger });

    expect(await restore()).toBe("already_here");
    expect(server.rows.get(`key-old/${LANE}`)!.restoredByMachineKey).toBe("key-new");

    write(source, "feature.ts", "export const a = 3; // newer than the backup\n");
    const before = treeOf(source);
    expect(await restore()).toBe("kept_newer_local_work");
    expect(treeOf(source)).toEqual(before);
  }, TEST_TIMEOUT_MS);

  it.skipIf(!symlinksSupported)("a branch never pushed is made on the new computer from the backup, without a push, and its work is put back", async () => {
    const { origin, source } = seedOrigin();
    git(source, "checkout", "-q", "-b", "ade/never-pushed", "main");
    makeUnpushedWork(source);
    const originBefore = git(origin, "for-each-ref");
    const server = fakeServer();
    await save(server, source);
    const project = path.join(root, "project");
    git(root, "clone", "-q", origin, project);

    // A fork saved the same secondary lane later. Neither preparation nor restore may take its copy.
    const fork = copyBranchClone(origin, "fork");
    git(fork, "checkout", "-q", "-b", "ade/never-pushed", "main");
    write(fork, "edit.txt", "fork only");
    git(fork, "commit", "-qam", "live");
    // Two retired machines share that Git base. One has the same branch in a different
    // project, the other saved this lane on a different branch after its unpublished edits.
    await save(server, fork, "key-other-project", "github.com/acme/other");
    git(fork, "branch", "-m", "ade/other");
    await save(server, fork, "key-other-branch");
    git(fork, "branch", "-m", "ade/never-pushed");
    await save(server, fork, "key-live");
    server.api.listComputers = async () => [{ id: "fork", metadata: { ade_machine_key: "KEY-LIVE", ade_lane_id: "other" } }] as never;

    // The desktop's restart names `origin/<branch>`; the server's continue names the branch.
    const made = await prepareLaneBranchFromBackup({ api: server.api, machineKey: "key-new", laneId: LANE, branchRef: "origin/ade/never-pushed", projectRoot: project, logger });

    expect(made).toEqual({ created: true, branch: "ade/never-pushed" });
    expect(git(project, "rev-parse", "refs/heads/ade/never-pushed")).toBe(git(source, "rev-parse", "HEAD"));
    // A retry of a launch that failed after this finds the branch here: still the backup's, so still not published.
    expect(await prepareLaneBranchFromBackup({ api: server.api, machineKey: "key-new", laneId: LANE, branchRef: "origin/ade/never-pushed", projectRoot: project, logger })).toEqual(made);
    git(project, "checkout", "-q", "ade/never-pushed");
    expect(await restoreLaneBackupIfNeeded({ api: server.api, instanceId: "box2", machineKey: "key-new", laneId: LANE, worktreePath: project, projectRoot: project, logger })).toBe("applied");
    const expected = treeOf(source);
    delete expected["secret.env"];
    expect(treeOf(project)).toEqual(expected);
    for (const key of ["key-other-project", "key-other-branch", "key-live"]) {
      expect(server.rows.get(`${key}/${LANE}`)!.restoredByMachineKey).toBeNull();
    }
    expect(server.rows.get(`key-old/${LANE}`)!.restoredByMachineKey).toBe("key-new");
    expect(git(origin, "for-each-ref")).toBe(originBefore);
  }, TEST_TIMEOUT_MS);

  it("a local move retains unverified copies even when the lane, branch and Git base match", async () => {
    const { origin, source } = seedOrigin();
    const server = fakeServer();
    write(source, "edit.txt", "only in the backup");
    await save(server, source);
    const backup = server.rows.get(`key-old/${LANE}`)!;
    const target = copyBranchClone(origin);
    const offline = copyBranchClone(origin, "offline");
    git(offline, "remote", "remove", "origin");
    const restore = (worktreePath: string, projectRoot = worktreePath) => restoreLaneBackupIfNeeded({
      api: server.api, instanceId: null, machineKey: "local", laneId: LANE, worktreePath, projectRoot, logger,
    });
    expect(await restore(offline)).toBe("kept_branch_differs");
    expect(await restore(offline, target)).toBe("kept_branch_differs");
    backup.projectKey = null;
    expect(await restore(offline)).toBe("kept_branch_differs");
    expect(await restore(target)).toBe("kept_branch_differs");
    expect([git(offline, "status", "--porcelain"), git(target, "status", "--porcelain")]).toEqual(["", ""]);
    expect(server.rows.size).toBe(1);
    backup.projectKey = projectKeyOf(source);
    expect(await restore(target)).toBe("applied");
    expect(fs.readFileSync(path.join(target, "edit.txt"), "utf8")).toBe("only in the backup");
  }, TEST_TIMEOUT_MS);

  it("a local move keeps unmatched retired work on apply and on retry, even with a tag named after the branch", async () => {
    const { origin, source } = seedOrigin();
    const server = fakeServer();
    git(source, "tag", BRANCH);
    write(source, "edit.txt", "on pricing");
    await save(server, source);
    const other = copyBranchClone(origin, "other");
    git(other, "switch", "-q", "-c", "other");
    write(other, "edit.txt", "on the other branch");
    await save(server, other, "key-other");
    const newer = server.rows.get(`key-other/${LANE}`)!;
    expect(newer.branchRef).toBe("other");
    const target = copyBranchClone(origin);
    git(target, "tag", BRANCH);
    const check = async (dir: string, keepBackups: boolean) => {
      const result = await moveHere(server, dir);
      expect(result).toMatchObject({ localLaneId: LANE, keepBackups, notBack: null });
      expect(result.verifiedGit).toEqual(keepBackups ? undefined : {
        machineKey: "key-old", fingerprint: server.rows.get(`key-old/${LANE}`)!.fingerprint,
      });
      expect(fs.readFileSync(path.join(dir, "edit.txt"), "utf8")).toBe("on pricing");
    };
    await check(target, true);
    await check(target, true);
    // Each mismatch alone keeps the whole set. The same row on a live fork is outside this move.
    newer.branchRef = BRANCH;
    newer.projectKey = "github.com/acme/other";
    await check(target, true);
    newer.projectKey = null;
    await check(target, true);
    server.api.listComputers = async () => [{ id: "fork", metadata: { ade_machine_key: "key-other" } }] as never;
    await check(target, false);
    server.api.listComputers = async () => [];
    server.rows.delete(`key-other/${LANE}`);
    const normal = copyBranchClone(origin, "normal");
    await check(normal, false);
    await check(normal, false);
  }, TEST_TIMEOUT_MS);

  it("a move keeps a snapshot when Git normalizes the restored file to a different tree", async () => {
    const { origin, source } = seedOrigin();
    const server = fakeServer();
    write(source, "edit.txt", "changed\r\n");
    await save(server, source);
    const target = copyBranchClone(origin);
    fs.writeFileSync(path.join(target, ".git/info/attributes"), "edit.txt text eol=lf\n");
    const restored = await moveHere(server, target);
    expect(restored).toMatchObject({ keepBackups: true, notBack: null });
    expect(restored.verifiedGit).toBeUndefined();
    expect(fs.readFileSync(path.join(target, "edit.txt"), "utf8").trim()).toBe("changed");

    // The same mismatch on a new Cloud computer cannot be announced as a successful restore.
    const cloud = copyBranchClone(origin, "cloud");
    fs.writeFileSync(path.join(cloud, ".git/info/attributes"), "edit.txt text eol=lf\n");
    const report = vi.fn().mockResolvedValue({ ok: true });
    server.api.reportCloudRestore = report;
    const outcome = await restoreLaneBackupIfNeeded({
      api: server.api, instanceId: "box2", machineKey: "key-new", laneId: LANE, worktreePath: cloud, projectRoot: cloud, logger,
    });
    expect(outcome).toBe("failed");
    expect(report).toHaveBeenCalledWith("box2", "tree_mismatch");
    expect(server.rows.get(`key-old/${LANE}`)!.restoredByMachineKey).toBeNull();
  }, TEST_TIMEOUT_MS);

  it("a lane branch on neither GitHub nor a backup starts again at the default branch, without a push, and says so", async () => {
    const { origin } = seedOrigin();
    const originBefore = git(origin, "for-each-ref");
    const server = fakeServer();
    const project = path.join(root, "project");
    git(root, "clone", "-q", origin, project);

    const made = await prepareLaneBranchFromBackup({ api: server.api, machineKey: "key-new", laneId: LANE, branchRef: "ade/never-on-github", projectRoot: project, logger });

    expect(made).toEqual({ created: true, branch: "ade/never-on-github", note: "ade/never-on-github wasn't on GitHub, so DAEX started it again from main." });
    expect(git(project, "rev-parse", "refs/heads/ade/never-on-github")).toBe(git(project, "rev-parse", "refs/remotes/origin/main"));
    // A retry finds the branch it made: still not published.
    expect(await prepareLaneBranchFromBackup({ api: server.api, machineKey: "key-new", laneId: LANE, branchRef: "ade/never-on-github", projectRoot: project, logger })).toEqual(made);
    expect(git(origin, "for-each-ref")).toBe(originBefore);
  }, TEST_TIMEOUT_MS);

  it("an empty lane of a project with nothing online starts empty again, but not when the remote gives no answer", async () => {
    const server = fakeServer();
    const origin = path.join(root, "empty.git");
    git(root, "init", "-q", "--bare", "-b", "main", origin);
    const project = path.join(root, "project");
    git(root, "clone", "-q", origin, project);
    const args = { api: server.api, machineKey: "key-new", laneId: LANE, branchRef: "ade/empty-lane", projectRoot: project, logger };

    fs.renameSync(origin, `${origin}.gone`);
    expect(await prepareLaneBranchFromBackup(args)).toEqual({ created: false });
    fs.renameSync(`${origin}.gone`, origin);
    expect(await prepareLaneBranchFromBackup(args)).toEqual({ created: true, branch: "ade/empty-lane" });
    expect(git(project, "rev-parse", "refs/heads/ade/empty-lane")).toBe(FIRST_COMMIT.oid);
    expect(git(origin, "for-each-ref")).toBe("");
  }, TEST_TIMEOUT_MS);

  it("a branch GitHub deleted after its push (a squash merge) is saved again with its pushed commits, and a new computer gets them all back", async () => {
    const { origin, source } = seedOrigin();
    write(source, "pushed.ts", "export const pushed = 1;\n");
    git(source, "add", "-A");
    git(source, "commit", "-q", "-m", "pushed");
    git(source, "push", "-q", "origin", BRANCH);
    write(source, "local.ts", "export const local = 1;\n");
    git(source, "add", "-A");
    git(source, "commit", "-q", "-m", "local only");
    const server = fakeServer();
    expect(await save(server, source)).toMatchObject({ state: "current", saved: 1 });

    // GitHub deletes the branch; this clone's `origin/` ref for it stays.
    git(origin, "branch", "-D", BRANCH);
    expect(await save(server, source)).toMatchObject({ state: "current", saved: 1, unchanged: 0 });

    const target = path.join(root, "target");
    git(root, "clone", "-q", origin, target);
    git(target, "checkout", "-q", "-b", BRANCH);
    const outcome = await restoreLaneBackupIfNeeded({ api: server.api, instanceId: "box2", machineKey: "key-new", laneId: LANE, worktreePath: target, projectRoot: target, logger });

    expect(outcome).toBe("applied");
    expect(git(target, "log", "--format=%s", "-3")).toBe("local only\npushed\nbase");
    expect(treeOf(target)).toEqual(treeOf(source));
  }, TEST_TIMEOUT_MS);

  it.each(["detached", "other branch", "pushed branch"])("a clean ancestor on %s returns with the recorded branch", async (checkout) => {
    const { origin, source } = seedOrigin();
    const server = fakeServer();
    if (checkout !== "pushed branch") {
      write(source, "edit.txt", "first\n");
      git(source, "commit", "-qam", "first");
    }
    const first = git(source, "rev-parse", "HEAD");
    write(source, "edit.txt", "second\n");
    git(source, "commit", "-qam", "second");
    const second = git(source, "rev-parse", "HEAD");
    git(source, "switch", "-q", ...(checkout === "detached" ? ["--detach"] : ["-c", "other"]), first);
    const before = git(source, "status", "--porcelain", "--branch");
    expect(await save(server, source)).toMatchObject({ state: "current", saved: 1 });
    expect(await save(server, source)).toMatchObject({ state: "current", unchanged: 1 });
    expect(git(source, "status", "--porcelain", "--branch")).toBe(before);
    expect(git(source, "rev-parse", "HEAD")).toBe(first);
    const target = copyBranchClone(origin);
    expect(await restoreLaneBackupIfNeeded({ api: server.api, instanceId: "box2", machineKey: "key-new", laneId: LANE, worktreePath: target, projectRoot: target, logger })).toBe("applied");
    expect(git(target, "rev-parse", "HEAD", "HEAD^")).toBe([second, first].join("\n"));
    expect(fs.readFileSync(path.join(target, "edit.txt"), "utf8")).toBe("second\n");

    fs.appendFileSync(path.join(source, ".git/info/exclude"), "\nlocal-only\n");
    const key = `key-old/${ignoredCopyId(LANE)}`;
    write(source, "local-only", "other");
    expect(await save(server, source)).toMatchObject({ state: "failed", ignoredFilesLeft: true });
    expect(server.rows.has(key)).toBe(false);
    if (checkout === "pushed branch") {
      git(source, "switch", "-q", BRANCH);
      const racing = fakeServer();
      const commit = racing.api.commitLaneBackup;
      racing.api.commitLaneBackup = (...args) => {
        git(source, "switch", "-q", "other");
        return commit(...args);
      };
      expect(await save(racing, source)).toMatchObject({ state: "failed", ignoredFilesLeft: true });
      expect(racing.rows.has(key)).toBe(false);
    }
    git(source, "switch", "-q", BRANCH);
    write(source, "local-only", "recorded");
    expect(await save(server, source)).toMatchObject({ state: "current" });
    const previous = server.rows.get(key);
    expect(previous?.ignoredOf?.branchRef).toBe(BRANCH);
    git(source, "switch", "-q", ...(checkout === "detached" ? ["--detach", first] : ["other"]));
    write(source, "local-only", "different");
    expect(await save(server, source)).toMatchObject({ state: "failed", ignoredFilesLeft: true });
    expect(server.rows.get(key)).toBe(previous);
    fs.unlinkSync(path.join(source, "local-only"));
    expect(await save(server, source)).toMatchObject({ state: "failed", ignoredFilesLeft: true });
    expect(server.rows.get(key)).toBe(previous);
    git(source, "switch", "-q", BRANCH);
    expect(await save(server, source)).toMatchObject({ state: "current" });
    expect(server.rows.has(key)).toBe(false);
  }, TEST_TIMEOUT_MS);

  it("keeps ignored files when the work read fails on the right branch", async () => {
    const { source } = seedOrigin();
    const server = fakeServer();
    fs.appendFileSync(path.join(source, ".git/info/exclude"), "\nlocal-only\n");
    write(source, "local-only", "saved");
    await save(server, source);
    const previous = server.rows.get(`key-old/${ignoredCopyId(LANE)}`)!;
    git(source, "update-ref", "-d", `refs/heads/${BRANCH}`);
    write(source, "local-only", "changed");
    expect(await save(server, source)).toMatchObject({ state: "failed", failed: 2, ignoredFilesLeft: true });
    expect(server.reports.at(-1)!.lanes.map(row => row.failurePhase)).toEqual(["read", "read"]);
    expect(previous?.ignoredOf?.branchRef).toBe(BRANCH);
    fs.unlinkSync(path.join(source, "local-only"));
    expect(await save(server, source)).toMatchObject({ state: "failed", ignoredFilesLeft: true });
    expect(server.rows.get(`key-old/${ignoredCopyId(LANE)}`)).toBe(previous);
  }, TEST_TIMEOUT_MS);

  it("a stopped save distinguishes unread projects and missing folders from interrupted lanes", async () => {
    const server = fakeServer();
    const { source } = seedOrigin();
    const round = async (complete: boolean, missing: string[] = []) => {
      await runLaneBackups({
        api: server.api, instanceId: "box", machineKey: "key-old", logger, mayGoOn: () => false,
        lanes: async () => ({ ...await backupLanes(source)(), complete, missing }),
      });
      return server.reports.at(-1)!;
    };
    const stopped = await round(true);
    expect(stopped).toMatchObject({ complete: false, interrupted: true, ignoredSaved: false });
    expect(stopped.lanes.map((lane) => lane.failurePhase)).toEqual(["interrupted", "interrupted"]);
    expect((await round(true, ["missing"])).lanes.at(-1)).toMatchObject({ state: "failed", failurePhase: "missing_folder" });
    expect(await round(false)).not.toHaveProperty("interrupted");
    const overflow = await round(true, Array.from({ length: CLOUD_BACKUP_MAX_REPORT_LANES }, (_, i) => String(i)));
    expect(overflow).not.toHaveProperty("interrupted");
    expect(overflow.lanes).toHaveLength(CLOUD_BACKUP_MAX_REPORT_LANES);

    // The first lane starts, but its staged version is stopped before it can run.
    write(source, "edit.txt", "staged only\n");
    git(source, "add", "edit.txt");
    write(source, "edit.txt", "v1\n");
    let calls = 0;
    await runLaneBackups({
      api: server.api, instanceId: "box", machineKey: "key-old", logger, mayGoOn: () => ++calls === 1,
      lanes: backupLanes(source),
    });
    expect(server.reports.at(-1)).toMatchObject({ complete: false, interrupted: true });
    expect(server.reports.at(-1)!.lanes.map((lane) => lane.failurePhase)).toEqual(["interrupted", "interrupted", "interrupted"]);
  }, TEST_TIMEOUT_MS);

  // Work the lane's files don't hold, or a GitHub nobody could check: the lane is not saved and its backup stays.
  it.each<[string, (source: string, origin: string) => void, string, string]>([
    ["a change inside a submodule", (source) => {
      const sub = path.join(root, "sub.git");
      git(root, "init", "--bare", "-q", "-b", "main", sub);
      const subSource = path.join(root, "sub-source");
      git(root, "clone", "-q", sub, subSource);
      write(subSource, "lib.ts", "export const lib = 1;\n");
      git(subSource, "add", "-A");
      git(subSource, "commit", "-q", "-m", "lib");
      git(subSource, "push", "-q", "origin", "HEAD:main");
      git(source, "-c", "protocol.file.allow=always", "submodule", "add", "-q", sub, "sub");
      git(source, "commit", "-q", "-m", "add sub");
      git(source, "push", "-q", "origin", BRANCH);
      write(path.join(source, "sub"), "lib.ts", "export const lib = 2;\n");
    }, "inside a submodule", "read"],
    ["commits on a branch the folder left, in a default branch GitHub no longer has", (source, origin) => {
      const branch = git(source, "rev-parse", BRANCH);
      git(source, "checkout", "-q", "main");
      git(origin, "branch", "-D", BRANCH);
      git(source, "update-ref", "refs/remotes/origin/main", branch);
      git(source, "symbolic-ref", "refs/remotes/origin/HEAD", "refs/remotes/origin/main");
      write(source, "main.ts", "export const main = 1;\n");
    }, "both have work", "branch_diverged"],
    ["a branch git can't read, which the folder left", (source) => {
      git(source, "checkout", "-q", "main");
      write(source, "main.ts", "export const main = 1;\n");
      write(source, `.git/refs/heads/${BRANCH}`, "damaged\n");
    }, "couldn't read", "read"],
    ["Repository out of reach", (source) => {
      git(source, "remote", "set-url", "origin", path.join(root, "gone.git"));
    }, "couldn't reach the repository", "read"],
  ])("%s: the report isn't current and the saved commits stay stored", async (_label, change, reason, failurePhase) => {
    const { source, origin } = seedOrigin();
    write(source, "local.ts", "export const local = 1;\n");
    git(source, "add", "-A");
    git(source, "commit", "-q", "-m", "local only");
    const local = git(source, "rev-parse", "HEAD");
    const server = fakeServer();
    expect(await save(server, source)).toMatchObject({ state: "current", saved: 1 });
    // Its commit reaches GitHub: on its own, the lane is clean now and its backup would go.
    git(source, "push", "-q", "origin", BRANCH);
    change(source, origin);

    expect(await save(server, source)).toMatchObject({ state: "failed", failed: 1 });
    expect(server.reports.at(-1)!.lanes).toEqual([expect.objectContaining({ laneId: LANE, state: "failed", failurePhase, reason: expect.stringContaining(reason) })]);
    expect([[...server.rows.values()].some((row) => row.headSha === local), server.deleted]).toEqual([true, []]);
  }, TEST_TIMEOUT_MS);

  it.skipIf(!symlinksSupported)("a lane whose folder is gone is saved from its branch, and the backup it has stays while the branch has nothing newer", async () => {
    const { origin, source } = seedOrigin();
    makeUnpushedWork(source);
    const withFiles = fakeServer();
    expect(await save(withFiles, source)).toMatchObject({ state: "current", saved: 1 });
    git(source, "checkout", "-q", "-f", "main");
    const goneFolder = path.join(root, "reclaimed");
    let lanes = [{ id: LANE, name: "lane", worktreePath: goneFolder, branchRef: BRANCH }];
    let open = true;
    const runtime = { projectRoot: source, laneService: { list: async () => lanes } };
    const lister = createBackupLaneLister({
      cachePath: path.join(root, "lanes.json"),
      projects: () => [{ projectId: "p1", rootPath: source, booted: async () => (open ? runtime : null), open: async () => runtime }],
      projectKey: projectKeyOf,
      logger,
    });
    const round = (server: ReturnType<typeof fakeServer>) => runLaneBackups({ api: server.api, instanceId: "box", machineKey: "key-old", logger, lanes: lister, mayGoOn: () => true, retryPauseMs: 0 });

    const server = fakeServer();
    expect(await round(server)).toMatchObject({ state: "current", saved: 1 });
    const [row] = [...server.rows.values()];
    expect(row).toMatchObject({ headSha: git(source, "rev-parse", BRANCH), snapshotSha: null, branchRef: BRANCH });
    // A saved copy with files that were never committed is not replaced by the branch's newer commits alone.
    git(source, "checkout", "-q", "-f", BRANCH);
    git(source, "commit", "-q", "--allow-empty", "-m", "newer");
    git(source, "checkout", "-q", "-f", "main");
    const kept = [...withFiles.rows.values()];
    expect(kept[0]!.snapshotSha).not.toBeNull();
    expect(await round(withFiles)).toMatchObject({ state: "failed", failed: 1 });
    expect([...withFiles.rows.values()]).toEqual(kept);
    // Its branch is deleted too: nothing of the lane is left here but the backup, which stays.
    git(source, "branch", "-q", "-D", BRANCH);
    expect(await round(server)).toMatchObject({ state: "current", unchanged: 1 });
    expect(server.rows.size).toBe(1);

    // Archive & Reclaim with uncommitted files on a pushed branch: git keeps them aside, and nothing else has them.
    git(source, "worktree", "add", "-q", goneFolder, BRANCH);
    write(goneFolder, "edit.txt", "never committed\n");
    write(goneFolder, "notes/draft.md", "untracked\n");
    // Keys are never copied, wherever they lie.
    write(goneFolder, ".ade/secrets/key.bin", "secret\n");
    const freed = await saveDeletedLaneSnapshot({ projectRoot: source, laneId: LANE, laneName: "lane", branchName: BRANCH, worktreePath: goneFolder, branchGoes: false, kind: "freed" });
    git(source, "worktree", "remove", "--force", goneFolder);
    const reclaimed = fakeServer();
    expect(await round(reclaimed)).toMatchObject({ state: "current", saved: 1, clean: 0 });
    const target = copyBranchClone(origin);
    expect(await restoreLaneBackupIfNeeded({ api: reclaimed.api, instanceId: "box2", machineKey: "key-new", laneId: LANE, worktreePath: target, projectRoot: target, logger })).toBe("applied");
    expect(git(target, "status", "--porcelain")).toBe("M edit.txt\n?? notes/");
    // The branch went on without them: one backup can't carry both, so the lane is not saved.
    git(source, "checkout", "-q", BRANCH);
    git(source, "commit", "-q", "--allow-empty", "-m", "went on");
    git(source, "push", "-q", "origin", BRANCH);
    git(source, "checkout", "-q", "main");
    expect(await round(fakeServer())).toMatchObject({ state: "failed", failed: 1 });
    await removeDeletedLaneSnapshot(source, freed!.id);

    // The next brain has not opened the project, and its lanes changed after the last save.
    open = false;
    lanes = [{ id: "lane-new", name: "new", worktreePath: path.join(root, "beside"), branchRef: BRANCH }];
    git(source, "worktree", "add", "-q", path.join(root, "beside"), BRANCH);
    // Its folder is on a commit GitHub has; its own branch holds one that was never pushed.
    git(path.join(root, "beside"), "commit", "-q", "--allow-empty", "-m", "never pushed");
    git(path.join(root, "beside"), "checkout", "-q", "--detach", `origin/${BRANCH}`);
    const beside = fakeServer();
    expect(await round(beside)).toMatchObject({ state: "current", saved: 1 });
    expect([...beside.rows.values()]).toEqual([expect.objectContaining({ laneId: "lane-new", headSha: git(source, "rev-parse", BRANCH), branchRef: BRANCH })]);
    // Work in both places is more than one backup carries.
    write(path.join(root, "beside"), "edit.txt", "only in the folder\n");
    expect(await round(beside)).toMatchObject({ state: "failed", failed: 1 });
  }, TEST_TIMEOUT_MS);

  it("a branch the folder left stays saved while only this computer has its commits, also when its own save fails, and a round with no change writes nothing", async () => {
    const { origin, source } = seedOrigin();
    git(source, "switch", "-q", "main");
    let own = "main";
    const server = fakeServer();
    const writes: string[] = [];
    let failBranch = false;
    const api = new Proxy(server.api as object, {
      get: (target, name) => {
        const call = Reflect.get(target, name) as (...args: unknown[]) => Promise<unknown>;
        return async (...args: unknown[]) => {
          if (/^(start|put|commit|delete)/.test(String(name))) writes.push(String(name));
          if (failBranch && name === "startLaneBackup" && String(args[1]).startsWith("branch:")) throw new Error("no answer");
          return await call(...args);
        };
      },
    }) as CloudApiClient;
    const round = () => {
      writes.length = 0;
      return runLaneBackups({
        api, instanceId: "box", machineKey: "key-old", logger, mayGoOn: () => true, retryPauseMs: 0,
        lanes: async () => ({
          complete: true,
          lanes: [{ laneId: LANE, laneName: "main", worktreePath: source, branch: own, isProjectFolder: true, projectKey: null }],
          projects: [{ rootPath: source, projectKey: null, laneRefs: [own] }],
        }),
      });
    };
    const storedHeads = () => [...server.rows.values()].map((row) => row.headSha);
    // The main folder's lane follows its checkout.
    git(source, "switch", "-q", "-c", "x");
    own = "x";
    write(source, "x.ts", "export const x = 1;\n");
    git(source, "add", "-A");
    git(source, "commit", "-q", "-m", "on x");
    const x = git(source, "rev-parse", "x");
    expect(await round()).toMatchObject({ state: "current", saved: 1 });

    git(source, "switch", "-q", "main");
    own = "main";
    failBranch = true;
    expect(await round()).toMatchObject({ state: "failed", failed: 1 });
    expect(storedHeads()).toEqual([x]);
    // Nor does the lane's own next save replace it.
    write(source, "edit.txt", "on main\n");
    expect(await round()).toMatchObject({ state: "failed", saved: 0 });
    expect(storedHeads()).toEqual([x]);

    failBranch = false;
    expect(await round()).toMatchObject({ state: "current", saved: 2 });
    expect(storedHeads()).toContain(x);
    expect(await round()).toMatchObject({ state: "current", unchanged: 2 });
    expect(writes).toEqual([]);
    // Deleted, and a new branch on its first commit can't be saved: the stored copy is all that has that commit elsewhere.
    git(source, "branch", "-f", "x", git(source, "commit-tree", "x^{tree}", "-p", "x", "-m", "second on x"));
    await round();
    const second = git(source, "rev-parse", "x");
    git(source, "branch", "-m", "x", "gone");
    git(source, "branch", "new", x);
    git(source, "update-ref", "-d", "refs/heads/gone");
    failBranch = true;
    await round();
    expect(storedHeads()).toContain(second);
    failBranch = false;
    git(source, "branch", "-m", "new", "x");
    // On GitHub: its copy goes.
    git(source, "push", "-q", origin, "x");
    expect(await round()).toMatchObject({ state: "current", failed: 0 });
    expect(storedHeads()).toEqual([git(source, "rev-parse", "main")]);
  }, TEST_TIMEOUT_MS);

  it.each([["no lane names", "main"], ["a lane names", "fix\u00a0"]])("branches with names that look alike are each stored and come back: one that %s ends in a no-break space, two are not UTF-8", async (_label, own) => {
    const { origin, source } = seedOrigin();
    git(source, "switch", "-q", "main");
    const [plain, wide, acute, grave] = ["plain", "wide", "acute", "grave"].map((message) => git(source, "commit-tree", "main^{tree}", "-p", "main", "-m", message));
    git(source, "branch", "fix", plain!);
    git(source, "branch", "fix\u00a0", wide!);
    // By hand: macOS and Windows have no file with such a name, and git takes it from here.
    fs.appendFileSync(path.join(source, ".git", "packed-refs"), Buffer.from(`${acute} refs/heads/caf\xe9\n${grave} refs/heads/caf\xe8\n`, "latin1"));
    git(source, "switch", "-q", own);
    const server = fakeServer();
    const round = () => runLaneBackups({
      api: server.api, instanceId: "box", machineKey: "key-old", logger, mayGoOn: () => true, retryPauseMs: 0,
      lanes: async () => ({
        complete: true,
        lanes: [{ laneId: LANE, laneName: "own", worktreePath: source, branch: own, isProjectFolder: true, projectKey: "github.com/acme/web" }],
        projects: [{ rootPath: source, projectKey: "github.com/acme/web", laneRefs: [own] }],
      }),
    });
    const heads = () => [...server.rows.values()].map((row) => row.headSha).sort();

    expect(await round()).toMatchObject({ state: "current", saved: 4 });
    expect(heads()).toEqual([plain, wide, acute, grave].sort());
    expect(await round()).toMatchObject({ state: "current", unchanged: 4 });
    expect(heads()).toEqual([plain, wide, acute, grave].sort());

    if (own !== "main") return;
    const target = copyBranchClone(origin);
    git(target, "remote", "set-url", "origin", "https://github.com/acme/web.git");
    await restoreUnownedBranches({ api: server.api, instanceId: "box2", machineKey: "key-new", laneId: LANE, formerMachineKey: "key-old", worktreePath: target, projectRoot: target, logger });
    const back = git(target, "for-each-ref", "--format=%(objectname)", "refs/heads").split("\n");
    expect(back).toEqual(expect.arrayContaining([plain, wide, acute, grave]));
    expect(git(target, "rev-parse", "refs/heads/fix\u00a0")).toBe(wide);

    // That computer goes too, before it saved the branches itself: the next one still gets them.
    const next = copyBranchClone(origin, "next");
    git(next, "remote", "set-url", "origin", "https://github.com/acme/web.git");
    await restoreUnownedBranches({ api: server.api, instanceId: "box3", machineKey: "key-newer", laneId: LANE, formerMachineKey: "key-new", worktreePath: next, projectRoot: next, logger });
    expect(git(next, "for-each-ref", "--format=%(objectname)", "refs/heads").split("\n")).toEqual(expect.arrayContaining([plain, wide, acute, grave]));
  }, TEST_TIMEOUT_MS);

  it("stashes are stored and come back as stashes, in order; one taken out of the list stays out, and one that can't be stored doesn't stop the round", async () => {
    const { origin, source } = seedOrigin();
    git(source, "switch", "-q", "main");
    const stash = (dir: string, words: string, text: string) => {
      write(dir, "README.md", `${text} staged\n`);
      git(dir, "add", "README.md");
      write(dir, "README.md", `${text} edited\n`);
      write(dir, `${text}.txt`, `${text} untracked\n`);
      git(dir, "stash", "push", "-q", "-u", "-m", words);
    };
    const list = (dir: string) => git(dir, "stash", "list", "--format=%H %gs").split("\n").filter(Boolean);
    const roundOf = (dir: string, machineKey: string) => runLaneBackups({
      api: server.api, instanceId: machineKey, machineKey, logger, mayGoOn: () => true, retryPauseMs: 0,
      lanes: async () => ({
        complete: true,
        lanes: [{ laneId: LANE, laneName: "own", worktreePath: dir, branch: "main", isProjectFolder: true, projectKey: "github.com/acme/web" }],
        projects: [{ rootPath: dir, projectKey: "github.com/acme/web", laneRefs: ["main"] }],
      }),
    });
    const server = fakeServer();
    stash(source, "older idea", "one");
    stash(source, "newer idea", "two");
    // Git LFS keeps the file itself outside the commit, so a copy would lack it.
    write(source, ".gitattributes", "*.bin filter=lfs\n");
    write(source, "big.bin", "version https://git-lfs.github.com/spec/v1\n");
    git(source, "add", ".gitattributes");
    git(source, "-c", "filter.lfs.clean=cat", "stash", "push", "-q", "-u", "-m", "can't be stored");
    // The same with the rule only in the staged version.
    write(source, ".gitattributes", "*.bin filter=lfs\n");
    write(source, "big.bin", "version https://git-lfs.github.com/spec/v1\n");
    git(source, "-c", "filter.lfs.clean=cat", "add", "-A");
    write(source, ".gitattributes", "# none\n");
    write(source, "big.bin", "a plain file\n");
    git(source, "stash", "push", "-q", "-m", "can't be stored either");

    // One that can't be read for a moment is not stored yet, so the computer stays until it is.
    const staged = git(source, "rev-parse", "stash@{2}^2");
    const object = path.join(source, ".git/objects", staged.slice(0, 2), staged.slice(2));
    fs.renameSync(object, `${object}.away`);
    expect(await roundOf(source, "key-old")).toMatchObject({ state: "failed", saved: 1, failed: 1 });
    fs.renameSync(`${object}.away`, object);
    // The same for a full account, which can get space again.
    const { startLaneBackup } = server.api;
    server.api.startLaneBackup = async () => { throw new CloudApiError("The account is full.", "backup_account_full", 413); };
    expect(await roundOf(source, "key-old")).toMatchObject({ state: "failed", unchanged: 1, failed: 1 });
    server.api.startLaneBackup = startLaneBackup;
    expect(await roundOf(source, "key-old")).toMatchObject({ state: "current", saved: 1, unchanged: 1, failed: 0 });
    // The patch starts at the commit it was made on, not at an empty project.
    expect([...server.rows.values()].map((row) => row.baseSha)).toEqual([git(source, "rev-parse", "main"), git(source, "rev-parse", "main")]);
    expect(await roundOf(source, "key-old")).toMatchObject({ state: "current", unchanged: 2 });

    const target = copyBranchClone(origin);
    git(target, "switch", "-q", "main");
    git(target, "remote", "set-url", "origin", "https://github.com/acme/web.git");
    // The lane had no chat and nothing else saved: only this computer's record names the old one, which counts once that is gone.
    const computers = [{ id: "key-new", metadata: { ade_lane_id: LANE, ade_kept_lane_machine_key: "key-old" } }, { id: "old", metadata: { ade_machine_key: "key-old" } }];
    server.api.listComputers = async () => computers as never;
    const restore = () => restoreUnownedBranches({ api: server.api, instanceId: "key-new", machineKey: "key-new", laneId: LANE, worktreePath: target, projectRoot: target, logger });
    await restore();
    expect(list(target)).toEqual([]);
    computers.pop();
    await restore();
    expect(list(target)).toEqual(list(source).slice(2));
    git(target, "stash", "pop", "-q", "--index");
    expect([git(target, "show", ":README.md"), fs.readFileSync(path.join(target, "README.md"), "utf8"), fs.readFileSync(path.join(target, "two.txt"), "utf8")]).toEqual(["two staged", "two edited\n", "two untracked\n"]);
    await restore();
    expect(list(target)).toEqual(list(source).slice(3));
  }, TEST_TIMEOUT_MS);

  it("a detached lane keeps its previous ignored copy and refuses cleanup only when ignored work needs saving", async () => {
    const { source } = seedOrigin();
    const server = fakeServer();
    fs.appendFileSync(path.join(source, ".git/info/exclude"), "\n.env\n");
    write(source, ".env", "on branch");
    await save(server, source);
    const id = ignoredCopyId(LANE);
    const previous = server.rows.get(`key-old/${id}`);
    expect(previous?.ignoredOf?.branchRef).toBe(BRANCH);
    git(source, "switch", "--detach", "-q");
    write(source, ".env", "detached edit");
    expect(await save(server, source)).toMatchObject({ state: "failed", ignoredFilesLeft: true });
    expect(server.reports.at(-1)).toMatchObject({ ignoredSaved: false });
    expect(server.reports.at(-1)!.lanes).toContainEqual(expect.objectContaining({ laneId: id, state: "failed", failurePhase: "ignored" }));
    expect(server.rows.get(`key-old/${id}`)).toBe(previous);
    fs.rmSync(path.join(source, ".env"));
    expect(await save(server, source)).toMatchObject({ state: "current", ignoredFilesLeft: false });
    expect(server.rows.size).toBe(0);
  }, TEST_TIMEOUT_MS);

  it("local moves leave both copies for /moved, ignore live machines only without a former key, and skip unrelated main folders", async () => {
    const { origin, source } = seedOrigin();
    const server = fakeServer();
    const projectKey = normalizeGitRemoteIdentity(readGitOriginUrl(source))!;
    const main = copyBranchClone(origin, "main");
    const scratch = copyBranchClone(origin, "scratch");
    for (const [dir, file] of [[source, "lane.env"], [main, "shared.env"], [scratch, "scratch.env"]] as const) {
      fs.appendFileSync(path.join(dir, ".git/info/exclude"), "\n*.env\n");
      write(dir, file, file);
    }
    git(main, "switch", "--detach", "-q");
    const machineKey = "key-old";
    expect(await runLaneBackups({
      api: server.api, instanceId: "box", machineKey, logger, mayGoOn: () => true,
      lanes: async () => ({ complete: true, lanes: [
        ...(await backupLanes(source, projectKey)()).lanes,
        { laneId: "main", laneName: "main", worktreePath: main, isProjectFolder: true, projectKey },
        { laneId: "scratch", laneName: "scratch", worktreePath: scratch, isProjectFolder: true, projectKey: null },
      ] }),
    })).toMatchObject({ state: "current", ignoredFilesLeft: false });
    const target = copyBranchClone(origin);
    const restore = (formerMachineKey: string | null, laneId = LANE) => restoreUnownedBranches({
      api: server.api, instanceId: null, machineKey: "local", laneId, formerMachineKey, worktreePath: target, projectRoot: target, logger,
    });
    server.api.listComputers = async () => [{ id: "box", metadata: { ade_machine_key: "KEY-OLD" } }] as never;
    expect(await restore(null)).toEqual({ files: 0, failed: false });
    expect(await restore(machineKey)).toMatchObject({ failed: true });
    expect(fs.existsSync(path.join(target, "lane.env"))).toBe(false);
    // With no key in the live listing, either owner's instance id must stop both writes.
    const lane = server.rows.get(`${machineKey}/${ignoredCopyId(LANE)}`)!;
    const shared = server.rows.get(`${machineKey}/${mainFolderIgnoredCopyId(projectKey, main)}`)!;
    server.api.listComputers = async () => [{ id: "live", metadata: {} }] as never;
    for (const copy of [shared, lane]) {
      copy.instanceId = "live";
      expect(await restore(machineKey)).toMatchObject({ failed: true });
      for (const file of ["lane.env", "shared.env"]) expect(fs.existsSync(path.join(target, file))).toBe(false);
      copy.instanceId = "box";
    }
    server.api.listComputers = async () => [];
    expect(await restore(null, "sibling")).toMatchObject({ failed: true });
    expect(await restore(machineKey)).toEqual({ files: 0, failed: false });
    expect(fs.readFileSync(path.join(target, "lane.env"), "utf8")).toBe("lane.env");
    expect(fs.readFileSync(path.join(target, "shared.env"), "utf8")).toBe("shared.env");
    expect(fs.existsSync(path.join(target, "scratch.env"))).toBe(false);
    // A chat could fail now. The sibling can still take the main copy and the first lane can retry.
    fs.rmSync(path.join(target, "shared.env"));
    expect(await restore(machineKey, "sibling")).toEqual({ files: 0, failed: false });
    expect(fs.readFileSync(path.join(target, "shared.env"), "utf8")).toBe("shared.env");
    expect(server.rows.size).toBe(3);
  }, TEST_TIMEOUT_MS);

  it("a live fork keeps its branches and stashes even through a previous restore, until it retires", async () => {
    const { origin, source } = seedOrigin();
    const server = fakeServer();
    const project = normalizeGitRemoteIdentity(readGitOriginUrl(source))!;
    const target = copyBranchClone(origin);
    const tip = git(source, "commit-tree", "HEAD^{tree}", "-p", "HEAD", "-m", "fork");
    git(source, "branch", "fork-only", tip);
    write(source, "edit.txt", "stash");
    git(source, "stash", "push", "-q");
    expect(await runLaneBackups({
      api: server.api, instanceId: "box", machineKey: "key-live", logger, mayGoOn: () => true,
      lanes: async () => ({ ...await backupLanes(source, project)(), projects: [{ rootPath: source, projectKey: project, laneRefs: [BRANCH] }] }),
    })).toMatchObject({ state: "current", saved: 2 });
    for (const row of server.rows.values()) row.restoredByMachineKey = "key-previous";
    const restore = (formerMachineKey: string | null, instanceId: string | null = null) => restoreUnownedBranches({
      api: server.api, instanceId, machineKey: "key-new", laneId: LANE, formerMachineKey, worktreePath: target, projectRoot: target, logger,
    });
    server.api.listComputers = async () => { throw new Error("offline"); };
    expect(await restore("key-previous")).toMatchObject({ failed: true });
    server.api.listComputers = async () => [{ id: "box", metadata: { ade_machine_key: "key-live" } }] as never;
    expect(await restore("key-live")).toMatchObject({ failed: true });
    expect(await restore(null)).toMatchObject({ failed: false });
    await restore("key-previous", "box2");
    expect(git(target, "branch", "--list", "fork-only")).toBe("");
    expect(git(target, "stash", "list")).toBe("");
    expect([...server.rows.values()].map((row) => row.restoredByMachineKey)).toEqual(["key-previous", "key-previous"]);
    await save(server, target, "key-new", project);
    expect(server.rows.size).toBe(2);

    server.api.listComputers = async () => [];
    expect(await restore("key-previous")).toMatchObject({ failed: false });
    expect(git(target, "rev-parse", "fork-only")).toBe(tip);
    expect(git(target, "show", "stash:edit.txt")).toBe("stash");
    expect(server.rows.size).toBe(0);
  }, TEST_TIMEOUT_MS);

  it("an ignored copy cannot select a Git source or authorize another project's branches and stashes", async () => {
    const { origin, source } = seedOrigin();
    const server = fakeServer();
    const project = normalizeGitRemoteIdentity(readGitOriginUrl(source))!;
    const other = "github.com/acme/other";
    const target = copyBranchClone(origin);
    const tip = git(source, "commit-tree", "HEAD^{tree}", "-p", "HEAD", "-m", "private");
    git(source, "branch", "private", tip);
    write(source, "edit.txt", "stash");
    git(source, "stash", "push", "-q");
    fs.appendFileSync(path.join(source, ".git/info/exclude"), "\n.env\n");
    write(source, ".env", "private");
    const round = () => runLaneBackups({
      api: server.api, instanceId: "box", machineKey: "key-old", logger, mayGoOn: () => true,
      lanes: async () => ({ ...await backupLanes(source, other)(), projects: [{ rootPath: source, projectKey: other, laneRefs: [BRANCH] }] }),
    });
    expect(await round()).toMatchObject({ state: "current" });
    const branch = server.rows.get(`key-old/${unownedBranchId(source, "private", tip)}`)!;
    const restore = (formerMachineKey: string | null) => restoreUnownedBranches({
      api: server.api, instanceId: null, machineKey: "local", laneId: LANE, formerMachineKey, worktreePath: target, projectRoot: target, logger,
    });
    // Even a matching branch on this key waits: only the ignored copy connects it to the lane.
    branch.projectKey = project;
    expect(await restore(null)).toMatchObject({ failed: true });
    expect(git(target, "branch", "--list", "private")).toBe("");
    // A same-ID Git copy from the other project cannot authorize its stash, even on a known source.
    write(source, "edit.txt", "other project");
    expect(await round()).toMatchObject({ state: "current" });
    expect(server.rows.get(`key-old/${LANE}`)?.projectKey).toBe(other);
    branch.projectKey = null;
    expect(await restore("key-old")).toMatchObject({ failed: true });
    expect(git(target, "branch", "--list", "private")).toBe("");
    expect(git(target, "stash", "list")).toBe("");
    expect(server.rows.size).toBe(4);
    branch.projectKey = project;
    await restore("key-old");
    expect(git(target, "rev-parse", "private")).toBe(tip);
    expect(server.rows.size).toBe(3);
  }, TEST_TIMEOUT_MS);

  it("a file removed on B stays absent even with A's copy and chat, and an uncertain owner never consumes it", async () => {
    const { origin, source } = seedOrigin();
    const server = fakeServer();
    const project = normalizeGitRemoteIdentity(readGitOriginUrl(source))!;
    fs.appendFileSync(path.join(source, ".git/info/exclude"), "\n.env\n");
    write(source, ".env", "only on A");
    await save(server, source, "key-a", project);
    await save(server, source, "key-b", project);
    fs.rmSync(path.join(source, ".env"));
    await save(server, source, "key-b", project);
    const id = `key-a/${ignoredCopyId(LANE)}`;
    expect([...server.rows.keys()]).toEqual([id]);
    const target = copyBranchClone(origin);
    const args = { api: server.api, machineKey: "key-new", laneId: LANE, worktreePath: target, projectRoot: target, logger };
    const cloud = () => restoreUnownedBranches({ ...args, instanceId: "box2" });
    const local = (formerMachineKey: string | null) => restoreUnownedBranches({ ...args, instanceId: null, formerMachineKey });
    const metadata = { ade_lane_id: LANE, ade_machine_key: "key-new", ade_kept_lane_machine_key: "key-b" };
    server.api.listComputers = async () => [{ id: "box2", metadata }] as never;
    server.api.savedChats = async () => ({ chats: [{ laneId: LANE, machineKey: "key-a" }] }) as never;
    expect(await cloud()).toEqual({ files: 0, failed: false });
    expect(await local("key-b")).toEqual({ files: 0, failed: false });
    expect(await local(null)).toMatchObject({ failed: true });
    metadata.ade_kept_lane_machine_key = "key-a";
    metadata.ade_lane_id = "another-lane";
    const report = vi.fn().mockResolvedValue(undefined);
    server.api.reportCloudRestore = report;
    expect(await cloud()).toMatchObject({ failed: true });
    expect(report.mock.calls).toEqual([["box2", "files_failed"]]);
    expect(fs.existsSync(path.join(target, ".env"))).toBe(false);
    expect(server.rows.get(id)?.restoredByMachineKey).toBeNull();
  }, TEST_TIMEOUT_MS);

  it("a lane hash alone cannot authorize another project's, branch's or lane's ignored files", async () => {
    const { origin, source } = seedOrigin();
    const project = normalizeGitRemoteIdentity(readGitOriginUrl(source))!;
    const server = fakeServer();
    fs.appendFileSync(path.join(source, ".git/info/exclude"), "\n.env\n");
    write(source, ".env", "private");
    await save(server, source, "key-old", project);
    const target = copyBranchClone(origin);
    const restore = () => restoreUnownedBranches({ api: server.api, instanceId: null, machineKey: "key-mac", laneId: LANE,
      formerMachineKey: "key-old", worktreePath: target, projectRoot: target, logger });
    const row = server.rows.get(`key-old/${ignoredCopyId(LANE)}`)!;
    const owner = row.ignoredOf!;
    for (const facts of [
      { projectKey: "github.com/acme/other", ignoredOf: owner },
      { projectKey: project, ignoredOf: { ...owner, branchRef: "other" } },
      { projectKey: project, ignoredOf: { ...owner, laneId: "another-lane" } },
      { projectKey: project, ignoredOf: undefined },
    ]) {
      Object.assign(row, facts);
      expect(await restore()).toEqual({ files: 0, failed: true });
      expect(fs.existsSync(path.join(target, ".env"))).toBe(false);
      expect(server.rows.size).toBe(1);
    }
  }, TEST_TIMEOUT_MS);

  it("files git ignores are saved apart, come back as they were and stay out of git, and one that is too large keeps the computer", async () => {
    const { origin, source } = seedOrigin();
    // Ignored by this clone alone: nothing the new computer gets from GitHub says so.
    fs.appendFileSync(path.join(source, ".git", "info", "exclude"), "\n.env\n/config/\nnode_modules/\n/.GIT/\n");
    write(source, ".env", "TOKEN=mine\n");
    // Only Linux tells it from .git: on a Mac or Windows it would come back as a hook that runs.
    if (process.platform === "linux") write(source, ".GIT/hooks/post-checkout", "#!/bin/sh\n");
    fs.chmodSync(path.join(source, ".env"), 0o600);
    write(source, "config/local.json", "{}\n");
    write(source, "node_modules/big/index.js", Buffer.alloc(3 * 1024 * 1024));
    const server = fakeServer();
    const project = normalizeGitRemoteIdentity(readGitOriginUrl(source))!;
    const saveHere = () => save(server, source, "key-old", project);
    expect(await saveHere()).toMatchObject({ state: "current", ignoredFilesLeft: false });
    // The lane itself is all on GitHub: only the ignored files are stored, and an app that asks for work sees none.
    expect([...server.rows.values()].map(({ laneId, commits, files }) => [laneId.split(":")[0], commits, files])).toEqual([["ignored", 0, 0]]);
    // The same files under another branch or repository address are saved again: the copy says where they belong.
    const again = async (projectKey = project) => {
      await save(server, source, "key-old", projectKey);
      return server.reports.at(-1)!.lanes.find(({ laneId }) => laneId === ignoredCopyId(LANE))?.state;
    };
    expect([await again(), await again("github.com/acme/renamed"), await again("github.com/acme/renamed")]).toEqual(["unchanged", "saved", "unchanged"]);
    git(source, "branch", "-m", "other-name");
    expect(await again("github.com/acme/renamed")).toBe("saved");
    git(source, "branch", "-m", BRANCH);
    await saveHere();
    expect(JSON.stringify([...server.rows.values()].map(({ bundle, ...row }) => [row, bundle.includes("TOKEN")]))).not.toMatch(/\.env|local\.json|true/);

    const target = copyBranchClone(origin);
    write(target, "config/other.json", "here\n");
    // The same file is there, with another mode.
    write(target, "config/local.json", "{}\n");
    fs.chmodSync(path.join(target, "config/local.json"), 0o700);
    server.api.listComputers = async () => [{ id: "box2", metadata: {
      ade_lane_id: LANE, ade_machine_key: "key-new", ade_kept_lane_machine_key: "key-old", ade_project_origin: project, ade_lane_branch: BRANCH,
    } }] as never;
    await restoreUnownedBranches({ api: server.api, instanceId: "box2", machineKey: "key-new", laneId: LANE, worktreePath: target, projectRoot: target, logger });
    // The setup of the new lane writes its own, and the lane's comes back.
    const setup = (ended: "ok" | "failed") => {
      const end = restoredFilesAtSetupStart(target);
      write(target, ".env", "TOKEN=template\n");
      end(ended);
      return fs.readFileSync(path.join(target, ".env"), "utf8");
    };
    // Also after a setup that failed, and after its next try.
    expect([setup("failed"), setup("failed")]).toEqual(["TOKEN=mine\n", "TOKEN=mine\n"]);
    const modeOf = (file: string) => fs.statSync(path.join(target, file)).mode & 0o777;
    if (process.platform !== "win32") expect([modeOf(".env"), modeOf("config/local.json")]).toEqual([0o600, fs.statSync(path.join(source, "config/local.json")).mode & 0o777]);
    // A file that was edited since is the person's: no later setup brings the saved one back over it.
    write(target, ".env", "TOKEN=edited\n");
    expect(setup("ok")).toBe("TOKEN=template\n");
    if (process.platform === "linux") expect(fs.existsSync(path.join(target, ".GIT"))).toBe(false);
    expect(git(target, "status", "--porcelain", "-uall")).toBe("?? config/other.json");

    // The person's own machine: another file in the way, or a copy that can't be read, keeps the copy and says so.
    if (process.platform === "linux") fs.rmSync(path.join(source, ".GIT"), { recursive: true });
    await saveHere();
    const mac = copyBranchClone(origin, "mac");
    write(mac, ".env", "TOKEN=theirs\n");
    const onMac = () => restoreUnownedBranches({ api: server.api, instanceId: null, machineKey: "key-mac", laneId: LANE, formerMachineKey: "key-old", worktreePath: mac, projectRoot: mac, logger });
    const { readLaneBackupPart } = server.api;
    server.api.readLaneBackupPart = async () => { throw new Error("socket hang up"); };
    expect([await onMac(), server.rows.size]).toEqual([{ files: 0, failed: true }, 1]);
    server.api.readLaneBackupPart = readLaneBackupPart;
    expect([await onMac(), server.rows.size]).toEqual([{ files: 1, failed: false }, 1]);
    expect([fs.readFileSync(path.join(mac, ".env"), "utf8"), fs.readFileSync(path.join(mac, "config/local.json"), "utf8")]).toEqual(["TOKEN=theirs\n", "{}\n"]);
    fs.rmSync(path.join(mac, ".env"));
    // Chat restoration and /moved still have to finish. A retry needs the same copy.
    expect([await onMac(), server.rows.size]).toEqual([{ files: 0, failed: false }, 1]);
    expect(fs.readFileSync(path.join(mac, ".env"), "utf8")).toBe("TOKEN=mine\n");

    // The lane and its old computer's main folder each have their own, and here they go to one folder: no copy goes while a file of either isn't back.
    const mainId = mainFolderIgnoredCopyId(normalizeGitRemoteIdentity(readGitOriginUrl(mac)) || null, mac);
    await saveHere();
    write(source, ".env", "TOKEN=main\n");
    await runLaneBackups({
      api: server.api, instanceId: "box", machineKey: "key-main", logger, mayGoOn: () => true,
      lanes: async () => ({ complete: true, lanes: [{ laneId: "primary", laneName: "main", isProjectFolder: true, worktreePath: source, projectKey: project }] }),
    });
    const ofMain = [...server.rows.values()].find((row) => row.machineKey === "key-main")!;
    server.rows.clear();
    write(source, ".env", "TOKEN=mine\n");
    await saveHere();
    server.rows.set(`key-old/${mainId}`, { ...ofMain, machineKey: "key-old", laneId: mainId });
    fs.rmSync(path.join(mac, ".env"));
    expect([await onMac(), server.rows.size]).toEqual([{ files: 1, failed: false }, 2]);
    expect(fs.readFileSync(path.join(mac, ".env"), "utf8")).toBe("TOKEN=mine\n");
    server.rows.delete(`key-old/${mainId}`);

    write(source, "config/data.sqlite", Buffer.alloc(3 * 1024 * 1024));
    expect(await saveHere()).toMatchObject({ state: "failed", ignoredFilesLeft: true });
    expect(server.reports.at(-1)!.lanes.at(-1)).toMatchObject({ state: "too_large" });
    expect(JSON.stringify(server.reports)).not.toMatch(/sqlite|\.env/);
  }, TEST_TIMEOUT_MS);

  it("names the lanes in use, and says that all is saved only when the caller tells it, after a save that kept everything", async () => {
    const { source } = seedOrigin();
    const server = fakeServer();
    const tells: Array<() => Promise<void>> = [];
    let folder = path.join(root, "not-a-repository");
    fs.mkdirSync(folder);
    const run = () => runLaneBackups({
      api: server.api, instanceId: "box", machineKey: "key-old", logger, mayGoOn: () => true, retryPauseMs: 0, onSaved: (tell) => tells.push(tell),
      lanes: async () => ({ ...await backupLanes(folder)(), archivedAt: 5, lanesInUse: ["lane-other"] }),
    });
    const told = () => server.reports.splice(0).map((report) => [report.archivedAt, report.lanesInUse, report.ignoredSaved, report.allSaved === true]);

    expect(await run()).toMatchObject({ state: "failed" });
    expect([told(), tells.length]).toEqual([[[5, ["lane-other"], false, false]], 0]);

    folder = source;
    await run();
    expect([told(), tells.length]).toEqual([[[5, ["lane-other"], true, false]], 1]);
    await tells[0]!();
    expect(told()).toEqual([[5, ["lane-other"], true, true]]);
  }, TEST_TIMEOUT_MS);

  it("a push counts the stashes and fails when they were not saved, so a free keeps the computer", async () => {
    const { source } = seedOrigin();
    write(source, "README.md", "an idea\n");
    git(source, "stash", "push", "-q");
    const project = { projectRoot: source, laneService: { invalidateListCache: () => {}, list: async () => [] }, gitService: {} };
    const tally = await pushCloudComputerWork({ projects: [async () => project as never] });
    expect(tally).toMatchObject({ stashes: [git(source, "rev-parse", "stash@{0}")], failed: 0 });
    const end = (state: string) => saveStashesAfterPush(tally, Date.now(), async () => ({ backups: { state } }));
    const line = () => withStashLine(tally).lanes.at(-1);
    expect(await end("failed")).toMatchObject({ failed: 1 });
    expect(line()).toMatchObject({ laneId: "stashes", laneName: "1 stash, only on this computer", state: "unpushed" });
    expect(await end("current")).toEqual(tally);
    // Only this id lets the server's free go on.
    expect(line()).toMatchObject({ laneId: SAVED_STASHES_LINE_ID });
    // With no stash here, the save still runs (the copy of one taken out goes). Its failure stops the delete only while
    // files that git ignores may be in no copy.
    const without = (backups: { state: string; ignoredFilesLeft?: boolean } | null) => saveStashesAfterPush({ ...tally, stashes: [] }, Date.now(), async () => ({ backups }));
    expect(await without({ state: "failed", ignoredFilesLeft: false })).toMatchObject({ failed: 0 });
    expect(await without({ state: "failed", ignoredFilesLeft: true })).toMatchObject({ failed: 1 });
    expect(await without(null)).toMatchObject({ failed: 1 });
  }, TEST_TIMEOUT_MS);

  it("a staged version the files went back from is saved once, stays, and comes back on a new computer as a branch", async () => {
    const { origin, source } = seedOrigin();
    write(source, "edit.txt", "v2 staged\n");
    git(source, "add", "edit.txt");
    write(source, "edit.txt", "v1\n");
    const server = fakeServer();
    const project = normalizeGitRemoteIdentity(readGitOriginUrl(source))!;
    expect(await save(server, source, "key-old", project)).toMatchObject({ state: "current", saved: 1, clean: 1, failed: 0 });
    const stored = [...server.rows.values()];
    expect(await save(server, source, "key-old", project)).toMatchObject({ state: "current", saved: 0, failed: 0 });
    // The same row object: nothing was uploaded again, and nothing was deleted.
    expect([...server.rows.values()][0]).toBe(stored[0]);
    expect(server.deleted).toEqual([]);

    // A legacy launch knows no former key. Rank retired sources only, even for a staged-only save.
    write(source, "edit.txt", "fork staged");
    git(source, "add", "edit.txt");
    write(source, "edit.txt", "v1\n");
    vi.spyOn(server.api, "startLaneBackup").mockRejectedValueOnce(new CloudApiError("limit", "backup_too_large", 413));
    expect(await save(server, source, "key-old", project)).toMatchObject({ state: "failed", failed: 2 });
    expect(server.reports.at(-1)!.lanes.map((row) => row.state)).toEqual(["too_large", "too_large"]);
    expect(await save(server, source, "key-live", project)).toMatchObject({ saved: 1 });
    const live = [...server.rows.values()].find((row) => row.machineKey === "key-live")!;
    server.api.listComputers = async () => [{ id: "fork", metadata: { ade_machine_key: "key-live" } }] as never;
    const target = copyBranchClone(origin);
    await restoreUnownedBranches({ api: server.api, instanceId: "box2", machineKey: "key-new", laneId: LANE, worktreePath: target, projectRoot: target, logger });
    expect(live.restoredByMachineKey).toBeNull();
    expect(git(target, "show", `${BRANCH}-staged:edit.txt`)).toBe("v2 staged");
    expect(git(target, "rev-parse", `${BRANCH}-staged^`)).toBe(git(source, "rev-parse", "HEAD"));
    expect(git(target, "status", "--porcelain")).toBe("");
  }, TEST_TIMEOUT_MS);

  it.each([["branches no lane names", []], ["lanes", ["x", "y"]]])("two %s that swap their commits have both stored at every moment, also when the second upload fails, and are both saved after", async (_label, lanes) => {
    const { source } = seedOrigin();
    git(source, "switch", "-q", "main");
    const commit = (message: string) => git(source, "commit-tree", "main^{tree}", "-p", "main", "-m", message);
    const [a, b] = [commit("A"), commit("B")];
    git(source, "branch", "x", a);
    git(source, "branch", "y", b);
    const server = fakeServer();
    let uploads = Infinity;
    const stored = () => [a, b].filter((sha) => [...server.rows.values()].some((row) => row.headSha === sha)).length;
    const seen: number[] = [];
    const api = {
      ...server.api,
      startLaneBackup: async (...args: Parameters<CloudApiClient["startLaneBackup"]>) => {
        seen.push(stored());
        if ((uploads -= 1) < 0) throw new Error("no answer");
        return await server.api.startLaneBackup(...args);
      },
    } as CloudApiClient;
    const round = () => runLaneBackups({
      api, instanceId: "box", machineKey: "key-old", logger, mayGoOn: () => true, retryPauseMs: 0,
      lanes: async () => ({
        complete: true,
        lanes: [
          { laneId: LANE, laneName: "main", worktreePath: source, branch: "main", isProjectFolder: true, projectKey: null },
          ...lanes.map((name) => ({ laneId: name, laneName: name, worktreePath: source, folderGone: true, branch: name, projectKey: null })),
        ],
        projects: [{ rootPath: source, projectKey: null, laneRefs: ["main", BRANCH, ...lanes] }],
      }),
    });
    expect(await round()).toMatchObject({ state: "current", saved: 2 });
    git(source, "update-ref", "refs/heads/x", b);
    git(source, "update-ref", "refs/heads/y", a);
    // The commits kept, one of the two replaced, then no answer.
    uploads = 2;
    seen.length = 0;
    expect(await round()).toMatchObject({ state: "failed", saved: 1 });
    expect([...seen, stored()].filter((count) => count !== 2)).toEqual([]);
    uploads = Infinity;
    expect(await round()).toMatchObject({ state: "current", failed: 0 });
    // The copy that kept the commits meanwhile is gone too.
    expect([stored(), server.rows.size]).toEqual([2, 2]);
  }, TEST_TIMEOUT_MS);

  it("today's work is saved before old branches, and an edit the person undid does not come back while a branch can't be saved", async () => {
    const { source } = seedOrigin();
    git(source, "branch", "old", git(source, "commit-tree", "main^{tree}", "-p", "main", "-m", "old"));
    // A Git LFS rule that only the branch has: its files can't travel, whatever the folder's rules say.
    write(source, ".gitattributes", "*.bin filter=lfs\n");
    write(source, "big.bin", "pointer\n");
    git(source, "-c", "filter.lfs.clean=cat", "add", "-A");
    git(source, "update-ref", "refs/heads/large", git(source, "commit-tree", git(source, "write-tree"), "-p", "main", "-m", "large"));
    git(source, "reset", "-q", "--hard");
    const server = fakeServer();
    let time = Infinity;
    const round = () => runLaneBackups({
      api: server.api, instanceId: "box", machineKey: "key-old", logger, mayGoOn: () => (time -= 1) >= 0, retryPauseMs: 0,
      lanes: async () => ({ ...(await backupLanes(source)()), projects: [{ rootPath: source, projectKey: null, laneRefs: [BRANCH] }] }),
    });
    const stored = () => [...server.rows.values()].map((row) => row.laneName).sort();
    write(source, "edit.txt", "a bad idea\n");
    time = 1;
    expect(await round()).toMatchObject({ state: "failed", saved: 1 });
    expect(stored()).toEqual(["pricing"]);
    git(source, "checkout", "-q", "edit.txt");
    time = Infinity;
    expect(await round()).toMatchObject({ state: "failed", clean: 1, failed: 1 });
    expect(server.reports.at(-1)!.lanes).toContainEqual(expect.objectContaining({ laneName: "large", state: "failed", failurePhase: "pack", reason: expect.stringContaining("LFS") }));
    expect(stored()).toEqual(["old"]);

    // A branch that can't be saved has the content of the next undone edit, under another name: the only copy stays.
    write(source, "edit.txt", "a good idea\n");
    await round();
    git(source, "read-tree", "large");
    git(source, "update-index", "--add", "--cacheinfo", `100644,${git(source, "hash-object", "-w", "edit.txt")},idea.txt`);
    git(source, "update-ref", "refs/heads/large", git(source, "commit-tree", git(source, "write-tree"), "-p", "large", "-m", "idea"));
    git(source, "reset", "-q", "--hard");
    expect(await round()).toMatchObject({ state: "failed", clean: 1, failed: 1 });
    expect(stored()).toEqual(["old", "pricing"]);
  }, TEST_TIMEOUT_MS);

  it("a staged version beside a merge conflict is saved, comes back beside a branch that has its name, and only with its own lane", async () => {
    const { origin, source } = seedOrigin();
    write(source, "gone.txt", "ours\n");
    git(source, "commit", "-q", "-am", "ours");
    write(source, "gone.txt", "theirs\n");
    git(source, "add", "-A");
    git(source, "branch", "other", git(source, "commit-tree", git(source, "write-tree"), "-p", "HEAD^", "-m", "theirs"));
    git(source, "reset", "-q", "--hard");
    expect(() => git(source, "merge", "-q", "other")).toThrow();
    write(source, "edit.txt", "v2 staged\n");
    git(source, "add", "edit.txt");
    write(source, "edit.txt", "v1\n");
    const server = fakeServer();
    expect(await save(server, source)).toMatchObject({ state: "current", failed: 0 });

    const target = copyBranchClone(origin);
    const restore = (laneId: string) => restoreUnownedBranches({ api: server.api, instanceId: "box2", machineKey: "key-new", laneId, formerMachineKey: "key-old", worktreePath: target, projectRoot: target, logger });
    const before = git(target, "for-each-ref", "refs/heads");
    await restore("another-lane");
    expect(git(target, "for-each-ref", "refs/heads")).toBe(before);
    git(target, "branch", `${BRANCH}-staged`, git(target, "commit-tree", "HEAD^{tree}", "-p", "HEAD", "-m", "another"));
    await restore(LANE);
    expect(git(target, "show", `${BRANCH}-staged-2:edit.txt`)).toBe("v2 staged");
    expect(git(target, "log", "-1", "--format=%s", `${BRANCH}-staged`)).toBe("another");
  }, TEST_TIMEOUT_MS);

  it("a project with no commit gets its files and its staged version back, also an edit in the same second as the `git add`", async () => {
    const origin = path.join(root, "empty.git");
    git(root, "init", "-q", "--bare", "-b", "main", origin);
    const [source, target] = ["source", "target"].map((name) => {
      const clone = path.join(root, name);
      git(root, "clone", "-q", origin, clone);
      git(clone, "config", "core.autocrlf", "false");
      return clone;
    }) as [string, string];
    // The add and the edit in one second, some time ago: only the file's content tells them apart.
    git(source, "config", "core.trustctime", "false");
    const then = new Date(Math.floor(Date.now() / 1000) * 1000 - 60_000);
    const atOnce = (file: string) => fs.utimesSync(path.join(source, file), then, then);
    write(source, "notes.txt", "v1\n");
    atOnce("notes.txt");
    git(source, "add", "notes.txt");
    write(source, "notes.txt", "v2\n");
    atOnce("notes.txt");
    atOnce(".git/index");
    const server = fakeServer();
    expect(await runLaneBackups({
      api: server.api, instanceId: "box", machineKey: "key-old", logger, mayGoOn: () => true, retryPauseMs: 0,
      lanes: async () => ({
        complete: true,
        lanes: [{ laneId: LANE, laneName: "main", worktreePath: source, branch: "main", isProjectFolder: true, projectKey: projectKeyOf(source) }],
        projects: [{ rootPath: source, projectKey: projectKeyOf(source), laneRefs: ["main"] }],
      }),
    })).toMatchObject({ state: "current", failed: 0 });
    // As a lane start does: the lane first, then the other branches.
    const back = { api: server.api, instanceId: "box2", machineKey: "key-new", laneId: LANE, worktreePath: target, projectRoot: target, logger };
    expect(await restoreLaneBackupIfNeeded(back)).toBe("applied");
    await restoreUnownedBranches({ ...back, formerMachineKey: "key-old" });
    expect(fs.readFileSync(path.join(target, "notes.txt"), "utf8")).toBe("v2\n");
    expect(git(target, "show", "main-staged:notes.txt")).toBe("v1");
  }, TEST_TIMEOUT_MS);

  it("a main folder with no commit: nothing in it is clean, a file in it comes back on a new computer, and a commit beside it is never called clean", async () => {
    const origin = path.join(root, "empty.git");
    git(root, "init", "-q", "--bare", "-b", "main", origin);
    const [source, target] = ["mine", "new"].map((name) => {
      const cwd = path.join(root, name);
      git(root, "clone", "-q", origin, cwd);
      return cwd;
    }) as [string, string];
    const server = fakeServer();
    const saveMain = () => runLaneBackups({
      api: server.api, instanceId: "box", machineKey: "key-old", logger, mayGoOn: () => true, retryPauseMs: 0,
      lanes: async () => ({ complete: true, lanes: [{ laneId: LANE, laneName: "main", worktreePath: source, branch: "main", isProjectFolder: true, projectKey: projectKeyOf(source) }] }),
    });
    expect(await saveMain()).toMatchObject({ state: "current", clean: 1 });

    write(source, "notes.txt", "never committed\n");
    expect(await saveMain()).toMatchObject({ state: "current", saved: 1 });
    expect(git(source, "status", "--porcelain", "--branch")).toBe("## No commits yet on main...origin/main [gone]\n?? notes.txt");
    expect(await restoreLaneBackupIfNeeded({ api: server.api, instanceId: "box2", machineKey: "key-new", laneId: LANE, worktreePath: target, projectRoot: target, logger })).toBe("applied");
    expect(git(target, "status", "--porcelain")).toBe("?? notes.txt");
    expect(fs.readFileSync(path.join(target, "notes.txt"), "utf8")).toBe("never committed\n");
    expect(git(origin, "for-each-ref")).toBe("");

    git(source, "add", "-A");
    git(source, "commit", "-q", "-m", "work");
    git(source, "switch", "-q", "--orphan", "other");
    expect(await saveMain()).toMatchObject({ state: "failed", clean: 0 });
  }, TEST_TIMEOUT_MS);

  it("work put in a lean main folder, where git doesn't look, is saved", async () => {
    const { source, origin } = seedOrigin();
    write(source, "src/page.txt", "v1\n");
    git(source, "add", "-A");
    git(source, "commit", "-q", "-m", "app");
    git(source, "push", "-q", "origin", BRANCH);
    const target = copyBranchClone(origin);
    git(source, "config", "daex.leanPrimary", "true");
    git(source, "update-index", "--skip-worktree", "src/page.txt");
    fs.rmSync(path.join(source, "src"), { recursive: true });
    const server = fakeServer();
    expect(await save(server, source)).toMatchObject({ state: "current", clean: 1 });

    write(source, "src/page.txt", "v2, by hand\n");
    expect(await save(server, source)).toMatchObject({ state: "current", saved: 1 });
    git(target, "pull", "-q", "origin", BRANCH);
    expect(await restoreLaneBackupIfNeeded({ api: server.api, instanceId: "box2", machineKey: "key-new", laneId: LANE, worktreePath: target, projectRoot: target, logger })).toBe("applied");
    expect(fs.readFileSync(path.join(target, "src/page.txt"), "utf8")).toBe("v2, by hand\n");
  }, TEST_TIMEOUT_MS);

  it("work under a tracked .ade folder comes back exactly, also beside the changes older builds made there; DAEX's live state stays home", async () => {
    const { origin, source } = seedOrigin();
    write(source, ".ade/.gitignore", "# ADE ignores local runtime state by default.\n*\n!.gitignore\n!ade.yaml\n!cto/\n!cto/identity.yaml\n!skills/\n!skills/**\n");
    write(source, ".ade/ade.yaml", "version: 1\n");
    write(source, ".ade/cto/identity.yaml", "name: CTO\n");
    write(source, ".ade/skills/review/SKILL.md", "v1\n");
    write(source, ".ade/skills/old/SKILL.md", "old\n");
    write(source, ".ade/skills/linked/SKILL.md", "a folder\n");
    write(source, ".ade/runtime/shared.txt", "v1\n");
    git(source, "add", "-A");
    git(source, "add", "-f", ".ade/runtime/shared.txt");
    git(source, "commit", "-q", "-m", "share .ade");
    git(source, "push", "-q", "origin", BRANCH);
    const target = path.join(root, "target");
    fs.cpSync(source, target, { recursive: true });
    // What an older build did by opening the project.
    write(source, ".ade/.gitignore", buildAdeGitignore());
    fs.rmSync(path.join(source, ".ade/ade.yaml"));
    fs.rmSync(path.join(source, ".ade/cto"), { recursive: true });
    const server = fakeServer();
    expect(await save(server, source)).toMatchObject({ state: "current", saved: 1, failed: 0 });
    // The person's own: an edit, a delete, a new shared skill, a file staged past the ignore rules,
    // an edit in a folder DAEX also keeps live state in, and a folder turned into a link.
    write(source, ".ade/skills/review/SKILL.md", "v2, mine\n");
    fs.rmSync(path.join(source, ".ade/skills/old"), { recursive: true });
    write(source, ".ade/skills/new/SKILL.md", "new\n");
    write(source, ".ade/context/notes.md", "kept on purpose\n");
    git(source, "add", "-f", ".ade/context/notes.md");
    write(source, ".ade/runtime/shared.txt", "v2, mine\n");
    fs.rmSync(path.join(source, ".ade/skills/linked"), { recursive: true });
    if (process.platform !== "win32") fs.symlinkSync("review", path.join(source, ".ade/skills/linked"));
    const expected = treeOf(source);
    // Live state, one file of it staged by a careless `git add -f`.
    write(source, ".ade/ade.db", "live database\n");
    write(source, ".ade/runtime/state.json", "{}\n");
    write(source, ".ade/cto/archive.db-wal", "live notes\n");
    write(source, ".ade/secrets/key.bin", "secret\n");
    write(source, ".ade/worktrees/lane-1/file.txt", "another lane\n");
    git(source, "add", "-f", ".ade/ade.db", ".ade/cto/archive.db-wal");

    expect(await save(server, source)).toMatchObject({ state: "current", saved: 1, failed: 0 });
    // The new computer's build opens the project before the lane's work is put back.
    initializeOrRepairAdeProject(target);
    const opened = treeOf(target);
    expect(git(target, "status", "--porcelain")).toBe("");
    const outcome = await restoreLaneBackupIfNeeded({ api: server.api, instanceId: "box2", machineKey: "key-new", laneId: LANE, worktreePath: target, projectRoot: target, logger });

    expect(outcome).toBe("applied");
    expect(Object.keys(opened).filter((file) => file.includes("ade.db"))).toEqual([]);
    expect(treeOf(target)).toEqual(expected);

    // The file staged past the ignore rules is still git's to see, so the next save keeps it once all else is on GitHub.
    git(target, "add", "-A");
    git(target, "commit", "-q", "-m", "mine", "--", ".", ":!.ade/context");
    git(target, "push", "-q", "origin", BRANCH);
    expect(await save(server, target, "key-new")).toMatchObject({ state: "current", saved: 1, clean: 0 });
    const again = path.join(root, "again");
    git(root, "clone", "-q", "-b", BRANCH, origin, again);
    expect(await restoreLaneBackupIfNeeded({ api: server.api, instanceId: "box3", machineKey: "key-newer", laneId: LANE, worktreePath: again, projectRoot: again, logger })).toBe("applied");
    expect(fs.readFileSync(path.join(again, ".ade/context/notes.md"), "utf8")).toBe("kept on purpose\n");

    // Keys the repository tracks are never copied, so an edit to one is refused, never left behind in silence.
    git(source, "add", "-f", ".ade/secrets/key.bin");
    git(source, "commit", "-q", "-m", "keys", "--", ".ade/secrets/key.bin");
    write(source, ".ade/secrets/key.bin", "changed\n");
    expect(await save(server, source)).toMatchObject({ state: "failed", failed: 1 });
    expect(server.reports.at(-1)!.lanes[0]!.reason).toContain(".ade/secrets/key.bin");
    git(source, "checkout", "-q", "--", ".ade/secrets/key.bin");

    // A repository inside the shared folder is not in the saved files, so the lane is refused, never called clean.
    git(source, "init", "-q", ".ade/skills/nested");
    write(source, ".ade/skills/nested/SKILL.md", "only here\n");
    git(path.join(source, ".ade/skills/nested"), "add", "-A");
    git(path.join(source, ".ade/skills/nested"), "commit", "-q", "-m", "nested");
    expect(await save(server, source)).toMatchObject({ state: "failed", failed: 1 });
  }, TEST_TIMEOUT_MS);

  it("a lane too large to save keeps the report from being current without hashing oversized untracked files", async () => {
    const { source } = seedOrigin();
    // Untracked bytes far past the cap: refused in readLaneWork before anything is hashed or sent.
    const hugePath = path.join(source, "huge.bin");
    fs.writeFileSync(hugePath, "");
    fs.truncateSync(hugePath, 210 * 1024 * 1024);
    const countLooseObjects = () => {
      const objectsDir = path.join(source, ".git", "objects");
      let count = 0;
      for (const entry of fs.readdirSync(objectsDir)) {
        if (!/^[0-9a-f]{2}$/.test(entry)) continue;
        count += fs.readdirSync(path.join(objectsDir, entry)).length;
      }
      return count;
    };
    const objectsBefore = countLooseObjects();
    const server = fakeServer();

    const saved = await save(server, source);

    expect(saved).toMatchObject({ state: "failed", failed: 1 });
    expect(server.reports.at(-1)!.lanes).toEqual([expect.objectContaining({ state: "too_large", reason: expect.stringContaining("The computer is kept until then.") })]);
    expect(server.reports.at(-1)!.lanes[0]).not.toHaveProperty("failurePhase");
    expect(server.rows.size).toBe(0);
    // Proves precheckUntrackedSize ran before readHandoffWorkingTreeSha hashed huge.bin into .git/objects.
    expect(countLooseObjects()).toBe(objectsBefore);
  }, TEST_TIMEOUT_MS);
});
