import { createHash } from "node:crypto";

/**
 * What a non-brain process sends with `account.call getToken` when the relay
 * refused the token it holds: "replace THIS one". Only a fingerprint of the
 * refused token travels.
 */
export type AccountBrokeredTokenRequest = {
  forceRefresh?: boolean;
  rejectedTokenSha256?: string;
};

type TokenSource = {
  getAccessToken(options?: { forceRefresh?: boolean }): Promise<string>;
};

/** The fingerprint a broker sends for a refused token (never the token itself). */
export function accountTokenFingerprint(token: string): string {
  return createHash("sha256").update(token.trim(), "utf8").digest("hex");
}

/**
 * The brain refreshes for a caller at most this often. The relay refusing
 * every token (an outage of its verifier, a clock far off) must not turn into
 * a refresh-token rotation per request from every process on the machine.
 */
const BROKERED_FORCE_REFRESH_MIN_INTERVAL_MS = 30_000;
const brokeredForceRefreshes = new WeakMap<TokenSource, { at: number; refreshed: Promise<string> }>();

/**
 * The brain's answer to `getToken`. A plain ask returns the current token. A
 * forced ask refreshes only when the refused token is still the current one
 * (compare-and-refresh), so a caller holding a token already replaced gets the
 * new one, and callers refused together share one refresh.
 *
 * Why it exists: after an account removal the relay refuses every token issued
 * before it (`account_token_stale`). The desktop and the CLI may not refresh
 * themselves (the refresh token is single-use; only the brain exchanges it),
 * and a broker that dropped `forceRefresh` handed back the same refused token
 * until it expired on its own, so every retry failed the same way.
 */
export async function getBrokeredAccountToken(
  service: TokenSource,
  request?: AccountBrokeredTokenRequest,
  now: () => number = Date.now,
): Promise<string> {
  const current = await service.getAccessToken();
  const rejected = request?.forceRefresh === true ? request.rejectedTokenSha256?.trim() : "";
  if (!rejected || accountTokenFingerprint(current) !== rejected) return current;
  const last = brokeredForceRefreshes.get(service);
  if (last && now() - last.at < BROKERED_FORCE_REFRESH_MIN_INTERVAL_MS) {
    // A refresh ran or is running: wait for it, then answer with the token
    // current NOW. Never its cached result, which may be an earlier session's
    // (a sign-out or account switch since) or one already replaced.
    await last.refreshed.catch(() => undefined);
    return await service.getAccessToken();
  }
  const refreshed = service.getAccessToken({ forceRefresh: true });
  brokeredForceRefreshes.set(service, { at: now(), refreshed });
  return await refreshed;
}
