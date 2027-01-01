import { GROK_ENDPOINT_ENV, GROK_SIGN_IN_ENV } from "../../../shared/grokSupervision";
import { providerKeyEligible } from "../../../shared/types/apiCredentials";
import { isAdeCloudComputer } from "../adeCloud/cloudComputerRules";
import { readEnvCaseInsensitive } from "../shared/providerConfigHomes";
import { getApiCredentialKey, getApiCredentialSummary } from "./apiKeyStore";

// The unified CLI reads both account and endpoint settings. A saved DAEX
// key is for the native xAI endpoint only. Leave a custom setup alone.
export function grokFallbackVersion(env: NodeJS.ProcessEnv): string | undefined {
  if (isAdeCloudComputer() || isAdeCloudComputer(env)
    || [...GROK_SIGN_IN_ENV, ...GROK_ENDPOINT_ENV]
      .some(name => readEnvCaseInsensitive(env, name)?.trim())) return;
  try {
    const key = getApiCredentialSummary("xai");
    if (key?.source === "store" && !key.baseUrl && providerKeyEligible(key)) return key.keyVersion;
  } catch {
    // Embedded runtimes may have no machine key store.
  }
}

/** Only for discovery and fresh local launches. A chat pins the version at creation. */
export async function grokSignedOutFallback(env: NodeJS.ProcessEnv): Promise<string | undefined> {
  const version = grokFallbackVersion(env);
  if (!version) return;
  const { readAgentCliSavedLogin } = await import("./authDetector");
  if ((await readAgentCliSavedLogin("grok", env)).signedIn) return;
  return grokFallbackVersion(env) === version ? version : undefined;
}

export async function withGrokFallbackKey(env: NodeJS.ProcessEnv): Promise<NodeJS.ProcessEnv> {
  const version = await grokSignedOutFallback(env);
  if (!version || grokFallbackVersion(env) !== version) return env;
  const key = getApiCredentialKey("xai")?.trim();
  return key ? { ...env, XAI_API_KEY: key } : env;
}
