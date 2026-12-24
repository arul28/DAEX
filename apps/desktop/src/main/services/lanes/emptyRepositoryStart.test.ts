import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { FIRST_COMMIT } from "../../../../../account-directory/src/artifacts/contract";
import { EMPTY_PROJECT_WORDS } from "../../../shared/emptyProjectWords";
import { startBranchAtFirstCommit } from "../git/firstCommit";
import { createGitOperationsService } from "../git/gitOperationsService";
import { copyUncommittedChanges, resolveLaneStart } from "./laneStartResolver";

// Real Git, a real remote folder, and two copies of it: a cloud computer's and a person's.
let root: string;
let remote: string;
const git = (cwd: string, ...args: string[]) => execFileSync("git", args, { cwd, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] }).trim();
const write = (cwd: string, file: string, text: string) => fs.writeFileSync(path.join(cwd, file), text);
const online = () => git(remote, "for-each-ref", "--format=%(refname) %(objectname)");

function folder(name: string, make: "clone" | "init"): string {
  const cwd = path.join(root, name);
  // As a cloud computer clones: one branch, no tags.
  if (make === "clone") git(root, "clone", "-q", "--single-branch", "--no-tags", remote, cwd);
  else {
    git(root, "init", "-q", "-b", "trunk", cwd);
    git(cwd, "remote", "add", "origin", remote);
  }
  git(cwd, "config", "user.email", "test@example.com");
  git(cwd, "config", "user.name", "Test");
  git(cwd, "config", "commit.gpgsign", "false");
  return cwd;
}

const startIn = (cwd: string) => {
  const main = { name: "Primary", branchRef: "trunk", worktreePath: cwd };
  return resolveLaneStart({ start: { from: "default", on: "remote" }, projectRoot: cwd, defaultBranch: "trunk", primary: main, folders: [main] });
};

const operations = (cwd: string, branchRef = "trunk") => createGitOperationsService({
  laneService: {
    getLaneBaseAndBranch: () => ({ baseRef: "trunk", branchRef, worktreePath: cwd, laneType: branchRef === "trunk" ? "primary" : "worktree" }),
    invalidateListCache() {}, listBranchOwners: () => [],
  } as never,
  operationService: { start: () => ({ operationId: "op" }), finish() {}, list: () => [], listHeadChanges: () => [] } as never,
  logger: { info() {}, warn() {}, debug() {}, error() {} } as never,
});

beforeEach(() => {
  root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "empty-start-")));
  remote = path.join(root, "remote.git");
  git(root, "init", "-q", "--bare", "-b", "trunk", remote);
});

afterEach(() => {
  vi.unstubAllEnvs();
  fs.rmSync(root, { recursive: true, force: true });
});

it("starts a lane on a cloud computer in an empty repository, and puts the first commit online under the remote's own branch name", async () => {
  vi.stubEnv("ADE_CLOUD_INSTANCE_ID", "abcdefghij");
  const cwd = folder("cloud", "clone");
  expect(await startIn(cwd)).toMatchObject({ startSha: FIRST_COMMIT.oid, startRef: "origin/trunk", copyFrom: null, notes: [] });
  expect(online()).toBe(`refs/heads/trunk ${FIRST_COMMIT.oid}`);
  expect(git(cwd, "status", "--porcelain", "--branch")).toBe("## trunk...origin/trunk");
  // Without an index a restart takes this folder for a copy that was cut off.
  expect(fs.existsSync(path.join(cwd, ".git", "index"))).toBe(true);
});

it.each(["heads/other", "tags/v1"])("puts nothing online when the remote has only %s", async (ref) => {
  vi.stubEnv("ADE_CLOUD_INSTANCE_ID", "abcdefghij");
  const cwd = folder("cloud", "clone");
  const elsewhere = folder("elsewhere", "init");
  git(elsewhere, "commit", "-q", "--allow-empty", "-m", "theirs");
  git(elsewhere, "push", "-q", "origin", `HEAD:refs/${ref}`);
  const before = online();
  const start = startIn(cwd);
  if (ref === "tags/v1") expect(await start).toMatchObject({ startSha: FIRST_COMMIT.oid, startRef: "trunk" });
  else await expect(start).rejects.toThrow("Branch trunk wasn't found");
  expect(online()).toBe(before);
});

it("brings files that were never committed to the first lane, and leaves the person's folder as it was", async () => {
  const cwd = folder("mine", "init");
  write(cwd, "staged.txt", "staged");
  git(cwd, "add", "staged.txt");
  write(cwd, "staged.txt", "staged, then edited");
  write(cwd, "new.txt", "new");
  const before = git(cwd, "status", "--porcelain");
  const start = await startIn(cwd);
  expect(start).toMatchObject({ startSha: FIRST_COMMIT.oid, startRef: "trunk", copyFrom: { worktreePath: cwd }, notes: [] });
  const lane = path.join(root, "lane");
  git(cwd, "worktree", "add", "-q", "-b", "work", lane, start.startSha);
  expect(await copyUncommittedChanges({ fromPath: cwd, toPath: lane })).toBe(2);
  expect(fs.readFileSync(path.join(lane, "staged.txt"), "utf8")).toBe("staged, then edited");
  expect(fs.readFileSync(path.join(lane, "new.txt"), "utf8")).toBe("new");
  expect(git(cwd, "status", "--porcelain")).toBe(before);
  expect(git(cwd, "show", ":staged.txt")).toBe("staged");
  expect(online()).toBe("");
  // The next lane, or this one again after a stop before its files came along.
  expect(await startIn(cwd)).toMatchObject({ startSha: FIRST_COMMIT.oid, copyFrom: { worktreePath: cwd } });
});

it("brings files that were never committed also when a cloud computer started the project first", async () => {
  const mine = folder("mine", "init");
  write(mine, "new.txt", "new");
  vi.stubEnv("ADE_CLOUD_INSTANCE_ID", "abcdefghij");
  await startIn(folder("cloud", "clone"));
  const start = await startIn(mine);
  expect(start).toMatchObject({ startSha: FIRST_COMMIT.oid, startRef: "origin/trunk", copyFrom: { worktreePath: mine } });
  const lane = path.join(root, "lane");
  git(mine, "worktree", "add", "-q", "-b", "work", lane, start.startSha);
  expect(await copyUncommittedChanges({ fromPath: mine, toPath: lane })).toBe(1);
  expect(fs.readFileSync(path.join(lane, "new.txt"), "utf8")).toBe("new");
});

it("pushes a folder that never uploaded although a cloud computer put the empty first commit online", async () => {
  const mine = folder("mine", "init");
  write(mine, "work.txt", "work");
  git(mine, "add", ".");
  git(mine, "commit", "-qm", "mine");
  write(mine, "open.txt", "not committed");
  git(mine, "add", "open.txt");
  vi.stubEnv("ADE_CLOUD_INSTANCE_ID", "abcdefghij");
  await startIn(folder("cloud", "clone"));
  // Refused for another reason: nothing of the try stays.
  const hook = path.join(remote, "hooks", "pre-receive");
  fs.writeFileSync(hook, "#!/bin/sh\nexit 1\n", { mode: 0o755 });
  await expect(operations(mine).push({ laneId: "main" })).rejects.toThrow();
  expect(git(mine, "log", "--format=%s")).toBe("mine");
  fs.rmSync(hook);
  // A terminal has another branch checked out: its files stay here. And the lane's own branch gets a commit during the upload.
  for (const name of ["later", "private"]) {
    git(mine, "switch", "-q", "-c", name);
    write(mine, `${name}.txt`, name);
    git(mine, "add", `${name}.txt`);
    git(mine, "commit", "-qm", name, `${name}.txt`);
  }
  fs.writeFileSync(hook, `#!/bin/sh\nrm "$0"\nenv -i PATH="$PATH" git -C "${mine}" update-ref refs/heads/trunk later\n`, { mode: 0o755 });
  await operations(mine).push({ laneId: "main" });
  expect(git(remote, "ls-tree", "--name-only", "trunk")).toBe("later.txt\nwork.txt");
  expect(git(mine, "rev-parse", "trunk")).toBe(git(remote, "rev-parse", "trunk"));
  expect(git(mine, "status", "--porcelain")).toBe("A  open.txt");
});

it.each(["on its own root", "on the first commit", "in a clone of the empty project"])("a folder %s that never uploaded gets the project's work with Pull, a file on both sides included, and then pushes", async (made) => {
  const cloned = made === "in a clone of the empty project";
  const mine = folder("mine", cloned ? "clone" : "init");
  // A person's own clone brings every branch.
  if (cloned) git(mine, "config", "remote.origin.fetch", "+refs/heads/*:refs/remotes/origin/*");
  vi.stubEnv("ADE_CLOUD_INSTANCE_ID", "abcdefghij");
  const theirs = folder("theirs", "clone");
  await startIn(theirs);
  vi.unstubAllEnvs();
  write(theirs, "both.txt", "theirs");
  write(theirs, "theirs.txt", "theirs");
  git(theirs, "add", ".");
  git(theirs, "commit", "-qm", "theirs");
  git(theirs, "push", "-q", "-u", "origin", "trunk");
  // As today's app makes a project; an older one makes a root of its own.
  if (made === "on the first commit") await startBranchAtFirstCommit(mine, "trunk");
  const commits = () => git(mine, "log", "--format=%H");
  write(mine, "both.txt", "mine");
  write(mine, "mine.txt", "mine");
  git(mine, "add", ".");
  git(mine, "commit", "-qm", "mine");
  const service = operations(mine);
  const own = commits();
  await expect(service.push({ laneId: "main" })).rejects.toThrow();
  expect(commits()).toBe(own);
  // Nothing was fetched, so a force push still finds that somebody else's work is there.
  expect(git(mine, "for-each-ref", "refs/remotes")).toBe("");
  // What the desktop's Pull button runs. The file on both sides stops it as any conflict does.
  await service.sync({ laneId: "main", mode: "merge", baseRef: "trunk" });
  expect(await service.getConflictState({ laneId: "main" })).toMatchObject({ kind: "merge", conflictedFiles: ["both.txt"] });
  write(mine, "both.txt", "mine and theirs");
  git(mine, "add", ".");
  git(mine, "commit", "-q", "--no-edit");
  await service.push({ laneId: "main" });
  expect(git(remote, "ls-tree", "--name-only", "trunk").split("\n")).toEqual(["both.txt", "mine.txt", "theirs.txt"]);
});

it("a lane that started empty while the project was not reachable gets the project's own work later", async () => {
  const mine = folder("mine", "init");
  git(mine, "remote", "set-url", "origin", path.join(root, "not-there.git"));
  expect(await startIn(mine)).toMatchObject({ startSha: FIRST_COMMIT.oid, notes: [EMPTY_PROJECT_WORDS.startedEmptyOffline] });
  const lane = path.join(root, "lane");
  git(mine, "worktree", "add", "-q", "-b", "work", lane, "trunk");
  write(lane, "mine.txt", "mine");
  git(lane, "add", ".");
  git(lane, "commit", "-qm", "mine");
  const theirs = folder("theirs", "init");
  write(theirs, "theirs.txt", "theirs");
  git(theirs, "add", ".");
  git(theirs, "commit", "-qm", "theirs");
  git(theirs, "push", "-q", "origin", "trunk");
  git(mine, "remote", "set-url", "origin", remote);
  await operations(lane, "work").sync({ laneId: "lane", mode: "merge", baseRef: "trunk" });
  expect(git(lane, "ls-tree", "--name-only", "HEAD").split("\n")).toEqual(["mine.txt", "theirs.txt"]);
});

it.each([
  ["that was never uploaded", [], "origin", "refs/heads/work"],
  ["that is online", ["upload"], "origin", "refs/heads/work"],
  ["whose push remote is a fork", ["upload", "branch.work.pushRemote=fork"], "fork", "refs/heads/work"],
  ["that follows another name on a fork", ["upload", "branch.work.remote=fork", "branch.work.merge=refs/heads/patch-1", "push.default=upstream"], "fork", "refs/heads/patch-1"],
] as const)("Push sends the lane's own branch %s, not the one a terminal has checked out", async (_label, setup, to, target) => {
  const fork = path.join(root, "fork.git");
  git(root, "init", "-q", "--bare", "-b", "trunk", fork);
  const mine = folder("mine", "init");
  git(mine, "remote", "add", "fork", fork);
  for (const branch of ["work", "private"]) {
    git(mine, "checkout", "-q", "-B", branch);
    git(mine, "commit", "-q", "--allow-empty", "-m", `${branch} online`);
    if (branch === "private" || setup.length) git(mine, "push", "-q", "-u", "origin", branch);
  }
  git(mine, "checkout", "-q", "work");
  git(mine, "commit", "-q", "--allow-empty", "-m", "lane's own");
  for (const entry of setup.slice(1)) git(mine, "config", ...entry.split("="));
  git(mine, "fetch", "-q", "--all");
  git(mine, "checkout", "-q", "private");
  git(mine, "commit", "-q", "--allow-empty", "-m", "not to upload");
  const [privateOnline, own] = [git(remote, "rev-parse", "private"), git(mine, "rev-parse", "work")];

  const { pushed } = await operations(mine, "work").push({ laneId: "work" });
  expect(git(to === "fork" ? fork : remote, "rev-parse", target)).toBe(own);
  expect(git(remote, "rev-parse", "private")).toBe(privateOnline);
  expect(pushed).toEqual([{ repo: null, branch: target.replace("refs/heads/", ""), sha: own }]);
});
