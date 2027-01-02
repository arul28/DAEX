/**
 * Claude subscriptions on DAEX Cloud: in Chat, and one setup token for every
 * Cloud computer. The account server's `CLOUD_CLAUDE_SUBSCRIPTION` var decides.
 * Unset is on. `0` is off: subscriptions run in the CLI only, each computer
 * signs in by itself, and a saved token stays locked until it is on again.
 */
export function cloudClaudeSwitchOn(value: string | undefined): boolean {
  return value?.trim() !== "0";
}

export const CLAUDE_SETUP_ID = "claude-setup";
export const CLAUDE_SETUP_VAULT_KEY = "cloud-claude-setup-v1";

/** Claude accounts one person can save for Cloud: the main one and the ones they add by name. */
export const MAX_CLOUD_CLAUDE_ACCOUNTS = 10;
const MAX_ACCOUNT_NAME = 40;

/**
 * An added Claude account. Its id is the same everywhere: in the sign-in
 * route, in the vault item's key, and as the account on each Cloud computer.
 * A setup token can't say whose it is, so the person names the account.
 */
export type CloudClaudeAccount = { id: string; name: string; savedAt: number | null };

export function isCloudClaudeAccountId(value: unknown): value is `claude-cloud-${string}` {
  return typeof value === "string" && /^claude-cloud-[a-z0-9]{8}$/.test(value);
}

export function newCloudClaudeAccountId(): `claude-cloud-${string}` {
  const letters = Array.from(crypto.getRandomValues(new Uint8Array(8)), (byte) => (byte % 36).toString(36));
  return `claude-cloud-${letters.join("")}`;
}

/** A name a person can read in one line, or null. */
export function cloudClaudeAccountName(value: unknown): string | null {
  const name = typeof value === "string" ? value.replace(/[\p{C}\s]+/gu, " ").trim() : "";
  return name && name.length <= MAX_ACCOUNT_NAME ? name : null;
}

/** Where an account's token is kept. Null for a Claude account that has its own login instead. */
export function cloudClaudeVaultKey(accountId: string | null | undefined): string | null {
  if (!accountId || accountId === "claude" || accountId === CLAUDE_SETUP_ID) return CLAUDE_SETUP_VAULT_KEY;
  return isCloudClaudeAccountId(accountId) ? `${CLAUDE_SETUP_VAULT_KEY}.${accountId}` : null;
}

/** The added account a vault key belongs to. */
export function cloudClaudeAccountOfKey(key: string): string | null {
  const id = key.startsWith(`${CLAUDE_SETUP_VAULT_KEY}.`) ? key.slice(CLAUDE_SETUP_VAULT_KEY.length + 1) : null;
  return isCloudClaudeAccountId(id) ? id : null;
}

/** Every setup token stays on DAEX Cloud, also one a later version saves. */
export function isClaudeSetupVaultKey(key: string): boolean {
  return key === CLAUDE_SETUP_VAULT_KEY || key.startsWith(`${CLAUDE_SETUP_VAULT_KEY}.`);
}

export function isClaudeSetupToken(value: unknown): value is string {
  return typeof value === "string" && /^sk-ant-oat01-[A-Za-z0-9_-]{32,4096}$/.test(value);
}

/** Whether a sign-in list has a token for this account: `claude-setup` or an added account. Undefined from a server that doesn't say. */
export function cloudClaudeSaved(
  rows: readonly { id: string; saved?: boolean; accounts?: readonly CloudClaudeAccount[] }[], id: string,
): boolean | undefined {
  const row = cloudClaudeRow(rows);
  return id === CLAUDE_SETUP_ID ? row?.saved : row?.accounts?.some((account) => account.id === id);
}

/** The switch as a sign-in list reports it. A list without the row reads as off. */
export function cloudClaudeRow<T extends { id: string; enabled?: boolean }>(rows: readonly T[] | null | undefined): T | null {
  return rows?.find((row) => row.id === CLAUDE_SETUP_ID) ?? null;
}
