import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { appFallbackReason } from "./appFallbackPolicy";
import { LocalRuntimeConnectionPool } from "./localRuntimeConnectionPool";

type RepairPoolInternals = {
  tryRepairServiceConnection: (
    socketPath: string,
    reason: "missing" | "incompatible",
  ) => Promise<unknown>;
  installServiceBestEffort: (options?: { forceRestart?: boolean }) => Promise<void>;
  runServiceManagerCommand: (args: unknown) => Promise<{
    code: number | null;
    stdout: string;
    stderr: string;
    parsed: null;
    timedOut: boolean;
  }>;
  dispose: () => void;
};

describe("LocalRuntimeConnectionPool Windows repair diagnostics & bounded state", () => {
  let adeHome = "";
  let originalAdeHome: string | undefined;

  beforeEach(() => {
    originalAdeHome = process.env.ADE_HOME;
    adeHome = fs.mkdtempSync(path.join(os.tmpdir(), "ade-local-repair-"));
    process.env.ADE_HOME = adeHome;
  });

  afterEach(() => {
    vi.useRealTimers();
    if (originalAdeHome === undefined) delete process.env.ADE_HOME;
    else process.env.ADE_HOME = originalAdeHome;
    fs.rmSync(adeHome, { recursive: true, force: true });
  });

  it("maps timed-out service-status probes to unknown instead of unsupported", async () => {
    const logger = { debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn() };
    const pool = new LocalRuntimeConnectionPool("1.2.63", logger as never, {
      queryServiceStatusAsync: async () => ({
        ok: false,
        manager: "windows-task",
        serviceName: "com.ade.runtime",
        action: "status",
        installed: false,
        running: false,
        path: "",
        timedOut: true,
        message: "service-status timed out after 5000ms",
      }),
    });
    try {
      pool.getStatus();
      await new Promise((resolve) => setImmediate(resolve));
      const status = pool.getStatus();
      expect(status.serviceHealth.state).toBe("unknown");
      expect(appFallbackReason(status)).toBe("service_status_unreadable");
    } finally {
      pool.dispose();
    }
  });

  it("exposes bounded repairing state during active repair and clears it on finish", async () => {
    let finishInstall!: () => void;
    const installPending = new Promise<void>((resolve) => {
      finishInstall = resolve;
    });
    const logger = { debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn() };
    const statusEvents: Array<{ repairing?: unknown }> = [];
    const pool = new LocalRuntimeConnectionPool("1.2.63", logger as never, {
      preferServiceRepair: true,
      queryServiceStatusAsync: async () => ({
        ok: true,
        manager: "windows-task",
        serviceName: "com.ade.runtime",
        action: "status",
        installed: true,
        running: false,
        path: "",
        message: "stopped",
      }),
      onRuntimeStatusChange: (status) => {
        statusEvents.push({ repairing: status.repairing });
      },
    });
    const internal = pool as unknown as RepairPoolInternals;
    internal.installServiceBestEffort = vi.fn(() => installPending);

    try {
      const repairPromise = internal.tryRepairServiceConnection("/tmp/ade-test.sock", "missing");
      await new Promise((resolve) => setImmediate(resolve));
      const during = pool.getStatus();
      expect(during.repairing).toMatchObject({ reason: "missing" });
      expect(Date.parse(during.repairing!.deadlineAt)).toBeGreaterThan(Date.parse(during.repairing!.startedAt));

      finishInstall();
      await repairPromise;
      expect(pool.getStatus().repairing).toBeNull();
      expect(statusEvents.some((event) => event.repairing != null)).toBe(true);
    } finally {
      pool.dispose();
    }
  });

  it("records install_failed in brain history when service install times out", async () => {
    const logger = { debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn() };
    const pool = new LocalRuntimeConnectionPool("1.2.63", logger as never, {
      queryServiceStatusAsync: async () => ({
        ok: false,
        manager: "windows-task",
        serviceName: "com.ade.runtime",
        action: "status",
        installed: false,
        running: false,
        path: "",
        message: "not installed",
      }),
    });
    const internal = pool as unknown as RepairPoolInternals;
    internal.runServiceManagerCommand = vi.fn(async () => ({
      code: null,
      stdout: "",
      stderr: "",
      parsed: null,
      timedOut: true,
    }));
    const originalCliJs = process.env.ADE_CLI_JS;
    const fakeCli = path.join(adeHome, "cli.js");
    fs.writeFileSync(fakeCli, "// fake cli\n", "utf8");
    process.env.ADE_CLI_JS = fakeCli;
    try {
      await internal.installServiceBestEffort({ forceRestart: true });
      const status = pool.getStatus();
      expect(status.serviceInstall.state).toBe("failed");
      const history = pool.diagnosticSnapshot().history as Array<{ event?: string; reason?: string }>;
      expect(history.some((entry) => entry.event === "install_failed" && entry.reason === "timeout")).toBe(true);
    } finally {
      if (originalCliJs === undefined) delete process.env.ADE_CLI_JS;
      else process.env.ADE_CLI_JS = originalCliJs;
      pool.dispose();
    }
  });
});
