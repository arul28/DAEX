export { ProjectChanges } from "./accountProjects/changes";
import { waitUntil as runtimeWaitUntil } from "cloudflare:workers";
import { gitProxy, isGitProxyRequest } from "./artifacts/gitProxy";
import { runHostedRepoCleanupCron } from "./artifacts/cleanup";
import { pruneUnverifiedSpend } from "./cloud/unverifiedBackstop";
import { handleSurveyRequest } from "./surveys/routes";
import { runCloudWakes } from "./cloudWake";
import { createComputerSettled, forkComputerSettled, handleCloudRequest, isCloudRequest, laneShareGuestWake, linuxTimedWakeCheck, macTimedWake, prWakeComputer } from "./cloud/routes";
import { runCloudPrWakes } from "./cloud/prWakes";
import { BlockLookupUnavailable } from "./cloud/blocks";
import { noteAutomationLaunchProgress, runCloudAutomations } from "./cloud/automations";
import { handleInviteLookup, isInviteLookupRequest } from "./cloud/referrals";
import { runWithConcurrency } from "./cloud/concurrency";
import { runCloudMinuteCron } from "./cloud/cron";
import { holdAnalyticsWith } from "./cloud/analytics";
import { sweepRepoSnapshots } from "./cloud/repoSnapshots";
import { handlePublicPricing, isPublicPricingRequest } from "./cloud/adPrice";
import { lookForRules } from "./cloud/upstream";
import { handlePublicUpstream, isPublicUpstreamRequest, tellOwnerAboutJoins } from "./cloud/upstreamPublic";
import { handlePublicPrProofRequest, isPublicPrProofRequest } from "./cloud/prProof";
import { runAccountErasureRepeats } from "./accountErasure";
import { settleStoppedCalls } from "./cloud/freeModelsFallback";
import { pruneSponsored } from "./cloud/sponsoredReport";
import { syncAllSmallRates } from "./cloud/sponsoredSmall";
import { expireAccountComps, expireAccountTests } from "./cloud/ownerAccounts";
import { expireCloudLaunches, failUnjoinedLaunches } from "./cloud/launches";
import { runProjectComputerDeletes } from "./cloud/projectComputers";
import { runCloudMoves } from "./cloud/moves";
import { sweepStaleBackupUploads } from "./cloud/laneBackups";
import { pruneDeletedLanes } from "./cloud/deletedLanes";
import { runDeleteAsks } from "./cloud/deleteAsks";
import { runLaneArchives } from "./cloud/laneArchive";
import { runPlanCleanupPicks } from "./cloud/planCleanup";
import { runIdleCleanup, scrubIgnoredNames } from "./cloud/idleCleanup";
import { runScoutTextsCron } from "./cloud/scoutTexts";
import { runBotComputerReleases } from "./cloud/botComputerRelease";
import { createComputerProvider } from "./cloud/computerProvider";
import { handleCloudBillingPublicRequest, isCloudBillingPublicRequest, reportExtraHours } from "./cloud/billing";
import { reportOutage, type CloudEnv } from "./cloud/store";
import * as Sentry from "@sentry/cloudflare";
import { handleRequest } from "./directory";
import { scheduledTaskFailed } from "./operationalFailures";
import { logScheduledCleanupFailure } from "./logging";
import { cloudflareTransientKind, logCloudflareTransient, retryD1Reads, transientUnavailableResponse } from "../../worker-common/src/cloudflareTransient";
import { reportJobFailure, reportRequest, type PostHogLogsEnv } from "../../worker-common/src/posthogLogs";
import { sentryOptions } from "./sentry";
import type { SentryEnv } from "../../worker-common/src/sentry";
import { scrubString } from "../../worker-common/src/sentryScrub";
import { cleanupExpiredPairingGrants } from "./pairingGrants";
import { signOutRelayMachine } from "./activityRelay";
import { checkGrantSessions, runMachineGrantRevokes, type MachineGrantEnv, type PendingRelaySignOut } from "./machineGrants";
import { cleanupExpiredDeviceAuthorizations } from "./deviceAuthorization";
import {
  cleanupDiagnosticsUploadDays,
  handleDiagnosticsRequest,
  isDiagnosticsRequest,
  type DiagnosticsEnv,
} from "./diagnostics";
import {
  handleModelRegistryRequest,
  isModelRegistryRequest,
  runModelRegistryCron,
  type ModelRegistryEnv,
} from "./modelRegistry";
import {
  handleMusicDeveloperTokenRequest,
  isMusicDeveloperTokenRequest,
  type MusicDeveloperTokenEnv,
} from "./musicDeveloperToken";
import { cleanupJevBonusDays, handleJevBonusRequest, isJevBonusRequest, type JevBonusEnv } from "./jevBonus";
import { cleanupVoiceUsageDays, handleDaexVoiceRequest, isDaexVoiceRequest, voiceResponse, type DaexVoiceEnv } from "./daexVoice";
import { handleSignupAnalyticsRequest, isSignupAnalyticsRequest, type SignupAnalyticsEnv } from "./signupAnalytics";
import { cleanupLaneShares, handleLaneShareRequest, isLaneShareRequest, type LaneShareEnv } from "./laneShares/routes";
import { handleAccountProjectRequest, isAccountProjectRequest, type AccountProjectEnv } from "./accountProjects/routes";
import { handleAccountLanesRequest, isAccountLanesRequest } from "./accountLanes/routes";
import { handleAccountModelFavoritesRequest, isAccountModelFavoritesRequest } from "./accountModelFavorites/routes";
import { cleanupAccountSpend, handleAccountSpendRequest, isAccountSpendRequest } from "./spendCap/routes";
import { cleanupAgentLedger, handleAccountLedgerRequest, isAccountLedgerRequest } from "./agentLedger/routes";
import { handleGithubAppRequest, isGithubAppRequest, type GithubAppEnv } from "./githubApp/routes";
import { handleCopilotGithubRequest, isCopilotGithubRequest, type CopilotGithubEnv } from "./copilotGithub/routes";
import { runCopilotGithubCron } from "./copilotGithub/grants";
import { runCodexPlanCron } from "./codexPlan/plan";
import { matchTrustedWebClientOrigin } from "./trustedOrigin";
import { handleComposioRequest, isComposioRequest, type ComposioEnv } from "./composio/routes";
import { runComposioCronCleanup } from "./composio/store";
import { handleLatestReleasesRequest, isLatestReleasesRequest, type LatestReleasesEnv } from "./latestReleases";
import { daexUpdatesOptions } from "./daexUpdatesHost";
import { handleUpdatesRequest, isUpdatesRequest, type UpdatesEnv } from "./updates/manifestEndpoint";
import { runUpdateRolloutCron } from "./updates/rolloutGuard";
import { handleClientMinimumRequest, isClientMinimumRequest } from "./clientMinimum";
import { handleAccountSelfDeleteRequest, isAccountSelfDeleteRequest } from "./accountSelfDelete";
import { runGithubAppCron } from "./githubApp/grants";
import { retryGithubChecks } from "./cloud/freePlanGithub";
import { runStripeBackstopCron } from "./cloud/stripeBackstop";
import { handleUnsubscribeRequest, isUnsubscribeRequest, runWelcomeEmails, type WelcomeEmailEnv } from "./welcomeEmail";
import { handleResendWebhookRequest, isResendWebhookRequest, type ResendWebhookEnv } from "./resendWebhook";
import { runGravityAdvertiserCron } from "./cloud/gravityAdvertiser";
import { handleOwnerLifecycleRequest, isOwnerLifecycleRequest, runLifecycleEmails, type LifecycleEmailEnv } from "./lifecycleEmail/engine";
import {
  cleanupUsageResearch,
  handleUsageResearchRequest,
  isUsageResearchRequest,
  type UsageResearchEnv,
} from "./usageResearch";

type WorkerEnv = DiagnosticsEnv & UsageResearchEnv & ModelRegistryEnv & MusicDeveloperTokenEnv & JevBonusEnv & DaexVoiceEnv
  & SignupAnalyticsEnv & SentryEnv & PostHogLogsEnv & CloudEnv & LaneShareEnv & AccountProjectEnv & GithubAppEnv & CopilotGithubEnv
  & ComposioEnv & LatestReleasesEnv & UpdatesEnv & WelcomeEmailEnv & MachineGrantEnv & LifecycleEmailEnv & ResendWebhookEnv;

const WORKER_NAME = "ade-account-directory";

holdAnalyticsWith(runtimeWaitUntil);

const CLEANUP_MONITOR_SLUG = "account-directory-cleanup";
const CLEANUP_MONITOR_CONFIG = {
  // Keep in step with `triggers.crons` in wrangler.jsonc.
  schedule: { type: "crontab", value: "* * * * *" },
  checkinMargin: 5,
  maxRuntime: 10,
  timezone: "UTC",
  // A minute cron misses the odd tick on a Cloudflare hiccup: open an issue
  // only after five missed or failed ticks in a row.
  failureIssueThreshold: 5,
  recoveryThreshold: 1,
} satisfies Parameters<typeof Sentry.captureCheckIn>[1];

function route(request: Request, env: WorkerEnv, ctx?: ExecutionContext): Promise<Response> {
  // Diagnostics and usage research are matched before the directory because
  // they are the routes here that are not account-scoped: `handleRequest`
  // answers an unknown OPTIONS with 404 and applies the directory's
  // exact-origin CORS rule, neither of which fits a write-only sink that an
  // unauthenticated client has to be able to reach.
  const url = new URL(request.url);
  if (isGitProxyRequest(url, env)) return gitProxy(request, env, ctx);
  const held = ctx ? { waitUntil: (promise: Promise<unknown>) => ctx.waitUntil(promise) } : {};
  if (isDiagnosticsRequest(url)) return handleDiagnosticsRequest(request, env, held);
  if (isUsageResearchRequest(url)) return handleUsageResearchRequest(request, env, held);
  // The model registry takes an account bearer but is not a directory route:
  // it answers GET and HEAD only, has no CORS (the ADE brain is the only
  // caller), and caches with an ETag.
  if (isModelRegistryRequest(url)) return handleModelRegistryRequest(request, env);
  // Apple Music developer tokens: same shape as the registry (account bearer,
  // GET only, no CORS — the desktop main process is the only caller).
  if (isMusicDeveloperTokenRequest(url)) return handleMusicDeveloperTokenRequest(request, env);
  // The Jev bonus: account bearer, POST only, no CORS — the ADE brain is the
  // only caller. It forwards to TypeSafe with ADE's key under a daily cap.
  if (isJevBonusRequest(url)) return handleJevBonusRequest(request, env, Date.now(), held.waitUntil);
  // DAEX Voice (`gemini-live-1`): account bearer, no CORS — desktop main & iOS
  // mint ephemeral Live Interactions tokens and settle call usage here.
  if (isDaexVoiceRequest(url)) return handleDaexVoiceRequest(request, env, Date.now, held.waitUntil);
  // The newest ADE build on each track, for the phone's and the web's
  // "Update & restart" on other machines: account bearer, GET only, the
  // directory's exact-origin CORS for the web client.
  if (isLatestReleasesRequest(url)) return handleLatestReleasesRequest(request, env);
  // App-agnostic Traffic Cop update manifests, rollout rings, account-wide
  // track switch, instant kill switch, and owner admin routes (src/updates/).
  if (isUpdatesRequest(url)) return handleUpdatesRequest(request, env, daexUpdatesOptions(env, { waitUntil: held.waitUntil }));
  // DAEX Cloud's prices for the website (Pricing v3): public, no auth, CORS `*`.
  if (isPublicPricingRequest(url)) return handlePublicPricing(request, env);
  // DAEX Upstream on the website: the open issues, and a project's wish to join. Public, no auth, CORS `*`.
  if (isPublicUpstreamRequest(url)) return handlePublicUpstream(request, env, held.waitUntil);
  // Hosted PR proof media (`prProof.ts`): public unguessable read for GitHub camo and browsers.
  if (isPublicPrProofRequest(url)) return handlePublicPrProofRequest(request, url, env);
  // The oldest build each kind of install may run (the update gate). Public
  // and read-only: a signed-out app must still learn it has to update.
  if (isClientMinimumRequest(url)) return handleClientMinimumRequest(request, env);
  // The person deletes their own account from the app: once Clerk confirms, the
  // deletion is recorded for the minute cron (Clerk's webhook runs it too).
  if (isAccountSelfDeleteRequest(url)) return handleAccountSelfDeleteRequest(request, env);
  // ADE Cloud (src/cloud): account bearer, the directory's exact-origin CORS for
  // the web client (routes.ts). Timed wakes ride the same gate. Everything
  // under /cloud refuses an account the owner blocked (403), except a launch's
  // join, which a new computer makes with its one-time code, and the owner's
  // block routes, which take CLOUD_OWNER_TOKEN instead (safety.ts).
  // The owner's lifecycle emails (`lifecycleEmail/engine.ts`): CLOUD_OWNER_TOKEN
  // only, no CORS. Matched before the rest of /cloud, which it sits beside.
  if (isOwnerLifecycleRequest(url)) return handleOwnerLifecycleRequest(request, env);
  if (isCloudRequest(url)) return handleCloudRequest(request, env, held.waitUntil);
  // Stripe's webhook (signed, so no bearer) and the page
  // Stripe sends a person back to after Checkout or the billing portal.
  if (isCloudBillingPublicRequest(url)) return handleCloudBillingPublicRequest(request, env, held.waitUntil);
  // Clerk's sign-up webhook: Svix-signed, POST only, no CORS (Clerk is the
  // only caller). It records one `ade_signed_up` per account.
  if (isSignupAnalyticsRequest(url)) return handleSignupAnalyticsRequest(request, env, held.waitUntil);
  // Resend's delivery webhook: Svix-signed, POST only, no CORS. Records
  // permanent bounces/complaints in `email_suppressions` and reports async
  // delivery failures to Sentry.
  if (isResendWebhookRequest(url)) return handleResendWebhookRequest(request, env);
  // The getting-started email's unsubscribe link (`welcomeEmail.ts`): signed,
  // no bearer, no CORS. GET shows a button; only POST records the opt-out.
  if (isUnsubscribeRequest(url)) return handleUnsubscribeRequest(request, env);
  // The website's invite page: public and rate-limited, it answers only the
  // inviter's first name, and never for an inviter the owner blocked.
  if (isInviteLookupRequest(url)) return handleInviteLookup(request, env);
  // Lane sharing (src/laneShares): account bearer, the directory's exact-origin
  // CORS for the web client, none for the host read (machines only).
  if (isLaneShareRequest(url)) return handleLaneShareRequest(request, env, { wakeComputer: laneShareGuestWake(env), waitUntil: held.waitUntil });
  // The account's project list (src/accountProjects): account bearer, the
  // directory's exact-origin CORS for the web client, none for the copies
  // route (machines only). Matched before the directory, which owns only
  // `/account/machines`.
  if (url.pathname.startsWith("/account/surveys/")) return handleSurveyRequest(request, env);
  if (isAccountProjectRequest(url)) return handleAccountProjectRequest(request, env, ctx);
  // The account lane index (src/accountLanes): account bearer, exact-origin
  // CORS for the read only; brains publish. Matched before the directory.
  if (isAccountLanesRequest(url)) return handleAccountLanesRequest(request, env);
  // The model picker's favorites (src/accountModelFavorites): account bearer,
  // exact-origin CORS for the read and the change. Matched before the directory.
  if (isAccountModelFavoritesRequest(url)) return handleAccountModelFavoritesRequest(request, env);
  // The spend cap's counted dollars (src/spendCap): account bearer; machines
  // report turns, the web client's exact origin may read the totals.
  if (isAccountSpendRequest(url)) return handleAccountSpendRequest(request, env);
  // Opt-in Agent Friction & Feedback Ledger (src/agentLedger): account bearer,
  // machines only (no CORS).
  if (isAccountLedgerRequest(url)) return handleAccountLedgerRequest(request, env);
  // Multi-account GitHub Copilot OAuth (src/copilotGithub): dedicated zero-permission
  // app + automatic reuse of DAEX for GitHub with per-account WhereScope.
  if (isCopilotGithubRequest(url)) return handleCopilotGithubRequest(request, env, held.waitUntil);
  // The account's GitHub App sign-in (src/githubApp): account bearer and the
  // same exact-origin CORS, except the callback and Setup URL pages that a
  // browser opens. 503 for every bearer route until its two secrets are set.
  if (isGithubAppRequest(url)) return handleGithubAppRequest(request, env, held.waitUntil);
  // Composio Platform app connections, 3-tier approvals, and MCP gateway (src/composio).
  if (isComposioRequest(url)) return handleComposioRequest(request, env);
  return handleRequest(request, env, held);
}

export default Sentry.withSentry(sentryOptions, {
  async fetch(request: Request, workerEnv: WorkerEnv, ctx?: ExecutionContext): Promise<Response> {
    // Reads ride through D1's short Cloudflare-side outages.
    const env = { ...workerEnv, DB: retryD1Reads(workerEnv.DB) };
    const startedAt = Date.now();
    try {
      const response = await route(request, env, ctx);
      reportRequest(workerEnv, ctx, WORKER_NAME, request, response.status, startedAt);
      return response;
    } catch (error) {
      if (error instanceof BlockLookupUnavailable) {
        const outage = reportOutage(env, "cloud.clerk_identity_lookup_unavailable", { path: scrubString(new URL(request.url).pathname) }, Date.now(), { key: "clerk_identity_lookup", windowMs: 15 * 60_000 });
        if (ctx) ctx.waitUntil(outage);
        else await outage;
        reportRequest(workerEnv, ctx, WORKER_NAME, request, 503, startedAt);
        return Response.json({ error: { code: "identity_unavailable", message: error.message } }, {
          status: 503, headers: { "retry-after": "5", "cache-control": "no-store" },
        });
      }
      // A route outside the directory hit D1 restarting under Cloudflare: the
      // caller retries a 503, so answer that and keep it out of Sentry.
      const transient = cloudflareTransientKind(error);
      const voice = isDaexVoiceRequest(new URL(request.url));
      if (!transient && voice) {
        // Answered here, not rethrown: the web client needs the CORS headers.
        Sentry.captureException(error, { tags: { "voice.route": new URL(request.url).pathname.split("/")[2] } });
        reportRequest(workerEnv, ctx, WORKER_NAME, request, 500, startedAt, error);
        return voiceResponse(request, env, Response.json({ error: "voice_unavailable" }, { status: 500 }));
      }
      if (!transient) {
        reportRequest(workerEnv, ctx, WORKER_NAME, request, 500, startedAt, error);
        throw error;
      }
      const pathname = new URL(request.url).pathname;
      logCloudflareTransient("ade-account-directory", transient, scrubString(pathname), error);
      const base = transientUnavailableResponse();
      const url = new URL(request.url);
      const project = isAccountProjectRequest(url);
      // Not every route: the web app gives a cloud launch 6 minutes after a
      // network error, and 45 s after a 503 that it can read.
      const corsOrigin = project || isUpdatesRequest(url) || isLatestReleasesRequest(url)
        ? matchTrustedWebClientOrigin(request.headers.get("origin"), env)
        : null;
      // The web app shows a project error's own words.
      const body = project ? JSON.stringify({ error: { code: "unavailable", message: "DAEX couldn't reach your account. Try again." } }) : base.body;
      const response = voice ? voiceResponse(request, env, base) : corsOrigin
        ? new Response(body, {
          status: base.status,
          headers: {
            ...Object.fromEntries(base.headers.entries()),
            "access-control-allow-origin": corsOrigin,
            vary: "Origin",
          },
        })
        : base;
      reportRequest(workerEnv, ctx, WORKER_NAME, request, response.status, startedAt, error);
      return response;
    }
  },

  async scheduled(event: ScheduledEvent, env: WorkerEnv, ctx: ExecutionContext): Promise<void> {
    // Minute crons run every 60s and handle transient bursts via `scheduledTaskFailed`, so keep
    // `env.DB` unretried here (avoiding 3× amplification and wall-time stretch during D1 outages)
    // while bounding concurrent task fan-out to 6 below.
    // Each cleanup settles on its own: one table that throws logs a line and
    // leaves the other sweeps to finish, instead of failing the whole tick.
    const settle = (task: string, run: () => Promise<unknown>): Promise<void> =>
      Promise.resolve()
        .then(run)
        .then(
          () => {},
          (error: unknown) => {
            logScheduledCleanupFailure({ task, error });
            reportJobFailure(env, ctx, WORKER_NAME, task, error);
            scheduledTaskFailed(task, error, event.scheduledTime);
          },
        );
    // One Sentry cron monitor (the Team plan includes one; never add
    // `cronTriggersIntegration`, which makes a billed monitor per trigger).
    // It is upserted by the check-in, alerts when a minute's tick goes
    // missing, and is reached only from `production` (src/sentry.ts sends
    // nothing else). Individual sweep failures are reported separately.
    //
    // One closing check-in per tick, captured here rather than through
    // `Sentry.withMonitor`: that forks the isolation scope and loses the
    // invocation's `waitUntil`, so its closing check-in was sent detached and
    // Cloudflare cancelled it when the tick returned — the monitor saw a run
    // that started and never finished, timed out, and regressed every hour.
    // Captured in this scope the check-in rides the SDK's end-of-invocation
    // flush. A tick that hangs never checks in and shows up as missed.
    const startedAt = Date.now();
    let status: "ok" | "error" = "ok";
    const relaySignOut = env.ACTIVITY_RELAY && env.DIRECTORY_AUTH_SECRET?.trim() && env.PUSH_RELAY_URL?.trim()
      ? {
        syncRelaySignOut: async (entry: PendingRelaySignOut) => {
          const relay = await signOutRelayMachine(env, entry.userId, entry.machineKey, {
            upsert: true,
            revokedAtMs: entry.revokedAtMs,
          });
          return relay.ok;
        },
      }
      : {};
    try {
      // Bound concurrent cron fan-out to 6 (instead of blasting 44 parallel tasks at `:00` into D1's single-threaded
      // queue), placing latency-sensitive cloud wake/metering/automation tasks first and pruning sweeps after.
      const cronTasks: Array<() => Promise<void>> = [
        // ADE Cloud: reads the provider list once, meters hours, stops computers
        // at 0 hours, and runs the daily and ten-minute checks.
        () => settle("cloud_account", async () => {
          await settle("cloud_account_comps", () => expireAccountComps(env, event.scheduledTime, (promise) => ctx.waitUntil(promise)));
          await settle("cloud_account_tests", () => expireAccountTests(env, event.scheduledTime));
          await settle("cloud_small_rates", () => syncAllSmallRates(env, Date.now(), { waitUntil: (promise) => ctx.waitUntil(promise) }));
          await runCloudMinuteCron(env, { waitUntil: (promise) => ctx.waitUntil(promise) });
        }),
        // Timed wakes: requests each due Linux machine's wake URL (after full wake checks), and starts
        // each due Mac through the provider (`macTimedWake`).
        () => settle("cloud_wakes", () => runCloudWakes(env, { wakeMac: macTimedWake(env), checkLinuxWake: linuxTimedWakeCheck(env) })),
        // Pull request wakes (`cloud/prWakes.ts`): reads resting computers' pull requests at GitHub with ETags.
        () => settle("cloud_pr_wakes", () => runCloudPrWakes(env, prWakeComputer(env))),
        // Automations whose home is ADE Cloud: due schedules and runs that need the server.
        () => settle("cloud_automations", async () => {
          const provider = createComputerProvider(env);
          const waitUntil = (promise: Promise<unknown>) => ctx.waitUntil(promise);
          await runCloudAutomations(env, {
            provider,
            // The free plan's GitHub rules are settled first, as a launch's request settles them.
            createComputer: (userId, launchProvider, extras) => createComputerSettled(env, userId, launchProvider, extras, { now: Date.now(), waitUntil }),
          });
        }),
        // The server's own jobs (a computer moved to the other kind, freed or copied).
        () => settle("cloud_jobs", async () => {
          const provider = createComputerProvider(env);
          if (!provider) return;
          const waitUntil = (promise: Promise<unknown>) => ctx.waitUntil(promise);
          await runCloudMoves(env, {
            provider,
            createComputer: (userId, jobProvider, extras) => createComputerSettled(env, userId, jobProvider, extras, { now: Date.now(), waitUntil }),
            forkComputer: (source, jobProvider, extras) => forkComputerSettled(env, source, jobProvider, extras, { now: Date.now(), waitUntil }),
          });
        }),
        // Launches whose computer never signed in.
        () => settle("cloud_launches_unjoined", async () => {
          await failUnjoinedLaunches(env, {
            provider: createComputerProvider(env),
            onProgress: (record) => noteAutomationLaunchProgress(env, record, { now: Date.now() }),
          });
        }),
        // DAEX Free Models on DAEX's own key: answers the person stopped, settled to what the upstream billed.
        () => settle("cloud_free_models_stopped", () => settleStoppedCalls(env, Date.now(), (promise) => ctx.waitUntil(promise))),
        () => settle("cloud_idle_cleanup", async () => {
          const provider = createComputerProvider(env);
          if (provider) await runIdleCleanup(env, provider, Date.now(), (promise) => ctx.waitUntil(promise));
        }),
        () => settle("cloud_delete_asks", async () => {
          const provider = createComputerProvider(env);
          if (provider) await runDeleteAsks(env, provider, Date.now());
        }),
        () => settle("cloud_lane_archives", async () => {
          const provider = createComputerProvider(env);
          if (provider) await runLaneArchives(env, provider, Date.now());
        }),
        () => settle("cloud_plan_cleanups", async () => {
          const provider = createComputerProvider(env);
          if (provider) await runPlanCleanupPicks(env, provider);
        }),
        () => settle("cloud_bot_releases", async () => {
          const provider = createComputerProvider(env);
          if (provider) await runBotComputerReleases(env, provider, Date.now(), (promise) => ctx.waitUntil(promise));
        }),
        () => settle("cloud_project_deletes", async () => {
          const provider = createComputerProvider(env);
          if (provider) await runProjectComputerDeletes(env, provider);
        }),
        () => settle("cloud_scout_texts", () => runScoutTextsCron(env, Date.now(), (promise) => ctx.waitUntil(promise))),
        () => settle("cloud_repo_snapshots", async () => {
          const provider = createComputerProvider(env);
          if (provider) await sweepRepoSnapshots(env, provider, Date.now());
        }),
        () => settle("cloud_extra_hours", () => reportExtraHours(env)),
        () => settle("cloud_stripe_backstop", () => runStripeBackstopCron(env, event.scheduledTime, (promise) => ctx.waitUntil(promise))),
        () => settle("cloud_free_github_checks", () => retryGithubChecks(env, event.scheduledTime, (promise) => ctx.waitUntil(promise))),
        () => settle("machine_grants", () => runMachineGrantRevokes(env, Date.now(), relaySignOut)),
        () => settle("clerk_session_checks", () => checkGrantSessions(env, Date.now(), relaySignOut)),
        () => settle("account_erasures", () => runAccountErasureRepeats(env, Date.now())),
        () => settle("github_app", () => runGithubAppCron(env, event.scheduledTime)),
        () => settle("copilot_github", () => runCopilotGithubCron(env, event.scheduledTime)),
        () => settle("codex_plans", () => runCodexPlanCron(env, event.scheduledTime)),
        () => settle("update_rollouts", () => runUpdateRolloutCron(
          env.DB,
          event.scheduledTime,
          daexUpdatesOptions(env, { waitUntil: (promise) => ctx.waitUntil(promise) }),
        )),
        () => settle("model_registry", () => runModelRegistryCron(env)),
        () => settle("gravity_advertiser", () => runGravityAdvertiserCron(env, event.scheduledTime)),
        () => settle("welcome_emails", () => runWelcomeEmails(env, event.scheduledTime)),
        () => settle("lifecycle_emails", () => runLifecycleEmails(env, event.scheduledTime)),
        () => settle("cloud_launches", () => expireCloudLaunches(env)),
        () => settle("cloud_backup_uploads", () => sweepStaleBackupUploads(env, Date.now())),
        () => settle("cloud_deleted_lanes", () => pruneDeletedLanes(env, Date.now())),
        () => settle("cloud_ignored_names", () => scrubIgnoredNames(env, Date.now())),
        () => settle("cloud_sponsored_prune", () => pruneSponsored(env, event.scheduledTime)),
        () => settle("hosted_repos", () => runHostedRepoCleanupCron(env, event.scheduledTime)),
        ...(new Date(event.scheduledTime).getUTCMinutes() === 19 ? [() => settle("unverified_prune", () => pruneUnverifiedSpend(env, event.scheduledTime))] : []),
        ...(new Date(event.scheduledTime).getUTCMinutes() === 23 ? [() => settle("upstream_joins", async () => {
          try {
            await lookForRules(env, event.scheduledTime);
          } finally {
            await tellOwnerAboutJoins(env, event.scheduledTime);
          }
        })] : []),
        () => settle("lane_shares", () => cleanupLaneShares(env)),
        () => settle("device_authorizations", () => cleanupExpiredDeviceAuthorizations(env)),
        () => settle("pairing_grants", () => cleanupExpiredPairingGrants(env)),
        () => settle("diagnostics_upload_days", () => cleanupDiagnosticsUploadDays(env)),
        () => settle("usage_research", () => cleanupUsageResearch(env)),
        () => settle("jev_bonus_days", () => cleanupJevBonusDays(env)),
        () => settle("voice_usage_days", () => cleanupVoiceUsageDays(env)),
        () => settle("account_spend", () => cleanupAccountSpend(env)),
        () => settle("agent_ledger", () => cleanupAgentLedger(env)),
        () => settle("composio_cleanup", () => runComposioCronCleanup(env.DB, Date.now())),
      ];
      await runWithConcurrency(cronTasks, 6, (run) => run());
    } catch (error) {
      status = "error";
      throw error;
    } finally {
      Sentry.captureCheckIn(
        { monitorSlug: CLEANUP_MONITOR_SLUG, status, duration: (Date.now() - startedAt) / 1000 },
        CLEANUP_MONITOR_CONFIG,
      );
    }
  },
});
