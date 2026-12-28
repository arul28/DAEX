import { EventEmitter } from "node:events";
import { expect, it, vi } from "vitest";
import { createAuthTerminal } from "../ipc/ptyIpc";
import * as loginPty from "../shared/cliLoginPty";
import { createPtyService } from "./ptyService";

vi.mock("./pinnedProviderCli", async (original) => ({
  ...await original<typeof import("./pinnedProviderCli")>(),
  requirePinnedProviderCli: async () => ({ command: "/ade-test/tools/claude/claude", env: {} }),
}));

const statusProbe = vi.hoisted(() => vi.fn(async () => ({ stdout: '{"loggedIn":tru' })));
vi.mock("node:child_process", async (original) => {
  const actual = await original<typeof import("node:child_process")>();
  return {
    ...actual,
    execFile: Object.assign(vi.fn(), {
      [Symbol.for("nodejs.util.promisify.custom")]: statusProbe,
    }),
  };
});

function setup() {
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
    onExit(listener) {
      events.on("exit", listener);
      return { dispose() { events.off("exit", listener); } };
    },
  };
  const spawn = vi.spyOn(loginPty, "spawnLoginPty").mockReturnValue(mockPty);
  const stop = vi.spyOn(loginPty, "stopLoginPty").mockImplementation(() => {});
  return { service, events, mockPty, spawn, stop, broadcastData, sessionService };
}

it("keeps the output frame when Claude returns truncated status JSON", async () => {
  const { service, events, mockPty, spawn, stop } = setup();
  try {
    const { ptyId } = await createAuthTerminal(service, { provider: "claude", cols: 80, rows: 24 });
    const batch = { ptyId, inputSeq: 1, data: "code", offset: 0 };
    await service.authTerminal(batch);
    events.emit("data", "Waiting for sign-in");
    expect((await service.authTerminal(batch)).output).toBe("Waiting for sign-in");
    await service.authTerminal({ ...batch, inputSeq: 2, data: "\r" });
    await service.authTerminal(batch);
    expect(vi.mocked(mockPty.write).mock.calls).toEqual([["code"], ["\r"]]);
    events.emit("exit", { exitCode: 0 });
    expect(service.listBusyFacts()).toEqual([]);
    statusProbe.mockClear();
    const verify = () => service.authTerminal({ ptyId, offset: 0, verify: true });
    const [first, second] = await Promise.all([verify(), verify()]);
    expect(statusProbe).toHaveBeenCalledTimes(1);
    expect(second).toEqual(first);
    expect(first).toMatchObject({
      output: "Waiting for sign-in", verified: false, email: null, exitCode: 0,
    });
    await service.authTerminal({ ptyId, dispose: true });
  } finally {
    spawn.mockRestore();
    stop.mockRestore();
  }
});

it("limits concurrent private logins and frees a slot on disposal", async () => {
  const { service, spawn, stop } = setup();
  const open = () => createAuthTerminal(service, { provider: "claude", cols: 80, rows: 24 });
  const ids = new Set<string>();
  try {
    await expect(service.authTerminal(null as never)).rejects.toMatchObject({ code: "invalid_argument" });
    const attempts = await Promise.allSettled(Array.from({ length: 7 }, open));
    for (const result of attempts) {
      if (result.status === "fulfilled") ids.add(result.value.ptyId);
      else expect(result.reason).toMatchObject({ code: "auth_terminal_limit" });
    }
    expect(ids.size).toBe(6);
    expect(spawn).toHaveBeenCalledTimes(6);
    const first = [...ids][0]!;
    await service.authTerminal({ ptyId: first, dispose: true });
    ids.delete(first);
    ids.add((await open()).ptyId);
    expect(spawn).toHaveBeenCalledTimes(7);
  } finally {
    for (const ptyId of ids) await service.authTerminal({ ptyId, dispose: true });
    spawn.mockRestore();
    stop.mockRestore();
  }
});

it("keeps native Claude login outside Work and refuses both kinds of terminal RPC target", async () => {
  const { service, events, mockPty, spawn, stop, broadcastData, sessionService } = setup();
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
    expect(service.listBusyFacts()).toEqual([{
      authOnly: true, kind: "shell", state: "running", atPrompt: null,
      foreground: null, foregroundArgs: null, lastOutputAt: expect.any(Number), lastInputAt: 0,
    }]);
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
    expect(service.listBusyFacts()).toEqual([]);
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
