import {
  GITHUB_APP_CONFIRM_TTL_MS,
  GITHUB_APP_SIGN_IN_TTL_MS,
  isGithubAppSetupAction,
  type GithubAppSetupAction,
} from "../../../../../account-directory/src/githubApp/contract";
import { GITHUB_CONNECT_RETURN_STATUSES, type GithubConnectReturnStatus } from "../../../shared/githubConnectFunnel";
import { createLinkStash } from "./linkStash";

/**
 * Pure URL & short-TTL localStorage helpers for tracking GitHub App OAuth
 * cloud-launch intent and return parameters (`?githubSignIn=<id>&status=...`).
 *
 * Kept nearly dependency-free (`./linkStash` and the GitHub App contract's
 * pure guards) so `WebClientBoot.tsx` can read
 * and strip OAuth return parameters before sign-in without pulling app state
 * or account-cache registries into the pre-sign-in entry bundle.
 */

const INTENT_KEY = "ade-web:github-cloud-connect-intent";
/** As long as a sign-in can take (GitHub's leg, then the confirm page), and five minutes to spare. */
const INTENT_TTL_MS = GITHUB_APP_SIGN_IN_TTL_MS + GITHUB_APP_CONFIRM_TTL_MS + 5 * 60_000;

const RETURN_KEY = "ade-web:github-oauth-return";
const RETURN_TTL_MS = 10 * 60_000;

export const GITHUB_SIGN_IN_PARAM = "githubSignIn";
export const GITHUB_SIGN_IN_STATUS_PARAM = "status";
/** GitHub's `setup_action` after its Install & Authorize page, relayed by the account server. */
export const GITHUB_SIGN_IN_SETUP_PARAM = "setup";

const SIGN_IN_ID_PATTERN = /^gs_[0-9a-f]{32}$/;
/** `requested`: an organization's owners must approve the install first; nothing connected. */
export type GithubOAuthReturnStatus = GithubConnectReturnStatus;
export type GithubOAuthSetupAction = GithubAppSetupAction;

export type GithubOAuthReturn = {
  signInId: string;
  status: GithubOAuthReturnStatus;
  /** Null after a plain sign-in, or a value this build doesn't know. */
  setupAction?: GithubOAuthSetupAction | null;
};

type CloudConnectIntent = {
  kind: "cloud_launch";
};

function isReturnStatus(value: unknown): value is GithubOAuthReturnStatus {
  return (GITHUB_CONNECT_RETURN_STATUSES as readonly unknown[]).includes(value);
}

const setupActionOf = (value: unknown): GithubOAuthSetupAction | null => (isGithubAppSetupAction(value) ? value : null);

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
    const raw = value as Partial<{ signInId: unknown; status: unknown; setupAction: unknown }> | null | undefined;
    if (typeof raw?.signInId !== "string" || !SIGN_IN_ID_PATTERN.test(raw.signInId)) return null;
    if (!isReturnStatus(raw.status)) return null;
    return { signInId: raw.signInId, status: raw.status, setupAction: setupActionOf(raw.setupAction) };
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

/** Reads `?githubSignIn=gs_…&status=ok|denied|error|expired|requested[&setup=install|update|request]` from a URL query, or null. */
export function githubReturnFromSearch(search: string): GithubOAuthReturn | null {
  const params = new URLSearchParams(search);
  const signInId = singleParam(params, GITHUB_SIGN_IN_PARAM);
  const status = singleParam(params, GITHUB_SIGN_IN_STATUS_PARAM);
  if (!signInId || !SIGN_IN_ID_PATTERN.test(signInId) || !isReturnStatus(status)) return null;
  return { signInId, status, setupAction: setupActionOf(singleParam(params, GITHUB_SIGN_IN_SETUP_PARAM)) };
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
  params.delete(GITHUB_SIGN_IN_SETUP_PARAM);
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
