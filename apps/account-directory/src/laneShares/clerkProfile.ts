import { logLaneShare } from "../logging";
import { utcDayKey } from "../sinkUtils";
import { normalizeEmail, type ClerkAccountEnv } from "./clerkAccount";
import { LANE_SHARE_HOURLY_CLERK_READS_PER_USER } from "./contract";
import { claimDay, type LaneShareEnv } from "./shareRows";

/**
 * What a join request and a GitHub-bound invite need from Clerk: a name to
 * show the owner, the primary verified address, and the GitHub accounts
 * Clerk VERIFIED for the account (`external_accounts`, provider
 * `oauth_github`). A GitHub login the caller types is never trusted: an invite
 * bound to a GitHub id is claimed only by an account Clerk linked to that id.
 *
 * `null` means Clerk could not be asked; every caller refuses then.
 */

const CLERK_USERS_URL = "https://api.clerk.com/v1/users";
const REQUEST_TIMEOUT_MS = 10_000;
const GITHUB_PROVIDERS = new Set(["oauth_github", "github"]);

export type ClerkProfile = {
  displayName: string | null;
  /** The primary address when it is verified, else the first verified one. Lowercased. */
  email: string | null;
  verifiedEmails: string[];
  /** GitHub user ids (decimal strings) Clerk verified for the account. */
  githubIds: string[];
  /** The login of the first verified GitHub account, for display. */
  githubLogin: string | null;
};

function verified(entry: Record<string, unknown> | null): boolean {
  const verification = entry?.verification && typeof entry.verification === "object"
    ? entry.verification as Record<string, unknown>
    : null;
  return verification?.status === "verified";
}

/** Reads a Clerk user object (API answer or webhook `data`). */
export function clerkProfileOf(user: Record<string, unknown>): ClerkProfile {
  const verifiedEmails: string[] = [];
  let primary: string | null = null;
  for (const raw of Array.isArray(user.email_addresses) ? user.email_addresses as unknown[] : []) {
    const entry = raw && typeof raw === "object" ? raw as Record<string, unknown> : null;
    if (typeof entry?.email_address !== "string" || !verified(entry)) continue;
    const address = normalizeEmail(entry.email_address);
    verifiedEmails.push(address);
    if (entry.id && entry.id === user.primary_email_address_id) primary = address;
  }
  const githubIds: string[] = [];
  let githubLogin: string | null = null;
  for (const raw of Array.isArray(user.external_accounts) ? user.external_accounts as unknown[] : []) {
    const entry = raw && typeof raw === "object" ? raw as Record<string, unknown> : null;
    const provider = typeof entry?.provider === "string" ? entry.provider : "";
    if (!GITHUB_PROVIDERS.has(provider) || !verified(entry)) continue;
    const id = typeof entry?.provider_user_id === "string" ? entry.provider_user_id.trim() : "";
    if (!/^[0-9]{1,20}$/.test(id)) continue;
    githubIds.push(id);
    if (!githubLogin && typeof entry?.username === "string" && entry.username.trim()) githubLogin = entry.username.trim();
  }
  const name = [user.first_name, user.last_name].filter((part): part is string => typeof part === "string" && part.trim() !== "").join(" ");
  const displayName = name || (typeof user.username === "string" && user.username.trim() ? user.username : null) || githubLogin;
  return { displayName, email: primary ?? verifiedEmails[0] ?? null, verifiedEmails, githubIds, githubLogin };
}

export async function clerkProfile(env: ClerkAccountEnv, userId: string): Promise<ClerkProfile | null> {
  const secretKey = env.CLERK_SECRET_KEY?.trim();
  if (!secretKey) return null;
  try {
    const response = await fetch(`${CLERK_USERS_URL}/${encodeURIComponent(userId)}`, {
      headers: { authorization: `Bearer ${secretKey}`, accept: "application/json" },
      signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
    });
    if (!response.ok) return null;
    const user = await response.json() as Record<string, unknown>;
    if (user.id !== userId) return null;
    return clerkProfileOf(user);
  } catch {
    return null;
  }
}

/** One account's Clerk reads in one UTC hour (the same budget as `budgetedClerkAccount`). */
const clerkSubject = (userId: string, now: number) => `clerk:${new Date(now).toISOString().slice(11, 13)}:${userId}`;

/** `clerkProfile` behind the per-account hourly Clerk budget. Pass `budgetUserId` when looking up another account so the caller pays the budget. */
export async function budgetedClerkProfile(
  env: LaneShareEnv,
  userId: string,
  now: number,
  options: { budgetUserId?: string } = {},
): Promise<ClerkProfile | null | "over_budget"> {
  if (!env.CLERK_SECRET_KEY?.trim()) return null;
  const payer = options.budgetUserId ?? userId;
  if (!(await claimDay(env, utcDayKey(now), clerkSubject(payer, now), LANE_SHARE_HOURLY_CLERK_READS_PER_USER))) {
    logLaneShare({ event: "lane_share.refused", userId: payer, code: "clerk_budget" });
    return "over_budget";
  }
  return clerkProfile(env, userId);
}
