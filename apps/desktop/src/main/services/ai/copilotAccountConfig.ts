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
  getBearerToken: (options?: { forceRefresh?: boolean }) => Promise<string | null>;
  getMachineKey: () => string | null | undefined;
  isCloud: () => boolean;
  getAdeDir: () => string | null | undefined;
};

let bridge: CopilotAccountAuthBridge | null = null;
let client: CopilotAccountClient | null = null;
let cachedAccounts: { at: number; data: CopilotGithubAccountsResponse } | null = null;

export function configureCopilotAccountAuth(next: CopilotAccountAuthBridge | null): void {
  bridge = next;
  cachedAccounts = null;
  client?.clearCache();
  client = next
    ? createCopilotAccountClient({
        getBaseUrl: next.getBaseUrl,
        getBearerToken: next.getBearerToken,
        getMachineKey: next.getMachineKey,
        isCloud: next.isCloud,
      })
    : null;
}

export function invalidateCopilotAccountAuthCache(githubUserId?: number): void {
  cachedAccounts = null;
  client?.clearCache(githubUserId);
}

export function getCopilotAccountBridge(): CopilotAccountAuthBridge | null {
  return bridge;
}

export function getCopilotAccountClient(): CopilotAccountClient | null {
  return client;
}

export function getCachedCopilotAccounts(): { at: number; data: CopilotGithubAccountsResponse } | null {
  return cachedAccounts;
}

export function setCachedCopilotAccounts(next: { at: number; data: CopilotGithubAccountsResponse } | null): void {
  cachedAccounts = next;
}
