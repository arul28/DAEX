import { claudeApiKeyHelperConfigured, claudeApiKeyHelperConfiguredSync } from "../ai/claudeApiKeyHelper";
import { UNATTENDED_CLAUDE_NOTICE, usesClaudeCode } from "../../../shared/unattendedModel";

/** Drafts and handoffs identify their target by model before a session exists. */
export function unattendedClaudeModelRefusal(modelId: string | undefined, projectRoot?: string): string | null {
  return modelId && usesClaudeCode(modelId) ? unattendedClaudeRefusal("claude", process.env, projectRoot) : null;
}

export function hasClaudeOAuthToken(env: NodeJS.ProcessEnv): boolean {
  return Boolean(env.CLAUDE_CODE_OAUTH_TOKEN?.trim()
    || env.ANTHROPIC_API_KEY?.trim().startsWith("sk-ant-oat")
    || env.ANTHROPIC_AUTH_TOKEN?.trim().startsWith("sk-ant-oat"));
}

/** Check the launch environment on the computer doing the work. A model name
 * alone cannot distinguish Claude Code on a subscription from an API route. */
function environmentRefusal(provider: string, env: NodeJS.ProcessEnv): string | null | undefined {
  if (provider !== "claude") return null;
  const enabled = (value?: string) => /^(1|true|yes|on)$/i.test(value?.trim() ?? "");
  if (enabled(env.CLAUDE_CODE_USE_BEDROCK) || enabled(env.CLAUDE_CODE_USE_VERTEX)) return null;
  const key = env.ANTHROPIC_API_KEY?.trim();
  const token = env.ANTHROPIC_AUTH_TOKEN?.trim();
  if (hasClaudeOAuthToken(env)) {
    return UNATTENDED_CLAUDE_NOTICE;
  }
  if (key || token) return null;
  if (env.ANTHROPIC_BASE_URL?.trim()) {
    try {
      const endpoint = new URL(env.ANTHROPIC_BASE_URL);
      if (["http:", "https:"].includes(endpoint.protocol) && !/(^|\.)anthropic\.com\.?$/i.test(endpoint.hostname)) return null;
    } catch {
      // An invalid URL cannot establish that a custom provider will handle the turn.
    }
  }
  // Only an undecided environment can use a helper. It cannot override OAuth.
  return undefined;
}

/** Synchronous preflight for draft validation and save. */
export function unattendedClaudeRefusal(provider: string, env: NodeJS.ProcessEnv, projectRoot?: string): string | null {
  const refusal = environmentRefusal(provider, env);
  if (refusal !== undefined) return refusal;
  return claudeApiKeyHelperConfiguredSync(env, projectRoot) ? null : UNATTENDED_CLAUDE_NOTICE;
}

/** Avoid blocking the chat service on disk reads at turn start. */
export async function unattendedClaudeTurnRefusal(provider: string, env: NodeJS.ProcessEnv, projectRoot?: string): Promise<string | null> {
  const refusal = environmentRefusal(provider, env);
  if (refusal !== undefined) return refusal;
  return await claudeApiKeyHelperConfigured(env, projectRoot) ? null : UNATTENDED_CLAUDE_NOTICE;
}
