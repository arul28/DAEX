import fs from "node:fs";
import { expect, it, vi } from "vitest";
import { buildCliPlan, parseCliArgs } from "./cli";
import { chatIdForLookup, routedFromForeignChatId, type ForeignChatBrain } from "./cliChatLocate";
import { extractMachineTargeting } from "./cliMachineTargeting";

it("routes a bare parent UUID without consuming its piped message as a selector", async () => {
  const id = "f4880297-a107-482e-b760-43658e04a03c";
  const message = "first line\nsecond line\n";
  const read = vi.spyOn(fs, "readSync");
  try {
    vi.stubEnv("ADE_REMOTE_MCP_CONNECTION_ID", "");
    vi.stubEnv("ADE_PARENT_CHAT_SESSION_ID", "remote:device-a:" + id);
    const parsed = extractMachineTargeting(parseCliArgs(["chat", "message", id, "--text-file", "-"]));
    expect(chatIdForLookup(parsed)).toBe(id);
    // No brain to ask: the id's own device stays the pin.
    const routed = await routedFromForeignChatId(parsed, () => Promise.reject(new Error("no brain")));
    expect(routed.options.machine).toBe("device-a");
    read.mockImplementationOnce((_fd, buffer) => Buffer.from(message).copy(new Uint8Array(buffer.buffer, buffer.byteOffset, buffer.byteLength))).mockReturnValueOnce(0);
    expect(buildCliPlan(routed.command, routed.options)).toMatchObject({
      steps: [{ params: { arguments: { action: "messageSession", args: { sessionId: id, text: message.trimEnd() } } } }],
    });
  } finally {
    read.mockRestore();
    vi.unstubAllEnvs();
  }
});

// A subagent started from another computer carries `remote:<pairing id>:<chat>`.
// The pairing id is the caller's per-pairing sync id, which the account
// directory never lists, so the chat must travel by the machine key the brain
// recorded for that exact caller, and an explicit `--machine` may only agree.
const PARENT_CHAT = "0b3a5c1e-9d2f-4e7a-8c6b-1f2e3d4c5b6a";
const PARENT = `remote:pairing-1234:${PARENT_CHAT}`;
const PINNED = { machineKey: "machine-key-studio", deviceId: "sync-device-studio", name: "Studio" };
const OTHER = { machineKey: "machine-key-laptop", deviceId: "sync-device-laptop", name: "Laptop" };

function fakeBrain(recordedKey: string | null) {
  const calls: Array<{ method: string; params: unknown }> = [];
  const brain: ForeignChatBrain = {
    request: async (method, params) => {
      calls.push({ method, params });
      if (method === "chats.foreignMachine") return { machineKey: recordedKey, machineName: null };
      if (method === "account.call") {
        const wanted = String((params as { args: { machine: string } }).args.machine).toLowerCase();
        const machine = [PINNED, OTHER].find((entry) => entry.name.toLowerCase() === wanted) ?? null;
        if (!machine) throw new Error(`Account machine not found: ${wanted}`);
        return { domain: "account", action: "showMachine", result: { state: "ok", machine } };
      }
      throw new Error(`unexpected ${method}`);
    },
    close: () => {},
  };
  return { brain, calls };
}

async function routeParent(extra: string[], recordedKey: string | null) {
  vi.stubEnv("ADE_REMOTE_MCP_CONNECTION_ID", "");
  vi.stubEnv("ADE_PARENT_CHAT_SESSION_ID", PARENT);
  try {
    const { brain, calls } = fakeBrain(recordedKey);
    const parsed = extractMachineTargeting(parseCliArgs(["chat", "message", PARENT, "--text", "done", ...extra]));
    return { routed: await routedFromForeignChatId(parsed, async () => brain), calls };
  } finally {
    vi.unstubAllEnvs();
  }
}

it("routes a remote parent by the machine key recorded for that caller, not its pairing id", async () => {
  const { routed, calls } = await routeParent([], PINNED.machineKey);
  expect(routed.options.machine).toBe(PINNED.machineKey);
  expect(routed.command).toContain(PARENT_CHAT);
  expect(routed.command).not.toContain(PARENT);
  expect(calls[0]).toEqual({ method: "chats.foreignMachine", params: { sessionId: PARENT } });
});

it("accepts an explicit --machine name only when it resolves to the pinned machine", async () => {
  const { routed } = await routeParent(["--machine", "Studio"], PINNED.machineKey);
  // Still sent by the pinned key, never by the typed name.
  expect(routed.options.machine).toBe(PINNED.machineKey);
  await expect(routeParent(["--machine", "Laptop"], PINNED.machineKey)).rejects.toThrow(/Drop --machine Laptop/);
  // Without a recorded machine the pairing id is the pin, and no name matches it.
  await expect(routeParent(["--machine", "Studio"], null)).rejects.toThrow(/Drop --machine Studio/);
});
