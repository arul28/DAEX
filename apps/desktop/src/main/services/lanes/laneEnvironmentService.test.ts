import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { LaneEnvInitEvent, LaneEnvInitProgress, LaneSummary } from "../../../shared/types";
import { createLaneEnvironmentService } from "./laneEnvironmentService";

// Real `/bin/sh` commands: the contracts here are process lifecycle (groups,
// detach, teardown kills), which a mocked spawn would only echo back.
const describePosix = process.platform === "win32" ? describe.skip : describe;

const LANE_ID = "0a1b2c3d-4e5f-4a6b-8c7d-9e0f1a2b3c4d";
const roots: string[] = [];
const services: Array<ReturnType<typeof createLaneEnvironmentService>> = [];

afterEach(() => {
  for (const service of services.splice(0)) service.dispose();
  for (const root of roots.splice(0)) fs.rmSync(root, { recursive: true, force: true });
});

function fixture() {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "ade-lane-env-"));
  roots.push(root);
  const projectRoot = path.join(root, "project");
  const adeDir = path.join(projectRoot, ".ade");
  const worktreePath = path.join(root, "lane");
  fs.mkdirSync(adeDir, { recursive: true });
  fs.mkdirSync(worktreePath, { recursive: true });
  const events: LaneEnvInitEvent[] = [];
  const logger = { debug: () => {}, info: () => {}, warn: () => {}, error: () => {} } as never;
  const make = () => {
    const service = createLaneEnvironmentService({ projectRoot, adeDir, logger, broadcastEvent: (event) => events.push(event) });
    services.push(service);
    return service;
  };
  const lane = { id: LANE_ID, name: "steps", branchRef: "ade/steps", worktreePath } as LaneSummary;
  return { projectRoot, adeDir, worktreePath, events, make, lane };
}

const statuses = (progress: LaneEnvInitProgress) => progress.steps.map((step) => `${step.id}:${step.status}`);

describePosix("laneEnvironmentService setup steps", () => {
  it("runs flat setup commands as the one blocking step they always were", async () => {
    const f = fixture();
    const progress = await f.make().initLaneEnvironment(f.lane, {
      setupScript: { commands: ["echo one > a.txt", "echo two > b.txt"] },
    }, {});
    expect(progress.overallStatus).toBe("completed");
    expect(progress.steps).toHaveLength(1);
    expect(progress.steps[0]).toMatchObject({ id: "setup-script", kind: "setup-script", label: "Run setup script (2 command(s))", status: "completed" });
    expect(progress.steps[0]!.phase).toBeUndefined();
    expect(progress.steps[0]!.commands?.map((command) => command.status)).toEqual(["completed", "completed"]);
    expect(progress.backgroundStatus).toBeUndefined();
    expect(fs.readFileSync(path.join(f.worktreePath, "b.txt"), "utf8").trim()).toBe("two");
  });

  it("detaches at the blocking boundary, runs a group together, and finishes the background steps in the queue", async () => {
    const f = fixture();
    const service = f.make();
    const startedAt = Date.now();
    const early = await service.initLaneEnvironment(f.lane, {
      setupScript: {
        steps: [
          { id: "first", commands: ["echo ready > ready.txt"] },
          { id: "a", commands: ["sleep 0.6", "echo a > a.txt"], phase: "background", group: "deps" },
          { id: "b", commands: ["sleep 0.6", "echo b > b.txt"], phase: "background", group: "deps" },
        ],
      },
    }, {}, { background: "detach", templateName: "Web" });

    // Settled once the blocking step ran: the background steps still go on.
    expect(early.overallStatus).toBe("running");
    expect(early.backgroundStatus).toBe("running");
    expect(early.blockingDoneAt).toBeTruthy();
    expect(early.templateName).toBe("Web");
    expect(fs.existsSync(path.join(f.worktreePath, "ready.txt"))).toBe(true);
    expect(fs.existsSync(path.join(f.worktreePath, "a.txt"))).toBe(false);

    await vi.waitFor(() => expect(service.getProgress(LANE_ID)?.overallStatus).toBe("completed"), { timeout: 10_000 });
    const done = service.getProgress(LANE_ID)!;
    expect(statuses(done)).toEqual(["setup:first:completed", "setup:a:completed", "setup:b:completed"]);
    expect(done.backgroundStatus).toBe("completed");
    // Two 0.6 s steps in one group: together, not one after another.
    const [a, b] = [done.steps[1]!, done.steps[2]!];
    expect(Math.abs(Date.parse(a.startedAt!) - Date.parse(b.startedAt!))).toBeLessThan(400);
    expect(Date.now() - startedAt).toBeLessThan(1_150 + 2_000);

    // The last progress is on disk: a restarted brain still answers.
    expect(f.make().getProgress(LANE_ID)?.overallStatus).toBe("completed");
  });

  it("a teardown while background steps run kills them, marks them cancelled, and never waits them out", async () => {
    const f = fixture();
    const service = f.make();
    const early = await service.initLaneEnvironment(f.lane, {
      setupScript: { steps: [{ id: "slow", commands: ["sleep 30"], phase: "background" }] },
    }, {}, { background: "detach" });
    expect(early.backgroundStatus).toBe("running");
    await vi.waitFor(() => expect(service.getProgress(LANE_ID)?.steps[0]?.status).toBe("running"), { timeout: 5_000 });

    const cleanupStarted = Date.now();
    await service.cleanupLaneEnvironment(f.lane, undefined);
    expect(Date.now() - cleanupStarted).toBeLessThan(5_000);

    const ended = f.events.map((event) => event.progress).filter((progress) => progress.overallStatus === "failed").at(-1)!;
    expect(ended.steps[0]).toMatchObject({ status: "skipped", error: "Cancelled: lane is being torn down" });
    expect(ended.backgroundStatus).toBe("failed");
    // Past the blocking boundary the agent has edited the lane: an unarchive
    // must not re-run the whole init over that work.
    expect(service.wasLastInitIncomplete(LANE_ID)).toBe(false);
    // The teardown also forgets the lane's persisted status.
    expect(fs.existsSync(path.join(f.adeDir, "lane-env-init-progress", `${LANE_ID}.json`))).toBe(false);
  });

  it("a background failure fails the run after the blocking boundary, and a run cut off by a restart reads as interrupted", async () => {
    const f = fixture();
    const service = f.make();
    await service.initLaneEnvironment(f.lane, {
      setupScript: { steps: [{ id: "bad", label: "Bad step", commands: ["echo nope >&2; exit 3"], phase: "background" }] },
    }, {}, { background: "detach" });
    await vi.waitFor(() => expect(service.getProgress(LANE_ID)?.overallStatus).toBe("failed"), { timeout: 5_000 });
    const failed = service.getProgress(LANE_ID)!;
    expect(failed.backgroundStatus).toBe("failed");
    expect(failed.steps[0]!.error).toContain("exited with code 3");

    // A file a dead brain left mid-run.
    const file = path.join(f.adeDir, "lane-env-init-progress", `${LANE_ID}.json`);
    const running = { ...failed, overallStatus: "running", backgroundStatus: "running", steps: [{ ...failed.steps[0]!, status: "running" }] };
    fs.writeFileSync(file, JSON.stringify({ pid: 2 ** 22 + 7, progress: running }));
    const read = f.make().getProgress(LANE_ID)!;
    expect(read.overallStatus).toBe("failed");
    expect(read.steps[0]!.status).toBe("failed");
    expect(read.steps[0]!.error).toMatch(/^Interrupted/);
  });
});
