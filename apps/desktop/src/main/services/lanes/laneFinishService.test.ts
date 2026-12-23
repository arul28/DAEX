import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { createLaneFinishService, readLaneFinishRecord } from "./laneFinishService";
import * as transport from "../git/gitTransportAuth";

let root: string;
let cwd: string;

const git = (...args: string[]) => execFileSync("git", args, { cwd, encoding: "utf8", windowsHide: true }).trim();

const offline = { exitCode: 1, stdout: "", stderr: "offline" };

beforeEach(() => {
  root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "host-safety-")));
  cwd = path.join(root, "repo");
  fs.mkdirSync(cwd);
  git("init", "-q", "-b", "main");
  git("config", "user.email", "test@example.com");
  git("config", "user.name", "Test");
  git("config", "commit.gpgsign", "false");
  fs.writeFileSync(path.join(cwd, ".gitignore"), ".env\n.ade/\n.daex/\n");
  fs.writeFileSync(path.join(cwd, "config"), "safe");
  git("add", ".");
  git("commit", "-qm", "initial");
});

afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
  fs.rmSync(root, { recursive: true, force: true });
});

const laneFixture = (isLaneTurnInProgress?: () => boolean) => {
  const lane = path.join(root, "lane");
  git("worktree", "add", "-qb", "topic", lane);
  const service = createLaneFinishService({
    projectRoot: cwd, isLaneTurnInProgress, getDefaultBranch: () => "main",
    getLane: () => ({ id: "lane", name: "topic", branchRef: "topic", worktreePath: lane, laneType: "worktree" }),
  });
  return { lane, service, args: { laneId: "lane" } };
};

it("blocks a turn that starts while the merge is waiting for the project lock", async () => {
  const running = vi.fn().mockReturnValueOnce(false).mockReturnValue(true);
  const { lane, service, args } = laneFixture(running);
  fs.writeFileSync(path.join(lane, "draft"), "draft");
  await expect(service.finishLane({ ...args, autoCommit: true })).rejects.toMatchObject({ code: "lane_turn_in_progress" });
  expect(git("-C", lane, "status", "--porcelain")).toContain("?? draft");
});

it("rejects arbitrary undo commits", async () => {
  const { service, args } = laneFixture();
  git("commit", "--allow-empty", "-qm", "unrelated");
  await expect(service.undoLaneFinish({ ...args, mergeCommitSha: git("rev-parse", "HEAD") }))
    .rejects.toMatchObject({ code: "invalid_undo_commit" });
});

it("refuses to commit a detached checkout", async () => {
  const { lane, service, args } = laneFixture();
  git("-C", lane, "switch", "--detach");
  fs.writeFileSync(path.join(lane, "draft"), "draft");
  await expect(service.finishLane({ ...args, autoCommit: true })).rejects.toMatchObject({ code: "lane_branch_changed" });
  expect(git("-C", lane, "status", "--porcelain")).toContain("?? draft");
});

it("recovers finish and undo after a lost push answer and a failed confirmation fetch", async () => {
  const { lane, service, args } = laneFixture();
  const dest = path.join(root, "origin.git");
  git("clone", "--bare", ".", dest);
  git("remote", "add", "origin", dest);
  fs.writeFileSync(path.join(lane, "draft"), "draft");
  let skipFetch = false;
  const real = transport.runGitWithGithubAuthFallback;
  vi.spyOn(transport, "runGitWithGithubAuthFallback").mockImplementation(async (command, opts) => {
    if (skipFetch) { skipFetch = false; return offline; }
    const result = await real(command, opts);
    if (!command.includes("push") || result.exitCode !== 0) return result;
    skipFetch = true;
    return offline;
  });
  await expect(service.finishLane({ ...args, autoCommit: true })).rejects.toThrow(/Cannot fetch/);
  const mergeCommitSha = git("-C", dest, "rev-parse", "main");
  expect(await service.finishLane(args)).toMatchObject({ status: "merged", mergeCommitSha });
  await expect(service.undoLaneFinish({ ...args, mergeCommitSha: mergeCommitSha.slice(0, 10) })).rejects.toThrow(/Cannot fetch/);
  const undoCommitSha = git("-C", dest, "rev-parse", "main");
  expect(await service.undoLaneFinish(args)).toMatchObject({ status: "undone", mergeCommitSha, undoCommitSha });
  expect(git("rev-parse", "main")).toBe(undoCommitSha);
  expect(readLaneFinishRecord(cwd, args.laneId)).toMatchObject({ mergeCommitSha, undoCommitSha });
});
