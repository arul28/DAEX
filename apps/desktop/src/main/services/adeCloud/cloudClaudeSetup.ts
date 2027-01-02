import { CLAUDE_SETUP_VAULT_KEY, isClaudeSetupToken } from "../../../shared/cloudClaude";
import { parseCloudSignIn } from "../../../shared/cloudSignIns";
import { claudeRouteConfigured, savedSignInPresent } from "../ai/providerConnectionStatus";
import { refreshCloudClaudeSwitch } from "./cloudClaudeSwitch";
import { isAdeCloudComputer } from "./cloudComputerRules";

export type CloudClaudeVault = {
  sync(options?: { maxAgeMs: number }): Promise<string>;
  get(scope: string, kind: "integration", key: string): string | null | undefined;
};

/** A relay request can take a minute. A start waits this long for it, then reads as having no token. */
const VAULT_WAIT_MS = 10_000;

async function syncedInTime(vault: CloudClaudeVault, maxAgeMs: number): Promise<boolean> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    return await Promise.race([
      vault.sync({ maxAgeMs }).then((status) => status === "ready"),
      new Promise<false>((resolve) => { timer = setTimeout(() => resolve(false), VAULT_WAIT_MS); }),
    ]);
  } finally {
    clearTimeout(timer);
  }
}

// The machine account supplies the reader, including during pre-project boot.
// Never install a token into the brain's environment or a project file.
export async function cloudClaudeSetupToken(
  env: NodeJS.ProcessEnv, root?: string | null, getVault?: () => Promise<CloudClaudeVault | null | undefined>, maxAgeMs = 0,
  loginRejected?: () => boolean,
): Promise<string | null> {
  if (!getVault || !isAdeCloudComputer() || env.CLAUDE_CODE_OAUTH_TOKEN
    || env.ANTHROPIC_BASE_URL || env.ANTHROPIC_API_KEY || env.ANTHROPIC_AUTH_TOKEN
    || await claudeRouteConfigured(env, root ?? undefined)) return null;
  // Keep a working computer login. A rejected login may still leave credentials on disk.
  if (await savedSignInPresent("claude", env) && !loginRejected?.()) return null;
  if (!await refreshCloudClaudeSwitch()) return null;
  const vault = await getVault();
  if (!vault || !await syncedInTime(vault, maxAgeMs)) return null;
  return parseCloudSignIn(vault.get("all", "integration", CLAUDE_SETUP_VAULT_KEY), isClaudeSetupToken)?.token ?? null;
}
