import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { CloudApiError, type CloudApiClient } from "../../../../desktop/src/shared/cloudApiClient";
import { getMachineProviderInstanceStore, resetSharedProviderInstanceStoresForTests } from "../providerInstances/providerInstanceStore";
import { runCloudBootLaunch, type CloudBootLaunchDeps } from "./cloudBootLaunch";
import { createProviderReady, waitForSignIn } from "./cloudLaunchSignInWait";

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
    vi.restoreAllMocks();
    fs.rmSync(dir, { recursive: true, force: true });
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
    expect(await ready("antigravity", { cli: false })).toBe("ready");
    expect(auth.pointAntigravitySettingsAtGoogle()).toBe("switched");
    expect(await ready("antigravity")).toBe("missing");
    fs.writeFileSync(path.join(auth.antigravityCliDir(), auth.ANTIGRAVITY_TOKEN_FILE), "native");
    expect(await ready("antigravity")).toBe("ready");
    const keys = await import("../../../../desktop/src/main/services/ai/apiKeyStore");
    const row = { provider: "antigravity-gemini", credentialId: "default", label: "Gemini",
      source: "store" as const, createdAt: "", updatedAt: "", useWhenSignedOut: false };
    const summary = vi.spyOn(keys, "getApiCredentialSummary").mockReturnValue(row);
    const selected = { cli: false, credentialId: "default" };
    expect(await ready("antigravity", selected)).toMatchObject({ kind: "failed" });
    fs.writeFileSync(settings, JSON.stringify({ auth: { type: "gemini-api-key" } }));
    expect(await ready("antigravity", { cli: false })).toMatchObject({ kind: "failed" });
    expect(await ready("antigravity", selected)).toBe("ready");
    vi.spyOn(keys, "getApiCredentialKey").mockReturnValue("computer-key");
    const cloudEnv = { HOME: dir, DAEX_CLOUD_INSTANCE_ID: "cloudbox01", GEMINI_API_KEY: "dedicated-cloud-key" };
    const cloud = createProviderReady(async () => [], cloudEnv);
    expect(await cloud("antigravity", { cli: false })).toBe("ready");
    summary.mockReturnValue({ ...row, rejectedAt: new Date().toISOString() });
    expect(await ready("antigravity", selected)).toMatchObject({ kind: "failed" });
    const useStoredKey = vi.fn();
    expect(await cloud("antigravity", { ...selected, useStoredKey })).toBe("ready");
    expect(await cloud("antigravity", { cli: false })).toBe("ready");
    expect(useStoredKey).not.toHaveBeenCalled();
    expect(await cloud("antigravity", { cli: false, useStoredKey })).toBe("ready");
    expect(useStoredKey).toHaveBeenCalledWith("default");
    fs.writeFileSync(settings, JSON.stringify({ auth: { type: "oauth-personal" } }));
    expect(await cloud("antigravity", { cli: false, useStoredKey })).toBe("ready");
    fs.writeFileSync(settings, JSON.stringify({ auth: { type: "agent-platform" } }));
    expect(await cloud("antigravity", { cli: false, useStoredKey })).toBe("ready");
    expect(useStoredKey).toHaveBeenCalledOnce();
    fs.writeFileSync(settings, JSON.stringify({ auth: { type: "gemini-api-key" } }));
    cloudEnv.GEMINI_API_KEY = "computer-key";
    expect(await cloud("antigravity", selected)).toMatchObject({ kind: "failed" });
    auth.invalidateAntigravityAuthCache();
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
          if (polls === 3 && recovery === "Gemini key") {
            fs.writeFileSync(path.join(cliDir, "settings.json"), JSON.stringify({ auth: { type: "gemini-api-key" } }));
          }
          return { ...job, jobId, state: polls === 3 && recovery === "verified replacement" ? "done" : "running" };
        },
        cancel,
      },
    }, "antigravity", { show: async () => true, logMeta: {} }, async () => {
      if (polls >= 3) throw new Error("unexpected extra poll");
    });
    expect(result).toEqual({ kind: "ready", waited: true });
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

  it.each(["claude", "codex"] as const)("only auto-binds a stored %s key on an unselected, signed-out new start", async provider => {
    const env = { HOME: dir, ADE_HOME: dir, CODEX_HOME: path.join(dir, ".codex"), CLAUDE_CONFIG_DIR: path.join(dir, ".claude") };
    const store = getMachineProviderInstanceStore(env);
    const secondary = store.create({ provider, label: "Work" }).instance;
    const keys = await import("../../../../desktop/src/main/services/ai/apiKeyStore");
    const harness = await import("../../../../desktop/src/main/services/chat/harnessPresetLaunch");
    const sources = await import("../../../../desktop/src/main/services/ai/providerCredentialSources");
    vi.spyOn(sources, "probeClaudeKeychainLogin").mockResolvedValue("absent");
    vi.spyOn(keys, "getApiCredentialSummary").mockReturnValue({
      provider: provider === "codex" ? "openai" : "anthropic", credentialId: "default",
      label: "Native", source: "store", createdAt: "", updatedAt: "", useWhenSignedOut: true,
    });
    vi.spyOn(harness, "resolveLaunchBrain").mockReturnValue({ status: "ready", provider, instanceId: null, env: {} } as never);
    const ready = createProviderReady(async () => [], env);
    const useStoredKey = vi.fn();
    const sdk = { cli: false, useStoredKey };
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
    expect(await ready(provider, sdk)).toBe("missing");
    expect(await ready(provider, { cli: true, useStoredKey })).toBe("ready");
    expect(useStoredKey).not.toHaveBeenCalled();
    expect(await ready(provider, { ...sdk, preferApiKey: true })).toBe("ready");
    expect(useStoredKey).toHaveBeenCalledWith("default");
    expect(await ready(provider, { ...sdk, credentialId: "default" })).toBe("ready");
  });

  it.each([
    ["claude", "new"], ["codex", "new"], ["claude", "retry"], ["codex", "retry"],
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
      chat: { provider, modelId: provider === "codex" ? "openai/gpt-5.4" : "anthropic/claude-sonnet-5", permissions: "default", prompt: "Fix it", messageId: "msg_1" },
      launch: { kind: "chat", chat: { create: {}, message: { text: "Fix it" } } },
    };
    let writes = 0;
    let reconciled = false;
    let firstReadFailed = false;
    const api = {
      launchStatus: async () => {
        if (writes === 3 && provider === "codex" && !firstReadFailed) {
          firstReadFailed = true;
          throw new Error("temporary status read failure");
        }
        if (writes === 3) reconciled = true;
        const chat = reconciled && provider === "codex" ? { ...request.chat, credentialId: "default" } : request.chat;
        return { launchId: LAUNCH, kind: "chat", state: "joined", request: { ...request, chat }, stages: [] };
      },
      reportLaunchStages: async (_id: string, body: Record<string, any>) => {
        if (body.selectedKey) {
          writes++;
          if (writes === 1) throw new Error("connection reset");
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
      setUpProject: async () => ({ projectId: "proj-1", rootPath: dir }),
      launches: async () => ({
        start: async (args, beforeAgent) => {
          const finalArgs = beforeAgent ? await beforeAgent(new AbortController().signal) : args;
          if (mode !== "retry") expect(reports).toContainEqual({ selectedKey: { provider, credentialId: "default" } });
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
    const create = started[0].chat.create;
    expect(create.credentialId).toBe(mode === "retry" ? undefined : "default");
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
      chat: { provider: "cursor", modelId: "cursor/composer-2", permissions: "default", prompt: "Fix it", messageId: "msg_2" },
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
