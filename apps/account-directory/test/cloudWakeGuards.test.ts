import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { runCloudMinuteCron } from "../src/cloud/cron";
import { runMacTick } from "../src/cloud/macProvider";
import { createCloudProvider } from "../src/cloud/provider";
import {
  buildCloudHarness,
  computer,
  HOUR,
  INSTANCE,
  NOW,
  OWNER,
  provide,
  providerCalls,
  seedAccount,
  seedComputer,
  type Harness,
  type Row,
} from "./cloudAccountHarness";
import { stubCloudMac } from "./cloudMacFixture";
import { mintToken } from "./jwks";

const PRO: Row = {
  plan: "paid",
  paid_plan: "pro",
  included_milli: 1_600_000,
  stripe_customer_id: "cus_1",
  stripe_subscription_id: "sub_1",
  stripe_status: "active",
};
const MAC_ID = `mac${"1234567890abcdef".repeat(2)}`;
const MIN = 60_000;

let clock = NOW;
let harness: Harness;

beforeEach(async () => {
  clock = NOW;
  const token = await mintToken({ sub: OWNER });
  vi.spyOn(Date, "now").mockImplementation(() => clock);
  harness = buildCloudHarness({ getToken: () => token, getClock: () => clock });
});

afterEach(() => {
  vi.restoreAllMocks();
});

describe("DAEX Cloud hung-VM backstop and zero-work wake-thrash guard", () => {
  it("sleeps a stuck-idle Linux VM after 90m with 0 running agents while preserving a 45m active terminal build and a running-agent VM", async () => {
    seedAccount(harness, OWNER, PRO);
    seedComputer(harness, {
      instance_id: INSTANCE,
      status: "running",
      awake_since: NOW - 100 * MIN,
      last_awake_at: NOW - 100 * MIN,
      status_changed_at: NOW - 100 * MIN,
      last_active_at: NOW - 100 * MIN,
      machine_key: "mk-idle",
    });
    harness.exec("insert into machines (user_id, machine_key, name, last_seen_at, created_at) values (?, 'mk-idle', 'box', ?, ?)", OWNER, NOW - MIN, NOW - 2 * HOUR);
    harness.exec("insert into cloud_computer_activity (instance_id, busy, running_agents, reported_at, agents_quiet_since) values (?, 1, 0, ?, ?)", INSTANCE, NOW - MIN, NOW - 95 * MIN);
    provide(harness, INSTANCE, "running");

    // A 45-minute build with 0 agents (under 90m) must NEVER be interrupted.
    seedComputer(harness, {
      instance_id: "build45min",
      status: "running",
      awake_since: NOW - 45 * MIN,
      last_awake_at: NOW - 45 * MIN,
      status_changed_at: NOW - 45 * MIN,
      last_active_at: NOW - 45 * MIN,
      machine_key: "mk-build",
    });
    harness.exec("insert into machines (user_id, machine_key, name, last_seen_at, created_at) values (?, 'mk-build', 'box-build', ?, ?)", OWNER, NOW - MIN, NOW - HOUR);
    harness.exec("insert into cloud_computer_activity (instance_id, busy, running_agents, reported_at, agents_quiet_since) values (?, 1, 0, ?, ?)", "build45min", NOW - MIN, NOW - 45 * MIN);
    provide(harness, "build45min", "running");

    // Second computer actively running an agent must NEVER be slept by the backstop.
    seedComputer(harness, {
      instance_id: "active9999",
      status: "running",
      awake_since: NOW - 100 * MIN,
      last_awake_at: NOW - 100 * MIN,
      status_changed_at: NOW - 100 * MIN,
      last_active_at: NOW - 100 * MIN,
      machine_key: "mk-busy",
    });
    harness.exec("insert into machines (user_id, machine_key, name, last_seen_at, created_at) values (?, 'mk-busy', 'box2', ?, ?)", OWNER, NOW - MIN, NOW - 2 * HOUR);
    harness.exec("insert into cloud_computer_activity (instance_id, busy, running_agents, reported_at, agents_quiet_since) values (?, 1, 1, ?, null)", "active9999", NOW - MIN);
    provide(harness, "active9999", "running");

    await runCloudMinuteCron(harness.env, { now: clock, provider: createCloudProvider("provider-key") });
    expect(computer(harness, INSTANCE).status).toBe("sleeping");
    expect(computer(harness, "build45min").status).toBe("running");
    expect(computer(harness, "active9999").status).toBe("running");
    expect(harness.row("select action, reason from cloud_power_log where instance_id = ? order by created_at desc limit 1", INSTANCE))
      .toEqual({ action: "sleep", reason: "hung_backstop" });
  });

  it("does not advance last_active_at on busy keep-awake pings and stops a hung Mac instead of extending it", async () => {
    seedAccount(harness, OWNER, PRO);
    const macProvider = stubCloudMac(harness.env, MAC_ID, () => clock);
    harness.exec("insert or replace into cloud_settings (key, value, updated_at) values ('mac_computers', 'all', ?)", NOW);
    const deadline = NOW + 10 * MIN;
    macProvider.session.activity = { hard_deadline_at: deadline };
    seedComputer(harness, {
      instance_id: MAC_ID,
      type: "mac",
      provider: "nomac",
      os: "mac",
      status: "running",
      awake_since: NOW - 2 * HOUR,
      last_awake_at: NOW - 2 * HOUR,
      status_changed_at: NOW - 2 * HOUR,
      last_active_at: NOW - 2 * HOUR,
      machine_key: "mk-mac",
      mac_session_id: "ses_mac",
      mac_state: "running",
      mac_label: `adem:${MAC_ID}`,
      mac_hard_deadline_at: deadline,
    });
    harness.exec("insert into cloud_mac_sessions (session_id, instance_id, user_id, created_at, ready_at, upkeep) values ('ses_mac', ?, ?, ?, ?, 0)", MAC_ID, OWNER, NOW - 2 * HOUR, NOW - 2 * HOUR);
    harness.exec("insert into cloud_computer_activity (instance_id, busy, running_agents, reported_at, agents_quiet_since) values (?, 1, 0, ?, ?)", MAC_ID, NOW - 20 * MIN, NOW - 2 * HOUR);

    // Busy ping after 2h idle must NOT bump last_active_at or call NoMac touch.
    const busyRes = await harness.send(OWNER, "POST", `/cloud/instances/${MAC_ID}/use`, { busy: true });
    expect(busyRes.status).toBe(200);
    expect(computer(harness, MAC_ID).last_active_at).toBe(NOW - 2 * HOUR);
    expect(macProvider.calls.some((call) => call.includes("/touch"))).toBe(false);

    // Mac tick approaches deadline -> stops hung Mac via hung_backstop instead of extending.
    await runMacTick(harness.env, clock);
    expect(macProvider.extensions).toHaveLength(0);
    expect(macProvider.calls.some((call) => call.startsWith("DELETE /mac/sessions/ses_mac"))).toBe(true);
    expect(computer(harness, MAC_ID)).toMatchObject({ status: "stopped", mac_state: "stopped" });
    expect(harness.row("select action, reason from cloud_power_log where instance_id = ? and reason = 'hung_backstop'", MAC_ID))
      .toEqual({ action: "stop", reason: "hung_backstop" });

    vi.unstubAllGlobals();
  });

  it("blocks generic auto-wakes after 3 zero-work wake->idle cycles while allowing explicit user_message and manual_wake", async () => {
    seedAccount(harness, OWNER, PRO);
    seedComputer(harness, {
      instance_id: INSTANCE,
      status: "sleeping",
      awake_since: null,
      last_awake_at: NOW - HOUR,
      status_changed_at: NOW - HOUR,
      last_active_at: NOW - 2 * HOUR,
    });
    provide(harness, INSTANCE, "sleeping");

    // 3 zero-work wake -> idle_request sleep cycles.
    for (let cycle = 0; cycle < 3; cycle += 1) {
      clock += 5 * MIN;
      const startRes = await harness.send(OWNER, "POST", `/cloud/instances/${INSTANCE}/start`, {
        wakeReason: "user_command",
        wakeAction: "ai.watchCursorCloudMirror",
        clientSurface: "desktop",
      });
      expect(startRes.status).toBe(200);
      clock += 3 * MIN;
      const idleRes = await harness.send(OWNER, "POST", `/cloud/instances/${INSTANCE}/idle`, {});
      expect(idleRes.status).toBe(200);
    }

    const guarded = harness.row("select zero_work_wake_streak, wake_guard_until from cloud_wake_guards where instance_id = ?", INSTANCE);
    expect(guarded).toEqual({ zero_work_wake_streak: 3, wake_guard_until: clock + 15 * MIN });

    // 4th generic wake is blocked with 429 cloud_wake_thrash_guard and logged with wake_detail.
    clock += MIN;
    const startsBefore = providerCalls(harness, new RegExp(`POST .*/instances/${INSTANCE}/start$`)).length;
    const blocked = await harness.send(OWNER, "POST", `/cloud/instances/${INSTANCE}/start`, {
      wakeReason: "user_command",
      wakeAction: "chat.recoverContinuity",
      clientSurface: "desktop",
    });
    expect(blocked.status).toBe(429);
    expect(blocked.headers.get("retry-after")).toBeTruthy();
    const blockedBody = await blocked.json() as { error: { code: string } };
    expect(blockedBody.error.code).toBe("cloud_wake_thrash_guard");
    expect(providerCalls(harness, new RegExp(`POST .*/instances/${INSTANCE}/start$`)).length).toBe(startsBefore);
    expect(harness.row("select action, wake_detail from cloud_power_log where instance_id = ? and action = 'wake_blocked_thrash'", INSTANCE))
      .toEqual({ action: "wake_blocked_thrash", wake_detail: "desktop:user_command:chat.recoverContinuity" });

    // Explicit manual_wake bypasses immediately and clears the guard.
    const manual = await harness.send(OWNER, "POST", `/cloud/instances/${INSTANCE}/start`, {
      wakeReason: "manual_wake",
      clientSurface: "desktop",
    });
    expect(manual.status).toBe(200);
    expect(harness.row("select zero_work_wake_streak, wake_guard_until from cloud_wake_guards where instance_id = ?", INSTANCE))
      .toEqual({ zero_work_wake_streak: 0, wake_guard_until: null });
    expect(harness.row("select action, wake_detail from cloud_power_log where instance_id = ? and action = 'wake' order by created_at desc limit 1", INSTANCE))
      .toEqual({ action: "wake", wake_detail: "desktop:manual_wake" });
  });
});
