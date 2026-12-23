import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { createDaexAutoSaveService } from "./daexAutoSaveService";
import * as transport from "./gitTransportAuth";
import { runGit } from "./git";

let root: string;
let cwd: string;
const hosted = "https://git.ade-app.dev/p/abcdefghijklmnopqrstuvwx.git";
const git = (...args: string[]) => execFileSync("git", args, { cwd, encoding: "utf8", windowsHide: true }).trim();
const saveArgs = () => ({ worktreePath: cwd, laneId: "lane", machineKey: "computer" });
const offline = { exitCode: 1, stdout: "", stderr: "offline" };
const token = "ghp_" + "x".repeat(32);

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

it("keeps both refs off the remote when only an unsent ancestor contains a secret", async () => {
  git("remote", "add", "origin", hosted);
  git("switch", "-qc", "topic");
  fs.writeFileSync(path.join(cwd, "config"), token);
  git("commit", "-qam", "private");
  const network = vi.spyOn(transport, "runGitWithGithubAuthFallback").mockResolvedValue(offline);
  await createDaexAutoSaveService().saveLaneSnapshot(saveArgs());
  git("reset", "--hard", "HEAD~1");
  network.mockResolvedValue({ exitCode: 0, stdout: "", stderr: "" });
  const onSkippedFilesNote = vi.fn();
  const result = await createDaexAutoSaveService({ onSkippedFilesNote }).saveLaneSnapshot({ ...saveArgs(), branchName: "topic" });
  expect(result).toMatchObject({ status: "saved_local", reason: "secret_in_history" });
  expect(git("show", "refs/daex/local-save/lane:config")).toBe("safe");
  expect(onSkippedFilesNote).toHaveBeenCalled();
  expect(network.mock.calls.some(([args]) => args.includes("push"))).toBe(false);
});

it("preserves the remote recovery tip after losing the local ref and skips a drifted branch", async () => {
  const dest = path.join(root, "origin.git");
  git("init", "--bare", dest);
  git("remote", "add", "origin", hosted);
  vi.spyOn(transport, "runGitWithGithubAuthFallback").mockImplementation((args, opts) =>
    runGit(args.map((arg) => arg === hosted ? dest : arg), opts));
  const save = () => createDaexAutoSaveService().saveLaneSnapshot({ ...saveArgs(), branchName: "topic" });
  fs.writeFileSync(path.join(cwd, "draft"), "draft");
  expect(await save()).toMatchObject({ status: "saved", branchPushed: false });
  const ref = "refs/daex/save/lane/computer";
  const first = git("-C", dest, "rev-parse", ref);
  git("update-ref", "-d", "refs/daex/local-save/lane");
  fs.writeFileSync(path.join(cwd, "draft"), "next");
  expect(await save()).toMatchObject({ status: "saved", branchPushed: false });
  git("-C", dest, "merge-base", "--is-ancestor", first, ref);
  expect(git("-C", dest, "show", ref + ":draft")).toBe("next");
});

it("checks every committed name even when a safe path shares the blob", async () => {
  git("remote", "add", "origin", hosted);
  fs.copyFileSync(path.join(cwd, "config"), path.join(cwd, ".env"));
  git("add", "-f", ".env");
  git("commit", "-qm", "copy");
  const remote = vi.spyOn(transport, "runGitWithGithubAuthFallback").mockResolvedValue({ exitCode: 0, stdout: "", stderr: "" });
  expect(await createDaexAutoSaveService().saveLaneSnapshot(saveArgs())).toMatchObject({
    status: "saved_local", reason: "secret_in_history",
  });
  expect(remote.mock.calls.some(([args]) => args.includes("push"))).toBe(false);
});
