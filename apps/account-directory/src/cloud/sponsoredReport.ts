import type { CloudSponsoredFormat } from "./contract";
import { ALL, INDEX_REPORT_URL, PLACEMENTS, PLATFORM_URL, SPLIT_ARMS, type GravityEnv } from "./gravity";
import { IS_PREFETCHED_SQL, TURN_TTL_MS, UNSHOWN_AD_TTL_MS } from "./sponsoredTurns";
import { utcDay } from "./plans";
import { readCloudSettings } from "./settings";
import { reportCloudFailure } from "./store";
import { gravitySwitches, inferenceSwitch } from "./sponsoredSwitch";
import { adPriceReport, formatAdPriceReportLines } from "./adPrice";
import { fallbackReportLines } from "./freeModelsFallback";

// The owner's side of sponsored cards (`gravity.ts` serves them): the
// twice-hourly clean-up, the formats' A/B scoreboard, and the daily report's
// lines with what Gravity paid.

/* ---- The owner's report ---- */

/** How long a chat ADE Free Models served is kept: its cards need a day; its token totals stay a week. */
const FREE_MODEL_CHAT_KEEP_MS = 7 * 24 * 60 * 60_000;
/** DAEX Free Models' fallback spend rows (`freeModelsFallback.ts`): past a month of daily reports. */
const FREE_MODEL_SPEND_KEEP_MS = 35 * 24 * 60 * 60_000;
/** Pricing v3's proofs and price rows: two days, past the longest window (`ad_window_minutes`, a day at most). */
const AD_PROOF_KEEP_MS = 2 * 24 * 60 * 60_000;

/**
 * The clean-up, twice an hour (minutes 23 and 53, every account, whatever the
 * switch): a reply's answer older than a day, and where a person watched from
 * (IP address, user agent, device, OS) once that is a day old, a computer
 * since deleted included. Nothing outlives a day by more than 30 minutes, or
 * an hour when one run fails. Every other tick makes no query.
 */
export async function pruneSponsored(env: GravityEnv, scheduledTime: number): Promise<void> {
  const minute = new Date(scheduledTime).getUTCMinutes();
  if (minute !== 23 && minute !== 53) return;
  const now = scheduledTime;
  await env.DB.batch([
    env.DB.prepare("delete from cloud_sponsored_turns where created_at < ?").bind(now - TURN_TTL_MS),
    env.DB.prepare(`delete from cloud_sponsored_turns where ad_json is not null and ${IS_PREFETCHED_SQL} and shown_by = '' and hidden_at is null and created_at < ?`).bind(now - UNSHOWN_AD_TTL_MS),
    env.DB.prepare("delete from cloud_sponsored_viewers where seen_at < ?").bind(now - TURN_TTL_MS),
    // ADE Free Models (`freeModels.ts`): where a person watched a chat from, after a day; a chat served, after a week.
    env.DB.prepare("delete from cloud_free_model_viewers where seen_at < ?").bind(now - TURN_TTL_MS),
    env.DB.prepare("delete from cloud_free_model_chats where last_at < ?").bind(now - FREE_MODEL_CHAT_KEEP_MS),
    // The daily bar's rows (money, per account and in all, and what calls held), after 35 days.
    env.DB.prepare("delete from cloud_free_model_spend where day < ?").bind(utcDay(now - FREE_MODEL_SPEND_KEEP_MS)),
    env.DB.prepare("delete from cloud_free_model_holds where day < ?").bind(utcDay(now - FREE_MODEL_SPEND_KEEP_MS)),
    // Pricing v3 (`adPrice.ts`): a proof after two days (past any window; only its dedupe used it), and a
    // computer's or phone's row two days after its last change, unless it holds the work of a computer awake now.
    env.DB.prepare("delete from cloud_ad_proofs where at < ?").bind(now - AD_PROOF_KEEP_MS),
    env.DB.prepare("delete from cloud_cli_activity where updated_at < ?").bind(now - AD_PROOF_KEEP_MS),
    env.DB.prepare(`
      delete from cloud_ad_targets where updated_at < ? and (coalesce(full_work, '[]') = '[]'
        or not exists (select 1 from cloud_computers c where c.instance_id = cloud_ad_targets.target and c.deleted_at is null and c.awake_since is not null))
    `).bind(now - AD_PROOF_KEEP_MS),
  ]);
}

/* ---- The formats' A/B test ---- */

const FORMAT_WORDS: Record<CloudSponsoredFormat, string> = { below_reply: "under the reply", inline: "inline", above_prompt: "above the prompt box" };

/** Prefer an identifiable placement. A bare bottom_page combines chat and CLI. */
function formatOfPlacement(entry: Record<string, unknown>): keyof typeof PLACEMENTS | null {
  const formats = Object.keys(PLACEMENTS) as (keyof typeof PLACEMENTS)[];
  for (const key of [entry.placement_id, entry.slug, entry.placement]) {
    if (typeof key !== "string") continue;
    const match = formats.find((format) => key === PLACEMENTS[format].slug || key.endsWith(`-${PLACEMENTS[format].slug}`));
    if (match) return match;
  }
  const byType = formats.filter((format) => PLACEMENTS[format].placement === (entry.placement_id ?? entry.slug ?? entry.placement));
  return byType.length === 1 ? byType[0]! : null;
}

/**
 * The A/B scoreboard for the last `days` UTC days: each format's accounts
 * (its arm of the split, and their answers), ADE's own counts (card requests,
 * cards filled, cards hidden), and Gravity's per-placement report (views,
 * clicks, revenue), which pays on its own numbers. Gravity's part is null
 * when its report can't be read.
 */
export async function sponsoredAbReport(env: GravityEnv, now: number, days: number) {
  const settings = await readCloudSettings(env);
  const since = utcDay(now - (days - 1) * 24 * 60 * 60_000);
  const [counts, arms] = await Promise.all([
    env.DB.prepare("select kind, sum(count) as total from cloud_sponsored_days where user_id = ? and day >= ? and kind like 'ad_%:%' group by kind")
      .bind(ALL, since).all<{ kind: string; total: number }>(),
    env.DB.prepare(`
      select f.format, f.source, count(*) as accounts,
        coalesce(sum(c.consent = 'granted'), 0) as granted,
        -- A no a browser's Global Privacy Control made is no answer to the card's format.
        coalesce(sum(c.consent = 'declined' and c.source != 'gpc'), 0) as declined
      from cloud_sponsored_formats f left join cloud_sponsored_consent c on c.user_id = f.user_id
      group by f.format, f.source
    `).all<{ format: string; source: string; accounts: number; granted: number; declined: number }>(),
  ]);
  const total = new Map((counts.results ?? []).map((row) => [row.kind, row.total]));
  let gravity: Record<string, unknown>[] | null = null;
  if (env.GRAVITY_API_KEY?.trim()) {
    gravity = await fetch(`${PLATFORM_URL}/publisher-dashboard/placements?days=${days}`, {
      headers: { "x-api-key": env.GRAVITY_API_KEY.trim(), accept: "application/json" },
      signal: AbortSignal.timeout(10_000),
    }).then(async (response) => {
      const body = response.ok ? await response.json() as { placements?: unknown } : null;
      return Array.isArray(body?.placements) ? body.placements as Record<string, unknown>[] : null;
    }).catch(() => null);
  }
  const weights = settings.gravity_format_split.split("-").map(Number);
  const ratio = (part: number, whole: number) => (whole > 0 ? Math.round((part / whole) * 1000) / 1000 : null);
  const economics = (format: keyof typeof PLACEMENTS | null) => {
    const placements = gravity?.filter((entry) => formatOfPlacement(entry) === format) ?? null;
    const sum = (field: string) => (placements ?? []).reduce((acc, entry) => acc + (typeof entry[field] === "number" ? entry[field] as number : 0), 0);
    const impressions = sum("impressions");
    const clicks = sum("clicks");
    return placements ? { impressions, clicks, ctr: ratio(clicks, impressions), revenue: Math.round(sum("revenue") * 100) / 100 } : null;
  };
  return {
    format: settings.gravity_format,
    split: settings.gravity_format_split,
    days,
    since,
    gravityReadable: gravity != null,
    unallocatedGravity: economics(null),
    // CLI is a placement, never an experiment arm. Include timed and routed requests and retries.
    cliTop: {
      requests: total.get("ad_request:cli_top") ?? 0,
      fills: total.get("ad_fill:cli_top") ?? 0,
      hides: total.get("ad_hide:cli_top") ?? 0,
      gravity: economics("cli_top"),
    },
    arms: SPLIT_ARMS.map((format, index) => {
      const arm = (arms.results ?? []).filter((row) => row.format === format);
      const inTest = arm.find((row) => row.source === "split");
      const requests = total.get(`ad_request:${format}`) ?? 0;
      const fills = total.get(`ad_fill:${format}`) ?? 0;
      const hides = total.get(`ad_hide:${format}`) ?? 0;
      // A turn's second request (after the send's no card) in its own columns: `requests` and `fills` stay first requests.
      const retries = total.get(`ad_retry:${format}`) ?? 0;
      const retryFills = total.get(`ad_retry_fill:${format}`) ?? 0;
      return {
        format,
        name: FORMAT_WORDS[format],
        weight: weights[index] ?? 0,
        accounts: inTest?.accounts ?? 0,
        granted: inTest?.granted ?? 0,
        declined: inTest?.declined ?? 0,
        ownerSet: arm.find((row) => row.source === "owner")?.accounts ?? 0,
        requests,
        fills,
        fillRate: ratio(fills, requests),
        retries,
        retryFills,
        hides,
        hidesPerCard: ratio(hides, fills),
        gravity: economics(format),
      };
    }),
  };
}

export type SponsoredDayMetrics = {
  gravityAdsUsd: number | null;
  gravityIndexUsd: number | null;
  adImpressions: number | null;
  adClicks: number | null;
  adHides: number;
  adRequestsTotal: number;
  adFilledTotal: number;
  cloudPhoneAdRequests: number;
  cloudPhoneAdFilled: number;
  freeModelsAdRevenueUsd: number | null;
  freeModelsAdImpressions: number | null;
  freeModelsAdClicks: number | null;
  cloudPhoneAdRevenueUsd: number | null;
  cloudPhoneAdImpressions: number | null;
  cloudPhoneAdClicks: number | null;
  gaps: string[];
};

export type SponsoredDayReport = {
  lines: string[];
  metrics: SponsoredDayMetrics;
};

const roundUsd = (value: number): number => Math.round(value * 1_000_000) / 1_000_000;

/**
 * Single-read daily sponsored report for `day` (UTC): fetches D1 counters,
 * Gravity publisher stats, Gravity Index attributions, and `adPriceReport`
 * once, returning both the daily email lines and structured metrics for
 * `ade_owner_day`.
 */
export async function readSponsoredDayReport(
  env: GravityEnv,
  day: string,
  freeCostMicros: number | null,
): Promise<SponsoredDayReport> {
  const rows = (await env.DB.prepare("select kind, count from cloud_sponsored_days where day = ? and user_id = ?")
    .bind(day, ALL).all<{ kind: string; count: number }>()).results ?? [];
  const counts = new Map(rows.map((row) => [row.kind, row.count]));
  const { mode, live } = await gravitySwitches(env);
  const inference = await inferenceSwitch(env);
  const n = (kind: string) => counts.get(kind) ?? 0;

  const adHides = rows
    .filter((row) => row.kind === "card_hide" || row.kind.startsWith("ad_hide:"))
    .reduce((sum, row) => sum + (Number(row.count) || 0), 0);
  const gaps: string[] = [];
  // Every distinct Gravity ad request and fill counted once across reply, retry, timed/routed card, and coverage paths.
  // Placement breakdowns (`ad_request:<format>`, `ad_request:cli_top`) overlap `ad_request`/`fm_ad` and are not re-added.
  const freeModelsCardRequests = Math.min(n("card_request"), n("fm_card_request"));
  const freeModelsCardFilled = Math.min(n("card_fill"), n("fm_card_fill"));
  const freeModelsRetryFilled = Math.min(n("ad_retry_fill"), n("fm_ad_retry_fill"));
  if (n("card_request") > 0 && freeModelsCardRequests === 0 && n("fm_ad") > 0) {
    gaps.push("timed_card_product_split_approximate");
  }
  if (n("ad_retry_fill") > 0 && freeModelsRetryFilled === 0 && n("fm_ad_retry") > 0) {
    gaps.push("retry_fill_product_split_approximate");
  }
  const freeModelsAdRequests = n("fm_ad") + n("fm_ad_retry") + freeModelsCardRequests + n("fm_cover_request");
  const freeModelsAdFilled = n("fm_ad_fill") + freeModelsRetryFilled + freeModelsCardFilled + n("fm_cover_fill");
  const cloudPhoneAdRequests = n("ad_request") + n("ad_retry") + Math.max(0, n("card_request") - freeModelsCardRequests) + n("routed_request");
  const cloudPhoneAdFilled = Math.max(0, n("ad_fill") - n("fm_ad_fill"))
    + Math.max(0, n("ad_retry_fill") - freeModelsRetryFilled)
    + Math.max(0, n("card_fill") - freeModelsCardFilled);
  const adRequestsTotal = freeModelsAdRequests + cloudPhoneAdRequests;
  const adFilledTotal = freeModelsAdFilled + cloudPhoneAdFilled;

  let ads: Record<string, unknown> | null = null;
  let index: Record<string, unknown> | null = null;
  const key = env.GRAVITY_API_KEY?.trim();
  if (key) {
    const read = async (url: string): Promise<Record<string, unknown> | null> => {
      const response = await fetch(url, { headers: { "x-api-key": key, accept: "application/json" }, signal: AbortSignal.timeout(10_000) });
      return response.ok ? await response.json() as Record<string, unknown> : null;
    };
    [ads, index] = await Promise.all([
      read(`${PLATFORM_URL}/publisher-dashboard/stats?start_date=${day}&end_date=${day}`).catch(() => null),
      read(`${INDEX_REPORT_URL}?side=publisher&start_date=${day}&end_date=${day}`).catch(() => null),
    ]);
  } else {
    gaps.push("gravity_api_key_unset");
  }

  const adUsd = typeof ads?.totalRevenue === "number" && Number.isFinite(ads.totalRevenue) ? roundUsd(ads.totalRevenue) : null;
  const adImpressions = typeof ads?.totalImpressions === "number" && Number.isFinite(ads.totalImpressions) ? Math.round(ads.totalImpressions) : null;
  const adClicks = typeof ads?.totalClicks === "number" && Number.isFinite(ads.totalClicks) ? Math.round(ads.totalClicks) : null;
  const summary = index?.summary && typeof index.summary === "object" ? index.summary as Record<string, unknown> : null;
  const indexUsd = typeof summary?.revenue_cents === "number" && Number.isFinite(summary.revenue_cents) ? roundUsd(summary.revenue_cents / 100) : null;

  if (key) {
    if (adUsd == null) gaps.push("gravity_ads_unreadable");
    if (indexUsd == null) gaps.push("gravity_index_unreadable");
  }

  // Gravity's publisher dashboard reports impressions & clicks globally and by UI placement, not split by Free Models vs Cloud/Phone.
  gaps.push("ad_impressions_clicks_not_split_by_product");

  // Read `adPriceReport` once using the already-fetched Gravity ad revenue.
  let adPriceLines: string[] = [];
  let freeModelsAdRevenueUsd: number | null = null;
  let cloudPhoneAdRevenueUsd: number | null = null;
  try {
    const adPrice = await adPriceReport(env, Date.parse(`${day}T12:00:00Z`), 1, {
      prefetchedIncomeMicros: adUsd == null ? null : Math.round(adUsd * 1_000_000),
    });
    adPriceLines = formatAdPriceReportLines(adPrice);
    if (adUsd != null) {
      const totalProofs = adPrice.products.reduce((sum, row) => sum + row.replies, 0);
      if (adUsd === 0) {
        freeModelsAdRevenueUsd = 0;
        cloudPhoneAdRevenueUsd = 0;
      } else if (totalProofs > 0) {
        const fm = adPrice.products.find((row) => row.product === "free_model");
        const linux = adPrice.products.find((row) => row.product === "linux");
        const phone = adPrice.products.find((row) => row.product === "phone");
        freeModelsAdRevenueUsd = fm?.incomeMicros != null ? roundUsd(fm.incomeMicros / 1_000_000) : null;
        cloudPhoneAdRevenueUsd = linux?.incomeMicros != null && phone?.incomeMicros != null
          ? roundUsd((linux.incomeMicros + phone.incomeMicros) / 1_000_000)
          : null;
        gaps.push("ad_product_revenue_split_estimated_by_proof_share");
      } else {
        gaps.push("ad_product_revenue_split_no_proofs");
      }
    }
  } catch {
    adPriceLines = ["Ad price: the day's numbers couldn't be read."];
    gaps.push("ad_price_report_unreadable");
  }

  const metrics: SponsoredDayMetrics = {
    gravityAdsUsd: adUsd,
    gravityIndexUsd: indexUsd,
    adImpressions,
    adClicks,
    adHides,
    adRequestsTotal,
    adFilledTotal,
    cloudPhoneAdRequests,
    cloudPhoneAdFilled,
    freeModelsAdRevenueUsd,
    freeModelsAdImpressions: null,
    freeModelsAdClicks: null,
    cloudPhoneAdRevenueUsd,
    cloudPhoneAdImpressions: null,
    cloudPhoneAdClicks: null,
    gaps,
  };

  // Read first: a day's fallback spend shows even when the day has no other row.
  const fallback = await fallbackReportLines(env, day).catch((error: unknown) => {
    reportCloudFailure("cloud.free_models.fallback_report_failed", { message: error instanceof Error ? error.message : "unknown" });
    return ["DAEX Free Models fallback: the day's numbers couldn't be read."];
  });
  if (mode === "off" && inference.mode === "off" && rows.length === 0) {
    return { lines: fallback, metrics };
  }
  const lines = [
    `Sponsored (${mode}${live ? ", live" : ", test ads"}): ${n("ad_request")} ad requests, ${n("ad_fill")} filled; `
    + `${n("ad_retry") > 0 ? `${n("ad_retry")} second requests after a send's no card, ${n("ad_retry_fill")} filled; ` : ""}${n("card_request") + n("routed_request") > 0 ? `${n("card_request")} timed and ${n("routed_request")} routed card requests, ${n("card_fill")} filled, ${n("card_hide")} hidden; ` : ""}${n("index_request")} Index searches, ${n("index_pick")} picks.`,
  ];
  if (n("ad_request:cli_top") || n("ad_fill:cli_top") || n("ad_hide:cli_top")) {
    lines.push(`CLI top cards: ${n("ad_request:cli_top")} asked, ${n("ad_fill:cli_top")} filled, ${n("ad_hide:cli_top")} hidden.`);
  }
  const byFormat = SPLIT_ARMS.filter((format) => n(`ad_request:${format}`) + n(`ad_fill:${format}`) + n(`ad_hide:${format}`) > 0)
    .map((format) => `${FORMAT_WORDS[format]} ${n(`ad_request:${format}`)} asked, ${n(`ad_fill:${format}`)} filled, ${n(`ad_hide:${format}`)} hidden`);
  if (byFormat.length) lines.push(`Formats (${(await readCloudSettings(env)).gravity_format}): ${byFormat.join("; ")}.`);
  const refused = rows.filter((row) => row.kind.startsWith("fm_refused:") && row.count > 0)
    .sort((a, b) => b.count - a.count)
    .map((row) => `${row.kind.slice("fm_refused:free_models_".length) || row.kind} ${row.count}`);
  if (inference.mode !== "off" || n("fm_request") + n("fm_ad") + refused.length > 0) {
    const accounts = await env.DB.prepare("select count(*) as total from cloud_sponsored_days where day = ? and kind = 'fm_request' and user_id <> ? and count > 0")
      .bind(day, ALL).first<{ total: number }>();
    lines.push(
      `DAEX Free Models (${inference.mode}${inference.live ? ", live" : ", test ads"}): ${n("fm_request")} requests from ${accounts?.total ?? 0} accounts; `
      + `${n("fm_input_tokens")} tokens in (${n("fm_cached_input_tokens")} cached), ${n("fm_output_tokens")} out; `
      + `ads ${n("fm_ad")} asked, ${n("fm_ad_fill")} filled${n("fm_ad_retry") > 0 ? ` (and ${n("fm_ad_retry")} second requests)` : ""}; with no ads, ${n("fm_slowed")} accounts slowed and ${n("fm_paused")} paused; `
      + `refused ${refused.length ? refused.join(", ") : "none"}.`,
    );
  }
  lines.push(...fallback);
  lines.push(...adPriceLines);
  if (!key) return { lines, metrics };
  const freeCost = freeCostMicros == null ? "an unknown amount (couldn't be read)" : `$${(freeCostMicros / 1_000_000).toFixed(2)}`;
  lines.push(
    adUsd == null && indexUsd == null
      ? `Gravity's reports couldn't be read today. Free-plan cost: ${freeCost}.`
      : `Gravity paid ${adUsd == null ? "an unknown amount (report unreadable)" : `$${adUsd.toFixed(2)}`} for ads${adImpressions != null ? ` (${adImpressions} views, ${adClicks ?? 0} clicks)` : ""} and ${indexUsd == null ? "an unknown amount (report unreadable)" : `$${indexUsd.toFixed(2)}`} for the Index${typeof summary?.conversions === "number" ? ` (${summary.conversions} sign-ups)` : ""}, against ${freeCost} of free-plan cost.`,
  );
  return { lines, metrics };
}

/**
 * Lines for the owner's daily report: ADE's own counts of the day, and what
 * Gravity says the day paid (ads and the Index), against `freeCostMicros`, the
 * day's cost of free-plan use. With the switches off and no requests in the
 * day, only the fallback's line when it has one. Gravity's reports are best
 * effort: a failed read says so.
 */
export async function sponsoredReportLines(env: GravityEnv, day: string, freeCostMicros: number | null): Promise<string[]> {
  return (await readSponsoredDayReport(env, day, freeCostMicros)).lines;
}
