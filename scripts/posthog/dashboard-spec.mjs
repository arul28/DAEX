export const MANAGED_TAG = "ade-managed";
export const SPEC_VERSION_TAG = "ade-spec:v1";
export const SYSTEM_EVENTS = Object.freeze(["$identify"]);
/** PostHog-generated internal events filtered out of active-user queries, never emitted by DAEX. */
export const POSTHOG_INTERNAL_EVENTS = Object.freeze(["$anomaly_score"]);

export const EVENTS = Object.freeze({
  APP_INSTALLED: "ade_app_installed",
  APP_OPENED: "ade_app_opened",
  ACTIVATED: "ade_activated",
  SCREEN_VIEWED: "ade_screen_viewed",
  PROJECT_OPENED: "ade_project_opened",
  FEATURE_USED: "ade_feature_used",
  WORK_SESSION_STARTED: "ade_work_session_started",
  WORK_SESSION_COMPLETED: "ade_work_session_completed",
  ERROR: "ade_error",
  DAILY_USAGE_SUMMARY: "ade_daily_usage_summary",
  ANALYTICS_BUDGET: "ade_analytics_budget",
  UPDATE_INSTALL_ABORTED: "ade_update_install_aborted",
  UPDATE_QUIT_ESCALATED: "ade_update_quit_escalated",
  UPDATE_INSTALL_DID_NOT_LAND: "ade_update_install_did_not_land",
  UPDATE_AUTO_APPLIED: "ade_update_auto_applied",
  UPDATE_AUTO_APPLY_CANCELLED: "ade_update_auto_apply_cancelled",
  UPDATE_PROMPTED: "ade_update_prompted",
  TOOL_FETCHED: "ade_tool_fetched",
  BRAIN_RECOVERED: "ade_brain_recovered",
  RENDERER_RECOVERED: "ade_renderer_recovered",
  BRAIN_ACTION_FAILED: "ade_brain_action_failed",
  PUBLISH_FAILING: "ade_publish_failing",
  RELAY_SUPPRESSED: "ade_relay_suppressed",
  ACCOUNT_SESSION_UNREADABLE: "ade_account_session_unreadable",
  // One per resource-pressure episode, from the machine brain's five-minute sample.
  RESOURCE_PRESSURE: "ade_resource_pressure",
  // Active GitHub auth method snapshot, emitted once on first resolved status and on change.
  GITHUB_AUTH_RESOLVED: "ade_github_auth_resolved",
  // Computer use: half-hour rollups, so every sum weighs by `call_count`.
  CUA_OBSERVE: "cua_observe",
  CUA_ACTION: "cua_action",
  CUA_REPLAY: "cua_replay",
  CUA_JEV_ROUTE: "cua_jev_route",
  // The co-pilot on the person's own screen.
  COPILOT_SESSION: "copilot_session",
  COPILOT_BRAKE: "copilot_brake",
  COPILOT_ANNOTATION: "copilot_annotation",
  // Recorded server-side by the account-directory Worker's Clerk webhook.
  SIGNED_UP: "ade_signed_up",
  ACCOUNT_DELETED: "ade_account_deleted",
  WELCOME_EMAIL_SENT: "ade_welcome_email_sent",
  LIFECYCLE_EMAIL_SENT: "ade_lifecycle_email_sent",
  // DAEX Cloud, recorded server-side by the account-directory Worker
  // (`apps/account-directory/src/cloud/analytics.ts`).
  CLOUD_ACTION: "ade_cloud_action",
  CLOUD_DAY: "ade_cloud_day",
  CLOUD_REFERRAL: "ade_cloud_referral",
  CLOUD_PROMO_CODE: "ade_cloud_promo_code",
  CLOUD_FREE_PLAN: "ade_cloud_free_plan",
  CLOUD_SIGN_IN_STEP: "ade_cloud_sign_in_step",
  // The account's GitHub App connect (`githubApp/routes.ts`, captured in `cloud/analytics.ts`).
  GITHUB_APP_CONNECT: "ade_github_app_connect",
  CLOUD_WORK: "ade_cloud_work",
  CLOUD_IDLE_CLEANUP: "ade_cloud_idle_cleanup",
  CLOUD_SAFETY: "ade_cloud_safety",
  CLOUD_PHONE: "ade_cloud_phone",
  CLOUD_BUILD_ALLOWANCE_HIT: "cloud_build_allowance_hit",
  SCOUT_TEXTS: "ade_scout_texts",
  UPSTREAM_TASK: "ade_upstream_task",
  ARTIFACTS: "ade_artifacts",
  FREE_MODELS_REFUSED: "ade_free_models_refused",
  FREE_MODELS_BAR: "ade_free_models_bar",
  FREE_MODELS_DAY: "ade_free_models_day",
  OWNER_DAY: "ade_owner_day",
  JEV_BONUS: "ade_jev_bonus",
  DAEX_VOICE: "ade_daex_voice",
  UPDATE_CONTROL: "ade_update_control",
  MARKETING_APP_OPENED: "ade_marketing_app_opened",
  MARKETING_SCREEN_VIEWED: "ade_marketing_screen_viewed",
  MARKETING_CTA_CLICKED: "ade_marketing_cta_clicked",
  MARKETING_FEATURE_USED: "ade_marketing_feature_used",
  MARKETING_SECTION_VIEWED: "ade_marketing_section_viewed",
  MARKETING_LINK_CLICKED: "ade_marketing_link_clicked",
  MARKETING_DEMO_USED: "ade_marketing_demo_used",
  MARKETING_PROMPT_BOX: "ade_marketing_prompt_box",
  MARKETING_PAGE_LEFT: "ade_marketing_page_left",
  MARKETING_ERROR: "ade_marketing_error",
  MARKETING_ANALYTICS_BUDGET: "ade_marketing_analytics_budget",
  MOBILE_APP_OPENED: "ade_mobile_app_opened",
  MOBILE_SCREEN_VIEWED: "ade_mobile_screen_viewed",
  MOBILE_FEATURE_USED: "ade_mobile_feature_used",
  MOBILE_SIGN_IN_OUTCOME: "ade_mobile_sign_in_outcome",
  MOBILE_MACHINE_ADOPTION_OUTCOME: "ade_mobile_machine_adoption_outcome",
  MOBILE_PAIRING_OUTCOME: "ade_mobile_pairing_outcome",
  MOBILE_QUICK_CONNECT_USED: "ade_mobile_quick_connect_used",
  MOBILE_ERROR: "ade_mobile_error",
  MOBILE_ANALYTICS_BUDGET: "ade_mobile_analytics_budget",
  // PostHog's own survey events, recorded by the desktop survey service.
  SURVEY_SHOWN: "survey shown",
  SURVEY_DISMISSED: "survey dismissed",
  SURVEY_SENT: "survey sent",
  // PostHog's LLM-analytics event, one per settled agent turn (desktop and
  // brain). Billed against LLM analytics, not the product-event allowance.
  AI_GENERATION: "$ai_generation",
  // PostHog error tracking: a scrubbed mirror of Sentry-admitted errors.
  EXCEPTION: "$exception",
});

export const ALL_INGESTED_EVENTS = Object.freeze([...Object.values(EVENTS), ...SYSTEM_EVENTS]);
// Billed against their own PostHog allowances (LLM analytics, error tracking),
// not the 1,000,000 product-analytics events the volume cards measure.
const SEPARATELY_BILLED_EVENTS = new Set([EVENTS.AI_GENERATION, EVENTS.EXCEPTION]);
const PRODUCT_ANALYTICS_BILLED_EVENTS = ALL_INGESTED_EVENTS.filter((event) => !SEPARATELY_BILLED_EVENTS.has(event));
const INGESTED_EVENT_CHUNKS = Object.freeze(
  Array.from({ length: Math.ceil(PRODUCT_ANALYTICS_BILLED_EVENTS.length / 26) }, (_, index) =>
    Object.freeze(PRODUCT_ANALYTICS_BILLED_EVENTS.slice(index * 26, (index + 1) * 26))),
);
const eventFormula = (events) => events
  .map((_, index) => String.fromCharCode("A".charCodeAt(0) + index))
  .join("+");

export const PROPERTIES = Object.freeze({
  SURFACE: "surface",
  // A server-side flow's step (`ade_github_app_connect`: started | returned | connected).
  STEP: "step",
  SCREEN: "screen",
  // The marketing site: a home page section, the live demo's tab, where a link goes, and active time on a page.
  SECTION: "section",
  DEMO_TAB: "demo_tab",
  DESTINATION: "destination",
  ACTIVE_SECONDS: "active_seconds",
  SCROLL_PERCENT: "scroll_percent",
  PAGE_VIEW: "page_view",
  FEATURE: "feature",
  ACTION: "action",
  OUTCOME: "outcome",
  APP_VERSION: "app_version",
  SHELL_VERSION: "shell_version",
  LAYER_APPLIED: "layer_applied",
  RUNTIME_MODE: "runtime_mode",
  PROVIDER: "provider",
  MODEL_FAMILY: "model_family",
  PROJECT_ID: "project_id",
  SESSION_ID: "session_id",
  DURATION_BUCKET: "duration_bucket",
  ERROR_KIND: "error_kind",
  RECOVERABLE: "recoverable",
  SENT_COUNT: "sent_count",
  DROPPED_COUNT: "dropped_count",
  DROP_REASON: "drop_reason",
  SUMMARY_KIND: "summary_kind",
  INSTALL_SOURCE: "install_source",
  TRIGGER: "trigger",
  TIME_SINCE_INSTALL_SECONDS: "time_since_install_seconds",
  USER_ACTION: "user_action",
  CTA_LABEL: "cta_label",
  REFERRING_DOMAIN: "$referring_domain",
  // The page an event was sent from (an invite page's code is never in it).
  PATHNAME: "$pathname",
  UTM_SOURCE: "utm_source",
  FIRST_OPEN: "first_open",
  POSITION: "position",
  SOURCE: "source",
  SIGNED_IN: "signed_in",
  CLIENT: "client",
  INTERACTIVE: "interactive",
  MODE: "mode",
  IS_INTERNAL: "is_internal",
  // Apple's review farm (`ADEAnalyticsReviewContext`). Absent on a person's phone.
  REVIEW_CONTEXT: "review_context",
  // `production`, `beta`, `alpha`, `development`, or `ci`. Same words as Sentry.
  ENVIRONMENT: "environment",
  SIGNUP_METHOD: "signup_method",
  SIGNUP_CAMPAIGN: "signup_campaign",
  SIGNUP_SURFACE: "signup_surface",
  // The site button a sign-up started from (`site_cloud_cta`, else `unknown`), from 2026-12.
  SIGNUP_ENTRY: "signup_entry",
  SURVEY_NAME: "$survey_name",
  SURVEY_RESPONSE: "$survey_response",
  // PostHog's traffic classification, computed at query time from `$raw_user_agent`.
  IS_BOT: "$virt_is_bot",
  // Sent by 1.2.128+; filled in from app_version for older builds by the
  // project transformation "Fill release_channel from app_version".
  RELEASE_CHANNEL: "release_channel",
  // PostHog LLM analytics (`$ai_generation`).
  AI_PROVIDER: "$ai_provider",
  AI_MODEL: "$ai_model",
  AI_IS_ERROR: "$ai_is_error",
  AI_TOTAL_COST_USD: "$ai_total_cost_usd",
  AI_LATENCY: "$ai_latency",
  PROVIDER_SOURCE: "provider_source",
  // The install on one computer (`machineTelemetryId.ts`), sent by builds after
  // 1.2.129. The distinct id is the person once they sign in, so it counts
  // people, not machines.
  MACHINE_ID: "machine_id",
  ADE_CLOUD: "ade_cloud",
  AUTH_METHOD: "auth_method",
  DISTRIBUTION: "distribution",
  ERROR_CODE: "error_code",
  CODE: "code",
  // Which DAEX Free Models rule refused a call (`ade_free_models_refused`).
  SCOPE: "scope",
  // How much of the day's DAEX Free Models an account used (`ade_free_models_bar`: 50, 80, 100), and the model that used the most.
  PERCENT_USED: "percent_used",
  TOP_MODEL: "top_model",
  // A closed bucket of a count: "0", "1", "2_5", "6_plus".
  COUNT_BUCKET: "count_bucket",
  // The welcome email's form: `start` (no computer yet) or `first_chat`.
  VARIANT: "variant",
  ACTION_DOMAIN: "action_domain",
  BRAIN_ACTION: "brain_action",
  EXPECTED_KIND: "expected_kind",
  KIND: "kind",
  SEVERITY: "severity",
  EXCEPTION_FINGERPRINT: "$exception_fingerprint",
  // Computer use (`cua_*`): the screen an agent drove, not the DAEX client (`surface`).
  CUA_SURFACE: "cua_surface",
  ACTION_KIND: "action_kind",
  SAFETY_BLOCKED: "safety_blocked",
  CALL_COUNT: "call_count",
  DURATION_MS: "duration_ms",
  P95_MS: "p95_ms",
  EST_TOKENS: "est_tokens",
  // The Live Screen Co-Pilot (`copilot_*`).
  COPILOT_MODE: "copilot_mode",
  COPILOT_END_REASON: "copilot_end_reason",
  BRAKE_CAUSE: "brake_cause",
  STEP_COUNT: "step_count",
  LATENCY_MS: "latency_ms",
  REVIEW_ALLOWED_COUNT: "review_allowed_count",
  REVIEW_REFUSED_COUNT: "review_refused_count",
  // `ade_jev_bonus`: answered calls are sampled, so counts sum the weight.
  RESULT: "result",
  REASON: "reason",
  SAMPLE_WEIGHT: "sample_weight",
  PLAN: "plan",
  COMP: "comp",
  PLATFORM: "platform",
  // Zero-GitHub onboarding, Focus Home, Publish to GitHub, Artifacts health, and $50/day backstop.
  HAS_PROJECTS: "has_projects",
  SAMPLE_PROMPT_GROUP: "sample_prompt_group",
  // The site's hero test (`apps/web/src/lib/homeBox.ts`): `box` or `classic`, on every site event.
  HOME_BOX_GROUP: "home_box_group",
  SAMPLE_PROMPT: "sample_prompt",
  // The app's first-page test (`home/homeFirstPage.ts`) and what was pressed on it.
  FIRST_PAGE_GROUP: "first_page_group",
  FIRST_PAGE_CARD: "first_page_card",
  SITE_PROMPT: "site_prompt",
  CHECKLIST_STEP: "checklist_step",
  PROJECT_COUNT_BUCKET: "project_count_bucket",
  FREE_GITHUB_GATE_MODE: "free_github_gate_mode",
  CHECKOUT_MODE: "checkout_mode",
  WAIT_MS: "wait_ms",
  STORAGE_KIND: "storage_kind",
  CREDENTIAL_SOURCE: "credential_source",
  FAILURE_KIND: "failure_kind",
  SPEND_MICROS: "spend_micros",
  ACTIVE_ACCOUNT_COUNT: "active_account_count",
  OPERATION: "operation",
  HTTP_STATUS: "http_status",
  BUCKET: "bucket",
  COUNTRY: "country",
  UPSTREAM: "upstream",
  ACTIVITY_DAY: "activity_day",
  REQUESTS: "requests",
  GRAVITY_CALLS: "gravity_calls",
  FALLBACK_CALLS: "fallback_calls",
  FALLBACK_MICROS: "fallback_micros",
  AD_FILLED: "ad_filled",
  AD_REQUESTS: "ad_requests",
  AD_SUPPRESSED: "ad_suppressed",
  ZERO_FILL_STREAK_10: "zero_fill_streak_10",
  ZERO_FILL_STREAK_25: "zero_fill_streak_25",
  // Nightly owner P&L and operational rollup (`ade_owner_day`).
  COMPUTED_AT_MS: "computed_at_ms",
  SPEND_CLOUDFLARE_USD: "spend_cloudflare_usd",
  SPEND_AGENT37_USD: "spend_agent37_usd",
  SPEND_NOMAC_USD: "spend_nomac_usd",
  SPEND_REVYL_USD: "spend_revyl_usd",
  SPEND_OPENROUTER_USD: "spend_openrouter_usd",
  SPEND_TYPESAFE_USD: "spend_typesafe_usd",
  SPEND_COMPOSIO_USD: "spend_composio_usd",
  SPEND_VOICE_USD: "spend_voice_usd",
  SPEND_DISK_ESTIMATE_USD: "spend_disk_estimate_usd",
  SPEND_COMPUTE_USD: "spend_compute_usd",
  SPEND_DISK_USD: "spend_disk_usd",
  SPEND_SNAPSHOTS_USD: "spend_snapshots_usd",
  SPEND_PHONE_USD: "spend_phone_usd",
  SPEND_FREE_MODELS_USD: "spend_free_models_usd",
  SPEND_TOTAL_USD: "spend_total_usd",
  FIXED_COSTS_MONTH_USD: "fixed_costs_month_usd",
  FIXED_COSTS_DAY_USD: "fixed_costs_day_usd",
  FIXED_COSTS_TO_DATE_USD: "fixed_costs_to_date_usd",
  STRIPE_GROSS_USD: "stripe_gross_usd",
  STRIPE_FEES_USD: "stripe_fees_usd",
  STRIPE_REFUNDS_USD: "stripe_refunds_usd",
  STRIPE_NET_USD: "stripe_net_usd",
  STRIPE_EXCLUDED_OWNER_AND_TEST_USD: "stripe_excluded_owner_and_test_usd",
  GRAVITY_PUBLISHER_ADS_USD: "gravity_publisher_ads_usd",
  GRAVITY_PUBLISHER_INDEX_USD: "gravity_publisher_index_usd",
  GRAVITY_ADVERTISE_SPEND_USD: "gravity_advertise_spend_usd",
  INCOME_TOTAL_USD: "income_total_usd",
  NET_USD: "net_usd",
  AD_IMPRESSIONS: "ad_impressions",
  AD_CLICKS: "ad_clicks",
  AD_HIDES: "ad_hides",
  AD_REQUESTS_TOTAL: "ad_requests_total",
  AD_FILLED_TOTAL: "ad_filled_total",
  CLOUD_PHONE_AD_REQUESTS: "cloud_phone_ad_requests",
  CLOUD_PHONE_AD_FILLED: "cloud_phone_ad_filled",
  FREE_MODELS_AD_REVENUE_USD: "free_models_ad_revenue_usd",
  FREE_MODELS_AD_IMPRESSIONS: "free_models_ad_impressions",
  FREE_MODELS_AD_CLICKS: "free_models_ad_clicks",
  CLOUD_PHONE_AD_REVENUE_USD: "cloud_phone_ad_revenue_usd",
  CLOUD_PHONE_AD_IMPRESSIONS: "cloud_phone_ad_impressions",
  CLOUD_PHONE_AD_CLICKS: "cloud_phone_ad_clicks",
  BALANCE_AGENT37_USD: "balance_agent37_usd",
  BALANCE_NOMAC_USD: "balance_nomac_usd",
  BALANCE_OPENROUTER_USD: "balance_openrouter_usd",
  BALANCE_REVYL_CREDITS_USD: "balance_revyl_credits_usd",
  IDLE_FAILED_SAVE_BACKLOG: "idle_failed_save_backlog",
  IDLE_FAILED_SAVE_DISK_USD: "idle_failed_save_disk_usd",
  OWNER_COST_USD: "owner_cost_usd",
  GIFTED_COST_USD: "gifted_cost_usd",
  TEST_COST_USD: "test_cost_usd",
  FREE_COST_USD: "free_cost_usd",
  PAID_STRIPE_COST_USD: "paid_stripe_cost_usd",
  SOURCE_GAPS: "source_gaps",
});

/**
 * Every app insight leaves out ADE's own team installs and accounts. `is_not`
 * keeps events that lack the property (older builds, iOS, the marketing
 * site), so only events that say `is_internal: true` drop out.
 */
const EXCLUDE_INTERNAL_EVENT = Object.freeze({
  key: "is_internal",
  value: ["true"],
  operator: "is_not",
  type: "event",
});
/**
 * The person's flag too: an internal account (`ade_internal` in Clerk, copied
 * to the person by the sign-up webhook) signed in on a machine that was never
 * marked internal sends `is_internal: false` events, and they merge into that
 * person. Events of a person-less install pass, as `is_not` keeps a missing
 * property.
 */
const EXCLUDE_INTERNAL_PERSON = Object.freeze({
  key: "is_internal",
  value: ["true"],
  operator: "is_not",
  type: "person",
});
/**
 * Apple's review farm (`iPhone99,*`). iOS sends no person profile, so the
 * event property is the only filter that reaches those devices.
 */
const EXCLUDE_REVIEW_CONTEXT = Object.freeze({
  key: PROPERTIES.REVIEW_CONTEXT,
  value: ["app_review"],
  operator: "is_not",
  type: "event",
});
/** A workflow that still sent. CI is disabled in the app; this catches a tag. */
const EXCLUDE_CI_ENVIRONMENT = Object.freeze({
  key: PROPERTIES.ENVIRONMENT,
  value: ["ci"],
  operator: "is_not",
  type: "event",
});
const EXCLUDE_INTERNAL = Object.freeze([
  EXCLUDE_INTERNAL_EVENT,
  EXCLUDE_INTERNAL_PERSON,
  EXCLUDE_REVIEW_CONTEXT,
  EXCLUDE_CI_ENVIRONMENT,
]);

/**
 * Events no person caused, as `BACKGROUND_EVENTS` in
 * `productAnalyticsPolicy.ts` lists them, and feature uses the app ran on its
 * own. Builds from 1.2.128 mark both with `interactive: false`; older builds,
 * which most installs still ran in November 2026, send no `interactive`, so
 * these names are matched too. Keep them equal to the policy.
 */
const BACKGROUND_EVENT_NAMES = Object.freeze([
  EVENTS.DAILY_USAGE_SUMMARY, EVENTS.ANALYTICS_BUDGET, EVENTS.MOBILE_ANALYTICS_BUDGET, EVENTS.MARKETING_ANALYTICS_BUDGET,
  EVENTS.UPDATE_INSTALL_ABORTED, EVENTS.UPDATE_QUIT_ESCALATED, EVENTS.UPDATE_INSTALL_DID_NOT_LAND,
  EVENTS.UPDATE_AUTO_APPLIED, EVENTS.UPDATE_AUTO_APPLY_CANCELLED, EVENTS.UPDATE_PROMPTED,
  EVENTS.BRAIN_RECOVERED, EVENTS.RENDERER_RECOVERED, EVENTS.PUBLISH_FAILING, EVENTS.RELAY_SUPPRESSED,
  EVENTS.ACCOUNT_SESSION_UNREADABLE, EVENTS.TOOL_FETCHED, EVENTS.BRAIN_ACTION_FAILED,
  EVENTS.RESOURCE_PRESSURE, EVENTS.GITHUB_AUTH_RESOLVED,
  EVENTS.CUA_OBSERVE, EVENTS.CUA_ACTION, EVENTS.CUA_REPLAY, EVENTS.CUA_JEV_ROUTE,
  EVENTS.MOBILE_ERROR, EVENTS.EXCEPTION, "$identify",
  ...POSTHOG_INTERNAL_EVENTS,
]);
/**
 * Feature uses that older builds sent with no `mode`, when the app ran them on
 * its own (a status line refresh after a turn, for one). An event that has a
 * `mode` is judged by it, so a requested regeneration still counts. A
 * compaction is left out: it has always said `mode: manual` or `automatic`.
 */
const AUTOMATIC_FEATURE_ACTIONS = Object.freeze([
  "maintenance_run", "metadata_regenerated", "auto_sent", "auto_resume", "settle_teardown_residue",
]);

/** Events an automation run sends with `feature: automations` and no person behind it. */
const AUTOMATION_RUN_EVENTS = Object.freeze([EVENTS.WORK_SESSION_STARTED, EVENTS.WORK_SESSION_COMPLETED, EVENTS.AI_GENERATION]);

const hogqlList = (values) => values.map((value) => `'${value}'`).join(", ");

/**
 * Signed-out hosted web landings (`web_client_boot` and `web_pre_connect`,
 * including `web_gate_viewed`) belong in the web onboarding funnel only — not
 * in product active-user MAU/WAU/DAU or install counts. Leaving them in let
 * unauthenticated crawlers and sign-in-card bounces inflate WAU/MAU.
 */
const EXCLUDE_SIGNED_OUT_WEB_LANDING_EXPR =
  `not (ifNull(toString(properties.${PROPERTIES.SOURCE}), '') in ('web_client_boot', 'web_pre_connect') and ifNull(toString(properties.${PROPERTIES.SIGNED_IN}), '') != 'true')`;
const EXCLUDE_SIGNED_OUT_WEB_LANDING = Object.freeze({
  type: "hogql",
  key: EXCLUDE_SIGNED_OUT_WEB_LANDING_EXPR,
  value: null,
});

/**
 * Pre-1.2.128 signed-out cron Macs emit `ade_work_session_completed` and
 * `ade_error` with no `interactive` and no `trigger`. Builds >= 1.2.128 always
 * stamp `interactive` ('true'|'false'), and signed-in desktop events use
 * `distinct_id` prefixed `ade_user_` (desktop never sends `properties.signed_in`).
 */
const LEGACY_CRON_EVENTS = Object.freeze([EVENTS.WORK_SESSION_COMPLETED, EVENTS.ERROR]);
const EXCLUDE_LEGACY_SIGNED_OUT_CRON_EXPR =
  `not (event in (${hogqlList(LEGACY_CRON_EVENTS)}) and ifNull(toString(properties.${PROPERTIES.INTERACTIVE}), '') = '' and ifNull(toString(properties.${PROPERTIES.TRIGGER}), '') = '' and distinct_id not like 'ade_user_%')`;

/**
 * An iPhone install with no App Store receipt that nobody signed in to. Most
 * are Apple's test phones: one or two events and never seen again. Judged here
 * and not in the app, because a few are people, and hiding their events would
 * hide a sign-in that failed.
 */
const EXCLUDE_UNKNOWN_IPHONE_EXPR =
  `not (event like 'ade_mobile_%' and ifNull(toString(properties.${PROPERTIES.DISTRIBUTION}), '') = 'unknown' and distinct_id not like 'ade_user_%')`;
const EXCLUDE_UNKNOWN_IPHONE = Object.freeze({ type: "hogql", key: EXCLUDE_UNKNOWN_IPHONE_EXPR, value: null });

/** A DAEX Cloud computer records an install of its own; nobody installed anything. */
const EXCLUDE_CLOUD_COMPUTER = Object.freeze({
  type: "hogql",
  key: `ifNull(toString(properties.${PROPERTIES.ADE_CLOUD}), '') != 'true'`,
  value: null,
});

/**
 * Something a person did. A storage sweep, a regenerated chat title or a
 * daily rollup is sent by an install nobody opened, so counting it made
 * idle installs look active (208 "feature-active" installs in the week to
 * 2026-11-05, 104 of them from a person). Signed-out hosted web landings
 * (`web_client_boot` / `web_pre_connect`) stay in the web onboarding funnel.
 */
const PERSON_ACTIVITY = Object.freeze({
  type: "hogql",
  key: [
    `ifNull(toString(properties.${PROPERTIES.INTERACTIVE}), '') != 'false'`,
    `event not in (${hogqlList(BACKGROUND_EVENT_NAMES)})`,
    `not (event = '${EVENTS.FEATURE_USED}' and (ifNull(properties.${PROPERTIES.MODE}, '') = 'automatic' or (ifNull(properties.${PROPERTIES.MODE}, '') = '' and properties.${PROPERTIES.ACTION} in (${hogqlList(AUTOMATIC_FEATURE_ACTIONS)}))))`,
    // An automation's own sessions and model turns, as the policy's `automationRun`.
    `not (ifNull(properties.${PROPERTIES.FEATURE}, '') = 'automations' and event in (${hogqlList(AUTOMATION_RUN_EVENTS)}))`,
    EXCLUDE_SIGNED_OUT_WEB_LANDING_EXPR,
    EXCLUDE_LEGACY_SIGNED_OUT_CRON_EXPR,
    EXCLUDE_UNKNOWN_IPHONE_EXPR,
  ].join(" and "),
  value: null,
});

const dateRange = (dateFrom) => ({ date_from: dateFrom, explicitDate: false });

/**
 * Counts machines, not people: `machine_id` where the build sends it, else the
 * distinct id (older builds, which send no `machine_id`). A person with a
 * laptop and a desktop is two installs here and one `dau`.
 */
const MACHINES = Object.freeze({
  math: "hogql",
  mathHogql: `count(distinct coalesce(properties.${PROPERTIES.MACHINE_ID}, distinct_id))`,
});

/**
 * Beta has a few dozen installs to stable's hundreds, so one machine's bad day
 * can double its rate. Said on every beta-vs-stable card.
 */
const MINIMUM_VOLUME_NOTE = " Read a channel's line only on a day it has at least 20 active installs (or 200 turns): below that, one machine moves it.";

const eventNode = (event, customName, options = {}) => ({
  kind: "EventsNode",
  event,
  custom_name: customName,
  ...(options.properties ? { properties: options.properties } : {}),
  ...(options.math ? { math: options.math } : {}),
  ...(options.mathProperty ? { math_property: options.mathProperty } : {}),
  ...(options.mathHogql ? { math_hogql: options.mathHogql } : {}),
});

/**
 * Buttons that start a download: the install dialog's own buttons, and the two
 * store buttons on `/ios` (the App Store, DAEX Beta on TestFlight).
 * download_for_mac, download_for_windows and download_for_linux only open the
 * install dialog, and download_for_ios only opens `/ios`, so they are left out.
 * Before the `/ios` page (December 2026), download_for_ios opened TestFlight.
 */
const DOWNLOAD_CTA_LABELS = Object.freeze([
  "download_ios_app_store", "join_ios_beta", "download_mac_arm64", "download_mac_x64", "download_windows_x64",
  "download_linux_x64_deb", "download_linux_arm64_deb",
  "download_linux_x64_appimage", "download_linux_arm64_appimage",
]);

const eventProperty = (key, value, operator = "exact") => ({
  key,
  value,
  operator,
  type: "event",
});

/**
 * A brain action failure ADE already classed as an answer (a missing lane, no
 * GitHub sign-in, a user's input): `expected_kind` other than `unexpected`.
 * The triage cards count only the rest, the defects. `is_not` keeps events
 * that lack the property (builds before it existed).
 */
const EXPECTED_BRAIN_FAILURE_KINDS = Object.freeze(["expected", "user", "environment", "network"]);
const EXCLUDE_EXPECTED_BRAIN_FAILURES = eventProperty(PROPERTIES.EXPECTED_KIND, [...EXPECTED_BRAIN_FAILURE_KINDS], "is_not");

/**
 * Leaves out the `/open` link page. Link-preview and link-safety scanners
 * load it far more than people do, and they press every footer link once:
 * in the 30 days to 2026-11-05 it sent 730 iPhone "download" clicks, the
 * homepage 42.
 */
const NOT_OPEN_LINK = eventProperty(PROPERTIES.SCREEN, ["open_link"], "is_not");

/**
 * A site visit that did not land on a link page (`/open`, `/pair`,
 * `/invite`). Scanners load `/open` by the thousand: in the week to
 * 2026-11-30 it sent 13,019 `ade_marketing_app_opened`, the homepage 632.
 * Matched on the page address, which every site event carries; the site
 * stops sending the visit from link pages from the first deploy after
 * 2026-11-30.
 */
const NOT_LINK_PAGE = eventProperty(PROPERTIES.PATHNAME, ["/open", "/open/", "/pair", "/pair/", "/invite"], "is_not");

/**
 * Events that are not someone using an app: the website, the account
 * server's own records (sign-up, deletion, welcome email) and DAEX Cloud's
 * server-side events.
 */
const NON_APP_EVENTS = Object.freeze([
  EVENTS.MARKETING_APP_OPENED, EVENTS.MARKETING_SCREEN_VIEWED, EVENTS.MARKETING_CTA_CLICKED,
  EVENTS.MARKETING_FEATURE_USED, EVENTS.MARKETING_SECTION_VIEWED, EVENTS.MARKETING_LINK_CLICKED,
  EVENTS.MARKETING_DEMO_USED, EVENTS.MARKETING_PROMPT_BOX, EVENTS.MARKETING_PAGE_LEFT, EVENTS.MARKETING_ERROR, EVENTS.MARKETING_ANALYTICS_BUDGET,
  EVENTS.SIGNED_UP, EVENTS.ACCOUNT_DELETED, EVENTS.WELCOME_EMAIL_SENT, EVENTS.LIFECYCLE_EMAIL_SENT,
  EVENTS.CLOUD_ACTION, EVENTS.CLOUD_DAY, EVENTS.CLOUD_REFERRAL, EVENTS.CLOUD_PROMO_CODE, EVENTS.CLOUD_FREE_PLAN,
  EVENTS.CLOUD_SIGN_IN_STEP, EVENTS.CLOUD_IDLE_CLEANUP, EVENTS.CLOUD_SAFETY, EVENTS.CLOUD_PHONE,
  EVENTS.CLOUD_BUILD_ALLOWANCE_HIT,
  EVENTS.ARTIFACTS, EVENTS.SCOUT_TEXTS, EVENTS.UPSTREAM_TASK,
  EVENTS.GITHUB_APP_CONNECT,
  EVENTS.FREE_MODELS_REFUSED, EVENTS.FREE_MODELS_BAR, EVENTS.FREE_MODELS_DAY, EVENTS.OWNER_DAY, EVENTS.JEV_BONUS,
]);

/** The desktop "Star ADE on GitHub" pill's facts. */
const STAR_PROMPT = eventProperty(PROPERTIES.FEATURE, "star_prompt");

function accountDeletionAttempts(failedOnly = false) {
  const properties = [
    eventProperty(PROPERTIES.FEATURE, "account"),
    eventProperty(PROPERTIES.ACTION, "delete_account"),
    eventProperty(PROPERTIES.OUTCOME, failedOnly ? "failed" : ["completed", "failed"]),
  ];
  return trends({
    series: [
      eventNode(EVENTS.FEATURE_USED, "Desktop and web", { properties }),
      eventNode(EVENTS.MOBILE_FEATURE_USED, "iOS", { properties }),
    ],
    interval: "day",
    dateFrom: "-30d",
    breakdowns: [PROPERTIES.CLIENT, failedOnly ? PROPERTIES.REASON : PROPERTIES.OUTCOME],
  });
}

function trends({
  series,
  interval = "week",
  dateFrom = "-90d",
  display = "ActionsLineGraph",
  breakdown,
  breakdowns,
  breakdownLimit = 20,
  properties = [],
  formula,
  showLegend = !formula && (series.length > 1 || Boolean(breakdown)),
  aggregationAxisFormat = "numeric",
  goalLines,
  includeInternal = false,
}) {
  return {
    kind: "InsightVizNode",
    source: {
      kind: "TrendsQuery",
      series,
      interval,
      dateRange: dateRange(dateFrom),
      properties: includeInternal ? properties : [...properties, ...EXCLUDE_INTERNAL],
      trendsFilter: {
        display,
        showLegend,
        showValuesOnSeries: display === "ActionsBarValue",
        aggregationAxisFormat,
        ...(formula ? { formula } : {}),
        ...(goalLines ? { goalLines } : {}),
      },
      ...(breakdown
        ? {
            breakdownFilter: {
              breakdown,
              breakdown_type: "event",
              breakdown_limit: breakdownLimit,
            },
          }
        : breakdowns
          ? {
              breakdownFilter: {
                breakdowns: breakdowns.map((property) => ({ property, type: "event" })),
                breakdown_limit: breakdownLimit,
              },
            }
          : {}),
      filterTestAccounts: !includeInternal,
    },
  };
}

function funnel({ series, dateFrom = "-90d", windowInterval = 7, windowUnit = "day" }) {
  return {
    kind: "InsightVizNode",
    source: {
      kind: "FunnelsQuery",
      series,
      dateRange: dateRange(dateFrom),
      properties: [...EXCLUDE_INTERNAL],
      funnelsFilter: {
        layout: "horizontal",
        funnelVizType: "steps",
        funnelOrderType: "ordered",
        funnelStepReference: "total",
        funnelWindowInterval: windowInterval,
        funnelWindowIntervalUnit: windowUnit,
      },
      filterTestAccounts: true,
    },
  };
}

function retention({
  event,
  entityProperties = [],
  returning = null,
  dateFrom = "-12w",
  period = "Week",
  intervals = 12,
  retentionType = "retention_recurring",
}) {
  const entity = {
    kind: "EventsNode",
    id: event,
    name: event,
    type: "events",
    properties: entityProperties,
  };

  return {
    kind: "InsightVizNode",
    source: {
      kind: "RetentionQuery",
      dateRange: dateRange(dateFrom),
      properties: [...EXCLUDE_INTERNAL],
      retentionFilter: {
        period,
        targetEntity: entity,
        returningEntity: returning ?? entity,
        retentionType,
        retentionReference: "total",
        totalIntervals: intervals,
      },
      filterTestAccounts: true,
    },
  };
}

/** A table of recent events, newest first: the open-text survey answers. */
function eventsTable({ event, select, properties = [], dateFrom = "-90d", limit = 100 }) {
  return {
    kind: "DataTableNode",
    source: {
      kind: "EventsQuery",
      event,
      select,
      properties: [...properties, ...EXCLUDE_INTERNAL],
      after: dateFrom,
      orderBy: ["timestamp DESC"],
      limit,
      filterTestAccounts: true,
    },
  };
}

/**
 * A HogQL table. The query names its events and properties the same way a
 * HogQL filter does, so the validator checks them against the catalog. Its
 * `{filters}` placeholder applies the project's test account filters.
 */
function hogqlTable(query) {
  return {
    kind: "DataTableNode",
    source: { kind: "HogQLQuery", query, filters: { filterTestAccounts: true } },
  };
}

/** Anything a person did in an ADE app: no marketing-site visits, no account webhooks. */
const RETURNING_APP_USE = Object.freeze({
  kind: "EventsNode",
  id: null,
  name: "All events",
  type: "events",
  properties: [eventProperty(PROPERTIES.CLIENT, ["account"], "is_not"), PERSON_ACTIVITY],
});

/**
 * A person using a DAEX app (desktop, CLI, iOS, the hosted web client): any
 * event a person caused (`PERSON_ACTIVITY`), never the website, an account
 * webhook or a DAEX Cloud server record. The 1,000 MAU goal counts this.
 */
const APP_ACTIVE_USE = Object.freeze([
  eventProperty(PROPERTIES.CLIENT, ["account"], "is_not"),
  { type: "hogql", key: `event not in (${hogqlList(NON_APP_EVENTS)})`, value: null },
  PERSON_ACTIVITY,
]);

const PMF_SURVEY = eventProperty(PROPERTIES.SURVEY_NAME, "[ade:pmf]", "icontains");

function insight(key, name, description, query, options = {}) {
  return { key, name, description, query, ...(options.adoptId ? { adoptId: options.adoptId } : {}) };
}

/**
 * PostHog formulas address series as A…Z, so the closed catalog is split into
 * groups of 26. Billing counts every event, so these cards keep ADE's own
 * installs (`includeInternal`).
 */
function volumeInsights() {
  return INGESTED_EVENT_CHUNKS.map((events, index) => {
    const first = index === 0;
    const from = index * 26 + 1;
    return insight(
      first ? "monthly-analytics-volume" : index === 1 ? "monthly-analytics-volume-overflow" : `monthly-analytics-volume-${index + 1}`,
      first
        ? "30-day ingested analytics volume · events 1–26"
        : `30-day ingested analytics volume · events ${from}–${from + events.length - 1}`,
      first
        ? "First segment of PostHog's actual ingested count across ADE's closed event catalog, team installs included. Add the companion segments for the total. The goal line marks the current 1,000,000-event monthly Product Analytics free allowance."
        : "Companion segment for further ADE events, including pseudonymous identify calls and survey events. Add every segment for the total.",
      trends({
        series: events.map((event) => eventNode(event, event)),
        formula: eventFormula(events),
        interval: "month",
        dateFrom: "-30d",
        display: "BoldNumber",
        includeInternal: true,
        ...(first ? { goalLines: [{ label: "PostHog free allowance", value: 1_000_000 }] } : {}),
      }),
    );
  });
}

// Keep the exposure and its subsequent events on the same PostHog person.
// arrayFirst returns the epoch for a missing step. Guard each predecessor
// against the cohort start before counting a later step.
const USER_TURN = `event = '${EVENTS.AI_GENERATION}' and properties.trigger = 'user' and properties.feature = 'chat'`;
const COMPLETED_TURN = `${USER_TURN} and properties.outcome = 'completed'`;
// A provider is a proxy for an own plan. Never infer BYO from unknown OpenCode traffic.
const OWN_TURN = `${COMPLETED_TURN} and (
  properties.provider_source in ('byo', 'opencode_go', 'opencode_zen')
  or properties.$ai_provider in ('claude', 'codex', 'openai', 'antigravity', 'copilot', 'grok', 'cursor',
    'droid', 'devin', 'qwen', 'kimi', 'muse', 'gemini'))`;
const FREE_TURN = `${COMPLETED_TURN} and properties.provider_source in ('daex_free', 'opencode_zen_free')`;
const PLAN_CHANGE = `event = '${EVENTS.CLOUD_ACTION}' and properties.action = 'plan_change'`;
const PAID_PLAN = "properties.plan in ('plus', 'pro', 'max') and ifNull(toString(properties.comp), '') != 'true'";
const HOME = `event = '${EVENTS.FEATURE_USED}' and properties.feature = 'home'`;
const EMPTY_HOME = `${HOME} and properties.action = 'home_landing_seen' and toString(properties.has_projects) = 'false'`;
/** Came to Home with a prompt typed on the site. Home's own tests leave these people out: they are in the site's test. */
const SITE_PROMPT_HOME = `${HOME} and properties.action = 'home_landing_seen' and toString(properties.site_prompt) = 'true'`;
const ATTEMPT = `${HOME} and properties.action = 'home_prompt_attempted'`;
const SIGNUP = `event = '${EVENTS.SIGNED_UP}'`;
const GRAVITY_CAMPAIGNS = hogqlList(["gravity-free", "gravity-cloud", "gravity-mac", "gravity-ios"]);

// First full days with trigger=user and Home telemetry, respectively.
// These floors roll out of the 30-day window as coverage matures.
function signupCohort(columns, extraEvents = [], since = "2026-12-05") {
  return `select minIf(timestamp, ${SIGNUP}) as joined_at,
      arraySort(groupArrayIf(timestamp, ${USER_TURN})) as runs,
      ${columns.trim()}
    from events
    where {filters} and timestamp >= now() - interval 30 day
      and timestamp >= toDateTime('${since} 00:00:00')
      and event in (${hogqlList([EVENTS.SIGNED_UP, EVENTS.AI_GENERATION, ...extraEvents])})
    group by person_id having countIf(${SIGNUP}) > 0`;
}

function earlyReturnTable() {
  // Start the comparison when the first attributed Gravity sign-ups appeared.
  const cohort = signupCohort(`
      argMinIf(if(properties.signup_campaign in (${GRAVITY_CAMPAIGNS}), 'Gravity', 'organic/other'),
        timestamp, ${SIGNUP}) as channel,
      groupArrayIf(timestamp, ${COMPLETED_TURN}) as completions`, [], "2026-12-18");
  return hogqlTable(`select channel, count() as signups,
    countIf(ran) as ran_24h, round(100 * countIf(ran) / count(), 1) as ran_pct,
    countIf(completed) as completed_24h,
    countIf(active_d1) as active_d1_people, round(100 * countIf(active_d1) / count(), 1) as d1_pct,
    countIf(ran and active_d1) as both_days
  from (
    select channel,
      arrayExists(t -> t >= joined_at and t < joined_at + interval 24 hour, runs) as ran,
      arrayExists(t -> t >= joined_at and t < joined_at + interval 24 hour, completions) as completed,
      arrayExists(t -> t >= joined_at + interval 24 hour and t < joined_at + interval 48 hour, runs) as active_d1
    from (${cohort}) where joined_at <= now() - interval 48 hour
  ) group by channel order by signups desc`);
}

function acquisitionTable() {
  const cohort = signupCohort(`
      argMinIf(if(properties.signup_campaign in (${GRAVITY_CAMPAIGNS}), properties.signup_campaign, 'organic/other'),
        timestamp, ${SIGNUP}) as campaign,
      arraySort(groupArrayIf(timestamp, ${OWN_TURN})) as own_runs,
      groupArrayIf(timestamp, ${PLAN_CHANGE} and ${PAID_PLAN}) as payments`, [EVENTS.CLOUD_ACTION]);
  return hogqlTable(`select campaign, count() as signups,
    countIf(first_run >= joined_at) as ran,
    countIf(first_own >= joined_at) as own_plan,
    countIf(first_own >= joined_at and first_run <= now() - interval 20 hour) as eligible,
    countIf(first_own >= joined_at and next_day >= joined_at) as returned_after_own,
    countIf(first_own >= joined_at and next_day >= joined_at and arrayExists(t -> t >= toStartOfMinute(next_day), payments)) as paid_after_return,
    countIf(first_run >= joined_at and any_return >= joined_at) as all_returns,
    countIf(arrayExists(t -> t >= toStartOfMinute(joined_at), payments)) as all_paid
  from (
    select campaign, joined_at, first_run, first_own, payments,
      arrayFirst(t -> t >= first_run + interval 20 hour and toDate(t) > toDate(first_run), runs) as any_return,
      arrayFirst(t -> t > first_own and t >= first_run + interval 20 hour and toDate(t) > toDate(first_run), runs) as next_day
    from (
      select campaign, joined_at, runs, payments,
        arrayFirst(t -> t >= joined_at, runs) as first_run,
        arrayFirst(t -> t >= joined_at, own_runs) as first_own
      from (${cohort})
    )
  ) group by campaign order by signups desc`);
}

function firstHourTable() {
  const cohort = signupCohort(`
      argMinIf(ifNull(properties.signup_surface, 'unknown'), timestamp, ${SIGNUP}) as surface,
      arraySort(groupArrayIf(timestamp, ${EMPTY_HOME})) as landings,
      arraySort(groupArrayIf(timestamp, ${ATTEMPT})) as attempts,
      groupArrayIf(timestamp, ${COMPLETED_TURN}) as completions`, [EVENTS.FEATURE_USED], "2026-12-24");
  return hogqlTable(`select surface, count() as signups,
    countIf(arrayExists(t -> t >= joined_at and t < cut, runs)) as any_run,
    countIf(arrayExists(t -> t >= joined_at and t < cut, completions)) as any_completed,
    countIf(landed >= joined_at and landed < cut) as empty_home,
    countIf(landed >= joined_at and tried >= landed and tried < cut) as attempted,
    countIf(landed >= joined_at and tried >= landed and arrayExists(t -> t >= tried and t < cut, runs)) as ran_after_attempt,
    countIf(landed >= joined_at and tried >= landed and arrayExists(t -> t >= tried and t < cut, completions)) as completed_after_attempt,
    countIf(landed >= joined_at and (tried < landed or tried >= cut)
      and arrayExists(t -> t >= landed and t < cut, runs)) as ran_without_attempt
  from (
    select surface, joined_at, joined_at + interval 1 hour as cut, runs, completions,
      arrayFirst(t -> t >= joined_at, landings) as landed,
      arrayFirst(t -> t >= landed, attempts) as tried
    from (${cohort}) where joined_at <= now() - interval 1 hour
  ) group by surface order by signups desc`);
}

function retentionByPlanTable() {
  const cohort = signupCohort(`
      groupArrayIf(timestamp, ${OWN_TURN}) as own_runs,
      groupArrayIf(timestamp, ${FREE_TURN}) as free_runs,
      groupArrayIf(timestamp, ${COMPLETED_TURN} and properties.provider_source = 'daex_free') as daex_runs`);
  return hogqlTable(`select multiIf(own and free_used, 'both', own, 'own only',
      daex, 'free only (incl DAEX)', free_used, 'Zen free only', 'no classified completion') as day_zero,
    count() as signups,
    countIf(returned) as days_1_to_7, round(100 * countIf(returned) / count(), 1) as week_pct,
    countIf(day7) as d7, round(100 * countIf(day7) / count(), 1) as d7_pct
  from (
    select arrayExists(t -> t >= joined_at and t < joined_at + interval 1 day, own_runs) as own,
      arrayExists(t -> t >= joined_at and t < joined_at + interval 1 day, free_runs) as free_used,
      arrayExists(t -> t >= joined_at and t < joined_at + interval 1 day, daex_runs) as daex,
      arrayExists(t -> t >= joined_at + interval 1 day and t < joined_at + interval 8 day, runs) as returned,
      arrayExists(t -> t >= joined_at + interval 7 day and t < joined_at + interval 8 day, runs) as day7
    from (${cohort}) where joined_at <= now() - interval 8 day
  ) group by day_zero order by signups desc`);
}

function sampleExperimentTable() {
  const exposure = `${EMPTY_HOME} and properties.sample_prompt_group in ('shown', 'hidden')`;
  return hogqlTable(`select arm, if(cut <= now(), 'full day', 'in progress') as follow_up, count() as exposed,
    countIf(tried >= landed and tried < cut) as attempted,
    countIf(tried >= landed and arrayExists(t -> t >= tried and t < cut, runs)) as ran,
    round(100 * countIf(tried >= landed and arrayExists(t -> t >= tried and t < cut, runs)) / count(), 1) as run_pct
  from (
    select arm, landed, landed + interval 24 hour as cut,
      arrayFirst(t -> t >= landed, arraySort(attempts)) as tried, runs
    from (
      select argMinIf(properties.sample_prompt_group, timestamp, ${exposure}) as arm,
        minIf(timestamp, ${exposure}) as landed,
        groupArrayIf(timestamp, ${ATTEMPT}) as attempts,
        groupArrayIf(timestamp, ${USER_TURN}) as runs
      from events where {filters} and timestamp >= now() - interval 30 day
        and event in ('${EVENTS.FEATURE_USED}', '${EVENTS.AI_GENERATION}')
      group by person_id having countIf(${exposure}) > 0 and countIf(${SITE_PROMPT_HOME}) = 0
    )
  ) group by arm, follow_up order by follow_up, arm`);
}

/** A page view reports a running total each time its tab is hidden (`marketingEngagement.ts`): the highest is the final one. */
function activeTimeTable() {
  return hogqlTable(`select screen, count() as page_views,
    round(median(seconds)) as active_seconds, round(median(scrolled)) as scroll_percent
  from (
    select properties.${PROPERTIES.PAGE_VIEW} as page_view, any(properties.screen) as screen,
      max(toFloat(properties.${PROPERTIES.ACTIVE_SECONDS})) as seconds, max(toFloat(properties.${PROPERTIES.SCROLL_PERCENT})) as scrolled
    from events where event = '${EVENTS.MARKETING_PAGE_LEFT}' and {filters}
      and timestamp >= now() - interval 30 day and isNotNull(properties.${PROPERTIES.PAGE_VIEW})
    group by page_view
  ) group by screen order by page_views desc`);
}

/** Site buttons that start a download or open DAEX Web, wherever they sit on the page. */
const SITE_START_LABELS = Object.freeze([
  "cloud_signup", "open_web_client", "get_started_free", "choose_plan_free",
  "download_for_mac", "download_for_windows", "download_for_linux", "download_for_ios",
  "download_on_iphone", "download_on_android",
]);

const INSTANT_PROJECT = `event = '${EVENTS.FEATURE_USED}' and properties.feature = 'home' and properties.action = 'instant_project_created' and properties.outcome = 'completed'`;

/** A project made from the prompt, opened, or already there on a later Home: the same for every group of a test. */
const PROJECT_MADE = `(${INSTANT_PROJECT}) or event = '${EVENTS.PROJECT_OPENED}'
    or (${HOME} and properties.action = 'home_landing_seen' and toString(properties.has_projects) = 'true')`;

function promptBoxTestTable() {
  const exposure = `event = '${EVENTS.MARKETING_PROMPT_BOX}' and properties.action = 'seen' and properties.home_box_group in ('box', 'classic')`;
  const press = `(event = '${EVENTS.MARKETING_PROMPT_BOX}' and properties.action = 'submitted')
    or (event = '${EVENTS.MARKETING_CTA_CLICKED}' and properties.cta_label in (${hogqlList(SITE_START_LABELS)}))`;
  const within = (times) => `arrayExists(t -> t >= seen_at and t < seen_at + interval 48 hour, ${times})`;
  return hogqlTable(`select arm, count() as seen,
    countIf(${within("presses")}) as pressed,
    countIf(${within("signups")}) as signed_up,
    countIf(${within("signups")} and ${within("projects")}) as made_project,
    countIf(${within("signups")} and first_run >= seen_at and first_run < seen_at + interval 48 hour) as ran_agent,
    countIf(${within("signups")} and first_run >= seen_at and first_run < seen_at + interval 48 hour
      and arrayExists(t -> t >= first_run + interval 20 hour and t < seen_at + interval 72 hour, runs)) as came_back,
    round(100 * countIf(${within("signups")}) / count(), 2) as sign_up_pct,
    round(100 * countIf(${within("signups")} and first_run >= seen_at and first_run < seen_at + interval 48 hour) / count(), 2) as ran_pct
  from (
    select arm, seen_at, presses, signups, projects, runs, arrayFirst(t -> t >= seen_at, runs) as first_run
    from (
      select argMinIf(properties.home_box_group, timestamp, ${exposure}) as arm,
        minIf(timestamp, ${exposure}) as seen_at,
        groupArrayIf(timestamp, ${press}) as presses,
        groupArrayIf(timestamp, ${SIGNUP}) as signups,
        groupArrayIf(timestamp, ${PROJECT_MADE}) as projects,
        arraySort(groupArrayIf(timestamp, ${USER_TURN})) as runs
      from events where {filters} and timestamp >= now() - interval 30 day
        and event in (${hogqlList([EVENTS.MARKETING_PROMPT_BOX, EVENTS.MARKETING_CTA_CLICKED, EVENTS.SIGNED_UP, EVENTS.FEATURE_USED, EVENTS.PROJECT_OPENED, EVENTS.AI_GENERATION])})
      group by person_id having countIf(${exposure}) > 0
    ) where seen_at <= now() - interval 72 hour
  ) group by arm order by arm`);
}

/** One group of the site's hero test, from the page to a person's first agent run. */
function promptBoxFunnel(group) {
  const step = (action, name) => eventNode(EVENTS.MARKETING_PROMPT_BOX, name, {
    properties: [eventProperty(PROPERTIES.ACTION, action), eventProperty(PROPERTIES.HOME_BOX_GROUP, group)],
  });
  return funnel({
    dateFrom: "-30d",
    series: [
      step("seen", "Saw the page"),
      ...(group === "box"
        ? [step("submitted", "Pressed Build it here"), step("handed_off", "Left for DAEX Web")]
        : [eventNode(EVENTS.MARKETING_CTA_CLICKED, "Pressed a start button", {
            properties: [
              eventProperty(PROPERTIES.CTA_LABEL, [...SITE_START_LABELS]),
              eventProperty(PROPERTIES.HOME_BOX_GROUP, group),
            ],
          })]),
      eventNode(EVENTS.SIGNED_UP, "Signed up"),
      eventNode(EVENTS.AI_GENERATION, "Ran an agent", {
        properties: [eventProperty(PROPERTIES.TRIGGER, "user"), eventProperty(PROPERTIES.FEATURE, "chat")],
      }),
    ],
  });
}

/** The app's first-page test (`home/homeFirstPage.ts`), from a first empty Home to a second day. */
function firstPageTestTable() {
  const exposure = `${EMPTY_HOME} and properties.first_page_group in ('new', 'classic')`;
  const within = (times) => `arrayExists(t -> t >= landed and t < landed + interval 48 hour, ${times})`;
  const ran = "first_run >= landed and first_run < landed + interval 48 hour";
  return hogqlTable(`select arm, count() as landed_people,
    countIf(${within("attempts")}) as pressed,
    countIf(${within("projects")}) as made_project,
    countIf(${ran}) as ran_agent,
    countIf(${ran} and arrayExists(t -> t >= first_run + interval 20 hour and t < landed + interval 72 hour, runs)) as came_back,
    round(100 * countIf(${ran}) / count(), 1) as ran_pct
  from (
    select arm, landed, attempts, projects, runs, arrayFirst(t -> t >= landed, runs) as first_run
    from (
      select argMinIf(properties.first_page_group, timestamp, ${exposure}) as arm,
        minIf(timestamp, ${exposure}) as landed,
        groupArrayIf(timestamp, ${ATTEMPT}) as attempts,
        groupArrayIf(timestamp, ${PROJECT_MADE}) as projects,
        arraySort(groupArrayIf(timestamp, ${USER_TURN})) as runs
      from events where {filters} and timestamp >= now() - interval 30 day
        and event in (${hogqlList([EVENTS.FEATURE_USED, EVENTS.PROJECT_OPENED, EVENTS.AI_GENERATION])})
      group by person_id having countIf(${exposure}) > 0 and countIf(${SITE_PROMPT_HOME}) = 0
    ) where landed <= now() - interval 72 hour
  ) group by arm order by arm`);
}

// Keep in sync with GRAVITY_MODELS (cloud/freeModels.ts) and adeFreeModels.ts
// (enforced by scripts/check-analytics-tracking-plan.mjs).
// A hosted-capable alias can still fall back to DAEX's key on a given call.
const freeModelIds = (aliases) => hogqlList(aliases.map((alias) => `opencode/ade-free/${alias}`));
const HOSTED_MODELS = freeModelIds([
  "deepseek-v4.1-flash",
  "deepseek-v4.1-flash-1017",
  "deepseek-v4.1-flash-1214",
  "glm-5.3-flash",
]);
const METERED_MODELS = freeModelIds([
  "muse-ember-1.1", "minimax-m3.1-flash", "gpt-6-luna", "claude-haiku-5-5",
  "particle-1", "gpt-6.1-terra", "gpt-6.2-sol",
]);

/** Closed `error_kind` values representing intentional Free Models policy/plan/limit/ad gates (not real errors). */
const FREE_MODELS_INTENTIONAL_GATE_KINDS = hogqlList(["plan", "permission", "rate_limit", "budget"]);

/** Ordering tuple for `argMax` deduplication of daily `ade_owner_day` records across reconciliations and late corrections. Wrapping the value in a non-null 1-tuple ensures a newer revision carrying `NULL` supersedes an older non-null value instead of being skipped by ClickHouse `argMax`. */
const OWNER_DAY_DEDUP_ORDER = `tuple(toInt64OrZero(coalesce(toString(properties.${PROPERTIES.COMPUTED_AT_MS}), '0')), timestamp)`;
const ownerDayFloat = (prop) => `argMax(tuple(toFloat64OrNull(toString(properties.${prop}))), ${OWNER_DAY_DEDUP_ORDER}).1`;
const ownerDayInt = (prop) => `argMax(tuple(toInt64OrNull(toString(properties.${prop}))), ${OWNER_DAY_DEDUP_ORDER}).1`;
const ownerDayRaw = (prop) => `argMax(tuple(properties.${prop}), ${OWNER_DAY_DEDUP_ORDER}).1`;

function turnHealthTable(dimension, where) {
  return hogqlTable(`select ${dimension}, ifNull(properties.trigger, 'unknown') as trigger,
    count(distinct person_id) as people, count() as turns,
    countIf(properties.outcome = 'completed') as completed,
    countIf(properties.outcome = 'failure') as failed,
    round(100 * countIf(properties.outcome = 'failure') / count(), 1) as failure_pct
  from events where event = '${EVENTS.AI_GENERATION}' and {filters}
    and ${where} and timestamp >= now() - interval 14 day
  group by 1, 2 order by turns desc`);
}

export const dashboardSpec = Object.freeze({
  version: 1,
  dashboards: [
    {
      key: "growth-retention",
      name: "ADE · Growth and retention",
      description: "Activation, first value, work-session starts, and recurring weekly use across ADE.",
      pinned: true,
      insights: [
        insight(
          "weekly-active-installations",
          "Weekly active installations",
          "Installations (machines, by `machine_id`; the distinct id for builds that send none) where a person used an ADE feature in each week. Work the app did on its own (storage sweeps, regenerated titles, automatic diagnostics) does not count.",
          trends({
            series: [eventNode(EVENTS.FEATURE_USED, "Active installations", { ...MACHINES, properties: [PERSON_ACTIVITY] })],
          }),
        ),
        insight(
          "first-value-funnel",
          "Install to activation funnel",
          "Fresh desktop install → project open (optional: a first chat outside a project activates too) → first completed work session within seven days. Existing installations are intentionally not backfilled as new installs.",
          funnel({
            series: [
              eventNode(EVENTS.APP_INSTALLED, "Installed ADE", { properties: [EXCLUDE_CLOUD_COMPUTER] }),
              { ...eventNode(EVENTS.PROJECT_OPENED, "Opened a project"), optionalInFunnel: true },
              eventNode(EVENTS.ACTIVATED, "Completed first work session"),
            ],
          }),
        ),
        insight(
          "activation-time",
          "Average time to activation",
          "Average seconds from fresh install to the first completed work session.",
          trends({
            series: [eventNode(EVENTS.ACTIVATED, "Time to activation", {
              math: "avg",
              mathProperty: PROPERTIES.TIME_SINCE_INSTALL_SECONDS,
            })],
            interval: "week",
          }),
        ),
        insight(
          "weekly-feature-retention",
          "Weekly feature-use retention",
          "Installations where a person used a feature and came back to use one in a later week. Work the app did on its own does not count.",
          retention({ event: EVENTS.FEATURE_USED, entityProperties: [PERSON_ACTIVITY] }),
        ),
        insight(
          "completed-work-sessions",
          "Started work sessions by feature",
          "Work-session starts per week, split by the allowlisted chat or CLI feature category.",
          trends({
            series: [eventNode(EVENTS.WORK_SESSION_STARTED, "Started sessions")],
            breakdown: PROPERTIES.FEATURE,
          }),
        ),
        insight(
          "project-adoption",
          "Installations opening projects",
          "Unique installations that opened at least one project in each week.",
          trends({
            series: [eventNode(EVENTS.PROJECT_OPENED, "Project-opening installations", { math: "dau" })],
          }),
        ),
      ],
    },
    {
      key: "growth-mau-goal",
      name: "ADE Growth: 1,000 MAU goal",
      description: "People using a DAEX app each day, week and month against the 1,000 monthly-active goal, plus the weekly path from site visit to activation. Real users only: no team installs or accounts, no app review or CI, no website, account-webhook or DAEX Cloud server records, and nothing the app did on its own.",
      pinned: false,
      // Built by hand on 2026-11-28 and adopted in place, so its link stays.
      adoptId: 2277409,
      insights: [
        insight(
          "mau-goal-active-users",
          "App DAU / WAU / MAU (rolling) vs 1,000 goal",
          "People who used a DAEX app (desktop, CLI, iOS, hosted web) each day, in the 7 and 30 days to each day, and new ones that day. Counts only what a person did: no website visits, account webhooks, DAEX Cloud server records, background work, team installs, app review or CI.",
          trends({
            series: [
              eventNode(null, "DAU", { math: "dau", properties: [...APP_ACTIVE_USE] }),
              eventNode(null, "WAU (rolling 7 days)", { math: "weekly_active", properties: [...APP_ACTIVE_USE] }),
              eventNode(null, "MAU (rolling 30 days)", { math: "monthly_active", properties: [...APP_ACTIVE_USE] }),
              eventNode(null, "New users", { math: "first_time_for_user", properties: [...APP_ACTIVE_USE] }),
            ],
            interval: "day",
            dateFrom: "-90d",
            goalLines: [{ label: "Goal 1,000 MAU", value: 1_000 }],
          }),
          { adoptId: 13445242 },
        ),
        insight(
          "mau-goal-weekly-path",
          "Weekly: site visitors → download clicks → installs → activated",
          "Each week: site visitors (not landing on a link page), visitors pressing a download button, new desktop installs (machines; development builds left out), people who started a work session, and people who completed a first one. Team installs, app review and CI are left out.",
          trends({
            series: [
              eventNode(EVENTS.MARKETING_APP_OPENED, "Site visitors", { math: "dau", properties: [NOT_LINK_PAGE] }),
              eventNode(EVENTS.MARKETING_CTA_CLICKED, "Download clickers", {
                math: "dau",
                properties: [eventProperty(PROPERTIES.CTA_LABEL, DOWNLOAD_CTA_LABELS), NOT_OPEN_LINK],
              }),
              eventNode(EVENTS.APP_INSTALLED, "Desktop installs", {
                ...MACHINES,
                properties: [
                  eventProperty(PROPERTIES.SURFACE, "desktop"),
                  eventProperty(PROPERTIES.INSTALL_SOURCE, "development", "is_not"),
                ],
              }),
              eventNode(EVENTS.WORK_SESSION_STARTED, "Started a work session", { math: "dau", properties: [PERSON_ACTIVITY] }),
              eventNode(EVENTS.ACTIVATED, "Activated", { math: "dau" }),
            ],
            interval: "week",
            dateFrom: "-180d",
            display: "ActionsBar",
          }),
          { adoptId: 13445243 },
        ),
        insight(
          "mau-goal-active-by-surface",
          "App active users by surface (30d)",
          "People who used a DAEX app in the last 30 days, by surface. Same definition of use as the MAU card: only what a person did, no website, account webhooks or DAEX Cloud server records.",
          trends({
            series: [eventNode(null, "Active users", { math: "dau", properties: [...APP_ACTIVE_USE] })],
            dateFrom: "-30d",
            interval: "month",
            display: "ActionsBarValue",
            breakdown: PROPERTIES.SURFACE,
          }),
          { adoptId: 13445245 },
        ),
      ],
    },
    {
      key: "surface-feature-adoption",
      name: "ADE · Surface and feature adoption",
      description: "Which ADE surfaces, screens, runtime modes, providers, and product features people actually use.",
      pinned: true,
      insights: [
        insight(
          "active-installations-by-surface",
          "Feature-active installations by surface",
          "Unique installations where a person used a feature, on desktop, mobile, CLI, web, or API surfaces. Work the app did on its own does not count.",
          trends({
            series: [eventNode(EVENTS.FEATURE_USED, "Feature-active installations", { ...MACHINES, properties: [PERSON_ACTIVITY] })],
            breakdown: PROPERTIES.SURFACE,
          }),
        ),
        insight(
          "screen-adoption",
          "Screen adoption",
          "Unique installations viewing each allowlisted screen over the last 30 days.",
          trends({
            series: [eventNode(EVENTS.SCREEN_VIEWED, "Screen viewers", { math: "dau" })],
            dateFrom: "-30d",
            interval: "month",
            display: "ActionsBarValue",
            breakdown: PROPERTIES.SCREEN,
          }),
        ),
        insight(
          "feature-adoption",
          "Feature adoption",
          "Unique installations where a person used each allowlisted ADE feature over the last 30 days. Work the app did on its own does not count.",
          trends({
            series: [eventNode(EVENTS.FEATURE_USED, "Feature users", { math: "dau", properties: [PERSON_ACTIVITY] })],
            dateFrom: "-30d",
            interval: "month",
            display: "ActionsBarValue",
            breakdown: PROPERTIES.FEATURE,
          }),
        ),
        insight(
          "runtime-mode-adoption",
          "Runtime mode adoption",
          "Weekly app opens split by packaged, development, web, project-runtime, or other coarse runtime mode. Signed-out hosted web landings stay in the web onboarding funnel.",
          trends({
            series: [eventNode(EVENTS.APP_OPENED, "Active installations", { math: "dau", properties: [EXCLUDE_SIGNED_OUT_WEB_LANDING] })],
            breakdown: PROPERTIES.RUNTIME_MODE,
          }),
        ),
        insight(
          "provider-adoption",
          "Provider adoption",
          "Unique installations reporting daily usage, split by privacy-safe agent provider category.",
          trends({
            series: [eventNode(EVENTS.DAILY_USAGE_SUMMARY, "Provider users", { math: "dau" })],
            breakdown: PROPERTIES.PROVIDER,
            properties: [eventProperty(PROPERTIES.SUMMARY_KIND, "provider")],
          }),
        ),
        insight(
          "model-family-adoption",
          "Model-family adoption",
          "Unique installations reporting daily usage, split by privacy-safe model family.",
          trends({
            series: [eventNode(EVENTS.DAILY_USAGE_SUMMARY, "Model-family users", { math: "dau" })],
            breakdown: PROPERTIES.MODEL_FAMILY,
            properties: [eventProperty(PROPERTIES.SUMMARY_KIND, "model")],
          }),
        ),
        insight(
          "voice-calls-by-engine",
          "Voice calls by engine",
          "Started live voice calls split by engine and credential source (DAEX Voice included, DAEX Voice BYO key, or Codex Voice).",
          trends({
            series: [
              eventNode(EVENTS.FEATURE_USED, "Voice calls", {
                properties: [
                  eventProperty(PROPERTIES.FEATURE, "chat"),
                  eventProperty(PROPERTIES.ACTION, "voice_conversation_started"),
                  eventProperty(PROPERTIES.OUTCOME, "completed"),
                ],
              }),
            ],
            breakdown: PROPERTIES.MODE,
            interval: "day",
            dateFrom: "-30d",
          }),
        ),
        insight(
          "voice-call-end-reasons",
          "Voice call end reasons",
          "Finished live voice calls split by closed end reason (user hangup, spoken end, 30s idle, 10m ceiling, OS sleep/lock, or error).",
          trends({
            series: [
              eventNode(EVENTS.FEATURE_USED, "Ended calls", {
                properties: [
                  eventProperty(PROPERTIES.FEATURE, "chat"),
                  eventProperty(PROPERTIES.ACTION, "voice_conversation_ended"),
                ],
              }),
            ],
            breakdown: PROPERTIES.REASON,
            dateFrom: "-30d",
            interval: "month",
            display: "ActionsBarValue",
          }),
        ),
      ],
    },
    {
      key: "native-mobile-engagement",
      name: "ADE · Native mobile engagement",
      description: "Direct iOS app reach, screen and native-control adoption, reliability, and its device-local event budget.",
      pinned: true,
      insights: [
        insight(
          "weekly-native-mobile-installations",
          "Weekly native mobile installations",
          "Unique anonymous iOS installation IDs that opened the app in each week. Host-executed mobile mutations remain in the product dashboards under the host installation ID.",
          trends({
            series: [eventNode(EVENTS.MOBILE_APP_OPENED, "Native mobile installations", { math: "dau", properties: [EXCLUDE_UNKNOWN_IPHONE] })],
          }),
        ),
        insight(
          "native-mobile-screen-adoption",
          "Native mobile screen adoption",
          "Unique anonymous iOS installation IDs viewing each allowlisted native screen over the last 30 days.",
          trends({
            series: [eventNode(EVENTS.MOBILE_SCREEN_VIEWED, "Native screen viewers", { math: "dau" })],
            dateFrom: "-30d",
            interval: "month",
            display: "ActionsBarValue",
            breakdown: PROPERTIES.SCREEN,
          }),
        ),
        insight(
          "native-mobile-feature-adoption",
          "Native mobile control adoption",
          "Unique anonymous iOS installation IDs using each allowlisted phone-local control, such as pairing, deep links, notifications, or dictation.",
          trends({
            series: [eventNode(EVENTS.MOBILE_FEATURE_USED, "Native control users", { math: "dau" })],
            dateFrom: "-30d",
            interval: "month",
            display: "ActionsBarValue",
            breakdown: PROPERTIES.FEATURE,
          }),
        ),
        insight(
          "native-mobile-feature-outcomes",
          "Native mobile control outcomes",
          "Allowlisted outcomes for direct iOS controls, split into opened, started, completed, cancelled, failure, approved, or denied.",
          trends({
            series: [eventNode(EVENTS.MOBILE_FEATURE_USED, "Native control outcomes")],
            breakdown: PROPERTIES.OUTCOME,
          }),
        ),
        insight(
          "native-mobile-connection-outcomes",
          "Native mobile sign-in, pairing and adoption outcomes",
          "How iOS sign-in, pairing a computer, and adopting a machine end (each by its closed outcome), plus Quick Connect uses by source.",
          trends({
            series: [
              eventNode(EVENTS.MOBILE_SIGN_IN_OUTCOME, "Sign-in"),
              eventNode(EVENTS.MOBILE_PAIRING_OUTCOME, "Pairing"),
              eventNode(EVENTS.MOBILE_MACHINE_ADOPTION_OUTCOME, "Machine adoption"),
            ],
            breakdown: PROPERTIES.OUTCOME,
          }),
        ),
        insight(
          "native-mobile-quick-connect",
          "Native mobile Quick Connect uses",
          "Weekly Quick Connect uses on iOS, by where the person started it.",
          trends({
            series: [eventNode(EVENTS.MOBILE_QUICK_CONNECT_USED, "Quick Connect")],
            breakdown: PROPERTIES.SOURCE,
          }),
        ),
        insight(
          "native-mobile-errors",
          "Native mobile errors by kind",
          "Coarse recoverable iOS error categories. Raw messages and stack traces are never captured.",
          trends({
            series: [eventNode(EVENTS.MOBILE_ERROR, "Native mobile errors")],
            breakdown: PROPERTIES.ERROR_KIND,
          }),
        ),
        insight(
          "native-mobile-event-budget",
          "Native mobile analytics attempts accepted vs dropped",
          "Delayed device-budget rollups for iOS's 20-event/day ceiling; a rollup appears only after a later-day capture.",
          trends({
            series: [
              eventNode(EVENTS.MOBILE_ANALYTICS_BUDGET, "Accepted", {
                math: "sum",
                mathProperty: PROPERTIES.SENT_COUNT,
              }),
              eventNode(EVENTS.MOBILE_ANALYTICS_BUDGET, "Dropped", {
                math: "sum",
                mathProperty: PROPERTIES.DROPPED_COUNT,
              }),
            ],
            interval: "day",
            dateFrom: "-30d",
          }),
        ),
      ],
    },
    {
      key: "marketing-acquisition",
      name: "ADE · Marketing acquisition",
      description: "Public-site reach, page interest, conversion intent, reliability, and its isolated event budget.",
      pinned: true,
      insights: [
        insight(
          "gravity-first-two-days",
          "Gravity vs other sign-ups in the first 48 hours",
          "30d sign-ups since Dec 18, 2026 with 48h observed. First-day user turns and completions cover hours 0–24. Day 1 covers hours 24–48. Rates use all eligible sign-ups. Both days requires a user turn in each window. See Sign-ups & activation for individual campaigns.",
          earlyReturnTable(),
        ),
        insight(
          "daily-real-website-visitors",
          "Real website visitors",
          "People who viewed a page of the website each day. Leaves out the `/open` link page, which link-preview and link-safety scanners load far more than people do, and any event PostHog classifies as a bot, crawler or headless browser from its user agent. Site events carry the user agent from 2026-11-02; earlier events have none and classify as bots, so the chart starts that day.",
          trends({
            series: [eventNode(EVENTS.MARKETING_SCREEN_VIEWED, "Real visitors", {
              math: "dau",
              properties: [
                NOT_OPEN_LINK,
                eventProperty(PROPERTIES.IS_BOT, ["false"]),
              ],
            })],
            interval: "day",
            dateFrom: "-30d",
          }),
        ),
        insight(
          "homepage-get-started-funnel",
          "Homepage to download funnel",
          "Public-site visit → homepage view → a button that starts a download, opens the App Store or TestFlight, or opens the web app, within seven days. Marketing identities never enter product-retention metrics.",
          funnel({
            series: [
              eventNode(EVENTS.MARKETING_APP_OPENED, "Visited the site", { properties: [NOT_LINK_PAGE] }),
              eventNode(EVENTS.MARKETING_SCREEN_VIEWED, "Viewed the homepage", {
                properties: [eventProperty(PROPERTIES.SCREEN, "home")],
              }),
              eventNode(EVENTS.MARKETING_CTA_CLICKED, "Started a download or opened the web app", {
                properties: [eventProperty(PROPERTIES.CTA_LABEL, [...DOWNLOAD_CTA_LABELS, "open_web_client"])],
              }),
            ],
          }),
        ),
        insight(
          "homepage-cloud-cta",
          "Homepage cloud CTA: clicks → web sign-ups",
          "Weekly: real visitors pressing the home page's \"Get a free cloud computer for your agents\" (cta_label cloud_signup), and web sign-ups after it (ade_signed_up with signup_entry site_cloud_cta, same browser within a week). No link pages or bots. Primary CTA since the first site deploy after 2026-11-30 (before: about 5% of real visitors pressed download).",
          trends({
            series: [
              eventNode(EVENTS.MARKETING_CTA_CLICKED, "Cloud CTA clickers", {
                math: "dau",
                properties: [
                  eventProperty(PROPERTIES.CTA_LABEL, "cloud_signup"),
                  NOT_LINK_PAGE,
                  eventProperty(PROPERTIES.IS_BOT, ["false"]),
                ],
              }),
              eventNode(EVENTS.SIGNED_UP, "Web sign-ups from the CTA", {
                properties: [eventProperty(PROPERTIES.SIGNUP_ENTRY, "site_cloud_cta")],
              }),
            ],
            dateFrom: "-60d",
          }),
        ),
        insight(
          "marketing-page-interest",
          "Marketing page interest",
          "Unique anonymous visitors to each allowlisted public-site page over the last 30 days.",
          trends({
            series: [eventNode(EVENTS.MARKETING_SCREEN_VIEWED, "Page visitors", { math: "dau" })],
            dateFrom: "-30d",
            interval: "month",
            display: "ActionsBarValue",
            breakdown: PROPERTIES.SCREEN,
          }),
        ),
        insight(
          "marketing-cta-interest",
          "Marketing CTA interest",
          "Unique anonymous visitors using each allowlisted public-site call to action over the last 30 days.",
          trends({
            series: [eventNode(EVENTS.MARKETING_CTA_CLICKED, "CTA visitors", { math: "dau" })],
            dateFrom: "-30d",
            interval: "month",
            display: "ActionsBarValue",
            breakdown: PROPERTIES.CTA_LABEL,
          }),
        ),
        insight(
          "download-clicks-by-referrer",
          "Download clickers by referring site",
          "Unique visitors pressing a button that starts a download or opens the App Store or TestFlight each week, by the site that sent their visit ($direct when none). Installs cannot be tied to one visit, so compare these per source with the installs card below.",
          trends({
            series: [eventNode(EVENTS.MARKETING_CTA_CLICKED, "Download clickers", {
              math: "dau",
              properties: [eventProperty(PROPERTIES.CTA_LABEL, DOWNLOAD_CTA_LABELS), NOT_OPEN_LINK],
            })],
            breakdown: PROPERTIES.REFERRING_DOMAIN,
            breakdownLimit: 10,
          }),
        ),
        insight(
          "download-clicks-by-campaign",
          "Download clickers by campaign source",
          "Unique visitors pressing a button that starts a download or opens the App Store or TestFlight each week, by the utm_source of the link they arrived on. Untagged visits show as none.",
          trends({
            series: [eventNode(EVENTS.MARKETING_CTA_CLICKED, "Download clickers", {
              math: "dau",
              properties: [eventProperty(PROPERTIES.CTA_LABEL, DOWNLOAD_CTA_LABELS), NOT_OPEN_LINK],
            })],
            breakdown: PROPERTIES.UTM_SOURCE,
            breakdownLimit: 10,
          }),
        ),
        insight(
          "downloads-vs-installs",
          "Download clicks vs installs, first iOS opens and sign-ups",
          "Weekly: visitors who pressed a download button, new desktop/brain installs (development builds excluded), first opens of the iOS app, and new accounts. The gap between the first line and the rest is the download-to-launch drop-off.",
          trends({
            series: [
              eventNode(EVENTS.MARKETING_CTA_CLICKED, "Download clickers", {
                math: "dau",
                properties: [eventProperty(PROPERTIES.CTA_LABEL, DOWNLOAD_CTA_LABELS), NOT_OPEN_LINK],
              }),
              eventNode(EVENTS.APP_INSTALLED, "New installs", {
                properties: [eventProperty(PROPERTIES.INSTALL_SOURCE, "development", "is_not"), EXCLUDE_CLOUD_COMPUTER],
              }),
              eventNode(EVENTS.MOBILE_APP_OPENED, "First iOS opens", {
                properties: [eventProperty(PROPERTIES.FIRST_OPEN, "true"), EXCLUDE_UNKNOWN_IPHONE],
              }),
              eventNode(EVENTS.SIGNED_UP, "Sign-ups"),
            ],
          }),
        ),
        insight(
          "homepage-sections-reached",
          "Homepage: how far people get",
          "Visitors who stopped at each home page section in the last 30 days. Compare each bar with the hero. Counted from the first site deploy after 2027-01-01.",
          trends({
            series: [eventNode(EVENTS.MARKETING_SECTION_VIEWED, "Visitors", { math: "dau", properties: [eventProperty(PROPERTIES.SCREEN, "home")] })],
            dateFrom: "-30d",
            interval: "month",
            display: "ActionsBarValue",
            breakdown: PROPERTIES.SECTION,
          }),
        ),
        insight(
          "marketing-demo-tabs",
          "Live demo: people who used it, by tab",
          "Visitors who pressed something in the live demo in the last 30 days, by the demo tab they were on.",
          trends({
            series: [eventNode(EVENTS.MARKETING_DEMO_USED, "Visitors", { math: "dau" })],
            dateFrom: "-30d",
            interval: "month",
            display: "ActionsBarValue",
            breakdown: PROPERTIES.DEMO_TAB,
          }),
        ),
        insight(
          "marketing-prompt-box",
          "Prompt box, step by step",
          "Visitors in the box group of the hero test (home, /free, /cloud, /ios-apps) in the last 30 days, by step: seen, started typing, changed the model or computer, submitted, saw the sign-in, closed it or chose a way in, and left for DAEX Web.",
          trends({
            series: [eventNode(EVENTS.MARKETING_PROMPT_BOX, "Visitors", {
              math: "dau",
              properties: [eventProperty(PROPERTIES.HOME_BOX_GROUP, "box")],
            })],
            dateFrom: "-30d",
            interval: "month",
            display: "ActionsBarValue",
            breakdown: PROPERTIES.ACTION,
          }),
        ),
        insight(
          "marketing-prompt-box-test",
          "Hero test • prompt box vs classic buttons",
          "30d visitors by first exposure, once 72h have passed. Pressed: Build it here, or any button that starts a download or opens DAEX Web. Pressed to ran an agent: first 48h. Came back: a turn 20h+ after the first. Signed up means a new account. Desktop sign-ups cannot be tied to a site visit, so both groups miss them. From the first site deploy after 2027-01-02.",
          promptBoxTestTable(),
        ),
        insight(
          "marketing-prompt-box-funnel",
          "Hero test: prompt box group",
          "Saw the page → pressed Build it here → left for DAEX Web → signed up → ran an agent, within seven days.",
          promptBoxFunnel("box"),
        ),
        insight(
          "marketing-classic-hero-funnel",
          "Hero test: classic group",
          "Saw the page → pressed a button that starts a download or opens DAEX Web → signed up → ran an agent, within seven days.",
          promptBoxFunnel("classic"),
        ),
        insight(
          "marketing-link-destinations",
          "Where unnamed links send people",
          "Visitors who clicked a link or button that is not a tracked call to action, by the kind of place it goes, in the last 30 days.",
          trends({
            series: [eventNode(EVENTS.MARKETING_LINK_CLICKED, "Visitors", { math: "dau" })],
            dateFrom: "-30d",
            interval: "month",
            display: "ActionsBarValue",
            breakdown: PROPERTIES.DESTINATION,
          }),
        ),
        insight(
          "marketing-active-time",
          "Typical active seconds by page",
          "Median active seconds (the visitor moved, pressed or typed in the last 30 seconds) for one view of a page, over 30 days. A view reports each time its tab is hidden; only its highest total counts.",
          activeTimeTable(),
        ),
        insight(
          "marketing-errors-by-kind",
          "Marketing errors by kind",
          "Coarse public-site error categories. Raw messages and stack traces are never captured.",
          trends({
            series: [eventNode(EVENTS.MARKETING_ERROR, "Marketing errors")],
            breakdown: PROPERTIES.ERROR_KIND,
          }),
        ),
        insight(
          "marketing-event-budget",
          "Marketing analytics attempts accepted vs dropped",
          "Daily browser-budget rollups, isolated from the desktop/runtime installation budget.",
          trends({
            series: [
              eventNode(EVENTS.MARKETING_ANALYTICS_BUDGET, "Accepted", {
                math: "sum",
                mathProperty: PROPERTIES.SENT_COUNT,
              }),
              eventNode(EVENTS.MARKETING_ANALYTICS_BUDGET, "Dropped", {
                math: "sum",
                mathProperty: PROPERTIES.DROPPED_COUNT,
              }),
            ],
            interval: "day",
            dateFrom: "-30d",
          }),
        ),
      ],
    },
    {
      key: "reliability-budget",
      name: "ADE · Reliability and analytics budget",
      description: "Product errors, successful feature activity, and hard visibility into PostHog event-volume guardrails.",
      pinned: true,
      insights: [
        insight(
          "errors-by-surface",
          "Errors by surface",
          "Allowlisted error events by ADE surface. Error messages and stack traces are never included.",
          trends({
            series: [eventNode(EVENTS.ERROR, "Errors")],
            breakdown: PROPERTIES.SURFACE,
          }),
        ),
        insight(
          "errors-by-kind",
          "Errors by kind",
          "Allowlisted error categories over the last 30 days.",
          trends({
            series: [eventNode(EVENTS.ERROR, "Errors")],
            dateFrom: "-30d",
            interval: "month",
            display: "ActionsBarValue",
            breakdown: PROPERTIES.ERROR_KIND,
          }),
        ),
        insight(
          "unrecoverable-errors",
          "Errors by feature and action",
          "Allowlisted error counts split by feature, then by the coarse action category where the error has one (chat turn failures carry only the feature). Raw messages and stack traces are excluded.",
          trends({
            series: [eventNode(EVENTS.ERROR, "Errors")],
            breakdowns: [PROPERTIES.FEATURE, PROPERTIES.ACTION],
          }),
        ),
        insight(
          "work-session-outcomes",
          "First agent-turn outcomes",
          "The first persisted terminal agent turn in each work session, split into completed, cancelled, or failed outcomes.",
          trends({
            series: [eventNode(EVENTS.WORK_SESSION_COMPLETED, "Settled work sessions")],
            breakdown: PROPERTIES.OUTCOME,
          }),
        ),
        insight(
          "reliability-incidents",
          "Reliability incidents",
          "Brain wedge recoveries, lost window renderers, failed brain actions, sustained route-publish failures, unreadable brain account sessions, relay suppression by a rival process, and update-flow aborts/escalations. Coarse counts only; command names are closed action slugs and no payload content is ever attached.",
          trends({
            series: [
              eventNode(EVENTS.BRAIN_RECOVERED, "Brain recovered from wedge"),
              eventNode(EVENTS.RENDERER_RECOVERED, "Window renderer lost"),
              eventNode(EVENTS.BRAIN_ACTION_FAILED, "Brain action failed"),
              eventNode(EVENTS.PUBLISH_FAILING, "Route publish failing"),
              eventNode(EVENTS.RELAY_SUPPRESSED, "Relay suppressed by rival process"),
              eventNode(EVENTS.ACCOUNT_SESSION_UNREADABLE, "Brain account session unreadable"),
              eventNode(EVENTS.UPDATE_INSTALL_ABORTED, "Update install aborted"),
              eventNode(EVENTS.UPDATE_QUIT_ESCALATED, "Update quit escalated"),
              eventNode(EVENTS.UPDATE_INSTALL_DID_NOT_LAND, "Update did not land"),
              eventNode(EVENTS.UPDATE_AUTO_APPLIED, "Update auto-applied"),
              eventNode(EVENTS.UPDATE_PROMPTED, "Manual update decision"),
            ],
            interval: "day",
            dateFrom: "-30d",
          }),
        ),
        insight(
          "publish-failures-by-code",
          "Route publish failures by code",
          "Sustained failures to publish this machine's route to the account, split by the closed failure code. A code such as `token_unreadable` is its own line here; the Reliability incidents chart shows only the total.",
          trends({
            series: [eventNode(EVENTS.PUBLISH_FAILING, "Route publish failing")],
            interval: "day",
            dateFrom: "-30d",
            breakdown: PROPERTIES.CODE,
          }),
        ),
        insight(
          "reliability-per-install-by-channel",
          "Failures per active install: beta vs stable",
          `Brain wedge recoveries, failed brain actions and route-publish failures per install (machine) that opened ADE, by release channel. Beta has far fewer installs, so compare rates, not counts: a beta line above stable is a regression to stop before stable.${MINIMUM_VOLUME_NOTE}`,
          trends({
            series: [
              eventNode(EVENTS.BRAIN_RECOVERED, "Brain recoveries"),
              eventNode(EVENTS.BRAIN_ACTION_FAILED, "Brain action failures"),
              eventNode(EVENTS.PUBLISH_FAILING, "Publish failing"),
              eventNode(EVENTS.APP_OPENED, "Active installs", MACHINES),
            ],
            formula: "(A + B + C) / D",
            interval: "day",
            dateFrom: "-30d",
            breakdown: PROPERTIES.RELEASE_CHANNEL,
          }),
        ),
        insight(
          "update-prompt-decisions",
          "Manual update prompt decisions",
          "Accepted, deferred, and dismissed decisions for downloaded desktop updates.",
          trends({
            series: [eventNode(EVENTS.UPDATE_PROMPTED, "Update decisions")],
            breakdown: PROPERTIES.USER_ACTION,
            interval: "day",
            dateFrom: "-30d",
          }),
        ),
        insight(
          "daex-voice-server-outcomes",
          "DAEX Voice server mint & refusal outcomes",
          "Server-side POST /voice/session and /voice/usage events, plus refused /voice/webrtc connects, from account-directory split by result and closed refusal reason (caps, plan gate, upstream errors). Refusals are deduplicated to one per account, route, reason, and hour.",
          trends({
            series: [eventNode(EVENTS.DAEX_VOICE, "Voice server requests")],
            breakdowns: [PROPERTIES.RESULT, PROPERTIES.REASON],
            interval: "day",
            dateFrom: "-30d",
          }),
        ),
        insight(
          "update-control-plane",
          "Update rollout control",
          "Server-side Traffic Cop changes by action: ring pins and promotions, kill switches, track switches, and ring-only signed JS layer offers set or cleared. Closed values only.",
          trends({
            series: [eventNode(EVENTS.UPDATE_CONTROL, "Update control changes")],
            breakdown: PROPERTIES.ACTION,
            interval: "day",
            dateFrom: "-30d",
          }),
        ),
        insight(
          "analytics-sent-vs-dropped",
          "Delayed local budget rollups",
          "A local rollup appears only when an installation captures again on a later UTC day. Accepted means admitted to ADE's bounded queue, not confirmed delivered by PostHog; the current day and installations that do not return are intentionally absent.",
          trends({
            series: [
              eventNode(EVENTS.ANALYTICS_BUDGET, "Accepted/enqueued", {
                math: "sum",
                mathProperty: PROPERTIES.SENT_COUNT,
              }),
              eventNode(EVENTS.ANALYTICS_BUDGET, "Dropped", {
                math: "sum",
                mathProperty: PROPERTIES.DROPPED_COUNT,
              }),
            ],
            interval: "day",
            dateFrom: "-30d",
          }),
        ),
        insight(
          "analytics-drop-reasons",
          "Analytics drops by reason",
          "Delayed dropped-event rollups by daily/event/key cap, rate limit, duplicate, invalid input, transport, or other coarse reason. Current-day and non-returning-installation drops are not represented.",
          trends({
            series: [
              eventNode(EVENTS.ANALYTICS_BUDGET, "Dropped", {
                math: "sum",
                mathProperty: PROPERTIES.DROPPED_COUNT,
              }),
            ],
            dateFrom: "-30d",
            interval: "month",
            display: "ActionsBarValue",
            breakdown: PROPERTIES.DROP_REASON,
          }),
        ),
        ...volumeInsights(),
      ],
    },
    {
      key: "signups-activation",
      name: "ADE · Sign-ups & activation",
      description: "Start with Gravity acquisition, first-hour Home conversion and Cloud provider sign-in. Clerk supplies sign-ups, reconciled weekly by scripts/analytics/reconcile-signups.mjs.",
      pinned: true,
      insights: [
        insight(
          "weekly-signups",
          "Weekly sign-ups",
          "New ADE accounts each week, from the account directory's Clerk webhook. Team accounts are left out.",
          trends({
            series: [eventNode(EVENTS.SIGNED_UP, "Sign-ups")],
            dateFrom: "-180d",
          }),
        ),
        insight(
          "signup-activation-funnel",
          "Sign-up to activation funnel",
          "People who signed up → identified an ADE app with that account → completed a first work session, within 14 days. Person-based: the identify merges the app's install into the account.",
          funnel({
            series: [
              eventNode(EVENTS.SIGNED_UP, "Signed up"),
              eventNode("$identify", "Signed in to an ADE app"),
              eventNode(EVENTS.ACTIVATED, "Completed a first work session"),
            ],
            windowInterval: 14,
          }),
        ),
        insight(
          "signup-real-use-funnel",
          "Gravity acquisition → own plan → return → paid",
          "30d sign-ups since Dec 5, 2026 by campaign. User turn → completed own-provider turn (proxy) → another user turn on a later date 20h+ after first run → non-comp Plus/Pro/Max change. Eligible means own users with 20h follow-up. All returns and all paid also count paths skipping steps. Recent cohorts are still maturing.",
          acquisitionTable(),
        ),
        insight(
          "first-hour-home",
          "First hour after sign-up by surface",
          "30d sign-ups since Dec 24, 2026 with a full hour observed. Any run and completion cover every route. Empty Home (no projects) → attempted → user turn → completion approximates the zero-GitHub path. Ran without attempt counts people with a turn after empty Home but no recorded Home attempt that hour.",
          firstHourTable(),
        ),
        insight(
          "cloud-provider-sign-in",
          "Cloud provider sign-in steps and switches",
          "30d step counts. Compare people shown with people signed in within an hour of a same-provider showing. Code entry is optional. Free model means switched away. OpenCode confirmations include switch destinations, so only appear in raw counts. Multiple launches may overlap.",
          hogqlTable(`select provider, countIf(length(displays) > 0) as shown_people,
            sum(length(displays)) as shown, sum(sent) as code_sent, sum(refused) as code_refused,
            sum(switched) as free_model, sum(expired) as timed_out, sum(stopped) as cancelled,
            sum(length(confirmations)) as signed_in_raw,
            countIf(provider not in ('opencode', 'unknown') and
              arrayExists(t -> arrayExists(s -> s <= t and t < s + interval 1 hour, displays), confirmations)) as signed_in_people
          from (
            select person_id, ifNull(properties.provider, 'unknown') as provider,
              groupArrayIf(timestamp, properties.step = 'shown') as displays,
              groupArrayIf(timestamp, properties.step = 'signed_in') as confirmations,
              countIf(properties.step = 'code_sent') as sent, countIf(properties.step = 'code_refused') as refused,
              countIf(properties.step = 'free_model') as switched, countIf(properties.step = 'timed_out') as expired,
              countIf(properties.step = 'cancelled') as stopped
            from events where {filters} and event = '${EVENTS.CLOUD_SIGN_IN_STEP}'
              and timestamp >= now() - interval 30 day
            group by person_id, provider
          ) group by provider order by shown desc`),
        ),
        insight(
          "github-connect-server-funnel",
          "GitHub connect funnel (server)",
          "Every GitHub App connect the account server started → GitHub sent the person back → the grant was saved, within one day (`ade_github_app_connect`). Server-side, so no ad blocker or page unload loses a step. Break down by `connect_mode` (install_and_auth: GitHub's one-screen Install & Authorize; oauth_reauth: the sign-in alone) to compare them.",
          funnel({
            series: ["started", "returned", "connected"].map((step) => eventNode(EVENTS.GITHUB_APP_CONNECT, step, {
              properties: [eventProperty(PROPERTIES.STEP, step)],
            })),
            windowInterval: 1,
          }),
        ),
        insight(
          "github-connect-free-credits-funnel",
          "Connect GitHub to free credits funnel",
          "\"Connect GitHub\" clicked in an app (`entry_surface` says where) → back from GitHub → the free credits turned on, within one day (`ade_feature_used`, action `free_plan_github_connect`). The last step carries `repos_visible_count_bucket`: 0 means the sign-in sees no repository yet.",
          funnel({
            series: [
              ["started", "Connect GitHub clicked"],
              ["returned", "Back from GitHub"],
              ["unlocked", "Free credits on"],
            ].map(([outcome, label]) => eventNode(EVENTS.FEATURE_USED, label, {
              properties: [
                eventProperty(PROPERTIES.ACTION, "free_plan_github_connect"),
                eventProperty(PROPERTIES.OUTCOME, outcome),
              ],
            })),
            windowInterval: 1,
          }),
        ),
        insight(
          "desktop-sign-in-funnel",
          "Desktop sign-in funnel",
          "ADE account sign-ins started on desktop or the CLI → completed, within one day (`ade_feature_used`, feature `account_sign_in`).",
          funnel({
            series: [
              eventNode(EVENTS.FEATURE_USED, "Sign-in started", {
                properties: [
                  eventProperty(PROPERTIES.FEATURE, "account_sign_in"),
                  eventProperty(PROPERTIES.OUTCOME, "started"),
                ],
              }),
              eventNode(EVENTS.FEATURE_USED, "Sign-in completed", {
                properties: [
                  eventProperty(PROPERTIES.FEATURE, "account_sign_in"),
                  eventProperty(PROPERTIES.OUTCOME, "completed"),
                ],
              }),
            ],
            windowInterval: 1,
          }),
        ),
        insight(
          "desktop-onboarding-funnel",
          "First-run setup funnel",
          "The first-run cards on a new computer, in order: welcome → sign-in → connect agents → bring projects in → done, within one day (`ade_feature_used`, feature `onboarding`). The step people leave on is the drop. Sent from the first desktop release after 1.2.130-beta.2.",
          funnel({
            series: [
              ["onboarding_welcome_shown", "Welcome shown"],
              ["onboarding_sign_in_shown", "Sign-in shown"],
              ["onboarding_agents_shown", "Connect agents shown"],
              ["onboarding_projects_shown", "Bring projects in shown"],
              ["onboarding_completed", "Setup finished"],
            ].map(([action, label]) => eventNode(EVENTS.FEATURE_USED, label, {
              properties: [
                eventProperty(PROPERTIES.FEATURE, "onboarding"),
                eventProperty(PROPERTIES.ACTION, action),
              ],
            })),
            windowInterval: 1,
          }),
        ),
        insight(
          "desktop-onboarding-agents-connected",
          "Agents connected when leaving first-run setup",
          "How many coding agents were connected when a new computer left the \"Connect your agents\" card (Continue or Skip), by `count_bucket`. \"0\" is a person who cannot start a chat yet: the drop between sign-in and a first chat. Sent from the first desktop release after 2026-11-22.",
          trends({
            series: [eventNode(EVENTS.FEATURE_USED, "Left the agents card", {
              properties: [
                eventProperty(PROPERTIES.FEATURE, "onboarding"),
                eventProperty(PROPERTIES.ACTION, "onboarding_agents_done"),
              ],
            })],
            breakdown: PROPERTIES.COUNT_BUCKET,
          }),
        ),
        insight(
          "web-onboarding-funnel",
          "Hosted web onboarding stages (weekly)",
          "Weekly unique browsers/accounts at each hosted web onboarding stage: human-verified landing (web_client_boot), sign-in gate viewed, signed in, and computer picked or cloud started. Signed-out steps use anonymous browser IDs (`adeweb_`) and signed-in steps use account hashes (`ade_user_`), so stages are compared side by side here rather than in MAU/WAU/DAU charts.",
          trends({
            series: [
              eventNode(EVENTS.APP_OPENED, "Opened DAEX Web", {
                math: "dau",
                properties: [eventProperty(PROPERTIES.SOURCE, "web_client_boot")],
              }),
              eventNode(EVENTS.FEATURE_USED, "Viewed sign-in gate", {
                math: "dau",
                properties: [
                  eventProperty(PROPERTIES.FEATURE, "onboarding"),
                  eventProperty(PROPERTIES.ACTION, "web_gate_viewed"),
                  eventProperty(PROPERTIES.SOURCE, "web_pre_connect"),
                ],
              }),
              eventNode(EVENTS.FEATURE_USED, "Signed in on web", {
                math: "dau",
                properties: [
                  eventProperty(PROPERTIES.FEATURE, "onboarding"),
                  eventProperty(PROPERTIES.ACTION, "web_signed_in"),
                  eventProperty(PROPERTIES.SOURCE, "web_pre_connect"),
                ],
              }),
              eventNode(EVENTS.FEATURE_USED, "Picked computer or started cloud", {
                math: "dau",
                properties: [
                  eventProperty(PROPERTIES.FEATURE, "onboarding"),
                  eventProperty(PROPERTIES.ACTION, ["web_machine_picked", "web_cloud_started"]),
                  eventProperty(PROPERTIES.SOURCE, "web_pre_connect"),
                ],
              }),
            ],
            interval: "week",
            dateFrom: "-90d",
            display: "ActionsBar",
          }),
        ),
        insight(
          "web-sign-in-failures",
          "Why web sign-ins fail",
          "Failed sign-ins on the web card each week, by the way pressed and the reason. Counted from the first web client deploy after 2027-01-02.",
          trends({
            series: [eventNode(EVENTS.FEATURE_USED, "Failed sign-ins", {
              math: "dau",
              properties: [
                eventProperty(PROPERTIES.ACTION, "web_sign_in"),
                eventProperty(PROPERTIES.OUTCOME, "failed"),
              ],
            })],
            breakdowns: [PROPERTIES.AUTH_METHOD, PROPERTIES.REASON],
          }),
        ),
        insight(
          "desktop-sign-in-outcomes",
          "Desktop sign-in outcomes",
          "How each account sign-in attempt ended: completed, failed or cancelled (started is the denominator).",
          trends({
            series: [eventNode(EVENTS.FEATURE_USED, "Sign-in attempts", {
              properties: [eventProperty(PROPERTIES.FEATURE, "account_sign_in")],
            })],
            breakdown: PROPERTIES.OUTCOME,
          }),
        ),
        insight(
          "signups-by-method",
          "Sign-ups by method",
          "New accounts each week by how they signed up (Google, GitHub, email, ...).",
          trends({
            series: [eventNode(EVENTS.SIGNED_UP, "Sign-ups")],
            breakdown: PROPERTIES.SIGNUP_METHOD,
            dateFrom: "-180d",
          }),
        ),
      ],
    },
    {
      key: "retention-churn",
      name: "ADE · Retention & churn",
      description: "First-day AI plan and day 7 returns, observed paying accounts and plan changes, weekly app retention, lifecycle emails and account deletions.",
      pinned: true,
      insights: [
        insight(
          "day-seven-by-plan",
          "Day 7 retention by first-day AI plan",
          "Sign-ups 8–30 days ago since Dec 5, 2026. Completed user turns in the first 24h set the group. Own is a provider proxy. Free includes DAEX and Zen. A return is a user turn 24–192h after sign-up. D7 is 168–192h. Groups stay fixed even if the person switches later.",
          retentionByPlanTable(),
        ),
        insight(
          "cloud-paid-accounts",
          "Paying accounts observed and plan changes",
          "30d Cloud accounts by latest observed plan from actions or daily rollups. Paid excludes gifts. Changes count events by destination plan, including returns to Free. Coverage depends on Cloud activity. Use Stripe for subscriber totals.",
          hogqlTable(`select tier, countIf(latest = tier) as last_seen_accounts,
            countIf(latest = tier and tier in ('plus', 'pro', 'max')) as paying,
            sum(changes) as changes_to_plan
          from (
            select person_id, tier, countIf(is_change) as changes,
              argMax(tier, max(timestamp)) over (partition by person_id) as latest
            from (
              select person_id, timestamp, ${PLAN_CHANGE} as is_change,
                if(toString(properties.comp) = 'true', 'comp', properties.plan) as tier
              from events where {filters} and timestamp >= now() - interval 30 day
                and event in ('${EVENTS.CLOUD_ACTION}', '${EVENTS.CLOUD_DAY}')
                and properties.plan in ('free', 'plus', 'pro', 'max')
            ) group by person_id, tier
          ) group by tier order by last_seen_accounts desc`),
        ),
        insight(
          "signup-weekly-retention",
          "Weekly retention after sign-up",
          "People who signed up, and whether they used an ADE app (any interactive event from desktop, CLI, iOS or the hosted web client; never the marketing site) in each later week.",
          retention({
            event: EVENTS.SIGNED_UP,
            returning: RETURNING_APP_USE,
            retentionType: "retention_first_time",
          }),
        ),
        insight(
          "weekly-active-installs",
          "Weekly installs that opened ADE",
          "Installs (machines, by `machine_id`) that opened ADE in each week, leaving out signed-out hosted web landings. PostHog's lifecycle chart cannot be used here: it needs person profiles, and ADE's ordinary events have person processing off. Pair this with the retention card above; the in-app `[ade:returning]` survey asks people who come back what pulled them away.",
          trends({
            series: [eventNode(EVENTS.APP_OPENED, "Active installs", { ...MACHINES, properties: [EXCLUDE_SIGNED_OUT_WEB_LANDING] })],
            interval: "week",
          }),
        ),
        insight(
          "welcome-emails-sent",
          "Day-2 welcome emails sent",
          "The getting-started email a new account gets a day after sign-up (account directory, `welcomeEmail.ts`), by `variant`: `start` had no computer yet (it offers ADE in the browser on ADE Cloud, or the desktop app), `first_chat` had one of its own or in ADE Cloud. Clicks land on the site with `utm_campaign=welcome_day2`. Sent from 2026-11-22.",
          trends({
            series: [eventNode(EVENTS.WELCOME_EMAIL_SENT, "Welcome emails sent")],
            interval: "day",
            dateFrom: "-30d",
            breakdown: PROPERTIES.VARIANT,
          }),
        ),
        insight(
          "lifecycle-email-return-7d",
          "Lifecycle email: returned within 7 days, sent vs held out",
          "Accounts a lifecycle email campaign reached (account directory, `lifecycleEmail/engine.ts`), by `variant`: `sent` got the email, `held_out` is the campaign's fixed ~10% that got none. Step 2: any use of a DAEX app within 7 days. The gap between the two rates is the lift. Filter on `campaign_id` for one campaign.",
          (() => {
            const query = funnel({
              series: [
                eventNode(EVENTS.LIFECYCLE_EMAIL_SENT, "Lifecycle email (sent or held out)"),
                eventNode(null, "Used a DAEX app", { properties: [...APP_ACTIVE_USE] }),
              ],
              dateFrom: "-30d",
              windowInterval: 7,
            });
            query.source.breakdownFilter = { breakdown: PROPERTIES.VARIANT, breakdown_type: "event" };
            return query;
          })(),
        ),
        insight(
          "account-deletion-outcomes",
          "Account deletion attempts by outcome",
          "Daily attempts by client and reported outcome. A person can retry after a lost response. The weekly Clerk webhook chart counts actual deletions.",
          accountDeletionAttempts(),
        ),
        insight(
          "account-deletion-failures",
          "Account deletion failures by reason",
          "Daily failed attempts by client and failure reason. A timeout means the client did not receive confirmation. Deletion may still have succeeded.",
          accountDeletionAttempts(true),
        ),
        insight(
          "weekly-account-deletions",
          "Weekly account deletions",
          "Accounts deleted each week, from the account directory's Clerk webhook. The deletion carries no internal flag of its own, so ADE's own accounts are left out by the `is_internal` person property their sign-up set.",
          trends({
            series: [eventNode(EVENTS.ACCOUNT_DELETED, "Accounts deleted")],
            dateFrom: "-180d",
            properties: [{ key: PROPERTIES.IS_INTERNAL, value: ["true"], operator: "is_not", type: "person" }],
          }),
        ),
      ],
    },
    {
      key: "agent-turns",
      name: "ADE · Agent turns (LLM analytics)",
      description: "One `$ai_generation` per settled agent turn: provider, catalog model (`other` for local and custom models), tokens, cost and wall-clock latency. No prompts, output or tool data. PostHog's own LLM analytics page reads the same events.",
      pinned: false,
      insights: [
        insight(
          "agent-turns-by-provider",
          "Agent turns by provider and outcome",
          "Weekly user-started turns by provider and outcome. See OpenCode adoption for the split between user turns and scheduled wakes.",
          trends({
            series: [eventNode(EVENTS.AI_GENERATION, "Turns", { properties: [eventProperty(PROPERTIES.TRIGGER, "user")] })],
            breakdowns: [PROPERTIES.AI_PROVIDER, PROPERTIES.OUTCOME],
            showLegend: true,
            dateFrom: "-30d",
          }),
        ),
        insight(
          "agent-turn-failure-rate",
          "Agent turn failure rate",
          "Failed turns over all turns, per week. A jump after a release or a provider update is the first thing to check.",
          trends({
            series: [
              eventNode(EVENTS.AI_GENERATION, "Failed", { properties: [eventProperty(PROPERTIES.AI_IS_ERROR, "true")] }),
              eventNode(EVENTS.AI_GENERATION, "All"),
            ],
            formula: "A / B",
            aggregationAxisFormat: "percentage_scaled",
          }),
        ),
        insight(
          "agent-turn-failure-rate-by-channel",
          "Agent turn failure rate: beta vs stable",
          `Failed turns over all turns per week, by release channel. A provider or harness update lands on beta first; this is where it shows.${MINIMUM_VOLUME_NOTE}`,
          trends({
            series: [
              eventNode(EVENTS.AI_GENERATION, "Failed", { properties: [eventProperty(PROPERTIES.AI_IS_ERROR, "true")] }),
              eventNode(EVENTS.AI_GENERATION, "All"),
            ],
            formula: "A / B",
            aggregationAxisFormat: "percentage_scaled",
            breakdown: PROPERTIES.RELEASE_CHANNEL,
          }),
        ),
        insight(
          "agent-turn-cost-by-model",
          "Agent spend by model",
          "Sum of `$ai_total_cost_usd` per week by model: the provider's billed figure where it reports one, else ADE's list-price estimate. Subscription turns count at list price.",
          trends({
            series: [eventNode(EVENTS.AI_GENERATION, "Cost (USD)", { math: "sum", mathProperty: PROPERTIES.AI_TOTAL_COST_USD })],
            breakdown: PROPERTIES.AI_MODEL,
          }),
        ),
        insight(
          "agent-turn-latency",
          "Median turn latency by provider",
          "Median seconds from a turn's start to its end, per provider. Long agent turns are normal; a step change is not.",
          trends({
            series: [eventNode(EVENTS.AI_GENERATION, "Median latency (s)", { math: "median", mathProperty: PROPERTIES.AI_LATENCY })],
            breakdown: PROPERTIES.AI_PROVIDER,
          }),
        ),
        insight(
          "opencode-turns-by-source",
          "OpenCode adoption and failures by source and trigger",
          "14d DAEX Free Models, Zen free, Go, Zen paid and BYO. People can appear in multiple rows. Compare user turns separately from scheduled wakes, which can retry repeatedly on a few accounts.",
          turnHealthTable("ifNull(properties.provider_source, 'unknown') as source", "properties.$ai_provider = 'opencode'"),
        ),
      ],
    },
    {
      key: "triage",
      name: "ADE · Triage",
      description: "Cloud save and restore reports, idle cleanup, machine resource pressure, DAEX Free Models usage and limits, brain failures and agent errors. Check affected people or machines alongside event volume.",
      pinned: true,
      insights: [
        insight(
          "brain-failures-by-code-and-channel",
          "Brain action failures by code and channel",
          `Machines whose brain refused or failed an action, per error code and release channel, over the last 14 days. Expected refusals are left out. \`unknown\` is a failure that carries no code; a code that appears only on beta is the next stable's regression.${MINIMUM_VOLUME_NOTE}`,
          trends({
            series: [eventNode(EVENTS.BRAIN_ACTION_FAILED, "Machines", { ...MACHINES, properties: [EXCLUDE_EXPECTED_BRAIN_FAILURES] })],
            breakdowns: [PROPERTIES.ERROR_CODE, PROPERTIES.RELEASE_CHANNEL],
            dateFrom: "-14d",
            interval: "day",
            display: "ActionsBarValue",
            breakdownLimit: 30,
          }),
        ),
        insight(
          "brain-failures-first-seen",
          "Newest failing brain actions",
          "Each failing domain and action with the build it first failed on, newest first: a row whose first build is the current beta is new. Events and machines over the last 30 days; ADE's own installs and accounts, and failures classed as an answer, left out.",
          hogqlTable([
            `select properties.${PROPERTIES.ACTION_DOMAIN} as domain, properties.${PROPERTIES.BRAIN_ACTION} as action,`,
            `  argMin(properties.${PROPERTIES.APP_VERSION}, timestamp) as first_seen_version, min(timestamp) as first_seen,`,
            `  count() as events, count(distinct coalesce(properties.${PROPERTIES.MACHINE_ID}, distinct_id)) as machines`,
            "from events",
            `where event = '${EVENTS.BRAIN_ACTION_FAILED}' and timestamp > now() - interval 30 day`,
            `  and ifNull(toString(properties.${PROPERTIES.EXPECTED_KIND}), '') not in (${EXPECTED_BRAIN_FAILURE_KINDS.map((kind) => `'${kind}'`).join(", ")})`,
            `  and ifNull(toString(properties.${PROPERTIES.IS_INTERNAL}), '') != 'true'`,
            `  and ifNull(toString(person.properties.${PROPERTIES.IS_INTERNAL}), '') != 'true'`,
            `  and ifNull(toString(properties.${PROPERTIES.REVIEW_CONTEXT}), '') != 'app_review'`,
            `  and ifNull(toString(properties.${PROPERTIES.ENVIRONMENT}), '') != 'ci'`,
            "  and {filters}",
            "group by domain, action",
            "order by first_seen desc",
            "limit 50",
          ].join("\n")),
        ),
        insight(
          "exceptions-by-fingerprint-and-channel",
          "Errors per machine: beta vs stable",
          `Machines reporting each error (\`$exception\`, by PostHog's fingerprint) per release channel over the last 14 days. An error on many machines outranks one that one machine sends a hundred times.${MINIMUM_VOLUME_NOTE}`,
          trends({
            series: [eventNode(EVENTS.EXCEPTION, "Machines", MACHINES)],
            breakdowns: [PROPERTIES.EXCEPTION_FINGERPRINT, PROPERTIES.RELEASE_CHANNEL],
            dateFrom: "-14d",
            interval: "day",
            display: "ActionsBarValue",
            breakdownLimit: 30,
          }),
        ),
        insight(
          "cloud-save-restore",
          "Cloud saves, restores and deletion safeguards",
          "14d reports and affected accounts by operation, platform, outcome and reason. Look for save failures (too_large, save_failed), partial saves (older_version) and failed or partial restore steps. Held means a safeguard fired. Missing restore rows mean no reports.",
          hogqlTable(`select properties.action as operation, properties.platform as platform,
            properties.outcome as outcome, properties.reason as reason,
            count(distinct person_id) as accounts, count() as reports
          from events where event = '${EVENTS.CLOUD_WORK}' and {filters}
            and timestamp >= now() - interval 14 day
          group by operation, platform, outcome, reason order by accounts desc, reports desc`),
        ),
        insight(
          "cloud-idle-cleanup",
          "Cloud idle cleanup and backup holds",
          "14d accounts and reports at each step. Push refused means the computer was kept because work could not be saved. Check failed email delivery separately from backup problems.",
          hogqlTable(`select properties.step as step, properties.reason as reason,
            count(distinct person_id) as accounts, count() as reports
          from events where event = '${EVENTS.CLOUD_IDLE_CLEANUP}' and {filters}
            and timestamp >= now() - interval 14 day
          group by step, reason order by accounts desc`),
        ),
        insight(
          "resource-pressure-by-kind",
          "Machines under resource pressure",
          "Daily machines by pressure kind and severity. Each machine sends at most one episode per kind every six hours. The diagnostic report's Machine health section holds the details.",
          trends({
            series: [eventNode(EVENTS.RESOURCE_PRESSURE, "Machines", MACHINES)],
            breakdowns: [PROPERTIES.KIND, PROPERTIES.SEVERITY],
            showLegend: true,
            interval: "day",
            dateFrom: "-30d",
          }),
        ),
        insight(
          "free-models-usage",
          "DAEX Free Models adoption and failures by model group",
          "14d DAEX Free Models people and turns. Hosted-capable models can use metered fallback. Metered-only models run on DAEX’s key. Unknown covers older and unrecognized IDs. Trigger separates scheduled wakes from user turns. People may use several models.",
          turnHealthTable(
            `multiIf(properties.$ai_model in (${HOSTED_MODELS}), 'hosted-capable',
              properties.$ai_model in (${METERED_MODELS}), 'metered-only', 'unknown') as model_group`,
            "properties.provider_source = 'daex_free'",
          ),
        ),
        insight(
          "free-models-refusals-by-code-and-scope",
          "DAEX Free Models refusals by code, scope and plan",
          "14d accounts and sampled refusals. The server deduplicates within a minute and caps each account, code and scope at six reports per UTC day. Unknown plan means the check ran before plan lookup.",
          hogqlTable(`select properties.code as code, properties.scope as scope, ifNull(properties.plan, 'unknown') as plan,
            count(distinct person_id) as accounts, count() as reports
          from events where event = '${EVENTS.FREE_MODELS_REFUSED}' and {filters}
            and timestamp >= now() - interval 14 day
          group by code, scope, plan order by accounts desc, reports desc`),
        ),
        insight(
          "free-models-daily-bar-by-step-and-model",
          "DAEX Free Models daily milestones",
          "14d accounts reaching each percentage of the daily allowance, by UTC day, plan and most used model. The same account can cross all three thresholds. A missing day has no reports.",
          hogqlTable(`select toDate(timestamp, 'UTC') as day, properties.plan as plan, properties.top_model as top_model,
            count(distinct if(toInt(properties.percent_used) = 50, person_id, null)) as reached_50,
            count(distinct if(toInt(properties.percent_used) = 80, person_id, null)) as reached_80,
            count(distinct if(toInt(properties.percent_used) = 100, person_id, null)) as reached_100
          from events where event = '${EVENTS.FREE_MODELS_BAR}' and {filters}
            and timestamp >= now() - interval 14 day
          group by day, plan, top_model order by day desc, reached_100 desc`),
        ),
        insight(
          "failed-turns-by-provider-and-kind",
          "Failed turns by source, trigger and error",
          "14d failures by provider, OpenCode source, trigger and error kind. Compare affected people and failed turns to spot repeated background failures. Older builds can lack these labels.",
          hogqlTable(`select properties.$ai_provider as provider, properties.provider_source as source,
            properties.trigger as trigger, properties.error_kind as error_kind,
            count(distinct person_id) as people, count() as failures
          from events where event = '${EVENTS.AI_GENERATION}' and {filters}
            and timestamp >= now() - interval 14 day and properties.$ai_is_error = true
          group by provider, source, trigger, error_kind order by failures desc limit 50`),
        ),
      ],
    },
    {
      key: "computer-use",
      name: "ADE · Computer use",
      description: "How fast and how reliable each screen is that agents read and drive (`cua_observe`, `cua_action`), and who the Jev bonus refuses. Each event is a half hour of calls, so every figure weighs by `call_count`.",
      pinned: false,
      insights: [
        insight(
          "cua-calls-by-surface",
          "Computer use speed and failures by screen",
          "Reads and actions per screen over the last 14 days: calls, mean time, the worst half hour's p95, about how many tokens each read costs the agent, and the share of calls that failed.",
          hogqlTable([
            `select event, properties.${PROPERTIES.CUA_SURFACE} as screen, sum(toFloat(properties.${PROPERTIES.CALL_COUNT})) as calls,`,
            `  round(sum(toFloat(properties.${PROPERTIES.DURATION_MS}) * toFloat(properties.${PROPERTIES.CALL_COUNT})) / calls) as mean_ms,`,
            `  max(toFloat(properties.${PROPERTIES.P95_MS})) as worst_p95_ms,`,
            `  round(sum(toFloat(properties.${PROPERTIES.EST_TOKENS}) * toFloat(properties.${PROPERTIES.CALL_COUNT}))`,
            `    / sumIf(toFloat(properties.${PROPERTIES.CALL_COUNT}), isNotNull(properties.${PROPERTIES.EST_TOKENS}))) as tokens_per_read,`,
            `  round(100 * sumIf(toFloat(properties.${PROPERTIES.CALL_COUNT}), isNotNull(properties.${PROPERTIES.ERROR_CODE})) / calls, 1) as failed_pct`,
            "from events",
            `where event in ('${EVENTS.CUA_OBSERVE}', '${EVENTS.CUA_ACTION}') and timestamp > now() - interval 14 day and {filters}`,
            "group by event, screen",
            "order by calls desc",
            "limit 50",
          ].join("\n")),
        ),
        insight(
          "cua-failures-by-code",
          "Computer use failures by screen and code",
          "What failed on each screen over the last 14 days, by action and authored error code. `uncoded` is a failure the service gave no code.",
          hogqlTable([
            `select properties.${PROPERTIES.CUA_SURFACE} as screen, ifNull(properties.${PROPERTIES.ACTION_KIND}, 'read') as action,`,
            `  properties.${PROPERTIES.ERROR_CODE} as code, properties.${PROPERTIES.SAFETY_BLOCKED} as safety_blocked,`,
            `  sum(toFloat(properties.${PROPERTIES.CALL_COUNT})) as calls, count(distinct coalesce(properties.${PROPERTIES.MACHINE_ID}, distinct_id)) as machines`,
            "from events",
            `where event in ('${EVENTS.CUA_OBSERVE}', '${EVENTS.CUA_ACTION}') and timestamp > now() - interval 14 day`,
            `  and isNotNull(properties.${PROPERTIES.ERROR_CODE}) and {filters}`,
            "group by screen, action, code, safety_blocked",
            "order by calls desc",
            "limit 50",
          ].join("\n")),
        ),
        insight(
          "copilot-sessions",
          "Scouts on the person's own screen",
          "Co-pilot sessions over the last 14 days, by mode and why each ended: steps done, and countdowns the person allowed and refused.",
          hogqlTable([
            `select properties.${PROPERTIES.COPILOT_MODE} as mode, properties.${PROPERTIES.COPILOT_END_REASON} as ended, count() as sessions,`,
            `  sum(toFloat(properties.${PROPERTIES.STEP_COUNT})) as steps, round(avg(toFloat(properties.${PROPERTIES.DURATION_MS})) / 1000) as mean_seconds,`,
            `  sum(toFloat(properties.${PROPERTIES.REVIEW_ALLOWED_COUNT})) as allowed, sum(toFloat(properties.${PROPERTIES.REVIEW_REFUSED_COUNT})) as refused`,
            "from events",
            `where event = '${EVENTS.COPILOT_SESSION}' and timestamp > now() - interval 14 day and {filters}`,
            "group by mode, ended",
            "order by sessions desc",
            "limit 50",
          ].join("\n")),
        ),
        insight(
          "copilot-brake",
          "The person's hand on the co-pilot's brake",
          "Stops over the last 14 days, by mode and cause, with the time from the hardware event to the latch. Above 16 ms the brake missed its limit.",
          hogqlTable([
            `select properties.${PROPERTIES.COPILOT_MODE} as mode, properties.${PROPERTIES.BRAKE_CAUSE} as cause, count() as stops,`,
            `  round(avg(toFloat(properties.${PROPERTIES.LATENCY_MS})), 2) as mean_ms, round(max(toFloat(properties.${PROPERTIES.LATENCY_MS})), 2) as worst_ms`,
            "from events",
            `where event = '${EVENTS.COPILOT_BRAKE}' and timestamp > now() - interval 14 day and {filters}`,
            "group by mode, cause",
            "order by stops desc",
            "limit 50",
          ].join("\n")),
        ),
        insight(
          "jev-bonus-by-result",
          "Jev bonus calls and refusals",
          "Jev calls on DAEX's key over the last 14 days, by plan, text or vision, and why one was refused. Answered calls are sampled, so `calls` is an estimate; a refusal counts once per account, reason and hour.",
          hogqlTable([
            `select properties.${PROPERTIES.RESULT} as result, properties.${PROPERTIES.REASON} as reason, properties.${PROPERTIES.PLAN} as plan, properties.${PROPERTIES.MODE} as mode,`,
            `  sum(toFloat(properties.${PROPERTIES.SAMPLE_WEIGHT})) as calls, count(distinct distinct_id) as accounts`,
            "from events",
            `where event = '${EVENTS.JEV_BONUS}' and timestamp > now() - interval 14 day and {filters}`,
            "group by result, reason, plan, mode",
            "order by calls desc",
            "limit 50",
          ].join("\n")),
        ),
      ],
    },
    {
      key: "github-star-prompt",
      name: "ADE · GitHub star prompt",
      description: "The desktop \"Star ADE on GitHub\" pill (`ade_feature_used`, feature `star_prompt`). It shows after the first sent message, returns once 20 messages after the first ×, and the second × is final. `outcome` says which showing: `prompt_first` or `prompt_second`. `star_prompt_shown` is sent once per showing per account, so it counts people, not page views.",
      pinned: false,
      insights: [
        insight(
          "star-prompt-funnel",
          "Star prompt funnel",
          "People who saw the pill → clicked through to GitHub → were detected as having starred, within 14 days. Either showing counts. The click step is optional: a person can star the repository without the pill's link.",
          funnel({
            series: [
              eventNode(EVENTS.FEATURE_USED, "Saw the pill", { properties: [STAR_PROMPT, eventProperty(PROPERTIES.ACTION, "star_prompt_shown")] }),
              { ...eventNode(EVENTS.FEATURE_USED, "Clicked to GitHub", { properties: [STAR_PROMPT, eventProperty(PROPERTIES.ACTION, "star_prompt_clicked")] }), optionalInFunnel: true },
              eventNode(EVENTS.FEATURE_USED, "Starred", { properties: [STAR_PROMPT, eventProperty(PROPERTIES.ACTION, "repo_starred")] }),
            ],
            windowInterval: 14,
          }),
        ),
        insight(
          "star-prompt-by-showing",
          "First vs second showing",
          "Each step split by which showing it came from, over the last 90 days. Shows whether the one re-ask after 20 messages earns stars or only dismissals.",
          trends({
            series: [
              eventNode(EVENTS.FEATURE_USED, "Shown", { properties: [STAR_PROMPT, eventProperty(PROPERTIES.ACTION, "star_prompt_shown")] }),
              eventNode(EVENTS.FEATURE_USED, "Clicked", { properties: [STAR_PROMPT, eventProperty(PROPERTIES.ACTION, "star_prompt_clicked")] }),
              eventNode(EVENTS.FEATURE_USED, "Dismissed", { properties: [STAR_PROMPT, eventProperty(PROPERTIES.ACTION, "star_prompt_dismissed")] }),
              eventNode(EVENTS.FEATURE_USED, "Starred", { properties: [STAR_PROMPT, eventProperty(PROPERTIES.ACTION, "repo_starred")] }),
            ],
            dateFrom: "-90d",
            interval: "month",
            display: "ActionsBarValue",
            breakdown: PROPERTIES.OUTCOME,
          }),
        ),
      ],
    },
    {
      key: "feedback",
      name: "ADE · Feedback",
      description: "What people tell ADE in the in-app surveys: product-market fit, why they left and came back, and what almost made them quit. Surveys are PostHog API surveys named `[ade:pmf]`, `[ade:returning]` or `[ade:early]`.",
      pinned: true,
      insights: [
        insight(
          "survey-responses-by-survey",
          "Responses by survey",
          "Answers sent per survey over the last 90 days.",
          trends({
            series: [eventNode(EVENTS.SURVEY_SENT, "Responses")],
            dateFrom: "-90d",
            interval: "month",
            display: "ActionsBarValue",
            breakdown: PROPERTIES.SURVEY_NAME,
          }),
        ),
        insight(
          "survey-show-dismiss-send",
          "Survey shown, dismissed and sent by surface",
          "Weekly survey activity by surface. Compare responses with impressions on the same surface.",
          trends({
            series: [
              eventNode(EVENTS.SURVEY_SHOWN, "Shown"),
              eventNode(EVENTS.SURVEY_DISMISSED, "Dismissed"),
              eventNode(EVENTS.SURVEY_SENT, "Sent"),
            ],
            breakdown: PROPERTIES.SURFACE,
          }),
        ),
        insight(
          "pmf-answer-distribution",
          "Product-market fit answers",
          "\"How would you feel if you could no longer use DAEX?\" by answer, from the `[ade:pmf]` survey's first question. Very disappointed at 40% or more is the Sean Ellis bar.",
          trends({
            series: [eventNode(EVENTS.SURVEY_SENT, "PMF answers", { properties: [PMF_SURVEY] })],
            dateFrom: "-90d",
            interval: "month",
            display: "ActionsPie",
            breakdown: PROPERTIES.SURVEY_RESPONSE,
          }),
        ),
        insight(
          "survey-rewards-granted",
          "Survey rewards granted (+5 Cloud hrs)",
          "Accounts that earned the +5 free DAEX Cloud hours reward for submitting thoughtful in-app survey feedback (`ade_cloud_action` with `action = survey_reward`).",
          trends({
            series: [
              eventNode(EVENTS.CLOUD_ACTION, "Rewards granted", {
                properties: [eventProperty(PROPERTIES.ACTION, "survey_reward")],
              }),
            ],
            dateFrom: "-90d",
            interval: "week",
          }),
        ),
        insight(
          "recent-survey-answers",
          "Recent survey answers",
          "The newest answers, first question shown. Every question's answer is in PostHog's Surveys page for the survey.",
          eventsTable({
            event: EVENTS.SURVEY_SENT,
            select: ["timestamp", "properties.$survey_name", "properties.$survey_response", "properties.surface", "properties.app_version"],
          }),
        ),
      ],
    },
    {
      key: "zero-github-onboarding-artifacts",
      name: "ADE - Zero-GitHub onboarding & Artifacts health",
      description: "Sample prompt experiment, Home blocks, zero-GitHub starts and first turns, tour outcomes, GitHub publishing, Artifacts storage, on-demand copies and unverified spending limits.",
      pinned: true,
      insights: [
        insight(
          "home-first-page-test",
          "First page • new vs classic",
          "30d people by first empty Home, once 72h have passed. Pressed send, had a project and ran an agent: first 48h. Came back: a turn 20h or more after the first, within 72h. Everyone here is signed in; people who sign in and never see Home aren't counted. People who came with a prompt typed on the site are left out.",
          firstPageTestTable(),
        ),
        insight(
          "home-first-page-presses",
          "First page • cards and checklist",
          "30d presses on the new first page's cards and checklist steps, windows opened from a card, and projects added there. Repeats within a minute may be deduplicated.",
          hogqlTable(`select properties.action as part, properties.outcome as outcome,
            coalesce(properties.first_page_card, properties.checklist_step) as item,
            count(distinct person_id) as people, count() as presses
          from events where {filters} and timestamp >= now() - interval 30 day
            and ${HOME} and properties.action in ('home_card_pressed', 'home_checklist', 'home_code_import')
          group by part, outcome, item order by people desc`),
        ),
        insight(
          "home-sample-experiment",
          "Sample prompts • shown vs hidden",
          "Classic first page only, since the first-page test began. First assigned empty Home per person in 30d → attempted → user turn within 24h of landing. Run % divides by exposed people. Compare full-day rows only. In-progress rows are provisional. Unassigned landings and people who came with a prompt typed on the site are excluded.",
          sampleExperimentTable(),
        ),
        insight(
          "home-sample-usage",
          "Sample prompt selections",
          "30d empty Home sample selections by preset. Inserting a sample into the box does not imply a send. Repeated selections may be deduplicated.",
          hogqlTable(`select properties.sample_prompt as preset, count(distinct person_id) as people, count() as selections
          from events where {filters} and timestamp >= now() - interval 30 day
            and ${HOME} and properties.action = 'home_sample_prompt_used'
            and properties.sample_prompt in ('iphone_app', 'game', 'crew')
          group by preset order by people desc`),
        ),
        insight(
          "zero-github-home-to-first-turn-funnel",
          "Focus Home to first completed turn funnel",
          "Accounts landing on Focus Home -> attempting a prompt -> sending a prompt -> completing a work session within 7 days. Real users only.",
          funnel({
            series: [
              eventNode(EVENTS.FEATURE_USED, "Saw Focus Home", {
                properties: [
                  eventProperty(PROPERTIES.FEATURE, "home"),
                  eventProperty(PROPERTIES.ACTION, "home_landing_seen"),
                ],
              }),
              eventNode(EVENTS.FEATURE_USED, "Attempted prompt", {
                properties: [
                  eventProperty(PROPERTIES.FEATURE, "home"),
                  eventProperty(PROPERTIES.ACTION, "home_prompt_attempted"),
                ],
              }),
              eventNode(EVENTS.FEATURE_USED, "Sent prompt", {
                properties: [
                  eventProperty(PROPERTIES.FEATURE, "home"),
                  eventProperty(PROPERTIES.ACTION, "home_prompt_sent"),
                ],
              }),
              eventNode(EVENTS.WORK_SESSION_COMPLETED, "Completed first turn", {
                properties: [PERSON_ACTIVITY],
              }),
            ],
            dateFrom: "-30d",
            windowInterval: 7,
          }),
        ),
        insight(
          "home-blocks",
          "Home attempts blocked by reason",
          "People and recorded blocks in 30 days by destination and reason. A person can retry and subsequently send.",
          hogqlTable(`select properties.destination as destination, properties.reason as reason,
            count(distinct person_id) as people, count() as blocks
          from events where {filters} and timestamp >= now() - interval 30 day
            and ${HOME} and properties.action = 'home_prompt_blocked'
          group by destination, reason order by people desc`),
        ),
        insight(
          "focus-home-prompts-by-destination",
          "Focus Home prompts by destination and checkout mode",
          "Prompts sent from Focus Home over the last 30 days split by destination (new_hosted, existing_github, existing_daex, existing_local) and checkout_mode (primary vs new_lane).",
          trends({
            series: [eventNode(EVENTS.FEATURE_USED, "Prompts sent", {
              properties: [
                eventProperty(PROPERTIES.FEATURE, "home"),
                eventProperty(PROPERTIES.ACTION, "home_prompt_sent"),
              ],
            })],
            breakdowns: [PROPERTIES.DESTINATION, PROPERTIES.CHECKOUT_MODE],
            dateFrom: "-30d",
            interval: "day",
            display: "ActionsBarValue",
          }),
        ),
        insight(
          "instant-zero-github-project-outcomes",
          "Instant zero-GitHub hosted projects and auto-open chat",
          "Daily instant hosted project creations (completed vs failed) alongside auto-open cloud chat outcomes (opened, timed_out).",
          trends({
            series: [
              eventNode(EVENTS.FEATURE_USED, "Instant project created", {
                properties: [
                  eventProperty(PROPERTIES.FEATURE, "home"),
                  eventProperty(PROPERTIES.ACTION, "instant_project_created"),
                  eventProperty(PROPERTIES.OUTCOME, "completed"),
                ],
              }),
              eventNode(EVENTS.FEATURE_USED, "Instant project failed", {
                properties: [
                  eventProperty(PROPERTIES.FEATURE, "home"),
                  eventProperty(PROPERTIES.ACTION, "instant_project_created"),
                  eventProperty(PROPERTIES.OUTCOME, "failed"),
                ],
              }),
              eventNode(EVENTS.FEATURE_USED, "Cloud chat auto-opened", {
                properties: [
                  eventProperty(PROPERTIES.FEATURE, "home"),
                  eventProperty(PROPERTIES.ACTION, "cloud_chat_auto_opened"),
                  eventProperty(PROPERTIES.OUTCOME, "opened"),
                ],
              }),
              eventNode(EVENTS.FEATURE_USED, "Cloud chat auto-open failed/timeout", {
                properties: [
                  eventProperty(PROPERTIES.FEATURE, "home"),
                  eventProperty(PROPERTIES.ACTION, "cloud_chat_auto_opened"),
                  eventProperty(PROPERTIES.OUTCOME, ["timed_out", "connect_failed"]),
                ],
              }),
            ],
            dateFrom: "-30d",
            interval: "day",
          }),
        ),
        insight(
          "tour-funnel-by-trigger-and-surface",
          "Onboarding tour started, completed, and skipped by trigger",
          "Tour lifecycle on Desktop and Web split by trigger (post_first_reply vs manual) and surface over the last 30 days.",
          trends({
            series: [
              eventNode(EVENTS.FEATURE_USED, "Tour started", {
                properties: [
                  eventProperty(PROPERTIES.FEATURE, "onboarding"),
                  eventProperty(PROPERTIES.ACTION, "onboarding_tour_started"),
                ],
              }),
              eventNode(EVENTS.FEATURE_USED, "Tour completed", {
                properties: [
                  eventProperty(PROPERTIES.FEATURE, "onboarding"),
                  eventProperty(PROPERTIES.ACTION, "onboarding_tour_completed"),
                ],
              }),
              eventNode(EVENTS.FEATURE_USED, "Tour skipped", {
                properties: [
                  eventProperty(PROPERTIES.FEATURE, "onboarding"),
                  eventProperty(PROPERTIES.ACTION, "onboarding_tour_skipped"),
                ],
              }),
            ],
            breakdowns: [PROPERTIES.TRIGGER, PROPERTIES.SURFACE],
            dateFrom: "-30d",
            interval: "week",
            display: "ActionsBarValue",
          }),
        ),
        insight(
          "publish-to-github-funnel",
          "Publish to GitHub conversion and failure breakdown",
          "Publish starts, completions, and failures over the last 30 days split by storage_kind (daex vs local), credential_source, trigger, and failure_kind.",
          trends({
            series: [
              eventNode(EVENTS.FEATURE_USED, "Publish started", {
                properties: [
                  eventProperty(PROPERTIES.FEATURE, "projects"),
                  eventProperty(PROPERTIES.ACTION, "publish_started"),
                ],
              }),
              eventNode(EVENTS.FEATURE_USED, "Publish completed", {
                properties: [
                  eventProperty(PROPERTIES.FEATURE, "projects"),
                  eventProperty(PROPERTIES.ACTION, "publish_completed"),
                ],
              }),
              eventNode(EVENTS.FEATURE_USED, "Publish failed", {
                properties: [
                  eventProperty(PROPERTIES.FEATURE, "projects"),
                  eventProperty(PROPERTIES.ACTION, "publish_failed"),
                ],
              }),
            ],
            breakdowns: [PROPERTIES.STORAGE_KIND, PROPERTIES.FAILURE_KIND],
            dateFrom: "-30d",
            interval: "day",
            display: "ActionsBarValue",
          }),
        ),
        insight(
          "artifacts-server-and-autosave-health",
          "Artifacts proxy, storage caps, and auto-save health",
          "Server-side ade_artifacts events (5xx, 413 push limits, quota/daily limits, 80%/100% storage thresholds, publish moves) over the last 30 days.",
          trends({
            series: [eventNode(EVENTS.ARTIFACTS, "Artifacts events")],
            breakdowns: [PROPERTIES.ACTION, PROPERTIES.HTTP_STATUS],
            dateFrom: "-30d",
            interval: "day",
            display: "ActionsBarValue",
          }),
        ),
        insight(
          "project-copy-and-autosave-client-health",
          "On-demand copy outcomes and client auto-save skips",
          "On-demand project copy engine outcomes (registered, found, clone, failed) and client-side auto-save skipped-file / cap-hit events over the last 30 days.",
          trends({
            series: [
              eventNode(EVENTS.FEATURE_USED, "Project copy", {
                properties: [
                  eventProperty(PROPERTIES.FEATURE, "projects"),
                  eventProperty(PROPERTIES.ACTION, "project_copy"),
                ],
              }),
              eventNode(EVENTS.FEATURE_USED, "Auto-save skipped file", {
                properties: [
                  eventProperty(PROPERTIES.FEATURE, "artifacts"),
                  eventProperty(PROPERTIES.ACTION, "auto_save_skipped_file"),
                ],
              }),
              eventNode(EVENTS.FEATURE_USED, "Auto-save cap hit", {
                properties: [
                  eventProperty(PROPERTIES.FEATURE, "artifacts"),
                  eventProperty(PROPERTIES.ACTION, "auto_save_cap_hit"),
                ],
              }),
            ],
            breakdown: PROPERTIES.OUTCOME,
            dateFrom: "-30d",
            interval: "day",
            display: "ActionsBarValue",
          }),
        ),
        insight(
          "unverified-backstop-and-gate-safety",
          "Unverified $50/day backstop and free GitHub gate safety",
          "Free GitHub gate admissions, IP rate-limit fallback refusals, and $25 warning / $50 backstop trips (ade_cloud_safety) over the last 30 days.",
          trends({
            series: [eventNode(EVENTS.CLOUD_SAFETY, "Safety events", {
              properties: [
                eventProperty(PROPERTIES.STEP, [
                  "free_github_gate_admitted",
                  "unverified_ip_rate_limited",
                  "unverified_backstop_warn",
                  "unverified_backstop_tripped",
                ]),
              ],
            })],
            breakdown: PROPERTIES.STEP,
            dateFrom: "-30d",
            interval: "day",
            display: "ActionsBarValue",
          }),
        ),
      ],
    },
    {
      key: "abuse-guardrails",
      name: "ADE · Abuse, Bans & Guardrails",
      description: "Live account blocks, signup bursts, domain/IP holds, GitHub verification, scripted scrapers, and per-bucket rate-limit hotspots.",
      insights: [
        insight(
          "guardrails-safety-signals-daily",
          "Daily safety & guardrail signals",
          "All server-side ade_cloud_safety signals by UTC day and step over the last 30 days (1 bounded event per account/step/key/hour).",
          hogqlTable(`
            SELECT
              toDate(timestamp, 'UTC') AS day,
              properties.step AS step,
              count() AS reports,
              count(DISTINCT if(distinct_id != 'ade-cloud-server', distinct_id, null)) AS accounts
            FROM events
            WHERE event = 'ade_cloud_safety'
              AND timestamp >= now() - INTERVAL 30 DAY
              AND {filters}
            GROUP BY day, step
            ORDER BY day DESC, reports DESC
            LIMIT 200
          `),
        ),
        insight(
          "guardrails-github-holds-releases",
          "GitHub holds, claims & card unlocks",
          "Free-plan GitHub verification transitions (holds, claims, releases, card unlocks) over the last 30 days.",
          trends({
            series: [eventNode(EVENTS.CLOUD_FREE_PLAN, "GitHub & card transitions", {
              properties: [
                eventProperty(PROPERTIES.STEP, [
                  "github_missing",
                  "github_too_new",
                  "github_used",
                  "github_check_failed",
                  "github_claimed",
                  "github_released",
                  "card_unlocked",
                  "card_refused",
                ]),
              ],
            })],
            breakdown: PROPERTIES.STEP,
            dateFrom: "-30d",
            interval: "day",
            display: "ActionsBarValue",
          }),
        ),
        insight(
          "guardrails-bursts-and-blocks",
          "Signup bursts, domain blocks & blocked-route hits",
          "Signup bursts, automatic burst credit holds, blocked email domains, manual blocks, and blocked-account write attempts over the last 30 days.",
          hogqlTable(`
            SELECT
              toDate(timestamp, 'UTC') AS day,
              properties.step AS step,
              ifNull(properties.operation, 'none') AS operation,
              count() AS reports,
              count(DISTINCT if(distinct_id != 'ade-cloud-server', distinct_id, null)) AS accounts
            FROM events
            WHERE event = 'ade_cloud_safety'
              AND properties.step IN (
                'signup_burst',
                'burst_hold',
                'blocked',
                'blocked_email_domain',
                'blocked_route_hit',
                'blocked_returned',
                'unverified_ip_rate_limited'
              )
              AND timestamp >= now() - INTERVAL 30 DAY
              AND {filters}
            GROUP BY day, step, operation
            ORDER BY day DESC, reports DESC
            LIMIT 200
          `),
        ),
        insight(
          "guardrails-rate-limit-hotspots",
          "Rate-limit hotspots by bucket & operation",
          "Per-bucket D1 rate-limit crossings (bucket_rate_limited) and hourly create/launch caps (rate_limited) over the last 14 days.",
          hogqlTable(`
            SELECT
              ifNull(properties.bucket, ifNull(properties.operation, 'unknown')) AS bucket,
              properties.step AS step,
              count() AS hour_crossings,
              count(DISTINCT if(distinct_id != 'ade-cloud-server', distinct_id, null)) AS accounts
            FROM events
            WHERE event = 'ade_cloud_safety'
              AND properties.step IN ('bucket_rate_limited', 'rate_limited')
              AND timestamp >= now() - INTERVAL 14 DAY
              AND {filters}
            GROUP BY bucket, step
            ORDER BY hour_crossings DESC, accounts DESC
            LIMIT 100
          `),
        ),
        insight(
          "guardrails-scrapers-and-synthetic-caps",
          "Scripted ad scrapers, synthetic chat caps & cloud-network ads",
          "Non-browser ad scraper refusals, synthetic Free Models chatId cap hits, and ad requests from cloud-computer networks over the last 30 days.",
          trends({
            series: [eventNode(EVENTS.CLOUD_SAFETY, "Ad & scraper guardrails", {
              properties: [
                eventProperty(PROPERTIES.STEP, [
                  "scripted_ad_scraper",
                  "synthetic_chat_cap",
                  "ad_cloud_request",
                  "ad_cloud_network",
                  "small_cloud_look",
                ]),
              ],
            })],
            breakdown: PROPERTIES.STEP,
            dateFrom: "-30d",
            interval: "day",
            display: "ActionsBarValue",
          }),
        ),
        insight(
          "guardrails-build-allowance-hits",
          "Standalone iOS build allowance hits",
          "Free and paid accounts hitting monthly standalone device-build allowances (cloud_build_allowance_hit) over the last 30 days.",
          trends({
            series: [eventNode(EVENTS.CLOUD_BUILD_ALLOWANCE_HIT, "Build allowance hits")],
            breakdowns: [PROPERTIES.PLAN, PROPERTIES.KIND],
            dateFrom: "-30d",
            interval: "day",
            display: "ActionsBarValue",
          }),
        ),
      ],
    },
    {
      key: "free-models-hotspots",
      name: "ADE · Free Models, Ad Fill & Cost Hotspots",
      description: "Free Models per-model usage, real failure vs. intentional gate rates (user turns, excluding cancelled and scheduled wakes), DAEX Free vs. Zen Free reliability, refusal hotspots, daily allowance bar pressure, ad revenue vs. OpenRouter spend, and ad delivery rates. Daily rollups use UTC days matching the daily email.",
      insights: [
        insight(
          "free-models-turns-and-users-by-model",
          "Free Models: turns and users by model (14d)",
          "Non-cancelled user turns ($ai_generation, trigger = user) on DAEX Free Models over the last 14 days, grouped by model and hosted-capable vs. metered-only tier.",
          hogqlTable(`
            SELECT
              ifNull(properties.$ai_model, 'unknown') AS model,
              multiIf(
                properties.$ai_model IN (${HOSTED_MODELS}), 'hosted-capable',
                properties.$ai_model IN (${METERED_MODELS}), 'metered-only',
                'unknown'
              ) AS model_group,
              count(DISTINCT person_id) AS users,
              count() AS user_turns,
              countIf(properties.outcome = 'completed') AS completed,
              round(100.0 * countIf(properties.outcome = 'completed') / nullIf(count(), 0), 1) AS completed_pct
            FROM events
            WHERE event = '${EVENTS.AI_GENERATION}'
              AND properties.provider_source = 'daex_free'
              AND properties.trigger = 'user'
              AND properties.outcome != 'cancelled'
              AND timestamp >= now() - INTERVAL 14 DAY
              AND {filters}
            GROUP BY model, model_group
            ORDER BY user_turns DESC
            LIMIT 50
          `),
        ),
        insight(
          "free-models-real-failure-vs-gate-by-model",
          "Free Models: real failure vs. intentional gate rate by model (14d)",
          "User turns only (excluding cancelled turns and scheduled wakes). Real failures (timeouts, network, upstream, launch, other) and intentional gates (plan, permission, consent, country, limit, ad) each divide by the same user-turn count.",
          hogqlTable(`
            SELECT
              ifNull(properties.$ai_model, 'unknown') AS model,
              count(DISTINCT person_id) AS users,
              count() AS user_turns,
              countIf(properties.outcome = 'failure' AND ifNull(properties.error_kind, 'other') NOT IN (${FREE_MODELS_INTENTIONAL_GATE_KINDS})) AS real_failures,
              round(100.0 * countIf(properties.outcome = 'failure' AND ifNull(properties.error_kind, 'other') NOT IN (${FREE_MODELS_INTENTIONAL_GATE_KINDS})) / nullIf(count(), 0), 2) AS real_failure_pct,
              countIf(properties.outcome = 'failure' AND properties.error_kind IN (${FREE_MODELS_INTENTIONAL_GATE_KINDS})) AS intentional_gates,
              round(100.0 * countIf(properties.outcome = 'failure' AND properties.error_kind IN (${FREE_MODELS_INTENTIONAL_GATE_KINDS})) / nullIf(count(), 0), 2) AS intentional_gate_pct
            FROM events
            WHERE event = '${EVENTS.AI_GENERATION}'
              AND properties.provider_source = 'daex_free'
              AND properties.trigger = 'user'
              AND properties.outcome != 'cancelled'
              AND timestamp >= now() - INTERVAL 14 DAY
              AND {filters}
            GROUP BY model
            ORDER BY user_turns DESC
            LIMIT 50
          `),
        ),
        insight(
          "free-models-real-failure-vs-gate-over-time",
          "Free Models: daily real failure vs. intentional gate rate (30d UTC)",
          "UTC daily user turns on DAEX Free Models (excluding cancelled turns and scheduled wakes). Real failure rate and intentional gate rate share the exact same non-cancelled user-turn denominator.",
          hogqlTable(`
            SELECT
              toDate(timestamp, 'UTC') AS day,
              count(DISTINCT person_id) AS users,
              count() AS user_turns,
              countIf(properties.outcome = 'failure' AND ifNull(properties.error_kind, 'other') NOT IN (${FREE_MODELS_INTENTIONAL_GATE_KINDS})) AS real_failures,
              round(100.0 * countIf(properties.outcome = 'failure' AND ifNull(properties.error_kind, 'other') NOT IN (${FREE_MODELS_INTENTIONAL_GATE_KINDS})) / nullIf(count(), 0), 2) AS real_failure_pct,
              countIf(properties.outcome = 'failure' AND properties.error_kind IN (${FREE_MODELS_INTENTIONAL_GATE_KINDS})) AS intentional_gates,
              round(100.0 * countIf(properties.outcome = 'failure' AND properties.error_kind IN (${FREE_MODELS_INTENTIONAL_GATE_KINDS})) / nullIf(count(), 0), 2) AS intentional_gate_pct
            FROM events
            WHERE event = '${EVENTS.AI_GENERATION}'
              AND properties.provider_source = 'daex_free'
              AND properties.trigger = 'user'
              AND properties.outcome != 'cancelled'
              AND timestamp >= now() - INTERVAL 30 DAY
              AND {filters}
            GROUP BY day
            ORDER BY day DESC
            LIMIT 31
          `),
        ),
        insight(
          "free-models-daex-vs-zen-free",
          "DAEX Free vs. OpenCode Zen Free: volume & reliability (14d)",
          "Side-by-side non-cancelled user turns on daex_free vs. opencode_zen_free over the last 14 days, separating real failures from intentional gates on the same user-turn denominator.",
          hogqlTable(`
            SELECT
              properties.provider_source AS source,
              count(DISTINCT person_id) AS users,
              count() AS user_turns,
              countIf(properties.outcome = 'completed') AS completed,
              round(100.0 * countIf(properties.outcome = 'completed') / nullIf(count(), 0), 1) AS completed_pct,
              countIf(properties.outcome = 'failure' AND ifNull(properties.error_kind, 'other') NOT IN (${FREE_MODELS_INTENTIONAL_GATE_KINDS})) AS real_failures,
              round(100.0 * countIf(properties.outcome = 'failure' AND ifNull(properties.error_kind, 'other') NOT IN (${FREE_MODELS_INTENTIONAL_GATE_KINDS})) / nullIf(count(), 0), 2) AS real_failure_pct,
              countIf(properties.outcome = 'failure' AND properties.error_kind IN (${FREE_MODELS_INTENTIONAL_GATE_KINDS})) AS intentional_gates,
              round(100.0 * countIf(properties.outcome = 'failure' AND properties.error_kind IN (${FREE_MODELS_INTENTIONAL_GATE_KINDS})) / nullIf(count(), 0), 2) AS intentional_gate_pct
            FROM events
            WHERE event = '${EVENTS.AI_GENERATION}'
              AND properties.provider_source IN ('daex_free', 'opencode_zen_free')
              AND properties.trigger = 'user'
              AND properties.outcome != 'cancelled'
              AND timestamp >= now() - INTERVAL 14 DAY
              AND {filters}
            GROUP BY source
            ORDER BY user_turns DESC
          `),
        ),
        insight(
          "free-models-ad-revenue-vs-openrouter-spend",
          "Daily ad revenue vs. OpenRouter spend (30d UTC)",
          "UTC daily Gravity publisher ad revenue (total, Free Models attributed, and Cloud/Phone attributed) versus OpenRouter fallback spend from deduplicated ade_owner_day records.",
          hogqlTable(`
            SELECT
              day,
              round(gravity_ads_usd, 2) AS gravity_ads_usd,
              round(fm_ad_rev_usd, 2) AS free_models_ad_rev_usd,
              round(cloud_phone_ad_rev_usd, 2) AS cloud_phone_ad_rev_usd,
              round(openrouter_usd, 2) AS openrouter_spend_usd,
              round(fm_ad_rev_usd - openrouter_usd, 2) AS free_models_ad_minus_openrouter_usd
            FROM (
              SELECT
                properties.activity_day AS day,
                ${ownerDayFloat(PROPERTIES.GRAVITY_PUBLISHER_ADS_USD)} AS gravity_ads_usd,
                ${ownerDayFloat(PROPERTIES.FREE_MODELS_AD_REVENUE_USD)} AS fm_ad_rev_usd,
                ${ownerDayFloat(PROPERTIES.CLOUD_PHONE_AD_REVENUE_USD)} AS cloud_phone_ad_rev_usd,
                ${ownerDayFloat(PROPERTIES.SPEND_OPENROUTER_USD)} AS openrouter_usd
              FROM events
              WHERE event = '${EVENTS.OWNER_DAY}'
                AND timestamp >= now() - INTERVAL 31 DAY
                AND {filters}
              GROUP BY day
            )
            ORDER BY day DESC
            LIMIT 31
          `),
        ),
        insight(
          "free-models-ad-delivery-rates",
          "Daily ad fill rate, CTR & hide rate (30d UTC)",
          "UTC daily fill rate (overall, Free Models, and Cloud/Phone), CTR (clicks / impressions), and hide rate (hides / filled) from the same deduplicated ade_owner_day scope, alongside source_gaps. Per-product impressions/clicks stay null until Gravity splits them.",
          hogqlTable(`
            SELECT
              day,
              ad_requests_total AS total_req,
              ad_filled_total AS total_fill,
              round(100.0 * ad_filled_total / nullIf(ad_requests_total, 0), 2) AS total_fill_pct,
              round(100.0 * (ad_filled_total - cp_filled) / nullIf(ad_requests_total - cp_requests, 0), 2) AS fm_fill_pct,
              round(100.0 * cp_filled / nullIf(cp_requests, 0), 2) AS cloud_phone_fill_pct,
              ad_impressions AS impressions,
              ad_clicks AS clicks,
              round(100.0 * ad_clicks / nullIf(ad_impressions, 0), 2) AS ctr_pct,
              ad_hides AS hides,
              round(100.0 * ad_hides / nullIf(ad_filled_total, 0), 2) AS hide_pct,
              fm_impressions AS fm_impressions,
              fm_clicks AS fm_clicks,
              cp_impressions AS cloud_phone_impressions,
              cp_clicks AS cloud_phone_clicks,
              source_gaps
            FROM (
              SELECT
                properties.activity_day AS day,
                ${ownerDayInt(PROPERTIES.AD_REQUESTS_TOTAL)} AS ad_requests_total,
                ${ownerDayInt(PROPERTIES.AD_FILLED_TOTAL)} AS ad_filled_total,
                ${ownerDayInt(PROPERTIES.CLOUD_PHONE_AD_REQUESTS)} AS cp_requests,
                ${ownerDayInt(PROPERTIES.CLOUD_PHONE_AD_FILLED)} AS cp_filled,
                ${ownerDayInt(PROPERTIES.AD_IMPRESSIONS)} AS ad_impressions,
                ${ownerDayInt(PROPERTIES.AD_CLICKS)} AS ad_clicks,
                ${ownerDayInt(PROPERTIES.AD_HIDES)} AS ad_hides,
                ${ownerDayInt(PROPERTIES.FREE_MODELS_AD_IMPRESSIONS)} AS fm_impressions,
                ${ownerDayInt(PROPERTIES.FREE_MODELS_AD_CLICKS)} AS fm_clicks,
                ${ownerDayInt(PROPERTIES.CLOUD_PHONE_AD_IMPRESSIONS)} AS cp_impressions,
                ${ownerDayInt(PROPERTIES.CLOUD_PHONE_AD_CLICKS)} AS cp_clicks,
                toString(${ownerDayRaw(PROPERTIES.SOURCE_GAPS)}) AS source_gaps
              FROM events
              WHERE event = '${EVENTS.OWNER_DAY}'
                AND timestamp >= now() - INTERVAL 31 DAY
                AND {filters}
              GROUP BY day
            )
            ORDER BY day DESC
            LIMIT 31
          `),
        ),
        insight(
          "free-models-refusals-by-code-scope-country",
          "Free Models refusals by code, scope & country",
          "Capped refusal exposure (ade_free_models_refused) broken down by code, scope, HTTP status, upstream, and viewer country over the last 14 days.",
          hogqlTable(`
            SELECT
              properties.code AS code,
              properties.scope AS scope,
              toInt(properties.http_status) AS http_status,
              ifNull(properties.upstream, 'none') AS upstream,
              ifNull(properties.country, 'unknown') AS country,
              count(DISTINCT distinct_id) AS accounts,
              count() AS capped_reports
            FROM events
            WHERE event = 'ade_free_models_refused'
              AND timestamp >= now() - INTERVAL 14 DAY
              AND {filters}
            GROUP BY code, scope, http_status, upstream, country
            ORDER BY accounts DESC, capped_reports DESC
            LIMIT 100
          `),
        ),
        insight(
          "free-models-bar-pressure-by-model",
          "Daily allowance bar pressure by top model",
          "Distinct accounts reaching 50%, 80%, and 100% of their daily Free Models bar by top model over the last 14 days.",
          hogqlTable(`
            SELECT
              toDate(timestamp, 'UTC') AS day,
              ifNull(properties.top_model, 'unknown') AS model,
              count(DISTINCT if(toInt(properties.percent_used) = 50, distinct_id, null)) AS reached_50,
              count(DISTINCT if(toInt(properties.percent_used) = 80, distinct_id, null)) AS reached_80,
              count(DISTINCT if(toInt(properties.percent_used) = 100, distinct_id, null)) AS reached_100
            FROM events
            WHERE event = 'ade_free_models_bar'
              AND timestamp >= now() - INTERVAL 14 DAY
              AND {filters}
            GROUP BY day, model
            ORDER BY day DESC, reached_100 DESC
            LIMIT 100
          `),
        ),
        insight(
          "free-models-daily-ad-fill",
          "Daily Free Models ad-fill rate & suppression",
          "Authoritative daily D1 Free Models ad fills, requests, suppressed cooldown hits, and zero-fill streak populations (ade_free_models_day) over the last 30 days.",
          hogqlTable(`
            SELECT
              day,
              ad_filled,
              ad_requests,
              ad_suppressed,
              round(100.0 * ad_filled / nullIf(ad_requests, 0), 2) AS fill_pct,
              streak_10_accounts,
              streak_25_accounts
            FROM (
              SELECT
                properties.activity_day AS day,
                argMax(toInt(properties.ad_filled), timestamp) AS ad_filled,
                argMax(toInt(properties.ad_requests), timestamp) AS ad_requests,
                argMax(toInt(properties.ad_suppressed), timestamp) AS ad_suppressed,
                argMax(toInt(properties.zero_fill_streak_10), timestamp) AS streak_10_accounts,
                argMax(toInt(properties.zero_fill_streak_25), timestamp) AS streak_25_accounts
              FROM events
              WHERE event = 'ade_free_models_day'
                AND timestamp >= now() - INTERVAL 31 DAY
                AND {filters}
              GROUP BY day
            )
            ORDER BY day DESC
            LIMIT 31
          `),
        ),
        insight(
          "free-models-daily-fallback-spend",
          "Daily Free Models volume & paid-fallback USD",
          "Authoritative daily Free Models total requests, Gravity calls, paid-fallback calls, and settled fallback USD (ade_free_models_day) over the last 30 days.",
          hogqlTable(`
            SELECT
              day,
              requests,
              gravity_calls,
              fallback_calls,
              round(fallback_micros / 1000000.0, 4) AS fallback_usd
            FROM (
              SELECT
                properties.activity_day AS day,
                argMax(toInt(properties.requests), timestamp) AS requests,
                argMax(toInt(properties.gravity_calls), timestamp) AS gravity_calls,
                argMax(toInt(properties.fallback_calls), timestamp) AS fallback_calls,
                argMax(toInt(properties.fallback_micros), timestamp) AS fallback_micros
              FROM events
              WHERE event = 'ade_free_models_day'
                AND timestamp >= now() - INTERVAL 31 DAY
                AND {filters}
              GROUP BY day
            )
            ORDER BY day DESC
            LIMIT 31
          `),
        ),
        insight(
          "free-models-zero-fill-and-spend-alerts",
          "Zero-fill cooldowns, pauses, recoveries & spend alerts",
          "Zero-fill enforcement transitions (cooldown, sustained pause, recovery) and paid-fallback spend cap alerts (ade_cloud_safety) over the last 30 days.",
          trends({
            series: [eventNode(EVENTS.CLOUD_SAFETY, "Zero-fill & fallback alerts", {
              properties: [
                eventProperty(PROPERTIES.STEP, [
                  "zero_fill_cooldown",
                  "zero_fill_sustained_pause",
                  "zero_fill_recovered",
                  "ad_price_zero_fill_refused",
                  "fallback_spend_warn",
                  "fallback_hard_cap",
                ]),
              ],
            })],
            breakdown: PROPERTIES.STEP,
            dateFrom: "-30d",
            interval: "day",
            display: "ActionsBarValue",
          }),
        ),
      ],
    },
    {
      key: "money",
      name: "ADE · Money",
      description: "Owner daily P&L, spend by provider, real Stripe income (excluding owner/test), Gravity publisher income vs. Advertise spend, mutually exclusive cost by account type, fixed costs, latest partner balance snapshots (never sum across days), failed-save backlog, and source gaps. Days are UTC days matching the daily email.",
      pinned: true,
      insights: [
        insight(
          "money-daily-income-vs-spend-net",
          "Daily income vs. total spend and net (30d UTC)",
          "UTC daily real income (Stripe net + Gravity ads + Gravity Index), non-overlapping total spend, net cash margin, and completeness status from deduplicated ade_owner_day records.",
          hogqlTable(`
            SELECT
              day,
              round(income_total_usd, 2) AS income_total_usd,
              round(spend_total_usd, 2) AS spend_total_usd,
              round(net_usd, 2) AS net_usd,
              if(
                income_total_usd IS NULL
                  OR position(source_gaps, 'income_total_partial') > 0
                  OR position(source_gaps, 'spend_total_partial') > 0,
                'partial',
                'complete'
              ) AS completeness,
              source_gaps
            FROM (
              SELECT
                properties.activity_day AS day,
                ${ownerDayFloat(PROPERTIES.INCOME_TOTAL_USD)} AS income_total_usd,
                ${ownerDayFloat(PROPERTIES.SPEND_TOTAL_USD)} AS spend_total_usd,
                ${ownerDayFloat(PROPERTIES.NET_USD)} AS net_usd,
                toString(${ownerDayRaw(PROPERTIES.SOURCE_GAPS)}) AS source_gaps
              FROM events
              WHERE event = '${EVENTS.OWNER_DAY}'
                AND timestamp >= now() - INTERVAL 31 DAY
                AND {filters}
              GROUP BY day
            )
            ORDER BY day DESC
            LIMIT 31
          `),
        ),
        insight(
          "money-daily-spend-by-provider",
          "Daily spend by provider (30d UTC)",
          "Non-overlapping daily USD spend per provider from deduplicated ade_owner_day records (disk_estimate_usd is shown for comparison and excluded from spend_total_usd). Null means unreadable or unpriced.",
          hogqlTable(`
            SELECT
              day,
              round(spend_agent37_usd, 2) AS agent37_usd,
              round(spend_nomac_usd, 2) AS nomac_usd,
              round(spend_revyl_usd, 2) AS revyl_usd,
              round(spend_openrouter_usd, 2) AS openrouter_usd,
              round(spend_cloudflare_usd, 2) AS cloudflare_usd,
              round(spend_composio_usd, 2) AS composio_usd,
              round(spend_voice_usd, 2) AS voice_usd,
              round(spend_typesafe_usd, 2) AS typesafe_usd,
              round(spend_disk_estimate_usd, 2) AS disk_estimate_usd
            FROM (
              SELECT
                properties.activity_day AS day,
                ${ownerDayFloat(PROPERTIES.SPEND_AGENT37_USD)} AS spend_agent37_usd,
                ${ownerDayFloat(PROPERTIES.SPEND_NOMAC_USD)} AS spend_nomac_usd,
                ${ownerDayFloat(PROPERTIES.SPEND_REVYL_USD)} AS spend_revyl_usd,
                ${ownerDayFloat(PROPERTIES.SPEND_OPENROUTER_USD)} AS spend_openrouter_usd,
                ${ownerDayFloat(PROPERTIES.SPEND_CLOUDFLARE_USD)} AS spend_cloudflare_usd,
                ${ownerDayFloat(PROPERTIES.SPEND_COMPOSIO_USD)} AS spend_composio_usd,
                ${ownerDayFloat(PROPERTIES.SPEND_VOICE_USD)} AS spend_voice_usd,
                ${ownerDayFloat(PROPERTIES.SPEND_TYPESAFE_USD)} AS spend_typesafe_usd,
                ${ownerDayFloat(PROPERTIES.SPEND_DISK_ESTIMATE_USD)} AS spend_disk_estimate_usd
              FROM events
              WHERE event = '${EVENTS.OWNER_DAY}'
                AND timestamp >= now() - INTERVAL 31 DAY
                AND {filters}
              GROUP BY day
            )
            ORDER BY day DESC
            LIMIT 31
          `),
        ),
        insight(
          "money-stripe-cash-income",
          "Real Stripe gross, fees, refunds & net (30d UTC)",
          "UTC daily settled Stripe charges minus processing fees minus refunds, already excluding owner and test accounts (excluded charges shown separately).",
          hogqlTable(`
            SELECT
              day,
              round(stripe_gross_usd, 2) AS gross_usd,
              round(stripe_fees_usd, 2) AS fees_usd,
              round(stripe_refunds_usd, 2) AS refunds_usd,
              round(stripe_net_usd, 2) AS net_usd,
              round(stripe_excluded_usd, 2) AS excluded_owner_test_usd
            FROM (
              SELECT
                properties.activity_day AS day,
                ${ownerDayFloat(PROPERTIES.STRIPE_GROSS_USD)} AS stripe_gross_usd,
                ${ownerDayFloat(PROPERTIES.STRIPE_FEES_USD)} AS stripe_fees_usd,
                ${ownerDayFloat(PROPERTIES.STRIPE_REFUNDS_USD)} AS stripe_refunds_usd,
                ${ownerDayFloat(PROPERTIES.STRIPE_NET_USD)} AS stripe_net_usd,
                ${ownerDayFloat(PROPERTIES.STRIPE_EXCLUDED_OWNER_AND_TEST_USD)} AS stripe_excluded_usd
              FROM events
              WHERE event = '${EVENTS.OWNER_DAY}'
                AND timestamp >= now() - INTERVAL 31 DAY
                AND {filters}
              GROUP BY day
            )
            ORDER BY day DESC
            LIMIT 31
          `),
        ),
        insight(
          "money-gravity-income-vs-ad-spend",
          "Gravity publisher income & Gravity Advertise spend (30d UTC)",
          "UTC daily Gravity publisher income (ads + Index) alongside separate Gravity Advertise marketing spend (counted in spend_total_usd, currently null until an advertiser spend API is wired).",
          hogqlTable(`
            SELECT
              day,
              round(ads_usd, 2) AS publisher_ads_usd,
              round(index_usd, 2) AS publisher_index_usd,
              if(ads_usd IS NULL AND index_usd IS NULL, NULL, round(coalesce(ads_usd, 0) + coalesce(index_usd, 0), 2)) AS publisher_total_usd,
              round(advertise_spend_usd, 2) AS advertise_spend_usd,
              round(fm_ad_rev_usd, 2) AS free_models_ad_usd,
              round(cp_ad_rev_usd, 2) AS cloud_phone_ad_usd
            FROM (
              SELECT
                properties.activity_day AS day,
                ${ownerDayFloat(PROPERTIES.GRAVITY_PUBLISHER_ADS_USD)} AS ads_usd,
                ${ownerDayFloat(PROPERTIES.GRAVITY_PUBLISHER_INDEX_USD)} AS index_usd,
                ${ownerDayFloat(PROPERTIES.GRAVITY_ADVERTISE_SPEND_USD)} AS advertise_spend_usd,
                ${ownerDayFloat(PROPERTIES.FREE_MODELS_AD_REVENUE_USD)} AS fm_ad_rev_usd,
                ${ownerDayFloat(PROPERTIES.CLOUD_PHONE_AD_REVENUE_USD)} AS cp_ad_rev_usd
              FROM events
              WHERE event = '${EVENTS.OWNER_DAY}'
                AND timestamp >= now() - INTERVAL 31 DAY
                AND {filters}
              GROUP BY day
            )
            ORDER BY day DESC
            LIMIT 31
          `),
        ),
        insight(
          "money-cost-by-account-type",
          "Daily cost by account type (30d UTC)",
          "Mutually exclusive partition of daily DAEX Cloud usage cost across Owner (Arul), Gifted (non-owner comp plans), Test, Free, and Paid Stripe accounts.",
          hogqlTable(`
            SELECT
              day,
              round(owner_cost_usd, 2) AS owner_usd,
              round(gifted_cost_usd, 2) AS gifted_usd,
              round(test_cost_usd, 2) AS test_usd,
              round(free_cost_usd, 2) AS free_usd,
              round(paid_stripe_cost_usd, 2) AS paid_stripe_usd
            FROM (
              SELECT
                properties.activity_day AS day,
                ${ownerDayFloat(PROPERTIES.OWNER_COST_USD)} AS owner_cost_usd,
                ${ownerDayFloat(PROPERTIES.GIFTED_COST_USD)} AS gifted_cost_usd,
                ${ownerDayFloat(PROPERTIES.TEST_COST_USD)} AS test_cost_usd,
                ${ownerDayFloat(PROPERTIES.FREE_COST_USD)} AS free_cost_usd,
                ${ownerDayFloat(PROPERTIES.PAID_STRIPE_COST_USD)} AS paid_stripe_cost_usd
              FROM events
              WHERE event = '${EVENTS.OWNER_DAY}'
                AND timestamp >= now() - INTERVAL 31 DAY
                AND {filters}
              GROUP BY day
            )
            ORDER BY day DESC
            LIMIT 31
          `),
        ),
        insight(
          "money-fixed-costs",
          "Fixed costs (30d UTC)",
          "Monthly, daily prorated, and month-to-date fixed costs from cloud_settings.owner_fixed_costs_usd (excludes Cloudflare, which is tracked in spend_cloudflare_usd). Null when unset.",
          hogqlTable(`
            SELECT
              day,
              round(fixed_month_usd, 2) AS fixed_month_usd,
              round(fixed_day_usd, 2) AS fixed_day_usd,
              round(fixed_to_date_usd, 2) AS fixed_to_date_usd
            FROM (
              SELECT
                properties.activity_day AS day,
                ${ownerDayFloat(PROPERTIES.FIXED_COSTS_MONTH_USD)} AS fixed_month_usd,
                ${ownerDayFloat(PROPERTIES.FIXED_COSTS_DAY_USD)} AS fixed_day_usd,
                ${ownerDayFloat(PROPERTIES.FIXED_COSTS_TO_DATE_USD)} AS fixed_to_date_usd
              FROM events
              WHERE event = '${EVENTS.OWNER_DAY}'
                AND timestamp >= now() - INTERVAL 31 DAY
                AND {filters}
              GROUP BY day
            )
            ORDER BY day DESC
            LIMIT 31
          `),
        ),
        insight(
          "money-latest-partner-balances",
          "Latest partner balances (snapshot — never sum across days)",
          "Most recent nightly point-in-time credit balance snapshot per partner (USD). Balances are snapshots, not daily flows — never sum across days.",
          hogqlTable(`
            SELECT
              day AS latest_activity_day,
              round(balance_agent37_usd, 2) AS agent37_usd,
              round(balance_openrouter_usd, 2) AS openrouter_usd,
              round(balance_nomac_usd, 2) AS nomac_usd,
              round(balance_revyl_credits_usd, 2) AS revyl_credits_usd
            FROM (
              SELECT
                properties.activity_day AS day,
                ${ownerDayFloat(PROPERTIES.BALANCE_AGENT37_USD)} AS balance_agent37_usd,
                ${ownerDayFloat(PROPERTIES.BALANCE_OPENROUTER_USD)} AS balance_openrouter_usd,
                ${ownerDayFloat(PROPERTIES.BALANCE_NOMAC_USD)} AS balance_nomac_usd,
                ${ownerDayFloat(PROPERTIES.BALANCE_REVYL_CREDITS_USD)} AS balance_revyl_credits_usd
              FROM events
              WHERE event = '${EVENTS.OWNER_DAY}'
                AND timestamp >= now() - INTERVAL 31 DAY
                AND {filters}
              GROUP BY day
            )
            ORDER BY day DESC
            LIMIT 1
          `),
        ),
        insight(
          "money-idle-failed-save-backlog",
          "Failed-save idle backlog over time (30d UTC)",
          "Live computers held from idle cleanup due to failed lane saves (idle_failed_save_backlog) and their estimated daily disk burn (idle_failed_save_disk_usd) at each nightly UTC run.",
          hogqlTable(`
            SELECT
              day,
              backlog AS held_computers,
              round(disk_usd, 2) AS held_disk_usd_per_day
            FROM (
              SELECT
                properties.activity_day AS day,
                ${ownerDayInt(PROPERTIES.IDLE_FAILED_SAVE_BACKLOG)} AS backlog,
                ${ownerDayFloat(PROPERTIES.IDLE_FAILED_SAVE_DISK_USD)} AS disk_usd
              FROM events
              WHERE event = '${EVENTS.OWNER_DAY}'
                AND timestamp >= now() - INTERVAL 31 DAY
                AND {filters}
              GROUP BY day
            )
            ORDER BY day DESC
            LIMIT 31
          `),
        ),
        insight(
          "money-source-gaps-by-day",
          "Missing data / source gaps by day (30d UTC)",
          "Unreadable, unavailable, or estimated sources reported by each nightly UTC ade_owner_day run so missing figures are never mistaken for zero.",
          hogqlTable(`
            SELECT
              day,
              source_gaps
            FROM (
              SELECT
                properties.activity_day AS day,
                toString(${ownerDayRaw(PROPERTIES.SOURCE_GAPS)}) AS source_gaps
              FROM events
              WHERE event = '${EVENTS.OWNER_DAY}'
                AND timestamp >= now() - INTERVAL 31 DAY
                AND {filters}
              GROUP BY day
            )
            ORDER BY day DESC
            LIMIT 31
          `),
        ),
      ],
    },
    {
      key: "growth",
      name: "ADE · Growth",
      description: "Sign-ups, activation to a first completed turn, DAU, weekly retention, and paying Stripe conversion (real users only; excludes internal and test accounts). DAEX CMO owns MAU — read canonical MAU from DAEX CMO or 'App DAU / WAU / MAU (rolling) vs 1,000 goal' (insight 13445242 on 'ADE Growth: 1,000 MAU goal').",
      pinned: false,
      insights: [
        insight(
          "growth-daily-signups",
          "Daily sign-ups by surface (90d UTC)",
          "Real new accounts per UTC day from Clerk webhooks (ade_signed_up), broken down by signup_surface, excluding internal and test accounts.",
          trends({
            series: [eventNode(EVENTS.SIGNED_UP, "Sign-ups", { math: "dau" })],
            breakdown: PROPERTIES.SIGNUP_SURFACE,
            interval: "day",
            dateFrom: "-90d",
            display: "ActionsBarValue",
          }),
        ),
        insight(
          "growth-signup-to-first-completed-turn",
          "Sign-up to first completed user turn (7d funnel)",
          "Real accounts that signed up (ade_signed_up) and completed at least one user-started agent turn ($ai_generation, trigger = user, outcome = completed) within 7 days.",
          funnel({
            series: [
              eventNode(EVENTS.SIGNED_UP, "Signed up"),
              eventNode(EVENTS.AI_GENERATION, "Completed first user turn", {
                properties: [
                  eventProperty(PROPERTIES.TRIGGER, "user"),
                  eventProperty(PROPERTIES.OUTCOME, "completed"),
                ],
              }),
            ],
            dateFrom: "-60d",
            windowInterval: 7,
            windowUnit: "day",
          }),
        ),
        insight(
          "growth-daily-active-users",
          "Real DAU (90d — read canonical MAU from DAEX CMO)",
          "Daily real app active users (same person-activity definition as canonical MAU). DAEX CMO owns MAU: read MAU from DAEX CMO or insight 13445242 ('App DAU / WAU / MAU (rolling) vs 1,000 goal').",
          trends({
            series: [
              eventNode(null, "DAU", { math: "dau", properties: [...APP_ACTIVE_USE] }),
            ],
            interval: "day",
            dateFrom: "-90d",
          }),
        ),
        insight(
          "growth-weekly-retention",
          "Weekly retention after sign-up (completed user turns)",
          "Real sign-up cohorts (ade_signed_up) returning to complete a user-started agent turn ($ai_generation, trigger = user, outcome = completed) in subsequent weeks.",
          retention({
            event: EVENTS.SIGNED_UP,
            returning: {
              kind: "EventsNode",
              id: EVENTS.AI_GENERATION,
              name: "Completed user turn",
              type: "events",
              properties: [
                eventProperty(PROPERTIES.TRIGGER, "user"),
                eventProperty(PROPERTIES.OUTCOME, "completed"),
              ],
            },
            dateFrom: "-12w",
            period: "Week",
            intervals: 12,
          }),
        ),
        insight(
          "growth-conversion-to-paying",
          "Weekly sign-up conversion to paying customers (60d UTC)",
          "Weekly sign-up cohorts reaching a completed user turn and converting to a paying Stripe plan (plus, pro, max; excludes comp = true, internal, and test accounts). Stripe remains authoritative for active subscribers.",
          hogqlTable(`
            WITH signups AS (
              SELECT
                person_id,
                toStartOfWeek(toDate(min(timestamp), 'UTC'), 1) AS cohort_week,
                min(timestamp) AS signed_at
              FROM events
              WHERE event = '${EVENTS.SIGNED_UP}'
                AND timestamp >= now() - INTERVAL 60 DAY
                AND {filters}
              GROUP BY person_id
            ),
            turns AS (
              SELECT
                person_id,
                min(timestamp) AS first_completed_at
              FROM events
              WHERE event = '${EVENTS.AI_GENERATION}'
                AND properties.trigger = 'user'
                AND properties.outcome = 'completed'
                AND timestamp >= now() - INTERVAL 60 DAY
                AND {filters}
              GROUP BY person_id
            ),
            paid AS (
              SELECT
                person_id,
                min(timestamp) AS first_paid_at
              FROM events
              WHERE event = '${EVENTS.CLOUD_ACTION}'
                AND properties.action = 'plan_change'
                AND properties.plan IN ('plus', 'pro', 'max')
                AND ifNull(toString(properties.comp), '') != 'true'
                AND timestamp >= now() - INTERVAL 60 DAY
                AND {filters}
              GROUP BY person_id
            )
            SELECT
              s.cohort_week AS week_utc,
              count() AS signups,
              countIf(t.first_completed_at IS NOT NULL AND t.first_completed_at >= s.signed_at) AS activated,
              round(100.0 * countIf(t.first_completed_at IS NOT NULL AND t.first_completed_at >= s.signed_at) / nullIf(count(), 0), 1) AS activation_pct,
              countIf(p.first_paid_at IS NOT NULL AND p.first_paid_at >= s.signed_at) AS converted_paid,
              round(100.0 * countIf(p.first_paid_at IS NOT NULL AND p.first_paid_at >= s.signed_at) / nullIf(count(), 0), 2) AS paid_conversion_pct
            FROM signups s
            LEFT JOIN turns t ON t.person_id = s.person_id
            LEFT JOIN paid p ON p.person_id = s.person_id
            GROUP BY s.cohort_week
            ORDER BY s.cohort_week DESC
            LIMIT 12
          `),
        ),
      ],
    },
  ],
});
