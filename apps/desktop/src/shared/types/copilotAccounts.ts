import type {
  CopilotGithubAccountsResponse,
  CopilotGithubAccountSummary,
  CopilotGithubSignInReadResponse,
  CopilotGithubSignInStartResponse,
} from "../../../../account-directory/src/copilotGithub/contract";
import { DAEX_CLOUD_WHERE_KEY, MAX_MACHINES_IN_LIST, type WhereScope } from "../whereScope";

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

/** GitHub's numeric user ID. It names an account and is not a credential. */
export function isCopilotGithubUserId(value: unknown): value is number {
  return typeof value === "number" && Number.isSafeInteger(value) && value > 0;
}

export type CopilotAccountsSignInStartArgs = {
  client?: "desktop" | "web" | "ios" | "cli";
  returnTo?: string;
};

export type CopilotAccountsSignInReadArgs = {
  signInId: string;
};

export type CopilotWhereTarget = {
  targetKey: string;
  enabled: boolean;
  knownMachineKeys?: readonly string[];
};

export type CopilotAccountsSetWhereArgs = { githubUserId: number } & ({ where: WhereScope } | CopilotWhereTarget);

export function parseCopilotWhere(raw: unknown): WhereScope | null {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return null;
  const obj = raw as Record<string, unknown>;
  const mode = obj.mode;
  if (mode !== "everywhere" && mode !== "only" && mode !== "except") return null;
  if (!Array.isArray(obj.machines) || obj.machines.length > MAX_MACHINES_IN_LIST) return null;
  if (mode === "everywhere" && obj.machines.length > 0) return null;
  if (!obj.machines.every((m) => typeof m === "string" && m.trim().length > 0 && m.trim() === m && m.length <= 128)) {
    return null;
  }
  return { mode, machines: [...new Set<string>(obj.machines)] };
}

/** A switch carries just the intended edit. Only a full scope editor replaces the list. */
export function parseCopilotWhereChange(raw: Record<string, unknown>): WhereScope | CopilotWhereTarget | null {
  const { where, targetKey, enabled, knownMachineKeys } = raw;
  if (where !== undefined) {
    if (targetKey !== undefined || enabled !== undefined || knownMachineKeys !== undefined) return null;
    return parseCopilotWhere(where);
  }
  const validKey = (key: unknown): key is string =>
    typeof key === "string" && key.length > 0 && key.length <= 128 && key.trim() === key;
  if (!validKey(targetKey) || typeof enabled !== "boolean") return null;
  if (knownMachineKeys !== undefined && (!Array.isArray(knownMachineKeys) || !knownMachineKeys.every(validKey))) return null;
  return { targetKey, enabled, knownMachineKeys };
}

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
