/**
 * Live plan usage for Grok Build, from its own documented command:
 * `grok usage --json`, run headless from DAEX's pinned copy. Grok reads its
 * usage with its own login, so DAEX never sends the token anywhere. (The 1.x
 * billing endpoint on cli-chat-proxy.grok.com answers 401 to a 2.x login.)
 *
 * The result (2.0.31, checked 2027-01-02; 2 s warm, 6 s cold):
 *
 *   { "status": "ok", "plan": "Ultra", "period": "weekly", "usedPercent": 17.64,
 *     "resetsAt": "2027-01-06T22:36:51Z",
 *     "payAsYouGo": { "mode": "unlimited", "usedCents": 0 }, "partialFailure": null }
 *
 * `status` is otherwise `managedByTeam`, `apiKey`, `modelEndpoint`,
 * `selfMetered` or `noBillingData`, with no other field: that account has no
 * plan limit to show, so it gets no card. Signed out, it exits 1 with "Not
 * signed in" on stderr.
 *
 * When it runs: each read starts Grok, so never on the usage tracker's timer
 * alone. It runs while a usage surface is on screen, on a person's Refresh,
 * when a peer asks, or while Grok turns are running, and then only when the
 * last read is older than {@link CACHE_MS}. `localOnly` (DAEX has not used
 * Grok lately) starts nothing.
 */
import { readFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import type { UsageProviderErrorKind, UsageProviderMessage, UsageWindow } from "../../../shared/types";
import { stripCompetingGrokEnv } from "../../../shared/grokSupervision";
import { GROK_NO_AUTO_UPDATE_ARG, providerSelfUpdateEnv } from "../../../shared/pinnedToolSpawnEnv";
import { captureError } from "../../../shared/sentry/capture";
import { resolveGrokExecutable } from "../ai/acpExecutables";
import { grokBuildSession } from "../shared/grokAuthFile";
import { userProcessEnv } from "../shared/hostRuntimeEnv";
import { grokConfigHome } from "../shared/providerConfigHomes";
import { runReapedCommand } from "../shared/runReapedCommand";
import { asRecord, sha256Hex, toOptionalString } from "../shared/utils";
import { isoField, quotaWindow, wholePercent } from "./providerQuotaParsers";
import type { OnDemandQuotaReader, UsageProviderPollContext, UsageProviderPollResult } from "./usageProviderStrategies";

const WEEK_MS = 7 * 24 * 60 * 60_000;
/** Background reads continue this long after a Grok turn. */
const ACTIVE_TURN_WINDOW_MS = 15 * 60_000;
/** A cold start takes about 6 s. */
const USAGE_TIMEOUT_MS = 20_000;
const WHOAMI_TIMEOUT_MS = 8_000;
/** A reading (or a failed read) is kept this long before a surface on screen reads again. */
const CACHE_MS = 5 * 60_000;
/** A person's Refresh reads again unless the reading is this new. */
const USER_MIN_AGE_MS = 60_000;
/** A peer's `requestRead` is honoured by a poll within this long, then forgotten. */
const REMOTE_REQUEST_TTL_MS = 60_000;

export type GrokUsage =
  /** `percentUsed` null: an account with no plan limit to draw. */
  | { kind: "ok"; plan: string | null; period: "weekly" | "monthly"; percentUsed: number | null; resetsAt: string | null; payAsYouGo: { usedCents: number; limitCents: number | null } | null }
  | { kind: "no_plan" };

const NO_PLAN_STATUSES = new Set(["managedByTeam", "apiKey", "modelEndpoint", "selfMetered", "noBillingData"]);

const cents = (value: unknown): number | null =>
  typeof value === "number" && Number.isFinite(value) && value >= 0 ? value : null;

/** One `grok usage --json` answer; null when it is not one, or its usage part failed. */
export function parseGrokUsage(stdout: string): GrokUsage | null {
  let root: Record<string, unknown> | null;
  try {
    root = asRecord(JSON.parse(stdout.trim()));
  } catch {
    return null;
  }
  const status = toOptionalString(root?.status);
  if (!root || !status) return null;
  if (NO_PLAN_STATUSES.has(status)) return { kind: "no_plan" };
  if (status !== "ok") return null;
  const percentUsed = wholePercent(root.usedPercent);
  const period = root.period === "weekly" || root.period === "monthly" ? root.period : null;
  // A percent with no known period, or none because part of the read failed, is not a reading.
  if (percentUsed != null ? !period : root.usedPercent != null || root.partialFailure != null) return null;
  const spend = asRecord(root.payAsYouGo);
  const usedCents = cents(spend?.usedCents);
  return {
    kind: "ok",
    plan: toOptionalString(root.plan) ?? null,
    period: period ?? "monthly",
    percentUsed,
    resetsAt: isoField(root, "resetsAt"),
    payAsYouGo: usedCents == null ? null : { usedCents, limitCents: cents(spend?.limitCents) },
  };
}

const dollars = (value: number): string => `$${(value / 100).toFixed(2)}`;

/** The usage panel's line for spend past the plan; none until there is some. */
function payAsYouGoMessages(usage: Extract<GrokUsage, { kind: "ok" }>): UsageProviderMessage[] {
  const spend = usage.payAsYouGo;
  if (!spend || spend.usedCents <= 0) return [];
  const limit = spend.limitCents ? ` of ${dollars(spend.limitCents)}` : "";
  return [{
    provider: "grok",
    id: "grok-pay-as-you-go",
    kind: "headline",
    message: `${dollars(spend.usedCents)}${limit} pay-as-you-go used`,
  }];
}

type Login = { id: string; email: string | null };

/** The saved account login, without its tokens; null when Grok Build 2.x has none. */
async function readLogin(env: NodeJS.ProcessEnv): Promise<Login | null> {
  let session: Record<string, unknown> | null;
  try {
    session = grokBuildSession(JSON.parse(await readFile(path.join(grokConfigHome({ env }), "auth.json"), "utf8")));
  } catch {
    return null;
  }
  const secret = toOptionalString(session?.refresh_token) ?? toOptionalString(session?.key);
  if (!session || !secret) return null;
  const userId = typeof session.user_id === "number" ? String(session.user_id) : toOptionalString(session.user_id);
  return { id: userId ?? sha256Hex(secret), email: toOptionalString(session.email) ?? null };
}

function parseWhoamiEmail(stdout: string): string | null {
  try {
    return toOptionalString(asRecord(asRecord(JSON.parse(stdout.trim()))?.userInfo)?.email) ?? null;
  } catch {
    return null;
  }
}

type Outcome =
  | { kind: "reading"; windows: UsageWindow[]; messages: UsageProviderMessage[]; email: string | null; plan: string | null }
  /** Nothing to show: Grok refused the login, or the account has no plan limit. */
  | { kind: "absent" }
  | { kind: "failed"; detail: string; errorKind: UsageProviderErrorKind };

export function createGrokQuotaReader(): OnDemandQuotaReader {
  let login: Login | null = null;
  /** The last reading of `login`; kept through a failed read. */
  let reading: Extract<Outcome, { kind: "reading" }> | null = null;
  let outcome: Outcome | null = null;
  /** False once the tracker has received `outcome`; later polls keep its copy and its age. */
  let unpublished = false;
  let lastAttemptAtMs = 0;
  let inFlight: Promise<void> | null = null;
  let lastActivityAtMs = 0;
  let remoteRequestedAtMs = 0;
  let forceNextRead = false;
  /** A read for an earlier login never overwrites this one. */
  let generation = 0;

  const reset = (next: Login | null): void => {
    generation += 1;
    login = next;
    reading = null;
    outcome = null;
    unpublished = false;
    lastAttemptAtMs = 0;
  };

  const due = (reason: UsageProviderPollContext["reason"], now: number): boolean =>
    now - lastAttemptAtMs >= (reason === "user" ? USER_MIN_AGE_MS : CACHE_MS);

  const wantsRead = (now: number): boolean => !inFlight && (forceNextRead || due("automatic", now));

  const failed = (detail: string, errorKind: UsageProviderErrorKind, report = false): Outcome => {
    if (report) {
      captureError(new Error(`Grok Build usage: ${detail}`), {
        fingerprint: ["usage", "grok_live_quota", errorKind],
        tags: { area: "grok_live_quota", step: errorKind },
        handled: true,
        level: "warning",
      });
    }
    return { kind: "failed", detail, errorKind };
  };

  const readUsage = async (current: Login, env: NodeJS.ProcessEnv): Promise<Outcome | null> => {
    const resolved = resolveGrokExecutable();
    // A usage read never downloads the agent.
    if (resolved.source === "fallback-command" || !resolved.path) return null;
    const childEnv: NodeJS.ProcessEnv = { ...env, ...providerSelfUpdateEnv("grok") };
    // A key in the environment wins over the login, and has no plan.
    stripCompetingGrokEnv(childEnv);
    const run = (args: string[], timeoutMs: number) => runReapedCommand(
      resolved.path,
      [...(resolved.args ?? []), GROK_NO_AUTO_UPDATE_ARG, ...args],
      { cwd: os.tmpdir(), env: childEnv, timeoutMs, maxBuffer: 256 * 1024 },
    );
    // 2.x leaves `email` empty in its file. Machines pool a login by email, so ask once per login.
    const [usage, email] = await Promise.all([
      run(["usage", "--json"], USAGE_TIMEOUT_MS),
      current.email ?? run(["whoami", "--format", "json"], WHOAMI_TIMEOUT_MS)
        .then((result) => (result.exitCode === 0 ? parseWhoamiEmail(result.stdout) : null)),
    ]);
    current.email = email;
    if (usage.timedOut) return failed("the usage command timed out", "timeout", true);
    if (usage.exitCode !== 0) {
      if (/not (signed|logged) in/i.test(usage.stderr)) return { kind: "absent" };
      return failed(`the usage command failed (exit ${usage.exitCode ?? "none"})`, "unavailable");
    }
    const parsed = parseGrokUsage(usage.stdout);
    if (!parsed) return failed("the usage answer had no usage percent", "invalid_response", true);
    if (parsed.kind === "no_plan" || parsed.percentUsed == null) return { kind: "absent" };
    const now = Date.now();
    return {
      kind: "reading",
      email,
      plan: parsed.plan,
      messages: payAsYouGoMessages(parsed),
      windows: [{
        ...quotaWindow({
          provider: "grok",
          windowType: parsed.period,
          percentUsed: parsed.percentUsed,
          resetsAt: parsed.resetsAt,
          nowMs: now,
          email,
          ...(parsed.period === "weekly" ? { windowDurationMs: WEEK_MS } : {}),
        }),
        readAt: new Date(now).toISOString(),
      }],
    };
  };

  const startRead = (current: Login, env: NodeJS.ProcessEnv): Promise<void> => {
    forceNextRead = false;
    remoteRequestedAtMs = 0;
    const readGeneration = generation;
    const task = readUsage(current, env)
      .catch((): Outcome => failed("the usage command could not run", "unavailable", true))
      .then((next) => {
        if (readGeneration !== generation) return;
        lastAttemptAtMs = Date.now();
        if (!next) return;
        outcome = next;
        unpublished = true;
        if (next.kind !== "failed") reading = next.kind === "reading" ? next : null;
      })
      .finally(() => {
        if (inFlight === task) inFlight = null;
      });
    inFlight = task;
    return task;
  };

  const absent: UsageProviderPollResult = { disposition: "not_signed_in", windows: [], errors: [] };
  const preserve: UsageProviderPollResult = { disposition: "preserve_previous", windows: [], errors: [] };

  return {
    wantsRead: (now = Date.now()) => wantsRead(now),
    noteActivity(now = Date.now()) {
      lastActivityAtMs = Math.max(lastActivityAtMs, now);
    },
    isReading: () => inFlight !== null,
    requestRead(now = Date.now()) {
      // A login with nothing to show answers from here; a surface on this machine checks again.
      if ((lastAttemptAtMs > 0 && (!login || outcome?.kind === "absent")) || !wantsRead(now)) return false;
      remoteRequestedAtMs = now;
      return true;
    },
    invalidate() {
      reset(null);
      inFlight = null;
      forceNextRead = true;
    },
    async poll(context) {
      const env = userProcessEnv();
      const saved = await readLogin(env);
      if (saved?.id !== login?.id) {
        const keepForced = forceNextRead;
        reset(saved);
        inFlight = null;
        forceNextRead = keepForced;
      }
      const now = Date.now();
      if (!login) {
        lastAttemptAtMs = now;
        forceNextRead = false;
        return absent;
      }
      if (context.localOnly) {
        // Nothing asks Grok now: a current reading of this login stays, an old one goes.
        return reading?.windows.every((window) => Date.parse(window.resetsAt) > now) ? preserve : absent;
      }
      const asked = forceNextRead
        || now - remoteRequestedAtMs < REMOTE_REQUEST_TTL_MS
        || context.reason === "user"
        || context.onScreen === true
        || now - lastActivityAtMs < ACTIVE_TURN_WINDOW_MS;
      if (asked && !inFlight && (forceNextRead || due(context.reason, now))) void startRead(login, env);
      if (asked && inFlight) await inFlight;
      const latest = outcome as Outcome | null;
      if (latest?.kind === "absent") return absent;
      if (!latest || !unpublished) return preserve;
      unpublished = false;
      if (latest.kind === "failed") {
        return { windows: [], errors: [`grok: ${latest.detail}`], errorKind: latest.errorKind, source: "cli" };
      }
      return {
        windows: latest.windows,
        errors: [],
        source: "cli",
        ...(latest.messages.length ? { providerMessages: latest.messages } : {}),
        ...(latest.email ? { accountEmail: latest.email } : {}),
        ...(latest.plan ? { accountPlan: latest.plan } : {}),
      };
    },
  };
}
