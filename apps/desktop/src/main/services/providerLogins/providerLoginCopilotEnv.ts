/**
 * Compatibility storage for a legacy Cloud key. Keep it in memory and add
 * it only to a local-login launch without its own GitHub credentials.
 * DAEX resolves Copilot OAuth and fine-grained PATs separately at launch.
 * Custom provider routes never use this helper.
 */

/** The Copilot runtime's token variables, in the order it reads them (`COPILOT_TOKEN_ENV_KEYS`). */
const TOKEN_NAMES = ["COPILOT_GITHUB_TOKEN", "GH_TOKEN", "GITHUB_TOKEN"] as const;
const TOKEN_NAME = "COPILOT_GITHUB_TOKEN";

let carried: { token: string; hash: string } | null = null;

/** Apply only. `hash` names the copy (the payload's content hash, or the token's short hash); null clears it. */
export function setCopilotCarriedToken(next: { token: string; hash: string } | null): void {
  carried = next && next.token ? { token: next.token, hash: next.hash } : null;
}

/** The hash of the copy in use here, or null: apply's "the same copy". Never the token. */
export function copilotCarriedHash(): string | null {
  return carried?.hash ?? null;
}

function hasToken(env: NodeJS.ProcessEnv, platform: NodeJS.Platform): boolean {
  if (platform !== "win32") return TOKEN_NAMES.some((name) => Boolean(env[name]?.trim()));
  const names = new Set<string>(TOKEN_NAMES);
  return Object.entries(env).some(([key, value]) => names.has(key.toUpperCase()) && Boolean(value?.trim()));
}

/**
 * The env a Copilot process starts with: a copy with the carried token as
 * `COPILOT_GITHUB_TOKEN` when one is set here and `env` has no Copilot token
 * of its own; else `env` itself. Never logs, never throws.
 */
export function withCopilotCarriedEnv(env: NodeJS.ProcessEnv, platform: NodeJS.Platform = process.platform): NodeJS.ProcessEnv {
  if (!carried || hasToken(env, platform)) return env;
  return { ...env, [TOKEN_NAME]: carried.token };
}
