import fs from "node:fs";
import path from "node:path";

import { claudeRouteSettings, claudeRouteSettingsSync, customAnthropicEndpoint } from "./claudeApiKeyHelper";
import { codexConfigUsesCustomProvider, isNonOpenAiEndpointUrl } from "./codexCustomProviderRoute";
import { readNativeCodexAccount } from "../usage/providerAccountIdentity";
import { parseProviderConfigToml } from "../shared/kimiCodeLogin";
import { isRecord } from "../shared/utils";
import { codexConfigHome } from "../shared/providerConfigHomes";

// Missing files are normal for an isolated API route. Other read failures
// must not be mistaken for the absence of an existing subscription.
function missingFile(error: unknown): null | undefined {
  return (error as NodeJS.ErrnoException).code === "ENOENT" ? null : undefined;
}

function codexRouteIsApi(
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
    return presetRoute || Boolean(env.OPENAI_API_KEY?.trim());
  } catch {
    return false;
  }
}

export function hasClaudeOAuthToken(env: NodeJS.ProcessEnv): boolean {
  return Boolean(env.CLAUDE_CODE_OAUTH_TOKEN?.trim()
    || env.ANTHROPIC_API_KEY?.trim().startsWith("sk-ant-oat")
    || env.ANTHROPIC_AUTH_TOKEN?.trim().startsWith("sk-ant-oat"));
}

const claudeEnabledFlag = (value?: string) => /^(1|true|yes|on)$/i.test(value?.trim() ?? "");

/** Claude Code applies a settings file's `env` over the launch environment, so an
 * explicit empty value there clears an ambient one. */
function effectiveClaudeEnv(env: NodeJS.ProcessEnv, settingsEnv: NodeJS.ProcessEnv): NodeJS.ProcessEnv {
  return { ...env, ...settingsEnv };
}

/** The route of one effective Claude environment. OAuth in any source is a
 * subscription, so it is not an API route. Bedrock, Vertex, an API key,
 * a custom endpoint or an apiKeyHelper bills the API route. */
export function claudeRouteIsApi(env: NodeJS.ProcessEnv, helper: boolean): boolean {
  if (claudeEnabledFlag(env.CLAUDE_CODE_USE_BEDROCK) || claudeEnabledFlag(env.CLAUDE_CODE_USE_VERTEX)) return true;
  if (hasClaudeOAuthToken(env)) return false;
  if (env.ANTHROPIC_API_KEY?.trim() || env.ANTHROPIC_AUTH_TOKEN?.trim()) return true;
  return customAnthropicEndpoint(env.ANTHROPIC_BASE_URL) || helper;
}

/** True when the launch environment and the Claude settings files (managed,
 * project, user) bill an API route instead of a plan. An unreadable or invalid
 * settings file supplies no route, matching Claude Code, which does not apply it. */
export function claudeUsesApiRouteSync(env: NodeJS.ProcessEnv, projectRoot?: string | null): boolean {
  const settings = claudeRouteSettingsSync(env, projectRoot);
  return claudeRouteIsApi(effectiveClaudeEnv(env, settings.env), settings.helper === true);
}

/** Async form of claudeUsesApiRouteSync, for turn start without blocking on disk. */
export async function claudeUsesApiRoute(env: NodeJS.ProcessEnv, projectRoot?: string | null): Promise<boolean> {
  const settings = await claudeRouteSettings(env, projectRoot);
  return claudeRouteIsApi(effectiveClaudeEnv(env, settings.env), settings.helper === true);
}

/** True when Codex in this home bills an API route instead of a ChatGPT plan. */
export async function codexUsesApiRoute(env: NodeJS.ProcessEnv): Promise<boolean> {
  const home = codexConfigHome({ env });
  const auth = await fs.promises.readFile(path.join(home, "auth.json"), "utf8").catch(missingFile);
  const config = await fs.promises.readFile(path.join(home, "config.toml"), "utf8").catch(missingFile);
  const route = codexRouteIsApi(env, auth, config);
  if (route !== "probe") return route;
  const account = await readNativeCodexAccount(home).catch(() => undefined);
  // Only an explicit null confirms there is no saved login.
  if (account === null && env.OPENAI_API_KEY?.trim()) return true;
  switch (account?.type) {
    case "apiKey":
    case "bedrockApiKey":
    case "bedrockAccessKeys":
    case "amazonBedrock":
    case "gcp":
      return true;
    default:
      return false;
  }
}
