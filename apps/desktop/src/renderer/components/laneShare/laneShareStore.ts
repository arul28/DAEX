import { useEffect, useMemo } from "react";
import { create } from "zustand";
import type { OpenProjectBinding } from "../../../shared/types";
import type { LaneShareCliTyping } from "../../../shared/laneShareRights";
import type { LaneShareGivenEntry, LaneShareGiverRequestView } from "../../../shared/types/laneShare";
import { useAppStore, useRootAppStore } from "../../state/appStore";
import { laneShareProblem, type LaneShareProblem } from "./laneShareModel";
import { logRendererDebugEvent } from "../../lib/debugLog";
import { requirePin } from "../../lib/requirePin";
import { useTabCopyPin } from "../../state/repositoryScope";

/**
 * The owner's share list, read once per machine runtime and kept fresh from
 * that runtime's `lane_share_event` stream. Lane marks, the lane menu, the
 * share sheet and the chat's share line all read this one cache, so a lane
 * with no share costs no extra call.
 *
 * The cache key is the pin's key, or the tab's binding key for unpinned
 * calls. A pin is the lane's machine; null is the machine the tab is bound to.
 * An unpinned call goes to the ACTIVE tab's machine, so an unpinned list
 * loads only while its tab is the active one (a parked tab waits).
 */

export type LaneShareListEntry = {
  status: "loading" | "ready" | "error";
  shares: LaneShareGivenEntry[];
  problem: LaneShareProblem | null;
  /** Whether that machine lets a guest type into a CLI. Null: not read yet, or an older host (read as available). */
  cliTyping: LaneShareCliTyping | null;
};

/** What the sheet host opens. */
export type LaneShareSheetRequest = {
  /** The opener's list key (`useLaneShareList().key`): the sheet reads the same cache. */
  listKey: string | null;
  laneId: string;
  laneName: string;
  pin: OpenProjectBinding | null;
  /** Shown when the lane's machine is not the tab's. */
  machineName: string | null;
  /** Open on this guest; omitted opens the invite form. */
  grantId?: string | null;
  /** Whether the lane is the main checkout (preserved for foreign-machine lanes not in this tab's `s.lanes`). */
  isPrimary?: boolean;
  /** Where the panel opens from (a menu item's or a toast's position). Omitted: the top middle of the window. */
  anchor?: { x: number; y: number } | null;
};

/** Open join, more-access and wake requests of one machine's lanes (`lane_share.listRequests`). */
export type LaneShareRequestsEntry = {
  status: "loading" | "ready" | "error";
  requests: LaneShareGiverRequestView[];
};

type LaneShareStoreState = {
  lists: Record<string, LaneShareListEntry>;
  sheet: LaneShareSheetRequest | null;
  /**
   * Grants closed on their machine whose directory revoke failed this
   * session: "removed here, the directory will follow". A second revoke
   * finishes it.
   */
  revokePending: Record<string, true>;
  /** Requests per list key (the same machine as the share list). */
  requests: Record<string, LaneShareRequestsEntry>;
  /** Shares removed in this window and waiting out their Undo: hidden from every list. */
  removing: Record<string, true>;
};

export const useLaneShareStore = create<LaneShareStoreState>(() => ({ lists: {}, sheet: null, revokePending: {}, requests: {}, removing: {} }));

const EMPTY: LaneShareGivenEntry[] = [];
const inFlight = new Map<string, Promise<void>>();
const retained = new Map<string, { count: number; release: () => void }>();
const reloadTimers = new Map<string, { timer: ReturnType<typeof setTimeout>; dueAt: number }>();
/** A share changed: read soon, so a burst of events costs one read. */
const CHANGE_RELOAD_MS = 400;
/**
 * A guest device came or went: the list is read for its "here now" count
 * only, so presence waits longer and a guest that reconnects in a loop costs
 * one directory read per window, not one per event.
 */
const PRESENCE_RELOAD_MS = 5_000;

/** The cache key for a pin; null when there is no machine to ask (no pin, no bound tab). */
export function laneShareListKey(pin: OpenProjectBinding | null | undefined, boundKey: string | null | undefined): string | null {
  return pin?.key ?? boundKey ?? null;
}

function setEntry(key: string, entry: LaneShareListEntry): void {
  useLaneShareStore.setState((state) => ({ lists: { ...state.lists, [key]: entry } }));
}

type LaneSharesLoadedListener = (key: string, pin: OpenProjectBinding | null, shares: readonly LaneShareGivenEntry[]) => void;
const loadedListeners = new Set<LaneSharesLoadedListener>();

/** Runs after each good read of a list (the agent share notice). Returns its removal. */
export function onLaneSharesLoaded(listener: LaneSharesLoadedListener): () => void {
  loadedListeners.add(listener);
  return () => {
    loadedListeners.delete(listener);
  };
}

/** Reads the list again. Concurrent calls for one key share one request. */
export function loadLaneShares(key: string, pin: OpenProjectBinding | null): Promise<void> {
  const running = inFlight.get(key);
  if (running) return running;
  const previous = useLaneShareStore.getState().lists[key];
  if (!previous) setEntry(key, { status: "loading", shares: EMPTY, problem: null, cliTyping: null });
  const request = (async () => {
    try {
      const result = await window.ade.laneShare.list({}, requirePin(pin, "No computer with this lane is online."));
      const shares = Array.isArray(result?.shares) ? result.shares : EMPTY;
      setEntry(key, {
        status: "ready",
        shares,
        problem: null,
        cliTyping: result?.cliTyping ?? null,
      });
      for (const listener of loadedListeners) {
        try {
          listener(key, pin, shares);
        } catch (error) {
          logRendererDebugEvent("lane_share.list_listener_failed", { error: error instanceof Error ? error.message : String(error) });
        }
      }
    } catch (error) {
      setEntry(key, { status: "error", shares: previous?.shares ?? EMPTY, problem: laneShareProblem(error, { pin }), cliTyping: previous?.cliTyping ?? null });
    } finally {
      inFlight.delete(key);
    }
  })();
  inFlight.set(key, request);
  return request;
}

/** A reload after an event; an earlier one already scheduled covers it. */
function scheduleReload(key: string, pin: OpenProjectBinding | null, delayMs: number): void {
  const dueAt = Date.now() + delayMs;
  const pending = reloadTimers.get(key);
  if (pending && pending.dueAt <= dueAt) return;
  if (pending) clearTimeout(pending.timer);
  reloadTimers.set(key, {
    dueAt,
    timer: setTimeout(() => {
      reloadTimers.delete(key);
      void loadLaneShares(key, pin);
    }, delayMs),
  });
}

/**
 * Keeps one key's list loaded and listening while something shows it. The
 * first holder loads it and subscribes to that runtime's events; the last
 * release unsubscribes (the data stays for the next holder).
 */
function retainLaneShares(key: string, pin: OpenProjectBinding | null): () => void {
  const existing = retained.get(key);
  if (existing) {
    existing.count += 1;
  } else {
    // No machine online: no feed; the list says so on its next read.
    let unsubscribe: (() => void) | null = null;
    try {
      unsubscribe = !pin ? null : window.ade?.laneShare?.onEvent((event) => {
        if (event.type === "lane_share_changed") scheduleReload(key, pin, CHANGE_RELOAD_MS);
        else if (event.type === "lane_share_presence_changed") scheduleReload(key, pin, PRESENCE_RELOAD_MS);
        else if (event.type === "lane_share_requests_changed") void loadLaneShareRequests(key, pin, { announce: true });
      }, pin) ?? null;
    } catch (error) {
      // No event stream (an older runtime): the list is read on mount and on actions only.
      logRendererDebugEvent("lane_share.owner_events_unavailable", { error: error instanceof Error ? error.message : String(error) });
      unsubscribe = null;
    }
    retained.set(key, { count: 1, release: () => unsubscribe?.() });
    // Read again on every first holder: the feed can miss a change made while
    // nothing listened or while the lane's computer restarted (a share
    // revoked at the account with that computer off). The cached rows show
    // until the read answers.
    void loadLaneShares(key, pin);
    void loadLaneShareRequests(key, pin, { announce: false });
  }
  return () => {
    const holder = retained.get(key);
    if (!holder) return;
    holder.count -= 1;
    if (holder.count > 0) return;
    retained.delete(key);
    holder.release();
  };
}

/**
 * The share list of the lane's machine. `pin` is the lane's machine, or null
 * for the tab's own. The effect is keyed on the pin's key, never the object.
 * The returned `pin` is the machine the list was read from: a null `pin`
 * becomes the tab's copy, so the sheet and the actions it opens never send an
 * unpinned call (calls need a pin; a null one fails as "no computer online").
 */
export function useLaneShareList(
  lanePin: OpenProjectBinding | null | undefined,
  options: { listKey?: string | null; enabled?: boolean } = {},
): {
  key: string | null;
  entry: LaneShareListEntry | null;
  reload: () => Promise<void>;
  pin: OpenProjectBinding | null;
} {
  const tabPin = useTabCopyPin();
  const pin = lanePin ?? tabPin;
  const boundKey = useAppStore((s) => s.projectBinding?.key ?? null);
  const activeKey = useRootAppStore((s) => s.projectBinding?.key ?? null);
  const key = options.listKey ?? laneShareListKey(pin, boundKey);
  const entry = useLaneShareStore((s) => (key ? s.lists[key] ?? null : null));
  const pinKey = pin?.key ?? null;
  // Unpinned: only while this tab's machine is the one an unpinned call reaches.
  const reachable = options.enabled !== false && Boolean(key) && (pinKey != null || key === activeKey);
  useEffect(() => {
    if (!key || !reachable) return;
    return retainLaneShares(key, pin ?? null);
    // `pin` is read through its key: a rebuilt pin with the same key must not resubscribe.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [key, pinKey, reachable]);
  const reload = useMemo(() => async () => {
    if (key && reachable) await loadLaneShares(key, pin ?? null);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [key, pinKey, reachable]);
  return { key, entry, reload, pin: pin ?? null };
}

/** Reload one list now (after this window changed a share). */
export function reloadLaneShares(key: string | null, pin: OpenProjectBinding | null | undefined): Promise<void> {
  return key ? loadLaneShares(key, pin ?? null) : Promise.resolve();
}

export function markLaneShareRevokePending(grantId: string, pending: boolean): void {
  useLaneShareStore.setState((state) => {
    const next = { ...state.revokePending };
    if (pending) next[grantId] = true;
    else delete next[grantId];
    return { revokePending: next };
  });
}

export function openLaneShareSheet(request: LaneShareSheetRequest): void {
  useLaneShareStore.setState({ sheet: request });
}

export function closeLaneShareSheet(): void {
  useLaneShareStore.setState({ sheet: null });
}

const requestsInFlight = new Map<string, Promise<void>>();
const EMPTY_REQUESTS: LaneShareGiverRequestView[] = [];
type RequestsListener = (key: string, pin: OpenProjectBinding | null, fresh: readonly LaneShareGiverRequestView[]) => void;
const requestListeners = new Set<RequestsListener>();

/** Runs with the requests a read found that this window had not seen (the sticky request toast). */
export function onNewLaneShareRequests(listener: RequestsListener): () => void {
  requestListeners.add(listener);
  return () => {
    requestListeners.delete(listener);
  };
}

/**
 * Reads the machine's open requests. `announce`: requests this window has not
 * seen go to the request toast (an event, not the first read on mount, so a
 * window that opens does not replay old asks as new).
 */
export function loadLaneShareRequests(key: string, pin: OpenProjectBinding | null, options: { announce: boolean }): Promise<void> {
  const running = requestsInFlight.get(key);
  if (running) return running;
  const listRequests = window.ade?.laneShare?.listRequests;
  if (!pin || typeof listRequests !== "function") return Promise.resolve();
  const previous = useLaneShareStore.getState().requests[key];
  const request = (async () => {
    try {
      const result = await listRequests(pin);
      const requests = Array.isArray(result?.requests) ? result.requests : EMPTY_REQUESTS;
      const known = new Set((previous?.requests ?? []).map((entry) => entry.id));
      useLaneShareStore.setState((state) => ({ requests: { ...state.requests, [key]: { status: "ready", requests } } }));
      const fresh = options.announce ? requests.filter((entry) => !known.has(entry.id)) : [];
      if (fresh.length > 0) {
        for (const listener of requestListeners) {
          try {
            listener(key, pin, fresh);
          } catch (error) {
            logRendererDebugEvent("lane_share.requests_listener_failed", { error: error instanceof Error ? error.message : String(error) });
          }
        }
      }
    } catch (error) {
      // An older host has no requests: the popover simply shows none.
      logRendererDebugEvent("lane_share.requests_read_failed", { error: error instanceof Error ? error.message : String(error) });
      useLaneShareStore.setState((state) => ({ requests: { ...state.requests, [key]: { status: "error", requests: previous?.requests ?? EMPTY_REQUESTS } } }));
    } finally {
      requestsInFlight.delete(key);
    }
  })();
  requestsInFlight.set(key, request);
  return request;
}

/**
 * Reads the requests again now: the open Share panel on mount and while it
 * stays open, and after this window answered or changed a share. Never
 * announced: the panel that asks already shows them.
 */
export function reloadLaneShareRequests(key: string | null, pin: OpenProjectBinding | null | undefined): Promise<void> {
  return key ? loadLaneShareRequests(key, pin ?? null, { announce: false }) : Promise.resolve();
}

/** One machine's open requests, read with its share list (`useLaneShareList` loads and listens). */
export function useLaneShareRequests(key: string | null): LaneShareGiverRequestView[] {
  return useLaneShareStore((s) => (key ? s.requests[key]?.requests ?? EMPTY_REQUESTS : EMPTY_REQUESTS));
}

/** Drops an answered request at once; the next read confirms it. */
export function forgetLaneShareRequest(key: string | null, requestId: string): void {
  if (!key) return;
  useLaneShareStore.setState((state) => {
    const entry = state.requests[key];
    if (!entry) return {};
    return { requests: { ...state.requests, [key]: { ...entry, requests: entry.requests.filter((request) => request.id !== requestId) } } };
  });
}

export function markLaneShareRemoving(grantId: string, removing: boolean): void {
  useLaneShareStore.setState((state) => {
    const next = { ...state.removing };
    if (removing) next[grantId] = true;
    else delete next[grantId];
    return { removing: next };
  });
}
