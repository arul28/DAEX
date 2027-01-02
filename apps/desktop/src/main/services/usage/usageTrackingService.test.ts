import { describe, expect, it, vi, beforeEach, afterEach } from "vitest";
import { EventEmitter, once } from "node:events";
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
  probeClaude: vi.fn(),
}));

vi.mock("node:child_process", async () => {
  const actual = await vi.importActual<typeof import("node:child_process")>("node:child_process");
  return {
    ...actual,
    spawn: (...args: unknown[]) => mockState.spawn(...args),
    spawnSync: (...args: unknown[]) => mockState.spawnSync(...args),
  };
});

vi.mock("./claudeSdkUsageProbe", () => ({ probeClaudeSdkUsage: mockState.probeClaude }));

// The Claude CLI `/usage` probe runs in a pty: the process boundary.
vi.mock("node-pty", () => {
  const spawn = (...args: unknown[]) => mockState.ptySpawn(...args);
  return { spawn, default: { spawn } };
});

vi.mock("../ai/codexExecutable", () => ({
  resolveCodexExecutable: (...args: unknown[]) => mockState.resolveCodexExecutable(...args),
}));

import { adeProviderUsageHomes } from "./providerUsageHomes";
import { ingestClaudeStatusLineUsage } from "./claudeStatusLineUsage";
import { noteLiveCodexRateLimit, noteLiveClaudeRateLimit, createUsageTrackingService, isAccountRollupFetchResult, recheckSignedOutLogins, reportProviderAccountAuthFailure, reportProviderAccountAuthRestored, _testing } from "./usageTrackingService";
import { getMachineProviderInstanceStore } from "../../../../../ade-cli/src/services/providerInstances/providerInstanceStore";
import { noteProviderLoginChanged } from "../ai/providerLoginChanged";
import type { AdeUsageRollup, UsageSnapshot } from "../../../shared/types/usage";
import type { ProviderInstance } from "../../../shared/types/providerInstances";
import type { ProductAnalyticsCapture } from "../../../shared/types/productAnalytics";
import type { OnDemandQuotaReader, UsageProviderPollContext } from "./usageProviderStrategies";
import { _testing as _pricingTesting } from "./usagePricing";
// A trimmed extract of https://models.dev/api.json (id + cost only).
import MODELS_DEV_FIXTURE from "./__fixtures__/models-dev-pricing.json";
import { encodeActiveDayBits } from "../lanes/laneUsageTombstone";
import { createTurnUsageLedger, createTurnUsageLedgerStore } from "./turnUsageLedger";
import { runLedgerScanWithCompleteness, usageLedgerTranscriptRootExists, usageLedgerTranscriptRoots } from "./ledgers/localUsageLedgers";
import { usageLedgerScanners } from "./usageLedgerScanners";
import { clearProviderAccountCache } from "./providerAccountIdentity";
import type { AdeTurnUsageRecord } from "../../../shared/types";

const {
  calculatePacing,
  buildProviderWindows,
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
  mockState.probeClaude.mockReset().mockResolvedValue({ windows: [], errors: [], login: "signed_out", errorKind: "auth" });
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
            primary: { usedPercent: 17, resetsAt: "unknown" },
            secondary: { usedPercent: 64, reset_at: 1e30 },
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
    expect(result.windows).toMatchObject([
      { windowType: "five_hour", percentUsed: 17, resetsAt: "", resetsInMs: 0 },
      { windowType: "weekly", percentUsed: 64, resetsAt: "", resetsInMs: 0 },
    ]);
    expect(calculatePacing(result.windows)).toMatchObject({ resetsInHours: 0, etaHours: null });
  });

  it("keeps app-server stdin open until a delayed rate-limit reply arrives", async () => {
    const child = new EventEmitter() as any;
    const stdoutEmitter = new EventEmitter();
    const stderrEmitter = new EventEmitter();
    const stdinEmitter = new EventEmitter() as any;
    let replyDelivered = false;
    let stdinEndedBeforeReply = false;

    stdinEmitter.write = vi.fn(() => true);
    stdinEmitter.end = vi.fn(() => {
      if (!replyDelivered) {
        // A real app-server aborts the in-flight request and exits on EOF.
        stdinEndedBeforeReply = true;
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
    stdoutEmitter.emit("data", Buffer.from('{"id":2,"result":{"account":{"type":"chatgpt"}}}\n'));
    queueMicrotask(() => {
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
    });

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
    expect(result.errorKind).toBe("unavailable");
    expect(fake.child.kill).toHaveBeenCalledWith("SIGKILL");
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
      { exitCode: 1 },
    );
  });

  it("aborts a real stalled child when its last caller leaves", async () => {
    setPlatform(originalPlatform);
    const { spawn } = await vi.importActual<typeof import("node:child_process")>("node:child_process");
    const child = spawn(process.execPath, ["-e", "process.stdin.resume()"], { detached: originalPlatform !== "win32" });
    const exited = once(child, "exit");
    mockState.spawn.mockReturnValue(child);
    mockState.resolveCodexExecutable.mockReturnValue({ path: process.execPath, source: "path" });
    const first = new AbortController();
    const second = new AbortController();
    const instances = [{ id: "work", label: "Work", isDefault: true, configHome: "/work" }];
    const poll = (signal: AbortSignal) => pollCodexUsage(createLogger() as any, { reason: "user", signal }, instances);
    try {
      const firstPoll = poll(first.signal);
      const secondPoll = poll(second.signal);
      first.abort();
      expect((await firstPoll).disposition).toBe("preserve_previous");
      expect(child.killed).toBe(false);
      second.abort();
      expect((await secondPoll).disposition).toBe("preserve_previous");
      await exited;
      expect(child.exitCode !== null || child.signalCode !== null).toBe(true);
      expect(mockState.spawn).toHaveBeenCalledTimes(1);
    } finally {
      if (child.exitCode === null && child.signalCode === null) child.kill("SIGKILL");
    }
  });

  it("treats Bedrock API-key and access-key accounts as valid no-plan routes", async () => {
    setPlatform("linux");
    mockState.resolveCodexExecutable.mockReturnValue({
      path: "/ade-test/tools/codex",
      source: "tools-cache",
    });
    for (const type of ["bedrockApiKey", "bedrockAccessKeys"] as const) {
      const fake = createFakeCodexChild({
        stdout: `${JSON.stringify({ jsonrpc: "2.0", id: 2, result: { account: { type } } })}\n`,
      });
      mockState.spawn.mockReturnValueOnce(fake.child);
      const result = await pollCodexViaCliRpc(createLogger() as any);
      expect(result).toEqual({ source: "cli", login: "ok", noPlan: true, windows: [], errors: [] });
    }
  });

  it("kills a hung app-server at the deadline", async () => {
    vi.useFakeTimers();
    try {
      const fake = createFakeCodexChild({});
      fake.stdinEmitter.write.mockImplementation(() => true);
      mockState.spawn.mockReturnValue(fake.child);
      mockState.resolveCodexExecutable.mockReturnValue({ path: "codex.exe", source: "tools-cache" });
      const pending = pollCodexViaCliRpc(createLogger() as any);
      await vi.advanceTimersByTimeAsync(10_001);
      expect((await pending).errorKind).toBe("timeout");
      expect(fake.child.kill).toHaveBeenCalledWith("SIGKILL");
    } finally {
      vi.useRealTimers();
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

  it.each(["legacy", "claude"])("reads the %s account's cursor-placed panel after accepting the trust menu", async id => {
    // Claude Code 2.1 as ConPTY draws it: words placed with cursor moves, no
    // spaces, the pointer on "No, exit". Enter there quits the CLI.
    mockState.probeClaude.mockResolvedValueOnce(null); // This binary lacks get_usage.
    const configHome = id === "claude" ? path.join(tempHome, "provider-homes", "claude", "default") : path.join(tempHome, "claude-home");
    if (id === "claude") {
      vi.stubEnv("ADE_HOME", tempHome);
      vi.stubEnv("ADE_RUNTIME_PROFILE", "embedded");
      vi.stubEnv("ADE_EMBEDDED_PROVIDER_LOGINS", "isolated");
      vi.stubEnv("CLAUDE_CONFIG_DIR", path.join(tempHome, "host"));
    }
    const poll = _testing.pollClaudeUsage(createLogger(), { reason: "automatic" }, [
      { id, label: "Older CLI", configHome, isDefault: true },
    ]);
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
    expect(mockState.probeClaude).toHaveBeenCalledWith(configHome);
    expect(mockState.ptySpawn.mock.calls[0]![2].env.CLAUDE_CONFIG_DIR).toBe(configHome);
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
    const antigravityQuota: OnDemandQuotaReader = {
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
    // No such folder: this computer's own record of a Grok run does not count.
    vi.stubEnv("ADE_TOOLS_ROOT", path.join(os.tmpdir(), "ade-usage-test-no-tools"));
    const dependencies = createFastDependencies();
    const pollGrokUsage = vi.fn(async (_context?: UsageProviderPollContext) => ({
      disposition: "not_signed_in" as const, windows: [] as [], errors: [] as [],
    }));
    const grokQuota: OnDemandQuotaReader = {
      poll: pollGrokUsage, wantsRead: () => true, noteActivity: vi.fn(), isReading: () => false, requestRead: vi.fn(() => true), invalidate: vi.fn(),
    };
    const service = createUsageTrackingService({ logger: createLogger(), dependencies: { ...dependencies, grokQuota } });
    try {
      service.attachProjectScope({ key: "a", disabledProviders: () => new Set(["codex", "claude"]) });
      const scope = service.attachProjectScope({ key: "b", disabledProviders: () => new Set(["codex"]) });
      scope.start();
      // The home page shows limits by itself, and an account refresh runs unattended.
      scope.noteQuotaDemand();
      await scope.forceRefresh({ unattended: true });
      expect(pollGrokUsage.mock.calls.length).toBeGreaterThan(0);
      expect(pollGrokUsage.mock.calls.every(([context]) => context?.localOnly === true)).toBe(true);
      // Nor does a peer's pull start one.
      expect(service.getOwnLiveQuota({ triggerDemand: true }).pending).toBeUndefined();
      expect(grokQuota.requestRead).not.toHaveBeenCalled();

      await scope.forceRefresh();
      expect(pollGrokUsage.mock.calls.at(-1)?.[0]?.localOnly).toBeUndefined();
      expect(dependencies.pollClaudeUsage).toHaveBeenCalled();
      expect(dependencies.pollCodexUsage).not.toHaveBeenCalled();
    } finally {
      service.dispose();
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
      scanOpenClawLogs: vi.fn(async () => [] as never[]),
      scanOpenCodeLogs: vi.fn(async () => [] as never[]),
      scanDroidLogs: vi.fn(async () => [] as never[]),
      scanCopilotLogs: vi.fn(async () => [] as never[]),
      scanGeminiLogs: vi.fn(async () => [] as never[]),
    };
  }

  function reading(fiveHour: number, weekly = 5) {
    return {
      source: "cli", login: "ok", errors: [],
      windows: [
        { provider: "claude", windowType: "five_hour", percentUsed: fiveHour, resetsAt: "2099-03-14T02:00:00Z", resetsInMs: 0 },
        { provider: "claude", windowType: "weekly", percentUsed: weekly, resetsAt: "2099-03-20T03:00:00Z", resetsInMs: 0 },
      ],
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
  });

  afterEach(() => {
    restoreHomedir();
    restoreClaudeConfigDir();
    clearProviderAccountCache();
    vi.unstubAllGlobals();
    fs.rmSync(tempHome, { recursive: true, force: true });
  });

  function codexChild(account: unknown, result: unknown, error?: unknown, chatgptAccountId?: string) {
    mockState.resolveCodexExecutable.mockReturnValue({ path: "/ade-test/tools/codex", source: "path" });
    const fake = createFakeCodexChild({
      stdout: [
        JSON.stringify({ id: 2, result: { account, requiresOpenaiAuth: true, workspaceRouting: chatgptAccountId ? { chatgptAccountId } : null } }),
        JSON.stringify({ id: 1, result, error }),
      ].join("\n") + "\n",
    });
    mockState.spawn.mockReturnValueOnce(fake.child);
    return fake;
  }

  const chatgpt = { type: "chatgpt", email: "scoped@example.com", planType: "pro" };
  const limits = { primary: { usedPercent: 28 }, secondary: { usedPercent: 62 } };

  it("shares native reads, isolates a promoted keyring account and keeps its reset summary across sparse updates", async () => {
    const fetch = vi.fn();
    vi.stubGlobal("fetch", fetch);
    const baseHome = path.join(tempHome, "custom", "base");
    vi.stubEnv("CODEX_HOME", baseHome);
    vi.stubEnv("OPENAI_API_KEY", "fixture");
    const base = { ...defaultInstance(), id: "codex", isDefault: false };
    const work: {
      id: string; label: string; isDefault: boolean; configHome: string;
      accentColor?: string; signedIn?: boolean; account?: { email?: string; plan?: string };
    } = { ...workInstance(), isDefault: true, configHome: path.join(tempHome, "provider-homes", "codex", "work") };
    const instances = [base, work];
    codexChild({ type: "apiKey" }, { rateLimits: limits });
    const scoped = codexChild(chatgpt, {
      rateLimits: { ...limits, spendControlReached: true },
      rateLimitsByLimitId: { codex: limits, other: { primary: { usedPercent: 99 } } },
      rateLimitResetCredits: { availableCount: 3, credits: [{ status: "available", expiresAt: 4102444800 }] },
    }, undefined, "team");
    const service = createUsageTrackingService({
      logger, dependencies: { ...scannerStubs(), listProviderInstances: (provider) => provider === "codex" ? instances : [] },
    });
    try {
      const [result, concurrent] = await Promise.all([
        pollCodexUsage(logger, { reason: "automatic" }, instances),
        pollCodexUsage(logger, { reason: "remote" }, instances),
      ]);
      expect(result.windows).toEqual(concurrent.windows);
      expect(result.absentAccounts).toEqual([{ accountId: "codex:codex", isDefault: false }]);
      expect(mockState.spawn.mock.calls.map(([, , { env }]) => [env.CODEX_HOME, env.OPENAI_API_KEY]))
        .toEqual([[baseHome, "fixture"], [work.configHome, undefined]]);
      expect(process.env.CODEX_HOME).toBe(baseHome);
      expect(scoped.written[0]).toContain("account/rateLimits/read");
      expect(JSON.parse(scoped.written[0]!.split("\n")[0]!).params.capabilities.experimentalApi).toBe(true);
      const snapshot = await service.poll();
      expect(snapshot.providerStatus?.codex).toMatchObject({ source: "cli", accountEmail: chatgpt.email, accountPlan: "ChatGPT Pro" });
      expect(snapshot.spendControlReached).toBe(true);
      expect(snapshot.accounts?.filter((a) => a.provider === "codex")).toMatchObject([
        { id: "codex:work", accountId: "team", login: "ok", resetCredits: { availableCount: 3 } },
      ]);
      expect(noteLiveCodexRateLimit("work", { rateLimits: { primary: { usedPercent: 47 } } })).toBe(true);
      expect(noteLiveCodexRateLimit("work", { rateLimits: { secondary: { usedPercent: null } } })).toBe(false);
      const live = service.getOwnLiveQuota();
      expect(live.windows.map((w) => [w.accountId, w.percentUsed])).toEqual([["codex:work", 47], ["codex:work", 62]]);
      expect(live.accounts.find((a) => a.id === "codex:work")?.resetCredits?.availableCount).toBe(3);
      expect(mockState.spawn).toHaveBeenCalledTimes(2);
      // A scoped sign-in must leave the other account's live window and credits intact.
      service.start();
      await service.poll();
      codexChild({ type: "apiKey" }, { rateLimits: limits });
      noteProviderLoginChanged("codex", { restart: { instanceIds: ["codex"] } });
      const sibling = await service.poll();
      expect(sibling.windows.map((w) => w.percentUsed)).toEqual([47, 62]);
      expect(sibling.accounts?.find((a) => a.id === "codex:work")?.resetCredits?.availableCount).toBe(3);
      expect(mockState.spawn).toHaveBeenCalledTimes(3);
      // A provider-wide recheck invalidates cached quota even if the email matches.
      work.account = { email: chatgpt.email };
      codexChild({ type: "apiKey" }, { rateLimits: limits });
      codexChild(
        { type: "chatgpt", email: "next@example.com", planType: "plus" },
        { rateLimits: { primary: { usedPercent: 12 }, secondary: { usedPercent: 19 } } },
      );
      noteProviderLoginChanged("codex", { refreshModels: false, restart: false });
      const refreshed = await service.poll();
      expect(refreshed.spendControlReached).toBeUndefined();
      expect(refreshed.accounts?.find((a) => a.id === "codex:work")?.resetCredits).toBeUndefined();
      expect(refreshed.providerStatus?.codex).toMatchObject({ accountEmail: "next@example.com", accountPlan: "ChatGPT Plus" });
      expect(refreshed.windows.map((w) => w.percentUsed)).toEqual([12, 19]);
      expect(mockState.spawn).toHaveBeenCalledTimes(5);
      expect(fetch).not.toHaveBeenCalled();
    } finally {
      service.dispose();
    }
  });

  it("refreshes stale siblings and honors manual checks without overwriting a newer turn", async () => {
    vi.useFakeTimers({ toFake: ["Date"] });
    const service = createUsageTrackingService({
      logger, dependencies: { ...scannerStubs(), listProviderInstances: (provider) => provider === "codex" ? [workInstance()] : [] },
    });
    try {
      const start = Date.now();
      const poll = (reason: UsageProviderPollContext["reason"]) =>
        pollCodexUsage(logger, { reason, pollIntervalMs: 60_000 }, [workInstance()]);
      noteLiveCodexRateLimit("work", { rateLimits: { ...limits, primary: { usedPercent: 28, resetsAt: start + 60_000 } } });
      expect((await poll("automatic")).windows.map((w) => w.percentUsed)).toEqual([28, 62]);
      expect(mockState.spawn).not.toHaveBeenCalled();
      vi.setSystemTime(start + 60_001);
      noteLiveCodexRateLimit("work", { rateLimits: { primary: { usedPercent: 32, resetsAt: "unknown" } } });
      expect(service.getOwnLiveQuota().windows).toMatchObject([{ percentUsed: 32, resetsAt: "", resetsInMs: 0 }, { percentUsed: 62 }]);
      codexChild(chatgpt, { rateLimits: { ...limits, secondary: { usedPercent: 71 } } });
      const pending = poll("automatic");
      noteLiveCodexRateLimit("work", { rateLimits: { primary: { usedPercent: 49 } } });
      expect((await pending).windows.map((w) => w.percentUsed)).toEqual([49, 71]);
      codexChild(chatgpt, { rateLimits: limits });
      expect((await poll("user")).windows.map((w) => w.percentUsed)).toEqual([28, 62]);
      // A rolling push renews both windows but never the reset inventory.
      noteLiveCodexRateLimit("work", { rateLimits: limits, rateLimitResetCredits: { availableCount: 2 } });
      const creditsDue = Date.now() + 15 * 60_000;
      vi.setSystemTime(creditsDue - 1);
      noteLiveCodexRateLimit("work", { rateLimits: limits });
      expect((await service.poll()).accounts?.find((a) => a.id === "codex:work")?.resetCredits?.availableCount).toBe(2);
      expect(mockState.spawn).toHaveBeenCalledTimes(2);
      vi.setSystemTime(creditsDue);
      noteLiveCodexRateLimit("work", { rateLimits: limits });
      codexChild(chatgpt, { rateLimits: limits, rateLimitResetCredits: { availableCount: 0 } });
      const refreshed = await service.poll({ reason: "remote" });
      expect(refreshed.accounts?.find((a) => a.id === "codex:work")?.resetCredits?.availableCount).toBe(0);
      await poll("automatic");
      expect(mockState.spawn).toHaveBeenCalledTimes(3);
      // Explicit remote refresh (Web/iOS) bypasses live cache reuse just like local manual refresh.
      codexChild(chatgpt, { rateLimits: { primary: { usedPercent: 39 }, secondary: { usedPercent: 64 } }, rateLimitResetCredits: { availableCount: 1 } });
      const remoteExplicit = await service.forceRefresh({ allowInteractiveAuth: false });
      expect(remoteExplicit.windows.map((w) => w.percentUsed)).toEqual([39, 64]);
      expect(remoteExplicit.accounts?.find((a) => a.id === "codex:work")?.resetCredits?.availableCount).toBe(1);
      expect(mockState.spawn).toHaveBeenCalledTimes(4);
      // A weekly-only plan is complete, but a stale weekly window never is.
      codexChild(chatgpt, { rateLimits: { primary: { usedPercent: 15, windowDurationMins: 10080 } } });
      await poll("user");
      expect((await poll("remote")).windows).toMatchObject([{ windowType: "weekly", percentUsed: 15 }]);
      expect(mockState.spawn).toHaveBeenCalledTimes(5);
    } finally {
      service.dispose();
      vi.useRealTimers();
    }
  });

  it("keeps an unused login absent, carries a throttled sibling and drops its throttle on auth recovery", async () => {
    const instances = [{ ...defaultInstance(), id: "codex" }, { ...workInstance(), signedIn: true }];
    const poll = (previousSnapshot?: UsageSnapshot) => pollCodexUsage(logger, { reason: "user", previousSnapshot }, instances);
    codexChild(null, undefined, { message: "authentication required" });
    codexChild(chatgpt, { rateLimits: limits });
    const previous = await poll();
    expect(previous.absentAccounts).toEqual([{ accountId: "codex:codex", isDefault: true }]);
    const snapshot: UsageSnapshot = {
      windows: previous.windows, pacing: calculatePacing(previous.windows), lastPolledAt: new Date().toISOString(),
      extraUsage: [], costs: [], errors: [],
    };
    codexChild(null, undefined);
    codexChild(chatgpt, undefined, { code: 429, message: "sensitive" });
    const throttled = await poll(snapshot);
    expect(throttled.errorKind).toBe("rate_limited");
    expect(JSON.stringify(throttled)).not.toContain("sensitive");
    const singleService = createUsageTrackingService({
      logger, dependencies: { ...scannerStubs(), listProviderInstances: (provider) => provider === "codex" ? [instances[1]!] : [] },
    });
    vi.useFakeTimers({ toFake: ["Date"] });
    try {
      // A sparse live chat update publishes live percentages without clearing the 429 cooldown.
      const spawnsBeforePush = mockState.spawn.mock.calls.length;
      const resetsAt = Math.floor(Date.now() / 1000) + 10;
      expect(noteLiveCodexRateLimit("work", { rateLimits: { primary: { usedPercent: 45, resetsAt } } })).toBe(true);
      expect(_testing.accountRateLimitNextAttemptAtMs("codex:work")).toBeGreaterThan(Date.now());
      expect(singleService.getOwnLiveQuota().windows).toMatchObject([{ accountId: "codex:work", percentUsed: 45 }]);
      expect((await singleService.poll()).windows).toMatchObject([{ accountId: "codex:work", percentUsed: 45 }]);
      expect((await singleService.forceRefresh({ allowInteractiveAuth: false })).windows)
        .toMatchObject([{ accountId: "codex:work", percentUsed: 45 }]);
      expect((await singleService.forceRefresh()).windows)
        .toMatchObject([{ accountId: "codex:work", percentUsed: 45 }]);
      vi.setSystemTime(resetsAt * 1000 + 1);
      const expired = await singleService.forceRefresh();
      expect(expired.windows.filter((w) => w.provider === "codex")).toEqual([]);
      expect(expired.providerStatus?.codex).toMatchObject({
        state: "stale", nextRetryAt: new Date(_testing.accountRateLimitNextAttemptAtMs("codex:work")).toISOString(),
      });
      expect(mockState.spawn).toHaveBeenCalledTimes(spawnsBeforePush);
    } finally {
      vi.useRealTimers();
      singleService.dispose();
    }
    codexChild(chatgpt, { rateLimits: limits });
    const carried = await poll(snapshot);
    expect(carried.windows.map((w) => w.accountId)).toEqual(["codex:codex", "codex:codex", "codex:work", "codex:work"]);
    expect(carried).toMatchObject({ freshWindowCount: 2 });
    reportProviderAccountAuthFailure("codex", "work");
    reportProviderAccountAuthRestored("codex", "work");
    codexChild(null, undefined);
    codexChild(chatgpt, { rateLimits: { primary: { usedPercent: 88 } } });
    expect((await poll(snapshot)).windows[0]).toMatchObject({ accountId: "codex:work", percentUsed: 88 });
  });

  it("keeps an unused default absent across polls but marks the loss of a previously metered login", async () => {
    const instance = { ...defaultInstance(), loginBroken: false };
    const store = getMachineProviderInstanceStore();
    const setBroken = vi.spyOn(store, "setLoginBroken").mockImplementation((_id, broken) => {
      instance.loginBroken = broken;
    });
    const service = createUsageTrackingService({
      logger, dependencies: { ...scannerStubs(), listProviderInstances: (provider) => provider === "claude" ? [instance] : [] },
    });
    try {
      for (const reason of ["automatic", "user", "user"] as const) {
        const snapshot = await service.poll({ reason });
        expect(snapshot.providerStatus?.claude).toBeUndefined();
        expect(snapshot.accounts?.some((account) => account.login === "signed_out")).toBeFalsy();
      }
      expect(mockState.probeClaude).toHaveBeenCalledTimes(3);
      expect(setBroken).not.toHaveBeenCalled();
      mockState.probeClaude.mockResolvedValueOnce(reading(50));
      await service.poll({ reason: "user" });
      await service.poll({ reason: "user" });
      expect(setBroken).toHaveBeenLastCalledWith("claude", true);
    } finally {
      service.dispose();
      setBroken.mockRestore();
    }
  });

  it("rechecks an unmetered login after 15 minutes or an explicit refresh", async () => {
    vi.useFakeTimers({ toFake: ["Date"] });
    try {
      const start = Date.now();
      const poll = (reason: UsageProviderPollContext["reason"]) => _testing.pollClaudeUsage(logger, { reason }, [workInstance()]);
      mockState.probeClaude.mockResolvedValue({ login: "ok", noPlan: true, windows: [], errors: [] });
      expect((await poll("automatic")).disposition).toBe("not_signed_in");
      vi.setSystemTime(start + 15 * 60_000 - 1);
      expect((await poll("remote")).disposition).toBe("not_signed_in");
      expect(mockState.probeClaude).toHaveBeenCalledTimes(1);
      vi.setSystemTime(start + 15 * 60_000);
      await poll("automatic");
      expect(mockState.probeClaude).toHaveBeenCalledTimes(2);
      mockState.probeClaude.mockResolvedValueOnce({ errorKind: "unavailable", windows: [], errors: ["offline"] });
      expect((await poll("user")).errorKind).toBe("unavailable");
      vi.setSystemTime(start + 16 * 60_000);
      mockState.probeClaude.mockResolvedValueOnce(reading(31));
      expect((await poll("automatic")).windows[0]?.percentUsed).toBe(31);
    } finally {
      vi.useRealTimers();
    }
  });

  it("drops Claude throttles and same-email unmetered results when a login changes", async () => {
    const accounts = [{ ...defaultInstance(), account: { email: "base@example.com" } }, workInstance()];
    const limited = { windows: [], errors: ["slow down"], errorKind: "rate_limited" } as const;
    mockState.probeClaude.mockImplementation(async (home) => home ? limited : {
      login: "ok", accountEmail: "base@example.com", noPlan: true, windows: [], errors: [],
    });
    const service = createUsageTrackingService({
      logger, dependencies: { ...scannerStubs(), listProviderInstances: (provider) => provider === "claude" ? accounts : [] },
    });
    try {
      service.start();
      await service.poll();
      expect(_testing.accountRateLimitNextAttemptAtMs("claude:work")).toBeGreaterThan(Date.now());
      _testing.noteAccountPollOutcome("codex:work", { ...limited, windows: [], errors: [] });
      mockState.probeClaude.mockImplementation(async (home) => reading(home ? 15 : 32));
      noteProviderLoginChanged("claude", { refreshModels: false, restart: false });
      expect(_testing.accountRateLimitNextAttemptAtMs("claude:work")).toBe(0);
      expect(_testing.accountRateLimitNextAttemptAtMs("codex:work")).toBeGreaterThan(Date.now());
      const result = await service.poll();
      expect(result.windows.filter((w) => w.windowType === "five_hour").map((w) => w.percentUsed)).toEqual([32, 15]);
    } finally {
      service.dispose();
    }
  });

  it("shares overlapping checks by account and keeps a promoted default on its own home", async () => {
    const fetch = vi.fn();
    vi.stubGlobal("fetch", fetch);
    mockState.probeClaude.mockImplementation(async (home) => home === workHome ? reading(60) : reading(20));
    const accounts = [{ ...defaultInstance(), isDefault: false }, { ...workInstance(), isDefault: true }];
    const [result, concurrent] = await Promise.all([
      _testing.pollClaudeUsage(logger, { reason: "automatic" }, accounts),
      _testing.pollClaudeUsage(logger, { reason: "remote" }, accounts),
    ]);
    expect(mockState.probeClaude.mock.calls).toEqual([[undefined], [workHome]]);
    expect(fetch).not.toHaveBeenCalled();
    expect(mockState.spawn).not.toHaveBeenCalled();
    expect(result.windows).toEqual(concurrent.windows);
    expect(result.windows.filter((window) => window.windowType === "five_hour")
      .map((window) => [window.accountId, window.percentUsed])).toEqual([["claude:claude", 20], ["claude:work", 60]]);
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

  it("uses live SDK and statusLine readings for Smart Balance and peer quota without a second process", async () => {
    const instances: ProviderInstance[] = [defaultInstance(), workInstance()].map((instance) => ({
      ...instance, provider: "claude", signedIn: true, createdAt: new Date(0).toISOString(),
    }));
    let smartBalance = false;
    const list = (provider?: string) => provider === "claude" ? instances : [];
    mockState.probeClaude.mockImplementation(async (home) => ({
      ...reading(home ? 95 : 20, home ? 20 : 40),
      accountEmail: home ? "work@example.com" : "base@example.com", accountPlan: "Claude Max",
      extraUsage: { provider: "claude", isEnabled: true, usedCreditsUsd: home ? 4 : 2, monthlyLimitUsd: 10, utilization: 20, currency: "usd" },
    }));
    const service = createUsageTrackingService({
      logger,
      dependencies: {
        ...scannerStubs(), listProviderInstances: list,
        providerInstanceStore: { list, getProviderSettings: () => ({ smartBalance, autoStartWindows: false }) },
      },
    });
    try {
      const first = await service.poll();
      expect(first.providerStatus?.claude).toMatchObject({ accountEmail: "base@example.com", accountPlan: "Claude Max" });
      expect(first.accounts?.find((a) => a.id === "claude:work")?.email).toBe("work@example.com");
      expect(service.peekBalancedInstance("claude")).toBeNull();
      smartBalance = true;
      expect(service.peekBalancedInstance("claude")?.instanceId).toBe("claude");
      const reset = Math.floor(Date.now() / 1000) + 3600;
      expect(noteLiveClaudeRateLimit("claude", { rateLimitType: "five_hour", utilization: 0.98, resetsAt: reset })).toBe(true);
      expect(ingestClaudeStatusLineUsage("work", JSON.stringify({ rate_limits: {
        five_hour: { used_percentage: 0.5, resets_at: reset }, seven_day: { used_percentage: 31.5, resets_at: reset + 36000 },
      } }))).toBe(true);
      expect(service.peekBalancedInstance("claude")?.instanceId).toBe("work");
      const live = service.getOwnLiveQuota().windows;
      expect(live.find((w) => w.accountId === "claude:work" && w.windowType === "five_hour"))
        .toMatchObject({ percentUsed: 0.5, resetsAt: new Date(reset * 1000).toISOString() });
      expect(live.find((w) => w.accountId === "claude:work" && w.windowType === "weekly")?.percentUsed).toBe(31.5);
      noteLiveClaudeRateLimit("claude", { rateLimitType: "overage", utilization: 0.25, overageResetsAt: reset });
      noteLiveClaudeRateLimit("work", { rateLimitType: "overage", utilization: 0.42, overageResetsAt: reset });
      expect(service.getUsageSnapshot().extraUsage[0]?.utilization).toBe(25);
      expect(service.getOwnLiveQuota().windows.find((w) => w.accountId === "claude:work" && w.windowType === "monthly"))
        .toMatchObject({ percentUsed: 42, resetsAt: new Date(reset * 1000).toISOString() });
      const refreshed = await service.poll();
      expect(refreshed.windows.filter((w) => w.accountId === "claude:claude").map((w) => w.percentUsed)).toEqual([98, 40, 25]);
      expect(refreshed.extraUsage[0]).toMatchObject({ usedCreditsUsd: 2, utilization: 25 });
      expect(mockState.probeClaude).toHaveBeenCalledTimes(2);
      const manual = await service.forceRefresh();
      expect(mockState.probeClaude).toHaveBeenCalledTimes(4);
      expect(manual.windows.filter((w) => w.windowType === "five_hour").map((w) => w.percentUsed)).toEqual([20, 95]);
      // Explicit remote refresh (Web/iOS) also bypasses Claude's cached live windows.
      const remoteExplicit = await service.forceRefresh({ allowInteractiveAuth: false });
      expect(mockState.probeClaude).toHaveBeenCalledTimes(6);
      expect(remoteExplicit.windows.filter((w) => w.windowType === "five_hour").map((w) => w.percentUsed)).toEqual([20, 95]);
      expect(ingestClaudeStatusLineUsage("work", "{")).toBe(false);
      expect(ingestClaudeStatusLineUsage("work", { rate_limits: { five_hour: { used_percentage: null } } })).toBe(false);
      expect(noteLiveClaudeRateLimit("work", { rateLimitType: "five_hour", utilization: 0.5, resetsAt: 1 })).toBe(false);
    } finally {
      service.dispose();
    }
  });

  it("fills missing or expired limits during a stream of partial turns and ages each baseline independently", async () => {
    vi.useFakeTimers({ toFake: ["Date"] });
    try {
      const start = Date.now();
      const live = () => noteLiveClaudeRateLimit("work", {
        rateLimitType: "five_hour", utilization: 0.32, resetsAt: start / 1000 + 3600,
      });
      const poll = () => _testing.pollClaudeUsage(logger, { reason: "automatic", pollIntervalMs: 60_000 }, [workInstance()]);
      const partial = reading(0, 12);
      partial.windows = partial.windows.filter((window) => window.windowType === "weekly");
      partial.windows[0]!.resetsAt = new Date(start + 10_000).toISOString();
      mockState.probeClaude.mockResolvedValueOnce(partial).mockResolvedValueOnce(reading(33, 13)).mockResolvedValueOnce(reading(36, 16));
      live();
      expect((await poll()).windows).toMatchObject([
        { windowType: "weekly", percentUsed: 12 }, { windowType: "five_hour", percentUsed: 32 },
      ]);
      vi.setSystemTime(start + 10_001);
      live();
      expect((await poll()).windows.map((w) => w.percentUsed)).toEqual([33, 13]);
      vi.setSystemTime(start + 40_000);
      live();
      noteLiveClaudeRateLimit("work", { rateLimitType: "seven_day_opus", utilization: 0.9 });
      expect((await poll()).windows.find((w) => w.windowType === "weekly")).toMatchObject({
        readAt: new Date(start + 10_001).toISOString(), percentUsed: 13, modelBreakdown: { opus: 90 },
      });
      expect(mockState.probeClaude).toHaveBeenCalledTimes(2);
      vi.setSystemTime(start + 70_002);
      live();
      expect((await poll()).windows.map((w) => w.percentUsed)).toEqual([36, 16]);
      expect(mockState.probeClaude).toHaveBeenCalledTimes(3);
    } finally {
      vi.useRealTimers();
    }
  });

  it("keeps a turn newer than the pending probe and resumes probing only after the poll interval", async () => {
    vi.useFakeTimers({ toFake: ["Date"] });
    try {
      const ctx = { reason: "automatic" as const, pollIntervalMs: 300_000 };
      const instances = [workInstance()];
      const now = Date.now();
      mockState.probeClaude.mockResolvedValueOnce(reading(21)).mockResolvedValueOnce(reading(50));
      const check = _testing.pollClaudeUsage(logger, ctx, instances);
      noteLiveClaudeRateLimit("work", { rateLimitType: "seven_day", utilization: 0.4, resetsAt: now / 1000 + 3600 });
      expect((await check).windows.map((w) => w.percentUsed)).toEqual([21, 40]);
      vi.setSystemTime(now + 299_999);
      expect((await _testing.pollClaudeUsage(logger, ctx, instances)).windows.map((w) => w.percentUsed)).toEqual([21, 40]);
      expect(mockState.probeClaude).toHaveBeenCalledTimes(1);
      vi.setSystemTime(now + 300_001);
      const refresh = _testing.pollClaudeUsage(logger, ctx, instances);
      noteLiveClaudeRateLimit("work", { rateLimitType: "five_hour", utilization: 0.54, resetsAt: now / 1000 + 3600 });
      expect((await refresh).windows.map((w) => w.percentUsed)).toEqual([54, 5]);
      expect(mockState.probeClaude).toHaveBeenCalledTimes(2);
    } finally {
      vi.useRealTimers();
    }
  });

  it("merges a model-only turn during a full read without reviving its old weekly total", async () => {
    const accounts = [workInstance()];
    mockState.probeClaude.mockResolvedValueOnce(reading(21, 13)).mockResolvedValueOnce(reading(24, 17));
    await _testing.pollClaudeUsage(logger, { reason: "user" }, accounts);
    const refresh = _testing.pollClaudeUsage(logger, { reason: "user" }, accounts);
    noteLiveClaudeRateLimit("work", { rateLimitType: "seven_day_sonnet", utilization: 0.74 });
    expect((await refresh).windows.find(w => w.windowType === "weekly")).toMatchObject({
      percentUsed: 17, modelBreakdown: { sonnet: 74 },
    });
  });

  it("keeps an overlapping quota probe when a healthy turn confirms the existing login", async () => {
    const instances = [workInstance()];
    mockState.probeClaude.mockResolvedValueOnce(reading(25)).mockResolvedValueOnce(reading(83));
    await _testing.pollClaudeUsage(logger, { reason: "user" }, instances);
    const pending = _testing.pollClaudeUsage(logger, { reason: "user" }, instances);
    reportProviderAccountAuthRestored("claude", "work");
    expect((await pending).windows[0]).toMatchObject({ accountId: "claude:work", percentUsed: 83 });
  });

  it("keeps newer turn verdicts over late checks and verifies a new sign-in through Claude Code", async () => {
    const instance = { ...workInstance(), signedIn: true };
    const store = getMachineProviderInstanceStore();
    const list = vi.spyOn(store, "list").mockReturnValue([{ ...instance, provider: "claude", createdAt: new Date(0).toISOString(), loginBroken: true }]);
    const setBroken = vi.spyOn(store, "setLoginBroken").mockImplementation(() => {});
    try {
      mockState.probeClaude.mockResolvedValueOnce(reading(25));
      const pending = _testing.pollClaudeUsage(logger, { reason: "user" }, [instance]);
      reportProviderAccountAuthFailure("claude", "work");
      expect((await pending).disposition).toBe("preserve_previous");
      expect(setBroken).toHaveBeenLastCalledWith("work", true);
      const recheck = recheckSignedOutLogins({ provider: "claude", instanceId: "work" });
      reportProviderAccountAuthRestored("claude", "work");
      expect(await recheck).toEqual([]);
      expect(setBroken).toHaveBeenLastCalledWith("work", false);
      reportProviderAccountAuthFailure("claude", "work");
      mockState.probeClaude.mockResolvedValueOnce(reading(42));
      expect(await recheckSignedOutLogins({ instanceId: "work", afterLogin: true })).toEqual(["work"]);
      expect(setBroken).toHaveBeenLastCalledWith("work", false);
    } finally {
      list.mockRestore();
      setBroken.mockRestore();
    }
  });

  it("uses the current disk login for live overage before the first native reading", async () => {
    const primary = defaultInstance();
    writeClaudeAccount(primary.configHome, "a@example.com");
    const extraUsage = { provider: "claude", isEnabled: true, usedCreditsUsd: 4, monthlyLimitUsd: 10, utilization: 40, currency: "usd" };
    mockState.probeClaude.mockResolvedValueOnce({ ...reading(35), extraUsage, accountEmail: "a@example.com" });
    const service = createUsageTrackingService({
      logger, dependencies: { ...scannerStubs(), listProviderInstances: provider => provider === "claude" ? [primary] : [] },
    });
    try {
      expect((await service.poll()).extraUsage).toEqual([extraUsage]);
      // Keep the snapshot but lose the in-memory readings, as on restart.
      _testing.resetAccountRateLimitsForTest();
      const resetsAt = Math.floor(Date.now() / 1000) + 3600;
      noteLiveClaudeRateLimit("claude", { rateLimitType: "five_hour", utilization: 0.3, resetsAt });
      noteLiveClaudeRateLimit("claude", { rateLimitType: "seven_day", utilization: 0.5, resetsAt });
      noteLiveClaudeRateLimit("claude", { rateLimitType: "overage", utilization: 0.6, resetsAt });
      const updated = [{ ...extraUsage, utilization: 60 }];
      await vi.waitFor(() => expect(service.getUsageSnapshot().extraUsage).toEqual(updated));
      expect((await service.poll()).extraUsage).toEqual(updated);
      writeClaudeAccount(primary.configHome, "b@example.com");
      noteLiveClaudeRateLimit("claude", { rateLimitType: "overage", utilization: 0.7, resetsAt });
      await vi.waitFor(() => expect(service.getUsageSnapshot().extraUsage).toEqual([]));
    } finally { service.dispose(); }
  });

  it("keeps the spending card through a transient failure and drops it on a switch to an unmetered login", async () => {
    const extraUsage = { provider: "claude", isEnabled: true, usedCreditsUsd: 4, monthlyLimitUsd: 10, utilization: 40, currency: "usd" };
    mockState.probeClaude
      .mockResolvedValueOnce({ ...reading(35), extraUsage })
      .mockResolvedValueOnce({ windows: [], errors: ["offline"], errorKind: "unavailable" })
      .mockResolvedValueOnce({ login: "ok", noPlan: true, windows: [], errors: [] });
    const service = createUsageTrackingService({
      logger, dependencies: { ...scannerStubs(), listProviderInstances: (provider) => provider === "claude" ? [defaultInstance()] : [] },
    });
    try {
      expect((await service.poll()).extraUsage).toEqual([extraUsage]);
      expect((await service.poll({ reason: "user" })).extraUsage).toEqual([extraUsage]);
      expect((await service.poll()).extraUsage).toEqual([extraUsage]);
      const switched = await service.poll({ reason: "user" });
      expect(switched.providerStatus?.claude).toBeUndefined();
      expect(switched.extraUsage).toEqual([]);
      expect(switched.windows).toEqual([]);
    } finally {
      service.dispose();
    }
  });

  it.each(["claude", "work"])("preserves only the cooling account %s when its sibling loses its meter", async (coolingId) => {
    const extraUsage = { provider: "claude", isEnabled: true, usedCreditsUsd: 4, monthlyLimitUsd: 10, utilization: 40, currency: "usd" };
    const instances = [defaultInstance(), workInstance()];
    const service = createUsageTrackingService({
      logger, dependencies: { ...scannerStubs(), listProviderInstances: (provider) => provider === "claude" ? instances : [] },
    });
    try {
      mockState.probeClaude.mockImplementation(async (home) => home ? reading(61) : { ...reading(20), extraUsage });
      const first = await service.poll();
      const cooling = first.windows.filter((window) => window.accountId === `claude:${coolingId}`);
      expect(cooling).toHaveLength(2);
      _testing.noteAccountPollOutcome(`claude:${coolingId}`, { windows: [], errors: ["slow down"], errorKind: "rate_limited" });
      mockState.probeClaude.mockResolvedValue({ login: "ok", noPlan: true, windows: [], errors: [] });
      const switched = await service.poll({ reason: "user" });
      expect(mockState.probeClaude).toHaveBeenCalledTimes(3);
      expect(switched.providerStatus?.claude).toBeDefined();
      expect(switched.windows.map(({ accountId, readAt, percentUsed }) => [accountId, readAt, percentUsed]))
        .toEqual(cooling.map(({ accountId, readAt, percentUsed }) => [accountId, readAt, percentUsed]));
      expect(switched.extraUsage).toEqual(coolingId === "claude" ? [extraUsage] : []);
    } finally {
      service.dispose();
    }
  });

  it("carries failed readings and backs off one account without silencing its sibling", async () => {
    let failing = false;
    mockState.probeClaude.mockImplementation(async (home) => failing && home === workHome
      ? { windows: [], errors: ["rate limited"], errorKind: "rate_limited" }
      : reading(home ? 61 : 20));
    const service = createUsageTrackingService({
      logger, dependencies: { ...scannerStubs(), listProviderInstances: (provider) => provider === "claude" ? [defaultInstance(), workInstance()] : [] },
    });
    try {
      const first = await service.poll();
      const work = (snapshot: UsageSnapshot) => snapshot.windows.filter((window) => window.accountId === "claude:work");
      failing = true;
      const degraded = await service.poll({ reason: "user" });
      expect(degraded.errors).toContain("rate limited");
      const next = await service.poll({ reason: "user" });
      expect(next.errors).toEqual([]);
      expect(work(next).map((w) => w.readAt)).toEqual(work(first).map((w) => w.readAt));
      expect(work(next).map((w) => w.percentUsed)).toEqual([61, 5]);
      expect(mockState.probeClaude.mock.calls).toEqual([[undefined], [workHome], [undefined], [workHome], [undefined]]);
      mockState.probeClaude.mockResolvedValue({ windows: [], errors: ["network"], errorKind: "network" });
      const failed = await service.poll({ reason: "user" });
      expect(failed.providerStatus?.claude?.state).toBe("stale");
      expect((await service.poll()).windows).toHaveLength(4);
      expect(mockState.probeClaude).toHaveBeenCalledTimes(6);
    } finally {
      service.dispose();
    }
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
        result: { windows: [], errors: ["codex: usage unavailable"], errorKind: "network" },
      },
      { instance: { ...workInstance() }, result: null },
    ], previous);

    expect(result.windows).toEqual([]);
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
          errors: ["codex: usage unavailable"],
          errorKind: "network",
        },
      },
    ], previous);

    expect(result.windows.map((window) => [window.accountId, window.percentUsed])).toEqual([
      ["codex:codex", 18],
      ["codex:work", 42],
    ]);
    expect(result.errors).toEqual(["codex: usage unavailable"]);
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

  it("refuses Claude reset claims even from an old snapshot without contacting the provider", async () => {
    const { service, launches } = resetCreditService();
    const fetch = vi.fn();
    vi.stubGlobal("fetch", fetch);
    try {
      await expect(service.consumeResetCredit({ accountId: "claude:work" })).resolves.toMatchObject({ ok: false, status: "failure" });
      await expect(service.consumeOwnResetCredit({ accountId: "claude:work" })).resolves.toMatchObject({ ok: false, status: "failure" });
      expect(launches).toEqual([]);
      expect(fetch).not.toHaveBeenCalled();
    } finally {
      service.dispose();
    }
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
