import { codedError, encodeCodedErrorMessage, parseCodedErrorMessage, withRefusalCode } from "../../../shared/codedError";
import { ACCOUNT_DELETE_TIMEOUT_MS, accountDeleteResponseError, accountDeleteTransportError } from "../../../shared/accountDelete";
import { fetchDevTestSessionToken } from "./devTestSession";
import { createProjectChangeWatch } from "./projectChangeWatch";
import {
  CLOUD_ACCESS_PATH,
  CLOUD_ACCOUNT_PATH,
  CLOUD_BILLING_PATHS as CLOUD_BILLING_PATH_MAP,
  CLOUD_BOOTSTRAP_PATH,
} from "../../../../../account-directory/src/cloud/billingPaths";
import { LATEST_RELEASES_PATH, type LatestReleasesResponse } from "../../../../../account-directory/src/latestReleasesContract";
import { ACCOUNT_DELETE_PATH } from "../../../../../account-directory/src/clientMinimumContract";
import { parseLatestReleasesPayload } from "../../../shared/latestByTrack";
import { captureError, markReportedToSentry } from "../../../shared/sentry/capture";
import { reportPersistenceFailure } from "../../lib/reportPersistenceFailure";
import { forwardSignalToSentry } from "../../../shared/sentry/logBridge";
// Loaded on the first read, so the signed-out page does not pay for it.
import type { AccountProjectChangeResult, AccountProjectListResult, AccountProjectMetadata } from "../../../shared/accountProject";
import type { CloudApiClientOptions } from "../../../shared/cloudApiClient";
import { cloudClientHeaders } from "../../../shared/cloudClientHeaders";
import { ConditionalEtagCache, jwtSubjectScope, type ConditionalEtagLookup } from "../../../shared/conditionalEtagCache";
import { BootstrapCloudSeedStore, parseBootstrapPayload, type WebBootstrapCloudSeedData } from "./bootstrapSeed";
import { canUseClerkFrontendApiFromOrigin } from "./clerkFrontendApi";
import {
  ACCOUNT_MACHINE_CLOUD_COMPUTER_CODE,
  ACCOUNT_MACHINE_CLOUD_COMPUTER_ERROR,
  DEFAULT_ADE_CLERK_ISSUER,
  DEFAULT_ADE_CLERK_OAUTH_CLIENT_ID,
  DEVELOPMENT_ADE_ACCOUNT_DIRECTORY_URL,
  DEVELOPMENT_ADE_CLERK_ISSUER,
  DEVELOPMENT_ADE_CLERK_OAUTH_CLIENT_ID,
  clearAccountDirectoryEtagCache,
  createAccountDirectoryCorrelationId,
  fetchAccountMachines,
  parseAccountMachine,
  parseAccountMachinesResultPayload,
  parseTrustedAccountDirectoryBaseUrl,
  readBoundedAccountDirectoryJson,
  resolveTrustedAccountDirectoryBaseUrl,
  trustedAccountRelayBaseUrls,
} from "../../../shared/accountDirectory";
import type {
  AdeAccountForgottenMachine,
  AdeAccountMachine,
  AdeAccountMachineForgetResult,
  AdeAccountMachineRemovalResult,
  AdeAccountMachinesResult,
  AdeAccountMachineUnforgetResult,
  AdeAccountRemovedMachine,
} from "../../../shared/types/account";
import {
  BrowserAccountSessionStore,
  usablePersistedAccessToken,
  type BrowserAccountSessionPersistence,
  type PersistedBrowserAccountSession,
} from "./sessionStore";
import { BRAND } from "../../../shared/brand";

// The pending-authorization stash lives in localStorage, not sessionStorage.
// Embedded browsers (ADE's own built-in browser included) do not guarantee that
// the OAuth round trip ends in the same session-storage namespace it started
// in, which silently strips the PKCE verifier and makes every callback fail.
//
// One stash per `state`, not one globally: two tabs signing in at once each
// need their own PKCE verifier, and a single slot let the second tab's stash
// overwrite the first tab's, failing that tab's callback with a bogus
// verification error.
const OAUTH_PENDING_KEY = "ade-web:account-oauth-pending";
const OAUTH_PENDING_TTL_MS = 10 * 60_000;
// Set by "Sign out", cleared by the next completed sign-in. Signing out drops
// ADE's tokens but not the browser's Clerk session, so without `prompt=login`
// the next sign-in finishes on its own as the account that just signed out.
const SIGNED_OUT_BY_USER_KEY = "ade-web:account-signed-out-by-user";
// A marker the landing site (ade-app.dev, apps/web) reads to send a signed-in
// visitor from "/" straight to ADE Web. It carries no token and grants
// nothing; the app still checks its own session. Its name and rules are a
// contract with apps/web/index.html: change both together.
const SIGNED_IN_MARKER_COOKIE = "ade_signed_in";
const SIGNED_IN_MARKER_DOMAIN = "ade-app.dev";
const SIGNED_IN_MARKER_MAX_AGE_SEC = 30 * 24 * 60 * 60;
const REFRESH_SKEW_MS = 2 * 60_000;
const USERINFO_REQUEST_TIMEOUT_MS = 3_000;
const DIRECTORY_MUTATION_TIMEOUT_MS = 8_000;
/** The desktop waits as long for ADE Cloud (`cloudServerProvider.ts`). */
const CLOUD_REQUEST_TIMEOUT_MS = 20_000;
const CLOUD_BILLING_PATHS: ReadonlySet<string> = new Set(Object.values(CLOUD_BILLING_PATH_MAP));
const REMOVAL_TIMEOUT_MESSAGE =
  "Removal timed out. Refresh Your computers — if it's still listed, try again.";
const ACTIVITY_PURGE_FAILED_MESSAGE =
  "Removed from your account, but its Activity could not be cleared. Try removing it again to finish.";

/** The cloud-computer sentence for a 409 `cloud_computer`, or `fallback`. */
async function cloudComputerRefusalOr(response: Response, fallback: string): Promise<string> {
  try {
    const payload = await readBoundedAccountDirectoryJson(response);
    return payload && typeof payload === "object"
      && (payload as Record<string, unknown>).code === ACCOUNT_MACHINE_CLOUD_COMPUTER_CODE
      ? ACCOUNT_MACHINE_CLOUD_COMPUTER_ERROR
      : fallback;
  } catch {
    return fallback;
  }
}

function isAbortError(cause: unknown): boolean {
  return cause instanceof Error && (cause.name === "AbortError" || cause.name === "TimeoutError");
}

function isConfirmedActivityPurgeFailure(value: unknown): boolean {
  return isRecord(value)
    && value.code === "activity_purge_failed"
    && value.machineRemoved === true;
}

/**
 * `key`/`length` are optional: they are only needed to sweep abandoned stashes,
 * and a caller supplying a minimal storage stub simply keeps them until their
 * TTL makes them unreadable.
 */
type PendingOAuthStorage =
  Pick<Storage, "getItem" | "setItem" | "removeItem">
  & Partial<Pick<Storage, "key" | "length">>;

function pendingOAuthKeyFor(state: string): string {
  return `${OAUTH_PENDING_KEY}:${state}`;
}

type BrowserAccountConfig = {
  issuer: string;
  clientId: string;
  directoryBaseUrl: string;
  relayBaseUrls: string[];
};

type BrowserAccountClientOptions = {
  config?: BrowserAccountConfig | null;
  fetchImpl?: typeof fetch;
  location?: BrowserLocation;
  history?: Pick<History, "replaceState">;
  storage?: PendingOAuthStorage;
  sessionStore?: BrowserAccountSessionPersistence;
  now?: () => number;
  userinfoRequestTimeoutMs?: number;
};

type BrowserAccountSession = {
  accessToken: string;
  refreshToken: string | null;
  expiresAtMs: number;
  userId: string | null;
  email: string | null;
  name: string | null;
  imageUrl: string | null;
};

export type BrowserAccountState =
  | "loading"
  | "signed_out"
  | "signed_in"
  | "auth_expired"
  | "directory_unavailable"
  | "unconfigured";

export type BrowserAccountSnapshot = {
  state: BrowserAccountState;
  userId: string | null;
  email: string | null;
  name: string | null;
  imageUrl: string | null;
  expiresAt: string | null;
  machines: AdeAccountMachine[];
  /**
   * Machines hidden with "Forget" (still signed in), newest first, from the
   * last directory read. Absent before a read or from an older server.
   */
  forgotten?: AdeAccountForgottenMachine[];
  /**
   * Machines removed from the account (`sign_out = 1`), newest first, from the
   * last directory read. Used to prune stale browser environments and catalogs.
   */
  removed?: AdeAccountRemovedMachine[];
  relayBaseUrls: string[];
  message: string | null;
};

export type BrowserAccountSessionLease = Readonly<{
  userId: string;
  generation: number;
}>;

export function browserAccountIsSignedIn(state: BrowserAccountState): boolean {
  return state === "signed_in" || state === "directory_unavailable";
}

type TokenPayload = {
  accessToken: string;
  refreshToken: string | null;
  expiresInSec: number;
};

class TokenExchangeError extends Error {
  constructor(message: string, readonly invalidatesSession: boolean) {
    super(message);
  }
}

type BrowserLocation = Pick<Location, "origin" | "pathname" | "search" | "assign">;

function isRecord(value: unknown): value is Record<string, unknown> {
  return Boolean(value) && typeof value === "object" && !Array.isArray(value);
}

function stringValue(value: unknown): string | null {
  return typeof value === "string" && value.trim() ? value.trim() : null;
}

function bytesToBase64Url(bytes: Uint8Array): string {
  let binary = "";
  for (const byte of bytes) binary += String.fromCharCode(byte);
  return btoa(binary).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
}

function randomBase64Url(bytes: number): string {
  const value = new Uint8Array(bytes);
  crypto.getRandomValues(value);
  return bytesToBase64Url(value);
}

async function pkceChallenge(verifier: string): Promise<string> {
  const digest = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(verifier));
  return bytesToBase64Url(new Uint8Array(digest));
}

type BrowserAccountProfile = Pick<
  BrowserAccountSession,
  "userId" | "email" | "name" | "imageUrl"
>;

function decodeJwtPayload(accessToken: string): Record<string, unknown> | null {
  try {
    const encoded = accessToken.split(".")[1];
    if (!encoded) throw new Error("missing claims");
    const base64 = encoded.replace(/-/g, "+").replace(/_/g, "/");
    const binary = atob(base64.padEnd(Math.ceil(base64.length / 4) * 4, "="));
    const bytes = Uint8Array.from(binary, (character) => character.charCodeAt(0));
    const claims = JSON.parse(new TextDecoder("utf-8").decode(bytes)) as unknown;
    return isRecord(claims) ? claims : null;
  } catch {
    return null;
  }
}

function accessTokenExpiresAtMs(accessToken: string): number | null {
  const exp = decodeJwtPayload(accessToken)?.exp;
  if (typeof exp !== "number" || !Number.isFinite(exp) || exp <= 0) return null;
  const expiresAtMs = Math.trunc(exp * 1000);
  return Number.isFinite(expiresAtMs) ? expiresAtMs : null;
}

function profileFromRecord(record: Record<string, unknown> | null): BrowserAccountProfile {
  if (!record) return { userId: null, email: null, name: null, imageUrl: null };
  const givenName = stringValue(record.given_name ?? record.first_name);
  const familyName = stringValue(record.family_name ?? record.last_name);
  return {
    userId: stringValue(record.sub),
    email: stringValue(record.email ?? record.primary_email ?? record.email_address),
    name: stringValue(record.name) ?? ([givenName, familyName].filter(Boolean).join(" ") || null),
    imageUrl: stringValue(record.picture ?? record.image_url ?? record.avatar_url),
  };
}

function trustedProfileImageUrl(value: string | null, issuer: string): string | null {
  if (!value) return null;
  try {
    const url = new URL(value);
    if (url.protocol !== "https:") return null;
    if (url.origin === new URL(issuer).origin) return url.toString();
    if (url.origin === "https://img.clerk.com" || url.origin === "https://images.clerk.dev") {
      return url.toString();
    }
    if (
      url.origin === "https://storage.googleapis.com"
      && url.pathname.startsWith("/images.clerk.dev/")
    ) {
      return url.toString();
    }
    return null;
  } catch {
    return null;
  }
}

function decodeClaims(accessToken: string): BrowserAccountProfile {
  return profileFromRecord(decodeJwtPayload(accessToken));
}

export function readBrowserAccountConfig(env: Record<string, unknown>): BrowserAccountConfig | null {
  const development = env.DEV === true;
  const issuer = parseTrustedAccountDirectoryBaseUrl(
    stringValue(env.VITE_ADE_CLERK_ISSUER)
      ?? (development ? DEVELOPMENT_ADE_CLERK_ISSUER : DEFAULT_ADE_CLERK_ISSUER),
  );
  const directoryOverride = stringValue(env.VITE_ADE_ACCOUNT_DIRECTORY_URL);
  const directoryBaseUrl = development && !directoryOverride
    ? DEVELOPMENT_ADE_ACCOUNT_DIRECTORY_URL
    : resolveTrustedAccountDirectoryBaseUrl(directoryOverride);
  const clientId = stringValue(env.VITE_ADE_CLERK_OAUTH_CLIENT_ID)
    ?? (development
      ? DEVELOPMENT_ADE_CLERK_OAUTH_CLIENT_ID
      : DEFAULT_ADE_CLERK_OAUTH_CLIENT_ID);
  if (!issuer || !directoryBaseUrl || !clientId) return null;
  const configuredRelayBaseUrls = stringValue(env.VITE_ADE_ACCOUNT_RELAY_URLS)
    ?.split(",")
    .map((value) => value.trim())
    .filter(Boolean)
    ?? [];
  return {
    issuer,
    clientId,
    directoryBaseUrl,
    relayBaseUrls: trustedAccountRelayBaseUrls(configuredRelayBaseUrls),
  };
}

type PendingOAuth = {
  state: string;
  verifier: string;
  returnPath: string;
  createdAtMs: number;
};

/**
 * `expectedState` is the state the stash was filed under. A record whose own
 * `state` disagrees with its key has been tampered with or written by a build
 * with a different key scheme; either way its verifier is not the one this
 * callback is completing, so it is rejected rather than trusted.
 */
function parsePendingOAuth(
  raw: string | null,
  nowMs: number,
  expectedState?: string,
): PendingOAuth | null {
  if (!raw) return null;
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    return null;
  }
  if (!isRecord(parsed)) return null;
  const state = stringValue(parsed.state);
  const verifier = stringValue(parsed.verifier);
  const returnPath = stringValue(parsed.returnPath);
  const createdAtMs = typeof parsed.createdAtMs === "number" && Number.isFinite(parsed.createdAtMs)
    ? parsed.createdAtMs
    : null;
  if (!state || !verifier || createdAtMs === null) return null;
  if (expectedState !== undefined && state !== expectedState) return null;
  // A verifier is single-use and short-lived. Anything older than the TTL is a
  // stale stash from an abandoned attempt, not the round trip we are completing.
  if (nowMs - createdAtMs > OAUTH_PENDING_TTL_MS || createdAtMs - nowMs > OAUTH_PENDING_TTL_MS) {
    return null;
  }
  return {
    state,
    verifier,
    returnPath: returnPath?.startsWith("/") ? returnPath : "/",
    createdAtMs,
  };
}

function parseTokenPayload(value: unknown, priorRefreshToken: string | null): TokenPayload | null {
  if (!isRecord(value)) return null;
  const accessToken = stringValue(value.access_token);
  const refreshToken = stringValue(value.refresh_token) ?? priorRefreshToken;
  const expiresInSec = typeof value.expires_in === "number" && Number.isFinite(value.expires_in)
    ? Math.max(1, Math.floor(value.expires_in))
    : 3600;
  return accessToken ? { accessToken, refreshToken, expiresInSec } : null;
}

/**
 * What the screen shows of the account's machines, sleep and an update
 * install included (an asleep cloud computer is not connected in the
 * background; an installing one reads "Updating"). `lastSeenAt` moves on
 * every read and is left out.
 */
function machinesSignature(machines: readonly AdeAccountMachine[]): string {
  return machines
    .map((machine) => [
      machine.machineKey,
      machine.deviceId ?? "",
      machine.online ? 1 : 0,
      machine.sleepState ?? "",
      machine.sleepStateAt ?? "",
      // "Updating <machine>…" shows the moment an install is announced or ends.
      machine.updateState ?? "",
      machine.updateTargetVersion ?? "",
      machine.updateStateAt ?? "",
      machine.customName ?? "",
      machine.name ?? "",
    ].join("\u0000"))
    .join("\u0001");
}

/**
 * Dev only: the sessions of the dev server's test account (`devTestSession.ts`).
 * Null in a production build, so the bundler removes it and the code below.
 */
const devTestSessions: WeakSet<BrowserAccountSession> | null = import.meta.env.DEV ? new WeakSet() : null;

type DevTestSession = { session: BrowserAccountSession; claims: ReturnType<typeof decodeClaims>; expiresAtMs: number };

/** Dev only: a session from a test account token. It stores nothing, so a real sign-in in this browser stays. */
function devTestSessionOf(token: string, nowMs: number): DevTestSession {
  const claims = decodeClaims(token);
  const expiresAtMs = accessTokenExpiresAtMs(token) ?? nowMs + 30_000;
  return { session: { ...claims, accessToken: token, refreshToken: null, expiresAtMs }, claims, expiresAtMs };
}

/** Dev only: the signed-in snapshot of a test account session. */
function devTestSnapshotOf(dev: DevTestSession, previous: BrowserAccountSnapshot, first: boolean): BrowserAccountSnapshot {
  return {
    state: "signed_in",
    ...dev.claims,
    expiresAt: new Date(dev.expiresAtMs).toISOString(),
    machines: first ? [] : previous.machines,
    relayBaseUrls: previous.relayBaseUrls,
    message: null,
  };
}

/** How long one `/releases/latest` answer is reused. */
const LATEST_RELEASES_REUSE_MS = 10 * 60_000;

export class BrowserAccountClient {
  private readonly projectChangeWatch = createProjectChangeWatch({
    fetchImpl: (input, init) => (this.options.fetchImpl ?? fetch)(input, init),
    credentials: async (forceRefresh) => {
      const cache = this.accountProjects;
      if (!this.config || !cache || cache.userId !== this.snapshot.userId) return null;
      return { baseUrl: this.config.directoryBaseUrl, accessToken: await this.getAccessToken({ forceRefresh }), cursor: cache.cursor };
    },
  });

  /** Calls `notify` when the account's projects changed. Every caller shares one held request. */
  watchProjects(notify: () => void): () => void {
    return this.projectChangeWatch.watch(notify);
  }

  private session: BrowserAccountSession | null = null;
  private sessionGeneration = 0;
  private machinesApplyEpoch = 0;
  // A late machine list must not replace a newer answer, including a failed read.
  private machineReadsStarted = 0;
  private machineReadSettled = 0;
  private cloudWriteEpoch = 0;
  private refreshPromise: Promise<string> | null = null;
  private persistedSessionLoadPromise: Promise<PersistedBrowserAccountSession | null> | null = null;
  private readonly directoryEtagCache = new ConditionalEtagCache<unknown>({ maxEntries: 16 });
  private readonly bootstrapSeedStore = new BootstrapCloudSeedStore();
  private readonly sessionClearListeners = new Set<(signedOut: boolean) => void>();
  private currentSnapshot: BrowserAccountSnapshot;
  private readonly options: BrowserAccountClientOptions;
  private readonly sessionStore: BrowserAccountSessionPersistence;
  private readonly machinesListeners = new Set<() => void>();
  private readonly profileListeners = new Set<() => void>();

  constructor(options: BrowserAccountClientOptions = {}) {
    this.options = options;
    this.sessionStore = options.sessionStore ?? new BrowserAccountSessionStore();
    const config = this.config;
    // The backing field, not the setter: the marker cookie is left alone until
    // the stored session has actually been read.
    this.currentSnapshot = {
      state: config ? "signed_out" : "unconfigured",
      userId: null,
      email: null,
      name: null,
      imageUrl: null,
      expiresAt: null,
      machines: [],
      relayBaseUrls: config?.relayBaseUrls ?? trustedAccountRelayBaseUrls(),
      message: config
        ? null
        : "Account sign-in isn't configured for this web client.",
    };
  }

  private get snapshot(): BrowserAccountSnapshot {
    return this.currentSnapshot;
  }

  /** Every account state change passes here, so the marker cookie follows it. */
  private set snapshot(next: BrowserAccountSnapshot) {
    const wasSignedIn = browserAccountIsSignedIn(this.currentSnapshot.state);
    const previousUserId = this.currentSnapshot.userId;
    this.currentSnapshot = next;
    const signedIn = browserAccountIsSignedIn(next.state);
    if (signedIn !== wasSignedIn || next.userId !== previousUserId) this.projectChangeWatch.accountChanged();
    if (signedIn !== wasSignedIn || (!signedIn && next.state !== "loading")) {
      this.writeSignedInMarker(signedIn);
    }
  }

  /**
   * Sets or deletes the `ade_signed_in` marker on `.ade-app.dev`. Only pages
   * served from ade-app.dev may write that domain, so localhost and the Pages
   * preview URL skip it.
   */
  private writeSignedInMarker(signedIn: boolean): void {
    if (typeof document === "undefined") return;
    let hostname: string;
    try {
      hostname = new URL(this.location.origin).hostname;
    } catch {
      return;
    }
    if (hostname !== SIGNED_IN_MARKER_DOMAIN && !hostname.endsWith(`.${SIGNED_IN_MARKER_DOMAIN}`)) return;
    const value = signedIn ? "1" : "";
    const maxAge = signedIn ? SIGNED_IN_MARKER_MAX_AGE_SEC : 0;
    try {
      document.cookie = `${SIGNED_IN_MARKER_COOKIE}=${value}; Domain=.${SIGNED_IN_MARKER_DOMAIN}; Path=/; Secure; SameSite=Lax; Max-Age=${maxAge}`;
    } catch {
      // Best effort: without the marker the landing page simply shows.
    }
  }

  private get config(): BrowserAccountConfig | null {
    return this.options.config === undefined
      ? readBrowserAccountConfig(import.meta.env as Record<string, unknown>)
      : this.options.config;
  }

  private get location(): BrowserLocation {
    return this.options.location ?? window.location;
  }

  private get storage(): PendingOAuthStorage {
    if (this.options.storage) return this.options.storage;
    try {
      return window.localStorage;
    } catch {
      // Some embedded/private contexts throw on localStorage access. A pending
      // sign-in that only survives in sessionStorage is still better than none.
      return window.sessionStorage;
    }
  }

  getSnapshot(): BrowserAccountSnapshot {
    return {
      ...this.snapshot,
      machines: [...this.snapshot.machines],
      relayBaseUrls: [...this.snapshot.relayBaseUrls],
    };
  }

  getRelayBaseUrls(): string[] {
    return [...this.snapshot.relayBaseUrls];
  }

  /**
   * Calls `listener` after a directory read changes which machines the
   * account has, or their names or online state. Any caller can read the
   * directory (a background connect does), so the screen follows the list
   * here instead of only where it read it itself.
   */
  onMachinesChanged(listener: () => void): () => void {
    this.machinesListeners.add(listener);
    return () => {
      this.machinesListeners.delete(listener);
    };
  }

  /** Calls `listener` when background profile refresh updates account metadata (`name`, `email`, `imageUrl`). */
  onProfileChanged(listener: () => void): () => void {
    this.profileListeners.add(listener);
    return () => {
      this.profileListeners.delete(listener);
    };
  }

  /** The account directory this browser signs in to, or null when none is configured. */
  getDirectoryBaseUrl(): string | null {
    return this.config?.directoryBaseUrl ?? null;
  }

  captureSessionLease(): BrowserAccountSessionLease | null {
    const userId = this.session?.userId?.trim() ?? "";
    if (
      !userId
      || !browserAccountIsSignedIn(this.snapshot.state)
    ) {
      return null;
    }
    return { userId, generation: this.sessionGeneration };
  }

  /** The signed-in account's id, or null; a token refresh keeps it, another sign-in changes it. */
  private sessionUserId(): string | null {
    return this.session?.userId?.trim() || null;
  }

  isSessionLeaseCurrent(lease: BrowserAccountSessionLease): boolean {
    const current = this.captureSessionLease();
    return current?.userId === lease.userId && current.generation === lease.generation;
  }

  private loadPersistedSessionCoalesced(): Promise<PersistedBrowserAccountSession | null> {
    if (!this.persistedSessionLoadPromise) {
      const pending = this.sessionStore.load().finally(() => {
        if (this.persistedSessionLoadPromise === pending) {
          this.persistedSessionLoadPromise = null;
        }
      });
      this.persistedSessionLoadPromise = pending;
    }
    return this.persistedSessionLoadPromise;
  }

  /**
   * Whether a refresh session is stored for this origin. A read only: it neither
   * refreshes nor clears anything, so the shell can start downloading the
   * signed-in workspace while `bootstrap()` restores the session.
   */
  async hasPersistedSession(): Promise<boolean> {
    if (!this.config) return false;
    try {
      return (await this.loadPersistedSessionCoalesced()) !== null;
    } catch {
      return false;
    }
  }

  async bootstrap(): Promise<BrowserAccountSnapshot> {
    const config = this.config;
    if (!config) return this.getSnapshot();
    if (import.meta.env.DEV) {
      const devToken = await fetchDevTestSessionToken();
      if (devToken) {
        const dev = devTestSessionOf(devToken, this.options.now?.() ?? Date.now());
        devTestSessions?.add(dev.session);
        this.session = dev.session;
        this.sessionGeneration += 1;
        this.snapshot = devTestSnapshotOf(dev, this.snapshot, true);
        return await this.loadStartupMachines();
      }
    }
    const params = new URLSearchParams(this.location.search);
    if (this.location.pathname !== "/account/callback") {
      return await this.restorePersistedSession(config);
    }

    const actualState = params.get("state");
    // Looking the stash up BY the returned state is the CSRF check: a state we
    // never issued has no stash, so there is no verifier to exchange with.
    const pending = this.readPendingOAuth(actualState);
    const otherAttemptsPending = pending == null && this.pendingOAuthKeys().length > 0;
    const code = params.get("code");
    const oauthError = params.get("error");
    const returnPath = pending?.returnPath ?? "/";
    // Only this attempt is consumed; a sign-in running in another tab keeps its
    // own stash.
    this.clearPendingOAuthAttempt(actualState);
    (this.options.history ?? window.history).replaceState(null, "", returnPath);

    if (oauthError || !code) {
      await this.expireSession(`${BRAND.NAME} account sign-in was not completed.`);
      return this.getSnapshot();
    }
    if (!pending) {
      // Other attempts still stashed means this callback carried a state we
      // never issued (or already consumed) — a verification failure, not a
      // browser that discarded our storage.
      await this.expireSession(
        otherAttemptsPending
          ? `${BRAND.NAME} account sign-in could not be verified. Try again.`
          : "Sign-in couldn't complete in this browser: it discarded the pending sign-in before the redirect returned. Try signing in again, or use your system browser.",
      );
      return this.getSnapshot();
    }

    let exchanged = false;
    try {
      const token = await this.postToken(config, {
        grant_type: "authorization_code",
        client_id: config.clientId,
        code,
        code_verifier: pending.verifier,
        redirect_uri: `${this.location.origin}/account/callback`,
      }, null);
      exchanged = true;
      await this.setSession(token, config);
      this.writeSignedOutByUser(false);
      return await this.loadStartupMachines();
    } catch (error) {
      let reason = `${BRAND.NAME} account sign-in couldn't finish. Check your connection and try again.`;
      if (exchanged) {
        // The account said yes; this browser refused to store the session.
        reason = `This browser couldn't save your ${BRAND.NAME} account sign-in. Allow site data for this page, or use another browser.`;
      } else if (error instanceof TokenExchangeError && error.invalidatesSession) {
        reason = `${BRAND.NAME} account sign-in expired or was rejected. Try again.`;
      }
      await this.expireSession(reason);
      return this.getSnapshot();
    }
  }

  /**
   * Clerk's Frontend API origin (the OAuth issuer), for ADE's own sign-in card.
   * Returns null when this page's origin is not same-site with a production
   * Clerk FAPI host (e.g. `app.daex.dev` or preview `*.pages.dev` calling
   * `clerk.ade-app.dev`), so the card falls back directly to Clerk's hosted
   * OAuth page instead of triggering `origin_invalid`.
   */
  clerkFrontendApiBase(): string | null {
    const issuer = this.config?.issuer ?? null;
    if (!issuer) return null;
    return canUseClerkFrontendApiFromOrigin(issuer, this.location.origin) ? issuer : null;
  }

  /**
   * The desktop or CLI sign-in this page was opened to finish, read from
   * `?continue=`. Only this client's own authorize endpoint, with its own
   * client id and a `127.0.0.1` redirect, is accepted: the page never forwards a
   * browser anywhere else. `prompt=login` is taken off the URL and returned as
   * `fresh`, because the card asks for the sign-in itself; left on, Clerk would
   * ask again on its own page.
   */
  signInHandoff(search: string): { continueUrl: string; hostedUrl: string; fresh: boolean } | null {
    const config = this.config;
    if (!config) return null;
    const raw = new URLSearchParams(search).get("continue");
    if (!raw) return null;
    let target: URL;
    let issuer: URL;
    try {
      target = new URL(raw);
      issuer = new URL(config.issuer);
    } catch {
      return null;
    }
    const expectedPath = `${issuer.pathname.replace(/\/+$/, "")}/oauth/authorize`;
    if (target.origin !== issuer.origin || target.pathname !== expectedPath) return null;
    if (target.searchParams.get("client_id") !== config.clientId) return null;
    let redirect: URL;
    try {
      redirect = new URL(target.searchParams.get("redirect_uri") ?? "");
    } catch {
      return null;
    }
    // The computer's listener binds 127.0.0.1 only (`localhost` can resolve to ::1).
    const loopback = redirect.protocol === "http:" && redirect.hostname === "127.0.0.1"
      && !redirect.username && !redirect.password;
    if (!loopback) return null;
    // `hostedUrl` keeps `prompt`: it is the card's fallback, Clerk's own page.
    const hostedUrl = target.toString();
    const fresh = target.searchParams.get("prompt") === "login";
    target.searchParams.delete("prompt");
    return { continueUrl: target.toString(), hostedUrl, fresh };
  }

  /**
   * `clerkSessionReady`: ADE's own card has just signed this browser in to
   * Clerk, so the authorize step must pass straight through. `prompt=login`
   * would send the person to Clerk's page to sign in a second time.
   * `decorateAuthorizeUrl` adds what that session needs on the URL (a
   * development instance's dev-browser id).
   */
  async startSignIn(options: {
    clerkSessionReady?: boolean;
    decorateAuthorizeUrl?: (url: string) => string;
  } = {}): Promise<string> {
    const config = this.config;
    if (!config) throw new Error("Account sign-in isn't configured for this hosted client.");
    const verifier = randomBase64Url(48);
    const state = randomBase64Url(24);
    const challenge = await pkceChallenge(verifier);
    const returnPath = this.location.pathname === "/account/callback"
      ? "/"
      : `${this.location.pathname}${this.location.search}`;
    this.writePendingOAuth({
      state,
      verifier,
      returnPath,
      createdAtMs: this.options.now?.() ?? Date.now(),
    });
    const authorizeUrl = new URL(`${config.issuer}/oauth/authorize`);
    authorizeUrl.searchParams.set("response_type", "code");
    authorizeUrl.searchParams.set("client_id", config.clientId);
    authorizeUrl.searchParams.set("redirect_uri", `${this.location.origin}/account/callback`);
    authorizeUrl.searchParams.set("code_challenge", challenge);
    authorizeUrl.searchParams.set("code_challenge_method", "S256");
    authorizeUrl.searchParams.set("state", state);
    authorizeUrl.searchParams.set("scope", "openid profile email offline_access");
    if (!options.clerkSessionReady && this.signedOutByUser()) authorizeUrl.searchParams.set("prompt", "login");
    const url = options.decorateAuthorizeUrl?.(authorizeUrl.toString()) ?? authorizeUrl.toString();
    // The last attempt's failure is over: a card that polls this one while the
    // browser leaves must not show it again.
    if (this.snapshot.state === "auth_expired") {
      this.snapshot = { ...this.snapshot, state: "signed_out", message: null };
    }
    this.location.assign(url);
    return url;
  }

  /**
   * Subscribe to session clear events (sign-out, expiry, account switch) so dependent caches drop eagerly.
   * `signedOut` is true only when the person signed out in this tab.
   */
  onSessionCleared(listener: (signedOut: boolean) => void): () => void {
    this.sessionClearListeners.add(listener);
    return () => {
      this.sessionClearListeners.delete(listener);
    };
  }

  private invalidateBootstrapCloudSeed(): void {
    this.cloudWriteEpoch += 1;
    this.bootstrapSeedStore.clear();
  }

  /** Monotonic counter bumped whenever any non-GET cloud/directory request or session clear runs. */
  cloudWriteEpochValue(): number {
    return this.cloudWriteEpoch;
  }

  /** Invalidates any startup cloud bootstrap seed after an out-of-band cloud mutation (e.g. wake via host RPC). */
  noteCloudWrite(): void {
    this.invalidateBootstrapCloudSeed();
  }

  private clearSessionCaches(signedOut = false): void {
    this.machinesApplyEpoch += 1;
    this.invalidateBootstrapCloudSeed();
    this.directoryEtagCache.clear();
    clearAccountDirectoryEtagCache();
    for (const listener of [...this.sessionClearListeners]) {
      try {
        listener(signedOut);
      } catch {
        // Cache cleanup listeners must never disrupt sign-out.
      }
    }
  }

  async signOut(): Promise<BrowserAccountSnapshot> {
    this.session = null;
    this.sessionGeneration += 1;
    this.refreshPromise = null;
    this.clearSessionCaches(true);
    this.clearAllPendingOAuth();
    this.writeSignedOutByUser(true);
    this.snapshot = {
      state: this.config ? "signed_out" : "unconfigured",
      userId: null,
      email: null,
      name: null,
      imageUrl: null,
      expiresAt: null,
      machines: [],
      relayBaseUrls: this.config?.relayBaseUrls ?? trustedAccountRelayBaseUrls(),
      message: null,
    };
    await this.clearPersistedSessionBestEffort();
    return this.getSnapshot();
  }

  /**
   * Deletes the signed-in account (`POST /account/delete`), then signs this
   * browser out. Throws a sentence to show when the account was not deleted;
   * the session stays then.
   */
  async deleteAccount(userId = this.sessionUserId()): Promise<BrowserAccountSnapshot> {
    if (!userId || userId !== this.sessionUserId()) throw accountDeleteTransportError({ code: "signed_out" });
    let answer: { status: number; body: unknown };
    try {
      answer = await this.allowedDirectoryRequest(
        { method: "POST", path: ACCOUNT_DELETE_PATH, body: { confirm: "delete" } },
        { timeoutMs: ACCOUNT_DELETE_TIMEOUT_MS },
      );
    } catch (cause) {
      throw accountDeleteTransportError(cause);
    }
    const refusal = accountDeleteResponseError(answer);
    if (refusal) throw refusal;
    if (this.sessionUserId() !== userId) return this.getSnapshot();
    return await this.signOut();
  }

  private bootstrapSeedContext() {
    return {
      userId: this.sessionUserId() ?? "",
      generation: this.sessionGeneration,
      nowMs: this.options.now?.() ?? Date.now(),
    };
  }

  /** Fresh DAEX Cloud access answer seeded by startup `GET /cloud/bootstrap`, or null. */
  peekBootstrapCloudAccess() {
    return this.bootstrapSeedStore.peekAccess(this.bootstrapSeedContext());
  }

  /** Fresh DAEX Cloud instances list seeded by startup `GET /cloud/bootstrap`, or null. */
  peekBootstrapCloudInstances() {
    return this.bootstrapSeedStore.peekInstances(this.bootstrapSeedContext());
  }

  /** True when a fresh startup `GET /cloud/bootstrap` account/instances bundle is still available. */
  hasBootstrapCloudBundle(): boolean {
    return this.bootstrapSeedStore.hasBundle(this.bootstrapSeedContext());
  }

  /** One-shot DAEX Cloud account state seeded by startup `GET /cloud/bootstrap`, or null. */
  consumeBootstrapCloudAccount() {
    return this.bootstrapSeedStore.consumeAccount(this.bootstrapSeedContext());
  }

  /** One-shot DAEX Cloud account + instances seeded by startup `GET /cloud/bootstrap`, or null. */
  consumeBootstrapCloudBundle() {
    return this.bootstrapSeedStore.consumeBundle(this.bootstrapSeedContext());
  }

  private storeBootstrapSeed(
    seed: WebBootstrapCloudSeedData | null,
    expectedSession: BrowserAccountSession | null,
    expectedGeneration: number,
    expectedWriteEpoch: number,
  ): void {
    if (
      !seed
      || !expectedSession
      || this.session !== expectedSession
      || this.sessionGeneration !== expectedGeneration
      || this.cloudWriteEpoch !== expectedWriteEpoch
    ) {
      return;
    }
    this.bootstrapSeedStore.store(seed, this.bootstrapSeedContext());
  }

  /**
   * `machinesUnconfirmed`: this read got no answer for the account signed in
   * now, so `machines` is the last list. It can label a computer, but can't say
   * how the computer is set up. The kept snapshot never has the mark.
   */
  async loadMachines(): Promise<BrowserAccountSnapshot & { machinesUnconfirmed?: true }> {
    const config = this.config;
    if (!config) return this.getSnapshot();
    const userIdAtStart = this.session?.userId ?? null;
    const read = ++this.machineReadsStarted;
    const unconfirmed = () => ({ ...this.getSnapshot(), machinesUnconfirmed: true as const });
    let accessToken: string;
    try {
      accessToken = await this.getAccessToken();
    } catch {
      this.machineReadSettled = Math.max(this.machineReadSettled, read);
      return unconfirmed();
    }
    // A normal token refresh can replace the session. Bind the directory
    // request to the resulting session, even if the same person signs in again.
    const generation = this.sessionGeneration;
    if (!this.session || this.session.accessToken !== accessToken
      || (userIdAtStart !== null && this.session.userId !== userIdAtStart)
      || read < this.machineReadSettled) return unconfirmed();
    const result = await this.readMachinesWith(config, accessToken);
    if (!this.session || generation !== this.sessionGeneration || read < this.machineReadSettled) {
      return unconfirmed();
    }
    this.machineReadSettled = read;
    await this.applyDirectoryResult(result);
    return this.getSnapshot();
  }

  /**
   * Startup directory read: tries `GET /cloud/bootstrap` first so cold boot
   * populates `machines`, `cloudAccess`, `cloudBilling` account state, and
   * initial `instances` in a single round trip, falling back cleanly on 404 to
   * `GET /account/machines`.
   */
  private async loadStartupMachines(): Promise<BrowserAccountSnapshot> {
    const config = this.config;
    if (!config) return this.getSnapshot();
    const sessionAtStart = this.session;
    const userIdAtStart = sessionAtStart?.userId ?? null;
    let accessToken: string;
    try {
      accessToken = await this.getAccessToken();
    } catch {
      return this.getSnapshot();
    }
    const activeSession = this.session;
    const activeGeneration = this.sessionGeneration;
    const writeEpochAtStart = this.cloudWriteEpoch;
    if (!activeSession || (userIdAtStart !== null && activeSession.userId !== userIdAtStart)) {
      return this.getSnapshot();
    }
    const { result, seed } = await this.readStartupBootstrapOrMachines(config, accessToken);
    if (!this.session || this.session !== activeSession || this.sessionGeneration !== activeGeneration) {
      return this.getSnapshot();
    }
    await this.applyDirectoryResult(result);
    if (result.state === "ok") {
      this.storeBootstrapSeed(seed, activeSession, activeGeneration, writeEpochAtStart);
    }
    return this.getSnapshot();
  }

  private async readStartupBootstrapOrMachines(
    config: BrowserAccountConfig,
    accessToken: string,
  ): Promise<{ result: AdeAccountMachinesResult; seed: WebBootstrapCloudSeedData | null }> {
    const requestUrl = `${config.directoryBaseUrl}${CLOUD_BOOTSTRAP_PATH}`;
    const subject = stringValue(decodeJwtPayload(accessToken)?.sub);
    const startEpoch = this.directoryEtagCache.currentEpoch();
    const lookup = this.directoryEtagCache.lookup(subject, requestUrl);
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), CLOUD_REQUEST_TIMEOUT_MS);
    try {
      const response = await (this.options.fetchImpl ?? fetch)(requestUrl, {
        method: "GET",
        headers: {
          accept: "application/json",
          ...cloudClientHeaders(),
          ...(lookup ? { "if-none-match": lookup.etag } : {}),
          authorization: `Bearer ${accessToken}`,
          "x-ade-correlation-id": createAccountDirectoryCorrelationId(),
        },
        credentials: "omit",
        referrerPolicy: "no-referrer",
        cache: "no-store",
        redirect: "error",
        signal: controller.signal,
      });
      if (response.status === 401) {
        await response.body?.cancel().catch(() => undefined);
        return {
          result: {
            state: "auth_expired",
            machines: [],
            message: `Your ${BRAND.NAME} account session expired. Sign in again.`,
          },
          seed: null,
        };
      }
      if (response.status === 304 && lookup) {
        await response.body?.cancel().catch(() => undefined);
        const parsed = parseBootstrapPayload(this.directoryEtagCache.touch(lookup));
        if (parsed.result.state === "ok") return parsed;
      } else if (response.ok) {
        const body = await readBoundedAccountDirectoryJson(response);
        const parsed = parseBootstrapPayload(body);
        if (parsed.result.state === "ok") {
          if (isRecord(body) && isRecord(body.machines)) {
            this.directoryEtagCache.store(subject, requestUrl, response.headers.get("etag"), body, startEpoch);
          }
          return parsed;
        }
      } else {
        await response.body?.cancel().catch(() => undefined);
      }
    } catch {
      // Fall through to `/account/machines` below.
    } finally {
      clearTimeout(timer);
    }
    // Keep machine discovery available whenever `/cloud/bootstrap` fails or
    // returns unreadable data, and let `/account/machines` remain the canonical
    // authority on session validity (`auth_expired`).
    return { result: await this.readMachinesWith(config, accessToken), seed: null };
  }

  private async readMachinesWith(config: BrowserAccountConfig, accessToken: string): Promise<AdeAccountMachinesResult> {
    return await fetchAccountMachines({
      baseUrl: config.directoryBaseUrl,
      accessToken,
      fetchImpl: this.options.fetchImpl,
    });
  }

  async getAccessToken(options: { forceRefresh?: boolean } = {}): Promise<string> {
    const config = this.config;
    const session = this.session;
    if (!config || !session) throw new Error(`${BRAND.NAME} account sign-in is required.`);
    if (
      !options.forceRefresh
      && session.expiresAtMs - (this.options.now?.() ?? Date.now()) > REFRESH_SKEW_MS
    ) {
      return session.accessToken;
    }
    if (import.meta.env.DEV && devTestSessions?.has(session)) {
      const devToken = await fetchDevTestSessionToken();
      if (!devToken) throw new Error("The dev test sign-in gave no token.");
      const dev = devTestSessionOf(devToken, this.options.now?.() ?? Date.now());
      devTestSessions.add(dev.session);
      this.session = dev.session;
      this.snapshot = devTestSnapshotOf(dev, this.snapshot, false);
      return devToken;
    }
    if (!session.refreshToken) {
      if (session.expiresAtMs > (this.options.now?.() ?? Date.now())) {
        return session.accessToken;
      }
      await this.expireSession();
      throw new Error(`${BRAND.NAME} account session expired.`);
    }
    if (this.refreshPromise) return await this.refreshPromise;
    const refreshPromise = this.refreshSession(config, session).finally(() => {
      if (this.refreshPromise === refreshPromise) this.refreshPromise = null;
    });
    this.refreshPromise = refreshPromise;
    return await refreshPromise;
  }

  private async refreshSession(
    config: BrowserAccountConfig,
    session: BrowserAccountSession,
  ): Promise<string> {
    try {
      const token = await this.postToken(config, {
        grant_type: "refresh_token",
        client_id: config.clientId,
        refresh_token: session.refreshToken!,
      }, session.refreshToken);
      if (this.session !== session) {
        if (this.session) return this.session.accessToken;
        throw new Error(`${BRAND.NAME} account sign-in is required.`);
      }
      const applied = await this.setSession(token, config, session);
      if (!applied) {
        if (this.session) return await this.getAccessToken();
        throw new Error(`${BRAND.NAME} account sign-in is required.`);
      }
      const refreshed = this.session;
      if (!refreshed) throw new Error(`${BRAND.NAME} account session expired.`);
      if (refreshed.expiresAtMs <= (this.options.now?.() ?? Date.now())) {
        await this.expireSession();
        throw new Error(`${BRAND.NAME} account session expired.`);
      }
      return refreshed.accessToken;
    } catch (error) {
      if (
        error instanceof TokenExchangeError
        && error.invalidatesSession
        && this.session === session
      ) {
        await this.expireSession();
        throw new Error(`${BRAND.NAME} account session expired.`);
      }
      throw error;
    }
  }

  private async postToken(
    config: BrowserAccountConfig,
    body: Record<string, string>,
    priorRefreshToken: string | null,
  ): Promise<TokenPayload> {
    const response = await (this.options.fetchImpl ?? fetch)(`${config.issuer}/oauth/token`, {
      method: "POST",
      headers: {
        accept: "application/json",
        "content-type": "application/x-www-form-urlencoded",
      },
      body: new URLSearchParams(body).toString(),
      credentials: "omit",
      referrerPolicy: "no-referrer",
      cache: "no-store",
      redirect: "error",
    });
    const payload = await response.json().catch(() => null);
    const token = parseTokenPayload(payload, priorRefreshToken);
    if (!response.ok || !token) {
      const errorCode = isRecord(payload) ? stringValue(payload.error) : null;
      throw new TokenExchangeError(
        "Token exchange failed.",
        response.status === 401
          || response.status === 403
          || errorCode === "invalid_grant"
          || errorCode === "invalid_token",
      );
    }
    return token;
  }

  private async fetchUserinfoProfile(
    config: BrowserAccountConfig,
    accessToken: string,
  ): Promise<BrowserAccountProfile | null> {
    const controller = new AbortController();
    const requestedTimeoutMs = this.options.userinfoRequestTimeoutMs;
    const timeoutMs = typeof requestedTimeoutMs === "number"
      && Number.isFinite(requestedTimeoutMs)
      && requestedTimeoutMs > 0
      ? Math.trunc(requestedTimeoutMs)
      : USERINFO_REQUEST_TIMEOUT_MS;
    const timer = setTimeout(() => controller.abort(), timeoutMs);
    try {
      const response = await (this.options.fetchImpl ?? fetch)(`${config.issuer}/oauth/userinfo`, {
        method: "GET",
        headers: {
          accept: "application/json",
          authorization: `Bearer ${accessToken}`,
        },
        credentials: "omit",
        referrerPolicy: "no-referrer",
        cache: "no-store",
        redirect: "error",
        signal: controller.signal,
      });
      if (!response.ok) return null;
      const profile = await response.json().catch(() => null);
      if (!isRecord(profile)) return null;
      return profileFromRecord(profile);
    } catch {
      return null;
    } finally {
      clearTimeout(timer);
    }
  }

  private async setSession(
    token: TokenPayload,
    config: BrowserAccountConfig,
    expectedSession?: BrowserAccountSession,
  ): Promise<boolean> {
    const claims = decodeClaims(token.accessToken);
    const previous = this.session;
    const now = this.options.now?.() ?? Date.now();
    const expiresAtMs = accessTokenExpiresAtMs(token.accessToken)
      ?? now + token.expiresInSec * 1000;
    const canFetchUserinfo = expiresAtMs - now > REFRESH_SKEW_MS;
    // When refreshing an existing session that already knows its userId and
    // email or name, do not stall token refresh / getAccessToken() on
    // /oauth/userinfo: install the renewed token now and refresh profile in background.
    const hasKnownProfile = Boolean(
      expectedSession
      && (claims.userId ?? previous?.userId)
      && (claims.email ?? previous?.email ?? claims.name ?? previous?.name),
    );
    // Do not send a near-expiry JWT to userinfo. Install only enough session
    // state to let getAccessToken() refresh it before any authenticated read.
    const userinfo = canFetchUserinfo && !hasKnownProfile
      ? await this.fetchUserinfoProfile(config, token.accessToken)
      : null;
    if (expectedSession && this.session !== expectedSession) return false;
    const profile: BrowserAccountProfile = {
      userId: claims.userId ?? userinfo?.userId ?? previous?.userId ?? null,
      email: claims.email ?? userinfo?.email ?? previous?.email ?? null,
      name: claims.name ?? userinfo?.name ?? previous?.name ?? null,
      imageUrl: trustedProfileImageUrl(
        userinfo?.imageUrl ?? claims.imageUrl ?? previous?.imageUrl ?? null,
        config.issuer,
      ),
    };
    const machines = previous?.userId === profile.userId
      ? this.snapshot.machines
      : [];
    const nextSession: BrowserAccountSession = {
      ...profile,
      accessToken: token.accessToken,
      refreshToken: token.refreshToken,
      expiresAtMs,
    };
    const nextSnapshot: BrowserAccountSnapshot = {
      state: "signed_in",
      ...profile,
      expiresAt: new Date(expiresAtMs).toISOString(),
      machines,
      relayBaseUrls: this.snapshot.relayBaseUrls,
      message: null,
    };
    if (token.refreshToken) {
      await this.sessionStore.save({
        version: 1,
        refreshToken: token.refreshToken,
        issuer: config.issuer,
        clientId: config.clientId,
        ...profile,
        accessToken: token.accessToken,
        accessTokenExpiresAtMs: expiresAtMs,
      });
    } else {
      await this.sessionStore.clear();
    }
    if (previous?.userId !== profile.userId) {
      this.clearSessionCaches();
    }
    this.session = nextSession;
    this.sessionGeneration += 1;
    this.snapshot = nextSnapshot;
    if (canFetchUserinfo && hasKnownProfile) {
      void this.refreshProfileInBackground(config, nextSession);
    }
    return true;
  }

  private async refreshProfileInBackground(
    config: BrowserAccountConfig,
    targetSession: BrowserAccountSession,
  ): Promise<void> {
    const userinfo = await this.fetchUserinfoProfile(config, targetSession.accessToken);
    if (!userinfo || this.session !== targetSession) return;
    const nextProfile: BrowserAccountProfile = {
      userId: targetSession.userId ?? userinfo.userId ?? null,
      email: userinfo.email ?? targetSession.email ?? null,
      name: userinfo.name ?? targetSession.name ?? null,
      imageUrl: trustedProfileImageUrl(userinfo.imageUrl ?? targetSession.imageUrl ?? null, config.issuer),
    };
    if (
      nextProfile.userId === targetSession.userId
      && nextProfile.email === targetSession.email
      && nextProfile.name === targetSession.name
      && nextProfile.imageUrl === targetSession.imageUrl
    ) {
      return;
    }
    // Mutate profile fields in place on `targetSession` so concurrent
    // `loadStartupMachines()` and `refreshSession()` identity checks
    // (`this.session === activeSession`) remain valid for this same session.
    targetSession.userId = nextProfile.userId;
    targetSession.email = nextProfile.email;
    targetSession.name = nextProfile.name;
    targetSession.imageUrl = nextProfile.imageUrl;
    this.snapshot = {
      ...this.snapshot,
      ...nextProfile,
    };
    for (const listener of [...this.profileListeners]) {
      try {
        listener();
      } catch {
        // Profile listeners must never disrupt background refresh.
      }
    }
    // Skip persisting while a token refresh is already in flight (that refresh
    // will persist the updated profile alongside its rotated refresh token).
    if (targetSession.refreshToken && !this.refreshPromise && this.session === targetSession) {
      await this.sessionStore.save({
        version: 1,
        refreshToken: targetSession.refreshToken,
        issuer: config.issuer,
        clientId: config.clientId,
        ...nextProfile,
        accessToken: targetSession.accessToken,
        accessTokenExpiresAtMs: targetSession.expiresAtMs,
      }).catch(() => undefined);
    }
  }

  /** Monotonic counter bumped whenever the machines snapshot is updated or cleared. */
  directoryMachinesEpoch(): number {
    return this.machinesApplyEpoch;
  }

  /**
   * Seed the directory machines snapshot from a `GET /cloud/bootstrap` payload
   * so callers that already fetched bootstrap do not make a second `/account/machines` call.
   * Requires the session lease captured before the bootstrap request started so a
   * sign-out, account switch, or newer directory read cannot be overwritten.
   */
  async applyBootstrapMachines(
    rawMachines: unknown,
    lease: BrowserAccountSessionLease | null,
    expectedMachinesEpoch?: number,
  ): Promise<void> {
    if (!lease || !this.isSessionLeaseCurrent(lease) || !isRecord(rawMachines)) return;
    if (expectedMachinesEpoch !== undefined && expectedMachinesEpoch !== this.machinesApplyEpoch) return;
    await this.applyDirectoryResult(parseAccountMachinesResultPayload(rawMachines));
  }

  private async applyDirectoryResult(result: AdeAccountMachinesResult): Promise<void> {
    this.machinesApplyEpoch += 1;
    if (result.state === "auth_expired") {
      await this.expireSession(result.message ?? undefined);
      return;
    }
    const identity = this.session ?? {
      userId: null,
      email: null,
      name: null,
      imageUrl: null,
      expiresAtMs: Number.NaN,
    };
    const before = machinesSignature(this.snapshot.machines);
    const beforeDropped = [
      ...(this.snapshot.removed ?? []).map((entry) => `r:${entry.machineKey}:${entry.deviceId ?? ""}`),
      ...(this.snapshot.forgotten ?? []).map((entry) => `f:${entry.machineKey}:${entry.deviceId ?? ""}`),
    ].join(",");
    const nextForgotten = result.state === "ok" ? result.forgotten ?? [] : this.snapshot.forgotten ?? [];
    const nextRemoved = result.state === "ok" ? result.removed ?? [] : this.snapshot.removed ?? [];
    this.snapshot = {
      state: result.state === "ok" ? "signed_in" : "directory_unavailable",
      userId: identity.userId,
      email: identity.email,
      name: identity.name,
      imageUrl: identity.imageUrl,
      expiresAt: Number.isFinite(identity.expiresAtMs)
        ? new Date(identity.expiresAtMs).toISOString()
        : null,
      machines: result.state === "ok" ? result.machines : [],
      forgotten: nextForgotten,
      removed: nextRemoved,
      relayBaseUrls: this.snapshot.relayBaseUrls,
      message: result.message,
    };
    const afterDropped = [
      ...nextRemoved.map((entry) => `r:${entry.machineKey}:${entry.deviceId ?? ""}`),
      ...nextForgotten.map((entry) => `f:${entry.machineKey}:${entry.deviceId ?? ""}`),
    ].join(",");
    if (machinesSignature(this.snapshot.machines) === before && afterDropped === beforeDropped) return;
    for (const listener of [...this.machinesListeners]) {
      try {
        listener();
      } catch (error) {
        // A listener's failure is its own; the directory read still succeeded.
        captureError(error, { fingerprint: ["web", "account_machines_listener"], tags: { area: "account_machines" }, handled: true });
      }
    }
  }

  private async restorePersistedSession(
    config: BrowserAccountConfig,
  ): Promise<BrowserAccountSnapshot> {
    let persisted: PersistedBrowserAccountSession | null;
    try {
      persisted = await this.loadPersistedSessionCoalesced();
    } catch {
      persisted = null;
    }
    if (!persisted) {
      this.snapshot = { ...this.snapshot, state: "signed_out", message: null };
      return this.getSnapshot();
    }
    if (persisted.issuer !== config.issuer || persisted.clientId !== config.clientId) {
      await this.clearPersistedSessionBestEffort();
      this.snapshot = { ...this.snapshot, state: "signed_out", message: null };
      return this.getSnapshot();
    }

    // A reload within the stored access token's life skips the refresh and the
    // profile read: the directory read below is the only round trip.
    const stored = usablePersistedAccessToken(persisted, this.options.now?.() ?? Date.now(), REFRESH_SKEW_MS);
    this.session = {
      accessToken: stored?.accessToken ?? "",
      refreshToken: persisted.refreshToken,
      expiresAtMs: stored?.expiresAtMs ?? 0,
      userId: persisted.userId,
      email: persisted.email,
      name: persisted.name,
      imageUrl: persisted.imageUrl,
    };
    this.sessionGeneration += 1;
    this.snapshot = {
      ...this.snapshot,
      state: "directory_unavailable",
      userId: persisted.userId,
      email: persisted.email,
      name: persisted.name,
      imageUrl: persisted.imageUrl,
      expiresAt: null,
      machines: [],
      message: null,
    };
    try {
      if (stored) {
        const sessionAtStart = this.session;
        const generationAtStart = this.sessionGeneration;
        const writeEpochAtStart = this.cloudWriteEpoch;
        const { result, seed } = await this.readStartupBootstrapOrMachines(config, stored.accessToken);
        // The directory turned the stored token down (revoked, or a clock
        // that disagrees): refresh once, as a reload without one would.
        if (result.state !== "auth_expired") {
          if (!this.session || this.session !== sessionAtStart || this.sessionGeneration !== generationAtStart) {
            return this.getSnapshot();
          }
          await this.applyDirectoryResult(result);
          if (result.state === "ok") {
            this.storeBootstrapSeed(seed, sessionAtStart, generationAtStart, writeEpochAtStart);
          }
          return this.getSnapshot();
        }
        if (this.session) this.session = { ...this.session, accessToken: "", expiresAtMs: 0 };
      }
      await this.getAccessToken();
      return await this.loadStartupMachines();
    } catch {
      if (this.snapshot.state === "auth_expired") return this.getSnapshot();
      this.snapshot = {
        ...this.snapshot,
        state: "directory_unavailable",
        machines: [],
        message: `Couldn't refresh your ${BRAND.NAME} account session. Try again.`,
      };
      return this.getSnapshot();
    }
  }

  /**
   * One lane sharing call to the account directory with this browser's own
   * account token (the guest's side of lane sharing). Only `/lane-shares`
   * paths, and never the host-only routes: the token goes to the directory
   * and nowhere else. Answers the status and the parsed body; throws a coded
   * error (`signed_out`, `no_directory`, `unavailable`) when it could not ask.
   */
  async laneShareRequest(request: {
    method: "GET" | "POST";
    path: string;
    body?: Record<string, unknown>;
  }): Promise<{ status: number; body: unknown }> {
    if (!/^\/lane-shares(\/|$)/.test(request.path) || request.path.startsWith("/lane-shares/host")) {
      throw new Error(encodeCodedErrorMessage("invalid_args", "That account call is not allowed here."));
    }
    return await this.allowedDirectoryRequest(request);
  }

  /**
   * One call for the ADE account's GitHub App sign-in, with this browser's
   * own account token: start a sign-in, read how it ended, the status, and
   * disconnect. Only those paths. The token route is not here: the direct
   * GitHub reads get their token through `webclient/github/accountCredential.ts`,
   * which keeps it in memory only, and `/adopt` and `/retire` belong to machines.
   */
  async githubAppRequest(request: {
    method: "GET" | "POST" | "DELETE";
    path: string;
    body?: Record<string, unknown>;
  }): Promise<{ status: number; body: unknown }> {
    const allowed = (request.method === "POST" && request.path === "/github/app/sign-in")
      || (request.method === "GET" && /^\/github\/app\/sign-in\/gs_[0-9a-f]{32}$/.test(request.path))
      || (request.method === "GET" && request.path === "/github/app/status")
      || (request.method === "DELETE" && request.path === "/github/app/grant");
    if (!allowed) throw new Error(encodeCodedErrorMessage("invalid_args", "That account call is not allowed here."));
    return await this.allowedDirectoryRequest(request);
  }

  /**
   * Account-directory calls for GitHub Copilot multi-account OAuth, using this
   * browser's own account session (zero-wake: never requires waking a Cloud VM).
   * Never exposes `/github/copilot/token` to the browser.
   */
  async copilotGithubRequest(request: {
    method: "GET" | "POST" | "PUT" | "DELETE";
    path: string;
    body?: Record<string, unknown>;
  }): Promise<{ status: number; body: unknown }> {
    const [pathname] = request.path.split("?");
    const allowed = (request.method === "GET" && pathname === "/github/copilot/accounts")
      || (request.method === "POST" && pathname === "/github/copilot/accounts/reuse-github")
      || (request.method === "POST" && pathname === "/github/copilot/sign-in")
      || (request.method === "PUT" && pathname === "/github/copilot/default-cloud")
      || (request.method === "GET" && /^\/github\/copilot\/sign-in\/gc_[0-9a-f]{32}$/.test(pathname ?? ""))
      || (request.method === "PUT" && /^\/github\/copilot\/accounts\/\d+\/where$/.test(pathname ?? ""))
      || (request.method === "DELETE" && /^\/github\/copilot\/accounts\/\d+$/.test(pathname ?? ""));
    if (!allowed) throw new Error(encodeCodedErrorMessage("invalid_args", "That account call is not allowed here."));
    return await this.allowedDirectoryRequest(request);
  }

  /**
   * One ADE Cloud call with this browser's own account token: the account's
   * access and plan reads, and the plan and billing calls (Stripe's checkout,
   * the billing portal, the free plan's card, extra hours and disk, a plan's
   * cleanup pick). Only those paths: the rest of ADE Cloud goes through a
   * connected computer (`adapter/cloud.ts`). The cloud provider's own key
   * stays on the server; this token is the account's, as on the desktop.
   */
  async cloudRequest(request: {
    method: "GET" | "POST";
    path: string;
    body?: Record<string, unknown>;
  }): Promise<{ status: number; body: unknown }> {
    const allowed = request.method === "GET"
      ? request.path === CLOUD_ACCESS_PATH || request.path === CLOUD_ACCOUNT_PATH
      : CLOUD_BILLING_PATHS.has(request.path);
    if (!allowed) throw new Error(encodeCodedErrorMessage("invalid_args", "That account call is not allowed here."));
    // A checkout asks Stripe several things in a row; 8 s is too short for it.
    return await this.allowedDirectoryRequest(request, { timeoutMs: CLOUD_REQUEST_TIMEOUT_MS });
  }

  /**
   * Adds a GitHub repository to the account's project list (S13), from this
   * browser with its own account token: the web's Add project, which needs
   * no computer. The same answer shape as the desktop's `project.accountAdd`.
   */
  async projectRequest(path: string, body: object): Promise<unknown> {
    if (!["/account/projects/hosted", "/account/surveys/offer", "/account/surveys/event"].includes(path)) throw new Error("Unknown account request.");
    // The server makes a new project's repository while this waits: on a slow connection that is more than a moment.
    const response = await this.allowedDirectoryRequest({ method: "POST", path, body: { ...body } },
      path === "/account/projects/hosted" ? { timeoutMs: CLOUD_REQUEST_TIMEOUT_MS } : {});
    if (response.status < 200 || response.status >= 300) {
      const errObj = (response.body as { error?: { code?: unknown; message?: unknown } } | null)?.error;
      const message = typeof errObj?.message === "string" && errObj.message.trim()
        ? errObj.message.trim()
        : "Check your account and try again.";
      const code = typeof errObj?.code === "string" && errObj.code.trim() ? errObj.code.trim() : null;
      throw code ? codedError(withRefusalCode(code, message), code) : new Error(message);
    }
    return response.body;
  }

  async updateProjectMetadata(id: string, patch: AccountProjectMetadata) {
    const { ACCOUNT_PROJECT_ID_PATTERN, coerceAccountProjectView } = await import("../../../shared/accountProject");
    const owner = this.snapshot.userId;
    if (!owner || !ACCOUNT_PROJECT_ID_PATTERN.test(id)) throw new Error("Project unavailable.");
    const response = await this.allowedDirectoryRequest({
      method: "POST", path: `/account/projects/${id}/metadata`, body: { ...patch },
    });
    const project = coerceAccountProjectView((response.body as { project?: unknown })?.project);
    if (response.status !== 200 || !project || project.id !== id || this.snapshot.userId !== owner) {
      throw new Error("Could not save this project. Try again.");
    }
    return project;
  }

  async addAccountProject(origin: string): Promise<AccountProjectChangeResult> {
    const { ACCOUNT_PROJECT_PATHS, accountProjectAddRequestForOrigin } = await import("../../../shared/accountProject");
    const request = accountProjectAddRequestForOrigin(origin);
    if (!request) return { ok: false, code: "invalid_repository", message: "That is not a GitHub repository." };
    return await this.changeAccountProject({ path: ACCOUNT_PROJECT_PATHS.root, body: { ...request } });
  }

  /** Takes a project off the account's list, as the desktop's `project.accountRemove`. */
  async removeAccountProject(projectId: string, confirmHostedDeletion = false): Promise<AccountProjectChangeResult> {
    const { ACCOUNT_PROJECT_ID_PATTERN, accountProjectRemovePath } = await import("../../../shared/accountProject");
    if (!ACCOUNT_PROJECT_ID_PATTERN.test(projectId)) return { ok: false, code: "not_found", message: "That project is not on your account." };
    return await this.changeAccountProject({ path: accountProjectRemovePath(projectId), body: { confirmHostedDeletion } });
  }

  private async changeAccountProject(request: { path: string; body?: Record<string, unknown> }): Promise<AccountProjectChangeResult> {
    const { coerceAccountProjectView } = await import("../../../shared/accountProject");
    let answer: { status: number; body: unknown };
    try {
      answer = await this.allowedDirectoryRequest({ method: "POST", ...request });
    } catch (error) {
      const code = parseCodedErrorMessage(error).code === "signed_out" ? "signed_out" : "unavailable";
      return { ok: false, code, message: code === "signed_out" ? `Sign in to ${BRAND.NAME} to change your projects.` : `${BRAND.NAME} couldn't reach your account. Try again.` };
    }
    const body = answer.body && typeof answer.body === "object" ? answer.body as Record<string, unknown> : {};
    if (answer.status < 200 || answer.status >= 300) {
      const error = body.error && typeof body.error === "object" ? body.error as Record<string, unknown> : {};
      return {
        ok: false,
        code: typeof error.code === "string" ? error.code : `http_${answer.status}`,
        message: typeof error.message === "string" && error.message.trim() ? error.message : "Your account refused the change.",
      };
    }
    const raw = body.project && typeof body.project === "object" ? body.project as Record<string, unknown> : null;
    const project = raw ? coerceAccountProjectView({ ...raw, removedAt: null, mergedInto: null }) : null;
    if (!project) return { ok: false, code: "bad_answer", message: `Your account sent an answer ${BRAND.NAME} can't read.` };
    return { ok: true, project, created: body.created === true, revived: body.revived === true };
  }

  /**
   * Authenticated transport for DAEX Cloud server routes (`webAccountCloudApi`
   * in `./cloudApi.ts`). Returning transport options rather than calling
   * `createCloudApiClient` here keeps the cloud API contract out of the
   * signed-out entry bundle.
   */
  cloudApiTransport(): CloudApiClientOptions | null {
    const config = this.config;
    if (!config) return null;
    const fetchImpl = this.options.fetchImpl ?? fetch;
    return {
      baseUrl: config.directoryBaseUrl,
      accessToken: async (options) => {
        const startedFor = this.sessionUserId();
        try {
          const token = await this.getAccessToken(options);
          // Another account signed in while the token refreshed: this request belongs to the first one.
          return this.sessionUserId() === startedFor ? token : null;
        } catch (error) {
          // No token: the server answers 401 and the caller says "sign in".
          forwardSignalToSentry("web.cloud_api_token_failed", { message: error instanceof Error ? error.message : String(error) }, "cloud_api_token_failed", "info");
          return null;
        }
      },
      fetch: async (input, init) => {
        const method = (init?.method ?? "GET").toUpperCase();
        const isMutation = method !== "GET";
        if (isMutation) {
          this.invalidateBootstrapCloudSeed();
        }
        const send = (headers: Record<string, string> | undefined) => fetchImpl(input, {
          ...init,
          headers: { ...headers, "x-ade-correlation-id": createAccountDirectoryCorrelationId() },
          credentials: "omit",
          referrerPolicy: "no-referrer",
          cache: "no-store",
          redirect: "error",
        });
        const headers = init?.headers as Record<string, string> | undefined;
        const authHeader = headers?.authorization;
        const bearerToken = typeof authHeader === "string" && authHeader.startsWith("Bearer ") ? authHeader.slice(7).trim() : null;
        // Bind the retry owner to the JWT subject that was actually sent, never the post-await session.
        const sentFor = bearerToken ? jwtSubjectScope(bearerToken) : null;
        try {
          const response = await send(headers);
          if (response.status !== 401 || !headers?.authorization || !sentFor || this.sessionUserId() !== sentFor) return response;
          // The directory refused a token that has not expired here: refresh it once, as the directory reads do.
          const fresh = await this.getAccessToken({ forceRefresh: true }).catch(() => null);
          // Another account signed in meanwhile: its token never carries this account's request.
          if (!fresh || this.sessionUserId() !== sentFor || jwtSubjectScope(fresh) !== sentFor) return response;
          return await send({ ...headers, authorization: `Bearer ${fresh}` });
        } finally {
          // Advance the write epoch again on settlement (success or failure) so
          // any read started while the mutation was in flight is rejected too.
          if (isMutation) {
            this.invalidateBootstrapCloudSeed();
          }
        }
      },
      timeoutMs: CLOUD_REQUEST_TIMEOUT_MS,
    };
  }

  /** A directory call whose path the caller already checked; one retry after a 401. */
  private async allowedDirectoryRequest(request: {
    method: "GET" | "POST" | "PUT" | "DELETE";
    path: string;
    body?: Record<string, unknown>;
  }, options: { timeoutMs?: number } = {}): Promise<{ status: number; body: unknown }> {
    const config = this.config;
    if (!config) throw new Error(encodeCodedErrorMessage("no_directory", "Account sign-in isn't configured for this web client."));
    const signedOut = () => new Error(encodeCodedErrorMessage("signed_out", `Sign in to your ${BRAND.NAME} account.`));
    const sentFor = this.sessionUserId();
    let token: string;
    try {
      token = await this.getAccessToken();
    } catch {
      throw signedOut();
    }
    // getAccessToken can finish with a different account if the person switched during refresh.
    if (request.path === ACCOUNT_DELETE_PATH && (!sentFor || this.sessionUserId() !== sentFor)) throw signedOut();
    const conditionalEligible = request.method === "GET" && request.path === CLOUD_ACCOUNT_PATH;
    const isMutation = request.method !== "GET";
    if (isMutation) {
      this.invalidateBootstrapCloudSeed();
    }
    const requestUrl = `${config.directoryBaseUrl}${request.path}`;
    let deletionTimer: ReturnType<typeof setTimeout> | undefined;
    const send = async (accessToken: string): Promise<{
      response: Response;
      subject: string | null;
      startEpoch: number;
      lookup: ConditionalEtagLookup<unknown> | null;
    }> => {
      const controller = new AbortController();
      const timer = setTimeout(() => controller.abort(), options.timeoutMs ?? DIRECTORY_MUTATION_TIMEOUT_MS);
      const subject = conditionalEligible ? stringValue(decodeJwtPayload(accessToken)?.sub) : null;
      const startEpoch = this.directoryEtagCache.currentEpoch();
      // Capture cached entry before awaiting network so mid-flight LRU eviction
      // cannot turn a 304 Not Modified response into an error.
      const lookup = this.directoryEtagCache.lookup(subject, requestUrl);
      try {
        const response = await (this.options.fetchImpl ?? fetch)(requestUrl, {
          method: request.method,
          headers: {
            accept: "application/json",
            // A cloud call says what this build knows, as the desktop's does (`cloudClientHeaders`).
            ...(request.path.startsWith("/cloud/") ? cloudClientHeaders() : {}),
            ...(request.body ? { "content-type": "application/json" } : {}),
            ...(lookup ? { "if-none-match": lookup.etag } : {}),
            authorization: `Bearer ${accessToken}`,
            "x-ade-correlation-id": createAccountDirectoryCorrelationId(),
          },
          ...(request.body ? { body: JSON.stringify(request.body) } : {}),
          credentials: "omit",
          referrerPolicy: "no-referrer",
          cache: "no-store",
          redirect: "error",
          signal: controller.signal,
        });
        return { response, subject, startEpoch, lookup };
      } finally {
        // The deletion isn't confirmed until we finish reading the response body.
        if (request.path === ACCOUNT_DELETE_PATH) deletionTimer = timer;
        else clearTimeout(timer);
      }
    };
    try {
      let attempt: {
        response: Response;
        subject: string | null;
        startEpoch: number;
        lookup: ConditionalEtagLookup<unknown> | null;
      };
      try {
        attempt = await send(token);
        if (attempt.response.status === 401) {
          clearTimeout(deletionTimer);
          await attempt.response.body?.cancel().catch(() => undefined);
          let refreshed: string;
          try {
            refreshed = await this.getAccessToken({ forceRefresh: true });
          } catch {
            throw signedOut();
          }
          // Another account signed in meanwhile: its token never carries this account's request.
          if (this.sessionUserId() !== sentFor) throw signedOut();
          attempt = await send(refreshed);
        }
      } catch (cause) {
        if (parseCodedErrorMessage(cause).code === "signed_out") throw cause;
        throw new Error(encodeCodedErrorMessage("unavailable", "The account directory could not be reached."), { cause });
      }
      const { response, subject, startEpoch, lookup } = attempt;
      if (response.status === 304 && lookup) {
        await response.body?.cancel().catch(() => undefined);
        return { status: 200, body: this.directoryEtagCache.touch(lookup) };
      }
      let body: unknown;
      try {
        body = await readBoundedAccountDirectoryJson(response);
      } catch (cause) {
        if (request.path === ACCOUNT_DELETE_PATH && isAbortError(cause)) throw cause;
        body = undefined;
        await response.body?.cancel().catch(() => undefined);
      }
      if (response.ok && body !== undefined) {
        this.directoryEtagCache.store(subject, requestUrl, response.headers.get("etag"), body, startEpoch);
      }
      return { status: response.status, body };
    } finally {
      clearTimeout(deletionTimer);
      if (isMutation) {
        this.invalidateBootstrapCloudSeed();
      }
    }
  }

  /**
   * The newest ADE build on each track (`GET /releases/latest`), for "Update &
   * restart" on another machine. A browser cannot read GitHub's release
   * downloads, so the account directory reads them. One read per ten minutes;
   * null for a track never read. Never rejects.
   */
  /** The last `readLatestReleases` answer, without a read. */
  peekLatestReleases(): LatestReleasesResponse {
    return this.latestReleases?.value ?? { stable: null, beta: null };
  }

  async readLatestReleases(): Promise<LatestReleasesResponse> {
    const empty: LatestReleasesResponse = { stable: null, beta: null };
    const config = this.config;
    if (!config || !browserAccountIsSignedIn(this.snapshot.state)) return this.latestReleases?.value ?? empty;
    if (this.latestReleases && Date.now() - this.latestReleases.atMs < LATEST_RELEASES_REUSE_MS) return this.latestReleases.value;
    this.latestReleasesRead ??= (async () => {
      try {
        const token = await this.getAccessToken();
        const controller = new AbortController();
        const timer = setTimeout(() => controller.abort(), DIRECTORY_MUTATION_TIMEOUT_MS);
        try {
          const response = await (this.options.fetchImpl ?? fetch)(`${config.directoryBaseUrl}${LATEST_RELEASES_PATH}`, {
            method: "GET",
            headers: { accept: "application/json", authorization: `Bearer ${token}` },
            credentials: "omit",
            referrerPolicy: "no-referrer",
            cache: "no-store",
            redirect: "error",
            signal: controller.signal,
          });
          if (response.status === 410 || response.headers.get("x-daex-update-revoked") === "1") {
            const blocked: LatestReleasesResponse = { stable: null, beta: null, blocked: { stable: true, beta: true } };
            this.latestReleases = { value: blocked, atMs: Date.now() };
            return blocked;
          }
          if (response.status === 503 && response.headers.get("x-daex-update-halted") === "1") {
            const blocked: LatestReleasesResponse = { stable: null, beta: null, blocked: { stable: true, beta: true } };
            this.latestReleases = { value: blocked, atMs: Date.now() };
            return blocked;
          }
          if (!response.ok) {
            forwardSignalToSentry("web.latest_releases_read_failed", { status: response.status }, "latest_releases_read_failed", "info");
            return this.latestReleases?.value ?? empty;
          }
          const body = await response.json().catch(() => null);
          const parsed = parseLatestReleasesPayload(body, this.latestReleases?.value ?? null);
          if (!parsed) {
            forwardSignalToSentry("web.latest_releases_read_failed", { status: response.status, reason: "unreadable" }, "latest_releases_read_failed", "info");
            return this.latestReleases?.value ?? empty;
          }
          this.latestReleases = { value: parsed, atMs: Date.now() };
          return parsed;
        } finally {
          clearTimeout(timer);
        }
      } catch (error) {
        forwardSignalToSentry("web.latest_releases_read_failed", { message: error instanceof Error ? error.message : String(error) }, "latest_releases_read_failed", "info");
        return this.latestReleases?.value ?? empty;
      } finally {
        this.latestReleasesRead = null;
      }
    })();
    return await this.latestReleasesRead;
  }

  private latestReleases: { value: LatestReleasesResponse; atMs: number } | null = null;
  private latestReleasesRead: Promise<LatestReleasesResponse> | null = null;

  /**
   * The account's project list, read from the account directory (S14). The
   * hosted client has no brain, so it reads the directory itself: the whole
   * list once, then only the changes (`since` the last cursor), merged here.
   * Removed and merged rows are kept as `retired`, so a link that names one
   * is followed or told. One read per call; the caller decides when.
   * A failed read answers with the last list; `requireFresh` throws instead.
   */
  async readAccountProjects(options?: { requireFresh?: boolean }): Promise<AccountProjectListResult> {
    const config = this.config;
    const userId = this.snapshot.userId;
    if (!config || !userId || !browserAccountIsSignedIn(this.snapshot.state)) return { state: "signed_out", projects: [] };
    let token: string;
    try {
      token = await this.getAccessToken();
    } catch {
      return { state: "signed_out", projects: [] };
    }
    const { ACCOUNT_PROJECT_LIST_MAX_BYTES, ACCOUNT_PROJECT_PATHS, coerceAccountProjectListResult } = await import("../../../shared/accountProject");
    const cached = () => this.cachedAccountProjects(userId, coerceAccountProjectListResult);
    const failed = () => {
      if (options?.requireFresh) throw new Error("Could not read your projects.");
      return cached();
    };
    const cache = this.accountProjects?.userId === userId ? this.accountProjects : null;
    const path = `${ACCOUNT_PROJECT_PATHS.root}?hosted=1${cache ? `&since=${cache.cursor}` : ""}`;
    const send = async (accessToken: string): Promise<Response> => {
      const controller = new AbortController();
      const timer = setTimeout(() => controller.abort(), DIRECTORY_MUTATION_TIMEOUT_MS);
      try {
        return await (this.options.fetchImpl ?? fetch)(`${config.directoryBaseUrl}${path}`, {
          method: "GET",
          headers: {
            accept: "application/json",
            authorization: `Bearer ${accessToken}`,
            "x-ade-correlation-id": createAccountDirectoryCorrelationId(),
          },
          credentials: "omit",
          referrerPolicy: "no-referrer",
          cache: "no-store",
          redirect: "error",
          signal: controller.signal,
        });
      } finally {
        clearTimeout(timer);
      }
    };
    let body: unknown;
    try {
      let response = await send(token);
      if (response.status === 401) {
        await response.body?.cancel().catch(() => undefined);
        response = await send(await this.getAccessToken({ forceRefresh: true }));
      }
      if (!response.ok) {
        await response.body?.cancel().catch(() => undefined);
        return response.status === 401 ? { state: "signed_out", projects: [] } : failed();
      }
      body = await readBoundedAccountDirectoryJson(response, ACCOUNT_PROJECT_LIST_MAX_BYTES);
    } catch {
      return failed();
    }
    if (this.snapshot.userId !== userId) return { state: "not_loaded", projects: [] };
    const answer = body && typeof body === "object" ? body as Record<string, unknown> : null;
    if (!answer || typeof answer.cursor !== "number" || !Array.isArray(answer.projects)) return failed();
    const rows = answer.reset === true || !cache ? new Map<string, Record<string, unknown>>() : new Map(cache.rows);
    for (const row of answer.projects) {
      if (row && typeof row === "object" && typeof (row as Record<string, unknown>).id === "string") {
        rows.set((row as Record<string, unknown>).id as string, row as Record<string, unknown>);
      }
    }
    const cursorMoved = cache?.cursor !== answer.cursor;
    this.accountProjects = { userId, cursor: answer.cursor, rows };
    if (cursorMoved) this.projectChangeWatch.listChanged();
    return cached();
  }

  private accountProjects: { userId: string; cursor: number; rows: Map<string, Record<string, unknown>> } | null = null;

  /** The merged list as the last read left it; `not_loaded` before the first read. */
  private cachedAccountProjects(
    userId: string,
    coerce: (value: unknown) => AccountProjectListResult,
  ): AccountProjectListResult {
    const cache = this.accountProjects?.userId === userId ? this.accountProjects : null;
    if (!cache) return { state: "not_loaded", projects: [] };
    const all = [...cache.rows.values()];
    const live = all.filter((row) => row.removedAt == null && row.mergedInto == null);
    const retired = all
      .filter((row) => row.removedAt != null || row.mergedInto != null)
      .map((row) => ({
        id: row.id,
        name: row.name,
        mergedInto: typeof row.mergedInto === "string" ? row.mergedInto : null,
        removedAt: typeof row.removedAt === "number" ? row.removedAt : null,
      }));
    return coerce({ state: "ready", cursor: cache.cursor, projects: live, retired });
  }

  async removeMachine(machineKeyValue: string): Promise<AdeAccountMachineRemovalResult> {
    const config = this.config;
    const machineKey = machineKeyValue.trim();
    if (!config || !machineKey) throw new Error("A machine is required.");
    const accessToken = await this.getAccessToken();
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), DIRECTORY_MUTATION_TIMEOUT_MS);
    const correlationId = createAccountDirectoryCorrelationId();
    try {
      const response = await (this.options.fetchImpl ?? fetch)(
        `${config.directoryBaseUrl}/account/machines/${encodeURIComponent(machineKey)}`,
        {
          method: "DELETE",
          headers: {
            accept: "application/json",
            authorization: `Bearer ${accessToken}`,
            "x-ade-correlation-id": correlationId,
          },
          credentials: "omit",
          referrerPolicy: "no-referrer",
          cache: "no-store",
          redirect: "error",
          signal: controller.signal,
        },
      );
      if (response.status === 401 || response.status === 403) {
        await this.expireSession();
        throw new Error(`${BRAND.NAME} account session expired.`);
      }
      if (response.status === 409) {
        throw new Error(await cloudComputerRefusalOr(response, `Couldn't remove that machine (409).`));
      }
      if (!response.ok) {
        let payload: unknown = null;
        try {
          payload = await readBoundedAccountDirectoryJson(response);
        } catch {
          // Preserve the local row when the directory does not prove that the
          // account-side removal completed.
        }
        if (isConfirmedActivityPurgeFailure(payload)) {
          // The directory row is gone, but Activity still needs a retry. This
          // is the only non-2xx response that authorizes local cleanup.
          const removedMachine = this.snapshot.machines.find((machine) => machine.machineKey === machineKey) ?? null;
          this.snapshot = {
            ...this.snapshot,
            machines: this.snapshot.machines.filter((machine) => machine.machineKey !== machineKey),
            removed: [
              { machineKey, deviceId: removedMachine?.deviceId ?? null, revokedAt: Date.now() },
              ...(this.snapshot.removed ?? []).filter((entry) => entry.machineKey !== machineKey),
            ],
          };
          throw new Error(ACTIVITY_PURGE_FAILED_MESSAGE);
        }
        throw new Error(`Couldn't remove that machine (${response.status}).`);
      }
      await response.body?.cancel().catch(() => undefined);
      const removedMachine = this.snapshot.machines.find((machine) => machine.machineKey === machineKey) ?? null;
      this.snapshot = {
        ...this.snapshot,
        machines: this.snapshot.machines.filter((machine) => machine.machineKey !== machineKey),
        removed: [
          { machineKey, deviceId: removedMachine?.deviceId ?? null, revokedAt: Date.now() },
          ...(this.snapshot.removed ?? []).filter((entry) => entry.machineKey !== machineKey),
        ],
      };
      return { ok: true, machineKey };
    } catch (cause) {
      if (isAbortError(cause) || controller.signal.aborted) {
        const timeout = new Error(REMOVAL_TIMEOUT_MESSAGE);
        if (controller.signal.aborted) {
          reportPersistenceFailure("web_machine_remove", "timeout");
          // The cloud box action must respect the same reporting budget.
          markReportedToSentry(timeout);
        }
        throw timeout;
      }
      throw cause;
    } finally {
      clearTimeout(timer);
    }
  }

  /**
   * "Forget" (`POST …/forget`) and "Show again" (`DELETE …/forget`): one
   * account call each. Forget hides the machine on every device; it stays
   * signed in.
   */
  async forgetMachine(machineKeyValue: string): Promise<AdeAccountMachineForgetResult> {
    const machineKey = machineKeyValue.trim();
    const response = await this.sendForgetRequest(machineKey, "POST");
    let payload: unknown = null;
    try {
      payload = await readBoundedAccountDirectoryJson(response);
    } catch {
      payload = null;
    }
    const forgottenAt = payload && typeof payload === "object"
      && typeof (payload as Record<string, unknown>).forgottenAt === "number"
      ? (payload as Record<string, number>).forgottenAt
      : Date.now();
    const removed = this.snapshot.machines.find((machine) => machine.machineKey === machineKey) ?? null;
    this.snapshot = {
      ...this.snapshot,
      machines: this.snapshot.machines.filter((machine) => machine.machineKey !== machineKey),
      forgotten: [
        { machineKey, name: removed ? removed.customName ?? removed.name ?? null : null, forgottenAt },
        ...(this.snapshot.forgotten ?? []).filter((entry) => entry.machineKey !== machineKey),
      ],
    };
    return { ok: true, machineKey, forgottenAt };
  }

  async unforgetMachine(machineKeyValue: string): Promise<AdeAccountMachineUnforgetResult> {
    const machineKey = machineKeyValue.trim();
    const response = await this.sendForgetRequest(machineKey, "DELETE");
    await response.body?.cancel().catch(() => undefined);
    this.snapshot = {
      ...this.snapshot,
      forgotten: (this.snapshot.forgotten ?? []).filter((entry) => entry.machineKey !== machineKey),
    };
    return { ok: true, machineKey };
  }

  private async sendForgetRequest(machineKey: string, method: "POST" | "DELETE"): Promise<Response> {
    const config = this.config;
    if (!config || !machineKey) throw new Error("A machine is required.");
    const accessToken = await this.getAccessToken();
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), DIRECTORY_MUTATION_TIMEOUT_MS);
    try {
      const response = await (this.options.fetchImpl ?? fetch)(
        `${config.directoryBaseUrl}/account/machines/${encodeURIComponent(machineKey)}/forget`,
        {
          method,
          headers: {
            accept: "application/json",
            authorization: `Bearer ${accessToken}`,
            "x-ade-correlation-id": createAccountDirectoryCorrelationId(),
          },
          credentials: "omit",
          referrerPolicy: "no-referrer",
          cache: "no-store",
          redirect: "error",
          signal: controller.signal,
        },
      );
      if (response.status === 401 || response.status === 403) {
        await this.expireSession();
        throw new Error(`${BRAND.NAME} account session expired.`);
      }
      if (response.status === 409) {
        throw new Error(await cloudComputerRefusalOr(response, `Couldn't forget that machine (409).`));
      }
      if (response.status === 404 && method === "POST") {
        await response.body?.cancel().catch(() => undefined);
        throw new Error(`That computer is no longer in your ${BRAND.NAME} account.`);
      }
      if (response.status === 502 && method === "POST") {
        // The machine is hidden; only clearing its Activity failed. Forget is
        // done (a later Forget retries the cleanup), so the caller reads the body.
        const parsed: unknown = await response.clone().json().catch(() => null);
        if (isRecord(parsed) && parsed.machineForgotten === true) return response;
      }
      if (!response.ok) {
        await response.body?.cancel().catch(() => undefined);
        throw new Error(method === "POST"
          ? `Couldn't forget that machine (${response.status}).`
          : `Couldn't show that machine again (${response.status}).`);
      }
      return response;
    } catch (cause) {
      if (isAbortError(cause) || controller.signal.aborted) {
        throw new Error("The account directory didn't answer in time. Refresh Your computers and try again.");
      }
      throw cause;
    } finally {
      clearTimeout(timer);
    }
  }

  async renameMachine(
    machineKeyValue: string,
    customNameValue: string | null,
  ): Promise<AdeAccountMachine> {
    const config = this.config;
    const machineKey = machineKeyValue.trim();
    const customName = customNameValue?.trim() || null;
    if (!config || !machineKey) throw new Error("A machine is required.");
    if (customName && customName.length > 80) {
      throw new Error("Machine name must be 80 characters or fewer.");
    }
    const accessToken = await this.getAccessToken();
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), DIRECTORY_MUTATION_TIMEOUT_MS);
    const correlationId = createAccountDirectoryCorrelationId();
    try {
      const response = await (this.options.fetchImpl ?? fetch)(
        `${config.directoryBaseUrl}/account/machines/${encodeURIComponent(machineKey)}`,
        {
          method: "PATCH",
          headers: {
            accept: "application/json",
            authorization: `Bearer ${accessToken}`,
            "content-type": "application/json",
            "x-ade-correlation-id": correlationId,
          },
          body: JSON.stringify({ customName }),
          credentials: "omit",
          referrerPolicy: "no-referrer",
          cache: "no-store",
          redirect: "error",
          signal: controller.signal,
        },
      );
      if (response.status === 401 || response.status === 403) {
        await this.expireSession();
        throw new Error(`${BRAND.NAME} account session expired.`);
      }
      if (!response.ok) throw new Error(`Couldn't rename that machine (${response.status}).`);
      const machine = parseAccountMachine(
        await readBoundedAccountDirectoryJson(response),
      );
      if (!machine) throw new Error("The machine directory returned unreadable data.");
      this.snapshot = {
        ...this.snapshot,
        machines: this.snapshot.machines.map((entry) =>
          entry.machineKey === machine.machineKey ? machine : entry
        ),
      };
      return machine;
    } finally {
      clearTimeout(timer);
    }
  }

  private async expireSession(
    message = `Your ${BRAND.NAME} account session expired. Sign in again.`,
  ): Promise<void> {
    this.session = null;
    this.sessionGeneration += 1;
    this.refreshPromise = null;
    this.clearSessionCaches();
    this.snapshot = {
      state: "auth_expired",
      userId: null,
      email: null,
      name: null,
      imageUrl: null,
      expiresAt: null,
      machines: [],
      relayBaseUrls: this.snapshot.relayBaseUrls,
      message,
    };
    await this.clearPersistedSessionBestEffort();
  }

  private async clearPersistedSessionBestEffort(): Promise<void> {
    try {
      await this.sessionStore.clear();
    } catch {
      // IndexedDB can be unavailable (for example in private browsing). The
      // in-memory sign-out remains authoritative for this browser session.
    }
  }

  /** Every pending-stash key currently in storage, newest-first order unspecified. */
  private pendingOAuthKeys(): string[] {
    const store = this.storage;
    if (typeof store.key !== "function" || typeof store.length !== "number") return [];
    const prefix = `${OAUTH_PENDING_KEY}:`;
    const keys: string[] = [];
    for (let index = 0; index < store.length; index += 1) {
      const key = store.key(index);
      if (key?.startsWith(prefix)) keys.push(key);
    }
    return keys;
  }

  private readPendingOAuth(state: string | null): PendingOAuth | null {
    if (!state) return null;
    return parsePendingOAuth(
      this.storage.getItem(pendingOAuthKeyFor(state)),
      this.options.now?.() ?? Date.now(),
      state,
    );
  }

  private writePendingOAuth(pending: PendingOAuth): void {
    // Sweep stashes whose TTL has run out so an abandoned sign-in does not
    // accumulate in localStorage for the life of the origin.
    const nowMs = this.options.now?.() ?? Date.now();
    for (const key of this.pendingOAuthKeys()) {
      if (!parsePendingOAuth(this.storage.getItem(key), nowMs)) this.storage.removeItem(key);
    }
    this.storage.setItem(pendingOAuthKeyFor(pending.state), JSON.stringify(pending));
  }

  /**
   * Consume exactly one attempt's stash.
   *
   * A no-op when the state is null — an IdP that redirects back with an error
   * and no `state` echo names no attempt, and treating that as "clear
   * everything" wiped the stash of every OTHER tab mid-sign-in, which is the
   * failure the per-state stash exists to prevent.
   */
  private clearPendingOAuthAttempt(state: string | null): void {
    if (!state) return;
    this.storage.removeItem(pendingOAuthKeyFor(state));
  }

  /** The person pressed "Sign out" here and has not signed in since. */
  signedOutByUser(): boolean {
    try {
      return this.storage.getItem(SIGNED_OUT_BY_USER_KEY) != null;
    } catch {
      return false;
    }
  }

  private writeSignedOutByUser(signedOut: boolean): void {
    try {
      if (signedOut) this.storage.setItem(SIGNED_OUT_BY_USER_KEY, "1");
      else this.storage.removeItem(SIGNED_OUT_BY_USER_KEY);
    } catch {
      // Best effort: at worst the next sign-in reuses the browser's session.
    }
  }

  /** Drop every attempt. Sign-out only — never a callback path. */
  private clearAllPendingOAuth(): void {
    for (const key of this.pendingOAuthKeys()) this.storage.removeItem(key);
  }
}
