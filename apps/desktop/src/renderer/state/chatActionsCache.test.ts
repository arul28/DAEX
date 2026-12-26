import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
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
    const { accountScope } = await import("./accountScopedStorage");
    const signIn = (next: string) => publishAccountStatus({ signedIn: true, userId: next } as AdeAccountStatus);
    accountScope();
    signIn(userId);
    return { ...cache, signIn };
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
    const goal = first.savedSummaryOf(summary("Keep the tests green"));

    await Promise.all([
      first.writeSavedChatPart("user-a", "chat", "summary", goal, 100),
      second.writeSavedChatPart("user-a", "chat", "proof", [proof("p1"), proof("p2")], 100),
    ]);
    // The second window's read is newer; the first window's late answer still has the deleted proof.
    await second.writeSavedChatPart("user-a", "chat", "proof", [proof("p2")], 300);
    await first.writeSavedChatPart("user-a", "chat", "proof", [proof("p1"), proof("p2")], 200);
    expect((await first.readSavedChatPart("user-a", "chat", "proof"))?.map((item) => item.id)).toEqual(["p2"]);
    expect(await second.readSavedChatPart("user-a", "chat", "summary")).toEqual(goal);

    // An empty live answer deletes the part, and an older read cannot bring it back.
    await second.writeSavedChatPart("user-a", "chat", "summary", null, 400);
    await first.writeSavedChatPart("user-a", "chat", "summary", goal, 350);
    expect(await first.readSavedChatPart("user-a", "chat", "summary")).toBeNull();
  });

  it("keeps the size limit over the records of every window, oldest use first", async () => {
    vi.useFakeTimers({ toFake: ["Date"] });
    try {
      const windows = [await openWindow("user-a"), await openWindow("user-a")];
      const large = Array.from({ length: 50 }, (_, index) => proof(`p${index}`, "x".repeat(400)));
      for (let index = 0; index < 30; index += 1) {
        vi.setSystemTime(1_000 + index);
        await windows[index % 2]!.writeSavedChatPart("user-a", `chat-${index}`, "proof", large, index);
        // A read while the computer is away counts as a use.
        await windows[0]!.readSavedChatPart("user-a", "chat-0", "proof");
      }
      const bytes = [...db.stores.uses!.values()].reduce<number>((sum, use) => sum + (use as { bytes: number }).bytes, 0);
      expect(bytes).toBeGreaterThan(256 * 1024);
      expect(bytes).toBeLessThanOrEqual(512 * 1024);
      expect(await windows[1]!.readSavedChatPart("user-a", "chat-0", "proof")).not.toBeNull();
      expect(await windows[1]!.readSavedChatPart("user-a", "chat-1", "proof")).toBeNull();
      expect(await windows[1]!.readSavedChatPart("user-a", "chat-29", "proof")).not.toBeNull();
      expect(db.stores.parts!.size).toBe(db.stores.uses!.size);
    } finally {
      vi.useRealTimers();
    }
  });

  it("clears everything at an account change and never keeps the last account's late read", async () => {
    const app = await openWindow("user-a");
    await app.writeSavedChatPart("user-a", "chat", "proof", [proof("p1")], 100);
    app.signIn("user-b");
    await app.writeSavedChatPart("user-a", "chat", "summary", app.savedSummaryOf(summary("Old account")), 200);
    expect(await app.readSavedChatPart("user-b", "chat", "proof")).toBeNull();
    expect(db.stores.parts!.size).toBe(0);
  });
});
