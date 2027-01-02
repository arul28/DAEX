import { decodeGravityAttribution } from "../../../desktop/src/shared/gravityAttribution";
import { isEmailListBlocked } from "../cloud/blocks";
import { CLERK_USERS_URL } from "../cloud/email";
import type { CloudEnv } from "../cloud/store";
import { logGithubApp } from "../logging";
import type { GithubAppEnv } from "./grants";
import type { GithubAppSignupMeta } from "./contract";
import { GITHUB_APP_AUTH_TICKET_TTL_SEC } from "./contract";
import type { GithubUser } from "./oauth";

const CLERK_BACKEND_API_URL = "https://api.clerk.com/v1";
const CLERK_TIMEOUT_MS = 10_000;

export type ResolveClerkUserResult =
  | { ok: true; userId: string; isNewAccount: boolean }
  | { ok: false; kind: "not_configured" | "no_verified_email" | "two_factor_required" | "account_locked" | "transient"; clerkCreateStatus?: number };

type ClerkRawUser = {
  id?: unknown;
  email_addresses?: unknown;
  external_accounts?: unknown;
  two_factor_enabled?: unknown;
  banned?: unknown;
  locked?: unknown;
};

type ClerkMatchedUser = {
  userId: string;
  twoFactorEnabled: boolean;
  lockedOrBanned: boolean;
};

const SIGNUP_META_SLUG_FIELDS: readonly [keyof Omit<GithubAppSignupMeta, "anonId" | "gravity" | "gravityMeasure">, string][] = [
  ["surface", "daex_signup_surface"],
  ["source", "daex_signup_source"],
  ["entry", "daex_signup_entry"],
  ["campaign", "daex_signup_campaign"],
  ["utmSource", "daex_signup_utm_source"],
  ["utmMedium", "daex_signup_utm_medium"],
  ["utmCampaign", "daex_signup_utm_campaign"],
  ["promoCode", "daex_signup_code"],
];

function parseMatchedUser(raw: ClerkRawUser): ClerkMatchedUser | null {
  if (typeof raw?.id !== "string" || !raw.id.trim()) return null;
  return {
    userId: raw.id.trim(),
    twoFactorEnabled: raw.two_factor_enabled === true,
    lockedOrBanned: raw.banned === true || raw.locked === true,
  };
}

function gateMatchedUser(matched: ClerkMatchedUser): ResolveClerkUserResult {
  if (matched.lockedOrBanned) return { ok: false, kind: "account_locked" };
  if (matched.twoFactorEnabled) return { ok: false, kind: "two_factor_required" };
  return { ok: true, userId: matched.userId, isNewAccount: false };
}

function clerkHasVerifiedEmail(user: ClerkRawUser, targetEmails: ReadonlySet<string>): boolean {
  if (!Array.isArray(user.email_addresses)) return false;
  for (const entry of user.email_addresses) {
    if (!entry || typeof entry !== "object") continue;
    const rec = entry as Record<string, unknown>;
    const addr = typeof rec.email_address === "string" ? rec.email_address.trim().toLowerCase() : "";
    const verification = rec.verification && typeof rec.verification === "object"
      ? (rec.verification as Record<string, unknown>).status
      : null;
    if (addr && targetEmails.has(addr) && verification === "verified") return true;
  }
  return false;
}

function clerkHasVerifiedGithubId(user: ClerkRawUser, githubUserId: number): boolean {
  if (!Array.isArray(user.external_accounts)) return false;
  for (const entry of user.external_accounts) {
    if (!entry || typeof entry !== "object") continue;
    const rec = entry as Record<string, unknown>;
    const provider = typeof rec.provider === "string" ? rec.provider.toLowerCase() : "";
    if (provider !== "oauth_github" && provider !== "github") continue;
    const verification = rec.verification && typeof rec.verification === "object"
      ? (rec.verification as Record<string, unknown>).status
      : null;
    if (verification !== "verified") continue;
    const rawId = rec.provider_user_id ?? rec.external_id;
    const parsed = typeof rawId === "number" ? rawId : typeof rawId === "string" ? Number(rawId) : NaN;
    if (Number.isSafeInteger(parsed) && parsed === githubUserId) return true;
  }
  return false;
}

function splitName(fullName: string | null | undefined): { firstName?: string; lastName?: string } {
  const trimmed = fullName?.trim();
  if (!trimmed) return {};
  const parts = trimmed.split(/\s+/);
  if (parts.length === 1) return { firstName: parts[0].slice(0, 64) };
  return {
    firstName: parts[0].slice(0, 64),
    lastName: parts.slice(1).join(" ").slice(0, 64),
  };
}

const SLUG = /^[a-z0-9_-]{1,64}$/i;
const ANON_ID = /^[A-Za-z0-9._-]{8,128}$/;

export function sanitizeSignupMeta(raw: unknown): GithubAppSignupMeta | null {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return null;
  const record = raw as Record<string, unknown>;
  const out: GithubAppSignupMeta = {};
  for (const [key] of SIGNUP_META_SLUG_FIELDS) {
    const value = record[key];
    if (typeof value === "string" && SLUG.test(value.trim())) {
      out[key] = value.trim();
    }
  }
  if (typeof record.anonId === "string" && ANON_ID.test(record.anonId.trim())) {
    out.anonId = record.anonId.trim();
  }
  if (typeof record.gravity === "string" && decodeGravityAttribution(record.gravity, Date.now())) out.gravity = record.gravity;
  if (record.gravityMeasure === true) out.gravityMeasure = true;
  return Object.keys(out).length > 0 ? out : null;
}

function clerkUnsafeMetadata(meta: GithubAppSignupMeta | null): Record<string, string> | undefined {
  if (!meta) return undefined;
  const out: Record<string, string> = {};
  for (const [key, clerkKey] of SIGNUP_META_SLUG_FIELDS) {
    const value = meta[key];
    if (value) out[clerkKey] = value;
  }
  if (meta.anonId) out.daex_signup_anon_id = meta.anonId;
  // Read by the Clerk webhook (`reportGravitySignup`), which checks both again.
  if (meta.gravity) out.daex_gr = meta.gravity;
  if (meta.gravityMeasure) out.daex_gm = "1";
  return Object.keys(out).length > 0 ? out : undefined;
}

async function readClerkErrorCode(response: Response): Promise<string | undefined> {
  try {
    const body = await response.json() as { errors?: Array<{ code?: unknown }> } | null;
    const code = body?.errors?.[0]?.code;
    return typeof code === "string" ? code.slice(0, 64) : undefined;
  } catch {
    return undefined;
  }
}

/**
 * Fetches one Clerk user by ID, distinguishing 404 (`missing`) from transient
 * outages (`unavailable`) so a Clerk hiccup never causes duplicate account creation.
 */
async function lookupClerkUserById(
  secretKey: string,
  userId: string,
): Promise<{ kind: "found"; user: ClerkMatchedUser; raw: ClerkRawUser } | { kind: "missing" } | { kind: "unavailable" }> {
  let response: Response;
  try {
    response = await fetch(`${CLERK_USERS_URL}/${encodeURIComponent(userId)}`, {
      headers: { accept: "application/json", authorization: `Bearer ${secretKey}` },
      signal: AbortSignal.timeout(CLERK_TIMEOUT_MS),
    });
  } catch {
    return { kind: "unavailable" };
  }
  if (response.status === 404) {
    await response.body?.cancel().catch(() => {});
    return { kind: "missing" };
  }
  if (!response.ok) {
    const code = await readClerkErrorCode(response);
    logGithubApp({ event: "github_app.clerk_read_failed", userId, status: response.status, oauthError: code });
    return { kind: "unavailable" };
  }
  const body = await response.json().catch(() => null) as ClerkRawUser | null;
  const parsed = body ? parseMatchedUser(body) : null;
  return parsed && body ? { kind: "found", user: parsed, raw: body } : { kind: "unavailable" };
}

async function queryClerkUsers(
  secretKey: string,
  params: URLSearchParams,
): Promise<{ ok: true; users: ClerkRawUser[] } | { ok: false }> {
  let response: Response;
  try {
    response = await fetch(`${CLERK_USERS_URL}?${params.toString()}`, {
      headers: { accept: "application/json", authorization: `Bearer ${secretKey}` },
      signal: AbortSignal.timeout(CLERK_TIMEOUT_MS),
    });
  } catch {
    return { ok: false };
  }
  if (!response.ok) {
    const code = await readClerkErrorCode(response);
    logGithubApp({ event: "github_app.clerk_read_failed", userId: "lookup", status: response.status, oauthError: code });
    return { ok: false };
  }
  let payload: unknown;
  try {
    payload = await response.json();
  } catch {
    return { ok: false };
  }
  const users: ClerkRawUser[] = Array.isArray(payload)
    ? payload
    : payload && typeof payload === "object" && Array.isArray((payload as { data?: unknown }).data)
      ? (payload as { data: ClerkRawUser[] }).data
      : [];
  return { ok: true, users };
}

async function findClerkUserByGithubOrEmails(
  secretKey: string,
  emails: readonly string[],
  githubUser: GithubUser,
): Promise<{ ok: true; user: ClerkMatchedUser | null } | { ok: false }> {
  const emailSet = new Set(emails);
  let emailMatchedUser: ClerkMatchedUser | null = null;
  // Query all verified GitHub emails in bounded batches so accounts with >5
  // verified emails still resolve cleanly instead of creating duplicates.
  const boundedEmails = emails.slice(0, 50);
  for (let i = 0; i < boundedEmails.length; i += 10) {
    const chunk = boundedEmails.slice(i, i + 10);
    const params = new URLSearchParams();
    for (const email of chunk) params.append("email_address", email);
    params.set("limit", "20");
    const res = await queryClerkUsers(secretKey, params);
    if (!res.ok) return { ok: false };
    for (const u of res.users) {
      const parsed = parseMatchedUser(u);
      if (parsed && clerkHasVerifiedGithubId(u, githubUser.id)) {
        return { ok: true, user: parsed };
      }
    }
    if (!emailMatchedUser) {
      for (const u of res.users) {
        const parsed = parseMatchedUser(u);
        if (parsed && clerkHasVerifiedEmail(u, emailSet)) {
          emailMatchedUser = parsed;
          break;
        }
      }
    }
  }
  if (emailMatchedUser) return { ok: true, user: emailMatchedUser };
  // Existing Clerk GitHub user who changed their GitHub email and has no App grant yet:
  // search candidate users by GitHub login, accepting ONLY an exact verified numeric GitHub user ID match.
  const login = githubUser.login.trim();
  if (login) {
    const params = new URLSearchParams();
    params.set("query", login);
    params.set("limit", "20");
    const res = await queryClerkUsers(secretKey, params);
    if (!res.ok) return { ok: false };
    for (const u of res.users) {
      const parsed = parseMatchedUser(u);
      if (parsed && clerkHasVerifiedGithubId(u, githubUser.id)) {
        return { ok: true, user: parsed };
      }
    }
  }
  return { ok: true, user: null };
}

/**
 * Resolves the DAEX (Clerk) user for a verified GitHub identity, or creates one:
 * 1. Existing `github_app_grants` row for this `github_user_id` (only falls through on 404).
 * 2. Existing Clerk user holding a verified copy of any of this GitHub user's verified emails.
 * 3. Create a new Clerk user with the primary verified GitHub email + signup attribution metadata.
 * Refuses banned/locked accounts and accounts with 2FA enabled (so 1-step tickets never bypass MFA).
 */
export async function resolveOrCreateClerkUserForGithub(
  env: GithubAppEnv,
  db: D1Database,
  githubUser: GithubUser,
  verifiedEmails: readonly string[],
  emailsReadOk: boolean,
  signupMeta: GithubAppSignupMeta | null,
): Promise<ResolveClerkUserResult> {
  const secretKey = env.CLERK_SECRET_KEY?.trim();
  if (!secretKey) return { ok: false, kind: "not_configured" };

  // Refuse any GitHub account explicitly placed on the DAEX block list before
  // matching, linking, or creating a Clerk account.
  const githubBlocked = await db.prepare(
    "select 1 as one from cloud_blocks where github_user_id = ? limit 1",
  ).bind(githubUser.id).first<{ one: number }>();
  if (githubBlocked) return { ok: false, kind: "account_locked" };

  // 1. Existing DAEX account holding a GitHub App grant for this GitHub user id.
  // Never treat repository access alone as account sign-in permission (the Connect
  // flow lets a user link a different GitHub account for repos): require the matched
  // Clerk account to independently verify this GitHub user id or a verified email.
  const emailSet = new Set(verifiedEmails);
  const existingGrant = await db.prepare(
    "select user_id from github_app_grants where github_user_id = ? order by updated_at desc limit 1",
  ).bind(githubUser.id).first<{ user_id: string }>();
  if (existingGrant?.user_id) {
    const lookup = await lookupClerkUserById(secretKey, existingGrant.user_id);
    if (lookup.kind === "unavailable") return { ok: false, kind: "transient" };
    if (lookup.kind === "found") {
      const identityMatches = clerkHasVerifiedGithubId(lookup.raw, githubUser.id)
        || (emailsReadOk && clerkHasVerifiedEmail(lookup.raw, emailSet));
      if (identityMatches) return gateMatchedUser(lookup.user);
    }
  }

  // If GitHub's `/user/emails` call failed, treat as transient rather than "no_verified_email".
  if (!emailsReadOk) return { ok: false, kind: "transient" };

  // 2. Match existing Clerk user by verified email (auto-link) or verified GitHub external account.
  const byEmail = await findClerkUserByGithubOrEmails(secretKey, verifiedEmails, githubUser);
  if (!byEmail.ok) return { ok: false, kind: "transient" };
  if (byEmail.user) return gateMatchedUser(byEmail.user);

  // 3. Create a brand-new Clerk account using the primary verified GitHub email.
  const primaryEmail = verifiedEmails[0];
  if (!primaryEmail) return { ok: false, kind: "no_verified_email" };

  // Refuse creating brand-new Clerk accounts for blocked domains or blocked email hashes.
  if (await isEmailListBlocked({ ...(env as GithubAppEnv & CloudEnv), DB: db }, verifiedEmails)) {
    return { ok: false, kind: "account_locked" };
  }

  const { firstName, lastName } = splitName(githubUser.name);
  const unsafeMetadata = clerkUnsafeMetadata(signupMeta);
  const createBody: Record<string, unknown> = {
    email_address: [primaryEmail],
    skip_password_requirement: true,
    legal_accepted_at: new Date().toISOString(),
    // Server-trusted marker read by `signupAnalytics.ts` (`signupMethod`), because
    // Backend API user creation leaves `external_accounts` empty.
    private_metadata: { daex_signup_method: "github" },
    ...(firstName ? { first_name: firstName } : {}),
    ...(lastName ? { last_name: lastName } : {}),
    ...(unsafeMetadata ? { unsafe_metadata: unsafeMetadata } : {}),
  };

  let created: Response;
  try {
    created = await fetch(CLERK_USERS_URL, {
      method: "POST",
      headers: {
        accept: "application/json",
        authorization: `Bearer ${secretKey}`,
        "content-type": "application/json",
      },
      body: JSON.stringify(createBody),
      signal: AbortSignal.timeout(CLERK_TIMEOUT_MS),
    });
  } catch {
    return { ok: false, kind: "transient" };
  }
  if (created.status === 422) {
    // Race: another sign-up created the email concurrently — re-check once.
    const code = await readClerkErrorCode(created);
    const retry = await findClerkUserByGithubOrEmails(secretKey, verifiedEmails, githubUser);
    if (retry.ok && retry.user) return gateMatchedUser(retry.user);
    logGithubApp({ event: "github_app.clerk_read_failed", userId: "create", status: 422, oauthError: code });
    return { ok: false, kind: "transient", clerkCreateStatus: 422 };
  }
  if (!created.ok) {
    const code = await readClerkErrorCode(created);
    logGithubApp({ event: "github_app.clerk_read_failed", userId: "create", status: created.status, oauthError: code });
    return { ok: false, kind: "transient", clerkCreateStatus: created.status };
  }
  const body = await created.json().catch(() => null) as { id?: unknown } | null;
  const newUserId = typeof body?.id === "string" && body.id.trim() ? body.id.trim() : null;
  return newUserId ? { ok: true, userId: newUserId, isNewAccount: true } : { ok: false, kind: "transient" };
}

/** Mints a single-use Clerk `sign_in_token` (`strategy: "ticket"`) for `userId`. */
export async function mintClerkSignInTicket(env: GithubAppEnv, userId: string): Promise<string | null> {
  const secretKey = env.CLERK_SECRET_KEY?.trim();
  if (!secretKey) return null;
  try {
    const response = await fetch(`${CLERK_BACKEND_API_URL}/sign_in_tokens`, {
      method: "POST",
      headers: {
        accept: "application/json",
        authorization: `Bearer ${secretKey}`,
        "content-type": "application/json",
      },
      body: JSON.stringify({ user_id: userId, expires_in_seconds: GITHUB_APP_AUTH_TICKET_TTL_SEC }),
      signal: AbortSignal.timeout(CLERK_TIMEOUT_MS),
    });
    if (!response.ok) {
      const code = await readClerkErrorCode(response);
      logGithubApp({ event: "github_app.clerk_read_failed", userId, status: response.status, oauthError: code });
      return null;
    }
    const body = await response.json().catch(() => null) as { token?: unknown } | null;
    return typeof body?.token === "string" && body.token.trim() ? body.token.trim() : null;
  } catch {
    return null;
  }
}
