import type { ChildProcess } from "node:child_process";
import diagnosticsChannel from "node:diagnostics_channel";
import { once } from "node:events";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { CANT_READ } from "../../../shared/readableLaneTemplate";
import type { LaneEnvInitEvent, LaneEnvInitProgress, LaneSummary, TestEvent } from "../../../shared/types";
import { createTestDirectoryLink, symlinksSupported } from "../../../test/symlinks";
import { createTestService } from "../tests/testService";
import { createLaneEnvironmentService, lowerSetupChildPriority, resolveSetupCommandInvocation } from "./laneEnvironmentService";
import { laneSetupGroupConcurrency } from "./laneSetupSteps";

// Real `/bin/sh` commands: the contracts here are process lifecycle (groups,
// detach, teardown kills), which a mocked spawn would only echo back.
const describePosix = describe.skipIf(process.platform === "win32");

const LANE_ID = "0a1b2c3d-4e5f-4a6b-8c7d-9e0f1a2b3c4d";
const roots: string[] = [];
const services: Array<ReturnType<typeof createLaneEnvironmentService>> = [];

afterEach(() => {
  for (const service of services.splice(0)) service.dispose();
  for (const root of roots.splice(0)) fs.rmSync(root, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 });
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

// With quotes, `npm.cmd` can't find npm. Without them, cmd.exe runs its own `mkdir`, which makes a folder "-p".
it.each([
  ["npm", 'npm "ci"'], ["npm.cmd", 'npm.cmd "ci"'], ["docker", 'docker "ci"'],
  ["mkdir", '"mkdir" "ci"'], ["Echo", '"Echo" "ci"'], ["a&b", '"a&b" "ci"'], ["C:\\my tools\\npm.cmd", '"C:\\my tools\\npm.cmd" "ci"'],
])("a template's %s starts on Windows as %s", (command, line) => {
  expect(resolveSetupCommandInvocation(command, ["ci"], {}, "win32").args).toEqual(["/d", "/s", "/c", `"${line}"`]);
});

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
    // A part of an old template that can't be read is named last, after what can be read ran.
    const old = await f.make().initLaneEnvironment(f.lane, { setupScript: { commands: ["echo > c.txt"], unixCommands: [CANT_READ] } }, {});
    expect(statuses(old)).toEqual(["setup-script:completed", "template-unreadable:failed"]);
    expect(old.steps[1]!.error).toContain("setupScript.unixCommands");
    expect(fs.existsSync(path.join(f.worktreePath, "c.txt"))).toBe(true);
    // A source outside the project is refused by the copy step, before anything looks at it.
    const outside = await f.make().initLaneEnvironment(f.lane, { envFiles: [{ source: "..", dest: "" }] }, {});
    expect(statuses(outside)).toEqual(["env-files:failed"]);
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

/**
 * A process that outlives its setup command. It says "up"; for each `<name>.say`
 * file it prints the file's word padded to 1 MB (more than a pipe holds) and
 * writes `<name>.said` only once that print went through.
 */
const LEFT_JOB = `
import fs from "node:fs";
const name = process.argv[2];
fs.writeFileSync(name + ".pid.part", String(process.pid));
fs.renameSync(name + ".pid.part", name + ".pid");
console.log("up " + name);
setInterval(() => {
  if (!fs.existsSync(name + ".say")) return;
  const word = fs.readFileSync(name + ".say", "utf8");
  fs.rmSync(name + ".say");
  process.stdout.write(word + " ".repeat(1 << 20) + "\\n", (error) => { if (!error) fs.writeFileSync(name + ".said", word); });
}, 10);
setTimeout(() => process.exit(), 120_000);
`;
/** Starts the job detached with this script's own output, then exits with the code it is given. */
const LEAVE_JOB = `
import { spawn } from "node:child_process";
spawn(process.execPath, ["job.mjs", process.argv[2]], { detached: true, stdio: "inherit", windowsHide: true }).unref();
process.exitCode = Number(process.argv[3]);
`;
/** The platform shell's own way to leave a process running. */
const shellLeavesJob = (name: string) => (process.platform === "win32" ? `start /b node job.mjs ${name}` : `node job.mjs ${name} &`);

/** The real one: the suite below fakes the service's timers. */
const realSetTimeout = setTimeout;

describe("a setup command that leaves a process running", () => {
  let f: ReturnType<typeof fixture>;
  let service: ReturnType<ReturnType<typeof fixture>["make"]>;
  const spawned: ChildProcess[] = [];
  const onSpawn = (message: unknown) => { spawned.push((message as { process: ChildProcess }).process); };
  const file = (name: string) => path.join(f.worktreePath, name);
  /** Whole at once: the job must never read half a word. */
  const say = (name: string, word: string) => {
    fs.writeFileSync(file(`${name}.say.part`), word);
    fs.renameSync(file(`${name}.say.part`), file(`${name}.say`));
  };
  // The files and processes are real: only the service's own timers are fake.
  const until = async (what: string, check: () => boolean) => {
    const giveUpAt = Date.now() + 15_000;
    while (!check()) {
      if (Date.now() > giveUpAt) throw new Error(`Never came: ${what}`);
      await new Promise((resolve) => realSetTimeout(resolve, 5));
    }
  };
  /** The shell of `line` has exited, its job is up, and the service has read that. */
  const leftBehind = async (line: string, name: string) => {
    const shell = () => spawned.find((child) => child.spawnargs?.some((arg) => arg.includes(line)));
    await until(`the shell of "${line}"`, () => shell() !== undefined);
    if (shell()!.exitCode === null && shell()!.signalCode === null) await once(shell()!, "exit");
    await until(`"up ${name}"`, () => service.getProgress(LANE_ID)?.steps[0]?.detail === `up ${name}`);
  };

  beforeEach(() => {
    f = fixture();
    service = f.make();
    fs.writeFileSync(file("job.mjs"), LEFT_JOB);
    fs.writeFileSync(file("leave.mjs"), LEAVE_JOB);
    diagnosticsChannel.subscribe("child_process", onSpawn);
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
  });

  afterEach(async () => {
    vi.useRealTimers();
    diagnosticsChannel.unsubscribe("child_process", onSpawn);
    spawned.length = 0;
    for (const name of fs.readdirSync(f.worktreePath).filter((entry) => entry.endsWith(".pid"))) {
      const pid = Number(fs.readFileSync(file(name), "utf8"));
      // 0 is this test run's own group.
      if (!(pid > 0)) throw new Error(`No process number in ${name}`);
      /** False when the process has ended. */
      const signal = (sent: NodeJS.Signals | 0) => { try { return process.kill(pid, sent); } catch { return false; } };
      signal("SIGKILL");
      await until(`the end of process ${pid}`, () => !signal(0));
    }
  });

  it("ends a quiet minute after its shell, with the shell's exit code, and the process can still print", async () => {
    const lines = [shellLeavesJob("server"), "node leave.mjs detached 7"];
    const run = service.initLaneEnvironment(f.lane, { setupScript: { commands: lines } }, {});
    await leftBehind(lines[0]!, "server");
    vi.advanceTimersByTime(60_000);
    await leftBehind(lines[1]!, "detached");
    vi.advanceTimersByTime(60_000);

    const step = (await run).steps[0]!;
    expect(step.commands?.map((command) => command.status)).toEqual(["completed", "failed"]);
    expect(step.error).toContain("exited with code 7");

    for (const name of ["server", "detached"]) say(name, "again");
    await until("both prints after the end", () => ["server", "detached"].every((name) => fs.existsSync(file(`${name}.said`))));
  });

  it("is waited for while the process still prints, until a teardown stops the step at once", async () => {
    const line = shellLeavesJob("job");
    const steps = [{ commands: [line] }, { commands: ["echo next"] }];
    const run = service.initLaneEnvironment(f.lane, { setupScript: { steps } }, {});
    await leftBehind(line, "job");
    for (const word of ["one", "two"]) {
      vi.advanceTimersByTime(59_000);
      say("job", word);
      await until(`"${word}"`, () => service.getProgress(LANE_ID)?.steps[0]?.detail === word);
    }
    vi.advanceTimersByTime(59_000);
    expect(service.getProgress(LANE_ID)?.steps[0]?.status).toBe("running");

    service.abortLaneEnvironment(LANE_ID, f.worktreePath);
    await until("the end of the run", () => service.getProgress(LANE_ID)?.overallStatus !== "running");
    expect((await run).steps.map((step) => step.status)).toEqual(["skipped", "skipped"]);
  });

  // The same rule (`watchCommandEnd`) for a test suite, which can have no time limit.
  it("does not hold a test run open either, and Stop also reaches what the runner left", async () => {
    const shell = process.platform === "win32" ? ["cmd.exe", "/d", "/c", "start", "/b"] : ["/bin/sh", "-c"];
    const suites = [
      { id: "ends", name: "ends", cwd: ".", command: ["node", "leave.mjs", "suite", "7"] },
      { id: "stops", name: "stops", cwd: ".", command: process.platform === "win32" ? [...shell, "node", "job.mjs", "stopped"] : [...shell, shellLeavesJob("stopped")] },
    ];
    const config = { testSuites: suites, laneOverlayPolicies: [] };
    const events: TestEvent[] = [];
    const rows = new Map<unknown, unknown[]>();
    const tests = createTestService({
      db: { run: (sql: string, values: unknown[]) => { if (sql.startsWith("update")) rows.set(values[4], [values[1], values[2]]); }, get: () => null } as never,
      projectId: "project",
      testLogsDir: path.join(f.worktreePath, "logs"),
      logger: { info() {}, warn() {} } as never,
      laneService: { getLaneWorktreePath: () => f.worktreePath, list: async () => [f.lane] } as never,
      projectConfigService: { getEffective: () => config } as never,
      broadcastEvent: (event) => { events.push(event); },
    });
    const runnerLeft = async (suiteId: string, name: string) => {
      const { id } = await tests.run({ laneId: LANE_ID, suiteId });
      const runner = spawned.find((child) => child.spawnargs?.some((arg) => arg.includes(name)))!;
      if (runner.exitCode === null) await once(runner, "exit");
      await until(`"up ${name}"`, () => events.some((event) => event.type === "log" && event.chunk.includes(`up ${name}`)));
      return id;
    };

    const ended = await runnerLeft("ends", "suite");
    vi.advanceTimersByTime(2_000);
    expect(rows.get(ended)).toEqual(["failed", 7]);
    say("suite", "again");
    await until("the print after the end", () => fs.existsSync(file("suite.said")));

    const stopped = await runnerLeft("stops", "stopped");
    tests.stop({ runId: stopped });
    expect(rows.get(stopped)).toEqual(["canceled", 0]);
    expect(tests.hasActiveRuns()).toBe(false);
    // Windows finds a process tree only through a live runner.
    if (process.platform !== "win32") {
      const pid = Number(fs.readFileSync(file("stopped.pid"), "utf8"));
      await until("the end of what the runner left", () => { try { return !process.kill(pid, 0); } catch { return true; } });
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
