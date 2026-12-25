import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { MOVE_ROOM_COMMAND, MOVE_SERVED_COMMAND, moveFitReadCommand } from "../src/cloud/computerCommands";
import type { CloudMoveRecord } from "../src/cloud/contract";
import { failUnjoinedLaunches, MACHINE_LAUNCH_MIN_VERSION_SETTING } from "../src/cloud/launches";
import { runCloudMoves } from "../src/cloud/moves";
import { createCloudProvider } from "../src/cloud/provider";
import { createComputer } from "../src/cloud/routes";
import { buildCloudHarness, computer, DAY, HOUR, INSTANCE, MINUTE, NOW, OWNER, provide, providerCalls, seedAccount, seedComputer, type Harness, type Row } from "./cloudAccountHarness";
import { mintToken } from "./jwks";

/**
 * A server move against what else can happen to its computers: a resize, an
 * update, a rest or a delete beside it, files that don't fit the new disk, a copy
 * that arrives short, a computer gone mid-copy, and who pays while both run. The move's own steps are in
 * `cloudAccount.test.ts`.
 */

const MOVE = "6f0e1d2c-3b4a-4c5d-8e7f-9a0b1c2d3e4f";
const TARGET = "madenew12345";
const GB = 1024 ** 3;
const PRO: Row = { plan: "paid", paid_plan: "pro", included_milli: 600_000, stripe_customer_id: "cus_1", stripe_subscription_id: "sub_1", stripe_status: "active" };

let clock = NOW;
let harness: Harness;
let ran: Array<{ id: string; command: string }>;
/** What the computers' shells print: the copy's exit code, the files' bytes on the old one, the free bytes on the new one, what the old one sent. */
let shell: { copy: string; moved: string; room: string; served: string | null };
const originalFetch = globalThis.fetch;

/** A Large with a 48 GB disk, awake, and `files` GB of its own on it beside 20 GB a move leaves behind. */
function seedLarge(files: number | null, measuredAt = NOW - HOUR): void {
  seedComputer(harness, {
    name: "Widgets", machine_key: "mk_source", type: "vm", cpu: 4, memory_gb: 8, disk_gb: 48, multiplier_milli: 2500,
    ...(files == null ? {} : {
      disk_measured_at: measuredAt,
      disk_usage_json: JSON.stringify({ totalGb: files + 20, items: [
        { kind: "docker", label: "Docker images", gb: 12, clearable: false }, { kind: "other", label: "Playwright browsers", gb: 5, clearable: false }, { kind: "other", label: "Agent programs", gb: 3, clearable: false },
        { kind: "repository", label: "Repository", gb: files, clearable: false },
      ] }),
    }),
  });
  const instance = provide(harness, INSTANCE, "running", { ade_machine_key: "mk_source" });
  instance.type = "vm";
  instance.resources = { cpu: 4, memory: 8, disk: 48 };
}

beforeEach(async () => {
  clock = NOW;
  const token = await mintToken({ sub: OWNER });
  vi.spyOn(Date, "now").mockImplementation(() => clock);
  harness = buildCloudHarness({ getToken: () => token, getClock: () => clock });
  Object.assign(harness.env, { STRIPE_PRO_PRICE_ID: "price_pro", CLOUD_LAUNCH_JOIN_KEY: "join-key-test" });
  harness.insert("cloud_settings", { key: "template_version", value: "ade@3", updated_at: NOW });
  harness.insert("cloud_settings", { key: MACHINE_LAUNCH_MIN_VERSION_SETTING, value: "1.2.131", updated_at: NOW });
  seedAccount(harness, OWNER, PRO);
  ran = [];
  shell = { copy: "", moved: String(8 * GB), room: String(18 * GB), served: null };
  harness.net.hooks.exec = (id, command) => {
    ran.push({ id, command });
    const say = (stdout: string) => ({ exit_code: 0, stdout });
    if (command === moveFitReadCommand(MOVE)) return say(id === INSTANCE ? shell.moved : "");
    if (command === MOVE_ROOM_COMMAND) return say(id === TARGET ? shell.room : "");
    if (command === MOVE_SERVED_COMMAND && shell.served != null) return say(shell.served);
    if (command.includes("ade cloud prepare-stop")) return say("started");
    if (command.includes("/tmp/ade-move-save-")) return say("0");
    if (command.includes("not_started")) return say(shell.copy);
    if (command.includes('touch "$ADE_HOME/brain.paused"') || command.includes("/tmp/ade-move.started")) return say("started");
    if (command.includes("ade projects list")) return say('{"projects":[]}');
    return null;
  };
});
afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
  globalThis.fetch = originalFetch;
});

const job = () => harness.row("select * from cloud_jobs where job_id = ?", MOVE);
const start = (body: Row = {}) => harness.send(OWNER, "POST", `/cloud/instances/${INSTANCE}/move`, { moveId: MOVE, to: "standard", sizeId: "medium", ...body });
const refusal = async (response: Response) => ((await response.json()) as { error: { code: string; message: string } }).error;
const record = async () => (await (await harness.send(OWNER, "GET", `/cloud/moves/${MOVE}`)).json()) as CloudMoveRecord;
const onSource = (text: string) => ran.filter((entry) => entry.id === INSTANCE && entry.command.includes(text)).length;
const step = async () => {
  clock += 16_000;
  await runCloudMoves(harness.env, {
    provider: createCloudProvider("provider-key"),
    createComputer: (userId, provider, extras) => createComputer(harness.env, userId, provider, extras, { now: clock, waitUntil: undefined }),
  });
};
const drive = async (to: string) => {
  for (let tick = 0; tick < 120 && job().step !== to; tick += 1) await step();
  expect(job().step).toBe(to);
};
const signIn = async () => {
  expect((await harness.send(OWNER, "PUT", `/cloud/instances/${TARGET}/metadata`, { metadata: { ade_machine_key: "mk_target" } })).status).toBe(200);
  expect((await harness.send(OWNER, "PUT", `/cloud/launches/${job().target_launch_id as string}/stages`, { state: "done" })).status).toBe(200);
};
/** Everything of the old computer is as before, and the new one is gone. */
const undone = () => {
  expect(harness.net.instances.get(INSTANCE)?.status).toBe("running");
  expect(computer(harness)).toMatchObject({ deleted_at: null, status: "running", disk_gb: 48 });
  expect(harness.net.instances.has(TARGET)).toBe(false);
  expect(computer(harness, TARGET).deleted_at).not.toBeNull();
};

describe("a move onto a smaller disk", () => {
  it.each<[string, number | null, number, string[] | null]>([
    ["10 GB of files and 20 GB of Docker's, browsers and agent programs", 10, NOW - HOUR, null],
    ["18 GB of files", 18, NOW - HOUR, ["18 GB of files", "needs a 22 GB disk", "Medium computer holds 20 GB", "No Standard size holds that", "Clear caches", "Docker images, containers and volumes"]],
    ["no measure of its disk", null, NOW, ["48 GB", "hasn't measured lately", "Clear caches"]],
    ["a measure from two days of work ago", 10, NOW - 2 * DAY, ["hasn't measured lately"]],
  ])("a 48 GB Large with %s to a 20 GB Medium", async (_label, files, measuredAt, said) => {
    seedLarge(files, measuredAt);

    const response = await start();

    expect(response.status).toBe(said ? 403 : 201);
    if (!said) return;
    const error = await refusal(response);
    expect(error.code).toBe("disk_limit");
    for (const words of said) expect(error.message).toContain(words);
    expect(harness.rows("select job_id from cloud_jobs")).toEqual([]);
  });

  it.each<[string, number, number, string]>([
    ["more than the size's disk holds", 17, 18, "17 GB of files to copy, so the move needs a 21 GB disk"],
    // 4 GB of the disk are the new computer's own already, so 15 GB would need this same size: it names what was short instead.
    ["fewer than its disk, but more than is free on it", 15, 16, "15 GB of files to copy, so the move needs a 21 GB disk"],
  ])("measures the files on the awake old computer first: %s ends the move with nothing on it stopped, and nothing charged for the new one", async (_label, files, free, needs) => {
    seedLarge(10);
    expect((await start()).status).toBe(201);
    await drive("join");
    expect(providerCalls(harness, /POST .*\/instances$/)[0]!.body).toMatchObject({ type: "default", resources: { cpu: 4, memory: 8, disk: 20 } });
    clock += 20 * MINUTE;
    await signIn();
    Object.assign(shell, { moved: String(files * GB), room: String(free * GB) });
    await drive("end");

    const { error } = await record();
    expect(error).toContain(`DAEX couldn't move Widgets: it has ${needs}, and a Medium computer holds 20 GB. No Standard size holds that.`);
    expect(error).toMatch(/ Widgets is as it was, and the new computer was deleted\.$/);
    undone();
    // Its agents worked on through the check: no save stopped them, and its ADE was never paused.
    expect([onSource("ade cloud prepare-stop"), onSource("brain.paused")]).toEqual([0, 0]);
    const days = harness.row("select sum(metered_ms) as metered, sum(free_ms) as free from cloud_computer_days where instance_id = ?", TARGET);
    expect(days.metered).toBe(0);
    expect(days.free).toBeGreaterThan(20 * MINUTE);
  });
});

describe("a move's copy", () => {
  it.each<[string, string, string]>([
    ["fewer files arrived than were sent", '{"entries":4,"code":0,"errors":[]}', "not every file arrived."],
    ["the old computer's tar was killed", '{"entries":3,"code":137,"errors":[]}', "not every file arrived."],
    ["the old computer couldn't read some", '{"entries":3,"code":2,"errors":["tar: ./app/pgdata: Cannot open: Permission denied","tar: Exiting with failure status due to previous errors"]}', "DAEX can't read some files on it, so the move would lose them: ./app/pgdata: Cannot open: Permission denied."],
    ["the old computer never says what it sent", "", "DAEX couldn't check that every file was copied."],
  ])("unpacked with exit 0, but %s: the old computer is kept", async (_label, served, why) => {
    seedLarge(10);
    expect((await start()).status).toBe(201);
    await drive("join");
    await signIn();
    await drive("copy");
    Object.assign(shell, { copy: "0", served });
    await drive("end");

    expect((await record()).error).toContain(why);
    undone();
    expect(providerCalls(harness, new RegExp(`DELETE .*/instances/${INSTANCE}$`))).toEqual([]);
    // Paused for the copy, its ADE starts again.
    expect(onSource('rm -f "$ADE_HOME/brain.paused"')).toBeGreaterThan(0);
  });

  it("charges one computer at a time: the old one until it is gone, then the new one", async () => {
    seedLarge(10);
    expect((await start()).status).toBe(201);
    await drive("join");
    clock += 10 * MINUTE;
    await harness.tick();
    await signIn();
    await drive("copy");
    clock += 15 * MINUTE;
    shell.copy = "0";
    await drive("end");
    expect(await record()).toMatchObject({ state: "done", message: "Moved Widgets to a standard computer. Docker images, containers and volumes, and files outside its home folder, weren't copied." });

    const charged = (id: string) => (harness.row("select coalesce(sum(metered_ms), 0) as ms from cloud_computer_days where instance_id = ?", id).ms as number);
    const oldGoneAt = computer(harness).deleted_at as number;
    expect([charged(INSTANCE), charged(TARGET)]).toEqual([oldGoneAt - NOW, 0]);
    // The new one's meter runs from the moment the old one went, and its status says no more than that.
    expect(computer(harness, TARGET)).toMatchObject({ awake_since: oldGoneAt, free_wake_until: null });
    clock = oldGoneAt + 6 * MINUTE;
    const status = await (await harness.send(OWNER, "GET", `/cloud/instances/${TARGET}/status`)).json() as { runCost: { accruedMilli: number } };
    expect(status.runCost.accruedMilli).toBe(100);
  });

  it.each<[string, number, Row, boolean]>([
    ["the account's third move of the day", 2, {}, true],
    ["its fourth", 3, {}, false],
    ["its fourth, after three whose rows say a later time", 3, { made: NOW + MINUTE }, false],
    ["its first, after three that still wait for their agents and made none", 3, { target_instance_id: null, state: "making", step: "wait_idle" }, true],
    ["its first, after three of the day before", 3, { made: NOW - DAY }, true],
  ])("runs the new computer free beside the old one for %s: %s before it", async (_label, before, { made = NOW - HOUR, ...facts }, free) => {
    seedLarge(10);
    for (let n = 0; n < before; n += 1) {
      harness.insert("cloud_jobs", {
        job_id: `earlier-${n}`, kind: "move", user_id: OWNER, source_instance_id: `old${n}`, target_instance_id: `made${n}`, state: "cancelled", step: "end",
        params_json: "{}", facts_json: "{}", next_at: NOW + DAY, created_at: made, updated_at: NOW, expires_at: NOW + DAY, ...facts,
      });
      if (facts.target_instance_id !== null) seedComputer(harness, { instance_id: `made${n}`, created_at: made, deleted_at: NOW, status: "deleted" });
    }

    expect((await start()).status).toBe(201);
    await drive("join");

    expect(computer(harness, TARGET).free_wake_until != null).toBe(free);
    // Past the cap it still runs, and its meter with it.
    await signIn();
    await drive("copy");
    expect((computer(harness, TARGET).awake_since as number) > clock).toBe(free);
  });

  /** What the provider bills for the computer's awake time on one day, for the reconcile that reads it. */
  const billed = (day: string, awakeMinutes: number) => harness.net.once.push({
    match: new RegExp(`GET .*/usage\\?.*from=${day}`),
    reply: harness.net.reply({ instances: [{ id: TARGET, awake_minutes: awakeMinutes, total_micros: 0, cpu_micros: 0, memory_micros: 0, disk_micros: 0 }] }),
  });
  const usedByTarget = () => harness.row("select coalesce(sum(metered_milli + corrected_milli), 0) as milli from cloud_computer_days where instance_id = ?", TARGET).milli;

  it("an undone move never charges the new one while the provider refuses its delete, and stops it meanwhile", async () => {
    clock = Date.parse("2026-11-09T22:30:00Z");
    seedLarge(10, clock - HOUR);
    harness.exec("update cloud_computers set status_changed_at = ?, awake_since = ?", clock, clock);
    expect((await start()).status).toBe(201);
    await drive("join");
    clock += 50 * MINUTE;
    await signIn();
    shell.moved = String(30 * GB);
    const refuseDelete = () => harness.net.once.push({ match: new RegExp(`DELETE .*/instances/${TARGET}$`), reply: harness.net.reply({ error: { code: "upstream_error" } }, 502) });
    refuseDelete();
    await drive("end");

    // Gone for the person at once, and not running at the provider; the old computer is free for the next move.
    expect(harness.net.instances.get(TARGET)?.status).toBe("stopped");
    const listed = await (await harness.send(OWNER, "GET", "/cloud/instances")).json() as { data: Array<{ id: string }> };
    expect(listed.data.map((entry) => entry.id)).toEqual([INSTANCE]);
    expect(computer(harness, TARGET)).toMatchObject({ deleted_at: null, moving_from: null });

    // The day's bill arrives before the delete does.
    billed("2026-11-09", 50);
    refuseDelete();
    clock = Date.parse("2026-11-10T02:05:00Z");
    const minute = async () => {
      await failUnjoinedLaunches(harness.env, { provider: createCloudProvider("provider-key"), now: clock });
      await harness.tick();
    };
    await minute();
    expect(harness.net.instances.has(TARGET)).toBe(true);
    clock += 2 * MINUTE;
    await minute();

    expect(harness.net.instances.has(TARGET)).toBe(false);
    expect(computer(harness, TARGET).deleted_at).toBe(clock);
    expect(usedByTarget()).toBe(0);
    expect(harness.row("select reconciled_at is not null as read from cloud_computer_days where instance_id = ? and day = '2026-11-09'", TARGET).read).toBe(1);
  });

  it("a day's bill that arrives while a move still runs charges none of the new computer's free time", async () => {
    clock = Date.parse("2026-11-10T02:05:00Z");
    const [made, until] = [Date.parse("2026-11-09T23:30:00Z"), Date.parse("2026-11-10T02:30:00Z")];
    seedLarge(10, clock - HOUR);
    seedComputer(harness, { instance_id: TARGET, cpu: 4, memory_gb: 8, multiplier_milli: 1000, created_at: made, status_changed_at: made, moving_from: INSTANCE, awake_since: until, free_wake_started_at: made, free_wake_until: until });
    provide(harness, TARGET);
    harness.insert("cloud_jobs", {
      job_id: MOVE, kind: "move", user_id: OWNER, source_instance_id: INSTANCE, target_instance_id: TARGET, state: "copying", step: "copy", params_json: "{}", facts_json: "{}",
      next_at: clock + HOUR, created_at: made, updated_at: clock, expires_at: clock + DAY,
    });
    billed("2026-11-09", 30);

    await harness.tick();

    expect(usedByTarget()).toBe(0);
    expect(harness.rows("select day, free_ms from cloud_computer_days where instance_id = ?", TARGET)).toEqual([{ day: "2026-11-09", free_ms: 30 * MINUTE }]);
    // The window goes on, from today.
    expect(computer(harness, TARGET)).toMatchObject({ awake_since: until, free_wake_started_at: Date.parse("2026-11-10T00:00:00Z"), free_wake_until: until });
  });
});

describe("a computer gone in the middle of a move", () => {
  const copying = async () => {
    seedLarge(10);
    expect((await start()).status).toBe(201);
    await drive("join");
    await signIn();
    await drive("copy");
  };
  const closeRow = (id: string) => harness.exec("update cloud_computers set deleted_at = ?, status = 'deleted', awake_since = null where instance_id = ?", clock, id);

  it.each<[string, boolean]>([
    ["off the account", true],
    ["at the provider, its row still open", false],
  ])("the old one, %s: the new one holds the only copy, so the failed move keeps it", async (_label, closed) => {
    await copying();
    if (closed) closeRow(INSTANCE);
    harness.net.instances.delete(INSTANCE);
    shell.copy = "0";
    await drive("end");

    expect(harness.net.instances.get(TARGET)?.status).toBe("running");
    expect(computer(harness, TARGET)).toMatchObject({ deleted_at: null, moving_from: null, free_wake_until: null });
    expect(providerCalls(harness, new RegExp(`DELETE .*/instances/${TARGET}$`))).toEqual([]);
    expect(await record()).toMatchObject({
      state: "failed", sourceDeleted: true,
      error: "DAEX couldn't move Widgets: DAEX couldn't check that every file was copied. Widgets was deleted meanwhile, so DAEX kept the new computer with the files that arrived.",
    });
  });

  it("the new one: the move ends at once, and the old one works on", async () => {
    await copying();
    closeRow(TARGET);
    harness.net.instances.delete(TARGET);
    const since = clock;
    shell.copy = "0";
    await drive("end");

    expect(clock - since).toBeLessThan(MINUTE);
    expect((await record()).error).toContain("the new computer is gone.");
    undone();
    expect(onSource('rm -f "$ADE_HOME/brain.paused"')).toBeGreaterThan(0);
    expect(providerCalls(harness, new RegExp(`DELETE .*/instances/${INSTANCE}$`))).toEqual([]);
  });
});

describe("one thing at a time on a computer", () => {
  const live = (kind: string, ids: Row): void => harness.insert("cloud_jobs", {
    job_id: MOVE, kind, user_id: OWNER, state: "copying", step: "copy", params_json: "{}", facts_json: "{}", next_at: NOW + HOUR, created_at: NOW, updated_at: NOW, expires_at: NOW + DAY, ...ids,
  });
  const other = (row: Row = {}) => seedComputer(harness, { instance_id: "other12345", ...row });
  const movedFrom = (id: string) => harness.exec("update cloud_computers set moving_from = ? where instance_id = ?", id, INSTANCE);
  const claim = (): void => harness.exec("update cloud_computers set disk_reserved_at = ?, disk_confirmed_gb = disk_gb where instance_id = ?", NOW, INSTANCE);
  const ask = (action: string, body: Row, id = INSTANCE) =>
    action === "delete" ? harness.send(OWNER, "DELETE", `/cloud/instances/${id}`, body) : harness.send(OWNER, "POST", `/cloud/instances/${id}/${action}`, body);
  const GROW: Row = { cpu: 4, memory: 8, disk: 20, computerIdle: true, origin: "auto" };
  const SIXTEEN: Row = { cpu: 4, memory: 16 };
  /** A Medium with room for one more grow. */
  const seedMedium = (row: Row = {}) => {
    seedComputer(harness, { type: "default", cpu: 4, memory_gb: 8, disk_gb: 16, ...row });
    provide(harness, INSTANCE, "running", { ade_machine_key: "mk_source" }).resources = { cpu: 4, memory: 8, disk: 16 };
  };

  const appMove = () => harness.send(OWNER, "POST", "/cloud/instances", { type: "default", resources: { cpu: 4, memory: 8, disk: 48 }, requestId: "6f0e1d2c-3b4a-4c5d-8e7f-000000000001", moveFromInstanceId: INSTANCE });
  const SOURCE = { source_instance_id: INSTANCE };
  const NEW_ONE = { source_instance_id: "gone", target_instance_id: INSTANCE };

  it.each<[string, () => void, Row, string?]>([
    ["a size change of a server move's old computer", () => live("move", SOURCE), SIXTEEN],
    ["its own disk grow, while a server move copies from it", () => live("move", SOURCE), GROW],
    ["a disk grow of a server move's new computer", () => live("move", NEW_ONE), GROW],
    ["a size change while an app's own move copies from it", () => other({ moving_from: INSTANCE }), SIXTEEN],
    ["a size change of the new computer of an app's own move", () => { other(); movedFrom("other12345"); }, SIXTEEN],
    ["a size change while a server move waits for its agents", () => live("move", { ...SOURCE, step: "wait_idle" }), SIXTEEN],
    ["a disk grow while a copy of it is made", () => live("copy", SOURCE), GROW],
    ["an update while a server move copies from it", () => live("move", SOURCE), {}, "update"],
    ["an update of the new computer of an app's own move", () => { other(); movedFrom("other12345"); }, {}, "update"],
    ["a delete of a server move's old computer", () => live("move", SOURCE), {}, "delete"],
    ["a delete of a server move's new computer", () => live("move", NEW_ONE), {}, "delete"],
    ["a delete of a computer a copy is made of", () => live("copy", SOURCE), {}, "delete"],
    ["a person's Sleep of a server move's old computer", () => live("move", SOURCE), {}, "sleep"],
    ["a person's Stop of a server move's new computer", () => live("move", NEW_ONE), {}, "stop"],
  ])("refuses %s", async (_label, seed, body, action = "resize") => {
    seedMedium();
    seed();

    const response = await ask(action, body);

    expect([response.status, (await refusal(response)).code]).toEqual([409, "computer_busy"]);
    expect(providerCalls(harness, /(POST .*\/(resize|update|sleep|stop)|DELETE .*)$/)).toEqual([]);
    expect(computer(harness)).toMatchObject({ memory_gb: 8, disk_gb: 16, disk_reserved_at: null, update_state: null, deleted_at: null, status: "running" });
  });

  it.each<[string, () => void, Row, string]>([
    ["its own disk grow, while a server move waits for its agents", () => live("move", { ...SOURCE, step: "wait_idle" }), GROW, "resize"],
    ["a delete, while a server move waits for its agents", () => live("move", { ...SOURCE, step: "wait_idle" }), {}, "delete"],
    ["the delete an app's own move ends with", () => other({ moving_from: INSTANCE }), { reason: "moved" }, "delete"],
    ["a size change of a new computer whose old one is gone", () => { other({ deleted_at: NOW }); movedFrom("other12345"); }, SIXTEEN, "resize"],
  ])("lets through %s", async (_label, seed, body, action) => {
    seedMedium();
    seed();

    expect((await ask(action, body)).status).toBe(200);
  });

  it("a move makes its new computer only once a disk grow it let through is over", async () => {
    seedLarge(10);
    expect((await start()).status).toBe(201);
    claim();

    await step();
    expect([job().step, providerCalls(harness, /POST .*\/instances$/)]).toEqual(["make", []]);
    harness.exec("update cloud_computers set disk_reserved_at = null, disk_confirmed_gb = null");
    await step();
    expect(job().step).toBe("join");
  });

  it.each<[string, boolean]>([["deleted", true], ["kept, as its delete failed", false]])("a done move leaves the new computer to be resized and moved on at once, with its old one %s", async (_label, deleted) => {
    seedLarge(10);
    expect((await start()).status).toBe(201);
    await drive("join");
    await signIn();
    await drive("copy");
    shell.copy = "0";
    if (!deleted) for (let n = 0; n < 3; n += 1) harness.net.once.push({ match: new RegExp(`DELETE .*/instances/${INSTANCE}$`), reply: harness.net.reply({ error: { code: "upstream_error" } }, 502) });
    await drive("end");
    expect(await record()).toMatchObject({ state: "done", sourceDeleted: deleted });

    expect((await ask("resize", { shapeId: "c-4x16" }, TARGET)).status).toBe(200);
    expect((await harness.send(OWNER, "POST", `/cloud/instances/${TARGET}/move`, { moveId: MOVE.replace(/^./, "7"), to: "full", sizeId: "large" })).status).toBe(201);
  });

  it.each<[string, () => Promise<Response>]>([
    ["a server move", () => start()],
    ["an app's own move", () => appMove()],
  ])("%s never takes a scout's computer to the other kind, which would leave its chat behind", async (_label, send) => {
    seedLarge(10);
    harness.exec("update cloud_computers set disk_gb = 20");
    harness.insert("cloud_bot_computers", { instance_id: INSTANCE, user_id: OWNER, bot_id: "scout-1", launched: 1, created_at: NOW });

    const response = await send();

    expect([response.status, (await refusal(response)).code]).toEqual([409, "bot_move_unsupported"]);
    expect(providerCalls(harness, /POST .*\/instances$/)).toEqual([]);
  });

  it.each<[string, string, Row]>([
    ["freed", "free", { freeId: MOVE }],
    ["copied", "copy", { copyId: MOVE }],
  ])("a computer whose disk grows is not %s until that is over", async (_label, action, body) => {
    seedComputer(harness, { name: "Widgets", machine_key: "mk_source", lane_id: "lane-1", lane_name: "Widgets", lane_project_origin: "github.com/acme/widgets", lane_branch: "widgets" });
    provide(harness, INSTANCE, "running", { ade_machine_key: "mk_source" });
    claim();

    const busy = await ask(action, body);
    expect([busy.status, (await refusal(busy)).code]).toEqual([409, "computer_busy"]);
    expect(harness.rows("select job_id from cloud_jobs")).toEqual([]);

    harness.exec("update cloud_computers set disk_reserved_at = null, disk_confirmed_gb = null");
    expect((await ask(action, body)).status).toBe(201);
  });

  it("a move that starts while a disk grow reads the disk wins: the grow reserves nothing and never restarts the computer", async () => {
    seedMedium();
    harness.net.after.push({ match: new RegExp(`GET .*/instances/${INSTANCE}$`), run: () => live("move", SOURCE) });

    const response = await harness.send(OWNER, "POST", `/cloud/instances/${INSTANCE}/resize`, GROW);

    expect([response.status, (await refusal(response)).code]).toEqual([409, "computer_busy"]);
    expect(providerCalls(harness, /POST .*\/resize$/)).toEqual([]);
    expect(computer(harness)).toMatchObject({ disk_gb: 16, disk_reserved_at: null });
  });

  it.each<[string, () => Response | null, number]>([
    ["landed", () => null, 201],
    ["was refused", () => harness.net.reply({ error: { code: "invalid_request" } }, 400), 201],
    ["never answered, until the provider's list settles it", () => harness.net.reply({ error: { code: "upstream_timeout" } }, 504), 409],
  ])("a move waits for a size change on its way: one that %s", async (_label, answer, after) => {
    seedLarge(10);
    const planned = answer();
    if (planned) harness.net.once.push({ match: /POST .*\/resize$/, reply: planned });
    let during: Response | null = null;
    harness.net.after.push({ match: /POST .*\/resize$/, run: async () => { during = await start(); } });

    await harness.send(OWNER, "POST", `/cloud/instances/${INSTANCE}/resize`, { sizeId: "xlarge" });

    expect([during!.status, (await refusal(during!)).code]).toEqual([409, "computer_busy"]);
    expect((await start()).status).toBe(after);
    if (after === 201) return;
    clock += MINUTE;
    await harness.tick();
    expect((await start()).status).toBe(409);
    clock += 10 * MINUTE;
    await harness.tick();
    expect((await start()).status).toBe(201);
  });

  it.each<[string, Row, Row]>([
    ["a size change, beside a disk grow", GROW, SIXTEEN],
    ["a disk grow, beside a size change", SIXTEEN, GROW],
    ["the same disk grow again", GROW, GROW],
  ])("a refused resize leaves the computer held for the one already on its way: %s", async (_label, first, second) => {
    seedMedium();
    const held = () => { const { disk_gb, disk_reserved_at, disk_confirmed_gb } = computer(harness); return { disk_gb, disk_reserved_at, disk_confirmed_gb }; };
    const during: unknown[] = [];
    harness.net.after.push({
      match: /POST .*\/resize$/,
      run: async () => {
        during.push(held());
        clock += 1_000;
        harness.net.once.push({ match: /POST .*\/resize$/, reply: harness.net.reply({ error: { code: "invalid_request" } }, 400) });
        during.push((await ask("resize", second)).ok, held());
      },
    });

    expect((await ask("resize", first)).status).toBe(200);

    expect(during).toEqual([during[0], false, during[0]]);
    expect(during[0]).toMatchObject({ disk_reserved_at: NOW });
    expect(held()).toEqual({ disk_gb: first === GROW ? 20 : 16, disk_reserved_at: null, disk_confirmed_gb: null });
  });

  const updating = (): void => harness.exec("update cloud_computers set update_state = 'updating', update_started_at = ? where instance_id = ?", NOW, INSTANCE);

  it.each<[string, string, () => void, () => Promise<Response>, string?]>([
    ["a size change that read the computer before a move began", "update cloud_computers set disk_gb = ?, disk_reserved_at", () => live("move", SOURCE),
      () => harness.send(OWNER, "POST", `/cloud/instances/${INSTANCE}/resize`, { sizeId: "xlarge" })],
    ["a server move that read the computer before a size change began", "insert into cloud_jobs", () => claim(), () => start()],
    ["a server move that read the computer before an app's own move began", "insert into cloud_jobs", () => other({ moving_from: INSTANCE }), () => start()],
    ["an app's own move that read the computer before a size change began", "insert into cloud_computers (", () => claim(), () => appMove()],
    ["an app's own move that read the computer before a server move began", "insert into cloud_computers (", () => live("move", SOURCE), () => appMove()],
    ["an app's own move that read the computer before an update began", "insert into cloud_computers (", () => updating(), () => appMove(), "update_in_progress"],
    ["an update that read the computer before a move began", "update cloud_computers set previous_template", () => live("move", SOURCE), () => ask("update", {})],
  ])("refuses %s, at its own write", async (_label, write, other, send, code = "computer_busy") => {
    seedLarge(10);
    harness.exec("update cloud_computers set disk_gb = 20");
    harness.net.instances.get(INSTANCE)!.resources = { cpu: 4, memory: 8, disk: 20 };
    const prepare = harness.env.DB.prepare.bind(harness.env.DB);
    let raced = false;
    vi.spyOn(harness.env.DB, "prepare").mockImplementation((sql: string) => {
      if (!raced && sql.trim().startsWith(write)) {
        raced = true;
        other();
      }
      return prepare(sql);
    });

    const response = await send();

    expect(raced).toBe(true);
    expect([response.status, (await refusal(response)).code]).toEqual([409, code]);
    expect(providerCalls(harness, /POST .*\/(resize|update|instances)$/)).toEqual([]);
  });

  it.each<[string, Row, string]>([
    ["is updating", { update_state: "updating", update_started_at: NOW, update_reason: "manual" }, "update_in_progress"],
    ["grows its disk", { disk_reserved_at: NOW, disk_confirmed_gb: 44 }, "computer_busy"],
    ["is being deleted", { idle_claimed_at: NOW, idle_deleting_at: NOW }, "computer_deleting"],
    ["is being freed", { live: "free" }, "computer_busy"],
  ])("a move doesn't start on a computer that %s", async (_label, { live: kind, ...row }, code) => {
    seedLarge(10);
    if (kind) live(String(kind), { job_id: "free-job", source_instance_id: INSTANCE });
    for (const [column, value] of Object.entries(row)) harness.exec(`update cloud_computers set ${column} = ?`, value);

    const response = await start();

    expect([response.status, (await refusal(response)).code]).toEqual([409, code]);
    expect(harness.rows("select job_id from cloud_jobs where kind = 'move'")).toEqual([]);
  });
});
