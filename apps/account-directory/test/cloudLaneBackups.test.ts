import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { afterComputerDeleted } from "../src/cloud/computerDeleteAfter";
import { removeCopiesOfMovedLane, routeLaneBackups } from "../src/cloud/laneBackups";
import { CLOUD_BACKUP_MAX_ACCOUNT_BYTES, CLOUD_DELETED_LANE_KEEP_MS, CLOUD_INSTANCE_HEADER } from "../src/cloud/contract";
import { pruneDeletedLanes, routeDeletedLanes } from "../src/cloud/deletedLanes";
import { scrubIgnoredNames } from "../src/cloud/idleCleanup";
import { listLanesWithoutComputer, routeLanesWithoutComputer } from "../src/cloud/lanesWithoutComputer";
import { runProjectComputerDeletes } from "../src/cloud/projectComputers";
import { createCloudProvider } from "../src/cloud/provider";
import { sealJson, userKeys } from "../src/cloud/seal";
import type { CloudEnv } from "../src/cloud/store";
import { createCloudApiClient } from "../../desktop/src/shared/cloudApiClient";
import { stagedVersionId, unownedBranchId } from "../../desktop/src/main/services/git/unownedBranches";
import { ignoredCopyId } from "../../ade-cli/src/services/cloudChats/cloudIgnoredCopy";
import { buildCloudHarness, INSTANCE, NOW as HARNESS_NOW, OWNER, provide, providerCalls, seedAccount, seedComputer } from "./cloudAccountHarness";
import { memoryBucket } from "./memoryBucket";
import { sqliteD1 } from "./sqliteD1";

/**
 * A saved copy that stays could later bring back edits the person undid, so no
 * delete says "deleted" for one. An upload can overtake a delete between its
 * read and its write; the same delete again finishes it.
 */

const NOW = Date.UTC(2026, 11, 24);
const COMPUTER = { user_id: "user-1", instance_id: "abcde12345", machine_key: "key-a", lane_id: "lane-1" };

let exec: ReturnType<typeof sqliteD1>["exec"];
let env: CloudEnv;
let uploading: boolean;

const left = async () => (await env.DB.prepare("select machine_key from cloud_lane_backups").all<{ machine_key: string }>()).results.map((row) => row.machine_key);
const ask = async (method: string, path: string) => {
  const url = new URL(`https://directory.test/cloud/backups/${path}`);
  const response = await routeLaneBackups(new Request(url, { method, body: JSON.stringify({ instanceId: COMPUTER.instance_id }) }), url, url.pathname, env, COMPUTER.user_id, NOW);
  return [response.status, ((await response.json()) as { error?: { code: string } }).error?.code ?? "done"];
};
const seedCopy = (machineKey: string, laneId: string) =>
  exec("insert into cloud_lane_backups (user_id, machine_key, lane_id, upload_id, saved_at, updated_at) values ('user-1', ?, ?, 'upload-0', ?, ?)", machineKey, laneId, NOW, NOW);
const lanes = async () => (await env.DB.prepare("select lane_id from cloud_lane_backups").all<{ lane_id: string }>()).results.map((row) => row.lane_id).sort();
const seedBackup = (machineKey: string, restoredBy: string | null) =>
  exec("insert into cloud_lane_backups (user_id, machine_key, lane_id, upload_id, restored_by_machine_key, saved_at, updated_at) values ('user-1', ?, 'lane-1', 'upload-0', ?, ?, ?)", machineKey, restoredBy, NOW, NOW);

beforeEach(() => {
  const d1 = sqliteD1();
  exec = d1.exec;
  uploading = true;
  let uploads = 0;
  // Every delete is one batch, so an upload that starts here is after the delete's read.
  const DB = Object.assign(Object.create(d1.DB) as D1Database, {
    batch: async (statements: D1PreparedStatement[]) => {
      if (uploading) exec("update cloud_lane_backups set pending_upload_id = ?", `upload-${uploads += 1}`);
      return await d1.DB.batch(statements);
    },
  });
  env = { DB } as unknown as CloudEnv;
  exec(
    `insert into cloud_computers (instance_id, user_id, machine_key, lane_id, name, type, cpu, memory_gb, disk_gb, multiplier_milli, status, status_changed_at, created_at)
     values (?, ?, ?, ?, 'Box', 'container', 2, 4, 20, 1000, 'running', ?, ?)`,
    COMPUTER.instance_id, COMPUTER.user_id, COMPUTER.machine_key, COMPUTER.lane_id, NOW, NOW,
  );
});

afterEach(() => { vi.restoreAllMocks(); });

describe("a backup delete that an upload overtakes", () => {
  it("fails for the computer's own backup, then finishes", async () => {
    seedBackup("key-a", null);
    expect([await ask("DELETE", "key-a/lane-1"), await left()]).toEqual([[503, "backup_changed"], ["key-a"]]);
    uploading = false;
    expect([await ask("DELETE", "key-a/lane-1"), await left()]).toEqual([[200, "done"], []]);
  });

  it("fails for a backup the computer restored, and leaves one it did not restore", async () => {
    seedBackup("key-b", "key-a");
    seedBackup("key-c", null);
    expect([await ask("DELETE", "key-a/lane-1"), await left()]).toEqual([[503, "backup_changed"], ["key-b", "key-c"]]);
    uploading = false;
    expect([await ask("DELETE", "key-a/lane-1"), await left()]).toEqual([[200, "done"], ["key-c"]]);
  });

  it("fails for the person's own delete, then finishes", async () => {
    seedBackup("key-b", null);
    expect([await ask("POST", "key-b/lane-1/forget"), await left()]).toEqual([[503, "backup_changed"], ["key-b"]]);
    uploading = false;
    // The main folder's ignored files are named after the project: they go too, and those of a computer that lives stay.
    exec("insert into cloud_lane_backups (user_id, machine_key, lane_id, upload_id, updated_at) values ('user-1', 'key-b', 'ignored:main', 'upload', 1)");
    expect([await ask("POST", "key-b/lane-1/forget"), await left()]).toEqual([[200, "done"], []]);
  });

  it("leaves the delete of a computer unfinished, so the sweep tries again", async () => {
    seedBackup("key-a", null);
    seedBackup("key-b", null);
    // The computer that took its place has its files.
    exec("insert into cloud_computers (instance_id, user_id, machine_key, name, type, cpu, memory_gb, disk_gb, multiplier_milli, status, status_changed_at, created_at) values ('fghij67890', 'user-1', 'key-n', 'Box', 'default', 2, 4, 20, 1000, 'running', 1, 1)");
    exec("insert into cloud_computer_moves (source_instance_id, target_instance_id, user_id, created_at) values ('abcde12345', 'fghij67890', 'user-1', 1)");
    const moved = () => afterComputerDeleted(env, COMPUTER, false, { replaced: true });
    expect([await moved(), await left()]).toEqual([false, ["key-a", "key-b"]]);
    uploading = false;
    expect([await moved(), await left()]).toEqual([true, ["key-b"]]);
  });

  it("keeps what a computer without a lane saved for 30 days, each lane of it by its own name", async () => {
    uploading = false;
    env = { ...env, CLOUD_CHAT_MASTER_KEY: Buffer.alloc(32, 7).toString("base64") } as CloudEnv;
    const keys = (await userKeys(env, "user-1", NOW))!;
    const seed = async (laneId: string, facts: Record<string, unknown>) => {
      seedCopy("key-a", laneId);
      const sealed = await sealJson(keys, `ade.cloud.backup.facts.v1\0user-1\0key-a\0${laneId}`, { headSha: "a".repeat(40), baseSha: "b".repeat(40), commits: 1, files: 1, ...facts });
      exec("update cloud_lane_backups set fingerprint = ?, facts_sealed = ? where lane_id = ?", "c".repeat(64), sealed, laneId);
    };
    await seed("lane-1", { laneName: "Fix login", branchRef: "fix-login", projectKey: "github.com/acme/web" });
    await seed("lane-2", { laneName: "Docs", branchRef: "docs", projectKey: "github.com/acme/docs" });
    for (const laneId of [ignoredCopyId("lane-1"), ignoredCopyId("lane-2"), "ignored:main"]) seedCopy("key-a", laneId);
    const lone = { ...COMPUTER, lane_id: null, deleted_at: NOW };
    // The after-steps can run again: the undo stays as it is.
    for (let run = 0; run < 2; run += 1) expect(await afterComputerDeleted(env, lone, false)).toBe(true);
    const rows = async (sql: string) => (await env.DB.prepare(sql).all()).results;
    expect(await rows("select lane_id, lane_name, project_origin, branch_ref, deleted_at from cloud_deleted_lanes order by lane_id")).toEqual([
      { lane_id: "lane-1", lane_name: "Fix login", project_origin: "github.com/acme/web", branch_ref: "fix-login", deleted_at: NOW },
      { lane_id: "lane-2", lane_name: "Docs", project_origin: "github.com/acme/docs", branch_ref: "docs", deleted_at: NOW },
    ]);
    expect(await rows("select deleted_lane_id as lane, count(*) as copies from cloud_lane_backups group by 1 order by 1")).toHaveLength(2);
    expect(await rows("select 1 from cloud_lane_backups where deleted_lane_id is null")).toEqual([]);
    // Only files git ignores: one entry, under the computer.
    exec("delete from cloud_deleted_lanes");
    exec("delete from cloud_lane_backups where lane_id <> 'ignored:main'");
    exec("update cloud_lane_backups set deleted_lane_id = null");
    await afterComputerDeleted(env, lone, false);
    expect(await rows("select lane_id from cloud_deleted_lanes")).toEqual([{ lane_id: COMPUTER.instance_id }]);
  });

  it("brings a lane back whose only saved work is a file git ignores, by its own name, branch and project", async () => {
    uploading = false;
    // The computer's own code, by a path that this package's typecheck doesn't follow: it needs the CLI's types.
    const computerCode = (file: string) => import(/* @vite-ignore */ path.join(__dirname, "../../ade-cli/src/services/cloudChats", file));
    const [{ runLaneBackups }, { restoreKeptLaneBranch }] = await Promise.all([computerCode("cloudLaneBackup.ts"), computerCode("keptLaneRestore.ts")]);
    const root = fs.mkdtempSync(path.join(os.tmpdir(), "daex-ignored-lane-"));
    try {
      const git = (cwd: string, ...args: string[]) => execFileSync("git", ["-c", "user.email=a@b.test", "-c", "user.name=A", ...args], { cwd, encoding: "utf8" }).trim();
      const [origin, box, mac] = ["origin.git", "box", "mac"].map((name) => path.join(root, name)) as [string, string, string];
      git(root, "init", "-q", "--bare", "-b", "main", origin);
      git(root, "clone", "-q", origin, box);
      fs.writeFileSync(path.join(box, ".gitignore"), ".env\n");
      git(box, "add", "-A");
      git(box, "commit", "-q", "-m", "base");
      git(box, "push", "-q", "origin", "HEAD:main");
      git(root, "clone", "-q", origin, mac);
      git(box, "checkout", "-q", "-b", "fix-login");
      fs.writeFileSync(path.join(box, ".env"), "TOKEN=mine\n");

      env = { ...env, CLOUD_CHATS: memoryBucket(), CLOUD_CHAT_MASTER_KEY: Buffer.alloc(32, 7).toString("base64") } as CloudEnv;
      const api = createCloudApiClient({ baseUrl: "https://directory.test", accessToken: async () => "token", fetch: async (input, init) => {
        const request = new Request(input as string, init as RequestInit);
        const url = new URL(request.url);
        if (url.pathname.startsWith("/cloud/backups")) return await routeLaneBackups(request, url, url.pathname, env, "user-1", NOW);
        if (url.pathname.startsWith("/cloud/lanes/deleted")) return await routeDeletedLanes(request, url.pathname, env, "user-1", NOW);
        if (url.pathname === "/cloud/lanes/without-computer") return await routeLanesWithoutComputer(request, url.pathname, env, "user-1");
        return Response.json({ data: [], chats: [], sessions: [] });
      } });
      const logger = { info: () => undefined, warn: () => undefined, error: () => undefined, debug: () => undefined } as never;
      const saved = await runLaneBackups({
        api, instanceId: COMPUTER.instance_id, machineKey: "key-a", logger, mayGoOn: () => true, retryPauseMs: 0,
        lanes: async () => ({ complete: true, lanes: [{ laneId: "lane-9", laneName: "Fix login", worktreePath: box, branch: "fix-login", projectKey: "github.com/acme/web" }] }),
      });
      expect([saved.state, await lanes()]).toEqual(["current", [ignoredCopyId("lane-9")]]);

      // The computer names no lane, so only the copy itself can say whose it is.
      exec("update cloud_computers set deleted_at = ?, lane_id = null", NOW);
      expect(await afterComputerDeleted(env, { ...COMPUTER, lane_id: null, deleted_at: NOW }, false)).toBe(true);
      const restored = await routeDeletedLanes(new Request("https://directory.test/cloud/lanes/deleted/lane-9/restore", { method: "POST" }), "/cloud/lanes/deleted/lane-9/restore", env, "user-1", NOW);
      expect(restored.status).toBe(200);
      const kept = (await api.lanesWithoutComputer()).find((lane) => lane.laneId === "lane-9")!;
      expect(kept).toMatchObject({ laneName: "Fix login", branchRef: "fix-login", projectOrigin: "github.com/acme/web" });

      const worktreePath = path.join(root, "lane");
      const back = await restoreKeptLaneBranch({
        api, machineKey: "key-mac", kept, branchRef: kept.branchRef!, projectRoot: mac, logger,
        lanes: { list: async () => [], importBranch: async ({ branchRef }: { branchRef: string }, { laneId }: { laneId?: string }) => {
          git(mac, "worktree", "add", "-q", worktreePath, branchRef);
          return { id: laneId!, worktreePath };
        } },
      });
      expect([back.localLaneId, back.notBack, git(worktreePath, "branch", "--show-current"), fs.readFileSync(path.join(worktreePath, ".env"), "utf8")]).toEqual(["lane-9", null, "fix-login", "TOKEN=mine\n"]);
    } finally {
      fs.rmSync(root, { recursive: true, force: true });
    }
    // Loading that code takes seconds of it.
  }, 60_000);

  it("a lane that moved to the person's own machine leaves the copies that machine couldn't take, and every other lane's", async () => {
    uploading = false;
    for (const laneId of ["lane-1", stagedVersionId("lane-1"), stagedVersionId("lane-2"), unownedBranchId("/w/web", "old")]) seedCopy("key-b", laneId);
    await removeCopiesOfMovedLane(env, "user-1", "lane-1", NOW);
    expect(await lanes()).toEqual([stagedVersionId("lane-1"), unownedBranchId("/w/web", "old"), stagedVersionId("lane-2")].sort());
  });

  it("keeps the files git ignored until an app names that very copy, and an older app's move leaves them to the 30-day undo", async () => {
    uploading = false;
    const ignored = ignoredCopyId("lane-1");
    for (const laneId of ["lane-1", ignored, "ignored:main", unownedBranchId("/w/web", "old")]) seedCopy("key-b", laneId);
    // The branch is back on the person's machine: nothing else is said.
    expect(await ask("POST", `key-b/${unownedBranchId("/w/web", "old")}/forget`)).toEqual([200, "done"]);
    expect(await lanes()).toEqual([ignored, "ignored:main", "lane-1"].sort());
    expect(await ask("POST", "key-b/ignored:main/forget")).toEqual([200, "done"]);
    // It says that the lane's Git work is there, and doesn't know of the rest.
    exec("delete from cloud_computers");
    exec("insert into cloud_lanes_without_computer (user_id, lane_id, lane_name, reason, type, cpu, memory_gb, former_instance_id, former_machine_key, created_at) values ('user-1', 'lane-1', 'Fix login', 'freed', 'default', 2, 4, 'gone', 'key-b', 1)");
    const forget = async (at: number) => {
      const path = "/cloud/lanes/without-computer/lane-1";
      const request = new Request(`https://directory.test${path}/moved`, { method: "POST", body: JSON.stringify({ toMachineKey: "key-own", keepBackups: false }) });
      return await (await routeLanesWithoutComputer(request, `${path}/moved`, env, "user-1", (laneId) => removeCopiesOfMovedLane(env, "user-1", laneId, at))).json();
    };
    expect(await forget(NOW)).toEqual({ forgotten: true });
    // The answer got lost, and the app asks again: there is no such lane any more, and its undo stays as it was.
    expect(await forget(NOW + 5)).toEqual({ forgotten: false });
    expect(await lanes()).toEqual([ignored]);
    expect((await env.DB.prepare("select lane_id, lane_name, deleted_at from cloud_deleted_lanes").all()).results).toEqual([{ lane_id: "lane-1", lane_name: "Fix login", deleted_at: NOW }]);
  });

  it("no name of a file git ignores stays on the server", async () => {
    const stored = async (json: string) => {
      exec("update cloud_computers set ignored_files_json = ?", json);
      const sql = fs.readFileSync(path.join(__dirname, "../migrations/0163_deleted_and_archived_cloud_lanes.sql"), "utf8");
      exec(sql.slice(sql.indexOf("update cloud_computers set ignored_files_json = json_remove("), sql.indexOf("update cloud_computers set ignored_files_json = null")));
      exec(sql.slice(sql.indexOf("update cloud_computers set ignored_files_json = null")));
      return (await env.DB.prepare("select ignored_files_json as json from cloud_computers").first<{ json: string | null }>())!.json;
    };
    expect(JSON.parse((await stored(JSON.stringify({ checkedAt: 5, paths: [".env", "a/.env"], more: 1, rebuildable: 2, copied: true })))!)).toEqual({ checkedAt: 5, paths: [], more: 3, rebuildable: 2 });
    expect(await stored("{.env")).toBeNull();
    // What the Worker before the migration still wrote after it goes once, when that Worker is gone.
    exec("update cloud_computers set ignored_files_json = ?", JSON.stringify({ checkedAt: 5, paths: [".env"] }));
    const scrubbed = [];
    for (const minutes of [0, 10, 31, 32]) scrubbed.push(await scrubIgnoredNames(env, NOW + minutes * 60_000));
    expect(scrubbed).toEqual([0, 0, 1, 0]);
    expect((await env.DB.prepare("select ignored_files_json as json from cloud_computers").first<{ json: string }>())!.json).toBe('{"checkedAt":5,"paths":[],"more":1}');
  });
});

describe("a deleted lane's 30-day undo", () => {
  const deletedLanes = async (method: string, path = "") => {
    const response = await routeDeletedLanes(new Request(`https://directory.test/cloud/lanes/deleted${path}`, { method }), `/cloud/lanes/deleted${path}`, env, "user-1", NOW);
    return [response.status, ((await response.json()) as { lanes?: { laneId: string }[] }).lanes?.map((lane) => lane.laneId) ?? "done"];
  };
  const deleteLane = async (at = NOW) => {
    exec("update cloud_computers set deleted_at = ? where instance_id = ?", at, COMPUTER.instance_id);
    return await afterComputerDeleted(env, { ...COMPUTER, deleted_at: at, lane_name: "Fix login", lane_project_origin: "github.com/acme/web", lane_branch: "fix-login" }, true);
  };
  const readable = async () => {
    const url = new URL("https://directory.test/cloud/backups/key-b/lane-1");
    return (await routeLaneBackups(new Request(url), url, url.pathname, env, "user-1", NOW)).status !== 404;
  };

  it("keeps the lane's work out of every read, the files git ignores too, and brings all of it back", async () => {
    uploading = false;
    const ignored = ignoredCopyId("lane-1");
    for (const [key, laneId] of [["key-a", "lane-1"], ["key-b", "lane-1"], ["key-a", unownedBranchId("/w/web", "old")], ["key-a", ignored], ["key-b", ignored], ["key-b", "lane-2"]]) seedCopy(key!, laneId!);
    expect(await deleteLane()).toBe(true);
    const all = ["lane-1", "lane-1", "lane-2", ignored, ignored, unownedBranchId("/w/web", "old")].sort();
    expect(await lanes()).toEqual(all);
    expect(await readable()).toBe(false);
    expect(await deletedLanes("GET")).toEqual([200, ["lane-1"]]);
    // The after-steps run again when one of them failed: the undo is as it was.
    expect(await deleteLane()).toBe(true);
    expect(await lanes()).toEqual(all);

    expect(await deletedLanes("POST", "/lane-1/restore")).toEqual([200, "done"]);
    // The answer got lost and the client asks again.
    expect(await deletedLanes("POST", "/lane-1/restore")).toEqual([200, "done"]);
    expect((await env.DB.prepare("select count(*) as n from cloud_lane_backups where deleted_lane_id is not null").first<{ n: number }>())?.n).toBe(0);
    expect(await deletedLanes("GET")).toEqual([200, []]);
    expect((await listLanesWithoutComputer(env, "user-1")).map((lane) => [lane.laneId, lane.branchRef, lane.formerMachineKey])).toEqual([["lane-1", "fix-login", "key-a"]]);
    // A late try of the delete finds the lane restored, and leaves its work.
    expect(await deleteLane()).toBe(true);
    expect(await lanes()).toEqual(all);
    expect(await deletedLanes("GET")).toEqual([200, []]);
  });

  it("a restore right after the delete was written, and a late try of an older delete, take nothing of the lane", async () => {
    uploading = false;
    const all = ["lane-1", ignoredCopyId("lane-1"), unownedBranchId("/w/web", "old")].sort();
    for (const laneId of all) seedCopy("key-a", laneId);
    const DB = env.DB;
    let restored = false;
    env.DB = Object.assign(Object.create(DB) as D1Database, { batch: async (statements: D1PreparedStatement[]) => {
      const results = await DB.batch(statements);
      if (!restored) {
        restored = true;
        expect(await deletedLanes("POST", "/lane-1/restore")).toEqual([200, "done"]);
      }
      return results;
    } });
    expect([await deleteLane(), restored]).toEqual([true, true]);
    env.DB = DB;
    expect(await lanes()).toEqual(all);
    expect((await listLanesWithoutComputer(env, "user-1")).map((lane) => lane.laneId)).toEqual(["lane-1"]);

    // Deleted again since, and its removal began: the older delete neither stops that nor moves its time.
    exec("delete from cloud_lanes_without_computer");
    exec("insert into cloud_deleted_lanes (user_id, lane_id, lane_name, type, cpu, memory_gb, former_instance_id, deleted_at, removing_at) values ('user-1', 'lane-1', 'x', 'default', 2, 4, 'gone', ?, 1)", NOW + 1);
    await deleteLane();
    expect((await env.DB.prepare("select deleted_at, removing_at from cloud_deleted_lanes").all()).results).toEqual([{ deleted_at: NOW + 1, removing_at: 1 }]);
  });

  it("a lane whose only work is files git ignores has an undo too", async () => {
    uploading = false;
    seedCopy("key-a", ignoredCopyId("lane-1"));
    await deleteLane();
    expect(await deletedLanes("GET")).toEqual([200, ["lane-1"]]);
  });

  // The cleanup reads which lanes to remove, and a restore, a new delete or a crash comes before its writes.
  it("a cleanup never takes a copy of a lane that came back, and finishes a removal that stopped", async () => {
    uploading = false;
    seedCopy("key-a", "lane-1");
    await deleteLane();
    exec("update cloud_deleted_lanes set deleted_at = ?", NOW - CLOUD_DELETED_LANE_KEEP_MS + 1);
    const DB = env.DB;
    const between = (sql: RegExp, act: () => Promise<unknown>) => {
      let done = false;
      return { ...env, DB: Object.assign(Object.create(DB) as D1Database, {
        prepare: (text: string) => {
          const statement = DB.prepare(text);
          if (done || !sql.test(text)) return statement;
          const bind = statement.bind.bind(statement);
          return Object.assign(statement, { bind: (...values: unknown[]) => {
            const bound = bind(...values);
            const run = bound.run.bind(bound);
            return Object.assign(bound, { run: async () => {
              done = true;
              await act();
              return await run();
            } });
          } });
        },
      }) } as CloudEnv;
    };
    const past = NOW + 1;
    await pruneDeletedLanes(between(/set removing_at/, () => deletedLanes("POST", "/lane-1/restore")), past);
    expect([await lanes(), await deletedLanes("GET")]).toEqual([["lane-1"], [200, []]]);

    exec("delete from cloud_lanes_without_computer");
    await deleteLane();
    // Claimed, then nothing more: no restore brings half of a lane back, and the next tick ends it.
    exec("update cloud_deleted_lanes set removing_at = 1");
    expect([await deletedLanes("POST", "/lane-1/restore"), await deletedLanes("GET")]).toEqual([[404, "done"], [200, []]]);
    await pruneDeletedLanes(env, NOW);
    expect(await lanes()).toEqual([]);
  });

  it("goes after 30 days, or at once when the person asks, and never with another lane's work", async () => {
    uploading = false;
    seedCopy("key-a", "lane-1");
    seedCopy("key-b", "lane-2");
    await deleteLane();
    const deletedAt = (await env.DB.prepare("select deleted_at from cloud_deleted_lanes").first<{ deleted_at: number }>())!.deleted_at;
    await pruneDeletedLanes(env, deletedAt + CLOUD_DELETED_LANE_KEEP_MS - 1);
    expect(await lanes()).toEqual(["lane-1", "lane-2"]);
    exec("update cloud_deleted_lanes set deleted_at = ?", NOW - CLOUD_DELETED_LANE_KEEP_MS);
    expect(await deletedLanes("POST", "/lane-1/restore"), "past its time, with the cleanup still to come").toEqual([404, "done"]);
    exec("update cloud_deleted_lanes set deleted_at = ?", deletedAt);
    await pruneDeletedLanes(env, deletedAt + CLOUD_DELETED_LANE_KEEP_MS);
    expect(await lanes()).toEqual(["lane-2"]);
    seedCopy("key-a", "lane-1");
    await deleteLane();
    expect(await deletedLanes("DELETE", "/lane-1")).toEqual([200, "done"]);
    expect(await lanes()).toEqual(["lane-2"]);
  });

  it("makes room for a lane that is still there, the lane deleted first before the others", async () => {
    uploading = false;
    const third = CLOUD_BACKUP_MAX_ACCOUNT_BYTES / 3;
    for (const [laneId, deletedAt] of [["old", 1], ["older", 0], ["live", null]] as const) {
      seedCopy("key-b", laneId);
      exec("update cloud_lane_backups set bundle_bytes = ?, deleted_lane_id = ? where lane_id = ?", third, deletedAt == null ? null : laneId, laneId);
      if (deletedAt != null) exec("insert into cloud_deleted_lanes (user_id, lane_id, lane_name, type, cpu, memory_gb, former_instance_id, deleted_at) values ('user-1', ?, ?, 'default', 2, 4, 'gone', ?)", laneId, laneId, deletedAt);
    }
    const sealing = { ...env, CLOUD_CHATS: memoryBucket(), CLOUD_CHAT_MASTER_KEY: Buffer.alloc(32, 7).toString("base64") } as unknown as CloudEnv;
    const send = async (method: string, path: string, body: BodyInit) => {
      const url = new URL(`https://directory.test/cloud/backups/key-a/lane-1/uploads${path}`);
      return await routeLaneBackups(new Request(url, { method, body, headers: { [CLOUD_INSTANCE_HEADER]: COMPUTER.instance_id } }), url, url.pathname, sealing, "user-1", NOW);
    };
    const facts = { branchRef: "fix", headSha: "a".repeat(40), baseSha: "b".repeat(40), commits: 1, files: 0 };
    const start = () => send("POST", "", JSON.stringify({ instanceId: COMPUTER.instance_id, fingerprint: "c".repeat(64), bundleBytes: 1024, patchBytes: 0, facts }));
    const { uploadId } = await (await start()).json() as { uploadId: string };
    // An upload that is not whole yet, or never gets whole, takes no undo.
    expect(await lanes()).toEqual(["lane-1", "live", "old", "older"]);
    expect((await send("PUT", `/${uploadId}/bundle/1`, new Uint8Array(1024))).status).toBe(200);
    expect(await lanes()).toContain("older");
    expect((await send("POST", `/${uploadId}/commit`, JSON.stringify({ instanceId: COMPUTER.instance_id, bundleParts: 1, patchParts: 0 }))).status).toBe(200);
    expect(await lanes()).toEqual(["lane-1", "live", "old"]);
    // No room even without the deleted ones: refused, and a lane that is still there never makes room.
    exec("update cloud_lane_backups set bundle_bytes = ? where lane_id = 'live'", CLOUD_BACKUP_MAX_ACCOUNT_BYTES);
    expect((await start()).status).toBe(413);
    expect(await lanes()).toContain("old");
    expect(await lanes()).toContain("live");
  });
});

it("a computer with more copies than one list holds reads them all, each with its branch's exact name", async () => {
  const sealing = { ...env, CLOUD_CHAT_MASTER_KEY: Buffer.alloc(32, 7).toString("base64") } as CloudEnv;
  const keys = (await userKeys(sealing, "user-1", NOW))!;
  for (let index = 0; index < 201; index += 1) {
    const laneId = `branch:${index}`;
    const facts = await sealJson(keys, `ade.cloud.backup.facts.v1\0user-1\0key-b\0${laneId}`, { branchRef: `fix-${index}\u00a0`, headSha: "a".repeat(40), baseSha: "b".repeat(40), commits: 1, files: 1 });
    exec(
      "insert into cloud_lane_backups (user_id, machine_key, lane_id, upload_id, fingerprint, facts_sealed, saved_at, updated_at) values ('user-1', 'key-b', ?, 'upload-0', ?, ?, ?, ?)",
      laneId, "c".repeat(64), facts, NOW + index, NOW,
    );
  }
  const api = createCloudApiClient({
    baseUrl: "https://directory.test",
    accessToken: async () => "token",
    fetch: async (input) => {
      const url = new URL(String(input));
      return await routeLaneBackups(new Request(url), url, url.pathname, sealing, "user-1", NOW);
    },
  });
  expect(new Set((await api.laneBackups(null, "key-b")).map((backup) => backup.branchRef)).size).toBe(201);
  expect((await api.laneBackups("branch:0"))[0]!.branchRef).toBe("fix-0\u00a0");
});

it("a project's delete waits for another delete of the same computer, and never reports it as kept", async () => {
  vi.spyOn(Date, "now").mockReturnValue(HARNESS_NOW);
  const harness = buildCloudHarness({ getToken: () => undefined, getClock: () => HARNESS_NOW });
  seedAccount(harness, OWNER);
  seedComputer(harness, {
    status: "sleeping", awake_since: null, lane_id: "lane-1", lane_name: "Widgets", lane_project_origin: "github.com/acme/widgets",
    backup_report_id: "b".repeat(32), backup_report_state: "current", backup_rest_at: HARNESS_NOW, idle_claimed_at: HARNESS_NOW, idle_deleting_at: HARNESS_NOW,
  });
  provide(harness, INSTANCE, "sleeping");
  harness.insert("cloud_project_deletes", { job_id: "job-1", instance_id: INSTANCE, user_id: OWNER, project_origin: "github.com/acme/widgets", name: "Widgets", state: "pending", created_at: HARNESS_NOW, updated_at: HARNESS_NOW });
  const run = async () => {
    await runProjectComputerDeletes(harness.env, createCloudProvider("provider-key"), HARNESS_NOW);
    return [harness.rows("select state from cloud_project_deletes")[0]!.state, providerCalls(harness, /DELETE .*\/instances\//).length];
  };

  expect(await run()).toEqual(["pending", 0]);

  harness.exec("update cloud_computers set idle_deleting_at = null");
  expect(await run()).toEqual(["deleted", 1]);
});
