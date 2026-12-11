import { useEffect, useId, useRef, useState } from "react";
import { ArrowUpRight, X } from "@phosphor-icons/react";
import {
  isGravityUrl,
  type CloudSponsoredAd,
  type CloudSponsoredAdAnswer,
  type CloudSponsoredFormat,
  type CloudSponsoredMessage,
  type CloudSponsoredSidebarContext,
} from "../../../../shared/adeCloud";
import { cloudAdsViewOf } from "../../../../shared/cloudAdPriceWords";
import { laneDisplayName } from "../../../../shared/laneDisplayName";
import { registerAccountOwnedCache } from "../../../state/accountOwnedCaches";
import { activityStore } from "../../../state/activityStore";
import { adeCloudInstanceIdForMachine, useAdeCloudLaneComputers } from "../../../state/adeCloudLaneIndex";
import { cloudAccountGeneration, useCloudAccount } from "../../../state/cloudAccountStore";
import { onNextInput, personActiveWithin } from "../../../state/sponsoredPresence";
import { preloadGravityRenderer } from "./SponsoredGravityCard";
import { holdSponsoredPlace, releaseSponsoredPlace, sponsoredPlaceFreeNow, sponsoredPlaceReplaceableIn, useSponsoredPlaceFree, useSponsoredPlaceHolder } from "./sponsoredOnScreen";
import { getActiveSponsoredChatContext, prefetchLatestChatAd, sponsoredSurface } from "./sponsoredPrefetch";
import { sponsoredDevice } from "./sponsoredTurn";
import { hiddenSponsoredKeys, useSponsoredView } from "./sponsoredView";
import { SponsoredWhyButton } from "./SponsoredWhyModal";
import { useDocumentVisible } from "./useSponsoredViewer";

/**
 * Bottom-left sidebar sponsored card (`phase: "sidebar"`).
 *
 * Shows ONE quiet, compact card right above the left sidebar footer whenever:
 * - No sponsored card is currently visible in the main pane (strict 1-card-per-window rule;
 *   holds the window place `yields: true` and steps aside if the open chat shows a card), or the open
 *   chat's own reply or timed card has been on screen `SIDEBAR_REPLACES_AFTER_MS` (at once when the
 *   card was owed `SIDEBAR_OWED_TAKES_MS`): background work's price must not lapse just because the
 *   front chat shows ads too. A card takes the place only when new, never from a notice or an agent's
 *   pick, and one that took it gives it back after `SIDEBAR_TAKEOVER_SHOW_MS`, so the chat's own card returns.
 * - The account has ads on (with the notice already seen) and active background cloud compute
 *   (running cloud computers or Cloud iPhone) whose ad price is running out: the card renews it.
 * - The person is actively using the window (`activeMinutes`) and server spacing (`gapMinutes`) passed.
 */

const SIDEBAR_SETTLE_MS = 5_000;
const SIDEBAR_FALLBACK_MS = 90_000;
const SIDEBAR_FLOOR_MS = 25_000;
const SIDEBAR_STOP_MS = 15 * 60_000;
const SIDEBAR_STOPS = new Set<CloudSponsoredAdAnswer["reason"]>(["off", "plan", "country", "consent", "notice", "unverified"]);
/** A new card may replace the open chat's own reply or timed card once that was on screen this long. */
const SIDEBAR_REPLACES_AFTER_MS = 2 * 60_000;
/** Owed this long (the background price has lapsed or is about to), a new card takes the place at once. */
const SIDEBAR_OWED_TAKES_MS = 5 * 60_000;
/** A card that replaced the chat's own card shows this long, then ends so the chat's card returns. */
const SIDEBAR_TAKEOVER_SHOW_MS = 2 * 60_000;
const MAX_UNREAD_PREFETCH_PER_SESSION = 5;
const UNREAD_WARM_DEBOUNCE_MS = 2_000;

let sidebarLastAskedAt = Number.NEGATIVE_INFINITY;
let sidebarNextAt = 0;
/** Since when the server has said a card is owed (`needs_text`) while the place was taken; null when none is. */
let sidebarOwedSince: number | null = null;
const warmedUnreadChats = new Set<string>();

registerAccountOwnedCache("sponsored: sidebar card state", () => {
  sidebarLastAskedAt = Number.NEGATIVE_INFINITY;
  sidebarNextAt = 0;
  sidebarOwedSince = null;
  warmedUnreadChats.clear();
});

/** How a new sidebar card holds the place: yielding, and replacing a chat's own card after a while (at once when `takes`). */
const sidebarHold = (takes: boolean) => ({ yields: true, replacesAfterMs: takes ? 0 : SIDEBAR_REPLACES_AFTER_MS }) as const;

function sidebarMessages(withText: boolean, sidebar: CloudSponsoredSidebarContext | null): CloudSponsoredMessage[] {
  if (!withText || !sidebar) return [];
  const active = getActiveSponsoredChatContext();
  // Privacy: send transcript text ONLY when the visible chat IS the background cloud chat that owns this card.
  // Never send an unrelated visible chat's transcript or local chat title for background work.
  if (active.chatId && active.chatId === sidebar.chatId) {
    const activeMessages = active.getMessages();
    if (activeMessages.length > 0) return activeMessages;
  }
  const lane = sidebar.laneName ? laneDisplayName({ name: sidebar.laneName }) : null;
  const topic = lane ?? (sidebar.kind === "phone" ? "iOS app testing on cloud iPhone" : "Software engineering workspace");
  return [{ role: "user", content: `Working on ${topic}` }];
}

function useWarmUnreadCloudChats(enabled: boolean, format: CloudSponsoredFormat): void {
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

export function SponsoredSidebarCard({ visible }: { visible: boolean }) {
  const account = useCloudAccount(visible);
  const rules = account?.sponsoredCards ?? null;
  const sidebarRules = rules?.sidebar ?? null;
  const view = cloudAdsViewOf(account);
  const adsFormat: CloudSponsoredFormat = account?.sponsored?.format ?? "below_reply";
  const noticeReady = Boolean(view?.available && view?.on && !view.noticeDue);
  useWarmUnreadCloudChats(visible && noticeReady, adsFormat);
  const canShow = visible && Boolean(sidebarRules) && noticeReady;

  if (!canShow || !rules || !sidebarRules || !view) return null;

  return (
    <SponsoredSidebarCardLive
      activeMs={rules.activeMinutes * 60_000}
      gapMs={sidebarRules.gapMinutes * 60_000}
      windowMs={view.windowMinutes * 60_000}
      test={account?.sponsored?.test === true}
    />
  );
}

type SidebarCardState = {
  key: string;
  ad: CloudSponsoredAd;
  sidebar: CloudSponsoredSidebarContext;
  proved: boolean;
  receivedAt: number;
  /** Asked for once it was owed `SIDEBAR_OWED_TAKES_MS`: takes the place from a chat's own card at once. */
  takes: boolean;
};

function SponsoredSidebarCardLive({
  activeMs,
  gapMs,
  windowMs,
  test,
}: {
  activeMs: number;
  gapMs: number;
  windowMs: number;
  test: boolean;
}) {
  const docVisible = useDocumentVisible();
  const slotId = useId();
  const holder = useSponsoredPlaceHolder();
  const placeFree = useSponsoredPlaceFree(slotId, true);
  const [card, setCard] = useState<SidebarCardState | null>(null);
  const placeFreeRef = useRef(placeFree);
  placeFreeRef.current = placeFree;
  const gapRef = useRef(gapMs);
  gapRef.current = gapMs;

  useEffect(() => {
    if (!docVisible) return;
    const askAd = window.ade?.cloud?.sponsoredAd;
    if (!askAd) return;
    const askSidebar = askAd;
    let live = true;
    let timer: number | null = null;
    let cancelInput: (() => void) | null = null;

    const later = (inMs: number) => {
      if (timer != null) window.clearTimeout(timer);
      timer = window.setTimeout(poll, Math.max(1_000, inMs));
    };

    function poll() {
      timer = null;
      if (!live) return;
      // A notice, an agent's pick or another yielding card holds the place: never replaced, so wait.
      if (!placeFreeRef.current && sponsoredPlaceReplaceableIn(0) == null) return later(SIDEBAR_FALLBACK_MS);
      const since = Date.now() - sidebarLastAskedAt;
      if (since < SIDEBAR_FLOOR_MS) return later(SIDEBAR_FLOOR_MS - since);
      const waitFor = sidebarNextAt - Date.now();
      if (waitFor > 0) return later(waitFor);
      if (!personActiveWithin(activeMs)) {
        cancelInput = onNextInput(() => {
          cancelInput = null;
          poll();
        });
        return;
      }
      sidebarLastAskedAt = Date.now();
      send(false, null);
    }

    const mayTake = (takes: boolean) => placeFreeRef.current || sponsoredPlaceFreeNow(slotId, sidebarHold(takes));

    function send(withText: boolean, pendingSidebar: CloudSponsoredSidebarContext | null, takes = false) {
      const generation = cloudAccountGeneration();
      const active = getActiveSponsoredChatContext();
      const messages = sidebarMessages(withText, pendingSidebar);
      void askSidebar({
        instanceId: null,
        chatId: active.chatId ?? "sidebar",
        turnId: "sidebar",
        phase: "sidebar",
        exceptInstanceId: active.instanceId,
        exceptPhoneId: active.phoneId,
        exceptChatId: active.chatId,
        messages,
        device: sponsoredDevice(),
        format: "above_prompt",
        surface: sponsoredSurface(),
        renderer: "web1",
      })
        .then((answer): CloudSponsoredAdAnswer | null => answer, () => null)
        .then((answer) => {
          if (!live || cloudAccountGeneration() !== generation) return;
          if (!answer) return later(SIDEBAR_FALLBACK_MS);
          if (answer.reason === "needs_text" && answer.sidebar) {
            if (withText) return later(SIDEBAR_FALLBACK_MS);
            if (sidebarOwedSince == null) sidebarOwedSince = Date.now();
            const owedLong = Date.now() - sidebarOwedSince >= SIDEBAR_OWED_TAKES_MS;
            // Text goes (and the server counts the card) only once the card can be shown: the place is free, or the
            // open chat's own card was on screen long enough to give way. Otherwise ask again when it will have been.
            if (mayTake(owedLong)) return send(true, answer.sidebar, owedLong);
            const inMs = sponsoredPlaceReplaceableIn(SIDEBAR_REPLACES_AFTER_MS);
            return later(inMs == null ? SIDEBAR_FALLBACK_MS : Math.min(SIDEBAR_FALLBACK_MS, inMs + 1_000));
          }
          sidebarOwedSince = null;
          const { ad, key, sidebar } = answer;
          const got = ad && key && sidebar && isGravityUrl(ad.clickUrl)
            ? { key, ad, sidebar, proved: answer.proved === true, receivedAt: Date.now(), takes }
            : null;
          if (got) setCard(got);
          const stop = answer.reason != null && SIDEBAR_STOPS.has(answer.reason);
          const wait = stop ? SIDEBAR_STOP_MS : Math.max(answer.retryInMs ?? 0, got ? gapRef.current : 0);
          if (wait > 0) sidebarNextAt = Date.now() + wait;
          if (stop) return;
          later(Math.max(SIDEBAR_FALLBACK_MS, answer.retryInMs ?? 0, got ? gapRef.current : 0));
        });
    }

    later(SIDEBAR_SETTLE_MS);
    return () => {
      live = false;
      if (timer != null) window.clearTimeout(timer);
      cancelInput?.();
    };
  }, [docVisible, activeMs, slotId]);

  // Clear card once its window passes.
  const receivedAt = card?.receivedAt ?? null;
  useEffect(() => {
    if (receivedAt == null) return;
    const timer = window.setTimeout(
      () => setCard((current) => (current?.receivedAt === receivedAt ? null : current)),
      Math.max(0, receivedAt + windowMs - Date.now()),
    );
    return () => window.clearTimeout(timer);
  }, [receivedAt, windowMs]);

  const hiddenKey = card ? `${card.sidebar.chatId}:${card.key}` : null;
  const showing = card !== null && docVisible && hiddenKey !== null && !hiddenSponsoredKeys.has(hiddenKey);

  // Yielding: any main-pane card takes the window's one place from it. A new card (one never held yet) may itself take
  // the place from the open chat's own reply or timed card once that was on screen a while; once held, it only ever
  // yields, so a chat card that takes the place back is never fought for (its renewal was already counted).
  const heldKeyRef = useRef<string | null>(null);
  const [tookOverKey, setTookOverKey] = useState<string | null>(null);
  const [replaceTick, setReplaceTick] = useState(0);
  useEffect(() => {
    if (!showing || !card) {
      releaseSponsoredPlace(slotId);
      return;
    }
    const fresh = heldKeyRef.current !== card.key;
    const hold = fresh ? sidebarHold(card.takes) : { yields: true };
    const replacing = holder !== null && holder !== slotId;
    if (holdSponsoredPlace(slotId, hold)) {
      if (fresh) {
        heldKeyRef.current = card.key;
        if (replacing) setTookOverKey(card.key);
      }
      return;
    }
    if (!fresh) return;
    const inMs = sponsoredPlaceReplaceableIn(sidebarHold(card.takes).replacesAfterMs);
    if (inMs == null) return;
    const timer = window.setTimeout(() => setReplaceTick((tick) => tick + 1), inMs + 50);
    return () => window.clearTimeout(timer);
  }, [showing, card, slotId, holder, replaceTick]);
  useEffect(() => () => releaseSponsoredPlace(slotId), [slotId]);
  // A card that took the place from the chat's own card ends after a while, and that card shows again.
  useEffect(() => {
    if (tookOverKey == null) return;
    const timer = window.setTimeout(() => {
      setTookOverKey(null);
      setCard((current) => (current?.key === tookOverKey ? null : current));
    }, SIDEBAR_TAKEOVER_SHOW_MS);
    return () => window.clearTimeout(timer);
  }, [tookOverKey]);

  const holds = holder === slotId;
  const cardRef = useRef<HTMLElement | null>(null);
  const open = useSponsoredView(cardRef, card?.ad ?? null, holds && showing);

  if (!holds || !showing || !card) return null;

  const hide = () => {
    hiddenSponsoredKeys.add(`${card.sidebar.chatId}:${card.key}`);
    setCard(null);
    void window.ade?.cloud?.sponsoredHide?.({ chatId: card.sidebar.chatId, turnId: card.key }).catch(() => undefined);
  };

  const label = test || card.ad.test ? "Ad · test" : "Ad";

  return (
    <div className="ade-sponsored-sidebar-wrap">
      <section
        ref={cardRef}
        className="ade-sponsored ade-sponsored--sidebar"
        aria-label={`Sponsored: ${card.ad.brand}`}
        data-testid="sponsored-sidebar-card"
      >
        <div className="ade-sponsored-sidebar-head">
          <span className="ade-sponsored-mark" aria-hidden>{card.ad.brand.slice(0, 1).toUpperCase()}</span>
          <span className="ade-sponsored-brand">{card.ad.brand}</span>
          <span className="ade-sponsored-label">{label}</span>
          <div className="ade-sponsored-sidebar-ctrls">
            <SponsoredWhyButton context={{ kind: "sidebar", sidebar: card.sidebar, proved: card.proved }} />
            <button type="button" className="ade-sponsored-hide" aria-label="Hide this sponsored card" title="Hide" onClick={hide}>
              <X size={11} weight="bold" />
            </button>
          </div>
        </div>
        <button type="button" className="ade-sponsored-sidebar-body" onClick={open}>
          <span className="ade-sponsored-sidebar-title">{card.ad.title}</span>
          {card.ad.text ? <span className="ade-sponsored-sidebar-text">{card.ad.text}</span> : null}
          <span className="ade-sponsored-sidebar-cta">
            {card.ad.cta ?? "Learn more"}
            <ArrowUpRight size={10} weight="bold" aria-hidden />
          </span>
        </button>
      </section>
    </div>
  );
}
