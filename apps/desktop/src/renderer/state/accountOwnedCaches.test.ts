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
});

describe("unsent personal New Chat and Browser dock draft isolation", () => {
  const FAKE_LEGACY_KEYS = [
    "ade.chat.composerDraft.v1:personal:personal%3Adraft:standard:work-start",
    "ade.chat.composerDraft.v1:personal:personal%3Adraft:standard:chat",
    "ade.chat.composerDraft.v1:personal:personal%3Adraft:standard:cli",
    "ade.chat.composerDraft.v1:personal:personal%3Abrowser-dock-draft:standard:work-start",
    "ade.chat.composerDraft.v1:personal:personal%3Abrowser-dock-draft:standard:chat",
    "ade.chat.composerDraft.v1:personal:personal%3Abrowser-dock-draft:standard:cli",
  ] as const;
  const LEGACY_DRAFT_MACHINE_KEY = "ade.chats.draftMachine.v1";

  function seedLegacyUnownedData(): Map<string, string> {
    const expected = new Map<string, string>();
    for (const key of FAKE_LEGACY_KEYS) {
      const payload = JSON.stringify({
        version: 1,
        text: `legacy secret for ${key}`,
        attachments: [{ path: "/tmp/legacy-shot.png", type: "image" }],
        updatedAt: "2026-12-20T00:00:00.000Z",
      });
      window.localStorage.setItem(key, payload);
      expected.set(key, payload);
    }
    window.localStorage.setItem(LEGACY_DRAFT_MACHINE_KEY, "legacy-remote-target");
    expected.set(LEGACY_DRAFT_MACHINE_KEY, "legacy-remote-target");
    return expected;
  }

  function assertLegacyUntouched(expected: Map<string, string>): void {
    for (const [key, value] of expected) {
      expect(window.localStorage.getItem(key)).toBe(value);
    }
  }

  async function bootIsolation(options: { web?: boolean } = {}) {
    vi.resetModules();
    (window as unknown as { __adeWebClient?: boolean }).__adeWebClient = options.web === true;
    const account = await import("../lib/account");
    const scoped = await import("./accountScopedStorage");
    scoped.accountScope();
    const isolation = await import("../components/chat/personalDraftIsolation");
    const presence = await import("./composerDraftPresenceStore");
    return {
      publish: account.publishAccountStatus,
      scope: scoped.accountScope,
      onScope: scoped.onAccountScope,
      readStamp: scoped.accountReadStamp,
      isCurrent: scoped.isAccountReadCurrent,
      ...isolation,
      ...presence,
    };
  }

  it("keeps unowned legacy personal and browser-dock keys intact, never adopts them, and leaves Work drafts untouched", async () => {
    const legacy = seedLegacyUnownedData();
    const workDraftKey = "ade.chat.composerDraft.v1:%2Ffake%2Frepo:draft%3Awork-start:standard:work-start";
    const workSessionKey = "ade.chat.composerDraft.v1:session:work-session-1:standard:work-start";
    window.localStorage.setItem(workSessionKey, JSON.stringify({ version: 1, text: "work note", updatedAt: "2026-12-28T00:00:00.000Z" }));

    const env = await bootIsolation({ web: false });
    // Unknown/loading startup cannot read or write legacy or any owned keys.
    expect(env.resolvePersonalDraftOwner(env.scope())).toBeNull();
    expect(env.personalDraftStorageKey({ owner: null, companionStateKey: env.PERSONAL_DRAFT_COMPANION_STATE_KEY, surfaceProfile: "standard" })).toBe("");
    expect(env.personalDraftStorageKey({ owner: null, companionStateKey: env.BROWSER_DOCK_DRAFT_COMPANION_STATE_KEY, surfaceProfile: "standard" })).toBe("");
    expect(env.personalDraftMachineStorageKey(env.scope())).toBeNull();

    // Every legacy key is rejected for read, write, restore, and cross-window events.
    for (const key of FAKE_LEGACY_KEYS) {
      expect(env.isLegacyUnownedPersonalDraftStorageKey(key)).toBe(true);
      expect(env.canReadComposerDraftStorageKey(key)).toBe(false);
      expect(env.prepareComposerDraftWrite(key)).toEqual({ allowed: false });
      expect(env.canRestoreUnsentPersonalDraftToKey(key)).toBe(false);
      expect(env.canAcceptPersonalDraftWindowEvent(key, new Set([key]))).toBe(false);
    }

    // Presence store skips personal draft keys (owned & legacy) while preserving Work session presence.
    expect(env.composerDraftPresence("personal:draft")).toBe(false);
    expect(env.composerDraftPresence("personal:browser-dock-draft")).toBe(false);
    expect(env.composerDraftPresence("work-session-1")).toBe(true);

    // Work drafts are untouched.
    expect(env.canReadComposerDraftStorageKey(workDraftKey)).toBe(true);
    expect(env.prepareComposerDraftWrite(workDraftKey)).toEqual({ allowed: true });
    expect(env.canReadComposerDraftStorageKey(workSessionKey)).toBe(true);
    expect(env.prepareComposerDraftWrite(workSessionKey)).toEqual({ allowed: true });

    // Signed-in users and signed-out desktop resolve distinct keys and never touch legacy entries.
    env.publish(status("user-a"));
    const keyA = env.personalDraftStorageKey({
      owner: env.resolvePersonalDraftOwner(env.scope()),
      companionStateKey: env.PERSONAL_DRAFT_COMPANION_STATE_KEY,
      surfaceProfile: "standard",
    });
    const dockA = env.personalDraftStorageKey({
      owner: env.resolvePersonalDraftOwner(env.scope()),
      companionStateKey: env.BROWSER_DOCK_DRAFT_COMPANION_STATE_KEY,
      surfaceProfile: "standard",
    });
    expect(FAKE_LEGACY_KEYS).not.toContain(keyA);
    expect(FAKE_LEGACY_KEYS).not.toContain(dockA);
    expect(keyA).not.toBe(dockA);

    env.publish(status(null));
    const keySignedOut = env.personalDraftStorageKey({
      owner: env.resolvePersonalDraftOwner(env.scope()),
      companionStateKey: env.PERSONAL_DRAFT_COMPANION_STATE_KEY,
      surfaceProfile: "standard",
    });
    expect(keySignedOut).not.toBe(keyA);
    expect(FAKE_LEGACY_KEYS).not.toContain(keySignedOut);
    assertLegacyUntouched(legacy);
  });

  it("isolates sign-out just after typing, cold restore, A/B/A, and local vs remote owners on desktop and web", async () => {
    const legacy = seedLegacyUnownedData();
    const { personalAttachmentBinding } = await import("../components/personalChats/personalAttachmentMachine");
    const { THIS_MACHINE_ID } = await import("../../shared/machineIdentity");

    // 1. Desktop: User A types into New Chat & Browser Dock with local + remote attachment owners,
    //    then signs out BEFORE the 350ms debounce fires.
    const first = await bootIsolation({ web: false });
    first.publish(status("user-a"));
    const ownerA = first.resolvePersonalDraftOwner(first.scope())!;
    const keyA = first.personalDraftStorageKey({ owner: ownerA, companionStateKey: first.PERSONAL_DRAFT_COMPANION_STATE_KEY, surfaceProfile: "standard" });
    const dockA = first.personalDraftStorageKey({ owner: ownerA, companionStateKey: first.BROWSER_DOCK_DRAFT_COMPANION_STATE_KEY, surfaceProfile: "standard" });
    const machineKeyA = first.personalDraftMachineStorageKey(first.scope())!;
    window.localStorage.setItem(machineKeyA, "remote-mac-a");

    const stampA = first.readStamp();
    let pendingWrite: { storageKey: string; owner: typeof ownerA; stamp: typeof stampA; text: string } | null = {
      storageKey: keyA,
      owner: ownerA,
      stamp: stampA,
      text: "unsent secret from user A",
    };
    const flushSnapshots: string[] = [];
    first.onScope((_next, previous) => {
      const pending = pendingWrite;
      pendingWrite = null;
      if (pending && first.shouldFlushPendingPersonalDraftForOutgoingScope({
        storageKey: pending.storageKey,
        pendingOwner: pending.owner,
        pendingAccountScope: pending.stamp.scope,
        previousScope: previous,
      })) {
        const plan = first.prepareComposerDraftWrite(pending.storageKey, pending.owner);
        if (plan.allowed) {
          const payload = JSON.stringify({
            version: 1,
            text: pending.text,
            attachments: [{ path: "/remote/a-diagram.png", type: "image" }],
            attachmentDraftIds: ["att-a-1"],
            attachmentOwnerBinding: personalAttachmentBinding("remote-mac-a"),
            draftOwner: plan.draftOwner,
            updatedAt: "2026-12-29T10:00:00.000Z",
          });
          window.localStorage.setItem(pending.storageKey, payload);
          flushSnapshots.push(pending.storageKey);
        }
      }
    });
    // Also save Browser dock draft on local owner.
    const dockWriteA = first.prepareComposerDraftWrite(dockA, ownerA);
    expect(dockWriteA).toEqual({ allowed: true, draftOwner: ownerA });
    window.localStorage.setItem(dockA, JSON.stringify({
      version: 1,
      text: "browser dock draft A",
      attachments: [{ path: "/local/a-page.png", type: "image" }],
      attachmentOwnerBinding: personalAttachmentBinding(THIS_MACHINE_ID),
      draftOwner: ownerA,
      updatedAt: "2026-12-29T10:00:01.000Z",
    }));

    // Sign out immediately after typing: flushes ONLY to A's key, never to signed-out or B.
    first.publish(status(null));
    expect(flushSnapshots).toEqual([keyA]);
    expect(first.personalDraftStorageKeyMatchesCurrentAccount(keyA)).toBe(false);
    expect(first.isCurrent(stampA)).toBe(false);
    // A late timer from A cannot flush after sign-out.
    expect(first.shouldFlushPendingPersonalDraftForOutgoingScope({
      storageKey: keyA,
      pendingOwner: ownerA,
      pendingAccountScope: "user-a",
      previousScope: null,
    })).toBe(false);

    // Signed-out desktop has its own clean bucket and cannot read A's keys.
    const signedOutOwner = first.resolvePersonalDraftOwner(first.scope())!;
    const keySignedOut = first.personalDraftStorageKey({ owner: signedOutOwner, companionStateKey: first.PERSONAL_DRAFT_COMPANION_STATE_KEY, surfaceProfile: "standard" });
    expect(window.localStorage.getItem(keySignedOut)).toBeNull();
    expect(first.personalDraftStorageKeyMatchesOwner(keyA, signedOutOwner)).toBe(false);

    // 2. User B signs in (A -> B): sees clean drafts and default machine, cannot adopt A's data.
    first.publish(status("user-b"));
    const ownerB = first.resolvePersonalDraftOwner(first.scope())!;
    const keyB = first.personalDraftStorageKey({ owner: ownerB, companionStateKey: first.PERSONAL_DRAFT_COMPANION_STATE_KEY, surfaceProfile: "standard" });
    const dockB = first.personalDraftStorageKey({ owner: ownerB, companionStateKey: first.BROWSER_DOCK_DRAFT_COMPANION_STATE_KEY, surfaceProfile: "standard" });
    const machineKeyB = first.personalDraftMachineStorageKey(first.scope())!;
    expect(window.localStorage.getItem(keyB)).toBeNull();
    expect(window.localStorage.getItem(dockB)).toBeNull();
    expect(window.localStorage.getItem(machineKeyB)).toBeNull();
    // Mismatched draftOwner payload is rejected on both read and write.
    expect(first.prepareComposerDraftWrite(keyB, ownerA)).toEqual({ allowed: false });
    expect(first.canReadComposerDraftStorageKey(keyB, ownerA)).toBe(false);

    window.localStorage.setItem(keyB, JSON.stringify({ version: 1, text: "draft B", draftOwner: ownerB, updatedAt: "2026-12-29T10:05:00.000Z" }));
    window.localStorage.setItem(machineKeyB, "remote-mac-b");

    // 3. Cold restart + startup timing -> A returns (A/B/A): unknown/loading reads nothing, then A restores everything.
    const restarted = await bootIsolation({ web: false });
    expect(restarted.scope()).toBeUndefined();
    expect(restarted.resolvePersonalDraftOwner(restarted.scope())).toBeNull();
    expect(restarted.personalDraftMachineStorageKey(restarted.scope())).toBeNull();
    expect(restarted.personalDraftStorageKeyMatchesCurrentAccount(keyA)).toBe(false);
    expect(restarted.personalDraftStorageKeyMatchesCurrentAccount(keyB)).toBe(false);

    restarted.publish(status("user-a"));
    const restoredOwnerA = restarted.resolvePersonalDraftOwner(restarted.scope())!;
    const restoredKeyA = restarted.personalDraftStorageKey({ owner: restoredOwnerA, companionStateKey: restarted.PERSONAL_DRAFT_COMPANION_STATE_KEY, surfaceProfile: "standard" });
    const restoredDockA = restarted.personalDraftStorageKey({ owner: restoredOwnerA, companionStateKey: restarted.BROWSER_DOCK_DRAFT_COMPANION_STATE_KEY, surfaceProfile: "standard" });
    expect(restoredKeyA).toBe(keyA);
    expect(restoredDockA).toBe(dockA);
    expect(restarted.canReadComposerDraftStorageKey(restoredKeyA, restoredOwnerA)).toBe(true);
    expect(JSON.parse(window.localStorage.getItem(restoredKeyA)!).text).toBe("unsent secret from user A");
    expect(JSON.parse(window.localStorage.getItem(restoredKeyA)!).attachmentOwnerBinding.key).toBe("personal-chat-files:remote-mac-a");
    expect(JSON.parse(window.localStorage.getItem(restoredDockA)!).text).toBe("browser dock draft A");
    expect(window.localStorage.getItem(restarted.personalDraftMachineStorageKey(restarted.scope())!)).toBe("remote-mac-a");
    // B's draft remains intact in B's isolated key.
    expect(JSON.parse(window.localStorage.getItem(keyB)!).text).toBe("draft B");

    // 4. Web client: signed-in A isolates by account, while signed-out web has NO persistent storage key.
    const web = await bootIsolation({ web: true });
    expect(web.resolvePersonalDraftOwner(web.scope(), true)).toBeNull();
    web.publish(status("user-a"));
    expect(web.resolvePersonalDraftOwner(web.scope(), true)).toBe(ownerA);
    web.publish(status(null));
    expect(web.resolvePersonalDraftOwner(web.scope(), true)).toBeNull();
    expect(web.personalDraftStorageKey({ owner: web.resolvePersonalDraftOwner(web.scope(), true), companionStateKey: web.PERSONAL_DRAFT_COMPANION_STATE_KEY, surfaceProfile: "standard" })).toBe("");
    expect(web.personalDraftMachineStorageKey(web.scope(), true)).toBeNull();
    assertLegacyUntouched(legacy);
  });

  it("blocks cross-account window storage events, pending-send restores, and retires only the submitting owner's exact record on late ACK", async () => {
    const legacy = seedLegacyUnownedData();
    const env = await bootIsolation({ web: false });
    env.publish(status("user-a"));
    const ownerA = env.resolvePersonalDraftOwner(env.scope())!;
    const keyA = env.personalDraftStorageKey({ owner: ownerA, companionStateKey: env.PERSONAL_DRAFT_COMPANION_STATE_KEY, surfaceProfile: "standard" });
    const rawA = JSON.stringify({ version: 1, text: "hello from A", draftOwner: ownerA, updatedAt: "2026-12-29T10:10:00.000Z" });
    window.localStorage.setItem(keyA, rawA);

    // Same-account second window accepts storage updates for A's key.
    const window2ExpectedKeysBeforeRerender = new Set([keyA]);
    expect(env.canAcceptPersonalDraftWindowEvent(keyA, window2ExpectedKeysBeforeRerender)).toBe(true);

    // First-send dispatch captures A's exact saved record.
    const savedAtDispatch = new Map<string, string | null>([[keyA, rawA]]);
    const sendStamp = env.readStamp();

    // Account switches to B while Window 2 has not yet re-rendered its expected key set.
    env.publish(status("user-b"));
    const ownerB = env.resolvePersonalDraftOwner(env.scope())!;
    const keyB = env.personalDraftStorageKey({ owner: ownerB, companionStateKey: env.PERSONAL_DRAFT_COMPANION_STATE_KEY, surfaceProfile: "standard" });
    const rawB = JSON.stringify({ version: 1, text: "hello from B", draftOwner: ownerB, updatedAt: "2026-12-29T10:11:00.000Z" });
    window.localStorage.setItem(keyB, rawB);

    // Cross-account storage event is rejected immediately even with stale expectedKeys.
    expect(env.canAcceptPersonalDraftWindowEvent(keyA, window2ExpectedKeysBeforeRerender)).toBe(false);
    // Failed send from A cannot restore into A's key (or legacy key) while B is active.
    expect(env.canRestoreUnsentPersonalDraftToKey(keyA)).toBe(false);
    expect(env.canRestoreUnsentPersonalDraftToKey(FAKE_LEGACY_KEYS[0])).toBe(false);
    expect(env.canRestoreUnsentPersonalDraftToKey(keyB)).toBe(true);
    // And A's unretired draft stays intact if A's send failed instead of ACKing.
    expect(window.localStorage.getItem(keyA)).toBe(rawA);

    // Late ACK for A after switching to B retires ONLY A's exact tracked record; B and legacy stay intact.
    expect(env.isCurrent(sendStamp)).toBe(false);
    const retired = env.retirePersonalFirstSendStorage({
      storageKey: keyA,
      saved: savedAtDispatch,
      primaryTimeAtDispatch: Date.parse("2026-12-29T10:10:00.000Z"),
      accountChanged: !env.isCurrent(sendStamp),
      storage: window.localStorage,
      inspect: (raw) => {
        const parsed = JSON.parse(raw) as { text: string; updatedAt: string };
        return { updatedAtMs: Date.parse(parsed.updatedAt), matchesSent: parsed.text === "hello from A" };
      },
    });
    expect(retired.removedKeys).toEqual([keyA]);
    expect(window.localStorage.getItem(keyA)).toBeNull();
    expect(window.localStorage.getItem(keyB)).toBe(rawB);

    // Same-account two-window ACK removes a reopened identical draft on B's own key.
    const reopenedRawB = JSON.stringify({ version: 1, text: "hello from B", draftOwner: ownerB, updatedAt: "2026-12-29T10:12:00.000Z" });
    window.localStorage.setItem(keyB, reopenedRawB);
    const retiredB = env.retirePersonalFirstSendStorage({
      storageKey: keyB,
      saved: new Map([[keyB, rawB]]),
      primaryTimeAtDispatch: Date.parse("2026-12-29T10:11:00.000Z"),
      accountChanged: false,
      storage: window.localStorage,
      inspect: (raw) => {
        const parsed = JSON.parse(raw) as { text: string; updatedAt: string };
        return { updatedAtMs: Date.parse(parsed.updatedAt), matchesSent: parsed.text === "hello from B" };
      },
    });
    expect(retiredB.removedKeys).toEqual([keyB]);
    expect(window.localStorage.getItem(keyB)).toBeNull();
    assertLegacyUntouched(legacy);
  });

  it("transfers attachments for the same owner and cancels mid-transfer copies plus caches on account switch", async () => {
    const env = await bootIsolation({ web: false });
    const sources = await import("../components/chat/draftAttachmentSources");
    const transfer = await import("../components/chat/draftAttachmentTransfer");
    const { personalAttachmentBinding } = await import("../components/personalChats/personalAttachmentMachine");
    const { THIS_MACHINE_ID } = await import("../../shared/machineIdentity");

    env.publish(status("user-a"));
    const sourceBinding = personalAttachmentBinding(THIS_MACHINE_ID);
    const targetBinding = personalAttachmentBinding("remote-mac-a");
    sources.rememberDraftAttachmentSource("/local/diagram.png", { kind: "bytes", data: "AAAA", filename: "diagram.png" });
    sources.rememberAttachmentMachine("/local/diagram.png", sourceBinding);

    // Same-owner transfer succeeds and moves machine ownership.
    const moved = await transfer.copyDraftAttachmentsToMachine({
      attachments: [{ path: "/local/diagram.png", type: "image" }],
      sourceBinding,
      targetBinding,
      api: {
        saveTempAttachment: vi.fn().mockResolvedValue({ path: "/remote/diagram.png" }),
        stageFileAttachment: vi.fn(),
        getAttachmentStagingMode: vi.fn(),
      },
    });
    expect(moved).toEqual([{ path: "/remote/diagram.png", type: "image" }]);
    expect(sources.attachmentMachine("/remote/diagram.png")?.key).toBe(targetBinding.key);

    // Mid-transfer account switch cancels in-flight copy and clears draft attachment caches.
    const stampBeforeSwitch = env.readStamp();
    let resolveSave!: (value: { path: string }) => void;
    const savePromise = new Promise<{ path: string }>((resolve) => { resolveSave = resolve; });
    const inFlight = transfer.copyDraftAttachmentsToMachine({
      attachments: [{ path: "/remote/diagram.png", type: "image" }],
      sourceBinding: targetBinding,
      targetBinding: personalAttachmentBinding("remote-mac-2"),
      cancelled: () => !env.isCurrent(stampBeforeSwitch),
      api: {
        saveTempAttachment: vi.fn().mockReturnValue(savePromise),
        stageFileAttachment: vi.fn(),
        getAttachmentStagingMode: vi.fn(),
      },
    });

    env.publish(status("user-b"));
    // Caches cleared immediately on account switch.
    expect(sources.draftAttachmentSource("/remote/diagram.png")).toBeNull();
    expect(sources.attachmentMachine("/remote/diagram.png")).toBeNull();

    resolveSave({ path: "/remote-2/diagram.png" });
    await expect(inFlight).rejects.toThrow("Attachment transfer cancelled.");
    expect(sources.attachmentMachine("/remote-2/diagram.png")).toBeNull();
  });
});
