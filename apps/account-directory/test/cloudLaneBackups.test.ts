import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { afterComputerDeleted } from "../src/cloud/computerDeleteAfter";
import { deleteBackupsOfMovedLane, routeLaneBackups } from "../src/cloud/laneBackups";
import { CLOUD_BACKUP_MAX_ACCOUNT_BYTES, CLOUD_DELETED_LANE_KEEP_MS } from "../src/cloud/contract";
import { pruneDeletedLanes, routeDeletedLanes } from "../src/cloud/deletedLanes";
import { listLanesWithoutComputer } from "../src/cloud/lanesWithoutComputer";
import { runProjectComputerDeletes } from "../src/cloud/projectComputers";
import { createCloudProvider } from "../src/cloud/provider";
import { sealJson, userKeys } from "../src/cloud/seal";
import type { CloudEnv } from "../src/cloud/store";
import { createCloudApiClient } from "../../desktop/src/shared/cloudApiClient";
import { stagedVersionId, unownedBranchId } from "../../desktop/src/main/services/git/unownedBranches";
import { ignoredCopyId } from "../../ade-cli/src/services/cloudChats/cloudIgnoredCopy";
import { buildCloudHarness, INSTANCE, NOW as HARNESS_NOW, OWNER, provide, providerCalls, seedAccount, seedComputer } from "./cloudAccountHarness";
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
    expect([await afterComputerDeleted(env, COMPUTER, false), await left()]).toEqual([false, ["key-a", "key-b"]]);
    uploading = false;
    expect([await afterComputerDeleted(env, COMPUTER, false), await left()]).toEqual([true, ["key-b"]]);
  });

  it("a lane that moved to the person's own machine leaves the copies that machine couldn't take, and every other lane's", async () => {
    uploading = false;
    for (const laneId of ["lane-1", stagedVersionId("lane-1"), stagedVersionId("lane-2"), unownedBranchId("/w/web", "old")]) seedCopy("key-b", laneId);
    await deleteBackupsOfMovedLane(env, "user-1", "lane-1");
    expect(await lanes()).toEqual([stagedVersionId("lane-1"), unownedBranchId("/w/web", "old"), stagedVersionId("lane-2")].sort());
  });
});

describe("a deleted lane's 30-day undo", () => {
  const deletedLanes = async (method: string, path = "") => {
    const response = await routeDeletedLanes(new Request(`https://directory.test/cloud/lanes/deleted${path}`, { method }), `/cloud/lanes/deleted${path}`, env, "user-1", NOW);
    return [response.status, ((await response.json()) as { lanes?: { laneId: string }[] }).lanes?.map((lane) => lane.laneId) ?? "done"];
  };
  const deleteLane = async () => {
    exec("update cloud_computers set deleted_at = ? where instance_id = ?", NOW, COMPUTER.instance_id);
    return await afterComputerDeleted(env, { ...COMPUTER, lane_name: "Fix login", lane_project_origin: "github.com/acme/web", lane_branch: "fix-login" }, true);
  };
  const readable = async () => {
    const url = new URL("https://directory.test/cloud/backups/key-b/lane-1");
    return (await routeLaneBackups(new Request(url), url, url.pathname, env, "user-1", NOW)).status !== 404;
  };

  it("keeps the lane's work out of every read, and takes the files git ignores at once", async () => {
    uploading = false;
    const ignored = ignoredCopyId("lane-1");
    for (const [key, laneId] of [["key-a", "lane-1"], ["key-b", "lane-1"], ["key-a", unownedBranchId("/w/web", "old")], ["key-a", ignored], ["key-b", ignored], ["key-b", "lane-2"]]) seedCopy(key!, laneId!);
    expect(await deleteLane()).toBe(true);
    expect(await lanes()).toEqual(["lane-1", "lane-1", "lane-2", unownedBranchId("/w/web", "old")].sort());
    expect(await readable()).toBe(false);
    expect(await deletedLanes("GET")).toEqual([200, ["lane-1"]]);
    // The after-steps run again when one of them failed: the undo is as it was.
    expect(await deleteLane()).toBe(true);
    expect(await lanes()).toHaveLength(4);

    expect(await deletedLanes("POST", "/lane-1/restore")).toEqual([200, "done"]);
    expect(await deletedLanes("GET")).toEqual([200, []]);
    expect((await listLanesWithoutComputer(env, "user-1")).map((lane) => [lane.laneId, lane.branchRef, lane.formerMachineKey])).toEqual([["lane-1", "fix-login", "key-a"]]);
    // A late try of the delete finds the lane restored, and leaves its work.
    expect(await deleteLane()).toBe(true);
    expect(await lanes()).toHaveLength(4);
    expect(await deletedLanes("GET")).toEqual([200, []]);
  });

  it("goes after 30 days, or at once when the person asks, and never with another lane's work", async () => {
    uploading = false;
    seedCopy("key-a", "lane-1");
    seedCopy("key-b", "lane-2");
    await deleteLane();
    const deletedAt = (await env.DB.prepare("select deleted_at from cloud_deleted_lanes").first<{ deleted_at: number }>())!.deleted_at;
    await pruneDeletedLanes(env, deletedAt + CLOUD_DELETED_LANE_KEEP_MS - 1);
    expect(await lanes()).toEqual(["lane-1", "lane-2"]);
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
    const start = async (bytes: number) => {
      const url = new URL("https://directory.test/cloud/backups/key-a/lane-1/uploads");
      const facts = { branchRef: "fix", headSha: "a".repeat(40), baseSha: "b".repeat(40), commits: 1, files: 0 };
      const body = JSON.stringify({ instanceId: COMPUTER.instance_id, fingerprint: "c".repeat(64), bundleBytes: bytes, patchBytes: 0, facts });
      const sealing = { ...env, CLOUD_CHATS: {}, CLOUD_CHAT_MASTER_KEY: Buffer.alloc(32, 7).toString("base64") } as unknown as CloudEnv;
      return (await routeLaneBackups(new Request(url, { method: "POST", body }), url, url.pathname, sealing, "user-1", NOW)).status;
    };
    expect(await start(1024)).toBe(200);
    expect(await lanes()).toEqual(["lane-1", "live", "old"]);
    // No room even without the deleted ones: refused, and a lane that is still there never makes room.
    exec("update cloud_lane_backups set bundle_bytes = ? where lane_id = 'live'", CLOUD_BACKUP_MAX_ACCOUNT_BYTES);
    expect(await start(1024)).toBe(413);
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
