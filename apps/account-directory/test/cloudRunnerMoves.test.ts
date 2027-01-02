import { describe, expect, it } from "vitest";
import { computer, INSTANCE, NOW, OWNER, providerCalls } from "./cloudAccountHarness";
import { MOVE, TARGET, time, harness, shell, seedLarge, job, start, refusal, record, drive, signIn } from "./cloudMoveHarness";

describe("a borrowed lane runner's move", () => {
  const LANE = "lane-runner";
  const CHAT = "chat-runner";
  const RUNNER_LAUNCH = "3a4b5c6d-7e8f-4a9b-8c0d-1e2f3a4b5c6d";
  /** The lane's runner computer: the source this account seeded, owned by `LANE`. */
  const seedLaneRunner = () => {
    seedLarge(10);
    harness.insert("cloud_chat_runners", { instance_id: INSTANCE, user_id: OWNER, chat_id: CHAT, lane_id: LANE, generation: 1, project_origin: null, created_at: NOW });
  };
  const runnerLaunch = async (launchId = RUNNER_LAUNCH) =>
    await harness.send(OWNER, "POST", "/cloud/launches", { launchId, kind: "runner", chatSessionId: CHAT, runnerLaneId: LANE, os: "linux" });
  const runnerLinks = () => harness.rows("select instance_id, lane_id, generation from cloud_chat_runners where user_id = ? order by generation", OWNER);
  const ensuredId = async () => {
    const response = await runnerLaunch();
    expect(response.status).toBe(200);
    return (await response.json() as { instanceId: string }).instanceId;
  };
  const busy = async () => {
    const response = await runnerLaunch();
    expect([response.status, (await refusal(response)).code]).toEqual([409, "computer_busy"]);
  };

  it("keeps both ends out of ensure during a pending move and leaves only the target active", async () => {
    seedLaneRunner();
    expect(await ensuredId()).toBe(INSTANCE);
    expect(providerCalls(harness, /POST .*\/instances$/)).toEqual([]);

    expect((await start()).status).toBe(201);
    await busy();
    await drive("join");
    // The target exists and already carries the next generation, but the move has not verified it yet.
    expect(computer(harness, TARGET)).toMatchObject({ request_id: job().target_launch_id });
    expect(runnerLinks()).toEqual([
      { instance_id: INSTANCE, lane_id: LANE, generation: 1 },
      { instance_id: TARGET, lane_id: LANE, generation: 2 },
    ]);
    await busy();

    await signIn();
    await drive("copy");
    await busy();
    shell.copy = "0";
    await drive("end");
    expect(await record()).toMatchObject({ state: "done", sourceDeleted: true });

    expect(await ensuredId()).toBe(TARGET);
    expect(runnerLinks()).toEqual([{ instance_id: TARGET, lane_id: LANE, generation: 2 }]);
    expect(providerCalls(harness, /POST .*\/instances$/)).toHaveLength(1);
  });

  it("keeps the source out of ensure through a failed move's undo, then returns the source and retires the target's link", async () => {
    seedLaneRunner();
    expect((await start()).status).toBe(201);
    await drive("join");
    await signIn();
    await drive("copy");
    // Hold the undo at its first check so the failed move's undo state is observable, and refuse the target's delete so
    // the provider keeps both machines alive.
    harness.exec("update cloud_computers set idle_deleting_at = ? where instance_id = ?", time.now, INSTANCE);
    shell.copy = "2";
    await drive("undo");
    expect([job().state, job().step]).toEqual(["failed", "undo"]);
    await busy();
    expect(providerCalls(harness, /POST .*\/instances$/)).toHaveLength(1);

    harness.net.once.push({ match: new RegExp(`DELETE .*/instances/${TARGET}$`), reply: harness.net.reply({ error: { code: "upstream_error" } }, 502) });
    harness.exec("update cloud_computers set idle_deleting_at = null where instance_id = ?", INSTANCE);
    harness.exec("update cloud_jobs set next_at = ? where job_id = ?", time.now, MOVE);
    await drive("end");

    expect(await record()).toMatchObject({ state: "failed" });
    expect(computer(harness, TARGET).mac_delete_after_save_at).not.toBeNull();
    expect(harness.net.instances.has(TARGET)).toBe(true);
    expect(await ensuredId()).toBe(INSTANCE);
    expect(runnerLinks()).toEqual([{ instance_id: INSTANCE, lane_id: LANE, generation: 1 }]);
    expect(providerCalls(harness, /POST .*\/instances$/)).toHaveLength(1);
  });

  it("does not return a restarting borrowed runner to ensure or buy a replacement", async () => {
    seedLaneRunner();
    harness.exec("update cloud_computers set status = 'restarting' where instance_id = ?", INSTANCE);
    harness.net.instances.get(INSTANCE)!.status = "restarting";
    await busy();
    expect(providerCalls(harness, /POST .*\/instances$/)).toEqual([]);

    harness.exec("update cloud_computers set status = 'running' where instance_id = ?", INSTANCE);
    harness.net.instances.get(INSTANCE)!.status = "running";
    expect(await ensuredId()).toBe(INSTANCE);
  });
});
