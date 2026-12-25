import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { MOVE_ROOM_COMMAND, MOVE_SERVED_COMMAND, moveFitReadCommand } from "../src/cloud/computerCommands";
import type { CloudMoveRecord } from "../src/cloud/contract";
import { MACHINE_LAUNCH_MIN_VERSION_SETTING } from "../src/cloud/launches";
import { runCloudMoves } from "../src/cloud/moves";
import { createCloudProvider } from "../src/cloud/provider";
import { createComputer } from "../src/cloud/routes";
import { buildCloudHarness, computer, DAY, HOUR, INSTANCE, MINUTE, NOW, OWNER, provide, providerCalls, seedAccount, seedComputer, type Harness, type Row } from "./cloudAccountHarness";
import { mintToken } from "./jwks";

/**
 * A server move against what else can happen to its computers: a resize, an
 * update or a delete beside it, files that don't fit the new disk, a copy that
 * arrives short, and who pays while both run. The move's own steps are in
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
const drive = async (step: string) => {
  for (let tick = 0; tick < 120 && job().step !== step; tick += 1) {
    clock += 16_000;
    await runCloudMoves(harness.env, {
      provider: createCloudProvider("provider-key"),
      createComputer: (userId, provider, extras) => createComputer(harness.env, userId, provider, extras, { now: clock, waitUntil: undefined }),
    });
  }
  expect(job().step).toBe(step);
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

  it("measures the files on the awake old computer first: too many end the move with nothing on it stopped, and nothing charged for the new one", async () => {
    seedLarge(10);
    expect((await start()).status).toBe(201);
    await drive("join");
    expect(providerCalls(harness, /POST .*\/instances$/)[0]!.body).toMatchObject({ type: "default", resources: { cpu: 4, memory: 8, disk: 20 } });
    clock += 20 * MINUTE;
    await signIn();
    shell.moved = String(17 * GB);
    await drive("end");

    expect((await record()).error).toMatch(/^DAEX couldn't move Widgets: it has 17 GB of files to copy, so the move needs a 21 GB disk.* Widgets is as it was, and the new computer was deleted\.$/);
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
    // The new one's meter runs from the moment the old one went.
    expect(computer(harness, TARGET)).toMatchObject({ awake_since: oldGoneAt, free_wake_until: null });
  });

  it("an undone move never charges the new one, though its delete lands hours after a running move's free time ends", async () => {
    seedLarge(10);
    expect((await start()).status).toBe(201);
    await drive("join");
    clock += 50 * MINUTE;
    await signIn();
    shell.moved = String(30 * GB);
    harness.net.once.push({ match: new RegExp(`DELETE .*/instances/${TARGET}$`), reply: harness.net.reply({ error: { code: "upstream_error" } }, 502) });
    await drive("undo");
    clock += 5 * HOUR;
    await drive("end");

    undone();
    expect(harness.row("select coalesce(sum(metered_ms), 0) as charged, coalesce(sum(metered_milli), 0) as credits from cloud_computer_days where instance_id = ?", TARGET)).toEqual({ charged: 0, credits: 0 });
  });
});

describe("one thing at a time on a computer", () => {
  const live = (kind: string, ids: Row): void => harness.insert("cloud_jobs", {
    job_id: MOVE, kind, user_id: OWNER, state: "copying", step: "copy", params_json: "{}", facts_json: "{}", next_at: NOW + HOUR, created_at: NOW, updated_at: NOW, expires_at: NOW + DAY, ...ids,
  });
  const other = (row: Row) => seedComputer(harness, { instance_id: "other12345", ...row });
  const claim = (): void => harness.exec("update cloud_computers set disk_reserved_at = ?, disk_confirmed_gb = disk_gb where instance_id = ?", NOW, INSTANCE);
  const GROW: Row = { cpu: 4, memory: 8, disk: 24, computerIdle: true, origin: "auto" };

  it.each<[string, () => void, Row, string?]>([
    ["a size change of a server move's old computer", () => live("move", { source_instance_id: INSTANCE }), { sizeId: "medium" }],
    ["its own disk grow, while a server move copies from it", () => live("move", { source_instance_id: INSTANCE }), GROW],
    ["a disk grow of a server move's new computer", () => live("move", { source_instance_id: "gone", target_instance_id: INSTANCE }), GROW],
    ["a size change while an app's own move copies from it", () => other({ moving_from: INSTANCE }), { sizeId: "medium" }],
    ["a size change of the new computer of an app's own move", () => harness.exec("update cloud_computers set moving_from = 'other12345'"), { sizeId: "medium" }],
    ["a disk grow while a copy of it is made", () => live("copy", { source_instance_id: INSTANCE }), GROW],
    ["an update while a server move copies from it", () => live("move", { source_instance_id: INSTANCE }), {}, "update"],
    ["an update of the new computer of an app's own move", () => harness.exec("update cloud_computers set moving_from = 'other12345'"), {}, "update"],
  ])("refuses %s", async (_label, seed, body, action = "resize") => {
    seedComputer(harness, { type: "default", cpu: 2, memory_gb: 4, disk_gb: 20 });
    provide(harness).resources = { cpu: 2, memory: 4, disk: 20 };
    seed();

    const response = await harness.send(OWNER, "POST", `/cloud/instances/${INSTANCE}/${action}`, body);

    expect([response.status, (await refusal(response)).code]).toEqual([409, "computer_busy"]);
    expect(providerCalls(harness, /POST .*\/(resize|update)$/)).toEqual([]);
    expect(computer(harness)).toMatchObject({ cpu: 2, disk_gb: 20, disk_reserved_at: null, update_state: null });
  });

  it("a move that starts while a disk grow reads the disk wins: the grow reserves nothing and never restarts the computer", async () => {
    seedLarge(10);
    harness.exec("update cloud_computers set disk_gb = 20");
    harness.net.instances.get(INSTANCE)!.resources = { cpu: 4, memory: 8, disk: 20 };
    harness.net.after.push({ match: new RegExp(`GET .*/instances/${INSTANCE}$`), run: () => live("move", { source_instance_id: INSTANCE }) });

    const response = await harness.send(OWNER, "POST", `/cloud/instances/${INSTANCE}/resize`, GROW);

    expect([response.status, (await refusal(response)).code]).toEqual([409, "computer_busy"]);
    expect(providerCalls(harness, /POST .*\/resize$/)).toEqual([]);
    expect(computer(harness)).toMatchObject({ disk_gb: 20, disk_reserved_at: null });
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

  it.each<[string, string, () => void, () => Promise<Response>]>([
    ["a size change that read the computer before a move began", "update cloud_computers set disk_reserved_at", () => live("move", { source_instance_id: INSTANCE }),
      () => harness.send(OWNER, "POST", `/cloud/instances/${INSTANCE}/resize`, { sizeId: "xlarge" })],
    ["a server move that read the computer before a size change began", "insert into cloud_jobs", () => claim(), () => start()],
    ["an app's own move that read the computer before a size change began", "insert into cloud_computers (", () => claim(),
      () => harness.send(OWNER, "POST", "/cloud/instances", { type: "default", resources: { cpu: 4, memory: 8, disk: 48 }, requestId: "6f0e1d2c-3b4a-4c5d-8e7f-000000000001", moveFromInstanceId: INSTANCE })],
  ])("refuses %s, at its own write", async (_label, write, other, send) => {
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
    expect([response.status, (await refusal(response)).code]).toEqual([409, "computer_busy"]);
    expect(providerCalls(harness, /POST .*\/(resize|instances)$/)).toEqual([]);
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
