import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  noteBootCriticalRead,
  noteChatHistorySettled,
  noteChatHistoryStarted,
  noteLeftWorkSurface,
  noteWorkDraftVisible,
  resetBootPriorityForTests,
  waitForBootPriority,
  whenBootPriorityOpen,
} from "./bootPriority";

function setWindowLocation(pathname: string, search = ""): void {
  Object.defineProperty(globalThis, "window", {
    value: { location: { pathname, search } },
    configurable: true,
    writable: true,
  });
}

describe("webclient bootPriority gate", () => {
  const originalWindow = (globalThis as { window?: unknown }).window;

  beforeEach(() => {
    resetBootPriorityForTests();
  });

  afterEach(() => {
    vi.useRealTimers();
    resetBootPriorityForTests();
    Object.defineProperty(globalThis, "window", {
      value: originalWindow,
      configurable: true,
      writable: true,
    });
  });

  it("releases only queued and future modelCatalog, ai.getStatus, and slashCommands on blank Work draft while keeping background downloads and heavy reads gated", async () => {
    vi.useFakeTimers();
    setWindowLocation("/work", "");
    const endListSessions = noteBootCriticalRead("work.listSessions");

    const queuedStatus = waitForBootPriority("ai.getStatus");
    const queuedCatalog = waitForBootPriority("chat.modelCatalog");
    const queuedSlash = waitForBootPriority("chat.getSlashCommands");
    const queuedPrs = waitForBootPriority("prs.list");
    const queuedGithub = waitForBootPriority("github.getStatus");
    const queuedUsage = waitForBootPriority("usage.getAdeStats");
    const queuedOrigin = waitForBootPriority("git.getOriginRemote");
    const bgOpen = whenBootPriorityOpen();

    expect(queuedStatus).not.toBeNull();
    expect(queuedCatalog).not.toBeNull();
    expect(queuedSlash).not.toBeNull();
    expect(queuedPrs).not.toBeNull();
    expect(queuedGithub).not.toBeNull();
    expect(queuedUsage).not.toBeNull();
    expect(queuedOrigin).not.toBeNull();

    const resolved = new Set<string>();
    void queuedStatus!.then(() => resolved.add("ai.getStatus"));
    void queuedCatalog!.then(() => resolved.add("chat.modelCatalog"));
    void queuedSlash!.then(() => resolved.add("chat.getSlashCommands"));
    void queuedPrs!.then(() => resolved.add("prs.list"));
    void queuedGithub!.then(() => resolved.add("github.getStatus"));
    void queuedUsage!.then(() => resolved.add("usage.getAdeStats"));
    void queuedOrigin!.then(() => resolved.add("git.getOriginRemote"));
    void bgOpen.then(() => resolved.add("whenBootPriorityOpen"));

    noteWorkDraftVisible();
    await Promise.resolve();

    // Queued draft-essential reads released immediately.
    expect(resolved.has("ai.getStatus")).toBe(true);
    expect(resolved.has("chat.modelCatalog")).toBe(true);
    expect(resolved.has("chat.getSlashCommands")).toBe(true);

    // Future draft-essential reads also pass immediately.
    expect(waitForBootPriority("ai.getStatus")).toBeNull();
    expect(waitForBootPriority("chat.modelCatalog")).toBeNull();
    expect(waitForBootPriority("chat.getSlashCommands")).toBeNull();

    // Heavy reads and background chunk downloads stay gated until original NO_CHAT_MS timer.
    expect(resolved.has("prs.list")).toBe(false);
    expect(resolved.has("github.getStatus")).toBe(false);
    expect(resolved.has("usage.getAdeStats")).toBe(false);
    expect(resolved.has("git.getOriginRemote")).toBe(false);
    expect(resolved.has("whenBootPriorityOpen")).toBe(false);
    expect(waitForBootPriority("prs.list")).not.toBeNull();

    // Original NO_CHAT_MS (4 s) after work.listSessions settles opens the remaining gate.
    endListSessions();
    await vi.advanceTimersByTimeAsync(4_050);
    expect(resolved.has("prs.list")).toBe(true);
    expect(resolved.has("github.getStatus")).toBe(true);
    expect(resolved.has("usage.getAdeStats")).toBe(true);
    expect(resolved.has("git.getOriginRemote")).toBe(true);
    expect(resolved.has("whenBootPriorityOpen")).toBe(true);
  });

  it("keeps chat-first priority on non-deliberate calls once history starts, but allows deliberate +New to release only the three draft reads", async () => {
    setWindowLocation("/work", "?sessionId=chat-existing-1");
    const deferredStatus = waitForBootPriority("ai.getStatus");
    const deferredCatalog = waitForBootPriority("chat.modelCatalog");
    const deferredSlash = waitForBootPriority("chat.getSlashCommands");
    const deferredPrs = waitForBootPriority("prs.list");
    const bgOpen = whenBootPriorityOpen();

    const resolved = new Set<string>();
    void deferredStatus!.then(() => resolved.add("ai.getStatus"));
    void deferredCatalog!.then(() => resolved.add("chat.modelCatalog"));
    void deferredSlash!.then(() => resolved.add("chat.getSlashCommands"));
    void deferredPrs!.then(() => resolved.add("prs.list"));
    void bgOpen.then(() => resolved.add("whenBootPriorityOpen"));

    noteChatHistoryStarted();
    // Non-deliberate (transient) draft visibility must not preempt pending chat history.
    noteWorkDraftVisible();
    await Promise.resolve();
    expect(resolved.size).toBe(0);

    // Explicit + New during a pending slow history read releases only the three draft reads.
    noteWorkDraftVisible({ deliberate: true });
    await Promise.resolve();
    expect(resolved.has("ai.getStatus")).toBe(true);
    expect(resolved.has("chat.modelCatalog")).toBe(true);
    expect(resolved.has("chat.getSlashCommands")).toBe(true);
    expect(waitForBootPriority("chat.modelCatalog")).toBeNull();
    expect(resolved.has("prs.list")).toBe(false);
    expect(resolved.has("whenBootPriorityOpen")).toBe(false);

    // Full gate opens once chat history settles.
    noteChatHistorySettled();
    await Promise.all([deferredPrs, bgOpen]);
    expect(resolved.has("prs.list")).toBe(true);
    expect(resolved.has("whenBootPriorityOpen")).toBe(true);
  });

  it("does not defer reads on non-Work routes and opens the full gate when leaving Work even after partial draft release", async () => {
    setWindowLocation("/", "");
    expect(waitForBootPriority("ai.getStatus")).toBeNull();
    expect(waitForBootPriority("prs.list")).toBeNull();

    // Partial release on /work, then navigate to /bots and call waitForBootPriority("ai.getStatus"):
    // `!opensOnChat()` must run before the `draftReadsOpen` shortcut so heavy waiters unblock.
    resetBootPriorityForTests();
    setWindowLocation("/work", "");
    const deferredStatus = waitForBootPriority("ai.getStatus");
    const deferredPrs = waitForBootPriority("prs.list");
    const bgOpen = whenBootPriorityOpen();

    const resolved = new Set<string>();
    void deferredStatus!.then(() => resolved.add("ai.getStatus"));
    void deferredPrs!.then(() => resolved.add("prs.list"));
    void bgOpen.then(() => resolved.add("whenBootPriorityOpen"));

    noteWorkDraftVisible();
    await Promise.resolve();
    expect(resolved.has("ai.getStatus")).toBe(true);
    expect(resolved.has("prs.list")).toBe(false);
    expect(resolved.has("whenBootPriorityOpen")).toBe(false);

    setWindowLocation("/bots", "");
    expect(waitForBootPriority("ai.getStatus")).toBeNull();
    await Promise.resolve();
    expect(resolved.has("prs.list")).toBe(true);
    expect(resolved.has("whenBootPriorityOpen")).toBe(true);

    // Leaving Work (with or without partial draft release, e.g. from Board/Focus Grid)
    // opens already-queued waiters via noteLeftWorkSurface() even when the destination
    // route makes zero deferred calls — while Work->Work / chat / tab transitions keep
    // the gate closed.
    resetBootPriorityForTests();
    setWindowLocation("/work", "");
    const ai3 = waitForBootPriority("ai.getStatus");
    const prs3 = waitForBootPriority("prs.list");
    const github3 = waitForBootPriority("github.getStatus");
    const bg3 = whenBootPriorityOpen();
    const resolved3 = new Set<string>();
    void ai3!.then(() => resolved3.add("ai.getStatus"));
    void prs3!.then(() => resolved3.add("prs.list"));
    void github3!.then(() => resolved3.add("github.getStatus"));
    void bg3.then(() => resolved3.add("whenBootPriorityOpen"));

    for (const [pathname, search] of [
      ["/work", ""],
      ["/work", "?sessionId=chat-existing-1"],
      ["/work/sub", ""],
      ["/open", "?type=chat"],
      ["/open", "?type=session"],
    ] as const) {
      setWindowLocation(pathname, search);
      noteLeftWorkSurface();
      await Promise.resolve();
      expect(resolved3.size).toBe(0);
    }

    // Leaving to /files with ZERO new waitForBootPriority() calls unblocks every queued waiter.
    setWindowLocation("/files", "");
    noteLeftWorkSurface();
    await Promise.resolve();
    expect(resolved3.has("ai.getStatus")).toBe(true);
    expect(resolved3.has("prs.list")).toBe(true);
    expect(resolved3.has("github.getStatus")).toBe(true);
    expect(resolved3.has("whenBootPriorityOpen")).toBe(true);
  });

  it("rejects stale no-chat idle callback once history starts or settles before it runs, observes two paint frames, and preserves the 12s hard cap", async () => {
    vi.useFakeTimers();
    const originalRaf = (globalThis as { requestAnimationFrame?: unknown }).requestAnimationFrame;
    const rafQueue: Array<() => void> = [];
    const idleQueue: Array<() => void> = [];
    Object.defineProperty(globalThis, "requestAnimationFrame", {
      value: (cb: () => void) => {
        rafQueue.push(cb);
        return rafQueue.length;
      },
      configurable: true,
      writable: true,
    });
    Object.defineProperty(globalThis, "window", {
      value: {
        location: { pathname: "/work", search: "" },
        requestIdleCallback: (cb: () => void) => {
          idleQueue.push(cb);
          return idleQueue.length;
        },
      },
      configurable: true,
      writable: true,
    });

    try {
      const endListSessions = noteBootCriticalRead("work.listSessions");
      const deferredPrs = waitForBootPriority("prs.list");
      const bgOpen = whenBootPriorityOpen();
      const resolved = new Set<string>();
      void deferredPrs!.then(() => resolved.add("prs.list"));
      void bgOpen.then(() => resolved.add("whenBootPriorityOpen"));

      // No-chat timeout fires at 4 s and advances through its two rAF frames to queue its idle callback.
      endListSessions();
      await vi.advanceTimersByTimeAsync(4_000);
      expect(rafQueue.length).toBe(1);
      rafQueue.shift()!();
      expect(rafQueue.length).toBe(1);
      rafQueue.shift()!();
      expect(idleQueue.length).toBe(1);
      const staleNoChatIdle = idleQueue.shift()!;

      // History starts AND settles BEFORE the stale no-chat idle callback executes.
      noteChatHistoryStarted();
      noteChatHistorySettled();
      expect(rafQueue.length).toBe(1);

      // Running the stale no-chat idle callback MUST NOT bypass history's two-frame paint sequence.
      staleNoChatIdle();
      await Promise.resolve();
      expect(resolved.has("prs.list")).toBe(false);
      expect(resolved.has("whenBootPriorityOpen")).toBe(false);

      // Frame 1 of history paint: still closed.
      rafQueue.shift()!();
      await Promise.resolve();
      expect(resolved.size).toBe(0);
      expect(rafQueue.length).toBe(1);

      // Frame 2 of history paint queues history's idle callback: still closed until idle fires.
      rafQueue.shift()!();
      await Promise.resolve();
      expect(resolved.size).toBe(0);
      expect(idleQueue.length).toBe(1);

      // History's own idle callback opens the gate.
      idleQueue.shift()!();
      await Promise.resolve();
      expect(resolved.has("prs.list")).toBe(true);
      expect(resolved.has("whenBootPriorityOpen")).toBe(true);

      // Hard cap (12 s) still opens the gate if history starts and never settles.
      resetBootPriorityForTests();
      rafQueue.length = 0;
      idleQueue.length = 0;
      const endList2 = noteBootCriticalRead("work.listSessions");
      const prs2 = waitForBootPriority("prs.list");
      const bg2 = whenBootPriorityOpen();
      const resolved2 = new Set<string>();
      void prs2!.then(() => resolved2.add("prs.list"));
      void bg2.then(() => resolved2.add("whenBootPriorityOpen"));

      endList2();
      await vi.advanceTimersByTimeAsync(4_000);
      rafQueue.shift()!();
      rafQueue.shift()!();
      noteChatHistoryStarted();
      while (idleQueue.length) idleQueue.shift()!();
      await Promise.resolve();
      expect(resolved2.size).toBe(0);

      await vi.advanceTimersByTimeAsync(8_050);
      expect(resolved2.has("prs.list")).toBe(true);
      expect(resolved2.has("whenBootPriorityOpen")).toBe(true);
    } finally {
      Object.defineProperty(globalThis, "requestAnimationFrame", {
        value: originalRaf,
        configurable: true,
        writable: true,
      });
    }
  });
});
