import { beforeEach, expect, it } from "vitest";
import { routeLaneArchive, routeRunnerChatsArchived, runLaneArchives } from "../src/cloud/laneArchive";
import { markRestedWithBackups, routeLaneBackups } from "../src/cloud/laneBackups";
import { listLanesWithoutComputer } from "../src/cloud/lanesWithoutComputer";
import { saveBeforeDelete } from "../src/cloud/planCleanup";
import type { CloudProvider } from "../src/cloud/provider";
import type { CloudEnv, ComputerRow } from "../src/cloud/store";
import { sqliteD1 } from "./sqliteD1";

/**
 * An archived lane's computer is deleted by nobody's click, so it goes only while it rests from the save that said
 * "archived". A deleted lane's goes only with its work saved.
 */

const NOW = Date.now();
const REPORT = "a".repeat(32);
const NEXT_REPORT = "b".repeat(32);

let exec: ReturnType<typeof sqliteD1>["exec"];
let env: CloudEnv;
let deleted: string[];
let providerStatus: string;
const provider = {
  getInstance: async () => ({ status: providerStatus, metadata: {} }),
  instanceEvents: async () => [],
  deleteInstance: async (instanceId: string) => void deleted.push(instanceId),
} as unknown as CloudProvider;

const report = async (reportId: string, archivedAt: number | null, lanes: unknown[] = [{ laneId: "lane-1", state: "clean" }], complete = true) => {
  const url = new URL("https://directory.test/cloud/backups/report");
  const body = JSON.stringify({ instanceId: "abcde12345", reportId, complete, lanes, archivedAt, archivedSaved: archivedAt != null });
  return await (await routeLaneBackups(new Request(url, { method: "POST", body }), url, url.pathname, env, "user-1", NOW)).json();
};
const rest = async (reportId: string) => {
  exec("update cloud_computers set status = 'sleeping'");
  providerStatus = "sleeping";
  await markRestedWithBackups(env, "abcde12345", reportId, NOW);
};
const tick = (at = NOW) => runLaneArchives(env, provider, at);
const ignoredFilesSaved = () => exec(`update cloud_computers set ignored_files_json = '{"checkedAt":1,"paths":[],"more":0,"rebuildable":0,"copied":true}'`);
const kept = async () => (await listLanesWithoutComputer(env, "user-1")).map((lane) => [lane.laneId, lane.archivedAt]);
const archive = async (laneId: string, archived: boolean) =>
  (await routeLaneArchive(new Request("https://directory.test/", { method: "POST", body: JSON.stringify({ archived }) }), `/cloud/lanes/archived/${laneId}`, env, provider, "user-1", NOW)).status;

beforeEach(() => {
  const d1 = sqliteD1();
  exec = d1.exec;
  env = { DB: d1.DB } as unknown as CloudEnv;
  deleted = [];
  providerStatus = "running";
  exec(
    `insert into cloud_computers (instance_id, user_id, machine_key, lane_id, lane_name, name, type, cpu, memory_gb, disk_gb, multiplier_milli, status, status_changed_at, created_at)
     values ('abcde12345', 'user-1', 'key-a', 'lane-1', 'Fix login', 'Box', 'default', 2, 4, 20, 1000, 'running', ?, ?)`,
    NOW, NOW,
  );
});

it("frees an archived lane's computer once it rests with everything saved, and keeps the lane as archived", async () => {
  await report(REPORT, NOW - 5);
  await tick();
  expect(deleted).toEqual([]);
  await rest(REPORT);
  await tick();
  expect(deleted).toEqual(["abcde12345"]);
  expect(await kept()).toEqual([["lane-1", NOW - 5]]);
  expect(await archive("lane-1", false)).toBe(200);
  expect(await kept()).toEqual([["lane-1", undefined]]);
});

it("keeps the computer while anything is in doubt", async () => {
  const stays = async (why: string) => {
    exec("update cloud_lane_archives set next_at = 0");
    await tick();
    expect(deleted, why).toEqual([]);
    expect((await env.DB.prepare("select idle_deleting_at from cloud_computers").first<{ idle_deleting_at: number | null }>())?.idle_deleting_at, why).toBeNull();
  };
  await report(REPORT, NOW, [{ laneId: "lane-1", state: "too_large" }]);
  await rest(REPORT);
  await stays("a save that failed");

  await report(REPORT, NOW);
  await rest(REPORT);
  providerStatus = "running";
  await stays("a wake the provider knows of first");
  providerStatus = "sleeping";
  exec("insert into cloud_wakes (user_id, instance_id, wake_url, wake_at, updated_at) values ('user-1', 'abcde12345', 'https://wake.test', ?, ?)", NOW + 1000, NOW);
  await stays("a booked wake-up");
  exec("delete from cloud_wakes");

  await report(NEXT_REPORT, null);
  await rest(NEXT_REPORT);
  await stays("a lane that was unarchived since");
});

it("archives a sleeping lane at once, and its computer goes only with everything saved", async () => {
  expect(await archive("lane-1", true)).toBe(409);
  await report(REPORT, null, [{ laneId: "lane-1", state: "too_large" }]);
  await rest(REPORT);
  expect(await archive("lane-1", true)).toBe(200);
  exec("update cloud_lane_archives set next_at = 0");
  await tick();
  expect(deleted).toEqual([]);
  // Its brain hears of the archive when it is next awake, and until it says so the lane stays archived.
  const listed = async () => (await env.DB.prepare("select count(*) as n from cloud_lane_archives").first<{ n: number }>())?.n;
  expect(await report(NEXT_REPORT, null)).toEqual({ state: "current", archiveLanes: true });
  expect(await listed()).toBe(1);
  expect(await report(NEXT_REPORT, NOW)).toEqual({ state: "current" });
  expect(await report(NEXT_REPORT, null)).toEqual({ state: "current" });
  expect(await listed()).toBe(0);
  await rest(NEXT_REPORT);
  expect(await archive("lane-1", true)).toBe(200);
  expect(deleted, "a save from a DAEX that leaves out files git ignores").toEqual([]);
  ignoredFilesSaved();
  expect(await archive("lane-1", true)).toBe(200);
  expect(deleted).toEqual(["abcde12345"]);
  expect((await kept()).map(([laneId, at]) => [laneId, at != null])).toEqual([["lane-1", true]]);
});

// Files git ignores go with a deleted lane, so ones too large to save don't keep it. Anything else unsaved does.
it.each<[string, unknown[], boolean, boolean]>([
  ["only files git ignores were too large to save", [{ laneId: "lane-1", state: "clean" }, { laneId: "ignored:1", state: "too_large" }], true, true],
  ["those, and a project it couldn't read", [{ laneId: "lane-1", state: "clean" }, { laneId: "ignored:1", state: "too_large" }], false, false],
  ["the lane's work was too large to save", [{ laneId: "lane-1", state: "too_large" }], true, false],
])("the save before a lane's delete: %s", async (_label, lanes, complete, goes) => {
  const commands: string[] = [];
  const awake = { ...provider, exec: async (_id: string, command: string) => {
    commands.push(command);
    if (command.includes("save-for-rest")) await report(REPORT, null, lanes, complete);
    return { exitCode: 0, stdout: JSON.stringify({ result: { stillRunning: 0, chatsNotUploaded: 0, timedOut: false, frozen: true, backups: { reportId: REPORT } } }), stderr: "" };
  } } as unknown as CloudProvider;
  const computer = (await env.DB.prepare("select * from cloud_computers").first<ComputerRow>())!;
  expect(await saveBeforeDelete(env, awake, computer, "lane_delete")).toMatchObject({ ok: goes });
  // Nothing is written between the save and the delete: only a computer that stays takes work again.
  expect(commands.filter((command) => command.includes("ade cloud unfreeze"))).toHaveLength(goes ? 0 : 1);
});

it("frees what an archived chat borrowed only when nothing on it is saved work, and not once the chat is back", async () => {
  exec("update cloud_computers set lane_id = null");
  exec("insert into cloud_chat_runners (instance_id, user_id, chat_id, created_at) values ('abcde12345', 'user-1', 'chat-1', 1)");
  const tell = async (archived: boolean) => {
    await routeRunnerChatsArchived(new Request("https://directory.test/", { method: "POST", body: JSON.stringify({ chatIds: ["chat-1"], archived }) }), env, "user-1", NOW);
    await tick(NOW + 60 * 60_000);
  };
  await report(REPORT, null, [{ laneId: "main", state: "clean" }]);
  await rest(REPORT);
  await tell(true);
  expect(deleted, "files git ignores were never looked for").toEqual([]);
  ignoredFilesSaved();
  exec("insert into cloud_lane_backups (user_id, machine_key, lane_id, upload_id, updated_at) values ('user-1', 'key-a', 'main', 'upload', 1)");
  await tell(true);
  expect(deleted, "work that no lane could get back").toEqual([]);
  exec("delete from cloud_lane_backups");
  await tell(false);
  expect(deleted, "the chat came back").toEqual([]);
  await tell(true);
  expect(deleted).toEqual(["abcde12345"]);
  expect(await kept()).toEqual([]);
});
