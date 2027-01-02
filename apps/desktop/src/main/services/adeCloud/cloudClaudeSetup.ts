import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { cloudClaudeVaultKey, isClaudeSetupToken } from "../../../shared/cloudClaude";
import { parseCloudSignIn } from "../../../shared/cloudSignIns";
import { claudeRouteConfigured, savedSignInPresent } from "../ai/providerConnectionStatus";
import { refreshProviderPlan } from "./providerPlanSwitch";
import { writeTextAtomic } from "../shared/utils";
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

type TokenOptions = {
  /** The Claude account on this computer that starts. Absent: the computer's own. */
  instanceId?: string | null;
  maxAgeMs?: number;
  loginRejected?: () => boolean;
};

// The machine account supplies the reader, including during pre-project boot.
// Never install a token into the brain's environment or a project file.
export async function cloudClaudeSetupToken(
  env: NodeJS.ProcessEnv, root?: string | null, getVault?: () => Promise<CloudClaudeVault | null | undefined>,
  { instanceId, maxAgeMs = 0, loginRejected }: TokenOptions = {},
): Promise<string | null> {
  const key = cloudClaudeVaultKey(instanceId);
  if (!key || !getVault || !isAdeCloudComputer() || env.CLAUDE_CODE_OAUTH_TOKEN
    || env.ANTHROPIC_BASE_URL || env.ANTHROPIC_API_KEY || env.ANTHROPIC_AUTH_TOKEN
    || await claudeRouteConfigured(env, root ?? undefined)) return null;
  // Keep a working computer login. A rejected login may still leave credentials on disk.
  if (await savedSignInPresent("claude", env) && !loginRejected?.()) return null;
  if (!await refreshProviderPlan("claude")) return null;
  const vault = await getVault();
  if (!vault || !await syncedInTime(vault, maxAgeMs)) return null;
  return parseCloudSignIn(vault.get("all", "integration", key), isClaudeSetupToken)?.token ?? null;
}

type WarnLogger = { warn?: (event: string, meta?: Record<string, unknown>) => void } | null | undefined;

/** The CLI then shows its own first screens. The file's text stays out of the log: a JSON error can quote it. */
function unreadable(error: unknown, logger?: WarnLogger): void {
  const reason = (error as NodeJS.ErrnoException).code ?? (error instanceof Error ? error.name : "unknown");
  if (logger?.warn) logger.warn("cloud_claude.first_run_unreadable", { reason });
  else console.warn(`[cloud_claude] first-run settings left as they are: ${reason}`);
}

/**
 * Claude Code opens with its theme and login screens until its own config says
 * the first run is done, also when its environment has a token. A saved token
 * says so for it. `false` takes back only what this wrote, so a computer
 * without the token asks for a sign-in as it always did.
 */
export function setCloudClaudeFirstRun(env: NodeJS.ProcessEnv, done: boolean, logger?: WarnLogger): void {
  let file = path.join(env.CLAUDE_CONFIG_DIR?.trim() || env.HOME?.trim() || os.homedir(), ".claude.json");
  // A Cloud Mac links it to its saved drive (including as a dangling symlink before first write). Written at the target, so the link stays.
  try {
    file = fs.realpathSync(file);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "ENOENT") return unreadable(error, logger);
    try {
      const stat = fs.lstatSync(file);
      if (stat.isSymbolicLink()) {
        file = path.resolve(path.dirname(file), fs.readlinkSync(file));
        fs.mkdirSync(path.dirname(file), { recursive: true });
      }
    } catch (linkError) {
      if ((linkError as NodeJS.ErrnoException).code !== "ENOENT") return unreadable(linkError, logger);
    }
  }
  const mark = `${file}.daex-first-run`;
  if (!done && !fs.existsSync(mark)) return;
  let config: unknown = {};
  try {
    // A new Cloud Mac starts with an empty one.
    config = JSON.parse(fs.readFileSync(file, "utf8").trim() || "{}");
  } catch (error) {
    // Claude's history lives in this file too: one that can't be read is never replaced.
    if ((error as NodeJS.ErrnoException).code !== "ENOENT") return unreadable(error, logger);
  }
  if (!config || typeof config !== "object" || Array.isArray(config)) return unreadable(new Error("not a settings object"), logger);
  let wroteMark = false;
  if (done) {
    if ((config as { hasCompletedOnboarding?: unknown }).hasCompletedOnboarding === true) return;
    writeTextAtomic(mark, "");
    wroteMark = true;
  }
  try {
    writeTextAtomic(file, `${JSON.stringify({ ...config, hasCompletedOnboarding: done }, null, 2)}\n`, { mode: 0o600 });
  } catch (error) {
    if (wroteMark) fs.rmSync(mark, { force: true });
    throw error;
  }
  if (!done) fs.rmSync(mark, { force: true });
}

/** The token for a CLI session, with the CLI's first-run screens out of its way. */
export async function cloudClaudeCliToken(...args: Parameters<typeof cloudClaudeSetupToken>): Promise<string | null> {
  const [env] = args;
  const token = await cloudClaudeSetupToken(...args);
  if (isAdeCloudComputer() && (token || !await savedSignInPresent("claude", env))) setCloudClaudeFirstRun(env, token != null);
  return token;
}
