import { runnerNotFencedSql } from "./runnerMoveFence";
import * as Sentry from "@sentry/cloudflare";
import { buildCreditMilliAtSql, phoneCreditMilliAtSql, unsettledPhoneMilli } from "./credits";
import type { CallerTokenEnv } from "../callerToken";
import { cloudflareTransientKind, cloudflareTransientKindOfText } from "../../../worker-common/src/cloudflareTransient";
import { CLOUD_BOT_QUEUE_ASKS_PER_ACCOUNT_DAY, CLOUD_EVENT_WAKE_FILTER_CHECKS_PER_ACCOUNT_DAY, CLOUD_INTEGRATION_REQUESTS_PER_MINUTE, CLOUD_LAUNCH_JOIN_TTL_MS, CLOUD_MAC_QUEUE_JOIN_GRACE_MS, CLOUD_REPO_SNAPSHOT_METADATA, CLOUD_SCOUT_TEXTS_PER_DAY, CLOUD_UPSTREAM_INCLUDED_MILLI, snapshotInfoFor, type CloudExtraDiskState, type CloudHoursState, type CloudInstance, type CloudPlanId, type CloudUpstreamCredits } from "./contract";
import { readClerkUser, type CloudEmailEnv } from "./email";
import {
  CLOUD_PLANS,
  FREE_INCLUDED_MILLI,
  FREE_PLAN_DISK_GB,
  PAID_PLAN_RANK,
  computeCostMicrosFor,
  isPaidPlanId,
  usesHours,
  type CloudOffers,
  freePeriodFor,
  monthlyPeriodFor,
  hoursMilliFor,
  isMeteredStatus,
  isRestingStatus,
  splitByUtcDay,
  utcDay,
  type CloudComputerType,
  type CloudPaidPlanId,
} from "./plans";
import { CloudProviderError, isTransientProviderError, TRY_AGAIN_CODE, type CloudProvider } from "./provider";
import type { DeletePass } from "./deleteGate";
import { deletedAccountKey } from "./deletedAccount";
import { keepLaneStatement, laneFactsOf } from "./lanesWithoutComputer";
import { LAUNCH_AGENT_STAGE } from "./launchComputerUse";
import { machineCopiesGoneStatements } from "../accountProjects/store";
import { usedStatement, wakeSeenStatements } from "./timerIdle";
import { withMacWaits, type MacWait } from "./macWaits";

/**
 * The computers and accounts in D1, and the one place that moves hours. Live
 * hours are `used_milli` plus the open stretches in `cloud_computers`, so a
 * tick writes only when something changed.
 */

export type CloudEnv = import("../artifacts/binding").ArtifactsEnv & CallerTokenEnv & CloudEmailEnv & {
  DB: D1Database;
  AGENT37_API_KEY?: string;
  /**
   * Which ADE Cloud server this Worker is: `production` or `development`
   * (unset reads as production). Two servers can share one provider key, so
   * every computer one makes carries this as `ade_env`, and each adopts by
   * request tag only its own (`isOwnEnvironment`).
   */
  CLOUD_ENVIRONMENT?: string;
  /** Secret. The provider's status webhook signing secret (`whsec_…`, `computerStatus.ts`). Unset: the webhook answers 503. */
  AGENT37_WEBHOOK_SECRET?: string;
  /** Texting a scout from Messages (`scoutTexts.ts`): `all`, `off` (unset), or comma-separated user ids. */
  SCOUT_TEXTS?: string;
  /** How many people may text at once; unset: 25, Photon's free plan. */
  SCOUT_TEXTS_SEATS?: string;
  /** `on`: a texted contact card can also call the scout. Off (unset) until the iPhone app that opens call links is out. */
  SCOUT_CALL_CARDS?: string;
  /** Secret. Photon's project key (`pho_sk_…`, `photon.ts`). Unset: texting is hidden. */
  PHOTON_API_KEY?: string;
  /** Photon's project (`pho_prj_…`). */
  PHOTON_PROJECT_ID?: string;
  /** Secret. Signs Photon's events (`whsec_…`). Unset: its webhook answers 503. */
  PHOTON_WEBHOOK_SECRET?: string;
  /** The webhook relay, which carries a person's texts to their scout's home computer. */
  WEBHOOK_RELAY?: { fetch: typeof fetch };
  /** `1`: ADE Cloud makes no new computers or launches (the owner's kill switch); existing computers keep working. */
  CLOUD_CREATES_PAUSED?: string;
  /** `0`: Claude subscriptions on ADE Cloud go back to the CLI only and saved setup tokens stay locked (`providerPlans.ts`). Unset: on. */
  CLOUD_CLAUDE_SUBSCRIPTION?: string;
  /** The same for ChatGPT subscriptions in Codex; saved sign-ins are also not renewed while it is `0` (`codexPlan/`). */
  CLOUD_CODEX_SUBSCRIPTION?: string;
  /** `1`: disables automatic per-repo snapshot building and snapshot-born creates (`repoSnapshots.ts`). */
  CLOUD_REPO_SNAPSHOTS_DISABLED?: string;
  /** Secret. The bearer of the owner's block and unblock routes (`safety.ts`). Unset: those routes answer 503. */
  CLOUD_OWNER_TOKEN?: string;
  /** Secret. NoMac's account key (`nmk_…`) for the ADE Cloud iPhone (`phoneNomac.ts`). Unset: the phone answers `off`. */
  NOMAC_API_KEY?: string;
  /** The ceiling of the `mac_computers` setting (`wrangler.jsonc`); unset or `off`, a hard off. */
  MAC_COMPUTERS?: string;
  /** A test Worker's own URL, given to a Mac's brain as its account server (`bootMac`); unset in production. */
  MAC_DIRECTORY_URL?: string;
  /** This Worker's Clerk (public identifiers, `callerToken.ts`): a test Worker's Mac signs in with them (`bootMac`). */
  CLERK_ISSUER?: string;
  CLERK_JWKS_URL?: string;
  CLERK_OAUTH_CLIENT_ID?: string;
  /** This environment's start of every Mac label at NoMac (`macProvider.ts`); unset: production's `adem:`. */
  MAC_LABEL_PREFIX?: string;
  /** Secret. NoMac's embed secret (`nme_…`): signs each view link for its account alone. Unset: the link alone is the permission. */
  NOMAC_EMBED_SECRET?: string;
  /** Secret. Signs NoMac's webhook deliveries (`/cloud/nomac/webhook`). Unset: the webhook answers 503 and the ten-minute check settles phones alone. */
  NOMAC_WEBHOOK_SECRET?: string;
  /** Secret. ADE's Revyl partner key for the ADE Cloud iPhone on Revyl (`phoneRevyl.ts`). Unset: no phone starts on Revyl. */
  REVYL_PARTNER_API_KEY?: string;
  /** Read-only Cloudflare token with billing read: the daily report's Cloudflare invoice line (`costReport.ts`). */
  CLOUDFLARE_BILLING_TOKEN?: string;
  /** The owner's switch for Revyl: `on` lets new phones start there (with the key set). Unset or anything else: NoMac only (`revylEnabled`). */
  CLOUD_PHONE_REVYL?: string;
  /** The Xcode image Revyl builds run on (`ios-macos-26-xcode-27.2`); unset: `REVYL_BUILD_IMAGE` in `phoneRevylBuild.ts`. */
  CLOUD_PHONE_REVYL_IMAGE?: string;
  /** Who may use the ADE Cloud iPhone: `beta` (default, the owner's list), `all`, or `off` (`phones.ts`). */
  CLOUD_PHONE_ACCESS?: string;
  /** `1`: no new ADE Cloud iPhones (running ones finish). */
  CLOUD_PHONES_PAUSED?: string;
  STRIPE_SECRET_KEY?: string;
  STRIPE_WEBHOOK_SECRET?: string;
  STRIPE_PLAN_PRICE_ID?: string;
  /** The older name of the first extra-hours price: a Worker secret in production, so `STRIPE_EXTRA_HOURS_PRICE_ID` (a var) wins. */
  STRIPE_EXTRA_PRICE_ID?: string;
  /**
   * The extra-hours price before Cloud 7 (1 cent, 0.85 after 1,000 hours).
   * Subscriptions that hold it keep it until their next renewal or plan
   * change; it is also what a plan without its own price below uses.
   */
  STRIPE_EXTRA_HOURS_PRICE_ID?: string;
  /** Each paid plan's own extra-hours price, all on the one hours meter (`scripts/stripe-setup.mjs`). */
  STRIPE_EXTRA_HOURS_PLUS_PRICE_ID?: string;
  STRIPE_EXTRA_HOURS_PRO_PRICE_ID?: string;
  STRIPE_EXTRA_HOURS_MAX_PRICE_ID?: string;
  /**
   * Extra-hours prices a plan no longer sells (comma-separated), so a
   * subscription that still holds one is known to have its extra-hours item:
   * a renewal moves it to the plan's price, and turning extra hours on adds
   * no second item on the hours meter. Add a plan's old id here whenever a
   * `scripts/stripe-setup.mjs` rerun replaces it.
   */
  STRIPE_EXTRA_HOURS_RETIRED_PRICE_IDS?: string;
  STRIPE_METER_EVENT?: string;
  /** Pro's monthly price (`scripts/stripe-setup.mjs`). Unset: only Plus can be bought. */
  STRIPE_PRO_PRICE_ID?: string;
  /** Max's monthly price. Unset (or Pro unset): Max isn't sold. */
  STRIPE_MAX_PRICE_ID?: string;
  /** Extra disk's metered price and meter, from before Pricing v2. Unread: extra disk is no longer sold. */
  STRIPE_DISK_PRICE_ID?: string;
  STRIPE_DISK_METER_EVENT?: string;
  /** The billing portal setup (card, cancel at period end, invoices). */
  STRIPE_PORTAL_CONFIG_ID?: string;
  /** A clean https origin on this Worker for Stripe's return pages (`https://account.ade-app.dev`). Unset: the request's own origin. */
  BILLING_RETURN_ORIGIN?: string;
  /** Secret. DAEX's Gravity advertiser key: conversions to Gravity's Conversions API (`gravityAdvertiser.ts`). */
  GRAVITY_ADVERTISER_API_KEY?: string;
  /** `on` sends Gravity conversions (`gravityAdvertiser.ts`); anything else sends nothing. */
  GRAVITY_ADVERTISER?: string;
  /** Gravity Events Manager's CAPI test code: conversions go as tests while it is set. */
  GRAVITY_ADVERTISER_TEST_CODE?: string;
  /** Server-side product analytics (`analytics.ts`); unset sends nothing. */
  POSTHOG_PROJECT_TOKEN?: string;
  POSTHOG_HOST?: string;
  /** Saved chats: sealed transcript parts. Created at rollout; missing answers 503. */
  CLOUD_CHATS?: R2Bucket;
  /** Expo Go for cloud iPhones (`phoneExpoGo.ts`), and no account's data. Created at rollout; missing means the server offers none. */
  EXPO_GO?: R2Bucket;
  /** 32 random bytes, base64. Seals each user's chat key. Required for saved chats. */
  CLOUD_CHAT_MASTER_KEY?: string;
  /** `production` only in the deployed config (`sentry.ts`). */
  SENTRY_ENVIRONMENT?: string;
  /** The hosted web client's exact origin: the canonical browser origin for `/cloud/*` CORS and redirects. */
  WEB_CLIENT_ORIGIN?: string;
  /** Optional comma-separated extra exact https web-client origins allowed by CORS and web billing returns. */
  WEB_CLIENT_EXTRA_ORIGINS?: string;
  /** The server launcher's join mints the device sign-in link with Clerk's backend key (`deviceAppApproval.ts`). */
  CLERK_SECRET_KEY?: string;
  DEVICE_PAGE_ORIGIN?: string;
  /** The server launcher's join codes are HMACs under this key (`launches.ts`). Unset: a server launch can't start (503). */
  CLOUD_LAUNCH_JOIN_KEY?: string;
  /** The ADE GitHub App (`githubApp/grants.ts`): the free plan's GitHub rules read the account's grant and, once, its GitHub account's age. */
  GITHUB_APP_CLIENT_ID?: string;
  GITHUB_APP_CLIENT_SECRET?: string;
  GITHUB_APP_TOKEN_KEY?: string;
  GITHUB_WEB_BASE_URL?: string;
  GITHUB_API_BASE_URL?: string;
  /**
   * The "DAEX Upstream" GitHub OAuth app (`upstreamGithub.ts`). With both, the
   * server's reads of public repositories count against the app (5,000 an
   * hour); without the secret they count against a shared address (60 an hour).
   */
  UPSTREAM_GITHUB_CLIENT_ID?: string;
  /** Secret. */
  UPSTREAM_GITHUB_CLIENT_SECRET?: string;
  /** The origin of the app's one callback URL at GitHub (`upstreamGithubAccount.ts`). Unset: the request's own. */
  UPSTREAM_GITHUB_CALLBACK_ORIGIN?: string;
};

/** The deployed production Worker, where a missing secret or an email that can't be sent is a failure, not a setup. */
export const isProduction = (env: Pick<CloudEnv, "SENTRY_ENVIRONMENT">): boolean => env.SENTRY_ENVIRONMENT?.trim() === "production";

/** The metadata key naming the server that made a computer (`CLOUD_ENVIRONMENT`), written by the server on every create and copy. */
export const CLOUD_ENV_METADATA = "ade_env";
const PRODUCTION_CLOUD = "production";
/** This Worker's ADE Cloud server. Unset is production, so the deployed server and tests need no setting. */
export const cloudEnvironmentOf = (env: Pick<CloudEnv, "CLOUD_ENVIRONMENT">): string => env.CLOUD_ENVIRONMENT?.trim() || PRODUCTION_CLOUD;
export const isProductionCloud = (env: Pick<CloudEnv, "CLOUD_ENVIRONMENT">): boolean => cloudEnvironmentOf(env) === PRODUCTION_CLOUD;
/**
 * A provider computer this server made, read from its tag. A computer made
 * before the tag counts as production's. The provider's list holds every
 * server's computers when they share a key: a match by request tag that
 * skipped this would let one server adopt, then sleep or delete, another's.
 */
export const isOwnEnvironment = (env: Pick<CloudEnv, "CLOUD_ENVIRONMENT">, instance: Pick<CloudInstance, "metadata">): boolean =>
  (instance.metadata[CLOUD_ENV_METADATA]?.trim() || PRODUCTION_CLOUD) === cloudEnvironmentOf(env);

/** What a function needs that only touches the tables. */
export type CloudDb = Pick<CloudEnv, "DB">;

export type ComputerRow = {
  instance_id: string;
  user_id: string;
  request_id: string | null;
  type: CloudComputerType;
  cpu: number;
  memory_gb: number;
  disk_gb: number;
  disk_reserved_at: number | null;
  /** While a grow waits for the provider: the size it last confirmed (billed until then). */
  disk_confirmed_gb: number | null;
  multiplier_milli: number;
  template_version: string | null;
  machine_key: string | null;
  name: string | null;
  status: string;
  status_changed_at: number;
  awake_since: number | null;
  last_awake_at: number | null;
  created_at: number;
  deleted_at: number | null;
  /** The network (AS number) its brain calls ADE's server from (`sponsoredSmall.ts`, Free Small's tripwire). */
  net_asn?: number | null;
  /** The network it joined from (its launch join, the computer's own; `sponsoredSmall.ts`). */
  join_asn?: number | null;
  /** Pricing v3 (`adPrice.ts`, migration 0073): its full rate while it runs at the ad price; null (or absent) at the full price. */
  ad_full_milli?: number | null;
  /**
   * Pricing v3 (migration 0077): the first message its create was priced at the ad price for
   * (`[chat id, message id]`), until it counts as its proof (`countStoredFirstProof`).
   */
  ad_first_proof?: string | null;
  /** While a move runs: the computer it moves (see `MOVE_GRACE_MS`). */
  moving_from: string | null;
  /** When an owner's block cut it off the internet (migration 0037, `safety.ts`); null again on unblock. */
  network_denied_at?: number | null;
  /** The last try at that policy, landed or not (migration 0037). */
  network_deny_tried_at?: number | null;
  cold_storage: number;
  free_wake_started_at: number | null;
  free_wake_until: number | null;
  free_wake_used_at: number | null;
  zero_stop_started_at: number | null;
  delete_warned_7d_at: number | null;
  delete_warned_1d_at: number | null;
  /** Updates (migration 0020, `updates.ts`): the channel the computer follows, `stable` or `beta`. */
  channel: string;
  /** The image before the last update, for the rollback. */
  previous_template: string | null;
  /** null, `updating` (waiting for the boot report) or `failed`. */
  update_state: string | null;
  update_started_at: number | null;
  /** `manual`, `idle`, `asleep` or `rollback`. */
  update_reason: string | null;
  /** The last boot report on a new image. */
  updated_at: number | null;
  /** An image this computer failed to start on: never tried again on its own. */
  update_failed_template: string | null;
  update_error: string | null;
  /** Whether the update in flight's image sends a boot report (1/0), saved at its start; null before migration 0020's column. */
  update_expects_report?: number | null;
  /** The lane the computer holds (migration 0021, `lanesWithoutComputer.ts`), kept here so no live read is needed to keep it. */
  lane_id?: string | null;
  lane_name?: string | null;
  lane_project_origin?: string | null;
  lane_branch?: string | null;
  /**
   * The bot this computer is home to (migration 0096, `botComputers.ts`): from a `bot` launch's
   * metadata, or a CTO home computer's (`ade_cto_home`). One live computer per bot and account.
   * Kept in `cloud_bot_computers`, not on the row: set only on rows read through `withBotLinks`.
   */
  bot_id?: string | null;
  /** That link came from a scout launch, not from a CTO home (a person's general computer, with a clone of its repository). Hydrated alongside `bot_id`. */
  bot_launched?: boolean;
  /** That bot's project note when the computer was made (a `github-repo` event topic may name only it). */
  bot_project_origin?: string | null;
  /**
   * The local chat actor this computer is a borrowed DAEX Cloud runner for (migration 0135, `runnerComputers.ts`).
   * Kept in `cloud_chat_runners`, not on the row: hydrated alongside `bot_id` by `withBotLinks`. For a lane-owned
   * runner this stays the original actor internally; public projections omit `runnerChatId` and send `runnerLaneId`.
   */
  runner_chat_id?: string | null;
  /** The lane that owns this borrowed runner (migration 0167); null for a chat-owned runner. Hydrated by `withBotLinks`. */
  runner_lane_id?: string | null;
  /** Workspace generation of the runner link, bumped by a move/replacement. Hydrated by `withBotLinks`. */
  runner_generation?: number | null;
  runner_busy?: boolean;
  runner_project_origin?: string | null;
  /** The title of that chat, read just before an email names it (`idleCleanup.ts`); never a column. */
  runner_chat_title?: string | null;
  /**
   * When it was found signed out of DAEX, null once it checked in after that (migration 0146, `computerSignIn.ts`).
   * Kept in `cloud_computer_sign_ins`, not on the row: hydrated alongside `bot_id` by `withBotLinks`.
   */
  signed_out_at?: number | null;
  /**
   * True when this computer belongs to a DAEX Upstream task (`cloud_upstream_tasks`,
   * matched by `lane_id` or `request_id`). Hydrated alongside `bot_id` by `withBotLinks`
   * and `parseAccountSnapshot` so Upstream computers draw from the separate monthly
   * Upstream credits before touching the account's regular monthly credits.
   */
  upstream?: boolean;
  /** `freed`, `inactive`, `idle_cleanup` or `plan_limit` while a delete that keeps the lane runs: closing the row writes the lane's row. */
  lane_keep_reason?: string | null;
  /** Use facts (migration 0022, `diskUsage.ts`): the last disk measure, as JSON, and when it was taken. */
  disk_usage_json?: string | null;
  disk_measured_at?: number | null;
  /** When the computer last did work, as it reported at its idle step. */
  last_active_at?: number | null;
  /** Its lane's work (`CloudLaneWork`), as JSON. */
  lane_work_json?: string | null;
  /** Idle cleanup (migration 0034, `idleCleanup.ts`): the warning, the delete time it announced, the last warning email that went out. */
  idle_warned_at?: number | null;
  idle_deletes_at?: number | null;
  idle_emailed_at?: number | null;
  /** A warning email claimed and not out yet (`cloud_idle_email_tries`, `idleCleanup.ts`): the last try and how many. Never a column. */
  idle_email_try?: { tried_at: number; tries: number } | null;
  /** An event may still wake it (`idleCleanup.ts` `withEventWakes`): read for big disks only, never a column. */
  event_wakes?: boolean;
  /** The person pressed "Keep it": the idle clock restarts here. */
  idle_kept_at?: number | null;
  /**
   * A Free computer only timers woke since someone last used it: its idle clock from before them, and whether a
   * timer is booked now (migration 0156, `timerIdle.ts`). Side tables, not on the row: hydrated by `withTimerIdle`.
   */
  timer_idle_since?: number | null;
  timer_booked?: boolean;
  /** A save-and-delete run in flight. */
  idle_claimed_at?: number | null;
  /** That run's claim to delete, taken just before the provider delete; "Keep it" is refused after it. */
  idle_deleting_at?: number | null;
  /** The save didn't go through, so the computer was kept: when, and why. */
  idle_held_at?: number | null;
  idle_held_reason?: string | null;
  /** Saves that failed in a row this idle stretch: the next try waits longer each time. */
  idle_held_count?: number | null;
  /** A run that failed after or outside the save (a refused delete): tried again after a wait. */
  idle_failed_at?: number | null;
  idle_failed_count?: number | null;
  /** Files git ignores that a delete would lose (`CloudIgnoredFiles` as JSON). */
  ignored_files_json?: string | null;
  /** The ADE version of its last brain start (migration 0039, `POST .../booted`). */
  ade_version?: string | null;
  ade_version_at?: number | null;
  /** Comma list of `CLOUD_COMPUTER_FEATURES` from the last boot report; null: an older image. */
  ade_features?: string | null;
  /** The computer's last lane backup report (migration 0044, `laneBackups.ts`). */
  backup_report_id?: string | null;
  backup_report_state?: string | null;
  backup_report_at?: number | null;
  backup_problems_json?: string | null;
  /** It went to rest right after a report that saved every lane; any wake clears it. */
  backup_rest_at?: number | null;
  /*
   * The DAEX Cloud Mac (migration 0080, `macProvider.ts`). Null on every
   * Linux computer: `provider` null is Agent 37 and `os` null is linux.
   */
  provider?: string | null;
  os?: string | null;
  /** The NoMac session it has now; null while it is stopped with only its drive. */
  mac_session_id?: string | null;
  mac_label?: string | null;
  /** `CloudMacStateName`, when it entered it, and why the last start ended with no Mac. */
  mac_state?: string | null;
  mac_state_at?: number | null;
  mac_start_failed?: string | null;
  /** Why its start waits. Kept in `cloud_macs` (migration 0169), not on the row: set by `withBotLinks` while it is queued or starting. */
  mac_wait?: MacWait | null;
  mac_booted_session?: string | null;
  mac_hard_deadline_at?: number | null;
  mac_drive_used_bytes?: number | null;
  mac_drive_saved_at?: number | null;
  /** The drive as a run's brain last reported it (migration 0091), and the session it came from. */
  mac_drive_live_used_bytes?: number | null;
  mac_drive_live_total_bytes?: number | null;
  mac_drive_live_at?: number | null;
  mac_drive_live_session?: string | null;
  mac_last_session_at?: number | null;
  mac_metadata_json?: string | null;
  mac_boot_env_json?: string | null;
  mac_touched_at?: number | null;
  mac_start_token?: string | null;
  mac_boot_job_id?: string | null;
  mac_boot_failures?: number | null;
  /** A delete that waits on NoMac (`markMacDeleteAfterSave`): when it was asked, and its `MacDeleteAfterSave`. */
  mac_delete_after_save_at?: number | null;
  mac_delete_after_save_json?: string | null;
  /** The session DAEX itself last asked to stop (migration 0092): its end is no failed start. */
  mac_stopped_session_id?: string | null;
};

export type AccountRow = {
  user_id: string;
  plan: "free" | "paid";
  /** Which paid plan; read only while `plan` is `paid`. */
  paid_plan: CloudPaidPlanId;
  /** A downgrade waiting for the next period; `paid_plan` holds until then. */
  paid_plan_next: CloudPaidPlanId | null;
  included_milli: number;
  used_milli: number;
  /** Settled Upstream free credits used this period (`cloud_upstream_credits`). Hydrated by `parseAccountSnapshot` / `settleAccounts`. */
  upstream_used_milli?: number;
  period_start: number;
  period_end: number;
  stripe_customer_id: string | null;
  stripe_subscription_id: string | null;
  stripe_status: string | null;
  cancel_at_period_end: number;
  extra_enabled: number;
  extra_reported_milli: number;
  extra_owed_milli: number;
  past_due_used_milli: number | null;
  past_due_period_end: number | null;
  /**
   * The period's credits warnings (`hoursWarnings.ts`): null until the balance
   * gets there, then when it did. Below zero (that time, negated) while its
   * email failed and is still owed.
   */
  warned_80_at: number | null;
  warned_95_at: number | null;
  warned_zero_at: number | null;
  hours_restored_at: number | null;
  billing_restored_at: number | null;
  extra_disk_state: CloudExtraDiskState;
  extra_disk_limit_cents: number | null;
  extra_disk_asked_at: number | null;
  /** Unused since Pricing v2 (extra disk is no longer sold). */
  extra_disk_over_limit_at: number | null;
  /** Earned hours (migration 0026, `referrals.ts`): every grant, recomputed from `cloud_earned_hours`. */
  earned_granted_milli: number;
  /** What ended periods drew from earned hours. The balance is granted minus this. */
  earned_used_milli: number;
  /** What the period a failed payment cut short drew from earned hours, given back if that period is restored. */
  past_due_earned_milli: number | null;
  /** Refused the free plan: its computer already gave another account free hours (`freePlan.ts`). Free hours are 0 while set. */
  free_refused_at: number | null;
  /*
   * Unused since credits (no code reads or writes them; the old iPhone
   * minutes): `phone_extra_*` and `phone_warned_*` (migration 0048),
   * `test_phone_minutes` (0058), `phone_start_credits*` (0060).
   */
  /** A phone start whose answer was lost: the provider and when (migration 0057, `heldToUnsureStart`). */
  phone_start_unsure?: string | null;
  phone_start_unsure_at?: number | null;
  /** Monotonic generation incremented on live-phone set / limit changes (migration 0119). */
  phone_allowance_gen?: number;
  /** When the ADE account was created (Clerk), for the invite code's 30-day window. */
  account_created_at: number | null;
  /** Unused since Pricing v2 (Cloud 7's old plan terms, migration 0033): every new period writes 0. */
  old_plan_terms?: number | null;
  /** Unused since Pricing v2 (migration 0033). */
  old_terms_told_at?: number | null;
  /** Unused since Pricing v2: extra disk is no longer sold (migration 0033). */
  extra_disk_old_price?: number | null;
  /** The hours of the paid period a failed payment cut short, restored with it (`restored_same_period`; migration 0033). */
  past_due_included_milli?: number | null;
  /** Why the GitHub rules hold the free hours at 0 (`freePlanGithub.ts`, migration 0035); null while nothing is held. */
  free_github_hold: string | null;
  /** 1: used ADE Cloud before the GitHub rules shipped, so they don't apply. */
  free_github_exempt: number;
  unverified_admitted_at?: number | null;
  /** When a card saved with no charge unlocked the free hours for a GitHub account younger than 30 days. */
  free_card_unlocked_at: number | null;
  /** Unused since migration 0032 (the grace design's due time and warned list); always null. */
  plan_cleanup_due_at: number | null;
  plan_cleanup_warned_json: string | null;
  /** The person's pick of computers to free for a cheaper plan, while ADE frees it (migration 0032, `planCleanup.ts` `PlanCleanupChoice`). */
  plan_cleanup_choice_json: string | null;
  /** When the person was told the account is over the plan in force (new computers refused); null while it fits. */
  plan_over_told_at: number | null;
  /** The last pick's outcome so far (`CloudPlanCleanupDone` as JSON), and when it last changed. */
  plan_cleanup_result_json: string | null;
  plan_cleanup_result_at: number | null;
  /** Timed wake-ups cancelled this period (`accountNotices.ts`): when, how many, and why. */
  wakes_cancelled_at: number | null;
  wakes_cancelled_count: number | null;
  wakes_cancelled_reason: string | null;
  /**
   * The account test tool (migration 0056, `ownerAccounts.ts`): the plan the
   * account acts as and its own limits, for testing. Limits, the hours meter
   * and sponsored cards read them; billing never does. Absent before the
   * migration; all null for the real plan.
   */
  test_plan?: string | null;
  test_computers?: number | null;
  test_hours_milli?: number | null;
  test_until?: number | null;
  test_note?: string | null;
  /**
   * Owner-gifted real paid plan (migration 0131, `ownerAccounts.ts`): acts
   * like a real paying Plus/Pro/Max everywhere without touching Stripe billing.
   */
  comp_plan?: string | null;
  comp_until?: number | null;
  comp_note?: string | null;
  comp_granted_at?: number | null;
  /** Pricing v3 (migration 0084): when a reply's ad request delivered the ads notice to an account that never answered it (`adPrice.ts` `adsOnHere`). */
  ad_notice_shown_at?: number | null;
  /** Pricing v3 (migration 0084): the account's first counted proof, not a Free Models one (`adPrice.ts` `UNANSWERED_PROOF_MS`). */
  ad_first_proof_at?: number | null;
  deleted_at: number | null;
  created_at: number;
  updated_at: number;
};

/** One JSON log line. `kind` is the event: written last, so a `kind` in `meta` never hides it (name such a field otherwise). */
export function logCloud(event: string, meta: Record<string, unknown> = {}): void {
  console.log(JSON.stringify({ ts: new Date().toISOString(), svc: "ade-account-directory", ...meta, kind: event }));
}

/** `logCloud` at warn: something an owner should see in the Worker's logs. */
export function warnCloud(event: string, meta: Record<string, unknown> = {}): void {
  console.warn(JSON.stringify({ ts: new Date().toISOString(), svc: "ade-account-directory", level: "warn", ...meta, kind: event }));
}

/** Requests one account may make in a minute, per bucket (`takeRequest`). */
const REQUESTS_PER_MINUTE = {
  /** Linear and Jira, with the account's own credentials (`integrations.ts`). */
  integrations: CLOUD_INTEGRATION_REQUESTS_PER_MINUTE,
  /**
   * A computer's saved copies: shell and CLI copies, Git summaries, fork
   * capsule parts and commits, lane backups, saved chats' proof pictures; and the files of a launch or a
   * queued message (at most ten per send). A delete's save sends one capsule per chat,
   * four at a time, from every computer of the account; this stops a loop,
   * never a real save.
   */
  uploads: 1_200,
  /** Always-allow rules, event-wake topics, the account lane index and model favorites changes. */
  settings: 120,
  /** The spend cap (`spendCap/`): a machine's turn reports (one per finished pay-per-use turn, batched) and totals reads. */
  spend: 120,
  /** Sponsored cards and the Index (`gravity.ts`): a few per finished reply and open chat; this stops a loop. */
  sponsored: 30,
  /** A brain's report of which chat drove a phone (`POST /cloud/phone/chat`): once per pair, so this only stops a loop. */
  phone_chat: 60,
  api_connections: 60,
  api_connection_checks: 12,
  /** Pricing v3's message proofs (`/cloud/sponsored/sent`, `adProof.ts`): one per message a person sends, on every device. */
  sponsored_sent: 60,
  /** Pricing v3's start proofs (`/cloud/sponsored/started`, `adProof.ts`): one per Start, Wake or Try again a person presses. */
  sponsored_started: 20,
  /**
   * DAEX Free Models' model calls per account, with room for a tool loop.
   */
  free_models: 100,
  /** Every account's ADE Free Models calls together (counted under `*`): under the partner's limit for DAEX. */
  free_models_all: 550,
  /**
   * The server's own card requests for DAEX Free Models calls Gravity refused as uncovered
   * (`askFreeModelCoverage`), per account: one renews a chat's cover, so this only stops a loop.
   */
  free_models_cover: 6,
  /** A slowed account's ADE Free Models calls while in the background or missing card requests. */
  free_models_slowed: 2,
  /** ADE Free Models' answer and "this chat is open" notes: a few per open chat and minute. */
  free_models_seen: 60,
  /** At most one Gravity ad recovery probe per minute while an account is in a sustained no-fill cooldown (`no_fill_streak > 10`). */
  free_models_no_fill_probe: 1,
  /** A bot's copy and the shared shelf (`GET /cloud/bots/...`): each is up to 51 vault reads at the push relay. */
  bot_reads: 60,
  /** Opt-in agent feedback ledger batch uploads (`POST /account/ledger/entries`). */
  agent_ledger_write: 30,
  /** DAEX Upstream's page and its issues (`upstream.ts`), kept apart from the starts. */
  upstream_reads: 90,
  /** Issues one account starts in DAEX Upstream. */
  upstream_starts: 20,
  /** DAEX Verify's page and its reviews (`verify.ts`). */
  verify_reads: 120,
  /** Its settings and starts, and its computers: an ask for work per project every few minutes, a step or a sign of life per running review. */
  verify_writes: 240,
  /** Billing portal, checkout, free unlock, cleanup, and extra-hours routes (`routes.ts`). */
  billing: 20,
  /** Cloud iPhone reads (`GET /cloud/phone/*`), lifecycle writes (`POST`/`DELETE`), and high-frequency Revyl driver calls (`POST /cloud/phone/call`). */
  phone_read: 180,
  phone_write: 120,
  phone_call: 360,
  /** First-agent-run Gravity conversion reports (`POST /cloud/first-agent-run`). */
  first_agent_run: 30,
  /** Referral and promo code redemption attempts (`POST /cloud/referrals/redeem`), durable across isolates. */
  referral_redeem: 10,
  /** Timed wake writes (`PUT`/`DELETE /cloud/wake`) before provider ownership checks. */
  cloud_wake: 60,
  /** Launch start writes (`POST /cloud/launches`) ahead of launch validation and hourly launch caps. */
  launch_write: 60,
  /** Per-computer reads/brain telemetry callbacks and user-triggered Agent37 actions (`routes.ts` `routeInstance`). */
  instance_read: 300,
  instance_action: 60,
  /** Codex device-code sign-ins started (`codexPlan/`): each asks ChatGPT for a code. */
  codex_plan_sign_ins: 10,
  /** Account vault proxy reads (`sign-ins`, `account-secrets`, `cto`). */
  vault_reads: 120,
  /** Composio Platform routes (`composio/routes.ts`): reads, writes, and MCP tool gateway. */
  composio_read: 120,
  composio_write: 60,
  composio_mcp: 120,
  /** Per-minute burst cap for Jev bonus (`POST /jev/systemone`) alongside daily account/fleet caps. */
  jev_bonus: 60,
  /** Per-minute burst cap for DAEX Voice session/sample mints (`POST /voice/session`, `/voice/sample`). */
  voice_calls: 20,
  /** Per-minute burst cap for DAEX Voice status and WebRTC signaling routes. */
  voice_aux: 60,
  /** Separate per-minute burst cap for DAEX Voice cleanup routes (`/voice/revoke`, `/voice/usage`) so status/signaling traffic cannot starve hang-up cleanup. */
  voice_cleanup: 60,
  /** Account project list writes (`POST /account/projects`, `/copies`, `/metadata`, `/remove`). */
  account_projects_write: 120,
  /** Hosted git proxy requests (`gitProxy.ts`): normal operations vs blocked 30-day read-only recovery grace. */
  hosted_git_ops: 120,
  hosted_git_grace: 20,
  /** Launch attachment downloads (`GET /cloud/launches/:id/files/:file`, up to 25 MiB each). */
  launch_file_reads: 120,
  /** In-app survey offer and event POSTs (`surveys/routes.ts`). */
  surveys: 30,
  /** Traffic Cop update health check-ins (`POST /updates/health`) alongside the 50/hour row cap. */
  updates_health: 60,
} as const;

/** Requests one account may make in an hour, per bucket (`takeRequest`). */
const REQUESTS_PER_HOUR = {
  /**
   * Answers about sponsored cards (`PUT /cloud/sponsored/consent`): a person
   * answers a few times at most. Each answer moves the account's prices
   * (Pricing v3), restarting each running computer's stretch.
   */
  sponsored_consent: 20,
  /** In-app survey reward claims (`POST /cloud/surveys/reward`): a person answers at most once per campaign. */
  survey_reward: 6,
  /** Projects that ask to join DAEX Upstream from the website, all callers together: each asks GitHub, on the budget the page lives on. */
  upstream_joins: 1_000,
  /** The same from one account, in the app: a flood on the website never closes this way in. */
  upstream_joins_own: 30,
  /** More tries at a credits email that failed (`hoursWarnings.ts`), for one account. */
  credit_warnings: 4,
  /** Setting up texting with a scout (`scoutTexts.ts`): each new phone takes one of a few seats at Photon. */
  scout_texts_setup: 10,
  /** Direct GitHub publication of hosted DAEX repositories (`artifacts/hostedRepos.ts`). */
  hosted_publish: 20,
} as const;

/** Counts one account may run in a UTC day, per bucket (`takeRequest`). */
const REQUESTS_PER_DAY = {
  /** Bot asks queued for a cloud bot (`origin: "bot"`, `chatMessages.ts`), every bot of the account together. */
  bot_queue_asks: CLOUD_BOT_QUEUE_ASKS_PER_ACCOUNT_DAY,
  /** Event filter checks (`eventWakes.ts`): one per listening computer per delivery of a type its filters name; past it, listeners with filters stay asleep. */
  event_filter_checks: CLOUD_EVENT_WAKE_FILTER_CHECKS_PER_ACCOUNT_DAY,
  /** Texts a person sends their scout, and texts it sends back (`scoutTexts.ts`). */
  scout_texts_in: CLOUD_SCOUT_TEXTS_PER_DAY,
  scout_texts_out: CLOUD_SCOUT_TEXTS_PER_DAY,
  /** Pending setup code verification texts (`scoutTexts.ts`), separate from `scout_texts_in` so a spent day still lets setup finish. */
  scout_texts_verify: 20,
  /** Contact card bursts sent by `scoutTexts.ts` on same-phone updates (3 messages + vCard per send). */
  scout_texts_cards: 5,
  /** Manual repo-snapshot refreshes (`repoSnapshots.ts`) so client-triggered forceRefresh cannot spin up unbounded unbilled forks. */
  repo_snapshot_refresh: 20,
} as const;

export type CloudRequestBucket = keyof typeof REQUESTS_PER_MINUTE | keyof typeof REQUESTS_PER_HOUR | keyof typeof REQUESTS_PER_DAY;

const requestLimitOf = (bucket: CloudRequestBucket): { limit: number; windowMs: number } =>
  bucket in REQUESTS_PER_DAY
    ? { limit: REQUESTS_PER_DAY[bucket as keyof typeof REQUESTS_PER_DAY], windowMs: 24 * 60 * 60_000 }
    : bucket in REQUESTS_PER_HOUR
      ? { limit: REQUESTS_PER_HOUR[bucket as keyof typeof REQUESTS_PER_HOUR], windowMs: 60 * 60_000 }
      : { limit: REQUESTS_PER_MINUTE[bucket as keyof typeof REQUESTS_PER_MINUTE], windowMs: 60_000 };

/**
 * Counts `amount` requests (one by default) against the account's minute,
 * hour or day for `bucket`, in one upsert. True when the count, with these,
 * is within the bucket's limit. One row per account and bucket
 * (`cloud_request_windows`); a new window resets it.
 */
/** Optional hook registered by `analytics.ts` (keeps `store.ts` free of circular imports) to emit 1/user/bucket/hour PostHog telemetry on rate-limit crossings. */
let onRateLimitExceeded: ((env: CloudDb, userId: string, bucket: CloudRequestBucket, now: number) => void) | null = null;
export function registerRateLimitTelemetry(
  handler: (env: CloudDb, userId: string, bucket: CloudRequestBucket, now: number) => void,
): void {
  onRateLimitExceeded = handler;
}

export async function takeRequest(env: CloudDb, userId: string, bucket: CloudRequestBucket, now: number, amount = 1): Promise<boolean> {
  const { limit, windowMs } = requestLimitOf(bucket);
  const add = Math.max(1, Math.floor(amount));
  const windowStart = Math.floor(now / windowMs) * windowMs;
  const row = await env.DB.prepare(`
    insert into cloud_request_windows (user_id, bucket, window_start, count) values (?, ?, ?, ?)
    on conflict (user_id, bucket) do update set
      count = case when cloud_request_windows.window_start = excluded.window_start then cloud_request_windows.count + excluded.count else excluded.count end,
      window_start = excluded.window_start
    returning count
  `).bind(userId, bucket, windowStart, add).first<{ count: number }>();
  const count = row?.count ?? add;
  if (count <= limit) return true;
  // Once a window per bucket, at the first refused request.
  if (count - add < limit + 1) {
    logCloud("cloud.rate_limited", { bucket });
    onRateLimitExceeded?.(env, userId, bucket, now);
  }
  return false;
}

/**
 * Like `takeRequest`, but increments the counter only when admitted so a
 * subsequent `refundRequest` restores the exact slot even when concurrent
 * callers hit the ceiling and are refused.
 */
export async function takeCappedRequest(env: CloudDb, userId: string, bucket: CloudRequestBucket, now: number, amount = 1): Promise<boolean> {
  const { limit, windowMs } = requestLimitOf(bucket);
  const add = Math.max(1, Math.floor(amount));
  if (add > limit) return false;
  const windowStart = Math.floor(now / windowMs) * windowMs;
  const row = await env.DB.prepare(`
    insert into cloud_request_windows (user_id, bucket, window_start, count) values (?1, ?2, ?3, ?4)
    on conflict (user_id, bucket) do update set
      count = case when cloud_request_windows.window_start = excluded.window_start then cloud_request_windows.count + excluded.count else excluded.count end,
      window_start = excluded.window_start
    where cloud_request_windows.window_start <> excluded.window_start
       or cloud_request_windows.count + excluded.count <= ?5
    returning count
  `).bind(userId, bucket, windowStart, add, limit).first<{ count: number }>();
  if (row) return true;
  logCloud("cloud.rate_limited", { bucket });
  onRateLimitExceeded?.(env, userId, bucket, now);
  return false;
}

/** Gives back `amount` requests in the current window when a checked action failed before taking effect. */
export async function refundRequest(env: CloudDb, userId: string, bucket: CloudRequestBucket, now: number, amount = 1): Promise<void> {
  const { windowMs } = requestLimitOf(bucket);
  const sub = Math.max(1, Math.floor(amount));
  const windowStart = Math.floor(now / windowMs) * windowMs;
  await env.DB.prepare(
    "update cloud_request_windows set count = max(0, count - ?) where user_id = ? and bucket = ? and window_start = ?",
  ).bind(sub, userId, bucket, windowStart).run();
}

/** Read-only check for whether the account still has room in `bucket` for the current window. */
export async function hasRequestRoom(env: CloudDb, userId: string, bucket: CloudRequestBucket, now: number): Promise<boolean> {
  const { limit, windowMs } = requestLimitOf(bucket);
  const windowStart = Math.floor(now / windowMs) * windowMs;
  const row = await env.DB.prepare(
    "select count from cloud_request_windows where user_id = ? and bucket = ? and window_start = ?",
  ).bind(userId, bucket, windowStart).first<{ count: number }>();
  return (row?.count ?? 0) < limit;
}

/** One Sentry issue per failure kind and isolate an hour: these repeat each tick while the cause lasts. */
const FAILURE_REPORT_INTERVAL_MS = 60 * 60_000;
const lastFailureReport = new Map<string, number>();

/** A JSON column of a launch row, or `fallback` when it is empty or unreadable (reported). */
export function parseJsonColumn<T>(text: string | null, fallback: T, where: { launchId: string; column: string }): T {
  if (!text) return fallback;
  try {
    return JSON.parse(text) as T;
  } catch (error) {
    reportCloudFailure("cloud.launch_column_unreadable", { ...where, message: error instanceof Error ? error.message : "unknown" });
    return fallback;
  }
}

/** Page size for bounded bulk deletes in D1. */
export const DELETE_PAGE_SIZE = 200;

/**
 * Repeats a paged delete until no rows remain. If a non-empty page deletes
 * nothing and rows still remain on re-read (rather than having been removed
 * concurrently), throws so the caller knows cleanup is incomplete and can retry
 * without silently advancing to dependent deletes.
 */
export async function drainPages<T>(
  fetchPage: (limit: number) => Promise<T[]>,
  deletePage: (rows: T[]) => Promise<number>,
  pageSize = DELETE_PAGE_SIZE,
): Promise<number> {
  let total = 0;
  for (;;) {
    const rows = await fetchPage(pageSize);
    if (!rows.length) return total;
    const deleted = await deletePage(rows);
    total += deleted;
    if (deleted === 0) {
      const remaining = await fetchPage(1);
      if (remaining.length > 0) throw new Error("Paged delete made no progress while rows remained.");
      return total;
    }
    if (rows.length < pageSize) {
      const remaining = await fetchPage(1);
      if (remaining.length === 0) return total;
      if (deleted < rows.length) throw new Error("Paged delete left rows behind on final page.");
    }
  }
}

/** Whether a Sentry report under `key` may go now: once an hour per isolate (`FAILURE_REPORT_INTERVAL_MS`). */
export function admitThrottledReport(key: string, now = Date.now()): boolean {
  if (now - (lastFailureReport.get(key) ?? 0) < FAILURE_REPORT_INTERVAL_MS) return false;
  lastFailureReport.set(key, now);
  return true;
}

/**
 * {@link logCloud} for a failure that's ADE's to fix: the line stays local, the event name reaches Sentry.
 * `area` tags the Sentry issue (`cloud`, `cloud-referrals`, `cloud-free-plan`) so alert rules can pick one.
 * `detail`: text that says why (Resend's refusal), with no account id and no address. It goes in the line and
 * in the Sentry event's extra data, since the Worker keeps only a sample of its log lines.
 */
export function reportCloudFailure(event: string, meta: Record<string, unknown> = {}, area = "cloud", detail?: Record<string, unknown>): void {
  // Cloudflare's own short failure (D1 overloaded, a storage reset): the next
  // tick or request runs it again. A burst fails every sweep of a tick at
  // once, which was one Sentry issue per sweep; now all of them share one
  // issue per kind, so a short burst is one event and an outage that lasts
  // still shows (once an hour per isolate).
  const transient = typeof meta.message === "string" ? cloudflareTransientKindOfText(meta.message) : null;
  logCloud(event, { ...meta, ...detail, ...(transient ? { transient } : {}) });
  const throttleKey = transient ? `cloudflare-transient:${transient}` : event;
  if (!admitThrottledReport(throttleKey)) return;
  if (transient) {
    Sentry.captureMessage(`Cloudflare transient: ${transient}`, {
      level: "warning",
      fingerprint: ["cloudflare-transient", transient],
      tags: { area, transient, failure_event: event },
    });
    return;
  }
  sendCloudFailure(event, meta, area, detail);
}

/**
 * The Sentry event of a failure: its name, plus the closed codes that say
 * which failure it was. `meta` also carries account and instance ids and free
 * text, which stay in the log. Not held to one an hour: for a caller that has
 * its own claim on when to tell.
 */
export function sendCloudFailure(event: string, meta: Record<string, unknown>, area = "cloud", detail?: Record<string, unknown>): void {
  Sentry.captureMessage(event, { level: "warning", fingerprint: [event], tags: { area, ...failureCodeTags(meta) }, ...(detail ? { extra: detail } : {}) });
}

/** Failures within the window that make an outage, and how often one is told. */
const OUTAGE_FAILURES = 5;
const OUTAGE_ALERT_EVERY_MS = 30 * 60_000;

/**
 * For a failure its caller logged and got past (another provider answered, a
 * person was asked to wait): Sentry hears of the outage, not of each blip.
 * `OUTAGE_FAILURES` within `windowMs` send one event, and then none for
 * `OUTAGE_ALERT_EVERY_MS`, counted across isolates under `key`. Never throws.
 */
export async function reportOutage(
  env: CloudDb,
  event: string,
  meta: Record<string, unknown>,
  now: number,
  how: { key: string; windowMs: number; area?: string },
): Promise<void> {
  try {
    const failures = await recentFailures(env, `${how.key}_failures`, now, how.windowMs);
    if (failures < OUTAGE_FAILURES || !(await claimEvery(env, `${how.key}_alert_at`, OUTAGE_ALERT_EVERY_MS, now))) return;
    sendCloudFailure(event, meta, how.area, { failures, windowMinutes: how.windowMs / 60_000 });
  } catch {
    // A count that can't be saved must not hide the outage.
    reportCloudFailure(event, meta, how.area);
  }
}

/**
 * Adds a failure to the times saved under `key`, in one atomic write, and
 * returns how many of the last `OUTAGE_FAILURES` are within `windowMs`.
 */
async function recentFailures(env: CloudDb, key: string, now: number, windowMs: number): Promise<number> {
  const row = await env.DB.prepare(`
    insert into cloud_settings (key, value, updated_at) values (?1, json_array(?2), ?2)
    on conflict (key) do update set updated_at = excluded.updated_at, value = (
      select json_group_array(at) from (
        select value as at from json_each(json_insert(cloud_settings.value, '$[#]', ?2)) where value > ?3 order by value desc limit ?4
      )
    )
    returning json_array_length(value) as failures
  `).bind(key, now, now - windowMs, OUTAGE_FAILURES).first<{ failures: number }>();
  return Number(row?.failures ?? 1);
}

/** Failed ticks in a row before an outage the provider ends by itself reaches Sentry. */
const TRANSIENT_FAILURE_ALERT_TICKS = 3;
/** A streak whose last failed tick is older than this is over: the slowest of these checks runs every ten minutes. */
const FAILURE_STREAK_GAP_MS = 60 * 60_000;

/**
 * One read of the provider in a cron tick, or null when it failed: the failure
 * is reported here, as `event`. An outage (a 5xx, a 429, a timeout) mostly ends
 * by the next tick, so it is only logged until it failed
 * `TRANSIENT_FAILURE_ALERT_TICKS` ticks in a row. Any other failure (a key
 * refused or missing, an answer DAEX can't read) reaches Sentry at once. The
 * streak is a `cloud_settings` row, since each tick may run in a new isolate;
 * a tick that works deletes it, and writes nothing when there is none. Never throws.
 */
export async function readForTick<T>(env: CloudDb, event: string, now: number, read: () => Promise<T>): Promise<T | null> {
  const streakKey = `failure_streak:${event}`;
  let answer: T;
  try {
    answer = await read();
  } catch (error) {
    // The provider's own answer or silence; anything else (a D1 read, a missing key) failed at DAEX.
    const provider = error instanceof CloudProviderError && error.code !== "no_provider_key" ? { status: error.status, provider: "agent37" } : {};
    const meta = {
      code: error instanceof CloudProviderError ? error.code : "unknown",
      ...provider,
      message: error instanceof Error ? error.message.slice(0, 160) : "unknown",
    };
    if (!isTransientProviderError(error)) {
      reportCloudFailure(event, meta);
      return null;
    }
    // A count that can't be saved must not hide the outage.
    const failedTicks = await countInSettings(env, streakKey, now, FAILURE_STREAK_GAP_MS)
      .catch(() => TRANSIENT_FAILURE_ALERT_TICKS);
    if (failedTicks < TRANSIENT_FAILURE_ALERT_TICKS) logCloud(event, { ...meta, failedTicks });
    else reportCloudFailure(event, { ...meta, failedTicks });
    return null;
  }
  await env.DB.prepare("delete from cloud_settings where key = ?").bind(streakKey).run().catch((error: unknown) => {
    logCloud("cloud.failure_streak_end_failed", { failure: event, message: error instanceof Error ? error.message : "unknown" });
  });
  return answer;
}

/**
 * `meta` fields that hold a closed code (`provider_timeout`, `push`, `free`), never an id or a sentence, and the
 * Sentry tag each one sets. What a failure is about is named for itself in the log line (`kind` there is the event,
 * `logCloud`): a Stripe backstop look, a job, an owner alert, an abuse signal or kind, an idle-cleanup email. Each
 * still sets `failure_kind`, the tag Sentry searches and alerts already use.
 */
const FAILURE_CODE_TAGS: ReadonlyArray<readonly [string, string]> = [
  ["code", "failure_code"], ["kind", "failure_kind"], ["step", "failure_step"], ["reason", "failure_reason"],
  ["look", "failure_kind"], ["job", "failure_kind"], ["alert", "failure_kind"], ["signal", "failure_kind"], ["abuse", "failure_kind"], ["emailKind", "failure_kind"],
  ["provider", "provider"], ["component", "component"], ["surface", "surface"],
];
const FAILURE_CODE_VALUE = /^[A-Za-z][A-Za-z0-9_.:-]{0,47}$/;

function failureCodeTags(meta: Record<string, unknown>): Record<string, string> {
  const tags: Record<string, string> = {};
  for (const [key, tag] of FAILURE_CODE_TAGS) {
    const value = meta[key];
    if (typeof value === "string" && FAILURE_CODE_VALUE.test(value)) tags[tag] ??= value;
  }
  return tags;
}

/**
 * Abuse the owner should see: logged, sent to Sentry at error level every
 * time (no hourly throttle: each one is its own event), and saved as a
 * `cloud_abuse_events` row for the account. `detail` holds counts and closed
 * codes, never a secret. Never throws: a failed write is reported and the caller goes on.
 */
export async function reportCloudAbuse(
  env: CloudDb,
  kind: string,
  userId: string | null,
  detail: Record<string, unknown> = {},
  now = Date.now(),
  extraTags?: Record<string, string>,
): Promise<void> {
  logCloud(`cloud.abuse.${kind}`, { userId, ...detail });
  // Only the kind: the account id stays in the log line and the row.
  Sentry.captureMessage(`cloud.abuse.${kind}`, {
    level: "error",
    fingerprint: ["cloud.abuse", kind],
    tags: { area: "cloud-abuse", ...extraTags },
  });
  try {
    await env.DB.prepare("insert into cloud_abuse_events (user_id, kind, detail_json, created_at) values (?, ?, ?, ?)")
      .bind(userId, kind, JSON.stringify(detail), now).run();
  } catch (error) {
    reportCloudFailure("cloud.abuse_event_write_failed", { abuse: kind, message: error instanceof Error ? error.message : "unknown" });
  }
}

/** A reservation with no computer behind it after this long is given up on. */
export const PENDING_TIMEOUT_MS = 15 * 60_000;
/**
 * What the awake cap counts (`AWAKE_COMPUTER_CAP`): awake, on its way there
 * (`waking`, `starting`), or a reservation still being made. One on its way
 * counts only for `PENDING_TIMEOUT_MS` after it started (the tick reads the
 * provider's status meanwhile), so a lost wake never holds a slot. Binds one
 * `?`, that cutoff (`now - PENDING_TIMEOUT_MS`). Shared by the wake and create
 * checks (`routes.ts`) and the timed wakes (`cloudWake.ts`), so they all
 * count the same computers.
 */
export const AWAKE_CAP_COUNT_SQL = "(status in ('running', 'restarting', 'updating') or (status in ('provisioning', 'waking', 'starting') and (case when status = 'provisioning' then created_at else status_changed_at end) > ?))";
const PENDING_PREFIX = "pending:";
export const isPendingId = (id: string): boolean => id.startsWith(PENDING_PREFIX);
export const newPendingId = (): string => `${PENDING_PREFIX}${crypto.randomUUID()}`;

export async function readSetting(env: CloudEnv, key: string): Promise<string | null> {
  const row = await env.DB.prepare("select value from cloud_settings where key = ?").bind(key).first<{ value: string }>();
  return row?.value ?? null;
}

/** A stored time in ms; 0 when it was never written. */
export async function readTimeSetting(env: CloudEnv, key: string): Promise<number> {
  return Number(await readSetting(env, key) ?? 0);
}

export async function writeSetting(env: CloudEnv, key: string, value: string, now: number): Promise<void> {
  await env.DB.prepare(`
    insert into cloud_settings (key, value, updated_at) values (?, ?, ?)
    on conflict (key) do update set value = excluded.value, updated_at = excluded.updated_at
  `).bind(key, value, now).run();
}

/**
 * Counts one more under `key` in one atomic write, so counts from several
 * isolates add up. Returns the count with this one: 1 again once
 * `startOverAfterMs` passed since the last one.
 */
export async function countInSettings(env: CloudDb, key: string, now: number, startOverAfterMs: number): Promise<number> {
  const row = await env.DB.prepare(`
    insert into cloud_settings (key, value, updated_at) values (?1, '1', ?2)
    on conflict (key) do update set
      value = case when cloud_settings.updated_at <= ?3 then '1' else cast(cast(cloud_settings.value as integer) + 1 as text) end,
      updated_at = ?2
    returning value
  `).bind(key, now, now - startOverAfterMs).first<{ value: string }>();
  return Number(row?.value ?? 1);
}

/** Takes `key` for `everyMs`: true for one caller, across isolates, false until that long after it. */
export async function claimEvery(env: CloudDb, key: string, everyMs: number, now: number): Promise<boolean> {
  const claim = await env.DB.prepare(`
    insert into cloud_settings (key, value, updated_at) values (?1, ?2, ?3)
    on conflict (key) do update set value = excluded.value, updated_at = excluded.updated_at where cloud_settings.updated_at <= ?4
  `).bind(key, String(now), now, now - everyMs).run();
  return (claim.meta?.changes ?? 0) === 1;
}

/* ---- Computers ---- */

/** SQL: when the computer `c` was found signed out (`computerSignIn.ts`); null once it checked in after that. */
const SIGNED_OUT_AT_SQL = `(
  select s.signed_out_at from cloud_computer_sign_ins s
  where s.instance_id = c.instance_id and not exists (
    select 1 from machines m where m.user_id = c.user_id and m.machine_key = c.machine_key and m.last_seen_at > s.signed_out_at
  )
)`;

/** When each of these computers (a JSON list of ids) was found signed out. A failed read says none: it never fails its caller. */
async function readSignedOutAt(env: CloudDb, idsJson: string): Promise<Map<string, number | null>> {
  try {
    const rows = await env.DB.prepare(`select c.instance_id, ${SIGNED_OUT_AT_SQL} as signed_out_at from cloud_computers c where c.instance_id in (select value from json_each(?))`)
      .bind(idsJson).all<{ instance_id: string; signed_out_at: number | null }>();
    return new Map((rows.results ?? []).map((row) => [row.instance_id, row.signed_out_at]));
  } catch (error) {
    reportCloudFailure("cloud.signed_out_read_failed", { message: error instanceof Error ? error.message : String(error) });
    return new Map();
  }
}

/**
 * Whether the computer is known to be signed out, read now: a row read without `withBotLinks` doesn't say.
 * A failed read throws: taken as signed in, it would wake the computer for nothing.
 */
export async function isSignedOut(env: CloudDb, instanceId: string): Promise<boolean> {
  const row = await env.DB.prepare(`select ${SIGNED_OUT_AT_SQL} as signed_out_at from cloud_computers c where c.instance_id = ?`)
    .bind(instanceId).first<{ signed_out_at: number | null }>();
  return row?.signed_out_at != null;
}

/**
 * Puts what side tables keep about each computer on its row: its bot (`cloud_bot_computers`, `botComputers.ts`),
 * the chat it is a runner of (`cloud_chat_runners`), a lost sign-in (`cloud_computer_sign_ins`,
 * `computerSignIn.ts`), and why a Mac's start waits (`cloud_macs`, `macWaits.ts`, read only for one that
 * does). One read each. Never as columns of a whole-row read: `cloud_computers` is
 * at 99 columns, and D1 refuses a result past 100 (`too many columns in result set`).
 */
export async function withBotLinks<
  T extends Pick<ComputerRow, "instance_id"> & Partial<Pick<ComputerRow, "user_id" | "lane_id" | "request_id" | "bot_id" | "bot_launched" | "bot_project_origin" | "runner_chat_id" | "runner_lane_id" | "runner_generation" | "runner_busy" | "runner_project_origin" | "signed_out_at" | "upstream" | "mac_state" | "mac_wait">>,
>(
  env: CloudDb,
  rows: T[],
): Promise<T[]> {
  if (rows.length === 0) return rows;
  const idsJson = JSON.stringify([...new Set(rows.map((row) => row.instance_id))]);
  // Skip querying `cloud_upstream_tasks` for rows already hydrated by `parseAccountSnapshot`.
  const upstreamCandidateIds = [...new Set(
    rows
      .filter((row) => row.upstream === undefined)
      .flatMap((row) => [row.lane_id, row.request_id])
      .filter((id): id is string => typeof id === "string" && id.length > 0),
  )];
  const waitingMacs = rows.filter((row) => row.mac_state === "queued" || row.mac_state === "starting");
  const botStmt = env.DB.prepare("select instance_id, bot_id, launched, bot_project_origin from cloud_bot_computers where unlinked_at is null and instance_id in (select value from json_each(?))").bind(idsJson);
  const runnerStmt = env.DB.prepare(`
    select r.instance_id, r.chat_id, r.lane_id, r.generation, r.project_origin,
      not ${runnerNotFencedSql("c")} as busy
    from cloud_chat_runners r join cloud_computers c on c.instance_id = r.instance_id and c.user_id = r.user_id
    where r.instance_id in (select value from json_each(?))
  `).bind(idsJson);
  const signedOutStmt = env.DB.prepare(`select c.instance_id, ${SIGNED_OUT_AT_SQL} as signed_out_at from cloud_computers c where c.instance_id in (select value from json_each(?))`).bind(idsJson);
  const upstreamStmt = upstreamCandidateIds.length > 0
    ? env.DB.prepare("select user_id, launch_id from cloud_upstream_tasks where launch_id in (select value from json_each(?))").bind(JSON.stringify(upstreamCandidateIds))
    : null;
  const macWaitStmt = waitingMacs.length > 0
    ? env.DB.prepare(`
        select computer_id, wait_since, queue_reason, drive_saving_until, queue_expires_at from cloud_macs
        where queue_reason is not null and computer_id in (select value from json_each(?))
      `).bind(JSON.stringify(waitingMacs.map((row) => row.instance_id)))
    : null;

  type BotLinkRow = { instance_id: string; bot_id: string; launched: number; bot_project_origin: string | null };
  type RunnerLinkRow = { instance_id: string; chat_id: string; lane_id: string | null; generation: number | null; busy: number; project_origin: string | null };
  type SignedOutRow = { instance_id: string; signed_out_at: number | null };
  type UpstreamRow = { user_id: string; launch_id: string };
  type MacWaitQueryRow = { computer_id: string; wait_since: number; queue_reason: string; drive_saving_until: number | null; queue_expires_at: number | null };

  let botRows: BotLinkRow[];
  let runnerRows: RunnerLinkRow[];
  let signedOutById: Map<string, number | null>;
  let upstreamRows: UpstreamRow[];
  try {
    // Batch all side-table hydration queries into 1 single D1 RTT (instead of 4-5 separate RPCs).
    const stmts: D1PreparedStatement[] = [botStmt, runnerStmt, signedOutStmt];
    if (upstreamStmt) stmts.push(upstreamStmt);
    if (macWaitStmt) stmts.push(macWaitStmt);
    const batch = await env.DB.batch(stmts);
    let idx = 0;
    botRows = (batch[idx++]?.results ?? []) as BotLinkRow[];
    runnerRows = (batch[idx++]?.results ?? []) as RunnerLinkRow[];
    const signedRows = (batch[idx++]?.results ?? []) as SignedOutRow[];
    signedOutById = new Map(signedRows.map((row) => [row.instance_id, row.signed_out_at]));
    upstreamRows = upstreamStmt ? ((batch[idx++]?.results ?? []) as UpstreamRow[]) : [];
    if (macWaitStmt) {
      const waitRows = (batch[idx++]?.results ?? []) as MacWaitQueryRow[];
      const waitById = new Map(waitRows.map((wait) => [wait.computer_id, wait]));
      for (const row of waitingMacs) {
        const wait = waitById.get(row.instance_id);
        row.mac_wait = wait ? { since: wait.wait_since, reason: wait.queue_reason, savingUntil: wait.drive_saving_until, expiresAt: wait.queue_expires_at } : null;
      }
    }
  } catch (batchError) {
    // Never fan out 4-5× into an overloaded/resetting D1 database; fail fast on transient Cloudflare errors.
    // For deterministic secondary-table or schema errors (e.g. partial-migration tests or `readSignedOutAt`),
    // report any unclassified batch error before falling back to isolated per-table reads.
    if (cloudflareTransientKind(batchError)) {
      throw batchError;
    }
    const batchMessage = batchError instanceof Error ? batchError.message : String(batchError);
    if (!/no such (?:table|column):/i.test(batchMessage)) {
      reportCloudFailure("cloud.bot_links_batch_failed", { message: batchMessage });
    }
    // Partial-migration test harness fallback: tolerate missing optional tables individually.
    const [botRes, runnerRes, signedOutMap, upstreamRes] = await Promise.all([
      botStmt.all<BotLinkRow>(),
      runnerStmt.all<RunnerLinkRow>().catch((error: unknown) => {
        const message = error instanceof Error ? error.message : String(error);
        if (/no such table:\s*cloud_chat_runners/i.test(message)) return { results: [] as RunnerLinkRow[] };
        reportCloudFailure("cloud.runner_links_read_failed", { message });
        throw error;
      }),
      readSignedOutAt(env, idsJson),
      upstreamStmt
        ? upstreamStmt.all<UpstreamRow>().catch((error: unknown) => {
            const message = error instanceof Error ? error.message : String(error);
            if (/no such table:\s*cloud_upstream_tasks/i.test(message)) return { results: [] as UpstreamRow[] };
            reportCloudFailure("cloud.upstream_links_read_failed", { message });
            throw error;
          })
        : Promise.resolve({ results: [] as UpstreamRow[] }),
      withMacWaits(env, rows),
    ]);
    botRows = botRes.results ?? [];
    runnerRows = runnerRes.results ?? [];
    signedOutById = signedOutMap;
    upstreamRows = upstreamRes.results ?? [];
  }
  const botById = new Map(botRows.map((link) => [link.instance_id, link]));
  const runnerById = new Map(runnerRows.map((link) => [link.instance_id, link]));
  const upstreamByKey = new Set(upstreamRows.map((task) => `${task.user_id}:${task.launch_id}`));
  for (const row of rows) {
    const link = botById.get(row.instance_id);
    row.bot_id = link?.bot_id ?? null;
    row.bot_launched = link?.launched === 1;
    row.bot_project_origin = link?.bot_project_origin ?? null;
    const runner = runnerById.get(row.instance_id);
    row.runner_chat_id = runner?.chat_id ?? null;
    row.runner_lane_id = runner?.lane_id ?? null;
    row.runner_busy = runner?.busy === 1;
    row.runner_generation = runner ? (typeof runner.generation === "number" ? runner.generation : 1) : null;
    row.runner_project_origin = runner?.project_origin ?? null;
    row.signed_out_at = signedOutById.get(row.instance_id) ?? null;
    if (row.upstream === undefined && row.user_id) {
      row.upstream = Boolean(
        (row.lane_id && upstreamByKey.has(`${row.user_id}:${row.lane_id}`))
        || (row.request_id && upstreamByKey.has(`${row.user_id}:${row.request_id}`)),
      );
    }
  }
  return rows;
}

/** `withBotLinks` for one row, or none. */
export async function withBotLink<
  T extends Pick<ComputerRow, "instance_id"> & Partial<Pick<ComputerRow, "user_id" | "lane_id" | "request_id" | "bot_id" | "bot_launched" | "bot_project_origin" | "runner_chat_id" | "runner_lane_id" | "runner_generation" | "runner_busy" | "runner_project_origin" | "signed_out_at" | "upstream" | "mac_state" | "mac_wait">>,
>(
  env: CloudDb,
  row: T | null,
): Promise<T | null> {
  if (row) await withBotLinks(env, [row]);
  return row;
}

/** Whether a comma list of `CLOUD_COMPUTER_FEATURES` names the feature. */
export function namesFeature(list: string | null | undefined, feature: string): boolean {
  return (list ?? "").split(",").some((entry) => entry.trim() === feature);
}

export async function ownedComputer(env: CloudEnv, userId: string, instanceId: string): Promise<ComputerRow | null> {
  return await withBotLink(env, await env.DB.prepare("select * from cloud_computers where instance_id = ? and user_id = ? and deleted_at is null")
    .bind(instanceId, userId).first<ComputerRow>());
}

/**
 * Where a saved copy moves from `fromMachineKey` to the person's own machine
 * `toMachineKey` with no ADE Cloud computer asking (a kept lane moved to
 * their computer), or why it may not. Everything is read under the caller's
 * own account, so another account's keys answer `not_found`:
 *
 * - the destination is one of the account's machines (signed in, not
 *   revoked) and no ADE Cloud computer's key (a computer moves a copy with
 *   its `instanceId`);
 * - the source is a deleted ADE Cloud computer's key: no live computer of the
 *   account has it, and a deleted one does. A live computer's copies stay
 *   with it.
 *
 * The match is case-insensitive, and the answer is the key as the account
 * registered it: every later read matches the key exactly, so the move
 * writes that spelling.
 */
export async function ownMachineMoveTarget(
  env: CloudDb,
  userId: string,
  fromMachineKey: string,
  toMachineKey: string,
): Promise<{ ok: true; machineKey: string } | { ok: false; code: "not_found" | "wrong_machine" | "computer_exists"; message: string; status: number }> {
  const [machine, revoked, cloudTarget, source] = await Promise.all([
    env.DB.prepare("select machine_key from machines where user_id = ? and lower(machine_key) = lower(?) limit 1").bind(userId, toMachineKey).first<{ machine_key: string }>(),
    env.DB.prepare("select 1 as n from revoked_machines where user_id = ? and lower(machine_key) = lower(?) limit 1").bind(userId, toMachineKey).first<{ n: number }>(),
    env.DB.prepare("select 1 as n from cloud_computers where user_id = ? and lower(machine_key) = lower(?) limit 1").bind(userId, toMachineKey).first<{ n: number }>(),
    env.DB.prepare(`
      select coalesce(sum(case when deleted_at is null then 1 else 0 end), 0) as live,
        coalesce(sum(case when deleted_at is not null then 1 else 0 end), 0) as gone
      from cloud_computers where user_id = ? and lower(machine_key) = lower(?)
    `).bind(userId, fromMachineKey).first<{ live: number; gone: number }>(),
  ]);
  if (!machine || revoked) return { ok: false, code: "not_found", message: "DAEX doesn't know that machine of yours.", status: 404 };
  if (cloudTarget) return { ok: false, code: "wrong_machine", message: "A DAEX Cloud computer moves a saved copy to itself with its own id.", status: 409 };
  if ((source?.live ?? 0) > 0) return { ok: false, code: "computer_exists", message: "This copy's DAEX Cloud computer still exists: move the chat from it instead.", status: 409 };
  if ((source?.gone ?? 0) === 0) return { ok: false, code: "not_found", message: "That saved copy isn't on a deleted DAEX Cloud computer.", status: 404 };
  return { ok: true, machineKey: machine.machine_key };
}

/** A queued message to a chat that moves to the person's own machine: no computer drains it there, so it ends as failed and keeps its text. */
export const MOVED_TO_OWN_MACHINE_MESSAGE_ERROR = "This chat moved to your computer before DAEX Cloud sent this message. Send it again there.";

/**
 * The queued messages of a moved chat or CLI follow it to `toMachineKey`.
 * To an ADE Cloud computer (`instanceId`), its queue drains them. The
 * person's own machine drains no queue, so a message still queued there
 * ends as failed with `MOVED_TO_OWN_MACHINE_MESSAGE_ERROR` (its text stays,
 * so the person can send it again). A message that rides a launch keeps
 * its launch. `onlyIf`: a condition the move's own batch holds (its claim
 * of the source), so a move that lost re-keys nothing.
 */
export function moveQueuedMessagesStatement(
  env: CloudDb,
  args: { userId: string; fromMachineKey: string; toMachineKey: string; chatId: string; instanceId: string | null; now: number; onlyIf?: { sql: string; binds: Array<string | number> } },
): D1PreparedStatement {
  const { userId, fromMachineKey, toMachineKey, chatId, instanceId, now } = args;
  const onlyIf = args.onlyIf ? ` and ${args.onlyIf.sql}` : "";
  const onlyIfBinds = args.onlyIf?.binds ?? [];
  if (instanceId) {
    return env.DB.prepare(`
      update cloud_chat_messages set machine_key = ?, instance_id = case when via_launch = 0 and state = 'queued' then ? else instance_id end
      where user_id = ? and machine_key = ? and chat_id = ?${onlyIf}
    `).bind(toMachineKey, instanceId, userId, fromMachineKey, chatId, ...onlyIfBinds);
  }
  return env.DB.prepare(`
    update cloud_chat_messages set machine_key = ?,
      state = case when via_launch = 0 and state = 'queued' then 'failed' else state end,
      error = case when via_launch = 0 and state = 'queued' then ? else error end,
      updated_at = case when via_launch = 0 and state = 'queued' then ? else updated_at end
    where user_id = ? and machine_key = ? and chat_id = ?${onlyIf}
  `).bind(toMachineKey, MOVED_TO_OWN_MACHINE_MESSAGE_ERROR, now, userId, fromMachineKey, chatId, ...onlyIfBinds);
}

/** A message still waiting on a computer that was deleted before it brought the chat back. */
const COMPUTER_DELETED_MESSAGE_ERROR = "This computer was deleted before the message was sent. Send it again.";
/** The same for one the computer had claimed: it may have reached the chat there (a chat a move brought, filed under its old address). */
export const COMPUTER_DELETED_CLAIMED_ERROR = "This computer was deleted while the message was being sent. Check the chat, and send it again if it isn't there.";

/** A message the old computer took before a move paused it: it may have reached the chat there, so it is never sent again. */
export const MOVE_CUT_MESSAGE_ERROR = "The move to the new computer started while this message was being sent. Check the chat, and send it again if it isn't there.";

/**
 * A computer move (`moves.ts`) took the lane to `toInstanceId`: the messages
 * still queued for the old computer are the new one's to send. They keep
 * their chat address (machine key and chat id), so every client reads them
 * where it queued them. One the old computer claimed and never finished
 * ends failed (`MOVE_CUT_MESSAGE_ERROR`) with its text. Safe to run again.
 */
export function handOverQueuedMessagesStatements(
  env: CloudDb,
  args: { userId: string; fromInstanceId: string; toInstanceId: string; now: number },
): D1PreparedStatement[] {
  const { userId, fromInstanceId, toInstanceId, now } = args;
  return [
    env.DB.prepare(`
      update cloud_chat_messages set instance_id = ?, updated_at = ?
      where user_id = ? and instance_id = ? and via_launch = 0 and state = 'queued'
    `).bind(toInstanceId, now, userId, fromInstanceId),
    env.DB.prepare(`
      update cloud_chat_messages set state = 'failed', error = ?, updated_at = ?
      where user_id = ? and instance_id = ? and via_launch = 0 and state in ('sending', 'waiting_for_sign_in')
    `).bind(MOVE_CUT_MESSAGE_ERROR, now, userId, fromInstanceId),
  ];
}

export async function listComputers(env: CloudDb, userId: string): Promise<ComputerRow[]> {
  const rows = await env.DB.prepare("select * from cloud_computers where user_id = ? and deleted_at is null")
    .bind(userId).all<ComputerRow>();
  return await withBotLinks(env, rows.results ?? []);
}

/**
 * The computers the person sees (the instance list, the account read): a launch's Mac that waits only for its
 * delete (`deleteLaunchComputer`) is left out, as it is from the limit, and reported with the deleted ids.
 */
export async function listShownComputers(env: CloudDb, userId: string): Promise<ComputerRow[]> {
  return (await listComputers(env, userId)).filter((computer) => computer.mac_delete_after_save_at == null);
}

/**
 * Holds a statement back unless the row still reads what the caller read, so two
 * requests racing a status change (the idle call and a tick or read) charge once.
 */
export type StatusGuard = { sql: string; binds: Array<string | number | null> };

export function statusGuard(computer: Pick<ComputerRow, "instance_id" | "status" | "awake_since">): StatusGuard {
  return computer.awake_since == null
    ? { sql: "exists (select 1 from cloud_computers where instance_id = ? and status = ? and awake_since is null)", binds: [computer.instance_id, computer.status] }
    : { sql: "exists (select 1 from cloud_computers where instance_id = ? and status = ? and awake_since = ?)", binds: [computer.instance_id, computer.status, computer.awake_since] };
}

/**
 * Where a stretch's charge ends. A Mac is billed by the whole minute, as its
 * provider bills ADE: a stretch that closes (a stop, a delete) rounds up to
 * the next minute, and one that only settles part of itself (a restart at a
 * rate change or a period's turn, `partial`) charges the whole minutes so far
 * and leaves the rest open. Every other computer is charged to the ms. One
 * whose delete waits is never charged past that delete's moment, whoever closes
 * the stretch: one that finished its start after it is charged nothing.
 */
export function stretchChargeEnd(computer: Pick<ComputerRow, "awake_since" | "provider" | "mac_delete_after_save_at">, upTo: number, partial: boolean): number {
  const start = computer.awake_since;
  if (start == null || upTo <= start) return upTo;
  if (computer.mac_delete_after_save_at != null) upTo = Math.min(upTo, Math.max(start, computer.mac_delete_after_save_at));
  if (computer.provider !== "nomac") return upTo;
  const minutes = (upTo - start) / 60_000;
  return start + (partial ? Math.floor(minutes) : Math.ceil(minutes)) * 60_000;
}

/** Closes the part of the open stretch up to `upTo` and charges it. Empty when nothing is open. `partial`: see `stretchChargeEnd`. */
export function settleStatements(env: CloudDb, computer: ComputerRow, upTo: number, guard?: StatusGuard, { partial = false }: { partial?: boolean } = {}): D1PreparedStatement[] {
  const start = computer.awake_since;
  if (start == null) return [];
  upTo = stretchChargeEnd(computer, upTo, partial);
  const statements: D1PreparedStatement[] = [];
  let chargedMilli = 0;
  const shape = { type: computer.type, cpu: computer.cpu, memoryGb: computer.memory_gb };
  for (const { day, ms } of splitByUtcDay(start, upTo)) {
    const milli = hoursMilliFor(ms, computer.multiplier_milli);
    chargedMilli += milli;
    // What the provider charges for this stretch, for the owner's daily report.
    const costMicros = computeCostMicrosFor(ms, shape);
    // At the ad price (Pricing v3, `adPrice.ts`): what the discount took off, for the owner's report.
    const adMs = computer.ad_full_milli != null ? ms : 0;
    const adDiscount = computer.ad_full_milli != null ? Math.max(0, hoursMilliFor(ms, computer.ad_full_milli) - milli) : 0;
    // The stretch is stamped with the account's plan as it is now: run on free-plan rules, its cost also counts as free use (the owner's cap).
    statements.push(env.DB.prepare(`
      insert into cloud_computer_days (instance_id, day, user_id, metered_ms, metered_milli, multiplier_milli, cost_micros, ad_ms, ad_discount_milli, free_cost_micros)
      select ?, ?, ?, ?, ?, ?, ?, ?, ?, ${freeShareSql("?", "?")}
      where ${guard ? guard.sql : "1"}
      on conflict (instance_id, day) do update set
        metered_ms = metered_ms + excluded.metered_ms,
        metered_milli = metered_milli + excluded.metered_milli,
        multiplier_milli = excluded.multiplier_milli,
        cost_micros = cost_micros + excluded.cost_micros,
        ad_ms = ad_ms + excluded.ad_ms,
        ad_discount_milli = ad_discount_milli + excluded.ad_discount_milli,
        free_cost_micros = free_cost_micros + excluded.free_cost_micros
    `).bind(computer.instance_id, day, computer.user_id, ms, milli, computer.multiplier_milli, costMicros, adMs, adDiscount, computer.user_id, costMicros, ...(guard?.binds ?? [])));
  }
  statements.push(...spendStatements(env, computer.user_id, "compute", computeCostMicrosFor(upTo - start, shape),
    upTo, computer.instance_id + ":" + start, guard));
  if (chargedMilli > 0) {
    const canBeUpstream = computer.upstream !== false && (Boolean(computer.lane_id) || Boolean(computer.request_id));
    if (canBeUpstream) {
      const guardSql = guard ? ` and ${guard.sql}` : "";
      const guardBinds = guard?.binds ?? [];
      const laneId = computer.lane_id ?? "";
      const requestId = computer.request_id ?? "";
      // Monthly Upstream free credits: check `cloud_upstream_tasks` atomically in SQL so even
      // callers that pass raw `cloud_computers` rows (ad-price transitions, sign-in waits, Macs)
      // never mis-bill covered Upstream work to `used_milli`. When not an Upstream task,
      // `upstreamPoolSql` evaluates to 0 so the full `chargedMilli` goes straight into `used_milli`
      // and `cloud_upstream_credits` is untouched.
      const isUpstreamSql = `exists (select 1 from cloud_upstream_tasks t where t.user_id = cloud_accounts.user_id and t.launch_id in (?, ?))`;
      const poolSql = `case when plan = 'free' and comp_plan is null and (free_refused_at is not null or free_github_hold is not null) then 0 else ${UPSTREAM_INCLUDED_MILLI} end`;
      const upstreamPoolSql = `case when ${isUpstreamSql} then (${poolSql}) else 0 end`;
      statements.push(
        env.DB.prepare(`
          insert or ignore into cloud_upstream_credits (user_id, period_start, used_milli, updated_at)
          select user_id, period_start, 0, ? from cloud_accounts
          where user_id = ? and ${isUpstreamSql}${guardSql}
        `).bind(upTo, computer.user_id, laneId, requestId, ...guardBinds),
        env.DB.prepare(`
          update cloud_accounts
          set used_milli = used_milli + max(0, ? - max(0,
            (${upstreamPoolSql}) - coalesce((select c.used_milli from cloud_upstream_credits c where c.user_id = cloud_accounts.user_id and c.period_start = cloud_accounts.period_start), 0)
          )),
          updated_at = ?
          where user_id = ?${guardSql}
        `).bind(chargedMilli, laneId, requestId, upTo, computer.user_id, ...guardBinds),
        env.DB.prepare(`
          update cloud_upstream_credits
          set overflow_milli = overflow_milli + max(0, ? - max(0, coalesce((select ${poolSql} from cloud_accounts where user_id = ?), 0) - used_milli)),
              used_milli = min(
                coalesce((select ${poolSql} from cloud_accounts where user_id = ?), 0),
                used_milli + ?
              ),
              updated_at = ?
          where user_id = ?
            and period_start = (select period_start from cloud_accounts where user_id = ?)
            and exists (select 1 from cloud_upstream_tasks t where t.user_id = ? and t.launch_id in (?, ?))${guardSql}
        `).bind(chargedMilli, computer.user_id, computer.user_id, chargedMilli, upTo, computer.user_id, computer.user_id, computer.user_id, laneId, requestId, ...guardBinds),
      );
    } else {
      statements.push(env.DB.prepare(`update cloud_accounts set used_milli = used_milli + ?, updated_at = ? where user_id = ?${guard ? ` and ${guard.sql}` : ""}`)
        .bind(chargedMilli, upTo, computer.user_id, ...(guard?.binds ?? [])));
    }
  }
  return statements;
}

/** Charges the open stretch up to `now` and starts a new one there, guarded against a status change since this row was read. */
export function restartStretchStatements(env: CloudEnv, computer: ComputerRow, now: number): D1PreparedStatement[] {
  return restartStretchAtStatements(env, computer, now);
}

/**
 * `restartStretchStatements` at `at` (from the stretch's start up to the
 * caller's now): the time before `at` is charged at the rate the row reads,
 * the new stretch starts at `at`. Pricing v3 restarts at the exact end of a
 * computer's ad window (`adPrice.ts`), so no minute is charged twice or lost.
 */
export function restartStretchAtStatements(env: CloudEnv, computer: ComputerRow, at: number): D1PreparedStatement[] {
  const guard = statusGuard(computer);
  // A Mac's new stretch starts at the last whole minute charged: the part minute goes on at the new rate.
  const restartAt = stretchChargeEnd(computer, at, true);
  const statements = [
    ...settleStatements(env, computer, at, guard, { partial: true }),
    env.DB.prepare(`update cloud_computers set awake_since = ? where instance_id = ? and ${guard.sql}`).bind(restartAt, computer.instance_id, ...guard.binds),
  ];
  computer.awake_since = restartAt;
  return statements;
}

/** Holds while the free window is still the one this row reads: whoever writes its time clears it in the same batch, so nobody writes it twice. */
export function freeWindowGuard(computer: Pick<ComputerRow, "instance_id" | "free_wake_started_at" | "free_wake_until">): StatusGuard {
  return {
    sql: "exists (select 1 from cloud_computers where instance_id = ? and free_wake_started_at = ? and free_wake_until = ?)",
    binds: [computer.instance_id, computer.free_wake_started_at, computer.free_wake_until],
  };
}

/** The free time of a closing stretch (an automatic update's window), so the daily reconcile doesn't charge it. */
export function freeWakeStatements(env: CloudDb, computer: ComputerRow, closedAt: number, guard: StatusGuard): D1PreparedStatement[] {
  if (computer.free_wake_started_at == null || computer.free_wake_until == null) return [];
  const freeEnd = Math.min(closedAt, computer.free_wake_until);
  const window = freeWindowGuard(computer);
  return splitByUtcDay(computer.free_wake_started_at, freeEnd).map(({ day, ms }) =>
    env.DB.prepare(`
      insert into cloud_computer_days (instance_id, day, user_id, free_ms, multiplier_milli)
      select ?, ?, ?, ?, ?
      where ${guard.sql} and ${window.sql}
      on conflict (instance_id, day) do update set free_ms = free_ms + excluded.free_ms
    `).bind(computer.instance_id, day, computer.user_id, ms, computer.multiplier_milli, ...guard.binds, ...window.binds));
}

/** How long a move's new computer may run free at most, from its making: past every wait a move has (`moves.ts`). */
const MOVE_FREE_MAX_MS = 3 * 60 * 60_000;

/**
 * A move charges one computer at a time: its new one runs free from its start
 * until the old one is gone (`endFreeWindow`), as the old one is
 * charged meanwhile. The window is as an update's: the meter waits at its end,
 * and the free time lands in `free_ms`. Null when nothing is metered yet, one
 * is open, or the move ran past `MOVE_FREE_MAX_MS`: the new one is charged
 * again from there. The write holds only while the meter is the one read and
 * the row is still a move's.
 */
export function moveFreeStatement(env: CloudDb, computer: ComputerRow, now: number): D1PreparedStatement | null {
  const start = computer.awake_since;
  const until = computer.created_at + MOVE_FREE_MAX_MS;
  if (start == null || start > now || computer.free_wake_started_at != null || until <= now) return null;
  return env.DB.prepare(`
    update cloud_computers set awake_since = ?, free_wake_started_at = ?, free_wake_until = ?
    where instance_id = ? and awake_since = ? and free_wake_started_at is null and moving_from is not null and deleted_at is null
  `).bind(until, start, until, computer.instance_id, start);
}

/**
 * Ends an open free window now: its time so far is recorded and the meter runs
 * from here. Nothing when none is open. Both writes hold to the window that
 * was read: the daily settle records the earlier days of one and moves its
 * start (`recordPastFreeTime`), and a window cleared after that with its time
 * unwritten would be charged by the reconcile. One that moved is read again.
 */
export async function endFreeWindow(env: CloudDb, computer: ComputerRow, now: number): Promise<void> {
  let read: ComputerRow | null = computer;
  for (let tries = 0; read && tries < 3; tries += 1) {
    if (read.awake_since == null || read.awake_since <= now || read.free_wake_started_at == null) return;
    const guard = statusGuard(read);
    const window = freeWindowGuard(read);
    const results = await env.DB.batch([
      ...freeWakeStatements(env, read, now, guard),
      env.DB.prepare(`update cloud_computers set awake_since = ?, free_wake_started_at = null, free_wake_until = null where instance_id = ? and ${guard.sql} and ${window.sql}`)
        .bind(now, read.instance_id, ...guard.binds, ...window.binds),
    ]);
    if (results.at(-1)?.meta.changes === 1) return;
    read = await env.DB.prepare("select * from cloud_computers where instance_id = ? and deleted_at is null").bind(computer.instance_id).first<ComputerRow>();
  }
  if (read) throw new Error("DAEX Cloud couldn't end this computer's free time.");
}

/** How long an owed delete's free time may run before the meter would start again: never in practice (it is reported long before). */
const DELETE_OWED_FREE_MS = 365 * 86_400_000;

/**
 * A computer whose delete the person asked for but the provider refused (a
 * launch's or an undone move's owed delete, `oweDelete` in owedDeletes.ts): charged up to `at`,
 * the delete's moment, then free until its delete closes it, as an update's
 * window is. A free window it already held (a sign-in wait) stays free. The
 * free time lands in `free_ms` at the close, so the stretch, the day rows and
 * the reconcile agree. Empty when nothing is metered: a stretch one still
 * starting opens later charges nothing (`stretchChargeEnd`).
 */
export function deleteOwedMeterStatements(env: CloudDb, computer: ComputerRow, at: number): D1PreparedStatement[] {
  if (computer.awake_since == null) return [];
  const until = at + DELETE_OWED_FREE_MS;
  const guard = statusGuard(computer);
  const statements = [
    ...settleStatements(env, computer, at, guard),
    ...freeWakeStatements(env, computer, at, guard),
    // Last: the writes above read the row through the guard.
    env.DB.prepare(`update cloud_computers set awake_since = ?, free_wake_started_at = ?, free_wake_until = ? where instance_id = ? and ${guard.sql}`)
      .bind(until, at, until, computer.instance_id, ...guard.binds),
  ];
  computer.awake_since = until;
  computer.free_wake_started_at = at;
  computer.free_wake_until = until;
  return statements;
}

/** What the computer's open stretch has used up to `now`, in milli (0 while nothing is open). */
export function liveMilli(computer: Pick<ComputerRow, "awake_since" | "multiplier_milli" | "provider" | "mac_delete_after_save_at">, now: number): number {
  // A running Mac counts its minute so far as whole, as its stop will charge it.
  return computer.awake_since == null ? 0 : hoursMilliFor(stretchChargeEnd(computer, now, false) - computer.awake_since, computer.multiplier_milli);
}

/** The power action a status change reads as, or null when it is not one. */
function powerAction(previous: string, next: string): "wake" | "sleep" | "stop" | "start" | "starting" | null {
  if (next === "sleeping") return "sleep";
  if (next === "stopped") return "stop";
  // A start that is on its way (a Mac in its provider's line or held by DAEX) is logged when it is asked, with who
  // asked; its `start` (the one the counts and the idle clock read) comes when it runs.
  if (next === "starting" && isRestingStatus(previous)) return "starting";
  if (isMeteredStatus(next) && !isMeteredStatus(previous)) {
    return previous === "sleeping" || previous === "waking" ? "wake" : "start";
  }
  return null;
}

/** Sanitize optional wake attribution fields (`surface:reason:action`) for `cloud_power_log.wake_detail`. */
export function sanitizeWakeDetail(input: { surface?: unknown; reason?: unknown; action?: unknown }): string | null {
  const clean = (value: unknown, max: number): string =>
    typeof value === "string" ? value.trim().replace(/[^a-zA-Z0-9._-]/g, "").slice(0, max) : "";
  const surface = clean(input.surface, 20);
  const reason = clean(input.reason, 32);
  const action = clean(input.action, 64);
  if (!surface && !reason && !action) return null;
  return [surface || "unknown", reason || "unspecified", ...(action ? [action] : [])].join(":").slice(0, 120);
}

/** Backoff schedule for repeated zero-work wake→idle cycles (15m, 30m, 60m). */
const ZERO_WORK_WAKE_GUARD_THRESHOLD = 3;
const ZERO_WORK_WAKE_GUARD_BASE_MS = 15 * 60_000;

export function powerLogStatement(
  env: CloudEnv,
  computer: Pick<ComputerRow, "instance_id" | "user_id">,
  action: string,
  reason: string,
  now: number,
  wakeDetail: string | null = null,
): D1PreparedStatement {
  return env.DB.prepare("insert into cloud_power_log (instance_id, user_id, action, reason, created_at, wake_detail) values (?, ?, ?, ?, ?, ?)")
    .bind(computer.instance_id, computer.user_id, action, reason, now, wakeDetail);
}

/**
 * The new status for a computer: settles time on change, opens or closes its
 * stretch, logs the power change, and updates `computer` in place so the rest
 * of a tick sees it. Writes nothing when the status didn't change.
 */
/** As long as the idle cleanup's claim holds (`CLAIM_STALE_MS` in idleCleanup.ts): a claim older than this died with its request. */
export const SAVED_DELETE_CLAIM_STALE_MS = 20 * 60_000;

/**
 * A wake's side of the delete claim (`claimComputerDelete`, the idle cleanup's
 * `claimDelete`): one conditional write, read fresh in D1, that holds only
 * while no delete claims the row or is owed, and that clears the backups it rested with,
 * which every delete claim needs. Of a wake and a delete claim at once,
 * exactly one write passes: a claim first refuses the wake here, and a wake
 * first makes the claim fail. It clears the report too, as a wake's status
 * write does, so a Sleep that saved before this wake can't mark the computer
 * resting with that report after it (`markRestedWithBackups` needs the
 * report). False when a delete holds the computer. A start that then fails
 * leaves the computer resting not saved; its next sleep saves it. Every
 * path that starts a resting computer takes it first: a person's wake, an
 * event wake, a resize, a free's and a move's wake (`frees.ts`, `moves.ts`).
 */
/** Short grace push applied to `idle_deletes_at` by `takeFromDeletes` so an in-flight wake cannot be raced by idle cleanup before the provider start lands, without restarting `last_awake_at` or leaving `idle_claimed_at` set. */
const TAKE_FROM_DELETES_HOLD_MS = 2 * 60_000;

export async function takeFromDeletes(env: CloudEnv, instanceId: string, now: number): Promise<boolean> {
  // Clearing `idle_claimed_at` aborts any in-flight `claimSave` before `claimDelete`, and pushing an already-set
  // `idle_deletes_at` forward by 2 minutes prevents a concurrent idle tick from claiming a Free hard-delete while
  // the provider start is in flight — without mutating `last_awake_at` if the start fails.
  const holdUntil = now + TAKE_FROM_DELETES_HOLD_MS;
  const taken = await env.DB.prepare(`
    update cloud_computers set backup_rest_at = null, backup_report_state = null, backup_report_id = null,
      idle_claimed_at = null,
      idle_deletes_at = case when idle_deletes_at is not null then max(idle_deletes_at, ?) else null end
    where instance_id = ? and deleted_at is null and mac_delete_after_save_at is null and (idle_deleting_at is null or idle_deleting_at < ?)
  `).bind(holdUntil, instanceId, now - SAVED_DELETE_CLAIM_STALE_MS).run();
  return (taken.meta?.changes ?? 0) === 1;
}

/**
 * The account's machine row for a cloud computer that just named its account
 * key takes the computer's name, unless a name was set on it already (the
 * person's, or a move's or copy's). A computer the server made (a launch from
 * the phone or the web) otherwise lists under its instance id: its ADE names
 * its row for its host, and only the desktop renamed it after the sign-in.
 */
export function nameMachineAfterComputerStatement(env: CloudEnv, computer: Pick<ComputerRow, "user_id" | "name">, machineKey: string): D1PreparedStatement | null {
  const name = computer.name?.trim();
  if (!name) return null;
  return env.DB.prepare("update machines set custom_name = ? where user_id = ? and machine_key = ? and custom_name is null").bind(name, computer.user_id, machineKey);
}

/**
 * The writes of a status change, read from `computer` as it was read. `onlyIf`: a condition every write also
 * needs, checked in the same batch (a Mac's webhook start counts only where its own guarded move landed).
 */
export function statusChangeStatements(
  env: CloudEnv,
  computer: ComputerRow,
  status: string,
  now: number,
  reason: string,
  onlyIf?: StatusGuard,
  wakeDetail: string | null = null,
): D1PreparedStatement[] {
  if (computer.status === status) return [];
  const statements: D1PreparedStatement[] = [];
  const previous = computer.status;
  // Read before the row changes below: every statement here needs the row as it was read.
  const read = statusGuard(computer);
  const guard: StatusGuard = onlyIf ? { sql: `${read.sql} and ${onlyIf.sql}`, binds: [...read.binds, ...onlyIf.binds] } : read;
  const also = onlyIf ? ` and ${onlyIf.sql}` : "";
  const alsoBinds = onlyIf?.binds ?? [];
  const wasMetered = computer.awake_since != null;
  const nextMetered = isMeteredStatus(status);
  if (wasMetered && !nextMetered) {
    statements.push(...settleStatements(env, computer, now, guard), ...freeWakeStatements(env, computer, now, guard));
    // Pricing v3 (`adPrice.ts`): the full-price work its brain reported, and an outside agent's
    // message, end with the stretch awake.
    statements.push(env.DB.prepare(`update cloud_ad_targets set full_work = '[]', full_work_at = ?, outside_at = null, outside_busy_at = null, updated_at = ? where target = ? and (coalesce(full_work, '[]') <> '[]' or outside_at is not null)${also}`)
      .bind(now, now, computer.instance_id, ...alsoBinds));
    // A free wake that didn't count as use (an automatic update's window) leaves
    // `last_awake_at` before its start; closing it keeps the 30-day delete clock where it was.
    const freeWakeNotUse = computer.free_wake_started_at != null
      && (computer.last_awake_at == null || computer.last_awake_at < computer.free_wake_started_at);
    computer.awake_since = null;
    computer.free_wake_started_at = null;
    computer.free_wake_until = null;
    if (!freeWakeNotUse) computer.last_awake_at = now;
    // Track repeated zero-work wake→idle/hung/unseen cycles (both Linux and Mac) in `cloud_wake_guards` against
    // `guard_active_at` (genuine server-observed activity, never `POST /disk-usage` from older brains).
    if (!freeWakeNotUse && (reason === "idle_request" || reason === "hung_backstop" || reason === "no_check_in")) {
      const didWorkExpr = "g.guard_active_at is not null and (g.zero_work_wake_active_at is null or g.guard_active_at > g.zero_work_wake_active_at)";
      statements.push(env.DB.prepare(`
        insert into cloud_wake_guards (instance_id, zero_work_wake_streak, zero_work_wake_active_at, active_work_at, pending_wake_detail, wake_guard_until, updated_at)
        select c.instance_id,
          case when ${didWorkExpr} then 0 else coalesce(g.zero_work_wake_streak, 0) + 1 end,
          null,
          null,
          null,
          case when ${didWorkExpr} then null
            when coalesce(g.zero_work_wake_streak, 0) + 1 >= ${ZERO_WORK_WAKE_GUARD_THRESHOLD} then ? + (${ZERO_WORK_WAKE_GUARD_BASE_MS} * case
              when coalesce(g.zero_work_wake_streak, 0) + 1 = ${ZERO_WORK_WAKE_GUARD_THRESHOLD} then 1
              when coalesce(g.zero_work_wake_streak, 0) + 1 = ${ZERO_WORK_WAKE_GUARD_THRESHOLD + 1} then 2
              else 4 end)
            else g.wake_guard_until end,
          ?
        from cloud_computers c left join cloud_wake_guards g on g.instance_id = c.instance_id
        where c.instance_id = ? and ${guard.sql}
        on conflict (instance_id) do update set
          zero_work_wake_streak = excluded.zero_work_wake_streak,
          zero_work_wake_active_at = null,
          active_work_at = null,
          pending_wake_detail = null,
          wake_guard_until = excluded.wake_guard_until,
          updated_at = excluded.updated_at
      `).bind(now, now, computer.instance_id, ...guard.binds));
    } else {
      statements.push(env.DB.prepare(`
        update cloud_wake_guards set zero_work_wake_active_at = null, active_work_at = null, pending_wake_detail = null, updated_at = ?
        where instance_id = ? and (zero_work_wake_active_at is not null or active_work_at is not null or pending_wake_detail is not null) and exists (select 1 from cloud_computers where ${guard.sql})
      `).bind(now, computer.instance_id, ...guard.binds));
    }
  } else if (!isRestingStatus(previous) && isRestingStatus(status)) {
    // Failed start (`starting`/`waking` -> `stopped`/`sleeping`): clear any wake-start baseline and pending wake detail.
    statements.push(env.DB.prepare(`
      update cloud_wake_guards set zero_work_wake_active_at = null, active_work_at = null, pending_wake_detail = null, updated_at = ?
      where instance_id = ? and (zero_work_wake_active_at is not null or active_work_at is not null or pending_wake_detail is not null) and exists (select 1 from cloud_computers where ${guard.sql})
    `).bind(now, computer.instance_id, ...guard.binds));
  } else if (!wasMetered && nextMetered) {
    computer.awake_since = now;
    computer.last_awake_at = now;
    computer.delete_warned_7d_at = null;
    computer.delete_warned_1d_at = null;
    // Awake, its lanes can change: the backups it rested with are not current any more.
    statements.push(clearBackupRestStatement(env, computer.instance_id, onlyIf));
    // On Free only a person's use restarts the idle clock, not a timer's wake (`timerIdle.ts`).
    statements.push(...wakeSeenStatements(env, computer.instance_id, reason, now, guard));
  }
  computer.status = status;
  computer.status_changed_at = now;
  computer.cold_storage = 0;
  const action = powerAction(previous, status);
  if (action) {
    const isWakeAction = action === "wake" || action === "start" || action === "starting";
    if (isWakeAction) {
      statements.push(env.DB.prepare(`
        insert into cloud_power_log (instance_id, user_id, action, reason, created_at, wake_detail)
        select ?, ?, ?, ?, ?, coalesce(?, (select pending_wake_detail from cloud_wake_guards where instance_id = ?))
        where ${guard.sql}
      `).bind(computer.instance_id, computer.user_id, action, reason, now, wakeDetail, computer.instance_id, ...guard.binds));
    } else {
      statements.push(env.DB.prepare(`insert into cloud_power_log (instance_id, user_id, action, reason, created_at, wake_detail) select ?, ?, ?, ?, ?, ? where ${guard.sql}`)
        .bind(computer.instance_id, computer.user_id, action, reason, now, wakeDetail, ...guard.binds));
    }
  }
  const leavingRest = isRestingStatus(previous) && !isRestingStatus(status);
  const loggedWakeAction = Boolean(action && (action === "wake" || action === "start" || action === "starting"));
  if (leavingRest) {
    // Snapshot `guard_active_at` at wake start (including `stopped -> starting` for Macs and `sleeping -> waking` for Linux)
    // so genuine work reported during boot advances `guard_active_at > zero_work_wake_active_at` and is never counted as zero-work.
    // Only clear `pending_wake_detail` if a wake power-log action actually consumed it (`sleeping -> waking` has `action = null`).
    statements.push(wakeGuardBaselineStatement(env, computer.instance_id, now, guard, false, loggedWakeAction));
  } else if (!wasMetered && nextMetered) {
    // Preserve an earlier wake-start baseline if already snapshotted; otherwise initialize from `guard_active_at`.
    statements.push(wakeGuardBaselineStatement(env, computer.instance_id, now, guard, true, loggedWakeAction));
  }
  // Last: the writes above read this row through the guard.
  statements.push(env.DB.prepare(`
    update cloud_computers set status = ?, status_changed_at = ?, awake_since = ?, last_awake_at = ?,
      cold_storage = 0, free_wake_started_at = ?, free_wake_until = ?, delete_warned_7d_at = ?, delete_warned_1d_at = ?
    where instance_id = ? and status = ?${also}
  `).bind(
    status, now, computer.awake_since, computer.last_awake_at,
    computer.free_wake_started_at, computer.free_wake_until, computer.delete_warned_7d_at, computer.delete_warned_1d_at,
    computer.instance_id, previous, ...alsoBinds,
  ));
  return statements;
}

/**
 * Snapshots `guard_active_at` onto `cloud_wake_guards.zero_work_wake_active_at`
 * when a computer wakes (or enters a wake-triggered update), and clears any
 * consumed `pending_wake_detail`. When `preserveExisting` is true, an earlier
 * wake-start baseline (e.g. from `starting`/`waking`) is kept intact.
 */
export function wakeGuardBaselineStatement(
  env: CloudDb,
  instanceId: string,
  now: number,
  guard?: StatusGuard,
  preserveExisting = false,
  clearPendingDetail = true,
): D1PreparedStatement {
  const baselineExpr = preserveExisting ? "coalesce(g.zero_work_wake_active_at, g.guard_active_at)" : "g.guard_active_at";
  const where = guard ? `where c.instance_id = ? and ${guard.sql}` : "where c.instance_id = ?";
  return env.DB.prepare(`
    insert into cloud_wake_guards (instance_id, zero_work_wake_active_at, pending_wake_detail, updated_at)
    select c.instance_id, ${baselineExpr}, ${clearPendingDetail ? "null" : "g.pending_wake_detail"}, ?
    from cloud_computers c left join cloud_wake_guards g on g.instance_id = c.instance_id
    ${where}
    on conflict (instance_id) do update set
      zero_work_wake_active_at = excluded.zero_work_wake_active_at,
      pending_wake_detail = ${clearPendingDetail ? "null" : "cloud_wake_guards.pending_wake_detail"},
      updated_at = excluded.updated_at
  `).bind(now, instanceId, ...(guard?.binds ?? []));
}

/**
 * A computer that wakes may change its lanes, so the backup report it rested
 * with is no longer current (`laneBackups.ts`). Every path that starts a
 * computer runs this with its status write.
 */
export function clearBackupRestStatement(env: CloudDb, instanceId: string, onlyIf?: StatusGuard): D1PreparedStatement {
  return env.DB.prepare(`update cloud_computers set backup_rest_at = null, backup_report_state = null, backup_report_id = null where instance_id = ?${onlyIf ? ` and ${onlyIf.sql}` : ""}`)
    .bind(instanceId, ...(onlyIf?.binds ?? []));
}

export function deleteLogStatement(
  env: CloudDb,
  computer: Pick<ComputerRow, "instance_id" | "user_id">,
  args: { who: string | null; reason: string; events: unknown[] | null },
  now: number,
): D1PreparedStatement {
  const events = args.events ? JSON.stringify(args.events.slice(-500)) : null;
  // Once per computer: a second close of a closed row (the tick's gone check racing a delete) logs nothing.
  return env.DB.prepare(`
    insert into cloud_delete_log (instance_id, user_id, who, reason, events_json, created_at)
    select ?, ?, ?, ?, ?, ? where exists (select 1 from cloud_computers where instance_id = ? and deleted_at is null)
  `).bind(computer.instance_id, computer.user_id, args.who, args.reason, events, now, computer.instance_id);
}

/** A launch whose computer was deleted before it finished: it ends with this error, and Retry makes a new computer. */
export const LAUNCH_COMPUTER_DELETED = "This launch's DAEX Cloud computer was deleted before it finished. Retry makes a new one.";
/** The same ending as rows saved before the rename hold it; compare stored errors with both. */
export const LEGACY_LAUNCH_COMPUTER_DELETED = "This launch's ADE Cloud computer was deleted before it finished. Retry makes a new one.";
/** The note of a `cancelled` launch that ended with its computer, with nothing for a person to do: its agent had started, or the person deleted the lane. */
export const LAUNCH_ENDED_WITH_COMPUTER = "This launch ended when its computer was deleted.";

/** The person deleted the lane or its project, or archived the lane. Not a move, a freed lane, a cleanup, or a computer that its provider lost. */
export const deletedByPerson = (by: Pick<DeleteArgs, "reason"> | undefined): boolean => by?.reason === "user" || by?.reason === "project_delete" || by?.reason === "lane_archived";

/**
 * A deleted computer's unfinished launch ends too, or the web and phone list it as running for good.
 * A chat or lane launch is `cancelled`, which every app takes quietly, when its agent had started (a setup step still
 * in the background fails nothing) or when the person deleted or archived the lane, also one that had failed. Any other one failed.
 * "Started" is the agent stage's own end: a stored session id comes before the first message goes out.
 * Not a Retry in flight ('retrying'): that launch is getting a new computer.
 */
export function endLaunchOfComputerStatement(env: CloudDb, instanceId: string, now: number, by?: DeleteArgs): D1PreparedStatement {
  const quiet = `(coalesce(kind, '') not in ('machine', 'bot', 'runner') and (?1 = 1 or exists (
    select 1 from json_each(case when json_valid(stages_json) then stages_json else '[]' end)
    where json_extract(value, '$.id') = '${LAUNCH_AGENT_STAGE}' and json_extract(value, '$.status') in ('done', 'warning'))))`;
  return env.DB.prepare(`
    update cloud_launches set state = iif(${quiet}, 'cancelled', 'failed'), error = iif(${quiet}, ?2, ?3),
      approval_url = iif(${quiet}, null, approval_url), sign_in_json = iif(${quiet}, null, sign_in_json), updated_at = ?4
    where instance_id = ?5 and (state in ('making', 'joining', 'needs_approval', 'joined', 'waiting_for_sign_in', 'running')
      or (state = 'failed' and ?1 = 1 and ${quiet}))
  `).bind(deletedByPerson(by) ? 1 : 0, LAUNCH_ENDED_WITH_COMPUTER, LAUNCH_COMPUTER_DELETED, now, instanceId);
}

/** Settles an open stretch and marks the computer deleted, for after the provider's delete. */
export function markDeletedStatements(env: CloudDb, computer: ComputerRow, now: number, by?: DeleteArgs): D1PreparedStatement[] {
  // Guarded: two deletes of one computer charge its last stretch once. A free
  // window it held (an update's, a launch's sign-in wait) goes into `free_ms`,
  // so the daily reconcile doesn't charge it back.
  const guard = statusGuard(computer);
  const statements = [...settleStatements(env, computer, now, guard), ...freeWakeStatements(env, computer, now, guard)];
  computer.awake_since = null;
  computer.free_wake_started_at = null;
  computer.free_wake_until = null;
  computer.deleted_at = now;
  // The disk breakdown, the lane's work (branch names, pull request state), the lane's facts, a bot's project note, the
  // ignored file names and the backup report (lane names) go with the computer.
  statements.push(env.DB.prepare(`
    update cloud_computers set deleted_at = coalesce(deleted_at, ?), awake_since = null, free_wake_started_at = null, free_wake_until = null, status = 'deleted', status_changed_at = ?, disk_usage_json = null, lane_work_json = null,
      lane_id = null, lane_name = null, lane_project_origin = null, lane_branch = null, lane_keep_reason = null,
      idle_held_reason = null, ignored_files_json = null,
      backup_report_id = null, backup_report_state = null, backup_report_at = null, backup_problems_json = null, backup_rest_at = null
    where instance_id = ?
  `).bind(now, now, computer.instance_id));
  statements.push(env.DB.prepare("update cloud_bot_computers set bot_project_origin = null where instance_id = ?").bind(computer.instance_id));
  statements.push(env.DB.prepare("update cloud_chat_runners set project_origin = null where instance_id = ?").bind(computer.instance_id));
  statements.push(env.DB.prepare("delete from cloud_macs where computer_id = ?").bind(computer.instance_id));
  statements.push(endLaunchOfComputerStatement(env, computer.instance_id, now, by));
  return statements;
}

/**
 * A delete's power log rows: `delete` once the computer is gone, and
 * `delete_failed` for each try the provider refused. A provider's expected
 * "not yet" (`try_again`: a Mac whose drive still saves) is no failure: it
 * writes one `delete_waiting` when the wait starts, and nothing more until the
 * delete, a real failure or a start or wake.
 */
export const DELETE_POWER_ACTION = "delete";
/** `cloud_power_log`: a resize ended with no answer from the provider, which may still do it. `created_at` is its claim (`disk_reserved_at`). */
export const RESIZE_UNANSWERED_ACTION = "resize_unanswered";
export const DELETE_FAILED_POWER_ACTION = "delete_failed";
export const DELETE_WAITING_POWER_ACTION = "delete_waiting";

/** The power row for a refused delete try: each failure, but a wait only when it starts. */
function refusedDeleteStatement(env: CloudDb, computer: Pick<ComputerRow, "instance_id" | "user_id">, error: unknown, reason: string, now: number): D1PreparedStatement {
  if (!(error instanceof CloudProviderError && error.code === TRY_AGAIN_CODE)) {
    return env.DB.prepare("insert into cloud_power_log (instance_id, user_id, action, reason, created_at) values (?, ?, ?, ?, ?)")
      .bind(computer.instance_id, computer.user_id, DELETE_FAILED_POWER_ACTION, reason, now);
  }
  return env.DB.prepare(`
    insert into cloud_power_log (instance_id, user_id, action, reason, created_at)
    select ?1, ?2, '${DELETE_WAITING_POWER_ACTION}', ?3, ?4
    where coalesce((
      select action from cloud_power_log where instance_id = ?1 and action in ('${DELETE_WAITING_POWER_ACTION}', '${DELETE_FAILED_POWER_ACTION}', 'start', 'wake')
      order by id desc limit 1
    ), '') <> '${DELETE_WAITING_POWER_ACTION}'
  `).bind(computer.instance_id, computer.user_id, reason, now);
}

/**
 * Who deleted a computer and why. `reason` is the delete log's (and what a
 * kept lane reads); `powerReason`, when given, is the power log's finer one
 * (the idle cleanup's day).
 */
export type DeleteArgs = { who: string | null; reason: string; powerReason?: string };

/** Whether the `cloud_jobs` row `job` is a server's move to the `cloud_computers` row `target`, which it names only once it adopted it. */
export const serverMoveToSql = (job: string, target: string): string =>
  `${job}.user_id = ${target}.user_id and ${job}.kind = 'move' and (${job}.target_instance_id = ${target}.instance_id or ${job}.target_launch_id = ${target}.request_id)`;

/**
 * The live computers that took the place of computer `?2` of account `?1`, through every size change since
 * (`cloud_computer_moves`). A chat with work there after `moved_at` never went along. `first_id`: the first of them.
 */
const REPLACED_BY_SQL = `(
  with recursive took(instance_id, moved_at, first_id) as (
    select target_instance_id, created_at, target_instance_id from cloud_computer_moves where user_id = ?1 and source_instance_id = ?2
    union
    select m.target_instance_id, min(m.created_at, took.moved_at), took.first_id from took
    join cloud_computer_moves m on m.source_instance_id = took.instance_id and m.user_id = ?1
  )
  select t.instance_id, t.machine_key, t.created_at, took.moved_at, took.first_id from took join cloud_computers t on t.instance_id = took.instance_id
  where t.user_id = ?1 and t.deleted_at is null and t.mac_delete_after_save_at is null
)`;

/** When a live computer took this one's place in a size change, if any did: it has the chats at rest by then, and may have saved none of them yet. */
export async function replacedAt(env: CloudDb, computer: Pick<ComputerRow, "user_id" | "instance_id">): Promise<number | null> {
  return (await env.DB.prepare(`select max(moved_at) as at from ${REPLACED_BY_SQL}`)
    .bind(computer.user_id, computer.instance_id).first<{ at: number | null }>())?.at ?? null;
}

const EDIT_WORDS = ["pinned", "snoozed_until", "settled_at"];
const EDIT_DELETED_WITH = ["deleted_with", "other_project", "undo_with"];

/**
 * Puts the edits that `from` reads (`cloud_session_edits e …`) under the machine key `to`, together with what already
 * waits there for the same session: of each word the newer one stands, and a delete stands (an undo leaves none
 * waiting, `takeBackDelete`), as a delete of its own when either is, and read when either was. Sealed words can't be read here: both stay, the
 * newer first (`openEditText`). The time moves on, so a computer that read the row before does not end what came in since.
 */
export const handOverEditsSql = (to: string, from: string): string => {
  const columns = ["title_sealed", ...EDIT_WORDS, ...EDIT_DELETED_WITH, "taken_at", "deleted_at", "updated_at"];
  const newer = "excluded.updated_at > updated_at";
  return `
    insert into cloud_session_edits (user_id, machine_key, session_id, ${columns.join(", ")})
    select e.user_id, ${to}, e.session_id, ${columns.map((name) => `e.${name}`).join(", ")} from ${from}
    on conflict (user_id, machine_key, session_id) do update set
      title_sealed = case when title_sealed is null or excluded.title_sealed is null then coalesce(title_sealed, excluded.title_sealed)
        when ${newer} then excluded.title_sealed || char(10) || title_sealed else title_sealed || char(10) || excluded.title_sealed end,
      ${EDIT_WORDS.map((name) => `${name} = case when ${newer} then coalesce(excluded.${name}, ${name}) else coalesce(${name}, excluded.${name}) end`).join(",\n      ")},
      ${EDIT_DELETED_WITH.map((name) => `${name} = case when deleted_at is null or (excluded.deleted_at is not null and excluded.deleted_with is null) then excluded.${name} else ${name} end`).join(",\n      ")},
      taken_at = case when deleted_at is null then excluded.taken_at when excluded.deleted_at is null then taken_at else coalesce(taken_at, excluded.taken_at) end,
      deleted_at = coalesce(deleted_at, excluded.deleted_at),
      updated_at = max(updated_at + 1, excluded.updated_at)`;
};

/** Whether the computer `id` got the deletes of the row `e` already (`cloud_session_edits.handed_to`, an id a line). */
export const handedToSql = (id: string): string => `instr(char(10) || coalesce(e.handed_to, '') || char(10), char(10) || ${id} || char(10)) > 0`;

/**
 * Whether the saved copy `k` of a session has work from after its lane moved on at `movedAt`. The old computer stayed, and
 * the session with it: that one never went along, so its copy says nothing of the one on the new computer.
 */
export const workedSinceMoveSql = (movedAt: string): string => `k.last_activity_at > ${movedAt}`;

/**
 * What clients did to the sessions of a computer that closes, and it never read, is the one's to do that took its
 * place, and a delete can still be taken back there. By the link, as a change that ended with both computers has no
 * mark left; a session with later work here never went along, nor did what was deleted with it. What it got while this
 * one went on (`handed_to`) does not go again: it can be done and taken back there by now.
 */
function handOverEditsStatements(env: CloudDb, computer: Pick<ComputerRow, "user_id" | "instance_id" | "machine_key">): D1PreparedStatement[] {
  if (!computer.machine_key) return [];
  const taker = `(select machine_key, moved_at, first_id from ${REPLACED_BY_SQL} where machine_key is not null order by moved_at desc, created_at desc limit 1) m`;
  const laterWork = (table: string, id: string) => `exists (select 1 from ${table} k where k.user_id = ?1 and k.machine_key = ?3
    and k.${id} = coalesce(e.deleted_with, e.session_id) and ${workedSinceMoveSql("m.moved_at")})`;
  // The same key on both: they are under it already.
  const wentAlong = `m.machine_key <> ?3 and not ${laterWork("cloud_chat_copies", "chat_id")} and not ${laterWork("cloud_session_copies", "session_id")}`;
  return [
    handOverEditsSql("m.machine_key", `cloud_session_edits e join ${taker} where e.user_id = ?1 and e.machine_key = ?3 and not ${handedToSql("m.first_id")} and ${wentAlong}`),
    `delete from cloud_session_edits as e where e.user_id = ?1 and e.machine_key = ?3 and exists (select 1 from ${taker} where ${wentAlong})`,
  ].map((sql) => env.DB.prepare(sql).bind(computer.user_id, computer.instance_id, computer.machine_key));
}

/**
 * The log entry and the closed row for a computer that's gone. A row marked to
 * keep its lane (`lane_keep_reason`, set just before the delete) writes the
 * lane's row in the same batch, read from the row as stored, so a close after a
 * crash (the tick finding the computer gone) keeps it too. An account being
 * deleted keeps nothing.
 */
export function closedComputerStatements(
  env: CloudDb,
  computer: ComputerRow,
  args: DeleteArgs & { events: unknown[] | null; after?: object },
  now: number,
): D1PreparedStatement[] {
  return [
    deleteLogStatement(env, computer, args, now),
    // The power change, like every other one, so support and the guard read why it went. Once, like the log above.
    env.DB.prepare(`
      insert into cloud_power_log (instance_id, user_id, action, reason, created_at)
      select ?, ?, '${DELETE_POWER_ACTION}', ?, ? where exists (select 1 from cloud_computers where instance_id = ? and deleted_at is null)
    `).bind(computer.instance_id, computer.user_id, args.powerReason ?? args.reason, now, computer.instance_id),
    // Before the close below clears the lane's facts.
    ...(args.reason === "account_deleted" ? [] : [keepLaneStatement(env, computer.instance_id, now)]),
    // Which computer took its place, for a size change it was in, whoever closes it: a close after a crash (the tick
    // finding the computer gone) says so too. Not before: until its files are copied, the new computer holds none of
    // its chats, and may never. A reservation (`pending:`) is no computer yet.
    ...(args.reason === "account_deleted" ? [] : [env.DB.prepare(`
      insert or ignore into cloud_computer_moves (source_instance_id, target_instance_id, user_id, created_at)
      select t.moving_from, t.instance_id, t.user_id, ? from cloud_computers t where t.user_id = ? and t.moving_from = ? and t.deleted_at is null
        and t.instance_id not like 'pending:%' and not exists (select 1 from cloud_jobs j where ${serverMoveToSql("j", "t")} and json_extract(j.facts_json, '$.copyStartedAt') is null)
    `).bind(now, computer.user_id, computer.instance_id),
    ...handOverEditsStatements(env, computer)]),
    ...markDeletedStatements(env, computer, now, args),
    // What is left to do once it is gone (`computerDeleteAfter.ts`), in the write that makes it gone: a request cut off
    // right after it leaves the rest to the sweep. One whose delete was owed has it on its mark already. One the
    // provider lost while a person's delete held it: that delete did it and died, and its ask says what is left.
    ...(args.after ? [env.DB.prepare(`
      update cloud_computers set mac_delete_after_save_at = ?1, mac_delete_after_save_json = ?2 where instance_id = ?3 and deleted_at = ?1 and mac_delete_after_save_at is null
    `).bind(now, JSON.stringify({ reason: args.reason, after: args.after }), computer.instance_id)] : args.reason === "gone_from_provider" ? [env.DB.prepare(`
      update cloud_computers set mac_delete_after_save_at = ?1, mac_delete_after_save_json = a.body_json from cloud_delete_asks a
      where cloud_computers.instance_id = ?2 and cloud_computers.deleted_at = ?1 and cloud_computers.mac_delete_after_save_at is null
        and a.instance_id = ?2 and a.asked_at = cloud_computers.idle_deleting_at and json_extract(a.body_json, '$.after') is not null
    `).bind(now, computer.instance_id)] : []),
    ...forgetMachineStatements(env, computer, now),
    // A message sent here for a chat it never brought back (`laneTargetOf`, `chatMessages.ts`), claimed
    // or not: it can be sent again now.
    env.DB.prepare(`
      update cloud_chat_messages set state = 'failed', error = case when state = 'queued' then ? else ? end, updated_at = ?
      where user_id = ? and instance_id = ? and via_launch = 0 and state in ('queued', 'sending', 'waiting_for_sign_in') and exists (
        select 1 from cloud_chat_copies c where c.user_id = cloud_chat_messages.user_id and c.machine_key = cloud_chat_messages.machine_key
          and c.chat_id = cloud_chat_messages.chat_id and c.instance_id is not cloud_chat_messages.instance_id)
    `).bind(COMPUTER_DELETED_MESSAGE_ERROR, COMPUTER_DELETED_CLAIMED_ERROR, now, computer.user_id, computer.instance_id),
    // The topics that woke it at rest and its last event wake (`eventWakes.ts`) go with it.
    env.DB.prepare("delete from cloud_event_wakes where instance_id = ?").bind(computer.instance_id),
    env.DB.prepare("delete from cloud_idle_email_tries where instance_id = ?").bind(computer.instance_id),
    env.DB.prepare("delete from cloud_lane_archives where instance_id = ?").bind(computer.instance_id),
    env.DB.prepare("delete from cloud_delete_asks where instance_id = ?").bind(computer.instance_id),
    env.DB.prepare("delete from cloud_computer_saves where instance_id = ?").bind(computer.instance_id),
    env.DB.prepare("delete from cloud_event_wake_state where instance_id = ?").bind(computer.instance_id),
    // The pull requests the server watched for it at rest (`prWakes.ts`).
    env.DB.prepare("delete from cloud_pr_wakes where instance_id = ? and user_id = ?").bind(computer.instance_id, computer.user_id),
    env.DB.prepare("delete from cloud_pr_wake_state where instance_id = ? and user_id = ?").bind(computer.instance_id, computer.user_id),
    // Its status menu's facts (`computerStatus.ts`): the provider's status changes and its brain's last report.
    env.DB.prepare("delete from cloud_instance_events where instance_id = ?").bind(computer.instance_id),
    env.DB.prepare("delete from cloud_computer_activity where instance_id = ?").bind(computer.instance_id),
    env.DB.prepare("delete from cloud_computer_update_meta where instance_id = ?").bind(computer.instance_id),
    env.DB.prepare("delete from cloud_computer_sign_ins where instance_id = ?").bind(computer.instance_id),
    env.DB.prepare("delete from cloud_wake_guards where instance_id = ?").bind(computer.instance_id),
    usedStatement(env, computer.instance_id),
  ];
}

/**
 * A deleted computer leaves the account's machine list, as a machine the person
 * removes does: revoked (so its key can't register again), off the roster, its
 * lanes off the account lane index, and its project copies gone (the project list's cursor moves, so every client
 * reads it again). The desktop did this itself after its own deletes; a delete
 * from the web, the phone or the server (idle cleanup, a sign-in that never
 * finished) left it listed as an offline machine. Kept when another live
 * computer of the account carries the same key (a move or a copy of its files).
 */
function forgetMachineStatements(env: CloudDb, computer: ComputerRow, now: number): D1PreparedStatement[] {
  const key = computer.machine_key;
  if (!key) return [];
  const unshared = {
    sql: "not exists (select 1 from cloud_computers where user_id = ? and machine_key = ? and instance_id <> ? and deleted_at is null)",
    binds: [computer.user_id, key, computer.instance_id],
  };
  return [
    ...machineCopiesGoneStatements(env.DB, computer.user_id, key, now, unshared),
    // Signed out with it (`sign_out = 1`): a brain still running on a copy of
    // its drive is told so and signs itself out.
    env.DB.prepare(`
      insert into revoked_machines (user_id, machine_key, device_id, revoked_at, reason, sign_out)
      select user_id, machine_key, device_id, ?, 'cloud_deleted', 1 from machines where user_id = ? and machine_key = ? and ${unshared.sql}
      on conflict (user_id, machine_key) do update set revoked_at = excluded.revoked_at, reason = excluded.reason, sign_out = 1
    `).bind(now, computer.user_id, key, ...unshared.binds),
    env.DB.prepare(`delete from machines where user_id = ? and machine_key = ? and ${unshared.sql}`)
      .bind(computer.user_id, key, ...unshared.binds),
    env.DB.prepare(`delete from forgotten_machines where user_id = ? and machine_key = ? and ${unshared.sql}`)
      .bind(computer.user_id, key, ...unshared.binds),
    // The computer's sign-ins end at Clerk: its kept grants are queued for the
    // minute cron (`runMachineGrantRevokes`), so every close path (a person's
    // delete, idle cleanup, a computer gone from the provider) gets it.
    env.DB.prepare(`
      update machine_grants
         set revoke_requested_at = coalesce(revoke_requested_at, ?), revoke_next_at = coalesce(revoke_next_at, ?)
       where user_id = ? and machine_key = ? and ${unshared.sql}
    `).bind(now, now, computer.user_id, key, ...unshared.binds),
    // Its lanes leave the account lane index, as `dropAccountLanes` does for a
    // removed machine; kept, every client listed them under a machine that's gone.
    env.DB.prepare(`delete from account_lane_index where user_id = ? and lower(machine_key) = lower(?) and ${unshared.sql}`)
      .bind(computer.user_id, key, ...unshared.binds),
    env.DB.prepare(`delete from account_lane_index_state where user_id = ? and lower(machine_key) = lower(?) and ${unshared.sql}`)
      .bind(computer.user_id, key, ...unshared.binds),
    env.DB.prepare(`delete from cloud_runner_memberships where user_id = ? and lower(machine_key) = lower(?) and ${unshared.sql}`)
      .bind(computer.user_id, key, ...unshared.binds),
  ];
}

/** The new computer of a size change holds the old one's chats (`chatsOnLiveComputers`), also when the old one stays. */
export function tookPlaceStatement(env: CloudDb, move: { sourceId: string; targetId: string; userId: string }, now: number): D1PreparedStatement {
  return env.DB.prepare("insert or ignore into cloud_computer_moves (source_instance_id, target_instance_id, user_id, created_at) values (?, ?, ?, ?)")
    .bind(move.sourceId, move.targetId, move.userId, now);
}

/** A computer the provider no longer has, though nobody here deleted it. */
export function goneFromProviderStatements(env: CloudEnv, computer: ComputerRow, now: number): D1PreparedStatement[] {
  return closedComputerStatements(env, computer, { who: null, reason: "gone_from_provider", events: null }, now);
}

/**
 * The provider deleted the computer, but its row couldn't be closed: the row
 * stays open with what it was marked with (a lane to keep), so a retry of the
 * delete, or the tick finding the computer gone, closes it.
 */
export class ComputerCloseError extends Error {
  constructor(cause: unknown) {
    super(cause instanceof Error ? cause.message : "DAEX Cloud deleted the computer but couldn't record it. Try again.", { cause });
    this.name = "ComputerCloseError";
  }
}

/**
 * Deletes a computer that passed the gate (`deleteGate.ts`) on the provider, then logs it and closes its row, with the
 * events the pass read before. One the provider said it doesn't have (`gone`) only gets its row closed: were that
 * answer wrong, a delete would take work nobody saved. Already gone at the delete counts as deleted; any other
 * provider failure throws, with the row left open. A close that fails after
 * the provider's delete throws `ComputerCloseError`.
 */
export async function deleteComputer(
  env: CloudDb,
  provider: Pick<CloudProvider, "deleteInstance">,
  pass: DeletePass,
  args: DeleteArgs & { after?: object },
  now: number,
): Promise<void> {
  const computer = pass.computer;
  if (pass.proof === "gone") {
    logCloud("cloud.delete_closed_gone", { userId: computer.user_id, instanceId: computer.instance_id, reason: args.reason });
  } else {
    try {
      await provider.deleteInstance(computer.instance_id);
    } catch (error) {
      if (!(error instanceof CloudProviderError && error.status === 404)) {
        // A retry's refused tries read in order before its `delete`. Never in place of the error.
        await refusedDeleteStatement(env, computer, error, args.powerReason ?? args.reason, now).run()
          .catch((logError: unknown) => reportCloudFailure("cloud.delete_failed_log_failed", { instanceId: computer.instance_id, message: logError instanceof Error ? logError.message : "unknown" }));
        throw error;
      }
    }
  }
  try {
    await env.DB.batch(closedComputerStatements(env, computer, { ...args, events: pass.events }, now));
  } catch (error) {
    throw new ComputerCloseError(error);
  }
}

export const REPO_SNAPSHOTS_SETTING_KEY = "repo_snapshots";

/** Whether per-repo snapshots are enabled in Worker env config. */
export function isRepoSnapshotsEnvEnabled(env: Pick<CloudEnv, "CLOUD_REPO_SNAPSHOTS_DISABLED">): boolean {
  return env.CLOUD_REPO_SNAPSHOTS_DISABLED?.trim() !== "1";
}

/** Whether the D1 `repo_snapshots` setting allows per-repo snapshots. */
export function isRepoSnapshotsSettingEnabled(value: string | null | undefined): boolean {
  return value?.trim().toLowerCase() !== "off";
}

/**
 * A reservation becoming the real row. `not exists`: a deleted row keeps its id,
 * and a clash here must adopt nothing. The log line needs the row this update
 * just wrote, so a reservation another path already adopted logs once.
 */
export function adoptionStatements(
  env: CloudEnv,
  args: { pendingId: string; instance: CloudInstance; machineKey: string | null; now: number; reason: string; snapshotId?: string },
): D1PreparedStatement[] {
  const { pendingId, instance, machineKey, now, reason } = args;
  // A reservation made before the row kept lane facts gets them from the instance.
  const lane = laneFactsOf(instance.metadata);
  const usedSnapshot = instance.metadata[CLOUD_REPO_SNAPSHOT_METADATA] === "1";
  const snapshotId = usedSnapshot ? args.snapshotId : undefined;
  const snapshotName = usedSnapshot && !snapshotId ? instance.template?.split("@")[0]?.trim() || "" : "";
  const snapshotMatch = snapshotId
    ? { column: "id", value: snapshotId }
    : snapshotName
      ? { column: "snapshot_name", value: snapshotName }
      : null;
  const touchSnapshot = snapshotMatch
    ? env.DB.prepare(`
        update cloud_repo_snapshots set last_used_at = ?
        where ${snapshotMatch.column} = ? and status in ('ready', 'saving')
          and user_id in (select user_id from cloud_computers where instance_id = ? and status_changed_at = ? and deleted_at is null)
      `).bind(now, snapshotMatch.value, instance.id, now)
    : null;
  return [
    env.DB.prepare(`
      update cloud_computers set instance_id = ?, machine_key = coalesce(?, machine_key), status = ?, status_changed_at = ?,
        awake_since = ?, last_awake_at = ?,
        lane_id = coalesce(lane_id, ?), lane_name = coalesce(lane_name, ?), lane_project_origin = coalesce(lane_project_origin, ?),
        lane_branch = coalesce(?, lane_branch)
      where instance_id = ? and not exists (select 1 from cloud_computers where instance_id = ?)
    `).bind(
      instance.id, machineKey, instance.status, now, isMeteredStatus(instance.status) ? now : null, now,
      lane.laneId, lane.laneName, lane.projectOrigin, lane.branch,
      pendingId, instance.id,
    ),
    // Its bot link follows it, only when the update above moved the row (the reservation's id is gone, the real one is there).
    env.DB.prepare(`
      update cloud_bot_computers set instance_id = ?
      where instance_id = ? and exists (select 1 from cloud_computers where instance_id = ?)
        and not exists (select 1 from cloud_computers where instance_id = ?)
        and not exists (select 1 from cloud_bot_computers where instance_id = ?)
    `).bind(instance.id, pendingId, instance.id, pendingId, instance.id),
    // Its borrowed chat-runner link follows it in the exact same way.
    env.DB.prepare(`
      update cloud_chat_runners set instance_id = ?
      where instance_id = ? and exists (select 1 from cloud_computers where instance_id = ?)
        and not exists (select 1 from cloud_computers where instance_id = ?)
        and not exists (select 1 from cloud_chat_runners where instance_id = ?)
    `).bind(instance.id, pendingId, instance.id, pendingId, instance.id),
    // An adoption that learns the machine key after the account's machine
    // row exists names that row here (the registration names a row made
    // later, and the tick only names on a key it hasn't seen).
    env.DB.prepare(`
      update machines set custom_name = (select nullif(trim(c.name), '') from cloud_computers c where c.instance_id = ?)
      where custom_name is null and (user_id, machine_key) in (
        select user_id, machine_key from cloud_computers
        where instance_id = ? and deleted_at is null and machine_key is not null and nullif(trim(name), '') is not null
      )
    `).bind(instance.id, instance.id),
    // The lane this computer is for has a computer again. In the adoption's
    // batch, and safe to repeat, so a create that died after it (or a replay
    // of it) can't leave the lane listed twice.
    env.DB.prepare(`
      delete from cloud_lanes_without_computer
      where (user_id, lane_id) in (select user_id, lane_id from cloud_computers where instance_id = ? and deleted_at is null and lane_id is not null)
    `).bind(instance.id),
    env.DB.prepare(`
      insert into cloud_power_log (instance_id, user_id, action, reason, created_at)
      select ?, user_id, 'start', ?, ? from cloud_computers where instance_id = ? and status_changed_at = ?
    `).bind(instance.id, reason, now, instance.id, now),
    ...(touchSnapshot ? [touchSnapshot] : []),
    lostStartLinkStatement(env, instance, now),
  ];
}

/**
 * Private SQL fragment + binds computing `snapshot_info_json` when linking an
 * adopted computer to its `cloud_launches` row. Matches `startServerLaunch`'s
 * eligibility rule (`chat`/`lane`, non-Mac `default`/`vm`, snapshots enabled
 * for cold launches; warm launches always keep `used: true` since `buildQueued`
 * is false) so 524/replay/tick/list adoptions still queue warm snapshot builds.
 */
function adoptedLaunchSnapshotSql(
  env: Pick<CloudEnv, "CLOUD_REPO_SNAPSHOTS_DISABLED">,
  instance: Pick<CloudInstance, "id" | "metadata" | "os">,
): { sql: string; binds: unknown[] } {
  if (instance.os === "mac") return { sql: "snapshot_info_json", binds: [] };
  const usedSnapshot = instance.metadata[CLOUD_REPO_SNAPSHOT_METADATA] === "1";
  if (!usedSnapshot && !isRepoSnapshotsEnvEnabled(env)) return { sql: "snapshot_info_json", binds: [] };
  const settingGate = usedSnapshot
    ? ""
    : "\n          and not exists (select 1 from cloud_settings where key = ? and lower(trim(value)) = 'off')";
  const binds: unknown[] = usedSnapshot
    ? [instance.id, JSON.stringify(snapshotInfoFor(true))]
    : [instance.id, REPO_SNAPSHOTS_SETTING_KEY, JSON.stringify(snapshotInfoFor(false))];
  return {
    sql: `coalesce(
      snapshot_info_json,
      case
        when state = 'making'
          and kind in ('chat', 'lane')
          and exists (
            select 1 from cloud_computers c
            where c.instance_id = ? and c.deleted_at is null
              and c.type in ('default', 'vm')
              and coalesce(c.os, 'linux') <> 'mac'
          )${settingGate}
        then ?
        else null
      end
    )`,
    binds,
  };
}

function adoptedLaunchJoinExpiresSql(
  instance: Pick<CloudInstance, "id" | "os">,
  now: number,
): { sql: string; binds: unknown[] } {
  const linuxExpiresAt = now + CLOUD_LAUNCH_JOIN_TTL_MS;
  const macExpiresAt = linuxExpiresAt + CLOUD_MAC_QUEUE_JOIN_GRACE_MS;
  if (instance.os === "mac") return { sql: "?", binds: [macExpiresAt] };
  return {
    sql: "case when exists (select 1 from cloud_computers c where c.instance_id = ? and c.deleted_at is null and c.os = 'mac') then ? else ? end",
    binds: [instance.id, macExpiresAt, linuxExpiresAt],
  };
}

/**
 * Links a single `making` launch row to an already-adopted computer (for
 * `GET /cloud/launches/:id` fallback linking of `machine` launches or rows
 * whose computer was adopted earlier). Shares the Mac join-window and
 * `snapshot_info_json` rules with `lostStartLinkStatement`.
 */
export function linkAdoptedLaunchStatement(
  env: CloudEnv,
  launchId: string,
  instance: Pick<CloudInstance, "id" | "metadata" | "os">,
  now: number,
): D1PreparedStatement {
  const joinExpires = adoptedLaunchJoinExpiresSql(instance, now);
  const snapshot = adoptedLaunchSnapshotSql(env, instance);
  return env.DB.prepare(`
    update cloud_launches
       set instance_id = coalesce(instance_id, ?),
           join_expires_at = coalesce(join_expires_at, ${joinExpires.sql}),
           snapshot_info_json = ${snapshot.sql},
           state = case when state = 'making' then 'joining' else state end,
           updated_at = ?
     where launch_id = ? and state = 'making' and instance_id is null
  `).bind(instance.id, ...joinExpires.binds, ...snapshot.binds, now, launchId);
}

/**
 * A person's start (a `chat` or `lane` launch) whose create answer was lost,
 * most often because the client went away mid-start (a phone in the
 * background, a closed tab) and the Worker stopped with it while the provider
 * still made the computer. Whichever path adopts that computer (the tick, the
 * list, a repeated start) links the launch to it here, in the adoption's batch,
 * as a repeated start always did: its join window opens and it is `joining`,
 * so the computer, still asking to join (`join_not_ready`, up to 10 minutes),
 * joins and the launch runs to its end with no client. The join hash stays the
 * one the start's claim wrote, the code the computer holds. A start cancelled
 * meanwhile is linked too, keeping `cancelled`, so its computer goes with it
 * (`failUnjoinedLaunches`). A create that answered links its own launch after
 * this (`onMade`); server copies and moves (`machine`) bind their own.
 */
function lostStartLinkStatement(env: CloudEnv, instance: Pick<CloudInstance, "id" | "metadata" | "os">, now: number): D1PreparedStatement {
  const joinExpires = adoptedLaunchJoinExpiresSql(instance, now);
  const snapshot = adoptedLaunchSnapshotSql(env, instance);
  return env.DB.prepare(`
    update cloud_launches set instance_id = ?,
      join_expires_at = case when state = 'making' then ${joinExpires.sql} else join_expires_at end,
      snapshot_info_json = ${snapshot.sql},
      state = case when state = 'making' then 'joining' else state end,
      updated_at = ?
    where instance_id is null and state in ('making', 'cancelled') and kind in ('chat', 'lane', 'runner', 'bot')
      and (launch_id, user_id) in (select request_id, user_id from cloud_computers where instance_id = ? and deleted_at is null)
  `).bind(instance.id, ...joinExpires.binds, ...snapshot.binds, now, instance.id);
}

export function groupByUser<T extends { user_id: string }>(rows: T[]): Map<string, T[]> {
  const out = new Map<string, T[]>();
  for (const row of rows) {
    const list = out.get(row.user_id);
    if (list) list.push(row);
    else out.set(row.user_id, [row]);
  }
  return out;
}

/* ---- Accounts ---- */

/** SQL: the account holds an active owner-gifted plan (`comp_plan`). Always boolean (never SQL NULL). */
export const COMP_PLAN_SQL = "(coalesce(comp_plan, '') in ('plus', 'pro', 'max'))";

/** SQL: Stripe-only paid rules (`past_due` excluded). Matches {@link stripeRules}. */
const STRIPE_PAID_RULES_SQL = "(plan = 'paid' and coalesce(stripe_status, '') <> 'past_due')";

/** {@link accountRules} is `paid`, as SQL on a `cloud_accounts` row. Always boolean (never SQL NULL). The two must say the same. */
export const PAID_RULES_SQL = `(${STRIPE_PAID_RULES_SQL} or ${COMP_PLAN_SQL})`;

/** The owner-gifted paid plan in force (`ownerAccounts.ts`), or null. */
export function compPlanOf(account: Partial<Pick<AccountRow, "comp_plan">>): CloudPaidPlanId | null {
  const plan = account.comp_plan;
  return isPaidPlanId(plan) ? plan : null;
}

/** Whether the account is currently on an owner-gifted paid plan. */
export const isCompAccount = (account: Partial<Pick<AccountRow, "comp_plan">>): boolean => compPlanOf(account) != null;

/** Stripe-only paid rules (`past_due` puts a Stripe-paid account on free rules until a paid invoice). Never includes gifted plans. */
export function stripeRules(account: Pick<AccountRow, "plan" | "stripe_status">): "free" | "paid" {
  return account.plan === "paid" && account.stripe_status !== "past_due" ? "paid" : "free";
}

/** What the person pays Stripe for (`past_due` included). Never includes gifted plans. */
export function stripePlanIdOf(account: Pick<AccountRow, "plan" | "paid_plan">): CloudPlanId {
  return account.plan === "paid" ? paidPlanOf(account) : "free";
}

/** `past_due` puts a Stripe-paid account on free-plan rules until a paid invoice; an active gift always uses paid rules. */
export function accountRules(account: Pick<AccountRow, "plan" | "stripe_status" | "comp_plan">): "free" | "paid" {
  if (compPlanOf(account) != null) return "paid";
  return stripeRules(account);
}

/** Which paid plan the row names (the column defaults to Plus). */
export function paidPlanOf(account: Pick<AccountRow, "paid_plan">): CloudPaidPlanId {
  return account.paid_plan === "pro" || account.paid_plan === "max" ? account.paid_plan : "plus";
}

/** Whether a move from one paid plan to another is a downgrade (it waits for the period end). */
export const isPaidDowngrade = (from: CloudPaidPlanId, to: CloudPaidPlanId): boolean => PAID_PLAN_RANK[to] < PAID_PLAN_RANK[from];

type TestFields = Pick<AccountRow, "test_plan" | "test_computers" | "test_hours_milli">;

/** Whether the account test tool has anything in force on this account (`ownerAccounts.ts`): its plan, computers or hours. */
export function hasAccountTest(account: Partial<TestFields>): boolean {
  return testPlanOf(account) != null || account.test_computers != null || account.test_hours_milli != null;
}

/** The plan the account test tool has the account act as, or null (`ownerAccounts.ts`). */
export function testPlanOf(account: Partial<TestFields>): CloudPlanId | null {
  const plan = account.test_plan;
  return plan === "free" || isPaidPlanId(plan) ? plan : null;
}

/** When both an active gift and a paid Stripe plan exist, keep the higher-ranked tier so a lower gift never shrinks paid limits. */
function higherPaidPlan(comp: CloudPaidPlanId | null, stripe: CloudPlanId): CloudPlanId {
  if (!comp) return stripe;
  if (stripe === "free") return comp;
  return PAID_PLAN_RANK[comp] >= PAID_PLAN_RANK[stripe] ? comp : stripe;
}

/**
 * The plan whose limits are in force: an active gifted plan, else Stripe's
 * plan (`past_due` is Free until a paid invoice). The account test tool's plan
 * reaches only the paths that ask for it (`limitsPlanIdOf`, `shownPlanIdOf`).
 */
export function planIdOf(account: Pick<AccountRow, "plan" | "stripe_status" | "paid_plan" | "comp_plan">): CloudPlanId {
  return higherPaidPlan(compPlanOf(account), stripeRules(account) === "free" ? "free" : paidPlanOf(account));
}

/** `planIdOf`, or the account test tool's plan: for limits only (outside agents), never billing. */
export function limitsPlanIdOf(account: Pick<AccountRow, "plan" | "stripe_status" | "paid_plan" | "comp_plan"> & Partial<TestFields>): CloudPlanId {
  return testPlanOf(account) ?? planIdOf(account);
}

/**
 * The plan the person sees and its features follow (sponsored cards, the
 * catalog): the real/gifted plan, `past_due` included, or the test plan.
 */
export function shownPlanIdOf(account: Pick<AccountRow, "plan" | "paid_plan" | "comp_plan"> & Partial<TestFields>): CloudPlanId {
  return testPlanOf(account) ?? boughtPlanIdOf(account);
}

/** Free or paid rules as the person sees them: a test plan's, else `accountRules`. Never for billing. */
export function shownRulesOf(account: Pick<AccountRow, "plan" | "stripe_status" | "comp_plan"> & Partial<TestFields>): "free" | "paid" {
  const test = testPlanOf(account);
  return test ? (test === "free" ? "free" : "paid") : accountRules(account);
}

/**
 * The plan's hours this period as the limits count them: the account test
 * tool's hours, else a test plan's, else the period's own. Billing (extra
 * hours, earned draws, the period roll) keeps `included_milli`. A test plan
 * with fewer credits than the period's keeps the period's: `used_milli` is
 * the real meter, so acting as a lower plan must never stop real work or
 * spend what the person paid for. Fewer credits on purpose is `test_hours_milli`.
 */
export function includedMilliOf(account: Pick<AccountRow, "included_milli"> & Partial<TestFields>): number {
  if (account.test_hours_milli != null && account.test_hours_milli >= 0) return account.test_hours_milli;
  const test = testPlanOf(account);
  return test ? Math.max(CLOUD_PLANS[test].includedMilli, account.included_milli) : account.included_milli;
}

/** The real plan in force (an owner-gifted plan, else what the person pays Stripe for, `past_due` included). */
export function boughtPlanIdOf(account: Pick<AccountRow, "plan" | "paid_plan" | "comp_plan">): CloudPlanId {
  return higherPaidPlan(compPlanOf(account), stripePlanIdOf(account));
}

/**
 * Pro and Max are sold only once their Stripe prices are set
 * (`scripts/stripe-setup.mjs`). Extra disk is no longer sold (Pricing v2):
 * each size has its own disk maximum.
 */
export function cloudOffers(env: Pick<CloudEnv, "STRIPE_PLAN_PRICE_ID" | "STRIPE_PRO_PRICE_ID" | "STRIPE_MAX_PRICE_ID">): CloudOffers {
  const pro = Boolean(env.STRIPE_PLAN_PRICE_ID?.trim() && env.STRIPE_PRO_PRICE_ID?.trim());
  return { pro, max: pro && Boolean(env.STRIPE_MAX_PRICE_ID?.trim()) };
}

/**
 * How many cloud computers the account may have, asleep or not (Pricing v2).
 * The plan it pays for, so a `past_due` account keeps its plan's limit while
 * Stripe still tries the card (it is never cleaned either, `cleanupPlanOf`),
 * and a downgrade waiting for the period end keeps the bought plan's limit
 * until then: the person paid for it. Going over the cheaper plan at the
 * switch is the downgrade's cleanup (`planCleanup.ts`).
 */
export function computerLimitOf(account: Pick<AccountRow, "plan" | "paid_plan" | "comp_plan"> & Partial<TestFields>): number {
  if (account.test_computers != null && account.test_computers >= 0) return account.test_computers;
  return CLOUD_PLANS[computerLimitPlanOf(account)].computerLimit;
}

/** The plan whose computer limit holds now (`computerLimitOf`): the bought/gifted plan, until the period ends, or the test plan. */
export function computerLimitPlanOf(account: Pick<AccountRow, "plan" | "paid_plan" | "comp_plan"> & Partial<TestFields>): CloudPlanId {
  return shownPlanIdOf(account);
}

/**
 * The most disk the account's computers may hold together
 * (`planDiskSql`), or null for no limit: only the Free plan has one. It
 * follows the plan the computer limit does, so a `past_due` account has none.
 */
export const accountDiskLimitOf = (account: Parameters<typeof computerLimitPlanOf>[0]): number | null =>
  computerLimitPlanOf(account) === "free" ? FREE_PLAN_DISK_GB : null;

/**
 * SQL for how many computers count toward the computer limit, as a scalar
 * subquery for the account named by `userIdSql` (a `?` or a column), and the
 * `binds` for its other `?`s, in order after `userIdSql`'s own. `moveFrom` is
 * a computer to leave out (a move's source: the move replaces it); `cutoff`
 * is the reservation cutoff (`now - PENDING_TIMEOUT_MS`).
 * Every computer not deleted counts, asleep, stopped or failed (the person
 * frees or deletes it), and so does a reservation still being made, so two
 * creates at once can't both take the last slot. A reservation older than
 * `PENDING_TIMEOUT_MS` stops counting (the tick adopts or drops it), so a
 * lost create never holds a slot. A move's source and its new computer count
 * once while the move runs: the source is left out only while its new
 * computer counts, so a move whose reservation timed out counts its source
 * again at once, not when the tick cleans it up. Once `endMoves` ends a move
 * that ran past `MOVE_GRACE_MS`, both count.
 *
 * A `moveFrom` is a move's own check: it leaves out its own source (and
 * another move's new computer from that same source, so a second move of one
 * computer answers `computer_busy`, not the limit), and the source of every
 * other move still running counts too. A
 * move's source may outlive the move (the desktop never deletes it), so two
 * moves at once from an account at its limit must not both pass: the second
 * sees the first's pair as two and meets the limit.
 */
export function accountComputerCountSql(userIdSql: string, { moveFrom = null, cutoff, hideMacs = false }: { moveFrom?: string | null; cutoff: number; hideMacs?: boolean }): { sql: string; binds: unknown[] } {
  const counts = (alias: string) => `(${alias}.instance_id not like '${PENDING_PREFIX}%' or ${alias}.created_at > ?)`;
  const moveSources = moveFrom != null;
  return {
    sql: `(select count(*) from cloud_computers cc where cc.user_id = ${userIdSql} and cc.deleted_at is null and cc.instance_id <> ?`
      // A move's own check leaves out another move of the same source too, so that one answers `computer_busy`.
      + (moveSources
        ? " and (cc.moving_from is null or cc.moving_from <> ?)"
        : ` and not exists (select 1 from cloud_computers cm where cm.moving_from = cc.instance_id and cm.deleted_at is null and ${counts("cm")})`)
      + ` and ${counts("cc")}`
      // A Mac the switch no longer shows this account doesn't count (`macReaches`): it holds only its drive.
      + (hideMacs ? " and cc.type <> 'mac'" : "")
      // A launch's Mac that waits only for its delete (`deleteLaunchComputer`) holds no place.
      + " and cc.mac_delete_after_save_at is null"
      + ")",
    binds: moveSources ? [moveFrom, moveFrom, cutoff] : ["", cutoff, cutoff],
  };
}

/** Whether `computer` (not deleted) counts toward the limit: made, or a reservation still being made. */
const countsTowardLimit = (computer: Pick<ComputerRow, "instance_id" | "created_at">, now: number): boolean =>
  !isPendingId(computer.instance_id) || computer.created_at > now - PENDING_TIMEOUT_MS;

/** The computers `computers` (one account's, not deleted) count toward the limit; as `accountComputerCountSql` with nothing left out. */
export function countedComputers(all: Pick<ComputerRow, "instance_id" | "moving_from" | "created_at" | "type" | "mac_delete_after_save_at">[], now: number, { hideMacs = false }: { hideMacs?: boolean } = {}): number {
  const computers = all.filter((computer) => computer.mac_delete_after_save_at == null && (!hideMacs || computer.type !== "mac"));
  const moving = new Set(computers.filter((computer) => computer.moving_from != null && countsTowardLimit(computer, now)).map((computer) => computer.moving_from));
  return computers.filter((computer) => !moving.has(computer.instance_id) && countsTowardLimit(computer, now)).length;
}

/**
 * How many computers count toward the account's limit now. `moveFrom` is a
 * move's own check: that source is left out and other moves' sources count
 * (`accountComputerCountSql` with `moveFrom`).
 */
export async function accountComputerCount(env: CloudDb, userId: string, now: number, moveFrom: string | null = null, hideMacs = false): Promise<number> {
  const count = accountComputerCountSql("?", { moveFrom, cutoff: now - PENDING_TIMEOUT_MS, hideMacs });
  const row = await env.DB.prepare(`select ${count.sql} as n`).bind(userId, ...count.binds).first<{ n: number }>();
  return row?.n ?? 0;
}

/**
 * How long a move's source may stay without counting toward the disk. The
 * desktop deletes it when the files are across (at most about 45 minutes); one
 * still there after this counts again, so a move can't keep two copies free.
 */
export const MOVE_GRACE_MS = 2 * 60 * 60_000;

/**
 * SQL for the free share of a cost: `costSql` when the account named by
 * `userIdSql` (a `?` or a column) is on free-plan rules now, else 0. Stamps
 * each stretch with the plan it ran on, for the owner's cap on free use.
 */
export function freeShareSql(userIdSql: string, costSql: string): string {
  return `case when exists (select 1 from cloud_accounts where user_id = ${userIdSql} and ${PAID_RULES_SQL}) then 0 else ${costSql} end`;
}

/**
 * SQL for the disk an account's computers hold now, as a scalar subquery for
 * the account named by `userIdSql` (a `?` or a column). A move's source is
 * left out while its move runs (`moving_from`). With `except`, it takes one
 * more `?`: an instance to leave out (a move about to start, or a computer
 * about to change size). `billable` counts only disk the provider made: a
 * create or copy not yet adopted (`pending:`) counts nothing, and a computer
 * whose grow it hasn't confirmed (`disk_reserved_at`) counts its confirmed size.
 * `largest`: the biggest of those disks, not their sum. `eitherEnd`: a running
 * move counts the larger of its two disks, not its new computer's.
 */
export function accountDiskSql(userIdSql: string, options: { except?: boolean; billable?: boolean; largest?: boolean; eitherEnd?: boolean } = {}): string {
  const disk = options.billable ? "case when dc.disk_reserved_at is null then dc.disk_gb else coalesce(dc.disk_confirmed_gb, dc.disk_gb) end"
    : options.eitherEnd ? "max(dc.disk_gb, coalesce((select ds.disk_gb from cloud_computers ds where ds.instance_id = dc.moving_from and ds.deleted_at is null and ds.type <> 'mac'), 0))"
    : "dc.disk_gb";
  return `(select coalesce(${options.largest ? "max" : "sum"}(${disk}), 0) from cloud_computers dc where dc.user_id = ${userIdSql} and dc.deleted_at is null`
    // A Mac's drive comes with the Mac (its minute price); it is no disk of the plan.
    + " and dc.type <> 'mac'"
    + " and not exists (select 1 from cloud_computers dm where dm.moving_from = dc.instance_id and dm.deleted_at is null)"
    + `${options.billable ? ` and dc.instance_id not like '${PENDING_PREFIX}%'` : ""}${options.except ? " and dc.instance_id <> ?" : ""})`;
}

/** One account's live disks, matching accountDiskSql. The plan reserves
 * the larger end of a move until the old computer can no longer come back. */
export function countedDiskGb(
  computers: Pick<ComputerRow, "instance_id" | "disk_gb" | "moving_from" | "type">[],
  options: { eitherEnd?: boolean } = {},
): number {
  const moving = new Set(computers.map((computer) => computer.moving_from).filter((id) => id != null));
  const sources = new Map<string, number>();
  if (options.eitherEnd && moving.size) {
    for (const computer of computers) {
      if (computer.type !== "mac" && moving.has(computer.instance_id)) sources.set(computer.instance_id, computer.disk_gb);
    }
  }
  return computers.reduce((sum, computer) => {
    if (moving.has(computer.instance_id) || computer.type === "mac") return sum;
    const reserved = computer.moving_from ? sources.get(computer.moving_from) : undefined;
    return sum + Math.max(computer.disk_gb, reserved ?? 0);
  }, 0);
}

/**
 * SQL for the disk that counts toward `accountDiskLimitOf`: reservations
 * included, and a move onto a smaller disk at its old one's until it ends, as
 * a cancel gives the old computer back. Takes the account, then a computer to
 * leave out ("" for none).
 */
export const planDiskSql = accountDiskSql("?", { except: true, eitherEnd: true });

/** `planDiskSql`, read now. */
export async function planDiskGb(env: CloudDb, userId: string, except = ""): Promise<number> {
  const row = await env.DB.prepare(`select ${planDiskSql} as gb`).bind(userId, except).first<{ gb: number }>();
  return row?.gb ?? 0;
}

export type DiskDayAccount = Pick<AccountRow, "user_id" | "plan" | "stripe_status" | "comp_plan">;

/**
 * Raises today's peak disk for the account to what its computers hold now,
 * and its largest single disk (`largest_gb`, for the daily analytics).
 * Run once the provider has made every change that adds disk (a reservation
 * alone counts nothing), after every plan change, and when a move runs past
 * `MOVE_GRACE_MS`; the daily run writes each day's starting row. The rows
 * feed the owner's cost report only: no plan's disk is billed and no extra
 * disk is sold since Pricing v2, so `plan_gb` and `billable` are always 0 (the
 * columns stay for the days billed before). A day counts as free use (`free`)
 * only if the account was on free rules at every write, so a paid account
 * that drops to free mid-day doesn't charge its paid peak to free use.
 */
export function diskDayStatement(env: CloudDb, account: DiskDayAccount, now: number): D1PreparedStatement {
  return env.DB.prepare(`
    insert into cloud_disk_days (user_id, day, peak_gb, largest_gb, plan_gb, billable, free)
    values (?, ?, ${accountDiskSql("?", { billable: true })}, ${accountDiskSql("?", { billable: true, largest: true })}, 0, 0, ?)
    on conflict (user_id, day) do update set
      peak_gb = max(peak_gb, excluded.peak_gb),
      largest_gb = max(coalesce(largest_gb, 0), excluded.largest_gb),
      billable = 0,
      free = min(free, excluded.free)
  `).bind(account.user_id, utcDay(now), account.user_id, account.user_id, accountRules(account) === "free" ? 1 : 0);
}

/*
 * ---- Earned hours (migration 0026, `referrals.ts`) ----
 *
 * Order of use in a period: the plan's hours, then earned hours, then paid
 * extra hours. A period draws from earned hours only what it used past the
 * plan's hours and past the extra hours already billed or owed in it (a grant
 * that lands after extra hours were billed covers only what comes next, so
 * nothing is both billed and drawn). The draw is live while the period runs
 * and is settled into `earned_used_milli` when the period ends
 * (`startFreshPeriod`). Earned hours never expire.
 */

type EarnedAccount = Pick<AccountRow, "plan" | "stripe_status" | "comp_plan" | "included_milli" | "extra_reported_milli" | "extra_owed_milli" | "earned_granted_milli" | "earned_used_milli">;

/** Earned hours this period may draw from: every grant minus what ended periods drew. */
export function earnedBalanceMilli(account: Pick<AccountRow, "earned_granted_milli" | "earned_used_milli">): number {
  return Math.max(0, account.earned_granted_milli - account.earned_used_milli);
}

/** Extra hours this period already billed or owes: never drawn from earned hours. Only Stripe-paid rules bill them. */
function billedExtraMilli(account: Pick<AccountRow, "plan" | "stripe_status" | "extra_reported_milli" | "extra_owed_milli">): number {
  return stripeRules(account) === "paid" ? Math.max(account.extra_reported_milli, account.extra_owed_milli, 0) : 0;
}

/** What this period draws from earned hours with `liveUsed` used. */
export function earnedDrawMilli(account: EarnedAccount, liveUsed: number): number {
  const pastPlan = Math.max(0, liveUsed - account.included_milli);
  return Math.min(earnedBalanceMilli(account), Math.max(0, pastPlan - billedExtraMilli(account)));
}

/** Earned hours left now. */
export function earnedLeftMilli(account: EarnedAccount, liveUsed: number): number {
  return earnedBalanceMilli(account) - earnedDrawMilli(account, liveUsed);
}

/**
 * {@link earnedDrawMilli} as SQL on a `cloud_accounts` row with its settled
 * `used_milli`, for the statement that ends a period.
 */
const EARNED_DRAW_SQL = `min(max(0, earned_granted_milli - earned_used_milli), max(0, used_milli - included_milli - (case
  when ${STRIPE_PAID_RULES_SQL} then max(extra_reported_milli, extra_owed_milli, 0) else 0 end)))`;

/**
 * The account a grant just landed on: its balance recomputed, and its
 * out-of-hours warning and 30-day delete clock reset. Takes `now` twice, then
 * the `where`.
 */
export const GRANT_LANDED_SQL = `
  update cloud_accounts set
    earned_granted_milli = (select coalesce(sum(milli), 0) from cloud_earned_hours g where g.user_id = cloud_accounts.user_id),
    hours_restored_at = case when warned_zero_at is not null then ? else hours_restored_at end,
    warned_zero_at = null, updated_at = ?`;

/** After Clerk couldn't say, the account creation read doesn't ask again for this long (per isolate). */
const CLERK_ACCOUNT_CREATED_RETRY_MS = 10 * 60_000;
const clerkAccountCreatedRetryAt = new Map<string, number>();

/**
 * When the ADE account was created, read from Clerk once and kept on the
 * account row. Without Clerk (development, or Clerk down) it falls back to the
 * ADE Cloud account's own creation, which is never earlier, and keeps nothing;
 * Clerk is asked again at most every 10 minutes per isolate.
 */
export async function resolveAccountCreatedAt(
  env: CloudEnv,
  account: AccountRow,
  now: number,
  logScope: { failureEvent: string; fingerprint: string; fallbackEvent: string },
): Promise<number> {
  if (account.account_created_at != null) return account.account_created_at;
  if ((clerkAccountCreatedRetryAt.get(account.user_id) ?? 0) > now) return account.created_at;
  const facts = await readClerkUser(env, account.user_id).catch((error: unknown) => {
    reportCloudFailure(logScope.failureEvent, { message: error instanceof Error ? error.name : "unknown" }, logScope.fingerprint);
    return null;
  });
  // An answer without the date is no date either: saving the fallback would pass an old account as new for good.
  const createdAt = facts?.createdAt ?? null;
  if (createdAt == null) {
    logCloud(logScope.fallbackEvent, { userId: account.user_id });
    if (clerkAccountCreatedRetryAt.size > 10_000) clerkAccountCreatedRetryAt.clear();
    clerkAccountCreatedRetryAt.set(account.user_id, now + CLERK_ACCOUNT_CREATED_RETRY_MS);
    return account.created_at;
  }
  await env.DB.prepare("update cloud_accounts set account_created_at = ? where user_id = ?").bind(createdAt, account.user_id).run();
  account.account_created_at = createdAt;
  return createdAt;
}

/**
 * The same date for a rule on the account's age, or null when Clerk can't be
 * asked: the fallback can be today's date for an account years old, so a rule
 * that only new accounts pass waits instead of taking it.
 */
export async function readableAccountCreatedAt(...args: Parameters<typeof resolveAccountCreatedAt>): Promise<number | null> {
  const [env, account] = args;
  const createdAt = await resolveAccountCreatedAt(...args);
  return env.CLERK_SECRET_KEY?.trim() && account.account_created_at == null ? null : createdAt;
}

/** The hours past the plan's that extra hours bill: what earned hours don't cover. */
export function extraUsedMilli(account: EarnedAccount, liveUsed: number): number {
  return Math.max(0, liveUsed - account.included_milli - earnedDrawMilli(account, liveUsed));
}

/** Extra hours already used: what is still billed once the switch goes off. */
export function extraOwedMilli(account: AccountRow, liveUsed: number): number {
  return Math.max(account.extra_owed_milli, extraUsedMilli(account, liveUsed), 0);
}

export function extraActive(account: AccountRow): boolean {
  return stripeRules(account) === "paid" && account.extra_enabled === 1;
}

/** `extraActive` as the limits see it: a test Free plan has no extra hours. Never for billing. */
export function extraActiveForLimits(account: AccountRow): boolean {
  return extraActive(account) && testPlanOf(account) !== "free";
}

/**
 * Earned hours left as the limits count them: `earnedLeftMilli` against the
 * hours in force (`includedMilliOf`). The same as it with no test.
 */
export function earnedLeftForLimits(account: AccountRow, liveUsed: number): number {
  const pastPlan = Math.max(0, liveUsed - includedMilliOf(account));
  return earnedBalanceMilli(account) - Math.min(earnedBalanceMilli(account), Math.max(0, pastPlan - billedExtraMilli(account)));
}

/** Monthly free credits reserved for DAEX Upstream tasks (100 credits under Pricing v3). */
export const UPSTREAM_INCLUDED_MILLI = CLOUD_UPSTREAM_INCLUDED_MILLI;

/** Monthly Upstream free credit allowance for `account` (0 when the account has no free plan). */
export function upstreamIncludedMilliOf(account: Pick<AccountRow, "plan" | "comp_plan" | "free_refused_at" | "free_github_hold">): number {
  return hasNoFreePlan(account) ? 0 : UPSTREAM_INCLUDED_MILLI;
}

/** Running Upstream stretches in thousandths, plus settled Upstream usage split into pool vs regular overflow. */
function splitLiveUsage(account: AccountRow, computers: ComputerRow[], now: number): {
  regularLiveMilli: number;
  upstreamIncludedMilli: number;
  upstreamUsedMilli: number;
  upstreamLeftMilli: number;
} {
  let regularRunning = 0;
  let upstreamRunning = 0;
  for (const computer of computers) {
    const running = liveMilli(computer, now);
    if (computer.upstream) upstreamRunning += running;
    else regularRunning += running;
  }
  const upstreamIncluded = upstreamIncludedMilliOf(account);
  const settledUpstream = Math.min(upstreamIncluded, Math.max(0, account.upstream_used_milli ?? 0));
  const poolLeftBeforeRunning = Math.max(0, upstreamIncluded - settledUpstream);
  const upstreamCovered = Math.min(poolLeftBeforeRunning, upstreamRunning);
  const upstreamOverflow = Math.max(0, upstreamRunning - poolLeftBeforeRunning);
  const upstreamUsed = settledUpstream + upstreamCovered;
  return {
    regularLiveMilli: account.used_milli + regularRunning + upstreamOverflow,
    upstreamIncludedMilli: upstreamIncluded,
    upstreamUsedMilli: upstreamUsed,
    upstreamLeftMilli: Math.max(0, upstreamIncluded - upstreamUsed),
  };
}

/** Live Upstream free credits used so far this period (capped at `upstreamIncludedMilliOf(account)`). */
export function liveUpstreamUsedMilli(account: AccountRow, computers: ComputerRow[], now: number): number {
  return splitLiveUsage(account, computers, now).upstreamUsedMilli;
}

/** Live Upstream free credits remaining this period before Upstream tasks draw from regular plan credits. */
export function liveUpstreamLeftMilli(account: AccountRow, computers: ComputerRow[], now: number): number {
  return splitLiveUsage(account, computers, now).upstreamLeftMilli;
}

/** Account-state view of monthly free Upstream cloud credits. */
export function upstreamCreditsOf(account: AccountRow, computers: ComputerRow[], now: number): CloudUpstreamCredits {
  const split = splitLiveUsage(account, computers, now);
  return {
    includedMilli: split.upstreamIncludedMilli,
    usedMilli: split.upstreamUsedMilli,
    leftMilli: split.upstreamLeftMilli,
    resetsAt: account.period_end,
  };
}

/** Live hours used in thousandths against the regular plan/earned/extra balance (Upstream tasks draw from their own monthly pool first). */
export function liveUsedMilli(account: AccountRow, computers: ComputerRow[], now: number): number {
  return splitLiveUsage(account, computers, now).regularLiveMilli;
}

/** Out once the plan's hours and every earned hour are used, unless extra hours are on. */
export function isOutOfHours(account: AccountRow, liveUsed: number): boolean {
  return !extraActiveForLimits(account) && liveUsed >= includedMilliOf(account) && earnedLeftForLimits(account, liveUsed) <= 0;
}

/**
 * An account with no free plan: refused it (`free_refused_at`, one free plan
 * per computer) or held by the GitHub rules (`free_github_hold`). Its free
 * hours are 0, and once its earned hours are used it runs nothing, Small
 * computers included (`isOutOfHoursFor`).
 */
export function hasNoFreePlan(account: Pick<AccountRow, "plan" | "comp_plan" | "free_refused_at" | "free_github_hold">): boolean {
  return account.plan === "free" && !isCompAccount(account) && (account.free_refused_at != null || account.free_github_hold != null);
}

/**
 * Whether a computer at `multiplierMilli` may not run for lack of hours
 * (Pricing v2): only sizes that use hours stop at 0 hours, and a Small
 * computer keeps working, except on an account with no free plan
 * (`hasNoFreePlan`), which runs nothing once it is out.
 */
export function isOutOfHoursFor(account: AccountRow, liveUsed: number, multiplierMilli: number): boolean {
  return isOutOfHours(account, liveUsed) && (usesHours(multiplierMilli) || hasNoFreePlan(account));
}

/** Whole percent of the included hours used; extra hours can pass 100. */
export function percentUsed(account: AccountRow, liveUsed: number): number {
  const included = includedMilliOf(account);
  if (included <= 0) return 100;
  return Math.floor((liveUsed * 100) / included);
}

/**
 * Whole percent of everything this period may use before it runs out: the
 * plan's hours and the earned hours it can draw. What the 80% and 95%
 * warnings read, so earned hours push them back.
 */
export function allowancePercentUsed(account: AccountRow, liveUsed: number): number {
  const allowance = includedMilliOf(account) + earnedBalanceMilli(account);
  if (allowance <= 0) return 100;
  return Math.floor((liveUsed * 100) / allowance);
}

export function hoursState(account: AccountRow, liveUsed: number): CloudHoursState {
  if (isOutOfHours(account, liveUsed)) return "zero";
  const percent = allowancePercentUsed(account, liveUsed);
  if (percent >= 95) return "warn95";
  if (percent >= 80) return "warn80";
  return "none";
}

/** Gets the account, creating it (free) on first use and rolling a due period. */
/** Hydrates `upstream_used_milli` for a batch of `cloud_accounts` rows from `cloud_upstream_credits`. */
export async function hydrateUpstreamCredits<T extends Pick<AccountRow, "user_id" | "period_start" | "upstream_used_milli">>(
  env: CloudDb,
  accounts: T[],
): Promise<T[]> {
  if (accounts.length === 0) return accounts;
  const userIdsJson = JSON.stringify([...new Set(accounts.map((account) => account.user_id))]);
  const res = await env.DB.prepare(
    "select user_id, period_start, used_milli from cloud_upstream_credits where user_id in (select value from json_each(?))",
  ).bind(userIdsJson).all<{ user_id: string; period_start: number; used_milli: number }>();
  const byUserPeriod = new Map((res.results ?? []).map((entry) => [`${entry.user_id}:${entry.period_start}`, entry.used_milli]));
  for (const account of accounts) {
    account.upstream_used_milli = byUserPeriod.get(`${account.user_id}:${account.period_start}`) ?? 0;
  }
  return accounts;
}

export async function loadAccount(env: CloudEnv, userId: string, now: number): Promise<AccountRow> {
  const [accountRes, upstreamRes] = await env.DB.batch([
    env.DB.prepare("select * from cloud_accounts where user_id = ?").bind(userId),
    env.DB.prepare("select period_start, used_milli from cloud_upstream_credits where user_id = ? and period_start = (select period_start from cloud_accounts where user_id = ?)").bind(userId, userId),
  ]);
  let account = (accountRes?.results?.[0] as AccountRow | undefined) ?? null;
  if (account) {
    const upstreamRow = (upstreamRes?.results?.[0] as { period_start: number; used_milli: number } | undefined) ?? null;
    account.upstream_used_milli = upstreamRow && upstreamRow.period_start === account.period_start ? upstreamRow.used_milli : 0;
  } else {
    const period = freePeriodFor(now);
    // A row first made after the account's deletion (a sign-in token works for up to an hour more, a webhook can come days
    // late) is a deleted account's from the start. The list of deletions forgets it after a day; its sign-up stays a week,
    // only under its hash. A block under the hash doesn't count: an owner's block while Clerk is down puts a live account there.
    await env.DB.prepare(`
      insert or ignore into cloud_accounts (user_id, plan, included_milli, period_start, period_end, created_at, updated_at, deleted_at)
      values (?1, 'free', ?2, ?3, ?4, ?5, ?5, coalesce((select deleted_at from account_erasures where user_id = ?1),
        case when exists (select 1 from cloud_signup_ips where user_id = ?6) then ?5 end))
    `).bind(userId, FREE_INCLUDED_MILLI, period.start, period.end, now, await deletedAccountKey(userId)).run();
    const [retryAccountRes, retryUpstreamRes] = await env.DB.batch([
      env.DB.prepare("select * from cloud_accounts where user_id = ?").bind(userId),
      env.DB.prepare("select period_start, used_milli from cloud_upstream_credits where user_id = ? and period_start = (select period_start from cloud_accounts where user_id = ?)").bind(userId, userId),
    ]);
    account = (retryAccountRes?.results?.[0] as AccountRow | undefined) ?? null;
    if (!account) throw new Error("cloud account row missing after insert");
    const retryUpstream = (retryUpstreamRes?.results?.[0] as { period_start: number; used_milli: number } | undefined) ?? null;
    account.upstream_used_milli = retryUpstream && retryUpstream.period_start === account.period_start ? retryUpstream.used_milli : 0;
    // Only on the account's first appearance, and only while the owner has testers waiting.
    if (account.created_at === now && account.deleted_at == null) await claimTesterInvites(env, userId, now);
  }
  return raiseFreeHours(env, await rollPeriodIfDue(env, account, now), now);
}

/**
 * The owner's lists of testers by email: the ADE Cloud iPhone's beta
 * (`phoneBeta.ts`), the DAEX Cloud Mac's (`macSwitch.ts`) and DAEX Upstream's
 * (`upstream.ts`). Each is a pair
 * of tables of one shape: the accounts on it (`user_id`, the `email` the
 * owner typed, `added_at`) and the emails no account had yet
 * (`email`, `added_at`, `checked_at`). One mechanism adds, claims, retries
 * and removes for all of them (`handleOwnerTesterList` in `phoneBeta.ts`).
 */
export type TesterList = {
  /** The accounts on the list. A constant, never input: it is put in the SQL. */
  table: "cloud_phone_beta" | "cloud_mac_testers" | "cloud_upstream_testers";
  /** The emails waiting for an account. */
  pendingTable: "cloud_phone_beta_pending" | "cloud_mac_testers_pending" | "cloud_upstream_testers_pending";
  /** The log and Sentry name of its events (`cloud.<event>_claimed`). */
  event: "phone_beta" | "mac_tester" | "upstream_tester";
};

export const PHONE_TESTERS: TesterList = { table: "cloud_phone_beta", pendingTable: "cloud_phone_beta_pending", event: "phone_beta" };
export const MAC_TESTERS: TesterList = { table: "cloud_mac_testers", pendingTable: "cloud_mac_testers_pending", event: "mac_tester" };
export const UPSTREAM_TESTERS: TesterList = { table: "cloud_upstream_testers", pendingTable: "cloud_upstream_testers_pending", event: "upstream_tester" };
const TESTER_LISTS: readonly TesterList[] = [PHONE_TESTERS, MAC_TESTERS, UPSTREAM_TESTERS];

/**
 * Puts `userId` on a tester list, keeping `email` (the address the owner
 * typed) when one is given and the one it had otherwise. Shared by the
 * owner's add, a waiting email's claim and its hourly retry. `whilePending`:
 * a claim adds only while that waiting email is still there, in the same
 * write, so an owner's remove during the Clerk lookup holds. The phone row's
 * `provider` is the tester's own pick (`phones.ts`): never set here.
 */
export function testerAddStatement(
  db: D1Database,
  list: TesterList,
  userId: string,
  email: string | null,
  now: number,
  { whilePending = false, maxPhones = null }: { whilePending?: boolean; maxPhones?: number | null } = {},
): D1PreparedStatement {
  if (list.table === "cloud_phone_beta" && maxPhones != null) {
    return db.prepare(`insert into cloud_phone_beta (user_id, email, added_at, max_phones) values (?, ?, ?, ?) on conflict(user_id) do update set email = coalesce(excluded.email, cloud_phone_beta.email), max_phones = excluded.max_phones`)
      .bind(userId, email, now, maxPhones);
  }
  if (whilePending && list.table === "cloud_phone_beta") {
    return db.prepare(`insert into cloud_phone_beta (user_id, email, added_at, max_phones) select ?, ?, ?, max_phones from cloud_phone_beta_pending where email = ? on conflict(user_id) do update set email = coalesce(excluded.email, cloud_phone_beta.email), max_phones = max(cloud_phone_beta.max_phones, excluded.max_phones)`)
      .bind(userId, email, now, email);
  }
  const upsert = `on conflict(user_id) do update set email = coalesce(excluded.email, ${list.table}.email)`;
  return whilePending
    ? db.prepare(`insert into ${list.table} (user_id, email, added_at) select ?, ?, ? from ${list.pendingTable} where email = ? ${upsert}`)
      .bind(userId, email, now, email)
    : db.prepare(`insert into ${list.table} (user_id, email, added_at) values (?, ?, ?) ${upsert}`).bind(userId, email, now);
}

/**
 * The owner adds testers by email, before or after they sign up. An email no
 * ADE account had yet waits in its list's pending table; the account that
 * first appears with it moves onto the list here. Its email is read from
 * Clerk once, and only while some email waits on some list, so an account
 * read never asks Clerk. Best effort: a failure leaves the email waiting and
 * reports it; the owner check asks Clerk again for each waiting email
 * (`resolvePendingTesters` in `phoneBeta.ts`), so a failed read or an
 * address verified later still lands.
 */
async function claimTesterInvites(env: CloudEnv, userId: string, now: number): Promise<void> {
  try {
    const waitingLists: TesterList[] = [];
    for (const list of TESTER_LISTS) {
      // A list whose table isn't there yet (a Worker ahead of its migration) is skipped, never a failed sign-up.
      const waiting = await env.DB.prepare(`select 1 as waiting from ${list.pendingTable} limit 1`).first<{ waiting: number }>().catch((error: unknown) => {
        reportCloudFailure("cloud.tester_list_unreadable", { list: list.event, message: error instanceof Error ? error.message : "unknown" });
        return null;
      });
      if (waiting) waitingLists.push(list);
    }
    if (!waitingLists.length) return;
    const user = await readClerkUser(env, userId);
    const emails = (user?.emails ?? []).map((email) => email.trim().toLowerCase()).filter(Boolean);
    if (!emails.length) return;
    for (const list of waitingLists) {
      const found = await env.DB.prepare(`select email from ${list.pendingTable} where email in (select value from json_each(?)) limit 1`)
        .bind(JSON.stringify(emails)).first<{ email: string }>();
      if (!found) continue;
      await env.DB.batch([
        testerAddStatement(env.DB, list, userId, found.email, now, { whilePending: true }),
        env.DB.prepare(`delete from ${list.pendingTable} where email = ?`).bind(found.email),
      ]);
      logCloud(`cloud.${list.event}_claimed`, { userId });
    }
  } catch (error) {
    reportCloudFailure("cloud.phone_beta_claim_failed", { userId, message: error instanceof Error ? error.message : "unknown" });
  }
}

/**
 * A free period that began on fewer hours than the free plan has now (a
 * release raised them, as Cloud 7 did from 50 to 100) gets the new number at
 * once: more hours never hurt, and the plan line and the hours line then
 * agree. Only an account with the free plan's hours: one refused them or held
 * by the GitHub rules has 0 and keeps it. Its hour warnings clear: they
 * were for the smaller number. Paid periods keep their own hours
 * (`old_plan_terms`). Held to the row it read, so a refusal written meanwhile
 * wins.
 */
async function raiseFreeHours(env: CloudEnv, account: AccountRow, now: number): Promise<AccountRow> {
  if (account.plan !== "free" || isCompAccount(account) || account.free_refused_at != null || account.free_github_hold != null) return account;
  if (account.included_milli <= 0 || account.included_milli >= FREE_INCLUDED_MILLI) return account;
  const raised = await env.DB.prepare(`
    update cloud_accounts set included_milli = ?,
      warned_80_at = null, warned_95_at = null, warned_zero_at = null, hours_restored_at = case when warned_zero_at is not null then ? else hours_restored_at end, updated_at = ?
    where user_id = ? and plan = 'free' and comp_plan is null and free_refused_at is null and free_github_hold is null and included_milli = ? and period_start = ?
  `).bind(FREE_INCLUDED_MILLI, now, now, account.user_id, account.included_milli, account.period_start).run();
  if ((raised.meta?.changes ?? 0) !== 1) return account;
  logCloud("cloud.free_hours_raised", { userId: account.user_id, from: account.included_milli, to: FREE_INCLUDED_MILLI });
  return {
    ...account,
    included_milli: FREE_INCLUDED_MILLI,
    warned_80_at: null,
    warned_95_at: null,
    warned_zero_at: null,
    hours_restored_at: account.warned_zero_at != null ? now : account.hours_restored_at,
    updated_at: now,
  };
}

/** `included: "free"`: the free plan's hours, which an account refused the free plan doesn't get (`freePlan.ts`). */
type FreshPeriod = { plan: "free" | "paid"; start: number; end: number; included: "free" | number };

/**
 * Settles what's open into the period that's ending, then starts `next`,
 * resetting warnings. What the ending period drew from earned hours is
 * settled in the same batch, once: the statement is held to the period it
 * read, so two rolls racing each other draw once. `stashEarnedDraw` keeps that
 * draw aside too, for a failed payment whose period may still be restored.
 * `heldToPeriod` (a roll): the start itself is held to the period read too, so
 * a second roll of the same period changes nothing (it would wipe what the new
 * period used since), and the row is answered as it is after the batch.
 */
type FreshPeriodOptions = {
  stashEarnedDraw?: boolean;
  heldToPeriod?: boolean;
  /** Atomic CAS guard + column updates folded into the single period-start `UPDATE cloud_accounts`. */
  planChangeGuard?: {
    extras: ReadonlyArray<[keyof AccountRow, unknown]>;
    restoreSamePeriodUsedMilli?: number;
    expiredBy?: number;
    requireNotBlocked?: boolean;
    ownerLog?: CloudCompOwnerLog;
  };
};

/** Guarded `cloud_owner_log` insert that commits iff the enclosing CAS guard matches the live row. */
function guardedOwnerLogStatement(
  env: CloudEnv,
  userId: string,
  now: number,
  ownerLog: CloudCompOwnerLog,
  guard: { sql: string; binds: Array<string | number | null> },
): D1PreparedStatement {
  return env.DB.prepare(`
    insert into cloud_owner_log (at, action, user_id, detail)
    select ?, ?, ?, ? where exists (select 1 from cloud_accounts where ${guard.sql})
  `).bind(now, ownerLog.action, userId, JSON.stringify(ownerLog.detail), ...guard.binds);
}

/** Optimistic CAS guard shared by period resets, Stripe plan changes, and comp changes. */
function planChangeCasGuard(
  account: AccountRow,
  options?: { expiredBy?: number; requireNotBlocked?: boolean },
): { sql: string; binds: Array<string | number | null> } {
  const parts = [
    "user_id = ?",
    "period_start = ?",
    "plan = ?",
    "paid_plan = ?",
    "coalesce(stripe_status, '') = ?",
    "coalesce(stripe_subscription_id, '') = ?",
    "coalesce(comp_plan, '') = ?",
  ];
  const binds: Array<string | number | null> = [
    account.user_id,
    account.period_start,
    account.plan,
    account.paid_plan,
    account.stripe_status ?? "",
    account.stripe_subscription_id ?? "",
    account.comp_plan ?? "",
  ];
  if (options?.expiredBy !== undefined) {
    parts.push("comp_until is not null and comp_until <= ?");
    binds.push(options.expiredBy);
  }
  if (options?.requireNotBlocked) {
    parts.push("not exists (select 1 from cloud_blocks where user_id = cloud_accounts.user_id)");
  }
  return { sql: parts.join(" and "), binds };
}

async function startFreshPeriod(
  env: CloudEnv,
  account: AccountRow,
  next: FreshPeriod,
  now: number,
  alongside: D1PreparedStatement[] = [],
  options: FreshPeriodOptions = {},
): Promise<{ account: AccountRow; applied: boolean }> {
  const computers = await listComputers(env, account.user_id);
  const statements: D1PreparedStatement[] = [];
  const planGuard = options.planChangeGuard;
  // Every statement in this batch shares one optimistic CAS predicate so if
  // another request changed `period_start`, `plan`, `stripe_status`,
  // `stripe_subscription_id`, or `comp_plan`, zero settlements, earned draws, or resets commit.
  const cas = planGuard
    ? planChangeCasGuard(account, { expiredBy: planGuard.expiredBy, requireNotBlocked: planGuard.requireNotBlocked })
    : { sql: "user_id = ? and period_start = ? and coalesce(comp_plan, '') = ?", binds: [account.user_id, account.period_start, account.comp_plan ?? ""] as Array<string | number | null> };
  const accountGuardSql = cas.sql;
  const accountGuardBinds = cas.binds;
  const accountExistsSql = `exists (select 1 from cloud_accounts where ${accountGuardSql})`;
  // Each held to the row as read: a stop or a price move that charged the stretch since (a request, the
  // Mac tick beside the minute tick) is never charged again, and its new stretch isn't restarted.
  // Open stretches restart at the boundary (a free update window keeps its future start); a Mac's at its last whole minute charged.
  for (const computer of computers) {
    if (computer.awake_since == null || computer.awake_since > now) continue;
    const read = statusGuard(computer);
    const guard: StatusGuard = {
      sql: `${read.sql} and ${accountExistsSql}`,
      binds: [...read.binds, ...accountGuardBinds],
    };
    statements.push(
      ...settleStatements(env, computer, now, guard, { partial: true }),
      env.DB.prepare(`
        update cloud_computers set awake_since = case when provider = 'nomac' then awake_since + ((cast(? as integer) - awake_since) / 60000) * 60000 else ? end
        where instance_id = ? and ${guard.sql}
      `).bind(now, now, computer.instance_id, ...guard.binds),
    );
  }
  // A running credits phone's minutes its provider hasn't billed yet go into the ending period, at its time
  // so far, before the earned draw reads `used_milli`; its later answers add nothing to the new period
  // (`phoneCreditStatements` counts a phone only in the period it started). Held to the same account CAS
  // guard as the period reset, so two racing rolls or plan changes add them once; the phones' marks only grow.
  const phonePeriod = [account.user_id, account.period_start] as const;
  const phoneMilliAt = phoneCreditMilliAtSql(now);
  statements.push(env.DB.prepare(`
    update cloud_accounts set used_milli = used_milli + coalesce((
      select sum(max(0, ${phoneMilliAt} - credited_milli)) from cloud_phones
      where user_id = ? and state = 'live' and credits = 1 and created_at >= ?
    ), 0)
    where ${accountGuardSql}
  `).bind(...phonePeriod, ...accountGuardBinds));
  statements.push(env.DB.prepare(`
    update cloud_phones set credited_milli = max(credited_milli, ${phoneMilliAt})
    where user_id = ? and state = 'live' and credits = 1 and created_at >= ?
      and ${accountExistsSql}
  `).bind(...phonePeriod, ...accountGuardBinds));
  // A running simulator build's time so far, by the same rule (`phoneBuildMeter.ts`). It isn't stopped: it ends within its granted time.
  const buildMilliAt = buildCreditMilliAtSql(now);
  statements.push(env.DB.prepare(`
    update cloud_accounts set used_milli = used_milli + coalesce((
      select sum(max(0, ${buildMilliAt} - credited_milli)) from cloud_phone_builds
      where user_id = ? and ended_at is null and credits = 1 and started_at >= ?
    ), 0)
    where ${accountGuardSql}
  `).bind(...phonePeriod, ...accountGuardBinds));
  statements.push(env.DB.prepare(`
    update cloud_phone_builds set credited_milli = max(credited_milli, ${buildMilliAt})
    where user_id = ? and ended_at is null and credits = 1 and started_at >= ?
      and ${accountExistsSql}
  `).bind(...phonePeriod, ...accountGuardBinds));
  // Cross-period live phones stop billing once `period_start` advances; mark them due immediately
  // so the 1-minute tick (`stopPhonesDue`) and Revyl calls stop them instead of letting them run unbilled.
  statements.push(env.DB.prepare(`
    update cloud_phones set stop_at = min(coalesce(stop_at, ?), ?)
    where user_id = ? and state = 'live' and credits = 1 and created_at < ?
      and ${accountExistsSql}
  `).bind(now, now, account.user_id, next.start, ...accountGuardBinds));
  // Live DAEX Cloud Verify runs: settle accrued unbilled credits into the ending period
  // before `EARNED_DRAW_SQL` and `used_milli = 0`, guarded by the same account CAS predicate.
  const verifyAccruedAt = `min(reserved_milli, ((max(0, cast(${now} as integer) - coalesce(started_at, cast(${now} as integer))) + 999) / 1000 * rate_milli + 3599) / 3600)`;
  statements.push(env.DB.prepare(`
    update cloud_accounts set used_milli = used_milli + coalesce((
      select sum(max(0, max(credits_milli, case when status = 'running' then ${verifyAccruedAt} else credits_milli end) - billed_milli))
      from cloud_verify_runs
      where user_id = ? and (credits_milli > billed_milli or (status = 'running' and rate_milli > 0 and reserved_milli > billed_milli))
    ), 0)
    where ${accountGuardSql}
  `).bind(account.user_id, ...accountGuardBinds));
  statements.push(env.DB.prepare(`
    update cloud_verify_runs
    set credits_milli = max(credits_milli, case when status = 'running' then ${verifyAccruedAt} else credits_milli end),
        billed_milli = max(billed_milli, max(credits_milli, case when status = 'running' then ${verifyAccruedAt} else credits_milli end))
    where user_id = ? and (credits_milli > billed_milli or (status = 'running' and rate_milli > 0 and reserved_milli > billed_milli))
      and ${accountExistsSql}
  `).bind(account.user_id, ...accountGuardBinds));
  // After the settles above, before `used_milli` resets below; both columns read the row as it was.
  statements.push(env.DB.prepare(`
    update cloud_accounts set earned_used_milli = earned_used_milli + ${EARNED_DRAW_SQL}
      ${options.stashEarnedDraw ? `, past_due_earned_milli = ${EARNED_DRAW_SQL}` : ""}
    where ${accountGuardSql}
  `).bind(...accountGuardBinds));
  // The links of chats to phones before the new period (`cloud_phone_chats`): `chatUse` reads the current one only.
  // Run immediately before the period reset while `accountGuardSql` still matches iff the reset will succeed.
  statements.push(env.DB.prepare(`
    delete from cloud_phone_chats where user_id = ?
      and (phone_id in (select phone_id from cloud_phones where user_id = ? and created_at < ?)
        or phone_id in (select 'build:' || id from cloud_phone_builds where user_id = ? and started_at < ?))
      and ${accountExistsSql}
  `).bind(account.user_id, account.user_id, next.start, account.user_id, next.start, ...accountGuardBinds));
  const restored = account.warned_zero_at != null ? now : account.hours_restored_at;
  // A refusal written since `account` was read still holds: the free hours are read from the row.
  const included = next.included === "free" ? `case when free_refused_at is not null or free_github_hold is not null then 0 else ${FREE_INCLUDED_MILLI} end` : "?";
  const extraSetSql = planGuard
    ? [
      ...planGuard.extras.map(([column]) => `, ${column} = ?`),
      ...(planGuard.restoreSamePeriodUsedMilli !== undefined
        ? [", earned_used_milli = max(0, earned_used_milli - coalesce(past_due_earned_milli, 0)), past_due_earned_milli = null"]
        : []),
    ].join("")
    : "";
  const extraSetBinds = planGuard ? planGuard.extras.map(([, value]) => value) : [];
  const usedValue = planGuard?.restoreSamePeriodUsedMilli ?? 0;
  const resetWhereSql = planGuard || options.heldToPeriod ? accountGuardSql : "user_id = ?";
  const resetWhereBinds = planGuard || options.heldToPeriod ? accountGuardBinds : [account.user_id];
  if (planGuard?.ownerLog) {
    statements.push(guardedOwnerLogStatement(env, account.user_id, now, planGuard.ownerLog, cas));
  }
  const startStmtIndex = statements.length;
  statements.push(env.DB.prepare(`
    update cloud_accounts set plan = ?, included_milli = ${included},
      used_milli = ?, period_start = ?, period_end = ?, old_plan_terms = 0,
      warned_80_at = null, warned_95_at = null, warned_zero_at = null, hours_restored_at = ?, updated_at = ?${extraSetSql}
    where ${resetWhereSql}
  `).bind(
    next.plan,
    ...(next.included === "free" ? [] : [next.included]),
    usedValue,
    next.start,
    next.end,
    restored,
    now,
    ...extraSetBinds,
    ...resetWhereBinds,
  ));
  // One batch: a retry decides from these columns, so half of a change could never be finished.
  const results = await env.DB.batch([...statements, ...alongside]);
  const applied = (results[startStmtIndex]?.meta?.changes ?? 0) > 0;
  if (options.heldToPeriod || planGuard) {
    // This roll's start, or the one that started the next period first.
    const [accountRead, upstreamRead] = await env.DB.batch([
      env.DB.prepare("select * from cloud_accounts where user_id = ?").bind(account.user_id),
      env.DB.prepare("select period_start, used_milli from cloud_upstream_credits where user_id = ? and period_start = (select period_start from cloud_accounts where user_id = ?)")
        .bind(account.user_id, account.user_id),
    ]);
    const current = (accountRead?.results as AccountRow[] | undefined)?.[0];
    if (!current) throw new Error("cloud account row missing after a period start");
    const upstreamRow = (upstreamRead?.results as Array<{ period_start: number; used_milli: number }> | undefined)?.[0];
    current.upstream_used_milli = upstreamRow && upstreamRow.period_start === current.period_start ? upstreamRow.used_milli : 0;
    return { account: current, applied };
  }
  const after = await env.DB.prepare("select earned_used_milli, past_due_earned_milli, included_milli from cloud_accounts where user_id = ?")
    .bind(account.user_id).first<Pick<AccountRow, "earned_used_milli" | "past_due_earned_milli" | "included_milli">>();
  // The batch just wrote this row.
  if (!after) throw new Error("cloud account row missing after a period start");
  return {
    applied,
    account: {
      ...account,
      plan: next.plan,
      included_milli: after.included_milli,
      earned_used_milli: after.earned_used_milli,
      past_due_earned_milli: after.past_due_earned_milli,
      used_milli: 0,
      upstream_used_milli: 0,
      period_start: next.start,
      period_end: next.end,
      old_plan_terms: 0,
      warned_80_at: null,
      warned_95_at: null,
      warned_zero_at: null,
      hours_restored_at: restored,
      updated_at: now,
    },
  };
}

/**
 * Free periods, gifted plans without a live Stripe renewal, and paid plans
 * cancelled at period end roll here. A live Stripe-paid renewal waits for the
 * Stripe webhook so its dates come from Stripe.
 */
export async function rollPeriodIfDue(env: CloudEnv, account: AccountRow, now: number): Promise<AccountRow> {
  if (account.period_end > now) return account;
  const comp = compPlanOf(account);
  // An expired gift must never roll another gifted month; `expireAccountComps` ends it cleanly.
  if (comp != null && account.comp_until != null && account.comp_until <= now) return account;
  const cancelled = account.plan === "paid" && account.cancel_at_period_end === 1;
  // A live Stripe subscription lets Stripe's renewal roll the period (including a gift stacked on top).
  if (stripeRules(account) === "paid" && !cancelled) return account;
  const period = comp != null ? monthlyPeriodFor(account.comp_granted_at ?? account.period_start, now) : freePeriodFor(now);
  const included: number | "free" = comp != null ? CLOUD_PLANS[comp].includedMilli : "free";
  // `past_due` stays a paid account underneath: only a cancel ends the plan here.
  const nextPlan = cancelled ? "free" : account.plan === "paid" ? "paid" : "free";
  // The cancel ends only with this roll's period: a roll that lost to another, or to a new plan, changes nothing.
  return (await startFreshPeriod(env, account, { plan: nextPlan, start: period.start, end: period.end, included }, now, cancelled ? [
    env.DB.prepare("update cloud_accounts set cancel_at_period_end = 0, extra_enabled = 0, stripe_status = null, updated_at = ? where user_id = ? and cancel_at_period_end = 1 and plan = 'free'")
      .bind(now, account.user_id),
  ] : [], { heldToPeriod: true })).account;
}

export type CloudPlanChange = {
  plan?: "free" | "paid";
  /** Which paid plan the subscription's plan item is. */
  paidPlan?: CloudPaidPlanId;
  periodStart?: number;
  periodEnd?: number;
  stripeCustomerId?: string | null;
  stripeSubscriptionId?: string | null;
  stripeStatus?: string | null;
  cancelAtPeriodEnd?: boolean;
  extraEnabled?: boolean;
  /** Clear any active owner-gifted plan (when the user starts paying via Stripe). */
  clearComp?: boolean;
};

type PlanTransition = {
  kind: "past_due" | "restored_same_period" | "restored_new_period" | "to_paid" | "to_free" | "renewal";
  next: FreshPeriod;
};

/** Which fresh period a plan change starts, or null when it starts none. */
function planTransition(
  account: AccountRow,
  change: CloudPlanChange,
  state: { nextPlan: "free" | "paid"; nextPaidPlan: CloudPaidPlanId; nextComp: CloudPaidPlanId | null; wasPastDue: boolean; isPastDue: boolean; now: number },
): PlanTransition | null {
  const { nextPlan, nextPaidPlan, nextComp, wasPastDue, isPastDue, now } = state;
  const effectivePaid: CloudPaidPlanId = nextComp && PAID_PLAN_RANK[nextComp] > PAID_PLAN_RANK[nextPaidPlan] ? nextComp : nextPaidPlan;
  const paidIncluded = CLOUD_PLANS[effectivePaid].includedMilli;
  const free = freePeriodFor(now);
  if (!wasPastDue && isPastDue && account.plan === "paid") {
    // An active gift keeps the account on its gifted credits even if an underlying Stripe subscription goes past due.
    if (nextComp) return null;
    return { kind: "past_due", next: { plan: "paid", start: free.start, end: free.end, included: "free" } };
  }
  if (wasPastDue && !isPastDue && nextPlan === "paid") {
    const stashEnd = account.past_due_period_end;
    // If a gift kept the period open through `past_due` (so no stash was written) and Stripe recovers the same period, keep its usage.
    if (stashEnd == null && (change.periodStart === undefined || change.periodStart === account.period_start)) {
      return null;
    }
    const end = change.periodEnd ?? stashEnd ?? free.end;
    return stashEnd != null && stashEnd > now && end === stashEnd
      // The same period comes back with the hours it had when the payment failed (an upgrade
      // mid-period changed them); a stash from before that column falls back to the plan's.
      ? { kind: "restored_same_period", next: { plan: "paid", start: change.periodStart ?? account.period_start, end, included: nextComp ? paidIncluded : account.past_due_included_milli ?? CLOUD_PLANS[nextPaidPlan].includedMilli } }
      : { kind: "restored_new_period", next: { plan: "paid", start: change.periodStart ?? now, end, included: paidIncluded } };
  }
  if (account.plan === "free" && nextPlan === "paid") {
    return { kind: "to_paid", next: { plan: "paid", start: change.periodStart ?? now, end: change.periodEnd ?? free.end, included: paidIncluded } };
  }
  if (account.plan === "paid" && nextPlan === "free") {
    // An active gift keeps the account on its gifted plan and monthly period when an old Stripe subscription ends.
    if (nextComp) return null;
    return { kind: "to_free", next: { plan: "free", start: free.start, end: free.end, included: "free" } };
  }
  if (nextPlan === "paid" && change.periodStart !== undefined && change.periodStart !== account.period_start && !isPastDue) {
    return { kind: "renewal", next: { plan: "paid", start: change.periodStart, end: change.periodEnd ?? account.period_end, included: paidIncluded } };
  }
  return null;
}

/**
 * The one place a plan changes; the Stripe webhook calls this. Fields left out
 * keep their value. Free to paid and paid to free each start fresh hours, a
 * renewal (a new `periodStart`) starts the plan's fresh hours, `past_due`
 * drops to free rules with fresh hours and turns extra hours off, and a later
 * paid invoice restores what the account had used if the same period is still
 * running. Plus to Pro gives Pro's hours now and keeps the hours used; Pro to
 * Plus waits for the next period (`paid_plan_next`).
 */
export async function applyCloudPlanChange(env: CloudEnv, userId: string, change: CloudPlanChange, now = Date.now()): Promise<AccountRow> {
  // Retry once on an optimistic CAS conflict against a concurrent period roll or plan webhook.
  for (let attempt = 0; attempt < 3; attempt += 1) {
    const account = await loadAccount(env, userId, now);
    const nextPlan = change.plan ?? account.plan;
    const nextStripeStatus = change.stripeStatus === undefined ? account.stripe_status : change.stripeStatus;
    const wasPastDue = account.stripe_status === "past_due";
    const isPastDue = nextStripeStatus === "past_due";
    const currentPaidPlan = paidPlanOf(account);
    const requestedPaidPlan = change.paidPlan ?? currentPaidPlan;
    const clearingComp = change.clearComp === true && isCompAccount(account);
    const nextComp = clearingComp ? null : compPlanOf(account);
    // A downgrade waits for the next period: the person paid for the higher plan's hours and disk until then.
    const newPeriod = change.periodStart !== undefined && change.periodStart !== account.period_start;
    const deferDowngrade = account.plan === "paid" && nextPlan === "paid" && !wasPastDue && !isPastDue
      && isPaidDowngrade(currentPaidPlan, requestedPaidPlan) && !newPeriod;
    const nextPaidPlan: CloudPaidPlanId = deferDowngrade ? currentPaidPlan : requestedPaidPlan;
    /** A new billing period: nothing is reported or owed in it yet. */
    const clearExtraReports: Array<[keyof AccountRow, unknown]> = [["extra_reported_milli", 0], ["extra_owed_milli", 0]];

    const extras: Array<[keyof AccountRow, unknown]> = [];
    if (change.stripeCustomerId !== undefined) extras.push(["stripe_customer_id", change.stripeCustomerId]);
    if (change.stripeSubscriptionId !== undefined) extras.push(["stripe_subscription_id", change.stripeSubscriptionId]);
    if (change.stripeStatus !== undefined) extras.push(["stripe_status", change.stripeStatus]);
    if (change.cancelAtPeriodEnd !== undefined) extras.push(["cancel_at_period_end", change.cancelAtPeriodEnd ? 1 : 0]);
    if (nextPaidPlan !== account.paid_plan) extras.push(["paid_plan", nextPaidPlan]);
    if (clearingComp) {
      extras.push(["comp_plan", null], ["comp_until", null], ["comp_note", null], ["comp_granted_at", null]);
    }
    if (deferDowngrade) {
      if (account.paid_plan_next !== requestedPaidPlan) extras.push(["paid_plan_next", requestedPaidPlan]);
    } else if ((change.paidPlan !== undefined || nextPlan === "free") && account.paid_plan_next != null) {
      // The new period began, the person went back to the higher plan, or the plan ended.
      extras.push(["paid_plan_next", null]);
    }

    const transition = planTransition(account, change, { nextPlan, nextPaidPlan, nextComp, wasPastDue, isPastDue, now });
    // When an underlying Stripe subscription ends or goes past due under an active gift, update `plan` / `extra_enabled`
    // without touching the gifted period or credits.
    if (!transition && nextPlan !== account.plan) {
      extras.push(["plan", nextPlan]);
      if (nextPlan === "free") extras.push(["extra_enabled", 0]);
    }
    if (!transition && !wasPastDue && isPastDue && account.plan === "paid") {
      extras.push(["extra_enabled", 0]);
    }
    if (transition?.kind === "past_due") {
      // Read before the fresh start replaces them: a later paid invoice restores these.
      // Include live unsettled Cloud iPhone AND Cloud Verify credits so `startFreshPeriod` advancing
      // `billed_milli` never erases them across `past_due` -> `restored_same_period`.
      const verifyAccruedNow = `min(reserved_milli, ((max(0, cast(${now} as integer) - coalesce(started_at, cast(${now} as integer))) + 999) / 1000 * rate_milli + 3599) / 3600)`;
      const [computersNow, unsettledPhones, unsettledVerifyRow] = await Promise.all([
        listComputers(env, userId),
        unsettledPhoneMilli(env, account, now),
        env.DB.prepare(`
          select coalesce(sum(max(0, max(credits_milli, case when status = 'running' then ${verifyAccruedNow} else credits_milli end) - billed_milli)), 0) as unbilled
          from cloud_verify_runs
          where user_id = ? and (credits_milli > billed_milli or (status = 'running' and rate_milli > 0 and reserved_milli > billed_milli))
        `).bind(userId).first<{ unbilled: number }>(),
      ]);
      const stashUsed = liveUsedMilli(account, computersNow, now) + unsettledPhones + Math.max(0, unsettledVerifyRow?.unbilled ?? 0);
      const stashPeriodEnd = change.periodEnd ?? account.period_end;
      // Extra hours go off here, but what was already used is still owed.
      const owed = extraActive(account) ? extraOwedMilli(account, stashUsed) : account.extra_owed_milli;
      extras.push(["past_due_used_milli", stashUsed], ["past_due_period_end", stashPeriodEnd], ["past_due_included_milli", account.included_milli], ["extra_enabled", 0], ["extra_owed_milli", owed]);
    }
    let restoreSamePeriodUsedMilli: number | undefined;
    switch (transition?.kind) {
      case "restored_same_period":
        restoreSamePeriodUsedMilli = account.past_due_used_milli ?? 0;
        extras.push(["past_due_used_milli", null], ["past_due_period_end", null], ["past_due_included_milli", null], ["billing_restored_at", now]);
        break;
      case "restored_new_period":
        extras.push(...clearExtraReports, ["past_due_used_milli", null], ["past_due_period_end", null], ["past_due_included_milli", null], ["past_due_earned_milli", null], ["billing_restored_at", now]);
        break;
      case "to_paid":
      case "renewal":
        extras.push(...clearExtraReports);
        break;
      case "to_free":
        extras.push(["extra_enabled", 0]);
        break;
    }
    // An upgrade, back to the higher plan, or leaving a stacked gift inside a running period: the
    // hours used stay, and the plan's hours change now. An upgrade at 0 hours
    // gives hours back, so the warnings start over.
    if (!transition && nextPlan === "paid" && account.plan === "paid" && !isPastDue && (nextPaidPlan !== account.paid_plan || clearingComp)) {
      const targetPlan = nextComp ?? nextPaidPlan;
      const included = nextComp ? Math.max(CLOUD_PLANS[nextPaidPlan].includedMilli, CLOUD_PLANS[nextComp].includedMilli) : CLOUD_PLANS[targetPlan].includedMilli;
      extras.push(["included_milli", included]);
      if (included > account.included_milli) {
        extras.push(["warned_80_at", null], ["warned_95_at", null], ["warned_zero_at", null]);
        if (account.warned_zero_at != null) extras.push(["hours_restored_at", now]);
      }
    }

    if (change.extraEnabled !== undefined && nextPlan === "paid" && !isPastDue) extras.push(["extra_enabled", change.extraEnabled ? 1 : 0]);
    if (transition) {
      const started = await startFreshPeriod(env, account, transition.next, now, [], {
        stashEarnedDraw: transition.kind === "past_due",
        planChangeGuard: { extras, restoreSamePeriodUsedMilli },
      });
      if (!started.applied && attempt < 2) continue;
      if (started.applied || nextPaidPlan !== account.paid_plan || nextStripeStatus !== account.stripe_status || clearingComp) {
        await diskDayStatement(env, started.account, now).run();
      }
      return started.account;
    }
    if (extras.length) {
      const sets = extras.map(([column]) => `${column} = ?`).join(", ");
      const guard = planChangeCasGuard(account);
      const updated = await env.DB.prepare(`update cloud_accounts set ${sets}, updated_at = ? where ${guard.sql}`)
        .bind(...extras.map(([, value]) => value), now, ...guard.binds).run();
      if ((updated.meta?.changes ?? 0) === 0 && attempt < 2) continue;
    }
    const after = (await env.DB.prepare("select * from cloud_accounts where user_id = ?").bind(userId).first<AccountRow>()) ?? account;
    // Today's disk-day follows the plan as it is now (its free-use mark, for the owner's cost report).
    if (nextPaidPlan !== account.paid_plan || nextStripeStatus !== account.stripe_status || clearingComp) {
      await diskDayStatement(env, after, now).run();
    }
    return after;
  }
  return await loadAccount(env, userId, now);
}

export type CloudCompChange =
  | { compPlan: CloudPaidPlanId; compUntil: number | null; compNote: string | null; force?: boolean }
  | { compPlan: null; expiredBy?: number };

export type CloudCompOwnerLog = { action: string; detail: Record<string, unknown> };

/**
 * Grants, updates, or revokes an owner-gifted plan (`ownerAccounts.ts`) through
 * the same atomic period-roll and CAS guard as Stripe plan changes. Never
 * modifies Stripe columns.
 */
export async function applyCloudCompChange(
  env: CloudEnv,
  userId: string,
  change: CloudCompChange,
  now = Date.now(),
  ownerLog?: CloudCompOwnerLog,
): Promise<{ before: AccountRow; after: AccountRow; applied: boolean; conflict?: string; retryExhausted?: boolean }> {
  for (let attempt = 0; attempt < 3; attempt += 1) {
    const account = await loadAccount(env, userId, now);
    const prevComp = compPlanOf(account);
    const underlyingStripePaid = stripeRules(account) === "paid";
    const extras: Array<[keyof AccountRow, unknown]> = [];
    let freshPeriod: FreshPeriod | null = null;
    let expiredBy: number | undefined;
    let requireNotBlocked = false;

    if (change.compPlan == null) {
      if (prevComp == null) return { before: account, after: account, applied: false };
      if (change.expiredBy !== undefined) {
        if (account.comp_until == null || account.comp_until > change.expiredBy) {
          return { before: account, after: account, applied: false };
        }
        expiredBy = change.expiredBy;
      }
      extras.push(["comp_plan", null], ["comp_until", null], ["comp_note", null], ["comp_granted_at", null]);
      if (!underlyingStripePaid) {
        const free = freePeriodFor(now);
        extras.push(["extra_reported_milli", 0], ["extra_owed_milli", 0]);
        freshPeriod = { plan: account.plan, start: free.start, end: free.end, included: "free" };
      } else {
        // Preserve gift-covered usage without double-counting extra hours already billed to Stripe before the gift.
        const liveUsed = liveUsedMilli(account, await listComputers(env, userId), now) + await unsettledPhoneMilli(env, account, now);
        const alreadyBilled = Math.max(account.extra_reported_milli, account.extra_owed_milli, 0);
        const stripeIncluded = CLOUD_PLANS[paidPlanOf(account)].includedMilli;
        extras.push(["included_milli", Math.max(stripeIncluded, Math.min(account.included_milli, Math.max(0, liveUsed - alreadyBilled)))]);
      }
    } else {
      const nextComp = change.compPlan;
      requireNotBlocked = true;
      if (await env.DB.prepare("select 1 as one from cloud_blocks where user_id = ? limit 1").bind(userId).first()) {
        return { before: account, after: account, applied: false, conflict: "This account is blocked." };
      }
      // Re-checked inside the CAS loop (including retries) so a concurrent Checkout completion can never bypass the Stripe guard.
      if (account.plan === "paid" && account.stripe_subscription_id != null) {
        const stripePlan = paidPlanOf(account);
        if (!change.force) {
          return {
            before: account,
            after: account,
            applied: false,
            conflict: `This account is already paying for ${stripePlan} on Stripe (status: ${account.stripe_status ?? "active"}). Cancel their Stripe subscription first so they aren't still charged, or pass --force to stack a gift on top.`,
          };
        }
        if (PAID_PLAN_RANK[nextComp] <= PAID_PLAN_RANK[stripePlan]) {
          return {
            before: account,
            after: account,
            applied: false,
            conflict: `This account is already paying for ${stripePlan} on Stripe, which is equal to or higher than ${nextComp}. Cancel their Stripe subscription first instead of stacking a lower gift.`,
          };
        }
      }
      const included = CLOUD_PLANS[nextComp].includedMilli;
      const grantedAt = prevComp != null ? (account.comp_granted_at ?? now) : now;
      extras.push(
        ["comp_plan", nextComp],
        ["comp_until", change.compUntil],
        ["comp_note", change.compNote],
        ["comp_granted_at", grantedAt],
        // Applying a real gift clears any older `act-as` test so nothing shadows the gift.
        ["test_plan", null],
        ["test_computers", null],
        ["test_hours_milli", null],
        ["test_until", null],
        ["test_note", null],
      );
      // Coming from Free (or past_due) into a gifted plan starts a fresh monthly cycle anchored on now.
      if (prevComp == null && !underlyingStripePaid) {
        const period = monthlyPeriodFor(now, now);
        extras.push(["extra_reported_milli", 0], ["extra_owed_milli", 0]);
        freshPeriod = { plan: account.plan, start: period.start, end: period.end, included };
      } else {
        const targetIncluded = underlyingStripePaid ? Math.max(included, CLOUD_PLANS[paidPlanOf(account)].includedMilli) : included;
        extras.push(["included_milli", targetIncluded]);
        if (targetIncluded > account.included_milli) {
          extras.push(["warned_80_at", null], ["warned_95_at", null], ["warned_zero_at", null]);
          if (account.warned_zero_at != null) extras.push(["hours_restored_at", now]);
        }
      }
    }

    let applied = false;
    let after = account;
    if (freshPeriod) {
      const started = await startFreshPeriod(env, account, freshPeriod, now, [], {
        planChangeGuard: { extras, expiredBy, requireNotBlocked, ownerLog },
      });
      applied = started.applied;
      after = started.account;
    } else {
      const sets = extras.map(([column]) => `${column} = ?`).join(", ");
      const guard = planChangeCasGuard(account, { expiredBy, requireNotBlocked });
      const updateStmt = env.DB.prepare(`update cloud_accounts set ${sets}, updated_at = ? where ${guard.sql}`)
        .bind(...extras.map(([, value]) => value), now, ...guard.binds);
      if (ownerLog) {
        const results = await env.DB.batch([guardedOwnerLogStatement(env, userId, now, ownerLog, guard), updateStmt]);
        applied = (results[1]?.meta?.changes ?? 0) > 0;
      } else {
        const updated = await updateStmt.run();
        applied = (updated.meta?.changes ?? 0) > 0;
      }
      if (applied || attempt === 2) {
        after = (await env.DB.prepare("select * from cloud_accounts where user_id = ?").bind(userId).first<AccountRow>()) ?? account;
      }
    }
    if (!applied && attempt < 2) continue;
    if (applied) await diskDayStatement(env, after, now).run();
    return { before: account, after, applied, ...(!applied ? { retryExhausted: true } : {}) };
  }
  const latest = await loadAccount(env, userId, now);
  return { before: latest, after: latest, applied: false, retryExhausted: true };
}


/** SQL that is true for a Free account with neither GitHub nor a card. `deletedToo`: a deleted one as well, for a limit on what its sign-in token may still do. */
export function unverifiedSql(deletedToo = false) {
  return `${deletedToo ? "" : "deleted_at is null and "}not ${PAID_RULES_SQL} and free_card_unlocked_at is null
    and stripe_subscription_id is null and free_github_exempt = 0
    and not exists (select 1 from cloud_free_github_claims g where g.user_id = cloud_accounts.user_id)`;
}

/**
 * What an unverified account cost, for the backstop: the hourly total of all of them, and the account's own hours. Keep
 * the rollups and the high-water mark in the same batch as the provider charge: a stale tick, duplicate stop or
 * already-settled hold contributes zero.
 *
 * Deleting the account doesn't hide the rest of a charge that was on this count (`deletionMeterStatements`): `source`
 * has its meter, under the account's ID or, once its rows moved (`accountDeletion.ts`), its hash. Only the hourly total,
 * which names nobody, takes it then.
 */
export function spendStatements(env: CloudDb, userId: string, kind: "artifacts" | "compute" | "free_models" | "revyl" | "nomac", micros: number, now: number,
  source?: string, guard?: { sql: string; binds: unknown[] }): D1PreparedStatement[] {
  if (!Number.isSafeInteger(micros) || micros <= 0) return [];
  const hour = Math.floor(now / 3_600_000);
  const delta = source ? "(? - coalesce((select micros from cloud_unverified_meters where user_id = ? and kind = ? and source = ?), 0))" : "?";
  const values = source ? [micros, userId, kind, source] : [micros];
  const guardSql = guard?.sql ?? "1";
  const guardBinds = guard?.binds ?? [];
  const onCount = `exists (select 1 from cloud_accounts where user_id = ? and ${unverifiedSql()}
    and not exists (select 1 from account_erasures e where e.user_id = cloud_accounts.user_id))`;
  const only = `(${onCount}${source ? ` or (not exists (select 1 from cloud_accounts a where a.user_id = ? and a.deleted_at is null
      and not exists (select 1 from account_erasures e where e.user_id = a.user_id))
    and exists (select 1 from cloud_unverified_meters where user_id = ? and kind = ? and source = ?))` : ""}) and (${guardSql})`;
  const binds = [userId, ...(source ? [userId, userId, kind, source] : []), ...guardBinds];
  const update = "on conflict do update set micros = micros + excluded.micros";
  const statements = [
    env.DB.prepare(`insert into cloud_unverified_spend_buckets select ?,?,max(0,${delta}),? where ${only} ${update}, updated_at = excluded.updated_at`)
      .bind(hour, kind, ...values, now, ...binds),
    env.DB.prepare(`insert into cloud_unverified_account_spend select ?,?,max(0,${delta}) where ${onCount} and (${guardSql}) ${update}`)
      .bind(hour, userId, ...values, userId, ...guardBinds),
  ];
  if (source) statements.push(env.DB.prepare(`insert into cloud_unverified_meters select ?,?,?,?,? where ${only}
    on conflict do update set micros = max(micros,excluded.micros), updated_at = excluded.updated_at`)
    .bind(userId, kind, source, micros, now, ...binds));
  return statements;
}

/**
 * In the batch that records an account's deletion: which of its open charges stay on `spendStatements`' count.
 * What says so (a plan, a gift, the GitHub claim) goes while the deletion runs. An unverified account's running computers
 * and iPhones, and its iPhone builds since yesterday (the daily job read the days before), get a meter if they have none
 * yet; any other account's meters, from before it had a plan or GitHub, go, the first time it is recorded only.
 */
export function deletionMeterStatements(db: D1Database, userId: string, now: number): D1PreparedStatement[] {
  const unverified = `exists (select 1 from cloud_accounts where user_id = ?1 and ${unverifiedSql()})`;
  return [
    db.prepare(`delete from cloud_unverified_meters where user_id = ?1 and not exists (select 1 from account_erasures where user_id = ?1) and not ${unverified}`).bind(userId),
    db.prepare(`insert or ignore into cloud_unverified_meters (user_id, kind, source, micros, updated_at)
      select ?1, kind, source, 0, ?2 from (
        select 'compute' as kind, instance_id || ':' || awake_since as source from cloud_computers where user_id = ?1 and deleted_at is null and awake_since is not null
        union all select provider, phone_id from cloud_phones where user_id = ?1 and state <> 'ended'
        union all select 'revyl', 'workspace:' || date(?2 / 1000 - back.value * 86400, 'unixepoch') from cloud_phone_revyl, json_each('[0,1]') back where user_id = ?1
      ) where ${unverified}`).bind(userId, now),
  ];
}

/**
 * The hourly total of `spendStatements` for a charge that comes after its account was deleted, so the delete doesn't
 * hide the money from the backstop. The total names no account. `user` reads the charge's account id, by then a hash
 * (`accountDeletion.ts`). Of what `unverifiedSql` asks only the GitHub and card claims are left under it: a deleted
 * account that had paid or was exempt with neither still counts, which can only trip the backstop sooner.
 */
export const deletedSpendStatement = (env: CloudDb, kind: "free_models", micros: number, now: number, user: { sql: string; binds: unknown[] }): D1PreparedStatement =>
  env.DB.prepare(`insert into cloud_unverified_spend_buckets select ?,?,?,? from (${user.sql}) charged where ? > 0
    and not exists (select 1 from cloud_accounts a where a.user_id = charged.user_id and a.deleted_at is null and not exists (select 1 from account_erasures e where e.user_id = a.user_id))
    and not exists (select 1 from cloud_free_github_claims g where g.user_id = charged.user_id)
    and not exists (select 1 from cloud_free_card_claims c where c.user_id = charged.user_id)
    on conflict do update set micros = micros + excluded.micros, updated_at = excluded.updated_at`)
    .bind(Math.floor(now / 3_600_000), kind, micros, now, ...user.binds, micros);

