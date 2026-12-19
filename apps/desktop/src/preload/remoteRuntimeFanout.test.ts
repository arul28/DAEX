import { afterEach, describe, expect, it, vi } from "vitest";
import type { WebContents } from "electron";
import {
  createRemoteRuntimeFanout,
  dispatchRemoteRuntimeFanouts,
  hasRemoteRuntimeFanoutSubscribers,
} from "./remoteRuntimeFanout";
import {
  normalizeChatEventSubscriptions,
  resetChatEventSubscriptionsForTests,
  setChatEventSubscriptionsForSender,
  shouldSendChatEventToWebContents,
} from "../main/services/ipc/chatEventSubscriptions";
import {
  doesChatEventMutateSummaryCache,
  isChatLifecycleEdgeEvent,
  shouldFlushChatEventImmediately,
} from "../shared/chatEventFilter";

describe("createRemoteRuntimeFanout", () => {
  it("delivers the wrapped event to every subscriber and reports the match", () => {
    const fanout = createRemoteRuntimeFanout<{ id: string }>({
      eventType: "lane_port_event",
      label: "lane port",
    });
    const first = vi.fn();
    const second = vi.fn();
    fanout.subscribe(first);
    fanout.subscribe(second);

    expect(fanout.dispatch({ type: "lane_port_event", event: { id: "a" } })).toBe(true);
    expect(fanout.dispatch({ type: "lane_env_event", event: { id: "b" } })).toBe(false);

    expect(first).toHaveBeenCalledWith({ id: "a" });
    expect(second).toHaveBeenCalledWith({ id: "a" });
    expect(first).toHaveBeenCalledTimes(1);
  });

  it("tracks subscriber liveness so the event pump can stand down", () => {
    const fanout = createRemoteRuntimeFanout<unknown>({ eventType: "pr_event", label: "PR" });
    expect(fanout.hasSubscribers).toBe(false);
    expect(hasRemoteRuntimeFanoutSubscribers([fanout])).toBe(false);

    const unsubscribe = fanout.subscribe(vi.fn());
    expect(fanout.hasSubscribers).toBe(true);
    expect(hasRemoteRuntimeFanoutSubscribers([fanout])).toBe(true);

    unsubscribe();
    expect(fanout.hasSubscribers).toBe(false);
    expect(hasRemoteRuntimeFanoutSubscribers([fanout])).toBe(false);
  });

  it("runs the pump hook on every subscribe", () => {
    const onSubscribe = vi.fn();
    const fanout = createRemoteRuntimeFanout<unknown>({
      eventType: "usage",
      label: "usage",
      onSubscribe,
    });
    fanout.subscribe(vi.fn());
    fanout.subscribe(vi.fn());
    expect(onSubscribe).toHaveBeenCalledTimes(2);
  });

  it("invalidates caches on a matched event even with nobody listening", () => {
    // The cache belongs to the domain, not the subscriber: a read taken after
    // an unwatched event must not serve state that event already superseded.
    const invalidate = vi.fn();
    const fanout = createRemoteRuntimeFanout<unknown>({
      eventType: "file_change",
      label: "file change",
      invalidate,
    });

    fanout.dispatch({ type: "file_change", event: {} });
    expect(invalidate).toHaveBeenCalledTimes(1);

    fanout.dispatch({ type: "pr_event", event: {} });
    expect(invalidate).toHaveBeenCalledTimes(1);
  });

  it("honours a per-event delivery filter without losing the match", () => {
    const seen = vi.fn();
    const fanout = createRemoteRuntimeFanout<{ ptyId: string }>({
      eventType: "pty_data",
      label: "pty data",
      shouldDeliver: (event) => event.ptyId === "watched",
    });
    fanout.subscribe(seen);

    expect(fanout.dispatch({ type: "pty_data", event: { ptyId: "other" } })).toBe(true);
    expect(seen).not.toHaveBeenCalled();
    fanout.dispatch({ type: "pty_data", event: { ptyId: "watched" } });
    expect(seen).toHaveBeenCalledWith({ ptyId: "watched" });
  });

  it("uses a custom extractor for domains that are not `{ type, event }`", () => {
    const seen = vi.fn();
    const fanout = createRemoteRuntimeFanout<{ snapshot: unknown }>({
      eventType: "sync-status",
      label: "sync",
      extract: (payload) => (payload.type === "sync-status" ? (payload as { snapshot: unknown }) : null),
    });
    fanout.subscribe(seen);

    fanout.dispatch({ type: "sync-status", snapshot: { role: "host" } });
    expect(seen).toHaveBeenCalledWith({ type: "sync-status", snapshot: { role: "host" } });
  });

  it("keeps one throwing listener from stopping the rest", () => {
    const consoleError = vi.spyOn(console, "error").mockImplementation(() => {});
    const fanout = createRemoteRuntimeFanout<unknown>({
      eventType: "conflict_event",
      label: "conflict",
    });
    const after = vi.fn();
    fanout.subscribe(() => {
      throw new Error("boom");
    });
    fanout.subscribe(after);

    fanout.dispatch({ type: "conflict_event", event: {} });

    expect(after).toHaveBeenCalledTimes(1);
    expect(consoleError).toHaveBeenCalled();
    consoleError.mockRestore();
  });

  it("offers one payload to every domain rather than stopping at the first match and never double-dispatches multi-hint entries", () => {
    const a = createRemoteRuntimeFanout<unknown>({ eventType: "pr_event", label: "PR" });
    const b = createRemoteRuntimeFanout<unknown>({
      eventType: "pr_event",
      label: "PR mirror",
    });
    const multiHint = createRemoteRuntimeFanout<unknown>({
      eventType: "pr_event",
      label: "PR multi",
      matchTypes: ["pr_event"],
      matchPayloadKey: "sessionId",
      extract: (payload) => (payload.type === "pr_event" ? payload : null),
    });
    const seenA = vi.fn();
    const seenB = vi.fn();
    const seenMulti = vi.fn();
    a.subscribe(seenA);
    b.subscribe(seenB);
    multiHint.subscribe(seenMulti);

    dispatchRemoteRuntimeFanouts([a, b, multiHint], { type: "pr_event", sessionId: "s1", event: {} });

    expect(seenA).toHaveBeenCalledTimes(1);
    expect(seenB).toHaveBeenCalledTimes(1);
    expect(seenMulti).toHaveBeenCalledTimes(1);
  });
});

describe("chatEventSubscriptions IPC filter contract", () => {
  afterEach(() => {
    resetChatEventSubscriptionsForTests();
  });

  it("fails open by default, drops only unsubscribed streaming deltas, and clears on navigation, crash, and destroy", () => {
    const listeners = new Map<string, Array<(...args: unknown[]) => void>>();
    const sender = {
      id: 42,
      on(event: string, listener: (...args: unknown[]) => void) {
        const list = listeners.get(event) ?? [];
        list.push(listener);
        listeners.set(event, list);
        return sender;
      },
      once(event: string, listener: (...args: unknown[]) => void) {
        const list = listeners.get(event) ?? [];
        list.push(listener);
        listeners.set(event, list);
        return sender;
      },
      removeListener(event: string, listener: (...args: unknown[]) => void) {
        const list = listeners.get(event);
        if (list) listeners.set(event, list.filter((fn) => fn !== listener));
        return sender;
      },
    } as unknown as WebContents;
    const emit = (event: string, ...args: unknown[]) => {
      for (const fn of [...(listeners.get(event) ?? [])]) fn(...args);
    };

    const openDelta = { sessionId: "chat-open", timestamp: "2026-12-19T17:00:00Z", event: { type: "text", text: "hi" } };
    const bgDelta = { sessionId: "chat-bg", timestamp: "2026-12-19T17:00:00Z", event: { type: "text", text: "bg" } };
    const bgReasoning = { sessionId: "chat-bg", timestamp: "2026-12-19T17:00:00Z", event: { type: "reasoning", text: "hmm" } };
    const bgDone = { sessionId: "chat-bg", timestamp: "2026-12-19T17:00:00Z", event: { type: "done", status: "completed" } };
    const bgApproval = { sessionId: "chat-bg", timestamp: "2026-12-19T17:00:00Z", event: { type: "approval_request", requestId: "r1" } };
    const bgFutureUnknown = { sessionId: "chat-bg", timestamp: "2026-12-19T17:00:00Z", event: { type: "future_custom_edge" } };

    expect(shouldSendChatEventToWebContents(sender, bgDelta)).toBe(true);

    setChatEventSubscriptionsForSender(
      sender,
      normalizeChatEventSubscriptions({ wildcard: false, sessionIds: ["chat-open"] }),
    );
    expect(shouldSendChatEventToWebContents(sender, openDelta)).toBe(true);
    expect(shouldSendChatEventToWebContents(sender, bgDelta)).toBe(false);
    expect(shouldSendChatEventToWebContents(sender, bgReasoning)).toBe(false);
    expect(shouldSendChatEventToWebContents(sender, bgDone)).toBe(true);
    expect(shouldSendChatEventToWebContents(sender, bgApproval)).toBe(true);
    expect(shouldSendChatEventToWebContents(sender, bgFutureUnknown)).toBe(true);

    // In-place hash navigation must NOT clear filter; main-frame full reload MUST clear filter
    emit("did-start-navigation", {}, "http://localhost/#next", true, true);
    expect(shouldSendChatEventToWebContents(sender, bgDelta)).toBe(false);
    emit("did-start-navigation", {}, "http://localhost/", false, true);
    expect(shouldSendChatEventToWebContents(sender, bgDelta)).toBe(true);

    // Re-scope, then verify render-process-gone clears filter
    setChatEventSubscriptionsForSender(
      sender,
      normalizeChatEventSubscriptions({ wildcard: false, sessionIds: ["chat-open"] }),
    );
    expect(shouldSendChatEventToWebContents(sender, bgDelta)).toBe(false);
    emit("render-process-gone", {});
    expect(shouldSendChatEventToWebContents(sender, bgDelta)).toBe(true);

    // Re-scope, then verify destroyed clears filter
    setChatEventSubscriptionsForSender(
      sender,
      normalizeChatEventSubscriptions({ wildcard: false, sessionIds: ["chat-open"] }),
    );
    expect(shouldSendChatEventToWebContents(sender, bgDelta)).toBe(false);
    emit("destroyed");
    expect(shouldSendChatEventToWebContents(sender, bgDelta)).toBe(true);
  });

  it("classifies streaming deltas vs lifecycle edges and summary-cache mutations fail-open", () => {
    expect(isChatLifecycleEdgeEvent({ sessionId: "s1", event: { type: "text", text: "a" } })).toBe(false);
    expect(isChatLifecycleEdgeEvent({ sessionId: "s1", event: { type: "reasoning", text: "a" } })).toBe(false);
    expect(isChatLifecycleEdgeEvent({ sessionId: "s1", event: { type: "user_message", text: "hi" } })).toBe(true);
    expect(isChatLifecycleEdgeEvent({ sessionId: "s1", event: { type: "done" } })).toBe(true);
    expect(isChatLifecycleEdgeEvent({ sessionId: "s1", event: { type: "error", message: "boom" } })).toBe(true);
    expect(isChatLifecycleEdgeEvent({ sessionId: "s1", event: { type: "status", status: "running" } })).toBe(true);
    expect(isChatLifecycleEdgeEvent({ sessionId: "s1", event: { type: "pending_input_resolved" } })).toBe(true);
    expect(isChatLifecycleEdgeEvent({ sessionId: "s1", event: { type: "brand_new_event_type" } })).toBe(true);

    expect(doesChatEventMutateSummaryCache({ sessionId: "s1", event: { type: "text", text: "tok" } })).toBe(false);
    expect(doesChatEventMutateSummaryCache({ sessionId: "s1", event: { type: "reasoning", text: "tok" } })).toBe(false);
    expect(doesChatEventMutateSummaryCache({ sessionId: "s1", event: { type: "done" } })).toBe(true);
    expect(doesChatEventMutateSummaryCache({ sessionId: "s1", event: { type: "user_message", text: "hi" } })).toBe(true);
    expect(doesChatEventMutateSummaryCache({ sessionId: "s1", event: { type: "approval_request" } })).toBe(true);

    expect(shouldFlushChatEventImmediately({ sessionId: "s1", event: { type: "text", text: "tok" } })).toBe(false);
    expect(shouldFlushChatEventImmediately({ sessionId: "s1", event: { type: "user_message", text: "hi" } })).toBe(true);
    expect(shouldFlushChatEventImmediately({ sessionId: "s1", event: { type: "done" } })).toBe(true);
  });
});
