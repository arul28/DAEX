import { pruneSignupIps } from "./abuseSignals";
import { deletedAccountKey, deletionRecorded, DELETION_RECORDED_SQL } from "./deletedAccount";
import { captureCloudSafety, type CloudWaitUntil } from "./analytics";
import { blockCommand, sendOwnerAlert } from "./blocks";
import { NETWORK_COUNTS, noteFreeNetwork } from "./freeNetworks";
import { workerKeyedHash } from "./freePlan";
import { isUnverifiedFreeAccount } from "./freePlanGithub";
import type { GravityEnv } from "./gravity";
import { fail } from "./http";
import { utcDay } from "./plans";
import { readCloudSettings, writeCloudSetting } from "./settings";
import { PAID_RULES_SQL, isProduction, logCloud, unverifiedSql, spendStatements, type AccountRow, type CloudDb, type CloudEnv } from "./store";

export { spendStatements };

const HOUR = 3_600_000;
const DAY = 24 * HOUR;
type Kind = "compute" | "free_models" | "artifacts" | "revyl" | "nomac";
type Operation = "hosted_create" | "cloud_create" | "free_model_turn";
/**
 * Attempts one network may make an hour, all its unverified accounts together.
 * A model call is one attempt: 1,500 is a few people at full work (a long
 * reply is up to 200 calls), and an account alone may make 100 a minute.
 */
const HOURLY_CAP: Record<Operation, number> = { cloud_create: 10, hosted_create: 15, free_model_turn: 1_500 };
/** More Free accounts than this on one network in a week make it crowded. */
export const CROWDED_NETWORK_ACCOUNTS = 3;
/** Max unverified accounts in 24h on a residential/shared IP vs a VPS/datacenter ASN. */
const UNVERIFIED_DAILY_ACCOUNTS = 20;
/**
 * On pure VPS/cloud/hosting ASNs, allow 1 solo unverified account (e.g. a dev testing from a
 * personal cloud workstation or private VPN) and require GitHub/card starting at account #2.
 */
const DATACENTER_UNVERIFIED_DAILY_ACCOUNTS = 2;

/**
 * Pure VPS / cloud / hosting AS organizations (via Cloudflare's free `request.cf.asOrganization`).
 * Explicitly excludes consumer ISPs, mobile carriers, universities, corporate office NATs, and
 * consumer privacy VPN backbone ASNs. Never used to hard-block verified, card-unlocked, or paid
 * users — only tightens unverified Free limits (`unverifiedLimit` / `isUnverifiedNetworkFull`,
 * grouping IPv6 by `/48`).
 */
const DATACENTER_AS_ORG = /\b(?:digitalocean|hetzner|ovh|vultr|choopa|constant company|amazon data services|google cloud|linode|akamai connected cloud|frantech|buyvm|contabo|leaseweb|scaleway|online s\.a\.s|alibaba|aliyun|tencent cloud|hostinger|kamatera|upcloud|equinix|packet host|stark industries|aeza|colocrossing|racknerd|hyonix|clawcloud|hostwinds|ramnode|it7 networks|bandwagon|dmit|virmach|onlyservers|packet star|oracle cloud|ionos|netcup|peg tech|velia\.net)\b/i;

/**
 * Pure VPS / cloud / hosting numeric ASNs (Cloudflare `request.cf.asn`) paired with
 * `DATACENTER_AS_ORG` so org-name rebrands (e.g. Linode -> Akamai) never miss a pure host.
 * Consumer VPN backbones (e.g. M247/Cloudflare WARP) and residential ISPs are intentionally omitted.
 */
const DATACENTER_ASNS = new Set<number>([
  8560,   // IONOS SE
  12876,  // Scaleway / Online S.A.S.
  14061,  // DigitalOcean
  16276,  // OVH
  20473,  // Vultr / Choopa
  24940,  // Hetzner
  29066,  // velia.net
  31898,  // Oracle Cloud
  36352,  // ColoCrossing / RackNerd
  44477,  // Stark Industries
  47583,  // Hostinger
  51167,  // Contabo
  53667,  // FranTech / BuyVM
  54600,  // Peg Tech
  60781,  // LeaseWeb Netherlands
  63949,  // Linode / Akamai Connected Cloud
  197540, // netcup
  210644, // Aeza
]);

/**
 * Budget single-tenant VPS hosts that routinely allocate an entire routed IPv6 `/48` (65,536 `/64`
 * subnets) to one cheap VPS instance. Scoped separately from multi-tenant clouds (AWS, GCP, DO,
 * Hetzner, OVH, etc.) so `freeNetworks.ts` / `blockIp` `/48` records cannot collaterally impact
 * unrelated customers sharing a cloud region's `/48`.
 */
const VPS_SLASH48_AS_ORG = /\b(?:frantech|buyvm|contabo|stark industries|aeza|colocrossing|racknerd|hyonix|clawcloud|hostwinds|ramnode|it7 networks|bandwagon|dmit|virmach|onlyservers|packet star)\b/i;

function cfAsOrganization(request: Request): string {
  const cf = (request as Request & { cf?: { asOrganization?: unknown } }).cf;
  return typeof cf?.asOrganization === "string" ? cf.asOrganization.trim() : "";
}

function cfAsn(request: Request): number | null {
  const cf = (request as Request & { cf?: { asn?: unknown } }).cf;
  return typeof cf?.asn === "number" && Number.isInteger(cf.asn) && cf.asn > 0 ? cf.asn : null;
}

/** True when Cloudflare identifies the caller's ASN as a pure VPS/cloud/hosting datacenter. */
export function isDatacenterAsn(request: Request): boolean {
  const asn = cfAsn(request);
  if (asn !== null && DATACENTER_ASNS.has(asn)) return true;
  const org = cfAsOrganization(request);
  return Boolean(org && DATACENTER_AS_ORG.test(org));
}

/** True when Cloudflare identifies the caller's ASN as a budget VPS host that assigns routed `/48`s per VPS. */
export function isVpsSlash48Asn(request: Request): boolean {
  const org = cfAsOrganization(request);
  return Boolean(org && VPS_SLASH48_AS_ORG.test(org));
}

function parseIpv6Parts(ip: string): string[] | null {
  if (!ip.includes(":") || !/^[a-f0-9:.]+$/i.test(ip)) return null;
  // URL validates and canonicalizes embedded IPv4 and the compressed zero run.
  let canonical: string;
  try { canonical = new URL("https://[" + ip + "]").hostname.slice(1, -1); } catch { return null; }
  const [head, tail] = canonical.split("::").map((side) => side ? side.split(":") : []);
  const parts: string[] = tail ? [...head, ...Array(8 - head.length - tail.length).fill("0"), ...tail] : head;
  return parts.length === 8 ? parts : null;
}

/** Canonicalizes a raw IPv4 or IPv6 string to an IPv4 address (`v4:...`) or IPv6 `/64` prefix (`v6:...::/64`), or null if invalid. */
export function normalizeIpPrefixString(raw: string): string | null {
  const ip = raw.trim();
  if (/^\d{1,3}(?:\.\d{1,3}){3}$/.test(ip) && ip.split(".").every((n) => Number(n) <= 255)) return "v4:" + ip.split(".").map(Number).join(".");
  const parts = parseIpv6Parts(ip);
  if (!parts) return null;
  if (parts.slice(0, 6).join(":") === "0:0:0:0:0:ffff") {
    return "v4:" + parts.slice(6).map((part) => parseInt(part, 16)).flatMap((n) => [n >> 8, n & 255]).join(".");
  }
  return "v6:" + parts.slice(0, 4).join(":") + "::/64";
}

/**
 * Canonicalizes an IPv4 (or IPv4-mapped IPv6) address to its `/24` prefix (`v4:a.b.c.0/24`) for
 * pure VPS/datacenter ASN grouping so proxy farms rotating adjacent IPs inside one hosting `/24`
 * share a single unverified bucket. Returns null for native IPv6 or invalid addresses.
 */
export function normalizeIpPrefix24String(raw: string): string | null {
  const normalized = normalizeIpPrefixString(raw);
  if (!normalized || !normalized.startsWith("v4:")) return null;
  const octets = normalized.slice(3).split(".");
  return octets.length === 4 ? `v4:${octets[0]}.${octets[1]}.${octets[2]}.0/24` : null;
}

/**
 * Canonicalizes a native IPv6 address to its `/48` prefix (`v6:...::/48`) for VPS/datacenter ASN
 * grouping and blocking (a single VPS typically receives a routed `/48` = 65,536 `/64` subnets).
 * Returns null for IPv4, IPv4-mapped IPv6, or invalid addresses.
 */
export function normalizeIpPrefix48String(raw: string): string | null {
  const parts = parseIpv6Parts(raw.trim());
  if (!parts || parts.slice(0, 6).join(":") === "0:0:0:0:0:ffff") return null;
  return "v6:" + parts.slice(0, 3).join(":") + "::/48";
}

function rawClientIp(request: Request, env: Pick<CloudEnv, "SENTRY_ENVIRONMENT" | "CLOUD_ENVIRONMENT">): string {
  return (request.headers.get("cf-connecting-ip") || (!isProduction(env) && env.CLOUD_ENVIRONMENT !== "production" && request.headers.get("x-forwarded-for")?.split(",")[0]) || "").trim();
}

export function normalizeClientIpPrefix(request: Request, env: Pick<CloudEnv, "SENTRY_ENVIRONMENT" | "CLOUD_ENVIRONMENT">): string | null {
  return normalizeIpPrefixString(rawClientIp(request, env));
}

export function normalizeClientIpPrefix24(request: Request, env: Pick<CloudEnv, "SENTRY_ENVIRONMENT" | "CLOUD_ENVIRONMENT">): string | null {
  return normalizeIpPrefix24String(rawClientIp(request, env));
}

export function normalizeClientIpPrefix48(request: Request, env: Pick<CloudEnv, "SENTRY_ENVIRONMENT" | "CLOUD_ENVIRONMENT">): string | null {
  return normalizeIpPrefix48String(rawClientIp(request, env));
}

export async function ipPrefixHashOf(
  env: Pick<CloudEnv, "CLOUD_CHAT_MASTER_KEY">,
  rawIp: string | null | undefined,
): Promise<string | null> {
  if (!rawIp || !env.CLOUD_CHAT_MASTER_KEY?.trim()) return null;
  const prefix = normalizeIpPrefixString(rawIp);
  return prefix ? workerKeyedHash(env, "ade-cloud-unverified-ip-v1", prefix) : null;
}

export async function ipPrefix48HashOf(
  env: Pick<CloudEnv, "CLOUD_CHAT_MASTER_KEY">,
  rawIp: string | null | undefined,
): Promise<string | null> {
  if (!rawIp || !env.CLOUD_CHAT_MASTER_KEY?.trim()) return null;
  const prefix48 = normalizeIpPrefix48String(rawIp);
  return prefix48 ? workerKeyedHash(env, "ade-cloud-unverified-ip-v1", prefix48) : null;
}

export async function clientPrefixHash(env: CloudEnv, request: Request) {
  const prefix = normalizeClientIpPrefix(request, env);
  return prefix ? workerKeyedHash(env, "ade-cloud-unverified-ip-v1", prefix) : null;
}

export async function clientPrefix24Hash(env: CloudEnv, request: Request) {
  const prefix = normalizeClientIpPrefix24(request, env);
  return prefix ? workerKeyedHash(env, "ade-cloud-unverified-ip-v1", prefix) : null;
}

export async function clientPrefix48Hash(env: CloudEnv, request: Request) {
  const prefix = normalizeClientIpPrefix48(request, env);
  return prefix ? workerKeyedHash(env, "ade-cloud-unverified-ip-v1", prefix) : null;
}

/**
 * Keyed hash of the caller's network prefix for Free-network recording (`freeNetworks.ts`) and
 * owner network blocks (`blocks.ts`): IPv6 `/48` when on a VPS `/48` ASN, and exact IPv4 `/32` or
 * IPv6 `/64` everywhere else so `blockIp` always matches `isRequestIpBlocked`.
 */
export async function effectiveClientPrefixHash(env: CloudEnv, request: Request, datacenter: boolean): Promise<string | null> {
  if (datacenter) {
    const hash48 = await clientPrefix48Hash(env, request);
    if (hash48) return hash48;
  }
  return clientPrefixHash(env, request);
}

/**
 * Keyed hash of the caller's unverified-quota bucket (`unverifiedLimit` / `isUnverifiedNetworkFull`):
 * IPv6 `/48` or IPv4 `/24` on pure VPS/datacenter ASNs so proxy/VPS farms rotating adjacent IPs
 * inside one hosting block share a single unverified bucket; exact IPv4 `/32` or IPv6 `/64`
 * everywhere else so residential ISPs and consumer VPNs keep per-IP granularity.
 */
export async function unverifiedBucketPrefixHash(env: CloudEnv, request: Request, datacenter: boolean): Promise<string | null> {
  if (datacenter) {
    const hash48 = await clientPrefix48Hash(env, request);
    if (hash48) return hash48;
    const hash24 = await clientPrefix24Hash(env, request);
    if (hash24) return hash24;
  }
  return clientPrefixHash(env, request);
}

/**
 * The limits of a network's unverified accounts, all
 * together (`soft`: the least a create offers). A request that makes something
 * is also noted as the network of any Free account (`freeNetworks.ts`). A model
 * call isn't: its request is rebuilt from the viewer's address, with nothing to
 * tell DAEX Cloud's own network by, and `/seen` noted that network already.
 * A deleted account's sign-in token works for up to an hour more, under the same
 * limits: it counts as the one its deletion moved to its hash, never by its ID.
 */
export async function unverifiedLimit(
  env: CloudEnv,
  request: Request,
  account: AccountRow,
  kind: Operation,
  now: number,
  waitUntil?: CloudWaitUntil,
  options?: { datacenter?: boolean; vpsSlash48?: boolean; precomputedUnverified?: boolean },
) {
  const none = { refusal: null, soft: false };
  if (kind !== "free_model_turn") await noteFreeNetwork(env as GravityEnv, request, account, now);
  const unverified = options?.precomputedUnverified !== undefined
    ? options.precomputedUnverified
    : await isUnverifiedFreeAccount(env, account);
  if (!unverified) return none;
  const datacenter = options?.datacenter ?? isDatacenterAsn(request);
  const vpsSlash48 = options?.vpsSlash48 ?? isVpsSlash48Asn(request);
  const exactHash = await clientPrefixHash(env, request);
  const vps48Hash = vpsSlash48 ? await clientPrefix48Hash(env, request) : null;
  let hash = await unverifiedBucketPrefixHash(env, request, datacenter);
  if (!hash) {
    logCloud("cloud.unverified_ip_missing", { operation: kind });
    // A single shared bucket bounds missing or malformed IPs even during open enrollment.
    hash = await workerKeyedHash(env, "ade-cloud-unverified-ip-v1", "unknown");
  }
  // Distinct accounts roll over the last 24h/7d by last activity. Operation
  // counts use fixed UTC hours and include rejected attempts.
  const hour = Math.floor(now / HOUR);
  const gone = await deletedAccountKey(account.user_id);
  const domainBlockStmt = exactHash && vps48Hash && vps48Hash !== exactHash
    ? env.DB.prepare(`
        select 1 as one from cloud_blocks
        where created_at > ?3 and (
          (ip_prefix_hash = ?1 and reason like 'blocked_email_domain:%')
          or (ip_prefix_hash = ?2 and reason like 'blocked_email_domain_v6_48:%')
        ) limit 1
      `).bind(exactHash, vps48Hash, now - 7 * DAY)
    : exactHash
      ? env.DB.prepare("select 1 as one from cloud_blocks where ip_prefix_hash = ? and reason like 'blocked_email_domain:%' and created_at > ? limit 1").bind(exactHash, now - 7 * DAY)
      : env.DB.prepare("select 0 as one where 0");
  const [, , , counts, window, domainBlockedNet] = await env.DB.batch<Record<string, number>>([
    env.DB.prepare(`insert into cloud_unverified_ip_accounts (ip_prefix_hash, user_id, created_at)
      select ?3, case when ${DELETION_RECORDED_SQL} then ?2 else ?1 end, ?4 where true
      on conflict(ip_prefix_hash,user_id) do update set created_at = excluded.created_at`).bind(account.user_id, gone, hash, now),
    // From the app's own delete to the tick that runs it (up to a minute) the row under its ID is still there: one account is one row.
    env.DB.prepare(`delete from cloud_unverified_ip_accounts where ip_prefix_hash = ?2 and user_id = ?1 and ${DELETION_RECORDED_SQL}`)
      .bind(account.user_id, hash),
    env.DB.prepare(`insert into cloud_unverified_ip_windows values (?,?,?,1)
      on conflict(ip_prefix_hash,window_hour,kind) do update set count = count + 1`).bind(hash, hour, kind),
    env.DB.prepare(`select count(*) as week, sum(created_at >= ?) as day from cloud_unverified_ip_accounts
      where ip_prefix_hash = ? and created_at >= ?`).bind(now - DAY, hash, now - 7 * DAY),
    env.DB.prepare("select count from cloud_unverified_ip_windows where ip_prefix_hash = ? and window_hour = ? and kind = ?").bind(hash, hour, kind),
    domainBlockStmt,
  ]);
  const { week, day } = counts.results[0] as { week: number; day: number };
  const dailyAccountCap = datacenter ? DATACENTER_UNVERIFIED_DAILY_ACCOUNTS : UNVERIFIED_DAILY_ACCOUNTS;
  const hard = day >= dailyAccountCap || Number(window.results[0].count) > HOURLY_CAP[kind] || domainBlockedNet.results.length > 0;
  if (hard) {
    logCloud("cloud.unverified_ip_rate_limited", { operation: kind, ...(datacenter ? { datacenter: true } : {}) });
    captureCloudSafety(env, waitUntil, await deletionRecorded(env, account.user_id) ? gone : account.user_id, "unverified_ip_rate_limited", kind, now, { operation: kind });
  }
  // A fresh network cannot undo a prior restriction or a recent global trip. Require 2+ unverified
  // accounts on a datacenter IP before setting `soft` so a single user on a cloud workstation isn't penalized.
  const soft = (datacenter && week >= 2) || week > CROWDED_NETWORK_ACCOUNTS || (kind === "cloud_create" && !hard && await tightUnverifiedCreates(env, account.user_id, now));
  return { soft, refusal: hard ? fail("unverified_ip_rate_limited", "This network has reached its limit for unverified accounts. To continue, connect a GitHub account at least 30 days old in Settings.", 429) : null };
}

/**
 * Read-only check of whether this request's network has already hit the unverified hard limit
 * (20+ unverified accounts in 24h on residential IPs, 2+ on datacenter ASNs, or > hourly Free
 * Models cap on one IP/prefix). Writes nothing.
 */
export async function isUnverifiedNetworkFull(
  env: CloudEnv,
  request: Request,
  account: AccountRow,
  now: number,
): Promise<boolean> {
  if (!(await isUnverifiedFreeAccount(env, account))) return false;
  const datacenter = isDatacenterAsn(request);
  const vpsSlash48 = isVpsSlash48Asn(request);
  const exactHash = await clientPrefixHash(env, request);
  const vps48Hash = vpsSlash48 ? await clientPrefix48Hash(env, request) : null;
  const hash = (await unverifiedBucketPrefixHash(env, request, datacenter)) ?? (await workerKeyedHash(env, "ade-cloud-unverified-ip-v1", "unknown"));
  const hour = Math.floor(now / HOUR);
  const domainBlockStmt = exactHash && vps48Hash && vps48Hash !== exactHash
    ? env.DB.prepare(`
        select 1 as one from cloud_blocks
        where created_at > ?3 and (
          (ip_prefix_hash = ?1 and reason like 'blocked_email_domain:%')
          or (ip_prefix_hash = ?2 and reason like 'blocked_email_domain_v6_48:%')
        ) limit 1
      `).bind(exactHash, vps48Hash, now - 7 * DAY)
    : exactHash
      ? env.DB.prepare("select 1 as one from cloud_blocks where ip_prefix_hash = ? and reason like 'blocked_email_domain:%' and created_at > ? limit 1").bind(exactHash, now - 7 * DAY)
      : env.DB.prepare("select 0 as one where 0");
  const [counts, window, domainBlockedNet] = await env.DB.batch<Record<string, number>>([
    env.DB.prepare("select count(*) as day from cloud_unverified_ip_accounts where ip_prefix_hash = ? and created_at >= ?").bind(hash, now - DAY),
    env.DB.prepare("select count from cloud_unverified_ip_windows where ip_prefix_hash = ? and window_hour = ? and kind = 'free_model_turn'").bind(hash, hour),
    domainBlockStmt,
  ]);
  const day = Number(counts.results[0]?.day ?? 0);
  const hourly = Number(window.results[0]?.count ?? 0);
  const dailyAccountCap = datacenter ? DATACENTER_UNVERIFIED_DAILY_ACCOUNTS : UNVERIFIED_DAILY_ACCOUNTS;
  return day >= dailyAccountCap || hourly > HOURLY_CAP.free_model_turn || domainBlockedNet.results.length > 0;
}

/**
 * What holds a Free account's day on DAEX Free Models below the usual bar, in one read.
 * - `unverified`: no eligible GitHub claim, card, subscription or exemption.
 * - `tight`: its network had more than `CROWDED_NETWORK_ACCOUNTS` Free accounts in the last week, with GitHub or
 *   a card or without (`freeNetworks.ts`); or it is unverified, and the spending backstop tripped in the last day or
 *   that many unverified accounts used its network (`unverifiedLimit`, which also reads networks no device reported).
 * An account the owner exempted is neither, and a paid one never is. A deleted one is held the same while its sign-in token works,
 * by the networks its deletion moved to its hash.
 */
export type FreeAccountLimitsRow = { paid: number; unverified: number; tight: number };

export async function freeAccountLimitsStatement(env: CloudDb, userId: string, now: number): Promise<D1PreparedStatement> {
  const crowded = (table: string, at: string, only = "1") => `exists (select 1 from ${table} mine where mine.user_id in (?1, ?4) and mine.${at} >= ?3
    and (select count(*) from ${table} other where other.ip_prefix_hash = mine.ip_prefix_hash and other.${at} >= ?3 and ${only}) > ${CROWDED_NETWORK_ACCOUNTS})`;
  return env.DB.prepare(`
    select paid, unverified,
      case when paid or free_github_exempt then 0 else
        ${crowded("cloud_free_ip_accounts", "seen_at", `other.counts <> ${NETWORK_COUNTS.copied}`)}
        or (unverified and (
          exists (select 1 from cloud_settings where key = 'unverified_backstop_tripped_at' and updated_at > ?2)
          or ${crowded("cloud_unverified_ip_accounts", "created_at")}
        ))
      end as tight
    from (
      select (${PAID_RULES_SQL}) as paid, free_github_exempt, (${unverifiedSql(true)}) as unverified
      from cloud_accounts where user_id = ?1
    )
  `).bind(userId, now - DAY, now - 7 * DAY, await deletedAccountKey(userId));
}

export function parseFreeAccountLimitsRow(row: FreeAccountLimitsRow | null | undefined): { paid: boolean; unverified: boolean; tight: boolean } {
  return { paid: row?.paid === 1, unverified: row?.unverified === 1, tight: row?.tight === 1 };
}

export async function freeAccountLimits(env: CloudDb, userId: string, now: number): Promise<{ paid: boolean; unverified: boolean; tight: boolean }> {
  const row = await (await freeAccountLimitsStatement(env, userId, now)).first<FreeAccountLimitsRow>();
  return parseFreeAccountLimitsRow(row);
}

/** Whether a new computer of an unverified account gets the least a create offers (`soft`). A verified account is held on DAEX Free Models only (`freeAccountLimits`). */
export async function tightUnverifiedCreates(env: CloudDb, userId: string, now: number): Promise<boolean> {
  const { unverified, tight } = await freeAccountLimits(env, userId, now);
  return unverified && tight;
}

// Include the whole boundary hour: a conservative rolling 24 to <25 hours.
export async function unverifiedSummary(env: CloudDb, now: number) {
  const cutoff = Math.floor((now - DAY) / HOUR);
  const { results } = await env.DB.prepare("select kind, sum(micros) as total from cloud_unverified_spend_buckets where bucket_hour >= ? group by kind")
    .bind(cutoff).all<{ kind: Kind; total: number }>();
  const breakdown = { compute: 0, free_models: 0, artifacts: 0, revyl: 0, nomac: 0 };
  for (const row of results) breakdown[row.kind] = row.total;
  return { breakdown, totalMicros: Object.values(breakdown).reduce((a, b) => a + b, 0) };
}

export async function evaluateUnverifiedSpendBackstop(env: CloudEnv, now: number, waitUntil?: CloudWaitUntil) {
  const { breakdown, totalMicros } = await unverifiedSummary(env, now);
  if (!totalMicros) return;
  const settings = await readCloudSettings(env);
  const cap = Number(settings.unverified_daily_cap_usd);
  const warn = Number(settings.unverified_daily_warn_usd);
  const hit = totalMicros >= cap * 1e6;
  if (!hit && totalMicros < warn * 1e6) return;
  if (hit && settings.free_github_gate === "open") {
    await writeCloudSetting(env, "free_github_gate", "on", "auto_backstop_50usd_24h", now, true);
  }
  const cutoffHour = Math.floor((now - DAY) / HOUR);
  const [top, activeRow] = await Promise.all([
    env.DB.prepare(`select user_id, sum(micros) as total from cloud_unverified_account_spend
      where bucket_hour >= ? group by user_id order by total desc limit 5`).bind(cutoffHour).all<{ user_id: string; total: number }>(),
    env.DB.prepare(`select count(distinct user_id) as accounts from cloud_unverified_account_spend
      where bucket_hour >= ?`).bind(cutoffHour).first<{ accounts: number | null }>(),
  ]);
  const activeAccountCount = Number(activeRow?.accounts ?? 0);
  const usd = (micros: number) => "$" + (micros / 1e6).toFixed(2);
  const kind = hit ? "unverified_24h_cap" : "unverified_24h_warn";
  await sendOwnerAlert(env, {
    key: [kind, utcDay(now), hit ? cap : warn].join(":"), kind, userId: null, abuse: hit,
    step: hit ? "unverified_backstop_tripped" : "unverified_backstop_warn",
    safetyExtra: { spendMicros: totalMicros, activeAccountCount },
    sentryTags: { surface: "worker", component: "unverified-backstop" },
    subject: (hit ? "Urgent: " : "") + "DAEX unverified spending reached " + usd(totalMicros),
    reason: "Rolling 24-hour unverified spending: " + usd(totalMicros) + (hit
      ? ". Gate closed. Reopen with node apps/account-directory/scripts/cloud-owner.mjs settings free_github_gate open" : ""),
    counts: {
      Compute: usd(breakdown.compute),
      "OpenRouter Free Models": usd(breakdown.free_models),
      Artifacts: usd(breakdown.artifacts),
      Revyl: usd(breakdown.revyl),
      NoMac: usd(breakdown.nomac),
      "Active Accounts": activeAccountCount,
    },
    more: top.results.map((row) => usd(row.total) + " " + blockCommand(env, row.user_id, kind)),
  }, now, waitUntil);
}

export async function pruneUnverifiedSpend(env: CloudDb, now: number) {
  const hour = Math.floor(now / HOUR);
  await env.DB.batch([
    env.DB.prepare("delete from cloud_unverified_spend_buckets where bucket_hour < ?").bind(hour - 72),
    env.DB.prepare("delete from cloud_unverified_account_spend where bucket_hour < ?").bind(hour - 72),
    env.DB.prepare("delete from cloud_unverified_meters where updated_at < ?").bind(now - 3 * DAY),
    env.DB.prepare("delete from cloud_unverified_ip_windows where window_hour < ?").bind(hour - 48),
    env.DB.prepare("delete from cloud_unverified_ip_accounts where created_at < ?").bind(now - 7 * DAY),
    env.DB.prepare("delete from cloud_free_ip_accounts where seen_at < ?").bind(now - 7 * DAY),
  ]);
  await pruneSignupIps(env, now);
}
