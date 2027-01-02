import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, expect, it } from "vitest";
import { commitsNotOnGithub } from "./savedOnGithub";

/**
 * A lane's delete trusts this answer: a "saved" that is wrong loses commits
 * for good. Real git, with bare repositories in GitHub's place.
 */

let root: string;
let origin: string;
let clone: string;
const git = (cwd: string, ...args: string[]) => execFileSync("git", args, {
  cwd, encoding: "utf8",
  env: { ...process.env, GIT_AUTHOR_NAME: "t", GIT_AUTHOR_EMAIL: "t@t", GIT_COMMITTER_NAME: "t", GIT_COMMITTER_EMAIL: "t@t" },
}).trim();
const commit = (cwd: string, file: string, content = file): void => {
  fs.writeFileSync(path.join(cwd, file), content);
  git(cwd, "add", "-A");
  git(cwd, "commit", "-q", "-m", file);
};
const ask = (pullRequests: Array<{ number: number }> = []) => commitsNotOnGithub({ cwd: clone, ref: "refs/heads/lane", baseBranch: "main", pullRequests, timeoutMs: 20_000 });

beforeEach(() => {
  root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "saved-on-github-")));
  origin = path.join(root, "origin.git");
  clone = path.join(root, "clone");
  git(root, "init", "-q", "--bare", "-b", "main", origin);
  git(root, "clone", "-q", origin, clone);
  git(clone, "switch", "-q", "-c", "main");
  commit(clone, "base");
  git(clone, "push", "-q", "-u", "origin", "main");
  git(clone, "switch", "-q", "-c", "lane");
  commit(clone, "one");
  commit(clone, "two");
});

afterEach(() => {
  fs.rmSync(root, { recursive: true, force: true });
});

it("never says saved for a branch that was deleted or force-pushed on GitHub", async () => {
  git(clone, "push", "-q", "origin", "lane");
  expect(await ask()).toEqual({ count: 0, unchecked: false });

  // The clone's own origin/lane still has both commits.
  git(origin, "update-ref", "refs/heads/lane", "refs/heads/lane~1");
  expect(await ask()).toEqual({ count: 1, unchecked: false });
  git(origin, "update-ref", "-d", "refs/heads/lane");
  expect(git(clone, "rev-list", "--count", "lane", "--not", "--remotes")).toBe("0");
  expect(await ask()).toEqual({ count: 2, unchecked: false });
}, 60_000);

it("never says saved for commits that only another remote has, or while GitHub doesn't answer", async () => {
  const other = path.join(root, "other.git");
  git(root, "init", "-q", "--bare", other);
  git(clone, "remote", "add", "other", other);
  git(clone, "push", "-q", "other", "lane");
  expect(await ask()).toEqual({ count: 2, unchecked: false });

  // A guess at most, also with everything pushed.
  git(clone, "push", "-q", "origin", "lane");
  fs.renameSync(origin, `${origin}.away`);
  expect(await ask()).toEqual({ count: 0, unchecked: true });
}, 60_000);

it("finds the commits where GitHub has them now: a branch or pull request that went on, and never by the files alone", async () => {
  git(clone, "push", "-q", "origin", "lane");
  const elsewhere = path.join(root, "elsewhere");
  git(root, "clone", "-q", origin, elsewhere);
  git(elsewhere, "switch", "-q", "lane");
  commit(elsewhere, "three");
  git(elsewhere, "push", "-q", "origin", "lane", "lane:refs/pull/7/head");
  // The branch's last commit is not in this clone.
  expect(await ask()).toEqual({ count: 0, unchecked: false });
  git(origin, "update-ref", "-d", "refs/heads/lane");
  git(clone, "fetch", "-q", "--prune");
  expect(await ask([{ number: 7 }])).toEqual({ count: 0, unchecked: false });

  git(origin, "update-ref", "-d", "refs/pull/7/head");
  commit(clone, "four");
  expect(await ask([{ number: 7 }])).toEqual({ count: 3, unchecked: false });
  git(elsewhere, "switch", "-q", "main");
  git(elsewhere, "fetch", "-q", clone, "lane");
  git(elsewhere, "merge", "-q", "--squash", "FETCH_HEAD");
  git(elsewhere, "commit", "-q", "-m", "squash");
  commit(elsewhere, "later");
  git(elsewhere, "push", "-q", "origin", "main");
  // The same files are on main, and GitHub has none of the commits; a merged pull request has them for good.
  expect(await ask()).toEqual({ count: 3, unchecked: false });
  git(clone, "push", "-q", "origin", "lane:refs/pull/8/head");
  expect(await ask()).toEqual({ count: 0, unchecked: false });

  // A commit and its revert change no file, and nothing else has them.
  commit(clone, "five");
  git(clone, "revert", "--no-edit", "HEAD");
  expect(await ask()).toEqual({ count: 2, unchecked: false });

  // Another branch was made from them elsewhere and went on: this clone never saw it.
  git(elsewhere, "fetch", "-q", clone, "lane");
  git(elsewhere, "switch", "-q", "-c", "release", "FETCH_HEAD");
  commit(elsewhere, "six");
  git(elsewhere, "push", "-q", "origin", "release");
  expect(await ask()).toEqual({ count: 0, unchecked: false });
}, 60_000);
