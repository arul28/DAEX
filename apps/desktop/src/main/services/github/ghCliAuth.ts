import { readGhHostsGithubCom } from "../providerLogins/providerLoginGhCli";

/**
 * Maximum time DAEX waits for `gh auth token --hostname github.com`.
 *
 * Starting with GitHub CLI v2.108.0, `gh auth token` may wait up to 60 s on its
 * cross-process refresh lock and then perform an OAuth token exchange before
 * returning. Interrupting `gh` with SIGKILL mid-refresh can lose the rotating
 * single-use refresh token permanently, so DAEX uses a timeout safely past the
 * lock wait and sends SIGTERM (which `gh` ignores while an exchange is in
 * flight) rather than SIGKILL.
 */
export const GH_AUTH_TOKEN_TIMEOUT_MS = 90_000;

/**
 * How far before `expiresAt` DAEX proactively re-asks `gh auth token` so `gh`
 * refreshes the expiring token and DAEX publishes the replacement to the
 * account vault. `gh` v2.108.0's own refresh leeway is 10 minutes, so 9 minutes
 * triggers `gh`'s refresh on the first call without waiting until expiry.
 */
export const GH_EXPIRY_REFRESH_LEAD_MS = 9 * 60_000;

/** Fallback re-check cadence when `gh` marks a token expiring without a timestamp. */
export const GH_UNKNOWN_EXPIRY_RECHECK_MS = 15 * 60_000;

export type GhAuthTokenMetadata = {
  expiring: boolean;
  expiresAt: string | null;
  expiresAtMs: number | null;
};

const GH_EXPIRY_TIMESTAMP_PATTERN =
  /This token will expire on\s+(\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d+)?(?:Z|[+-]\d{2}:\d{2}))/i;
const GH_EXPIRING_FALLBACK_PATTERN = /This token will expire\b/i;
const GH_REFRESH_EXPIRED_PATTERN = /the token for [^\n]+ has expired/i;

/**
 * Parses `gh auth token`'s stderr notice (added in `gh` v2.108.0) to tell
 * whether the returned token is a short-lived refreshable access token and when
 * it expires.
 */
export function parseGhAuthTokenMetadata(stderr: string | null | undefined): GhAuthTokenMetadata {
  if (!stderr) return { expiring: false, expiresAt: null, expiresAtMs: null };
  const timestampMatch = GH_EXPIRY_TIMESTAMP_PATTERN.exec(stderr);
  if (timestampMatch?.[1]) {
    const parsedMs = Date.parse(timestampMatch[1]);
    if (Number.isFinite(parsedMs)) {
      return {
        expiring: true,
        expiresAt: new Date(parsedMs).toISOString(),
        expiresAtMs: parsedMs,
      };
    }
    return { expiring: true, expiresAt: null, expiresAtMs: null };
  }
  if (GH_EXPIRING_FALLBACK_PATTERN.test(stderr)) {
    return { expiring: true, expiresAt: null, expiresAtMs: null };
  }
  return { expiring: false, expiresAt: null, expiresAtMs: null };
}

/** True when `gh auth token` explicitly reported that the stored login expired. */
export function isGhRefreshExpiredError(stderr: string | null | undefined): boolean {
  return Boolean(stderr && GH_REFRESH_EXPIRED_PATTERN.test(stderr));
}

/**
 * Extracts the non-expiring `oauth_token` for `github.com` from `gh`'s
 * `hosts.yml` (host-level or nested under `users:<login>`).
 *
 * Returns `null` whenever the `github.com` section contains a
 * `refreshable_oauth_token` record so DAEX never reads a raw file token in
 * place of letting `gh` refresh an expiring credential.
 */
export function parseGhHostsFileToken(raw: string): string | null {
  let inGithubHost = false;
  let fallbackToken: string | null = null;
  for (const line of raw.split(/\r?\n/)) {
    if (/^\S/.test(line)) {
      inGithubHost = /^["']?github\.com["']?\s*:/.test(line.trim());
      continue;
    }
    if (!inGithubHost) continue;
    if (/^\s+refreshable_oauth_token\s*:/.test(line)) {
      return null;
    }
    if (!fallbackToken) {
      const match = line.match(/^\s+oauth_token\s*:\s*(\S+)\s*$/);
      if (match) {
        const token = match[1].replace(/^["']|["']$/g, "").trim();
        if (token) fallbackToken = token;
      }
    }
  }
  // Prefer the active host-level token when present, else the first nested oauth_token.
  const active = readGhHostsGithubCom(raw);
  return active.token ?? fallbackToken;
}

/** True when `hosts.yml` stores an insecure-storage refreshable token for `github.com`. */
export function ghHostsHasRefreshableToken(raw: string): boolean {
  let inGithubHost = false;
  for (const line of raw.split(/\r?\n/)) {
    if (/^\S/.test(line)) {
      inGithubHost = /^["']?github\.com["']?\s*:/.test(line.trim());
      continue;
    }
    if (inGithubHost && /^\s+refreshable_oauth_token\s*:/.test(line)) {
      return true;
    }
  }
  return false;
}
