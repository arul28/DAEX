import fs from "node:fs";
import path from "node:path";

import { claudeApiKeyHelperConfigured, claudeApiKeyHelperConfiguredSync } from "../ai/claudeApiKeyHelper";
import { codexConfigHome } from "../shared/providerConfigHomes";
import { UNATTENDED_CLAUDE_NOTICE, UNATTENDED_CODEX_NOTICE, usesClaudeCode, usesCodex } from "../../../shared/unattendedModel";

function isNonOpenAiEndpointUrl(raw: string | undefined): boolean {
  const trimmed = raw?.trim();
  if (!trimmed) return false;
  try {
    const endpoint = new URL(trimmed);
    return ["http:", "https:"].includes(endpoint.protocol)
      && !/(^|\.)(openai|chatgpt)\.com\.?$/i.test(endpoint.hostname);
  } catch {
    return false;
  }
}

function parseCodexAuthJsonAllowsApiKey(raw: string): boolean {
  try {
    const parsed = JSON.parse(raw) as unknown;
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return false;
    const record = parsed as Record<string, unknown>;
    const apiKey = typeof record.OPENAI_API_KEY === "string" ? record.OPENAI_API_KEY.trim() : "";
    if (!apiKey) return false;
    const authMode = typeof record.auth_mode === "string" ? record.auth_mode.trim().toLowerCase() : "";
    if (authMode === "apikey" || authMode === "api_key") return true;
    const tokens = record.tokens && typeof record.tokens === "object" && !Array.isArray(record.tokens)
      ? record.tokens as Record<string, unknown>
      : null;
    const accessToken = typeof tokens?.access_token === "string" ? tokens.access_token.trim() : "";
    return !accessToken;
  } catch {
    return false;
  }
}

function parseCodexConfigAllowsCustomBaseUrl(raw: string): boolean {
  const matches = raw.matchAll(/^\s*base_url\s*=\s*["']([^"']+)["']/gm);
  for (const match of matches) {
    if (isNonOpenAiEndpointUrl(match[1])) return true;
  }
  return false;
}

function codexDiskCredentialAllowsSync(env: NodeJS.ProcessEnv): boolean {
  const home = codexConfigHome({ env });
  try {
    const authRaw = fs.readFileSync(path.join(home, "auth.json"), "utf8");
    if (parseCodexAuthJsonAllowsApiKey(authRaw)) return true;
  } catch {
    // Missing or unreadable auth.json cannot authorize an API route.
  }
  try {
    const configRaw = fs.readFileSync(path.join(home, "config.toml"), "utf8");
    if (parseCodexConfigAllowsCustomBaseUrl(configRaw)) return true;
  } catch {
    // Missing or unreadable config.toml cannot authorize a custom endpoint.
  }
  return false;
}

async function codexDiskCredentialAllows(env: NodeJS.ProcessEnv): Promise<boolean> {
  const home = codexConfigHome({ env });
  try {
    const authRaw = await fs.promises.readFile(path.join(home, "auth.json"), "utf8");
    if (parseCodexAuthJsonAllowsApiKey(authRaw)) return true;
  } catch {
    // Missing or unreadable auth.json cannot authorize an API route.
  }
  try {
    const configRaw = await fs.promises.readFile(path.join(home, "config.toml"), "utf8");
    if (parseCodexConfigAllowsCustomBaseUrl(configRaw)) return true;
  } catch {
    // Missing or unreadable config.toml cannot authorize a custom endpoint.
  }
  return false;
}

/** Check the launch environment on the computer doing the work. A model name
 * alone cannot distinguish Claude Code on a subscription from an API route. */
function claudeEnvironmentRefusal(env: NodeJS.ProcessEnv): string | null | undefined {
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
  // Only an undecided environment can use a helper. It cannot override OAuth.
  return undefined;
}

/** Check Codex launch env for an OpenAI API key, preset/route key, or non-OpenAI custom base URL. */
function codexEnvironmentRefusal(env: NodeJS.ProcessEnv): string | null | undefined {
  if (env.OPENAI_API_KEY?.trim() || env.ADE_PRESET_OPENAI_API_KEY?.trim() || env.ADE_PRESET_API_KEY?.trim()) {
    return null;
  }
  if (isNonOpenAiEndpointUrl(env.OPENAI_BASE_URL)) return null;
  return undefined;
}

/** Drafts and handoffs identify their target by model before a session exists. */
export function unattendedSubscriptionModelRefusal(modelId: string | undefined, projectRoot?: string): string | null {
  if (!modelId) return null;
  if (usesClaudeCode(modelId)) return unattendedSubscriptionRefusal("claude", process.env, projectRoot);
  if (usesCodex(modelId)) return unattendedSubscriptionRefusal("codex", process.env, projectRoot);
  return null;
}

/** Synchronous preflight for draft validation and save (Claude and Codex). */
export function unattendedSubscriptionRefusal(provider: string, env: NodeJS.ProcessEnv, projectRoot?: string): string | null {
  if (provider === "claude") {
    const refusal = claudeEnvironmentRefusal(env);
    if (refusal !== undefined) return refusal;
    return claudeApiKeyHelperConfiguredSync(env, projectRoot) ? null : UNATTENDED_CLAUDE_NOTICE;
  }
  if (provider === "codex") {
    const refusal = codexEnvironmentRefusal(env);
    if (refusal !== undefined) return refusal;
    return codexDiskCredentialAllowsSync(env) ? null : UNATTENDED_CODEX_NOTICE;
  }
  return null;
}

/** Avoid blocking the chat service on disk reads at turn start (Claude and Codex). */
export async function unattendedSubscriptionTurnRefusal(
  provider: string,
  env: NodeJS.ProcessEnv,
  projectRoot?: string,
): Promise<string | null> {
  if (provider === "claude") {
    const refusal = claudeEnvironmentRefusal(env);
    if (refusal !== undefined) return refusal;
    return await claudeApiKeyHelperConfigured(env, projectRoot) ? null : UNATTENDED_CLAUDE_NOTICE;
  }
  if (provider === "codex") {
    const refusal = codexEnvironmentRefusal(env);
    if (refusal !== undefined) return refusal;
    return await codexDiskCredentialAllows(env) ? null : UNATTENDED_CODEX_NOTICE;
  }
  return null;
}

export function unattendedClaudeModelRefusal(modelId: string | undefined, projectRoot?: string): string | null {
  return modelId && usesClaudeCode(modelId) ? unattendedSubscriptionRefusal("claude", process.env, projectRoot) : null;
}

export function unattendedClaudeRefusal(provider: string, env: NodeJS.ProcessEnv, projectRoot?: string): string | null {
  return provider === "claude" ? unattendedSubscriptionRefusal("claude", env, projectRoot) : null;
}

export async function unattendedClaudeTurnRefusal(
  provider: string,
  env: NodeJS.ProcessEnv,
  projectRoot?: string,
): Promise<string | null> {
  return provider === "claude" ? await unattendedSubscriptionTurnRefusal("claude", env, projectRoot) : null;
}
