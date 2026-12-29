import {
  AgentChatEventEnvelope,
  claudeSdkCreateSessionCompat,
  claudeSdkResumeSessionCompat,
  createService,
  fs,
  mockState,
  path,
  readPersistedChatState,
  tmpHomeRoot,
} from "./agentChatService.testHarness";
import { describe, expect, it, vi } from "vitest";
import { getMachineProviderInstanceStore } from "../../../../../ade-cli/src/services/providerInstances/providerInstanceStore";
import { noteProviderModelsChanged } from "../ai/providerLoginChanged";

describe("switchAccount", () => {
  /** Signs an account in the way the provider CLI does: a login file in its config home. */
  async function signIn(provider: "codex" | "claude", configHome: string, email: string): Promise<void> {
    fs.mkdirSync(configHome, { recursive: true });
    if (provider === "codex") {
      const claims = Buffer.from(JSON.stringify({ email })).toString("base64url");
      fs.writeFileSync(path.join(configHome, "auth.json"), JSON.stringify({ tokens: { id_token: `h.${claims}.s` } }));
    } else {
      fs.writeFileSync(path.join(configHome, ".claude.json"), JSON.stringify({ oauthAccount: { emailAddress: email } }));
    }
    await getMachineProviderInstanceStore().refreshAccounts(provider);
  }

  it("discards a bundled model list on a refused Codex login and recovers only that account", async () => {
    const store = getMachineProviderInstanceStore();
    const work = store.create({ provider: "codex", label: "Work" }).instance;
    const personal = store.create({ provider: "codex", label: "Personal" }).instance;
    await signIn("codex", work.configHome, "work@example.com");
    await signIn("codex", personal.configHome, "personal@example.com");
    store.setDefault(work.id);
    const { service } = createService();
    try {
      mockState.codexResponseOverrides.set("model/list", { data: [{ id: "gpt-5.5" }] });
      mockState.codexResponseOverrides.set("account/read", {
        error: { code: -32603, message: "Your access token could not be refreshed because your refresh token was revoked." },
      });
      expect(await service.getAvailableModels({ provider: "codex" })).toEqual([]);
      expect(store.get(work.id)?.loginBroken).toBe(true);
      expect(store.get(personal.id)?.signedIn).toBe(true);

      mockState.codexResponseOverrides.set("account/read", { account: { type: "chatgpt" } });
      mockState.codexResponseOverrides.set("model/list", { data: [{ id: "gpt-6.3-astra" }] });
      const restored = await service.getAvailableModels({ provider: "codex" });
      expect(restored.map((model) => model.id)).toEqual(["gpt-6.3-astra"]);
      expect(store.get(work.id)?.signedIn).toBe(true);

      mockState.codexResponseOverrides.set("account/read", { error: { code: -32603, message: "Network unreachable" } });
      await service.getAvailableModels({ provider: "codex" });
      expect(store.get(work.id)?.signedIn).toBe(true);

      mockState.codexResponseOverrides.set("model/list", { error: { code: -32603, message: "Discovery failed" } });
      mockState.codexResponseOverrides.set("account/read", { error: { code: -32603, message: "Refresh token has expired" } });
      expect(await service.getAvailableModels({ provider: "codex" })).toEqual([]);
      expect(store.get(work.id)?.loginBroken).toBe(true);

      mockState.codexResponseOverrides.set("account/read", { account: { type: "apiKey" } });
      await service.getAvailableModels({ provider: "codex" });
      expect(store.get(work.id)?.signedIn).toBe(true);
    } finally {
      service.forceDisposeAll();
    }
  });

  it("re-reads the current Codex login if it changed while the old runtime was listing models", async () => {
    const { service } = createService();
    try {
      mockState.codexResponseOverrides.set("account/read", { error: { code: -32603, message: "Refresh token was revoked" } });
      mockState.codexResponseOverrides.set("model/list", () => {
        noteProviderModelsChanged("codex");
        mockState.codexResponseOverrides.set("account/read", { account: { type: "chatgpt" } });
        mockState.codexResponseOverrides.set("model/list", { data: [{ id: "gpt-6.3-astra" }] });
        return { data: [{ id: "gpt-5.5" }] };
      });
      const models = await service.getAvailableModels({ provider: "codex" });
      expect(models.map((model) => model.id)).toEqual(["gpt-6.3-astra"]);
    } finally {
      service.forceDisposeAll();
    }
  });

  function writeCodexRollout(configHome: string, threadId: string): string {
    const relative = path.join("sessions", "2026", "10", "05", `rollout-2026-10-05T00-00-00-${threadId}.jsonl`);
    fs.mkdirSync(path.dirname(path.join(configHome, relative)), { recursive: true });
    fs.writeFileSync(path.join(configHome, relative), '{"type":"session_meta"}\n', "utf8");
    return relative;
  }

  async function codexChatOnWorkAccount(overrides: Record<string, unknown> = {}) {
    const store = getMachineProviderInstanceStore();
    const work = store.create({ provider: "codex", label: "Work" }).instance;
    const personal = store.create({ provider: "codex", label: "Personal" }).instance;
    const events: AgentChatEventEnvelope[] = [];
    const onAccountSwitched = vi.fn();
    const { service } = createService({ onEvent: (event: AgentChatEventEnvelope) => events.push(event), onAccountSwitched, ...overrides });
    const chat = await service.createSession({
      laneId: "lane-1",
      provider: "codex",
      model: "gpt-5.5",
      modelId: "openai/gpt-5.5",
      instanceId: work.id,
    });
    chat.threadId = "thread-to-switch";
    const rollout = writeCodexRollout(work.configHome, "thread-to-switch");
    return { service, chat, work, personal, rollout, events, onAccountSwitched };
  }

  it("moves an idle chat to another account in place, keeping its thread", async () => {
    const { service, chat, work, personal, rollout, events, onAccountSwitched } = await codexChatOnWorkAccount();
    await signIn("codex", personal.configHome, "personal@example.com");

    const result = await service.switchAccount({ sessionId: chat.id, instanceId: personal.id });

    expect(result).toEqual({ ok: true, instanceId: personal.id });
    expect((await service.getSessionSummary(chat.id))?.instanceId).toBe(personal.id);
    // The new account can resume the same thread id; the old one keeps its copy.
    expect(fs.existsSync(path.join(personal.configHome, rollout))).toBe(true);
    expect(fs.existsSync(path.join(work.configHome, rollout))).toBe(true);
    expect(events).toContainEqual(expect.objectContaining({
      sessionId: chat.id,
      event: expect.objectContaining({ type: "session_meta_updated", instanceId: personal.id }),
    }));
    expect(onAccountSwitched).toHaveBeenCalledTimes(1);
  });

  // Only an explicit switch may move this thread, even if the default holds a stale copy.
  it.each([
    { name: "recorded at its removal", keepRecord: true, toDefault: false },
    { name: "removed before removals were recorded", keepRecord: false, toDefault: false },
    { name: "switching back to the default account", keepRecord: true, toDefault: true },
  ])("copies the newest copy from a removed account's home ($name), never the default's stale one", async ({ keepRecord, toDefault }) => {
    process.env.CODEX_HOME = path.join(tmpHomeRoot, "codex-default-home");
    const { service, chat, work, personal, rollout } = await codexChatOnWorkAccount();
    const store = getMachineProviderInstanceStore();
    const target = toDefault ? store.getDefault("codex") : personal;
    await signIn("codex", target.configHome, toDefault ? "default@example.com" : "personal@example.com");
    fs.writeFileSync(path.join(work.configHome, rollout), "the real conversation\n", "utf8");
    const staleCopy = path.join(store.getDefault("codex").configHome, rollout);
    fs.mkdirSync(path.dirname(staleCopy), { recursive: true });
    fs.writeFileSync(staleCopy, "a copy from days earlier\n", "utf8");
    const daysAgo = new Date(Date.now() - 3 * 24 * 60 * 60 * 1000);
    fs.utimesSync(staleCopy, daysAgo, daysAgo);
    store.remove(work.id);
    if (!keepRecord) {
      const registry = JSON.parse(fs.readFileSync(store.registryPath, "utf8"));
      delete registry.removed;
      fs.writeFileSync(store.registryPath, JSON.stringify(registry), "utf8");
    }

    await expect(service.sendMessage({ sessionId: chat.id, text: "Continue" })).rejects.toThrow(/Choose an account/);
    const result = await service.switchAccount({ sessionId: chat.id, instanceId: target.id });

    expect(result).toEqual({ ok: true, instanceId: target.id });
    expect((await service.getSessionSummary(chat.id))?.instanceId).toBe(target.id);
    expect(fs.readFileSync(path.join(target.configHome, rollout), "utf8")).toBe("the real conversation\n");
    // The switch keeps the thread pointer, so the next turn resumes that copy.
    expect(readPersistedChatState(chat.id).threadId).toBe("thread-to-switch");
  });

  it.each([
    { name: "a turn is running", reason: "busy", signedIn: true, arrange: (chat: { status: string }) => { chat.status = "active"; } },
    { name: "the account is signed out", reason: "signed_out", signedIn: false, arrange: () => {} },
    { name: "a saved key pays for the chat", reason: "failed", signedIn: true, arrange: (chat: { credentialId?: string }) => { chat.credentialId = "cred-1"; } },
  ])("refuses the switch when $name and leaves the chat where it was", async ({ reason, signedIn, arrange }) => {
    const { service, chat, work, personal, rollout, onAccountSwitched } = await codexChatOnWorkAccount();
    if (signedIn) await signIn("codex", personal.configHome, "personal@example.com");
    arrange(chat as never);

    const result = await service.switchAccount({ sessionId: chat.id, instanceId: personal.id });

    expect(result).toMatchObject({ ok: false, reason });
    expect((await service.getSessionSummary(chat.id))?.instanceId).toBe(work.id);
    expect(fs.existsSync(path.join(personal.configHome, rollout))).toBe(false);
    expect(onAccountSwitched).not.toHaveBeenCalled();
  });

  it("moves a fresh Claude fork with the source thread its first turn forks", async () => {
    const makeWarmHandle = (sdkSessionId: string) => ({
      send: vi.fn().mockResolvedValue(undefined),
      stream: vi.fn(() => (async function* () {
        yield { type: "result", subtype: "success", is_error: false, session_id: sdkSessionId, usage: { input_tokens: 1, output_tokens: 1 } };
      })()),
      close: vi.fn(),
      sessionId: sdkSessionId,
      setPermissionMode: vi.fn().mockResolvedValue(undefined),
    });
    vi.mocked(claudeSdkCreateSessionCompat)
      .mockReturnValueOnce(makeWarmHandle("fork-source-sdk") as any)
      .mockReturnValueOnce(makeWarmHandle("fork-target-warmup-sdk") as any);
    // The fork's own id exists before any file for it does.
    vi.mocked(claudeSdkResumeSessionCompat).mockReturnValue(makeWarmHandle("fork-own-sdk") as any);
    const store = getMachineProviderInstanceStore();
    const work = store.create({ provider: "claude", label: "Work" }).instance;
    const personal = store.create({ provider: "claude", label: "Personal" }).instance;
    await signIn("claude", personal.configHome, "personal@example.com");
    const { service } = createService();
    const source = await service.createSession({
      laneId: "lane-1",
      provider: "claude",
      model: "sonnet",
      modelId: "anthropic/claude-sonnet-5",
      instanceId: work.id,
    });
    await service.runSessionTurn({ sessionId: source.id, text: "Start." });
    await vi.waitFor(() => {
      expect(readPersistedChatState(source.id).sdkSessionId).toBeTruthy();
    });
    const sourceSdkSessionId = readPersistedChatState(source.id).sdkSessionId as string;
    const sourceThread = path.join("projects", "-lane-1", `${sourceSdkSessionId}.jsonl`);
    fs.mkdirSync(path.dirname(path.join(work.configHome, sourceThread)), { recursive: true });
    fs.writeFileSync(path.join(work.configHome, sourceThread), '{"type":"user"}\n', "utf8");
    const fork = await service.handoffSession({
      sourceSessionId: source.id,
      targetModelId: "anthropic/claude-sonnet-5",
      mode: "fork",
    });
    expect(readPersistedChatState(fork.session.id).forkFromSdkSessionId).toBe(sourceSdkSessionId);

    const result = await service.switchAccount({ sessionId: fork.session.id, instanceId: personal.id });

    expect(result).toEqual({ ok: true, instanceId: personal.id });
    expect(fs.existsSync(path.join(personal.configHome, sourceThread))).toBe(true);
    expect((await service.getSessionSummary(fork.session.id))?.instanceId).toBe(personal.id);
  });
});
