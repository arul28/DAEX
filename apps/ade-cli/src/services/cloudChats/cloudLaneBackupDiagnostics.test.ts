import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, expect, it, vi } from "vitest";
import { CloudApiError } from "../../../../desktop/src/shared/cloudApiClient";
import { connectSentry, type SentryApi } from "../../../../desktop/src/shared/sentry/capture";
import { createSentryEventHooks } from "../../../../desktop/src/shared/sentry/eventFilter";
import { forwardLogToSentry } from "../../../../desktop/src/shared/sentry/logBridge";
import { windowsScaledTimeout } from "../../../vitest.timeouts";
import { fakeServer } from "../../test/cloudLaneBackupServer";
import { runLaneBackups } from "./cloudLaneBackup";

// Exercise real bundle + patch accounting without generating large Git histories in CI.
vi.mock("../../../../account-directory/src/cloud/contract", async (load) => ({
  ...await load<typeof import("../../../../account-directory/src/cloud/contract")>(),
  CLOUD_BACKUP_MAX_BYTES: 8192,
}));

const roots: string[] = [];
afterEach(() => {
  connectSentry(null as unknown as SentryApi);
  for (const root of roots.splice(0)) fs.rmSync(root, { recursive: true, force: true });
});

function fixture() {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "backup-diagnostics-"));
  roots.push(root);
  const cwd = path.join(root, "checkout");
  const origin = path.join(root, "origin.git");
  fs.mkdirSync(cwd);
  const git = (...args: string[]) => execFileSync("git", args, {
    cwd, encoding: "utf8", input: "",
    env: { ...process.env, GIT_AUTHOR_NAME: "test", GIT_AUTHOR_EMAIL: "test@example.invalid",
      GIT_COMMITTER_NAME: "test", GIT_COMMITTER_EMAIL: "test@example.invalid" },
  }).trim();
  git("init", "-q", "-b", "main");
  fs.writeFileSync(path.join(cwd, "tracked"), "a".repeat(16384));
  fs.writeFileSync(path.join(cwd, ".gitignore"), "private-ignored\n");
  git("add", "-A");
  git("commit", "-qm", "base");
  git("clone", "-q", "--bare", ".", origin);
  git("remote", "add", "origin", origin.split(path.sep).join("/"));
  git("fetch", "-q", "origin");
  const server = fakeServer();
  const hooks = createSentryEventHooks();
  const logs: unknown[] = [];
  const capture = vi.fn();
  connectSentry({
    withScope: capture, captureException: capture, addBreadcrumb: vi.fn(),
    logger: { error: capture, warn: (message, attributes) => logs.push(hooks.beforeSendLog({ message, attributes })) },
  });
  const warn = vi.fn((event: string, fields?: Record<string, unknown>) => forwardLogToSentry("warn", event, fields));
  const save = (projectKey: string | null = null) => runLaneBackups({
    api: server.api, instanceId: "private-box", machineKey: "key-old", retryPauseMs: 0,
    logger: { info: () => {}, warn }, mayGoOn: () => true,
    lanes: async () => ({ complete: true, lanes: [{ laneId: "private-id", laneName: "private-name", branch: "main", worktreePath: cwd, projectKey }] }),
  });
  return { cwd, git, server, save, warn, logs, capture, remote: (...args: string[]) => git("--git-dir", origin, ...args) };
}

it("distinguishes a root patch with an unavailable remote tip from work over the cap", async () => {
  const { cwd, git, remote, save, warn, server, logs, capture } = fixture();
  expect(await save()).toMatchObject({ state: "current" });
  const tip = git("rev-parse", "HEAD");
  const tree = git("rev-parse", "HEAD^{tree}");
  const newer = remote("commit-tree", tree, "-p", tip, "-m", "advance");
  remote("update-ref", "refs/heads/main", newer);
  const attributes = {
    state: "too_large", phase: "pack", operation: "lane", reason: "packed_payload", remoteHeads: "unavailable", rootPatch: true,
  };
  for (let i = 0; i < 3; i++) {
    expect(await save()).toMatchObject({ state: "failed", failed: 1 });
    expect(logs[i]).toEqual({ message: "cloud.lane_backup_failed", attributes });
  }
  expect(logs).toHaveLength(3);
  expect(warn).toHaveBeenCalledTimes(3);
  expect(server.reports).toHaveLength(4);
  expect(capture).not.toHaveBeenCalled();
  expect(git("rev-parse", "origin/main")).toBe(tip);
  // A second advertised branch still pointing to the local tip is sufficient proof.
  remote("update-ref", "refs/heads/retained", tip);
  expect(await save()).toMatchObject({ state: "current" });
  remote("update-ref", "-d", "refs/heads/retained");
  git("fetch", "-q", "origin");
  expect(await save()).toMatchObject({ state: "current" });
  fs.writeFileSync(path.join(cwd, "more"), "b".repeat(16384));
  expect(await save()).toMatchObject({ state: "failed" });
  expect(warn).toHaveBeenLastCalledWith("cloud.lane_backup_failed", expect.objectContaining({ reason: "packed_payload", remoteHeads: "complete", rootPatch: false }));
  fs.unlinkSync(path.join(cwd, "more"));
  // Same tree, unrelated history. Even after a fetch the original commit needs a backup.
  remote("update-ref", "refs/heads/main", remote("commit-tree", tree, "-m", "replacement"));
  git("fetch", "-q", "origin");
  expect(await save()).toMatchObject({ state: "failed" });
  expect(warn).toHaveBeenLastCalledWith("cloud.lane_backup_failed", expect.objectContaining({ remoteHeads: "complete", rootPatch: true }));
}, windowsScaledTimeout(30_000));

it("distinguishes precheck, unportable work and two-branch refusals", async () => {
  const { cwd, git, save, warn } = fixture();
  const work = path.join(cwd, "private-work");
  fs.writeFileSync(work, "");
  fs.truncateSync(work, 210 * 1024 * 1024);
  expect(await save()).toMatchObject({ state: "failed", failed: 1 });
  expect(warn).toHaveBeenLastCalledWith("cloud.lane_backup_failed", { operation: "lane", phase: "read", state: "too_large", reason: "untracked_precheck" });
  fs.unlinkSync(work);
  git("update-index", "--add", "--cacheinfo", "160000", git("rev-parse", "HEAD"), "private-link");
  git("commit", "-qm", "unportable");
  expect(await save()).toMatchObject({ state: "failed" });
  expect(warn).toHaveBeenLastCalledWith("cloud.lane_backup_failed", expect.objectContaining({ phase: "pack", reason: "unportable_change" }));
  git("switch", "-qc", "private-other", "origin/main");
  fs.writeFileSync(work, "new edits");
  expect(await save()).toMatchObject({ state: "failed" });
  expect(warn).toHaveBeenLastCalledWith("cloud.lane_backup_failed", expect.objectContaining({ phase: "branch_diverged", reason: "branch_dirty" }));
  expect(JSON.stringify(warn.mock.calls)).not.toContain("private");
}, windowsScaledTimeout(30_000));

it.each(["two_branches", "branch_staged", "branch_project_identity"] as const)(
  "keeps the lane unsaved and reports only the failed branch check (%s)", async (reason) => {
    const { cwd, git, save, warn, server, logs } = fixture();
    git("commit", "-qm", "local base", "--allow-empty");
    git("commit", "-qm", "lane work", "--allow-empty");
    git("switch", "-qc", "private-other", "HEAD^");
    if (reason === "two_branches") git("commit", "-qm", "other work", "--allow-empty");
    if (reason === "branch_staged") {
      const staged = path.join(cwd, "private-staged");
      fs.writeFileSync(staged, "private staged edit");
      git("add", "private-staged");
      fs.unlinkSync(staged);
    }
    const project = reason === "branch_project_identity" ? null : git("config", "--get", "remote.origin.url");
    const before = git("write-tree");
    expect(await save(project)).toMatchObject({ state: "failed" });
    const attributes = { operation: "lane", state: "failed", phase: "branch_diverged", reason, remoteHeads: "complete" };
    expect(warn).toHaveBeenCalledTimes(1);
    expect(warn).toHaveBeenCalledWith("cloud.lane_backup_failed", attributes);
    expect(logs).toEqual([{ message: "cloud.lane_backup_failed", attributes }]);
    expect(server.reports.at(-1)?.lanes).toContainEqual(expect.objectContaining({
      state: "failed", failurePhase: "branch_diverged", reason: expect.stringContaining("both have work"),
    }));
    expect(server.deleted).toEqual([]);
    expect(git("write-tree")).toBe(before);
    expect(JSON.stringify(warn.mock.calls)).not.toContain("private");
  }, windowsScaledTimeout(30_000),
);

it("keeps every warning and the previous copy through server caps and mixed failures without logging private data", async () => {
  const { cwd, save, server, warn, logs, capture } = fixture();
  const work = path.join(cwd, "private-work");
  fs.writeFileSync(work, "original");
  expect(await save()).toMatchObject({ state: "current" });
  const previous = [...server.rows.values()][0];
  fs.writeFileSync(work, "edited");
  const start = vi.spyOn(server.api, "startLaneBackup");
  for (const [code, reason] of [["backup_account_full", "server_account_cap"], ["backup_too_large", "server_payload_cap"], ["private-code", "http_413"]] as const) {
    start.mockRejectedValueOnce(new CloudApiError("private-error", code, 413));
    expect(await save()).toMatchObject({ state: "failed", failed: 1 });
    expect(warn).toHaveBeenLastCalledWith("cloud.lane_backup_failed", {
      operation: "lane", phase: "upload", state: "too_large", reason, remoteHeads: "complete", rootPatch: false,
    });
  }
  fs.writeFileSync(path.join(cwd, "private-ignored"), Buffer.alloc(3 * 1024 * 1024));
  start.mockRejectedValue(new CloudApiError("private-error", "private-code", 500));
  expect(await save()).toMatchObject({ state: "failed", failed: 2, ignoredFilesLeft: true });
  expect(server.reports.at(-1)?.lanes.map(row => [row.state, row.failurePhase])).toEqual([["failed", "upload"], ["too_large", undefined]]);
  expect(warn).toHaveBeenCalledTimes(5);
  expect(warn).toHaveBeenNthCalledWith(4, "cloud.lane_backup_failed", { operation: "lane", phase: "upload", state: "failed", reason: "server_error" });
  expect(warn).toHaveBeenNthCalledWith(5, "cloud.lane_backup_failed", { operation: "ignored", phase: "ignored", state: "too_large", reason: "ignored_file" });
  expect(logs).toEqual(warn.mock.calls.map(([message, attributes]) => ({ message, attributes })));
  expect(JSON.stringify([warn.mock.calls, logs])).not.toContain("private");
  expect(capture).not.toHaveBeenCalled();
  expect([...server.rows.values()][0]).toBe(previous);
  expect(server.deleted).toEqual([]);
}, windowsScaledTimeout(30_000));

it("keeps a staged cap separate from a read failure that prevents verifying ignored files", async () => {
  const { cwd, git, server, save, warn } = fixture();
  const work = path.join(cwd, "private-work");
  fs.writeFileSync(work, "staged");
  git("add", "private-work");
  fs.unlinkSync(work);
  vi.spyOn(server.api, "startLaneBackup").mockRejectedValueOnce(new CloudApiError("private", "backup_too_large", 413));
  expect(await save()).toMatchObject({ state: "failed", failed: 2 });
  expect(server.reports.at(-1)?.lanes.map(row => [row.state, row.failurePhase])).toEqual([["too_large", undefined], ["too_large", undefined]]);
  expect(warn).toHaveBeenLastCalledWith("cloud.lane_backup_failed", {
    operation: "lane", state: "too_large", phase: "staged", reason: "staged_limit",
  });
  git("restore", "--staged", "private-work");
  fs.writeFileSync(path.join(cwd, "private-ignored"), "private-content");
  git("update-ref", "-d", "refs/heads/main");
  expect(await save()).toMatchObject({ state: "failed", failed: 2, ignoredFilesLeft: true });
  expect(server.reports.at(-1)?.lanes.map(row => row.failurePhase)).toEqual(["read", "read"]);
  expect(warn).toHaveBeenLastCalledWith("cloud.lane_backup_failed", {
    operation: "ignored", state: "failed", phase: "read", reason: "work_unread",
  });
  expect(JSON.stringify(warn.mock.calls)).not.toContain("private");
}, windowsScaledTimeout(30_000));

it("stages negated untracked files inside an ignored directory without failing on the ignored parent", async () => {
  const { cwd, server, save } = fixture();
  fs.appendFileSync(path.join(cwd, ".gitignore"), "\ngenerated/*\n!generated/keep.txt\n");
  fs.mkdirSync(path.join(cwd, "generated"), { recursive: true });
  fs.writeFileSync(path.join(cwd, "generated/drop.txt"), "ignored");
  fs.writeFileSync(path.join(cwd, "generated/keep.txt"), "kept");
  expect(await save()).toMatchObject({ state: "current" });
  const gitPatch = server.rows.get("key-old/private-id")?.patch.toString("utf8") ?? "";
  expect(gitPatch).toContain("generated/keep.txt");
  expect(gitPatch).not.toContain("generated/drop.txt");
}, windowsScaledTimeout(30_000));
