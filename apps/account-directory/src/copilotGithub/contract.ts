/**
 * Multi-account GitHub Copilot OAuth contract (`apps/account-directory/src/copilotGithub/`).
 *
 * Pure types, paths, and limits only: nothing here imports Worker APIs so
 * desktop, web, CLI, and iOS share the exact wire contract.
 */

import type { WhereScope } from "../../../desktop/src/shared/whereScope";
import type { GithubAppClientKind, GithubAppNeedsReauthReason } from "../githubApp/contract";

export const COPILOT_GITHUB_PATHS = {
  root: "/github/copilot",
  accounts: "/github/copilot/accounts",
  reuseGithub: "/github/copilot/accounts/reuse-github",
  signIn: "/github/copilot/sign-in",
  callback: "/github/copilot/callback",
  token: "/github/copilot/token",
  defaultCloud: "/github/copilot/default-cloud",
} as const;

export const copilotGithubSignInPath = (id: string): string =>
  `${COPILOT_GITHUB_PATHS.signIn}/${encodeURIComponent(id)}`;

export const copilotGithubAccountPath = (githubUserId: number): string =>
  `${COPILOT_GITHUB_PATHS.accounts}/${encodeURIComponent(String(githubUserId))}`;

export const copilotGithubAccountWherePath = (githubUserId: number): string =>
  `${copilotGithubAccountPath(githubUserId)}/where`;

export const COPILOT_GITHUB_SIGN_IN_ID_PATTERN = /^gc_[0-9a-f]{32}$/;

/**
 * Microsoft Copilot SDK `github.tokenProvider` requires > 3600 s remaining
 * after runtime validation and requests refresh at <= 3600 s. Using a 75-minute
 * margin guarantees every served token comfortably exceeds the 1-hour floor.
 */
export const COPILOT_GITHUB_TOKEN_MARGIN_MS = 75 * 60_000;
export const COPILOT_GITHUB_CLIENT_SAFETY_SEC = 30;
export const COPILOT_GITHUB_SIGN_IN_TTL_MS = 60 * 60_000;
export const COPILOT_GITHUB_CONFIRM_TTL_MS = 10 * 60_000;
export const COPILOT_GITHUB_SIGN_IN_LIMIT_PER_10_MIN = 10;
export const COPILOT_GITHUB_TOKEN_LIMIT_PER_HOUR = 180;

export type CopilotGithubAccountSource = "copilot_app" | "github_app";

export type CopilotGithubAccountSummary = {
  githubUserId: number;
  login: string;
  source: CopilotGithubAccountSource;
  state: "active" | "needs_reauth";
  reason: GithubAppNeedsReauthReason | null;
  where: WhereScope;
  availableHere: boolean;
  availableOnCloud: boolean;
  createdAt: string;
  updatedAt: string;
};

export type CopilotReusableGithubApp = {
  githubUserId: number;
  login: string;
};

export type CopilotGithubAccountsResponse = {
  accounts: CopilotGithubAccountSummary[];
  /** Preferred OAuth account for new Cloud chats. Null selects the first available account. */
  defaultCloudGithubUserId: number | null;
  /** Set when `DAEX for GitHub` is connected, active, and opted out of Copilot reuse (for the 1-click button). */
  reusableGithubApp: CopilotReusableGithubApp | null;
  /** True when the dedicated `DAEX for Copilot` app is configured on this server. */
  copilotAppConfigured: boolean;
};

export type CopilotGithubSignInStartRequest = {
  client: GithubAppClientKind;
  returnTo?: string;
};

export type CopilotGithubSignInStartResponse = {
  signInId: string;
  authorizeUrl: string;
  expiresAt: string;
};

export type CopilotGithubSignInReadResponse = {
  signInId: string;
  status: "pending" | "exchanging" | "confirming" | "done" | "failed" | "expired";
  resultCode: string | null;
  githubLogin: string | null;
  githubUserId: number | null;
};

export type CopilotGithubWhereRequest = {
  where: WhereScope;
};

export type CopilotGithubTokenRequest = {
  /** Only a chat pinned to an explicit GitHub user can renew outside the current scope. */
  purpose?: "new_chat" | "existing_chat";
  githubUserId?: number;
  machineKey?: string;
  isCloud?: boolean;
  rejectedSha256?: string;
};

export type CopilotGithubTokenResponse = {
  accessToken: string;
  expiresAt: string;
  useForSec: number;
  githubLogin: string;
  githubUserId: number;
  source: CopilotGithubAccountSource;
  generation: number;
  verified?: boolean;
  degraded?: boolean;
};

export type CopilotGithubTokenErrorCode =
  | "not_connected"
  | "needs_reauth"
  | "scope_excluded"
  | "renewing"
  | "github_unavailable"
  | "copilot_github_not_configured"
  | "rate_limited";
