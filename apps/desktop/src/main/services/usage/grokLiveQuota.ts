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
import { grokBuildSession, grokBuildUserId } from "../shared/grokAuthFile";
import { userProcessEnv } from "../shared/hostRuntimeEnv";
import { grokConfigHome } from "../shared/providerConfigHomes";
import { runReapedCommand } from "../shared/runReapedCommand";
import { asRecord, sha256Hex, toOptionalString } from "../shared/utils";
import { isoField, quotaWindow, wholePercent } from "./providerQuotaParsers";
import { usageAccountId } from "./usageAccountId";
import type { OnDemandQuotaReader, UsageProviderPollContext, UsageProviderPollResult } from "./usageProviderStrategies";

const WEEK_MS = 7 * 24 * 60 * 60_000;
/** Background reads continue this long after a Grok turn. */
const ACTIVE_TURN_WINDOW_MS = 15 * 60_000;
/** One budget for the whole read: a cold start takes about 6 s, and a Refresh answers all providers together within 20 s. */
const READ_TIMEOUT_MS = 12_000;
const WHOAMI_TIMEOUT_MS = 4_000;
/** A reading (or a failed read) is kept this long before a surface on screen reads again. */
const CACHE_MS = 5 * 60_000;
/** A person's Refresh reads again unless the reading is this new. */
const USER_MIN_AGE_MS = 60_000;
/** A peer's `requestRead` is honoured by a poll within this long, then forgotten. */
const REMOTE_REQUEST_TTL_MS = 60_000;

export type GrokUsage =
  | { kind: "ok"; plan: string | null; period: "weekly" | "monthly"; percentUsed: number; resetsAt: string | null; payAsYouGo: { usedCents: number; limitCents: number | null } | null }
  /** An account with no plan limit to draw. */
  | { kind: "no_plan" };

/** What Grok prints when it refuses the saved login. */
const SIGNED_OUT = /not (signed|logged) in/i;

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
  // No percent because part of the read failed is not "no limit".
  if (root.usedPercent == null) return root.partialFailure == null ? { kind: "no_plan" } : null;
  const percentUsed = wholePercent(root.usedPercent);
  const period = root.period;
  if (percentUsed == null || (period !== "weekly" && period !== "monthly")) return null;
  const spend = asRecord(root.payAsYouGo);
  const usedCents = cents(spend?.usedCents);
  return {
    kind: "ok",
    plan: toOptionalString(root.plan) ?? null,
    period,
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

/**
 * The saved account login, without its tokens; null when Grok Build 2.x has
 * none, "unreadable" for a file caught half-written, which is not a sign-out.
 */
async function readLogin(env: NodeJS.ProcessEnv): Promise<Login | null | "unreadable"> {
  let session: Record<string, unknown> | null;
  try {
    session = grokBuildSession(JSON.parse(await readFile(path.join(grokConfigHome({ env }), "auth.json"), "utf8")));
  } catch (error) {
    return (error as NodeJS.ErrnoException).code === "ENOENT" ? null : "unreadable";
  }
  const secret = toOptionalString(session?.refresh_token) ?? toOptionalString(session?.key);
  if (!session || !secret) return null;
  return { id: grokBuildUserId(session) ?? sha256Hex(secret), email: toOptionalString(session.email) ?? null };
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
  /**
   * True until this login has a reading of its own: what the snapshot holds is
   * another login's, or (after a restart) one nothing ties to this login.
   */
  let unverified = true;
  /** A read for an earlier login never overwrites this one. */
  let generation = 0;

  const reset = (next: Login | null): void => {
    if (next?.id !== login?.id) unverified = true;
    generation += 1;
    inFlight = null;
    login = next;
    reading = null;
    outcome = null;
    unpublished = false;
    lastAttemptAtMs = 0;
  };

  /** A reading may come without a reset time; that one is not past it. */
  const pastReset = (window: UsageWindow, now: number): boolean => Date.parse(window.resetsAt) <= now;

  const due = (byPerson: boolean, now: number): boolean =>
    now - lastAttemptAtMs >= (byPerson || reading?.windows.some((window) => pastReset(window, now)) ? USER_MIN_AGE_MS : CACHE_MS);

  const wantsRead = (now: number): boolean => !inFlight && (forceNextRead || due(false, now));

  const report = (step: string, detail: string): void => {
    captureError(new Error(`Grok Build usage: ${detail}`), {
      fingerprint: ["usage", "grok_live_quota", step],
      tags: { area: "grok_live_quota", step },
      handled: true,
      level: "warning",
    });
  };

  const failed = (detail: string, errorKind: UsageProviderErrorKind): Outcome => {
    // Once per run of failures, so an offline evening is one report.
    if (outcome?.kind !== "failed") report(errorKind, detail);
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
    const deadline = Date.now() + READ_TIMEOUT_MS;
    // 2.x leaves `email` empty in its file. Machines pool a login by email, so
    // ask once per login, before the numbers and never beside them: two Grok
    // processes could renew one login at once.
    if (!current.email) {
      const whoami = await run(["whoami", "--format", "json"], WHOAMI_TIMEOUT_MS);
      current.email = whoami.exitCode === 0 ? parseWhoamiEmail(whoami.stdout) : null;
      if (!current.email && !SIGNED_OUT.test(`${whoami.stdout}${whoami.stderr}`)) report("whoami", "the account lookup gave no email");
    }
    const email = current.email;
    const usage = await run(["usage", "--json"], Math.max(1, deadline - Date.now()));
    if (usage.timedOut) return failed("the usage command timed out", "timeout");
    if (usage.error) return failed("the usage command could not run", "unavailable");
    if (usage.exitCode !== 0) {
      if (SIGNED_OUT.test(usage.stderr)) return { kind: "absent" };
      return failed(`the usage command failed (exit ${usage.exitCode ?? "none"})`, "unavailable");
    }
    const parsed = parseGrokUsage(usage.stdout);
    if (!parsed) return failed("the usage answer had no usage percent", "invalid_response");
    if (parsed.kind === "no_plan") return { kind: "absent" };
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
      .catch((): Outcome => failed("the usage read stopped", "unknown"))
      .then(async (next) => {
        // Another login saved while Grok ran: whose numbers these are is unknown. The next poll reads again.
        const saved = await readLogin(env);
        if (readGeneration !== generation || (saved !== "unreadable" && saved?.id !== current.id)) return;
        lastAttemptAtMs = Date.now();
        if (!next) return;
        outcome = next;
        unpublished = true;
        if (next.kind === "failed") return;
        reading = next.kind === "reading" ? next : null;
        unverified = false;
      })
      .finally(() => {
        if (inFlight === task) inFlight = null;
      });
    inFlight = task;
    return task;
  };

  /** The snapshot's Grok accounts that are not this login's; their numbers never stand in for it. */
  const otherAccounts = (context: UsageProviderPollContext): string[] => {
    const own = login?.email ? usageAccountId({ provider: "grok", email: login.email }) : null;
    const unnamed = usageAccountId({ provider: "grok" });
    return (context.previousSnapshot?.windows ?? []).flatMap(({ provider, accountId }) =>
      provider === "grok" && accountId && accountId !== own && (unverified || (own && accountId !== unnamed)) ? [accountId] : []);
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
      reset(login);
      forceNextRead = true;
    },
    async poll(context) {
      const env = userProcessEnv();
      const saved = await readLogin(env);
      if (saved === "unreadable") return preserve;
      if (saved?.id !== login?.id) reset(saved);
      const now = Date.now();
      if (!login) {
        lastAttemptAtMs = now;
        forceNextRead = false;
        return absent;
      }
      if (context.localOnly) {
        // Nothing asks Grok now: a current reading of this login stays. An old
        // one goes, and so does one from before a restart, which has no login to match.
        return reading && !reading.windows.some((window) => pastReset(window, now)) ? preserve : absent;
      }
      // `remote` with `explicitRefresh` is a person's Refresh on the phone or Web.
      const byPerson = context.reason === "user" || context.explicitRefresh === true;
      const asked = forceNextRead
        || now - remoteRequestedAtMs < REMOTE_REQUEST_TTL_MS
        || byPerson
        || context.onScreen === true
        || now - lastActivityAtMs < ACTIVE_TURN_WINDOW_MS;
      if (asked && !inFlight && (forceNextRead || due(byPerson, now))) void startRead(login, env);
      if (asked && inFlight) await inFlight;
      // The limit reset and there is no newer reading: the old percent is no
      // longer true. No card until the next read, never an empty ring.
      const shown = (context.previousSnapshot?.windows ?? []).filter((window) => window.provider === "grok");
      if (!unpublished && shown.length && shown.every((window) => pastReset(window, now))) return absent;
      const latest = outcome as Outcome | null;
      if (latest?.kind === "absent") return absent;
      const others = otherAccounts(context);
      if (!latest) return others.length ? absent : preserve;
      // The snapshot can lose a published reading (the provider switched off and on).
      const lost = latest.kind === "reading" && context.previousSnapshot != null && now - lastAttemptAtMs < CACHE_MS
        && !context.previousSnapshot.windows.some((window) => window.provider === "grok")
        && !latest.windows.some((window) => pastReset(window, now));
      if (!unpublished && !lost) return preserve;
      unpublished = false;
      if (latest.kind === "failed") {
        return {
          windows: [],
          errors: [`grok: ${latest.detail}`],
          errorKind: latest.errorKind,
          source: "cli",
          ...(login.email ? { accountEmail: login.email } : {}),
          ...(others.length ? { absentAccounts: others.map((accountId) => ({ accountId, isDefault: true })) } : {}),
        };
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
