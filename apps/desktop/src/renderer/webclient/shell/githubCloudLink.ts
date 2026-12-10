import { createLinkStash } from "./linkStash";

/**
 * Pure URL & short-TTL localStorage helpers for tracking GitHub App OAuth
 * cloud-launch intent and return parameters (`?githubSignIn=<id>&status=...`).
 *
 * Kept dependency-free (only `./linkStash`) so `WebClientBoot.tsx` can read
 * and strip OAuth return parameters before sign-in without pulling app state
 * or account-cache registries into the pre-sign-in entry bundle.
 */

const INTENT_KEY = "ade-web:github-cloud-connect-intent";
const INTENT_TTL_MS = 20 * 60_000;

const RETURN_KEY = "ade-web:github-oauth-return";
const RETURN_TTL_MS = 10 * 60_000;

export const GITHUB_SIGN_IN_PARAM = "githubSignIn";
export const GITHUB_SIGN_IN_STATUS_PARAM = "status";

const SIGN_IN_ID_PATTERN = /^gs_[0-9a-f]{32}$/;
const RETURN_STATUSES = ["ok", "denied", "error", "expired"] as const;

export type GithubOAuthReturnStatus = (typeof RETURN_STATUSES)[number];

export type GithubOAuthReturn = {
  signInId: string;
  status: GithubOAuthReturnStatus;
};

type CloudConnectIntent = {
  kind: "cloud_launch";
};

function isReturnStatus(value: unknown): value is GithubOAuthReturnStatus {
  return (RETURN_STATUSES as readonly unknown[]).includes(value);
}

function singleParam(params: URLSearchParams, name: string): string | null {
  const values = params.getAll(name);
  return values.length === 1 ? values[0]! : null;
}

const intentStash = createLinkStash<CloudConnectIntent>({
  key: INTENT_KEY,
  ttlMs: INTENT_TTL_MS,
  parse: (value) => (value && typeof value === "object" && (value as { kind?: unknown }).kind === "cloud_launch"
    ? { kind: "cloud_launch" }
    : null),
});

const returnStash = createLinkStash<GithubOAuthReturn>({
  key: RETURN_KEY,
  ttlMs: RETURN_TTL_MS,
  parse: (value) => {
    const raw = value as Partial<{ signInId: unknown; status: unknown }> | null | undefined;
    if (typeof raw?.signInId !== "string" || !SIGN_IN_ID_PATTERN.test(raw.signInId)) return null;
    if (!isReturnStatus(raw.status)) return null;
    return { signInId: raw.signInId, status: raw.status };
  },
});

export function markGithubCloudConnectIntent(nowMs = Date.now()): void {
  intentStash.write({ kind: "cloud_launch" }, nowMs);
}

export function hasGithubCloudConnectIntent(nowMs = Date.now()): boolean {
  return intentStash.read(nowMs) != null;
}

export function clearGithubCloudConnectIntent(): void {
  intentStash.remove();
}

/** Reads `?githubSignIn=gs_…&status=ok|denied|error|expired` from a URL query, or null. */
export function githubReturnFromSearch(search: string): GithubOAuthReturn | null {
  const params = new URLSearchParams(search);
  const signInId = singleParam(params, GITHUB_SIGN_IN_PARAM);
  const status = singleParam(params, GITHUB_SIGN_IN_STATUS_PARAM);
  if (!signInId || !SIGN_IN_ID_PATTERN.test(signInId) || !isReturnStatus(status)) return null;
  return { signInId, status };
}

/** Removes GitHub OAuth return query params from the address bar while preserving other params and hash. */
export function stripGithubReturnParams(
  location: Pick<Location, "pathname" | "search" | "hash"> = window.location,
  history: Pick<History, "replaceState"> = window.history,
): void {
  const params = new URLSearchParams(location.search);
  if (!params.has(GITHUB_SIGN_IN_PARAM)) return;
  params.delete(GITHUB_SIGN_IN_PARAM);
  params.delete(GITHUB_SIGN_IN_STATUS_PARAM);
  const search = params.toString();
  history.replaceState(null, "", `${location.pathname}${search ? `?${search}` : ""}${location.hash}`);
}

export function stashGithubReturn(value: GithubOAuthReturn, nowMs = Date.now()): void {
  returnStash.write(value, nowMs);
}

export function peekGithubReturn(nowMs = Date.now()): GithubOAuthReturn | null {
  return returnStash.read(nowMs);
}

export function takeGithubReturn(nowMs = Date.now()): GithubOAuthReturn | null {
  const value = returnStash.read(nowMs);
  returnStash.remove();
  return value;
}

export function clearGithubReturnStash(): void {
  returnStash.remove();
}
