import { GROK_ENDPOINT_ENV, GROK_SIGN_IN_ENV } from "../../../shared/grokSupervision";
import { providerKeyEligible } from "../../../shared/types/apiCredentials";
import { isAdeCloudComputer } from "../adeCloud/cloudComputerRules";
import { readEnvCaseInsensitive } from "../shared/providerConfigHomes";
import { getApiCredentialKey, getApiCredentialSummary } from "./apiKeyStore";

// The unified CLI reads both account and endpoint settings. A saved DAEX
// key is for the native xAI endpoint only. Leave a custom setup alone.
export function grokFallbackVersion(
  env: NodeJS.ProcessEnv,
  platform: NodeJS.Platform = process.platform,
): string | undefined {
  if (isAdeCloudComputer() || isAdeCloudComputer(env)
    || [...GROK_SIGN_IN_ENV, ...GROK_ENDPOINT_ENV]
      .some(name => readEnvCaseInsensitive(env, name, platform)?.trim())) return;
  try {
    const key = getApiCredentialSummary("xai");
    if (key?.source === "store" && !key.baseUrl && providerKeyEligible(key)) return key.keyVersion;
  } catch {
    // Embedded runtimes may have no machine key store.
  }
}

/** Only for discovery and fresh local launches. A chat pins the version at creation. */
export async function grokSignedOutFallback(
  env: NodeJS.ProcessEnv,
  platform: NodeJS.Platform = process.platform,
): Promise<string | undefined> {
  const version = grokFallbackVersion(env, platform);
  if (!version) return;
  const { readAgentCliSavedLogin } = await import("./authDetector");
  if ((await readAgentCliSavedLogin("grok", env)).signedIn) return;
  return grokFallbackVersion(env, platform) === version ? version : undefined;
}

export async function withGrokFallbackKey(
  env: NodeJS.ProcessEnv,
  platform: NodeJS.Platform = process.platform,
): Promise<NodeJS.ProcessEnv> {
  const version = await grokSignedOutFallback(env, platform);
  if (!version || grokFallbackVersion(env, platform) !== version) return env;
  const key = getApiCredentialKey("xai")?.trim();
  if (!key) return env;
  const next: NodeJS.ProcessEnv = { ...env };
  if (platform === "win32") {
    for (const name of Object.keys(next)) {
      if (name.toUpperCase() === "XAI_API_KEY") delete next[name];
    }
  }
  next.XAI_API_KEY = key;
  return next;
}
