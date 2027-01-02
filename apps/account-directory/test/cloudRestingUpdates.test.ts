import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { handCopyJoinCommand } from "../src/cloud/computerCommands";
import { recordActivity } from "../src/cloud/computerStatus";
import { runCloudMinuteCron } from "../src/cloud/cron";
import type { CloudProvider } from "../src/cloud/provider";
import { linuxTimedWakeCheck, prWakeComputer } from "../src/cloud/routes";
import { statusChangeStatements, withBotLinks, type CloudEnv, type ComputerRow } from "../src/cloud/store";
import {
  automaticUpdateTarget,
  needsFailedUpdateRollbackOnWake,
  readUpdateTargets,
  recordBootReport,
  resolveCloudAccountTracks,
  rollbackFailedRestingUpdate,
  runCloudAutoUpdates,
  startCloudUpdate,
  UPDATE_BOOT_REPORT_MS,
} from "../src/cloud/updates";
import { sqliteD1 } from "./sqliteD1";

/**
 * A computer that rests before its wake update could report: the update is put
 * off to the next wake, and nothing failed. A computer that came up on the new
 * image and died, or had time to report and did not, still fails with an alert.
 * Runs the migrations' real SQL on SQLite.
 */

const NOW = Date.UTC(2026, 11, 22, 12, 0, 0);
const MINUTE = 60_000;
const HOUR = 60 * MINUTE;
const ID = "abcde12345";

let env: CloudEnv;
let updates: string[];
let log: ReturnType<typeof vi.spyOn>;
const provider = { updateInstance: async (_id: string, template: string) => { updates.push(template); return "running"; } };

const run = (sql: string, ...params: unknown[]) => env.DB.prepare(sql).bind(...params).run();
const computer = async () => (await env.DB.prepare("select * from cloud_computers where instance_id = ?").bind(ID).first<ComputerRow>())!;
const oldImageLevel = async () =>
  (await env.DB.prepare("select previous_db_compat_level as level from cloud_computer_update_meta where instance_id = ?").bind(ID).first<{ level: number }>())!.level;
const said = (event: string) => log.mock.calls.flat().some((part: unknown) => String(part).includes(event));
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
afterEach(() => { vi.restoreAllMocks(); vi.unstubAllGlobals(); });

describe("a wake update whose computer went to rest", () => {
  it("is put off with no failure and tried again on the next wake", async () => {
    await wake(NOW);
    await setStatus("sleeping", NOW + MINUTE, "user");
    // Stopped later while asleep: the minutes between were not awake.
    await setStatus("stopped", NOW + 12 * MINUTE, "user");
    await tick(NOW + 21 * MINUTE);
    expect(await computer()).toMatchObject({ status: "stopped", template_version: "ade@70", update_state: "deferred", update_error: null, update_failed_template: null });
    expect(said("cloud.update_failed")).toBe(false);

    // The deferred image raised the disk's level: a rollback still knows what ade@60 reads.
    const level = await oldImageLevel();
    await run("update cloud_computer_update_meta set db_compat_level = ? where instance_id = ?", level + 1, ID);
    expect(await wake(NOW + 25 * MINUTE)).toBe("ade@70");
    expect(updates).toEqual(["ade@70", "ade@70"]);
    expect(await computer()).toMatchObject({ template_version: "ade@70", previous_template: "ade@60", update_state: "updating" });
    expect(await oldImageLevel()).toBe(level);
  });

  it("follows a release that was taken back, and settles on a healthy boot from any start", async () => {
    await wake(NOW);
    await setStatus("sleeping", NOW + MINUTE, "user");
    await tick(NOW + 21 * MINUTE);
    await run("update cloud_settings set value = 'ade@60'");
    expect(automaticUpdateTarget(await computer(), await readUpdateTargets(env), NOW + 25 * MINUTE)).toBe("ade@60");

    await recordBootReport(env, await computer(), "1.2.3", NOW + 26 * MINUTE, { health: { dbHealthy: true } });
    expect(await computer()).toMatchObject({ template_version: "ade@70", update_state: null });
  });

  it("rolls back at once when another start boots the put-off image and its database won't open", async () => {
    await wake(NOW);
    await setStatus("sleeping", NOW + MINUTE, "user");
    await tick(NOW + 21 * MINUTE);
    await setStatus("running", NOW + 30 * MINUTE, "exec");
    const report = await recordBootReport(env, await computer(), "1.2.3", NOW + 31 * MINUTE, { health: { dbHealthy: false }, provider });
    expect(report.rollbackOutcome).toBe("rolled_back");
    expect(updates).toEqual(["ade@70", "ade@60"]);
    expect(await computer()).toMatchObject({ template_version: "ade@60", update_state: "failed", update_failed_template: "ade@70" });
  });

  const COPY = [`insert into cloud_jobs (job_id, kind, user_id, source_instance_id, state, step, params_json, facts_json, next_at, created_at, updated_at, expires_at)
    values ('job-1', 'copy', 'user_1', '${ID}', 'copying', 'copy', '{}', '{}', ${NOW}, ${NOW}, ${NOW}, ${NOW + 24 * HOUR})`, "update cloud_jobs set state = 'done', step = 'end'"] as const;
  const held = (column: string) => [`update cloud_computers set ${column} = ${NOW + 24 * MINUTE}`, `update cloud_computers set ${column} = null`] as const;
  // A rollback restarts the computer, which would cut a server job's copy of it, its resize or its delete.
  it.each<[string, () => Promise<unknown>, (now: number) => Promise<unknown>]>([
    ["at the end of its report time", async () => { await wake(NOW); await setStatus("running", NOW + MINUTE, "seen_by_tick"); }, (now) => tick(now)],
    ["at the wake after a failed start", async () => {
      await wake(NOW);
      await setStatus("running", NOW + MINUTE, "seen_by_tick");
      await setStatus("sleeping", NOW + 12 * MINUTE, "seen_by_tick");
      await tick(NOW + 21 * MINUTE);
    }, async (now) => rollbackFailedRestingUpdate(env, provider, await computer(), now)],
  ])("rolls back %s only once nothing else works on the computer", async (_label, fail, rollBack) => {
    await fail();
    for (const [begins, ends] of [COPY, held("disk_reserved_at"), held("idle_deleting_at")]) {
      await run(begins);
      await rollBack(NOW + 25 * MINUTE);
      expect(updates, begins).toEqual(["ade@70"]);
      await run(ends);
    }
    await rollBack(NOW + 26 * MINUTE);
    expect(updates).toEqual(["ade@70", "ade@60"]);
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

  it.each([
    ["signed out: it started, so nothing is rolled back yet", { signedIn: false, sessionState: "signed_out" }, { template: "ade@70", state: "deferred", signedOut: true }],
    ["signed out, but signed in again while it answered: the older answer isn't kept", "signs in late", { template: "ade@70", state: "deferred", signedOut: false }],
    ["unable to read its sign-in: the version before may read it", { signedIn: false, sessionState: "unreadable" }, { template: "ade@60", state: "failed", signedOut: false }],
    ["silent", null, { template: "ade@60", state: "failed", signedOut: false }],
    ["not asked, as the command failed: asked again first", "fails", { template: "ade@70", state: "updating", signedOut: false }],
    ["asleep by now: the command would wake it", "sleeps", { template: "ade@70", state: "updating", signedOut: false }],
    ["signing in since this tick began: its restart is no failed start", "signs in", { template: "ade@70", state: "updating", signedOut: false }],
    ["signed in a moment ago: its boot report is on its way", "signed in", { template: "ade@70", state: "updating", signedOut: false }],
  ])("an updated computer that can't report is asked why, and is %s", async (_label, answer, expected) => {
    await wake(NOW);
    await setStatus("running", NOW + MINUTE, "seen_by_tick");
    const signIn = (state: string, at: number) => run(`insert into cloud_computer_sign_ins (instance_id, user_id, sign_in_id, state, join_expires_at, created_at, updated_at)
      select instance_id, user_id, 'again', ?, ?, ?, ? from cloud_computers where instance_id = ?`, state, NOW + 60 * MINUTE, NOW, at, ID);
    if (answer === "signed in") await signIn("done", NOW + UPDATE_BOOT_REPORT_MS - MINUTE);
    let commands = 0;
    const asked = {
      ...provider,
      getInstance: async () => ({ status: answer === "sleeps" ? "sleeping" : "running" }) as Awaited<ReturnType<CloudProvider["getInstance"]>>,
      exec: async () => {
        commands += 1;
        if (answer === "fails") throw new Error("timeout");
        if (answer === "signs in") await signIn("joining", NOW);
        if (answer === "signs in late") await signIn("done", NOW + UPDATE_BOOT_REPORT_MS + 1);
        const says = answer === "signs in late" ? { signedIn: false } : typeof answer === "object" && answer;
        return { exitCode: says ? 0 : 1, stdout: says ? JSON.stringify(says) : "", stderr: "" };
      },
    };
    await runCloudAutoUpdates(env, asked, [await computer()], NOW + UPDATE_BOOT_REPORT_MS);

    expect(commands).toBe(answer === "sleeps" ? 0 : 1);
    expect(updates).toEqual(expected.template === "ade@60" ? ["ade@70", "ade@60"] : ["ade@70"]);
    expect(await computer()).toMatchObject({ template_version: expected.template, update_state: expected.state });
    expect(said("cloud.update_failed")).toBe(expected.state === "failed");
    const listed = await withBotLinks(env, [await computer()]);
    expect(listed[0]!.signed_out_at != null).toBe(expected.signedOut);
  });

  it.each([
    ["an update is put off", [2, 3, 4], { template_version: "ade@70", update_state: "deferred" }, async () => {
      await startCloudUpdate(env, provider, await computer(), { reason: "manual", target: "ade@70", expectsReport: true, now: NOW });
    }],
    ["a rollback ends as it is: nothing starts it again, or puts the failed version back", [2, 3, 4], { template_version: "ade@60", update_state: "failed", update_reason: "wake_rollback", update_error: null }, async () => {
      await run(`update cloud_computers set previous_template = 'ade@60', update_failed_template = 'ade@70', update_state = 'failed',
        update_reason = 'wake_rollback', update_started_at = ? where instance_id = ?`, NOW, ID);
    }],
    // Two real computers on 2026-12-22: silent on both versions for days, and awake for only 4 minutes at a wake.
    ["an update that failed days ago stays as it was", [2], { template_version: "ade@60", update_state: "failed", update_reason: "rollback" }, async () => {
      await setStatus("sleeping", NOW - 2 * MINUTE, "seen_by_tick");
      await setStatus("running", NOW, "user");
      await run(`update cloud_computers set previous_template = 'ade@60', update_failed_template = 'ade@65', update_state = 'failed',
        update_reason = 'rollback', update_started_at = null, ade_version_at = ? where instance_id = ?`, NOW - 5 * 24 * 60 * MINUTE, ID);
    }],
  ])("is asked for its sign-in before the provider's 5-minute sleep, and once it rests %s", async (_label, askedAt, settled, begin) => {
    // Silent for 3 minutes when its new image goes in: an answer from now on could still be the old image's.
    await setStatus("running", NOW - 3 * MINUTE, "seen_by_tick");
    await begin();
    const asked: number[] = [];
    let starts = 0;
    let status = "running";
    // Asked again after an answer that can be the old image's (minute 2), and one that can't read the sign-in for a
    // moment (minute 3). A lost sign-in that counts is never asked for twice.
    const cron = (minute: number) => runCloudMinuteCron({ ...env, AGENT37_API_KEY: "key" } as CloudEnv, {
      now: NOW + minute * MINUTE + 1,
      provider: {
        ...provider,
        listInstances: async () => [{ id: ID, status, metadata: {}, resources: { cpu: 2, memory: 4, disk: 4 } }],
        getInstance: async () => ({ id: ID, status }),
        startInstance: async () => { starts += 1; return "running"; },
        billing: async () => ({ balanceUsd: 500, autoTopUpEnabled: true }),
        exec: async () => {
          asked.push(minute);
          return { exitCode: 0, stdout: JSON.stringify({ signedIn: false, sessionState: minute === 3 ? "unreadable" : "signed_out" }), stderr: "" };
        },
      } as unknown as CloudProvider,
    });
    for (const minute of [1, 2, 3, 4]) await cron(minute);
    expect(asked).toEqual(askedAt);
    status = "sleeping";
    for (const minute of [6, 8, 21]) await cron(minute);
    expect([asked, starts]).toEqual([askedAt, 0]);
    expect((await withBotLinks(env, [await computer()]))[0]).toMatchObject({ ...settled, status: "sleeping", update_started_at: null, signed_out_at: NOW + askedAt.at(-1)! * MINUTE + 1 });
  });

  // A real computer on 2026-12-24: 61 hours awake on an old version, for a five-minute timer that could do nothing.
  // The reports are [hours ago, agents at work]: an open agent CLI sends the same one again every ten minutes.
  it.each([
    ["only a timer keeps awake takes its update", { reasons: ["schedule"] }, [[7, 0]], ["ade@70"]],
    ["only a timer keeps awake with an agent CLI open takes its update", { reasons: ["schedule"] }, [[7, 0], [0, 0]], ["ade@70"]],
    ["runs a command keeps its version", { reasons: ["schedule", "terminal"] }, [[7, 0]], []],
    ["has a question open to its person keeps its version", { reasons: ["schedule"], waitingOnPerson: true }, [[7, 0]], []],
    ["had an agent at work in the last hours isn't asked", null, [[7, 0], [6, 1], [5, 0], [0, 0]], []],
    ["has a disk that grows keeps its version", { reasons: ["schedule"] }, [[7, 0]], [], `update cloud_computers set disk_gb = 8, disk_reserved_at = ${NOW}`],
    ["was woken by its person a moment ago keeps its version", { reasons: ["schedule"] }, [[7, 0]], [],
      `insert into cloud_power_log (instance_id, user_id, action, reason, created_at) values ('${ID}', 'user_1', 'wake', 'user', ${NOW - 1_000})`],
  ])("a computer that never rests and %s", async (_label, says, reports, expected, first = "") => {
    await setStatus("running", NOW - 30 * HOUR, "seen_by_tick");
    await run("insert into machines (user_id, machine_key, name, last_seen_at) select user_id, 'machine-1', 'Lane', ? from cloud_computers", NOW);
    await run("update cloud_computers set machine_key = 'machine-1'");
    for (const [hoursAgo, runningAgents] of reports) {
      await recordActivity(env, { instance_id: ID, provider: "agent37" }, { busy: true, idleSince: null, sleepsAt: null, runningAgents, reportedAt: NOW - hoursAgo * HOUR }, NOW);
    }
    if (first) await run(first);
    let asked = 0;
    await runCloudMinuteCron({ ...env, AGENT37_API_KEY: "key" } as CloudEnv, {
      now: NOW,
      provider: {
        ...provider,
        listInstances: async () => [{ id: ID, status: "running", metadata: {}, resources: { cpu: 2, memory: 4, disk: 4 } }],
        getInstance: async () => ({ id: ID, status: "running" }),
        billing: async () => ({ balanceUsd: 500, autoTopUpEnabled: true }),
        exec: async () => {
          asked += 1;
          return { exitCode: 0, stdout: JSON.stringify({ v: 1, busy: true, ...says }), stderr: "" };
        },
      } as unknown as CloudProvider,
    });
    expect([asked, updates]).toEqual([says ? 1 : 0, expected]);
    expect(await computer()).toMatchObject({ template_version: expected[0] ?? "ade@60" });
  });

  it("reads tracks in batches only for eligible computers and picks up account changes next tick", async () => {
    await setStatus("running", NOW - 30 * HOUR, "seen_by_tick");
    await run("insert into cloud_settings (key, value, updated_at) values ('template_version_stable', 'ade@60', ?)", NOW);
    const users = ["shared", "shared", "legacy", "expired", "default", "active"];
    const ids = [ID, ...users.map((_, i) => `computer-${i}`)];
    for (const [i, user] of users.entries()) {
      await run(`insert into cloud_computers (instance_id, user_id, type, cpu, memory_gb, disk_gb, multiplier_milli,
        status, status_changed_at, created_at, template_version, channel)
        values (?, ?, 'default', 2, 4, 4, 1000, 'running', ?, ?, 'ade@60', 'stable')`,
        ids[i + 1], user, NOW - 30 * HOUR, NOW - 30 * HOUR);
    }
    await run("update cloud_computers set machine_key = instance_id");
    await run("insert into machines (user_id, machine_key, last_seen_at) select user_id, instance_id, ? from cloud_computers", NOW);
    for (const id of ids) {
      await recordActivity(env, { instance_id: id, provider: "agent37" }, {
        busy: true, idleSince: null, sleepsAt: null, runningAgents: id === ids.at(-1) ? 1 : 0, reportedAt: NOW - 7 * HOUR,
      }, NOW);
    }
    await run("insert into account_update_tracks values ('user_1', 'stable', ?), ('shared', 'beta', ?)", NOW, NOW);
    const cutoff = NOW - 30 * 24 * HOUR;
    for (const [user, seen] of [["user_1", NOW], ["legacy", cutoff], ["expired", cutoff - 1]] as const) {
      await run("insert into machines (user_id, machine_key, update_track, last_seen_at) values (?, 'personal', 'beta', ?)", user, seen);
    }

    const prepare = vi.spyOn(env.DB, "prepare");
    const check = async (now: number) => {
      const asked: string[] = [];
      prepare.mockClear();
      await runCloudMinuteCron({ ...env, AGENT37_API_KEY: "key" } as CloudEnv, {
        now,
        provider: {
          ...provider,
          listInstances: async () => ids.map((id) => ({ id, status: "running", metadata: {}, resources: { cpu: 2, memory: 4, disk: 4 } })),
          getInstance: async (id: string) => ({ id, status: "running" }),
          billing: async () => ({ balanceUsd: 500, autoTopUpEnabled: true }),
          exec: async (id: string) => {
            asked.push(id);
            return { exitCode: 0, stdout: JSON.stringify({ v: 1, busy: true, reasons: ["terminal"] }), stderr: "" };
          },
        } as unknown as CloudProvider,
      });
      const sql = prepare.mock.calls.map(([query]) => query);
      return {
        accounts: sql.filter((query) => /from\s+account_update_tracks/i.test(query)).length,
        heartbeats: sql.filter((query) => /from\s+machines\b/i.test(query) && /update_track/i.test(query)).length,
        asked: asked.sort(),
      };
    };
    // Explicit Stable beats a recent Beta heartbeat. The legacy cutoff is inclusive.
    expect(await check(NOW)).toEqual({ accounts: 1, heartbeats: 1, asked: ids.slice(1, 4) });
    expect((await computer()).channel).toBe("stable");
    await run("update account_update_tracks set track = 'stable' where user_id = 'shared'");
    await run("insert into account_update_tracks select distinct user_id, 'stable', ? from cloud_computers where user_id in ('legacy', 'expired', 'default')", NOW);
    // The only account still missing a preference has an active agent.
    expect(await check(NOW + 10 * MINUTE)).toEqual({ accounts: 1, heartbeats: 0, asked: [] });
    expect((await env.DB.prepare("select count(*) as n from cloud_computers where channel = 'beta'").first<{ n: number }>())?.n).toBe(0);
    await run("update cloud_computer_activity set running_agents = 1");
    await run("update machines set last_seen_at = ? where machine_key != 'personal'", NOW + 20 * MINUTE);
    expect(await check(NOW + 20 * MINUTE)).toEqual({ accounts: 0, heartbeats: 0, asked: [] });
    expect(updates).toEqual([]);
  });

  it("keeps explicit and legacy choices isolated across a large set of accounts", async () => {
    const users = Array.from({ length: 105 }, (_, i) => `user-${i}`);
    await run("insert into account_update_tracks values ('user-0', 'stable', ?), ('user-104', 'beta', ?)", NOW, NOW);
    await run("insert into machines (user_id, machine_key, update_track, last_seen_at) select value, 'personal', 'beta', ? from json_each(?)",
      NOW, JSON.stringify(["user-0", "user-99", "user-100"]));
    const tracks = await resolveCloudAccountTracks(env, [...users, ...users], NOW);
    expect(tracks.size).toBe(users.length);
    expect(tracks.get("user-0")).toEqual({ track: "stable", source: "account", updatedAt: NOW });
    expect(tracks.get("user-104")).toEqual({ track: "beta", source: "account", updatedAt: NOW });
    for (const id of users.slice(1, -1)) {
      const legacy = id === "user-99" || id === "user-100";
      expect(tracks.get(id)).toEqual({ track: legacy ? "beta" : "stable", source: legacy ? "heartbeat_fallback" : "default", updatedAt: null });
    }
  });

  it("an update's minutes stay free on a computer that is still awake when their day is settled", async () => {
    await run(`insert into cloud_accounts (user_id, plan, included_milli, period_start, period_end, created_at, updated_at)
      values ('user_1', 'pro', 100000, ?, ?, ?, ?)`, NOW - 48 * HOUR, NOW + 480 * HOUR, NOW, NOW);
    await run("insert into cloud_settings (key, value, updated_at) values ('last_daily_day', '2026-12-22', ?)", NOW);
    await setStatus("running", NOW - HOUR, "user");
    await startCloudUpdate(env, provider, await computer(), { reason: "idle", target: "ade@70", expectsReport: true, now: NOW });
    await recordBootReport(env, await computer(), "1.2.3", NOW + 10 * MINUTE, { health: { dbHealthy: true } });
    const read = await computer();
    // It ran from 11:00 to the end of the day: 13 hours at the provider, 10 minutes of them for the update.
    await runCloudMinuteCron({ ...env, AGENT37_API_KEY: "key" } as CloudEnv, {
      now: NOW + 14 * HOUR + 5 * MINUTE,
      provider: {
        ...provider,
        listInstances: async () => [{ id: ID, status: "running", metadata: {}, resources: { cpu: 2, memory: 4, disk: 4 } }],
        getInstance: async () => ({ id: ID, status: "running" }),
        billing: async () => ({ balanceUsd: 500, autoTopUpEnabled: true }),
        usage: async ({ from }: { from: string }) => ({ instances: from === "2026-12-22" ? [{ id: ID, awakeMinutes: 13 * 60, costMicros: 10_000, computeMicros: null, diskMicros: null }] : [] }),
      } as unknown as CloudProvider,
    });
    const day = () => env.DB.prepare("select metered_ms, free_ms, provider_minutes, corrected_milli from cloud_computer_days where day = '2026-12-22'").first();
    const settled = { metered_ms: 13 * HOUR - 10 * MINUTE, free_ms: 10 * MINUTE, provider_minutes: 13 * 60, corrected_milli: 0 };
    expect(await day()).toEqual(settled);
    // A sleep that read the free window before the day was settled doesn't write it again.
    await env.DB.batch(statusChangeStatements(env, { ...read, awake_since: (await computer()).awake_since }, "sleeping", NOW + 15 * HOUR, "user"));
    expect(await day()).toEqual(settled);
    expect(await computer()).toMatchObject({ status: "sleeping", awake_since: null });
  });

  it("the sign-in it is handed goes through on an old DAEX that a dead brain's lock blocks, and a lock in use stays", () => {
    const home = fs.mkdtempSync(path.join(os.tmpdir(), "ade-sign-in-"));
    try {
      const lock = path.join(home, "secrets", "credentials.json.enc.lock");
      // Never the real `pkill`: this one only stands in for it on the PATH.
      fs.mkdirSync(path.join(home, "bin")), fs.mkdirSync(path.dirname(lock));
      fs.writeFileSync(path.join(home, "bin", "pkill"), "#!/bin/sh\nexit 0\n", { mode: 0o755 });
      const hand = (lockAgeMs: number) => {
        fs.writeFileSync(lock, JSON.stringify({ pid: process.pid }));
        fs.utimesSync(lock, new Date(Date.now() - lockAgeMs), new Date(Date.now() - lockAgeMs));
        const said = execFileSync("/bin/sh", ["-c", handCopyJoinCommand("launch-1", "code-1")], {
          encoding: "utf8", env: { ADE_HOME: home, PATH: `${path.join(home, "bin")}:/usr/bin:/bin` },
        });
        return [said.trim(), fs.existsSync(lock)];
      };
      expect(hand(5_000)).toEqual(["handed", true]);
      expect(hand(5 * MINUTE)).toEqual(["handed", false]);
      expect(JSON.parse(fs.readFileSync(path.join(home, "cloud", "launch-join.json"), "utf8"))).toEqual({ launchId: "launch-1", join: "code-1" });

      // A sign-in again ends what sign-in is there, which can only be another account's; a signed-out computer has none to end.
      for (const [signedIn, ended] of [[true, true], [false, false]]) {
        const log = path.join(home, "logout");
        fs.rmSync(log, { force: true });
        fs.writeFileSync(path.join(home, "bin", "ade"), `#!/bin/sh\n[ "$1" = logout ] && echo x > "${log}"\necho '${JSON.stringify({ signedIn }, null, 2)}'\n`, { mode: 0o755 });
        expect(execFileSync("/bin/sh", ["-c", handCopyJoinCommand("launch-1", "code-1", "user_1")], {
          encoding: "utf8", env: { ADE_HOME: home, HOME: home, PATH: `${path.join(home, "bin")}:/usr/bin:/bin` },
        }).trim()).toBe("handed");
        expect(fs.existsSync(log)).toBe(ended);
      }
    } finally {
      fs.rmSync(home, { recursive: true, force: true });
    }
  });

  it("stops putting off an image that three wakes in a row never heard from", async () => {
    for (const start of [NOW, NOW + 30 * MINUTE, NOW + 60 * MINUTE]) {
      expect(said("cloud.update_failed_while_resting")).toBe(false);
      await wake(start);
      // A client's read may log a person's Sleep first, so this alone proves nothing about the image.
      await setStatus("sleeping", start + 2 * MINUTE, "seen");
      await tick(start + 21 * MINUTE);
    }
    expect(await computer()).toMatchObject({ update_state: "failed", update_failed_template: "ade@70" });
    expect(said("cloud.update_failed_while_resting")).toBe(true);
    expect(await wake(NOW + 90 * MINUTE)).toBeNull();
  });

  it.each<[string, Array<[string, number, string]>]>([
    ["woken on it, then seen stopped", [["stopped", 2, "seen_by_tick"], ["running", 3, "wake"], ["stopped", 5, "seen_by_tick"]]],
    ["booted by the update itself, then seen stopped", [["running", 1, "seen_by_tick"], ["stopped", 8, "seen_by_tick"]]],
    ["awake long enough to report before someone slept it", [["running", 1, "seen_by_tick"], ["sleeping", 14, "user"]]],
  ])("fails with an alert when the computer had its chance: %s", async (_label, steps) => {
    await wake(NOW);
    for (const [status, minute, reason] of steps) await setStatus(status, NOW + minute * MINUTE, reason);
    await tick(NOW + 21 * MINUTE);
    const row = await computer();
    expect(row).toMatchObject({ update_state: "failed", update_failed_template: "ade@70" });
    expect(row.update_error).not.toContain("going back");
    expect(updates).toEqual(["ade@70"]);
    expect(said("cloud.update_failed_while_resting")).toBe(true);
  });

  it("rolls a stranded failed resting computer back to previous_template on wake, respecting db_compat_level and concurrency", async () => {
    await wake(NOW);
    await setStatus("running", NOW + MINUTE, "seen_by_tick");
    await setStatus("sleeping", NOW + 12 * MINUTE, "seen_by_tick");
    await tick(NOW + 21 * MINUTE);
    const stranded = await computer();
    expect(stranded).toMatchObject({ template_version: "ade@70", previous_template: "ade@60", update_state: "failed", update_failed_template: "ade@70" });
    expect(needsFailedUpdateRollbackOnWake(stranded)).toBe(true);

    // Concurrent duplicate claim: first rolls back to ade@60, second sees already_in_flight.
    const [first, second] = await Promise.all([
      rollbackFailedRestingUpdate(env, provider, { ...stranded }, NOW + 25 * MINUTE),
      rollbackFailedRestingUpdate(env, provider, { ...stranded }, NOW + 25 * MINUTE + 1),
    ]);
    expect([first.outcome, second.outcome].sort()).toEqual(["already_in_flight", "rolled_back"]);
    expect(updates).toEqual(["ade@70", "ade@60"]);

    // Boot report on the rolled-back image keeps the woken computer awake and retains the failed-template exclusion.
    const booted = await recordBootReport(env, await computer(), "1.2.3", NOW + 27 * MINUTE, { health: { dbHealthy: true } });
    expect(booted.sleepWhenIdle).toBe(false);
    expect(booted.closedFreeWindow).toBe(true);
    const recovered = await computer();
    expect(recovered).toMatchObject({ template_version: "ade@60", update_failed_template: "ade@70", update_started_at: null });
    expect(needsFailedUpdateRollbackOnWake(recovered)).toBe(false);
    expect(automaticUpdateTarget(recovered, await readUpdateTargets(env), NOW + 30 * MINUTE)).toBeNull();
  });

  it("is never started on its old image by a second wake between the claim and the provider's answer, and rests again when the claim fails", async () => {
    let asked: string[] = [];
    vi.stubGlobal("fetch", async (url: string | URL | Request, init?: RequestInit) => {
      if (init?.method === "POST") asked.push(String(url).split("/").pop()!);
      return Response.json({ status: "running" });
    });
    let failsAfterClaim = false;
    /** Right after a claim, before anything else is written: a second wake, and then maybe a database that fails. */
    const racing = () => {
      let second = true;
      return {
        batch: (statements: Parameters<typeof env.DB.batch>[0]) => env.DB.batch(statements),
        prepare: (sql: string) => {
          const statement = env.DB.prepare(sql);
          if (!second || !sql.includes("insert into cloud_computer_update_meta")) return statement;
          return { bind: (...params: unknown[]) => ({ run: async () => {
            second = false;
            // The first wake can still fail: "awake" would drop the pull request's change.
            expect(await prWakeComputer({ ...env, AGENT37_API_KEY: "key" } as CloudEnv)(await computer(), NOW)).toBe("refused:computer_updating");
            expect(asked).toEqual([]);
            if (failsAfterClaim) throw new Error("database");
            return await statement.bind(...params).run();
          } }) };
        },
      } as unknown as CloudEnv["DB"];
    };
    const racedWake = async (now: number) => {
      asked = [];
      await prWakeComputer({ ...env, DB: racing(), AGENT37_API_KEY: "key" } as CloudEnv)(await computer(), now);
      return asked;
    };
    failsAfterClaim = true;
    // The wake goes on without the update.
    expect(await racedWake(NOW)).toEqual(["start"]);
    expect(await computer()).toMatchObject({ status: "running", template_version: "ade@60", update_state: null });
    await setStatus("sleeping", NOW + 5 * MINUTE, "user");
    failsAfterClaim = false;
    const later = NOW + 90 * MINUTE;
    expect(await racedWake(later)).toEqual(["update"]);
    // The same for a wake that goes back to the version before.
    await setStatus("sleeping", later + 12 * MINUTE, "seen_by_tick");
    await run("update cloud_computers set update_state = 'failed', update_failed_template = 'ade@70', update_started_at = null");
    expect(await racedWake(later + 60 * MINUTE)).toEqual(["update"]);
    expect(await computer()).toMatchObject({ status: "running", template_version: "ade@60" });
  });

  it("keeps a pull request's change when another wake took the update after this one read the computer", async () => {
    vi.stubGlobal("fetch", async () => Response.json({ status: "sleeping" }));
    let taken = false;
    const DB = {
      batch: (statements: Parameters<typeof env.DB.batch>[0]) => env.DB.batch(statements),
      prepare: (sql: string) => {
        const statement = env.DB.prepare(sql);
        if (taken || !sql.includes("from cloud_settings where key in")) return statement;
        return { bind: (...params: unknown[]) => ({ all: async () => {
          taken = true;
          await run("update cloud_computers set status = 'updating', update_state = 'updating', update_reason = 'wake', update_started_at = ?", NOW);
          return await statement.bind(...params).all();
        } }) };
      },
    } as unknown as CloudEnv["DB"];
    const outcome = await prWakeComputer({ ...env, DB, AGENT37_API_KEY: "key" } as CloudEnv)(await computer(), NOW);
    expect([taken, outcome]).toEqual([true, "refused:computer_updating"]);
  });

  it("goes back first, then tries a newer image, and ends usable on the version before", async () => {
    await run(`insert into cloud_accounts (user_id, plan, included_milli, period_start, period_end, created_at, updated_at)
      values ('user_1', 'free', 100000, ?, ?, ?, ?)`, NOW - 60 * MINUTE, NOW + 30 * 24 * 60 * MINUTE, NOW, NOW);
    let starts = 0;
    let refused: string[] = [];
    let other: Promise<unknown> | null = null;
    vi.stubGlobal("fetch", async (url: string | URL | Request, init?: RequestInit) => {
      if (String(url).endsWith("/start")) {
        starts += 1;
        if (refused.includes("start")) return Response.json({ error: { code: "unavailable" } }, { status: 503 });
      } else if (init?.method !== "POST" && other) {
        await other;
        return Response.json({ id: ID, status: "sleeping" });
      }
      if (String(url).endsWith("/update")) {
        const { template } = JSON.parse(String(init?.body));
        updates.push(template);
        if (refused.includes(template)) return Response.json({ error: { code: "unavailable" } }, { status: 503 });
      }
      return Response.json({ status: "running" });
    });
    const realWake = async (now: number, by = prWakeComputer) => {
      updates = [];
      expect(await by({ ...env, AGENT37_API_KEY: "key" } as CloudEnv)(await computer(), now)).toBe("woken");
      return updates;
    };
    const restsAfter = async (now: number) => {
      await setStatus("running", now + MINUTE, "seen_by_tick");
      await setStatus("sleeping", now + 12 * MINUTE, "seen_by_tick");
      await tick(now + 21 * MINUTE);
    };
    /** A wake whose computer runs for 11 minutes, says nothing and goes to rest. */
    const silentWake = async (now: number, by = prWakeComputer) => {
      const installed = await realWake(now, by);
      await restsAfter(now);
      return installed;
    };
    const channelImage = (image: string) => run("update cloud_settings set value = ?", image);
    expect(await silentWake(NOW)).toEqual(["ade@70"]);
    // It goes back first, whatever the channel has by now, and a timed wake does it too.
    await channelImage("ade@101");
    expect(await silentWake(NOW + 60 * MINUTE, linuxTimedWakeCheck as unknown as typeof prWakeComputer)).toEqual(["ade@60"]);
    // The channel was moved to an image older than the one that failed: going back is still the only way, also while that must wait.
    await channelImage("ade@65");
    expect(await realWake(NOW + 82 * MINUTE)).toEqual([]);
    await restsAfter(NOW + 82 * MINUTE);
    expect(await silentWake(NOW + 120 * MINUTE)).toEqual(["ade@60"]);

    // The provider refuses the newer image, and going back with it: neither is given up.
    await channelImage("ade@101");
    refused = ["ade@101", "ade@60"];
    const stale = await computer();
    expect(await realWake(NOW + 180 * MINUTE)).toEqual(["ade@101", "ade@60"]);
    await setStatus("sleeping", NOW + 185 * MINUTE, "user");
    refused = ["ade@101"];
    expect(await silentWake(NOW + 200 * MINUTE)).toEqual(["ade@60"]);
    expect(await silentWake(NOW + 300 * MINUTE)).toEqual(["ade@101", "ade@60"]);

    refused = [];
    const newer = NOW + 400 * MINUTE;
    expect(await realWake(newer)).toEqual(["ade@101"]);
    expect(await computer()).toMatchObject({ template_version: "ade@101", previous_template: "ade@60", update_state: "updating" });
    // It stays awake and silent, on the newer image and then on the one before.
    await tick(newer + 21 * MINUTE);
    expect(updates).toEqual(["ade@101", "ade@60"]);
    // Asleep before it reported: the rollback ends, so nothing waits for it for good.
    await setStatus("sleeping", newer + 23 * MINUTE, "user");
    await tick(newer + 42 * MINUTE);
    expect(await computer()).toMatchObject({ template_version: "ade@60", update_failed_template: "ade@101", update_started_at: null });
    // A wake that read the row before all this can't install it again.
    await expect(startCloudUpdate(env, provider, stale, { reason: "wake", target: "ade@101", expectsReport: true, now: newer + 43 * MINUTE })).rejects.toThrow();

    starts = 0;
    expect(await realWake(newer + 60 * MINUTE)).toEqual([]);
    expect(starts).toBe(1);
    expect((await recordBootReport(env, await computer(), "1.2.3", newer + 62 * MINUTE, { health: { dbHealthy: true } })).dbHealthy).toBe(true);
    await setStatus("sleeping", newer + 70 * MINUTE, "user");
    await channelImage("ade@102");

    // Two wakes at once, and the provider refuses all that the one that gets the update asks: the other one starts the computer, and does not only say so.
    refused = ["ade@102", "start"];
    starts = 0;
    updates = [];
    const row = await computer();
    const both = [0, 1].map(() => prWakeComputer({ ...env, AGENT37_API_KEY: "key" } as CloudEnv)(row, newer + 80 * MINUTE));
    other = Promise.race(both).then(() => { refused = []; });
    expect((await Promise.all(both)).sort()).toEqual(["failed", "woken"]);
    expect([updates, starts, (await computer()).status]).toEqual([["ade@102"], 2, "running"]);
    other = null;
    await setStatus("sleeping", newer + 90 * MINUTE, "user");
    expect(await realWake(newer + 150 * MINUTE)).toEqual(["ade@102"]);

    // A wake that read the row, then waited while another one brought the computer back and it reported. The
    // provider can't say how it is: the row can, and nothing interrupts it.
    await restsAfter(newer + 150 * MINUTE);
    await channelImage("ade@103");
    const back = newer + 240 * MINUTE;
    updates = [];
    starts = 0;
    let first: (() => Promise<void>) | null = async () => {
      expect(await prWakeComputer({ ...env, AGENT37_API_KEY: "key" } as CloudEnv)(await computer(), back)).toBe("woken");
      await recordBootReport(env, await computer(), "1.2.3", back + MINUTE, { health: { dbHealthy: true } });
      other = Promise.reject(new Error("no answer"));
      other.catch(() => undefined);
    };
    const waits = {
      batch: (statements: Parameters<typeof env.DB.batch>[0]) => env.DB.batch(statements),
      prepare: (sql: string) => {
        const statement = env.DB.prepare(sql);
        if (!first || !sql.includes("from cloud_settings where key in")) return statement;
        return { bind: (...params: unknown[]) => ({ all: async () => {
          const run = first;
          first = null;
          await run?.();
          return await statement.bind(...params).all();
        } }) };
      },
    } as unknown as CloudEnv["DB"];
    expect(await prWakeComputer({ ...env, DB: waits, AGENT37_API_KEY: "key" } as CloudEnv)(await computer(), back)).toBe("woken");
    expect([updates, starts]).toEqual([["ade@60"], 0]);
    expect(await computer()).toMatchObject({ status: "running", template_version: "ade@60" });
  });

  it("blocks rollback-on-wake when persistent disk db_compat_level exceeds previous_db_compat_level and suppresses stale resting alerts", async () => {
    await wake(NOW);
    await setStatus("running", NOW + MINUTE, "seen_by_tick");
    await setStatus("sleeping", NOW + 12 * MINUTE, "seen_by_tick");
    const staleSnapshot = await computer();
    // Concurrent healthy /booted wins before the stale cron snapshot runs failUpdate.
    await recordBootReport(env, await computer(), "1.2.3", NOW + 19 * MINUTE, { health: { dbHealthy: true } });
    await runCloudAutoUpdates(env, provider, [staleSnapshot], NOW + 21 * MINUTE);
    expect(said("cloud.update_failed_while_resting")).toBe(false);
    expect(await computer()).toMatchObject({ template_version: "ade@70", update_state: null });

    // Raised db_compat_level blocks rolling back to an incompatible previous image.
    await run("update cloud_computers set status = 'sleeping', template_version = 'ade@70', previous_template = 'ade@60', update_state = 'failed', update_reason = 'wake', update_started_at = null, update_failed_template = 'ade@70' where instance_id = ?", ID);
    await run("update cloud_computer_update_meta set db_compat_level = 2, previous_db_compat_level = 1 where instance_id = ?", ID);
    const blocked = await rollbackFailedRestingUpdate(env, provider, await computer(), NOW + 30 * MINUTE);
    expect(blocked.outcome).toBe("blocked_db_compat");
    expect(updates).toEqual(["ade@70"]);

    // Unconfirmed wake_rollback timeout (still holding in_flight_started_at) restores template_version so a later wake can retry rolling back.
    const startedAt = NOW + 40 * MINUTE;
    await run("update cloud_computers set status = 'sleeping', template_version = 'ade@60', previous_template = 'ade@60', update_state = 'failed', update_reason = 'wake_rollback', update_started_at = ?, update_failed_template = 'ade@70' where instance_id = ?", startedAt, ID);
    await run("update cloud_computer_update_meta set db_compat_level = 1, previous_db_compat_level = 1, in_flight_started_at = ?, updated_at = ? where instance_id = ?", startedAt, startedAt, ID);
    await runCloudAutoUpdates(env, provider, [await computer()], startedAt + 21 * MINUTE);
    const afterTimeout = await computer();
    expect(afterTimeout).toMatchObject({ template_version: "ade@70", update_reason: "wake", update_started_at: null });
    expect(needsFailedUpdateRollbackOnWake(afterTimeout)).toBe(true);
    // Inside the 5-minute cooldown right after timeout, rapid wakes fall through instead of hammering the provider.
    const cooling = await rollbackFailedRestingUpdate(env, provider, afterTimeout, startedAt + 22 * MINUTE);
    expect(cooling.outcome).toBe("cooldown");

    // The provider refused the rollback of an awake computer: its next wake can still go back.
    const failing = NOW + 120 * MINUTE;
    await run("update cloud_computers set status = 'running', status_changed_at = ?, template_version = 'ade@70', previous_template = 'ade@60', update_state = 'updating', update_reason = 'wake', update_started_at = ?, update_failed_template = null where instance_id = ?", failing, failing, ID);
    await runCloudAutoUpdates(env, { updateInstance: async () => { throw new Error("503"); } }, [await computer()], failing + UPDATE_BOOT_REPORT_MS);
    await setStatus("sleeping", failing + 30 * MINUTE, "user");
    expect(await computer()).toMatchObject({ template_version: "ade@70", update_state: "failed", update_started_at: null });
    expect(needsFailedUpdateRollbackOnWake(await computer())).toBe(true);
  });
});
