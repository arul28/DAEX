import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { CLOUD_MAC_SHAPE } from "../src/cloud/contract";
import { unexplainedMacMinutes } from "../src/cloud/cronReconcile";
import { runMacDriveUpkeep } from "../src/cloud/macDrives";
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

  // `mac.ending_soon` names its session by id and label alone.
  it.each([["time_limit", 1, []], ["spend_cap", 0, ["nomac_mac_ending_spend_cap"]], ["credit", 0, ["nomac_mac_ending_credit"]]])(
    "NoMac about to stop a Mac for its %s: extended %i times, or the owner is told", async (reason, extensions, alerts) => {
      seedMac({ mac_hard_deadline_at: NOW + 10 * MINUTE });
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
    expect(await check()).toEqual([{ instanceId: unseen, day: utcDay(day), minutes: 90 }]);
    expect(usedMilli()).toBe(before);
    setting("mac_computers", "off");
    provider.calls.length = 0;
    expect([await check(), provider.calls]).toEqual([[], []]);
  });
});
