import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { openFreshKvDb } from "../../../test/freshKvDb";
import { parseGitWorktreePorcelain } from "./gitWorktreePorcelain";
import { createLaneService } from "./laneService";
import type { LaneLifecycleEvent } from "../../../shared/types";
import { decodeActiveDayKeys } from "./laneUsageTombstone";
import { resolveAdeLayout } from "../../../shared/adeLayout";
import { createDeletedChatsService } from "../chat/deletedChats";
import { discardKeptChatFiles, findKeptChatTranscript } from "../chat/deletedChatFiles";

vi.mock("../git/git", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../git/git")>()),
  getHeadSha: vi.fn(),
  runGit: vi.fn(),
  runGitOrThrow: vi.fn(),
}));

import { getHeadSha, runGit, runGitOrThrow } from "../git/git";
// The child process a lane folder is removed in. A test that fakes a removal
// failing (a file Windows holds open) makes the child fail as well, so the
// in-process retry meets the same fault; every other test removes for real.
vi.mock("../shared/removeTreeOffProcess", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../shared/removeTreeOffProcess")>();
  return { removeTreeOffProcess: vi.fn(actual.removeTreeOffProcess) };
});
import { removeTreeOffProcess } from "../shared/removeTreeOffProcess";
const removeTreeForReal = vi.mocked(removeTreeOffProcess).getMockImplementation()!;

/**
 * The child fails for this one folder, until the end of the test. Background
 * removals an earlier test started still run, so only the folder is matched.
 */
function failTreeRemovalOf(folder: string, code: string): void {
  vi.mocked(removeTreeOffProcess).mockImplementation(async (target) =>
    path.resolve(target) === path.resolve(folder)
      ? Promise.reject(Object.assign(new Error(`${code}: could not remove ${folder}`), { code }))
      : removeTreeForReal(target));
}

afterEach(() => {
  vi.mocked(removeTreeOffProcess).mockImplementation(removeTreeForReal);
});

/**
 * A fixture repo root in the same path space real git reports from. `os.tmpdir()`
 * is a symlink on macOS, and these tests fabricate git's output from the paths
 * they build — git itself always answers with symlinks resolved, so an
 * unresolved fixture root would model something git never produces. Tests that
 * need a symlinked root build one explicitly.
 */
// Windows needs Developer Mode or admin rights for a directory symlink, but
// not for a junction. Node reads a junction as a symlink, as ADE sees one.
const DIRECTORY_LINK_TYPE = process.platform === "win32" ? "junction" : "dir";

function makeTempRepoRoot(prefix: string): string {
  return fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), prefix)));
}

/**
 * Git's own removal, which Windows never runs on a folder that exists: there
 * DAEX takes the folder away itself. Returns the way back.
 */
function forgeLinux(): () => void {
  const originalPlatform = process.platform;
  Object.defineProperty(process, "platform", { value: "linux", configurable: true });
  return () => Object.defineProperty(process, "platform", { value: originalPlatform, configurable: true });
}

function createLogger() {
  return {
    debug: () => {},
    info: () => {},
    warn: () => {},
    error: () => {},
  } as any;
}

/** Default stubs for `resolveCreateBranchRef` git probes. Limits `show-ref` to `daex/*` and `ade/*` lane branches so tests can still mock specific feature/upstream refs. */
function defaultLaneBranchGitStub(args: string[]): { exitCode: number; stdout: string; stderr: string } | null {
  if (args[0] === "check-ref-format" && args[1] === "--branch") {
    return { exitCode: 0, stdout: "", stderr: "" };
  }
  // Branch clash listing and git config (user.name, the placeholder marker).
  if (args[0] === "for-each-ref" && args.includes("refs/heads")) return { exitCode: 0, stdout: "", stderr: "" };
  if (args[0] === "config") return { exitCode: 1, stdout: "", stderr: "" };
  if (args[0] === "show-ref" && args[1] === "--verify" && args[2] === "--quiet") {
    const ref = args[3] ?? "";
    if (/^refs\/(?:heads|remotes\/origin)\/(?:daex|ade)\//.test(ref)) {
      return { exitCode: 1, stdout: "", stderr: "fatal: not a valid ref" };
    }
  }
  return null;
}

function makeLinearIssue() {
  return {
    id: "issue-1",
    identifier: "ABC-42",
    title: "Fix flaky sync run",
    description: "Occasional sync failure under load.",
    url: "https://linear.app/acme/issue/ABC-42/fix-flaky-sync-run",
    projectId: "project-1",
    projectSlug: "acme-platform",
    projectName: "Acme Platform",
    teamId: "team-1",
    teamKey: "ABC",
    teamName: "Platform",
    stateId: "state-1",
    stateName: "In Progress",
    stateType: "started",
    priority: 2,
    priorityLabel: "high" as const,
    labels: ["bug"],
    assigneeId: "user-1",
    assigneeName: "Taylor",
    creatorId: "creator-1",
    creatorName: "Alex",
    dueDate: null,
    estimate: null,
    createdAt: "2026-05-11T20:00:00.000Z",
    updatedAt: "2026-05-12T19:00:00.000Z",
  };
}

async function seedProjectAndStack(db: any, args: { projectId: string; repoRoot: string; parentBaseRef?: string }) {
  const now = "2026-03-11T12:00:00.000Z";
  db.run(
    "insert into projects(id, root_path, display_name, default_base_ref, created_at, last_opened_at) values (?, ?, ?, ?, ?, ?)",
    [args.projectId, args.repoRoot, "demo", "main", now, now],
  );
  db.run(
    `
      insert into lanes(
        id, project_id, name, description, lane_type, base_ref, branch_ref, worktree_path,
        attached_root_path, is_edit_protected, parent_lane_id, color, icon, tags_json, status, created_at, archived_at
      ) values (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    `,
    ["lane-main", args.projectId, "Main", null, "primary", "main", "main", path.join(args.repoRoot, "main"), null, 0, null, null, null, null, "active", now, null],
  );
  db.run(
    `
      insert into lanes(
        id, project_id, name, description, lane_type, base_ref, branch_ref, worktree_path,
        attached_root_path, is_edit_protected, parent_lane_id, color, icon, tags_json, status, created_at, archived_at
      ) values (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    `,
    ["lane-parent", args.projectId, "Parent", null, "worktree", args.parentBaseRef ?? "main", "feature/parent", path.join(args.repoRoot, "parent"), null, 0, "lane-main", null, null, null, "active", now, null],
  );
  db.run(
    `
      insert into lanes(
        id, project_id, name, description, lane_type, base_ref, branch_ref, worktree_path,
        attached_root_path, is_edit_protected, parent_lane_id, color, icon, tags_json, status, created_at, archived_at
      ) values (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    `,
    ["lane-child", args.projectId, "Child", null, "worktree", "feature/parent", "feature/child", path.join(args.repoRoot, "child"), null, 0, "lane-parent", null, null, null, "active", now, null],
  );
}

describe("laneService automatic lane identity", () => {
  beforeEach(() => {
    vi.mocked(getHeadSha).mockReset();
    vi.mocked(runGit).mockReset();
    vi.mocked(runGitOrThrow).mockReset();
  });

  it("serializes duplicate completions and renames the exact temporary branch once", async () => {
    const repoRoot = makeTempRepoRoot("ade-auto-lane-identity-");
    const db = await openFreshKvDb(path.join(repoRoot, "kv.sqlite"), createLogger());
    try {
      await seedProjectAndStack(db, { projectId: "proj-auto-identity", repoRoot });
      db.run("update lanes set name = ?, branch_ref = ? where id = ?", [
        "Naming Auto Created Lanes",
        "ade/1a2b3c4d",
        "lane-child",
      ]);
      let releaseRename!: () => void;
      const renameStarted = new Promise<void>((resolve) => {
        vi.mocked(runGit).mockImplementation(async (args: string[]) => {
          if (args[0] === "branch" && args[1] === "--show-current") {
            return { exitCode: 0, stdout: "ade/1a2b3c4d\n", stderr: "" };
          }
          if (args[0] === "rev-parse" && args.includes("@{upstream}")) {
            return { exitCode: 1, stdout: "", stderr: "" };
          }
          if (args[0] === "remote" && args[1] === "get-url") {
            return { exitCode: 2, stdout: "", stderr: "error: No such remote 'origin'" };
          }
          if (args[0] === "check-ref-format") return { exitCode: 0, stdout: "", stderr: "" };
          if (args[0] === "show-ref") return { exitCode: 1, stdout: "", stderr: "" };
          if (args[0] === "for-each-ref" || args[0] === "config") return { exitCode: args[0] === "config" ? 1 : 0, stdout: "", stderr: "" };
          if (args[0] === "branch" && args[1] === "-m") {
            resolve();
            await new Promise<void>((done) => { releaseRename = done; });
            return { exitCode: 0, stdout: "", stderr: "" };
          }
          throw new Error(`Unexpected git call: ${args.join(" ")}`);
        });
      });
      const identityUpdateBranchRefs: string[] = [];
      const service = createLaneService({
        db,
        projectRoot: repoRoot,
        projectId: "proj-auto-identity",
        defaultBaseRef: "main",
        worktreesDir: path.join(repoRoot, "worktrees"),
        onLifecycleEvent: (event) => {
          if (event.type !== "lane-branch-updated") return;
          const row = db.get<{ branch_ref: string }>(
            "select branch_ref from lanes where id = ?",
            ["lane-child"],
          );
          identityUpdateBranchRefs.push(row?.branch_ref ?? "");
        },
      });
      const mutation = {
        laneId: "lane-child",
        expectedLaneName: "Naming Auto Created Lanes",
        temporaryBranch: "ade/1a2b3c4d",
        laneTitle: "Naming Auto Created Lanes",
        branchFragment: "naming-auto-created-lanes",
      };

      const first = service.applyAutoLaneIdentity(mutation);
      await renameStarted;
      const duplicate = await service.applyAutoLaneIdentity(mutation);
      releaseRename();
      const completed = await first;

      expect(duplicate).toMatchObject({
        branchRenameOutcome: "skipped",
        reason: "identity_mutation_in_flight",
      });
      expect(completed).toMatchObject({
        branchRenameOutcome: "renamed",
        branchRef: "daex/naming-auto-created-lanes",
      });
      expect(vi.mocked(runGit).mock.calls.filter(([args]) => args[0] === "branch" && args[1] === "-m")).toHaveLength(1);
      expect(db.get("select branch_ref from lanes where id = ?", ["lane-child"])).toMatchObject({
        branch_ref: "daex/naming-auto-created-lanes",
      });
      expect(identityUpdateBranchRefs).toEqual(["daex/naming-auto-created-lanes"]);
    } finally {
      db.close();
      fs.rmSync(repoRoot, { recursive: true, force: true });
    }
  });

  it("completes the rename when git moved the branch but could not rewrite config", async () => {
    const repoRoot = makeTempRepoRoot("ade-auto-lane-identity-config-lock-");
    const db = await openFreshKvDb(path.join(repoRoot, "kv.sqlite"), createLogger());
    try {
      await seedProjectAndStack(db, { projectId: "proj-auto-identity-lock", repoRoot });
      db.run("update lanes set name = ?, branch_ref = ? where id = ?", [
        "Naming Auto Created Lanes",
        "ade/1a2b3c4d",
        "lane-child",
      ]);
      // git moves the ref and HEAD first, then fails to rewrite branch.<name>
      // behind a held .git/config.lock. The worktree is on the new name already.
      let moved = false;
      const newBranch = "daex/naming-auto-created-lanes";
      vi.mocked(runGit).mockImplementation(async (args: string[]) => {
        if (args[0] === "branch" && args[1] === "--show-current") {
          return { exitCode: 0, stdout: `${moved ? newBranch : "ade/1a2b3c4d"}\n`, stderr: "" };
        }
        if (args[0] === "rev-parse" && args.includes("@{upstream}")) return { exitCode: 1, stdout: "", stderr: "" };
        if (args[0] === "remote" && args[1] === "get-url") return { exitCode: 2, stdout: "", stderr: "error: No such remote 'origin'" };
        if (args[0] === "check-ref-format") return { exitCode: 0, stdout: "", stderr: "" };
        if (args[0] === "show-ref") {
          return args.includes(`refs/heads/${newBranch}`)
            ? { exitCode: 0, stdout: "", stderr: "" }
            : { exitCode: 1, stdout: "", stderr: "" };
        }
        if (args[0] === "for-each-ref") {
          return {
            exitCode: 0,
            stdout: moved ? `refs/heads/main\nrefs/heads/${newBranch}\n` : "refs/heads/main\nrefs/heads/ade/1a2b3c4d\n",
            stderr: "",
          };
        }
        if (args[0] === "config") return { exitCode: 1, stdout: "", stderr: "" };
        if (args[0] === "branch" && args[1] === "-m") {
          moved = true;
          return {
            exitCode: 128,
            stdout: "",
            stderr: "fatal: branch is renamed, but update of config-file failed",
          };
        }
        throw new Error(`Unexpected git call: ${args.join(" ")}`);
      });
      const service = createLaneService({
        db,
        projectRoot: repoRoot,
        projectId: "proj-auto-identity-lock",
        defaultBaseRef: "main",
        worktreesDir: path.join(repoRoot, "worktrees"),
      });

      const result = await service.applyAutoLaneIdentity({
        laneId: "lane-child",
        expectedLaneName: "Naming Auto Created Lanes",
        temporaryBranch: "ade/1a2b3c4d",
        laneTitle: "Naming Auto Created Lanes",
        branchFragment: "naming-auto-created-lanes",
      });

      expect(result).toMatchObject({
        branchRenameOutcome: "renamed",
        branchRef: newBranch,
      });
      expect(db.get("select branch_ref from lanes where id = ?", ["lane-child"])).toMatchObject({
        branch_ref: newBranch,
      });
    } finally {
      db.close();
      fs.rmSync(repoRoot, { recursive: true, force: true });
    }
  });

});

describe("laneService create", () => {
  beforeEach(() => {
    vi.mocked(getHeadSha).mockReset();
    vi.mocked(runGit).mockReset();
    vi.mocked(runGitOrThrow).mockReset();
  });

  it("does not let a concurrent list adopt a half-created worktree as a duplicate lane", async () => {
    const repoRoot = makeTempRepoRoot("ade-lane-service-create-race-");
    const db = await openFreshKvDb(path.join(repoRoot, "kv.sqlite"), createLogger());
    const now = "2026-03-11T12:00:00.000Z";

    // Hoisted so the finally can always release the gate and drain the create,
    // even if an assertion throws mid-test.
    let releaseWorktreeAdd: () => void = () => {};
    let createPromise: Promise<unknown> = Promise.resolve();

    try {
      db.run(
        "insert into projects(id, root_path, display_name, default_base_ref, created_at, last_opened_at) values (?, ?, ?, ?, ?, ?)",
        ["proj-create-race", repoRoot, "demo", "main", now, now],
      );
      db.run(
        `
          insert into lanes(
            id, project_id, name, description, lane_type, base_ref, branch_ref, worktree_path,
            attached_root_path, is_edit_protected, parent_lane_id, color, icon, tags_json, status, created_at, archived_at
          ) values (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
        `,
        ["lane-main", "proj-create-race", "Main", null, "primary", "main", "main", repoRoot, null, 1, null, null, null, null, "active", now, null],
      );

      // `git worktree list` reports a new worktree the moment `worktree add`
      // registers it, before checkout completes. Park the add on a gate so a
      // list() can run inside that window.
      let pendingWorktree: { path: string; branch: string } | null = null;
      const worktreeAddGate = new Promise<void>((resolve) => {
        releaseWorktreeAdd = resolve;
      });

      vi.mocked(runGitOrThrow).mockImplementation(async (args: string[]) => {
        if (args[0] === "worktree" && args[1] === "add") {
          pendingWorktree = { branch: args[3], path: args[4] };
          await worktreeAddGate;
          return { exitCode: 0, stdout: "", stderr: "" } as any;
        }
        if (args[0] === "worktree" && args[1] === "list") {
          const blocks = [`worktree ${repoRoot}\nbranch refs/heads/main`];
          if (pendingWorktree) {
            blocks.push(`worktree ${pendingWorktree.path}\nbranch refs/heads/${pendingWorktree.branch}`);
          }
          return { exitCode: 0, stdout: `${blocks.join("\n\n")}\n`, stderr: "" } as any;
        }
        throw new Error(`Unexpected git call: ${args.join(" ")}`);
      });

      vi.mocked(runGit).mockImplementation(async (args: string[]) => {
        const laneBranchGitStub = defaultLaneBranchGitStub(args);
        if (laneBranchGitStub) return laneBranchGitStub;
        if (args[0] === "rev-parse" && args[1] === "--symbolic-full-name" && args[2] === "HEAD") {
          return { exitCode: 0, stdout: "refs/heads/main\n", stderr: "" };
        }
        if (args[0] === "rev-parse" && args[1] === "--verify" && args[2] === "--quiet" && args[3] === "refs/heads/main^{commit}") {
          return { exitCode: 0, stdout: "sha-main\n", stderr: "" };
        }
        if (args[0] === "push" && args[1] === "-u") {
          return { exitCode: 0, stdout: "", stderr: "" };
        }
        if (args[0] === "status" && String(args[1]).startsWith("--porcelain")) {
          return { exitCode: 0, stdout: "", stderr: "" };
        }
        if (args[0] === "rev-list" && args[1] === "--left-right" && args[2] === "--count") {
          return { exitCode: 0, stdout: "0\t0\n", stderr: "" };
        }
        if (
          args[0] === "rev-parse"
          && args[1] === "--abbrev-ref"
          && args[2] === "--symbolic-full-name"
          && args[3] === "@{upstream}"
        ) {
          return { exitCode: 1, stdout: "", stderr: "fatal: no upstream configured" };
        }
        if (args[0] === "rev-parse" && args[1] === "--path-format=absolute" && args[2] === "--git-dir") {
          return { exitCode: 1, stdout: "", stderr: "fatal: no git dir" };
        }
        throw new Error(`Unexpected git call: ${args.join(" ")}`);
      });

      const service = createLaneService({
        db,
        projectRoot: repoRoot,
        projectId: "proj-create-race",
        defaultBaseRef: "main",
        worktreesDir: path.join(repoRoot, "worktrees"),
      });

      createPromise = service.create({ name: "Race lane", start: { from: "default", on: "local" } });
      await vi.waitFor(() => {
        expect(pendingWorktree).not.toBeNull();
      });

      // List while the create's checkout is still running: recovery must not
      // adopt the pending worktree.
      const lanesDuringCreate = await service.list({ includeStatus: false });
      expect(lanesDuringCreate.some((lane) => lane.worktreePath === pendingWorktree!.path)).toBe(false);

      releaseWorktreeAdd();
      const lane = (await createPromise) as { id: string; worktreePath: string };

      const lanesAfterCreate = await service.list({ includeStatus: false });
      const lanesOnPath = lanesAfterCreate.filter((entry) => entry.worktreePath === lane.worktreePath);
      expect(lanesOnPath.map((entry) => entry.id)).toEqual([lane.id]);
    } finally {
      // Always release the gate and drain the create so an assertion failure
      // before line 777 cannot leave `createPromise` blocked and hang CI.
      releaseWorktreeAdd();
      await Promise.resolve(createPromise).catch(() => undefined);
      db.close();
      fs.rmSync(repoRoot, { recursive: true, force: true });
    }
  });

});

describe("laneService list repairs", () => {
  beforeEach(() => {
    vi.mocked(getHeadSha).mockReset();
    vi.mocked(runGit).mockReset();
    vi.mocked(runGitOrThrow).mockReset();
  });

  it("dedupes duplicate lane rows sharing a managed worktree, keeping the creator row", async () => {
    const repoRoot = makeTempRepoRoot("ade-lane-service-repair-dup-");
    const db = await openFreshKvDb(path.join(repoRoot, "kv.sqlite"), createLogger());
    const worktreesDir = path.join(repoRoot, "worktrees");
    const sharedWorktreePath = path.join(worktreesDir, "claude-pre-launch-review-ba241a46");
    // The creator row's id matches the suffix embedded in the worktree dir name.
    const keeperId = "ba241a46-0000-4000-8000-000000000001";
    // The adoption artifact raced in first, so created_at alone would keep the wrong row.
    const artifactId = "f2862e51-0000-4000-8000-000000000002";

    try {
      db.run(
        "insert into projects(id, root_path, display_name, default_base_ref, created_at, last_opened_at) values (?, ?, ?, ?, ?, ?)",
        ["proj-repair-dup", repoRoot, "demo", "main", "2026-06-11T17:41:00.000Z", "2026-06-11T17:41:00.000Z"],
      );
      const insertLane = `
        insert into lanes(
          id, project_id, name, description, lane_type, base_ref, branch_ref, worktree_path,
          attached_root_path, is_edit_protected, parent_lane_id, color, icon, tags_json, status, created_at, archived_at
        ) values (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
      `;
      db.run(insertLane, ["lane-main", "proj-repair-dup", "Main", null, "primary", "main", "main", repoRoot, null, 1, null, null, null, null, "active", "2026-06-11T17:41:00.000Z", null]);
      db.run(insertLane, [artifactId, "proj-repair-dup", "claude pre launch review", null, "worktree", "main", "ade/claude-pre-launch-review-ba241a46", sharedWorktreePath, null, 0, null, null, null, null, "active", "2026-06-11T17:41:33.000Z", null]);
      db.run(insertLane, [keeperId, "proj-repair-dup", "claude pre-launch review", null, "worktree", "main", "ade/claude-pre-launch-review-ba241a46", sharedWorktreePath, null, 0, null, null, null, null, "active", "2026-06-11T17:41:33.933Z", null]);
      // Work that landed on the duplicate must survive the dedupe.
      db.run(insertLane, ["lane-dup-child", "proj-repair-dup", "Child of duplicate", null, "worktree", "ade/claude-pre-launch-review-ba241a46", "ade/dup-child", path.join(worktreesDir, "dup-child-11112222"), null, 0, artifactId, null, null, null, "active", "2026-06-11T18:00:00.000Z", null]);
      db.run(
        `
          insert into terminal_sessions(id, lane_id, title, started_at, transcript_path, status)
          values (?, ?, ?, ?, ?, ?)
        `,
        ["session-on-dup", artifactId, "shell", "2026-06-11T17:50:00.000Z", "/tmp/transcript.jsonl", "running"],
      );
      // A Linear issue link the user attached while the duplicate (artifact)
      // row was the one surfaced in the Lanes tab must survive onto the keeper.
      // `referenced` is a different role than the keeper's `worked` for the same
      // issue, so it must be preserved (role-aware dedupe), while a same-role
      // collision is dropped.
      const insertLink = `
        insert into lane_linear_issue_links(
          id, project_id, lane_id, issue_id, issue_json, role, source, created_at, updated_at
        ) values (?, ?, ?, ?, ?, ?, ?, ?, ?)
      `;
      db.run(insertLink, ["link-keeper-worked", "proj-repair-dup", keeperId, "ISS-99", "{}", "worked", "chat_attach", "2026-06-11T17:54:00.000Z", "2026-06-11T17:54:00.000Z"]);
      db.run(insertLink, ["link-dup-referenced", "proj-repair-dup", artifactId, "ISS-99", "{}", "referenced", "chat_attach", "2026-06-11T17:55:00.000Z", "2026-06-11T17:55:00.000Z"]);
      db.run(insertLink, ["link-dup-worked-dupe", "proj-repair-dup", artifactId, "ISS-99", "{}", "worked", "chat_attach", "2026-06-11T17:56:00.000Z", "2026-06-11T17:56:00.000Z"]);
      // A session-scoped Linear issue attached directly to the duplicate lane
      // must move to the keeper, not be cascade-deleted.
      db.run(
        `
          insert into session_linear_issues(
            id, project_id, session_id, lane_id, issue_id, issue_json, role, source, created_at, updated_at
          ) values (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
        `,
        ["sess-link-on-dup", "proj-repair-dup", "session-on-dup", artifactId, "ISS-77", "{}", "worked", "chat_attach", "2026-06-11T17:57:00.000Z", "2026-06-11T17:57:00.000Z"],
      );
      db.run(
        `
          insert into session_github_issues(
            id, project_id, session_id, lane_id, issue_id, issue_json, role, source, created_at, updated_at
          ) values (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
        `,
        ["sess-gh-link-on-dup", "proj-repair-dup", "session-on-dup", artifactId, "acme/ade#42", "{}", "worked", "chat_attach", "2026-06-11T17:57:30.000Z", "2026-06-11T17:57:30.000Z"],
      );
      db.run(
        `
          insert into lane_branch_profiles(
            id, project_id, lane_id, branch_ref, normalized_branch_ref, base_ref,
            parent_lane_id, source_branch_ref, created_at, updated_at, last_checked_out_at
          ) values (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
        `,
        ["profile-on-dup", "proj-repair-dup", artifactId, "ade/dup-switched", "ade/dup-switched", "main", null, null, "2026-06-11T17:58:00.000Z", "2026-06-11T17:58:00.000Z", "2026-06-11T17:58:00.000Z"],
      );

      vi.mocked(runGitOrThrow).mockImplementation(async (args: string[]) => {
        if (args[0] === "worktree" && args[1] === "list") {
          return { exitCode: 0, stdout: "", stderr: "" } as any;
        }
        throw new Error(`Unexpected git call: ${args.join(" ")}`);
      });
      vi.mocked(runGit).mockImplementation(async (args: string[]) => {
        const laneBranchGitStub = defaultLaneBranchGitStub(args);
        if (laneBranchGitStub) return laneBranchGitStub;
        if (args[0] === "rev-parse" && args[1] === "--symbolic-full-name" && args[2] === "HEAD") {
          return { exitCode: 0, stdout: "refs/heads/main\n", stderr: "" };
        }
        throw new Error(`Unexpected git call: ${args.join(" ")}`);
      });

      const service = createLaneService({
        db,
        projectRoot: repoRoot,
        projectId: "proj-repair-dup",
        defaultBaseRef: "main",
        worktreesDir,
      });

      const lanes = await service.list({ includeStatus: false });

      const sharedPathLanes = lanes.filter((lane) => lane.worktreePath === sharedWorktreePath);
      expect(sharedPathLanes.map((lane) => lane.id)).toEqual([keeperId]);
      expect(lanes.some((lane) => lane.id === artifactId)).toBe(false);
      expect(
        db.get<{ lane_id: string }>("select lane_id from terminal_sessions where id = ?", ["session-on-dup"])?.lane_id,
      ).toBe(keeperId);
      // The differently-roled link survives on the keeper; the same-role
      // collision is dropped (keeper's own `worked` wins). The keeper ends up
      // with exactly one `worked` and one `referenced` row for the issue.
      const keeperLinks = db.all<{ id: string; role: string }>(
        "select id, role from lane_linear_issue_links where lane_id = ? and issue_id = ? order by role",
        [keeperId, "ISS-99"],
      );
      expect(keeperLinks.map((r) => r.role)).toEqual(["referenced", "worked"]);
      expect(db.get<{ id: string }>("select id from lane_linear_issue_links where id = ?", ["link-dup-worked-dupe"])).toBeNull();
      // The session-scoped Linear issue moved to the keeper instead of being deleted.
      expect(
        db.get<{ lane_id: string }>("select lane_id from session_linear_issues where id = ?", ["sess-link-on-dup"])?.lane_id,
      ).toBe(keeperId);
      expect(
        db.get<{ lane_id: string }>("select lane_id from session_github_issues where id = ?", ["sess-gh-link-on-dup"])?.lane_id,
      ).toBe(keeperId);
      expect(
        db.get<{ lane_id: string }>("select lane_id from lane_branch_profiles where id = ?", ["profile-on-dup"])?.lane_id,
      ).toBe(keeperId);
    } finally {
      db.close();
      fs.rmSync(repoRoot, { recursive: true, force: true });
    }
  });
});

describe("laneService list cache invalidation", () => {
  beforeEach(() => {
    vi.mocked(getHeadSha).mockReset();
    vi.mocked(runGit).mockReset();
    vi.mocked(runGitOrThrow).mockReset();
  });

  it("does not cache a build whose rows were read before a mid-build invalidation", async () => {
    const repoRoot = makeTempRepoRoot("ade-lane-service-list-cache-epoch-");
    const db = await openFreshKvDb(path.join(repoRoot, "kv.sqlite"), createLogger());
    const now = "2026-03-11T12:00:00.000Z";
    const alphaPath = path.join(repoRoot, "alpha");
    const betaPath = path.join(repoRoot, "beta");

    try {
      db.run(
        "insert into projects(id, root_path, display_name, default_base_ref, created_at, last_opened_at) values (?, ?, ?, ?, ?, ?)",
        ["proj-list-cache-epoch", repoRoot, "demo", "main", now, now],
      );
      const insertLane = `
        insert into lanes(
          id, project_id, name, description, lane_type, base_ref, branch_ref, worktree_path,
          attached_root_path, is_edit_protected, parent_lane_id, color, icon, tags_json, status, created_at, archived_at
        ) values (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
      `;
      db.run(insertLane, ["lane-main", "proj-list-cache-epoch", "Main", null, "primary", "main", "main", repoRoot, null, 1, null, null, null, null, "active", now, null]);
      db.run(insertLane, ["lane-alpha", "proj-list-cache-epoch", "Alpha", null, "worktree", "main", "feature/alpha", alphaPath, null, 0, null, null, null, null, "active", now, null]);
      db.run(insertLane, ["lane-beta", "proj-list-cache-epoch", "Beta", null, "worktree", "main", "feature/beta", betaPath, null, 0, null, null, null, null, "active", now, null]);

      // The first build parks here — after it has read its lane rows, before it
      // writes the cache — so the test can land a deletion inside the window.
      let reachedStatusProbe!: () => void;
      const statusProbeReached = new Promise<void>((resolve) => { reachedStatusProbe = resolve; });
      let releaseStatusProbe!: () => void;
      const statusProbeGate = new Promise<void>((resolve) => { releaseStatusProbe = resolve; });
      let gateArmed = true;

      vi.mocked(runGitOrThrow).mockImplementation(async (args: string[]) => {
        if (args[0] === "worktree" && args[1] === "list") return { exitCode: 0, stdout: "", stderr: "" } as any;
        throw new Error(`Unexpected git call: ${args.join(" ")}`);
      });
      vi.mocked(runGit).mockImplementation(async (args: string[], opts?: { cwd?: string }) => {
        const laneBranchGitStub = defaultLaneBranchGitStub(args);
        if (laneBranchGitStub) return laneBranchGitStub;
        const cwd = opts?.cwd ?? repoRoot;
        if (args[0] === "worktree" && args[1] === "list") return { exitCode: 0, stdout: "", stderr: "" };
        if (args[0] === "rev-parse" && args[1] === "--symbolic-full-name" && args[2] === "HEAD") {
          return { exitCode: 0, stdout: "refs/heads/main\n", stderr: "" };
        }
        if (args[0] === "rev-parse" && args[1] === "--path-format=absolute" && args[2] === "--show-toplevel") {
          if (cwd === alphaPath && gateArmed) {
            gateArmed = false;
            reachedStatusProbe();
            await statusProbeGate;
          }
          return { exitCode: 0, stdout: `${cwd}\n`, stderr: "" };
        }
        if (args[0] === "rev-parse" && args[1] === "--verify") return { exitCode: 1, stdout: "", stderr: "" };
        if (args[0] === "status") return { exitCode: 0, stdout: "", stderr: "" };
        if (args[0] === "rev-list" && args[1] === "--left-right") return { exitCode: 0, stdout: "0\t0\n", stderr: "" };
        if (args[0] === "rev-parse" && args[1] === "--abbrev-ref" && args.includes("@{upstream}")) {
          return { exitCode: 1, stdout: "", stderr: "" };
        }
        if (args[0] === "rev-parse" && args[1] === "--path-format=absolute" && args[2] === "--git-dir") {
          return { exitCode: 1, stdout: "", stderr: "" };
        }
        throw new Error(`Unexpected git call: ${args.join(" ")}`);
      });

      const service = createLaneService({
        db,
        projectRoot: repoRoot,
        projectId: "proj-list-cache-epoch",
        defaultBaseRef: "main",
        worktreesDir: path.join(repoRoot, "worktrees"),
      });

      const firstList = service.list({ includeStatus: true });
      await statusProbeReached;

      // What `delete` does to the database, minus the worktree teardown: drop
      // the lane row, then invalidate.
      db.run("delete from lanes where id = ?", ["lane-alpha"]);
      service.invalidateListCache();

      releaseStatusProbe();
      const before = await firstList;
      // Sanity: the parked build really did read its rows before the delete, so
      // the window this test is about actually opened.
      expect(before.map((lane) => lane.id)).toContain("lane-alpha");

      const after = await service.list({ includeStatus: true });
      expect(after.map((lane) => lane.id)).not.toContain("lane-alpha");
    } finally {
      db.close();
      fs.rmSync(repoRoot, { recursive: true, force: true });
    }
  });
});

describe("laneService worktree reconcile", () => {
  const INSERT_LANE = `
    insert into lanes(
      id, project_id, name, description, lane_type, base_ref, branch_ref, worktree_path,
      attached_root_path, is_edit_protected, parent_lane_id, color, icon, tags_json, status, created_at, archived_at
    ) values (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
  `;
  const NOW = "2026-08-01T12:00:00.000Z";

  beforeEach(() => {
    vi.mocked(getHeadSha).mockReset();
    vi.mocked(runGit).mockReset();
    vi.mocked(runGitOrThrow).mockReset();
  });

  async function makeProject(projectId: string, prefix: string) {
    // Resolved, because that is the only kind of path real git ever reports and
    // these fixtures stand in for its output. `os.tmpdir()` is itself a symlink
    // on macOS, so without this the fixtures would sit in a path space git
    // never produces.
    const repoRoot = makeTempRepoRoot(prefix);
    const db = await openFreshKvDb(path.join(repoRoot, "kv.sqlite"), createLogger());
    db.run(
      "insert into projects(id, root_path, display_name, default_base_ref, created_at, last_opened_at) values (?, ?, ?, ?, ?, ?)",
      [projectId, repoRoot, "demo", "main", NOW, NOW],
    );
    db.run(INSERT_LANE, ["lane-main", projectId, "Main", null, "primary", "main", "main", repoRoot, null, 1, null, null, null, null, "active", NOW, null]);
    return { db, repoRoot, worktreesDir: path.join(repoRoot, ".ade", "worktrees") };
  }

  function porcelain(entries: Array<{ path: string; branch?: string; bare?: boolean; prunable?: string }>): string {
    return entries
      .map((entry) =>
        [
          `worktree ${entry.path}`,
          "HEAD 1111111",
          ...(entry.bare ? ["bare"] : []),
          ...(entry.branch ? [`branch refs/heads/${entry.branch}`] : []),
          ...(entry.prunable ? [`prunable ${entry.prunable}`] : []),
          "",
        ].join("\n"),
      )
      .join("\n");
  }

  /**
   * `git worktree list` plus the one-shot ownership probe are the only git calls
   * a statusless lane list needs. Real git answers both `--show-toplevel` and
   * `--git-common-dir` with symlinks resolved no matter which spelling of the
   * cwd it was handed, so the stub resolves `opts.cwd` the same way.
   * `commonDir` defaults to the project's own `.git`: a root checkout, which
   * owns every worktree of the repository. Pass a directory outside the project
   * root to model a project whose root is itself a linked worktree.
   */
  function stubGit(listWorktrees: () => string | Error, commonDir?: string) {
    const resolvedCwd = (cwd: unknown) => {
      const raw = String(cwd ?? "");
      try {
        return fs.realpathSync(raw);
      } catch {
        return raw;
      }
    };
    vi.mocked(runGit).mockImplementation(async (args: string[], opts?: { cwd?: string }) => {
      const laneBranchGitStub = defaultLaneBranchGitStub(args);
      if (laneBranchGitStub) return laneBranchGitStub;
      if (args[0] === "rev-parse" && args[1] === "--symbolic-full-name" && args[2] === "HEAD") {
        return { exitCode: 0, stdout: "refs/heads/main\n", stderr: "" };
      }
      if (args[0] === "rev-parse" && args[1] === "--path-format=absolute") {
        const topLevel = resolvedCwd(opts?.cwd);
        const resolvedCommonDir = commonDir ?? path.join(topLevel, ".git");
        const lines = args.slice(2).map((flag) => (flag === "--show-toplevel" ? topLevel : resolvedCommonDir));
        if (!lines.length) throw new Error(`Unexpected git call: ${args.join(" ")}`);
        return { exitCode: 0, stdout: `${lines.join("\n")}\n`, stderr: "" };
      }
      throw new Error(`Unexpected git call: ${args.join(" ")}`);
    });
    vi.mocked(runGitOrThrow).mockImplementation(async (args: string[]) => {
      if (args[0] === "worktree" && args[1] === "list") {
        const result = listWorktrees();
        if (result instanceof Error) throw result;
        return result as any;
      }
      throw new Error(`Unexpected git call: ${args.join(" ")}`);
    });
  }

  it("adopts every git worktree as a lane, wherever it lives, and skips prunable ones", async () => {
    const { db, repoRoot, worktreesDir } = await makeProject("proj-adopt-all", "ade-lane-adopt-all-");
    const externalPath = path.resolve(path.join(repoRoot, "..", "external-checkout"));
    const managedPath = path.join(worktreesDir, "managed-1234abcd");
    const prunablePath = path.resolve(path.join(repoRoot, "..", "already-gone"));
    try {
      stubGit(() =>
        porcelain([
          { path: repoRoot, branch: "main" },
          { path: externalPath, branch: "feature/external" },
          { path: managedPath, branch: "ade/managed-1234abcd" },
          { path: prunablePath, branch: "feature/gone", prunable: "gitdir file points to non-existent location" },
        ]),
      );

      const service = createLaneService({
        db,
        projectRoot: repoRoot,
        projectId: "proj-adopt-all",
        defaultBaseRef: "main",
        worktreesDir,
      });

      const lanes = await service.list({ includeStatus: false });

      expect(lanes.find((lane) => lane.branchRef === "feature/external")).toMatchObject({
        laneType: "worktree",
        baseRef: "main",
        worktreePath: externalPath,
      });
      expect(lanes.find((lane) => lane.branchRef === "ade/managed-1234abcd")).toMatchObject({
        laneType: "worktree",
        worktreePath: managedPath,
      });
      // Prunable worktrees are already half-gone; adopting one would resurrect
      // a lane that the next `git worktree prune` deletes.
      expect(lanes.some((lane) => lane.branchRef === "feature/gone")).toBe(false);
      // The repository root stays the primary lane and is never adopted twice.
      expect(lanes.filter((lane) => lane.worktreePath === repoRoot)).toHaveLength(1);
    } finally {
      db.close();
      fs.rmSync(repoRoot, { recursive: true, force: true });
    }
  });

  // A project can be rooted at a linked worktree — WorktreeOpenDialog's "Open as
  // a separate project instead", plus grandfathered projects. `git worktree list`
  // run from there reports the whole repository, so an unscoped adopt would give
  // this project lane rows for the main checkout and every sibling project's
  // worktree — and a lane row is what the delete rails check before removing a
  // folder.
  it("adopts nothing outside its own .ade/worktrees when the project root is itself a linked worktree", async () => {
    const { db, repoRoot, worktreesDir } = await makeProject("proj-linked-root", "ade-lane-linked-root-");
    const mainCheckout = path.resolve(path.join(repoRoot, "..", "main-checkout"));
    const siblingProject = path.resolve(path.join(repoRoot, "..", "sibling-project"));
    const ownManagedPath = path.join(worktreesDir, "own-1234abcd");
    try {
      stubGit(
        () =>
          porcelain([
            { path: mainCheckout, branch: "main" },
            { path: repoRoot, branch: "feature/this-project" },
            { path: siblingProject, branch: "feature/sibling" },
            { path: ownManagedPath, branch: "ade/own-1234abcd" },
          ]),
        path.join(mainCheckout, ".git"),
      );

      const service = createLaneService({
        db,
        projectRoot: repoRoot,
        projectId: "proj-linked-root",
        defaultBaseRef: "main",
        worktreesDir,
      });

      const lanes = await service.list({ includeStatus: false });

      expect(lanes.find((lane) => lane.branchRef === "ade/own-1234abcd")).toMatchObject({
        laneType: "worktree",
        worktreePath: ownManagedPath,
      });
      expect(lanes.some((lane) => lane.worktreePath === mainCheckout)).toBe(false);
      expect(lanes.some((lane) => lane.worktreePath === siblingProject)).toBe(false);
      expect(lanes.some((lane) => lane.branchRef === "feature/sibling")).toBe(false);
    } finally {
      db.close();
      fs.rmSync(repoRoot, { recursive: true, force: true });
    }
  });

  // The mirror image: the repo-wide listing does not speak for paths this
  // project does not own, so it must not be used to declare their rows vanished.
  it("does not reap a lane whose worktree lies outside its own .ade/worktrees when rooted at a linked worktree", async () => {
    const { db, repoRoot, worktreesDir } = await makeProject("proj-linked-reap", "ade-lane-linked-reap-");
    const mainCheckout = path.resolve(path.join(repoRoot, "..", "main-checkout"));
    const foreignPath = path.resolve(path.join(repoRoot, "..", "someone-elses-worktree"));
    const ownGonePath = path.join(worktreesDir, "own-gone-aaaabbbb");
    try {
      db.run(INSERT_LANE, ["lane-foreign", "proj-linked-reap", "Foreign", null, "worktree", "main", "ade/foreign", foreignPath, null, 0, null, null, null, null, "active", NOW, null]);
      db.run(INSERT_LANE, ["lane-own-gone", "proj-linked-reap", "Own gone", null, "worktree", "main", "ade/own-gone", ownGonePath, null, 0, null, null, null, null, "active", NOW, null]);
      stubGit(
        () => porcelain([{ path: mainCheckout, branch: "main" }, { path: repoRoot, branch: "feature/this-project" }]),
        path.join(mainCheckout, ".git"),
      );

      const service = createLaneService({
        db,
        projectRoot: repoRoot,
        projectId: "proj-linked-reap",
        defaultBaseRef: "main",
        worktreesDir,
      });

      const lanes = await service.list({ includeStatus: false });

      expect(lanes.some((lane) => lane.id === "lane-foreign")).toBe(true);
      expect(db.get("select id from lanes where id = ?", ["lane-foreign"])).toMatchObject({ id: "lane-foreign" });
      // A lane this project does own is still reaped normally.
      expect(lanes.some((lane) => lane.id === "lane-own-gone")).toBe(false);
    } finally {
      db.close();
      fs.rmSync(repoRoot, { recursive: true, force: true });
    }
  });

  // git answers every path question with symlinks already resolved, while ADE
  // holds whatever the user picked — routinely a symlinked parent such as
  // `~/Projects` pointing at an external volume. Comparing the two spellings
  // directly made the ownership probe read the repo's own checkout as foreign,
  // scoping the project down to `managed-only` and then failing even that test,
  // so adoption and reaping both went silently dead for the whole project.
  it("adopts and reaps through a symlinked project root", async () => {
    const projectId = "proj-symlink-root";
    const realBase = makeTempRepoRoot("ade-lane-symlink-real-");
    const linkHome = makeTempRepoRoot("ade-lane-symlink-link-");
    const linkBase = path.join(linkHome, "projects");
    fs.symlinkSync(realBase, linkBase, DIRECTORY_LINK_TYPE);

    const realRoot = path.join(realBase, "repo");
    // Every path ADE is configured with goes through the symlink.
    const linkRoot = path.join(linkBase, "repo");
    const linkWorktreesDir = path.join(linkRoot, ".ade", "worktrees");
    const realManaged = path.join(realRoot, ".ade", "worktrees", "adopted-1234abcd");
    const realExternal = path.join(realBase, "external-checkout");
    // A lane row written before the fix, spelled through the symlink, whose
    // folder is gone from both git and disk.
    const linkGone = path.join(linkWorktreesDir, "gone-aaaabbbb");

    fs.mkdirSync(realManaged, { recursive: true });
    fs.mkdirSync(realExternal, { recursive: true });

    const db = await openFreshKvDb(path.join(realRoot, "kv.sqlite"), createLogger());
    try {
      db.run(
        "insert into projects(id, root_path, display_name, default_base_ref, created_at, last_opened_at) values (?, ?, ?, ?, ?, ?)",
        [projectId, linkRoot, "demo", "main", NOW, NOW],
      );
      db.run(INSERT_LANE, ["lane-main", projectId, "Main", null, "primary", "main", "main", linkRoot, null, 1, null, null, null, null, "active", NOW, null]);
      db.run(INSERT_LANE, ["lane-gone", projectId, "Gone", null, "worktree", "main", "ade/gone", linkGone, null, 0, null, null, null, null, "active", NOW, null]);

      stubGit(() =>
        porcelain([
          { path: realRoot, branch: "main" },
          { path: realManaged, branch: "ade/adopted-1234abcd" },
          { path: realExternal, branch: "feature/external" },
        ]),
      );

      const service = createLaneService({
        db,
        projectRoot: linkRoot,
        projectId,
        defaultBaseRef: "main",
        worktreesDir: linkWorktreesDir,
      });

      const lanes = await service.list({ includeStatus: false });

      // `repository` scope, so a worktree outside `.ade/worktrees` is adopted too.
      expect(lanes.find((lane) => lane.branchRef === "ade/adopted-1234abcd")).toMatchObject({
        laneType: "worktree",
        worktreePath: realManaged,
      });
      expect(lanes.find((lane) => lane.branchRef === "feature/external")).toMatchObject({
        laneType: "worktree",
        worktreePath: realExternal,
      });
      expect(lanes.some((lane) => lane.id === "lane-gone")).toBe(false);
      expect(db.get("select id from lanes where id = ?", ["lane-gone"])).toBeNull();
      // The repository's own checkout stays the single primary lane under both
      // of its spellings — resolving paths must not stop excluding it.
      expect(lanes.filter((lane) => lane.worktreePath === realRoot || lane.worktreePath === linkRoot)).toHaveLength(1);
      expect(lanes.filter((lane) => lane.laneType === "primary")).toHaveLength(1);
    } finally {
      db.close();
      fs.rmSync(linkHome, { recursive: true, force: true });
      fs.rmSync(realBase, { recursive: true, force: true });
    }
  });

  it("removes a lane whose worktree is gone from both git and disk, purging its sessions", async () => {
    const { db, repoRoot, worktreesDir } = await makeProject("proj-reap", "ade-lane-reap-");
    const gonePath = path.join(worktreesDir, "gone-aaaabbbb");
    const lifecycleEvents: any[] = [];
    try {
      db.run(INSERT_LANE, ["lane-gone", "proj-reap", "Gone", null, "worktree", "main", "ade/gone", gonePath, null, 0, null, null, null, null, "active", NOW, null]);
      db.run(
        "insert into claude_sessions(session_id, lane_id, title, created_at, updated_at) values (?, ?, ?, ?, ?)",
        ["chat-gone", "lane-gone", "Chat in the removed lane", NOW, NOW],
      );
      db.run(
        "insert into terminal_sessions(id, lane_id, title, status, started_at, transcript_path) values (?, ?, ?, 'exited', ?, ?)",
        ["pty-gone", "lane-gone", "Terminal in the removed lane", NOW, "/tmp/gone.log"],
      );
      stubGit(() => porcelain([{ path: repoRoot, branch: "main" }]));

      const service = createLaneService({
        db,
        projectRoot: repoRoot,
        projectId: "proj-reap",
        defaultBaseRef: "main",
        worktreesDir,
        onLifecycleEvent: (event) => lifecycleEvents.push(event),
      });

      const lanes = await service.list({ includeStatus: false });

      expect(lanes.some((lane) => lane.id === "lane-gone")).toBe(false);
      expect(db.get("select id from lanes where id = ?", ["lane-gone"])).toBeNull();
      expect(db.get("select session_id from claude_sessions where session_id = ?", ["chat-gone"])).toBeNull();
      expect(db.get("select id from terminal_sessions where id = ?", ["pty-gone"])).toBeNull();
      expect(lifecycleEvents).toContainEqual(
        expect.objectContaining({ type: "lane-deleted", laneId: "lane-gone" }),
      );
    } finally {
      db.close();
      fs.rmSync(repoRoot, { recursive: true, force: true });
    }
  });

  // The reap deletes the same rows a user-initiated delete does, so it owes the
  // same file cleanup: without it every proof file the lane wrote is orphaned on
  // disk with no row left pointing at it.
  it("keeps a lane when only one of the two signals says the worktree is gone", async () => {
    const { db, repoRoot, worktreesDir } = await makeProject("proj-reap-partial", "ade-lane-reap-partial-");
    const onDiskPath = path.join(worktreesDir, "on-disk-aaaabbbb");
    const registeredPath = path.join(worktreesDir, "registered-ccccdddd");
    try {
      // Directory still on disk, but git no longer registers it.
      fs.mkdirSync(onDiskPath, { recursive: true });
      db.run(INSERT_LANE, ["lane-on-disk", "proj-reap-partial", "On disk", null, "worktree", "main", "ade/on-disk", onDiskPath, null, 0, null, null, null, null, "active", NOW, null]);
      // Registered by git (as prunable), but the directory is gone.
      db.run(INSERT_LANE, ["lane-registered", "proj-reap-partial", "Registered", null, "worktree", "main", "ade/registered", registeredPath, null, 0, null, null, null, null, "active", NOW, null]);
      stubGit(() =>
        porcelain([
          { path: repoRoot, branch: "main" },
          { path: registeredPath, branch: "ade/registered", prunable: "gitdir file points to non-existent location" },
        ]),
      );

      const service = createLaneService({
        db,
        projectRoot: repoRoot,
        projectId: "proj-reap-partial",
        defaultBaseRef: "main",
        worktreesDir,
      });

      const lanes = await service.list({ includeStatus: false });

      expect(lanes.map((lane) => lane.id)).toEqual(expect.arrayContaining(["lane-on-disk", "lane-registered"]));
    } finally {
      db.close();
      fs.rmSync(repoRoot, { recursive: true, force: true });
    }
  });

  it("never removes lanes when git worktree list fails", async () => {
    const { db, repoRoot, worktreesDir } = await makeProject("proj-reap-git-fail", "ade-lane-reap-git-fail-");
    try {
      db.run(INSERT_LANE, ["lane-a", "proj-reap-git-fail", "A", null, "worktree", "main", "ade/a", path.join(worktreesDir, "a-11112222"), null, 0, null, null, null, null, "active", NOW, null]);
      db.run(INSERT_LANE, ["lane-b", "proj-reap-git-fail", "B", null, "worktree", "main", "ade/b", path.join(worktreesDir, "b-33334444"), null, 0, null, null, null, null, "active", NOW, null]);
      stubGit(() => new Error("fatal: not a git repository"));

      const service = createLaneService({
        db,
        projectRoot: repoRoot,
        projectId: "proj-reap-git-fail",
        defaultBaseRef: "main",
        worktreesDir,
      });

      const lanes = await service.list({ includeStatus: false });

      expect(lanes.map((lane) => lane.id).sort()).toEqual(["lane-a", "lane-b", "lane-main"]);
    } finally {
      db.close();
      fs.rmSync(repoRoot, { recursive: true, force: true });
    }
  });

  it("never removes an archived lane whose folder was reclaimed on purpose", async () => {
    const { db, repoRoot, worktreesDir } = await makeProject("proj-reap-archived", "ade-lane-reap-archived-");
    try {
      db.run(INSERT_LANE, [
        "lane-reclaimed", "proj-reap-archived", "Reclaimed", null, "worktree", "main", "ade/reclaimed",
        path.join(worktreesDir, "reclaimed-aaaabbbb"), null, 0, null, null, null, null, "archived", NOW, NOW,
      ]);
      stubGit(() => porcelain([{ path: repoRoot, branch: "main" }]));

      const service = createLaneService({
        db,
        projectRoot: repoRoot,
        projectId: "proj-reap-archived",
        defaultBaseRef: "main",
        worktreesDir,
      });

      await service.list({ includeStatus: false });

      expect(db.get("select status from lanes where id = ?", ["lane-reclaimed"])).toMatchObject({ status: "archived" });
    } finally {
      db.close();
      fs.rmSync(repoRoot, { recursive: true, force: true });
    }
  });
});

describe("laneService delete outside .daex/worktrees", () => {
  const INSERT_LANE = `
    insert into lanes(
      id, project_id, name, description, lane_type, base_ref, branch_ref, worktree_path,
      attached_root_path, is_edit_protected, parent_lane_id, color, icon, tags_json, status, created_at, archived_at
    ) values (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
  `;
  const NOW = "2026-08-01T12:00:00.000Z";

  beforeEach(() => {
    vi.mocked(getHeadSha).mockReset();
    vi.mocked(runGit).mockReset();
    vi.mocked(runGitOrThrow).mockReset();
  });

  async function setup(opts: {
    projectId: string;
    prefix: string;
    laneType?: "worktree" | "attached";
    /** Where the lane's worktree lives; defaults to an external directory. */
    makeWorktreePath?: (repoRoot: string) => string;
    createDirectory?: boolean;
    /** Captures the service's operational lines; the rename-aside sweep only reports through them. */
    logger?: ReturnType<typeof createLogger>;
  }) {
    const fixtureRoot = makeTempRepoRoot(opts.prefix);
    const repoRoot = path.join(fixtureRoot, "repo");
    fs.mkdirSync(repoRoot);
    const worktreesDir = path.join(repoRoot, ".daex", "worktrees");
    const db = await openFreshKvDb(path.join(repoRoot, "kv.sqlite"), createLogger());
    db.run(
      "insert into projects(id, root_path, display_name, default_base_ref, created_at, last_opened_at) values (?, ?, ?, ?, ?, ?)",
      [opts.projectId, repoRoot, "demo", "main", NOW, NOW],
    );
    db.run(INSERT_LANE, ["lane-main", opts.projectId, "Main", null, "primary", "main", "main", repoRoot, null, 1, null, null, null, null, "active", NOW, null]);
    // A sibling of the repo, i.e. a worktree the user created outside ADE.
    const worktreePath = opts.makeWorktreePath?.(repoRoot) ?? path.join(fixtureRoot, "external");
    if (opts.createDirectory !== false) fs.mkdirSync(worktreePath, { recursive: true });
    db.run(INSERT_LANE, [
      "lane-external", opts.projectId, "External", null, opts.laneType ?? "worktree", "main", "feature/external",
      worktreePath, opts.laneType === "attached" ? worktreePath : null, 0, null, null, null, null, "active", NOW, null,
    ]);
    const events: any[] = [];
    const service = createLaneService({
      db,
      projectRoot: repoRoot,
      projectId: opts.projectId,
      defaultBaseRef: "main",
      worktreesDir,
      logger: opts.logger ?? createLogger(),
      onDeleteEvent: (event) => events.push(event),
    });
    return { db, service, repoRoot, worktreesDir, worktreePath, events };
  }

  /** Folders that still existed when `git worktree remove` got them. */
  const foldersGivenToGit: string[] = [];
  beforeEach(() => { foldersGivenToGit.length = 0; });

  /** Clean worktree, `git worktree remove` behaves like the real thing. */
  function stubGitForDelete(args: {
    worktreePath: string;
    removeExitCode?: number;
    removeStderr?: string;
    topLevel?: string | null;
  }) {
    vi.mocked(runGit).mockImplementation(async (gitArgs: string[], opts?: { cwd?: string }) => {
      const laneBranchGitStub = defaultLaneBranchGitStub(gitArgs);
      if (laneBranchGitStub) return laneBranchGitStub;
      if (gitArgs[0] === "rev-parse" && gitArgs[1] === "--path-format=absolute" && gitArgs[2] === "--show-toplevel") {
        if (args.topLevel === null) return { exitCode: 128, stdout: "", stderr: "not a git repository" };
        return { exitCode: 0, stdout: `${args.topLevel ?? opts?.cwd ?? ""}\n`, stderr: "" };
      }
      if (gitArgs[0] === "status") return { exitCode: 0, stdout: "", stderr: "" };
      if (gitArgs[0] === "worktree" && gitArgs[1] === "remove") {
        if (fs.existsSync(args.worktreePath)) foldersGivenToGit.push(args.worktreePath);
        const exitCode = args.removeExitCode ?? 0;
        if (exitCode === 0) fs.rmSync(args.worktreePath, { recursive: true, force: true });
        return { exitCode, stdout: "", stderr: args.removeStderr ?? "" };
      }
      if (gitArgs[0] === "show-ref") return { exitCode: 1, stdout: "", stderr: "" };
      return { exitCode: 0, stdout: "", stderr: "" };
    });
    vi.mocked(runGitOrThrow).mockImplementation(async (gitArgs: string[]) => {
      if (gitArgs[0] === "worktree" && gitArgs[1] === "list") return "" as any;
      return { exitCode: 0, stdout: "", stderr: "" } as any;
    });
  }

  it("refuses to restore a lane while its delete is still running", async () => {
    const { db, service, worktreePath } = await setup({
      projectId: "proj-restore-during-delete",
      prefix: "ade-lane-restore-during-delete-",
    });
    try {
      stubGitForDelete({ worktreePath });
      stubWorktreeListWhilePresent(worktreePath);
      const removeGit = vi.mocked(runGit).getMockImplementation()!;
      let releaseRemove = () => {};
      const removeHeld = new Promise<void>((resolve) => { releaseRemove = resolve; });
      let removeStarted = () => {};
      const removeReached = new Promise<void>((resolve) => { removeStarted = resolve; });
      vi.mocked(runGit).mockImplementation(async (gitArgs: string[], opts?: any) => {
        // On Windows the folder was renamed away first, and Git only drops its record.
        if (gitSubcommand(gitArgs) === "worktree remove") {
          removeStarted();
          await removeHeld;
        }
        if (gitArgs[0] === "for-each-ref") {
          return { exitCode: 0, stdout: `refs/ade/deleted-lanes/1-lane-external\0abc\0ADE-Lane-Id: lane-external\nADE-Deleted-At: ${NOW}\n\x1e`, stderr: "" };
        }
        return removeGit(gitArgs, opts);
      });

      const deleting = service.delete({ laneId: "lane-external", deleteBranch: false });
      await removeReached;

      await expect(service.restoreDeletedLane({ id: "1-lane-external" })).rejects.toThrow(/still being deleted/i);
      const updates = vi.mocked(runGitOrThrow).mock.calls.filter(([gitArgs]) => gitArgs[0] === "update-ref");
      expect(updates).toEqual([]);
      releaseRemove();
      await expect(deleting).resolves.toBeDefined();
    } finally {
      db.close();
    }
  });

  it("really removes a worktree that lives outside .daex/worktrees", async () => {
    const { db, service, worktreePath, events } = await setup({
      projectId: "proj-delete-external",
      prefix: "ade-lane-delete-external-",
    });
    try {
      stubGitForDelete({ worktreePath });
      stubWorktreeListWhilePresent(worktreePath);

      await service.delete({ laneId: "lane-external", deleteBranch: false });

      expect(fs.existsSync(worktreePath)).toBe(false);
      expect(db.get("select id from lanes where id = ?", ["lane-external"])).toBeNull();
      const last = events[events.length - 1];
      expect(last.progress.overallStatus).toBe("completed");
      expect(last.progress.steps.find((step: any) => step.name === "git_worktree_remove")?.status).toBe("completed");
    } finally {
      db.close();
    }
  });

  it("really removes the worktree of a legacy attached lane row", async () => {
    const { db, service, worktreePath, events } = await setup({
      projectId: "proj-delete-attached",
      prefix: "ade-lane-delete-attached-",
      laneType: "attached",
    });
    try {
      stubGitForDelete({ worktreePath });
      stubWorktreeListWhilePresent(worktreePath);

      await service.delete({ laneId: "lane-external", deleteBranch: false });

      expect(fs.existsSync(worktreePath)).toBe(false);
      expect(db.get("select id from lanes where id = ?", ["lane-external"])).toBeNull();
      expect(events[events.length - 1].progress.steps.some((step: any) => step.name === "git_worktree_remove")).toBe(true);
    } finally {
      db.close();
    }
  });

  it("drops an unregistered external symlink without following it", async () => {
    const { db, service, worktreePath, events } = await setup({
      projectId: "proj-delete-symlink",
      prefix: "ade-lane-delete-symlink-",
      createDirectory: false,
    });
    const realDirectory = makeTempRepoRoot("ade-lane-delete-real-");
    try {
      fs.writeFileSync(path.join(realDirectory, "work.txt"), "user work\n", "utf8");
      fs.symlinkSync(realDirectory, worktreePath, DIRECTORY_LINK_TYPE);
      stubGitForDelete({ worktreePath });

      const result = await service.delete({ laneId: "lane-external", deleteBranch: false });

      expect(result.leftoverWorktree).toMatchObject({ path: worktreePath, canDelete: false });
      expect(fs.existsSync(path.join(realDirectory, "work.txt"))).toBe(true);
      expect(fs.existsSync(worktreePath)).toBe(true);
      expect(vi.mocked(runGit).mock.calls.some(([gitArgs]) => gitArgs[0] === "worktree" && gitArgs[1] === "remove")).toBe(false);
      expect(db.get("select id from lanes where id = ?", ["lane-external"])).toBeNull();
      expect(events.at(-1).progress.leftoverWorktree).toMatchObject({ canDelete: false });
      await expect(service.deleteLeftoverWorktree("lane-external")).rejects.toThrow(/symbolic link/i);
      expect(fs.existsSync(path.join(realDirectory, "work.txt"))).toBe(true);
    } finally {
      db.close();
      fs.rmSync(realDirectory, { recursive: true, force: true });
    }
  });

  it("deletes the lane row and leaves an external folder Git no longer recognizes", async () => {
    const { db, service, worktreePath, events } = await setup({
      projectId: "proj-delete-unverified",
      prefix: "ade-lane-delete-unverified-",
    });
    try {
      fs.writeFileSync(path.join(worktreePath, "work.txt"), "user work\n", "utf8");
      stubGitForDelete({ worktreePath, topLevel: null });

      const result = await service.delete({ laneId: "lane-external", deleteBranch: false });

      expect(result.leftoverWorktree).toMatchObject({
        path: worktreePath,
        canDelete: true,
        laneName: "External",
      });
      expect(fs.existsSync(path.join(worktreePath, "work.txt"))).toBe(true);
      expect(db.get("select id from lanes where id = ?", ["lane-external"])).toBeNull();
      expect(events.at(-1).progress.overallStatus).toBe("completed");
      expect(events.at(-1).progress.leftoverWorktree.path).toBe(worktreePath);

      // A removal that dies partway (a file Windows still holds, an `.asar`
      // Electron's fs refuses) takes some files with it, the marker included.
      // The retry must still be allowed, not refused as a replaced folder.
      vi.mocked(removeTreeOffProcess).mockImplementationOnce(async (target) => {
        for (const name of fs.readdirSync(target)) {
          if (name !== "work.txt") fs.rmSync(path.join(target, name), { force: true });
        }
        throw Object.assign(new Error("EIO: i/o error, rmdir"), { code: "EIO" });
      });
      await expect(service.deleteLeftoverWorktree("lane-external")).rejects.toThrow(/EIO/);
      expect(fs.existsSync(path.join(worktreePath, "work.txt"))).toBe(true);

      await service.deleteLeftoverWorktree("lane-external");
      expect(fs.existsSync(worktreePath)).toBe(false);
      await expect(service.deleteLeftoverWorktree("lane-external")).resolves.toEqual({ removed: false });
    } finally {
      db.close();
      fs.rmSync(worktreePath, { recursive: true, force: true });
    }
  });

  it("asks about an external directory Git unregistered but did not remove", async () => {
    const { db, service, worktreePath } = await setup({
      projectId: "proj-delete-left-files",
      prefix: "ade-lane-delete-left-files-",
    });
    const restorePlatform = forgeLinux();
    try {
      fs.writeFileSync(path.join(worktreePath, "work.txt"), "user work\n", "utf8");
      stubGitForDelete({ worktreePath });
      vi.mocked(runGit).mockImplementation(async (gitArgs: string[], opts?: { cwd?: string }) => {
        const laneBranchGitStub = defaultLaneBranchGitStub(gitArgs);
        if (laneBranchGitStub) return laneBranchGitStub;
        if (gitArgs[0] === "rev-parse") {
          return { exitCode: 0, stdout: `${opts?.cwd ?? worktreePath}\n`, stderr: "" };
        }
        if (gitArgs[0] === "worktree" && gitArgs[1] === "remove") {
          return { exitCode: 0, stdout: "", stderr: "" };
        }
        if (gitArgs[0] === "status") return { exitCode: 0, stdout: "", stderr: "" };
        return { exitCode: 0, stdout: "", stderr: "" };
      });

      const result = await service.delete({ laneId: "lane-external", deleteBranch: false });

      expect(result.leftoverWorktree).toMatchObject({ path: worktreePath, canDelete: true });
      expect(fs.existsSync(path.join(worktreePath, "work.txt"))).toBe(true);
      expect(db.get("select id from lanes where id = ?", ["lane-external"])).toBeNull();
    } finally {
      restorePlatform();
      db.close();
      fs.rmSync(worktreePath, { recursive: true, force: true });
    }
  });

  it("refuses to delete a folder that replaced the leftover directory", async () => {
    const { db, service, repoRoot, worktreePath } = await setup({
      projectId: "proj-delete-replaced",
      prefix: "ade-lane-delete-replaced-",
    });
    try {
      fs.writeFileSync(path.join(worktreePath, "work.txt"), "user work\n", "utf8");
      stubGitForDelete({ worktreePath, topLevel: null });
      await service.delete({ laneId: "lane-external", deleteBranch: false });
      fs.rmSync(worktreePath, { recursive: true, force: true });
      fs.mkdirSync(worktreePath, { recursive: true });
      fs.writeFileSync(path.join(worktreePath, "new.txt"), "replacement\n", "utf8");

      const restarted = createLaneService({
        db,
        projectRoot: repoRoot,
        projectId: "proj-delete-replaced",
        defaultBaseRef: "main",
        worktreesDir: path.join(repoRoot, ".daex", "worktrees"),
      });
      expect(restarted.getLeftoverWorktree("lane-external")).toMatchObject({
        path: worktreePath,
        canDelete: true,
      });
      await expect(restarted.deleteLeftoverWorktree("lane-external")).rejects.toThrow(/replaced/i);
      expect(fs.existsSync(path.join(worktreePath, "new.txt"))).toBe(true);
    } finally {
      db.close();
      fs.rmSync(worktreePath, { recursive: true, force: true });
    }
  });

  it("surfaces a failed git worktree remove instead of deleting an external folder itself", async () => {
    const { db, service, worktreePath } = await setup({
      projectId: "proj-delete-git-failure",
      prefix: "ade-lane-delete-git-failure-",
    });
    const restorePlatform = forgeLinux();
    try {
      fs.writeFileSync(path.join(worktreePath, "work.txt"), "user work\n", "utf8");
      stubGitForDelete({
        worktreePath,
        removeExitCode: 128,
        removeStderr: "fatal: validation failed, cannot remove working tree",
      });

      await expect(service.delete({ laneId: "lane-external", deleteBranch: false })).rejects.toThrow(
        /cannot remove working tree/i,
      );

      expect(fs.existsSync(path.join(worktreePath, "work.txt"))).toBe(true);
      expect(db.get("select id from lanes where id = ?", ["lane-external"])).toMatchObject({ id: "lane-external" });
      expect(
        db.get(
          "select worktree_path from local_worktree_residual_cleanups where project_id = ? and worktree_path = ?",
          ["proj-delete-git-failure", worktreePath],
        ),
      ).toBeNull();
    } finally {
      restorePlatform();
      db.close();
      fs.rmSync(worktreePath, { recursive: true, force: true });
    }
  });

  it("repairs an external worktree whose .git pointer is gone instead of pruning Git's data for it", async () => {
    const { db, service, worktreePath } = await setup({
      projectId: "proj-delete-lost-pointer",
      prefix: "ade-lane-delete-lost-pointer-",
    });
    try {
      fs.writeFileSync(path.join(worktreePath, "work.txt"), "user work\n", "utf8");
      stubGitForDelete({
        worktreePath,
        removeExitCode: 128,
        removeStderr: `fatal: validation failed, cannot remove working tree: '${worktreePath}/.git' does not exist`,
      });
      const deleteGit = vi.mocked(runGit).getMockImplementation()!;
      vi.mocked(runGit).mockImplementation(async (gitArgs: string[], opts?: any) => {
        if (gitArgs[0] === "worktree" && gitArgs[1] === "repair") {
          fs.writeFileSync(path.join(worktreePath, ".git"), "gitdir: /repo/.git/worktrees/external\n", "utf8");
          return { exitCode: 0, stdout: "", stderr: "" };
        }
        return deleteGit(gitArgs, opts);
      });

      await expect(service.delete({ laneId: "lane-external", deleteBranch: false })).rejects.toThrow(
        /link is restored; delete the lane again/i,
      );

      const gitCalls = vi.mocked(runGit).mock.calls.map(([gitArgs]) => gitArgs.filter((arg) => arg !== "-c" && !arg.includes("=")).slice(0, 2).join(" "));
      expect(gitCalls).toContain("worktree repair");
      // A prune would drop the checkout's index, HEAD log and submodule repositories.
      expect(gitCalls).not.toContain("worktree prune");
      expect(fs.existsSync(path.join(worktreePath, "work.txt"))).toBe(true);
      expect(db.get("select id from lanes where id = ?", ["lane-external"])).toMatchObject({ id: "lane-external" });
    } finally {
      db.close();
      fs.rmSync(worktreePath, { recursive: true, force: true });
    }
  });

  /** A single registered checkout, in `git worktree list --porcelain` spelling. */
  function registeredWorktree(worktreePath: string): string {
    return [
      `worktree ${worktreePath}`,
      "HEAD 1111111",
      "branch refs/heads/feature/external",
      "",
    ].join("\n");
  }

  /**
   * `git worktree list` reports the checkout until its record is dropped: a
   * folder that is only renamed aside is still listed.
   */
  function stubWorktreeListWhilePresent(worktreePath: string): void {
    vi.mocked(runGitOrThrow).mockImplementation(async (gitArgs: string[]) => {
      if (gitArgs[0] === "worktree" && gitArgs[1] === "list") {
        const dropped = !fs.existsSync(worktreePath)
          && vi.mocked(runGit).mock.calls.some(([args]) => gitSubcommand(args) === "worktree remove");
        return (dropped ? "" : registeredWorktree(worktreePath)) as any;
      }
      return { exitCode: 0, stdout: "", stderr: "" } as any;
    });
  }

  /**
   * A worktree in its own temp parent, so the delete's sweep of that parent
   * cannot walk the shared temp directory. Returns the parent for assertions.
   */
  async function setupInOwnParent(opts: {
    projectId: string;
    prefix: string;
    logger?: ReturnType<typeof createLogger>;
  }) {
    const parentDir = makeTempRepoRoot(`${opts.prefix}parent-`);
    const worktreePath = path.join(parentDir, "external");
    const rest = await setup({
      projectId: opts.projectId,
      prefix: `${opts.prefix}repo-`,
      makeWorktreePath: () => worktreePath,
      logger: opts.logger,
    });
    return { ...rest, parentDir, worktreePath };
  }

  /** "worktree add" from `-c core.longpaths=true worktree add`: the command, not its config flags. */
  const gitSubcommand = (gitArgs: string[]): string => {
    let start = 0;
    while (gitArgs[start] === "-c") start += 2;
    return gitArgs.slice(start, start + 2).join(" ");
  };

  it("renames a Windows worktree aside and has git drop that one record, never prune", async () => {
    const originalPlatform = process.platform;
    const { db, service, parentDir, worktreePath } = await setupInOwnParent({
      projectId: "proj-rename-aside",
      prefix: "ade-lane-rename-aside-",
    });
    // Forged only once the fixture exists: a throw while building it must not
    // leave `process.platform` rewritten for every test after this one.
    Object.defineProperty(process, "platform", { value: "win32", configurable: true });
    try {
      stubGitForDelete({ worktreePath });
      stubWorktreeListWhilePresent(worktreePath);

      await service.delete({ laneId: "lane-external", deleteBranch: false });

      const gitCalls = vi.mocked(runGit).mock.calls.map(([gitArgs]) => gitSubcommand(gitArgs));
      expect(gitCalls).toContain("worktree remove");
      expect(gitCalls).not.toContain("worktree prune");
      expect(foldersGivenToGit).toEqual([]);
      expect(fs.existsSync(worktreePath)).toBe(false);
      expect(db.get("select id from lanes where id = ?", ["lane-external"])).toBeNull();
    } finally {
      Object.defineProperty(process, "platform", { value: originalPlatform, configurable: true });
      db.close();
      fs.rmSync(parentDir, { recursive: true, force: true });
    }
  });

  it("puts the folder back when git still lists the worktree after the rename", async () => {
    const originalPlatform = process.platform;
    const { db, service, parentDir, worktreePath } = await setupInOwnParent({
      projectId: "proj-rename-rollback",
      prefix: "ade-lane-rename-rollback-",
    });
    Object.defineProperty(process, "platform", { value: "win32", configurable: true });
    try {
      fs.writeFileSync(path.join(worktreePath, "work.txt"), "user work\n", "utf8");
      stubGitForDelete({ worktreePath });
      // A locked worktree, or a drop that did not take: git keeps listing it,
      // so the rename must not stand — the folder is not ADE's to rename away.
      vi.mocked(runGitOrThrow).mockImplementation(async (gitArgs: string[]) => {
        if (gitArgs[0] === "worktree" && gitArgs[1] === "list") {
          return registeredWorktree(worktreePath) as any;
        }
        return { exitCode: 0, stdout: "", stderr: "" } as any;
      });

      await expect(service.delete({ laneId: "lane-external", deleteBranch: false })).rejects.toThrow(
        /deleted nothing/i,
      );

      const gitCalls = vi.mocked(runGit).mock.calls.map(([gitArgs]) => gitSubcommand(gitArgs));
      // The rename really happened first: the record is only dropped on that path.
      expect(gitCalls).toContain("worktree remove");
      // Git for Windows would follow a linked `node_modules` and empty the folder behind it.
      expect(foldersGivenToGit).toEqual([]);
      expect(fs.existsSync(path.join(worktreePath, "work.txt"))).toBe(true);
      expect(fs.readdirSync(parentDir).filter((name) => name.includes(".ade-deleting-"))).toEqual([]);
      expect(db.get("select id from lanes where id = ?", ["lane-external"])).toMatchObject({ id: "lane-external" });
    } finally {
      Object.defineProperty(process, "platform", { value: originalPlatform, configurable: true });
      db.close();
      fs.rmSync(parentDir, { recursive: true, force: true });
    }
  });

  it("leaves a renamed-aside folder alone while git still has its admin directory", async () => {
    const originalPlatform = process.platform;
    const lines: Array<{ event: string; meta?: Record<string, unknown> }> = [];
    const logger = {
      ...createLogger(),
      info: (event: string, meta?: Record<string, unknown>) => lines.push({ event, meta }),
      warn: (event: string, meta?: Record<string, unknown>) => lines.push({ event, meta }),
    };
    const { db, service, repoRoot, parentDir, worktreePath } = await setupInOwnParent({
      projectId: "proj-rename-sweep-guard",
      prefix: "ade-lane-rename-sweep-guard-",
      logger,
    });
    Object.defineProperty(process, "platform", { value: "win32", configurable: true });
    try {
      // What an earlier ADE run left when the move back failed: git's admin
      // directory is still on disk, so this checkout is a lane, not trash.
      const guarded = path.join(parentDir, ".kept.ade-deleting-deadbeef");
      const adminDir = path.join(repoRoot, ".git", "worktrees", "kept");
      fs.mkdirSync(adminDir, { recursive: true });
      fs.mkdirSync(guarded, { recursive: true });
      fs.writeFileSync(path.join(guarded, ".git"), `gitdir: ${adminDir}\n`, "utf8");
      fs.writeFileSync(path.join(guarded, "work.txt"), "still mine\n", "utf8");
      // A real leftover from the same run: no `.git` at all, so it is swept.
      // Deliberately slow to delete, so its removal receipt is a completion
      // signal for the whole sweep: anything else the sweep queued, it queued
      // long before this one finished.
      const swept = path.join(parentDir, ".gone.ade-deleting-feedface");
      fs.mkdirSync(swept, { recursive: true });
      for (let i = 0; i < 500; i += 1) {
        fs.writeFileSync(path.join(swept, `f${i}.txt`), "x", "utf8");
      }

      stubGitForDelete({ worktreePath });
      stubWorktreeListWhilePresent(worktreePath);

      await service.delete({ laneId: "lane-external", deleteBranch: false });

      // The sweep is done once it has acknowledged removing the unguarded leftover.
      await vi.waitFor(
        () =>
          expect(
            lines.some(
              (line) => line.event === "lane.delete.background_remove_done" && line.meta?.path === swept,
            ),
          ).toBe(true),
        { timeout: 15_000 },
      );
      expect(fs.existsSync(path.join(guarded, "work.txt"))).toBe(true);
      expect(lines.some((line) => line.meta?.path === guarded)).toBe(false);
    } finally {
      Object.defineProperty(process, "platform", { value: originalPlatform, configurable: true });
      db.close();
      fs.rmSync(parentDir, { recursive: true, force: true });
    }
  });

  it.each(["darwin", "linux"] as const)("still runs git worktree remove on %s", async (platformName) => {
    const originalPlatform = process.platform;
    const { db, service, parentDir, worktreePath } = await setupInOwnParent({
      projectId: `proj-rename-off-${platformName}`,
      prefix: `ade-lane-rename-off-${platformName}-`,
    });
    Object.defineProperty(process, "platform", { value: platformName, configurable: true });
    try {
      stubGitForDelete({ worktreePath });
      // A rename-aside would make the probe after the rename come back empty —
      // which is exactly what this platform must not do, so `git worktree
      // remove` stays the only exit.
      stubWorktreeListWhilePresent(worktreePath);

      await service.delete({ laneId: "lane-external", deleteBranch: false });

      expect(
        vi.mocked(runGit).mock.calls.some(([gitArgs]) => gitArgs[0] === "worktree" && gitArgs[1] === "remove"),
      ).toBe(true);
      expect(fs.existsSync(worktreePath)).toBe(false);
      expect(fs.readdirSync(parentDir)).toEqual([]);
    } finally {
      Object.defineProperty(process, "platform", { value: originalPlatform, configurable: true });
      db.close();
      fs.rmSync(parentDir, { recursive: true, force: true });
    }
  });

  it("finishes the delete when git unregisters an external worktree but leaves files behind", async () => {
    const { db, service, parentDir, worktreePath, events } = await setupInOwnParent({
      projectId: "proj-delete-partial",
      prefix: "ade-lane-delete-partial-",
    });
    const restorePlatform = forgeLinux();
    try {
      fs.writeFileSync(path.join(worktreePath, "work.txt"), "user work\n", "utf8");
      // The pre-check sees a real worktree root; git then unregisters it and
      // deletes `.git` before failing on a file Windows holds open, so the
      // post-check must see a folder that is no longer a worktree.
      let removeAttempted = false;
      vi.mocked(runGit).mockImplementation(async (gitArgs: string[], opts?: { cwd?: string }) => {
        const laneBranchGitStub = defaultLaneBranchGitStub(gitArgs);
        if (laneBranchGitStub) return laneBranchGitStub;
        if (gitArgs[0] === "rev-parse" && gitArgs[1] === "--path-format=absolute" && gitArgs[2] === "--show-toplevel") {
          return removeAttempted
            ? { exitCode: 128, stdout: "", stderr: "not a git repository" }
            : { exitCode: 0, stdout: `${opts?.cwd ?? worktreePath}\n`, stderr: "" };
        }
        if (gitArgs[0] === "status") return { exitCode: 0, stdout: "", stderr: "" };
        if (gitArgs[0] === "worktree" && gitArgs[1] === "remove") {
          removeAttempted = true;
          return { exitCode: 1, stdout: "", stderr: "error: failed to delete 'external': Invalid argument" };
        }
        return { exitCode: 0, stdout: "", stderr: "" };
      });
      vi.mocked(runGitOrThrow).mockImplementation(async () => "" as any);

      const result = await service.delete({ laneId: "lane-external", deleteBranch: false });

      expect(result.leftoverWorktree).toMatchObject({
        path: worktreePath,
        canDelete: true,
        laneName: "External",
      });
      expect(fs.existsSync(path.join(worktreePath, "work.txt"))).toBe(true);
      expect(db.get("select id from lanes where id = ?", ["lane-external"])).toBeNull();
      expect(events.at(-1).progress.overallStatus).toBe("completed");
    } finally {
      restorePlatform();
      db.close();
      fs.rmSync(parentDir, { recursive: true, force: true });
    }
  });
});

// A lane row adopted from `git worktree list` holds the resolved spelling of its
// folder, while ADE is configured with whatever the user picked — routinely a
// symlinked parent. Every guard that decides "is this ADE's own worktree folder"
// has to accept both spellings, or ADE stops recognising the worktrees it made.
describe("laneService symlinked project root path space", () => {
  const INSERT_LANE = `
    insert into lanes(
      id, project_id, name, description, lane_type, base_ref, branch_ref, worktree_path,
      attached_root_path, is_edit_protected, parent_lane_id, color, icon, tags_json, status, created_at, archived_at
    ) values (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
  `;
  const NOW = "2026-08-01T12:00:00.000Z";

  beforeEach(() => {
    vi.mocked(getHeadSha).mockReset();
    vi.mocked(runGit).mockReset();
    vi.mocked(runGitOrThrow).mockReset();
  });

  /** Project configured through `linkBase -> realBase`, exactly as a user's `~/Projects` symlink. */
  async function makeSymlinkedProject(projectId: string, prefix: string) {
    const realBase = makeTempRepoRoot(`${prefix}real-`);
    const linkHome = makeTempRepoRoot(`${prefix}link-`);
    const linkBase = path.join(linkHome, "projects");
    fs.symlinkSync(realBase, linkBase, DIRECTORY_LINK_TYPE);

    const realRoot = path.join(realBase, "repo");
    const linkRoot = path.join(linkBase, "repo");
    fs.mkdirSync(path.join(realRoot, ".daex", "worktrees"), { recursive: true });

    const db = await openFreshKvDb(path.join(realRoot, "kv.sqlite"), createLogger());
    db.run(
      "insert into projects(id, root_path, display_name, default_base_ref, created_at, last_opened_at) values (?, ?, ?, ?, ?, ?)",
      [projectId, linkRoot, "demo", "main", NOW, NOW],
    );
    db.run(INSERT_LANE, ["lane-main", projectId, "Main", null, "primary", "main", "main", linkRoot, null, 1, null, null, null, null, "active", NOW, null]);
    return {
      db,
      realBase,
      linkHome,
      realRoot,
      linkRoot,
      // What ADE is configured with, versus what git reports.
      linkWorktreesDir: path.join(linkRoot, ".daex", "worktrees"),
      realWorktreesDir: path.join(realRoot, ".daex", "worktrees"),
      cleanup: () => {
        db.close();
        fs.rmSync(linkHome, { recursive: true, force: true });
        fs.rmSync(realBase, { recursive: true, force: true });
      },
    };
  }

  it("recovers a managed worktree spelled the way git reports it, and still refuses one outside the folder", async () => {
    const projectId = "proj-symlink-delete";
    const fixture = await makeSymlinkedProject(projectId, "ade-lane-symlink-delete-");
    const managedPath = path.join(fixture.realWorktreesDir, "managed-1234abcd");
    const externalPath = path.join(fixture.realBase, "external-checkout");
    try {
      for (const dir of [managedPath, externalPath]) {
        fs.mkdirSync(dir, { recursive: true });
        fs.writeFileSync(path.join(dir, "work.txt"), "work\n", "utf8");
      }
      fixture.db.run(INSERT_LANE, ["lane-managed", projectId, "Managed", null, "worktree", "main", "ade/managed", managedPath, null, 0, null, null, null, null, "active", NOW, null]);
      fixture.db.run(INSERT_LANE, ["lane-external", projectId, "External", null, "worktree", "main", "feature/external", externalPath, null, 0, null, null, null, null, "active", NOW, null]);
      // `git worktree remove` fails the way a half-deleted worktree makes it
      // fail — the stale state the filesystem fallback exists for.
      vi.mocked(runGit).mockImplementation(async (gitArgs: string[], opts?: { cwd?: string }) => {
        const laneBranchGitStub = defaultLaneBranchGitStub(gitArgs);
        if (laneBranchGitStub) return laneBranchGitStub;
        if (gitArgs[0] === "rev-parse" && gitArgs[1] === "--path-format=absolute") {
          // Real git resolves symlinks whichever spelling of the cwd it is handed.
          let topLevel = String(opts?.cwd ?? "");
          try {
            topLevel = fs.realpathSync(topLevel);
          } catch {
            // A cwd that no longer exists answers with itself.
          }
          const lines = gitArgs.slice(2).map((flag) =>
            (flag === "--show-toplevel" ? topLevel : path.join(fixture.realRoot, ".git")));
          return { exitCode: 0, stdout: `${lines.join("\n")}\n`, stderr: "" };
        }
        if (gitArgs[0] === "worktree" && gitArgs[1] === "remove") {
          return { exitCode: 128, stdout: "", stderr: "fatal: validation failed, cannot remove working tree" };
        }
        if (gitArgs[0] === "show-ref") return { exitCode: 1, stdout: "", stderr: "" };
        return { exitCode: 0, stdout: "", stderr: "" };
      });
      vi.mocked(runGitOrThrow).mockImplementation(async (gitArgs: string[]) => {
        if (gitArgs[0] === "worktree" && gitArgs[1] === "list") return "" as any;
        return { exitCode: 0, stdout: "", stderr: "" } as any;
      });

      const service = createLaneService({
        db: fixture.db,
        projectRoot: fixture.linkRoot,
        projectId,
        defaultBaseRef: "main",
        worktreesDir: fixture.linkWorktreesDir,
      });

      await service.delete({ laneId: "lane-managed", deleteBranch: false });

      // ADE's own folder, so the stale-state failure escalates to a real removal.
      expect(fs.existsSync(managedPath)).toBe(false);
      expect(fixture.db.get("select id from lanes where id = ?", ["lane-managed"])).toBeNull();

      // A sibling of the project root is not ADE's to delete, under either spelling.
      await expect(service.delete({ laneId: "lane-external", deleteBranch: false })).rejects.toThrow(
        process.platform === "win32" ? /deleted nothing/i : /cannot remove working tree/i,
      );
      expect(fs.existsSync(path.join(externalPath, "work.txt"))).toBe(true);
      expect(fixture.db.get("select id from lanes where id = ?", ["lane-external"])).toMatchObject({ id: "lane-external" });
      expect(
        fixture.db.get(
          "select worktree_path from local_worktree_residual_cleanups where project_id = ? and worktree_path = ?",
          [projectId, externalPath],
        ),
      ).toBeNull();
    } finally {
      fixture.cleanup();
    }
  });

  // The residual sweep walks the configured spelling of `.daex/worktrees` while
  // the "leave this alone" sets are built from git and from lane rows, which
  // hold the resolved one. A live worktree that reads as unclaimed is one empty
  // moment away from being swept as an unknown residual.
  it("does not sweep a live worktree whose lane row spells it the way git does", async () => {
    const projectId = "proj-symlink-sweep";
    const fixture = await makeSymlinkedProject(projectId, "ade-lane-symlink-sweep-");
    const savedPath = path.join(fixture.realWorktreesDir, "live-1234abcd");
    try {
      // Empty and old enough to look like an abandoned residual to the sweep.
      fs.mkdirSync(savedPath, { recursive: true });
      const longAgo = new Date(Date.now() - 60 * 60_000);
      fs.utimesSync(savedPath, longAgo, longAgo);
      fixture.db.run(INSERT_LANE, ["lane-live", projectId, "Live", null, "worktree", "main", "ade/live", savedPath, null, 0, null, null, null, null, "active", NOW, null]);

      vi.mocked(runGit).mockImplementation(async (gitArgs: string[], opts?: { cwd?: string }) => {
        const laneBranchGitStub = defaultLaneBranchGitStub(gitArgs);
        if (laneBranchGitStub) return laneBranchGitStub;
        if (gitArgs[0] === "rev-parse" && gitArgs[1] === "--path-format=absolute") {
          let topLevel = String(opts?.cwd ?? "");
          try {
            topLevel = fs.realpathSync(topLevel);
          } catch {
            // A cwd that no longer exists answers with itself.
          }
          const lines = gitArgs.slice(2).map((flag) =>
            (flag === "--show-toplevel" ? topLevel : path.join(fixture.realRoot, ".git")));
          return { exitCode: 0, stdout: `${lines.join("\n")}\n`, stderr: "" };
        }
        return { exitCode: 0, stdout: "", stderr: "" };
      });
      vi.mocked(runGitOrThrow).mockImplementation(async (gitArgs: string[]) => {
        // Registered by the lane row alone, so the row's spelling is the only
        // thing standing between this folder and the sweep.
        if (gitArgs[0] === "worktree" && gitArgs[1] === "list") {
          return `worktree ${fixture.realRoot}\nHEAD 1111111\nbranch refs/heads/main\n\n` as any;
        }
        return { exitCode: 0, stdout: "", stderr: "" } as any;
      });

      const service = createLaneService({
        db: fixture.db,
        projectRoot: fixture.linkRoot,
        projectId,
        defaultBaseRef: "main",
        worktreesDir: fixture.linkWorktreesDir,
      });

      await service.list({ includeStatus: false });

      expect(fs.existsSync(savedPath)).toBe(true);
      expect(fixture.db.get("select id from lanes where id = ?", ["lane-live"])).toMatchObject({ id: "lane-live" });
    } finally {
      fixture.cleanup();
    }
  });

  it("sweeps leftover folders only in the project's own worktrees folder", async () => {
    vi.mocked(runGit).mockResolvedValue({ exitCode: 0, stdout: "", stderr: "" } as any);
    vi.mocked(runGitOrThrow).mockResolvedValue("" as any);
    const rowSql = "select lane_id from local_worktree_residual_cleanups where worktree_path = ?";

    for (const linked of [false, true]) {
      const projectId = `proj-sweep-own-folder-${linked}`;
      // Both projects are opened through a link in a parent folder.
      const fixture = await makeSymlinkedProject(projectId, "ade-lane-sweep-own-folder-");
      try {
        if (linked) {
          const elsewhere = path.join(fixture.realBase, "elsewhere");
          fs.mkdirSync(elsewhere);
          fs.rmdirSync(fixture.realWorktreesDir);
          fs.symlinkSync(elsewhere, fixture.realWorktreesDir, DIRECTORY_LINK_TYPE);
        }
        const leftover = path.join(fixture.linkWorktreesDir, "leftover-1234abcd");
        fs.mkdirSync(leftover);
        fs.writeFileSync(path.join(leftover, "file.txt"), "content\n", "utf8");
        fixture.db.run(
          `insert into local_worktree_residual_cleanups(
            id, project_id, lane_id, branch_ref, worktree_path, reason, attempts, last_error, created_at, updated_at
          ) values (?, ?, ?, ?, ?, 'delete_residual', 0, ?, ?, ?)`,
          [`cleanup-${linked}`, projectId, "lane-gone", "ade/gone", leftover, "leftover", NOW, NOW],
        );
        const infoLog = vi.fn();
        const service = createLaneService({
          db: fixture.db,
          projectRoot: fixture.linkRoot,
          projectId,
          defaultBaseRef: "main",
          worktreesDir: fixture.linkWorktreesDir,
          logger: { ...createLogger(), info: infoLog } as any,
        });

        await service.list({ includeStatus: false });

        // The sweep runs behind the list; its log line says that it is done.
        await vi.waitFor(() => expect(infoLog.mock.calls.map(([event]) => event)).toContain(
          linked ? "lane.residual_worktree_cleanup.skipped_linked_folder" : "lane.residual_worktree_cleanup.removed",
        ));
        expect(fs.existsSync(path.join(leftover, "file.txt"))).toBe(linked);
        expect(fixture.db.get(rowSql, [leftover]) != null).toBe(linked);
      } finally {
        fixture.cleanup();
      }
    }
  });

  it("finds the lane for a path through a symlinked root, preferring the nested lane", async () => {
    const projectId = "proj-symlink-lane-for-path";
    const fixture = await makeSymlinkedProject(projectId, "ade-lane-symlink-for-path-");
    try {
      // The row holds the symlinked spelling; the caller's cwd is the physical one.
      const nestedLinkPath = path.join(fixture.linkWorktreesDir, "nested-1234abcd");
      fs.mkdirSync(path.join(fixture.realWorktreesDir, "nested-1234abcd"), { recursive: true });
      fixture.db.run(INSERT_LANE, ["lane-nested", projectId, "Nested", null, "worktree", "main", "ade/nested", nestedLinkPath, null, 0, null, null, null, null, "active", NOW, null]);
      vi.mocked(runGit).mockResolvedValue({ exitCode: 0, stdout: "", stderr: "" } as any);

      const service = createLaneService({
        db: fixture.db,
        projectRoot: fixture.linkRoot,
        projectId,
        defaultBaseRef: "main",
        worktreesDir: fixture.linkWorktreesDir,
      });

      expect(service.getLaneIdForPath(path.join(fixture.realRoot, "src", "app.ts"))).toBe("lane-main");
      expect(service.getLaneIdForPath(fixture.realRoot)).toBe("lane-main");
      expect(service.getLaneIdForPath(path.join(fixture.realWorktreesDir, "nested-1234abcd", "deep"))).toBe("lane-nested");
      expect(service.getLaneIdForPath(path.join(nestedLinkPath, "deep"))).toBe("lane-nested");
      // A sibling that shares the root's name as a prefix is not inside it.
      expect(service.getLaneIdForPath(`${fixture.realRoot}-old`)).toBeNull();
    } finally {
      fixture.cleanup();
    }
  });

  // WINDOWS-GATE: needs a case-insensitive file system; the Windows fold itself is pinned by pathCase.test.ts and pathCompare.test.ts in windows-foundation.
  it.runIf(process.platform === "darwin" || process.platform === "win32")(
    "finds the lane for a path whose casing differs from the lane row",
    async () => {
      const projectId = "proj-case-lane-for-path";
      const fixture = await makeSymlinkedProject(projectId, "ade-lane-case-for-path-");
      try {
        vi.mocked(runGit).mockResolvedValue({ exitCode: 0, stdout: "", stderr: "" } as any);
        const service = createLaneService({
          db: fixture.db,
          projectRoot: fixture.linkRoot,
          projectId,
          defaultBaseRef: "main",
          worktreesDir: fixture.linkWorktreesDir,
        });

        expect(service.getLaneIdForPath(path.join(fixture.realRoot.toUpperCase(), "Src"))).toBe("lane-main");
      } finally {
        fixture.cleanup();
      }
    },
  );
});

describe("laneService importBranch", () => {
  beforeEach(() => {
    vi.mocked(getHeadSha).mockReset();
    vi.mocked(runGit).mockReset();
    vi.mocked(runGitOrThrow).mockReset();
  });

  it("adopts a worktree checked out outside .daex/worktrees instead of importing its branch again", async () => {
    const repoRoot = makeTempRepoRoot("ade-lane-service-import-external-orphan-");
    const db = await openFreshKvDb(path.join(repoRoot, "kv.sqlite"), createLogger());
    await seedProjectAndStack(db, { projectId: "proj-import-external-orphan", repoRoot });
    const externalPath = path.join(repoRoot, "..", "feature-taken");

    vi.mocked(runGit).mockImplementation(async (args: string[]) => {
      if (args[0] === "show-ref" && args[1] === "--verify" && args[3] === "refs/heads/origin/feature/taken") {
        return { exitCode: 1, stdout: "", stderr: "" };
      }
      if (args[0] === "fetch" && args[1] === "--prune" && args[2] === "--all") {
        return { exitCode: 0, stdout: "", stderr: "" };
      }
      if (args[0] === "show-ref" && args[1] === "--verify" && args[3] === "refs/remotes/origin/feature/taken") {
        return { exitCode: 0, stdout: "", stderr: "" };
      }
      if (args[0] === "show-ref" && args[1] === "--verify" && args[3] === "refs/heads/feature/taken") {
        return { exitCode: 0, stdout: "", stderr: "" };
      }
      // Ownership probe: this project root is the repository's own checkout, so
      // adoption reaches worktrees outside `.daex/worktrees` such as this one.
      if (args[0] === "rev-parse" && args[1] === "--path-format=absolute" && args[2] === "--git-common-dir") {
        return { exitCode: 0, stdout: `${path.join(repoRoot, ".git")}\n`, stderr: "" };
      }
      throw new Error(`Unexpected git call: ${args.join(" ")}`);
    });
    vi.mocked(runGitOrThrow).mockImplementation(async (args: string[]) => {
      if (args[0] === "worktree" && args[1] === "list") {
        return [
          `worktree ${repoRoot}`,
          "HEAD 1111111",
          "branch refs/heads/main",
          "",
          `worktree ${externalPath}`,
          "HEAD 2222222",
          "branch refs/heads/feature/taken",
          "",
        ].join("\n") as any;
      }
      throw new Error(`Unexpected git call: ${args.join(" ")}`);
    });

    const service = createLaneService({
      db,
      projectRoot: repoRoot,
      projectId: "proj-import-external-orphan",
      defaultBaseRef: "main",
      worktreesDir: path.join(repoRoot, ".daex", "worktrees"),
    });

    await expect(service.importBranch({ branchRef: "origin/feature/taken" })).rejects.toThrow(
      "Lane already exists for branch 'feature/taken'",
    );
    expect(
      db.get<{ branch_ref: string; worktree_path: string; lane_type: string; status: string }>(
        "select branch_ref, worktree_path, lane_type, status from lanes where project_id = ? and branch_ref = ?",
        ["proj-import-external-orphan", "feature/taken"],
      ),
    ).toMatchObject({
      branch_ref: "feature/taken",
      worktree_path: path.resolve(externalPath),
      lane_type: "worktree",
      status: "active",
    });
    expect(vi.mocked(runGitOrThrow).mock.calls.some(([args]) => args[0] === "worktree" && args[1] === "add")).toBe(false);
  });

  it("absorbs raced recovered rows while importing a branch", async () => {
    const repoRoot = makeTempRepoRoot("ade-lane-service-import-race-");
    const db = await openFreshKvDb(path.join(repoRoot, "kv.sqlite"), createLogger());
    const projectId = "proj-import-race";
    const racedLaneId = "raced-import-row";
    const now = "2026-03-11T12:05:00.000Z";
    await seedProjectAndStack(db, { projectId, repoRoot });

    vi.mocked(runGit).mockImplementation(async (args: string[]) => {
      const laneBranchGitStub = defaultLaneBranchGitStub(args);
      if (laneBranchGitStub) return laneBranchGitStub;
      if (args[0] === "show-ref" && args[1] === "--verify" && args[3] === "refs/heads/feature/import-race") {
        return { exitCode: 0, stdout: "", stderr: "" };
      }
      if (args[0] === "status" && String(args[1]).startsWith("--porcelain")) {
        return { exitCode: 0, stdout: "", stderr: "" };
      }
      if (args[0] === "rev-list" && args[1] === "--left-right" && args[2] === "--count") {
        return { exitCode: 0, stdout: "0\t0\n", stderr: "" };
      }
      if (args[0] === "rev-parse" && args[1] === "--abbrev-ref" && args[2] === "--symbolic-full-name" && args[3] === "@{upstream}") {
        return { exitCode: 0, stdout: "origin/feature/import-race\n", stderr: "" };
      }
      if (args[0] === "rev-list" && args[1] === "HEAD..@{upstream}" && args[2] === "--count") {
        return { exitCode: 0, stdout: "0\n", stderr: "" };
      }
      if (args[0] === "rev-parse" && args[1] === "--path-format=absolute" && args[2] === "--git-dir") {
        return { exitCode: 1, stdout: "", stderr: "fatal: no git dir" };
      }
      throw new Error(`Unexpected git call: ${args.join(" ")}`);
    });

    vi.mocked(runGitOrThrow).mockImplementation(async (args: string[]) => {
      if (args[0] === "worktree" && args[1] === "list") {
        return [`worktree ${repoRoot}`, "HEAD 1111111", "branch refs/heads/main", ""].join("\n") as any;
      }
      if (args[0] === "worktree" && args[1] === "add") {
        const worktreePath = args[2];
        const branchRef = args[3];
        db.run(
          `
            insert into lanes(
              id, project_id, name, description, lane_type, base_ref, branch_ref, worktree_path,
              attached_root_path, is_edit_protected, parent_lane_id, color, icon, tags_json, status, created_at, archived_at
            ) values (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
          `,
          [racedLaneId, projectId, "Recovered import race", null, "worktree", "main", branchRef, worktreePath, null, 0, null, null, null, null, "active", now, null],
        );
        db.run(
          `
            insert into terminal_sessions(id, lane_id, title, started_at, transcript_path, status)
            values (?, ?, ?, ?, ?, ?)
          `,
          ["session-on-import-race", racedLaneId, "shell", now, "/tmp/transcript.jsonl", "running"],
        );
        return { exitCode: 0, stdout: "", stderr: "" } as any;
      }
      throw new Error(`Unexpected git call: ${args.join(" ")}`);
    });

    const service = createLaneService({
      db,
      projectRoot: repoRoot,
      projectId,
      defaultBaseRef: "main",
      worktreesDir: path.join(repoRoot, "worktrees"),
    });

    const result = await service.importBranch({ branchRef: "feature/import-race", name: "Imported race" });

    const worktreeRows = db.all<{ id: string }>(
      "select id from lanes where project_id = ? and lane_type = 'worktree' and branch_ref = ?",
      [projectId, "feature/import-race"],
    );
    expect(worktreeRows.map((row) => row.id)).toEqual([result.id]);
    expect(result.id).not.toBe(racedLaneId);
    expect(
      db.get<{ lane_id: string }>("select lane_id from terminal_sessions where id = ?", ["session-on-import-race"])?.lane_id,
    ).toBe(result.id);
  });

  it("removes a created tracking branch when worktree setup fails during import", async () => {
    const repoRoot = makeTempRepoRoot("ade-lane-service-import-cleanup-");
    const db = await openFreshKvDb(path.join(repoRoot, "kv.sqlite"), createLogger());
    await seedProjectAndStack(db, { projectId: "proj-import-cleanup", repoRoot });

    vi.mocked(runGit).mockImplementation(async (args: string[]) => {
      const laneBranchGitStub = defaultLaneBranchGitStub(args);
      if (laneBranchGitStub) return laneBranchGitStub;
      if (args[0] === "show-ref" && args[1] === "--verify" && args[3] === "refs/heads/origin/feature/broken") {
        return { exitCode: 1, stdout: "", stderr: "" };
      }
      if (args[0] === "fetch" && args[1] === "--prune" && args[2] === "--all") {
        return { exitCode: 0, stdout: "", stderr: "" };
      }
      if (args[0] === "show-ref" && args[1] === "--verify" && args[3] === "refs/remotes/origin/feature/broken") {
        return { exitCode: 0, stdout: "", stderr: "" };
      }
      if (args[0] === "show-ref" && args[1] === "--verify" && args[3] === "refs/heads/feature/broken") {
        return { exitCode: 1, stdout: "", stderr: "" };
      }
      throw new Error(`Unexpected git call: ${args.join(" ")}`);
    });

    vi.mocked(runGitOrThrow).mockImplementation(async (args: string[]) => {
      if (args[0] === "branch" && args[1] === "--track") {
        return { exitCode: 0, stdout: "", stderr: "" } as any;
      }
      if (args[0] === "worktree" && args[1] === "add") {
        throw new Error("worktree add failed");
      }
      if (args[0] === "branch" && args[1] === "-D") {
        expect(args[2]).toBe("feature/broken");
        return { exitCode: 0, stdout: "", stderr: "" } as any;
      }
      throw new Error(`Unexpected git call: ${args.join(" ")}`);
    });

    const service = createLaneService({
      db,
      projectRoot: repoRoot,
      projectId: "proj-import-cleanup",
      defaultBaseRef: "main",
      worktreesDir: path.join(repoRoot, "worktrees"),
    });

    await expect(service.importBranch({ branchRef: "origin/feature/broken" })).rejects.toThrow("worktree add failed");
    expect(runGitOrThrow).toHaveBeenCalledWith(
      ["branch", "-D", "feature/broken"],
      expect.objectContaining({ cwd: repoRoot }),
    );
  });
});

describe("laneService rebaseStart", () => {
  beforeEach(() => {
    vi.mocked(getHeadSha).mockReset();
    vi.mocked(runGit).mockReset();
    vi.mocked(runGitOrThrow).mockReset();
  });

  it("rejects an overlapping rebase run for the same lane while one is active", async () => {
    const repoRoot = makeTempRepoRoot("ade-lane-service-overlap-");
    const db = await openFreshKvDb(path.join(repoRoot, "kv.sqlite"), createLogger());
    await seedProjectAndStack(db, { projectId: "proj-overlap", repoRoot });

    let resolveRebase: ((value: { exitCode: number; stdout: string; stderr: string }) => void) | null = null;
    vi.mocked(getHeadSha).mockImplementation(async (cwd: string) => {
      if (path.basename(cwd) === "parent") return "sha-parent";
      if (path.basename(cwd) === "child") return "sha-child";
      return "sha-main";
    });
    vi.mocked(runGit).mockImplementation((args: string[]) => {
      const laneBranchGitStub = defaultLaneBranchGitStub(args);
      if (laneBranchGitStub) return Promise.resolve(laneBranchGitStub);
      if (args[0] === "rev-parse" && args[1] === "--verify" && args[2] === "origin/main") {
        return Promise.resolve({ exitCode: 0, stdout: "sha-origin-main\n", stderr: "" });
      }
      if (args[0] === "merge-base" && args[1] === "--is-ancestor") {
        return Promise.resolve({ exitCode: 1, stdout: "", stderr: "" });
      }
      if (args[0] === "status" && String(args[1]).startsWith("--porcelain")) {
        return Promise.resolve({ exitCode: 0, stdout: "", stderr: "" });
      }
      if (args[0] === "rebase") {
        return new Promise((resolve) => {
          resolveRebase = resolve;
        });
      }
      throw new Error(`Unexpected git call: ${args.join(" ")}`);
    });

    const service = createLaneService({
      db,
      projectRoot: repoRoot,
      projectId: "proj-overlap",
      defaultBaseRef: "main",
      worktreesDir: path.join(repoRoot, "worktrees"),
    });

    const firstRun = service.rebaseStart({ laneId: "lane-child", actor: "user" });
    await vi.waitFor(() => {
      expect(resolveRebase, "the first run reached git rebase").not.toBeNull();
    });

    await expect(service.rebaseStart({ laneId: "lane-child", actor: "user" })).rejects.toThrow(
      /already active for this lane/i,
    );

    if (!resolveRebase) {
      throw new Error("Expected rebase resolver to be registered");
    }
    (resolveRebase as (value: { exitCode: number; stdout: string; stderr: string }) => void)({
      exitCode: 0,
      stdout: "",
      stderr: "",
    });
    const completed = await firstRun;
    expect(completed.run.state).toBe("completed");
  });

  it("fails the rebase run when the worktree has uncommitted changes", async () => {
    const repoRoot = makeTempRepoRoot("ade-lane-service-dirty-");
    const db = await openFreshKvDb(path.join(repoRoot, "kv.sqlite"), createLogger());
    await seedProjectAndStack(db, { projectId: "proj-dirty", repoRoot });
    const logs: string[] = [];

    vi.mocked(getHeadSha).mockImplementation(async (cwd: string) => {
      if (path.basename(cwd) === "parent") return "sha-parent";
      if (path.basename(cwd) === "child") return "sha-child";
      return "sha-main";
    });
    vi.mocked(runGit).mockImplementation(async (args: string[]) => {
      const laneBranchGitStub = defaultLaneBranchGitStub(args);
      if (laneBranchGitStub) return laneBranchGitStub;
      if (args[0] === "rev-parse" && args[1] === "--verify" && args[2] === "origin/main") {
        return { exitCode: 0, stdout: "sha-origin-main\n", stderr: "" };
      }
      if (args[0] === "merge-base" && args[1] === "--is-ancestor") {
        return { exitCode: 1, stdout: "", stderr: "" };
      }
      if (args[0] === "status" && String(args[1]).startsWith("--porcelain")) {
        // Worktree is dirty
        return { exitCode: 0, stdout: " M src/file.ts\n", stderr: "" };
      }
      throw new Error(`Unexpected git call: ${args.join(" ")}`);
    });

    const service = createLaneService({
      db,
      projectRoot: repoRoot,
      projectId: "proj-dirty",
      defaultBaseRef: "main",
      worktreesDir: path.join(repoRoot, "worktrees"),
      onRebaseEvent: (event) => {
        if (event.type === "rebase-run-log") logs.push(event.message);
      },
    });

    const result = await service.rebaseStart({ laneId: "lane-child", actor: "user" });

    expect(result.run.state).toBe("failed");
    expect(result.run.error).toContain("uncommitted changes");
    expect(result.run.lanes[0]?.status).toBe("blocked");
    const dirtyLog = logs.find((line) => line.includes("dirty"));
    expect(dirtyLog, "expected a dirty worktree log entry").toBeTruthy();
  });

});

describe("laneService delete teardown + cancellation + streaming", () => {
  beforeEach(() => {
    vi.mocked(getHeadSha).mockReset();
    vi.mocked(runGit).mockReset();
    vi.mocked(runGitOrThrow).mockReset();
  });

  function makeFakeServices() {
    const calls: string[] = [];
    const agentChatService = {
      countActiveForLane: vi.fn(() => 0),
      disposeForLane: vi.fn(async () => {
        calls.push("stop_chats");
        return 0;
      }),
    };
    const ptyService = {
      countActiveForLane: vi.fn(() => 2),
      disposeForLane: vi.fn(() => {
        calls.push("stop_ptys");
        return 2;
      }),
    };
    const fileWatcherService = {
      countActiveForWorkspace: vi.fn(() => 1),
      stopAllForWorkspace: vi.fn(() => {
        calls.push("stop_watchers");
        return 1;
      }),
    };
    return { calls, agentChatService, ptyService, fileWatcherService };
  }

  async function setupWithLane(opts: { teardown: ReturnType<typeof makeFakeServices>; events: any[]; createWorktree?: boolean }) {
    const repoRoot = makeTempRepoRoot("ade-lane-delete-");
    const worktreesDir = path.join(repoRoot, "worktrees");
    const db = await openFreshKvDb(path.join(repoRoot, "kv.sqlite"), createLogger());
    const projectId = "proj-delete";
    await seedProjectAndStack(db, { projectId, repoRoot });
    db.run("update lanes set worktree_path = ? where id = ?", [path.join(worktreesDir, "parent"), "lane-parent"]);
    db.run("update lanes set worktree_path = ? where id = ?", [path.join(worktreesDir, "child"), "lane-child"]);
    // Materialize the lane-child worktree dir so the delete flow exercises git_worktree_remove.
    const childPath = path.join(worktreesDir, "child");
    if (opts.createWorktree !== false) fs.mkdirSync(childPath, { recursive: true });
    const service = createLaneService({
      db,
      projectRoot: repoRoot,
      projectId,
      defaultBaseRef: "main",
      worktreesDir,
      onDeleteEvent: (event) => opts.events.push(event),
      teardownDeps: {
        agentChatService: opts.teardown.agentChatService,
        ptyService: opts.teardown.ptyService,
        fileWatcherService: opts.teardown.fileWatcherService,
      },
    });
    // First call (lane-child) has no children rows after the seed; we delete lane-child.
    return { db, service, repoRoot, worktreesDir, childPath };
  }

  it("stops the lane's runtime work before archiving it", async () => {
    // Archive used to be a bare status write. Every caller releases the lane's
    // port lease and proxy route the moment it returns, so the lane's dev
    // servers and agents were still bound to those ports when the lease was
    // handed back — and, filtered out of every surface, went on holding them
    // indefinitely.
    const events: any[] = [];
    const fake = makeFakeServices();
    const { db, service } = await setupWithLane({ teardown: fake, events });

    await service.archive({ laneId: "lane-child" });

    expect(fake.calls).toContain("stop_chats");
    expect(fake.calls).toContain("stop_ptys");
    expect(fake.calls).toContain("stop_watchers");
    expect(
      db.get<{ status: string }>("select status from lanes where id = ?", ["lane-child"])?.status,
    ).toBe("archived");
  });

  it("tears the lane environment down after the runtime work is stopped, before the status write", async () => {
    // ORDER, not just presence. `compose down` racing PTYs and agents still
    // bound to the stack is how services came back half-dead; and running it
    // after the status write would hide a lane whose containers are still up.
    const events: any[] = [];
    const fake = makeFakeServices();
    const { db, service } = await setupWithLane({ teardown: fake, events });
    service.setOnLaneArchivedEnvTeardown(async () => {
      fake.calls.push("env_teardown");
      expect(
        db.get<{ status: string }>("select status from lanes where id = ?", ["lane-child"])?.status,
      ).not.toBe("archived");
    });

    await service.archive({ laneId: "lane-child" });

    expect(fake.calls.indexOf("env_teardown")).toBeGreaterThan(fake.calls.indexOf("stop_ptys"));
    expect(fake.calls.indexOf("env_teardown")).toBeGreaterThan(fake.calls.indexOf("stop_chats"));
    expect(fake.calls.indexOf("env_teardown")).toBeGreaterThan(fake.calls.indexOf("stop_watchers"));
    expect(
      db.get<{ status: string }>("select status from lanes where id = ?", ["lane-child"])?.status,
    ).toBe("archived");
  });

  it("still archives when the environment teardown fails", async () => {
    const events: any[] = [];
    const fake = makeFakeServices();
    const { db, service } = await setupWithLane({ teardown: fake, events });
    service.setOnLaneArchivedEnvTeardown(async () => {
      throw new Error("compose down exploded");
    });

    await service.archive({ laneId: "lane-child" });

    expect(
      db.get<{ status: string }>("select status from lanes where id = ?", ["lane-child"])?.status,
    ).toBe("archived");
  });

  it("transfers shared proof ownership so the final owning lane can delete it", async () => {
    const events: any[] = [];
    const fake = makeFakeServices();
    const { db, service, repoRoot } = await setupWithLane({ teardown: fake, events });
    vi.mocked(runGit).mockImplementation(async (args: string[]) => {
      const laneBranchGitStub = defaultLaneBranchGitStub(args);
      if (laneBranchGitStub) return laneBranchGitStub;
      return { exitCode: 0, stdout: "", stderr: "" } as any;
    });
    vi.mocked(runGitOrThrow).mockImplementation(async () => ({ exitCode: 0, stdout: "", stderr: "" }) as any);

    const artifactsDir = path.join(repoRoot, ".daex", "artifacts", "computer-use");
    fs.mkdirSync(artifactsDir, { recursive: true });
    const ownedFile = path.join(artifactsDir, "owned.png");
    const sharedFile = path.join(artifactsDir, "shared.png");
    fs.writeFileSync(ownedFile, "a");
    fs.writeFileSync(sharedFile, "b");

    const insertArtifact = (id: string, laneId: string, relative: string) => {
      db.run(
        `insert into computer_use_artifacts(
           id, project_id, artifact_kind, backend_style, backend_name, source_tool_name,
           original_type, title, description, uri, storage_kind, mime_type, metadata_json,
           lane_id, created_at
         ) values (?, 'proj-delete', 'screenshot', 'manual', 'ade-cli', null, null, ?, null, ?, 'file', null, '{}', ?, ?)`,
        [id, id, relative, laneId, "2026-03-12T14:00:00.000Z"],
      );
    };
    insertArtifact("art-owned", "lane-child", ".daex/artifacts/computer-use/owned.png");
    insertArtifact("art-shared", "lane-child", ".daex/artifacts/computer-use/shared.png");

    // The shared artifact is also attached to a chat that lives in another
    // lane, so deleting this lane must not take it away from that chat.
    db.run(
      `insert into terminal_sessions(id, lane_id, title, status, started_at, transcript_path)
       values (?, ?, ?, 'exited', ?, ?)`,
      ["chat-other", "lane-parent", "Other lane chat", "2026-03-12T14:00:00.000Z", "/tmp/other.log"],
    );
    db.run(
      `insert into computer_use_artifact_links(
         id, artifact_id, project_id, owner_kind, owner_id, relation, metadata_json, created_at
       ) values (?, ?, ?, 'chat_session', ?, 'attached_to', null, ?)`,
      ["link-1", "art-shared", "proj-delete", "chat-other", "2026-03-12T14:00:00.000Z"],
    );

    await service.delete({ laneId: "lane-child", deleteBranch: false });

    const remaining = db.all<{ id: string; lane_id: string | null }>(
      "select id, lane_id from computer_use_artifacts",
    );
    expect(remaining).toEqual([{ id: "art-shared", lane_id: "lane-parent" }]);
    expect(fs.existsSync(ownedFile)).toBe(false);
    expect(fs.existsSync(sharedFile)).toBe(true);

    await service.delete({ laneId: "lane-parent", deleteBranch: false });

    const afterFinalOwnerDelete = db.all<{ id: string }>("select id from computer_use_artifacts");
    expect(afterFinalOwnerDelete).toEqual([]);
    expect(fs.existsSync(sharedFile)).toBe(false);
  });

  it("keeps a proof file when a surviving artifact row uses an equivalent URI spelling", async () => {
    const events: any[] = [];
    const fake = makeFakeServices();
    const { db, service, repoRoot } = await setupWithLane({ teardown: fake, events });
    vi.mocked(runGit).mockImplementation(async (args: string[]) => {
      const laneBranchGitStub = defaultLaneBranchGitStub(args);
      if (laneBranchGitStub) return laneBranchGitStub;
      return { exitCode: 0, stdout: "", stderr: "" } as any;
    });
    vi.mocked(runGitOrThrow).mockImplementation(async () => ({ exitCode: 0, stdout: "", stderr: "" }) as any);

    const relativeUri = ".daex/artifacts/computer-use/shared-uri.png";
    const artifactFile = path.join(repoRoot, relativeUri);
    fs.mkdirSync(path.dirname(artifactFile), { recursive: true });
    fs.writeFileSync(artifactFile, "shared");

    const insertArtifact = (id: string, laneId: string, uri: string) => {
      db.run(
        `insert into computer_use_artifacts(
           id, project_id, artifact_kind, backend_style, backend_name, source_tool_name,
           original_type, title, description, uri, storage_kind, mime_type, metadata_json,
           lane_id, created_at
         ) values (?, 'proj-delete', 'screenshot', 'manual', 'ade-cli', null, null, ?, null, ?, 'file', null, '{}', ?, ?)`,
        [id, id, uri, laneId, "2026-03-12T14:00:00.000Z"],
      );
    };
    insertArtifact("art-deleted", "lane-child", relativeUri);
    insertArtifact("art-survivor", "lane-parent", `ade-artifact://project/${relativeUri}`);

    await service.delete({ laneId: "lane-child", deleteBranch: false });

    const remaining = db.all<{ id: string }>("select id from computer_use_artifacts").map((row) => row.id);
    expect(remaining).toContain("art-survivor");
    expect(remaining).not.toContain("art-deleted");
    expect(fs.existsSync(artifactFile)).toBe(true);
  });

  /** Seed a lane with the activity that ADE's lifetime counters are built from. */
  function seedLaneActivity(db: any, laneId: string) {
    const stamp = (day: string, time = "12:00:00") => `${day}T${time}.000Z`;
    db.run(
      `insert into terminal_sessions(id, lane_id, title, status, started_at, ended_at, tool_type, chat_session_id, transcript_path)
       values (?, ?, ?, 'exited', ?, ?, ?, ?, ?)`,
      ["sess-chat", laneId, "Chat", stamp("2026-03-12", "10:00:00"), stamp("2026-03-12", "10:05:00"), "claude-chat", "chat-1", "/tmp/a.log"],
    );
    db.run(
      `insert into terminal_sessions(id, lane_id, title, status, started_at, ended_at, tool_type, chat_session_id, transcript_path)
       values (?, ?, ?, 'exited', ?, null, ?, null, ?)`,
      ["sess-term", laneId, "Shell", stamp("2026-03-13", "09:00:00"), "shell", "/tmp/b.log"],
    );
    // Copied from T3 Code with its old dates: never use of this lane.
    db.run(
      `insert into terminal_sessions(id, lane_id, title, status, started_at, ended_at, tool_type, chat_session_id, transcript_path)
       values ('t3-copy', ?, 'Copy', 'completed', ?, ?, 't3-chat', 't3-copy', '/tmp/c.log')`,
      [laneId, stamp("2026-01-02"), stamp("2026-03-01")],
    );
    db.run(
      `insert into session_deltas(
         session_id, project_id, lane_id, started_at, ended_at, head_sha_start, head_sha_end,
         files_changed, insertions, deletions, touched_files_json, failure_lines_json, computed_at
       ) values (?, 'proj-delete', ?, ?, null, null, null, 4, 120, 30, '[]', '[]', ?)`,
      ["sess-chat", laneId, stamp("2026-03-12"), stamp("2026-03-12")],
    );
    db.run(
      `insert into operations(id, project_id, lane_id, kind, started_at, ended_at, status, metadata_json)
       values (?, 'proj-delete', ?, 'git_commit', ?, ?, 'succeeded', null)`,
      ["op-commit", laneId, stamp("2026-03-14"), stamp("2026-03-14")],
    );
    db.run(
      `insert into operations(id, project_id, lane_id, kind, started_at, ended_at, status, metadata_json)
       values (?, 'proj-delete', ?, 'pr_land', ?, ?, 'succeeded', null)`,
      ["op-land", laneId, stamp("2026-03-14", "15:00:00"), stamp("2026-03-14", "15:00:00")],
    );
  }

  it("keeps a lane's usage counters in a tombstone after the rows are deleted", async () => {
    const events: any[] = [];
    const fake = makeFakeServices();
    const { db, service } = await setupWithLane({ teardown: fake, events });
    vi.mocked(runGit).mockImplementation(async (args: string[]) => {
      const laneBranchGitStub = defaultLaneBranchGitStub(args);
      if (laneBranchGitStub) return laneBranchGitStub;
      return { exitCode: 0, stdout: "", stderr: "" } as any;
    });
    vi.mocked(runGitOrThrow).mockImplementation(async () => ({ exitCode: 0, stdout: "", stderr: "" }) as any);

    seedLaneActivity(db, "lane-child");

    await service.delete({ laneId: "lane-child", deleteBranch: false });

    expect(db.all("select id from terminal_sessions where lane_id = 'lane-child'")).toEqual([]);
    expect(db.all("select session_id from session_deltas where lane_id = 'lane-child'")).toEqual([]);

    const tombstone = db.get<any>("select * from lane_usage_tombstones where lane_id = 'lane-child'");
    expect(tombstone).toMatchObject({
      project_id: "proj-delete",
      lanes_created: 1,
      chat_sessions: 1,
      terminal_sessions: 1,
      files_changed: 4,
      insertions: 120,
      deletions: 30,
      commits_created: 1,
      pr_landings: 1,
      // Only the session that actually ended: 10:00 -> 10:05.
      longest_session_ms: 300_000,
    });
    // Sessions on the 12th and 13th, code movement on the 12th, git on the 14th.
    expect(decodeActiveDayKeys(tombstone.first_active_day, tombstone.active_day_bits)).toHaveLength(3);
  });

  it("keeps a deleted lane's chat history through the delete and gives it back when the lane is restored", async () => {
    // DAEX's transcript is a chat's only full history (tool cards, compaction
    // dividers, notices); the agent's own copy holds the messages only. Losing
    // it at the lane delete is losing the chat as it was.
    const events: any[] = [];
    const fake = makeFakeServices();
    const { db, service, repoRoot } = await setupWithLane({ teardown: fake, events });
    vi.mocked(runGit).mockImplementation(async (args: string[]) => {
      const laneBranchGitStub = defaultLaneBranchGitStub(args);
      if (laneBranchGitStub) return laneBranchGitStub;
      return { exitCode: 0, stdout: "", stderr: "" } as any;
    });
    vi.mocked(runGitOrThrow).mockImplementation(async () => ({ exitCode: 0, stdout: "", stderr: "" }) as any);

    const threadId = "11111111-2222-4333-8444-555555555555";
    const layout = resolveAdeLayout(repoRoot);
    fs.mkdirSync(layout.chatSessionsDir, { recursive: true });
    fs.mkdirSync(layout.chatTranscriptsDir, { recursive: true });
    fs.writeFileSync(path.join(layout.chatSessionsDir, "chat-kept.json"), JSON.stringify({ provider: "codex", threadId }));
    const transcript = [
      { sessionId: "chat-kept", timestamp: "2026-03-12T10:00:00.000Z", event: { type: "user_message", text: "Fix the build" } },
      { sessionId: "chat-kept", timestamp: "2026-03-12T10:00:01.000Z", event: { type: "command", command: "npm test", output: "ok", itemId: "cmd-1", status: "completed" } },
      { sessionId: "chat-kept", timestamp: "2026-03-12T10:00:02.000Z", event: { type: "context_compact", trigger: "manual", state: "completed" } },
      { sessionId: "chat-kept", timestamp: "2026-03-12T10:00:03.000Z", event: { type: "done", turnId: "turn-1", status: "completed" } },
    ].map((line) => JSON.stringify(line)).join("\n") + "\n";
    fs.writeFileSync(path.join(layout.chatTranscriptsDir, "chat-kept.jsonl"), transcript);
    db.run(
      `insert into terminal_sessions(id, lane_id, title, status, started_at, tool_type, transcript_path)
       values ('chat-kept', 'lane-child', 'Kept chat', 'exited', '2026-03-12T10:00:00.000Z', 'codex-chat', ?)`,
      [path.join(layout.transcriptsDir, "chat-kept.chat.jsonl")],
    );
    // A chat reopened earlier as a copy: its turns since live in its own
    // OpenCode session, and the session it was copied from stops at the copy.
    const copyRecordPath = path.join(layout.chatSessionsDir, "chat-copy.json");
    const copiedFrom = { provider: "opencode", sessionId: "ses_original", mode: "fork" };
    fs.writeFileSync(copyRecordPath, JSON.stringify({ provider: "opencode", providerSessionId: "ses_own_fork", importedFrom: copiedFrom }));
    db.run(
      `insert into terminal_sessions(id, lane_id, title, status, started_at, tool_type)
       values ('chat-copy', 'lane-child', 'Reopened chat', 'running', '2026-03-12T11:00:00.000Z', 'opencode-chat')`,
    );
    // The stop drops the copy's own session from its record (a closed chat must not resume).
    fake.agentChatService.countActiveForLane.mockReturnValue(1);
    fake.agentChatService.disposeForLane.mockImplementation(async () => {
      fs.writeFileSync(copyRecordPath, JSON.stringify({ provider: "opencode", importedFrom: copiedFrom }));
      return 1;
    });

    await service.delete({ laneId: "lane-child", deleteBranch: false });

    expect(db.get("select id from terminal_sessions where id = 'chat-kept'")).toBeNull();
    // Saved under its own session: one saved under the original would forget every turn since the reopen.
    expect(db.get("select external_id as externalId from deleted_chats where id = 'chat-copy'")).toEqual({ externalId: "ses_own_fork" });
    // The restore below is about the kept history; no OpenCode store is set up here.
    db.run("update deleted_chats set hidden_at = deleted_at, hidden_reason = 'removed' where id = 'chat-copy'");
    // The agent's copy of the conversation, in the account folder the chat ran in.
    const codexHome = path.join(repoRoot, "codex-home");
    const dayDir = path.join(codexHome, "sessions", "2026", "03", "12");
    fs.mkdirSync(dayDir, { recursive: true });
    fs.writeFileSync(path.join(dayDir, `rollout-2026-03-12T10-00-00-${threadId}.jsonl`), "{}\n");
    db.run("update deleted_chats set config_home = ? where id = 'chat-kept'", [codexHome]);

    const reopened: Array<{ fork: boolean | undefined; history: string | null; from: string | null }> = [];
    const deletedChats = createDeletedChatsService({
      db: () => db,
      logger: createLogger(),
      getLane: async (laneId) => (laneId === "lane-restored" ? { id: "lane-restored", archivedAt: null, worktreePath: path.join(repoRoot, "restored") } : null),
      listLiveProviderRefs: async () => [],
      instanceIdForHome: () => null,
      importSession: async (args, reopen) => {
        reopened.push({
          fork: args.fork,
          history: reopen.keptTranscript ? fs.readFileSync(reopen.keptTranscript.path, "utf8") : null,
          from: reopen.keptTranscript?.sessionId ?? null,
        });
        return { chatSessionId: "chat-restored", chatSummary: null } as never;
      },
      loadDetail: async () => {
        throw new Error("loadDetail should not run");
      },
      keptFiles: {
        transcriptFor: (id) => findKeptChatTranscript(layout, id),
        discard: (id) => discardKeptChatFiles(layout, id),
      },
    });

    const restored = await deletedChats.reopenWithRestoredLane({ fromLaneId: "lane-child", toLaneId: "lane-restored" });

    expect(restored).toEqual({ reopened: [{ chatSessionId: "chat-restored", title: "Kept chat" }], failed: 0 });
    // The reopened chat gets DAEX's own history back, every event of it.
    expect(reopened).toEqual([{ fork: true, history: transcript, from: "chat-kept" }]);
    // The reopened chat holds it now; the kept copy is gone.
    expect(findKeptChatTranscript(layout, "chat-kept")).toBeNull();
  });

  it("drops the PR links held by a deleted lane's sessions, including cross-lane edges", async () => {
    const events: any[] = [];
    const fake = makeFakeServices();
    const { db, service } = await setupWithLane({ teardown: fake, events });
    vi.mocked(runGit).mockImplementation(async (args: string[]) => {
      const laneBranchGitStub = defaultLaneBranchGitStub(args);
      if (laneBranchGitStub) return laneBranchGitStub;
      return { exitCode: 0, stdout: "", stderr: "" } as any;
    });
    vi.mocked(runGitOrThrow).mockImplementation(async () => ({ exitCode: 0, stdout: "", stderr: "" }) as any);

    seedLaneActivity(db, "lane-child");
    const now = "2026-03-12T12:00:00.000Z";
    db.run(
      `insert into pull_requests(
         id, project_id, lane_id, repo_owner, repo_name, github_pr_number, github_url,
         state, base_branch, head_branch, created_at, updated_at
       ) values ('pr-parent', 'proj-delete', 'lane-parent', 'arul28', 'ADE', 1630,
                 'https://github.com/arul28/ADE/pull/1630', 'open', 'main', 'ade/parent-work', ?, ?)`,
      [now, now],
    );
    // A stack-coordinator-style link: the session lives in the deleted lane,
    // the PR belongs to another lane, so the lane's own `pr_id`-keyed detach
    // cannot see it. A dangling edge would flip into a claim on `pr-parent`.
    db.run(
      `insert into pull_request_chat_sessions(id, project_id, pr_id, lane_id, session_id, created_at, updated_at)
       values ('edge-cross', 'proj-delete', 'pr-parent', 'lane-parent', 'sess-chat', ?, ?)`,
      [now, now],
    );
    db.run(
      `insert into pull_request_chat_session_dismissals(id, project_id, pr_id, session_id, created_at, updated_at)
       values ('dismissal-cross', 'proj-delete', 'pr-parent', 'sess-chat', ?, ?)`,
      [now, now],
    );

    await service.delete({ laneId: "lane-child", deleteBranch: false });

    expect(db.all("select id from pull_request_chat_sessions where session_id = 'sess-chat'")).toEqual([]);
    expect(
      db.all("select id from pull_request_chat_session_dismissals where session_id = 'sess-chat'"),
    ).toEqual([]);
    // The other lane's PR row is history and survives with its lane mapping.
    expect(db.get<{ id: string; lane_id: string }>("select id, lane_id from pull_requests where id = 'pr-parent'"))
      .toMatchObject({ id: "pr-parent", lane_id: "lane-parent" });
  });

  it("stores no free text a deleted lane could be reconstructed from", async () => {
    const events: any[] = [];
    const fake = makeFakeServices();
    const { db, service } = await setupWithLane({ teardown: fake, events });
    vi.mocked(runGit).mockImplementation(async (args: string[]) => {
      const laneBranchGitStub = defaultLaneBranchGitStub(args);
      if (laneBranchGitStub) return laneBranchGitStub;
      return { exitCode: 0, stdout: "", stderr: "" } as any;
    });
    vi.mocked(runGitOrThrow).mockImplementation(async () => ({ exitCode: 0, stdout: "", stderr: "" }) as any);

    seedLaneActivity(db, "lane-child");
    const laneRow = db.get<any>("select name, branch_ref, worktree_path from lanes where id = 'lane-child'");

    await service.delete({ laneId: "lane-child", deleteBranch: false });

    const tombstone = db.get<any>("select * from lane_usage_tombstones where lane_id = 'lane-child'");
    const serialized = JSON.stringify(tombstone);
    for (const secret of [laneRow.name, laneRow.branch_ref, laneRow.worktree_path, "Chat", "Shell", "/tmp/a.log"]) {
      expect(serialized).not.toContain(secret);
    }
    // Every value is an integer counter, a YYYY-MM-DD key, a hex bitmap, or an id.
    for (const [column, value] of Object.entries(tombstone as Record<string, unknown>)) {
      if (value == null) continue;
      if (typeof value === "number") continue;
      expect(
        column === "project_id" || column === "lane_id"
          ? /^[\w-]+$/.test(String(value))
          : /^(\d{4}-\d{2}-\d{2}|[0-9a-f]*)$/.test(String(value)),
      ).toBe(true);
    }
  });

  it("runs teardown steps before git_worktree_remove and broadcasts per-step progress", async () => {
    const events: any[] = [];
    const fake = makeFakeServices();
    fake.agentChatService.countActiveForLane.mockReturnValue(1);
    fake.agentChatService.disposeForLane.mockImplementation(async () => {
      fake.calls.push("stop_chats");
      return 1;
    });
    const { service, childPath } = await setupWithLane({ teardown: fake, events });
    // git status: clean. git_worktree_remove: succeeds. branch ref check: not found (skip branch delete).
    vi.mocked(runGit).mockImplementation(async (args: string[]) => {
      const laneBranchGitStub = defaultLaneBranchGitStub(args);
      if (laneBranchGitStub) return laneBranchGitStub;
      if (args[0] === "status") return { exitCode: 0, stdout: "", stderr: "" } as any;
      if (args[0] === "show-ref") return { exitCode: 1, stdout: "", stderr: "" } as any;
      if (args[0] === "worktree" && args[1] === "remove") {
        fake.calls.push("git_worktree_remove");
        return { exitCode: 0, stdout: "", stderr: "" } as any;
      }
      return { exitCode: 0, stdout: "", stderr: "" } as any;
    });
    vi.mocked(runGitOrThrow).mockImplementation(async () => {
      return { exitCode: 0, stdout: "", stderr: "" } as any;
    });
    // On Windows DAEX deletes the folder itself.
    vi.mocked(removeTreeOffProcess).mockImplementation(async (target) => {
      if (path.resolve(target) === path.resolve(childPath)) fake.calls.push("git_worktree_remove");
      return removeTreeForReal(target);
    });

    await service.delete({ laneId: "lane-child", deleteBranch: false });

    // Teardown happens before the git destructive step.
    const wtIdx = fake.calls.indexOf("git_worktree_remove");
    expect(fake.calls.indexOf("stop_chats")).toBeLessThan(wtIdx);
    expect(fake.calls.indexOf("stop_ptys")).toBeLessThan(wtIdx);
    expect(fake.calls.indexOf("stop_watchers")).toBeLessThan(wtIdx);

    // Final event reports overall completion.
    const last = events[events.length - 1];
    expect(last.type).toBe("lane-delete");
    expect(last.progress.overallStatus).toBe("completed");
    // git_worktree_remove step reached.
    const wtStep = last.progress.steps.find((s: any) => s.name === "git_worktree_remove");
    expect(wtStep?.status).toBe("completed");
  });

  it("removes residual worktree files before deleting the lane row", async () => {
    const events: any[] = [];
    const fake = makeFakeServices();
    const { service, db, childPath } = await setupWithLane({ teardown: fake, events });
    fs.writeFileSync(path.join(childPath, "residual.log"), "left behind by git\n", "utf8");
    // The git subcommand, past the `-c core.longpaths=true` Windows puts first (`gitLongPathArgs`).
    const subcommand = (args: string[]): string[] => {
      let start = 0;
      while (args[start] === "-c") start += 2;
      return args.slice(start);
    };

    vi.mocked(runGit).mockImplementation(async (args: string[]) => {
      const laneBranchGitStub = defaultLaneBranchGitStub(args);
      if (laneBranchGitStub) return laneBranchGitStub;
      const [command, sub] = subcommand(args);
      if (command === "status") return { exitCode: 0, stdout: "", stderr: "" } as any;
      if (command === "show-ref") return { exitCode: 1, stdout: "", stderr: "" } as any;
      if (command === "worktree" && sub === "remove") {
        fake.calls.push("git_worktree_remove");
        return { exitCode: 0, stdout: "", stderr: "" } as any;
      }
      return { exitCode: 0, stdout: "", stderr: "" } as any;
    });
    vi.mocked(runGitOrThrow).mockResolvedValue({ exitCode: 0, stdout: "", stderr: "" } as any);

    const restorePlatform = forgeLinux();
    try {
      await service.delete({ laneId: "lane-child", deleteBranch: false });
    } finally {
      restorePlatform();
    }

    expect(fs.existsSync(childPath)).toBe(false);
    expect(db.get<{ id: string }>("select id from lanes where id = ?", ["lane-child"])).toBeNull();
    // It would drop every other lane whose folder is missing right now.
    expect(vi.mocked(runGit).mock.calls.some(([args]) => {
      const [command, sub] = subcommand(args);
      return command === "worktree" && sub === "prune";
    })).toBe(false);
    const last = events[events.length - 1];
    expect(last.progress.steps.find((s: any) => s.name === "git_worktree_remove")?.detail).toContain("removed residual files");
  });

  it("recovers stale worktree directories with unreadable residual folders", async () => {
    const events: any[] = [];
    const fake = makeFakeServices();
    const { service, childPath } = await setupWithLane({ teardown: fake, events });
    const guestTrashPath = path.join(childPath, ".Trashes");
    fs.mkdirSync(guestTrashPath, { recursive: true });
    fs.chmodSync(guestTrashPath, 0o311);

    vi.mocked(runGit).mockImplementation(async (args: string[]) => {
      const laneBranchGitStub = defaultLaneBranchGitStub(args);
      if (laneBranchGitStub) return laneBranchGitStub;
      if (args[0] === "status") return { exitCode: 0, stdout: "", stderr: "" } as any;
      if (args[0] === "worktree" && args[1] === "remove") {
        return {
          exitCode: 128,
          stdout: "",
          stderr: `fatal: '${childPath}' is not a working tree`,
        } as any;
      }
      return { exitCode: 0, stdout: "", stderr: "" } as any;
    });
    vi.mocked(runGitOrThrow).mockResolvedValue({ exitCode: 0, stdout: "", stderr: "" } as any);

    try {
      await service.delete({ laneId: "lane-child", deleteBranch: false });
    } finally {
      if (fs.existsSync(guestTrashPath)) fs.chmodSync(guestTrashPath, 0o700);
    }

    expect(fs.existsSync(childPath)).toBe(false);
    const last = events[events.length - 1];
    expect(last.progress.overallStatus).toBe("completed");
    expect(last.progress.steps.find((s: any) => s.name === "git_worktree_remove")?.detail).toContain("recovered from stale state");
  });

  it("deletes the lane row and records retryable cleanup when only unregistered residual files remain", async () => {
    const events: any[] = [];
    const fake = makeFakeServices();
    const { service, db, repoRoot, childPath } = await setupWithLane({ teardown: fake, events });
    fs.writeFileSync(path.join(childPath, "residual.log"), "left behind by git\n", "utf8");
    failTreeRemovalOf(childPath, "ENOTEMPTY");

    vi.mocked(runGit).mockImplementation(async (args: string[], opts?: { cwd?: string }) => {
      const laneBranchGitStub = defaultLaneBranchGitStub(args);
      if (laneBranchGitStub) return laneBranchGitStub;
      if (args[0] === "rev-parse" && args[1] === "--path-format=absolute" && args[2] === "--show-toplevel") {
        return { exitCode: 0, stdout: `${repoRoot}\n`, stderr: "" } as any;
      }
      if (args[0] === "worktree" && args[1] === "remove") {
        expect(opts?.cwd).toBe(repoRoot);
        return {
          exitCode: 128,
          stdout: "",
          stderr: `fatal: '${childPath}' is not a working tree`,
        } as any;
      }
      if (args[0] === "show-ref") return { exitCode: 1, stdout: "", stderr: "" } as any;
      return { exitCode: 0, stdout: "", stderr: "" } as any;
    });
    vi.mocked(runGitOrThrow).mockImplementation(async (args: string[]) => {
      if (args[0] === "worktree" && args[1] === "list") return "";
      return "";
    });

    await service.list({ includeStatus: false });

    try {
      await service.delete({ laneId: "lane-child", deleteBranch: false, force: true });
    } finally {
      vi.mocked(removeTreeOffProcess).mockImplementation(removeTreeForReal);
    }

    expect(db.get<{ id: string }>("select id from lanes where id = ?", ["lane-child"])).toBeNull();
    expect(fs.existsSync(childPath)).toBe(true);
    expect(
      db.get<{ lane_id: string; worktree_path: string; attempts: number; last_error: string }>(
        "select lane_id, worktree_path, attempts, last_error from local_worktree_residual_cleanups where project_id = ? and worktree_path = ?",
        ["proj-delete", childPath],
      ),
    ).toMatchObject({
      lane_id: "lane-child",
      worktree_path: childPath,
      attempts: 0,
    });
    const last = events[events.length - 1];
    expect(last.progress.overallStatus).toBe("completed_with_warnings");
    const wtStep = last.progress.steps.find((s: any) => s.name === "git_worktree_remove");
    expect(wtStep?.status).toBe("completed");
    expect(wtStep?.detail).toContain("manual cleanup failed");

    await service.list({ includeStatus: false });

    // The list starts the sweep and returns without waiting for it; the sweep
    // removes the folder, then its record.
    await vi.waitFor(() => {
      expect(fs.existsSync(childPath)).toBe(false);
      expect(
        db.get<{ lane_id: string }>(
          "select lane_id from local_worktree_residual_cleanups where project_id = ? and worktree_path = ?",
          ["proj-delete", childPath],
        ),
      ).toBeNull();
    });
  });

  it("does not clean up non-git directories still referenced by archived lanes", async () => {
    const events: any[] = [];
    const fake = makeFakeServices();
    const { service, db, worktreesDir } = await setupWithLane({ teardown: fake, events });
    const archivedPath = path.join(worktreesDir, "archived");
    fs.mkdirSync(archivedPath, { recursive: true });
    fs.writeFileSync(path.join(archivedPath, "keep.txt"), "archived lane files\n", "utf8");
    const now = "2026-03-11T12:00:00.000Z";
    db.run(
      `
        insert into lanes(
          id, project_id, name, description, lane_type, base_ref, branch_ref, worktree_path,
          attached_root_path, is_edit_protected, parent_lane_id, color, icon, tags_json, status, created_at, archived_at
        ) values (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
      `,
      ["lane-archived", "proj-delete", "Archived", null, "worktree", "main", "feature/archived", archivedPath, null, 0, null, null, null, null, "archived", now, now],
    );
    db.run(
      `
        insert into local_worktree_residual_cleanups(
          id, project_id, lane_id, branch_ref, worktree_path, reason, attempts, last_error, created_at, updated_at
        ) values (?, ?, ?, ?, ?, 'delete_residual', 0, ?, ?, ?)
      `,
      ["cleanup-archived", "proj-delete", "lane-archived", "feature/archived", archivedPath, "stale cleanup debt", now, now],
    );

    vi.mocked(runGitOrThrow).mockImplementation(async (args: string[]) => {
      if (args[0] === "worktree" && args[1] === "list") return "";
      return "";
    });

    await service.list({ includeStatus: false });

    expect(fs.existsSync(path.join(archivedPath, "keep.txt"))).toBe(true);
    expect(
      db.get<{ lane_id: string }>(
        "select lane_id from local_worktree_residual_cleanups where project_id = ? and worktree_path = ?",
        ["proj-delete", archivedPath],
      ),
    ).not.toBeNull();
  });

  it("cleans only empty untracked directories and leaves unknown non-empty directories alone", async () => {
    const events: any[] = [];
    const fake = makeFakeServices();
    const { service, worktreesDir } = await setupWithLane({ teardown: fake, events });
    const emptyPath = path.join(worktreesDir, "empty-residual");
    const youngEmptyPath = path.join(worktreesDir, "young-empty-residual");
    const nonEmptyPath = path.join(worktreesDir, "non-empty-residual");
    fs.mkdirSync(path.join(emptyPath, ".ade"), { recursive: true });
    fs.mkdirSync(path.join(youngEmptyPath, ".ade"), { recursive: true });
    fs.mkdirSync(nonEmptyPath, { recursive: true });
    fs.writeFileSync(path.join(nonEmptyPath, "user-file.txt"), "not ours\n", "utf8");
    const oldEnough = new Date(Date.now() - 15 * 60_000);
    fs.utimesSync(path.join(emptyPath, ".ade"), oldEnough, oldEnough);
    fs.utimesSync(emptyPath, oldEnough, oldEnough);

    vi.mocked(runGitOrThrow).mockImplementation(async (args: string[]) => {
      if (args[0] === "worktree" && args[1] === "list") return "";
      return "";
    });
    // A removal that has not finished (a huge folder, or one another process
    // holds on Windows) must not hold up the list.
    let releaseRemoval!: () => void;
    const removalHeld = new Promise<void>((resolve) => { releaseRemoval = resolve; });
    vi.mocked(removeTreeOffProcess).mockImplementation(async (target) =>
      path.resolve(target) === path.resolve(emptyPath)
        ? removalHeld.then(() => removeTreeForReal(target))
        : removeTreeForReal(target));

    const lanes = await service.list({ includeStatus: false });

    expect(lanes.length).toBeGreaterThan(0);
    expect(fs.existsSync(emptyPath)).toBe(true);
    releaseRemoval();
    await vi.waitFor(() => expect(fs.existsSync(emptyPath)).toBe(false));
    expect(fs.existsSync(youngEmptyPath)).toBe(true);
    expect(fs.existsSync(path.join(nonEmptyPath, "user-file.txt"))).toBe(true);
  });

  it("answers a background delete once under way, finishes it without the caller, and takes a re-sent delete as success", async () => {
    // What a client on a slow link relies on (shared/laneDeleteFollow.ts): the
    // start answers before the slow work, a start re-sent after a lost answer
    // never fails as "already running" or "Lane not found", and the delete
    // runs once and ends on its own.
    const events: any[] = [];
    const fake = makeFakeServices();
    const { db, service } = await setupWithLane({ teardown: fake, events });
    let releaseRemove: () => void = () => undefined;
    const removeGate = new Promise<void>((resolve) => {
      releaseRemove = resolve;
    });
    vi.mocked(runGit).mockImplementation(async (args: string[]) => {
      const laneBranchGitStub = defaultLaneBranchGitStub(args);
      if (laneBranchGitStub) return laneBranchGitStub;
      if (args[0] === "worktree" && args[1] === "remove") {
        await removeGate;
        return { exitCode: 0, stdout: "", stderr: "" } as any;
      }
      return { exitCode: 0, stdout: "", stderr: "" } as any;
    });
    vi.mocked(runGitOrThrow).mockResolvedValue({ exitCode: 0, stdout: "", stderr: "" } as any);
    const onDeleted = vi.fn();

    const started = await service.delete({ laneId: "lane-child", deleteBranch: false, background: true }, { onDeleted });
    expect(started.accepted).toBe(true);
    expect(service.listDeleteProgress()[0]?.overallStatus).toBe("running");
    await expect(service.delete({ laneId: "lane-child", deleteBranch: false, background: true }))
      .resolves.toMatchObject({ accepted: true });
    const joined = service.delete({ laneId: "lane-child", deleteBranch: false });

    releaseRemove();
    await expect(joined).resolves.toMatchObject({ leftoverWorktree: null });
    expect(db.get<{ id: string }>("select id from lanes where id = ?", ["lane-child"])).toBeNull();
    expect(onDeleted).toHaveBeenCalledTimes(1);
    expect(fake.ptyService.disposeForLane).toHaveBeenCalledTimes(1);
    expect(service.listDeleteProgress()[0]?.overallStatus).toBe("completed");
    await expect(service.delete({ laneId: "lane-child", deleteBranch: false, background: true }))
      .resolves.toMatchObject({ alreadyDeleted: true });
  });

  it("waits for the running delete's checks, so a joined background delete gets the refusal", async () => {
    // A delete refused for unsaved work must refuse its duplicate too. If the
    // join answered `accepted` before the checks, the second window would
    // follow a delete that never started and never show the refusal.
    const events: any[] = [];
    const fake = makeFakeServices();
    const { db, service } = await setupWithLane({ teardown: fake, events });
    let releaseStatus: () => void = () => undefined;
    const statusGate = new Promise<void>((resolve) => {
      releaseStatus = resolve;
    });
    let markStatusReached: () => void = () => undefined;
    const statusReached = new Promise<void>((resolve) => {
      markStatusReached = resolve;
    });
    let statusCalls = 0;
    vi.mocked(runGit).mockImplementation(async (args: string[]) => {
      const laneBranchGitStub = defaultLaneBranchGitStub(args);
      if (laneBranchGitStub) return laneBranchGitStub;
      if (args[0] === "status" && args[1] === "--porcelain=v1") {
        statusCalls += 1;
        markStatusReached();
        await statusGate;
        return { exitCode: 0, stdout: " M src/app.ts\n", stderr: "" } as any;
      }
      return { exitCode: 0, stdout: "", stderr: "" } as any;
    });
    vi.mocked(runGitOrThrow).mockResolvedValue({ exitCode: 0, stdout: "", stderr: "" } as any);

    const first = service.delete({ laneId: "lane-child", deleteBranch: false, background: true });
    await statusReached;
    expect(statusCalls, "expected the first delete to be in its dirty-state check").toBe(1);

    let joinedSettled = false;
    const joined = service.delete({ laneId: "lane-child", deleteBranch: false, background: true })
      .finally(() => {
        joinedSettled = true;
      });
    // A macrotask drain: the old behavior answered the join in its first
    // microtask, before the checks finished.
    await new Promise((resolve) => setTimeout(resolve, 0));
    expect(joinedSettled, "the join must wait for the running delete's checks").toBe(false);

    releaseStatus();
    await expect(first).rejects.toThrow(/Enable force delete/);
    await expect(joined).rejects.toThrow(/Enable force delete/);
    expect(fake.ptyService.disposeForLane).not.toHaveBeenCalled();
    expect(db.get<{ id: string }>("select id from lanes where id = ?", ["lane-child"])?.id).toBe("lane-child");
    expect(events.at(-1)?.progress.overallStatus).toBe("failed");
  });

  it("deletes the lane locally when optional remote branch cleanup fails", async () => {
    const events: any[] = [];
    const fake = makeFakeServices();
    const { service, db } = await setupWithLane({ teardown: fake, events, createWorktree: false });
    vi.mocked(runGit).mockImplementation(async (args: string[]) => {
      const laneBranchGitStub = defaultLaneBranchGitStub(args);
      if (laneBranchGitStub) return laneBranchGitStub;
      if (args[0] === "show-ref") return { exitCode: 0, stdout: "", stderr: "" } as any;
      if (args[0] === "remote" && args[1] === "get-url") return { exitCode: 0, stdout: "git@example.test/repo.git\n", stderr: "" } as any;
      if (args[0] === "ls-remote") return { exitCode: 0, stdout: "abc\trefs/heads/feature/child\n", stderr: "" } as any;
      return { exitCode: 0, stdout: "", stderr: "" } as any;
    });
    vi.mocked(runGitOrThrow).mockImplementation(async (args: string[]) => {
      if (args[0] === "push") throw new Error("remote rejected delete");
      return { exitCode: 0, stdout: "", stderr: "" } as any;
    });

    await service.delete({
      laneId: "lane-child",
      deleteBranch: true,
      deleteRemoteBranch: true,
      remoteName: "origin",
    });

    const last = events[events.length - 1];
    expect(last.progress.overallStatus).toBe("completed_with_warnings");
    expect(last.progress.steps.find((s: any) => s.name === "git_branch_delete")?.status).toBe("completed");
    const remoteStep = last.progress.steps.find((s: any) => s.name === "git_remote_branch_delete");
    expect(remoteStep?.status).toBe("warning");
    expect(remoteStep?.errorMessage).toContain("remote rejected delete");
    expect(db.get<{ id: string }>("select id from lanes where id = ?", ["lane-child"])).toBeNull();
  });

  it("keeps the lane visible when required remote branch cleanup fails", async () => {
    const events: any[] = [];
    const fake = makeFakeServices();
    const { service, db } = await setupWithLane({ teardown: fake, events, createWorktree: false });
    vi.mocked(runGit).mockImplementation(async (args: string[]) => {
      const laneBranchGitStub = defaultLaneBranchGitStub(args);
      if (laneBranchGitStub) return laneBranchGitStub;
      if (args[0] === "show-ref") return { exitCode: 0, stdout: "", stderr: "" } as any;
      if (args[0] === "remote" && args[1] === "get-url") return { exitCode: 0, stdout: "git@example.test/repo.git\n", stderr: "" } as any;
      if (args[0] === "ls-remote") return { exitCode: 0, stdout: "abc\trefs/heads/feature/child\n", stderr: "" } as any;
      return { exitCode: 0, stdout: "", stderr: "" } as any;
    });
    vi.mocked(runGitOrThrow).mockImplementation(async (args: string[]) => {
      if (args[0] === "push") throw new Error("remote rejected delete");
      return { exitCode: 0, stdout: "", stderr: "" } as any;
    });

    await expect(
      service.delete({
        laneId: "lane-child",
        deleteBranch: true,
        deleteRemoteBranch: true,
        requireRemoteBranchDelete: true,
        remoteName: "origin",
      }),
    ).rejects.toThrow("remote rejected delete");

    const last = events[events.length - 1];
    expect(last.progress.overallStatus).toBe("failed");
    expect(last.progress.steps.find((s: any) => s.name === "git_branch_delete")?.status).toBe("completed");
    const remoteStep = last.progress.steps.find((s: any) => s.name === "git_remote_branch_delete");
    expect(remoteStep?.status).toBe("failed");
    expect(remoteStep?.errorMessage).toContain("remote rejected delete");
    expect(db.get<{ id: string }>("select id from lanes where id = ?", ["lane-child"])?.id).toBe("lane-child");
  });

  it("normalizes remote-shaped lane refs before deleting local and remote branches", async () => {
    const events: any[] = [];
    const fake = makeFakeServices();
    const { service, db } = await setupWithLane({ teardown: fake, events, createWorktree: false });
    db.run("update lanes set branch_ref = ? where id = ?", ["origin/feature/child", "lane-child"]);
    const gitOrThrowCalls: string[][] = [];
    vi.mocked(runGit).mockImplementation(async (args: string[]) => {
      const laneBranchGitStub = defaultLaneBranchGitStub(args);
      if (laneBranchGitStub) return laneBranchGitStub;
      if (args[0] === "show-ref") return { exitCode: 0, stdout: "", stderr: "" } as any;
      if (args[0] === "remote" && args[1] === "get-url") return { exitCode: 0, stdout: "git@example.test/repo.git\n", stderr: "" } as any;
      if (args[0] === "ls-remote") return { exitCode: 0, stdout: "abc\trefs/heads/feature/child\n", stderr: "" } as any;
      return { exitCode: 0, stdout: "", stderr: "" } as any;
    });
    vi.mocked(runGitOrThrow).mockImplementation(async (args: string[]) => {
      gitOrThrowCalls.push(args);
      return { exitCode: 0, stdout: "", stderr: "" } as any;
    });

    await service.delete({
      laneId: "lane-child",
      deleteBranch: true,
      deleteRemoteBranch: true,
      remoteName: "origin",
    });

    expect(runGit).toHaveBeenCalledWith(
      ["ls-remote", "--heads", "origin", "refs/heads/feature/child"],
      expect.objectContaining({ timeoutMs: 30_000 }),
    );
    expect(gitOrThrowCalls).toContainEqual(["branch", "-D", "feature/child"]);
    expect(gitOrThrowCalls).toContainEqual(["push", "origin", "--delete", "feature/child"]);
    const last = events[events.length - 1];
    expect(last.progress.overallStatus).toBe("completed");
  });

  it("cleans lane-owned database state when deleting a lane", async () => {
    const events: any[] = [];
    const fake = makeFakeServices();
    const { service, db, repoRoot, childPath } = await setupWithLane({ teardown: fake, events, createWorktree: false });
    const projectId = "proj-delete";
    const now = "2026-03-11T12:30:00.000Z";

    db.run(
      `
        insert into lane_branch_profiles(
          id, project_id, lane_id, branch_ref, normalized_branch_ref, base_ref,
          parent_lane_id, source_branch_ref, created_at, updated_at, last_checked_out_at
        ) values (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
      `,
      ["profile-child", projectId, "lane-child", "feature/child", "feature/child", "feature/parent", null, null, now, now, null],
    );
    db.run(
      `
        insert into lane_branch_profiles(
          id, project_id, lane_id, branch_ref, normalized_branch_ref, base_ref,
          parent_lane_id, source_branch_ref, created_at, updated_at, last_checked_out_at
        ) values (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
      `,
      ["profile-parent-ref", projectId, "lane-parent", "feature/parent-next", "feature/parent-next", "feature/child", "lane-child", null, now, now, null],
    );
    db.run("insert into lane_state_snapshots(lane_id, updated_at) values (?, ?)", ["lane-child", now]);
    db.run(
      "insert into conflict_predictions(id, project_id, lane_a_id, lane_b_id, status, predicted_at) values (?, ?, ?, ?, ?, ?)",
      ["prediction-child", projectId, "lane-child", "lane-parent", "open", now],
    );
    db.run(
      "insert into conflict_proposals(id, project_id, lane_id, peer_lane_id, prediction_id, source, diff_patch, status, created_at, updated_at) values (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)",
      ["proposal-child", projectId, "lane-child", "lane-parent", "prediction-child", "ai", "diff --git a/file b/file", "open", now, now],
    );
    db.run(
      "insert into files_workspaces(id, kind, lane_id, name, root_path, updated_at) values (?, ?, ?, ?, ?, ?)",
      ["workspace-child", "lane", "lane-child", "Child", childPath, now],
    );
    db.run(
      "insert into file_directory_snapshots(workspace_id, parent_path, include_hidden, nodes_json, updated_at) values (?, ?, ?, ?, ?)",
      ["workspace-child", "", 0, "[]", now],
    );
    db.run(
      "insert into terminal_sessions(id, lane_id, title, started_at, transcript_path, status) values (?, ?, ?, ?, ?, ?)",
      ["session-child", "lane-child", "Child session", now, path.join(repoRoot, "session.log"), "ended"],
    );
    db.run(
      `
        insert into claude_sessions(session_id, lane_id, chat_session_id, title, tags_json, created_at, updated_at)
        values (?, ?, ?, ?, ?, ?, ?)
      `,
      ["chat-child", "lane-child", null, "Child chat", null, now, now],
    );
    db.run(
      `
        insert into session_linear_issues(
          id, project_id, session_id, lane_id, issue_id, issue_json, role, source,
          include_in_pr, close_on_merge, evidence_json, created_at, updated_at
        ) values (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
      `,
      ["session-link-terminal", projectId, "session-child", "lane-child", "issue-child", JSON.stringify(makeLinearIssue()), "worked", "chat_attach", 1, 0, null, now, now],
    );
    db.run(
      `
        insert into session_linear_issues(
          id, project_id, session_id, lane_id, issue_id, issue_json, role, source,
          include_in_pr, close_on_merge, evidence_json, created_at, updated_at
        ) values (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
      `,
      ["session-link-chat", projectId, "chat-child", "lane-child", "issue-child", JSON.stringify(makeLinearIssue()), "worked", "chat_attach", 1, 0, null, now, now],
    );
    db.run(
      `
        insert into session_deltas(
          session_id, project_id, lane_id, started_at, files_changed, insertions, deletions,
          touched_files_json, failure_lines_json, computed_at
        ) values (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
      `,
      ["session-child", projectId, "lane-child", now, 1, 2, 3, "[]", "[]", now],
    );
    db.run(
      "insert into checkpoints(id, project_id, lane_id, session_id, sha, created_at) values (?, ?, ?, ?, ?, ?)",
      ["checkpoint-child", projectId, "lane-child", "session-child", "abc123", now],
    );
    db.run(
      "insert into operations(id, project_id, lane_id, kind, started_at, status) values (?, ?, ?, ?, ?, ?)",
      ["operation-child", projectId, "lane-child", "checkout", now, "completed"],
    );
    db.run(
      "insert into packs_index(pack_key, project_id, lane_id, pack_type, pack_path, deterministic_updated_at) values (?, ?, ?, ?, ?, ?)",
      ["pack-child", projectId, "lane-child", "lane", path.join(repoRoot, "pack.json"), now],
    );
    db.run(
      "insert into test_runs(id, project_id, lane_id, suite_key, started_at, status, log_path) values (?, ?, ?, ?, ?, ?, ?)",
      ["test-run-child", projectId, "lane-child", "unit", now, "passed", path.join(repoRoot, "test.log")],
    );
    db.run(
      `
        insert into lane_worktree_locks(
          worktree_key, worktree_path, lane_id, owner_kind, owner_label, token,
          created_at, heartbeat_at, expires_at
        ) values (?, ?, ?, ?, ?, ?, ?, ?, ?)
      `,
      ["child-key", childPath, "lane-child", "pr", "PR #1", "token", now, now, now],
    );

    db.run(
      `
        insert into pull_requests(
          id, project_id, lane_id, repo_owner, repo_name, github_pr_number, github_url,
          state, base_branch, head_branch, created_at, updated_at
        ) values (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
      `,
      ["pr-child", projectId, "lane-child", "acme", "demo", 1, "https://example.com/pr/1", "open", "main", "feature/child", now, now],
    );
    db.run(
      `
        insert into pull_requests(
          id, project_id, lane_id, repo_owner, repo_name, github_pr_number, github_url,
          state, base_branch, head_branch, created_at, updated_at
        ) values (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
      `,
      ["pr-parent", projectId, "lane-parent", "acme", "demo", 2, "https://example.com/pr/2", "open", "main", "feature/parent", now, now],
    );
    db.run("insert into pull_request_snapshots(pr_id, updated_at) values (?, ?)", ["pr-child", now]);
    db.run(
      `
        insert into pr_auto_link_ignores(
          project_id, repo_owner, repo_name, github_pr_number, lane_id, head_branch, created_at
        ) values (?, ?, ?, ?, ?, ?, ?)
      `,
      [projectId, "acme", "demo", 1, "lane-child", "feature/child", now],
    );
    await service.delete({ laneId: "lane-child", deleteBranch: false });

    const count = (table: string, where: string, params: any[] = []) =>
      Number(db.get<{ count: number }>(`select count(1) as count from ${table} where ${where}`, params)?.count ?? 0);

    expect(count("lanes", "id = ?", ["lane-child"])).toBe(0);
    expect(count("lane_branch_profiles", "lane_id = ?", ["lane-child"])).toBe(0);
    expect(count("lane_state_snapshots", "lane_id = ?", ["lane-child"])).toBe(0);
    expect(count("conflict_predictions", "lane_a_id = ? or lane_b_id = ?", ["lane-child", "lane-child"])).toBe(0);
    expect(count("conflict_proposals", "lane_id = ? or peer_lane_id = ?", ["lane-child", "lane-child"])).toBe(0);
    expect(count("files_workspaces", "lane_id = ?", ["lane-child"])).toBe(0);
    expect(count("file_directory_snapshots", "workspace_id = ?", ["workspace-child"])).toBe(0);
    // The PR row is DETACHED, not deleted: a merged PR outlives its lane, and deleting
    // the row is what made merged PRs render as `unmapped` in the PRs tab.
    expect(count("pull_requests", "id = ?", ["pr-child"])).toBe(1);
    const detachedPr = db.get<{
      lane_id: string;
      detached_at: string | null;
      detached_lane_name: string | null;
      detached_provenance: string | null;
    }>(
      "select lane_id, detached_at, detached_lane_name, detached_provenance from pull_requests where id = ?",
      ["pr-child"],
    );
    expect(detachedPr?.detached_at).toBeTruthy();
    // lane_id deliberately still points at the deleted lane — it is NOT NULL, CRR
    // strips the FK, and it stays useful as a provenance key.
    expect(detachedPr?.lane_id).toBe("lane-child");
    expect(detachedPr?.detached_lane_name).toBeTruthy();
    expect(JSON.parse(detachedPr?.detached_provenance ?? "{}")).toMatchObject({
      chats: expect.any(Number),
      artifacts: expect.any(Number),
      checkpoints: expect.any(Number),
    });
    // The snapshot row survives with the bulky kinds purged, so storage does not grow.
    expect(count("pull_request_snapshots", "pr_id = ?", ["pr-child"])).toBe(1);
    expect(
      db.get<{ files_json: string | null; checks_json: string | null }>(
        "select files_json, checks_json, comments_json, reviews_json from pull_request_snapshots where pr_id = ?",
        ["pr-child"],
      ),
    ).toEqual({ files_json: null, checks_json: null, comments_json: null, reviews_json: null });
    expect(count("pr_auto_link_ignores", "lane_id = ?", ["lane-child"])).toBe(0);
    expect(count("claude_sessions", "lane_id = ?", ["lane-child"])).toBe(0);
    expect(count("session_linear_issues", "lane_id = ? or session_id in (?, ?)", ["lane-child", "session-child", "chat-child"])).toBe(0);
    expect(count("terminal_sessions", "lane_id = ?", ["lane-child"])).toBe(0);
    expect(count("session_deltas", "lane_id = ?", ["lane-child"])).toBe(0);
    expect(count("checkpoints", "lane_id = ?", ["lane-child"])).toBe(0);
    expect(count("operations", "lane_id = ?", ["lane-child"])).toBe(0);
    expect(count("packs_index", "lane_id = ?", ["lane-child"])).toBe(0);
    expect(count("test_runs", "lane_id = ?", ["lane-child"])).toBe(0);
    expect(count("lane_worktree_locks", "lane_id = ?", ["lane-child"])).toBe(0);
  });

  it("continues lane delete with a warning when active chat teardown fails", async () => {
    const events: any[] = [];
    const fake = makeFakeServices();
    fake.agentChatService.countActiveForLane.mockReturnValue(1);
    fake.agentChatService.disposeForLane.mockRejectedValue(new Error("chat refused to close"));
    const { service, db } = await setupWithLane({ teardown: fake, events, createWorktree: false });
    vi.mocked(runGit).mockResolvedValue({ exitCode: 0, stdout: "", stderr: "" } as any);
    vi.mocked(runGitOrThrow).mockResolvedValue({ exitCode: 0, stdout: "", stderr: "" } as any);

    await service.delete({ laneId: "lane-child", deleteBranch: false });

    expect(db.get<{ id: string }>("select id from lanes where id = ?", ["lane-child"])).toBeNull();
    const last = events[events.length - 1];
    expect(last.progress.overallStatus).toBe("completed_with_warnings");
    expect(last.progress.steps.find((s: any) => s.name === "stop_chats")?.status).toBe("warning");
  });

  it("getDeleteRisk reports chats, ptys, watchers, and unpushed commits", async () => {
    const events: any[] = [];
    const fake = makeFakeServices();
    fake.agentChatService.countActiveForLane.mockReturnValue(1);
    const { service } = await setupWithLane({ teardown: fake, events });
    // 3 unpushed commits + remote branch exists.
    vi.mocked(runGit).mockImplementation(async (args: string[]) => {
      if (args[0] === "for-each-ref" && args.at(-1) === "refs/heads/feature/child") return { exitCode: 0, stdout: "refs/heads/feature/child\n", stderr: "" } as any;
      if (args[0] === "rev-parse" && args.at(-1) === "refs/heads/feature/child^{commit}") return { exitCode: 0, stdout: "a".repeat(40), stderr: "" } as any;
      const laneBranchGitStub = defaultLaneBranchGitStub(args);
      if (laneBranchGitStub) return laneBranchGitStub;
      if (args[0] === "status") return { exitCode: 0, stdout: "", stderr: "" } as any;
      if (args[0] === "rev-list") return { exitCode: 0, stdout: "3", stderr: "" } as any;
      if (args[0] === "ls-remote") return { exitCode: 0, stdout: "abc123\trefs/heads/feature/child", stderr: "" } as any;
      return { exitCode: 0, stdout: "", stderr: "" } as any;
    });

    const risk = await service.getDeleteRisk("lane-child");
    expect(risk.activeChatCount).toBe(1);
    expect(risk.activePtyCount).toBe(2);
    expect(risk.activeWatcherCount).toBe(1);
    expect(risk.hasUnpushedCommits).toBe(true);
    expect(risk.unpushedCommitCount).toBe(3);
    expect(risk.remoteBranchExists).toBe(true);
  });
});

// ---------------------------------------------------------------------------
// laneService - branchSwitch (merged from laneService.branchSwitch.test.ts)
// ---------------------------------------------------------------------------

describe("laneService - branchSwitch", () => {
  const BSW_NOW = "2026-04-25T10:00:00.000Z";

  function seedBswProject(db: any, args: { projectId: string; repoRoot: string }) {
    db.run(
      "insert into projects(id, root_path, display_name, default_base_ref, created_at, last_opened_at) values (?, ?, ?, ?, ?, ?)",
      [args.projectId, args.repoRoot, "demo", "main", BSW_NOW, BSW_NOW],
    );
  }

  function insertBswLane(db: any, args: {
    id: string;
    projectId: string;
    name: string;
    laneType: "primary" | "worktree";
    branchRef: string;
    baseRef?: string;
    worktreePath: string;
    parentLaneId?: string | null;
    status?: string;
  }) {
    db.run(
      `insert into lanes(
        id, project_id, name, description, lane_type, base_ref, branch_ref, worktree_path,
        attached_root_path, is_edit_protected, parent_lane_id, color, icon, tags_json, status, created_at, archived_at
      ) values (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      [
        args.id,
        args.projectId,
        args.name,
        null,
        args.laneType,
        args.baseRef ?? "main",
        args.branchRef,
        args.worktreePath,
        null,
        args.laneType === "primary" ? 1 : 0,
        args.parentLaneId ?? null,
        null,
        null,
        null,
        args.status ?? "active",
        BSW_NOW,
        args.status === "archived" ? BSW_NOW : null,
      ],
    );
  }

  function makeRunGitResponder(custom?: (args: string[], opts: any) => { exitCode: number; stdout: string; stderr: string } | null) {
    return async (args: string[], opts: any = {}) => {
      if (custom) {
        const v = custom(args, opts);
        if (v) return v;
      }
      if (args[0] === "rev-parse" && args[1] === "--symbolic-full-name" && args[2] === "HEAD") {
        return { exitCode: 0, stdout: "refs/heads/main\n", stderr: "" };
      }
      if (args[0] === "rev-parse" && args[1] === "--path-format=absolute" && args[2] === "--git-dir") {
        return { exitCode: 1, stdout: "", stderr: "fatal: no git dir" };
      }
      if (args[0] === "rev-parse" && args[1] === "--abbrev-ref" && args[2] === "--symbolic-full-name" && args[3] === "@{upstream}") {
        return { exitCode: 1, stdout: "", stderr: "no upstream" };
      }
      if (args[0] === "rev-parse" && args[1] === "@{upstream}") {
        return { exitCode: 1, stdout: "", stderr: "no upstream" };
      }
      if (args[0] === "rev-list" && args[1] === "--left-right" && args[2] === "--count") {
        return { exitCode: 0, stdout: "0\t0\n", stderr: "" };
      }
      if (args[0] === "status" && String(args[1]).startsWith("--porcelain")) {
        return { exitCode: 0, stdout: "", stderr: "" };
      }
      return { exitCode: 1, stdout: "", stderr: `unhandled: ${args.join(" ")}` };
    };
  }

  function makeBswService(db: any, projectRoot: string, projectId: string, ctoChatId?: string) {
    return createLaneService({
      teardownDeps: {
        agentChatService: {
          countActiveForLane: () => 0,
          disposeForLane: async () => 0,
          sessionIdentityKeyNow: (id) => id === ctoChatId ? "cto" : null,
        },
      },
      db,
      projectRoot,
      projectId,
      defaultBaseRef: "main",
      worktreesDir: path.join(projectRoot, "worktrees"),
      logger: createLogger(),
    });
  }

  describe("previewBranchSwitch", () => {
    beforeEach(() => {
      vi.mocked(getHeadSha).mockReset();
      vi.mocked(runGit).mockReset();
      vi.mocked(runGitOrThrow).mockReset();
    });

    it("flags dirty worktree, duplicate owner, and active terminal sessions", async () => {
      const repoRoot = makeTempRepoRoot("ade-bsw-prev-flags-");
      const db = await openFreshKvDb(path.join(repoRoot, "kv.sqlite"), createLogger());
      try {
        seedBswProject(db, { projectId: "proj-1", repoRoot });
        insertBswLane(db, { id: "lane-src", projectId: "proj-1", name: "Source", laneType: "worktree", branchRef: "feature/src", worktreePath: path.join(repoRoot, "src") });
        insertBswLane(db, { id: "lane-other", projectId: "proj-1", name: "Other Lane", laneType: "worktree", branchRef: "feature/target", worktreePath: path.join(repoRoot, "other") });

        db.run(
          `insert into terminal_sessions(id, lane_id, tracked, title, started_at, status, transcript_path)
           values (?, ?, ?, ?, ?, ?, ?)`,
          ["term-1", "lane-src", 1, "shell", BSW_NOW, "running", path.join(repoRoot, "t.log")],
        );
        // The CTO's chat never ends: counting it would ask before every switch.
        db.run(
          `insert into terminal_sessions(id, lane_id, tracked, title, started_at, status, transcript_path, tool_type)
           values ('cto-chat', 'lane-src', 1, 'CTO', ?, 'running', '/tmp/cto.log', 'claude-chat')`,
          [BSW_NOW],
        );

        vi.mocked(runGit).mockImplementation(makeRunGitResponder((args, opts) => {
          if (args[0] === "show-ref" && args[1] === "--verify" && args[2] === "--quiet") {
            if (args[3] === "refs/heads/feature/target") return { exitCode: 0, stdout: "", stderr: "" };
          }
          if (args[0] === "status" && String(args[1]).startsWith("--porcelain") && opts.cwd === path.join(repoRoot, "src")) {
            return { exitCode: 0, stdout: " M file.ts\n", stderr: "" };
          }
          return null;
        }) as any);

        const service = makeBswService(db, repoRoot, "proj-1", "cto-chat");
        const preview = await service.previewBranchSwitch({ laneId: "lane-src", branchName: "feature/target" });

        expect(preview.laneId).toBe("lane-src");
        expect(preview.dirty).toBe(true);
        expect(preview.duplicateLaneId).toBe("lane-other");
        expect(preview.duplicateLaneName).toBe("Other Lane");
        expect(preview.activeWork.map((w) => [w.kind, w.id])).toEqual([["terminal", "term-1"]]);
        expect(preview.targetBranchRef).toBe("feature/target");
        expect(preview.mode).toBe("existing");
      } finally {
        db.close();
        fs.rmSync(repoRoot, { recursive: true, force: true });
      }
    });

  });

  describe("switchBranch", () => {
    beforeEach(() => {
      vi.mocked(getHeadSha).mockReset();
      vi.mocked(runGit).mockReset();
      vi.mocked(runGitOrThrow).mockReset();
    });

    it("refuses to switch when the lane has uncommitted changes", async () => {
      const repoRoot = makeTempRepoRoot("ade-bsw-switch-dirty-");
      const db = await openFreshKvDb(path.join(repoRoot, "kv.sqlite"), createLogger());
      try {
        seedBswProject(db, { projectId: "proj-1", repoRoot });
        insertBswLane(db, { id: "lane-d", projectId: "proj-1", name: "D", laneType: "worktree", branchRef: "feature/d", worktreePath: path.join(repoRoot, "d") });

        vi.mocked(runGit).mockImplementation(makeRunGitResponder((args, opts) => {
          if (args[0] === "show-ref" && args[3] === "refs/heads/main") return { exitCode: 0, stdout: "", stderr: "" };
          if (args[0] === "status" && String(args[1]).startsWith("--porcelain") && opts.cwd === path.join(repoRoot, "d")) {
            return { exitCode: 0, stdout: " M src/foo.ts\n", stderr: "" };
          }
          return null;
        }) as any);

        const service = makeBswService(db, repoRoot, "proj-1");
        await expect(service.switchBranch({ laneId: "lane-d", branchName: "main" }))
          .rejects.toThrow(/uncommitted changes/);
      } finally {
        db.close();
        fs.rmSync(repoRoot, { recursive: true, force: true });
      }
    });

    it("refuses to switch to a branch that is already active in another lane", async () => {
      const repoRoot = makeTempRepoRoot("ade-bsw-switch-dup-");
      const db = await openFreshKvDb(path.join(repoRoot, "kv.sqlite"), createLogger());
      try {
        seedBswProject(db, { projectId: "proj-1", repoRoot });
        insertBswLane(db, { id: "lane-src", projectId: "proj-1", name: "Source", laneType: "worktree", branchRef: "feature/src", worktreePath: path.join(repoRoot, "src") });
        insertBswLane(db, { id: "lane-other", projectId: "proj-1", name: "Other Lane", laneType: "worktree", branchRef: "feature/duplicate", worktreePath: path.join(repoRoot, "other") });

        vi.mocked(runGit).mockImplementation(makeRunGitResponder((args) => {
          if (args[0] === "show-ref" && args[3] === "refs/heads/feature/duplicate") return { exitCode: 0, stdout: "", stderr: "" };
          return null;
        }) as any);

        const service = makeBswService(db, repoRoot, "proj-1");
        await expect(service.switchBranch({ laneId: "lane-src", branchName: "feature/duplicate" }))
          .rejects.toThrow(/already active in lane 'Other Lane'/);
      } finally {
        db.close();
        fs.rmSync(repoRoot, { recursive: true, force: true });
      }
    });

    it("refuses to switch when active work exists and acknowledgeActiveWork is not set", async () => {
      const repoRoot = makeTempRepoRoot("ade-bsw-switch-active-");
      const db = await openFreshKvDb(path.join(repoRoot, "kv.sqlite"), createLogger());
      try {
        seedBswProject(db, { projectId: "proj-1", repoRoot });
        insertBswLane(db, { id: "lane-a", projectId: "proj-1", name: "A", laneType: "worktree", branchRef: "feature/a", worktreePath: path.join(repoRoot, "a") });

        db.run(
          `insert into terminal_sessions(id, lane_id, tracked, title, started_at, status, transcript_path)
           values (?, ?, ?, ?, ?, ?, ?)`,
          ["t-1", "lane-a", 1, "shell", BSW_NOW, "running", path.join(repoRoot, "t.log")],
        );

        vi.mocked(runGit).mockImplementation(makeRunGitResponder((args) => {
          if (args[0] === "show-ref" && args[3] === "refs/heads/main") return { exitCode: 0, stdout: "", stderr: "" };
          return null;
        }) as any);

        const service = makeBswService(db, repoRoot, "proj-1");
        await expect(service.switchBranch({ laneId: "lane-a", branchName: "main" }))
          .rejects.toThrow(/active sessions/);
      } finally {
        db.close();
        fs.rmSync(repoRoot, { recursive: true, force: true });
      }
    });

  });
});

describe("laneService createWorktreeLane orphan cleanup", () => {
  beforeEach(() => {
    vi.mocked(getHeadSha).mockReset();
    vi.mocked(runGit).mockReset();
    vi.mocked(runGitOrThrow).mockReset();
  });

  it("removes the created worktree and branch when the lane-row insert fails", async () => {
    const repoRoot = makeTempRepoRoot("ade-lane-service-create-cleanup-");
    const realDb = await openFreshKvDb(path.join(repoRoot, "kv.sqlite"), createLogger());
    const now = "2026-05-12T20:00:00.000Z";
    realDb.run(
      "insert into projects(id, root_path, display_name, default_base_ref, created_at, last_opened_at) values (?, ?, ?, ?, ?, ?)",
      ["proj-create-cleanup", repoRoot, "demo", "main", now, now],
    );

    // Inject a failure on the `insert into lanes(...)` AFTER `git worktree add`
    // already succeeded, simulating a DB write that orphans the worktree.
    const db = new Proxy(realDb, {
      get(target, prop, receiver) {
        if (prop === "run") {
          return (sql: string, params?: unknown[]) => {
            if (/insert into lanes\(/i.test(sql)) {
              throw new Error("simulated lane insert failure");
            }
            return (target.run as (sql: string, params?: unknown[]) => void)(sql, params as never);
          };
        }
        return Reflect.get(target, prop, receiver);
      },
    });

    let worktreeAdded = false;
    let worktreeRemoved = false;
    let branchDeleted = false;

    vi.mocked(runGitOrThrow).mockImplementation(async (args: string[]) => {
      if (args[0] === "worktree" && args[1] === "add") {
        worktreeAdded = true;
        return { exitCode: 0, stdout: "", stderr: "" } as any;
      }
      if (args[0] === "worktree" && args[1] === "remove") {
        worktreeRemoved = true;
        return { exitCode: 0, stdout: "", stderr: "" } as any;
      }
      return { exitCode: 0, stdout: "", stderr: "" } as any;
    });

    vi.mocked(runGit).mockImplementation(async (args: string[]) => {
      // `worktree add -b` made the lane branch, so cleanup finds it.
      if (worktreeAdded && args[0] === "show-ref") return { exitCode: 0, stdout: "", stderr: "" };
      const laneBranchGitStub = defaultLaneBranchGitStub(args);
      if (laneBranchGitStub) return laneBranchGitStub;
      if (args[0] === "rev-parse" && args[1] === "--verify" && args[2] === "--quiet") return { exitCode: 0, stdout: "sha-main\n", stderr: "" };
      if (args[0] === "branch" && args[1] === "-D") {
        branchDeleted = true;
        return { exitCode: 0, stdout: "", stderr: "" };
      }
      return { exitCode: 0, stdout: "", stderr: "" };
    });

    const service = createLaneService({
      db,
      projectRoot: repoRoot,
      projectId: "proj-create-cleanup",
      defaultBaseRef: "main",
      worktreesDir: path.join(repoRoot, "worktrees"),
    });

    try {
      await expect(
        service.create({ name: "ENG-9 Orphan guard" }),
      ).rejects.toThrow(/simulated lane insert failure/);

      // The worktree was created, so cleanup must remove it and the branch.
      expect(worktreeAdded).toBe(true);
      expect(worktreeRemoved).toBe(true);
      expect(branchDeleted).toBe(true);

      // No lane row was persisted for the failed create.
      const rows = realDb.all<{ id: string }>(
        "select id from lanes where project_id = ?",
        ["proj-create-cleanup"],
      );
      expect(rows).toHaveLength(0);
    } finally {
      realDb.close();
      fs.rmSync(repoRoot, { recursive: true, force: true });
    }
  });
});

describe("laneService branch drift", () => {
  beforeEach(() => {
    vi.mocked(getHeadSha).mockReset();
    vi.mocked(runGit).mockReset();
    vi.mocked(runGitOrThrow).mockReset();
  });

  /**
   * Permissive git stub: everything the lane-status refresh needs, with a
   * per-worktree HEAD branch so drift can be simulated.
   */
  function stubDriftGit(args: {
    repoRoot: string;
    headBranchByPath: Record<string, string>;
    dirtyPaths?: string[];
    /** `git rev-list --count <old> --not HEAD --remotes`: local-only commits HEAD lacks; null = git fails. */
    commitsOnlyOnOldBranch?: number | null;
    /** The old branch no longer exists locally (`show-ref --verify` fails). */
    missingBranches?: string[];
    /** `git reflog show` bodies per worktree, for rename-vs-missing classification. */
    reflogSubjectsByPath?: Record<string, string>;
  }) {
    const checkouts: Array<{ cwd: string; branch: string }> = [];
    vi.mocked(runGitOrThrow).mockImplementation(async (gitArgs: string[], opts?: { cwd?: string }) => {
      if (gitArgs[0] === "checkout") {
        checkouts.push({ cwd: opts?.cwd ?? "", branch: gitArgs[gitArgs.length - 1] ?? "" });
      }
      return "";
    });
    vi.mocked(runGit).mockImplementation(async (gitArgs: string[], opts?: { cwd?: string }) => {
      const laneBranchGitStub = defaultLaneBranchGitStub(gitArgs);
      if (laneBranchGitStub) return laneBranchGitStub;
      const cwd = opts?.cwd ?? args.repoRoot;
      const head = args.headBranchByPath[cwd] ?? "main";
      const dirty = (args.dirtyPaths ?? []).includes(cwd);
      if (gitArgs[0] === "rev-parse" && gitArgs[1] === "--path-format=absolute" && gitArgs[2] === "--show-toplevel") {
        return { exitCode: 0, stdout: `${cwd}\n`, stderr: "" };
      }
      if (gitArgs[0] === "symbolic-ref") {
        return { exitCode: 0, stdout: `refs/heads/${head}\n`, stderr: "" };
      }
      if (gitArgs[0] === "status" && String(gitArgs[1]).startsWith("--porcelain=v2")) {
        const body = dirty ? "1 .M N... 100644 100644 100644 aaa bbb src/app.ts\n" : "";
        return { exitCode: 0, stdout: `# branch.oid abc\n# branch.head ${head}\n${body}`, stderr: "" };
      }
      if (gitArgs[0] === "status") {
        return { exitCode: 0, stdout: dirty ? " M src/app.ts\n" : "", stderr: "" };
      }
      if (gitArgs[0] === "show-ref") {
        const missing = (args.missingBranches ?? []).some((branch) => gitArgs.includes(`refs/heads/${branch}`));
        return { exitCode: missing ? 1 : 0, stdout: "", stderr: "" };
      }
      if (gitArgs[0] === "reflog") {
        return { exitCode: 0, stdout: args.reflogSubjectsByPath?.[cwd] ?? "", stderr: "" };
      }
      if (gitArgs[0] === "rev-list" && gitArgs[1] === "--count") {
        if (args.commitsOnlyOnOldBranch === null) return { exitCode: 128, stdout: "", stderr: "fatal: bad revision" };
        return { exitCode: 0, stdout: `${args.commitsOnlyOnOldBranch ?? 0}\n`, stderr: "" };
      }
      return { exitCode: 1, stdout: "", stderr: "" };
    });
    return { checkouts };
  }

  it("switch-back refuses on a dirty worktree and leaves branch_ref untouched", async () => {
    const repoRoot = makeTempRepoRoot("ade-lane-drift-dirty-");
    const db = await openFreshKvDb(path.join(repoRoot, "kv.sqlite"), createLogger());
    await seedProjectAndStack(db, { projectId: "proj-drift-dirty", repoRoot });
    const childPath = path.join(repoRoot, "child");
    const { checkouts } = stubDriftGit({
      repoRoot,
      headBranchByPath: { [childPath]: "hotfix-auth" },
      dirtyPaths: [childPath],
    });

    const service = createLaneService({
      db,
      projectRoot: repoRoot,
      projectId: "proj-drift-dirty",
      defaultBaseRef: "main",
      worktreesDir: path.join(repoRoot, "worktrees"),
    });

    await expect(
      service.resolveBranchDrift({ laneId: "lane-child", resolution: "switch-back" }),
    ).rejects.toThrow(/uncommitted changes/i);
    expect(checkouts).toHaveLength(0);
    expect(db.get("select branch_ref from lanes where id = ?", ["lane-child"])).toMatchObject({
      branch_ref: "feature/child",
    });
  });

  it.each([
    {
      label: "a renamed branch",
      reflog: "Branch: renamed refs/heads/feature/child to refs/heads/hotfix-auth",
      kind: "renamed",
      message: /was renamed to 'hotfix-auth'/i,
    },
    {
      label: "a branch deleted with no rename evidence",
      reflog: undefined,
      kind: "missing",
      message: /no longer exists/i,
    },
  ] as Array<{ label: string; reflog?: string; kind: "renamed" | "missing"; message: RegExp }>)(
    "classifies $label and refuses switch-back without touching the worktree",
    async ({ reflog, kind, message }) => {
      const repoRoot = makeTempRepoRoot("ade-lane-drift-kind-");
      const db = await openFreshKvDb(path.join(repoRoot, "kv.sqlite"), createLogger());
      await seedProjectAndStack(db, { projectId: "proj-drift-kind", repoRoot });
      const childPath = path.join(repoRoot, "child");
      const { checkouts } = stubDriftGit({
        repoRoot,
        headBranchByPath: { [childPath]: "hotfix-auth" },
        // The recorded branch is gone; only the reflog can tell a rename from a delete.
        missingBranches: ["feature/child"],
        reflogSubjectsByPath: reflog ? { [childPath]: `${reflog}\n` } : undefined,
      });

      const service = createLaneService({
        db,
        projectRoot: repoRoot,
        projectId: "proj-drift-kind",
        defaultBaseRef: "main",
        worktreesDir: path.join(repoRoot, "worktrees"),
      });

      const lanes = await service.list({ includeStatus: true });
      expect(lanes.find((lane) => lane.id === "lane-child")?.branchDrift).toEqual({
        expectedBranchRef: "feature/child",
        headBranchRef: "hotfix-auth",
        kind,
      });
      // The act-now read carries the same classification the list does.
      expect(await service.getBranchDrift({ laneId: "lane-child" })).toEqual({
        expectedBranchRef: "feature/child",
        headBranchRef: "hotfix-auth",
        kind,
      });

      await expect(
        service.resolveBranchDrift({ laneId: "lane-child", resolution: "switch-back" }),
      ).rejects.toThrow(message);
      expect(checkouts).toHaveLength(0);
      expect(db.get("select branch_ref from lanes where id = ?", ["lane-child"])).toMatchObject({
        branch_ref: "feature/child",
      });
    },
  );

  it.each([
    { label: "a name that restates the old branch", laneName: "feature/child" },
    { label: "a hand-written name", laneName: "Auth work" },
  ])("keep-head re-points branch_ref and keeps $label", async ({ laneName }) => {
    const repoRoot = makeTempRepoRoot("ade-lane-drift-keep-");
    const db = await openFreshKvDb(path.join(repoRoot, "kv.sqlite"), createLogger());
    await seedProjectAndStack(db, { projectId: "proj-drift-keep", repoRoot });
    db.run("update lanes set name = ? where id = ?", [laneName, "lane-child"]);
    const childPath = path.join(repoRoot, "child");
    const { checkouts } = stubDriftGit({ repoRoot, headBranchByPath: { [childPath]: "hotfix-auth" } });
    const lifecycleEvents: LaneLifecycleEvent[] = [];
    const service = createLaneService({
      db,
      projectRoot: repoRoot,
      projectId: "proj-drift-keep",
      defaultBaseRef: "main",
      worktreesDir: path.join(repoRoot, "worktrees"),
      onLifecycleEvent: (event) => lifecycleEvents.push(event),
    });

    const result = await service.resolveBranchDrift({
      laneId: "lane-child",
      resolution: "keep-head",
      expectedHeadBranchRef: "hotfix-auth",
    });

    expect(result).toMatchObject({
      resolution: "keep-head",
      previousBranchRef: "feature/child",
      branchRef: "hotfix-auth",
      previousLaneName: null,
      laneName,
    });
    // keep-head never touches the worktree — HEAD is already where we want it.
    expect(checkouts).toHaveLength(0);
    expect(db.get("select branch_ref, name from lanes where id = ?", ["lane-child"])).toMatchObject({
      branch_ref: "hotfix-auth",
      name: laneName,
    });
    expect(lifecycleEvents.filter((event) => event.type === "lane-renamed")).toHaveLength(0);
    expect(lifecycleEvents).toContainEqual(expect.objectContaining({
      type: "lane-branch-updated",
      laneId: "lane-child",
      previousBranchRef: "feature/child",
      branchRef: "hotfix-auth",
    }));
  });

  it.each([
    {
      label: "adopts a branch the agent switched to during its turn",
      laneId: "lane-child",
      branchAtTurnStart: "feature/child",
      commitsOnlyOnOldBranch: 0,
      expected: { adopted: true, previousBranchRef: "feature/child", branchRef: "hotfix-auth" },
      branchRef: "hotfix-auth",
    },
    {
      label: "asks when the old branch has commits on neither the new branch nor a remote",
      laneId: "lane-child",
      branchAtTurnStart: "feature/child",
      commitsOnlyOnOldBranch: 2,
      expected: { adopted: false, reason: "old_branch_has_unpushed_commits" },
      branchRef: "feature/child",
    },
    {
      label: "adopts when the old branch is gone, since nothing is left to lose",
      laneId: "lane-child",
      branchAtTurnStart: "feature/child",
      commitsOnlyOnOldBranch: null,
      missingBranches: ["feature/child"],
      expected: { adopted: true, previousBranchRef: "feature/child", branchRef: "hotfix-auth" },
      branchRef: "hotfix-auth",
    },
    {
      label: "asks, naming no false reason, when git cannot answer",
      laneId: "lane-child",
      branchAtTurnStart: "feature/child",
      commitsOnlyOnOldBranch: null,
      expected: { adopted: false, reason: "unavailable" },
      branchRef: "feature/child",
    },
    {
      label: "asks when the lane was already off its branch before the turn",
      laneId: "lane-child",
      branchAtTurnStart: "some-other-branch",
      commitsOnlyOnOldBranch: 0,
      expected: { adopted: false, reason: "branch_moved_before_turn" },
      branchRef: "feature/child",
    },
    {
      label: "never moves the primary checkout",
      laneId: "lane-main",
      branchAtTurnStart: "main",
      commitsOnlyOnOldBranch: 0,
      expected: { adopted: false, reason: "primary_lane" },
      branchRef: "main",
    },
  ] as Array<{
    label: string;
    laneId: string;
    branchAtTurnStart: string;
    commitsOnlyOnOldBranch: number | null;
    missingBranches?: string[];
    expected: Record<string, unknown>;
    branchRef: string;
  }>)("adoptAgentBranchSwitch $label", async ({ laneId, branchAtTurnStart, commitsOnlyOnOldBranch, missingBranches, expected, branchRef }) => {
    const repoRoot = makeTempRepoRoot("ade-lane-drift-adopt-");
    const db = await openFreshKvDb(path.join(repoRoot, "kv.sqlite"), createLogger());
    await seedProjectAndStack(db, { projectId: "proj-drift-adopt", repoRoot });
    const laneRow = db.get<{ name: string; worktree_path: string }>(
      "select name, worktree_path from lanes where id = ?",
      [laneId],
    );
    expect(laneRow, "seeded lane").toBeTruthy();
    stubDriftGit({
      repoRoot,
      headBranchByPath: { [laneRow!.worktree_path]: "hotfix-auth" },
      commitsOnlyOnOldBranch,
      missingBranches,
    });
    const lifecycleEvents: LaneLifecycleEvent[] = [];
    const service = createLaneService({
      db,
      projectRoot: repoRoot,
      projectId: "proj-drift-adopt",
      defaultBaseRef: "main",
      worktreesDir: path.join(repoRoot, "worktrees"),
      onLifecycleEvent: (event) => lifecycleEvents.push(event),
    });

    const result = await service.adoptAgentBranchSwitch({ laneId, branchAtTurnStart });

    expect(result).toEqual(expected);
    expect(db.get("select branch_ref, name from lanes where id = ?", [laneId])).toMatchObject({
      branch_ref: branchRef,
      name: laneRow!.name,
    });
    const adoptedEvents = lifecycleEvents.filter((event) => event.adoptedByAgent === true);
    expect(adoptedEvents).toHaveLength(expected.adopted ? 1 : 0);
  });

  it("rejects branch resolution when expected HEAD differs from the worktree", async () => {
    const repoRoot = makeTempRepoRoot("ade-lane-drift-stale-");
    const db = await openFreshKvDb(path.join(repoRoot, "kv.sqlite"), createLogger());
    await seedProjectAndStack(db, { projectId: "proj-drift-stale", repoRoot });
    const childPath = path.join(repoRoot, "child");
    stubDriftGit({ repoRoot, headBranchByPath: { [childPath]: "hotfix-auth" } });

    const service = createLaneService({
      db,
      projectRoot: repoRoot,
      projectId: "proj-drift-stale",
      defaultBaseRef: "main",
      worktreesDir: path.join(repoRoot, "worktrees"),
    });

    await expect(
      service.resolveBranchDrift({
        laneId: "lane-child",
        resolution: "keep-head",
        expectedHeadBranchRef: "some-other-branch",
      }),
    ).rejects.toThrow(/Refresh and try again/i);
    expect(db.get("select branch_ref from lanes where id = ?", ["lane-child"])).toMatchObject({
      branch_ref: "feature/child",
    });
  });

});

describe("parseGitWorktreePorcelain", () => {
  // The parser resolves each recorded path, so expectations are built the same
  // way rather than pinned to a posix spelling Windows would rewrite.
  const repo = path.resolve("/repo");
  const lane = path.resolve("/repo/.ade/worktrees/lane-a");
  const LF = [
    "worktree /repo",
    "HEAD abc",
    "branch refs/heads/main",
    "",
    "worktree /repo/.ade/worktrees/lane-a",
    "HEAD def",
    "branch refs/heads/ade/lane-a",
    "",
  ].join("\n");

  it("parses the LF stream git for Windows emits today", () => {
    const parsed = parseGitWorktreePorcelain(LF);
    expect(parsed.map((wt) => wt.path)).toEqual([repo, lane]);
    expect(parsed[1]?.branch).toBe("ade/lane-a");
  });

  it("parses a CRLF stream into the same worktrees", () => {
    // The block separator was /\n\n+/ while the line split one line below was
    // already CRLF-aware. A CRLF stream matched no separator at all, collapsed
    // the whole listing into a single block, and returned exactly one worktree
    // — silently disabling worktree reconcile rather than failing.
    const parsed = parseGitWorktreePorcelain(LF.split("\n").join("\r\n"));
    expect(parsed.map((wt) => wt.path)).toEqual([repo, lane]);
    expect(parsed[1]?.branch).toBe("ade/lane-a");
  });

  it("still parses a bare worktree entry out of a CRLF stream", () => {
    const parsed = parseGitWorktreePorcelain(["worktree /repo.git", "bare", ""].join("\r\n"));
    expect(parsed).toEqual([expect.objectContaining({ path: path.resolve("/repo.git"), isBare: true })]);
  });
});
