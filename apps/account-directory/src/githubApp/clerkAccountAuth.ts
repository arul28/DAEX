import { CLERK_USERS_URL, readClerkUser } from "../cloud/email";
import type { GithubAppEnv } from "./grants";
import type { GithubAppSignupMeta } from "./contract";
import { GITHUB_APP_AUTH_TICKET_TTL_SEC } from "./contract";
import type { GithubUser } from "./oauth";

const CLERK_BACKEND_API_URL = "https://api.clerk.com/v1";
const CLERK_TIMEOUT_MS = 10_000;

export type ResolveClerkUserResult =
  | { ok: true; userId: string; isNewAccount: boolean }
  | { ok: false; kind: "not_configured" | "no_verified_email" | "transient" };

type ClerkRawUser = {
  id?: unknown;
  email_addresses?: unknown;
  external_accounts?: unknown;
};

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
  const parts = trimmed.split(/\s+/).filter(Boolean);
  if (parts.length === 0) return {};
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
  const r = raw as Record<string, unknown>;
  const slug = (v: unknown): string | undefined => (typeof v === "string" && SLUG.test(v.trim()) ? v.trim() : undefined);
  const anon = typeof r.anonId === "string" && ANON_ID.test(r.anonId.trim()) ? r.anonId.trim() : undefined;
  const out: GithubAppSignupMeta = {
    ...(slug(r.surface) ? { surface: slug(r.surface) } : {}),
    ...(slug(r.source) ? { source: slug(r.source) } : {}),
    ...(slug(r.entry) ? { entry: slug(r.entry) } : {}),
    ...(slug(r.campaign) ? { campaign: slug(r.campaign) } : {}),
    ...(slug(r.utmSource) ? { utmSource: slug(r.utmSource) } : {}),
    ...(slug(r.utmMedium) ? { utmMedium: slug(r.utmMedium) } : {}),
    ...(slug(r.utmCampaign) ? { utmCampaign: slug(r.utmCampaign) } : {}),
    ...(anon ? { anonId: anon } : {}),
  };
  return Object.keys(out).length > 0 ? out : null;
}

function clerkUnsafeMetadata(meta: GithubAppSignupMeta | null): Record<string, string> | undefined {
  if (!meta) return undefined;
  const out: Record<string, string> = {};
  if (meta.surface) out.daex_signup_surface = meta.surface;
  if (meta.source) out.daex_signup_source = meta.source;
  if (meta.entry) out.daex_signup_entry = meta.entry;
  if (meta.campaign) out.daex_signup_campaign = meta.campaign;
  if (meta.utmSource) out.daex_signup_utm_source = meta.utmSource;
  if (meta.utmMedium) out.daex_signup_utm_medium = meta.utmMedium;
  if (meta.utmCampaign) out.daex_signup_utm_campaign = meta.utmCampaign;
  if (meta.anonId) out.daex_signup_anon_id = meta.anonId;
  return Object.keys(out).length > 0 ? out : undefined;
}

async function findClerkUserByVerifiedEmails(
  secretKey: string,
  emails: readonly string[],
  githubUserId: number,
): Promise<{ ok: true; userId: string | null } | { ok: false }> {
  if (emails.length === 0) return { ok: true, userId: null };
  const params = new URLSearchParams();
  for (const email of emails.slice(0, 5)) params.append("email_address", email);
  params.set("limit", "10");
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
    await response.body?.cancel().catch(() => {});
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
  const emailSet = new Set(emails);
  // Prefer an exact Clerk GitHub external-account match before falling back to verified email.
  for (const u of users) {
    if (typeof u?.id === "string" && u.id.trim() && clerkHasVerifiedGithubId(u, githubUserId)) {
      return { ok: true, userId: u.id.trim() };
    }
  }
  for (const u of users) {
    if (typeof u?.id === "string" && u.id.trim() && clerkHasVerifiedEmail(u, emailSet)) {
      return { ok: true, userId: u.id.trim() };
    }
  }
  return { ok: true, userId: null };
}

/**
 * Resolves the DAEX (Clerk) user for a verified GitHub identity, or creates one:
 * 1. Existing `github_app_grants` row for this `github_user_id` (if its Clerk user still exists).
 * 2. Existing Clerk user holding a verified copy of any of this GitHub user's verified emails
 *    (auto-linking avoids duplicate accounts when a Google/email user later signs in with GitHub).
 * 3. Create a new Clerk user with the primary verified GitHub email + signup attribution metadata.
 */
export async function resolveOrCreateClerkUserForGithub(
  env: GithubAppEnv,
  db: D1Database,
  githubUser: GithubUser,
  verifiedEmails: readonly string[],
  signupMeta: GithubAppSignupMeta | null,
): Promise<ResolveClerkUserResult> {
  const secretKey = env.CLERK_SECRET_KEY?.trim();
  if (!secretKey) return { ok: false, kind: "not_configured" };

  // 1. Existing DAEX account already holding a GitHub App grant for this GitHub user id.
  const existingGrant = await db.prepare(
    "select user_id from github_app_grants where github_user_id = ? order by updated_at desc limit 1",
  ).bind(githubUser.id).first<{ user_id: string }>();
  if (existingGrant?.user_id) {
    const clerkUser = await readClerkUser(env, existingGrant.user_id).catch(() => null);
    if (clerkUser) return { ok: true, userId: existingGrant.user_id, isNewAccount: false };
  }

  // 2. Match existing Clerk user by verified email (auto-link) or verified GitHub external account.
  const byEmail = await findClerkUserByVerifiedEmails(secretKey, verifiedEmails, githubUser.id);
  if (!byEmail.ok) return { ok: false, kind: "transient" };
  if (byEmail.userId) return { ok: true, userId: byEmail.userId, isNewAccount: false };

  // 3. Create a brand-new Clerk account using the primary verified GitHub email.
  const primaryEmail = verifiedEmails[0];
  if (!primaryEmail) return { ok: false, kind: "no_verified_email" };

  const { firstName, lastName } = splitName(githubUser.name);
  const unsafeMetadata = clerkUnsafeMetadata(signupMeta);
  const createBody: Record<string, unknown> = {
    email_address: [primaryEmail],
    skip_password_requirement: true,
    legal_accepted_at: new Date().toISOString(),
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
    await created.body?.cancel().catch(() => {});
    const retry = await findClerkUserByVerifiedEmails(secretKey, verifiedEmails, githubUser.id);
    if (retry.ok && retry.userId) return { ok: true, userId: retry.userId, isNewAccount: false };
    return { ok: false, kind: "transient" };
  }
  if (!created.ok) {
    await created.body?.cancel().catch(() => {});
    return { ok: false, kind: "transient" };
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
      await response.body?.cancel().catch(() => {});
      return null;
    }
    const body = await response.json().catch(() => null) as { token?: unknown } | null;
    return typeof body?.token === "string" && body.token.trim() ? body.token.trim() : null;
  } catch {
    return null;
  }
}
