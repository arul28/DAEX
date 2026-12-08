import * as Sentry from "@sentry/cloudflare";
import { authenticate, type CallerTokenEnv } from "./callerToken";
import { refuseSignedOutMachine } from "./machineGrants";
import { logModelRegistryRefresh, logModelRegistryRequest } from "./logging";
import {
  MODEL_REGISTRY_AA_ATTRIBUTION,
  MODEL_REGISTRY_PATH,
  MODEL_REGISTRY_PRICE_CHANNELS,
  MODEL_REGISTRY_SCHEMA_VERSION,
  type ModelRegistryAgentRow,
  type ModelRegistryBugHuntRow,
  type ModelRegistryMediaKind,
  type ModelRegistryMediaRow,
  type ModelRegistryModality,
  type ModelRegistryModel,
  type ModelRegistryPrice,
  type ModelRegistrySnapshot,
  type ModelRegistrySourceStatus,
  type ModelRegistryUsageRow,
} from "./modelRegistryContract";
import { sha256Hex } from "./sinkUtils";

/**
 * The model registry: one snapshot a day of what each model scores, costs and
 * how fast it runs, served to signed-in ADE machines at `GET /router/registry`
 * for the model router.
 *
 * Public sources, read by the minute cron, at most once a day while it
 * keeps storing a snapshot. A refresh that stores nothing retries after a
 * growing backoff (ten minutes, doubling up to the daily interval), so a
 * persistent source failure is bounded rather than re-fetching every minute.
 *
 * - Artificial Analysis. `/leaderboards/models` embeds a row for every
 *   current model variant (297 on 2026-12-03) and an index of every release
 *   with its variants' names; a `/models/<slug>` page embeds the full record
 *   of each featured model (34); `/agents/coding-agents` embeds the Coding
 *   Agent Index rows; and three speech leaderboards embed their rows. Six page
 *   fetches per refresh, never more. There is no API for this data; the parser
 *   reads each page's own payload, so a redesign of the site can break it (one
 *   did, 2026-11-13). A broken parse is caught by the count checks below,
 *   never stored, and a failed source is reported to Sentry.
 * - models.dev `api.json`: per-token prices for each channel ADE bills
 *   through.
 * - T3 Code usage (slopalytics `t3-usage.json`): real use per app and model,
 *   also kept day by day in `t3_usage_daily`, since the file holds 30 days.
 * - Bug Hunt Bench `runs.csv`: bug-fixing results per model, effort and app.
 *
 * Failure isolation: a source that fails (HTTP error, too few records, a shape
 * the parser does not know) keeps the previous snapshot's data for that
 * source, and the snapshot records `ok: false` with the reason. A snapshot
 * with no models is never stored. The newest seven snapshots are kept.
 *
 * `MODEL_REGISTRY_REFRESH=0` stops every fetch at once; serving goes on from
 * the stored snapshots. See README, "Model registry".
 */

export type ModelRegistryEnv = CallerTokenEnv & {
  /** Optional in the type so a Worker without the binding answers 503 instead of throwing. */
  DB?: D1Database;
  /** `0` stops the daily refresh (no fetches at all). Anything else, or unset, refreshes. */
  MODEL_REGISTRY_REFRESH?: string;
};

export { MODEL_REGISTRY_PATH };

export const MODEL_REGISTRY_ERRORS = {
  unavailable: "model_registry_unavailable",
  methodNotAllowed: "model_registry_method_not_allowed",
} as const;

/**
 * The model page the refresh reads for full records. Any `/models/<slug>`
 * page carries the featured models' records (until 2026-10 it carried all).
 */
export const AA_MODELS_URL = "https://artificialanalysis.ai/models/gpt-6-luna";
/** One row per current model variant, plus the variant → family index. */
export const AA_LEADERBOARD_URL = "https://artificialanalysis.ai/leaderboards/models";
export const AA_CODING_AGENTS_URL = "https://artificialanalysis.ai/agents/coding-agents";
/** The speech leaderboards. Image and video arenas render in the browser and carry no data. */
export const AA_MEDIA_URLS: Record<ModelRegistryMediaKind, string> = {
  "text-to-speech": "https://artificialanalysis.ai/text-to-speech/models",
  "speech-to-text": "https://artificialanalysis.ai/speech-to-text/non-streaming",
  "speech-to-speech": "https://artificialanalysis.ai/speech-to-speech",
};
export const MODELS_DEV_URL = "https://models.dev/api.json";
export const MODEL_REGISTRY_USER_AGENT = "DAEX model registry (+https://daex.dev)";

/**
 * A refresh whose two model pages yield fewer variants than this together is
 * a broken parse, not a smaller catalog (the leaderboard alone had 297 rows on
 * 2026-12-03).
 */
export const MIN_AA_MODELS = 100;
/** Snapshots kept; older ones are deleted in the same batch as the insert. */
export const MODEL_REGISTRY_KEEP_SNAPSHOTS = 7;
/** A refresh runs when the newest snapshot is at least this old. */
export const MODEL_REGISTRY_REFRESH_INTERVAL_MS = 24 * 60 * 60_000;
/** After a refresh that stored nothing, the next attempt waits this long. */
export const MODEL_REGISTRY_RETRY_AFTER_MS = 10 * 60_000;
/**
 * How long a claim holds the refresh. It outlives any refresh (fetches time
 * out at `FETCH_TIMEOUT_MS` each), so an isolate that dies mid-run frees the
 * claim on its own and no two ticks ever refresh at once.
 */
export const MODEL_REGISTRY_CLAIM_TTL_MS = 15 * 60_000;
/**
 * D1 caps a row (and a single string value) at 2 MB. The real snapshot is
 * about 0.52 MB (2026-09-29). A body past this is refused, so a runaway source
 * can never make the insert fail, and the previous snapshot keeps serving.
 */
export const MAX_MODEL_REGISTRY_BODY_BYTES = 1_900_000;

const FETCH_TIMEOUT_MS = 60_000;
const encoder = new TextEncoder();

export function isModelRegistryRequest(url: URL): boolean {
  return url.pathname.replace(/\/+$/, "") === MODEL_REGISTRY_PATH;
}

// ---------------------------------------------------------------------------
// Artificial Analysis page parsing
// ---------------------------------------------------------------------------

const RSC_CHUNK_START = 'self.__next_f.push([1,"';

/**
 * The page's React Server Components payload as one string.
 *
 * Next.js writes the payload as `self.__next_f.push([1,"..."])` script chunks,
 * each a JSON-escaped string literal. A record can straddle two chunks, so the
 * chunks are decoded one by one and joined before anything is searched.
 * `JSON.parse` of the quoted literal is the exact inverse of how the server
 * wrote it, raw non-ASCII included (a byte-level `unicode_escape` decode
 * mangles UTF-8). A chunk that does not decode is dropped; the count checks
 * catch a page where that mattered.
 */
export function readRscPayload(html: string): string {
  const parts: string[] = [];
  let from = 0;
  for (;;) {
    const start = html.indexOf(RSC_CHUNK_START, from);
    if (start < 0) break;
    const bodyStart = start + RSC_CHUNK_START.length;
    let end = bodyStart;
    while (end < html.length) {
      const char = html.charCodeAt(end);
      if (char === 92 /* \ */) end += 2;
      else if (char === 34 /* " */) break;
      else end += 1;
    }
    try {
      parts.push(JSON.parse(`"${html.slice(bodyStart, end)}"`) as string);
    } catch {
      // Dropped; see above.
    }
    from = end + 1;
  }
  return parts.join("");
}

/**
 * The JSON value that starts at `start`, found by bracket depth outside
 * strings. Null when it never closes.
 */
function balancedJson(text: string, start: number): string | null {
  let depth = 0;
  let inString = false;
  for (let index = start; index < text.length; index += 1) {
    const char = text.charCodeAt(index);
    if (inString) {
      if (char === 92 /* \ */) index += 1;
      else if (char === 34 /* " */) inString = false;
    } else if (char === 34) {
      inString = true;
    } else if (char === 123 /* { */ || char === 91 /* [ */) {
      depth += 1;
    } else if (char === 125 /* } */ || char === 93 /* ] */) {
      depth -= 1;
      if (depth === 0) return text.slice(start, index + 1);
    }
  }
  return null;
}

type JsonObject = Record<string, unknown>;

function isObject(value: unknown): value is JsonObject {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

/**
 * Every object that starts with `startPattern` and has `requiredKey` as its
 * own key, deduplicated on `id`. The payload repeats a record where more than
 * one component uses it, sometimes with nested objects replaced by `$`
 * references, so the longest copy wins.
 */
function extractObjects(payload: string, startPattern: RegExp, requiredKey: string, idKey = "id"): JsonObject[] {
  const byId = new Map<string, { text: string; value: JsonObject }>();
  const pattern = new RegExp(startPattern.source, "g");
  for (let match = pattern.exec(payload); match; match = pattern.exec(payload)) {
    const text = balancedJson(payload, match.index);
    if (!text) continue;
    let value: unknown;
    try {
      value = JSON.parse(text);
    } catch {
      continue;
    }
    // Own key, not a substring: an outer object that merely CONTAINS a record
    // (a host row carrying its model) must not be read as one.
    const id = isObject(value) ? value[idKey] : undefined;
    if (!isObject(value) || !(requiredKey in value) || typeof id !== "string") continue;
    const previous = byId.get(id);
    if (!previous || text.length > previous.text.length) byId.set(id, { text, value });
  }
  return [...byId.values()].map((entry) => entry.value);
}

/** A finite number, else null. The payload writes absent values as `"$undefined"` or null. */
function num(value: unknown): number | null {
  return typeof value === "number" && Number.isFinite(value) ? value : null;
}

function str(value: unknown): string | null {
  return typeof value === "string" && value && !value.startsWith("$") ? value : null;
}

function field(value: unknown, key: string): unknown {
  return isObject(value) ? value[key] : undefined;
}

/**
 * What one Intelligence Index task cost: a record writes `{cost: {total}}`, a
 * leaderboard row the plain total.
 */
function indexTaskCost(value: unknown): number | null {
  return num(value) ?? num(field(field(value, "cost"), "total"));
}

function aaModel(record: JsonObject): ModelRegistryModel | null {
  const slug = str(record.slug);
  const name = str(record.name);
  if (!slug || !name) return null;
  // Speed and latency on AA's headline workload (`workloads` has 1k/10k/100k
  // prompt figures; `headline` is the one AA charts).
  const headline = record.headline;
  return {
    slug,
    releaseSlug: str(field(record.release, "slug")) ?? slug,
    name,
    shortName: str(record.shortName),
    creator: str(field(record.creator, "name")),
    releaseDate: str(record.releaseDate),
    deprecated: record.deprecated === true,
    effort: str(field(record.effort, "slug")),
    reasoning: record.isReasoning === true,
    openWeights: record.isOpenWeights === true,
    contextWindow: num(record.contextWindowTokens),
    intelligenceIndex: num(record.intelligenceIndex),
    // Artificial Analysis stopped marking estimated indices (2026-11).
    intelligenceIndexEstimated: record.intelligenceIndexIsEstimated === true,
    terminalBench40: num(record.terminalBench40),
    sciCode: num(record.scicode),
    longContextReasoning: num(record.lcr),
    humanitysLastExam: num(record.hle),
    gpqa: num(record.gpqa),
    ifBench: num(record.ifbench),
    costPerIndexTaskUsd: indexTaskCost(record.intelligenceIndexCostPerTask),
    secondsPerIndexTask: num(record.intelligenceIndexTimePerTask),
    outputTokensPerSecond: num(field(headline, "outputSpeed")),
    // Seconds to the first streamed chunk. For a reasoning model that does not
    // stream its thinking, that includes the whole hidden reasoning time:
    // Claude Opus 5.5 at max effort reads about 330 s here while it reads
    // about 4 s at low, and `timeToFirstAnswerToken` carries the same number.
    // Read it as "seconds until the user sees output".
    timeToFirstTokenSeconds: num(field(headline, "timeToFirstToken")),
    price: {
      input: num(record.price1mInputTokens),
      output: num(record.price1mOutputTokens),
      cacheRead: num(record.cacheHitPrice),
      // Records no longer carry it; `mergeArtificialAnalysisModels` fills it
      // from the variant's leaderboard row.
      cacheWrite: num(record.cacheWritePrice),
    },
    ...present({
      profile: "record",
      evals: numbers({
        ...evalScores(record, RECORD_EVAL_KEYS),
        briefcaseElo: field(field(record.briefcaseBreakdown, "overall"), "elo"),
        omniscienceHallucinationRate: record.omniscienceHallucinationRate,
        opennessIndex: field(record.openness, "opennessIndex"),
      }),
      domains: numbers(isObject(record.capabilities) ? record.capabilities : {}),
      personality: numbers(isObject(field(record.personalityBench, "indexScores"))
        ? field(record.personalityBench, "indexScores") as JsonObject
        : {}),
      modalities: modalities(record),
      license: str(record.licenseName),
      licenseCategory: str(record.openSourceCategorization),
      parametersBillions: num(record.parameters),
      activeParametersBillions: num(record.inferenceParametersActiveBillions),
      sizeClass: str(record.sizeClass),
      knowledgeCutoff: str(record.knowledgeCutoffDate),
      timeToFirstAnswerTokenSeconds: num(field(headline, "timeToFirstAnswerToken")),
      outputTokensPerIndexTask: num(field(record.intelligenceIndexOutputTokensPerTask, "output")),
    }),
  };
}

/** `MODEL_REGISTRY_EVALS` key → the record's key, where the two differ only by name. */
const RECORD_EVAL_KEYS: Record<string, string> = {
  terminalBench21: "terminalBench21",
  terminalBenchHard: "terminalbenchHard",
  terminalBenchScience: "terminalBenchScience",
  critPt: "critpt",
  mmmuPro: "mmmuPro",
  apexAgents: "apexAgents",
  analystAgent: "analystAgent",
  tau2Bench: "tau2",
  tauBanking: "tauBanking",
  itBenchSre: "itBenchSre",
  harveyLab: "harveyLab",
  frontierCode: "frontierCode",
  enterpriseOpsGym: "enterpriseOpsGym",
  automationBench: "automationBenchPartialScore",
  gdpPdf: "gdpPdfAllPass",
  gdpvalElo: "gdpval",
  aa3dElo: "aa3dElo",
  mlcr: "mlcrOverall",
  omniscienceIndex: "omniscience",
  omniscienceAccuracy: "omniscienceAccuracy",
  aime25: "aime25",
  liveCodeBench: "livecodebench",
};

/**
 * `MODEL_REGISTRY_EVALS` key → the key in a leaderboard row's `scores`. Checked
 * against the records on 2026-12-03: each pair carries the same number.
 * `gdpval-aa-normalized` is the GDPval Elo despite its name (the record's
 * `gdpval`); the normalized fraction is no longer published.
 */
const ROW_EVAL_KEYS: Record<string, string> = {
  terminalBench21: "terminalbench-2-1",
  terminalBenchHard: "terminalbench-hard",
  terminalBenchScience: "terminal-bench-science",
  critPt: "critpt",
  mmmuPro: "mmmu-pro",
  apexAgents: "apex-agents-aa",
  analystAgent: "aa-analyst-agent",
  tau2Bench: "tau2-bench",
  tauBanking: "tau3-banking",
  itBenchSre: "itbench-aa",
  harveyLab: "harvey-lab-aa",
  frontierCode: "frontiercode",
  enterpriseOpsGym: "enterprise-ops-gym-aa",
  automationBench: "automationbench-aa",
  gdpPdf: "gdp-pdf",
  gdpvalElo: "gdpval-aa-normalized",
  briefcaseElo: "aa-briefcase",
  aa3dElo: "aa-3d",
  mlcr: "mlcr-aa",
  omniscienceAccuracy: "omniscience-accuracy",
  aime25: "aime-2025",
  liveCodeBench: "livecodebench",
};

function evalScores(source: JsonObject, keys: Record<string, string>): Record<string, unknown> {
  return Object.fromEntries(Object.entries(keys).map(([key, sourceKey]) => [key, source[sourceKey]]));
}

/** The finite numbers of `values`, or undefined when there are none. */
function numbers(values: Record<string, unknown>): Record<string, number> | undefined {
  const entries = Object.entries(values)
    .map(([key, value]) => [key, num(value)] as const)
    .filter((entry): entry is readonly [string, number] => entry[1] !== null);
  return entries.length ? Object.fromEntries(entries) : undefined;
}

/** The fields of `values` that have a value: the profile leaves out what it lacks. */
function present<T extends Record<string, unknown>>(values: T): Partial<{ [K in keyof T]: NonNullable<T[K]> }> {
  return Object.fromEntries(
    Object.entries(values).filter(([, value]) => value !== null && value !== undefined),
  ) as Partial<{ [K in keyof T]: NonNullable<T[K]> }>;
}

const MODALITIES: Array<[ModelRegistryModality, string]> = [
  ["text", "Text"],
  ["image", "Image"],
  ["speech", "Speech"],
  ["video", "Video"],
];

function modalities(record: JsonObject): ModelRegistryModel["modalities"] {
  if (typeof record.inputModalityText !== "boolean") return undefined;
  return {
    input: MODALITIES.filter(([, key]) => record[`inputModality${key}`] === true).map(([modality]) => modality),
    output: MODALITIES.filter(([, key]) => record[`outputModality${key}`] === true).map(([modality]) => modality),
  };
}

const AA_MODEL_START = /\{"id":"[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}","slug":"/;
const AA_AGENT_START = /\{"id":"[0-9a-f]{32}","isDefault":/;

/**
 * Every full model record on an Artificial Analysis model page, sorted by
 * slug. A record has `intelligenceIndex` as its own key; the reference stubs
 * and the creator objects that share its `{"id","slug"` start do not.
 */
export function parseArtificialAnalysisModels(html: string): ModelRegistryModel[] {
  return extractObjects(readRscPayload(html), AA_MODEL_START, "intelligenceIndex")
    .map(aaModel)
    .filter((model): model is ModelRegistryModel => model !== null)
    .sort(bySlug);
}

function bySlug(left: { slug: string }, right: { slug: string }): number {
  return left.slug < right.slug ? -1 : left.slug > right.slug ? 1 : 0;
}

/** The first array after one of `key`'s occurrences whose items all pass `accept`. */
function arrayAfter(payload: string, key: string, accept: (item: unknown) => boolean): unknown[] | null {
  for (let at = payload.indexOf(key); at >= 0; at = payload.indexOf(key, at + key.length)) {
    const start = at + key.length;
    if (payload[start] !== "[") continue;
    const text = balancedJson(payload, start);
    try {
      const value: unknown = text ? JSON.parse(text) : null;
      if (Array.isArray(value) && value.length && value.every(accept)) return value;
    } catch {
      // Not this occurrence.
    }
  }
  return null;
}

const AA_LEADERBOARD_ROWS_KEY = '"initialModels":';
const AA_RELEASES_KEY = '"releases":';
const AA_EFFORTS = ["minimal", "low", "medium", "high", "xhigh", "max"];

/** One leaderboard row: a current variant, named but without its own slug. */
function isLeaderboardRow(item: unknown): item is JsonObject {
  return !!str(field(item, "name")) && !!str(field(field(item, "release"), "slug")) && isObject(field(item, "scores"));
}

function isRelease(item: unknown): item is JsonObject {
  return !!str(field(item, "slug")) && Array.isArray(field(item, "modelNames"));
}

/** A variant AA lists now, with the slug the registry gives it (see `assignVariantSlugs`). */
export type ArtificialAnalysisVariant = {
  slug: string;
  releaseSlug: string;
  releaseDate: string | null;
  deprecated: boolean | null;
};

export type ArtificialAnalysisIndex = {
  /** Variant name → variant: every variant the leaderboard page names. */
  variants: Map<string, ArtificialAnalysisVariant>;
  /** Release slug → release, current and deprecated (546 on 2026-12-03). */
  releases: Map<string, { releaseDate: string | null; deprecated: boolean | null }>;
};

function slugify(text: string): string {
  return text.toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/^-+|-+$/g, "");
}

/** The last parenthesized part of a name, `Max, Default Fallback` in `Claude Opus 5.5 (Max, Default Fallback)`. */
function nameSuffix(name: string): string | null {
  return /\(([^()]*)\)\s*$/.exec(name)?.[1]?.trim() || null;
}

/** The suffix's first word, slugged: `max`, `xhigh`, `non-reasoning`. */
function suffixWord(name: string): string | null {
  const first = nameSuffix(name)?.split(",")[0];
  return first ? slugify(first) || null : null;
}

/**
 * The effort a name ends with: `Claude Opus 5.5 (High, Default Fallback)` is
 * `high`. Only for a variant no full record ever named; on 2026-10-20 this
 * agreed with the records on 676 of 691 variants, and the 15 others have no
 * effort word in the name at all (null, never a wrong level).
 */
function effortFromName(name: string): string | null {
  const word = nameSuffix(name)?.split(/[\s,]/)[0]?.toLowerCase();
  return word && AA_EFFORTS.includes(word) ? word : null;
}

/** The name with the highest effort word, else the first: the one a release's bare slug goes to. */
function bareSlugName(names: readonly string[]): string | undefined {
  let best = names[0];
  let bestRank = -1;
  for (const name of names) {
    const rank = AA_EFFORTS.indexOf(effortFromName(name) ?? "");
    if (rank > bestRank) [best, bestRank] = [name, rank];
  }
  return best;
}

type KnownVariant = Pick<ModelRegistryModel, "slug" | "name" | "releaseSlug">;

/**
 * Variant name → slug for every release. Since 2026-11 the leaderboard names
 * its variants but gives only the release's slug, and the desktop router keys
 * routes on variant slugs, so a slug once given must never move:
 *
 * 1. A name `known` has (a full record's real slug, or the previous
 *    snapshot's) keeps that slug.
 * 2. A new name whose release had a variant of the same suffix word under an
 *    older name AA no longer lists (`(Max)` renamed `(Max, Default Fallback)`)
 *    takes over that slug; so does a release's one new name when the release
 *    has one such older name (`GLM-5.3-Flash` renamed `GLM-5.3-Flash (Max)`).
 * 3. Otherwise AA's own pattern: the release's slug for the highest-effort
 *    name (when no other variant holds it), and `<release>-<suffix word>` for
 *    the rest (`claude-fable-5-2-high`). Tried leave-one-out against the 385
 *    names with a known slug on 2026-12-03, this named 353 right, and 150 of
 *    the 151 of releases since 2026-06; the misses are older families AA
 *    slugged by hand (`claude-3-7-sonnet-thinking`).
 *
 * A slug some other name already holds is never given twice.
 */
function assignVariantSlugs(
  releases: ReadonlyArray<{ slug: string; names: readonly string[] }>,
  known: readonly KnownVariant[],
): Map<string, string> {
  const knownSlug = new Map(known.map((model) => [model.name, model.slug]));
  // A known slug is only ever given back to its own variant (steps 1 and 2):
  // an old variant AA no longer lists may still be carried under it.
  const reserved = new Set(knownSlug.values());
  const listed = new Set(releases.flatMap((release) => release.names));
  const renamed = new Map<string, string | null>();
  const unlisted = new Map<string, Set<string>>();
  for (const model of known) {
    if (listed.has(model.name)) continue;
    unlisted.set(model.releaseSlug, (unlisted.get(model.releaseSlug) ?? new Set()).add(model.slug));
    const word = suffixWord(model.name);
    if (!word) continue;
    const key = `${model.releaseSlug}\n${word}`;
    renamed.set(key, renamed.has(key) && renamed.get(key) !== model.slug ? null : model.slug);
  }
  const slugs = new Map<string, string>();
  const given = new Set<string>();
  const give = (name: string, slug: string | null | undefined, own = false): boolean => {
    if (!slug || given.has(slug) || (reserved.has(slug) && !own)) return false;
    slugs.set(name, slug);
    given.add(slug);
    return true;
  };
  // Known names first, across every release, so no derived slug can take one.
  for (const release of releases) for (const name of release.names) give(name, knownSlug.get(name), true);
  for (const release of releases) {
    const fresh = release.names.filter((name) => !slugs.has(name));
    if (!fresh.length) continue;
    const unplaced = fresh.filter((name) => !give(name, renamed.get(`${release.slug}\n${suffixWord(name)}`), true));
    const older = [...unlisted.get(release.slug) ?? []].filter((slug) => !given.has(slug));
    if (unplaced.length === 1 && older.length === 1 && give(unplaced[0]!, older[0], true)) continue;
    const bare = given.has(release.slug) || reserved.has(release.slug) ? undefined : bareSlugName(unplaced);
    for (const name of unplaced) {
      if (name === bare && give(name, release.slug)) continue;
      const suffix = nameSuffix(name);
      const word = suffixWord(name);
      if (word && give(name, `${release.slug}-${word}`)) continue;
      if (suffix && give(name, `${release.slug}-${slugify(suffix)}`)) continue;
      give(name, slugify(name));
    }
  }
  return slugs;
}

/**
 * The leaderboard page's index: every release AA lists, current and
 * deprecated, with the names of its variants, and each variant's slug (see
 * `assignVariantSlugs`; `known` is the previous snapshot's models, then the
 * full records, which win). A row whose name no release lists joins its own
 * row's release. Null when the page has no release list.
 */
export function parseArtificialAnalysisVariantIndex(
  html: string,
  known: readonly KnownVariant[],
): ArtificialAnalysisIndex | null {
  const payload = readRscPayload(html);
  const releaseList = arrayAfter(payload, AA_RELEASES_KEY, isRelease) as JsonObject[] | null;
  if (!releaseList) return null;
  const rows = (arrayAfter(payload, AA_LEADERBOARD_ROWS_KEY, isLeaderboardRow) ?? []) as JsonObject[];
  const releases = new Map<string, { releaseDate: string | null; deprecated: boolean | null }>();
  const names = new Map<string, string[]>();
  for (const release of releaseList) {
    const slug = str(release.slug)!;
    releases.set(slug, {
      releaseDate: str(release.releaseDate),
      deprecated: typeof release.deprecated === "boolean" ? release.deprecated : null,
    });
    names.set(slug, (release.modelNames as unknown[]).map(str).filter((name): name is string => name !== null));
  }
  const releaseOf = new Map([...names].flatMap(([slug, list]) => list.map((name) => [name, slug] as const)));
  for (const row of rows) {
    const name = str(row.name)!;
    const slug = str(field(row.release, "slug"))!;
    if (releaseOf.has(name)) continue;
    releaseOf.set(name, slug);
    names.set(slug, [...names.get(slug) ?? [], name]);
  }
  const slugs = assignVariantSlugs([...names].map(([slug, list]) => ({ slug, names: list })), known);
  const variants = new Map<string, ArtificialAnalysisVariant>();
  for (const [name, releaseSlug] of releaseOf) {
    const slug = slugs.get(name);
    if (!slug) continue;
    const release = releases.get(releaseSlug);
    variants.set(name, {
      slug,
      releaseSlug,
      releaseDate: release?.releaseDate ?? null,
      deprecated: release?.deprecated ?? null,
    });
  }
  return { variants, releases };
}

function aaLeaderboardModel(
  row: JsonObject,
  variant: ArtificialAnalysisVariant,
  previous: ModelRegistryModel | undefined,
): ModelRegistryModel | null {
  const name = str(row.name);
  if (!name) return null;
  const scores = isObject(row.scores) ? row.scores : {};
  const nonHallucination = num(scores["omniscience-non-hallucination"]);
  // Evals the row does not publish keep their value from an earlier full record.
  const kept = Object.entries(previous?.evals ?? {})
    .filter(([key]) => !(key in ROW_EVAL_KEYS) && key !== "omniscienceIndex" && key !== "omniscienceHallucinationRate");
  return {
    ...previous,
    slug: variant.slug,
    releaseSlug: variant.releaseSlug,
    name,
    shortName: str(row.shortName),
    creator: str(row.modelCreatorName) ?? previous?.creator ?? null,
    releaseDate: variant.releaseDate ?? previous?.releaseDate ?? null,
    deprecated: row.deprecated === true,
    effort: previous ? previous.effort : effortFromName(name),
    reasoning: row.isReasoning === true,
    openWeights: row.isOpenWeights === true,
    contextWindow: num(row.contextWindowTokens),
    intelligenceIndex: num(row.intelligenceIndex),
    intelligenceIndexEstimated: row.intelligenceIndexIsEstimated === true,
    terminalBench40: num(scores["terminalbench-4-0"]),
    sciCode: num(scores.scicode),
    longContextReasoning: num(scores["artificial-analysis-long-context-reasoning"]),
    humanitysLastExam: num(scores["humanitys-last-exam"]),
    gpqa: num(scores["gpqa-diamond"]),
    ifBench: num(scores.ifbench),
    costPerIndexTaskUsd: indexTaskCost(row.intelligenceIndexCostPerTask),
    secondsPerIndexTask: num(row.intelligenceIndexTimePerTask),
    outputTokensPerSecond: num(row.outputSpeed),
    timeToFirstTokenSeconds: num(row.timeToFirstToken),
    price: {
      input: num(row.price1mInputTokens),
      output: num(row.price1mOutputTokens),
      cacheRead: num(row.cacheHitPrice),
      cacheWrite: num(row.cacheWritePrice),
    },
    profile: "leaderboard",
    evals: numbers({
      ...Object.fromEntries(kept),
      ...evalScores(scores, ROW_EVAL_KEYS),
      omniscienceIndex: row.omniscience,
      omniscienceHallucinationRate: nonHallucination === null ? null : 1 - nonHallucination,
    }),
    parametersBillions: num(row.parameters) ?? previous?.parametersBillions,
    timeToFirstAnswerTokenSeconds: num(row.timeToFirstAnswerToken) ?? undefined,
    endToEndSeconds: undefined,
  };
}

/**
 * Every row of `/leaderboards/models` (one per current variant), sorted by
 * slug. A row has no slug, effort or release date of its own: the slug and
 * date come from the page's index, the effort from `previous` (the last
 * snapshot's same slug) or else the name, and the fields only a full record
 * has stay from `previous`. A row the index cannot name is left out.
 */
export function parseArtificialAnalysisLeaderboard(
  html: string,
  index: ArtificialAnalysisIndex | null,
  previous: readonly ModelRegistryModel[],
): ModelRegistryModel[] {
  if (!index) return [];
  const previousBySlug = new Map(previous.map((model) => [model.slug, model]));
  const rows = (arrayAfter(readRscPayload(html), AA_LEADERBOARD_ROWS_KEY, isLeaderboardRow) ?? []) as JsonObject[];
  return rows
    .map((row) => {
      const variant = index.variants.get(str(row.name) ?? "");
      return variant ? aaLeaderboardModel(row, variant, previousBySlug.get(variant.slug)) : null;
    })
    .filter((model): model is ModelRegistryModel => model !== null)
    .sort(bySlug);
}

/** Top-level figures a full record may lack and its leaderboard row has. */
const ROW_FILL_KEYS = [
  "contextWindow", "intelligenceIndex", "terminalBench40", "sciCode", "longContextReasoning", "humanitysLastExam",
  "gpqa", "ifBench", "costPerIndexTaskUsd", "secondsPerIndexTask", "outputTokensPerSecond", "timeToFirstTokenSeconds",
] as const satisfies ReadonlyArray<keyof ModelRegistryModel>;

/** A full record, with the figures it lacks taken from the same variant's leaderboard row. */
function fillFromRow(record: ModelRegistryModel, row: ModelRegistryModel | undefined): ModelRegistryModel {
  if (!row) return record;
  const filled: ModelRegistryModel = { ...record, price: { ...record.price } };
  for (const key of ROW_FILL_KEYS) filled[key] = record[key] ?? row[key];
  for (const key of ["input", "output", "cacheRead", "cacheWrite"] as const) filled.price[key] = record.price[key] ?? row.price[key];
  // Only the scores the row itself publishes, not the ones it keeps from an
  // earlier snapshot: the record is the fresher copy.
  const fresh = Object.entries(row.evals ?? {}).filter(([key]) => key in ROW_EVAL_KEYS || key.startsWith("omniscience"));
  const evals = { ...Object.fromEntries(fresh), ...record.evals };
  if (Object.keys(evals).length) filled.evals = evals;
  return filled;
}

/**
 * One model list from both model pages and the previous snapshot. A full
 * record wins over a leaderboard row of the same slug and takes from it only
 * what it lacks. A previous variant that neither page has is carried
 * (`profile: "carried"`, deprecated as its release now is) while the index
 * still lists its name or its release, and dropped once Artificial Analysis
 * lists neither. With no index, every previous variant is carried.
 */
export function mergeArtificialAnalysisModels(
  records: readonly ModelRegistryModel[],
  leaderboard: readonly ModelRegistryModel[],
  index: ArtificialAnalysisIndex | null,
  previous: readonly ModelRegistryModel[],
): ModelRegistryModel[] {
  const merged = new Map<string, ModelRegistryModel>();
  for (const model of leaderboard) merged.set(model.slug, model);
  for (const model of records) merged.set(model.slug, fillFromRow(model, merged.get(model.slug)));
  for (const model of previous) {
    if (merged.has(model.slug)) continue;
    const listed = index?.variants.get(model.name) ?? index?.releases.get(model.releaseSlug);
    if (index && !listed) continue;
    merged.set(model.slug, { ...model, deprecated: listed?.deprecated ?? model.deprecated, profile: "carried" });
  }
  return [...merged.values()].sort(bySlug);
}

// ---------------------------------------------------------------------------
// Speech leaderboards
// ---------------------------------------------------------------------------

const AA_MEDIA_ROW_START = /\{"id":"[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}","name":"/;
/** A key only a row of that leaderboard has as its own. */
const AA_MEDIA_ROW_KEY: Record<ModelRegistryMediaKind, string> = {
  "text-to-speech": "pricePer1mCharacters",
  "speech-to-text": "aaWerIndex",
  "speech-to-speech": "bbaScore",
};

function mediaScores(kind: ModelRegistryMediaKind, row: JsonObject): Record<string, unknown> {
  const performance = row.performance;
  switch (kind) {
    case "text-to-speech":
      return {
        qualityElo: field(row.model, "qualityElo"),
        pricePer1mCharacters: row.pricePer1mCharacters,
        charactersPerSecond: field(performance, "medianCharactersPerSecond"),
        generationSeconds: field(performance, "medianGenerationTimeSeconds"),
      };
    case "speech-to-text":
      return {
        werIndex: row.aaWerIndex,
        aaSttWer: row.aaSttDatasetWer,
        voxPopuliWer: row.voxpopuliCleanedWer,
        earnings22Wer: row.earnings22CleanedWer,
        pricePer1kMinutes: row.pricePer1kMinutes,
        speedFactor: field(performance, "medianSpeedFactor"),
      };
    case "speech-to-speech":
      return {
        qualityIndex: row.stsQualityIndex,
        bigBenchAudio: row.bbaScore,
        fullDuplexBench: row.fdbScore,
        tauVoice: row.tauVoiceAggScore,
        timeToFirstAudioSeconds: row.timeToFirstAudioSeconds,
        costPerHourInputAudio: row.costPerHourOfInputAudio,
        pricePerHourInput: row.pricePerHourInput,
        pricePerHourOutput: row.pricePerHourOutput,
      };
  }
}

/** Every row of one speech leaderboard page, sorted by model then id. `modelSlug` is set by `linkMediaRows`. */
export function parseArtificialAnalysisMedia(kind: ModelRegistryMediaKind, html: string): ModelRegistryMediaRow[] {
  return extractObjects(readRscPayload(html), AA_MEDIA_ROW_START, AA_MEDIA_ROW_KEY[kind])
    .map((row): ModelRegistryMediaRow | null => {
      const id = str(row.id);
      const model = str(field(row.model, "name"));
      if (!id || !model) return null;
      const openWeights = field(row.model, kind === "speech-to-speech" ? "openSource" : kind === "speech-to-text" ? "openWeights" : "isOpenWeights");
      return {
        kind,
        id,
        model,
        host: str(field(row.host, "name")),
        releaseDate: str(field(row.model, "releaseDate")),
        openWeights: typeof openWeights === "boolean" ? openWeights : null,
        modelSlug: null,
        scores: numbers(mediaScores(kind, row)) ?? {},
      };
    })
    .filter((row): row is ModelRegistryMediaRow => row !== null)
    .sort((left, right) => left.model.localeCompare(right.model) || (left.id < right.id ? -1 : 1));
}

/**
 * Links each speech row to the LLM variant whose name or short name is exactly
 * the row's model name. A name two variants share links to none: never a guess.
 */
export function linkMediaRows(rows: readonly ModelRegistryMediaRow[], models: readonly ModelRegistryModel[]): ModelRegistryMediaRow[] {
  const byName = new Map<string, string | null>();
  for (const model of models) {
    for (const label of new Set([model.name, model.shortName])) {
      if (!label) continue;
      const existing = byName.get(label);
      byName.set(label, existing === undefined || existing === model.slug ? model.slug : null);
    }
  }
  return rows.map((row) => ({ ...row, modelSlug: byName.get(row.model) ?? null }));
}// ---------------------------------------------------------------------------
// Coding Agent Index
// ---------------------------------------------------------------------------

function matchKey(label: string): string {
  return label.toLowerCase().replace(/[^a-z0-9]/g, "");
}

/**
 * Name → slug over every record's `shortName` and `name`. A key two records
 * share maps to null: an ambiguous name is never guessed. A release with one
 * variant also answers to its release slug (`GLM-5.3-Flash` for
 * `GLM-5.3-Flash (Max)`), unless a name already holds that key.
 */
function modelNameIndex(models: ModelRegistryModel[]): Map<string, string | null> {
  const index = new Map<string, string | null>();
  const releases = new Map<string, string | null>();
  for (const model of models) {
    for (const label of [model.shortName, model.name]) {
      if (!label) continue;
      const key = matchKey(label);
      if (!key) continue;
      const existing = index.get(key);
      if (existing === undefined) index.set(key, model.slug);
      else if (existing !== model.slug) index.set(key, null);
    }
    releases.set(model.releaseSlug, releases.has(model.releaseSlug) ? null : model.slug);
  }
  for (const [releaseSlug, slug] of releases) {
    const key = matchKey(releaseSlug);
    if (slug && key && !index.has(key)) index.set(key, slug);
  }
  return index;
}

/**
 * The variant an agent row ran, or null.
 *
 * The row's model label and the model records name the same variant
 * differently: `Sonnet 5.5 (max)` against `Claude Sonnet 5.5 (max with
 * fallback)`, `GLM-5.3 ({'reasoning_effort': 'max'})` against `GLM-5.3 (max)`.
 * The label is normalized, then matched exactly (letters and digits only)
 * against each record's short and long name, with and without a `Claude `
 * prefix and a ` with fallback` effort suffix. Failing that, the row's own
 * `hostModelSlug` (`zai_glm-5-3`) names a record exactly once the host prefix
 * is dropped. Anything else is null.
 */
function agentModelSlug(
  modelLabel: string,
  hostModelSlug: string | null,
  index: Map<string, string | null>,
  slugs: Set<string>,
): string | null {
  // The effort dict repeats an effort the label may already name
  // (`GPT-6 Luna (max) ({'reasoning_effort': 'max'})`); it only stands in for
  // one when the label has none (`GLM-5.3 ({...})`).
  const label = modelLabel
    .replace(/\s*\(\{[^)]*?:\s*'([^']+)'\s*\}\)/g, (_match, effort: string, offset: number, whole: string) =>
      /\)\s*$/.test(whole.slice(0, offset)) ? "" : ` (${effort})`)
    .replace(/\s*\(with fallback\)/gi, "")
    .trim();
  const candidates: string[] = [];
  for (const base of [label, `Claude ${label}`]) {
    candidates.push(base, base.replace(/\(([^()]+)\)\s*$/, "($1 with fallback)"));
  }
  for (const candidate of candidates) {
    const slug = index.get(matchKey(candidate));
    if (slug) return slug;
  }
  const hostSlug = hostModelSlug?.includes("_") ? hostModelSlug.slice(hostModelSlug.indexOf("_") + 1) : null;
  return hostSlug && slugs.has(hostSlug) ? hostSlug : null;
}

function aaAgentRow(
  row: JsonObject,
  index: Map<string, string | null>,
  slugs: Set<string>,
): ModelRegistryAgentRow | null {
  const id = str(row.id);
  const agent = str(field(row.display, "agent")) ?? str(row.agentName);
  const label = str(row.displayLabel);
  if (!id || !agent || !label) return null;
  // `displayLabel` is "<agent> - <model>" and keeps the effort dict that
  // `display.model` sometimes drops; prefer it for the model half.
  const prefix = `${agent} - `;
  const modelLabel = label.startsWith(prefix) ? label.slice(prefix.length) : str(field(row.display, "model")) ?? label;
  const pair = /\s\+\s/.test(modelLabel);
  const mean = field(row, "mean");
  const wallSeconds = num(field(mean, "agentWallTimeSec"));
  return {
    id,
    agent,
    label,
    modelSlug: pair ? null : agentModelSlug(modelLabel, str(row.hostModelSlug), index, slugs),
    pair,
    score: num(field(mean, "reward")) ?? num(row.indexScore),
    evals: (Array.isArray(row.evals) ? row.evals : [])
      .filter(isObject)
      .map((entry) => ({ name: str(entry.datasetIndexName) ?? "", score: num(field(entry.mean, "reward")) }))
      .filter((entry) => entry.name),
    costUsdPerTask: num(field(mean, "costUsd")),
    minutesPerTask: wallSeconds === null ? null : wallSeconds / 60,
    stepsPerTask: num(field(mean, "steps")),
    cacheHitRate: num(field(mean, "cacheHitRate")),
    tokensPerTask: num(field(mean, "totalTokens")),
  };
}

/**
 * Every Coding Agent Index row on the coding-agents page, each mapped to the
 * model variant it ran when the name says so exactly (see `agentModelSlug`).
 * Sorted by score, best first, then id.
 */
export function parseArtificialAnalysisAgents(html: string, models: ModelRegistryModel[]): ModelRegistryAgentRow[] {
  const index = modelNameIndex(models);
  const slugs = new Set(models.map((model) => model.slug));
  return extractObjects(readRscPayload(html), AA_AGENT_START, "agentName")
    .map((row) => aaAgentRow(row, index, slugs))
    .filter((row): row is ModelRegistryAgentRow => row !== null)
    .sort((left, right) => (right.score ?? -1) - (left.score ?? -1) || (left.id < right.id ? -1 : 1));
}

// ---------------------------------------------------------------------------
// models.dev prices
// ---------------------------------------------------------------------------

function modelsDevPrice(cost: JsonObject): ModelRegistryPrice {
  const price: ModelRegistryPrice = {
    input: num(cost.input),
    output: num(cost.output),
    cacheRead: num(cost.cache_read),
    cacheWrite: num(cost.cache_write),
  };
  // `context_over_200k` is models.dev's older spelling of the first context
  // tier and repeats it; only `tiers` is read.
  const tiers = (Array.isArray(cost.tiers) ? cost.tiers : [])
    .filter(isObject)
    .filter((tier) => field(tier.tier, "type") === "context" && num(field(tier.tier, "size")) !== null)
    .map((tier) => ({
      aboveContextTokens: num(field(tier.tier, "size"))!,
      input: num(tier.input),
      output: num(tier.output),
      cacheRead: num(tier.cache_read),
      cacheWrite: num(tier.cache_write),
    }))
    .sort((left, right) => left.aboveContextTokens - right.aboveContextTokens);
  if (tiers.length) price.tiers = tiers;
  return price;
}

/**
 * Prices by channel, then by the channel's own model id, for every channel in
 * `MODEL_REGISTRY_PRICE_CHANNELS` that models.dev lists. A channel models.dev
 * dropped is absent from the result; the caller keeps its previous prices.
 */
export function parseModelsDevPrices(apiJson: unknown): Record<string, Record<string, ModelRegistryPrice>> {
  const prices: Record<string, Record<string, ModelRegistryPrice>> = {};
  if (!isObject(apiJson)) return prices;
  for (const channel of MODEL_REGISTRY_PRICE_CHANNELS) {
    const models = field(apiJson[channel], "models");
    if (!isObject(models)) continue;
    const channelPrices: Record<string, ModelRegistryPrice> = {};
    for (const id of Object.keys(models).sort()) {
      const cost = field(models[id], "cost");
      if (isObject(cost)) channelPrices[id] = modelsDevPrice(cost);
    }
    if (Object.keys(channelPrices).length) prices[channel] = channelPrices;
  }
  return prices;
}

/** A source answered, but not with data the parser can use; the message is the reason. */
class SourceError extends Error {}

// ---------------------------------------------------------------------------
// Release names (T3 Code usage, Bug Hunt Bench)
// ---------------------------------------------------------------------------

/** A name without its trailing parenthesized parts: `Claude Opus 5.5 (High, Default Fallback)` → `Claude Opus 5.5`. */
function baseName(name: string): string {
  let base = name.trim();
  for (let next = base.replace(/\s*\([^()]*\)\s*$/, ""); next !== base; next = base.replace(/\s*\([^()]*\)\s*$/, "")) base = next;
  return base;
}

/**
 * Display name → release slug, in tiers tried in order: the variants' names
 * without their effort suffix, the release slug itself, the short names, then
 * the names without their first word (a vendor's brand: `Opus 5.5` for
 * `Claude Opus 5.5`, `Ergo 1.0` for `Amazon Ergo 1.0`). A key two releases
 * share goes to the one whose own slug spells it (`GPT-6 Sol` is `gpt-6-sol`,
 * not `gpt-6-sol-daybreak-blue`), else to neither: never a guess.
 */
export type ReleaseNameIndex = Array<Map<string, string | null>>;

export function releaseNameIndex(models: readonly ModelRegistryModel[]): ReleaseNameIndex {
  const tiers = [0, 1, 2, 3].map(() => new Map<string, Set<string>>());
  const add = (tier: number, label: string | null | undefined, releaseSlug: string) => {
    const key = label ? matchKey(label) : "";
    if (!key) return;
    const set = tiers[tier]!.get(key) ?? new Set<string>();
    tiers[tier]!.set(key, set.add(releaseSlug));
  };
  for (const model of models) {
    const base = baseName(model.name);
    add(0, base, model.releaseSlug);
    add(1, model.releaseSlug, model.releaseSlug);
    if (model.shortName) add(2, baseName(model.shortName), model.releaseSlug);
    const rest = base.replace(/^\S+\s+/, "");
    if (rest !== base) add(3, rest, model.releaseSlug);
  }
  return tiers.map((tier) => new Map([...tier].map(([key, slugs]) => {
    if (slugs.size === 1) return [key, [...slugs][0]!] as const;
    return [key, [...slugs].find((slug) => matchKey(slug) === key) ?? null] as const;
  })));
}

/**
 * The release a T3 or bench display name means, or null. Tries the name as
 * given, without a trailing parenthesis (`Ox Alpha (stealth)`), a
 * quantization tag (`Gemma 4 31B 4-bit`) or a first version Artificial
 * Analysis leaves out (`Muse Wonder 1.0` is `Muse Wonder`), and Anthropic's
 * older word order (`Haiku 4.5` is `Claude 4.5 Haiku`).
 */
export function releaseSlugFor(name: string, index: ReleaseNameIndex): string | null {
  const plain = baseName(name).replace(/\s+\d+-bit$/i, "");
  const candidates = [...new Set([name, plain, plain.replace(/\s+1\.0$/, "")])];
  const older = /^(Opus|Sonnet|Haiku)\s+(\d+(?:\.\d+)?)$/i.exec(plain);
  if (older) candidates.push(`Claude ${older[2]} ${older[1]}`);
  for (const tier of index) {
    for (const candidate of candidates) {
      const key = matchKey(candidate);
      if (tier.has(key)) return tier.get(key) ?? null;
    }
  }
  return null;
}

function median(values: readonly number[]): number | null {
  if (!values.length) return null;
  const sorted = [...values].sort((left, right) => left - right);
  const middle = Math.floor(sorted.length / 2);
  return sorted.length % 2 ? sorted[middle]! : (sorted[middle - 1]! + sorted[middle]!) / 2;
}

/** Four significant digits: enough for a share or a rate, and it keeps the snapshot small. */
function round4(value: number): number {
  return Number(value.toPrecision(4));
}

// ---------------------------------------------------------------------------
// T3 Code usage (slopalytics)
// ---------------------------------------------------------------------------

export const T3_USAGE_URL = "https://slopalytics.com/data/t3-usage.json";
export const T3_USAGE_SCHEMA_VERSION = 4;
/** A usage row needs this many turns over the window; fewer is noise. */
export const MIN_USAGE_TURNS = 200;
/** Days of `t3_usage_daily` kept; older days are deleted with each upsert. */
export const T3_USAGE_KEEP_DAYS = 400;

/** T3's harness id → the DAEX provider id. Anything else (`other`) is not one app and is dropped. */
const T3_HARNESSES: Record<string, string> = {
  claudeAgent: "claude",
  codex: "codex",
  opencode: "opencode",
  cursor: "cursor",
  antigravity: "antigravity",
  grok: "grok",
  pi: "pi",
  githubCopilot: "copilot",
  devin: "devin",
  gemini: "gemini",
};
/** Turns with no one model. Counted in every share, never a row. */
const T3_NOT_A_MODEL = new Set(["Unreported model", "Other models", "Mixed models"]);

/**
 * One `metrics[]` row: one day, one T3 harness, one model. T3 scales each
 * day's counts to 100,000 turns across every harness (the file's `unit`), so
 * a day weighs the same however many people used T3 that day, and a sum over
 * days is in those units, not raw turns.
 */
export type T3UsageDay = {
  day: string;
  harness: string;
  model: string;
  terminal: number;
  completed: number;
  failed: number;
  interrupted: number;
  /** Turns that reported whether they started subagents (`subagentTurns`). */
  subagentReported: number;
  /** Turns that started subagents (`subagents`). */
  subagents: number;
  timedTurns: number;
  durationMs: number;
};

const DAY_PATTERN = /^\d{4}-\d{2}-\d{2}$/;

/**
 * The daily rows of a `t3-usage.json`, or a `SourceError` naming what is
 * wrong. Only schema version 4 is read: a new version may mean new units.
 */
export function parseT3Usage(value: unknown): T3UsageDay[] {
  if (!isObject(value)) throw new SourceError("not_an_object");
  if (value.schemaVersion !== T3_USAGE_SCHEMA_VERSION) throw new SourceError(`schema_${String(value.schemaVersion)}`);
  if (!Array.isArray(value.metrics)) throw new SourceError("metrics_missing");
  const count = (row: JsonObject, key: string) => Math.max(0, num(row[key]) ?? 0);
  const days = value.metrics.filter(isObject).flatMap((row): T3UsageDay[] => {
    const day = str(row.day);
    const harness = str(row.harness);
    const model = str(row.model);
    if (!day || !DAY_PATTERN.test(day) || !harness || !model || num(row.terminal) === null) return [];
    return [{
      day,
      harness,
      model,
      terminal: count(row, "terminal"),
      completed: count(row, "completed"),
      failed: count(row, "failed"),
      interrupted: count(row, "interrupted"),
      subagentReported: count(row, "subagentTurns"),
      subagents: count(row, "subagents"),
      timedTurns: count(row, "timedTurns"),
      durationMs: count(row, "durationMs"),
    }];
  });
  if (!days.length) throw new SourceError("metrics_none");
  return days;
}

/**
 * One row per (app, model) over every day given, with `MIN_USAGE_TURNS` or
 * more turns. The shares count every turn of the file: a model's share of its
 * app includes the app's unreported and tail turns in the whole, and its share
 * of all includes the apps T3 lumps as `other`, so a share is always the share
 * of real turns. Sorted by turns, most first.
 */
export function summarizeT3Usage(days: readonly T3UsageDay[], models: readonly ModelRegistryModel[]): ModelRegistryUsageRow[] {
  if (!days.length) return [];
  const index = releaseNameIndex(models);
  let from = days[0]!.day;
  let to = from;
  let all = 0;
  const perHarness = new Map<string, number>();
  const sums = new Map<string, T3UsageDay>();
  for (const day of days) {
    if (day.day < from) from = day.day;
    if (day.day > to) to = day.day;
    all += day.terminal;
    const harness = T3_HARNESSES[day.harness];
    if (!harness) continue;
    perHarness.set(harness, (perHarness.get(harness) ?? 0) + day.terminal);
    if (T3_NOT_A_MODEL.has(day.model)) continue;
    const key = `${harness}\n${day.model}`;
    const sum = sums.get(key) ?? { ...day, harness, terminal: 0, completed: 0, failed: 0, interrupted: 0, subagentReported: 0, subagents: 0, timedTurns: 0, durationMs: 0 };
    for (const field of ["terminal", "completed", "failed", "interrupted", "subagentReported", "subagents", "timedTurns", "durationMs"] as const) {
      sum[field] += day[field];
    }
    sums.set(key, sum);
  }
  return [...sums.values()]
    .filter((sum) => sum.terminal >= MIN_USAGE_TURNS)
    .map((sum): ModelRegistryUsageRow => ({
      harness: sum.harness,
      model: sum.model,
      releaseSlug: releaseSlugFor(sum.model, index),
      turns: Math.round(sum.terminal),
      shareOfHarness: round4(sum.terminal / perHarness.get(sum.harness)!),
      shareOfAll: round4(sum.terminal / all),
      interruptRate: round4(sum.interrupted / sum.terminal),
      failRate: round4(sum.failed / sum.terminal),
      // Of the turns that said whether they started subagents, the share that did.
      subagentShare: sum.subagentReported ? round4(sum.subagents / sum.subagentReported) : null,
      secondsPerTurn: sum.timedTurns ? Math.round(sum.durationMs / sum.timedTurns / 100) / 10 : null,
      from,
      to,
    }))
    .sort((left, right) => right.turns - left.turns || left.harness.localeCompare(right.harness) || left.model.localeCompare(right.model));
}

/**
 * Upserts the file's daily rows into `t3_usage_daily` and deletes days older
 * than `T3_USAGE_KEEP_DAYS`, in one batch. T3 serves only a rolling 30 days,
 * so this table is the only longer history. Each statement takes its rows as
 * one JSON parameter (D1 allows 100 bound values per statement).
 */
export async function storeT3UsageHistory(db: D1Database, days: readonly T3UsageDay[], nowMs: number): Promise<void> {
  const statements: D1PreparedStatement[] = [];
  const CHUNK = 500;
  for (let start = 0; start < days.length; start += CHUNK) {
    const rows = days.slice(start, start + CHUNK).map((day) => [
      day.day, day.harness, day.model, day.terminal, day.completed, day.failed, day.interrupted,
      day.subagentReported, day.subagents, day.timedTurns, day.durationMs,
    ]);
    statements.push(db.prepare(
      "insert into t3_usage_daily (day, harness, model, terminal, completed, failed, interrupted, "
        + "subagent_reported, subagents, timed_turns, duration_ms, updated_at) "
        + "select json_extract(value, '$[0]'), json_extract(value, '$[1]'), json_extract(value, '$[2]'), "
        + "json_extract(value, '$[3]'), json_extract(value, '$[4]'), json_extract(value, '$[5]'), "
        + "json_extract(value, '$[6]'), json_extract(value, '$[7]'), json_extract(value, '$[8]'), "
        + "json_extract(value, '$[9]'), json_extract(value, '$[10]'), ? from json_each(?) where true "
        + "on conflict (day, harness, model) do update set terminal = excluded.terminal, "
        + "completed = excluded.completed, failed = excluded.failed, interrupted = excluded.interrupted, "
        + "subagent_reported = excluded.subagent_reported, subagents = excluded.subagents, "
        + "timed_turns = excluded.timed_turns, duration_ms = excluded.duration_ms, updated_at = excluded.updated_at",
    ).bind(nowMs, JSON.stringify(rows)));
  }
  const cutoff = new Date(nowMs - T3_USAGE_KEEP_DAYS * 24 * 60 * 60_000).toISOString().slice(0, 10);
  statements.push(db.prepare("delete from t3_usage_daily where day < ?").bind(cutoff));
  await db.batch(statements);
}

// ---------------------------------------------------------------------------
// Bug Hunt Bench
// ---------------------------------------------------------------------------

export const BUG_HUNT_URL = "https://raw.githubusercontent.com/phuryn/bug-hunt-bench/main/results/runs.csv";
const BUG_HUNT_COLUMNS = ["row_status", "model", "harness", "effort", "date", "fixed_of_105", "wall_min", "cost_usd", "cost_kind"] as const;

/** RFC 4180 rows: quoted fields may hold commas, quotes (doubled) and line breaks. */
function parseCsv(text: string): string[][] {
  const rows: string[][] = [];
  let row: string[] = [];
  let value = "";
  let quoted = false;
  for (let index = 0; index < text.length; index += 1) {
    const char = text[index]!;
    if (quoted) {
      if (char !== '"') value += char;
      else if (text[index + 1] === '"') [value, index] = [value + '"', index + 1];
      else quoted = false;
    } else if (char === '"') {
      quoted = true;
    } else if (char === ",") {
      row.push(value);
      value = "";
    } else if (char === "\n" || char === "\r") {
      if (char === "\r" && text[index + 1] === "\n") index += 1;
      row.push(value);
      if (row.some((cell) => cell !== "")) rows.push(row);
      [row, value] = [[], ""];
    } else {
      value += char;
    }
  }
  row.push(value);
  if (row.some((cell) => cell !== "")) rows.push(row);
  return rows;
}

/**
 * The bench's harness name → the DAEX provider id, or null for a path DAEX
 * does not run. `App / API` is the app pointed at another server: native only
 * for apps built to take any API (OpenCode, Pi) and for Muse Code on Meta's
 * own; `Claude Code / OpenRouter` is null.
 */
export function bugHuntHarness(name: string): string | null {
  const [app = "", via] = name.split(/\s+\/\s+/);
  const apps: Array<[RegExp, string]> = [
    [/^Claude Code$/i, "claude"],
    [/^Codex( CLI)?$/i, "codex"],
    [/^Antigravity( CLI)?$/i, "antigravity"],
    [/^OpenCode\b/i, "opencode"],
    [/^Cursor\b/i, "cursor"],
    [/^Grok\b/i, "grok"],
    [/^Pi$/i, "pi"],
    [/^Muse Code$/i, "muse"],
    [/^(GitHub )?Copilot\b/i, "copilot"],
    [/^Devin\b/i, "devin"],
    [/^Droid\b/i, "droid"],
    [/^Qwen Code\b/i, "qwen"],
    [/^Kimi (Code|CLI)\b/i, "kimi"],
  ];
  const harness = apps.find(([pattern]) => pattern.test(app.trim()))?.[1] ?? null;
  if (!harness || via === undefined) return harness;
  if (harness === "opencode" || harness === "pi") return harness;
  if (harness === "muse" && /^Meta API$/i.test(via.trim())) return harness;
  return null;
}

/**
 * One row per bench arm (model × harness × effort) over its `live` runs:
 * medians of the strict fixes, the wall clock, and the cost where it is a
 * list price or a bill (`floor` and `free` are not prices). Sorted by fixes,
 * most first. Throws a `SourceError` when the header lacks a column.
 */
export function parseBugHuntRuns(csv: string, models: readonly ModelRegistryModel[]): ModelRegistryBugHuntRow[] {
  const [header, ...rows] = parseCsv(csv);
  const column = new Map((header ?? []).map((name, at) => [name.trim(), at]));
  const missing = BUG_HUNT_COLUMNS.filter((name) => !column.has(name));
  if (missing.length) throw new SourceError(`columns_missing:${missing.join(",")}`);
  const cell = (row: string[], name: (typeof BUG_HUNT_COLUMNS)[number]) => (row[column.get(name)!] ?? "").trim();
  const number = (text: string) => (text && Number.isFinite(Number(text)) ? Number(text) : null);
  const arms = new Map<string, { harnessName: string; model: string; effort: string | null; fixed: number[]; wall: number[]; cost: number[]; latest: string | null }>();
  for (const row of rows) {
    if (cell(row, "row_status") !== "live") continue;
    const fixed = number(cell(row, "fixed_of_105"));
    const model = cell(row, "model");
    const harnessName = cell(row, "harness");
    if (fixed === null || !model || !harnessName) continue;
    const effort = cell(row, "effort") || null;
    const key = `${model}\n${harnessName}\n${effort ?? ""}`;
    const arm = arms.get(key) ?? { harnessName, model, effort, fixed: [], wall: [], cost: [], latest: null };
    arm.fixed.push(fixed);
    const wall = number(cell(row, "wall_min"));
    if (wall !== null) arm.wall.push(wall);
    const cost = number(cell(row, "cost_usd"));
    if (cost !== null && /^(list|bill)$/.test(cell(row, "cost_kind"))) arm.cost.push(cost);
    const date = cell(row, "date");
    if (DAY_PATTERN.test(date) && (!arm.latest || date > arm.latest)) arm.latest = date;
    arms.set(key, arm);
  }
  const index = releaseNameIndex(models);
  const round2 = (value: number | null) => (value === null ? null : Math.round(value * 100) / 100);
  return [...arms.values()]
    .map((arm): ModelRegistryBugHuntRow => ({
      harness: bugHuntHarness(arm.harnessName),
      harnessName: arm.harnessName,
      model: arm.model,
      releaseSlug: releaseSlugFor(arm.model, index),
      effort: arm.effort,
      runs: arm.fixed.length,
      fixed: median(arm.fixed)!,
      wallMinutes: round2(median(arm.wall)),
      costUsd: round2(median(arm.cost)),
      latestRunDate: arm.latest,
    }))
    .sort((left, right) => right.fixed - left.fixed
      || left.model.localeCompare(right.model)
      || left.harnessName.localeCompare(right.harnessName)
      || (left.effort ?? "").localeCompare(right.effort ?? ""));
}

/** Rows kept from an earlier snapshot, their release looked up again: the model list may have changed. */
function relinkReleases<T extends { model: string; releaseSlug: string | null }>(rows: readonly T[], models: readonly ModelRegistryModel[]): T[] {
  const index = releaseNameIndex(models);
  return rows.map((row) => ({ ...row, releaseSlug: releaseSlugFor(row.model, index) }));
}

// ---------------------------------------------------------------------------
// Refresh
// ---------------------------------------------------------------------------

export type ModelRegistryRefreshOptions = {
  now?: () => number;
  fetchImpl?: typeof fetch;
};

export type ModelRegistryRefreshResult =
  | {
    stored: true;
    bytes: number;
    models: number;
    agents: number;
    media: number;
    usage: number;
    bugHunt: number;
    sources: ModelRegistrySnapshot["sources"];
  }
  | { stored: false; reason: string; sources?: ModelRegistrySnapshot["sources"] };

async function fetchText(fetchImpl: typeof fetch, url: string, accept: string): Promise<string> {
  // No `redirect: "error"`: the Workers runtime throws on it.
  const response = await fetchImpl(url, {
    headers: { "user-agent": MODEL_REGISTRY_USER_AGENT, accept },
    signal: AbortSignal.timeout(FETCH_TIMEOUT_MS),
  });
  if (!response.ok) {
    await response.body?.cancel();
    throw new SourceError(`http_${response.status}`);
  }
  return response.text();
}

function errorText(error: unknown): string {
  const text = error instanceof SourceError
    ? error.message
    : error instanceof Error
      ? `${error.name}: ${error.message}`
      : String(error);
  return text.slice(0, 200);
}

export async function readNewestSnapshot(db: D1Database): Promise<ModelRegistrySnapshot | null> {
  const row = await db
    .prepare("select body from model_registry_snapshots order by id desc limit 1")
    .first<{ body: string }>();
  if (!row) return null;
  try {
    const parsed = JSON.parse(row.body) as ModelRegistrySnapshot;
    return parsed.schemaVersion === MODEL_REGISTRY_SCHEMA_VERSION ? parsed : null;
  } catch {
    return null;
  }
}

function failedStatus(previous: ModelRegistrySourceStatus | undefined, error: unknown): ModelRegistrySourceStatus {
  // `fetchedAt` stays the age of the data actually served.
  return { fetchedAt: previous?.fetchedAt ?? null, ok: false, error: errorText(error) };
}

/**
 * Builds a new snapshot from both sources and stores it. No gating here: the
 * cron calls `runModelRegistryCron`, which decides whether a refresh is due
 * and holds the claim.
 *
 * Stores nothing, and says why, when the result would have no models: the
 * previous snapshot keeps serving instead.
 */
export async function refreshModelRegistry(
  env: ModelRegistryEnv,
  options: ModelRegistryRefreshOptions = {},
): Promise<ModelRegistryRefreshResult> {
  const db = env.DB;
  if (!db) return { stored: false, reason: "no_database" };
  const now = options.now ?? Date.now;
  const fetchImpl = options.fetchImpl ?? fetch;
  const previous = await readNewestSnapshot(db);

  const previousModels = previous?.models ?? [];
  let models = previousModels;
  let agents = previous?.agents ?? [];
  let artificialAnalysis: ModelRegistrySourceStatus;
  // Every Artificial Analysis page that failed, as `<page>: <reason>`.
  const problems: string[] = [];
  const page = async (label: string, url: string): Promise<string | null> => {
    try {
      return await fetchText(fetchImpl, url, "text/html");
    } catch (error) {
      problems.push(`${label}: ${errorText(error)}`);
      return null;
    }
  };
  const leaderboardHtml = await page("leaderboard", AA_LEADERBOARD_URL);
  const recordsHtml = await page("records", AA_MODELS_URL);
  const records = recordsHtml ? parseArtificialAnalysisModels(recordsHtml) : [];
  // The records' real slugs win over the previous snapshot's for the same name.
  const index = leaderboardHtml ? parseArtificialAnalysisVariantIndex(leaderboardHtml, [...previousModels, ...records]) : null;
  const leaderboard = leaderboardHtml ? parseArtificialAnalysisLeaderboard(leaderboardHtml, index, previousModels) : [];
  if (leaderboardHtml && !leaderboard.length) problems.push("leaderboard: rows_none");
  if (leaderboardHtml && !index) problems.push("leaderboard: index_none");
  if (recordsHtml && !records.length) problems.push("records: records_none");
  const freshCount = new Set([...leaderboard, ...records].map((model) => model.slug)).size;
  const aaFresh = freshCount >= MIN_AA_MODELS;
  if (aaFresh) {
    models = mergeArtificialAnalysisModels(records, leaderboard, index, previousModels);
    const fetchedAt = new Date(now()).toISOString();
    // The agents page is a separate part of the same source. When only it
    // fails, the new models are kept and the previous rows stay.
    try {
      const parsedAgents = parseArtificialAnalysisAgents(
        await fetchText(fetchImpl, AA_CODING_AGENTS_URL, "text/html"),
        models,
      );
      if (!parsedAgents.length) throw new SourceError("agents_none");
      agents = parsedAgents;
    } catch (error) {
      problems.push(`agents: ${errorText(error)}`);
    }
    artificialAnalysis = problems.length
      ? { fetchedAt, ok: false, error: problems.join("; ").slice(0, 200) }
      : { fetchedAt, ok: true };
  } else {
    artificialAnalysis = failedStatus(
      previous?.sources.artificialAnalysis,
      [...problems, `models_too_few:${freshCount}`].join("; "),
    );
  }

  // The speech leaderboards, only while the site answers at all. Each kind
  // that fails keeps its previous rows.
  let media = previous?.media ?? [];
  let mediaStatus: ModelRegistrySourceStatus;
  if (leaderboardHtml || recordsHtml) {
    const mediaProblems: string[] = [];
    for (const kind of Object.keys(AA_MEDIA_URLS) as ModelRegistryMediaKind[]) {
      try {
        const rows = parseArtificialAnalysisMedia(kind, await fetchText(fetchImpl, AA_MEDIA_URLS[kind], "text/html"));
        if (!rows.length) throw new SourceError("rows_none");
        media = [...media.filter((row) => row.kind !== kind), ...rows];
      } catch (error) {
        mediaProblems.push(`${kind}: ${errorText(error)}`);
      }
    }
    const fetchedAt = mediaProblems.length === Object.keys(AA_MEDIA_URLS).length
      ? previous?.sources.media?.fetchedAt ?? null
      : new Date(now()).toISOString();
    mediaStatus = mediaProblems.length ? { fetchedAt, ok: false, error: mediaProblems.join("; ").slice(0, 200) } : { fetchedAt, ok: true };
  } else {
    mediaStatus = failedStatus(previous?.sources.media, "skipped: the model pages failed");
  }
  // Relinked on every refresh: the model list may have changed.
  media = linkMediaRows(media, models);

  let prices = previous?.prices ?? {};
  let modelsDev: ModelRegistrySourceStatus;
  try {
    const parsed = parseModelsDevPrices(JSON.parse(await fetchText(fetchImpl, MODELS_DEV_URL, "application/json")));
    if (!Object.keys(parsed).length) throw new SourceError("prices_none");
    // A channel models.dev stopped listing keeps its previous prices.
    prices = { ...prices, ...parsed };
    modelsDev = { fetchedAt: new Date(now()).toISOString(), ok: true };
  } catch (error) {
    modelsDev = failedStatus(previous?.sources.modelsDev, error);
  }

  // T3 Code usage and Bug Hunt Bench: each keeps its previous rows when it
  // fails, and neither decides whether a snapshot is stored.
  let usage = previous?.usage ?? [];
  let t3Usage: ModelRegistrySourceStatus;
  try {
    const days = parseT3Usage(JSON.parse(await fetchText(fetchImpl, T3_USAGE_URL, "application/json")));
    const parsed = summarizeT3Usage(days, models);
    if (!parsed.length) throw new SourceError("rows_none");
    usage = parsed;
    const fetchedAt = new Date(now()).toISOString();
    try {
      await storeT3UsageHistory(db, days, now());
      t3Usage = { fetchedAt, ok: true };
    } catch (error) {
      // The rows are fresh; only the longer history missed a day.
      t3Usage = { fetchedAt, ok: false, error: `history: ${errorText(error)}`.slice(0, 200) };
    }
  } catch (error) {
    usage = relinkReleases(usage, models);
    t3Usage = failedStatus(previous?.sources.t3Usage, error);
  }

  let bugHunt = previous?.bugHunt ?? [];
  let bugHuntStatus: ModelRegistrySourceStatus;
  try {
    const parsed = parseBugHuntRuns(await fetchText(fetchImpl, BUG_HUNT_URL, "text/csv"), models);
    if (!parsed.length) throw new SourceError("rows_none");
    bugHunt = parsed;
    bugHuntStatus = { fetchedAt: new Date(now()).toISOString(), ok: true };
  } catch (error) {
    bugHunt = relinkReleases(bugHunt, models);
    bugHuntStatus = failedStatus(previous?.sources.bugHunt, error);
  }

  const sources = { artificialAnalysis, modelsDev, media: mediaStatus, t3Usage, bugHunt: bugHuntStatus };
  if (!models.length) return { stored: false, reason: "no_models", sources };
  if (!aaFresh && !modelsDev.ok) return { stored: false, reason: "all_sources_failed", sources };

  const generatedAtMs = now();
  const snapshot: ModelRegistrySnapshot = {
    schemaVersion: MODEL_REGISTRY_SCHEMA_VERSION,
    generatedAt: new Date(generatedAtMs).toISOString(),
    attribution: MODEL_REGISTRY_AA_ATTRIBUTION,
    sources,
    models,
    agents,
    media,
    usage,
    bugHunt,
    prices,
  };
  const body = JSON.stringify(snapshot);
  const bytes = encoder.encode(body).byteLength;
  if (bytes > MAX_MODEL_REGISTRY_BODY_BYTES) return { stored: false, reason: `too_large:${bytes}`, sources };
  const etag = `"${(await sha256Hex(body)).slice(0, 32)}"`;
  // One batch: the insert and the pruning land together or not at all.
  await db.batch([
    db.prepare("insert into model_registry_snapshots (generated_at, body, bytes, etag) values (?, ?, ?, ?)")
      .bind(generatedAtMs, body, bytes, etag),
    db.prepare(
      "delete from model_registry_snapshots where id not in (select id from model_registry_snapshots order by id desc limit ?)",
    ).bind(MODEL_REGISTRY_KEEP_SNAPSHOTS),
  ]);
  return {
    stored: true,
    bytes,
    models: models.length,
    agents: agents.length,
    media: media.length,
    usage: usage.length,
    bugHunt: bugHunt.length,
    sources,
  };
}

export type ModelRegistryCronResult =
  | { ran: false; reason: "disabled" | "no_database" | "fresh" | "claimed" }
  | { ran: true; result: ModelRegistryRefreshResult };

/**
 * The cron's entry point, called every minute. Refreshes only when the newest
 * snapshot is a day old, never while another tick holds the claim, and not
 * again for a growing retry wait after a refresh that stored nothing (ten
 * minutes, doubling up to the daily interval). A tick that has nothing to do
 * costs one indexed read.
 *
 * The claim row doubles as the retry wait: a failed refresh leaves its claim in
 * place until the wait is over, a stored one releases it at once and resets the
 * failure count.
 */
export async function runModelRegistryCron(
  env: ModelRegistryEnv,
  options: ModelRegistryRefreshOptions = {},
): Promise<ModelRegistryCronResult> {
  if (env.MODEL_REGISTRY_REFRESH?.trim() === "0") return { ran: false, reason: "disabled" };
  const db = env.DB;
  if (!db) return { ran: false, reason: "no_database" };
  const now = options.now ?? Date.now;
  const nowMs = now();
  const newest = await db
    .prepare("select generated_at from model_registry_snapshots order by id desc limit 1")
    .first<{ generated_at: number }>();
  if (newest && nowMs - Number(newest.generated_at) < MODEL_REGISTRY_REFRESH_INTERVAL_MS) {
    return { ran: false, reason: "fresh" };
  }
  // Check and take in one statement: the upsert only overwrites a claim that
  // has run out, so of two ticks racing here exactly one sees a change.
  const claim = await db
    .prepare(
      "insert into model_registry_refresh_claim (id, claimed_at, expires_at) values (1, ?, ?) "
        + "on conflict (id) do update set claimed_at = excluded.claimed_at, expires_at = excluded.expires_at "
        + "where model_registry_refresh_claim.expires_at <= ?",
    )
    .bind(nowMs, nowMs + MODEL_REGISTRY_CLAIM_TTL_MS, nowMs)
    .run();
  if (!claim.meta.changes) return { ran: false, reason: "claimed" };
  const claimRow = await db
    .prepare("select failures from model_registry_refresh_claim where id = 1")
    .first<{ failures: number }>();
  const priorFailures = Math.max(0, Number(claimRow?.failures ?? 0));

  const startedAt = Date.now();
  let result: ModelRegistryRefreshResult;
  try {
    result = await refreshModelRegistry(env, options);
  } catch (error) {
    result = { stored: false, reason: `error: ${errorText(error)}` };
  }
  // Release, or hold until the backoff is over. Only this tick's claim. The
  // wait doubles with each consecutive failure, capped at the daily interval,
  // so a source that blocks the Worker is not refetched every ten minutes
  // forever. A stored snapshot clears the count.
  const retryWaitMs = result.stored
    ? 0
    : Math.min(MODEL_REGISTRY_REFRESH_INTERVAL_MS, MODEL_REGISTRY_RETRY_AFTER_MS * 2 ** priorFailures);
  await db
    .prepare("update model_registry_refresh_claim set expires_at = ?, failures = ? where id = 1 and claimed_at = ?")
    .bind(result.stored ? now() : now() + retryWaitMs, result.stored ? 0 : priorFailures + 1, nowMs)
    .run();
  logModelRegistryRefresh({
    stored: result.stored,
    reason: result.stored ? undefined : result.reason,
    bytes: result.stored ? result.bytes : 0,
    models: result.stored ? result.models : 0,
    agents: result.stored ? result.agents : 0,
    media: result.stored ? result.media : 0,
    usage: result.stored ? result.usage : 0,
    bugHunt: result.stored ? result.bugHunt : 0,
    artificialAnalysisError: result.sources?.artificialAnalysis.error,
    mediaError: result.sources?.media?.error,
    modelsDevError: result.sources?.modelsDev.error,
    t3UsageError: result.sources?.t3Usage?.error,
    bugHuntError: result.sources?.bugHunt?.error,
    durationMs: Date.now() - startedAt,
  });
  reportModelRegistrySourceFailure(result);
  return { ran: true, result };
}

/**
 * One Sentry event for a refresh in which Artificial Analysis, models.dev, T3
 * Code usage or Bug Hunt Bench failed, or that stored nothing: the snapshot's
 * `ok: false` alone went unseen for weeks (2026-11-13 on). At most one per
 * refresh, so the retry backoff bounds the count while nothing is stored, and
 * a failure that still stores reports once a day. Grouped by which sources
 * failed, with each reason attached.
 */
function reportModelRegistrySourceFailure(result: ModelRegistryRefreshResult): void {
  const errors = {
    artificial_analysis: result.sources?.artificialAnalysis.error,
    models_dev: result.sources?.modelsDev.error,
    t3_usage: result.sources?.t3Usage?.error,
    bug_hunt: result.sources?.bugHunt?.error,
  };
  const failed = Object.entries(errors).filter(([, error]) => error).map(([source]) => source);
  if (!failed.length && result.stored) return;
  const reason = result.stored ? null : result.reason;
  Sentry.captureMessage(failed.length ? `model_registry: ${failed.join(", ")} failed` : `model_registry: ${reason}`, {
    level: result.stored ? "warning" : "error",
    fingerprint: ["model_registry_refresh", ...(failed.length ? failed : [reason?.split(":")[0] ?? "unknown"])],
    tags: { area: "model_registry", "model_registry.stored": String(result.stored) },
    extra: {
      ...(reason ? { reason } : {}),
      ...(errors.artificial_analysis ? { artificialAnalysisError: errors.artificial_analysis } : {}),
      ...(errors.models_dev ? { modelsDevError: errors.models_dev } : {}),
      ...(errors.t3_usage ? { t3UsageError: errors.t3_usage } : {}),
      ...(errors.bug_hunt ? { bugHuntError: errors.bug_hunt } : {}),
      ...(result.sources?.media?.error ? { mediaError: result.sources.media.error } : {}),
    },
  });
}

// ---------------------------------------------------------------------------
// GET /router/registry
// ---------------------------------------------------------------------------

const CACHE_CONTROL = "private, max-age=3600";

function json(value: unknown, status: number, headers: Record<string, string> = {}): Response {
  return new Response(JSON.stringify(value), {
    status,
    headers: { "content-type": "application/json", "cache-control": "no-store", ...headers },
  });
}

/** True when `If-None-Match` names `etag` (weak or strong) or is `*`. */
function matchesEtag(ifNoneMatch: string | null, etag: string): boolean {
  if (!ifNoneMatch) return false;
  return ifNoneMatch.split(",").some((candidate) => {
    const tag = candidate.trim();
    return tag === "*" || tag.replace(/^W\//, "") === etag;
  });
}

/**
 * `GET`/`HEAD /router/registry`: the newest snapshot, for a signed-in account.
 *
 * - `401 {error: <reason>}` without a valid account bearer; `503` when this
 *   Worker cannot verify tokens at all (same split as the account routes).
 * - `200` with the snapshot, an `ETag` and `Cache-Control: private,
 *   max-age=3600`; `304` when `If-None-Match` names the current ETag. A 304
 *   reads only the ETag, never the body.
 * - `503 model_registry_unavailable` before the first snapshot exists, with no
 *   D1 binding, or when D1 refuses the read.
 * - `405` for any other method.
 *
 * No CORS headers: only the ADE brain calls this, never a browser.
 */
export async function handleModelRegistryRequest(request: Request, env: ModelRegistryEnv): Promise<Response> {
  const startedAt = performance.now();
  const finish = (response: Response, reason?: string): Response => {
    logModelRegistryRequest({
      method: request.method,
      status: response.status,
      reason,
      durationMs: performance.now() - startedAt,
    });
    return response;
  };

  if (request.method !== "GET" && request.method !== "HEAD") {
    return finish(json({ error: MODEL_REGISTRY_ERRORS.methodNotAllowed }, 405, { allow: "GET, HEAD" }), "method_not_allowed");
  }
  const authentication = await authenticate(request, env);
  if (!authentication.ok) {
    const status = authentication.reason === "authentication unavailable" ? 503 : 401;
    return finish(json({ error: authentication.reason }, status), authentication.reason);
  }
  // A computer removed from the account (its key in `X-ADE-Machine-Key`) is signed out here too.
  const signedOut = env.DB ? await refuseSignedOutMachine(request, authentication.userId, { DB: env.DB }) : null;
  if (signedOut) return finish(signedOut, "machine_signed_out");
  const db = env.DB;
  if (!db) return finish(json({ error: MODEL_REGISTRY_ERRORS.unavailable }, 503), "no_database");
  try {
    const newest = await db
      .prepare("select id, etag from model_registry_snapshots order by id desc limit 1")
      .first<{ id: number; etag: string }>();
    if (!newest) return finish(json({ error: MODEL_REGISTRY_ERRORS.unavailable }, 503), "no_snapshot");
    const headers = { etag: newest.etag, "cache-control": CACHE_CONTROL };
    if (matchesEtag(request.headers.get("if-none-match"), newest.etag)) {
      return finish(new Response(null, { status: 304, headers }));
    }
    if (request.method === "HEAD") {
      return finish(new Response(null, { status: 200, headers: { "content-type": "application/json", ...headers } }));
    }
    const row = await db
      .prepare("select body from model_registry_snapshots where id = ?")
      .bind(newest.id)
      .first<{ body: string }>();
    // Pruned between the two reads: the next request sees the newer row.
    if (!row) return finish(json({ error: MODEL_REGISTRY_ERRORS.unavailable }, 503), "no_snapshot");
    return finish(new Response(row.body, { status: 200, headers: { "content-type": "application/json", ...headers } }));
  } catch {
    return finish(json({ error: MODEL_REGISTRY_ERRORS.unavailable }, 503), "database_error");
  }
}
