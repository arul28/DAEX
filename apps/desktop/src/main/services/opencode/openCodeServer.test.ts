import { spawn } from "node:child_process";
import { EventEmitter } from "node:events";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { PassThrough } from "node:stream";
import type { OpenCodeClient } from "@opencode/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import * as onDemandTools from "../../../../../ade-cli/src/services/tools/onDemand";
import * as OffThreadSpawn from "../shared/offThreadSpawn";
import type * as BinaryManager from "./openCodeBinaryManager";
import { loadNodeSqlite } from "../projects/readOnlySqlite";
import { createModelRegistryStore } from "../router/modelRegistryStore";
import { attachOpenCodePlanRegistry, assertOpenCodePlanModel, resolveOpenCodeLaunchBinding } from "./openCodeLaunchBinding";
import { resolveAdeOpenCodeIsolationPaths } from "../../../shared/opencodeDataHome";
import { connectSentry, wasReportedToSentry, type SentryApi } from "../../../shared/sentry/capture";
import { windowsPowerShellCommand } from "../shared/processExecution";
import * as hostRuntimeEnv from "../shared/hostRuntimeEnv";
import * as openCodeServer from "./openCodeServer";
import * as openCodeConfig from "./openCodeConfig";
import * as openCodeCredentials from "./openCodeCredentials";
import {
  acquireOpenCodeServer,
  classifyOpenCodeLaunchFailure,
  OpenCodeLaunchError,
  type OpenCodeServerLease,
  renderOpenCodeDiagnostic,
} from "./openCodeServer";
import {
  recoverManagedOpenCodeOrphans,
  writeManagedServerRecord,
} from "./openCodeServerOrphans";
import {
  applyOpenCodeSessionMode,
  OpenCodeResumeUnavailableError,
  OpenCodeSessionInPersonalStoreError,
  startOpenCodeChatSession,
} from "./openCodeSession";
import { buildOpenCodeConfig, openCodeProfileFor, openCodeSessionRulesFor, type OpenCodePermissionRule } from "./openCodeConfig";

// The child below only emits a listen line. It never binds a port, so its
// catalog must be simulated too, including when the idle clock is advanced.
vi.mock("@opencode/client", () => ({
  OpenCode: { make: () => ({ plugin: { list: async () => ({ data: [{ id: "fixture" }] }) } }) },
}));

const spawnSyncMock = vi.hoisted(() => vi.fn());
vi.mock("node:child_process", () => ({
  spawn: vi.fn(),
  spawnSync: spawnSyncMock,
  // The Windows tree kill (`taskkill`) runs through execFile; answer it from the same fake.
  execFile: (command: string, args: readonly string[], options: object, done: (error: Error | null, stdout: string, stderr: string) => void) => {
    const result = spawnSyncMock(command, args, options);
    const failed = result.error || (result.status ?? 0) !== 0;
    queueMicrotask(() => done(failed ? Object.assign(new Error("Command failed"), { code: result.status ?? null }) : null, String(result.stdout ?? ""), ""));
  },
}));
// The Windows listing runs on a worker thread, which the node:child_process mock above does not reach.
// Answer it from the same fake, as the worker's child process would.
vi.mock("../shared/offThreadSpawn", async (importOriginal) => ({
  ...(await importOriginal<typeof OffThreadSpawn>()),
  spawnOffThread: vi.fn(),
  execFileOffThread: async (command: string, args: readonly string[], options: { maxBuffer?: number }) => {
    const result = spawnSyncMock(command, args, { encoding: "utf8", windowsHide: true, maxBuffer: options.maxBuffer });
    return { exitCode: result.status ?? null, stdout: String(result.stdout ?? ""), stderr: "", error: result.error ?? null };
  },
}));

const resolveOpenCodeBinaryPathMock = vi.hoisted(() => vi.fn<[], string | null>(() => "C:\\ADE\\opencode.exe"));
vi.mock("./openCodeBinaryManager", async (importOriginal) => ({
  ...(await importOriginal<typeof BinaryManager>()),
  resolveOpenCodeBinaryPath: () => resolveOpenCodeBinaryPathMock(),
}));

let adeHome = "";
let previousAdeHome: string | undefined;
let previousOpenCodeRoot: string | undefined;
let previousHome: string | undefined;
let liveServer = true;

beforeEach(() => {
  // A partial mock's importOriginal loses the loader's cycle detection when
  // cacheLookup -> install -> ledger -> onDemand reaches cacheLookup again.
  vi.spyOn(onDemandTools, "pinnedToolDownload").mockReturnValue(null);
  adeHome = fs.mkdtempSync(path.join(os.tmpdir(), "ade-opencode-orphan-test-"));
  previousAdeHome = process.env.ADE_HOME;
  previousOpenCodeRoot = process.env.ADE_OPENCODE_XDG_ROOT;
  previousHome = process.env.HOME;
  process.env.ADE_HOME = path.join(adeHome, "ade");
  delete process.env.ADE_OPENCODE_XDG_ROOT;
  process.env.HOME = path.join(adeHome, "home");
  fs.mkdirSync(process.env.HOME, { recursive: true });
  vi.spyOn(os, "homedir").mockReturnValue(process.env.HOME);
  resolveOpenCodeBinaryPathMock.mockReset();
  resolveOpenCodeBinaryPathMock.mockReturnValue("C:\\ADE\\opencode.exe");
});

function mockWindowsProcesses() {
  liveServer = true;
  spawnSyncMock.mockReset();
  spawnSyncMock.mockImplementation((command: string) => {
    if (String(command).toLowerCase().includes("powershell")) {
      return {
        error: null,
        status: 0,
        stdout: [
          '"ProcessId","ParentProcessId","CommandLine"',
          // Blank CommandLine on System (PID 4) matches every real Windows host.
          '"4","0",""',
          '"42424","1","C:\\ADE\\opencode.exe serve --port 43120"',
          '"42426","1","C:\\ADE\\opencode.exe serve --port 49999"',
        ].join("\r\n"),
      };
    }
    if (String(command).toLowerCase().includes("taskkill")) liveServer = false;
    return { error: null, status: 0, stdout: "", stderr: "" };
  });
  vi.spyOn(process, "platform", "get").mockReturnValue("win32");
  vi.spyOn(process, "kill").mockImplementation(((pid: number, signal?: NodeJS.Signals | number) => {
    if (pid !== 42424 && pid !== 42426) {
      const missing = new Error("missing test process") as NodeJS.ErrnoException;
      missing.code = "ESRCH";
      throw missing;
    }
    if (pid === 42424 && signal === 0 && !liveServer) {
      const exited = new Error("test server exited") as NodeJS.ErrnoException;
      exited.code = "ESRCH";
      throw exited;
    }
    return true;
  }) as typeof process.kill);
}

afterEach(() => {
  vi.unstubAllEnvs();
  vi.restoreAllMocks();
  if (previousAdeHome === undefined) delete process.env.ADE_HOME;
  else process.env.ADE_HOME = previousAdeHome;
  if (previousOpenCodeRoot === undefined) delete process.env.ADE_OPENCODE_XDG_ROOT;
  else process.env.ADE_OPENCODE_XDG_ROOT = previousOpenCodeRoot;
  if (previousHome === undefined) delete process.env.HOME;
  else process.env.HOME = previousHome;
  fs.rmSync(adeHome, { recursive: true, force: true });
});

describe("OpenCode server diagnostics", () => {
  beforeEach(mockWindowsProcesses);

  it("preserves actionable port and install failures for callers", () => {
    const portFailure = Object.assign(new Error("listen EADDRINUSE"), { code: "EADDRINUSE" });
    const diagnostic = classifyOpenCodeLaunchFailure(portFailure, {
      port: 4310,
      binaryPath: "/bin/opencode",
    });
    expect(diagnostic).toEqual({ kind: "port-conflict", port: 4310 });
    expect(renderOpenCodeDiagnostic(diagnostic)).toContain("Port 4310 is already in use");

    const notInstalled = classifyOpenCodeLaunchFailure(new Error("spawn ENOENT"), {
      port: 4310,
      binaryPath: "/bin/opencode",
    });
    expect(notInstalled).toEqual({ kind: "not-installed" });
    expect(new OpenCodeLaunchError(notInstalled).message).toContain("not-installed");
  });

  it("recovers a Windows .exe server from the on-disk registry without killing a recycled PID on another port", async () => {
    const paths = resolveAdeOpenCodeIsolationPaths();
    const configFile = path.join(paths.root, "config-ade", "recovered-server.json");
    const recycledConfig = path.join(paths.root, "config-ade", "recycled-server.json");
    fs.mkdirSync(path.dirname(configFile), { recursive: true });
    fs.writeFileSync(configFile, "{}", "utf8");
    fs.writeFileSync(recycledConfig, "{}", "utf8");
    writeManagedServerRecord({
      pid: 42424,
      port: 43120,
      ownerPid: 42425,
      startedAt: 1,
      configFile,
    });
    // PID 42426 is now another opencode serve on port 49999, not 43121.
    writeManagedServerRecord({
      pid: 42426,
      port: 43121,
      ownerPid: 42425,
      startedAt: 1,
      configFile: recycledConfig,
    });

    const result = await recoverManagedOpenCodeOrphans({ force: true, activePorts: () => new Set() });

    expect(result).toEqual({ recoveredPids: [42424], skippedPids: [] });
    expect(spawnSyncMock).toHaveBeenCalledWith(
      windowsPowerShellCommand(),
      expect.arrayContaining(["-NoProfile", "-NonInteractive", "-InputFormat", "None"]),
      expect.objectContaining({ windowsHide: true }),
    );
    expect(spawnSyncMock.mock.calls.some(([command]) => String(command).toLowerCase() === "wmic")).toBe(false);
    expect(spawnSyncMock.mock.calls.some(([command, args]) =>
      String(command).toLowerCase().includes("taskkill") && Array.isArray(args) && args.includes("42424"))).toBe(true);
    expect(spawnSyncMock.mock.calls.some(([command, args]) =>
      String(command).toLowerCase().includes("taskkill") && Array.isArray(args) && args.includes("42426"))).toBe(false);
    expect(fs.existsSync(configFile)).toBe(false);
    expect(fs.existsSync(recycledConfig)).toBe(false);
    expect(fs.existsSync(path.join(paths.runtimeDir, "servers", "42424.json"))).toBe(false);
    expect(fs.existsSync(path.join(paths.runtimeDir, "servers", "42426.json"))).toBe(false);
  });

  function recordLaunchReports() {
    const captured: Array<{ error: unknown; tags: Record<string, string>; fingerprint: string[] }> = [];
    let activeScope: { tags: Record<string, string>; fingerprint: string[] } | null = null;
    connectSentry({
      withScope(fn) {
        activeScope = { tags: {}, fingerprint: [] };
        try {
          fn({
            setTag: (key, value) => { activeScope!.tags[key] = value; },
            setExtras: () => {},
            setFingerprint: (fp) => { activeScope!.fingerprint = fp; },
            setLevel: () => {},
          });
        } finally {
          activeScope = null;
        }
      },
      captureException(error) {
        captured.push({ error, tags: { ...activeScope?.tags }, fingerprint: [...(activeScope?.fingerprint ?? [])] });
        return "evt-1";
      },
      addBreadcrumb: () => {},
      logger: { warn: () => {}, error: () => {} },
    });
    return captured;
  }

  it("starts a direct Windows .exe without process listing, keeps its registry record until exit, and reports actionable launch errors once to Sentry", async () => {
    const paths = resolveAdeOpenCodeIsolationPaths();
    vi.stubEnv("ADE_DISABLE_OFF_THREAD_SPAWN", "1");
    // Run one orphan pass up front so subsequent launch does not invoke PowerShell.
    await recoverManagedOpenCodeOrphans({ force: true, activePorts: () => new Set() });
    spawnSyncMock.mockClear();

    const child = Object.assign(new EventEmitter(), {
      stdout: new PassThrough(),
      stderr: new PassThrough(),
      pid: 51515,
      exitCode: null as number | null,
      signalCode: null as NodeJS.Signals | null,
      kill: () => true,
    });
    vi.mocked(spawn).mockImplementationOnce(((_command: string, args: string[]) => {
      const port = args.join(" ").match(/--port=(\d+)/)?.[1];
      setImmediate(() => child.stdout.write(`server listening on http://127.0.0.1:${port}\n`));
      return child as unknown as ReturnType<typeof spawn>;
    }) as unknown as typeof spawn);

    const lease = await acquireOpenCodeServer({
      profile: { key: "direct-win-exe", isolated: false, shared: false },
      ownerKind: "chat",
    });
    const recordPath = path.join(paths.runtimeDir, "servers", "51515.json");
    expect(spawnSyncMock.mock.calls.some(([command]) => String(command).toLowerCase().includes("powershell"))).toBe(false);
    expect(fs.existsSync(recordPath)).toBe(true);
    lease.release({ stopIfUnused: true });
    // Still kept while async taskkill runs; removed once the process exits.
    expect(fs.existsSync(recordPath)).toBe(true);
    child.exitCode = 0;
    child.emit("exit", 0, null);
    expect(fs.existsSync(recordPath)).toBe(false);

    const captured = recordLaunchReports();
    try {
      vi.mocked(spawn).mockImplementationOnce((() => {
        const broken = Object.assign(new EventEmitter(), {
          stdout: new PassThrough(),
          stderr: new PassThrough(),
          pid: 51516,
          exitCode: null,
          signalCode: null,
          kill: () => true,
        });
        setImmediate(() => {
          broken.stderr.write("fatal startup crash\n");
          broken.emit("exit", 1, null);
        });
        return broken as unknown as ReturnType<typeof spawn>;
      }) as unknown as typeof spawn);
      let actionableErr: unknown;
      try {
        await acquireOpenCodeServer({ profile: { key: "launch-crash", isolated: false, shared: false }, ownerKind: "chat" });
      } catch (error) {
        actionableErr = error;
      }
      expect(actionableErr).toBeInstanceOf(OpenCodeLaunchError);
      expect(wasReportedToSentry(actionableErr)).toBe(true);
      expect(captured).toHaveLength(1);
      expect(captured[0]!.fingerprint).toEqual(["opencode", "server_launch", "unknown", "win32"]);
      expect(captured[0]!.tags["opencode.diagnostic"]).toBe("unknown");
      expect(captured[0]!.tags).not.toHaveProperty(["opencode.first_timeout_stage"]);
      expect(captured[0]!.tags).not.toHaveProperty(["opencode.final_timeout_stage"]);

      // Expected missing binary must not create a Sentry issue.
      resolveOpenCodeBinaryPathMock.mockReturnValue(null);
      let missingErr: unknown;
      try {
        await acquireOpenCodeServer({ profile: { key: "missing-bin", isolated: false, shared: false }, ownerKind: "chat" });
      } catch (error) {
        missingErr = error;
      }
      expect(missingErr).toBeInstanceOf(OpenCodeLaunchError);
      expect(wasReportedToSentry(missingErr)).toBe(false);
      expect(captured).toHaveLength(1);
    } finally {
      connectSentry(null as unknown as SentryApi);
    }
  });

  it("stops a pending Windows launch before its PID arrives and invalidates the retry on worker loss", async () => {
    vi.stubEnv("ADE_DISABLE_OFF_THREAD_SPAWN", "0");
    const registry = path.join(resolveAdeOpenCodeIsolationPaths().runtimeDir, "servers");
    const kill = vi.fn(() => true);
    const first = new OffThreadSpawn.OffThreadChild(kill, 1, () => {});
    const retry = new OffThreadSpawn.OffThreadChild(() => true, 2, () => {});
    let started!: () => void;
    const pending = new Promise<void>((resolve) => { started = resolve; });
    let configFile = "";
    vi.mocked(OffThreadSpawn.spawnOffThread).mockImplementationOnce((_command, _args, options) => {
      configFile = options?.env?.OPENCODE_CONFIG ?? "";
      started();
      return first;
    }).mockImplementationOnce((_command, args) => {
      const port = args.join(" ").match(/--port=(\d+)/)?.[1];
      queueMicrotask(() => {
        retry.handle({ type: "spawned", id: 2, pid: 51518 });
        retry.stdout.write(`server listening on http://127.0.0.1:${port}\n`);
      });
      return retry;
    });

    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    try {
      const profile = { key: "worker-retry", isolated: false, shared: false };
      const acquiring = acquireOpenCodeServer({ profile, ownerKind: "chat" });
      await pending;
      await vi.advanceTimersByTimeAsync(20_000);
      await new Promise<void>((resolve) => setImmediate(resolve));
      expect(kill).toHaveBeenCalledWith("SIGKILL", true);
      first.handle({ type: "spawned", id: 1, pid: 51517 });
      expect(fs.existsSync(path.join(registry, "51517.json"))).toBe(true);
      first.handle({ type: "exit", id: 1, code: null, signal: "SIGKILL" });
      const lease = await acquiring;
      expect(fs.existsSync(path.join(registry, "51517.json"))).toBe(false);
      expect(fs.existsSync(configFile)).toBe(true);
      expect(lease.isAlive()).toBe(true);

      // A lost worker cannot confirm exit. Keep the record for orphan recovery.
      retry.handle({ type: "error", id: 2, code: null, message: "worker stopped" });
      expect(lease.isAlive()).toBe(false);
      expect(openCodeServer.peekOpenCodeServerUrl(profile)).toBeNull();
      expect(fs.existsSync(configFile)).toBe(false);
      expect(fs.existsSync(path.join(registry, "51518.json"))).toBe(true);
      lease.release();
    } finally {
      vi.useRealTimers();
    }
  });

  it("reports both deadlines once even if the first Windows PID arrives during cleanup", async () => {
    vi.stubEnv("ADE_DISABLE_OFF_THREAD_SPAWN", "0");
    const first = new OffThreadSpawn.OffThreadChild(() => true, 1, () => {});
    const retry = new OffThreadSpawn.OffThreadChild(() => true, 2, () => {});
    const launching = Promise.withResolvers<void>();
    const retrying = Promise.withResolvers<void>();
    vi.mocked(OffThreadSpawn.spawnOffThread).mockImplementationOnce(() => {
      launching.resolve();
      return first;
    }).mockImplementationOnce(() => {
      retrying.resolve();
      return retry;
    });

    const captured = recordLaunchReports();
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    try {
      const profile = { key: "worker-timeouts", isolated: false, shared: false };
      const result = acquireOpenCodeServer({ profile, ownerKind: "chat" }).catch((error: unknown) => error);
      await launching.promise;
      await vi.advanceTimersByTimeAsync(20_000);
      await new Promise<void>((resolve) => setImmediate(resolve));
      expect(first.killed).toBe(true);
      expect(captured).toHaveLength(0);
      first.handle({ type: "spawned", id: 1, pid: 51519 });
      first.handle({ type: "exit", id: 1, code: null, signal: "SIGKILL" });

      await retrying.promise;
      retry.handle({ type: "spawned", id: 2, pid: 51520 });
      await vi.advanceTimersByTimeAsync(45_000);
      await new Promise<void>((resolve) => setImmediate(resolve));
      const error = await result;
      expect(error).toBeInstanceOf(OpenCodeLaunchError);
      expect(wasReportedToSentry(error)).toBe(true);
      expect(captured).toHaveLength(1);
      expect(captured[0]!.fingerprint).toEqual(["opencode", "server_launch", "launch-timeout", "win32"]);
      expect(captured[0]!.tags).toMatchObject({
        "opencode.first_timeout_stage": "worker_pending",
        "opencode.final_timeout_stage": "worker_started",
      });
    } finally {
      retry.handle({ type: "exit", id: 2, code: null, signal: "SIGKILL" });
      vi.useRealTimers();
      connectSentry(null as unknown as SentryApi);
    }
  });

  it.each(["exit", "timeout"])("waits for Windows tree kills through %s, including a closing lease and a spawn without a PID", async (result) => {
    vi.stubEnv("ADE_DISABLE_OFF_THREAD_SPAWN", "0");
    const closingKill = vi.fn(() => true);
    const startingKill = vi.fn(() => true);
    const closing = new OffThreadSpawn.OffThreadChild(closingKill, 1, () => {});
    const starting = new OffThreadSpawn.OffThreadChild(startingKill, 2, () => {});
    let started!: () => void;
    const spawning = new Promise<void>((resolve) => { started = resolve; });
    vi.mocked(OffThreadSpawn.spawnOffThread).mockImplementationOnce((_command, args) => {
      const port = args.join(" ").match(/--port=(\d+)/)?.[1];
      queueMicrotask(() => {
        closing.handle({ type: "spawned", id: 1, pid: 51519 });
        closing.stdout.write(`server listening on http://127.0.0.1:${port}\n`);
      });
      return closing;
    }).mockImplementationOnce(() => {
      started();
      return starting;
    });
    const acquire = (key: string) => acquireOpenCodeServer({
      profile: { key, isolated: false, shared: false }, ownerKind: "chat",
    });
    const lease = await acquire("worker-closing");
    lease.release({ stopIfUnused: true });
    expect(closingKill).toHaveBeenCalledWith("SIGKILL", true);
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    try {
      const acquisition = expect(acquire("worker-starting")).rejects.toThrow();
      await spawning;
      const drained = vi.fn();
      const stopping = openCodeServer.shutdownOpenCodeServers().then(drained);
      expect(startingKill).toHaveBeenCalledWith("SIGKILL", true);
      expect(closingKill).toHaveBeenCalledTimes(1);
      starting.handle({ type: "close", id: 2, code: null, signal: "SIGKILL" });
      await acquisition;
      await vi.advanceTimersByTimeAsync(0);
      expect(drained).not.toHaveBeenCalled();
      if (result === "timeout") {
        await vi.advanceTimersByTimeAsync(1_000);
        const registry = path.join(resolveAdeOpenCodeIsolationPaths().runtimeDir, "servers");
        expect(fs.existsSync(path.join(registry, "51519.json"))).toBe(true);
      } else {
        closing.handle({ type: "exit", id: 1, code: null, signal: "SIGKILL" });
      }
      await stopping;
      expect(drained).toHaveBeenCalledTimes(1);
    } finally {
      closing.handle({ type: "exit", id: 1, code: null, signal: "SIGKILL" });
      vi.useRealTimers();
    }
  });

  it("does not kill an unidentified Windows registry PID", async () => {
    const paths = resolveAdeOpenCodeIsolationPaths();
    const configFile = path.join(paths.root, "config-ade", "unidentified-server.json");
    fs.mkdirSync(path.dirname(configFile), { recursive: true });
    fs.writeFileSync(configFile, "{}", "utf8");
    writeManagedServerRecord({
      pid: 42424,
      port: 43120,
      ownerPid: 42425,
      startedAt: 1,
      configFile,
    });
    spawnSyncMock.mockImplementation(() => ({
      error: null,
      status: 0,
      stdout: 'Node,CommandLine,ParentProcessId,ProcessId\r\n',
      stderr: "",
    }));

    const result = await recoverManagedOpenCodeOrphans({ force: true, activePorts: () => new Set() });

    expect(result).toEqual({ recoveredPids: [], skippedPids: [42424] });
    expect(spawnSyncMock.mock.calls.some(([command]) => String(command).toLowerCase().includes("taskkill"))).toBe(false);
    expect(fs.existsSync(configFile)).toBe(true);
    expect(fs.existsSync(path.join(paths.runtimeDir, "servers", "42424.json"))).toBe(true);
  });
});

describe("OpenCode server profiles and idle window", () => {
  beforeEach(mockWindowsProcesses);

  afterEach(() => {
    vi.useRealTimers();
  });

  const mockServerStart = () => {
    vi.stubEnv("ADE_DISABLE_OFF_THREAD_SPAWN", "1");
    vi.mocked(spawn).mockImplementationOnce(((_command: string, args: string[]) => {
      const stdout = new PassThrough();
      const port = args.join(" ").match(/--port=(\d+)/)?.[1];
      setImmediate(() => stdout.write(`server listening on http://127.0.0.1:${port}\n`));
      return Object.assign(new EventEmitter(), { stdout, stderr: new PassThrough(), pid: undefined, exitCode: null, signalCode: null, kill: () => true });
    }) as unknown as typeof spawn);
  };
  const startServer = (key: string, oneOff: boolean) => {
    mockServerStart();
    return acquire(key, oneOff);
  };
  const acquire = (key: string, oneOff: boolean) =>
    acquireOpenCodeServer({ profile: { key, isolated: false, shared: true }, ownerKind: "auth", oneOff });

  it("honors immediate shutdown after the last concurrent use, including a failed read", async () => {
    const lease = await startServer("in-flight", false);
    let finish!: () => void;
    const pending = lease.withClient(() => new Promise<void>((resolve) => { finish = resolve; }));
    const other = lease.withClient(async () => { throw new Error("read failed"); });
    lease.release({ stopIfUnused: true });
    await expect(other).rejects.toThrow("read failed");
    expect(lease.isAlive()).toBe(true);
    expect(lease.withClient(async () => 1)).toBeNull();
    finish();
    await pending;
    expect(lease.isAlive()).toBe(false);
  });

  it.each([
    { source: "shared", strip: [], keep: ["OPENAI_API_KEY", "COPILOT_GITHUB_TOKEN", "OPENCODE_CONFIG_CONTENT"] },
    { source: "OpenAI", strip: ["OpenAI_Api_Key", "OPENAI_API_KEY", "OPENAI_ORG_ID", "OPENAI_ORGANIZATION", "OPENAI_PROJECT"] },
    { source: "github-copilot", strip: ["COPILOT_GITHUB_TOKEN", "gH_ToKen", "GH_ENTERPRISE_TOKEN", "GITHUB_ENTERPRISE_TOKEN"] },
    { source: "github-copilot-enterprise", strip: ["COPILOT_GITHUB_TOKEN", "Gh_Enterprise_Token"] },
    {
      source: "google",
      strip: ["Google_Api_Key", "GEMINI_API_KEY", "GOOGLE_GENERATIVE_AI_API_KEY", "google_application_credentials", "GOOGLE_GENAI_USE_VERTEXAI"],
      keep: ["ANTHROPIC_API_KEY"],
    },
    { source: "google-ai-plan", strip: ["GOOGLE_GENERATIVE_AI_API_KEY", "GOOGLE_APPLICATION_CREDENTIALS", "gemini_api_key"] },
    {
      source: "google-vertex",
      strip: [
        "GOOGLE_VERTEX_API_KEY", "Google_Api_Key", "GOOGLE_VERTEX_ENDPOINT", "GOOGLE_GENAI_USE_VERTEXAI",
        "GOOGLE_VERTEX_PROJECT", "GOOGLE_VERTEX_LOCATION", "VERTEX_LOCATION", "CLOUD_ML_REGION",
        "GOOGLE_CLOUD_PROJECT", "GOOGLE_CLOUD_LOCATION", "Google_Cloud_Quota_Project",
        "CLOUDSDK_CORE_PROJECT", "GCP_PROJECT", "GCLOUD_PROJECT",
      ],
      keep: ["GOOGLE_APPLICATION_CREDENTIALS", "CLOUDSDK_CONFIG"],
    },
    {
      source: "google-vertex-anthropic",
      strip: [
        "GOOGLE_API_KEY", "Gemini_Api_Key", "GOOGLE_GENERATIVE_AI_API_KEY", "GOOGLE_VERTEX_API_KEY", "GOOGLE_VERTEX_ENDPOINT",
        "ANTHROPIC_API_KEY", "Anthropic_Auth_Token", "ANTHROPIC_BASE_URL", "ANTHROPIC_VERTEX_BASE_URL",
        "ANTHROPIC_VERTEX_PROJECT_ID", "GOOGLE_VERTEX_PROJECT", "GOOGLE_VERTEX_LOCATION", "Vertex_Region_Claude_4_5_Opus",
        "CLOUDSDK_CORE_PROJECT", "GOOGLE_CLOUD_QUOTA_PROJECT", "GOOGLE_GENAI_USE_VERTEXAI",
      ],
      keep: ["GOOGLE_APPLICATION_CREDENTIALS", "CLOUDSDK_CONFIG"],
    },
    {
      source: "amazon-bedrock",
      strip: ["AWS_BEARER_TOKEN_BEDROCK", "AWS_ACCESS_KEY_ID", "AWS_SECRET_ACCESS_KEY", "AWS_SESSION_TOKEN", "AWS_PROFILE"],
      keep: ["AWS_CONFIG_FILE", "AWS_SHARED_CREDENTIALS_FILE"],
    },
    { source: "azure", strip: ["AZURE_API_KEY", "AZURE_COGNITIVE_SERVICES_API_KEY", "Azure_OpenAI_Api_Key"], keep: ["AZURE_CONFIG_DIR"] },
    { source: "azure-cognitive-services", strip: ["Azure_Cognitive_Services_Api_Key", "AZURE_API_KEY"], keep: ["AZURE_CONFIG_DIR"] },
    {
      source: "claude-agent",
      strip: ["CLAUDE_API_KEY", "CLAUDE_CODE_OAUTH_TOKEN", "CLAUDE_CODE_USE_BEDROCK", "CLAUDE_CODE_USE_VERTEX", "CLAUDE_CODE_USE_FOUNDRY"],
      keep: ["CLAUDE_CONFIG_DIR"],
    },
    { source: "anthropic", strip: ["Anthropic_Auth_Token", "ANTHROPIC_BASE_URL"] },
    { source: "xai", strip: ["GROK_API_KEY", "XAI_BASE_URL"] },
  ])("isolates $source on Windows while preserving native login discovery", async ({ source, strip, keep = [] }) => {
    const nativeAccount = source === "shared" ? undefined : { source, id: "account:test" };
    const blocked = [...strip, "opencode_api_key", "OpenCode_Go_Api_Key", "opencode_db", "OpenCode_Password",
      "Opencode_Config", "xdg_data_home", "Opencode_Server_Password"];
    if (nativeAccount) blocked.push("opencode_config_content", "OpenCode_Config_Dir", "xdg_config_home");
    const kept = [...keep, "OPENCODE_CLAUDE_PATH", "OPENROUTER_API_KEY"];
    vi.spyOn(hostRuntimeEnv, "userProcessEnv").mockImplementation(() =>
      Object.fromEntries([...blocked, ...kept].map((key) => [key, "fixture"])));
    mockServerStart();
    const lease = await acquireOpenCodeServer({
      profile: openCodeProfileFor({ projectConfig: {}, nativeAccount }),
      ownerKind: nativeAccount ? "chat" : "auth",
    });
    lease.release({ stopIfUnused: true });
    const env = vi.mocked(spawn).mock.calls.at(-1)?.[2]?.env;
    for (const key of blocked) expect(env).not.toHaveProperty(key);
    for (const key of kept) expect(env?.[key]).toBe("fixture");
    const paths = resolveAdeOpenCodeIsolationPaths();
    expect(env?.XDG_DATA_HOME).toBe(paths.dataHome);
    expect(env?.XDG_CONFIG_HOME).toBe(nativeAccount ? paths.configHome : undefined);
    expect(env?.OPENCODE_DISABLE_PROJECT_CONFIG).toBe(nativeAccount ? "1" : undefined);
  });

  it("isolates saved Console credentials before startup, including inactive keys, without changing secrets or other providers", async () => {
    const dir = path.join(resolveAdeOpenCodeIsolationPaths().dataHome, "opencode");
    fs.mkdirSync(dir, { recursive: true });
    const { DatabaseSync } = loadNodeSqlite();
    const db = new DatabaseSync(path.join(dir, "opencode.db"));
    try {
      db.exec("CREATE TABLE credential (integration_id TEXT, value TEXT, active INTEGER)");
      const rows = [
        ["opencode", "oauth"], ["opencode-go", "oauth"], ["opencode", "key"], ["opencode-go", "key"],
        ["openai", "oauth"], ["openrouter", "key"],
      ].map(([integration, type]) => ({
        integration, value: JSON.stringify({ type, marker: "unchanged" }),
        active: integration === "opencode-go" ? 0 : 1,
      }));
      for (const row of rows) {
        db.prepare("INSERT INTO credential VALUES (?, ?, ?)").run(row.integration, row.value, row.active);
      }
      for (const key of ["legacy-first", "legacy-second"]) {
        const lease = await startServer(key, true);
        lease.release({ stopIfUnused: true });
        expect(db.prepare("SELECT integration_id AS integration, value, active FROM credential ORDER BY rowid").all())
          .toEqual(rows.map((row) => ["opencode", "opencode-go"].includes(row.integration)
            ? { ...row, integration: "daex-retired-" + row.integration } : row));
      }
    } finally {
      db.close();
    }
  });

  it("stops a server only one-off work used soon, but not before a login renewal can land", async () => {
    const lease = await startServer("one-off", true);
    vi.useFakeTimers();
    lease.release();
    await vi.advanceTimersByTimeAsync(10_000);
    expect(lease.isAlive()).toBe(true);
    await vi.advanceTimersByTimeAsync(50_000);
    expect(lease.isAlive()).toBe(false);
  });

  it("keeps the full window for a server a chat used, whoever started it or left last", async () => {
    const carry = await startServer("chat", true);
    vi.useFakeTimers();
    const chat = await acquire("chat", false);
    carry.release();
    await vi.advanceTimersByTimeAsync(20 * 60_000);
    expect(chat.isAlive()).toBe(true);
    chat.release();
    (await acquire("chat", true)).release();
    await vi.advanceTimersByTimeAsync(9 * 60_000);
    expect(chat.isAlive()).toBe(true);
    await vi.advanceTimersByTimeAsync(2 * 60_000);
    expect(chat.isAlive()).toBe(false);
  });
});

describe("OpenCode Console configuration", () => {
  const registryTime = Date.UTC(2026, 2, 2);
  const snapshot = {
    schemaVersion: 1, generatedAt: new Date(registryTime).toISOString(), agents: [], models: [], prices: {},
    listings: { opencode: { paid: {} }, "opencode-go": { paid: {} } },
  };

  it("requires a successful registry refresh before reusing an expired paid listing", async () => {
    let now = registryTime;
    const fetchSnapshot = vi.fn()
      .mockResolvedValueOnce({ status: "ok", snapshot, etag: "v1" })
      .mockResolvedValueOnce({ status: "error", message: "upstream failure" })
      .mockResolvedValueOnce({ status: "not_modified" });
    const store = createModelRegistryStore({ dir: adeHome, fetchSnapshot, nowMs: () => now });
    const detach = attachOpenCodePlanRegistry(store);
    try {
      await assertOpenCodePlanModel("opencode", "paid");
      await assertOpenCodePlanModel("opencode-go", "paid");
      expect(fetchSnapshot).toHaveBeenCalledTimes(1);
      now += 12 * 3_600_000;
      await expect(assertOpenCodePlanModel("opencode", "paid")).rejects.toThrow("check the OpenCode plan");
      expect(store.getSnapshot()?.listings?.opencode).toHaveProperty("paid");
      await expect(assertOpenCodePlanModel("opencode-go", "paid")).rejects.toThrow("check the OpenCode plan");
      await expect(resolveOpenCodeLaunchBinding({
        model: { providerID: "opencode", id: "big-pickle" }, pin: {}, sessionId: "zen-free", forNewSession: true,
      })).resolves.toEqual({ opencode: { settings: { apiKey: "public" } } });
      expect(fetchSnapshot).toHaveBeenCalledTimes(2);
      now += 9_999;
      await expect(assertOpenCodePlanModel("opencode", "paid")).rejects.toThrow("check the OpenCode plan");
      now += 1;
      await store.refresh();
      expect(fetchSnapshot).toHaveBeenCalledTimes(2);
      await Promise.all([assertOpenCodePlanModel("opencode", "paid"), assertOpenCodePlanModel("opencode-go", "paid")]);
      expect(fetchSnapshot).toHaveBeenCalledTimes(3);
      expect(fetchSnapshot).toHaveBeenLastCalledWith("v1");
    } finally {
      detach();
    }
  });

  it("retries a failed forced plan check on a fresh snapshot and throttles only confirmed misses", async () => {
    let now = registryTime;
    const fetchSnapshot = vi.fn()
      .mockResolvedValueOnce({ status: "ok", snapshot, etag: "v1" })
      .mockRejectedValueOnce(new Error("offline"))
      .mockResolvedValueOnce({ status: "not_modified" })
      .mockResolvedValueOnce({
        status: "ok", etag: "v2", snapshot: { ...snapshot, listings: { opencode: { paid: {}, added: {} } } },
      })
      .mockRejectedValueOnce(new Error("offline"))
      .mockResolvedValueOnce({ status: "not_modified" });
    const store = createModelRegistryStore({ dir: adeHome, fetchSnapshot, nowMs: () => now });
    const detach = attachOpenCodePlanRegistry(store);
    try {
      await assertOpenCodePlanModel("opencode", "paid");
      await Promise.all([
        expect(assertOpenCodePlanModel("opencode", "added")).rejects.toThrow("check the OpenCode plan"),
        expect(assertOpenCodePlanModel("opencode", "paid")).rejects.toThrow("check the OpenCode plan"),
      ]);
      now += 9_999;
      await expect(assertOpenCodePlanModel("opencode", "another")).rejects.toThrow("check the OpenCode plan");
      await expect(assertOpenCodePlanModel("opencode", "paid")).rejects.toThrow("check the OpenCode plan");
      expect(fetchSnapshot).toHaveBeenCalledTimes(2);
      now += 1;
      await assertOpenCodePlanModel("opencode", "paid");
      expect(fetchSnapshot).toHaveBeenCalledTimes(3);
      await assertOpenCodePlanModel("opencode", "added");
      await expect(assertOpenCodePlanModel("opencode", "missing")).rejects.toThrow("check the OpenCode plan");
      now += 10_000;
      await expect(assertOpenCodePlanModel("opencode", "missing")).rejects.toThrow("unavailable");
      await expect(assertOpenCodePlanModel("opencode-go", "another")).rejects.toThrow("unavailable");
      expect(fetchSnapshot).toHaveBeenCalledTimes(6);
      expect(fetchSnapshot).toHaveBeenLastCalledWith("v2");
    } finally {
      detach();
    }
  });

  it.each(["invalid", "2026-02-30T00:00:00.000Z", "2099-01-01T00:00:00.000Z", 123])(
    "requires revalidation of a paid listing with corrupt fetchedAt %j", async (fetchedAt) => {
      fs.writeFileSync(path.join(adeHome, "registry.json"), JSON.stringify({ fetchedAt, snapshot, etag: "v1" }));
      const fetchSnapshot = vi.fn().mockResolvedValue({ status: "error", message: "offline" });
      const store = createModelRegistryStore({ dir: adeHome, fetchSnapshot, nowMs: () => registryTime });
      const detach = attachOpenCodePlanRegistry(store);
      try {
        await expect(assertOpenCodePlanModel("opencode", "paid")).rejects.toThrow("check the OpenCode plan");
        expect(fetchSnapshot).toHaveBeenCalledWith("v1");
      } finally {
        detach();
      }
    },
  );

  it("excludes every spelling of the selected native account after merging providers", () => {
    const config = buildOpenCodeConfig({
      isolated: true,
      nativeAccount: { source: "OpenAI", id: "account:test" },
      projectConfig: {
        ai: {
          apiKeys: { " OpenAI ": "project", "openai-other": "unrelated" },
          customProviders: [{ id: "OPENAI", name: "Alias", baseURL: "https://example.org", models: ["alias"] }],
          customModelSlugs: ["OpenAi/alias"],
        },
      },
      apiConnectionProviders: { openai: { settings: { apiKey: "synced" } } },
      presetProviders: { OpenAI: { settings: { apiKey: "preset" } } },
    });
    expect(config.providers).toEqual({ "openai-other": { settings: { apiKey: "unrelated" } } });
  });

  it("reserves Zen and Go for the launch preset and keeps native Console sign-in off", () => {
    const args = {
      projectConfig: {
        ai: {
          apiKeys: { opencode: "project", " OpenCode-Go ": "project", other: "unrelated" },
          customProviders: [{ id: "opencode", name: "Other", baseURL: "https://example.org", models: ["alias"] }],
          customModelSlugs: ["opencode/alias", "opencode-go/alias"],
        },
      },
      apiConnectionProviders: { "opencode-go": { settings: { apiKey: "implicit" } } },
    };
    const config = buildOpenCodeConfig(args);
    expect(config.providers).toEqual({ other: { settings: { apiKey: "unrelated" } } });
    for (const resource of ["opencode", "opencode-go"]) {
      expect(config.policies).toContainEqual({ action: "integration.connect", resource, effect: "deny" });
    }
    const presetProviders = {
      opencode: { settings: { apiKey: "public" } },
      "opencode-go": { settings: { apiKey: "selected", baseURL: "https://example.org/go" }, models: { chosen: {} } },
    };
    expect(buildOpenCodeConfig({ ...args, presetProviders }).providers).toEqual({
      other: { settings: { apiKey: "unrelated" } },
      ...presetProviders,
    });
  });
});

describe("OpenCode chat recovery", () => {
  const args = {
    config: { projectConfig: {} },
    directory: "/workspace",
    sessionId: "saved",
    agent: "ade-plan",
    model: { providerID: "opencode", id: "chosen" },
    permissions: openCodeSessionRulesFor("plan"),
    instructions: "Context",
    environment: { TEST: "1" },
    stopServerOnClose: true,
  } satisfies Parameters<typeof startOpenCodeChatSession>[0];
  const missing = { _tag: "SessionNotFoundError", sessionID: args.sessionId };

  function recoveryServer() {
    const session = {
      get: vi.fn().mockResolvedValue({ id: args.sessionId, agent: "ade-edit", metadata: { adeSurface: "chat" } }),
      create: vi.fn().mockResolvedValue({ id: "fresh" }),
      switchAgent: vi.fn(), switchModel: vi.fn(), update: vi.fn(), environment: vi.fn(),
    };
    const put = vi.fn();
    const config = { get: vi.fn() };
    const client = { session, config, experimental: { session: { instructions: { entry: { put } } } } };
    const release = vi.fn();
    const acquire = vi.spyOn(openCodeServer, "acquireOpenCodeServer")
      .mockResolvedValue({ client, release } as unknown as OpenCodeServerLease);
    vi.spyOn(openCodeConfig, "buildOpenCodeConfig").mockReturnValue({});
    const personalStore = vi.spyOn(openCodeCredentials, "readOpenCodeDb").mockReturnValue(false);
    return { session, config, put, release, acquire, personalStore };
  }

  it("refuses Config before starting an isolated chat or changing its saved session", async () => {
    const { acquire } = recoveryServer();
    for (const config of [
      { projectConfig: {}, isolated: true },
      { projectConfig: {}, nativeAccount: { source: "openai", id: "account:chosen" } },
    ]) {
      for (const sessionId of [undefined, args.sessionId]) {
        await expect(startOpenCodeChatSession({ ...args, sessionId, config, agent: null }))
          .rejects.toThrow(/Config permissions/);
      }
    }
    expect(acquire).not.toHaveBeenCalled();
  });

  it("requires the original session for recovery and preserves the ordinary missing-session fallback", async () => {
    const { session, release, acquire, personalStore } = recoveryServer();
    const strict = { ...args, requireExistingSession: true };
    for (const sessionId of [undefined, null, "  "]) {
      await expect(startOpenCodeChatSession({ ...strict, sessionId })).rejects.toBeInstanceOf(OpenCodeResumeUnavailableError);
    }
    expect(acquire).not.toHaveBeenCalled();
    session.get.mockRejectedValue(missing);
    await expect(startOpenCodeChatSession(strict)).rejects.toBeInstanceOf(OpenCodeResumeUnavailableError);
    expect(release).toHaveBeenCalledWith({ stopIfUnused: true });
    personalStore.mockReturnValueOnce(true);
    await expect(startOpenCodeChatSession(strict)).rejects.toBeInstanceOf(OpenCodeSessionInPersonalStoreError);
    expect(session.create).not.toHaveBeenCalled();

    const fresh = await startOpenCodeChatSession(args);
    expect(fresh).toMatchObject({ resumed: false, sessionId: "fresh" });
    expect(session.create).toHaveBeenCalledWith(expect.objectContaining({
      agent: args.agent, model: args.model, permissions: args.permissions,
    }));
    fresh.close();
  });

  it.each([true, false])("retries lookup and setup failures on the same thread (strict %s)", async (requireExistingSession) => {
    const { session, config, put, release, personalStore } = recoveryServer();
    const request = { ...args, requireExistingSession };
    for (const error of [
      new Error("transport"), { _tag: "UnauthorizedError" }, { _tag: "LocationNotFoundError" }, { ...missing, sessionID: "other" },
    ]) {
      session.get.mockRejectedValueOnce(error);
      await expect(startOpenCodeChatSession(request)).rejects.toBe(error);
    }
    session.get.mockResolvedValueOnce({ id: "other" });
    await expect(startOpenCodeChatSession(request)).rejects.toThrow();
    expect(session.update).not.toHaveBeenCalled();
    session.get.mockResolvedValueOnce({ id: args.sessionId });
    session.update.mockRejectedValueOnce(missing);
    await expect(startOpenCodeChatSession(request)).rejects.toBe(missing);
    config.get.mockRejectedValueOnce(missing);
    await expect(startOpenCodeChatSession({ ...request, agent: null })).rejects.toBe(missing);
    for (const operation of [session.switchAgent, session.switchModel, session.update, put, session.environment]) {
      operation.mockRejectedValueOnce(missing);
      await expect(startOpenCodeChatSession(request)).rejects.toBe(missing);
    }
    expect(personalStore).not.toHaveBeenCalled();
    expect(release).toHaveBeenCalledTimes(session.get.mock.calls.length);
    const resumed = await startOpenCodeChatSession(request);
    expect(resumed).toMatchObject({ resumed: true, sessionId: args.sessionId });
    expect(session.switchModel).toHaveBeenCalledWith({ sessionID: args.sessionId, model: args.model });
    expect(session.update).toHaveBeenCalledWith({ sessionID: args.sessionId, permissions: args.permissions });
    expect(session.create).not.toHaveBeenCalled();
    resumed.close();
  });
});

describe("OpenCode session mode", () => {
  it("moves an ADE agent back to the configured default for config-toml", async () => {
    const switchAgent = vi.fn();
    const client = {
      config: {
        get: vi.fn().mockResolvedValue([
          { type: "document", info: { default_agent: "project-default" } },
        ]),
      },
      session: {
        switchAgent,
        switchModel: vi.fn(),
        update: vi.fn(),
      },
    } as unknown as OpenCodeClient;

    await applyOpenCodeSessionMode(
      client,
      {
        id: "session-1",
        agent: "ade-full-auto",
        permissions: [{ action: "edit", resource: "*", effect: "deny" }],
        location: { directory: "/workspace" },
      },
      { agent: null, rules: [] },
    );

    expect(switchAgent).toHaveBeenCalledWith({ sessionID: "session-1", agent: "project-default" });
    expect(client.session.update).toHaveBeenCalledWith({ sessionID: "session-1", permissions: [] });
  });
});

/**
 * OpenCode's evaluation: the last rule whose action and resource match wins
 * (the guards use exact strings and leading wildcards).
 */
function decide(rules: readonly OpenCodePermissionRule[], action: string, resource: string): string | undefined {
  const matches = (pattern: string, value: string) =>
    pattern.startsWith("*") ? value.endsWith(pattern.slice(1)) : pattern === value;
  return [...rules].reverse().find((rule) => matches(rule.action, action) && matches(rule.resource, resource))?.effect;
}

describe("OpenCode lane guard", () => {
  const config = buildOpenCodeConfig({ projectConfig: {} as never });
  const agents = config.agents as Record<string, { permissions: OpenCodePermissionRule[] }>;

  it("sets a server-wide API deny for children that inherited pre-2.7 rules", () => {
    expect(config.policies).toContainEqual({ action: "tool.use", resource: "opencode_api:*", effect: "deny" });
  });

  it.each([
    ["edit session", openCodeSessionRulesFor("edit")],
    ["plan session", openCodeSessionRulesFor("plan")],
    ["config-toml session", openCodeSessionRulesFor("config-toml")],
    ["default session", openCodeSessionRulesFor(null)],
    ["ade-edit agent", agents["ade-edit"]!.permissions],
    ["ade-plan agent", agents["ade-plan"]!.permissions],
    ["ade-helper agent", agents["ade-helper"]!.permissions],
  ])("keeps a %s out of OpenCode's worktree tools and off its own lane", (_label, rules) => {
    expect(decide(rules, "opencode_worktree_create", "*")).toBe("deny");
    expect(decide(rules, "opencode_worktree_list", "*")).toBe("deny");
    for (const tool of ["move", "create", "prompt", "interrupt"]) {
      expect(decide(rules, `opencode_session_${tool}`, "*"), tool).toBe("deny");
    }
    expect(decide(rules, "opencode_api", "POST /api/session")).toBe("deny");
    expect(decide(rules, "opencode_api", "GET /api/worktree")).toBe("deny");
    // Both worktree_create and worktree_remove check edit on the lane root in 2.7.
    for (const root of [".", "..", "../.."]) {
      expect(decide(rules, "edit", root), root).toBe("deny");
    }
  });

  it("gives a Verify reviewer no way out to the web, and leaves plan mode's alone", () => {
    const reviewer = openCodeSessionRulesFor("plan", { checkoutOnly: true });
    for (const tool of ["webfetch", "websearch", "external_directory", "skill"]) expect(decide(reviewer, tool, "https://x.test"), tool).toBe("deny");
    expect(decide(openCodeSessionRulesFor("plan"), "webfetch", "https://x.test")).not.toBe("deny");
  });

  // Full access has no lane guard, but chats are still made the DAEX way (owner's rule).
  it.each([
    ["full-auto session", openCodeSessionRulesFor("full-auto")],
    ["ade-full-auto agent", agents["ade-full-auto"]!.permissions],
  ])("keeps the session and API restrictions in a %s", (_label, rules) => {
    expect(decide(rules, "opencode_worktree_create", "*")).toBe("allow");
    expect(decide(rules, "subagent", "general")).toBe("allow");
    expect(decide(rules, "execute", "*")).toBe("allow");
    expect(decide(rules, "webfetch", "https://example.com")).toBe("allow");
    expect(decide(rules, "opencode_api", "POST /api/session/other/prompt")).toBe("deny");
    expect(decide(rules, "opencode_api", "GET /api/worktree")).toBe("deny");
    for (const tool of ["move", "create", "prompt", "interrupt"]) {
      expect(decide(rules, `opencode_session_${tool}`, "*"), tool).toBe("deny");
    }
    expect(decide(rules, "edit", ".")).toBe("allow");
  });

  it("preserves web, shell and subagent approvals in Plan, Edit and config-toml", () => {
    for (const mode of ["plan", "edit", "config-toml"]) {
      const rules = openCodeSessionRulesFor(mode);
      expect(decide(rules, "webfetch", "https://example.com")).toBeUndefined();
      expect(decide(rules, "execute", "*")).toBeUndefined();
      expect(decide(rules, "subagent", "explore")).toBeUndefined();
      expect(decide(rules, "shell", "git status")).toBe(mode === "config-toml" ? undefined : "ask");
    }
  });

  it("leaves file edits to the mode", () => {
    expect(decide(openCodeSessionRulesFor("full-auto"), "edit", "src/index.ts")).toBe("allow");
    expect(decide(openCodeSessionRulesFor("edit"), "edit", "src/index.ts")).toBe("ask");
    expect(decide(openCodeSessionRulesFor("edit"), "edit", "../../src/index.ts")).toBe("ask");
    expect(decide(openCodeSessionRulesFor("plan"), "edit", "src/index.ts")).toBe("deny");
    // The user's own config decides everything else for config-toml.
    expect(decide(openCodeSessionRulesFor("config-toml"), "edit", "src/index.ts")).toBeUndefined();
  });
});
