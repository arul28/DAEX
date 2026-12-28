/** Legacy removal only. No pass value is read, even for an unreadable row. */
import { ACCOUNT_SCOPE_ALL } from "../../../shared/accountSettingsScope";
import { CLAUDE_PASS_VAULT_KIND } from "../../../shared/cloudSignIns";
import { CLAUDE_PASS_KEY_PREFIX } from "../../../shared/types/providerLogins";

type Logger = { warn?(event: string, meta?: Record<string, unknown>): void } | null | undefined;

export type ClaudePassVault = {
  list(): Array<{ key: string; deleted: boolean }>;
  remove(key: string): boolean;
};

/** Legacy cleanup needs key names and deletion only. */
export type ClaudePassVaultStoreLike = {
  list(scope?: string): Array<{ kind: string; key: string; deleted?: boolean }>;
  remove(scope: string, kind: typeof CLAUDE_PASS_VAULT_KIND, key: string): boolean;
};

export function claudePassVaultFromStore(store: ClaudePassVaultStoreLike): ClaudePassVault {
  return {
    list: () => store.list(ACCOUNT_SCOPE_ALL)
      .filter((row) => row.kind === CLAUDE_PASS_VAULT_KIND && row.key.startsWith(CLAUDE_PASS_KEY_PREFIX))
      .map((row) => ({ key: row.key, deleted: row.deleted === true })),
    remove: (key) => store.remove(ACCOUNT_SCOPE_ALL, CLAUDE_PASS_VAULT_KIND, key),
  };
}

/** Try every legacy key, even after a failed deletion. */
export function removeAllClaudePasses(vault: ClaudePassVault, logger?: Logger): boolean {
  let ok = true;
  for (const row of vault.list()) {
    if (row.deleted) continue;
    try {
      ok = vault.remove(row.key) && ok;
    } catch (error) {
      logger?.warn?.("claude_pass.remove_threw", { reason: error instanceof Error ? error.name : "unknown" });
      ok = false;
    }
  }
  return ok;
}
