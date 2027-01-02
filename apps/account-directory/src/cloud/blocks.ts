import { ACCOUNT_DELETED_MESSAGE, deletedAccountKey, deletedKeyOf, deletionRecorded, isDeletedAccountKey } from "./deletedAccount";
import { workerKeyedHash } from "./freePlan";
import { clientPrefix48Hash, clientPrefixHash } from "./unverifiedBackstop";
import { sha256Hex } from "../../../worker-common/src/crypto";
import { trustedHttpsOrigin } from "../trustedOrigin";
import { captureCloudSafety, type CloudSafetyExtra, type CloudSafetyStep, type CloudWaitUntil } from "./analytics";
import { lookupClerkUser, sendCloudEmail, type CloudEmailEnv } from "./email";
import { fail } from "./http";
import { compPlanOf, logCloud, planIdOf, reportCloudAbuse, reportCloudFailure, type AccountRow, type CloudDb, type CloudEnv } from "./store";

/**
 * The reads and refusals of ADE Cloud's safety rules (README, "ADE Cloud
 * safety"). The actions (block, unblock, the owner routes) live in
 * `safety.ts`; this file has no provider or Stripe calls, so billing and the
 * free plan can import it.
 *
 * - The block list (`cloud_blocks`): a blocked account gets no `/cloud`
 *   route; a blocked GitHub account or card is refused on any new account.
 * - One card unlocks the free hours on one account (`cloud_free_card_claims`).
 * - The owner's kill switch (`CLOUD_CREATES_PAUSED=1`): no new computers or launches.
 * - Per-account limits on new computers and launches an hour.
 * - Owner alerts: sent at once, one email per event (`cloud_owner_alerts`).
 */

const HOUR_MS = 60 * 60_000;
const DAY_MS = 24 * HOUR_MS;
/** New computers (creates, moves, copies, a launch's or an automation's) one account may make in an hour. */
const CREATES_PER_HOUR = 10;
/** Server launches one account may start in an hour. */
const LAUNCHES_PER_HOUR = 15;

export const ACCOUNT_BLOCKED_MESSAGE = "DAEX Cloud is turned off for this account. Contact DAEX support if you think this is a mistake.";
const CREATES_PAUSED_MESSAGE = "DAEX Cloud isn't making new computers right now. Your computers keep working. Try again later.";
const TOO_MANY_CREATES_MESSAGE = `You made ${CREATES_PER_HOUR} computers in the last hour. Wait a little, then try again.`;
const TOO_MANY_LAUNCHES_MESSAGE = `You started ${LAUNCHES_PER_HOUR} cloud launches in the last hour. Wait a little, then try again.`;

export const accountBlocked = (): Response => fail("account_blocked", ACCOUNT_BLOCKED_MESSAGE, 403);

/* ---- The block list ---- */

/** Whether the account is on the block list, by its ID or its key once deleted: its sign-in token still works for up to an hour then. One indexed read. */
export async function isCloudBlocked(env: CloudDb, userId: string): Promise<boolean> {
  const row = await env.DB.prepare("select 1 as one from cloud_blocks where user_id in (?, ?) limit 1")
    .bind(userId, await deletedAccountKey(userId)).first<{ one: number }>();
  return row != null;
}

/** "Not blocked" answers the router keeps per isolate, so a busy client's requests don't each read D1. */
const NOT_BLOCKED_TTL_MS = 30_000;
const NOT_BLOCKED_MAX = 10_000;
const notBlockedUntil = new Map<string, number>();

/** `cloud_settings` key storing JSON array of blocked email domains (lowercase hostnames). */
export const BLOCKED_EMAIL_DOMAINS_KEY = "blocked_email_domains";
/** Domains blocked by default before any owner override row is written in `cloud_settings`. */
export const DEFAULT_BLOCKED_EMAIL_DOMAINS = ["dzapi.top"] as const;
const EMAIL_DOMAIN_RE = /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?(?:\.[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?)+$/;

/** Normalizes a domain (or `*@domain` / `@domain`) to a lowercase hostname, or null if invalid. */
export function normalizeEmailDomain(raw: unknown): string | null {
  if (typeof raw !== "string") return null;
  const cleaned = raw.trim().toLowerCase().replace(/^\*@|^@/, "").replace(/\.+$/, "");
  if (!cleaned || cleaned.length > 253 || !EMAIL_DOMAIN_RE.test(cleaned)) return null;
  return cleaned;
}

/** Extracts the lowercase domain of an email address, or null if malformed. */
export function emailDomainOf(email: string | null | undefined): string | null {
  if (!email) return null;
  const at = email.lastIndexOf("@");
  if (at <= 0 || at >= email.length - 1) return null;
  return normalizeEmailDomain(email.slice(at + 1));
}

/** True when `domain` matches any blocked domain or is a subdomain of one. */
export function isDomainBlocked(domain: string | null | undefined, blocked: ReadonlySet<string>): boolean {
  if (!domain || blocked.size === 0) return false;
  for (const entry of blocked) {
    if (domain === entry || domain.endsWith(`.${entry}`)) return true;
  }
  return false;
}

type DomainCache = { domains: Set<string>; explicit: boolean; until: number };
const blockedDomainsCache = new WeakMap<D1Database, DomainCache>();

/** Reads blocked email domains from `cloud_settings` (cached 30s per DB handle); falls back to `DEFAULT_BLOCKED_EMAIL_DOMAINS` when unset. */
export async function readBlockedEmailDomains(env: CloudDb): Promise<{ domains: Set<string>; explicit: boolean }> {
  const now = Date.now();
  const cached = blockedDomainsCache.get(env.DB);
  if (cached && cached.until > now) return { domains: cached.domains, explicit: cached.explicit };
  const row = await env.DB.prepare("select value from cloud_settings where key = ?")
    .bind(BLOCKED_EMAIL_DOMAINS_KEY).first<{ value: string }>();
  let list: string[];
  let explicit = false;
  if (row?.value != null) {
    explicit = true;
    try {
      const parsed = JSON.parse(row.value) as unknown;
      if (!Array.isArray(parsed)) throw new Error("not an array");
      list = parsed.map(normalizeEmailDomain).filter((d): d is string => d !== null);
    } catch (error) {
      reportCloudFailure("cloud.blocked_email_domains_unreadable", { message: error instanceof Error ? error.message : "unknown" });
      list = [...DEFAULT_BLOCKED_EMAIL_DOMAINS];
    }
  } else {
    list = [...DEFAULT_BLOCKED_EMAIL_DOMAINS];
  }
  const domains = new Set(list);
  blockedDomainsCache.set(env.DB, { domains, explicit, until: now + NOT_BLOCKED_TTL_MS });
  return { domains, explicit };
}

/** Adds or removes one blocked email domain in `cloud_settings` using optimistic CAS so concurrent updates never clobber each other. */
export async function setBlockedEmailDomain(env: CloudDb, rawDomain: string, blocked: boolean, now: number): Promise<{ domain: string; domains: string[]; changed: boolean } | null> {
  const domain = normalizeEmailDomain(rawDomain);
  if (!domain) return null;
  for (let attempt = 0; attempt < 5; attempt += 1) {
    blockedDomainsCache.delete(env.DB);
    const existing = await env.DB.prepare("select value from cloud_settings where key = ?").bind(BLOCKED_EMAIL_DOMAINS_KEY).first<{ value: string }>();
    let currentList: string[];
    if (existing?.value != null) {
      try {
        const parsed = JSON.parse(existing.value) as unknown;
        if (!Array.isArray(parsed)) throw new Error("not an array");
        currentList = parsed.map(normalizeEmailDomain).filter((d): d is string => d !== null);
      } catch (error) {
        reportCloudFailure("cloud.blocked_email_domains_unreadable", { message: error instanceof Error ? error.message : "unknown" });
        currentList = [...DEFAULT_BLOCKED_EMAIL_DOMAINS];
      }
    } else {
      currentList = [...DEFAULT_BLOCKED_EMAIL_DOMAINS];
    }
    const next = new Set(currentList);
    const had = next.has(domain);
    if (blocked) next.add(domain);
    else next.delete(domain);
    const sorted = [...next].sort();
    const serialized = JSON.stringify(sorted);
    let written = false;
    if (existing?.value == null) {
      const inserted = await env.DB.prepare("insert or ignore into cloud_settings (key, value, updated_at) values (?, ?, ?)")
        .bind(BLOCKED_EMAIL_DOMAINS_KEY, serialized, now).run();
      written = (inserted.meta?.changes ?? 0) === 1;
    } else {
      const updated = await env.DB.prepare("update cloud_settings set value = ?, updated_at = ? where key = ? and value = ?")
        .bind(serialized, now, BLOCKED_EMAIL_DOMAINS_KEY, existing.value).run();
      written = (updated.meta?.changes ?? 0) === 1;
    }
    if (!written) continue;
    blockedDomainsCache.set(env.DB, { domains: new Set(sorted), explicit: true, until: now + NOT_BLOCKED_TTL_MS });
    notBlockedUntil.clear();
    return { domain, domains: sorted, changed: blocked ? !had : had };
  }
  throw new Error("blocked_email_domains_concurrent_update");
}

export class BlockLookupUnavailable extends Error {
  constructor() {
    super("Account verification is temporarily unavailable.");
  }
}

const emailHashes = new Map<string, { hash: string; hashes: string[]; domains: string[]; until: number }>();

/** Canonicalizes Gmail/Googlemail addresses (strips `+tag` and local-part dots) so banned Gmail accounts cannot evade blocks via alias tricks. */
export function canonicalGmailOf(email: string): string | null {
  const lower = email.trim().toLowerCase();
  const at = lower.lastIndexOf("@");
  if (at <= 0) return null;
  let local = lower.slice(0, at);
  let domain = lower.slice(at + 1);
  if (domain === "googlemail.com") domain = "gmail.com";
  if (domain !== "gmail.com") return null;
  const plus = local.indexOf("+");
  if (plus > 0) local = local.slice(0, plus);
  local = local.replace(/\./g, "");
  return local ? `${local}@gmail.com` : null;
}

/** The account's primary email hash (canonical for Gmail), all verified exact + canonical email hashes + domains, and whether Clerk has no such account. */
export async function blockEmailOf(env: CloudEnv, userId: string): Promise<{ hash: string | null; hashes: string[]; domains: string[]; missing: boolean }> {
  if (isDeletedAccountKey(userId)) return { hash: null, hashes: [], domains: [], missing: true };
  if (!env.CLERK_SECRET_KEY?.trim()) return { hash: null, hashes: [], domains: [], missing: false };
  const cached = emailHashes.get(userId);
  if (cached && cached.until > Date.now()) return { hash: cached.hash, hashes: cached.hashes, domains: cached.domains, missing: false };
  let lookup;
  try {
    lookup = await lookupClerkUser(env, userId);
  } catch {
    throw new BlockLookupUnavailable();
  }
  if (lookup.kind === "unavailable") throw new BlockLookupUnavailable();
  const primary = lookup.kind === "found" ? lookup.user.email?.trim().toLowerCase() ?? null : null;
  const allEmails = lookup.kind === "found"
    ? [...new Set([primary, ...lookup.user.emails.map((e) => e.trim().toLowerCase())].filter((e): e is string => Boolean(e)))]
    : [];
  if (allEmails.length === 0) return { hash: null, hashes: [], domains: [], missing: lookup.kind === "missing" };
  const primaryCanonical = canonicalGmailOf(allEmails[0]!) ?? allEmails[0]!;
  const hashInputs = [...new Set([
    primaryCanonical,
    ...allEmails.flatMap((addr) => {
      const canonical = canonicalGmailOf(addr);
      return canonical && canonical !== addr ? [canonical, addr] : [addr];
    }),
  ])];
  const hashes = await Promise.all(hashInputs.map((addr) => workerKeyedHash(env, "ade-cloud-block-email-v1", addr)));
  const domains = [...new Set(allEmails.map(emailDomainOf).filter((d): d is string => d !== null))];
  const primaryHash = hashes[0]!;
  if (emailHashes.size >= NOT_BLOCKED_MAX) emailHashes.clear();
  emailHashes.set(userId, { hash: primaryHash, hashes, domains, until: Date.now() + NOT_BLOCKED_TTL_MS });
  return { hash: primaryHash, hashes, domains, missing: false };
}

export const blockEmailHash = async (env: CloudEnv, userId: string): Promise<string | null> => (await blockEmailOf(env, userId)).hash;

/**
 * Checks the D1 Clerk account cache (`lane_share_clerk_cache`, populated by webhooks) for any
 * blocked domain — zero Clerk API calls. Skips active paid subscribers so a runtime domain rule
 * never traps a paying customer in a renewing subscription without canceling it first.
 */
async function cachedEmailDomainBlocked(env: CloudDb, userId: string, blocked: ReadonlySet<string>): Promise<boolean> {
  if (blocked.size === 0) return false;
  try {
    const row = await env.DB.prepare(`
      select c.verified_emails_json
      from lane_share_clerk_cache c
      where c.user_id = ?1
        and not exists (
          select 1 from cloud_accounts a
          where a.user_id = ?1 and a.stripe_subscription_id is not null
        )
    `).bind(userId).first<{ verified_emails_json: string | null }>();
    if (!row?.verified_emails_json) return false;
    const parsed = JSON.parse(row.verified_emails_json) as unknown;
    return Array.isArray(parsed) && parsed.some((entry) => typeof entry === "string" && isDomainBlocked(emailDomainOf(entry), blocked));
  } catch (error) {
    const message = error instanceof Error ? error.message : "unknown";
    if (!/no such table/i.test(message)) {
      reportCloudFailure("cloud.blocked_email_domain_cache_failed", { userId, message });
    }
    return false;
  }
}

/**
 * Checks whether the request's IP prefix (`/64` or VPS `/48`) matches an
 * explicit owner IP block recorded in the last 7 days (excluding automatic
 * `blocked_email_domain%` soft-holds).
 */
export async function isRequestIpBlocked(env: CloudEnv, request: Request): Promise<boolean> {
  const [hash, hash48] = await Promise.all([clientPrefixHash(env, request), clientPrefix48Hash(env, request)]);
  // A shared network is a temporary signal. The identity block itself persists.
  // Checking `/48` alongside `/64` only matches rows explicitly recorded for a blocked VPS/datacenter ASN.
  // Automatic `blocked_email_domain%` IP prefixes soft-hold unverified accounts in `unverifiedBackstop.ts`
  // rather than hard-blocking paid or verified users who may share a NAT/VPN IP.
  const since = Date.now() - 7 * DAY_MS;
  if (hash && hash48 && hash48 !== hash) {
    return !!await env.DB.prepare("select 1 from cloud_blocks where ip_prefix_hash in (?, ?) and reason not like 'blocked_email_domain%' and created_at > ? limit 1")
      .bind(hash, hash48, since).first();
  }
  if (hash) {
    return !!await env.DB.prepare("select 1 from cloud_blocks where ip_prefix_hash = ? and reason not like 'blocked_email_domain%' and created_at > ? limit 1")
      .bind(hash, since).first();
  }
  return false;
}

/**
 * Checks a caller-supplied list of verified email addresses directly against
 * blocked email domains and `cloud_blocks.email_hash` (exact + canonical Gmail
 * form), with zero Clerk API round trips. Used before creating a brand-new
 * Clerk user in 1-step GitHub sign-in so blocked identities never create
 * orphan Clerk accounts.
 */
export async function isEmailListBlocked(env: CloudEnv, emails: readonly string[]): Promise<boolean> {
  const cleaned = [...new Set(emails.map((email) => email.trim().toLowerCase()).filter(Boolean))];
  if (cleaned.length === 0) return false;
  const { domains: blockedDomains } = await readBlockedEmailDomains(env);
  if (cleaned.some((email) => isDomainBlocked(emailDomainOf(email), blockedDomains))) return true;
  if (!await env.DB.prepare("select 1 from cloud_blocks where email_hash is not null limit 1").first()) return false;
  const hashInputs = [...new Set(cleaned.flatMap((addr) => {
    const canonical = canonicalGmailOf(addr);
    return canonical && canonical !== addr ? [canonical, addr] : [addr];
  }))];
  const hashes = await Promise.all(hashInputs.map((addr) => workerKeyedHash(env, "ade-cloud-block-email-v1", addr)));
  if (hashes.length === 1) {
    return !!await env.DB.prepare("select 1 from cloud_blocks where email_hash = ? limit 1").bind(hashes[0]).first();
  }
  return !!await env.DB.prepare("select 1 from cloud_blocks where email_hash in (select value from json_each(?)) limit 1")
    .bind(JSON.stringify(hashes)).first();
}

// Never reuse an allow decision for an IP on a different network. Avoid a Clerk
// round trip entirely until the owner has recorded an email block; blocked domains
// are checked against the local D1 Clerk cache with zero Clerk API calls and also
// verified whenever Clerk is already consulted for an email block.
export async function identityBlocked(env: CloudEnv, userId: string, request: Request): Promise<boolean> {
  if (await isRequestIpBlocked(env, request)) return true;
  const { domains: blockedDomains } = await readBlockedEmailDomains(env);
  if (await cachedEmailDomainBlocked(env, userId, blockedDomains)) return true;
  if (!env.CLERK_SECRET_KEY || !await env.DB.prepare("select 1 from cloud_blocks where email_hash is not null limit 1").first()) return false;
  const { hashes, domains } = await blockEmailOf(env, userId);
  if (domains.some((domain) => isDomainBlocked(domain, blockedDomains))) {
    const activeSubscriber = await env.DB.prepare(
      "select 1 from cloud_accounts where user_id = ? and stripe_subscription_id is not null limit 1",
    ).bind(userId).first();
    if (!activeSubscriber) return true;
  }
  if (hashes.length === 0) return false;
  if (hashes.length === 1) {
    return !!await env.DB.prepare("select 1 from cloud_blocks where email_hash = ? limit 1").bind(hashes[0]).first();
  }
  return !!await env.DB.prepare("select 1 from cloud_blocks where email_hash in (select value from json_each(?)) limit 1")
    .bind(JSON.stringify(hashes)).first();
}

export async function isCloudBlockedForRequest(env: CloudEnv, userId: string, request?: Request): Promise<boolean> {
  if (request && await identityBlocked(env, userId, request)) return true;
  const now = Date.now();
  if ((notBlockedUntil.get(userId) ?? 0) > now) return false;
  const blocked = await isCloudBlocked(env, userId);
  if (blocked) {
    notBlockedUntil.delete(userId);
  } else {
    if (notBlockedUntil.size >= NOT_BLOCKED_MAX) notBlockedUntil.clear();
    notBlockedUntil.set(userId, now + NOT_BLOCKED_TTL_MS);
  }
  return blocked;
}

/** Drops the kept "not blocked" answer, after a block in this isolate. */
export function forgetNotBlocked(userId: string): void {
  notBlockedUntil.delete(userId);
  emailHashes.delete(userId);
}

/** SQL that is true when the account in `userIdSql` is not on the block list, for an account select. */
export const notBlockedSql = (userIdSql: string): string => `not exists (select 1 from cloud_blocks where cloud_blocks.user_id = ${userIdSql})`;

/** The accounts of `userIds` on the block list, by their ID or their key once deleted, in one read. */
export async function blockedUsersAmong(env: CloudDb, userIds: Iterable<string>): Promise<Set<string>> {
  const ids = [...new Set(userIds)];
  if (ids.length === 0) return new Set();
  const keys = await Promise.all(ids.map(deletedAccountKey));
  const rows = await env.DB.prepare("select distinct user_id from cloud_blocks where user_id in (select value from json_each(?))")
    .bind(JSON.stringify([...ids, ...keys])).all<{ user_id: string }>();
  const listed = new Set((rows.results ?? []).map((row) => row.user_id));
  return new Set(ids.filter((id, index) => listed.has(id) || listed.has(keys[index]!)));
}

/** Whether a card is on the block list. */
async function isCardBlocked(env: CloudDb, fingerprint: string): Promise<boolean> {
  const row = await env.DB.prepare("select 1 as one from cloud_blocks where card_fingerprint = ? limit 1").bind(fingerprint).first<{ one: number }>();
  return row != null;
}

/* ---- The kill switch and the rate limits ---- */

/** `CLOUD_CREATES_PAUSED=1`: no new computers or launches; existing computers keep working. */
const createsPaused = (env: Pick<CloudEnv, "CLOUD_CREATES_PAUSED">): boolean => env.CLOUD_CREATES_PAUSED?.trim() === "1";

/** What asks for new work: a new computer (a create, a move, a copy) or a server launch. */
export type NewWork = "create" | "move" | "copy" | "launch";

/**
 * A deleted account, the owner's kill switch, then the account's hourly limit,
 * for new work. A deleted account's sign-in token works for up to an hour more,
 * but what it would start is deleted again within minutes, and its deletion
 * removed the launches the hourly limit counts. A move replaces a computer, so
 * the kill switch lets it through; it still counts against the hourly limit of
 * new computers. Null when the work may go on, else the refusal to answer.
 */
export async function newWorkRefusal(env: CloudEnv, userId: string, what: NewWork, now: number, waitUntil?: CloudWaitUntil): Promise<Response | null> {
  if (await deletionRecorded(env, userId)) return fail("not_found", ACCOUNT_DELETED_MESSAGE, 404);
  if (await isCloudBlocked(env, userId)) return accountBlocked();
  if (what !== "move" && createsPaused(env)) {
    captureCloudSafety(env, waitUntil, userId, "creates_paused", what, now);
    return fail("creates_paused", CREATES_PAUSED_MESSAGE, 503);
  }
  return what === "launch" ? await launchRateRefusal(env, userId, now, waitUntil) : await createRateRefusal(env, userId, now, waitUntil);
}

/**
 * A 429 when the account made {@link CREATES_PER_HOUR} computers in the last
 * hour (deleted ones count; a reservation the provider refused is released
 * and doesn't), else null.
 */
async function createRateRefusal(env: CloudEnv, userId: string, now: number, waitUntil?: CloudWaitUntil): Promise<Response | null> {
  const row = await env.DB.prepare("select count(*) as n from cloud_computers where user_id = ? and created_at > ?")
    .bind(userId, now - HOUR_MS).first<{ n: number }>();
  if ((row?.n ?? 0) < CREATES_PER_HOUR) return null;
  await rateLimited(env, userId, "creates", row?.n ?? 0, now, waitUntil);
  return fail("rate_limited", TOO_MANY_CREATES_MESSAGE, 429);
}

/** A 429 when the account started {@link LAUNCHES_PER_HOUR} server launches in the last hour, else null. */
async function launchRateRefusal(env: CloudEnv, userId: string, now: number, waitUntil?: CloudWaitUntil): Promise<Response | null> {
  const row = await env.DB.prepare("select count(*) as n from cloud_launches where user_id = ? and created_at > ? and state <> 'draft'")
    .bind(userId, now - HOUR_MS).first<{ n: number }>();
  if ((row?.n ?? 0) < LAUNCHES_PER_HOUR) return null;
  await rateLimited(env, userId, "launches", row?.n ?? 0, now, waitUntil);
  return fail("rate_limited", TOO_MANY_LAUNCHES_MESSAGE, 429);
}

/** Saved once per account, kind and hour: a client retrying in a loop must not write a row per try. */
async function rateLimited(env: CloudEnv, userId: string, what: "creates" | "launches", count: number, now: number, waitUntil: CloudWaitUntil): Promise<void> {
  captureCloudSafety(env, waitUntil, userId, "rate_limited", what, now, {
    operation: what === "launches" ? "cloud_launch" : "cloud_create",
  });
  // A record, not an email: ordinary hourly rate limits stay in logs & PostHog (not Sentry error alerts).
  const claimed = await claimAlertKey(env, await alertKeysOf(`rate_limited:${what}:${userId}:${Math.floor(now / HOUR_MS)}`, userId), "rate_limited", userId, now, false);
  if (claimed) logCloud("cloud.hourly_rate_limited", { userId, operation: what, count });
}

/* ---- One free unlock per card ---- */

export type FreeCardClaim = "claimed" | "taken" | "blocked";

/**
 * Claims `fingerprint` for this account's free unlock. `taken`: it already
 * unlocked another account. `blocked`: the card is on the block list.
 * Two accounts racing with one card settle to one claim (the primary key).
 */
async function claimFreeCard(env: CloudDb, userId: string, fingerprint: string, now: number): Promise<{ claim: FreeCardClaim; holder: string | null }> {
  if (await isCardBlocked(env, fingerprint)) return { claim: "blocked", holder: null };
  await env.DB.prepare("insert into cloud_free_card_claims (card_fingerprint, user_id, claimed_at) values (?, ?, ?) on conflict do nothing")
    .bind(fingerprint, userId, now).run();
  const row = await env.DB.prepare("select user_id from cloud_free_card_claims where card_fingerprint = ?").bind(fingerprint).first<{ user_id: string }>();
  const holder = row?.user_id ?? null;
  return { claim: holder === userId ? "claimed" : "taken", holder };
}

/**
 * One card unlocks the free hours on one account (`cloud_free_card_claims`).
 * `claimed` when this account holds the card's claim now. A card that
 * unlocked another account, or one on the block list, is refused, and the
 * owner is alerted once per account and card.
 */
export async function claimCardForFreeUnlock(env: CloudEnv, userId: string, fingerprint: string, ctx: { now: number; waitUntil: CloudWaitUntil }): Promise<FreeCardClaim> {
  const { claim, holder } = await claimFreeCard(env, userId, fingerprint, ctx.now);
  if (claim === "claimed") return claim;
  // The fingerprint stays out of the email: a hash of it names the event.
  const cardKey = (await sha256Hex(fingerprint)).slice(0, 16);
  await sendOwnerAlert(env, claim === "taken"
    ? {
      key: `card_reused:${userId}:${cardKey}`,
      kind: "card_reused",
      userId,
      subject: "DAEX Cloud: a card was used again to verify a free account",
      reason: `A card that already verified account ${holder ?? "(unknown)"} was tried again for account ${userId}. It was refused.`,
      counts: { "Account that holds the card": holder ?? "(unknown)" },
      step: "card_reused",
      abuse: true,
    }
    : {
      key: `blocked_card:${userId}:${cardKey}`,
      kind: "blocked_card_returned",
      userId,
      subject: "DAEX Cloud: a blocked card came back",
      reason: `A card on the block list was used to verify account ${userId}. It was refused.`,
      step: "blocked_returned",
      abuse: true,
    }, ctx.now, ctx.waitUntil);
  return claim;
}

/* ---- Owner alerts ---- */

/** A claim this old with no `sent_at` belongs to a try that died before it sent or gave the key back. */
const ABANDONED_ALERT_CLAIM_MS = 30 * 60_000;

/** The key an event is kept under, and the other one it can be under: an account's deletion moves its keys to its hash (`accountDeletion.ts`). */
type AlertKeys = { key: string; twin: string };

/** `made`: the key as the event about `userId` was made. `key`: the one to write, which has the hash once the account is deleted. */
const alertKeysOf = async (made: string, userId: string | null, key = made): Promise<AlertKeys> =>
  ({ key, twin: key === made && userId ? made.replaceAll(userId, await deletedAccountKey(userId)) : made });

/**
 * Takes `keys.key` for one alert. False when it was taken already: the event was
 * alerted, or another try is sending it now. A claim left unsent for
 * {@link ABANDONED_ALERT_CLAIM_MS} (its give-back failed too) is taken over,
 * so a database hiccup can't silence the alert for good. `takeOver` false
 * (a once-only record with no email) never takes a key over. One under its
 * other key (`keys.twin`) was alerted too, or is being sent.
 */
async function claimAlertKey(env: CloudDb, { key, twin }: AlertKeys, kind: string, userId: string | null, now: number, takeOver = true): Promise<boolean> {
  const result = await env.DB.prepare(`
    insert into cloud_owner_alerts (alert_key, kind, user_id, created_at)
    select ?1, ?2, ?3, ?4 where ?7 = ?1 or not exists (select 1 from cloud_owner_alerts where alert_key = ?7)
    on conflict (alert_key) do update set created_at = excluded.created_at
    where ?5 = 1 and cloud_owner_alerts.sent_at is null and cloud_owner_alerts.created_at < ?6
  `).bind(key, kind, userId, now, takeOver ? 1 : 0, now - ABANDONED_ALERT_CLAIM_MS, twin).run();
  return (result.meta.changes ?? 0) === 1;
}

/** Whether an alert of `kind` whose key starts with `prefix` went out since `since`. */
export async function alertedSince(env: CloudDb, prefix: string, since: number): Promise<boolean> {
  const row = await env.DB.prepare("select 1 as one from cloud_owner_alerts where alert_key >= ? and alert_key < ? and created_at > ? limit 1")
    .bind(prefix, `${prefix}￿`, since).first<{ one: number }>();
  return row != null;
}

const ageText = (ms: number): string => {
  const days = Math.floor(ms / DAY_MS);
  return days >= 1 ? `${days} day${days === 1 ? "" : "s"}` : `${Math.max(1, Math.round(ms / HOUR_MS))} hours`;
};

/** The facts every owner alert carries about an account: id, plan, ADE account age, GitHub login and its age. Never an email address. */
async function accountAlertLines(env: CloudDb, userId: string, now: number): Promise<string[]> {
  if (isDeletedAccountKey(userId)) return [`Account: ${userId}`, "This account was deleted."];
  const row = await env.DB.prepare(`
    select a.plan, a.paid_plan, a.stripe_status, a.comp_plan, coalesce(a.account_created_at, a.created_at) as created_at,
      g.github_login, g.github_user_id, ga.github_created_at
    from (select 1) one
    left join cloud_accounts a on a.user_id = ?
    left join github_app_grants g on g.user_id = ?
    left join github_account_ages ga on ga.github_user_id = g.github_user_id
  `).bind(userId, userId).first<{
    plan: AccountRow["plan"] | null; paid_plan: AccountRow["paid_plan"] | null; stripe_status: string | null; comp_plan: string | null; created_at: number | null;
    github_login: string | null; github_user_id: number | null; github_created_at: number | null;
  }>();
  const basePlan = row?.plan ? planIdOf({ plan: row.plan, paid_plan: row.paid_plan ?? "plus", stripe_status: row.stripe_status, comp_plan: row.comp_plan }) : null;
  const plan = basePlan ? `${basePlan}${row && compPlanOf(row) ? " (gifted)" : ""}` : "free (no DAEX Cloud account row yet)";
  const github = row?.github_login
    ? `${row.github_login} (GitHub id ${row.github_user_id}${row.github_created_at != null ? `, GitHub account ${ageText(now - row.github_created_at)} old` : ", age unknown"})`
    : "not connected";
  return [
    `Account: ${userId}`,
    `Plan: ${plan}`,
    ...(row?.created_at != null ? [`DAEX account age: ${ageText(now - row.created_at)}`] : []),
    `GitHub: ${github}`,
  ];
}

/** Where the owner routes live: the production custom domain, or the Worker's own origin. */
function ownerRouteOrigin(env: Pick<CloudEnv, "BILLING_RETURN_ORIGIN">): string {
  return trustedHttpsOrigin(env.BILLING_RETURN_ORIGIN, { requireExactOrigin: true }) ?? "https://<account-directory worker>";
}

/** The exact command that blocks the account (README, "ADE Cloud safety"). */
export function blockCommand(env: Pick<CloudEnv, "BILLING_RETURN_ORIGIN">, userId: string, reason: string): string {
  const body = JSON.stringify({ userId, reason });
  return `curl -X POST ${ownerRouteOrigin(env)}/cloud/owner/block -H "Authorization: Bearer $CLOUD_OWNER_TOKEN" -H "content-type: application/json" -d '${body}'`;
}

/** What an owner alert reads: the database, the email keys, the owner routes' origin and analytics. */
export type OwnerAlertEnv = CloudDb & CloudEmailEnv & Pick<CloudEnv, "BILLING_RETURN_ORIGIN" | "POSTHOG_PROJECT_TOKEN" | "POSTHOG_HOST">;

export type OwnerAlert = {
  /** Names the event: one key sends one email, ever. */
  key: string;
  /** `cloud_abuse_events.kind` and the alert's kind. */
  kind: string;
  /** The account it is about, or null for an owner-wide alert (the free-use cap). */
  userId: string | null;
  subject: string;
  /** One sentence: what happened. */
  reason: string;
  /** Counts that tell how big it is. */
  counts?: Record<string, number | string>;
  /** Other accounts the alert names (a burst's sign-ups), listed under the facts. */
  more?: string[];
  /** The analytics step, when the event has one. */
  step?: CloudSafetyStep;
  /** Optional privacy-safe numeric/categorical dimensions for `ade_cloud_safety`. */
  safetyExtra?: CloudSafetyExtra;
  /** Optional closed Sentry tags (e.g. `surface`, `component`) for abuse or warning alerts. */
  sentryTags?: Record<string, string>;
  /** Saves a `cloud_abuse_events` row and sends a Sentry error too (abuse, not a cap step). */
  abuse?: boolean;
};

/** Gives an alert's key back, so the next time the event is seen it is tried again. A deletion during the send moved it to its twin. */
async function giveBackAlertKey(env: CloudDb, { key, twin }: AlertKeys): Promise<void> {
  await env.DB.prepare("delete from cloud_owner_alerts where alert_key in (?, ?) and sent_at is null").bind(key, twin).run();
}

/**
 * Whether an abuse row was already saved for this alert, by an earlier try
 * whose key was given back. The row keeps a hash of the key, never the key. It
 * is still under the event's own account (`madeFor`) until its deletion moves it.
 */
async function abuseAlreadySaved(env: CloudDb, alert: OwnerAlert, madeFor: string | null, keyHash: string): Promise<boolean> {
  const row = await env.DB.prepare(`
    select 1 as one from cloud_abuse_events where (user_id is ? or user_id is ?) and kind = ? and json_extract(detail_json, '$.alert') = ? limit 1
  `).bind(alert.userId, madeFor, alert.kind, keyHash).first<{ one: number }>();
  return row != null;
}

/**
 * The alert with a deleted account's key in place of its ID, wherever it has it: an event about an account can come
 * after its deletion (a webhook sent again), and what is kept of it then is never cleaned again.
 */
async function withoutDeletedId(env: CloudDb, alert: OwnerAlert): Promise<OwnerAlert> {
  const { userId } = alert;
  const gone = userId ? await deletedKeyOf(env, userId) : null;
  if (!userId || !gone || gone === userId) return alert;
  const hide = (text: string): string => text.replaceAll(userId, gone);
  return {
    ...alert,
    key: hide(alert.key),
    userId: gone,
    subject: hide(alert.subject),
    reason: hide(alert.reason),
    ...(alert.counts ? { counts: Object.fromEntries(Object.entries(alert.counts).map(([name, value]) => [name, typeof value === "string" ? hide(value) : value])) } : {}),
    ...(alert.more ? { more: alert.more.map(hide) } : {}),
  };
}

/**
 * Sends an owner alert at once, unless this event (its key) was already
 * alerted: never throttled, one email per event. A send that fails, or an
 * error after the key was taken, gives the key back, so the next time the
 * event is seen it is tried again; that try saves no second abuse row or
 * Sentry event. Never names a deleted account by its ID. Never throws.
 */
export async function sendOwnerAlert(env: OwnerAlertEnv, event: OwnerAlert, now: number, waitUntil?: CloudWaitUntil): Promise<void> {
  let claimed: AlertKeys | null = null;
  try {
    const alert = await withoutDeletedId(env, event);
    const keys = await alertKeysOf(event.key, event.userId, alert.key);
    if (await claimAlertKey(env, keys, alert.kind, alert.userId, now)) claimed = keys;
    if (!claimed) return;
    if (alert.abuse) {
      // Of the key as the event was made, so a row saved before the account's deletion is still found after it.
      const keyHash = (await sha256Hex(event.key)).slice(0, 16);
      if (!(await abuseAlreadySaved(env, alert, event.userId, keyHash))) {
        await reportCloudAbuse(
          env,
          alert.kind,
          alert.userId,
          { reason: alert.reason, ...alert.counts, alert: keyHash },
          now,
          alert.sentryTags,
        );
      }
    } else if (alert.sentryTags) {
      reportCloudFailure(`cloud.alert.${alert.kind}`, { kind: alert.kind, ...alert.sentryTags }, "cloud-abuse", alert.counts);
    }
    const facts = alert.userId ? await accountAlertLines(env, alert.userId, now) : [];
    const counts = Object.entries(alert.counts ?? {}).map(([name, value]) => `${name}: ${value}`);
    const text = [
      alert.reason,
      ...facts,
      ...counts,
      ...(alert.more?.length ? ["Accounts:", ...alert.more] : []),
      ...(alert.userId ? [`Block it: ${blockCommand(env, alert.userId, alert.kind)}`] : []),
    ].join("\n");
    const result = await sendCloudEmail(env, { owner: true, retryOnFailure: true, subject: alert.subject, text });
    if (result === "failed") {
      await giveBackAlertKey(env, keys);
      claimed = null;
      return;
    }
    await env.DB.prepare("update cloud_owner_alerts set sent_at = ? where alert_key in (?, ?)").bind(now, keys.key, keys.twin).run();
    claimed = null;
    // Once the key is kept, so a retried send never counts the step twice.
    if (alert.step) captureCloudSafety(env, waitUntil, alert.userId, alert.step, alert.key, now, alert.safetyExtra);
  } catch (error) {
    reportCloudFailure("cloud.owner_alert_failed", { alert: event.kind, message: error instanceof Error ? error.message : "unknown" });
    if (claimed) {
      await giveBackAlertKey(env, claimed).catch((giveBackError: unknown) => {
        reportCloudFailure("cloud.owner_alert_give_back_failed", { alert: event.kind, message: giveBackError instanceof Error ? giveBackError.message : "unknown" });
      });
    }
  }
}
