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

export function isClaudeSetupToken(value: unknown): value is string {
  return typeof value === "string" && /^sk-ant-oat01-[A-Za-z0-9_-]{32,4096}$/.test(value);
}

/** The switch as a sign-in list reports it. A list without the row reads as off. */
export function cloudClaudeRow<T extends { id: string; enabled?: boolean }>(rows: readonly T[] | null | undefined): T | null {
  return rows?.find((row) => row.id === CLAUDE_SETUP_ID) ?? null;
}
