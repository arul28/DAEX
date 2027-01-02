import net from "node:net";

/**
 * Cooperative shutdown for a live ADE brain, over the brain's own JSON-RPC
 * endpoint.
 *
 * `process.kill(pid, "SIGTERM")` is a POSIX concept. libuv maps every Windows
 * "signal" except `0` onto `TerminateProcess`, so the target's
 * `process.once("SIGTERM", ...)` handler NEVER runs -- measured on Windows 11
 * 26200, the target was gone in ~19ms with no handler output. Everything the
 * brain does on an orderly exit (flushing SQLite/CRDT state, tearing down
 * sockets, releasing the sync-host singleton lock) is skipped, and the next
 * start then has to recover from a lock whose owner was never given the chance
 * to release it.
 *
 * The orderly path is already exposed on the wire: `multiProjectRpcServer`'s
 * `shutdown` method invokes the SAME `finish()` that `cli.ts` registers as the
 * SIGTERM handler. So on Windows we ask over that channel instead of shooting
 * the process, and the caller escalates to `taskkill /F` only when the brain
 * does not go away inside the grace window.
 *
 * After `ade/initialize`, the pid from `runtime/info` is compared with the
 * pid we intend to stop. A pid scraped out of a port diagnosis or a supervisor
 * pid record can have been recycled, and the endpoint may be served by a
 * different brain entirely -- no pid match, no shutdown request.
 */

export type RuntimeShutdownRequestResult =
  | { requested: true }
  | { requested: false; reason: string };

const INITIALIZE_ID = 1;
const RUNTIME_INFO_ID = 2;
const SHUTDOWN_ID = 3;

export type RuntimeInfoProbeResult =
  | { ok: true; pid: number; version: string | null; buildHash: string | null }
  | { ok: false; reason: string };

type JsonRpcMessage = { id?: unknown; result?: unknown; error?: unknown };

function asRecord(value: unknown): Record<string, unknown> | null {
  return value !== null && typeof value === "object" && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : null;
}

function parsePositivePid(value: unknown): number | null {
  if (typeof value === "number") {
    return Number.isInteger(value) && value > 0 ? value : null;
  }
  if (typeof value === "string" && /^\d+$/.test(value)) {
    const parsed = Number(value);
    return Number.isSafeInteger(parsed) && parsed > 0 ? parsed : null;
  }
  return null;
}

async function runLocalRuntimeRpc<T>(args: {
  socketPath: string;
  timeoutMs?: number;
  connect?: (socketPath: string) => net.Socket;
  emptyEndpointReason: string;
  timeoutReason: (timeoutMs: number) => string;
  onError: (reason: string) => T;
  onClose: () => T;
  onMessage: (
    message: JsonRpcMessage,
    controls: { send: (id: number, method: string) => void; finish: (result: T) => void },
  ) => void;
}): Promise<T> {
  const socketPath = args.socketPath?.trim() ?? "";
  if (!socketPath) {
    return args.onError(args.emptyEndpointReason);
  }
  // A `tcp://` endpoint carries an auth token in its URL and is served by a
  // remote/proxied runtime, not by a local brain on this machine.
  if (socketPath.startsWith("tcp://")) {
    return args.onError("runtime endpoint is not a local socket");
  }
  const timeoutMs = Math.max(250, Math.floor(args.timeoutMs ?? 2_000));
  const connect = args.connect ?? ((target: string) => net.createConnection({ path: target }));

  let socket: net.Socket;
  try {
    socket = connect(socketPath);
  } catch {
    return args.onError("runtime endpoint connection failed");
  }

  return await new Promise<T>((resolve) => {
    let settled = false;
    let initialized = false;
    let buffer = "";
    const finish = (result: T): void => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      try { socket.destroy(); } catch { /* already gone */ }
      resolve(result);
    };
    // Deliberately NOT unref'd: the caller awaits this promise, so a standalone
    // CLI must stay alive until the handshake resolves one way or the other.
    const timer = setTimeout(() => {
      finish(args.onError(args.timeoutReason(timeoutMs)));
    }, timeoutMs);
    const send = (id: number, method: string, params?: Record<string, unknown>): void => {
      if (settled) return;
      socket.write(`${JSON.stringify({ jsonrpc: "2.0", id, method, params })}\n`, "utf8");
    };
    socket.on("error", () => {
      finish(args.onError("runtime endpoint socket error"));
    });
    socket.on("close", () => {
      finish(args.onClose());
    });
    socket.once("connect", () => {
      // Each local connection starts uninitialized. Keep all requests on this
      // socket under the original deadline, without registering a desktop.
      send(INITIALIZE_ID, "ade/initialize", { clientInfo: { name: "ade-service-manager" } });
    });
    socket.on("data", (chunk: Buffer) => {
      if (settled) return;
      buffer += chunk.toString("utf8");
      for (;;) {
        const newline = buffer.indexOf("\n");
        if (newline < 0) break;
        const line = buffer.slice(0, newline).trim();
        buffer = buffer.slice(newline + 1);
        if (!line) continue;
        let parsed: unknown;
        try {
          parsed = JSON.parse(line);
        } catch {
          // The endpoint also emits notifications; an unreadable frame is
          // never a reason to abandon the handshake.
          continue;
        }
        const message = asRecord(parsed) as JsonRpcMessage | null;
        if (!message) continue;
        if (!initialized) {
          if (message.id !== INITIALIZE_ID) continue;
          if (message.error != null || !asRecord(message.result)) {
            finish(args.onError("runtime initialization failed"));
            return;
          }
          initialized = true;
          send(RUNTIME_INFO_ID, "runtime/info");
          continue;
        }
        args.onMessage(message, { send, finish });
        if (settled) return;
      }
    });
  });
}

/**
 * Probes a local ADE brain endpoint with `runtime/info` and returns the live
 * PID, version, and buildHash (active Brain layerId when running a signed
 * layer). Used on Windows after a fast-layer Brain swap to verify the
 * replacement Brain booted cleanly and answers health pings.
 */
export async function probeAdeRuntimeInfo(args: {
  socketPath: string;
  timeoutMs?: number;
  connect?: (socketPath: string) => net.Socket;
}): Promise<RuntimeInfoProbeResult> {
  return await runLocalRuntimeRpc<RuntimeInfoProbeResult>({
    socketPath: args.socketPath,
    timeoutMs: args.timeoutMs,
    connect: args.connect,
    emptyEndpointReason: "no runtime endpoint is known",
    timeoutReason: (timeoutMs) => `runtime/info timed out after ${timeoutMs}ms`,
    onError: (reason) => ({ ok: false, reason }),
    onClose: () => ({ ok: false, reason: "runtime endpoint closed before answering runtime/info" }),
    onMessage: (message, { finish }) => {
      if (message.id !== RUNTIME_INFO_ID) return;
      if (message.error != null) {
        finish({ ok: false, reason: "runtime/info failed" });
        return;
      }
      const result = asRecord(message.result);
      const pid = parsePositivePid(result?.pid);
      if (pid === null) {
        finish({ ok: false, reason: "runtime/info did not include a valid pid" });
        return;
      }
      finish({
        ok: true,
        pid,
        version: typeof result?.version === "string" ? result.version : null,
        buildHash: typeof result?.buildHash === "string" ? result.buildHash : null,
      });
    },
  });
}

export async function requestAdeRuntimeShutdown(args: {
  pid: number;
  socketPath: string;
  timeoutMs?: number;
  /** Injectable transport so the handshake can be tested without a live brain. */
  connect?: (socketPath: string) => net.Socket;
}): Promise<RuntimeShutdownRequestResult> {
  if (!Number.isInteger(args.pid) || args.pid <= 0) {
    return { requested: false, reason: "invalid target pid" };
  }
  let stage: "identifying" | "stopping" = "identifying";
  return await runLocalRuntimeRpc<RuntimeShutdownRequestResult>({
    socketPath: args.socketPath,
    timeoutMs: args.timeoutMs,
    connect: args.connect,
    emptyEndpointReason: "no runtime endpoint is known for this process",
    timeoutReason: (timeoutMs) => `the runtime endpoint did not answer within ${timeoutMs}ms`,
    onError: (reason) => ({ requested: false, reason }),
    onClose: () => (
      // Once the request is out, a close IS the acknowledgement: `finish()` on
      // the brain's side tears down its listening socket, and that teardown
      // races the JSON-RPC response back to us. Reading it as a refusal sends
      // the caller straight to `taskkill /F` and cuts short the very flush this
      // path exists to allow. Before the request goes out it means the opposite
      // -- the endpoint hung up without ever being asked.
      stage === "stopping"
        ? { requested: true }
        : { requested: false, reason: "the runtime endpoint closed before it could be asked to stop" }
    ),
    onMessage: (message, { send, finish }) => {
      if (message.id === RUNTIME_INFO_ID && stage === "identifying") {
        if (message.error != null) {
          finish({ requested: false, reason: "runtime/info failed" });
          return;
        }
        const result = asRecord(message.result);
        const reportedPid = parsePositivePid(result?.pid);
        if (reportedPid === null || reportedPid !== args.pid) {
          finish({
            requested: false,
            reason: reportedPid === null ? "runtime/info did not include a valid pid" : "runtime endpoint pid mismatch",
          });
          return;
        }
        stage = "stopping";
        send(SHUTDOWN_ID, "shutdown");
        return;
      }
      if (message.id === SHUTDOWN_ID && stage === "stopping") {
        finish(
          message.error != null
            ? { requested: false, reason: "the runtime refused the shutdown request" }
            : { requested: true },
        );
      }
    },
  });
}
