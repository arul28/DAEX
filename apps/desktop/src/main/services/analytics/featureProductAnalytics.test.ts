import { afterEach, describe, expect, it, vi } from "vitest";
import {
  INTERNAL_ONLY_EVENTS,
  productAnalyticsEventContext,
  sanitizeProductAnalyticsProperties,
} from "./productAnalyticsPolicy";
import {
  reportGithubAuthMethodSnapshot,
  resetGithubAuthTelemetryForTests,
} from "./githubAuthTelemetry";
import {
  resetAppBannerAnalyticsForTests,
  sanitizeAppBannerId,
  trackAppBannerClicked,
  trackAppBannerDismissed,
  trackAppBannerShown,
} from "../../../renderer/lib/bannerAnalytics";
import { ADE_FREE_MODELS } from "../../../shared/adeFreeModels";
import { cloudLaneLaunchOutcomes } from "../adeCloud/cloudLaneAnalytics";
import { sanitizeAiGenerationProperties } from "./aiGenerationPolicy";
import {
  captureMcpServerSignInAnalytics,
  capturePasswordsAnalytics,
  captureChatAccountSwitchedAnalytics,
  captureFallbackChainAnalytics,
  captureLeadModeAnalytics,
  captureFeatureUsedAnalytics,
  captureTurnResumedAnalytics,
  captureTurnRecoveryAnalytics,
  captureCopilotSessionRecoveryAnalytics,
  captureNewLaneLaunchAnalytics,
  captureSecretRequestedAnalytics,
  captureAgentCardAnalytics,
  captureSessionImportAnalytics,
  captureT3ImportAnalytics,
  captureWebhookUrlCreatedAnalytics,
  captureAutomationRunOnChangedAnalytics,
  captureAutomationTestAnalytics,
  captureProviderAccountSettingsChange,
  providerAccountAnalyticsCapture,
  coarseProviderFamily,
  type FeatureAnalytics,
  captureNotificationSentAnalytics,
} from "./featureProductAnalytics";

function recorder(): { analytics: FeatureAnalytics; captured: Array<Record<string, unknown>> } {
  const captured: Array<Record<string, unknown>> = [];
  return {
    captured,
    analytics: { captureInternal: vi.fn((input) => { captured.push(input as Record<string, unknown>); }) },
  };
}

describe("sanitizeAiGenerationProperties", () => {
  it("names a DAEX Free Model by its catalog id and never repeats an id that is not in the catalog", () => {
    const reportedModel = (model: string) =>
      sanitizeAiGenerationProperties({ status: "completed", feature: "chat", provider: "opencode", model } as never)?.$ai_model;
    for (const { id, alias } of ADE_FREE_MODELS) {
      expect(reportedModel(id)).toBe(id);
      // OpenCode's own spelling of the same model.
      expect(reportedModel(`ade-free/${alias}`)).toBe(id);
      expect(reportedModel(`${id}-acme-private`)).toBe("other");
    }
    expect(reportedModel("opencode/ade-free/acme-private")).toBe("other");
    expect(reportedModel("opencode/my-company/acme-private")).toBe("other");
  });
});

/**
 * The Accounts panel talks to the provider-instance store over local IPC, not
 * through the ADE actions domain. When only the actions domain captured, the
 * primary UI entry point was invisible in the funnel: every desktop click
 * looked like it never happened. Both paths must capture, each under its own
 * surface, and neither may capture twice for one call.
 */
describe("providerAccountAnalyticsCapture", () => {
  it("captures exactly once per call under the bound surface", () => {
    const { analytics, captured } = recorder();
    const capture = providerAccountAnalyticsCapture(analytics, "desktop");
    capture("account_created", "completed", "codex");
    capture("balance_changed", "enabled", "claude");
    expect(captured).toHaveLength(2);
    expect(captured[0]).toMatchObject({
      event: "ade_feature_used",
      surface: "desktop",
      properties: { feature: "provider_accounts", action: "account_created", outcome: "completed" },
    });
    expect(captured[1]).toMatchObject({
      surface: "desktop",
      properties: { action: "balance_changed", outcome: "enabled" },
    });
  });

  it.each([
    { settings: { subagentPromptCacheTtl: "1h" }, instanceId: "acct-1", action: "subagent_cache_changed", outcome: "enabled" },
    { settings: { subagentPromptCacheTtl: null }, instanceId: "acct-1", action: "subagent_cache_changed", outcome: "disabled" },
    { settings: { mainPromptCacheTtl: "5m" }, instanceId: "acct-1", action: "main_cache_changed", outcome: "enabled" },
    { settings: { mainPromptCacheTtl: null }, instanceId: "acct-1", action: "main_cache_changed", outcome: "disabled" },
    { settings: { onExtraUsage: "stop" }, instanceId: "acct-1", action: "extra_usage_stop_changed", outcome: "enabled" },
    { settings: { onExtraUsage: null }, instanceId: "acct-1", action: "extra_usage_stop_changed", outcome: "disabled" },
    // An account setting with no account changes nothing, so it reports nothing.
    { settings: { onExtraUsage: "stop" }, instanceId: undefined, action: null, outcome: null },
  ])("reports a Claude account setting as $action/$outcome, with values that survive the allowlist", (row) => {
    const { analytics, captured } = recorder();
    captureProviderAccountSettingsChange(providerAccountAnalyticsCapture(analytics, "desktop"), {
      settings: row.settings,
      provider: "claude",
      instanceId: row.instanceId,
    });
    if (row.action === null) {
      expect(captured).toEqual([]);
      return;
    }
    expect(captured).toHaveLength(1);
    const properties = (captured[0] as { properties: Record<string, unknown> }).properties;
    expect(properties).toMatchObject({ feature: "provider_accounts", action: row.action, outcome: row.outcome, provider: "claude" });
    expect(sanitizeProductAnalyticsProperties("ade_feature_used", properties as never)).toEqual(properties);
  });

  it("keeps the actions domain on its own surface", () => {
    const { analytics, captured } = recorder();
    providerAccountAnalyticsCapture(analytics, "api")("default_selected", "completed", "codex");
    expect(captured).toHaveLength(1);
    expect(captured[0]).toMatchObject({ surface: "api" });
  });

  it("coarsens the provider and never carries an account label", () => {
    const { analytics, captured } = recorder();
    providerAccountAnalyticsCapture(analytics, "desktop")(
      "account_removed",
      "completed",
      "Work (EU) \u00b7 anthropic",
    );
    expect((captured[0] as { properties: Record<string, unknown> }).properties.provider).toBe("other");
    expect(JSON.stringify(captured[0])).not.toContain("Work (EU)");
    expect(coarseProviderFamily("anthropic")).toBe("claude");
  });

});

describe("captureNewLaneLaunchAnalytics", () => {
  it("records one coarse outcome per new-lane launch, deduped per outcome and provider family", () => {
    const { analytics, captured } = recorder();
    captureNewLaneLaunchAnalytics({ analytics, surface: "api", outcome: "cancelled", provider: "codex" });
    captureNewLaneLaunchAnalytics({ analytics, surface: "api", outcome: "completed", provider: "muse" });
    expect(captured).toHaveLength(2);
    expect(captured[0]).toMatchObject({
      event: "ade_feature_used",
      surface: "api",
      dedupeKey: "feature:chat:new_lane_launch:cancelled:codex",
      properties: { feature: "chat", action: "new_lane_launch", outcome: "cancelled", provider: "codex" },
    });
    // The allowlist keeps every value: nothing is silently dropped at the boundary.
    const sanitized = sanitizeProductAnalyticsProperties("ade_feature_used", (captured[0] as { properties: Record<string, unknown> }).properties as never);
    expect(sanitized).toMatchObject({ feature: "chat", action: "new_lane_launch", outcome: "cancelled", provider: "codex" });
    // Muse is a closed provider family of its own, not folded into "other".
    const museProperties = (captured[1] as { properties: Record<string, unknown> }).properties;
    expect(captured[1]).toMatchObject({
      dedupeKey: "feature:chat:new_lane_launch:completed:muse",
      properties: { feature: "chat", action: "new_lane_launch", outcome: "completed", provider: "muse" },
    });
    expect(sanitizeProductAnalyticsProperties("ade_feature_used", museProperties as never)).toEqual(museProperties);
    // The daily-usage summary carries the same family through its own allowlist.
    expect(sanitizeProductAnalyticsProperties("ade_daily_usage_summary", { summary_kind: "model", model_family: "muse" } as never))
      .toEqual({ summary_kind: "model", model_family: "muse" });
  });

  it("carries closed fast-path launch dimensions (hot_spare, background_setup, cloud_snapshot) and rejects free-text/PII values", () => {
    const { analytics, captured } = recorder();
    captureNewLaneLaunchAnalytics({
      analytics,
      surface: "api",
      outcome: "completed",
      provider: "claude",
      hotSpare: "miss",
      backgroundSetup: "none",
      cloudSnapshot: "none",
    });
    captureNewLaneLaunchAnalytics({
      analytics,
      surface: "api",
      outcome: "completed",
      provider: "claude",
      hotSpare: "hit",
      backgroundSetup: "steps",
      cloudSnapshot: "none",
    });
    expect(captured).toHaveLength(2);
    expect((captured[0] as { dedupeKey: string }).dedupeKey)
      .toBe("feature:chat:new_lane_launch:completed:claude:miss:none:none");
    expect((captured[1] as { dedupeKey: string }).dedupeKey)
      .toBe("feature:chat:new_lane_launch:completed:claude:hit:steps:none");
    const props = (captured[1] as { properties: Record<string, unknown> }).properties;
    expect(props).toEqual({
      feature: "chat",
      action: "new_lane_launch",
      outcome: "completed",
      provider: "claude",
      hot_spare: "hit",
      background_setup: "steps",
      cloud_snapshot: "none",
    });
    expect(sanitizeProductAnalyticsProperties("ade_feature_used", props as never)).toEqual(props);

    // Every closed value survives; arbitrary paths, repo names, and free text are dropped at the boundary.
    expect(sanitizeProductAnalyticsProperties("ade_feature_used", {
      feature: "chat",
      action: "new_lane_launch",
      outcome: "completed",
      hot_spare: "/Users/alice/secret-repo",
      background_setup: "npm install && echo secret",
      cloud_snapshot: "github.com/acme/private",
    } as never)).toEqual({
      feature: "chat",
      action: "new_lane_launch",
      outcome: "completed",
    });

    // Cloud lane launches also emit closed cloud_snapshot states through the same allowlist.
    const cloudCaptured: Array<Record<string, unknown>> = [];
    const onCloudEvent = cloudLaneLaunchOutcomes(
      { capture: (input) => { cloudCaptured.push(input as Record<string, unknown>); } },
      "desktop",
    );
    onCloudEvent({ type: "launch-updated", launch: { launchId: "l-warm", phase: "running", cloud: { snapshot: { used: true, eligible: true, buildQueued: false } } } as never });
    onCloudEvent({ type: "launch-updated", launch: { launchId: "l-warm", phase: "completed", cloud: { snapshot: { used: true, eligible: true, buildQueued: false } } } as never });
    onCloudEvent({ type: "launch-updated", launch: { launchId: "l-cold", phase: "running", cloud: { snapshot: { used: false, eligible: true, buildQueued: true } } } as never });
    onCloudEvent({ type: "launch-updated", launch: { launchId: "l-cold", phase: "completed", cloud: { snapshot: { used: false, eligible: true, buildQueued: true } } } as never });
    expect(cloudCaptured).toHaveLength(2);
    for (const [idx, expectedSnap] of (["warm", "cold_queued"] as const).entries()) {
      const p = (cloudCaptured[idx] as { properties: Record<string, unknown> }).properties;
      expect(p).toEqual({ feature: "connections", action: "cloud_lane_launch", outcome: "completed", cloud_snapshot: expectedSnap });
      expect(sanitizeProductAnalyticsProperties("ade_feature_used", p as never)).toEqual(p);
    }
  });
});

describe("captureFeatureUsedAnalytics", () => {
  it("records one coarse voice start per chat session without preference or transcript data", () => {
    const { analytics, captured } = recorder();
    captureFeatureUsedAnalytics({
      analytics,
      surface: "desktop",
      feature: "chat",
      action: "voice_conversation_started",
      outcome: "completed",
      provider: "anthropic",
      sessionId: "chat-session-private",
    });

    expect(captured).toHaveLength(1);
    expect(captured[0]).toMatchObject({
      event: "ade_feature_used",
      surface: "desktop",
      sessionId: "chat-session-private",
      dedupeKey: "feature:chat:voice_conversation_started:completed:claude:chat-session-private",
      minimumIntervalMs: 60 * 60_000,
      properties: {
        feature: "chat",
        action: "voice_conversation_started",
        outcome: "completed",
        provider: "claude",
      },
    });
    const properties = (captured[0] as { properties: Record<string, unknown> }).properties;
    expect(sanitizeProductAnalyticsProperties("ade_feature_used", properties as never)).toEqual(properties);
    expect(JSON.stringify(properties)).not.toContain("chat-session-private");
  });
});

describe("captureSessionImportAnalytics", () => {
  it("records an account switch with only the provider family, and the allowlist keeps it", () => {
    const { analytics, captured } = recorder();
    captureChatAccountSwitchedAnalytics({ analytics, surface: "api", provider: "codex" });
    expect(captured).toHaveLength(1);
    expect(captured[0]).toMatchObject({
      event: "ade_feature_used",
      dedupeKey: "feature:chat:account_switched:completed:codex",
      properties: { feature: "chat", action: "account_switched", outcome: "completed", provider: "codex" },
    });
    const properties = (captured[0] as { properties: Record<string, unknown> }).properties;
    expect(sanitizeProductAnalyticsProperties("ade_feature_used", properties as never)).toEqual(properties);
  });

  it("records how an external session came in, with only closed values that survive the allowlist", () => {
    const { analytics, captured } = recorder();
    captureSessionImportAnalytics({ analytics, surface: "desktop", target: "chat", mode: "resume", outcome: "completed", provider: "claude" });
    captureSessionImportAnalytics({ analytics, surface: "api", target: "cli", mode: "fork", outcome: "failed", provider: "copilot" });
    expect(captured).toHaveLength(2);
    expect(captured[0]).toMatchObject({
      event: "ade_feature_used",
      surface: "desktop",
      dedupeKey: "feature:work:session_continue_chat:completed:claude",
      properties: { feature: "work", action: "session_continue_chat", outcome: "completed", provider: "claude" },
    });
    // An ACP provider has no family of its own: it is reported as "other".
    expect(captured[1]).toMatchObject({
      properties: { feature: "work", action: "session_copy_cli", outcome: "failed", provider: "other" },
    });
    for (const entry of captured) {
      const properties = (entry as { properties: Record<string, unknown> }).properties;
      expect(sanitizeProductAnalyticsProperties("ade_feature_used", properties as never)).toEqual(properties);
    }
  });
});

describe("webhook, secret-card, provider CLI update, and custom notification analytics", () => {
  it.each([
    ["webhook URL", (analytics: FeatureAnalytics) => captureWebhookUrlCreatedAnalytics({ analytics, surface: "desktop" }), "automations", "webhook_url_created", "completed"],
    ["automation moved to another computer", (analytics: FeatureAnalytics) => captureAutomationRunOnChangedAnalytics({ analytics, surface: "api" }), "automations", "run_on_changed", "completed"],
    ["safe automation test", (analytics: FeatureAnalytics) => captureAutomationTestAnalytics({ analytics, surface: "desktop", mode: "safe", outcome: "completed" }), "automations", "safe_test_started", "completed"],
    ["live automation test failed to start", (analytics: FeatureAnalytics) => captureAutomationTestAnalytics({ analytics, surface: "api", mode: "live", outcome: "failed" }), "automations", "live_test_started", "failed"],
    ["secret saved", (analytics: FeatureAnalytics) => captureSecretRequestedAnalytics({ analytics, surface: "api", outcome: "completed" }), "chat", "secret_requested", "completed"],
    ["secret kept", (analytics: FeatureAnalytics) => captureSecretRequestedAnalytics({ analytics, surface: "api", outcome: "kept" }), "chat", "secret_requested", "kept"],
    ["secret declined", (analytics: FeatureAnalytics) => captureSecretRequestedAnalytics({ analytics, surface: "api", outcome: "cancelled" }), "chat", "secret_requested", "cancelled"],
    ["connect card connected", (analytics: FeatureAnalytics) => captureAgentCardAnalytics({ analytics, surface: "api", card: "connect", outcome: "completed" }), "chat", "connect_requested", "completed"],
    ["MCP server card declined", (analytics: FeatureAnalytics) => captureAgentCardAnalytics({ analytics, surface: "api", card: "mcp_server", outcome: "cancelled" }), "chat", "mcp_server_requested", "cancelled"],
    ["MCP server removal card removed", (analytics: FeatureAnalytics) => captureAgentCardAnalytics({ analytics, surface: "api", card: "mcp_server_remove", outcome: "completed" }), "chat", "mcp_server_remove_requested", "completed"],
    ["computer removal card kept", (analytics: FeatureAnalytics) => captureAgentCardAnalytics({ analytics, surface: "api", card: "machine_removal", outcome: "cancelled" }), "chat", "machine_removal_requested", "cancelled"],
    ["custom notification sent", (analytics: FeatureAnalytics) => captureNotificationSentAnalytics({ analytics, surface: "api", outcome: "completed" }), "attention", "notification_sent", "completed"],
    ["custom notification over the hourly cap", (analytics: FeatureAnalytics) => captureNotificationSentAnalytics({ analytics, surface: "api", outcome: "skipped_budget" }), "attention", "notification_sent", "skipped_budget"],
    ["custom notification failed", (analytics: FeatureAnalytics) => captureNotificationSentAnalytics({ analytics, surface: "api", outcome: "failed" }), "attention", "notification_sent", "failed"],
    ["MCP account created", (analytics: FeatureAnalytics) => captureFeatureUsedAnalytics({ analytics, surface: "desktop", feature: "mcp_servers", action: "account_created", outcome: "completed" }), "mcp_servers", "account_created", "completed"],
    ["MCP access changed", (analytics: FeatureAnalytics) => captureFeatureUsedAnalytics({ analytics, surface: "desktop", feature: "mcp_servers", action: "run_on_changed", outcome: "completed" }), "mcp_servers", "run_on_changed", "completed"],
    ["MCP server signed in", (analytics: FeatureAnalytics) => captureMcpServerSignInAnalytics({ analytics, surface: "desktop", outcome: "completed" }), "mcp_servers", "sign_in", "completed"],
    ["MCP server sign-in cancelled", (analytics: FeatureAnalytics) => captureMcpServerSignInAnalytics({ analytics, surface: "desktop", outcome: "cancelled" }), "mcp_servers", "sign_in", "cancelled"],
    ["Passwords turned on", (analytics: FeatureAnalytics) => capturePasswordsAnalytics({ analytics, surface: "api", action: "passwords_switched", outcome: "enabled" }), "passwords", "passwords_switched", "enabled"],
    ["agent signed up", (analytics: FeatureAnalytics) => capturePasswordsAnalytics({ analytics, surface: "api", action: "agent_signed_up", outcome: "completed" }), "passwords", "agent_signed_up", "completed"],
    ["secrets exec failed", (analytics: FeatureAnalytics) => capturePasswordsAnalytics({ analytics, surface: "api", action: "secrets_exec", outcome: "failed" }), "passwords", "secrets_exec", "failed"],
    ["fallback chain saved", (analytics: FeatureAnalytics) => captureFallbackChainAnalytics({ analytics, surface: "api", action: "fallback_chain_set", outcome: "enabled", provider: "anthropic" }), "chat", "fallback_chain_set", "enabled", "claude"],
    ["fallback chain cleared", (analytics: FeatureAnalytics) => captureFallbackChainAnalytics({ analytics, surface: "api", action: "fallback_chain_set", outcome: "disabled", provider: "codex" }), "chat", "fallback_chain_set", "disabled", "codex"],
    ["chat made a Lead", (analytics: FeatureAnalytics) => captureLeadModeAnalytics({ analytics, surface: "api", outcome: "enabled", provider: "claude" }), "chat", "lead_mode_set", "enabled", "claude"],
    ["turn resumed", (analytics: FeatureAnalytics) => captureTurnResumedAnalytics({ analytics, surface: "api", outcome: "completed", provider: "cursor" }), "chat", "turn_resumed", "completed", "cursor"],
    ["turn resume refused, re-asked", (analytics: FeatureAnalytics) => captureTurnResumedAnalytics({ analytics, surface: "api", outcome: "re_asked", provider: "cursor" }), "chat", "turn_resumed", "re_asked", "cursor"],
    ["quiet turn restarted", (analytics: FeatureAnalytics) => captureTurnRecoveryAnalytics({ analytics, surface: "api", action: "restart_resume", outcome: "completed", provider: "claude" }), "chat", "turn_restarted", "completed", "claude"],
    ["quiet turn restart failed", (analytics: FeatureAnalytics) => captureTurnRecoveryAnalytics({ analytics, surface: "api", action: "restart_resume", outcome: "failed", provider: "codex" }), "chat", "turn_restarted", "failed", "codex"],
    ["quiet turn kept waiting", (analytics: FeatureAnalytics) => captureTurnRecoveryAnalytics({ analytics, surface: "api", action: "wait", outcome: "completed", provider: "cursor" }), "chat", "turn_kept_waiting", "completed", "cursor"],
    ["stalled Codex turn nudged", (analytics: FeatureAnalytics) => captureTurnRecoveryAnalytics({ analytics, surface: "api", action: "nudge", outcome: "completed", provider: "codex" }), "chat", "turn_nudged", "completed", "codex"],
    ["T3 Code import completed", (analytics: FeatureAnalytics) => captureT3ImportAnalytics({ analytics, outcome: "completed", copied: 40 }), "projects", "t3_import", "completed", undefined, { count_bucket: "6_plus" }],
    ["T3 Code import failed", (analytics: FeatureAnalytics) => captureT3ImportAnalytics({ analytics, outcome: "failed", copied: 0 }), "projects", "t3_import", "failed", undefined, { count_bucket: "0" }],
    ["stalled Codex turn retried", (analytics: FeatureAnalytics) => captureTurnRecoveryAnalytics({ analytics, surface: "api", action: "retry_same_runtime", outcome: "completed", provider: "codex" }), "chat", "turn_retried", "completed", "codex"],
    ["lost Copilot chat continued with a recap", (analytics: FeatureAnalytics) => captureCopilotSessionRecoveryAnalytics({ analytics, surface: "api", outcome: "continued" }), "chat", "copilot_session_recovery", "continued"],
    ["lost Copilot chat started fresh", (analytics: FeatureAnalytics) => captureCopilotSessionRecoveryAnalytics({ analytics, surface: "api", outcome: "refreshed" }), "chat", "copilot_session_recovery", "refreshed"],
    ["lost Copilot chat cancelled", (analytics: FeatureAnalytics) => captureCopilotSessionRecoveryAnalytics({ analytics, surface: "api", outcome: "cancelled" }), "chat", "copilot_session_recovery", "cancelled"],
  ] as const)("%s survives the allowlist with only closed values", (_label, capture, feature, action, outcome, provider?: string, extra?: Record<string, string>) => {
    const { analytics, captured } = recorder();
    capture(analytics);
    expect(captured).toHaveLength(1);
    const properties = (captured[0] as { properties: Record<string, unknown> }).properties;
    expect(properties).toEqual({ feature, action, outcome, ...(provider ? { provider } : {}), ...extra });
    expect(sanitizeProductAnalyticsProperties("ade_feature_used", properties as never)).toEqual(properties);
  });
});

describe("reportGithubAuthMethodSnapshot", () => {
  afterEach(() => {
    resetGithubAuthTelemetryForTests();
  });

  it("emits once per resolved tuple, dedupes repeats, re-emits on field changes, and enforces closed policy boundaries", () => {
    const { analytics, captured } = recorder();
    expect(reportGithubAuthMethodSnapshot(analytics, {
      authMethod: "gh",
      writeMethod: "gh",
      ghExpiring: true,
      connectMode: "app_or_token",
    })).toBe(true);
    // Identical poll is deduplicated in-process (zero polling spam).
    expect(reportGithubAuthMethodSnapshot(analytics, {
      authMethod: "gh",
      writeMethod: "gh",
      ghExpiring: "true",
      connectMode: "default",
    })).toBe(false);
    // Any field change emits a fresh snapshot.
    expect(reportGithubAuthMethodSnapshot(analytics, {
      authMethod: "account_app",
      writeMethod: "account_app",
      ghExpiring: null,
      connectMode: "cli_only",
    })).toBe(true);
    expect(captured).toHaveLength(2);
    expect(captured[0]).toMatchObject({
      event: "ade_github_auth_resolved",
      surface: "api",
      properties: {
        auth_method: "gh",
        write_method: "gh",
        gh_expiring: "true",
        connect_mode: "default",
      },
    });
    expect(captured[1]).toMatchObject({
      event: "ade_github_auth_resolved",
      properties: {
        auth_method: "account_app",
        write_method: "account_app",
        gh_expiring: "unknown",
        connect_mode: "cli_only",
      },
    });
    for (const entry of captured) {
      const properties = (entry as { properties: Record<string, unknown> }).properties;
      expect(sanitizeProductAnalyticsProperties("ade_github_auth_resolved", properties as never)).toEqual(properties);
    }
    expect(INTERNAL_ONLY_EVENTS.has("ade_github_auth_resolved")).toBe(true);
    expect(productAnalyticsEventContext("ade_github_auth_resolved", "api", null).interactive).toBe(false);
    // connect_mode allowlists stay isolated between ade_github_auth_resolved and ade_feature_used.
    expect(sanitizeProductAnalyticsProperties("ade_github_auth_resolved", {
      auth_method: "ghp_secret_token",
      write_method: "app",
      gh_expiring: "maybe",
      connect_mode: "install_and_auth",
    })).toEqual({});
    expect(sanitizeProductAnalyticsProperties("ade_feature_used", {
      feature: "onboarding",
      action: "free_plan_github_connect",
      connect_mode: "cli_only",
    })).toEqual({
      feature: "onboarding",
      action: "free_plan_github_connect",
    });
  });
});

describe("bannerAnalytics", () => {
  afterEach(() => {
    resetAppBannerAnalyticsForTests();
    vi.unstubAllGlobals();
  });

  it("sanitizes banner ids, dedupes shown per banner_id per session, and passes the policy allowlist", () => {
    const captured: Array<Record<string, unknown>> = [];
    vi.stubGlobal("window", {
      ade: {
        analytics: {
          capture: vi.fn((payload: Record<string, unknown>) => {
            captured.push(payload);
            return Promise.resolve({ accepted: true, reason: "accepted" });
          }),
        },
      },
    });

    expect(sanitizeAppBannerId("github-app-account")).toBe("github-app-account");
    expect(sanitizeAppBannerId("project-move-old-copy:secret-move-42")).toBe("project-move-old-copy");
    expect(sanitizeAppBannerId("github-cli:/Users/alice/private-repo")).toBe("other");

    expect(trackAppBannerShown({ id: "github-cli", tone: "warning" })).toBe(true);
    expect(trackAppBannerShown({ id: "github-cli", tone: "warning" })).toBe(false);
    expect(trackAppBannerClicked({ id: "github-cli", tone: "warning" })).toBe(true);
    expect(trackAppBannerDismissed({ id: "github-app-repo:org/private", tone: "info" })).toBe(true);

    expect(captured).toHaveLength(3);
    expect(captured[0]).toMatchObject({
      event: "ade_feature_used",
      properties: {
        feature: "app_banner",
        action: "banner_shown",
        outcome: "shown",
        mode: "automatic",
        source: "renderer_route",
        banner_id: "github-cli",
        banner_action: "shown",
        banner_tone: "warning",
      },
    });
    expect(captured[1]).toMatchObject({
      event: "ade_feature_used",
      properties: {
        feature: "app_banner",
        action: "banner_clicked",
        outcome: "completed",
        mode: "manual",
        banner_id: "github-cli",
        banner_action: "clicked",
        banner_tone: "warning",
      },
    });
    expect(captured[2]).toMatchObject({
      event: "ade_feature_used",
      properties: {
        feature: "app_banner",
        action: "banner_dismissed",
        outcome: "dismissed",
        mode: "manual",
        banner_id: "other",
        banner_action: "dismissed",
        banner_tone: "info",
      },
    });
    expect(JSON.stringify(captured)).not.toContain("org/private");
    for (const entry of captured) {
      const properties = (entry as { properties: Record<string, unknown> }).properties;
      expect(sanitizeProductAnalyticsProperties("ade_feature_used", properties as never)).toEqual(properties);
    }
    expect(productAnalyticsEventContext("ade_feature_used", "desktop", captured[0].properties as Record<string, unknown>).interactive).toBe(false);
    expect(productAnalyticsEventContext("ade_feature_used", "desktop", captured[1].properties as Record<string, unknown>).interactive).toBe(true);
    expect(productAnalyticsEventContext("ade_feature_used", "desktop", captured[2].properties as Record<string, unknown>).interactive).toBe(true);
  });
});
