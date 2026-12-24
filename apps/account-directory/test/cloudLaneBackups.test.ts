import { beforeEach, describe, expect, it } from "vitest";
import { afterComputerDeleted } from "../src/cloud/computerDeleteAfter";
import { deleteBackupsForLane, routeLaneBackups } from "../src/cloud/laneBackups";
import { sealJson, userKeys } from "../src/cloud/seal";
import type { CloudEnv } from "../src/cloud/store";
import { createCloudApiClient } from "../../desktop/src/shared/cloudApiClient";
import { stagedVersionId, unownedBranchId } from "../../desktop/src/main/services/git/unownedBranches";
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
    expect([await ask("POST", "key-b/lane-1/forget"), await left()]).toEqual([[200, "done"], []]);
  });

  it("leaves the delete of a computer with its lane unfinished, so the sweep tries again", async () => {
    seedBackup("key-a", null);
    seedBackup("key-b", null);
    expect([await afterComputerDeleted(env, COMPUTER, true), await left()]).toEqual([false, ["key-a", "key-b"]]);
    uploading = false;
    expect([await afterComputerDeleted(env, COMPUTER, true), await left()]).toEqual([true, []]);
  });

  it("takes the lane's staged version along with a deleted lane, and leaves the branches no lane names and other lanes", async () => {
    uploading = false;
    for (const laneId of ["lane-1", stagedVersionId("lane-1"), stagedVersionId("lane-2"), unownedBranchId("/w/web", "old")]) {
      exec("insert into cloud_lane_backups (user_id, machine_key, lane_id, upload_id, saved_at, updated_at) values ('user-1', 'key-b', ?, 'upload-0', ?, ?)", laneId, NOW, NOW);
    }
    const lanes = async () => (await env.DB.prepare("select lane_id from cloud_lane_backups").all<{ lane_id: string }>()).results.map((row) => row.lane_id).sort();
    // A lane that moved to the person's own machine: a staged copy that is still here is one that machine couldn't take.
    await deleteBackupsForLane(env, "user-1", "lane-1", false);
    expect(await lanes()).toContain(stagedVersionId("lane-1"));
    await deleteBackupsForLane(env, "user-1", "lane-1");
    expect(await lanes()).toEqual([unownedBranchId("/w/web", "old"), stagedVersionId("lane-2")].sort());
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
