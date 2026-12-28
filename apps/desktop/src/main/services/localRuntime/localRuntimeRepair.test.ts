import { once } from "node:events";
import fs from "node:fs";
import net from "node:net";
import os from "node:os";
import path from "node:path";
import { createInterface } from "node:readline";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { resolveMachineAdeLayout } from "../../../../../ade-cli/src/services/projects/machineLayout";
import { recordLastFailure } from "../runtime/lastFailureStore";
import { appFallbackReason } from "./appFallbackPolicy";
import { computeLocalRuntimeBuildHash, LOCAL_RUNTIME_UPDATE_IN_PROGRESS_MESSAGE, LocalRuntimeConnectionPool } from "./localRuntimeConnectionPool";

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
  startAppFallback: () => Promise<unknown>;
  startIsolatedRuntime: () => Promise<unknown>;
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
    vi.unstubAllEnvs();
    if (originalAdeHome === undefined) delete process.env.ADE_HOME;
    else process.env.ADE_HOME = originalAdeHome;
    fs.rmSync(adeHome, { recursive: true, force: true });
  });

  function isolatedEndpoint() {
    for (const key of ["HOME", "USERPROFILE", "APPDATA", "LOCALAPPDATA"]) vi.stubEnv(key, adeHome);
    for (const key of [
      "ADE_RUNTIME_SOCKET_PATH", "DAEX_RUNTIME_SOCKET_PATH", "ADE_RUNTIME_SERVICE_NAME",
      "ADE_PACKAGE_CHANNEL", "APPIMAGE", "NODE_OPTIONS",
    ]) {
      vi.stubEnv(key, "");
    }
    const { adeDir, sockDir, socketPath } = resolveMachineAdeLayout();
    expect(adeDir).toBe(path.resolve(adeHome));
    fs.mkdirSync(sockDir, { recursive: true });
    const cli = path.join(adeHome, "cli.cjs");
    vi.stubEnv("ADE_CLI_JS", cli);
    return { socketPath, cli };
  }

  it("keeps callers on one repair when the disconnected fallback exits during install", async () => {
    const { socketPath, cli } = isolatedEndpoint();
    fs.writeFileSync(cli, String.raw`
      const net = require("node:net");
      const { createInterface } = require("node:readline");
      const endpoint = process.argv[process.argv.indexOf("--socket") + 1];
      if (endpoint !== ${JSON.stringify(socketPath)}) throw new Error("unexpected endpoint");
      let dropped = false;
      net.createServer(socket => {
        if (dropped) return socket.destroy(); // Stay alive until the installer stops this fallback.
        createInterface({ input: socket }).on("line", line => {
          const { method, id } = JSON.parse(line);
          const runtimeInfo = {
            version: "1.2.63", pid: process.pid, defaultRole: "cto", buildHash: process.env.ADE_RUNTIME_BUILD_HASH,
          };
          socket.write(JSON.stringify({ jsonrpc: "2.0", id, result: { runtimeInfo } }) + "\n");
          if (method === "ping") { dropped = true; socket.end(); }
        });
      }).listen(endpoint);
    `);

    const disconnected = Promise.withResolvers<void>();
    const installing = Promise.withResolvers<void>();
    const installed = Promise.withResolvers<void>();
    const probing = Promise.withResolvers<void>();
    const logger = { debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn() };
    let first: Promise<unknown> | undefined;
    const pool = new LocalRuntimeConnectionPool("1.2.63", logger as never, {
      preferServiceRepair: true,
      onRuntimeStatusChange(status) {
        if (status.appFallback && status.connectionState === "idle") disconnected.resolve();
      },
      queryServiceStatusAsync: async () => {
        if (first) {
          probing.resolve();
          await first;
        }
        return {
          ok: true, serviceName: "test", action: "status",
          installed: !!first, running: !!first, path: "", message: "",
        };
      },
    });
    const internal = pool as unknown as RepairPoolInternals;
    // Seed an unregistered service. Subsequent calls exercise real repair and backoff.
    const repair = vi.spyOn(internal, "tryRepairServiceConnection").mockResolvedValueOnce(null);
    internal.runServiceManagerCommand = async () => {
      installing.resolve();
      await installed.promise;
      return { code: 0, stdout: "", stderr: "", parsed: null, timedOut: false };
    };

    const runtimeInfo = {
      version: "1.2.63", pid: process.pid, defaultRole: "cto", buildHash: computeLocalRuntimeBuildHash(),
    };
    let handshakes = 0;
    const sockets = new Set<net.Socket>();
    const server = net.createServer((socket) => {
      sockets.add(socket);
      socket.once("close", () => sockets.delete(socket));
      let session = 0;
      createInterface({ input: socket }).on("line", (line) => {
        const { id, method } = JSON.parse(line);
        if (method === "ade/initialize") session = ++handshakes;
        const result = method === "ping" ? session : { runtimeInfo };
        socket.write(JSON.stringify({ jsonrpc: "2.0", id, result }) + "\n");
      });
    });
    try {
      await pool.callSync("ping");
      await disconnected.promise;
      repair.mockRestore();
      first = pool.callSync("ping");
      await installing.promise; // The real fallback exit listener has run.
      const lostRepair = pool.diagnosticSnapshot().connectionState === "idle";
      const second = pool.callSync("ping");
      // Only a competing caller probes. Hold its stale answer until the first caller connects.
      if (lostRepair) await probing.promise;
      // Let the exit listener's Unix socket cleanup finish before rebinding.
      if (process.platform !== "win32") {
        await vi.waitFor(() => {
          expect(fs.existsSync(socketPath)).toBe(false);
        });
      }
      await once(server.listen(socketPath), "listening");
      installed.resolve();
      expect(await Promise.all([first, second])).toEqual([1, 1]);
      expect(pool.getStatus()).toMatchObject({
        connectionState: "connected", runtimeMode: "primary", appFallback: null, pid: process.pid,
      });
      expect(await pool.callSync("ping")).toBe(1);
      expect(handshakes).toBe(1);
      expect(logger.info).not.toHaveBeenCalledWith("local_runtime.service_repair_throttled", expect.anything());
    } finally {
      installed.resolve();
      pool.dispose();
      for (const socket of sockets) socket.destroy();
      if (server.listening) await new Promise<void>((resolve) => server.close(() => resolve()));
    }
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

  it.each(["compatible", "incompatible", "disconnect", "fatal failure", "command failure", "dispose during initialize"])(
    "checks a late service after a failed install (%s)",
    async (scenario) => {
      const { socketPath, cli } = isolatedEndpoint();
      fs.writeFileSync(cli, "// fixture cli\n");
      if (scenario === "fatal failure") {
        recordLastFailure({ kind: "machine" }, {
          code: "db_integrity", component: "desktop_repair", message: "fixture database integrity failure",
        });
      }
      const logger = { debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn() };
      const pool = new LocalRuntimeConnectionPool("1.2.63", logger as never, {
        preferServiceRepair: true,
        queryServiceStatusAsync: async () => ({
          ok: true, serviceName: "test", action: "status", installed: true, running: true, path: "", message: "",
        }),
      });
      const internal = pool as unknown as RepairPoolInternals;
      const fallback = vi.spyOn(internal, "startAppFallback").mockRejectedValue(new Error("unexpected fallback"));
      const isolated = vi.spyOn(internal, "startIsolatedRuntime").mockRejectedValue(new Error("unexpected isolated runtime"));
      const runtimeInfo = {
        version: "1.2.63", pid: process.pid, defaultRole: "cto",
        buildHash: scenario === "incompatible" ? "0".repeat(64) : computeLocalRuntimeBuildHash(),
      };
      let handshakes = 0;
      const sockets = new Set<net.Socket>();
      const closed = Promise.withResolvers<void>();
      const server = net.createServer((socket) => {
        sockets.add(socket);
        socket.once("close", () => sockets.delete(socket));
        let session = 0;
        createInterface({ input: socket }).on("line", (line) => {
          const { method, id } = JSON.parse(line);
          if (method === "ade/initialize") {
            session = ++handshakes;
            if (scenario === "disconnect") return socket.end();
            if (scenario === "dispose during initialize") {
              socket.once("close", () => closed.resolve());
              pool.dispose();
            }
          }
          const result = method === "ping" ? session : { runtimeInfo };
          socket.write(JSON.stringify({ jsonrpc: "2.0", id, result }) + "\n");
        });
      });
      // The initial dial and installer probe must see no owner.
      const install = vi.fn(async () => {
        await once(server.listen(socketPath), "listening");
        const timedOut = scenario !== "command failure";
        return { code: timedOut ? null : 1, stdout: "", stderr: "", parsed: null, timedOut };
      });
      internal.runServiceManagerCommand = install;
      try {
        if (scenario === "compatible") {
          expect(await Promise.all([pool.callSync("ping"), pool.callSync("ping")])).toEqual([1, 1]);
          expect(await pool.callSync("ping")).toBe(1);
          expect(pool.getStatus()).toMatchObject({
            connectionState: "connected", runtimeMode: "primary", appFallback: null, pid: process.pid,
            serviceInstall: { state: "failed" },
          });
        } else if (scenario === "dispose during initialize") {
          await expect(pool.callSync("ping")).rejects.toThrow(/disposed/i);
          await closed.promise;
          expect(pool.diagnosticSnapshot().connectionState).toBe("idle");
        } else {
          const code = scenario === "fatal failure" ? "db_integrity" : "socket_owned_by_other";
          await expect(pool.callSync("ping")).rejects.toMatchObject({ code });
          expect(pool.getStatus()).toMatchObject({ connectionState: "idle", appFallback: null });
        }
        expect(handshakes).toBe(scenario === "fatal failure" || scenario === "command failure" ? 0 : 1);
        expect(install).toHaveBeenCalledTimes(1);
        expect(fallback).not.toHaveBeenCalled();
        expect(isolated).not.toHaveBeenCalled();
      } finally {
        pool.dispose();
        for (const socket of sockets) socket.destroy();
        if (server.listening) await new Promise<void>((resolve) => server.close(() => resolve()));
      }
    },
  );

  it("reuses a compatible replacement after an incompatible-service repair times out", async () => {
    const { socketPath, cli } = isolatedEndpoint();
    fs.writeFileSync(cli, "// fixture cli\n");
    let compatible = false;
    const logger = { debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn() };
    const pool = new LocalRuntimeConnectionPool("1.2.63", logger as never, {
      preferServiceRepair: true,
      queryServiceStatusAsync: async () => ({
        ok: true, serviceName: "test", action: "status", installed: true, running: true, path: "", message: "",
      }),
    });
    const internal = pool as unknown as RepairPoolInternals;
    const fallback = vi.spyOn(internal, "startAppFallback").mockRejectedValue(new Error("unexpected fallback"));
    const isolated = vi.spyOn(internal, "startIsolatedRuntime").mockRejectedValue(new Error("unexpected isolated runtime"));
    let handshakes = 0;
    const sockets = new Set<net.Socket>();
    const server = net.createServer((socket) => {
      sockets.add(socket);
      socket.once("close", () => sockets.delete(socket));
      let session = 0;
      createInterface({ input: socket }).on("line", (line) => {
        const { method, id } = JSON.parse(line);
        const runtimeInfo = {
          version: "1.2.63", pid: process.pid, defaultRole: "cto",
          buildHash: compatible ? computeLocalRuntimeBuildHash() : "0".repeat(64),
        };
        if (method === "ade/initialize") session = ++handshakes;
        const result = method === "ping" ? session : { runtimeInfo };
        socket.write(JSON.stringify({ jsonrpc: "2.0", id, result }) + "\n");
      });
    });
    await new Promise<void>((resolve, reject) => {
      server.once("error", reject);
      server.listen(socketPath, () => resolve());
    });
    const install = vi.fn(async () => {
      compatible = true;
      return { code: null, stdout: "", stderr: "", parsed: null, timedOut: true };
    });
    internal.runServiceManagerCommand = install;
    try {
      expect(await pool.callSync("ping")).toBe(3);
      expect(pool.getStatus()).toMatchObject({
        connectionState: "connected", runtimeMode: "primary", appFallback: null, pid: process.pid,
      });
      // Initial incompatible dial, installer compatibility probe, then reconnect.
      expect(handshakes).toBe(3);
      expect(install).toHaveBeenCalledTimes(1);
      expect(isolated).not.toHaveBeenCalled();
      expect(fallback).not.toHaveBeenCalled();
    } finally {
      pool.dispose();
      for (const socket of sockets) socket.destroy();
      if (server.listening) await new Promise<void>((resolve) => server.close(() => resolve()));
    }
  });

  it("does not start an isolated runtime if an update begins during repair", async () => {
    const { socketPath, cli } = isolatedEndpoint();
    fs.writeFileSync(cli, "// fixture cli\n");
    const logger = { debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn() };
    const pool = new LocalRuntimeConnectionPool("1.2.63", logger as never, {
      preferServiceRepair: true,
      queryServiceStatusAsync: async () => ({
        ok: true, serviceName: "test", action: "status", installed: true, running: true, path: "", message: "",
      }),
    });
    const internal = pool as unknown as RepairPoolInternals;
    const fallback = vi.spyOn(internal, "startAppFallback").mockRejectedValue(new Error("unexpected fallback"));
    const isolated = vi.spyOn(internal, "startIsolatedRuntime").mockRejectedValue(new Error("unexpected isolated runtime"));
    let handshakes = 0;
    const sockets = new Set<net.Socket>();
    const server = net.createServer((socket) => {
      sockets.add(socket);
      socket.once("close", () => sockets.delete(socket));
      createInterface({ input: socket }).on("line", (line) => {
        const { method, id } = JSON.parse(line);
        if (method === "ade/initialize") handshakes += 1;
        const runtimeInfo = { version: "1.2.63", pid: process.pid, defaultRole: "cto", buildHash: "0".repeat(64) };
        socket.write(JSON.stringify({ jsonrpc: "2.0", id, result: { runtimeInfo } }) + "\n");
      });
    });
    await new Promise<void>((resolve, reject) => {
      server.once("error", reject);
      server.listen(socketPath, () => resolve());
    });
    const install = vi.fn(async () => {
      pool.beginUpdateWindow("test", 60_000);
      return { code: null, stdout: "", stderr: "", parsed: null, timedOut: true };
    });
    internal.runServiceManagerCommand = install;
    try {
      await expect(pool.callSync("ping")).rejects.toThrow(LOCAL_RUNTIME_UPDATE_IN_PROGRESS_MESSAGE);
      expect(handshakes).toBe(2);
      expect(install).toHaveBeenCalledTimes(1);
      expect(isolated).not.toHaveBeenCalled();
      expect(fallback).not.toHaveBeenCalled();
    } finally {
      pool.dispose();
      for (const socket of sockets) socket.destroy();
      if (server.listening) await new Promise<void>((resolve) => server.close(() => resolve()));
    }
  });
});
