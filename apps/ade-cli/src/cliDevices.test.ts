import fs from "node:fs";
import net from "node:net";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { parseCliArgs, runCli } from "./cli";
import { CLOUD_MAC_RUNS_ITS_OWN_SIMULATOR, cloudIphoneCommandRefusal, runDevicesCommand, withChatDeviceChoice } from "./cliDevices";
import { localTestSocketPath } from "./test/localSocket";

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
async function startBrain() {
  const kept: unknown[] = [];
  const builds: Array<Record<string, unknown>> = [];
  const deviceCalls: Array<{ action: string; args: unknown }> = [];
  const socketPath = localTestSocketPath(dir, "b.sock");
  const answer = (method: string, params: Record<string, any>): unknown => {
    if (method === "ade/initialize") return { serverInfo: { name: "test" }, capabilities: {}, runtimeInfo: { defaultRole: "agent" } };
    if (method === "machines.list") return { state: "ok", machines: ROSTER };
    if (method === "cloud.call") return { result: { machines: [{ machineKey: "k-here" }, { machineKey: "k-other-cloud" }] } };
    if (method === "projects.add") return {};
    const call = method === "ade/actions/call" ? params.arguments ?? {} : {};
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
      return { domain: "chat", action: call.action, result: { sessionId: "chat-1", sources: { ios: kept.at(-1) } } };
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
  return { kept, builds, deviceCalls, socketPath };
}

describe("daex devices use on a DAEX Cloud computer", () => {
  it.each([
    ["a cloud Mac refuses the cloud iPhone", CLOUD_MAC_ID, "ios@cloud", CLOUD_MAC_RUNS_ITS_OWN_SIMULATOR],
    ["a cloud Linux computer keeps the cloud iPhone", CLOUD_LINUX_ID, "ios@cloud", { kind: "cloud" }],
    ["a cloud Mac refuses another cloud computer", CLOUD_MAC_ID, "ios@Other lane", /another DAEX Cloud computer/],
    ["a cloud Linux computer refuses another cloud computer", CLOUD_LINUX_ID, "ios@Other lane", /another DAEX Cloud computer/],
    ["a cloud Mac keeps the person's own Mac", CLOUD_MAC_ID, "ios@Studio", { kind: "machine", machineKey: "k-studio" }],
    ["a local computer refuses targeting a cloud lane's computer", null, "ios@Other lane", /DAEX Cloud lane's own computer/],
    ["a local computer keeps the person's own Mac", null, "ios@Studio", { kind: "machine", machineKey: "k-studio" }],
    ["a local computer keeps app@cloud for borrowed DAEX Cloud compute", null, "app@cloud", { kind: "cloud" }],
    ["a cloud Linux computer refuses borrowing another cloud runner via app@cloud", CLOUD_LINUX_ID, "app@cloud", /already runs on DAEX Cloud/],
  ])("%s", async (_name, instanceId, id, expected) => {
    if (instanceId) process.env.ADE_CLOUD_INSTANCE_ID = instanceId;
    else delete process.env.ADE_CLOUD_INSTANCE_ID;
    const brain = await startBrain();
    const run = runDevicesCommand(parseCliArgs(["--socket", brain.socketPath, "--project-root", dir, "devices", "use", id]));
    if (typeof expected === "string" || expected instanceof RegExp) {
      await expect(run).rejects.toThrow(expected);
      expect(brain.kept).toEqual([]);
    } else {
      await expect(run).resolves.toMatchObject({ exitCode: 0 });
      expect(brain.kept).toEqual([expect.objectContaining(expected)]);
    }
  });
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
