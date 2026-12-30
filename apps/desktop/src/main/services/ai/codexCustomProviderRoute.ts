import fs from "node:fs";
import path from "node:path";
import { parseProviderConfigToml } from "../shared/kimiCodeLogin";
import { codexConfigHome } from "../shared/providerConfigHomes";
import { isRecord } from "../shared/utils";

const CODEX_BUILTIN_NON_OPENAI_PROVIDERS = new Set([
  "ollama",
  "lmstudio",
  "amazon-bedrock",
  "amazon-bedrock-runtime",
  "gcp",
]);

export function isNonOpenAiEndpointUrl(raw: string | undefined): boolean {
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

function selectedProvider(config: Record<string, unknown>) {
  const profile = typeof config.profile === "string" && isRecord(config.profiles)
    ? config.profiles[config.profile] : null;
  return (isRecord(profile) && profile.model_provider) || config.model_provider;
}

/** A custom provider can need no key at all. Preserve only the native
 * variables consumed by the selected gateway, never an unrelated login. */
export function codexGatewayKeys(env: NodeJS.ProcessEnv): readonly ("OPENAI_API_KEY" | "CODEX_API_KEY")[] {
  if (!env.OPENAI_API_KEY && !env.CODEX_API_KEY) return [];
  let config: Record<string, unknown> = {};
  try {
    const raw = fs.readFileSync(path.join(codexConfigHome({ env }), "config.toml"), "utf8");
    if (raw.trim()) config = parseProviderConfigToml(raw);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "ENOENT") return [];
  }
  const selected = selectedProvider(config);
  if (!selected || selected === "openai") {
    return isNonOpenAiEndpointUrl(env.OPENAI_BASE_URL) ? ["OPENAI_API_KEY", "CODEX_API_KEY"] : [];
  }
  if (typeof selected !== "string" || CODEX_BUILTIN_NON_OPENAI_PROVIDERS.has(selected) || !isRecord(config.model_providers)) return [];
  const provider = config.model_providers[selected];
  if (!isRecord(provider) || provider.requires_openai_auth === true || provider.experimental_bearer_token
    || typeof provider.base_url !== "string" || !isNonOpenAiEndpointUrl(provider.base_url)) return [];
  const name = typeof provider.env_key === "string" ? provider.env_key.trim() : "";
  return name === "OPENAI_API_KEY" || name === "CODEX_API_KEY" ? [name] : [];
}

/**
 * Whether a parsed Codex `config.toml` routes the active profile to a local or
 * custom non-OpenAI provider that does not require an OpenAI ChatGPT/API login.
 */
export function codexConfigUsesCustomProvider(
  config: Record<string, unknown>,
  env: NodeJS.ProcessEnv,
): boolean {
  const selected = selectedProvider(config);
  if (typeof selected === "string" && CODEX_BUILTIN_NON_OPENAI_PROVIDERS.has(selected)) return true;
  if (typeof selected === "string" && selected !== "openai" && isRecord(config.model_providers)) {
    const provider = config.model_providers[selected];
    if (isRecord(provider)) {
      // Codex prefers provider-specific credentials over OpenAI auth.
      if (typeof provider.experimental_bearer_token === "string" && provider.experimental_bearer_token.trim()) return true;
      if (typeof provider.env_key === "string" && provider.env_key.trim()) {
        return Boolean(env[provider.env_key.trim()]?.trim());
      }
      if (provider.requires_openai_auth !== true) {
        if (provider.requires_openai_auth === false || isRecord(provider.aws) || isRecord(provider.aws_auth)) return true;
        if (isRecord(provider.auth) && typeof provider.auth.command === "string" && provider.auth.command.trim()) return true;
        if (typeof provider.base_url === "string" && isNonOpenAiEndpointUrl(provider.base_url)) return true;
      }
    }
  }
  return false;
}

export function codexConfigTomlUsesCustomProvider(
  configRaw: string,
  env: NodeJS.ProcessEnv,
): boolean {
  if (!configRaw.trim()) return false;
  try {
    return codexConfigUsesCustomProvider(parseProviderConfigToml(configRaw), env);
  } catch {
    return false;
  }
}

/**
 * Read `<CODEX_HOME>/config.toml` and report whether it configures a valid
 * local or custom non-OpenAI provider route. Missing or unreadable config
 * returns `false`.
 */
export async function codexCustomProviderRouteConfigured(
  env: NodeJS.ProcessEnv = process.env,
): Promise<boolean> {
  try {
    const raw = await fs.promises.readFile(path.join(codexConfigHome({ env }), "config.toml"), "utf8");
    return codexConfigTomlUsesCustomProvider(raw, env);
  } catch {
    return false;
  }
}

/** Runtime environment assembly is synchronous. Use the same profile rules as the async preflight. */
export function codexCustomProviderRouteConfiguredSync(env: NodeJS.ProcessEnv, preserveOnReadError = true): boolean {
  if (isNonOpenAiEndpointUrl(env.OPENAI_BASE_URL)) return true;
  try {
    return codexConfigTomlUsesCustomProvider(fs.readFileSync(path.join(codexConfigHome({ env }), "config.toml"), "utf8"), env);
  } catch (error) {
    // Preserve credentials if the selected route could not be read.
    return preserveOnReadError && (error as NodeJS.ErrnoException).code !== "ENOENT";
  }
}
