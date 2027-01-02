import { CLAUDE_SETUP_VAULT_KEY, cloudClaudeSetup, isClaudeSetupToken } from "../../../shared/cloudClaude";
import { parseCloudSignIn } from "../../../shared/cloudSignIns";
import { claudeRouteConfigured, savedSignInPresent } from "../ai/providerConnectionStatus";
import { isAdeCloudComputer } from "./cloudComputerRules";

export type CloudClaudeVault = {
  sync(options?: { maxAgeMs: number }): Promise<string>;
  get(scope: string, kind: "integration", key: string): string | null | undefined;
};

// The machine account supplies the reader, including during pre-project boot.
// Never install a token into the brain's environment or a project file.
export async function cloudClaudeSetupToken(
  env: NodeJS.ProcessEnv, root?: string | null, getVault?: () => Promise<CloudClaudeVault | null | undefined>, maxAgeMs = 0,
  loginRejected?: () => boolean,
): Promise<string | null> {
  if (!cloudClaudeSetup || !getVault || !isAdeCloudComputer() || env.CLAUDE_CODE_OAUTH_TOKEN
    || env.ANTHROPIC_BASE_URL || env.ANTHROPIC_API_KEY || env.ANTHROPIC_AUTH_TOKEN
    || await claudeRouteConfigured(env, root ?? undefined)) return null;
  // Keep a working computer login. A rejected login may still leave credentials on disk.
  if (await savedSignInPresent("claude", env) && !loginRejected?.()) return null;
  const vault = await getVault();
  if (!vault || await vault.sync({ maxAgeMs }) !== "ready") return null;
  return parseCloudSignIn(vault.get("all", "integration", CLAUDE_SETUP_VAULT_KEY), isClaudeSetupToken)?.token ?? null;
}
