/**
 * DAEX Verify: reviews of pull requests, run on the account's own computer. The server keeps the
 * settings, decides what is reviewed, hands each run to the computer named for it, and keeps what
 * came of it. It holds no GitHub App key: the webhook relay tells it about pull requests
 * (`handleVerifyEvent`) and posts the finished review (`publishRun`), both with their shared secret.
 *
 * Every row belongs to one account. Turning a repository on needs push access to it, asked at
 * GitHub, and one account has it on at a time. Whether a pull request comes from a fork, and its
 * commits, are GitHub's word and never a client's: that decides if its code is run.
 *
 * There is no timer. A run whose computer went away is closed when somebody next reads or asks.
 */
import { DEFAULT_ONLINE_WINDOW_MS } from "../directory";
import type { GithubAppEnv } from "../githubApp/grants";
import { buildDeeplink } from "../../../desktop/src/shared/deeplinks";
import { verifyRepoRefOf } from "../../../desktop/src/shared/verify/verifyRoutes";
import { verifyIsIncomplete } from "../../../desktop/src/shared/verify/verifyGithubFormat";
import { verifyComputeRefusal, verifyNeedsPaths, verifyRunDecision, verifySandboxPolicy, verifyTargetFor } from "../../../desktop/src/shared/verify/verifyPolicy";
import {
  VERIFY_FEEDBACK, VERIFY_ID, VERIFY_LIMITS, VERIFY_SHA, VERIFY_SNAPSHOT_HEALTH,
  defaultVerifyRepoConfig, finalizeVerifySteps, parseVerifyFinding, parseVerifyRepoConfig, parseVerifySteps, pendingVerifySteps,
  type VerifyClaim, type VerifyCloudShape, type VerifyFeedback, type VerifyFinding, type VerifyHome, type VerifyIngressEvent, type VerifyIngressResult, type VerifyMachineTarget, type VerifyMemoryRule,
  type VerifyPublishRequest, type VerifyPublishResult, type VerifyRecheck, type VerifyRepoConfig, type VerifyRepoSummary, type VerifyRun, type VerifyRunChat, type VerifyRunDetail,
  type VerifyRunStatus, type VerifyRunTrigger, type VerifySnapshotHealth, type VerifySnapshotPiggyback, type VerifyStats,
} from "../../../desktop/src/shared/verify/verifyTypes";
import { ACCOUNT_BLOCKED_MESSAGE, isCloudBlocked } from "./blocks";
import { CLOUD_EVENT_WAKE_HEADER, CLOUD_PATHS, type CloudRepoSnapshotRefreshResult } from "./contract";
import { presentsEventWakeSecret } from "./eventWakes";
import { badRequest, clippedText, fail, json, readJson, shortString, tooManyRequests, UNREADABLE_REQUEST_MESSAGE } from "./http";
import { macReaches } from "./macSwitch";
import { logCloud, reportCloudFailure, takeRequest, type CloudEnv } from "./store";
import {
  CHARGE_ENDED_RUN_SQL,
  accruedCreditsSql,
  checkVerifyAccountCredits,
  checkVerifyCloudEligibility,
  finalizeVerifyStepsSql,
  settleUserVerifyCreditsStatements,
  settleVerifyRunCreditsStatements,
  verifyCloudRates,
  verifyCloudSizeOf,
  verifyCreditsMilli,
  verifyReservation,
} from "./verifyCredits";
import {
  destroyVerifyRunnerForRun,
  destroyVerifyRunnersForRepo,
  enqueueCloudVerifyRun,
  type VerifyCloudRunnerDeps,
} from "./verifyCloudRunner";
import { verifyAvailableRepos, verifyPull, verifyPushAccess } from "./verifyGithubAccess";

export type VerifyEnv = CloudEnv & GithubAppEnv & { CLOUD_EVENT_WAKE_SECRET?: string };
/** Refreshes the shared snapshot from a computer on clean main (`refreshSnapshotFromVerify`). */
export type VerifySnapshotRefresh = (at: VerifySnapshotPiggyback, repo: string, config: VerifyRepoConfig, lastRefreshAt: number | null) => Promise<CloudRepoSnapshotRefreshResult>;

export const INTERNAL_VERIFY_EVENT_PATH = "/cloud/internal/verify-event";

const MINUTE = 60_000;
const DAY = 24 * 60 * MINUTE;
/** A running computer writes every minute. One that is silent this long is gone. */
const LOST_MS = 10 * MINUTE;
/** A review nobody's computer picked up in this time is of a commit that moved on. */
const WAITING_MS = DAY;
const KEPT_MS = 180 * DAY;
const MAX_WAITING = 50;
const MAX_REPOS = 200;
const RECENT_RUNS = 50;
/** How long a yes from GitHub about push access counts. */
const ACCESS_MS = DAY;
const PUBLISH_TIMEOUT_MS = 120_000;
/** A post that holds its claim this long was cut off. */
const PUBLISH_CLAIM_MS = PUBLISH_TIMEOUT_MS + 10_000;

type RepoRow = {
  user_id: string; repo_key: string; repo: string; enabled: number; config_json: string; default_branch?: string | null;
  snapshot_health: VerifySnapshotHealth; snapshot_sha: string | null; snapshot_detail: string | null; snapshot_checked_at: number | null; snapshot_refreshed_at: number | null;
  access_checked_at: number; updated_at: number;
};
type RunRow = {
  run_id: string; user_id: string; repo_key: string; repo: string; pr_number: number; pr_title: string; author: string | null; is_fork: number;
  head_sha: string; base_sha: string; head_ref: string; base_ref: string; trigger_kind: VerifyRunTrigger; status: VerifyRunStatus;
  target_json: string; steps_json: string; chats_json: string; rechecks_json: string; publish_json: string | null;
  machine_key: string | null; lane_id: string | null; model_id?: string | null; scope_json: string | null; credits_milli: number; error: string | null; superseded_by: string | null;
  created_at: number; started_at: number | null; ended_at: number | null; updated_at: number;
};
type FindingRow = { finding_id: string; finding_json: string; thread_id: string | null; feedback: VerifyFeedback; resolved_at: number | null };
type RuleRow = { repo_key: string; rule_id: string; text: string; source_run_id: string | null; source_finding_id: string | null; created_at: number };

const runOf = (row: RunRow): VerifyRun => {
  const rawSteps = JSON.parse(row.steps_json) as VerifyRun["steps"];
  // Only heal stopped/failed/skipped runs — NEVER rewrite a `completed` run's `pending` steps
  // into `skipped` (which would falsely satisfy `verifyIsIncomplete`) or `running` into `cancelled`.
  const steps = row.status === "cancelled" || row.status === "failed" || row.status === "skipped"
    ? finalizeVerifySteps(rawSteps, row.ended_at ?? row.updated_at, row.status === "failed" ? "failed" : "cancelled")
    : rawSteps;
  return {
    id: row.run_id, repo: row.repo, prNumber: row.pr_number, prTitle: row.pr_title, prUrl: `https://github.com/${row.repo}/pull/${row.pr_number}`,
    author: row.author, isFork: row.is_fork === 1, headSha: row.head_sha, baseSha: row.base_sha, headRef: row.head_ref, baseRef: row.base_ref,
    trigger: row.trigger_kind, status: row.status, steps, chats: JSON.parse(row.chats_json) as VerifyRunChat[],
    target: JSON.parse(row.target_json) as VerifyMachineTarget, machineKey: row.machine_key, laneId: row.lane_id, modelId: row.model_id ?? null, rechecks: JSON.parse(row.rechecks_json) as VerifyRecheck[],
    publish: row.publish_json ? JSON.parse(row.publish_json) as VerifyRun["publish"] : null, creditsMilli: row.credits_milli, error: row.error, supersededBy: row.superseded_by,
    createdAt: row.created_at, startedAt: row.started_at, endedAt: row.ended_at, updatedAt: row.updated_at,
  };
};
const findingOf = (row: FindingRow): VerifyFinding => ({
  ...JSON.parse(row.finding_json) as VerifyFinding,
  ...(row.thread_id ? { githubThreadId: row.thread_id } : {}), ...(row.resolved_at ? { resolvedAt: row.resolved_at } : {}), feedback: row.feedback,
});
const ruleOf = (row: RuleRow): VerifyMemoryRule => ({
  id: row.rule_id, text: row.text, createdAt: row.created_at,
  ...(row.source_run_id ? { sourceRunId: row.source_run_id } : {}), ...(row.source_finding_id ? { sourceFindingId: row.source_finding_id } : {}),
});
/** The saved settings with the learned rules. Settings this server can't read are off. */
function configOf(row: RepoRow, rules: readonly RuleRow[]): VerifyRepoConfig {
  const read = parseVerifyRepoConfig(JSON.parse(row.config_json));
  if (!read.ok) logCloud("cloud.verify_config_unreadable", { message: read.message });
  return { ...(read.ok ? read.value : defaultVerifyRepoConfig()), enabled: read.ok && row.enabled === 1, memoryRules: rules.map(ruleOf) };
}

type Db = Pick<CloudEnv, "DB">;
const rulesRead = (env: Db, userId: string, key: string): D1PreparedStatement =>
  env.DB.prepare("select * from cloud_verify_memory_rules where user_id = ? and repo_key = ? order by created_at, rule_id limit ?").bind(userId, key, VERIFY_LIMITS.memoryRules);
type SavedRepo = { row: RepoRow; config: VerifyRepoConfig };
async function savedRepo(env: Db, userId: string, repo: string): Promise<SavedRepo | null> {
  const key = repo.toLowerCase();
  const [repos, rules] = await env.DB.batch([env.DB.prepare("select * from cloud_verify_repos where user_id = ? and repo_key = ?").bind(userId, key), rulesRead(env, userId, key)]);
  const row = repos!.results?.[0] as RepoRow | undefined;
  return row ? { row, config: configOf(row, (rules!.results ?? []) as RuleRow[]) } : null;
}
const runRow = (env: Db, userId: string, runId: string): Promise<RunRow | null> =>
  env.DB.prepare("select * from cloud_verify_runs where run_id = ? and user_id = ?").bind(runId, userId).first<RunRow>();
async function findingsOf(env: Db, userId: string, runId: string): Promise<VerifyFinding[]> {
  const { results } = await env.DB.prepare("select * from cloud_verify_findings where run_id = ? and user_id = ? order by place").bind(runId, userId).all<FindingRow>();
  return (results ?? []).map(findingOf);
}
const monthStart = (now: number): number => Date.UTC(new Date(now).getUTCFullYear(), new Date(now).getUTCMonth(), 1);
const noRun = (): Response => fail("not_found", "That review was not found on this account.", 404);
const noRepo = (): Response => fail("not_found", "Verify is not set up for that repository.", 404);

/** Closes what nobody works on: a run whose computer went silent, and one no computer took in a day. */
async function closeLost(env: Db, userId: string, now: number): Promise<void> {
  await env.DB.batch([
    env.DB.prepare(`update cloud_verify_runs set status = 'failed', error = 'The computer stopped answering.', ${finalizeVerifyStepsSql("?1", "failed")}, ${CHARGE_ENDED_RUN_SQL.replace("?", "?1")}, ended_at = ?1, updated_at = ?1 where user_id = ?2 and status = 'running' and updated_at < ?3`).bind(now, userId, now - LOST_MS),
    env.DB.prepare(`update cloud_verify_runs set status = 'skipped', error = 'No computer picked it up within a day.', ${finalizeVerifyStepsSql("?1", "cancelled")}, ended_at = ?1, updated_at = ?1 where user_id = ?2 and status = 'queued' and created_at < ?3`).bind(now, userId, now - WAITING_MS),
    ...settleUserVerifyCreditsStatements(env, userId, now),
  ]);
}

/* ---- Routes ---- */

/** Every `/cloud/verify` route, or null for another path. */
export async function routeVerify(
  request: Request,
  path: string,
  env: VerifyEnv,
  userId: string,
  now: number,
  refreshSnapshot: VerifySnapshotRefresh,
  cloudDeps?: VerifyCloudRunnerDeps,
): Promise<Response | null> {
  if (!path.startsWith(`${CLOUD_PATHS.verify}/`)) return null;
  const parts = path.slice(CLOUD_PATHS.verify.length + 1).split("/");
  const { method } = request;
  if (!await takeRequest(env, userId, method === "GET" ? "verify_reads" : "verify_writes", now)) return tooManyRequests();
  if (method === "GET" && path === CLOUD_PATHS.verifyHome) return json(await verifyHome(env, userId, now, new URL(request.url).searchParams.get("available") !== "0"));
  if (method === "POST" && path === CLOUD_PATHS.verifyClaim) return claimRun(env, userId, await readJson(request), now, cloudDeps);
  if (parts[0] === "runs" && VERIFY_ID.test(parts[1] ?? "")) return routeRun(request, env, userId, parts[1]!, parts.slice(2), now, cloudDeps);
  if (parts[0] === "repos" && parts.length >= 3) {
    const ref = verifyRepoRefOf(`${parts[1]}/${parts[2]}`);
    if (!ref) return badRequest("Name a repository as owner/name.");
    const repo = `${ref.owner}/${ref.repo}`;
    const [what, ruleId, ...rest] = parts.slice(3);
    if (method === "PUT" && !what) return saveRepo(env, userId, repo, await readJson(request), now, cloudDeps);
    if (method === "POST" && what === "runs" && !ruleId) return startByHand(env, userId, repo, await readJson(request), now, cloudDeps);
    if (method === "POST" && what === "snapshot-health" && !ruleId) return reportSnapshot(env, userId, repo, await readJson(request), now, refreshSnapshot);
    if (method === "DELETE" && what === "memory" && ruleId && !rest.length) {
      const gone = await env.DB.prepare("delete from cloud_verify_memory_rules where user_id = ? and repo_key = ? and rule_id = ?").bind(userId, repo.toLowerCase(), ruleId).run();
      return gone.meta.changes ? json({ ok: true }) : fail("not_found", "That rule is already gone.", 404);
    }
  }
  return fail("not_found", "DAEX Cloud has no such route.", 404);
}

async function routeRun(
  request: Request,
  env: VerifyEnv,
  userId: string,
  runId: string,
  rest: string[],
  now: number,
  cloudDeps?: VerifyCloudRunnerDeps,
): Promise<Response> {
  const [what, findingId, feedback] = rest;
  if (request.method === "GET" && !what) {
    await closeLost(env, userId, now);
    const row = await runRow(env, userId, runId);
    if (!row) return noRun();
    const [findings, saved] = await Promise.all([findingsOf(env, userId, runId), savedRepo(env, userId, row.repo)]);
    return json({ run: runOf(row), findings, ...(saved ? { proofPolicy: saved.config.proofPolicy } : {}) } satisfies VerifyRunDetail);
  }
  if (request.method === "POST" && rest.length === 1) {
    if (what === "update") return updateRun(env, userId, runId, await readJson(request), now, cloudDeps);
    if (what === "publish") return publishRun(env, userId, runId, now, cloudDeps);
    if (what === "cancel") {
      // Verify caller owns the run BEFORE modifying or destroying any Cloud job/sandbox!
      const owned = await runRow(env, userId, runId);
      if (!owned) return noRun();
      await env.DB.batch([
        env.DB.prepare(`update cloud_verify_runs set status = 'cancelled', ${finalizeVerifyStepsSql("?1", "cancelled")}, ${CHARGE_ENDED_RUN_SQL.replace("?", "?1")}, ended_at = ?1, updated_at = ?1 where run_id = ?2 and user_id = ?3 and status in ('queued', 'running')`).bind(now, runId, userId),
        ...settleVerifyRunCreditsStatements(env, userId, runId, now),
      ]);
      await destroyVerifyRunnerForRun(env, cloudDeps?.provider ?? null, runId, now, "user_cancelled", { waitUntil: cloudDeps?.waitUntil, jobDeps: cloudDeps?.jobDeps });
      const row = await runRow(env, userId, runId);
      return row ? json({ run: runOf(row) }) : noRun();
    }
  }
  if (request.method === "POST" && what === "findings" && feedback === "feedback" && rest.length === 3 && VERIFY_ID.test(findingId ?? "")) {
    return saveFeedback(env, userId, runId, findingId!, await readJson(request), now);
  }
  return fail("not_found", "DAEX Cloud has no such route.", 404);
}

/** `available` false leaves out the repositories that could be added: only they are asked of GitHub, and a page that follows a review reads often. */
async function verifyHome(env: VerifyEnv, userId: string, now: number, listAvailable: boolean): Promise<VerifyHome> {
  await closeLost(env, userId, now);
  const month = monthStart(now);
  const [[repos, rules, recent, latest, credits, open, stats, found], available] = await Promise.all([
    env.DB.batch([
      env.DB.prepare("select * from cloud_verify_repos where user_id = ? order by enabled desc, updated_at desc limit ?").bind(userId, MAX_REPOS),
      env.DB.prepare("select * from cloud_verify_memory_rules where user_id = ? order by created_at, rule_id").bind(userId),
      env.DB.prepare("select * from cloud_verify_runs where user_id = ? order by created_at desc, run_id limit ?").bind(userId, RECENT_RUNS),
      env.DB.prepare("select * from (select r.*, row_number() over (partition by repo_key order by created_at desc, run_id) as place from cloud_verify_runs r where user_id = ?) where place = 1").bind(userId),
      env.DB.prepare("select repo_key, sum(credits_milli) as credits from cloud_verify_runs where user_id = ? and created_at >= ? group by repo_key").bind(userId, month),
      // The bugs of the last finished review of each open pull request.
      env.DB.prepare(`select f.repo_key, count(*) as open from cloud_verify_findings f join cloud_verify_runs r on r.run_id = f.run_id
        where f.user_id = ? and f.resolved_at is null and coalesce(f.feedback, '') <> 'intended_behavior' and r.status = 'completed' and r.pr_closed = 0
          and not exists (select 1 from cloud_verify_runs n where n.user_id = r.user_id and n.repo_key = r.repo_key and n.pr_number = r.pr_number and n.status = 'completed' and n.created_at > r.created_at)
        group by f.repo_key`).bind(userId),
      // A review that did not finish is none, and what the person called intended is no bug.
      env.DB.prepare(`select (select count(*) from cloud_verify_runs where user_id = ?1 and created_at >= ?2 and status = 'completed') as runs,
        count(distinct f.finding_id) as found, count(distinct case when f.tier = 'PROVEN' then f.finding_id end) as proven, count(distinct case when f.resolved_at is not null then f.finding_id end) as fixed
        from cloud_verify_findings f join cloud_verify_runs r on r.run_id = f.run_id
        where r.user_id = ?1 and r.created_at >= ?2 and r.status = 'completed' and f.created_at >= ?2 and coalesce(f.feedback, '') <> 'intended_behavior'`).bind(userId, month),
      env.DB.prepare(`select run_id, sum(tier = 'PROVEN') as proven, sum(tier <> 'PROVEN') as seen from cloud_verify_findings
        where user_id = ?1 and coalesce(feedback, '') <> 'intended_behavior' and (run_id in (select run_id from cloud_verify_runs where user_id = ?1 order by created_at desc, run_id limit ?2)
          or run_id in (select run_id from (select run_id, row_number() over (partition by repo_key order by created_at desc, run_id) as place from cloud_verify_runs where user_id = ?1) where place = 1)) group by run_id`).bind(userId, RECENT_RUNS),
    ]),
    listAvailable ? verifyAvailableRepos(env, userId) : null,
  ]) as [D1Result<never>[], Awaited<ReturnType<typeof verifyAvailableRepos>> | null];
  const rowsOf = <T>(result: D1Result<never> | undefined): T[] => (result?.results ?? []) as T[];
  const byRepo = <T extends { repo_key: string }>(rows: T[]) => new Map(rows.map((row) => [row.repo_key, row]));
  const lastRuns = byRepo(rowsOf<RunRow>(latest));
  const spent = byRepo(rowsOf<{ repo_key: string; credits: number }>(credits));
  const openBugs = byRepo(rowsOf<{ repo_key: string; open: number }>(open));
  const allRules = rowsOf<RuleRow>(rules);
  const bugsOf = new Map(rowsOf<{ run_id: string; proven: number; seen: number }>(found).map((row) => [row.run_id, { proven: row.proven, read: row.seen }]));
  const saved = rowsOf<RepoRow>(repos).map((row): VerifyRepoSummary => {
    const last = lastRuns.get(row.repo_key);
    return {
      repo: row.repo, config: configOf(row, allRules.filter((rule) => rule.repo_key === row.repo_key)), snapshot: snapshotOf(row),
      lastRun: last ? { ...runOf(last), bugs: bugsOf.get(last.run_id) ?? { proven: 0, read: 0 } } : null, openFindings: openBugs.get(row.repo_key)?.open ?? 0, creditsThisMonthMilli: spent.get(row.repo_key)?.credits ?? 0, updatedAt: row.updated_at,
    };
  });
  const counted = rowsOf<{ runs: number; found: number; proven: number; fixed: number }>(stats)[0];
  const known = new Set(saved.map((entry) => entry.repo.toLowerCase()));
  return {
    repos: saved,
    recentRuns: rowsOf<RunRow>(recent).map((row) => ({ ...runOf(row), bugs: bugsOf.get(row.run_id) ?? { proven: 0, read: 0 } })),
    stats: {
      runsThisMonth: counted?.runs ?? 0, bugsFound: counted?.found ?? 0, bugsProven: counted?.proven ?? 0, bugsFixed: counted?.fixed ?? 0,
      creditsThisMonthMilli: [...spent.values()].reduce((sum, row) => sum + row.credits, 0),
    } satisfies VerifyStats,
    availableRepos: available?.state === "ok" ? available.value.repos.filter((entry) => !known.has(entry.repo.toLowerCase())) : [],
    cloudRates: verifyCloudRates(),
    ...(available ? {} : { availableRead: false }),
    github: !available ? "ok" : available.state === "ok" ? (available.value.complete ? "ok" : "unavailable") : available.state === "not_connected" ? "not_connected" : "unavailable",
  };
}

const snapshotOf = (row: RepoRow): VerifyRepoSummary["snapshot"] => ({ health: row.snapshot_health, checkedAt: row.snapshot_checked_at, sha: row.snapshot_sha, detail: row.snapshot_detail });

/** Why the account may not use this computer as `own_machine`, or null. Persistent DAEX Cloud lanes hold personal vault & GitHub tokens, so only zero-token disposable Cloud Verify targets or the person's own computers are allowed. */
async function machineRefusal(env: Db, userId: string, machineKey: string): Promise<string | null> {
  const row = await env.DB.prepare(`select exists (select 1 from machines where user_id = ?1 and machine_key = ?2) as own,
      exists (select 1 from cloud_computers where user_id = ?1 and lower(machine_key) = lower(?2)) as cloud`).bind(userId, machineKey).first<{ own: number; cloud: number }>();
  return row?.cloud ? "Persistent DAEX Cloud computers hold your account vault and can't run Verify. Pick DAEX Cloud (zero-token disposable sandbox) or one of your own computers." : row?.own ? null : "That computer is not signed in to your account.";
}

function cloudShapesOf(config: VerifyRepoConfig): VerifyCloudShape[] {
  const targets = [config.computeConfig.target, ...config.computeConfig.pathBasedMachines.map((entry) => entry.target)];
  const shapes: VerifyCloudShape[] = [];
  for (const target of targets) {
    if (target.kind === "cloud") shapes.push(target.shape);
    else if (target.cloudFallback) shapes.push(target.cloudFallback);
  }
  return shapes;
}

async function cloudTargetRefusal(env: VerifyEnv, userId: string, shape: VerifyCloudShape): Promise<{ code: string; message: string; status: number } | null> {
  if (!verifyCloudSizeOf(shape)) return { code: "bad_request", message: "That DAEX Cloud size is not available for Verify.", status: 400 };
  if (await isCloudBlocked(env, userId)) return { code: "account_blocked", message: ACCOUNT_BLOCKED_MESSAGE, status: 403 };
  if (shape.kind === "mac" && !(await macReaches(env, userId))) {
    return { code: "mac_unavailable", message: "DAEX Cloud Mac is not enabled for this account.", status: 403 };
  }
  return null;
}

async function saveRepo(env: VerifyEnv, userId: string, asked: string, body: Record<string, unknown> | null, now: number, cloudDeps?: VerifyCloudRunnerDeps): Promise<Response> {
  if (!body) return badRequest(UNREADABLE_REQUEST_MESSAGE);
  const was = await savedRepo(env, userId, asked);
  const read = parseVerifyRepoConfig(body, was?.config);
  if (!read.ok) return badRequest(read.message);
  const config = read.value;
  let repo = was?.row.repo ?? asked;
  let defaultBranch = was?.row.default_branch ?? null;
  let accessAt = was?.row.access_checked_at ?? 0;
  const allTargets = [config.computeConfig.target, ...config.computeConfig.pathBasedMachines.map((entry) => entry.target)];
  const keys = new Set(allTargets.flatMap((target) => (target.kind === "own_machine" ? [target.machineKey] : [])));
  const fallbackKeys = new Set(allTargets.flatMap((target) => (target.kind === "own_machine" && target.cloudFallback ? [target.machineKey] : [])));
  const cloudShapes = cloudShapesOf(config);
  const hasCloud = cloudShapes.length > 0;
  if (config.enabled) {
    const refusal = verifyComputeRefusal(config);
    if (refusal) return fail("verify_cloud_unavailable", refusal, 409);
    for (const shape of cloudShapes) {
      const cloudWrong = await cloudTargetRefusal(env, userId, shape);
      if (cloudWrong) return fail(cloudWrong.code, cloudWrong.message, cloudWrong.status);
    }
    for (const key of keys) {
      const wrong = await machineRefusal(env, userId, key);
      if (wrong) return badRequest(wrong);
    }
    if (!was?.row.enabled || !defaultBranch || now - accessAt > ACCESS_MS) {
      const access = await verifyPushAccess(env, userId, asked);
      if (access.state === "not_connected") return fail("github_not_connected", "Connect GitHub to DAEX first.", 409);
      if (access.state === "unavailable") return fail("unavailable", "GitHub did not answer. Try again in a minute.", 503);
      if (access.state !== "ok" || !access.value.push) return fail("forbidden", "You need write access to that repository to turn Verify on.", 403);
      repo = access.value.repo;
      defaultBranch = access.value.defaultBranch ?? defaultBranch;
      accessAt = now;
    }
  }
  const key = asked.toLowerCase();
  const { memoryRules, ...kept } = config;
  try {
    await env.DB.batch([
      env.DB.prepare(`insert into cloud_verify_repos (user_id, repo_key, repo, enabled, config_json, default_branch, access_checked_at, created_at, updated_at) values (?, ?, ?, ?, ?, ?, ?, ?, ?)
        on conflict (user_id, repo_key) do update set repo = excluded.repo, enabled = excluded.enabled, config_json = excluded.config_json, default_branch = coalesce(excluded.default_branch, cloud_verify_repos.default_branch), access_checked_at = excluded.access_checked_at, updated_at = excluded.updated_at`)
        .bind(userId, key, repo, config.enabled ? 1 : 0, JSON.stringify(kept), defaultBranch, accessAt, now, now),
      // A rule left out is kept: only its own delete removes it, so a page that was open a while can't lose a new one.
      ...(body.memoryRules === undefined ? [] : memoryRules.map((rule) => saveRule(env, userId, key, rule, now))),
      // A review that waits for a computer Verify no longer uses would wait for nothing. One that runs goes on.
      // Separate own_machine vs cloud targets so NULL machineKey on Cloud runs is never falsely cancelled.
      ...(config.enabled
        ? [
          env.DB.prepare(`update cloud_verify_runs set status = 'cancelled', error = 'Verify now uses another computer. Start the review again.', ${finalizeVerifyStepsSql("?1", "cancelled")}, ended_at = ?1, updated_at = ?1
            where user_id = ?2 and repo_key = ?3 and status = 'queued'
              and ((json_extract(target_json, '$.kind') = 'own_machine' and json_extract(target_json, '$.machineKey') not in (select value from json_each(?4)))
                or (json_extract(target_json, '$.kind') = 'cloud' and ?5 = 0))`).bind(now, userId, key, JSON.stringify([...keys]), hasCloud ? 1 : 0),
          // Strip stale `cloudFallback` from queued own_machine runs whose machine no longer authorizes Cloud fallback.
          env.DB.prepare(`update cloud_verify_runs
            set target_json = json_remove(target_json, '$.cloudFallback'), updated_at = ?1
            where user_id = ?2 and repo_key = ?3 and status = 'queued'
              and json_extract(target_json, '$.kind') = 'own_machine'
              and json_extract(target_json, '$.cloudFallback') is not null
              and json_extract(target_json, '$.machineKey') not in (select value from json_each(?4))`)
            .bind(now, userId, key, JSON.stringify([...fallbackKeys])),
        ]
        : [endAll(env, userId, key, "Verify was turned off.", now), ...settleUserVerifyCreditsStatements(env, userId, now)]),
    ]);
  } catch (error) {
    if (!/UNIQUE constraint failed: cloud_verify_repos\.repo_key/i.test(String(error instanceof Error ? error.message : error))) throw error;
    return fail("verify_taken", "Someone else with access to this repository already has Verify on for it.", 409);
  }
  if (!config.enabled) {
    await destroyVerifyRunnersForRepo(env, cloudDeps?.provider ?? null, userId, key, now, "verify_disabled");
  }
  logCloud("cloud.verify_saved", { enabled: config.enabled });
  const saved = (await savedRepo(env, userId, asked))!;
  return json({ repo: saved.row.repo, config: saved.config });
}

/** SQL: the pull request was not opened (0) or closed (1) after the time bound here. Part of the write, so a newer event that comes between two reads still wins; 0 is an event with no time. */
const notSince = (closed: 0 | 1): string => `not exists (select 1 from cloud_verify_pulls p where p.user_id = cloud_verify_runs.user_id and p.repo_key = cloud_verify_runs.repo_key
        and p.pr_number = cloud_verify_runs.pr_number and p.closed = ${closed} and p.changed_at > nullif(?, 0))`;
const NOT_REOPENED = notSince(0);
/** Stops the live reviews of a repository, or those of the pull request a close event names. */
const endAll = (env: Db, userId: string, key: string, why: string, now: number, closed: PullPoint | null = null): D1PreparedStatement =>
  env.DB.prepare(`update cloud_verify_runs set status = 'cancelled', error = ?1, ${finalizeVerifyStepsSql("?2", "cancelled")}, ${CHARGE_ENDED_RUN_SQL.replace("?", "?2")}, ended_at = ?2, updated_at = ?2
      where user_id = ?3 and repo_key = ?4 and pr_number = coalesce(?5, pr_number) and status in ('queued', 'running') and ${NOT_REOPENED}`).bind(why, now, userId, key, closed?.prNumber ?? null, closed?.pullUpdatedAt ?? 0);

/**
 * Whether the account can still push to the repository, asked at GitHub again after a day. A review reads
 * private code and posts as the App, so each step that starts, hands out or posts one asks. Someone
 * who lost access has it turned off here.
 */
async function pushAccess(
  env: VerifyEnv,
  { user_id: userId, repo_key: key, repo, access_checked_at: checkedAt, default_branch: defaultBranch }: Pick<RepoRow, "user_id" | "repo_key" | "repo" | "access_checked_at" | "default_branch">,
  now: number,
  cloudDeps?: VerifyCloudRunnerDeps,
): Promise<"ok" | "lost" | "not_connected" | "unavailable"> {
  if (now - checkedAt <= ACCESS_MS && Boolean(defaultBranch?.trim())) return "ok";
  const access = await verifyPushAccess(env, userId, repo);
  if (access.state === "missing" || (access.state === "ok" && !access.value.push)) {
    await env.DB.batch([
      env.DB.prepare("update cloud_verify_repos set enabled = 0, updated_at = ? where user_id = ? and repo_key = ?").bind(now, userId, key),
      endAll(env, userId, key, "You can no longer push to this repository.", now),
      ...settleUserVerifyCreditsStatements(env, userId, now),
    ]);
    await destroyVerifyRunnersForRepo(env, cloudDeps?.provider ?? null, userId, key, now, "push_access_lost");
    logCloud("cloud.verify_access_lost");
    return "lost";
  }
  if (access.state !== "ok") return access.state === "not_connected" ? "not_connected" : "unavailable";
  await env.DB.prepare("update cloud_verify_repos set access_checked_at = ?, default_branch = coalesce(?, default_branch) where user_id = ? and repo_key = ?")
    .bind(now, access.value.defaultBranch, userId, key).run();
  return "ok";
}
const accessRefusal = (access: Exclude<Awaited<ReturnType<typeof pushAccess>>, "ok">): Response =>
  access === "lost" ? fail("forbidden", "You can no longer push to that repository, so Verify was turned off for it.", 403)
    : access === "not_connected" ? fail("github_not_connected", "Connect GitHub to DAEX first.", 409)
    : fail("unavailable", "GitHub did not answer. Try again in a minute.", 503);

/** Adds or changes a learned rule. Past the limit a new one is not added. */
const saveRule = (env: Db, userId: string, key: string, rule: VerifyMemoryRule, now: number): D1PreparedStatement =>
  env.DB.prepare(`insert into cloud_verify_memory_rules (user_id, repo_key, rule_id, text, source_run_id, source_finding_id, created_at)
      select ?1, ?2, ?3, ?4, ?5, ?6, ?7 where (select count(*) from cloud_verify_memory_rules where user_id = ?1 and repo_key = ?2 and rule_id <> ?3) < ?8
      on conflict (user_id, repo_key, rule_id) do update set text = excluded.text`)
    .bind(userId, key, rule.id, rule.text, rule.sourceRunId ?? null, rule.sourceFindingId ?? null, rule.createdAt || now, VERIFY_LIMITS.memoryRules);

/* ---- Runs ---- */

type StartFacts = Pick<VerifyIngressEvent, "prNumber" | "title" | "author" | "isFork" | "headSha" | "baseSha" | "headRef" | "baseRef" | "changedPaths" | "pullUpdatedAt">;
type Started = { run: VerifyRun } | { refused: { code: string; message: string; status: number } };
const refused = (code: string, message: string, status: number): Started => ({ refused: { code, message, status } });

/** Puts a review in line for the computer named for it (or zero-token DAEX Cloud), and ends the older ones of that pull request. */
async function startRun(
  env: VerifyEnv,
  { row: repo, config }: SavedRepo,
  facts: StartFacts,
  trigger: VerifyRunTrigger,
  now: number,
  cloudDeps?: VerifyCloudRunnerDeps,
): Promise<Started> {
  const { user_id: userId, repo_key: key } = repo;
  if (!VERIFY_SHA.test(facts.headSha) || !VERIFY_SHA.test(facts.baseSha) || !facts.headRef || !facts.baseRef) return refused("bad_request", "GitHub did not say which commits to review.", 400);
  await closeLost(env, userId, now);
  // A person who asks again gets a new review. An event for a commit that was reviewed does not.
  const again = trigger === "manual" || trigger === "comment";
  const same = () => env.DB.prepare(`select * from cloud_verify_runs where user_id = ? and repo_key = ? and pr_number = ? and head_sha = ? and status in ('queued', 'running'${again ? "" : ", 'completed'"}) order by created_at desc limit 1`)
    .bind(userId, key, facts.prNumber, facts.headSha).first<RunRow>();
  const existing = await same();
  if (existing) {
    // The pull request went back to a commit that was reviewed: the one in between is of no use.
    if (config.cancelStaleOnPush && facts.pullUpdatedAt) {
      await env.DB.batch([cancelOlder(env, userId, key, facts, now, existing.run_id), ...settleUserVerifyCreditsStatements(env, userId, now)]);
      await destroyVerifyRunnersForRepo(env, cloudDeps?.provider ?? null, userId, key, now, "superseded", { prNumber: facts.prNumber, exceptRunId: existing.run_id });
    }
    return { run: runOf(existing) };
  }
  const chosen = verifyTargetFor(config, facts.changedPaths);
  let target: VerifyMachineTarget = chosen;
  let fallbackToCloud = 0;
  // Personal machine with DAEX Cloud fallback: if the personal machine is currently offline, route directly to zero-token Cloud!
  if (chosen.kind === "own_machine" && chosen.cloudFallback) {
    const machine = await env.DB.prepare("select last_seen_at from machines where user_id = ? and machine_key = ?")
      .bind(userId, chosen.machineKey).first<{ last_seen_at: number | null }>();
    const onlineWindowMs = cloudDeps?.onlineWindowMs ?? DEFAULT_ONLINE_WINDOW_MS;
    const isOnline = machine?.last_seen_at != null && now - machine.last_seen_at <= onlineWindowMs;
    if (!isOnline) {
      target = { kind: "cloud", shape: chosen.cloudFallback };
      fallbackToCloud = 1;
    }
  }
  let { rateMilli, reservedMilli, capMilli } = verifyReservation(config.computeConfig, target);
  if (target.kind === "cloud") {
    let cloudRefusal: { code: string; message: string; status: number } | null = await cloudTargetRefusal(env, userId, target.shape);
    if (!cloudRefusal && env.CLOUD_CREATES_PAUSED?.trim() === "1") {
      cloudRefusal = { code: "creates_paused", message: "DAEX Cloud isn't making new computers right now. Try again later.", status: 503 };
    }
    if (!cloudRefusal) {
      const eligible = await checkVerifyCloudEligibility(env, userId, now, { waitUntil: cloudDeps?.waitUntil });
      if (!eligible.ok) cloudRefusal = { code: eligible.code, message: eligible.message, status: eligible.status };
    }
    if (!cloudRefusal) {
      const creditCheck = await checkVerifyAccountCredits(
        env,
        userId,
        reservedMilli,
        now,
        undefined,
        undefined,
        config.cancelStaleOnPush ? { repoKey: key, prNumber: facts.prNumber, headSha: facts.headSha } : undefined,
      );
      if (!creditCheck.ok) cloudRefusal = { code: "out_of_hours", message: creditCheck.message, status: 402 };
    }
    if (cloudRefusal) {
      if (fallbackToCloud === 1) {
        // Offline personal machine with unavailable Cloud fallback: keep queued for the personal computer instead of dropping the review!
        target = chosen;
        fallbackToCloud = 0;
        ({ rateMilli, reservedMilli, capMilli } = verifyReservation(config.computeConfig, target));
      } else {
        return refused(cloudRefusal.code, cloudRefusal.message, cloudRefusal.status);
      }
    }
  }
  const use = await env.DB.prepare("select count(*) as waiting from cloud_verify_runs where user_id = ? and status = 'queued'").bind(userId).first<{ waiting: number }>();
  if ((use?.waiting ?? 0) >= MAX_WAITING) return refused("verify_busy", "Too many reviews are waiting already.", 429);
  const runId = crypto.randomUUID();
  await env.DB.batch([
    // The cap is looked at as the row is written, so two starts at once can't both take what is left of it.
    // A live review counts with its whole time cap. One that this one is about to end counts with what it used.
    env.DB.prepare(`insert into cloud_verify_runs (run_id, user_id, repo_key, repo, pr_number, pr_title, author, is_fork, head_sha, base_sha, head_ref, base_ref, trigger_kind, status, target_json, steps_json, created_at, updated_at, rate_milli, reserved_milli, fallback_to_cloud)
      select ?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9, ?10, ?11, ?12, ?13, 'queued', ?14, ?15, ?17, ?17, ?18, ?19, ?23
      where ${notOutdated("?2", "?3", "?5", "?9", "?16")} and (?19 = 0 or ?20 is null or ?19 + (select coalesce(sum(max(credits_milli, case when status not in ('queued', 'running') then 0
          when not (?22 and pr_number = ?5 and head_sha <> ?9) then reserved_milli when status = 'running' then ${accruedCreditsSql("?17")} else 0 end)), 0)
        from cloud_verify_runs where user_id = ?2 and repo_key = ?3 and created_at >= ?21) <= ?20)
      on conflict do nothing`)
      .bind(runId, userId, key, repo.repo, facts.prNumber, facts.title.slice(0, 300), facts.author, facts.isFork ? 1 : 0, facts.headSha, facts.baseSha, facts.headRef.slice(0, 250), facts.baseRef.slice(0, 250),
        trigger, JSON.stringify(target), JSON.stringify(pendingVerifySteps()), facts.pullUpdatedAt, now, rateMilli, reservedMilli, capMilli, monthStart(now), config.cancelStaleOnPush ? 1 : 0, fallbackToCloud),
    ...(config.cancelStaleOnPush ? [cancelOlder(env, userId, key, facts, now, runId), ...settleUserVerifyCreditsStatements(env, userId, now)] : []),
    env.DB.prepare("delete from cloud_verify_findings where user_id = ? and created_at < ?").bind(userId, now - KEPT_MS),
    env.DB.prepare("delete from cloud_verify_runs where user_id = ? and created_at < ?").bind(userId, now - KEPT_MS),
    env.DB.prepare("delete from cloud_verify_pulls where user_id = ? and changed_at < ?").bind(userId, now - KEPT_MS),
  ]);
  let made = await runRow(env, userId, runId) ?? await same();
  if (!made && await isLate(env, userId, key, facts)) return refused("verify_superseded", NEWER_COMMIT, 409);
  if (!made) return reservedMilli && capMilli !== null ? refused("verify_credit_cap", "This repository used its Verify credits for this month.", 402) : refused("unavailable", "The review could not be started. Try again.", 503);
  if (config.cancelStaleOnPush) {
    await destroyVerifyRunnersForRepo(env, cloudDeps?.provider ?? null, userId, key, now, "superseded", { prNumber: facts.prNumber, exceptRunId: made.run_id });
  }
  if (target.kind === "cloud" && made.status === "queued" && cloudDeps?.provider) {
    await enqueueCloudVerifyRun(env, made.run_id, cloudDeps, now);
    made = (await runRow(env, userId, made.run_id)) ?? made;
  }
  logCloud("cloud.verify_run_queued", { trigger, fork: facts.isFork, cloud: target.kind === "cloud", fallbackToCloud: fallbackToCloud === 1 });
  return { run: runOf(made) };
}

const NEWER_COMMIT = "A newer commit was pushed.";
type PullPoint = Pick<VerifyIngressEvent, "prNumber" | "headSha" | "pullUpdatedAt">;
/** SQL: nothing newer is known of the pull request that names another commit. Part of each write, so an event that overtakes this one between two reads still wins. */
const notOutdated = (user: string, key: string, pr: string, head: string, at: string): string =>
  `not exists (select 1 from cloud_verify_pulls p where p.user_id = ${user} and p.repo_key = ${key} and p.pr_number = ${pr} and ${at} > 0 and p.changed_at > ${at} and (p.closed = 1 or p.head_sha <> ${head}))`;
const isLate = async (env: Db, userId: string, key: string, { prNumber, headSha, pullUpdatedAt }: PullPoint): Promise<boolean> =>
  !(await env.DB.prepare(`select 1 as current where ${notOutdated("?1", "?2", "?3", "?4", "?5")}`).bind(userId, key, prNumber, headSha, pullUpdatedAt).first());
/** Keeps what an event says about the pull request, unless something newer is known. GitHub does not send deliveries in order. */
const notePull = (env: Db, userId: string, key: string, { prNumber, headSha, pullUpdatedAt }: PullPoint, closed: boolean): D1PreparedStatement =>
  env.DB.prepare(`insert into cloud_verify_pulls (user_id, repo_key, pr_number, head_sha, closed, changed_at) values (?, ?, ?, ?, ?, ?)
      on conflict (user_id, repo_key, pr_number) do update set head_sha = excluded.head_sha, closed = excluded.closed, changed_at = excluded.changed_at where excluded.changed_at >= changed_at`)
    .bind(userId, key, prNumber, headSha, closed ? 1 : 0, pullUpdatedAt);

/** Ends the live reviews of a pull request that are of another commit than the event names, unless a newer event is known; with `by`, only when that newer review was made. */
const cancelOlder = (env: Db, userId: string, key: string, { prNumber, headSha, pullUpdatedAt }: PullPoint, now: number, by: string | null): D1PreparedStatement =>
  env.DB.prepare(`update cloud_verify_runs set status = 'cancelled', error = '${NEWER_COMMIT}', ${finalizeVerifyStepsSql("?1", "cancelled")}, ${CHARGE_ENDED_RUN_SQL.replace("?", "?1")}, superseded_by = (select run_id from cloud_verify_runs where run_id = ?2), ended_at = ?1, updated_at = ?1
      where user_id = ?3 and repo_key = ?4 and pr_number = ?5 and head_sha <> ?6 and status in ('queued', 'running')
        and (?2 is null or exists (select 1 from cloud_verify_runs where run_id = ?2)) and ${notOutdated("?3", "?4", "?5", "?6", "?7")}`).bind(now, by, userId, key, prNumber, headSha, pullUpdatedAt);

async function startByHand(env: VerifyEnv, userId: string, repo: string, body: Record<string, unknown> | null, now: number, cloudDeps?: VerifyCloudRunnerDeps): Promise<Response> {
  const prNumber = body?.prNumber;
  if (typeof prNumber !== "number" || !Number.isSafeInteger(prNumber) || prNumber < 1) return badRequest("Name a pull request by its number.");
  const saved = await savedRepo(env, userId, repo);
  if (!saved) return noRepo();
  const access = await pushAccess(env, saved.row, now, cloudDeps);
  if (access !== "ok") return accessRefusal(access);
  const read = await verifyPull(env, userId, saved.row.repo, prNumber, verifyNeedsPaths(saved.config));
  if (read.state === "not_connected") return fail("github_not_connected", "Connect GitHub to DAEX first.", 409);
  if (read.state === "missing") return fail("not_found", "That pull request was not found.", 404);
  if (read.state !== "ok") return fail("unavailable", "GitHub did not answer. Try again in a minute.", 503);
  const { pull, changedPaths } = read.value;
  if (!pull.open) return fail("verify_skipped", "That pull request is closed.", 409);
  const decision = verifyRunDecision(saved.config, { ...pull, changedPaths, kind: "manual" });
  if (!decision.run) return fail("verify_skipped", decision.reason, 409);
  await notePull(env, userId, saved.row.repo_key, pull, false).run();
  const started = await startRun(env, saved, { ...pull, changedPaths }, "manual", now, cloudDeps);
  return "run" in started ? json({ run: started.run }, 201) : fail(started.refused.code, started.refused.message, started.refused.status);
}

/**
 * The next waiting review for a computer. One statement takes it, so two asks never get the same
 * run, and never more at once than the repository allows.
 */
async function claimRun(env: VerifyEnv, userId: string, body: Record<string, unknown> | null, now: number, cloudDeps?: VerifyCloudRunnerDeps): Promise<Response> {
  const machineKey = shortString(body?.machineKey, 160);
  const ref = typeof body?.repo === "string" ? verifyRepoRefOf(body.repo) : null;
  const runId = body?.runId === undefined ? null : shortString(body.runId, 80);
  if (!machineKey || !ref || (body?.runId !== undefined && !runId)) return badRequest("Name a computer and a repository.");
  const saved = await savedRepo(env, userId, `${ref.owner}/${ref.repo}`);
  const targets = saved ? [saved.config.computeConfig.target, ...saved.config.computeConfig.pathBasedMachines.map((entry) => entry.target)] : [];
  if (!saved?.config.enabled || !targets.some((target) => target.kind === "own_machine" && target.machineKey === machineKey)) return json({ assignment: null, watch: false } satisfies VerifyClaim);
  const wrong = await machineRefusal(env, userId, machineKey);
  if (wrong) return fail("forbidden", wrong, 403);
  const access = await pushAccess(env, saved.row, now, cloudDeps);
  // GitHub not answering is no reason to stop asking for work.
  if (access !== "ok") return json({ assignment: null, watch: access === "unavailable" } satisfies VerifyClaim);
  await closeLost(env, userId, now);
  const { config, row: { repo_key: key } } = saved;
  const scope = JSON.stringify([config.filters.pathInclude, config.filters.pathExclude]);
  const row = await env.DB.prepare(`update cloud_verify_runs set status = 'running', machine_key = ?1, started_at = ?2, updated_at = ?2, scope_json = ?7
      where run_id = (select run_id from cloud_verify_runs where user_id = ?3 and repo_key = ?4 and status = 'queued' and (?5 is null or run_id = ?5)
          and json_extract(target_json, '$.machineKey') = ?1 order by created_at, rowid limit 1)
        and (select count(*) from cloud_verify_runs where user_id = ?3 and repo_key = ?4 and status = 'running') < ?6
      returning *`).bind(machineKey, now, userId, key, runId, config.computeConfig.maxConcurrentRuns, scope).first<RunRow>();
  if (!row) return json({ assignment: null, watch: true } satisfies VerifyClaim);
  const run = runOf(row);
  const last = await env.DB.prepare(`select * from cloud_verify_runs where user_id = ? and repo_key = ? and pr_number = ? and status = 'completed' order by created_at desc, run_id limit 1`)
    .bind(userId, key, run.prNumber).first<RunRow>();
  // A review that failed since may have posted some of its bugs already, so those keep their ids and threads too.
  const { results } = await env.DB.prepare(`select f.* from cloud_verify_findings f join cloud_verify_runs r on r.run_id = f.run_id
      where f.user_id = ?1 and f.repo_key = ?2 and f.pr_number = ?3 and (r.run_id = ?4 or (r.status = 'failed' and r.created_at > ?5)) order by r.created_at desc, f.place`)
    .bind(userId, key, run.prNumber, last?.run_id ?? "", last?.created_at ?? 0).all<FindingRow>();
  const prior = [...new Map((results ?? []).reverse().map((entry) => [entry.finding_id, findingOf(entry)])).values()].reverse().slice(0, VERIFY_LIMITS.findingsPerRun);
  return json({
    assignment: {
      run, config, sandbox: verifySandboxPolicy(config, run),
      priorFindings: prior.filter((finding) => !finding.resolvedAt && finding.feedback !== "intended_behavior"),
      lastReviewedBaseSha: last?.base_sha ?? null,
      // Only a push is reviewed in part. Someone who asks wants all of it read again, and so does a review that left
      // something unread, other path filters, or another target branch.
      lastReviewedSha: config.incrementalDeltaOnPush && run.trigger === "push" && last && last.head_sha !== run.headSha && last.scope_json === scope && last.base_ref === run.baseRef && !verifyIsIncomplete(runOf(last), config.proofPolicy) ? last.head_sha : null,
    },
    watch: true,
  } satisfies VerifyClaim);
}

const STATUS_BY_COMPUTER: readonly unknown[] = ["completed", "failed", "skipped"];
const chatsOf = (raw: unknown): VerifyRunChat[] | null => (!Array.isArray(raw) ? null : raw.slice(0, 40).flatMap((entry: Partial<VerifyRunChat> | null) =>
  (typeof entry?.sessionId === "string" && VERIFY_ID.test(entry.sessionId) && (entry.role === "detective" || entry.role === "scientist" || entry.role === "judge")
    ? [{ sessionId: entry.sessionId, role: entry.role, label: clippedText(entry.label, 120) ?? "" }] : [])));
const rechecksOf = (raw: unknown): VerifyRecheck[] | null => (!Array.isArray(raw) ? null : raw.slice(0, VERIFY_LIMITS.findingsPerRun).flatMap((entry: Partial<VerifyRecheck> | null) =>
  (typeof entry?.findingId === "string" && VERIFY_ID.test(entry.findingId) && (entry.status === "fixed" || entry.status === "still_failing" || entry.status === "unknown")
    ? [{ findingId: entry.findingId, status: entry.status }] : [])));

/** What a computer says about its run. Only a running one takes it: a run that was cancelled meanwhile stays cancelled. */
async function updateRun(env: VerifyEnv, userId: string, runId: string, body: Record<string, unknown> | null, now: number, cloudDeps?: VerifyCloudRunnerDeps): Promise<Response> {
  if (!body) return badRequest(UNREADABLE_REQUEST_MESSAGE);
  const row = await runRow(env, userId, runId);
  if (!row) return noRun();
  if (row.status !== "running") return json({ run: runOf(row) });
  const ends = STATUS_BY_COMPUTER.includes(body.status);
  const findings = Array.isArray(body.findings) ? body.findings.slice(0, VERIFY_LIMITS.findingsPerRun).map(parseVerifyFinding) : null;
  if (findings?.some((finding) => !finding) || new Set(findings?.map((finding) => finding!.id)).size !== (findings?.length ?? 0)) return badRequest("A finding could not be read.");
  const rechecks = rechecksOf(body.rechecks);
  const [steps, chats] = [parseVerifySteps(body.steps), chatsOf(body.chats)];
  const credits = verifyCreditsMilli(JSON.parse(row.target_json) as VerifyMachineTarget, now - (row.started_at ?? now));
  const live = "exists (select 1 from cloud_verify_runs where run_id = ? and status = 'running')";
  const statements: D1PreparedStatement[] = [];
  if (findings) {
    // The same bug in an earlier review keeps what the person said about it, and its thread.
    const { results } = await env.DB.prepare("select finding_id, thread_id, feedback from cloud_verify_findings where user_id = ? and repo_key = ? and pr_number = ? order by created_at")
      .bind(userId, row.repo_key, row.pr_number).all<Pick<FindingRow, "finding_id" | "thread_id" | "feedback">>();
    const known = new Map<string, { thread: string | null; feedback: VerifyFeedback }>();
    for (const old of results ?? []) known.set(old.finding_id, { thread: old.thread_id ?? known.get(old.finding_id)?.thread ?? null, feedback: old.feedback ?? known.get(old.finding_id)?.feedback ?? null });
    statements.push(
      env.DB.prepare(`delete from cloud_verify_findings where run_id = ? and ${live}`).bind(runId, runId),
      ...findings.map((finding, place) => env.DB.prepare(`insert into cloud_verify_findings (run_id, finding_id, user_id, repo_key, pr_number, place, tier, severity, finding_json, thread_id, feedback, created_at)
          select ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ? where ${live}`)
        .bind(runId, finding!.id, userId, row.repo_key, row.pr_number, place, finding!.tier, finding!.severity, JSON.stringify(finding), known.get(finding!.id)?.thread ?? null, known.get(finding!.id)?.feedback ?? null, now, runId)),
    );
  }
  // Only a review that is over closes an earlier bug. The next one would else miss it after this one fails or is replaced.
  for (const { findingId, status } of body.status === "completed" ? rechecks ?? JSON.parse(row.rechecks_json) as VerifyRecheck[] : []) {
    if (status === "fixed") {
      statements.push(env.DB.prepare(`update cloud_verify_findings set resolved_at = ? where user_id = ? and repo_key = ? and pr_number = ? and finding_id = ? and run_id <> ? and resolved_at is null and ${live}`)
        .bind(now, userId, row.repo_key, row.pr_number, findingId, runId, runId));
    }
  }
  const baseSteps = steps ?? (JSON.parse(row.steps_json) as VerifyRun["steps"]);
  // Only rewrite running/pending steps on failure/cancellation/skip — NEVER turn a completed run's
  // `pending` steps into `skipped` or `running` into `cancelled` (preserves `verifyIsIncomplete`).
  const shouldFinalizeStopped = body.status === "failed" || body.status === "cancelled" || body.status === "skipped";
  const nextStepsJson = shouldFinalizeStopped
    ? JSON.stringify(finalizeVerifySteps(baseSteps, now, body.status === "failed" ? "failed" : "cancelled"))
    : (steps ? JSON.stringify(steps) : row.steps_json);
  statements.push(
    env.DB.prepare(`update cloud_verify_runs set status = ?, steps_json = ?, chats_json = ?, rechecks_json = ?, lane_id = ?, model_id = ?, base_sha = ?, credits_milli = max(credits_milli, case when reserved_milli > 0 then min(reserved_milli, ?) else ? end), error = ?, ended_at = ?, updated_at = ?
        where run_id = ? and status = 'running'`)
      .bind(ends ? body.status as string : "running", nextStepsJson, chats ? JSON.stringify(chats) : row.chats_json, rechecks ? JSON.stringify(rechecks) : row.rechecks_json,
        body.laneId === undefined ? row.lane_id : shortString(body.laneId, 80), shortString(body.modelId, 200) ?? row.model_id ?? null, typeof body.baseSha === "string" && VERIFY_SHA.test(body.baseSha) ? body.baseSha : row.base_sha, credits, credits, body.error === undefined ? row.error : clippedText(body.error, 500), ends ? now : null, now, runId),
    ...settleVerifyRunCreditsStatements(env, userId, runId, now),
  );
  await env.DB.batch(statements);
  if (ends) {
    logCloud("cloud.verify_run_ended", { status: body.status, findings: findings?.length ?? null });
    await destroyVerifyRunnerForRun(env, cloudDeps?.provider ?? null, runId, now, `run_${String(body.status)}`, { waitUntil: cloudDeps?.waitUntil, jobDeps: cloudDeps?.jobDeps });
  }
  return json({ run: runOf((await runRow(env, userId, runId))!) });
}

/** Posts a review on the pull request, through the relay. Safe to ask again: the relay finds what it posted by its markers. */
async function publishRun(env: VerifyEnv, userId: string, runId: string, now: number, cloudDeps?: VerifyCloudRunnerDeps): Promise<Response> {
  const row = await runRow(env, userId, runId);
  if (!row) return noRun();
  const saved = await savedRepo(env, userId, row.repo_key);
  if (!saved?.config.enabled) return noRepo();
  const stopped = ({ status, superseded_by: by }: RunRow) => status === "queued" || status === "cancelled" || status === "skipped" || by !== null;
  const refusal = () => fail("verify_superseded", "That review was replaced or stopped, so it is not posted.", 409);
  if (stopped(row)) return refusal();
  const access = await pushAccess(env, saved.row, now, cloudDeps);
  if (access !== "ok") return accessRefusal(access);
  const secret = env.CLOUD_EVENT_WAKE_SECRET?.trim();
  if (!env.WEBHOOK_RELAY || !secret) return fail("unavailable", "Posting to GitHub is not set up on this server.", 503);
  // One at a time for the pull request: an older review that is still being posted must not write over this one's summary.
  // The relay looks at the pull request's newest commit only after this.
  const claimed = await env.DB.prepare(`update cloud_verify_runs set publishing_at = ?1 where run_id = ?2 and status in ('running', 'completed', 'failed') and superseded_by is null
      and not exists (select 1 from cloud_verify_runs other where other.user_id = ?3 and other.repo_key = ?4 and other.pr_number = ?5 and other.publishing_at >= ?6) returning *`)
    .bind(now, runId, userId, row.repo_key, row.pr_number, now - PUBLISH_CLAIM_MS).first<RunRow>();
  // It may have been stopped since it was read above.
  const current = claimed ?? await runRow(env, userId, runId);
  if (!current || stopped(current)) return refusal();
  if (!claimed) return fail("verify_publishing", "A review of that pull request is being posted already.", 429);
  try {
    return await postRun(env, saved.config, claimed, secret, now);
  } finally {
    await env.DB.prepare("update cloud_verify_runs set publishing_at = null where run_id = ? and publishing_at = ?").bind(runId, now).run()
      .catch((error: unknown) => reportCloudFailure("cloud.verify_publish_claim_kept", { error: error instanceof Error ? error.name : "unknown" }));
  }
}

async function postRun(env: VerifyEnv, config: VerifyRepoConfig, row: RunRow, secret: string, now: number): Promise<Response> {
  const { user_id: userId, run_id: runId } = row;
  const { proofPolicy, checkRunMode, commentOnCleanPr, singleUpdatingSummary, autoResolveFixedThreads } = config;
  // Bugs that earlier reviews saw fixed. One of those may not have been posted, and then its thread is still open.
  const { results: fixed } = await env.DB.prepare(`select distinct finding_id from cloud_verify_findings where user_id = ?1 and repo_key = ?2 and pr_number = ?3 and resolved_at is not null
      and finding_id not in (select finding_id from cloud_verify_findings where user_id = ?1 and repo_key = ?2 and pr_number = ?3 and resolved_at is null)`)
    .bind(userId, row.repo_key, row.pr_number).all<Pick<FindingRow, "finding_id">>();
  const run = runOf(row);
  // The settings hide what was only read, so the comment says that such a bug is fixed only while its thread, from before, is open on GitHub. That thread is closed.
  const { results: read } = proofPolicy === "proven_only" && run.rechecks.length
    ? await env.DB.prepare("select finding_id from cloud_verify_findings where user_id = ? and repo_key = ? and pr_number = ? group by finding_id having sum(tier = 'PROVEN') = 0").bind(userId, row.repo_key, row.pr_number).all<Pick<FindingRow, "finding_id">>()
    : { results: [] };
  const hidden = new Set((read ?? []).map((entry) => entry.finding_id));
  const hiddenFixed = run.rechecks.filter((entry) => entry.status === "fixed" && hidden.has(entry.findingId)).map((entry) => entry.findingId);
  const ask: VerifyPublishRequest = {
    run: { ...run, rechecks: run.rechecks.filter((entry) => !hidden.has(entry.findingId)) }, findings: await findingsOf(env, userId, runId), fixedEarlier: [...new Set([...(fixed ?? []).map((entry) => entry.finding_id), ...hiddenFixed])], runLink: buildDeeplink({ kind: "verify", verify: { kind: "run", runId } }),
    config: { proofPolicy, checkRunMode, commentOnCleanPr, singleUpdatingSummary, autoResolveFixedThreads },
  };
  let answer: VerifyPublishResult;
  try {
    const response = await env.WEBHOOK_RELAY!.fetch("https://webhook-relay.internal/github/verify/publish", {
      method: "POST", headers: { "content-type": "application/json", [CLOUD_EVENT_WAKE_HEADER]: secret }, body: JSON.stringify(ask), signal: AbortSignal.timeout(PUBLISH_TIMEOUT_MS),
    });
    const body = await response.json().catch(() => null) as (VerifyPublishResult & { error?: unknown }) | null;
    if (!response.ok || !body?.outcome) {
      logCloud("cloud.verify_publish_refused", { status: response.status });
      const why = clippedText(body?.error, 300);
      return fail("verify_publish_failed", why ?? "GitHub did not take the review. Try again.", 502);
    }
    answer = body;
  } catch (error) {
    reportCloudFailure("cloud.verify_publish_failed", { error: error instanceof Error ? error.name : "unknown" });
    return fail("verify_publish_failed", "GitHub did not take the review. Try again.", 502);
  }
  await env.DB.batch([
    env.DB.prepare("update cloud_verify_runs set publish_json = ?, updated_at = ? where run_id = ? and user_id = ?").bind(JSON.stringify(answer.outcome), now, runId, userId),
    ...answer.threads.map(({ findingId, threadId }) => env.DB.prepare("update cloud_verify_findings set thread_id = ? where run_id = ? and finding_id = ?").bind(threadId, runId, findingId)),
  ]);
  return json({ run: runOf((await runRow(env, userId, runId))!) });
}

/** One rule per bug, so saying it twice adds one. */
const intendedRuleId = (findingId: string): string => `intended-${findingId}`.slice(0, 80);

async function saveFeedback(env: VerifyEnv, userId: string, runId: string, findingId: string, body: Record<string, unknown> | null, now: number): Promise<Response> {
  const feedback = body?.feedback === null ? null : VERIFY_FEEDBACK.find((entry) => entry === body?.feedback);
  if (feedback === undefined) return badRequest("Say whether that is intended or helpful.");
  const row = await runRow(env, userId, runId);
  const finding = row && await env.DB.prepare("select * from cloud_verify_findings where run_id = ? and finding_id = ?").bind(runId, findingId).first<FindingRow>();
  if (!row || !finding) return noRun();
  const { title, file } = findingOf(finding);
  const ruleId = intendedRuleId(findingId);
  const note = clippedText(body?.note, VERIFY_LIMITS.feedbackNote);
  await env.DB.batch([
    env.DB.prepare("update cloud_verify_findings set feedback = ? where user_id = ? and repo_key = ? and pr_number = ? and finding_id = ?").bind(feedback, userId, row.repo_key, row.pr_number, findingId),
    feedback === "intended_behavior"
      ? saveRule(env, userId, row.repo_key, { id: ruleId, text: `Intended in ${file}: ${note ?? title}`.slice(0, VERIFY_LIMITS.memoryRuleText), createdAt: now, sourceRunId: runId, sourceFindingId: findingId }, now)
      : env.DB.prepare("delete from cloud_verify_memory_rules where user_id = ? and repo_key = ? and rule_id = ?").bind(userId, row.repo_key, ruleId),
  ]);
  return json({ finding: { ...findingOf(finding), feedback }, memoryRules: ((await rulesRead(env, userId, row.repo_key).all<RuleRow>()).results ?? []).map(ruleOf) });
}

/* ---- Snapshot health ---- */

function piggybackOf(raw: unknown): VerifySnapshotPiggyback | null {
  const at = raw && typeof raw === "object" ? raw as Partial<Record<keyof VerifySnapshotPiggyback, unknown>> : null;
  const [instanceId, branch, defaultBranch] = [shortString(at?.instanceId, 80), shortString(at?.branch, 250), shortString(at?.defaultBranch, 250)];
  if (!at || !instanceId || !branch || !defaultBranch) return null;
  return {
    instanceId, branch, defaultBranch, lockfileChanged: at.lockfileChanged === true, commitsBehind: typeof at.commitsBehind === "number" && Number.isFinite(at.commitsBehind) ? at.commitsBehind : 0,
    // Anything but a clear "clean" and "never" counts against it.
    clean: at.clean === true, untrustedCodeSeen: at.untrustedCodeSeen !== false, ...(shortString(at.setupKey, 120) ? { setupKey: shortString(at.setupKey, 120)! } : {}),
  };
}

async function reportSnapshot(env: VerifyEnv, userId: string, repo: string, body: Record<string, unknown> | null, now: number, refresh: VerifySnapshotRefresh): Promise<Response> {
  const health = VERIFY_SNAPSHOT_HEALTH.find((entry) => entry === body?.health);
  if (!body || !health) return badRequest("Say how the snapshot is.");
  const saved = await savedRepo(env, userId, repo);
  if (!saved) return noRepo();
  const sha = typeof body.sha === "string" && VERIFY_SHA.test(body.sha) ? body.sha : null;
  const rawAt = piggybackOf(body.piggyback);
  // Pin defaultBranch to GitHub's authoritative `default_branch` on the repo row (H2); refuse piggyback if unknown.
  const authoritativeDefault = saved.row.default_branch?.trim() || null;
  const at = rawAt && authoritativeDefault ? { ...rawAt, defaultBranch: authoritativeDefault } : null;
  const snapshot = at && health !== "boot_failed" ? await refresh(at, saved.row.repo, saved.config, saved.row.snapshot_refreshed_at) : null;
  await env.DB.prepare("update cloud_verify_repos set snapshot_health = ?, snapshot_sha = ?, snapshot_detail = ?, snapshot_checked_at = ?, snapshot_refreshed_at = ? where user_id = ? and repo_key = ?")
    .bind(health, sha, clippedText(body.detail, 500), now, snapshot?.queued ? now : saved.row.snapshot_refreshed_at, userId, saved.row.repo_key).run();
  return json({ snapshot: snapshotOf((await savedRepo(env, userId, repo))!.row), refresh: snapshot });
}

/* ---- From the webhook relay ---- */

const EVENT_KINDS = ["opened", "push", "ready_for_review", "comment", "closed"] as const;

function eventOf(body: Record<string, unknown> | null): VerifyIngressEvent | null {
  const kind = EVENT_KINDS.find((entry) => entry === body?.kind);
  const ref = typeof body?.repo === "string" ? verifyRepoRefOf(body.repo) : null;
  if (!body || !kind || !ref || typeof body.prNumber !== "number" || !Number.isSafeInteger(body.prNumber) || body.prNumber < 1) return null;
  const text = (key: keyof VerifyIngressEvent, max: number): string => (typeof body[key] === "string" ? (body[key] as string).slice(0, max) : "");
  const texts = (value: unknown, max: number): string[] => (Array.isArray(value) ? value.filter((entry): entry is string => typeof entry === "string").slice(0, max) : []);
  return {
    kind, deliveryId: text("deliveryId", 100), repo: `${ref.owner}/${ref.repo}`, prNumber: body.prNumber, title: text("title", 300), author: text("author", 100) || null,
    // What is not said clearly counts as the careful answer.
    authorIsBot: body.authorIsBot === true, draft: body.draft === true, isFork: body.isFork !== false,
    headSha: text("headSha", 40), baseSha: text("baseSha", 40), headRef: text("headRef", 250), baseRef: text("baseRef", 250), labels: texts(body.labels, 100),
    pullUpdatedAt: typeof body.pullUpdatedAt === "number" && Number.isSafeInteger(body.pullUpdatedAt) && body.pullUpdatedAt > 0 ? body.pullUpdatedAt : 0,
    ...(Array.isArray(body.changedPaths) ? { changedPaths: texts(body.changedPaths, 3_000) } : {}),
  };
}

export const isVerifyEventRequest = (path: string): boolean => path === INTERNAL_VERIFY_EVENT_PATH;

/** Scoped callbacks invoked by `handleVerifyRunnerRequest` after authenticating a single-run runner token. */
export const updateVerifyRunForCaller = (
  env: VerifyEnv,
  userId: string,
  runId: string,
  body: Record<string, unknown> | null,
  now: number,
  cloudDeps?: VerifyCloudRunnerDeps,
): Promise<Response> => updateRun(env, userId, runId, body, now, cloudDeps);

export const publishVerifyRunForCaller = (
  env: VerifyEnv,
  userId: string,
  runId: string,
  now: number,
  cloudDeps?: VerifyCloudRunnerDeps,
): Promise<Response> => publishRun(env, userId, runId, now, cloudDeps);

export const reportVerifySnapshotForCaller = (
  env: VerifyEnv,
  userId: string,
  repo: string,
  body: Record<string, unknown> | null,
  now: number,
  refresh: VerifySnapshotRefresh,
): Promise<Response> => reportSnapshot(env, userId, repo, body, now, refresh);

/** `POST /cloud/internal/verify-event`: the shared secret is the proof. Says `enabled: false` for a repository nobody reviews, so the relay stops asking for a while. */
export async function handleVerifyEvent(request: Request, env: VerifyEnv, now: number, cloudDeps?: VerifyCloudRunnerDeps): Promise<Response> {
  const proven = presentsEventWakeSecret(request, env);
  if (proven === null) return fail("unavailable", "Verify events are not set up on this server.", 503);
  if (request.method !== "POST" || !proven) return fail("not_found", "DAEX Cloud has no such route.", 404);
  const event = eventOf(await readJson(request));
  return event ? json(await takeEvent(env, event, now, cloudDeps)) : badRequest(UNREADABLE_REQUEST_MESSAGE);
}

async function takeEvent(env: VerifyEnv, event: VerifyIngressEvent, now: number, cloudDeps?: VerifyCloudRunnerDeps): Promise<VerifyIngressResult> {
  const key = event.repo.toLowerCase();
  const owner = await env.DB.prepare("select user_id, repo_key, repo, access_checked_at from cloud_verify_repos where repo_key = ? and enabled = 1").bind(key).first<Pick<RepoRow, "user_id" | "repo_key" | "repo" | "access_checked_at">>();
  if (!owner) return { enabled: false };
  const userId = owner.user_id;
  if (event.kind === "closed") {
    await env.DB.batch([
      notePull(env, userId, key, event, true),
      endAll(env, userId, key, "The pull request was closed.", now, event),
      env.DB.prepare(`update cloud_verify_runs set pr_closed = 1 where user_id = ? and repo_key = ? and pr_number = ? and ${NOT_REOPENED}`).bind(userId, key, event.prNumber, event.pullUpdatedAt),
      ...settleUserVerifyCreditsStatements(env, userId, now),
    ]);
    await destroyVerifyRunnersForRepo(env, cloudDeps?.provider ?? null, userId, key, now, "pr_closed", { prNumber: event.prNumber });
    return { enabled: true };
  }
  if (!event.headSha) return { enabled: true, needsPull: true };
  // Kept for an event that starts no review too, so an older one that comes after it is known to be late.
  await notePull(env, userId, key, event, false).run();
  const access = await pushAccess(env, owner, now, cloudDeps);
  if (access === "lost") return { enabled: false };
  // With no answer from GitHub the review waits in line: it is asked again before a computer gets it.
  if (access === "not_connected") return { enabled: true, runId: null, reason: "GitHub is not connected to DAEX any more." };
  // A late one of an older commit must not end the review of the newer.
  if (await isLate(env, userId, key, event)) return { enabled: true, runId: null, reason: NEWER_COMMIT };
  const saved = await savedRepo(env, userId, event.repo);
  if (!saved?.config.enabled) return { enabled: false };
  const early = verifyRunDecision(saved.config, { ...event, changedPaths: undefined });
  if (early.run && !event.changedPaths && verifyNeedsPaths(saved.config)) return { enabled: true, needsPaths: true };
  const decision = early.run ? verifyRunDecision(saved.config, event) : early;
  const writes = [
    ...(event.kind === "opened" ? [env.DB.prepare(`update cloud_verify_runs set pr_closed = 0 where user_id = ? and repo_key = ? and pr_number = ? and ${notSince(1)}`).bind(userId, key, event.prNumber, event.pullUpdatedAt)] : []),
    // A push that starts no review of its own still ends the one of the older commit.
    ...(event.kind === "push" && !decision.run && saved.config.cancelStaleOnPush ? [cancelOlder(env, userId, key, event, now, null), ...settleUserVerifyCreditsStatements(env, userId, now)] : []),
  ];
  if (writes.length) await env.DB.batch(writes);
  if (event.kind === "push" && !decision.run && saved.config.cancelStaleOnPush) {
    await destroyVerifyRunnersForRepo(env, cloudDeps?.provider ?? null, userId, key, now, "superseded_no_run", { prNumber: event.prNumber });
  }
  if (!decision.run) return { enabled: true, runId: null, reason: decision.reason };
  const started = await startRun(env, saved, event, event.kind, now, cloudDeps);
  if ("run" in started) return { enabled: true, runId: started.run.id };
  // No credits or no room for a new review: the one of the older commit is of no use any more either.
  if (event.kind === "push" && saved.config.cancelStaleOnPush) {
    await env.DB.batch([cancelOlder(env, userId, key, event, now, null), ...settleUserVerifyCreditsStatements(env, userId, now)]);
    await destroyVerifyRunnersForRepo(env, cloudDeps?.provider ?? null, userId, key, now, "superseded_refused", { prNumber: event.prNumber });
  }
  return { enabled: true, runId: null, reason: started.refused.message };
}

/** The account is gone: its settings, reviews, disposable runners and learned rules. What was posted on GitHub is the repository's. */
export const deleteVerifyStatements = (env: Db, userId: string, options?: { keepRunners?: boolean }): D1PreparedStatement[] =>
  [...(options?.keepRunners ? [] : ["cloud_verify_runners"]), "cloud_verify_repos", "cloud_verify_runs", "cloud_verify_pulls", "cloud_verify_findings", "cloud_verify_memory_rules"]
    .map((table) => env.DB.prepare(`delete from ${table} where user_id = ?`).bind(userId));
