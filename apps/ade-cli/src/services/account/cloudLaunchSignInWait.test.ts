import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { CloudApiError, type CloudApiClient } from "../../../../desktop/src/shared/cloudApiClient";
import { loadNodeSqlite } from "../../../../desktop/src/main/services/projects/readOnlySqlite";
import { readCliLaunchSignIn } from "../../../../desktop/src/main/services/pty/cliSignInGate";
import { getMachineProviderInstanceStore, resetSharedProviderInstanceStoresForTests } from "../providerInstances/providerInstanceStore";
import { runCloudBootLaunch, type CloudBootLaunchDeps } from "./cloudBootLaunch";
import { createBrainProviderReady, createProviderReady, waitForSignIn } from "./cloudLaunchSignInWait";

const KEY_VERSION = "a".repeat(32);
const LAUNCH = "8a1b2c3d-4e5f-4a6b-9c7d-0e1f2a3b4c5d";
const logger = { info: vi.fn(), warn: vi.fn() };
const signedInAccount = {
  isSignedIn: () => true,
  getStatus: async () => ({ signedIn: true, email: "a@b.test" }),
} as unknown as CloudBootLaunchDeps["account"];

describe("waitForSignIn: waits for initial provider-login sync before showing a sign-in card", () => {
  it("fails a missing Claude route before opening a billable sign-in wait", async () => {
    const show = vi.fn(async () => true);
    const sleep = vi.fn(async () => { throw new Error("unexpected wait"); });
    const outcome = await waitForSignIn({
      logger, providerReady: createProviderReady(async () => []),
    }, "claude", { show, logMeta: {}, route: { cli: true, presetId: "deleted-test-preset" } }, sleep);
    expect(outcome).toMatchObject({ kind: "failed", reasonCode: expect.stringMatching(/^preset-(not-found|unreadable)$/), error: expect.any(String) });
    expect(show).not.toHaveBeenCalled();
    expect(sleep).not.toHaveBeenCalled();
  });

  it("skips the sign-in card when the initial provider-login sync supplies the login", async () => {
    let synced = false;
    const shown: unknown[] = [];
    const started: string[] = [];

    const outcome = await waitForSignIn({
      logger,
      providerReady: async () => (synced ? "ready" : "missing"),
      waitForProviderLoginSync: async () => { synced = true; },
      remoteSignIn: {
        start: async (provider) => { started.push(provider); throw new Error("unexpected sign-in"); },
        status: async () => { throw new Error("unexpected poll"); },
      },
    }, "codex", {
      show: async signIn => { shown.push(signIn); return true; },
      logMeta: { chatId: "chat-1" },
    }, async () => {});
    expect(outcome).toEqual({ kind: "ready", waited: false });
    expect(shown).toHaveLength(0);
    expect(started).toHaveLength(0);
  });

  it("checks the model's own OpenCode provider and keeps free models and Pi independent", async () => {
    const empty = createProviderReady(async () => [], {});
    expect(await empty("opencode", { model: "opencode/opencode/big-pickle" })).toBe("ready");
    expect(await empty("opencode", { model: "opencode/ade-free/glm-5.3-flash" })).toBe("ready");
    const ready = createProviderReady(async () => [
      { type: "api-key", provider: "openai", key: "fixture", source: "env" },
      { type: "openrouter", key: "fixture", source: "env" },
    ], { OPENROUTER_API_KEY: "fixture" });
    expect(await ready("opencode", { model: "opencode/anthropic/claude" })).toBe("missing");
    expect(await ready("opencode", { model: "opencode/openai/gpt" })).toBe("ready");
    expect(await ready("opencode", { model: "opencode/openrouter/vendor%2Fmodel" })).toBe("ready");
    expect(await ready("opencode", { model: "opencode/opencode/big-pickle" })).toBe("ready");
    expect(await ready("pi", { model: "pi/model" })).toBe("ready");
  });

  it.each(["opencode", "opencode-go"])("refuses an unbound paid %s model before any fallback sign-in", async source => {
    const detect = vi.fn(async () => []);
    const show = vi.fn(async () => true);
    const providerReady = createProviderReady(detect, { OPENROUTER_API_KEY: "fixture" });
    for (const cli of [false, true]) {
      for (const continuing of [false, true]) {
        const result = await waitForSignIn({ logger, providerReady }, "opencode",
          { show, logMeta: {}, route: { cli, continuing } }, async () => { throw new Error("unexpected wait"); },
          `opencode/${source}/glm-5`);
        expect(result).toMatchObject({ kind: "failed", error: expect.stringContaining("Console") });
      }
    }
    expect(detect).not.toHaveBeenCalled();
    expect(show).not.toHaveBeenCalled();
  });

  it("lets a saved API connection's launch go on when no project has bound the account's connections yet", async () => {
    const outcome = await waitForSignIn({
      logger,
      providerReady: createProviderReady(async () => [], {}),
      waitForProviderLoginSync: async () => { throw new Error("unexpected wait"); },
    }, "opencode", { show: async () => { throw new Error("unexpected sign-in"); }, logMeta: {} }, async () => {},
    "opencode/daex-11111111-1111-4111-8111-111111111111/gpt-4o");
    expect(outcome).toEqual({ kind: "ready", waited: false });
  });

  it("resumes a Grok launch when its newly saved login cannot be probed", async () => {
    const outcome = await waitForSignIn({
      logger,
      providerReady: async (_provider, options) => options?.fresh ? "missing" : "unknown",
    }, "grok", { show: async () => true, logMeta: {} }, vi.fn().mockResolvedValueOnce(undefined).mockRejectedValue(new Error("unexpected second poll")));
    expect(outcome).toEqual({ kind: "ready", waited: true });
  });

  it.each([
    ["claude", "missing"], ["claude", "unknown"], ["claude", "failed"], ["codex", "missing"], ["codex", "unknown"],
  ] as const)("%s waits for a native terminal login after a %s first probe", async (provider, first) => {
    const shown: unknown[] = [];
    let checks = 0;
    const isCancelled = vi.fn(async () => false);
    const now = vi.spyOn(Date, "now").mockReturnValue(0);
    let elapsed = 0;

    const outcome = await waitForSignIn(
      {
        logger,
        providerReady: async () => {
          if (++checks > 1) return checks >= 8 ? "ready" : "unknown";
          if (first === "failed") throw new Error("Probe unavailable");
          return first;
        },
        ...(provider === "claude" ? { waitForProviderLoginSync: async () => { throw new Error("Unexpected login sync"); } } : {}),
      },
      provider,
      {
        show: async (signIn) => {
          shown.push(signIn);
          return true;
        },
        isCancelled,
        logMeta: { chatId: "chat-2" }, route: { instanceId: `${provider}-2` },
      },
      async (ms) => {
        elapsed += ms;
        now.mockReturnValue(elapsed);
      },
    ).finally(() => now.mockRestore());

    expect(elapsed).toBe(14_000);
    expect(isCancelled).toHaveBeenCalledTimes(1);

    expect(outcome).toEqual({ kind: "ready", waited: true });
    expect(shown).toEqual([expect.objectContaining({ kind: "terminal", provider, providerInstanceId: `${provider}-2`, jobId: null, url: null, needsPastedCode: false })]);
  });
});

describe("Cloud boot sign-in wait contracts", () => {
  let dir: string;
  beforeEach(() => {
    resetSharedProviderInstanceStoresForTests();
    dir = fs.mkdtempSync(path.join(os.tmpdir(), "ade-codex-wait-"));
  });
  afterEach(() => {
    resetSharedProviderInstanceStoresForTests();
    vi.unstubAllEnvs();
    vi.restoreAllMocks();
    fs.rmSync(dir, { recursive: true, force: true });
  });

  it("lets a queued OpenCode message use only its integration's current account on the target computer", async () => {
    const { resolveAdeOpenCodeDbPath } = await import("../../../../desktop/src/main/services/opencode/openCodeCredentials");
    const env = { ADE_HOME: dir };
    const dbPath = resolveAdeOpenCodeDbPath(env);
    fs.mkdirSync(path.dirname(dbPath), { recursive: true });
    const db = new (loadNodeSqlite().DatabaseSync)(dbPath);
    try {
      db.exec(`
        CREATE TABLE credential (id TEXT, integration_id TEXT, label TEXT, method_id TEXT, value TEXT, active INTEGER, time_updated INTEGER);
        INSERT INTO credential VALUES
          ('current', 'anthropic', NULL, NULL, '{"type":"oauth"}', 1, 1),
          ('unmarked', 'openrouter', NULL, NULL, '{"type":"key"}', 0, 1),
          ('removed', 'openai', NULL, NULL, '{"type":"oauth","methodID":"daex-removed"}', 1, 1),
          ('backup', 'openai', NULL, NULL, '{"type":"oauth"}', 0, 2),
          ('hidden', 'google', NULL, NULL, '{"type":"oauth"}', 1, 1),
          ('unknown', 'other', NULL, NULL, '{}', 1, 1);
      `);
    } finally {
      db.close();
    }
    const providerReady = createProviderReady(async () => [], env);
    const show = vi.fn(async () => true);
    const waitForProviderLoginSync = vi.fn(async () => {});
    for (const model of ["opencode/anthropic/claude", "anthropic/claude", "openrouter/vendor/model"]) {
      const result = await waitForSignIn({ logger, providerReady, waitForProviderLoginSync }, "opencode",
        { show, logMeta: {} }, async () => { throw new Error("unexpected wait"); }, model);
      expect(result).toEqual({ kind: "ready", waited: false });
    }
    expect(show).not.toHaveBeenCalled();
    expect(waitForProviderLoginSync).not.toHaveBeenCalled();
    const useStoredKey = vi.fn();
    for (const model of ["opencode/mistral/model", "openai/gpt", "google/gemini", "other/model"]) {
      expect(await providerReady("opencode", { model, useStoredKey })).toBe("missing");
    }
    expect(useStoredKey).not.toHaveBeenCalled();
  });

  it("keeps missing and unreadable native stores signed out and skips the store for other routes", async () => {
    const credentials = await import("../../../../desktop/src/main/services/opencode/openCodeCredentials");
    const env = { ADE_HOME: dir, HOME: dir };
    const ready = createProviderReady(async () => [], env);
    const dbPath = credentials.resolveAdeOpenCodeDbPath(env);
    expect(await ready("opencode", { model: "anthropic/claude" })).toBe("missing");
    expect(fs.existsSync(dbPath)).toBe(false);
    fs.mkdirSync(path.dirname(dbPath), { recursive: true });
    fs.writeFileSync(dbPath, "unreadable fixture");
    expect(await ready("opencode", { model: "opencode/anthropic/claude" })).toBe("missing");

    const read = vi.spyOn(credentials, "readOpenCodeCredentials");
    for (const model of [undefined, "default", "opencode/opencode/glm-5", "opencode-go/glm-5", "opencode/big-pickle",
      "opencode/ade-free/glm-5.3-flash", "daex-retired-opencode/model", "opencode/daex-11111111-1111-4111-8111-111111111111/gpt"]) {
      await ready("opencode", { model });
    }
    expect(await ready("pi", { model: "anthropic/claude" })).toBe("missing");
    expect(read).not.toHaveBeenCalled();
  });

  it("prefers Cloud Copilot OAuth over automatic PATs and honors explicit key selection", async () => {
    const auth = await import("../../../../desktop/src/main/services/ai/copilotAccountAuth");
    const keys = await import("../../../../desktop/src/main/services/ai/apiKeyStore");
    const row = { provider: "copilot", credentialId: "default", label: "PAT", source: "store" as const,
      createdAt: "", updatedAt: "", keyVersion: KEY_VERSION, useWhenSignedOut: true, useForCloudChats: false };
    const summary = vi.spyOn(keys, "getApiCredentialSummary").mockReturnValue(row);
    const key = vi.spyOn(keys, "getApiCredentialKey").mockReturnValue("test-pat");
    const env = { HOME: dir, ADE_HOME: dir, GH_CONFIG_DIR: dir, COPILOT_HOME: dir, DAEX_CLOUD_INSTANCE_ID: "cloudbox01" };
    const ready = createProviderReady(async () => [], env);
    const route = { cli: false, useStoredKey: vi.fn(), onKeyVersion: vi.fn() };
    let availableOnCloud = true;
    vi.spyOn(globalThis, "fetch").mockImplementation(async () => Response.json({
      accounts: [{ githubUserId: 7, login: "work", state: "active", availableHere: false, availableOnCloud }],
    }));
    auth.configureCopilotAccountAuth({
      getAccountUserId: () => "owner",
      getBaseUrl: () => "https://account.test", getBearerToken: async () => "test",
      getMachineKey: () => null, getAdeDir: () => dir, isCloud: () => true,
    });
    try {
      expect(await ready("copilot", route)).toBe("ready");
      expect(route.useStoredKey).not.toHaveBeenCalled();
      expect(key).not.toHaveBeenCalled();
      summary.mockReturnValue({ ...row, useWhenSignedOut: false, useForCloudChats: true });
      expect(await ready("copilot", route)).toBe("ready");
      expect(route.useStoredKey).not.toHaveBeenCalled();
      expect(route.onKeyVersion).not.toHaveBeenCalled();
      expect(key).not.toHaveBeenCalled();
      expect(await ready("copilot", { ...route, credentialId: "default" })).toBe("ready");
      expect(route.onKeyVersion).toHaveBeenCalledWith(KEY_VERSION);
      route.onKeyVersion.mockClear();
      expect(await ready("copilot", { ...route, githubOnly: true })).toBe("ready");
      availableOnCloud = false;
      key.mockClear();
      for (const cli of [false, true]) {
        expect(await ready("copilot", { ...route, cli, githubOnly: true })).toBe("missing");
      }
      expect(key).not.toHaveBeenCalled();
      expect(route.useStoredKey).not.toHaveBeenCalled();
      expect(route.onKeyVersion).not.toHaveBeenCalled();
      expect(await ready("copilot", route)).toBe("ready");
      expect(route.useStoredKey).toHaveBeenCalledWith("default");
      expect(route.onKeyVersion).toHaveBeenCalledWith(KEY_VERSION);
    } finally {
      auth.configureCopilotAccountAuth(null);
    }

    summary.mockReturnValue(row);
    expect(await ready("copilot", route)).toBe("missing");
    expect(route.useStoredKey).toHaveBeenCalledOnce();
    const explicit = { ...route, credentialId: "default" };
    expect(await ready("copilot", explicit)).toBe("ready");
    summary.mockReturnValue({ ...row, rejectedAt: new Date().toISOString() });
    expect(await ready("copilot", explicit)).toMatchObject({ kind: "failed", reasonCode: "key-ineligible" });
  });

  it("requires a matching agy method or Google login before starting native Cloud Chat", async () => {
    const auth = await import("../../../../desktop/src/main/services/ai/antigravityAuth");
    const spawn = await import("../../../../desktop/src/main/services/shared/offThreadSpawn");
    vi.spyOn(os, "homedir").mockReturnValue(dir);
    vi.spyOn(spawn, "execFileAuto").mockImplementation(async command => ({
      exitCode: command === "/usr/bin/security" ? 44 : 0, timedOut: false,
      stdout: command === "gdbus" ? "(@ao [], @ao [])" : "", stderr: "", error: null,
    }));
    auth.invalidateAntigravityAuthCache();
    const ready = createProviderReady(async () => [], { HOME: dir, GEMINI_API_KEY: "test-key" });
    const settings = path.join(auth.antigravityCliDir(), "settings.json");
    fs.mkdirSync(path.dirname(settings), { recursive: true });
    expect(await ready("antigravity", { cli: false })).toBe("missing");
    fs.writeFileSync(settings, JSON.stringify({ auth: { type: "gemini-api-key" } }));
    expect(await ready("antigravity", { cli: false })).toBe("missing");
    expect(auth.pointAntigravitySettingsAtGoogle()).toBe("switched");
    expect(await ready("antigravity")).toBe("missing");
    fs.writeFileSync(path.join(auth.antigravityCliDir(), auth.ANTIGRAVITY_TOKEN_FILE), "native");
    expect(await ready("antigravity")).toBe("ready");
    const keys = await import("../../../../desktop/src/main/services/ai/apiKeyStore");
    const row = { provider: "antigravity-gemini", credentialId: "default", label: "Gemini",
      source: "store" as const, createdAt: "", updatedAt: "", useWhenSignedOut: true };
    const summary = vi.spyOn(keys, "getApiCredentialSummary").mockReturnValue(row);
    vi.spyOn(keys, "getApiCredentialKey").mockReturnValue("computer-key");
    const env = { HOME: dir, DAEX_CLOUD_INSTANCE_ID: "cloudbox01", GEMINI_API_KEY: "stale-key" };
    const cloud = createProviderReady(async () => [], env);
    const useStoredKey = vi.fn();
    const selected = { cli: false, credentialId: "default" };
    expect(await cloud("antigravity", { cli: false, useStoredKey })).toBe("ready");
    expect(await cloud("antigravity", selected)).toBe("ready");
    expect(useStoredKey).not.toHaveBeenCalled();
    expect(auth.antigravityCredentialEnv(env, "gemini-api-key").GEMINI_API_KEY).toBe("computer-key");
    summary.mockReturnValue({ ...row, useForCloudChats: true, useWhenSignedOut: false });
    expect(await cloud("antigravity", { cli: false, useStoredKey })).toBe("ready");
    expect(useStoredKey).toHaveBeenCalledWith("default");
    expect(await cloud("antigravity", { cli: false })).toBe("ready");
    expect(useStoredKey).toHaveBeenCalledOnce();
    summary.mockReturnValue({ ...row, rejectedAt: new Date().toISOString() });
    expect(await cloud("antigravity", selected)).toMatchObject({ kind: "failed" });
    // A rejected, unselected key does not break a Google account.
    expect(await cloud("antigravity", { cli: false, useStoredKey })).toBe("ready");
    expect(useStoredKey).toHaveBeenCalledOnce();
    auth.invalidateAntigravityAuthCache();
  });

  it("keeps Grok Build Cloud subscriptions independent of unselected or rejected xAI keys and strips ambient XAI_API_KEY", async () => {
    const keys = await import("../../../../desktop/src/main/services/ai/apiKeyStore");
    const harness = await import("../../../../desktop/src/main/services/chat/harnessPresetLaunch");
    vi.spyOn(harness, "resolveLaunchBrain").mockReturnValue({ status: "ready", provider: "grok", instanceId: null, env: {} } as never);
    const row = {
      provider: "xai", credentialId: "default", label: "xAI",
      source: "store" as const, createdAt: "", updatedAt: "", keyVersion: KEY_VERSION, useWhenSignedOut: true, useForCloudChats: false,
    };
    const summary = vi.spyOn(keys, "getApiCredentialSummary").mockReturnValue(row);
    vi.spyOn(keys, "getApiCredentialKey").mockReturnValue("xai-computer-key");
    const env = { HOME: dir, DAEX_CLOUD_INSTANCE_ID: "cloudbox01", XAI_API_KEY: "ambient-xai", GROK_CODE_XAI_API_KEY: "ambient-code" };
    // Signed out on Cloud: ambient XAI_API_KEY and an opted-out stored key never mark Grok Build ready or fail-block.
    const signedOutCloud = createProviderReady(async () => [{ type: "cli-subscription", cli: "grok", path: "/bin/grok", authenticated: false, verified: false }], env);
    expect(await signedOutCloud("grok", { cli: false })).toBe("missing");
    expect(await signedOutCloud("grok", { cli: true })).toBe("missing");
    expect(env).toMatchObject({ XAI_API_KEY: "ambient-xai", GROK_CODE_XAI_API_KEY: "ambient-code" });

    // Signed in with a Grok Build subscription: an unselected or rejected xAI key must NOT fail the subscription launch.
    const signedInCloud = createProviderReady(
      async () => [{ type: "cli-subscription", cli: "grok", path: "/bin/grok", authenticated: true, verified: true }],
      env,
      async () => [{ cli: "grok", authenticated: true, verified: true }],
    );
    const useStoredKey = vi.fn();
    expect(await signedInCloud("grok", { cli: false, useStoredKey })).toBe("ready");
    expect(useStoredKey).not.toHaveBeenCalled();

    // Explicit selection works for valid key, fails for rejected key or mismatched cloudKeyVersion.
    expect(await signedInCloud("grok", { cli: false, credentialId: "default", cloudKeyVersion: KEY_VERSION })).toBe("ready");
    expect(await signedInCloud("grok", { cli: false, credentialId: "default", cloudKeyVersion: "b".repeat(32) })).toMatchObject({ kind: "failed" });
    summary.mockReturnValue({ ...row, rejectedAt: new Date().toISOString() });
    expect(await signedInCloud("grok", { cli: false, credentialId: "default" })).toMatchObject({ kind: "failed" });
    // Rejected unselected key still does not break Grok Build subscription.
    expect(await signedInCloud("grok", { cli: false, useStoredKey })).toBe("ready");
    expect(useStoredKey).not.toHaveBeenCalled();

    // Cloud chat opt-in selects the stored xAI key for Chat only, never CLI.
    summary.mockReturnValue({ ...row, useForCloudChats: true, useWhenSignedOut: false });
    expect(await signedInCloud("grok", { cli: true, useStoredKey })).toBe("ready");
    expect(useStoredKey).not.toHaveBeenCalled();
    expect(await signedInCloud("grok", { cli: false, useStoredKey })).toBe("ready");
    expect(useStoredKey).toHaveBeenCalledWith("default");

    // Windows case-insensitive env handling: lowercase xai_api_key is stripped on Cloud,
    // recognized locally on win32, and ignored on POSIX (linux).
    const originalPlatform = process.platform;
    try {
      Object.defineProperty(process, "platform", { value: "win32", configurable: true });
      const winCloud = createProviderReady(
        async () => [{ type: "cli-subscription", cli: "grok", path: "C:\\grok.exe", authenticated: false, verified: false }],
        { HOME: dir, DAEX_CLOUD_INSTANCE_ID: "cloudbox01", xai_api_key: "ambient-lower" },
      );
      expect(await winCloud("grok", { cli: true })).toBe("missing");
      const winLocal = createProviderReady(
        async () => [{ type: "cli-subscription", cli: "grok", path: "C:\\grok.exe", authenticated: false, verified: false }],
        { HOME: dir, xai_api_key: "local-lower" },
      );
      expect(await winLocal("grok", { cli: true })).toBe("ready");

      Object.defineProperty(process, "platform", { value: "linux", configurable: true });
      const linuxLocal = createProviderReady(
        async () => [{ type: "cli-subscription", cli: "grok", path: "/bin/grok", authenticated: false, verified: false }],
        { HOME: dir, xai_api_key: "local-lower" },
      );
      expect(await linuxLocal("grok", { cli: true })).toBe("missing");
    } finally {
      Object.defineProperty(process, "platform", { value: originalPlatform, configurable: true });
    }
  });

  it("lets the chat attempt authentication when the initial Google keyring read is unknown", async () => {
    const show = vi.fn(async () => true);
    const start = vi.fn(async () => { throw new Error("unexpected sign-in"); });
    const result = await waitForSignIn({
      logger, providerReady: async () => "unknown",
      remoteSignIn: { start, status: async () => { throw new Error("unexpected poll"); } },
    }, "antigravity", { show, logMeta: {} }, async () => { throw new Error("unexpected wait"); });
    expect(result).toEqual({ kind: "ready", waited: false });
    expect(start).not.toHaveBeenCalled();
    expect(show).not.toHaveBeenCalled();
  });

  it.each(["verifying", "unreadable"])("keeps the Google probe alive when the token is on disk and status is %s", async status => {
    const job = { jobId: "a_12345678", url: "https://accounts.google.com/", needsPastedCode: true, userCode: null, reason: null };
    let polls = 0;
    const show = vi.fn(async () => true);
    const result = await waitForSignIn({
      logger, providerReady: async (_provider, options) => options?.fresh ? "missing" : polls === 2 ? "ready" : "unknown",
      remoteSignIn: {
        start: async () => ({ ...job, state: "running" }),
        status: async () => {
          if (++polls === 1) return { ...job, state: "running" };
          if (polls === 2 && status === "unreadable") throw new Error("status unavailable");
          return { ...job, needsPastedCode: false, state: polls === 2 ? "verifying" : "done" };
        },
      },
    }, "antigravity", { show, logMeta: {}, route: { cli: false } }, async () => {});
    expect(show).toHaveBeenCalledWith(expect.objectContaining({ kind: "url_paste", signInId: "antigravity", jobId: job.jobId }));
    expect(polls).toBe(3);
    expect(result).toEqual({ kind: "ready", waited: true });
  });

  it.each(["verified replacement", "Gemini key"])("ignores a failed Google job's token until a %s takes over", async recovery => {
    const auth = await import("../../../../desktop/src/main/services/ai/antigravityAuth");
    vi.spyOn(os, "homedir").mockReturnValue(dir);
    const cliDir = auth.antigravityCliDir();
    fs.mkdirSync(cliDir, { recursive: true });
    const ready = createProviderReady(async () => [], { HOME: dir, GEMINI_API_KEY: "test-key" });
    const keys = await import("../../../../desktop/src/main/services/ai/apiKeyStore");
    const summary = vi.spyOn(keys, "getApiCredentialSummary").mockReturnValue(null);
    vi.spyOn(keys, "getApiCredentialKey").mockReturnValue("test-gemini");
    const useStoredKey = vi.fn();
    const now = vi.spyOn(Date, "now").mockReturnValue(0);
    const job = { url: "https://accounts.google.com/", needsPastedCode: true, userCode: null, reason: null };
    const cancel = vi.fn(async () => {});
    let starts = 0;
    let polls = 0;
    const result = await waitForSignIn({
      logger,
      providerReady: (provider, options) => options?.fresh ? Promise.resolve("missing") : ready(provider, options),
      remoteSignIn: {
        start: async () => ({ ...job, jobId: "a_" + ++starts, state: "running" }),
        status: async jobId => {
          if (++polls === 1) {
            fs.writeFileSync(path.join(cliDir, auth.ANTIGRAVITY_TOKEN_FILE), "unverified");
            return { ...job, jobId, state: "failed", reason: "SUBSCRIPTION_REQUIRED" };
          }
          if (polls === 2 && recovery === "Gemini key") {
            summary.mockReturnValue({ provider: "antigravity-gemini", credentialId: "default", label: "Gemini",
              source: "store", createdAt: "", updatedAt: "", useForCloudChats: true });
          }
          return { ...job, jobId, state: polls === 3 && recovery === "verified replacement" ? "done" : "running" };
        },
        cancel,
      },
    }, "antigravity", {
      show: async () => true, logMeta: {}, route: { cli: false, useStoredKey },
      switchedTo: () => polls >= 3 && recovery === "Gemini key"
        ? { provider: "antigravity", model: "gemini", credentialId: "default" } : null,
    }, async () => {
      if (polls >= 3) throw new Error("unexpected extra poll");
      now.mockReturnValue(Date.now() + 31_000);
    });
    expect(useStoredKey).not.toHaveBeenCalled();
    expect(result).toEqual(recovery === "Gemini key"
      ? { kind: "switched", provider: "antigravity", model: "gemini", credentialId: "default" }
      : { kind: "ready", waited: true });
    expect(polls).toBe(3);
    expect(starts).toBe(2);
    expect(cancel).toHaveBeenCalledWith("a_2", expect.any(String));
  });

  it("reuses the waiter's identity on a lost Google start response and releases that waiter", async () => {
    const now = vi.spyOn(Date, "now").mockReturnValue(0);
    const ids: Array<string | undefined> = [];
    const job = { jobId: "a_retry", url: null, needsPastedCode: false, userCode: null, reason: null };
    const cancel = vi.fn(async () => {});
    const result = await waitForSignIn({
      logger, providerReady: async () => "missing",
      remoteSignIn: {
        start: async (_provider, options) => {
          ids.push(options?.waiterId);
          if (ids.length === 1) throw new Error("response lost");
          return { ...job, state: "running" };
        },
        status: async () => ({ ...job, state: "done" }),
        cancel,
      },
    }, "antigravity", { show: async () => true, logMeta: {} }, async ms => { now.mockReturnValue(Date.now() + ms); });
    expect(result).toEqual({ kind: "ready", waited: true });
    expect(ids).toEqual([expect.any(String), ids[0]]);
    expect(cancel).toHaveBeenCalledWith(job.jobId, ids[0]);
  });

  it.each(["claude", "codex"] as const)("requires fresh subscription evidence in the exact retained %s home", async provider => {
    const env = {
      HOME: dir, ADE_HOME: dir, CODEX_HOME: path.join(dir, ".codex"), CLAUDE_CONFIG_DIR: path.join(dir, ".claude"),
      DAEX_CLOUD_INSTANCE_ID: "cloudbox01",
    };
    vi.stubEnv("ADE_HOME", dir);
    const store = getMachineProviderInstanceStore(env);
    const named = store.create({ provider, label: "Other" }).instance;
    const ready = createBrainProviderReady(env);
    const check = (instanceId: string) => ready(provider, { cli: true, subscriptionOnly: true, fresh: true, instanceId });
    const file = path.join(named.configHome, provider === "claude" ? ".credentials.json" : "auth.json");
    fs.mkdirSync(named.configHome, { recursive: true });
    fs.writeFileSync(file, JSON.stringify(provider === "claude"
      ? { claudeAiOauth: { accessToken: "fixture" } } : { auth_mode: "chatgpt", tokens: { access_token: "fixture" } }));
    expect(await check(named.id)).toBe("ready");
    expect(await check(provider)).toBe("missing");
    expect(await check("removed")).toBe("missing");
    const gateway = path.join(named.configHome, provider === "claude" ? "settings.json" : "config.toml");
    fs.writeFileSync(gateway, provider === "claude" ? JSON.stringify({ apiKeyHelper: "unused" }) : 'model_provider = "ollama"');
    expect(await check(named.id)).toBe("missing");
    fs.unlinkSync(gateway);
    fs.writeFileSync(file, JSON.stringify({ auth_mode: "apikey", OPENAI_API_KEY: "fixture" }));
    expect(await check(named.id)).toBe("missing");
  });

  it("never spends a stranded Cloud provisioning key on a Chat or CLI worker after restart", async () => {
    const env = { HOME: dir, ADE_HOME: dir, CODEX_HOME: path.join(dir, ".codex"), DAEX_CLOUD_INSTANCE_ID: "cloudbox01" };
    const home = getMachineProviderInstanceStore(env).getDefault("codex")!.configHome;
    fs.mkdirSync(home, { recursive: true });
    const auth = path.join(home, "auth.json");
    const key = JSON.stringify({ auth_mode: "apikey", OPENAI_API_KEY: "synthetic-key" });
    fs.writeFileSync(auth, key);
    const ready = createProviderReady(async () => [], env);
    for (const cli of [true, false]) {
      expect(await ready("codex", { cli })).toMatchObject({ kind: "failed", reasonCode: "unselected-api-key" });
    }
    expect(fs.readFileSync(auth, "utf8")).toBe(key);
    for (const remnant of ["{}", "{", '{"tokens":{"refresh_token":" "}}']) {
      fs.writeFileSync(auth, remnant);
      expect(await ready("codex", { cli: true })).toBe("missing");
      expect(await readCliLaunchSignIn("codex", env)).toBe("signed-out");
    }
    fs.writeFileSync(path.join(home, "config.toml"), 'model_provider = "ollama"\n');
    expect(await ready("codex", { cli: true })).toBe("ready");
    expect(await readCliLaunchSignIn("codex", env)).toBe("signed-in");
    fs.unlinkSync(path.join(home, "config.toml"));
    fs.writeFileSync(auth, JSON.stringify({ auth_mode: "chatgpt", tokens: { access_token: "example" } }));
    expect(await ready("codex", { cli: true })).toBe("ready");
    expect(await ready("codex", { cli: false })).toMatchObject({ kind: "failed", reasonCode: "subscription-cli-only" });
  });

  it("isolates a real named secondary Codex account from ambient OPENAI_API_KEY in both CLI and SDK chat modes", async () => {
    const adeHome = path.join(dir, ".ade");
    const codexHome = path.join(dir, ".codex");
    const env = {
      HOME: dir,
      ADE_HOME: adeHome,
      CODEX_HOME: codexHome,
      OPENAI_API_KEY: "sk-ambient-base-only",
    };
    const secondary = getMachineProviderInstanceStore(env).create({ provider: "codex", label: "Work" }).instance;
    const ready = createProviderReady(async () => [], env);
    expect(await ready("codex", { instanceId: "codex", cli: true })).toBe("ready");
    expect(await ready("codex", { instanceId: "codex", cli: false })).toBe("ready");
    expect(await ready("codex", { instanceId: secondary.id, cli: true })).toBe("missing");
    expect(await ready("codex", { instanceId: secondary.id, cli: false })).toBe("missing");
  });

  it("isolates a secondary Codex default account from ambient OPENAI_API_KEY, honors explicit base codex checks, and accepts config.toml custom routes", async () => {
    const adeHome = path.join(dir, ".ade");
    const codexHome = path.join(dir, ".codex");
    const baseEnv = {
      HOME: dir,
      ADE_HOME: adeHome,
      CODEX_HOME: codexHome,
    };
    const store = getMachineProviderInstanceStore(baseEnv);
    const secondary = store.create({ provider: "codex", label: "Work" }).instance;
    store.setDefault(secondary.id);

    // 1. When a secondary Codex account is the machine default and instanceId is omitted,
    //    ambient OPENAI_API_KEY must NOT satisfy readiness in either CLI or SDK chat mode,
    //    while explicit instanceId: "codex" still targets the base account.
    const ambientReady = createProviderReady(async () => [], { ...baseEnv, OPENAI_API_KEY: "sk-ambient-base-only" });
    expect(await ambientReady("codex", { cli: true })).toBe("missing");
    expect(await ambientReady("codex", { cli: false })).toBe("missing");
    expect(await ambientReady("codex", { instanceId: "codex", cli: true })).toBe("ready");
    expect(await ambientReady("codex", { instanceId: "codex", cli: false })).toBe("ready");

    // 2. Explicit instanceId: "codex" checks the base Codex home rather than
    //    falling through to a non-base machine default (secondary).
    fs.mkdirSync(secondary.configHome, { recursive: true });
    fs.writeFileSync(path.join(secondary.configHome, "auth.json"), JSON.stringify({ tokens: { refresh_token: "sec-tok" } }), "utf8");
    const readyDefaultSecondary = createProviderReady(async () => [], baseEnv);
    expect(await readyDefaultSecondary("codex", { cli: true })).toBe("ready");
    expect(await readyDefaultSecondary("codex", { instanceId: "codex", cli: true })).toBe("missing");

    // 3. Valid non-OpenAI config.toml routes satisfy Codex Cloud readiness in CLI and SDK chat modes.
    fs.mkdirSync(codexHome, { recursive: true });
    fs.writeFileSync(path.join(codexHome, "config.toml"), 'model_provider = "ollama"\n', "utf8");
    expect(await readyDefaultSecondary("codex", { instanceId: "codex", cli: true })).toBe("ready");
    expect(await readyDefaultSecondary("codex", { instanceId: "codex", cli: false })).toBe("ready");
  });

  it.each(["claude", "codex"])("requires explicit selection for an opted-out %s key and refuses a rejected one", async provider => {
    const apiKeys = await import("../../../../desktop/src/main/services/ai/apiKeyStore");
    const harness = await import("../../../../desktop/src/main/services/chat/harnessPresetLaunch");
    const row = { provider: provider === "claude" ? "anthropic" : "openai", credentialId: "default",
      label: "Key", source: "store" as const, createdAt: "", updatedAt: "", useWhenSignedOut: false };
    const summary = vi.spyOn(apiKeys, "getApiCredentialSummary").mockReturnValue(row);
    vi.spyOn(harness, "resolveLaunchBrain").mockReturnValue({ status: "ready", provider, instanceId: null, env: {} } as never);
    const env = { HOME: dir, ADE_HOME: dir, CODEX_HOME: path.join(dir, ".codex"), CLAUDE_CONFIG_DIR: path.join(dir, ".claude") };
    const sources = await import("../../../../desktop/src/main/services/ai/providerCredentialSources");
    vi.spyOn(sources, "probeClaudeKeychainLogin").mockResolvedValue("absent");
    const ready = createProviderReady(async () => [], env);
    const route = { cli: false, useStoredKey: vi.fn() };
    expect(await ready(provider, route)).toBe("missing");
    expect(route.useStoredKey).not.toHaveBeenCalled();
    expect(await ready(provider, { ...route, preferApiKey: true })).toBe("ready");
    expect(route.useStoredKey).toHaveBeenCalledWith("default");
    expect(await ready(provider, { ...route, credentialId: "default" })).toBe("ready");
    summary.mockReturnValue({ ...row, rejectedAt: new Date().toISOString() });
    const independent = createProviderReady(async () => [], { ...env,
      ...(provider === "claude" ? { CLAUDE_CODE_USE_BEDROCK: "1" } : { OPENAI_API_KEY: "independent", CODEX_HOME: dir }) });
    expect(await independent(provider, { cli: false })).toBe("ready");
    expect(await ready(provider, { ...route, credentialId: "default" })).toMatchObject({ kind: "failed" });
    expect(await ready(provider, { ...route, preferApiKey: true })).toMatchObject({ kind: "failed" });
  });

  it.each(["claude", "codex"] as const)("only binds a stored %s key for new Cloud chats with a separate opt-in", async provider => {
    const env = { HOME: dir, ADE_HOME: dir, CODEX_HOME: path.join(dir, ".codex"), CLAUDE_CONFIG_DIR: path.join(dir, ".claude") };
    const store = getMachineProviderInstanceStore(env);
    const secondary = store.create({ provider, label: "Work" }).instance;
    const keys = await import("../../../../desktop/src/main/services/ai/apiKeyStore");
    const harness = await import("../../../../desktop/src/main/services/chat/harnessPresetLaunch");
    const sources = await import("../../../../desktop/src/main/services/ai/providerCredentialSources");
    vi.spyOn(sources, "probeClaudeKeychainLogin").mockResolvedValue("absent");
    const row = {
      provider: provider === "codex" ? "openai" : "anthropic", credentialId: "default",
      label: "Native", source: "store" as const, createdAt: "", updatedAt: "", useWhenSignedOut: true,
    };
    const summary = vi.spyOn(keys, "getApiCredentialSummary").mockReturnValue(row);
    vi.spyOn(harness, "resolveLaunchBrain").mockReturnValue({ status: "ready", provider, instanceId: null, env: {} } as never);
    const ready = createProviderReady(async () => [], env);
    const useStoredKey = vi.fn();
    const sdk = { cli: false, useStoredKey };
    // Legacy records and the signed-out preference do not authorize Cloud charges.
    expect(await ready(provider, sdk)).toBe("missing");
    expect(useStoredKey).not.toHaveBeenCalled();
    summary.mockReturnValue({ ...row, useForCloudChats: true, useWhenSignedOut: false });
    // A failed account choice must stay on that account, even for the base id.
    for (const instanceId of [provider, secondary.id]) {
      for (const cli of [false, true]) {
        expect(await ready(provider, { instanceId, cli, useStoredKey })).toBe("missing");
      }
    }
    expect(useStoredKey).not.toHaveBeenCalled();
    expect(await ready(provider, { cli: false })).toBe("missing");
    expect(await ready(provider, sdk)).toBe("ready");
    expect(useStoredKey).toHaveBeenCalledWith("default");
    useStoredKey.mockClear();

    if (provider === "codex") {
      fs.mkdirSync(env.CODEX_HOME, { recursive: true });
      fs.writeFileSync(path.join(env.CODEX_HOME, "auth.json"), JSON.stringify({ tokens: { refresh_token: "sub-tok" } }));
    } else {
      Object.assign(env, { CLAUDE_CODE_OAUTH_TOKEN: "sub-tok" });
    }
    // Cloud opted in even when signed in, except for a selected account,
    // a CLI or a restore, which cannot silently adopt another billing route.
    expect(await ready(provider, { cli: false })).toMatchObject({ reasonCode: "subscription-cli-only" });
    expect(await ready(provider, { ...sdk, instanceId: provider })).toMatchObject({ reasonCode: "subscription-cli-only" });
    expect(useStoredKey).not.toHaveBeenCalled();
    expect(await ready(provider, sdk)).toBe("ready");
    expect(useStoredKey).toHaveBeenCalledWith("default");
    useStoredKey.mockClear();
    summary.mockReturnValue(row);
    expect(await ready(provider, sdk)).toMatchObject({ kind: "failed", reasonCode: "subscription-cli-only" });
    expect(useStoredKey).not.toHaveBeenCalled();
    expect(await ready(provider, { cli: true, useStoredKey })).toBe("ready");
    expect(useStoredKey).not.toHaveBeenCalled();
    expect(await ready(provider, { ...sdk, preferApiKey: true })).toBe("ready");
    expect(useStoredKey).toHaveBeenCalledWith("default");
    expect(await ready(provider, { ...sdk, credentialId: "default" })).toBe("ready");
  });

  it.each([
    ["claude", "new"], ["codex", "new"], ["claude", "retry"], ["codex", "retry"], ["codex", "conflicting version"],
  ])("awaits %s SDK login sync and only pins a key on fresh starts (%s)", async (provider, mode) => {
    let synced = false;
    const syncCalls: string[] = [];
    const started: Array<Record<string, any>> = [];
    const reports: Array<Record<string, any>> = [];
    const request = {
      launchId: LAUNCH,
      kind: "chat",
      sizeId: "small",
      project: { origin: "https://github.com/acme/app" },
      disableAutomaticApiKey: mode === "retry",
      lane: { id: "lane-codex-1", name: "Fix" },
      chat: { provider, cloudKeyVersion: mode === "retry" ? undefined : KEY_VERSION, modelId: provider === "codex" ? "openai/gpt-5.4" : "anthropic/claude-sonnet-5", permissions: "default", prompt: "Fix it", messageId: "msg_1" },
      launch: { kind: "chat", chat: { create: {}, message: { text: "Fix it" } } },
    };
    let writes = 0;
    let reconciled = false;
    let firstReadFailed = false;
    // Let the clone finish while the first selection report is still in flight.
    let reportStarted!: () => void;
    let finishReport!: () => void;
    const reporting = new Promise<void>(resolve => { reportStarted = resolve; });
    const launchStarted = new Promise<void>(resolve => { finishReport = resolve; });
    const api = {
      launchStatus: async () => {
        if (writes === 3 && provider === "codex" && !firstReadFailed) {
          firstReadFailed = true;
          throw new Error("temporary status read failure");
        }
        if (writes === 3) reconciled = true;
        const chat = reconciled && provider === "codex" ? {
          ...request.chat, credentialId: "default", cloudKeyVersion: mode === "conflicting version" ? "b".repeat(32) : KEY_VERSION,
        } : request.chat;
        return { launchId: LAUNCH, kind: "chat", state: "joined", request: { ...request, chat }, stages: [] };
      },
      reportLaunchStages: async (_id: string, body: Record<string, any>) => {
        if (body.selectedKey) {
          writes++;
          if (writes === 1) {
            reportStarted();
            await launchStarted;
            throw new Error("connection reset");
          }
          if (writes === 2) throw new CloudApiError("unavailable", "temporary", 503);
          if (writes === 3) {
            if (provider === "codex") reports.push(body);
            throw new CloudApiError("conflict", "conflict", 409);
          }
        }
        reports.push(body);
        return {};
      },
    } as unknown as CloudApiClient;

    await runCloudBootLaunch({
      launchId: LAUNCH,
      joinCode: null,
      instanceId: "codexsdk01",
      stateFile: path.join(dir, "cloud-launch.json"),
      logger,
      api: () => api,
      account: signedInAccount,
      approveHeadless: null,
      setUpProject: async () => {
        if (mode !== "retry") await reporting;
        return { projectId: "proj-1", rootPath: dir };
      },
      launches: async () => ({
        start: async (args, beforeAgent) => {
          finishReport();
          if (mode !== "retry") expect(args.chat?.create).toMatchObject({ credentialId: "default", cloudKeyVersion: KEY_VERSION });
          const finalArgs = beforeAgent ? await beforeAgent(new AbortController().signal) : args;
          if (mode !== "retry") expect(reports).toContainEqual({ selectedKey: { provider, credentialId: "default", cloudKeyVersion: KEY_VERSION } });
          started.push(finalArgs as Record<string, any>);
          return {} as never;
        },
        get: async () => null,
        subscribe: () => () => {},
      }),
      providerReady: async (_provider, opts) => {
        if (!synced) return { kind: "failed", error: "Previously rejected key" };
        opts?.useStoredKey?.("default");
        return "ready";
      },
      waitForProviderLoginSync: async (provider) => {
        syncCalls.push(provider);
        synced = true;
      },
      sleep: async () => {},
    });

    expect(syncCalls).toEqual([provider]);
    expect(reports.some((entry) => entry.state === "waiting_for_sign_in")).toBe(false);
    expect(writes).toBe(mode === "retry" ? 0 : provider === "codex" ? 3 : 4);
    expect(reconciled).toBe(mode !== "retry");
    if (mode === "conflicting version") {
      expect(started).toHaveLength(0);
      expect(reports.some(entry => entry.state === "failed")).toBe(true);
      return;
    }
    const create = started[0].chat.create;
    expect(create.credentialId).toBe(mode === "retry" ? undefined : "default");
    expect(create.cloudKeyVersion).toBe(mode === "retry" ? undefined : KEY_VERSION);
    if (mode === "retry") expect(create.disableAutomaticApiKey).toBe(true);
  });

  it.each([false, true])("propagates a mid-wait Codex refusal before reporting joined (explicit %s)", async explicit => {
    const reports: Array<Record<string, any>> = [];
    let pollCount = 0;
    const baseRequest = {
      launchId: LAUNCH,
      kind: "chat",
      sizeId: "small",
      project: { origin: "https://github.com/acme/app" },
      lane: { id: "lane-codex-2", name: "Fix" },
      chat: { provider: "grok", modelId: "grok/grok-4.7", permissions: "default", prompt: "Fix it", messageId: "msg_2" },
      launch: { kind: "chat", chat: { create: {}, message: { text: "Fix it" } } },
    };
    let currentClock = Date.now();
    vi.spyOn(Date, "now").mockImplementation(() => currentClock);
    const api = {
      launchStatus: async () => {
        pollCount += 1;
        return {
          launchId: LAUNCH,
          kind: "chat",
          state: pollCount === 1 ? "joined" : "waiting_for_sign_in",
          request: pollCount >= 3
            ? { ...baseRequest, chat: { ...baseRequest.chat, provider: "codex", modelId: "openai/gpt-5.4", ...(explicit ? { credentialId: "default" } : {}) } }
            : baseRequest,
          stages: [],
        };
      },
      reportLaunchStages: async (_id: string, body: Record<string, any>) => {
        reports.push(body);
        return {};
      },
    } as unknown as CloudApiClient;

    await runCloudBootLaunch({
      launchId: LAUNCH,
      joinCode: null,
      instanceId: "codexsw001",
      stateFile: path.join(dir, "cloud-launch.json"),
      logger,
      api: () => api,
      account: signedInAccount,
      approveHeadless: null,
      setUpProject: async () => ({ projectId: "proj-1", rootPath: dir }),
      launches: async () => ({
        start: async (args, beforeAgent) => {
          if (beforeAgent) await beforeAgent(new AbortController().signal);
          throw new Error("should not start");
        },
        get: async () => null,
        subscribe: () => () => {},
      }),
      providerReady: async (provider, route) => {
        if (provider === "codex" && route?.credentialId === "default") throw new Error("Selected key was rejected.");
        return "missing";
      },
      sleep: async (ms) => { currentClock += Math.max(ms, 31_000); },
    });

    const waitIndex = reports.findIndex((entry) => entry.state === "waiting_for_sign_in");
    expect(waitIndex).toBeGreaterThanOrEqual(0);
    expect(reports.slice(waitIndex + 1).some((entry) => entry.state === "joined")).toBe(false);
    expect(reports.some((entry) => entry.state === "failed" && (explicit ? /Selected key was rejected/ : /CLI session/i).test(String(entry.error ?? "")))).toBe(true);
  });

  it("surfaces persistent key errors and respects cancellation after Codex SDK login sync", async () => {
    const request = {
      launchId: LAUNCH,
      kind: "chat",
      sizeId: "small",
      project: { origin: "https://github.com/acme/app" },
      lane: { id: "lane-codex-3", name: "Fix" },
      chat: { provider: "codex", modelId: "openai/gpt-5.4", permissions: "default", prompt: "Fix it", messageId: "msg_3" },
      launch: { kind: "chat", chat: { create: {}, message: { text: "Fix it" } } },
    };

    // 1. A refusal that survives the initial vault sync stops the chat.
    const invalidReports: Array<Record<string, any>> = [];
    const invalidSync = vi.fn(async () => {});
    const invalidStart = vi.fn();
    await runCloudBootLaunch({
      launchId: LAUNCH,
      joinCode: null,
      instanceId: "codexinv01",
      stateFile: path.join(dir, "cloud-launch-inv.json"),
      logger,
      api: () => ({
        launchStatus: async () => ({ launchId: LAUNCH, kind: "chat", state: "joined", request, stages: [] }),
        reportLaunchStages: async (_id: string, body: Record<string, any>) => { invalidReports.push(body); return {}; },
      }) as unknown as CloudApiClient,
      account: signedInAccount,
      approveHeadless: null,
      setUpProject: async () => ({ projectId: "proj-1", rootPath: dir }),
      launches: async () => ({
        start: async (args, beforeAgent) => {
          if (beforeAgent) await beforeAgent(new AbortController().signal);
          invalidStart(args);
          return {} as never;
        },
        get: async () => null,
        subscribe: () => () => {},
      }),
      providerReady: async () => ({ kind: "failed", error: "Saved key is missing." }),
      waitForProviderLoginSync: invalidSync,
      sleep: async () => {},
    });
    expect(invalidSync).toHaveBeenCalledOnce();
    expect(invalidStart).not.toHaveBeenCalled();
    expect(invalidReports.some((entry) => entry.state === "failed" && /Saved key is missing\./.test(String(entry.error ?? "")))).toBe(true);

    // 2. Cancelling while waitForProviderLoginSync("codex") runs stops before starting the agent.
    let statusCalls = 0;
    const cancelledStart = vi.fn();
    await runCloudBootLaunch({
      launchId: LAUNCH,
      joinCode: null,
      instanceId: "codexcan01",
      stateFile: path.join(dir, "cloud-launch-can.json"),
      logger,
      api: () => ({
        launchStatus: async () => {
          statusCalls += 1;
          return { launchId: LAUNCH, kind: "chat", state: statusCalls === 1 ? "joined" : "cancelled", request, stages: [] };
        },
        reportLaunchStages: async () => ({}),
      }) as unknown as CloudApiClient,
      account: signedInAccount,
      approveHeadless: null,
      setUpProject: async () => ({ projectId: "proj-1", rootPath: dir }),
      launches: async () => ({
        start: async (args, beforeAgent) => {
          if (beforeAgent) await beforeAgent(new AbortController().signal);
          cancelledStart(args);
          return {} as never;
        },
        get: async () => null,
        subscribe: () => () => {},
      }),
      providerReady: async () => "missing",
      waitForProviderLoginSync: async () => {},
      sleep: async () => {},
    });
    expect(cancelledStart).not.toHaveBeenCalled();
  });
});

describe("Cloud Chat subscription and key routes (the CLI-only rule)", () => {
  let dir: string;
  beforeEach(() => {
    resetSharedProviderInstanceStoresForTests();
    dir = fs.mkdtempSync(path.join(os.tmpdir(), "ade-cli-only-"));
  });
  afterEach(async () => {
    const { setCloudClaudeSwitchReader } = await import("../../../../desktop/src/main/services/adeCloud/cloudClaudeSwitch");
    setCloudClaudeSwitchReader(null);
    vi.unstubAllEnvs();
    resetSharedProviderInstanceStoresForTests();
    vi.restoreAllMocks();
    fs.rmSync(dir, { recursive: true, force: true });
  });

  const claudeSwitch = async (enabled: boolean) => {
    const { setCloudClaudeSwitchReader } = await import("../../../../desktop/src/main/services/adeCloud/cloudClaudeSwitch");
    vi.stubEnv("ADE_CLOUD_INSTANCE_ID", "cloudbox01");
    setCloudClaudeSwitchReader(async () => ({ signIns: [{ id: "claude-setup", enabled }] }));
  };
  const claudeEnv = (): NodeJS.ProcessEnv => ({
    HOME: dir, ADE_HOME: dir, CODEX_HOME: path.join(dir, ".codex"), CLAUDE_CONFIG_DIR: path.join(dir, ".claude"),
  });
  const writeClaudeLogin = (configHome: string) => {
    fs.mkdirSync(configHome, { recursive: true });
    fs.writeFileSync(path.join(configHome, ".credentials.json"), JSON.stringify({ claudeAiOauth: { accessToken: "sub-tok" } }));
  };
  const noKeychainLogin = async () => {
    const sources = await import("../../../../desktop/src/main/services/ai/providerCredentialSources");
    vi.spyOn(sources, "probeClaudeKeychainLogin").mockResolvedValue("absent");
  };
  const rejectedKey = (provider: "claude" | "codex") => ({
    provider: provider === "codex" ? "openai" : "anthropic", credentialId: "default", label: "Key",
    source: "store" as const, createdAt: "", updatedAt: "", useWhenSignedOut: true, rejectedAt: new Date().toISOString(),
  });
  const chatRequest = (provider: string, extra: Record<string, unknown> = {}) => ({
    launchId: LAUNCH,
    kind: "chat",
    sizeId: "small",
    project: { origin: "https://github.com/acme/app" },
    lane: { id: "lane-cli-only-1", name: "Fix" },
    chat: { provider, modelId: provider === "codex" ? "openai/gpt-5.4" : "anthropic/claude-sonnet-5", permissions: "default", prompt: "Fix it", messageId: "msg_cli_only" },
    launch: { kind: "chat", chat: { create: {}, message: { text: "Fix it" } } },
    ...extra,
  });
  /** Boots one launch with its own readiness and returns what it reported and whether its agent started. */
  async function bootLaunch(request: Record<string, unknown>, providerReady: CloudBootLaunchDeps["providerReady"]) {
    const reports: Array<Record<string, any>> = [];
    const started: Array<Record<string, any>> = [];
    const api = {
      launchStatus: async () => ({ launchId: LAUNCH, kind: "chat", state: "joined", request, stages: [] }),
      savedChat: async () => null,
      savedSession: async () => null,
      reportLaunchStages: async (_id: string, body: Record<string, any>) => {
        reports.push(body);
        return {};
      },
    } as unknown as CloudApiClient;
    await runCloudBootLaunch({
      launchId: LAUNCH,
      joinCode: null,
      instanceId: "clionly0001",
      stateFile: path.join(dir, "cloud-launch-cli-only.json"),
      logger,
      api: () => api,
      account: signedInAccount,
      approveHeadless: null,
      setUpProject: async () => ({ projectId: "proj-1", rootPath: dir }),
      providerReady,
      launches: async () => ({
        start: async (args, beforeAgent) => {
          if (beforeAgent) await beforeAgent(new AbortController().signal);
          started.push(args as Record<string, any>);
          return {} as never;
        },
        get: async () => null,
        subscribe: () => () => {},
      }),
      sleep: async () => {},
    });
    return { reports, started };
  }

  it.each([
    { kind: "chat", continuing: false, modelId: "opencode/opencode/glm-5" },
    { kind: "cli", continuing: false, modelId: "opencode/opencode-go/glm-5" },
    { kind: "chat", continuing: true, modelId: "opencode-go/glm-5" },
    { kind: "cli", continuing: true, modelId: "opencode/glm-5" },
  ])("refuses unbound $modelId before sign-in or key fallback ($kind, continuing=$continuing)", async ({ kind, continuing, modelId }) => {
    const keys = await import("../../../../desktop/src/main/services/ai/apiKeyStore");
    const lookup = vi.spyOn(keys, "getApiCredentialSummary").mockReturnValue(null);
    const detect = vi.fn(async () => []);
    const ready = createProviderReady(detect, { OPENROUTER_API_KEY: "fixture", OPENCODE_API_KEY: "fixture" });
    const { chat, ...request } = chatRequest("opencode");
    const target = { ...chat, modelId };
    const { started, reports } = await bootLaunch({
      ...request, kind: kind === "cli" ? "lane" : "chat",
      ...(kind === "cli" && !continuing ? { cli: target, launch: { kind, cli: {} } } : { chat: target }),
      ...(continuing ? { continueChat: { machineKey: "machine-old", chatId: "chat-1", kind } } : {}),
    }, ready);
    expect(started).toHaveLength(0);
    expect(reports.some(row => row.state === "waiting_for_sign_in")).toBe(false);
    expect(reports).toContainEqual(expect.objectContaining({ state: "failed", error: expect.stringContaining("Console") }));
    expect(lookup).not.toHaveBeenCalled();
    expect(detect).not.toHaveBeenCalled();
  });

  it.each(["same", "replacement", "unversioned"])("checks an explicit CLI worker key again after clone (%s)", async scenario => {
    const { chat, ...request } = chatRequest("claude");
    const keys = await import("../../../../desktop/src/main/services/ai/apiKeyStore");
    const harness = await import("../../../../desktop/src/main/services/chat/harnessPresetLaunch");
    vi.spyOn(harness, "resolveLaunchBrain").mockReturnValue({ status: "ready", provider: "claude", instanceId: null, env: {} } as never);
    const original = { ...rejectedKey("claude"), rejectedAt: null, useForCloudChats: false, keyVersion: KEY_VERSION };
    const summary = vi.spyOn(keys, "getApiCredentialSummary").mockReturnValue(original);
    const ready = createProviderReady(async () => [], claudeEnv());
    const { started } = await bootLaunch({
      ...request, kind: "lane", madeBy: { kind: "agent", agent: "automation" },
      cli: { ...chat, cloudKeyVersion: scenario === "unversioned" ? undefined : KEY_VERSION },
      launch: { kind: "cli", cli: { credentialId: "default" } },
    }, async (provider, options) => {
      const result = await ready(provider, options);
      if (scenario === "replacement") summary.mockReturnValue({ ...original, keyVersion: "b".repeat(32) });
      return result;
    });
    if (scenario === "same") {
      expect(started[0]?.cli).toMatchObject({ credentialId: "default", inheritedUnattended: true, cloudKeyVersion: KEY_VERSION });
    } else expect(started).toHaveLength(0);
  });

  it.each(["claude", "codex", "antigravity", "grok"])("refuses a replacement %s key after automatic selection during setup", async provider => {
    const keys = await import("../../../../desktop/src/main/services/ai/apiKeyStore");
    const harness = await import("../../../../desktop/src/main/services/chat/harnessPresetLaunch");
    vi.spyOn(harness, "resolveLaunchBrain").mockReturnValue({ status: "ready", provider, instanceId: null, env: {} } as never);
    const original = { provider: provider === "claude" ? "anthropic" : provider === "codex" ? "openai" : provider === "grok" ? "xai" : "antigravity-gemini",
      credentialId: "default", keyVersion: KEY_VERSION, useForCloudChats: true, source: "store" as const,
      label: "Key", createdAt: "", updatedAt: "" };
    const summary = vi.spyOn(keys, "getApiCredentialSummary").mockReturnValue(original);
    vi.spyOn(keys, "getApiCredentialKey").mockReturnValue("computer-key");
    const ready = createProviderReady(async () => [], claudeEnv());
    const request = chatRequest(provider);
    const { reports, started } = await bootLaunch({
      ...request, chat: { ...request.chat, cloudKeyVersion: KEY_VERSION },
    }, async (name, route) => {
      const result = await ready(name, route);
      summary.mockReturnValue({ ...original, keyVersion: "b".repeat(32), useForCloudChats: false });
      return result;
    });
    expect(reports).toContainEqual({ selectedKey: { provider, credentialId: "default", cloudKeyVersion: KEY_VERSION } });
    expect(started).toHaveLength(0);
    expect(reports.some(entry => entry.state === "failed" && /key changed/.test(entry.error))).toBe(true);
  });

  it.each(["claude", "codex"])("does not count an unbound %s environment key as a Cloud login", async provider => {
    await noKeychainLogin();
    const env = { ...claudeEnv(), DAEX_CLOUD_INSTANCE_ID: "cloudbox01", ANTHROPIC_API_KEY: "ambient", OPENAI_API_KEY: "ambient" };
    const ready = createProviderReady(async () => [], env);
    expect(await ready(provider, { cli: true })).toBe("missing");
    expect(env).toMatchObject({ ANTHROPIC_API_KEY: "ambient", OPENAI_API_KEY: "ambient" });
  });

  it.each([
    { env: { ANTHROPIC_BASE_URL: "https://gateway.example.org", ANTHROPIC_AUTH_TOKEN: "fixture" } },
    { apiKeyHelper: "fixture-helper" },
  ])("lets Claude Code handle its configured Cloud route without claiming a saved login", async settings => {
    await noKeychainLogin();
    const env: NodeJS.ProcessEnv = { ...claudeEnv(), DAEX_CLOUD_INSTANCE_ID: "cloudbox01" };
    const home = env.CLAUDE_CONFIG_DIR!;
    fs.mkdirSync(home, { recursive: true });
    const file = path.join(home, "settings.json");
    fs.writeFileSync(file, JSON.stringify(settings));
    const useStoredKey = vi.fn();
    const ready = createProviderReady(async () => [], env);
    expect(await ready("claude", { cli: true, useStoredKey })).toBe("ready");
    expect(useStoredKey).not.toHaveBeenCalled();
    expect(await readCliLaunchSignIn("claude", env)).toBe("unknown");
    const projectRoot = path.join(dir, "lane");
    fs.mkdirSync(path.join(projectRoot, ".claude"), { recursive: true });
    fs.renameSync(file, path.join(projectRoot, ".claude", "settings.local.json"));
    expect(await readCliLaunchSignIn("claude", env)).toBe("signed-out");
    expect(await readCliLaunchSignIn("claude", env, { projectRoot })).toBe("unknown");
  });

  it("refuses a non-default Claude subscription on an SDK route and keeps it ready on its CLI route", async () => {
    await noKeychainLogin();
    const env = claudeEnv();
    const secondary = getMachineProviderInstanceStore(env).create({ provider: "claude", label: "Work" }).instance;
    writeClaudeLogin(secondary.configHome);
    const ready = createProviderReady(async () => [], env);
    expect(await ready("claude", { instanceId: secondary.id, cli: false })).toMatchObject({ kind: "failed", reasonCode: "subscription-cli-only" });
    expect(await ready("claude", { instanceId: secondary.id, cli: true })).toBe("ready");
  });

  it("keeps a named Claude subscription separate from the base Bedrock route", async () => {
    await noKeychainLogin();
    const env = { ...claudeEnv(), CLAUDE_CODE_USE_BEDROCK: "1" };
    const secondary = getMachineProviderInstanceStore(env).create({ provider: "claude", label: "Work" }).instance;
    writeClaudeLogin(secondary.configHome);
    const ready = createProviderReady(async () => [], env);
    expect(await ready("claude", { instanceId: secondary.id, cli: false })).toMatchObject({ reasonCode: "subscription-cli-only" });
    expect(await ready("claude", { instanceId: "claude", cli: false })).toBe("ready");
    expect(await ready("claude", { instanceId: secondary.id, cli: true })).toBe("ready");
  });

  it.each(["claude", "codex"] as const)("refuses a signed-in %s subscription on an SDK route, and keeps its CLI route ready", async provider => {
    await noKeychainLogin();
    const env = claudeEnv();
    if (provider === "claude") {
      writeClaudeLogin(path.join(dir, ".claude"));
    } else {
      fs.mkdirSync(env.CODEX_HOME!, { recursive: true });
      fs.writeFileSync(path.join(env.CODEX_HOME!, "auth.json"), JSON.stringify({ tokens: { refresh_token: "sub-tok" } }));
    }
    const ready = createProviderReady(async () => [], env);
    expect(await ready(provider, { cli: false })).toMatchObject({ kind: "failed", reasonCode: "subscription-cli-only" });
    expect(await ready(provider, { cli: true })).toBe("ready");
  });

  it.each(["claude", "codex"] as const)("refuses a rejected stored %s key on an SDK route instead of skipping it silently", async provider => {
    const keys = await import("../../../../desktop/src/main/services/ai/apiKeyStore");
    await noKeychainLogin();
    vi.spyOn(keys, "getApiCredentialSummary").mockReturnValue({ ...rejectedKey(provider), useForCloudChats: true });
    const ready = createProviderReady(async () => [], claudeEnv());
    expect(await ready(provider, { cli: false, useStoredKey: vi.fn() })).toMatchObject({
      kind: "failed", reasonCode: "key-ineligible", error: expect.stringMatching(/rejected API key/),
    });
    // A CLI keeps its sign-in card; only the SDK route refuses outright.
    expect(await ready(provider, { cli: true, useStoredKey: vi.fn() })).toBe("missing");
  });

  it("starts an interactive Claude chat on the signed-in computer when Cloud Chat is enabled", async () => {
    await claudeSwitch(true);
    await noKeychainLogin();
    writeClaudeLogin(path.join(dir, ".claude"));
    const { started } = await bootLaunch(chatRequest("claude"), createProviderReady(async () => [], claudeEnv()));
    expect(started).toHaveLength(1);
    expect(started[0]?.chat?.create?.credentialId).toBeUndefined();
  });

  it("refuses a signed-in Claude subscription at boot, before the agent starts", async () => {
    await noKeychainLogin();
    writeClaudeLogin(path.join(dir, ".claude"));
    const { reports, started } = await bootLaunch(chatRequest("claude"), createProviderReady(async () => [], claudeEnv()));
    expect(started).toEqual([]);
    expect(reports).toContainEqual(expect.objectContaining({ state: "failed", error: expect.stringMatching(/can only run in a CLI session/) }));
  });

  it("keeps a continued Claude CLI on its CLI route, so its subscription is ready", async () => {
    await noKeychainLogin();
    writeClaudeLogin(path.join(dir, ".claude"));
    const ready = createProviderReady(async () => [], claudeEnv());
    const seen: Array<{ cli: boolean | undefined; result: unknown }> = [];
    const { reports } = await bootLaunch(
      chatRequest("claude", {
        kind: "lane",
        continueChat: { machineKey: "machine-old", chatId: "chat-cli-1", kind: "cli" },
      }),
      async (provider, route) => {
        const result = await ready(provider, route);
        seen.push({ cli: route?.cli, result });
        return result;
      },
    );
    expect(seen.length).toBeGreaterThan(0);
    expect(seen.every(entry => entry.cli === true && entry.result === "ready")).toBe(true);
    expect(reports.some(entry => /can only run in a CLI session/.test(String(entry.error ?? "")))).toBe(false);
  });

  it("starts on the added Claude account that was chosen, and never on another one", async () => {
    const work = "claude-cloud-work1234";
    const { encodeCloudSignIn } = await import("../../../../desktop/src/shared/cloudSignIns");
    const { setCloudClaudeSwitchReader } = await import("../../../../desktop/src/main/services/adeCloud/cloudClaudeSwitch");
    const env = claudeEnv();
    await claudeSwitch(true);
    await noKeychainLogin();
    // This computer's own login works, and must not stand in for the chosen account.
    writeClaudeLogin(path.join(dir, ".claude"));
    const request = chatRequest("claude", {
      launch: { kind: "chat", chat: { create: { instanceId: work }, message: { text: "Fix it" } } },
    });
    const vault = {
      sync: async () => "ready",
      get: (_scope: string, _kind: string, key: string) =>
        key === "cloud-claude-setup-v1." + work ? encodeCloudSignIn("sk-ant-oat01-" + "w".repeat(48), 1, "Work") : null,
    };
    const ready = createProviderReady(async () => [], env, undefined, undefined, async () => vault);
    const missing = await bootLaunch(request, ready);
    expect(missing.started).toEqual([]);
    expect(missing.reports).toContainEqual(expect.objectContaining({ state: "failed", error: expect.stringContaining("choose another account") }));

    fs.rmSync(path.join(dir, "cloud-launch-cli-only.json"), { force: true });
    setCloudClaudeSwitchReader(
      async () => ({ signIns: [{ id: "claude-setup", enabled: true, accounts: [{ id: work, name: "Work", savedAt: 1 }] }] }),
      getMachineProviderInstanceStore(env).syncCloudTokens,
    );
    const { started } = await bootLaunch(request, ready);
    expect(started).toHaveLength(1);
    expect(started[0]?.chat?.create?.instanceId).toBe(work);
  });

  it.each([true, false])("refuses a continued chat on a named account at boot (subscription chat=%s)", async (enabled) => {
    await claudeSwitch(enabled);
    await noKeychainLogin();
    writeClaudeLogin(path.join(dir, ".claude"));
    const { reports, started } = await bootLaunch(
      chatRequest("claude", {
        continueChat: { machineKey: "machine-old", chatId: "chat-named-1", kind: "chat" },
        launch: { kind: "chat", chat: { create: { instanceId: "claude-work-1" }, message: { text: "Fix it" } } },
      }),
      createProviderReady(async () => [], claudeEnv()),
    );
    expect(started).toEqual([]);
    expect(reports).toContainEqual(expect.objectContaining({ state: "failed", error: expect.stringMatching(/named Claude account/) }));
  });

  it.each([
    { targetProvider: "grok", targetModel: "xai/grok-4.7", readyAfterSync: true },
    { targetProvider: "grok", targetModel: "xai/grok-4.7", readyAfterSync: false },
    { targetProvider: "antigravity", targetModel: "gemini-3.1-pro", readyAfterSync: true },
  ] as const)("syncs logins and verifies explicit Cloud key after mid-sign-in switch to $targetProvider (ready: $readyAfterSync)", async ({ targetProvider, targetModel, readyAfterSync }) => {
    let clock = 1_700_000_000_000;
    vi.spyOn(Date, "now").mockImplementation(() => clock);
    const syncedProviders: string[] = [];
    const reports: Array<Record<string, any>> = [];
    const createdArgs: unknown[] = [];
    let switched = false;
    let synced = false;
    await runCloudBootLaunch({
      launchId: LAUNCH,
      joinCode: null,
      instanceId: "bgswitch1234",
      stateFile: path.join(dir, "cloud-launch.json"),
      logger,
      api: () => ({
        launchStatus: async () => {
          const base = chatRequest("kimi", { chat: { provider: "kimi", modelId: "kimi/k2", permissions: "default", prompt: "Fix it", messageId: "msg_switch_1" } });
          const chat = switched
            ? {
                ...base.chat,
                provider: targetProvider,
                modelId: targetModel,
                credentialId: "default" as const,
                cloudKeyVersion: KEY_VERSION,
                switchedFrom: { provider: "kimi", modelId: "kimi/k2" },
              }
            : base.chat;
          return { launchId: LAUNCH, kind: "chat", state: switched ? "waiting_for_sign_in" : "joined", request: { ...base, chat }, stages: [] };
        },
        reportLaunchStages: async (_id: string, update: Record<string, any>) => {
          reports.push(update);
          if (update.state === "waiting_for_sign_in") switched = true;
          return {};
        },
        launchMessages: async () => ({ messages: [] }),
      }) as unknown as CloudApiClient,
      account: signedInAccount,
      approveHeadless: null,
      waitForProviderLoginSync: async (provider) => {
        syncedProviders.push(provider);
        if (provider === targetProvider) synced = true;
      },
      providerReady: async (provider, route) => {
        if (provider === "kimi") return "missing";
        if (provider === targetProvider && route?.credentialId === "default" && route?.cloudKeyVersion === KEY_VERSION) {
          return synced && readyAfterSync ? "ready" : "unknown";
        }
        return "missing";
      },
      setUpProject: async () => ({ projectId: "project-1", rootPath: dir }),
      launches: async () => ({
        start: async (args, beforeAgent) => {
          const finalArgs = await beforeAgent?.(new AbortController().signal);
          createdArgs.push(finalArgs ?? args);
          return { launchId: LAUNCH, kind: "chat", phase: "completed", laneId: "lane-1", laneName: "Fix", sessionId: LAUNCH, sessionCreated: true, agentStarted: true, laneCreated: true, stages: [], error: null } as never;
        },
        get: async () => ({ launchId: LAUNCH, kind: "chat", phase: "completed", laneId: "lane-1", laneName: "Fix", sessionId: LAUNCH, sessionCreated: true, agentStarted: true, laneCreated: true, stages: [], error: null }) as never,
        cancelKeepingLane: async () => {},
        subscribe: () => () => {},
      }),
      sleep: async (ms) => { clock += Math.max(ms, 20_000); },
    });
    expect(syncedProviders).toContain(targetProvider);
    if (readyAfterSync) {
      expect(createdArgs).toHaveLength(1);
      expect(createdArgs[0]).toMatchObject({
        provider: targetProvider,
        modelId: targetModel,
        chat: { create: { provider: targetProvider, modelId: targetModel, credentialId: "default", cloudKeyVersion: KEY_VERSION } },
      });
      expect(reports).toContainEqual(expect.objectContaining({ state: "done" }));
    } else {
      expect(createdArgs).toHaveLength(0);
      expect(reports.at(-1)).toMatchObject({ state: "failed", error: expect.stringContaining("Cloud API key is unavailable") });
    }
  });
});
