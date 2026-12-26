import { randomUUID } from "node:crypto";
import { isClaudePromptCacheTtl } from "../../../shared/claudePromptCache";
import type {
  ProductAnalyticsCapture,
  ProductAnalyticsPropertyValue,
  ProductAnalyticsSurface,
} from "../../../shared/types/productAnalytics";
import type {
  BackgroundSetupAnalyticsValue,
  CloudSnapshotAnalyticsValue,
  HotSpareAnalyticsValue,
} from "./productAnalyticsPolicy";
export type FeatureAnalytics = {
  captureInternal(input: ProductAnalyticsCapture): unknown;
};

const FEATURE_EVENT = "ade_feature_used" as const;
const FEATURE_DEDUPE_INTERVAL_MS = 60 * 60_000;

export type FeatureAnalyticsName =
  | "provider_accounts"
  | "api_credentials"
  | "presets"
  | "proxy"
  | "usage"
  | "chat"
  | "work"
  | "automations"
  | "attention"
  | "home"
  | "mcp_servers"
  | "ade_mcp"
  | "connections"
  | "passwords"
  | "projects";

export type FeatureAnalyticsAction =
  | "account_created"
  | "account_removed"
  | "account_signed_out"
  | "default_selected"
  | "balance_changed"
  | "auto_start_changed"
  | "subagent_cache_changed"
  | "main_cache_changed"
  | "extra_usage_stop_changed"
  | "own_login_removed"
  | "own_login_restored"
  | "credential_stored"
  | "credential_removed"
  | "preset_created"
  | "preset_deleted"
  | "sign_in"
  | "start"
  | "stop"
  | "reset_credit_consumed"
  | "model_price_changed"
  | "model_mapping_changed"
  | "pending_input_dismissed"
  | "account_switched"
  | "fallback_chain_set"
  | "fallback_chain_moved"
  | "lead_mode_set"
  | "model_fallback"
  | "turn_resumed"
  | "turn_restarted"
  | "turn_kept_waiting"
  | "turn_nudged"
  | "turn_retried"
  | "copilot_session_recovery"
  | "new_lane_launch"
  | "voice_conversation_started"
  | "voice_conversation_ended"
  | "session_continue_chat"
  | "session_copy_chat"
  | "session_continue_cli"
  | "session_copy_cli"
  | "webhook_url_created"
  | "run_on_changed"
  | "safe_test_started"
  | "live_test_started"
  | "secret_requested"
  | "connect_requested"
  | "mcp_server_requested"
  | "mcp_server_remove_requested"
  | "machine_removal_requested"
  | "notification_sent"
  | "settled_lane_released"
  | "music_connected"
  | "music_player_chosen"
  | "server_toggled"
  | "app_connected"
  | "token_created"
  | "connection_removed"
  | "github_cli_shared"
  | "github_cli_removed"
  | "github_app_connected"
  | "github_app_disconnected"
  | "app_store_connect_connected"
  | "app_store_connect_verified"
  | "app_store_connect_disconnected"
  | "passwords_switched"
  | "logins_imported"
  | "agent_signed_in"
  | "agent_signed_up"
  | "secrets_exec"
  | "card_filled_from_saved"
  | "device_pick_ios"
  | "device_pick_android"
  | "device_pick_mac"
  | "device_pick_changed"
  | "t3_import";

export type FeatureAnalyticsOutcome =
  | "completed"
  | "enabled"
  | "disabled"
  | "success"
  | "nothing_to_reset"
  | "no_credit"
  | "already_redeemed"
  | "cancelled"
  | "started"
  | "denied"
  | "dismissed"
  | "blocked"
  | "failed"
  | "kept"
  | "re_asked"
  | "skipped_budget"
  | "continued"
  | "refreshed"
  | "player_apple"
  | "player_spotify";

/**
 * Convert provider-shaped input to the existing closed provider-family set.
 * The input is used only for this mapping; it is never put in a payload.
 */
export function coarseProviderFamily(value: unknown): string {
  if (typeof value !== "string") return "other";
  switch (value.trim().toLowerCase()) {
    case "codex":
      return "codex";
    case "openai":
      return "openai";
    case "claude":
    case "anthropic":
      return "claude";
    case "cursor":
      return "cursor";
    case "droid":
      return "droid";
    case "opencode":
      return "opencode";
    case "pi":
      return "pi";
    case "muse":
      return "muse";
    case "gemini":
    case "google":
      return "gemini";
    case "lmstudio":
      return "lmstudio";
    case "local":
    case "ollama":
      return "local";
    default:
      return "other";
  }
}

export function captureFeatureUsedAnalytics(args: {
  analytics: FeatureAnalytics | null | undefined;
  surface: ProductAnalyticsSurface;
  feature: FeatureAnalyticsName;
  action: FeatureAnalyticsAction;
  outcome: FeatureAnalyticsOutcome;
  provider?: unknown;
  sessionId?: string | null;
  /** Background work nobody asked for at that moment: not counted as activity. */
  automatic?: boolean;
  /** Additional closed-enum properties allowlisted on `ade_feature_used`. */
  extraProperties?: Record<string, ProductAnalyticsPropertyValue>;
  /** Optional closed suffix appended to `dedupeKey` so distinct fast-path modes do not mask each other within an hour. */
  dedupeSuffix?: string;
}): void {
  if (!args.analytics) return;
  const provider = args.provider === undefined ? undefined : coarseProviderFamily(args.provider);
  const sessionId = args.sessionId?.trim() || undefined;
  const properties: Record<string, ProductAnalyticsPropertyValue> = {
    ...(args.extraProperties ?? {}),
    feature: args.feature,
    action: args.action,
    outcome: args.outcome,
    ...(provider ? { provider } : {}),
    ...(args.automatic ? { mode: "automatic" } : {}),
  };
  const dedupeProvider = provider ? `:${provider}` : "";
  const dedupeSuffix = args.dedupeSuffix ? `:${args.dedupeSuffix}` : "";
  args.analytics.captureInternal({
    event: FEATURE_EVENT,
    surface: args.surface,
    ...(sessionId ? { sessionId } : {}),
    dedupeKey: `feature:${args.feature}:${args.action}:${args.outcome}${dedupeProvider}${dedupeSuffix}${sessionId ? `:${sessionId}` : ""}`,
    minimumIntervalMs: FEATURE_DEDUPE_INTERVAL_MS,
    properties,
  } satisfies ProductAnalyticsCapture);
}

type ProviderAccountAnalyticsAction = Extract<
  FeatureAnalyticsAction,
  | "account_created"
  | "account_removed"
  | "account_signed_out"
  | "default_selected"
  | "balance_changed"
  | "auto_start_changed"
  | "subagent_cache_changed"
  | "extra_usage_stop_changed"
  | "main_cache_changed"
  | "own_login_removed"
  | "own_login_restored"
>;

type ProviderAccountAnalyticsOutcome = Extract<
  FeatureAnalyticsOutcome,
  "completed" | "enabled" | "disabled"
>;

/**
 * Provider-account analytics is captured per entry point rather than inside the
 * store: the store lives in the CLI package and cannot reach the desktop
 * analytics sink. The two entry points are the desktop UI's own IPC handlers
 * (surface "desktop") and the ADE actions domain (surface "api"); neither runs
 * through the other, so there is no double capture. Each binds its own surface
 * once here and then captures with a three-argument call, which is why the two
 * call sites cannot drift apart. It is the only feature with a surface-bound
 * factory because it is the only one captured from two entry points with
 * distinct surfaces; every other wrapper below has a single surface per call
 * and takes it as a plain argument.
 */
export function providerAccountAnalyticsCapture(
  analytics: FeatureAnalytics | null | undefined,
  surface: ProductAnalyticsSurface,
): (
  action: ProviderAccountAnalyticsAction,
  outcome: ProviderAccountAnalyticsOutcome,
  provider: unknown,
) => void {
  return (action, outcome, provider) => {
    captureFeatureUsedAnalytics({
      analytics,
      surface,
      feature: "provider_accounts",
      action,
      outcome,
      provider,
    });
  };
}

export function captureApiCredentialAnalytics(args: {
  analytics: FeatureAnalytics | null | undefined;
  surface: ProductAnalyticsSurface;
  action: Extract<FeatureAnalyticsAction, "credential_stored" | "credential_removed">;
  provider: unknown;
}): void {
  captureFeatureUsedAnalytics({
    ...args,
    feature: "api_credentials",
    outcome: "completed",
  });
}

export function capturePresetAnalytics(args: {
  analytics: FeatureAnalytics | null | undefined;
  surface: ProductAnalyticsSurface;
  action: Extract<FeatureAnalyticsAction, "preset_created" | "preset_deleted">;
  provider: unknown;
}): void {
  captureFeatureUsedAnalytics({
    ...args,
    feature: "presets",
    outcome: "completed",
  });
}

/** The outcomes a reset-credit spend can report, named for its callers. */
export type ResetCreditAnalyticsOutcome = Extract<
  FeatureAnalyticsOutcome,
  "completed" | "nothing_to_reset" | "no_credit" | "already_redeemed" | "failed"
>;

export function captureResetCreditAnalytics(args: {
  analytics: FeatureAnalytics | null | undefined;
  surface: ProductAnalyticsSurface;
  outcome: ResetCreditAnalyticsOutcome;
  /** The provider whose credit was spent; omitted when no account was named. */
  provider?: "claude" | "codex";
}): void {
  captureFeatureUsedAnalytics({
    ...args,
    feature: "usage",
    action: "reset_credit_consumed",
  });
}

/**
 * A price the user set (`enabled`) or cleared back to automatic (`disabled`)
 * on the Usage page, or a "Map to" added or removed. Never the model id or
 * the rates.
 */
export function captureModelPriceAnalytics(args: {
  analytics: FeatureAnalytics | null | undefined;
  surface: ProductAnalyticsSurface;
  action: Extract<FeatureAnalyticsAction, "model_price_changed" | "model_mapping_changed">;
  outcome: Extract<FeatureAnalyticsOutcome, "enabled" | "disabled">;
}): void {
  captureFeatureUsedAnalytics({ ...args, feature: "usage" });
}

export function capturePendingInputDismissedAnalytics(args: {
  analytics: FeatureAnalytics | null | undefined;
  surface: ProductAnalyticsSurface;
  provider: unknown;
}): void {
  captureFeatureUsedAnalytics({
    ...args,
    feature: "chat",
    action: "pending_input_dismissed",
    outcome: "completed",
  });
}

/**
 * How a browser sign-in to an MCP server ended. Never the server's name, its
 * URL, the authorization server, or the token.
 */
export function captureMcpServerSignInAnalytics(args: {
  analytics: FeatureAnalytics | null | undefined;
  surface: ProductAnalyticsSurface;
  outcome: Extract<FeatureAnalyticsOutcome, "completed" | "cancelled" | "failed">;
}): void {
  captureFeatureUsedAnalytics({ ...args, feature: "mcp_servers", action: "sign_in" });
}

/**
 * The person shared this computer's `gh` sign-in with the account, or took it
 * off, and the vault accepted the change. Settings reaches it through the IPC
 * handler or the runtime action (pinned or bound), never both, so each of
 * them records it once.
 */
export function captureGhAccountSharingAnalytics(args: {
  analytics: FeatureAnalytics | null | undefined;
  surface: ProductAnalyticsSurface;
  enabled: boolean;
}): void {
  captureFeatureUsedAnalytics({
    analytics: args.analytics,
    surface: args.surface,
    feature: "connections",
    action: args.enabled ? "github_cli_shared" : "github_cli_removed",
    outcome: "completed",
  });
}

/**
 * How a connect of the account's ADE GitHub App sign-in ended, read in
 * Settings once the server settles it: completed (connected), cancelled (the
 * person declined on GitHub or on ADE's confirm page, or let the link run
 * out), failed. Or the person disconnected it. Never the login, the account,
 * or an error.
 */
export function captureGithubAppConnectionAnalytics(args: {
  analytics: FeatureAnalytics | null | undefined;
  surface: ProductAnalyticsSurface;
  action: "github_app_connected" | "github_app_disconnected";
  outcome: "completed" | "cancelled" | "failed";
}): void {
  captureFeatureUsedAnalytics({ ...args, feature: "connections" });
}

/**
 * The account's App Store Connect key (feature "connections"), at the brain
 * service that saves it: Settings, the card, the web and the phone all reach
 * it. Never the key, its IDs, or Apple's answer.
 */
export function captureAppStoreConnectAnalytics(args: {
  analytics: FeatureAnalytics | null | undefined;
  action: "app_store_connect_connected" | "app_store_connect_verified" | "app_store_connect_disconnected";
  outcome: "completed" | "failed";
}): void {
  captureFeatureUsedAnalytics({ ...args, surface: "api", feature: "connections" });
}

/**
 * Passwords (feature "passwords"): turned on or off on a computer, a CSV
 * import, and an agent's sign-in, sign-up or `secrets exec`. Never the site,
 * the account, the item, the command, a count, or an error.
 */
export function capturePasswordsAnalytics(args: {
  analytics: FeatureAnalytics | null | undefined;
  surface: ProductAnalyticsSurface;
  action: "passwords_switched" | "logins_imported" | "agent_signed_in" | "agent_signed_up" | "secrets_exec" | "card_filled_from_saved";
  outcome: "enabled" | "disabled" | "completed" | "cancelled" | "failed";
}): void {
  captureFeatureUsedAnalytics({ ...args, feature: "passwords" });
}

/** A private webhook URL was made (with or without its automation). */
export function captureWebhookUrlCreatedAnalytics(args: {
  analytics: FeatureAnalytics | null | undefined;
  surface: ProductAnalyticsSurface;
}): void {
  captureFeatureUsedAnalytics({ ...args, feature: "automations", action: "webhook_url_created", outcome: "completed" });
}

/**
 * A T3 Code import on this computer ended. Whether chats came along is a coarse
 * bucket. Never a project, folder, chat, model or preference.
 */
export function captureT3ImportAnalytics(args: {
  analytics: FeatureAnalytics | null | undefined;
  outcome: Extract<FeatureAnalyticsOutcome, "completed" | "cancelled" | "failed">;
  copied: number;
}): void {
  const { analytics, outcome, copied } = args;
  const countBucket = copied <= 1 ? String(copied) : copied <= 5 ? "2_5" : "6_plus";
  captureFeatureUsedAnalytics({
    analytics, outcome, surface: "desktop", feature: "projects", action: "t3_import",
    extraProperties: { count_bucket: countBucket },
    // Projects first and their chats later in the hour are two facts.
    dedupeSuffix: countBucket,
  });
}

/**
 * A person chose another computer to run an automation that follows their
 * account ("Runs on"). Never the rule, either computer, or the repository.
 */
export function captureAutomationRunOnChangedAnalytics(args: {
  analytics: FeatureAnalytics | null | undefined;
  surface: ProductAnalyticsSurface;
}): void {
  captureFeatureUsedAnalytics({ ...args, feature: "automations", action: "run_on_changed", outcome: "completed" });
}

/**
 * A person started a safe or live test of an automation, or it failed to
 * start. Never the rule, its steps, the event, or the lanes it made.
 */
export function captureAutomationTestAnalytics(args: {
  analytics: FeatureAnalytics | null | undefined;
  surface: ProductAnalyticsSurface;
  mode: "safe" | "live";
  outcome: Extract<FeatureAnalyticsOutcome, "completed" | "failed">;
}): void {
  captureFeatureUsedAnalytics({
    analytics: args.analytics,
    surface: args.surface,
    feature: "automations",
    action: args.mode === "live" ? "live_test_started" : "safe_test_started",
    outcome: args.outcome,
  });
}

/**
 * How a private secret card an agent raised ended. Never the secret's name,
 * its value, the reason, or the chat.
 */
export function captureSecretRequestedAnalytics(args: {
  analytics: FeatureAnalytics | null | undefined;
  surface: ProductAnalyticsSurface;
  outcome: Extract<FeatureAnalyticsOutcome, "completed" | "kept" | "cancelled" | "failed">;
}): void {
  captureFeatureUsedAnalytics({ ...args, feature: "chat", action: "secret_requested", outcome: args.outcome });
}

const AGENT_CARD_ACTIONS = {
  connect: "connect_requested",
  mcp_server: "mcp_server_requested",
  mcp_server_remove: "mcp_server_remove_requested",
  machine_removal: "machine_removal_requested",
} as const satisfies Record<string, FeatureAnalyticsAction>;

/**
 * How a connect card, an MCP server card or a computer removal card an agent
 * raised ended. Never the integration's account, the server's name, its
 * command or URL, the computer, or the chat.
 */
export function captureAgentCardAnalytics(args: {
  analytics: FeatureAnalytics | null | undefined;
  surface: ProductAnalyticsSurface;
  card: "connect" | "mcp_server" | "mcp_server_remove" | "machine_removal";
  outcome: Extract<FeatureAnalyticsOutcome, "completed" | "kept" | "cancelled" | "failed">;
}): void {
  captureFeatureUsedAnalytics({
    analytics: args.analytics,
    surface: args.surface,
    feature: "chat",
    action: AGENT_CARD_ACTIONS[args.card],
    outcome: args.outcome,
  });
}

/** The user moved a chat to another account of its provider. */
export function captureChatAccountSwitchedAnalytics(args: {
  analytics: FeatureAnalytics | null | undefined;
  surface: ProductAnalyticsSurface;
  provider: unknown;
}): void {
  captureFeatureUsedAnalytics({
    ...args,
    feature: "chat",
    action: "account_switched",
    outcome: "completed",
  });
}

/**
 * Claude Code answered on its fallback model because the one asked for failed
 * (Opus 5.6 with data retention off): the chat moved to it (`completed`) or
 * kept its model (`kept`). Automatic. Never the models or the chat; the
 * hourly dedupe per outcome and provider allows one of each an hour.
 */
export function captureModelFallbackAnalytics(args: {
  analytics: FeatureAnalytics | null | undefined;
  surface: ProductAnalyticsSurface;
  outcome: Extract<FeatureAnalyticsOutcome, "completed" | "kept">;
  provider: unknown;
}): void {
  captureFeatureUsedAnalytics({ ...args, feature: "chat", action: "model_fallback", automatic: true });
}

/**
 * A chat's fallback chain was saved (`enabled`) or cleared (`disabled`), or a
 * usage limit moved a chat down its chain (`completed`) or the move failed
 * (`failed`); a move is automatic. Never the models, accounts, steps or chat.
 */
export function captureFallbackChainAnalytics(args: {
  analytics: FeatureAnalytics | null | undefined;
  surface: ProductAnalyticsSurface;
  action: Extract<FeatureAnalyticsAction, "fallback_chain_set" | "fallback_chain_moved">;
  outcome: Extract<FeatureAnalyticsOutcome, "enabled" | "disabled" | "completed" | "failed">;
  provider: unknown;
}): void {
  captureFeatureUsedAnalytics({
    ...args,
    feature: "chat",
    ...(args.action === "fallback_chain_moved" ? { automatic: true } : {}),
  });
}

/**
 * A chat became a DAEX Lead (`enabled`: promoted, or started as one) or went
 * back to a normal chat (`disabled`). Never its avatar, prompt, title or crew.
 */
export function captureLeadModeAnalytics(args: {
  analytics: FeatureAnalytics | null | undefined;
  surface: ProductAnalyticsSurface;
  outcome: Extract<FeatureAnalyticsOutcome, "enabled" | "disabled">;
  provider: unknown;
}): void {
  captureFeatureUsedAnalytics({ ...args, feature: "chat", action: "lead_mode_set" });
}

/**
 * The user resumed an interrupted turn (`chat.recoverTurn` `resume_turn`):
 * the provider continued it from its last saved step (`completed`), or refused
 * and DAEX asked the agent to pick up the last request (`re_asked`). Never the
 * chat, the turn, or why it stopped. Each resume is a person's click, so its
 * volume stays far under the `ade_feature_used` daily budget.
 */
export function captureTurnResumedAnalytics(args: {
  analytics: FeatureAnalytics | null | undefined;
  surface: ProductAnalyticsSurface;
  outcome: Extract<FeatureAnalyticsOutcome, "completed" | "re_asked">;
  provider: unknown;
}): void {
  // One event per resume: the product question is the share Cursor really
  // continues, which an hourly dedupe would flatten. The suffix is local only.
  captureFeatureUsedAnalytics({ ...args, feature: "chat", action: "turn_resumed", dedupeSuffix: randomUUID() });
}

/** The analytics action for each turn-health card action (Resume has its own capture). */
const TURN_RECOVERY_ANALYTICS_ACTION = {
  restart_resume: "turn_restarted",
  wait: "turn_kept_waiting",
  nudge: "turn_nudged",
  retry_same_runtime: "turn_retried",
} as const satisfies Record<string, FeatureAnalyticsAction>;

/**
 * A person acted on a turn-health card (a quiet or stalled turn): Restart,
 * Keep waiting, or Codex's nudge or same-server retry, and it went through
 * (`completed`) or failed. Never the chat, the turn, or the message. Each is a
 * person's click on a card that appears at most once per silence, so its
 * volume stays far under the `ade_feature_used` daily budget.
 */
export function captureTurnRecoveryAnalytics(args: {
  analytics: FeatureAnalytics | null | undefined;
  surface: ProductAnalyticsSurface;
  action: keyof typeof TURN_RECOVERY_ANALYTICS_ACTION;
  outcome: Extract<FeatureAnalyticsOutcome, "completed" | "failed">;
  provider: unknown;
}): void {
  captureFeatureUsedAnalytics({
    analytics: args.analytics,
    surface: args.surface,
    outcome: args.outcome,
    provider: args.provider,
    feature: "chat",
    action: TURN_RECOVERY_ANALYTICS_ACTION[args.action],
    // One event per click: how often Restart is needed, and whether it works.
    dedupeSuffix: randomUUID(),
  });
}

/** What a person chose when Copilot lost a chat's conversation. */
export type CopilotSessionRecoveryOutcome = Extract<FeatureAnalyticsOutcome, "continued" | "refreshed" | "cancelled">;

/**
 * Copilot lost a chat's conversation and the person chose how to go on: a new
 * one with the recap (`continued`) or without (`refreshed`), both counted once
 * it opened, or nothing sent (`cancelled`). Never the chat, the recap, its
 * size, or the message. No provider: the action names it.
 */
export function captureCopilotSessionRecoveryAnalytics(args: {
  analytics: FeatureAnalytics | null | undefined;
  surface: ProductAnalyticsSurface;
  outcome: CopilotSessionRecoveryOutcome;
}): void {
  // One event per answered card: the product question is the share of each
  // choice, which an hourly dedupe would flatten. The suffix is local only.
  captureFeatureUsedAnalytics({ ...args, feature: "chat", action: "copilot_session_recovery", dedupeSuffix: randomUUID() });
}

/**
 * One brain-owned "chat in a new lane" launch reached an outcome: the agent
 * started (`completed`), the user deleted it during setup (`cancelled`), or a
 * setup stage failed (`failed`). Captured by the launch service's outcome hook,
 * never per progress tick.
 */
export function captureNewLaneLaunchAnalytics(args: {
  analytics: FeatureAnalytics | null | undefined;
  surface: ProductAnalyticsSurface;
  outcome: Extract<FeatureAnalyticsOutcome, "completed" | "cancelled" | "failed">;
  provider: unknown;
  hotSpare?: HotSpareAnalyticsValue;
  backgroundSetup?: BackgroundSetupAnalyticsValue;
  cloudSnapshot?: CloudSnapshotAnalyticsValue;
}): void {
  const extraProperties: Record<string, ProductAnalyticsPropertyValue> = {};
  if (args.hotSpare) extraProperties.hot_spare = args.hotSpare;
  if (args.backgroundSetup) extraProperties.background_setup = args.backgroundSetup;
  if (args.cloudSnapshot) extraProperties.cloud_snapshot = args.cloudSnapshot;
  const hasDimensions = Object.keys(extraProperties).length > 0;
  const dedupeSuffix = hasDimensions
    ? [args.hotSpare ?? "none", args.backgroundSetup ?? "none", args.cloudSnapshot ?? "none"].join(":")
    : undefined;
  captureFeatureUsedAnalytics({
    analytics: args.analytics,
    surface: args.surface,
    feature: "chat",
    action: "new_lane_launch",
    outcome: args.outcome,
    provider: args.provider,
    ...(hasDimensions ? { extraProperties, dedupeSuffix } : {}),
  });
}

/**
 * One external-session import (Import dialog or phone) finished: which
 * way it ran, whether it worked, and the coarse provider family. Captured by the
 * external sessions service's outcome hook, never per list or preview.
 */
export function captureSessionImportAnalytics(args: {
  analytics: FeatureAnalytics | null | undefined;
  surface: ProductAnalyticsSurface;
  target: "chat" | "cli";
  mode: "resume" | "fork";
  outcome: Extract<FeatureAnalyticsOutcome, "completed" | "failed">;
  provider: unknown;
}): void {
  const verb = args.mode === "resume" ? "continue" : "copy";
  captureFeatureUsedAnalytics({
    analytics: args.analytics,
    surface: args.surface,
    feature: "work",
    action: `session_${verb}_${args.target}` as const,
    outcome: args.outcome,
    provider: args.provider,
  });
}

/**
 * What became of one custom notification: `completed` when the relay took it
 * for at least one phone and no delivery failed (a phone that stayed quiet by
 * its own settings is not a failure), `skipped_budget` when the account's
 * hourly cap refused it, `failed` otherwise, including an account with no
 * phone. Never the title, body, link, or phones.
 */
export function captureNotificationSentAnalytics(args: {
  analytics: FeatureAnalytics | null | undefined;
  surface: ProductAnalyticsSurface;
  outcome: Extract<FeatureAnalyticsOutcome, "completed" | "skipped_budget" | "failed">;
}): void {
  captureFeatureUsedAnalytics({ ...args, feature: "attention", action: "notification_sent" });
}

/**
 * Report which account settings one settings patch changed. Both boundaries
 * that accept the patch (desktop IPC and the runtime action) call this, so
 * they cannot report different things. The two Claude settings belong to an
 * account, so they count only when the patch names one.
 */
export function captureProviderAccountSettingsChange(
  capture: ReturnType<typeof providerAccountAnalyticsCapture>,
  args: { settings: Readonly<Record<string, unknown>>; provider: unknown; instanceId: string | undefined },
): void {
  const { settings, provider, instanceId } = args;
  if (typeof settings.smartBalance === "boolean") {
    capture("balance_changed", settings.smartBalance ? "enabled" : "disabled", provider);
  }
  if (typeof settings.autoStartWindows === "boolean") {
    capture("auto_start_changed", settings.autoStartWindows ? "enabled" : "disabled", provider);
  }
  if (!instanceId || provider !== "claude") return;
  if (Object.hasOwn(settings, "subagentPromptCacheTtl")) {
    capture("subagent_cache_changed", settings.subagentPromptCacheTtl === "1h" ? "enabled" : "disabled", provider);
  }
  if (Object.hasOwn(settings, "mainPromptCacheTtl")) {
    capture("main_cache_changed", isClaudePromptCacheTtl(settings.mainPromptCacheTtl) ? "enabled" : "disabled", provider);
  }
  if (Object.hasOwn(settings, "onExtraUsage")) {
    capture("extra_usage_stop_changed", settings.onExtraUsage === "stop" ? "enabled" : "disabled", provider);
  }
}

/**
 * A decision about ADE MCP on this computer: switched on or off, an app
 * connected, a token made, a connection removed. Recorded by the brain once
 * the change is stored; nothing about the app, the token or its access.
 */
export function captureAdeMcpAnalytics(args: {
  analytics: FeatureAnalytics | null | undefined;
  surface: ProductAnalyticsSurface;
  action: "server_toggled" | "app_connected" | "token_created" | "connection_removed";
  outcome: Extract<FeatureAnalyticsOutcome, "completed" | "enabled" | "disabled">;
}): void {
  captureFeatureUsedAnalytics({ ...args, feature: "ade_mcp" });
}
