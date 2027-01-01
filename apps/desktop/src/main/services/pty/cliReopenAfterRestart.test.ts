import { EventEmitter } from "node:events";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  claimCliReopen,
  countCliCrashReopen,
  findCliSessionsCutOffByCrash,
  forgetCliSessionsToReopen,
  recordCliSessionsToReopen,
  resetCliCrashReopenCount,
  takeCliSessionsToReopen,
} from "./cliReopenAfterRestart";
import { getMachineProviderInstanceStore } from "../../../../../ade-cli/src/services/providerInstances/providerInstanceStore";
import { getAdeActionDomainServices } from "../adeActions/registry";
import { scopeAutomationAdeActionArgs } from "../automations/automationService";
import { buildClaudeForkLaunchCommand, buildCliIdentityResumeMetadata, buildTrackedCliResumeLaunchCommand } from "../../../shared/cliLaunch";
import { encodeConnectionRoute } from "../../../shared/connectionRoute";
import { encodeOpenCodeRegistryId } from "../../../shared/opencodeProviders";
import * as apiKeyStore from "../ai/apiKeyStore";
import * as apiConnections from "../opencode/openCodeApiConnections";
import { launchAgentChatCli } from "../chat/agentChatCliLaunch";
import { prepareTrackedCliPreset } from "../chat/trackedCliSelection";
import { openFreshKvDb } from "../../../test/freshKvDb";
import { qwenProjectSlugForCwd } from "../externalSessions/discoverQwen";
import { createSessionService } from "../sessions/sessionService";
import { cliHookConversationSummary } from "./cliTurnSignals";
import { readCliLaunchSignIn } from "./cliSignInGate";
import { createPtyService, kimiWorkDirKey } from "./ptyService";

// The CLIs' own copies and logins are this machine's; the launch line is not.
vi.mock("./pinnedProviderCli", async (importOriginal) => ({
  ...(await importOriginal<typeof import("./pinnedProviderCli")>()),
  requirePinnedProviderCli: async (provider: string) => ({ provider, command: path.resolve(`/ade-test/${provider}`), leadingArgs: [], env: {} }),
  pinnedProviderCliState: (provider: string) => ({
    kind: "ready",
    cli: { provider, command: path.resolve(`/ade-test/${provider}`), leadingArgs: [], env: {} },
  }),
}));
vi.mock("./cliSignInGate", async (importOriginal) => ({
  ...(await importOriginal<typeof import("./cliSignInGate")>()),
  readCliLaunchSignIn: vi.fn(async () => "unknown"),
}));

const DAY_MS = 24 * 60 * 60_000;
const HOUR_MS = 60 * 60_000;
const fixtureConnectionId = "11411a10-3993-4120-ace1-7fd43dcc53a3";
// Past any platform's pid range, so never a live process.
const DEAD_PID = 99_999_901;
const OTHER_DEAD_PID = 99_999_902;

describe("CLI reopen after restart", () => {
  const roots: string[] = [];
  afterEach(() => {
    for (const root of roots.splice(0)) fs.rmSync(root, { recursive: true, force: true });
  });
  const projectRoot = (): string => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), "ade-cli-reopen-"));
    roots.push(root);
    return root;
  };

  it("hands a stopped runtime's CLIs to the next start once, and drops stale or forgotten lists", () => {
    const root = projectRoot();
    const stoppedAt = new Date("2026-11-04T12:00:00.000Z");
    const aMinuteLater = () => new Date(stoppedAt.getTime() + 60_000);

    recordCliSessionsToReopen(root, [
      { sessionId: "cli-a", midTurn: true },
      { sessionId: "cli-b", midTurn: false },
    ], () => stoppedAt);
    expect(takeCliSessionsToReopen(root, DAY_MS, aMinuteLater)).toEqual([
      { sessionId: "cli-a", midTurn: true },
      { sessionId: "cli-b", midTurn: false },
    ]);
    // Taken once: another runtime of the project, or the next restart, never
    // reopens the same CLIs again.
    expect(takeCliSessionsToReopen(root, DAY_MS, aMinuteLater)).toEqual([]);

    // A list older than the bound names work that is stale.
    recordCliSessionsToReopen(root, [{ sessionId: "cli-c", midTurn: true }], () => stoppedAt);
    expect(takeCliSessionsToReopen(root, 1_000, () => new Date(stoppedAt.getTime() + 2_000))).toEqual([]);

    // One stop writes in two steps (a planned brain stop saves the chats, the
    // terminals' teardown its CLIs): the list holds both.
    recordCliSessionsToReopen(root, [{ sessionId: "chat-mine", midTurn: true, kind: "chat" }], () => stoppedAt);
    recordCliSessionsToReopen(root, [
      { sessionId: "chat-machine", midTurn: true, kind: "chat" },
      { sessionId: "cli-e", midTurn: false },
    ], () => stoppedAt);
    // A runtime that is not the entry's owner leaves it, with its list's time,
    // for the owner's next start.
    expect(takeCliSessionsToReopen(root, DAY_MS, aMinuteLater, undefined, (entry) => entry.sessionId === "chat-machine"))
      .toEqual([
        { sessionId: "chat-mine", midTurn: true, kind: "chat" },
        { sessionId: "cli-e", midTurn: false },
      ]);
    expect(takeCliSessionsToReopen(root, DAY_MS, aMinuteLater)).toEqual([
      { sessionId: "chat-machine", midTurn: true, kind: "chat" },
    ]);

    // The left entries cannot be written back. The list goes back whole, and this runtime takes
    // nothing from it, least of all the entry left for the other runtime.
    recordCliSessionsToReopen(root, [
      { sessionId: "chat-machine", midTurn: true, kind: "chat" },
      { sessionId: "cli-f", midTurn: false },
    ], () => stoppedAt);
    const open = fs.openSync;
    const blockedWrite = vi.spyOn(fs, "openSync").mockImplementation((file, flags, mode) => {
      if (flags === "wx") throw new Error("Cannot create temp file");
      return open(file, flags, mode);
    });
    try {
      expect(takeCliSessionsToReopen(root, DAY_MS, aMinuteLater, undefined, (entry) => entry.sessionId === "chat-machine"))
        .toEqual([]);
    } finally {
      blockedWrite.mockRestore();
    }
    expect(takeCliSessionsToReopen(root, DAY_MS, aMinuteLater)).toEqual([
      { sessionId: "chat-machine", midTurn: true, kind: "chat" },
      { sessionId: "cli-f", midTurn: false },
    ]);

    // A project removed from the machine forgets its list.
    recordCliSessionsToReopen(root, [{ sessionId: "cli-d", midTurn: false }], () => stoppedAt);
    forgetCliSessionsToReopen(root);
    expect(takeCliSessionsToReopen(root, DAY_MS, aMinuteLater)).toEqual([]);
  });

  it("after a crash, reopens only this computer's recent CLIs whose owner is gone", () => {
    const now = Date.now();
    const seen = (agoMs: number) => new Date(now - agoMs).toISOString();
    const startedAt = "2026-11-12T10:00:00.000Z";
    const row = (id: string, ownerPid: number | null, extra: Record<string, unknown> = {}) => ({
      id,
      status: "running",
      archivedAt: null,
      ownerPid,
      ownerProcessStartedAt: startedAt,
      ...extra,
    });
    const result = findCliSessionsCutOffByCrash({
      rows: [
        row("cut-off", DEAD_PID),
        row("swept", DEAD_PID, { status: "detached" }),
        // Another machine's row: the session table syncs, the process registry does not.
        row("other-machine", 77_777_777),
        // A live peer runtime of this computer still serves it.
        row("live-peer", process.pid),
        // The pid came back as another process: not the owner the row names.
        row("reused-pid", DEAD_PID, { ownerProcessStartedAt: "2026-11-12T09:00:00.000Z" }),
        row("stale", OTHER_DEAD_PID),
        row("archived", DEAD_PID, { archivedAt: seen(0) }),
        row("ended", DEAD_PID, { status: "disposed" }),
        row("planned", DEAD_PID),
        row("no-owner", null),
      ],
      knownOwners: [
        { pid: DEAD_PID, startedAt, lastSeen: seen(60_000) },
        { pid: process.pid, startedAt, lastSeen: seen(0) },
        { pid: OTHER_DEAD_PID, startedAt, lastSeen: seen(7 * HOUR_MS) },
      ],
      ownPid: 1,
      exclude: new Set(["planned"]),
      maxAgeMs: 6 * HOUR_MS,
    });
    expect(result.cutOff).toEqual([
      { sessionId: "cut-off", ownerPid: DEAD_PID, ownerStartedAt: startedAt },
      { sessionId: "swept", ownerPid: DEAD_PID, ownerStartedAt: startedAt },
    ]);
    expect(result.stale).toBe(1);
    expect(result.cutOff.map((entry) => entry.sessionId)).not.toContain("other-machine");
  });

  it("claims a session once per dead owner and caps reopens after unclean stops in a row", () => {
    const root = projectRoot();
    const owner = { sessionId: "cli-a", ownerPid: DEAD_PID, ownerStartedAt: "2026-11-12T10:00:00.000Z" };
    // Two runtimes, or the planned list and the crash list, race for one session.
    expect(claimCliReopen(root, owner)).toBe(true);
    expect(claimCliReopen(root, owner)).toBe(false);
    // The runtime that reopened it crashes too: a new owner, a new claim.
    expect(claimCliReopen(root, { ...owner, ownerPid: OTHER_DEAD_PID })).toBe(true);

    expect([1, 2, 3, 4].map(() => countCliCrashReopen(root, "cli-a", 6 * HOUR_MS))).toEqual([1, 2, 3, 4]);
    // Another session keeps its own count.
    expect(countCliCrashReopen(root, "cli-b", 6 * HOUR_MS)).toBe(1);
    // A planned stop or a resume by hand breaks the row.
    resetCliCrashReopenCount(root, ["cli-a"]);
    expect(countCliCrashReopen(root, "cli-a", 6 * HOUR_MS)).toBe(1);
    // Forgetting the project drops its claims with its lists.
    forgetCliSessionsToReopen(root);
    expect(claimCliReopen(root, owner)).toBe(true);
  });
});

const quietLogger = { debug() {}, info() {}, warn() {}, error() {} };
const conversationCleanups: Array<() => void> = [];
afterEach(() => {
  while (conversationCleanups.length) conversationCleanups.pop()!();
  vi.unstubAllEnvs();
});

// Losing this loses the person's conversation: after `/clear` (Codex: `/new`)
// a terminal that kept its first id reopened the one they had left. Payloads
// as Claude Code 2.1.358 and Codex 0.180.0 sent them.
describe("tracked CLI conversations", () => {
  async function terminal(provider: "claude" | "codex" | "copilot" | "qwen" | "kimi" | "antigravity" | "opencode" | "grok", pid?: number) {
    const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "ade-pty-conversation-")));
    conversationCleanups.push(() => fs.rmSync(root, { recursive: true, force: true }));
    for (const key of ["HOME", "USERPROFILE", "ADE_HOME", "CLAUDE_CONFIG_DIR", "CODEX_HOME"]) vi.stubEnv(key, path.join(root, "home"));
    vi.stubEnv("KIMI_CODE_HOME", path.join(root, "kimi"));
    vi.stubEnv("QWEN_RUNTIME_DIR", "");
    vi.stubEnv("QWEN_HOME", path.join(root, "qwen"));
    vi.stubEnv("QWEN_CODE_SYSTEM_SETTINGS_PATH", path.join(root, "system.json"));
    vi.stubEnv("QWEN_CODE_SYSTEM_DEFAULTS_PATH", path.join(root, "defaults.json"));
    const db = await openFreshKvDb(path.join(root, "ade.db"), quietLogger as never);
    conversationCleanups.push(() => db.close());
    const now = new Date().toISOString();
    db.run(
      "insert into projects(id, root_path, display_name, default_base_ref, created_at, last_opened_at) values ('project-1', ?, 'P', 'main', ?, ?)",
      [root, now, now],
    );
    db.run(
      `insert into lanes(id, project_id, name, lane_type, base_ref, branch_ref, worktree_path, is_edit_protected, status, created_at)
       values ('lane-1', 'project-1', 'Lane', 'worktree', 'main', 'lane', ?, 0, 'active', ?)`,
      [root, now],
    );
    const sessionService = createSessionService({ db });
    const lane = { id: "lane-1", name: "Lane", worktreePath: root, laneType: "worktree", baseBranch: "main", branch: "lane" };
    const spawn = vi.fn((_file: string, _args: string[] | string, _options: { env?: NodeJS.ProcessEnv }) => {
      const events = new EventEmitter();
      const on = (name: string) => (listener: (value: unknown) => void) => {
        events.on(name, listener);
        return { dispose: () => { events.off(name, listener); } };
      };
      return {
        pid, cols: 80, rows: 24, process: provider, handleFlowControl: false,
        onData: on("data"), onExit: on("exit"),
        output: (data: string) => events.emit("data", data),
        write: vi.fn((_data: string) => {}), resize() {}, clear() {}, pause() {}, resume() {},
        kill: () => { events.emit("exit", { exitCode: 0 }); },
      };
    });
    const broadcastExit = vi.fn();
    const makeService = (extra: Partial<Parameters<typeof createPtyService>[0]> = {}) => createPtyService({
      projectRoot: root,
      transcriptsDir: path.join(root, "transcripts"),
      laneService: { get: () => lane, getLaneBaseAndBranch: () => lane, list: async () => [lane] } as never,
      sessionService,
      logger: quietLogger as never,
      broadcastData: () => {},
      broadcastExit,
      ...extra,
      runtimeSocketPath: path.join(root, "runtime.sock"),
      getAdeCliAgentEnv: (env) => ({ ...env, ADE_CLI_PATH: path.resolve("/ade-test/ade") }),
      loadPty: () => ({ spawn }) as never,
    });
    const latestPty = (): ReturnType<typeof spawn> => spawn.mock.results.at(-1)!.value;
    return { root, sessionService, makeService, spawn, broadcastExit, latestPty };
  }

  const login = [
    "Select login method:",
    "❯ 1. Claude account with subscription · Individual, Team, or Enterprise",
    "  2. Anthropic Console account · API usage billing",
    "  3. 3rd-party platform · Bedrock, Microsoft Foundry, or Google Vertex AI",
  ].join("\r\n");
  const keyQuestion = [
    "Detected a custom API key in your environment",
    "ANTHROPIC_API_KEY: [fixture]",
    "Do you want to use this API key?",
    "  Yes",
    "❯ No (recommended)",
    "enter to confirm · esc to cancel",
  ].join("\r\n");

  it("keeps Claude onboarding choices with the person after a theme key and clears them on real work", async () => {
    const { sessionService, makeService, latestPty, spawn } = await terminal("claude");
    const service = makeService();
    const { ptyId, sessionId } = await service.create({
      laneId: "lane-1", title: "CLI", cols: 80, rows: 24, toolType: "claude",
      runtimeCliLaunch: { provider: "claude", permissionMode: "default", initialPrompt: "Review the diff" },
    });
    const shell = latestPty();
    const row = () => service.enrichSessions([sessionService.get(sessionId)!])[0]!;
    const draw = async (screen: string) => {
      shell.output("\x1b[2J\x1b[H" + screen);
      await vi.advanceTimersByTimeAsync(1_500);
    };
    vi.useFakeTimers();
    try {
      await draw("Quick safety check: the choices were Yes, I trust this folder and No, exit.\r\n❯ ");
      expect(row().attentionRequestedAt).toBeNull();
      await draw("Choose the text style that looks best with your terminal\r\nTo change this later, run /theme\r\n❯ ✔ Auto (match terminal)\r\n  Dark mode\r\n  Light mode");
      expect(row()).toMatchObject({ runtimeState: "waiting-input", attentionSource: "cli_prompt" });
      expect(service.write({ ptyId, data: "\x1b[B" })).toBe(true);
      expect(service.write({ ptyId, data: "\r" })).toBe(true);
      shell.write.mockClear();
      await draw(login);
      expect(row()).toMatchObject({ runtimeState: "waiting-input", attentionSource: "cli_prompt" });
      expect(service.getSignInNeed(sessionId)).toBeNull();
      expect(service.canTakeTypedMessage(sessionId)).toBe(false);
      const seen = row().attentionRequestedAt;
      await draw(login);
      expect(row().attentionRequestedAt).toBe(seen);
      await draw(keyQuestion);
      expect(row()).toMatchObject({ runtimeState: "waiting-input", attentionSource: "cli_prompt" });
      expect(row().attentionMessage).not.toContain("[fixture]");
      expect(service.canTakeTypedMessage(sessionId)).toBe(false);
      await expect(service.sendToSession({ sessionId, text: "Run tests" })).rejects.toThrow();
      expect(shell.write).not.toHaveBeenCalled();

      // The cursor-placed safety prompt can default to either choice.
      await draw("\x1b[7;2HQuick\x1b[1Csafety\x1b[1Ccheck:\x1b[15;2H❯\x1b[1CNo,\x1b[1Cexit\x1b[16;4HYes,\x1b[1CI\x1b[1Ctrust\x1b[1Cthis\x1b[1Cfolder");
      expect(row()).toMatchObject({ runtimeState: "waiting-input", attentionSource: "cli_prompt", attentionMessage: expect.stringMatching(/trust/i) });
      expect(service.canTakeTypedMessage(sessionId)).toBe(false);
      await expect(service.sendToSession({ sessionId, text: "Run tests" })).rejects.toThrow();
      expect(shell.write).not.toHaveBeenCalled();
      expect(service.write({ ptyId, data: "\x1b[B" })).toBe(true);
      await draw("Quick safety check: Is this a project you created or one you trust?\r\n❯ 1. Yes, I trust this folder\r\n  2. No, exit");
      expect(row().attentionSource).toBe("cli_prompt");
      expect(shell.write.mock.calls).toEqual([["\x1b[B"]]);

      const token = spawn.mock.calls.at(-1)?.[2].env?.ADE_CLI_TURN_HOOK_TOKEN ?? "";
      expect(service.reportCliTurnHookEvent({ sessionId, provider: "claude", token, payload: { hook_event_name: "UserPromptSubmit" } })).toBe(true);
      await draw("I investigated the Select login method: prompt.\r\nWorking…");
      expect(row()).toMatchObject({ runtimeState: "running", attentionRequestedAt: null });
      expect(service.getSignInNeed(sessionId)).toBeNull();
    } finally {
      vi.useRealTimers();
      service.disposeAll();
    }
  });

  it("never submits a deferred Claude prompt into a billing decision, even at the launch deadline", async () => {
    const { makeService, latestPty } = await terminal("claude");
    const service = makeService();
    vi.useFakeTimers();
    try {
      const { sessionId } = await service.create({
        laneId: "lane-1", title: "CLI", cols: 80, rows: 24, toolType: "claude",
        runtimeCliLaunch: { provider: "claude", permissionMode: "default" },
        initialInput: "Review the diff", initialInputReadyTimeoutMs: 20_000,
      });
      const shell = latestPty();
      shell.output(keyQuestion);
      await vi.advanceTimersByTimeAsync(21_000);
      expect(service.canTakeTypedMessage(sessionId)).toBe(false);
      expect(shell.write).not.toHaveBeenCalled();
      await expect(service.typeLineIntoAgentCli({ sessionId, text: "Run tests" })).rejects.toThrow();
      expect(shell.write).not.toHaveBeenCalled();
    } finally {
      vi.useRealTimers();
      service.disposeAll();
    }
  });

  it("uses one sign-in card for Claude's login screen until the person chooses the native menu", async () => {
    const { sessionService, makeService, latestPty } = await terminal("claude");
    const service = makeService();
    const { sessionId } = await service.create({
      laneId: "lane-1", title: "CLI", cols: 80, rows: 24, toolType: "claude",
      runtimeCliLaunch: { provider: "claude", permissionMode: "default" },
    });
    const shell = latestPty();
    const row = () => service.enrichSessions([sessionService.get(sessionId)!])[0]!;
    vi.useFakeTimers();
    try {
      shell.output("The menu says Select login method: before the options.\r\n");
      await vi.advanceTimersByTimeAsync(1_500);
      expect(service.getSignInNeed(sessionId)).toBeNull();
      shell.output("\x1b[2J\x1b[H" + login);
      await vi.advanceTimersByTimeAsync(1_500);
      expect(row()).toMatchObject({ attentionSource: "sign_in", signInNeeded: { reason: "signed-out-screen" } });
      await service.releaseSignInHold({ sessionId, action: "open-anyway" });
      expect(row()).toMatchObject({ runtimeState: "waiting-input", attentionSource: "cli_prompt" });
      shell.output("\x1b[2J\x1b[H❯ ");
      await vi.advanceTimersByTimeAsync(1_500);
      expect(row()).toMatchObject({ runtimeState: "idle", attentionRequestedAt: null });
      expect(service.canTakeTypedMessage(sessionId)).toBe(true);
    } finally {
      vi.useRealTimers();
      service.disposeAll();
    }
  });

  it.each(["codex", "qwen", "kimi"] as const)("restores a held %s launch and its first prompt", async (provider) => {
    const { root, sessionService, makeService, latestPty } = await terminal(provider);
    if (provider === "qwen") {
      fs.writeFileSync(path.join(root, "system.json"), '{ /* no chats yet */ "advanced": { "runtimeOutputDir": "empty" } }');
    }
    const service = makeService();
    vi.mocked(readCliLaunchSignIn).mockResolvedValueOnce("signed-out").mockResolvedValueOnce("signed-out");
    const { sessionId } = await service.create({
      laneId: "lane-1", title: "CLI", cols: 80, rows: 24, toolType: provider,
      runtimeCliLaunch: { provider, permissionMode: "default", initialPrompt: "Review the diff" },
    });
    expect(sessionService.get(sessionId)).toMatchObject({ attentionSource: "sign_in" });
    const target = sessionService.get(sessionId)?.resumeMetadata?.targetId;
    service.disposeAll({ reopenAfterRestart: true });
    const [plan] = takeCliSessionsToReopen(root, DAY_MS);
    expect(plan).toEqual({ sessionId, midTurn: false, signInHold: { prompt: "Review the diff" } });
    expect(takeCliSessionsToReopen(root, DAY_MS)).toEqual([]);
    const next = makeService();
    try {
      await next.resumeSession({ sessionId }, { reopenAfterRestart: true, signInHold: plan!.signInHold });
      expect(next.getSignInNeed(sessionId)).toMatchObject({ holdsFirstMessage: true });
      expect(sessionService.get(sessionId)?.attentionSource).toBe("sign_in");
      const shell = latestPty();
      expect(shell.write).not.toHaveBeenCalled();
      vi.useFakeTimers();
      await vi.advanceTimersByTimeAsync(12 * 60_000);
      const launched = Date.now();
      expect((await next.releaseSignInHold({ sessionId, action: "signed-in" })).released).toBe(true);
      expect(sessionService.get(sessionId)?.attentionRequestedAt).toBeNull();
      expect((await next.releaseSignInHold({ sessionId, action: "signed-in" })).released).toBe(false);
      if (provider === "qwen") {
        expect(target).toBeTruthy();
        const line = shell.write.mock.calls[0]![0];
        expect(line).toContain("--session-id");
        expect(line).toContain(target);
        expect(line).not.toContain("--resume");
        shell.output("Type your message or @path/to/file");
        await vi.advanceTimersByTimeAsync(5000);
        expect(shell.write.mock.calls.filter(([data]) => data.includes("Review the diff"))).toHaveLength(1);
      } else if (provider === "kimi") {
        const id = "session_11111111-aaaa-4aaa-8aaa-aaaaaaaaaaaa";
        const dir = path.join(root, "kimi", "sessions", kimiWorkDirKey(root), id);
        fs.mkdirSync(dir, { recursive: true });
        fs.writeFileSync(path.join(dir, "state.json"), JSON.stringify({ workDir: root, createdAt: launched }));
        await vi.advanceTimersByTimeAsync(1000);
        expect(sessionService.get(sessionId)?.resumeMetadata?.targetId).toBe(id);
        expect(Date.parse(sessionService.get(sessionId)!.startedAt)).toBe(launched);
      }
    } finally {
      vi.useRealTimers();
      next.disposeAll();
    }
  });

  it.each([
    ["workspace", ".qwen/settings.json", "relative"],
    ["user", "qwen/settings.json", "~/custom"],
    ["system", "system.json", "absolute"],
    ["defaults", "defaults.json", "relative"],
    ["relative defaults override", "native.json", "relative"],
    ["padded system override", "system-defaults.json", "relative"],
    ["corrupt", "qwen/settings.json", undefined],
    ["non-string", "system.json", null],
  ] as const)("resumes Qwen when %s settings may point to an existing chat", async (source, file, output) => {
    const { root, sessionService, makeService, spawn } = await terminal("qwen");
    const settings = path.join(root, file);
    if (source === "relative defaults override") {
      vi.stubEnv("QWEN_CODE_SYSTEM_DEFAULTS_PATH", path.relative(process.cwd(), settings));
    } else if (source === "padded system override") {
      vi.stubEnv("QWEN_CODE_SYSTEM_DEFAULTS_PATH", "");
      vi.stubEnv("QWEN_CODE_SYSTEM_SETTINGS_PATH", ` ${path.join(root, "system.json")} `);
    }
    const service = makeService();
    conversationCleanups.push(() => service.disposeAll());
    const { ptyId, sessionId } = await service.create({
      laneId: "lane-1", title: "CLI", cols: 80, rows: 24, toolType: "qwen",
      runtimeCliLaunch: { provider: "qwen", permissionMode: "default" },
    });
    const id = sessionService.get(sessionId)!.resumeMetadata!.targetId!;
    service.dispose({ ptyId, sessionId });
    const runtimeOutputDir = output === "absolute" ? path.join(root, "absolute") : output;
    fs.mkdirSync(path.dirname(settings), { recursive: true });
    fs.writeFileSync(settings, output === undefined ? "{" : JSON.stringify({ advanced: { runtimeOutputDir } }));
    if (output) {
      const dir = path.join(root, output === "~/custom" ? "home/custom" : output, "projects", qwenProjectSlugForCwd(root), "chats");
      fs.mkdirSync(dir, { recursive: true });
      fs.writeFileSync(path.join(dir, `${id}.jsonl`), "{}\n");
    }
    await service.resumeSession({ sessionId });
    const line = JSON.stringify(spawn.mock.calls.at(-1)!.slice(0, 2));
    expect(line).toContain("--resume");
    expect(line).toContain(id);
    expect(line).not.toContain("--session-id");
  });

  it.each(["launch", "refusal"])("leaves the Cloud queue as sole retry owner after a %s hold", async (mode) => {
    const { root, makeService, latestPty } = await terminal("claude");
    const service = makeService();
    try {
      const { sessionId, ptyId } = await service.create({
        laneId: "lane-1", title: "CLI", cols: 80, rows: 24, toolType: "claude",
        runtimeCliLaunch: { provider: "claude", permissionMode: "default" },
      });
      if (mode === "launch") {
        service.dispose({ sessionId, ptyId });
        vi.mocked(readCliLaunchSignIn).mockResolvedValueOnce("signed-out");
      }
      const receipt = vi.fn();
      const send = service.sendToSession({ sessionId, text: "Deploy once" }, undefined, undefined, receipt);
      expect((await send).outcome).toBe("held_for_sign_in");
      if (mode === "refusal") {
        vi.useFakeTimers();
        latestPty().output("API Error: 401 · Please run /login\n");
        await vi.advanceTimersByTimeAsync(200);
      }
      expect(service.getSignInNeed(sessionId)?.holdsFirstMessage).toBe(true);
      service.disposeAll({ reopenAfterRestart: true });
      await expect(receipt.mock.calls[0]![0]).resolves.toBe(false);
      const [plan] = takeCliSessionsToReopen(root, DAY_MS);
      expect(plan).toEqual({ sessionId, midTurn: false, signInHold: {} });
      vi.useRealTimers();
      const next = makeService();
      try {
        vi.mocked(readCliLaunchSignIn).mockResolvedValueOnce("signed-out");
        await next.resumeSession({ sessionId }, { reopenAfterRestart: true, signInHold: plan!.signInHold });
        expect(next.getSignInNeed(sessionId)?.holdsFirstMessage).toBe(false);
        await next.releaseSignInHold({ sessionId, action: "signed-in" });
        await next.sendToSession({ sessionId, text: "Deploy once" });
        const writes = latestPty().write.mock.calls;
        expect(writes.filter(([data]) => data.includes("Deploy once"))).toHaveLength(1);
      } finally {
        next.disposeAll();
      }
    } finally {
      vi.useRealTimers();
      service.disposeAll();
    }
  });

  it("refuses a changed model or an unverified key when reopening a direct CLI", async () => {
    const { sessionService, makeService, spawn } = await terminal("codex");
    const service = makeService();
    const model = "vendor/resume/model";
    const presetId = encodeConnectionRoute({
      harness: "codex", id: fixtureConnectionId, revision: "rev:2", model,
    });
    // A warm local cache without a fresh pull cannot authorize the next process.
    const sync = vi.spyOn(apiConnections, "syncOpenCodeApiConnections")
      .mockResolvedValue({ ok: true, changed: false, count: 1 });
    try {
      const { sessionId, ptyId } = await service.create({
        laneId: "lane-1", title: "CLI", cols: 80, rows: 24, toolType: "codex",
        runtimeCliLaunch: { provider: "codex", permissionMode: "default" },
      });
      sessionService.updateMeta({ sessionId, resumeMetadata: {
        provider: "codex", targetKind: "thread", targetId: "11111111-aaaa-4aaa-8aaa-aaaaaaaaaaaa",
        presetId, launch: { presetId, model },
      } });
      service.dispose({ sessionId, ptyId });
      await expect(service.sendToSession({ sessionId, model: "another/model", text: "go" })).rejects.toThrow();
      await expect(service.sendToSession({ sessionId, model: ` ${model}`, text: "go" })).rejects.toMatchObject({ adeExpected: "user" });
      await expect(service.resumeSession({ sessionId, model: `${model} ` })).rejects.toMatchObject({ adeExpected: "user" });
      expect(sessionService.get(sessionId)?.resumeMetadata?.launch).toMatchObject({ model, presetId });
      expect(sync).not.toHaveBeenCalled();
      const offline = new Error("vault unavailable");
      sync.mockRejectedValueOnce(offline);
      await expect(service.resumeSession({ sessionId })).rejects.toBe(offline);
      await expect(service.resumeSession({ sessionId })).rejects.toMatchObject({ adeExpected: "network" });
      expect(spawn).toHaveBeenCalledTimes(1);
    } finally {
      sync.mockRestore();
      service.disposeAll();
    }
  });

  it.each(["claude", "codex"] as const)("keeps the personal %s key through restart and refuses a different payer", async provider => {
    const { root, sessionService, makeService, spawn } = await terminal(provider);
    const first = makeService();
    const next = makeService();
    const original = "a".repeat(32);
    const replacement = "b".repeat(32);
    let keyVersion = original;
    const account = vi.spyOn(apiKeyStore, "currentProviderKeyAccount").mockReturnValue(null);
    const summary = vi.spyOn(apiKeyStore, "getApiCredentialSummary").mockImplementation(() => ({
      provider: provider === "claude" ? "anthropic" : "openai", credentialId: "default", source: "store" as const, label: "Fixture",
      createdAt: "2026-01-01T00:00:00Z", updatedAt: "2026-01-01T00:00:00Z", keyVersion,
    }));
    const key = vi.spyOn(apiKeyStore, "getApiCredentialKey").mockReturnValue("fixture-native");
    const identity = { credentialId: "default", connectionKeyVersion: original };
    const model = provider === "claude" ? "claude-opus-4-6" : "gpt-5.5";
    const runtimeCliLaunch = { provider, model, permissionMode: "default", ...identity } as const;
    const args = { laneId: "lane-1", title: "CLI", cols: 80, rows: 24, toolType: provider };
    const envKey = provider === "claude" ? "ANTHROPIC_API_KEY" : "OPENAI_API_KEY";
    const home = provider === "claude" ? "CLAUDE_CONFIG_DIR" : "CODEX_HOME";
    const targetId = "11111111-aaaa-4aaa-8aaa-aaaaaaaaaaaa";
    try {
      // Work sends a prebuilt command. A remote runtime can build it inside the PTY.
      const work = await launchAgentChatCli({ ...runtimeCliLaunch, laneId: args.laneId, kickoffPrompt: "Review" }, {
        ptyService: first, projectRoot: root, laneService: { getLaneWorktreePath: () => root } as never,
      });
      expect(sessionService.get(work.sessionId)?.resumeMetadata).toMatchObject({ ...identity, launch: identity });
      const { sessionId } = await first.create({ ...args, runtimeCliLaunch });
      const initialEnv = spawn.mock.calls.at(-1)![2].env!;
      if (provider === "claude") sessionService.setResumeCommand(sessionId, `claude --resume ${targetId}`);
      first.disposeAll();
      if (provider === "codex") {
        // A crash before the first hook leaves only the key home's rollout.
        await first.waitForResumeTargetBackfill(sessionId);
        const row = sessionService.get(sessionId)!;
        const date = new Date(row.startedAt);
        const dir = path.join(initialEnv.CODEX_HOME!, "sessions", String(date.getFullYear()),
          String(date.getMonth() + 1).padStart(2, "0"), String(date.getDate()).padStart(2, "0"));
        fs.mkdirSync(dir, { recursive: true });
        fs.writeFileSync(path.join(dir, "rollout.jsonl"), JSON.stringify({
          type: "session_meta", payload: { id: targetId, cwd: root, timestamp: row.startedAt },
        }) + "\n");
        fs.writeFileSync(row.transcriptPath, "OpenAI Codex\n");
        await next.ensureResumeTargets([sessionId]);
      }
      const saved = sessionService.get(sessionId)!.resumeMetadata!;
      expect(saved).toMatchObject({ provider, targetId, ...identity, launch: identity });
      expect(JSON.stringify(saved)).not.toContain("fixture-native");
      const resume = () => next.resumeSession({ sessionId }, { reopenAfterRestart: true });
      const beforeLaunch = vi.fn(() => { keyVersion = replacement; });
      await expect(next.create({ ...args, runtimeCliLaunch }, { restoringCli: true, beforeLaunch }))
        .rejects.toMatchObject({ adeExpected: "user" });
      expect(beforeLaunch).toHaveBeenCalledTimes(1);
      await expect(resume()).rejects.toMatchObject({ adeExpected: "user" });
      // Import knows the key's folder and the source conversation, but not
      // its revision. A fork cannot silently bind to today's default key.
      const preset = (await prepareTrackedCliPreset({ provider, credentialId: "default" }))!.preset;
      const forkId = "22222222-aaaa-4aaa-8aaa-aaaaaaaaaaaa";
      const command = provider === "claude" ? buildClaudeForkLaunchCommand(saved, forkId, { preset })
        : buildTrackedCliResumeLaunchCommand(saved, { preset }, { fork: true });
      const fork = () => next.create({
        ...args, ...command,
        resumeMetadata: {
          provider, targetKind: saved.targetKind, targetId: provider === "claude" ? forkId : null,
          credentialId: "default", launch: { model, credentialId: "default" },
          importedFrom: { provider, targetId, mode: "fork", importedAt: new Date().toISOString() },
        },
      });
      await expect(fork()).rejects.toMatchObject({ adeExpected: "user" });
      keyVersion = original;
      summary.mockReturnValueOnce(null);
      await expect(resume()).rejects.toMatchObject({ adeExpected: "user" });
      sessionService.updateMeta({ sessionId, resumeMetadata: { ...saved, connectionKeyVersion: replacement } });
      await expect(resume()).rejects.toMatchObject({ adeExpected: "user" });
      sessionService.updateMeta({ sessionId, resumeMetadata: saved });
      await expect(next.restartAgentCli({ sessionId, instanceId: provider })).rejects.toThrow();
      for (const conflict of [{ connectionKeyVersion: replacement }, { credentialId: "other" }, { instanceId: provider }]) {
        await expect(next.create({ ...args, runtimeCliLaunch, resumeMetadata: { ...saved, ...conflict } })).rejects.toThrow();
      }
      expect(spawn).toHaveBeenCalledTimes(2);
      await resume();
      expect(spawn).toHaveBeenCalledTimes(3);
      const resumed = spawn.mock.calls.at(-1)!;
      expect(resumed[2].env?.[envKey]).toBe("fixture-native");
      expect(resumed[2].env?.[home]).toBe(initialEnv[home]);
      expect(JSON.stringify(resumed.slice(0, 2))).toContain(targetId);
      expect(sessionService.get(sessionId)?.resumeMetadata).toMatchObject({ ...identity, launch: identity });
      const copy = await fork();
      expect(sessionService.get(copy.sessionId)?.resumeMetadata).toMatchObject({ ...identity, launch: identity });
    } finally {
      key.mockRestore();
      summary.mockRestore();
      account.mockRestore();
      first.disposeAll();
      next.disposeAll();
    }
  });

  it.each(["claude", "codex", "antigravity"] as const)("reopens only the pinned %s key without renewing billing consent", async provider => {
    const { root, sessionService, makeService, spawn } = await terminal(provider);
    const gemini = provider === "antigravity";
    vi.stubEnv("ADE_HOST_INSTANCE_ID", gemini ? "" : "cloud:fixture");
    vi.stubEnv("GEMINI_API_KEY", "ambient");
    vi.stubEnv("GOOGLE_API_KEY", "other");
    const home = path.join(root, "home");
    const homedir = vi.spyOn(os, "homedir").mockReturnValue(home);
    const settings = path.join(home, ".gemini", "antigravity-cli", "settings.json");
    const method = (type: string) => fs.writeFileSync(settings, JSON.stringify({ auth: { type } }));
    if (gemini) {
      fs.mkdirSync(path.dirname(settings), { recursive: true });
      method("gemini-api-key");
    }
    const first = makeService();
    const next = makeService();
    const version = "vault:" + "a".repeat(64);
    const pin = { credentialId: "default", connectionKeyVersion: version };
    const opening = gemini ? pin : { credentialId: "default", cloudKeyVersion: version };
    const vendor = gemini ? "antigravity-gemini" : provider === "claude" ? "anthropic" : "openai";
    const envKey = gemini ? "GEMINI_API_KEY" : provider === "claude" ? "ANTHROPIC_API_KEY" : "OPENAI_API_KEY";
    const account = vi.spyOn(apiKeyStore, "currentProviderKeyAccount").mockReturnValue(null);
    const current = {
      provider: vendor, credentialId: "default", source: "store" as const, label: "Fixture",
      createdAt: "2026-01-01T00:00:00Z", updatedAt: "2026-01-01T00:00:00Z", keyVersion: version, useForCloudChats: true,
    };
    const summary = vi.spyOn(apiKeyStore, "getApiCredentialSummary").mockReturnValue(current);
    const key = vi.spyOn(apiKeyStore, "getApiCredentialKey").mockImplementation(id => id === vendor ? "fixture-selected" : null);
    const args = { laneId: "lane-1", title: "CLI", cols: 80, rows: 24, toolType: provider };
    const runtimeCliLaunch = { provider, permissionMode: "default", ...opening } as const;
    const targetId = "11111111-aaaa-4aaa-8aaa-aaaaaaaaaaaa";
    try {
      const work = await launchAgentChatCli({ ...runtimeCliLaunch, laneId: args.laneId, kickoffPrompt: "Review" }, {
        ptyService: first, projectRoot: root, laneService: { getLaneWorktreePath: () => root } as never,
      });
      const { sessionId } = await first.create({ ...args, runtimeCliLaunch });
      sessionService.setResumeCommand(sessionId, gemini ? `agy --conversation ${targetId}`
        : provider === "claude" ? `claude --resume ${targetId}` : `codex resume ${targetId}`);
      first.disposeAll();
      for (const id of [work.sessionId, sessionId]) {
        const metadata = sessionService.get(id)!.resumeMetadata!;
        expect(metadata).toMatchObject({ provider, ...pin, launch: pin });
        expect(JSON.stringify(metadata)).not.toMatch(/cloudKeyVersion|fixture-selected/);
      }
      const saved = sessionService.get(sessionId)!.resumeMetadata!;
      expect(saved.targetId).toBe(targetId);
      const resume = () => next.resumeSession({ sessionId }, { reopenAfterRestart: true });
      for (const state of [null, { ...current, keyVersion: "b".repeat(32) }, { ...current, keyVersion: undefined },
        { ...current, rejectedAt: current.updatedAt }]) {
        summary.mockReturnValue(state);
        await expect(resume()).rejects.toMatchObject({ adeExpected: "user" });
        await expect(next.restartAgentCli({ sessionId })).rejects.toMatchObject({ adeExpected: "user" });
      }
      // Automatic new-chat billing is independent of the original explicit CLI choice.
      summary.mockReturnValue({ ...current, useForCloudChats: false });
      sessionService.updateMeta({ sessionId, resumeMetadata: {
        ...saved, connectionKeyVersion: undefined, launch: { ...saved.launch, connectionKeyVersion: undefined },
      } });
      await expect(resume()).rejects.toMatchObject({ adeExpected: "user" });
      sessionService.updateMeta({ sessionId, resumeMetadata: saved });
      await expect(next.create({ ...args, runtimeCliLaunch: {
        provider, permissionMode: "default", ...pin, cloudKeyVersion: version,
      } })).rejects.toThrow();
      if (gemini) {
        await expect(next.create({ ...args, runtimeCliLaunch: { ...runtimeCliLaunch, disableAutomaticApiKey: true } })).rejects.toThrow();
        sessionService.updateMeta({ sessionId, resumeMetadata: { ...saved, launch: { ...saved.launch, disableAutomaticApiKey: true } } });
        await expect(resume()).rejects.toThrow();
        sessionService.updateMeta({ sessionId, resumeMetadata: saved });
        key.mockReturnValue(null);
        await expect(resume()).rejects.toThrow(/Gemini API key/);
        key.mockImplementation(id => id === vendor ? "fixture-selected" : null);
        for (const type of ["oauth-personal", "agent-platform"]) {
          method(type);
          await expect(resume()).rejects.toThrow(/Gemini API key/);
        }
        method("gemini-api-key");
        vi.stubEnv("ADE_HOST_INSTANCE_ID", "cloud:fixture");
        await expect(resume()).rejects.toThrow();
        vi.stubEnv("ADE_HOST_INSTANCE_ID", "");
      } else {
        await expect(next.create({ ...args, sessionId, runtimeCliLaunch }, { restoringCli: true })).rejects.toThrow();
        await expect(next.create({ ...args, resumeMetadata: saved, runtimeCliLaunch: {
          provider, permissionMode: "default", ...pin,
        } })).rejects.toThrow();
        await expect(next.create({ ...args, runtimeCliLaunch: { provider, permissionMode: "default", ...pin } })).rejects.toThrow();
        await expect(next.create({ ...args, runtimeCliLaunch: { provider, permissionMode: "default", credentialId: "default" } })).rejects.toThrow();
      }
      expect(spawn).toHaveBeenCalledTimes(2);
      await resume();
      expect(spawn).toHaveBeenCalledTimes(3);
      const resumed = spawn.mock.calls.at(-1)!;
      expect(resumed[2].env?.[envKey]).toBe("fixture-selected");
      if (gemini) expect(resumed[2].env).not.toHaveProperty("GOOGLE_API_KEY");
      expect(JSON.stringify(resumed.slice(0, 2))).toContain(targetId);
      expect(sessionService.get(sessionId)?.resumeMetadata).toMatchObject({ ...pin, launch: pin });
    } finally {
      key.mockRestore();
      summary.mockRestore();
      account.mockRestore();
      homedir.mockRestore();
      first.disposeAll();
      next.disposeAll();
    }
  });

  it("refuses a replaced Cloud key both before setup and at the last check before spawning", async () => {
    const { makeService, spawn } = await terminal("codex");
    vi.stubEnv("ADE_HOST_INSTANCE_ID", "cloud:fixture");
    const service = makeService();
    const original = "a".repeat(32);
    const replacement = "b".repeat(32);
    let keyVersion = replacement;
    const account = vi.spyOn(apiKeyStore, "currentProviderKeyAccount").mockReturnValue(null);
    const summary = vi.spyOn(apiKeyStore, "getApiCredentialSummary").mockImplementation(() => ({
      provider: "openai", credentialId: "default", source: "store" as const, label: "Fixture",
      createdAt: "2026-01-01T00:00:00Z", updatedAt: "2026-01-01T00:00:00Z", keyVersion,
    }));
    const key = vi.spyOn(apiKeyStore, "getApiCredentialKey").mockReturnValue("fixture");
    const beforeLaunch = vi.fn(() => { keyVersion = replacement; });
    const launch = () => service.create({
      laneId: "lane-1", title: "CLI", cols: 80, rows: 24, toolType: "codex",
      runtimeCliLaunch: { provider: "codex", permissionMode: "default", credentialId: "default", cloudKeyVersion: original },
    }, { beforeLaunch });
    try {
      await expect(launch()).rejects.toThrow();
      expect(beforeLaunch).not.toHaveBeenCalled();
      keyVersion = original;
      await expect(launch()).rejects.toMatchObject({ adeExpected: "user" });
      expect(beforeLaunch).toHaveBeenCalledTimes(1);
      expect(spawn).not.toHaveBeenCalled();
    } finally {
      key.mockRestore();
      summary.mockRestore();
      account.mockRestore();
      service.disposeAll();
    }
  });

  it("keeps the Console plan through session ID backfill and refuses a wake without its binding", async () => {
    const { root, sessionService, makeService, spawn } = await terminal("opencode");
    const sessionId = "console-cli";
    const model = encodeOpenCodeRegistryId("opencode-go", "vendor/paid-model");
    const identity = {
      openCodeSelection: { source: "opencode-go", id: `api:${fixtureConnectionId}`, keyVersion: "rev:2" },
      connectionKeyVersion: "rev:2",
    } as const;
    sessionService.create({
      sessionId, laneId: "lane-1", ptyId: null, tracked: true, title: "CLI", toolType: "opencode",
      startedAt: new Date().toISOString(), transcriptPath: path.join(root, "console.log"),
      resumeMetadata: buildCliIdentityResumeMetadata({
        provider: "opencode", targetId: null, permissionMode: "default", model, ...identity,
        reasoningEffort: null, fastMode: null,
      }),
    });
    sessionService.setResumeCommand(sessionId, "opencode --session ses_0123456789abcdef");
    expect(sessionService.get(sessionId)?.resumeMetadata).toMatchObject({
      targetId: "ses_0123456789abcdef", ...identity, launch: { model, ...identity },
    });
    const service = makeService();
    try {
      await expect(service.sendToSession({ sessionId, text: "resume" })).rejects.toMatchObject({
        code: "pty_send_pre_delivery", adeExpected: "user",
      });
      expect(spawn).not.toHaveBeenCalled();
    } finally {
      service.disposeAll();
    }
  });

  it("does not park an automation prompt for later delivery when a Codex resume needs sign-in", async () => {
    const { sessionService, makeService, spawn } = await terminal("codex");
    // A custom endpoint permits unattended use but still needs a login.
    vi.stubEnv("OPENAI_BASE_URL", "https://gateway.example.invalid/v1");
    vi.stubEnv("OPENAI_API_KEY", "");
    vi.stubEnv("CODEX_API_KEY", "");
    const service = makeService();
    try {
      const { sessionId, ptyId } = await service.create({
        laneId: "lane-1", title: "CLI", cols: 80, rows: 24, toolType: "codex",
        runtimeCliLaunch: { provider: "codex", permissionMode: "default" },
      });
      sessionService.updateMeta({ sessionId, resumeMetadata: {
        provider: "codex", targetKind: "thread", targetId: "11111111-aaaa-4aaa-8aaa-aaaaaaaaaaaa",
        launch: { model: "gpt-5.5" },
      } });
      service.dispose({ sessionId, ptyId });
      vi.mocked(readCliLaunchSignIn).mockResolvedValueOnce("signed-out");
      await expect(service.sendToSession({ sessionId, text: "Deploy once" }, {
        automationRun: { automationId: "rule", name: "Webhook" },
      })).rejects.toThrow(/sign.in|signed in/i);
      expect(service.getSignInNeed(sessionId)?.holdsFirstMessage).toBeFalsy();
      expect((await service.releaseSignInHold({ sessionId, action: "signed-in" })).released).toBe(false);
      expect(spawn).toHaveBeenCalledTimes(1);
    } finally {
      service.disposeAll();
    }
  });

  it("keeps the selected Copilot PAT on launch and resume without forwarding ambient tokens", async () => {
    const { makeService, spawn, sessionService } = await terminal("copilot");
    const service = makeService();
    const keys = await import("../ai/apiKeyStore");
    const summary = vi.spyOn(keys, "getApiCredentialSummary").mockReturnValue({
      provider: "copilot", credentialId: "work", label: "Work", source: "store", createdAt: "", updatedAt: "",
      useWhenSignedOut: false, useForCloudChats: false,
    });
    const key = vi.spyOn(keys, "getApiCredentialKey").mockImplementation((provider, id) =>
      provider === "copilot" && id === "work" ? "selected-pat" : null);
    for (const name of ["COPILOT_GITHUB_TOKEN", "GH_TOKEN", "GITHUB_TOKEN"]) vi.stubEnv(name, "ambient");
    try {
      const { sessionId, ptyId } = await service.create({
        laneId: "lane-1", title: "CLI", cols: 80, rows: 24, toolType: "copilot",
        runtimeCliLaunch: { provider: "copilot", permissionMode: "default", credentialId: "work" },
      });
      const metadata = sessionService.get(sessionId)?.resumeMetadata;
      expect(metadata?.launch.credentialId).toBe("work");
      service.dispose({ sessionId, ptyId });
      await service.resumeSession({ sessionId });
      expect(spawn).toHaveBeenCalledTimes(2);
      for (const [, , options] of spawn.mock.calls) {
        expect(options.env?.COPILOT_GITHUB_TOKEN).toBe("selected-pat");
        expect(options.env).not.toHaveProperty("GH_TOKEN");
        expect(options.env).not.toHaveProperty("GITHUB_TOKEN");
      }
    } finally {
      key.mockRestore();
      summary.mockRestore();
      service.disposeAll();
    }
  });

  it.each(["oauth", "pat"] as const)("replaces a held Copilot shell with a fresh %s login and its first prompt", async kind => {
    const { makeService, spawn, latestPty } = await terminal("copilot");
    const service = makeService();
    const auth = await import("../ai/copilotAccountAuth");
    const resolve = vi.spyOn(auth, "resolveCopilotSessionAuth").mockResolvedValue({ kind: "none" });
    vi.mocked(readCliLaunchSignIn).mockResolvedValueOnce("signed-out");
    vi.stubEnv("COPILOT_GITHUB_TOKEN", "");
    vi.stubEnv("GITHUB_TOKEN", "ambient");
    const initialPrompt = "Review the pending change";
    try {
      const { sessionId } = await service.create({
        laneId: "lane-1", title: "CLI", cols: 80, rows: 24, toolType: "copilot",
        runtimeCliLaunch: { provider: "copilot", permissionMode: "default", initialPrompt },
      });
      expect(service.getSignInNeed(sessionId)).toMatchObject({ reason: "no-login", holdsFirstMessage: true });
      const shell = latestPty();
      expect(spawn.mock.calls[0]?.[2].env).not.toHaveProperty("COPILOT_GITHUB_TOKEN");
      resolve.mockResolvedValue(kind === "oauth"
        ? { kind, githubUserId: 42, login: "work", source: "copilot_app", acquireToken: async () => ({ accessToken: "oauth", expiresInSec: 7200 }) }
        : { kind, credentialId: "default", token: "pat" });
      expect(await service.releaseSignInHold({ sessionId, action: "signed-in" })).toEqual({ released: true });
      expect(shell.write).not.toHaveBeenCalled();
      expect(spawn).toHaveBeenCalledTimes(2);
      const [, args, options] = spawn.mock.calls[1]!;
      expect(options.env?.COPILOT_GITHUB_TOKEN).toBe(kind);
      expect(options.env).not.toHaveProperty("GITHUB_TOKEN");
      expect(args).toEqual(expect.arrayContaining(["-i", initialPrompt]));
      expect(await service.releaseSignInHold({ sessionId, action: "signed-in" })).toEqual({ released: false });
    } finally {
      resolve.mockRestore();
      service.disposeAll();
    }
  });

  it("refuses to spawn Copilot under another login when the selected OAuth grant cannot issue a token", async () => {
    const { makeService, spawn } = await terminal("copilot");
    const service = makeService();
    const auth = await import("../ai/copilotAccountAuth");
    const resolve = vi.spyOn(auth, "resolveCopilotSessionAuth").mockResolvedValue({
      kind: "oauth", githubUserId: 42, login: "work", source: "copilot_app",
      acquireToken: async () => { throw new Error("temporary directory error"); },
    });
    vi.stubEnv("COPILOT_GITHUB_TOKEN", "");
    vi.stubEnv("GH_TOKEN", "ambient");
    try {
      await expect(service.create({
        laneId: "lane-1", title: "CLI", cols: 80, rows: 24, toolType: "copilot",
        runtimeCliLaunch: { provider: "copilot", permissionMode: "default" },
      })).rejects.toThrow(/selected Copilot account/);
      expect(spawn).not.toHaveBeenCalled();
    } finally {
      resolve.mockRestore();
      service.disposeAll();
    }
  });

  it.each(["none", "oauth", "pat"] as const)("strips ambient GitHub tokens from a tracked Copilot launch (%s)", async kind => {
    const { makeService, spawn } = await terminal("copilot");
    const service = makeService();
    const auth = await import("../ai/copilotAccountAuth");
    const resolve = vi.spyOn(auth, "resolveCopilotSessionAuth").mockResolvedValue(kind === "oauth"
      ? { kind, githubUserId: 42, login: "work", source: "copilot_app", acquireToken: async () => ({ accessToken: "oauth", expiresInSec: 7200 }) }
      : kind === "pat" ? { kind, credentialId: "default", token: "pat" } : { kind });
    vi.stubEnv("COPILOT_GITHUB_TOKEN", "");
    vi.stubEnv("GH_TOKEN", "ambient");
    vi.stubEnv("GITHUB_TOKEN", "ambient");
    try {
      await service.create({
        laneId: "lane-1", title: "Copilot", cols: 80, rows: 24, tracked: true,
        toolType: "copilot", command: "copilot", startupCommand: "copilot",
      });
      const env = spawn.mock.calls.at(-1)?.[2].env;
      expect(resolve).toHaveBeenCalledWith(expect.objectContaining({ forExistingChat: false }));
      expect(env).not.toHaveProperty("GH_TOKEN");
      expect(env).not.toHaveProperty("GITHUB_TOKEN");
      expect(env?.COPILOT_GITHUB_TOKEN).toBe(kind === "none" ? undefined : kind);
    } finally {
      resolve.mockRestore();
      service.disposeAll();
    }
  });

  it.each([
    { ambient: false, windows: false },
    { ambient: true, windows: false },
    { ambient: true, windows: true },
  ])("isolates tracked Copilot custom routes from native sign-in (ambient $ambient, Windows $windows)", async ({ ambient, windows }) => {
    const { makeService, spawn } = await terminal("copilot");
    const service = makeService();
    const auth = await import("../ai/copilotAccountAuth");
    const carried = await import("../providerLogins/providerLoginCopilotEnv");
    const resolve = vi.spyOn(auth, "resolveCopilotSessionAuth");
    const carry = vi.spyOn(carried, "withCopilotCarriedEnv");
    vi.mocked(readCliLaunchSignIn).mockClear();
    const urlKey = windows ? "Copilot_Provider_Base_Url" : "COPILOT_PROVIDER_BASE_URL";
    const custom = { [urlKey]: "https://custom.test", COPILOT_PROVIDER_API_KEY: "byok", COPILOT_MODEL: "custom" };
    const keys = ["GH_TOKEN", "GITHUB_TOKEN", "COPILOT_GITHUB_TOKEN", "Gh_ToKeN"];
    for (const key of keys) vi.stubEnv(key, ambient ? "ambient" : "");
    carried.setCopilotCarriedToken({ token: "carried", hash: "fixture" });
    try {
      if (windows) vi.stubGlobal("process", Object.create(process, { platform: { value: "win32" } }));
      await service.create({
        laneId: "lane-1", title: "Copilot", cols: 80, rows: 24, tracked: true,
        toolType: "copilot", command: "copilot", startupCommand: "copilot", env: custom,
      });
      const env = spawn.mock.calls.at(-1)?.[2].env;
      expect(env).toMatchObject(custom);
      for (const key of keys) expect(env).not.toHaveProperty(key);
      expect(resolve).not.toHaveBeenCalled();
      expect(carry).not.toHaveBeenCalled();
      expect(readCliLaunchSignIn).not.toHaveBeenCalled();
    } finally {
      if (windows) vi.unstubAllGlobals();
      carried.setCopilotCarriedToken(null);
      carry.mockRestore();
      resolve.mockRestore();
      service.disposeAll();
    }
  });

  it.each(["claude", "codex"] as const)("does not expose an unselected %s key to the Cloud CLI or its sign-in check", async provider => {
    const { makeService, spawn } = await terminal(provider);
    const keys = provider === "claude" ? ["ANTHROPIC_API_KEY", "ANTHROPIC_AUTH_TOKEN"] : ["OPENAI_API_KEY", "CODEX_API_KEY"];
    const endpoint = provider === "claude" ? "ANTHROPIC_BASE_URL" : "OPENAI_BASE_URL";
    vi.stubEnv("ADE_HOST_INSTANCE_ID", "cloud:fixture");
    vi.stubEnv(endpoint, "");
    for (const key of keys) vi.stubEnv(key, "fixture-ambient");
    const service = makeService();
    const args = {
      laneId: "lane-1", title: "CLI", cols: 80, rows: 24, toolType: provider,
      runtimeCliLaunch: { provider, permissionMode: "default" },
    } as const;
    try {
      await service.create(args);
      const gate = vi.mocked(readCliLaunchSignIn).mock.calls.at(-1);
      expect(gate?.[0]).toBe(provider);
      for (const key of keys) {
        expect(gate?.[1]).not.toHaveProperty(key);
        expect(spawn.mock.calls.at(-1)?.[2].env).not.toHaveProperty(key);
        expect(process.env[key]).toBe("fixture-ambient");
      }
      vi.stubEnv(endpoint, "https://gateway.example.invalid");
      await service.create(args);
      for (const key of keys) expect(spawn.mock.calls.at(-1)?.[2].env?.[key]).toBe("fixture-ambient");
    } finally {
      service.disposeAll();
    }
  });

  it.each(["personal", "cloud"])("keeps unselected Gemini keys out of %s Antigravity terminals", async (target) => {
    const { root, makeService, sessionService, spawn } = await terminal("antigravity");
    vi.stubEnv("ADE_HOST_INSTANCE_ID", target === "cloud" ? "cloud:fixture" : "");
    vi.stubEnv("GEMINI_API_KEY", "ambient");
    const home = path.join(root, "home");
    const homedir = vi.spyOn(os, "homedir").mockReturnValue(home);
    const dir = path.join(home, ".gemini", "antigravity-cli");
    fs.mkdirSync(dir, { recursive: true });
    const settings = path.join(dir, "settings.json");
    const service = makeService();
    const args = {
      laneId: "lane-1", title: "CLI", cols: 80, rows: 24, toolType: "antigravity",
      runtimeCliLaunch: { provider: "antigravity", permissionMode: "default" },
    } as const;
    try {
      fs.writeFileSync(settings, JSON.stringify({ auth: { type: "gemini-api-key" } }));
      await expect(service.create(args)).rejects.toThrow(/Gemini API key/);
      expect(spawn).not.toHaveBeenCalled();
      fs.writeFileSync(settings, JSON.stringify({ auth: { type: "oauth-personal" } }));
      const google = { ...args, runtimeCliLaunch: { ...args.runtimeCliLaunch, disableAutomaticApiKey: true } };
      const { sessionId } = await service.create(google);
      expect(spawn.mock.calls.at(-1)?.[2].env).not.toHaveProperty("GEMINI_API_KEY");
      expect(sessionService.get(sessionId)?.resumeMetadata?.launch.disableAutomaticApiKey).toBe(true);
      if (target === "personal") {
        fs.writeFileSync(settings, JSON.stringify({ auth: { type: "agent-platform" } }));
        await expect(service.create(google)).rejects.toThrow(/Agent Platform/);
        expect(spawn).toHaveBeenCalledTimes(1);
        await service.create(args);
        expect(spawn).toHaveBeenCalledTimes(2);
      }
    } finally {
      homedir.mockRestore();
      service.disposeAll();
    }
  });

  it("checks live automation input against the spawned Codex route, independent of the Settings default", async () => {
    const { makeService } = await terminal("codex");
    vi.stubEnv("OPENAI_API_KEY", "");
    vi.stubEnv("OPENAI_BASE_URL", "");
    const store = getMachineProviderInstanceStore();
    const keyed = store.create({ provider: "codex", label: "Key" }).instance;
    fs.mkdirSync(keyed.configHome, { recursive: true });
    fs.writeFileSync(path.join(keyed.configHome, "auth.json"), JSON.stringify({ OPENAI_API_KEY: "test-key" }));
    store.setDefault(keyed.id);
    const service = makeService();
    const args = { laneId: "lane-1", title: "CLI", cols: 80, rows: 24, toolType: "codex" as const, command: "codex" };
    try {
      await expect(service.create({ ...args, automationId: "rule" })).rejects.toThrow(/Codex subscription/);
      const live = await service.create(args);
      const actions = getAdeActionDomainServices({
        ptyService: service, agentChatService: { typeIntoAgentCliWhenFree: vi.fn() },
      } as never);
      for (const [domain, action, payload] of [
        ["chat", "typeIntoCli", { sessionId: live.sessionId, text: "check" }],
        ["pty", "write", { ptyId: live.ptyId, data: "check\r" }],
        ["terminal", "write", { terminalId: live.sessionId, data: "check\r" }],
      ] as const) {
        scopeAutomationAdeActionArgs(domain, payload, "rule", action);
        const method = (actions[domain] as Record<string, (input: unknown) => Promise<unknown>>)[action]!;
        await expect(method(payload)).rejects.toThrow(/Codex subscription/);
      }
      expect(service.write({ ptyId: live.ptyId, data: "interactive" })).toBe(true);
      const allowed = await service.create({ ...args, automationId: "rule", env: { OPENAI_API_KEY: "explicit" } });
      const sent = await service.sendToSession({ sessionId: allowed.sessionId, automationId: "rule", text: "check" });
      expect(sent.reusedExistingRuntime).toBe(true);
    } finally {
      service.disposeAll();
    }
  });

  it("marks the exit before waiting for the PID and restores settings on failed resume", async () => {
    const { sessionService, makeService, broadcastExit } = await terminal("codex", DEAD_PID);
    const service = makeService();
    const { sessionId } = await service.create({
      laneId: "lane-1", title: "CLI", cols: 80, rows: 24, toolType: "codex",
      runtimeCliLaunch: { provider: "codex", permissionMode: "default" },
    });
    const resumeMetadata = { provider: "codex", targetKind: "thread", targetId: "11111111-aaaa-4aaa-8aaa-aaaaaaaaaaaa",
      launch: { model: "gpt-5.5" } } as const;
    sessionService.updateMeta({ sessionId, resumeMetadata });
    const exits: boolean[] = [];
    service.onExit((event) => exits.push(Boolean(event.relaunching)));
    const resume = vi.spyOn(service, "resumeSession").mockRejectedValueOnce(new Error("resume failed"));
    const kill = vi.spyOn(process, "kill").mockReturnValueOnce(true);
    vi.useFakeTimers();
    try {
      const failure = expect(service.restartAgentCli({ sessionId, model: "gpt-5.6-sol" })).rejects.toThrow("resume failed");
      await vi.advanceTimersByTimeAsync(0);
      expect(exits).toEqual([true]);
      expect(resume).not.toHaveBeenCalled();
      await vi.advanceTimersByTimeAsync(150);
      await failure;
      expect(exits).toEqual([true, false]);
      expect(broadcastExit.mock.calls.map(([event]) => Boolean(event.relaunching))).toEqual(exits);
      expect(sessionService.get(sessionId)?.resumeMetadata?.launch?.model).toBe("gpt-5.5");
    } finally {
      kill.mockRestore();
      vi.useRealTimers();
      service.disposeAll();
    }
  });

  it.each(["claude", "codex"] as const)("reopens the %s conversation the person was last in", async (provider) => {
    const { sessionService, makeService, spawn } = await terminal(provider);
    const service = makeService();
    const { ptyId, sessionId } = await service.create({
      laneId: "lane-1", title: "CLI", cols: 80, rows: 24, toolType: provider,
      runtimeCliLaunch: { provider, permissionMode: "default" },
    });
    const token = spawn.mock.calls.at(-1)?.[2].env?.ADE_CLI_TURN_HOOK_TOKEN ?? "";

    /** The hook the CLI runs for a prompt sent `atMs` in this session. */
    const hook = (session_id: string, atMs: number, other: { agent_id?: string; background?: true; side?: true } = {}) => {
      const hex = atMs.toString(16).padStart(12, "0");
      const payload = {
        hook_event_name: provider === "claude" ? "UserPromptSubmit" : "Stop",
        session_id,
        ...(provider === "codex" ? { turn_id: `${hex.slice(0, 8)}-${hex.slice(8)}-7000-8000-000000000000` } : {}),
        ...(other.agent_id ? { agent_id: other.agent_id } : {}),
      };
      const conversation = cliHookConversationSummary({
        provider,
        payload,
        env: other.background ? { CLAUDE_JOB_DIR: "/tmp/job" } : {},
        hookStartedAtMs: atMs,
        readCodexSessionMeta: () => ({ type: "session_meta", payload: { thread_source: other.side ? "tui_side_chat" : "user" } }),
      });
      expect(service.reportCliTurnHookEvent({ sessionId, provider, token, payload: { ...payload, ...conversation } })).toBe(true);
    };
    const [first, second, stranger] = ["1", "2", "3"].map((n) => `${n.repeat(8)}-aaaa-4aaa-8aaa-aaaaaaaaaaaa`) as [string, string, string];
    const start = Date.now();
    hook(first, start);
    hook(second, start + 2_000);
    // A turn of the old conversation that reports late, a subagent, and a
    // session beside this one (Claude's agents view, Codex's /side).
    hook(first, start + 1_000);
    hook(stranger, start + 3_000, { agent_id: "agent-1" });
    hook(stranger, start + 3_000, provider === "claude" ? { background: true } : { side: true });
    expect(sessionService.get(sessionId)?.resumeMetadata?.targetId).toBe(second);

    if (provider === "claude") {
      sessionService.requestAttention(sessionId, "pending", "sign_in");
      expect(sessionService.reconcileStaleRunningSessions({ liveOwnerPids: new Set(), freshActivityGraceMs: 0 })).toBe(1);
      expect(sessionService.get(sessionId)).toMatchObject({ attentionSource: null, attentionMessage: null, attentionRequestedAt: null });
    }
    service.dispose({ ptyId, sessionId });
    // A row already detached by an older host may still carry the obsolete hold.
    sessionService.requestAttention(sessionId, "pending", "sign_in");
    await service.resumeSession({ sessionId });
    expect(sessionService.get(sessionId)?.attentionSource).toBeNull();
    const reopened = JSON.stringify(spawn.mock.calls.at(-1)?.slice(0, 2));
    expect(spawn).toHaveBeenCalledTimes(2);
    expect(reopened).toContain(second);
    expect(reopened).not.toContain(first);
    service.disposeAll();
  });

  it("enforces Grok CLI signed-out fallback guards, competing env stripping, lane .env custom endpoints, and Cloud original-route checks", async () => {
    const { root, sessionService, makeService, spawn } = await terminal("grok");
    const grokHome = path.join(root, "grok-home");
    vi.stubEnv("GROK_HOME", grokHome);
    vi.stubEnv("DAEX_CLOUD_INSTANCE_ID", "");
    vi.stubEnv("ADE_HOST_INSTANCE_ID", "");
    for (const keyName of [
      "XAI_API_KEY", "GROK_CODE_XAI_API_KEY", "GROK_AUTH", "CURSOR_AUTH_TOKEN",
      "GROK_XAI_API_BASE_URL", "GROK_MODELS_BASE_URL", "GROK_MODELS_LIST_URL",
    ]) vi.stubEnv(keyName, "");

    const keyVersion = "c".repeat(32);
    let useWhenSignedOut = true;
    const summary = vi.spyOn(apiKeyStore, "getApiCredentialSummary").mockImplementation((provider) => (
      provider === "xai"
        ? {
            provider: "xai", credentialId: "default", source: "store" as const, label: "xAI",
            createdAt: "2026-01-01T00:00:00Z", updatedAt: "2026-01-01T00:00:00Z",
            keyVersion, useWhenSignedOut, useForCloudChats: true,
          }
        : null
    ));
    const key = vi.spyOn(apiKeyStore, "getApiCredentialKey").mockImplementation((provider) => (
      provider === "xai" ? "xai-dummy-cli-key" : null
    ));
    let laneEnv: Record<string, string> = {};
    const service = makeService({ getLaneRuntimeEnv: async () => laneEnv });
    const baseArgs = { laneId: "lane-1", title: "Grok", cols: 80, rows: 24, toolType: "grok" as const };
    const { cloudCliNeedsOriginalRoute, resolveTrackedCliPreset } = await import("../chat/harnessPresetLaunch");
    try {
      // 1. Agent-spawned Grok CLI never adopts signed-out fallback key.
      const agentCli = await service.create({
        ...baseArgs, launchedBy: "agent", launchedBySessionId: "parent-1",
        runtimeCliLaunch: { provider: "grok", permissionMode: "default" },
      });
      expect(sessionService.get(agentCli.sessionId)?.resumeMetadata?.credentialId).toBeFalsy();
      expect(spawn.mock.calls.at(-1)?.[2].env?.XAI_API_KEY).toBeFalsy();

      // 2. Lane .env explicit custom endpoint suppresses signed-out fallback and stays intact.
      laneEnv = { GROK_XAI_API_BASE_URL: "https://lane-custom-grok.invalid" };
      const customCli = await service.create({
        ...baseArgs,
        runtimeCliLaunch: { provider: "grok", permissionMode: "default" },
      });
      expect(sessionService.get(customCli.sessionId)?.resumeMetadata?.credentialId).toBeFalsy();
      expect(spawn.mock.calls.at(-1)?.[2].env?.GROK_XAI_API_BASE_URL).toBe("https://lane-custom-grok.invalid");
      expect(spawn.mock.calls.at(-1)?.[2].env?.XAI_API_KEY).toBeFalsy();
      laneEnv = {};

      // 3. Spawn-time useWhenSignedOut recheck blocks launch if turned off after initial fallback check.
      await expect(service.create(
        { ...baseArgs, runtimeCliLaunch: { provider: "grok", permissionMode: "default" } },
        { beforeLaunch: () => { useWhenSignedOut = false; } },
      )).rejects.toThrow(/Automatic use of the xAI key was turned off/);
      useWhenSignedOut = true;

      // 4. Managed key-backed Grok CLI strips ambient competing Grok auth & endpoint env vars.
      vi.stubEnv("GROK_CODE_XAI_API_KEY", "ambient-code-key");
      vi.stubEnv("GROK_AUTH", "ambient-grok-auth");
      vi.stubEnv("CURSOR_AUTH_TOKEN", "ambient-cursor-token");
      vi.stubEnv("GROK_XAI_API_BASE_URL", "https://ambient-endpoint.invalid");
      vi.stubEnv("GROK_MODELS_BASE_URL", "https://ambient-models.invalid");
      vi.stubEnv("GROK_MODELS_LIST_URL", "https://ambient-list.invalid");
      await service.create({
        ...baseArgs,
        runtimeCliLaunch: { provider: "grok", permissionMode: "default", credentialId: "default", connectionKeyVersion: keyVersion },
      });
      const keyedEnv = spawn.mock.calls.at(-1)?.[2].env ?? {};
      expect(keyedEnv.XAI_API_KEY).toBe("xai-dummy-cli-key");
      expect(keyedEnv.GROK_HOME).toBeTruthy();
      expect(keyedEnv.GROK_HOME).not.toBe(grokHome);
      for (const leaked of [
        "GROK_CODE_XAI_API_KEY", "GROK_AUTH", "CURSOR_AUTH_TOKEN",
        "GROK_XAI_API_BASE_URL", "GROK_MODELS_BASE_URL", "GROK_MODELS_LIST_URL",
      ]) {
        expect(keyedEnv[leaked]).toBeUndefined();
      }

      // 5. Cloud Grok CLI enforces cloudCliNeedsOriginalRoute (fails closed on unavailable key / unpinned resume).
      vi.stubEnv("ADE_HOST_INSTANCE_ID", "cloud:fixture");
      expect(cloudCliNeedsOriginalRoute("grok")).toBe(true);
      summary.mockReturnValue(null);
      expect(() => resolveTrackedCliPreset("grok", { credentialId: "default" })).toThrow(/API key is not on this machine|sign-in is unavailable/);
      const unpinnedCloudGrokMeta = {
        provider: "grok" as const, targetKind: "session" as const, targetId: "sess-cloud-1",
        credentialId: "default", launch: { permissionMode: "default" as const, credentialId: "default" },
      };
      await expect(service.create({
        ...baseArgs,
        resumeMetadata: unpinnedCloudGrokMeta,
      })).rejects.toThrow(/Choose the Cloud API key again/);
      await expect(service.create({
        ...baseArgs,
        runtimeCliLaunch: { provider: "grok", permissionMode: "default" },
        resumeMetadata: unpinnedCloudGrokMeta,
      })).rejects.toThrow(/saved CLI key is unavailable/);
    } finally {
      key.mockRestore();
      summary.mockRestore();
      service.disposeAll();
    }
  });
});
