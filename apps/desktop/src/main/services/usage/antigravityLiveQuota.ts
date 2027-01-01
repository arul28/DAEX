/**
 * Live quota for Antigravity (ADE-302), read only while a person looks.
 *
 * agy's own `/usage` command, run headless from DAEX's pinned copy:
 * `agy -p /usage --output-format json`. Google's Antigravity terms (section 6)
 * permit running the unmodified harness through its supported interfaces,
 * including the CLI in headless mode and from another harness. agy reads its
 * quota with its own login, so DAEX never reads the token (the keyring item
 * stays agy's). The run sends no prompt, opens no conversation
 * (`conversation_id` is empty, `num_turns` 0, every token count 0) and spends
 * no quota; it takes about 2 s. With a Gemini API key there is no account
 * quota: `/usage` exits 2 (1.5.11+).
 *
 * The result (1.5.19, 1.5.20; checked again 2026-11-30):
 *
 *   { "command": { "name": "usage", "data": { "groups": [
 *     { "name": "Gemini Models", "buckets": [
 *       { "id": "gemini-weekly", "window": "weekly",
 *         "remaining_fraction": 0.67, "reset_time": "2026-12-05T09:33:50Z" } ] },
 *     { "name": "Claude and GPT models", "buckets": [
 *       { "window": "weekly", "remaining_fraction": 1, "reset_time": "1970-01-01T00:00:00Z" },
 *       { "window": "5h", "remaining_fraction": 1, "reset_time": "1970-01-01T00:00:00Z" } ] } ] } } }
 *
 * Models in one group share its limits. A bucket nobody has used yet reads
 * `remaining_fraction` 1 with the epoch as its reset, or with no `reset_time`
 * at all (1.5.32).
 *
 * Each read also runs `agy -p /credits --output-format json` right after, for
 * the account's AI credits (no conversation, no turns, no quota):
 *
 *   { "command": { "name": "credits", "data": {
 *     "remaining_credits": 0, "upgrade_uri": "https://antigravity.google/g1-upgrade" } } }
 *
 * A balance above 0 shows as a line on the provider's usage panel; a failed
 * credits read keeps the quota reading.
 *
 * When it runs: a read starts agy twice, so it never runs on the usage
 * tracker's timer or at launch. It runs only when a usage surface that shows
 * Antigravity is on screen (the popover, the welcome band, Settings usage:
 * each notes demand, `onScreen` in the poll context) or a person presses
 * Refresh, and then only when the last reading is older than
 * {@link CACHE_MS} (a Refresh: {@link USER_MIN_AGE_MS}). A failed read waits
 * out the same cache. Every other poll keeps the snapshot's reading, and its
 * age, with no I/O. The two commands share {@link READ_TIMEOUT_MS}. A
 * timeout kills the command and its children.
 *
 * Machine scope: the reader lives in the brain of the machine whose agy
 * sign-in it reads, like the Claude and Codex readers. A surface notes demand
 * on the machine its tab is bound to, and a pinned Refresh goes to the pinned
 * machine; vendor plan usage is never stored on the account server.
 */
import os from "node:os";
import type { UsageProviderMessage, UsageWindow, UsageWindowType } from "../../../shared/types";
import { windowLabel } from "../../../shared/usageWindowPresentation";
import { providerSelfUpdateEnv } from "../../../shared/pinnedToolSpawnEnv";
import { captureError } from "../../../shared/sentry/capture";
import { resolveAcpExecutable } from "../ai/acpExecutables";
import {
  antigravityCredentialEnv,
  antigravityKeyringReadsQuietly,
  inspectAntigravityCredentials,
  invalidateAntigravityAuthCache,
  readAntigravityTokenFileEmail,
} from "../ai/antigravityAuth";
import { antigravityStatusEmail, canProbeAntigravityLogin } from "../ai/antigravityStatusEmail";
import { withTimeout } from "../shared/withTimeout";
import { runReapedCommand } from "../shared/runReapedCommand";
import { isRecord } from "../shared/utils";
import { usageAccountId } from "./usageAccountId";
import type { AntigravityAuthMethod } from "../../../shared/types/config";
import type { UsageProviderPollContext, UsageProviderPollResult } from "./usageProviderStrategies";

const WEEK_MS = 7 * 24 * 60 * 60_000;
const FIVE_HOURS_MS = 5 * 60 * 60_000;
/** Keep refreshing Antigravity quota on the cache cadence while turns are actively running, so background weekly-quota brakes stay live even when no usage popup is open. */
const ACTIVE_TURN_WINDOW_MS = 15 * 60_000;
/** One wall-clock budget for sign-in, identity, /usage and optional /credits together. */
const READ_TIMEOUT_MS = 12_000;
/** A reading (or a failed read) is kept this long before a surface on screen reads again. */
const CACHE_MS = 5 * 60_000;
/** A person's Refresh reads again unless the reading is this new. */
const USER_MIN_AGE_MS = 60_000;
/** A peer's on-demand read (`requestRead`) is honoured by a poll within this long, then forgotten. */
const REMOTE_REQUEST_TTL_MS = 60_000;

export type AntigravityUsageBucket = {
  window: string;
  /** 0..1, what is left. */
  remainingFraction: number;
  /** Null when agy names no reset (an unused bucket: the epoch, or no time). */
  resetsAtMs: number | null;
};

export type AntigravityUsageGroup = { name: string; buckets: AntigravityUsageBucket[] };

/** The groups in one `/usage --output-format json` result; null when it is not one. */
export function parseAntigravityUsage(stdout: string): AntigravityUsageGroup[] | null {
  let parsed: unknown;
  try {
    parsed = JSON.parse(stdout.trim());
  } catch {
    return null;
  }
  const command = isRecord(parsed) && isRecord(parsed.command) ? parsed.command : null;
  const data = command && isRecord(command.data) ? command.data : null;
  if (!data || !Array.isArray(data.groups)) return null;
  const groups: AntigravityUsageGroup[] = [];
  for (const rawGroup of data.groups.slice(0, 16)) {
    if (!isRecord(rawGroup) || !Array.isArray(rawGroup.buckets)) continue;
    const name = typeof rawGroup.name === "string" && rawGroup.name.trim() ? rawGroup.name.trim().slice(0, 80) : "Models";
    const buckets: AntigravityUsageBucket[] = [];
    const disabledBuckets: AntigravityUsageBucket[] = [];
    // When a disabled bucket opens again: the group's spent limit resets.
    let spentReset: number | null = null;
    for (const rawBucket of rawGroup.buckets.slice(0, 16)) {
      if (!isRecord(rawBucket) || typeof rawBucket.window !== "string") continue;
      const reset = typeof rawBucket.reset_time === "string" ? Date.parse(rawBucket.reset_time) : Number.NaN;
      // The epoch (or anything before 2000) is agy's "no reset yet".
      const resetsAtMs = Number.isFinite(reset) && reset > Date.UTC(2000, 0, 1) ? reset : null;
      // A spent weekly limit switches the group's 5 h bucket off: agy marks it
      // `disabled`, drops its reset and leaves a stale `remaining_fraction`.
      // It is exhausted, whatever that fraction says.
      if (rawBucket.disabled === true) {
        const bucket = { window: rawBucket.window, remainingFraction: 0, resetsAtMs };
        buckets.push(bucket);
        disabledBuckets.push(bucket);
        continue;
      }
      const remaining = rawBucket.remaining_fraction;
      if (typeof remaining !== "number" || !Number.isFinite(remaining)) continue;
      const remainingFraction = Math.max(0, Math.min(1, remaining));
      if (remainingFraction === 0 && resetsAtMs !== null) spentReset = Math.max(spentReset ?? 0, resetsAtMs);
      buckets.push({ window: rawBucket.window, remainingFraction, resetsAtMs });
    }
    for (const bucket of disabledBuckets) bucket.resetsAtMs ??= spentReset;
    if (buckets.length) groups.push({ name, buckets });
  }
  return groups.length ? groups : null;
}

/** `remaining_credits` from one `/credits --output-format json` result; null when it is not one. */
export function parseAntigravityCredits(stdout: string): number | null {
  let parsed: unknown;
  try {
    parsed = JSON.parse(stdout.trim());
  } catch {
    return null;
  }
  const command = isRecord(parsed) && isRecord(parsed.command) ? parsed.command : null;
  if (!command || command.name !== "credits" || !isRecord(command.data)) return null;
  const remaining = command.data.remaining_credits;
  return typeof remaining === "number" && Number.isFinite(remaining) && remaining >= 0 ? remaining : null;
}

/** The usage panel's line for a credit balance; none at 0 (most accounts never buy credits). */
export function antigravityCreditsMessages(credits: number | null): UsageProviderMessage[] {
  if (credits == null || credits <= 0) return [];
  return [{
    provider: "antigravity",
    id: "antigravity-ai-credits",
    kind: "headline",
    message: `${Math.floor(credits).toLocaleString("en-US")} AI credits left`,
  }];
}

const WINDOW_TYPES: ReadonlyArray<{ window: string; type: UsageWindowType; durationMs: number }> = [
  { window: "weekly", type: "weekly", durationMs: WEEK_MS },
  { window: "5h", type: "five_hour", durationMs: FIVE_HOURS_MS },
];

/**
 * A quota group's name in a window label: agy calls them "Gemini Models" and
 * "Claude and GPT models", which DAEX shows as "Gemini" and "Claude & GPT"
 * after the window name ("Weekly · Gemini"). A name DAEX has not seen is kept
 * as it is, minus a trailing "models".
 */
export function antigravityQuotaGroupShortName(name: string): string {
  const trimmed = name.trim().slice(0, 80);
  const withoutModels = trimmed.replace(/\s+models?$/i, "").trim();
  const source = withoutModels || trimmed || "Models";
  return source.replace(/\s+and\s+/gi, " & ");
}

/**
 * One window per group per bucket (weekly, 5 h): agy meters its Gemini models
 * and its Claude/GPT models as separate quotas, so "10% of the weekly left on
 * Gemini" and "100% left on Claude" are two different allowances. The label
 * carries the group ("Weekly · Gemini"), so no client collapses them back into
 * one bar. An unused bucket counts as 0% with a reset one window from now
 * (agy starts the window on first use).
 */
export function antigravityUsageToWindows(
  groups: readonly AntigravityUsageGroup[],
  readAtMs: number,
  nowMs: number,
  email?: string | null,
): UsageWindow[] {
  // The same id the tracker gives the account row (`stampProviderAccounts`),
  // so two machines signed in to two Google accounts pool as two logins.
  const accountId = usageAccountId({ provider: "antigravity", email: email ?? undefined });
  const out: UsageWindow[] = [];
  for (const group of groups) {
    const groupLabel = antigravityQuotaGroupShortName(group.name);
    for (const { window, type, durationMs } of WINDOW_TYPES) {
      // One bucket per kind in a group; a repeated window is malformed input.
      const bucket = group.buckets.find((entry) => entry.window === window);
      if (!bucket) continue;
      // A reset that has passed: the bucket is full again, but agy has not said so yet.
      const percentUsed = bucket.resetsAtMs !== null && bucket.resetsAtMs <= nowMs
        ? 0
        : Math.round((1 - bucket.remainingFraction) * 1000) / 10;
      const resetsAtMs = bucket.resetsAtMs !== null && bucket.resetsAtMs > nowMs
        ? bucket.resetsAtMs
        : nowMs + durationMs;
      out.push({
        provider: "antigravity",
        windowType: type,
        label: `${windowLabel({ windowType: type, windowDurationMs: durationMs })} · ${groupLabel}`,
        accountId,
        percentUsed,
        resetsAt: new Date(resetsAtMs).toISOString(),
        resetsInMs: Math.max(0, resetsAtMs - nowMs),
        windowDurationMs: durationMs,
        readAt: new Date(readAtMs).toISOString(),
      });
    }
  }
  return out;
}

type Reading = {
  groups: AntigravityUsageGroup[];
  credits: number | null;
  readAtMs: number;
  /** The Google address this reading belongs to, when it is known without a prompt. */
  email: string | null;
  /** The sign-in this reading belongs to (`signInKey`); another sign-in drops it. */
  signInKey: string;
};

function isKeyMethod(method: AntigravityAuthMethod | null): boolean {
  return method === "gemini-api-key" || method === "agent-platform";
}

/** Where the resolver looks; injectable so a test needs no real home, keyring or CLI. */
export type AntigravityEmailSources = {
  method: () => AntigravityAuthMethod | null | Promise<AntigravityAuthMethod | null>;
  tokenFile: () => { exists: boolean; email: string | null };
  keyringItemExists: () => Promise<boolean>;
  /** Asks pinned `agy login --status` silently without reading a keyring secret. */
  statusEmail: () => Promise<string | null>;
};

const defaultEmailSources: AntigravityEmailSources = {
  method: async () => (await inspectAntigravityCredentials()).effectiveMethod,
  tokenFile: readAntigravityTokenFileEmail,
  keyringItemExists: () => antigravityKeyringReadsQuietly({ fresh: true }),
  statusEmail: () => antigravityStatusEmail({ fresh: true }),
};

/**
 * The Google address of agy's active sign-in, or null when it is not known
 * for certain. Never reads a keyring secret, so it never prompts:
 *
 * 1. A key method (Gemini API key, Agent Platform) has no Google account.
 * 2. With a keyring item, ask agy which account is active. A stale file may remain.
 * 3. With only a token file, read its label directly.
 * 4. Otherwise null; the reading stays `antigravity:local`.
 */
export async function resolveAntigravityAccountEmail(sources: AntigravityEmailSources = defaultEmailSources): Promise<string | null> {
  if (isKeyMethod(await sources.method())) return null;
  const file = sources.tokenFile();
  if (await sources.keyringItemExists()) return sources.statusEmail();
  return file.exists ? file.email : null;
}

function pinnedBinary(): { path: string; args: string[] } | null {
  const resolved = resolveAcpExecutable("antigravity");
  // A quota read never downloads the agent.
  if (resolved.source === "fallback-command" || !resolved.path) return null;
  return { path: resolved.path, args: resolved.args ?? [] };
}

type QuotaReadPhase = "sign_in" | "account_lookup" | "usage_prepare" | "usage_command" | "credits_prepare" | "credits_command";
type QuotaReadProgress = { phase: QuotaReadPhase };

/** One headless slash command (`/usage`, `/credits`); its stdout, or null when agy failed. */
async function runSlashCommand(
  binary: { path: string; args: string[] },
  command: "/usage" | "/credits",
  deadline: number,
  progress: QuotaReadProgress,
): Promise<string | null> {
  progress.phase = command === "/usage" ? "usage_prepare" : "credits_prepare";
  const budget = deadline - Date.now();
  if (budget <= 0 || !await withTimeout(canProbeAntigravityLogin(), budget)) return null;
  const state = await withTimeout(inspectAntigravityCredentials(), Math.max(0, deadline - Date.now()));
  const remaining = deadline - Date.now();
  if (remaining <= 0 || !state?.authenticated || isKeyMethod(state.effectiveMethod)) return null;
  const method = state.effectiveMethod;
  const env: NodeJS.ProcessEnv = {
    // Only the effective method's Google variables, as for a chat.
    ...antigravityCredentialEnv(process.env, method),
    ...providerSelfUpdateEnv("antigravity"),
  };
  // Killed with its whole tree on a timeout (taskkill on Windows, the process
  // group elsewhere), so a stuck agy never outlives the read.
  // Includes spawn and cleanup. Reaching this phase does not prove agy started.
  progress.phase = command === "/usage" ? "usage_command" : "credits_command";
  const result = await runReapedCommand(binary.path, [...binary.args, "-p", command, "--output-format", "json"], {
    cwd: os.tmpdir(),
    env,
    timeoutMs: remaining,
    maxBuffer: 256 * 1024,
  });
  return result.exitCode === 0 ? result.stdout : null;
}

export type AntigravityQuotaReader = {
  /** The usage tracker's `antigravity` strategy. */
  poll(context: UsageProviderPollContext): Promise<UsageProviderPollResult>;
  /**
   * Whether a surface that just came on screen should start a poll for this
   * reader: no read running, the last one is older than the cache, and the
   * last check did not find agy signed out. No I/O.
   */
  wantsRead(nowMs?: number): boolean;
  /**
   * Records that an Antigravity turn just ran, so background polls refresh
   * `agy /usage` on the cache cadence while Antigravity is actively burning
   * quota (and go back to zero I/O once idle).
   */
  noteActivity(nowMs?: number): void;
  /**
   * True while an `agy` read is already running, so a second peer (or an 8 s
   * follow-up pull during a slow read) still sees `pending: ["antigravity"]`
   * until the fresh reading is published.
   */
  isReading(): boolean;
  /**
   * A peer's quota pull (`usage.getLiveQuota`) asks for a read. True when one
   * will start on the next poll (agy signed in or unknown, no read running,
   * the last one older than the cache); the caller polls and answers
   * `pending` so the peer pulls again. False when the cached reading stands.
   */
  requestRead(nowMs?: number): boolean;
  /**
   * Drops the cached reading after a sign-in / account switch / sign-out so
   * the next poll reads the new account immediately instead of waiting out the
   * 5-minute cache.
   */
  invalidate(): void;
};

export function createAntigravityQuotaReader(): AntigravityQuotaReader {
  let latest: Reading | null = null;
  /** The last read that failed (or found no agy), so a surface on screen waits out the cache before trying again. */
  let failedAtMs = 0;
  let login: "google" | "key" | "signed-out" | null = null;
  const noQuota = () => login === "key" || login === "signed-out";
  let inFlight: Promise<void> | null = null;
  /** The reading the tracker last received; later polls keep the snapshot's copy and its age. */
  let publishedReadAtMs = 0;
  /** Latest turn activity timestamp, so background weekly-quota brakes stay fresh while Antigravity is active. */
  let lastActivityAtMs = 0;
  /** Incremented on `invalidate()` so an in-flight read from the old account never overwrites the new one. */
  let generation = 0;
  /** Forces the next poll to run `agy /usage` immediately even if no usage surface is open yet. */
  let forceNextRead = false;
  /** When a peer last asked for a read (`requestRead`); a poll within the TTL counts as asked. */
  let remoteRequestedAtMs = 0;

  const lastAttemptAtMs = (): number => Math.max(latest?.readAtMs ?? 0, failedAtMs);

  const due = (reason: UsageProviderPollContext["reason"], now: number): boolean => {
    const age = now - lastAttemptAtMs();
    return reason === "user" ? age >= USER_MIN_AGE_MS : age >= CACHE_MS;
  };

  /** A failure the reading shows as "no reading"; reported so it is not silent. */
  const reportFailure = (step: string, error: unknown, phase?: QuotaReadPhase): null => {
    captureError(error, {
      fingerprint: ["usage", "antigravity_live_quota", step],
      tags: { area: "antigravity_live_quota", step },
      ...(phase ? { extra: { antigravityQuotaPhase: phase } } : {}),
      handled: true,
      level: "warning",
    });
    return null;
  };

  const read = async (readGen: number): Promise<void> => {
    const progress: QuotaReadProgress = { phase: "sign_in" };
    const warning = setTimeout(() => {
      if (generation === readGen) reportFailure("timeout", new Error("Antigravity quota exceeded its 12s budget."), progress.phase);
    }, READ_TIMEOUT_MS);
    try {
      await readQuota(readGen, progress);
    } finally {
      clearTimeout(warning);
    }
  };

  const readQuota = async (readGen: number, progress: QuotaReadProgress): Promise<void> => {
    const deadline = Date.now() + READ_TIMEOUT_MS;
    const state = await withTimeout(
      inspectAntigravityCredentials().catch((error: unknown) => reportFailure("sign_in", error)),
      READ_TIMEOUT_MS,
    );
    if (readGen !== generation) return;
    const key = state?.effectiveMethod ?? null;
    login = isKeyMethod(key) ? "key" : state?.authenticated ? "google" : state && !state.authUnknown ? "signed-out" : null;
    if (login !== "google" || !key) {
      latest = null;
      // Record the check time so API-key / Agent Platform turns do not re-trigger
      // full provider polls on every turn (invalidate() clears failedAtMs on sign-in).
      failedAtMs = Date.now();
      return;
    }
    if (latest && latest.signInKey !== key) latest = null;
    // Before agy runs, so the address and the numbers describe the same sign-in.
    progress.phase = "account_lookup";
    const email = await withTimeout(
      resolveAntigravityAccountEmail({ ...defaultEmailSources, method: () => key })
        .catch((error: unknown) => reportFailure("email", error)),
      Math.max(0, deadline - Date.now()),
    );
    if (readGen !== generation) return;
    const binary = pinnedBinary();
    if (!binary) {
      failedAtMs = Date.now();
      return;
    }
    const usage = await runSlashCommand(binary, "/usage", deadline, progress).catch((error: unknown) => reportFailure("usage_spawn", error));
    if (readGen !== generation) return;
    const groups = usage == null ? null : parseAntigravityUsage(usage);
    if (usage != null && !groups) {
      // agy answered, in a shape this reader does not know (a new agy build).
      reportFailure("usage_parse", new Error(`agy /usage output did not parse (${usage.length} bytes)`));
    }
    if (!groups) {
      failedAtMs = Date.now();
      return;
    }
    // Same cadence as the quota: read only alongside it, never on its own.
    const creditsOut = await runSlashCommand(binary, "/credits", deadline, progress).catch((error: unknown) => reportFailure("credits_spawn", error));
    if (readGen !== generation) return;
    const credits = creditsOut == null ? null : parseAntigravityCredits(creditsOut);
    if (creditsOut != null && credits == null) {
      reportFailure("credits_parse", new Error(`agy /credits output did not parse (${creditsOut.length} bytes)`));
    }
    // Credits carry over only within one account.
    const carriedCredits = latest && latest.email === email ? latest.credits : null;
    latest = { groups, credits: credits ?? carriedCredits, readAtMs: Date.now(), signInKey: key, email };
    failedAtMs = 0;
  };

  const wantsRead = (nowMs: number): boolean =>
    !inFlight && (forceNextRead || (!noQuota() && due("automatic", nowMs)));

  return {
    wantsRead(nowMs = Date.now()) {
      return wantsRead(nowMs);
    },
    noteActivity(nowMs = Date.now()) {
      lastActivityAtMs = Math.max(lastActivityAtMs, nowMs);
      // A completed Antigravity turn can reflect an external OAuth sign-in, or
      // an API-key / Agent Platform turn. Re-check signed-out state only after
      // CACHE_MS so API-key turns never trigger a full poll on every turn.
      if (noQuota() && nowMs - lastAttemptAtMs() >= CACHE_MS) login = null;
    },
    isReading() {
      return inFlight !== null;
    },
    requestRead(nowMs = Date.now()) {
      if (noQuota() || !wantsRead(nowMs)) return false;
      remoteRequestedAtMs = nowMs;
      return true;
    },
    invalidate() {
      // Clear both the token-file cache and keyring/generation cache synchronously
      // so antigravityStatusEmail() never reuses the previous account's email.
      invalidateAntigravityAuthCache();
      generation += 1;
      latest = null;
      failedAtMs = 0;
      login = null;
      publishedReadAtMs = 0;
      forceNextRead = true;
    },
    async poll(context) {
      const now = Date.now();
      const recentlyActive = lastActivityAtMs > 0 && now - lastActivityAtMs < ACTIVE_TURN_WINDOW_MS;
      const forced = forceNextRead;
      const remoteAsked = remoteRequestedAtMs > 0 && now - remoteRequestedAtMs < REMOTE_REQUEST_TTL_MS;
      const asked = forced || remoteAsked || context.reason === "user" || context.onScreen === true || recentlyActive;
      if (asked && !inFlight && (forced || due(context.reason, now))) {
        forceNextRead = false;
        remoteRequestedAtMs = 0;
        const readGen = generation;
        inFlight = read(readGen).finally(() => {
          inFlight = null;
        });
      }
      // A poll from a surface on screen waits for agy (the other providers
      // are read alongside, so it adds no time unless agy is the slowest).
      if (inFlight && asked) await inFlight;
      // If `invalidate()` fired while the previous read was in flight, start
      // one fresh read for the new account immediately.
      if (forceNextRead && !inFlight) {
        forceNextRead = false;
        const readGen = generation;
        inFlight = read(readGen).finally(() => {
          inFlight = null;
        });
        await inFlight;
      }
      if (login === "key") return { windows: [], errors: [] };
      if (login === "signed-out") return { disposition: "not_signed_in", windows: [], errors: [] };
      const reading = latest as Reading | null;
      // Nothing new since the last poll published it, no reading yet, or the
      // read failed: keep what the snapshot shows (its age included), never an
      // error row. With no reading the band links to Google's page instead.
      if (!reading || reading.readAtMs <= publishedReadAtMs) {
        return { disposition: "preserve_previous", windows: [], errors: [] };
      }
      publishedReadAtMs = reading.readAtMs;
      const windows = antigravityUsageToWindows(reading.groups, reading.readAtMs, Date.now(), reading.email);
      const providerMessages = antigravityCreditsMessages(reading.credits);
      return {
        windows,
        freshWindowCount: windows.length,
        source: "cli",
        errors: [],
        ...(providerMessages.length ? { providerMessages } : {}),
        ...(reading.email ? { accountEmail: reading.email } : {}),
      };
    },
  };
}
