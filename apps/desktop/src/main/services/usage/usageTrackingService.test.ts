import { describe, expect, it, vi, beforeEach, afterEach } from "vitest";
import { EventEmitter } from "node:events";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import zlib from "node:zlib";
import { type AdeDb } from "../state/kvDb";
import { openFreshKvDb } from "../../../test/freshKvDb";
import { collectAdeDatabaseUsageStats, collectDatabaseActivityDays } from "./usageStatsStore";

const mockState = vi.hoisted(() => ({
  spawn: vi.fn(),
  spawnSync: vi.fn(),
  resolveCodexExecutable: vi.fn(),
  ptySpawn: vi.fn(),
  securityExitCode: 44,
  securitySecretExitCode: null as number | null,
  keychainUnlockState: "unlocked" as "unlocked" | "locked" | "unreadable",
  securityCalls: [] as string[][],
  osascriptCalls: 0,
  onSecuritySpawn: null as ((argv: string[], finish: () => void) => void) | null,
}));

vi.mock("node:child_process", async () => {
  const actual = await vi.importActual<typeof import("node:child_process")>("node:child_process");
  const { EventEmitter } = await import("node:events");
  return {
    ...actual,
    spawn: (...args: unknown[]) => {
      // Claude's keychain login read: exit 44 by default (no such item, so the
      // file login is used), or a test-configured code (e.g. 0 = metadata present,
      // 36 = unreadable). No pid, so the reaper signals no real process group.
      if (args[0] === "/usr/bin/security") {
        const argv = Array.isArray(args[1]) ? (args[1] as string[]) : [];
        mockState.securityCalls.push(argv);
        const isSecretRead = argv.includes("-w");
        const code = isSecretRead && mockState.securitySecretExitCode !== null
          ? mockState.securitySecretExitCode
          : mockState.securityExitCode;
        const stream = () => Object.assign(new EventEmitter(), { destroy: () => undefined, resume: () => undefined });
        const child = Object.assign(new EventEmitter(), { stdout: stream(), stderr: stream(), pid: undefined, kill: () => true });
        const finish = () => {
          child.emit("exit", code);
          child.emit("close", code);
        };
        if (mockState.onSecuritySpawn) {
          mockState.onSecuritySpawn(argv, finish);
        } else {
          queueMicrotask(finish);
        }
        return child;
      }
      if (args[0] === "/usr/bin/osascript") {
        mockState.osascriptCalls += 1;
        const verdict = mockState.keychainUnlockState;
        const stdout = Object.assign(new EventEmitter(), { destroy: () => undefined, resume: () => undefined });
        const stderr = Object.assign(new EventEmitter(), { destroy: () => undefined, resume: () => undefined });
        const child = Object.assign(new EventEmitter(), { stdout, stderr, pid: undefined, kill: () => true });
        queueMicrotask(() => {
          stdout.emit("data", Buffer.from(`${verdict}\n`));
          child.emit("exit", 0);
          child.emit("close", 0);
        });
        return child;
      }
      return mockState.spawn(...args);
    },
    spawnSync: (...args: unknown[]) => mockState.spawnSync(...args),
  };
});

// The Claude CLI `/usage` probe runs in a pty: the process boundary.
vi.mock("node-pty", () => {
  const spawn = (...args: unknown[]) => mockState.ptySpawn(...args);
  return { spawn, default: { spawn } };
});

vi.mock("../ai/codexExecutable", () => ({
  resolveCodexExecutable: (...args: unknown[]) => mockState.resolveCodexExecutable(...args),
}));

import { adeProviderUsageHomes } from "./providerUsageHomes";
import { claudePollAllowsKeychain, createUsageTrackingService, isAccountRollupFetchResult, recheckSignedOutLogins, reportProviderAccountAuthFailure, reportProviderAccountAuthRestored, _testing } from "./usageTrackingService";
import { getMachineProviderInstanceStore } from "../../../../../ade-cli/src/services/providerInstances/providerInstanceStore";
import type { AdeUsageRollup, UsageSnapshot } from "../../../shared/types/usage";
import type { ProviderInstance } from "../../../shared/types/providerInstances";
import type { ProductAnalyticsCapture } from "../../../shared/types/productAnalytics";
import type { AntigravityQuotaReader } from "./antigravityLiveQuota";
import type { UsageProviderPollContext } from "./usageProviderStrategies";
import { _testing as _pricingTesting } from "./usagePricing";
// A trimmed extract of https://models.dev/api.json (id + cost only).
import MODELS_DEV_FIXTURE from "./__fixtures__/models-dev-pricing.json";
import { encodeActiveDayBits } from "../lanes/laneUsageTombstone";
import { createTurnUsageLedger, createTurnUsageLedgerStore } from "./turnUsageLedger";
import { runLedgerScanWithCompleteness, usageLedgerTranscriptRootExists, usageLedgerTranscriptRoots } from "./ledgers/localUsageLedgers";
import { usageLedgerScanners } from "./usageLedgerScanners";
import { clearProviderAccountCache } from "./providerAccountIdentity";
import { clearClaudeCredentialCache } from "../ai/providerCredentialSources";
import type { AdeTurnUsageRecord } from "../../../shared/types";

const {
  calculatePacing,
  isCodexTokenStale,
  isTokenExpiredOrExpiring,
  buildProviderWindows,
  fetchJsonWithRetry,
  pollCodexUsage,
  pollCodexViaCliRpc,
  scanClaudeLogs,
  scanCodexLogs,
  consumeCodexResetCredit,
} = _testing;

// ── Helpers ──────────────────────────────────────────────────────

function createLogger() {
  return {
    debug: vi.fn(),
    info: vi.fn(),
    warn: vi.fn(),
    error: vi.fn(),
  };
}

function makeTmpDir(): string {
  return fs.mkdtempSync(path.join(os.tmpdir(), "ade-usage-test-"));
}

/** A settled Claude ledger row with every field the ledger writes, unknowns null. */
function ledgerRow(overrides: Partial<AdeTurnUsageRecord> & Pick<AdeTurnUsageRecord, "key" | "sessionId" | "turnId" | "at">): AdeTurnUsageRecord {
  return {
    v: 1,
    startedAt: null,
    projectRoot: null,
    laneId: null,
    surface: null,
    parentSessionId: null,
    provider: "claude",
    status: "completed",
    requestedModel: null,
    servedModel: null,
    reasoningEffort: null,
    account: null,
    accountKey: "claude:local",
    inputTokens: null,
    outputTokens: null,
    cacheReadTokens: null,
    cacheWriteTokens: null,
    cacheWrite1hTokens: null,
    reasoningTokens: null,
    contextTokens: null,
    contextWindow: null,
    requestCount: null,
    subagentTokens: null,
    costUsd: null,
    costSource: null,
    apiEquivalentUsd: null,
    planUsage: null,
    factoryCreditsSessionTotal: null,
    usageConfidence: null,
    durationMs: null,
    compactions: 0,
    ...overrides,
  };
}

function setPlatform(value: NodeJS.Platform): void {
  Object.defineProperty(process, "platform", {
    value,
    configurable: true,
  });
}

function createFakeCodexChild({
  closeCode = 0,
  stdout = "",
  stderr = "",
  stdinError = null,
}: {
  closeCode?: number | null;
  stdout?: string;
  stderr?: string;
  stdinError?: Error | null;
}) {
  const child = new EventEmitter() as any;
  const stdoutEmitter = new EventEmitter();
  const stderrEmitter = new EventEmitter();
  const stdinEmitter = new EventEmitter() as any;
  const written: string[] = [];

  // A real app-server answers while stdin is still open; it does not wait for
  // EOF. Model that so a test fails if the code closes stdin before every reply
  // has been read.
  let responded = false;
  const respond = () => {
    if (responded) return;
    responded = true;
    queueMicrotask(() => {
      if (stdinError) {
        stdinEmitter.emit("error", stdinError);
        return;
      }
      if (stdout) stdoutEmitter.emit("data", Buffer.from(stdout));
      if (stderr) stderrEmitter.emit("data", Buffer.from(stderr));
      child.emit("close", closeCode);
    });
  };

  stdinEmitter.write = vi.fn((chunk: string) => {
    written.push(chunk);
    respond();
    return true;
  });
  stdinEmitter.end = vi.fn(() => {
    respond();
  });

  child.stdout = stdoutEmitter;
  child.stderr = stderrEmitter;
  child.stdin = stdinEmitter;
  child.kill = vi.fn();

  return { child, written, stdinEmitter, stdoutEmitter, stderrEmitter };
}

beforeEach(() => {
  mockState.spawn.mockReset();
  mockState.ptySpawn.mockReset();
  mockState.spawnSync.mockReset();
  mockState.spawnSync.mockReturnValue({ status: 0, stdout: Buffer.alloc(0), stderr: Buffer.alloc(0) });
  mockState.resolveCodexExecutable.mockReset();
  // The mocked spawn is the boundary; on Windows the app-server would start
  // on the off-thread spawner instead and skip it.
  vi.stubEnv("ADE_DISABLE_OFF_THREAD_SPAWN", "1");
  // Same for the Claude `/usage` probe's PTY: the mocked node-pty is the
  // boundary, not the supervised PTY host it runs in for real.
  vi.stubEnv("ADE_DISABLE_SUPERVISED_PTY_HOST", "1");
  // Per-account rate-limit memory outlives a poll by design; a test that
  // exercises a 429 must not hand its cooldown to the next one.
  _testing.resetAccountRateLimitsForTest();
  // Cost figures price from a real models.dev extract, as they do in the app.
  _pricingTesting.installModelsDevPricingForTest(MODELS_DEV_FIXTURE);
});

afterEach(() => {
  vi.unstubAllEnvs();
});

describe("claudePollAllowsKeychain", () => {
  it.each([
    { reason: "automatic", home: undefined, readBefore: false, allowed: false },
    { reason: "user", home: undefined, readBefore: false, allowed: true },
    // Once a poll read the default login there, background polls may again:
    // the cached token expires after about eight hours.
    { reason: "automatic", home: undefined, readBefore: true, allowed: true },
    { reason: "automatic", home: "/tmp/claude-1028", readBefore: false, allowed: true },
    { reason: "automatic", home: "  ", readBefore: false, allowed: false },
  ] as const)("$reason poll, home $home, read before $readBefore: Keychain $allowed", ({ reason, home, readBefore, allowed }) => {
    expect(claudePollAllowsKeychain(reason, home, readBefore)).toBe(allowed);
  });
});

describe("claudeCliFallbackFitsStatus", () => {
  it("refuses the CLI fallback for the statuses the account itself caused", () => {
    // A throttle or a permission refusal is answered the same way for the same
    // token by `claude /usage`, so the pty fallback would only add a second
    // request to an account that just asked us to back off.
    expect(_testing.claudeCliFallbackFitsStatus(429)).toBe(false);
    expect(_testing.claudeCliFallbackFitsStatus(403)).toBe(false);
    // Everything else is what the bounded fallback exists for: auth repair,
    // server faults, transport, and an unrecognized body.
    expect(_testing.claudeCliFallbackFitsStatus(401)).toBe(true);
    expect(_testing.claudeCliFallbackFitsStatus(500)).toBe(true);
    expect(_testing.claudeCliFallbackFitsStatus(0)).toBe(true);
  });
});

describe("per-account rate-limit ladder", () => {
  it("doubles the wait on each failure, honours Retry-After, and resets on success", () => {
    // The ladder is what stops an account throttled twice from being re-asked
    // at the base cadence forever: an elapsed wait is not itself a reset, only
    // a successful read clears the record.
    const rateLimited = {
      windows: [] as never[],
      errors: ["claude: API returned 429"],
      errorKind: "rate_limited" as const,
    };
    _testing.noteAccountPollOutcome("claude:ladder", rateLimited, 0);
    expect(_testing.accountRateLimitNextAttemptAtMs("claude:ladder", 1)).toBe(120_000);
    // The gate runs first on every poll, and it runs while the wait has just
    // elapsed. Reading an elapsed wait as free must not reset the ladder step
    // before the next failure lands — that would pin every wait at the base.
    expect(_testing.accountRateLimitNextAttemptAtMs("claude:ladder", 120_001)).toBe(0);
    _testing.noteAccountPollOutcome("claude:ladder", rateLimited, 120_001);
    expect(_testing.accountRateLimitNextAttemptAtMs("claude:ladder", 120_002)).toBe(360_001);
    expect(_testing.accountRateLimitNextAttemptAtMs("claude:ladder", 360_002)).toBe(0);
    _testing.noteAccountPollOutcome("claude:ladder", rateLimited, 360_002);
    expect(_testing.accountRateLimitNextAttemptAtMs("claude:ladder", 360_003)).toBe(840_002);
    // A provider Retry-After longer than the ladder's ceiling wins.
    _testing.noteAccountPollOutcome("claude:ladder", { ...rateLimited, retryAfterMs: 1_200_000 }, 0);
    expect(_testing.accountRateLimitNextAttemptAtMs("claude:ladder", 1)).toBe(1_200_000);
    // A read that produced windows clears the account's record and ladder step.
    _testing.noteAccountPollOutcome("claude:ladder", {
      windows: [{ provider: "claude", windowType: "five_hour", percentUsed: 10, resetsAt: "t", resetsInMs: 1 }] as never[],
      errors: [],
    }, 0);
    expect(_testing.accountRateLimitNextAttemptAtMs("claude:ladder", 1)).toBe(0);
  });
});

// ── isCodexTokenStale ────────────────────────────────────────────

describe("isCodexTokenStale", () => {
  it("returns false when no lastRefresh", () => {
    expect(isCodexTokenStale({ accessToken: "tok" })).toBe(false);
  });

  it("returns false when token is fresh", () => {
    expect(
      isCodexTokenStale({ accessToken: "tok", lastRefresh: Date.now() - 1000 })
    ).toBe(false);
  });

  it("returns true when token is older than 8 days", () => {
    const nineDaysAgo = Date.now() - 9 * 24 * 60 * 60 * 1000;
    expect(
      isCodexTokenStale({ accessToken: "tok", lastRefresh: nineDaysAgo })
    ).toBe(true);
  });
});

// ── isTokenExpiredOrExpiring ──────────────────────────────────────

describe("isTokenExpiredOrExpiring", () => {
  it("returns false when no expiresAt", () => {
    expect(isTokenExpiredOrExpiring({ accessToken: "tok" })).toBe(false);
  });

  it("returns false when token is fresh", () => {
    expect(isTokenExpiredOrExpiring({ accessToken: "tok", expiresAt: Date.now() + 3_600_000 })).toBe(false);
  });

  it("returns true when token is expired", () => {
    expect(isTokenExpiredOrExpiring({ accessToken: "tok", expiresAt: Date.now() - 1000 })).toBe(true);
  });

  it("returns true when token expires within 5 minutes", () => {
    expect(isTokenExpiredOrExpiring({ accessToken: "tok", expiresAt: Date.now() + 2 * 60_000 })).toBe(true);
  });
});

describe("pollCodexViaCliRpc", () => {
  const originalPlatform = process.platform;
  const originalComSpec = process.env.ComSpec;

  beforeEach(() => {
    setPlatform("win32");
    process.env.ComSpec = "cmd.exe";
  });

  afterEach(() => {
    setPlatform(originalPlatform);
    if (originalComSpec === undefined) {
      delete process.env.ComSpec;
    } else {
      process.env.ComSpec = originalComSpec;
    }
  });

  it("spawns ADE's pinned Windows Codex binary directly and writes the combined JSONL payload once", async () => {
    const fake = createFakeCodexChild({
      stdout: `${JSON.stringify({
        jsonrpc: "2.0",
        id: 1,
        result: {
          rateLimits: {
            spendControlReached: false,
            primary: { usedPercent: 17, resetsAt: 1773446952 },
            secondary: { usedPercent: 64, resetsAt: 1773853354 },
          },
        },
      })}\n`,
    });

    mockState.resolveCodexExecutable.mockReturnValue({
      path: "C:\\ade-test\\tools\\codex.exe",
      source: "tools-cache",
    });
    mockState.spawn.mockReturnValue(fake.child);

    const logger = createLogger();
    const result = await pollCodexViaCliRpc(logger as any);

    expect(mockState.spawn).toHaveBeenCalledTimes(1);
    expect(mockState.spawn).toHaveBeenCalledWith(
      "C:\\ade-test\\tools\\codex.exe",
      ["-c", "check_for_update_on_startup=false", "-c", "features.plugin_discovery_prefetch=false", "-s", "read-only", "-a", "never", "app-server"],
      expect.objectContaining({ windowsVerbatimArguments: false }),
    );
    expect(fake.stdinEmitter.write).toHaveBeenCalledTimes(1);
    expect(fake.written[0]).toMatch(/\n$/);
    expect(fake.written[0]).not.toMatch(/\n\n$/);
    expect(result.errors).toEqual([]);
    expect(result.windows).toHaveLength(2);
    expect(result.spendControlReached).toBe(false);
    expect(result.windows.find((window) => window.windowType === "five_hour")?.percentUsed).toBe(17);
  });

  it("spawns codex directly on POSIX without Windows shell options", async () => {
    setPlatform("linux");
    const fake = createFakeCodexChild({
      stdout: `${JSON.stringify({
        jsonrpc: "2.0",
        id: 1,
        result: {
          rateLimits: {
            primary: { usedPercent: 17, resetsAt: 1773446952 },
            secondary: { usedPercent: 64, resetsAt: 1773853354 },
          },
        },
      })}\n`,
    });

    mockState.resolveCodexExecutable.mockReturnValue({
      path: "/ade-test/tools/codex",
      source: "tools-cache",
    });
    mockState.spawn.mockReturnValue(fake.child);

    const logger = createLogger();
    const result = await pollCodexViaCliRpc(logger as any);

    expect(mockState.spawn).toHaveBeenCalledTimes(1);
    const [spawnFile, spawnArgs, spawnOptions] = mockState.spawn.mock.calls[0]!;
    expect(spawnFile).toBe("/ade-test/tools/codex");
    expect(spawnArgs).toEqual(["-c", "check_for_update_on_startup=false", "-c", "features.plugin_discovery_prefetch=false", "-s", "read-only", "-a", "never", "app-server"]);
    expect(spawnOptions).toEqual(expect.objectContaining({ windowsVerbatimArguments: false }));
    expect(fake.stdinEmitter.write).toHaveBeenCalledTimes(1);
    expect(fake.written[0]).toMatch(/\n$/);
    expect(fake.written[0]).not.toMatch(/\n\n$/);
    expect(result.errors).toEqual([]);
    expect(result.windows).toHaveLength(2);
    expect(result.windows.find((window) => window.windowType === "five_hour")?.percentUsed).toBe(17);
  });

  it("keeps app-server stdin open until a delayed rate-limit reply arrives", async () => {
    const child = new EventEmitter() as any;
    const stdoutEmitter = new EventEmitter();
    const stderrEmitter = new EventEmitter();
    const stdinEmitter = new EventEmitter() as any;
    let replyDelivered = false;
    let stdinEndedBeforeReply = false;
    let replyTimer: ReturnType<typeof setTimeout> | null = null;

    stdinEmitter.write = vi.fn(() => true);
    stdinEmitter.end = vi.fn(() => {
      if (!replyDelivered) {
        // A real app-server aborts the in-flight request and exits on EOF.
        stdinEndedBeforeReply = true;
        if (replyTimer) clearTimeout(replyTimer);
        child.emit("close", 0);
      }
    });
    child.stdout = stdoutEmitter;
    child.stderr = stderrEmitter;
    child.stdin = stdinEmitter;
    child.kill = vi.fn();

    mockState.resolveCodexExecutable.mockReturnValue({ path: "/ade-test/tools/codex", source: "path" });
    mockState.spawn.mockReturnValue(child);

    const logger = createLogger();
    const pending = pollCodexViaCliRpc(logger as any);

    // `initialize` (id 0) answers at once; the rate-limit read (id 1) is a
    // network round-trip that lands a tick later.
    stdoutEmitter.emit(
      "data",
      Buffer.from(`${JSON.stringify({ jsonrpc: "2.0", id: 0, result: {} })}\n`),
    );
    replyTimer = setTimeout(() => {
      replyDelivered = true;
      stdoutEmitter.emit(
        "data",
        Buffer.from(`${JSON.stringify({
          jsonrpc: "2.0",
          id: 1,
          result: {
            rateLimits: {
              primary: { usedPercent: 17, resetsAt: 1773446952 },
              secondary: { usedPercent: 64, resetsAt: 1773853354 },
            },
          },
        })}\n`),
      );
      child.emit("close", 0);
    }, 20);

    const result = await pending;

    expect(stdinEndedBeforeReply).toBe(false);
    expect(result.errors).toEqual([]);
    expect(result.windows).toHaveLength(2);
    expect(result.windows.find((window) => window.windowType === "five_hour")?.percentUsed).toBe(17);
  });

  it("routes stdin EPIPE errors through cleanup and reports a CLI RPC failure", async () => {
    const stdinError = new Error("EPIPE");
    const fake = createFakeCodexChild({ stdinError });

    mockState.resolveCodexExecutable.mockReturnValue({
      path: "codex.exe",
      source: "tools-cache",
    });
    mockState.spawn.mockReturnValue(fake.child);

    const logger = createLogger();
    const result = await pollCodexViaCliRpc(logger as any);

    expect(result.windows).toEqual([]);
    expect(result.errors[0]).toContain("codex: CLI RPC error:");
    expect(logger.warn).toHaveBeenCalledWith(
      "usage.poll.codex_cli_rpc_stdin_failed",
      expect.objectContaining({ error: "EPIPE" }),
    );
  });

  it("logs non-zero exits after parsing close output", async () => {
    const fake = createFakeCodexChild({
      closeCode: 1,
      stderr: "codex said no\n",
    });

    mockState.resolveCodexExecutable.mockReturnValue({
      path: "codex.exe",
      source: "tools-cache",
    });
    mockState.spawn.mockReturnValue(fake.child);

    const logger = createLogger();
    const result = await pollCodexViaCliRpc(logger as any);

    expect(result.errors).toContain("codex: CLI RPC exited with non-zero code");
    expect(logger.warn).toHaveBeenCalledWith(
      "usage.poll.codex_cli_rpc_non_zero_exit",
      expect.objectContaining({ exitCode: 1, stderr: "codex said no\n" }),
    );
  });

  it("preserves Codex HTTP auth failures when CLI fallback cannot return windows", async () => {
    const tmpDir = makeTmpDir();
    const originalCodexHome = process.env.CODEX_HOME;
    fs.writeFileSync(path.join(tmpDir, "auth.json"), JSON.stringify({
      tokens: { access_token: "expired-token" },
    }));
    process.env.CODEX_HOME = tmpDir;
    vi.stubGlobal("fetch", vi.fn().mockResolvedValue({
      ok: false,
      status: 401,
      json: async () => ({}),
    }));
    const fake = createFakeCodexChild({
      closeCode: 1,
      stderr: "rpc unavailable\n",
    });
    mockState.resolveCodexExecutable.mockReturnValue({
      path: "codex.exe",
      source: "tools-cache",
    });
    mockState.spawn.mockReturnValue(fake.child);

    try {
      const logger = createLogger();
      const result = await pollCodexUsage(logger as any);

      expect(result.windows).toEqual([]);
      expect(result.errors).toContain("codex: API returned 401");
      expect(result.errors).toContain("codex: CLI RPC exited with non-zero code");
    } finally {
      if (originalCodexHome === undefined) {
        delete process.env.CODEX_HOME;
      } else {
        process.env.CODEX_HOME = originalCodexHome;
      }
      vi.unstubAllGlobals();
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  it.each([403, 409, 429] as const)("does not spawn the CLI fallback for Codex HTTP %s", async (status) => {
    const tmpDir = makeTmpDir();
    const originalCodexHome = process.env.CODEX_HOME;
    fs.writeFileSync(path.join(tmpDir, "auth.json"), JSON.stringify({
      tokens: { access_token: "rate-limited-token" },
    }));
    process.env.CODEX_HOME = tmpDir;
    vi.stubGlobal("fetch", vi.fn().mockResolvedValue({
      ok: false,
      status,
      json: async () => ({}),
    }));

    try {
      const logger = createLogger();
      const result = await pollCodexUsage(logger as any);

      expect(result.windows).toEqual([]);
      expect(result.errors).toEqual([`codex: API returned ${status}`]);
      expect(result.errorKind).toBe(status === 403 ? "forbidden" : status === 409 ? "conflict" : "rate_limited");
      expect(mockState.spawn).not.toHaveBeenCalled();
    } finally {
      if (originalCodexHome === undefined) {
        delete process.env.CODEX_HOME;
      } else {
        process.env.CODEX_HOME = originalCodexHome;
      }
      vi.unstubAllGlobals();
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  it("falls back to Codex RPC after retryable HTTP server errors", async () => {
    const tmpDir = makeTmpDir();
    const originalCodexHome = process.env.CODEX_HOME;
    fs.writeFileSync(path.join(tmpDir, "auth.json"), JSON.stringify({
      tokens: { access_token: "ok-token" },
    }));
    process.env.CODEX_HOME = tmpDir;
    const fetchMock = vi.fn().mockResolvedValue({
      ok: false,
      status: 503,
      json: async () => ({}),
    });
    vi.stubGlobal("fetch", fetchMock);
    const fake = createFakeCodexChild({
      stdout: `${JSON.stringify({
        jsonrpc: "2.0",
        id: 1,
        result: {
          rateLimits: {
            primary: { usedPercent: 17, resetsAt: 1773446952 },
            secondary: { usedPercent: 64, resetsAt: 1773853354 },
          },
        },
      })}\n`,
    });
    mockState.resolveCodexExecutable.mockReturnValue({ path: "/ade-test/tools/codex", source: "path" });
    mockState.spawn.mockReturnValue(fake.child);

    try {
      const result = await pollCodexUsage(createLogger() as any);

      expect(fetchMock).toHaveBeenCalledTimes(2);
      expect(result.windows).toHaveLength(2);
      expect(result.source).toBe("cli");
      expect(result.errors).toEqual([]);
      expect(mockState.spawn).toHaveBeenCalledTimes(1);
    } finally {
      if (originalCodexHome === undefined) {
        delete process.env.CODEX_HOME;
      } else {
        process.env.CODEX_HOME = originalCodexHome;
      }
      vi.unstubAllGlobals();
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  it("falls back to the Codex RPC when a successful HTTP response drifts", async () => {
    const tmpDir = makeTmpDir();
    const originalCodexHome = process.env.CODEX_HOME;
    fs.writeFileSync(path.join(tmpDir, "auth.json"), JSON.stringify({
      tokens: { access_token: "ok-token" },
    }));
    process.env.CODEX_HOME = tmpDir;
    vi.stubGlobal("fetch", vi.fn().mockResolvedValue({
      ok: true,
      status: 200,
      json: async () => ({ renamed_rate_limit: {} }),
    }));
    const fake = createFakeCodexChild({
      stdout: `${JSON.stringify({
        jsonrpc: "2.0",
        id: 1,
        result: {
          rateLimits: {
            primary: { usedPercent: 17, resetsAt: 1773446952 },
            secondary: { usedPercent: 64, resetsAt: 1773853354 },
          },
        },
      })}\n`,
    });
    mockState.resolveCodexExecutable.mockReturnValue({ path: "/ade-test/tools/codex", source: "path" });
    mockState.spawn.mockReturnValue(fake.child);

    try {
      const result = await pollCodexUsage(createLogger() as any);

      expect(result.windows).toHaveLength(2);
      expect(result.source).toBe("cli");
      expect(mockState.spawn).toHaveBeenCalledTimes(1);
    } finally {
      if (originalCodexHome === undefined) {
        delete process.env.CODEX_HOME;
      } else {
        process.env.CODEX_HOME = originalCodexHome;
      }
      vi.unstubAllGlobals();
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  it("does not launch app-server when HTTP returns complete rate-limit windows", async () => {
    const tmpDir = makeTmpDir();
    const originalCodexHome = process.env.CODEX_HOME;
    fs.writeFileSync(path.join(tmpDir, "auth.json"), JSON.stringify({
      tokens: { access_token: "ok-token" },
    }));
    process.env.CODEX_HOME = tmpDir;
    vi.stubGlobal("fetch", vi.fn().mockResolvedValue({
      ok: true,
      status: 200,
      json: async () => ({
        rate_limit: {
          spend_control_reached: true,
          primary_window: { used_percent: 15, reset_at: 1773446952 },
          secondary_window: { used_percent: 63, reset_at: 1773853354 },
        },
      }),
    }));
    const today = new Date();
    today.setHours(0, 0, 0, 0);
    const fake = createFakeCodexChild({
      stdout: [
        JSON.stringify({
          jsonrpc: "2.0",
          id: 2,
          result: {
            dailyUsageBuckets: [
              { startDate: today.toISOString(), tokens: 123 },
            ],
          },
        }),
        JSON.stringify({
          jsonrpc: "2.0",
          id: 3,
          result: {
            messages: [
              {
                messageId: "msg-1",
                messageType: "headline",
                messageBody: "Native usage ready",
                createdAt: 1773446952,
              },
            ],
          },
        }),
      ].join("\n") + "\n",
    });
    mockState.resolveCodexExecutable.mockReturnValue({
      path: "codex.exe",
      source: "tools-cache",
    });
    mockState.spawn.mockReturnValue(fake.child);

    try {
      const logger = createLogger();
      const result = await pollCodexUsage(logger as any);

      expect(result.errors).toEqual([]);
      expect(result.windows).toHaveLength(2);
      expect(result.source).toBe("http");
      expect(result.spendControlReached).toBe(true);
      expect(result.dailyUsage7d).toBeUndefined();
      expect(result.providerMessages).toBeUndefined();
      expect(mockState.spawn).not.toHaveBeenCalled();
    } finally {
      if (originalCodexHome === undefined) {
        delete process.env.CODEX_HOME;
      } else {
        process.env.CODEX_HOME = originalCodexHome;
      }
      vi.unstubAllGlobals();
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });
});

// ── Claude CLI /usage probe ──────────────────────────────────────

describe("Claude CLI /usage probe", () => {
  type FakeClaudeTui = {
    writes: string[];
    print: (raw: string) => void;
    onWrite?: (data: string) => void;
  };
  let tempHome: string;
  let homedirSpy: ReturnType<typeof vi.spyOn>;
  let terminals: FakeClaudeTui[];

  beforeEach(() => {
    tempHome = makeTmpDir();
    // The probe's working folder lives in the ADE home under the user's home.
    homedirSpy = vi.spyOn(os, "homedir").mockReturnValue(tempHome);
    vi.stubEnv("CLAUDE_CODE_EXECUTABLE_PATH", "/fake/claude");
    terminals = [];
    mockState.ptySpawn.mockImplementation(() => {
      const data = new Set<(chunk: string) => void>();
      const tui: FakeClaudeTui = {
        writes: [],
        print: (raw) => {
          for (const listener of data) listener(raw);
        },
      };
      terminals.push(tui);
      return {
        pid: 4242,
        onData: (listener: (chunk: string) => void) => {
          data.add(listener);
          return { dispose: () => data.delete(listener) };
        },
        onExit: () => ({ dispose: () => {} }),
        write: (chunk: string) => {
          tui.writes.push(chunk);
          tui.onWrite?.(chunk);
        },
        kill: () => {},
      };
    });
    vi.useFakeTimers();
  });

  afterEach(() => {
    vi.useRealTimers();
    homedirSpy.mockRestore();
    fs.rmSync(tempHome, { recursive: true, force: true });
  });

  it("takes Yes on a trust menu that defaults to 'No, exit' and reads a cursor-placed panel", async () => {
    // Claude Code 2.1 as ConPTY draws it: words placed with cursor moves, no
    // spaces, the pointer on "No, exit". Enter there quits the CLI.
    const poll = _testing.pollClaudeViaCli(createLogger() as never, path.join(tempHome, "claude-home"));
    await vi.waitFor(() => expect(terminals).toHaveLength(1));
    const tui = terminals[0]!;
    tui.onWrite = (chunk) => {
      if (chunk === "\x1b[B") {
        tui.print("\x1b[15;2H  No,\x1b[1Cexit\x1b[16;2H❯\x1b[1CYes,\x1b[1CI\x1b[1Ctrust\x1b[1Cthis\x1b[1Cfolder");
        return;
      }
      if (chunk !== "/usage\r") return;
      // macOS/Linux style: a jump to each word's column.
      tui.print(
        "\x1b[2GCurrent\x1b[10Gsession\r\n\x1b[2G14%\x1b[6Gused\r\n\x1b[2GResets\x1b[9G3pm\r\n"
          + "\x1b[2GCurrent\x1b[10Gweek\x1b[15G(all\x1b[20Gmodels)\r\n\x1b[2G100%\x1b[7Gused\r\n",
      );
    };
    tui.print(
      "\x1b[7;2HQuick\x1b[1Csafety\x1b[1Ccheck:\x1b[15;2H❯\x1b[1CNo,\x1b[1Cexit\x1b[16;4HYes,\x1b[1CI\x1b[1Ctrust\x1b[1Cthis\x1b[1Cfolder",
    );
    // Down once the menu has gone quiet, never Enter on the default.
    await vi.advanceTimersByTimeAsync(300);
    expect(tui.writes).toEqual([]);
    await vi.advanceTimersByTimeAsync(200);
    expect(tui.writes).toEqual(["\x1b[B"]);
    // Enter only after the pointer reached "Yes" and 600 ms passed.
    await vi.advanceTimersByTimeAsync(400);
    expect(tui.writes).toEqual(["\x1b[B"]);
    await vi.advanceTimersByTimeAsync(300);
    expect(tui.writes).toEqual(["\x1b[B", "\r"]);

    await vi.advanceTimersByTimeAsync(5_000);
    const result = await poll;
    expect(tui.writes.filter((chunk) => chunk === "/usage\r")).toHaveLength(1);
    expect(result.errors).toEqual([]);
    expect(result.windows.map((window) => [window.windowType, window.percentUsed])).toEqual([
      ["five_hour", 14],
      ["weekly", 100],
    ]);
  });

  it("shares one hung CLI between callers and does not respawn it until the back-off passes", async () => {
    const logger = createLogger();
    const home = path.join(tempHome, "claude-home");
    const first = _testing.pollClaudeViaCli(logger as never, home);
    const second = _testing.pollClaudeViaCli(logger as never, home);
    await vi.waitFor(() => expect(terminals).toHaveLength(1));
    terminals[0]!.print("\x1b[2G❯\x1b[4G");

    await vi.advanceTimersByTimeAsync(16_000);
    const [a, b] = await Promise.all([first, second]);
    expect(mockState.ptySpawn).toHaveBeenCalledTimes(1);
    expect(a.errorKind).toBe("timeout");
    expect(b.errors).toEqual(a.errors);

    // Within the back-off: answered at once, no new CLI.
    const skipped = await _testing.pollClaudeViaCli(logger as never, home);
    expect(mockState.ptySpawn).toHaveBeenCalledTimes(1);
    expect(skipped.windows).toEqual([]);
    expect(skipped.errors[0]).toContain("skipped");

    await vi.advanceTimersByTimeAsync(60_000);
    const retried = _testing.pollClaudeViaCli(logger as never, home);
    await vi.waitFor(() => expect(mockState.ptySpawn).toHaveBeenCalledTimes(2));
    await vi.advanceTimersByTimeAsync(16_000);
    expect((await retried).errorKind).toBe("timeout");
  });
});

// ── Service Integration ──────────────────────────────────────────

describe("createUsageTrackingService", () => {
  const createFastDependencies = () => ({
    pollClaudeUsage: vi.fn(async () => ({ windows: [] as never[], extraUsage: null, errors: [] as never[] })),
    pollCodexUsage: vi.fn(async () => ({ windows: [] as never[], errors: [] as never[] })),
    scanClaudeLogs: vi.fn(async () => [] as never[]),
    scanCodexLogs: vi.fn(async () => [] as never[]),
    scanCursorLogs: vi.fn(async () => [] as never[]),
    scanCursorAgentLogs: vi.fn(async () => [] as never[]),
    scanOpenClawLogs: vi.fn(async () => [] as never[]),
    scanOpenCodeLogs: vi.fn(async () => [] as never[]),
    scanDroidLogs: vi.fn(async () => [] as never[]),
    scanCopilotLogs: vi.fn(async () => [] as never[]),
    scanGeminiLogs: vi.fn(async () => [] as never[]),
  });

  it("answers a peer's quota pull at once, naming the Antigravity read it started, without a Claude/Codex demand lease", async () => {
    let release: () => void = () => {};
    const contexts: UsageProviderPollContext[] = [];
    let readDue = true;
    let reading = false;
    const antigravityQuota: AntigravityQuotaReader = {
      wantsRead: () => readDue,
      noteActivity: vi.fn(),
      invalidate: vi.fn(),
      isReading: () => reading,
      // The reader's contract: true once per cache window (antigravityLiveQuota.test.ts).
      requestRead: vi.fn(() => {
        const started = readDue;
        readDue = false;
        return started;
      }),
      poll: vi.fn(async (context: UsageProviderPollContext) => {
        contexts.push(context);
        reading = true;
        try {
          // agy is slow: the pull must not wait for it.
          await new Promise<void>((resolve) => { release = resolve; });
        } finally {
          reading = false;
        }
        return { disposition: "preserve_previous" as const, windows: [] as [], errors: [] as [] };
      }),
    };
    const service = createUsageTrackingService({
      logger: createLogger(),
      dependencies: { ...createFastDependencies(), antigravityQuota },
    });
    try {
      const first = service.getOwnLiveQuota({ triggerDemand: true });
      expect(first.pending).toEqual(["antigravity"]);
      expect(service.getOwnLiveQuota().pending).toBeUndefined();
      await vi.waitFor(() => expect(antigravityQuota.poll).toHaveBeenCalledTimes(1));
      // While the slow read is still running, a second peer or follow-up still sees pending without starting a second read.
      expect(service.getOwnLiveQuota({ triggerDemand: true }).pending).toEqual(["antigravity"]);
      expect(antigravityQuota.poll).toHaveBeenCalledTimes(1);
      expect(contexts[0]?.onScreen).toBe(false);
      release();
      await vi.waitFor(() => expect(service.getOwnLiveQuota({ triggerDemand: true }).pending).toBeUndefined());
    } finally {
      release();
      service.dispose();
    }
  });

  it("polls no provider every project has off, and an unused Grok only on a person's Refresh", async () => {
    // Nothing records a CLI run where tool downloads are off: still no request.
    vi.stubEnv("ADE_DISABLE_TOOLS_FETCH", "1");
    // An empty tools folder: this computer's own record of a Grok run does not count.
    const toolsRoot = makeTmpDir();
    vi.stubEnv("ADE_TOOLS_ROOT", toolsRoot);
    const dependencies = createFastDependencies();
    const pollGrokUsage = vi.fn(async (_context?: UsageProviderPollContext) => ({
      disposition: "not_signed_in" as const,
      windows: [] as [],
      errors: [] as [],
    }));
    const service = createUsageTrackingService({ logger: createLogger(), dependencies: { ...dependencies, pollGrokUsage } });
    try {
      service.attachProjectScope({ key: "a", disabledProviders: () => new Set(["codex", "claude"]) });
      const scope = service.attachProjectScope({ key: "b", disabledProviders: () => new Set(["codex"]) });
      scope.start();
      // The home page shows limits by itself, and an account refresh runs unattended.
      scope.noteQuotaDemand();
      await scope.forceRefresh({ unattended: true });
      expect(pollGrokUsage.mock.calls.length).toBeGreaterThan(0);
      expect(pollGrokUsage.mock.calls.every(([context]) => context?.localOnly === true)).toBe(true);

      await scope.forceRefresh();
      expect(pollGrokUsage.mock.calls.at(-1)?.[0]?.localOnly).toBeUndefined();
      expect(dependencies.pollClaudeUsage).toHaveBeenCalled();
      expect(dependencies.pollCodexUsage).not.toHaveBeenCalled();
    } finally {
      service.dispose();
      fs.rmSync(toolsRoot, { recursive: true, force: true });
    }
  });

  it("adds changed quota readings to the turn ledger and answers the router summary from it", async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "ade-turn-ledger-"));
    const tick = () => new Promise((resolve) => setTimeout(resolve, 5));
    try {
      const store = createTurnUsageLedgerStore({ dir });
      const ledger = createTurnUsageLedger({ store });
      const resetsAt = new Date(Date.now() + 3 * 60 * 60 * 1000).toISOString();
      let percentUsed = 10;
      const service = createUsageTrackingService({
        logger: createLogger(),
        dependencies: {
          ...createFastDependencies(),
          pollClaudeUsage: vi.fn(async () => ({
            windows: [{ provider: "claude" as const, windowType: "five_hour" as const, percentUsed, resetsAt, resetsInMs: 3 * 60 * 60 * 1000 }],
            extraUsage: null,
            errors: [] as never[],
          })),
          turnUsageLedger: ledger,
        },
      });

      await service.forceRefresh();
      // An unchanged reading is not written twice.
      await service.forceRefresh();
      await tick();
      store.appendTurn(ledgerRow({
        key: "chat-1:turn-1",
        at: new Date().toISOString(),
        sessionId: "chat-1",
        turnId: "turn-1",
        requestedModel: "claude-opus-5-5",
        accountKey: "claude:local",
        inputTokens: 1_000,
        outputTokens: 500,
        cacheReadTokens: 90_000,
        cacheWriteTokens: 9_000,
        contextTokens: 100_000,
        apiEquivalentUsd: 4,
      }));
      await tick();
      percentUsed = 30;
      await service.forceRefresh();

      expect((await store.readQuotaSamples()).map((sample) => sample.percentUsed)).toEqual([10, 30]);
      const summary = await service.getTurnUsageSummary({ days: 7, recent: 5 });
      expect(summary.available).toBe(true);
      expect(summary.turns).toBe(1);
      expect(summary.recent?.map((row) => row.key)).toEqual(["chat-1:turn-1"]);
      expect(summary.rows[0]).toMatchObject({ provider: "claude", model: "claude-opus-5-5", turns: 1, cacheHitRatio: 0.9 });
      const burn = summary.burnRates.find((rate) => rate.provider === "claude" && rate.windowType === "five_hour");
      expect(burn).toMatchObject({ observedPercent: 20, observedTurns: 1, usdPerPercent: 0.2, headroomUsd: 14, confidence: "high" });
      service.dispose();
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it("answers recent rows from the calling project only, and totals from the whole machine", async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "ade-turn-ledger-"));
    try {
      const store = createTurnUsageLedgerStore({ dir });
      const at = new Date().toISOString();
      store.appendTurn(ledgerRow({ key: "a:1", sessionId: "a", turnId: "1", at, projectRoot: "/repo-a", requestedModel: "m" }));
      store.appendTurn(ledgerRow({ key: "b:1", sessionId: "b", turnId: "1", at, projectRoot: "/repo-b", requestedModel: "m" }));
      const logger = createLogger();
      const service = createUsageTrackingService({
        logger,
        projectRoot: "/repo-a",
        dependencies: { ...createFastDependencies(), turnUsageLedger: createTurnUsageLedger({ store }) },
      });
      const scopeB = service.attachProjectScope({ key: "repo-b", projectRoot: "/repo-b", logger });

      const fromA = await service.getTurnUsageSummary({ recent: 10 });
      const fromB = await scopeB.getTurnUsageSummary({ recent: 10 });
      expect(fromA.recent?.map((row) => row.key)).toEqual(["a:1"]);
      expect(fromB.recent?.map((row) => row.key)).toEqual(["b:1"]);
      expect(fromA.turns).toBe(2);
      expect(fromB.rows).toEqual(fromA.rows);
      expect(fromA.rows[0]).toMatchObject({ provider: "claude", model: "m", turns: 2 });

      scopeB.dispose();
      service.dispose();
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  describe("balance issues on the published snapshot", () => {
    const signedIn = (id: string, label: string): ProviderInstance => ({
      id,
      provider: "claude",
      label,
      configHome: `/tmp/${id}`,
      isDefault: false,
      createdAt: new Date(0).toISOString(),
      signedIn: true,
    });

    it("names a single signed-out account and marks a failing login signed out even when another computer reads its usage", async () => {
      const tempRoot = fs.mkdtempSync(path.join(os.tmpdir(), "ade-usage-auth-fail-"));
      const secondHome = path.join(tempRoot, "second");
      fs.mkdirSync(secondHome, { recursive: true });
      fs.writeFileSync(
        path.join(secondHome, ".claude.json"),
        JSON.stringify({ oauthAccount: { emailAddress: "second@example.com" } }),
        "utf8",
      );
      const broken = new Set<string>();
      const instances = (): ProviderInstance[] => [
        {
          ...signedIn("claude", "Primary"),
          isDefault: true,
          account: { email: "primary@example.com" },
          signedIn: !broken.has("claude"),
          ...(broken.has("claude") ? { loginBroken: true } : {}),
        },
        {
          ...signedIn("claude-second", "Second"),
          configHome: secondHome,
          account: { email: "second@example.com" },
          signedIn: !broken.has("claude-second"),
          ...(broken.has("claude-second") ? { loginBroken: true } : {}),
        },
      ];
      let resolvePeerReading!: () => void;
      const peerReadingPublished = new Promise<void>((resolve) => { resolvePeerReading = resolve; });
      const service = createUsageTrackingService({
        logger: createLogger(),
        onUpdate: (snapshot) => {
          if (snapshot.accounts?.find((a) => a.id === "claude:claude-second")?.readingFrom?.label === "Mac Studio") {
            resolvePeerReading();
          }
        },
        dependencies: {
          ...createFastDependencies(),
          listProviderInstances: (provider) => (provider === "claude" ? instances() : []),
          providerInstanceStore: {
            getProviderSettings: (provider: string) => ({
              smartBalance: provider === "claude",
              autoStartWindows: false,
            }),
            list: (provider?: string) => (provider === "claude" ? instances() : []),
          },
          pollClaudeUsage: vi.fn(async () => ({
            windows: [],
            source: "oauth" as const,
            extraUsage: null,
            errors: [],
          })),
        },
      });
      try {
        // Peer computer ("Mac Studio") still has a working login and fresh windows for second@example.com.
        service.setAccountLiveQuotaFetcher(async () => [{
          machineKey: "studio",
          label: "Mac Studio",
          windows: [{
            provider: "claude" as const,
            accountId: "claude:claude-second",
            windowType: "five_hour" as const,
            percentUsed: 25,
            resetsAt: new Date(Date.now() + 3_600_000).toISOString(),
            resetsInMs: 3_600_000,
          }],
          accounts: [{
            id: "claude:claude-second",
            provider: "claude" as const,
            instanceId: "claude-second",
            email: "second@example.com",
            login: "ok" as const,
            machines: [{ label: "Mac Studio", checkedAt: new Date().toISOString() }],
          }],
        }]);
        await service.forceRefresh({ allowInteractiveAuth: false });
        // Wait deterministically for the peer live quota update to be published.
        await peerReadingPublished;

        // First failure: single account signed out -> chip names the account AND stays signed_out despite Mac Studio reading!
        broken.add("claude-second");
        reportProviderAccountAuthFailure("claude", "claude-second");
        let snap = service.getUsageSnapshot();
        const secondAccount = snap.accounts?.find((a) => a.id === "claude:claude-second");
        expect(secondAccount?.login).toBe("signed_out");
        expect(secondAccount?.readingFrom?.label).toBe("Mac Studio");
        expect(snap.balanceIssues).toEqual([
          expect.objectContaining({
            provider: "claude",
            kind: "signed_out",
            title: "Claude signed out: second@example.com",
            instanceIds: ["claude-second"],
          }),
        ]);

        // Second failure: primary account fails too -> chip counts both accounts!
        broken.add("claude");
        reportProviderAccountAuthFailure("claude", "claude");
        snap = service.getUsageSnapshot();
        expect(snap.accounts?.find((a) => a.id === "claude:claude")?.login).toBe("signed_out");
        expect(snap.balanceIssues).toEqual([
          expect.objectContaining({
            provider: "claude",
            kind: "signed_out",
            title: "2 Claude accounts signed out",
            instanceIds: ["claude", "claude-second"],
          }),
        ]);

        // Restoring the primary login clears its signed_out state immediately.
        broken.delete("claude");
        reportProviderAccountAuthRestored("claude", "claude");
        snap = service.getUsageSnapshot();
        expect(snap.accounts?.find((a) => a.id === "claude:claude")?.login).toBe("ok");
        expect(snap.balanceIssues).toEqual([
          expect.objectContaining({
            provider: "claude",
            kind: "signed_out",
            title: "Claude signed out: second@example.com",
            instanceIds: ["claude-second"],
          }),
        ]);
      } finally {
        _testing.resetAccountRateLimitsForTest();
        service.dispose();
        fs.rmSync(tempRoot, { recursive: true, force: true });
      }
    });
  });

  it("records the attempt when a user retry is skipped by a rate-limit backoff", async () => {
    const logger = createLogger();
    const dependencies = createFastDependencies();
    const pollClaudeUsage = vi.fn(async () => ({
      windows: [] as never[],
      extraUsage: null,
      errors: ["claude: 429 Too Many Requests"],
      errorKind: "rate_limited" as const,
      retryAfterMs: 8 * 60_000,
    }));
    const service = createUsageTrackingService({
      logger,
      dependencies: { ...dependencies, pollClaudeUsage },
    });

    const first = await service.poll({ reason: "user" });
    const firstStatus = first.providerStatus?.claude;
    expect(firstStatus?.errorKind).toBe("rate_limited");
    expect(firstStatus?.nextRetryAt).toBeTruthy();
    expect(pollClaudeUsage).toHaveBeenCalledTimes(1);

    // The provider asked us to wait, so the retry is still not sent — but the
    // snapshot must move, or the Retry button is a silent no-op.
    // Comfortably outside timer granularity and `Date.now()` resolution: at 2ms
    // the strict comparison below sat inside the scheduler's own jitter and
    // could see two identical timestamps on a loaded CI box.
    await new Promise((resolve) => setTimeout(resolve, 25));
    const second = await service.poll({ reason: "user" });
    const secondStatus = second.providerStatus?.claude;
    expect(pollClaudeUsage).toHaveBeenCalledTimes(1);
    expect(secondStatus?.errorKind).toBe("rate_limited");
    expect(secondStatus?.nextRetryAt).toBeTruthy();
    expect(Date.parse(secondStatus?.lastAttemptAt ?? "")).toBeGreaterThan(
      Date.parse(firstStatus?.lastAttemptAt ?? ""),
    );

    service.dispose();
  });

  it("stamps every snapshot with a strictly increasing revision from one producer", async () => {
    const logger = createLogger();
    const onUpdate = vi.fn();
    const service = createUsageTrackingService({
      logger,
      onUpdate,
      dependencies: createFastDependencies(),
    });

    const initial = service.getUsageSnapshot();
    expect(initial.revision?.producerId).toEqual(expect.any(String));
    expect(initial.revision?.seq).toBe(1);

    const first = await service.poll();
    const second = await service.poll();
    expect(first.revision?.producerId).toBe(initial.revision?.producerId);
    expect(second.revision?.producerId).toBe(initial.revision?.producerId);
    expect(first.revision!.seq).toBeGreaterThan(initial.revision!.seq);
    expect(second.revision!.seq).toBeGreaterThan(first.revision!.seq);

    // Returned is a subset of emitted: the caller holds an object every other
    // consumer of this instance was handed too.
    expect(onUpdate.mock.calls.map(([snapshot]) => snapshot.revision.seq)).toEqual([
      first.revision!.seq,
      second.revision!.seq,
    ]);
    expect(service.getUsageSnapshot().revision).toEqual(second.revision);

    // A second instance is a different producer, so its sequence is never
    // comparable with this one's.
    const other = createUsageTrackingService({ logger, dependencies: createFastDependencies() });
    expect(other.getUsageSnapshot().revision?.producerId)
      .not.toBe(initial.revision?.producerId);

    other.dispose();
    service.dispose();
  });

  it("publishes the snapshot a failed poll returns instead of handing it to one caller", async () => {
    const logger = createLogger();
    const onUpdate = vi.fn();
    const service = createUsageTrackingService({
      logger,
      onUpdate,
      dependencies: {
        ...createFastDependencies(),
        // A provider adapter that breaks the result contract is what reaches
        // poll()'s unexpected-error path; a poll that merely rejects is caught
        // per provider.
        pollClaudeUsage: vi.fn(async () => ({
          windows: [] as never[],
          errors: null as unknown as string[],
        })),
      },
    });

    const returned = await service.forceRefresh();
    expect(returned.errors.some((error) => error.startsWith("unexpected:"))).toBe(true);

    const emitted = onUpdate.mock.calls.at(-1)?.[0];
    expect(emitted).toBeDefined();
    expect(returned.revision).toEqual(emitted.revision);
    expect(returned.lastPolledAt).toBe(emitted.lastPolledAt);
    // The other read paths hand back exactly what was published, never a
    // privately fresher copy.
    expect(service.getUsageSnapshot().revision).toEqual(returned.revision);
    expect(service.noteQuotaDemand().revision).toEqual(returned.revision);

    service.dispose();
  });

  it("rejects account rollups that omit source or carry untyped rows", () => {
    const logger = createLogger();
    const service = createUsageTrackingService({
      logger,
      dependencies: createFastDependencies(),
    });

    expect(isAccountRollupFetchResult({
      rollups: [{
        machineKey: "other",
        capturedAt: "2026-09-04T00:00:00.000Z",
        rows: [null],
      }],
      failures: [],
    })).toBe(false);
    expect(isAccountRollupFetchResult({
      rollups: [{
        machineKey: "other",
        capturedAt: "2026-09-04T00:00:00.000Z",
        rows: [],
      }],
      failures: [],
    })).toBe(false);

    expect(() => service.applyAccountRollups({
      rollups: [{
        machineKey: "other",
        capturedAt: "2026-09-04T00:00:00.000Z",
        rows: [null],
      }],
      failures: [],
    } as never)).not.toThrow();
    expect(logger.warn).toHaveBeenCalledWith(
      "usage.account.apply_rollups_partially_rejected",
      expect.objectContaining({ droppedRollups: 1, droppedFailures: 0 }),
    );

    service.dispose();
  });

  it("keeps typed account rollups when a sibling peer sends a malformed payload", async () => {
    const logger = createLogger();
    const stored = new Map<string, AdeUsageRollup>();
    const service = createUsageTrackingService({
      logger,
      dependencies: {
        ...createFastDependencies(),
        accountRollupStore: {
          publish: (rollup: AdeUsageRollup) => {
            stored.set(rollup.machineKey, rollup);
            return true;
          },
          readAll: () => [...stored.values()],
          prune: () => undefined,
        },
        localMachineIdentity: () => ({ machineKey: "this-machine", label: "Desk", platform: "darwin" }),
        scanGitHubStats: vi.fn(async () => ({
          repo: null,
          available: false,
          fetchedAt: null,
          error: null,
          commitsCreated: 0,
          prsTracked: 0,
          prsOpen: 0,
          prsMerged: 0,
          prsClosed: 0,
          prAdditions: 0,
          prDeletions: 0,
          filesChanged: 0,
          daily: [],
        })),
      },
    });
    const valid = {
      version: 1 as const,
      machineKey: "peer-ok",
      label: "Peer",
      platform: "darwin",
      capturedAt: "2026-09-04T00:00:00.000Z",
      source: { sourceId: "peer-ok", roots: ["abc"] },
      rows: [{
        date: "2026-09-04",
        provider: "claude",
        model: "sonnet",
        inputTokens: 1,
        outputTokens: 1,
        cachedTokens: 0,
        totalTokens: 2,
        costUsd: 0.01,
        calls: 1,
      }],
    };

    service.applyAccountRollups({
      rollups: [
        valid,
        {
          machineKey: "peer-bad",
          capturedAt: "2026-09-04T00:00:00.000Z",
          rows: [null],
        },
      ],
      failures: [],
    } as never);

    expect(logger.warn).toHaveBeenCalledWith(
      "usage.account.apply_rollups_partially_rejected",
      expect.objectContaining({ droppedRollups: 1, droppedFailures: 0 }),
    );
    expect(logger.warn).not.toHaveBeenCalledWith("usage.account.apply_rollups_rejected");
    const stats = await service.getAdeUsageStats({ preset: "all", scope: "account" });
    expect(stats.machines?.map((machine) => machine.machineKey)).toEqual(
      expect.arrayContaining(["peer-ok", "peer-bad"]),
    );
    expect(stats.machines?.find((machine) => machine.machineKey === "peer-bad")?.message)
      .toBe("malformed rollup");

    service.dispose();
  });

  it("does not reschedule after stop while the startup poll is in flight", async () => {
    const logger = createLogger();
    let resolveClaude!: (result: { windows: never[]; extraUsage: null; errors: never[] }) => void;
    const dependencies = {
      ...createFastDependencies(),
      pollClaudeUsage: vi.fn(() => new Promise<Parameters<typeof resolveClaude>[0]>((resolve) => {
        resolveClaude = resolve;
      })),
    };
    const setTimeoutSpy = vi.spyOn(globalThis, "setTimeout");
    const service = createUsageTrackingService({ logger, dependencies });

    service.start();
    await Promise.resolve();
    expect(dependencies.pollClaudeUsage).toHaveBeenCalledTimes(1);
    service.stop();
    const timeoutCallsAfterStop = setTimeoutSpy.mock.calls.length;

    resolveClaude({ windows: [], extraUsage: null, errors: [] });
    await new Promise((resolve) => setImmediate(resolve));
    await new Promise((resolve) => setImmediate(resolve));

    expect(setTimeoutSpy).toHaveBeenCalledTimes(timeoutCallsAfterStop);
    service.dispose();
    setTimeoutSpy.mockRestore();
  });

  it("keeps an explicit quota refresh responsive while a large history scan is pending", async () => {
    const logger = createLogger();
    let resolveSlowScan!: (entries: never[]) => void;
    const dependencies = {
      ...createFastDependencies(),
      scanClaudeLogs: vi.fn(() => new Promise<never[]>((resolve) => {
        resolveSlowScan = resolve;
      })),
    };
    const service = createUsageTrackingService({ logger, dependencies });

    const historyRefresh = service.refreshHistory();
    await new Promise((resolve) => setImmediate(resolve));

    await expect(service.forceRefresh()).resolves.toBeDefined();
    expect(dependencies.pollClaudeUsage).toHaveBeenCalledTimes(1);
    expect(dependencies.pollCodexUsage).toHaveBeenCalledTimes(1);

    resolveSlowScan([]);
    await expect(historyRefresh).resolves.toBeDefined();
    service.dispose();
  });

  /**
   * The persisted snapshot is loaded straight into `cachedCosts`, and the cost
   * TTL only gates re-scanning — it never invalidates numbers a previous build
   * computed. So a build that changes the token math must be able to refuse the
   * old build's snapshot outright, or it keeps serving figures it no longer
   * believes (this is exactly how corrected Codex totals stayed hidden behind a
   * "updated 2d ago" header).
   */
  it("discards a persisted snapshot stamped with a different computation version", () => {
    const logger = createLogger();
    const cachedAt = new Date().toISOString();
    const cachedSnapshot = {
      version: _testing.USAGE_SNAPSHOT_CACHE_VERSION - 1,
      snapshot: {
        windows: [],
        pacing: calculatePacing([]),
        pacingByProvider: {},
        providerStatus: {},
        costs: [{
          provider: "codex",
          last30dCostUsd: 999,
          todayCostUsd: 0,
          tokenBreakdown: {},
        }],
        adeCosts: [],
        extraUsage: [],
        costsLastPolledAt: cachedAt,
        lastPolledAt: cachedAt,
        errors: [],
      },
    };
    const previousVitest = process.env.VITEST;
    const previousNodeEnv = process.env.NODE_ENV;
    const readFileSync = vi.spyOn(fs, "readFileSync").mockImplementation((() => (
      JSON.stringify(cachedSnapshot)
    )) as unknown as typeof fs.readFileSync);
    let service: ReturnType<typeof createUsageTrackingService>;
    try {
      process.env.VITEST = "false";
      process.env.NODE_ENV = "development";
      service = createUsageTrackingService({ logger, dependencies: createFastDependencies() });
    } finally {
      readFileSync.mockRestore();
      if (previousVitest === undefined) delete process.env.VITEST;
      else process.env.VITEST = previousVitest;
      if (previousNodeEnv === undefined) delete process.env.NODE_ENV;
      else process.env.NODE_ENV = previousNodeEnv;
    }

    // No costs carried over, so the next read has to scan rather than reuse.
    expect(service.getUsageSnapshot()?.costs ?? []).toEqual([]);
    service.dispose();
  });

  it("preserves established costs and backs off failed project scans without blocking explicit refresh", async () => {
    const logger = createLogger();
    const now = Date.now();
    const nowSpy = vi.spyOn(Date, "now").mockReturnValue(now);
    const cachedAt = new Date(now).toISOString();
    const establishedCosts = [{
      provider: "codex" as const,
      last30dCostUsd: 1,
      todayCostUsd: 0,
      tokenBreakdown: {},
    }];
    const scanUsageLedgers = vi.fn()
      .mockRejectedValueOnce(new Error("automatic ledger worker failed"))
      .mockRejectedValueOnce(new Error("explicit ledger worker failed"))
      .mockResolvedValue({
        costs: [{
          provider: "codex" as const,
          last30dCostUsd: 2,
          todayCostUsd: 1,
          tokenBreakdown: {},
        }],
        projectCosts: [{
          provider: "codex" as const,
          last30dCostUsd: 0.5,
          todayCostUsd: 0.25,
          tokenBreakdown: {},
        }],
        daily7d: {},
        entryCounts: { codex: 1 },
        providerErrors: {},
      });
    const scanGitHubStats = vi.fn(async () => ({
      repo: "arul28/ADE",
      available: true,
      fetchedAt: cachedAt,
      error: null,
      commitsCreated: 0,
      prsTracked: 0,
      prsOpen: 0,
      prsMerged: 0,
      prsClosed: 0,
      prAdditions: 0,
      prDeletions: 0,
      filesChanged: 0,
      daily: [],
    }));
    const cachedSnapshot = {
      version: _testing.USAGE_SNAPSHOT_CACHE_VERSION,
      snapshot: {
        windows: [],
        pacing: calculatePacing([]),
        pacingByProvider: {},
        providerStatus: {},
        costs: establishedCosts,
        adeCosts: [],
        extraUsage: [],
        costsLastPolledAt: cachedAt,
        lastPolledAt: cachedAt,
        errors: [],
      },
    };
    const previousVitest = process.env.VITEST;
    const previousNodeEnv = process.env.NODE_ENV;
    const readFileSync = vi.spyOn(fs, "readFileSync").mockImplementation((() => (
      JSON.stringify(cachedSnapshot)
    )) as unknown as typeof fs.readFileSync);
    let service: ReturnType<typeof createUsageTrackingService>;
    try {
      process.env.VITEST = "false";
      process.env.NODE_ENV = "development";
      service = createUsageTrackingService({
        logger,
        dependencies: {
          pollClaudeUsage: vi.fn(async () => ({ windows: [] as never[], extraUsage: null, errors: [] as never[] })),
          pollCodexUsage: vi.fn(async () => ({ windows: [] as never[], errors: [] as never[] })),
          scanUsageLedgers,
          scanGitHubStats,
        },
      });
    } finally {
      readFileSync.mockRestore();
      if (previousVitest === undefined) delete process.env.VITEST;
      else process.env.VITEST = previousVitest;
      if (previousNodeEnv === undefined) delete process.env.NODE_ENV;
      else process.env.NODE_ENV = previousNodeEnv;
    }

    try {
      expect((await service.getAdeUsageStats({ preset: "7d", scope: "project" })).freshness?.state).toBe("refreshing");
      await vi.waitFor(() => expect(scanUsageLedgers).toHaveBeenCalledTimes(1));
      await vi.waitFor(() => expect(logger.warn).toHaveBeenCalledWith(
        "usage.refresh.history_failed",
        expect.objectContaining({ reason: "automatic", failureCount: 1, retryDelayMs: 60_000 }),
      ));
      await new Promise((resolve) => setImmediate(resolve));

      expect(service.getUsageSnapshot()).toMatchObject({
        costs: establishedCosts,
        costsLastPolledAt: cachedAt,
      });
      expect((await service.getAdeUsageStats({ preset: "7d", scope: "machine" })).freshness?.state).toBe("fresh");
      expect((await service.getAdeUsageStats({ preset: "7d", scope: "project" })).freshness?.state).toBe("stale");
      await service.getAdeUsageStats({ preset: "7d", scope: "project" });
      await new Promise((resolve) => setImmediate(resolve));
      expect(scanUsageLedgers).toHaveBeenCalledTimes(1);

      await expect(service.refreshHistory()).rejects.toThrow("explicit ledger worker failed");
      expect(scanUsageLedgers).toHaveBeenCalledTimes(2);
      expect(logger.warn).toHaveBeenCalledWith(
        "usage.refresh.history_failed",
        expect.objectContaining({ reason: "user", failureCount: 2, retryDelayMs: 120_000 }),
      );
      expect(service.getUsageSnapshot()).toMatchObject({
        costs: establishedCosts,
        costsLastPolledAt: cachedAt,
      });

      await service.getAdeUsageStats({ preset: "7d", scope: "project" });
      await new Promise((resolve) => setImmediate(resolve));
      expect(scanUsageLedgers).toHaveBeenCalledTimes(2);

      nowSpy.mockReturnValue(now + 2 * 60_000);
      expect((await service.getAdeUsageStats({ preset: "7d", scope: "project" })).freshness?.state).toBe("refreshing");
      await vi.waitFor(() => expect(scanUsageLedgers).toHaveBeenCalledTimes(3));
      await new Promise((resolve) => setImmediate(resolve));
      await service.getAdeUsageStats({ preset: "7d", scope: "project" });
      await vi.waitFor(() => expect(scanGitHubStats).toHaveBeenCalledTimes(3));
      await new Promise((resolve) => setImmediate(resolve));
      expect((await service.getAdeUsageStats({ preset: "7d", scope: "project" })).freshness?.state).toBe("fresh");
    } finally {
      service.dispose();
      nowSpy.mockRestore();
    }
  });

  it("runs an explicit history scan independently from a pending startup quota poll", async () => {
    const logger = createLogger();
    const dependencies = createFastDependencies();
    let resolveStartupPoll!: (value: { windows: never[]; extraUsage: null; errors: never[] }) => void;
    dependencies.pollClaudeUsage
      .mockReturnValueOnce(new Promise((resolve) => {
        resolveStartupPoll = resolve;
      }))
      .mockResolvedValue({ windows: [] as never[], extraUsage: null, errors: [] as never[] });
    const service = createUsageTrackingService({ logger, dependencies });

    service.start();
    await new Promise((resolve) => setImmediate(resolve));
    expect(dependencies.pollClaudeUsage).toHaveBeenCalledTimes(1);

    const refresh = service.refreshHistory();
    await new Promise((resolve) => setImmediate(resolve));
    await expect(refresh).resolves.toBeDefined();
    expect(dependencies.scanClaudeLogs).toHaveBeenCalledTimes(1);
    expect(dependencies.scanCodexLogs).toHaveBeenCalledTimes(1);

    resolveStartupPoll({ windows: [] as never[], extraUsage: null, errors: [] as never[] });
    await new Promise((resolve) => setImmediate(resolve));

    expect(dependencies.pollClaudeUsage).toHaveBeenCalledTimes(1);

    service.dispose();
  });

  it("does not crash when onUpdate callback throws", async () => {
    const logger = createLogger();
    const onUpdate = vi.fn(() => {
      throw new Error("callback boom");
    });
    const service = createUsageTrackingService({
      logger,
      onUpdate,
      dependencies: createFastDependencies(),
    });

    await expect(service.poll()).resolves.toMatchObject({ errors: [] });
    expect(onUpdate).toHaveBeenCalled();
    // The failed listener does not wedge later polls.
    await expect(service.poll({ reason: "user" })).resolves.toMatchObject({ errors: [] });

    service.dispose();
  });

  it("shares one in-flight poll between concurrent automatic polls", async () => {
    const logger = createLogger();
    const dependencies = createFastDependencies();
    const service = createUsageTrackingService({ logger, dependencies });

    const [s1, s2] = await Promise.all([service.poll(), service.poll()]);
    expect(s2).toBe(s1);
    expect(dependencies.pollClaudeUsage).toHaveBeenCalledTimes(1);
    expect(dependencies.pollCodexUsage).toHaveBeenCalledTimes(1);

    service.dispose();
  });

});

// ── Local Cost Scanning with real files ──────────────────────────

describe("scanClaudeLogs (via aggregateCosts)", () => {

  describe("scan completeness", () => {
    /**
     * Every failure in the ledger scanners is swallowed so a flaky file cannot
     * blank the page. The cross-machine dedupe needs the opposite: it compares
     * per-day token totals against a peer's and reads "content on one side the
     * other could not possibly have" as proof the two read different files. A
     * directory that would not list makes exactly that shape, so the scan has
     * to say it read less than it set out to.
     */
    function makeProjectDir(tmpDir: string, name: string): string {
      const projectDir = path.join(tmpDir, name);
      fs.mkdirSync(projectDir, { recursive: true });
      fs.writeFileSync(
        path.join(projectDir, "session.jsonl"),
        `${JSON.stringify({
          type: "assistant",
          timestamp: "2026-05-29T12:00:00.000Z",
          message: { id: `msg-${name}`, model: "claude-opus-4-6", usage: { input_tokens: 10, output_tokens: 2 } },
        })}\n`,
      );
      return projectDir;
    }

    it("reports a directory it could not list as an incomplete read", async () => {
      const tmpDir = makeTmpDir();
      try {
        const readable = makeProjectDir(tmpDir, "readable");
        const blocked = makeProjectDir(tmpDir, "blocked");
        const realReaddir = fs.promises.readdir.bind(fs.promises);
        vi.spyOn(fs.promises, "readdir").mockImplementation((async (target: fs.PathLike, options: unknown) => {
          if (path.resolve(String(target)) === path.resolve(blocked)) {
            const error: NodeJS.ErrnoException = new Error("permission denied");
            error.code = "EACCES";
            throw error;
          }
          return realReaddir(target as string, options as never);
        }) as typeof fs.promises.readdir);

        const partial = await runLedgerScanWithCompleteness(() => scanClaudeLogs([readable, blocked]));
        // The readable half still counts — the page must not go blank — but the
        // provider is no longer something this machine can be compared on.
        expect(partial.value).toHaveLength(1);
        expect(partial.complete).toBe(false);

        vi.restoreAllMocks();
        const whole = await runLedgerScanWithCompleteness(() => scanClaudeLogs([readable, blocked]));
        expect(whole.value).toHaveLength(2);
        expect(whole.complete).toBe(true);
      } finally {
        vi.restoreAllMocks();
        fs.rmSync(tmpDir, { recursive: true, force: true });
      }
    });

    it("treats an absent directory as read in full, not as an incomplete read", async () => {
      // The other failure direction: a provider that was never installed, and
      // the optional subtrees almost no project has, are absent on every
      // machine. Counting those as incompleteness would mark every provider
      // incomplete, empty the compared provider set, and leave the dedupe
      // unable to tell a clone from a shared mount.
      const tmpDir = makeTmpDir();
      try {
        const readable = makeProjectDir(tmpDir, "readable");
        const scan = await runLedgerScanWithCompleteness(() => (
          scanClaudeLogs([readable, path.join(tmpDir, "never-existed")])
        ));
        expect(scan.value).toHaveLength(1);
        expect(scan.complete).toBe(true);
      } finally {
        fs.rmSync(tmpDir, { recursive: true, force: true });
      }
    });

    it("separates a provider that was never installed from one whose root is there", () => {
      // What the worker uses to tell a genuinely empty provider from the silent
      // half of a partial read, when nothing threw at all.
      const tmpDir = makeTmpDir();
      try {
        const roots = { present: [tmpDir], absent: [path.join(tmpDir, "never-existed")] };
        expect(usageLedgerTranscriptRootExists("present", roots)).toBe(true);
        expect(usageLedgerTranscriptRootExists("absent", roots)).toBe(false);
      } finally {
        fs.rmSync(tmpDir, { recursive: true, force: true });
      }
    });

    it("treats a provider with no root mapping as suspect, not as uninstalled", () => {
      // `false` here means "genuinely not installed, so an empty scan is
      // truthful" — and a provider missing from the map has proven nothing of
      // the sort. It means nobody taught this function where that provider
      // keeps its transcripts, which is exactly when an empty scan is least
      // trustworthy, so the provider must keep its incompleteness signal.
      expect(usageLedgerTranscriptRootExists("provider-nobody-mapped", { claude: [] })).toBe(true);
    });

    it("maps every provider the worker scans", () => {
      // The mismatch the guard above covers for: a scanner slug that is not a
      // key in the roots map silently loses its scan-completeness signal.
      const roots = usageLedgerTranscriptRoots();
      const unmapped = usageLedgerScanners
        .map((scanner) => scanner.provider)
        .filter((provider) => !roots[provider]);
      expect(unmapped).toEqual([]);
    });
  });
});

describe("adeProviderUsageHomes", () => {
  it("hands each provider the account, preset and route homes that hold its history, and no other provider's", () => {
    const adeDir = makeTmpDir();
    const originalAdeHome = process.env.ADE_HOME;
    try {
      // The registry lives in the same ADE home; pointing ADE_HOME here keeps
      // the developer's real accounts out of the result.
      process.env.ADE_HOME = adeDir;
      const home = (...segments: string[]) => path.join(adeDir, "provider-homes", ...segments);
      const make = (dir: string, files: string[], dirs: string[]) => {
        fs.mkdirSync(dir, { recursive: true });
        for (const file of files) fs.writeFileSync(path.join(dir, file), "{}");
        for (const sub of dirs) fs.mkdirSync(path.join(dir, sub), { recursive: true });
      };
      make(home("claude", "work"), [".claude.json"], ["projects", "sessions"]);
      make(home("claude", "removed-account"), [], ["projects"]);
      make(home("codex", "second"), ["config.toml"], ["sessions"]);
      make(home("preset", "keyed-claude"), [".claude.json"], ["projects"]);
      make(home("route", "codex-route"), ["auth.json"], ["archived_sessions"]);
      make(home("claude", "never-used"), [".claude.json"], []);

      const homes = adeProviderUsageHomes(adeDir);

      expect(homes.claude).toEqual([home("claude", "removed-account"), home("claude", "work"), home("preset", "keyed-claude")].sort());
      expect(homes.codex).toEqual([home("codex", "second"), home("route", "codex-route")].sort());
    } finally {
      if (originalAdeHome === undefined) delete process.env.ADE_HOME;
      else process.env.ADE_HOME = originalAdeHome;
      fs.rmSync(adeDir, { recursive: true, force: true });
    }
  });
});

describe("scanCodexLogs", () => {

  it("coalesces concurrent production history scans", async () => {
    const tmpDir = makeTmpDir();
    const originalCodexHome = process.env.CODEX_HOME;
    try {
      process.env.CODEX_HOME = tmpDir;
      const sessionDir = path.join(tmpDir, "sessions", "2026", "07", "12");
      fs.mkdirSync(sessionDir, { recursive: true });
      fs.writeFileSync(
        path.join(sessionDir, "rollout-test.jsonl"),
        [
          JSON.stringify({
            timestamp: "2026-07-12T12:00:00.000Z",
            type: "session_meta",
            payload: { id: "session-coalesced", originator: "codex_cli_rs", model: "gpt-5.5" },
          }),
          JSON.stringify({
            timestamp: "2026-07-12T12:00:01.000Z",
            type: "event_msg",
            payload: {
              type: "token_count",
              info: {
                total_token_usage: { input_tokens: 4, output_tokens: 1, total_tokens: 5 },
                last_token_usage: { input_tokens: 4, output_tokens: 1, total_tokens: 5 },
              },
            },
          }),
          "",
        ].join("\n"),
      );

      const first = scanCodexLogs();
      const second = scanCodexLogs();

      // Identity of the resolved value, not of the promise: each caller gets a
      // thin wrapper so it can inherit the shared scan's completeness in its
      // own async context. One scan, one entry set, two handles to it.
      const [firstEntries, secondEntries] = await Promise.all([first, second]);
      expect(secondEntries).toBe(firstEntries);
      expect(firstEntries).toHaveLength(1);
    } finally {
      if (originalCodexHome === undefined) delete process.env.CODEX_HOME;
      else process.env.CODEX_HOME = originalCodexHome;
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  it("counts a compact boundary once when no cumulative total is reported", async () => {
    const tmpDir = makeTmpDir();
    const originalCodexHome = process.env.CODEX_HOME;
    try {
      process.env.CODEX_HOME = tmpDir;
      const sessionDir = path.join(tmpDir, "sessions", "2026", "05", "29");
      fs.mkdirSync(sessionDir, { recursive: true });
      // A compact-boundary token_count carries only `last_token_usage`, so its
      // cumulative total reads as 0 on EVERY event. A duplicate guard that only
      // fires when the total is above zero counts each boundary twice.
      const compactEvent = (timestamp: string) => JSON.stringify({
        timestamp,
        type: "event_msg",
        payload: {
          type: "token_count",
          info: { last_token_usage: { input_tokens: 500, cached_input_tokens: 100, output_tokens: 40 } },
        },
      });
      fs.writeFileSync(
        path.join(sessionDir, "rollout-2026-05-29T12-00-00-compact.jsonl"),
        [
          JSON.stringify({
            timestamp: "2026-05-29T12:00:00.000Z",
            type: "session_meta",
            payload: { id: "session-compact", originator: "codex_cli_rs", cwd: "/repo", model: "gpt-5.5" },
          }),
          compactEvent("2026-05-29T12:00:01.000Z"),
          compactEvent("2026-05-29T12:00:02.000Z"),
          compactEvent("2026-05-29T12:00:03.000Z"),
          "",
        ].join("\n"),
      );

      const entries = await scanCodexLogs();

      expect(entries).toHaveLength(1);
      expect(entries[0]).toMatchObject({ inputTokens: 400, cachedTokens: 100, outputTokens: 40 });
    } finally {
      if (originalCodexHome === undefined) delete process.env.CODEX_HOME;
      else process.env.CODEX_HOME = originalCodexHome;
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  it("drops a fork's re-timestamped replay of its parent's token history", async () => {
    const tmpDir = makeTmpDir();
    const originalCodexHome = process.env.CODEX_HOME;
    try {
      process.env.CODEX_HOME = tmpDir;
      const sessionDir = path.join(tmpDir, "sessions", "2026", "05", "29");
      fs.mkdirSync(sessionDir, { recursive: true });
      const tokenEvent = (timestamp: string, total: {
        input_tokens: number;
        cached_input_tokens: number;
        output_tokens: number;
        reasoning_output_tokens: number;
        total_tokens: number;
      }, last: Record<string, number>) => JSON.stringify({
        timestamp,
        type: "event_msg",
        payload: { type: "token_count", info: { total_token_usage: total, last_token_usage: last } },
      });
      const parentTurn1 = {
        total: { input_tokens: 1000, cached_input_tokens: 200, output_tokens: 50, reasoning_output_tokens: 10, total_tokens: 1060 },
        last: { input_tokens: 1000, cached_input_tokens: 200, output_tokens: 50, reasoning_output_tokens: 10 },
      };
      const parentTurn2 = {
        total: { input_tokens: 3000, cached_input_tokens: 900, output_tokens: 120, reasoning_output_tokens: 30, total_tokens: 3150 },
        last: { input_tokens: 2000, cached_input_tokens: 700, output_tokens: 70, reasoning_output_tokens: 20 },
      };
      fs.writeFileSync(
        path.join(sessionDir, "rollout-2026-05-29T12-00-00-parent.jsonl"),
        [
          JSON.stringify({
            timestamp: "2026-05-29T12:00:00.000Z",
            type: "session_meta",
            payload: { id: "session-parent", originator: "codex_cli_rs", cwd: "/repo", model: "gpt-5.5" },
          }),
          tokenEvent("2026-05-29T12:00:01.000Z", parentTurn1.total, parentTurn1.last),
          tokenEvent("2026-05-29T12:00:02.000Z", parentTurn2.total, parentTurn2.last),
          "",
        ].join("\n"),
      );
      // The fork copies the parent's whole history under NEW timestamps, then
      // does one turn of genuinely new work. Only the new turn may be counted.
      fs.writeFileSync(
        path.join(sessionDir, "rollout-2026-05-29T13-00-00-fork.jsonl"),
        [
          JSON.stringify({
            timestamp: "2026-05-29T13:00:00.000Z",
            type: "session_meta",
            payload: { id: "session-fork", forked_from_id: "session-parent", originator: "codex_cli_rs", cwd: "/repo", model: "gpt-5.5" },
          }),
          tokenEvent("2026-05-29T13:00:01.000Z", parentTurn1.total, parentTurn1.last),
          tokenEvent("2026-05-29T13:00:02.000Z", parentTurn2.total, parentTurn2.last),
          tokenEvent(
            "2026-05-29T13:00:03.000Z",
            { input_tokens: 4000, cached_input_tokens: 1200, output_tokens: 160, reasoning_output_tokens: 40, total_tokens: 4200 },
            { input_tokens: 1000, cached_input_tokens: 300, output_tokens: 40, reasoning_output_tokens: 10 },
          ),
          "",
        ].join("\n"),
      );

      const entries = await scanCodexLogs();

      const totals = entries.reduce((sum, entry) => ({
        input: sum.input + entry.inputTokens,
        cached: sum.cached + entry.cachedTokens,
        output: sum.output + entry.outputTokens,
      }), { input: 0, cached: 0, output: 0 });
      // Parent turn 1 + parent turn 2 + the fork's one new turn — the replay is
      // gone even though every replayed event carries a different timestamp.
      expect(entries).toHaveLength(3);
      expect(totals).toEqual({ input: 800 + 1300 + 700, cached: 200 + 700 + 300, output: 50 + 70 + 40 });
    } finally {
      if (originalCodexHome === undefined) delete process.env.CODEX_HOME;
      else process.env.CODEX_HOME = originalCodexHome;
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });
  it("reads compressed Codex rollouts once and reports a cut-off one as an incomplete read", async () => {
    const tmpDir = makeTmpDir();
    const originalCodexHome = process.env.CODEX_HOME;
    try {
      process.env.CODEX_HOME = tmpDir;
      const rollout = (id: string, inputTokens: number) => Buffer.from([
        JSON.stringify({ timestamp: "2026-11-01T12:00:00.000Z", type: "session_meta", payload: { id, model: "gpt-5.5" } }),
        JSON.stringify({
          timestamp: "2026-11-01T12:00:01.000Z",
          type: "event_msg",
          payload: {
            type: "token_count",
            info: {
              total_token_usage: { input_tokens: inputTokens, output_tokens: 5, total_tokens: inputTokens + 5 },
              last_token_usage: { input_tokens: inputTokens, output_tokens: 5, total_tokens: inputTokens + 5 },
            },
          },
        }),
        "",
      ].join("\n"));
      const sessionDir = path.join(tmpDir, "sessions", "2026", "11", "01");
      const archivedDir = path.join(tmpDir, "archived_sessions");
      fs.mkdirSync(sessionDir, { recursive: true });
      fs.mkdirSync(archivedDir, { recursive: true });
      fs.writeFileSync(path.join(sessionDir, "rollout-plain.jsonl"), rollout("plain", 100));
      fs.writeFileSync(path.join(sessionDir, "rollout-packed.jsonl.zst"), zlib.zstdCompressSync(rollout("packed", 400)));
      // The same rollout, archived and compressed later, must not count twice.
      fs.writeFileSync(path.join(archivedDir, "rollout-plain.jsonl.zst"), zlib.zstdCompressSync(rollout("plain", 100)));

      const whole = await runLedgerScanWithCompleteness(() => scanCodexLogs());
      expect(whole.complete).toBe(true);
      expect(whole.value.map((entry) => entry.inputTokens).sort((a, b) => a - b)).toEqual([100, 400]);

      // zstd ends a cut-off frame with no output and no error.
      const packed = zlib.zstdCompressSync(Buffer.concat(Array.from({ length: 400 }, (_, index) => rollout(`cut-${index}`, index + 1))));
      fs.writeFileSync(path.join(sessionDir, "rollout-cut.jsonl.zst"), packed.subarray(0, packed.length >> 1));
      const partial = await runLedgerScanWithCompleteness(() => scanCodexLogs());
      expect(partial.complete).toBe(false);
      expect(partial.value).toHaveLength(2);
    } finally {
      if (originalCodexHome === undefined) delete process.env.CODEX_HOME;
      else process.env.CODEX_HOME = originalCodexHome;
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });
});

describe("usage reliability: non-destructive merge", () => {
  const futureIso = (ms: number) => new Date(Date.now() + ms).toISOString();

  it("keeps the last-good windows when a provider poll fails (no flicker)", async () => {
    const logger = createLogger();
    const weeklyMs = 3 * 24 * 60 * 60 * 1000;
    const claudeWindow = {
      provider: "claude" as const,
      windowType: "weekly" as const,
      percentUsed: 40,
      resetsAt: futureIso(weeklyMs),
      resetsInMs: weeklyMs,
    };
    const claudeExtraUsage = {
      provider: "claude" as const,
      isEnabled: true,
      usedCreditsUsd: 12,
      monthlyLimitUsd: 100,
      utilization: 12,
      currency: "usd",
    };
    const pollClaudeUsage = vi
      .fn()
      .mockResolvedValueOnce({ windows: [claudeWindow], extraUsage: claudeExtraUsage, errors: [] })
      .mockResolvedValueOnce({ windows: [], extraUsage: null, errors: ["claude: API returned 409"] });
    const service = createUsageTrackingService({
      logger,
      dependencies: {
        pollClaudeUsage,
        pollCodexUsage: vi.fn(async () => ({ windows: [], errors: [] })),
      },
    });

    const first = await service.poll();
    expect(first.windows.filter((w) => w.provider === "claude")).toHaveLength(1);
    expect(first.extraUsage).toEqual([claudeExtraUsage]);
    expect(first.providerStatus?.claude?.state).toBe("ok");

    const second = await service.poll();
    const claudeWindows = second.windows.filter((w) => w.provider === "claude");
    expect(claudeWindows).toHaveLength(1);
    expect(claudeWindows[0]?.percentUsed).toBe(40);
    expect(second.extraUsage).toEqual([claudeExtraUsage]);
    expect(second.providerStatus?.claude?.state).toBe("stale");
    expect(second.providerStatus?.claude?.lastSuccessAt).toBe(first.lastPolledAt);

    service.dispose();
  });

  it("keeps a valid Claude status when a mobile refresh cannot read interactive credentials", async () => {
    const logger = createLogger();
    const weeklyMs = 3 * 24 * 60 * 60 * 1000;
    const claudeWindow = {
      provider: "claude" as const,
      windowType: "weekly" as const,
      percentUsed: 37,
      resetsAt: futureIso(weeklyMs),
      resetsInMs: weeklyMs,
    };
    const claudeExtraUsage = {
      provider: "claude" as const,
      isEnabled: true,
      usedCreditsUsd: 9,
      monthlyLimitUsd: 100,
      utilization: 9,
      currency: "usd",
    };
    const pollClaudeUsage = vi
      .fn()
      .mockResolvedValueOnce({
        windows: [claudeWindow],
        errors: [],
        source: "oauth" as const,
        extraUsage: claudeExtraUsage,
      })
      .mockResolvedValueOnce({
        disposition: "preserve_previous" as const,
        windows: [],
        errors: [],
        source: "oauth" as const,
      });
    const service = createUsageTrackingService({
      logger,
      dependencies: {
        pollClaudeUsage,
        pollCodexUsage: vi.fn(async () => ({ windows: [], errors: [] })),
      },
    });

    const first = await service.poll({ reason: "user" });
    const refreshed = await service.poll({ reason: "remote" });

    expect(first.providerStatus?.claude?.state).toBe("ok");
    expect(refreshed.providerStatus?.claude).toEqual(first.providerStatus?.claude);
    expect(refreshed.windows.filter((window) => window.provider === "claude")).toHaveLength(1);
    const preservedWindow = refreshed.windows.find((window) => window.provider === "claude");
    expect(preservedWindow).toMatchObject({
      ...claudeWindow,
      resetsInMs: expect.any(Number),
    });
    expect(preservedWindow?.resetsInMs).toBeGreaterThan(weeklyMs - 1_000);
    expect(preservedWindow?.resetsInMs).toBeLessThanOrEqual(weeklyMs);
    expect(refreshed.extraUsage).toEqual([claudeExtraUsage]);
    expect(refreshed.errors).toEqual([]);

    service.dispose();
  });

  it("downgrades a preserved provider after its final carried window expires", async () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date("2026-07-17T12:00:00.000Z"));
    const pollClaudeUsage = vi
      .fn()
      .mockResolvedValueOnce({
        windows: [{
          provider: "claude" as const,
          windowType: "weekly" as const,
          percentUsed: 37,
          resetsAt: "2026-07-17T12:01:00.000Z",
          resetsInMs: 60_000,
        }],
        errors: [],
        source: "oauth" as const,
      })
      .mockResolvedValueOnce({
        disposition: "preserve_previous" as const,
        windows: [],
        errors: [],
        source: "oauth" as const,
      });
    const service = createUsageTrackingService({
      logger: createLogger(),
      dependencies: {
        pollClaudeUsage,
        pollCodexUsage: vi.fn(async () => ({ windows: [], errors: [] })),
      },
    });

    try {
      const first = await service.poll({ reason: "user" });
      expect(first.providerStatus?.claude?.state).toBe("ok");

      vi.advanceTimersByTime(60_000);
      const expired = await service.poll({ reason: "remote" });

      expect(expired.windows.filter((window) => window.provider === "claude")).toEqual([]);
      expect(expired.providerStatus?.claude).toMatchObject({
        state: "stale",
        lastSuccessAt: first.lastPolledAt,
      });
      expect(expired.providerStatus?.claude?.message).toMatch(/expired/i);
    } finally {
      service.dispose();
      vi.useRealTimers();
    }
  });

  it("clears a sticky Claude auth error when a remote refresh cannot verify credentials", async () => {
    const logger = createLogger();
    const weeklyMs = 3 * 24 * 60 * 60 * 1000;
    const claudeWindow = {
      provider: "claude" as const,
      windowType: "weekly" as const,
      percentUsed: 37,
      resetsAt: futureIso(weeklyMs),
      resetsInMs: weeklyMs,
    };
    const pollClaudeUsage = vi
      .fn()
      .mockResolvedValueOnce({ windows: [claudeWindow], errors: [], source: "oauth" as const })
      .mockResolvedValueOnce({
        windows: [],
        errors: ["claude: no non-interactive credentials found"],
        errorKind: "auth" as const,
        source: "oauth" as const,
      })
      .mockResolvedValueOnce({
        disposition: "preserve_previous" as const,
        windows: [],
        errors: [],
        source: "oauth" as const,
      });
    const service = createUsageTrackingService({
      logger,
      dependencies: {
        pollClaudeUsage,
        pollCodexUsage: vi.fn(async () => ({ windows: [], errors: [] })),
      },
    });

    await service.poll({ reason: "user" });
    const staleError = await service.poll({ reason: "remote" });
    const refreshed = await service.poll({ reason: "remote" });

    expect(staleError.providerStatus?.claude?.state).toBe("unauthed");
    expect(refreshed.providerStatus?.claude).toMatchObject({
      state: "stale",
      lastSuccessAt: expect.any(String),
    });
    expect(refreshed.providerStatus?.claude?.message).toBeUndefined();
    expect(refreshed.windows.filter((window) => window.provider === "claude")).toHaveLength(1);
    expect(refreshed.errors).toEqual([]);

    service.dispose();
  });

  it("preserves a genuine Claude auth error while automatic polling is backed off", async () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date("2026-07-17T12:00:00.000Z"));
    const logger = createLogger();
    const pollClaudeUsage = vi
      .fn()
      .mockResolvedValueOnce({
        windows: [],
        errors: ["claude: API returned 401"],
        errorKind: "auth" as const,
        source: "oauth" as const,
      })
      .mockResolvedValueOnce({
        disposition: "preserve_previous" as const,
        windows: [],
        errors: [],
        source: "oauth" as const,
      });
    const service = createUsageTrackingService({
      logger,
      dependencies: {
        pollClaudeUsage,
        pollCodexUsage: vi.fn(async () => ({ windows: [], errors: [] })),
      },
    });

    const failed = await service.poll({ reason: "user" });
    const backedOff = await service.poll({ reason: "automatic" });
    vi.advanceTimersByTime(61_000);
    const nonInteractive = await service.poll({ reason: "automatic" });

    expect(failed.providerStatus?.claude?.state).toBe("unauthed");
    expect(backedOff.providerStatus?.claude).toEqual(failed.providerStatus?.claude);
    expect(nonInteractive.providerStatus?.claude).toEqual(failed.providerStatus?.claude);
    expect(pollClaudeUsage).toHaveBeenCalledTimes(2);

    service.dispose();
    vi.useRealTimers();
  });

  it("attaches per-window pacing for both the 5-hour and weekly windows", async () => {
    const logger = createLogger();
    const fiveHourMs = 2 * 60 * 60 * 1000; // 60% of the 5h window elapsed
    const weeklyMs = 3 * 24 * 60 * 60 * 1000;
    const service = createUsageTrackingService({
      logger,
      dependencies: {
        pollClaudeUsage: vi.fn(async () => ({
          windows: [
            { provider: "claude" as const, windowType: "five_hour" as const, percentUsed: 80, resetsAt: futureIso(fiveHourMs), resetsInMs: fiveHourMs },
            { provider: "claude" as const, windowType: "weekly" as const, percentUsed: 8, resetsAt: futureIso(weeklyMs), resetsInMs: weeklyMs },
          ],
          extraUsage: null,
          errors: [],
        })),
        pollCodexUsage: vi.fn(async () => ({ windows: [], errors: [] })),
      },
    });

    const snap = await service.poll();
    const five = snap.windows.find((w) => w.windowType === "five_hour");
    const weekly = snap.windows.find((w) => w.windowType === "weekly");
    expect(five?.pacing).toBeDefined();
    expect(weekly?.pacing).toBeDefined();
    // 80% used with only ~60% of the 5h window elapsed → burning ahead of pace.
    expect(five?.pacing?.deltaPercent ?? 0).toBeGreaterThan(0);

    service.dispose();
  });
});

describe("fetchJsonWithRetry", () => {
  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it("retries a transient 5xx and then succeeds", async () => {
    const fetchMock = vi
      .fn()
      .mockResolvedValueOnce({ ok: false, status: 503, json: async () => ({}) })
      .mockResolvedValueOnce({ ok: true, status: 200, json: async () => ({ five_hour: { percent_used: 5 } }) });
    vi.stubGlobal("fetch", fetchMock);

    const res = await fetchJsonWithRetry("https://example.test/usage", {}, { attempts: 2, backoffMs: 0 });
    expect(res.ok).toBe(true);
    expect(res.status).toBe(200);
    expect(fetchMock).toHaveBeenCalledTimes(2);
  });

  it("retries a network/timeout abort and then succeeds", async () => {
    const fetchMock = vi
      .fn()
      .mockRejectedValueOnce(new Error("The operation was aborted"))
      .mockResolvedValueOnce({ ok: true, status: 200, json: async () => ({}) });
    vi.stubGlobal("fetch", fetchMock);

    const res = await fetchJsonWithRetry("https://example.test/usage", {}, { attempts: 2, backoffMs: 0 });
    expect(res.ok).toBe(true);
    expect(fetchMock).toHaveBeenCalledTimes(2);
  });

  it("does NOT retry a 429 — backs off instead of amplifying the throttle", async () => {
    const fetchMock = vi.fn().mockResolvedValue({ ok: false, status: 429, json: async () => ({}) });
    vi.stubGlobal("fetch", fetchMock);

    const res = await fetchJsonWithRetry("https://example.test/usage", {}, { attempts: 2, backoffMs: 0 });
    expect(res.status).toBe(429);
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });

  it("preserves Retry-After metadata for provider backoff", async () => {
    const fetchMock = vi.fn().mockResolvedValue({
      ok: false,
      status: 429,
      headers: { get: (name: string) => name.toLowerCase() === "retry-after" ? "120" : null },
      json: async () => ({}),
    });
    vi.stubGlobal("fetch", fetchMock);

    const res = await fetchJsonWithRetry("https://example.test/usage", {}, { attempts: 2, backoffMs: 0 });
    expect(res.retryAfterMs).toBe(120_000);
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });

  it("does not retry a 429 with an empty or non-JSON body", async () => {
    const fetchMock = vi.fn().mockResolvedValue({
      ok: false,
      status: 429,
      json: async () => {
        throw new SyntaxError("Unexpected end of JSON input");
      },
    });
    vi.stubGlobal("fetch", fetchMock);

    const res = await fetchJsonWithRetry("https://example.test/usage", {}, { attempts: 2, backoffMs: 0 });
    expect(res).toEqual({ ok: false, status: 429, data: null });
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });

  it("does not retry a 409 conflict", async () => {
    const fetchMock = vi.fn().mockResolvedValue({ ok: false, status: 409, json: async () => ({}) });
    vi.stubGlobal("fetch", fetchMock);

    const res = await fetchJsonWithRetry("https://example.test/usage", {}, { attempts: 2, backoffMs: 0 });
    expect(res.status).toBe(409);
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });

  it("does not retry a non-transient 401 (defers to the refresh path)", async () => {
    const fetchMock = vi.fn().mockResolvedValue({ ok: false, status: 401, json: async () => ({}) });
    vi.stubGlobal("fetch", fetchMock);

    const res = await fetchJsonWithRetry("https://example.test/usage", {}, { attempts: 2, backoffMs: 0 });
    expect(res.status).toBe(401);
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });
});

describe("ADE database usage aggregation", () => {
  const roots: string[] = [];
  const databases: AdeDb[] = [];

  afterEach(() => {
    for (const db of databases.splice(0)) db.close();
    for (const root of roots.splice(0)) fs.rmSync(root, { recursive: true, force: true });
  });

  async function createStatsDb(): Promise<AdeDb> {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), "ade-usage-stats-"));
    roots.push(root);
    const db = await openFreshKvDb(path.join(root, "ade.db"), createLogger());
    databases.push(db);
    db.run(
      `insert into projects(id, root_path, display_name, default_base_ref, created_at, last_opened_at)
       values (?, ?, ?, ?, ?, ?)`,
      ["project-1", root, "ADE", "main", "2026-07-01T00:00:00.000Z", "2026-07-09T00:00:00.000Z"],
    );
    db.run(
      `insert into lanes(
         id, project_id, name, lane_type, base_ref, branch_ref, worktree_path,
         is_edit_protected, status, created_at
       ) values (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      ["lane-1", "project-1", "Stats", "worktree", "main", "ade-109", root, 0, "active", "2026-07-08T10:00:00.000Z"],
    );
    // A chat copied from T3 Code keeps its old dates and is never use of DAEX.
    db.run(
      `insert into terminal_sessions(id, lane_id, title, status, started_at, ended_at, tool_type, chat_session_id, transcript_path)
       values ('t3-copy', 'lane-1', 'Copy', 'completed', '2026-02-01T10:00:00.000Z', '2026-07-05T10:00:00.000Z', 't3-chat', 't3-copy', '/tmp/copy.jsonl')`,
    );
    return db;
  }

  /**
   * Deleting a lane cascades away its `lanes`, session, delta and `operations`
   * rows, so every one of these counts used to fall when a user tidied up —
   * "lifetime" figures that were really survivor figures. The tombstone is the
   * only surviving record, and until this it was written and never read.
   */
  function insertTombstone(db: AdeDb, overrides: Record<string, unknown> = {}): void {
    const row = {
      project_id: "project-1",
      lane_id: "lane-gone",
      created_day: "2026-07-06",
      deleted_day: "2026-07-08",
      lanes_created: 1,
      chat_sessions: 3,
      terminal_sessions: 2,
      files_changed: 11,
      insertions: 120,
      deletions: 30,
      commits_created: 4,
      push_operations: 2,
      pr_landings: 1,
      artifacts_captured: 5,
      longest_session_ms: 900_000,
      first_active_day: "2026-07-06",
      last_active_day: "2026-07-07",
      ...overrides,
    };
    const columns = Object.keys(row);
    db.run(
      `insert into lane_usage_tombstones(${columns.join(", ")}, active_day_bits)
       values (${columns.map(() => "?").join(", ")}, ?)`,
      [
        ...columns.map((column) => (row as Record<string, string | number>)[column]!),
        encodeActiveDayBits([
          String(row.first_active_day),
          String(row.last_active_day),
        ]).bits,
      ],
    );
  }

  it("does not count an absorbed duplicate as a deletion", async () => {
    // The create/recover race folds a duplicate lane row onto its keeper and
    // writes a tombstone with `lanes_created: 0` — it was never a lane the user
    // made, and it was never one they deleted either. Counting it on only one
    // side read as "1 created / 2 deleted" for a single real lane.
    const db = await createStatsDb();
    insertTombstone(db);
    insertTombstone(db, {
      lane_id: "lane-absorbed",
      lanes_created: 0,
      chat_sessions: 0,
      terminal_sessions: 0,
      files_changed: 0,
      insertions: 0,
      deletions: 0,
      commits_created: 0,
      push_operations: 0,
      pr_landings: 0,
      artifacts_captured: 0,
      longest_session_ms: 0,
    });

    const stats = collectAdeDatabaseUsageStats(db, { since: null, until: "2026-07-09T23:59:59.999Z" });

    // The real delete still counts; the absorb is invisible on both sides.
    expect(stats?.summary.lanesDeleted).toBe(1);
    expect(stats?.summary.lanesCreated).toBe(2);
    // Only what the tombstones hold: the copied chat adds nothing.
    expect(stats?.summary).toMatchObject({ chatSessions: 3, longestSessionMs: 900_000, activeDays: 2 });
    expect(collectDatabaseActivityDays(db, null)?.days).toEqual({ "2026-07-07": [3, 2, 4, 1] });
  });

  it("counts a fresh delete once when the operations row and the tombstone both survive", async () => {
    const db = await createStatsDb();
    insertTombstone(db);
    // `lane_delete` operations rows are written with a null `lane_id`, so the
    // lane cleanup's `delete from operations where lane_id = ?` leaves them
    // behind — for 60 days both this row and the tombstone describe the very
    // same delete. Summing them reported 2 in the Activity breakdown while the
    // summary, which reconciles, still said 1.
    db.run(
      `insert into operations(id, project_id, lane_id, kind, started_at, ended_at, status)
       values (?, ?, ?, ?, ?, ?, ?)`,
      ["op-delete", "project-1", null, "lane_delete", "2026-07-08T12:00:00.000Z", "2026-07-08T12:00:01.000Z", "succeeded"],
    );

    const stats = collectAdeDatabaseUsageStats(db, { since: null, until: "2026-07-09T23:59:59.999Z" });

    expect(stats?.summary.lanesDeleted).toBe(1);
    expect(stats?.activities?.find((activity) => activity.kind === "lanes.delete")?.count).toBe(1);
  });
});

// ── Provider accounts ("instances") ──────────────────────────────

describe("per-account quota attribution", () => {
  const logger = createLogger();
  let tempHome: string;
  let workHome: string;
  let restoreHomedir: () => void;
  let restoreClaudeConfigDir: () => void;

  /** One local account, in the shape the poller consumes. */
  type TestInstance = {
    id: string;
    label: string;
    accentColor?: string;
    configHome: string;
    isDefault: boolean;
    signedIn?: boolean;
  };

  function writeJson(file: string, body: unknown): void {
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, JSON.stringify(body), "utf8");
  }

  function writeClaudeAccount(home: string, email: string): void {
    writeJson(path.join(home, ".claude.json"), { oauthAccount: { emailAddress: email } });
  }

  function writeClaudeCredentials(configHome: string, accessToken: string): void {
    writeJson(path.join(configHome, ".credentials.json"), {
      claudeAiOauth: { accessToken, expiresAt: Date.now() + 8 * 60 * 60_000 },
    });
  }

  /**
   * The ledger-scanner stubs every service in this block needs.
   *
   * One factory instead of the nine-entry bag inlined per test: a scanner added
   * to the service should not require remembering which tests forgot it.
   */
  function scannerStubs() {
    return {
      scanClaudeLogs: vi.fn(async () => [] as never[]),
      scanCodexLogs: vi.fn(async () => [] as never[]),
      scanCursorLogs: vi.fn(async () => [] as never[]),
      scanCursorAgentLogs: vi.fn(async () => [] as never[]),
      scanOpenClawLogs: vi.fn(async () => [] as never[]),
      scanOpenCodeLogs: vi.fn(async () => [] as never[]),
      scanDroidLogs: vi.fn(async () => [] as never[]),
      scanCopilotLogs: vi.fn(async () => [] as never[]),
      scanGeminiLogs: vi.fn(async () => [] as never[]),
    };
  }

  function claudeUsageBody(fiveHourPercent: number) {
    return {
      five_hour: { utilization: fiveHourPercent, resets_at: "2099-03-14T02:00:00+00:00" },
      seven_day: { utilization: 5, resets_at: "2099-03-20T03:00:00+00:00" },
    };
  }

  function defaultInstance(): TestInstance {
    return { id: "claude", label: "Default", configHome: path.join(tempHome, ".claude"), isDefault: true };
  }

  function workInstance(): TestInstance {
    return { id: "work", label: "Work", accentColor: "#112233", configHome: workHome, isDefault: false };
  }

  beforeEach(() => {
    tempHome = fs.mkdtempSync(path.join(os.tmpdir(), "ade-usage-accounts-"));
    workHome = path.join(tempHome, "provider-homes", "claude", "work");
    fs.mkdirSync(workHome, { recursive: true });
    const spy = vi.spyOn(os, "homedir").mockReturnValue(tempHome);
    restoreHomedir = () => spy.mockRestore();
    // The shared vitest setup pins CLAUDE_CONFIG_DIR at a fixed temp directory;
    // point it at this test's home so the default account's `.claude.json` is
    // the one the identity reader finds.
    const previousConfigDir = process.env.CLAUDE_CONFIG_DIR;
    process.env.CLAUDE_CONFIG_DIR = path.join(tempHome, ".claude");
    restoreClaudeConfigDir = () => {
      if (previousConfigDir === undefined) delete process.env.CLAUDE_CONFIG_DIR;
      else process.env.CLAUDE_CONFIG_DIR = previousConfigDir;
    };
    clearProviderAccountCache();
    clearClaudeCredentialCache();
  });

  afterEach(() => {
    restoreHomedir();
    restoreClaudeConfigDir();
    clearProviderAccountCache();
    clearClaudeCredentialCache();
    vi.unstubAllGlobals();
    fs.rmSync(tempHome, { recursive: true, force: true });
  });

  it("polls each Claude account from its own config home and attributes its windows", async () => {
    writeClaudeCredentials(path.join(tempHome, ".claude"), "default-token");
    writeClaudeCredentials(workHome, "work-token");
    const seen: string[] = [];
    vi.stubGlobal("fetch", vi.fn(async (_url: string, init: { headers: Record<string, string> }) => {
      const token = init.headers.Authorization.replace("Bearer ", "");
      seen.push(token);
      return {
        ok: true,
        status: 200,
        headers: { get: () => null },
        json: async () => claudeUsageBody(token === "work-token" ? 60 : 20),
      };
    }));

    const result = await _testing.pollClaudeUsage(
      logger as never,
      { reason: "automatic" },
      [defaultInstance(), workInstance()],
    );

    expect(seen.sort()).toEqual(["default-token", "work-token"]);
    expect(result.errors).toEqual([]);
    const byAccount = new Map(result.windows
      .filter((window) => window.windowType === "five_hour")
      .map((window) => [window.accountId, window.percentUsed]));
    expect(byAccount.get("claude:claude")).toBe(20);
    expect(byAccount.get("claude:work")).toBe(60);
  });

  it("polls a promoted secondary default from its own config home", async () => {
    writeClaudeCredentials(path.join(tempHome, ".claude"), "default-token");
    writeClaudeCredentials(workHome, "work-token");
    const seen: string[] = [];
    vi.stubGlobal("fetch", vi.fn(async (_url: string, init: { headers: Record<string, string> }) => {
      const token = init.headers.Authorization.replace("Bearer ", "");
      seen.push(token);
      return {
        ok: true,
        status: 200,
        headers: { get: () => null },
        json: async () => claudeUsageBody(token === "work-token" ? 60 : 20),
      };
    }));

    const result = await _testing.pollClaudeUsage(
      logger as never,
      { reason: "automatic" },
      [
        { ...defaultInstance(), isDefault: false },
        { ...workInstance(), isDefault: true },
      ],
    );

    expect(seen.sort()).toEqual(["default-token", "work-token"]);
    const byAccount = new Map(result.windows
      .filter((window) => window.windowType === "five_hour")
      .map((window) => [window.accountId, window.percentUsed]));
    expect(byAccount.get("claude:claude")).toBe(20);
    expect(byAccount.get("claude:work")).toBe(60);
  });

  it("stamps every account row from its own home when a secondary holds the default", async () => {
    // The machine's own login lives beside the home directory; the second
    // account's lives inside its config home.
    writeClaudeAccount(path.join(tempHome, ".claude"), "machine@example.com");
    writeJson(path.join(workHome, ".claude.json"), {
      oauthAccount: { emailAddress: "work@example.com" },
    });
    const providerStatus = {
      claude: { state: "ok", updatedAt: "2099-03-14T01:00:00.000Z" },
    };

    const { accounts, defaultAccountIdByProvider } = await _testing.stampProviderAccounts(
      providerStatus as never,
      "Mac",
      new Set<string>(),
      () => [
        { ...defaultInstance(), isDefault: false },
        { ...workInstance(), isDefault: true },
      ],
    );

    const byId = new Map(accounts.map((account) => [account.id, account]));
    // Promoting the second account moves the default pointer, not the identity:
    // its row must never carry the machine login's address.
    expect(byId.get("claude:work")?.email).toBe("work@example.com");
    // …and the base row must still read the machine login, which a scoped
    // config home would report as signed out.
    expect(byId.get("claude:claude")?.email).toBe("machine@example.com");
    expect(defaultAccountIdByProvider.get("claude")).toBe("claude:work");
    // The single provider line describes whichever account is the default.
    expect((providerStatus.claude as { accountEmail?: string }).accountEmail)
      .toBe("work@example.com");
  });

  it("lets an account with no login contribute nothing rather than an error", async () => {
    writeClaudeCredentials(path.join(tempHome, ".claude"), "default-token");
    vi.stubGlobal("fetch", vi.fn(async () => ({
      ok: true,
      status: 200,
      headers: { get: () => null },
      json: async () => claudeUsageBody(20),
    })));

    const result = await _testing.pollClaudeUsage(
      logger as never,
      { reason: "automatic" },
      [defaultInstance(), workInstance()],
    );

    expect(result.errors).toEqual([]);
    expect(result.windows.every((window) => window.accountId === "claude:claude")).toBe(true);
  });

  it("does not resend a Claude token the usage API rejected, and reads the CLI's replacement", async () => {
    const credentials = (accessToken: string) => ({
      claudeAiOauth: { accessToken, refreshToken: "refresh", expiresAt: Date.now() + 60 * 60_000 },
    });
    writeJson(path.join(workHome, ".credentials.json"), credentials("rejected"));
    vi.stubEnv("CLAUDE_CODE_EXECUTABLE_PATH", "/fake/claude");
    const sent: string[] = [];
    vi.stubGlobal("fetch", vi.fn(async (_url: string, init: { headers: Record<string, string> }) => {
      const token = init.headers.Authorization.replace("Bearer ", "");
      sent.push(token);
      return token === "rejected"
        ? { ok: false, status: 401, headers: { get: () => null }, json: async () => ({}) }
        : { ok: true, status: 200, headers: { get: () => null }, json: async () => claudeUsageBody(40) };
    }));
    // The CLI cannot refresh it this time.
    mockState.ptySpawn.mockImplementation(() => {
      throw new Error("claude is not installed");
    });
    const poll = () => _testing.pollClaudeUsage(logger as never, { reason: "automatic" }, [workInstance()]);

    const first = await poll();
    expect(sent).toEqual(["rejected"]);
    expect(mockState.ptySpawn).toHaveBeenCalledTimes(1);
    expect(first.errors).toEqual(["claude: API returned 401"]);

    // The same token is answered locally, with the same error.
    const second = await poll();
    expect(sent).toEqual(["rejected"]);
    expect(second.errors).toEqual(["claude: API returned 401"]);

    // A new token in the login is read and sent.
    writeJson(path.join(workHome, ".credentials.json"), credentials("renewed"));
    const third = await poll();
    expect(sent).toEqual(["rejected", "renewed"]);
    expect(third.windows.find((window) => window.windowType === "five_hour")?.percentUsed).toBe(40);
    vi.unstubAllEnvs();
  });

  it("keeps signed_out across usage polls with a locally readable but revoked token until a live poll succeeds", async () => {
    vi.stubEnv("ADE_USAGE_FORCE_POLL", "1");
    writeClaudeAccount(workHome, "work@example.com");
    const credentials = (token: string) => ({
      claudeAiOauth: {
        accessToken: token,
        expiresAt: Date.now() + 60 * 60_000,
      },
    });
    writeJson(path.join(workHome, ".credentials.json"), credentials("revoked"));
    const sent: string[] = [];
    vi.stubGlobal("fetch", vi.fn(async (_url: string, init: { headers: Record<string, string> }) => {
      const token = init.headers.Authorization.replace("Bearer ", "");
      sent.push(token);
      return token === "revoked"
        ? { ok: false, status: 401, headers: { get: () => null }, json: async () => ({}) }
        : { ok: true, status: 200, headers: { get: () => null }, json: async () => claudeUsageBody(35) };
    }));
    mockState.ptySpawn.mockImplementation(() => {
      throw new Error("claude is not installed");
    });

    const work: ProviderInstance = {
      ...workInstance(),
      provider: "claude",
      createdAt: "2026-01-01T00:00:00.000Z",
      signedIn: true,
      account: { email: "work@example.com" },
    };
    const service = createUsageTrackingService({
      logger: logger as never,
      dependencies: {
        pollCodexUsage: vi.fn(async () => ({ windows: [] as never[], errors: [] as never[] })),
        scanClaudeLogs: vi.fn(async () => [] as never[]),
        scanCodexLogs: vi.fn(async () => [] as never[]),
        scanCursorLogs: vi.fn(async () => [] as never[]),
        scanCursorAgentLogs: vi.fn(async () => [] as never[]),
        scanOpenClawLogs: vi.fn(async () => [] as never[]),
        scanOpenCodeLogs: vi.fn(async () => [] as never[]),
        scanDroidLogs: vi.fn(async () => [] as never[]),
        scanCopilotLogs: vi.fn(async () => [] as never[]),
        scanGeminiLogs: vi.fn(async () => [] as never[]),
        listProviderInstances: (provider) => (provider === "claude" ? [work] : []),
        providerInstanceStore: {
          getProviderSettings: (provider: string) => ({
            smartBalance: provider === "claude",
            autoStartWindows: false,
          }),
          list: (provider?: string) => (provider === "claude" ? [work] : []),
        },
        pollClaudeUsage: (ctx) => _testing.pollClaudeUsage(logger as never, ctx, [work]),
      },
    });
    try {
      reportProviderAccountAuthFailure("claude", "work");
      await service.forceRefresh({ allowInteractiveAuth: false });

      // Local credentials read returned "ok" and HTTP returned 401 — signed_out MUST persist.
      let snap = service.getUsageSnapshot();
      expect(sent).toEqual(["revoked"]);
      expect(snap.accounts?.find((a) => a.id === "claude:work")?.login).toBe("signed_out");

      // Once a fresh valid token returns HTTP 200 with windows, signed_out clears to "ok".
      writeJson(path.join(workHome, ".credentials.json"), credentials("renewed"));
      await service.forceRefresh({ allowInteractiveAuth: false });
      snap = service.getUsageSnapshot();
      expect(sent).toEqual(["revoked", "renewed"]);
      expect(snap.accounts?.find((a) => a.id === "claude:work")?.login).toBe("ok");
      expect(snap.windows.find((w) => w.accountId === "claude:work" && w.windowType === "five_hour")?.percentUsed).toBe(35);
    } finally {
      _testing.resetAccountRateLimitsForTest();
      service.dispose();
      vi.unstubAllEnvs();
    }
  });

  it("never turns usage exhaustion (429), a locked Keychain, or a failed Keychain secret read into a confirmed signed_out or unauthed state", async () => {
    vi.stubEnv("ADE_USAGE_FORCE_POLL", "1");
    vi.stubEnv("CLAUDE_CODE_EXECUTABLE_PATH", "/fake/claude");
    writeClaudeAccount(workHome, "work@example.com");
    const realPlatform = process.platform;
    const work: ProviderInstance = {
      ...workInstance(),
      provider: "claude",
      createdAt: "2026-01-01T00:00:00.000Z",
      signedIn: true,
      account: { email: "work@example.com" },
    };
    const makeService = (instances: ProviderInstance[]) => createUsageTrackingService({
      logger: logger as never,
      dependencies: {
        pollCodexUsage: vi.fn(async () => ({ windows: [] as never[], errors: [] as never[] })),
        scanClaudeLogs: vi.fn(async () => [] as never[]),
        scanCodexLogs: vi.fn(async () => [] as never[]),
        scanCursorLogs: vi.fn(async () => [] as never[]),
        scanCursorAgentLogs: vi.fn(async () => [] as never[]),
        scanOpenClawLogs: vi.fn(async () => [] as never[]),
        scanOpenCodeLogs: vi.fn(async () => [] as never[]),
        scanDroidLogs: vi.fn(async () => [] as never[]),
        scanCopilotLogs: vi.fn(async () => [] as never[]),
        scanGeminiLogs: vi.fn(async () => [] as never[]),
        listProviderInstances: (provider) => (provider === "claude" ? instances : []),
        providerInstanceStore: {
          getProviderSettings: (provider: string) => ({
            smartBalance: provider === "claude",
            autoStartWindows: false,
          }),
          list: (provider?: string) => (provider === "claude" ? instances : []),
        },
        pollClaudeUsage: (ctx) => _testing.pollClaudeUsage(logger as never, ctx, instances),
      },
    });
    const services: Array<ReturnType<typeof makeService>> = [];
    try {
      // 1. Usage exhaustion / rate limit (HTTP 429) on its own service instance:
      // stays ok with rate-limit notice, never signed_out.
      writeJson(path.join(workHome, ".credentials.json"), {
        claudeAiOauth: { accessToken: "valid-token", expiresAt: Date.now() + 60 * 60_000 },
      });
      let usageFetchCalls = 0;
      vi.stubGlobal("fetch", vi.fn(async (url: string) => {
        if (url.endsWith("/api/oauth/usage")) usageFetchCalls += 1;
        return {
          ok: false,
          status: 429,
          headers: { get: () => "120" },
          json: async () => ({}),
        };
      }));
      const rateLimitService = makeService([work]);
      services.push(rateLimitService);
      await rateLimitService.forceRefresh({ allowInteractiveAuth: false });
      expect(usageFetchCalls).toBe(1);
      let snap = rateLimitService.getUsageSnapshot();
      expect(snap.accounts?.find((a) => a.id === "claude:work")?.login).toBe("ok");
      expect(snap.accounts?.find((a) => a.id === "claude:work")?.notice?.message).toBe("Rate-limited");
      expect(snap.balanceIssues ?? []).toEqual([]);

      // 2. Locked macOS Keychain (metadata exits 0, SecKeychainGetStatus reports "locked")
      // on a fresh service instance with no preceding provider backoff: CLI fails with auth,
      // attribute + unlock probe run, and neither signed_out nor unauthed is recorded.
      _testing.resetAccountRateLimitsForTest();
      clearClaudeCredentialCache();
      Object.defineProperty(process, "platform", { value: "darwin" });
      mockState.securityExitCode = 0;
      mockState.securitySecretExitCode = null;
      mockState.keychainUnlockState = "locked";
      mockState.securityCalls = [];
      mockState.osascriptCalls = 0;
      writeJson(path.join(workHome, ".credentials.json"), {
        claudeAiOauth: { accessToken: "expired-token", refreshToken: "ref", expiresAt: Date.now() - 60_000 },
      });
      mockState.ptySpawn.mockReset();
      mockState.ptySpawn.mockImplementation(() => {
        throw new Error("Claude CLI sign-in is required.");
      });
      const lockedService = makeService([work]);
      services.push(lockedService);
      await lockedService.forceRefresh({ allowInteractiveAuth: true });
      expect(mockState.ptySpawn).toHaveBeenCalledTimes(1);
      expect(mockState.securityCalls.some((argv) => !argv.includes("-w"))).toBe(true);
      expect(mockState.osascriptCalls).toBeGreaterThanOrEqual(1);
      snap = lockedService.getUsageSnapshot();
      expect(snap.accounts?.find((a) => a.id === "claude:work")?.login).not.toBe("signed_out");
      expect(snap.providerStatus?.claude?.state).not.toBe("unauthed");
      expect(snap.balanceIssues ?? []).toEqual([]);

      // 3. Attributes-readable & unlocked Keychain whose secret read (-w) fails (exit 36)
      // while a stale expired `.credentials.json` exists: CLI auth error must NOT mark signed_out
      // or publish `unauthed`.
      _testing.resetAccountRateLimitsForTest();
      clearClaudeCredentialCache();
      mockState.securityExitCode = 0;
      mockState.securitySecretExitCode = 36;
      mockState.keychainUnlockState = "unlocked";
      mockState.ptySpawn.mockReset();
      mockState.ptySpawn.mockImplementation(() => {
        throw new Error("Claude CLI sign-in is required.");
      });
      const secretFailService = makeService([work]);
      services.push(secretFailService);
      await secretFailService.forceRefresh({ allowInteractiveAuth: true });
      expect(mockState.ptySpawn).toHaveBeenCalledTimes(1);
      snap = secretFailService.getUsageSnapshot();
      expect(snap.accounts?.find((a) => a.id === "claude:work")?.login).not.toBe("signed_out");
      expect(snap.providerStatus?.claude?.state).not.toBe("unauthed");
      expect(snap.balanceIssues ?? []).toEqual([]);

      // 4. Default account with unreadable Keychain and no file login on user refresh:
      // even a raw CLI `authentication error` message must stay inconclusive instead
      // of publishing `unauthed` via buildProviderWindows text matching.
      _testing.resetAccountRateLimitsForTest();
      clearClaudeCredentialCache();
      mockState.securityExitCode = 36;
      mockState.securitySecretExitCode = 36;
      mockState.ptySpawn.mockReset();
      mockState.ptySpawn.mockImplementation(() => {
        throw new Error("authentication error: please run /login");
      });
      const def: ProviderInstance = {
        ...defaultInstance(),
        provider: "claude",
        createdAt: "2026-01-01T00:00:00.000Z",
        signedIn: true,
        account: { email: "default@example.com" },
      };
      const unreadableDefaultService = makeService([def]);
      services.push(unreadableDefaultService);
      await unreadableDefaultService.forceRefresh({ allowInteractiveAuth: true });
      expect(mockState.ptySpawn).toHaveBeenCalledTimes(1);
      snap = unreadableDefaultService.getUsageSnapshot();
      expect(snap.accounts?.find((a) => a.id === "claude:claude")?.login).not.toBe("signed_out");
      expect(snap.providerStatus?.claude?.state).not.toBe("unauthed");
      expect(snap.balanceIssues ?? []).toEqual([]);

      // 5. Cached file-fallback provenance: first read fails Keychain secret (-w exit 36)
      // and caches a file token on a 429 poll; a second poll hits the cache, gets HTTP 401
      // and CLI `authentication error` while Keychain attributes/unlock look healthy — must
      // STILL preserve `keychainFailed` and avoid both `signed_out` and `unauthed`.
      _testing.resetAccountRateLimitsForTest();
      clearClaudeCredentialCache();
      mockState.securityExitCode = 0;
      mockState.securitySecretExitCode = 36;
      mockState.keychainUnlockState = "unlocked";
      writeJson(path.join(workHome, ".credentials.json"), {
        claudeAiOauth: { accessToken: "cached-file-token", refreshToken: "ref", expiresAt: Date.now() + 60 * 60_000 },
      });
      let phase5Attempt = 0;
      vi.stubGlobal("fetch", vi.fn(async (url: string) => {
        if (url.endsWith("/api/oauth/usage")) phase5Attempt += 1;
        return {
          ok: false,
          status: phase5Attempt === 1 ? 429 : 401,
          headers: { get: () => (phase5Attempt === 1 ? "120" : null) },
          json: async () => ({}),
        };
      }));
      mockState.ptySpawn.mockReset();
      mockState.ptySpawn.mockImplementation(() => {
        throw new Error("authentication error: please run /login");
      });
      const firstFallbackService = makeService([work]);
      services.push(firstFallbackService);
      await firstFallbackService.forceRefresh({ allowInteractiveAuth: false });
      expect(phase5Attempt).toBe(1);
      // Cooldown elapses while the module-level credential cache stays warm (no Keychain re-read);
      // second poll hits the cached file fallback and receives HTTP 401 + CLI authentication error.
      _testing.resetAccountRateLimitsForTest();
      const secretReadsBeforeCacheHit = mockState.securityCalls.filter((argv) => argv.includes("-w")).length;
      const cachedFallbackService = makeService([work]);
      services.push(cachedFallbackService);
      await cachedFallbackService.forceRefresh({ allowInteractiveAuth: true });
      expect(phase5Attempt).toBe(2);
      expect(mockState.securityCalls.filter((argv) => argv.includes("-w")).length).toBe(secretReadsBeforeCacheHit);
      expect(mockState.ptySpawn).toHaveBeenCalledTimes(1);
      snap = cachedFallbackService.getUsageSnapshot();
      expect(snap.accounts?.find((a) => a.id === "claude:work")?.login).not.toBe("signed_out");
      expect(snap.providerStatus?.claude?.state).not.toBe("unauthed");
      expect(snap.balanceIssues ?? []).toEqual([]);

      // 6. Genuine auth failure (Keychain readable & item absent) with raw CLI `authentication error`
      // MUST still classify as `signed_out` and `unauthed`.
      _testing.resetAccountRateLimitsForTest();
      clearClaudeCredentialCache();
      mockState.securityExitCode = 44;
      mockState.securitySecretExitCode = 44;
      writeJson(path.join(workHome, ".credentials.json"), {
        claudeAiOauth: { accessToken: "expired-genuine", refreshToken: "ref", expiresAt: Date.now() - 60_000 },
      });
      mockState.ptySpawn.mockReset();
      mockState.ptySpawn.mockImplementation(() => {
        throw new Error("authentication error: please run /login");
      });
      const genuineAuthFailService = makeService([work]);
      services.push(genuineAuthFailService);
      await genuineAuthFailService.forceRefresh({ allowInteractiveAuth: true });
      expect(mockState.ptySpawn).toHaveBeenCalledTimes(1);
      snap = genuineAuthFailService.getUsageSnapshot();
      expect(snap.accounts?.find((a) => a.id === "claude:work")?.login).toBe("signed_out");
      expect(snap.providerStatus?.claude?.state).toBe("unauthed");

      // 7. Confirmed Codex HTTP 401 with an unavailable CLI RPC fallback MUST still
      // preserve `errorKind: "auth"` and publish `unauthed` (reconnect prompt).
      // Use a non-base instance ID so `scopedConfigHome` actually reads `codexHome/auth.json`.
      const codexHome = path.join(tempHome, "codex-auth-401");
      fs.mkdirSync(codexHome, { recursive: true });
      writeJson(path.join(codexHome, "auth.json"), {
        tokens: { access_token: "revoked-codex-token" },
      });
      mockState.resolveCodexExecutable.mockReset();
      mockState.resolveCodexExecutable.mockReturnValue(null);
      const codexAuthHeaders: string[] = [];
      vi.stubGlobal("fetch", vi.fn(async (_url: string, init?: { headers?: Record<string, string> }) => {
        const auth = init?.headers?.Authorization ?? init?.headers?.authorization ?? "";
        codexAuthHeaders.push(auth);
        return {
          ok: false,
          status: 401,
          headers: { get: () => null },
          json: async () => ({}),
        };
      }));
      const codexInst = { id: "codex-work", label: "Codex Work", configHome: codexHome, isDefault: true };
      const codexPoll = await _testing.pollCodexUsage(logger as never, { reason: "user" }, [codexInst]);
      expect(codexAuthHeaders).toContain("Bearer revoked-codex-token");
      expect(mockState.resolveCodexExecutable).toHaveBeenCalled();
      expect(codexPoll.source).toBe("cli");
      expect(codexPoll.errors).toContain("codex: API returned 401");
      expect(codexPoll.errorKind).toBe("auth");
      const codexBuilt = buildProviderWindows(
        "codex",
        codexPoll.windows,
        codexPoll.errors,
        [],
        null,
        new Date().toISOString(),
        { source: codexPoll.source, errorKind: codexPoll.errorKind },
      );
      expect(codexBuilt.status.state).toBe("unauthed");

      // 8. Warm background-cached file token (default account, `keychainFailed` unset)
      // followed by user refresh HTTP 401 + CLI auth error when Keychain attributes exist
      // and Keychain is unlocked, BUT secret `-w` read fails (exit 36): must stay inconclusive.
      _testing.resetAccountRateLimitsForTest();
      clearClaudeCredentialCache();
      mockState.securityExitCode = 0;
      mockState.securitySecretExitCode = 36;
      mockState.keychainUnlockState = "unlocked";
      mockState.securityCalls = [];
      const defaultClaudeDir = path.join(tempHome, ".claude");
      fs.mkdirSync(defaultClaudeDir, { recursive: true });
      writeJson(path.join(defaultClaudeDir, ".credentials.json"), {
        claudeAiOauth: {
          accessToken: "warm-cached-stale-file-token",
          refreshToken: "ref-warm",
          expiresAt: Date.now() + 60 * 60_000,
        },
      });
      // Seed warm cache without opening Keychain (background poll on default account).
      const warmCacheService = makeService([def]);
      services.push(warmCacheService);
      vi.stubGlobal("fetch", vi.fn(async () => ({
        ok: true,
        status: 200,
        headers: { get: () => null },
        json: async () => claudeUsageBody(10),
      })));
      await warmCacheService.forceRefresh({ allowInteractiveAuth: false });
      expect(mockState.securityCalls).toEqual([]);
      // Now user refresh hits the warm cache -> HTTP 401 -> CLI auth error -> live secret probe fails (exit 36).
      vi.stubGlobal("fetch", vi.fn(async () => ({
        ok: false,
        status: 401,
        headers: { get: () => null },
        json: async () => ({}),
      })));
      mockState.ptySpawn.mockReset();
      mockState.ptySpawn.mockImplementation(() => {
        throw new Error("authentication error: please run /login");
      });
      const unlockedUnreadableSecretService = makeService([def]);
      services.push(unlockedUnreadableSecretService);
      await unlockedUnreadableSecretService.forceRefresh({ allowInteractiveAuth: true });
      expect(mockState.securityCalls.some((argv) => argv.includes("-w"))).toBe(true);
      snap = unlockedUnreadableSecretService.getUsageSnapshot();
      const defaultAcct = snap.accounts?.find((a) => a.id === "claude:claude");
      expect(defaultAcct).toBeDefined();
      expect(defaultAcct?.login).not.toBe("signed_out");
      expect(snap.providerStatus?.claude).toMatchObject({
        state: "error",
        errorKind: "unavailable",
      });

      // 9. Confirmed CLI sign-out on an expired login MUST stay `signed_out` on subsequent
      // polls that re-read the same expired credentials (even when background refresh is on cooldown
      // or CLI times out), until a live request succeeds.
      _testing.resetAccountRateLimitsForTest();
      clearClaudeCredentialCache();
      mockState.securityExitCode = 44;
      mockState.securitySecretExitCode = 44;
      writeJson(path.join(workHome, ".credentials.json"), {
        claudeAiOauth: { accessToken: "expired-cli-signed-out", refreshToken: "ref", expiresAt: Date.now() - 60_000 },
      });
      mockState.ptySpawn.mockReset();
      mockState.ptySpawn.mockImplementation(() => {
        throw new Error("Claude CLI sign-in is required.");
      });
      const cliSignOutService = makeService([work]);
      services.push(cliSignOutService);
      await cliSignOutService.forceRefresh({ allowInteractiveAuth: true });
      expect(cliSignOutService.getUsageSnapshot().accounts?.find((a) => a.id === "claude:work")?.login).toBe("signed_out");
      // Next background poll re-reads the same expired credentials (CLI throws timeout / non-auth):
      // must NOT downgrade `signed_out` back to `expired`.
      mockState.ptySpawn.mockReset();
      mockState.ptySpawn.mockImplementation(() => {
        throw new Error("timed out");
      });
      await cliSignOutService.forceRefresh({ allowInteractiveAuth: false });
      expect(cliSignOutService.getUsageSnapshot().accounts?.find((a) => a.id === "claude:work")?.login).toBe("signed_out");
    } finally {
      Object.defineProperty(process, "platform", { value: realPlatform });
      mockState.securityExitCode = 44;
      mockState.securitySecretExitCode = null;
      mockState.keychainUnlockState = "unlocked";
      mockState.securityCalls = [];
      mockState.osascriptCalls = 0;
      mockState.onSecuritySpawn = null;
      _testing.resetAccountRateLimitsForTest();
      clearClaudeCredentialCache();
      for (const s of services) s.dispose();
      vi.unstubAllEnvs();
    }
  });

  it("prevents stale recheck reads, CLI probes, and older HTTP 401s from overwriting newer confirmed auth state", async () => {
    vi.stubEnv("ADE_USAGE_FORCE_POLL", "1");
    vi.stubEnv("CLAUDE_CODE_EXECUTABLE_PATH", "/fake/claude");
    const realPlatform = process.platform;
    writeClaudeAccount(workHome, "work@example.com");
    const work: ProviderInstance = {
      ...workInstance(),
      provider: "claude",
      createdAt: "2026-01-01T00:00:00.000Z",
      signedIn: true,
      account: { email: "work@example.com" },
    };
    const makeSvc = () => createUsageTrackingService({
      logger: logger as never,
      dependencies: {
        pollCodexUsage: vi.fn(async () => ({ windows: [] as never[], errors: [] as never[] })),
        scanClaudeLogs: vi.fn(async () => [] as never[]),
        scanCodexLogs: vi.fn(async () => [] as never[]),
        scanCursorLogs: vi.fn(async () => [] as never[]),
        scanCursorAgentLogs: vi.fn(async () => [] as never[]),
        scanOpenClawLogs: vi.fn(async () => [] as never[]),
        scanOpenCodeLogs: vi.fn(async () => [] as never[]),
        scanDroidLogs: vi.fn(async () => [] as never[]),
        scanCopilotLogs: vi.fn(async () => [] as never[]),
        scanGeminiLogs: vi.fn(async () => [] as never[]),
        listProviderInstances: (provider) => (provider === "claude" ? [work] : []),
        providerInstanceStore: {
          getProviderSettings: (provider: string) => ({
            smartBalance: provider === "claude",
            autoStartWindows: false,
          }),
          list: (provider?: string) => (provider === "claude" ? [work] : []),
        },
        pollClaudeUsage: (ctx) => _testing.pollClaudeUsage(logger as never, ctx, [work]),
      },
    });
    const services: ReturnType<typeof makeSvc>[] = [];
    try {
      Object.defineProperty(process, "platform", { value: "darwin" });
      _testing.resetAccountRateLimitsForTest();
      clearClaudeCredentialCache();

      // A. Late `recheckSignedOutLogins` read returning `expired` must NOT overwrite a live recovery
      // (`reportProviderAccountAuthRestored`) that landed while the credential read was pending.
      writeJson(path.join(workHome, ".credentials.json"), {
        claudeAiOauth: { accessToken: "old-expired", refreshToken: "ref", expiresAt: Date.now() - 60_000 },
      });
      mockState.securityExitCode = 44;
      mockState.securitySecretExitCode = 44;
      reportProviderAccountAuthFailure("claude", "work");
      const store = getMachineProviderInstanceStore();
      const origList = store.list.bind(store);
      const origGet = store.get.bind(store);
      const origSetBroken = store.setLoginBroken.bind(store);
      let brokenFlag = true;
      let onSetWorkBroken: ((broken: boolean) => void) | null = null;
      const listSpy = vi.spyOn(store, "list").mockImplementation((provider?: string) => (
        provider === "claude" ? [{ ...work, loginBroken: brokenFlag }] : origList(provider as never)
      ));
      const getSpy = vi.spyOn(store, "get").mockImplementation((id: string) => (
        id === "work" ? { ...work, loginBroken: brokenFlag } : origGet(id)
      ));
      const setBrokenSpy = vi.spyOn(store, "setLoginBroken").mockImplementation((id: string, broken: boolean) => {
        if (id === "work") {
          brokenFlag = broken;
          onSetWorkBroken?.(broken);
        } else {
          origSetBroken(id, broken);
        }
      });
      try {
        const svcA = makeSvc();
        services.push(svcA);
        await svcA.forceRefresh({ allowInteractiveAuth: false });
        let releaseRecheckRead!: () => void;
        let markRecheckStarted!: () => void;
        const recheckReadStarted = new Promise<void>((resolve) => { markRecheckStarted = resolve; });
        mockState.onSecuritySpawn = (_argv, finish) => {
          releaseRecheckRead = finish;
          markRecheckStarted();
        };
        const recheckPromise = recheckSignedOutLogins({ provider: "claude", instanceId: "work" });
        await recheckReadStarted;
        // Live turn recovers while recheck's Keychain read is still in flight.
        reportProviderAccountAuthRestored("claude", "work");
        mockState.onSecuritySpawn = null;
        releaseRecheckRead();
        const restored = await recheckPromise;
        expect(restored).toEqual([]);
        expect(brokenFlag).toBe(false);
        expect(svcA.getUsageSnapshot().accounts?.find((a) => a.id === "claude:work")?.login).toBe("ok");

        // B. CLI auth failure whose Keychain secret probe is pending must NOT overwrite a live
        // recovery that lands during the probe (even when the account was already `ok`).
        _testing.resetAccountRateLimitsForTest();
        clearClaudeCredentialCache();
        brokenFlag = false;
        writeJson(path.join(workHome, ".credentials.json"), {
          claudeAiOauth: { accessToken: "expired-for-cli-race", refreshToken: "ref", expiresAt: Date.now() - 60_000 },
        });
        mockState.ptySpawn.mockReset();
        mockState.ptySpawn.mockImplementation(() => {
          throw new Error("Claude CLI sign-in is required.");
        });
        let releaseProbe!: () => void;
        let markProbeStarted!: () => void;
        const probeStarted = new Promise<void>((resolve) => { markProbeStarted = resolve; });
        mockState.onSecuritySpawn = (argv, finish) => {
          // `readClaudeLogin` runs with `-w` (finish immediately); `noteClaudeCliAuthFailure`'s
          // `probeClaudeKeychainSecret` runs its attribute probe without `-w` (hold at barrier).
          if (!argv.includes("-w")) {
            releaseProbe = finish;
            markProbeStarted();
            return;
          }
          queueMicrotask(finish);
        };
        const svcB = makeSvc();
        services.push(svcB);
        const cliRacePoll = svcB.forceRefresh({ allowInteractiveAuth: true });
        await probeStarted;
        expect(mockState.ptySpawn).toHaveBeenCalledTimes(1);
        // A live turn succeeds while the CLI auth probe is pending (account is currently `ok`).
        reportProviderAccountAuthRestored("claude", "work");
        mockState.onSecuritySpawn = null;
        releaseProbe();
        await cliRacePoll;
        expect(brokenFlag).toBe(false);
        expect(svcB.getUsageSnapshot().accounts?.find((a) => a.id === "claude:work")?.login).not.toBe("signed_out");
        expect(svcB.getUsageSnapshot().providerStatus?.claude?.state).not.toBe("unauthed");

        // C. Older HTTP 401 for token A must NOT overwrite a newer real-chat failure bound to token B.
        _testing.resetAccountRateLimitsForTest();
        clearClaudeCredentialCache();
        brokenFlag = false;
        writeJson(path.join(workHome, ".credentials.json"), {
          claudeAiOauth: { accessToken: "token-A", refreshToken: "ref-A", expiresAt: Date.now() + 60 * 60_000 },
        });
        let release401!: () => void;
        let markFetchStarted!: () => void;
        const fetchStarted = new Promise<void>((resolve) => { markFetchStarted = resolve; });
        let caseCFetchNum = 0;
        vi.stubGlobal("fetch", vi.fn(async (url: string) => {
          if (url.endsWith("/api/oauth/usage")) {
            caseCFetchNum += 1;
            if (caseCFetchNum === 1) {
              return { ok: true, status: 200, headers: { get: () => null }, json: async () => claudeUsageBody(15) };
            }
            const wait = new Promise<void>((resolve) => { release401 = resolve; });
            markFetchStarted();
            await wait;
            return { ok: false, status: 401, headers: { get: () => null }, json: async () => ({}) };
          }
          return { ok: true, status: 200, headers: { get: () => null }, json: async () => ({}) };
        }));
        const svcC = makeSvc();
        services.push(svcC);
        // Seed initial snapshot so `claude:work` is present before the race.
        await svcC.forceRefresh({ allowInteractiveAuth: false });
        expect(svcC.getUsageSnapshot().accounts?.find((a) => a.id === "claude:work")?.login).toBe("ok");
        const pollA = svcC.forceRefresh({ allowInteractiveAuth: false });
        await fetchStarted;
        // While token-A's usage HTTP request is in flight, token-B arrives, recheck sees it,
        // and a real chat fails on token-B.
        writeJson(path.join(workHome, ".credentials.json"), {
          claudeAiOauth: { accessToken: "token-B", refreshToken: "ref-B", expiresAt: Date.now() + 60 * 60_000 },
        });
        await recheckSignedOutLogins({ provider: "claude", instanceId: "work" });
        reportProviderAccountAuthFailure("claude", "work");
        // Now the older HTTP 401 for token-A lands.
        release401();
        await pollA;
        // Recheck seeing the SAME still-rejected token-B must NOT mistake token-B for a replacement!
        const falseRestored = await recheckSignedOutLogins({ provider: "claude", instanceId: "work" });
        expect(falseRestored).toEqual([]);
        expect(brokenFlag).toBe(true);
        expect(svcC.getUsageSnapshot().accounts?.find((a) => a.id === "claude:work")?.login).toBe("signed_out");

        // D. Recheck must NOT clear a confirmed sign-out with an inconclusive file fallback
        // (`keychainFailed: true`), even if the file holds a token differing from the rejected one.
        mockState.securityExitCode = 36;
        mockState.securitySecretExitCode = 36;
        writeJson(path.join(workHome, ".credentials.json"), {
          claudeAiOauth: { accessToken: "stale-differing-file-token", refreshToken: "ref-stale", expiresAt: Date.now() + 60 * 60_000 },
        });
        const inconclusiveRestored = await recheckSignedOutLogins({ provider: "claude", instanceId: "work" });
        expect(inconclusiveRestored).toEqual([]);
        expect(brokenFlag).toBe(true);
        expect(svcC.getUsageSnapshot().accounts?.find((a) => a.id === "claude:work")?.login).toBe("signed_out");

        // E. A conclusive recheck that accepts a replacement token advances `accountRecoveryRevisions`,
        // invalidating a pending CLI auth probe so the older probe cannot overwrite the replacement.
        _testing.resetAccountRateLimitsForTest();
        clearClaudeCredentialCache();
        mockState.securityExitCode = 44;
        mockState.securitySecretExitCode = 44;
        brokenFlag = true;
        writeJson(path.join(workHome, ".credentials.json"), {
          claudeAiOauth: { accessToken: "expired-before-replacement", refreshToken: "ref", expiresAt: Date.now() - 60_000 },
        });
        reportProviderAccountAuthFailure("claude", "work");
        mockState.ptySpawn.mockReset();
        mockState.ptySpawn.mockImplementation(() => {
          throw new Error("Claude CLI sign-in is required.");
        });
        const svcE = makeSvc();
        services.push(svcE);
        // Seed initial snapshot so `claude:work` is present before `oldCliPoll` runs.
        await svcE.forceRefresh({ allowInteractiveAuth: false });
        expect(svcE.getUsageSnapshot().accounts?.find((a) => a.id === "claude:work")?.login).toBe("signed_out");
        let releaseRecheckRaceProbe!: () => void;
        let markRecheckRaceProbeStarted!: () => void;
        const recheckRaceProbeStarted = new Promise<void>((resolve) => { markRecheckRaceProbeStarted = resolve; });
        mockState.onSecuritySpawn = (argv, finish) => {
          if (!argv.includes("-w")) {
            releaseRecheckRaceProbe = finish;
            markRecheckRaceProbeStarted();
            return;
          }
          queueMicrotask(finish);
        };
        const oldCliPoll = svcE.forceRefresh({ allowInteractiveAuth: true });
        await recheckRaceProbeStarted;
        // User signs in with a brand-new token and recheck confirms it while old CLI probe is pending.
        mockState.onSecuritySpawn = null;
        writeJson(path.join(workHome, ".credentials.json"), {
          claudeAiOauth: { accessToken: "fresh-replacement-token", refreshToken: "ref-fresh", expiresAt: Date.now() + 60 * 60_000 },
        });
        const verifiedRestored = await recheckSignedOutLogins({ provider: "claude", instanceId: "work", afterLogin: true });
        expect(verifiedRestored).toEqual(["work"]);
        expect(brokenFlag).toBe(false);
        // Restore the pre-CLI expired token in the store so `observedToken === tokenBeforeCli`,
        // ensuring `accountRecoveryRevisions !== recoveryRevBeforeAttempt` is the sole guard
        // preventing `oldCliPoll` from re-marking `signed_out`.
        writeJson(path.join(workHome, ".credentials.json"), {
          claudeAiOauth: { accessToken: "expired-before-replacement", refreshToken: "ref", expiresAt: Date.now() - 60_000 },
        });
        releaseRecheckRaceProbe();
        await oldCliPoll;
        expect(brokenFlag).toBe(false);
        expect(svcE.getUsageSnapshot().accounts?.find((a) => a.id === "claude:work")?.login).toBe("ok");

        // F. If the store credential changes from token-A to token-B between HTTP 401 and CLI auth
        // failure, noteClaudeCliAuthFailure leaves the result inconclusive instead of binding token-A.
        _testing.resetAccountRateLimitsForTest();
        clearClaudeCredentialCache();
        brokenFlag = false;
        writeJson(path.join(workHome, ".credentials.json"), {
          claudeAiOauth: { accessToken: "http-token-A", refreshToken: "ref-A", expiresAt: Date.now() + 60 * 60_000 },
        });
        let caseFFetchNum = 0;
        vi.stubGlobal("fetch", vi.fn(async (url: string) => {
          if (url.endsWith("/api/oauth/usage")) {
            caseFFetchNum += 1;
            if (caseFFetchNum === 1) {
              return { ok: true, status: 200, headers: { get: () => null }, json: async () => claudeUsageBody(18) };
            }
          }
          return { ok: false, status: 401, headers: { get: () => null }, json: async () => ({}) };
        }));
        mockState.ptySpawn.mockReset();
        mockState.ptySpawn.mockImplementation(() => {
          // Store credential swapped to token-B before/during CLI attempt.
          writeJson(path.join(workHome, ".credentials.json"), {
            claudeAiOauth: { accessToken: "store-token-B", refreshToken: "ref-B", expiresAt: Date.now() + 60 * 60_000 },
          });
          throw new Error("Claude CLI sign-in is required.");
        });
        const svcF = makeSvc();
        services.push(svcF);
        await svcF.forceRefresh({ allowInteractiveAuth: false });
        expect(svcF.getUsageSnapshot().providerStatus?.claude?.state).toBe("ok");
        await svcF.forceRefresh({ allowInteractiveAuth: true });
        expect(brokenFlag).toBe(false);
        expect(svcF.getUsageSnapshot().accounts?.find((a) => a.id === "claude:work")?.login).not.toBe("signed_out");
        expect(svcF.getUsageSnapshot().providerStatus?.claude?.state).not.toBe("unauthed");

        // G. HTTP 200 with unrecognized windows whose CLI fallback reports sign-in required
        // MUST mark signed_out and publish unauthed (not invalid_response / ok).
        _testing.resetAccountRateLimitsForTest();
        clearClaudeCredentialCache();
        brokenFlag = false;
        writeJson(path.join(workHome, ".credentials.json"), {
          claudeAiOauth: { accessToken: "unrecognized-200-token", refreshToken: "ref-200", expiresAt: Date.now() + 60 * 60_000 },
        });
        vi.stubGlobal("fetch", vi.fn(async () => ({
          ok: true,
          status: 200,
          headers: { get: () => null },
          json: async () => ({ unexpected: true }),
        })));
        mockState.ptySpawn.mockReset();
        mockState.ptySpawn.mockImplementation(() => {
          throw new Error("Claude CLI sign-in is required.");
        });
        const svcG = makeSvc();
        services.push(svcG);
        await svcG.forceRefresh({ allowInteractiveAuth: true });
        expect(brokenFlag).toBe(true);
        expect(svcG.getUsageSnapshot().accounts?.find((a) => a.id === "claude:work")?.login).toBe("signed_out");
        expect(svcG.getUsageSnapshot().providerStatus?.claude?.state).toBe("unauthed");

        // H. Background refresh after HTTP 401 whose Keychain probe is pending when a live recovery
        // lands MUST propagate preserve_previous rather than falling through to publish the earlier 401 (`unauthed`).
        _testing.resetAccountRateLimitsForTest();
        clearClaudeCredentialCache();
        brokenFlag = false;
        mockState.securityExitCode = 44;
        mockState.securitySecretExitCode = 44;
        writeJson(path.join(workHome, ".credentials.json"), {
          claudeAiOauth: { accessToken: "bg-401-token", refreshToken: "ref-bg", expiresAt: Date.now() + 60 * 60_000 },
        });
        let caseHFetchNum = 0;
        vi.stubGlobal("fetch", vi.fn(async (url: string) => {
          if (url.endsWith("/api/oauth/usage")) {
            caseHFetchNum += 1;
            if (caseHFetchNum === 1) {
              return { ok: true, status: 200, headers: { get: () => null }, json: async () => claudeUsageBody(22) };
            }
          }
          return { ok: false, status: 401, headers: { get: () => null }, json: async () => ({}) };
        }));
        mockState.ptySpawn.mockReset();
        mockState.ptySpawn.mockImplementation(() => {
          throw new Error("Claude CLI sign-in is required.");
        });
        const svcH = makeSvc();
        services.push(svcH);
        // Seed initial working snapshot before the background 401 + probe race.
        await svcH.forceRefresh({ allowInteractiveAuth: false });
        expect(svcH.getUsageSnapshot().providerStatus?.claude?.state).toBe("ok");
        expect(svcH.getUsageSnapshot().accounts?.find((a) => a.id === "claude:work")?.login).toBe("ok");
        let releaseBgProbe!: () => void;
        let markBgProbeStarted!: () => void;
        const bgProbeStarted = new Promise<void>((resolve) => { markBgProbeStarted = resolve; });
        mockState.onSecuritySpawn = (argv, finish) => {
          if (!argv.includes("-w")) {
            releaseBgProbe = finish;
            markBgProbeStarted();
            return;
          }
          queueMicrotask(finish);
        };
        const bgPoll = svcH.forceRefresh({ allowInteractiveAuth: false });
        await bgProbeStarted;
        expect(mockState.ptySpawn).toHaveBeenCalledTimes(1);
        reportProviderAccountAuthRestored("claude", "work");
        mockState.onSecuritySpawn = null;
        releaseBgProbe();
        await bgPoll;
        expect(brokenFlag).toBe(false);
        expect(svcH.getUsageSnapshot().accounts?.find((a) => a.id === "claude:work")?.login).toBe("ok");
        expect(svcH.getUsageSnapshot().providerStatus?.claude?.state).toBe("ok");

        // I. Ordering 1: Existing non-null failure bound to token A followed by a newer verified
        // CLI failure on stable stored token B MUST update the bound failed token to B so the
        // next recheck does NOT mistake B for a replacement and clear `signed_out`.
        _testing.resetAccountRateLimitsForTest();
        clearClaudeCredentialCache();
        brokenFlag = false;
        mockState.securityExitCode = 44;
        mockState.securitySecretExitCode = 44;
        writeJson(path.join(workHome, ".credentials.json"), {
          claudeAiOauth: { accessToken: "failed-token-A", refreshToken: "ref-A", expiresAt: Date.now() + 60 * 60_000 },
        });
        vi.stubGlobal("fetch", vi.fn(async () => ({
          ok: false,
          status: 401,
          headers: { get: () => null },
          json: async () => ({}),
        })));
        mockState.ptySpawn.mockReset();
        mockState.ptySpawn.mockImplementation(() => {
          throw new Error("Claude CLI sign-in is required.");
        });
        const svcI = makeSvc();
        services.push(svcI);
        // Bind existing failure to token A first.
        await svcI.forceRefresh({ allowInteractiveAuth: true });
        expect(brokenFlag).toBe(true);
        // Now token B is written to the store (and is also rejected by HTTP 401 + CLI).
        writeJson(path.join(workHome, ".credentials.json"), {
          claudeAiOauth: { accessToken: "failed-token-B", refreshToken: "ref-B", expiresAt: Date.now() + 60 * 60_000 },
        });
        clearClaudeCredentialCache();
        await svcI.forceRefresh({ allowInteractiveAuth: true });
        // Recheck seeing still-rejected token B MUST NOT treat B as a replacement!
        const restoredAfterB = await recheckSignedOutLogins({ provider: "claude", instanceId: "work" });
        expect(restoredAfterB).toEqual([]);
        expect(brokenFlag).toBe(true);
        expect(svcI.getUsageSnapshot().accounts?.find((a) => a.id === "claude:work")?.login).toBe("signed_out");

        // J. Ordering 2: An older in-flight CLI probe for token A that settles AFTER a newer
        // concurrent failure bound to token B MUST leave token B's binding untouched (deterministic barrier).
        _testing.resetAccountRateLimitsForTest();
        clearClaudeCredentialCache();
        brokenFlag = false;
        writeJson(path.join(workHome, ".credentials.json"), {
          claudeAiOauth: { accessToken: "stale-probe-token-A", refreshToken: "ref-A", expiresAt: Date.now() + 60 * 60_000 },
        });
        let releaseStaleProbe!: () => void;
        let markStaleProbeStarted!: () => void;
        const staleProbeStarted = new Promise<void>((resolve) => { markStaleProbeStarted = resolve; });
        mockState.onSecuritySpawn = (argv, finish) => {
          if (!argv.includes("-w")) {
            releaseStaleProbe = finish;
            markStaleProbeStarted();
            return;
          }
          queueMicrotask(finish);
        };
        const svcJ = makeSvc();
        services.push(svcJ);
        const stalePollA = svcJ.forceRefresh({ allowInteractiveAuth: true });
        await staleProbeStarted;
        // While token A's CLI probe is paused, a newer login (token B) arrives, recheck observes B,
        // and a newer real-chat failure binds token B (bumping runtimeAuthFailureGenerations).
        mockState.onSecuritySpawn = null;
        writeJson(path.join(workHome, ".credentials.json"), {
          claudeAiOauth: { accessToken: "newer-failed-token-B", refreshToken: "ref-B", expiresAt: Date.now() + 60 * 60_000 },
        });
        await recheckSignedOutLogins({ provider: "claude", instanceId: "work" });
        reportProviderAccountAuthFailure("claude", "work");
        // Restore token A in the file just before releasing the stale probe so observedToken === tokenBeforeCli,
        // specifically exercising the authGenBeforeAttempt guard (not credential_changed).
        writeJson(path.join(workHome, ".credentials.json"), {
          claudeAiOauth: { accessToken: "stale-probe-token-A", refreshToken: "ref-A", expiresAt: Date.now() + 60 * 60_000 },
        });
        releaseStaleProbe();
        await stalePollA;
        // Now put newer-failed-token-B back in the store and recheck: because token B's binding was
        // NOT overwritten by the stale probe for token A, recheck MUST NOT mistake B for a replacement!
        writeJson(path.join(workHome, ".credentials.json"), {
          claudeAiOauth: { accessToken: "newer-failed-token-B", refreshToken: "ref-B", expiresAt: Date.now() + 60 * 60_000 },
        });
        const falseRestoredAfterStaleProbe = await recheckSignedOutLogins({ provider: "claude", instanceId: "work" });
        expect(falseRestoredAfterStaleProbe).toEqual([]);
        expect(brokenFlag).toBe(true);

        // K1. Expired-login CLI attempt (both foreground and background) on broken token A racing
        // a fresh sign-in B saved during the CLI/probe MUST preserve A's binding (never poison B)
        // so the next recheck immediately sees B !== A and clears `loginBroken`.
        for (const allowInteractiveAuth of [true, false]) {
          _testing.resetAccountRateLimitsForTest();
          clearClaudeCredentialCache();
          brokenFlag = false;
          mockState.securityExitCode = 44;
          mockState.securitySecretExitCode = 44;
          writeJson(path.join(workHome, ".credentials.json"), {
            claudeAiOauth: { accessToken: "expired-broken-A", refreshToken: "ref-A", expiresAt: Date.now() - 60_000 },
          });
          mockState.ptySpawn.mockReset();
          mockState.ptySpawn.mockImplementation(() => {
            throw new Error("Claude CLI sign-in is required.");
          });
          const svcK = makeSvc();
          services.push(svcK);
          // First confirm A is marked signed_out (bound to expired-broken-A).
          await svcK.forceRefresh({ allowInteractiveAuth: true });
          expect(brokenFlag).toBe(true);
          // Reset cooldown only for background refresh retry while preserving failed token binding.
          if (!allowInteractiveAuth) {
            _testing.resetAccountRateLimitsForTest();
            clearClaudeCredentialCache();
            brokenFlag = false;
            await svcK.forceRefresh({ allowInteractiveAuth: true });
            expect(brokenFlag).toBe(true);
          }
          // Next expired-login attempt starts on expired-broken-A; while its CLI runs, another
          // process saves a fresh sign-in `fresh-signin-B`.
          let swappedToB = false;
          mockState.ptySpawn.mockReset();
          mockState.ptySpawn.mockImplementation(() => {
            if (!swappedToB) {
              swappedToB = true;
              writeJson(path.join(workHome, ".credentials.json"), {
                claudeAiOauth: { accessToken: "fresh-signin-B", refreshToken: "ref-B", expiresAt: Date.now() + 60 * 60_000 },
              });
            }
            throw new Error("Claude CLI sign-in is required.");
          });
          await svcK.forceRefresh({ allowInteractiveAuth });
          expect(swappedToB).toBe(true);
          // Recheck sees `fresh-signin-B` !== `expired-broken-A` and MUST restore `ok`!
          const restoredFreshB = await recheckSignedOutLogins({ provider: "claude", instanceId: "work" });
          expect(restoredFreshB).toEqual(["work"]);
          expect(brokenFlag).toBe(false);
        }

        // K2. No-baseline (`tokenBeforeCli = undefined`) CLI auth failure racing fresh sign-in B
        // while existing failure is bound to A MUST stay inconclusive (`credential_changed`) and
        // preserve A's binding so the next recheck restores fresh B cleanly.
        _testing.resetAccountRateLimitsForTest();
        clearClaudeCredentialCache();
        brokenFlag = false;
        mockState.securityExitCode = 44;
        mockState.securitySecretExitCode = 44;
        writeJson(path.join(workHome, ".credentials.json"), {
          claudeAiOauth: { accessToken: "known-broken-A", refreshToken: "ref-A", expiresAt: Date.now() + 60 * 60_000 },
        });
        await recheckSignedOutLogins({ provider: "claude", instanceId: "work" });
        reportProviderAccountAuthFailure("claude", "work");
        expect(brokenFlag).toBe(true);
        // Fresh sign-in B lands in the store before the no-baseline CLI probe finishes.
        writeJson(path.join(workHome, ".credentials.json"), {
          claudeAiOauth: { accessToken: "fresh-unbaselined-B", refreshToken: "ref-B", expiresAt: Date.now() + 60 * 60_000 },
        });
        const noBaselineOutcome = await _testing.noteClaudeCliAuthFailure(
          "claude:work",
          "work",
          workHome,
          false,
          1,
          0,
          undefined,
        );
        expect(noBaselineOutcome).toBe("credential_changed");
        // Earlier binding `known-broken-A` was preserved, so recheck restores `fresh-unbaselined-B`!
        const restoredAfterNoBaseline = await recheckSignedOutLogins({ provider: "claude", instanceId: "work" });
        expect(restoredAfterNoBaseline).toEqual(["work"]);
        expect(brokenFlag).toBe(false);

        // L. Windows/Linux parity: an unreadable (`EACCES`) or malformed/partial `.credentials.json`
        // during post-CLI verification MUST stay inconclusive (`store_unreadable` / `unavailable`),
        // log only sanitized operation + errorCode (no paths/secrets), and never record `signed_out`.
        _testing.resetAccountRateLimitsForTest();
        clearClaudeCredentialCache();
        brokenFlag = false;
        logger.warn.mockClear();
        Object.defineProperty(process, "platform", { value: "win32" });
        writeJson(path.join(workHome, ".credentials.json"), {
          claudeAiOauth: { accessToken: "win-expired-token", refreshToken: "ref-win", expiresAt: Date.now() - 60_000 },
        });
        const realReadFile = fs.promises.readFile.bind(fs.promises);
        let credFileFailureMode: "none" | "eacces" | "malformed" = "none";
        const winReadSpy = vi.spyOn(fs.promises, "readFile").mockImplementation(async (filePath, ...rest) => {
          if (credFileFailureMode !== "none" && String(filePath).endsWith(".credentials.json")) {
            if (credFileFailureMode === "eacces") {
              throw Object.assign(new Error("permission denied"), { code: "EACCES" });
            }
            return '{"claudeAiOauth":{"accessToken":"partial-write' as never;
          }
          return await (realReadFile as (...a: unknown[]) => Promise<unknown>)(filePath, ...rest) as never;
        });
        try {
          mockState.ptySpawn.mockReset();
          mockState.ptySpawn.mockImplementation(() => {
            // Credentials file becomes unreadable (e.g., locked/EACCES) before post-CLI verification.
            credFileFailureMode = "eacces";
            throw new Error("Claude CLI sign-in is required.");
          });
          const svcL = makeSvc();
          services.push(svcL);
          await svcL.forceRefresh({ allowInteractiveAuth: false });
          expect(brokenFlag).toBe(false);
          expect(svcL.getUsageSnapshot().accounts?.find((a) => a.id === "claude:work")?.login).not.toBe("signed_out");
          expect(svcL.getUsageSnapshot().providerStatus?.claude).toMatchObject({
            state: "error",
            errorKind: "unavailable",
          });
          expect(logger.warn).toHaveBeenCalledWith("usage.poll.claude_credentials_file_unreadable", {
            operation: "probe_claude_credentials_file",
            errorCode: "EACCES",
          });

          // Partially written / malformed JSON during post-CLI verification also stays inconclusive.
          _testing.resetAccountRateLimitsForTest();
          clearClaudeCredentialCache();
          logger.warn.mockClear();
          credFileFailureMode = "none";
          mockState.ptySpawn.mockReset();
          mockState.ptySpawn.mockImplementation(() => {
            credFileFailureMode = "malformed";
            throw new Error("Claude CLI sign-in is required.");
          });
          const svcLMalformed = makeSvc();
          services.push(svcLMalformed);
          await svcLMalformed.forceRefresh({ allowInteractiveAuth: false });
          expect(brokenFlag).toBe(false);
          expect(svcLMalformed.getUsageSnapshot().accounts?.find((a) => a.id === "claude:work")?.login).not.toBe("signed_out");
          expect(svcLMalformed.getUsageSnapshot().providerStatus?.claude).toMatchObject({
            state: "error",
            errorKind: "unavailable",
          });
          expect(logger.warn).toHaveBeenCalledWith("usage.poll.claude_credentials_file_unreadable", {
            operation: "probe_claude_credentials_file",
            errorCode: "INVALID_JSON",
          });
        } finally {
          winReadSpy.mockRestore();
          Object.defineProperty(process, "platform", { value: "darwin" });
        }

        // M. Confirmed background CLI sign-out on an expired token MUST publish `unauthed`
        // alongside `signed_out` rather than leaving `providerStatus.claude` stuck at `ok` —
        // UNLESS a live recovery landed after `noteClaudeCliAuthFailure` ran, in which case
        // `refreshClaudeLoginInBackground` rechecks `accountRecoveryRevisions` and preserves `ok`.
        _testing.resetAccountRateLimitsForTest();
        clearClaudeCredentialCache();
        brokenFlag = false;
        mockState.securityExitCode = 44;
        mockState.securitySecretExitCode = 44;
        writeJson(path.join(workHome, ".credentials.json"), {
          claudeAiOauth: { accessToken: "live-before-expiry", refreshToken: "ref-live", expiresAt: Date.now() + 60 * 60_000 },
        });
        vi.stubGlobal("fetch", vi.fn(async () => ({
          ok: true,
          status: 200,
          headers: { get: () => null },
          json: async () => claudeUsageBody(22),
        })));
        const svcM = makeSvc();
        services.push(svcM);
        await svcM.forceRefresh({ allowInteractiveAuth: false });
        expect(svcM.getUsageSnapshot().providerStatus?.claude?.state).toBe("ok");
        // Sub-case M1: Live recovery lands right as `noteClaudeCliAuthFailure` marks `signed_out`
        // and before `refreshClaudeLoginInBackground` resumes -> must preserve `ok`, never `unauthed`.
        clearClaudeCredentialCache();
        writeJson(path.join(workHome, ".credentials.json"), {
          claudeAiOauth: { accessToken: "expired-bg-raced-recovery", refreshToken: "ref-exp", expiresAt: Date.now() - 60_000 },
        });
        mockState.ptySpawn.mockReset();
        mockState.ptySpawn.mockImplementation(() => {
          throw new Error("Claude CLI sign-in is required.");
        });
        onSetWorkBroken = (broken) => {
          if (broken) {
            onSetWorkBroken = null;
            reportProviderAccountAuthRestored("claude", "work");
          }
        };
        try {
          await svcM.forceRefresh({ allowInteractiveAuth: false });
        } finally {
          onSetWorkBroken = null;
        }
        expect(brokenFlag).toBe(false);
        expect(svcM.getUsageSnapshot().accounts?.find((a) => a.id === "claude:work")?.login).toBe("ok");
        expect(svcM.getUsageSnapshot().providerStatus?.claude?.state).toBe("ok");

        // Sub-case M2: Without a concurrent recovery, confirmed background CLI sign-out publishes `unauthed`.
        _testing.resetAccountRateLimitsForTest();
        clearClaudeCredentialCache();
        writeJson(path.join(workHome, ".credentials.json"), {
          claudeAiOauth: { accessToken: "expired-bg-signed-out", refreshToken: "ref-exp", expiresAt: Date.now() - 60_000 },
        });
        await svcM.forceRefresh({ allowInteractiveAuth: false });
        expect(brokenFlag).toBe(true);
        expect(svcM.getUsageSnapshot().accounts?.find((a) => a.id === "claude:work")?.login).toBe("signed_out");
        expect(svcM.getUsageSnapshot().providerStatus?.claude?.state).toBe("unauthed");

        // N. A runtime auth failure landing WHILE `readClaudeLogin` is pending MUST NOT be cleared
        // by a stale HTTP 200 from those credentials (httpAuthGen reuses pre-read `readAuthGen`).
        _testing.resetAccountRateLimitsForTest();
        clearClaudeCredentialCache();
        brokenFlag = false;
        mockState.securityExitCode = 44;
        mockState.securitySecretExitCode = 44;
        writeJson(path.join(workHome, ".credentials.json"), {
          claudeAiOauth: { accessToken: "stale-read-token", refreshToken: "ref-stale", expiresAt: Date.now() + 60 * 60_000 },
        });
        vi.stubGlobal("fetch", vi.fn(async () => ({
          ok: true,
          status: 200,
          headers: { get: () => null },
          json: async () => claudeUsageBody(15),
        })));
        const svcN = makeSvc();
        services.push(svcN);
        let releaseReadDuringPoll!: () => void;
        let markReadStarted!: () => void;
        const readStarted = new Promise<void>((resolve) => { markReadStarted = resolve; });
        mockState.onSecuritySpawn = (argv, finish) => {
          if (argv.includes("-w")) {
            releaseReadDuringPoll = finish;
            markReadStarted();
            return;
          }
          queueMicrotask(finish);
        };
        const pollDuringRead = svcN.forceRefresh({ allowInteractiveAuth: false });
        await readStarted;
        // Runtime auth failure arrives BEFORE `readClaudeLogin` resolves and BEFORE HTTP fetch begins.
        mockState.onSecuritySpawn = null;
        reportProviderAccountAuthFailure("claude", "work");
        expect(brokenFlag).toBe(true);
        releaseReadDuringPoll();
        await pollDuringRead;
        expect(brokenFlag).toBe(true);
        expect(svcN.getUsageSnapshot().accounts?.find((a) => a.id === "claude:work")?.login).toBe("signed_out");

        // O. An unbound (`null`) auth failure must NOT be bound by a background poll merely
        // reading a freshly signed-in token B (e.g. when the poll hits 503/429), so the
        // `afterLogin: true` recheck still clears `signed_out` for token B.
        _testing.resetAccountRateLimitsForTest();
        clearClaudeCredentialCache();
        brokenFlag = false;
        mockState.securityExitCode = 44;
        mockState.securitySecretExitCode = 44;
        // Auth failure before any token baseline was ever recorded (`runtimeAuthFailedTokens` -> null).
        reportProviderAccountAuthFailure("claude", "work");
        expect(brokenFlag).toBe(true);
        // User completes sign-in with token B, then a background poll reads B and gets HTTP 503.
        writeJson(path.join(workHome, ".credentials.json"), {
          claudeAiOauth: { accessToken: "fresh-after-null-failure", refreshToken: "ref-o", expiresAt: Date.now() + 60 * 60_000 },
        });
        vi.stubGlobal("fetch", vi.fn(async () => ({
          ok: false,
          status: 503,
          headers: { get: () => null },
          json: async () => ({}),
        })));
        const svcO = makeSvc();
        services.push(svcO);
        await svcO.forceRefresh({ allowInteractiveAuth: false });
        expect(brokenFlag).toBe(true);
        // Now the finished login's `afterLogin: true` recheck MUST still clear `signed_out`!
        const restoredAfterBgRead = await recheckSignedOutLogins({ provider: "claude", instanceId: "work", afterLogin: true });
        expect(restoredAfterBgRead).toEqual(["work"]);
        expect(brokenFlag).toBe(false);
        expect(svcO.getUsageSnapshot().accounts?.find((a) => a.id === "claude:work")?.login).toBe("ok");
      } finally {
        listSpy.mockRestore();
        getSpy.mockRestore();
        setBrokenSpy.mockRestore();
      }
    } finally {
      Object.defineProperty(process, "platform", { value: realPlatform });
      mockState.securityExitCode = 44;
      mockState.securitySecretExitCode = null;
      mockState.keychainUnlockState = "unlocked";
      mockState.onSecuritySpawn = null;
      _testing.resetAccountRateLimitsForTest();
      clearClaudeCredentialCache();
      for (const s of services) s.dispose();
      vi.unstubAllEnvs();
    }
  });

  it("does not let an in-flight Claude usage response started before reportProviderAccountAuthFailure clear signed_out", async () => {
    vi.stubEnv("ADE_USAGE_FORCE_POLL", "1");
    writeClaudeAccount(workHome, "work@example.com");
    writeJson(path.join(workHome, ".credentials.json"), {
      claudeAiOauth: { accessToken: "live-token", expiresAt: Date.now() + 60 * 60_000 },
    });
    let resolveFirstFetch!: () => void;
    let usageFetchCalls = 0;
    vi.stubGlobal("fetch", vi.fn(async (url: string) => {
      if (url.endsWith("/api/oauth/usage")) {
        usageFetchCalls += 1;
        if (usageFetchCalls === 1) {
          await new Promise<void>((resolve) => { resolveFirstFetch = resolve; });
        }
      }
      return {
        ok: true,
        status: 200,
        headers: { get: () => null },
        json: async () => claudeUsageBody(25),
      };
    }));
    const work: ProviderInstance = {
      ...workInstance(),
      provider: "claude",
      createdAt: "2026-01-01T00:00:00.000Z",
      signedIn: true,
      account: { email: "work@example.com" },
    };
    const service = createUsageTrackingService({
      logger: logger as never,
      dependencies: {
        pollCodexUsage: vi.fn(async () => ({ windows: [] as never[], errors: [] as never[] })),
        scanClaudeLogs: vi.fn(async () => [] as never[]),
        scanCodexLogs: vi.fn(async () => [] as never[]),
        scanCursorLogs: vi.fn(async () => [] as never[]),
        scanCursorAgentLogs: vi.fn(async () => [] as never[]),
        scanOpenClawLogs: vi.fn(async () => [] as never[]),
        scanOpenCodeLogs: vi.fn(async () => [] as never[]),
        scanDroidLogs: vi.fn(async () => [] as never[]),
        scanCopilotLogs: vi.fn(async () => [] as never[]),
        scanGeminiLogs: vi.fn(async () => [] as never[]),
        listProviderInstances: (provider) => (provider === "claude" ? [work] : []),
        providerInstanceStore: {
          getProviderSettings: (provider: string) => ({
            smartBalance: provider === "claude",
            autoStartWindows: false,
          }),
          list: (provider?: string) => (provider === "claude" ? [work] : []),
        },
        pollClaudeUsage: (ctx) => _testing.pollClaudeUsage(logger as never, ctx, [work]),
      },
    });
    try {
      const inFlightPoll = service.forceRefresh({ allowInteractiveAuth: false });
      // Wait until usage fetch #1 is actually in flight.
      await vi.waitFor(() => expect(usageFetchCalls).toBe(1));

      // A chat auth failure lands while the earlier usage request is still in flight.
      reportProviderAccountAuthFailure("claude", "work");
      resolveFirstFetch();
      await inFlightPoll;

      // The stale response that began BEFORE the auth failure MUST NOT clear signed_out.
      let snap = service.getUsageSnapshot();
      expect(snap.accounts?.find((a) => a.id === "claude:work")?.login).toBe("signed_out");

      // A new request started AFTER the auth failure that succeeds DOES clear signed_out.
      await service.forceRefresh({ allowInteractiveAuth: false });
      expect(usageFetchCalls).toBe(2);
      snap = service.getUsageSnapshot();
      expect(snap.accounts?.find((a) => a.id === "claude:work")?.login).toBe("ok");
    } finally {
      _testing.resetAccountRateLimitsForTest();
      clearClaudeCredentialCache();
      service.dispose();
      vi.unstubAllEnvs();
    }
  });

  it("keeps a signed-in account's last windows when a background pass cannot read its login", async () => {
    // The work account is signed in (`.claude.json`), but on macOS its login
    // lives only in a Keychain item a background poll must not open. Erasing
    // the windows here is what made a second account's quota disappear every
    // time the app restarted.
    writeClaudeCredentials(path.join(tempHome, ".claude"), "default-token");
    writeClaudeAccount(workHome, "work@example.com");
    vi.stubGlobal("fetch", vi.fn(async () => ({
      ok: true,
      status: 200,
      headers: { get: () => null },
      json: async () => claudeUsageBody(20),
    })));
    const previous = {
      windows: [{
        provider: "claude",
        accountId: "claude:work",
        windowType: "five_hour",
        percentUsed: 61,
        resetsAt: "2099-03-14T02:00:00.000Z",
        resetsInMs: 1_000,
      }],
      providerStatus: {
        claude: { state: "ok", lastSuccessAt: "2099-03-14T01:00:00.000Z", source: "oauth" },
      },
      extraUsage: [],
      pacing: {} as UsageSnapshot["pacing"],
      costs: [],
      lastPolledAt: "2099-03-14T01:00:00.000Z",
      errors: [],
    } as UsageSnapshot;

    const result = await _testing.pollClaudeUsage(
      logger as never,
      { reason: "automatic", previousSnapshot: previous },
      [defaultInstance(), workInstance()],
    );

    const byAccount = new Map(result.windows
      .filter((window) => window.windowType === "five_hour")
      .map((window) => [window.accountId, window.percentUsed]));
    expect(byAccount.get("claude:claude")).toBe(20);
    expect(byAccount.get("claude:work")).toBe(61);
  });

  it("leaves whole-provider carry to reconciliation when nothing could be read", () => {
    // Default errors and the secondary is unreadable: the merge must report no
    // windows so `buildProviderWindows` carries every previous window and marks
    // the provider stale, instead of a partial carry presenting as fresh.
    const previous = {
      windows: [{
        provider: "codex",
        accountId: "codex:work",
        windowType: "five_hour",
        percentUsed: 42,
        resetsAt: "2099-03-14T02:00:00.000Z",
        resetsInMs: 1_000,
      }],
    } as UsageSnapshot;

    const result = _testing.mergeInstancePollResults("codex", [
      {
        instance: { ...defaultInstance(), id: "codex" },
        result: { windows: [], errors: ["codex: API returned 500"], errorKind: "network" },
      },
      { instance: { ...workInstance() }, result: null },
    ], previous);

    expect(result.windows).toEqual([]);
  });

  it("preserves the previous reading when the only account cannot be checked", async () => {
    const result = await _testing.pollClaudeUsage(
      logger as never,
      { reason: "automatic" },
      [defaultInstance()],
    );

    expect(result.disposition).toBe("preserve_previous");
    expect(result.windows).toEqual([]);
    expect(result.errors).toEqual([]);
  });

  it("keeps previous secondary windows when a fresh account poll fails", () => {
    const previous = {
      windows: [{
        provider: "codex",
        accountId: "codex:work",
        windowType: "five_hour",
        percentUsed: 42,
        resetsAt: "2099-03-14T02:00:00.000Z",
        resetsInMs: 1_000,
      }],
    } as UsageSnapshot;

    const result = _testing.mergeInstancePollResults("codex", [
      {
        instance: { ...defaultInstance(), id: "codex" },
        result: {
          windows: [{
            provider: "codex",
            windowType: "five_hour",
            percentUsed: 18,
            resetsAt: "2099-03-14T02:00:00.000Z",
            resetsInMs: 1_000,
          }],
          errors: [],
        },
      },
      {
        instance: { ...workInstance() },
        result: {
          windows: [],
          errors: ["codex: API returned 503"],
          errorKind: "network",
        },
      },
    ], previous);

    expect(result.windows.map((window) => [window.accountId, window.percentUsed])).toEqual([
      ["codex:codex", 18],
      ["codex:work", 42],
    ]);
    expect(result.errors).toEqual(["codex: API returned 503"]);
  });

  /**
   * A usage service wired for the reset-credit tests: a non-default `codex`
   * account plus a promoted `work` default, with every Codex launch answered by
   * a `reset` outcome.
   *
   * Both tests drive the same three calls through it and differ only in what
   * they read back, so the twelve-scanner dependency bag is declared once here.
   * `consumeResetCredit` is reached off the action domain, where the argument
   * is whatever an RPC caller sent: `undefined as never` is a missing account
   * id, and it must come back as a failure result rather than a throw.
   */
  function resetCreditService(): {
    service: ReturnType<typeof createUsageTrackingService>;
    workCodexHome: string;
    launches: Array<{ env: NodeJS.ProcessEnv | undefined; written: string[] }>;
    analyticsEvents: ProductAnalyticsCapture[];
  } {
    const workCodexHome = path.join(tempHome, "provider-homes", "codex", "work");
    const instances = [
      { id: "codex", label: "Default", configHome: path.join(tempHome, ".codex"), isDefault: false },
      { id: "work", label: "Work", configHome: workCodexHome, isDefault: true },
    ];
    const launches: Array<{ env: NodeJS.ProcessEnv | undefined; written: string[] }> = [];
    const analyticsEvents: ProductAnalyticsCapture[] = [];
    mockState.resolveCodexExecutable.mockReturnValue({ path: "/ade-test/tools/codex", source: "path" });
    mockState.spawn.mockImplementation((_command: string, _args: string[], options: { env?: NodeJS.ProcessEnv }) => {
      const fake = createFakeCodexChild({
        stdout: `${JSON.stringify({ jsonrpc: "2.0", id: 1, result: { outcome: "reset" } })}\n`,
      });
      launches.push({ env: options?.env, written: fake.written });
      return fake.child;
    });
    const service = createUsageTrackingService({
      logger,
      dependencies: {
        captureInternalAnalytics: (input) => {
          analyticsEvents.push(input);
        },
        pollClaudeUsage: vi.fn(async () => ({ windows: [], errors: [] })),
        pollCodexUsage: vi.fn(async () => ({ windows: [], errors: [] })),
        listProviderInstances: (provider) => provider === "codex" ? instances : [],
        ...scannerStubs(),
      },
    });
    return { service, workCodexHome, launches, analyticsEvents };
  }

  it("spends a reset credit against a promoted secondary default's own home", async () => {
    const { service, workCodexHome, launches } = resetCreditService();

    const result = await service.consumeResetCredit({ accountId: "codex:work" });
    const consumeLaunch = launches.find((launch) => launch.written.some((line) => (
      line.includes("account/rateLimitResetCredit/consume")
    )));

    expect(result).toEqual({ ok: true, status: "reset" });
    expect(consumeLaunch?.env?.CODEX_HOME).toBe(workCodexHome);

    await expect(service.consumeResetCredit(undefined as never)).resolves.toEqual({
      ok: false,
      status: "failure",
      message: "Name the account whose reset credit to spend.",
    });
    await expect(service.consumeResetCredit({ accountId: "  " })).resolves.toMatchObject({
      ok: false,
      status: "failure",
    });
  });

  it("reads Claude banked resets from the account's own home and spends one", async () => {
    // Claude's reset read is gated off on macOS (the token lives in the
    // Keychain), so the non-macOS HTTP path is exercised by presenting the
    // platform the feature is offered on.
    const originalPlatform = process.platform;
    setPlatform("linux");
    try {
      writeClaudeCredentials(workHome, "work-token");
      writeJson(path.join(workHome, ".claude.json"), {
        oauthAccount: { emailAddress: "work@example.com", organizationUuid: "org-1" },
      });
      const calls: Array<{ url: string; method: string; body?: { grant_id?: string; request_id?: string } }> = [];
      const analyticsEvents: ProductAnalyticsCapture[] = [];
      vi.stubGlobal("fetch", vi.fn(async (url: string, init?: { method?: string; body?: string }) => {
        calls.push({
          url: String(url),
          method: init?.method ?? "GET",
          ...(init?.body ? { body: JSON.parse(String(init.body)) } : {}),
        });
        if (String(url).includes("/api/oauth/usage")) {
          return {
            ok: true,
            status: 200,
            text: async () => JSON.stringify({
              cedar_ember: {
                eligible: true,
                next_grant_id: "grant_full",
                grants: [
                  {
                    id: "grant_full",
                    type: "full",
                    resets_left: 2,
                    usable_now: true,
                    ends_at: "2099-03-14T02:00:00Z",
                  },
                  {
                    id: "grant_fable",
                    type: "full",
                    gives_back_weekly: true,
                    clears: ["seven_day_overage_included"],
                    percent_used: { seven_day_overage_included: 36 },
                    resets_left: 3,
                    usable_now: true,
                    ends_at: "2099-04-01T02:00:00Z",
                  },
                ],
              },
            }),
          };
        }
        return { ok: true, status: 200, text: async () => JSON.stringify({ result: "reset" }) };
      }));

      const service = createUsageTrackingService({
        logger,
        dependencies: {
          captureInternalAnalytics: (input) => analyticsEvents.push(input),
          pollClaudeUsage: vi.fn(async () => ({ windows: [], errors: [] })),
          pollCodexUsage: vi.fn(async () => ({ windows: [], errors: [] })),
          listProviderInstances: (provider) => provider === "claude"
            ? [{ id: "work", label: "Work", configHome: workHome, isDefault: true }]
            : [],
          ...scannerStubs(),
        },
      });

      const snapshot = await service.poll({ reason: "user" });
      const account = (snapshot.accounts ?? []).find((entry) => entry.id === "claude:work");
      // The claim handles stay in the main process; both usable kinds reach the
      // client without a false weekly percentage on Fable.
      expect(account?.resetCredits).toEqual({
        availableCount: 5,
        nextExpiresAt: "2099-03-14T02:00:00.000Z",
        groups: [
          { kind: "full", count: 2, expiresAt: "2099-03-14T02:00:00.000Z", next: true },
          { kind: "fable", count: 3, expiresAt: "2099-04-01T02:00:00.000Z" },
        ],
      });

      // A peer that showed another login for this id: nothing is spent.
      await expect(service.consumeOwnResetCredit({ accountId: "claude:work", email: "someone-else@example.com" }))
        .resolves.toMatchObject({ ok: false, status: "failure" });
      // A kind not held on this account or unrecognized by this host: nothing is spent.
      await expect(service.consumeOwnResetCredit({ accountId: "claude:work", kind: "session" }))
        .resolves.toMatchObject({ ok: false, status: "failure", message: expect.stringMatching(/5-hour reset/) });
      await expect(service.consumeOwnResetCredit({ accountId: "claude:work", kind: "future_kind" as never }))
        .resolves.toMatchObject({ ok: false, status: "failure" });
      expect(calls.some((call) => call.method === "POST")).toBe(false);

      // Confirming Fable claims Fable's own grant id — never Full's `next_grant_id`.
      await expect(service.consumeOwnResetCredit({ accountId: "claude:work", email: "WORK@example.com", kind: "fable" }))
        .resolves.toEqual({ ok: true, status: "reset" });
      const postCall = calls.find((call) => call.method === "POST");
      expect(postCall?.url).toBe("https://api.anthropic.com/api/organizations/org-1/reset_rate_limits");
      expect(postCall?.body?.grant_id).toBe("grant_fable");
      // The event must name the provider whose credit was spent, not Codex.
      const outcome = analyticsEvents
        .filter((event) => event.properties?.action === "reset_credit_consumed")
        .at(-1);
      expect(outcome?.properties).toMatchObject({ outcome: "completed", provider: "claude" });
    } finally {
      setPlatform(originalPlatform);
      vi.unstubAllGlobals();
    }
  });

  it("keeps a banked Claude credit when a later read fails", async () => {
    const originalPlatform = process.platform;
    setPlatform("linux");
    try {
      writeClaudeCredentials(workHome, "work-token");
      let failing = false;
      vi.stubGlobal("fetch", vi.fn(async () => (failing
        ? { ok: false, status: 500, text: async () => "{}" }
        : {
          ok: true,
          status: 200,
          text: async () => JSON.stringify({
            cedar_ember: {
              eligible: true,
              next_grant_id: "grant_a",
              grants: [{ id: "grant_a", resets_left: 1, usable_now: true }],
            },
          }),
        })));

      await _testing.probeClaudeResetCredits({ logger: logger as never, configHome: workHome, force: true });
      expect(_testing.readCachedClaudeResetCredits(workHome)?.availableCount).toBe(1);

      // A 500 is not a confirmed zero balance: the live control must survive it.
      failing = true;
      await _testing.probeClaudeResetCredits({ logger: logger as never, configHome: workHome, force: true });
      expect(_testing.readCachedClaudeResetCredits(workHome)?.availableCount).toBe(1);
    } finally {
      setPlatform(originalPlatform);
      vi.unstubAllGlobals();
    }
  });

  it("repeats an unconfirmed Claude claim for the same kind without leaking to another kind", async () => {
    const originalPlatform = process.platform;
    setPlatform("linux");
    try {
      writeClaudeCredentials(workHome, "work-token");
      writeJson(path.join(workHome, ".claude.json"), {
        oauthAccount: { emailAddress: "work@example.com", organizationUuid: "org-1" },
      });
      const bodies: Array<{ grant_id: string; request_id: string }> = [];
      let fableGrant = "grant_fable_a";
      let claimStatus = 500;
      vi.stubGlobal("fetch", vi.fn(async (_url: string, init?: { method?: string; body?: string }) => {
        if (init?.method === "POST") {
          bodies.push(JSON.parse(String(init.body)));
          return {
            ok: claimStatus === 200,
            status: claimStatus,
            text: async () => JSON.stringify(claimStatus === 200 ? { result: "reset" } : {}),
          };
        }
        return {
          ok: true,
          status: 200,
          text: async () => JSON.stringify({
            cedar_ember: {
              eligible: true,
              next_grant_id: "grant_full",
              grants: [
                { id: "grant_full", type: "full", resets_left: 1, usable_now: true },
                { id: fableGrant, type: "full", gives_back_weekly: true, resets_left: 1, usable_now: true },
              ],
            },
          }),
        };
      }));

      await _testing.probeClaudeResetCredits({ logger: logger as never, configHome: workHome, force: true });
      await expect(_testing.spendClaudeResetCredit({ logger: logger as never, configHome: workHome, expectedKind: "fable" }))
        .resolves.toMatchObject({ status: "failure" });

      // A later probe selects a different Fable grant; spending Full must claim
      // Full's own grant (never Fable's held claim), and retrying Fable must
      // repeat Fable's original grant and request id.
      fableGrant = "grant_fable_b";
      await _testing.probeClaudeResetCredits({ logger: logger as never, configHome: workHome, force: true });
      claimStatus = 200;
      await expect(_testing.spendClaudeResetCredit({ logger: logger as never, configHome: workHome, expectedKind: "full" }))
        .resolves.toEqual({ ok: true, status: "reset" });
      await expect(_testing.spendClaudeResetCredit({ logger: logger as never, configHome: workHome, expectedKind: "fable" }))
        .resolves.toEqual({ ok: true, status: "reset" });

      expect(bodies).toHaveLength(3);
      expect(bodies[1]?.grant_id).toBe("grant_full");
      expect(bodies[1]?.request_id).not.toBe(bodies[0]?.request_id);
      expect(bodies[2]).toEqual(bodies[0]);
      expect(bodies[2]?.grant_id).toBe("grant_fable_a");
    } finally {
      setPlatform(originalPlatform);
      vi.unstubAllGlobals();
    }
  });

  it("shares an unconfirmed omitted-kind Claude claim with explicit-kind and omitted-kind retries", async () => {
    const originalPlatform = process.platform;
    setPlatform("linux");
    try {
      writeClaudeCredentials(workHome, "work-token");
      writeJson(path.join(workHome, ".claude.json"), {
        oauthAccount: { emailAddress: "work@example.com", organizationUuid: "org-1" },
      });
      const bodies: Array<{ grant_id: string; request_id: string }> = [];
      let nextGrantId = "grant_full";
      let claimStatus = 500;
      vi.stubGlobal("fetch", vi.fn(async (_url: string, init?: { method?: string; body?: string }) => {
        if (init?.method === "POST") {
          bodies.push(JSON.parse(String(init.body)));
          return {
            ok: claimStatus === 200,
            status: claimStatus,
            text: async () => JSON.stringify(claimStatus === 200 ? { result: "reset" } : {}),
          };
        }
        return {
          ok: true,
          status: 200,
          text: async () => JSON.stringify({
            cedar_ember: {
              eligible: true,
              next_grant_id: nextGrantId,
              grants: [
                { id: "grant_full", type: "full", resets_left: 1, usable_now: true },
                { id: "grant_fable", type: "full", gives_back_weekly: true, resets_left: 1, usable_now: true },
              ],
            },
          }),
        };
      }));

      await _testing.probeClaudeResetCredits({ logger: logger as never, configHome: workHome, force: true });
      // Older client sends no kind -> selects `full` (`grant_full`) and gets 500.
      await expect(_testing.spendClaudeResetCredit({ logger: logger as never, configHome: workHome }))
        .resolves.toMatchObject({ status: "failure" });

      // Even if a later probe changes `next_grant_id` to `grant_fable`, an
      // omitted-kind retry still repeats the original `grant_full` claim, and
      // a newer client retrying `full` shares that exact same request id.
      nextGrantId = "grant_fable";
      await _testing.probeClaudeResetCredits({ logger: logger as never, configHome: workHome, force: true });
      await expect(_testing.spendClaudeResetCredit({ logger: logger as never, configHome: workHome }))
        .resolves.toMatchObject({ status: "failure" });

      claimStatus = 200;
      await expect(_testing.spendClaudeResetCredit({ logger: logger as never, configHome: workHome, expectedKind: "full" }))
        .resolves.toEqual({ ok: true, status: "reset" });

      expect(bodies).toHaveLength(3);
      expect(bodies[0]?.grant_id).toBe("grant_full");
      expect(bodies[1]).toEqual(bodies[0]);
      expect(bodies[2]).toEqual(bodies[0]);
    } finally {
      setPlatform(originalPlatform);
      vi.unstubAllGlobals();
    }
  });

  it("backs a rate-limited account off without silencing its sibling", async () => {
    // Dedicated account ids: the cooldown is keyed by account id and outlives
    // one poll, so reusing "claude"/"work" here would leak it into the tests
    // around this one.
    const throttledHome = path.join(tempHome, "provider-homes", "claude", "rx-a");
    const healthyHome = path.join(tempHome, "provider-homes", "claude", "rx-b");
    fs.mkdirSync(throttledHome, { recursive: true });
    fs.mkdirSync(healthyHome, { recursive: true });
    writeClaudeCredentials(throttledHome, "rx-a-token");
    writeClaudeCredentials(healthyHome, "rx-b-token");
    const throttled = { id: "rx-a", label: "A", configHome: throttledHome, isDefault: true };
    const healthy = { id: "rx-b", label: "B", configHome: healthyHome, isDefault: false };
    const seen: string[] = [];
    vi.stubGlobal("fetch", vi.fn(async (_url: string, init: { headers: Record<string, string> }) => {
      const token = init.headers.Authorization.replace("Bearer ", "");
      seen.push(token);
      if (token === "rx-a-token") {
        return {
          ok: false,
          status: 429,
          headers: { get: (name: string) => (name.toLowerCase() === "retry-after" ? "300" : null) },
          json: async () => ({}),
        };
      }
      return {
        ok: true,
        status: 200,
        headers: { get: () => null },
        json: async () => claudeUsageBody(60),
      };
    }));

    const first = await _testing.pollClaudeUsage(
      logger as never,
      { reason: "automatic" },
      [throttled, healthy],
    );
    expect(first.errors).toContain("claude: API returned 429");
    expect(first.windows.every((window) => window.accountId === "claude:rx-b")).toBe(true);
    expect(first).toMatchObject({ freshWindowCount: 2 });

    // The next pass asks the healthy account again and does not touch the
    // throttled one until its own retry-after elapses.
    const second = await _testing.pollClaudeUsage(
      logger as never,
      { reason: "automatic" },
      [throttled, healthy],
    );
    expect(seen.filter((token) => token === "rx-a-token")).toHaveLength(1);
    expect(seen.filter((token) => token === "rx-b-token")).toHaveLength(2);
    expect(second.errors).toEqual([]);
    expect(second.windows.every((window) => window.accountId === "claude:rx-b")).toBe(true);
    expect(second).toMatchObject({ freshWindowCount: 2 });
  });

  it("keeps a skipped default account's last reading while its sibling reads fresh", async () => {
    const defaultHome = path.join(tempHome, "provider-homes", "claude", "rx-skip-a");
    const siblingHome = path.join(tempHome, "provider-homes", "claude", "rx-skip-b");
    fs.mkdirSync(defaultHome, { recursive: true });
    fs.mkdirSync(siblingHome, { recursive: true });
    writeClaudeCredentials(defaultHome, "rx-skip-a-token");
    writeClaudeCredentials(siblingHome, "rx-skip-b-token");
    const accountDefault = { id: "rx-skip-a", label: "A", configHome: defaultHome, isDefault: true };
    const sibling = { id: "rx-skip-b", label: "B", configHome: siblingHome, isDefault: false };
    let throttled = false;
    const seen: string[] = [];
    vi.stubGlobal("fetch", vi.fn(async (_url: string, init: { headers: Record<string, string> }) => {
      const token = init.headers.Authorization.replace("Bearer ", "");
      seen.push(token);
      if (throttled && token === "rx-skip-a-token") {
        return {
          ok: false,
          status: 429,
          headers: { get: (name: string) => (name.toLowerCase() === "retry-after" ? "300" : null) },
          json: async () => ({}),
        };
      }
      return {
        ok: true,
        status: 200,
        headers: { get: () => null },
        json: async () => claudeUsageBody(30),
      };
    }));

    const service = createUsageTrackingService({
      logger,
      dependencies: {
        listProviderInstances: (provider) => (provider === "claude" ? [accountDefault, sibling] : []),
        ...scannerStubs(),
      },
    });

    const clean = await service.poll({ reason: "automatic" });
    expect(clean.windows.filter((window) => window.provider === "claude")).toHaveLength(4);

    // The default is throttled but keeps its carried reading.
    throttled = true;
    const degraded = await service.poll({ reason: "automatic" });
    expect(degraded.windows.filter((window) => window.accountId === "claude:rx-skip-a")).toHaveLength(2);

    // Next pass: the default is inside its own cooldown and its sibling reads
    // fresh. The skipped account must carry its previous windows, not vanish —
    // and with numbers on the row there is no throttle notice.
    const skipped = await service.poll({ reason: "automatic" });
    expect(skipped.windows.filter((window) => window.accountId === "claude:rx-skip-a")).toHaveLength(2);
    expect(skipped.accounts?.find((account) => account.id === "claude:rx-skip-a")?.notice).toBeUndefined();
    expect(seen.filter((token) => token === "rx-skip-a-token")).toHaveLength(2);

    service.dispose();
  });

  it("does not let carried windows clear the provider's backoff", async () => {
    const accountAHome = path.join(tempHome, "provider-homes", "claude", "rx-c");
    const accountBHome = path.join(tempHome, "provider-homes", "claude", "rx-d");
    fs.mkdirSync(accountAHome, { recursive: true });
    fs.mkdirSync(accountBHome, { recursive: true });
    writeClaudeCredentials(accountAHome, "rx-c-token");
    writeClaudeCredentials(accountBHome, "rx-d-token");
    const accountA = { id: "rx-c", label: "C", configHome: accountAHome, isDefault: true };
    const accountB = { id: "rx-d", label: "D", configHome: accountBHome, isDefault: false };
    let failing = false;
    // Count only the quota reads: the reset-credit probe hits the same route
    // with query params, and it runs on Linux (gated off on macOS), so counting
    // every fetch made this test platform-dependent.
    const usageCalls: string[] = [];
    vi.stubGlobal("fetch", vi.fn(async (url: string) => {
      if (String(url).endsWith("/api/oauth/usage")) usageCalls.push(String(url));
      if (!failing) {
        return {
          ok: true,
          status: 200,
          headers: { get: () => null },
          json: async () => claudeUsageBody(30),
        };
      }
      return { ok: false, status: 500, headers: { get: () => null }, json: async () => ({}) };
    }));

    const service = createUsageTrackingService({
      logger,
      dependencies: {
        listProviderInstances: (provider) => (provider === "claude" ? [accountA, accountB] : []),
        ...scannerStubs(),
      },
    });

    const fresh = await service.poll({ reason: "automatic" });
    expect(fresh.windows.filter((window) => window.provider === "claude")).toHaveLength(4);
    expect(usageCalls).toHaveLength(2);

    failing = true;
    const degraded = await service.poll({ reason: "automatic" });
    // Both accounts answered with an error, so every window on the page is a
    // carried reading — for the default account too, not just the secondary.
    expect(degraded.windows.filter((window) => window.provider === "claude")).toHaveLength(4);
    expect(degraded.errors.filter((entry) => entry.includes("500"))).toHaveLength(2);
    // Nothing was read live, so the provider must not claim "ok" over carried
    // numbers: the row keeps them with an explicit stale state.
    expect(degraded.providerStatus?.claude?.state).toBe("stale");
    expect(degraded.providerStatus?.claude?.message).toContain("Couldn't refresh Claude");
    // 500 is retried once per account, so this pass costs four requests.
    expect(usageCalls).toHaveLength(6);

    // The very next automatic pass must honour the backoff: carried windows are
    // not evidence that the provider was reached.
    const skipped = await service.poll({ reason: "automatic" });
    expect(usageCalls).toHaveLength(6);
    expect(skipped.windows.filter((window) => window.provider === "claude")).toHaveLength(4);

    service.dispose();
  });
});

describe("consumeCodexResetCredit", () => {
  const outcomeChild = (outcome: string) => createFakeCodexChild({
    stdout: `${JSON.stringify({ jsonrpc: "2.0", id: 1, result: { outcome } })}\n`,
  });

  beforeEach(() => {
    mockState.resolveCodexExecutable.mockReturnValue({ path: "/ade-test/tools/codex", source: "path" });
  });

  it("sends one consume request carrying an idempotency key", async () => {
    const fake = outcomeChild("reset");
    mockState.spawn.mockReturnValue(fake.child);
    const logger = createLogger();

    const result = await consumeCodexResetCredit({ logger: logger as any, configHome: "/tmp/codex-a" });

    expect(result).toEqual({ ok: true, status: "reset" });
    const lines = fake.written.join("").trim().split("\n");
    const consume = JSON.parse(lines[lines.length - 1]!);
    expect(consume.method).toBe("account/rateLimitResetCredit/consume");
    expect(typeof consume.params.idempotencyKey).toBe("string");
    expect(consume.params.idempotencyKey.length).toBeGreaterThan(0);
  });

  it("reports a non-success outcome with its own sentence and ok:false", async () => {
    for (const [outcome, message] of [
      ["nothingToReset", "Nothing to reset — this account is not over a limit."],
      ["noCredit", "No reset credit is banked on this account."],
      ["alreadyRedeemed", "That reset credit was already redeemed."],
    ] as const) {
      mockState.spawn.mockReturnValue(outcomeChild(outcome).child);
      const result = await consumeCodexResetCredit({
        logger: createLogger() as any,
        configHome: `/tmp/codex-${outcome}`,
      });
      expect(result).toEqual({ ok: false, status: outcome, message });
    }
  });

  it("never reports success for an answer it cannot read", async () => {
    mockState.spawn.mockReturnValue(outcomeChild("somethingNew").child);
    const result = await consumeCodexResetCredit({
      logger: createLogger() as any,
      configHome: "/tmp/codex-unknown",
    });
    expect(result.ok).toBe(false);
    expect(result.status).toBe("failure");
  });

  it("reuses the idempotency key after a failure so a retry cannot burn two credits", async () => {
    const home = "/tmp/codex-retry";
    const failing = createFakeCodexChild({ closeCode: 1 });
    mockState.spawn.mockReturnValue(failing.child);
    const first = await consumeCodexResetCredit({ logger: createLogger() as any, configHome: home });
    expect(first.ok).toBe(false);
    const firstKey = JSON.parse(failing.written.join("").trim().split("\n").pop()!).params.idempotencyKey;

    const succeeding = outcomeChild("reset");
    mockState.spawn.mockReturnValue(succeeding.child);
    const second = await consumeCodexResetCredit({ logger: createLogger() as any, configHome: home });
    expect(second).toEqual({ ok: true, status: "reset" });
    const secondKey = JSON.parse(succeeding.written.join("").trim().split("\n").pop()!).params.idempotencyKey;
    expect(secondKey).toBe(firstKey);

    // An outcome arrived, so the key has done its job: the next spend is a new
    // intent and must not reuse it.
    const third = outcomeChild("nothingToReset");
    mockState.spawn.mockReturnValue(third.child);
    await consumeCodexResetCredit({ logger: createLogger() as any, configHome: home });
    const thirdKey = JSON.parse(third.written.join("").trim().split("\n").pop()!).params.idempotencyKey;
    expect(thirdKey).not.toBe(firstKey);
  });

  it("fails loudly rather than silently when the codex binary is missing", async () => {
    mockState.resolveCodexExecutable.mockReturnValue({ path: "", source: "path" });
    const result = await consumeCodexResetCredit({
      logger: createLogger() as any,
      configHome: "/tmp/codex-missing",
    });
    expect(result.ok).toBe(false);
    expect(mockState.spawn).not.toHaveBeenCalled();
  });
});
