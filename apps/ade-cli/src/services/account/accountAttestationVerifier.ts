import { createHash } from "node:crypto";
import type { createRemoteJWKSet as CreateRemoteJWKSetFn, JWTPayload } from "jose";
import type { AccountAttestationConfig } from "./sharedAccountAuthService";

type JoseModule = typeof import("jose");

/**
 * Keep Clerk's JWKS cached across long idle/sleep periods (6 hours instead of
 * `jose`'s 10-minute default). Unknown `kid` headers still trigger an on-demand
 * reload past `JWKS_COOLDOWN_MS`, so key rotations are picked up promptly.
 */
const JWKS_CACHE_MAX_AGE_MS = 6 * 60 * 60_000;
const JWKS_COOLDOWN_MS = 30_000;

/**
 * Bounded LRU of already-verified `relayAccountToken` proofs keyed by a SHA-256
 * digest of `(token, issuer, jwksUrl, oauthClientId)`. Avoids repeating RSA
 * verification (and any JWKS check) across rapid reconnects / re-auths while
 * never retaining raw JWT strings in memory.
 */
const MAX_VERIFIED_TOKEN_CACHE = 64;
type CachedVerifiedToken = { userId: string; expiresAtMs: number };
const verifiedTokenCache = new Map<string, CachedVerifiedToken>();

let joseModulePromise: Promise<JoseModule> | null = null;

function loadJose(): Promise<JoseModule> {
  if (!joseModulePromise) {
    // `jose` is bundled via tsup `noExternal` so this dynamic import resolves
    // in-memory without touching `node_modules` (avoiding ADE-BRAIN-9J cold
    // ESM-resolution freezes) while keeping initialization lazy.
    joseModulePromise = import("jose").catch((error) => {
      joseModulePromise = null;
      throw error;
    });
  }
  return joseModulePromise;
}

const remoteJwksByUrl = new Map<string, ReturnType<typeof CreateRemoteJWKSetFn>>();
const VERIFIED_ACCOUNT_ATTESTATION = Symbol("verified-account-attestation");

export type AccountAttestationErrorCode =
  | "account_mismatch"
  | "token_expired"
  | "invalid_token"
  | "verification_unavailable"
  | "configuration_error";

export class AccountAttestationError extends Error {
  readonly code: AccountAttestationErrorCode;

  constructor(code: AccountAttestationErrorCode, message: string, options?: ErrorOptions) {
    super(message, options);
    this.name = "AccountAttestationError";
    this.code = code;
  }
}

function errorCode(error: unknown): string {
  const code = (error as { code?: unknown } | null)?.code;
  return typeof code === "string" ? code : "";
}

function classifyJoseVerificationError(error: unknown): AccountAttestationErrorCode {
  const code = errorCode(error);
  const message = error instanceof Error ? error.message : String(error ?? "");
  if (code === "ERR_JWT_EXPIRED") return "token_expired";
  if (
    code === "ERR_JWKS_TIMEOUT"
    || code === "ERR_JWKS_FETCH_FAILED"
    || code === "ENOTFOUND"
    || code === "ECONNRESET"
    || code === "ECONNREFUSED"
    || code === "ETIMEDOUT"
    || code === "ERR_JWKS_INVALID"
    || (
      code === "ERR_JOSE_GENERIC"
      && /jwks|fetch|http|response|status|json|parse|content-type|200 ok/i.test(message)
    )
    || (error instanceof TypeError && /fetch|network|socket/i.test(message))
  ) {
    return "verification_unavailable";
  }
  return "invalid_token";
}

export type VerifiedAccountAttestation = {
  readonly userId: string;
  /** JWT expiry used only to bound the live Relay socket authorization. */
  readonly expiresAtMs: number;
  readonly [VERIFIED_ACCOUNT_ATTESTATION]: true;
};

function getRemoteJwks(
  rawUrl: string,
  createRemoteJWKSet: typeof CreateRemoteJWKSetFn,
): ReturnType<typeof CreateRemoteJWKSetFn> {
  const url = new URL(rawUrl);
  const cacheKey = url.toString();
  const cached = remoteJwksByUrl.get(cacheKey);
  if (cached) return cached;
  const jwks = createRemoteJWKSet(url, {
    cacheMaxAge: JWKS_CACHE_MAX_AGE_MS,
    cooldownDuration: JWKS_COOLDOWN_MS,
  });
  remoteJwksByUrl.set(cacheKey, jwks);
  return jwks;
}

function tokenCacheKey(token: string, issuer: string, jwksUrl: string, oauthClientId: string): string {
  return createHash("sha256")
    .update(token)
    .update("\0")
    .update(issuer)
    .update("\0")
    .update(jwksUrl)
    .update("\0")
    .update(oauthClientId)
    .digest("base64url");
}

function readCachedVerifiedToken(key: string): CachedVerifiedToken | null {
  const cached = verifiedTokenCache.get(key);
  if (!cached) return null;
  if (Date.now() >= cached.expiresAtMs) {
    verifiedTokenCache.delete(key);
    return null;
  }
  // Refresh LRU order.
  verifiedTokenCache.delete(key);
  verifiedTokenCache.set(key, cached);
  return cached;
}

function writeCachedVerifiedToken(key: string, entry: CachedVerifiedToken): void {
  if (Date.now() >= entry.expiresAtMs) return;
  verifiedTokenCache.delete(key);
  if (verifiedTokenCache.size >= MAX_VERIFIED_TOKEN_CACHE) {
    const oldest = verifiedTokenCache.keys().next().value;
    if (oldest !== undefined) verifiedTokenCache.delete(oldest);
  }
  verifiedTokenCache.set(key, entry);
}

/**
 * Eagerly loads `jose` and warms the Clerk JWKS cache so the first incoming
 * `hello` after brain startup or cloud container wake does not pay a
 * synchronous HTTPS fetch to Clerk on the connect critical path. Never throws.
 */
export async function prewarmClerkAccountAttestationJwks(
  config: Pick<AccountAttestationConfig, "jwksUrl"> | null | undefined,
): Promise<void> {
  const jwksUrl = config?.jwksUrl?.trim() ?? "";
  if (!jwksUrl) return;
  try {
    const { createRemoteJWKSet } = await loadJose();
    const jwks = getRemoteJwks(jwksUrl, createRemoteJWKSet);
    if (!jwks.fresh && !jwks.reloading) {
      await jwks.reload();
    }
  } catch {
    // Best-effort warmup; `verifyClerkAccountAttestation` retries on demand.
  }
}

function audienceIncludes(audience: JWTPayload["aud"], expected: string): boolean {
  return typeof audience === "string"
    ? audience === expected
    : Array.isArray(audience) && audience.includes(expected);
}

function isAllowedCallerToken(payload: JWTPayload, oauthClientId: string): boolean {
  // Clerk native session tokens have no audience. Their azp can be absent,
  // empty, or origin-based, so azp alone must not reject that token shape.
  if (payload.aud === undefined) return true;

  // Daemon OAuth access tokens must be bound to ADE's configured client,
  // either directly through aud or through Clerk's authorized-party claim.
  return audienceIncludes(payload.aud, oauthClientId) || payload.azp === oauthClientId;
}

export async function verifyClerkAccountAttestation(args: {
  token: string;
  expectedUserId: string;
  config: AccountAttestationConfig;
}): Promise<VerifiedAccountAttestation> {
  const token = args.token.trim();
  const expectedUserId = args.expectedUserId.trim();
  const issuer = args.config.issuer.trim();
  const jwksUrl = args.config.jwksUrl.trim();
  const oauthClientId = args.config.oauthClientId.trim();
  if (!token || !expectedUserId) {
    throw new AccountAttestationError("invalid_token", "Account attestation is missing required identity data");
  }
  if (!issuer || !jwksUrl || !oauthClientId) {
    throw new AccountAttestationError("configuration_error", "Clerk account attestation is not configured");
  }

  const cacheKey = tokenCacheKey(token, issuer, jwksUrl, oauthClientId);
  const cached = readCachedVerifiedToken(cacheKey);
  if (cached) {
    if (cached.userId !== expectedUserId) {
      throw new AccountAttestationError(
        "account_mismatch",
        "Account attestation subject does not match this machine owner",
      );
    }
    return Object.freeze({
      userId: cached.userId,
      expiresAtMs: cached.expiresAtMs,
      [VERIFIED_ACCOUNT_ATTESTATION]: true as const,
    });
  }

  let jose: JoseModule;
  try {
    jose = await loadJose();
  } catch (error) {
    throw new AccountAttestationError("verification_unavailable", "Account attestation verifier could not load", {
      cause: error,
    });
  }

  let payload: JWTPayload;
  try {
    const { createRemoteJWKSet, jwtVerify } = jose;
    ({ payload } = await jwtVerify(token, getRemoteJwks(jwksUrl, createRemoteJWKSet), {
      issuer,
      algorithms: ["RS256"],
      clockTolerance: 5,
      requiredClaims: ["sub", "exp"],
    }));
  } catch (error) {
    const code = classifyJoseVerificationError(error);
    throw new AccountAttestationError(code, "Account attestation verification failed", { cause: error });
  }
  const subject = typeof payload.sub === "string" ? payload.sub.trim() : "";
  if (!subject) throw new AccountAttestationError("invalid_token", "Account attestation subject is required");
  if (!isAllowedCallerToken(payload, oauthClientId)) {
    throw new AccountAttestationError("invalid_token", "Account attestation audience is not allowed");
  }
  const expiresAtMs = payload.exp! * 1_000;
  writeCachedVerifiedToken(cacheKey, { userId: subject, expiresAtMs });
  if (subject !== expectedUserId) {
    throw new AccountAttestationError(
      "account_mismatch",
      "Account attestation subject does not match this machine owner",
    );
  }
  return Object.freeze({
    userId: subject,
    expiresAtMs,
    [VERIFIED_ACCOUNT_ATTESTATION]: true as const,
  });
}

export function isVerifiedAccountAttestation(value: unknown): value is VerifiedAccountAttestation {
  return Boolean(
    value
    && typeof value === "object"
    && (value as Partial<VerifiedAccountAttestation>)[VERIFIED_ACCOUNT_ATTESTATION] === true,
  );
}
