import { EventEmitter } from "node:events";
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
  openApp,
  requestDesktopAppTrackSwitch,
  requestDesktopAppUpdate,
} from "./desktopAppUpdateBridge";

const childProcessMock = vi.hoisted(() => ({
  execFile: vi.fn(),
  spawn: vi.fn(),
}));

vi.mock("node:child_process", async (importOriginal) => {
  const actual = await importOriginal<typeof import("node:child_process")>();
  return { ...actual, execFile: childProcessMock.execFile, spawn: childProcessMock.spawn };
});

vi.mock("../../lib/trustedWindowsTools", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../../lib/trustedWindowsTools")>();
  return { ...actual, resolveTrustedWindowsTool: (tool: string) => `C:\\Windows\\System32\\${tool}.exe` };
});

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
  vi.unstubAllEnvs();
  childProcessMock.execFile.mockReset();
  childProcessMock.spawn.mockReset();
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

describe("openApp from the brain", () => {
  // The brain is the app's own executable run as Node; the launcher hands the
  // app this environment (macOS `open` too), and an app that inherits it boots
  // as plain Node and exits without a window or a desktop bridge.
  function stubBrainEnv(): void {
    vi.stubEnv("ELECTRON_RUN_AS_NODE", "1");
    vi.stubEnv("NODE_PATH", "/Applications/ADE.app/Contents/Resources/app.asar/node_modules");
    vi.stubEnv("NODE_COMPILE_CACHE", "/Users/someone/.daex/cache/node-compile");
    vi.stubEnv("ADE_HOME", "/Users/someone/.daex");
  }

  function expectAppEnv(env: NodeJS.ProcessEnv | undefined): void {
    expect(env).toBeDefined();
    expect(env).not.toHaveProperty("ELECTRON_RUN_AS_NODE");
    expect(env).not.toHaveProperty("NODE_PATH");
    expect(env).not.toHaveProperty("NODE_COMPILE_CACHE");
    // The app keeps the rest of this machine's environment (its ADE home included).
    expect(env?.ADE_HOME).toBe("/Users/someone/.daex");
    expect(env?.PATH).toBe(process.env.PATH);
  }

  it("opens the macOS app through /usr/bin/open without the brain's Node settings", async () => {
    stubBrainEnv();
    childProcessMock.execFile.mockImplementation(
      (_file: string, _args: string[], _options: unknown, callback: (error: Error | null, stdout: string, stderr: string) => void) => {
        callback(null, "", "");
      },
    );

    await openApp("/Applications/ADE.app", "darwin");

    expect(childProcessMock.execFile).toHaveBeenCalledTimes(1);
    const [file, args, options] = childProcessMock.execFile.mock.calls[0] as [string, string[], { env?: NodeJS.ProcessEnv }];
    expect(file).toBe("/usr/bin/open");
    expect(args).toEqual(["-g", "-a", "/Applications/ADE.app"]);
    expectAppEnv(options.env);
  });

  it("opens the Windows app through cmd start without the brain's Node settings", async () => {
    stubBrainEnv();
    childProcessMock.spawn.mockImplementation(() => {
      const child = new EventEmitter();
      queueMicrotask(() => child.emit("exit", 0));
      return child;
    });

    await openApp("C:\\Users\\someone\\AppData\\Local\\Programs\\ADE\\ADE.exe", "win32");

    expect(childProcessMock.spawn).toHaveBeenCalledTimes(1);
    const [, args, options] = childProcessMock.spawn.mock.calls[0] as [string, string[], { env?: NodeJS.ProcessEnv }];
    expect(args.slice(0, 4)).toEqual(["/d", "/c", "start", ""]);
    expectAppEnv(options.env);
  });

  it("opens the Linux AppImage without the brain's Node settings or the CLI shim's markers", async () => {
    stubBrainEnv();
    vi.stubEnv("ADE_APPIMAGE_CLI", "1");
    vi.stubEnv("APPIMAGE", "/home/someone/Applications/ADE.AppImage");
    childProcessMock.spawn.mockImplementation(() => {
      const child = Object.assign(new EventEmitter(), { unref: vi.fn() });
      queueMicrotask(() => child.emit("spawn"));
      return child;
    });

    await openApp("/home/someone/Applications/ADE.AppImage", "linux");

    expect(childProcessMock.spawn).toHaveBeenCalledTimes(1);
    const [file, , options] = childProcessMock.spawn.mock.calls[0] as [string, string[], { env?: NodeJS.ProcessEnv }];
    expect(file).toBe("/home/someone/Applications/ADE.AppImage");
    expectAppEnv(options.env);
    expect(options.env).not.toHaveProperty("ADE_APPIMAGE_CLI");
    expect(options.env).not.toHaveProperty("APPIMAGE");
  });
});
