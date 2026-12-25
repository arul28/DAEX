import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { MOVE_RECEIVED_COMMAND, MOVE_ROOM_COMMAND, MOVE_SERVED_COMMAND, moveFitReadCommand } from "../src/cloud/computerCommands";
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
/** What the computers' shells print: the copy's exit code, the files' bytes on the old one, the free bytes on the new one, what the old one sent, how much the new one unpacked. */
let shell: { copy: string; moved: string; room: string; served: string | null; received: string | null };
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
  shell = { copy: "", moved: String(8 * GB), room: String(18 * GB), served: null, received: null };
  harness.net.hooks.exec = (id, command) => {
    ran.push({ id, command });
    const say = (stdout: string) => ({ exit_code: 0, stdout });
    if (command === moveFitReadCommand(MOVE)) return say(id === INSTANCE ? shell.moved : "");
    if (command === MOVE_ROOM_COMMAND) return say(id === TARGET ? shell.room : "");
    if (command === MOVE_SERVED_COMMAND && shell.served != null) return say(shell.served);
    if (command === MOVE_RECEIVED_COMMAND && shell.received != null) return say(shell.received);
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
  it.each<[string, number | null, number, RegExp | null]>([
    ["10 GB of files and 20 GB of Docker's, browsers and agent programs", 10, NOW - HOUR, null],
    ["18 GB of files", 18, NOW - HOUR, /\b18 GB.*\b22 GB.*\b20 GB/],
    ["no measure of its disk", null, NOW, /\b48 GB.*\b20 GB/],
    ["a measure from two days of work ago", 10, NOW - 2 * DAY, /\b48 GB.*\b20 GB/],
  ])("a 48 GB Large with %s to a 20 GB Medium", async (_label, files, measuredAt, said) => {
    seedLarge(files, measuredAt);

    const response = await start();

    expect(response.status).toBe(said ? 403 : 201);
    if (!said) return;
    const error = await refusal(response);
    expect(error.code).toBe("disk_limit");
    // What the disk needs and what the size holds.
    expect(error.message).toMatch(said);
    expect(harness.rows("select job_id from cloud_jobs")).toEqual([]);
  });

  it.each<[string, number, number, RegExp]>([
    ["more than the size's disk holds", 17, 18, /\b17 GB.*\b21 GB.*\b20 GB/],
    // 4 GB of the disk are the new computer's own already, so 15 GB would need this same size: it names what was short instead.
    ["fewer than its disk, but more than is free on it", 15, 16, /\b15 GB.*\b21 GB.*\b20 GB/],
  ])("measures the files on the awake old computer first: %s ends the move with nothing on it stopped, and nothing charged for the new one", async (_label, files, free, needs) => {
    seedLarge(10);
    expect((await start()).status).toBe(201);
    await drive("join");
    expect(providerCalls(harness, /POST .*\/instances$/)[0]!.body).toMatchObject({ type: "default", resources: { cpu: 4, memory: 8, disk: 20 } });
    clock += 20 * MINUTE;
    await signIn();
    Object.assign(shell, { moved: String(files * GB), room: String(free * GB) });
    await drive("end");

    expect((await record()).error).toMatch(needs);
    undone();
    // Its agents worked on through the check: no save stopped them, and its ADE was never paused.
    expect([onSource("ade cloud prepare-stop"), onSource("brain.paused")]).toEqual([0, 0]);
    const days = harness.row("select sum(metered_ms) as metered, sum(free_ms) as free from cloud_computer_days where instance_id = ?", TARGET);
    expect(days.metered).toBe(0);
    expect(days.free).toBeGreaterThan(20 * MINUTE);
  });
});

describe("a move's copy", () => {
  it.each<[string, string, string?]>([
    ["fewer files arrived than were sent", '{"entries":4,"code":0,"errors":[]}'],
    ["the old computer's tar was killed", '{"entries":3,"code":137,"errors":[]}'],
    // The person has to know which files: they are theirs to open up or delete.
    ["the old computer couldn't read some", '{"entries":3,"code":2,"errors":["tar: ./app/pgdata: Cannot open: Permission denied","tar: Exiting with failure status due to previous errors"]}', "./app/pgdata"],
    ["the old computer never says what it sent", ""],
  ])("unpacked with exit 0, but %s: the old computer is kept", async (_label, served, names = "") => {
    seedLarge(10);
    expect((await start()).status).toBe(201);
    await drive("join");
    await signIn();
    await drive("copy");
    Object.assign(shell, { copy: "0", served });
    await drive("end");

    const failed = await record();
    expect(failed.state).toBe("failed");
    expect(failed.error).toContain(names);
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
    expect(await record()).toMatchObject({ state: "done", sourceDeleted: true });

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

  it("the day's settle just as the old one goes keeps the new one's free time of both days", async () => {
    clock = Date.parse("2026-11-10T02:05:00Z");
    const [made, until] = [Date.parse("2026-11-09T23:30:00Z"), Date.parse("2026-11-10T02:30:00Z")];
    seedLarge(10, clock - HOUR);
    seedComputer(harness, { instance_id: TARGET, cpu: 4, memory_gb: 8, multiplier_milli: 1000, created_at: made, status_changed_at: made, moving_from: INSTANCE, awake_since: until, free_wake_started_at: made, free_wake_until: until });
    provide(harness, TARGET);
    harness.insert("cloud_jobs", {
      job_id: MOVE, kind: "move", user_id: OWNER, source_instance_id: INSTANCE, source_name: "Widgets", target_instance_id: TARGET, state: "finishing", step: "delete_source", params_json: '{"to":"standard"}', facts_json: "{}",
      next_at: clock, created_at: made, updated_at: clock, expires_at: clock + DAY,
    });
    billed("2026-11-09", 30);
    // The minute's settle lands between the move's read of the new computer and its write.
    const { prepare, batch } = harness.env.DB;
    let settle = 0;
    vi.spyOn(harness.env.DB, "prepare").mockImplementation((sql: string) => {
      if (settle === 0 && /free_wake_started_at = null/.test(sql) && !/deleted_at/.test(sql)) settle = 1;
      return prepare.call(harness.env.DB, sql);
    });
    vi.spyOn(harness.env.DB, "batch").mockImplementation(async (statements) => {
      if (settle === 1) {
        settle = 2;
        await harness.tick();
      }
      return await batch.call(harness.env.DB, statements);
    });

    await step();

    expect(settle).toBe(2);
    expect(harness.rows("select day, free_ms, metered_ms from cloud_computer_days where instance_id = ? order by day", TARGET)).toEqual([
      { day: "2026-11-09", free_ms: 30 * MINUTE, metered_ms: 0 }, { day: "2026-11-10", free_ms: clock - Date.parse("2026-11-10T00:00:00Z"), metered_ms: 0 },
    ]);
    expect(computer(harness, TARGET)).toMatchObject({ awake_since: clock, free_wake_started_at: null, free_wake_until: null });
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

  it.each<[string, () => unknown]>([
    ["off the account", () => closeRow(INSTANCE)],
    // The restart empties the new one's /tmp: the pull starts over against the old one's gone server and counts 0, beside the files the first one unpacked.
    ["off the account, once the new one restarted mid-copy", async () => { shell.copy = "not_started"; await step(); await step(); shell.received = "0\n"; closeRow(INSTANCE); }],
    ["at the provider, its row still open", () => undefined],
    // Not known to be gone isn't the same as still there: nothing is deleted before the provider says.
    ["at the provider, which can't say so at first", () => { for (let n = 0; n < 2; n += 1) harness.net.once.push({ match: new RegExp(`GET .*/instances/${INSTANCE}$`), reply: harness.net.reply({ error: { code: "upstream_error" } }, 503) }); }],
  ])("the old one, %s: the new one holds the only copy, so the failed move keeps it", async (_label, seed) => {
    await copying();
    await seed();
    harness.net.instances.delete(INSTANCE);
    shell.copy = "0";
    await drive("end");

    expect(harness.net.instances.get(TARGET)?.status).toBe("running");
    expect(computer(harness, TARGET)).toMatchObject({ deleted_at: null, moving_from: null, free_wake_until: null });
    expect(providerCalls(harness, new RegExp(`DELETE .*/instances/${TARGET}$`))).toEqual([]);
    const failed = await record();
    expect(failed).toMatchObject({ state: "failed", sourceDeleted: true });
    expect(failed.error).not.toContain("as it was");
  });

  it("the old one before any file arrived: the empty new one goes too, and nothing is charged for it", async () => {
    await copying();
    closeRow(INSTANCE);
    harness.net.instances.delete(INSTANCE);
    Object.assign(shell, { copy: "2", received: "0\n" });
    await drive("end");

    expect(harness.net.instances.has(TARGET)).toBe(false);
    expect(computer(harness, TARGET).deleted_at).not.toBeNull();
    expect(harness.row("select sum(metered_ms) as ms from cloud_computer_days where instance_id = ?", TARGET).ms).toBe(0);
    expect((await record()).error).not.toContain("as it was");
  });

  it("the old one, by a delete on its way as the move fails: the undo waits for its end before it touches the new one", async () => {
    await copying();
    harness.exec("update cloud_computers set idle_deleting_at = ? where instance_id = ?", clock, INSTANCE);
    shell.copy = "2";
    await drive("undo");
    clock += 2 * MINUTE;
    await step();
    expect([job().step, harness.net.instances.get(TARGET)?.status]).toEqual(["undo", "running"]);

    closeRow(INSTANCE);
    harness.net.instances.delete(INSTANCE);
    await drive("end");

    expect(harness.net.instances.get(TARGET)?.status).toBe("running");
    expect(await record()).toMatchObject({ state: "failed", sourceDeleted: true });
  });

  it("neither, but the provider never says so: the old one works on at once, and after the last try both stay, free of the move", async () => {
    await copying();
    for (let n = 0; n < 9; n += 1) harness.net.once.push({ match: new RegExp(`GET .*/instances/${INSTANCE}$`), reply: harness.net.reply({ error: { code: "upstream_error" } }, 503) });
    shell.copy = "2";
    await drive("undo");
    expect(onSource('rm -f "$ADE_HOME/brain.paused"')).toBe(1);
    expect(computer(harness, TARGET).moving_from).toBe(INSTANCE);

    harness.exec("update cloud_jobs set attempts = 29");
    clock += 2 * MINUTE;
    await step();

    expect(job().step).toBe("end");
    expect(harness.net.instances.get(TARGET)?.status).toBe("running");
    // A computer like any other from here, that is charged for.
    expect(computer(harness, TARGET)).toMatchObject({ deleted_at: null, moving_from: null, free_wake_until: null });
    expect(computer(harness)).toMatchObject({ deleted_at: null, status: "running" });
    const failed = await record();
    expect(failed.state).toBe("failed");
    expect(failed.error).not.toContain("was deleted");
  });

  it("the new one: the move ends at once, and the old one works on", async () => {
    await copying();
    closeRow(TARGET);
    harness.net.instances.delete(TARGET);
    const since = clock;
    shell.copy = "0";
    await drive("end");

    expect(clock - since).toBeLessThan(MINUTE);
    expect((await record()).state).toBe("failed");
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

  it("an app's own move that never closed its old computer says where the chats are now, also when the provider lost that computer", async () => {
    const chatsLiveOn = async () => (await (await harness.send(OWNER, "GET", "/cloud/instances")).json() as { data: Array<{ id: string; runnerChatInstanceIds?: string[] }> })
      .data.find((row) => row.id === "borrowed123")?.runnerChatInstanceIds?.sort();
    seedMedium({ machine_key: "mk_source", created_at: NOW - DAY });
    seedComputer(harness, { instance_id: TARGET, machine_key: "mk_target", moving_from: INSTANCE, created_at: NOW - 3 * HOUR });
    provide(harness, TARGET);
    other({ instance_id: "borrowed123", created_at: NOW - DAY });
    provide(harness, "borrowed123");
    harness.insert("cloud_chat_runners", { user_id: OWNER, chat_id: "chat-1", instance_id: "borrowed123", created_at: NOW });
    const save = (chatId: string) => harness.insert("cloud_chat_copies", { user_id: OWNER, machine_key: "mk_source", chat_id: chatId, instance_id: INSTANCE, r2_key: `chats/u/${chatId}`, last_activity_at: NOW - HOUR, updated_at: NOW });
    save("chat-1");
    expect(await chatsLiveOn()).toEqual([INSTANCE]);

    // A server's move that failed left its lane on the old computer: nothing took its place.
    live("move", { source_instance_id: INSTANCE, target_instance_id: TARGET, state: "failed", step: "end" });
    await harness.tick();
    expect([computer(harness, TARGET).moving_from, await chatsLiveOn()]).toEqual([null, [INSTANCE]]);
    harness.exec("delete from cloud_jobs");
    harness.exec("update cloud_computers set moving_from = ? where instance_id = ?", INSTANCE, TARGET);
    clock += 16 * MINUTE;
    await harness.tick();
    expect(computer(harness, TARGET).moving_from).toBeNull();
    expect(await chatsLiveOn()).toEqual([INSTANCE, TARGET].sort());

    // The other end: the provider lost the old computer while the move still ran, with a delete it never read.
    harness.exec("delete from cloud_computer_moves");
    harness.exec("update cloud_computers set moving_from = ?, created_at = ? where instance_id = ?", INSTANCE, NOW, TARGET);
    save("chat-2");
    const setDeleted = async (deleted: boolean) => await (await harness.send(OWNER, "POST", "/cloud/chats/mk_source/edits", { sessionIds: ["chat-2"], edit: { deleted } })).json();
    expect(await setDeleted(true)).toEqual({ ok: true, sessionIds: ["chat-2"] });
    // The app could not delete it before that: the delete is for both, and one undo takes it back.
    harness.net.once.push({ match: new RegExp(`DELETE .*/instances/${INSTANCE}$`), reply: harness.net.reply({ error: { code: "upstream_error" } }, 502) });
    expect((await ask("delete", { reason: "moved" })).status).toBeGreaterThanOrEqual(500);
    expect(harness.rows("select machine_key from cloud_session_edits where session_id = 'chat-2' order by machine_key")).toEqual([{ machine_key: "mk_source" }, { machine_key: "mk_target" }]);
    harness.net.instances.delete(INSTANCE);
    await harness.tick();
    expect(computer(harness).deleted_at).not.toBeNull();
    expect(await chatsLiveOn()).toEqual([TARGET]);
    expect(await setDeleted(false)).toEqual({ ok: true, sessionIds: ["chat-2"] });
  });

  it.each<["deleted" | "freed" | "lost", string]>([
    ["deleted", TARGET], ["freed", TARGET], ["lost", TARGET], ["deleted", "later123"], ["freed", "later123"],
  ])("after a size change that left both computers, each chat goes with the one it works on (the old one is %s, the new one is %s)", async (end, holder) => {
    seedMedium({ machine_key: "mk_source", lane_id: "lane-1", lane_name: "Widgets", lane_project_origin: "github.com/acme/widgets", lane_branch: "widgets", created_at: NOW - DAY });
    seedComputer(harness, { instance_id: TARGET, machine_key: "mk_target", lane_id: "lane-1", moving_from: INSTANCE, created_at: NOW - 3 * HOUR });
    provide(harness, TARGET);
    // One chat went along; the other started on the old computer after the change, in a new lane.
    for (const [chatId, borrowed, laneId, workedAt] of [["went-along", "borrowed1", "lane-1", NOW - HOUR], ["stayed", "borrowed2", "lane-2", NOW + HOUR]] as const) {
      other({ instance_id: borrowed, created_at: NOW - DAY });
      provide(harness, borrowed);
      harness.insert("cloud_chat_runners", { user_id: OWNER, chat_id: chatId, instance_id: borrowed, created_at: NOW });
      harness.insert("cloud_chat_copies", { user_id: OWNER, machine_key: "mk_source", chat_id: chatId, instance_id: INSTANCE, lane_id: laneId, r2_key: `chats/u/${chatId}`, last_activity_at: workedAt, updated_at: NOW });
    }
    const edits = async (sessionId: string, deleted: boolean) => await (await harness.send(OWNER, "POST", "/cloud/chats/mk_source/edits", { sessionIds: [sessionId], edit: { deleted } })).json();
    const borrowedLeft = () => ["borrowed1", "borrowed2"].filter((id) => computer(harness, id).deleted_at == null);
    await harness.tick();
    // The server writes a settle on the saved copy: that is no work on the old computer.
    expect((await harness.send(OWNER, "POST", "/cloud/chats/mk_source/settle", { chatIds: ["went-along"], settled: true })).status).toBe(200);
    harness.insert("cloud_session_edits", { user_id: OWNER, machine_key: "mk_source", session_id: "went-along", title_sealed: "older", pinned: 1, settled_at: NOW, updated_at: NOW });
    harness.insert("cloud_session_edits", { user_id: OWNER, machine_key: "mk_source", session_id: "stayed", pinned: 1, updated_at: NOW });
    harness.insert("cloud_session_edits", { user_id: OWNER, machine_key: "mk_source", session_id: "stayed-agent", deleted_at: NOW, deleted_with: "stayed", updated_at: NOW });
    harness.insert("cloud_session_edits", { user_id: OWNER, machine_key: "mk_source", session_id: "agent", deleted_at: NOW, taken_at: NOW, updated_at: NOW });
    const goTarget = () => {
      harness.exec("update cloud_computers set deleted_at = ?, lane_id = null where instance_id = ?", clock, TARGET);
      harness.net.instances.delete(TARGET);
    };
    if (holder !== TARGET) {
      // The new computer changed its size too, and went.
      other({ instance_id: holder, machine_key: "mk_later", lane_id: "lane-1", created_at: NOW });
      provide(harness, holder);
      harness.insert("cloud_computer_moves", { source_instance_id: TARGET, target_instance_id: holder, user_id: OWNER, created_at: clock + HOUR });
      // And once more, to a computer that is only reserved: nothing took a place there.
      other({ instance_id: "pending:next", machine_key: null, moving_from: INSTANCE, created_at: clock });
      if (end === "deleted") goTarget();
    }
    // A later change waits on the new computer, for the same chat; and a delete of a subagent with its chat, which the old one was told to delete itself.
    const { machine_key } = computer(harness, holder);
    harness.insert("cloud_session_edits", { user_id: OWNER, machine_key, session_id: "went-along", title_sealed: "newer", pinned: 0, snoozed_until: 0, updated_at: NOW + 1 });
    harness.insert("cloud_session_edits", { user_id: OWNER, machine_key, session_id: "agent", deleted_at: NOW, deleted_with: "its-chat", other_project: 1, updated_at: NOW });

    if (end === "lost") {
      harness.net.instances.delete(INSTANCE);
      await harness.tick();
    } else expect((await ask("delete", end === "freed" ? { keepLane: { branchRef: "widgets" } } : { reason: "user" })).status).toBe(200);
    expect(computer(harness).deleted_at).not.toBeNull();
    // Deleted by the person, the old one takes what stayed with it. The new one has saved nothing yet: its chats are still listed, and still have what they borrowed.
    const stays = end === "deleted" ? [] : ["stayed"];
    expect(harness.rows("select session_id, machine_key from cloud_session_edits order by session_id")).toEqual([
      { session_id: "agent", machine_key },
      ...stays.flatMap((id) => [{ session_id: id, machine_key: "mk_source" }, { session_id: `${id}-agent`, machine_key: "mk_source" }]),
      { session_id: "went-along", machine_key },
    ]);
    // Of each word the newer one, and what only one of them says.
    expect(harness.row("select title_sealed, pinned, snoozed_until, settled_at from cloud_session_edits where session_id = 'went-along'"))
      .toEqual({ title_sealed: "newer\nolder", pinned: 0, snoozed_until: 0, settled_at: NOW });
    expect(harness.row("select deleted_with, other_project, taken_at from cloud_session_edits where session_id = 'agent'")).toEqual({ deleted_with: null, other_project: null, taken_at: NOW });
    expect(harness.rows<{ chat_id: string }>("select chat_id from cloud_chat_copies order by chat_id").map((row) => row.chat_id)).toEqual([...stays, "went-along"]);
    expect(borrowedLeft()).toEqual(end === "deleted" ? ["borrowed1"] : ["borrowed1", "borrowed2"]);
    expect(harness.rows("select target_instance_id from cloud_computer_moves where source_instance_id = ?", INSTANCE)).toEqual([{ target_instance_id: TARGET }]);
    // Only what the new computer took along goes on there.
    expect([(await edits("went-along", true) as { ok: boolean }).ok, (await edits("stayed", true) as { error?: { code: string } }).error?.code]).toEqual([true, "computer_gone"]);
    await edits("went-along", false);

    if (holder !== TARGET && end !== "deleted") goTarget();
    expect((await ask("delete", { reason: "user" }, holder)).status).toBe(200);
    expect(borrowedLeft()).toEqual(end === "deleted" ? [] : ["borrowed2"]);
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
    // Changed while its files are copied: the new computer has the chat from here on, whether the old one goes or not. A
    // delete is also for an old one that stays, which has the chat on its disk.
    harness.insert("cloud_session_edits", { user_id: OWNER, machine_key: "mk_source", session_id: "chat-1", pinned: 1, updated_at: NOW });
    harness.insert("cloud_session_edits", { user_id: OWNER, machine_key: "mk_source", session_id: "chat-2", pinned: 1, deleted_at: NOW, updated_at: NOW });
    shell.copy = "0";
    if (!deleted) for (let n = 0; n < 3; n += 1) harness.net.once.push({ match: new RegExp(`DELETE .*/instances/${INSTANCE}$`), reply: harness.net.reply({ error: { code: "upstream_error" } }, 502) });
    await drive("end");
    expect(await record()).toMatchObject({ state: "done", sourceDeleted: deleted });
    expect(harness.rows("select session_id, machine_key, pinned, deleted_at from cloud_session_edits order by session_id, machine_key")).toEqual([
      { session_id: "chat-1", machine_key: "mk_target", pinned: 1, deleted_at: null },
      ...(deleted ? [] : [{ session_id: "chat-2", machine_key: "mk_source", pinned: null, deleted_at: NOW }]),
      { session_id: "chat-2", machine_key: "mk_target", pinned: 1, deleted_at: NOW },
    ]);
    expect(ran.filter((entry) => entry.id === TARGET && entry.command.includes("ade cloud messages drain"))).not.toEqual([]);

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

  it.each<[string, Row, Row, boolean]>([
    ["a refused size change, beside a disk grow", GROW, SIXTEEN, false],
    ["a size change that lands, beside a disk grow", GROW, SIXTEEN, true],
    ["a refused disk grow, beside a size change", SIXTEEN, GROW, false],
    ["the same disk grow again, refused", GROW, GROW, false],
  ])("a second resize leaves the computer held for the one already on its way: %s", async (_label, first, second, lands) => {
    seedMedium();
    const held = () => { const { disk_gb, disk_reserved_at, disk_confirmed_gb } = computer(harness); return { disk_gb, disk_reserved_at, disk_confirmed_gb }; };
    const during: unknown[] = [];
    harness.net.after.push({
      match: /POST .*\/resize$/,
      run: async () => {
        during.push(held());
        clock += 1_000;
        if (!lands) harness.net.once.push({ match: /POST .*\/resize$/, reply: harness.net.reply({ error: { code: "invalid_request" } }, 400) });
        during.push((await ask("resize", second)).ok, held());
      },
    });

    expect((await ask("resize", first)).status).toBe(200);

    expect(during).toEqual([during[0], lands, during[0]]);
    expect(during[0]).toMatchObject({ disk_reserved_at: NOW });
    expect(held()).toEqual({ disk_gb: first === GROW ? 20 : 16, disk_reserved_at: null, disk_confirmed_gb: null });
  });

  it.each<[string, Row, Row, boolean, boolean?]>([
    ["a refused size change, after a disk grow", GROW, SIXTEEN, false],
    ["a size change that lands, after a disk grow", GROW, SIXTEEN, true],
    ["a refused disk grow, after a size change", SIXTEEN, GROW, false],
    ["a refused size change, after a refused disk grow", GROW, SIXTEEN, false, true],
    ["a size change that lands, after a refused disk grow", GROW, SIXTEEN, true, true],
    ["a refused disk grow, after a refused size change", SIXTEEN, GROW, false, true],
  ])("a resize never brings back the claim of one that finished meanwhile: %s", async (_label, first, second, lands, firstRefused = false) => {
    seedMedium();
    const refuseNext = () => harness.net.once.push({ match: /POST .*\/resize$/, reply: harness.net.reply({ error: { code: "invalid_request" } }, 400) });
    if (firstRefused) refuseNext();
    let finished: Promise<Response> | null = null;
    let followed: Promise<Response> | null = null;
    await new Promise<void>((bothDone) => {
      harness.net.after.push({
        match: /POST .*\/resize$/,
        run: () => new Promise<void>((letFirstFinish) => {
          clock += 1_000;
          if (!lands) refuseNext();
          harness.net.after.push({ match: /POST .*\/resize$/, run: async () => { letFirstFinish(); await finished; } });
          followed = ask("resize", second);
          void followed.then(() => bothDone());
        }),
      });
      finished = ask("resize", first);
    });

    expect([(await finished!).ok, (await followed!).ok]).toEqual([!firstRefused, lands]);
    const sixteen = (second === SIXTEEN && lands) || (first === SIXTEEN && !firstRefused);
    expect(computer(harness)).toMatchObject({ disk_gb: first === GROW && !firstRefused ? 20 : 16, memory_gb: sixteen ? 16 : 8, disk_reserved_at: null, disk_confirmed_gb: null });
  });

  const updating = (): void => harness.exec("update cloud_computers set update_state = 'updating', update_started_at = ? where instance_id = ?", NOW, INSTANCE);

  /** The delete of a lane's move from its saved copy: only while the computer rests with every lane saved. */
  const deleteSaved = () => {
    harness.exec("update cloud_computers set status = 'sleeping', awake_since = null, backup_rest_at = ?, backup_report_state = 'current' where instance_id = ?", NOW - HOUR, INSTANCE);
    harness.net.instances.get(INSTANCE)!.status = "sleeping";
    return ask("delete", { onlyIfRestedAt: NOW - HOUR });
  };
  const deleting = (): void => harness.exec("update cloud_computers set idle_deleting_at = ? where instance_id = ?", NOW, INSTANCE);

  it.each<[string, string, () => void, () => Promise<Response>, string?]>([
    ["a size change that read the computer before a move began", "update cloud_computers set disk_gb = ?, disk_reserved_at", () => live("move", SOURCE),
      () => harness.send(OWNER, "POST", `/cloud/instances/${INSTANCE}/resize`, { sizeId: "xlarge" })],
    ["a server move that read the computer before a size change began", "insert into cloud_jobs", () => claim(), () => start()],
    ["a server move that read the computer before an app's own move began", "insert into cloud_jobs", () => other({ moving_from: INSTANCE }), () => start()],
    ["an app's own move that read the computer before a size change began", "insert into cloud_computers (", () => claim(), () => appMove()],
    ["an app's own move that read the computer before a server move began", "insert into cloud_computers (", () => live("move", SOURCE), () => appMove()],
    ["an app's own move that read the computer before an update began", "insert into cloud_computers (", () => updating(), () => appMove(), "update_in_progress"],
    ["a server move that read the computer before a delete began", "insert into cloud_jobs", () => deleting(), () => start(), "computer_deleting"],
    ["an app's own move that read the computer before a delete began", "insert into cloud_computers (", () => deleting(), () => appMove(), "computer_deleting"],
    ["a delete that read the computer before a move began", "update cloud_computers set idle_deleting_at", () => live("move", SOURCE), () => ask("delete", {})],
    ["a delete that read the computer before a failed move's undo was over", "update cloud_computers set idle_deleting_at", () => live("move", { ...SOURCE, state: "failed", step: "undo" }), () => ask("delete", {})],
    ["a delete that read the computer before the idle cleanup's own began", "update cloud_computers set idle_deleting_at", () => harness.exec("update cloud_computers set idle_deleting_at = ?", NOW - 1), () => ask("delete", {}), "computer_deleting"],
    ["a delete from the saved copy that read the computer before a move began", "update cloud_computers set idle_deleting_at", () => live("move", SOURCE), () => deleteSaved()],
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
    expect(providerCalls(harness, /(POST .*\/(resize|update|instances)|DELETE .*)$/)).toEqual([]);
  });

  it.each<[string, number, string]>([
    ["is being deleted while its delete may still run", 19, "deleting"],
    ["is what it was once the delete's request died", 21, "awake"],
  ])("a computer %s", async (_label, minutes, state) => {
    harness.env.CLOUD_CHAT_MASTER_KEY = Buffer.alloc(32, 7).toString("base64");
    seedMedium({ lane_id: "5b7c2f4e-9a51-4d0e-8c1a-3f6b2d9e7a10", lane_project_origin: "github.com/acme/widgets", idle_deleting_at: NOW - minutes * MINUTE });

    const overview = await (await harness.send(OWNER, "GET", `/cloud/projects/overview?origin=${encodeURIComponent("https://github.com/acme/widgets")}`)).json();

    expect(overview).toMatchObject({ lanes: [{ computer: { state } }] });
  });

  it.each<[string, string, () => void]>([
    ["a borrowed computer's delete can't be written down", "mac_delete_after_save_at", () => harness.insert("cloud_chat_runners", { instance_id: INSTANCE, user_id: OWNER, chat_id: "chat-1", created_at: NOW })],
    ["its lane's mark can't be taken back", "lane_keep_reason", () => harness.exec("update cloud_computers set lane_keep_reason = 'freed'")],
  ])("a delete gives the computer back when %s", async (_label, column, seed) => {
    seedMedium();
    seed();
    harness.exec(`create trigger down before update of ${column} on cloud_computers begin select raise(abort, 'down'); end`);

    await expect(ask("delete", {})).rejects.toThrow("down");

    expect(computer(harness)).toMatchObject({ deleted_at: null, idle_deleting_at: null, mac_delete_after_save_at: null });
    harness.exec("drop trigger down");
    expect((await ask("delete", {})).ok).toBe(true);
  });

  it("a move waits for a delete on its way, and starts once the provider refused it", async () => {
    seedLarge(10);
    let during: Response | null = null;
    harness.net.once.push({ match: new RegExp(`DELETE .*/instances/${INSTANCE}$`), reply: harness.net.reply({ error: { code: "upstream_error" } }, 502) });
    harness.net.after.push({ match: new RegExp(`DELETE .*/instances/${INSTANCE}$`), run: async () => { during = await start(); } });

    expect((await ask("delete", {})).ok).toBe(false);

    expect([during!.status, (await refusal(during!)).code]).toEqual([409, "computer_deleting"]);
    expect((await start()).status).toBe(201);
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
