import {
  AgentChatEventEnvelope,
  claudeSdkCreateSessionCompat,
  claudeSdkResumeSessionCompat,
  createService,
  detectAllAuth,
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

  // Received in 2026, long after the creation date encoded by the UUID.
  const threadIdToSwitch = "0199aaaa-bbbb-7ccc-8ddd-eeeeffff0033";
  function writeCodexRollout(configHome: string, threadId: string): string {
    const relative = path.join("sessions", "2026", "10", "05", `rollout-2026-10-05T00-00-00-${threadId}.jsonl`);
    fs.mkdirSync(path.dirname(path.join(configHome, relative)), { recursive: true });
    fs.writeFileSync(path.join(configHome, relative), JSON.stringify({ type: "session_meta", payload: { id: threadId } }) + "\n");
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
    chat.threadId = threadIdToSwitch;
    const rollout = writeCodexRollout(work.configHome, threadIdToSwitch);
    return { service, chat, work, personal, rollout, events, onAccountSwitched };
  }

  it("moves a fork between accounts in place without exposing later turns or breaking its descendants", async () => {
    const { service, chat, work, personal, rollout, events, onAccountSwitched } = await codexChatOnWorkAccount();
    await signIn("codex", personal.configHome, "personal@example.com");
    const parent = "0199aaaa-bbbb-7ccc-8ddd-eeeeffff0022";
    const parentPath = path.join(work.configHome, writeCodexRollout(work.configHome, parent));
    const prefix = JSON.stringify({ type: "session_meta", ordinal: 0, payload: { id: parent, history_mode: "paginated" } })
      + '\n{"ordinal":1,"type":"response_item","payload":{"text":"Inherited"}}\n';
    const child = JSON.stringify({ type: "session_meta", ordinal: 2, payload: {
      id: chat.threadId, history_mode: "paginated",
      history_base: { thread_id: parent, end_ordinal_exclusive: 2, end_byte_offset: Buffer.byteLength(prefix) },
    } }) + '\n{"ordinal":3,"type":"response_item","payload":{"text":"Branch"}}\n';
    fs.writeFileSync(path.join(work.configHome, rollout), child);
    fs.unlinkSync(parentPath);
    const refused = await service.switchAccount({ sessionId: chat.id, instanceId: personal.id });
    expect(refused.ok).toBe(false);
    expect((await service.getSessionSummary(chat.id))?.instanceId).toBe(work.id);
    expect(fs.existsSync(path.join(personal.configHome, rollout))).toBe(false);
    fs.writeFileSync(parentPath, prefix + '{"ordinal":2,"type":"response_item","payload":{"text":"Private later turn"}}\n');
    // An earlier version copied just the leaf and made it look newer.
    const unverified = path.join(personal.configHome, writeCodexRollout(personal.configHome, threadIdToSwitch));
    fs.writeFileSync(unverified, child);
    const future = new Date(Date.now() + 60_000);
    fs.utimesSync(unverified, future, future);
    await expect(service.switchAccount({ sessionId: chat.id, instanceId: personal.id })).resolves.toMatchObject({ ok: false });
    expect((await service.getSessionSummary(chat.id))?.instanceId).toBe(work.id);
    expect(fs.readFileSync(unverified, "utf8")).toBe(child);
    fs.unlinkSync(unverified);
    const result = await service.switchAccount({ sessionId: chat.id, instanceId: personal.id });

    expect(result).toEqual({ ok: true, instanceId: personal.id });
    expect((await service.getSessionSummary(chat.id))?.instanceId).toBe(personal.id);
    // The new account can resume the same thread id; the old one keeps its copy.
    const copied = fs.readFileSync(path.join(personal.configHome, rollout), "utf8");
    expect(copied).toContain("Inherited");
    expect(copied).toContain("Branch");
    expect(copied).not.toMatch(/history_base|Private later turn/);
    expect(fs.readFileSync(path.join(work.configHome, rollout), "utf8")).toBe(child);
    expect(events).toContainEqual(expect.objectContaining({
      sessionId: chat.id,
      event: expect.objectContaining({ type: "session_meta_updated", instanceId: personal.id }),
    }));
    expect(onAccountSwitched).toHaveBeenCalledTimes(1);
    const added = '{"ordinal":4,"type":"response_item","payload":{"text":"Added while away"}}\n';
    fs.appendFileSync(path.join(personal.configHome, rollout), added);
    const past = new Date(Date.now() - 60_000);
    fs.utimesSync(path.join(work.configHome, rollout), past, past);
    await signIn("codex", work.configHome, "work@example.com");
    await expect(service.switchAccount({ sessionId: chat.id, instanceId: work.id })).resolves.toMatchObject({ ok: true });
    expect(fs.readFileSync(path.join(work.configHome, rollout), "utf8")).toBe(child + added);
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
    fs.appendFileSync(path.join(work.configHome, rollout), '{"type":"response_item","payload":{"text":"the real conversation"}}\n');
    const newest = fs.readFileSync(path.join(work.configHome, rollout), "utf8");
    const staleCopy = path.join(store.getDefault("codex").configHome, rollout);
    fs.mkdirSync(path.dirname(staleCopy), { recursive: true });
    fs.writeFileSync(staleCopy, newest.slice(0, newest.indexOf("\n") + 1), "utf8");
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
    expect(fs.readFileSync(path.join(target.configHome, rollout), "utf8")).toBe(newest);
    // The switch keeps the thread pointer, so the next turn resumes that copy.
    expect(readPersistedChatState(chat.id).threadId).toBe(threadIdToSwitch);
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

it("restores a paginated Codex fork after its parents disappear, excluding later turns on each branch", async () => {
  const home = path.join(tmpHomeRoot, "codex-paged");
  process.env.CODEX_HOME = home;
  vi.mocked(detectAllAuth).mockResolvedValue([
    { type: "cli-subscription", cli: "codex", path: "/usr/local/bin/codex", authenticated: true, verified: true },
  ] as any);
  const { service } = createService();
  const chat = await service.createSession({ laneId: "lane-1", provider: "codex", model: "gpt-5.5", modelId: "openai/gpt-5.5" });
  const root = "0199aaaa-bbbb-7ccc-8ddd-eeeeffff0011";
  const parent = "0199aaaa-bbbb-7ccc-8ddd-eeeeffff0022";
  const leaf = "0199aaaa-bbbb-7ccc-8ddd-eeeeffff0033";
  chat.threadId = leaf;
  const dir = path.join(home, "sessions", "2026", "12", "29");
  fs.mkdirSync(dir, { recursive: true });
  const file = (id: string) => path.join(dir, "rollout-2026-12-29T00-00-00-" + id + ".jsonl");
  const message = (ordinal: number, text: string) =>
    JSON.stringify({ ordinal, type: "response_item", payload: { text } }) + "\n";
  const header = (ordinal: number, id: string, from?: string, prefix = "") => JSON.stringify({
    ordinal, type: "session_meta", payload: {
      id, session_id: id, cwd: "/old/home", history_mode: "paginated",
      ...(from ? { history_base: { thread_id: from, end_ordinal_exclusive: ordinal, end_byte_offset: Buffer.byteLength(prefix) } } : {}),
    },
  }) + "\n";
  const initial = header(0, root) + message(1, "First 🐢");
  const branch = header(2, parent, root, initial) + message(3, "Second");
  fs.writeFileSync(file(parent), branch + message(4, "Unrelated branch"));
  fs.writeFileSync(file(leaf), header(4, leaf, parent, branch) + message(5, "Third"));
  const request = { sourceSessionId: chat.id, handoffId: "paged-history", targetModelId: "openai/gpt-5.5" };
  // A missing or mismatched ancestor must leave Chat on its existing
  // transcript replay path, never a native copy with turns missing.
  const fallback = await service.prepareCloudRestCapsule(request);
  expect(fallback.capsule.forkTransport).toBeUndefined();
  fs.writeFileSync(file(root), initial.replace('"ordinal":1', '"ordinal":9'));
  const mismatched = await service.prepareCloudRestCapsule(request);
  expect(mismatched.capsule.forkTransport).toBeUndefined();
  fs.writeFileSync(file(root), initial + message(2, "Unrelated parent"));
  const { capsule } = await service.prepareCloudRestCapsule(request);
  expect(capsule.forkTransport?.kind).toBe("codex-rollout");
  fs.unlinkSync(file(root));
  fs.unlinkSync(file(parent));
  const stale = header(0, leaf) + message(1, "Stale here");
  fs.writeFileSync(file(leaf), stale);
  const restore = { sessionId: "restored-independent", laneId: "lane-1", modelId: request.targetModelId, title: null, envelopes: [], capsule };
  const restored = await service.restoreSavedCloudChat(restore);
  expect(restored.restoredWith).toBe("capsule");
  const id = String(readPersistedChatState(restore.sessionId).threadId);
  expect(id).not.toBe(leaf);
  const { verifiedCodexResumePath } = await import("../externalSessions/discoverCodex");
  const placed = await verifiedCodexResumePath(id, home, null);
  const [first, ...body] = fs.readFileSync(placed!, "utf8").split("\n");
  expect(JSON.parse(first)).toMatchObject({ ordinal: 0, payload: { id, session_id: id, forked_from_id: leaf, history_mode: "paginated" } });
  expect(JSON.parse(first).payload.history_base).toBeUndefined();
  expect(body.join("\n")).toBe(message(1, "First 🐢") + message(3, "Second") + message(5, "Third"));
  expect(fs.readFileSync(file(leaf), "utf8")).toBe(stale);
  expect(mockState.codexRequestPayloads.some(({ method }) => method === "turn/start")).toBe(false);
});
