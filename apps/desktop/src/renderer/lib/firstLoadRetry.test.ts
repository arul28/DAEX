import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { captureProblem } from "../../shared/sentry/capture";
import { forwardSignalToSentry } from "../../shared/sentry/logBridge";
import { markExpected } from "../../shared/expectedError";
import { runtimeActionReplyError } from "../../shared/runtimeActionReplyError";
import {
  classifyFirstLoadError,
  runFirstLoadWithRetry,
  SessionListReadDeadlineError,
  type FirstLoadFailureStatus,
} from "./firstLoadRetry";

vi.mock("../../shared/sentry/capture", () => ({
  captureProblem: vi.fn(),
}));

vi.mock("../../shared/sentry/logBridge", () => ({
  forwardSignalToSentry: vi.fn(),
}));

/** What the window receives of a brain's coded reply: Electron IPC keeps the message and drops `code`. */
function overIpc(code: string, message: string): string {
  return `Error invoking remote method 'ade.localRuntime.callAction': ${runtimeActionReplyError({ code, message }, "")}`;
}

/** What the web client throws: the reply's code beside its message. */
function overWeb(code: string, message: string): Error {
  return Object.assign(new Error(message), { code });
}

describe("firstLoadRetry", () => {
  const originalDocument = globalThis.document;
  const originalWindow = globalThis.window;

  beforeEach(() => {
    vi.useFakeTimers();
    vi.clearAllMocks();
    (globalThis as unknown as { document: unknown }).document = {
      visibilityState: "visible",
      addEventListener: vi.fn(),
      removeEventListener: vi.fn(),
    };
    (globalThis as unknown as { window: unknown }).window = {
      ade: {
        analytics: { capture: vi.fn(async () => {}) },
      },
    };
  });

  afterEach(() => {
    vi.useRealTimers();
    (globalThis as unknown as { document: unknown }).document = originalDocument;
    (globalThis as unknown as { window: unknown }).window = originalWindow;
  });

  it("classifies database schema, lock, IO, and transport errors cleanly", () => {
    expect(classifyFirstLoadError(new Error("no such table: session_spawn_lineage"))).toBe("database_schema");
    expect(classifyFirstLoadError(new Error("SQLITE_BUSY: database is locked"))).toBe("database_locked");
    expect(classifyFirstLoadError(new Error("SQLITE_CORRUPT: database disk image is malformed"))).toBe("database_io");
    expect(classifyFirstLoadError(new Error("Request timed out after 10000ms"))).toBe("timeout");
    expect(classifyFirstLoadError(new Error("Unexpected internal failure"))).toBe("other");
    expect(classifyFirstLoadError(markExpected(new Error("The machine is not connected."), "network"))).toBe("network");
    expect(classifyFirstLoadError(new Error("This machine didn't send this project's lanes. Reconnect, or open the project again."))).toBe("network");
  });

  it.each([
    ["a marked network error", markExpected(new Error("The machine is not connected."), "network")],
    ["a marked lanes fallback", markExpected(new Error("This machine didn't send this project's lanes. Reconnect, or open the project again."), "network")],
    ["a legacy unmarked lanes fallback", new Error("This machine didn't send this project's lanes. Reconnect, or open the project again.")],
  ])("keeps %s waiting without filing an issue", async (_name, failure) => {
    const statuses: Array<FirstLoadFailureStatus | null> = [];
    const stop = runFirstLoadWithRetry({
      surface: "lanes",
      targetId: null,
      load: async () => { throw failure; },
      onStatusChange: (status) => statuses.push(status),
    });
    try {
      await vi.advanceTimersByTimeAsync(120_000);
      expect(statuses[0]).toMatchObject({ kind: "waiting", errorClass: "network" });
      expect(captureProblem).not.toHaveBeenCalled();
      expect(forwardSignalToSentry).toHaveBeenCalledTimes(1);
      expect(forwardSignalToSentry).toHaveBeenCalledWith(
        "work.first_load_waiting",
        expect.objectContaining({ errorClass: "network" }),
        "lanes",
      );
    } finally {
      stop();
    }
  });

  it("surfaces deterministic backend errors as error (not waiting) and reports to Sentry on retry 2", async () => {
    const statuses: Array<FirstLoadFailureStatus | null> = [];
    let retryFn: (() => void) | null = null;
    const load = vi.fn(async () => {
      throw new Error("no such table: session_spawn_lineage [sql=select ...]");
    });

    const stop = runFirstLoadWithRetry({
      surface: "sessions",
      targetId: null,
      load,
      onStatusChange: (status) => statuses.push(status),
      onRetryReady: (retry) => { retryFn = retry; },
    });

    try {
      await vi.advanceTimersByTimeAsync(0);
      expect(statuses).toHaveLength(1);
      expect(statuses[0]?.kind).toBe("error");
      expect(statuses[0]?.errorClass).toBe("database_schema");
      expect(captureProblem).not.toHaveBeenCalled();
      expect(retryFn).toBeTypeOf("function");

      // Advance past the first 1s retry backoff: attempt 2 confirms deterministic failure and reports immediately.
      await vi.advanceTimersByTimeAsync(1_000);
      expect(load).toHaveBeenCalledTimes(2);
      expect(captureProblem).toHaveBeenCalledTimes(1);
      expect(captureProblem).toHaveBeenCalledWith(
        "Work sessions list could not load",
        expect.objectContaining({
          fingerprint: ["work", "first_load_failed", "sessions", "local", "database_schema"],
          tags: expect.objectContaining({
            "work.first_load": "sessions",
            "binding.kind": "local",
            "first_load.error_class": "database_schema",
          }),
        }),
      );
    } finally {
      stop();
    }
  });

  it.each([
    // ADE-DESKTOP-KQ, as the message crossed Electron IPC.
    ["error", "Error invoking remote method 'ade.localRuntime.callAction': Error: Remote DAEX service method ade/actions/call failed (code -32603): storage_read_failed: DAEX can't read /Volumes/Dev/app on this Mac (it did not answer within 15 seconds). Details: {\"code\":\"storage_read_failed\"}"],
    ["error", "disk I/O error [sql=select id from sessions where timeout_ms > ?]"],
    ["error", "SQLITE_CANTOPEN: unable to open database file"],
    ["error", overIpc("storage_read_failed", "DAEX refused the read.")],
    ["error", overIpc("project_data_missing", "Nothing is stored here.")],
    ["error", overWeb("command_failed", "storage_read_failed: DAEX refused the read.")],
    ["error", overWeb("EIO", "i/o error, read")],
    ["error", 'Internal error. Details: {"errorId":"e1","errorName":"Error","errorCode":"ENXIO","syscall":"read"}'],
    // A brain from before the code crossed.
    ["error", "DAEX can't read /Volumes/Dev/app right now: it is not answering."],
    ["waiting", overIpc("db_busy", "Try again.")],
    ["waiting", "db_busy: Another DAEX process is still using this project's data."],
    ["waiting", "database table is locked [sql=select id from sessions]"],
  ] as const)("never files an issue for a drive or lock this computer is waiting on (%s: %s)", async (kind, failure) => {
    const statuses: Array<FirstLoadFailureStatus | null> = [];
    const stop = runFirstLoadWithRetry({
      surface: "sessions",
      targetId: null,
      load: async () => { throw failure instanceof Error ? failure : new Error(failure); },
      onStatusChange: (status) => statuses.push(status),
    });
    try {
      await vi.advanceTimersByTimeAsync(120_000);
      expect(statuses.map((status) => status?.kind)).toEqual([kind]);
      expect(captureProblem).not.toHaveBeenCalled();
      expect(forwardSignalToSentry).toHaveBeenCalledTimes(1);
    } finally {
      stop();
    }
  });

  it.each([
    ["damaged data", "SQLITE_IOERR_SHORT_READ: disk I/O error", 1_000],
    ["damaged data a query met", "disk I/O error (sqlite_ioerr_short_read) [sql=select 1]", 1_000],
    ["damaged data an older brain could not open", "db_open_failed: DAEX could not open the project data store (sqlite_ioerr).", 1_000],
    ["a socket that failed with a drive's errno", 'Internal error. Details: {"errorCode":"EHOSTDOWN","syscall":"connect"}', 1_000],
    ["a socket's errno kept as the code", overWeb("EHOSTDOWN", "Sync failed: connect EHOSTDOWN 10.0.0.2:8787"), 1_000],
    // The other KQ event: a window whose project was still opening.
    ["a project that never opens", "Local runtime project is not available for this window.", 60_000],
  ])("still files an issue for %s", async (_name, failure, reportedWithinMs) => {
    const stop = runFirstLoadWithRetry({
      surface: "sessions",
      targetId: null,
      load: async () => { throw failure instanceof Error ? failure : new Error(failure); },
    });
    try {
      await vi.advanceTimersByTimeAsync(reportedWithinMs / 10);
      expect(captureProblem).not.toHaveBeenCalled();
      await vi.advanceTimersByTimeAsync(reportedWithinMs);
      expect(captureProblem).toHaveBeenCalledTimes(1);
    } finally {
      stop();
    }
  });

  it("reports nothing for a load that was stopped while its details were read", async () => {
    let answer: (info: unknown) => void = () => {};
    const capture = vi.fn(async () => {});
    const getInfo = vi.fn(() => new Promise((resolve) => { answer = resolve; }));
    (globalThis as unknown as { window: unknown }).window = { ade: { analytics: { capture }, app: { getInfo } } };
    const stop = runFirstLoadWithRetry({
      surface: "sessions",
      targetId: null,
      load: async () => { throw new Error("no such table: sessions"); },
    });
    await vi.advanceTimersByTimeAsync(2_000);
    expect(getInfo).toHaveBeenCalled();

    stop();
    answer({ localRuntime: { connectionState: "connected" } });
    await vi.advanceTimersByTimeAsync(0);

    expect(captureProblem).not.toHaveBeenCalled();
    expect(capture).not.toHaveBeenCalled();
  });

  it("keeps transient errors in waiting state and clears status once load recovers", async () => {
    const statuses: Array<FirstLoadFailureStatus | null> = [];
    let attempt = 0;
    const load = vi.fn(async () => {
      attempt += 1;
      if (attempt === 1) throw new Error("Request timed out");
      return { ok: true };
    });

    const stop = runFirstLoadWithRetry({
      surface: "sessions",
      targetId: null,
      load,
      onStatusChange: (status) => statuses.push(status),
    });

    try {
      await vi.advanceTimersByTimeAsync(0);
      expect(statuses[0]?.kind).toBe("waiting");
      expect(statuses[0]?.errorClass).toBe("timeout");

      await vi.advanceTimersByTimeAsync(1_000);
      expect(statuses[statuses.length - 1]).toBeNull();
      expect(captureProblem).not.toHaveBeenCalled();
    } finally {
      stop();
    }
  });

  it("suppresses premature Sentry timeout reports while local brain repair is active and reports once repair fails or expires", async () => {
    let runtimeStatusListener: ((status: unknown) => void) | null = null;
    let repairState: { startedAt: string; deadlineAt: string; reason: "missing" | "incompatible" | "isolated_recovery" } | null = {
      startedAt: new Date(Date.now()).toISOString(),
      deadlineAt: new Date(Date.now() + 90_000).toISOString(),
      reason: "missing",
    };
    let installState: "not_attempted" | "failed" = "not_attempted";
    (globalThis as unknown as { window: unknown }).window = {
      ade: {
        analytics: { capture: vi.fn(async () => {}) },
        app: {
          getInfo: vi.fn(async () => ({
            localRuntime: {
              connectionState: "connecting",
              repairing: repairState,
              serviceInstall: { state: installState },
              serviceHealth: { state: "unknown" },
            },
          })),
          onRuntimeStatusChanged: vi.fn((listener: (status: unknown) => void) => {
            runtimeStatusListener = listener;
            return () => { runtimeStatusListener = null; };
          }),
        },
      },
    };

    const load = vi.fn(async () => {
      throw new Error("Request timed out after 10000ms");
    });

    const stop = runFirstLoadWithRetry({
      surface: "sessions",
      targetId: null,
      load,
      onStatusChange: () => {},
    });

    try {
      // Advance well past the normal 43s reporting threshold while repair is still active.
      await vi.advanceTimersByTimeAsync(50_000);
      expect(captureProblem).not.toHaveBeenCalled();
      expect(runtimeStatusListener).toBeTypeOf("function");

      // Once repair fails, the next transient failure reports to Sentry cleanly.
      installState = "failed";
      repairState = null;
      await vi.advanceTimersByTimeAsync(20_000);
      expect(captureProblem).toHaveBeenCalledTimes(1);
    } finally {
      stop();
    }
  });

  it.each([
    ["renderer_deadline", () => new SessionListReadDeadlineError("The session list read timed out.")],
    ["transport_timeout", () => new Error("Remote DAEX service timed out waiting for method ade/actions/call")],
    ["transport_timeout", () => new Error("IPC handler for ade.localRuntime.callAction timed out after 30000ms")],
    ["other", () => new Error("Request timed out after 10000ms")],
  ] as const)("tags local session timeout issues with sessionListTimeoutSource=%s and keeps it off other reports", async (expectedSource, makeError) => {
    const sample = makeError();
    if (expectedSource === "renderer_deadline") {
      expect(sample.message).toBe("The session list read timed out.");
    }
    const stop = runFirstLoadWithRetry({
      surface: "sessions",
      targetId: null,
      load: async () => { throw makeError(); },
    });
    try {
      await vi.advanceTimersByTimeAsync(60_000);
      expect(captureProblem).toHaveBeenCalledTimes(1);
      expect(captureProblem).toHaveBeenCalledWith(
        "Work sessions list could not load",
        expect.objectContaining({
          fingerprint: ["work", "first_load_failed", "sessions", "local", "timeout"],
          extra: expect.objectContaining({
            errorClass: "timeout",
            sessionListTimeoutSource: expectedSource,
          }),
        }),
      );
      expect(forwardSignalToSentry).not.toHaveBeenCalled();
    } finally {
      stop();
    }
  });

  it("derives sessionListTimeoutSource from the reported error snapshot and omits it from lanes, remote, waiting, and recovery signals", async () => {
    // Mixed failures: attempt 1 hits transport timeout, later attempts hit renderer deadline.
    let attempts = 0;
    const stopMixed = runFirstLoadWithRetry({
      surface: "sessions",
      targetId: null,
      load: async () => {
        attempts += 1;
        if (attempts === 1) throw new Error("Remote DAEX service timed out waiting for method ade/actions/call");
        throw new SessionListReadDeadlineError("The session list read timed out.");
      },
    });
    try {
      await vi.advanceTimersByTimeAsync(60_000);
      expect(captureProblem).toHaveBeenCalledTimes(1);
      const [, reported] = vi.mocked(captureProblem).mock.calls[0]!;
      expect((reported?.extra as Record<string, unknown>)?.sessionListTimeoutSource).toBe("renderer_deadline");
    } finally {
      stopMixed();
    }

    vi.clearAllMocks();
    // Omitted on local lanes timeout issues.
    const stopLanes = runFirstLoadWithRetry({
      surface: "lanes",
      targetId: null,
      load: async () => { throw new SessionListReadDeadlineError(); },
    });
    try {
      await vi.advanceTimersByTimeAsync(60_000);
      expect(captureProblem).toHaveBeenCalledTimes(1);
      const [, lanesReport] = vi.mocked(captureProblem).mock.calls[0]!;
      expect(lanesReport?.extra).not.toHaveProperty("sessionListTimeoutSource");
    } finally {
      stopLanes();
    }

    vi.clearAllMocks();
    // Omitted on remote session timeout issues.
    (globalThis as unknown as { window: unknown }).window = {
      ade: {
        analytics: { capture: vi.fn(async () => {}) },
        remoteRuntime: {
          getConnectionSnapshot: vi.fn(async () => ({ connections: [{ target: { id: "remote-1" }, state: "connected" }] })),
        },
      },
    };
    const stopRemote = runFirstLoadWithRetry({
      surface: "sessions",
      targetId: "remote-1",
      load: async () => { throw new SessionListReadDeadlineError(); },
    });
    try {
      await vi.advanceTimersByTimeAsync(60_000);
      expect(captureProblem).toHaveBeenCalledTimes(1);
      const [, remoteReport] = vi.mocked(captureProblem).mock.calls[0]!;
      expect(remoteReport?.extra).not.toHaveProperty("sessionListTimeoutSource");
    } finally {
      stopRemote();
    }

    vi.clearAllMocks();
    // Omitted from waiting (local repair active) and recovery signals.
    let shouldRecover = false;
    (globalThis as unknown as { window: unknown }).window = {
      ade: {
        analytics: { capture: vi.fn(async () => {}) },
        app: {
          getInfo: vi.fn(async () => ({
            localRuntime: {
              connectionState: "connecting",
              repairing: {
                startedAt: new Date(Date.now()).toISOString(),
                deadlineAt: new Date(Date.now() + 120_000).toISOString(),
                reason: "missing",
              },
              serviceInstall: { state: "not_attempted" },
              serviceHealth: { state: "unknown" },
            },
          })),
        },
      },
    };
    const stopRepair = runFirstLoadWithRetry({
      surface: "sessions",
      targetId: null,
      load: async () => {
        if (shouldRecover) return { ok: true };
        throw new SessionListReadDeadlineError();
      },
    });
    try {
      await vi.advanceTimersByTimeAsync(45_000);
      expect(captureProblem).not.toHaveBeenCalled();
      expect(forwardSignalToSentry).toHaveBeenCalledWith(
        "work.first_load_waiting",
        expect.not.objectContaining({ sessionListTimeoutSource: expect.anything() }),
        "sessions",
      );
      shouldRecover = true;
      await vi.advanceTimersByTimeAsync(30_000);
      expect(forwardSignalToSentry).toHaveBeenCalledWith(
        "work.first_load_recovered",
        expect.not.objectContaining({ sessionListTimeoutSource: expect.anything() }),
        "sessions",
        "info",
      );
    } finally {
      stopRepair();
    }
  });
});
