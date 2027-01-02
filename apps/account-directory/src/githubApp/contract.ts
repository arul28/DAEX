/**
 * The ADE GitHub App sign-in that belongs to the account (migration 0031).
 * Paths, request and response shapes, and limits only: nothing here imports
 * the Worker, so the desktop, the brain, the web client and the phone can
 * `import type` it or mirror it.
 *
 * The account directory holds one GitHub App user token chain per ADE
 * account. It keeps the refresh token sealed and renews the access token
 * itself. A client gets the access token only, with a relative deadline
 * (`useForSec`): it stops using the token at `receivedAt + useForSec - 30 s`
 * and asks again. The server refreshes only after that shared deadline, so a
 * refresh never kills a token that a client still uses.
 *
 * Every route takes the account token as a bearer, except the two browser
 * pages (`callback`, `installed`). Errors are `{ error: { code, message } }`,
 * and `message` is one plain sentence. Without the Worker secrets
 * `GITHUB_APP_CLIENT_SECRET` and `GITHUB_APP_TOKEN_KEY` every bearer route
 * answers 503 `github_app_not_configured`.
 *
 *   POST   /github/app/sign-in          GithubAppSignInStartResponse   (body: GithubAppSignInStartRequest)
 *   GET    /github/app/sign-in/:id      GithubAppSignInReadResponse
 *   GET    /github/app/callback         browser page or redirect (GitHub sends the browser here)
 *   POST   /github/app/token            GithubAppTokenResponse         (body: GithubAppTokenRequest)
 *   GET    /github/app/status           GithubAppStatusResponse
 *   DELETE /github/app/grant            GithubAppDisconnectResponse
 *   POST   /github/app/adopt            GithubAppAdoptResponse         (body: GithubAppAdoptRequest)
 *   POST   /github/app/retire           204                            (body: GithubAppRetireRequest)
 *   GET    /github/app/installed        browser page (the App's Setup URL)
 *
 * Browsers may call `sign-in`, `sign-in/:id`, `token`, `status` and `grant`
 * from the hosted web client's exact origin (`WEB_CLIENT_ORIGIN`). `adopt`
 * and `retire` are for machines only. Native callers send no Origin. Any
 * other Origin is refused before the token is read.
 */

export const GITHUB_APP_PATHS = {
  root: "/github/app",
  signIn: "/github/app/sign-in",
  authStart: "/github/app/auth/start",
  authRedeem: "/github/app/auth/redeem",
  callback: "/github/app/callback",
  token: "/github/app/token",
  status: "/github/app/status",
  grant: "/github/app/grant",
  adopt: "/github/app/adopt",
  retire: "/github/app/retire",
  installed: "/github/app/installed",
} as const;

/** `/github/app/sign-in/:id`. */
export const githubAppSignInPath = (id: string): string => `${GITHUB_APP_PATHS.signIn}/${encodeURIComponent(id)}`;

/** A sign-in id, made by the server: `gs_` and 32 hex characters. */
export const GITHUB_APP_SIGN_IN_ID_PATTERN = /^gs_[0-9a-f]{32}$/;

/**
 * DAEX Upstream's own GitHub sign-in: another client id and other rows, with
 * the same pages. Its other routes are DAEX Cloud's (`/cloud/upstream/github`).
 * This exact path is registered at GitHub.
 */
export const UPSTREAM_GITHUB_CALLBACK_PATH = "/github/upstream/callback";
export const UPSTREAM_GITHUB_SIGN_IN_ID_PATTERN = /^gu_[0-9a-f]{32}$/;

export type GithubAppClientKind = "desktop" | "web" | "ios" | "cli";

/**
 * How long a sign-in link works, GitHub's own steps included: two-factor, a
 * new account, or picking an organization's repositories can take a half hour.
 * The link still works once.
 */
export const GITHUB_APP_SIGN_IN_TTL_MS = 60 * 60_000;
/** How long the confirm page works after GitHub sent the person back (a live token waits sealed meanwhile). */
export const GITHUB_APP_CONFIRM_TTL_MS = 10 * 60_000;
/** The server never hands out a token with less than this left. */
export const GITHUB_APP_TOKEN_MARGIN_MS = 20 * 60_000;
/** A client stops this long before `useForSec` runs out. */
export const GITHUB_APP_CLIENT_SAFETY_SEC = 30;
/** Sign-ins one account may start in ten minutes. */
export const GITHUB_APP_SIGN_IN_LIMIT_PER_10_MIN = 10;
/** Unauthenticated 1-step GitHub auth starts per IP in ten minutes. */
export const GITHUB_APP_AUTH_START_LIMIT_PER_10_MIN = 20;
/** Lifetime of a one-time Clerk sign-in ticket minted after 1-step GitHub auth. */
export const GITHUB_APP_AUTH_TICKET_TTL_SEC = 300;
/** Token requests one account may make in an hour. */
export const GITHUB_APP_TOKEN_LIMIT_PER_HOUR = 120;
/** Adopt and retire requests one account may make in an hour (each). */
export const GITHUB_APP_ADOPT_LIMIT_PER_HOUR = 20;
export const GITHUB_APP_RETIRE_LIMIT_PER_HOUR = 20;
/** Largest request body the routes read. */
export const GITHUB_APP_MAX_BODY_BYTES = 16 * 1024;
/** Where a person revokes the whole App authorization (all tokens, every machine). */
export const GITHUB_APP_REVOKE_URL = "https://github.com/settings/apps/authorizations";

/**
 * Which GitHub page a sign-in opens.
 *
 * - `install_and_auth`: GitHub's one screen that installs the App on the
 *   repositories the person picks and authorizes it
 *   (`/apps/<slug>/installations/new`, the App's "Request user
 *   authorization (OAuth) during installation" setting). A user token sees
 *   only repositories the App is installed on, so a first connect must
 *   install it. GitHub takes no PKCE here.
 * - `oauth_reauth`: the sign-in alone (`/login/oauth/authorize`, PKCE), for an
 *   account whose grant already reaches an installation.
 */
export const GITHUB_APP_CONNECT_MODES = ["install_and_auth", "oauth_reauth"] as const;
export type GithubAppConnectMode = (typeof GITHUB_APP_CONNECT_MODES)[number];
export const isGithubAppConnectMode = (value: unknown): value is GithubAppConnectMode =>
  (GITHUB_APP_CONNECT_MODES as readonly unknown[]).includes(value);

/** GitHub's `setup_action` on the way back from its install page. `request`: an organization's owners must approve the install. */
export const GITHUB_APP_SETUP_ACTIONS = ["install", "update", "request"] as const;
export type GithubAppSetupAction = (typeof GITHUB_APP_SETUP_ACTIONS)[number];
export const isGithubAppSetupAction = (value: unknown): value is GithubAppSetupAction =>
  (GITHUB_APP_SETUP_ACTIONS as readonly unknown[]).includes(value);

export type GithubAppSignInStartRequest = {
  client: GithubAppClientKind;
  /** Web only: must start with `WEB_CLIENT_ORIGIN + "/"`. Ignored for other clients. */
  returnTo?: string;
  /**
   * True when switching GitHub accounts (e.g. from a `github_used` or `github_too_new` hold):
   * forces `oauth_reauth` with `prompt=select_account` so GitHub lets the person pick a different account.
   */
  pickAccount?: boolean;
  /**
   * `install`: GitHub's Install & Authorize page. `authorize`: the sign-in
   * only. `auto`: the server installs unless the account's grant already
   * reaches an installation of the App. Left out: `authorize`, what a client
   * from before the install flow always got. Install needs the Worker to name
   * the App's first callback URL (`GITHUB_APP_INSTALL_CALLBACK_ORIGIN`), where
   * the install-mode sign-in expects GitHub back; unset, every mode signs in only.
   */
  mode?: "auto" | "install" | "authorize";
  /** iOS only: callback URL scheme (`ade` or `ade-beta` for Beta builds). Ignored for other clients. */
  clientScheme?: "ade" | "ade-beta";
};

export type GithubAppSignInStartResponse = {
  signInId: string;
  /** Open this in the system browser (desktop, CLI), the same tab (web), or ASWebAuthenticationSession (phone). */
  authorizeUrl: string;
  /** Epoch ms. */
  expiresAt: number;
  /** Which page `authorizeUrl` is. Left out by a server from before the install flow (it always authorized). */
  connectMode?: GithubAppConnectMode;
};

/**
 * `pending`: the person has not finished at GitHub yet. `done`: the grant is
 * saved. `failed`: they cancelled (`resultCode: "denied"`) or GitHub refused
 * (`"error"`). `expired`: the link ran out.
 */
export type GithubAppSignInStatus = "pending" | "done" | "failed" | "expired";

export type GithubAppSignInReadResponse = {
  status: GithubAppSignInStatus;
  /** `requested`: an organization's owners must approve the install first; nothing was connected (`status: "failed"`). */
  resultCode: "ok" | "denied" | "error" | "requested" | null;
  githubLogin: string | null;
  /** GitHub's `setup_action` when the person came back from the install page; null after a plain sign-in. */
  setupAction?: GithubAppSetupAction | null;
  connectMode?: GithubAppConnectMode;
};

/** Optional attribution metadata carried into Clerk `unsafe_metadata` when 1-step GitHub auth creates a new account. */
export type GithubAppSignupMeta = {
  surface?: string | null;
  source?: string | null;
  entry?: string | null;
  campaign?: string | null;
  utmSource?: string | null;
  utmMedium?: string | null;
  utmCampaign?: string | null;
  promoCode?: string | null;
  anonId?: string | null;
  /** The kept Gravity ad click (`?daex_gr=` form), sent only under the web app's consent, GPC and region checks. */
  gravity?: string | null;
  /** The web app may report this sign-up to Gravity without a click (`daex_gm: "1"`), under the same checks. */
  gravityMeasure?: boolean | null;
};

export type GithubAppAccountAuthStartRequest = {
  /** Only clients with a verified callback destination may run 1-step account auth. */
  client: "web" | "ios";
  /** `install` (default): one-screen Install & Authorize; `authorize`: sign-in only (returning user or direct fallback). */
  mode?: "install" | "authorize";
  /** Web only (required for `web`): must start with a trusted web client origin + "/". */
  returnTo?: string;
  /** iOS only: callback URL scheme (`ade` or `ade-beta`). */
  clientScheme?: "ade" | "ade-beta";
  /** Optional sign-up attribution stored in Clerk `unsafe_metadata` if a new account is created. */
  signupOrigin?: GithubAppSignupMeta | null;
};

export type GithubAppAccountAuthStartResponse = {
  signInId: string;
  authorizeUrl: string;
  /** Held only by the originating client and sent back alongside `callbackCode` to `POST /github/app/auth/redeem`. */
  redeemSecret: string;
  expiresAt: number;
  connectMode: GithubAppConnectMode;
};

export type GithubAppAccountAuthRedeemRequest = {
  signInId: string;
  redeemSecret: string;
  /** Single-use code delivered only to the trusted callback redirect (`?code=...`). */
  callbackCode: string;
};

export type GithubAppAccountAuthRedeemResponse = {
  status: GithubAppSignInStatus;
  resultCode: "ok" | "denied" | "error" | "requested" | "no_verified_email" | "two_factor_required" | "account_locked" | null;
  /** Single-use Clerk `sign_in_token` (present only once when `status === "done"`). */
  ticket?: string;
  githubLogin?: string | null;
  isNewAccount?: boolean;
  setupAction?: GithubAppSetupAction | null;
  connectMode?: GithubAppConnectMode;
};

/**
 * Where the callback sends a phone (`ade://github/connected`) or the web
 * client (its `returnTo`): `signIn`, `status` and, after GitHub's install
 * page, `setup`. Clients ignore a `setup` or `status` they don't know.
 */
export const GITHUB_APP_CLIENT_RETURN_STATUSES = ["ok", "denied", "error", "expired", "requested"] as const;
export type GithubAppClientReturnStatus = (typeof GITHUB_APP_CLIENT_RETURN_STATUSES)[number];

/**
 * `expired`: the cached token passed its `useForSec`. `rejected`: GitHub
 * answered 401 to it; send its SHA-256 (lowercase hex) so the server can tell
 * a stale copy from a revoked token.
 */
export type GithubAppTokenRequest = {
  reason?: "expired" | "rejected";
  rejectedTokenSha256?: string;
};

export type GithubAppTokenResponse = {
  accessToken: string;
  /** Epoch ms when GitHub stops taking the token. Informational: obey `useForSec`. */
  expiresAt: number;
  /** Seconds from receipt. Stop using the token at `receivedAt + useForSec - 30 s`. */
  useForSec: number;
  githubLogin: string;
  githubUserId: number;
  /** +1 on every refresh or new sign-in. */
  generation: number;
  /** Only after `rejected`: GitHub says the token is valid, so the 401 came from something else (SAML, a repo rule). */
  verified?: boolean;
  /** The server could not renew (GitHub down or rate limited) and serves the old token for a short time. */
  degraded?: boolean;
};

/**
 * Error codes of `POST /github/app/token`:
 * 404 `not_connected`; 409 `needs_reauth` with `reason`;
 * 503 `renewing` or `github_unavailable` with `retry-after` (seconds);
 * 429 `rate_limited` with `retry-after`.
 */
export type GithubAppNeedsReauthReason = "bad_refresh_token" | "refresh_expired" | "unpersisted_refresh" | "revoked";

export type GithubAppStatusResponse = {
  connected: boolean;
  state: "active" | "needs_reauth" | null;
  stateReason: GithubAppNeedsReauthReason | null;
  githubLogin: string | null;
  githubUserId: number | null;
  /** Epoch ms of the sign-in or adoption that made this grant. */
  connectedAt: number | null;
  /** Epoch ms; the grant ends then unless something asks for a token first. */
  refreshExpiresAt: number | null;
  origin: "web_flow" | "adopted_device_flow" | null;
};

export type GithubAppDisconnectResponse = {
  ok: true;
  /** Whether GitHub confirmed the token delete. False when GitHub was not reachable. */
  deletedAtGitHub: boolean;
  revokeAtGitHubUrl: string;
};

/** A device-flow record from a machine's credential store (`github.appUserToken.v1`). Times are ISO strings or epoch ms. */
export type GithubAppAdoptRequest = {
  accessToken: string;
  refreshToken: string;
  expiresAt: string | number;
  refreshTokenExpiresAt: string | number;
};

/**
 * 201 `{ adopted: true, githubLogin, generation }`.
 * 409 `already_connected` with `githubLogin` (the account's login; compare it
 * with the local record's). 400 `not_this_app` when GitHub does not know the
 * token as one of this App's.
 */
export type GithubAppAdoptResponse = {
  adopted: true;
  githubLogin: string;
  generation: number;
};

export type GithubAppRetireRequest = {
  accessToken: string;
};
