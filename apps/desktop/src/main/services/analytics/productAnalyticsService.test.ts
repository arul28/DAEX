import { createSurveyService, SURVEY_GLOBAL_COOLDOWN_MS } from "./surveyService";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { ReleaseChannel } from "../../../shared/packageChannel";
import type { AdeDb } from "../state/kvDb";
import { openFreshKvDb } from "../../../test/freshKvDb";
import { recordUsageInteraction } from "../usage/usageStatsStore";
import { parseProductAnalyticsCapture } from "../../../shared/types/productAnalytics";
import { createExceptionAnalyticsMirror } from "./exceptionProductAnalytics";
import { connectCuaAnalytics, flushCuaAnalytics, recordCuaReplay, resetCuaAnalyticsForTesting } from "./cuaProductAnalytics";
import { createSentryEventHooks, setSentryEventMirror } from "../../../shared/sentry/eventFilter";
import {
  createProductAnalyticsService,
  type ProductAnalyticsClient,
  type ProductAnalyticsService,
} from "./productAnalyticsService";
import { createUsageProductAnalyticsExporter } from "./usageProductAnalyticsExporter";

function makeHarness(options: {
  token?: string;
  dailyBudget?: number;
  now?: () => number;
  root?: string;
  messages?: Array<Record<string, unknown>>;
  appVersion?: string;
  runtimeMode?: string;
  releaseChannel?: ReleaseChannel;
  captureClientMessage?: ProductAnalyticsClient["capture"];
  flush?: () => Promise<void>;
  machineId?: () => string | null | undefined;
} = {}) {
  const root = options.root ?? fs.mkdtempSync(path.join(os.tmpdir(), "ade-product-analytics-"));
  const messages = options.messages ?? [];
  let flushes = 0;
  let shutdowns = 0;
  const shutdownArgs: Array<[number | undefined, { flush?: boolean } | undefined]> = [];
  const client: ProductAnalyticsClient = {
    capture: options.captureClientMessage ?? ((message) => messages.push(message)),
    flush: async () => {
      flushes += 1;
      await options.flush?.();
    },
    shutdown: async (timeoutMs, shutdownOptions) => {
      shutdowns += 1;
      shutdownArgs.push([timeoutMs, shutdownOptions]);
    },
  };
  const service = createProductAnalyticsService({
    stateFilePath: path.join(root, "analytics.json"),
    logger: { debug: vi.fn(), warn: vi.fn() } as never,
    appVersion: options.appVersion ?? "1.2.3",
    runtimeMode: options.runtimeMode ?? "test_harness",
    releaseChannel: options.releaseChannel,
    projectToken: options.token ?? "phc_test_project_token",
    dailyBudget: options.dailyBudget,
    now: options.now,
    makeClient: () => client,
    machineId: options.machineId,
  });
  return {
    root,
    service,
    messages,
    get flushes() { return flushes; },
    get shutdowns() { return shutdowns; },
    shutdownArgs,
  };
}

describe("productAnalyticsService", () => {
  beforeEach(() => {
    vi.stubEnv("VITEST", "false");
    vi.stubEnv("NODE_ENV", "development");
    vi.stubEnv("ADE_DISABLE_PRODUCT_ANALYTICS", "0");
    vi.stubEnv("ADE_ENABLE_PRODUCT_ANALYTICS_IN_DEVELOPMENT", "1");
    // GitHub Actions sets these. The suite turns the test gate off on purpose
    // so it can watch a send; it still has to clear the CI gate.
    vi.stubEnv("CI", "");
    vi.stubEnv("GITHUB_ACTIONS", "");
    vi.stubEnv("ADE_TEMPLATE_CHECK", "");
    vi.stubEnv("ADE_DEV_BRAIN", "");
  });

  afterEach(() => {
    vi.unstubAllEnvs();
  });

  it("enforces privacy boundaries for properties, identifiers, actions, and insert ids", () => {
    expect(parseProductAnalyticsCapture(null, "desktop")).toEqual({ ok: false, reason: "invalid_event" });
    expect(parseProductAnalyticsCapture({ event: "unknown" }, "desktop")).toEqual({
      ok: false,
      reason: "invalid_event",
    });
    expect(parseProductAnalyticsCapture({ event: "ade_app_opened", surface: "unknown" })).toEqual({
      ok: false,
      reason: "invalid_surface",
    });
    // Older clients still name the command line `tui`.
    expect(parseProductAnalyticsCapture({ event: "ade_app_opened", surface: "tui" })).toMatchObject({
      ok: true,
      value: { surface: "cli" },
    });
    // This case is a non-development send. The suite's default `NODE_ENV` is
    // development, and that now marks the event internal.
    vi.stubEnv("NODE_ENV", "production");
    const harness = makeHarness();
    const result = harness.service.capture({
      event: "ade_feature_used",
      surface: "desktop",
      projectId: "/Users/alice/secret-project",
      sessionId: "chat-private-id",
      clientEventId: "11111111-1111-4111-8111-111111111111",
      properties: {
        feature: "Work",
        action: "work.startCliSession",
        outcome: "success",
        prompt: "never send this",
        path: "/Users/alice/secret.ts",
      },
    });

    expect(result).toEqual({ accepted: true, reason: "accepted" });
    expect(harness.messages).toHaveLength(1);
    const message = harness.messages[0] as { distinctId: string; uuid: string; properties: Record<string, unknown> };
    expect(message.distinctId).toMatch(/^ade_[0-9a-f]{32}$/);
    expect(message.uuid).toBe("11111111-1111-4111-8111-111111111111");
    expect(message.properties).toMatchObject({
      surface: "desktop",
      client: "desktop",
      interactive: true,
      is_internal: false,
      feature: "work",
      action: "work.startCliSession",
      outcome: "success",
      app_version: "1.2.3",
      runtime_mode: "test_harness",
      $process_person_profile: false,
      $geoip_disable: true,
    });
    expect(message.properties.project_id).toMatch(/^[0-9a-f]{24}$/);
    expect(message.properties.session_id).toMatch(/^[0-9a-f]{24}$/);
    expect(message.properties).not.toHaveProperty("prompt");
    expect(message.properties).not.toHaveProperty("path");
    expect(JSON.stringify(message)).not.toContain("secret-project");
    expect(fs.readFileSync(path.join(harness.root, "analytics.json"), "utf8")).not.toContain("secret-project");

    expect(harness.service.capture({
      event: "ade_feature_used",
      surface: "api",
      clientEventId: "11111111-2222-1333-8444-555555555555",
      properties: { feature: "chat", action: "chat.send", outcome: "success" },
    })).toEqual({ accepted: true, reason: "accepted" });
    const regenerated = harness.messages[1] as { uuid: string };
    expect(regenerated.uuid).not.toBe("11111111-2222-1333-8444-555555555555");
    expect(regenerated.uuid).toMatch(/^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/);
    expect(harness.service.capture({
      event: "ade_feature_used",
      surface: "desktop",
      properties: {
        feature: "attention",
        action: "header_opened",
        outcome: "opened",
        source: "renderer_route",
        machine_name: "Private MacBook",
      },
    })).toEqual({ accepted: true, reason: "accepted" });
    expect(harness.messages[2]?.properties).toMatchObject({
      feature: "attention",
      action: "header_opened",
      outcome: "opened",
      source: "renderer_route",
    });
    expect(harness.messages[2]?.properties).not.toHaveProperty("machine_name");
    fs.rmSync(harness.root, { recursive: true, force: true });
  });

  it("reports a failed brain action as a domain and a code, never as a message", () => {
    const harness = makeHarness();

    // What the local-runtime callAction error path has in scope: the domain the
    // renderer asked for, the structured code the brain attached, and the raw
    // message — which is the one thing that must not cross the boundary.
    expect(harness.service.captureInternal({
      event: "ade_brain_action_failed",
      surface: "desktop",
      properties: {
        action_domain: "lane",
        error_code: "storage_read_failed",
        message: "storage_read_failed: could not read /Users/alice/secret-project/.ade/ade.db",
        error_message: "EACCES: permission denied, open '/Users/alice/secret-project/.ade/ade.db'",
        root_path: "/Users/alice/secret-project",
        action: "lanes.create",
      },
      dedupeKey: "brain-action-failed:lane:storage_read_failed",
      minimumIntervalMs: 60 * 60 * 1_000,
    })).toEqual({ accepted: true, reason: "accepted" });

    expect(harness.messages).toHaveLength(1);
    expect(harness.messages[0]?.properties).toMatchObject({
      action_domain: "lane",
      error_code: "storage_read_failed",
    });
    for (const forbidden of ["message", "error_message", "root_path", "action"]) {
      expect(harness.messages[0]?.properties).not.toHaveProperty(forbidden);
    }
    expect(JSON.stringify(harness.messages)).not.toContain("secret-project");
    expect(JSON.stringify(harness.messages)).not.toContain("alice");

    // The loop that produced no telemetry last time: the same failure, again and
    // again. One accepted event per domain+code per hour, not thousands.
    for (let attempt = 0; attempt < 50; attempt += 1) {
      expect(harness.service.captureInternal({
        event: "ade_brain_action_failed",
        surface: "desktop",
        properties: { action_domain: "lane", error_code: "storage_read_failed" },
        dedupeKey: "brain-action-failed:lane:storage_read_failed",
        minimumIntervalMs: 60 * 60 * 1_000,
      })).toEqual({ accepted: false, reason: "duplicate" });
    }
    expect(harness.messages).toHaveLength(1);

    // A different code inside the same hour is a different fact and still lands.
    expect(harness.service.captureInternal({
      event: "ade_brain_action_failed",
      surface: "desktop",
      properties: { action_domain: "lane", error_code: "ipc_timeout" },
      dedupeKey: "brain-action-failed:lane:ipc_timeout",
      minimumIntervalMs: 60 * 60 * 1_000,
    })).toEqual({ accepted: true, reason: "accepted" });
    expect(harness.messages[1]?.properties).toMatchObject({
      action_domain: "lane",
      error_code: "ipc_timeout",
    });
    fs.rmSync(harness.root, { recursive: true, force: true });
  });

  it("drops a brain-action domain or code that is not a closed value", () => {
    // Each of these is an accepted event with a stripped property, and the
    // event's per-minute ceiling is 3 — so the clock advances past the window
    // between captures rather than the test asserting on a rate-limited drop.
    let clock = Date.parse("2026-08-18T12:00:00.000Z");
    const harness = makeHarness({ now: () => clock });
    const capture = (properties: Record<string, string>, dedupeKey: string) => {
      clock += 61_000;
      expect(harness.service.captureInternal({
        event: "ade_brain_action_failed",
        surface: "desktop",
        properties,
        dedupeKey,
      })).toEqual({ accepted: true, reason: "accepted" });
      return harness.messages.at(-1)?.properties as Record<string, unknown>;
    };

    // A domain outside the registry's closed list is dropped, not widened.
    expect(capture({ action_domain: "/Users/alice/secret", error_code: "not_found" }, "d1"))
      .not.toHaveProperty("action_domain");

    // The one registry domain that is not a plain identifier still survives, so
    // the allowlist is a real mirror of the registry and not a rounded-off copy.
    expect(capture({ action_domain: "external-sessions", error_code: "not_found" }, "d2"))
      .toMatchObject({ action_domain: "external-sessions" });

    // An error "code" that is really a sentence, a path, a URL, or an address
    // fails the identifier shape and never reaches PostHog. Each of these is
    // something `parseCodedErrorMessage` could conceivably hand back if the
    // caller stopped extracting the code and passed the message instead.
    // A hyphenated code is real (`cto-identity-invalid`) and must survive.
    expect(capture({ action_domain: "chat", error_code: "cto-identity-invalid" }, "d3"))
      .toMatchObject({ error_code: "cto-identity-invalid" });

    for (const [index, leaked] of [
      "could not open the project data store",
      "/Users/alice/secret-project/.ade/ade.db",
      "https://directory.example.test/account/machines",
      "ada@example.com",
      "alice-macbook.local",
    ].entries()) {
      expect(capture({ action_domain: "file", error_code: leaked }, `leak-${index}`))
        .not.toHaveProperty("error_code");
    }

    // `brain_frame` is the brain's own `function:line`, kept as written (case
    // and all); a frame that carries a path, a file name or a sentence is dropped.
    expect(capture({ action_domain: "diff", error_code: "rpc_tool_failed", brain_frame: "Object.getChanges:470" }, "f1"))
      .toMatchObject({ brain_frame: "Object.getChanges:470" });
    expect(capture({ action_domain: "diff", error_code: "rpc_tool_failed", brain_frame: "<anonymous>:88" }, "f2"))
      .toMatchObject({ brain_frame: "<anonymous>:88" });
    for (const [index, leaked] of [
      "/Users/alice/secret-project/src/index.ts:12",
      "getChanges (/Users/alice/secret-project/app.js:12:3)",
      "C:\\Users\\alice\\app.js:12",
      "could not read the file:12",
      "getChanges",
    ].entries()) {
      expect(capture({ action_domain: "diff", error_code: "rpc_tool_failed", brain_frame: leaked }, `frame-${index}`))
        .not.toHaveProperty("brain_frame");
    }
    expect(JSON.stringify(harness.messages)).not.toContain("alice");
    expect(JSON.stringify(harness.messages)).not.toContain("example.com");

    // Onboarding feature events accept closed failure reasons & coded errors,
    // strip arbitrary free text, and keep `ade_update_install_aborted` reasons isolated.
    clock += 61_000;
    expect(harness.service.capture({
      event: "ade_feature_used",
      surface: "desktop",
      properties: {
        feature: "onboarding",
        action: "provider_setup",
        provider: "claude",
        outcome: "failed",
        reason: "auth",
        error_code: "provider_sign_in_failed",
      },
    })).toEqual({ accepted: true, reason: "accepted" });
    expect(harness.messages.at(-1)?.properties).toMatchObject({
      feature: "onboarding",
      action: "provider_setup",
      outcome: "failed",
      reason: "auth",
      error_code: "provider_sign_in_failed",
    });

    clock += 61_000;
    expect(harness.service.capture({
      event: "ade_feature_used",
      surface: "desktop",
      properties: {
        feature: "onboarding",
        action: "provider_setup",
        outcome: "failed",
        reason: "/Users/alice/secret prompt",
        error_code: "secret api key leaked",
      },
    })).toEqual({ accepted: true, reason: "accepted" });
    const strippedFeature = harness.messages.at(-1)?.properties as Record<string, unknown>;
    expect(strippedFeature).not.toHaveProperty("reason");
    expect(strippedFeature).not.toHaveProperty("error_code");

    clock += 61_000;
    expect(harness.service.captureInternal({
      event: "ade_update_install_aborted",
      surface: "desktop",
      properties: { reason: "auth" },
    })).toEqual({ accepted: true, reason: "accepted" });
    expect(harness.messages.at(-1)?.properties).not.toHaveProperty("reason");

    fs.rmSync(harness.root, { recursive: true, force: true });
  });

  it("does not forward arbitrary build-controlled version text", () => {
    const harness = makeHarness({ appVersion: "../../private/project\nsecret" });
    expect(harness.service.capture({
      event: "ade_app_opened",
      surface: "api",
    })).toEqual({ accepted: true, reason: "accepted" });
    const message = harness.messages[0] as { properties: Record<string, unknown> };
    expect(message.properties.app_version).toBe("unknown");
    expect(JSON.stringify(message)).not.toContain("private/project");
    fs.rmSync(harness.root, { recursive: true, force: true });
  });

  it("rejects oversized action and error text before normalization", () => {
    const harness = makeHarness();
    const oversized = "timeout".repeat(50_000);
    expect(harness.service.capture({
      event: "ade_error",
      surface: "api",
      properties: {
        feature: "work",
        action: oversized,
        error_kind: oversized,
      },
    })).toEqual({ accepted: true, reason: "accepted" });
    const message = harness.messages[0] as { properties: Record<string, unknown> };
    expect(message.properties).not.toHaveProperty("action");
    expect(message.properties).not.toHaveProperty("error_kind");
    fs.rmSync(harness.root, { recursive: true, force: true });
  });

  it("keeps marketing traffic structurally outside canonical product events", () => {
    const harness = makeHarness();
    expect(harness.service.capture({
      event: "ade_screen_viewed",
      surface: "web",
      properties: { screen: "work", route_kind: "marketing" },
    })).toEqual({ accepted: true, reason: "accepted" });
    const message = harness.messages[0] as { properties: Record<string, unknown> };
    expect(message.properties).not.toHaveProperty("route_kind");
    fs.rmSync(harness.root, { recursive: true, force: true });
  });

  it("shares restart-safe quotas and dedupe state across processes", () => {
    let nowMs = Date.parse("2026-07-13T12:00:00.000Z");
    const first = makeHarness({ dailyBudget: 25, now: () => nowMs });
    const second = makeHarness({
      root: first.root,
      messages: first.messages,
      dailyBudget: 25,
      now: () => nowMs,
    });
    const event = {
      event: "ade_feature_used" as const,
      surface: "api" as const,
      properties: { feature: "work", action: "chat.create" },
    };

    expect(first.service.capture({ ...event, dedupeKey: "shared-secret-key" }).accepted).toBe(true);
    expect(second.service.capture({ ...event, dedupeKey: "shared-secret-key" })).toEqual({
      accepted: false,
      reason: "duplicate",
    });
    for (let index = 0; index < 24; index += 1) {
      nowMs += 61_000;
      const service = index % 2 === 0 ? first.service : second.service;
      expect(service.capture({ ...event, dedupeKey: `event:${index}` }).accepted).toBe(true);
    }
    nowMs += 61_000;
    expect(second.service.capture({ ...event, dedupeKey: "over-budget" })).toEqual({
      accepted: false,
      reason: "daily_budget",
    });
    expect(first.messages).toHaveLength(25);
    expect(fs.readFileSync(path.join(first.root, "analytics.json"), "utf8")).not.toContain("shared-secret-key");
    fs.rmSync(first.root, { recursive: true, force: true });
  });

  it("deduplicates noisy UI events and enforces a hard daily ceiling", () => {
    let nowMs = Date.parse("2026-07-13T12:00:00.000Z");
    const harness = makeHarness({ dailyBudget: 25, now: () => nowMs });
    const input = {
      event: "ade_screen_viewed" as const,
      surface: "cli" as const,
      dedupeKey: "cli:details_help",
      minimumIntervalMs: 60_000,
      properties: { screen: "details_help" },
    };

    expect(harness.service.capture(input).accepted).toBe(true);
    expect(harness.service.capture(input)).toEqual({ accepted: false, reason: "duplicate" });
    nowMs += 61_000;
    expect(harness.service.capture(input).accepted).toBe(true);

    for (let index = 0; index < 23; index += 1) {
      nowMs += 61_000;
      expect(harness.service.capture({ ...input, dedupeKey: `screen:${index}` }).accepted).toBe(true);
    }
    nowMs += 61_000;
    expect(harness.service.capture({ ...input, dedupeKey: "over-budget" })).toEqual({
      accepted: false,
      reason: "daily_budget",
    });
    expect(harness.messages).toHaveLength(25);
    // A key step still gets through a day that routine events filled.
    expect(harness.service.capture({
      event: "ade_feature_used",
      surface: "desktop",
      properties: { feature: "home", action: "home_prompt_sent", outcome: "dest_cloud" },
    }).accepted).toBe(true);
    fs.rmSync(harness.root, { recursive: true, force: true });
  });

  it("is inert without configuration and honors the persisted opt-out", () => {
    const unconfigured = makeHarness({ token: "" });
    expect(unconfigured.service.capture({ event: "ade_app_opened", surface: "desktop" })).toEqual({
      accepted: false,
      reason: "not_configured",
    });
    expect(unconfigured.messages).toHaveLength(0);
    expect(fs.existsSync(path.join(unconfigured.root, "analytics.json"))).toBe(false);

    const configured = makeHarness();
    expect(configured.service.setEnabled(false).effective).toBe(false);
    expect(configured.service.capture({ event: "ade_app_opened", surface: "desktop" })).toEqual({
      accepted: false,
      reason: "disabled",
    });
    expect(configured.messages).toHaveLength(0);
    expect(JSON.parse(fs.readFileSync(path.join(configured.root, "analytics.json"), "utf8"))).toMatchObject({
      version: 2,
      enabled: false,
    });
    const unconfiguredRestart = makeHarness({ root: configured.root, token: "" });
    expect(unconfiguredRestart.service.getStatus()).toMatchObject({
      configured: false,
      enabled: false,
      effective: false,
    });
    fs.rmSync(unconfigured.root, { recursive: true, force: true });
    fs.rmSync(configured.root, { recursive: true, force: true });
  });

  it("drops queued transport work immediately when the user opts out", () => {
    const harness = makeHarness();
    expect(harness.service.capture({ event: "ade_app_opened", surface: "desktop" }).accepted).toBe(true);

    expect(harness.service.setEnabled(false).effective).toBe(false);
    expect(harness.shutdownArgs).toEqual([[1_500, { flush: false }]]);
    fs.rmSync(harness.root, { recursive: true, force: true });
  });

  it("checks saved consent during contention without exporting or adopting a copied identity", async () => {
    const original = makeHarness({ machineId: () => "aaaaaaaaaaaaaaaa" });
    const copy = makeHarness({ root: original.root, machineId: () => "bbbbbbbbbbbbbbbb" });
    const file = path.join(original.root, "analytics.json");
    const lock = `${file}.lock`;
    try {
      fs.mkdirSync(lock);
      expect(copy.service.getStatus()).toMatchObject({ enabled: false, effective: false });
      expect(fs.existsSync(file)).toBe(false);
      fs.rmdirSync(lock);
      const originalId = original.service.getDistinctId();
      expect(originalId).toMatch(/^ade_/);
      const saved = fs.readFileSync(file, "utf8");

      fs.mkdirSync(lock);
      expect(copy.service.getStatus()).toMatchObject({ enabled: true, effective: true });
      let busyWhenEnabled = false;
      expect(copy.service.getDistinctId(() => { busyWhenEnabled = true; })).toBeNull();
      expect(busyWhenEnabled).toBe(true);
      expect(copy.service.getInstalledAtMs()).toBeNull();
      expect(copy.service.getExportConsentSince()).toBeNull();
      expect(fs.readFileSync(file, "utf8")).toBe(saved);
      fs.rmdirSync(lock);

      const adoptedId = copy.service.getDistinctId();
      expect(adoptedId).toMatch(/^ade_/);
      expect(adoptedId).not.toBe(originalId);
      expect(copy.service.getExportConsentSince()).not.toBeNull();

      // A saved opt-out also wins without a separate marker, even with a warm cache.
      const adopted = JSON.parse(fs.readFileSync(file, "utf8"));
      fs.writeFileSync(file, JSON.stringify({ ...adopted, enabled: false, enabledSinceMs: null }));
      fs.mkdirSync(lock);
      expect(copy.service.getStatus()).toMatchObject({ enabled: false, effective: false });
      let busyWhenDisabled = false;
      expect(copy.service.getDistinctId(() => { busyWhenDisabled = true; })).toBeNull();
      expect(busyWhenDisabled).toBe(false);
    } finally {
      await copy.service.shutdown();
      await original.service.shutdown();
      fs.rmSync(original.root, { recursive: true, force: true });
    }
  });

  it("defers computer-use rollups while locked and checks consent again on retry", async () => {
    let nowMs = Date.now();
    const { root, service, messages } = makeHarness({ now: () => nowMs });
    const lock = path.join(root, "analytics.json.lock");
    const inspect = vi.spyOn(fs, "lstatSync");
    connectCuaAnalytics(service, "api");
    try {
      // The writer has acquired the directory but has not created state yet.
      fs.mkdirSync(lock);
      recordCuaReplay({ surface: "browser", outcome: "hit" });
      // The first lock disappears, then a new writer wins the retry.
      inspect.mockImplementationOnce(() => { throw Object.assign(new Error(), { code: "ENOENT" }); });
      flushCuaAnalytics();
      expect(messages).toHaveLength(0);
      expect(fs.existsSync(path.join(root, "analytics.json"))).toBe(false);
      fs.rmdirSync(lock);
      flushCuaAnalytics();
      expect(messages).toMatchObject([{ event: "cua_replay", properties: { call_count: 1 } }]);

      fs.mkdirSync(lock);
      recordCuaReplay({ surface: "browser", outcome: "miss" });
      flushCuaAnalytics();
      expect(messages).toHaveLength(1);
      fs.rmdirSync(lock);
      expect(service.setEnabled(false).effective).toBe(false);
      // A later opt-in cannot authorize the window retained before withdrawal.
      nowMs = Date.now() + 1_000;
      expect(service.setEnabled(true).effective).toBe(true);
      flushCuaAnalytics();
      expect(messages).toHaveLength(1);
    } finally {
      inspect.mockRestore();
      resetCuaAnalyticsForTesting();
      await service.shutdown();
      fs.rmSync(root, { recursive: true, force: true });
    }
  });

  it("defers the first survey launch and reward offer until the installation can be read", async () => {
    const installed = Date.now() - 20 * 86_400_000;
    let now = installed;
    const { root, service } = makeHarness({ now: () => now });
    const lock = path.join(root, "analytics.json.lock");
    const stateFilePath = path.join(root, "surveys.json");
    const request = vi.fn(async () => null);
    const surveys = createSurveyService({
      analytics: service, stateFilePath, now: () => now, claimReward: async () => null,
      logger: { warn: vi.fn(), debug: vi.fn() },
    });
    surveys.connectAccount({
      status: () => ({ signedIn: true, userId: "a" }), projectRequest: request,
    } as never);
    try {
      expect(service.getInstalledAtMs()).toBe(installed);
      now += 20 * 86_400_000;
      fs.mkdirSync(lock);
      surveys.noteLaunch();
      surveys.noteActive();
      await surveys.getEligibleSurvey();
      expect(fs.existsSync(stateFilePath)).toBe(false);
      fs.rmdirSync(lock);
      surveys.noteActive();
      surveys.noteLaunch();
      expect(JSON.parse(fs.readFileSync(stateFilePath, "utf8"))).toMatchObject({
        firstSeenAtMs: installed, launchCount: 1,
      });
      fs.mkdirSync(lock);
      await surveys.getEligibleSurvey();
      expect(request).not.toHaveBeenCalled();
      fs.rmdirSync(lock);
      expect(service.identifyAccount("previous").accepted).toBe(true);
      await surveys.getEligibleSurvey();
      expect(request).not.toHaveBeenCalled();
      expect(service.resetAccountIdentity()).toBe(true);
      await surveys.getEligibleSurvey();
      expect(request).toHaveBeenCalledTimes(1);
    } finally {
      await service.shutdown();
      fs.rmSync(root, { recursive: true, force: true });
    }
  });

  it.each(["before", "during", "after", "never", "mismatch", "signout"])("retries only for the original account across a claim (identification timing: %s)", async (timing) => {
    const now = Date.now();
    const { root, service } = makeHarness({ now: () => now });
    const lock = path.join(root, "analytics.json.lock");
    const stateFilePath = path.join(root, "surveys.json");
    let userId: string | null = "a";
    let claims = 0;
    let identified = false;
    const claimReward = async () => {
      if (++claims === 1) {
        if (timing === "before") fs.rmdirSync(lock);
        if (timing === "during") identified = service.identifyAccount("a").accepted;
        if (timing === "never") fs.mkdirSync(lock);
        if (timing === "signout") {
          fs.mkdirSync(lock);
          userId = null;
          expect(service.resetAccountIdentity()).toBe(false);
        }
        return null;
      }
      return { status: "granted" as const, hours: 1 };
    };
    const launch = () => {
      const surveys = createSurveyService({
        analytics: service, claimReward, stateFilePath, now: () => now, logger: { warn: vi.fn(), debug: vi.fn() },
      });
      surveys.connectAccount({
        status: () => ({ signedIn: !!userId, userId }),
        projectRequest: async (route: string, body: { eventId?: string }) => {
          if (route.endsWith("/event")) return { accepted: true, eventId: body.eventId };
          return { offerId: "offer", expiresAt: now + 60_000, survey: {
            id: "one", key: "pmf", questions: [{ id: "q", type: "rating", min: 1, max: 5 }],
          } };
        },
      } as never);
      return surveys;
    };
    try {
      const first = launch();
      await first.getEligibleSurvey();
      // Analytics can identify the signed-in account at any point after the offer.
      if (timing === "before") expect(service.identifyAccount("a").accepted).toBe(true);
      expect(await first.record({ kind: "shown", surveyId: "one" })).toMatchObject({ accepted: true });
      if (timing === "before") fs.mkdirSync(lock);
      const submission = { kind: "sent" as const, surveyId: "one", answers: { q: "3" } };
      if (timing === "mismatch") {
        expect(service.identifyAccount("previous").accepted).toBe(true);
        expect(await first.record(submission)).toMatchObject({ accepted: false });
        expect(claims).toBe(0);
        expect(service.identifyAccount("a").accepted).toBe(true);
      }
      expect(await first.record(submission))
        .toMatchObject({ accepted: true, reward: { status: "unavailable" } });
      if (timing === "during") expect(identified).toBe(true);
      if (timing === "after") expect(service.identifyAccount("a").accepted).toBe(true);
      if (timing === "never" || timing === "signout") {
        expect(service.getDistinctId()).toBeNull();
        await launch().getEligibleSurvey();
        fs.rmdirSync(lock);
      }
      userId = "b";
      await launch().getEligibleSurvey();
      userId = null;
      await launch().getEligibleSurvey();
      expect(claims).toBe(1);
      userId = "a";
      await launch().getEligibleSurvey();
      await launch().getEligibleSurvey();
      expect(claims).toBe(2);
    } finally {
      await service.shutdown();
      fs.rmSync(root, { recursive: true, force: true });
    }
  });

  it("bounds lock retries, preserves unexpected contents and resumes after the lock clears", async () => {
    const { root, service, messages } = makeHarness({ now: () => Date.UTC(2026, 6, 13, 12) });
    const file = path.join(root, "analytics.json");
    const lock = `${file}.lock`;
    const unexpected = path.join(lock, "keep");
    const capture = () => service.capture({ event: "ade_app_opened", surface: "desktop" });
    const inspect = vi.spyOn(fs, "lstatSync");
    try {
      expect(service.getStatus().effective).toBe(true);
      const saved = fs.readFileSync(file, "utf8");
      fs.mkdirSync(lock);
      inspect.mockImplementationOnce(() => { throw Object.assign(new Error(), { code: "EACCES" }); });
      expect(service.getStatus()).toMatchObject({ enabled: false, effective: false });
      // Another writer has already acquired the lock by the time we retry.
      const disappeared = () => { throw Object.assign(new Error(), { code: "ENOENT" }); };
      inspect.mockImplementationOnce(disappeared);
      expect(capture()).toEqual({ accepted: false, reason: "rate_limited" });
      // Without a confirmed second owner, fail closed instead of trying again.
      inspect.mockImplementationOnce(disappeared).mockImplementationOnce(disappeared);
      expect(service.getStatus()).toMatchObject({ enabled: false, effective: false });

      fs.writeFileSync(unexpected, "keep");
      fs.utimesSync(lock, 1, 1);
      expect(capture().accepted).toBe(false);
      expect(fs.readFileSync(unexpected, "utf8")).toBe("keep");
      expect(fs.readFileSync(file, "utf8")).toBe(saved);
      expect(messages).toHaveLength(0);
      fs.unlinkSync(unexpected);
      fs.utimesSync(lock, 1, 1);
      expect(service.getStatus().effective).toBe(true);
      expect(fs.existsSync(lock)).toBe(false);

      fs.mkdirSync(lock);
      inspect.mockImplementationOnce(() => {
        fs.rmdirSync(lock);
        throw Object.assign(new Error(), { code: "ENOENT" });
      });
      expect(capture().accepted).toBe(true);
      expect(messages).toHaveLength(1);
      expect(service.getStatus().acceptedToday).toBe(1);
    } finally {
      inspect.mockRestore();
      await service.shutdown();
      fs.rmSync(root, { recursive: true, force: true });
    }
  });

  it("keeps withdrawal immediate and restart-safe while the state lock is contended", () => {
    let nowMs = Date.parse("2026-07-13T12:00:00.000Z");
    const harness = makeHarness({ now: () => nowMs });
    expect(harness.service.capture({ event: "ade_app_opened", surface: "desktop" }).accepted).toBe(true);
    const preWithdrawalOccurredAt = new Date(nowMs).toISOString();
    const lockPath = path.join(harness.root, "analytics.json.lock");
    fs.mkdirSync(lockPath);

    nowMs += 60_000;
    expect(harness.service.setEnabled(false)).toMatchObject({
      enabled: false,
      effective: false,
    });
    expect(harness.shutdownArgs).toEqual([[1_500, { flush: false }]]);
    expect(fs.existsSync(path.join(harness.root, "analytics.json.disabled"))).toBe(true);
    fs.rmdirSync(lockPath);

    expect(harness.service.getStatus()).toMatchObject({ enabled: false, effective: false });
    expect(harness.service.capture({ event: "ade_app_opened", surface: "desktop" })).toEqual({
      accepted: false,
      reason: "disabled",
    });

    const restarted = makeHarness({ root: harness.root, now: () => nowMs });
    expect(restarted.service.getStatus()).toMatchObject({ enabled: false, effective: false });
    nowMs += 60_000;
    expect(restarted.service.setEnabled(true)).toMatchObject({ enabled: true, effective: true });
    const consentSince = restarted.service.getExportConsentSince();
    expect(consentSince).toBe(new Date(nowMs).toISOString());
    expect(Date.parse(preWithdrawalOccurredAt)).toBeLessThan(Date.parse(consentSince!));
    expect(fs.existsSync(path.join(harness.root, "analytics.json.disabled"))).toBe(false);
    fs.rmSync(harness.root, { recursive: true, force: true });
  });

  it("cancels another process's queued client on the next status read after the shared opt-out marker appears", async () => {
    const first = makeHarness();
    expect(first.service.capture({ event: "ade_app_opened", surface: "desktop" }).accepted).toBe(true);

    const second = makeHarness({ root: first.root });
    expect(second.service.setEnabled(false)).toMatchObject({ enabled: false, effective: false });
    // Drive the reconcile explicitly instead of racing the cross-process fs
    // watcher: getStatus() re-reads the shared opt-out marker synchronously via
    // the same reconcileOptOutMarker() the watcher callback runs.
    expect(first.service.getStatus()).toMatchObject({ enabled: false, effective: false });
    expect(first.shutdownArgs).toEqual([[1_500, { flush: false }]]);
    await expect(first.service.flush()).resolves.toBe(true);

    await first.service.shutdown();
    await second.service.shutdown();
    fs.rmSync(first.root, { recursive: true, force: true });
  });

  it("fails closed when an existing consent/quota state file is malformed", () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), "ade-product-analytics-invalid-state-"));
    const stateFile = path.join(root, "analytics.json");
    fs.writeFileSync(stateFile, "{truncated", { mode: 0o600 });
    const harness = makeHarness({ root });

    expect(harness.service.getStatus()).toMatchObject({ enabled: false, effective: false });
    expect(harness.service.capture({ event: "ade_app_opened", surface: "desktop" })).toEqual({
      accepted: false,
      reason: "disabled",
    });
    expect(fs.readFileSync(stateFile, "utf8")).toBe("{truncated");
    fs.rmSync(root, { recursive: true, force: true });
  });

  it("reserves aggregate and lifecycle events for trusted internal producers", () => {
    const harness = makeHarness();
    const input = {
      event: "ade_daily_usage_summary" as const,
      surface: "api" as const,
      properties: { summary_kind: "overall", interaction_count: 9 },
    };

    expect(harness.service.capture(input)).toEqual({ accepted: false, reason: "invalid_event" });
    expect(harness.service.captureInternal(input)).toEqual({ accepted: true, reason: "accepted" });
    expect(harness.messages).toHaveLength(1);
    fs.rmSync(harness.root, { recursive: true, force: true });
  });

  it("sends a typed survey answer without emails, absolute paths, or secrets, and keeps links and relative paths", () => {
    const answers: Array<[string, string, string]> = [
      ["email", "write me at alice.smith+ade@example.co.uk please", "write me at [email] please"],
      ["posix", "crashed opening /Users/alice/secret-project/src/a.ts at file:///Users/alice/x.ts", "crashed opening [path] at [path]"],
      ["home", "my config in ~/work/client-repo and ~/client-repo broke", "my config in [path] and [path] broke"],
      ["windows", "C:\\Users\\alice\\repo failed", "[path] failed"],
      ["unc", "the share \\\\fileserver\\team\\repo hung", "the share [path] hung"],
      ["slashes", "C:/Users/alice/demo and path:/Users/alice/project", "[path] and path:[path]"],
      // The 2,000-character cut falls inside the address: it goes whole, and the cap holds.
      ["cut", `${"x ".repeat(995)}alice.smith@example.com ok and more`, `${"x ".repeat(995)}[email] ok`],
      ["quoted", 'password="hunter two" leaked', "password=[redacted] leaked"],
      ["kept", "see https://ade-app.dev/docs and src/app.ts", "see https://ade-app.dev/docs and src/app.ts"],
    ];
    const harness = makeHarness();
    expect(harness.service.captureInternal({
      event: "survey sent",
      surface: "desktop",
      survey: {
        surveyId: "01a18eaa-49f4-0000-0000-000000000000",
        surveyName: "[ade:pmf] Product fit",
        iteration: null,
        questions: [
          ...answers.map(([id]) => ({ id, question: `Question ${id}` })),
          { id: "secret", question: "Anything else?" },
        ],
        submissionId: "22222222-2222-4222-8222-222222222222",
        completed: true,
        responses: {
          ...Object.fromEntries(answers.map(([id, raw]) => [id, raw])),
          secret: "token ghp_abcdefghijklmnopqrstuvwxyz0123456789",
        },
      },
    })).toEqual({ accepted: true, reason: "accepted" });

    const properties = harness.messages[0]?.properties as Record<string, unknown>;
    for (const [id, , expected] of answers) expect(properties[`$survey_response_${id}`]).toBe(expected);
    expect(properties.$survey_response).toBe(answers[0][2]);
    expect(properties.$survey_response_secret).not.toContain("ghp_abcdefghijklmnopqrstuvwxyz0123456789");
    expect(JSON.stringify(harness.messages)).not.toMatch(/alice|fileserver|client-repo/);
    fs.rmSync(harness.root, { recursive: true, force: true });
  });

  it("identifies a known account pseudonymously and rotates identity on sign-out", () => {
    const harness = makeHarness();
    harness.service.capture({ event: "ade_app_opened", surface: "desktop" });
    const anonymousId = harness.messages[0]?.distinctId;
    expect(harness.messages[0]?.properties).toMatchObject({ $process_person_profile: false });

    expect(harness.service.identifyAccount("clerk_user_private_123")).toEqual({
      accepted: true,
      reason: "accepted",
    });
    const identify = harness.messages[1] as {
      distinctId: string;
      event: string;
      properties: Record<string, unknown>;
    };
    expect(identify.event).toBe("$identify");
    expect(identify.distinctId).toMatch(/^ade_user_[0-9a-f]{32}$/);
    expect(identify.properties).toMatchObject({
      $anon_distinct_id: anonymousId,
      $set: {
        plan: "free",
        platform: process.platform,
        app_version: "1.2.3",
        clerk_user_id: "clerk_user_private_123",
      },
      $geoip_disable: true,
    });
    expect(identify.properties).not.toHaveProperty("$process_person_profile");
    // An unmarked machine never sends `is_internal: false`: that would clear
    // the internal flag the account directory set from Clerk.
    expect(identify.properties.$set).not.toHaveProperty("is_internal");
    expect(harness.service.identifyAccount("clerk_user_private_123")).toEqual({
      accepted: false,
      reason: "duplicate",
    });

    harness.service.capture({ event: "ade_screen_viewed", surface: "desktop" });
    expect(harness.messages[2]?.distinctId).toBe(identify.distinctId);
    // Signed-in events omit `$process_person_profile: false` so PostHog updates the person profile.
    expect(harness.messages[2]?.properties).not.toHaveProperty("$process_person_profile");
    expect(harness.service.resetAccountIdentity()).toBe(true);
    harness.service.capture({ event: "ade_project_opened", surface: "desktop" });
    expect(harness.messages[3]?.distinctId).toMatch(/^ade_[0-9a-f]{32}$/);
    expect(harness.messages[3]?.distinctId).not.toBe(anonymousId);
    expect(harness.messages[3]?.distinctId).not.toBe(identify.distinctId);
    expect(harness.messages[3]?.properties).toMatchObject({ $process_person_profile: false });
    fs.rmSync(harness.root, { recursive: true, force: true });
  });

  it.each([
    ["a macOS home path", "/Users/alice/Projects/secret-repo/src/app.ts", "/Users/alice/.ade/node_modules/foo/index.js"],
    ["a Windows profile path", "C:\\Users\\alice\\secret-repo\\src\\app.ts", "C:\\Users\\alice\\AppData\\Local\\ADE\\resources\\app.asar\\dist\\main\\main.cjs"],
    ["a file URL", "file:///Users/alice/secret-repo/src/app.ts", "file:///Applications/ADE.app/Contents/Resources/app.asar/dist/main/main.cjs"],
    ["a bundle URL carrying a token", "/home/alice/secret-repo/app.ts", "https://cdn.alice.dev/assets/app.js?token=sk-ant-api03-zyxwvzyxwvzyxwvzyxwv"],
    // Character 500 of the message falls inside the email address.
    ["a value split by the length cut", `/Users/alice/secret-repo/a.ts ${"x ".repeat(226)}`, "/Users/alice/app.js"],
  ])("mirrors a Sentry error to $exception without %s, an email or a token", (_label, messagePath, framePath) => {
    const harness = makeHarness();
    setSentryEventMirror(createExceptionAnalyticsMirror({ analytics: harness.service, surface: "desktop" }));
    try {
      const error = new TypeError(`open ${messagePath} for alice@example.com with sk-ant-api03-abcdefabcdefabcdefabcdef`);
      createSentryEventHooks().beforeSend({
        level: "error",
        release: "ade@1.2.130-beta.3",
        fingerprint: ["provider", "claude", "auth"],
        tags: { process: "main" },
        exception: { values: [{
          type: "TypeError",
          value: error.message,
          mechanism: { type: "onunhandledrejection", handled: false },
          stacktrace: { frames: [{ filename: framePath, function: "runAction", lineno: 12, colno: 3, in_app: true, vars: { secret: "x" } }] },
        }] },
      }, { originalException: error });

      const sent = harness.messages.find((message) => message.event === "$exception") as
        | { properties: Record<string, unknown> }
        | undefined;
      expect(sent, "the error reached PostHog").toBeTruthy();
      const payload = JSON.stringify(sent);
      for (const leaked of ["alice", "secret-repo", "example.com", "sk-ant-api03", "AppData", "Applications"]) {
        expect(payload).not.toContain(leaked);
      }
      const [exception] = sent!.properties.$exception_list as Array<{ type: string; value: string; stacktrace: { frames: Array<Record<string, unknown>> } }>;
      expect(exception.type).toBe("TypeError");
      expect(exception.value).toContain("[path]");
      expect(exception.value.length).toBeLessThanOrEqual(500);
      expect(exception.stacktrace.frames[0]).toMatchObject({ function: "runAction", lineno: 12, in_app: true });
      expect(exception.stacktrace.frames[0]).not.toHaveProperty("vars");
      expect(sent!.properties).toMatchObject({
        $exception_fingerprint: "provider|claude|auth",
        error_app_version: "1.2.130-beta.3",
        process: "main",
      });
    } finally {
      setSentryEventMirror(null);
      fs.rmSync(harness.root, { recursive: true, force: true });
    }
  });

  it("rejects personal keys and invalid explicit ingestion hosts", () => {
    const personalKey = makeHarness({ token: "phx_personal_admin_key" });
    expect(personalKey.service.capture({ event: "ade_app_opened", surface: "desktop" })).toEqual({
      accepted: false,
      reason: "not_configured",
    });
    const root = fs.mkdtempSync(path.join(os.tmpdir(), "ade-product-analytics-host-"));
    const service = createProductAnalyticsService({
      stateFilePath: path.join(root, "analytics.json"),
      logger: { debug: vi.fn(), warn: vi.fn() } as never,
      runtimeMode: "test_harness",
      projectToken: "phc_test_project_token",
      host: "http://not-local.example.com",
    });
    expect(service.capture({ event: "ade_app_opened", surface: "desktop" })).toEqual({
      accepted: false,
      reason: "not_configured",
    });
    fs.rmSync(personalKey.root, { recursive: true, force: true });
    fs.rmSync(root, { recursive: true, force: true });
  });

  it("reports the prior day's budget within the next day's hard cap", async () => {
    let nowMs = Date.parse("2026-07-13T12:00:00.000Z");
    const harness = makeHarness({ now: () => nowMs });
    harness.service.capture({ event: "ade_app_opened", surface: "desktop" });
    await harness.service.shutdown();

    expect(harness.shutdowns).toBe(1);
    expect(harness.messages).toHaveLength(1);
    nowMs += 24 * 60 * 60 * 1_000;
    expect(harness.service.capture({ event: "ade_feature_used", surface: "desktop" }).accepted).toBe(true);
    expect(harness.messages[1]).toMatchObject({
      event: "ade_analytics_budget",
      properties: {
        sent_count: 1,
        dropped_count: 0,
        $process_person_profile: false,
      },
    });
    expect(harness.service.getStatus().acceptedToday).toBe(2);
    fs.rmSync(harness.root, { recursive: true, force: true });
  });

  it("attaches active PostHog replay $session_id to desktop events and explicit web captures, omitting and clearing on opt-out or sign-out", () => {
    const harness = makeHarness();
    const replayId = "0193c4f1-7a8b-7000-8000-000000000001";
    const webReplayId = "0193c4f1-7a8b-7000-8000-000000000002";
    const propsAt = (index: number) => (harness.messages[index]?.properties ?? {}) as Record<string, unknown>;

    // Without replay active, $session_id is omitted.
    harness.service.capture({ event: "ade_screen_viewed", surface: "desktop", properties: { screen: "lanes" } });
    expect(propsAt(0)).not.toHaveProperty("$session_id");

    // With desktop replay active, desktop events and $identify carry $session_id; non-desktop surfaces do not inherit it.
    harness.service.setReplaySessionId(replayId);
    harness.service.capture({ event: "ade_screen_viewed", surface: "desktop", properties: { screen: "work" } });
    harness.service.capture({ event: "ade_screen_viewed", surface: "cli", properties: { screen: "help" } });
    harness.service.capture({
      event: "ade_screen_viewed",
      surface: "web",
      properties: { screen: "prs" },
      replaySessionId: webReplayId,
    });
    harness.service.identifyAccount("user_clerk_replay");
    expect(propsAt(1).$session_id).toBe(replayId);
    expect(propsAt(2)).not.toHaveProperty("$session_id");
    expect(propsAt(3).$session_id).toBe(webReplayId);
    expect(harness.messages[4]?.event).toBe("$identify");
    expect(propsAt(4).$session_id).toBe(replayId);

    // Sign-out clears active replay session id so subsequent events omit it.
    harness.service.resetAccountIdentity();
    harness.service.capture({ event: "ade_screen_viewed", surface: "desktop", properties: { screen: "settings" } });
    expect(propsAt(5)).not.toHaveProperty("$session_id");

    // Opt-out clears active replay session id and rejects setting while disabled.
    harness.service.setReplaySessionId(replayId);
    harness.service.setEnabled(false);
    harness.service.setReplaySessionId(replayId);
    harness.service.setEnabled(true);
    harness.service.capture({ event: "ade_screen_viewed", surface: "desktop", properties: { screen: "hub" } });
    expect(propsAt(6)).not.toHaveProperty("$session_id");

    // Empty / invalid replay session ids are ignored.
    harness.service.setReplaySessionId("");
    harness.service.capture({ event: "ade_screen_viewed", surface: "desktop", properties: { screen: "files" } });
    expect(propsAt(7)).not.toHaveProperty("$session_id");

    fs.rmSync(harness.root, { recursive: true, force: true });
  });
});

function analyticsLogger() {
  return { debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn() };
}

describe("usage product analytics exporter", () => {
  async function withUsageDb(
    name: string,
    run: (db: AdeDb) => Promise<void>,
  ): Promise<void> {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), name));
    const db = await openFreshKvDb(path.join(root, "ade.db"), analyticsLogger() as never);
    try {
      await run(db);
    } finally {
      db.close();
      fs.rmSync(root, { recursive: true, force: true });
    }
  }

  it("does not re-spend quota after a transport flush failure", async () => {
    await withUsageDb("ade-analytics-retry-", async (db) => {
      recordUsageInteraction(db, {
        projectId: "project",
        client: "cli",
        action: "git.commit",
        occurredAt: "2026-07-13T12:00:00.000Z",
      });
      const capture = vi.fn(() => ({ accepted: true, reason: "accepted" }));
      const analytics = {
        getExportConsentSince: () => "2026-07-13T00:00:00.000Z",
        capture,
        flush: vi.fn().mockRejectedValueOnce(new Error("network unavailable")),
      } as unknown as ProductAnalyticsService;
      const exporter = createUsageProductAnalyticsExporter({
        db,
        analytics,
        logger: analyticsLogger() as never,
        now: () => Date.parse("2026-07-13T12:02:00.000Z"),
      });

      await expect(exporter.runOnce()).resolves.toBe(0);
      await expect(exporter.runOnce()).resolves.toBe(0);
      expect(capture).toHaveBeenCalledTimes(1);
      expect(db.get<{ count: number }>(
        "select count(*) as count from usage_events where analytics_exported_at is null",
      )?.count).toBe(0);
    });
  });

  it("finalizes rows suppressed by consent or the hard budget", async () => {
    await withUsageDb("ade-analytics-suppressed-", async (db) => {
      recordUsageInteraction(db, {
        projectId: "project",
        client: "desktop",
        action: "chat.send",
        occurredAt: "2026-07-13T10:00:00.000Z",
      });
      recordUsageInteraction(db, {
        projectId: "project",
        client: "desktop",
        action: "lanes.create",
        occurredAt: "2026-07-13T12:01:00.000Z",
      });
      const capture = vi.fn(() => ({ accepted: false, reason: "daily_budget" }));
      const analytics = {
        getExportConsentSince: () => "2026-07-13T12:00:00.000Z",
        capture,
        flush: vi.fn(async () => true),
      } as unknown as ProductAnalyticsService;
      const exporter = createUsageProductAnalyticsExporter({
        db,
        analytics,
        logger: analyticsLogger() as never,
        now: () => Date.parse("2026-07-13T12:05:00.000Z"),
      });

      await expect(exporter.runOnce()).resolves.toBe(0);
      expect(capture).toHaveBeenCalledTimes(1);
      expect(analytics.flush).not.toHaveBeenCalled();
      expect(db.all<{ value: string }>(
        "select analytics_exported_at as value from usage_events order by occurred_at",
      ).map((row) => row.value)).toEqual(["suppressed:opt_out", "suppressed:daily_budget"]);
    });
  });
});

it("keeps a remote showing across restarts and reconciles it only with its account", async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "survey-"));
  const stateFilePath = path.join(dir, "state.json");
  const captureInternal = vi.fn();
  let now = Date.now();
  const calls: object[] = [];
  const launch = (userId: string) => {
    const service = createSurveyService({
      stateFilePath, now: () => now, logger: { warn: vi.fn(), debug: vi.fn() },
      analytics: { getStatus: () => ({ effective: true }), getDistinctId: () => null,
        getInstalledAtMs: () => now, captureInternal } as never,
    });
    service.connectAccount({
      status: () => ({ signedIn: true, userId }),
      projectRequest: async (route: string, body: { eventId?: string }) => {
        if (route.endsWith("/event")) return { accepted: true, eventId: body.eventId };
        calls.push(body);
        return { offerId: "test", expiresAt: now + 60_000, survey: { id: "one", questions: [{ id: "q" }] } };
      },
    } as never);
    return service;
  };
  try {
    const first = launch("a");
    await first.getEligibleSurvey();
    expect(await first.record({ kind: "shown", surveyId: "one" })).toMatchObject({ accepted: true });
    expect(captureInternal).not.toHaveBeenCalled();
    expect(await launch("b").getEligibleSurvey()).toBeNull();
    expect(calls).toHaveLength(1);
    now += SURVEY_GLOBAL_COOLDOWN_MS + 1;
    await launch("b").getEligibleSurvey();
    expect(calls[1]).not.toHaveProperty("history");
    await launch("a").getEligibleSurvey();
    expect(calls[2]).toMatchObject({ history: { shownSurveyIds: ["one"] } });
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
