import { claudeRouteSettingsSync, customAnthropicEndpoint } from "../ai/claudeApiKeyHelper";
import { codexGatewayKeys } from "../ai/codexCustomProviderRoute";
import type { AppliedStateFile } from "../providerLogins/providerLoginApply";
import { shortHash } from "../providerLogins/providerLoginPayload";
import { isAdeCloudComputer } from "./cloudComputerRules";

// Older images received these variables at provisioning. Keep only a
// fingerprint so login reconciliation can recognize the old Codex file.
// An account key must never become the shared login of a fresh computer.
const legacyCodexKeyHashes = new WeakMap<NodeJS.ProcessEnv, string>();

export function legacyCloudCodexKeyHash(env: NodeJS.ProcessEnv): string | undefined {
  return legacyCodexKeyHashes.get(env);
}

/** Route configuration cannot repurpose a key installed by an older host. */
export function cloudCodexGatewayKeys(env: NodeJS.ProcessEnv, applied?: AppliedStateFile | null) {
  return codexGatewayKeys(env).filter(name => {
    const value = env[name]?.trim();
    if (!value) return false;
    const hash = shortHash(value);
    const codex = applied?.applied.codex;
    return hash !== legacyCloudCodexKeyHash(env) && hash !== applied?.env.OPENAI_API_KEY && hash !== applied?.env.CODEX_API_KEY
      && !(codex?.source === "key:codex" && codex.contentHash === hash);
  });
}

function stripUnboundCodexKeys(env: NodeJS.ProcessEnv, applied?: AppliedStateFile | null) {
  if (!env.OPENAI_API_KEY && !env.CODEX_API_KEY) return;
  const keep = cloudCodexGatewayKeys(env, applied);
  if (!keep.includes("OPENAI_API_KEY")) delete env.OPENAI_API_KEY;
  if (!keep.includes("CODEX_API_KEY")) delete env.CODEX_API_KEY;
}

// Only for an unbound native launch. A preset, explicitly selected key, or
// configured gateway owns its own credentials. A plain Cloud login must not
// inherit billing from an old image or the environment of a parent process.
export function stripUnboundCloudKeys(
  provider: "claude" | "codex" | "grok", env: NodeJS.ProcessEnv, projectRoot?: string,
): void {
  if (provider === "claude") {
    if (!env.ANTHROPIC_API_KEY && !env.ANTHROPIC_AUTH_TOKEN) return;
    const endpoint = claudeRouteSettingsSync(env, projectRoot).env.ANTHROPIC_BASE_URL ?? env.ANTHROPIC_BASE_URL;
    if (customAnthropicEndpoint(endpoint)) return;
    delete env.ANTHROPIC_API_KEY;
    delete env.ANTHROPIC_AUTH_TOKEN;
    return;
  }
  if (provider === "grok") {
    for (const name of Object.keys(env)) {
      const upper = name.toUpperCase();
      if (upper === "XAI_API_KEY" || upper === "GROK_CODE_XAI_API_KEY") delete env[name];
    }
    return;
  }
  stripUnboundCodexKeys(env);
}

export function applyCloudSignIns({ env = process.env, applied }: { env?: NodeJS.ProcessEnv; applied?: AppliedStateFile | null } = {}) {
  if (!isAdeCloudComputer(env)) return "not_cloud";
  const oldKey = env.OPENAI_API_KEY?.trim();
  stripUnboundCodexKeys(env, applied);
  stripUnboundCloudKeys("claude", env);
  delete env.GEMINI_API_KEY;
  stripUnboundCloudKeys("grok", env);
  if (!oldKey || env.OPENAI_API_KEY) return "no_key";
  legacyCodexKeyHashes.set(env, shortHash(oldKey));
  return "retired";
}
