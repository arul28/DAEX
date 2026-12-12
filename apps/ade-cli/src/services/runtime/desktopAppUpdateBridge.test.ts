import fs from "node:fs";
import net from "node:net";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { connectSentry, type SentryApi } from "../../../../desktop/src/shared/sentry/capture";
import {
  DESKTOP_APP_UPDATE_INSTALL_METHOD,
  DESKTOP_APP_UPDATE_STATUS_METHOD,
  DESKTOP_APP_UPDATE_SWITCH_TRACK_METHOD,
  requestDesktopAppTrackSwitch,
  requestDesktopAppUpdate,
} from "./desktopAppUpdateBridge";

const tempDirs: string[] = [];
const openServers: net.Server[] = [];
const openSockets: net.Socket[] = [];
let endpointCounter = 0;

function createTestBridgeEndpoint(label: string): string {
  endpointCounter += 1;
  if (process.platform === "win32") {
    return `\\\\.\\pipe\\ade-bridge-liveness-${process.pid}-${endpointCounter}-${label}`;
  }
  // macOS caps Unix domain socket `sun_path` at 104 bytes; fall back to `/tmp`
  // when `TMPDIR` is a deep per-session path.
  const baseDir = os.tmpdir().length > 60 ? "/tmp" : os.tmpdir();
  const dir = fs.mkdtempSync(path.join(baseDir, "ab-"));
  tempDirs.push(dir);
  return path.join(dir, `${label}.sock`);
}

async function startServer(
  onConnection: (socket: net.Socket) => void,
  label: string,
): Promise<string> {
  const socketPath = createTestBridgeEndpoint(label);
  const server = net.createServer((socket) => {
    openSockets.push(socket);
    onConnection(socket);
  });
  openServers.push(server);
  await new Promise<void>((resolve, reject) => {
    server.once("error", reject);
    server.listen(socketPath, () => {
      server.off("error", reject);
      resolve();
    });
  });
  return socketPath;
}

afterEach(async () => {
  connectSentry(null as unknown as SentryApi);
  for (const socket of openSockets.splice(0)) {
    socket.destroy();
  }
  await Promise.all(
    openServers.splice(0).map(
      (server) => new Promise<void>((resolve) => server.close(() => resolve())),
    ),
  );
  for (const dir of tempDirs.splice(0)) {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

describe("desktopAppUpdateBridge liveness probe", () => {
  it("fails fast on a wedged bridge that accepts connect() without answering, logging and capturing a scrubbed Sentry warning", async () => {
    const socketPath = await startServer(() => {
      // Simulate a wedged Electron main loop (e.g. macOS App Nap): the kernel
      // accepts connect(), but the process never reads or answers the probe.
    }, "wedged");

    const captured: Array<{
      error: unknown;
      tags: Record<string, string>;
      extras: Record<string, unknown>;
      fingerprint: string[];
      level: string | null;
    }> = [];
    const fakeSentry: SentryApi = {
      withScope: (callback) => {
        const entry = {
          error: null as unknown,
          tags: {} as Record<string, string>,
          extras: {} as Record<string, unknown>,
          fingerprint: [] as string[],
          level: null as string | null,
        };
        captured.push(entry);
        callback({
          setTag: (key, value) => { entry.tags[key] = value; },
          setExtras: (extras) => { Object.assign(entry.extras, extras); },
          setFingerprint: (fp) => { entry.fingerprint = [...fp]; },
          setLevel: (level) => { entry.level = level; },
        });
      },
      captureException: (error) => {
        const current = captured[captured.length - 1];
        if (current) current.error = error;
        return "evt-wedged-bridge";
      },
      addBreadcrumb: () => {},
      logger: { warn: () => {}, error: () => {} },
    };
    connectSentry(fakeSentry);

    const warn = vi.fn();
    const startedAt = Date.now();
    const routing = await requestDesktopAppUpdate({
      socketPath,
      targetVersion: "1.2.145-beta.1",
      livenessTimeoutMs: 100,
      requestTimeoutMs: 15_000,
      logger: { warn },
    });
    const elapsedMs = Date.now() - startedAt;

    expect(elapsedMs).toBeLessThan(5_000);
    expect(routing).toEqual({
      attached: true,
      unresponsiveBridge: true,
      result: {
        outcome: "failed",
        currentVersion: null,
        version: null,
        message: expect.stringContaining("stopped responding to its local bridge"),
      },
    });

    expect(warn).toHaveBeenCalledTimes(1);
    expect(warn).toHaveBeenCalledWith(
      "brain.desktop_bridge_unresponsive",
      expect.objectContaining({
        method: DESKTOP_APP_UPDATE_INSTALL_METHOD,
        probeMethod: DESKTOP_APP_UPDATE_STATUS_METHOD,
        livenessTimeoutMs: 100,
        platform: process.platform,
      }),
    );
    expect(JSON.stringify(warn.mock.calls)).not.toContain(socketPath);

    expect(captured).toHaveLength(1);
    expect(captured[0]).toMatchObject({
      level: "warning",
      fingerprint: ["desktop_bridge_unresponsive_on_remote_update"],
      tags: {
        area: "remote_update",
        method: DESKTOP_APP_UPDATE_INSTALL_METHOD,
        platform: process.platform,
      },
      extras: {
        probeMethod: DESKTOP_APP_UPDATE_STATUS_METHOD,
        livenessTimeoutMs: 100,
      },
    });
    expect(JSON.stringify(captured[0])).not.toContain(socketPath);
    expect(String(captured[0]?.error)).not.toContain(socketPath);
  });

  it("proceeds to app_update.install when an older desktop bridge replies methodNotFound to app_update.status", async () => {
    const receivedMethods: string[] = [];
    const socketPath = await startServer((socket) => {
      let buffer = "";
      socket.on("data", (chunk) => {
        buffer += chunk.toString("utf8");
        let nl = buffer.indexOf("\n");
        while (nl !== -1) {
          const line = buffer.slice(0, nl).trim();
          buffer = buffer.slice(nl + 1);
          if (line) {
            const req = JSON.parse(line) as { id: number; method: string };
            receivedMethods.push(req.method);
            if (req.method === DESKTOP_APP_UPDATE_STATUS_METHOD) {
              socket.write(`${JSON.stringify({
                jsonrpc: "2.0",
                id: req.id,
                error: { code: -32601, message: "Action 'app_update.status' is not exposed by the desktop bridge." },
              })}\n`);
            } else if (req.method === DESKTOP_APP_UPDATE_INSTALL_METHOD) {
              socket.write(`${JSON.stringify({
                jsonrpc: "2.0",
                id: req.id,
                result: {
                  outcome: "installing",
                  currentVersion: "1.2.144",
                  version: "1.2.145",
                  message: "Installing.",
                },
              })}\n`);
            }
          }
          nl = buffer.indexOf("\n");
        }
      });
    }, "older-bridge");

    const warn = vi.fn();
    const routing = await requestDesktopAppUpdate({
      socketPath,
      targetVersion: "1.2.145",
      livenessTimeoutMs: 1_000,
      requestTimeoutMs: 5_000,
      logger: { warn },
    });

    expect(receivedMethods).toEqual([
      DESKTOP_APP_UPDATE_STATUS_METHOD,
      DESKTOP_APP_UPDATE_INSTALL_METHOD,
    ]);
    expect(routing).toEqual({
      attached: true,
      result: {
        outcome: "installing",
        currentVersion: "1.2.144",
        version: "1.2.145",
        message: "Installing.",
      },
    });
    expect(warn).not.toHaveBeenCalled();
  });

  it("fails fast on requestDesktopAppTrackSwitch when the bridge is wedged", async () => {
    const socketPath = await startServer(() => {
      // Accept without answering.
    }, "wedged-switch");

    const warn = vi.fn();
    const startedAt = Date.now();
    const routing = await requestDesktopAppTrackSwitch({
      socketPath,
      track: "beta",
      livenessTimeoutMs: 100,
      requestTimeoutMs: 15_000,
      logger: { warn },
    });
    const elapsedMs = Date.now() - startedAt;

    expect(elapsedMs).toBeLessThan(5_000);
    expect(routing).toEqual({
      attached: true,
      unresponsiveBridge: true,
      result: {
        outcome: "failed",
        currentVersion: null,
        version: null,
        message: expect.stringContaining("stopped responding to its local bridge"),
      },
    });
    expect(warn).toHaveBeenCalledWith(
      "brain.desktop_bridge_unresponsive",
      expect.objectContaining({
        method: DESKTOP_APP_UPDATE_SWITCH_TRACK_METHOD,
        probeMethod: DESKTOP_APP_UPDATE_STATUS_METHOD,
      }),
    );
  });
});
