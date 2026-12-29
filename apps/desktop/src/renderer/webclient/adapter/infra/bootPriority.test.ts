import { afterEach, beforeEach, describe, expect, it } from "vitest";
import {
  noteChatHistorySettled,
  noteChatHistoryStarted,
  noteWorkDraftVisible,
  resetBootPriorityForTests,
  waitForBootPriority,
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
    resetBootPriorityForTests();
    Object.defineProperty(globalThis, "window", {
      value: originalWindow,
      configurable: true,
      writable: true,
    });
  });

  it("opens immediately when Work settles onto New Thread draft so models and status do not wait NO_CHAT_MS", async () => {
    setWindowLocation("/work", "");
    const deferredStatus = waitForBootPriority("ai.getStatus");
    const deferredCatalog = waitForBootPriority("chat.modelCatalog");
    expect(deferredStatus).not.toBeNull();
    expect(deferredCatalog).not.toBeNull();

    let statusResolved = false;
    let catalogResolved = false;
    void deferredStatus!.then(() => { statusResolved = true; });
    void deferredCatalog!.then(() => { catalogResolved = true; });

    noteWorkDraftVisible();
    await Promise.resolve();

    expect(statusResolved).toBe(true);
    expect(catalogResolved).toBe(true);
    expect(waitForBootPriority("chat.getSlashCommands")).toBeNull();
  });

  it("keeps chat-first priority when an existing or deep-linked chat already started loading its history", async () => {
    setWindowLocation("/work", "?sessionId=chat-existing-1");
    const deferredStatus = waitForBootPriority("ai.getStatus");
    expect(deferredStatus).not.toBeNull();

    let statusResolved = false;
    void deferredStatus!.then(() => { statusResolved = true; });

    noteChatHistoryStarted();
    noteWorkDraftVisible();
    await Promise.resolve();
    expect(statusResolved).toBe(false);

    noteChatHistorySettled();
    await deferredStatus;
    expect(statusResolved).toBe(true);
  });

  it("does not defer reads on non-Work routes and opens immediately if the user navigates away from Work", async () => {
    setWindowLocation("/", "");
    expect(waitForBootPriority("ai.getStatus")).toBeNull();

    resetBootPriorityForTests();
    setWindowLocation("/work", "");
    const deferredStatus = waitForBootPriority("ai.getStatus");
    expect(deferredStatus).not.toBeNull();

    let resolved = false;
    void deferredStatus!.then(() => { resolved = true; });

    setWindowLocation("/chats", "");
    expect(waitForBootPriority("chat.modelCatalog")).toBeNull();
    await Promise.resolve();
    expect(resolved).toBe(true);
  });
});
