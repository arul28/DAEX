import { spawn, type ChildProcess } from "node:child_process";
import os from "node:os";
import type { AccountInfo, Query, SDKControlGetUsageResponse, SDKUserMessage, SpawnedProcess } from "@anthropic-ai/claude-agent-sdk";
import type { UsageProviderErrorKind } from "../../../shared/types";
import { resolveClaudeCodeExecutable } from "../ai/claudeCodeExecutable";
import { isClaudeRuntimeAuthError } from "../ai/claudeRuntimeProbe";
import { loadClaudeSdk } from "../ai/claudeSdkLoader";
import { requireInstalledPinnedProviderExecutable } from "../ai/pinnedProviderTools";
import { resolveCliSpawnInvocation, terminateProcessTreeAsync } from "../shared/processExecution";
import { getErrorMessage, isRecord } from "../shared/utils";
import { claudeUsageEnv } from "./claudeCliUsageProbe";
import { formatClaudePlan } from "./providerAccountIdentity";
import { parseClaudeWindows } from "./providerQuotaParsers";
import type { FreshUsageProviderPollResult } from "./usageProviderStrategies";

const TIMEOUT_MS = 10_000;
type GetUsage = (opts: { skipBehaviors: boolean }) => Promise<SDKControlGetUsageResponse>;
type UsageMethods = {
  getUsage?: GetUsage;
  usage_EXPERIMENTAL_MAY_CHANGE_DO_NOT_RELY_ON_THIS_API_YET?: GetUsage;
};

export type ClaudeUsageReading = FreshUsageProviderPollResult & {
  /** No verdict on a transient failure. A working API key has no subscription quota. */
  login?: "ok" | "signed_out";
  noPlan?: boolean;
};

function failure(errorKind: UsageProviderErrorKind, message: string): ClaudeUsageReading {
  return {
    source: "cli", errors: [`claude: ${message}`], windows: [], errorKind,
    ...(errorKind === "auth" ? { login: "signed_out" } : {}),
  };
}

function usageReading(account: AccountInfo, usage: SDKControlGetUsageResponse): ClaudeUsageReading {
  const email = typeof account.email === "string" ? account.email.trim() : "";
  const plan = formatClaudePlan(usage.subscription_type ?? account.subscriptionType);
  const identity = {
    ...(email.length <= 254 && /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email) ? { accountEmail: email } : {}),
    ...(plan ? { accountPlan: plan } : {}),
  };
  if (usage.rate_limits_available === false) {
    const external = account.apiProvider && account.apiProvider !== "firstParty";
    const apiKey = account.apiKeySource && account.apiKeySource !== "none";
    if (external || apiKey) {
      return { ...identity, source: "cli", windows: [], errors: [], login: "ok", noPlan: true };
    }
    if (account.tokenSource === "none" && !email && !plan) return failure("auth", "Claude Code sign-in required");
    // A subscription with missing profile scope is not evidence of a broken login.
    return { ...identity, ...failure("unavailable", "Claude Code could not read plan limits") };
  }
  if (usage.rate_limits_available !== true || !isRecord(usage.rate_limits)) {
    return { ...identity, ...failure("unavailable", "Claude Code did not return plan limits") };
  }
  const parsed = parseClaudeWindows(usage.rate_limits);
  if (!parsed.windows.length && !parsed.extraUsage) {
    return { ...identity, ...failure("invalid_response", "Claude Code returned no recognized limits") };
  }
  return { ...identity, ...parsed, source: "cli", errors: [], login: "ok" };
}

function unsupportedRequest(error: unknown): boolean {
  if (isRecord(error) && error.code === -32601) return true;
  const message = getErrorMessage(error);
  return /method not found/i.test(message)
    || (/get_usage/i.test(message) && /unknown|unsupported|not supported|not implemented|unrecognized/i.test(message));
}

/**
 * Control requests only. The prompt stays open until teardown and never yields
 * a message. A null result is the one signal to try the older /usage panel.
 */
export async function probeClaudeSdkUsage(configHome?: string): Promise<ClaudeUsageReading | null> {
  const abortController = new AbortController();
  const aborted = new Promise<void>((resolve) => abortController.signal.addEventListener("abort", () => resolve(), { once: true }));
  async function* noPrompt(): AsyncGenerator<SDKUserMessage> {
    await aborted;
  }
  let stream: Query | undefined;
  let child: ChildProcess | undefined;
  let timer: ReturnType<typeof setTimeout> | undefined;
  const deadline = new Promise<never>((_, reject) => {
    timer = setTimeout(() => reject(new Error("Claude usage timed out")), TIMEOUT_MS);
    timer.unref?.();
  });
  try {
    const executable = requireInstalledPinnedProviderExecutable("claude", () => resolveClaudeCodeExecutable());
    const sdk = await Promise.race([loadClaudeSdk(), deadline]);
    stream = sdk.query({
      prompt: noPrompt(),
      options: {
        cwd: os.homedir(),
        env: claudeUsageEnv(configHome),
        pathToClaudeCodeExecutable: executable.path,
        abortController,
        tools: [],
        settingSources: [],
        strictMcpConfig: true,
        persistSession: false,
        spawnClaudeCodeProcess(options) {
          const invocation = resolveCliSpawnInvocation(options.command, options.args, options.env);
          child = spawn(invocation.command, invocation.args, {
            cwd: options.cwd, env: options.env, stdio: ["pipe", "pipe", "ignore"],
            detached: process.platform !== "win32",
            windowsVerbatimArguments: invocation.windowsVerbatimArguments,
            windowsHide: true,
          });
          return child as unknown as SpawnedProcess;
        },
      },
    });
    const { account } = await Promise.race([stream.initializationResult(), deadline]);
    const methods: UsageMethods = stream;
    const getUsage = methods.getUsage ?? methods.usage_EXPERIMENTAL_MAY_CHANGE_DO_NOT_RELY_ON_THIS_API_YET;
    if (typeof getUsage !== "function") return null;
    let usage: SDKControlGetUsageResponse;
    try {
      usage = await Promise.race([getUsage.call(stream, { skipBehaviors: true }), deadline]);
    } catch (error) {
      if (unsupportedRequest(error)) return null;
      throw error;
    }
    return usageReading(account ?? {}, usage);
  } catch (error) {
    // SDK errors can contain launch arguments. Only a fixed diagnostic leaves this boundary.
    const message = getErrorMessage(error);
    if (/\b429\b|too many requests|rate.limited/i.test(message)) return failure("rate_limited", "Usage check rate limited");
    if (/\b401\b/i.test(message) || isClaudeRuntimeAuthError(error)) return failure("auth", "Claude Code sign-in required");
    if (/\b403\b/.test(message)) return failure("forbidden", "Plan limits unavailable");
    if (/timed? ?out|abort/i.test(message)) return failure("timeout", "Usage check timed out");
    return failure("unavailable", "Claude Code usage unavailable");
  } finally {
    clearTimeout(timer);
    // Keep the tree handle until the kill is dispatched. On Windows taskkill
    // needs the leader alive to find descendants, including a command wrapper.
    try {
      if (child) await terminateProcessTreeAsync(child, "SIGKILL");
    } finally {
      abortController.abort();
      try { stream?.close(); } catch { /* Already terminated. */ }
    }
  }
}
