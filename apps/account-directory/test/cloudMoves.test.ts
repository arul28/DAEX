import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { runCloudAutomations } from "../src/cloud/automations";
import {
  CLOUD_SCOUTS_TO_TAKE_FILE, DRAIN_MESSAGES_DETACHED_COMMAND, MOVE_RECEIVED_COMMAND, MOVE_ROOM_COMMAND, MOVE_SERVED_COMMAND, MOVE_SERVE_PORT, moveArchiveUrl, moveFitReadCommand, moveFitStartCommand, pauseAndServeHomeCommand,
  receiveHomeOnceCommand,
} from "../src/cloud/computerCommands";
import { CLOUD_BOT_LAUNCH_MIN_VERSION_SETTING, type CloudInstance, type CloudMoveRecord } from "../src/cloud/contract";
import { runCloudMinuteCron } from "../src/cloud/cron";
import { runIdleCleanup } from "../src/cloud/idleCleanup";
import { failUnjoinedLaunches, MACHINE_LAUNCH_MIN_VERSION_SETTING } from "../src/cloud/launches";
import { MOVE_HOLDS_MESSAGES_SQL, runCloudMoves } from "../src/cloud/moves";
import { runPlanCleanupPicks } from "../src/cloud/planCleanup";
import { createCloudProvider } from "../src/cloud/provider";
import { createComputer } from "../src/cloud/routes";
import { buildCloudHarness, computer, DAY, HOUR, INSTANCE, MINUTE, NOW, OWNER, provide, providerCalls, savedAll, seedAccount, seedComputer, type Harness, type Row } from "./cloudAccountHarness";
import { mintToken } from "./jwks";
import { memoryBucket } from "./memoryBucket";
import { cloudMovedFilesGb, cloudMoveFit } from "../../desktop/src/shared/cloudMoveFit";

/**
 * A server move against what else can happen to its computers: a resize, an
 * update, a rest or a delete beside it, files that don't fit the new disk, a copy
 * that arrives short, a computer gone mid-copy, and who pays while both run. The move's own steps are in
 * `cloudAccount.test.ts`, and the commands it runs for a Scout in
 * `scoutMoveCommands.test.ts`.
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
    // The save before a person's delete is the harness's (`hooks.brain`).
    if (command.includes("--for-delete") || /ade cloud save-for-rest[^\n]*$/.test(command) && !command.includes("/tmp/ade-move")) return null;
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
/** A chat of the old computer that takes messages from the person's apps. */
const openChat = (chatId = "chat-1") => {
  Object.assign(harness.env, { CLOUD_CHAT_MASTER_KEY: Buffer.alloc(32, 9).toString("base64"), CLOUD_CHATS: memoryBucket() });
  harness.insert("cloud_chat_copies", { user_id: OWNER, machine_key: "mk_source", chat_id: chatId, instance_id: INSTANCE, r2_key: `chats/${chatId}`, updated_at: NOW });
};
/** What the person hears of a message sent to the chat's old address: where it waits, or why it wasn't taken. `more`: an agent's ask. */
const say = async (messageId: string, more: Row = {}, chatId = "chat-1") => {
  const answer = (await (await harness.send(OWNER, "POST", `/cloud/chats/mk_source/${chatId}/messages`, { messageId, text: "go on", ...more })).json()) as { wake?: { state: string }; error?: { code: string } };
  return answer.error?.code ?? answer.wake?.state;
};
/** The messages a computer is given to send. */
const given = async (id: string) =>
  ((await (await harness.send(OWNER, "GET", `/cloud/instances/${id}/messages`)).json()) as { messages: Array<{ messageId: string }> }).messages.map((message) => message.messageId);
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
    const { data } = (await (await harness.send(OWNER, "GET", "/cloud/instances")).json()) as { data: CloudInstance[] };
    const shown = data.find((entry) => entry.id === INSTANCE)!;

    const response = await start();

    expect(response.status).toBe(said ? 403 : 201);
    // The apps' size picker says the same from the same list, before anyone clicks. Only the server knows how old is too old.
    const stale = files != null && NOW - measuredAt > DAY;
    expect(cloudMoveFit({ diskGb: shown.resources?.disk, maxGb: 20, movedGb: cloudMovedFilesGb(shown.diskUsage) }).fits).toBe(stale || !said);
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
    seedComputer(harness, { instance_id: TARGET, machine_key: "mk_target", cpu: 4, memory_gb: 8, multiplier_milli: 1000, created_at: made, status_changed_at: made, moving_from: INSTANCE, awake_since: until, free_wake_started_at: made, free_wake_until: until });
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

  it.each([["copying", "failed"], ["joining", "cancelled"]])("the old one before any file arrived, while %s: the empty new one goes too, and nothing is charged for it", async (during, state) => {
    if (during === "copying") await copying();
    else {
      seedLarge(10);
      expect((await start()).status).toBe(201);
      await drive("join");
    }
    closeRow(INSTANCE);
    harness.net.instances.delete(INSTANCE);
    Object.assign(shell, { copy: "2", received: "0\n" });
    if (state === "cancelled") expect((await harness.send(OWNER, "DELETE", `/cloud/moves/${MOVE}`)).status).toBe(200);
    await drive("end");

    expect(harness.net.instances.has(TARGET)).toBe(false);
    expect(computer(harness, TARGET).deleted_at).not.toBeNull();
    expect(harness.row("select coalesce(sum(metered_ms), 0) as ms from cloud_computer_days where instance_id = ?", TARGET).ms).toBe(0);
    const ended = await record();
    expect([ended.state, ended.error == null]).toEqual([state, state === "cancelled"]);
    expect(ended.message).not.toContain("as it was");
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
    openChat();
    await drive("undo");
    expect(onSource('rm -f "$ADE_HOME/brain.paused"')).toBe(1);
    expect([await say("m-1"), await given(INSTANCE)]).toEqual(["awake", ["m-1"]]);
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
    ["a disk grow while a failed move is still undone", () => live("move", { ...SOURCE, state: "failed", step: "undo" }), GROW],
    ["an update while a server move copies from it", () => live("move", SOURCE), {}, "update"],
    ["an update of the new computer of an app's own move", () => { other(); movedFrom("other12345"); }, {}, "update"],
    ["a delete of a server move's old computer", () => live("move", SOURCE), {}, "delete"],
    ["a delete of a server move's new computer", () => live("move", NEW_ONE), {}, "delete"],
    ["a delete of a computer a copy is made of", () => live("copy", SOURCE), {}, "delete"],
    ["a person's Sleep of a server move's old computer", () => live("move", SOURCE), {}, "sleep"],
    ["a person's Stop of a server move's new computer", () => live("move", NEW_ONE), {}, "stop"],
    ["its own idle sleep while a copy of it is made", () => live("copy", SOURCE), {}, "idle"],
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
    harness.exec("update cloud_computers set status = 'running' where instance_id = ?", TARGET);
    harness.net.instances.get(TARGET)!.status = "running";
    // The app could not delete it before that: the delete is for both, and one undo takes it back. An earlier change that ended so shared it with another one.
    harness.exec("update cloud_session_edits set handed_to = 'earlier123'");
    harness.net.once.push({ match: new RegExp(`DELETE .*/instances/${INSTANCE}$`), reply: harness.net.reply({ error: { code: "upstream_error" } }, 502) });
    expect((await ask("delete", { reason: "moved" })).status).toBeGreaterThanOrEqual(500);
    expect(harness.rows("select machine_key from cloud_session_edits where session_id = 'chat-2' order by machine_key")).toEqual([{ machine_key: "mk_source" }, { machine_key: "mk_target" }]);
    expect(harness.row("select handed_to from cloud_session_edits where machine_key = 'mk_source'")).toEqual({ handed_to: `earlier123\n${TARGET}` });
    // The new one is on with its projects open, and reads its edits only when it is told.
    expect(ran.filter((entry) => entry.id === TARGET && entry.command.includes("ade cloud messages drain"))).toHaveLength(1);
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
    // Deletes the old one shares: with the new one, which did it since (also when a later change shared it once more), and with one of an earlier change.
    for (const [session_id, handed_to] of [["done-there", TARGET], ["done-and-shared", `${TARGET}\nlater999`], ["shared-before", "earlier123"]]) harness.insert("cloud_session_edits", { user_id: OWNER, machine_key: "mk_source", session_id, deleted_at: NOW, handed_to, updated_at: NOW });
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
    } else expect((await ask("delete", end === "freed" ? { keepLane: { branchRef: "widgets" } } : { reason: "user", withoutCopy: true })).status).toBe(200);
    expect(computer(harness).deleted_at).not.toBeNull();
    // Deleted by the person, the old one takes what stayed with it. The new one has saved nothing yet: its chats are still listed, and still have what they borrowed.
    const stays = end === "deleted" ? [] : ["stayed"];
    expect(harness.rows("select session_id, machine_key from cloud_session_edits order by session_id")).toEqual([
      { session_id: "agent", machine_key },
      { session_id: "shared-before", machine_key },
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
    // Of two that are there, the one it came to last.
    expect(harness.rows("select machine_key from cloud_session_edits where session_id = 'went-along' and deleted_at is not null")).toEqual([{ machine_key }]);
    await edits("went-along", false);

    if (holder !== TARGET && end !== "deleted") goTarget();
    expect((await ask("delete", { reason: "user", withoutCopy: true }, holder)).status).toBe(200);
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

    // The new computer did its delete. The old one, deleted before it did the same, gives it none again.
    harness.exec("delete from cloud_session_edits where machine_key = 'mk_target'");
    if (!deleted) expect((await ask("delete", { reason: "user" })).status).toBe(200);
    expect(harness.rows("select session_id, machine_key from cloud_session_edits")).toEqual([]);
  });

  it("an app's own move never takes a scout's computer to the other kind, which would leave its chat behind", async () => {
    seedLarge(10);
    harness.exec("update cloud_computers set disk_gb = 20");
    harness.insert("cloud_bot_computers", { instance_id: INSTANCE, user_id: OWNER, bot_id: "scout-1", launched: 1, created_at: NOW });

    const response = await appMove();

    expect([response.status, (await refusal(response)).code]).toEqual([409, "bot_move_unsupported"]);
    expect(providerCalls(harness, /POST .*\/instances$/)).toEqual([]);
  });

  it.each<[string, Response, number]>([
    ["has a Scout the person moved onto it", Response.json({ ok: true, accounts: [{ userId: OWNER, deleted: [], cloudHomes: [{ botId: "scout-1", instanceId: null, machineKey: "MK_source" }] }] }), 409],
    ["may have one, while the account can't say", Response.json({ ok: false }, { status: 503 }), 503],
    ["has none", Response.json({ ok: true, accounts: [{ userId: OWNER, deleted: [], cloudHomes: [{ botId: "scout-1", instanceId: "elsewhere", machineKey: "mk_other" }] }] }), 201],
  ])("an app's own move of a lane's computer to the other kind, which %s", async (_label, answer, status) => {
    seedLarge(10);
    harness.exec("update cloud_computers set disk_gb = 20");
    Object.assign(harness.env, { PUSH_RELAY_URL: "https://relay.test", DIRECTORY_AUTH_SECRET: "directory-secret", ACTIVITY_RELAY: { fetch: async () => answer } });

    expect((await appMove()).status).toBe(status);
    expect(providerCalls(harness, /POST .*\/instances$/)).toHaveLength(status === 201 ? 1 : 0);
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

  it.each<[string, () => Response | null, number, ("done" | "no disk")?]>([
    ["landed", () => null, 201],
    ["was refused", () => harness.net.reply({ error: { code: "invalid_request" } }, 400), 201],
    ["never answered, until the provider's list settles it", () => harness.net.reply({ error: { code: "upstream_timeout" } }, 504), 409],
    ["never answered, until the provider's list shows it done", () => harness.net.reply({ error: { code: "upstream_timeout" } }, 504), 409, "done"],
    ["never answered, also when the provider's list shows no disk", () => harness.net.reply({ error: { code: "upstream_timeout" } }, 504), 409, "no disk"],
  ])("a move waits for a size change on its way: one that %s", async (_label, answer, after, listed) => {
    seedLarge(10);
    const planned = answer();
    if (planned) harness.net.once.push({ match: /POST .*\/resize$/, reply: planned });
    let during: Response | null = null;
    harness.net.after.push({ match: /POST .*\/resize$/, run: async () => { during = await start(); } });

    await harness.send(OWNER, "POST", `/cloud/instances/${INSTANCE}/resize`, { sizeId: "xlarge" });

    expect([during!.status, (await refusal(during!)).code]).toEqual([409, "computer_busy"]);
    expect((await start()).status).toBe(after);
    if (after === 201) return;
    const done = listed === "done";
    if (listed) harness.net.instances.get(INSTANCE)!.resources = { cpu: 4, memory: done ? 16 : 8, disk: done ? 48 : 0 };
    clock += MINUTE;
    await harness.tick();
    expect((await start()).status).toBe(done ? 201 : 409);
    if (done) return;
    clock += 10 * MINUTE;
    await harness.tick();
    expect((await start()).status).toBe(201);
  });

  it.each<[string, Row, Row]>([
    ["a size change beside a disk grow", GROW, SIXTEEN],
    ["a disk grow beside a size change", SIXTEEN, GROW],
  ])("one resize runs at a time: %s is refused, and the first one lands", async (_label, first, second) => {
    seedMedium();
    let during: Response | null = null;
    harness.net.after.push({ match: /POST .*\/resize$/, run: async () => { clock += 1_000; during = await ask("resize", second); } });

    expect((await ask("resize", first)).status).toBe(200);

    expect([during!.status, (await refusal(during!)).code]).toEqual([409, "computer_busy"]);
    expect(providerCalls(harness, /POST .*\/resize$/)).toHaveLength(1);
    expect(computer(harness)).toMatchObject({ ...(first === GROW ? { disk_gb: 20, memory_gb: 8 } : { disk_gb: 16, memory_gb: 16 }), disk_reserved_at: null, disk_confirmed_gb: null });
  });

  // The first one may still happen: whatever the second does, its claim stays until the provider's list settles it.
  it.each<[string, Row, Row, boolean, Row]>([
    ["a size change after a disk grow", GROW, SIXTEEN, true, { memory_gb: 16, disk_gb: 20, disk_confirmed_gb: 16, disk_reserved_at: NOW }],
    ["a refused size change after a disk grow", GROW, SIXTEEN, false, { memory_gb: 8, disk_gb: 20, disk_confirmed_gb: 16, disk_reserved_at: NOW }],
    ["a refused disk grow after a size change", SIXTEEN, GROW, false, { memory_gb: 8, disk_gb: 16, disk_confirmed_gb: 16, disk_reserved_at: NOW }],
    ["a disk grow after a size change", SIXTEEN, GROW, true, { memory_gb: 8, disk_gb: 20, disk_confirmed_gb: null, disk_reserved_at: null }],
  ])("a resize whose answer was lost is followed at once: %s", async (_label, first, second, lands, left) => {
    seedMedium();
    const answer = (code: string, status: number) => harness.net.once.push({ match: /POST .*\/resize$/, reply: harness.net.reply({ error: { code } }, status) });
    answer("upstream_timeout", 504);
    expect((await ask("resize", first)).status).toBe(504);
    clock += 1_000;
    if (!lands) answer("invalid_request", 400);

    expect((await ask("resize", second)).ok).toBe(lands);

    expect(computer(harness)).toMatchObject(left);
  });

  it.each<[string, Row, Row, Row]>([
    ["a disk grow under a size change", GROW, SIXTEEN, { cpu: 4, memory: 8, disk: 20 }],
    ["a size change under the same one, tried again", SIXTEEN, SIXTEEN, { cpu: 4, memory: 16, disk: 16 }],
  ])("an unanswered resize that lands late never ends the claim of the one that runs: %s", async (_label, first, second, landed) => {
    seedMedium();
    harness.net.once.push({ match: /POST .*\/resize$/, reply: harness.net.reply({ error: { code: "upstream_timeout" } }, 504) });
    expect((await ask("resize", first)).status).toBe(504);
    clock += 1_000;
    let claimDuring: unknown;
    harness.net.after.push({ match: /POST .*\/resize$/, run: async () => {
      harness.net.instances.get(INSTANCE)!.resources = landed as { cpu: number; memory: number; disk: number };
      await harness.tick();
      claimDuring = computer(harness).disk_reserved_at;
    } });

    expect((await ask("resize", second)).status).toBe(200);

    expect(claimDuring).toBe(NOW + 1_000);
  });

  const updating = (): void => harness.exec("update cloud_computers set update_state = 'updating', update_started_at = ? where instance_id = ?", NOW, INSTANCE);
  const rollingBack = (): void => harness.exec("update cloud_computers set update_state = 'failed', update_reason = 'rollback', update_started_at = ? where instance_id = ?", NOW, INSTANCE);
  /** Runs `other` just before the first write that starts with `write`; the answer says whether it did. */
  const race = (write: string, other: () => void): (() => boolean) => {
    const prepare = harness.env.DB.prepare.bind(harness.env.DB);
    let raced = false;
    vi.spyOn(harness.env.DB, "prepare").mockImplementation((sql: string) => {
      if (!raced && sql.trim().startsWith(write)) {
        raced = true;
        other();
      }
      return prepare(sql);
    });
    return () => raced;
  };
  /** A copy or a free of the computer's lane. */
  const laneJob = (action: "copy" | "free") => {
    harness.exec("update cloud_computers set lane_id = 'lane-1', lane_name = 'Widgets', lane_project_origin = 'github.com/acme/widgets', lane_branch = 'widgets' where instance_id = ?", INSTANCE);
    return ask(action, { [`${action}Id`]: MOVE.replace(/^./, "7") });
  };

  /** The delete of a lane's move from its saved copy: only while the computer rests with every lane saved. */
  const deleteSaved = () => {
    harness.exec("update cloud_computers set status = 'sleeping', awake_since = null, backup_rest_at = ?, backup_report_id = 'saved', backup_report_state = 'current' where instance_id = ?", NOW - HOUR, INSTANCE);
    savedAll(harness);
    harness.net.instances.get(INSTANCE)!.status = "sleeping";
    return ask("delete", { onlyIfRestedAt: NOW - HOUR, withoutCopy: true });
  };
  const deleting = (): void => harness.exec("update cloud_computers set idle_deleting_at = ? where instance_id = ?", NOW, INSTANCE);

  it.each<[string, string, () => void, () => Promise<Response>, string?]>([
    ["a size change that read the computer before a move began", "update cloud_computers set disk_gb = ?, disk_reserved_at", () => live("move", SOURCE),
      () => ask("resize", { sizeId: "xlarge" })],
    ["a size change that read the computer before a delete began", "update cloud_computers set disk_gb = ?, disk_reserved_at", () => deleting(), () => ask("resize", { sizeId: "xlarge" }), "computer_deleting"],
    ["a size change that read the computer before an update began", "update cloud_computers set disk_gb = ?, disk_reserved_at", () => updating(), () => ask("resize", { sizeId: "xlarge" }), "update_in_progress"],
    ["a server move that read the computer before a size change began", "insert into cloud_jobs", () => claim(), () => start()],
    ["a server move that read the computer before an app's own move began", "insert into cloud_jobs", () => other({ moving_from: INSTANCE }), () => start()],
    ["an app's own move that read the computer before a size change began", "insert into cloud_computers (", () => claim(), () => appMove()],
    ["an app's own move that read the computer before a server move began", "insert into cloud_computers (", () => live("move", SOURCE), () => appMove()],
    ["an app's own move that read the computer before an update began", "insert into cloud_computers (", () => updating(), () => appMove(), "update_in_progress"],
    ["an app's own move that read the computer before a rollback began", "insert into cloud_computers (", () => rollingBack(), () => appMove(), "update_in_progress"],
    ["a server move that read the computer before a rollback began", "insert into cloud_jobs", () => rollingBack(), () => start(), "update_in_progress"],
    ["a free that read the computer before a rollback began", "insert into cloud_jobs", () => rollingBack(), () => laneJob("free"), "update_in_progress"],
    ["a free that read the computer before a delete began", "insert into cloud_jobs", () => deleting(), () => laneJob("free"), "computer_deleting"],
    ["a copy that read the computer before an update began", "insert into cloud_jobs", () => updating(), () => laneJob("copy"), "update_in_progress"],
    ["a copy that read the computer before a delete began", "insert into cloud_jobs", () => deleting(), () => laneJob("copy"), "computer_deleting"],
    ["a copy that read a failed move's new computer before its undo was over", "insert into cloud_jobs", () => live("move", { ...NEW_ONE, state: "failed", step: "undo" }), () => laneJob("copy")],
    ["a server move that read the computer before a delete began", "insert into cloud_jobs", () => deleting(), () => start(), "computer_deleting"],
    ["an app's own move that read the computer before a delete began", "insert into cloud_computers (", () => deleting(), () => appMove(), "computer_deleting"],
    ["a delete that read the computer before a move began", "update cloud_computers set idle_deleting_at", () => live("move", SOURCE), () => ask("delete", {})],
    ["a delete that read the computer before a failed move's undo was over", "update cloud_computers set idle_deleting_at", () => live("move", { ...SOURCE, state: "failed", step: "undo" }), () => ask("delete", {})],
    ["a delete that read the computer before another one began, in the same millisecond", "update cloud_computers set idle_deleting_at", () => deleting(), () => ask("delete", {}), "computer_deleting"],
    ["a delete from the saved copy that read the computer before a move began", "update cloud_computers set idle_deleting_at", () => live("move", SOURCE), () => deleteSaved()],
    ["an update that read the computer before a move began", "update cloud_computers set previous_template", () => live("move", SOURCE), () => ask("update", {})],
    ["an update that read the computer before a size change began", "update cloud_computers set previous_template", () => claim(), () => ask("update", {})],
    ["an update that read the computer before a delete began", "update cloud_computers set previous_template", () => deleting(), () => ask("update", {}), "computer_deleting"],
    ["a delete from the saved copy that read the computer before an update began", "update cloud_computers set idle_deleting_at", () => updating(), () => deleteSaved(), "update_in_progress"],
  ])("refuses %s, at its own write", async (_label, write, other, send, code = "computer_busy") => {
    seedLarge(10);
    harness.exec("update cloud_computers set disk_gb = 20");
    harness.net.instances.get(INSTANCE)!.resources = { cpu: 4, memory: 8, disk: 20 };
    const raced = race(write, other);

    const response = await send();

    expect(raced()).toBe(true);
    expect([response.status, (await refusal(response)).code]).toEqual([409, code]);
    expect(providerCalls(harness, /(POST .*\/(resize|update|instances)|DELETE .*)$/)).toEqual([]);
  });

  it.each(["copy", "free"] as const)("a %s asked for twice at once answers the one that began", async (action) => {
    seedLarge(10);
    const raced = race("insert into cloud_jobs", () => live(action, { ...SOURCE, job_id: MOVE.replace(/^./, "7") }));

    expect([(await laneJob(action)).status, raced()]).toEqual([200, true]);
  });

  const cleanIdle = () => runIdleCleanup(harness.env, createCloudProvider("provider-key"), clock);
  const cleanPicked = () => runPlanCleanupPicks(harness.env, createCloudProvider("provider-key"), clock);
  const endRun = () => runCloudAutomations(harness.env, { provider: createCloudProvider("provider-key"), now: clock, createComputer: async () => { throw new Error("makes none"); } });
  /** A computer the idle cleanup, a cheaper plan's pick and the end of an automation's run would each delete now. */
  const seedDueForDelete = () => {
    harness.exec("update cloud_accounts set plan = 'free', paid_plan = 'plus', plan_cleanup_choice_json = ? where user_id = ?", JSON.stringify({ planId: "free", push: true, instanceIds: [INSTANCE], at: NOW - HOUR }), OWNER);
    seedMedium({
      status: "sleeping", awake_since: null, last_awake_at: NOW - 4 * DAY, created_at: NOW - 40 * DAY, lane_id: "lane-1", lane_name: "Widgets", lane_project_origin: "github.com/acme/widgets",
      backup_report_id: "b".repeat(32), backup_report_state: "current", backup_rest_at: NOW - 4 * DAY, idle_warned_at: NOW - DAY, idle_deletes_at: NOW, idle_emailed_at: NOW - 6 * HOUR,
    });
    harness.net.instances.get(INSTANCE)!.status = "sleeping";
    harness.insert("cloud_automation_runs", { run_id: "run-1", user_id: OWNER, rule_id: "rule-1", trigger_kind: "manual", state: "finishing", outcome: "done", instance_id: INSTANCE, created_at: NOW - DAY, updated_at: NOW - DAY });
  };
  const deletes = () => providerCalls(harness, /DELETE .*\/instances\//).length;
  const RESIZE_OVER = "update cloud_computers set disk_reserved_at = null, disk_confirmed_gb = null";
  const UPDATE_OVER = "update cloud_computers set update_state = null, update_started_at = null";
  it.each<[string, () => Promise<void>, () => void, string]>([
    ["the idle cleanup deletes no computer that a copy", cleanIdle, () => live("copy", SOURCE), "update cloud_jobs set state = 'done', step = 'end'"],
    ["the idle cleanup deletes no computer that a resize", cleanIdle, () => claim(), RESIZE_OVER],
    ["the idle cleanup deletes no computer that an update", cleanIdle, () => updating(), UPDATE_OVER],
    ["a cheaper plan's pick deletes no computer that a copy", cleanPicked, () => live("copy", SOURCE), "update cloud_jobs set state = 'done', step = 'end'"],
    ["a cheaper plan's pick deletes no computer that a resize", cleanPicked, () => claim(), RESIZE_OVER],
    ["a cheaper plan's pick deletes no computer that an app's own move", cleanPicked, () => other({ moving_from: INSTANCE }), "update cloud_computers set moving_from = null"],
    ["the end of an automation's run deletes no computer that a copy", endRun, () => live("copy", SOURCE), "update cloud_jobs set state = 'done', step = 'end'"],
    ["the end of an automation's run deletes no computer that an update", endRun, () => updating(), UPDATE_OVER],
  ])("%s began on since it looked", async (_label, clean, begins, over) => {
    seedDueForDelete();
    const raced = race("update cloud_computers set idle_deleting_at", begins);

    await clean();
    expect([raced(), deletes(), computer(harness).idle_deleting_at]).toEqual([true, 0, null]);

    // It was due: once that is over, the next run deletes it.
    harness.exec(over);
    clock += HOUR;
    await clean();
    expect(deletes()).toBe(1);
  });

  it.each<[string, () => Promise<void>]>([
    ["the idle cleanup", cleanIdle], ["a cheaper plan's pick", cleanPicked], ["the end of an automation's run", endRun],
  ])("a lane outlives its computer that %s deleted, also when only its row couldn't be closed", async (_label, clean) => {
    seedDueForDelete();
    harness.injectFault((sql) => /insert into cloud_delete_log/.test(sql));
    await clean();
    harness.injectFault(null);
    expect([deletes(), computer(harness).deleted_at]).toEqual([1, null]);

    // Runs while that delete's claim counts and after it: the computer is gone, so neither may hold it or say it was kept.
    for (const later of [MINUTE, 21 * MINUTE]) { clock += later; await clean(); }
    await runCloudMinuteCron(harness.env, { now: clock, provider: createCloudProvider("provider-key") });

    expect(computer(harness)).toMatchObject({ deleted_at: clock, idle_held_at: null, plan_cleanup_failed_at: null });
    expect(harness.rows("select lane_id from cloud_lanes_without_computer")).toEqual([{ lane_id: "lane-1" }]);
    const picked = JSON.parse(String(harness.rows("select plan_cleanup_result_json as done from cloud_accounts")[0]!.done ?? "null")) as { freed: unknown[]; kept: unknown[] } | null;
    expect(picked?.kept ?? []).toEqual([]);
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

describe("a move of a computer a Scout lives on", () => {
  const SCOUT = `bot_${"a".repeat(26)}`;
  const GUEST = `bot_${"b".repeat(26)}`;
  const LAUNCH = "3c4d5e6f-7a8b-4c9d-8e0f-1a2b3c4d5e6f";
  /** Where the account says each live Scout lives. `null`: the account doesn't answer. */
  let homes: Array<{ botId: string; instanceId?: string; machineKey?: string; deviceId?: string }> | null;
  /** What `ade cloud adopt-scouts` does and prints on a computer. */
  let adopt: (id: string, from: string) => string;
  /** The Scouts of `from` live on `id` now, as the command writes their homes. */
  const goOver = (id: string, from: string): void => {
    for (const home of homes ?? []) if (home.instanceId === from || (home.deviceId === "dev_source" && from === INSTANCE)) Object.assign(home, { instanceId: id, machineKey: id === TARGET ? "mk_target" : "mk_source", deviceId: undefined });
  };
  const adopted = (id: string, from: string): string => { goOver(id, from); return `{"ok":true,"scouts":["${SCOUT}"],"warnings":[]}\nexit 0`; };
  const refused = (retry: boolean, error: string): string => `${JSON.stringify({ ok: false, retry, error })}\nexit 1`;
  const asks = (id: string): string[] => ran.filter((entry) => entry.id === id).flatMap(({ command }) => /ade cloud (adopt-scouts [^>]*) >/.exec(command)?.[1] ?? []);
  const linked = () => harness.rows("select instance_id, bot_id, launched from cloud_bot_computers where unlinked_at is null order by instance_id");
  const updated = (id: string, features = "chat_queue,scout_move"): void => harness.exec("update cloud_computers set ade_features = ?, ade_version_at = ? where instance_id = ?", features, clock, id);
  const live = () => homes!.map((home) => home.instanceId);

  /** A Large that is the Scout's own (`launched` 1), a CTO's from before Scouts (0), or a lane's that a Scout was moved onto (null). */
  const seedHome = (launched: 1 | 0 | null = 1): void => {
    seedLarge(10);
    harness.insert("machines", { user_id: OWNER, machine_key: "mk_source", device_id: "dev_source", last_seen_at: NOW });
    if (launched != null) harness.insert("cloud_bot_computers", { instance_id: INSTANCE, user_id: OWNER, bot_id: SCOUT, launched, created_at: NOW });
    if (launched === 0) harness.net.instances.get(INSTANCE)!.metadata.ade_cto_home = "1";
    updated(INSTANCE);
    homes = [{ botId: launched == null ? GUEST : SCOUT, instanceId: INSTANCE, machineKey: "mk_source" }];
  };
  const queue = (): void => harness.insert("cloud_chat_messages", {
    user_id: OWNER, machine_key: "mk_source", chat_id: "chat-1", message_id: "m-1", instance_id: INSTANCE, via_launch: 0, seq: 1, body_sealed: "sealed", state: "queued", created_at: clock, updated_at: clock,
  });
  /** Another agent's ask for a Scout. */
  const agentAsk = (botId: string): Row => ({ origin: "bot", botAsk: { botId, requestId: "r-1", hops: 1, from: { kind: "chat", sessionId: "s-1", machineKey: "key-b", botId: null }, replyTo: null } });
  const queuedFor = () => harness.rows("select instance_id, state from cloud_chat_messages");
  /** The new computer is there, signed in, and its DAEX can take a Scout. */
  const joined = async (body?: Row) => {
    expect((await start(body)).status).toBe(201);
    await drive("scouts_join");
    await signIn();
    updated(TARGET);
  };
  const copied = async () => {
    await joined();
    await drive("scouts_copy");
    queue();
    shell.copy = "0";
  };

  beforeEach(() => {
    homes = [];
    adopt = adopted;
    Object.assign(harness.env, {
      PUSH_RELAY_URL: "https://relay.test",
      DIRECTORY_AUTH_SECRET: "directory-secret",
      ACTIVITY_RELAY: {
        fetch: async () => (homes
          ? Response.json({ ok: true, accounts: [{ userId: OWNER, deleted: [], cloudHomes: homes.filter((home) => !home.deviceId), machineHomes: homes.filter((home) => home.deviceId) }] })
          : Response.json({ ok: false }, { status: 503 })),
      },
    });
    const exec = harness.net.hooks.exec!;
    harness.net.hooks.exec = (id, command) => {
      const from = /adopt-scouts --from (\S+)/.exec(command)?.[1];
      const landing = command.includes("scouts-arriving");
      if (!from && !landing) return exec(id, command);
      ran.push({ id, command });
      return { exit_code: 0, stdout: from ? adopt(id, from) : "ready" };
    };
  });

  it.each<[string, 1 | 0 | null, Row, string?]>([
    ["its own, to a size with no tier", 1, { ade_bot_id: SCOUT }],
    ["a CTO from before Scouts", 0, { ade_cto_home: "1" }],
    ["one the person moved onto a lane's computer", null, {}],
    ["one an agent there made for \"this computer\", whose home names only the device", null, {}, "dev_source"],
  ])("takes along %s: the new computer takes over before the old one goes, and only then gets its messages", async (_label, launched, named, deviceId) => {
    seedHome(launched);
    if (deviceId) homes = [{ botId: GUEST, deviceId }];
    // The homes name the new computer's size, so a size with no tier goes by its own id.
    const size = launched === 1 ? "c-4x16" : "medium";
    await joined(launched === 1 ? { shapeId: size } : {});
    const steps = new Set<string>();
    const until = async (last: string) => { for (let tick = 0; tick < 120 && job().step !== last; tick += 1) { steps.add(String(job().step)); await step(); } expect(job().step).toBe(last); };
    // The size check counts the Scout's files too.
    shell.moved = "not_started";
    await until("scouts_fit");
    await step();
    expect(ran).toContainEqual({ id: INSTANCE, command: moveFitStartCommand(MOVE, { scouts: true }) });
    shell.moved = String(8 * GB);
    await until("scouts_copy");
    expect(ran).toContainEqual({ id: INSTANCE, command: pauseAndServeHomeCommand(MOVE_SERVE_PORT, { scouts: true }) });
    await step();
    // The new computer's DAEX is held down before the Scout's database lands on it.
    const receiving = receiveHomeOnceCommand(moveArchiveUrl(`https://serve-${INSTANCE}.test/?sig=secret-link`), { scouts: true });
    expect(ran).toContainEqual({ id: TARGET, command: expect.stringContaining(receiving) });
    queue();
    shell.copy = "0";
    adopt = () => "running";
    await until("scouts_handoff");
    await step();
    expect([live(), queuedFor(), harness.net.instances.has(INSTANCE)]).toEqual([[deviceId ? undefined : INSTANCE], [{ instance_id: INSTANCE, state: "queued" }], true]);
    adopt = adopted;
    await until("end");

    expect(await record()).toMatchObject({ state: "done", sourceDeleted: true });
    expect([live(), queuedFor(), harness.net.instances.has(INSTANCE)]).toEqual([[TARGET], [{ instance_id: TARGET, state: "queued" }], false]);
    expect(harness.rows("select bot_id, launched from cloud_bot_computers where instance_id = ?", TARGET)).toEqual(launched == null ? [] : [{ bot_id: SCOUT, launched }]);
    const { ade_bot_id, ade_cto_home } = providerCalls(harness, /POST .*\/instances$/)[0]!.body!.metadata as Row;
    expect({ ade_bot_id, ade_cto_home }).toEqual({ ade_bot_id: undefined, ade_cto_home: undefined, ...named });
    // Only a Scout's own computer is named as its own on the new one.
    expect(new Set(asks(TARGET))).toEqual(new Set([`adopt-scouts --from ${INSTANCE} --from-key mk_source --from-device dev_source --size ${size}${launched ? ` --own-scout ${SCOUT}` : ""} --json`]));
    // A server from before this doesn't know these steps: after a rollback it undoes the move, where it would else copy no Scout and delete the old computer.
    expect([...steps].filter((name) => !name.startsWith("scouts_") && !["make", "delete_source", "confirm_delete", "rename"].includes(name))).toEqual([]);
  });

  it.each<[string, (id: string, from: string) => string, string]>([
    ["finds it didn't arrive whole", () => refused(false, "the files of Ops didn't arrive whole: its chat didn't arrive."), "its chat didn't arrive"],
    // Its answer is believed only once the account says the same.
    ["says it did, but the account still has it on the old one", () => '{"ok":true,"scouts":[],"warnings":[]}\nexit 0', "still lives on it"],
    ["took it, and never said so", (id, from) => { goOver(id, from); return "running"; }, "in time"],
  ])("goes back whole when the new computer %s", async (_label, onTarget, said) => {
    seedHome();
    await copied();
    let backs = 0;
    // The first try to take it back fails too: until it is back, nothing is deleted.
    adopt = (id, from) => (id === TARGET ? onTarget(id, from) : (backs += 1) === 1 ? refused(true, "offline") : adopted(id, from));
    let atDelete: unknown = null;
    harness.net.after.push({ match: new RegExp(`DELETE .*/instances/${TARGET}$`), run: () => { atDelete = live(); } });
    clock += 16 * MINUTE;
    for (let tick = 0; tick < 200 && job().step !== "end"; tick += 1) await step();

    const failed = await record();
    expect([failed.state, failed.error]).toEqual(["failed", expect.stringContaining(said)]);
    undone();
    expect(atDelete).toEqual([INSTANCE]);
    expect([live(), queuedFor(), linked()]).toEqual([[INSTANCE], [{ instance_id: INSTANCE, state: "queued" }], [{ instance_id: INSTANCE, bot_id: SCOUT, launched: 1 }]]);
    if (backs) expect(new Set(asks(INSTANCE))).toEqual(new Set([`adopt-scouts --from ${TARGET} --from-key mk_target --size large --own-scout ${SCOUT} --json`]));
    // What it kept of the Scout outlasts the wait for it: marked before its DAEX runs again.
    expect(ran.filter(({ id }) => id === INSTANCE).map(({ command }) => command).find((command) => command.includes('rm -f "$ADE_HOME/brain.paused"'))).toMatch(/scouts-arriving[^]*brain\.paused/);
  });

  it.each<[string, boolean]>([["once it took the Scout over", true], ["also when it never could", false]])("a new computer kept with the only copy gets the messages %s", async (_label, takes) => {
    seedHome();
    await copied();
    harness.exec("update cloud_jobs set facts_json = json_set(facts_json, '$.projects', json(?))", '["/home/node/app"]');
    harness.insert("cloud_session_edits", { user_id: OWNER, machine_key: job().source_machine_key, session_id: "chat-1", deleted_at: NOW, updated_at: NOW });
    // Gone from the account too, or so far only at the provider.
    if (takes) harness.exec("update cloud_computers set deleted_at = ?, status = 'deleted', awake_since = null where instance_id = ?", clock, INSTANCE);
    harness.net.instances.delete(INSTANCE);
    adopt = () => refused(true, "offline");
    await drive("undo");
    clock += 2 * MINUTE;
    await step();
    // Its home still names the computer that is gone: the move isn't over.
    expect([job().step, queuedFor()]).toEqual(["undo", [{ instance_id: INSTANCE, state: "queued" }]]);
    // "Gone" would make whoever asks start another computer for the Scout.
    openChat("chat-2");
    if (takes) expect([await say("m-2", {}, "chat-2"), await say("m-3", agentAsk(SCOUT), "chat-2")]).toEqual(["computer_busy", "computer_busy"]);

    if (takes) adopt = adopted;
    else harness.exec("update cloud_jobs set attempts = 29");
    clock += 2 * MINUTE;
    await step();

    expect(job().step).toBe("end");
    expect(await record()).toMatchObject({ state: "failed", sourceDeleted: true });
    expect(harness.net.instances.get(TARGET)?.status).toBe("running");
    expect(queuedFor()).toEqual([{ instance_id: TARGET, state: "queued" }]);
    expect(harness.rows("select machine_key, session_id from cloud_session_edits")).toEqual([{ machine_key: job().target_machine_key, session_id: "chat-1" }]);
    expect(asks(TARGET).at(-1)).toContain("--source-gone");
    // Left there too, so its DAEX goes on by itself once the server stops asking: nothing else would move the home off a
    // computer that is gone. After the projects, for the handoff takes their automations and wakes along.
    const on = ran.filter(({ id }) => id === TARGET).map(({ command }) => command);
    const left = on.find((command) => command.includes(CLOUD_SCOUTS_TO_TAKE_FILE))!;
    expect(left).toMatch(/ade projects add '\/home\/node\/app'[^]*scouts-to-take\.json/);
    expect(on.indexOf(left)).toBeLessThan(on.findIndex((command) => command.includes("--source-gone")));
  });

  it("deletes no computer that could still take the Scout over: its DAEX stops before the account is asked", async () => {
    seedHome();
    await copied();
    adopt = () => "running";
    // The run that outlasted the move's wait writes the home at the worst moment: right after the account said "not yet".
    let stopped = false;
    const relay = (harness.env as unknown as { ACTIVITY_RELAY: { fetch: () => Promise<Response> } }).ACTIVITY_RELAY;
    const read = relay.fetch;
    relay.fetch = async () => {
      const answer = await read();
      if (job().step === "undo" && !stopped) goOver(TARGET, INSTANCE);
      return answer;
    };
    let stubborn = true;
    const exec = harness.net.hooks.exec!;
    harness.net.hooks.exec = (id, command) => {
      if (id !== TARGET || !command.includes("adopt[-]scouts")) return exec(id, command);
      stopped = !stubborn;
      return { exit_code: 0, stdout: stubborn ? "brain_running\n" : "" };
    };
    clock += 16 * MINUTE;
    await drive("undo");
    clock += 2 * MINUTE;
    await step();
    expect([job().step, harness.net.instances.has(TARGET), live()]).toEqual(["undo", true, [INSTANCE]]);

    stubborn = false;
    clock += 2 * MINUTE;
    await drive("end");

    undone();
    expect(live()).toEqual([INSTANCE]);
  });

  it.each<[string, string, string]>([
    ["which has the Scout, can't be left", TARGET, "over"],
    ["never took the Scout", INSTANCE, "asked"],
    ["never got all of its files", INSTANCE, "cut"],
    // DAEX says that it doesn't know, and calls neither one the Scout's alone.
    ["may have the Scout, as the account doesn't say", INSTANCE, "unread"],
    ["may take the Scout yet, as it couldn't be stopped", INSTANCE, "stuck"],
  ])("both computers stay when an undo gives up: the new one %s", async (_label, keeper, how) => {
    seedHome();
    await copied();
    const over = how === "over";
    const unsure = how === "unread" || how === "stuck";
    const exec = harness.net.hooks.exec!;
    if (how === "stuck") harness.net.hooks.exec = (id, command) => (id === TARGET && command.includes("adopt[-]scouts") ? exec(id, command) && { exit_code: 0, stdout: "brain_running\n" } : exec(id, command));
    // What can't be undone: the Scout doesn't come back, or the provider never says if the old computer is there.
    const unsaid = () => { for (let n = 0; n < 9; n += 1) harness.net.once.push({ match: new RegExp(`GET .*/instances/${INSTANCE}$`), reply: harness.net.reply({ error: { code: "upstream_error" } }, 503) }); };
    const known = homes;
    adopt = (id, from) => {
      if (over && id === TARGET) goOver(id, from);
      if (how === "unread") homes = null;
      else if (!over) unsaid();
      return refused(true, "offline");
    };
    if (how === "cut") {
      shell.copy = "2";
      unsaid();
    }
    const { source_machine_key: oldKey, target_machine_key: newKey } = job();
    harness.insert("cloud_session_edits", { user_id: OWNER, machine_key: oldKey, session_id: "chat-1", pinned: 1, updated_at: NOW });
    clock += 16 * MINUTE;
    await drive("undo");
    harness.exec("update cloud_jobs set attempts = 29");
    clock += 2 * MINUTE;
    await step();

    expect([job().step, (await record()).state]).toEqual(["end", "failed"]);
    expect([harness.net.instances.has(INSTANCE), harness.net.instances.has(TARGET)]).toEqual([true, true]);
    // Its computer, its messages, what its chats borrowed and what a client changed meanwhile all follow the Scout.
    homes = known;
    expect([live(), queuedFor(), linked().map((row) => row.instance_id)]).toEqual([[keeper], [{ instance_id: keeper, state: "queued" }], unsure ? [INSTANCE, TARGET].sort() : [keeper]]);
    expect((await record()).message?.includes("couldn't check which computer")).toBe(unsure);
    expect(harness.rows("select target_instance_id from cloud_computer_moves")).toHaveLength(over ? 1 : 0);
    expect(harness.rows("select machine_key from cloud_session_edits")).toEqual([{ machine_key: over ? newKey : oldKey }]);
    // The copy, or the undo, held its DAEX down; it stays, so that runs again, and only once what it was asked is ended:
    // left there, the ask would take the Scout from the old computer, which works on.
    const last = (part: string) => ran.map(({ id, command }) => id === TARGET && command.includes(part)).lastIndexOf(true);
    expect(last('rm -f "$ADE_HOME/brain.paused"')).toBeGreaterThan(last('touch "$ADE_HOME/brain.paused"'));
    if (how !== "cut") expect(last("adopt[-]scouts")).toBeGreaterThan(last("ade cloud adopt-scouts"));
  });

  it.each([["back on the old one", INSTANCE], ["left on the new one", TARGET]])("an undo holds the messages until it knows which computer has the Scout: %s", async (_label, keeper) => {
    seedHome();
    openChat();
    await joined();
    await drive("scouts_copy");
    shell.copy = "0";
    expect(await say("m-1")).toBe("moving");
    adopt = (id, from) => { if (id === TARGET) goOver(id, from); return refused(true, "offline"); };
    clock += 16 * MINUTE;
    await drive("undo");
    clock += 2 * MINUTE;
    await step();
    expect([job().step, await say("m-2"), await given(INSTANCE)]).toEqual(["undo", "moving", []]);

    if (keeper === INSTANCE) adopt = adopted;
    else harness.exec("update cloud_jobs set attempts = 29");
    // The computer asked to send them now is given them: nothing asks it again.
    const free: Row[][] = [];
    const exec = harness.net.hooks.exec!;
    harness.net.hooks.exec = (id, command) => {
      if (id === keeper && command.includes(DRAIN_MESSAGES_DETACHED_COMMAND)) free.push(harness.rows(`select message_id from cloud_chat_messages where instance_id = ? and not ${MOVE_HOLDS_MESSAGES_SQL}`, keeper));
      return exec(id, command);
    };
    clock += 2 * MINUTE;
    await drive("end");
    expect(free.map((rows) => rows.length)).toEqual([2]);

    // Also one sent to the chat's old address, once the move is over.
    expect([await say("m-3"), await given(keeper)]).toEqual(["awake", ["m-1", "m-2", "m-3"]]);
  });

  // On the last try nobody asks again: what that try saved still counts, and the Scout stays where it went.
  it.each([["takes the Scout back", false], ["leaves the Scout on the new one after the last try", true]])("%s when the old computer, gone by the provider's word, is there after all", async (_label, last) => {
    seedHome();
    await copied();
    shell.copy = "2";
    shell.received = "12";
    const old = harness.net.instances.get(INSTANCE)!;
    // Asked to keep the only copy, the new computer takes the Scout over, and its answer is lost.
    adopt = (id, from) => { goOver(id, from); harness.net.instances.set(INSTANCE, old); return "running"; };
    harness.net.instances.delete(INSTANCE);
    // While its delete is on its way the first try only waits, so the last one is the first to ask.
    if (last) harness.exec("update cloud_computers set idle_deleting_at = ? where instance_id = ?", clock, INSTANCE);
    await drive("undo");
    if (last) {
      expect(live()).toEqual([INSTANCE]);
      harness.exec("update cloud_computers set idle_deleting_at = null");
      harness.exec("update cloud_jobs set attempts = 29");
      clock += 2 * MINUTE;
      await step();
    }
    expect([harness.net.instances.has(INSTANCE), live()]).toEqual([true, [TARGET]]);

    adopt = adopted;
    clock += 2 * MINUTE;
    await drive("end");

    if (!last) undone();
    const keeper = last ? TARGET : INSTANCE;
    expect([live(), queuedFor(), linked().map((row) => row.instance_id)]).toEqual([[keeper], [{ instance_id: keeper, state: "queued" }], [keeper]]);
  });

  it("keeps both computers when the account never says that the Scout left the old one", async () => {
    seedHome();
    await copied();
    const read = homes;
    adopt = (id, from) => { goOver(id, from); homes = null; return `{"ok":true,"scouts":["${SCOUT}"],"warnings":[]}\nexit 0`; };
    await drive("scouts_handoff");
    await step();
    expect([job().step, harness.net.instances.has(INSTANCE)]).toEqual(["scouts_handoff", true]);

    clock += 16 * MINUTE;
    await drive("end");

    expect(await record()).toMatchObject({ state: "done", sourceDeleted: false });
    expect([harness.net.instances.has(INSTANCE), harness.net.instances.has(TARGET), read!.map((home) => home.instanceId)]).toEqual([true, true, [TARGET]]);
    expect(onSource('rm -f "$ADE_HOME/brain.paused"')).toBeGreaterThan(0);
  });

  it("a Scout that comes to the old computer between two tries to delete it isn't deleted with it", async () => {
    seedHome();
    await copied();
    harness.net.once.push({ match: new RegExp(`DELETE .*/instances/${INSTANCE}$`), reply: harness.net.reply({ error: { code: "upstream_error" } }, 502) });
    for (let tick = 0; tick < 120 && !JSON.parse(String(job().facts_json)).deleteTries; tick += 1) await step();
    homes!.push({ botId: GUEST, instanceId: INSTANCE, machineKey: "mk_source" });
    await drive("end");

    expect([live(), harness.net.instances.has(INSTANCE)]).toEqual([[TARGET, TARGET], false]);
  });

  it("an old computer that couldn't be deleted is no longer the Scout's: its next start wakes the new one", async () => {
    seedHome();
    await copied();
    for (let n = 0; n < 3; n += 1) harness.net.once.push({ match: new RegExp(`DELETE .*/instances/${INSTANCE}$`), reply: harness.net.reply({ error: { code: "upstream_error" } }, 502) });
    await drive("end");
    expect(await record()).toMatchObject({ state: "done", sourceDeleted: false });

    // The provider still names the Scout on it, also once the new one is gone.
    harness.net.instances.get(INSTANCE)!.metadata.ade_bot_id = SCOUT;
    harness.exec("update cloud_computers set deleted_at = ? where instance_id = ?", clock, TARGET);
    await harness.send(OWNER, "GET", "/cloud/instances");
    expect(linked().map((row) => row.instance_id)).toEqual([TARGET]);
    harness.exec("update cloud_computers set deleted_at = null where instance_id = ?", TARGET);

    harness.insert("cloud_settings", { key: CLOUD_BOT_LAUNCH_MIN_VERSION_SETTING, value: "1.2.140", updated_at: NOW });
    const launched = await (await harness.send(OWNER, "POST", "/cloud/launches", { launchId: LAUNCH, kind: "bot", bot: { botId: SCOUT, name: "Ops" } })).json();

    expect(launched).toMatchObject({ instanceId: TARGET });
    expect(linked()).toEqual([{ instance_id: TARGET, bot_id: SCOUT, launched: 1 }]);
  });

  it("never runs beside a start of the Scout's computer, whichever came first", async () => {
    seedHome();
    harness.insert("cloud_settings", { key: CLOUD_BOT_LAUNCH_MIN_VERSION_SETTING, value: "1.2.140", updated_at: NOW });
    const starting = (): void => harness.insert("cloud_launches", { launch_id: LAUNCH, user_id: OWNER, state: "making", kind: "bot", bot_id: SCOUT, request_json: "{}", created_at: clock, updated_at: clock, expires_at: clock + DAY });
    // One that starts between the move's checks and its own write counts as well.
    const prepare = harness.env.DB.prepare.bind(harness.env.DB);
    let raced = false;
    vi.spyOn(harness.env.DB, "prepare").mockImplementation((sql: string) => {
      if (!raced && sql.trim().startsWith("insert into cloud_jobs")) { raced = true; starting(); }
      return prepare(sql);
    });
    for (let n = 0; n < 2; n += 1) {
      const response = await start();
      expect([raced, response.status, (await refusal(response)).code]).toEqual([true, 409, "computer_busy"]);
    }

    harness.exec("delete from cloud_launches");
    expect((await start()).status).toBe(201);
    await drive("scouts_join");
    const response = await harness.send(OWNER, "POST", "/cloud/launches", { launchId: LAUNCH.replace(/^./, "4"), kind: "bot", bot: { botId: SCOUT, name: "Ops" } });
    expect([response.status, (await refusal(response)).code]).toEqual([409, "computer_busy"]);
    expect(providerCalls(harness, /POST .*\/instances$/)).toHaveLength(1);
  });

  it.each<[string, () => void, number]>([
    ["its own Scout's, with a DAEX too old to hand it over", () => { seedHome(); updated(INSTANCE, "chat_queue"); }, 409],
    ["a Scout's guest computer, with a DAEX too old to hand it over", () => { seedHome(null); updated(INSTANCE, "chat_queue"); }, 201],
    ["one that may have a Scout, while the account can't say", () => { seedHome(null); homes = null; }, 201],
  ])("makes no computer to move %s", async (_label, seed, status) => {
    seed();
    const response = await start();
    expect(response.status).toBe(status);
    if (status === 409) expect((await refusal(response)).code).toBe("computer_needs_update");
    else await drive("end");
    expect(providerCalls(harness, /POST .*\/instances$/)).toEqual([]);
    expect(harness.net.instances.get(INSTANCE)?.status).toBe("running");
  });

  it.each([["lives there by then", true], ["still lives elsewhere", false]])("a lane's computer goes only once the account says whether a Scout moved onto it meanwhile: one %s", async (_label, there) => {
    seedHome(null);
    homes = [];
    expect((await start()).status).toBe(201);
    await drive("join");
    await signIn();
    shell.copy = "0";
    homes = null;
    await drive("serve");
    await step();
    // Nothing on it stops while nobody knows.
    expect([job().step, onSource('touch "$ADE_HOME/brain.paused"')]).toEqual(["serve", 0]);

    homes = there ? [{ botId: GUEST, instanceId: INSTANCE, machineKey: "mk_source" }] : [];
    for (let tick = 0; tick < 120 && job().step !== "end"; tick += 1) await step();
    if (there) undone();
    expect(await record()).toMatchObject(there ? { state: "failed", error: expect.stringContaining("moved onto it meanwhile") } : { state: "done", sourceDeleted: true });
  });

  it.each([["comes along", true], ["stays there with its computer, as the new one can't take it", false]])("a Scout moved onto a lane's computer once its copy began %s", async (_label, takes) => {
    seedHome(null);
    homes = [];
    expect((await start()).status).toBe(201);
    await drive("join");
    await signIn();
    updated(TARGET, takes ? undefined : "chat_queue");
    shell.copy = "0";
    await drive("copy");
    homes = [{ botId: GUEST, instanceId: INSTANCE, machineKey: "mk_source" }];
    let tries = 0;
    adopt = (id, from) => ((tries += 1) === 1 ? refused(true, "offline") : adopted(id, from));
    openChat();
    if (takes) {
      await drive("delete_source");
      await step();
      // Not there yet, and not gone: whoever asks would start another computer for it.
      expect([live(), await say("m-0", agentAsk(GUEST), "scout-chat")]).toEqual([[INSTANCE], "computer_busy"]);
    }
    await drive("end");

    // Its messages reach it where it lives, by the old computer's address too, and the lane's go with the lane.
    await say("m-1");
    await say("m-2", {}, "scout-chat");
    await say("m-3", agentAsk(GUEST), "scout-chat");
    const at = (id: string) => harness.rows("select message_id from cloud_chat_messages where instance_id = ? order by message_id", id).map((row) => row.message_id);
    expect([at(TARGET), at(INSTANCE)]).toEqual(takes ? [["m-1", "m-2", "m-3"], []] : [["m-1"], ["m-2", "m-3"]]);
    // Once its chat is saved there, by the work in it.
    if (!takes) {
      harness.exec("update cloud_chat_copies set last_activity_at = ?", clock + MINUTE);
      expect([await say("m-4"), at(INSTANCE)]).toEqual(["awake", ["m-2", "m-3", "m-4"]]);
      // One read that fails doesn't make it gone: whoever asks would start another computer for it.
      const relay = (harness.env as unknown as { ACTIVITY_RELAY: { fetch: () => Promise<Response> } }).ACTIVITY_RELAY;
      const read = relay.fetch;
      relay.fetch = async () => { relay.fetch = read; return Response.json({ ok: false }, { status: 503 }); };
      expect(await say("m-5", agentAsk(GUEST), "scout-chat")).toBe("unavailable");
    }

    const ended = await record();
    expect([ended.state, ended.sourceDeleted, harness.net.instances.has(INSTANCE), live()]).toEqual(["done", takes, !takes, [takes ? TARGET : INSTANCE]]);
    // It never ran on the old one: the new one takes it from its account copy.
    if (takes) expect(asks(TARGET).at(-1)).toContain("--source-gone");
    else expect(JSON.stringify(ended)).toContain("moved onto the old computer meanwhile");
  });

  // With as much room the old computer's save could start at once, beside the making of the new one: it stops the turns that run.
  it.each([["less", 48], ["as much", 20]])("stops nothing on the old computer when the DAEX of a new one, with %s room, can't take a Scout", async (_label, diskGb) => {
    seedHome();
    harness.exec("update cloud_computers set disk_gb = ? where instance_id = ?", diskGb, INSTANCE);
    await joined();
    updated(TARGET, "chat_queue");
    await drive("scouts_wake");
    clock += HOUR;
    await drive("end");

    expect((await record()).error).toContain("can't take a ");
    expect([live(), harness.net.instances.get(INSTANCE)?.status, harness.net.instances.has(TARGET)]).toEqual([[INSTANCE], "running", false]);
    expect([onSource("ade cloud prepare-stop"), onSource('touch "$ADE_HOME/brain.paused"')]).toEqual([0, 0]);
  });
});
