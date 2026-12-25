import path from "node:path";
import { JsonRpcClient, JsonRpcResponseError, RpcRequestTimeoutError } from "../../lib/jsonRpcClient";
import type { Logger } from "../../../../desktop/src/main/services/logging/logger";
import { normalizeBrowserUrl } from "../../../../desktop/src/main/services/builtInBrowser/builtInBrowserNavigation";
import { MAX_HANDOFF_TIMEOUT_MS } from "../../../../desktop/src/main/services/builtInBrowser/builtInBrowserHandoff";
import { DEMO_RECORDING_STOP_TIMEOUT_MS } from "../../../../desktop/src/shared/demoVideo/demoContract";
import {
  ELEVATED_DESKTOP_MESSAGE,
  ELEVATED_DESKTOP_TITLE,
  MAX_BROWSER_WAIT_TIMEOUT_MS,
} from "../../../../desktop/src/shared/types/builtInBrowser";
import { BUILT_IN_BROWSER_RUNTIME_STATUS_METHOD } from "../../../../desktop/src/shared/types/builtInBrowserRuntimeStatus";
import {
  isBuiltInBrowserBridgeServedMethod,
  isBuiltInBrowserDesktopBridgeMethod,
  type BuiltInBrowserDesktopBridgeClient,
} from "./desktopBridgeMethods";
import { desktopBridgeSocketMissing } from "./desktopBridgeConnection";
import { BRAND } from "../../../../desktop/src/shared/brand";
import { markExpected } from "../../../../desktop/src/shared/expectedError";

/**
 * Proxy `built_in_browser` service used by the runtime daemon.
 *
 * The real `BuiltInBrowserService` lives in the desktop's Electron main
 * process because it owns the browser pane's `WebContentsView`. The runtime
 * daemon runs under `ELECTRON_RUN_AS_NODE=1` and has no Electron APIs, so it
 * cannot construct the service itself. Instead the desktop hosts a
 * side-channel JSON-RPC socket at `<adeHome>/sock/desktop-bridge.sock`
 * (see `MachineAdeLayout.desktopBridgeSocketPath`) and the daemon proxies
 * `built_in_browser.<method>` calls through this client.
 *
 * The connection is lazy. If no desktop is running, the first call throws
 * `DesktopBridgeUnavailableError` and the daemon stays functional for every
 * other domain. Reconnection on next call is automatic when the desktop comes
 * back. `remoteBrowserForwarder` catches that one error class for the three
 * "put this URL on a screen" methods and hands them to a desktop that has this
 * machine's lane pinned instead.
 */

const REQUEST_TIMEOUT_MS = 30_000;
/**
 * Calls that open a page. The desktop first waits up to 15 s for the user to
 * allow the address, prepares an isolated sign-in, and then gives the page
 * 20 s; each of those ends with an answer, which must arrive before this does.
 */
const PAGE_OPEN_TIMEOUT_MS = 60_000;
const PAGE_OPEN_METHODS = new Set(["navigate", "createTab", "showPanel"]);
const STATUS_PROBE_TIMEOUT_MS = 3_500;
const CONNECT_TIMEOUT_MS = 3_000;
/**
 * Status/discovery methods that must fail fast instead of hanging for 30s.
 * `getStatusForRuntime` is the read behind each open chat's Tools poll. A phone's
 * later requests wait behind that poll, so a hung desktop must not hold it.
 */
const STATUS_PROBE_METHODS = new Set(["getStatus", "listTabsForAgent", BUILT_IN_BROWSER_RUNTIME_STATUS_METHOD]);
/** Ceiling for a login handoff wait. The service's own cap, imported not copied. */
const MAX_HANDOFF_WAIT_MS = MAX_HANDOFF_TIMEOUT_MS;

export function isBuiltInBrowserStatusProbeMethod(method: string): boolean {
  return STATUS_PROBE_METHODS.has(method);
}

/**
 * A bridge call exceeded its deadline without a response from Desktop.
 *
 * Kept distinct from `DesktopBridgeUnavailableError` (socket absent/refused)
 * and `JsonRpcResponseError` (Desktop answered with an application error) so
 * status/discovery callers can surface `timed_out` cleanly without tearing
 * down a healthy shared bridge socket carrying live operations.
 */
export class DesktopBridgeTimeoutError extends Error {
  readonly method: string;
  readonly timeoutMs: number;
  readonly timedOut = true as const;

  constructor(method: string, timeoutMs: number, message: string) {
    super(message);
    this.name = "DesktopBridgeTimeoutError";
    this.method = method;
    this.timeoutMs = timeoutMs;
  }
}

/** The chat's own newest tab at the address a page open asked for, or null. */
function openedTabIn(status: unknown, params: Record<string, unknown>): string | null {
  const tabs = (status as { tabs?: unknown } | null)?.tabs;
  if (!Array.isArray(tabs) || typeof params.chatSessionId !== "string") return null;
  const address = (value: unknown): string | null => {
    try {
      // As the desktop reads it: `localhost:3000` and `example.com` name pages too.
      return typeof value === "string" && value.trim() ? new URL(normalizeBrowserUrl(value)).href : null;
    } catch {
      return null;
    }
  };
  const asked = address(params.url);
  const own = tabs.filter((tab): tab is { id: string; url?: unknown } =>
    typeof tab?.id === "string" && tab.ownerChatSessionId === params.chatSessionId && asked != null && address(tab.url) === asked);
  return own.at(-1)?.id ?? null;
}

async function raceWithTimeout<T>(
  operation: Promise<T>,
  timeoutMs: number,
  timeoutMessage: string,
  makeError: (message: string) => Error = (message) => new Error(message),
): Promise<T> {
  let timeoutId: ReturnType<typeof setTimeout> | null = null;
  const timeout = new Promise<T>((_, reject) => {
    // The rejection waits one turn of the event loop. After a stall (the brain
    // logged 36 s of event-loop lag under memory pressure on 2026-12-09, the
    // night a `getStatus` "timed out"), libuv runs due timers BEFORE it polls
    // sockets, so an answer that arrived during the stall lost to the timer.
    // `setImmediate` runs after the poll phase: a reply already waiting wins.
    timeoutId = setTimeout(() => setImmediate(() => reject(makeError(timeoutMessage))), timeoutMs);
  });
  try {
    return await Promise.race([operation, timeout]);
  } finally {
    if (timeoutId) clearTimeout(timeoutId);
  }
}

/**
 * No desktop is listening on this machine's bridge socket.
 *
 * Distinguished from every other bridge failure because it is the one case with
 * a working alternative: a desktop pinned to this machine from somewhere else
 * can open the URL in ITS browser over a port-forward, so `ade browser open`
 * forwards instead of failing (see `remoteBrowserForwarder`).
 */
export class DesktopBridgeUnavailableError extends Error {
  readonly socketPath: string;

  constructor(socketPath: string, message: string) {
    super(message);
    this.name = "DesktopBridgeUnavailableError";
    this.socketPath = socketPath;
  }
}

/**
 * Socket connect errno codes that mean no reachable desktop app is listening
 * (missing Windows named pipe or vanished Unix socket, stale Unix socket,
 * elevated-desktop pipe DACL refusal). Resource/bug failures like `EMFILE` or
 * `ENOMEM` stay unmarked so Sentry still surfaces them.
 */
const EXPECTED_ABSENT_BRIDGE_CODES = new Set([
  "ENOENT",
  "ECONNREFUSED",
  "ENOTSOCK",
  "EACCES",
  "EPERM",
]);

/**
 * An ADE Desktop from before the bridge dropped its secret refuses every call
 * with this. It only happens mid-update, while the background service is newer
 * than the app.
 */
const OLD_DESKTOP_AUTH_REFUSAL = /bridge authentication failed/i;
const OLD_DESKTOP_MESSAGE =
  `${BRAND.NAME} Desktop is older than ${BRAND.NAME}'s background service. Restart ${BRAND.NAME} Desktop to finish updating.`;

function isClosedSocketError(error: unknown): boolean {
  const message = error instanceof Error ? error.message : String(error);
  return /(?:socket (?:is )?closed|socket hang up|EPIPE|ECONNRESET|ERR_STREAM_DESTROYED)/i.test(message);
}

export function createBuiltInBrowserDesktopBridgeClient(args: {
  socketPath: string;
  projectRoot?: string | null;
  logger: Logger;
  /** Optional override for status/discovery probe deadline (defaults to 3.5s). */
  statusTimeoutMs?: number;
}): BuiltInBrowserDesktopBridgeClient {
  const { socketPath, logger } = args;
  const projectRoot = args.projectRoot?.trim() || null;
  const statusTimeoutMs = typeof args.statusTimeoutMs === "number" && Number.isFinite(args.statusTimeoutMs) && args.statusTimeoutMs > 0
    ? Math.floor(args.statusTimeoutMs)
    : STATUS_PROBE_TIMEOUT_MS;
  let client: JsonRpcClient | null = null;
  let connecting: Promise<JsonRpcClient> | null = null;
  let disposed = false;
  let callsInFlight = 0;

  const socketDescription = path.basename(socketPath) || socketPath;

  async function connect(): Promise<JsonRpcClient> {
    if (disposed) throw new Error("Desktop browser bridge client has been disposed.");
    if (desktopBridgeSocketMissing(socketPath)) {
      throw markExpected(
        new DesktopBridgeUnavailableError(
          socketPath,
          `No ${BRAND.NAME} Desktop browser is attached to this machine (bridge socket ${socketPath} is not listening). The built-in browser runs inside ${BRAND.NAME} Desktop, so browser actions need a desktop attached here. \`daex browser open <url>\` is the exception: it forwards the URL to a desktop that has this lane pinned, which reaches this machine's localhost ports over a tunnel.`,
        ),
        "environment",
      );
    }
    try {
      return await raceWithTimeout(
        JsonRpcClient.connect(socketPath),
        CONNECT_TIMEOUT_MS,
        `Timed out connecting to desktop browser bridge at ${socketDescription}.`,
      );
    } catch (error) {
      // A stale socket file (desktop crashed) or missing Windows named pipe
      // refuses the connection rather than being detected ahead of time, so
      // known absent-desktop errno codes are the same expected condition.
      const unavailable = new DesktopBridgeUnavailableError(
        socketPath,
        `Could not reach a ${BRAND.NAME} Desktop browser on this machine (${socketDescription}): ${
          error instanceof Error ? error.message : String(error)
        }`,
      );
      const code = (error as { code?: unknown } | null)?.code;
      if (typeof code === "string" && EXPECTED_ABSENT_BRIDGE_CODES.has(code)) {
        markExpected(unavailable, "environment");
      }
      throw unavailable;
    }
  }

  async function ensureClient(): Promise<JsonRpcClient> {
    if (disposed) throw new Error("Desktop browser bridge client has been disposed.");
    if (client) return client;
    if (!connecting) {
      connecting = connect()
        .then((c) => {
          if (disposed) {
            try {
              c.close();
            } catch {
              // ignore
            }
            throw new Error("Desktop browser bridge client has been disposed.");
          }
          c.onClose(() => {
            if (client === c) client = null;
          });
          client = c;
          return c;
        })
        .finally(() => {
          connecting = null;
        });
    }
    return await connecting;
  }

  function drop(reason?: unknown): void {
    if (client) {
      try {
        client.close();
      } catch {
        // ignore
      }
      client = null;
    }
    if (reason) {
      logger.warn("built_in_browser_bridge.connection_dropped", {
        socketPath,
        reason: reason instanceof Error ? reason.message : String(reason),
      });
    }
  }

  // Every call lands in this daemon's project, except a personal chat's: the
  // caller scoping marks those `tabCollection: "personal"`, which has no
  // project at all.
  const withRuntimeScope = (params: unknown): Record<string, unknown> => {
    const record = params && typeof params === "object" && !Array.isArray(params)
      ? params as Record<string, unknown>
      : {};
    if (record.tabCollection === "personal") {
      return { ...record, projectRoot: undefined, tabCollection: "personal" };
    }
    return {
      ...record,
      projectRoot: projectRoot ?? undefined,
      tabCollection: undefined,
    };
  };

  /**
   * A call ran out of time. Ask the desktop for its status, on the same
   * connection: an answer means the app is fine and the page is slow, so the
   * caller is told which tab holds it. No answer means the app itself is stuck,
   * and running the command again only queues a second one behind it.
   */
  async function explainTimeout(
    connection: JsonRpcClient,
    error: DesktopBridgeTimeoutError,
    params: Record<string, unknown>,
  ): Promise<DesktopBridgeTimeoutError> {
    const { method, timeoutMs } = error;
    const scope = {
      projectRoot: params.projectRoot, tabCollection: params.tabCollection, laneId: params.laneId, chatSessionId: params.chatSessionId,
    };
    let status: unknown = null;
    try {
      status = await raceWithTimeout(
        connection.request("built_in_browser.getStatus", scope, { timeoutMs: 120_000 }),
        statusTimeoutMs,
        "status timed out",
      );
    } catch (probeError) {
      // An error is an answer too.
      if (!(probeError instanceof JsonRpcResponseError)) {
        // Only this call is left on the connection, so nothing is lost if the
        // connection, not the app, is what got stuck: the next call makes one.
        if (callsInFlight <= 1 && client === connection) drop(error);
        return new DesktopBridgeTimeoutError(method, timeoutMs,
          `${error.message} ${BRAND.NAME} Desktop is not answering at all, so its app is busy or stuck, not the page. The command may still run once it recovers: check \`${BRAND.CLI} browser status\` before you run it again.`);
      }
    }
    if (!PAGE_OPEN_METHODS.has(method)) return new DesktopBridgeTimeoutError(method, timeoutMs, `${error.message} ${BRAND.NAME} Desktop itself still answers.`);
    const tabId = typeof params.tabId === "string" && params.tabId.trim() ? null : openedTabIn(status, params);
    return new DesktopBridgeTimeoutError(method, timeoutMs, `${error.message} ${BRAND.NAME} Desktop itself still answers, so the page is slow or waits for the user. ${
      tabId
        ? `It is in tab ${tabId}: look with \`${BRAND.CLI} browser observe --tab ${tabId}\`, or close it with \`${BRAND.CLI} browser close --tab ${tabId}\`.`
        : `\`${BRAND.CLI} browser status\` lists any tab it opened; close one you do not need with \`${BRAND.CLI} browser close --tab <id>\`.`
    }`);
  }

  async function callBridge(
    method: string,
    params?: unknown,
    retried = false,
    existingDeadlineMs?: number,
  ): Promise<unknown> {
    const isStatusProbe = isBuiltInBrowserStatusProbeMethod(method);
    const requestParams = withRuntimeScope(params);
    const timeoutMs = isStatusProbe ? statusTimeoutMs : bridgeCallTimeoutMs(method, requestParams);
    const deadlineMs = existingDeadlineMs ?? (Date.now() + timeoutMs);
    const tabHint = typeof requestParams.tabId === "string" && requestParams.tabId.trim()
      ? ` (tab ${requestParams.tabId.trim()})`
      : "";
    const timeoutMessage = `Desktop browser bridge call ${method}${tabHint} timed out after ${timeoutMs}ms.`;
    if (isStatusProbe && Date.now() >= deadlineMs) {
      throw new DesktopBridgeTimeoutError(method, timeoutMs, timeoutMessage);
    }
    // A headless machine fails here with `DesktopBridgeUnavailableError`, the
    // one class `remoteBrowserForwarder` forwards on. For status/discovery
    // probes, enforce one absolute deadline across connect + response (and any
    // closed-socket retry) so a stalled Desktop never blocks `browser status`
    // past `statusTimeoutMs`.
    const c = isStatusProbe
      ? await raceWithTimeout(
        ensureClient().catch((error) => {
          if (
            error instanceof DesktopBridgeUnavailableError
            && /timed out connecting to desktop browser bridge/i.test(error.message)
          ) {
            throw new DesktopBridgeTimeoutError(method, timeoutMs, error.message);
          }
          throw error;
        }),
        Math.max(1, deadlineMs - Date.now()),
        timeoutMessage,
        (message) => new DesktopBridgeTimeoutError(method, timeoutMs, message),
      )
      : await ensureClient();
    const remainingMs = isStatusProbe ? Math.max(1, deadlineMs - Date.now()) : timeoutMs;
    // Keep the inner JsonRpcClient timer strictly past the poll-aware outer
    // `raceWithTimeout` deadline (and at least its 120s default) so a queued
    // reply after an event-loop stall always wins while long waits (>120s)
    // still receive a larger RPC transport budget.
    const rpcTimeoutMs = Math.max(120_000, timeoutMs + 5_000);
    callsInFlight += 1;
    let waiting = true;
    const settled = (): void => {
      if (waiting) callsInFlight -= 1;
      waiting = false;
    };
    try {
      return await raceWithTimeout(
        c.request(`built_in_browser.${method}`, requestParams, { timeoutMs: rpcTimeoutMs }),
        remainingMs,
        timeoutMessage,
        (message) => new DesktopBridgeTimeoutError(method, timeoutMs, message),
      );
    } catch (error) {
      // The desktop answered with an error (a bad selector, a missing
      // element): the socket is fine. A call that ran out of time leaves the
      // connection to every other call on it, which closing it would fail.
      // Anything else drops the connection so the next call reconnects.
      // After a long stall the client's own, later timer can report first.
      const timedOut = error instanceof RpcRequestTimeoutError
        ? new DesktopBridgeTimeoutError(method, timeoutMs, timeoutMessage)
        : error;
      if (timedOut instanceof DesktopBridgeTimeoutError) {
        throw isStatusProbe ? timedOut : await explainTimeout(c, timedOut, requestParams);
      }
      settled();
      const message = error instanceof Error ? error.message : String(error);
      if (!(error instanceof JsonRpcResponseError) || OLD_DESKTOP_AUTH_REFUSAL.test(message)) {
        // Not a newer connection another call has made since.
        if (!client || client === c) drop(error);
      }
      if (!retried && isClosedSocketError(error)) {
        if (isStatusProbe && Date.now() >= deadlineMs) {
          throw new DesktopBridgeTimeoutError(method, timeoutMs, timeoutMessage);
        }
        return await callBridge(method, params, true, isStatusProbe ? deadlineMs : undefined);
      }
      if (OLD_DESKTOP_AUTH_REFUSAL.test(message)) {
        throw new Error(OLD_DESKTOP_MESSAGE);
      }
      throw error;
    } finally {
      settled();
    }
  }

  const bridge = {
    dispose: () => {
      disposed = true;
      drop();
    },
  };

  return new Proxy(bridge, {
    get(target, property, receiver) {
      if (
        typeof property === "string"
        && (isBuiltInBrowserDesktopBridgeMethod(property)
          || isBuiltInBrowserBridgeServedMethod(property))
      ) {
        return (params?: unknown) => callBridge(property, params);
      }
      return Reflect.get(target, property, receiver);
    },
  }) as BuiltInBrowserDesktopBridgeClient;
}

/**
 * How long one bridge call may take.
 *
 * Everything the browser does is a page interaction and fits the flat budget —
 * except opening a page (`PAGE_OPEN_TIMEOUT_MS`), `wait` (when given a custom `timeoutMs`), `waitForHandoff` (which sits
 * while a human signs in), and `stopRecording` (which answers only after the
 * demo video is made). Each gets its requested window (capped at the service's
 * own ceiling) plus transport slack.
 */
function readFiniteTimeoutMs(params: unknown): number | null {
  if (!params || typeof params !== "object" || Array.isArray(params)) return null;
  const requested = (params as { timeoutMs?: unknown }).timeoutMs;
  return typeof requested === "number" && Number.isFinite(requested) ? Math.floor(requested) : null;
}

export function bridgeCallTimeoutMs(method: string, params: unknown): number {
  if (isBuiltInBrowserStatusProbeMethod(method)) return STATUS_PROBE_TIMEOUT_MS;
  if (PAGE_OPEN_METHODS.has(method)) return PAGE_OPEN_TIMEOUT_MS;
  if (method === "stopRecording") return DEMO_RECORDING_STOP_TIMEOUT_MS + REQUEST_TIMEOUT_MS;
  if (method === "wait" || method === "settle") {
    const requested = readFiniteTimeoutMs(params);
    if (requested === null) return REQUEST_TIMEOUT_MS;
    const window = Math.min(MAX_BROWSER_WAIT_TIMEOUT_MS, Math.max(0, requested));
    return window + REQUEST_TIMEOUT_MS;
  }
  if (method !== "waitForHandoff") return REQUEST_TIMEOUT_MS;
  const requested = readFiniteTimeoutMs(params) ?? MAX_HANDOFF_WAIT_MS;
  return Math.min(MAX_HANDOFF_WAIT_MS, Math.max(REQUEST_TIMEOUT_MS, requested)) + REQUEST_TIMEOUT_MS;
}

/**
 * Budget for one attach probe. Generous on purpose: the probe runs while the
 * brain is still opening the project, and a Node timer that expires during an
 * event-loop stall fires before the pipe's answer is read — a 3 s budget
 * turned a 3.9 s stall on a Windows PC into a permanent "no desktop".
 */
const PROBE_TIMEOUT_MS = 15_000;

/** Whether the desktop app answers on its bridge, and why not when it does not. */
export type DesktopBridgeProbe =
  | { attached: true }
  | {
    attached: false;
    /** `access_denied` does not change on a retry; the rest may. */
    kind: "access_denied" | "unreachable" | "timeout";
    /** One plain sentence for logs, `record stop` and proof metadata. */
    reason: string;
  };

function bridgeProbeFailure(error: unknown): DesktopBridgeProbe & { attached: false } {
  const message = error instanceof Error ? error.message : String(error);
  const code = (error as { code?: unknown } | null)?.code;
  // Windows reports a pipe whose DACL refuses this process as EPERM/EACCES.
  // The one way that happens between two ADE processes of the same user is an
  // ADE desktop app started as administrator: its pipe admits administrators
  // only, and the background service runs as the plain user.
  if (code === "EPERM" || code === "EACCES" || /\b(?:EPERM|EACCES)\b/.test(message)) {
    return {
      attached: false,
      kind: "access_denied",
      reason: process.platform === "win32"
        ? `${ELEVATED_DESKTOP_TITLE}. ${ELEVATED_DESKTOP_MESSAGE}`
        : `the ${BRAND.NAME} desktop app's bridge socket refused the background service`,
    };
  }
  if (/timed out/i.test(message)) {
    return { attached: false, kind: "timeout", reason: `the ${BRAND.NAME} desktop app did not answer in time` };
  }
  if (OLD_DESKTOP_AUTH_REFUSAL.test(message)) {
    return { attached: false, kind: "unreachable", reason: OLD_DESKTOP_MESSAGE };
  }
  return { attached: false, kind: "unreachable", reason: `the ${BRAND.NAME} desktop app could not be reached (${message})` };
}

/**
 * Asks the desktop app on this machine whether it is there. Never throws.
 * `built_in_browser.authenticate` is a no-op the bridge answers for anyone who
 * can open the socket.
 */
export async function probeDesktopBridge(args: {
  socketPath: string;
  timeoutMs?: number;
}): Promise<DesktopBridgeProbe> {
  const timeoutMs = args.timeoutMs ?? PROBE_TIMEOUT_MS;
  if (desktopBridgeSocketMissing(args.socketPath)) {
    return { attached: false, kind: "unreachable", reason: `the ${BRAND.NAME} desktop app is not running on this machine` };
  }
  const deadlineMs = Date.now() + timeoutMs;
  let client: JsonRpcClient | null = null;
  const connecting = JsonRpcClient.connect(args.socketPath);
  try {
    client = await raceWithTimeout(
      connecting,
      Math.max(1, deadlineMs - Date.now()),
      `Timed out reaching the ${BRAND.NAME} desktop app's bridge.`,
    );
    await raceWithTimeout(
      client.request("built_in_browser.authenticate", {}),
      Math.max(1, deadlineMs - Date.now()),
      `Timed out reaching the ${BRAND.NAME} desktop app's bridge.`,
    );
    return { attached: true };
  } catch (error) {
    // A connect that lands after the timeout is nobody's: close it then.
    if (!client) void connecting.then((late) => late.close(), () => {});
    return bridgeProbeFailure(error);
  } finally {
    client?.close();
  }
}
