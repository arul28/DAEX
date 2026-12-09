/**
 * Logins the person removed from DAEX ("Remove login" in Settings ›
 * Providers): a coworker's login on a shared computer. Each is kept as a
 * one-way code of the provider and the login's email (its account id when it
 * has no email), so nothing names whose login it was.
 *
 * Two lists hold the codes:
 * - the computer's account registry (`providerInstanceStore.ts`), per
 *   computer: there DAEX doesn't list the login or start a chat on it;
 * - the account setting `providerLogins.removedOwn`, account-wide: no
 *   computer copies such a login into the account, and a copy the sync down
 *   wrote on another computer leaves it. The computer where it was removed
 *   adds the code here at its next sign-in pass.
 */
import { createHash } from "node:crypto";

import { isRecord } from "../shared/utils";

export const REMOVED_OWN_LOGINS_SETTING = "providerLogins.removedOwn";

/** Bounded: a person removes a handful of other people's logins at most. */
const MAX_CODES_PER_PROVIDER = 50;

/** What a login is told apart by: its email, else its account id. Null when it names nobody. */
export function ownLoginIdentity(account: { email?: string | null; id?: string | null } | null | undefined): string | null {
  return account?.email?.trim() || account?.id?.trim() || null;
}

/** The one-way code of a login: the same login gives the same code, and the code names nobody. */
export function ownLoginCode(provider: string, identity: string): string {
  return createHash("sha256").update(`daex-removed-own-login\u0000${provider}\u0000${identity.trim().toLowerCase()}`).digest("hex").slice(0, 32);
}

type RemovedHereCheck = (provider: "claude" | "codex", account: { email?: string | null; id?: string | null }) => boolean;
let removedHereCheck: RemovedHereCheck | null = null;

/** The account registry answers `isOwnLoginRemovedHere` (set when `providerInstanceStore.ts` loads). */
export function setOwnLoginRemovedCheck(check: RemovedHereCheck): void {
  removedHereCheck = check;
}

/**
 * True when this computer's own login of the provider is one the person
 * removed from DAEX here, for readers outside the registry (the provider's
 * status line). No registry, or one that can't be read: false.
 */
export function isOwnLoginRemovedHere(provider: "claude" | "codex", account: { email?: string | null; id?: string | null }): boolean {
  try {
    return removedHereCheck?.(provider, account) ?? false;
  } catch {
    return false;
  }
}

export function ownLoginCodeOf(provider: string, account: { email?: string | null; id?: string | null } | null | undefined): string | null {
  const identity = ownLoginIdentity(account);
  return identity ? ownLoginCode(provider, identity) : null;
}

const CODE_PATTERN = /^[0-9a-f]{32}$/;

/** The account setting's codes for one provider. */
export function removedOwnLoginCodes(raw: unknown, provider: string): ReadonlySet<string> {
  const list = isRecord(raw) && isRecord(raw.codes) && Array.isArray(raw.codes[provider]) ? raw.codes[provider] as unknown[] : [];
  return new Set(list.filter((code): code is string => typeof code === "string" && CODE_PATTERN.test(code)));
}

/** The account setting with `code` added for `provider`; null when it is there already. */
export function withRemovedOwnLoginCode(raw: unknown, provider: string, code: string): Record<string, unknown> | null {
  if (!CODE_PATTERN.test(code) || removedOwnLoginCodes(raw, provider).has(code)) return null;
  const codes = isRecord(raw) && isRecord(raw.codes) ? { ...raw.codes } : {};
  const kept = [...removedOwnLoginCodes(raw, provider)];
  codes[provider] = [...kept, code].slice(-MAX_CODES_PER_PROVIDER);
  return { v: 1, codes };
}
