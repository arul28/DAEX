import { useEffect } from "react";
import {
  isGravityUrl,
  type CloudSponsoredAd,
  type CloudSponsoredFormat,
  type CloudSponsoredMessage,
  type CloudSponsoredSurface,
} from "../../../../shared/adeCloud";
import { isWebClientMode } from "../../../lib/webClientMode";
import { registerAccountOwnedCache } from "../../../state/accountOwnedCaches";
import { activityStore } from "../../../state/activityStore";
import { adeCloudInstanceIdForMachine, useAdeCloudLaneComputers } from "../../../state/adeCloudLaneIndex";
import { preloadGravityRenderer } from "./SponsoredGravityCard";
import { sponsoredDevice } from "./sponsoredTurn";
import { evictOldest } from "./sponsoredView";
import { useDocumentVisible } from "./useSponsoredViewer";

/**
 * Client-side confirmed-ad cache & server-side D1 pre-warmer so opening a
 * finished cloud chat hits a warm D1 card in ~100 ms (0 ms on re-open on the
 * claiming surface) instead of waiting 3–5 s for a cold Gravity + favicon fetch.
 *
 * Anti-cheese & Gravity compliance guarantees:
 * - Background pre-fetches (`phase: "prefetch"`) warm D1 and preload the
 *   Gravity renderer without painting anything, writing billing proofs,
 *   resetting Free Models meters, delivering notices, or marking `shown_by`.
 * - A card is cached in `readyAds` ONLY after this surface wins the atomic
 *   `markTurnShown` claim on a visible reply-end ask, guaranteeing strictly
 *   one surface per reply across desktop, web, and iPhone with zero duplicate
 *   Gravity impression beacons.
 */

export type ReadySponsoredCard = {
  turnId: string;
  format: CloudSponsoredFormat;
  ad: CloudSponsoredAd;
  cachedAt: number;
};

const READY_CACHE_LIMIT = 80;
const READY_CACHE_TTL_MS = 23 * 60 * 60_000;
const WARMED_LIMIT = 120;

const readyAds = new Map<string, ReadySponsoredCard>();
const warmedTurns = new Set<string>();
const warmedLatestChats = new Set<string>();
const prefetchInFlight = new Map<string, Promise<CloudSponsoredAd | null>>();
let prefetchEpoch = 0;

export type ActiveSponsoredChatContext = {
  chatId: string | null;
  instanceId: string | null;
  phoneId: string | null;
  title: string | null;
  /** Read lazily only when the sidebar card polls, avoiding per-token transcript parsing. */
  getMessages: () => CloudSponsoredMessage[];
};

const EMPTY_ACTIVE_CONTEXT: ActiveSponsoredChatContext = {
  chatId: null,
  instanceId: null,
  phoneId: null,
  title: null,
  getMessages: () => [],
};

let activeChatContext: ActiveSponsoredChatContext = EMPTY_ACTIVE_CONTEXT;

registerAccountOwnedCache("sponsored: ready ad cache", () => {
  prefetchEpoch += 1;
  readyAds.clear();
  warmedTurns.clear();
  warmedLatestChats.clear();
  prefetchInFlight.clear();
  activeChatContext = EMPTY_ACTIVE_CONTEXT;
});

/** The Gravity surface for this window: `"web"` in the browser client, else `"desktop"`. */
export function sponsoredSurface(): CloudSponsoredSurface {
  return isWebClientMode() ? "web" : "desktop";
}

/** Stores a confirmed (`markTurnShown`) ad synchronously so re-opening its turn draws on Frame 1. */
export function rememberReadyAd(
  turnKey: string,
  entry: Omit<ReadySponsoredCard, "cachedAt">,
  now = Date.now(),
): void {
  if (!isGravityUrl(entry.ad.clickUrl)) return;
  readyAds.delete(turnKey);
  readyAds.set(turnKey, { ...entry, cachedAt: now });
  evictOldest(readyAds, READY_CACHE_LIMIT);
  if (entry.format !== "inline") preloadGravityRenderer();
}

/** Reads a non-expired confirmed ad synchronously during render/state init (0 ms). */
export function getReadyAd(
  turnKey: string | null,
  format?: CloudSponsoredFormat,
  now = Date.now(),
): ReadySponsoredCard | null {
  if (!turnKey) return null;
  const hit = readyAds.get(turnKey);
  if (!hit) return null;
  if (now - hit.cachedAt > READY_CACHE_TTL_MS) {
    readyAds.delete(turnKey);
    return null;
  }
  if (format && hit.format !== format) return null;
  return hit;
}

/** Drops a cached confirmed ad (e.g., if user hid it). */
export function forgetReadyAd(turnKey: string): void {
  readyAds.delete(turnKey);
}

/**
 * Quiet background pre-warm for a finished unread cloud chat whose transcript
 * (`turnId`) hasn't been opened yet (e.g., noticed via `activityStore`). Warms
 * D1 under `prefetch:latest` (zero proofs/meters/notices, zero client paint)
 * so opening hits warm D1 and atomically claims `markTurnShown`.
 */
export function prefetchLatestChatAd(input: {
  instanceId: string;
  chatId: string;
  format: CloudSponsoredFormat;
  messages: CloudSponsoredMessage[];
  /** Activity stamp (e.g. `item.updatedAt`) so later unread turns in the same chat still warm cleanly. */
  activityKey?: string;
}): Promise<CloudSponsoredAd | null> {
  const flightKey = `latest:${input.chatId}:${input.format}:${input.activityKey ?? ""}`;
  if (warmedLatestChats.has(flightKey)) return Promise.resolve(null);
  const existing = prefetchInFlight.get(flightKey);
  if (existing) return existing;
  const askAd = window.ade?.cloud?.sponsoredAd;
  if (!askAd || !input.messages.length) return Promise.resolve(null);
  const epoch = prefetchEpoch;
  const promise = askAd({
    instanceId: input.instanceId,
    chatId: input.chatId,
    turnId: "latest",
    phase: "prefetch",
    messages: input.messages,
    device: sponsoredDevice(),
    format: input.format,
    surface: sponsoredSurface(),
    renderer: input.format === "inline" ? undefined : "web1",
  })
    .then((answer) => {
      if (epoch !== prefetchEpoch) return null;
      warmedLatestChats.add(flightKey);
      evictOldest(warmedLatestChats, WARMED_LIMIT);
      if (answer?.ad && isGravityUrl(answer.ad.clickUrl)) {
        if (input.format !== "inline") preloadGravityRenderer();
        return answer.ad;
      }
      return null;
    }, () => null)
    .finally(() => {
      if (epoch === prefetchEpoch && prefetchInFlight.get(flightKey) === promise) {
        prefetchInFlight.delete(flightKey);
      }
    });
  prefetchInFlight.set(flightKey, promise);
  return promise;
}

/**
 * Quiet background pre-fetch when a turn finishes while the user is looking
 * elsewhere (or when the initial `phase: "send"` returned `no_fill_send`).
 * Warms D1 without painting or marking `shown_by`.
 */
export function prefetchTurnAd(input: {
  instanceId: string | null;
  phoneId?: string | null;
  chatId: string;
  turnId: string;
  format: CloudSponsoredFormat;
  messages: CloudSponsoredMessage[];
  stopped?: boolean;
  /** When the turn began (ms): a Cloud iPhone that ended before it backs no card. */
  turnStartedAt?: number;
}): Promise<CloudSponsoredAd | null> {
  const turnKey = `${input.chatId}:${input.turnId}`;
  if (getReadyAd(turnKey, input.format) || warmedTurns.has(turnKey)) return Promise.resolve(null);
  const inFlight = prefetchInFlight.get(turnKey);
  if (inFlight) return inFlight;
  const askAd = window.ade?.cloud?.sponsoredAd;
  if (!askAd || !input.messages.length) return Promise.resolve(null);
  const epoch = prefetchEpoch;
  const promise = askAd({
    instanceId: input.instanceId,
    ...(input.phoneId ? { phoneId: input.phoneId } : {}),
    ...(input.turnStartedAt ? { turnStartedAt: input.turnStartedAt } : {}),
    chatId: input.chatId,
    turnId: input.turnId,
    phase: "prefetch",
    ...(input.stopped ? { stopped: true } : {}),
    messages: input.messages,
    device: sponsoredDevice(),
    format: input.format,
    surface: sponsoredSurface(),
    renderer: input.format === "inline" ? undefined : "web1",
  })
    .then((answer) => {
      if (epoch !== prefetchEpoch) return null;
      warmedTurns.add(turnKey);
      evictOldest(warmedTurns, WARMED_LIMIT);
      if (answer?.ad && isGravityUrl(answer.ad.clickUrl)) {
        if (input.format !== "inline") preloadGravityRenderer();
        return answer.ad;
      }
      return null;
    }, () => null)
    .finally(() => {
      if (epoch === prefetchEpoch && prefetchInFlight.get(turnKey) === promise) {
        prefetchInFlight.delete(turnKey);
      }
    });
  prefetchInFlight.set(turnKey, promise);
  return promise;
}

export function setActiveSponsoredChatContext(next: ActiveSponsoredChatContext): void {
  activeChatContext = next;
}

export function clearActiveSponsoredChatContext(chatId: string | null): void {
  if (chatId == null || activeChatContext.chatId === chatId) {
    activeChatContext = EMPTY_ACTIVE_CONTEXT;
  }
}

export function getActiveSponsoredChatContext(): ActiveSponsoredChatContext {
  return activeChatContext;
}

/* ---- Unread cloud chats' own reply cards ---- */

const MAX_UNREAD_PREFETCH_PER_SESSION = 5;
const UNREAD_WARM_DEBOUNCE_MS = 2_000;
const warmedUnreadChats = new Set<string>();

registerAccountOwnedCache("sponsored: unread cloud chat warm-up", () => {
  warmedUnreadChats.clear();
});

/**
 * Warms the own reply cards of finished cloud chats the person hasn't opened
 * yet (`prefetchLatestChatAd`), so opening one paints its card at once. Writes
 * no proof and shows nothing; mounted with the sidebar card.
 */
export function useWarmUnreadCloudChats(enabled: boolean, format: CloudSponsoredFormat): void {
  const docVisible = useDocumentVisible();
  const cloudIndex = useAdeCloudLaneComputers();

  useEffect(() => {
    if (!enabled || !docVisible) return;
    if (format !== "inline") preloadGravityRenderer();
    if (!cloudIndex.known) return;

    let timer: number | null = null;
    let lastItemsRef = activityStore.getState().itemsById;

    const warmFromActivity = () => {
      timer = null;
      if (warmedUnreadChats.size >= MAX_UNREAD_PREFETCH_PER_SESSION) return;
      const activeChatId = getActiveSponsoredChatContext().chatId;
      const items = Object.values(activityStore.getState().itemsById)
        .filter((item) => (
          item.kind === "agent"
          && item.seenAt === null
          && (item.phase === "completed" || item.phase === "needs_you")
          && item.destination?.kind === "session"
          && Boolean(item.destination.sessionId)
          && item.destination.sessionId !== activeChatId
        ))
        .sort((a, b) => Date.parse(b.updatedAt) - Date.parse(a.updatedAt));
      for (const item of items) {
        if (warmedUnreadChats.size >= MAX_UNREAD_PREFETCH_PER_SESSION) break;
        if (item.destination.kind !== "session") continue;
        const chatId = item.destination.sessionId;
        const warmKey = `${chatId}:${item.updatedAt}`;
        if (warmedUnreadChats.has(warmKey)) continue;
        const instanceId = adeCloudInstanceIdForMachine({
          machineKey: item.machine.accountMachineKey ?? item.machine.machineKey,
          hostname: item.machine.name,
        });
        if (!instanceId) continue;
        const prompt = (item.title || item.laneName || "Cloud task").trim().slice(0, 600);
        const reply = (item.preview || "").trim().slice(0, 600);
        const messages: CloudSponsoredMessage[] = reply
          ? [{ role: "user", content: prompt }, { role: "assistant", content: reply }]
          : [{ role: "user", content: prompt }];
        warmedUnreadChats.add(warmKey);
        void prefetchLatestChatAd({ instanceId, chatId, format, messages, activityKey: item.updatedAt });
      }
    };

    const scheduleWarm = () => {
      if (warmedUnreadChats.size >= MAX_UNREAD_PREFETCH_PER_SESSION) return;
      const nextItemsRef = activityStore.getState().itemsById;
      if (nextItemsRef === lastItemsRef) return;
      lastItemsRef = nextItemsRef;
      if (timer != null) return;
      timer = window.setTimeout(warmFromActivity, UNREAD_WARM_DEBOUNCE_MS);
    };

    warmFromActivity();
    const unsub = activityStore.subscribe(scheduleWarm);
    return () => {
      unsub();
      if (timer != null) window.clearTimeout(timer);
    };
  }, [enabled, docVisible, format, cloudIndex.known, cloudIndex.computers, cloudIndex.cloudComputers]);
}
