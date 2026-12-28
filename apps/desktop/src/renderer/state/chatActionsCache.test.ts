import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { mergeManagedScheduledWorkSnapshots } from "../../shared/chatScheduledWork";
import type { AdeAccountStatus, AgentChatSessionSummary, ComputerUseArtifactView } from "../../shared/types";

/** An IndexedDB with the two stores of the cache. Its transactions run one at a time, as real readwrite ones do. */
function fakeIndexedDb() {
  const stores: Record<string, Map<string, unknown>> = { parts: new Map(), uses: new Map() };
  let queue: Promise<void> = Promise.resolve();
  const transaction = () => {
    const pending: Array<() => void> = [];
    const tx: { oncomplete?: () => void; objectStore: (name: string) => unknown } = {
      objectStore: (name) => {
        const rows = stores[name]!;
        const request = <T>(work: () => T) => {
          const req: { result?: T; onsuccess?: () => void } = {};
          pending.push(() => { req.result = work(); req.onsuccess?.(); });
          return req;
        };
        return {
          get: (key: string) => request(() => structuredClone(rows.get(key))),
          getAll: () => request(() => [...rows.values()].map((row) => structuredClone(row))),
          getAllKeys: () => request(() => [...rows.keys()]),
          put: (value: { key?: string }, key?: string) => {
            const copy = structuredClone(value);
            return request(() => { rows.set(key ?? copy.key!, copy); });
          },
          delete: (key: string) => request(() => { rows.delete(key); }),
          clear: () => request(() => rows.clear()),
        };
      },
    };
    queue = queue.then(async () => {
      while (pending.length > 0) {
        pending.shift()!();
        await Promise.resolve();
      }
      tx.oncomplete?.();
    });
    return tx;
  };
  const open = () => {
    const req: { result?: unknown; onsuccess?: () => void } = { result: { transaction, close: () => undefined } };
    void Promise.resolve().then(() => req.onsuccess?.());
    return req;
  };
  return { open, stores };
}

const proof = (id: string, title = id) => ({
  id, title, uri: `/proof/${id}.png`, metadata: {}, links: [], description: null, reviewNote: null,
}) as unknown as ComputerUseArtifactView;
const summary = (objective: string) => ({
  sessionId: "chat", codexGoal: { objective, status: "active" },
}) as unknown as AgentChatSessionSummary;

describe("chatActionsCache", () => {
  let db: ReturnType<typeof fakeIndexedDb>;

  /** Each window of the app is its own copy of the modules over the one database. */
  async function openWindow(userId: string) {
    vi.resetModules();
    const { publishAccountStatus } = await import("../lib/account");
    const cache = await import("./chatActionsCache");
    const { accountReadStamp, accountScope } = await import("./accountScopedStorage");
    const signIn = (next: string) => publishAccountStatus({ signedIn: true, userId: next } as AdeAccountStatus);
    accountScope();
    signIn(userId);
    /** What a pane does with a live answer: `atMs` is when its read started. */
    const answered = (sessionId: string, atMs: number, value: ComputerUseArtifactView[] | AgentChatSessionSummary, account = accountReadStamp()) => (
      Array.isArray(value)
        ? cache.saveChatPart(sessionId, "proof", cache.savedProofOf(value), { atMs, account })
        : cache.saveChatPart(sessionId, "summary", cache.savedSummaryOf(value), { atMs, account })
    );
    const proofIds = async (sessionId: string, account = userId) => (
      (await cache.readSavedChatPart(account, sessionId, "proof"))?.map((item) => item.id) ?? null
    );
    return { ...cache, signIn, answered, proofIds, accountReadStamp };
  }

  beforeEach(() => {
    db = fakeIndexedDb();
    vi.stubGlobal("window", {});
    vi.stubGlobal("indexedDB", db);
  });
  afterEach(() => { vi.unstubAllGlobals(); });

  it("keeps two windows from undoing each other's parts, or bringing back an older read", async () => {
    const first = await openWindow("user-a");
    const second = await openWindow("user-a");

    await Promise.all([
      first.answered("chat", 100, summary("Keep the tests green")),
      second.answered("chat", 100, [proof("p1"), proof("p2")]),
    ]);
    // The second window's read is newer; the first window's late answer still has the deleted proof.
    await second.answered("chat", 300, [proof("p2")]);
    await first.answered("chat", 200, [proof("p1"), proof("p2")]);
    expect(await first.proofIds("chat")).toEqual(["p2"]);
    expect((await second.readSavedChatPart("user-a", "chat", "summary"))?.fields.codexGoal?.objective).toBe("Keep the tests green");

    // The first window reads "none", the second one saves a new picture, and
    // the first one reads "none" again: the same answer as before still counts.
    await first.answered("chat", 400, []);
    await second.answered("chat", 500, [proof("p3")]);
    await first.answered("chat", 600, []);
    await second.answered("chat", 550, [proof("p3")]);
    expect(await second.proofIds("chat")).toBeNull();
  });

  it("keeps armed transcript timers visible when the saved inventory is clipped", async () => {
    const cache = await openWindow("user-a");
    const createdAt = "2026-12-28T15:30:00Z";
    const work = Array.from({ length: 80 }, (_, index) => ({
      sessionId: "chat", id: `action:${index}`, kind: "wakeup" as const, status: "scheduled" as const,
      createdAt, nextRunAt: "2026-12-28T16:30:00Z", title: "Wake", prompt: "a".repeat(500),
      durable: true, cancellable: true,
    }));
    const events = work.map((item, index) => ({
      sessionId: item.sessionId, timestamp: createdAt, sequence: index + 1,
      event: { type: "scheduled_work_update" as const, origin: "action" as const, ...item },
    }));
    const value = {
      ...summary("Check the build"), scheduledWork: work,
      scheduledWorkCoverage: { throughSequence: events.length, complete: true, changedAt: Date.parse(createdAt), endedAt: {} },
    };
    await cache.answered("chat", 100, value);
    const saved = (await cache.readSavedChatPart("user-a", "chat", "summary"))!.fields;
    expect(saved.scheduledWork!.length).toBeLessThan(work.length);
    expect(saved.scheduledWork!.length).toBeGreaterThan(0);
    expect(mergeManagedScheduledWorkSnapshots(events, saved.scheduledWork, saved.scheduledWorkCoverage)).toHaveLength(work.length);

    await cache.answered("chat", 200, { ...value, scheduledWork: [{ ...work[0]!, id: "x".repeat(33_000) }] });
    const clipped = (await cache.readSavedChatPart("user-a", "chat", "summary"))!.fields;
    expect(clipped.scheduledWork).toEqual([]);
    expect(mergeManagedScheduledWorkSnapshots(events, clipped.scheduledWork, clipped.scheduledWorkCoverage)).toHaveLength(work.length);

    // A chat with a long cancellation history still keeps the active row
    // and the newest ends when the two together exceed the device budget.
    const endedAt = Object.fromEntries(Array.from({ length: 400 }, (_, i) => [`action:${"z".repeat(75)}${i}`, i]));
    await cache.answered("chat", 300, {
      ...value, scheduledWork: [work[0]!], scheduledWorkCoverage: { ...value.scheduledWorkCoverage, endedAt },
    });
    const full = (await cache.readSavedChatPart("user-a", "chat", "summary"))!.fields;
    expect(full.scheduledWork).toEqual([work[0]]);
    expect(full.scheduledWorkCoverage?.complete).toBe(true);
    const ends = Object.values(full.scheduledWorkCoverage!.endedAt);
    expect(ends).toContain(399);
    expect(ends).not.toContain(0);
  });

  it("keeps cancellation identity across a long saved prompt only for the same timer", async () => {
    const cache = await openWindow("user-a");
    const item = {
      sessionId: "chat", id: "wakeup:chat", kind: "wakeup" as const, status: "scheduled" as const,
      createdAt: "2026-12-28T15:30:00Z", nextRunAt: "2026-12-28T16:30:00Z", title: "Wake",
      prompt: "a".repeat(600) + "1", durable: true, cancellable: true,
    };
    await cache.answered("chat", 100, {
      ...summary("Check the build"), scheduledWork: [item],
      scheduledWorkCoverage: { throughSequence: 1, complete: true, changedAt: Date.parse(item.createdAt), endedAt: {} },
    });
    const saved = (await cache.readSavedChatPart("user-a", "chat", "summary"))!;
    expect(saved.readAtMs).toBe(100);
    const { scheduledWork, scheduledWorkCoverage } = saved.fields;
    expect(scheduledWork![0]!.prompt.length).toBeLessThan(item.prompt.length);
    const paused = (prompt: string) => mergeManagedScheduledWorkSnapshots([{
      sessionId: item.sessionId, timestamp: "2026-12-28T15:31:00Z", sequence: 2,
      event: { ...item, type: "scheduled_work_update", status: "paused", prompt },
    }], scheduledWork, scheduledWorkCoverage)[0];
    expect(paused(item.prompt)).toMatchObject({ status: "paused", createdAt: item.createdAt, cancellable: true });
    expect(paused("a".repeat(600) + "2")?.cancellable).not.toBe(true);
  });

  it("keeps the size limit over the records of every window, oldest use first", async () => {
    vi.useFakeTimers({ toFake: ["Date"] });
    try {
      const windows = [await openWindow("user-a"), await openWindow("user-a")];
      const large = Array.from({ length: 200 }, (_, index) => proof(`p${index}`, "x".repeat(400)));
      for (let index = 0; index < 30; index += 1) {
        vi.setSystemTime(1_000 + index);
        await windows[index % 2]!.answered(`chat-${index}`, index, large);
        // A read while the computer is away counts as a use.
        await windows[0]!.proofIds("chat-0");
      }
      const texts = [...db.stores.parts!.values()] as string[];
      expect(Math.max(...texts.map((text) => text.length))).toBeLessThanOrEqual(32 * 1024);
      const total = texts.reduce((sum, text) => sum + text.length, 0);
      expect(total).toBeGreaterThan(256 * 1024);
      expect(total).toBeLessThanOrEqual(512 * 1024);
      expect(await windows[1]!.proofIds("chat-0")).not.toBeNull();
      expect(await windows[1]!.proofIds("chat-1")).toBeNull();
      expect(await windows[1]!.proofIds("chat-29")).not.toBeNull();
      expect(db.stores.parts!.size).toBe(db.stores.uses!.size);

      // A chat with no proof leaves only a time, and these records count too.
      for (let index = 0; index < 40; index += 1) {
        vi.setSystemTime(2_000 + index);
        await windows[0]!.answered(`${"none".repeat(5_000)}-${index}`, 2_000 + index, []);
      }
      const kept = [...db.stores.uses!.values()] as Array<{ key: string; chars: number }>;
      expect(kept.reduce((sum, use) => sum + use.key.length + use.chars, 0)).toBeLessThanOrEqual(512 * 1024);
    } finally {
      vi.useRealTimers();
    }
  });

  it("deletes only the account that left, also when a window hears of it late", async () => {
    const first = await openWindow("user-a");
    const second = await openWindow("user-a");
    await first.answered("chat", 100, [proof("a1")]);
    const beforeTheChange = first.accountReadStamp();
    first.signIn("user-b");
    await first.answered("chat", 200, [proof("b1")]);
    // Neither the late answer of the last account nor the other window's late news touches the new one.
    await first.answered("chat", 300, [proof("a2")], beforeTheChange);
    second.signIn("user-b");
    expect(await second.proofIds("chat", "user-b")).toEqual(["b1"]);
    expect([...db.stores.parts!.keys()].every((key) => key.startsWith("user-b"))).toBe(true);
  });
});
