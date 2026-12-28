import fs from "node:fs";
import path from "node:path";

import { claudeApiKeyHelperConfigured, claudeApiKeyHelperConfiguredSync } from "../ai/claudeApiKeyHelper";
import { codexConfigUsesCustomProvider, isNonOpenAiEndpointUrl } from "../ai/codexCustomProviderRoute";
import { readNativeCodexAccount } from "../usage/providerAccountIdentity";
import { parseProviderConfigToml } from "../shared/kimiCodeLogin";
import { isRecord } from "../shared/utils";
import { codexConfigHome } from "../shared/providerConfigHomes";
import { UNATTENDED_CLAUDE_NOTICE, UNATTENDED_CODEX_NOTICE } from "../../../shared/unattendedModel";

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
): boolean | "probe" {
  if (configRaw === undefined) return false;
  try {
    const config = parseProviderConfigToml(configRaw ?? "");
    if (codexConfigUsesCustomProvider(config, env)) return true;
    const presetRoute = Boolean(env.ADE_PRESET_OPENAI_API_KEY?.trim()
      || env.ADE_PRESET_API_KEY?.trim() || isNonOpenAiEndpointUrl(env.OPENAI_BASE_URL));
    const store = config.cli_auth_credentials_store;
    // A saved Codex login takes precedence over an ambient OPENAI_API_KEY.
    if (store === "auto" || store === "keyring") return presetRoute || "probe";
    if (store && store !== "file") return false;
    if (authRaw === undefined) return false;
    if (authRaw !== null) {
      const auth: unknown = JSON.parse(authRaw);
      if (!isRecord(auth)) return false;
      // Explicit auth_mode wins. Legacy files infer apikey from a present
      // OPENAI_API_KEY before falling back to tokens.
      if (auth.auth_mode === "bedrockApiKey" || auth.auth_mode === "bedrockAccessKeys") return true;
      if (auth.auth_mode != null && auth.auth_mode !== "apikey") return false;
      if (auth.auth_mode == null && !auth.tokens && (auth.bedrock_api_key || auth.bedrock_access_keys
        || auth.AWS_BEARER_TOKEN_BEDROCK || (auth.AWS_ACCESS_KEY_ID && auth.AWS_SECRET_ACCESS_KEY))) return true;
      if (typeof auth.OPENAI_API_KEY === "string" && auth.OPENAI_API_KEY.trim()) return true;
      if (auth.tokens || auth.auth_mode != null) return false;
    }
    return presetRoute || Boolean(env.OPENAI_API_KEY?.trim() || env.CODEX_API_KEY?.trim());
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

/** Disk-only preflight. A route requiring native verification stays blocked. */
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
    return codexAllows(env, readConfigSync(path.join(home, "auth.json")), configRaw) === true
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
    const allowed = codexAllows(env, auth, config);
    if (allowed !== "probe") return allowed ? null : UNATTENDED_CODEX_NOTICE;
    const account = await readNativeCodexAccount(home).catch(() => undefined);
    // Only an explicit null confirms there is no saved login.
    if (account === null && (env.OPENAI_API_KEY?.trim() || env.CODEX_API_KEY?.trim())) return null;
    switch (account?.type) {
      case "apiKey":
      case "bedrockApiKey":
      case "bedrockAccessKeys":
      case "amazonBedrock":
      case "gcp":
        return null;
      default:
        return UNATTENDED_CODEX_NOTICE;
    }
  }
  return null;
}
