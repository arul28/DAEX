import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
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
    vi.stubEnv("CLAUDE_CONFIG_DIR", "/another/account");
    vi.stubEnv("CLAUDE_CODE_OAUTH_TOKEN", "unrelated");
    vi.stubEnv("ANTHROPIC_API_KEY", "unrelated");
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
    expect(options.env.ANTHROPIC_API_KEY).toBeUndefined();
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
    expect(process.env.CLAUDE_CONFIG_DIR).toBe("/another/account");
    expect(close).toHaveBeenCalledTimes(2);
  });

  it("distinguishes a confirmed sign-out, a working API key and unavailable profile scope", async () => {
    usage.mockResolvedValue({ rate_limits_available: false, rate_limits: null });
    initializationResult.mockResolvedValueOnce({ account: { apiProvider: "firstParty", tokenSource: "none" } });
    expect(await probeClaudeSdkUsage()).toMatchObject({ login: "signed_out", errorKind: "auth" });
    initializationResult.mockResolvedValueOnce({ account: { tokenSource: "none", apiKeySource: "ANTHROPIC_API_KEY" } });
    expect(await probeClaudeSdkUsage()).toMatchObject({ login: "ok", noPlan: true, windows: [], errors: [] });
    const unavailable = await probeClaudeSdkUsage();
    expect(unavailable?.login).toBeUndefined();
    expect(unavailable?.errorKind).toBe("unavailable");
    expect(close).toHaveBeenCalledTimes(3);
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

  it.each(["init", "usage"])("aborts and closes a hung %s without a fallback", async (phase) => {
    vi.useFakeTimers();
    (phase === "init" ? initializationResult : usage).mockReturnValue(new Promise(() => {}));
    const result = probeClaudeSdkUsage();
    await vi.advanceTimersByTimeAsync(10_001);
    expect(await result).toMatchObject({ errorKind: "timeout" });
    expect(query.mock.calls[0]![0].options.abortController.signal.aborted).toBe(true);
    expect(close).toHaveBeenCalledTimes(1);
    expect(vi.getTimerCount()).toBe(0);
  });
});
