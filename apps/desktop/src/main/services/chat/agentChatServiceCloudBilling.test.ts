import { randomUUID } from "node:crypto";
import {
  claudeSdkCreateSessionCompat,
  codexAppServerSpawns,
  createAcpSessionPool,
  createMockAcpAgent,
  createService,
  getDefaultModelDescriptor,
  fs,
  installClaudeResponseFixture,
  installRealTranscriptParser,
  mapPermissionToCodex,
  path,
  readPersistedChatState,
  respondWithSession,
  tmpRoot,
  waitFor,
  writePersistedChatState,
  writeTestTranscriptEnvelopes,
} from "./agentChatService.testHarness";
import { expect, it, test, vi } from "vitest";
import type { AcpSpawnPlan } from "./acpHost/acpHostTypes";
import * as harnessLaunch from "./harnessPresetLaunch";

it.each([[true, true], [true, false], [false, true]])("confines the setup token to interactive Cloud SDK starts (Cloud=%s, switch=%s)", async (cloud, enabled) => {
  const { setCloudClaudeSwitchReader } = await import("../adeCloud/cloudClaudeSwitch");
  const health = await import("../ai/providerRuntimeHealth");
  const auth = await import("../ai/providerConnectionStatus");
  const login = vi.spyOn(auth, "savedSignInPresent").mockResolvedValue(false);
  setCloudClaudeSwitchReader(async () => ({ signIns: [{ id: "claude-setup", enabled }] }));
  const token = "sk-ant-oat01-" + "x".repeat(48);
  const read = vi.fn(() => JSON.stringify({ v: 1, token, savedAt: 123 }));
  try {
    vi.stubEnv("DAEX_CLOUD_INSTANCE_ID", cloud ? "cloudbox01" : "");
    vi.stubEnv("ADE_CLOUD_INSTANCE_ID", "");
    vi.stubEnv("CLAUDE_CONFIG_DIR", fs.mkdtempSync(path.join(tmpRoot, "setup-")));
    for (const key of ["ANTHROPIC_API_KEY", "ANTHROPIC_AUTH_TOKEN", "ANTHROPIC_BASE_URL", "CLAUDE_CODE_OAUTH_TOKEN"]) vi.stubEnv(key, "");
    const { service } = createService({ cloudClaudeVault: async () => ({ sync: async () => "ready", get: read }) });
    installClaudeResponseFixture({ sdkSessionId: randomUUID(), responseText: "OK" });
    if (cloud && !enabled) {
      // Switched off: today's CLI-only rule, and the saved token stays unread.
      await expect(service.createSession({ laneId: "lane-1", provider: "claude", model: "sonnet" })).rejects.toThrow(/CLI session/);
      expect(read).not.toHaveBeenCalled();
      return;
    }
    const session = await service.createSession({ laneId: "lane-1", provider: "claude", model: "sonnet" });
    if (cloud) health.reportProviderRuntimeAuthFailure("claude", "Previous login rejected");
    await service.runSessionTurn({ sessionId: session.id, text: "hello", timeoutMs: 15_000 });
    const env = vi.mocked(claudeSdkCreateSessionCompat).mock.calls.at(-1)?.[0].env;
    if (cloud) {
      expect(read).toHaveBeenCalledWith("all", "integration", "cloud-claude-setup-v1");
      expect(env?.CLAUDE_CODE_OAUTH_TOKEN).toBe(token);
      // The scrub forces every permission mode back to "default".
      expect(env?.CLAUDE_CODE_SUBPROCESS_ENV_SCRUB).toBeUndefined();
    } else {
      expect(read).not.toHaveBeenCalled();
      expect(env?.CLAUDE_CODE_OAUTH_TOKEN).toBeFalsy();
    }
    expect(process.env.CLAUDE_CODE_OAUTH_TOKEN).toBe("");
  } finally {
    health.resetProviderRuntimeHealth("claude");
    login.mockRestore();
    setCloudClaudeSwitchReader(null);
    vi.unstubAllEnvs();
  }
});

it("pins the Grok Build fallback for new signed-out chats only and keeps the login home separate", async () => {
  const home = fs.mkdtempSync(path.join(tmpRoot, "grok-fallback-"));
  vi.stubEnv("ADE_HOME", home);
  vi.stubEnv("GROK_HOME", home);
  vi.stubEnv("XAI_API_KEY", "");
  const { service } = createService();
  const keys = await import("../ai/apiKeyStore");
  const { assertOpeningKey } = await import("./sessionConnectionAdmission");
  const key = {
    provider: "xai", credentialId: "default", label: "Native", source: "store" as const,
    createdAt: "", updatedAt: "", keyVersion: "a".repeat(32), useWhenSignedOut: true,
  };
  const summary = vi.spyOn(keys, "getApiCredentialSummary").mockReturnValue(key);
  const secret = vi.spyOn(keys, "getApiCredentialKey").mockReturnValue("fixture-key");
  const request = { laneId: "lane-1", provider: "grok", model: "grok-4.6" } as const;
  try {
    const session = await service.createSession(request);
    expect(session).toMatchObject({ credentialId: "default", connectionKeyVersion: key.keyVersion });
    const plan = harnessLaunch.resolveLaunchBrain(session, { writeConfig: false });
    expect(plan?.status === "ready" && plan.env.XAI_API_KEY).toBe("fixture-key");
    expect(plan?.status === "ready" && plan.env.GROK_HOME).toBeTruthy();
    expect(plan?.status === "ready" && plan.env.GROK_HOME).not.toBe(home);
    await assertOpeningKey({ ...session, mode: "chat" }, key.keyVersion);
    const { materializeCliPreset, trackedCliSelection } = await import("./trackedCliSelection");
    const selection = trackedCliSelection({ ...request, credentialId: "default", connectionKeyVersion: key.keyVersion });
    const terminal = materializeCliPreset(selection);
    expect(terminal?.preset?.env?.XAI_API_KEY).toBe("fixture-key");
    expect(terminal?.preset?.env?.GROK_HOME).toBeTruthy();
    expect(terminal?.preset?.env?.GROK_HOME).not.toBe(home);
    summary.mockReturnValue({ ...key, keyVersion: "b".repeat(32), useWhenSignedOut: false });
    await expect(assertOpeningKey({ ...session, mode: "chat" }, key.keyVersion)).rejects.toThrow(/key changed/);
    expect(() => materializeCliPreset(selection)).toThrow(/key changed/);
    expect((await service.createSession(request)).credentialId).toBeFalsy();
    summary.mockReturnValue(key);
    fs.writeFileSync(path.join(home, "auth.json"), JSON.stringify({ "cursor::session": { key: "login", expires_at: "2099-01-01T00:00:00Z" } }));
    expect((await service.createSession(request)).credentialId).toBeFalsy();
  } finally {
    secret.mockRestore();
    summary.mockRestore();
    service.forceDisposeAll();
    vi.unstubAllEnvs();
  }
});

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

it("scopes Grok Build Cloud keys, strips unbound ambient xAI keys, replays on route switch, and isolates key rejection", async () => {
  const home = fs.mkdtempSync(path.join(tmpRoot, "grok-cloud-billing-"));
  vi.stubEnv("DAEX_CLOUD_INSTANCE_ID", "cloudbox02");
  vi.stubEnv("ADE_HOME", home);
  vi.stubEnv("GROK_HOME", home);
  vi.stubEnv("XAI_API_KEY", "ambient-xai-leak");
  vi.stubEnv("GROK_CODE_XAI_API_KEY", "ambient-code-leak");
  const spawns: Array<{ env: NodeJS.ProcessEnv }> = [];
  const agents: Array<ReturnType<typeof createMockAcpAgent>> = [];
  let promptReply: () => { result: Record<string, unknown> } | { error: { code: number; message: string } } = () => ({
    result: { stopReason: "end_turn" },
  });
  const pool = createAcpSessionPool();
  const { service } = createService({
    getAdeCliAgentEnv: () => ({ ...process.env }),
    acpSessionPool: pool,
    acpSpawnOverride: (plan: AcpSpawnPlan) => {
      spawns.push({ env: { ...plan.env } });
      const agent = createMockAcpAgent();
      agent.on("session/new", respondWithSession(`grok-acp-${agents.length + 1}`));
      agent.on("session/resume", respondWithSession(`grok-acp-${agents.length + 1}`));
      agent.on("session/close", () => ({ result: {} }));
      agent.on("session/set_config_option", () => ({ result: {} }));
      agent.on("session/prompt", () => promptReply());
      agents.push(agent);
      return agent.child;
    },
  });
  const keys = await import("../ai/apiKeyStore");
  const accountKeys = await import("../ai/accountProviderKeys");
  const authProbe = await import("../ai/acpAuthProbe");
  const keyV1 = "a".repeat(32);
  const keyV2 = "b".repeat(32);
  const baseKey = {
    provider: "xai", credentialId: "default", label: "xAI", source: "store" as const,
    createdAt: "", updatedAt: "", keyVersion: keyV1, useWhenSignedOut: true, useForCloudChats: false,
  };
  const summary = vi.spyOn(keys, "getApiCredentialSummary").mockReturnValue(baseKey);
  const secret = vi.spyOn(keys, "getApiCredentialKey").mockReturnValue("xai-fixture-v1");
  const rejectSpy = vi.spyOn(accountKeys, "markProviderApiKeyRejected").mockResolvedValue({ ok: true, rejected: true } as any);
  const probeSpy = vi.spyOn(authProbe, "recordAcpAuthProbeResult");
  try {
    // 1. With useForCloudChats=false, a new Cloud Grok Build chat stays unbound and strips ambient xAI keys.
    const unbound = await service.createSession({ laneId: "lane-1", provider: "grok", model: "grok-4.6", modelId: "xai/grok-4-6" });
    expect(unbound.credentialId).toBeFalsy();
    await service.runSessionTurn({ sessionId: unbound.id, text: "Unbound Cloud turn" });
    expect(spawns).toHaveLength(1);
    expect(spawns[0]!.env.XAI_API_KEY).toBeUndefined();
    expect(spawns[0]!.env.GROK_CODE_XAI_API_KEY).toBeUndefined();
    expect(spawns[0]!.env.GROK_HOME).toBe(home);
    expect(readPersistedChatState(unbound.id).acpSessionId).toBe("grok-acp-1");

    // 2. Switching from subscription to explicit Cloud xAI key drops acpSessionId and stages replay,
    // and strips competing ambient Grok auth/endpoint overrides before applying the managed key.
    vi.stubEnv("GROK_CODE_XAI_API_KEY", "ambient-code-leak");
    vi.stubEnv("GROK_AUTH", "ambient-grok-auth");
    vi.stubEnv("CURSOR_AUTH_TOKEN", "ambient-cursor-token");
    vi.stubEnv("GROK_XAI_API_BASE_URL", "https://ambient-hijack.invalid");
    vi.stubEnv("GROK_MODELS_BASE_URL", "https://ambient-models.invalid");
    vi.stubEnv("GROK_MODELS_LIST_URL", "https://ambient-list.invalid");
    await service.updateSession({
      sessionId: unbound.id,
      modelId: "xai/grok-4-6",
      connection: { id: "key:xai:default", keyVersion: keyV1 },
    });
    const switchedState = readPersistedChatState(unbound.id);
    expect(switchedState.credentialId).toBe("default");
    expect(switchedState.acpSessionId).toBeFalsy();
    expect(switchedState.pendingTranscriptReplay).toContain("Unbound Cloud turn");
    await service.runSessionTurn({ sessionId: unbound.id, text: "Keyed after switch" });
    const switchedSpawn = spawns.at(-1)!;
    expect(switchedSpawn.env.XAI_API_KEY).toBe("xai-fixture-v1");
    expect(switchedSpawn.env.GROK_HOME).not.toBe(home);
    for (const leaked of [
      "GROK_CODE_XAI_API_KEY", "GROK_AUTH", "CURSOR_AUTH_TOKEN",
      "GROK_XAI_API_BASE_URL", "GROK_MODELS_BASE_URL", "GROK_MODELS_LIST_URL",
    ]) {
      expect(switchedSpawn.env[leaked]).toBeUndefined();
    }
    vi.stubEnv("GROK_AUTH", "");
    vi.stubEnv("CURSOR_AUTH_TOKEN", "");
    vi.stubEnv("GROK_XAI_API_BASE_URL", "");
    vi.stubEnv("GROK_MODELS_BASE_URL", "");
    vi.stubEnv("GROK_MODELS_LIST_URL", "");

    // 3. With useForCloudChats=true, a new interactive Cloud chat adopts the xAI key in an isolated GROK_HOME.
    summary.mockReturnValue({ ...baseKey, useForCloudChats: true });
    probeSpy.mockClear();
    const keyed = await service.createSession({ laneId: "lane-1", provider: "grok", model: "grok-4.6", modelId: "xai/grok-4-6" });
    expect(keyed).toMatchObject({ credentialId: "default", connectionKeyVersion: keyV1 });
    await service.runSessionTurn({ sessionId: keyed.id, text: "First keyed turn" });
    expect(spawns).toHaveLength(3);
    expect(spawns[2]!.env.XAI_API_KEY).toBe("xai-fixture-v1");
    expect(spawns[2]!.env.GROK_HOME).toBeTruthy();
    expect(spawns[2]!.env.GROK_HOME).not.toBe(home);
    // Key-backed Grok turns must not mark Grok Build subscription auth probe ready.
    expect(probeSpy).not.toHaveBeenCalled();

    // 4. Key-backed turn error ("Invalid API key") rejects the exact captured xAI keyVersion without polluting auth probe.
    promptReply = () => ({ error: { code: -32000, message: "Invalid API key provided" } });
    await service.runSessionTurn({ sessionId: keyed.id, text: "Turn with bad key" });
    expect(rejectSpy).toHaveBeenCalledWith({
      provider: "xai", credentialId: "default", expectedKeyVersion: keyV1, reason: "invalid_api_key",
    });
    expect(probeSpy).not.toHaveBeenCalled();

    // 5. Rotating the stored xAI key invalidates the warm runtime and re-spawns with the new key.
    promptReply = () => ({ result: { stopReason: "end_turn" } });
    summary.mockReturnValue({ ...baseKey, useForCloudChats: true, keyVersion: keyV2 });
    secret.mockReturnValue("xai-fixture-v2");
    await service.runSessionTurn({ sessionId: keyed.id, text: "Turn after rotation" });
    expect(spawns).toHaveLength(4);
    expect(spawns[3]!.env.XAI_API_KEY).toBe("xai-fixture-v2");

    // 6. Rejecting the stored xAI key blocks reuse of the warm runtime immediately.
    summary.mockReturnValue({ ...baseKey, useForCloudChats: true, keyVersion: keyV2, rejectedAt: new Date().toISOString() });
    await expect(service.runSessionTurn({ sessionId: keyed.id, text: "Blocked after rejection" }))
      .rejects.toThrow(/xAI API key is unavailable/);
    expect(spawns).toHaveLength(4);

    // 7. Explicit Grok Build subscription (disableAutomaticApiKey) never silently bills the xAI key
    // on either Cloud (useForCloudChats=true) or local signed-out fallback, and key→subscription switch replays.
    summary.mockReturnValue({ ...baseKey, useForCloudChats: true, keyVersion: keyV2 });
    const explicitCloudSub = await service.createSession({
      laneId: "lane-1", provider: "grok", model: "grok-4.6", modelId: "xai/grok-4-6", disableAutomaticApiKey: true,
    });
    expect(explicitCloudSub.credentialId).toBeFalsy();
    await expect(service.createSession({
      laneId: "lane-1", provider: "grok", model: "grok-4.6", modelId: "xai/grok-4-6",
      credentialId: "default", connectionKeyVersion: keyV1,
    })).rejects.toThrow(/key changed|unavailable/);
    await service.updateSession({
      sessionId: keyed.id, modelId: "xai/grok-4-6", connection: { id: "account:grok" },
    });
    const backToSub = readPersistedChatState(keyed.id);
    expect(backToSub.credentialId).toBeFalsy();
    expect(backToSub.connectionKeyVersion).toBeFalsy();
    expect(backToSub.acpSessionId).toBeFalsy();
    expect(backToSub.pendingTranscriptReplay).toContain("First keyed turn");

    vi.stubEnv("DAEX_CLOUD_INSTANCE_ID", "");
    vi.stubEnv("XAI_API_KEY", "");
    vi.stubEnv("GROK_CODE_XAI_API_KEY", "");
    const explicitLocalSub = await service.createSession({
      laneId: "lane-1", provider: "grok", model: "grok-4.6", modelId: "xai/grok-4-6", disableAutomaticApiKey: true,
    });
    expect(explicitLocalSub.credentialId).toBeFalsy();

    // Unmanaged explicit custom endpoint in env is never hijacked by signed-out fallback and reaches ACP intact.
    vi.stubEnv("GROK_XAI_API_BASE_URL", "https://custom-endpoint.invalid");
    const customLocal = await service.createSession({
      laneId: "lane-1", provider: "grok", model: "grok-4.6", modelId: "xai/grok-4-6",
    });
    expect(customLocal.credentialId).toBeFalsy();
    await service.runSessionTurn({ sessionId: customLocal.id, text: "Custom endpoint turn" });
    expect(spawns.at(-1)?.env.GROK_XAI_API_BASE_URL).toBe("https://custom-endpoint.invalid");
    expect(spawns.at(-1)?.env.XAI_API_KEY).toBeFalsy();
    vi.stubEnv("GROK_XAI_API_BASE_URL", "");

    // 8. Grok Build CLI explicit subscription & versioned key survive metadata, copy/route, Cloud preflight, and remote capability checks.
    const { trackedCliSelection, trackedCliResumeSelection } = await import("./trackedCliSelection");
    const { buildCliIdentityResumeMetadata } = await import("../../../shared/cliLaunch");
    const { cliSessionRoute } = await import("../../../shared/cliSessionRoute");
    const { assertConnectionRouteSupport } = await import("../../../shared/connectionRouteCapability");
    expect(trackedCliSelection({ provider: "grok", disableAutomaticApiKey: true })).toMatchObject({
      provider: "grok", disableAutomaticApiKey: true,
    });
    expect(() => trackedCliSelection({
      provider: "grok", disableAutomaticApiKey: true, credentialId: "default", connectionKeyVersion: keyV2,
    })).toThrow(/Grok Build sign-in or an API key/);
    const subMeta = buildCliIdentityResumeMetadata({
      provider: "grok", targetId: "grok-cli-1", permissionMode: "default",
      model: "grok-4.6", reasoningEffort: null, fastMode: null, disableAutomaticApiKey: true,
    });
    expect(subMeta?.launch.disableAutomaticApiKey).toBe(true);
    expect(cliSessionRoute({ id: "t-sub", toolType: "grok", resumeMetadata: subMeta } as any))
      .toMatchObject({ disableAutomaticApiKey: true });
    const keyMeta = {
      provider: "grok" as const, targetKind: "session" as const, targetId: "grok-cli-2",
      credentialId: "default", connectionKeyVersion: keyV2,
      launch: { permissionMode: "default" as const, model: "grok-4.6", credentialId: "default", connectionKeyVersion: keyV2 },
    };
    expect(cliSessionRoute({ id: "t-key", toolType: "grok", credentialId: "default", resumeMetadata: keyMeta } as any))
      .toEqual({ credentialId: "default", nativeKeyVersion: keyV2 });
    expect(() => trackedCliResumeSelection("grok", {
      ...keyMeta, launch: { ...keyMeta.launch, disableAutomaticApiKey: true },
    })).toThrow(/Grok Build sign-in or an API key/);
    expect(() => assertConnectionRouteSupport(false, "chat.create", { provider: "grok", disableAutomaticApiKey: true }))
      .toThrow(/Update .* before using the selected account or key/);
    expect(() => assertConnectionRouteSupport(false, "work.startCliSession", { provider: "grok", disableAutomaticApiKey: true }))
      .toThrow(/Update .* before using the selected account or key/);
    expect(() => assertConnectionRouteSupport(false, "work.startCliSession", {
      provider: "grok", credentialId: "default", cloudKeyVersion: keyV2,
    })).toThrow(/Update .* before using the selected account or key/);
    vi.stubEnv("DAEX_CLOUD_INSTANCE_ID", "cloudbox02");
    await expect(service.preflightSavedCloudCli("grok", { disableAutomaticApiKey: true }, null)).resolves.toBeUndefined();
    await expect(service.preflightSavedCloudCli("grok", { credentialId: "default", nativeKeyVersion: keyV2 }, null))
      .resolves.toBeUndefined();
    await expect(service.preflightSavedCloudCli("grok", { credentialId: "default", nativeKeyVersion: keyV1 }, null))
      .rejects.toThrow(/key changed|unavailable/);
    summary.mockReturnValue({ ...baseKey, useForCloudChats: true, keyVersion: keyV2, rejectedAt: new Date().toISOString() });
    await expect(service.preflightSavedCloudCli("grok", { credentialId: "default", nativeKeyVersion: keyV2 }, null))
      .rejects.toThrow(/key changed|unavailable/);
  } finally {
    probeSpy.mockRestore();
    rejectSpy.mockRestore();
    secret.mockRestore();
    summary.mockRestore();
    pool.disposeAll("test teardown");
    service.forceDisposeAll();
    vi.unstubAllEnvs();
  }
});

it("keeps archived Cursor chats read-only across live actions and ignores stale Cursor launch defaults", async () => {
  const adeHome = fs.mkdtempSync(path.join(tmpRoot, "cursor-defaults-"));
  const { createChatLaunchDefaultsStore, launchDefaultsFromSession, writeChatLaunchDefaults } = await import("./chatLaunchDefaults");
  writeChatLaunchDefaults(adeHome, {
    version: 1,
    provider: "cursor" as never,
    modelId: "cursor/composer-2",
    reasoningEffort: null,
    fastMode: false,
    updatedAt: "2026-04-01T00:00:00.000Z",
  });
  const defaultsStore = createChatLaunchDefaultsStore(adeHome);
  expect(defaultsStore.get()).toBeNull();
  expect(launchDefaultsFromSession({
    id: "cursor-old",
    laneId: "lane-1",
    provider: "cursor" as never,
    model: "composer-2",
    modelId: "cursor/composer-2",
  } as never)).toBeNull();

  // Renderer accountLaunchDefaults boundary: read, selection, and publish all reject retired Cursor defaults
  // (including stale rows from older remote hosts) while allowing live machine defaults to replace retired account rows.
  const {
    accountLaunchDefaultsOf,
    newerLaunchDefaults,
    publishLaunchDefaults,
    readAccountLaunchDefaults,
  } = await import("../../../renderer/components/chat/accountLaunchDefaults");
  const retiredMachine = {
    version: 1 as const,
    provider: "cursor" as never,
    modelId: "cursor/composer-2",
    reasoningEffort: null,
    fastMode: false,
    updatedAt: "2026-05-01T00:00:00.000Z",
  };
  const retiredByModel = {
    version: 1 as const,
    provider: "grok" as const,
    modelId: "cursor/composer-2",
    reasoningEffort: null,
    fastMode: false,
    updatedAt: "2026-05-01T00:00:00.000Z",
  };
  const liveGrok = {
    version: 1 as const,
    provider: "grok" as const,
    modelId: "xai/grok-4-6",
    reasoningEffort: null,
    fastMode: false,
    updatedAt: "2026-04-01T00:00:00.000Z",
  };
  expect(accountLaunchDefaultsOf(retiredMachine)).toBeNull();
  expect(accountLaunchDefaultsOf(retiredByModel)).toBeNull();
  expect(accountLaunchDefaultsOf(liveGrok)).toMatchObject({ provider: "grok", modelId: "xai/grok-4-6", fastMode: false });
  expect(newerLaunchDefaults(retiredMachine, liveGrok)).toEqual(liveGrok);
  expect(newerLaunchDefaults(retiredMachine, null)).toBeNull();
  expect(newerLaunchDefaults(liveGrok, retiredMachine)).toEqual(liveGrok);
  const setAccountSetting = vi.fn().mockResolvedValue({ ok: true });
  const getAccountSetting = vi.fn().mockResolvedValue({ ok: true, value: retiredMachine });
  vi.stubGlobal("window", { ade: { accountSettings: { get: getAccountSetting, set: setAccountSetting } } });
  try {
    // Valid retired v1 row reads as null (allowing live machine defaults to overwrite it).
    expect(await readAccountLaunchDefaults()).toBeNull();
    expect(getAccountSetting).toHaveBeenLastCalledWith(expect.objectContaining({ fresh: false }));
    expect(await readAccountLaunchDefaults(true)).toBeNull();
    expect(getAccountSetting).toHaveBeenLastCalledWith(expect.objectContaining({ fresh: true }));
    // Unknown schema versions and malformed rows read as undefined (blocking publish overwrite).
    getAccountSetting.mockResolvedValueOnce({ ok: true, value: { ...liveGrok, version: 2 } });
    expect(await readAccountLaunchDefaults()).toBeUndefined();
    getAccountSetting.mockResolvedValueOnce({ ok: true, value: { ...retiredMachine, updatedAt: "not-a-date" } });
    expect(await readAccountLaunchDefaults()).toBeUndefined();
    await publishLaunchDefaults(retiredMachine, null, "user-1");
    await publishLaunchDefaults(retiredByModel, null, "user-1");
    expect(setAccountSetting).not.toHaveBeenCalled();
    await publishLaunchDefaults(liveGrok, retiredMachine, "user-1");
    expect(setAccountSetting).toHaveBeenCalledTimes(1);
    expect(setAccountSetting).toHaveBeenCalledWith(expect.objectContaining({
      expectedAccountUserId: "user-1",
      value: expect.objectContaining({ provider: "grok", modelId: "xai/grok-4-6", fastMode: false }),
    }));
  } finally {
    vi.unstubAllGlobals();
  }

  const { service, sessionService } = createService();
  try {
    sessionService.create({
      sessionId: "cursor-archived-1",
      laneId: "lane-1",
      title: "Historical Cursor",
      toolType: "cursor",
      resumeCommand: "chat:cursor:cursor-archived-1",
      status: "completed",
    });
    const readOnlyMsg = /This chat is read-only\. Fork it to continue in Grok Build\./;
    await expect(service.resumeSession({ sessionId: "cursor-archived-1" })).rejects.toThrow(readOnlyMsg);
    await expect(service.sendMessage({ sessionId: "cursor-archived-1", text: "hi" })).rejects.toThrow(readOnlyMsg);
    await expect(service.steer({ sessionId: "cursor-archived-1", text: "hi" })).rejects.toThrow(readOnlyMsg);
    await expect(service.restartSession({ sessionId: "cursor-archived-1" })).rejects.toThrow(readOnlyMsg);
    await expect(service.updateSession({ sessionId: "cursor-archived-1", title: "Renamed" })).rejects.toThrow(readOnlyMsg);
    await expect(service.rewindFiles({ sessionId: "cursor-archived-1", userMessageId: "m1" })).rejects.toThrow(readOnlyMsg);
    await expect(service.setSessionLead({ sessionId: "cursor-archived-1", lead: { active: true } as never })).rejects.toThrow(readOnlyMsg);
    expect(sessionService.get("cursor-archived-1")?.resumeCommand).toBe("chat:cursor:cursor-archived-1");
  } finally {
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
