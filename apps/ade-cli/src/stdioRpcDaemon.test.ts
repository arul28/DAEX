import { spawn, type ChildProcessWithoutNullStreams } from "node:child_process";
import { createHash } from "node:crypto";
import fs from "node:fs";
import net from "node:net";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import { resolveMachineAdeLayout } from "./services/projects/machineLayout";
import { createFileLogger } from "../../desktop/src/main/services/logging/logger";
import { BRAIN_CONNECTION_LOST_CODE } from "../../desktop/src/shared/brainConnectionLoss";
import { ctoBotIdFor, ctoBotScopeFor } from "../../desktop/src/shared/botRegistry";

type JsonRpcResponse = {
  id?: number;
  result?: unknown;
  error?: {
    message?: string;
  };
};

type PendingRequest = {
  resolve: (value: unknown) => void;
  reject: (error: Error) => void;
  timer: ReturnType<typeof setTimeout>;
};

function withTsxNodeOptions(value: string | undefined): string {
  const existing = value?.trim();
  return existing ? `${existing} --import tsx` : "--import tsx";
}

function fileSha256(filePath: string): string {
  return createHash("sha256").update(fs.readFileSync(filePath)).digest("hex");
}

/**
 * Resolve the machine runtime endpoint for a temp `ADE_HOME` exactly the way
 * production does (`resolveMachineRuntimeSocketPath` in cli.ts falls through to
 * this same layout), so daemon-backed tests exercise the real per-platform
 * transport: a Unix domain socket at `<ADE_HOME>/sock/ade.sock` on macOS and
 * Linux, and a per-user named pipe on Windows.
 *
 * Hardcoding `<adeHome>/sock/ade.sock` is not portable. Windows has no Unix
 * domain sockets, so `net` treats a path-style endpoint as a named pipe name
 * there; a filesystem path is not a connectable address and every such test
 * died with `connect ENOENT`. Deriving the endpoint keeps the POSIX value
 * byte-identical — `resolveMachineAdeLayout` returns exactly
 * `path.join(adeHome, "sock", "ade.sock")` off win32 — while giving Windows the
 * address the runtime actually listens on.
 */
/**
 * This process's environment without any `ADE_*` variable. Run inside an ADE
 * chat or terminal, the parent's `ADE_RPC_URL`, `ADE_RPC_SOCKET_PATH`, caller
 * identity and role point the CLI under test at that machine's real brain;
 * each test names the ADE variables it means to set.
 */
function environmentWithoutAde(): NodeJS.ProcessEnv {
  return Object.fromEntries(Object.entries(process.env).filter(([key]) => !key.startsWith("ADE_")));
}

function machineRuntimeSocketPath(adeHome: string): string {
  return resolveMachineAdeLayout({ ...environmentWithoutAde(), ADE_HOME: adeHome }).socketPath;
}

/**
 * Mirrors `LOCAL_RUNTIME_STARTUP_TIMEOUT_MS` in the desktop local runtime pool:
 * a cold Windows daemon start (process spawn + tsx transform + SQLite init) is
 * genuinely slower than on macOS/Linux, so production already waits 30s there
 * against 10s elsewhere. This is a ceiling, not a sleep — a healthy daemon is
 * reachable in a few seconds on every platform — so widening it on Windows only
 * removes a false failure under load.
 */
const RUNTIME_SOCKET_READY_TIMEOUT_MS = process.platform === "win32" ? 30_000 : 20_000;

/**
 * A request that cold-starts the daemon (the first `ade/initialize`) waits for
 * that start as well as its own answer. The start alone may take the time
 * production allows (30s on Windows, 10s elsewhere), so a fixed 15s request
 * guard failed on a slow or busy machine while the daemon was still starting.
 * Each test's own limit grows by the same allowance. These are ceilings, not
 * sleeps: a healthy daemon answers in a few seconds.
 *
 * `ade rpc --stdio` itself gives a daemon it spawned 20s to open its socket
 * (`SPAWNED_RUNTIME_CONNECT_WINDOW_MS` in cli.ts), after its own cold start.
 * A 10s allowance timed out the first `ade/initialize` on Linux while the CLI
 * was still inside that window, so the allowance is never below it.
 */
const SPAWNED_RUNTIME_CONNECT_WINDOW_MS = 20_000;
const COLD_START_ALLOWANCE_MS = Math.max(RUNTIME_SOCKET_READY_TIMEOUT_MS, SPAWNED_RUNTIME_CONNECT_WINDOW_MS);
const REQUEST_TIMEOUT_MS = 15_000 + COLD_START_ALLOWANCE_MS;
const DAEMON_TEST_TIMEOUT_MS = 45_000 + COLD_START_ALLOWANCE_MS;

// Cap concurrent full Node+tsx daemon spawns so 2–4 vCPU CI runners are not
// CPU-starved while still running 2–3x faster than strictly sequential tests.
const MAX_CONCURRENT_DAEMON_TESTS = Math.min(3, Math.max(2, Math.floor(os.cpus().length / 2)));
let activeDaemonTests = 0;
const daemonSlotWaiters: Array<() => void> = [];

async function withDaemonSlot<T>(fn: () => Promise<T>): Promise<T> {
  if (activeDaemonTests >= MAX_CONCURRENT_DAEMON_TESTS) {
    await new Promise<void>((resolve) => daemonSlotWaiters.push(resolve));
  }
  activeDaemonTests += 1;
  try {
    return await fn();
  } finally {
    activeDaemonTests -= 1;
    daemonSlotWaiters.shift()?.();
  }
}

async function getFreeTcpPort(): Promise<number> {
  const server = net.createServer();
  await new Promise<void>((resolve, reject) => {
    server.once("error", reject);
    server.listen(0, "127.0.0.1", () => {
      server.off("error", reject);
      resolve();
    });
  });
  const address = server.address();
  await new Promise<void>((resolve, reject) => {
    server.close((error) => {
      if (error) reject(error);
      else resolve();
    });
  });
  if (!address || typeof address === "string") {
    throw new Error("Unable to allocate a TCP port for test.");
  }
  return address.port;
}

async function waitForConnection(
  label: string,
  connect: () => net.Socket,
  timeoutMs = RUNTIME_SOCKET_READY_TIMEOUT_MS,
): Promise<void> {
  const startedAt = Date.now();
  let lastError: Error | null = null;
  while (Date.now() - startedAt < timeoutMs) {
    try {
      await new Promise<void>((resolve, reject) => {
        const socket = connect();
        const timer = setTimeout(() => {
          socket.destroy();
          reject(new Error(`Timed out connecting to ${label}`));
        }, 500);
        socket.once("connect", () => {
          clearTimeout(timer);
          socket.destroy();
          resolve();
        });
        socket.once("error", (error) => {
          clearTimeout(timer);
          socket.destroy();
          reject(error);
        });
      });
      return;
    } catch (error) {
      lastError = error instanceof Error ? error : new Error(String(error));
      await new Promise((resolve) => setTimeout(resolve, 100));
    }
  }
  throw lastError ?? new Error(`ADE runtime socket did not become available: ${label}`);
}

async function waitForSocket(
  socketPath: string,
  timeoutMs = RUNTIME_SOCKET_READY_TIMEOUT_MS,
): Promise<void> {
  await waitForConnection(socketPath, () => net.createConnection(socketPath), timeoutMs);
}

async function waitForTcpUrl(
  tcpUrl: string,
  timeoutMs = RUNTIME_SOCKET_READY_TIMEOUT_MS,
): Promise<void> {
  const parsed = new URL(tcpUrl);
  const port = Number.parseInt(parsed.port, 10);
  const host = parsed.hostname;
  await waitForConnection(tcpUrl, () => net.createConnection({ host, port }), timeoutMs);
}

function startServeProcess(args: {
  cliPath: string;
  cwd: string;
  env: NodeJS.ProcessEnv;
  socketPath: string;
  extraArgs?: string[];
}): ChildProcessWithoutNullStreams {
  return spawn(
    process.execPath,
    [args.cliPath, "serve", "--socket", args.socketPath, "--no-sync", ...(args.extraArgs ?? [])],
    {
      cwd: args.cwd,
      env: args.env,
      stdio: ["pipe", "pipe", "pipe"],
    },
  );
}

class StdioRpcProcess {
  private nextId = 1;
  private stdout = "";
  private stderr = "";
  private inputClosed = false;
  private outputClosed = false;
  private exited: { code: number | null; signal: NodeJS.Signals | null } | null = null;
  private lastInputWrite: Promise<Error | null> = Promise.resolve(null);
  private readonly pending = new Map<number, PendingRequest>();

  constructor(private readonly child: ChildProcessWithoutNullStreams) {
    child.stdin.on("error", () => undefined);
    child.stdin.once("close", () => {
      this.inputClosed = true;
    });
    child.stdout.on("data", (chunk) => this.handleStdout(chunk.toString("utf8")));
    child.stdout.once("close", () => {
      this.outputClosed = true;
    });
    child.stderr.on("data", (chunk) => {
      this.stderr += chunk.toString("utf8");
    });
    child.once("exit", (code, signal) => {
      this.exited = { code, signal };
      const error = new Error(`ADE stdio RPC process exited before response: code=${code} signal=${signal} stderr=${this.stderr.trim()}`);
      for (const [id, pending] of this.pending) {
        this.pending.delete(id);
        clearTimeout(pending.timer);
        pending.reject(error);
      }
    });
  }

  static start(args: {
    cliPath: string;
    cwd: string;
    env: NodeJS.ProcessEnv;
    flags?: string[];
  }): StdioRpcProcess {
    return new StdioRpcProcess(spawn(process.execPath, [args.cliPath, ...(args.flags ?? []), "rpc", "--stdio"], {
      cwd: args.cwd,
      env: args.env,
      stdio: ["pipe", "pipe", "pipe"],
    }));
  }

  request(method: string, params?: unknown): Promise<unknown> {
    const id = this.nextId++;
    const payload = {
      jsonrpc: "2.0",
      id,
      method,
      ...(params !== undefined ? { params } : {}),
    };

    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pending.delete(id);
        reject(new Error(`Timed out waiting for ${method}. stderr=${this.stderr.trim()}`));
      }, REQUEST_TIMEOUT_MS);
      this.pending.set(id, { resolve, reject, timer });
      this.lastInputWrite = new Promise<Error | null>((resolveWrite) => {
        this.child.stdin.write(`${JSON.stringify(payload)}\n`, "utf8", (error) => {
          resolveWrite(error ?? null);
          if (!error) return;
          this.pending.delete(id);
          clearTimeout(timer);
          reject(error);
        });
      });
    });
  }

  async waitForInputWritten(): Promise<void> {
    const error = await this.lastInputWrite;
    if (error) throw error;
  }

  closeInput(): void {
    this.child.stdin.end();
  }

  private destroyAndWaitClose(
    stream: NodeJS.EventEmitter & { destroy(): unknown },
    isClosed: () => boolean,
  ): Promise<void> {
    if (isClosed()) return Promise.resolve();
    return new Promise((resolve) => {
      stream.once("close", () => resolve());
      stream.destroy();
    });
  }

  /** Closes both pipes, as an ended SSH channel does, waiting for Node stream teardown. */
  async disconnect(): Promise<void> {
    await Promise.all([
      this.destroyAndWaitClose(this.child.stdin, () => this.inputClosed),
      this.destroyAndWaitClose(this.child.stdout, () => this.outputClosed),
    ]);
  }

  /** Closes only the end that reads the answers, waiting for Node's `"close"` event. */
  closeOutput(): Promise<void> {
    return this.destroyAndWaitClose(this.child.stdout, () => this.outputClosed);
  }

  /** The next bytes on stdout, whatever they are. */
  nextOutput(): Promise<string> {
    return new Promise((resolve) => this.child.stdout.once("data", (chunk) => resolve(String(chunk))));
  }

  waitForExit(): Promise<{ code: number | null; signal: NodeJS.Signals | null }> {
    if (this.exited) return Promise.resolve(this.exited);
    return new Promise((resolve, reject) => {
      const onExit = (code: number | null, signal: NodeJS.Signals | null) => {
        clearTimeout(timer);
        resolve({ code, signal });
      };
      const timer = setTimeout(() => {
        this.child.off("exit", onExit);
        reject(new Error(`ADE stdio RPC process did not exit. stderr=${this.stderr.trim()}`));
      }, REQUEST_TIMEOUT_MS);
      timer.unref();
      this.child.once("exit", onExit);
    });
  }

  errorOutput(): string {
    return this.stderr;
  }

  kill(): void {
    try {
      this.child.kill();
    } catch {
      // Best-effort cleanup.
    }
  }

  private handleStdout(chunk: string): void {
    this.stdout += chunk;
    while (true) {
      const newline = this.stdout.indexOf("\n");
      if (newline < 0) return;
      const line = this.stdout.slice(0, newline).trim();
      this.stdout = this.stdout.slice(newline + 1);
      if (!line) continue;
      let parsed: JsonRpcResponse;
      try {
        parsed = JSON.parse(line) as JsonRpcResponse;
      } catch {
        continue;
      }
      if (typeof parsed.id !== "number") continue;
      const pending = this.pending.get(parsed.id);
      if (!pending) continue;
      this.pending.delete(parsed.id);
      clearTimeout(pending.timer);
      if (parsed.error) {
        pending.reject(new Error(parsed.error.message ?? "ADE JSON-RPC request failed."));
      } else {
        pending.resolve(parsed.result);
      }
    }
  }
}

/**
 * A brain that takes connections and answers a request only when the test does,
 * with the desktop's own flags for the relay to it. `onMachineSocket`: it holds
 * the machine's own endpoint instead, where a relay may replace a brain.
 */
async function startHeldBrain(onMachineSocket = false) {
  const packageRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
  const adeHome = fs.mkdtempSync(path.join(os.tmpdir(), "ade-stdio-rpc-held-"));
  const heldSocketPath = process.platform === "win32" ? `\\\\.\\pipe\\${path.basename(adeHome)}` : path.join(adeHome, "held.sock");
  const socketPath = onMachineSocket ? machineRuntimeSocketPath(adeHome) : heldSocketPath;
  if (process.platform !== "win32") fs.mkdirSync(path.dirname(socketPath), { recursive: true });
  type Held = { method: string; params?: Record<string, unknown>; answer: (result: unknown) => void };
  const held: Held[] = [];
  const waiters: Array<(request: Held) => void> = [];
  const sockets = new Set<net.Socket>();
  const server = net.createServer((socket) => {
    sockets.add(socket);
    socket.on("error", () => undefined);
    let buffer = "";
    socket.on("data", (chunk) => {
      buffer += chunk.toString("utf8");
      for (let index = buffer.indexOf("\n"); index >= 0; index = buffer.indexOf("\n")) {
        const message = JSON.parse(buffer.slice(0, index)) as { id?: number; method: string; params?: Record<string, unknown> };
        buffer = buffer.slice(index + 1);
        if (message.id === undefined) continue;
        const request: Held = {
          method: message.method,
          params: message.params,
          answer: (result) => socket.write(`${JSON.stringify({ jsonrpc: "2.0", id: message.id, result })}\n`),
        };
        const waiter = waiters.shift();
        if (waiter) waiter(request);
        else held.push(request);
      }
    });
  });
  await new Promise<void>((resolve) => server.listen(socketPath, resolve));
  return {
    relay: () => StdioRpcProcess.start({
      cliPath: path.join(packageRoot, "src", "cli.ts"),
      cwd: packageRoot,
      env: {
        ...environmentWithoutAde(),
        ADE_HOME: adeHome,
        // No real service is touched, whatever the relay decides about the brain on the machine's endpoint.
        ...(onMachineSocket ? { ADE_DISABLE_RUNTIME_SERVICE_INSTALL: "1" } : { ADE_RUNTIME_SOCKET_PATH: socketPath }),
        NODE_OPTIONS: withTsxNodeOptions(process.env.NODE_OPTIONS),
      },
      flags: [...(onMachineSocket ? [] : ["--socket", socketPath]), "--timeout-ms", "7500000"],
    }),
    /** The next request `relay` sends; fails at once when it exits instead. */
    nextRequest: (relay: StdioRpcProcess): Promise<Held> => {
      const request = held.shift();
      if (request) return Promise.resolve(request);
      return Promise.race([
        new Promise<Held>((resolve) => waiters.push(resolve)),
        relay.waitForExit().then(({ code }) => {
          throw new Error(`The relay exited (${code}) before it asked the brain: ${relay.errorOutput()}`);
        }),
      ]);
    },
    close: () => {
      for (const socket of sockets) socket.destroy();
      server.close();
      fs.rmSync(adeHome, { recursive: true, force: true });
    },
  };
}

describe("ade rpc --stdio daemon bridge", () => {
  it.concurrent("leaves with its caller, but still says when there is no brain", () => withDaemonSlot(async () => {
    const brain = await startHeldBrain();
    const left = brain.relay();
    let unanswered: StdioRpcProcess | null = null;
    try {
      expect((await brain.nextRequest(left)).method).toBe("ade/initialize");
      left.closeInput();
      await expect(left.waitForExit()).resolves.toMatchObject({ code: 0, signal: null });

      brain.close();
      unanswered = brain.relay();
      unanswered.closeInput();
      await expect(unanswered.waitForExit()).resolves.toMatchObject({ code: 1, signal: null });
      expect(unanswered.errorOutput()).toMatch(/ENOENT|ECONNREFUSED/);
    } finally {
      left.kill();
      unanswered?.kill();
      brain.close();
    }
  }), DAEMON_TEST_TIMEOUT_MS);

  // The desktop writes `ade/initialize` as soon as the relay starts, so its
  // input holds a request when its SSH channel ends.
  it.concurrent.each([
    ["while the brain is being reached", false],
    ["while the brain works on it", true],
  ])("leaves with a caller that disconnects after it sent a request: %s", (_label, reached) => withDaemonSlot(async () => {
    const brain = await startHeldBrain();
    const relay = brain.relay();
    try {
      // Exceeds the OS pipe buffer (~64 KB) while staying under RELAY_EARLY_INPUT_MAX_BYTES (8 MB),
      // so `waitForInputWritten()` resolves only after the relay has read stdin and noted `{`.
      const padding = "x".repeat(2 * 1024 * 1024);
      relay.request("ade/initialize", reached ? undefined : { padding }).catch(() => undefined);
      await relay.waitForInputWritten();
      const handshake = await brain.nextRequest(relay);
      expect(handshake.method).toBe("ade/initialize");
      if (reached) {
        handshake.answer({ runtimeInfo: { defaultRole: "cto" } });
        expect((await brain.nextRequest(relay)).method).toBe("ade/initialize");
      }
      await relay.disconnect();
      await expect(relay.waitForExit()).resolves.toMatchObject({ code: 0, signal: null });
    } finally {
      relay.kill();
      brain.close();
    }
  }), DAEMON_TEST_TIMEOUT_MS);

  // Its output is gone and its input is still open, as when the two ends of a
  // closing channel arrive apart: no brain is stopped for it.
  // Retried: on Linux, a program that another test file of this process starts at
  // that moment holds a copy of the closed pipe until it runs, so the caller
  // still looks present. A relay that never looks fails every try.
  it.concurrent("leaves an outdated brain running for a caller that is gone", () => withDaemonSlot(async () => {
    const brain = await startHeldBrain(true);
    const relay = brain.relay();
    try {
      // Exceeds the OS pipe buffer (~64 KB) while staying under RELAY_EARLY_INPUT_MAX_BYTES (8 MB),
      // so `waitForInputWritten()` resolves only after the relay has read stdin and noted `{`,
      // including on Windows where stdin reads run on a libuv thread-pool thread.
      relay.request("ade/initialize", { padding: "x".repeat(2 * 1024 * 1024) }).catch(() => undefined);
      await relay.waitForInputWritten();
      const handshake = await brain.nextRequest(relay);
      await relay.closeOutput();
      // This CLI's own build, but older: the one mismatch a relay repairs by itself.
      const cliEntryPath = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "cli.ts");
      handshake.answer({ runtimeInfo: { defaultRole: "cto", buildHash: "0".repeat(64), cliEntryPath } });
      // A relay that goes on to replace the brain asks it to `shutdown` here.
      await expect(brain.nextRequest(relay)).rejects.toThrow("The relay exited (0)");
    } finally {
      relay.kill();
      brain.close();
    }
  }), { timeout: DAEMON_TEST_TIMEOUT_MS, retry: 2 });

  it.concurrent("answers requests piped in with the input already ended while the brain is still being reached", () => withDaemonSlot(async () => {
    const brain = await startHeldBrain();
    const relay = brain.relay();
    try {
      const initialized = relay.request("ade/initialize");
      initialized.catch(() => undefined);
      // Longer than the relay keeps in memory: the rest waits in the pipe.
      const padding = `é${"x".repeat(9 * 1024 * 1024)}é`;
      const answered = relay.request("projects.list", { padding });
      answered.catch(() => undefined);
      relay.closeInput();
      const handshake = await brain.nextRequest(relay);
      expect(handshake.method).toBe("ade/initialize");
      // The brain is slow, so the relay looks for its caller: only blanks, which JSON allows before a line.
      expect((await relay.nextOutput()).trim()).toBe("");
      const runtimeInfo = { defaultRole: "cto" };
      handshake.answer({ serverInfo: { name: "test" }, capabilities: {}, runtimeInfo });
      const first = await brain.nextRequest(relay);
      expect(first.method).toBe("ade/initialize");
      first.answer({ runtimeInfo });
      const forwarded = await brain.nextRequest(relay);
      expect(forwarded.method).toBe("projects.list");
      expect(forwarded.params?.padding === padding).toBe(true);
      // More than a pipe holds, and the last thing the relay writes before it exits.
      const projects = "x".repeat(4 * 1024 * 1024);
      forwarded.answer(projects);
      await expect(initialized).resolves.toEqual({ runtimeInfo });
      expect(await answered === projects).toBe(true);
      await expect(relay.waitForExit()).resolves.toMatchObject({ code: 0, signal: null });
    } finally {
      relay.kill();
      brain.close();
    }
  }), DAEMON_TEST_TIMEOUT_MS);

  // Skipped on Windows: the second client intermittently could not reach the
  // named pipe (ENOENT) or timed out on initialize, failing on unrelated
  // branches and on main. The Linux job runs this contract, and the daemon
  // tests below still spawn real daemons over Windows named pipes.
  it.skipIf(process.platform === "win32").concurrent("keeps the machine runtime alive after the stdio client exits", () => withDaemonSlot(async () => {
    const packageRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
    const cliPath = path.join(packageRoot, "src", "cli.ts");
    const adeHome = fs.mkdtempSync(path.join(os.tmpdir(), "ade-stdio-rpc-"));
    const projectRoot = fs.realpathSync.native(
      fs.mkdtempSync(path.join(os.tmpdir(), "ade-stdio-rpc-project-")),
    );
    const expectedProjectRoot = projectRoot;
    const socketPath = machineRuntimeSocketPath(adeHome);
    const env = {
      ...environmentWithoutAde(),
      ADE_HOME: adeHome,
      ADE_RUNTIME_SOCKET_PATH: socketPath,
      NODE_OPTIONS: withTsxNodeOptions(process.env.NODE_OPTIONS),
    };

    let first: StdioRpcProcess | null = null;
    let second: StdioRpcProcess | null = null;
    try {
      first = StdioRpcProcess.start({ cliPath, cwd: packageRoot, env });
      const initialize = await first.request("ade/initialize", {
        protocolVersion: "2025-06-18",
        clientName: "stdio-daemon-test-1",
        identity: { role: "external", callerId: "stdio-daemon-test-1" },
      });
      const project = await first.request("projects.add", { rootPath: projectRoot });

      first.closeInput();
      await expect(first.waitForExit()).resolves.toMatchObject({ code: 0, signal: null });

      second = StdioRpcProcess.start({ cliPath, cwd: packageRoot, env });
      await second.request("ade/initialize", {
        protocolVersion: "2025-06-18",
        clientName: "stdio-daemon-test-2",
        identity: { role: "external", callerId: "stdio-daemon-test-2" },
      });
      const persisted = await second.request("projects.list");

      expect(initialize).toMatchObject({
        runtimeInfo: {
          multiProject: true,
        },
      });
      expect(project).toMatchObject({
        rootPath: expectedProjectRoot,
      });
      expect(Array.isArray(persisted)).toBe(true);
      expect((persisted as Array<{ projectId?: string }>)).toContainEqual(
        expect.objectContaining({
          projectId: (project as { projectId: string }).projectId,
        }),
      );

      await expect(second.request("shutdown")).resolves.toEqual({});
      second.closeInput();
      await expect(second.waitForExit()).resolves.toMatchObject({ code: 0, signal: null });
    } finally {
      first?.kill();
      second?.kill();
    }
  }), DAEMON_TEST_TIMEOUT_MS);

  it.concurrent("restarts a same-version daemon when its build hash is stale", () => withDaemonSlot(async () => {
    const packageRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
    const cliPath = path.join(packageRoot, "src", "cli.ts");
    const adeHome = fs.mkdtempSync(path.join(os.tmpdir(), "ade-stdio-rpc-build-"));
    const socketPath = machineRuntimeSocketPath(adeHome);
    const baseEnv = {
      ...environmentWithoutAde(),
      ADE_HOME: adeHome,
      ADE_RUNTIME_SOCKET_PATH: socketPath,
      NODE_OPTIONS: withTsxNodeOptions(process.env.NODE_OPTIONS),
      ADE_CLI_VERSION: "2.0.0",
    };
    const oldDaemon = startServeProcess({
      cliPath,
      cwd: packageRoot,
      env: {
        ...baseEnv,
        ADE_RUNTIME_BUILD_HASH: "old-build",
      },
      socketPath,
    });

    let proxy: StdioRpcProcess | null = null;
    try {
      await waitForSocket(socketPath);

      proxy = StdioRpcProcess.start({
        cliPath,
        cwd: packageRoot,
        env: baseEnv,
      });
      const initialize = await proxy.request("ade/initialize", {
        protocolVersion: "2025-06-18",
        clientName: "stdio-daemon-build-test",
        identity: { role: "external", callerId: "stdio-daemon-build-test" },
      });

      expect(initialize).toMatchObject({
        runtimeInfo: {
          version: "2.0.0",
          multiProject: true,
        },
      });
      expect(
        (initialize as { runtimeInfo?: { buildHash?: string | null } }).runtimeInfo?.buildHash,
      ).toBeTruthy();
      expect(
        (initialize as { runtimeInfo?: { buildHash?: string | null } }).runtimeInfo?.buildHash,
      ).not.toBe("old-build");

      await expect(proxy.request("shutdown")).resolves.toEqual({});
      proxy.closeInput();
      await expect(proxy.waitForExit()).resolves.toMatchObject({ code: 0, signal: null });
    } finally {
      proxy?.kill();
      if (!oldDaemon.killed) oldDaemon.kill();
    }
  }), DAEMON_TEST_TIMEOUT_MS);

  it.concurrent("accepts a compatible TCP daemon and computes a build hash when none is advertised", () => withDaemonSlot(async () => {
    const packageRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
    const cliPath = path.join(packageRoot, "src", "cli.ts");
    const adeHome = fs.mkdtempSync(path.join(os.tmpdir(), "ade-stdio-rpc-tcp-build-"));
    const socketPath = machineRuntimeSocketPath(adeHome);
    const tcpPort = await getFreeTcpPort();
    const tcpUrl = `tcp://127.0.0.1:${tcpPort}`;
    const baseEnv = {
      ...environmentWithoutAde(),
      ADE_HOME: adeHome,
      NODE_OPTIONS: withTsxNodeOptions(process.env.NODE_OPTIONS),
      ADE_CLI_VERSION: "2.0.0",
      ADE_RUNTIME_BUILD_HASH: "",
    };
    const tcpDaemon = startServeProcess({
      cliPath,
      cwd: packageRoot,
      env: baseEnv,
      socketPath,
      extraArgs: ["--port", String(tcpPort)],
    });

    let proxy: StdioRpcProcess | null = null;
    try {
      await Promise.all([waitForSocket(socketPath), waitForTcpUrl(tcpUrl)]);

      proxy = StdioRpcProcess.start({
        cliPath,
        cwd: packageRoot,
        env: {
          ...baseEnv,
          ADE_RUNTIME_SOCKET_PATH: tcpUrl,
        },
      });
      const initialize = await proxy.request("ade/initialize", {
        protocolVersion: "2025-06-18",
        clientName: "stdio-daemon-tcp-build-test",
        identity: { role: "external", callerId: "stdio-daemon-tcp-build-test" },
      });

      expect(initialize).toMatchObject({
        runtimeInfo: {
          version: "2.0.0",
          multiProject: true,
          pid: tcpDaemon.pid,
        },
      });
      // With no env-advertised build hash, the daemon computes a sha256 of its
      // own entrypoint, so buildHash is a truthy string rather than null.
      expect(
        (initialize as { runtimeInfo?: { buildHash?: string | null } }).runtimeInfo?.buildHash,
      ).toBeTruthy();

      await expect(proxy.request("shutdown")).resolves.toEqual({});
      proxy.closeInput();
      await expect(proxy.waitForExit()).resolves.toMatchObject({ code: 0, signal: null });
    } finally {
      proxy?.kill();
      if (!tcpDaemon.killed) tcpDaemon.kill();
    }
  }), DAEMON_TEST_TIMEOUT_MS);

  it.concurrent("keeps a compatible cto daemon when the proxy requests an agent role", () => withDaemonSlot(async () => {
    const packageRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
    const cliPath = path.join(packageRoot, "src", "cli.ts");
    const adeHome = fs.mkdtempSync(path.join(os.tmpdir(), "ade-stdio-rpc-role-"));
    const socketPath = machineRuntimeSocketPath(adeHome);
    const baseEnv = {
      ...environmentWithoutAde(),
      ADE_HOME: adeHome,
      ADE_RUNTIME_SOCKET_PATH: socketPath,
      NODE_OPTIONS: withTsxNodeOptions(process.env.NODE_OPTIONS),
      ADE_CLI_VERSION: "2.0.0",
    };
    const oldDaemon = startServeProcess({
      cliPath,
      cwd: packageRoot,
      env: {
        ...baseEnv,
        ADE_DEFAULT_ROLE: "cto",
        ADE_RUNTIME_BUILD_HASH: fileSha256(cliPath),
      },
      socketPath,
    });

    let proxy: StdioRpcProcess | null = null;
    try {
      await waitForSocket(socketPath);

      proxy = StdioRpcProcess.start({
        cliPath,
        cwd: packageRoot,
        env: {
          ...baseEnv,
          ADE_DEFAULT_ROLE: "agent",
        },
      });
      const initialize = await proxy.request("ade/initialize", {
        protocolVersion: "2025-06-18",
        clientName: "stdio-daemon-role-test",
        identity: { role: "external", callerId: "stdio-daemon-role-test" },
      });

      expect(initialize).toMatchObject({
        runtimeInfo: {
          version: "2.0.0",
          defaultRole: "cto",
          multiProject: true,
        },
      });
      expect((initialize as { runtimeInfo?: { pid?: number | null } }).runtimeInfo?.pid).toBe(oldDaemon.pid);

      await expect(proxy.request("shutdown")).resolves.toEqual({});
      proxy.closeInput();
      await expect(proxy.waitForExit()).resolves.toMatchObject({ code: 0, signal: null });
    } finally {
      proxy?.kill();
      if (!oldDaemon.killed) oldDaemon.kill();
    }
  }), DAEMON_TEST_TIMEOUT_MS);

  it.concurrent("does not replace a real daemon when the bridging CLI has only the placeholder version", () => withDaemonSlot(async () => {
    const packageRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
    const cliPath = path.join(packageRoot, "src", "cli.ts");
    const adeHome = fs.mkdtempSync(path.join(os.tmpdir(), "ade-stdio-rpc-placeholder-version-"));
    const socketPath = machineRuntimeSocketPath(adeHome);
    const baseEnv = {
      ...environmentWithoutAde(),
      ADE_HOME: adeHome,
      ADE_RUNTIME_SOCKET_PATH: socketPath,
      NODE_OPTIONS: withTsxNodeOptions(process.env.NODE_OPTIONS),
    };
    const realDaemon = startServeProcess({
      cliPath,
      cwd: packageRoot,
      env: {
        ...baseEnv,
        ADE_CLI_VERSION: "2.0.0",
      },
      socketPath,
    });

    let proxy: StdioRpcProcess | null = null;
    try {
      await waitForSocket(socketPath);

      const placeholderEnv: NodeJS.ProcessEnv = { ...baseEnv };
      delete placeholderEnv.ADE_CLI_VERSION;
      proxy = StdioRpcProcess.start({
        cliPath,
        cwd: packageRoot,
        env: placeholderEnv,
      });
      const initialize = await proxy.request("ade/initialize", {
        protocolVersion: "2025-06-18",
        clientName: "stdio-daemon-placeholder-version-test",
        identity: { role: "external", callerId: "stdio-daemon-placeholder-version-test" },
      });

      expect(initialize).toMatchObject({
        runtimeInfo: {
          version: "2.0.0",
          multiProject: true,
        },
      });

      await expect(proxy.request("shutdown")).resolves.toEqual({});
      proxy.closeInput();
      await expect(proxy.waitForExit()).resolves.toMatchObject({ code: 0, signal: null });
    } finally {
      proxy?.kill();
      if (!realDaemon.killed) realDaemon.kill();
    }
  }), DAEMON_TEST_TIMEOUT_MS);

  it.concurrent("restarts an incompatible-role daemon even when the proxy has only the placeholder version", () => withDaemonSlot(async () => {
    const packageRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
    const cliPath = path.join(packageRoot, "src", "cli.ts");
    const adeHome = fs.mkdtempSync(path.join(os.tmpdir(), "ade-stdio-rpc-placeholder-role-"));
    const socketPath = machineRuntimeSocketPath(adeHome);
    const baseEnv = {
      ...environmentWithoutAde(),
      ADE_HOME: adeHome,
      ADE_RUNTIME_SOCKET_PATH: socketPath,
      NODE_OPTIONS: withTsxNodeOptions(process.env.NODE_OPTIONS),
    };
    const realDaemon = startServeProcess({
      cliPath,
      cwd: packageRoot,
      env: {
        ...baseEnv,
        ADE_CLI_VERSION: "2.0.0",
        ADE_DEFAULT_ROLE: "agent",
      },
      socketPath,
    });

    let proxy: StdioRpcProcess | null = null;
    try {
      await waitForSocket(socketPath);

      const placeholderEnv: NodeJS.ProcessEnv = {
        ...baseEnv,
        ADE_DEFAULT_ROLE: "cto",
      };
      delete placeholderEnv.ADE_CLI_VERSION;
      proxy = StdioRpcProcess.start({
        cliPath,
        cwd: packageRoot,
        env: placeholderEnv,
      });
      const initialize = await proxy.request("ade/initialize", {
        protocolVersion: "2025-06-18",
        clientName: "stdio-daemon-placeholder-role-test",
        identity: { role: "external", callerId: "stdio-daemon-placeholder-role-test" },
      });

      expect(initialize).toMatchObject({
        runtimeInfo: {
          defaultRole: "cto",
          multiProject: true,
        },
      });
      expect((initialize as { runtimeInfo?: { pid?: number | null } }).runtimeInfo?.pid).not.toBe(realDaemon.pid);

      await expect(proxy.request("shutdown")).resolves.toEqual({});
      proxy.closeInput();
      await expect(proxy.waitForExit()).resolves.toMatchObject({ code: 0, signal: null });
    } finally {
      proxy?.kill();
      if (!realDaemon.killed) realDaemon.kill();
    }
  }), DAEMON_TEST_TIMEOUT_MS);

/**
   * The brain looks for scouts homed on this machine while it starts. A throw
   * there once kept every machine with a newly homed project scout offline
   * (1.2.138-beta.40), so this is a real start with that account data cached.
   */
  it.concurrent("starts with its scouts when a project's scout was just homed on this machine", () => withDaemonSlot(async () => {
    const packageRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
    const adeHome = fs.mkdtempSync(path.join(os.tmpdir(), "ade-scout-start-"));
    const origin = "https://github.com/example-org/repro.git";
    const botId = ctoBotIdFor(ctoBotScopeFor({ origin })!);
    const deviceId = "11111111-1111-4111-8111-111111111111";
    const at = new Date().toISOString();
    const rows = {
      bot: { v: 1, id: botId, kind: "cto", name: "Repro CTO", look: { animal: "fox", color: "violet", skin: "natural" }, createdAt: at, createdBy: { kind: "person" } },
      project: { origin, name: "repro" },
      home: { kind: "machine", deviceId, name: "This computer", hostname: null, chosenAt: at },
    };
    const settings = Object.fromEntries(Object.entries(rows).map(([part, value]) => [
      `all\u0000bots.${part}.${botId}`,
      { value, updatedAt: at, changedAt: at, writerDeviceId: deviceId },
    ]));
    const layout = resolveMachineAdeLayout({ ...environmentWithoutAde(), ADE_HOME: adeHome });
    fs.mkdirSync(layout.secretsDir, { recursive: true });
    fs.writeFileSync(path.join(layout.secretsDir, "sync-device-id"), deviceId);
    fs.writeFileSync(path.join(adeHome, "projects.json"), JSON.stringify({
      version: 1,
      projects: [{ projectId: "project_repro", rootPath: adeHome, displayName: "repro", gitOriginUrl: origin, addedAt: 1, lastOpenedAt: 1 }],
    }));
    // A dev brain's account stores are in a folder named by its own pid, so it seeds them as it starts.
    const cache = JSON.stringify({ version: 1, seqCounter: 1, accountUserId: null, cursor: null, pending: [], settings });
    const seed = path.join(adeHome, "seed.cjs");
    fs.writeFileSync(seed, `
      if (process.argv.includes("serve")) {
        const dir = require("node:path").join(${JSON.stringify(adeHome)}, "dev-account-stores", String(process.pid));
        require("node:fs").mkdirSync(dir, { recursive: true });
        require("node:fs").writeFileSync(require("node:path").join(dir, "account-settings.json"), ${JSON.stringify(cache)});
      }`);
    const child = startServeProcess({
      cliPath: path.join(packageRoot, "src", "cli.ts"),
      cwd: packageRoot,
      socketPath: layout.socketPath,
      env: {
        ...environmentWithoutAde(),
        ADE_HOME: adeHome,
        ADE_DEFAULT_ROLE: "cto",
        ADE_DEV_ACCOUNT_STORES: "1",
        NODE_OPTIONS: withTsxNodeOptions(`--require ${JSON.stringify(seed)}`),
      },
    });
    let stderr = "";
    child.stderr.on("data", (chunk) => { stderr += chunk.toString("utf8"); });
    try {
      const exited = new Promise<never>((_resolve, reject) => {
        child.once("exit", (code) => reject(new Error(`The brain exited with ${code}. stderr=${stderr}`)));
      });
      exited.catch(() => {});
      await Promise.race([waitForSocket(layout.socketPath), exited]);
      // Up, and not by leaving its scouts out, or this one scout (the fallbacks when they can't start).
      expect(stderr).not.toMatch(/bots\.(start|left_computer_resolve)_failed/);
    } finally {
      child.kill();
    }
  }), DAEMON_TEST_TIMEOUT_MS);

    /**
   * A remote desktop reaches a machine's brain only through this proxy
   * (`ade --socket … rpc --stdio` over SSH). The brain's typed answers cross
   * it whole, and a brain that drops the socket under pending calls reads as
   * a lost connection, with structured facts about why and no free text.
   */
  it.skipIf(process.platform === "win32")("passes the brain's typed errors through, and names a dropped brain socket", async () => {
    const packageRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
    const cliPath = path.join(packageRoot, "src", "cli.ts");
    const adeHome = fs.mkdtempSync(path.join(os.tmpdir(), "ade-stdio-rpc-errors-"));
    // TCP, so the brain can reset the connection the way a crashed process's
    // socket does; the proxy treats both transports the same.
    const port = await getFreeTcpPort();
    const socketPath = `tcp://127.0.0.1:${port}`;
    const brainSockets = new Set<net.Socket>();
    const heldIds: unknown[] = [];
    // The brain the relay talks to "dies": its pid is one that has exited, and
    // its log's last lines say why. Their message text (with a path) must not cross.
    const exited = spawn(process.execPath, ["-e", ""]);
    await new Promise((resolve) => exited.once("exit", resolve));
    const deadBrainPid = exited.pid!;
    const runtimeDir = resolveMachineAdeLayout({ ...environmentWithoutAde(), ADE_HOME: adeHome }).runtimeDir;
    fs.mkdirSync(runtimeDir, { recursive: true });
    // Written by the file logger the brain's logger wraps (`createBrainLogger`
    // adds only a stderr copy), so the lines have the shape a real brain
    // writes. Its own level, whatever ADE_LOG_LEVEL this test runs under, and
    // `flushSync` so the lines are on disk before the relay reads them.
    const inheritedLogLevel = process.env.ADE_LOG_LEVEL;
    process.env.ADE_LOG_LEVEL = "info";
    const brainLog = createFileLogger(path.join(runtimeDir, "brain.jsonl"));
    if (inheritedLogLevel === undefined) delete process.env.ADE_LOG_LEVEL;
    else process.env.ADE_LOG_LEVEL = inheritedLogLevel;
    brainLog.info("brain.started");
    brainLog.error("process.uncaught_exception", {
      err: Object.assign(new Error("ENOSPC: no space left on device, write '/home/tiger/.ade/ade.db-wal'"), { code: "ENOSPC" }),
    });
    expect(brainLog.flushSync, "the file logger writes queued lines synchronously").toBeTypeOf("function");
    brainLog.flushSync!();
    const brain = net.createServer((socket) => {
      brainSockets.add(socket);
      let buffer = "";
      socket.on("data", (chunk) => {
        buffer += chunk.toString("utf8");
        for (let newline = buffer.indexOf("\n"); newline >= 0; newline = buffer.indexOf("\n")) {
          const line = buffer.slice(0, newline).trim();
          buffer = buffer.slice(newline + 1);
          if (!line) continue;
          const request = JSON.parse(line) as { id?: unknown; method?: string };
          if (request.id === undefined) continue;
          const reply = (body: Record<string, unknown>) =>
            socket.write(`${JSON.stringify({ jsonrpc: "2.0", id: request.id, ...body })}\n`);
          if (request.method === "ade/initialize") {
            reply({ result: { runtimeInfo: { version: "2.0.0", multiProject: true, pid: deadBrainPid, defaultRole: "cto" } } });
          } else if (request.method === "typed") {
            reply({ error: { code: -32010, message: "Not allowed here.", data: { code: "policy" }, expected: "user" } });
          } else {
            heldIds.push(request.id);
            if (heldIds.length === 3) socket.resetAndDestroy();
          }
        }
      });
      socket.on("error", () => {});
    });
    await new Promise<void>((resolve) => brain.listen(port, "127.0.0.1", resolve));
    const child = spawn(process.execPath, [cliPath, "--socket", socketPath, "rpc", "--stdio"], {
      cwd: packageRoot,
      env: { ...environmentWithoutAde(), ADE_HOME: adeHome, ADE_RUNTIME_SOCKET_PATH: socketPath, ADE_CLI_VERSION: "2.0.0", ADE_DEFAULT_ROLE: "cto", NODE_OPTIONS: withTsxNodeOptions(process.env.NODE_OPTIONS) },
      stdio: ["pipe", "pipe", "pipe"],
    });
    const replies = new Map<number, { result?: unknown; error?: { code?: number; message?: string; data?: unknown; expected?: unknown } }>();
    let stdout = "";
    let stderr = "";
    child.stderr.on("data", (chunk) => { stderr += chunk.toString("utf8"); });
    const replied = (id: number) => new Promise<void>((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error(`No reply to ${id}. stderr=${stderr}`)), REQUEST_TIMEOUT_MS);
      const check = () => {
        if (!replies.has(id)) return;
        clearTimeout(timer);
        child.stdout.off("data", check);
        resolve();
      };
      child.stdout.on("data", check);
      check();
    });
    child.stdout.on("data", (chunk) => {
      stdout += chunk.toString("utf8");
      for (let newline = stdout.indexOf("\n"); newline >= 0; newline = stdout.indexOf("\n")) {
        const line = stdout.slice(0, newline).trim();
        stdout = stdout.slice(newline + 1);
        if (!line) continue;
        const parsed = JSON.parse(line) as { id?: number };
        if (typeof parsed.id === "number") replies.set(parsed.id, parsed as never);
      }
    });
    const send = (id: number, method: string) =>
      child.stdin.write(`${JSON.stringify({ jsonrpc: "2.0", id, method, params: {} })}\n`);
    try {
      send(1, "ade/initialize");
      await replied(1);
      send(2, "typed");
      await replied(2);
      expect(replies.get(2)?.error).toEqual({
        code: -32010,
        message: "Not allowed here.",
        data: { code: "policy" },
        expected: "user",
      });

      for (const id of [3, 4, 5]) send(id, "ade/actions/call");
      await Promise.all([replied(3), replied(4), replied(5)]);
      for (const id of [3, 4, 5]) {
        const error = replies.get(id)?.error;
        expect(error?.data).toEqual({
          code: BRAIN_CONNECTION_LOST_CODE,
          socketError: "ECONNRESET",
          brainState: "exited",
          heartbeatAgeSec: null,
          brainLogTail: [
            { level: "info", event: "brain.started" },
            { level: "error", event: "process.uncaught_exception", code: "ENOSPC" },
          ],
        });
        expect(JSON.stringify(error)).not.toContain("/home/tiger");
      }
    } finally {
      child.kill();
      for (const socket of brainSockets) socket.destroy();
      brain.close();
    }
  }, DAEMON_TEST_TIMEOUT_MS);
});
