import fs from "node:fs";
import { expect, it, vi } from "vitest";
import { buildCliPlan, parseCliArgs } from "./cli";
import { chatIdForLookup, routedFromForeignChatId } from "./cliChatLocate";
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
    const routed = await routedFromForeignChatId(parsed);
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
