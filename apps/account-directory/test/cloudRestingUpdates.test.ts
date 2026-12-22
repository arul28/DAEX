import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { statusChangeStatements, type CloudEnv, type ComputerRow } from "../src/cloud/store";
import { automaticUpdateTarget, readUpdateTargets, runCloudAutoUpdates, startCloudUpdate, UPDATE_BOOT_REPORT_MS } from "../src/cloud/updates";
import { sqliteD1 } from "./sqliteD1";

/**
 * A computer that rests before its wake update could report: the update is put
 * off to the next wake, and nothing failed. A computer that came up on the new
 * image and died, or never reports while awake, still fails with an alert.
 * Runs the migrations' real SQL on SQLite.
 */

const NOW = Date.UTC(2026, 11, 22, 12, 0, 0);
const MINUTE = 60_000;
const ID = "abcde12345";

let env: CloudEnv;
let updates: string[];
let log: ReturnType<typeof vi.spyOn>;
const provider = { updateInstance: async (_id: string, template: string) => { updates.push(template); return "running"; } };

const run = (sql: string, ...params: unknown[]) => env.DB.prepare(sql).bind(...params).run();
const computer = async () => (await env.DB.prepare("select * from cloud_computers where instance_id = ?").bind(ID).first<ComputerRow>())!;
const oldImageLevel = async () =>
  (await env.DB.prepare("select previous_db_compat_level as level from cloud_computer_update_meta where instance_id = ?").bind(ID).first<{ level: number }>())!.level;
const said = (event: string) => log.mock.calls.flat().some((part) => String(part).includes(event));
const tick = async (now: number) => runCloudAutoUpdates(env, provider, [await computer()], now);
const setStatus = async (status: string, now: number, reason: string) => {
  await env.DB.batch(statusChangeStatements(env, await computer(), status, now, reason));
};
/** What a wake does for a resting computer behind its channel's image. */
const wake = async (now: number) => {
  const row = await computer();
  const target = automaticUpdateTarget(row, await readUpdateTargets(env), now);
  if (target) await startCloudUpdate(env, provider, row, { reason: "wake", target, expectsReport: true, now });
  return target;
};

beforeEach(async () => {
  env = { DB: sqliteD1().DB } as unknown as CloudEnv;
  updates = [];
  log = vi.spyOn(console, "log").mockImplementation(() => undefined);
  await run(`
    insert into cloud_computers (instance_id, user_id, type, cpu, memory_gb, disk_gb, multiplier_milli, status, status_changed_at, created_at, template_version, channel)
    values (?, 'user_1', 'default', 2, 4, 4, 1000, 'sleeping', ?, ?, 'ade@60', 'beta')
  `, ID, NOW - 60 * MINUTE, NOW - 60 * MINUTE);
  for (const key of ["template_version_beta", "auto_update_beta"]) {
    await run("insert into cloud_settings (key, value, updated_at) values (?, 'ade@70', ?)", key, NOW);
  }
});
afterEach(() => { vi.restoreAllMocks(); });

describe("a wake update whose computer went to rest", () => {
  it("is put off with no failure and tried again on the next wake", async () => {
    await wake(NOW);
    await setStatus("sleeping", NOW + MINUTE, "user");
    await tick(NOW + 21 * MINUTE);
    expect(await computer()).toMatchObject({
      status: "sleeping", template_version: "ade@60", update_state: null, update_started_at: null, update_error: null, update_failed_template: null,
    });
    expect(said("cloud.update_failed")).toBe(false);

    // A start that skips updates booted the new image meanwhile, which moved the disk past what ade@60 reads.
    const level = await oldImageLevel();
    await run("update cloud_computer_update_meta set db_compat_level = ? where instance_id = ?", level + 1, ID);
    expect(await wake(NOW + 25 * MINUTE)).toBe("ade@70");
    expect(updates).toEqual(["ade@70", "ade@70"]);
    expect(await computer()).toMatchObject({ template_version: "ade@70", previous_template: "ade@60", update_state: "updating" });
    expect(await oldImageLevel()).toBe(level);
  });

  it("still rolls back, with an alert, when the retry never reports", async () => {
    await wake(NOW);
    await setStatus("sleeping", NOW + MINUTE, "user");
    await tick(NOW + 21 * MINUTE);
    const again = NOW + 25 * MINUTE;
    await wake(again);
    await tick(again + UPDATE_BOOT_REPORT_MS);
    expect(updates).toEqual(["ade@70", "ade@70", "ade@60"]);
    expect(await computer()).toMatchObject({ template_version: "ade@60", update_state: "failed", update_reason: "rollback", update_failed_template: "ade@70" });
    expect(said("cloud.update_failed_rolling_back")).toBe(true);
  });

  it.each(["seen_by_tick", "no_check_in"])("fails with an alert when it came up and then stopped by itself (%s)", async (reason) => {
    await wake(NOW);
    await setStatus("stopped", NOW + 2 * MINUTE, "seen_by_tick");
    await setStatus("running", NOW + 3 * MINUTE, "wake");
    await setStatus("stopped", NOW + 14 * MINUTE, reason);
    await tick(NOW + 21 * MINUTE);
    const row = await computer();
    expect(row).toMatchObject({ update_state: "failed", update_failed_template: "ade@70" });
    expect(row.update_error).not.toContain("going back");
    expect(updates).toEqual(["ade@70"]);
    expect(said("cloud.update_failed_while_resting")).toBe(true);
  });
});
