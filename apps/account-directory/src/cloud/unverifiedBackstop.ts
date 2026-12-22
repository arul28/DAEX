import { captureCloudSafety, type CloudWaitUntil } from "./analytics";
import { blockCommand, sendOwnerAlert } from "./blocks";
import { workerKeyedHash } from "./freePlan";
import { isUnverifiedFreeAccount } from "./freePlanGithub";
import { fail } from "./http";
import { utcDay } from "./plans";
import { readCloudSettings, writeCloudSetting } from "./settings";
import { isProduction, logCloud, unverifiedSql, spendStatements, type AccountRow, type CloudDb, type CloudEnv } from "./store";

export { spendStatements };

const HOUR = 3_600_000;
const DAY = 24 * HOUR;
type Kind = "compute" | "free_models" | "artifacts" | "revyl" | "nomac";
type Operation = "hosted_create" | "cloud_create" | "free_model_turn";

export function normalizeClientIpPrefix(request: Request, env: Pick<CloudEnv, "SENTRY_ENVIRONMENT" | "CLOUD_ENVIRONMENT">): string | null {
  const ip = (request.headers.get("cf-connecting-ip") || (!isProduction(env) && env.CLOUD_ENVIRONMENT !== "production" && request.headers.get("x-forwarded-for")?.split(",")[0]) || "").trim();
  if (/^\d{1,3}(?:\.\d{1,3}){3}$/.test(ip) && ip.split(".").every((n) => Number(n) <= 255)) return "v4:" + ip.split(".").map(Number).join(".");
  if (!ip.includes(":") || !/^[a-f0-9:.]+$/i.test(ip)) return null;
  // URL validates and canonicalizes embedded IPv4 and the compressed zero run.
  let canonical: string;
  try { canonical = new URL("https://[" + ip + "]").hostname.slice(1, -1); } catch { return null; }
  const [head, tail] = canonical.split("::").map((side) => side ? side.split(":") : []);
  const parts: string[] = tail ? [...head, ...Array(8 - head.length - tail.length).fill("0"), ...tail] : head;
  if (parts.slice(0, 6).join(":") === "0:0:0:0:0:ffff") {
    return "v4:" + parts.slice(6).map((part) => parseInt(part, 16)).flatMap((n) => [n >> 8, n & 255]).join(".");
  }
  return "v6:" + parts.slice(0, 4).join(":") + "::/64";
}

export async function clientPrefixHash(env: CloudEnv, request: Request) {
  const prefix = normalizeClientIpPrefix(request, env);
  return prefix ? workerKeyedHash(env, "ade-cloud-unverified-ip-v1", prefix) : null;
}

export async function unverifiedLimit(
  env: CloudEnv,
  request: Request,
  account: AccountRow,
  kind: Operation,
  now: number,
  waitUntil?: CloudWaitUntil,
) {
  const none = { refusal: null, soft: false };
  if (!(await isUnverifiedFreeAccount(env, account))) return none;
  let hash = await clientPrefixHash(env, request);
  if (!hash) {
    logCloud("cloud.unverified_ip_missing", { kind });
    // A single shared bucket bounds missing or malformed IPs even during open enrollment.
    hash = await workerKeyedHash(env, "ade-cloud-unverified-ip-v1", "unknown");
  }
  // Distinct accounts roll over the last 24h/7d by last activity. Operation
  // counts use fixed UTC hours and include rejected attempts.
  const hour = Math.floor(now / HOUR);
  const [, , counts, window] = await env.DB.batch<Record<string, number>>([
    env.DB.prepare(`insert into cloud_unverified_ip_accounts values (?,?,?)
      on conflict(ip_prefix_hash,user_id) do update set created_at = excluded.created_at`).bind(hash, account.user_id, now),
    env.DB.prepare(`insert into cloud_unverified_ip_windows values (?,?,?,1)
      on conflict(ip_prefix_hash,window_hour,kind) do update set count = count + 1`).bind(hash, hour, kind),
    env.DB.prepare(`select count(*) as week, sum(created_at >= ?) as day from cloud_unverified_ip_accounts
      where ip_prefix_hash = ? and created_at >= ?`).bind(now - DAY, hash, now - 7 * DAY),
    env.DB.prepare("select count from cloud_unverified_ip_windows where ip_prefix_hash = ? and window_hour = ? and kind = ?").bind(hash, hour, kind),
  ]);
  const { week, day } = counts.results[0] as { week: number; day: number };
  const cap = kind === "cloud_create" ? 10 : kind === "hosted_create" ? 15 : Infinity;
  const hard = day >= 20 || Number(window.results[0].count) > cap;
  if (hard) {
    logCloud("cloud.unverified_ip_rate_limited", { kind });
    captureCloudSafety(env, waitUntil, account.user_id, "unverified_ip_rate_limited", kind, now, { operation: kind });
  }
  // A fresh network cannot undo a prior restriction or a recent global trip.
  const soft = week > 3 || (kind === "cloud_create" && !hard && await tightenedBar(env, account.user_id, now));
  return { soft, refusal: hard ? fail("unverified_ip_rate_limited", "Connect GitHub or add a card to continue on this network.", 429) : null };
}

export async function tightenedBar(env: CloudDb, userId: string, now: number): Promise<boolean> {
  return !!await env.DB.prepare(`select 1 from cloud_accounts where user_id = ?1 and ${unverifiedSql()}
    and (exists (select 1 from cloud_settings where key = 'unverified_backstop_tripped_at' and updated_at > ?2)
      or exists (select 1 from cloud_unverified_ip_accounts mine where mine.user_id = ?1 and mine.created_at >= ?3
        and (select count(*) from cloud_unverified_ip_accounts other where other.ip_prefix_hash = mine.ip_prefix_hash and other.created_at >= ?3) > 3))`)
    .bind(userId, now - DAY, now - 7 * DAY).first();
}

export async function recordUnverifiedSpend(
  env: CloudEnv,
  userId: string,
  kind: Kind,
  micros: number,
  now: number,
  waitUntil?: CloudWaitUntil,
) {
  const statements = spendStatements(env, userId, kind, micros, now);
  if (!statements.length) return;
  const [charge] = await env.DB.batch(statements);
  if (charge.meta.changes) await evaluateUnverifiedSpendBackstop(env, now, waitUntil);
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
  ]);
}
