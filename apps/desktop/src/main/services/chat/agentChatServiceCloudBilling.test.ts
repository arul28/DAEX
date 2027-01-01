import { randomUUID } from "node:crypto";
import {
  claudeSdkCreateSessionCompat,
  codexAppServerSpawns,
  createService,
  fs,
  installClaudeResponseFixture,
  installRealTranscriptParser,
  mapPermissionToCodex,
  path,
  readPersistedChatState,
  tmpRoot,
  waitFor,
  writePersistedChatState,
  writeTestTranscriptEnvelopes,
} from "./agentChatService.testHarness";
import { expect, it, test, vi } from "vitest";
import * as harnessLaunch from "./harnessPresetLaunch";

it("checks the inherited Claude CLI model before either automation handoff path", async () => {
  const { service, sessionService } = createService();
  sessionService.create({ sessionId: "cli", laneId: "lane-1", toolType: "claude", tracked: true });
  vi.stubEnv("CLAUDE_CODE_OAUTH_TOKEN", "test");
  try {
    for (const mode of ["brief", "fork"] as const) {
      await expect(service.handoffSession({
        sourceSessionId: "cli", mode, targetModelId: "", automationId: "rule", automationRunId: "run",
      })).rejects.toThrow(/Claude subscription/);
    }
    expect(sessionService.create).toHaveBeenCalledTimes(1);
    const { session } = await service.handoffSession({
      sourceSessionId: "cli", mode: "brief", targetModelId: "opencode/openai/gpt-5.4-mini", automationId: "rule", automationRunId: "run",
    });
    expect(session).toMatchObject({ automationId: "rule", automationRunId: "run", surface: "automation" });
  } finally { vi.unstubAllEnvs(); }
});

it("refuses ChatGPT/Codex subscription chats on DAEX Cloud even with ambient OPENAI_API_KEY, while allowing pure API-key routes", async () => {
  const { service } = createService();
  const codexHome = fs.mkdtempSync(path.join(tmpRoot, "codex-cloud-sub-"));
  vi.stubEnv("DAEX_CLOUD_INSTANCE_ID", "cloudbox01");
  vi.stubEnv("CODEX_HOME", codexHome);
  vi.stubEnv("OPENAI_API_KEY", "");
  try {
    await expect(service.createSession({ laneId: "lane-1", provider: "codex", model: "gpt-5.4" }))
      .rejects.toThrow(/ChatGPT and Codex subscriptions on DAEX Cloud can only run in a CLI session/);

    const source = await service.createSession({
      laneId: "lane-1", provider: "opencode", model: "openai/gpt-5.4-mini", modelId: "opencode/openai/gpt-5.4-mini",
    });
    const change = { sessionId: source.id, modelId: "openai/gpt-5.4" };
    await expect(service.updateSession(change)).rejects.toThrow(/only run in a CLI session/);
    expect(await service.getSessionSummary(source.id)).toMatchObject({
      provider: "opencode", modelId: source.modelId,
    });

    // Saved ChatGPT auth.json must still be refused even when an ambient OPENAI_API_KEY exists.
    fs.writeFileSync(path.join(codexHome, "auth.json"), JSON.stringify({ auth_mode: "chatgpt", tokens: { access_token: "t" } }));
    vi.stubEnv("OPENAI_API_KEY", "sk-ambient");
    await expect(service.createSession({ laneId: "lane-1", provider: "codex", model: "gpt-5.4" }))
      .rejects.toThrow(/ChatGPT and Codex subscriptions on DAEX Cloud can only run in a CLI session/);

    // A restart can lose the old provisioning fingerprint. Do not adopt
    // this file as a new chat route or change the original login.
    const oldLogin = JSON.stringify({ auth_mode: "apikey", OPENAI_API_KEY: "fixture-untracked" });
    fs.writeFileSync(path.join(codexHome, "auth.json"), oldLogin);
    await expect(service.updateSession(change)).rejects.toThrow(/API key in its login file/);
    expect(fs.readFileSync(path.join(codexHome, "auth.json"), "utf8")).toBe(oldLogin);
    expect((await service.getSessionSummary(source.id))?.provider).toBe("opencode");

    // A provisioning variable alone cannot authorize spend, even without a login.
    fs.unlinkSync(path.join(codexHome, "auth.json"));
    await expect(service.updateSession(change)).rejects.toThrow(/only run in a CLI session/);
    vi.stubEnv("ANTHROPIC_API_KEY", "fixture-ambient");
    vi.stubEnv("ANTHROPIC_AUTH_TOKEN", "fixture-token");
    vi.stubEnv("CLAUDE_CONFIG_DIR", codexHome);
    vi.stubEnv("ANTHROPIC_BASE_URL", "https://api.anthropic.com");
    await expect(service.createSession({ laneId: "lane-1", provider: "claude", model: "sonnet" }))
      .rejects.toThrow(/only run in a CLI session/);
    // A configured custom endpoint remains available.
    vi.stubEnv("OPENAI_BASE_URL", "https://gateway.example.invalid/v1");
    const allowed = await service.createSession({ laneId: "lane-1", provider: "codex", model: "gpt-5.4" });
    expect(allowed.provider).toBe("codex");
    await service.updateSession(change);
    expect((await service.getSessionSummary(source.id))?.provider).toBe("codex");
  } finally {
    vi.unstubAllEnvs();
    service.forceDisposeAll();
  }
});

it.each(["claude", "codex"] as const)("pins the %s key only for new chats that select it", async provider => {
  const { service } = createService({ getAdeCliAgentEnv: () => ({ ...process.env }) });
  const home = fs.mkdtempSync(path.join(tmpRoot, "native-chat-selection-"));
  vi.stubEnv("ADE_HOME", home);
  vi.stubEnv("CODEX_HOME", home);
  vi.stubEnv("CLAUDE_CODE_OAUTH_TOKEN", "subscription");
  fs.writeFileSync(path.join(home, "auth.json"), JSON.stringify({ tokens: { access_token: "subscription" } }));
  const accounts = await import("../../../../../ade-cli/src/services/providerInstances/providerInstanceStore");
  const keys = await import("../ai/apiKeyStore");
  const summary = vi.spyOn(keys, "getApiCredentialSummary").mockReturnValue({
    provider: provider === "codex" ? "openai" : "anthropic", credentialId: "default",
    label: "Native", source: "store", createdAt: "", updatedAt: "", keyVersion: "a".repeat(32),
  });
  const secret = vi.spyOn(keys, "getApiCredentialKey").mockReturnValue("saved-native-key");
  const launch = await import("./harnessPresetLaunch");
  const create = () => service.createSession({ laneId: "lane-1", provider, model: provider === "claude" ? "opus" : "gpt-5.4" });
  try {
    const store = accounts.getMachineProviderInstanceStore();
    const cloudArgs = { laneId: "lane-1", provider, model: provider === "claude" ? "opus" : "gpt-5.4",
      credentialId: "default", cloudKeyVersion: "a".repeat(32) };
    const original = keys.getApiCredentialSummary(provider === "codex" ? "openai" : "anthropic", "default")!;
    summary.mockReturnValue({ ...original, keyVersion: "b".repeat(32) });
    await expect(service.createSession(cloudArgs)).rejects.toThrow(/key changed/);
    summary.mockReturnValue({ ...original, keyVersion: cloudArgs.cloudKeyVersion });
    const opening = await service.createSession(cloudArgs);
    expect(opening.credentialId).toBe("default");
    summary.mockReturnValue({ ...original, keyVersion: "b".repeat(32) });
    await expect(service.sendMessage({ sessionId: opening.id, text: "Continue", cloudKeyVersion: cloudArgs.cloudKeyVersion },
      { awaitDispatch: true })).rejects.toThrow(/key changed/);
    expect((await service.getSessionSummary(opening.id))?.status).not.toBe("active");
    summary.mockReturnValue(original);
    expect((await create()).credentialId).toBeFalsy();
    store.setProviderSettings(provider, { preferApiKey: true });
    if (provider === "claude") vi.stubEnv("ANTHROPIC_BASE_URL", "https://gateway.example");
    const selected = await create();
    expect(selected.credentialId).toBe("default");
    const plan = launch.resolveLaunchBrain(selected, { writeConfig: false });
    expect(plan?.status === "ready" && plan.env[provider === "claude" ? "ANTHROPIC_API_KEY" : "OPENAI_API_KEY"]).toBe("saved-native-key");
    if (provider === "claude") {
      expect(plan?.status === "ready" && plan.env.ANTHROPIC_BASE_URL).toBe("");
      store.setProviderSettings(provider, { smartBalance: true });
      expect((await create()).credentialId).toBeFalsy();
      store.setProviderSettings(provider, { smartBalance: false });
    }
    store.setDefault(provider);
    expect((await create()).credentialId).toBeFalsy();
    expect(selected.credentialId).toBe("default");
    if (provider === "claude") {
      vi.stubEnv("CLAUDE_CONFIG_DIR", home);
      vi.stubEnv("ANTHROPIC_BASE_URL", "");
      const settings = (env: Record<string, string>) => fs.writeFileSync(path.join(home, "settings.json"), JSON.stringify({ env }));
      vi.stubEnv("ANTHROPIC_AUTH_TOKEN", "gateway-token");
      vi.stubEnv("ANTHROPIC_API_KEY", "ambient-key");
      const launchWith = async (env: Record<string, string>) => {
        settings(env);
        installClaudeResponseFixture({ sdkSessionId: "sdk-" + env.ANTHROPIC_BASE_URL, responseText: "OK" });
        await service.runSessionTurn({ sessionId: (await create()).id, text: "check route", timeoutMs: 15_000 });
        return vi.mocked(claudeSdkCreateSessionCompat).mock.calls.at(-1)?.[0].env;
      };
      expect((await launchWith({ ANTHROPIC_BASE_URL: "https://gateway.example" })).ANTHROPIC_AUTH_TOKEN).toBe("gateway-token");
      vi.stubEnv("CLAUDE_CODE_OAUTH_TOKEN", "");
      const official = await launchWith({ ANTHROPIC_BASE_URL: "https://api.anthropic.com", CLAUDE_CODE_OAUTH_TOKEN: "subscription" });
      expect(official).not.toHaveProperty("ANTHROPIC_API_KEY");
      vi.stubEnv("ANTHROPIC_API_KEY", "");
      settings({ ANTHROPIC_BASE_URL: "https://gateway.example" });
      vi.stubEnv("ANTHROPIC_AUTH_TOKEN", "");
      expect((await create()).credentialId).toBeFalsy();
      settings({ CLAUDE_CODE_USE_BEDROCK: "1" });
      expect((await create()).credentialId).toBeFalsy();
    } else {
      vi.stubEnv("OPENAI_API_KEY", "gateway-token");
      fs.writeFileSync(path.join(home, "config.toml"), 'model_provider = "gateway"\n[model_providers.gateway]\nenv_key = "OPENAI_API_KEY"');
      await service.sendMessage({ sessionId: (await create()).id, text: "check route" });
      await vi.waitFor(() => expect(codexAppServerSpawns()[0]?.options?.env?.OPENAI_API_KEY).toBe("gateway-token"));
      fs.unlinkSync(path.join(home, "config.toml"));
      vi.stubEnv("OPENAI_API_KEY", "");
      fs.unlinkSync(path.join(home, "auth.json"));
      vi.stubEnv("OPENAI_BASE_URL", "https://gateway.example/v1");
      expect((await create()).credentialId).toBeFalsy();
      vi.stubEnv("OPENAI_BASE_URL", "");
      expect((await create()).credentialId).toBe("default");
      const key = original;
      summary.mockReturnValue({ ...key, useWhenSignedOut: false });
      expect((await create()).credentialId).toBeFalsy();
      const args = { laneId: "lane-1", provider, model: "gpt-5.4" };
      expect((await service.createSession({ ...args, credentialId: "default" })).credentialId).toBe("default");
      store.setProviderSettings(provider, { preferApiKey: true });
      expect((await create()).credentialId).toBe("default");
      store.setDefault(provider);
      summary.mockReturnValue({ ...key, rejectedAt: new Date().toISOString() });
      expect((await create()).credentialId).toBeFalsy();
      summary.mockReturnValue(key);
      expect((await service.createSession({ ...args, automationId: "job" })).credentialId).toBeFalsy();
      const subscription = await service.createSession({ ...args, instanceId: "codex" });
      const kept = await service.handoffSession({ sourceSessionId: subscription.id, mode: "brief", targetModelId: "openai/gpt-5.5" });
      expect(kept.session.credentialId).toBeFalsy();
      const moved = await service.handoffSession({ sourceSessionId: selected.id, mode: "brief", targetModelId: "openai/gpt-5.5" });
      expect(moved.session.credentialId).toBe("default");
    }
  } finally {
    summary.mockRestore();
    secret.mockRestore();
    accounts.resetSharedProviderInstanceStoresForTests();
    vi.unstubAllEnvs();
    service.forceDisposeAll();
  }
});

it("keeps selected accounts off the Cloud key and carries explicit keys only within the same provider", async () => {
  const { service, sessionService } = createService();
  const adeHome = fs.mkdtempSync(path.join(tmpRoot, "ade-codex-cloud-default-"));
  const codexHome = path.join(adeHome, ".codex");
  fs.mkdirSync(codexHome, { recursive: true });
  vi.stubEnv("DAEX_CLOUD_INSTANCE_ID", "cloudbox02");
  vi.stubEnv("ADE_HOME", adeHome);
  vi.stubEnv("CODEX_HOME", codexHome);
  vi.stubEnv("OPENAI_API_KEY", "");
  const accounts = await import("../../../../../ade-cli/src/services/providerInstances/providerInstanceStore");
  const { getMachineProviderInstanceStore, resetSharedProviderInstanceStoresForTests } = accounts;
  const apiKeyStore = await import("../ai/apiKeyStore");
  resetSharedProviderInstanceStoresForTests();
  const history = await import("../externalSessions/events");
  const realHistory = await vi.importActual<typeof history>("../externalSessions/events");
  const mapping = await vi.importActual<typeof import("./permissionMapping")>("./permissionMapping");
  const previousMapping = vi.mocked(mapPermissionToCodex).getMockImplementation()!;
  const summarySpy = vi.spyOn(apiKeyStore, "getApiCredentialSummary").mockReturnValue({
    provider: "openai", credentialId: "default", label: "OpenAI API key",
    source: "store", envVar: "OPENAI_API_KEY", updatedAt: "2026-01-01T00:00:00.000Z",
  } as any);
  const brainSpy = vi.spyOn(harnessLaunch, "resolveLaunchBrain").mockReturnValue({
    status: "ready", provider: "codex", instanceId: null, env: {},
  } as any);
  try {
    // The shared harness maps every mode to Plan. Check the real Full access policy too.
    vi.mocked(mapPermissionToCodex).mockImplementation(mapping.mapPermissionToCodex);
    const store = getMachineProviderInstanceStore();
    const secondary = store.create({ provider: "codex", label: "Work" }).instance;
    store.setDefault(secondary.id);

    // A secondary default and a selected base both stay off the stored key.
    for (const instanceId of [undefined, "codex"]) {
      await expect(service.createSession({ laneId: "lane-1", provider: "codex", model: "gpt-5.4", instanceId }))
        .rejects.toThrow(/ChatGPT and Codex subscriptions on DAEX Cloud can only run in a CLI session/);
    }
    // Explicitly selected credential route still works regardless of default Codex account.
    const explicitCredSession = await service.createSession({ laneId: "lane-1", provider: "codex", model: "gpt-5.4", credentialId: "default" });
    expect(explicitCredSession.credentialId).toBe("default");
    // Cloud preflight and creation must agree, even when a brief changes models.
    const brief = await service.handoffSession({ sourceSessionId: explicitCredSession.id, mode: "brief", targetModelId: "openai/gpt-5.5" });
    expect(brief.session.credentialId).toBe("default");
    const other = await service.handoffSession({ sourceSessionId: explicitCredSession.id, mode: "brief", targetModelId: "opencode/openai/gpt-5.4-mini" });
    expect(other.session.credentialId).toBeFalsy();

    // A paid switch requires a deliberate choice, even with a usable default key.
    const source = await service.createSession({
      laneId: "lane-1", provider: "opencode", model: "openai/gpt-5.4-mini", modelId: "opencode/openai/gpt-5.4-mini",
    });
    const pick = { sessionId: source.id, modelId: "openai/gpt-5.4", presetId: null, cloudApiKey: "codex" as const, cloudKeyVersion: "a".repeat(32) };
    const key = { provider: "openai", credentialId: "default", label: "Native", source: "store" as const, createdAt: "", updatedAt: "", useWhenSignedOut: false };
    summarySpy.mockReturnValue({ ...key, rejectedAt: new Date().toISOString() });
    await expect(service.updateSession(pick)).rejects.toThrow(/rejected API key/);
    expect((await service.getSessionSummary(source.id))?.provider).toBe("opencode");
    summarySpy.mockReturnValue({ ...key, keyVersion: "b".repeat(32) });
    await expect(service.updateSession(pick)).rejects.toThrow(/API key changed/);
    expect((await service.getSessionSummary(source.id))?.provider).toBe("opencode");
    summarySpy.mockReturnValue({ ...key, keyVersion: pick.cloudKeyVersion });
    await expect(service.updateSession(pick)).resolves.toMatchObject({ provider: "codex", credentialId: "default" });
    expect((await service.getSessionSummary(source.id))?.credentialId).toBe("default");

    // The subscription CLI's history is local. Even its fork must never open
    // a Codex chat on the subscription just to read the source thread.
    const threadId = "47e7e1ad-7053-494c-b653-2e9001422cef";
    const dir = path.join(codexHome, "sessions", "2026", "07", "12");
    fs.mkdirSync(dir, { recursive: true });
    fs.writeFileSync(path.join(dir, `rollout-2026-07-12T00-00-00-${threadId}.jsonl`), [
      { type: "session_meta", payload: { id: threadId, originator: "codex_cli_rs", cwd: tmpRoot } },
      { type: "event_msg", payload: { type: "user_message", message: "Keep the CLI context" } },
      { type: "event_msg", payload: { type: "agent_message", message: "CLI answer" } },
    ].map(row => JSON.stringify({ ...row, timestamp: "2026-07-12T00:00:00.000Z" })).join("\n") + "\n");
    // Discover and replay the fixture from the isolated Codex home. The
    // harness normally returns an empty history without consulting disk.
    vi.mocked(history.discoverExternalSessionRecord).mockImplementation(realHistory.discoverExternalSessionRecord);
    vi.mocked(history.jsonlSourceFor).mockImplementation(realHistory.jsonlSourceFor);
    vi.mocked(history.loadWholeExternalSessionHistory).mockImplementation(realHistory.loadWholeExternalSessionHistory);
    sessionService.create({ sessionId: "cli", tracked: true, toolType: "codex", laneId: "lane-1" });
    const free = { sourceSessionId: "cli", mode: "fork", targetModelId: "opencode/opencode/big-pickle", handoffRequestId: randomUUID() } as const;
    await expect(service.handoffSession(free)).rejects.toThrow(/no CLI conversation/i);
    sessionService.get("cli")!.resumeMetadata = { provider: "codex", targetKind: "thread", targetId: threadId, launch: {} };
    expect(service.getSessionCapabilities({ sessionId: "cli" }).handoffConnectionSupport).toBe(1);
    const destination = {
      sourceSessionId: "cli", targetModelId: "openai/gpt-5.5",
      targetConnection: { harness: "codex", source: "openai", id: "key:openai:default", keyVersion: pick.cloudKeyVersion },
      permissionMode: "plan", reasoningEffort: "low", fastMode: true,
    } as const;
    await expect(service.handoffSession({ ...free, targetModelId: destination.targetModelId })).rejects.toThrow(/free model/i);
    sessionService.get("cli")!.resumeMetadata!.instanceId = secondary.id;
    await expect(service.handoffSession({ ...destination, mode: "fork", handoffRequestId: randomUUID() }))
      .rejects.toThrow(/saved conversation is unavailable/i);
    sessionService.get("cli")!.resumeMetadata!.instanceId = "codex";
    for (const mode of ["fork", "brief"] as const) {
      const request = { ...destination, mode, handoffRequestId: randomUUID() };
      let before = sessionService.create.mock.calls.length;
      for (const permissionMode of [undefined, "default", "edit", "auto", "config-toml"] as const) {
        await expect(service.handoffSession({ ...request, permissionMode })).rejects.toThrow(/Plan or Full access/i);
      }
      expect(sessionService.create).toHaveBeenCalledTimes(before);
      summarySpy.mockReturnValue({ ...key, keyVersion: "b".repeat(32) });
      await expect(service.handoffSession(request)).rejects.toThrow(/key changed/i);
      expect(sessionService.create).toHaveBeenCalledTimes(before);
      if (mode === "brief") {
        // A replacement after creation but before first send leaves no empty
        // chat. A retry after restoring the selection is still safe.
        const create = sessionService.create.getMockImplementation()!;
        sessionService.create.mockImplementationOnce((args: Parameters<typeof create>[0]) => {
          create(args);
          summarySpy.mockReturnValue({ ...key, keyVersion: "b".repeat(32) });
        });
        summarySpy.mockReturnValue({ ...key, keyVersion: pick.cloudKeyVersion });
        await expect(service.handoffSession(request)).rejects.toThrow(/key changed/i);
        before += 1;
        expect(sessionService.create).toHaveBeenCalledTimes(before);
        expect(sessionService.get(sessionService.create.mock.calls.at(-1)![0].sessionId)).toBeNull();
      }
      summarySpy.mockReturnValue({ ...key, keyVersion: pick.cloudKeyVersion, useForCloudChats: false });
      const [result, concurrent] = await Promise.all([service.handoffSession(request), service.handoffSession(request)]);
      expect(concurrent.session.id).toBe(result.session.id);
      expect((await service.handoffSession(request)).session.id).toBe(result.session.id);
      await expect(service.handoffSession({ ...request, handoffNote: "changed" })).rejects.toThrow(/options changed/i);
      expect(sessionService.create).toHaveBeenCalledTimes(before + 1);
      expect(result.session).toMatchObject({
        provider: "codex", credentialId: "default", connectionKeyVersion: pick.cloudKeyVersion, modelId: destination.targetModelId,
        permissionMode: "plan", codexSandbox: "read-only", reasoningEffort: "low", fastMode: true,
      });
      expect(result.session.instanceId).toBeUndefined();
      expect(result.usedFallbackSummary).toBe(mode === "brief");
      await expect(service.handoffSession({ ...request, handoffRequestId: randomUUID(), permissionMode: "full-auto" }))
        .resolves.toMatchObject({
          session: { permissionMode: "full-auto", codexConfigSource: "flags", codexSandbox: "danger-full-access", codexApprovalPolicy: "never" },
        });
    }
  } finally {
    vi.mocked(mapPermissionToCodex).mockImplementation(previousMapping);
    vi.mocked(history.discoverExternalSessionRecord).mockResolvedValue(null);
    vi.mocked(history.jsonlSourceFor).mockReturnValue(null);
    vi.mocked(history.loadWholeExternalSessionHistory).mockResolvedValue({ events: [], partial: null });
    summarySpy.mockRestore();
    brainSpy.mockRestore();
    resetSharedProviderInstanceStoresForTests();
    vi.unstubAllEnvs();
    service.forceDisposeAll();
  }
});

it("replays the existing Claude conversation when Cloud recovery moves from an account to a key home", async () => {
  const { service } = createService();
  const keyVersion = "b".repeat(32);
  const store = await import("../ai/apiKeyStore");
  const summary = vi.spyOn(store, "getApiCredentialSummary");
  const launch = vi.spyOn(harnessLaunch, "resolveLaunchBrain");
  try {
    const source = await service.createSession({
      laneId: "lane-1", provider: "claude", model: "claude-sonnet-5", modelId: "anthropic/claude-sonnet-5",
    });
    await service.runSessionTurn({ sessionId: source.id, text: "Preserve this before switching to a key." });
    await vi.waitFor(() => expect(readPersistedChatState(source.id).sdkSessionId).toBeTruthy());
    vi.stubEnv("DAEX_CLOUD_INSTANCE_ID", "cloudbox02");
    summary.mockReturnValue({
      provider: "anthropic", credentialId: "default", label: "Anthropic", source: "store",
      createdAt: "", updatedAt: "", keyVersion,
    });
    launch.mockReturnValue({ status: "ready", provider: "claude", instanceId: null, env: {} } as any);
    await service.updateSession({
      sessionId: source.id, modelId: "anthropic/claude-sonnet-5", presetId: null, cloudApiKey: "claude", cloudKeyVersion: keyVersion,
    });
    const state = readPersistedChatState(source.id);
    expect(state.credentialId).toBe("default");
    expect(state.sdkSessionId).toBeFalsy();
    expect(state.pendingTranscriptReplay).toContain("Preserve this before switching to a key.");
  } finally {
    summary.mockRestore();
    launch.mockRestore();
    vi.unstubAllEnvs();
    service.forceDisposeAll();
  }
});

it("allows connection and account switches on a resting chat after a clean stop while still refusing disposed, archived, and awaiting-input chats", async () => {
  const home = fs.mkdtempSync(path.join(tmpRoot, "resting-connection-switch-"));
  const codexHome = path.join(home, "codex-default");
  const claudeHome = path.join(home, "claude-default");
  fs.mkdirSync(codexHome, { recursive: true });
  fs.mkdirSync(claudeHome, { recursive: true });
  const claims = Buffer.from(JSON.stringify({ email: "default@example.com" })).toString("base64url");
  fs.writeFileSync(path.join(codexHome, "auth.json"), JSON.stringify({ tokens: { id_token: `h.${claims}.s` } }));
  fs.writeFileSync(path.join(claudeHome, ".claude.json"), JSON.stringify({ oauthAccount: { emailAddress: "claude@example.com" } }));
  vi.stubEnv("ADE_HOME", home);
  vi.stubEnv("CODEX_HOME", codexHome);
  vi.stubEnv("CLAUDE_CONFIG_DIR", claudeHome);
  const accounts = await import("../../../../../ade-cli/src/services/providerInstances/providerInstanceStore");
  accounts.resetSharedProviderInstanceStoresForTests();
  const brain = { pid: 41_234, startedAt: "2026-12-31T20:00:00.000Z", isProcessIdentityLive: () => true };
  const first = createService({ processRegistry: brain });
  const { sessionService, laneService } = first;
  const store = accounts.getMachineProviderInstanceStore();
  const secondary = store.create({ provider: "codex", label: "Work" }).instance;
  fs.mkdirSync(secondary.configHome, { recursive: true });
  const workClaims = Buffer.from(JSON.stringify({ email: "work@example.com" })).toString("base64url");
  fs.writeFileSync(path.join(secondary.configHome, "auth.json"), JSON.stringify({ tokens: { id_token: `h.${workClaims}.s` } }));
  await store.refreshAccounts("codex");
  await store.refreshAccounts("claude");
  let restarted: ReturnType<typeof createService>["service"] | null = null;
  try {
    const resting = await first.service.createSession({ laneId: "lane-1", provider: "codex", model: "gpt-5.4", modelId: "openai/gpt-5.4" });
    const disposed = await first.service.createSession({ laneId: "lane-1", provider: "codex", model: "gpt-5.4", modelId: "openai/gpt-5.4" });
    const disposedAfterRestart = await first.service.createSession({ laneId: "lane-1", provider: "codex", model: "gpt-5.4", modelId: "openai/gpt-5.4" });
    const archived = await first.service.createSession({ laneId: "lane-1", provider: "codex", model: "gpt-5.4", modelId: "openai/gpt-5.4" });
    const awaiting = await first.service.createSession({ laneId: "lane-1", provider: "codex", model: "gpt-5.4", modelId: "openai/gpt-5.4" });
    await first.service.dispose({ sessionId: disposed.id });
    await first.service.archiveSession({ sessionId: archived.id });
    // Clean brain stop marks resting chats `completed` in SQLite.
    first.service.forceDisposeAll();
    expect(sessionService.get(resting.id)?.status).toBe("completed");
    expect(sessionService.get(disposed.id)?.status).toBe("disposed");
    expect(sessionService.get(disposedAfterRestart.id)?.status).toBe("completed");
    installRealTranscriptParser();
    writeTestTranscriptEnvelopes(awaiting.id, [{
      sessionId: awaiting.id,
      timestamp: new Date().toISOString(),
      event: {
        type: "approval_request",
        itemId: "item-awaiting",
        kind: "tool_call",
        description: "Pick one",
        requestKind: "question",
      },
    }]);
    writePersistedChatState(awaiting.id, { ...readPersistedChatState(awaiting.id), awaitingInput: true });

    restarted = createService({ sessionService, laneService }).service;
    // Disposing a resting chat after restart must transition its row to `disposed` and evict it.
    await restarted.dispose({ sessionId: disposedAfterRestart.id });
    expect(sessionService.get(disposedAfterRestart.id)?.status).toBe("disposed");

    const toAntigravity = await restarted.updateSession({
      sessionId: resting.id,
      modelId: "antigravity/gemini-4-neon",
      connection: { id: "account:google" },
    });
    expect(toAntigravity).toMatchObject({ provider: "antigravity", modelId: "antigravity/gemini-4-neon", antigravityGoogle: true });
    expect((await restarted.getSessionSummary(resting.id))?.antigravityGoogle).toBe(true);

    // Switching to Claude on a still-resting chat must not spawn an unreapable prewarmed runtime.
    const claudeCallsBefore = vi.mocked(claudeSdkCreateSessionCompat).mock.calls.length;
    const toClaude = await restarted.updateSession({
      sessionId: resting.id,
      modelId: "anthropic/claude-sonnet-5",
      connection: { id: "account:claude" },
    });
    expect(toClaude).toMatchObject({ provider: "claude", modelId: "anthropic/claude-sonnet-5", instanceId: "claude" });
    expect(vi.mocked(claudeSdkCreateSessionCompat).mock.calls.length).toBe(claudeCallsBefore);

    // Switching back to Codex and switching accounts on the resting chat both succeed.
    const backToCodex = await restarted.updateSession({
      sessionId: resting.id,
      modelId: "openai/gpt-5.4",
      connection: { id: "account:codex" },
    });
    expect(backToCodex).toMatchObject({ provider: "codex", modelId: "openai/gpt-5.4", instanceId: "codex" });
    await expect(restarted.switchAccount({ sessionId: resting.id, instanceId: secondary.id }))
      .resolves.toEqual({ ok: true, instanceId: secondary.id });

    // Explicitly disposed (before or after restart), archived, and awaiting-input chats remain refused.
    for (const blockedId of [disposed.id, disposedAfterRestart.id, archived.id, awaiting.id]) {
      await expect(restarted.updateSession({
        sessionId: blockedId,
        modelId: "antigravity/gemini-4-neon",
        connection: { id: "account:google" },
      })).rejects.toThrow(/Choose one connection and model for an idle chat/);
    }
  } finally {
    restarted?.forceDisposeAll();
    accounts.resetSharedProviderInstanceStoresForTests();
    vi.unstubAllEnvs();
  }
});
