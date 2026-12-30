/**
 * Machine-side GitHub Copilot OAuth & credential resolver.
 *
 * Bridges DAEX's multi-account GitHub Copilot OAuth backend
 * (`apps/account-directory/src/copilotGithub/`) with the Copilot SDK pool,
 * tracked Copilot terminals, Settings, Cloud boot readiness, and usage quota.
 *
 * Auth precedence (never silently overrides an explicit choice or signed-in account):
 *   1. Explicit `githubUserId` OAuth account (strict — no fallback if excluded/reauth)
 *   2. Explicit Fine-Grained PAT (`credentialId` / `explicitPat`)
 *   3. Machine default (or first active) DAEX Copilot OAuth account allowed here
 *   4. Local `copilot login` (`~/.copilot/config.json`) or local `gh auth`
 *   5. Stored Fine-Grained PAT (`apiKeyStore` `"copilot"`) ONLY when eligible
 *      (`!rejectedAt && useWhenSignedOut !== false`)
 */

import fs from "node:fs";
import path from "node:path";
import type {
  CopilotAccountsSetDefaultArgs,
  CopilotGithubAccountsResponse,
  CopilotGithubAccountSummary,
  CopilotGithubSignInReadResponse,
  CopilotGithubSignInStartResponse,
  CopilotMachineAccountsSnapshot,
} from "../../../shared/types/copilotAccounts";
import { parseCopilotWhereChange } from "../../../shared/types/copilotAccounts";
import { AdeExpectedError } from "../../../shared/expectedError";
import { isRecord } from "../../../shared/guards";
import { DEFAULT_API_CREDENTIAL_ID, cloudProviderKeyEligible, providerKeyEligible } from "../../../shared/types/apiCredentials";
import {
  configureCopilotAccountAuth,
  getCachedCopilotAccounts,
  getCopilotAccountBridge,
  getCopilotAccountClient,
  invalidateCopilotAccountAuthCache,
  setCachedCopilotAccounts,
  type CopilotAccountAuthBridge,
} from "./copilotAccountConfig";
import { isAdeCloudComputer } from "../adeCloud/cloudComputerRules";
import { notifyProviderLoginsChanged } from "../providerLogins/providerLoginHooks";
import { getMachineMainLogger } from "../logging/machineLogger";
import { copilotConfigHome, ghHostsFiles, readEnvCaseInsensitive } from "../shared/providerConfigHomes";

export { configureCopilotAccountAuth, invalidateCopilotAccountAuthCache, type CopilotAccountAuthBridge };

export type CopilotResolvedSessionAuth =
  | {
      kind: "oauth";
      githubUserId: number;
      login: string;
      source: "copilot_app" | "github_app";
      acquireToken: (options?: { forceRefresh?: boolean; forExistingChat?: boolean }) => Promise<{ accessToken: string; expiresInSec: number }>;
    }
  | { kind: "pat"; token: string; credentialId: string }
  | { kind: "local" }
  | { kind: "none" };

export type { CopilotMachineAccountsSnapshot };

const DEFAULT_ACCOUNT_FILE = "copilot-default-account.json";
const ACCOUNTS_CACHE_TTL_MS = 15_000;

function defaultAccountFilePath(): string | null {
  const dir = getCopilotAccountBridge()?.getAdeDir()?.trim();
  return dir ? path.join(dir, DEFAULT_ACCOUNT_FILE) : null;
}

export function getCopilotDefaultGithubUserId(): number | null {
  const file = defaultAccountFilePath();
  if (!file) return null;
  try {
    const parsed = JSON.parse(fs.readFileSync(file, "utf8")) as { githubUserId?: unknown };
    return typeof parsed.githubUserId === "number" && Number.isSafeInteger(parsed.githubUserId) && parsed.githubUserId > 0
      ? parsed.githubUserId
      : null;
  } catch {
    return null;
  }
}

export function setCopilotDefaultGithubUserId(githubUserId: number | null): void {
  const file = defaultAccountFilePath();
  if (!file) return;
  if (githubUserId == null) {
    fs.rmSync(file, { force: true });
  } else {
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, JSON.stringify({ githubUserId }, null, 2), { mode: 0o600 });
  }
  notifyProviderLoginsChanged();
}

export async function setCopilotCloudDefaultGithubUserId(githubUserId: number | null): Promise<CopilotGithubAccountsResponse> {
  const client = getCopilotAccountClient();
  if (!client) throw new Error("Sign in to DAEX first.");
  const next = await client.setCloudDefault(githubUserId);
  // The PUT returns a Cloud-scoped list. Never cache it as this computer's list.
  setCachedCopilotAccounts(null);
  notifyProviderLoginsChanged();
  return next;
}

export async function setCopilotAccountsDefault(args: CopilotAccountsSetDefaultArgs): Promise<CopilotMachineAccountsSnapshot> {
  const id = args?.githubUserId;
  if (id !== null && (!Number.isSafeInteger(id) || id <= 0)) throw new Error("Choose a valid GitHub user ID.");
  if (args.isCloud === true) await setCopilotCloudDefaultGithubUserId(id);
  else setCopilotDefaultGithubUserId(id);
  return getCopilotMachineAccountsSnapshot();
}

function parseCopilotConfigLogins(raw: string): string[] {
  try {
    const json = raw.split(/\r?\n/).filter((line) => !line.trimStart().startsWith("//")).join("\n");
    const parsed = JSON.parse(json) as {
      logged_in_users?: unknown;
      loggedInUsers?: unknown;
      lastLoggedInUser?: unknown;
      last_logged_in_user?: unknown;
    };
    const users = Array.isArray(parsed.loggedInUsers) ? parsed.loggedInUsers : parsed.logged_in_users;
    if (!Array.isArray(users)) return [];
    const loginOf = (user: unknown): string => {
      const login = (user as { login?: unknown } | null)?.login;
      return typeof login === "string" ? login.trim() : "";
    };
    const current = loginOf(parsed.lastLoggedInUser ?? parsed.last_logged_in_user);
    return users
      .map(loginOf)
      .filter(Boolean)
      .sort((a, b) => Number(b === current) - Number(a === current));
  } catch {
    return [];
  }
}

function readLocalCopilotLogin(env: NodeJS.ProcessEnv = process.env): string | null {
  try {
    const raw = fs.readFileSync(path.join(copilotConfigHome({ env }), "config.json"), "utf8");
    const users = parseCopilotConfigLogins(raw);
    return users[0] ?? null;
  } catch {
    return null;
  }
}

function readLocalGhLogin(env: NodeJS.ProcessEnv = process.env): string | null {
  for (const hostsFile of ghHostsFiles({ env })) {
    try {
      const raw = fs.readFileSync(hostsFile, "utf8");
      let inGithub = false;
      for (const line of raw.split(/\r?\n/)) {
        if (/^\S/.test(line)) {
          inGithub = /^["']?github\.com["']?\s*:\s*$/.test(line.trim());
          continue;
        }
        if (!inGithub) continue;
        const match = /^\s+user\s*:\s*(.*)$/.exec(line);
        if (match) {
          const user = match[1]!.replace(/\s+#.*$/, "").trim().replace(/^["']|["']$/g, "").trim();
          if (user) return user;
        }
      }
    } catch {
      continue;
    }
  }
  return null;
}

export async function listCopilotOAuthAccounts(options?: {
  force?: boolean;
  machineKey?: string | null;
  isCloud?: boolean;
}): Promise<CopilotGithubAccountsResponse | null> {
  const client = getCopilotAccountClient();
  if (!client) return null;
  const customScope = options?.machineKey !== undefined || options?.isCloud !== undefined;
  const cachedAccounts = getCachedCopilotAccounts();
  if (!customScope && !options?.force && cachedAccounts && Date.now() - cachedAccounts.at < ACCOUNTS_CACHE_TTL_MS) {
    return cachedAccounts.data;
  }
  const revision = client.cacheRevision;
  try {
    const data = await client.listAccounts(
      customScope ? { machineKey: options?.machineKey, isCloud: options?.isCloud } : undefined,
    );
    if (!Array.isArray(data?.accounts) || getCopilotAccountClient() !== client || revision !== client.cacheRevision) return null;
    if (!customScope) setCachedCopilotAccounts({ at: Date.now(), data });
    return data;
  } catch {
    getMachineMainLogger().warn("copilot.account_list_failed");
    return null;
  }
}

export async function getCopilotMachineAccountsSnapshot(options?: {
  force?: boolean;
  env?: NodeJS.ProcessEnv;
}): Promise<CopilotMachineAccountsSnapshot> {
  const env = options?.env ?? process.env;
  const localCopilotLogin = readLocalCopilotLogin(env);
  const localGhLogin = readLocalGhLogin(env);
  const defaultGithubUserId = getCopilotDefaultGithubUserId();
  const client = getCopilotAccountClient();
  if (!client) {
    return {
      accounts: [],
      reusableGithubApp: null,
      copilotAppConfigured: false,
      defaultCloudGithubUserId: null,
      defaultGithubUserId,
      localCopilotLogin,
      localGhLogin,
      accountReachable: false,
    };
  }
  const revision = client.cacheRevision;
  try {
    const data = await client.listAccounts();
    if (getCopilotAccountClient() !== client || revision !== client.cacheRevision) throw new Error("The DAEX account changed.");
    setCachedCopilotAccounts({ at: Date.now(), data });
    return {
      ...data,
      defaultGithubUserId,
      localCopilotLogin,
      localGhLogin,
      accountReachable: true,
    };
  } catch (error) {
    return {
      accounts: [],
      reusableGithubApp: null,
      copilotAppConfigured: false,
      defaultCloudGithubUserId: null,
      defaultGithubUserId,
      localCopilotLogin,
      localGhLogin,
      accountReachable: false,
      error: error instanceof Error ? error.message : String(error),
    };
  }
}

export async function reuseConnectedGithubForCopilot(): Promise<CopilotGithubAccountsResponse> {
  const client = getCopilotAccountClient();
  if (!client) throw new Error("Sign in to DAEX first.");
  const next = await client.reuseGithub();
  setCachedCopilotAccounts(null);
  notifyProviderLoginsChanged();
  return next;
}

export async function startCopilotGithubSignIn(
  clientKind: "desktop" | "web" | "ios" | "cli",
  returnTo?: string,
): Promise<CopilotGithubSignInStartResponse> {
  const client = getCopilotAccountClient();
  if (!client) throw new Error("Sign in to DAEX first.");
  return client.startSignIn({ client: clientKind, ...(returnTo ? { returnTo } : {}) });
}

export async function readCopilotGithubSignIn(signInId: string): Promise<CopilotGithubSignInReadResponse> {
  const client = getCopilotAccountClient();
  if (!client) throw new Error("Sign in to DAEX first.");
  const status = await client.readSignIn(signInId);
  if (status.status === "done") {
    invalidateCopilotAccountAuthCache();
    notifyProviderLoginsChanged();
  }
  return status;
}

export async function setCopilotGithubAccountWhere(args: unknown): Promise<CopilotGithubAccountsResponse> {
  if (!isRecord(args) || typeof args.githubUserId !== "number" || !Number.isSafeInteger(args.githubUserId) || args.githubUserId <= 0) {
    throw new Error("Choose a GitHub account.");
  }
  const change = parseCopilotWhereChange(args);
  if (!change) throw new Error("Choose where to use this account.");
  const client = getCopilotAccountClient();
  if (!client) throw new Error("Sign in to DAEX first.");
  const next = await client.setWhere(args.githubUserId, change);
  setCachedCopilotAccounts(null);
  notifyProviderLoginsChanged();
  return next;
}

export async function removeCopilotGithubAccount(
  githubUserId: number,
): Promise<CopilotGithubAccountsResponse & { revokedAtGitHub?: boolean }> {
  const client = getCopilotAccountClient();
  if (!client) throw new Error("Sign in to DAEX first.");
  const next = await client.removeAccount(githubUserId);
  if (getCopilotDefaultGithubUserId() === githubUserId) setCopilotDefaultGithubUserId(null);
  setCachedCopilotAccounts(null);
  notifyProviderLoginsChanged();
  return next;
}

function pickActiveOAuthAccount(
  listed: CopilotGithubAccountsResponse,
  isCloud: boolean,
  requestedGithubUserId?: number | null,
  forExistingChat = false,
): CopilotGithubAccountSummary | null {
  const available = (account: CopilotGithubAccountSummary) => isCloud ? account.availableOnCloud : account.availableHere;
  if (requestedGithubUserId != null) {
    return listed.accounts.find((a) => a.githubUserId === requestedGithubUserId
      && a.state === "active" && (forExistingChat || available(a))) ?? null;
  }
  const usable = listed.accounts.filter((a) => a.state === "active" && available(a));
  const preferredId = isCloud ? listed.defaultCloudGithubUserId : getCopilotDefaultGithubUserId();
  return usable.find((a) => a.githubUserId === preferredId) ?? usable[0] ?? null;
}

/**
 * Resolve the effective Copilot credential for a chat, status probe, model list,
 * quota poll, or tracked terminal on this machine.
 */
export async function resolveCopilotSessionAuth(options?: {
  githubUserId?: number | null;
  credentialId?: string | null;
  explicitPat?: boolean;
  allowAutomaticPat?: boolean;
  forExistingChat?: boolean;
  env?: NodeJS.ProcessEnv;
}): Promise<CopilotResolvedSessionAuth> {
  const env = options?.env ?? process.env;
  const isCloud = getCopilotAccountBridge()?.isCloud() ?? isAdeCloudComputer(env);
  const eligible = isCloud ? cloudProviderKeyEligible : providerKeyEligible;
  const requestedPatId = options?.credentialId?.trim() || (options?.explicitPat ? DEFAULT_API_CREDENTIAL_ID : null);

  // 1. Explicit Fine-Grained PAT selection
  if (requestedPatId) {
    const { getApiCredentialKey, getApiCredentialSummary } = await import("./apiKeyStore");
    const summary = getApiCredentialSummary("copilot", requestedPatId);
    const token = summary?.source === "store" && eligible(summary, true)
      ? getApiCredentialKey("copilot", requestedPatId)
      : null;
    return token ? { kind: "pat", token, credentialId: requestedPatId } : { kind: "none" };
  }

  // Recheck the scope and default at session open, including changes made from another device.
  const activeClient = getCopilotAccountClient();
  const revision = activeClient?.cacheRevision;
  const listed = await listCopilotOAuthAccounts({ force: options?.forExistingChat !== undefined });
  // A failed or invalidated lookup is not permission to change accounts.
  // Signed-out clients and a confirmed empty list can still use local auth.
  if (activeClient !== getCopilotAccountClient() || (activeClient && (!listed || revision !== activeClient.cacheRevision))) {
    throw new AdeExpectedError("Could not check your Copilot accounts. Try again.", "user");
  }
  const oauth = listed ? pickActiveOAuthAccount(listed, isCloud, options?.githubUserId, options?.forExistingChat) : null;
  if (oauth && activeClient) {
    return {
      kind: "oauth",
      githubUserId: oauth.githubUserId,
      login: oauth.login,
      source: oauth.source,
      acquireToken: async (opts) => {
        const res = await activeClient.getToken({
          githubUserId: oauth.githubUserId,
          forExistingChat: opts?.forExistingChat ?? options?.forExistingChat,
          forceRefresh: opts?.forceRefresh,
        });
        return { accessToken: res.accessToken, expiresInSec: res.expiresInSec };
      },
    };
  }

  if (options?.githubUserId != null) return { kind: "none" };

  // 4. Local `copilot login` or `gh auth` (or explicit shell `COPILOT_GITHUB_TOKEN`)
  if (readEnvCaseInsensitive(env, "COPILOT_GITHUB_TOKEN")?.trim() || readLocalCopilotLogin(env) || readLocalGhLogin(env)) {
    return { kind: "local" };
  }

  // 5. Stored Fine-Grained PAT (only when automatic use is enabled and not rejected)
  if (options?.allowAutomaticPat === false) return { kind: "none" };
  try {
    const { getApiCredentialKey, getApiCredentialSummary } = await import("./apiKeyStore");
    const summary = getApiCredentialSummary("copilot", DEFAULT_API_CREDENTIAL_ID);
    if (summary?.source === "store" && eligible(summary, false)) {
      const token = getApiCredentialKey("copilot", DEFAULT_API_CREDENTIAL_ID);
      if (token) return { kind: "pat", token, credentialId: DEFAULT_API_CREDENTIAL_ID };
    }
  } catch {
    getMachineMainLogger().warn("copilot.credential_lookup_failed");
  }

  return { kind: "none" };
}
