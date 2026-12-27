import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { type AdeDb } from "../state/kvDb";
import { openFreshKvDb } from "../../../test/freshKvDb";
import { createSessionService } from "../sessions/sessionService";
import { createLaneService } from "./laneService";

vi.mock("../git/git", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../git/git")>()),
  getHeadSha: vi.fn(),
  runGit: vi.fn(),
  runGitOrThrow: vi.fn(),
}));

import { runGit, runGitOrThrow } from "../git/git";
// Windows needs Developer Mode or admin rights for a directory symlink, but
// not for a junction. Node reads a junction as a symlink, as ADE sees one.
const DIRECTORY_LINK_TYPE = process.platform === "win32" ? "junction" : "dir";


vi.mock("../shared/removeTreeOffProcess", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../shared/removeTreeOffProcess")>();
  return { removeTreeOffProcess: vi.fn(actual.removeTreeOffProcess) };
});
import { removeTreeOffProcess } from "../shared/removeTreeOffProcess";
const removeTreeForReal = vi.mocked(removeTreeOffProcess).getMockImplementation()!;

const roots: string[] = [];
const logger = { debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn() };

function gitResult(exitCode = 0, stdout = "", stderr = "") {
  return { exitCode, stdout, stderr };
}

/** A git command without leading `-c key=value` pairs (Windows adds `-c core.longpaths=true`). */
function withoutConfigFlags(command: string[]): string[] {
  let start = 0;
  while (command[start] === "-c") start += 2;
  return command.slice(start);
}

function seed(db: AdeDb, root: string, options: { status?: "active" | "archived"; worktreePath?: string } = {}) {
  const projectId = "project-storage";
  const worktreesDir = path.join(root, ".ade", "worktrees");
  fs.mkdirSync(worktreesDir, { recursive: true });
  const worktreePath = options.worktreePath ?? path.join(worktreesDir, "feature-12345678");
  const now = "2026-07-01T00:00:00.000Z";
  db.run(
    "insert into projects(id, root_path, display_name, default_base_ref, created_at, last_opened_at) values (?, ?, ?, ?, ?, ?)",
    [projectId, root, "Fixture", "main", now, now],
  );
  db.run(
    `insert into lanes(
       id, project_id, name, description, lane_type, base_ref, branch_ref, worktree_path,
       attached_root_path, is_edit_protected, parent_lane_id, color, icon, tags_json, status, created_at, archived_at
     ) values (?, ?, ?, null, 'worktree', 'main', 'feature/storage', ?, null, 0, null, null, null, null, ?, ?, ?)`,
    [
      "12345678-lane",
      projectId,
      "Storage feature",
      worktreePath,
      options.status ?? "active",
      now,
      options.status === "archived" ? now : null,
    ],
  );
  return { projectId, worktreesDir, worktreePath };
}

function installGitStub(args: {
  dirty?: boolean;
  statusOutputs?: string[];
  ignoredPaths?: string[];
  onRemove?: () => Promise<void> | void;
  /**
   * Fires at the first `worktree remove` of a run: Git removing the folder,
   * or only dropping its record after the folder was renamed aside (Windows).
   */
  onWorktreeMutation?: () => Promise<void> | void;
  onAdd?: (target: string) => Promise<void> | void;
  /** Another worktree git lists whose folder is gone. */
  prunableWorktree?: string;
} = {}) {
  let statusCall = 0;
  let mutationSignalled = false;
  /** Folders Git has a record of (and the record, where a test made one): listed until it is dropped, also while the folder is gone. */
  const recorded = new Map<string, string | null>();
  const signalWorktreeMutation = async () => {
    if (mutationSignalled) return;
    mutationSignalled = true;
    await args.onWorktreeMutation?.();
  };
  vi.mocked(runGit).mockImplementation(async (gitArgs: string[], options?: { cwd?: string }) => {
    const command = withoutConfigFlags(gitArgs);
    if (command[0] === "rev-parse" && command.includes("--show-toplevel")) {
      if (!options?.cwd || !fs.existsSync(options.cwd)) return gitResult(1, "", "missing");
      return gitResult(0, `${options?.cwd ?? ""}\n`);
    }
    if (command[0] === "ls-files" && command.includes("--ignored")) {
      return gitResult(0, (args.ignoredPaths ?? []).join("\0"));
    }
    if (command[0] === "status") {
      const configured = args.statusOutputs;
      const stdout = configured?.[Math.min(statusCall, configured.length - 1)]
        ?? (args.dirty ? " M changed.txt\n" : "");
      statusCall += 1;
      return gitResult(0, stdout);
    }
    if (command[0] === "rev-list" && command[1] === "--count") return gitResult(0, "0\n");
    if (command[0] === "ls-remote") return gitResult(0, "abc\trefs/heads/feature/storage\n");
    if (command[0] === "merge-base") return gitResult(0);
    if (command[0] === "worktree" && command[1] === "remove") {
      await signalWorktreeMutation();
      await args.onRemove?.();
      fs.rmSync(command.at(-1)!, { recursive: true, force: true });
      recorded.delete(path.resolve(command.at(-1)!));
      return gitResult(0);
    }
    if (command[0] === "show-ref") return gitResult(0);
    if (command[0] === "rev-list" && command[1] === "--left-right") return gitResult(0, "0\t0\n");
    if (command[0] === "rev-parse" && command.includes("@{upstream}")) return gitResult(1);
    if (command[0] === "rev-parse" && command.includes("--git-dir")) return gitResult(1);
    // No index file there: nothing is staged.
    if (command[0] === "rev-parse" && command.includes("--git-path")) return gitResult(0, path.join(".git", command.at(-1)!));
    return gitResult(0);
  });
  vi.mocked(runGitOrThrow).mockImplementation(async (command: string[], options?: { cwd?: string }) => {
    if (command[0] === "worktree" && command[1] === "list") {
      const worktreesDir = path.join(options?.cwd ?? "", ".ade", "worktrees");
      // A folder renamed aside (`.<name>.ade-deleting-<hex>`) is never one git lists.
      for (const name of fs.existsSync(worktreesDir) ? fs.readdirSync(worktreesDir) : []) {
        const folder = path.resolve(worktreesDir, name);
        const record = path.join(options?.cwd ?? "", ".git", "worktrees", name);
        if (!name.startsWith(".") && !recorded.has(folder)) recorded.set(folder, fs.existsSync(record) ? record : null);
      }
      const stdout = [...recorded]
        .filter(([, record]) => !record || fs.existsSync(record))
        .map(([folder]) => `worktree ${folder}\nbranch refs/heads/feature/storage\n`)
        .concat(args.prunableWorktree
          ? [`worktree ${args.prunableWorktree}\nbranch refs/heads/moved\nprunable gitdir file points to non-existent location\n`]
          : [])
        .join("\n");
      return stdout as never;
    }
    if (command[0] === "worktree" && command[1] === "add") {
      const target = command[2] === "-b" ? command[4] : command[2];
      fs.mkdirSync(target, { recursive: true });
      await args.onAdd?.(target);
    }
    // The save a forced discard writes; these answer with text.
    if (["add", "diff", "write-tree", "commit-tree", "update-ref"].includes(command[0]!)) return "saved\n" as never;
    return gitResult(0) as never;
  });
  return recorded;
}

async function fixture(options: { status?: "active" | "archived"; worktreePath?: string } = {}) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "ade-lane-storage-lifecycle-"));
  roots.push(root);
  const db = await openFreshKvDb(path.join(root, ".ade", "ade.db"), logger as any);
  const seeded = seed(db, root, options);
  const service = createLaneService({
    db,
    projectRoot: root,
    projectId: seeded.projectId,
    defaultBaseRef: "main",
    worktreesDir: seeded.worktreesDir,
    logger: logger as any,
  });
  return { root, db, service, ...seeded };
}

beforeEach(() => {
  vi.clearAllMocks();
  vi.mocked(runGit).mockReset();
  vi.mocked(runGitOrThrow).mockReset();
  vi.mocked(removeTreeOffProcess).mockImplementation(removeTreeForReal);
});

afterEach(() => {
  vi.restoreAllMocks();
  vi.mocked(removeTreeOffProcess).mockImplementation(removeTreeForReal);
  // Best effort: on Windows a fixture root can be undeletable (`rmSync` raises
  // EPERM on a directory symlink the test could not create in the first place
  // without Developer Mode). Throwing here popped the failure onto whichever
  // test ran next — and, because the loop aborted, re-raised it on every test
  // after that too. Cleanup noise must not masquerade as an assertion failure.
  while (roots.length > 0) {
    const root = roots.pop()!;
    try {
      fs.rmSync(root, { recursive: true, force: true });
    } catch {
      // leave it to the OS temp sweeper
    }
  }
});

describe("lane storage lifecycle", () => {
  it("does not reclaim a dirty lane without the explicit dirty confirmation", async () => {
    const { db, service, worktreePath } = await fixture();
    const onArchived = vi.fn();
    fs.mkdirSync(worktreePath, { recursive: true });
    fs.writeFileSync(path.join(worktreePath, "changed.txt"), "keep me");
    installGitStub({ dirty: true });

    await expect(service.archiveAndReclaim({
      laneId: "12345678-lane",
      confirmation: "RECLAIM",
    }, { onArchived })).rejects.toThrow(/uncommitted files/i);

    expect(onArchived).not.toHaveBeenCalled();
    expect(fs.existsSync(worktreePath)).toBe(true);
    expect(db.get<{ status: string }>("select status from lanes where id = ?", ["12345678-lane"])?.status).toBe("active");
    db.close();
  });

  it("counts commits only the folder's checked-out HEAD has as unsaved work, so automatic cleanup keeps the lane", async () => {
    const { db, service, worktreePath } = await fixture();
    fs.mkdirSync(worktreePath, { recursive: true });
    installGitStub();
    const stubbed = vi.mocked(runGit).getMockImplementation()!;
    // The lane's branch is all pushed, but an agent left the folder on a
    // detached HEAD with two commits no remote has.
    vi.mocked(runGit).mockImplementation(async (command, options) => {
      if (command[0] === "rev-list" && command[1] === "--count" && command[2] === "HEAD") {
        return gitResult(0, options?.cwd === worktreePath ? "2\n" : "0\n");
      }
      return stubbed(command, options);
    });

    const facts = await service.getAutoArchiveFacts("12345678-lane");

    expect(facts.worktreeUsable).toBe(true);
    expect(facts.hasBranch).toBe(true);
    expect(facts.unpushedCommitCount).toBe(2);
    db.close();
  });

  it("rejects reclaim when a generated-data ancestor is a symbolic link", async () => {
    const { root, db, service, worktreePath } = await fixture();
    const outsidePacks = fs.mkdtempSync(path.join(os.tmpdir(), "ade-lane-packs-outside-"));
    roots.push(outsidePacks);
    const packsDir = path.join(root, ".ade", "artifacts", "packs");
    const linkedLanesDir = path.join(packsDir, "lanes");
    const outsideLanePack = path.join(outsidePacks, "12345678-lane");
    fs.mkdirSync(packsDir, { recursive: true });
    fs.mkdirSync(outsideLanePack, { recursive: true });
    fs.writeFileSync(path.join(outsideLanePack, "keep.txt"), "outside project");
    fs.symlinkSync(outsidePacks, linkedLanesDir, DIRECTORY_LINK_TYPE);
    fs.mkdirSync(worktreePath, { recursive: true });
    fs.writeFileSync(path.join(worktreePath, "keep.txt"), "lane work");
    installGitStub();

    await expect(service.archiveAndReclaim({
      laneId: "12345678-lane",
      confirmation: "RECLAIM",
    })).rejects.toThrow(/generated data.*link/i);

    expect(fs.readFileSync(path.join(outsideLanePack, "keep.txt"), "utf8")).toBe("outside project");
    expect(fs.existsSync(worktreePath)).toBe(true);
    expect(db.get<{ status: string }>("select status from lanes where id = ?", ["12345678-lane"])?.status)
      .toBe("active");
    db.close();
  });

  it("rejects delete when a generated-data ancestor is a symbolic link", async () => {
    const { root, db, service, worktreePath } = await fixture();
    const outsidePacks = fs.mkdtempSync(path.join(os.tmpdir(), "ade-lane-delete-packs-outside-"));
    roots.push(outsidePacks);
    const packsDir = path.join(root, ".ade", "artifacts", "packs");
    const linkedLanesDir = path.join(packsDir, "lanes");
    const outsideLanePack = path.join(outsidePacks, "12345678-lane");
    fs.mkdirSync(packsDir, { recursive: true });
    fs.mkdirSync(outsideLanePack, { recursive: true });
    fs.writeFileSync(path.join(outsideLanePack, "keep.txt"), "outside project");
    fs.symlinkSync(outsidePacks, linkedLanesDir, DIRECTORY_LINK_TYPE);
    fs.mkdirSync(worktreePath, { recursive: true });
    fs.writeFileSync(path.join(worktreePath, "keep.txt"), "lane work");
    installGitStub();

    await expect(service.delete({
      laneId: "12345678-lane",
      deleteBranch: false,
    })).rejects.toThrow(/generated lane data.*symbolic link/i);

    expect(fs.readFileSync(path.join(outsideLanePack, "keep.txt"), "utf8")).toBe("outside project");
    expect(fs.existsSync(worktreePath)).toBe(true);
    expect(db.get<{ id: string }>("select id from lanes where id = ?", ["12345678-lane"])?.id)
      .toBe("12345678-lane");
    db.close();
  });

  it("keeps a database added during teardown beyond the ignored file preview", async () => {
    const { db, service, worktreePath } = await fixture();
    const laneId = "12345678-lane";
    const data = path.join(worktreePath, "data");
    fs.mkdirSync(data, { recursive: true });
    for (let i = 0; i < 21; i++) fs.writeFileSync(path.join(data, i + ".db"), "");
    installGitStub({ ignoredPaths: ["data/"] });
    const { ignoredFilesReview } = await service.getReclaimRisk({ laneId });
    expect(ignoredFilesReview).toBeTruthy();

    const late = path.join(data, "z.db");
    await expect(service.archiveAndReclaim({
      laneId, confirmation: "RECLAIM", ignoredFilesReview, forceDirty: true,
    }, { teardownEnv: async () => { fs.writeFileSync(late, "local data"); } })).rejects.toThrow(/ignored files/i);
    expect(fs.readFileSync(late, "utf8")).toBe("local data");
    db.close();
  });

  it("rechecks dirtiness immediately before removal and requires the explicit dirty override", async () => {
    const { db, service, worktreePath } = await fixture();
    fs.mkdirSync(worktreePath, { recursive: true });
    fs.writeFileSync(path.join(worktreePath, "changed-late.txt"), "changed during teardown");
    installGitStub({ statusOutputs: ["", " M changed-late.txt\n"] });

    await expect(service.archiveAndReclaim({
      laneId: "12345678-lane",
      confirmation: "RECLAIM",
    })).rejects.toThrow(/gained uncommitted files during cleanup/i);

    expect(fs.existsSync(worktreePath)).toBe(true);
    expect(logger.warn).toHaveBeenCalledWith(
      "lane.storage.reclaim.failed",
      expect.objectContaining({
        laneId: "12345678-lane",
        forceDirty: false,
        errorType: "Error",
      }),
    );
    expect(JSON.stringify(vi.mocked(logger.warn).mock.calls)).not.toContain(worktreePath);

    const retry = await service.archiveAndReclaim({
      laneId: "12345678-lane",
      confirmation: "RECLAIM",
      forceDirty: true,
    });
    expect(retry.worktreeRemoved).toBe(true);
    expect(fs.existsSync(worktreePath)).toBe(false);
    // What the override discarded was kept first.
    expect(vi.mocked(runGitOrThrow).mock.calls.some(([command]) => command[0] === "update-ref" && command[1]!.startsWith("refs/ade/deleted-lanes/"))).toBe(true);
    db.close();
  });

  it("reclaims only managed files while preserving the lane, branch, and chat", async () => {
    const { db, service, worktreePath } = await fixture();
    fs.mkdirSync(worktreePath, { recursive: true });
    fs.writeFileSync(path.join(worktreePath, "generated.bin"), Buffer.alloc(128));
    db.run(
      "insert into claude_sessions(session_id, lane_id, title, created_at, updated_at) values (?, ?, ?, ?, ?)",
      ["chat-1", "12345678-lane", "Keep this chat", "2026-07-01T00:00:00.000Z", "2026-07-01T00:00:00.000Z"],
    );
    installGitStub();

    const result = await service.archiveAndReclaim({
      laneId: "12345678-lane",
      confirmation: "RECLAIM",
    });

    expect(result.reclaimedBytes).toBeGreaterThanOrEqual(128);
    expect(fs.existsSync(worktreePath)).toBe(false);
    expect(db.get("select status, branch_ref from lanes where id = ?", ["12345678-lane"])).toMatchObject({
      status: "archived",
      branch_ref: "feature/storage",
    });
    expect(db.get("select session_id from claude_sessions where session_id = ?", ["chat-1"])).toMatchObject({ session_id: "chat-1" });
    expect(logger.info).toHaveBeenCalledWith(
      "lane.storage.reclaim.completed",
      expect.objectContaining({
        laneId: "12345678-lane",
        reclaimedBytes: expect.any(Number),
        forceDirty: false,
        warningCount: 0,
      }),
    );
    expect(JSON.stringify(vi.mocked(logger.info).mock.calls)).not.toContain(worktreePath);
    db.close();
  });

  it("restores a reclaimed lane at a safe managed path when the saved database path is stale", async () => {
    const stalePath = path.join(os.tmpdir(), "old-machine", "feature");
    const { db, service, worktreesDir } = await fixture({ status: "archived", worktreePath: stalePath });
    installGitStub();

    const result = await service.unarchive({ laneId: "12345678-lane" });

    const expectedPath = path.join(worktreesDir, "storage-feature-12345678");
    expect(result.worktreeRecreated).toBe(true);
    expect(result.lane.worktreePath).toBe(expectedPath);
    expect(fs.existsSync(expectedPath)).toBe(true);
    expect(db.get("select status, worktree_path from lanes where id = ?", ["12345678-lane"])).toMatchObject({
      status: "active",
      worktree_path: expectedPath,
    });
    db.close();
  });

  it("does not reclaim a managed path that Git does not register to this lane", async () => {
    const { db, service, worktreePath } = await fixture({ status: "archived" });
    fs.mkdirSync(worktreePath, { recursive: true });
    fs.writeFileSync(path.join(worktreePath, "unrelated.txt"), "keep this");
    installGitStub();
    // Git lists the folder as another branch's checkout: not this lane's, and
    // not a leftover reclaim may finish.
    vi.mocked(runGitOrThrow).mockImplementation(async (command: string[]) => {
      if (command[0] === "worktree" && command[1] === "list") {
        return `worktree ${worktreePath}\nbranch refs/heads/someone-else\n` as never;
      }
      return gitResult(0) as never;
    });

    await expect(service.archiveAndReclaim({
      laneId: "12345678-lane",
      confirmation: "RECLAIM",
    })).rejects.toThrow(/not the lane worktree registered/i);

    expect(fs.existsSync(worktreePath)).toBe(true);
    expect(db.get<{ status: string }>("select status from lanes where id = ?", ["12345678-lane"])?.status).toBe("archived");
    db.close();
  });

  it("does not restore against an unregistered repository occupying the saved path", async () => {
    const { db, service, worktreePath } = await fixture({ status: "archived" });
    fs.mkdirSync(worktreePath, { recursive: true });
    fs.writeFileSync(path.join(worktreePath, "unrelated.txt"), "keep this");
    installGitStub();
    vi.mocked(runGitOrThrow).mockImplementation(async (command: string[]) => {
      if (command[0] === "worktree" && command[1] === "list") return "" as never;
      return gitResult(0) as never;
    });

    await expect(service.unarchive({ laneId: "12345678-lane" })).rejects.toThrow(/occupied by a different/i);

    expect(fs.readFileSync(path.join(worktreePath, "unrelated.txt"), "utf8")).toBe("keep this");
    expect(db.get<{ status: string }>("select status from lanes where id = ?", ["12345678-lane"])?.status).toBe("archived");
    db.close();
  });

  it("rolls back lane activation and removes the recreated worktree when local state cleanup fails", async () => {
    const stalePath = path.join(os.tmpdir(), "old-machine", "transactional-restore");
    const { db, service, projectId, worktreesDir } = await fixture({ status: "archived", worktreePath: stalePath });
    const now = new Date().toISOString();
    db.run(
      `insert into local_lane_storage_state(
         lane_id, project_id, worktree_path, reclaim_state, last_known_bytes, attempts, updated_at
       ) values (?, ?, ?, 'reclaimed', 10, 0, ?)`,
      ["12345678-lane", projectId, stalePath, now],
    );
    db.run(`
      create trigger fail_lane_storage_state_delete
      before delete on local_lane_storage_state
      begin
        select raise(abort, 'storage state cleanup failed');
      end
    `);
    installGitStub();

    await expect(service.unarchive({ laneId: "12345678-lane" }))
      .rejects.toThrow(/storage state cleanup failed/i);

    const expectedPath = path.join(worktreesDir, "storage-feature-12345678");
    expect(fs.existsSync(expectedPath)).toBe(false);
    expect(db.get("select status, worktree_path from lanes where id = ?", ["12345678-lane"])).toMatchObject({
      status: "archived",
      worktree_path: stalePath,
    });
    expect(db.get("select reclaim_state from local_lane_storage_state where lane_id = ?", ["12345678-lane"]))
      .toMatchObject({ reclaim_state: "reclaimed" });
    db.close();
  });

  it("uses a distinct lock token for each restore attempt", async () => {
    const stalePath = path.join(os.tmpdir(), "old-machine", "concurrent-restore");
    const { db, service } = await fixture({ status: "archived", worktreePath: stalePath });
    let release!: () => void;
    const gate = new Promise<void>((resolve) => { release = resolve; });
    let addStarted!: () => void;
    const started = new Promise<void>((resolve) => { addStarted = resolve; });
    installGitStub({
      onAdd: async () => {
        addStarted();
        await gate;
      },
    });

    const first = service.unarchive({ laneId: "12345678-lane" });
    await started;
    await expect(service.unarchive({ laneId: "12345678-lane" }))
      .rejects.toThrow(/blocked by restore lane/i);
    release();
    await first;
    db.close();
  });

  it("records a failed reclaim for safe retry", async () => {
    const { db, service, worktreePath } = await fixture();
    const onArchived = vi.fn();
    fs.mkdirSync(worktreePath, { recursive: true });
    fs.writeFileSync(path.join(worktreePath, "file.bin"), "data");
    installGitStub();
    // The removal fails where each platform does it: macOS and Linux remove
    // the folder in place, Windows moves it aside first.
    vi.mocked(removeTreeOffProcess).mockImplementation(async (target) => {
      if (path.resolve(target) !== path.resolve(worktreePath)) return removeTreeForReal(target);
      expect(onArchived).toHaveBeenCalledTimes(1);
      throw Object.assign(new Error("disk is busy"), { code: "EIO" });
    });
    const realRename = fs.promises.rename;
    vi.spyOn(fs.promises, "rename").mockImplementation(async (from, to) => {
      if (path.resolve(String(from)) !== path.resolve(worktreePath)) return realRename(from, to);
      expect(onArchived).toHaveBeenCalledTimes(1);
      throw Object.assign(new Error("disk is busy"), { code: "EIO" });
    });
    vi.mocked(runGit).mockImplementation(async (gitArgs: string[], options?: { cwd?: string }) => {
      const command = withoutConfigFlags(gitArgs);
      if (command[0] === "worktree" && command[1] === "remove") return gitResult(1, "", "remove failed");
      if (command[0] === "rev-parse" && command.includes("--show-toplevel")) return gitResult(0, `${options?.cwd}\n`);
      if (command[0] === "status") return gitResult(0, "");
      if (command[0] === "rev-list") return gitResult(0, "0\n");
      if (command[0] === "ls-remote") return gitResult(0, "");
      if (command[0] === "merge-base") return gitResult(0);
      return gitResult(0);
    });
    await expect(service.archiveAndReclaim({
      laneId: "12345678-lane",
      confirmation: "RECLAIM",
    }, { onArchived })).rejects.toThrow(/disk is busy/i);

    expect(onArchived).toHaveBeenCalledTimes(1);
    expect(db.get("select reclaim_state, attempts, last_error from local_lane_storage_state where lane_id = ?", ["12345678-lane"]))
      .toMatchObject({ reclaim_state: "failed", attempts: 1, last_error: "disk is busy" });
    expect(db.get<{ status: string }>("select status from lanes where id = ?", ["12345678-lane"])?.status).toBe("archived");
    db.close();
  });

  it("accepts a failed git removal when the worktree is already gone", async () => {
    const { db, service, worktreePath } = await fixture({ status: "archived" });
    fs.mkdirSync(worktreePath, { recursive: true });
    fs.writeFileSync(path.join(worktreePath, "file.bin"), "data");
    const recorded = installGitStub();
    vi.mocked(runGit).mockImplementation(async (command: string[], options?: { cwd?: string }) => {
      if (command[0] === "worktree" && command[1] === "remove") {
        fs.rmSync(worktreePath, { recursive: true, force: true });
        recorded.delete(path.resolve(worktreePath));
        return gitResult(1, "", "Git lost its registration after removing the folder");
      }
      if (command[0] === "rev-parse" && command.includes("--show-toplevel")) return gitResult(0, `${options?.cwd}\n`);
      if (command[0] === "status") return gitResult(0, "");
      if (command[0] === "rev-list") return gitResult(0, "0\n");
      if (command[0] === "ls-remote") return gitResult(0, "");
      if (command[0] === "merge-base") return gitResult(0);
      return gitResult(0);
    });

    const result = await service.archiveAndReclaim({
      laneId: "12345678-lane",
      confirmation: "RECLAIM",
    });

    expect(result.worktreeRemoved).toBe(true);
    expect(db.get("select reclaim_state from local_lane_storage_state where lane_id = ?", ["12345678-lane"]))
      .toMatchObject({ reclaim_state: "reclaimed" });
    db.close();
  });

  it("records generated-data deletion failures and retries the remaining files", async () => {
    const { root, db, service, worktreePath } = await fixture({ status: "archived" });
    const lanePackDir = path.join(root, ".ade", "artifacts", "packs", "lanes", "12345678-lane");
    fs.mkdirSync(worktreePath, { recursive: true });
    fs.writeFileSync(path.join(worktreePath, "file.bin"), "worktree");
    fs.mkdirSync(lanePackDir, { recursive: true });
    fs.writeFileSync(path.join(lanePackDir, "generated.bin"), "generated");
    installGitStub();

    const originalRm = fs.promises.rm.bind(fs.promises);
    let failedOnce = false;
    vi.spyOn(fs.promises, "rm").mockImplementation(async (target, options) => {
      if (!failedOnce && path.resolve(String(target)) === path.resolve(lanePackDir)) {
        failedOnce = true;
        throw new Error("pack is busy");
      }
      return originalRm(target, options);
    });

    await expect(service.archiveAndReclaim({
      laneId: "12345678-lane",
      confirmation: "RECLAIM",
    })).rejects.toThrow(/pack is busy/i);

    expect(fs.existsSync(worktreePath)).toBe(false);
    expect(fs.existsSync(lanePackDir)).toBe(true);
    // What is left is the pack file: its blocks on disk (its length on Windows).
    const generated = fs.statSync(path.join(lanePackDir, "generated.bin"));
    const leftBytes = process.platform === "win32" ? generated.size : generated.blocks * 512;
    expect(db.get("select reclaim_state, attempts, last_known_bytes from local_lane_storage_state where lane_id = ?", ["12345678-lane"]))
      .toMatchObject({ reclaim_state: "failed", attempts: 1, last_known_bytes: leftBytes });

    const retry = await service.archiveAndReclaim({
      laneId: "12345678-lane",
      confirmation: "RECLAIM",
    });
    expect(retry.generatedDataRemoved).toBe(true);
    expect(fs.existsSync(lanePackDir)).toBe(false);
    expect(db.get("select reclaim_state, last_error from local_lane_storage_state where lane_id = ?", ["12345678-lane"]))
      .toMatchObject({ reclaim_state: "reclaimed", last_error: null });
    db.close();
  });

  it("rejects a concurrent reclaim of the same lane", async () => {
    const { root, db, service, projectId, worktreesDir, worktreePath } = await fixture({ status: "archived" });
    const secondService = createLaneService({
      db,
      projectRoot: root,
      projectId,
      defaultBaseRef: "main",
      worktreesDir,
      logger: logger as any,
    });
    fs.mkdirSync(worktreePath, { recursive: true });
    let release!: () => void;
    const gate = new Promise<void>((resolve) => { release = resolve; });
    let removeStarted!: () => void;
    const started = new Promise<void>((resolve) => { removeStarted = resolve; });
    // Paused mid-removal, at `worktree remove`.
    installGitStub({ onWorktreeMutation: async () => { removeStarted(); await gate; } });

    const first = service.archiveAndReclaim({ laneId: "12345678-lane", confirmation: "RECLAIM" });
    await started;
    await expect(service.archiveAndReclaim({
      laneId: "12345678-lane",
      confirmation: "RECLAIM",
    })).rejects.toThrow(/already running/i);
    await expect(service.unarchive({ laneId: "12345678-lane" })).rejects.toThrow(/wait for archive & reclaim/i);
    await expect(secondService.unarchive({ laneId: "12345678-lane" }))
      .rejects.toThrow(/blocked by archive & reclaim.*before changing or restoring this lane/i);
    await expect(secondService.delete({ laneId: "12345678-lane", deleteBranch: false }))
      .rejects.toThrow(/blocked by archive & reclaim.*before changing or restoring this lane/i);
    expect(secondService.listDeleteProgress()).toEqual([]);
    release();
    await first;
    db.close();
  });

  it("renews a lifecycle lock while reclaim runs longer than its initial lease", async () => {
    vi.useFakeTimers();
    try {
      const { root, db, service, projectId, worktreesDir, worktreePath } = await fixture({ status: "archived" });
      const secondService = createLaneService({
        db,
        projectRoot: root,
        projectId,
        defaultBaseRef: "main",
        worktreesDir,
        logger: logger as any,
      });
      fs.mkdirSync(worktreePath, { recursive: true });
      let release!: () => void;
      const gate = new Promise<void>((resolve) => { release = resolve; });
      let removeStarted!: () => void;
      const started = new Promise<void>((resolve) => { removeStarted = resolve; });
      // Paused mid-removal, at `worktree remove`.
      installGitStub({ onWorktreeMutation: async () => { removeStarted(); await gate; } });

      const reclaim = service.archiveAndReclaim({
        laneId: "12345678-lane",
        confirmation: "RECLAIM",
      });
      await started;
      await vi.advanceTimersByTimeAsync(16 * 60_000);

      const lock = db.get<{ heartbeat_at: string; expires_at: string }>(
        "select heartbeat_at, expires_at from lane_worktree_locks where lane_id = ?",
        ["12345678-lane"],
      );
      expect(Date.parse(lock?.expires_at ?? "")).toBeGreaterThan(Date.now());
      await expect(secondService.unarchive({ laneId: "12345678-lane" }))
        .rejects.toThrow(/blocked by archive & reclaim/i);

      release();
      await reclaim;
      expect(db.get<{ count: number }>(
        "select count(1) as count from lane_worktree_locks where lane_id = ?",
        ["12345678-lane"],
      )?.count).toBe(0);
      db.close();
    } finally {
      vi.useRealTimers();
    }
  });

  it("rejects a changed Lead roster before accepting or stopping anything, and releases the lane", async () => {
    const { db, service } = await fixture();
    const sessions = createSessionService({ db });
    const laneId = "12345678-lane";
    const chat = { laneId, tracked: true, title: "Chat", startedAt: new Date().toISOString(), ptyId: null, transcriptPath: "" };
    sessions.create({ ...chat, sessionId: "other", toolType: "codex-chat" });
    db.run("update terminal_sessions set archived_at = ?, settled_at = ? where id = 'other'", [chat.startedAt, chat.startedAt]);
    const teardownEnv = vi.fn(async () => {});
    const request = { laneId, background: true, deleteBranch: false, expectedSessionIds: [] };
    await expect(service.delete(request, { teardownEnv })).rejects.toThrow(/joined this lane/);
    expect(teardownEnv).not.toHaveBeenCalled();
    expect(service.listDeleteProgress()[0]?.steps.some((step) => step.name === "stop_chats" && step.startedAt)).toBe(false);
    expect(sessions.get("other")?.laneId).toBe(laneId);
    sessions.create({ ...chat, sessionId: "after" });
    expect(sessions.get("after")?.laneId).toBe(laneId);
    db.close();
  });

  it("checks the destination on creation and moves, and only joins the same confirmed Lead roster", async () => {
    const { db, service, root, projectId } = await fixture();
    installGitStub();
    const laneId = "12345678-lane";
    const sessions = createSessionService({ db });
    const chat = { laneId, tracked: true, title: "Chat", startedAt: new Date().toISOString(), ptyId: null, transcriptPath: "" };
    db.run(`insert into lanes(id, project_id, name, lane_type, base_ref, branch_ref, worktree_path, status, created_at)
      values ('main', ?, 'Main', 'primary', 'main', 'main', ?, 'active', ?)`, [projectId, root, chat.startedAt]);
    sessions.create({ ...chat, sessionId: "outside", laneId: "main" });
    sessions.create({ ...chat, sessionId: "terminal", toolType: "shell" });
    sessions.create({ ...chat, sessionId: "attached", toolType: "shell", chatSessionId: "owner" });
    sessions.create({ ...chat, sessionId: "side", toolType: "codex-chat" });
    sessions.upsertSpawnLineage([{ sessionId: "side", isHidden: true }]);
    const request = { laneId, deleteBranch: false, expectedSessionIds: ["terminal", "left"] };
    await expect(service.delete({ ...request, background: true })).resolves.toMatchObject({ accepted: true });
    const result = service.delete({ ...request, expectedSessionIds: ["left", "terminal"] });
    await expect(service.delete({ ...request, expectedSessionIds: ["terminal"] })).rejects.toThrow(/different choices/);
    await expect(service.delete({ laneId, deleteBranch: false })).rejects.toThrow(/different choices/);
    expect(() => sessions.create({ ...chat, sessionId: "late" })).toThrow(/being deleted/);
    expect(() => sessions.updateMeta({ sessionId: "outside", laneId })).toThrow(/being deleted/);
    expect(sessions.get("outside")?.laneId).toBe("main");
    await result;
    expect(sessions.get("terminal")).toBeNull();
    expect(sessions.get("outside")?.laneId).toBe("main");
    expect(() => sessions.create({ ...chat, sessionId: "late" })).toThrow(/gone/);
    db.close();
  });

  it.each(["stop_chats", "git_worktree_remove", "database_cleanup"] as const)(
    "keeps a session synced at %s, even on the next worktree scan",
    async (stepName) => {
      const { root, db, projectId, worktreesDir, worktreePath } = await fixture();
      const laneId = "12345678-lane";
      if (stepName !== "database_cleanup") fs.mkdirSync(worktreePath, { recursive: true });
      installGitStub();
      const config = { db, projectRoot: root, projectId, defaultBaseRef: "main", worktreesDir };
      let inserted = false;
      const service = createLaneService({
        ...config,
        onDeleteEvent: ({ progress }) => {
          if (inserted || !progress.steps.some((step) => step.name === stepName && step.status === "running")) return;
          inserted = true;
          // A replicated row bypasses the local session writers.
          db.run(`insert into terminal_sessions(id, lane_id, tracked, title, started_at, transcript_path, status, tool_type)
            values ('late', ?, 1, 'Late', ?, '', 'running', 'claude-chat')`, [laneId, new Date().toISOString()]);
        },
      });
      await expect(service.delete({ laneId, deleteBranch: false, expectedSessionIds: [] })).rejects.toThrow(/joined this lane/);
      expect(db.get("select 1 from lane_worktree_locks where lane_id = ?", [laneId])).toBeNull();
      if (stepName === "database_cleanup") {
        vi.mocked(runGitOrThrow).mockResolvedValue(`worktree ${root}\nbranch refs/heads/main\n\n` as never);
        await createLaneService(config).list({ includeStatus: false });
      } else {
        expect(fs.existsSync(worktreePath)).toBe(true);
      }
      expect(createSessionService({ db }).get("late")?.laneId).toBe(laneId);
      db.close();
    },
  );

  it("holds the persistent lifecycle lock while deleting a lane", async () => {
    const { root, db, service, projectId, worktreesDir, worktreePath } = await fixture();
    const onArchived = vi.fn();
    const secondService = createLaneService({
      db,
      projectRoot: root,
      projectId,
      defaultBaseRef: "main",
      worktreesDir,
      logger: logger as any,
    });
    fs.mkdirSync(worktreePath, { recursive: true });
    let release!: () => void;
    const gate = new Promise<void>((resolve) => { release = resolve; });
    let removeStarted!: () => void;
    const started = new Promise<void>((resolve) => { removeStarted = resolve; });
    installGitStub({ onWorktreeMutation: async () => { removeStarted(); await gate; } });

    const deletion = service.delete({ laneId: "12345678-lane", deleteBranch: false });
    await started;
    await expect(secondService.archiveAndReclaim({
      laneId: "12345678-lane",
      confirmation: "RECLAIM",
    }, { onArchived })).rejects.toThrow(/blocked by delete.*before changing or restoring this lane/i);
    expect(onArchived).not.toHaveBeenCalled();
    release();
    await deletion;
    db.close();
  });

  it.each([
    ["free-up", "while the checks run"],
    ["free-up", "during the teardown"],
    ["delete", "while the checks run"],
    ["delete", "during the teardown"],
  ] as const)("an automatic %s keeps a lane where a Lead opens %s; a person's own goes on", async (operation, when) => {
    const { db, service, worktreePath } = await fixture({ status: "archived" });
    const laneId = "12345678-lane";
    fs.mkdirSync(worktreePath, { recursive: true });
    fs.writeFileSync(path.join(worktreePath, "work.txt"), "lane work\n", "utf8");
    installGitStub();
    const addLead = (id: string, status: string) => db.run(
      `insert or ignore into terminal_sessions(id, lane_id, tracked, title, started_at, transcript_path, status, tool_type, lead_json)
       values (?, ?, 1, 'Lead', '2026-07-01T00:00:00.000Z', '', ?, 'claude-chat', '{"color":"#abc"}')`,
      [id, laneId, status],
    );
    if (when === "while the checks run") {
      const git = vi.mocked(runGit).getMockImplementation()!;
      vi.mocked(runGit).mockImplementation(async (command, options) => {
        if (withoutConfigFlags(command)[0] === "status") addLead("lead", "idle");
        return await git(command, options);
      });
    }
    let teardowns = 0;
    const teardownEnv = async () => {
      teardowns += 1;
      // The teardown ends the lane's chats, this one too.
      addLead("lead", "disposed");
    };
    const run = (automatic?: true): Promise<unknown> => operation === "delete"
      ? service.delete({ laneId, deleteBranch: false }, { teardownEnv, automatic })
      : service.archiveAndReclaim({ laneId, confirmation: "RECLAIM" }, { teardownEnv, automatic });

    await expect(run(true)).rejects.toThrow("Kept: a Lead is open in it.");
    const teardownsOfFirst = teardowns;
    // Also the next one, which finds the Lead ended by the first one's teardown.
    await expect(run(true)).rejects.toThrow("Kept: a Lead is open in it.");
    expect(teardowns).toBe(teardownsOfFirst);
    expect(teardowns).toBe(when === "during the teardown" ? 1 : 0);
    expect(fs.existsSync(path.join(worktreePath, "work.txt"))).toBe(true);
    expect(db.get("select id from lanes where id = ?", [laneId])).toBeTruthy();
    // Not a failed free-up: the next check tries it again.
    expect(db.get("select 1 as found from local_lane_storage_state where reclaim_state = 'failed'")).toBeNull();

    await run();
    expect(fs.existsSync(worktreePath)).toBe(false);
    db.close();
  });

  it.each([
    ["an automatic delete", "its Lead", true, "Kept: a Lead is open in it."],
    ["a person's delete", "its Lead", undefined, "Kept: a Lead is open in it."],
    ["a person's delete", "the lane", undefined, "Kept: it was restored."],
  ] as const)("%s of a freed lane stops when %s is restored during its last steps", async (_who, restored, automatic, reason) => {
    const { db, service } = await fixture({ status: "archived" });
    const laneId = "12345678-lane";
    installGitStub();
    db.run(
      `insert into terminal_sessions(id, lane_id, tracked, title, started_at, archived_at, transcript_path, status, tool_type, lead_json)
       values ('lead', ?, 1, 'Lead', '2026-07-01T00:00:00.000Z', '2026-07-02T00:00:00.000Z', '', 'disposed', 'claude-chat', '{"color":"#abc"}')`,
      [laneId],
    );
    const git = vi.mocked(runGit).getMockImplementation()!;
    vi.mocked(runGit).mockImplementation(async (command, options) => (
      command[0] === "rev-parse" && command.at(-1) === "refs/heads/feature/storage" ? gitResult(0, "abc\n") : await git(command, options)
    ));
    const gitOrThrow = vi.mocked(runGitOrThrow).getMockImplementation()!;
    vi.mocked(runGitOrThrow).mockImplementation(async (command, options) => {
      if (command[0] === "branch" && command[1] === "-D") {
        if (restored === "the lane") db.run("update lanes set status = 'active', archived_at = null where id = ?", [laneId]);
        else db.run("update terminal_sessions set archived_at = null where id = 'lead'");
      }
      return await gitOrThrow(command, options);
    });

    await expect(service.delete({ laneId }, { automatic })).rejects.toThrow(reason);
    expect(db.get("select id from lanes where id = ?", [laneId])).toBeTruthy();
    expect(db.get("select id from terminal_sessions where id = 'lead'")).toBeTruthy();
    expect(vi.mocked(runGit)).toHaveBeenCalledWith(["branch", "feature/storage", "abc"], expect.anything());
    // Settings still lists it as archived: its delete doesn't take the lane that came back before it.
    if (restored === "the lane") await expect(service.delete({ laneId, onlyIfArchived: true })).rejects.toThrow(reason);
    db.close();
  });

  it("removes machine-local reclaim metadata when a lane is fully deleted", async () => {
    const { db, service, projectId, worktreePath } = await fixture({ status: "archived" });
    const now = new Date().toISOString();
    db.run(
      `insert into local_lane_storage_state(
         lane_id, project_id, worktree_path, reclaim_state, last_known_bytes, attempts, updated_at
       ) values (?, ?, ?, 'reclaimed', 10, 1, ?)`,
      ["12345678-lane", projectId, worktreePath, now],
    );
    installGitStub();

    await service.delete({ laneId: "12345678-lane", deleteBranch: false });

    expect(db.get("select lane_id from local_lane_storage_state where lane_id = ?", ["12345678-lane"])).toBeNull();
    expect(db.get("select id from lanes where id = ?", ["12345678-lane"])).toBeNull();
    db.close();
  });

  it("removes a managed lane's worktree by renaming the checkout aside", async () => {
    // This file runs natively on the Windows CI job, and it is the only place
    // the managed-worktree delete path is exercised there. Every platform
    // renames a managed checkout aside and has Git drop its record, instead of
    // walking every file under the worktree queue; the lane row and the folder
    // must still be gone from its path.
    const { db, service, worktreePath } = await fixture();
    fs.mkdirSync(worktreePath, { recursive: true });
    fs.writeFileSync(path.join(worktreePath, "work.txt"), "lane work\n", "utf8");
    const folderGivenToGit: boolean[] = [];
    installGitStub({ onRemove: () => { folderGivenToGit.push(fs.existsSync(worktreePath)); } });

    await service.delete({ laneId: "12345678-lane", deleteBranch: false });

    expect(db.get("select id from lanes where id = ?", ["12345678-lane"])).toBeNull();
    expect(fs.existsSync(worktreePath)).toBe(false);
    expect(folderGivenToGit).toEqual([false]);
    db.close();
  });

  it("a delete stops a new lane's background upstream push before it removes anything", async () => {
    // The best-effort `git push -u` runs after create returns. A delete right
    // after must not race it: the push could recreate a remote branch the
    // delete removes, or push from a folder being deleted.
    const { db, service } = await fixture();
    const order: string[] = [];
    installGitStub({ onWorktreeMutation: () => { order.push("remove"); } });
    const stub = vi.mocked(runGit).getMockImplementation()!;
    let pushSignal: AbortSignal | undefined;
    let pushStarted!: () => void;
    const started = new Promise<void>((resolve) => { pushStarted = resolve; });
    vi.mocked(runGit).mockImplementation(async (gitArgs: string[], options: Parameters<typeof runGit>[1]) => {
      const command = withoutConfigFlags(gitArgs);
      if (command[0] === "push" && command[1] === "-u") {
        pushSignal = options.signal;
        pushStarted();
        await new Promise<void>((resolve) => pushSignal?.addEventListener("abort", () => resolve(), { once: true }));
        order.push("push stopped");
        return { exitCode: 130, stdout: "", stderr: "git was cancelled", cancelled: true };
      }
      if (command[0] === "show-ref" && command.at(-1) === "refs/heads/feature/pushed") return gitResult(1);
      if (command[0] === "ls-remote" && command.at(-1) === "refs/heads/feature/pushed") return gitResult(0);
      if (command[0] === "rev-parse" && command.includes("--verify")) return gitResult(0, `${"a".repeat(40)}\n`);
      return stub(gitArgs, options);
    });

    const lane = await service.create({ name: "Pushed", branchName: "feature/pushed", start: { from: "default", on: "local" } });
    await started;
    // Create answered while the push still runs.
    expect(pushSignal?.aborted).toBe(false);

    await service.delete({ laneId: lane.id, deleteBranch: false });

    expect(order).toEqual(["push stopped", "remove"]);
    expect(db.get("select id from lanes where id = ?", [lane.id])).toBeNull();
    db.close();
  });

  it.each([
    { action: "delete", linked: true },
    { action: "delete", linked: false },
    { action: "archive", linked: true },
  ])("keeps another lane's missing worktree entry on $action (its own record found: $linked)", async ({ action, linked }) => {
    // `git worktree prune` drops every entry whose folder is gone. A lane
    // whose folder the user moved, or whose drive is unplugged, would lose its
    // entry, and the reconcile would then drop the lane.
    const { root, db, service, worktreePath } = await fixture();
    fs.mkdirSync(worktreePath, { recursive: true });
    const adminDir = path.join(root, ".git", "worktrees", path.basename(worktreePath));
    if (linked) {
      fs.mkdirSync(adminDir, { recursive: true });
      fs.writeFileSync(path.join(adminDir, "gitdir"), `${path.join(worktreePath, ".git")}\n`);
      fs.writeFileSync(path.join(worktreePath, ".git"), `gitdir: ${adminDir}\n`);
    }
    const movedElsewhere = path.join(root, "moved-elsewhere");
    installGitStub({ prunableWorktree: movedElsewhere });

    if (action === "delete") {
      await service.delete({ laneId: "12345678-lane", deleteBranch: false });
      expect(db.get("select id from lanes where id = ?", ["12345678-lane"])).toBeNull();
    } else {
      await service.archiveAndReclaim({ laneId: "12345678-lane", confirmation: "RECLAIM" });
    }

    expect(fs.existsSync(worktreePath)).toBe(false);
    const gitCalls = vi.mocked(runGit).mock.calls.map(([command]) => withoutConfigFlags(command));
    expect(gitCalls.filter(([command, sub]) => command === "worktree" && sub === "prune")).toEqual([]);
    expect(gitCalls.filter((command) => command[1] === "remove").map((command) => path.resolve(command.at(-1)!)))
      .toEqual(action === "delete" && linked ? [] : [path.resolve(worktreePath)]);
    db.close();
  });
});

/**
 * `worktreesDir` reaches the service through `path.resolve` only, while a lane
 * adopted from git holds `fs.realpathSync.native` output. On Windows those two
 * disagree without a symlink anywhere in sight — measured: `path.resolve`
 * preserves an 8.3 short name and a lowercase drive letter that
 * `realpathSync.native` expands and normalizes. Reclaim compared the row's
 * parent against one spelling with `===`, so lanes ADE itself created reported
 * `worktree_outside_managed_root` and "Archive & Reclaim" hard-failed.
 *
 * Modelled here as a case difference, which is the same class of divergence and
 * the one a case-insensitive filesystem can reproduce; on Linux the two
 * spellings really are different directories, so the case runs only where the
 * platform agrees they are not.
 */
function isCaseInsensitiveFilesystem(): boolean {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "ade-case-sensitivity-probe-"));
  try {
    const original = path.join(root, "CaseProbe");
    fs.mkdirSync(original);
    return fs.existsSync(path.join(root, "caseprobe"));
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
}

// The same OS can be configured with either a case-sensitive or
// case-insensitive volume (macOS commonly has both), so platform alone is not
// enough to decide whether the spelling-divergence scenario is valid.
const itOnCaseInsensitiveFs = it.runIf(
  (process.platform === "win32" || process.platform === "darwin") && isCaseInsensitiveFilesystem(),
);

describe("reclaim accepts either spelling of the managed worktrees folder", () => {
  async function caseDivergentFixture() {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), "ade-lane-storage-case-"));
    roots.push(root);
    const db = await openFreshKvDb(path.join(root, ".ade", "ade.db"), logger as any);
    const seeded = seed(db, root);
    fs.mkdirSync(seeded.worktreePath, { recursive: true });
    // The service is handed a differently-cased spelling of the very folder the
    // lane row sits in — the same directory, written another way.
    const flipped = seeded.worktreesDir.replace(`${path.sep}.ade${path.sep}`, `${path.sep}.ADE${path.sep}`);
    expect(flipped).not.toBe(seeded.worktreesDir);
    const service = createLaneService({
      db,
      projectRoot: root,
      projectId: seeded.projectId,
      defaultBaseRef: "main",
      worktreesDir: flipped,
      logger: logger as any,
    });
    return { db, service, ...seeded };
  }

  itOnCaseInsensitiveFs("does not report worktree_outside_managed_root", async () => {
    const { service } = await caseDivergentFixture();
    installGitStub();
    const risk = await service.getReclaimRisk({ laneId: "12345678-lane" });
    expect(risk.blockedReasons.map((reason) => reason.code)).not.toContain("worktree_outside_managed_root");
  });

  itOnCaseInsensitiveFs("does not reject the lane folder as unmanaged", async () => {
    const { service } = await caseDivergentFixture();
    installGitStub();
    await expect(service.archiveAndReclaim({
      laneId: "12345678-lane",
      confirmation: "RECLAIM",
    })).resolves.not.toThrow(/outside DAEX's managed worktree folder/i);
  });
});

describe("rebuilding a lane worktree whose folder vanished", () => {
  it("rebuilds it from the local branch once, however many callers ask at the same time", async () => {
    const { db, service, worktreePath } = await fixture();
    installGitStub();

    const [first, second] = await Promise.all([
      service.recreateMissingWorktree({ laneId: "12345678-lane" }),
      service.recreateMissingWorktree({ laneId: "12345678-lane" }),
    ]);

    expect(first).toEqual({ recreated: true, worktreePath, branch: "feature/storage" });
    expect(second).toEqual(first);
    expect(fs.existsSync(worktreePath)).toBe(true);
    const adds = vi.mocked(runGitOrThrow).mock.calls.filter(([command]) => command[0] === "worktree" && command[1] === "add");
    expect(adds).toEqual([[["worktree", "add", worktreePath, "feature/storage"], expect.anything()]]);
    // Present again, so a later call is a no-op.
    expect(await service.recreateMissingWorktree({ laneId: "12345678-lane" })).toEqual({ recreated: false });
    db.close();
  });

  it.each<[string, { status?: "active" | "archived"; outside?: boolean; branchGone?: boolean; heldElsewhere?: boolean }, RegExp]>([
    ["an archived lane", { status: "archived" }, /archived/i],
    ["a folder outside ADE's worktrees folder", { outside: true }, /outside/i],
    ["a branch deleted locally", { branchGone: true }, /no longer exists locally/i],
    ["a branch checked out in another worktree", { heldElsewhere: true }, /checked out at/i],
  ])("refuses %s and touches nothing", async (_label, setup, reason) => {
    const outsidePath = setup.outside ? path.join(os.tmpdir(), `ade-outside-${Date.now()}`, "feature-12345678") : undefined;
    const { db, service, worktreesDir, worktreePath } = await fixture({ status: setup.status, worktreePath: outsidePath });
    if (setup.heldElsewhere) fs.mkdirSync(path.join(worktreesDir, "someone-else"), { recursive: true });
    installGitStub();
    if (setup.branchGone) {
      const base = vi.mocked(runGit).getMockImplementation()!;
      vi.mocked(runGit).mockImplementation(async (command, options) =>
        command[0] === "show-ref" ? gitResult(1) : base(command, options));
    }

    const result = await service.recreateMissingWorktree({ laneId: "12345678-lane" });

    expect(result.recreated).toBe(false);
    expect(result.recreated ? "" : result.reason).toMatch(reason);
    expect(fs.existsSync(worktreePath)).toBe(false);
    expect(vi.mocked(runGitOrThrow).mock.calls.some(([command]) => command[0] === "worktree" && command[1] !== "list")).toBe(false);
    db.close();
  });

  it("clears a failed rebuild's folder and its own registration, never pruning other lanes", async () => {
    const { db, service, worktreePath } = await fixture();
    installGitStub({
      onAdd: () => { throw new Error("checkout failed"); },
    });

    await expect(service.recreateMissingWorktree({ laneId: "12345678-lane" })).rejects.toThrow("checkout failed");

    expect(fs.existsSync(worktreePath)).toBe(false);
    const gitCalls = vi.mocked(runGit).mock.calls.map(([command]) => command);
    expect(gitCalls).toContainEqual(["worktree", "remove", "--force", worktreePath]);
    expect(gitCalls.some((command) => command[0] === "worktree" && command[1] === "prune")).toBe(false);
    db.close();
  });
});
