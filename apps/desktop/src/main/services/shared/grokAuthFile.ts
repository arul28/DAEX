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

/** The account login (not a key), the only one with a plan. */
export function grokBuildSession(auth: unknown): Record<string, unknown> | null {
  return grokBuildLogins(auth).find((login) => login.scope === "cursor::session")?.entry ?? null;
}
