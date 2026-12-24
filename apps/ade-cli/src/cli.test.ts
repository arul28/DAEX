import { spawn, spawnSync, type ChildProcess } from "node:child_process";
import fs from "node:fs";
import { createServer } from "node:http";
import os from "node:os";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  buildCliPlan,
  LANE_SETUP_EXIT,
  laneSetupVerdict,
  detectAccountLoginMode,
  formatDiagnosticError,
  formatOutput,
  isEphemeralRuntimeSocketPath,
  machineRuntimeMismatchReason,
  monitorBrainSocketOwnership,
  unlinkOwnedRuntimeSocket,
  parseCliArgs,
  runCli,
  startHeadlessRpcSocketServer,
  startHeadlessRpcTcpServer,
  formatBrainStatus,
  readProjectHostReadiness,
  shouldBlockManualMachineRuntimeSpawn,
  shouldProbeBrainStartupState,
  shouldAttemptDesktopSocketConnection,
} from "./cli";
import {
  DEVELOPMENT_ADE_CLERK_ISSUER,
  DEVELOPMENT_ADE_CLERK_OAUTH_CLIENT_ID,
} from "../../desktop/src/shared/accountDirectory";
import { isAdeRuntimeNamedPipePath } from "../../desktop/src/shared/adeRuntimeIpc";
import { resolveMachineAdeLayout } from "./services/projects/machineLayout";
import { generateRpcAuthToken } from "./rpcAuth";
import { JsonRpcClient } from "./lib/jsonRpcClient";
import { EncryptedFileCredentialStore } from "./services/credentials/credentialStore";
import { readBrainHeartbeat } from "./services/runtime/brainHeartbeat";
import { resolveTrustedWindowsTool } from "./lib/trustedWindowsTools";
import { localIpcListenOptions } from "./services/runtime/localIpcListenOptions";
import { restoreNamedPipePath } from "./lib/cliGlobalArgs";
import { resolveCanonicalCommandLineLaunch } from "../../desktop/src/shared/shell";

process.env.ADE_ENABLE_AUTOMATIONS = "1";
process.env.ADE_ENABLE_MACOS_VM = "1";

const crdtHostIt = process.platform === "darwin" ? it : it.skip;

/**
 * Waits for a DETACHED test brain to leave, and kills it if it will not.
 *
 * A brain owns its ADE_HOME for as long as it runs: it writes the credential
 * store, that store's lock file, and the relay configuration under
 * `secrets/`, plus its heartbeat under `runtime/`. `ade runtime stop` returns
 * when the shutdown request is answered, not when the process is gone, and it
 * reports rather than throws when it never reached a brain at all. A teardown
 * that removes ADE_HOME on that signal alone races those writes: one file
 * created between `rmSync`'s readdir and its rmdir fails the whole teardown
 * with ENOTEMPTY.
 */
async function waitForDetachedProcessExit(
  pid: number | null,
  timeoutMs = 10_000,
): Promise<void> {
  if (pid === null || !Number.isInteger(pid) || pid <= 0) return;
  // Same rule as the brain's "self" heartbeat verdict: never signal your own
  // process. A stale heartbeat naming this pid would SIGKILL the test runner.
  if (pid === process.pid) return;
  const isRunning = (): boolean => {
    try {
      process.kill(pid, 0);
      return true;
    } catch (error: unknown) {
      // EPERM means the process exists and belongs to somebody else, which is
      // still "running" for this purpose. Only ESRCH means it is gone.
      return (error as NodeJS.ErrnoException | null)?.code !== "ESRCH";
    }
  };
  const waitUntilGone = async (deadline: number): Promise<boolean> => {
    while (Date.now() < deadline) {
      if (!isRunning()) return true;
      await new Promise((resolve) => setTimeout(resolve, 25));
    }
    return !isRunning();
  };
  if (await waitUntilGone(Date.now() + timeoutMs)) return;
  try {
    process.kill(pid, "SIGKILL");
  } catch {
    // Already gone, or not ours to signal.
  }
  // SIGKILL is not synchronous either: the process still has to be reaped.
  await waitUntilGone(Date.now() + 2_000);
}

/**
 * `withEnv` restores the environment as soon as `run` RETURNS, so an async
 * callback would have its env pulled out from under it before the awaited work
 * ever starts. Anything that reads process.env asynchronously needs this one.
 */
async function withEnvAsync<T>(
  updates: Record<string, string | undefined>,
  run: () => Promise<T>,
): Promise<T> {
  const previous = new Map<string, string | undefined>();
  for (const key of Object.keys(updates)) {
    previous.set(key, process.env[key]);
    const value = updates[key];
    if (value === undefined) delete process.env[key];
    else process.env[key] = value;
  }
  try {
    return await run();
  } finally {
    for (const [key, value] of previous) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
  }
}

function withEnv<T>(updates: Record<string, string | undefined>, run: () => T): T {
  const previous = new Map<string, string | undefined>();
  for (const key of Object.keys(updates)) {
    previous.set(key, process.env[key]);
    const value = updates[key];
    if (value === undefined) {
      delete process.env[key];
    } else {
      process.env[key] = value;
    }
  }
  try {
    return run();
  } finally {
    for (const [key, value] of previous) {
      if (value === undefined) {
        delete process.env[key];
      } else {
        process.env[key] = value;
      }
    }
  }
}

function baseResolveOpts(): Omit<
  Parameters<typeof formatOutput>[1],
  "projectRoot" | "workspaceRoot"
> {
  return {
    role: "external",
    headless: true,
    requireSocket: false,
    socketPath: null,
    pretty: false,
    text: false,
    json: false,
    timeoutMs: 15_000,
  };
}

function expectExecutePlan(
  plan: ReturnType<typeof buildCliPlan>,
): Extract<ReturnType<typeof buildCliPlan>, { kind: "execute" }> {
  expect(plan.kind).toBe("execute");
  if (plan.kind !== "execute") {
    throw new Error(`Expected execute plan, got ${plan.kind}`);
  }
  return plan;
}

function expectStaticPlan(
  plan: ReturnType<typeof buildCliPlan>,
): Extract<ReturnType<typeof buildCliPlan>, { kind: "static" }> {
  expect(plan.kind).toBe("static");
  if (plan.kind !== "static") {
    throw new Error(`Expected static plan, got ${plan.kind}`);
  }
  return plan;
}

/**
 * Run the enclosing block with no ambient `ADE_CHAT_SESSION_ID`.
 *
 * Plan builders read the spawn-lineage flags before anything else, so a suite
 * that runs inside an ADE-tracked agent shell would otherwise get the lineage
 * default (or its usage error) instead of the behaviour under test. Captures
 * the value inside `beforeEach` so nested blocks that set their own id still
 * see it restored.
 */
function useNoAmbientChatSession(): void {
  let ambientChatSessionId: string | undefined;
  beforeEach(() => {
    ambientChatSessionId = process.env.ADE_CHAT_SESSION_ID;
    delete process.env.ADE_CHAT_SESSION_ID;
  });
  afterEach(() => {
    if (ambientChatSessionId === undefined) delete process.env.ADE_CHAT_SESSION_ID;
    else process.env.ADE_CHAT_SESSION_ID = ambientChatSessionId;
  });
}

function writeSyncHostSingletonLock(args: {
  lockPath: string;
  pid: number;
  port: number;
  packageChannel: string | null;
  adeHome: string;
}): void {
  const now = "2026-06-11T00:00:00.000Z";
  fs.mkdirSync(path.dirname(args.lockPath), { recursive: true });
  fs.writeFileSync(args.lockPath, `${JSON.stringify({
    version: 1,
    owner: {
      id: "other-channel-brain",
      pid: args.pid,
      port: args.port,
      appName: args.packageChannel === "beta" ? "ADE Beta" : "ADE",
      packageChannel: args.packageChannel,
      adeHome: args.adeHome,
      serviceName: args.packageChannel === "beta" ? "com.ade.runtime.beta" : "com.ade.runtime",
      socketPath: path.join(args.adeHome, "sock", "ade.sock"),
      projectRoot: "/Users/admin/Projects/ADE",
      commandLine: null,
      quitCommand: `ADE_HOME='${args.adeHome}' ade brain stop --text`,
      createdAt: now,
      updatedAt: now,
    },
  }, null, 2)}\n`, "utf8");
}

function withTsxNodeOptions(value: string | undefined): string {
  const existing = value?.trim();
  return existing ? `${existing} --import tsx` : "--import tsx";
}

/**
 * A sync-host singleton lock owned by a SAME-channel brain (same ADE_HOME),
 * which the startup loop retries against forever rather than failing the brain
 * outright the way a cross-channel owner does.
 */
function writeSameChannelSyncHostLock(args: {
  lockPath: string;
  pid: number;
  port: number;
  adeHome: string;
}): void {
  const now = new Date().toISOString();
  fs.mkdirSync(path.dirname(args.lockPath), { recursive: true });
  fs.writeFileSync(args.lockPath, `${JSON.stringify({
    version: 1,
    owner: {
      id: "sync-host-squatter",
      pid: args.pid,
      port: args.port,
      appName: "ADE",
      packageChannel: null,
      adeHome: args.adeHome,
      serviceName: "com.ade.runtime",
      socketPath: path.join(args.adeHome, "sock", "ade.sock"),
      projectRoot: null,
      commandLine: null,
      quitCommand: `ADE_HOME='${args.adeHome}' ade brain stop --text`,
      createdAt: now,
      updatedAt: now,
    },
  }, null, 2)}\n`, "utf8");
}

function readSyncHostLockOwnerPid(lockPath: string): number | null {
  try {
    const parsed = JSON.parse(fs.readFileSync(lockPath, "utf8")) as {
      owner?: { pid?: unknown };
    };
    return typeof parsed.owner?.pid === "number" ? parsed.owner.pid : null;
  } catch {
    return null;
  }
}

function killChildQuietly(child: ChildProcess | null, signal: NodeJS.Signals): void {
  if (!child || child.exitCode != null || child.signalCode != null) return;
  try {
    child.kill(signal);
  } catch {
    // Already gone.
  }
}

it("keeps destructive delete previews entirely off the RPC path", () => {
  for (const command of ["chat", "lanes"]) {
    const preview = expectStaticPlan(buildCliPlan([command, "delete", "target", "--dry-run", "--force"]));
    expect(preview.value).toMatchObject({
      dryRun: true,
      input: command === "chat" ? { sessionId: "target" } : { laneId: "target", force: true },
    });
  }
});

describe("ADE CLI", () => {
  useNoAmbientChatSession();

  it("treats rejected packaged development env credentials as absent when selecting login mode", () => {
    const developmentAccessToken = [
      Buffer.from(JSON.stringify({ alg: "none", typ: "JWT" })).toString("base64url"),
      Buffer.from(JSON.stringify({
        iss: DEVELOPMENT_ADE_CLERK_ISSUER,
        sub: "development-user",
        exp: Math.floor(Date.now() / 1000) + 3_600,
      })).toString("base64url"),
      "signature",
    ].join(".");
    const developmentRefreshToken = `ade_account_v1.${Buffer.from(JSON.stringify({
      version: 1,
      refreshToken: "development-refresh-token",
      issuer: DEVELOPMENT_ADE_CLERK_ISSUER,
      clientId: DEVELOPMENT_ADE_CLERK_OAUTH_CLIENT_ID,
    }), "utf8").toString("base64url")}`;

    for (const credential of [developmentAccessToken, developmentRefreshToken]) {
      const env = {
        ADE_RUNTIME_PACKAGED: "1",
        ADE_ACCOUNT_TOKEN: credential,
        DISPLAY: ":0",
      } as NodeJS.ProcessEnv;
      expect(detectAccountLoginMode({ env, platform: "linux" })).toBe("loopback");
      expect(detectAccountLoginMode({
        env: { ...env, SSH_CONNECTION: "host details" },
        platform: "linux",
      })).toBe("device");
      expect(detectAccountLoginMode({
        env: { ...env, ADE_ALLOW_DEVELOPMENT_CLERK: "1" },
        platform: "linux",
      })).toBe("env-token");
    }
  });

  it("defaults ordinary CLI calls to the agent runtime role", () => {
    const previousRole = process.env.ADE_DEFAULT_ROLE;
    delete process.env.ADE_DEFAULT_ROLE;
    try {
      const parsed = parseCliArgs(["lanes", "list"]);
      expect(parsed.options.role).toBe("agent");
      expect(parsed.options.roleExplicit).toBeUndefined();

      process.env.ADE_DEFAULT_ROLE = "cto";
      const inherited = parseCliArgs(["serve"]);
      expect(inherited.options.role).toBe("cto");
      expect(inherited.options.roleExplicit).toBeUndefined();

      const explicit = parseCliArgs(["--role", "agent", "serve"]);
      expect(explicit.options.role).toBe("agent");
      expect(explicit.options.roleExplicit).toBe(true);
    } finally {
      if (previousRole === undefined) delete process.env.ADE_DEFAULT_ROLE;
      else process.env.ADE_DEFAULT_ROLE = previousRole;
    }
  });

  // Spawns a real owner process, writes a lock, then boots `serve`. The
  // conflict is classified on the first attempt with no retry budget, so this
  // costs about a second in isolation; 30s is headroom over that, not a
  // schedule to fill. It inherited the 5s default and only ever passed on a
  // favourable worker layout, so a 173rd file in the pool was enough to time
  // it out. Deliberately NOT the sibling's 150s: that number is sized by the
  // sibling's own 60s + 45s polling budget, which this test does not have, and
  // copying it would let a 100s regression pass green.
  crdtHostIt("serve fails instead of exiting successfully when another channel owns mobile sync", async () => {
    const adeHome = fs.mkdtempSync(path.join(os.tmpdir(), "ade-cli-serve-conflict-"));
    const projectRoot = path.join(adeHome, "project");
    const lockPath = path.join(adeHome, "sync-host-lock.json");
    const socketPath = path.join(adeHome, "sock", "ade.sock");
    fs.mkdirSync(projectRoot, { recursive: true });
    const originalEnv = {
      ADE_HOME: process.env.ADE_HOME,
      ADE_PROJECT_ROOT: process.env.ADE_PROJECT_ROOT,
      ADE_PACKAGE_CHANNEL: process.env.ADE_PACKAGE_CHANNEL,
      ADE_SYNC_HOST_LOCK_PATH: process.env.ADE_SYNC_HOST_LOCK_PATH,
      ADE_SYNC_HOST_SINGLETON_TEST_MODE: process.env.ADE_SYNC_HOST_SINGLETON_TEST_MODE,
      ADE_DISABLE_RUNTIME_SERVICE_INSTALL: process.env.ADE_DISABLE_RUNTIME_SERVICE_INSTALL,
      ADE_DISABLE_TOOLS_FETCH: process.env.ADE_DISABLE_TOOLS_FETCH,
      ADE_DEV_TEST_MACHINE: process.env.ADE_DEV_TEST_MACHINE,
    };
    const ownerProcess = spawn(process.execPath, ["-e", "setInterval(() => {}, 1000);"], {
      stdio: "ignore",
    });
    ownerProcess.on("error", () => {});
    ownerProcess.unref();
    if (!ownerProcess.pid) {
      throw new Error("Failed to start fake sync-host owner process.");
    }

    try {
      process.env.ADE_HOME = adeHome;
      process.env.ADE_PROJECT_ROOT = projectRoot;
      delete process.env.ADE_PACKAGE_CHANNEL;
      process.env.ADE_SYNC_HOST_LOCK_PATH = lockPath;
      process.env.ADE_SYNC_HOST_SINGLETON_TEST_MODE = "1";
      process.env.ADE_DISABLE_RUNTIME_SERVICE_INSTALL = "1";
      process.env.ADE_DISABLE_TOOLS_FETCH = "1";
      // Its own machine on this computer: a scratch home may host sync, and an
      // installed ADE brain running here does not switch sync off.
      process.env.ADE_DEV_TEST_MACHINE = "1";
      writeSyncHostSingletonLock({
        lockPath,
        pid: ownerProcess.pid,
        port: 8801,
        packageChannel: "alpha",
        adeHome: path.join(os.homedir(), ".ade-alpha"),
      });

      await expect(runCli(["serve", "--socket", socketPath])).rejects.toThrow(
        "DAEX brain refusing to run without mobile sync.",
      );
      expect(fs.existsSync(socketPath)).toBe(false);
    } finally {
      if (originalEnv.ADE_HOME === undefined) delete process.env.ADE_HOME;
      else process.env.ADE_HOME = originalEnv.ADE_HOME;
      if (originalEnv.ADE_PROJECT_ROOT === undefined) delete process.env.ADE_PROJECT_ROOT;
      else process.env.ADE_PROJECT_ROOT = originalEnv.ADE_PROJECT_ROOT;
      if (originalEnv.ADE_PACKAGE_CHANNEL === undefined) delete process.env.ADE_PACKAGE_CHANNEL;
      else process.env.ADE_PACKAGE_CHANNEL = originalEnv.ADE_PACKAGE_CHANNEL;
      if (originalEnv.ADE_SYNC_HOST_LOCK_PATH === undefined) delete process.env.ADE_SYNC_HOST_LOCK_PATH;
      else process.env.ADE_SYNC_HOST_LOCK_PATH = originalEnv.ADE_SYNC_HOST_LOCK_PATH;
      if (originalEnv.ADE_SYNC_HOST_SINGLETON_TEST_MODE === undefined) delete process.env.ADE_SYNC_HOST_SINGLETON_TEST_MODE;
      else process.env.ADE_SYNC_HOST_SINGLETON_TEST_MODE = originalEnv.ADE_SYNC_HOST_SINGLETON_TEST_MODE;
      if (originalEnv.ADE_DISABLE_RUNTIME_SERVICE_INSTALL === undefined) delete process.env.ADE_DISABLE_RUNTIME_SERVICE_INSTALL;
      else process.env.ADE_DISABLE_RUNTIME_SERVICE_INSTALL = originalEnv.ADE_DISABLE_RUNTIME_SERVICE_INSTALL;
      if (originalEnv.ADE_DISABLE_TOOLS_FETCH === undefined) delete process.env.ADE_DISABLE_TOOLS_FETCH;
      else process.env.ADE_DISABLE_TOOLS_FETCH = originalEnv.ADE_DISABLE_TOOLS_FETCH;
      if (originalEnv.ADE_DEV_TEST_MACHINE === undefined) delete process.env.ADE_DEV_TEST_MACHINE;
      else process.env.ADE_DEV_TEST_MACHINE = originalEnv.ADE_DEV_TEST_MACHINE;
      ownerProcess.kill("SIGKILL");
      fs.rmSync(adeHome, { recursive: true, force: true });
    }
  }, 30_000);

  /**
   * `ade serve` publishes its RPC socket BEFORE the mobile sync host is up.
   *
   * The brain used to bind `ade.sock` only after `runSyncHostStartupLoop`
   * returned, which coupled desktop reachability to phone-sync hosting: a busy
   * sync port band, a stale lease from a just-killed predecessor, a slow
   * project scope — anything that loop retried kept the socket unpublished,
   * and the desktop's service handover budget expired against a brain that was
   * alive and healthy ("the background service couldn't be set up — click
   * Repair", then "ADE couldn't open this project").
   *
   * This drives a real `ade serve` child with the machine-wide sync-host lease
   * held by a live same-channel pid, so the startup loop can never finish, and
   * proves the socket is nonetheless bound, listening, and answering RPC.
   * Verified to fail against the pre-reorder `cli.ts` (socket never appears).
   *
   * A child process rather than an in-process `runCli`: a fully started brain
   * owns background services (ingress pollers, sync status refreshers) whose
   * teardown races surface as unhandled rejections in the runner, and killing
   * a child is the only way to end a brain the way the OS does.
   */
  // DARWIN-GATE: booting a real brain needs the cr-sqlite extension, which ships
  // only for macOS, so this can run nowhere else.
  crdtHostIt(
    "binds and serves the RPC socket while the mobile sync host is still retrying",
    async () => {
      const packageRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
      const cliPath = path.join(packageRoot, "src", "cli.ts");
      const adeHome = fs.mkdtempSync(path.join(os.tmpdir(), "ade-serve-order-"));
      const projectRoot = path.join(adeHome, "project");
      const lockPath = path.join(adeHome, "sync-host-lock.json");
      // Deliberately NOT `<adeHome>/sock/ade.sock`: that is the machine layout
      // socket, which would make this brain the "primary" one and start the
      // freshness-monitor / service-reinstall paths this test has no business
      // in.
      const socketPath = path.join(adeHome, "sock", "ade-order.sock");
      fs.mkdirSync(projectRoot, { recursive: true });

      // A live pid the sync-host singleton must treat as a real owner.
      const squatter = spawn(process.execPath, ["-e", "setInterval(() => {}, 1000);"], {
        stdio: "ignore",
      });
      squatter.on("error", () => {});
      if (!squatter.pid) throw new Error("Failed to start the fake sync-host owner process.");
      writeSameChannelSyncHostLock({ lockPath, pid: squatter.pid, port: 8802, adeHome });

      let brain: ChildProcess | null = null;
      let brainExit: { code: number | null; signal: NodeJS.Signals | null } | null = null;
      let stderr = "";
      try {
        brain = spawn(process.execPath, [cliPath, "serve", "--socket", socketPath], {
          cwd: packageRoot,
          env: {
            ...process.env,
            ADE_HOME: adeHome,
            ADE_PROJECT_ROOT: projectRoot,
            ADE_PACKAGE_CHANNEL: "",
            ADE_SYNC_HOST_LOCK_PATH: lockPath,
            ADE_SYNC_HOST_SINGLETON_TEST_MODE: "1",
            ADE_DISABLE_RUNTIME_SERVICE_INSTALL: "1",
            ADE_DISABLE_TOOLS_FETCH: "1",
            // Its own machine on this computer: a scratch home may host sync,
            // and an installed ADE brain running here does not switch sync off.
            ADE_DEV_TEST_MACHINE: "1",
            ADE_TAILSCALE_SERVE: "0",
            NODE_OPTIONS: withTsxNodeOptions(process.env.NODE_OPTIONS),
          },
          stdio: ["ignore", "ignore", "pipe"],
        });
        brain.stderr?.setEncoding("utf8");
        brain.stderr?.on("data", (chunk: string) => { stderr += chunk; });
        brain.on("exit", (code, signal) => { brainExit = { code, signal }; });

        let client: JsonRpcClient | null = null;
        // 60s + 45s worst case leaves headroom inside the 150s test timeout, so
        // a stuck brain fails with the diagnostic below and still runs `finally`
        // (which kills the squatter) instead of being cut off by the runner.
        const deadline = Date.now() + 60_000;
        for (;;) {
          if (brainExit) {
            throw new Error(
              `ADE brain exited (${JSON.stringify(brainExit)}) instead of serving:\n${stderr}`,
            );
          }
          if (fs.existsSync(socketPath)) {
            try {
              client = await JsonRpcClient.connect(socketPath);
              break;
            } catch {
              // Not listening yet.
            }
          }
          if (Date.now() >= deadline) {
            throw new Error(`Timed out waiting for ${socketPath} to accept connections:\n${stderr}`);
          }
          await new Promise((resolve) => setTimeout(resolve, 150));
        }

        try {
          // Bound is not enough: it has to be serving desktop RPC.
          await client.request("ade/initialize", {
            protocolVersion: "2025-06-18",
            clientName: "serve-socket-ordering-test",
            identity: { role: "external", callerId: "serve-socket-ordering-test" },
          });
          await expect(client.request("ping")).resolves.toMatchObject({ pong: true });
        } finally {
          client.close();
        }

        // ...and the sync host is provably still down: the squatter keeps the
        // machine-wide lease, so the startup loop is still retrying. This is
        // the assertion the old ordering could not satisfy — the socket did
        // not exist until that loop returned.
        expect(readSyncHostLockOwnerPid(lockPath)).toBe(squatter.pid);

        // The loop is genuinely running and losing, not silently skipped. Not
        // asserted at the moment of connect on purpose: the socket can be (and
        // routinely is) reachable before the first attempt has even failed
        // once, which is the whole point of the reorder.
        const logDeadline = Date.now() + 45_000;
        while (!stderr.includes("sync.host_start_failed")) {
          if (Date.now() >= logDeadline) {
            throw new Error(`ADE brain never reported a sync host failure:\n${stderr}`);
          }
          await new Promise((resolve) => setTimeout(resolve, 150));
        }
        // A sync host that never starts must not take the brain down with it,
        // and must not hand the lease over either.
        expect(brainExit).toBeNull();
        expect(readSyncHostLockOwnerPid(lockPath)).toBe(squatter.pid);
      } finally {
        // SIGKILL, not SIGTERM: a graceful brain shutdown spends seconds
        // tearing down scopes, and the next test in this file spawns its own
        // brain — leaving this one competing for CPU is how neighbouring
        // startup waits start timing out.
        const exited = brain ? new Promise<void>((resolve) => {
          if (brain?.exitCode != null || brain?.signalCode != null) resolve();
          else brain?.once("exit", () => resolve());
        }) : null;
        killChildQuietly(brain, "SIGKILL");
        if (exited) await exited;
        killChildQuietly(squatter, "SIGKILL");
        fs.rmSync(adeHome, { recursive: true, force: true });
      }
    },
    150_000,
  );

  const posixIt = process.platform === "win32" ? it.skip : it;
  posixIt(
    "creates the headless RPC unix socket with 0600 perms and parent dir 0700",
    async () => {
      const root = fs.mkdtempSync(path.join(os.tmpdir(), "ade-cli-headless-sock-"));
      const socketPath = path.join(root, "sock", "ade.sock");
      const stop = await startHeadlessRpcSocketServer({
        socketPath,
        createHandler: () => (async () => ({})) as never,
      });
      try {
        expect(stop).not.toBeNull();
        const dirMode = fs.statSync(path.dirname(socketPath)).mode & 0o777;
        const sockMode = fs.statSync(socketPath).mode & 0o777;
        expect(dirMode).toBe(0o700);
        expect(sockMode).toBe(0o600);
      } finally {
        stop?.();
        fs.rmSync(root, { recursive: true, force: true });
      }
    },
  );

  it("declares intended-user-only access when listening on a Windows named pipe", () => {
    expect(localIpcListenOptions("\\\\.\\pipe\\ade-headless-security-test")).toEqual({
      path: "\\\\.\\pipe\\ade-headless-security-test",
      readableAll: false,
      writableAll: false,
    });
    expect(localIpcListenOptions("/tmp/ade.sock")).toBe("/tmp/ade.sock");
  });

  it("preserves piped batch JSON through the CLI reader and, on Windows, PowerShell and daex.cmd", () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), "daex-steps-"));
    try {
      const cli = fileURLToPath(new URL("./cli.ts", import.meta.url));
      const wrapper = fileURLToPath(new URL("../../desktop/scripts/ade-cli-windows-wrapper.cmd", import.meta.url));
      const shim = path.join(root, "daex.cmd");
      const entry = path.join(root, "steps.mjs");
      fs.copyFileSync(wrapper, shim);
      // Run the production stdin reader without connecting to a live daemon.
      fs.writeFileSync(entry, `
        import { readCuaSteps } from ${JSON.stringify(pathToFileURL(cli).href)};
        process.stdout.write(JSON.stringify(readCuaSteps(process.argv.slice(2))));
      `);
      const steps = [{ action: "type", text: 'a "quoted" value & more' }, { action: "key", key: "Enter" }];
      const options = {
        cwd: path.dirname(path.dirname(cli)), encoding: "utf8" as const, timeout: 45_000,
        env: { ...process.env, ADE_HOME: root, DAEX_HOME: root, ADE_CLI_JS: entry, ADE_CLI_NODE: process.execPath,
          DAEX_TEST_CMD: shim, DAEX_TEST_STEPS: JSON.stringify(steps), NODE_OPTIONS: withTsxNodeOptions(process.env.NODE_OPTIONS) },
      };
      // Exercise the shipped shim on Windows. Elsewhere feed the same reader
      // a PowerShell-style UTF-8 preamble and CRLF through a real stdin pipe.
      const run = process.platform === "win32"
        ? spawnSync(resolveTrustedWindowsTool("powershell"), [
          "-NoProfile", "-NonInteractive", "-Command",
          "$env:DAEX_TEST_STEPS | & $env:DAEX_TEST_CMD browser batch --steps -\nexit $LASTEXITCODE",
        ], options)
        : spawnSync(process.execPath, [entry, "browser", "batch", "--steps", "-"], {
          ...options, input: `\uFEFF${JSON.stringify(steps)}\r\n`,
        });
      expect(run.status, run.error?.message ?? run.stderr).toBe(0);
      expect(JSON.parse(run.stdout)).toEqual(steps);
    } finally {
      fs.rmSync(root, { recursive: true, force: true });
    }
  }, 60_000);

  (process.platform === "win32" ? it : it.skip)("hosts headless RPC on a Windows named pipe", async () => {
    const socketPath = `\\\\.\\pipe\\ade-headless-${process.pid}-${Date.now()}`;
    const stop = await startHeadlessRpcSocketServer({
      socketPath,
      createHandler: () => (async () => ({})) as never,
    });
    try {
      expect(stop).not.toBeNull();
      const client = await JsonRpcClient.connect(socketPath);
      try {
        await expect(client.request("ping")).resolves.toEqual({});
      } finally {
        client.close();
      }
    } finally {
      stop?.();
    }
  });

  it("requires the per-boot bearer token on the headless TCP RPC listener", async () => {
    const { url, stop } = await startHeadlessRpcTcpServer({
      createHandler: () => (async () => ({ pong: true })) as never,
    });
    try {
      const parsed = new URL(url);
      const token = parsed.searchParams.get("token");
      expect(token).toMatch(/^[A-Za-z0-9_-]{43}$/);

      // (a) no token → policy denied, handler never reached.
      const tokenless = await JsonRpcClient.connect(
        `tcp://${parsed.hostname}:${parsed.port}`,
      );
      try {
        await expect(tokenless.request("ping")).rejects.toThrow(
          /authentication failed/i,
        );
      } finally {
        tokenless.close();
      }

      // (b) wrong token of the right shape → still denied.
      const wrongUrl = new URL(url);
      wrongUrl.searchParams.set("token", generateRpcAuthToken());
      const wrongToken = await JsonRpcClient.connect(wrongUrl.href);
      try {
        await expect(wrongToken.request("ping")).rejects.toThrow(
          /authentication failed/i,
        );
      } finally {
        wrongToken.close();
      }

      // (c) the URL as emitted (token included) → request succeeds.
      const authed = await JsonRpcClient.connect(url);
      try {
        await expect(authed.request("ping")).resolves.toEqual({ pong: true });
      } finally {
        authed.close();
      }
    } finally {
      stop();
    }
  });

  it("classifies only ADE temp runtime sockets as ephemeral", () => {
    const tempSocket = path.join(os.tmpdir(), "ade-stdio-rpc-test", "sock", "ade.sock");

    expect(isEphemeralRuntimeSocketPath(tempSocket)).toBe(true);
    expect(isEphemeralRuntimeSocketPath(path.join(os.tmpdir(), "other-app", "ade.sock"))).toBe(false);
    expect(isEphemeralRuntimeSocketPath(path.join(os.homedir(), ".ade", "sock", "ade.sock"))).toBe(false);
    expect(isEphemeralRuntimeSocketPath("tcp://127.0.0.1:8765")).toBe(false);
  });

  // Only a Windows runner can exercise this: `resolveMachineAdeLayout` yields a
  // named pipe there and a filesystem socket everywhere else, so off win32
  // there is no pipe endpoint to classify. Gated by the "Test Windows CLI
  // contracts" step, which already runs this file natively.
  (process.platform === "win32" ? it : it.skip)(
    "classifies a scratch-home named pipe as ephemeral",
    () => {
      const scratchHome = fs.mkdtempSync(path.join(os.tmpdir(), "ade-stdio-rpc-"));
      try {
        withEnv({ ADE_HOME: scratchHome }, () => {
          const scratchPipe = resolveMachineAdeLayout().socketPath;
          expect(isAdeRuntimeNamedPipePath(scratchPipe)).toBe(true);
          expect(isEphemeralRuntimeSocketPath(scratchPipe)).toBe(true);
          // Win32 treats `/` and `\` interchangeably in a pipe path and matches
          // pipe names case-insensitively, so every spelling of this endpoint
          // has to classify the same way.
          expect(
            isEphemeralRuntimeSocketPath(scratchPipe.replace(/\\/g, "/").toUpperCase()),
          ).toBe(true);
          // A pipe that is not this home's own endpoint stays non-ephemeral,
          // so the scratch-home check cannot leak onto a real machine brain.
          expect(
            isEphemeralRuntimeSocketPath("\\\\.\\pipe\\ade-runtime-stable-0123456789abcdef"),
          ).toBe(false);
        });
        withEnv({ ADE_HOME: path.join(os.homedir(), ".ade") }, () => {
          expect(
            isEphemeralRuntimeSocketPath(resolveMachineAdeLayout().socketPath),
          ).toBe(false);
        });
      } finally {
        fs.rmSync(scratchHome, { recursive: true, force: true });
      }
    },
  );

  it("blocks manual service-socket runtime spawn when service mutation is disabled", () => {
    expect(shouldBlockManualMachineRuntimeSpawn("/Users/example/.ade-beta/sock/ade.sock", {
      ADE_DISABLE_RUNTIME_SERVICE_INSTALL: "1",
    })).toBe(true);
    expect(shouldBlockManualMachineRuntimeSpawn("/Users/example/.ade-beta/sock/ade.sock", {})).toBe(false);
    expect(shouldBlockManualMachineRuntimeSpawn("tcp://127.0.0.1:9999", {
      ADE_DISABLE_RUNTIME_SERVICE_INSTALL: "1",
    })).toBe(false);
    expect(shouldBlockManualMachineRuntimeSpawn("\\\\.\\pipe\\ade-runtime-stable-test", {
      ADE_DISABLE_RUNTIME_SERVICE_INSTALL: "1",
    })).toBe(true);
    expect(shouldBlockManualMachineRuntimeSpawn(path.join(os.tmpdir(), "ade-stdio-rpc-test", "ade.sock"), {
      ADE_DISABLE_RUNTIME_SERVICE_INSTALL: "1",
    })).toBe(false);
  });

  it("never calls this machine's own brain a blocking runtime", async () => {
    // `detectSyncHostSingletonConflict` reports every owner that is not THIS
    // process, and `ade brain status` is a short-lived process that never holds
    // the lease. Without the pid exclusion every healthy machine would claim it
    // was blocked by the very brain serving it.
    const ownLock = {
      reason: "lock" as const,
      owner: {
        id: "own",
        pid: 4242,
        port: 8787,
        appName: "ADE",
        packageChannel: null,
        adeHome: null,
        serviceName: "com.ade.runtime",
        socketPath: null,
        projectRoot: null,
        commandLine: "/Applications/ADE.app/Contents/MacOS/ADE",
        processStartedAt: "2026-01-01T00:00:00.000Z",
        quitCommand: "/bin/kill 4242",
        createdAt: "2026-01-01T00:00:00.000Z",
        updatedAt: "2026-01-01T00:00:00.000Z",
      },
    };
    const ready = await readProjectHostReadiness({
      runtime: { running: true, pid: 4242 },
      sync: { routeHealth: { listener: { listenerBound: true } } },
      scanListeners: false,
      detectConflict: () => ownLock,
    });
    expect(ready.state).toBe("ready");
    expect(ready.conflict).toBeNull();
  });

  it("names the blocking runtime in --text when another ADE owns the sync host", async () => {
    const snapshot = await readProjectHostReadiness({
      runtime: { running: true, pid: 4242 },
      sync: { routeHealth: { listener: { listenerBound: false } } },
      scanListeners: false,
      detectConflict: () => ({
        reason: "lock" as const,
        owner: {
          id: "rival",
          pid: 9001,
          port: 8787,
          appName: "ADE",
          packageChannel: null,
          adeHome: null,
          serviceName: null,
          socketPath: "/tmp/rival.sock",
          projectRoot: "/Users/example/.ade/worktrees/some-lane",
          commandLine: "node /Users/example/.ade/worktrees/some-lane/apps/ade-cli/dist/cli.cjs serve",
          processStartedAt: "2026-01-01T00:00:00.000Z",
          quitCommand: "/bin/kill 9001",
          createdAt: "2026-01-01T00:00:00.000Z",
          updatedAt: "2026-01-01T00:00:00.000Z",
        },
      }),
    });
    expect(snapshot.state).toBe("conflict");
    expect(snapshot.conflict?.ownerLabel).toBe("Development runtime");

    const text = formatBrainStatus({
      ok: true,
      runtime: { running: true, pid: 4242 },
      projectHost: snapshot,
    });
    expect(text).toContain("project host");
    expect(text).toContain("Another DAEX is blocking this machine");
    expect(text).toContain("Development runtime");
    expect(text).toContain("some-lane lane");
    // The multi-line technical detail gets its own block instead of being
    // truncated into one key/value cell.
    expect(text).toContain("Project host");
    expect(text).toContain("pid: 9001");
    expect(text).toContain("socket: /tmp/rival.sock");
  });

  it("skips the brain-starting probe inside supervisor and handover probe children", () => {
    // Those children run `ade runtime status` with the install lock set. On
    // Windows the probe would ask the service manager, which spawns another
    // `ade runtime status` — an unbounded recursive fan-out that leaks
    // descendants past the spawn timeout.
    expect(shouldProbeBrainStartupState({
      socketOverride: null,
      socketPath: "/Users/example/.ade/sock/ade.sock",
      machineSocketPath: "/Users/example/.ade/sock/ade.sock",
      env: { ADE_DISABLE_RUNTIME_SERVICE_INSTALL: "1" },
    })).toBe(false);
    expect(shouldProbeBrainStartupState({
      socketOverride: null,
      socketPath: "/Users/example/.ade/sock/ade.sock",
      machineSocketPath: "/Users/example/.ade/sock/ade.sock",
      env: {},
    })).toBe(true);
  });

  it("skips the brain-starting probe when --socket points at another runtime", () => {
    expect(shouldProbeBrainStartupState({
      socketOverride: "/tmp/other.sock",
      socketPath: "/tmp/other.sock",
      machineSocketPath: "/Users/example/.ade/sock/ade.sock",
      env: {},
    })).toBe(false);
    // An override that resolves back to this machine's own brain is still the
    // machine brain, so it keeps the starting verdict.
    expect(shouldProbeBrainStartupState({
      socketOverride: "/Users/example/.ade/sock/ade.sock",
      socketPath: "/Users/example/.ade/sock/ade.sock",
      machineSocketPath: "/Users/example/.ade/sock/ade.sock",
      env: {},
    })).toBe(true);
  });

  it("allows explicit runtime socket overrides across build hashes", () => {
    const currentVersion = process.env.ADE_CLI_VERSION?.trim() || "0.0.0";
    const runtimeInfo = {
      version: currentVersion,
      buildHash: "other-build",
      defaultRole: "agent",
      packageChannel: null,
      projectRoot: null,
      pid: 123,
      uptimeMs: null,
    };

    expect(
      machineRuntimeMismatchReason(runtimeInfo, "expected-build", "agent"),
    ).toMatch(/^build hash changed \((version, )?role ok\)$/);
    expect(
      machineRuntimeMismatchReason(runtimeInfo, "expected-build", "agent", {
        enforceBuildCompatibility: false,
      }),
    ).toBeNull();
  });

  it("reads SSH pairing requests only from stdin and allows socketless machine recovery", () => {
    const request = JSON.stringify({
      version: 1,
      device: {
        id: "ios-device-1",
        name: "Arul's iPhone",
        platform: "iOS",
        type: "phone",
        dpopPublicKey: "public-key",
      },
    });
    const bytes = Buffer.from(request);
    let offset = 0;
    const readSpy = vi.spyOn(fs, "readSync").mockImplementation((
      _fd: number,
      buffer: NodeJS.ArrayBufferView,
      ...args: unknown[]
    ) => {
      const bufferOffset = typeof args[0] === "number" ? args[0] : 0;
      const length = typeof args[1] === "number" ? args[1] : buffer.byteLength;
      const count = Math.min(length, bytes.length - offset);
      if (count <= 0) return 0;
      const destination = Buffer.from(
        buffer.buffer as ArrayBuffer,
        buffer.byteOffset,
        buffer.byteLength,
      );
      bytes.copy(destination, bufferOffset, offset, offset + count);
      offset += count;
      return count;
    });
    try {
      const plan = expectExecutePlan(buildCliPlan([
        "sync",
        "pair-device",
        "--json-stdin",
      ]));
      expect(plan).toMatchObject({
        label: "sync pair-device",
        machineOnly: true,
        machineAutoStart: true,
        steps: [{
          key: "result",
          method: "sync.authorizeSshPairing",
          params: JSON.parse(request),
        }],
      });
    } finally {
      readSpy.mockRestore();
    }

    expect(() => buildCliPlan([
      "sync",
      "pair-device",
      "--device-secret",
      "must-not-be-an-argument",
    ])).toThrow(/requires --json-stdin/);

    const unexpectedArgReadSpy = vi.spyOn(fs, "readSync");
    try {
      expect(() => buildCliPlan([
        "sync",
        "pair-device",
        "--json-stdin",
        "--device-secret",
        "must-not-be-an-argument",
      ])).toThrow(/accepts only --json-stdin/);
      expect(unexpectedArgReadSpy).not.toHaveBeenCalled();
    } finally {
      unexpectedArgReadSpy.mockRestore();
    }
  });

  posixIt("keeps a mixed-version kickoff failure actionable after creating the chat", async () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), "ade-cli-new-chat-kickoff-"));
    const socketPath = path.join(root, "ade.sock");
    const actions: string[] = [];
    const stop = await startHeadlessRpcSocketServer({
      socketPath,
      createHandler: () => (async (request: any) => {
        if (request.method === "ade/initialize") return {};
        if (request.method === "projects.add") return { ok: true };
        if (request.method === "ade/actions/call") {
          const action = request.params?.arguments?.action;
          actions.push(action);
          if (action === "createSession") {
            return {
              domain: "chat",
              action,
              result: { sessionId: "chat-new" },
            };
          }
          if (action === "messageSession") {
            throw new Error("Unsupported chat method: run_ade_action:chat.messageSession");
          }
        }
        throw new Error(`Unexpected method: ${request.method}`);
      }) as any,
    });

    try {
      await runCli([
        "--socket",
        socketPath,
        "new",
        "chat",
        "--mode",
        "chat",
        "--lane",
        "lane-1",
        "--provider",
        "codex",
        "--model",
        "openai/gpt-5.6-sol",
        "--prompt",
        "Fix login",
      ]);
      throw new Error("Expected the mixed-version kickoff to fail.");
    } catch (error) {
      expect(error).toMatchObject({
        message: "DAEX created chat chat-new, but the connected brain could not start its first turn.",
        details: {
          cause: expect.stringContaining("chat.messageSession"),
          sessionId: "chat-new",
          nextAction: expect.stringContaining("Update and restart DAEX"),
        },
      });
      expect((error as { details?: { nextAction?: string } }).details?.nextAction)
        .toContain("daex chat message chat-new --kind auto");
      expect(actions).toEqual(["createSession", "messageSession"]);
    } finally {
      stop?.();
      fs.rmSync(root, { recursive: true, force: true });
    }
  });

  it("rejects spawn lineage when --arg turns the launch into a plain shell", () => {
    // The spawn-lineage rule is read off the flag provider, so the merged
    // provider has to be re-checked or a shell terminal ships a spawn type.
    expect(() =>
      buildCliPlan([
        "new",
        "chat",
        "--mode",
        "cli",
        "--lane",
        "lane-1",
        "--provider",
        "codex",
        "--parent",
        "parent-session-1",
        "--type",
        "subagent",
        "--arg",
        "provider=shell",
        "--print-config",
      ]),
    ).toThrow(/plain shell terminals do not record spawn lineage/);
  });

  it("rejects a smuggled shell provider for shell start-cli spawn lineage", () => {
    expect(() =>
      buildCliPlan([
        "shell",
        "start-cli",
        "codex",
        "--lane",
        "lane-1",
        "--parent",
        "parent-chat-1",
        "--type",
        "subagent",
        "--arg",
        "provider=shell",
      ]),
    ).toThrow(/plain shell terminals do not record spawn lineage/);
  });

  // The permission mode is checked against the *merged* profile, so a mode the
  // flag provider supports cannot ride into a profile that does not.
  it("rejects a permission mode the smuggled shell provider cannot run", () => {
    expect(() =>
      buildCliPlan([
        "new",
        "chat",
        "--mode",
        "cli",
        "--lane",
        "lane-1",
        "--provider",
        "codex",
        "--permissions",
        "config-toml",
        "--arg",
        "provider=shell",
        "--print-config",
      ]),
    ).toThrow(/permissionMode config-toml is not supported for shell sessions/);
  });

  // The mirror of the shell spawn-lineage rule: naming `shell` on the flag
  // makes the lineage reader drop the ambient parent, so turning the launch
  // back into an agent session with `--arg` would orphan it silently.
  it("rejects a shell-flagged launch that --arg turns back into an agent spawn", () => {
    process.env.ADE_CHAT_SESSION_ID = "parent-session-1";
    expect(() =>
      buildCliPlan([
        "new",
        "chat",
        "--mode",
        "cli",
        "--lane",
        "lane-1",
        "--provider",
        "shell",
        "--arg",
        "provider=codex",
        "--print-config",
      ]),
    ).toThrow(/Name the agent provider with --provider codex/);
  });

  posixIt("prefers provider-neutral recovery and falls back for an older Codex brain", async () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), "ade-cli-chat-recover-sock-"));
    const socketPath = path.join(root, "ade.sock");
    const actions: Array<{ action: string; args: unknown }> = [];
    const stop = await startHeadlessRpcSocketServer({
      socketPath,
      createHandler: () => (async (request: any) => {
        if (request.method === "ade/initialize") return {};
        if (request.method === "ade/actions/call") {
          const action = request.params?.arguments?.action;
          const args = request.params?.arguments?.args;
          actions.push({ action, args });
          if (action === "recoverTurn") {
            throw new Error("Unknown chat action: recoverTurn");
          }
          if (action === "recoverCodexTurn") {
            return {
              domain: "chat",
              action,
              result: {
                turnId: "turn-1",
                action: "interrupt_retry_same_thread",
                status: "retrying",
              },
            };
          }
        }
        throw new Error(`Unexpected method: ${request.method}`);
      }) as any,
    });

    try {
      const result = await runCli([
        "--socket",
        socketPath,
        "chat",
        "recover",
        "chat-1",
        "--turn",
        "turn-1",
        "--action",
        "retry",
        "--json",
      ]);

      expect(result.exitCode).toBe(0);
      expect(JSON.parse(result.output)).toMatchObject({
        turnId: "turn-1",
        action: "retry_same_runtime",
        status: "retrying",
      });
      expect(actions).toEqual([
        {
          action: "recoverTurn",
          args: {
            sessionId: "chat-1",
            turnId: "turn-1",
            action: "retry_same_runtime",
          },
        },
        {
          action: "recoverCodexTurn",
          args: {
            sessionId: "chat-1",
            turnId: "turn-1",
            action: "interrupt_retry_same_thread",
          },
        },
      ]);
    } finally {
      stop?.();
      fs.rmSync(root, { recursive: true, force: true });
    }
  });

  posixIt("carries the resolved projectId on desktop-socket action calls", async () => {
    // Regression: when the machine-runtime handshake fails (build-hash skew,
    // a role the daemon will not serve) the CLI falls back to the desktop
    // socket — which on a modern brain is the SAME multi-project runtime.
    // A bare pass-through there made every `ade/actions/call` fail with
    // "requires params.projectId", which is what an ADE-launched agent hit
    // when it ran `ade --socket browser status`.
    const root = fs.mkdtempSync(path.join(os.tmpdir(), "ade-cli-desktop-socket-project-"));
    const projectRoot = path.join(root, "project");
    fs.mkdirSync(projectRoot, { recursive: true });
    const runtimeSocketPath = path.join(root, "runtime.sock");
    const desktopSocketPath = path.join(root, "desktop.sock");
    const seen: Array<{ method: string; params: any }> = [];
    // A runtime that answers but will not serve this caller's role: the CLI
    // rejects it WITHOUT trying to spawn a replacement (spawning is gated on
    // `--socket` not being required), which is the fallback shape we want.
    const stopRuntime = await startHeadlessRpcSocketServer({
      socketPath: runtimeSocketPath,
      createHandler: () => (async (request: any) => {
        if (request.method === "ade/initialize") {
          return {
            runtimeInfo: {
              version: process.env.ADE_CLI_VERSION?.trim() || "0.0.0",
              defaultRole: "evaluator",
              projectRoot: null,
              pid: process.pid,
            },
          };
        }
        throw new Error(`Unexpected runtime method: ${request.method}`);
      }) as any,
    });
    const stopDesktop = await startHeadlessRpcSocketServer({
      socketPath: desktopSocketPath,
      createHandler: () => (async (request: any) => {
        seen.push({ method: request.method, params: request.params });
        if (request.method === "ade/initialize") return {};
        if (request.method === "projects.add") {
          return { projectId: "project-42", rootPath: request.params?.rootPath };
        }
        if (request.method === "ade/actions/call") {
          const projectId = request.params?.projectId;
          if (typeof projectId !== "string" || !projectId.trim()) {
            throw new Error("Method ade/actions/call requires params.projectId.");
          }
          return {
            domain: "built_in_browser",
            action: "getStatus",
            result: { visible: true, tabs: [] },
          };
        }
        throw new Error(`Unexpected method: ${request.method}`);
      }) as any,
    });

    try {
      // A bare `--socket` is exactly what the failing agent used: it demands a
      // socket without naming one, so the override is empty and the
      // machine-runtime branch is the one that gets tried first.
      const result = await withEnvAsync(
        {
          ADE_RUNTIME_SOCKET_PATH: runtimeSocketPath,
          ADE_RPC_SOCKET_PATH: desktopSocketPath,
          ADE_RPC_URL: undefined,
          ADE_PROJECT_ROOT: projectRoot,
          ADE_WORKSPACE_ROOT: projectRoot,
          ADE_DEFAULT_ROLE: "agent",
        },
        () => runCli(["--socket", "browser", "status", "--json"]),
      );

      expect(result.exitCode).toBe(0);
      expect(JSON.parse(result.output)).toMatchObject({ visible: true, tabs: [] });
      const actionCalls = seen.filter((entry) => entry.method === "ade/actions/call");
      expect(actionCalls).toHaveLength(1);
      expect(actionCalls[0]?.params?.projectId).toBe("project-42");
      expect(seen.some((entry) => entry.method === "projects.add")).toBe(true);
      // Machine-scoped methods must stay unscoped, exactly as on runtime-socket.
      const initialize = seen.find((entry) => entry.method === "ade/initialize");
      expect(initialize?.params?.projectId).toBeUndefined();
    } finally {
      stopDesktop?.();
      stopRuntime?.();
      try {
        fs.rmSync(root, { recursive: true, force: true });
      } catch {
        // Unix sockets can outlive the server handle on macOS; the temp dir is
        // disposable either way.
      }
    }
  });

  posixIt("stays a bare pass-through on a desktop socket with no project registry", async () => {
    // A genuinely legacy single-project desktop socket has no `projects.add`.
    // Failing to register must not fail the command.
    const root = fs.mkdtempSync(path.join(os.tmpdir(), "ade-cli-desktop-socket-legacy-"));
    const projectRoot = path.join(root, "project");
    fs.mkdirSync(projectRoot, { recursive: true });
    const runtimeSocketPath = path.join(root, "runtime.sock");
    const desktopSocketPath = path.join(root, "desktop.sock");
    const seen: Array<{ method: string; params: any }> = [];
    // A runtime that answers but will not serve this caller's role: the CLI
    // rejects it WITHOUT trying to spawn a replacement (spawning is gated on
    // `--socket` not being required), which is the fallback shape we want.
    const stopRuntime = await startHeadlessRpcSocketServer({
      socketPath: runtimeSocketPath,
      createHandler: () => (async (request: any) => {
        if (request.method === "ade/initialize") {
          return {
            runtimeInfo: {
              version: process.env.ADE_CLI_VERSION?.trim() || "0.0.0",
              defaultRole: "evaluator",
              projectRoot: null,
              pid: process.pid,
            },
          };
        }
        throw new Error(`Unexpected runtime method: ${request.method}`);
      }) as any,
    });
    const stopDesktop = await startHeadlessRpcSocketServer({
      socketPath: desktopSocketPath,
      createHandler: () => (async (request: any) => {
        seen.push({ method: request.method, params: request.params });
        if (request.method === "ade/initialize") return {};
        if (request.method === "projects.add") {
          throw new Error("Method not found: projects.add");
        }
        if (request.method === "ade/actions/call") {
          return {
            domain: "built_in_browser",
            action: "getStatus",
            result: { visible: false, tabs: [] },
          };
        }
        throw new Error(`Unexpected method: ${request.method}`);
      }) as any,
    });

    try {
      const result = await withEnvAsync(
        {
          ADE_RUNTIME_SOCKET_PATH: runtimeSocketPath,
          ADE_RPC_SOCKET_PATH: desktopSocketPath,
          ADE_RPC_URL: undefined,
          ADE_PROJECT_ROOT: projectRoot,
          ADE_WORKSPACE_ROOT: projectRoot,
          ADE_DEFAULT_ROLE: "agent",
        },
        () => runCli(["--socket", "browser", "status", "--json"]),
      );

      expect(result.exitCode).toBe(0);
      const actionCalls = seen.filter((entry) => entry.method === "ade/actions/call");
      expect(actionCalls).toHaveLength(1);
      expect(actionCalls[0]?.params?.projectId).toBeUndefined();
    } finally {
      stopDesktop?.();
      stopRuntime?.();
      try {
        fs.rmSync(root, { recursive: true, force: true });
      } catch {
        // Unix sockets can outlive the server handle on macOS; the temp dir is
        // disposable either way.
      }
    }
  });

  posixIt("writes the captured screenshot to --out and reports where it landed", async () => {
    // Regression: `browser screenshot --out shot.png` exited 0 and wrote
    // nothing, because the CLI dropped the flag and never copied the daemon's
    // dataUrl to the caller's machine.
    const root = fs.mkdtempSync(path.join(os.tmpdir(), "ade-cli-browser-shot-"));
    const projectRoot = path.join(root, "project");
    fs.mkdirSync(projectRoot, { recursive: true });
    const runtimeSocketPath = path.join(root, "runtime.sock");
    const desktopSocketPath = path.join(root, "desktop.sock");
    const outPath = path.join(root, "shot.png");
    const image = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 1, 2, 3, 4]);
    const stopRuntime = await startHeadlessRpcSocketServer({
      socketPath: runtimeSocketPath,
      createHandler: () => (async (request: any) => {
        if (request.method === "ade/initialize") {
          return {
            runtimeInfo: {
              version: process.env.ADE_CLI_VERSION?.trim() || "0.0.0",
              defaultRole: "evaluator",
              projectRoot: null,
              pid: process.pid,
            },
          };
        }
        throw new Error(`Unexpected runtime method: ${request.method}`);
      }) as any,
    });
    const stopDesktop = await startHeadlessRpcSocketServer({
      socketPath: desktopSocketPath,
      createHandler: () => (async (request: any) => {
        if (request.method === "ade/initialize") return {};
        if (request.method === "projects.add") {
          return { projectId: "project-42", rootPath: request.params?.rootPath };
        }
        if (request.method === "ade/actions/call") {
          return {
            domain: "built_in_browser",
            action: "captureScreenshot",
            result: {
              dataUrl: `data:image/png;base64,${image.toString("base64")}`,
              width: 2,
              height: 3,
            },
          };
        }
        throw new Error(`Unexpected method: ${request.method}`);
      }) as any,
    });

    try {
      const result = await withEnvAsync(
        {
          ADE_RUNTIME_SOCKET_PATH: runtimeSocketPath,
          ADE_RPC_SOCKET_PATH: desktopSocketPath,
          ADE_RPC_URL: undefined,
          ADE_PROJECT_ROOT: projectRoot,
          ADE_WORKSPACE_ROOT: projectRoot,
          ADE_DEFAULT_ROLE: "agent",
        },
        () => runCli(["--socket", "browser", "screenshot", "--tab", "t1", "--out", outPath, "--text"]),
      );

      expect(result.exitCode).toBe(0);
      expect(result.output).toContain(outPath);
      expect(fs.readFileSync(outPath)).toEqual(image);

      // Text mode without --out saves a private temp file instead of writing to
      // the caller's cwd.
      const textResult = await withEnvAsync(
        {
          ADE_RUNTIME_SOCKET_PATH: runtimeSocketPath,
          ADE_RPC_SOCKET_PATH: desktopSocketPath,
          ADE_RPC_URL: undefined,
          ADE_PROJECT_ROOT: projectRoot,
          ADE_WORKSPACE_ROOT: projectRoot,
          ADE_DEFAULT_ROLE: "agent",
        },
        () => runCli(["--socket", "browser", "screenshot", "--tab", "t1", "--text"]),
      );
      expect(textResult.exitCode).toBe(0);
      const savedMatch = /saved[ \t]+(.+screenshot\.png)[ \t]*$/m.exec(textResult.output);
      expect(savedMatch).toBeTruthy();
      // The test harness cleans the mkdtemp directory. Never delete a path parsed from output.
      expect(fs.readFileSync(savedMatch![1]!)).toEqual(image);
    } finally {
      stopDesktop?.();
      stopRuntime?.();
      try {
        fs.rmSync(root, { recursive: true, force: true });
      } catch {
        // Unix sockets can outlive the server handle on macOS.
      }
    }
  });

  posixIt("chat wait falls back to turn status for a completed CLI child", async () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), "ade-cli-chat-wait-child-"));
    const socketPath = path.join(root, "ade.sock");
    const actions: string[] = [];
    const stop = await startHeadlessRpcSocketServer({
      socketPath,
      createHandler: () => (async (request: any) => {
        if (request.method === "ade/initialize") return {};
        if (request.method === "projects.add") return { ok: true };
        if (request.method === "ade/actions/call") {
          const action = request.params?.arguments?.action;
          actions.push(action);
          if (action === "getSessionSummary") return { domain: "chat", action, result: null };
          if (action === "getTurnStatus") {
            return {
              domain: "chat",
              action,
              result: {
                sessionId: "cli-child-1",
                phase: "idle",
                cliSession: { status: "completed", endedAt: "2026-09-24T12:00:00.000Z" },
              },
            };
          }
        }
        throw new Error(`Unexpected method: ${request.method}`);
      }) as any,
    });

    try {
      const result = await runCli([
        "--socket", socketPath,
        "--project-root", root,
        "chat", "wait", "cli-child-1", "--for", "terminal", "--timeout-ms", "100", "--json",
      ]);
      expect(result.exitCode).toBe(0);
      expect(JSON.parse(result.output)).toMatchObject({
        ok: true,
        sessionId: "cli-child-1",
        waitFor: "terminal",
        summary: { phase: "idle", cliSession: { status: "completed" } },
      });
      // This brain has no `chat.waitFor`, so the CLI polls; a CLI child has no
      // chat summary and answers through its turn status.
      expect(actions).toContain("getTurnStatus");
    } finally {
      stop?.();
      fs.rmSync(root, { recursive: true, force: true });
    }
  });

  posixIt("executes personal chat commands over the machine socket without project registration", async () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), "ade-cli-personal-chat-sock-"));
    const socketPath = path.join(root, "ade.sock");
    const requests: Array<{ method: string; params?: unknown }> = [];
    const stop = await startHeadlessRpcSocketServer({
      socketPath,
      createHandler: () => (async (request: any) => {
        requests.push({ method: request.method, params: request.params });
        if (request.method === "ade/initialize") return {};
        if (request.method === "personalChats.call") {
          return { action: "list", result: [] };
        }
        throw new Error(`Unexpected method: ${request.method}`);
      }) as any,
    });

    try {
      const result = await runCli([
        "--socket",
        socketPath,
        "chat",
        "list",
        "--personal",
        "--text",
      ]);
      expect(result.exitCode).toBe(0);
      expect(requests.filter((request) => request.method === "ade/initialize")).toHaveLength(2);
      expect(requests.at(-1)).toEqual({
        method: "personalChats.call",
        params: { action: "list", args: {} },
      });
      expect(requests.some((request) => request.method === "projects.add")).toBe(false);
    } finally {
      stop?.();
      fs.rmSync(root, { recursive: true, force: true });
    }
  });

  posixIt("runs typed account status as CTO and passes project config root for token creation", async () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), "ade-cli-account-status-sock-"));
    const socketPath = path.join(root, "ade.sock");
    const requests: Array<{ method: string; params?: unknown }> = [];
    const stop = await startHeadlessRpcSocketServer({
      socketPath,
      createHandler: () => (async (request: any) => {
        requests.push({ method: request.method, params: request.params });
        if (request.method === "ade/initialize") {
          return {
            runtimeInfo: {
              version: process.env.ADE_CLI_VERSION?.trim() || "0.0.0",
              buildHash: null,
              defaultRole: "cto",
              packageChannel: null,
              projectRoot: null,
              pid: process.pid,
            },
          };
        }
        if (request.method === "account.call") {
          const action = request.params?.action;
          if (action === "createToken") {
            return {
              domain: "account",
              action,
              result: {
                token: "durable-token-output",
                source: "refresh_token",
                guidance: "Store it in a secret manager.",
              },
              statusHints: {},
            };
          }
          return {
            domain: "account",
            action,
            result: {
              signedIn: true,
              userId: "typed-status-user",
              email: "typed-status@example.com",
              name: "Typed Status User",
              expiresAt: "2026-07-15T10:00:00.000Z",
              source: "env-token",
            },
            statusHints: {},
          };
        }
        throw new Error(`Unexpected method: ${request.method}`);
      }) as any,
    });

    try {
      const result = await runCli([
        "--socket",
        socketPath,
        "--headless",
        "auth",
        "status",
        "--text",
      ]);
      expect(result).toEqual({
        output: "Signed in as typed-status@example.com (env-token)\n",
        exitCode: 0,
      });
      const initializeRequests = requests.filter((request) => request.method === "ade/initialize");
      expect(initializeRequests.length).toBeGreaterThan(0);
      for (const request of initializeRequests) {
        expect(request.params).toMatchObject({ identity: { role: "cto" } });
      }
      expect(requests.at(-2)).toEqual({
        method: "account.call",
        params: { action: "status", args: {} },
      });
      // The refusal read is optional: this server refuses it, and the sign-in
      // answer above is unchanged.
      expect(requests.at(-1)).toEqual({
        method: "sync.getStatus",
        params: { includeTransferReadiness: false },
      });
      expect(requests.some((request) => request.method === "projects.add")).toBe(false);

      requests.length = 0;
      const tokenResult = await runCli([
        "--project-root",
        root,
        "--socket",
        socketPath,
        "account",
        "token",
        "create",
        "--text",
      ]);
      expect(tokenResult.exitCode).toBe(0);
      expect(tokenResult.output).toContain("durable-token-output");
      expect(requests.at(-1)).toEqual({
        method: "account.call",
        params: {
          action: "createToken",
          args: { projectRoot: root },
        },
      });
      expect(requests.some((request) => request.method === "projects.add")).toBe(false);
    } finally {
      stop?.();
      fs.rmSync(root, { recursive: true, force: true });
    }
  });

  posixIt("rejects an inherited expired ADE_ACCOUNT_TOKEN instead of reporting login success", async () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), "ade-cli-account-env-token-sock-"));
    const socketPath = path.join(root, "ade.sock");
    const requests: Array<{ method: string; params?: unknown }> = [];
    const stop = await startHeadlessRpcSocketServer({
      socketPath,
      createHandler: () => (async (request: any) => {
        requests.push({ method: request.method, params: request.params });
        if (request.method === "ade/initialize") {
          return {
            runtimeInfo: {
              version: process.env.ADE_CLI_VERSION?.trim() || "0.0.0",
              buildHash: null,
              defaultRole: "cto",
              packageChannel: null,
              projectRoot: null,
              pid: process.pid,
            },
          };
        }
        if (request.method === "account.call") {
          if (request.params?.action === "getToken") {
            throw new Error("expired token rejected");
          }
          return {
            domain: "account",
            action: "status",
            result: {
              signedIn: false,
              userId: null,
              email: null,
              name: null,
              expiresAt: "2026-07-14T11:59:00.000Z",
              source: "env-token",
            },
            statusHints: {},
          };
        }
        throw new Error(`Unexpected method: ${request.method}`);
      }) as any,
    });
    const previousToken = process.env.ADE_ACCOUNT_TOKEN;
    const expiredToken = "expired-token-that-must-not-appear";

    try {
      process.env.ADE_ACCOUNT_TOKEN = expiredToken;
      let caught: unknown;
      try {
        await runCli(["--socket", socketPath, "login", "--text"]);
      } catch (error) {
        caught = error;
      }
      expect(caught).toBeInstanceOf(Error);
      expect((caught as Error).message).toBe("DAEX_ACCOUNT_TOKEN is expired or invalid.");
      expect(JSON.stringify(caught)).not.toContain(expiredToken);
      expect(requests.filter((request) => request.method === "account.call")).toEqual([
        { method: "account.call", params: { action: "status", args: {} } },
        { method: "account.call", params: { action: "getToken", args: {} } },
      ]);
    } finally {
      if (previousToken === undefined) delete process.env.ADE_ACCOUNT_TOKEN;
      else process.env.ADE_ACCOUNT_TOKEN = previousToken;
      stop?.();
      fs.rmSync(root, { recursive: true, force: true });
    }
  });

  posixIt("uses a valid machine-brain env token when the invoking CLI did not inherit it", async () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), "ade-cli-account-brain-env-token-sock-"));
    const socketPath = path.join(root, "ade.sock");
    const requests: Array<{ method: string; params?: unknown }> = [];
    const stop = await startHeadlessRpcSocketServer({
      socketPath,
      createHandler: () => (async (request: any) => {
        requests.push({ method: request.method, params: request.params });
        if (request.method === "ade/initialize") {
          return {
            runtimeInfo: {
              version: process.env.ADE_CLI_VERSION?.trim() || "0.0.0",
              defaultRole: "cto",
              projectRoot: null,
              pid: process.pid,
            },
          };
        }
        if (request.method === "account.call" && request.params?.action === "status") {
          return {
            domain: "account",
            action: "status",
            result: {
              signedIn: true,
              userId: "brain-env-user",
              email: "brain-env@example.com",
              name: "Brain Env User",
              expiresAt: "2026-07-14T13:00:00.000Z",
              source: "env-token",
            },
            statusHints: {},
          };
        }
        throw new Error(`Unexpected method: ${request.method}`);
      }) as any,
    });
    const previousToken = process.env.ADE_ACCOUNT_TOKEN;
    const stderrWrite = vi.spyOn(process.stderr, "write").mockImplementation(() => true);

    try {
      delete process.env.ADE_ACCOUNT_TOKEN;
      const result = await runCli(["--socket", socketPath, "login", "--text"]);

      expect(result).toEqual({
        output: "Signed in as brain-env@example.com (env-token)\n",
        exitCode: 0,
      });
      expect(requests.filter((request) => request.method === "account.call")).toEqual([
        { method: "account.call", params: { action: "status", args: {} } },
      ]);
      expect(stderrWrite.mock.calls.flat().join("")).toContain(
        "Using DAEX_ACCOUNT_TOKEN; no interactive sign-in is required.",
      );
    } finally {
      stderrWrite.mockRestore();
      if (previousToken === undefined) delete process.env.ADE_ACCOUNT_TOKEN;
      else process.env.ADE_ACCOUNT_TOKEN = previousToken;
      stop?.();
      fs.rmSync(root, { recursive: true, force: true });
    }
  });

  posixIt("verifies a refresh-token env credential before reporting login success", async () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), "ade-cli-account-env-refresh-sock-"));
    const socketPath = path.join(root, "ade.sock");
    const requests: Array<{ method: string; params?: any }> = [];
    let verified = false;
    const stop = await startHeadlessRpcSocketServer({
      socketPath,
      createHandler: () => (async (request: any) => {
        requests.push({ method: request.method, params: request.params });
        if (request.method === "ade/initialize") {
          return {
            runtimeInfo: {
              version: process.env.ADE_CLI_VERSION?.trim() || "0.0.0",
              defaultRole: "cto",
              projectRoot: null,
              pid: process.pid,
            },
          };
        }
        if (request.method === "account.call") {
          const action = request.params?.action;
          if (action === "getToken") {
            verified = true;
            return { domain: "account", action, result: "access-token-must-not-print", statusHints: {} };
          }
          if (action === "status") {
            return {
              domain: "account",
              action,
              result: {
                signedIn: verified,
                userId: verified ? "env-user" : null,
                email: verified ? "env@example.com" : null,
                name: null,
                expiresAt: verified ? "2026-07-14T13:00:00.000Z" : null,
                source: "env-token",
              },
              statusHints: {},
            };
          }
        }
        throw new Error(`Unexpected method: ${request.method}`);
      }) as any,
    });
    const previousToken = process.env.ADE_ACCOUNT_TOKEN;
    const stderrWrite = vi.spyOn(process.stderr, "write").mockImplementation(() => true);

    try {
      process.env.ADE_ACCOUNT_TOKEN = "refresh-env-secret-must-not-print";
      const result = await runCli(["--socket", socketPath, "login", "--text"]);
      expect(result).toEqual({
        output: "Signed in as env@example.com (env-token)\n",
        exitCode: 0,
      });
      expect(JSON.stringify(result)).not.toContain("access-token-must-not-print");
      expect(JSON.stringify(result)).not.toContain("refresh-env-secret-must-not-print");
      const stderr = stderrWrite.mock.calls
        .map(([chunk]) => String(chunk))
        .join("");
      expect(stderr).not.toContain("access-token-must-not-print");
      expect(stderr).not.toContain("refresh-env-secret-must-not-print");
      expect(requests.filter((request) => request.method === "account.call"))
        .toEqual([
          { method: "account.call", params: { action: "status", args: {} } },
          { method: "account.call", params: { action: "getToken", args: {} } },
          { method: "account.call", params: { action: "status", args: {} } },
        ]);
    } finally {
      stderrWrite.mockRestore();
      if (previousToken === undefined) delete process.env.ADE_ACCOUNT_TOKEN;
      else process.env.ADE_ACCOUNT_TOKEN = previousToken;
      stop?.();
      fs.rmSync(root, { recursive: true, force: true });
    }
  });

  posixIt("runs explicit headless login despite local and brain env auth", async () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), "ade-cli-account-explicit-device-sock-"));
    const socketPath = path.join(root, "ade.sock");
    const requests: Array<{ method: string; params?: any }> = [];
    const stop = await startHeadlessRpcSocketServer({
      socketPath,
      createHandler: () => (async (request: any) => {
        requests.push({ method: request.method, params: request.params });
        if (request.method === "ade/initialize") {
          return {
            runtimeInfo: {
              version: process.env.ADE_CLI_VERSION?.trim() || "0.0.0",
              defaultRole: "cto",
              projectRoot: null,
              pid: process.pid,
            },
          };
        }
        if (request.method === "account.call") {
          const action = request.params?.action;
          if (action === "status") {
            return {
              domain: "account",
              action,
              result: {
                signedIn: true,
                userId: "headless-user",
                email: "headless@example.com",
                name: null,
                expiresAt: "2026-07-14T13:00:00.000Z",
                source: "device",
              },
              statusHints: {},
            };
          }
          if (action === "startDeviceLogin") {
            return {
              domain: "account",
              action,
              result: {
                sessionId: "device-at-deadline",
                userCode: "DEAD-LINE",
                verificationUri: "https://directory.example.test/device",
                expiresAt: new Date(Date.now() + 10).toISOString(),
                intervalSec: 1,
              },
              statusHints: {},
            };
          }
          if (action === "pollDeviceLogin") {
            return {
              domain: "account",
              action,
              result: {
                status: "signed_in",
                authStatus: {
                  signedIn: true,
                  userId: "headless-user",
                  email: "headless@example.com",
                  name: null,
                  expiresAt: "2026-07-14T13:00:00.000Z",
                  source: "device",
                },
              },
              statusHints: {},
            };
          }
        }
        throw new Error(`Unexpected method: ${request.method}`);
      }) as any,
    });
    const previousToken = process.env.ADE_ACCOUNT_TOKEN;
    const stderrWrite = vi.spyOn(process.stderr, "write").mockImplementation(() => true);

    try {
      process.env.ADE_ACCOUNT_TOKEN = "inherited-token-that-must-not-short-circuit";
      const result = await runCli([
        "--socket",
        socketPath,
        "login",
        "--headless",
        "--text",
      ]);
      expect(result).toEqual({
        output: "Signed in as headless@example.com (device)\n",
        exitCode: 0,
      });
      expect(requests.filter((request) => request.method === "account.call")).toEqual([
        {
          method: "account.call",
          params: {
            action: "startDeviceLogin",
            // A headless sign-in keeps trying an account directory it can't reach yet (a fresh cloud computer).
            args: { ignoreEnvCredential: true, retryUnreachableForMs: 45_000 },
          },
        },
        {
          method: "account.call",
          params: { action: "pollDeviceLogin", args: { sessionId: "device-at-deadline" } },
        },
        // The last word is the saved session, not the answer of the sign-in.
        { method: "account.call", params: { action: "status", args: {} } },
      ]);
    } finally {
      stderrWrite.mockRestore();
      if (previousToken === undefined) delete process.env.ADE_ACCOUNT_TOKEN;
      else process.env.ADE_ACCOUNT_TOKEN = previousToken;
      stop?.();
      fs.rmSync(root, { recursive: true, force: true });
    }
  });

  posixIt("autostarts a machine brain for socketless headless login", async () => {
    const adeHome = fs.mkdtempSync(path.join(os.tmpdir(), "ade-local-runtime-account-login-"));
    const projectRoot = path.join(adeHome, "project");
    const socketPath = path.join(adeHome, "sock", "ade.sock");
    fs.mkdirSync(projectRoot, { recursive: true });
    const accessToken = [
      Buffer.from(JSON.stringify({ alg: "none", typ: "JWT" })).toString("base64url"),
      Buffer.from(JSON.stringify({
        sub: "socketless-headless-user",
        email: "socketless@example.com",
        exp: Math.floor(Date.now() / 1000) + 3600,
      })).toString("base64url"),
      "signature",
    ].join(".");
    let codeRequests = 0;
    let tokenRequests = 0;
    const directory = createServer((request, response) => {
      response.setHeader("content-type", "application/json");
      if (request.url === "/device/code") {
        codeRequests += 1;
        response.end(JSON.stringify({
          device_code: "socketless-device-code",
          user_code: "SOCK-LESS",
          verification_uri: "https://directory.example.test/device",
          expires_in: 60,
          interval: 1,
        }));
        return;
      }
      if (request.url === "/device/token") {
        tokenRequests += 1;
        response.end(JSON.stringify({
          access_token: accessToken,
          refresh_token: "socketless-refresh-token",
          token_type: "Bearer",
          expires_in: 3600,
        }));
        return;
      }
      response.statusCode = 404;
      response.end(JSON.stringify({ error: "not_found" }));
    });
    await new Promise<void>((resolve, reject) => {
      directory.once("error", reject);
      directory.listen(0, "127.0.0.1", () => {
        directory.off("error", reject);
        resolve();
      });
    });
    const address = directory.address();
    if (!address || typeof address === "string") {
      throw new Error("Failed to start the account directory test server.");
    }

    const envKeys = [
      "ADE_HOME",
      "ADE_PROJECT_ROOT",
      "ADE_RUNTIME_SOCKET_PATH",
      "ADE_RPC_SOCKET_PATH",
      "ADE_RPC_URL",
      "ADE_ACCOUNT_DIRECTORY_URL",
      "ADE_ACCOUNT_TOKEN",
      "ADE_CHAT_SESSION_ID",
      "NODE_OPTIONS",
    ] as const;
    const previousEnv = new Map(envKeys.map((key) => [key, process.env[key]]));
    const previousArgvEntry = process.argv[1];
    const stderrWrite = vi.spyOn(process.stderr, "write").mockImplementation(() => true);
    try {
      process.env.ADE_HOME = adeHome;
      process.env.ADE_PROJECT_ROOT = projectRoot;
      delete process.env.ADE_RUNTIME_SOCKET_PATH;
      delete process.env.ADE_RPC_SOCKET_PATH;
      delete process.env.ADE_RPC_URL;
      delete process.env.ADE_ACCOUNT_TOKEN;
      delete process.env.ADE_CHAT_SESSION_ID;
      process.env.ADE_ACCOUNT_DIRECTORY_URL = `http://127.0.0.1:${address.port}`;
      process.env.NODE_OPTIONS = process.env.NODE_OPTIONS?.includes("--import tsx")
        ? process.env.NODE_OPTIONS
        : `${process.env.NODE_OPTIONS?.trim() ?? ""} --import tsx`.trim();
      process.argv[1] = path.join(path.dirname(new URL(import.meta.url).pathname), "cli.ts");

      expect(fs.existsSync(socketPath)).toBe(false);
      const result = await runCli([
        "--project-root",
        projectRoot,
        "login",
        "--headless",
        "--text",
      ]);

      expect(result).toEqual({
        output: "Signed in as socketless@example.com (device)\n",
        exitCode: 0,
      });
      expect(fs.existsSync(socketPath)).toBe(true);
      expect(codeRequests).toBe(1);
      expect(tokenRequests).toBe(1);
    } finally {
      // Read the pid BEFORE the stop: a clean shutdown removes the heartbeat
      // file on its way out.
      const brainPid = readBrainHeartbeat(path.join(adeHome, "runtime"))?.pid ?? null;
      try {
        await runCli(["--socket", socketPath, "runtime", "stop", "--text"]);
      } catch {
        // Best-effort cleanup if the detached test runtime never became available.
      }
      // The brain writes into `adeHome` for as long as it lives. Removing the
      // directory under a live one is what fails this teardown with ENOTEMPTY.
      await waitForDetachedProcessExit(brainPid);
      stderrWrite.mockRestore();
      process.argv[1] = previousArgvEntry;
      for (const [key, value] of previousEnv) {
        if (value === undefined) delete process.env[key];
        else process.env[key] = value;
      }
      await new Promise<void>((resolve) => directory.close(() => resolve()));
      fs.rmSync(adeHome, { recursive: true, force: true });
    }
    // The teardown above waits for a detached brain to leave, which costs up to
    // 12 seconds on its own before the login flow's own budget is counted.
  }, 45_000);

  posixIt("accepts current-session deadline success but rejects a stale signed-in account", async () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), "ade-cli-account-deadline-sock-"));
    const socketPath = path.join(root, "ade.sock");
    const requests: Array<{ method: string; params?: any }> = [];
    let completeCurrentSessionAtDeadline = true;
    let devicePollCount = 0;
    const stop = await startHeadlessRpcSocketServer({
      socketPath,
      createHandler: () => (async (request: any) => {
        requests.push({ method: request.method, params: request.params });
        if (request.method === "ade/initialize") {
          return {
            runtimeInfo: {
              version: process.env.ADE_CLI_VERSION?.trim() || "0.0.0",
              defaultRole: "cto",
              projectRoot: null,
              pid: process.pid,
            },
          };
        }
        if (request.method === "account.call") {
          const action = request.params?.action;
          if (action === "status") {
            return { domain: "account", action, result: { signedIn: true, source: "device" }, statusHints: {} };
          }
          if (action === "startDeviceLogin") {
            return {
              domain: "account",
              action,
              result: {
                sessionId: "device-at-deadline",
                userCode: "DEAD-LINE",
                verificationUri: "https://directory.example.test/device",
                expiresAt: new Date(Date.now()).toISOString(),
                intervalSec: 1,
              },
              statusHints: {},
            };
          }
          if (action === "pollDeviceLogin") {
            devicePollCount += 1;
            if (completeCurrentSessionAtDeadline && devicePollCount === 2) {
              return {
                domain: "account",
                action,
                result: {
                  status: "signed_in",
                  authStatus: {
                    signedIn: true,
                    userId: "deadline-user",
                    email: "deadline@example.com",
                    name: null,
                    expiresAt: "2026-07-14T13:00:00.000Z",
                    source: "device",
                  },
                },
                statusHints: {},
              };
            }
            return {
              domain: "account",
              action,
              result: {
                status: "pending",
                authStatus: completeCurrentSessionAtDeadline
                  ? { signedIn: false }
                  : {
                      signedIn: true,
                      userId: "stale-user",
                      email: "stale@example.com",
                      source: "device",
                    },
              },
              statusHints: {},
            };
          }
          if (action === "cancelLogin") {
            return {
              domain: "account",
              action,
              result: { signedIn: true, source: "device" },
              statusHints: {},
            };
          }
        }
        throw new Error(`Unexpected method: ${request.method}`);
      }) as any,
    });
    const previousToken = process.env.ADE_ACCOUNT_TOKEN;
    const stderrWrite = vi.spyOn(process.stderr, "write").mockImplementation(() => true);

    try {
      delete process.env.ADE_ACCOUNT_TOKEN;
      const result = await runCli(["--socket", socketPath, "login", "--headless", "--text"]);
      expect(result).toEqual({
        output: "Signed in as deadline@example.com (device)\n",
        exitCode: 0,
      });
      expect(requests.filter((request) => request.method === "account.call")
        .map((request) => request.params?.action)).toEqual([
        "startDeviceLogin",
        "pollDeviceLogin",
        "pollDeviceLogin",
        "status",
      ]);

      requests.length = 0;
      completeCurrentSessionAtDeadline = false;
      devicePollCount = 0;
      const staleAccountResult = await runCli([
        "--socket",
        socketPath,
        "login",
        "--headless",
        "--text",
      ]);
      expect(staleAccountResult).toEqual({
        output: "Not signed in — run `daex login`.\n",
        exitCode: 1,
      });
      expect(requests.filter((request) => request.method === "account.call")
        .map((request) => request.params?.action)).toEqual([
        "startDeviceLogin",
        "pollDeviceLogin",
        "pollDeviceLogin",
        "cancelLogin",
      ]);
    } finally {
      stderrWrite.mockRestore();
      if (previousToken === undefined) delete process.env.ADE_ACCOUNT_TOKEN;
      else process.env.ADE_ACCOUNT_TOKEN = previousToken;
      stop?.();
      fs.rmSync(root, { recursive: true, force: true });
    }
  });

  posixIt("keeps loopback login active when browser and device startup both fail", async () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), "ade-cli-account-login-sock-"));
    const socketPath = path.join(root, "ade.sock");
    const authorizeUrl = "https://accounts.example/authorize";
    const requests: Array<{ method: string; params?: any }> = [];
    let signedIn = false;
    const stop = await startHeadlessRpcSocketServer({
      socketPath,
      createHandler: () => (async (request: any) => {
        requests.push({ method: request.method, params: request.params });
        if (request.method === "ade/initialize") {
          return {
            runtimeInfo: {
              version: process.env.ADE_CLI_VERSION?.trim() || "0.0.0",
              buildHash: null,
              defaultRole: "cto",
              packageChannel: null,
              projectRoot: null,
              pid: process.pid,
            },
          };
        }
        if (request.method === "account.call") {
          const action = request.params?.action;
          if (action === "status") {
            return {
              domain: "account",
              action,
              result: {
                signedIn,
                userId: null,
                email: null,
                name: null,
                expiresAt: null,
                source: null,
              },
              statusHints: {},
            };
          }
          if (action === "startLogin") {
            return {
              domain: "account",
              action,
              result: {
                sessionId: "loopback-1",
                authorizeUrl,
                expiresAt: new Date(Date.now() + 60_000).toISOString(),
              },
              statusHints: {},
            };
          }
          if (action === "startDeviceLogin") {
            throw new Error("ADE account device login is not configured.");
          }
          if (action === "pollLogin") {
            signedIn = true;
            return {
              domain: "account",
              action,
              result: {
                status: "signed_in",
                authStatus: {
                  signedIn: true,
                  email: "person@example.com",
                  source: "loopback",
                },
              },
              statusHints: {},
            };
          }
        }
        throw new Error(`Unexpected method: ${request.method}`);
      }) as any,
    });
    const envKeys = [
      "ADE_ACCOUNT_TOKEN",
      "DISPLAY",
      "PATH",
      "SSH_CLIENT",
      "SSH_CONNECTION",
      "SSH_TTY",
      "WAYLAND_DISPLAY",
    ] as const;
    const previousEnv = new Map(envKeys.map((key) => [key, process.env[key]]));
    const stderrWrite = vi.spyOn(process.stderr, "write").mockImplementation(() => true);

    try {
      delete process.env.ADE_ACCOUNT_TOKEN;
      process.env.DISPLAY = ":0";
      process.env.PATH = "";
      delete process.env.SSH_CLIENT;
      delete process.env.SSH_CONNECTION;
      delete process.env.SSH_TTY;
      delete process.env.WAYLAND_DISPLAY;

      const result = await runCli([
        "--socket",
        socketPath,
        "login",
        "--max-wait",
        "2",
        "--text",
      ]);

      expect(result).toEqual({
        output: "Signed in as person@example.com (loopback)\n",
        exitCode: 0,
      });
      const accountActions = requests
        .filter((request) => request.method === "account.call")
        .map((request) => request.params?.action);
      expect(accountActions).toEqual(["status", "startLogin", "startDeviceLogin", "pollLogin", "status"]);
      expect(stderrWrite.mock.calls.flat().join("")).toContain(authorizeUrl);
    } finally {
      stderrWrite.mockRestore();
      for (const [key, value] of previousEnv) {
        if (value === undefined) delete process.env[key];
        else process.env[key] = value;
      }
      stop?.();
      fs.rmSync(root, { recursive: true, force: true });
    }
  });

  posixIt("signs in from another device while the browser sign-in on this machine is still pending", async () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), "ade-cli-account-login-both-"));
    const socketPath = path.join(root, "ade.sock");
    // A stand-in for the OS opener, so the browser handoff succeeds and no
    // real browser opens.
    const binDir = path.join(root, "bin");
    fs.mkdirSync(binDir);
    for (const opener of ["open", "xdg-open"]) {
      fs.writeFileSync(path.join(binDir, opener), "#!/bin/sh\nexit 0\n", { mode: 0o755 });
    }
    const authorizeUrl = "https://accounts.example/authorize";
    const verificationUri = "https://directory.example/device";
    const requests: Array<{ method: string; params?: any }> = [];
    let signedIn = false;
    const answer = (action: string, result: unknown) => ({ domain: "account", action, result, statusHints: {} });
    const stop = await startHeadlessRpcSocketServer({
      socketPath,
      createHandler: () => (async (request: any) => {
        requests.push({ method: request.method, params: request.params });
        if (request.method === "ade/initialize") {
          return {
            runtimeInfo: {
              version: process.env.ADE_CLI_VERSION?.trim() || "0.0.0",
              buildHash: null,
              defaultRole: "cto",
              packageChannel: null,
              projectRoot: null,
              pid: process.pid,
            },
          };
        }
        if (request.method === "account.call") {
          const action = request.params?.action;
          if (action === "status") {
            return answer(action, { signedIn, userId: null, email: null, name: null, expiresAt: null, source: null });
          }
          if (action === "startLogin") {
            return answer(action, {
              sessionId: "loopback-1",
              authorizeUrl,
              expiresAt: new Date(Date.now() + 60_000).toISOString(),
            });
          }
          if (action === "startDeviceLogin") {
            return answer(action, {
              sessionId: "device-1",
              userCode: "ABCD-EFGH",
              verificationUri,
              verificationUriComplete: `${verificationUri}?user_code=ABCD-EFGH`,
              expiresAt: new Date(Date.now() + 60_000).toISOString(),
              intervalSec: 0.01,
            });
          }
          // Nobody uses the browser on this machine.
          if (action === "pollLogin") return answer(action, { status: "pending", message: null });
          if (action === "pollDeviceLogin") {
            signedIn = true;
            return answer(action, {
              status: "signed_in",
              authStatus: { signedIn: true, email: "person@example.com", source: "device" },
            });
          }
          if (action === "cancelLogin") return answer(action, { signedIn: true });
        }
        throw new Error(`Unexpected method: ${request.method}`);
      }) as any,
    });
    const envKeys = [
      "ADE_ACCOUNT_TOKEN",
      "DISPLAY",
      "PATH",
      "SSH_CLIENT",
      "SSH_CONNECTION",
      "SSH_TTY",
      "WAYLAND_DISPLAY",
    ] as const;
    const previousEnv = new Map(envKeys.map((key) => [key, process.env[key]]));
    const stderrWrite = vi.spyOn(process.stderr, "write").mockImplementation(() => true);

    try {
      delete process.env.ADE_ACCOUNT_TOKEN;
      process.env.DISPLAY = ":0";
      process.env.PATH = binDir;
      delete process.env.SSH_CLIENT;
      delete process.env.SSH_CONNECTION;
      delete process.env.SSH_TTY;
      delete process.env.WAYLAND_DISPLAY;

      const result = await runCli(["--socket", socketPath, "login", "--max-wait", "5", "--text"]);

      expect(result.exitCode).toBe(0);
      expect(result.output).toContain("person@example.com");
      // Both ways in were offered by the one command.
      const printed = stderrWrite.mock.calls.flat().join("");
      expect(printed).toContain(authorizeUrl);
      expect(printed).toContain(verificationUri);
      expect(printed).toContain("ABCD-EFGH");
      // The listener on this machine is closed, so the browser tab that is
      // still open here cannot finish a second sign-in.
      const cancelled = requests
        .filter((request) => request.method === "account.call" && request.params?.action === "cancelLogin")
        .map((request) => request.params?.args?.sessionId);
      expect(cancelled).toEqual(["loopback-1"]);
    } finally {
      stderrWrite.mockRestore();
      for (const [key, value] of previousEnv) {
        if (value === undefined) delete process.env[key];
        else process.env[key] = value;
      }
      stop?.();
      fs.rmSync(root, { recursive: true, force: true });
    }
  });

  posixIt("advises starting the machine brain when a personal chat connection fails", async () => {
    const socketPath = path.join(
      fs.mkdtempSync(path.join(os.tmpdir(), "ade-cli-personal-chat-missing-")),
      "missing.sock",
    );
    try {
      await runCli([
        "--socket",
        socketPath,
        "--timeout-ms",
        "25",
        "chat",
        "list",
        "--personal",
      ]);
      throw new Error("Expected the personal chat command to fail without a machine brain.");
    } catch (error) {
      expect((error as { details?: { nextAction?: string } }).details?.nextAction).toContain(
        "daex brain start",
      );
    } finally {
      fs.rmSync(path.dirname(socketPath), { recursive: true, force: true });
    }
  });

  it("attempts Windows named-pipe desktop sockets without filesystem existence checks", () => {
    expect(shouldAttemptDesktopSocketConnection("\\\\.\\pipe\\ade-123")).toBe(
      true,
    );
    expect(shouldAttemptDesktopSocketConnection("//./pipe/ade-123")).toBe(true);
  });

  it("restores a Windows named pipe whose backslashes Git Bash removed", () => {
    const pipe = "\\\\.\\pipe\\ade-123";
    // As typed, then as Git Bash hands on the double-quoted, unquoted and mixed forms.
    for (const typed of [pipe, "\\.\\pipe\\ade-123", "\\.pipeade-123", "\\./pipe/ade-123", "\\.pipe/ade-123"]) {
      expect(parseCliArgs(["--socket", typed, "status"])).toMatchObject({ options: { socketPath: pipe }, command: ["status"] });
      expect(parseCliArgs([`--socket=${typed}`, "status"]).options.socketPath).toBe(pipe);
    }
    // MSYS shortens `//./pipe/x` to a path that is a real one off Windows.
    expect(restoreNamedPipePath("/./pipe/ade-123", "win32")).toBe(pipe);
    expect(restoreNamedPipePath("/./pipe/ade-123", "linux")).toBe("/./pipe/ade-123");
    for (const other of ["/tmp/ade.sock", "tcp://127.0.0.1:9", "C:\\pipe\\ade-123", "\\pipe\\ade-123", ".\\pipe\\ade-123"]) {
      expect(restoreNamedPipePath(other, "win32")).toBe(other);
    }
  });

  it("shell-escapes argv tokens after -- when building shell start commands", () => {
    const plan = buildCliPlan([
      "shell",
      "start",
      "--lane",
      "lane-1",
      "--",
      "cat",
      "file with spaces.txt",
      "literal&name",
    ]);
    expect(plan.kind).toBe("execute");
    if (plan.kind !== "execute") return;
    expect(plan.steps[0]?.params).toEqual({
      name: "run_ade_action",
      arguments: {
        domain: "pty",
        action: "create",
        args: expect.objectContaining({
          laneId: "lane-1",
          startupCommand: process.platform === "win32"
            ? 'cat "file with spaces.txt" "literal&name"'
            : "cat 'file with spaces.txt' 'literal&name'",
          toolType: "shell",
          cols: 120,
          rows: 36,
          tracked: true,
        }),
      },
    });
  });

  it("writes the words after -- so a Windows brain can read them back, and only there", async () => {
    const words = ["C:\\Program Files\\x.exe", "it's", "say \"hi\"", "$(calc)", "$env:X", "`calc`", "a;b", "a&b|c", "%PATH%", "@scope/pkg", "\\\\host\\dir\\", "a\nb", ""];
    const startLine = (argv: string[]): string => {
      const plan = buildCliPlan(["shell", "start", "--lane", "lane-1", "--", ...argv]);
      if (plan.kind !== "execute") throw new Error("Expected an execute plan.");
      return (plan.steps[0]!.params as { arguments: { args: { startupCommand: string } } }).arguments.args.startupCommand;
    };
    const platform = Object.getOwnPropertyDescriptor(process, "platform")!;
    const onPlatform = (name: NodeJS.Platform, argv: string[]): string => {
      Object.defineProperty(process, "platform", { ...platform, value: name });
      try {
        return startLine(argv);
      } finally {
        Object.defineProperty(process, "platform", platform);
      }
    };
    expect(resolveCanonicalCommandLineLaunch(onPlatform("win32", words))).toEqual({ command: words[0], args: words.slice(1) });
    // A line it cannot read back is typed as it is: single quotes keep `$(…)` inert in PowerShell.
    expect(onPlatform("win32", ["NAME=value", "$(calc)"])).toBe("NAME=value '$(calc)'");
    const posix = onPlatform("linux", words);
    expect(posix).toContain(` 'it'"'"'s' 'say "hi"' '$(calc)' `);
    expect(resolveCanonicalCommandLineLaunch(posix)).toBeNull();

    // Another machine's system is known only once its row is read.
    const socketPath = process.platform === "win32"
      ? `\\\\.\\pipe\\ade-shell-quoting-${process.pid}-${Date.now()}`
      : path.join(fs.mkdtempSync(path.join(os.tmpdir(), "ade-quoting-")), "ade.sock");
    const sent: string[] = [];
    const stop = await startHeadlessRpcSocketServer({
      socketPath,
      createHandler: () => (async (request: any) => {
        if (request.method === "ade/initialize") return { runtimeInfo: { defaultRole: "agent" } };
        if (request.method === "machines.list") {
          return {
            state: "ok",
            machines: [
              { machineKey: "k-win", name: "PC", platform: "win32", online: true, isThisMachine: false },
              { machineKey: "k-mac", name: "Mac", platform: "darwin", online: true, isThisMachine: false },
            ],
          };
        }
        if (request.method === "cloud.call") return { result: { machines: [] } };
        if (request.method === "machines.call") {
          const args = request.params?.request?.params?.arguments;
          if (args?.action === "create") sent.push(args.args.startupCommand);
          return { machine: { name: "PC" }, result: { ptyId: "pty-1", sessionId: "s-1" } };
        }
        return {};
      }) as any,
    });
    try {
      for (const machine of ["k-win", "k-mac"]) {
        await runCli(["--socket", socketPath, "shell", "start", "--machine", machine, "--machine-project", "demo", "--lane", "lane-1", "--", ...words]);
      }
    } finally {
      stop?.();
    }
    expect(sent).toEqual([onPlatform("win32", words), posix]);
  });

  it("prs unwatch without a PR stops every watch of the chat, and names what it could not stop", async () => {
    const socketPath = process.platform === "win32"
      ? `\\\\.\\pipe\\ade-unwatch-${process.pid}-${Date.now()}`
      : path.join(fs.mkdtempSync(path.join(os.tmpdir(), "ade-unwatch-")), "ade.sock");
    let watches = [
      { prId: "pr-1", githubPrNumber: 11, status: "active" },
      { prId: "gh:o/r#12", githubPrNumber: 12, status: "active" },
      { prId: "pr-gone", githubPrNumber: 13, status: "active" },
    ];
    const calls: Array<{ action: string; args: unknown }> = [];
    const stop = await startHeadlessRpcSocketServer({
      socketPath,
      createHandler: () => (async (request: any) => {
        if (request.method === "ade/initialize") return { runtimeInfo: { defaultRole: "agent" } };
        if (request.method === "projects.add") return { project: { projectId: "p-1" } };
        if (request.method !== "ade/actions/call") return {};
        const { domain, action, args } = request.params.arguments;
        calls.push({ action, args });
        const watch = watches.find((row) => row.prId === args.prId);
        const result = action === "getChatWatches"
          ? watches
          : watch && watch.prId !== "pr-gone" ? { ...watch, status: "stopped" } : null;
        return { structuredContent: { domain, action, result } };
      }) as any,
    });
    const unwatch = (...rest: string[]) => runCli(["--socket", socketPath, "prs", "unwatch", "--chat", "chat-1", ...rest]);
    try {
      const mixed = await unwatch();
      expect(calls).toEqual([
        { action: "getChatWatches", args: { sessionId: "chat-1" } },
        ...watches.map(({ prId }) => ({ action: "setChatWatch", args: { prId, sessionId: "chat-1", mode: null } })),
      ]);
      expect(mixed.exitCode).toBe(1);
      expect(JSON.parse(mixed.output)).toMatchObject({
        stopped: [{ githubPrNumber: 11 }, { githubPrNumber: 12 }],
        failed: [{ prId: "pr-gone", githubPrNumber: 13 }],
      });

      watches = watches.slice(0, 2);
      expect(await unwatch("--text")).toEqual({ output: "Stopped watching PR #11, PR #12.\n", exitCode: 0 });
      watches = [];
      await expect(unwatch()).rejects.toThrow("not watching any pull request");

      // A named PR is the one call it always was, and a mistyped name never means "all".
      calls.length = 0;
      await unwatch("11");
      expect(calls).toEqual([{ action: "setChatWatch", args: { prId: "11", sessionId: "chat-1", mode: null, armedBy: "user" } }]);
      await expect(unwatch("")).rejects.toThrow("prId");
      await expect(unwatch("--number=11")).rejects.toThrow("prId");
      expect(calls).toHaveLength(1);
    } finally {
      stop?.();
    }
  });

});

describe("monitorBrainSocketOwnership", () => {
  beforeEach(() => {
    vi.useFakeTimers({ toFake: ["setInterval", "clearInterval"] });
  });
  afterEach(() => {
    vi.useRealTimers();
  });
  const flush = async (): Promise<void> => {
    // The monitor floors its poll interval at 250ms; outlast one tick.
    await vi.advanceTimersByTimeAsync(400);
  };
  const socketPath = "/tmp/ade-ownership/ade.sock";

  it("ends the brain when another brain replaces the socket it bound", async () => {
    let inode: bigint | null = 100n;
    const lost: string[] = [];
    const stop = monitorBrainSocketOwnership(socketPath, (reason) => lost.push(reason), {
      intervalMs: 250,
      readInode: () => inode,
    });
    await flush();
    expect(lost).toEqual([]);
    // A rival that had already probed this path as stale unlinked our inode
    // and bound its own. No EADDRINUSE ever happened; only the inode changed.
    inode = 200n;
    await flush();
    expect(lost).toEqual(["replaced"]);
    stop();
  });

  it("ends the brain when the socket path is removed underneath it", async () => {
    let inode: bigint | null = 100n;
    const lost: string[] = [];
    const stop = monitorBrainSocketOwnership(socketPath, (reason) => lost.push(reason), {
      intervalMs: 250,
      readInode: () => inode,
    });
    inode = null;
    await flush();
    expect(lost).toEqual(["removed"]);
    stop();
  });

  it("stays quiet while the inode is unchanged, and reports nothing after stop", async () => {
    const lost: string[] = [];
    const stop = monitorBrainSocketOwnership(socketPath, (reason) => lost.push(reason), {
      intervalMs: 250,
      readInode: () => 100n,
    });
    await flush();
    stop();
    await flush();
    expect(lost).toEqual([]);
  });

  it("is a no-op for a Windows named pipe, which has no directory entry to steal", () => {
    const lost: string[] = [];
    const stop = monitorBrainSocketOwnership(
      String.raw`\\.\pipe\ade-runtime-abc`,
      (reason) => lost.push(reason),
      { intervalMs: 250, readInode: () => { throw new Error("must not stat a named pipe"); } },
    );
    stop();
    expect(lost).toEqual([]);
  });

  it("fails open when the socket reports no inode", () => {
    const lost: string[] = [];
    const stop = monitorBrainSocketOwnership(socketPath, (reason) => lost.push(reason), {
      intervalMs: 250,
      readInode: () => null,
    });
    stop();
    expect(lost).toEqual([]);
  });
});

describe("unlinkOwnedRuntimeSocket", () => {
  const socketPath = "/tmp/ade-ownership/ade.sock";

  // Regression: the shutdown that follows a "replaced" ownership loss used to
  // unlink unconditionally, deleting the rival brain's socket — the winner
  // then listened on an inode nothing could reach.
  it("refuses to remove a socket another process rebound", () => {
    const unlinked: string[] = [];
    const outcome = unlinkOwnedRuntimeSocket(socketPath, 100n, {
      readInode: () => 200n,
      unlink: (target) => unlinked.push(target),
    });

    expect(outcome).toBe("not_owned");
    expect(unlinked).toEqual([]);
  });

  it("removes the socket while we still own the inode we bound", () => {
    const unlinked: string[] = [];
    const outcome = unlinkOwnedRuntimeSocket(socketPath, 100n, {
      readInode: () => 100n,
      unlink: (target) => unlinked.push(target),
    });

    expect(outcome).toBe("unlinked");
    expect(unlinked).toEqual([socketPath]);
  });

  it("reports an already-gone socket without touching the filesystem", () => {
    const unlinked: string[] = [];
    const outcome = unlinkOwnedRuntimeSocket(socketPath, 100n, {
      readInode: () => null,
      unlink: (target) => unlinked.push(target),
    });

    expect(outcome).toBe("absent");
    expect(unlinked).toEqual([]);
  });

  // A failed unlink used to be reported as "absent", which is the opposite of
  // what happened: the socket file is still there, still ours, and the next
  // brain will probe it as stale. The caller logs the difference.
  it("reports a failed unlink as failed, not absent", () => {
    const outcome = unlinkOwnedRuntimeSocket(socketPath, 100n, {
      readInode: () => 100n,
      unlink: () => { throw new Error("EPERM"); },
    });

    expect(outcome).toBe("failed");
  });

  // ENOENT between the stat and the unlink is the one failure that is not a
  // failure: the path is gone, which is exactly what we were trying to do.
  it("reports an unlink that lost the race to ENOENT as absent", () => {
    const outcome = unlinkOwnedRuntimeSocket(socketPath, 100n, {
      readInode: () => 100n,
      unlink: () => {
        throw Object.assign(new Error("ENOENT: no such file or directory"), { code: "ENOENT" });
      },
    });

    expect(outcome).toBe("absent");
  });

  it("falls back to the unconditional unlink when no inode was recorded at bind time", () => {
    const unlinked: string[] = [];
    const outcome = unlinkOwnedRuntimeSocket(socketPath, null, {
      readInode: () => 200n,
      unlink: (target) => unlinked.push(target),
    });

    expect(outcome).toBe("unlinked");
    expect(unlinked).toEqual([socketPath]);
  });

  it("never unlinks a Windows named pipe, which has no directory entry", () => {
    const unlinked: string[] = [];
    const outcome = unlinkOwnedRuntimeSocket(String.raw`\\.\pipe\ade-runtime-abc`, 100n, {
      readInode: () => { throw new Error("must not stat a named pipe"); },
      unlink: (target) => unlinked.push(target),
    });

    expect(outcome).toBe("not_owned");
    expect(unlinked).toEqual([]);
  });
});

describe("formatDiagnosticError", () => {
  it("never prints the fields of a thrown non-Error, which can carry a token", () => {
    // sync.connectToBrain hands the draft's token to the request it builds; a
    // rejection that carried that request used to be JSON.stringify'd whole
    // into launchd.err.log, which `ade report-issue` tails into a report the
    // user is told to paste into a public GitHub issue.
    // Assembled from segments so the working tree never carries a
    // secret-shaped literal the secret scanner would flag (same convention as
    // diagnosticReport.test.ts).
    const fakeAdeToken = ["ade", "live", "9f3c1b7d24a54e6f8c0b1d2e3f4a5b6c"].join("_");
    const fakeSkToken = ["sk", "live", "abcdefghijklmnopqrstuvwxyz"].join("-");
    const thrown = {
      code: "ECONNREFUSED",
      token: fakeAdeToken,
      body: { authorization: `Bearer ${fakeSkToken}` },
    };

    const formatted = formatDiagnosticError(thrown);

    expect(formatted).not.toContain(fakeAdeToken);
    expect(formatted).not.toContain(fakeSkToken);
    // The shape still has to be diagnosable: the errno and the key names that
    // locate the throw site survive.
    expect(formatted).toContain("code=ECONNREFUSED");
    expect(formatted).toContain("token");
  });

  it("redacts a credential that an Error carried in its own message", () => {
    const fakeUrlToken = ["6f1c", "8a2b", "4d9e", "7f30"].join("");
    const formatted = formatDiagnosticError(
      new Error(`connect failed: tcp://127.0.0.1:5051?token=${fakeUrlToken}`),
    );

    expect(formatted).not.toContain(fakeUrlToken);
    expect(formatted).toContain("token=<redacted>");
    // Loopback is the fact a maintainer needs and identifies nobody.
    expect(formatted).toContain("127.0.0.1");
  });

});

describe("ade prs comments", () => {
  it("says the review threads were not read instead of printing no comments", () => {
    const output = formatOutput({
      success: true,
      prId: "pr-1",
      reviewThreads: [],
      comments: [],
      reviewThreadsUnavailable: "API rate limit already exceeded for user ID 1.",
      reviewThreadsRateLimited: true,
      reviewThreadsRetryAt: "2026-12-10T12:00:00.000Z",
    }, {
      ...baseResolveOpts(),
      projectRoot: null,
      workspaceRoot: null,
      text: true,
    }, "pr-comments");
    expect(output).not.toContain("(no comments)");
    expect(output).toContain("REVIEW THREADS NOT READ");
    expect(output).toContain("2026-12-10T12:00:00.000Z");
  });
});

describe("ade proxy", () => {

  it("renders status without exposing credential fields", () => {
    const output = formatOutput({
      installed: true,
      running: true,
      port: 43123,
      version: "7.3.7",
      logins: [{
        loginId: "login-1",
        provider: "codex",
        email: "user@example.test",
        plan: "plus",
        prefix: "sub-0123abcd",
        disabled: true,
      }],
    }, {
      ...baseResolveOpts(),
      projectRoot: null,
      workspaceRoot: null,
      text: true,
    }, "proxy-status");
    expect(output).toContain("DAEX subscription proxy");
    expect(output).toContain("codex · user@example.test · plus · sub-0123abcd · disabled · login-1");
    expect(output).not.toContain("apiKey");
    expect(output).not.toContain("managementKey");
  });
});

/** Runs `fn` with this machine's account settings cache holding `presets`. */
function withSavedCustomProviders(presets: Record<string, unknown>[], fn: (adeHome: string) => void): void {
  const adeHome = fs.mkdtempSync(path.join(os.tmpdir(), "ade-cli-custom-providers-"));
  try {
    fs.writeFileSync(path.join(adeHome, "account-settings.json"), JSON.stringify({
      settings: { "all\u0000harnessPresets": { value: presets } },
    }));
    withEnv({ ADE_HOME: adeHome, ADE_CHAT_SESSION_ID: undefined }, () => fn(adeHome));
  } finally {
    fs.rmSync(adeHome, { recursive: true, force: true });
  }
}

describe("--custom-provider and --credential thread a harness brain into chat launches", () => {

  it("previews a credential launch through the shared resolver without exposing its key", () => {
    const adeHome = fs.mkdtempSync(path.join(os.tmpdir(), "ade-cli-credential-preview-"));
    try {
      const secretsDir = path.join(adeHome, "secrets");
      fs.mkdirSync(secretsDir, { recursive: true });
      const store = new EncryptedFileCredentialStore({ secretsDir });
      store.setSync("ai.api_key.anthropic#work.v1", "sk-preview-secret");
      store.setSync("ai.api_credentials.index.v1", JSON.stringify([{
        provider: "anthropic",
        credentialId: "work",
        label: "Work",
        baseUrl: "https://openrouter.ai/api/v1",
        source: "store",
        createdAt: "2026-01-01T00:00:00.000Z",
        updatedAt: "2026-01-01T00:00:00.000Z",
      }]));

      withEnv({ ADE_HOME: adeHome }, () => {
        const value = expectStaticPlan(buildCliPlan([
          "chat", "create", "--lane", "lane-1", "--provider", "claude",
          "--credential", "work", "--model", "user/model", "--no-parent", "--print-config",
        ])).value as { resolved: Record<string, unknown> };
        expect(value.resolved.model).toBe("user/model");
        expect(value.resolved.env).toMatchObject({
          ANTHROPIC_AUTH_TOKEN: "<redacted>",
          ANTHROPIC_BASE_URL: "https://openrouter.ai/api",
          ANTHROPIC_API_KEY: "",
        });
        expect(JSON.stringify(value)).not.toContain("sk-preview-secret");
      });
    } finally {
      fs.rmSync(adeHome, { recursive: true, force: true });
    }
  });

  it("omits a gated CLI Custom provider's env from print-config", () => {
    withSavedCustomProviders([{
      id: "hp_grok",
      name: "Grok",
      harness: "grok",
      source: { kind: "subscription", provider: "grok" },
      model: "user/model",
    }], () => {
      const value = expectStaticPlan(buildCliPlan([
        "new", "chat", "--mode", "cli", "--lane", "lane-1", "--provider", "grok",
        "--custom-provider", "hp_grok", "--model", "user/model", "--no-parent", "--print-config",
      ])).value as { launch: Record<string, unknown> };
      expect(value.launch.presetId).toBe("hp_grok");
      expect(value.launch.model).toBe("user/model");
      expect(value.launch.modelId).toBe("user/model");
      expect(value.launch).not.toHaveProperty("env");
    });
  });

});


describe("daex lanes setup status|wait", () => {
  const step = (id: string, status: string, extra: Record<string, unknown> = {}) => ({ id, label: id, kind: "setup-script", status, ...extra });

  it("exit codes stay what agents script against", () => {
    expect(LANE_SETUP_EXIT).toEqual({ done: 0, failed: 1, unknown: 3, timedOut: 124 });
  });

  it("reads done, failed, running and unknown from a run, for the whole run, the blocking part or one step", () => {
    const backgroundRunning = {
      overallStatus: "running",
      blockingDoneAt: "2026-12-06T10:00:00.000Z",
      steps: [step("dependencies", "completed"), step("setup:a", "running", { phase: "background" }), step("setup:b", "pending", { phase: "background" })],
    };
    expect(laneSetupVerdict(backgroundRunning).state).toBe("running");
    expect(laneSetupVerdict(backgroundRunning, { blockingOnly: true }).state).toBe("done");
    expect(laneSetupVerdict(backgroundRunning, { stepId: "dependencies" }).state).toBe("done");
    expect(laneSetupVerdict(backgroundRunning, { stepId: "a" }).state).toBe("running");

    const failed = { ...backgroundRunning, overallStatus: "failed", steps: [step("dependencies", "completed"), step("setup:a", "failed", { phase: "background", error: "npm ERR!" })] };
    const verdict = laneSetupVerdict(failed);
    expect(verdict.state).toBe("failed");
    expect(verdict.failedStep).toMatchObject({ id: "setup:a", error: "npm ERR!" });
    expect(laneSetupVerdict(failed, { blockingOnly: true }).state).toBe("done");

    expect(laneSetupVerdict({ overallStatus: "completed", steps: [] }).state).toBe("done");
    expect(laneSetupVerdict(null).state).toBe("unknown");
    expect(laneSetupVerdict({ overallStatus: "completed", steps: [step("x", "completed")] }, { stepId: "missing" }).state).toBe("unknown");
    // A run that failed before reaching the step never will: wait --step ends (exit 1), not at its timeout.
    const stoppedEarly = { overallStatus: "failed", steps: [step("setup:a", "failed", { error: "boom" }), step("setup:b", "pending")] };
    expect(laneSetupVerdict(stoppedEarly, { stepId: "b" })).toMatchObject({ state: "failed", failedStep: { id: "setup:a" } });
  });

  it("defaults --lane to the shell's lane (DAEX_LANE_ID is folded into ADE_LANE_ID at start) and parses --timeout durations", () => {
    const saved = process.env.ADE_LANE_ID;
    try {
      process.env.ADE_LANE_ID = "lane-env";
      expect(buildCliPlan(["lanes", "setup", "wait", "--timeout", "2m", "--blocking-only"])).toMatchObject({
        kind: "lane-setup", action: "wait", laneId: "lane-env", timeoutMs: 120_000, blockingOnly: true, stepId: null,
      });
      expect(buildCliPlan(["lanes", "setup", "status"])).toMatchObject({ kind: "lane-setup", action: "status", laneId: "lane-env" });
      expect(buildCliPlan(["lanes", "setup", "wait", "--lane", "lane-flag", "--step", "deps"])).toMatchObject({ laneId: "lane-flag", stepId: "deps" });
    } finally {
      if (saved === undefined) delete process.env.ADE_LANE_ID; else process.env.ADE_LANE_ID = saved;
    }
  });
});

describe("daex secrets exec exit code", () => {
  // Release scripts and agents branch on it (scripts/release-tools/ios-release-lib.sh).
  it("exits with the wrapped command's code in every mode, 124 on timeout, 128+n on a signal", () => {
    for (const mode of [[], ["--json"], ["--text"]]) {
      const plan = buildCliPlan(["secrets", "exec", ...mode, "--", "npm", "test"]);
      if (plan.kind !== "execute" || !plan.exitCodeFromResult) throw new Error("secrets exec must derive its exit code");
      const exit = plan.exitCodeFromResult;
      expect(exit({ exitCode: 0, signal: null, timedOut: false })).toBe(0);
      expect(exit({ exitCode: 3, signal: null, timedOut: false })).toBe(3);
      expect(exit({ domain: "project_secret", action: "exec", result: { exitCode: 7, signal: null, timedOut: false } })).toBe(7);
      expect(exit({ exitCode: null, signal: "SIGTERM", timedOut: true })).toBe(124);
      expect(exit({ exitCode: null, signal: "SIGKILL", timedOut: false })).toBe(128 + os.constants.signals.SIGKILL);
      expect(exit({ exitCode: null, signal: null, timedOut: false })).toBe(1);
    }
  });

  it("refuses any selector it does not know before --, so a typo never injects every secret", () => {
    const stepArgs = (argv: string[]) => {
      const plan = expectExecutePlan(buildCliPlan(argv));
      return (plan.steps[0] as { params: { arguments: { args: Record<string, unknown> } } }).params.arguments.args;
    };
    expect(() => buildCliPlan(["secrets", "exec", "--only", "STRIPE", "--", "npm", "test"])).toThrow(/unknown option --only.*--env/);
    expect(() => buildCliPlan(["secrets", "exec", "STRIPE", "--", "npm", "test"])).toThrow(/unexpected "STRIPE"/);
    expect(() => buildCliPlan(["secrets", "exec", "--env", ",", "--", "npm", "test"])).toThrow(/needs a secret name/);
    // After `--` every word is the command's own, flags included.
    expect(stepArgs(["secrets", "exec", "--env", "A,B", "--name", "C", "--", "node", "--only", "-x"])).toMatchObject({
      command: ["node", "--only", "-x"],
      names: ["A", "B", "C"],
    });
    expect(stepArgs(["secrets", "exec", "--", "npm", "test"])).not.toHaveProperty("names");
    expect(() => buildCliPlan(["secrets", "exec", "--env", "A", "--env=", "--", "npm", "test"])).toThrow(/needs a secret name/);
    // A global value flag must not swallow the selector after it.
    expect(() => parseCliArgs(["secrets", "exec", "--workspace-root", "--env=STRIPE", "--", "node", "app.js"])).toThrow(/--workspace-root needs a value/);
  });

  it("caps --timeout at the brain's 60 minutes and says so", () => {
    const capped = buildCliPlan(["secrets", "exec", "--timeout", "90m", "--", "npm", "test"]);
    expect(capped).toMatchObject({ kind: "execute", progressNotice: expect.stringContaining("60 minutes") });
    expect(JSON.stringify(capped.kind === "execute" ? capped.steps : null)).toContain(`"timeoutMs":${60 * 60_000}`);
    expect(buildCliPlan(["secrets", "exec", "--timeout", "30m", "--", "npm", "test"])).not.toHaveProperty("progressNotice");
  });
});

describe("write commands that publish or destroy", () => {
  it("lands on the issue or PR named, and never reads text, a typo or a missing value as consent or \"remove every label\"", () => {
    const saved = process.env.ADE_LINEAR_ISSUE_IDS;
    process.env.ADE_LINEAR_ISSUE_IDS = "ENG-11";
    try {
      const argsList = (argv: string[]) =>
        (expectExecutePlan(buildCliPlan(argv)).steps[0] as { params: { arguments: { argsList: unknown[] } } }).params.arguments.argsList;
      expect(argsList(["linear", "comment", "ENG-22", "--message", "body", "--allow-public"])).toEqual(["ENG-22", "body", { allowPublic: true }]);
      expect(argsList(["linear", "comment", "done"])).toEqual(["ENG-11", "done"]);
      // After `--` it is text, never consent.
      expect(argsList(["linear", "comment", "--issue-id", "ENG-22", "--", "--allow-public", "is", "a", "flag"])).toEqual(["ENG-22", "--allow-public is a flag"]);
    } finally {
      if (saved === undefined) delete process.env.ADE_LINEAR_ISSUE_IDS; else process.env.ADE_LINEAR_ISSUE_IDS = saved;
    }
    expect(() => buildCliPlan(["prs", "labels", "set", "123", "--lable=feature"])).toThrow(/unknown option --lable=feature/);
    expect(() => buildCliPlan(["prs", "labels", "set", "123"])).toThrow(/--clear/);
    expect(() => buildCliPlan(["prs", "create", "--lane", "l1", "--label", "--draft"])).toThrow(/--label needs a label name/);
    const labelArgs = (argv: string[]) =>
      (expectExecutePlan(buildCliPlan(argv)).steps[0] as { params: { arguments: { args: Record<string, unknown> } } }).params.arguments.args;
    expect(labelArgs(["prs", "labels", "add", "--label", "88", "123"])).toMatchObject({ prId: "123", labels: ["88"] });
    expect(labelArgs(["prs", "labels", "rm", "123", "ready,bug"])).toMatchObject({ prId: "123", labels: ["ready", "bug"] });
    expect(() => buildCliPlan(["prs", "labels", "remove", "123", "--clear"])).toThrow(/--clear/);
    expect(() => buildCliPlan(["prs", "labels", "remove", "123"])).toThrow(/at least one label/);
    expect(labelArgs(["prs", "labels", "set", "123", "--clear"])).toMatchObject({ prId: "123", labels: [] });
    expect(() => buildCliPlan(["prs", "labels", "set", "123", "ready", "--arg-json", "labels=[]"])).toThrow(/not --arg/);
  });
});

describe("shell start option terminator isolation", () => {
  it("does not parse --profile or --provider after -- as DAEX tracked-CLI launch flags", () => {
    const plan = buildCliPlan(["shell", "start", "--wait", "--", "daex", "asc", "profiles", "list", "--profile", "appstore", "--provider", "codex"]);
    expect(plan.kind).toBe("execute");
    if (plan.kind === "execute") {
      expect(plan.label).toBe("shell start");
      const createStep = plan.steps[plan.steps.length - 1]!;
      const params = typeof createStep.params === "function"
        ? createStep.params({ lanes: [{ id: "lane-primary", laneType: "primary" }] })
        : createStep.params;
      expect(params).toMatchObject({
        arguments: {
          domain: "pty",
          action: "create",
          args: expect.objectContaining({
            toolType: "shell",
            startupCommand: "daex asc profiles list --profile appstore --provider codex",
          }),
        },
      });
    }
  });
});
