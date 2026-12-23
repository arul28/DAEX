import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { LaneEnvInitEvent, LaneEnvInitProgress, LaneSummary } from "../../../shared/types";
import { createTestDirectoryLink, symlinksSupported } from "../../../test/symlinks";
import { createLaneEnvironmentService, lowerSetupChildPriority } from "./laneEnvironmentService";
import { laneSetupGroupConcurrency } from "./laneSetupSteps";

// Real `/bin/sh` commands: the contracts here are process lifecycle (groups,
// detach, teardown kills), which a mocked spawn would only echo back.
const describePosix = describe.skipIf(process.platform === "win32");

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

/**
 * A step that marks itself started, then waits for every file in `waitFor`
 * (bounded, so a broken run fails instead of hanging). Steps that wait on
 * each other only finish when they run at the same time: no clock involved.
 */
const rendezvous = (name: string, waitFor: string[]) =>
  `touch ${name}.started; for i in $(seq 1 100); do ok=1; for w in ${waitFor.join(" ")}; do [ -f "$w" ] || ok=0; done; [ "$ok" = 1 ] && echo ${name} > ${name}.txt && exit 0; sleep 0.05; done; exit 7`;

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
    const early = await service.initLaneEnvironment(f.lane, {
      setupScript: {
        steps: [
          { id: "first", commands: ["echo ready > ready.txt"] },
          // Each waits for the other to start (and for the test's go): only a parallel group finishes.
          { id: "a", commands: [rendezvous("a", ["b.started", "go"])], phase: "background", group: "deps" },
          { id: "b", commands: [rendezvous("b", ["a.started", "go"])], phase: "background", group: "deps" },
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
    fs.writeFileSync(path.join(f.worktreePath, "go"), "");

    await vi.waitFor(() => expect(service.getProgress(LANE_ID)?.overallStatus).toBe("completed"), { timeout: 10_000 });
    const done = service.getProgress(LANE_ID)!;
    expect(statuses(done)).toEqual(["setup:first:completed", "setup:a:completed", "setup:b:completed"]);
    expect(done.backgroundStatus).toBe("completed");
    expect(fs.readFileSync(path.join(f.worktreePath, "b.txt"), "utf8").trim()).toBe("b");

    // The last progress is on disk: a restarted brain still answers.
    expect(f.make().getProgress(LANE_ID)?.overallStatus).toBe("completed");
  });

  it("a teardown while background steps run kills them, marks them cancelled, and never waits them out", async () => {
    const f = fixture();
    const service = f.make();
    // More steps in one group than any concurrency cap (4): some wait in the queue.
    const slow = Array.from({ length: 5 }, (_, index) => ({ id: `slow${index}`, commands: [`touch slow${index}.started; sleep 30`], phase: "background" as const, group: "slow" }));
    const early = await service.initLaneEnvironment(f.lane, { setupScript: { steps: slow } }, {}, { background: "detach" });
    expect(early.backgroundStatus).toBe("running");
    await vi.waitFor(() => expect(service.getProgress(LANE_ID)?.steps.some((step) => step.status === "running")).toBe(true), { timeout: 5_000 });

    // Resolves only once the run is gone: a queued step started after the
    // abort would hold it for its whole 30 s (past the test's own timeout).
    await service.cleanupLaneEnvironment(f.lane, undefined);

    const ended = f.events.map((event) => event.progress).filter((progress) => progress.overallStatus === "failed").at(-1)!;
    expect(ended.steps.map((step) => step.status)).toEqual(["skipped", "skipped", "skipped", "skipped", "skipped"]);
    expect(ended.steps.every((step) => step.error === "Cancelled: lane is being torn down")).toBe(true);
    // A queued step never started after the teardown's abort.
    expect(fs.readdirSync(f.worktreePath).filter((name) => name.endsWith(".started")).length).toBeLessThan(5);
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

    // A live pid in a file silent for over a day is a recycled pid, not the writer.
    fs.writeFileSync(file, JSON.stringify({ pid: process.ppid, progress: running }));
    const dayAgo = new Date(Date.now() - 25 * 60 * 60_000);
    fs.utimesSync(file, dayAgo, dayAgo);
    expect(f.make().getProgress(LANE_ID)!.overallStatus).toBe("failed");
  });

  it("lowers OS scheduling priority for setup children and their grandchildren without breaking exit codes", async () => {
    const f = fixture();
    const service = f.make();
    const progress = await service.initLaneEnvironment(f.lane, {
      setupScript: {
        steps: [
          {
            id: "prio",
            phase: "background",
            commands: [
              // Record both the shell's nice value and a forked grandchild's nice value.
              "ps -o nice= -p $$ > nice.txt; /bin/sh -c 'ps -o nice= -p $$' >> nice.txt",
            ],
          },
        ],
      },
    }, {});
    expect(progress.overallStatus).toBe("completed");
    const values = fs.readFileSync(path.join(f.worktreePath, "nice.txt"), "utf8")
      .trim()
      .split(/\s+/)
      .map((entry) => Number.parseInt(entry, 10));
    expect(values).toHaveLength(2);
    // Child and grandchild both inherit lowered niceness (>= 10, unless the host itself already runs at higher nice).
    for (const nice of values) {
      expect(Number.isFinite(nice)).toBe(true);
      expect(nice).toBeGreaterThanOrEqual(10);
    }
  });
});

describe("laneEnvironmentService template copies", () => {
  it.each([
    { step: "copy-paths", config: { copyPaths: [{ source: ".claude/settings.local.json" }, { source: "present.txt" }] }, missing: "settings.local.json" },
    { step: "env-files", config: { envFiles: [{ source: ".env", dest: ".env" }, { source: "present.txt", dest: "present.txt" }] }, missing: ".env" },
  ])("$step: a file the project folder doesn't have is skipped and named, and the rest is copied", async ({ step, config, missing }) => {
    const f = fixture();
    fs.writeFileSync(path.join(f.projectRoot, "present.txt"), "here");

    const progress = await f.make().initLaneEnvironment(f.lane, config, {});

    expect(progress.overallStatus).toBe("completed");
    expect(statuses(progress)).toEqual([`${step}:completed`]);
    // First in the label: the iPhone's launch card cuts it to one line.
    expect(progress.steps[0]!.label.startsWith(missing)).toBe(true);
    expect(fs.readFileSync(path.join(f.worktreePath, "present.txt"), "utf8")).toBe("here");
  });
});

describe("lane setup CPU throttling", () => {
  it("applies PRIORITY_BELOW_NORMAL best-effort and swallows sandbox/exited-pid errors", () => {
    const calls: Array<{ pid: number; priority: number }> = [];
    lowerSetupChildPriority(undefined, (pid, priority) => { calls.push({ pid, priority }); });
    expect(calls).toEqual([]);

    lowerSetupChildPriority(4242, (pid, priority) => { calls.push({ pid, priority }); });
    expect(calls).toEqual([{ pid: 4242, priority: os.constants.priority.PRIORITY_BELOW_NORMAL }]);

    expect(() => lowerSetupChildPriority(4242, () => {
      throw Object.assign(new Error("EPERM"), { code: "EPERM" });
    })).not.toThrow();
  });

  it("caps parallel group concurrency for background setup on DAEX Cloud computers", () => {
    // Cloud background: 1 on 2-CPU Small, capped at 2 on 4-CPU Medium and larger hosts.
    expect(laneSetupGroupConcurrency(2, { phase: "background", isCloud: true })).toBe(1);
    expect(laneSetupGroupConcurrency(4, { phase: "background", isCloud: true })).toBe(2);
    expect(laneSetupGroupConcurrency(8, { phase: "background", isCloud: true })).toBe(2);
    // Desktop / non-cloud keeps existing floor-2..cap-4 concurrency.
    expect(laneSetupGroupConcurrency(2, { phase: "background", isCloud: false })).toBe(2);
    expect(laneSetupGroupConcurrency(8, { phase: "background", isCloud: false })).toBe(4);
    expect(laneSetupGroupConcurrency(8, { phase: "blocking", isCloud: true })).toBe(4);
  });

  it("blocks symlinks pointing outside sourceRoot in secureCopyPathIntoRoot", async () => {
    const { secureCopyPathIntoRoot } = await import("../shared/utils");
    const root = fs.mkdtempSync(path.join(os.tmpdir(), "ade-sec-copy-"));
    try {
      const sourceRoot = path.join(root, "repo");
      const destRoot = path.join(root, "worktree");
      const outside = path.join(root, "outside", "secret.txt");
      fs.mkdirSync(sourceRoot, { recursive: true });
      fs.mkdirSync(destRoot, { recursive: true });
      fs.mkdirSync(path.dirname(outside));
      fs.writeFileSync(outside, "TOP_SECRET", "utf8");
      const link = path.join(sourceRoot, ".env");
      if (symlinksSupported) fs.symlinkSync(outside, link);
      else createTestDirectoryLink(path.dirname(outside), link);

      await expect(
        secureCopyPathIntoRoot(destRoot, ".env", link, { sourceRoot }),
      ).rejects.toThrow(/escapes/i);
      expect(fs.existsSync(path.join(destRoot, ".env"))).toBe(false);
    } finally {
      fs.rmSync(root, { recursive: true, force: true });
    }
  });
});
