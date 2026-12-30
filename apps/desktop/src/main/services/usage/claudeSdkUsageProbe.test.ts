import type { ChildProcess } from "node:child_process";
import { once } from "node:events";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import * as processExecution from "../shared/processExecution";
import { OffThreadChild, offThreadSpawnEnabled } from "../shared/offThreadSpawn";
import { probeClaudeSdkUsage } from "./claudeSdkUsageProbe";

const query = vi.hoisted(() => vi.fn());
vi.mock("../ai/claudeSdkLoader", () => ({ loadClaudeSdk: async () => ({ query }) }));

describe("Claude Code usage control channel", () => {
  const close = vi.fn();
  const initializationResult = vi.fn();
  const usage = vi.fn();
  const stream = { close, initializationResult, usage_EXPERIMENTAL_MAY_CHANGE_DO_NOT_RELY_ON_THIS_API_YET: usage };

  beforeEach(() => {
    vi.stubEnv("CLAUDE_CODE_EXECUTABLE_PATH", "/pinned/claude");
    vi.stubEnv("CLAUDE_CONFIG_DIR", "/home/.ade/provider-homes/claude/another");
    vi.stubEnv("CLAUDE_CODE_OAUTH_TOKEN", "unrelated");
    initializationResult.mockResolvedValue({ account: { email: "person@example.com", subscriptionType: "max" } });
    query.mockReturnValue(stream);
  });

  afterEach(() => {
    vi.resetAllMocks();
    vi.unstubAllEnvs();
    vi.useRealTimers();
  });

  it("keeps stdin turn-free, isolates accounts and preserves low percentages, models and spend", async () => {
    usage.mockResolvedValue({
      rate_limits_available: true,
      rate_limits: {
        five_hour: { utilization: 0.5, resets_at: "2099-01-01T04:00:00Z" },
        seven_day: { utilization: 100, utilization_precise: 99.7, resets_at: "2099-01-07T00:00:00Z" },
        seven_day_opus: { utilization: 64 },
        seven_day_oauth_apps: { utilization: null },
        model_scoped: [{ display_name: "Fable", utilization: 42 }, { display_name: "Unknown", utilization: null }],
        extra_usage: { is_enabled: true, used_credits: 56, monthly_limit: 1000, currency: "usd" },
      },
    });
    const result = await probeClaudeSdkUsage();
    expect(result).toMatchObject({
      login: "ok", accountEmail: "person@example.com", accountPlan: "Claude Max",
      extraUsage: { usedCreditsUsd: 0.56, monthlyLimitUsd: 10 },
      windows: [
        { windowType: "five_hour", percentUsed: 0.5 },
        { windowType: "weekly", percentUsed: 100, modelBreakdown: { Fable: 42, opus: 64 } },
        { windowType: "monthly", label: "Extra usage" },
      ],
    });
    expect(result?.windows[2]?.percentUsed).toBeCloseTo(5.6);
    const { prompt, options } = query.mock.calls[0]![0];
    expect(options).toMatchObject({ pathToClaudeCodeExecutable: "/pinned/claude", tools: [], settingSources: [], strictMcpConfig: true, persistSession: false });
    expect(options.env.CLAUDE_CONFIG_DIR).toBeUndefined();
    expect(options.env.CLAUDE_CODE_OAUTH_TOKEN).toBeUndefined();
    expect(options.abortController.signal.aborted).toBe(true);
    await expect(prompt.next()).resolves.toMatchObject({ done: true });
    expect(usage).toHaveBeenCalledWith({ skipBehaviors: true });
    expect(close).toHaveBeenCalledTimes(1);

    query.mockReturnValue({ close, initializationResult, getUsage: usage });
    usage.mockResolvedValue({
      rate_limits_available: true, rate_limits: {
        spend: {
          enabled: true, used: { amount_minor: 1234, exponent: 3, currency: "USD" },
          limit: { amount_minor: 10000, exponent: 3, currency: "USD" },
        },
      },
    });
    expect((await probeClaudeSdkUsage("/work"))?.extraUsage).toMatchObject({ usedCreditsUsd: 1.234, monthlyLimitUsd: 10 });
    expect(query.mock.calls[1]![0].options.env.CLAUDE_CONFIG_DIR).toBe("/work");
    expect(process.env.CLAUDE_CONFIG_DIR).toBe("/home/.ade/provider-homes/claude/another");
    expect(close).toHaveBeenCalledTimes(2);
  });

  it("keeps shell API and cloud settings on the base login only and strips session OAuth from both", async () => {
    vi.stubEnv("CLAUDE_CONFIG_DIR", "/home/.claude-personal");
    const baseSettings = {
      ANTHROPIC_API_KEY: "fixture-key",
      ANTHROPIC_AUTH_TOKEN: "fixture-token",
      ANTHROPIC_BASE_URL: "https://example.invalid",
      CLAUDE_CODE_USE_BEDROCK: "1",
      CLAUDE_CODE_USE_VERTEX: "1",
    };
    for (const [key, value] of Object.entries(baseSettings)) vi.stubEnv(key, value);
    usage.mockResolvedValue({ rate_limits_available: false, rate_limits: null });
    await probeClaudeSdkUsage();
    await probeClaudeSdkUsage("/work");
    const [base, scoped] = query.mock.calls.map(([call]) => call.options.env);
    expect(base.CLAUDE_CONFIG_DIR).toBe("/home/.claude-personal");
    expect(scoped.CLAUDE_CONFIG_DIR).toBe("/work");
    expect(base.CLAUDE_CODE_OAUTH_TOKEN).toBeUndefined();
    expect(scoped.CLAUDE_CODE_OAUTH_TOKEN).toBeUndefined();
    for (const [key, value] of Object.entries(baseSettings)) {
      expect(base[key]).toBe(value);
      expect(scoped[key]).toBeUndefined();
    }
    expect(process.env.CLAUDE_CONFIG_DIR).toBe("/home/.claude-personal");
  });

  it("distinguishes a confirmed sign-out, a working API key and unavailable profile scope", async () => {
    usage.mockResolvedValue({ rate_limits_available: false, rate_limits: null });
    initializationResult.mockResolvedValueOnce({ account: { apiProvider: "firstParty", tokenSource: "none" } });
    expect(await probeClaudeSdkUsage()).toMatchObject({ login: "signed_out", errorKind: "auth" });
    initializationResult.mockResolvedValueOnce({ account: {
      tokenSource: "none", email: "former@example.com", subscriptionType: "max", apiKeySource: "none",
    } });
    expect(await probeClaudeSdkUsage()).toMatchObject({ login: "signed_out", errorKind: "auth" });
    initializationResult.mockResolvedValueOnce({ account: { tokenSource: "none", apiKeySource: "ANTHROPIC_API_KEY" } });
    expect(await probeClaudeSdkUsage()).toMatchObject({ login: "ok", noPlan: true, windows: [], errors: [] });
    initializationResult.mockResolvedValueOnce({ account: { tokenSource: "none", apiProvider: "bedrock" } });
    expect(await probeClaudeSdkUsage()).toMatchObject({ login: "ok", noPlan: true });
    const unavailable = await probeClaudeSdkUsage();
    expect(unavailable?.login).toBeUndefined();
    expect(unavailable?.errorKind).toBe("unavailable");
    expect(close).toHaveBeenCalledTimes(5);
  });

  it("classifies resolved refusals like rejected requests without leaking diagnostics or claiming a login", async () => {
    for (const [error, kind] of [
      [{ status: 429, message: "sensitive" }, "rate_limited"],
      [{ message: "Too many requests" }, "rate_limited"],
      [{ status: "401", message: "sensitive" }, "auth"],
      [{ type: "authentication_error", message: "sensitive" }, "auth"],
      [{ status: 503, message: "Could not load rate limits" }, "unavailable"],
    ] as const) {
      usage.mockResolvedValueOnce({ rate_limits_available: true, rate_limits: { error } });
      usage.mockRejectedValueOnce(error);
      for (const result of [await probeClaudeSdkUsage(), await probeClaudeSdkUsage()]) {
        expect(result?.errorKind).toBe(kind);
        expect(result?.login).toBe(kind === "auth" ? "signed_out" : undefined);
        expect(JSON.stringify(result)).not.toContain("sensitive");
      }
    }
    usage.mockResolvedValueOnce({ rate_limits_available: true, rate_limits: {
      five_hour: null, seven_day: null, extra_usage: { is_enabled: false },
    } });
    const empty = await probeClaudeSdkUsage();
    expect(empty?.errorKind).toBe("invalid_response");
    expect(empty?.login).toBeUndefined();
  });

  it("only requests the panel for a missing method or unsupported control request", async () => {
    query.mockReturnValueOnce({ close, initializationResult });
    expect(await probeClaudeSdkUsage()).toBeNull();
    usage.mockRejectedValueOnce(new Error("Unknown control request: get_usage"));
    expect(await probeClaudeSdkUsage()).toBeNull();
    usage.mockRejectedValueOnce(new Error("429 with sensitive diagnostics"));
    const throttled = await probeClaudeSdkUsage();
    expect(throttled?.errorKind).toBe("rate_limited");
    expect(JSON.stringify(throttled)).not.toContain("sensitive");
    usage.mockRejectedValueOnce(new Error("connection reset"));
    expect(await probeClaudeSdkUsage()).toMatchObject({ errorKind: "unavailable" });
    usage.mockResolvedValueOnce({ rate_limits_available: true, rate_limits: { five_hour: { utilization: null } } });
    expect(await probeClaudeSdkUsage()).toMatchObject({ errorKind: "invalid_response" });
    expect(close).toHaveBeenCalledTimes(5);
  });

  it("terminates the actual spawned child before closing a failed SDK query", async () => {
    const terminate = vi.spyOn(processExecution, "terminateProcessTreeAsync");
    const terminateOffThread = vi.spyOn(OffThreadChild.prototype, "killTree");
    let child: ChildProcess | undefined;
    let closed: Promise<unknown[]> | undefined;
    query.mockImplementationOnce(({ options }) => {
      const spawned: ChildProcess = options.spawnClaudeCodeProcess({
        command: process.execPath, args: ["-e", "process.stdin.resume()"], cwd: process.cwd(), env: options.env,
      });
      child = spawned;
      closed = once(spawned, "close");
      return stream;
    });
    initializationResult.mockRejectedValueOnce(new Error("initialization failed"));
    try {
      expect(await probeClaudeSdkUsage()).toMatchObject({ errorKind: "unavailable" });
      if (child && child.pid === undefined) await once(child, "spawn");
      expect(child?.pid).toBeDefined();
      if (offThreadSpawnEnabled()) {
        expect(terminateOffThread).toHaveBeenCalledWith("SIGKILL");
        expect(terminateOffThread.mock.invocationCallOrder[0]).toBeLessThan(close.mock.invocationCallOrder[0]!);
        expect(terminate).not.toHaveBeenCalled();
      } else {
        expect(terminate).toHaveBeenCalledWith(child, "SIGKILL");
        expect(terminate.mock.invocationCallOrder[0]).toBeLessThan(close.mock.invocationCallOrder[0]!);
      }
      await closed;
      expect(child?.exitCode !== null || child.signalCode !== null).toBe(true);
    } finally {
      terminate.mockRestore();
      terminateOffThread.mockRestore();
      if (child && child.exitCode === null && child.signalCode === null) child.kill("SIGKILL");
    }
  });

  it("uses the off-thread worker when enabled and terminates its child before close", async () => {
    vi.stubEnv("ADE_DISABLE_OFF_THREAD_SPAWN", "0");
    const originalPlatform = process.platform;
    Object.defineProperty(process, "platform", { value: "win32", configurable: true });
    const resolveInvocation = vi.spyOn(processExecution, "resolveCliSpawnInvocation").mockReturnValue({
      command: process.execPath, args: ["-e", "process.stdin.resume()"], windowsVerbatimArguments: false,
    });
    const terminate = vi.spyOn(processExecution, "terminateProcessTreeAsync");
    const terminateOffThread = vi.spyOn(OffThreadChild.prototype, "killTree");
    let child: ChildProcess | undefined;
    let closed: Promise<unknown[]> | undefined;
    query.mockImplementationOnce(({ options }) => {
      const spawned = options.spawnClaudeCodeProcess({
        command: process.execPath, args: ["-e", "process.stdin.resume()"], cwd: process.cwd(), env: options.env,
      });
      expect(spawned).toBeInstanceOf(OffThreadChild);
      child = spawned as unknown as ChildProcess;
      // The worker schedules idle shutdown on close, after exit. Finish that
      // work before the timeout cases install their fake clock.
      closed = once(child, "close");
      return stream;
    });
    initializationResult.mockRejectedValueOnce(new Error("initialization failed"));
    try {
      expect(await probeClaudeSdkUsage()).toMatchObject({ errorKind: "unavailable" });
      expect(terminateOffThread).toHaveBeenCalledWith("SIGKILL");
      expect(terminateOffThread.mock.invocationCallOrder[0]).toBeLessThan(close.mock.invocationCallOrder[0]!);
      expect(terminate).not.toHaveBeenCalled();
      await closed;
      expect(child?.exitCode !== null || child?.signalCode !== null).toBe(true);
    } finally {
      terminate.mockRestore();
      terminateOffThread.mockRestore();
      resolveInvocation.mockRestore();
      Object.defineProperty(process, "platform", { value: originalPlatform, configurable: true });
      if (child && child.exitCode === null && child.signalCode === null) child.kill("SIGKILL");
    }
  });

  it.each(["init", "usage"])("aborts and closes a hung %s without a fallback", async (phase) => {
    vi.useFakeTimers();
    (phase === "init" ? initializationResult : usage).mockReturnValue(new Promise(() => {}));
    const result = probeClaudeSdkUsage();
    await vi.advanceTimersByTimeAsync(10_001);
    expect(await result).toMatchObject({ errorKind: "timeout" });
    expect(query.mock.calls[0]![0].options.abortController.signal.aborted).toBe(true);
    expect(close).toHaveBeenCalledTimes(1);
  });
});
