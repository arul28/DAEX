import type {
  CopilotGithubAccountsResponse,
  CopilotGithubAccountSummary,
  CopilotGithubSignInReadResponse,
  CopilotGithubSignInStartResponse,
} from "../../../../account-directory/src/copilotGithub/contract";
import { DAEX_CLOUD_WHERE_KEY, type WhereScope } from "../whereScope";

export type {
  CopilotGithubAccountsResponse,
  CopilotGithubAccountSummary,
  CopilotGithubSignInReadResponse,
  CopilotGithubSignInStartResponse,
};

export type CopilotMachineAccountsSnapshot = CopilotGithubAccountsResponse & {
  /** Machine-local default `githubUserId` when multiple OAuth accounts are available here; null = first active. */
  defaultGithubUserId: number | null;
  /** Local `copilot login` username from `~/.copilot/config.json`, if present on this machine. */
  localCopilotLogin: string | null;
  /** Local `gh` CLI username from `hosts.yml`, if present on this machine. */
  localGhLogin: string | null;
  /** True when the user is signed into DAEX and the account directory answered. */
  accountReachable: boolean;
  error?: string;
};

export type CopilotAccountsSignInStartArgs = {
  client?: "desktop" | "web" | "ios" | "cli";
  returnTo?: string;
};

export type CopilotAccountsSignInReadArgs = {
  signInId: string;
};

export type CopilotAccountsSetWhereArgs = {
  githubUserId: number;
  where: WhereScope;
};

export type CopilotAccountsRemoveArgs = {
  githubUserId: number;
};

export type CopilotAccountsSetDefaultArgs = {
  githubUserId: number | null;
  /** True selects the account-wide Cloud preference. Otherwise use the pinned computer. */
  isCloud?: boolean;
};

/** Toggle one target without changing access for offline or future computers. */
export function toggleCopilotWhereTarget(
  where: WhereScope,
  targetKey: string,
  enabled: boolean,
  knownMachineKeys: readonly string[] = [],
): WhereScope {
  const key = targetKey.trim();
  if (!key) return where;
  const only = where.mode === "only";
  const listed = new Set(where.machines);
  if (only === enabled) listed.add(key);
  else listed.delete(key);
  if (!only && !listed.size) return { mode: "everywhere", machines: [] };

  // Keep the menu's order, including Cloud, without dropping unlisted computers.
  const order = new Set([...knownMachineKeys, DAEX_CLOUD_WHERE_KEY, ...listed]);
  return { mode: only ? "only" : "except", machines: [...order].filter((entry) => listed.has(entry)) };
}
