import { beforeEach, expect, it } from "vitest";
import { MOVE_STILL_HELD_COMMAND } from "../src/cloud/computerCommands";
import { CLOUD_INSTANCE_HEADER } from "../src/cloud/contract";
import { deleteThroughGate } from "../src/cloud/deleteGate";
import { failUnjoinedLaunches } from "../src/cloud/launches";
import { routeLaneArchive, routeLaneArchiveAsks, routeRunnerChatsArchived, runLaneArchives } from "../src/cloud/laneArchive";
import { markRestedWithBackups, routeLaneBackups } from "../src/cloud/laneBackups";
import { listLanesWithoutComputer } from "../src/cloud/lanesWithoutComputer";
import { CloudProviderError, type CloudProvider } from "../src/cloud/provider";
import { deleteComputerAsAsked } from "../src/cloud/routes";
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

type Told = { complete?: boolean; lanes?: unknown[]; allSaved?: boolean; ignoredSaved?: boolean; lanesInUse?: string[] };
const report = async (reportId: string, archivedAt: number | null, { lanes = [{ laneId: "lane-1", state: "clean" }], complete = true, ...told }: Told = {}) => {
  const url = new URL("https://directory.test/cloud/backups/report");
  const body = JSON.stringify({ instanceId: "abcde12345", reportId, complete, lanes, archivedAt, allSaved: true, ignoredSaved: true, lanesInUse: archivedAt == null ? ["lane-1"] : [], ...told });
  return await (await routeLaneBackups(new Request(url, { method: "POST", body }), url, url.pathname, env, "user-1", NOW)).json();
};
const rest = async (reportId: string) => {
  exec("update cloud_computers set status = 'sleeping'");
  providerStatus = "sleeping";
  await markRestedWithBackups(env, "abcde12345", reportId, NOW);
};
const tick = (at = NOW) => runLaneArchives(env, provider, at);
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
  await report(REPORT, NOW, { lanes: [{ laneId: "lane-1", state: "too_large" }] });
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

it("archives a sleeping lane at once, and its computer goes only when its last save says that it holds everything", async () => {
  expect(await archive("lane-1", true)).toBe(409);
  const doubts: Array<[string, Told]> = [
    ["the lane's work was too large to save", { lanes: [{ laneId: "lane-1", state: "too_large" }] }],
    ["a chat that didn't reach the account", { allSaved: false }],
    ["a save that leaves out files git ignores", { ignoredSaved: false }],
    ["another lane in use there", { lanesInUse: ["lane-1", "lane-2"] }],
    ["an older DAEX, which doesn't say", { allSaved: undefined, ignoredSaved: undefined, lanesInUse: undefined }],
  ];
  for (const [why, told] of doubts) {
    await report(REPORT, null, told);
    await rest(REPORT);
    expect(await archive("lane-1", true), why).toBe(200);
    exec("update cloud_lane_archives set next_at = 0");
    await tick();
    expect(deleted, why).toEqual([]);
  }
  await report(NEXT_REPORT, null);
  await rest(NEXT_REPORT);
  expect(await archive("lane-1", true)).toBe(200);
  expect(deleted).toEqual(["abcde12345"]);
  expect((await kept()).map(([laneId, at]) => [laneId, at != null])).toEqual([["lane-1", true]]);
});

it("tells the computer at its next wake what the person did to its lane while it slept", async () => {
  const asks = async (done?: { laneId: string; archived: boolean }) => {
    const url = "https://directory.test/cloud/lanes/archived";
    const request = done ? new Request(url, { method: "POST", body: JSON.stringify({ instanceId: "abcde12345", ...done }) }) : new Request(url, { headers: { [CLOUD_INSTANCE_HEADER]: "abcde12345" } });
    return ((await (await routeLaneArchiveAsks(request, env, "user-1")).json()) as { asks?: unknown[] }).asks;
  };
  // Its own brain archived the lane. Unarchive wakes nothing, and frees nothing any more.
  await report(REPORT, NOW - 5);
  await rest(REPORT);
  expect(await archive("lane-1", false)).toBe(200);
  await tick(NOW + 60 * 60_000);
  expect([deleted, providerStatus]).toEqual([[], "sleeping"]);
  expect(await asks()).toEqual([{ laneId: "lane-1", archived: false }]);
  // Until the brain has done it, its word that the lane is archived is an old one.
  await report(NEXT_REPORT, NOW - 5);
  expect(await asks()).toEqual([{ laneId: "lane-1", archived: false }]);
  await asks({ laneId: "lane-1", archived: false });
  expect(await asks()).toEqual([]);

  await report(REPORT, null, { allSaved: false });
  await rest(REPORT);
  await archive("lane-1", true);
  expect(await asks()).toEqual([{ laneId: "lane-1", archived: true }]);
  // A message that waits for the lane: it is in use again.
  exec("insert into cloud_chat_messages (user_id, machine_key, chat_id, message_id, instance_id, state, seq, body_sealed, created_at, updated_at) values ('user-1', 'key-a', 'chat-1', 'm1', 'abcde12345', 'queued', 1, '', 1, 1)");
  expect(await asks()).toEqual([]);
});

/** A person's delete of the lane, as an app sends it: an older one sends no word about a save. */
const deleteLane = async ({ status, box: other, held = true, stays = null, duringSave, ...saves }: Told & { stays?: number | null; status?: string; box?: Partial<CloudProvider>; held?: boolean; duringSave?: () => void }, body: Record<string, unknown> = {}, gone = ["abcde12345"]) => {
  const commands: string[] = [];
  providerStatus = status ?? "running";
  const box = { ...provider, exec: async (_id: string, command: string) => {
    commands.push(command.includes("save-for-rest") ? "save" : command.includes("unfreeze") ? "unfreeze" : "other");
    if (command === MOVE_STILL_HELD_COMMAND) return { exitCode: 0, stdout: held ? '{"entries":3,"code":0}' : "", stderr: "" };
    // The claim comes before the freeze and the save: two deletes never share one freeze.
    expect((await env.DB.prepare("select idle_deleting_at from cloud_computers").first<{ idle_deleting_at: number | null }>())?.idle_deleting_at).not.toBeNull();
    if (command.includes("save-for-rest")) await report(REPORT, null, saves);
    if (command.includes("save-for-rest")) duringSave?.();
    return { exitCode: 0, stdout: JSON.stringify({ result: { stillRunning: 0, chatsNotUploaded: 0, timedOut: false, frozen: true, backups: { reportId: REPORT } } }), stderr: "" };
  }, ...other } as unknown as CloudProvider;
  const computer = (await env.DB.prepare("select * from cloud_computers").first<ComputerRow>())!;
  const response = await deleteComputerAsAsked(env, computer, box, body, { now: NOW, waitUntil: undefined });
  const code = ((await response.json()) as { error?: { code: string } }).error?.code ?? "deleted";
  expect(deleted, code).toEqual(code === "deleted" ? gone : []);
  if (code !== "deleted") expect((await env.DB.prepare("select idle_deleting_at from cloud_computers").first<{ idle_deleting_at: number | null }>())?.idle_deleting_at).toBe(stays);
  return { code, commands };
};

// The save is the server's own part of the delete, so nothing written after a client's check is lost, whatever the client.
it.each<[string, Parameters<typeof deleteLane>[0], Record<string, unknown>, string]>([
  ["all of it saved", {}, {}, "deleted"],
  ["files git ignores too large to save", { lanes: [{ laneId: "lane-1", state: "clean" }, { laneId: "ignored:1", state: "too_large" }] }, {}, "work_not_saved"],
  ["an older DAEX, whose save leaves out the files git ignores", { ignoredSaved: undefined }, {}, "work_not_saved"],
  ["files that don't fit, and the person said to delete without a copy", { lanes: [{ laneId: "ignored:1", state: "too_large" }] }, { withoutCopy: true }, "deleted"],
])("saves a lane's work before its delete: %s", async (_label, saves, body, outcome) => {
  const { code, commands } = await deleteLane(saves, body);
  expect(code).toBe(outcome);
  expect(commands.includes("save")).toBe(body.withoutCopy !== true);
  // Nothing is written between the save and the delete: only a computer that stays takes work again.
  expect(commands.includes("unfreeze")).toBe(outcome !== "deleted");
});

const GONE = async (): Promise<never> => {
  throw new CloudProviderError("Not found", "not_found", 404);
};

it("never takes an older report's count of ignored files, or a command's 404, for proof", async () => {
  exec("update cloud_computers set ignored_files_json = ?", JSON.stringify({ checkedAt: NOW, paths: [], more: 0, rebuildable: 0 }));
  expect((await deleteLane({ ignoredSaved: undefined })).code).toBe("work_not_saved");
  // The endpoint for commands answers 404 for a computer that is there.
  expect((await deleteLane({ box: { exec: GONE } })).code).toBe("work_not_saved");
  // Really gone: nothing is left to lose, and its row closes.
  expect((await deleteLane({ box: { exec: GONE, getInstance: GONE } })).code).toBe("deleted");
});

// An older app reserves the new computer first and copies later; another device can delete the old one in between.
it.each<[string, { machine_key: string | null; held?: boolean }, Record<string, unknown>, string]>([
  ["a person's delete while the new one may still lack the files", { machine_key: "key-b" }, {}, "work_not_saved"],
  ["the app's word, and the new one never started", { machine_key: null }, { reason: "moved" }, "work_not_saved"],
  ["the app's word, and the new one is there", { machine_key: "key-b" }, { reason: "moved" }, "deleted"],
  // The app went on after a restart: the old one's hold ran out, and agents worked there since.
  ["the app's word, and the old one worked again after its copy", { machine_key: "key-b", held: false }, { reason: "moved" }, "work_changed"],
])("saves the old computer of an app's size change unless its copy is confirmed: %s", async (_label, { machine_key, held }, body, outcome) => {
  exec(
    `insert into cloud_computers (instance_id, user_id, machine_key, lane_id, moving_from, name, type, cpu, memory_gb, disk_gb, multiplier_milli, status, status_changed_at, created_at)
     values ('fghij67890', 'user-1', ?, 'lane-1', 'abcde12345', 'New box', 'default', 2, 4, 20, 1000, 'running', ?, ?)`,
    machine_key, NOW, NOW,
  );
  expect((await deleteLane({ ignoredSaved: false, held }, body)).code).toBe(outcome);
});

it("takes an older app's \"Delete anyway\" for the person's word only on a computer DAEX says it couldn't save", async () => {
  const anyway = { reason: "freed", keepLane: { branchRef: null } };
  expect((await deleteLane({ allSaved: false }, anyway)).code).toBe("work_not_saved");
  exec("update cloud_computers set idle_held_at = 1");
  // A free on the same computer names the branch it pushed: that is no such word.
  expect((await deleteLane({ allSaved: false }, { reason: "freed", keepLane: { branchRef: "fix-login" } })).code).toBe("work_not_saved");
  expect((await deleteLane({ allSaved: false }, anyway)).code).toBe("deleted");
});

/** Something else gets in between the save and the delete's claim. */
const beforeClaim = (act: () => void) => {
  const DB = env.DB;
  env.DB = Object.assign(Object.create(DB) as D1Database, { prepare: (sql: string) => {
    if (sql.includes("set idle_deleting_at = ?")) {
      env.DB = DB;
      act();
    }
    return DB.prepare(sql);
  } });
};

it("deletes a sleeping lane only from the very rest its save was found with", async () => {
  await report(REPORT, null, { lanes: [{ laneId: "lane-1", state: "too_large" }] });
  await rest(REPORT);
  expect((await deleteLane({ status: "sleeping" })).code).toBe("work_not_saved");
  await report(REPORT, null);
  await rest(REPORT);
  // Another device wakes it in between, and it stops with no save.
  beforeClaim(() => exec("update cloud_computers set backup_rest_at = null"));
  expect((await deleteLane({ status: "sleeping" })).code).toBe("work_not_saved");
  await rest(REPORT);
  // It rests again since the person read what is on it.
  expect((await deleteLane({ status: "sleeping" }, { onlyIfRestedAt: NOW - 1 })).code).toBe("work_changed");
  expect((await deleteLane({ status: "sleeping" })).code).toBe("deleted");
});

it("deletes an awake lane only with its own save and claim, and ends no other delete's freeze", async () => {
  const later = await deleteLane({ duringSave: () => exec("update cloud_computers set backup_report_id = ?", NEXT_REPORT) });
  expect([later.code, later.commands.includes("unfreeze")]).toEqual(["work_not_saved", true]);
  // The save took so long that another delete took over.
  const other = NOW + 1;
  const { code, commands } = await deleteLane({ stays: other, duringSave: () => exec("update cloud_computers set idle_deleting_at = ?", other) });
  expect([code, commands.includes("unfreeze")]).toEqual(["work_changed", false]);
});

it("takes a missing launch record for no proof that nobody used a computer", async () => {
  exec("update cloud_computers set machine_key = null, request_id = 'launch-1'");
  const computer = (await env.DB.prepare("select * from cloud_computers").first<ComputerRow>())!;
  const gone = await deleteThroughGate(env, provider, computer, { who: "launch_join", reason: "launch_never_joined" }, { ask: { at: NOW, save: "none" } });
  expect([gone.ok, deleted]).toEqual([false, []]);
});

it("a delete the provider never answered holds the computer, gone for the person, until the provider confirms", async () => {
  const noAnswer = async () => { throw new CloudProviderError("network", "No answer.", 504); };
  expect((await deleteLane({ box: { deleteInstance: noAnswer, stopInstance: noAnswer } as Partial<CloudProvider> }, {}, [])).code).toBe("deleted");
  const row = async () => (await env.DB.prepare("select idle_deleting_at, mac_delete_after_save_at is not null as owed, deleted_at is not null as gone from cloud_computers").first())!;
  expect(await row()).toEqual({ idle_deleting_at: NOW, owed: 1, gone: 0 });
  await failUnjoinedLaunches(env, { provider: { ...provider, getInstance: async () => { throw new CloudProviderError("not_found", "Gone.", 404); } } as CloudProvider, now: NOW + 60_000 });
  expect(await row()).toMatchObject({ gone: 1 });
});

it("frees what an archived chat borrowed only when nothing on it is saved work, and not once the chat is back", async () => {
  exec("update cloud_computers set lane_id = null");
  exec("insert into cloud_chat_runners (instance_id, user_id, chat_id, created_at) values ('abcde12345', 'user-1', 'chat-1', 1)");
  const tell = async (archived: boolean) => {
    await routeRunnerChatsArchived(new Request("https://directory.test/", { method: "POST", body: JSON.stringify({ chatIds: ["chat-1"], archived }) }), env, "user-1", NOW);
    await tick(NOW + 60 * 60_000);
  };
  await report(REPORT, null, { lanes: [{ laneId: "main", state: "clean" }], ignoredSaved: false });
  await rest(REPORT);
  await tell(true);
  expect(deleted, "files git ignores that no save has").toEqual([]);
  await report(REPORT, null, { lanes: [{ laneId: "main", state: "clean" }] });
  await rest(REPORT);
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
