import { EventEmitter } from "node:events";
import { expect, it, vi } from "vitest";
import { createAuthTerminal } from "../ipc/ptyIpc";
import * as loginPty from "../shared/cliLoginPty";
import { createPtyService } from "./ptyService";

vi.mock("./pinnedProviderCli", async (original) => ({
  ...await original<typeof import("./pinnedProviderCli")>(),
  requirePinnedProviderCli: async () => ({ command: "/ade-test/tools/claude/claude", env: {} }),
}));

it("keeps native Claude login outside Work and refuses both kinds of terminal RPC target", async () => {
  const broadcastData = vi.fn();
  const sessionService = { agentShells: { start: vi.fn() }, create: vi.fn(), list: vi.fn(() => []) };
  const service = createPtyService({
    projectRoot: process.cwd(), transcriptsDir: process.cwd(), broadcastData, broadcastExit: vi.fn(),
    sessionService, laneService: {}, logger: {}, loadPty: vi.fn(),
  } as unknown as Parameters<typeof createPtyService>[0]);
  const events = new EventEmitter();
  const mockPty: loginPty.LoginPty = {
    pid: 101, started: Promise.resolve(), kill: vi.fn(), write: vi.fn(), resize: vi.fn(),
    onData(listener) {
      events.on("data", listener);
      return { dispose() { events.off("data", listener); } };
    },
    onExit: vi.fn(),
  };
  const spawn = vi.spyOn(loginPty, "spawnLoginPty").mockReturnValue(mockPty);
  const stop = vi.spyOn(loginPty, "stopLoginPty").mockImplementation(() => {});
  try {
    const { ptyId } = await createAuthTerminal(service, {
      provider: "claude", cols: 80, rows: 24, command: "sh", args: ["-i"], env: { CLAUDE_CONFIG_DIR: "untrusted" },
    });
    expect(spawn).toHaveBeenCalledWith("/ade-test/tools/claude/claude", ["auth", "login"],
      expect.not.objectContaining({ CLAUDE_CONFIG_DIR: "untrusted" }), { cols: 80, rows: 24 });
    events.emit("data", "private output");
    expect(await service.authTerminal({ ptyId, offset: 0 })).toMatchObject({ output: "private output" });
    expect(broadcastData).not.toHaveBeenCalled();
    expect(sessionService.create).not.toHaveBeenCalled();
    expect(JSON.stringify(service.listTerminals({}))).not.toContain(ptyId);
    const denied = { code: "auth_terminal_forbidden" };
    for (const target of [{ ptyId }, { terminalId: ptyId }]) {
      await expect(service.readTerminal(target)).rejects.toMatchObject(denied);
      await expect(service.previewTerminal(target)).rejects.toMatchObject(denied);
      await expect(service.writeTerminal({ ...target, data: "ignored" })).rejects.toMatchObject(denied);
      expect(() => service.resizeTerminal({ ...target, cols: 81, rows: 26 })).toThrowError(expect.objectContaining(denied));
      expect(() => service.signalTerminal({ ...target, signal: "SIGTERM" })).toThrowError(expect.objectContaining(denied));
    }
    expect(mockPty.write).not.toHaveBeenCalled();
    await service.authTerminal({ ptyId, dispose: true });
    expect(stop).toHaveBeenCalledOnce();
    expect((await service.authTerminal({ ptyId, offset: 0 })).output).toBe("");
  } finally {
    spawn.mockRestore();
    stop.mockRestore();
  }
});

it.each([
  { provider: "shell", command: "/bin/sh" },
  { provider: "claude", instanceId: { configHome: "/override" } },
])("rejects invalid auth terminal selections before starting a process", async input => {
  const service = { create: vi.fn() };
  await expect(async () => createAuthTerminal(service, input)).rejects.toThrow();
  expect(service.create).not.toHaveBeenCalled();
});
