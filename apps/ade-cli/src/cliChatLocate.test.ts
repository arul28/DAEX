import fs from "node:fs";
import net from "node:net";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { quotePrintedWord } from "../../desktop/src/shared/shell";
import { buildCliPlan, parseCliArgs, runCli } from "./cli";
import { chatIdForLookup, routedFromForeignChatId } from "./cliChatLocate";
import { extractMachineTargeting } from "./cliMachineTargeting";

let dir: string;
let server: net.Server | null = null;

beforeEach(() => {
  dir = fs.mkdtempSync(path.join(os.tmpdir(), "ade-chat-locate-"));
  vi.stubEnv("ADE_HOME", path.join(dir, "home"));
  vi.stubEnv("ADE_REMOTE_MCP_CONNECTION_ID", "");
});

afterEach(async () => {
  if (server) await new Promise<void>((resolve) => server!.close(() => resolve()));
  server = null;
  vi.unstubAllEnvs();
  fs.rmSync(dir, { recursive: true, force: true });
});

// Windows serves a named pipe, never a socket file.
const socketPath = () => process.platform === "win32" ? `\\\\.\\pipe\\${path.basename(dir)}` : path.join(dir, "b.sock");

it("arms a live CLI webhook and names its DAEX card in the inbox", async () => {
  const armed: string[] = [];
  const sessionId = "cli-child";
  fs.mkdirSync(path.join(dir, ".ade"));
  const remoteId = "remote-cli";
  const webhooks = new Set([remoteId]);
  const calls = await startBrain((method, params) => {
    if (method === "machines.list") return { state: "ok", machines: [{ name: "Studio", machineKey: "studio", online: true }] };
    const remote = method === "machines.call";
    if (remote && params.request.method === "chats.locate") {
      return { result: { found: params.request.params.sessionId === remoteId, scope: { kind: "project", projectId: "other" } } };
    }
    const { domain, action, args, argsList } = (remote ? params.request.params : params).arguments ?? {};
    if (remote) {
      const result = action === "getTurnStatus" ? { sessionId: remoteId, phase: "running" }
        : action === "listWebhooks" ? [...webhooks].map((sessionId) => ({ sessionId }))
        : action === "cancelWebhook" ? { cancelled: Number(webhooks.delete(args.sessionId)) } : null;
      return { machine: { name: "Studio" }, result: { domain, action, result } };
    }
    if (action === "listWebhooks") return { domain, action, result: [] };
    if (action === "cancelWebhook") return { domain, action, result: { cancelled: 0 } };
    if (action === "getTurnStatus") return { domain, action, result: argsList[0] === sessionId
      ? { sessionId, phase: "running", cliSession: { status: "running" } } : null };
    if (action === "armWebhook") armed.push(args.sessionId);
    if (action === "list") return { domain, action, result: [{
      id: sessionId, toolType: "codex", status: "running", attentionSource: "provider_structured", attentionRequestedAt: new Date().toISOString(),
    }] };
    if (action === "listPendingInputs") return { domain, action, result: {
      requests: [{ requestId: "review", title: "Review changes", kind: "approval" },
        { requestId: "cli-card:status", title: "Build", kind: "question", blocking: false, providerMetadata: { cliCard: {} } }],
    } };
    return {};
  });
  const chat = (...args: string[]) => runCli(["--socket", socketPath(), "--project-root", dir, "--json", "chat", ...args]);
  expect((await chat("notify", sessionId, "--url", "https://hooks.example.com/cli")).exitCode).toBe(0);
  await expect(chat("notify", "missing-cli", "--url", "https://hooks.example.com/cli")).rejects.toThrow(/not found/);
  expect(calls).toContainEqual({ method: "chats.locate", params: { sessionId: "missing-cli" } });
  expect(calls.some(({ method }) => method === "machines.list")).toBe(true);
  expect(armed).toEqual([sessionId]);
  calls.length = 0;
  expect(JSON.parse((await chat("notify", "--list")).output)).toEqual([]);
  expect(JSON.parse((await chat("notify", sessionId, "--cancel")).output)).toEqual({ cancelled: 0 });
  expect(calls.some(({ method }) => method === "chats.locate")).toBe(false);
  expect(JSON.parse((await chat("notify", remoteId, "--list")).output)).toEqual([{ sessionId: remoteId }]);
  expect(JSON.parse((await chat("notify", remoteId, "--cancel")).output)).toEqual({ cancelled: 1 });
  expect(webhooks.size).toBe(0);
  const inbox = await chat("inbox");
  expect(JSON.parse(inbox.output).items).toMatchObject([{
    sessionId, kind: "approval", requestId: "review", respond: expect.arrayContaining(["daex chat respond cli-child --item review --approve"]),
  }, { requestId: "cli-card:status", respond: [] }]);
});

const DROP_CONNECTION = Symbol("the brain closes the socket instead of an answer");

/** This machine's brain, answering only what routing a remote parent asks. */
async function startBrain(answer: (method: string, params: Record<string, any>) => unknown) {
  const calls: Array<{ method: string; params: unknown }> = [];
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
        let reply: Record<string, unknown>;
        try {
          if (message.method === "ade/initialize") {
            reply = { result: { serverInfo: { name: "test" }, capabilities: {}, runtimeInfo: { defaultRole: "cto" } } };
          } else {
            calls.push({ method: message.method, params: message.params });
            const result = answer(message.method, message.params ?? {});
            if (result === DROP_CONNECTION) return void socket.destroy();
            reply = { result: result ?? {} };
          }
        } catch (error) {
          reply = { error: { code: -32602, message: (error as Error).message } };
        }
        socket.write(`${JSON.stringify({ jsonrpc: "2.0", id: message.id, ...reply })}\n`);
      }
    });
  });
  await new Promise<void>((resolve) => server!.listen(socketPath(), resolve));
  return calls;
}

it("routes a bare parent UUID without consuming its piped message as a selector", async () => {
  const id = "f4880297-a107-482e-b760-43658e04a03c";
  const message = "first line\nsecond line\n";
  const read = vi.spyOn(fs, "readSync");
  try {
    vi.stubEnv("ADE_PARENT_CHAT_SESSION_ID", "remote:device-a:" + id);
    // A brain with no record of this caller (an older one refuses the method):
    // the id's own device stays the pin.
    await startBrain((method) => {
      throw new Error(`Method not found: ${method}`);
    });
    const parsed = extractMachineTargeting(parseCliArgs(["--socket", socketPath(), "chat", "message", id, "--text-file", "-"]));
    expect(chatIdForLookup(parsed)).toBe(id);
    const routed = await routedFromForeignChatId(parsed);
    expect(routed.options.machine).toBe("device-a");
    read.mockImplementationOnce((_fd, buffer) => Buffer.from(message).copy(new Uint8Array(buffer.buffer, buffer.byteOffset, buffer.byteLength))).mockReturnValueOnce(0);
    expect(buildCliPlan(routed.command, routed.options)).toMatchObject({
      steps: [{ params: { arguments: { action: "messageSession", args: { sessionId: id, text: message.trimEnd() } } } }],
    });
  } finally {
    read.mockRestore();
  }
});

// A subagent started from another computer carries `remote:<pairing id>:<chat>`.
// The pairing id is the caller's per-pairing sync id, which the account
// directory never lists, so the chat must travel by the machine key the brain
// recorded for that exact caller, and an explicit `--machine` may only agree.
const PARENT_CHAT = "0b3a5c1e-9d2f-4e7a-8c6b-1f2e3d4c5b6a";
const PARENT = `remote:pairing-1234:${PARENT_CHAT}`;
const MACHINES = [
  { machineKey: "machine-key-studio", deviceId: "sync-device-studio", name: "Studio" },
  { machineKey: "machine-key-laptop", deviceId: "sync-device-laptop", name: "Laptop" },
];

async function routeParent(extra: string[], recordedKey: string | null) {
  vi.stubEnv("ADE_PARENT_CHAT_SESSION_ID", PARENT);
  const calls = await startBrain((method, params) => {
    if (method === "chats.foreignMachine") return { machineKey: recordedKey };
    if (method === "account.call") {
      const machine = MACHINES.find((entry) => entry.name.toLowerCase() === String(params.args?.machine).toLowerCase());
      if (!machine) throw new Error(`Account machine not found: ${params.args?.machine}`);
      return { domain: "account", action: "showMachine", result: { state: "ok", machine } };
    }
    throw new Error(`unexpected ${method}`);
  });
  const parsed = extractMachineTargeting(parseCliArgs(["--socket", socketPath(), "chat", "message", PARENT, "--text", "done", ...extra]));
  return { routed: await routedFromForeignChatId(parsed), calls };
}

it("routes a remote parent by the machine key recorded for that caller, not its pairing id", async () => {
  const { routed, calls } = await routeParent([], "machine-key-studio");
  expect(routed.options.machine).toBe("machine-key-studio");
  expect(routed.command).toContain(PARENT_CHAT);
  expect(routed.command).not.toContain(PARENT);
  expect(calls).toEqual([{ method: "chats.foreignMachine", params: { sessionId: PARENT } }]);
});

it.each<[string, string[], string | null, string | RegExp]>([
  // Still sent by the pinned key, never by the typed name.
  ["a name that resolves to the pinned machine is accepted", ["--machine", "Studio"], "machine-key-studio", "machine-key-studio"],
  ["a name for another machine is refused", ["--machine", "Laptop"], "machine-key-studio", /Drop --machine Laptop/],
  // Without a record the pairing id is the pin, and no listed machine has it.
  ["with no record, no name matches the pairing id", ["--machine", "Studio"], null, /Drop --machine Studio/],
])("an explicit --machine on a remote parent: %s", async (_label, extra, recordedKey, expected) => {
  const outcome = routeParent(extra, recordedKey);
  if (typeof expected === "string") expect((await outcome).routed.options.machine).toBe(expected);
  else await expect(outcome).rejects.toThrow(expected);
});

it.each<["chat" | "cli", string, string, string, string]>([
  ["chat", "its chat did not start", "createSession", "The provider is not signed in.", "new"],
  ["cli", "its chat did not start", "start_cli_session", "The shell did not start.", "new"],
  ["chat", "answer about its chat got lost", "createSession", "Studio did not answer chat.createSession within 2m. It may still have run there.", "chat list --lane lane-made --text`"],
  ["chat", "lane \"fix-login\" may exist", "create_lane", "The connection to Studio dropped during create_lane. It may or may not have run there; check before repeating it.", "lanes list --text`"],
])("names the command that goes on when a start in a new lane fails: %s, %s", async (surface, message, failing, cause, firstCommand) => {
  await startBrain((_method, params) => {
    const call = params.arguments?.action ?? params.name;
    if (call === failing) throw new Error(cause);
    return call === "create_lane" ? { lane: { id: "lane-made" } } : {};
  });
  const failure = await runCli([
    "--socket", socketPath(), "--project-root", dir, "new", surface, "--lane", "auto", "--lane-name", "fix-login",
    "--provider", "codex", "--model", "openai/gpt-5.6-sol", "--prompt", "Fix login",
  ]).then(() => null, (error: { message: string; details: { nextAction: string } }) => error);
  expect(failure?.message).toContain(message);
  const daex = `daex --socket ${quotePrintedWord(socketPath())} --project-root ${quotePrintedWord(dir)}`;
  expect(failure?.details.nextAction).toContain(`\`${daex} ${firstCommand}`);
  const unsent = `${daex} chat message <its id> --kind auto --text "<the same prompt>"`;
  expect(failure?.details.nextAction.includes(unsent)).toBe(message.startsWith("answer about its chat"));
  const lane = failing === "create_lane" ? "<its id>" : "lane-made";
  expect(failure?.details.nextAction)
    .toContain(`${daex} new ${surface} --lane ${lane} --provider codex --model openai/gpt-5.6-sol --prompt "<the same prompt>"`);
});

it.each<[string, string | null, string?]>([
  ["refused", "The provider is not signed in."],
  ["lost with the connection to the other computer", "The connection to Studio dropped during chat.messageSession. It may or may not have run there; check before repeating it.", " --machine Studio --machine-project Website"],
  ["lost with the brain's own socket", null],
])("keeps the target, and wants the whole transcript read before a second send, when a new chat's first message is %s", async (kind, cause, machine = "") => {
  await startBrain((method, params) => {
    const there = method === "machines.call";
    const request = there ? params.request.params : params;
    const call = request.arguments?.action ?? request.name;
    const made = call === "createSession" ? { sessionId: "chat-new" } : {};
    if (call !== "messageSession") return there ? { machine: { name: "Studio" }, result: made } : made;
    if (cause) throw new Error(cause);
    return DROP_CONNECTION;
  });
  const failure = await runCli([
    "--socket", socketPath(), "--project-root", dir, "new", "chat", "--lane", "lane-1", ...machine.split(" ").filter(Boolean),
    "--provider", "codex", "--model", "openai/gpt-5.6-sol", "--prompt", "Fix login",
  ]).then(() => null, (error: { details: { nextAction: string } }) => error);
  const next = failure?.details.nextAction ?? "";
  const daex = `daex --socket ${quotePrintedWord(socketPath())} --project-root ${quotePrintedWord(dir)}`;
  const send = next.indexOf(`\`${daex} chat message chat-new --kind auto${machine} --text "<prompt>"\``);
  expect(send).toBeGreaterThan(0);
  if (kind === "refused") return expect(next).not.toContain("chat read");
  // A read of the newest entries can miss a prompt that arrived: every page comes before the send.
  expect(next).not.toContain("--limit");
  const firstPage = next.indexOf(`\`${daex} chat read chat-new${machine} --page --text\``);
  const olderPage = next.indexOf(`\`${daex} chat read chat-new${machine} --page --cursor <n> --text\``);
  expect(firstPage).toBeGreaterThan(0);
  expect(olderPage).toBeGreaterThan(firstPage);
  expect(send).toBeGreaterThan(olderPage);
});
