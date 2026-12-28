import { EventEmitter } from "node:events";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { expect, it, vi } from "vitest";
import { createAuthTerminal } from "../ipc/ptyIpc";
import * as loginRunner from "../providerAccounts/machineProviderLoginRunner";
import * as loginPty from "../shared/cliLoginPty";
import * as connectionStatus from "../ai/providerConnectionStatus";
import * as nativeAccounts from "../usage/providerAccountIdentity";
import { createPtyService } from "./ptyService";

vi.mock("./pinnedProviderCli", async (original) => ({
  ...await original<typeof import("./pinnedProviderCli")>(),
  requirePinnedProviderCli: async (provider: string) => provider === "codex"
    ? { command: "/ade-test/tools/codex/codex", leadingArgs: ["-c", "check_for_update_on_startup=false"], env: {} }
    : { command: "/ade-test/tools/claude/claude", leadingArgs: [], env: {} },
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

it("stages Codex device-auth in a private temp CODEX_HOME, preserves existing auth on cancel, skips empty-staging RPC, and commits atomically on verify", async () => {
  const { service, events, spawn, stop, broadcastData, sessionService } = setup();
  const realHome = fs.mkdtempSync(path.join(os.tmpdir(), "ade-codex-real-"));
  const originalAuth = JSON.stringify({ tokens: { refresh_token: "live-existing-token" } });
  fs.writeFileSync(path.join(realHome, "auth.json"), originalAuth, "utf8");
  fs.writeFileSync(path.join(realHome, "config.toml"), [
    'model_instructions_file = "./mine.md"', 'model_provider = "azure"', 'forced_chatgpt_workspace_id = "ws-1"',
    "[model_providers.azure]", 'http_headers = { "api-key" = "secret" }', "",
  ].join("\n"), "utf8");
  const resolveHome = vi.spyOn(loginRunner, "codexTerminalConfigHome").mockReturnValue(realHome);
  const readAccount = vi.spyOn(nativeAccounts, "readNativeCodexAccount")
    .mockResolvedValue({ type: "chatgpt", email: "codex@example.com" });
  const savedLogin = vi.spyOn(connectionStatus, "probeSavedCodexLogin");
  const refresh = vi.spyOn(loginRunner, "refreshCodexTerminalLogin").mockResolvedValue(undefined);
  vi.stubEnv("OPENAI_API_KEY", "sk-ambient");
  vi.stubEnv("openai_base_url", "https://proxy.example");
  vi.stubEnv("CODEX_API_KEY", "sk-codex");
  vi.stubEnv("OPENAI_ORG_ID", "org-1");
  vi.stubEnv("OPENAI_PROJECT_ID", "proj-1");
  try {
    // 1. Cancelling before approval leaves realHome/auth.json untouched and cleans up stagingHome.
    const cancelled = await createAuthTerminal(service, {
      provider: "codex", cols: 80, rows: 24, env: { CODEX_HOME: "/untrusted/override" },
    });
    const firstEnv = spawn.mock.calls[0]![2] as Record<string, string | undefined>;
    const firstStaging = firstEnv.CODEX_HOME!;
    expect(firstStaging).not.toBe("/untrusted/override");
    expect(firstStaging).not.toBe(realHome);
    expect(fs.existsSync(path.join(firstStaging, "auth.json"))).toBe(false);
    // Only the login settings: a relative path or a custom provider from the real config breaks the staged login.
    expect(fs.readFileSync(path.join(firstStaging, "config.toml"), "utf8"))
      .toBe('cli_auth_credentials_store = "file"\nforced_chatgpt_workspace_id = "ws-1"\n');
    for (const key of ["OPENAI_API_KEY", "openai_base_url", "CODEX_API_KEY", "OPENAI_ORG_ID", "OPENAI_PROJECT_ID"]) {
      expect(firstEnv[key]).toBeUndefined();
    }
    // Before staged auth.json exists, verify skips readNativeCodexAccount completely.
    expect(await service.authTerminal({ ptyId: cancelled.ptyId, offset: 0, verify: true })).toMatchObject({ verified: false, email: null });
    expect(readAccount).not.toHaveBeenCalled();
    // Windows refuses the delete while the stopped CLI still runs. The CLI's exit deletes the folder.
    const busy = vi.spyOn(fs, "rmSync").mockImplementationOnce(() => { throw new Error("EBUSY"); });
    await service.authTerminal({ ptyId: cancelled.ptyId, dispose: true });
    busy.mockRestore();
    events.emit("exit", { exitCode: 1 });
    expect(fs.existsSync(firstStaging)).toBe(false);
    expect(fs.readFileSync(path.join(realHome, "auth.json"), "utf8")).toBe(originalAuth);

    // 2. Completing sign-in atomically copies staged auth.json to realHome and refreshes realHome.
    const { ptyId } = await createAuthTerminal(service, { provider: "codex", cols: 80, rows: 24 });
    expect(spawn).toHaveBeenLastCalledWith(
      "/ade-test/tools/codex/codex",
      ["-c", "check_for_update_on_startup=false", "login", "--device-auth"],
      expect.objectContaining({ TERM: "xterm-256color", BROWSER: "true", CODEX_HOME: expect.any(String) }),
      { cols: 80, rows: 24 },
    );
    const secondStaging = (spawn.mock.calls[1]![2] as Record<string, string>).CODEX_HOME!;
    events.emit("data", "https://auth.openai.com/codex/device\r\n\r\nABCD-12345\r\n");
    expect(broadcastData).not.toHaveBeenCalled();
    expect(sessionService.create).not.toHaveBeenCalled();
    const newAuth = JSON.stringify({ tokens: { refresh_token: "fresh-chatgpt-token" } });
    fs.writeFileSync(path.join(secondStaging, "auth.json"), newAuth, "utf8");
    expect(await service.authTerminal({ ptyId, offset: 0, verify: true })).toMatchObject({ verified: true, email: "codex@example.com" });
    expect(readAccount).toHaveBeenCalledWith(secondStaging);
    expect(fs.readFileSync(path.join(realHome, "auth.json"), "utf8")).toBe(newAuth);
    expect(refresh).toHaveBeenCalledWith(realHome);
    expect(fs.existsSync(secondStaging)).toBe(false);
    await expect(service.readTerminal({ ptyId })).rejects.toMatchObject({ code: "auth_terminal_forbidden" });
    await service.authTerminal({ ptyId, dispose: true });

    // 3. An approved login is saved when the CLI ends, with no window asking (a suspended phone).
    const unattended = await createAuthTerminal(service, { provider: "codex", cols: 80, rows: 24 });
    const thirdStaging = (spawn.mock.calls[2]![2] as Record<string, string>).CODEX_HOME!;
    const laterAuth = JSON.stringify({ tokens: { refresh_token: "approved-while-away" } });
    fs.writeFileSync(path.join(thirdStaging, "auth.json"), laterAuth, "utf8");
    events.emit("exit", { exitCode: 0 });
    await vi.waitFor(() => expect(fs.existsSync(thirdStaging)).toBe(false));
    expect(fs.readFileSync(path.join(realHome, "auth.json"), "utf8")).toBe(laterAuth);
    await service.authTerminal({ ptyId: unattended.ptyId, dispose: true });

    // 3b. Exit 0 while a stale in-flight verify() is running retries once after it clears and commits.
    let resolveStale!: (value: null) => void;
    readAccount.mockImplementationOnce(() => new Promise<null>((resolve) => { resolveStale = resolve; }));
    const racing = await createAuthTerminal(service, { provider: "codex", cols: 80, rows: 24 });
    const racingStaging = (spawn.mock.calls[3]![2] as Record<string, string>).CODEX_HOME!;
    fs.writeFileSync(path.join(racingStaging, "auth.json"), "partial", "utf8");
    const stalePoll = service.authTerminal({ ptyId: racing.ptyId, offset: 0, verify: true });
    await vi.waitFor(() => expect(resolveStale).toBeTypeOf("function"));
    const finalAuth = JSON.stringify({ tokens: { refresh_token: "committed-after-race" } });
    fs.writeFileSync(path.join(racingStaging, "auth.json"), finalAuth, "utf8");
    events.emit("exit", { exitCode: 0 });
    resolveStale(null);
    expect(await stalePoll).toMatchObject({ verified: false, email: null });
    await vi.waitFor(() => expect(fs.readFileSync(path.join(realHome, "auth.json"), "utf8")).toBe(finalAuth));
    await vi.waitFor(() => expect(fs.existsSync(racingStaging)).toBe(false));
    await service.authTerminal({ ptyId: racing.ptyId, dispose: true });

    // 4. A login saved in the OS keyring (or an unreadable/unavailable keyring probe in auto mode)
    // cannot be staged safely, so the CLI that would revoke it never starts.
    fs.writeFileSync(path.join(realHome, "config.toml"), 'cli_auth_credentials_store = "keyring"\n', "utf8");
    savedLogin.mockResolvedValue("present");
    await expect(createAuthTerminal(service, { provider: "codex", cols: 80, rows: 24 })).rejects.toMatchObject({ code: "codex_keyring_login" });
    fs.writeFileSync(path.join(realHome, "config.toml"), 'cli_auth_credentials_store = "auto"\n', "utf8");
    savedLogin.mockResolvedValue("unreadable");
    await expect(createAuthTerminal(service, { provider: "codex", cols: 80, rows: 24 })).rejects.toMatchObject({ code: "codex_keyring_login" });
    expect(spawn).toHaveBeenCalledTimes(4);

    // 5. An unreadable config.toml (non-ENOENT, e.g. EISDIR) aborts instead of dropping enterprise login restrictions.
    savedLogin.mockResolvedValue("absent");
    fs.rmSync(path.join(realHome, "config.toml"), { force: true });
    fs.mkdirSync(path.join(realHome, "config.toml"));
    await expect(createAuthTerminal(service, { provider: "codex", cols: 80, rows: 24 })).rejects.toThrow();
    expect(spawn).toHaveBeenCalledTimes(4);

    // 6. Disposing while commitStagedCodexAuth is writing leaves existing auth.json untouched,
    // cleans up the abandoned temp file, and returns verified: false.
    fs.rmSync(path.join(realHome, "config.toml"), { recursive: true, force: true });
    const keptAuth = JSON.stringify({ tokens: { refresh_token: "must-not-be-overwritten" } });
    fs.writeFileSync(path.join(realHome, "auth.json"), keptAuth, "utf8");
    const cancelling = await createAuthTerminal(service, { provider: "codex", cols: 80, rows: 24 });
    const cancellingStaging = (spawn.mock.calls[4]![2] as Record<string, string>).CODEX_HOME!;
    fs.writeFileSync(path.join(cancellingStaging, "auth.json"), JSON.stringify({ tokens: { refresh_token: "cancelled-new" } }), "utf8");
    const origWriteFile = fs.promises.writeFile.bind(fs.promises);
    const writeSpy = vi.spyOn(fs.promises, "writeFile").mockImplementation(async (...args: Parameters<typeof fs.promises.writeFile>) => {
      const result = await origWriteFile(...args);
      if (typeof args[0] === "string" && path.basename(args[0]).startsWith(".auth.json.daex-")) {
        await service.authTerminal({ ptyId: cancelling.ptyId, dispose: true });
      }
      return result;
    });
    try {
      const cancelResult = await service.authTerminal({ ptyId: cancelling.ptyId, offset: 0, verify: true });
      expect(cancelResult).toMatchObject({ verified: false, email: null });
    } finally {
      writeSpy.mockRestore();
    }
    expect(fs.readFileSync(path.join(realHome, "auth.json"), "utf8")).toBe(keptAuth);
    expect(fs.readdirSync(realHome).filter((name) => name.startsWith(".auth.json.daex-"))).toEqual([]);
  } finally {
    savedLogin.mockRestore();
    vi.unstubAllEnvs();
    resolveHome.mockRestore();
    readAccount.mockRestore();
    refresh.mockRestore();
    spawn.mockRestore();
    stop.mockRestore();
    fs.rmSync(realHome, { recursive: true, force: true });
  }
});

it("resolves explicit base codex vs default codex-2 cleanly in codexTerminalConfigHome", async () => {
  const adeHome = fs.mkdtempSync(path.join(os.tmpdir(), "ade-codex-inst-"));
  const baseCodex = path.join(adeHome, ".codex");
  vi.stubEnv("ADE_HOME", adeHome);
  vi.stubEnv("CODEX_HOME", baseCodex);
  const { getMachineProviderInstanceStore, resetSharedProviderInstanceStoresForTests } = await import(
    "../../../../../ade-cli/src/services/providerInstances/providerInstanceStore"
  );
  resetSharedProviderInstanceStoresForTests();
  try {
    const store = getMachineProviderInstanceStore();
    const { instance: created } = store.create({ provider: "codex", label: "Work" });
    store.setDefault(created.id);
    expect(loginRunner.codexTerminalConfigHome(undefined)).toBe(created.configHome);
    expect(loginRunner.codexTerminalConfigHome("codex")).toBe(store.get("codex")!.configHome);
    expect(loginRunner.codexTerminalConfigHome(created.id)).toBe(created.configHome);
    expect(loginRunner.codexTerminalConfigHome("codex")).not.toBe(created.configHome);
  } finally {
    resetSharedProviderInstanceStoresForTests();
    vi.unstubAllEnvs();
    fs.rmSync(adeHome, { recursive: true, force: true });
  }
});

it.each([
  { provider: "shell", command: "/bin/sh" },
  { provider: "claude", authProvider: "codex", cols: 80, rows: 24 },
  { provider: "claude", instanceId: { configHome: "/override" } },
  { provider: "codex", instanceId: { configHome: "/override" } },
])("rejects invalid auth terminal selections before starting a process", async input => {
  const service = { create: vi.fn() };
  await expect(async () => createAuthTerminal(service, input)).rejects.toThrow();
  expect(service.create).not.toHaveBeenCalled();
});
