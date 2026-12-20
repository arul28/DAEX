import { EventEmitter, once } from "node:events";
import type { BrowserWindow, ipcMain, IpcMainInvokeEvent } from "electron";
import { describe, expect, it, vi } from "vitest";
import { IPC } from "../../../shared/ipc";
import type { OpenProjectBinding, RemoteRuntimeConnectionStatus, SearchResultItem } from "../../../shared/types";
import type { SavedRepositoryTabCopy, SavedWindowRepositoryTabs } from "../../../shared/windowRepositoryTabs";
import { registerWindowSearch } from "./windowSearch";

const projects = ["a", "b"].map((id) => ({
  projectId: id, rootPath: `/${id}`, displayName: id, gitOriginUrl: null, lastOpenedAt: 1,
}));
const homePin = { kind: "local", rootPath: "/a", displayName: "a", key: "local:/a" } as const;
const hit: SearchResultItem = {
  kind: "chat", id: "chat:1", title: "", snippet: "", matchRanges: [], laneId: null, laneName: null,
  sessionId: "1", deepLink: "", updatedAt: "", projectRoot: "/b", projectId: "b",
};
const remote = (targetId: string, projectId: string): OpenProjectBinding & { kind: "remote" } => ({
  kind: "remote", key: `remote:${targetId}:${projectId}`, targetId, projectId, runtimeName: targetId,
  rootPath: `/${projectId}`, displayName: projectId,
});

function setup() {
  const handlers = new Map<string, Parameters<typeof ipcMain.handle>[1]>();
  const messages = new EventEmitter();
  const windows: BrowserWindow[] = [];
  const active = new Map<number, SavedRepositoryTabCopy>();
  const strips = new Map<number, SavedWindowRepositoryTabs>();
  const add = () => {
    const id = windows.length + 1;
    const win = {
      id, getTitle: () => String(id),
      webContents: { mainFrame: {}, send: (channel: string, ticket: string) => messages.emit(channel, id, ticket) },
    } as unknown as BrowserWindow;
    windows.push(win);
    return id;
  };
  const event = (id: number) => {
    const sender = windows[id - 1]!.webContents;
    return { sender, senderFrame: sender.mainFrame } as IpcMainInvokeEvent;
  };
  const invoke = (id: number, channel: string, ...args: unknown[]) => handlers.get(channel)!(event(id), ...args);
  const open = vi.fn(async (pin: OpenProjectBinding) => {
    const id = add();
    active.set(id, pin.kind === "local" ? pin : { kind: "remote", binding: pin });
    return id;
  });
  const queryLocal = vi.fn(async () => ({ results: [], totalByKind: {}, nextCursor: null }));
  const focus = vi.fn();
  const { invalidate } = registerWindowSearch({
    handle: (channel, cb) => { handlers.set(channel, cb); },
    windows: () => windows, strip: (id) => strips.get(id), active: (id) => active.get(id) ?? null,
    open, focus, localProjects: () => projects, queryLocal,
    connections: () => ["left", "right", "sleeping"].map((id) => ({
      state: "connected", target: { id, name: id }, projects, cloudResting: id === "sleeping",
    } as unknown as RemoteRuntimeConnectionStatus)),
    refreshProjects: async () => {},
  });
  const origin = add();
  const other = add();
  return { origin, other, handlers, event, messages, invoke, active, strips, open, focus, queryLocal, invalidate };
}

describe("window search IPC", () => {
  it("limits Home to registered index reads and rejects fabricated destinations and subframes", async () => {
    const { origin, invoke, handlers, event, queryLocal, open, strips } = setup();
    const pins = invoke(origin, IPC.appListSearchPins) as OpenProjectBinding[];
    expect(pins.map((pin) => pin.key)).toEqual(["local:/a", "remote:left:a", "remote:right:a"]);
    const args = { query: "x", allProjects: true, callerScope: { chatSessionId: "spoofed" } };
    await invoke(origin, IPC.appQueryLocalSearch, { rootPath: "/unregistered", args });
    await invoke(origin, IPC.appQueryLocalSearch, { rootPath: "/a", args: { ...args, allProjects: false } });
    await invoke(origin, IPC.appQueryLocalSearch, { rootPath: "/a", args });
    expect(queryLocal.mock.calls).toEqual([["a", { query: "x", allProjects: true }]]);
    const subframe = { ...event(origin), senderFrame: {} } as IpcMainInvokeEvent;
    expect(handlers.get(IPC.appListSearchPins)!(subframe)).toEqual([]);
    for (const projectRoot of ["/unregistered", "/a"]) {
      expect(await invoke(origin, IPC.appOpenSearchResult, { pin: homePin, item: { ...hit, projectRoot } })).toBe(false);
    }
    strips.set(origin, { activeId: null, tabs: [
      { id: "saved", displayName: "", copy: { kind: "local", rootPath: "/unregistered" } },
    ] });
    expect(await invoke(origin, IPC.appOpenTabInNewWindow, { windowId: null, tabId: "saved" })).toBe(false);
    expect(open).not.toHaveBeenCalled();
  });

  it("activates only the exact remote copy before delivery and accepts only its once-claimed reply", async () => {
    const { origin, other, invoke, messages, active, strips, open, focus } = setup();
    active.set(origin, { kind: "remote", binding: remote("left", "b") });
    const copy = { kind: "remote", binding: remote("right", "b") } as const;
    strips.set(other, { activeId: null, tabs: [{ id: "repo", displayName: "", copy }] });
    const activation = once(messages, IPC.appActivateProjectTab);
    const pending = invoke(origin, IPC.appOpenSearchResult, { item: hit, pin: remote("right", "a"), query: "needle" });
    const [target, ticket] = await activation;
    expect(target).toBe(other);
    expect(invoke(origin, IPC.appClaimWindowNavigation, ticket)).toBeNull();
    expect(invoke(other, IPC.appClaimWindowNavigation, ticket)).toEqual({ tabId: "repo", waitForBinding: true });
    expect(invoke(other, IPC.appClaimWindowNavigation, ticket)).toBeNull();
    invoke(origin, IPC.appAnswerWindowNavigation, ticket, false);
    active.set(other, copy);
    const result = once(messages, IPC.appOpenSearchResult);
    invoke(other, IPC.appAnswerWindowNavigation, ticket, true);
    const [, next] = await result;
    expect(invoke(other, IPC.appClaimWindowNavigation, next)).toMatchObject({ pin: copy.binding, item: hit, query: "needle" });
    invoke(other, IPC.appAnswerWindowNavigation, next, false);
    expect(await pending).toBe(false);
    expect(open).not.toHaveBeenCalled();
    expect(focus).not.toHaveBeenCalled();
  });

  it("opens the registered hit from Home and expires a later delivery before a delayed listener can claim it", async () => {
    const { origin, invoke, messages, open } = setup();
    const search = () => invoke(origin, IPC.appOpenSearchResult, { pin: homePin, item: hit });
    const sent = once(messages, IPC.appOpenSearchResult);
    const pending = search();
    const [target, ticket] = await sent;
    expect(target).not.toBe(origin);
    expect(invoke(target, IPC.appClaimWindowNavigation, ticket)).toMatchObject({
      pin: { key: "local:/b", rootPath: "/b" }, item: hit,
    });
    invoke(target, IPC.appAnswerWindowNavigation, ticket, true);
    expect(await pending).toBe(true);

    vi.useFakeTimers();
    try {
      const retry = once(messages, IPC.appOpenSearchResult);
      const stale = search();
      const [sameTarget, late] = await retry;
      expect(sameTarget).toBe(target);
      expect(open).toHaveBeenCalledTimes(1);
      vi.runAllTimers();
      expect(await stale).toBe(false);
      expect(invoke(target, IPC.appClaimWindowNavigation, late)).toBeNull();
    } finally {
      vi.useRealTimers();
    }
  });

  it("forces a fresh window and retires buffered requests on reload or supersession", async () => {
    const { origin, other, invoke, messages, active, strips, invalidate } = setup();
    const copy = { kind: "local", rootPath: "/b" } as const;
    active.set(origin, copy);
    const sent = once(messages, IPC.appOpenSearchResult);
    const pending = invoke(origin, IPC.appOpenSearchResult, {
      item: { ...hit, kind: "project", id: "project:b" }, pin: homePin, newWindow: true,
    });
    const [target, ticket] = await sent;
    expect(target).not.toBe(origin);
    expect(active.get(target)).toMatchObject(copy);
    invalidate(target);
    expect(await pending).toBe(false);
    expect(invoke(target, IPC.appClaimWindowNavigation, ticket)).toBeNull();

    // The receiver can be waiting for hydration after a successful claim.
    // Losing the source must cancel that work even without a new delivery.
    active.delete(origin);
    const next = once(messages, IPC.appOpenSearchResult);
    const waiting = invoke(origin, IPC.appOpenSearchResult, { item: hit, pin: homePin });
    const [receiver, claimed] = await next;
    expect(invoke(receiver, IPC.appClaimWindowNavigation, claimed)).toMatchObject({ item: hit });
    const retired = once(messages, IPC.appRetireWindowNavigation);
    invalidate(origin);
    expect(await retired).toEqual([receiver, claimed]);
    invoke(receiver, IPC.appAnswerWindowNavigation, claimed, true);
    expect(await waiting).toBe(false);

    strips.set(other, { activeId: "repo", tabs: [{ id: "repo", displayName: "B", copy }] });
    const focus = () => invoke(origin, IPC.appFocusWindowTab, { windowId: other, tabId: "repo" });
    const activation = once(messages, IPC.appActivateProjectTab);
    const stale = focus();
    const [, first] = await activation;
    const latest = once(messages, IPC.appActivateProjectTab);
    const current = focus();
    const [, second] = await latest;
    expect(await stale).toBe(false);
    expect(invoke(other, IPC.appClaimWindowNavigation, first)).toBeNull();
    expect(invoke(other, IPC.appClaimWindowNavigation, second)).toEqual({ tabId: "repo", waitForBinding: false });
    invoke(other, IPC.appAnswerWindowNavigation, first, false);
    invoke(other, IPC.appAnswerWindowNavigation, second, true);
    expect(await current).toBe(true);
  });
});
