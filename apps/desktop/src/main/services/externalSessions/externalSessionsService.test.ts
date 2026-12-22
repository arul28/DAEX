import { execFile } from "node:child_process";
import type * as ChildProcessModule from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { Writable } from "node:stream";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type {
  AgentChatSessionSummary,
  PtyCreateArgs,
} from "../../../shared/types";
import { createExternalSessionsService, type ExternalChatRecoverySource } from "./externalSessionsService";
import { createImportedSessionStore, importedSessionsPath } from "./importedSessionStore";
import { transplantClaudeSession } from "./claudeSessionTransplant";
import type * as ProviderSessionHandlesModule from "./providerSessionHandles";
import { resetSharedProviderInstanceStoresForTests } from "../../../../../ade-cli/src/services/providerInstances/providerInstanceStore";
import { claudeProjectSlugForCwd } from "./discoveryUtils";
import { droidProjectSlugForCwd } from "./discoverDroid";
import { qwenProjectSlugForCwd } from "./discoverQwen";
import { buildTrackedCliResumeLaunchCommand } from "../../../shared/cliLaunch";
import type { PermissionLevel } from "../../../shared/permissionLadder";

const computerUseMocks = vi.hoisted(() => ({
  resolveCodexComputerUseMcpConfig: vi.fn(async () => null),
}));

vi.mock("node:child_process", async (importOriginal) => {
  const actual = await importOriginal<typeof ChildProcessModule>();
  return { ...actual, execFile: vi.fn() };
});

vi.mock("../../utils/codexComputerUse", () => ({
  resolveCodexComputerUseMcpConfig: computerUseMocks.resolveCodexComputerUseMcpConfig,
}));

vi.mock("./providerSessionHandles", async (importOriginal) => {
  const actual = await importOriginal<typeof ProviderSessionHandlesModule>();
  return {
    ...actual,
    inspectLiveProviderSessions: vi.fn(() => ({
      availability: { available: true as const, method: "lsof" as const },
      byKey: new Map(),
    })),
  };
});

const execFileMock = vi.mocked(execFile);
let root: string;

function writeJsonl(filePath: string, rows: unknown[]): void {
  fs.mkdirSync(path.dirname(filePath), { recursive: true });
  fs.writeFileSync(filePath, rows.map((row) => JSON.stringify(row)).join("\n") + "\n", "utf8");
}

/** Droid names a session directory after its slash-escaped cwd. */

function makeLogger() {
  return { warn: vi.fn(), info: vi.fn() };
}

function makeImportedChatSummary(sessionId: string): AgentChatSessionSummary {
  return {
    sessionId,
    laneId: "lane-1",
    provider: "claude",
    model: "sonnet",
    status: "idle",
    startedAt: "2026-07-06T10:00:00.000Z",
    endedAt: null,
    lastActivityAt: "2026-07-06T10:00:00.000Z",
    lastOutputPreview: null,
    summary: null,
    nextWakeAt: null,
  };
}

let previousAdeHome: string | undefined;

beforeEach(() => {
  execFileMock.mockReset();
  // The mocked execFile is the boundary; on Windows the droid probe would start
  // on the off-thread spawner instead and skip it.
  vi.stubEnv("ADE_DISABLE_OFF_THREAD_SPAWN", "1");
  computerUseMocks.resolveCodexComputerUseMcpConfig.mockReset();
  computerUseMocks.resolveCodexComputerUseMcpConfig.mockResolvedValue(null);
  root = fs.mkdtempSync(path.join(os.tmpdir(), "ade-external-service-"));
  // The durable import log lives under the ADE home; pin it so a developer's
  // real one can never be written to by a test that spreads `process.env`.
  previousAdeHome = process.env.ADE_HOME;
  process.env.ADE_HOME = path.join(root, "ade-home");
});

afterEach(() => {
  if (previousAdeHome === undefined) delete process.env.ADE_HOME;
  else process.env.ADE_HOME = previousAdeHome;
  fs.rmSync(root, { recursive: true, force: true });
  vi.unstubAllEnvs();
});

describe("externalSessionsService", () => {
  it("rejects unsafe exact lookup ids before provider path resolution", async () => {
    const service = createExternalSessionsService({
      projectRoot: path.join(root, "repo"),
      homeDir: path.join(root, "home"),
      laneService: {},
      sessionService: { list: () => [], listClaudeSessionPointers: () => [] },
      ptyService: { create: vi.fn() },
      logger: makeLogger(),
    });
    const statSync = vi.spyOn(fs, "statSync");
    try {
      await expect(service.list({ providers: ["cursor", "droid"], scope: "all", sessionId: "../../outside" }))
        .resolves.toEqual([]);
      await expect(service.list({ providers: ["codex"], scope: "all", sessionId: "not-a-uuid" }))
        .resolves.toEqual([]);
      expect(statSync).not.toHaveBeenCalled();
    } finally {
      statSync.mockRestore();
    }
  });

  it("enforces lane-scoped import source cwd before invoking any import branch", async () => {
    const homeDir = path.join(root, "home");
    const projectRoot = path.join(root, "repo");
    const laneCwd = path.join(projectRoot, ".ade", "worktrees", "lane-1");
    const outsideCwd = path.join(root, "outside-project");
    fs.mkdirSync(laneCwd, { recursive: true });
    fs.mkdirSync(outsideCwd, { recursive: true });
    const insideClaudeId = "11111111-1111-4111-8111-111111111111";
    const outsideClaudeId = "22222222-2222-4222-8222-222222222222";
    const insideCodexId = "33333333-3333-4333-8333-333333333333";
    const outsideCodexId = "44444444-4444-4444-8444-444444444444";
    const missingCodexId = "55555555-5555-4555-8555-555555555555";
    const insideClaudePath = path.join(homeDir, ".claude", "projects", claudeProjectSlugForCwd(laneCwd), `${insideClaudeId}.jsonl`);
    writeJsonl(insideClaudePath, [
      { type: "message", sessionId: insideClaudeId, cwd: laneCwd, timestamp: "2025-11-01T09:00:00.000Z", message: { role: "user", content: "inside" } },
      { type: "message", sessionId: insideClaudeId, cwd: laneCwd, timestamp: "2025-11-01T10:30:00.000Z", message: { role: "assistant", content: "done" } },
    ]);
    const historicalMtime = new Date("2025-11-01T10:30:00.000Z");
    fs.utimesSync(insideClaudePath, historicalMtime, historicalMtime);
    writeJsonl(path.join(homeDir, ".claude", "projects", claudeProjectSlugForCwd(outsideCwd), `${outsideClaudeId}.jsonl`), [
      { type: "message", sessionId: outsideClaudeId, cwd: outsideCwd, message: { role: "user", content: "outside" } },
    ]);
    writeJsonl(path.join(homeDir, ".codex", "sessions", "2026", "07", "06", `rollout-2026-07-06T10-00-00-${insideCodexId}.jsonl`), [
      {
        timestamp: "2026-07-06T10:00:00.000Z",
        type: "session_meta",
        payload: { id: insideCodexId, cwd: laneCwd, timestamp: "2026-07-06T10:00:00.000Z" },
      },
    ]);
    writeJsonl(path.join(homeDir, ".codex", "sessions", "2026", "07", "06", `rollout-2026-07-06T10-01-00-${outsideCodexId}.jsonl`), [
      {
        timestamp: "2026-07-06T10:01:00.000Z",
        type: "session_meta",
        payload: { id: outsideCodexId, cwd: outsideCwd, timestamp: "2026-07-06T10:01:00.000Z" },
      },
    ]);
    const chatImporter = {
      importExternalChatSession: vi.fn(async (importArgs: { externalSessionId: string }) => ({
        chatSessionId: "chat-import",
        chatSummary: makeImportedChatSummary("chat-import"),
        providerTargetId: importArgs.externalSessionId,
      })),
    };
    const create = vi.fn(async (_args: PtyCreateArgs) => ({ sessionId: "terminal-import", ptyId: "pty-import", pid: 456 }));
    const service = createExternalSessionsService({
      droidForkSupported: true,
      projectRoot,
      homeDir,
      laneService: { getLaneWorktreePath: () => laneCwd },
      sessionService: { list: () => [], listClaudeSessionPointers: () => [] },
      ptyService: { create },
      logger: makeLogger(),
      chatImporter,
    });

    await expect(service.importExternalSession({
      provider: "codex",
      sessionId: missingCodexId,
      laneId: "lane-1",
      target: "cli",
      mode: "resume",
      enforceLaneScopeCwd: laneCwd,
    })).rejects.toThrow(/not found or is not resumable/i);
    await expect(service.importExternalSession({
      provider: "codex",
      sessionId: outsideCodexId,
      laneId: "lane-1",
      target: "cli",
      mode: "resume",
      enforceLaneScopeCwd: laneCwd,
    })).rejects.toThrow(/not permitted/i);
    await expect(service.importExternalSession({
      provider: "claude",
      sessionId: outsideClaudeId,
      laneId: "lane-1",
      target: "cli",
      mode: "fork",
      enforceLaneScopeCwd: laneCwd,
    })).rejects.toThrow(/not permitted/i);
    await expect(service.importExternalSession({
      provider: "claude",
      sessionId: outsideClaudeId,
      laneId: "lane-1",
      target: "chat",
      mode: "resume",
      enforceLaneScopeCwd: laneCwd,
    })).rejects.toThrow(/not permitted/i);
    expect(create).not.toHaveBeenCalled();
    expect(chatImporter.importExternalChatSession).not.toHaveBeenCalled();

    await expect(service.importExternalSession({
      provider: "codex",
      sessionId: insideCodexId,
      laneId: "lane-1",
      target: "cli",
      mode: "resume",
      enforceLaneScopeCwd: laneCwd,
    })).resolves.toEqual({ kind: "cli", sessionId: "terminal-import", ptyId: "pty-import", laneId: "lane-1" });
    await expect(service.importExternalSession({
      provider: "claude",
      sessionId: insideClaudeId,
      laneId: "lane-1",
      target: "cli",
      mode: "fork",
      enforceLaneScopeCwd: laneCwd,
    })).resolves.toEqual({ kind: "cli", sessionId: "terminal-import", ptyId: "pty-import", laneId: "lane-1" });
    await expect(service.importExternalSession({
      provider: "claude",
      sessionId: insideClaudeId,
      laneId: "lane-1",
      target: "chat",
      mode: "resume",
      enforceLaneScopeCwd: laneCwd,
    })).resolves.toEqual({
      kind: "chat",
      chatSessionId: "chat-import",
      laneId: "lane-1",
      chatSummary: makeImportedChatSummary("chat-import"),
    });
    expect(create).toHaveBeenCalledTimes(2);
    expect(chatImporter.importExternalChatSession).toHaveBeenCalledWith(expect.objectContaining({
      provider: "claude",
      externalSessionId: insideClaudeId,
      laneId: "lane-1",
      cwd: laneCwd,
      fork: false,
      sourceCreatedAt: Date.parse("2025-11-01T09:00:00.000Z"),
    }));
    // The file's own date is not the chat's: a copied file has a new one.
    expect(chatImporter.importExternalChatSession.mock.lastCall?.[0]).not.toHaveProperty("sourceLastActivityAt");
  });

  it("rejects invalid external session ids before import", async () => {
    const projectRoot = path.join(root, "repo");
    const laneCwd = path.join(projectRoot, ".ade", "worktrees", "lane-1");
    fs.mkdirSync(laneCwd, { recursive: true });
    const create = vi.fn();
    const service = createExternalSessionsService({
      droidForkSupported: true,
      projectRoot,
      homeDir: path.join(root, "home"),
      laneService: { getLaneWorktreePath: () => laneCwd },
      sessionService: { list: () => [], listClaudeSessionPointers: () => [] },
      ptyService: { create },
      logger: makeLogger(),
    });

    await expect(service.importExternalSession({
      provider: "codex",
      sessionId: "--help",
      laneId: "lane-1",
      target: "cli",
      mode: "resume",
    })).rejects.toThrow(/codex external session id is invalid/i);
    await expect(service.importExternalSession({
      provider: "droid",
      sessionId: "--help",
      laneId: "lane-1",
      target: "cli",
      mode: "fork",
    })).rejects.toThrow(/droid external session id is invalid/i);
    await expect(service.importExternalSession({
      provider: "opencode",
      sessionId: "ab",
      laneId: "lane-1",
      target: "cli",
      mode: "resume",
    })).rejects.toThrow(/opencode external session id is invalid/i);
    await expect(service.importExternalSession({
      provider: "cursor",
      sessionId: "agent-77777777-7777-4777-8777-777777777777",
      laneId: "lane-1",
      target: "cli",
      mode: "resume",
    })).rejects.toThrow(/not resumable/i);
    expect(create).not.toHaveBeenCalled();
  });
});

/**
 * Windows and macOS resolve paths case-insensitively, `fs.realpathSync` does
 * NOT canonicalize case on Windows (it hands both spellings back unchanged),
 * and PowerShell preserves whatever the user typed after `cd`. So a CLI run in
 * the lane folder routinely records a spelling ADE never wrote. Comparing those
 * with `===` reads the lane's own session as belonging somewhere else.
 *
 * On Linux the two spellings really are two directories, so the cases run only
 * where the platform agrees they are one.
 */
const itOnCaseInsensitiveFs = it.runIf(process.platform === "win32" || process.platform === "darwin");

describe("externalSessionsService cwd matching ignores path case", () => {
  itOnCaseInsensitiveFs("still marks a case-different session as belonging to the lane", async () => {
    const homeDir = path.join(root, "home");
    const projectRoot = path.join(root, "repo");
    const laneCwd = path.join(projectRoot, ".ade", "worktrees", "lane-1");
    fs.mkdirSync(laneCwd, { recursive: true });
    // The same folder as `laneCwd`, spelled the way a shell might have echoed it.
    const recordedCwd = path.join(projectRoot, ".ade", "worktrees", "LANE-1");
    const id = "66666666-6666-4666-8666-666666666666";
    const filePath = path.join(homeDir, ".claude", "projects", claudeProjectSlugForCwd(recordedCwd), `${id}.jsonl`);
    writeJsonl(filePath, [
      {
        type: "message",
        sessionId: id,
        cwd: recordedCwd,
        timestamp: "2026-07-06T10:00:00.000Z",
        message: { role: "user", content: "same folder, other casing" },
      },
    ]);

    const service = createExternalSessionsService({
      droidForkSupported: true,
      projectRoot,
      homeDir,
      laneService: { getLaneWorktreePath: () => laneCwd },
      sessionService: { list: () => [], listClaudeSessionPointers: () => [] },
      ptyService: { create: vi.fn() },
      logger: makeLogger(),
    });

    const sessions = await service.list({ providers: ["claude"], laneId: "lane-1", scope: "project", limit: 5 });

    expect(sessions).toHaveLength(1);
    expect(sessions[0]).toMatchObject({ id, cwdMatchesRequestedLane: true });
    // A same-folder resume must stay resumable in place rather than demanding a copy.
    expect(sessions[0]!.capabilities).toMatchObject({ resumeInPlace: true });
  });

  itOnCaseInsensitiveFs("forks a case-different Claude session in place instead of transplanting it", async () => {
    const homeDir = path.join(root, "home");
    const projectRoot = path.join(root, "repo");
    const laneCwd = path.join(projectRoot, ".ade", "worktrees", "lane-1");
    fs.mkdirSync(laneCwd, { recursive: true });
    const recordedCwd = path.join(projectRoot, ".ade", "worktrees", "LANE-1");
    const id = "77777777-7777-4777-8777-777777777777";
    writeJsonl(
      path.join(homeDir, ".claude", "projects", claudeProjectSlugForCwd(recordedCwd), `${id}.jsonl`),
      [
        {
          type: "message",
          sessionId: id,
          cwd: recordedCwd,
          timestamp: "2026-07-06T10:00:00.000Z",
          message: { role: "user", content: "fork me in place" },
        },
      ],
    );
    const create = vi.fn(async (_args: PtyCreateArgs) => ({
      sessionId: "terminal-claude",
      ptyId: "pty-claude",
      pid: 42,
    }));
    const service = createExternalSessionsService({
      projectRoot,
      homeDir,
      laneService: { getLaneWorktreePath: () => laneCwd },
      sessionService: { list: () => [], listClaudeSessionPointers: () => [] },
      ptyService: { create },
      logger: makeLogger(),
    });

    await service.importExternalSession({
      provider: "claude",
      sessionId: id,
      laneId: "lane-1",
      target: "cli",
      mode: "fork",
    });

    const ptyArgs = create.mock.calls[0]![0];
    // A transplant would duplicate the whole transcript under a fresh uuid and
    // launch that id instead; the cheap in-place fork keeps the original.
    expect(ptyArgs.startupCommand).toContain(id);
    expect(ptyArgs.allowExternalCwd).toBe(false);
  });
});

describe("transplantClaudeSession", () => {

  it("rejects and removes the temp file when the Claude fork rewrite stream fails", async () => {
    const configDir = path.join(root, "claude");
    const sourceCwd = path.join(root, "source");
    const targetCwd = path.join(root, "target");
    const sessionId = "aaaaaaaa-bbbb-4ccc-8ddd-eeeeeeeeeeee";
    const sourcePath = path.join(configDir, "projects", claudeProjectSlugForCwd(sourceCwd), `${sessionId}.jsonl`);
    writeJsonl(sourcePath, [
      { type: "message", sessionId, text: "source stays intact" },
    ]);
    const sourceBefore = fs.readFileSync(sourcePath, "utf8");
    let tempPath: string | null = null;
    const writeFailure = new Error("mock Claude rewrite stream failure");
    const createWriteStream = vi.spyOn(fs, "createWriteStream").mockImplementation((filePath) => {
      tempPath = String(filePath);
      fs.mkdirSync(path.dirname(tempPath), { recursive: true });
      fs.writeFileSync(tempPath, "partial temp", "utf8");
      return new Writable({
        write(_chunk, _encoding, callback) {
          callback(writeFailure);
        },
      }) as fs.WriteStream;
    });

    try {
      await expect(transplantClaudeSession({ sessionId, sourceCwd, targetCwd, fork: true, configDir }))
        .rejects.toThrow("mock Claude rewrite stream failure");
    } finally {
      createWriteStream.mockRestore();
    }

    expect(tempPath).toBeTruthy();
    expect(fs.existsSync(tempPath!)).toBe(false);
    expect(fs.readFileSync(sourcePath, "utf8")).toBe(sourceBefore);
    const targetDir = path.join(configDir, "projects", claudeProjectSlugForCwd(targetCwd));
    const targetFiles = fs.existsSync(targetDir) ? fs.readdirSync(targetDir) : [];
    expect(targetFiles.filter((name) => name.endsWith(".tmp"))).toEqual([]);
    expect(targetFiles.filter((name) => name.endsWith(".jsonl"))).toEqual([]);
  });

  it("rolls back the fork transcript and sidecar directory when sidecar copy fails", async () => {
    const configDir = path.join(root, "claude-sidecar-rollback");
    const sourceCwd = path.join(root, "source-sidecar");
    const targetCwd = path.join(root, "target-sidecar");
    const sessionId = "bbbbbbbb-cccc-4ddd-8eee-ffffffffffff";
    const sourceDir = path.join(configDir, "projects", claudeProjectSlugForCwd(sourceCwd));
    const sourcePath = path.join(sourceDir, `${sessionId}.jsonl`);
    writeJsonl(sourcePath, [{ type: "message", sessionId, text: "source stays intact" }]);
    fs.mkdirSync(path.join(sourceDir, sessionId), { recursive: true });
    fs.writeFileSync(path.join(sourceDir, sessionId, "tool-result.txt"), "sidecar", "utf8");
    const copyFile = vi.spyOn(fs.promises, "copyFile").mockRejectedValueOnce(new Error("mock sidecar copy failure"));

    try {
      await expect(transplantClaudeSession({ sessionId, sourceCwd, targetCwd, fork: true, configDir }))
        .rejects.toThrow("mock sidecar copy failure");
    } finally {
      copyFile.mockRestore();
    }

    expect(fs.existsSync(sourcePath)).toBe(true);
    const targetDir = path.join(configDir, "projects", claudeProjectSlugForCwd(targetCwd));
    expect(fs.existsSync(targetDir) ? fs.readdirSync(targetDir) : []).toEqual([]);
  });

  it("rejects adopt-moving onto an existing Claude target without clobbering it", async () => {
    const configDir = path.join(root, "claude");
    const sourceCwd = path.join(root, "source");
    const targetCwd = path.join(root, "target");
    const sessionId = "bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb";
    const sourcePath = path.join(configDir, "projects", claudeProjectSlugForCwd(sourceCwd), `${sessionId}.jsonl`);
    const targetPath = path.join(configDir, "projects", claudeProjectSlugForCwd(targetCwd), `${sessionId}.jsonl`);
    writeJsonl(sourcePath, [{ type: "message", sessionId, text: "source transcript" }]);
    writeJsonl(targetPath, [{ type: "message", sessionId, text: "existing transcript" }]);
    const sourceBefore = fs.readFileSync(sourcePath, "utf8");
    const targetBefore = fs.readFileSync(targetPath, "utf8");

    await expect(transplantClaudeSession({ sessionId, sourceCwd, targetCwd, fork: false, configDir }))
      .rejects.toThrow(`Claude target session already exists at ${targetPath}.`);

    expect(fs.readFileSync(sourcePath, "utf8")).toBe(sourceBefore);
    expect(fs.readFileSync(targetPath, "utf8")).toBe(targetBefore);
  });
});

// importedSessionStore suite (folded in from importedSessionStore.test.ts during
// /test consolidation; the store's only consumer is this service).
describe("imported session store (module)", () => {
let storeRoot: string;

function storeRecord(index: number) {
  return {
    provider: "codex",
    externalId: `external-${index}`,
    targetId: null,
    kind: "cli" as const,
    adeSessionId: `ade-${index}`,
    mode: "continue" as const,
  };
}

beforeEach(() => {
  storeRoot = fs.mkdtempSync(path.join(os.tmpdir(), "ade-imported-store-"));
});

afterEach(() => {
  fs.rmSync(storeRoot, { recursive: true, force: true });
});

describe("imported session store", () => {
  it("keeps a record another host appended since this store last read", () => {
    const desktop = createImportedSessionStore({ homeDir: storeRoot });
    const headless = createImportedSessionStore({ homeDir: storeRoot });

    desktop.record(storeRecord(1));
    // Populates the desktop store's cache, which the second write must not trust.
    expect(desktop.list()).toHaveLength(1);
    headless.record(storeRecord(2));
    desktop.record(storeRecord(3));

    const externalIds = createImportedSessionStore({ homeDir: storeRoot })
      .list()
      .map((entry) => entry.externalId)
      .sort();
    expect(externalIds).toEqual(["external-1", "external-2", "external-3"]);
  });

  it("takes over a lock left behind by a process that died holding it", () => {
    const filePath = importedSessionsPath({ homeDir: storeRoot });
    const lockPath = `${filePath}.lock`;
    fs.mkdirSync(path.dirname(filePath), { recursive: true });
    fs.writeFileSync(lockPath, "", "utf8");
    const longAgo = (Date.now() - 60_000) / 1000;
    fs.utimesSync(lockPath, longAgo, longAgo);
    const warn = vi.fn();
    const store = createImportedSessionStore({ homeDir: storeRoot, logger: { warn } });

    const startedAt = Date.now();
    store.record(storeRecord(1));

    expect(store.list().map((entry) => entry.externalId)).toEqual(["external-1"]);
    expect(warn).not.toHaveBeenCalled();
    // Waiting out a lock nobody holds would stall every import behind it.
    expect(Date.now() - startedAt).toBeLessThan(500);
    expect(fs.existsSync(lockPath)).toBe(false);
  });

  it("writes anyway when a live lock never clears", () => {
    const filePath = importedSessionsPath({ homeDir: storeRoot });
    const lockPath = `${filePath}.lock`;
    fs.mkdirSync(path.dirname(filePath), { recursive: true });
    fs.writeFileSync(lockPath, "", "utf8");
    const warn = vi.fn();
    const store = createImportedSessionStore({ homeDir: storeRoot, logger: { warn } });

    // An import that already created the ADE session must never fail because
    // its receipt could not take the lock.
    store.record(storeRecord(1));

    expect(store.list().map((entry) => entry.externalId)).toEqual(["external-1"]);
    expect(warn).toHaveBeenCalledWith(
      "external_sessions.imported_store_lock_timeout",
      expect.objectContaining({ path: lockPath }),
    );
  });
});
});

describe("externalSessionsService ACP provider imports", () => {
  let root: string;
  let homeDir: string;
  let laneCwd: string;
  let previousAdeHome: string | undefined;

  beforeEach(() => {
    root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "ade-acp-import-")));
    homeDir = path.join(root, "home");
    laneCwd = path.join(root, "repo", ".ade", "worktrees", "lane-1");
    fs.mkdirSync(laneCwd, { recursive: true });
    // The durable import log lives under the ADE home; keep it inside the test.
    previousAdeHome = process.env.ADE_HOME;
    process.env.ADE_HOME = path.join(root, "ade-home");
  });

  afterEach(() => {
    if (previousAdeHome === undefined) delete process.env.ADE_HOME;
    else process.env.ADE_HOME = previousAdeHome;
    fs.rmSync(root, { recursive: true, force: true });
  });

  function writeJsonl(filePath: string, rows: unknown[]): void {
    fs.mkdirSync(path.dirname(filePath), { recursive: true });
    fs.writeFileSync(filePath, rows.map((row) => JSON.stringify(row)).join("\n") + "\n", "utf8");
  }

  function writeQwenSession(cwd: string, id: string): void {
    const base = { parentUuid: null, sessionId: id, cwd, version: "0.22.3" };
    writeJsonl(path.join(homeDir, ".qwen", "projects", qwenProjectSlugForCwd(cwd), "chats", `${id}.jsonl`), [
      { ...base, uuid: "u1", timestamp: "2026-09-01T10:00:00.000Z", type: "user", provenance: "real_user", message: { role: "user", parts: [{ text: "hi" }] } },
      { ...base, uuid: "s1", timestamp: "2026-09-01T10:00:00.100Z", type: "system", subtype: "attribution_snapshot", provenance: "system", systemPayload: {} },
    ]);
  }

  describe("ACP provider CLI copies", () => {

    it("refuses to copy a Qwen session into a lane other than its own", async () => {
      const otherCwd = path.join(root, "repo", ".ade", "worktrees", "lane-2");
      fs.mkdirSync(otherCwd, { recursive: true });
      const id = "c04c33c1-71ca-4eb8-b6c1-ac3f0a5034b7";
      writeQwenSession(otherCwd, id);
      const create = vi.fn();
      const service = createExternalSessionsService({
        projectRoot: path.join(root, "repo"),
        homeDir,
        env: {},
        laneService: {
          getLaneWorktreePath: (laneId: string) => (laneId === "lane-2" ? otherCwd : laneCwd),
          list: () => [
            { id: "lane-1", name: "Lane one", branchRef: "refs/heads/one", color: null, laneType: "worktree", worktreePath: laneCwd },
            { id: "lane-2", name: "Lane two", branchRef: "refs/heads/two", color: null, laneType: "worktree", worktreePath: otherCwd },
          ],
        },
        sessionService: { list: () => [], listClaudeSessionPointers: () => [] },
        ptyService: { create },
        logger: { warn: vi.fn(), info: vi.fn() },
        inspectLiveSessions: () => ({ availability: { available: true, method: "lsof" }, byKey: new Map() }),
      });

      await expect(service.importExternalSession({
        provider: "qwen", sessionId: id, laneId: "lane-1", target: "cli", mode: "fork",
      })).rejects.toThrow(/can only do that in Lane two/);
      expect(create).not.toHaveBeenCalled();
    });

    it("starts a Droid or Pi session that an agent opens with no more access than the agent has", async () => {
      const id = "88888888-8888-4888-8888-888888888888";
      const prompt = { type: "message", timestamp: "2026-07-01T10:00:00.000Z", message: { role: "user", content: [{ type: "text", text: "Fix the queue" }] } };
      writeJsonl(path.join(homeDir, ".factory", "sessions", droidProjectSlugForCwd(laneCwd), `${id}.jsonl`), [
        { type: "session_start", id, title: "Queue", cwd: laneCwd }, prompt,
      ]);
      writeJsonl(path.join(homeDir, ".pi", "agent", "sessions", "lane", `${id}.jsonl`), [
        { type: "session", id, timestamp: "2026-07-01T09:00:00.000Z", cwd: laneCwd }, prompt,
      ]);
      const create = vi.fn(async (_args: PtyCreateArgs) => ({ sessionId: "terminal-1", ptyId: "pty-1" }));
      const service = createExternalSessionsService({
        projectRoot: path.join(root, "repo"),
        homeDir,
        env: { PI_CODING_AGENT_DIR: path.join(homeDir, ".pi", "agent") },
        laneService: {
          getLaneWorktreePath: () => laneCwd,
          list: () => [{ id: "lane-1", name: "Lane one", branchRef: "refs/heads/one", color: null, laneType: "worktree", worktreePath: laneCwd }],
        },
        sessionService: { list: () => [], listClaudeSessionPointers: () => [] },
        ptyService: { create: create as never },
        droidForkSupported: true,
        logger: { warn: vi.fn(), info: vi.fn() },
        inspectLiveSessions: () => ({ availability: { available: true, method: "lsof" }, byKey: new Map() }),
      });
      const open = async (provider: "droid" | "pi", mode: "resume" | "fork", permissionCeiling: PermissionLevel | null) => {
        create.mockClear();
        await service.importExternalSession({
          provider, sessionId: id, laneId: "lane-1", target: "cli", mode, permissionCeiling,
          ...(permissionCeiling ? { permissionMode: "full-auto" } : {}),
        });
        return create.mock.calls[0]![0];
      };

      for (const [mode, flag] of [["resume", "--resume"], ["fork", "--fork"]] as const) {
        // Droid opens a saved session in its saved mode; only this key holds it lower.
        const capped = await open("droid", mode, "ask");
        expect(capped.droidSettings).toMatchObject({ maxAutonomyLevel: "low" });
        expect(capped.startupCommand).toContain(`${flag} ${id}`);
        expect(capped.args?.join(" ")).toContain("maxAutonomyLevel");
        // Droid saves the lower level only after it opens the session, so a later start holds it too.
        const later = (permissionMode?: "default" | "edit" | "full-auto") =>
          buildTrackedCliResumeLaunchCommand(capped.resumeMetadata!, permissionMode ? { permissionMode } : {}).droidSettings;
        expect(later()).toMatchObject({ maxAutonomyLevel: "low" });
        expect(later(capped.resumeMetadata!.launch.permissionMode as "default")).toMatchObject({ maxAutonomyLevel: "low" });
        expect(later("full-auto")).not.toHaveProperty("maxAutonomyLevel");
        expect((await open("droid", mode, null)).startupCommand).toBe(`droid ${flag} ${id}`);
        await expect(open("droid", mode, "plan")).rejects.toThrow(/plan-only access/);
      }
      expect((await open("pi", "fork", "plan")).startupCommand).toMatch(new RegExp(`--tools .*--fork ${id}`));
      // A person's own session keeps the tools of their Pi settings.
      expect((await open("pi", "fork", null)).startupCommand).not.toContain("--tools");
      expect((await open("pi", "resume", null)).startupCommand).not.toContain("--tools");
    });
  });
});

describe("account-aware import", () => {
  const lane = (laneCwd: string) => ({
    id: "lane-1",
    name: "Cloud 6",
    branchRef: "refs/heads/ade/cloud-6",
    color: null,
    laneType: "worktree" as const,
    worktreePath: laneCwd,
  });

  function makeAccountService(
    create: (args: PtyCreateArgs) => Promise<{ sessionId: string; ptyId: string; pid: number }>,
    laneCwd: string,
  ) {
    const homeDir = path.join(root, "home");
    const adeHome = path.join(root, "ade-home");
    const acctA = path.join(adeHome, "provider-homes", "claude", "acct-a");
    const acctB = path.join(adeHome, "provider-homes", "claude", "acct-b");
    fs.mkdirSync(adeHome, { recursive: true });
    fs.writeFileSync(path.join(adeHome, "provider-instances.json"), JSON.stringify({
      version: 1,
      instances: [
        { id: "claude", provider: "claude", label: "Default", configHome: path.join(homeDir, ".claude"), createdAt: "1970-01-01T00:00:00.000Z" },
        { id: "acct-a", provider: "claude", label: "a@example.com", configHome: acctA, createdAt: "2026-01-01T00:00:00.000Z" },
        { id: "acct-b", provider: "claude", label: "b@example.com", configHome: acctB, createdAt: "2026-01-01T00:00:00.000Z" },
      ],
      defaults: {},
      settings: {},
    }), "utf8");
    resetSharedProviderInstanceStoresForTests();
    const service = createExternalSessionsService({
      droidForkSupported: true,
      projectRoot: path.join(root, "repo"),
      homeDir,
      env: { HOME: homeDir, ADE_HOME: adeHome },
      laneService: { list: () => [lane(laneCwd)], getLaneWorktreePath: () => laneCwd },
      sessionService: { list: () => [], listClaudeSessionPointers: () => [] },
      ptyService: { create },
      logger: makeLogger(),
    });
    return { service, acctA, acctB };
  }

  function writeClaudeSession(configHome: string, cwd: string, id: string): void {
    writeJsonl(path.join(configHome, "projects", claudeProjectSlugForCwd(cwd), `${id}.jsonl`), [
      { type: "user", entrypoint: "cli", sessionId: id, cwd, timestamp: "2026-11-13T05:00:00.000Z", message: { role: "user", content: "hello" } },
      { type: "assistant", entrypoint: "cli", sessionId: id, cwd, timestamp: "2026-11-13T05:01:00.000Z", message: { role: "assistant", model: "claude-fable-5-2", content: [{ type: "text", text: "hi" }] } },
    ]);
  }

  it("leaves the chosen account untouched when the import is refused", async () => {
    const laneCwd = path.join(root, "repo", ".ade", "worktrees", "lane-1");
    const otherCwd = path.join(root, "repo", ".ade", "worktrees", "lane-2");
    fs.mkdirSync(laneCwd, { recursive: true });
    fs.mkdirSync(otherCwd, { recursive: true });
    const create = vi.fn(async (_args: PtyCreateArgs) => ({ sessionId: "terminal-2", ptyId: "pty-2", pid: 2 }));
    const { service, acctA, acctB } = makeAccountService(create, laneCwd);
    const id = "ffffffff-6666-4666-8666-666666666666";
    writeClaudeSession(acctA, otherCwd, id);

    await expect(service.importExternalSession({
      provider: "claude",
      sessionId: id,
      laneId: "lane-1",
      target: "cli",
      mode: "resume",
      accountId: "acct-b",
      enforceLaneScopeCwd: laneCwd,
    })).rejects.toThrow(/not permitted/);

    expect(fs.existsSync(path.join(acctB, "projects"))).toBe(false);
    expect(create).not.toHaveBeenCalled();
  });
});

describe("recovery of sessions whose chat is gone", () => {
  it("brings a Claude session and its subagent back once each, linked, into a rebuilt lane", async () => {
    const homeDir = path.join(root, "home");
    const projectRoot = path.join(root, "repo");
    const newLaneCwd = path.join(projectRoot, ".ade", "worktrees", "work-new");
    // The lane both ran in was removed: its folder is not on disk.
    const oldLaneCwd = path.join(projectRoot, ".ade", "worktrees", "work-old");
    fs.mkdirSync(newLaneCwd, { recursive: true });
    const parentId = "aaaaaaaa-1111-4111-8111-111111111111";
    const childId = `${parentId}:a1b2c3d4e5f60718`;
    const slugDir = path.join(homeDir, ".claude", "projects", claudeProjectSlugForCwd(oldLaneCwd));
    const turn = (sessionId: string, text: string) => [
      { type: "user", uuid: `${text}-u`, entrypoint: "sdk-ts", sessionId, cwd: oldLaneCwd, timestamp: "2026-12-01T10:00:00.000Z", message: { role: "user", content: text } },
      { type: "assistant", uuid: `${text}-a`, entrypoint: "sdk-ts", sessionId, cwd: oldLaneCwd, timestamp: "2026-12-01T10:01:00.000Z", message: { role: "assistant", content: [{ type: "text", text: "done" }] } },
    ];
    writeJsonl(path.join(slugDir, `${parentId}.jsonl`), turn(parentId, "lead the work"));
    const subagents = path.join(slugDir, parentId, "subagents");
    writeJsonl(path.join(subagents, "agent-a1b2c3d4e5f60718.jsonl"), turn(parentId, "check the parser"));
    // In the parent's folder, but its own records name another session.
    writeJsonl(path.join(subagents, "agent-a9999999999999999.jsonl"), turn("bbbbbbbb-2222-4222-8222-222222222222", "not a child"));

    const chats: Array<{ id: string; laneId: string; toolType: "claude-chat"; archivedAt: string | null; resumeMetadata: null }> = [];
    const recoverExternalChatSession = vi.fn(async (_args: { externalSessionId: string }, _source: ExternalChatRecoverySource) => {
      const chatSessionId = `chat-${chats.length + 1}`;
      // Archived: such a chat must still count as the session's holder.
      chats.push({ id: chatSessionId, laneId: "lane-new", toolType: "claude-chat", archivedAt: "2026-12-02T10:00:00.000Z", resumeMetadata: null });
      return {
        chatSessionId,
        chatSummary: { ...makeImportedChatSummary(chatSessionId), laneId: "lane-new" },
        providerTargetId: `copy-of-${chatSessionId}`,
        historyPartial: null,
      };
    });
    const service = createExternalSessionsService({
      projectRoot,
      homeDir,
      env: { HOME: homeDir, ADE_HOME: path.join(root, "ade-home") },
      laneService: {
        list: () => [
          { id: "lane-main", name: "Primary", branchRef: "refs/heads/main", color: null, laneType: "primary", worktreePath: projectRoot },
          { id: "lane-new", name: "Work", branchRef: "refs/heads/work", color: null, laneType: "worktree", worktreePath: newLaneCwd },
        ],
        getLaneWorktreePath: () => newLaneCwd,
      },
      sessionService: { list: () => chats as never, listClaudeSessionPointers: () => [] },
      ptyService: { create: vi.fn() },
      logger: makeLogger(),
      chatImporter: {
        importExternalChatSession: vi.fn(),
        recoverExternalChatSession,
        getSessionSummary: async (id: string) => ({ ...makeImportedChatSummary(id), laneId: "lane-new" }),
      },
    });
    const recover = (sessionId: string) => service.importExternalSession({
      recover: true, provider: "claude", sessionId, laneId: "lane-new", target: "chat", mode: "fork",
    });

    await expect(service.list({ providers: ["claude"] })).resolves.toEqual([]);
    const [parent] = await service.list({ recover: true, providers: ["claude"] });
    expect(parent).toMatchObject({ id: parentId, home: { kind: "removed-lane" }, recovery: { resume: false, fork: "session" } });
    const children = await service.list({ recover: true, providers: ["claude"], parentSessionId: parentId });
    expect(children.map((child) => child.id)).toEqual([childId]);

    // No chat holds the parent yet, so there is nothing to link the child to.
    await expect(recover(childId)).rejects.toThrow(/Recover the parent first/);
    expect(recoverExternalChatSession).not.toHaveBeenCalled();

    // Two calls at once: one chat, and a caller bound to another lane gets its own refusal, not the first one's chat.
    const [first, second, otherLane] = await Promise.allSettled([
      recover(parentId),
      recover(parentId),
      service.importExternalSession({
        recover: true, provider: "claude", sessionId: parentId, laneId: "lane-new", target: "chat", mode: "fork", enforceLaneScopeCwd: newLaneCwd,
      }),
    ]);
    expect(first).toMatchObject({ value: { chatSessionId: "chat-1", recovery: { created: true, restored: "session" } } });
    expect(second).toMatchObject({ value: { chatSessionId: "chat-1", recovery: { created: false } } });
    expect(otherLane).toMatchObject({ status: "rejected", reason: { message: expect.stringMatching(/not permitted/) } });

    await expect(recover(childId)).resolves.toMatchObject({
      chatSessionId: "chat-2",
      recovery: { created: true, restored: "history", parentSessionId: "chat-1" },
    });
    await expect(recover(childId)).resolves.toMatchObject({ chatSessionId: "chat-2", recovery: { created: false } });
    expect(recoverExternalChatSession).toHaveBeenCalledTimes(2);
    expect(recoverExternalChatSession.mock.calls[1]![1]).toMatchObject({
      parentChatSessionId: "chat-1",
      replay: true,
      record: { sourcePath: path.join(subagents, "agent-a1b2c3d4e5f60718.jsonl") },
    });
  });
});
