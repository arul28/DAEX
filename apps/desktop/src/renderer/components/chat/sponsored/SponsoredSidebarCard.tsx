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
import { openExternalUrl } from "../../../lib/openExternal";
import { registerAccountOwnedCache } from "../../../state/accountOwnedCaches";
import { activityStore } from "../../../state/activityStore";
import { adeCloudInstanceIdForMachine, useAdeCloudLaneComputers } from "../../../state/adeCloudLaneIndex";
import { refreshCloudAccount, useCloudAccount } from "../../../state/cloudAccountStore";
import { onNextInput, personActiveWithin } from "../../../state/sponsoredPresence";
import { preloadGravityRenderer } from "./SponsoredGravityCard";
import { holdSponsoredPlace, releaseSponsoredPlace, useOnScreen, useSponsoredPlaceFree, useSponsoredPlaceHolder } from "./sponsoredOnScreen";
import { getActiveSponsoredChatContext, prefetchLatestChatAd, sponsoredSurface } from "./sponsoredPrefetch";
import { sponsoredDevice } from "./sponsoredTurn";
import { SponsoredWhyButton } from "./SponsoredWhyModal";
import { useDocumentVisible } from "./useSponsoredViewer";

/**
 * Bottom-left sidebar sponsored card (`phase: "sidebar"`).
 *
 * Shows ONE quiet, compact card right above the left sidebar footer whenever:
 * - No sponsored card is currently visible in the main pane (strict 1-card-per-window rule;
 *   holds the window place `yields: true` and immediately steps aside if the open chat shows a card).
 * - The account has ads on and either active background cloud compute (running cloud computers
 *   or Cloud iPhone needing ad coverage) OR recent unread finished cloud chats waiting in the sidebar.
 * - The person is actively using the window (`activeMinutes`) and server spacing (`gapMinutes`) passed.
 */

const SIDEBAR_SETTLE_MS = 5_000;
const SIDEBAR_FALLBACK_MS = 90_000;
const SIDEBAR_FLOOR_MS = 25_000;
const SIDEBAR_STOP_MS = 15 * 60_000;
const SIDEBAR_VIEWABLE_MS = 1_000;
const SIDEBAR_STOPS = new Set<CloudSponsoredAdAnswer["reason"]>(["off", "plan", "country", "consent", "unverified"]);
const MAX_UNREAD_PREFETCH_PER_SESSION = 5;

let sidebarLastAskedAt = Number.NEGATIVE_INFINITY;
let sidebarNextAt = 0;
const sidebarHiddenKeys = new Set<string>();
const sidebarViewedLinks = new Set<string>();
const warmedUnreadChats = new Set<string>();

registerAccountOwnedCache("sponsored: sidebar card state", () => {
  sidebarLastAskedAt = Number.NEGATIVE_INFINITY;
  sidebarNextAt = 0;
  sidebarHiddenKeys.clear();
  sidebarViewedLinks.clear();
  warmedUnreadChats.clear();
});

function sendSidebarLink(key: string, url: string | null): void {
  if (!url || sidebarViewedLinks.has(key)) return;
  sidebarViewedLinks.add(key);
  void window.ade?.cloud?.sponsoredViewed?.(url)?.then((ok) => {
    if (!ok) sidebarViewedLinks.delete(key);
  }, () => sidebarViewedLinks.delete(key));
}

function sidebarViewabilityUrl(impUrl: string, ev: "measured" | "viewable"): string | null {
  try {
    const url = new URL(impUrl);
    url.searchParams.append("ev", ev);
    url.searchParams.append("sdk", "ade-js");
    url.searchParams.append("sv", "1");
    return url.toString();
  } catch {
    return null;
  }
}

function fallbackSidebarMessages(sidebar: CloudSponsoredSidebarContext): CloudSponsoredMessage[] {
  const active = getActiveSponsoredChatContext();
  if (active.messages.length > 0) return active.messages;
  const lane = sidebar.laneName ? laneDisplayName({ name: sidebar.laneName }) : null;
  const topic = lane ?? active.title ?? (sidebar.kind === "phone" ? "iOS app testing on cloud iPhone" : "Software engineering workspace");
  return [{ role: "user", content: `Working on ${topic}` }];
}

function useWarmUnreadCloudChats(enabled: boolean, format: CloudSponsoredFormat): void {
  const docVisible = useDocumentVisible();
  const cloudIndex = useAdeCloudLaneComputers();

  useEffect(() => {
    if (!enabled || !docVisible) return;
    if (format !== "inline") preloadGravityRenderer();
    if (!cloudIndex.known) return;

    const warmFromActivity = () => {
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
        void prefetchLatestChatAd({ instanceId, chatId, format, messages });
      }
    };

    warmFromActivity();
    return activityStore.subscribe(warmFromActivity);
  }, [enabled, docVisible, format, cloudIndex.known, cloudIndex.computers, cloudIndex.cloudComputers]);
}

export function SponsoredSidebarCard({ visible }: { visible: boolean }) {
  const account = useCloudAccount(visible);
  const rules = account?.sponsoredCards ?? null;
  const sidebarRules = rules?.sidebar ?? null;
  const view = cloudAdsViewOf(account);
  const adsFormat: CloudSponsoredFormat = account?.sponsored?.format ?? "below_reply";
  useWarmUnreadCloudChats(visible && Boolean(view?.available && view?.on), adsFormat);
  const canShow = visible
    && Boolean(sidebarRules)
    && Boolean(view?.available)
    && Boolean(view?.on || (view?.startsOn && !view.noticeSeen && view.noticeDue === true));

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
      if (!placeFreeRef.current) return later(SIDEBAR_FALLBACK_MS);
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

    function send(withText: boolean, pendingSidebar: CloudSponsoredSidebarContext | null) {
      const active = getActiveSponsoredChatContext();
      const messages = !withText ? [] : pendingSidebar ? fallbackSidebarMessages(pendingSidebar) : active.messages;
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
          if (!live) return;
          if (!answer) return later(SIDEBAR_FALLBACK_MS);
          if (answer.noticeDelivered) {
            refreshCloudAccount();
            return later(SIDEBAR_FLOOR_MS);
          }
          if (answer.reason === "needs_text" && answer.sidebar) {
            if (withText || !placeFreeRef.current) return later(SIDEBAR_FALLBACK_MS);
            return send(true, answer.sidebar);
          }
          const { ad, key, sidebar } = answer;
          const got = ad && key && sidebar && isGravityUrl(ad.clickUrl)
            ? { key, ad, sidebar, proved: answer.proved === true, receivedAt: Date.now() }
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
  }, [docVisible, activeMs]);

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
  const showing = card !== null && docVisible && hiddenKey !== null && !sidebarHiddenKeys.has(hiddenKey);

  // Strictly yielding: any main-pane card immediately takes the window's one place.
  useEffect(() => {
    if (!showing) {
      releaseSponsoredPlace(slotId);
      return;
    }
    holdSponsoredPlace(slotId, { yields: true });
  }, [showing, slotId, holder]);
  useEffect(() => () => releaseSponsoredPlace(slotId), [slotId]);

  const holds = holder === slotId;
  const cardRef = useRef<HTMLElement | null>(null);
  const halfOnScreen = useOnScreen(cardRef, 0.5, holds && showing);

  // Gravity viewability beacons: only once half on screen in a visible window.
  useEffect(() => {
    const impUrl = card?.ad.impUrl ?? null;
    if (!holds || !showing || !halfOnScreen || !docVisible || !card || !impUrl) return;
    sendSidebarLink(card.ad.id, impUrl);
    sendSidebarLink(`${card.ad.id} measured`, sidebarViewabilityUrl(impUrl, "measured"));
    if (sidebarViewedLinks.has(`${card.ad.id} viewable`)) return;
    const timer = window.setTimeout(
      () => sendSidebarLink(`${card.ad.id} viewable`, sidebarViewabilityUrl(impUrl, "viewable")),
      SIDEBAR_VIEWABLE_MS,
    );
    return () => window.clearTimeout(timer);
  }, [holds, showing, halfOnScreen, docVisible, card]);

  if (!holds || !showing || !card) return null;

  const hide = () => {
    sidebarHiddenKeys.add(`${card.sidebar.chatId}:${card.key}`);
    setCard(null);
    void window.ade?.cloud?.sponsoredHide?.({ chatId: card.sidebar.chatId, turnId: card.key }).catch(() => undefined);
  };

  const open = () => {
    if (isGravityUrl(card.ad.clickUrl)) openExternalUrl(card.ad.clickUrl);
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
