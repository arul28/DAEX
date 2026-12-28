/**
 * Retired extra Codex account vault sync. Codex accounts stay local to each
 * computer and are never copied, renewed, or taken over through the vault.
 */

import type { ProviderLoginCodexAccount } from "../../../shared/types/providerLogins";
import type { ProviderLoginStateFile } from "./providerLoginState";
import type { ProviderLoginVault, SyncShared } from "./providerLoginSyncShared";
import type { ProviderLoginMachine } from "./providerLoginPayload";

/** The computer's own list of Codex accounts (kept for compatibility with callers). */
export type CodexAccountStore = {
  /** Every Codex account but the base login. */
  list(): Array<{ id: string; configHome: string }>;
  create(): { id: string; configHome: string };
  /** Take the account card away; its home stays. */
  remove(id: string): void;
  /** A login changed in one of these homes: read the accounts' names again. */
  changed?(): void;
};

const EXTRA_KEY = /^codex\/([0-9a-f]{12})\/x\.([a-z0-9-]+)$/;

export function isCodexAccountKey(key: string): boolean {
  return EXTRA_KEY.test(key);
}

export function createCodexAccounts(_s: SyncShared) {
  return {
    async pass(_vault: ProviderLoginVault, _state: ProviderLoginStateFile, _machine: ProviderLoginMachine): Promise<void> {},
    async forgetOthers(_accountUserId: string | null): Promise<void> {},
    keepOut(_state: ProviderLoginStateFile, _identity: string | null): void {},
    expiring(_instanceId?: string | null): string[] {
      return [];
    },
    async ensureFresh(_instanceId?: string | null): Promise<void> {},
    instanceOf(_state: ProviderLoginStateFile, _keys: ReadonlySet<string>): string | null {
      return null;
    },
    status(_accountUserId: string | null, _vault: ProviderLoginVault | null): ProviderLoginCodexAccount[] {
      return [];
    },
  };
}

/** A login back this soon after it was removed was written by a running CLI: no person signs in again that fast. */
export const REWRITE_MS = 8_000;

export type CodexAccountJobs = ReturnType<typeof createCodexAccounts>;
