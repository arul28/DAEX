import { UNATTENDED_CLAUDE_NOTICE, usesClaudeCode } from "../../../shared/unattendedModel";

/** Drafts and handoffs identify their target by model before a session exists. */
export function unattendedClaudeModelRefusal(modelId: string | undefined): string | null {
  return modelId && usesClaudeCode(modelId) ? unattendedClaudeRefusal("claude", process.env) : null;
}

/** Check the launch environment on the computer doing the work. A model name
 * alone cannot distinguish Claude Code on a subscription from an API route. */
export function unattendedClaudeRefusal(provider: string, env: NodeJS.ProcessEnv): string | null {
  if (provider !== "claude") return null;
  const enabled = (value?: string) => /^(1|true|yes|on)$/i.test(value?.trim() ?? "");
  if (enabled(env.CLAUDE_CODE_USE_BEDROCK) || enabled(env.CLAUDE_CODE_USE_VERTEX)) return null;
  const key = env.ANTHROPIC_API_KEY?.trim();
  const token = env.ANTHROPIC_AUTH_TOKEN?.trim();
  if (env.CLAUDE_CODE_OAUTH_TOKEN?.trim() || key?.startsWith("sk-ant-oat") || token?.startsWith("sk-ant-oat")) {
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
  return UNATTENDED_CLAUDE_NOTICE;
}
