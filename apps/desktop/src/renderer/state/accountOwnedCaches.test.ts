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

  it("rejects stale file revalidation before cache publication after a newer save and clears on account change", async () => {
    vi.resetModules();
    const { publishAccountStatus } = await import("../lib/account");
    (await import("./accountScopedStorage")).accountScope();
    publishAccountStatus(status("user-a"));
    const fc = await import("../components/files/v2/useFileContent");
    const scope = `${REMOTE_KEY}::/repo`;
    const base = {
      path: "notes.txt",
      content: "v1-initial",
      size: 10,
      truncated: false,
      isBinary: false,
      encoding: "utf-8" as const,
      languageId: "plaintext",
      nextOffset: null,
    };
    fc.primeFileContent(scope, "ws-1", "notes.txt", base);
    const savedBefore = fc.getSavedFileTextVersion(scope, "ws-1", "notes.txt");
    // User edits & saves while delayed revalidation read is in flight.
    fc.updateCachedFileContentText(scope, "ws-1", "notes.txt", "v2-saved-by-user");
    expect(fc.getSavedFileTextVersion(scope, "ws-1", "notes.txt")).toBeGreaterThan(savedBefore);

    // Delayed pre-save revalidation lands: must be rejected BEFORE primeFileContent.
    const staleRes = fc.applyRevalidatedFileContent(
      scope,
      "ws-1",
      "notes.txt",
      { ...base, content: "v1-stale-from-disk", size: 18 },
      savedBefore,
    );
    expect(staleRes.applied).toBe(false);
    expect(fc.getCachedFileContent(scope, "ws-1", "notes.txt")?.content).toBe("v2-saved-by-user");

    // A fresh revalidation started AFTER the save applies cleanly.
    const savedAfter = fc.getSavedFileTextVersion(scope, "ws-1", "notes.txt");
    const epochAfter = fc.getFileContentEpoch(scope, "ws-1", "notes.txt");
    const freshRes = fc.applyRevalidatedFileContent(
      scope,
      "ws-1",
      "notes.txt",
      { ...base, content: "v3-external-after-save", size: 22 },
      savedAfter,
      epochAfter,
    );
    expect(freshRes).toEqual({ applied: true, changed: true });
    expect(fc.getCachedFileContent(scope, "ws-1", "notes.txt")?.content).toBe("v3-external-after-save");

    // Delayed pre-watcher revalidation v2 vs watcher v3 (including cross-view shared cache):
    // Watcher invalidates the cache (bumping content epoch) and publishes v3 before delayed v2 lands.
    const savedBeforeWatcher = fc.getSavedFileTextVersion(scope, "ws-1", "notes.txt");
    const epochBeforeWatcher = fc.getFileContentEpoch(scope, "ws-1", "notes.txt");
    fc.invalidateFileContent(scope, "ws-1", "notes.txt");
    fc.primeFileContent(scope, "ws-1", "notes.txt", { ...base, content: "v4-watcher-fresh", size: 16 });
    const staleAfterWatcher = fc.applyRevalidatedFileContent(
      scope,
      "ws-1",
      "notes.txt",
      { ...base, content: "v2-delayed-revalidation", size: 23 },
      savedBeforeWatcher,
      epochBeforeWatcher,
    );
    expect(staleAfterWatcher).toEqual({ applied: false, changed: false });
    expect(fc.getCachedFileContent(scope, "ws-1", "notes.txt")?.content).toBe("v4-watcher-fresh");

    // Same-size metadata self-reading preview (e.g. PDF with contentOmitted & no modifiedAtMs):
    // revalidation must still treat it as changed so viewers re-read instead of stalling.
    const pdfBase = {
      path: "spec.pdf",
      content: "",
      size: 4096,
      totalSize: 4096,
      truncated: false,
      isBinary: true,
      contentOmitted: true,
      encoding: "utf-8" as const,
      languageId: "plaintext",
      nextOffset: null,
    };
    fc.primeFileContent(scope, "ws-1", "spec.pdf", pdfBase);
    const pdfEpoch = fc.getFileContentEpoch(scope, "ws-1", "spec.pdf");
    const pdfReval = fc.applyRevalidatedFileContent(
      scope,
      "ws-1",
      "spec.pdf",
      { ...pdfBase },
      fc.getSavedFileTextVersion(scope, "ws-1", "spec.pdf"),
      pdfEpoch,
    );
    expect(pdfReval).toEqual({ applied: true, changed: true });

    // Account switch drops the remote file cache entry.
    publishAccountStatus(status("user-b"));
    expect(fc.getCachedFileContent(scope, "ws-1", "notes.txt")).toBeNull();
    expect(fc.getCachedFileContent(scope, "ws-1", "spec.pdf")).toBeNull();
  });

  it("coordinates per-file start-time read ordering across watcher, revalidation, openFile, saves, abandon, and same-mtime PDF invalidations", async () => {
    vi.resetModules();
    const { publishAccountStatus } = await import("../lib/account");
    (await import("./accountScopedStorage")).accountScope();
    publishAccountStatus(status("user-a"));
    const fc = await import("../components/files/v2/useFileContent");
    const scope = `${REMOTE_KEY}::/repo-order`;
    const makeText = (content: string) => ({
      path: "doc.ts",
      content,
      size: content.length,
      totalSize: content.length,
      truncated: false,
      isBinary: false,
      encoding: "utf-8" as const,
      languageId: "typescript",
      nextOffset: null,
    });

    // 1. Reverse order A: watcher starts v2 -> return starts v3 -> v2 resolves FIRST -> v3 still wins!
    const wA = fc.beginFileContentRead(scope, "ws-1", "doc.ts");
    const rA = fc.beginFileContentRead(scope, "ws-1", "doc.ts");
    const epochBeforeA = fc.getFileContentEpoch(scope, "ws-1", "doc.ts");
    expect(fc.commitFileContentRead(wA, makeText("v2-watcher")).committed).toBe(false);
    expect(fc.getCachedFileContent(scope, "ws-1", "doc.ts")).toBeNull();
    expect(fc.applyRevalidatedFileContent(
      scope,
      "ws-1",
      "doc.ts",
      makeText("v3-return"),
      rA.savedVersionAtStart,
      epochBeforeA,
      rA,
    )).toEqual({ applied: true, changed: true });
    expect(fc.getCachedFileContent(scope, "ws-1", "doc.ts")?.content).toBe("v3-return");

    // 2. Reverse order B + old rejection: watcher starts v2 -> return starts v3 -> v3 resolves FIRST -> v2 success & error both rejected!
    const wB = fc.beginFileContentRead(scope, "ws-1", "doc.ts");
    const rB = fc.beginFileContentRead(scope, "ws-1", "doc.ts");
    const epochBeforeB = fc.getFileContentEpoch(scope, "ws-1", "doc.ts");
    expect(fc.applyRevalidatedFileContent(
      scope,
      "ws-1",
      "doc.ts",
      makeText("v4-return"),
      rB.savedVersionAtStart,
      epochBeforeB,
      rB,
    )).toEqual({ applied: true, changed: true });
    expect(fc.commitFileContentRead(wB, makeText("v2-stale-rollback")).committed).toBe(false);
    expect(fc.getCachedFileContent(scope, "ws-1", "doc.ts")?.content).toBe("v4-return");

    const wErr = fc.beginFileContentRead(scope, "ws-1", "doc.ts");
    const rOk = fc.beginFileContentRead(scope, "ws-1", "doc.ts");
    expect(fc.commitFileContentRead(rOk, makeText("v5-ok")).committed).toBe(true);
    expect(fc.shouldPublishFileContentError(wErr)).toBe(false);

    // 3. Parallel uncached openFile resolving after newer watcher content or save cannot poison cache.
    const openBeforeSave = fc.beginFileContentRead(scope, "ws-1", "doc.ts");
    fc.updateCachedFileContentText(scope, "ws-1", "doc.ts", "v6-saved");
    expect(fc.commitFileContentRead(openBeforeSave, makeText("v1-stale-open")).committed).toBe(false);
    expect(fc.getCachedFileContent(scope, "ws-1", "doc.ts")?.content).toBe("v6-saved");

    // 4. Abandoned newer reader promotes still-valid older deferred read (never strands concurrent viewer),
    //    but NEVER promotes after an explicit invalidation.
    const tOld = fc.beginFileContentRead(scope, "ws-1", "conc.ts");
    const tNew = fc.beginFileContentRead(scope, "ws-1", "conc.ts");
    expect(fc.commitFileContentRead(tOld, makeText("v1-conc")).committed).toBe(false);
    fc.abandonFileContentRead(tNew);
    expect(fc.getCachedFileContent(scope, "ws-1", "conc.ts")?.content).toBe("v1-conc");

    const tOldInv = fc.beginFileContentRead(scope, "ws-1", "conc2.ts");
    const tNewInv = fc.beginFileContentRead(scope, "ws-1", "conc2.ts");
    expect(fc.commitFileContentRead(tOldInv, makeText("v1-pre-inv")).committed).toBe(false);
    fc.invalidateFileContent(scope, "ws-1", "conc2.ts");
    fc.abandonFileContentRead(tNewInv);
    expect(fc.getCachedFileContent(scope, "ws-1", "conc2.ts")).toBeNull();

    // 5. Explicit watcher invalidation refreshes partial PDF even with identical size and modifiedAtMs.
    const pdfPayload = {
      path: "paper.pdf",
      content: "",
      size: 8192,
      totalSize: 8192,
      modifiedAtMs: 1_700_000_000_000,
      truncated: false,
      isBinary: true,
      isPartial: true,
      contentOmitted: true,
      encoding: "utf-8" as const,
      languageId: "plaintext",
      nextOffset: null,
    };
    const p1 = fc.beginFileContentRead(scope, "ws-1", "paper.pdf");
    const c1 = fc.commitFileContentRead(p1, { ...pdfPayload });
    expect(c1.committed).toBe(true);
    // Explicit watcher invalidation with preserved size & modifiedAtMs -> MUST force refresh!
    fc.invalidateFileContent(scope, "ws-1", "paper.pdf");
    const p2 = fc.beginFileContentRead(scope, "ws-1", "paper.pdf");
    const c2 = fc.commitFileContentRead(p2, { ...pdfPayload });
    expect(c2.committed).toBe(true);
    expect(c2.changed).toBe(true);
    expect(c2.forceRefresh).toBe(true);
    expect(c2.revision!).toBeGreaterThan(c1.revision!);
    // Subsequent non-invalidated revalidation with identical size & modifiedAtMs -> unchanged (no flicker).
    const p3 = fc.beginFileContentRead(scope, "ws-1", "paper.pdf");
    const c3 = fc.commitFileContentRead(p3, { ...pdfPayload });
    expect(c3.committed).toBe(true);
    expect(c3.changed).toBe(false);
    expect(c3.forceRefresh).toBe(false);

    // 6. Terminal error on newer read advances floor so older in-flight read
    //    cannot later resurrect stale cached bytes, and 193 simultaneous active
    //    distinct paths preserve the 193rd entry's invalidation floor.
    const tOlderLate = fc.beginFileContentRead(scope, "ws-1", "missing.ts");
    const tNewerErr = fc.beginFileContentRead(scope, "ws-1", "missing.ts");
    expect(fc.shouldPublishFileContentError(tNewerErr, "ENOENT")).toBe(true);
    expect(fc.commitFileContentRead(tOlderLate, makeText("stale-deleted-bytes")).committed).toBe(false);
    expect(fc.getCachedFileContent(scope, "ws-1", "missing.ts")).toBeNull();

    const active192: ReturnType<typeof fc.beginFileContentRead>[] = [];
    for (let i = 0; i < 192; i += 1) {
      active192.push(fc.beginFileContentRead(scope, "ws-1", `active-${i}.ts`));
    }
    const t193 = fc.beginFileContentRead(scope, "ws-1", "active-192.ts");
    fc.invalidateFileContent(scope, "ws-1", "active-192.ts");
    expect(fc.commitFileContentRead(t193, makeText("stale-193")).committed).toBe(false);
    expect(fc.getCachedFileContent(scope, "ws-1", "active-192.ts")).toBeNull();
    for (const tok of active192) fc.abandonFileContentRead(tok);

    // 7. Account change clears remote ordering + cache cleanly.
    publishAccountStatus(status("user-b"));
    expect(fc.getCachedFileContent(scope, "ws-1", "doc.ts")).toBeNull();
    expect(fc.getCachedFileContent(scope, "ws-1", "paper.pdf")).toBeNull();
  });
});
