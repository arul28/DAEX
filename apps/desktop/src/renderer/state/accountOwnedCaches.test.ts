/* @vitest-environment jsdom */
import { afterEach, describe, expect, it, vi } from "vitest";
import type { AdeAccountStatus } from "../../shared/types";

/**
 * Data read through another machine's copy belongs to the account it was read
 * under: on a sign-out or another account, every cache of it is dropped, in
 * memory and in this computer's storage (the saved lane lists,
 * `persistedLaneCache.ts`). This computer's own folders are this disk's and
 * stay out of it.
 */

function status(userId: string | null): AdeAccountStatus {
  return { signedIn: userId != null, userId, email: null, name: null, expiresAt: null, provider: null, imageUrl: null } as AdeAccountStatus;
}

afterEach(() => {
  window.localStorage.clear();
  delete (window as unknown as { __adeWebClient?: boolean }).__adeWebClient;
});

describe("caches of another machine's data", () => {
  it("drops queued personal messages across account changes and rejects late replies for the same chat", async () => {
    vi.resetModules();
    const { publishAccountStatus } = await import("../lib/account");
    const { accountReadStamp } = await import("./accountScopedStorage");
    const { addOutgoingMessage, outgoingMessagesOf, patchOutgoingMessage } = await import("../components/chat/outgoingMessages");
    const message = {
      clientSendId: "first", sessionId: "shared-id", timestamp: new Date().toISOString(),
      personalAccount: accountReadStamp(), text: "first draft", attachments: [], contextAttachments: [],
      turnId: null, place: "queue" as const, state: "sending" as const, takenBackBy: null, steerId: null,
    };
    addOutgoingMessage(message);
    publishAccountStatus(status("user-a"));
    expect(outgoingMessagesOf(message.sessionId)).toEqual([message]);
    publishAccountStatus(status("user-b"));
    expect(outgoingMessagesOf(message.sessionId)).toHaveLength(0);
    const next = { ...message, personalAccount: accountReadStamp(), clientSendId: "second", text: "second draft" };
    addOutgoingMessage(next);
    addOutgoingMessage({ ...message, state: "sent" });
    patchOutgoingMessage(message.sessionId, message.clientSendId, { state: "sent" });
    expect(outgoingMessagesOf(message.sessionId)).toEqual([next]);
    addOutgoingMessage({ ...message, personalAccount: null, sessionId: "work" });
    publishAccountStatus(status(null));
    publishAccountStatus(status("user-a"));
    addOutgoingMessage(message);
    expect(outgoingMessagesOf(message.sessionId)).toHaveLength(0);
    expect(outgoingMessagesOf("work")).toHaveLength(1);
  });

  it.each([
    { name: "the first answer at launch drops nothing", steps: [status("user-a")], drops: 0 },
    { name: "another account drops every cache once", steps: [status("user-a"), status("user-b")], drops: 1 },
    { name: "a sign-out drops every cache", steps: [status("user-a"), status(null)], drops: 1 },
    { name: "the same account again drops nothing", steps: [status("user-a"), status("user-a")], drops: 0 },
  ])("$name", async ({ steps, drops }) => {
    vi.resetModules();
    const { publishAccountStatus } = await import("../lib/account");
    // The window follows the account status from load.
    (await import("./accountScopedStorage")).accountScope();
    const { registerAccountOwnedCache } = await import("./accountOwnedCaches");
    const first = vi.fn();
    const second = vi.fn();
    registerAccountOwnedCache("first", first);
    registerAccountOwnedCache("second", second);
    for (const step of steps) publishAccountStatus(step);
    expect([first.mock.calls.length, second.mock.calls.length]).toEqual([drops, drops]);
  });

  it.each([
    { name: "a read stamped before the first answer counts for that first account", before: [], after: [status("user-a")], copy: "remote:t:p", owned: true },
    { name: "and not past a later change of account", before: [], after: [status("user-a"), status("user-b")], copy: "remote:t:p", owned: false },
    { name: "a read stamped under one account is not the next one's", before: [status("user-a")], after: [status("user-b")], copy: "remote:t:p", owned: false },
    { name: "a sign-out ends it too", before: [status("user-a")], after: [status(null)], copy: "remote:t:p", owned: false },
    { name: "the same account again keeps it", before: [status("user-a")], after: [status("user-a")], copy: "remote:t:p", owned: true },
    { name: "this computer's own copy is never another account's", before: [status("user-a")], after: [status("user-b")], copy: "local:/repo", owned: true },
  ])("$name", async ({ before, after, copy, owned }) => {
    vi.resetModules();
    const { publishAccountStatus } = await import("../lib/account");
    const { accountReadStamp, accountScope } = await import("./accountScopedStorage");
    const { isReadStillOwned } = await import("./accountOwnedCaches");
    // The window follows the account status from load.
    accountScope();
    for (const step of before) publishAccountStatus(step);
    const stamp = accountReadStamp();
    for (const step of after) publishAccountStatus(step);
    expect(isReadStillOwned(copy, stamp)).toBe(owned);
  });

  it("bumps saved-chat hydration generation and isolates activeSavedReadTicks on first sign-out after ADE Web fresh sign-in", async () => {
    vi.resetModules();
    const { publishAccountStatus } = await import("../lib/account");
    const { accountScope } = await import("./accountScopedStorage");
    accountScope();
    // Simulate ADE Web fresh sign-in: User A signs in BEFORE `cloudSavedChatsSync` is lazily imported.
    publishAccountStatus(status("user-a"));

    const sync = await import("./cloudSavedChatsSync");
    const { useAppStore } = await import("./appStore");
    const { SAVED_CHATS_MACHINE_PREFIX } = await import("../../shared/cloudSavedChats");
    useAppStore.setState({ projectBinding: null, crossMachineLanesByMachineId: {} });

    const genA = sync.currentSavedChatsAccountGeneration();
    const readA = sync.beginSavedChatRead();

    // First sign-out / switch to Account B must bump `hydratedAccountGeneration` AND isolate `activeSavedReadTicks`.
    publishAccountStatus(status("user-b"));
    expect(sync.currentSavedChatsAccountGeneration()).toBeGreaterThan(genA);

    // Account A's late hydration reply is rejected by the bumped accountGeneration.
    const leaked = sync.hydrateSavedChatRowInUnion({
      machineKey: "mk-account-a",
      chatId: "chat-account-a",
      instanceId: "inst-a",
      lastSeq: 1,
      updatedAt: Date.parse("2026-12-25T10:00:00Z"),
      title: "Account A Secret",
      laneId: "lane-a",
      laneName: "Lane A",
      status: "completed",
      toolType: "claude-chat",
      provider: "claude",
      model: null,
      projectKey: "github.com/acme/repo",
      projectId: "proj-1",
      projectRoot: "/repo",
      lastActivityAt: "2026-12-25T10:00:00Z",
      computer: { state: "exists" },
    }, { accountGeneration: genA });
    expect(leaked).toBeNull();
    expect(useAppStore.getState().crossMachineLanesByMachineId[`${SAVED_CHATS_MACHINE_PREFIX}mk-account-a`]).toBeUndefined();

    // Under Account B, start a read, delete a chat, then let Account A's abandoned `readA.end()` run.
    // `readA.end()` MUST NOT release Account B's active read tick!
    const readB = sync.beginSavedChatRead();
    sync.noteCloudSavedChatsDeleted({ chatIds: ["chat-b-deleted"] });
    readA.end();

    const prevAde = window.ade;
    window.ade = {
      ...prevAde,
      cloud: {
        ...prevAde?.cloud,
        savedChats: { list: vi.fn().mockResolvedValue({ chats: [], nextCursor: null }) },
      },
    } as unknown as Window["ade"];
    try {
      await sync.refreshCloudSavedChats({ projectKey: "github.com/acme/repo", isActive: () => true, connections: [] as never });
      // Because `readB` is still pinned (untouched by `readA.end()`), `chat-b-deleted` cannot be revived.
      const revived = sync.hydrateSavedChatRowInUnion({
        machineKey: "mk-account-b",
        chatId: "chat-b-deleted",
        instanceId: "inst-b",
        lastSeq: 1,
        updatedAt: Date.parse("2026-12-25T10:00:00Z"),
        title: "Deleted under B",
        laneId: "lane-b",
        laneName: "Lane B",
        status: "completed",
        toolType: "claude-chat",
        provider: "claude",
        model: null,
        projectKey: "github.com/acme/repo",
        projectId: "proj-1",
        projectRoot: "/repo",
        lastActivityAt: "2026-12-25T10:00:00Z",
        computer: { state: "exists" },
      }, { accountGeneration: sync.currentSavedChatsAccountGeneration(), startDeleteTick: readB.tick });
      expect(revived).toBeNull();
    } finally {
      readB.end();
      window.ade = prevAde;
    }
  });

  it("drops in-flight connectOnlineUnconnectedMachinesForTarget replies on account switch before writing lane index or connecting", async () => {
    vi.resetModules();
    const { publishAccountStatus } = await import("../lib/account");
    const { accountScope } = await import("./accountScopedStorage");
    accountScope();
    publishAccountStatus(status("user-a"));

    const { connectOnlineUnconnectedMachinesForTarget } = await import("../lib/otherMachineNavigation");
    const { adeCloudLaneComputersNow } = await import("./adeCloudLaneIndex");

    let resolveCloudList!: (value: unknown) => void;
    const cloudListPromise = new Promise((resolve) => {
      resolveCloudList = resolve;
    });
    const connectMachine = vi.fn().mockResolvedValue(undefined);
    const prevAde = window.ade;
    window.ade = {
      ...prevAde,
      cloud: {
        ...prevAde?.cloud,
        listMachines: vi.fn().mockReturnValue(cloudListPromise),
        savedChats: { list: vi.fn().mockResolvedValue({ chats: [], nextCursor: null }) },
      },
      account: {
        ...prevAde?.account,
        listMachines: vi.fn().mockResolvedValue({
          machines: [{ machineKey: "mk-account-a-box", status: "online" }],
        }),
      },
    } as unknown as Window["ade"];

    try {
      const pending = connectOnlineUnconnectedMachinesForTarget(
        {
          accountMachineKey: "mk-account-a-box",
          sessionId: "chat-account-a-1",
          laneId: "lane-account-a-1",
          repoOrigin: "github.com/acme/repo",
        },
        {
          getConnectionSnapshot: vi.fn().mockResolvedValue({ connections: [] } as never),
          connectMachine,
        },
      );

      // Account switches from A to B while Account A's `cloud.listMachines` is still in flight.
      publishAccountStatus(status("user-b"));
      resolveCloudList({
        state: "ok",
        machines: [{
          instanceId: "inst-account-a",
          machineKey: "mk-account-a-box",
          state: "running",
          lane: { laneId: "lane-account-a-1", laneName: "Account A Lane", projectOrigin: "github.com/acme/repo" },
        }],
      });

      await expect(pending).resolves.toEqual({ kind: "none" });
      expect(adeCloudLaneComputersNow()).toEqual([]);
      expect(connectMachine).not.toHaveBeenCalled();
    } finally {
      window.ade = prevAde;
    }
  });
});

describe("persisted lane cache of another machine's copy", () => {
  // Saved on a shared computer, another machine's lane list must never be
  // shown to the next person who signs in.
  const REMOTE_KEY = "remote:target-1:project-1";
  const STORAGE_KEY = `ade.laneCache.v1:${encodeURIComponent(REMOTE_KEY)}`;
  const LANES = [{ id: "lane-remote", name: "Remote lane" }] as never[];

  /** A fresh window: the account is not known until a status is published. */
  async function launch(options: { web?: boolean } = {}) {
    vi.resetModules();
    (window as unknown as { __adeWebClient?: boolean }).__adeWebClient = options.web === true;
    const account = await import("../lib/account");
    // The window follows the account status from load (its account-scoped copies start it).
    const scoped = await import("./accountScopedStorage");
    scoped.accountScope();
    const cache = await import("./persistedLaneCache");
    return { publish: account.publishAccountStatus, readStamp: scoped.accountReadStamp, ...cache };
  }

  /** What an earlier launch left in storage. */
  function stored(entry: Record<string, unknown>): void {
    window.localStorage.setItem(STORAGE_KEY, JSON.stringify({ savedAt: Date.now(), lanes: LANES, ...entry }));
  }

  it.each([
    {
      name: "restores for the account it was saved for",
      run: async () => {
        const first = await launch();
        first.publish(status("user-a"));
        expect(first.persistLaneCache(REMOTE_KEY, LANES, first.readStamp())).toBe(true);
        const next = await launch();
        next.publish(status("user-a"));
        expect(next.readPersistedLaneCache(REMOTE_KEY)?.lanes).toEqual(LANES);
      },
    },
    {
      name: "never restores for another account",
      run: async () => {
        const { publish, readPersistedLaneCache } = await launch();
        publish(status("user-b"));
        stored({ owner: "user-a" });
        expect(readPersistedLaneCache(REMOTE_KEY)).toBeNull();
      },
    },
    {
      name: "reads nothing while the account is unknown, and restores once it is known",
      run: async () => {
        stored({ owner: "user-a" });
        const { publish, readPersistedLaneCache, onPendingLaneCacheRestore } = await launch();
        const restored = vi.fn();
        onPendingLaneCacheRestore(restored);
        expect(readPersistedLaneCache(REMOTE_KEY)).toBeNull();
        expect(restored).not.toHaveBeenCalled();
        publish(status("user-a"));
        expect(restored).toHaveBeenCalledWith(REMOTE_KEY, { lanes: LANES, laneSnapshots: [], readFor: expect.objectContaining({ scope: "user-a" }) });
      },
    },
    {
      name: "is gone after a sign-out, even when the same account signs back in",
      run: async () => {
        const { publish, persistLaneCache, readPersistedLaneCache, readStamp } = await launch();
        publish(status("user-a"));
        persistLaneCache(REMOTE_KEY, LANES, readStamp());
        publish(status(null));
        publish(status("user-a"));
        expect(readPersistedLaneCache(REMOTE_KEY)).toBeNull();
      },
    },
    {
      name: "drops an older build's entry that names no account",
      run: async () => {
        const { publish, readPersistedLaneCache } = await launch();
        publish(status("user-a"));
        stored({});
        expect(readPersistedLaneCache(REMOTE_KEY)).toBeNull();
        expect(window.localStorage.getItem(STORAGE_KEY)).toBeNull();
      },
    },
    {
      name: "keeps nothing on the web client",
      run: async () => {
        stored({ owner: "user-a" });
        const { publish, persistLaneCache, readPersistedLaneCache, readStamp } = await launch({ web: true });
        publish(status("user-a"));
        expect(readPersistedLaneCache(REMOTE_KEY)).toBeNull();
        expect(window.localStorage.getItem(STORAGE_KEY)).toBeNull();
        expect(persistLaneCache(REMOTE_KEY, LANES, readStamp())).toBe(false);
        expect(window.localStorage.length).toBe(0);
      },
    },
  ])("$name", async ({ run }) => {
    await run();
  });

  it("drops personal runtime catalogs and rejects out-of-order or stale-account catalog and slash-command writes", async () => {
    vi.resetModules();
    const { publishAccountStatus } = await import("../lib/account");
    (await import("./accountScopedStorage")).accountScope();
    const catalogCache = await import("../components/shared/ModelPicker/runtimeCatalogCache");
    const slashCache = await import("../lib/agentChatSlashCommandsCache");
    const scopeKey = catalogCache.personalChatCatalogScopeKey("machine-a");
    const cat = (tag: string) => ({ tag, groups: [] } as unknown as import("../../shared/types").AgentChatModelCatalog);
    const tagOf = (c: import("../../shared/types").AgentChatModelCatalog | null | undefined) => (c as { tag?: string } | null | undefined)?.tag;

    publishAccountStatus(status("user-a"));
    const scopeSerial = catalogCache.reserveRuntimeCatalogScope(scopeKey);
    const invalidationGeneration = catalogCache.runtimeCatalogScopeInvalidationGeneration(scopeKey);
    const seq1 = catalogCache.beginRuntimeCatalogRead(scopeKey);
    const seq2 = catalogCache.beginRuntimeCatalogRead(scopeKey);

    catalogCache.rememberRuntimeCatalog(cat("newer"), { mode: "refresh-stale", scopeKey, scopeSerial, invalidationGeneration, readSeq: seq2 });
    expect(tagOf(catalogCache.getSharedRuntimeCatalog(scopeKey))).toBe("newer");
    const rolled = catalogCache.rememberRuntimeCatalog(cat("older"), { mode: "refresh-stale", scopeKey, scopeSerial, invalidationGeneration, readSeq: seq1 });
    expect(tagOf(rolled)).toBe("newer");
    expect(tagOf(catalogCache.getSharedRuntimeCatalog(scopeKey))).toBe("newer");

    let releaseSlash!: (cmds: import("../../shared/types").AgentChatSlashCommand[]) => void;
    const pendingSlash = slashCache.getScopedSlashCommandsCached(
      scopeKey,
      "session:chat-a",
      () => new Promise((resolve) => { releaseSlash = resolve; }),
    );
    catalogCache.rememberRuntimeCatalog(cat("default-local"), { mode: "refresh-stale", scopeKey: catalogCache.DEFAULT_RUNTIME_CATALOG_SCOPE });

    publishAccountStatus(status("user-b"));
    expect(catalogCache.getSharedRuntimeCatalog(scopeKey)).toBeNull();
    expect(tagOf(catalogCache.getSharedRuntimeCatalog(catalogCache.DEFAULT_RUNTIME_CATALOG_SCOPE))).toBe("default-local");
    catalogCache.rememberRuntimeCatalog(cat("pre-account"), { mode: "force", scopeKey, scopeSerial, invalidationGeneration, readSeq: seq2 });
    expect(catalogCache.getSharedRuntimeCatalog(scopeKey)).toBeNull();

    releaseSlash([{ name: "/old-a", description: "old" } as import("../../shared/types").AgentChatSlashCommand]);
    await pendingSlash;
    expect(slashCache.peekScopedSlashCommandsCache(scopeKey, "session:chat-a")).toBeUndefined();

    // Forced scoped slash-command refresh:
    //  a) Forced success beats older pending response in both orders;
    //  b) Forced failure while older initial read is pending lets the older valid read populate;
    //  c) Forced failure after a valid cached list keeps the last valid list (expired for retry).
    let releaseEarly!: (cmds: import("../../shared/types").AgentChatSlashCommand[]) => void;
    let releaseForced!: (cmds: import("../../shared/types").AgentChatSlashCommand[]) => void;
    const earlyCmd = [{ name: "/early", description: "early" } as import("../../shared/types").AgentChatSlashCommand];
    const fullCmd = [{ name: "/full", description: "full" } as import("../../shared/types").AgentChatSlashCommand];
    const pEarly = slashCache.getScopedSlashCommandsCached(scopeKey, "session:chat-b", () => new Promise((r) => { releaseEarly = r; }));
    const pForced = slashCache.getScopedSlashCommandsCached(scopeKey, "session:chat-b", () => new Promise((r) => { releaseForced = r; }), { force: true });
    releaseForced(fullCmd);
    expect(await pForced).toEqual(fullCmd);
    releaseEarly(earlyCmd);
    await pEarly;
    expect(slashCache.peekScopedSlashCommandsCache(scopeKey, "session:chat-b")).toEqual(fullCmd);

    // Forced failure preserves existing cached commands (never wipes last valid list)
    await expect(slashCache.getScopedSlashCommandsCached(scopeKey, "session:chat-b", () => Promise.reject(new Error("boom")), { force: true })).rejects.toThrow("boom");
    expect(slashCache.peekScopedSlashCommandsCache(scopeKey, "session:chat-b")).toEqual(fullCmd);

    // Forced failure while an older initial read is still pending allows the older read to populate
    let releaseInit!: (cmds: import("../../shared/types").AgentChatSlashCommand[]) => void;
    let rejectForced!: (err: Error) => void;
    const pInit = slashCache.getScopedSlashCommandsCached(scopeKey, "session:chat-c", () => new Promise((r) => { releaseInit = r; }));
    const pForcedFail = slashCache.getScopedSlashCommandsCached(scopeKey, "session:chat-c", () => new Promise((_, rej) => { rejectForced = rej; }), { force: true });
    rejectForced(new Error("transient"));
    await expect(pForcedFail).rejects.toThrow("transient");
    releaseInit(earlyCmd);
    await pInit;
    expect(slashCache.peekScopedSlashCommandsCache(scopeKey, "session:chat-c")).toEqual(earlyCmd);

    // Initial pending -> forced fails (deletes empty entry) -> retry succeeds /fresh ->
    // older initial resolves /old: monotonic request counter prevents /old overwriting /fresh on remount.
    let releaseOld!: (cmds: import("../../shared/types").AgentChatSlashCommand[]) => void;
    let rejectFirstForced!: (err: Error) => void;
    const freshCmd = [{ name: "/fresh", description: "fresh" } as import("../../shared/types").AgentChatSlashCommand];
    const oldCmd = [{ name: "/old", description: "old" } as import("../../shared/types").AgentChatSlashCommand];
    const pOld = slashCache.getScopedSlashCommandsCached(scopeKey, "session:chat-d", () => new Promise((r) => { releaseOld = r; }));
    const pFail2 = slashCache.getScopedSlashCommandsCached(scopeKey, "session:chat-d", () => new Promise((_, rej) => { rejectFirstForced = rej; }), { force: true });
    rejectFirstForced(new Error("transient-2"));
    await expect(pFail2).rejects.toThrow("transient-2");
    expect(await slashCache.getScopedSlashCommandsCached(scopeKey, "session:chat-d", () => Promise.resolve(freshCmd), { force: true })).toEqual(freshCmd);
    releaseOld(oldCmd);
    await pOld;
    expect(slashCache.peekScopedSlashCommandsCache(scopeKey, "session:chat-d")).toEqual(freshCmd);
    // Remount reads cached /fresh without issuing a new read or seeing /old.
    let remountReads = 0;
    expect(await slashCache.getScopedSlashCommandsCached(scopeKey, "session:chat-d", () => { remountReads += 1; return Promise.resolve([]); })).toEqual(freshCmd);
    expect(remountReads).toBe(0);
  });

  it("rejects stale-account shared runtime catalog fetches while preserving initial unknown-to-known hydration", async () => {
    vi.resetModules();
    const { publishAccountStatus } = await import("../lib/account");
    (await import("./accountScopedStorage")).accountScope();
    const catalogCache = await import("../components/shared/ModelPicker/runtimeCatalogCache");
    const { registerPersonalCatalogReader } = await import("../components/shared/ModelPicker/modelCatalog");
    const { fetchSharedRuntimeCatalog } = await import("../components/shared/ModelPicker/sharedCatalogFetch");
    const scopeKey = catalogCache.personalChatCatalogScopeKey("machine-shared");
    const cat = (tag: string) => ({ tag, groups: [] } as unknown as import("../../shared/types").AgentChatModelCatalog);
    const tagOf = (c: import("../../shared/types").AgentChatModelCatalog | null | undefined) => (c as { tag?: string } | null | undefined)?.tag;

    let callCount = 0;
    const resolvers: Array<(value: import("../../shared/types").AgentChatModelCatalog) => void> = [];
    const win = window as unknown as { ade?: { personalChats?: { call?: unknown } } };
    const prevAde = win.ade;
    win.ade = { personalChats: { call: () => Promise.resolve({}) } };
    const unregister = registerPersonalCatalogReader(scopeKey, () => {
      callCount += 1;
      return new Promise((resolve) => { resolvers.push(resolve); });
    });
    try {
      // 1) Initial unknown -> known account hydration is accepted.
      const pInitial = fetchSharedRuntimeCatalog({ scopeKey, mode: "refresh-stale" });
      publishAccountStatus(status("user-1"));
      resolvers.shift()!(cat("hydrated-user-1"));
      const rInitial = await pInitial;
      expect(rInitial.status).toBe("ok");
      expect(tagOf(catalogCache.getSharedRuntimeCatalog(scopeKey))).toBe("hydrated-user-1");

      // 2) Account change while a read is in flight: new account starts its own read (does not join)
      //    and the late user-1 response is rejected without repopulating the bucket.
      const pOld = fetchSharedRuntimeCatalog({ scopeKey, mode: "force" });
      publishAccountStatus(status("user-2"));
      expect(catalogCache.getSharedRuntimeCatalog(scopeKey)).toBeNull();
      const pNew = fetchSharedRuntimeCatalog({ scopeKey, mode: "force" });
      expect(callCount).toBe(3);
      resolvers.shift()!(cat("stale-user-1"));
      expect((await pOld).status).toBe("error");
      expect(catalogCache.getSharedRuntimeCatalog(scopeKey)).toBeNull();
      resolvers.shift()!(cat("fresh-user-2"));
      const rNew = await pNew;
      expect(rNew.status).toBe("ok");
      expect(tagOf(catalogCache.getSharedRuntimeCatalog(scopeKey))).toBe("fresh-user-2");
    } finally {
      unregister();
      win.ade = prevAde;
    }
  });

  it("keeps forced catalog refreshes over later cached reads and concurrent provider refreshes, and preserves full descriptors and slash fallback on error", async () => {
    vi.resetModules();
    const { publishAccountStatus } = await import("../lib/account");
    (await import("./accountScopedStorage")).accountScope();
    publishAccountStatus(status("user-1"));

    const catalogCache = await import("../components/shared/ModelPicker/runtimeCatalogCache");
    const modelCatalog = await import("../components/shared/ModelPicker/modelCatalog");
    const { fetchSharedRuntimeCatalog } = await import("../components/shared/ModelPicker/sharedCatalogFetch");
    const slashCache = await import("../lib/agentChatSlashCommandsCache");

    const makeCatalog = (tag: string, groupKeys: string[], extraModels?: Array<{ id: string; displayName: string; isAvailable: boolean; groupKey?: string }>) => ({
      tag,
      stale: false,
      groups: groupKeys.map((key) => ({
        key,
        label: key,
        providers: [{
          key,
          displayName: key,
          modelCount: extraModels ? extraModels.length : 1,
          subsections: [{
            key: `${key}-sub`,
            label: key,
            models: extraModels ?? [{ id: `${key}-model-${tag}`, displayName: `${key} ${tag}`, isAvailable: true, groupKey: key }],
          }],
        }],
      })),
    } as unknown as import("../../shared/types").AgentChatModelCatalog);
    const tagOf = (c: import("../../shared/types").AgentChatModelCatalog | null | undefined) => (c as { tag?: string } | null | undefined)?.tag;

    const scopeKey = catalogCache.personalChatCatalogScopeKey("machine-refresh-race");
    const win = window as unknown as {
      ade?: {
        personalChats?: { call?: unknown };
        agentChat?: { slashCommands?: unknown };
      };
    };
    const prevAde = win.ade;
    const pendingReads: Array<{ mode: string; refreshProvider?: string; resolve: (c: import("../../shared/types").AgentChatModelCatalog) => void }> = [];
    const projectSlashReads: Array<{ resolve: (v: import("../../shared/types").AgentChatSlashCommand[]) => void; reject: (e: Error) => void }> = [];
    win.ade = {
      personalChats: { call: () => Promise.resolve({}) },
      agentChat: {
        slashCommands: () => new Promise((resolve, reject) => {
          projectSlashReads.push({ resolve, reject });
        }),
      },
    };
    const unregister = modelCatalog.registerPersonalCatalogReader(scopeKey, (args) => (
      new Promise((resolve) => {
        pendingReads.push({ mode: args.mode ?? "cached", refreshProvider: args.refreshProvider, resolve });
      })
    ));

    try {
      // 1) Provider force refresh started first, then picker reopens with a fast cached read:
      //    cached read lands first, force refresh must NOT be dropped and marks provider fresh.
      const pForceCodex = fetchSharedRuntimeCatalog({ scopeKey, mode: "force", refreshProvider: "codex" });
      const pCached = fetchSharedRuntimeCatalog({ scopeKey, mode: "cached" });
      expect(pendingReads).toHaveLength(2);
      pendingReads[1]!.resolve(makeCatalog("cached-old", ["claude"]));
      await pCached;
      expect(tagOf(catalogCache.getSharedRuntimeCatalog(scopeKey))).toBe("cached-old");
      expect(catalogCache.runtimeCatalogProviderIsFresh("codex", undefined, scopeKey)).toBe(false);

      pendingReads[0]!.resolve(makeCatalog("codex-refreshed", ["codex", "claude"]));
      const rCodex = await pForceCodex;
      expect(rCodex.status).toBe("ok");
      expect(tagOf(catalogCache.getSharedRuntimeCatalog(scopeKey))).toBe("codex-refreshed");
      expect(catalogCache.runtimeCatalogProviderIsFresh("codex", undefined, scopeKey)).toBe(true);

      // 2) Two concurrent provider refreshes finishing out of order: neither drops the other.
      const pRefCodex = fetchSharedRuntimeCatalog({ scopeKey, mode: "force", refreshProvider: "codex" });
      const pRefCopilot = fetchSharedRuntimeCatalog({ scopeKey, mode: "force", refreshProvider: "copilot" });
      pendingReads[3]!.resolve(makeCatalog("copilot-done", ["codex", "copilot"]));
      await pRefCopilot;
      expect(catalogCache.runtimeCatalogProviderIsFresh("copilot", undefined, scopeKey)).toBe(true);
      pendingReads[2]!.resolve(makeCatalog("codex-done", ["codex", "copilot"]));
      await pRefCodex;
      expect(tagOf(catalogCache.getSharedRuntimeCatalog(scopeKey))).toBe("codex-done");
      expect(catalogCache.runtimeCatalogProviderIsFresh("codex", undefined, scopeKey)).toBe(true);

      // 3) Full forced read (no refreshProvider) still blocks an older forced read,
      //    and an older cached read still loses to a newer write.
      const pOldForce = fetchSharedRuntimeCatalog({ scopeKey, mode: "force", refreshProvider: "codex" });
      const pFullForce = fetchSharedRuntimeCatalog({ scopeKey, mode: "force" });
      pendingReads[5]!.resolve(makeCatalog("full-fresh", ["codex", "claude"]));
      await pFullForce;
      pendingReads[4]!.resolve(makeCatalog("stale-codex-force", ["codex"]));
      await pOldForce;
      expect(tagOf(catalogCache.getSharedRuntimeCatalog(scopeKey))).toBe("full-fresh");

      const pOldCached = fetchSharedRuntimeCatalog({ scopeKey, mode: "cached" });
      const pNewRefresh = fetchSharedRuntimeCatalog({ scopeKey, mode: "refresh-stale" });
      pendingReads[7]!.resolve(makeCatalog("newer-refresh", ["claude"]));
      await pNewRefresh;
      pendingReads[6]!.resolve(makeCatalog("older-cached", ["claude"]));
      await pOldCached;
      expect(tagOf(catalogCache.getSharedRuntimeCatalog(scopeKey))).toBe("newer-refresh");

      // 3b) A refresh-stale provider answer is not dropped by a later quick cached read.
      const pRefreshStale = fetchSharedRuntimeCatalog({ scopeKey, mode: "refresh-stale", refreshProvider: "codex" });
      const pQuickCached = fetchSharedRuntimeCatalog({ scopeKey, mode: "cached" });
      pendingReads[9]!.resolve(makeCatalog("quick-cached", ["claude"]));
      await pQuickCached;
      pendingReads[8]!.resolve(makeCatalog("refresh-stale-codex", ["codex", "claude"]));
      await pRefreshStale;
      expect(tagOf(catalogCache.getSharedRuntimeCatalog(scopeKey))).toBe("refresh-stale-codex");

      // 3c) Cursor cross-source isolation + old-host protection (both overlapping orders, sequential, and cached).
      const cursorScope = catalogCache.personalChatCatalogScopeKey("machine-cursor-race");
      const cursorReads: Array<{
        mode: string;
        refreshProvider?: string;
        cursorSource?: string;
        resolve: (c: import("../../shared/types").AgentChatModelCatalog) => void;
      }> = [];
      const unregisterCursor = modelCatalog.registerPersonalCatalogReader(cursorScope, (args) => (
        new Promise((resolve) => {
          cursorReads.push({
            mode: args.mode ?? "cached",
            refreshProvider: args.refreshProvider,
            cursorSource: args.cursorSource,
            resolve,
          });
        })
      ));
      const makeCursorCatalog = (
        tag: string,
        cursorModels: Array<{ id: string; cursorAvailability: { sdk: boolean; cli: boolean } }>,
        extraGroups: string[] = [],
      ) => ({
        tag,
        stale: false,
        groups: [
          {
            key: "cursor",
            label: "Cursor",
            providers: [{
              key: "cursor",
              displayName: "Cursor",
              modelCount: cursorModels.length,
              subsections: [{
                key: "cursor-main",
                label: "Cursor",
                models: cursorModels.map((m) => ({
                  id: m.id,
                  displayName: m.id,
                  isAvailable: true,
                  groupKey: "cursor",
                  cursorAvailability: m.cursorAvailability,
                })),
              }],
            }],
          },
          ...extraGroups.map((key) => ({
            key,
            label: key,
            providers: [{
              key,
              displayName: key,
              modelCount: 1,
              subsections: [{
                key: `${key}-sub`,
                label: key,
                models: [{ id: `${key}-model-${tag}`, displayName: `${key} ${tag}`, isAvailable: true, groupKey: key }],
              }],
            }],
          })),
        ],
      } as unknown as import("../../shared/types").AgentChatModelCatalog);
      const cursorIdsIn = (c: import("../../shared/types").AgentChatModelCatalog | null) =>
        (c?.groups ?? [])
          .find((g) => g.key === "cursor")
          ?.providers.flatMap((p) => p.subsections.flatMap((s) => s.models.map((m) => m.id))) ?? [];
      try {
        const sdkModels = [
          { id: "cursor/shared", cursorAvailability: { sdk: true, cli: true } },
          { id: "cursor/sdk-new", cursorAvailability: { sdk: true, cli: false } },
        ];
        const staleAllModels = [
          { id: "cursor/shared", cursorAvailability: { sdk: true, cli: true } },
          { id: "cursor/cli-only", cursorAvailability: { sdk: false, cli: true } },
        ];
        const cliModels = [
          { id: "cursor/shared", cursorAvailability: { sdk: true, cli: true } },
          { id: "cursor/cli-only", cursorAvailability: { sdk: false, cli: true } },
        ];

        // Old-host order A: slow copilot starts first, cursor:sdk finishes first, copilot returns stale cursor:all.
        const pSlowCopilotA = fetchSharedRuntimeCatalog({ scopeKey: cursorScope, mode: "force", refreshProvider: "copilot" });
        const pSdkA = fetchSharedRuntimeCatalog({ scopeKey: cursorScope, mode: "force", refreshProvider: "cursor", cursorSource: "sdk" });
        cursorReads[1]!.resolve(makeCursorCatalog("sdk-a", sdkModels));
        await pSdkA;
        expect(catalogCache.runtimeCatalogProviderIsFresh("cursor", "sdk", cursorScope)).toBe(true);
        expect(catalogCache.runtimeCatalogProviderIsFresh("cursor", "cli", cursorScope)).toBe(false);
        cursorReads[0]!.resolve(makeCursorCatalog("copilot-old-host-a", staleAllModels, ["copilot"]));
        await pSlowCopilotA;
        expect(cursorIdsIn(catalogCache.getSharedRuntimeCatalog(cursorScope))).toEqual(["cursor/shared", "cursor/sdk-new"]);
        expect(catalogCache.runtimeCatalogProviderIsFresh("copilot", undefined, cursorScope)).toBe(true);
        expect(catalogCache.runtimeCatalogProviderIsFresh("cursor", "sdk", cursorScope)).toBe(true);
        expect(catalogCache.runtimeCatalogProviderIsFresh("cursor", "cli", cursorScope)).toBe(false);

        // Old-host order B: cursor:sdk starts first, copilot starts while sdk is in flight, sdk finishes first, copilot returns stale cursor:all.
        const pSdkB = fetchSharedRuntimeCatalog({ scopeKey: cursorScope, mode: "force", refreshProvider: "cursor", cursorSource: "sdk" });
        const pCopilotB = fetchSharedRuntimeCatalog({ scopeKey: cursorScope, mode: "force", refreshProvider: "copilot" });
        cursorReads[2]!.resolve(makeCursorCatalog("sdk-b", sdkModels));
        await pSdkB;
        cursorReads[3]!.resolve(makeCursorCatalog("copilot-old-host-b", staleAllModels, ["copilot"]));
        await pCopilotB;
        expect(cursorIdsIn(catalogCache.getSharedRuntimeCatalog(cursorScope))).toEqual(["cursor/shared", "cursor/sdk-new"]);

        // Overlapping cursor:cli landing after cursor:sdk clears sdk freshness (never leaves missing chat-only rows marked fresh),
        // and a subsequent mode:"cached" read does not falsely mark sdk fresh.
        const pCli = fetchSharedRuntimeCatalog({ scopeKey: cursorScope, mode: "force", refreshProvider: "cursor", cursorSource: "cli" });
        const pSdkC = fetchSharedRuntimeCatalog({ scopeKey: cursorScope, mode: "force", refreshProvider: "cursor", cursorSource: "sdk" });
        cursorReads[5]!.resolve(makeCursorCatalog("sdk-c", sdkModels));
        await pSdkC;
        expect(catalogCache.runtimeCatalogProviderIsFresh("cursor", "sdk", cursorScope)).toBe(true);
        cursorReads[4]!.resolve(makeCursorCatalog("cli-c", cliModels));
        await pCli;
        expect(cursorIdsIn(catalogCache.getSharedRuntimeCatalog(cursorScope))).toEqual(["cursor/shared", "cursor/cli-only"]);
        expect(catalogCache.runtimeCatalogProviderIsFresh("cursor", "cli", cursorScope)).toBe(true);
        expect(catalogCache.runtimeCatalogProviderIsFresh("cursor", "sdk", cursorScope)).toBe(false);

        const pCachedAfterCli = fetchSharedRuntimeCatalog({ scopeKey: cursorScope, mode: "cached" });
        cursorReads[6]!.resolve(makeCursorCatalog("cached-after-cli", cliModels));
        await pCachedAfterCli;
        expect(catalogCache.runtimeCatalogProviderIsFresh("cursor", "sdk", cursorScope)).toBe(false);
        expect(catalogCache.runtimeCatalogProviderIsFresh("cursor", "cli", cursorScope)).toBe(true);

        // Old-host older full force finishing after newer cursor:sdk preserves sdk rows.
        const pOldFull = fetchSharedRuntimeCatalog({ scopeKey: cursorScope, mode: "force" });
        const pNewSdk = fetchSharedRuntimeCatalog({ scopeKey: cursorScope, mode: "force", refreshProvider: "cursor", cursorSource: "sdk" });
        cursorReads[8]!.resolve(makeCursorCatalog("sdk-d", sdkModels));
        await pNewSdk;
        cursorReads[7]!.resolve(makeCursorCatalog("old-full", staleAllModels, ["copilot"]));
        await pOldFull;
        expect(cursorIdsIn(catalogCache.getSharedRuntimeCatalog(cursorScope))).toEqual(["cursor/shared", "cursor/sdk-new"]);

        // Older-host empty Cursor SDK omitting the Cursor group completely:
        // - If overlapping slower unrelated refresh carries ONLY SDK-exclusive stale rows, nothing resurrects.
        // - If it carries mixed dual + SDK-exclusive stale rows, SDK-exclusive rows drop and dual loses sdk:true
        //   while verified CLI-capable rows survive without marking SDK fresh.
        // - If an updated host returns surviving opposite-source (CLI) rows, the renderer retains them intact.
        const sdkOnlyModels = [
          { id: "cursor/sdk-new", cursorAvailability: { sdk: true, cli: false } },
        ];
        const survivingCliModels = [
          { id: "cursor/shared", cursorAvailability: { sdk: false, cli: true } },
          { id: "cursor/cli-only", cursorAvailability: { sdk: false, cli: true } },
        ];
        const pSlowUnrelatedSdkOnly = fetchSharedRuntimeCatalog({ scopeKey: cursorScope, mode: "force", refreshProvider: "copilot" });
        const pEmptySdk = fetchSharedRuntimeCatalog({ scopeKey: cursorScope, mode: "force", refreshProvider: "cursor", cursorSource: "sdk" });
        cursorReads[10]!.resolve(makeCatalog("empty-sdk-no-cursor-group", ["claude"]));
        await pEmptySdk;
        expect(cursorIdsIn(catalogCache.getSharedRuntimeCatalog(cursorScope))).toEqual([]);
        expect(catalogCache.runtimeCatalogProviderIsFresh("cursor", "sdk", cursorScope)).toBe(false);
        expect(catalogCache.runtimeCatalogProviderIsFresh("cursor", "cli", cursorScope)).toBe(false);
        cursorReads[9]!.resolve(makeCursorCatalog("stale-copilot-sdk-only", sdkOnlyModels, ["copilot"]));
        await pSlowUnrelatedSdkOnly;
        expect(cursorIdsIn(catalogCache.getSharedRuntimeCatalog(cursorScope))).toEqual([]);
        expect(catalogCache.runtimeCatalogProviderIsFresh("cursor", "sdk", cursorScope)).toBe(false);
        expect(catalogCache.runtimeCatalogProviderIsFresh("cursor", "cli", cursorScope)).toBe(false);
        expect(catalogCache.runtimeCatalogProviderIsFresh("copilot", undefined, cursorScope)).toBe(true);

        // Updated host returning surviving CLI rows on a stalled unrelated refresh across empty SDK probe
        // (and older host returning mixed stale all rows): surviving CLI rows retained, zero sdk:true rows.
        const pSlowSurvivingCli = fetchSharedRuntimeCatalog({ scopeKey: cursorScope, mode: "force", refreshProvider: "copilot" });
        const pEmptySdk2 = fetchSharedRuntimeCatalog({ scopeKey: cursorScope, mode: "force", refreshProvider: "cursor", cursorSource: "sdk" });
        cursorReads[12]!.resolve(makeCatalog("empty-sdk-2", ["claude"]));
        await pEmptySdk2;
        cursorReads[11]!.resolve(makeCursorCatalog("updated-host-surviving-cli", survivingCliModels, ["copilot"]));
        await pSlowSurvivingCli;
        const survivingAfterSdk = (catalogCache.getSharedRuntimeCatalog(cursorScope)?.groups ?? [])
          .find((g) => g.key === "cursor")
          ?.providers.flatMap((p) => p.subsections.flatMap((s) => s.models)) ?? [];
        expect(survivingAfterSdk.map((m) => m.id)).toEqual(["cursor/shared", "cursor/cli-only"]);
        expect(survivingAfterSdk.every((m) => m.cursorAvailability?.cli === true && m.cursorAvailability?.sdk === false)).toBe(true);
        expect(catalogCache.runtimeCatalogProviderIsFresh("cursor", "sdk", cursorScope)).toBe(false);
        expect(catalogCache.runtimeCatalogProviderIsFresh("copilot", undefined, cursorScope)).toBe(true);

        // Older host mixed stale dual + sdk-only after empty SDK probe: sdk-only dropped, dual stripped to cli-only.
        const pSlowMixedOldHost = fetchSharedRuntimeCatalog({ scopeKey: cursorScope, mode: "force", refreshProvider: "copilot" });
        const pEmptySdk3 = fetchSharedRuntimeCatalog({ scopeKey: cursorScope, mode: "force", refreshProvider: "cursor", cursorSource: "sdk" });
        cursorReads[14]!.resolve(makeCatalog("empty-sdk-3", ["claude"]));
        await pEmptySdk3;
        cursorReads[13]!.resolve(makeCursorCatalog("old-host-mixed", sdkModels, ["copilot"]));
        await pSlowMixedOldHost;
        const strippedMixed = (catalogCache.getSharedRuntimeCatalog(cursorScope)?.groups ?? [])
          .find((g) => g.key === "cursor")
          ?.providers.flatMap((p) => p.subsections.flatMap((s) => s.models)) ?? [];
        expect(strippedMixed.map((m) => m.id)).toEqual(["cursor/shared"]);
        expect(strippedMixed[0]?.cursorAvailability).toEqual({ sdk: false, cli: true });
        expect(catalogCache.runtimeCatalogProviderIsFresh("cursor", "sdk", cursorScope)).toBe(false);

        // Empty unscoped Cursor refresh (`all`) empties BOTH sources: stale unrelated rows dropped completely.
        const pSlowAfterEmptyAll = fetchSharedRuntimeCatalog({ scopeKey: cursorScope, mode: "force", refreshProvider: "copilot" });
        const pEmptyAll = fetchSharedRuntimeCatalog({ scopeKey: cursorScope, mode: "force", refreshProvider: "cursor" });
        cursorReads[16]!.resolve(makeCatalog("empty-all", ["claude"]));
        await pEmptyAll;
        cursorReads[15]!.resolve(makeCursorCatalog("stale-after-empty-all", staleAllModels, ["copilot"]));
        await pSlowAfterEmptyAll;
        expect(cursorIdsIn(catalogCache.getSharedRuntimeCatalog(cursorScope))).toEqual([]);

        // Settings unscoped Cursor refresh overlapping single-source refresh (both orders) must
        // conservatively avoid certifying the unprobed Cursor source from a dual-capable row.
        const pUnscopedFirst = fetchSharedRuntimeCatalog({ scopeKey: cursorScope, mode: "force", refreshProvider: "cursor" });
        const pSdkOverlap = fetchSharedRuntimeCatalog({ scopeKey: cursorScope, mode: "force", refreshProvider: "cursor", cursorSource: "sdk" });
        cursorReads[18]!.resolve(makeCursorCatalog("sdk-overlap", sdkModels));
        await pSdkOverlap;
        expect(catalogCache.runtimeCatalogProviderIsFresh("cursor", "sdk", cursorScope)).toBe(true);
        expect(catalogCache.runtimeCatalogProviderIsFresh("cursor", "cli", cursorScope)).toBe(false);
        cursorReads[17]!.resolve(makeCursorCatalog("unscoped-from-sdk", sdkModels));
        await pUnscopedFirst;
        expect(catalogCache.runtimeCatalogProviderIsFresh("cursor", "cli", cursorScope)).toBe(false);

        const pCliOverlap = fetchSharedRuntimeCatalog({ scopeKey: cursorScope, mode: "force", refreshProvider: "cursor", cursorSource: "cli" });
        const pUnscopedSecond = fetchSharedRuntimeCatalog({ scopeKey: cursorScope, mode: "force", refreshProvider: "cursor" });
        cursorReads[20]!.resolve(makeCursorCatalog("unscoped-from-cli", cliModels));
        await pUnscopedSecond;
        expect(catalogCache.runtimeCatalogProviderIsFresh("cursor", "sdk", cursorScope)).toBe(false);
        expect(catalogCache.runtimeCatalogProviderIsFresh("cursor", "cli", cursorScope)).toBe(false);
        cursorReads[19]!.resolve(makeCursorCatalog("cli-overlap", cliModels));
        await pCliOverlap;
        expect(catalogCache.runtimeCatalogProviderIsFresh("cursor", "cli", cursorScope)).toBe(true);
        expect(catalogCache.runtimeCatalogProviderIsFresh("cursor", "sdk", cursorScope)).toBe(false);

        // Older unrelated response omitting Cursor (e.g. cold boot / older host / re-enable) finishing
        // AFTER a newer successful SDK or CLI publication must NOT erase it (both start orders), while
        // clearing Cursor freshness conservatively so a silent other-window disable revalidates next open.
        const pOlderOmitSdk = fetchSharedRuntimeCatalog({ scopeKey: cursorScope, mode: "force", refreshProvider: "copilot" });
        const pNewerSdk = fetchSharedRuntimeCatalog({ scopeKey: cursorScope, mode: "force", refreshProvider: "cursor", cursorSource: "sdk" });
        cursorReads[22]!.resolve(makeCursorCatalog("newer-sdk-before-omit", sdkModels));
        await pNewerSdk;
        cursorReads[21]!.resolve(makeCatalog("older-copilot-no-cursor", ["copilot"]));
        await pOlderOmitSdk;
        expect(cursorIdsIn(catalogCache.getSharedRuntimeCatalog(cursorScope))).toEqual(["cursor/shared", "cursor/sdk-new"]);
        expect(catalogCache.runtimeCatalogProviderIsFresh("cursor", "sdk", cursorScope)).toBe(false);
        expect(catalogCache.runtimeCatalogProviderIsFresh("copilot", undefined, cursorScope)).toBe(true);

        const pNewerCliFirst = fetchSharedRuntimeCatalog({ scopeKey: cursorScope, mode: "force", refreshProvider: "cursor", cursorSource: "cli" });
        const pOverlappingOmitCli = fetchSharedRuntimeCatalog({ scopeKey: cursorScope, mode: "force", refreshProvider: "copilot" });
        cursorReads[23]!.resolve(makeCursorCatalog("newer-cli-before-omit", cliModels));
        await pNewerCliFirst;
        cursorReads[24]!.resolve(makeCatalog("overlapping-copilot-no-cursor", ["copilot"]));
        await pOverlappingOmitCli;
        expect(cursorIdsIn(catalogCache.getSharedRuntimeCatalog(cursorScope))).toEqual(["cursor/shared", "cursor/cli-only"]);
        expect(catalogCache.runtimeCatalogProviderIsFresh("cursor", "cli", cursorScope)).toBe(false);

        // Authoritative disablement in Settings invalidates the scope: pre-disable in-flight reads are
        // dropped and the post-disable catalog cleanly removes Cursor with zero speculative restoration.
        const pPreDisableUnrelated = fetchSharedRuntimeCatalog({ scopeKey: cursorScope, mode: "force", refreshProvider: "copilot" });
        catalogCache.invalidateRuntimeCatalogScope(cursorScope);
        const pPostDisableRefresh = fetchSharedRuntimeCatalog({ scopeKey: cursorScope, mode: "force" });
        cursorReads[26]!.resolve(makeCatalog("post-disable-catalog", ["claude", "copilot"]));
        await pPostDisableRefresh;
        cursorReads[25]!.resolve(makeCursorCatalog("pre-disable-copilot-stale", sdkModels, ["copilot"]));
        await pPreDisableUnrelated;
        expect(cursorIdsIn(catalogCache.getSharedRuntimeCatalog(cursorScope))).toEqual([]);
        expect(catalogCache.runtimeCatalogProviderIsFresh("cursor", "sdk", cursorScope)).toBe(false);
        expect(catalogCache.runtimeCatalogProviderIsFresh("cursor", "cli", cursorScope)).toBe(false);

        // Non-overlapping other-window disablement (started after Cursor write finished) also drops Cursor immediately.
        const pReenabledSdk = fetchSharedRuntimeCatalog({ scopeKey: cursorScope, mode: "force", refreshProvider: "cursor", cursorSource: "sdk" });
        cursorReads[27]!.resolve(makeCursorCatalog("reenabled-sdk", sdkModels));
        await pReenabledSdk;
        expect(cursorIdsIn(catalogCache.getSharedRuntimeCatalog(cursorScope))).toEqual(["cursor/shared", "cursor/sdk-new"]);
        const pAfterOtherWindowDisable = fetchSharedRuntimeCatalog({ scopeKey: cursorScope, mode: "force", refreshProvider: "copilot" });
        cursorReads[28]!.resolve(makeCatalog("other-window-disabled", ["copilot"]));
        await pAfterOtherWindowDisable;
        expect(cursorIdsIn(catalogCache.getSharedRuntimeCatalog(cursorScope))).toEqual([]);
        expect(catalogCache.runtimeCatalogProviderIsFresh("cursor", "sdk", cursorScope)).toBe(false);
        expect(catalogCache.runtimeCatalogProviderIsFresh("copilot", undefined, cursorScope)).toBe(true);
      } finally {
        unregisterCursor();
      }

      // 4) Duplicate model IDs under a filtered picker must preserve the full unfiltered descriptor.
      const dupCatalog = makeCatalog("dup", ["claude"], [
        { id: "dup-model", displayName: "First Copy", isAvailable: true, groupKey: "claude" },
        { id: "dup-model", displayName: "Second Copy", isAvailable: false, groupKey: "claude" },
      ]);
      const fullParse = modelCatalog.descriptorsFromAgentChatModelCatalog(dupCatalog, undefined, scopeKey);
      expect(fullParse.models[0]?.displayName).toBe("Second Copy");
      expect(catalogCache.peekRuntimeCatalogScopeDescriptors(scopeKey)?.get("dup-model")?.displayName).toBe("Second Copy");

      const filteredAfterFull = modelCatalog.descriptorsFromAgentChatModelCatalog(
        dupCatalog,
        (m) => m.displayName === "First Copy",
        scopeKey,
      );
      expect(filteredAfterFull.models.map((m) => m.displayName)).toEqual(["First Copy"]);
      expect(filteredAfterFull.availableModelIds).toEqual(["dup-model"]);
      expect(catalogCache.peekRuntimeCatalogScopeDescriptors(scopeKey)?.get("dup-model")?.displayName).toBe("Second Copy");

      catalogCache.clearRuntimeCatalogScopeDescriptors();
      const filteredFirst = modelCatalog.descriptorsFromAgentChatModelCatalog(
        dupCatalog,
        (m) => m.displayName === "First Copy",
        scopeKey,
      );
      expect(filteredFirst.models.map((m) => m.displayName)).toEqual(["First Copy"]);
      expect(filteredFirst.availableModelIds).toEqual(["dup-model"]);
      expect(catalogCache.peekRuntimeCatalogScopeDescriptors(scopeKey)?.get("dup-model")?.displayName).toBe("Second Copy");

      // 5) Project slash-command cache preserves last valid list on transient failure (expired for retry).
      const pin = {
        kind: "remote" as const,
        key: "remote:t1:p1",
        targetId: "t1",
        runtimeName: "Mac Studio",
        projectId: "p1",
        rootPath: "/repo",
        displayName: "repo",
      };
      const slashArgs = { sessionId: "sess-fallback", projectRoot: "/repo" };
      const savedCmds = [{ name: "/review", description: "review" } as import("../../shared/types").AgentChatSlashCommand];
      const p1 = slashCache.getAgentChatSlashCommandsCached(slashArgs, { pin, ttlMs: 1 });
      projectSlashReads.shift()!.resolve(savedCmds);
      expect(await p1).toEqual(savedCmds);
      const p2 = slashCache.getAgentChatSlashCommandsCached(slashArgs, { pin, force: true });
      projectSlashReads.shift()!.reject(new Error("offline"));
      await expect(p2).rejects.toThrow("offline");
      expect(slashCache.peekAgentChatSlashCommandsCache(slashArgs, pin)).toEqual(savedCmds);
    } finally {
      unregister();
      win.ade = prevAde;
    }
  });

  it("keeps scoped locked-session summaries aligned with disk transcript cache across cold promotion, A->B moves, personal chats, unknown routes, and account drop", async () => {
    const [
      {
        peekRememberedLockedSessionSummary,
        rememberLockedSessionSummary,
        seedLockedSessionSummaryFromDiskCache,
        syncCloudTranscriptDiskCacheForView,
      },
      diskCache,
      { rootAppStoreApi },
      { publishAccountStatus },
    ] = await Promise.all([
      import("../components/chat/lockedSessionSummaryCache"),
      import("./cloudTranscriptDiskCache"),
      import("./appStore"),
      import("../lib/account"),
    ]);

    const prevBinding = rootAppStoreApi.getState().projectBinding;
    const makeSummary = (sessionId: string, model: string, title: string): import("../../shared/types").AgentChatSessionSummary => ({
      sessionId,
      laneId: "lane-1",
      provider: "claude",
      model,
      modelId: model,
      title,
      status: "idle",
      startedAt: "2026-12-29T00:00:00.000Z",
      lastActivityAt: "2026-12-29T00:00:01.000Z",
      endedAt: null,
      lastOutputPreview: null,
      summary: null,
      nextWakeAt: null,
    });
    const makeEvent = (sessionId: string, text: string): import("../../shared/types").AgentChatEventEnvelope => ({
      sessionId,
      sequence: 1,
      timestamp: "2026-12-29T00:00:01.000Z",
      event: { type: "user_message", text } as never,
    });

    try {
      publishAccountStatus(status("acct-summary-disk"));
      rootAppStoreApi.setState({
        projectBinding: {
          kind: "remote",
          key: "remote:mac-A:proj-1",
          targetId: "mac-A",
          runtimeName: "Mac A",
          projectId: "proj-1",
          rootPath: "/repo",
          displayName: "Repo",
        },
      });
      diskCache.resetCloudTranscriptDiskCacheForTests();

      // 1) Live summary -> transcript write -> later live model update -> subsequent transcript write -> cold promotion.
      const scopeA = "remote:mac-A:proj-1";
      const scopeB = "remote:mac-B:proj-1";
      const sid = "same-id-chat";
      rememberLockedSessionSummary(makeSummary(sid, "claude-sonnet-4-5", "Title A1"), scopeA);
      syncCloudTranscriptDiskCacheForView(sid, [makeEvent(sid, "hello A")], false, 0, false, { routeKey: scopeA, offset: 64, generation: 1 }, scopeA);
      expect(diskCache.peekCloudTranscriptDiskCache(sid)?.routeKey).toBe(scopeA);
      expect(diskCache.peekCloudTranscriptDiskCache(sid)?.model?.model).toBe("claude-sonnet-4-5");
      expect(diskCache.peekCloudTranscriptDiskCache(sid)?.model?.title).toBe("Title A1");

      // Later live model/title update updates disk immediately and survives subsequent transcript writes.
      rememberLockedSessionSummary(makeSummary(sid, "claude-opus-4-6", "Title A2"), scopeA);
      expect(diskCache.peekCloudTranscriptDiskCache(sid)?.model?.model).toBe("claude-opus-4-6");
      syncCloudTranscriptDiskCacheForView(sid, [makeEvent(sid, "hello A2")], false, 0, false, undefined, scopeA);
      expect(diskCache.peekCloudTranscriptDiskCache(sid)?.model?.model).toBe("claude-opus-4-6");
      expect(diskCache.peekCloudTranscriptDiskCache(sid)?.model?.title).toBe("Title A2");

      // Cold promotion onto matching scopeA restores model & title without needing bare-key fallback.
      const diskEntryA = diskCache.peekCloudTranscriptDiskCache(sid)!;
      publishAccountStatus(status(null));
      expect(peekRememberedLockedSessionSummary(sid, scopeA)).toBeUndefined();
      expect(diskCache.peekCloudTranscriptDiskCache(sid)).toBeNull();
      publishAccountStatus(status("acct-summary-disk"));
      diskCache.writeCloudTranscriptDiskCache(sid, {
        events: diskEntryA.events,
        routeKey: diskEntryA.routeKey,
        model: diskEntryA.model,
        source: "live",
      });
      const promotedEntryA = diskCache.peekCloudTranscriptDiskCache(sid)!;
      expect(seedLockedSessionSummaryFromDiskCache(promotedEntryA, scopeA)).toBe(true);
      expect(peekRememberedLockedSessionSummary(sid, scopeA)?.model).toBe("claude-opus-4-6");
      expect(peekRememberedLockedSessionSummary(sid, scopeA)?.title).toBe("Title A2");

      // 2) Same-ID A -> B: disk entry from A must NOT seed scopeB, and live write on B must NOT inherit A's model.
      expect(seedLockedSessionSummaryFromDiskCache(promotedEntryA, scopeB)).toBe(false);
      expect(peekRememberedLockedSessionSummary(sid, scopeB)).toBeUndefined();
      syncCloudTranscriptDiskCacheForView(sid, [makeEvent(sid, "hello B")], false, 0, false, undefined, scopeB);
      expect(diskCache.peekCloudTranscriptDiskCache(sid)?.routeKey).toBe(scopeB);
      expect(diskCache.peekCloudTranscriptDiskCache(sid)?.model).toBeNull();

      // Live summary for B persists under scopeB; late summary for A cannot overwrite scopeB's disk model.
      rememberLockedSessionSummary(makeSummary(sid, "gpt-5.2", "Title B"), scopeB);
      expect(diskCache.peekCloudTranscriptDiskCache(sid)?.model?.model).toBe("gpt-5.2");
      rememberLockedSessionSummary(makeSummary(sid, "claude-stale-A", "Stale A"), scopeA);
      expect(diskCache.peekCloudTranscriptDiskCache(sid)?.routeKey).toBe(scopeB);
      expect(diskCache.peekCloudTranscriptDiskCache(sid)?.model?.model).toBe("gpt-5.2");

      // 3) Personal chat scope persists & restores under personal scope without leaking across machines.
      const personalA = "personal:mac-A";
      const personalB = "personal:mac-B";
      const personalSid = "personal-chat-1";
      rememberLockedSessionSummary(makeSummary(personalSid, "claude-haiku-4-5", "Personal A"), personalA);
      syncCloudTranscriptDiskCacheForView(personalSid, [makeEvent(personalSid, "hi personal")], false, 0, false, undefined, personalA);
      const personalDisk = diskCache.peekCloudTranscriptDiskCache(personalSid)!;
      expect(personalDisk.routeKey).toBe(personalA);
      expect(personalDisk.model?.model).toBe("claude-haiku-4-5");
      expect(seedLockedSessionSummaryFromDiskCache(personalDisk, personalB)).toBe(false);
      expect(peekRememberedLockedSessionSummary(personalSid, personalB)).toBeUndefined();

      // 4) Unknown route (missing routeKey on disk or null pane scope) must NEVER seed as current.
      const unknownSid = "unknown-route-chat";
      diskCache.writeCloudTranscriptDiskCache(unknownSid, {
        events: [makeEvent(unknownSid, "legacy saved")],
        source: "saved",
        model: { provider: "claude", model: "claude-legacy", title: "Legacy" },
      });
      const unknownDisk = diskCache.peekCloudTranscriptDiskCache(unknownSid)!;
      expect(unknownDisk.routeKey).toBeUndefined();
      expect(seedLockedSessionSummaryFromDiskCache(unknownDisk, scopeA)).toBe(false);
      expect(seedLockedSessionSummaryFromDiskCache(unknownDisk, null)).toBe(false);
      expect(peekRememberedLockedSessionSummary(unknownSid, scopeA)).toBeUndefined();
      expect(peekRememberedLockedSessionSummary(unknownSid)).toBeUndefined();

      // 5) Account drop wipes BOTH disk cache and scoped remembered summaries.
      publishAccountStatus(status("acct-other"));
      expect(diskCache.peekCloudTranscriptDiskCache(sid)).toBeNull();
      expect(diskCache.peekCloudTranscriptDiskCache(personalSid)).toBeNull();
      expect(peekRememberedLockedSessionSummary(sid, scopeB)).toBeUndefined();
      expect(peekRememberedLockedSessionSummary(personalSid, personalA)).toBeUndefined();
    } finally {
      diskCache.resetCloudTranscriptDiskCacheForTests();
      publishAccountStatus(status(null));
      rootAppStoreApi.setState({ projectBinding: prevBinding });
    }
  });
});
