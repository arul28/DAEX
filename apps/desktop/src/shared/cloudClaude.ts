import { CLAUDE_SETUP_ID, planAccountProvider } from "./providerPlans";

/**
 * The Claude setup token (`claude setup-token`) a person saves for DAEX Cloud,
 * in the account vault. The rules shared with Codex are in `providerPlans.ts`.
 */
export const CLAUDE_SETUP_VAULT_KEY = "cloud-claude-setup-v1";
const MAX_ACCOUNT_NAME = 40;

/** A name a person can read in one line, or null. */
export function cloudClaudeAccountName(value: unknown): string | null {
  const name = typeof value === "string" ? value.replace(/[\p{C}\s]+/gu, " ").trim() : "";
  return name && name.length <= MAX_ACCOUNT_NAME ? name : null;
}

/** Where an account's token is kept. Null for a Claude account that has its own login instead. */
export function cloudClaudeVaultKey(accountId: string | null | undefined): string | null {
  if (!accountId || accountId === "claude" || accountId === CLAUDE_SETUP_ID) return CLAUDE_SETUP_VAULT_KEY;
  return planAccountProvider(accountId) === "claude" ? `${CLAUDE_SETUP_VAULT_KEY}.${accountId}` : null;
}

/** The added account a vault key belongs to. */
export function cloudClaudeAccountOfKey(key: string): string | null {
  const id = key.startsWith(`${CLAUDE_SETUP_VAULT_KEY}.`) ? key.slice(CLAUDE_SETUP_VAULT_KEY.length + 1) : null;
  return planAccountProvider(id) === "claude" ? id : null;
}

/** Every setup token stays on DAEX Cloud, also one a later version saves. */
export function isClaudeSetupVaultKey(key: string): boolean {
  return key === CLAUDE_SETUP_VAULT_KEY || key.startsWith(`${CLAUDE_SETUP_VAULT_KEY}.`);
}

export function isClaudeSetupToken(value: unknown): value is string {
  return typeof value === "string" && /^sk-ant-oat01-[A-Za-z0-9_-]{32,4096}$/.test(value);
}
