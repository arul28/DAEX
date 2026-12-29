import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  noteBootCriticalRead,
  noteChatHistorySettled,
  noteChatHistoryStarted,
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

  it("does not defer reads on non-Work routes and opens the full gate if the user navigates away from Work", async () => {
    setWindowLocation("/", "");
    expect(waitForBootPriority("ai.getStatus")).toBeNull();
    expect(waitForBootPriority("prs.list")).toBeNull();

    resetBootPriorityForTests();
    setWindowLocation("/work", "");
    const deferredStatus = waitForBootPriority("ai.getStatus");
    const deferredPrs = waitForBootPriority("prs.list");
    const bgOpen = whenBootPriorityOpen();

    const resolved = new Set<string>();
    void deferredStatus!.then(() => resolved.add("ai.getStatus"));
    void deferredPrs!.then(() => resolved.add("prs.list"));
    void bgOpen.then(() => resolved.add("whenBootPriorityOpen"));

    setWindowLocation("/chats", "");
    expect(waitForBootPriority("chat.modelCatalog")).toBeNull();
    await Promise.resolve();
    expect(resolved.has("ai.getStatus")).toBe(true);
    expect(resolved.has("prs.list")).toBe(true);
    expect(resolved.has("whenBootPriorityOpen")).toBe(true);
  });
});
