import fs from "node:fs";
import path from "node:path";

import { claudeApiKeyHelperConfigured, claudeApiKeyHelperConfiguredSync } from "../ai/claudeApiKeyHelper";
import { parseProviderConfigToml } from "../shared/kimiCodeLogin";
import { isRecord } from "../shared/utils";
import { codexConfigHome } from "../shared/providerConfigHomes";
import { UNATTENDED_CLAUDE_NOTICE, UNATTENDED_CODEX_NOTICE } from "../../../shared/unattendedModel";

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

// Missing files are normal for an isolated API route. Other read failures
// must not be mistaken for the absence of an existing subscription.
function missingFile(error: unknown): null | undefined {
  return (error as NodeJS.ErrnoException).code === "ENOENT" ? null : undefined;
}

function readConfigSync(file: string): string | null | undefined {
  try {
    return fs.readFileSync(file, "utf8");
  } catch (error) {
    return missingFile(error);
  }
}

function codexAllows(
  env: NodeJS.ProcessEnv,
  authRaw: string | null | undefined,
  configRaw: string | null | undefined,
): boolean {
  if (configRaw === undefined) return false;
  try {
    const config = parseProviderConfigToml(configRaw ?? "");
    const profile = typeof config.profile === "string" && isRecord(config.profiles)
      ? config.profiles[config.profile] : null;
    const selected = (isRecord(profile) && profile.model_provider) || config.model_provider;
    if (typeof selected === "string" && selected !== "openai" && isRecord(config.model_providers)) {
      const provider = config.model_providers[selected];
      if (isRecord(provider)) {
        // Codex prefers provider-specific credentials over OpenAI auth.
        if (typeof provider.env_key === "string" && env[provider.env_key]?.trim()) return true;
        if (typeof provider.experimental_bearer_token === "string" && provider.experimental_bearer_token.trim()) return true;
        if (provider.requires_openai_auth !== true && typeof provider.base_url === "string"
          && isNonOpenAiEndpointUrl(provider.base_url)) return true;
      }
    }
    // A keyring can shadow a file. Ambient variables do not override a
    // ChatGPT login in the Codex app-server.
    if (config.cli_auth_credentials_store && config.cli_auth_credentials_store !== "file") return false;
    if (authRaw === undefined) return false;
    if (authRaw !== null) {
      const auth: unknown = JSON.parse(authRaw);
      if (!isRecord(auth)) return false;
      // Explicit auth_mode wins. Legacy files infer apikey from a present
      // OPENAI_API_KEY before falling back to tokens.
      if (auth.auth_mode != null && auth.auth_mode !== "apikey") return false;
      if (typeof auth.OPENAI_API_KEY === "string" && auth.OPENAI_API_KEY.trim()) return true;
      if (auth.tokens || auth.auth_mode != null) return false;
    }
    return Boolean(env.OPENAI_API_KEY?.trim() || env.ADE_PRESET_OPENAI_API_KEY?.trim()
      || env.ADE_PRESET_API_KEY?.trim() || isNonOpenAiEndpointUrl(env.OPENAI_BASE_URL));
  } catch {
    return false;
  }
}

export function hasClaudeOAuthToken(env: NodeJS.ProcessEnv): boolean {
  return Boolean(env.CLAUDE_CODE_OAUTH_TOKEN?.trim()
    || env.ANTHROPIC_API_KEY?.trim().startsWith("sk-ant-oat")
    || env.ANTHROPIC_AUTH_TOKEN?.trim().startsWith("sk-ant-oat"));
}

/** Check the launch environment on the computer doing the work. A model name
 * alone cannot distinguish Claude Code on a subscription from an API route. */
function claudeEnvironmentRefusal(env: NodeJS.ProcessEnv): string | null | undefined {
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

export type UnattendedSubscriptionCheckOptions = {
  /** Dry-resolved Codex config.toml when writeConfig=false has not written it to CODEX_HOME yet. */
  codexConfigToml?: string;
};

/** Synchronous preflight for draft validation and save (Claude and Codex). */
export function unattendedSubscriptionRefusal(
  provider: string,
  env: NodeJS.ProcessEnv,
  projectRoot?: string,
  options?: UnattendedSubscriptionCheckOptions,
): string | null {
  if (provider === "claude") {
    const refusal = claudeEnvironmentRefusal(env);
    if (refusal !== undefined) return refusal;
    return claudeApiKeyHelperConfiguredSync(env, projectRoot) ? null : UNATTENDED_CLAUDE_NOTICE;
  }
  if (provider === "codex") {
    const home = codexConfigHome({ env });
    const configRaw = options?.codexConfigToml !== undefined
      ? options.codexConfigToml
      : readConfigSync(path.join(home, "config.toml"));
    return codexAllows(env, readConfigSync(path.join(home, "auth.json")), configRaw)
      ? null : UNATTENDED_CODEX_NOTICE;
  }
  return null;
}

/** Avoid blocking the chat service on disk reads at turn start (Claude and Codex). */
export async function unattendedSubscriptionTurnRefusal(
  provider: string,
  env: NodeJS.ProcessEnv,
  projectRoot?: string,
  options?: UnattendedSubscriptionCheckOptions,
): Promise<string | null> {
  if (provider === "claude") {
    const refusal = claudeEnvironmentRefusal(env);
    if (refusal !== undefined) return refusal;
    return await claudeApiKeyHelperConfigured(env, projectRoot) ? null : UNATTENDED_CLAUDE_NOTICE;
  }
  if (provider === "codex") {
    const home = codexConfigHome({ env });
    const auth = await fs.promises.readFile(path.join(home, "auth.json"), "utf8").catch(missingFile);
    const config = options?.codexConfigToml !== undefined
      ? options.codexConfigToml
      : await fs.promises.readFile(path.join(home, "config.toml"), "utf8").catch(missingFile);
    return codexAllows(env, auth, config) ? null : UNATTENDED_CODEX_NOTICE;
  }
  return null;
}
