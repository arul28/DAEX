import {
  isGravityUrl,
  type CloudSponsoredAd,
  type CloudSponsoredAdAnswer,
  type CloudSponsoredAdRequest,
  type CloudSponsoredFormat,
  type CloudSponsoredMessage,
  type CloudSponsoredSurface,
} from "../../../../shared/adeCloud";
import { isWebClientMode } from "../../../lib/webClientMode";
import { registerAccountOwnedCache } from "../../../state/accountOwnedCaches";
import { preloadGravityRenderer } from "./SponsoredGravityCard";
import { sponsoredDevice } from "./sponsoredTurn";

/**
 * Synchronous ready-card cache + quiet background pre-fetcher for sponsored
 * cards so opening a finished chat paints on Frame 1 (0 ms wait) instead of
 * waiting on a live Gravity round trip.
 *
 * Security / viewability invariant:
 * - Background pre-fetch (`phase: "prefetch"`) writes ZERO ad-price proofs,
 *   never resets a DAEX Free Models meter, never delivers the notice, and
 *   never marks `shown_by` on the server.
 * - Gravity's `impUrl`, `ev=measured`, and `ev=viewable` fire ONLY when the
 *   card is actually painted and 50% visible on screen (`useSponsoredView` /
 *   `GravityAdOnce`), and the visible reply-end ask confirms the proof &
 *   `markTurnShown` on the server once on screen.
 */

export type ReadySponsoredCard = {
  turnId: string;
  format: CloudSponsoredFormat;
  ad: CloudSponsoredAd;
  cachedAt: number;
};

const READY_CACHE_LIMIT = 80;
const READY_CACHE_TTL_MS = 23 * 60 * 60_000;

const readyAds = new Map<string, ReadySponsoredCard>();
/** Chat-level ready fallback for unread cloud chats warmed before their transcript (`turnId`) was opened. */
const readyByChat = new Map<string, ReadySponsoredCard>();
const prefetchInFlight = new Map<string, Promise<CloudSponsoredAd | null>>();
const cacheWarmAttempted = new Set<string>();

registerAccountOwnedCache("sponsored: ready ad cache", () => {
  readyAds.clear();
  readyByChat.clear();
  prefetchInFlight.clear();
  cacheWarmAttempted.clear();
  activeChatContext = EMPTY_ACTIVE_CONTEXT;
});

/** The Gravity surface for this window: `"web"` in the browser client, else `"desktop"`. */
export function sponsoredSurface(): CloudSponsoredSurface {
  return isWebClientMode() ? "web" : "desktop";
}

/** Stores a ready ad synchronously so opening its turn draws on frame 1. */
export function rememberReadyAd(
  turnKey: string,
  entry: Omit<ReadySponsoredCard, "cachedAt">,
  now = Date.now(),
  chatId?: string | null,
): void {
  if (!isGravityUrl(entry.ad.clickUrl)) return;
  readyAds.delete(turnKey);
  readyAds.set(turnKey, { ...entry, cachedAt: now });
  if (readyAds.size > READY_CACHE_LIMIT) readyAds.delete(readyAds.keys().next().value as string);
  if (chatId) readyByChat.delete(chatId);
  if (entry.format !== "inline") preloadGravityRenderer();
}

/** Reads a non-expired ready ad synchronously during render/state init (0 ms). */
export function getReadyAd(
  turnKey: string | null,
  format?: CloudSponsoredFormat,
  now = Date.now(),
  chatId?: string | null,
): ReadySponsoredCard | null {
  if (turnKey) {
    const hit = readyAds.get(turnKey);
    if (hit) {
      if (now - hit.cachedAt > READY_CACHE_TTL_MS) readyAds.delete(turnKey);
      else if (!format || hit.format === format) return hit;
    }
  }
  if (chatId) {
    const chatHit = readyByChat.get(chatId);
    if (chatHit) {
      if (now - chatHit.cachedAt > READY_CACHE_TTL_MS) readyByChat.delete(chatId);
      else if (!format || chatHit.format === format) return chatHit;
    }
  }
  return null;
}

/** Drops a cached ready ad (e.g., if another device already showed it or user hid it). */
export function forgetReadyAd(turnKey: string, chatId?: string | null): void {
  readyAds.delete(turnKey);
  if (chatId) readyByChat.delete(chatId);
}

/**
 * Quiet background pre-warm for a finished unread cloud chat whose transcript
 * (`turnId`) hasn't been opened yet (e.g., noticed via `activityStore`). Reuses
 * any unshown D1 card for `chatId` first; otherwise fetches once under
 * `prefetch:latest` (zero proofs/meters/notices) so opening paints at 0 ms.
 */
export function prefetchLatestChatAd(input: {
  instanceId: string;
  chatId: string;
  format: CloudSponsoredFormat;
  messages: CloudSponsoredMessage[];
}): Promise<CloudSponsoredAd | null> {
  if (getReadyAd(null, input.format, undefined, input.chatId)) return Promise.resolve(readyByChat.get(input.chatId)?.ad ?? null);
  const flightKey = `latest:${input.chatId}`;
  const running = prefetchInFlight.get(flightKey);
  if (running) return running;
  const askAd = window.ade?.cloud?.sponsoredAd;
  if (!askAd || !input.messages.length) return Promise.resolve(null);
  if (input.format !== "inline") preloadGravityRenderer();
  const promise = askAd({
    instanceId: input.instanceId,
    chatId: input.chatId,
    turnId: "latest",
    phase: "prefetch",
    messages: input.messages,
    device: sponsoredDevice(),
    format: input.format,
    surface: sponsoredSurface(),
    renderer: "web1",
  })
    .catch((): CloudSponsoredAdAnswer => ({ ad: null, reason: "unavailable" }))
    .then((answer) => {
      if (answer.ad && isGravityUrl(answer.ad.clickUrl)) {
        const now = Date.now();
        if (answer.key) {
          rememberReadyAd(`${input.chatId}:${answer.key}`, { turnId: answer.key, format: input.format, ad: answer.ad }, now, input.chatId);
        } else {
          readyByChat.delete(input.chatId);
          readyByChat.set(input.chatId, { turnId: "latest", format: input.format, ad: answer.ad, cachedAt: now });
          if (readyByChat.size > READY_CACHE_LIMIT) readyByChat.delete(readyByChat.keys().next().value as string);
        }
        return answer.ad;
      }
      return null;
    })
    .finally(() => {
      if (prefetchInFlight.get(flightKey) === promise) prefetchInFlight.delete(flightKey);
    });
  prefetchInFlight.set(flightKey, promise);
  return promise;
}

/**
 * Quiet background pre-fetch when a turn ends (or retry after `send` got no fill).
 * Deduplicated per `turnKey`; never writes a billing proof or marks `shown_by`.
 */
export function prefetchTurnAd(input: {
  turnKey: string;
  instanceId: string | null;
  phoneId?: string | null;
  chatId: string;
  turnId: string;
  messages: CloudSponsoredMessage[];
  format: CloudSponsoredFormat;
  stopped?: boolean;
}): Promise<CloudSponsoredAd | null> {
  const existing = getReadyAd(input.turnKey, input.format);
  if (existing) return Promise.resolve(existing.ad);
  const running = prefetchInFlight.get(input.turnKey);
  if (running) return running;
  const askAd = window.ade?.cloud?.sponsoredAd;
  if (!askAd || !input.messages.length) return Promise.resolve(null);
  if (input.format !== "inline") preloadGravityRenderer();
  const request: CloudSponsoredAdRequest = {
    instanceId: input.instanceId,
    ...(input.phoneId ? { phoneId: input.phoneId } : {}),
    chatId: input.chatId,
    turnId: input.turnId,
    phase: "prefetch",
    ...(input.stopped ? { stopped: true } : {}),
    messages: input.messages,
    device: sponsoredDevice(),
    format: input.format,
    surface: sponsoredSurface(),
    renderer: "web1",
  };
  const promise = askAd(request)
    .catch((): CloudSponsoredAdAnswer => ({ ad: null, reason: "unavailable" }))
    .then((answer) => {
      if (answer.ad && isGravityUrl(answer.ad.clickUrl)) {
        rememberReadyAd(input.turnKey, { turnId: input.turnId, format: input.format, ad: answer.ad });
        return answer.ad;
      }
      return null;
    })
    .finally(() => {
      if (prefetchInFlight.get(input.turnKey) === promise) prefetchInFlight.delete(input.turnKey);
    });
  prefetchInFlight.set(input.turnKey, promise);
  return promise;
}

/**
 * Ultra-cheap cache-only warm-up (`phase: "prefetch", cacheOnly: true`): checks
 * if D1 already holds an unshown card for `(chatId, turnId)` without calling
 * Gravity or sending message text. Useful on sidebar row hover / focus.
 */
export function warmTurnAdFromCache(input: {
  turnKey: string;
  instanceId: string | null;
  phoneId?: string | null;
  chatId: string;
  turnId: string;
  format: CloudSponsoredFormat;
}): void {
  if (getReadyAd(input.turnKey, input.format) || cacheWarmAttempted.has(input.turnKey) || prefetchInFlight.has(input.turnKey)) return;
  const askAd = window.ade?.cloud?.sponsoredAd;
  if (!askAd) return;
  cacheWarmAttempted.add(input.turnKey);
  if (cacheWarmAttempted.size > READY_CACHE_LIMIT * 2) cacheWarmAttempted.delete(cacheWarmAttempted.values().next().value as string);
  if (input.format !== "inline") preloadGravityRenderer();
  void askAd({
    instanceId: input.instanceId,
    ...(input.phoneId ? { phoneId: input.phoneId } : {}),
    chatId: input.chatId,
    turnId: input.turnId,
    phase: "prefetch",
    cacheOnly: true,
    messages: [],
    device: sponsoredDevice(),
    format: input.format,
    surface: sponsoredSurface(),
    renderer: "web1",
  })
    .catch((): CloudSponsoredAdAnswer => ({ ad: null, reason: "unavailable" }))
    .then((answer) => {
      if (answer.ad && isGravityUrl(answer.ad.clickUrl)) {
        rememberReadyAd(input.turnKey, { turnId: input.turnId, format: input.format, ad: answer.ad });
      }
    });
}

/* ---- Active open chat context (shared with bottom-left sidebar card) ---- */

export type ActiveSponsoredChatContext = {
  chatId: string | null;
  instanceId: string | null;
  phoneId: string | null;
  title: string | null;
  messages: CloudSponsoredMessage[];
};

const EMPTY_ACTIVE_CONTEXT: ActiveSponsoredChatContext = {
  chatId: null,
  instanceId: null,
  phoneId: null,
  title: null,
  messages: [],
};

let activeChatContext: ActiveSponsoredChatContext = EMPTY_ACTIVE_CONTEXT;

/** Records the currently visible chat pane so `SponsoredSidebarCard` excludes it and can supply context when owed. */
export function setActiveSponsoredChatContext(next: ActiveSponsoredChatContext): void {
  activeChatContext = next;
}

export function clearActiveSponsoredChatContext(chatId: string | null): void {
  if (chatId == null || activeChatContext.chatId === chatId) activeChatContext = EMPTY_ACTIVE_CONTEXT;
}

export function getActiveSponsoredChatContext(): ActiveSponsoredChatContext {
  return activeChatContext;
}

/* ---- Lightweight perf measurement ring buffer ---- */

export type SponsoredPerfEntry = {
  at: number;
  sessionId: string;
  turnId: string;
  source: "ready_cache" | "live_fetch";
  openToPaintMs: number;
  confirmRttMs?: number;
};

const PERF_BUFFER_MAX = 40;
const perfEntries: SponsoredPerfEntry[] = [];

export function recordSponsoredPerf(entry: SponsoredPerfEntry): void {
  perfEntries.push(entry);
  if (perfEntries.length > PERF_BUFFER_MAX) perfEntries.shift();
  try {
    if (typeof window !== "undefined") {
      (window as unknown as { __ADE_SPONSORED_PERF__?: SponsoredPerfEntry[] }).__ADE_SPONSORED_PERF__ = perfEntries;
    }
    if (typeof performance !== "undefined" && typeof performance.mark === "function") {
      performance.mark(`ade:sponsored:paint:${entry.source}:${Math.round(entry.openToPaintMs)}ms`);
    }
  } catch {
    // Non-fatal telemetry only.
  }
}
