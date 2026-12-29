import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { AdeAccountStatus, AgentChatEventEnvelope } from "../../shared/types";
import { hasClippedLeadingAssistantMessage } from "../../shared/chatSnapshotBoundary";

type DiskCacheModule = typeof import("./cloudTranscriptDiskCache");

function accountStatus(userId: string | null): AdeAccountStatus {
  return {
    signedIn: userId != null,
    userId,
    email: null,
    name: null,
    expiresAt: null,
    provider: null,
    imageUrl: null,
  } as AdeAccountStatus;
}

function makeEvent(sessionId: string, text: string, sequence = 1): AgentChatEventEnvelope {
  return {
    sessionId,
    timestamp: `2026-12-07T12:00:${String(sequence % 60).padStart(2, "0")}.000Z`,
    sequence,
    event: { type: "text", text },
  };
}

/**
 * Minimal in-memory IndexedDB stub that outlives `vi.resetModules()` so we can
 * verify reload hydration, transaction coalescing, account-switch wiping, and
 * `QuotaExceededError` degradation without jsdom or wall-clock sleeps.
 */
function createFakeIndexedDb(options?: {
  failWriteOnceWithQuota?: boolean;
  closeOnQuota?: boolean;
  failWriteOnceTransient?: boolean;
  alwaysFailQuota?: boolean;
  failOpen?: boolean;
  alwaysClosed?: boolean;
  blockFirstOpen?: boolean;
}) {
  const store = new Map<string, unknown>();
  let writeTransactions = 0;
  let quotaFailuresRemaining = options?.failWriteOnceWithQuota ? 1 : 0;
  let transientFailuresRemaining = options?.failWriteOnceTransient ? 1 : 0;

  const scheduleMicrotask = (fn: () => void) => {
    void Promise.resolve().then(fn);
  };

  const makeRequest = <T>(result: T) => {
    const req: { result?: T; error?: unknown; onsuccess?: () => void; onerror?: () => void } = {};
    scheduleMicrotask(() => {
      req.result = result;
      req.onsuccess?.();
    });
    return req;
  };

  const makeDb = () => ({
    objectStoreNames: { contains: () => true },
    createObjectStore: () => undefined,
    closed: false,
    close() { this.closed = true; },
    onclose: null as null | (() => void),
    onversionchange: null as null | (() => void),
    transaction(_name: string, mode: "readonly" | "readwrite") {
      if (this.closed || options?.alwaysClosed) {
        throw Object.assign(new Error("Connection closed"), { name: "InvalidStateError" });
      }
      const staged = new Map<string, { op: "put"; value: unknown } | { op: "delete" }>();
      let cleared = false;
      let hasPut = false;
      const tx: {
        error?: unknown;
        oncomplete?: () => void;
        onerror?: () => void;
        onabort?: () => void;
        objectStore: () => unknown;
      } = {
        objectStore: () => ({
          getAll: () => makeRequest([...store.values()].map((entry) => structuredClone(entry))),
          put: (value: { sessionId: string }) => {
            hasPut = true;
            staged.set(value.sessionId, { op: "put", value: structuredClone(value) });
          },
          delete: (key: string) => {
            staged.set(key, { op: "delete" });
          },
          clear: () => {
            cleared = true;
            staged.clear();
          },
        }),
      };
      if (mode === "readwrite") writeTransactions += 1;
      scheduleMicrotask(() => {
        if (mode === "readwrite" && hasPut && (options?.alwaysFailQuota || quotaFailuresRemaining > 0)) {
          if (quotaFailuresRemaining > 0) quotaFailuresRemaining -= 1;
          tx.error = Object.assign(new Error("Storage quota exceeded"), { name: "QuotaExceededError", code: 22 });
          if (options?.closeOnQuota) this.close();
          tx.onerror?.();
          return;
        }
        if (mode === "readwrite" && hasPut && transientFailuresRemaining > 0) {
          transientFailuresRemaining -= 1;
          tx.error = Object.assign(new Error("Transaction aborted"), { name: "AbortError" });
          tx.onerror?.();
          return;
        }
        if (cleared) store.clear();
        for (const [key, change] of staged) {
          if (change.op === "put") store.set(key, change.value);
          else store.delete(key);
        }
        tx.oncomplete?.();
      });
      return tx;
    },
  });

  const connections: ReturnType<typeof makeDb>[] = [];
  let finishBlockedOpen: (() => void) | undefined;
  let onNextOpen: (() => void) | undefined;
  const indexedDB = {
    open: () => {
      const db = makeDb();
      connections.push(db);
      const req: {
        result?: typeof db;
        error?: unknown;
        onblocked?: () => void;
        onsuccess?: () => void;
        onerror?: () => void;
        onupgradeneeded?: () => void;
      } = {};
      const succeed = () => {
        req.result = db;
        req.onupgradeneeded?.();
        req.onsuccess?.();
      };
      scheduleMicrotask(() => {
        const beforeSuccess = onNextOpen;
        onNextOpen = undefined;
        beforeSuccess?.();
        if (options?.blockFirstOpen && db === connections[0]) {
          finishBlockedOpen = succeed;
          req.onblocked?.();
          return;
        }
        if (options?.failOpen) {
          req.error = new Error("IDB open failed");
          req.onerror?.();
          return;
        }
        succeed();
      });
      return req;
    },
  };

  return {
    indexedDB,
    store,
    connections,
    finishBlockedOpen: () => finishBlockedOpen?.(),
    onNextOpen: (fn: () => void) => { onNextOpen = fn; },
    getWriteTransactions: () => writeTransactions,
    resetWriteTransactions: () => {
      writeTransactions = 0;
    },
  };
}

async function freshWindow(userId: string | null | undefined): Promise<{
  cache: DiskCacheModule;
  publishAccountStatus: typeof import("../lib/account").publishAccountStatus;
}> {
  vi.resetModules();
  if (typeof globalThis.window === "undefined") {
    vi.stubGlobal("window", { addEventListener: () => {} });
  }
  const { publishAccountStatus } = await import("../lib/account");
  const { accountScope } = await import("./accountScopedStorage");
  accountScope();
  const cache = await import("./cloudTranscriptDiskCache");
  if (userId !== undefined) publishAccountStatus(accountStatus(userId));
  return { cache, publishAccountStatus };
}

describe("cloudTranscriptDiskCache", () => {
  // Each "window" is a fresh module over one global indexedDB. A real timer an
  // earlier window left behind would write to the next test's database, and use
  // up a failure that test planned. So only explicit flushes write here.
  beforeEach(() => {
    vi.useFakeTimers();
  });
  afterEach(() => {
    vi.useRealTimers();
    vi.unstubAllGlobals();
    vi.resetModules();
  });

  it("persists transcript + model metadata to IndexedDB and serves synchronous 0 ms peek hits after reload", async () => {
    const fake = createFakeIndexedDb();
    vi.stubGlobal("indexedDB", fake.indexedDB);

    const first = await freshWindow("user-a");
    first.cache.writeCloudTranscriptDiskCache("cloud-chat-1", {
      events: [
        makeEvent("cloud-chat-1", "Fix GitHub issue 2998 workflow", 1),
        makeEvent("cloud-chat-1", "Patched the workflow trigger.", 2),
      ],
      historyCursor: 0,
      model: {
        provider: "codex",
        model: "gpt-5.4",
        modelId: "openai/gpt-5.4",
        reasoningEffort: "high",
        permissionMode: "full-auto",
        title: "Fix GitHub issue 2998 workflow",
      },
    });
    await first.cache.flushCloudTranscriptDiskWrites();
    expect(fake.store.has("cloud-chat-1")).toBe(true);

    // Simulate a full app reload: RAM cache is empty until boot hydration runs.
    const reloaded = await freshWindow("user-a");
    expect(reloaded.cache.peekCloudTranscriptDiskCache("cloud-chat-1")).toBeNull();
    await reloaded.cache.hydrateCloudTranscriptDiskCache();

    // Synchronous peek hit with preserved transcript and model metadata.
    const hit = reloaded.cache.peekCloudTranscriptDiskCache("cloud-chat-1");
    expect(hit).not.toBeNull();
    expect(hit!.events.map((e) => (e.event as { text: string }).text)).toEqual([
      "Fix GitHub issue 2998 workflow",
      "Patched the workflow trigger.",
    ]);
    expect(hit!.historyCursor).toBe(0);
    expect(hit!.model).toMatchObject({
      provider: "codex",
      model: "gpt-5.4",
      modelId: "openai/gpt-5.4",
      reasoningEffort: "high",
      permissionMode: "full-auto",
    });
    const summary = reloaded.cache.fallbackSessionSummaryFromDiskCache(hit!);
    expect(summary).toMatchObject({
      sessionId: "cloud-chat-1",
      provider: "codex",
      model: "gpt-5.4",
      modelId: "openai/gpt-5.4",
      reasoningEffort: "high",
      permissionMode: "full-auto",
    });
  });

  it("enforces strict LRU eviction by session count and byte ceiling, and trims event tail with headTrimmed", async () => {
    const fake = createFakeIndexedDb();
    vi.stubGlobal("indexedDB", fake.indexedDB);
    const { cache } = await freshWindow("user-a");

    cache.configureCloudTranscriptDiskCacheForTests({
      maxSessions: 3,
      maxBytesTotal: 10_000,
      maxBytesPerSession: 6_000,
      maxEvents: 4,
    });

    cache.writeCloudTranscriptDiskCache("s1", { events: [makeEvent("s1", "one", 1)] });
    cache.writeCloudTranscriptDiskCache("s2", { events: [makeEvent("s2", "two", 1)] });
    cache.writeCloudTranscriptDiskCache("s3", { events: [makeEvent("s3", "three", 1)] });
    // Touch s1 so s2 becomes the oldest LRU entry.
    cache.touchCloudTranscriptDiskCache("s1");
    cache.writeCloudTranscriptDiskCache("s4", { events: [makeEvent("s4", "four", 1)] });

    expect(cache.peekCloudTranscriptDiskCache("s2")).toBeNull();
    expect(cache.peekCloudTranscriptDiskCache("s1")).not.toBeNull();
    expect(cache.peekCloudTranscriptDiskCache("s3")).not.toBeNull();
    expect(cache.peekCloudTranscriptDiskCache("s4")).not.toBeNull();

    // Byte ceiling eviction: a larger entry (~4.5 KB) evicts oldest entries until total <= 6_000.
    cache.configureCloudTranscriptDiskCacheForTests({
      maxSessions: 10,
      maxBytesTotal: 6_000,
      maxBytesPerSession: 5_500,
      maxEvents: 4,
    });
    cache.writeCloudTranscriptDiskCache("big", {
      events: [makeEvent("big", "x".repeat(2_000), 1)],
    });
    const stats = cache.cloudTranscriptDiskCacheStatsForTests();
    expect(stats.totalBytes).toBeLessThanOrEqual(6_000);
    expect(cache.peekCloudTranscriptDiskCache("big")).not.toBeNull();
    expect(cache.peekCloudTranscriptDiskCache("s3")).toBeNull();

    // Event-count cap: writing 6 events when maxEvents=4 keeps the latest 4
    // and clears historyCursor=0 -> null + headTrimmed=true so scroll-up pages.
    cache.writeCloudTranscriptDiskCache("trimmed", {
      events: [1, 2, 3, 4, 5, 6].map((n) => makeEvent("trimmed", `msg-${n}`, n)),
      historyCursor: 0,
    });
    const trimmed = cache.peekCloudTranscriptDiskCache("trimmed");
    expect(trimmed?.events.map((e) => (e.event as { text: string }).text)).toEqual(["msg-3", "msg-4", "msg-5", "msg-6"]);
    expect(trimmed?.historyCursor).toBeNull();
    expect(trimmed?.headTrimmed).toBe(true);
  });

  it("coalesces rapid streaming writes into a single IndexedDB transaction", async () => {
    const fake = createFakeIndexedDb();
    vi.stubGlobal("indexedDB", fake.indexedDB);
    const { cache } = await freshWindow("user-a");
    cache.configureCloudTranscriptDiskCacheForTests({ writeCoalesceMs: 300 });
    fake.resetWriteTransactions();

    for (let i = 1; i <= 25; i += 1) {
      cache.writeCloudTranscriptDiskCache("stream-1", {
        events: [makeEvent("stream-1", `chunk-${i}`, i)],
      });
    }
    // Hot mirror is immediately up to date while IndexedDB hasn't churned yet.
    expect((cache.peekCloudTranscriptDiskCache("stream-1")?.events[0]?.event as { text: string }).text).toBe("chunk-25");
    expect(fake.getWriteTransactions()).toBe(0);

    await vi.advanceTimersByTimeAsync(300);
    expect(fake.getWriteTransactions()).toBe(1);
    const stored = fake.store.get("stream-1") as { events: AgentChatEventEnvelope[] };
    expect((stored.events[0]?.event as { text: string }).text).toBe("chunk-25");
  });

  it("reopens after unexpected closure and ignores late events from a replaced connection", async () => {
    const fake = createFakeIndexedDb();
    vi.stubGlobal("indexedDB", fake.indexedDB);
    const { cache } = await freshWindow("user-a");
    await cache.hydrateCloudTranscriptDiskCache();
    const original = fake.connections[0]!;
    original.onclose?.();
    cache.writeCloudTranscriptDiskCache("chat", { events: [makeEvent("chat", "first")] });
    await cache.flushCloudTranscriptDiskWrites();
    expect(fake.store.has("chat")).toBe(true);
    expect(fake.connections).toHaveLength(2);

    original.onversionchange?.();
    original.onclose?.();
    cache.writeCloudTranscriptDiskCache("chat", { events: [makeEvent("chat", "latest", 2)] });
    await cache.flushCloudTranscriptDiskWrites();
    expect(fake.connections).toHaveLength(2);
    const reloaded = await freshWindow("user-a");
    await reloaded.cache.hydrateCloudTranscriptDiskCache();
    expect(reloaded.cache.peekCloudTranscriptDiskCache("chat")?.events).toEqual([makeEvent("chat", "latest", 2)]);
  });

  it("closes a late blocked open without displacing the new connection", async () => {
    const fake = createFakeIndexedDb({ blockFirstOpen: true });
    vi.stubGlobal("indexedDB", fake.indexedDB);
    const { cache } = await freshWindow("user-a");
    cache.writeCloudTranscriptDiskCache("chat", { events: [makeEvent("chat", "first")] });
    await cache.flushCloudTranscriptDiskWrites();
    expect(fake.store.size).toBe(0);
    await cache.flushCloudTranscriptDiskWrites();
    expect(fake.store.has("chat")).toBe(true);
    fake.finishBlockedOpen();
    expect(fake.connections[0]!.closed).toBe(true);
    cache.deleteCloudTranscriptDiskCache("chat");
    await cache.flushCloudTranscriptDiskWrites();
    expect(fake.store.size).toBe(0);
    expect(fake.connections).toHaveLength(2);
  });

  it("retries a previously throwing open to wipe storage when the account changes", async () => {
    vi.stubGlobal("indexedDB", { open() { throw new Error("Storage unavailable"); } });
    const { cache, publishAccountStatus } = await freshWindow("user-a");
    await cache.hydrateCloudTranscriptDiskCache();
    const fake = createFakeIndexedDb();
    fake.store.set("private", { accountId: "user-a" });
    vi.stubGlobal("indexedDB", fake.indexedDB);
    publishAccountStatus(accountStatus("user-b"));
    await vi.waitFor(() => expect(fake.store.size).toBe(0));
  });

  it("recovers in one flush before a close event, leaving newer writes and deletes for their own flush", async () => {
    const fake = createFakeIndexedDb();
    vi.stubGlobal("indexedDB", fake.indexedDB);
    const { cache } = await freshWindow("user-a");
    const write = (id: string, text: string) =>
      cache.writeCloudTranscriptDiskCache(id, { events: [makeEvent(id, text)] });
    write("restored", "seed");
    await cache.flushCloudTranscriptDiskWrites();
    fake.connections[0]!.close();
    cache.deleteCloudTranscriptDiskCache("restored");
    write("kept", "keep");
    write("replaced", "old");
    write("gone", "old");
    fake.onNextOpen(() => {
      write("restored", "new");
      write("replaced", "new");
      cache.deleteCloudTranscriptDiskCache("gone");
    });
    await cache.flushCloudTranscriptDiskWrites();
    expect(fake.connections).toHaveLength(2);
    expect([...fake.store.keys()].sort()).toEqual(["kept", "restored"]);
    await cache.flushCloudTranscriptDiskWrites();
    expect(fake.store.has("gone")).toBe(false);
    for (const id of ["restored", "replaced"]) {
      expect(fake.store.get(id)).toMatchObject({ events: [makeEvent(id, "new")] });
    }
  });

  it("abandons a previous account's flush when the account switches during reopen", async () => {
    const fake = createFakeIndexedDb();
    vi.stubGlobal("indexedDB", fake.indexedDB);
    const { cache, publishAccountStatus } = await freshWindow("user-a");
    cache.writeCloudTranscriptDiskCache("seed", { events: [makeEvent("seed", "first")] });
    await cache.flushCloudTranscriptDiskWrites();
    fake.resetWriteTransactions();
    fake.connections[0]!.close();
    cache.writeCloudTranscriptDiskCache("private", { events: [makeEvent("private", "old")] });
    fake.onNextOpen(() => publishAccountStatus(accountStatus("user-b")));
    await cache.flushCloudTranscriptDiskWrites();
    await vi.waitFor(() => expect(fake.store.size).toBe(0));
    expect(fake.getWriteTransactions()).toBe(1); // Only the account wipe.
    cache.writeCloudTranscriptDiskCache("new", { events: [makeEvent("new", "new")] });
    await cache.flushCloudTranscriptDiskWrites();
    expect([...fake.store.keys()]).toEqual(["new"]);
    expect(fake.store.get("new")).toMatchObject({ accountId: "user-b" });
  });

  it("wipes memory and IndexedDB on sign-out or account switch, never exposes another account's cache, and strips secret fields", async () => {
    const fake = createFakeIndexedDb();
    vi.stubGlobal("indexedDB", fake.indexedDB);

    const sessionA = await freshWindow("user-a");
    const dirtyEvent: AgentChatEventEnvelope = {
      sessionId: "secret-chat",
      timestamp: "2026-12-07T12:00:00.000Z",
      sequence: 1,
      event: {
        type: "text",
        text: "ok",
        secretValue: "sk-live-secret",
        authToken: "tok-123",
        meta: { apiKey: "nested-key", safe: true },
      } as unknown as AgentChatEventEnvelope["event"],
    };
    sessionA.cache.writeCloudTranscriptDiskCache("secret-chat", { events: [dirtyEvent] });
    await sessionA.cache.flushCloudTranscriptDiskWrites();

    const storedEvent = (fake.store.get("secret-chat") as { events: Array<{ event: Record<string, unknown> }> }).events[0]!.event;
    expect("secretValue" in storedEvent).toBe(false);
    expect("authToken" in storedEvent).toBe(false);
    expect(storedEvent.meta).toEqual({ safe: true });

    // Account switch must also wipe disk before the close notification arrives.
    fake.connections[0]!.close();
    sessionA.publishAccountStatus(accountStatus("user-b"));
    expect(sessionA.cache.peekCloudTranscriptDiskCache("secret-chat")).toBeNull();
    await vi.waitFor(() => expect(fake.store.size).toBe(0));

    // Even if an earlier launch left user-a's or an untagged (null) record on disk, user-b never sees it.
    fake.store.set("stale-a", {
      sessionId: "stale-a",
      accountId: "user-a",
      events: [makeEvent("stale-a", "private to A", 1)],
      turnActive: false,
      historyCursor: 0,
      headTrimmed: false,
      model: null,
      updatedAtMs: Date.now(),
      lastAccessedAtMs: Date.now(),
      estimatedBytes: 256,
    });
    fake.store.set("untagged-null", {
      sessionId: "untagged-null",
      accountId: null,
      events: [makeEvent("untagged-null", "untagged record", 1)],
      turnActive: false,
      historyCursor: 0,
      headTrimmed: false,
      model: null,
      updatedAtMs: Date.now(),
      lastAccessedAtMs: Date.now(),
      estimatedBytes: 256,
    });
    const sessionB = await freshWindow("user-b");
    await sessionB.cache.hydrateCloudTranscriptDiskCache();
    expect(sessionB.cache.peekCloudTranscriptDiskCache("stale-a")).toBeNull();
    expect(sessionB.cache.peekCloudTranscriptDiskCache("untagged-null")).toBeNull();
    await sessionB.cache.flushCloudTranscriptDiskWrites();
    expect(fake.store.has("stale-a")).toBe(false);
    expect(fake.store.has("untagged-null")).toBe(false);
  });

  it("degrades gracefully when IndexedDB is unavailable or throws QuotaExceededError", async () => {
    const reports: string[][] = [];
    const observeReports = async () => {
      // freshWindow resets modules, including the Sentry connection.
      const { connectSentry } = await import("../../shared/sentry/capture");
      connectSentry({
        withScope: (run) => run({
          setFingerprint: (value) => reports.push(value),
          setTag() {}, setExtras() {}, setLevel() {},
        }),
        captureException() {}, addBreadcrumb() {}, logger: { warn() {}, error() {} },
      });
    };
    // 1. IndexedDB completely absent (Node/hardened browser): hot mirror still works.
    vi.stubGlobal("indexedDB", undefined);
    const noIdb = await freshWindow("user-a");
    await expect(noIdb.cache.hydrateCloudTranscriptDiskCache()).resolves.toBeUndefined();
    expect(noIdb.cache.writeCloudTranscriptDiskCache("mem-only", { events: [makeEvent("mem-only", "hi", 1)] })).toBe(true);
    expect(noIdb.cache.peekCloudTranscriptDiskCache("mem-only")?.events).toHaveLength(1);
    await expect(noIdb.cache.flushCloudTranscriptDiskWrites()).resolves.toBeUndefined();

    // 2. Quota eviction and retry still work when the failing connection closes.
    const quotaOnce = createFakeIndexedDb({ failWriteOnceWithQuota: true, closeOnQuota: true });
    vi.stubGlobal("indexedDB", quotaOnce.indexedDB);
    const retrySession = await freshWindow("user-a");
    await observeReports();
    retrySession.cache.writeCloudTranscriptDiskCache("old-1", { events: [makeEvent("old-1", "a", 1)] });
    retrySession.cache.writeCloudTranscriptDiskCache("new-2", { events: [makeEvent("new-2", "b", 1)] });
    await expect(retrySession.cache.flushCloudTranscriptDiskWrites()).resolves.toBeUndefined();
    expect(retrySession.cache.peekCloudTranscriptDiskCache("old-1")).toBeNull();
    expect(retrySession.cache.peekCloudTranscriptDiskCache("new-2")).not.toBeNull();
    expect(quotaOnce.store.has("new-2")).toBe(true);
    expect(reports).toEqual([]);

    // 3. Persistent QuotaExceededError disables disk writes without throwing.
    const quotaAlways = createFakeIndexedDb({ alwaysFailQuota: true });
    vi.stubGlobal("indexedDB", quotaAlways.indexedDB);
    const degraded = await freshWindow("user-a");
    await observeReports();
    degraded.cache.writeCloudTranscriptDiskCache("c1", { events: [makeEvent("c1", "hello", 1)] });
    await expect(degraded.cache.flushCloudTranscriptDiskWrites()).resolves.toBeUndefined();
    expect(degraded.cache.cloudTranscriptDiskCacheStatsForTests().diskDisabled).toBe(true);
    expect(reports).toEqual([["renderer", "transcript_cache", "quota_exhausted"]]);

    // 4. Transient non-quota write failure re-queues the batch and persists on retry.
    const transient = createFakeIndexedDb({ failWriteOnceTransient: true });
    vi.stubGlobal("indexedDB", transient.indexedDB);
    const retrying = await freshWindow("user-a");
    await observeReports();
    retrying.cache.writeCloudTranscriptDiskCache("retry-1", { events: [makeEvent("retry-1", "keep me", 1)] });
    await retrying.cache.flushCloudTranscriptDiskWrites();
    expect(transient.store.has("retry-1")).toBe(false);
    await retrying.cache.flushCloudTranscriptDiskWrites();
    expect(transient.store.has("retry-1")).toBe(true);
    expect(reports).toHaveLength(1);

    // 5. Reopening cannot escape the bounded retry budget or suppress reporting.
    const closed = createFakeIndexedDb({ alwaysClosed: true });
    vi.stubGlobal("indexedDB", closed.indexedDB);
    const failing = await freshWindow("user-a");
    await observeReports();
    failing.cache.writeCloudTranscriptDiskCache("retry-2", { events: [makeEvent("retry-2", "keep")] });
    await failing.cache.flushCloudTranscriptDiskWrites();
    await failing.cache.flushCloudTranscriptDiskWrites();
    expect(reports).toHaveLength(1);
    await failing.cache.flushCloudTranscriptDiskWrites();
    expect(closed.connections).toHaveLength(6);
    expect(reports.slice(1)).toEqual([["renderer", "transcript_cache", "write_exhausted"]]);
    expect(failing.cache.peekCloudTranscriptDiskCache("retry-2")).not.toBeNull();
  });

  it("aligns event-count trims to assistant message boundaries so streamed scenes are never cached mid-fence, and persists delta resume metadata", async () => {
    const fake = createFakeIndexedDb();
    vi.stubGlobal("indexedDB", fake.indexedDB);
    const first = await freshWindow("user-a");
    first.cache.configureCloudTranscriptDiskCacheForTests({
      maxEvents: 4,
      maxBytesPerSession: 256 * 1024,
    });

    const sceneChunks = [
      "Intro paragraph.\n\n```scene\n<div class=\"grid\">\n",
      "<button data-reply=\"A\">Build shape A</button>\n",
      "<button data-reply=\"B\">Build shape B</button>\n",
      "</div>\n<style>.grid{display:grid}</style>\n",
      "<script>ade.ready();</script>\n```\n\n",
      "Three ways out.",
    ];
    const events: AgentChatEventEnvelope[] = [
      {
        sessionId: "scene-chat",
        timestamp: "2026-12-07T12:00:00.000Z",
        sequence: 1,
        event: { type: "user_message", text: "Older question", turnId: "t1" },
      },
      {
        sessionId: "scene-chat",
        timestamp: "2026-12-07T12:00:01.000Z",
        sequence: 2,
        event: { type: "text", text: "Older answer", turnId: "t1", messageId: "m-old" },
      },
      {
        sessionId: "scene-chat",
        timestamp: "2026-12-07T12:00:02.000Z",
        sequence: 3,
        event: { type: "user_message", text: "Show the scene", turnId: "t2" },
      },
      ...sceneChunks.map((chunk, index): AgentChatEventEnvelope => ({
        sessionId: "scene-chat",
        timestamp: `2026-12-07T12:00:0${index + 3}.000Z`,
        sequence: index + 4,
        event: { type: "text", text: chunk, turnId: "t2", messageId: "m-scene" },
      })),
    ];

    first.cache.writeCloudTranscriptDiskCache("scene-chat", {
      events,
      historyCursor: 0,
      tailEndOffset: 12_345,
      historyGeneration: 3,
      routeKey: "remote:t1:p1",
      source: "live",
    });
    await first.cache.flushCloudTranscriptDiskWrites();

    const reloaded = await freshWindow("user-a");
    await reloaded.cache.hydrateCloudTranscriptDiskCache();
    const hit = reloaded.cache.peekCloudTranscriptDiskCache("scene-chat");
    expect(hit).not.toBeNull();
    // All 6 deltas of `m-scene` survived despite `maxEvents: 4` so the opening ```scene fence is intact.
    expect(hit!.events).toHaveLength(6);
    expect((hit!.events[0]!.event as { text: string }).text).toContain("```scene");
    expect(hasClippedLeadingAssistantMessage(hit!.events)).toBe(false);
    expect(hit!.tailEndOffset).toBe(12_345);
    expect(hit!.historyGeneration).toBe(3);
    expect(hit!.routeKey).toBe("remote:t1:p1");
    expect(hit!.source).toBe("live");

    // Subsequent writes that omit delta-resume fields preserve them; explicit null clears them.
    reloaded.cache.writeCloudTranscriptDiskCache("scene-chat", {
      events: hit!.events,
      historyCursor: 0,
    });
    expect(reloaded.cache.peekCloudTranscriptDiskCache("scene-chat")?.tailEndOffset).toBe(12_345);
    expect(reloaded.cache.peekCloudTranscriptDiskCache("scene-chat")?.historyGeneration).toBe(3);

    reloaded.cache.writeCloudTranscriptDiskCache("scene-chat", {
      events: hit!.events,
      historyCursor: 0,
      tailEndOffset: null,
      historyGeneration: null,
      routeKey: null,
    });
    expect(reloaded.cache.peekCloudTranscriptDiskCache("scene-chat")?.tailEndOffset).toBeUndefined();
  });

  it("keeps scoped locked-session summaries aligned with disk transcript cache across cold promotion, A->B moves, personal chats, unknown routes, and account drop", async () => {
    const fake = createFakeIndexedDb();
    vi.stubGlobal("indexedDB", fake.indexedDB);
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
    const setRemoteBinding = async () => {
      const { rootAppStoreApi } = await import("./appStore");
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
    };

    const first = await freshWindow("user-a");
    await setRemoteBinding();
    const firstSummary = await import("../components/chat/lockedSessionSummaryCache");

    // 1) Live summary -> transcript write -> later live model update -> subsequent transcript write -> real cold reload promotion.
    const scopeA = "remote:mac-A:proj-1";
    const scopeB = "remote:mac-B:proj-1";
    const sid = "same-id-chat";
    firstSummary.rememberLockedSessionSummary(makeSummary(sid, "claude-sonnet-4-5", "Title A1"), scopeA);
    firstSummary.syncCloudTranscriptDiskCacheForView(sid, [makeEvent(sid, "hello A", 1)], false, 0, false, { routeKey: scopeA, offset: 64, generation: 1 }, scopeA);
    expect(first.cache.peekCloudTranscriptDiskCache(sid)?.routeKey).toBe(scopeA);
    expect(first.cache.peekCloudTranscriptDiskCache(sid)?.model?.model).toBe("claude-sonnet-4-5");
    expect(first.cache.peekCloudTranscriptDiskCache(sid)?.model?.title).toBe("Title A1");

    firstSummary.rememberLockedSessionSummary(makeSummary(sid, "claude-opus-4-6", "Title A2"), scopeA);
    expect(first.cache.peekCloudTranscriptDiskCache(sid)?.model?.model).toBe("claude-opus-4-6");
    firstSummary.syncCloudTranscriptDiskCacheForView(sid, [makeEvent(sid, "hello A2", 2)], false, 0, false, undefined, scopeA);
    expect(first.cache.peekCloudTranscriptDiskCache(sid)?.model?.model).toBe("claude-opus-4-6");
    expect(first.cache.peekCloudTranscriptDiskCache(sid)?.model?.title).toBe("Title A2");
    await first.cache.flushCloudTranscriptDiskWrites();

    // Real reload: RAM summary starts empty, IndexedDB hydrates entry with routeKey, cold promotion seeds scopeA.
    const reloaded = await freshWindow("user-a");
    await setRemoteBinding();
    const reloadedSummary = await import("../components/chat/lockedSessionSummaryCache");
    await reloaded.cache.hydrateCloudTranscriptDiskCache();
    expect(reloadedSummary.peekRememberedLockedSessionSummary(sid, scopeA)).toBeUndefined();
    const promotedEntryA = reloaded.cache.peekCloudTranscriptDiskCache(sid)!;
    expect(promotedEntryA.routeKey).toBe(scopeA);
    expect(reloadedSummary.seedLockedSessionSummaryFromDiskCache(promotedEntryA, scopeA)).toBe(true);
    expect(reloadedSummary.peekRememberedLockedSessionSummary(sid, scopeA)?.model).toBe("claude-opus-4-6");
    expect(reloadedSummary.peekRememberedLockedSessionSummary(sid, scopeA)?.title).toBe("Title A2");

    // 2) Same-ID A -> B: disk entry from A must NOT seed scopeB, and live write on B must NOT inherit A's model.
    expect(reloadedSummary.seedLockedSessionSummaryFromDiskCache(promotedEntryA, scopeB)).toBe(false);
    expect(reloadedSummary.peekRememberedLockedSessionSummary(sid, scopeB)).toBeUndefined();
    reloadedSummary.syncCloudTranscriptDiskCacheForView(sid, [makeEvent(sid, "hello B", 1)], false, 0, false, undefined, scopeB);
    expect(reloaded.cache.peekCloudTranscriptDiskCache(sid)?.routeKey).toBe(scopeB);
    expect(reloaded.cache.peekCloudTranscriptDiskCache(sid)?.model).toBeNull();

    // Live summary for B persists under scopeB; late summary for A cannot overwrite scopeB's disk model.
    reloadedSummary.rememberLockedSessionSummary(makeSummary(sid, "gpt-5.2", "Title B"), scopeB);
    expect(reloaded.cache.peekCloudTranscriptDiskCache(sid)?.model?.model).toBe("gpt-5.2");
    reloadedSummary.rememberLockedSessionSummary(makeSummary(sid, "claude-stale-A", "Stale A"), scopeA);
    expect(reloaded.cache.peekCloudTranscriptDiskCache(sid)?.routeKey).toBe(scopeB);
    expect(reloaded.cache.peekCloudTranscriptDiskCache(sid)?.model?.model).toBe("gpt-5.2");

    // Pending streaming write for route A while hot entry is route B: validate routes independently.
    reloaded.cache.scheduleCloudTranscriptDiskCacheStreamingWrite(sid, {
      events: [makeEvent(sid, "streaming A", 1)],
      turnActive: true,
      routeKey: scopeA,
      source: "live",
      model: { provider: "claude", model: "claude-stream-A", title: "Stream A" },
    });
    // Route B summary updates hot entry B without mutating pending streaming write for route A.
    reloaded.cache.updateCloudTranscriptDiskCacheModel(sid, { provider: "codex", model: "gpt-5.3", title: "Title B2" }, scopeB);
    expect(reloaded.cache.peekCloudTranscriptDiskCache(sid)?.model?.model).toBe("gpt-5.3");
    // Route A summary updates pending streaming write for route A without mutating hot entry B.
    reloaded.cache.updateCloudTranscriptDiskCacheModel(sid, { provider: "claude", model: "claude-stream-A2", title: "Stream A2" }, scopeA);
    expect(reloaded.cache.peekCloudTranscriptDiskCache(sid)?.routeKey).toBe(scopeB);
    expect(reloaded.cache.peekCloudTranscriptDiskCache(sid)?.model?.model).toBe("gpt-5.3");
    reloaded.cache.flushPendingCloudTranscriptStreamingWrites();
    expect(reloaded.cache.peekCloudTranscriptDiskCache(sid)?.routeKey).toBe(scopeA);
    expect(reloaded.cache.peekCloudTranscriptDiskCache(sid)?.model?.model).toBe("claude-stream-A2");

    // 3) Personal chat scope persists & restores under personal scope without leaking across machines.
    const personalA = "personal:mac-A";
    const personalB = "personal:mac-B";
    const personalSid = "personal-chat-1";
    reloadedSummary.rememberLockedSessionSummary(makeSummary(personalSid, "claude-haiku-4-5", "Personal A"), personalA);
    reloadedSummary.syncCloudTranscriptDiskCacheForView(personalSid, [makeEvent(personalSid, "hi personal", 1)], false, 0, false, undefined, personalA);
    const personalDisk = reloaded.cache.peekCloudTranscriptDiskCache(personalSid)!;
    expect(personalDisk.routeKey).toBe(personalA);
    expect(personalDisk.model?.model).toBe("claude-haiku-4-5");
    expect(reloadedSummary.seedLockedSessionSummaryFromDiskCache(personalDisk, personalB)).toBe(false);
    expect(reloadedSummary.peekRememberedLockedSessionSummary(personalSid, personalB)).toBeUndefined();

    // 4) Unknown route (missing routeKey on disk or null pane scope) must NEVER seed as current.
    const unknownSid = "unknown-route-chat";
    reloaded.cache.writeCloudTranscriptDiskCache(unknownSid, {
      events: [makeEvent(unknownSid, "legacy saved", 1)],
      source: "saved",
      model: { provider: "claude", model: "claude-legacy", title: "Legacy" },
    });
    const unknownDisk = reloaded.cache.peekCloudTranscriptDiskCache(unknownSid)!;
    expect(unknownDisk.routeKey).toBeUndefined();
    expect(reloadedSummary.seedLockedSessionSummaryFromDiskCache(unknownDisk, scopeA)).toBe(false);
    expect(reloadedSummary.seedLockedSessionSummaryFromDiskCache(unknownDisk, null)).toBe(false);
    expect(reloadedSummary.peekRememberedLockedSessionSummary(unknownSid, scopeA)).toBeUndefined();
    expect(reloadedSummary.peekRememberedLockedSessionSummary(unknownSid)).toBeUndefined();

    // 5) Account drop wipes BOTH disk cache and scoped remembered summaries.
    reloaded.publishAccountStatus(accountStatus("user-b"));
    expect(reloaded.cache.peekCloudTranscriptDiskCache(sid)).toBeNull();
    expect(reloaded.cache.peekCloudTranscriptDiskCache(personalSid)).toBeNull();
    expect(reloadedSummary.peekRememberedLockedSessionSummary(sid, scopeB)).toBeUndefined();
    expect(reloadedSummary.peekRememberedLockedSessionSummary(personalSid, personalA)).toBeUndefined();
  });
});
