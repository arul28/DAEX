import { execFileSync } from "node:child_process";
import fs from "node:fs";
import net from "node:net";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { formatAccountMachines, parseCliArgs, runCli } from "./cli";
import { CLOUD_MAC_RUNS_ITS_OWN_SIMULATOR, cloudIphoneCommandRefusal, runDevicesCommand, withChatDeviceChoice } from "./cliDevices";
import { localTestSocketPath } from "./test/localSocket";
import { createMachineRemoteConnection, extractMachineTargeting } from "./cliMachineTargeting";

/**
 * `daex devices use` on a DAEX Cloud computer: which choices it keeps. Money
 * rides on it: the cloud iPhone charges on top of a cloud Mac's own minutes,
 * and another cloud computer wakes and charges on its own. The brain is the
 * process boundary: a socket server that lists the machines, the account's
 * cloud computers and the cloud iPhone, and records each choice it keeps.
 */

const CLOUD_MAC_ID = `mac${"0123456789abcdef".repeat(2)}`;
const CLOUD_LINUX_ID = "abcde12345";
const ROSTER = [
  { machineKey: "k-here", name: "This cloud computer", online: true, isThisMachine: true, platform: "darwin" },
  { machineKey: "k-studio", name: "Studio", online: true, platform: "darwin" },
  { machineKey: "k-mini", name: "Mini", online: true, platform: "darwin" },
  { machineKey: "k-pc", name: "Office PC", online: true, platform: "win32" },
  { machineKey: "k-other-cloud", name: "Other lane", online: true, platform: "darwin" },
];

let dir: string;
let server: net.Server | null = null;
const savedEnv = { ...process.env };

beforeEach(() => {
  dir = fs.mkdtempSync(path.join(os.tmpdir(), "devices-"));
  process.env.ADE_HOME = path.join(dir, "home");
  process.env.ADE_CHAT_SESSION_ID = "chat-1";
  for (const name of ["ADE_REMOTE_MCP_SCOPE", "ADE_REMOTE_MCP_CONNECTION_ID", "ADE_ACTIVITY_SESSION_ID", "DAEX_ACTIVITY_SESSION_ID", "DAEX_CHAT_SESSION_ID", "DAEX_CLOUD_INSTANCE_ID", "ADE_CLOUD_INSTANCE_ID"]) delete process.env[name];
});

afterEach(async () => {
  if (server) await new Promise<void>((resolve) => server!.close(() => resolve()));
  server = null;
  process.env = { ...savedEnv };
  fs.rmSync(dir, { recursive: true, force: true });
});

/** A brain on a cloud computer; returns the choices it kept. */
async function startBrain(sourcesFor?: (kind: unknown) => Record<string, unknown>) {
  const kept: unknown[] = [];
  const builds: Array<Record<string, unknown>> = [];
  const plans: Array<Record<string, unknown>> = [];
  const deviceCalls: Array<{ action: string; args: unknown }> = [];
  const socketPath = localTestSocketPath(dir, "b.sock");
  const answer = (method: string, params: Record<string, any>): unknown => {
    if (method === "ade/initialize") return { serverInfo: { name: "test" }, capabilities: {}, runtimeInfo: { defaultRole: "agent" } };
    if (method === "machines.list") return { state: "ok", machines: ROSTER };
    if (method === "cloud.call") return { result: { machines: [{ machineKey: "k-here" }, { machineKey: "k-other-cloud" }] } };
    if (method === "projects.add") return {};
    const app = method === "machines.call" ? params.request?.params?.arguments : params.arguments;
    if (app?.domain === "app_control" && app.action === "getStatus") {
      deviceCalls.push({ action: app.action, args: { machine: params.machine ?? null, ...app.args } });
      const status = { domain: app.domain, action: app.action, result: {} };
      const machine = ROSTER.find((entry) => entry.machineKey === params.machine);
      return method === "machines.call" ? { machine, result: { structuredContent: status } } : status;
    }
    const call = method === "ade/actions/call" ? params.arguments ?? {} : {};
    if (call.domain === "ios_simulator" && call.action === "plan") {
      plans.push(call.args);
      // Older planner silently selected this Mac, ignoring the target.
      return { domain: call.domain, action: call.action, result: { planId: "legacy", mode: "auto", chosen: { optionId: "local-mac" } } };
    }
    if (call.domain === "cloud_phone" && call.action === "getStatus") {
      return { domain: "cloud_phone", action: "getStatus", result: { access: "on", reason: null } };
    }
    // A cloud release first reads which App Store Connect team the project is bound to.
    if (call.domain === "app_store_connect" && call.action === "getStatus") {
      return { domain: "app_store_connect", action: "getStatus", result: { connected: true, teams: [{ id: "issuer-a", isDefault: true }] } };
    }
    if (call.domain === "cloud_phone" && (call.action === "build" || call.action === "release")) {
      builds.push(call.args ?? {});
      return { domain: "cloud_phone", action: call.action, result: { text: "Built.", failed: false } };
    }
    if (call.domain === "chat" && call.action === "setDeviceSource") {
      kept.push(call.args?.source);
      return { domain: "chat", action: "setDeviceSource", result: { sessionId: "chat-1", sources: {} } };
    }
    if (call.domain === "chat" && call.action === "getDeviceSources") {
      const sources = sourcesFor?.(call.args?.kind) ?? { ios: kept.at(-1) };
      return { domain: "chat", action: call.action, result: { sessionId: "chat-1", sources } };
    }
    if (call.domain === "cloud_phone" && ["tunnelStart", "tunnelStatus", "tunnelStop", "expoPreview", "expoStatus", "expoStop"].includes(call.action)) {
      deviceCalls.push({ action: call.action, args: call.args });
      return { domain: "cloud_phone", action: call.action, result: {} };
    }
    throw new Error(`unexpected ${method} ${call.domain ?? ""}.${call.action ?? ""}`);
  };
  server = net.createServer((socket) => {
    let buffer = "";
    socket.on("data", (chunk) => {
      buffer += chunk;
      for (let index = buffer.indexOf("\n"); index >= 0; index = buffer.indexOf("\n")) {
        const line = buffer.slice(0, index);
        buffer = buffer.slice(index + 1);
        if (!line.trim()) continue;
        const message = JSON.parse(line) as { id?: number; method: string; params?: Record<string, unknown> };
        if (message.id === undefined) continue;
        try {
          socket.write(`${JSON.stringify({ jsonrpc: "2.0", id: message.id, result: answer(message.method, message.params ?? {}) })}\n`);
        } catch (error) {
          socket.write(`${JSON.stringify({ jsonrpc: "2.0", id: message.id, error: { code: -32600, message: (error as Error).message } })}\n`);
        }
      }
    });
  });
  await new Promise<void>((resolve) => server!.listen(socketPath, resolve));
  const route = async (...words: string[]) => {
    const parsed = parseCliArgs(["--socket", socketPath, "--project-root", dir, ...words]);
    return extractMachineTargeting((await withChatDeviceChoice(parsed)).parsed);
  };
  return { kept, builds, plans, deviceCalls, socketPath, route };
}

describe("daex devices use on a DAEX Cloud computer", () => {
  it.each<[string, string | null, string[], string | RegExp | Record<string, unknown>]>([
    ["a cloud Mac refuses the cloud iPhone", CLOUD_MAC_ID, ["ios@cloud"], CLOUD_MAC_RUNS_ITS_OWN_SIMULATOR],
    ["retry cannot borrow a paid device", null, ["ios@cloud", "--retry"], /current personal computer/],
    ["retry cannot allow desktop access", null, ["screen@Studio", "--retry"], /current personal computer/],
    ["a cloud Linux computer keeps the cloud iPhone", CLOUD_LINUX_ID, ["ios@cloud"], { kind: "cloud" }],
    ["a cloud Mac refuses another cloud computer", CLOUD_MAC_ID, ["ios@Other lane"], /another DAEX Cloud computer/],
    ["a cloud Linux computer refuses another cloud computer", CLOUD_LINUX_ID, ["ios@Other lane"], /another DAEX Cloud computer/],
    ["a cloud Mac keeps the person's own Mac", CLOUD_MAC_ID, ["ios@Studio"], { kind: "machine", machineKey: "k-studio" }],
    ["a local computer refuses targeting a cloud lane's computer", null, ["ios@Other lane"], /private DAEX Cloud computer/],
    ["a local computer keeps the person's own Mac", null, ["ios@Studio"], { kind: "machine", machineKey: "k-studio" }],
    ["a local computer keeps app@cloud for borrowed DAEX Cloud compute", null, ["app@cloud"], { kind: "cloud" }],
    ["a cloud Linux computer refuses borrowing Linux via app@cloud", CLOUD_LINUX_ID, ["app@cloud"], /already runs on DAEX Cloud/],
    ["a cloud Linux computer allows borrowing a Mac via app@cloud --os mac", CLOUD_LINUX_ID, ["app@cloud", "--os", "mac"], { kind: "cloud", os: "mac" }],
  ])("%s", async (_name, instanceId, useArgs, expected) => {
    if (instanceId) process.env.ADE_CLOUD_INSTANCE_ID = instanceId;
    else delete process.env.ADE_CLOUD_INSTANCE_ID;
    const brain = await startBrain();
    const run = runDevicesCommand(parseCliArgs(["--socket", brain.socketPath, "--project-root", dir, "devices", "use", ...useArgs]));
    if (typeof expected === "string" || expected instanceof RegExp) {
      await expect(run).rejects.toThrow(expected);
      expect(brain.kept).toEqual([]);
    } else {
      await expect(run).resolves.toMatchObject({ exitCode: 0 });
      expect(brain.kept).toEqual([expect.objectContaining(expected)]);
    }
  });
});

it("carries devices use through local planning and remote follow-ups without accepting a planner that ignored the key", async () => {
  const brain = await startBrain();
  process.env.ADE_LANE_ID = "source";
  const prefix = ["--socket", brain.socketPath, "--project-root", dir];
  const run = (...words: string[]) => runCli([...prefix, ...words, "--json"]);
  await run("devices", "use", "ios@Studio");
  // A tracked CLI helper inherits the root's source through its own session.
  process.env.ADE_CHAT_SESSION_ID = "tracked-helper";
  process.env.ADE_ACTIVITY_SESSION_ID = "tracked-helper";
  await expect(run("apple", "plan", "test", "--path", "apps/ios")).rejects.toThrow(/did not confirm/);
  await expect(run("expo", "plan", "preview", "--ask", "--machine", "Other Mac")).rejects.toThrow(/did not confirm/);
  expect(brain.plans).toMatchObject([
    { intent: "test", path: "apps/ios", targetPreference: "machine:k-studio" },
    { intent: "preview", ask: true, targetPreference: "Other Mac" },
  ]);
  expect(await brain.route("apple", "snapshot", "--lane", "source")).toMatchObject({
    command: ["apple", "snapshot"], options: { machine: "k-studio", deviceMachineKey: "k-studio" },
  });
  expect((await brain.route("apple", "snapshot", "--lane", "elsewhere")).options.machine).toBeFalsy();
  await expect(run("apple", "launch", "--machine", "Studio", "--machine=cloud")).rejects.toThrow(/only one/);
  expect(brain.builds).toHaveLength(0);
  expect(brain.kept).toHaveLength(1);
});

it("uses the Mac source only on explicit Mac work and consumes routing flags on follow-ups", async () => {
  // Remote App Control is scoped to a matching checkout, including status.
  execFileSync("git", ["init", "-q"], { cwd: dir });
  execFileSync("git", ["remote", "add", "origin", "https://github.com/example/device-project.git"], { cwd: dir });
  const studio = { kind: "machine", machineKey: "k-studio" };
  const { route, socketPath, deviceCalls } = await startBrain((kind) => kind === "mac" ? { app: studio, screen: studio } : {});
  process.env.ADE_LANE_ID = "source";
  expect(await route("screen", "open", "Demo", "--mac-app", "--lane", "source")).toMatchObject({
    command: ["screen", "open", "Demo"], options: { machine: "k-studio" },
  });
  expect((await route("mac-desktop", "observe")).options.machine).toBe("k-studio");
  expect((await route("screen", "open", "Xcode.app")).options.machine).toBeFalsy();
  expect((await route("app", "launch", "--command", "open -a Xcode")).options.machine).toBeFalsy();
  expect((await route("app", "launch", "--", "npm", "start", "--mac-app")).options.machine).toBeFalsy();
  const status = (...flags: string[]) => runCli(["--socket", socketPath, "--project-root", dir, "app-control", "status", "--mac-app", ...flags, "--json"]);
  await status();
  if (process.platform === "darwin") await status("--here");
  else await expect(status("--here")).rejects.toThrow(/one Mac/);
  await expect(status("--machine", "Office PC")).rejects.toThrow(/verify.*Mac/);
  await status("--machine", "Mini");
  await expect(status("--here", "--machine", "Studio")).rejects.toThrow(/--here/);
  expect(deviceCalls).toMatchObject([
    { args: { machine: "k-studio" } },
    ...(process.platform === "darwin" ? [{ args: { machine: null } }] : []),
    { args: { machine: "k-mini" } },
  ]);
  for (const { args } of deviceCalls) expect(args).not.toHaveProperty("macApp");
});

it("refuses workspace sync when a saved Android key has disappeared and another computer has that name", async () => {
  const { route } = await startBrain(() => ({ android: { kind: "machine", machineKey: "Studio" } }));
  process.env.ADE_LANE_ID = "source";
  expect((await route("android", "launch", "--machine", "Box")).options.machine).toBe("Box");
  const { options } = await route("android", "launch", "--lane", "source");
  expect(options.machine).toBe("Studio");
  const connection = await createMachineRemoteConnection(options, options.machine!);
  try {
    await expect(connection.request("ade/actions/call", {
      name: "run_ade_action", arguments: { domain: "android_emulator", action: "launch", args: {} },
    })).rejects.toThrow(/confirm the saved computer/);
  } finally {
    connection.close();
  }
});

it("routes tunnel and Expo calls to the cloud phone via --machine cloud and the saved device", async () => {
  const brain = await startBrain();
  const root = fs.realpathSync(dir);
  const run = (words: string[]) => runCli(["--socket", brain.socketPath, "--project-root", root, ...words, "--json"]);
  await expect(run(["expo", "preview", "--machine", "cloud", "--path", "--expo-go"])).rejects.toThrow();
  expect((await run(["apple", "tunnel", "8081", "--machine", "cloud"])).exitCode).toBe(0);
  expect((await run(["apple", "tunnel", "status", "--machine=cloud"])).exitCode).toBe(0);
  expect((await run(["apple", "tunnel", "stop", "8081", "--machine", "cloud"])).exitCode).toBe(0);
  expect((await run(["expo", "preview", "--machine", "cloud", "--path", "apps/mobile", "--port", "8082"])).exitCode).toBe(0);
  expect((await run(["devices", "use", "ios@cloud"])).exitCode).toBe(0);
  for (const words of [
    ["apple", "run", "--on", "my-iphone"],
    ["apple", "devices", "--physical"],
    ["apple", "share", "--path", "app"],
    ["expo", "preview", "--phone"],
  ]) {
    const parsed = parseCliArgs(["--socket", brain.socketPath, ...words]);
    expect(await withChatDeviceChoice(parsed)).toEqual({ parsed, cloudIphone: false });
  }
  const local = parseCliArgs(["--socket", brain.socketPath, "apple", "snapshot", "--here"]);
  expect(await withChatDeviceChoice(local)).toMatchObject({ parsed: { command: ["apple", "snapshot"] }, cloudIphone: false });
  await expect(withChatDeviceChoice(parseCliArgs(["apple", "snapshot", "--machine", "cloud", "--here"]))).rejects.toThrow();
  expect((await run(["expo", "preview", "--path=--mobile"])).exitCode).toBe(0);
  expect((await run(["expo", "status"])).exitCode).toBe(0);
  expect((await run(["expo", "stop"])).exitCode).toBe(0);
  expect(brain.deviceCalls).toEqual([
    { action: "tunnelStart", args: expect.objectContaining({ localPort: 8081 }) },
    { action: "tunnelStatus", args: expect.any(Object) },
    { action: "tunnelStop", args: expect.objectContaining({ localPort: 8081 }) },
    { action: "expoPreview", args: expect.objectContaining({ root, path: "apps/mobile", port: 8082 }) },
    { action: "expoPreview", args: expect.objectContaining({ root, path: "--mobile" }) },
    { action: "expoStatus", args: expect.objectContaining({ root }) },
    { action: "expoStop", args: expect.objectContaining({ root }) },
  ]);
});

describe("daex apple --machine cloud on a DAEX Cloud computer", () => {
  it.each([
    ["a cloud Mac refuses a start", CLOUD_MAC_ID, ["start"], CLOUD_MAC_RUNS_ITS_OWN_SIMULATOR],
    ["a cloud Mac refuses a verb that uses the phone", CLOUD_MAC_ID, ["tap", "10", "20"], CLOUD_MAC_RUNS_ITS_OWN_SIMULATOR],
    ["a cloud Mac still stops a running phone", CLOUD_MAC_ID, ["stop"], null],
    ["a cloud Mac still reads the status", CLOUD_MAC_ID, [], null],
    ["a cloud Linux computer starts it", CLOUD_LINUX_ID, ["start"], null],
  ])("%s", (_name, instanceId, command, expected) => {
    process.env.ADE_CLOUD_INSTANCE_ID = instanceId;
    expect(cloudIphoneCommandRefusal(command)).toBe(expected);
  });
});

/**
 * The folder a cloud build uploads: `--project-root` names it before `apple`
 * or after the verb, as on a Mac's `daex apple`. Read after the verb only by
 * the cloud path, it was dropped, and the build silently uploaded whatever
 * checkout the command ran in.
 */
describe("daex apple --machine cloud builds the --project-root folder", () => {
  it.each([
    ["before apple", (root: string) => ["--project-root", root, "apple", "build", "--machine", "cloud"]],
    ["after the verb", (root: string) => ["apple", "build", "--machine", "cloud", "--project-root", root]],
    ["after the verb, with =", (root: string) => ["apple", "release", "--upload", "--machine", "cloud", `--project-root=${root}`, "--build-number", "7"]],
  ])("%s", async (_name, argv) => {
    const brain = await startBrain();
    const root = fs.realpathSync(fs.mkdtempSync(path.join(dir, "app-")));
    const result = await runCli(["--socket", brain.socketPath, ...argv(root), "--json"]);
    expect(result.exitCode).toBe(0);
    expect(brain.builds).toHaveLength(1);
    expect(fs.realpathSync(String(brain.builds[0]!.root))).toBe(root);
  });
});

/**
 * Cross-machine read-only capability discovery across local Mac, Windows,
 * Linux, Cloud Mac, Cloud Linux, offline machines and older runtimes:
 * verifies real status propagation, `unknown` on missing/remote-only fields,
 * agent-lane vs personal-screen separation, zero mutating calls, and zero
 * personal-content leakage (window titles / copilot targetContext).
 */
describe("cross-machine read-only desktop capability discovery", () => {
  async function startCapabilitiesBrain() {
    const called: Array<{ method: string; domain?: string; action?: string; machine?: string; wake?: unknown }> = [];
    const socketPath = localTestSocketPath(dir, "caps.sock");
    const roster = [
      { machineKey: "k-here", name: "MacBook Pro", online: true, isThisMachine: true, platform: process.platform },
      ...["k-win", "k-locked", "k-disconnected"].map((machineKey) => ({
        machineKey, name: machineKey === "k-win" ? "Windows PC" : machineKey, online: true, platform: "win32",
        loadStatus: "healthy", checksAllowed: true,
        ...(machineKey === "k-locked" ? {} : { checksAllowedExplicit: machineKey === "k-win" }),
        projects: [{ projectId: "p-" + machineKey, name: "app", exists: true, lastOpenedAt: 100 }],
      })),
      { machineKey: "k-linux", name: "Linux Box", online: true, platform: "linux", projects: [{ projectId: "p-lin", name: "app", exists: true, lastOpenedAt: 100 }] },
      { machineKey: "k-cloud-mac", name: "Cloud Mac Lane", online: true, platform: "darwin", projects: [{ projectId: "p-cm", name: "app", exists: true, lastOpenedAt: 100 }] },
      { machineKey: "k-cloud-linux", name: "Cloud Linux Lane", online: true, platform: "linux", projects: [{ projectId: "p-cl", name: "app", exists: true, lastOpenedAt: 100 }] },
      { machineKey: "k-older-mac", name: "Older Mac", online: true, platform: "darwin", projects: [{ projectId: "p-om", name: "app", exists: true, lastOpenedAt: 100 }] },
      { machineKey: "k-offline", name: "Sleeping Mac", online: false, platform: "darwin", lastSeenAt: "2026-12-18T10:00:00.000Z" },
      { machineKey: "k-noproj", name: "Idle PC", online: true, platform: "win32", projects: [] },
    ];
    const remoteScreenStatus: Record<string, Record<string, unknown>> = {
      "k-win": {
        platform: "win32",
        supported: true,
        driver: { state: "running", message: "ok" },
        display: null,
        lanes: [],
        windows: [{ id: 1, appName: "Notepad", title: "Personal Bank Statement - Secret" }],
        windowsDesktop: {
          state: "ready",
          locked: false,
          childSessionsEnabled: true,
          remoteDesktopAllowed: true,
          passwordSaved: true,
          hostIsConsoleSession: true,
          privateAvailable: true,
          privateUnavailableReason: null,
          seatMode: null,
        },
      },
      "k-locked": {
        platform: "win32", supported: true, display: { seatMode: "private" }, stream: { running: true },
        windowsDesktop: { state: "locked", locked: true, privateAvailable: false, privateUnavailableReason: "locked" },
      },
      "k-disconnected": {
        platform: "win32", supported: true, display: { seatMode: "shared" },
        windowsDesktop: { state: "not_console_session", hostIsConsoleSession: false, privateAvailable: false },
      },
      "k-linux": {
        platform: "linux",
        supported: true,
        driver: { state: "running", message: "ok" },
        display: null,
        lanes: [],
        linuxDesktop: { missing: ["ffmpeg-encoder"], encoder: null, installCommand: null },
      },
      "k-cloud-mac": {
        platform: "darwin",
        supported: true,
        cloudMac: true,
        driver: { state: "running", message: "ok" },
        permissions: { screenRecording: "granted", accessibility: "granted" },
        displayMode: "virtual",
        display: { mode: "virtual", width: 1920, height: 1080 },
        lanes: [{ laneId: "l-1", streaming: true, windowCount: 1 }],
      },
      "k-cloud-linux": {
        platform: "linux",
        supported: true,
        driver: { state: "running", message: "ok" },
        display: null,
        lanes: [],
        linuxDesktop: { missing: [], encoder: "x264", installCommand: null },
      },
      // Older Mac runtime omitting permissions object: must report `unknown`, never guess.
      "k-older-mac": {
        platform: "darwin",
        supported: true,
        driver: { state: "running", message: "ok" },
        displayMode: "virtual",
        display: null,
        lanes: [],
      },
    };
    const answer = (method: string, params: Record<string, any>): unknown => {
      if (method === "ade/initialize") return { serverInfo: { name: "test" }, capabilities: {}, runtimeInfo: { defaultRole: "agent" } };
      if (method === "machines.list") {
        called.push({ method });
        return { state: "ok", machines: roster };
      }
      if (method === "cloud.call") {
        called.push({ method, action: String(params.action ?? "") });
        return {
          result: {
            machines: [
              { machineKey: "k-cloud-mac", instanceId: CLOUD_MAC_ID, mac: { phase: "running" } },
              { machineKey: "k-cloud-linux", instanceId: CLOUD_LINUX_ID },
            ],
          },
        };
      }
      if (method === "projects.add") return {};
      if (method === "machines.workspaceSync") return { version: 1 };
      if (method === "machines.call") {
        const target = String(params.machine ?? "");
        const req = params.request?.params ?? {};
        const args = req.arguments ?? {};
        called.push({ method, machine: target, domain: args.domain, action: args.action, wake: params.wake });
        if (args.domain === "android_emulator" && args.action === "getStatus") {
          return {
            machine: { key: target, name: target },
            result: { structuredContent: { domain: args.domain, action: args.action, result: {} } },
          };
        }
        if (args.domain === "mac_desktop" && args.action === "getStatus" && target in remoteScreenStatus) {
          return {
            machine: { key: target, name: target },
            result: { structuredContent: { domain: "mac_desktop", action: "getStatus", result: remoteScreenStatus[target] } },
          };
        }
        throw new Error(`unexpected remote ${target} ${args.domain}.${args.action}`);
      }
      if (method === "ade/actions/call") {
        const call = params.arguments ?? {};
        called.push({ method, domain: call.domain, action: call.action });
        if (call.domain === "android_emulator" && call.action === "getStatus") {
          return { domain: call.domain, action: call.action, result: {} };
        }
        if (call.domain === "chat" && call.action === "getDeviceSources") {
          return { domain: "chat", action: "getDeviceSources", result: { sessionId: "chat-1", sources: {} } };
        }
        if (call.domain === "mac_desktop" && call.action === "getStatus") {
          return {
            domain: "mac_desktop",
            action: "getStatus",
            result: {
              platform: process.platform,
              supported: true,
              driver: { state: "running", message: "ok" },
              permissions: { screenRecording: "granted", accessibility: "denied" },
              displayMode: "virtual",
              display: null,
              lanes: [],
              windows: [{ id: 9, appName: "1Password", title: "Personal Vault - Top Secret" }],
              ...(process.platform === "win32"
                ? { windowsDesktop: { state: "ready", locked: false, childSessionsEnabled: true, remoteDesktopAllowed: true, passwordSaved: true, hostIsConsoleSession: true, privateAvailable: true, privateUnavailableReason: null, seatMode: null } }
                : {}),
              ...(process.platform === "linux"
                ? { linuxDesktop: { missing: [], encoder: "x264", installCommand: null } }
                : {}),
            },
          };
        }
        if (call.domain === "copilot" && call.action === "getStatus") {
          return {
            domain: "copilot",
            action: "getStatus",
            result: {
              supported: process.platform === "darwin" || process.platform === "win32",
              active: false,
              mode: null,
              targetContext: { app: "SecretPasswordManager" },
            },
          };
        }
        throw new Error(`unexpected local ${call.domain}.${call.action}`);
      }
      throw new Error(`unexpected method ${method}`);
    };
    server = net.createServer((socket) => {
      let buffer = "";
      socket.on("data", (chunk) => {
        buffer += chunk;
        for (let index = buffer.indexOf("\n"); index >= 0; index = buffer.indexOf("\n")) {
          const line = buffer.slice(0, index);
          buffer = buffer.slice(index + 1);
          if (!line.trim()) continue;
          const message = JSON.parse(line) as { id?: number; method: string; params?: Record<string, unknown> };
          if (message.id === undefined) continue;
          try {
            socket.write(`${JSON.stringify({ jsonrpc: "2.0", id: message.id, result: answer(message.method, message.params ?? {}) })}\n`);
          } catch (error) {
            socket.write(`${JSON.stringify({ jsonrpc: "2.0", id: message.id, error: { code: -32600, message: (error as Error).message } })}\n`);
          }
        }
      });
    });
    await new Promise<void>((resolve) => server!.listen(socketPath, resolve));
    return { called, socketPath };
  }

  it("requires explicit opt-in even when an older roster reports healthy peers as allowed", async () => {
    const { socketPath } = await startCapabilitiesBrain();
    const args = ["--socket", socketPath, "--project-root", dir, "devices", "--kind", "android"];
    const { output } = await runCli([...args, "--text"]);
    expect(output).toContain("Windows PC: healthy · checks: auto");
    expect(output).toContain("k-locked: healthy · checks: ask");
    expect(output).toContain("k-disconnected: healthy · checks: ask");
    const { devices } = JSON.parse((await runCli([...args, "--json"])).output);
    expect(devices).toEqual(expect.arrayContaining([
      expect.objectContaining({ machineKey: "k-win", checksAllowed: true, checksAllowedExplicit: true }),
      expect.objectContaining({ machineKey: "k-locked", checksAllowed: false }),
      expect.objectContaining({ machineKey: "k-disconnected", checksAllowed: false }),
    ]));
  });

  it("reports consistent read-only summaries across environments in daex devices and daex machines list --capabilities without leaking personal contents or mutating state", async () => {
    const brain = await startCapabilitiesBrain();
    const devicesRes = await runCli(["--socket", brain.socketPath, "--project-root", dir, "devices", "--kind", "screen", "--json"]);
    expect(devicesRes.exitCode).toBe(0);
    const devicesJson = JSON.parse(devicesRes.output) as { machines: Array<Record<string, any>> };

    const machinesRes = await runCli(["--socket", brain.socketPath, "--project-root", dir, "machines", "list", "--capabilities", "--json"]);
    expect(machinesRes.exitCode).toBe(0);
    const machinesJson = JSON.parse(machinesRes.output) as { capabilities: Array<Record<string, any>>; machines: Array<Record<string, any>> };

    const machinesText = await runCli(["--socket", brain.socketPath, "--project-root", dir, "machines", "list", "--capabilities", "--text"]);
    expect(machinesText.exitCode).toBe(0);

    // Personal contents from status / copilot must never leak into JSON or text output.
    for (const raw of [devicesRes.output, machinesRes.output, machinesText.output]) {
      expect(raw).not.toContain("Personal Bank Statement");
      expect(raw).not.toContain("Personal Vault");
      expect(raw).not.toContain("SecretPasswordManager");
    }

    // Both entry points produce the exact same per-machine capability summary.
    expect(machinesJson.capabilities).toEqual(devicesJson.machines);
    const byKey = new Map(devicesJson.machines.map((m) => [m.machineKey, m]));

    // Remote Windows PC: private lane ready (direct real input), remote personal screen unknown.
    const win = byKey.get("k-win")!;
    expect(win.environment).toBe("local_windows");
    expect(win.agentLane.viewing.state).toBe("available");
    expect(win.agentLane.input).toMatchObject({ state: "available", realInput: "direct" });
    expect(win.agentLane.streaming.state).toBe("available");
    expect(win.personalScreen).toMatchObject({
      agentAccess: "none",
      viewing: { state: "unknown" },
      input: { state: "unknown" },
      streaming: { state: "unknown", ownerSharing: "unknown" },
    });

    // Both kinds of display can survive a lock or loss of the console session.
    for (const key of ["k-locked", "k-disconnected"]) {
      const lane = byKey.get(key)!.agentLane;
      expect(lane.viewing).toMatchObject({ state: "blocked", active: true });
      expect(lane.input).toMatchObject({ state: "blocked", active: true });
      expect(lane.streaming).toMatchObject({ state: "blocked", active: key === "k-locked" });
    }

    // Remote Linux with missing H.264 encoder: viewing & input available, streaming blocked, personal unsupported.
    const linux = byKey.get("k-linux")!;
    expect(linux.environment).toBe("local_linux");
    expect(linux.agentLane.viewing.state).toBe("available");
    expect(linux.agentLane.input).toMatchObject({ state: "available", realInput: "direct" });
    expect(linux.agentLane.streaming.state).toBe("blocked");
    expect(linux.agentLane.streaming.reason).toMatch(/H\.264/i);
    expect(linux.personalScreen.streaming).toMatchObject({ state: "unsupported", ownerSharing: "unsupported" });

    // A cloud computer is private to its own lane. Even a read-only probe must not dial it.
    for (const key of ["k-cloud-mac", "k-cloud-linux"]) {
      expect(byKey.has(key)).toBe(false);
      expect(machinesJson.machines.find((m) => m.machineKey === key)).toMatchObject({
        cloud: true, capabilities: null,
      });
      expect(brain.called.some((call) => call.machine === key)).toBe(false);
    }

    // Older Mac omitting permissions: must report unknown, never assume granted.
    const olderMac = byKey.get("k-older-mac")!;
    expect(olderMac.agentLane.viewing.state).toBe("unknown");
    expect(olderMac.agentLane.input).toMatchObject({ state: "unknown", realInput: "refused_remote" });
    expect(olderMac.agentLane.streaming.state).toBe("unknown");
    expect(olderMac.personalScreen.streaming).toMatchObject({ state: "unknown", ownerSharing: "unknown" });

    // Offline machine and online machine without an open project: never dialed, all unknown.
    for (const key of ["k-offline", "k-noproj"]) {
      const entry = byKey.get(key)!;
      expect(entry.statusRead).toBe("unavailable");
      expect(entry.agentLane.viewing.state).toBe("unknown");
      expect(entry.agentLane.input.state).toBe("unknown");
      expect(entry.agentLane.streaming.state).toBe("unknown");
      expect(entry.personalScreen.streaming.state).toBe("unknown");
      expect(brain.called.some((c) => c.machine === key)).toBe(false);
    }

    // Only read-only actions ran, and no remote call requested waking a machine.
    for (const entry of brain.called) {
      if (entry.method === "machines.call") expect(entry.wake).not.toBe(true);
      if (entry.domain === "mac_desktop") expect(entry.action).toBe("getStatus");
      if (entry.domain === "copilot") expect(entry.action).toBe("getStatus");
    }

    // Local Mac host verifies Accessibility denial blocks lane input while Screen Recording stays available.
    if (process.platform === "darwin") {
      const here = byKey.get("k-here")!;
      expect(here.environment).toBe("local_mac");
      expect(here.agentLane.viewing.state).toBe("available");
      expect(here.agentLane.input).toMatchObject({ state: "blocked", realInput: "lease_required" });
      expect(here.agentLane.streaming.state).toBe("available");
      expect(here.personalScreen.agentAccess).toBe("scout_local_only");
    }

    // `machines list --capabilities` rejects a machine selector like `machines list`.
    await expect(runCli(["--socket", brain.socketPath, "--project-root", dir, "machines", "list", "--capabilities", "Windows PC"])).rejects.toThrow(/does not accept a machine selector/i);

    // M7 + M5: Human `daex machines list` renders `load` and `checks` columns when enriched, preserves
    // `isThisMachine` ("here") and directory-object `cloud` ("ask (cloud)"), and keeps 5 columns otherwise.
    const enrichedHuman = formatAccountMachines({
      state: "ok",
      machines: [
        {
          machineKey: "self-1",
          name: "This Mac",
          online: true,
          isThisMachine: true,
          loadStatus: "healthy",
          loadSummary: "CPU 8%, 32 GB free",
          checksAllowed: true,
        },
        {
          machineKey: "studio-1",
          name: "Mac Studio",
          online: true,
          loadStatus: "healthy",
          loadSummary: "CPU 12%, 24 GB free",
          checksAllowed: true,
          checksAllowedExplicit: true,
        },
        {
          machineKey: "cloud-1",
          name: "Cloud Box",
          online: true,
          cloud: { state: "running", stateAt: Date.now() },
          checksAllowed: false,
        },
      ],
    });
    expect(enrichedHuman).toContain("load");
    expect(enrichedHuman).toContain("checks");
    expect(enrichedHuman).toContain("healthy (CPU 12%, 24 GB free)");
    expect(enrichedHuman).toContain("here");
    expect(enrichedHuman).toContain("auto");
    expect(enrichedHuman).toContain("ask (cloud)");
    expect(enrichedHuman).not.toContain("ask (setting off)");

    const legacyHuman = formatAccountMachines({
      state: "ok",
      machines: [{ machineKey: "studio-1", name: "Mac Studio", online: true }],
    });
    expect(legacyHuman).not.toContain("checks");
  });
});
