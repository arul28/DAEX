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
  SCOUT_TEXTS: "ade_scout_texts",
  UPSTREAM_TASK: "ade_upstream_task",
  ARTIFACTS: "ade_artifacts",
  FREE_MODELS_REFUSED: "ade_free_models_refused",
  FREE_MODELS_BAR: "ade_free_models_bar",
  JEV_BONUS: "ade_jev_bonus",
  DAEX_VOICE: "ade_daex_voice",
  UPDATE_CONTROL: "ade_update_control",
  MARKETING_APP_OPENED: "ade_marketing_app_opened",
  MARKETING_SCREEN_VIEWED: "ade_marketing_screen_viewed",
  MARKETING_CTA_CLICKED: "ade_marketing_cta_clicked",
  MARKETING_FEATURE_USED: "ade_marketing_feature_used",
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
  // Zero-GitHub onboarding, Focus Home, Publish to GitHub, Artifacts health, and $50/day backstop.
  HAS_PROJECTS: "has_projects",
  PROJECT_COUNT_BUCKET: "project_count_bucket",
  FREE_GITHUB_GATE_MODE: "free_github_gate_mode",
  DESTINATION: "destination",
  CHECKOUT_MODE: "checkout_mode",
  WAIT_MS: "wait_ms",
  STORAGE_KIND: "storage_kind",
  CREDENTIAL_SOURCE: "credential_source",
  FAILURE_KIND: "failure_kind",
  SPEND_MICROS: "spend_micros",
  ACTIVE_ACCOUNT_COUNT: "active_account_count",
  OPERATION: "operation",
  HTTP_STATUS: "http_status",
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
  EVENTS.MARKETING_FEATURE_USED, EVENTS.MARKETING_ERROR, EVENTS.MARKETING_ANALYTICS_BUDGET,
  EVENTS.SIGNED_UP, EVENTS.ACCOUNT_DELETED, EVENTS.WELCOME_EMAIL_SENT, EVENTS.LIFECYCLE_EMAIL_SENT,
  EVENTS.CLOUD_ACTION, EVENTS.CLOUD_DAY, EVENTS.CLOUD_REFERRAL, EVENTS.CLOUD_PROMO_CODE, EVENTS.CLOUD_FREE_PLAN,
  EVENTS.CLOUD_SIGN_IN_STEP, EVENTS.CLOUD_IDLE_CLEANUP, EVENTS.CLOUD_SAFETY, EVENTS.CLOUD_PHONE,
  EVENTS.ARTIFACTS, EVENTS.SCOUT_TEXTS, EVENTS.UPSTREAM_TASK,
  EVENTS.GITHUB_APP_CONNECT,
  EVENTS.FREE_MODELS_REFUSED, EVENTS.FREE_MODELS_BAR, EVENTS.JEV_BONUS,
]);

/** The desktop "Star ADE on GitHub" pill's facts. */
const STAR_PROMPT = eventProperty(PROPERTIES.FEATURE, "star_prompt");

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
        showLegend: !formula && (series.length > 1 || Boolean(breakdown)),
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
              eventNode(EVENTS.APP_INSTALLED, "Installed ADE"),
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
            series: [eventNode(EVENTS.MOBILE_APP_OPENED, "Native mobile installations", { math: "dau" })],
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
          "weekly-marketing-visitors",
          "Weekly marketing visitors",
          "Unique anonymous visitors who opened the public ADE website in each week. Leaves out visits that landed on a link page (`/open`, `/pair`, `/invite`), which link scanners load by the thousand.",
          trends({
            series: [eventNode(EVENTS.MARKETING_APP_OPENED, "Marketing visitors", { math: "dau", properties: [NOT_LINK_PAGE] })],
          }),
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
                properties: [eventProperty(PROPERTIES.INSTALL_SOURCE, "development", "is_not")],
              }),
              eventNode(EVENTS.MOBILE_APP_OPENED, "First iOS opens", {
                properties: [eventProperty(PROPERTIES.FIRST_OPEN, "true")],
              }),
              eventNode(EVENTS.SIGNED_UP, "Sign-ups"),
            ],
          }),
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
      description: "New ADE accounts (Clerk is the source of truth; `ade_signed_up` mirrors it and is reconciled weekly by scripts/analytics/reconcile-signups.mjs), whether they reach a first completed work session, and how the desktop sign-in goes.",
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
          "Real users: sign-up to repeat use",
          "People who signed up → used an ADE app (any interactive event, never the marketing site) → started a work session → started another one, within 30 days. Every step after the first needs a person at the keyboard, so bots and throwaway accounts stop at step 1.",
          funnel({
            series: [
              eventNode(EVENTS.SIGNED_UP, "Signed up"),
              eventNode(null, "Used an ADE app", { properties: RETURNING_APP_USE.properties }),
              eventNode(EVENTS.WORK_SESSION_STARTED, "Started a work session"),
              eventNode(EVENTS.WORK_SESSION_STARTED, "Came back for another session"),
            ],
            windowInterval: 30,
          }),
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
          "onboarding-tour-outcomes",
          "In-project tour outcomes",
          "How the guided tour inside a project ended each day: finished (its last card closed) or skipped (`ade_feature_used`, feature `onboarding`). Sent from the first release after 2026-11-18.",
          trends({
            series: [
              ["onboarding_tour_completed", "Tour finished"],
              ["onboarding_tour_skipped", "Tour skipped"],
            ].map(([action, label]) => eventNode(EVENTS.FEATURE_USED, label, {
              properties: [
                eventProperty(PROPERTIES.FEATURE, "onboarding"),
                eventProperty(PROPERTIES.ACTION, action),
              ],
            })),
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
      description: "Whether new accounts keep using ADE, how many installs are active each week, account deletions, and how many people answer the in-app surveys about it.",
      pinned: true,
      insights: [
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
          "weekly-account-deletions",
          "Weekly account deletions",
          "Accounts deleted each week, from the account directory's Clerk webhook. The deletion carries no internal flag of its own, so ADE's own accounts are left out by the `is_internal` person property their sign-up set.",
          trends({
            series: [eventNode(EVENTS.ACCOUNT_DELETED, "Accounts deleted")],
            dateFrom: "-180d",
            properties: [{ key: PROPERTIES.IS_INTERNAL, value: ["true"], operator: "is_not", type: "person" }],
          }),
        ),
        insight(
          "survey-responses-weekly",
          "In-app survey responses",
          "Survey answers sent each week, by survey. The free plan allows 1,500 responses a month.",
          trends({
            series: [eventNode(EVENTS.SURVEY_SENT, "Responses")],
            breakdown: PROPERTIES.SURVEY_NAME,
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
          "Turns per week split by provider. Failures and cancellations are `outcome`; read them against the completed line.",
          trends({
            series: [eventNode(EVENTS.AI_GENERATION, "Turns")],
            breakdown: PROPERTIES.AI_PROVIDER,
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
          "OpenCode turns and failures by source",
          "OpenCode `$ai_generation` turns over the last 30 days split by upstream `provider_source` (`daex_free`, `opencode_zen_free`, `opencode_go`, `opencode_zen`, `byo`) and outcome, so free-model upstream outages don't blend with OpenCode Go or BYO keys.",
          trends({
            series: [
              eventNode(EVENTS.AI_GENERATION, "Turns", {
                properties: [eventProperty(PROPERTIES.AI_PROVIDER, "opencode")],
              }),
            ],
            breakdowns: [PROPERTIES.PROVIDER_SOURCE, PROPERTIES.OUTCOME],
            dateFrom: "-30d",
            interval: "day",
            display: "ActionsBarValue",
            breakdownLimit: 20,
          }),
        ),
      ],
    },
    {
      key: "triage",
      name: "ADE · Triage",
      description: "Where to look first when something breaks: failing brain actions by code and channel, what started failing in which build, errors per machine on beta and stable, machines short of memory, and failed agent turns by provider and kind. Counts are machines (`machine_id`), so one broken computer is one, not hundreds.",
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
          "resource-pressure-by-kind",
          "Machines under resource pressure",
          "Machines whose brain opened a resource-pressure episode (`ade_resource_pressure`) per day, by what ran short: memory, swap, a database write-ahead log, or the brain's own CPU. Each machine sends at most one per kind per six hours. The diagnostic report's Machine health section holds the episode's numbers.",
          trends({
            series: [eventNode(EVENTS.RESOURCE_PRESSURE, "Machines", MACHINES)],
            breakdown: PROPERTIES.KIND,
            interval: "day",
            dateFrom: "-30d",
          }),
        ),
        insight(
          "free-models-refusals-by-code-and-scope",
          "DAEX Free Models refusals by code and scope",
          "Accounts a DAEX Free Models call was refused for (403, 424 or 429, `ade_free_models_refused`), by closed code and scope, last 14 days: no ad asked for (slowed or paused), the account's or every account's minute, the day, Gravity's `provider_rate_limited`, or a gate. Splits the desktop's `rate_limit` failures by cause. Capped at 6 events per account, code and scope a day.",
          trends({
            series: [eventNode(EVENTS.FREE_MODELS_REFUSED, "Accounts", { math: "dau" })],
            breakdowns: [PROPERTIES.CODE, PROPERTIES.SCOPE],
            dateFrom: "-14d",
            interval: "day",
            display: "ActionsBarValue",
            breakdownLimit: 30,
          }),
        ),
        insight(
          "free-models-daily-bar-by-step-and-model",
          "DAEX Free Models: who runs low",
          "Accounts whose daily bar of DAEX Free Models passed 50, 80 or 100 percent used (`ade_free_models_bar`), by step and the model that used the most, last 14 days. At 100 every DAEX Free Model stops for the account until midnight UTC. Each account counts once per step a day.",
          trends({
            series: [eventNode(EVENTS.FREE_MODELS_BAR, "Accounts", { math: "dau" })],
            breakdowns: [PROPERTIES.PERCENT_USED, PROPERTIES.TOP_MODEL],
            dateFrom: "-14d",
            interval: "day",
            display: "ActionsBarValue",
            breakdownLimit: 30,
          }),
        ),
        insight(
          "failed-turns-by-provider-and-kind",
          "Failed agent turns by provider and kind",
          "Failed turns (`$ai_generation` with `$ai_is_error`) over the last 14 days, by provider and the turn's closed `error_kind`: timeout, server_overloaded, context_too_long, model_unavailable, process_exited, plan, rate_limit, permission, network and the rest. Builds before this kind existed have none.",
          trends({
            series: [eventNode(EVENTS.AI_GENERATION, "Failed turns", { properties: [eventProperty(PROPERTIES.AI_IS_ERROR, "true")] })],
            breakdowns: [PROPERTIES.AI_PROVIDER, PROPERTIES.ERROR_KIND],
            dateFrom: "-14d",
            interval: "day",
            display: "ActionsBarValue",
            breakdownLimit: 30,
          }),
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
          "star-prompt-weekly",
          "Star prompt events per week",
          "Shown, clicked, dismissed and starred each week. Starred over shown is the conversion rate; a spike in shown follows a desktop release.",
          trends({
            series: [eventNode(EVENTS.FEATURE_USED, "Star prompt events", { properties: [STAR_PROMPT] })],
            breakdown: PROPERTIES.ACTION,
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
          "Survey shown, dismissed and sent",
          "How often a survey card was seen, waved away with Not now, or answered. Sent over shown is the response rate.",
          trends({
            series: [
              eventNode(EVENTS.SURVEY_SHOWN, "Shown"),
              eventNode(EVENTS.SURVEY_DISMISSED, "Dismissed"),
              eventNode(EVENTS.SURVEY_SENT, "Sent"),
            ],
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
      description: "Focus Home zero-GitHub instant starts, first-turn conversion, post-reply tour outcomes, Publish to GitHub conversion, Artifacts proxy and auto-save limits, on-demand copy outcomes, $50/day unverified backstop safety, and Web vs Desktop surveys.",
      pinned: true,
      insights: [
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
        insight(
          "surveys-by-surface",
          "In-app surveys shown, sent, and dismissed by surface",
          "Survey funnel across Desktop and hosted Web (survey shown, survey sent, survey dismissed) split by surface over the last 30 days.",
          trends({
            series: [
              eventNode(EVENTS.SURVEY_SHOWN, "Shown"),
              eventNode(EVENTS.SURVEY_SENT, "Sent"),
              eventNode(EVENTS.SURVEY_DISMISSED, "Dismissed"),
            ],
            breakdown: PROPERTIES.SURFACE,
            dateFrom: "-30d",
            interval: "week",
            display: "ActionsBarValue",
          }),
        ),
      ],
    },
  ],
});
