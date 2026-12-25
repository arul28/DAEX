import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { captureProblem } from "../../shared/sentry/capture";
import {
  classifyFirstLoadError,
  runFirstLoadWithRetry,
  type FirstLoadFailureStatus,
} from "./firstLoadRetry";

vi.mock("../../shared/sentry/capture", () => ({
  captureProblem: vi.fn(),
}));

vi.mock("../../shared/sentry/logBridge", () => ({
  forwardSignalToSentry: vi.fn(),
}));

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
});
