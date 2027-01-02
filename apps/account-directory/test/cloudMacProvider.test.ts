import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { CLOUD_MAC_SHAPE } from "../src/cloud/contract";
import { unexplainedMacMinutes } from "../src/cloud/cronReconcile";
import { runMacDriveUpkeep } from "../src/cloud/macDrives";
import { runMacTick } from "../src/cloud/macProvider";
import { driveSaveOfSession } from "../src/cloud/macWaits";
import { MAC_MILLI_PER_MINUTE, utcDay } from "../src/cloud/plans";
import { buildCloudHarness, computer, DAY, HOUR, MINUTE, NOW, OWNER, seedAccount, seedComputer, type Harness, type Row } from "./cloudAccountHarness";
import { stubCloudMac } from "./cloudMacFixture";
import { mintToken } from "./jwks";

/**
 * NoMac's signed deliveries, its billing and its session answers as DAEX reads
 * them (`macProvider.ts`, `macDrives.ts`), through the real webhook and routes.
 * Payloads are shaped as `@nomac/sdk` types them. A Mac's life through the
 * minute tick and its charge are in `cloudAccount.test.ts`.
 */
describe("NoMac's deliveries and bills for a DAEX Cloud Mac", () => {
  const MAC = "mac0123456789abcdef0123456789abcdef";
  const originalFetch = globalThis.fetch;
  let clock = NOW;
  let harness: Harness;
  let provider: ReturnType<typeof stubCloudMac>;
  let session: Row;

  beforeEach(async () => {
    clock = NOW;
    // Minted against the real clock: the token check reads it, not the mocked one below.
    const token = await mintToken({ sub: OWNER });
    vi.spyOn(Date, "now").mockImplementation(() => clock);
    harness = buildCloudHarness({ getToken: () => token, getClock: () => clock });
    seedAccount(harness, OWNER);
    provider = stubCloudMac(harness.env, MAC, () => clock);
    session = provider.session;
    setting("mac_computers", "all");
  });
  afterEach(() => {
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
    globalThis.fetch = originalFetch;
  });

  const setting = (key: string, value: string) => harness.exec("insert or replace into cloud_settings (key, value, updated_at) values (?, ?, ?)", key, value, NOW - DAY);
  const usedMilli = () => harness.row("select used_milli from cloud_accounts where user_id = ?", OWNER).used_milli;
  const seedMac = (overrides: Row = {}) => seedComputer(harness, {
    instance_id: MAC, provider: "nomac", os: "mac", type: "mac", cpu: CLOUD_MAC_SHAPE.cpu, memory_gb: CLOUD_MAC_SHAPE.memoryGb, disk_gb: CLOUD_MAC_SHAPE.driveGb,
    multiplier_milli: MAC_MILLI_PER_MINUTE * 60, status: "running", status_changed_at: NOW, awake_since: NOW, last_awake_at: NOW,
    mac_state: "running", mac_state_at: NOW, mac_session_id: "ses_mac", mac_label: `adem:${MAC}`, mac_booted_session: "ses_mac", machine_key: "mk-mac", ...overrides,
  });

  // NoMac says why a start ended only beside the session: the lane can start again unless its drive is gone.
  it.each([["drive_saving", "queue_expired"], ["no_capacity", "queue_expired"], ["drive_unavailable", "drive_lost"], ["start_failed", "unavailable"]])(
    "a start NoMac ended for %s fails as %s", async (reason, failed) => {
      seedMac({ status: "starting", awake_since: null, mac_state: "starting", mac_booted_session: null, mac_start_failed: `drive_saving@${NOW + MINUTE}` });
      clock = NOW + 10_000;
      expect((await provider.deliver("mac.ended", { reason }, { state: "failed", ready_at: null, failure_code: null })).status).toBe(200);
      expect(computer(harness, MAC)).toMatchObject({ status: "stopped", mac_state: "stopped", mac_start_failed: failed });
      expect(harness.row("select end_reason from cloud_mac_sessions where session_id = 'ses_mac'")).toEqual({ end_reason: reason });
    });

  it.each<[string, () => Promise<unknown>]>([
    ["ready", () => provider.deliver("mac.ready", {}, { activity: { hard_deadline_at: NOW + 4 * HOUR } })],
    ["its stop", () => harness.send(OWNER, "POST", `/cloud/instances/${MAC}/stop`)],
  ])("the wait for the drive's save is forgotten at %s", async (end, act) => {
    seedMac({ status: "starting", awake_since: null, mac_state: "starting", mac_start_failed: `drive_saving@${NOW + MINUTE}`, mac_hard_deadline_at: NOW + HOUR });
    await act();
    // The stop's own answer says how the session is: no second read.
    expect(provider.reads).toBe(0);
    expect(computer(harness, MAC)).toMatchObject({ mac_start_failed: null, mac_hard_deadline_at: end === "ready" ? NOW + 4 * HOUR : null });
  });

  /** Work a delivery leaves for after its answer is run, and awaited. */
  const afterAnswer = async (deliver: () => Promise<Response>) => {
    const work: Promise<unknown>[] = [];
    provider.waitUntil = (promise) => { work.push(promise); };
    expect((await deliver()).status).toBe(200);
    await Promise.all(work);
  };
  const driveSaved = () => provider.deliverRaw("drive.saved", { session_id: "ses_old", drive: { label: `adem:${MAC}`, version: 3, used_bytes: 5, charge_microunits: "0" } });

  it("a held Mac starts as soon as its drive is saved, asking no shorter wait than NoMac takes", async () => {
    setting("mac_template_drive_stable", "adem:template:stable");
    seedMac({ status: "starting", awake_since: null, mac_state: "queued", mac_state_at: NOW - 58 * MINUTE, mac_session_id: null, mac_booted_session: null, mac_start_failed: "drive_saving" });
    await afterAnswer(driveSaved);
    expect(provider.starts).toMatchObject([{ label: `adem:${MAC}`, queue_seconds: 300 }]);
    expect(computer(harness, MAC)).toMatchObject({ status: "starting", mac_state: "starting", mac_session_id: "ses_mac", mac_start_failed: null });
  });

  it("a drive saved after the person's stop starts nothing", async () => {
    setting("mac_template_drive_stable", "adem:template:stable");
    seedMac({ status: "stopped", awake_since: null, mac_state: "stopped", mac_session_id: null });
    await afterAnswer(driveSaved);
    expect(provider.starts).toEqual([]);
  });

  /* ---- Two writers at once ---- */

  const STARTING: Row = { status: "starting", awake_since: null, mac_state: "starting", mac_booted_session: null };
  const stop = () => harness.send(OWNER, "POST", `/cloud/instances/${MAC}/stop`);
  const closed = { status: "stopped", awake_since: null, mac_state: "stopped", mac_session_id: null, mac_start_failed: null };

  it.each<[string, () => Promise<unknown>]>([
    ["mac.ready", () => provider.deliver("mac.ready")],
    ["a client's read", () => harness.send(OWNER, "GET", `/cloud/instances/${MAC}`)],
    ["the tick", () => runMacTick(harness.env, clock)],
  ])("a Mac that turns ready while NoMac takes its stop never runs or bills: seen by %s", async (_by, seeReady) => {
    seedMac(STARTING);
    provider.during.stop = seeReady;
    expect((await stop()).status).toBe(200);
    expect(computer(harness, MAC)).toMatchObject(closed);
    expect([provider.bootKeys, usedMilli()]).toEqual([[], 0]);
  });

  it("a tick that read the Mac ready before its stop moves nothing after it", async () => {
    seedMac(STARTING);
    provider.during.read = stop;
    await runMacTick(harness.env, clock);
    expect(computer(harness, MAC)).toMatchObject(closed);
    expect([provider.bootKeys, usedMilli()]).toEqual([[], 0]);
  });

  it("a Start that was reading the Mac when the person stopped it leaves the stop in force", async () => {
    seedMac(STARTING);
    // NoMac hasn't answered that stop yet.
    provider.during.read = async () => harness.exec("update cloud_computers set mac_stopped_session_id = 'ses_mac', mac_start_token = null where instance_id = ?", MAC);
    await harness.send(OWNER, "POST", `/cloud/instances/${MAC}/start`);
    expect(provider.reads).toBe(1);
    expect(computer(harness, MAC)).toMatchObject({ status: "starting", awake_since: null, mac_stopped_session_id: "ses_mac" });
  });

  it("a stop closes the meter even when its stretch was restarted while NoMac answered", async () => {
    seedMac({ awake_since: NOW - 5 * MINUTE });
    provider.during.stop = async () => harness.exec("update cloud_computers set awake_since = ? where instance_id = ?", NOW - MINUTE, MAC);
    expect((await stop()).status).toBe(200);
    expect(computer(harness, MAC)).toMatchObject(closed);
    expect(usedMilli()).toBe(500);
  });

  it("an end read against an older row leaves the Mac to the next read, never a meter open with no session", async () => {
    seedMac(STARTING);
    Object.assign(session, { state: "failed", shutdown_at: new Date(NOW).toISOString() });
    // `mac.ready` came late, while the tick already read the end.
    provider.during.read = () => provider.deliver("mac.ready", {}, { state: "ready", shutdown_at: null });
    await runMacTick(harness.env, clock);
    expect(computer(harness, MAC)).toMatchObject({ status: "running", mac_session_id: "ses_mac" });
    await runMacTick(harness.env, clock);
    expect(computer(harness, MAC)).toMatchObject(closed);
  });

  it("an older session's end, read before a newer start, never stops that start", async () => {
    seedMac(STARTING);
    Object.assign(session, { state: "failed", ready_at: null, shutdown_at: new Date(NOW).toISOString() });
    provider.during.read = async () => harness.exec("update cloud_computers set mac_session_id = 'ses_newer' where instance_id = ?", MAC);
    await runMacTick(harness.env, clock);
    expect(computer(harness, MAC)).toMatchObject({ status: "starting", mac_state: "starting", mac_session_id: "ses_newer" });
    expect(harness.rows("select action from cloud_power_log where instance_id = ?", MAC)).toEqual([]);
  });

  it("a stop NoMac never answered is asked again by the tick, and the Mac never runs meanwhile", async () => {
    seedMac(STARTING);
    Object.assign(provider, { stopStatus: 503, readStatus: 503 });
    expect((await stop()).status).toBe(503);
    Object.assign(provider, { stopStatus: 200, readStatus: 200 });
    await provider.deliver("mac.ready");
    expect(computer(harness, MAC)).toMatchObject({ status: "starting", awake_since: null });
    await runMacTick(harness.env, clock);
    expect(computer(harness, MAC)).toMatchObject(closed);
  });

  it("a stop NoMac failed while the Mac runs on leaves it to start", async () => {
    seedMac(STARTING);
    provider.stopStatus = 503;
    expect((await stop()).status).toBe(503);
    await provider.deliver("mac.ready");
    expect(computer(harness, MAC)).toMatchObject({ status: "running", mac_state: "running", mac_stopped_session_id: null });
  });

  it.each([["no_capacity", "queue_expired"], ["drive_unavailable", "drive_lost"]])("a start the tick saw end first still learns NoMac's reason %s; an older one never does", async (reason, failed) => {
    seedMac(STARTING);
    Object.assign(session, { state: "failed", ready_at: null, shutdown_at: new Date(NOW).toISOString() });
    await runMacTick(harness.env, clock);
    expect(computer(harness, MAC)).toMatchObject({ mac_state: "stopped", mac_start_failed: "unavailable" });
    // The same news of a start before it.
    const older = { id: "ses_old", created_at: new Date(NOW - HOUR).toISOString() };
    harness.insert("cloud_mac_sessions", { session_id: "ses_old", instance_id: MAC, user_id: OWNER, created_at: NOW - HOUR, ended_at: NOW - HOUR });
    await provider.deliverRaw("mac.ended", { reason, session: { ...session, ...older } }, "evt_old");
    expect(computer(harness, MAC).mac_start_failed).toBe("unavailable");
    await provider.deliver("mac.ended", { reason });
    expect(computer(harness, MAC)).toMatchObject({ status: "stopped", mac_start_failed: failed });
  });

  const HELD: Row = { ...STARTING, mac_state: "queued", mac_session_id: null, mac_start_failed: "drive_saving", mac_start_token: "held" };

  it("the tick and drive.saved at once ask NoMac for one Mac", async () => {
    setting("mac_template_drive_stable", "adem:template:stable");
    seedMac(HELD);
    provider.during.start = () => afterAnswer(driveSaved);
    await runMacTick(harness.env, clock);
    expect(provider.starts).toHaveLength(1);
    expect(computer(harness, MAC)).toMatchObject({ mac_state: "starting", mac_session_id: "ses_mac" });
  });

  it("a start whose Worker was cut is tried again at the next tick", async () => {
    setting("mac_template_drive_stable", "adem:template:stable");
    seedMac({ ...HELD, mac_start_token: `${NOW}.cut` });
    clock = NOW + MINUTE;
    await runMacTick(harness.env, clock);
    expect(computer(harness, MAC)).toMatchObject({ mac_state: "starting", mac_session_id: "ses_mac" });
  });

  it.each<[string, string | null, number]>([
    ["another session", "ses_newer", 1], ["the same session", "ses_mac", 0], ["none yet, its own start under way", null, 0],
  ])("a session a lost start was given is stopped only when nothing can adopt it: the row has %s", async (_name, held, stops) => {
    setting("mac_template_drive_stable", "adem:template:stable");
    seedMac(HELD);
    provider.during.start = async () => harness.exec("update cloud_computers set mac_start_token = 'newer', mac_session_id = ? where instance_id = ?", held, MAC);
    await runMacTick(harness.env, clock);
    expect(provider.calls.filter((call) => call.startsWith("DELETE"))).toHaveLength(stops);
    expect(computer(harness, MAC).mac_session_id).toBe(held);
  });

  /* ---- Why a start waits (`cloud_macs`) ---- */

  const waitRow = () => harness.rows("select queue_reason, drive_saving_until, queue_expires_at from cloud_macs where computer_id = ?", MAC)[0];
  const message = async () => (await (await harness.send(OWNER, "GET", "/cloud/instances")).json() as { data: Array<{ id: string; mac: { message: string } }> })
    .data.find((entry) => entry.id === MAC)?.mac.message;
  const SAVING = "Finishing saving your Mac's drive…";

  it("a start held for its drive's save says so from cloud_macs, and never as a failed start", async () => {
    setting("mac_template_drive_stable", "adem:template:stable");
    seedMac({ ...HELD, mac_start_failed: null, mac_state_at: NOW - 10 * MINUTE });
    provider.startRefusal = "label_busy";
    await runMacTick(harness.env, clock);
    expect(computer(harness, MAC)).toMatchObject({ mac_state: "queued", mac_state_at: NOW - 10 * MINUTE, mac_start_failed: null });
    expect(waitRow()).toEqual({ queue_reason: "drive_saving", drive_saving_until: null, queue_expires_at: NOW + 50 * MINUTE });
    expect(await message()).toBe(SAVING);
    // The line is full now: the same hold, for another reason, and still an hour in all.
    provider.startRefusal = "queue_full";
    clock = NOW + MINUTE;
    await runMacTick(harness.env, clock);
    expect(waitRow()).toEqual({ queue_reason: "queue_full", drive_saving_until: null, queue_expires_at: NOW + 50 * MINUTE });
    expect(await message()).not.toContain(SAVING);
    clock = NOW + 51 * MINUTE;
    await runMacTick(harness.env, clock);
    expect(computer(harness, MAC)).toMatchObject({ status: "stopped", mac_start_failed: "queue_expired" });
  });

  it("a session that waits for its drive's save shows the time left, until NoMac says it waits no more", async () => {
    seedMac(STARTING);
    Object.assign(session, { state: "starting", ready_at: null, drive: { waiting_for_save: { eta_seconds: 90 } } });
    await runMacTick(harness.env, clock);
    expect(computer(harness, MAC).mac_start_failed).toBeNull();
    expect(await message()).toBe(`${SAVING} About 2 minutes left.`);
    session.drive = {};
    await runMacTick(harness.env, clock);
    expect(waitRow()).toEqual({ queue_reason: null, drive_saving_until: null, queue_expires_at: null });
    expect(await message()).not.toContain(SAVING);
  });

  // The Worker before migration 0169 wrote the wait into `mac_start_failed`: a start under way at the deploy.
  it("a mark an older Worker left is still read, and moves to cloud_macs at the next read of the Mac", async () => {
    seedMac({ ...STARTING, mac_start_failed: `drive_saving@${NOW + MINUTE}` });
    expect(await message()).toBe(`${SAVING} About 1 minute left.`);
    Object.assign(session, { state: "starting", ready_at: null, drive: { waiting_for_save: { eta_seconds: 60 } } });
    await runMacTick(harness.env, clock);
    expect([computer(harness, MAC).mac_start_failed, waitRow()?.drive_saving_until]).toEqual([null, NOW + MINUTE]);
    expect(await message()).toBe(`${SAVING} About 1 minute left.`);
  });

  it("a wait of an earlier state is never shown, and never ends a newer hold early", async () => {
    seedMac({ ...HELD, mac_start_failed: null, mac_state_at: NOW, mac_start_token: `${NOW}.other` });
    // Left by a start before it, when a Worker that doesn't know the table moved the Mac on.
    harness.insert("cloud_macs", { computer_id: MAC, wait_since: NOW - 2 * HOUR, queue_reason: "drive_saving", queue_expires_at: NOW - HOUR, updated_at: NOW - 2 * HOUR });
    expect(await message()).not.toContain(SAVING);
    await runMacTick(harness.env, clock);
    expect(computer(harness, MAC)).toMatchObject({ status: "starting", mac_state: "queued", mac_start_failed: null });
  });

  it("a superseded start's holdStart never overwrites the newer start's wait in cloud_macs", async () => {
    setting("mac_template_drive_stable", "adem:template:stable");
    seedMac({ ...HELD, mac_start_failed: null, mac_state_at: NOW });
    // While the tick's start waits on NoMac, the person's Start takes the row and is held for a full line.
    provider.during.start = async () => {
      provider.startRefusal = "queue_full";
      expect((await harness.send(OWNER, "POST", `/cloud/instances/${MAC}/start`)).status).toBe(200);
      expect(waitRow()).toMatchObject({ queue_reason: "queue_full" });
      provider.startRefusal = "label_busy";
    };
    await runMacTick(harness.env, clock);
    expect(provider.starts).toHaveLength(2);
    expect(waitRow()).toEqual({ queue_reason: "queue_full", drive_saving_until: null, queue_expires_at: NOW + HOUR });
  });

  it("a same-ms transition into starting clears an older wait, and a stop blocks concurrent wait writes", async () => {
    // (a) queued -> starting in the same ms with no drive save clears the queued wait.
    seedMac({ ...STARTING, mac_state: "queued", mac_state_at: NOW });
    harness.insert("cloud_macs", { computer_id: MAC, wait_since: NOW, queue_reason: "drive_saving", queue_expires_at: NOW + HOUR, updated_at: NOW });
    Object.assign(session, { state: "starting", ready_at: null, drive: {} });
    await runMacTick(harness.env, clock);
    expect(computer(harness, MAC).mac_state).toBe("starting");
    expect(waitRow()).toEqual({ queue_reason: null, drive_saving_until: null, queue_expires_at: null });
    expect(await message()).not.toContain(SAVING);

    // (b) a concurrent stop marking mac_stopped_session_id blocks syncMac from writing a drive_saving wait.
    Object.assign(session, { state: "starting", ready_at: null, drive: { waiting_for_save: { eta_seconds: 90 } } });
    provider.during.read = async () => {
      harness.exec("update cloud_computers set mac_stopped_session_id = 'ses_mac' where instance_id = ?", MAC);
    };
    await runMacTick(harness.env, clock);
    expect(waitRow()).toEqual({ queue_reason: null, drive_saving_until: null, queue_expires_at: null });
  });

  it("a Mac's cloud_macs row follows its reservation's id and goes with the computer", async () => {
    seedMac({ ...HELD, instance_id: "pending:1" });
    harness.insert("cloud_macs", { computer_id: "pending:1", updated_at: NOW });
    harness.exec("update cloud_computers set instance_id = ? where instance_id = 'pending:1'", MAC);
    expect(harness.rows("select computer_id from cloud_macs")).toEqual([{ computer_id: MAC }]);
    provider.labelDeleteStatus = 200;
    expect((await harness.send(OWNER, "DELETE", `/cloud/instances/${MAC}`, { withoutCopy: true })).status).toBe(200);
    expect(computer(harness, MAC).status).toBe("deleted");
    expect(harness.rows("select computer_id from cloud_macs")).toEqual([]);
    // An older Worker's delete leaves the row: the daily upkeep removes it.
    harness.insert("cloud_macs", { computer_id: MAC, updated_at: NOW });
    await runMacDriveUpkeep(harness.env, clock);
    expect(harness.rows("select computer_id from cloud_macs")).toEqual([]);
  });

  // `eta_seconds` as `@nomac/sdk` types it; the end is kept to the half minute, so a tick's read rarely rewrites the row.
  it.each<[unknown, { until: number | null } | null]>([
    [undefined, null], [false, null], [true, { until: null }], [90, { until: NOW + 90_000 }],
    [{ eta_seconds: 90 }, { until: NOW + 90_000 }], [{ eta_seconds: 91 }, { until: NOW + 120_000 }],
    [{ eta_seconds: null }, { until: null }], [{ eta_seconds: 0 }, { until: null }], [{ seconds_remaining: 60 }, { until: NOW + 60_000 }],
  ])("a start that waits for its drive's save, as NoMac says it: %j", (waiting_for_save, save) => {
    expect(NOW % 30_000).toBe(0);
    expect(driveSaveOfSession({ id: "ses_mac", state: "queued", drive: { waiting_for_save } } as never, NOW)).toEqual(save);
  });

  // `mac.ending_soon` names its session by id and label alone.
  it.each([["time_limit", 1, []], ["spend_cap", 0, ["nomac_mac_ending_spend_cap"]], ["credit", 0, ["nomac_mac_ending_credit"]]])(
    "NoMac about to stop a Mac for its %s: extended %i times, or the owner is told", async (reason, extensions, alerts) => {
      seedMac({ mac_hard_deadline_at: NOW + 10 * MINUTE, last_active_at: NOW });
      harness.insert("cloud_computer_activity", { instance_id: MAC, busy: 1, running_agents: 1, reported_at: NOW });
      session.activity = { hard_deadline_at: NOW + 10 * MINUTE };
      for (const id of ["evt_a", "evt_b"]) {
        await afterAnswer(() => provider.deliverRaw("mac.ending_soon", { session: { id: "ses_mac", label: `adem:${MAC}` }, reason, seconds_left: 600 }, id));
      }
      expect(provider.extensions).toHaveLength(extensions);
      expect(harness.rows("select kind from cloud_owner_alerts where kind like 'nomac_%'").map((row) => row.kind)).toEqual(alerts);
    });

  it.each<[string, string, Row, string[]]>([
    ["credit.low with auto top-up on", "credit.low", { auto_top_up: { state: "on" } }, []],
    ["credit.low with auto top-up paused", "credit.low", { auto_top_up: { state: "paused", paused_reason: "declined" } }, ["nomac_credit_low"]],
    ["credit.low from before auto top-up", "credit.low", {}, ["nomac_credit_low"]],
    ["a top-up that charged", "credit.auto_top_up", { action: "charged", amount_usd: 50 }, []],
    ["a top-up whose charge failed", "credit.auto_top_up", { action: "failed", reason: "declined" }, ["nomac_auto_top_up"]],
    ["a top-up at its monthly limit", "credit.auto_top_up", { action: "limit_reached" }, ["nomac_auto_top_up"]],
  ])("the owner hears of NoMac's credit only when none comes by itself: %s", async (_name, type, data, alerts) => {
    expect((await provider.deliverRaw(type, data)).status).toBe(200);
    expect(harness.rows("select kind from cloud_owner_alerts where kind like 'nomac_%'").map((row) => row.kind)).toEqual(alerts);
  });

  it.each([
    { name: "ready: stopped at once, at NoMac's own cost", ran: true, kept: { end_reason: "upkeep", billed_seconds: 60, cost_micros: 10_000 } },
    { name: "never ready: it cost nothing", ran: false, kept: { end_reason: "upkeep_never_ran", billed_seconds: 0, cost_micros: 0 } },
  ])("an upkeep session $name", async ({ ran, kept }) => {
    seedMac({ status: "stopped", awake_since: null, mac_state: "stopped", mac_session_id: null, mac_last_session_at: NOW - 26 * DAY, created_at: NOW - 60 * DAY });
    expect(await runMacDriveUpkeep(harness.env, clock)).toBe(1);
    clock = NOW + MINUTE;
    const cost = { billed_seconds: ran ? 60 : 0, accrued_microunits: ran ? "10000" : "0" };
    if (ran) {
      Object.assign(session, { state: "ready", ready_at: new Date(clock).toISOString(), cost });
      await afterAnswer(() => provider.deliver("mac.ready"));
      expect(session.state).toBe("ended");
    } else {
      await afterAnswer(() => provider.deliver("mac.ended", { reason: "queue_expired" }, { state: "failed", ready_at: null, cost }));
    }
    expect(harness.row("select end_reason, billed_seconds, cost_micros from cloud_mac_sessions where session_id = 'ses_mac' and ended_at is not null")).toEqual(kept);
    // The drive's 30 days start again only when it was used; the person's Mac never moved.
    expect(computer(harness, MAC)).toMatchObject({ status: "stopped", mac_session_id: null, mac_last_session_at: ran ? clock : NOW - 26 * DAY });
  });

  const upkeepRow = () => harness.row("select instance_id, end_reason, billed_seconds, cost_micros, ended_at from cloud_mac_sessions where session_id = 'ses_mac'");

  it("an upkeep session's end told twice only raises what it cost", async () => {
    seedMac({ status: "stopped", awake_since: null, mac_state: "stopped", mac_session_id: null, mac_last_session_at: NOW - 26 * DAY, created_at: NOW - 60 * DAY });
    await runMacDriveUpkeep(harness.env, clock);
    const ended = (id: string, billed_seconds?: number, accrued_microunits?: string) => provider.deliverRaw("mac.ended", {
      session: { ...session, state: "ended", ready_at: new Date(NOW).toISOString(), cost: { billed_seconds, accrued_microunits } },
    }, id);
    // The first bill replaces the two-minute estimate, also with less, and also after an end that brought none.
    for (const [id, seconds, cost, kept] of [["none", undefined, undefined, upkeepRow().cost_micros], ["a", 60, "10000", 10_000], ["b", 75, "12500", 12_500], ["c", 60, "10000", 12_500]] as const) {
      await ended(id, seconds, cost);
      expect(upkeepRow()).toMatchObject({ cost_micros: kept });
    }
  });

  it("an upkeep session ready before DAEX kept its id is stopped all the same; imminent-delete Macs skip upkeep while Paid held Macs keep it", async () => {
    // Free warned (even held) Mac skips upkeep; unheld Paid Mac with imminent delete also skips upkeep.
    seedMac({ status: "stopped", awake_since: null, mac_state: "stopped", mac_session_id: null, mac_last_session_at: NOW - 26 * DAY, created_at: NOW - 60 * DAY, idle_warned_at: NOW - HOUR, idle_deletes_at: NOW + DAY, idle_held_at: NOW - DAY });
    expect(await runMacDriveUpkeep(harness.env, clock)).toBe(0);
    harness.exec("update cloud_accounts set plan = 'paid', paid_plan = 'plus' where user_id = ?", OWNER);
    harness.exec("update cloud_computers set idle_held_at = null where instance_id = ?", MAC);
    expect(await runMacDriveUpkeep(harness.env, clock)).toBe(0);
    // Paid held Mac keeps upkeep so NoMac's 30-day TTL never wipes held work.
    harness.exec("update cloud_computers set idle_held_at = ? where instance_id = ?", NOW - DAY, MAC);
    provider.readyAfterStart = true;
    expect(await runMacDriveUpkeep(harness.env, clock)).toBe(1);
    expect([session.state, upkeepRow().end_reason]).toEqual(["ended", "upkeep"]);
    expect(computer(harness, MAC).mac_last_session_at).toBe(NOW);
  });

  it.each([["mac_template_drive_beta", []], ["mac_template_drive", []], ["mac_template_drive_stable", ["nomac_mac_template_missing"]]])(
    "the template drive of %s is kept, its session under its name; a missing one is told", async (key, alerts) => {
      setting(key, "adem:template");
      provider.drives = alerts.length ? [] : [{ name: "adem:template", last_used_at: new Date(NOW - 26 * DAY).toISOString() }];
      await runMacDriveUpkeep(harness.env, clock);
      expect(harness.rows("select kind from cloud_owner_alerts where kind like 'nomac_%'").map((row) => row.kind)).toEqual(alerts);
      expect(provider.starts).toMatchObject(alerts.length ? [] : [{ access: { drive: "adem:template" } }]);
      if (alerts.length) return;
      expect(upkeepRow()).toMatchObject({ instance_id: "adem:template", ended_at: null });
      // Ready, and NoMac fails its stop: still open, then stopped by the next run at NoMac's own cost.
      Object.assign(session, { state: "ready", ready_at: new Date(NOW).toISOString(), cost: { billed_seconds: 60, accrued_microunits: "10000" } });
      provider.stopStatus = 503;
      await afterAnswer(() => provider.deliverRaw("mac.ready", { session: { ...session, label: null } }));
      expect(upkeepRow()).toMatchObject({ ended_at: null });
      provider.stopStatus = 200;
      clock = NOW + DAY;
      provider.drives = [];
      await runMacDriveUpkeep(harness.env, clock);
      expect(upkeepRow()).toMatchObject({ end_reason: "upkeep", billed_seconds: 60, cost_micros: 10_000, ended_at: clock });
    });

  it("the daily check tells the Mac minutes NoMac billed that DAEX has no session for, and counts nobody's upkeep or other environment", async () => {
    const [known, unseen] = [MAC, `mac${"a".repeat(32)}`];
    const day = Date.parse(`${utcDay(NOW)}T00:00:00Z`) - DAY;
    const seen = (session_id: string, billed_seconds: number, upkeep: number) =>
      harness.insert("cloud_mac_sessions", { session_id, instance_id: known, user_id: OWNER, created_at: day + HOUR, ready_at: day + HOUR, ended_at: day + 3 * HOUR, billed_seconds, upkeep });
    seen("ses_person", 60 * 60, 0);
    seen("ses_upkeep", 60, 1);
    const label = (name: string, minutes: number) => ({ label: name, macs: { minutes }, phones: { minutes: 500 } });
    provider.usagePages = [[label(`adem:${known}`, 61), label(`ademdev:${unseen}`, 400)], [label(`adem:${unseen}`, 90), label("ade:someone", 0)]];
    const check = () => unexplainedMacMinutes(harness.env, utcDay(day), utcDay(NOW), NOW);
    const before = usedMilli();
    expect(await check()).toEqual({ complete: true, unexplained: [{ instanceId: unseen, day: utcDay(day), minutes: 90 }] });
    expect(usedMilli()).toBe(before);
    setting("mac_computers", "off");
    provider.calls.length = 0;
    expect([await check(), provider.calls]).toEqual([{ complete: false, unexplained: [] }, []]);
  });

  // A part of NoMac's answer is no answer: the days are read again, whole, by the next run.
  it.each<[string, (page: Row[]) => Row[][]]>([
    ["its second page fails", (page) => Object.assign([page], { length: 2 })],
    ["it has more pages than one check reads", (page) => Array.from({ length: 21 }, () => page)],
    ["its next page is the same one", (page) => { provider.usageNext = 0; return [page]; }],
  ])("the daily check is not done when %s", async (_name, pages) => {
    provider.usagePages = pages([{ label: `adem:${MAC}`, macs: { minutes: 90 } }]);
    expect(await unexplainedMacMinutes(harness.env, utcDay(NOW - DAY), utcDay(NOW), NOW)).toEqual({ complete: false, unexplained: [] });
    // The day's other work is done, so the daily run's own day moved on: the Macs' did not.
    Object.assign(provider, { usagePages: [[]], usageNext: undefined, calls: [] });
    expect(await unexplainedMacMinutes(harness.env, utcDay(NOW), utcDay(NOW + DAY), NOW + DAY)).toEqual({ complete: true, unexplained: [] });
    expect(decodeURIComponent(provider.calls[0]!)).toContain(`from=${utcDay(NOW - DAY)}T00:00:00.000Z&to=${utcDay(NOW + DAY)}`);
  });
});
