/**
 * Pure configuration & cache holder for DAEX's GitHub Copilot OAuth client.
 *
 * Kept separate from `copilotAccountAuth.ts` so headless/CLI modules that wire
 * `githubService.ts` never transitively pull Electron-dependent credential stores.
 */
import type { CopilotGithubAccountsResponse } from "../../../shared/types/copilotAccounts";
import {
  createCopilotAccountClient,
  type CopilotAccountClient,
} from "../../../shared/github/copilotAccountClient";

export type CopilotAccountAuthBridge = {
  getBaseUrl: () => string | null | undefined;
  getAccountUserId: () => string | null;
  getBearerToken: (options?: { forceRefresh?: boolean }) => Promise<string | null>;
  getMachineKey: () => string | null | undefined;
  isCloud: () => boolean;
  getAdeDir: () => string | null | undefined;
};

let bridge: CopilotAccountAuthBridge | null = null;
let accountUserId: string | null = null;
let client: CopilotAccountClient | null = null;
let cachedAccounts: { at: number; data: CopilotGithubAccountsResponse } | null = null;

export function configureCopilotAccountAuth(next: CopilotAccountAuthBridge | null): void {
  bridge = next;
  syncAccountUserId();
}

export function invalidateCopilotAccountAuthCache(githubUserId?: number): void {
  cachedAccounts = null;
  client?.clearCache(githubUserId);
}

export function getCopilotAccountBridge(): CopilotAccountAuthBridge | null {
  return bridge;
}

function syncAccountUserId(): string | null {
  const current = bridge?.getAccountUserId()?.trim() || null;
  if (accountUserId !== current) {
    invalidateCopilotAccountAuthCache();
    accountUserId = current;
    client = null;
  }
  return current;
}

export function getCopilotAccountClient(): CopilotAccountClient | null {
  if (syncAccountUserId() && bridge && !client) {
    // Projects share one client for this sign-in. A new project supplies fresh
    // callbacks without detaching workers that already hold a token provider.
    const bound: CopilotAccountClient = createCopilotAccountClient({
      getBaseUrl: () => bridge?.getBaseUrl(),
      getBearerToken: options => bridge?.getBearerToken(options) ?? Promise.resolve(null),
      getMachineKey: () => bridge?.getMachineKey(),
      isCloud: () => bridge?.isCloud() ?? false,
      getAccountUserId: (): string | null => {
        const current = syncAccountUserId();
        return client === bound ? current : null;
      },
    });
    client = bound;
  }
  return client;
}

export function getCachedCopilotAccounts(): { at: number; data: CopilotGithubAccountsResponse } | null {
  return syncAccountUserId() ? cachedAccounts : null;
}

export function setCachedCopilotAccounts(next: { at: number; data: CopilotGithubAccountsResponse } | null): void {
  cachedAccounts = next;
}
