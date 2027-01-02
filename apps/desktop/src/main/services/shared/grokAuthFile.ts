import { isRecord } from "./utils";

/**
 * The logins in a Grok `auth.json` that Grok Build 2.x accepts. It files its
 * own under `cursor::session` (an account) and `cursor::api_key` /
 * `cursor::xai_api_key` (a saved key). A 1.x login (`https://auth.x.ai::…`)
 * can stay in the same file with a live refresh token, and 2.x answers "Not
 * logged in" with it, so it is not a sign-in. Its SuperGrok route also runs on
 * a linked `cursor::session`. Checked with 2.0.31, 2027-01-02.
 */
export function grokBuildLogins(auth: unknown): Array<{ scope: string; entry: Record<string, unknown> }> {
  if (!isRecord(auth)) return [];
  return Object.entries(auth).flatMap(([scope, entry]) =>
    scope.startsWith("cursor::") && isRecord(entry) ? [{ scope, entry }] : []);
}

/** Holds only logins Grok Build refuses (1.x). The person's own terminal Grok 1.x may still use them. */
export function hasOnlyOldGrokLogins(auth: unknown): boolean {
  return isRecord(auth) && Object.values(auth).some(isRecord) && grokBuildLogins(auth).length === 0;
}

/** The file's text with only Grok Build's logins, when it also holds others (1.x); null when there is nothing to leave out. */
export function grokBuildAuthOnly(auth: unknown): string | null {
  const logins = grokBuildLogins(auth);
  if (!isRecord(auth) || !logins.length || Object.keys(auth).length === logins.length) return null;
  return `${JSON.stringify(Object.fromEntries(logins.map(({ scope, entry }) => [scope, entry])), null, 2)}\n`;
}

/** 2.x writes the account's `user_id` as text or as a number. */
export function grokBuildUserId(session: Record<string, unknown> | null): string | null {
  const id = session?.user_id;
  return typeof id === "number" ? String(id) : typeof id === "string" && id.trim() ? id.trim() : null;
}

/** The account login (not a key), the only one with a plan. */
export function grokBuildSession(auth: unknown): Record<string, unknown> | null {
  return grokBuildLogins(auth).find((login) => login.scope === "cursor::session")?.entry ?? null;
}
