import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterAll, afterEach, describe, expect, it, vi } from "vitest";
import { createEventBuffer, getSerializedBufferedEventJson } from "./eventBuffer";
import { spawnSync } from "node:child_process";
import {
  bindIosSimulatorReleaseOnChatEnd,
  createAdeRuntime,
  createHeadlessAdeCliAgentEnv,
  inferAgentSkillsRootForCliEntry,
} from "./bootstrap";
import { adeCliShimDirName } from "./services/runtime/adeCliShim";
import { resolveMachineAdeLayout } from "./services/projects/machineLayout";
import { peekSharedPushPublisherService, resolvePushRelayStateFile } from "./services/push/pushPublisherService";
import {
  ADE_AGENT_SKILLS_DIRS_ENV,
  ADE_BUNDLED_AGENT_SKILLS_DIR_ENV,
  splitAdeAgentSkillRoots,
} from "../../desktop/src/shared/agentSkillRoots";
import { createTestDirectoryLink, removeTestTree } from "./test/filesystem";

const tempRoots: string[] = [];
const worktreeTempRoots: string[] = [];

function makeTempRoot(): string {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "ade-bootstrap-skills-"));
  tempRoots.push(root);
  return root;
}

function makeWorktreeTempRoot(): string {
  const root = fs.mkdtempSync(path.join(process.cwd(), ".test-brain-wiring-"));
  // Removed once, after every test: a runtime's late write can bring a removed
  // folder back, and the removal guard refuses a folder mkdtemp did not make.
  worktreeTempRoots.push(root);
  return root;
}

afterAll(async () => {
  await Promise.all(worktreeTempRoots.map(removeTestTree));
});

function writeFile(filePath: string, contents = ""): void {
  fs.mkdirSync(path.dirname(filePath), { recursive: true });
  fs.writeFileSync(filePath, contents);
}

function writeSkillsManifest(skillsRoot: string): void {
  writeFile(
    path.join(skillsRoot, ".claude-plugin", "plugin.json"),
    JSON.stringify({ name: "ade", skills: "./" }),
  );
}

afterEach(async () => {
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
  await new Promise<void>((resolve) => setImmediate(resolve));
  for (const root of tempRoots.splice(0)) {
    await removeTestTree(root);
  }
});

describe("createAdeRuntime dispose", () => {
  /** Live resources (timers, sockets, pipes, child processes, watchers), by kind. */
  function liveResources(): Map<string, number> {
    const counts = new Map<string, number>();
    for (const kind of process.getActiveResourcesInfo()) counts.set(kind, (counts.get(kind) ?? 0) + 1);
    return counts;
  }

  /** Kinds with more live resources now than in `baseline`. */
  function leakedSince(baseline: Map<string, number>): string[] {
    return [...liveResources()]
      .filter(([kind, count]) => count > (baseline.get(kind) ?? 0))
      .map(([kind, count]) => `${kind} x${count - (baseline.get(kind) ?? 0)}`);
  }

  function checkResources<T>(check: () => T): Promise<T> {
    return vi.waitFor(async () => {
      // Vitest installs its deadline and interval after calling the first
      // callback. Sample after that microtask boundary on every attempt so
      // a retry sees the same test timers as the baseline.
      await Promise.resolve();
      return check();
    }, { timeout: 15_000 });
  }

  /**
   * Stops what a runtime started for its machine (`ADE_HOME`) and keeps past `dispose()`, as the brain does when
   * it exits: the shared push publisher, whose warm-up relay answer would otherwise write the machine's push
   * state into a folder the test is removing, whenever that answer lands.
   */
  async function shutDownMachine(): Promise<void> {
    await peekSharedPushPublisherService(resolvePushRelayStateFile(resolveMachineAdeLayout().secretsDir))?.shutdown();
  }

  async function buildRuntime(runtimeProfile: "embedded" | "chat" | "full") {
    const projectRoot = makeTempRoot();
    return await createAdeRuntime({
      projectRoot,
      workspaceRoot: projectRoot,
      runtimeProfile,
      chatRuntime: "headless-stub",
    });
  }

  // A runtime that outlives its dispose keeps the database handle and every
  // started service alive; the sync-host retry loop builds one per attempt.
  // Skipped on Windows: the check counts every pipe in the process, and on a
  // Windows runner unrelated pipes outlive the window (and a cold build can
  // pass the timeout), so it failed there on unrelated branches. The Linux
  // job runs the same contract.
  it.skipIf(process.platform === "win32").each(["embedded", "chat", "full"] as const)(
    "releases the database and everything a %s runtime started",
    async (runtimeProfile) => {
      vi.stubEnv("ADE_HOME", makeTempRoot());
      // The first runtime in a process also creates process-wide state (module
      // caches and their timers) that later runtimes share, so measure the
      // second, once the first one's processes, pipes and sockets are gone.
      const beforeWarmUp = liveResources();
      await (await buildRuntime(runtimeProfile)).dispose();
      const before = await checkResources(() => {
        expect(leakedSince(beforeWarmUp).filter((kind) => !kind.startsWith("Timeout"))).toEqual([]);
        return liveResources();
      });

      const runtime = await buildRuntime(runtimeProfile);
      const active = await checkResources(() => leakedSince(before));
      await runtime.dispose();

      expect(active).not.toEqual([]);
      expect(() => runtime.db.getJson("probe")).toThrow(/not open/);
      await checkResources(() => expect(leakedSince(before)).toEqual([]));
    },
    60_000,
  );

  it("does not schedule background auto-pull in an embedded runtime", async () => {
    const projectRoot = makeWorktreeTempRoot();
    vi.stubEnv("ADE_HOME", path.join(projectRoot, "home"));
    vi.stubEnv("ADE_PROJECT_ROOT", "");
    const setTimeoutSpy = vi.spyOn(globalThis, "setTimeout");
    const runtime = await createAdeRuntime({
      projectRoot,
      workspaceRoot: projectRoot,
      runtimeProfile: "embedded",
      chatRuntime: "headless-stub",
    });
    try {
      expect(setTimeoutSpy.mock.calls.filter(([, delay]) => delay === 20_000)).toHaveLength(0);
    } finally {
      await runtime.dispose();
      await shutDownMachine();
      setTimeoutSpy.mockRestore();
    }
  }, 60_000);
});

describe("bindIosSimulatorReleaseOnChatEnd", () => {
  it("does not register a chat-end simulator release on the headless chat stub", () => {
    const releaseIfOwnedBy = vi.fn().mockResolvedValue(undefined);

    expect(bindIosSimulatorReleaseOnChatEnd({
      agentChatService: {},
      iosSimulatorService: { releaseIfOwnedBy },
      logger: { debug: vi.fn() },
    })).toBe(false);
    expect(releaseIfOwnedBy).not.toHaveBeenCalled();
  });

  it("registers a release listener when the agent chat service supports it", async () => {
    const listeners: Array<(sessionId: string) => void> = [];
    const releaseIfOwnedBy = vi.fn().mockResolvedValue(undefined);
    const agentChatService = {
      registerChatSessionEndedListener(listener: (sessionId: string) => void) {
        listeners.push(listener);
      },
    };

    expect(bindIosSimulatorReleaseOnChatEnd({
      agentChatService,
      iosSimulatorService: { releaseIfOwnedBy },
      logger: { debug: vi.fn() },
    })).toBe(true);
    expect(listeners).toHaveLength(1);
    listeners[0]!("chat-1");
    await Promise.resolve();
    expect(releaseIfOwnedBy).toHaveBeenCalledWith("chat-1");
  });
});

describe("headless ADE CLI agent skill roots", () => {
  it("keeps a cwd-discovered catalog root untrusted and clears an inherited bundle marker", () => {
    const root = makeTempRoot();
    const repositorySkills = path.join(root, "apps", "desktop", "resources", "agent-skills");
    writeSkillsManifest(repositorySkills);

    const inferred = inferAgentSkillsRootForCliEntry(null, {
      cwd: root,
      resourcesPath: null,
    });
    const env = createHeadlessAdeCliAgentEnv({
      ADE_BUNDLED_AGENT_SKILLS_DIR: repositorySkills,
    }, {
      cliEntry: null,
      cwd: root,
      resourcesPath: null,
    });

    expect(inferred).toEqual({
      catalogRoot: repositorySkills,
      bundledRoot: null,
    });
    expect(splitAdeAgentSkillRoots(env[ADE_AGENT_SKILLS_DIRS_ENV])).toContain(repositorySkills);
    expect(env[ADE_BUNDLED_AGENT_SKILLS_DIR_ENV]).toBeUndefined();
  });

  it("trusts canonical source-checkout and CLI-adjacent bundles", () => {
    const sourceRoot = makeTempRoot();
    const sourceCli = path.join(sourceRoot, "apps", "ade-cli", "src", "cli.ts");
    const sourceSkills = path.join(sourceRoot, "apps", "desktop", "resources", "agent-skills");
    writeFile(sourceCli, "export {};\n");
    writeSkillsManifest(sourceSkills);

    const packagedRoot = makeTempRoot();
    const packagedCli = path.join(packagedRoot, "Resources", "ade-cli", "cli.cjs");
    const packagedSkills = path.join(packagedRoot, "Resources", "agent-skills");
    writeFile(packagedCli, "module.exports = {};\n");
    writeSkillsManifest(packagedSkills);

    expect(inferAgentSkillsRootForCliEntry(sourceCli, {
      cwd: path.join(sourceRoot, "elsewhere"),
      resourcesPath: null,
    })).toEqual({
      catalogRoot: fs.realpathSync(sourceSkills),
      bundledRoot: fs.realpathSync(sourceSkills),
    });
    expect(inferAgentSkillsRootForCliEntry(packagedCli, {
      cwd: path.join(packagedRoot, "elsewhere"),
      resourcesPath: null,
    })).toEqual({
      catalogRoot: fs.realpathSync(packagedSkills),
      bundledRoot: fs.realpathSync(packagedSkills),
    });
    expect(createHeadlessAdeCliAgentEnv({
      ADE_BUNDLED_AGENT_SKILLS_DIR: "/inherited/untrusted-skills",
    }, {
      cliEntry: null,
      cwd: path.join(packagedRoot, "elsewhere"),
      resourcesPath: path.join(packagedRoot, "Resources"),
    })[ADE_BUNDLED_AGENT_SKILLS_DIR_ENV]).toBe(fs.realpathSync(packagedSkills));
  });

  it("rejects package-resource and source bundle symlinks that escape their boundaries", () => {
    const packagedRoot = makeTempRoot();
    const resourcesPath = path.join(packagedRoot, "Resources");
    const externalSkills = path.join(packagedRoot, "external-skills");
    fs.mkdirSync(resourcesPath, { recursive: true });
    writeSkillsManifest(externalSkills);
    createTestDirectoryLink(externalSkills, path.join(resourcesPath, "agent-skills"));

    const sourceRoot = makeTempRoot();
    const sourceExternalRoot = makeTempRoot();
    const sourceCli = path.join(sourceRoot, "apps", "ade-cli", "dist", "cli.cjs");
    const sourceSkills = path.join(sourceRoot, "apps", "desktop", "resources", "agent-skills");
    const sourceExternalSkills = path.join(sourceExternalRoot, "external-skills");
    writeFile(sourceCli, "module.exports = {};\n");
    writeSkillsManifest(sourceExternalSkills);
    fs.mkdirSync(path.dirname(sourceSkills), { recursive: true });
    createTestDirectoryLink(sourceExternalSkills, sourceSkills);

    expect(inferAgentSkillsRootForCliEntry(null, {
      cwd: path.join(packagedRoot, "elsewhere"),
      resourcesPath,
    }).bundledRoot).toBeNull();
    expect(inferAgentSkillsRootForCliEntry(sourceCli, {
      cwd: path.join(sourceRoot, "elsewhere"),
      resourcesPath: null,
    }).bundledRoot).toBeNull();
  });
});

describe("ade CLI shim names the brain that wrote it", () => {
  it.skipIf(process.platform === "win32")("reaches the brain's socket from a stripped env, and yields to a caller's", () => {
    const root = makeTempRoot();
    const fakeCli = path.join(root, "fake cli");
    writeFile(fakeCli, '#!/bin/sh\nprintf "%s|%s|%s" "${ADE_HOME:-}" "${ADE_RUNTIME_SOCKET_PATH:-}" "$*"\n');
    fs.chmodSync(fakeCli, 0o755);
    const brain = { socketPath: path.join(root, "brain dir", "ade.sock"), adeHome: path.join(root, ".ade-alpha") };
    vi.spyOn(os, "tmpdir").mockReturnValue(root);
    const env = createHeadlessAdeCliAgentEnv({ PATH: "/usr/bin:/bin" }, { cliEntry: fakeCli, cwd: root, resourcesPath: null, brain });
    const shim = env.ADE_CLI_PATH!;
    expect(path.basename(path.dirname(shim))).toBe(adeCliShimDirName(fakeCli, process.execPath, brain));
    const run = (callerEnv: NodeJS.ProcessEnv) =>
      spawnSync(shim, ["apple", "status"], { env: { PATH: "/usr/bin:/bin", ...callerEnv }, encoding: "utf8" }).stdout;
    expect(run({})).toBe(`${brain.adeHome}|${brain.socketPath}|apple status`);
    expect(run({ ADE_RUNTIME_SOCKET_PATH: "/tmp/mine.sock" })).toBe("|/tmp/mine.sock|apple status");
    expect(run({ ADE_HOME: "/Users/a/.ade" })).toBe("/Users/a/.ade||apple status");
  });
});

describe("createEventBuffer", () => {

  it("reports no gap when the next retained event is contiguous with the cursor", () => {
    const buffer = createEventBuffer(3);

    for (let i = 0; i < 5; i++) {
      buffer.push({ timestamp: `2026-03-01T00:0${i}:00Z`, category: "runtime", payload: { i } });
    }

    const result = buffer.drain(2);
    expect(result.events.map((event) => event.id)).toEqual([3, 4, 5]);
    expect(result.gap).toBe(false);
    expect(result.oldestCursor).toBe(3);
  });

  it("evicts by retained byte budget and reports the replay gap", () => {
    const buffer = createEventBuffer(10, { maxBytes: 260, maxEventBytes: 260 });

    for (let i = 0; i < 4; i++) {
      buffer.push({
        timestamp: `2026-03-01T00:0${i}:00Z`,
        category: "pty",
        payload: { data: "x".repeat(90), i },
      });
    }

    const result = buffer.drain(0);
    expect(result.events.length).toBeLessThan(4);
    expect(result.events.at(-1)?.id).toBe(4);
    expect(result.gap).toBe(true);
    expect(result.oldestCursor).toBeGreaterThan(1);
  });

  it("does not retain events larger than the per-event cap but still notifies live subscribers", () => {
    const payload = { type: "usage", snapshot: { label: 'quoted "🖥" label' } };
    const encode = () => JSON.stringify(payload);
    const update = { timestamp: "2026-03-01T00:00:00Z", category: "runtime" as const, payload };
    const expected = JSON.stringify({ id: 1, ...update });
    const bytes = Buffer.byteLength(expected);
    const buffer = createEventBuffer(10, { maxEventBytes: bytes - 1 });
    const sibling = createEventBuffer(10, { maxEventBytes: bytes });
    sibling.push({ ...update, payload: { type: "ready" } });
    const live: string[] = [];
    buffer.subscribe((event) => {
      sibling.push({ ...update, timestamp: "2026-03-01T00:00:01Z" }, encode);
      live.push(getSerializedBufferedEventJson(event));
    });
    sibling.subscribe((event) => live.push(getSerializedBufferedEventJson(event)));

    buffer.push(update, encode);

    const replay = sibling.drain(1).events;
    expect(replay).toEqual([{ ...update, id: 2, timestamp: "2026-03-01T00:00:01Z" }]);
    expect(live).toEqual([JSON.stringify(replay[0]), expected]);
    const result = buffer.drain(0);
    expect(result.events).toEqual([]);
    expect(result.gap).toBe(true);
    expect(result.nextCursor).toBe(1);
  });

  it("delivers transient events live but never replays them or reads their ids as a gap", () => {
    const buffer = createEventBuffer(2, { isTransient: (event) => event.payload.frame === true });
    const seen: number[] = [];
    buffer.subscribe((event) => seen.push(event.id));
    const push = (payload: Record<string, unknown>) =>
      buffer.push({ timestamp: "2026-03-01T00:00:00Z", category: "runtime", payload });

    push({ frame: true }); // 1
    push({ n: 1 }); // 2
    push({ frame: true }); // 3
    push({ n: 2 }); // 4

    expect(seen).toEqual([1, 2, 3, 4]);
    const fromStart = buffer.drain(0);
    expect(fromStart.events.map((event) => event.id)).toEqual([2, 4]);
    // Id 1 was never kept, so a client behind it has lost nothing.
    expect(fromStart.gap).toBe(false);

    push({ n: 3 }); // 5 evicts 2: a real loss, transients around it or not
    const afterEviction = buffer.drain(1);
    expect(afterEviction.events.map((event) => event.id)).toEqual([4, 5]);
    expect(afterEviction.gap).toBe(true);
    expect(buffer.drain(2).gap).toBe(false);
  });

  it("reports a replay gap when an oversized event is skipped between retained events", () => {
    const buffer = createEventBuffer(10, { maxBytes: 4096, maxEventBytes: 180 });

    buffer.push({ timestamp: "2026-03-01T00:00:00Z", category: "runtime", payload: { data: "small-1" } });
    buffer.push({ timestamp: "2026-03-01T00:00:01Z", category: "runtime", payload: { data: "x".repeat(500) } });
    buffer.push({ timestamp: "2026-03-01T00:00:02Z", category: "runtime", payload: { data: "small-2" } });

    const result = buffer.drain(1);
    expect(result.events.map((event) => event.id)).toEqual([3]);
    expect(result.gap).toBe(true);
    expect(result.oldestCursor).toBe(3);
  });

});

