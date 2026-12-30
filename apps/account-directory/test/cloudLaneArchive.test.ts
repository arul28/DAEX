import { beforeEach, expect, it, vi } from "vitest";
import { MOVE_STILL_HELD_COMMAND } from "../src/cloud/computerCommands";
import { CLOUD_INSTANCE_HEADER } from "../src/cloud/contract";
import { releaseLaneRunnerComputers, runDeleteAsks } from "../src/cloud/deleteAsks";
import { deleteThroughGate } from "../src/cloud/deleteGate";
import { lastSave } from "../src/cloud/deleteSave";
import { failUnjoinedLaunches } from "../src/cloud/launches";
import { archiveLaneRunners, cancelLaneRunnerCleanup, routeLaneArchive, routeLaneArchiveAsks, routeRunnerChatsArchived, runLaneArchives } from "../src/cloud/laneArchive";
import { markRestedWithBackups, routeLaneBackups } from "../src/cloud/laneBackups";
import { listLanesWithoutComputer } from "../src/cloud/lanesWithoutComputer";
import { CloudProviderError, type CloudEvent, type CloudProvider } from "../src/cloud/provider";
import { deleteComputerAsAsked } from "../src/cloud/routes";
import { deleteSessionCopy } from "../src/cloud/sessionCopies";
import { goneFromProviderStatements, ownedComputer, type CloudEnv, type ComputerRow } from "../src/cloud/store";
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
let events: () => Promise<CloudEvent[]>;
const provider = {
  getInstance: async () => ({ status: providerStatus, metadata: {} }),
  instanceEvents: () => events(),
  deleteInstance: async (instanceId: string) => void deleted.push(instanceId),
} as unknown as CloudProvider;

type Told = { complete?: boolean; lanes?: unknown[]; allSaved?: boolean; ignoredSaved?: boolean; lanesInUse?: string[]; deletedCodexCliIds?: string[] };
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
/** The lane's launch, whose setup failed before its agent started. */
const failedLaunch = () => exec(`insert into cloud_launches (launch_id, user_id, kind, state, error, lane_id, instance_id, created_at, updated_at, expires_at)
  values ('launch-1', 'user-1', 'chat', 'failed', 'The clone failed.', 'lane-1', 'abcde12345', 1, 1, ?)`, NOW * 2);
const launchState = async () => (await env.DB.prepare("select state from cloud_launches").first<{ state: string }>())!.state;
/** Why the last archive left the computer there. */
let stays: string | undefined;
const archive = async (laneId: string, archived: boolean) => {
  const response = await routeLaneArchive(new Request("https://directory.test/", { method: "POST", body: JSON.stringify({ archived }) }), `/cloud/lanes/archived/${laneId}`, env, provider, "user-1", NOW);
  stays = ((await response.json()) as { computerStays?: string }).computerStays;
  return response.status;
};

beforeEach(() => {
  const d1 = sqliteD1();
  exec = d1.exec;
  env = { DB: d1.DB } as unknown as CloudEnv;
  deleted = [];
  providerStatus = "running";
  events = async () => [{ type: "instance.slept", at: Math.ceil(NOW / 60_000) * 60 }];
  exec(
    `insert into cloud_computers (instance_id, user_id, machine_key, lane_id, lane_name, name, type, cpu, memory_gb, disk_gb, multiplier_milli, status, status_changed_at, created_at)
     values ('abcde12345', 'user-1', 'key-a', 'lane-1', 'Fix login', 'Box', 'default', 2, 4, 20, 1000, 'running', ?, ?)`,
    NOW, NOW,
  );
});

it("frees an archived lane's computer once it rests with everything saved, and keeps the lane as archived", async () => {
  failedLaunch();
  // The additional proof only applies to a Codex CLI on the computer being freed.
  exec(`insert into cloud_fork_capsules
    (user_id, machine_key, chat_id, instance_id, provider, session_kind, r2_key, committed_at, created_at, updated_at) values
    ('user-1', 'key-a', 'chat', 'abcde12345', 'codex', 'chat', 'chat', 1, 1, 1),
    ('user-1', 'key-a', 'term', 'abcde12345', 'claude', 'cli', 'term', 1, 1, 1),
    ('user-1', 'other', 'other', 'otherbox', 'codex', 'cli', 'other', 1, 1, 1)`);
  await report(REPORT, NOW - 5);
  await tick();
  expect(deleted).toEqual([]);
  await rest(REPORT);
  await tick();
  expect(deleted).toEqual(["abcde12345"]);
  expect(await launchState(), "no failure with a Retry stays behind").toBe("cancelled");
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
    expect(stays, why).toMatch(/^(DAEX couldn't save|The last save doesn't|Something else still)/);
    exec("update cloud_lane_archives set next_at = 0");
    await tick();
    expect(deleted, why).toEqual([]);
  }
  // A pre-upgrade save can have all the files and a Codex CLI copy that
  // still needs its parents on disk. A previous good report cannot vouch for it.
  exec(`insert into cloud_fork_capsules
    (user_id, machine_key, chat_id, instance_id, provider, session_kind, r2_key, committed_at, created_at, updated_at)
    values ('user-1', 'old-key', 'fork', 'abcde12345', 'codex', 'cli', 'fork', 1, 1, 1)`);
  await report(REPORT, null);
  await rest(REPORT);
  expect(await archive("lane-1", true)).toBe(200);
  expect(stays).toContain("Codex CLI");
  expect(deleted).toEqual([]);
  // An archived CLI can be skipped at the next save. Neither the new
  // report nor confirmation for a replaced upload can cover this one.
  exec("update cloud_fork_capsules set codex_cli_verified_key='previous' where chat_id='fork'");
  for (const refresh of [{ allSaved: false }, { ignoredSaved: false }, { complete: false }]) {
    await report(NEXT_REPORT, null, refresh);
    await rest(NEXT_REPORT);
    expect(await archive("lane-1", true)).toBe(200);
    expect(stays).toContain("Codex CLI");
    expect(deleted).toEqual([]);
  }
  await report(NEXT_REPORT, null);
  await rest(NEXT_REPORT);
  expect(await archive("lane-1", true)).toBe(200);
  expect(stays).toContain("Codex CLI");
  expect(deleted).toEqual([]);
  // A newly registered machine key can replace its own older save. An
  // unverified second CLI still holds this computer after removing just its screen.
  exec(`insert into cloud_fork_capsules
    (user_id, machine_key, chat_id, instance_id, provider, session_kind, r2_key, codex_cli_verified_key, committed_at, created_at, updated_at)
    values ('user-1', 'key-a', 'fork', 'abcde12345', 'codex', 'cli', 'current', 'current', 2, 2, 2),
           ('user-1', 'key-a', 'second', 'abcde12345', 'codex', 'cli', 'older', null, 2, 2, 2)`);
  exec(`insert into cloud_session_copies (user_id, machine_key, session_id, instance_id, lane_id, kind, r2_key, updated_at)
    values ('user-1', 'key-a', 'second', 'abcde12345', 'lane-1', 'cli', 'screen', 2)`);
  expect(await archive("lane-1", true)).toBe(200);
  expect(stays).toContain("Codex CLI");
  expect(await deleteSessionCopy(env, "user-1", "key-a", "second")).toBe(true);
  expect(await archive("lane-1", true)).toBe(200);
  expect(stays).toContain("Codex CLI");
  // Only a positive local deletion in the current save releases this
  // upload. A newer copy and a later save after Undo each restore the hold.
  const firstSave = "c".repeat(32);
  const asked = await report(firstSave, null, { allSaved: false });
  expect(asked).toMatchObject({ unverifiedCodexCliIds: expect.arrayContaining(["second"]) });
  const check = () => lastSave(env, "abcde12345", { chats: true, restingOnly: true });
  const confirm = (id: string) => report(id, null, { deletedCodexCliIds: ["second"] });
  await confirm(firstSave);
  await rest(firstSave);
  expect(await check()).toMatchObject({ ok: true });
  exec("update cloud_fork_capsules set r2_key='replacement', committed_at=3 where chat_id='second'");
  expect(await check()).toMatchObject({ ok: false });
  // A delayed retry of the original final report must not clear the new upload.
  await confirm(firstSave);
  await rest(firstSave);
  expect(await check()).toMatchObject({ ok: false });
  const secondSave = "d".repeat(32);
  await report(secondSave, null, { allSaved: false });
  await confirm(secondSave);
  await rest(secondSave);
  expect(await check()).toMatchObject({ ok: true });
  const afterUndo = "e".repeat(32);
  await report(afterUndo, null, { allSaved: false });
  await report(afterUndo, null);
  await rest(afterUndo);
  expect(await check()).toMatchObject({ ok: false });
  const afterDelete = "f".repeat(32);
  await report(afterDelete, null, { allSaved: false });
  await confirm(afterDelete);
  await rest(afterDelete);
  expect(await archive("lane-1", true)).toBe(200);
  expect([deleted, stays]).toEqual([["abcde12345"], undefined]);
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
  // The provider doesn't have it: only its row closes. It is asked for no delete, so were that wrong, the computer is still there.
  expect((await deleteLane({ box: { exec: GONE, getInstance: GONE } }, {}, [])).code).toBe("deleted");
  expect(await env.DB.prepare("select deleted_at is not null as closed from cloud_computers").first()).toEqual({ closed: 1 });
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
  // Its own save is good, but the provider started it since, can't say, or its history doesn't show that very rest. The
  // person's app always learns that it isn't sure, also after a look at the saved copy, so they can delete it anyway.
  const slept = (minutes: number) => ({ type: "instance.slept", at: NOW / 1000 + minutes * 60 });
  for (const read of [async () => [], async () => [{ type: "instance.woke", at: NOW / 1000 + 60 }, slept(2)], async () => [slept(30)], GONE]) {
    events = read;
    expect((await deleteLane({ status: "sleeping" })).code).toBe("work_not_saved");
    expect((await deleteLane({ status: "sleeping" }, { onlyIfRestedAt: NOW })).code).toBe("work_not_saved");
  }
  events = async () => [{ type: "instance.woke", at: NOW / 1000 - 600 }, { type: "instance.slept", at: NOW / 1000 + 30 }];
  expect((await deleteLane({ status: "stopping" })).code).toBe("work_not_saved");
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

it("deletes a computer that never joined only on the person's word, and one it can't find it never asks the provider to delete", async () => {
  exec("update cloud_computers set machine_key = null");
  const exec404 = { exec: GONE } as Partial<CloudProvider>;
  expect((await deleteLane({ box: exec404 }, { reason: "create_failed" })).code).toBe("work_not_saved");
  // The provider says that it has none, and the row can't be closed: no sweep may send a delete for it later.
  const batch = env.DB.batch.bind(env.DB);
  env.DB.batch = (async (statements: D1PreparedStatement[]) => {
    if (statements.length > 10) throw new Error("D1 is down");
    return await batch(statements);
  }) as typeof env.DB.batch;
  await expect(deleteLane({ box: { getInstance: GONE } })).rejects.toThrow("D1 is down");
  // The write that closes the row also says what is left to do after it, for a request that dies right then.
  let left: string | undefined;
  env.DB.batch = (async (statements: D1PreparedStatement[]) => {
    const done = await batch(statements);
    if (statements.length > 10) left = (await env.DB.prepare("select mac_delete_after_save_json as json from cloud_computers where deleted_at is not null").first<{ json: string }>())?.json;
    return done;
  }) as typeof env.DB.batch;
  expect(await env.DB.prepare("select mac_delete_after_save_at as owed, idle_deleting_at as claim, deleted_at as gone from cloud_computers").first()).toEqual({ owed: null, claim: null, gone: null });
  expect((await deleteLane({ box: exec404 }, { withoutCopy: true })).code).toBe("deleted");
  expect(JSON.parse(left!)).toMatchObject({ reason: "user", after: { personDeletedLane: true, laneId: "lane-1" } });
  expect(await env.DB.prepare("select mac_delete_after_save_at as at from cloud_computers").first(), "all of it ran").toEqual({ at: null });
});

it("finishes a delete whose request was cut off in its save, once and with the same rules", async () => {
  const askedFor = async (save: (command: string) => Promise<unknown>, body: Record<string, unknown> = {}) => {
    const computer = (await ownedComputer(env, "user-1", "abcde12345"))!;
    return await deleteComputerAsAsked(env, computer, { ...provider, exec: async (_id: string, command: string) => await save(command) } as unknown as CloudProvider, body, { now: Date.now(), waitUntil: undefined });
  };
  const cutOff = async (body: Record<string, unknown> = { keepLane: { branchRef: "fix-login" } }) => {
    await new Promise<void>((saving) => void askedFor(() => {
      saving();
      return new Promise(() => undefined);
    }, body));
  };
  const later = (ignoredSaved: boolean, minutes = 11, box: Partial<CloudProvider> = {}) => runDeleteAsks(env, { ...provider, ...box, exec: async (_id: string, command: string) => {
    if (command.includes("save-for-rest")) await report(REPORT, null, { ignoredSaved });
    return { exitCode: 0, stdout: JSON.stringify({ result: { stillRunning: 0, chatsNotUploaded: 0, timedOut: false, backups: { reportId: REPORT } } }), stderr: "" };
  } } as unknown as CloudProvider, Date.now() + minutes * 60_000);
  const left = async () => await env.DB.prepare("select (select count(*) from cloud_delete_asks) as asks, (select count(*) from cloud_computers where idle_deleting_at is not null and deleted_at is null) as claims").first();

  await cutOff();
  const second = await askedFor(async () => null, { withoutCopy: true });
  expect([second.status, await second.json()]).toMatchObject([409, { error: { code: "computer_deleting", message: "This lane is being deleted." } }]);
  expect(await runDeleteAsks(env, provider, Date.now()), "its request may still work").toBe(0);
  expect(await later(false), "its work can't be saved").toBe(0);
  expect([deleted, await left()]).toEqual([[], { asks: 0, claims: 0 }]);

  // "Without a copy" was for that request only: cut off, it never deletes later. A claim too old to go on from ends the same way.
  const emails: string[] = [];
  const keys = new Set<string | null>();
  let mailDown = true;
  vi.stubGlobal("fetch", async (url: string | URL, init?: RequestInit) => {
    if (String(url).includes("resend")) {
      keys.add(new Headers(init?.headers).get("idempotency-key"));
      if (mailDown) return Response.json({ name: "internal_server_error" }, { status: 500 });
      emails.push((JSON.parse(String(init?.body)) as { subject: string }).subject);
    }
    return Response.json({ id: "user-1", email_addresses: [{ id: "e", email_address: "person@daex.dev" }], primary_email_address_id: "e" });
  });
  Object.assign(env, { RESEND_API_KEY: "key", CLERK_SECRET_KEY: "key" });
  await new Promise<void>((deleting) => void deleteLane({ box: { deleteInstance: () => {
    deleting();
    return new Promise(() => undefined);
  } } }, { withoutCopy: true }));
  expect(await later(true)).toBe(0);
  // The mail service was down: only the email is tried again, the delete never, and it is one and the same email.
  expect([emails, await left()]).toEqual([[], { asks: 1, claims: 0 }]);
  mailDown = false;
  expect(await later(true, 30)).toBe(0);
  expect([emails.length, keys.size, [...keys][0] != null, await left()]).toEqual([1, 1, true, { asks: 0, claims: 0 }]);
  await cutOff();
  exec("update cloud_computers set idle_deleting_at = 1");
  exec("update cloud_delete_asks set asked_at = 1");
  expect(await later(true)).toBe(0);
  expect([deleted, emails, await left()]).toEqual([[], ["Fix login was not deleted", "Fix login was not deleted"], { asks: 0, claims: 0 }]);

  // The provider didn't answer, so the delete is owed and goes on; that a later step fails is no "nothing was deleted".
  await cutOff({});
  expect(await later(true, 11, { deleteInstance: async () => {
    exec("alter table cloud_accounts rename to cloud_accounts_away");
    throw new CloudProviderError("No answer.", "network", 504);
  } })).toBe(0);
  exec("alter table cloud_accounts_away rename to cloud_accounts");
  vi.unstubAllGlobals();
  expect([emails.length, await env.DB.prepare("select mac_delete_after_save_at is not null as owed from cloud_computers").first()]).toEqual([2, { owed: 1 }]);
  exec("update cloud_computers set mac_delete_after_save_at = null, mac_delete_after_save_json = null, idle_deleting_at = null");

  // A server's or an app's own delete has its own next try: the tick neither does it nor writes about it. Nor one an
  // older app does by itself for a chat that is deleted, which only names that chat; a person's own delete of it counts.
  exec("insert into cloud_chat_runners (instance_id, user_id, chat_id, created_at) values ('abcde12345', 'user-1', 'chat-1', 1)");
  for (const [body, asks] of [[{ reason: "create_failed" }, 0], [{ reason: "user", who: "chat chat-1" }, 0], [{ reason: "user", who: "MacBook" }, 1]] as const) {
    await cutOff(body);
    expect(await left(), JSON.stringify(body)).toEqual({ asks, claims: 1 });
    exec("update cloud_computers set idle_deleting_at = null");
    exec("delete from cloud_delete_asks");
  }
  exec("delete from cloud_chat_runners");

  // An agent can also delete a lane it made itself, without a runner link.
  await cutOff({ reason: "user", who: "chat chat-1" });
  expect(await left()).toEqual({ asks: 0, claims: 1 });
  exec("update cloud_computers set idle_deleting_at = null");

  await cutOff();
  expect(await later(true)).toBe(1);
  expect([deleted, await kept(), await left()]).toEqual([["abcde12345"], [["lane-1", undefined]], { asks: 0, claims: 0 }]);
});

it("lets a later delete through while a whole tick of failed provider reads waits to retry", async () => {
  await report(REPORT, null);
  await rest(REPORT);
  const asked = NOW - 11 * 60_000;
  const body = JSON.stringify({ reason: "user", after: { personDeletedLane: true, laneId: "lane-1" } });
  for (let i = 0; i < 5; i++) {
    exec(`insert into cloud_computers (instance_id, user_id, type, cpu, memory_gb, disk_gb, multiplier_milli, status, status_changed_at, created_at)
      select ?, user_id, type, cpu, memory_gb, disk_gb, multiplier_milli, status, status_changed_at, created_at from cloud_computers where instance_id = 'abcde12345'`, `waiting${i}`);
  }
  exec("update cloud_computers set idle_deleting_at = ?", asked);
  exec(`insert into cloud_delete_asks (instance_id, user_id, asked_at, body_json, next_at)
    select instance_id, user_id, idle_deleting_at, ?, case when instance_id = 'abcde12345' then ? else ? end from cloud_computers`, body, NOW, NOW - 1);
  const box: CloudProvider = { ...provider, getInstance: async (id) => {
    if (id.startsWith("waiting")) throw new CloudProviderError("No answer.", "network", 504);
    return provider.getInstance(id);
  } };
  expect(await runDeleteAsks(env, box, NOW)).toBe(0);
  expect(await runDeleteAsks(env, box, NOW + 60_000)).toBe(1);
  expect(deleted).toEqual(["abcde12345"]);
  expect(await env.DB.prepare(`select count(*) as waiting from cloud_delete_asks a join cloud_computers c using (instance_id)
    where a.asked_at = ? and c.idle_deleting_at = ? and a.body_json = ? and a.next_at > ? and a.next_at < ?`)
    .bind(asked, asked, body, NOW, asked + 20 * 60_000).first()).toEqual({ waiting: 5 });
});

it("closes a delete that died after the provider did it with all that was left to do", async () => {
  await new Promise<void>((deleting) => void deleteLane({ box: { deleteInstance: () => {
    deleting();
    return new Promise(() => undefined);
  } } }));
  // The tick comes back to it more than once before the close, also after the claim is too old to delete with.
  exec("update cloud_computers set idle_deleting_at = 1");
  exec("update cloud_delete_asks set asked_at = 1");
  const claim = async () => (await env.DB.prepare("select idle_deleting_at as at from cloud_computers").first<{ at: number | null }>())!.at;
  const NO_ANSWER = async () => { throw new CloudProviderError("No answer.", "network", 504); };
  for (const getInstance of [NO_ANSWER, GONE, NO_ANSWER, GONE]) {
    exec("update cloud_delete_asks set next_at = 0");
    expect(await runDeleteAsks(env, { ...provider, getInstance } as CloudProvider, Date.now())).toBe(0);
    expect(await claim()).toBe(1);
  }
  const computer = (await env.DB.prepare("select * from cloud_computers").first<ComputerRow>())!;
  await env.DB.batch(goneFromProviderStatements(env, computer, NOW + 60_000));
  const { json } = (await env.DB.prepare("select mac_delete_after_save_json as json from cloud_computers where deleted_at is not null and mac_delete_after_save_at is not null").first<{ json: string }>())!;
  expect(JSON.parse(json)).toMatchObject({ reason: "user", after: { personDeletedLane: true, laneId: "lane-1", machineKey: "key-a" } });
});

it("a delete the provider never answered holds the computer, gone for the person, until the provider confirms", async () => {
  const noAnswer = async () => { throw new CloudProviderError("network", "No answer.", 504); };
  failedLaunch();
  expect((await deleteLane({ box: { deleteInstance: noAnswer, stopInstance: noAnswer } as Partial<CloudProvider> }, {}, [])).code).toBe("deleted");
  const row = async () => (await env.DB.prepare("select idle_deleting_at, mac_delete_after_save_at is not null as owed, deleted_at is not null as gone from cloud_computers").first())!;
  expect(await row()).toEqual({ idle_deleting_at: NOW, owed: 1, gone: 0 });
  expect(await launchState()).toBe("cancelled");
  expect(await env.DB.prepare("select 1 from cloud_delete_asks").first(), "nobody hears that it stays").toBeNull();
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

const laneRunner = (instanceId: string, chatId: string, laneId: string, userId = "user-1") =>
  exec("insert into cloud_chat_runners (instance_id, user_id, chat_id, lane_id, created_at) values (?, ?, ?, ?, 1)", instanceId, userId, chatId, laneId);
const archivedRunnerCount = async () => (await env.DB.prepare("select count(*) as n from cloud_lane_archives where lane_id = '' and runner_lane_id is not null").first<{ n: number }>())!.n;

it("old chat archive cleanup never archives or frees a shared lane runner", async () => {
  exec("update cloud_computers set lane_id = null, status = 'sleeping'");
  providerStatus = "sleeping";
  laneRunner("abcde12345", "chat-1", "lane-1");
  await report(REPORT, null, { lanes: [{ laneId: "main", state: "clean" }] });
  await rest(REPORT);
  await routeRunnerChatsArchived(new Request("https://directory.test/", { method: "POST", body: JSON.stringify({ chatIds: ["chat-1"], archived: true }) }), env, "user-1", NOW);
  expect(await archivedRunnerCount()).toBe(0);
  await tick(NOW + 60 * 60_000);
  expect(deleted).toEqual([]);
  expect(await env.DB.prepare("select lane_id from cloud_computers where instance_id = 'abcde12345'").first()).toEqual({ lane_id: null });
});

it("archives a lane's shared runners by owner and lane, frees only after a complete resting save with no saved work, and unarchive cancels it", async () => {
  exec("update cloud_computers set lane_id = null");
  laneRunner("abcde12345", "chat-1", "lane-1");
  await report(REPORT, null, { lanes: [{ laneId: "main", state: "clean" }], ignoredSaved: false });
  await rest(REPORT);
  expect(await archiveLaneRunners(env, "user-2", "lane-1", true, NOW)).toBe(0);
  expect(await archiveLaneRunners(env, "user-1", "lane-2", true, NOW)).toBe(0);
  expect(await archiveLaneRunners(env, "user-1", "lane-1", true, NOW)).toBe(1);
  expect(await archivedRunnerCount()).toBe(1);
  await tick(NOW + 60_000);
  expect(deleted, "a save that left out ignored files").toEqual([]);

  await report(REPORT, null, { lanes: [{ laneId: "main", state: "clean" }] });
  await rest(REPORT);
  exec("insert into cloud_lane_backups (user_id, machine_key, lane_id, upload_id, updated_at) values ('user-1', 'key-a', 'main', 'upload', 1)");
  await tick(NOW + 120_000);
  expect(deleted, "work that no lane could get back").toEqual([]);
  exec("delete from cloud_lane_backups");
  exec("insert into cloud_chat_messages (user_id, machine_key, chat_id, message_id, instance_id, state, seq, body_sealed, created_at, updated_at) values ('user-1', 'key-a', 'chat-1', 'm1', 'abcde12345', 'queued', 1, '', 1, 1)");
  await tick(NOW + 180_000);
  expect(deleted, "a pending message").toEqual([]);
  exec("delete from cloud_chat_messages");

  // Unarchive cancels pending cleanup; re-archive gets it back, and restore's cancel removes it too.
  expect(await archiveLaneRunners(env, "user-1", "lane-1", false, NOW + 240_000)).toBe(1);
  expect(await archivedRunnerCount()).toBe(0);
  await tick(NOW + 300_000);
  expect(deleted).toEqual([]);
  expect(await archiveLaneRunners(env, "user-1", "lane-1", true, NOW + 360_000)).toBe(1);
  expect(await cancelLaneRunnerCleanup(env, "user-1", "lane-1")).toEqual({ archives: 1, asks: 0 });
  await tick(NOW + 400_000);
  expect(deleted).toEqual([]);
  expect(await archiveLaneRunners(env, "user-1", "lane-1", true, NOW + 420_000)).toBe(1);
  await tick(NOW + 480_000);
  expect(deleted).toEqual(["abcde12345"]);
  expect(await archivedRunnerCount(), "the close takes the archive row").toBe(0);
});

it("a deleted lane queues scoped deletes for shared runners through the save gate, and restore cancels pending cleanup", async () => {
  exec("update cloud_computers set lane_id = null, status = 'sleeping'");
  providerStatus = "sleeping";
  laneRunner("abcde12345", "chat-1", "lane-1");
  exec(`insert into cloud_launches (launch_id, user_id, kind, state, runner_chat_id, runner_lane_id, created_at, updated_at, expires_at)
    values ('lane-launch', 'user-1', 'runner', 'joining', 'chat-1', 'lane-1', 1, 1, ?)`, NOW * 2);
  exec(`insert into cloud_launches (launch_id, user_id, kind, state, runner_chat_id, created_at, updated_at, expires_at)
    values ('chat-launch', 'user-1', 'runner', 'joining', 'chat-1', 1, 1, ?)`, NOW * 2);
  expect(await releaseLaneRunnerComputers(env, "user-2", "lane-1", NOW)).toEqual({ cancelledLaunches: 0, asked: 0 });
  expect(await releaseLaneRunnerComputers(env, "user-1", "lane-1", NOW)).toEqual({ cancelledLaunches: 1, asked: 1 });
  expect((await env.DB.prepare("select launch_id, state from cloud_launches order by launch_id").all<{ launch_id: string; state: string }>()).results)
    .toEqual([{ launch_id: "chat-launch", state: "joining" }, { launch_id: "lane-launch", state: "cancelled" }]);
  expect(await env.DB.prepare("select lane_id, chat_id, asked_at, next_at from cloud_delete_asks where instance_id = 'abcde12345'").first())
    .toEqual({ lane_id: "lane-1", chat_id: null, asked_at: null, next_at: NOW });

  await report(REPORT, null, { lanes: [{ laneId: "main", state: "clean" }], ignoredSaved: false });
  await rest(REPORT);
  expect(await runDeleteAsks(env, provider, NOW + 60_000), "its work can't be saved").toBe(0);
  expect(deleted).toEqual([]);
  expect(await env.DB.prepare("select 1 from cloud_delete_asks where instance_id = 'abcde12345'").first()).not.toBeNull();

  // Restoring the lane cancels a pending ask before the next tick can delete it.
  expect(await cancelLaneRunnerCleanup(env, "user-1", "lane-1")).toEqual({ archives: 0, asks: 1 });
  expect(await runDeleteAsks(env, provider, NOW + 20 * 60_000)).toBe(0);
  expect(deleted).toEqual([]);
  expect(await env.DB.prepare("select 1 from cloud_delete_asks").first()).toBeNull();

  // Deleting it again saves first, then the gate deletes it.
  expect(await releaseLaneRunnerComputers(env, "user-1", "lane-1", NOW + 30 * 60_000)).toEqual({ cancelledLaunches: 0, asked: 1 });
  await report(REPORT, null, { lanes: [{ laneId: "main", state: "clean" }] });
  await rest(REPORT);
  expect(await runDeleteAsks(env, provider, NOW + 32 * 60_000)).toBe(1);
  expect(deleted).toEqual(["abcde12345"]);
  expect(await env.DB.prepare("select 1 from cloud_delete_asks").first()).toBeNull();
});

it("a stale chat delete ask never deletes a shared lane runner", async () => {
  exec("update cloud_computers set lane_id = null, status = 'sleeping'");
  providerStatus = "sleeping";
  laneRunner("abcde12345", "chat-1", "lane-1");
  await report(REPORT, null, { lanes: [{ laneId: "main", state: "clean" }] });
  await rest(REPORT);
  exec("insert into cloud_delete_asks (instance_id, user_id, chat_id, next_at) values ('abcde12345', 'user-1', 'chat-1', 0)");
  expect(await runDeleteAsks(env, provider, NOW + 60_000)).toBe(0);
  expect(deleted).toEqual([]);
  expect(await env.DB.prepare("select chat_id, lane_id, asked_at from cloud_delete_asks where instance_id = 'abcde12345'").first())
    .toEqual({ chat_id: "chat-1", lane_id: null, asked_at: null });
});

it("applies the parent brain's archive and reopen reports to its shared runner", async () => {
  exec(`insert into cloud_computers (instance_id, user_id, machine_key, name, type, cpu, memory_gb, disk_gb, multiplier_milli, status, status_changed_at, created_at)
    values ('rjklm12345', 'user-1', 'key-b', 'Runner', 'default', 2, 4, 20, 1000, 'sleeping', ?, ?)`, NOW, NOW);
  laneRunner("rjklm12345", "chat-1", "lane-1");
  await report(REPORT, NOW);
  expect(await archivedRunnerCount()).toBe(1);
  await report(REPORT, null);
  expect(await archivedRunnerCount()).toBe(0);
  expect(deleted).toEqual([]);
});

it("keeps an existing server-owned lane's own computer archive working and archives its shared runners with it", async () => {
  await report(REPORT, null, { lanes: [{ laneId: "lane-1", state: "clean" }], lanesInUse: ["lane-1"] });
  await rest(REPORT);
  exec(
    `insert into cloud_computers (instance_id, user_id, machine_key, lane_id, name, type, cpu, memory_gb, disk_gb, multiplier_milli, status, status_changed_at, created_at, backup_report_id, backup_report_state, backup_rest_at)
     values ('rjklm12345', 'user-1', 'key-b', null, 'Runner box', 'default', 2, 4, 20, 1000, 'sleeping', ?, ?, ?, 'current', ?)`,
    NOW, NOW, REPORT, NOW,
  );
  exec("insert into cloud_computer_saves (instance_id, user_id, report_id, all_saved, ignored_saved, lanes_in_use) values ('rjklm12345', 'user-1', ?, 1, 1, '[]')", REPORT);
  laneRunner("rjklm12345", "chat-1", "lane-1");
  providerStatus = "sleeping";

  expect(await archive("lane-1", true)).toBe(200);
  expect(deleted, "the lane's own resting computer goes at once").toEqual(["abcde12345"]);
  expect(await kept()).toEqual([["lane-1", NOW]]);
  expect((await env.DB.prepare("select lane_id, runner_lane_id from cloud_lane_archives where instance_id = 'rjklm12345'").first()))
    .toEqual({ lane_id: "", runner_lane_id: "lane-1" });
  expect((await env.DB.prepare("select lane_id from cloud_computers where instance_id = 'rjklm12345'").first())).toEqual({ lane_id: null });
  await tick(NOW + 60_000);
  expect(deleted).toEqual(["abcde12345", "rjklm12345"]);
});
