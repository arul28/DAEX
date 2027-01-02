import { normalizeAdeUsageClientSurface, type AdeUsageClientSurface } from "./usage";
import type { ProductSurveyEventPayload } from "./productSurveys";

export const PRODUCT_ANALYTICS_EVENTS = [
  "ade_app_installed",
  "ade_app_opened",
  "ade_activated",
  "ade_screen_viewed",
  "ade_project_opened",
  "ade_feature_used",
  "ade_work_session_started",
  "ade_work_session_completed",
  "ade_error",
  "ade_daily_usage_summary",
  "ade_analytics_budget",
  "ade_update_install_aborted",
  "ade_update_quit_escalated",
  "ade_update_install_did_not_land",
  "ade_update_auto_applied",
  "ade_update_auto_apply_cancelled",
  "ade_update_prompted",
  "ade_brain_recovered",
  "ade_renderer_recovered",
  "ade_publish_failing",
  "ade_relay_suppressed",
  "ade_account_session_unreadable",
  "ade_tool_fetched",
  "ade_brain_action_failed",
  // One per resource-pressure episode on this machine (memory, swap, a
  // write-ahead log or the brain's own CPU), from the brain's five-minute
  // sample (`resourcePressureMonitor.ts`). Brain only; never accepted over IPC.
  "ade_resource_pressure",
  // Active GitHub auth method snapshot, emitted once per process on first
  // resolved GitHub status and again only when one of its four closed fields
  // changes (`githubAuthTelemetry.ts`). Main/brain only; never accepted over IPC.
  "ade_github_auth_resolved",
  // Computer use, per screen DAEX drives: rollups from `cuaProductAnalytics.ts`.
  // Main-process and brain only; never accepted over IPC.
  "cua_observe",
  "cua_action",
  "cua_replay",
  "cua_jev_route",
  // The co-pilot on the person's own screen (`cua/copilot/copilotTelemetry.ts`).
  // Brain only; never accepted over IPC.
  "copilot_session",
  "copilot_brake",
  "copilot_annotation",
  // PostHog's own survey events, spelled exactly as PostHog's survey results
  // read them. Main-process only (`surveyService.ts`).
  "survey shown",
  "survey dismissed",
  "survey sent",
  // PostHog's LLM-analytics event, one per settled agent turn. Main-process
  // and brain only (`agentTurnProductAnalytics.ts`); never accepted over IPC.
  "$ai_generation",
  // PostHog error tracking. A mirror of each error Sentry admitted, after its
  // budget and scrub (`exceptionProductAnalytics.ts`); never accepted over IPC.
  "$exception",
] as const;

export type ProductAnalyticsEventName = (typeof PRODUCT_ANALYTICS_EVENTS)[number];
export type ProductAnalyticsSurface = AdeUsageClientSurface;
export type ProductAnalyticsPropertyValue = string | number | boolean | null;

/** Closed active GitHub read auth methods (`ade_github_auth_resolved`). */
export const GITHUB_AUTH_METHOD_VALUES = [
  "account_app", "gh", "pat", "account_gh", "app", "environment", "none",
] as const;
export type GithubAuthMethodValue = (typeof GITHUB_AUTH_METHOD_VALUES)[number];

/** Closed active GitHub write auth methods (`ade_github_auth_resolved`). */
export const GITHUB_WRITE_METHOD_VALUES = [
  "account_app", "gh", "pat", "account_gh", "environment", "none",
] as const;
export type GithubWriteMethodValue = (typeof GITHUB_WRITE_METHOD_VALUES)[number];

/** Whether the active `gh` CLI token is expiring (`gh` 2.108+), or unknown. */
export const GITHUB_GH_EXPIRING_VALUES = ["true", "false", "unknown"] as const;
export type GithubGhExpiringValue = (typeof GITHUB_GH_EXPIRING_VALUES)[number];

/** Active GitHub connect mode setting (`ade_github_auth_resolved`). */
export const GITHUB_AUTH_CONNECT_MODE_VALUES = ["default", "cli_only"] as const;
export type GithubAuthConnectModeValue = (typeof GITHUB_AUTH_CONNECT_MODE_VALUES)[number];

/** Closed app-banner family slugs (`ade_feature_used`, feature `app_banner`). */
export const APP_BANNER_ANALYTICS_IDS = [
  "github-app-account",
  "github-app-repo",
  "github-cli",
  "github-outage",
  "github-git-transport",
  "github-app-issues-permission",
  "this-computer-offline",
  "relay-offline",
  "ai-provider",
  "free-models",
  "privacy-policy-updated",
  "app-bundle-ownership",
  "app-fallback",
  "ade-cloud-pass-end",
  "brain-down",
  "brain-restart",
  "brain-recovery",
  "auto-update-staleness",
  "auto-update-ready",
  "update-transaction-failed",
  "account-removed-from-account",
  "this-computer-refused",
  "project-directory-missing",
  "project-transition-error",
  "project-host-starting",
  "elevated-desktop",
  "remote-open-unreachable",
  "clipboard-deeplink",
  "cross-repo-pr",
  "lane-deps-out-of-date",
  "claude-mods-offer",
  "quick-prompt-key-taken",
  "archive-cleanup-reminder",
  "deleted-chats-cleanup-reminder",
  "web-owned-link",
  "product-survey",
  "project-move-old-copy",
  "feature-tip",
  "suggestion",
  "other",
] as const;
export type AppBannerAnalyticsId = (typeof APP_BANNER_ANALYTICS_IDS)[number];

/** Closed app-banner interaction kinds (`ade_feature_used`, feature `app_banner`). */
export const APP_BANNER_ANALYTICS_ACTIONS = ["shown", "clicked", "dismissed"] as const;
export type AppBannerAnalyticsAction = (typeof APP_BANNER_ANALYTICS_ACTIONS)[number];

/**
 * The "What's new" pages by id (`ade_feature_used`, feature `whats_new`): the
 * catalogue's ids (`announcementPages.ts`, which takes only these) and the
 * release notes page. A page that leaves the catalogue leaves this list too.
 */
export const WHATS_NEW_CATALOGUE_PAGE_IDS = [
  "leads",
  "text-your-scout",
  "claude-gpt-free",
  "everyday-things",
  "daex-voice",
  "screen-control",
  "ademark",
  "iphone-apps",
  "agents-together",
  "share-a-lane",
  "issue-to-pr",
  "own-screen",
  "daex-cloud",
  "agent-tools",
  "bring-your-own",
  "notch",
  "scouts",
  "across-computers",
  "passwords",
  "daex-mcp",
  "phone-app",
] as const;
export type WhatsNewCataloguePageId = (typeof WHATS_NEW_CATALOGUE_PAGE_IDS)[number];
export const WHATS_NEW_PAGE_ANALYTICS_IDS = [...WHATS_NEW_CATALOGUE_PAGE_IDS, "release-notes"] as const;
export type WhatsNewPageAnalyticsId = (typeof WHATS_NEW_PAGE_ANALYTICS_IDS)[number];

/** What opened "What's new": by itself after an update or in a project, the update pill, or Help. */
export const WHATS_NEW_TRIGGERS = [
  "whats_new_after_update", "whats_new_in_project", "whats_new_update_pill", "whats_new_help",
] as const;
export type WhatsNewTrigger = (typeof WHATS_NEW_TRIGGERS)[number];

/** Closed app-banner tones matching `NoticeTone` (`ade_feature_used`, feature `app_banner`). */
export const APP_BANNER_ANALYTICS_TONES = [
  "error", "warning", "info", "success", "accent", "neutral",
] as const;
export type AppBannerAnalyticsTone = (typeof APP_BANNER_ANALYTICS_TONES)[number];

/** Closed Focus Home landing gate states (`home_landing_seen`). */
export const HOME_LANDING_GATE_MODES = ["open", "on", "unknown"] as const;
export type HomeLandingGateMode = (typeof HOME_LANDING_GATE_MODES)[number];

/** Whether a Home with no projects showed the sample prompts (`home_landing_seen`): half of accounts do. */
export const HOME_SAMPLE_PROMPT_GROUPS = ["shown", "hidden"] as const;
export type HomeSamplePromptGroup = (typeof HOME_SAMPLE_PROMPT_GROUPS)[number];

/** The sample prompt a person put in the Home prompt box (`home_sample_prompt_used`). */
export const HOME_SAMPLE_PROMPTS = ["iphone_app", "game", "crew"] as const;
export type HomeSamplePrompt = (typeof HOME_SAMPLE_PROMPTS)[number];

/** Which first page a Home with no projects showed: half of accounts get the new one (`homeFirstPageGroupFor`). */
export const HOME_FIRST_PAGE_GROUPS = ["new", "classic"] as const;
export type HomeFirstPageGroup = (typeof HOME_FIRST_PAGE_GROUPS)[number];

/** What a person pressed on the new first page's cards (`home_card_pressed`). */
export const HOME_FIRST_PAGE_CARDS = [
  "free_linux", "free_mac", "free_models", "repo", "folder",
  "add_from_github", "open_folder", "new_project", "reconnect_github", "reload_github",
] as const;
export type HomeFirstPageCard = (typeof HOME_FIRST_PAGE_CARDS)[number];

/** The steps of the new first page's "Get started" list (`home_checklist`). */
export const HOME_CHECKLIST_STEPS = ["project", "plan", "app", "phone"] as const;
export type HomeChecklistStep = (typeof HOME_CHECKLIST_STEPS)[number];

/** Closed Focus Home prompt destination categories (`home_prompt_*`). */
export const HOME_PROMPT_DESTINATIONS = [
  "new_hosted",
  "new_local",
  "existing_github",
  "existing_daex",
  "existing_local",
  "personal",
] as const;
export type HomePromptDestination = (typeof HOME_PROMPT_DESTINATIONS)[number];

/** Closed Focus Home checkout mode values (`home_prompt_*`). */
export const HOME_CHECKOUT_MODES = ["primary", "new_lane"] as const;
export type HomeCheckoutMode = (typeof HOME_CHECKOUT_MODES)[number];

/** Closed Onboarding Tour trigger values (`onboarding_tour_*`). */
export const TOUR_TRIGGERS = ["post_first_reply", "manual"] as const;
export type TourTrigger = (typeof TOUR_TRIGGERS)[number];

/** Closed Publish to GitHub storage kinds (`publish_*`). */
export const PUBLISH_STORAGE_KINDS = ["daex", "local"] as const;
export type PublishStorageKind = (typeof PUBLISH_STORAGE_KINDS)[number];

/** Closed Publish to GitHub credential sources (`publish_*`). */
export const PUBLISH_CREDENTIAL_SOURCES = ["account_app", "gh", "pat", "none"] as const;
export type PublishCredentialSource = (typeof PUBLISH_CREDENTIAL_SOURCES)[number];

/** Closed Publish to GitHub entry triggers (`publish_*`). */
export const PUBLISH_TRIGGERS = ["dialog", "agent_card", "topbar"] as const;
export type PublishTrigger = (typeof PUBLISH_TRIGGERS)[number];

/** Closed Publish to GitHub failure categories (`publish_failed`). */
export const PUBLISH_FAILURE_KINDS = [
  "needs_approval",
  "conflict",
  "limit",
  "network",
  "cancelled",
  "auth",
  "other",
] as const;
export type PublishFailureKind = (typeof PUBLISH_FAILURE_KINDS)[number];

/** Closed on-demand project copy outcomes (`project_copy`). */
export const PROJECT_COPY_OUTCOMES = ["registered", "found", "clone", "failed"] as const;
export type ProjectCopyOutcome = (typeof PROJECT_COPY_OUTCOMES)[number];

const REPLAY_SESSION_ID_VALUE = /^[A-Za-z0-9_-]{8,128}$/;

/** Validates an active PostHog replay `$session_id`, returning null when absent or invalid. */
export function normalizeReplaySessionId(value: unknown): string | null {
  if (typeof value !== "string") return null;
  const trimmed = value.trim();
  return REPLAY_SESSION_ID_VALUE.test(trimmed) ? trimmed : null;
}

/**
 * Privacy-bounded product analytics input. Callers never receive a generic
 * PostHog client: every event and property is revalidated by the shared
 * service before it can leave the machine.
 */
export type ProductAnalyticsCapture = {
  event: ProductAnalyticsEventName;
  surface: ProductAnalyticsSurface;
  properties?: Record<string, ProductAnalyticsPropertyValue>;
  /** Raw local ids are accepted only here and installation-salted before send. */
  projectId?: string | null;
  sessionId?: string | null;
  /** Active PostHog replay `$session_id` from the capturing renderer, when recording. */
  replaySessionId?: string | null;
  /** UUID used as PostHog's insert id so retrying a persisted event is safe. */
  clientEventId?: string | null;
  occurredAt?: string | null;
  /** Local-only fingerprint; never included in the outgoing properties. */
  dedupeKey?: string | null;
  /** Local-only repeated-event suppression window. */
  minimumIntervalMs?: number | null;
  /**
   * Survey events only: the survey and validated answers, built by the main
   * process. Never read from IPC input (`parseProductAnalyticsCapture` drops it).
   */
  survey?: ProductSurveyEventPayload;
  /**
   * `$ai_generation` only: one agent turn's model, token counts, cost and
   * duration, built by the runtime. Never read from IPC input
   * (`parseProductAnalyticsCapture` drops it). No prompt, output, or tool data.
   */
  aiGeneration?: ProductAnalyticsAiGeneration;
  /** `$exception` only: built from a scrubbed Sentry event in main or the brain, never from IPC. */
  exception?: ProductAnalyticsException;
};

/** `$exception` only: one scrubbed Sentry error, reduced to what PostHog error tracking reads. */
export type ProductAnalyticsException = {
  /** A cause chain, outermost first (Sentry lists it outermost last; the mirror reverses it). */
  exceptions: Array<{
    type: string;
    value?: string | null;
    handled?: boolean | null;
    mechanism?: string | null;
    frames?: Array<{
      filename?: string | null;
      function?: string | null;
      lineno?: number | null;
      colno?: number | null;
      inApp?: boolean | null;
      /** The bundle's Sentry debug id, which PostHog's uploaded source maps are keyed by. */
      chunkId?: string | null;
    }>;
  }>;
  level: "error" | "fatal" | "warning";
  fingerprint?: string | null;
  /** The version of the build that raised it (Sentry's release), when known. */
  releaseVersion?: string | null;
  /** Which ADE process: main, renderer, brain. */
  process?: string | null;
  /** The log line's event name (Sentry tag `log.event`) when a log line raised it. */
  logEvent?: string | null;
  /**
   * A few of the log line's attributes (`EXCEPTION_DETAIL_KEYS` in
   * exceptionProductAnalytics.ts), only short slugs and finite numbers. The
   * policy checks each again.
   */
  details?: Record<string, string | number> | null;
};

export type ProductAnalyticsAiGeneration = {
  provider: string;
  /** The model id the runtime reported; sent only when it is a built-in catalog model. */
  model?: string | null;
  status: "completed" | "interrupted" | "failed";
  feature: "chat" | "automations";
  inputTokens?: number | null;
  outputTokens?: number | null;
  cacheReadTokens?: number | null;
  cacheCreationTokens?: number | null;
  reasoningTokens?: number | null;
  costUsd?: number | null;
  durationMs?: number | null;
  /** A failed turn's closed `error_kind` (`TURN_FAILURE_KINDS`); anything else is dropped. */
  errorKind?: string | null;
  /** What started the turn, a closed `trigger` (`TURN_TRIGGERS`); anything else is dropped. */
  trigger?: string | null;
  /** For multi-source harnesses (OpenCode), closed upstream bucket (`AI_PROVIDER_SOURCES`). */
  providerSource?: string | null;
};

export type ProductAnalyticsCaptureResult = {
  accepted: boolean;
  reason:
    | "accepted"
    | "not_configured"
    | "disabled"
    | "invalid_event"
    | "invalid_surface"
    | "duplicate"
    | "rate_limited"
    | "daily_budget"
    | "transport_error";
};

export type ProductAnalyticsCaptureParseResult =
  | { ok: true; value: ProductAnalyticsCapture }
  | { ok: false; reason: "invalid_event" | "invalid_surface" };

/** Normalize untrusted IPC/sync input before it reaches the typed service. */
export function parseProductAnalyticsCapture(
  input: unknown,
  forcedSurface?: ProductAnalyticsSurface,
): ProductAnalyticsCaptureParseResult {
  if (!input || typeof input !== "object" || Array.isArray(input)) {
    return { ok: false, reason: "invalid_event" };
  }
  const value = input as Record<string, unknown>;
  if (!(PRODUCT_ANALYTICS_EVENTS as readonly unknown[]).includes(value.event)) {
    return { ok: false, reason: "invalid_event" };
  }
  const surface = normalizeAdeUsageClientSurface(forcedSurface ?? value.surface);
  if (!surface) {
    return { ok: false, reason: "invalid_surface" };
  }
  if (
    value.properties !== undefined
    && (!value.properties || typeof value.properties !== "object" || Array.isArray(value.properties))
  ) {
    return { ok: false, reason: "invalid_event" };
  }
  const optionalText = ["projectId", "sessionId", "replaySessionId", "clientEventId", "occurredAt", "dedupeKey"] as const;
  if (optionalText.some((key) => value[key] !== undefined && value[key] !== null && typeof value[key] !== "string")) {
    return { ok: false, reason: "invalid_event" };
  }
  if (
    value.minimumIntervalMs !== undefined
    && value.minimumIntervalMs !== null
    && typeof value.minimumIntervalMs !== "number"
  ) {
    return { ok: false, reason: "invalid_event" };
  }
  const replaySessionId = normalizeReplaySessionId(value.replaySessionId);
  return {
    ok: true,
    value: {
      event: value.event as ProductAnalyticsEventName,
      surface,
      ...(value.properties === undefined
        ? {}
        : { properties: value.properties as Record<string, ProductAnalyticsPropertyValue> }),
      ...(value.projectId === undefined ? {} : { projectId: value.projectId as string | null }),
      ...(value.sessionId === undefined ? {} : { sessionId: value.sessionId as string | null }),
      ...(replaySessionId ? { replaySessionId } : {}),
      ...(value.clientEventId === undefined ? {} : { clientEventId: value.clientEventId as string | null }),
      ...(value.occurredAt === undefined ? {} : { occurredAt: value.occurredAt as string | null }),
      ...(value.dedupeKey === undefined ? {} : { dedupeKey: value.dedupeKey as string | null }),
      ...(value.minimumIntervalMs === undefined
        ? {}
        : { minimumIntervalMs: value.minimumIntervalMs as number | null }),
    },
  };
}

export type ProductAnalyticsStatus = {
  configured: boolean;
  enabled: boolean;
  effective: boolean;
  host: string;
  dailyBudget: number;
  acceptedToday: number;
  droppedToday: number;
  day: string;
};

/**
 * What this desktop window needs to record a session replay, or null while
 * analytics is off. Desktop renderer only (one IPC, not a runtime action), so
 * no other machine, the web client or the CLI ever reads it. `distinctId` is
 * the id main's events carry (the account hash once signed in, else the
 * install's anonymous id) so a recording joins the same PostHog person.
 */
export type ProductAnalyticsReplayConfig = {
  projectToken: string;
  apiHost: string;
  distinctId: string;
  /** Stamped on every recording so replays filter by build like the events do. */
  appVersion: string;
  releaseChannel: string;
};

/**
 * Result of `analytics.getReplayConfig`: a live config, `{ busy: true }` when
 * consent is confirmed on but the shared analytics state lock is momentarily
 * held by another process, or `null` when analytics/replay is off.
 */
export type ProductAnalyticsReplayConfigResult =
  | ProductAnalyticsReplayConfig
  | { busy: true }
  | null;

/** Closed set of surfaces visible on the Web "no machine" Home screen (`web_no_machine_home_seen`). */
export const WEB_NO_MACHINE_HOME_SURFACES = [
  "focus_install_pill",
  "focus_composer_only",
  "dashboard_install_card",
  "dashboard_install_chip",
  "dashboard_get_started",
  "notice_loading",
  "notice_signed_out",
  "notice_unconfigured",
  "notice_unavailable", // legacy (pre-split auth_expired / directory_unavailable)
  "notice_auth_expired",
  "notice_directory_unavailable",
] as const;
export type WebNoMachineHomeSurface = (typeof WEB_NO_MACHINE_HOME_SURFACES)[number];

/** Closed set of CTA clicks/dismissals on the Web "no machine" Home screen (`web_no_machine_cta_clicked`). */
export const WEB_NO_MACHINE_HOME_CTAS = [
  "download_desktop_focus_pill",
  "download_desktop_card",
  "download_desktop_chip",
  "dismiss_install_chip",
  "add_project_hero",
  "add_project_get_started",
  "quick_add_github_repo",
  "open_first_project",
  "open_scouts",
  "switch_home_mode",
  "notice_action",
] as const;
export type WebNoMachineHomeCta = (typeof WEB_NO_MACHINE_HOME_CTAS)[number];
