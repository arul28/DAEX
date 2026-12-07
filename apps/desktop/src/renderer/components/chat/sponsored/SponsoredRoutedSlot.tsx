import { useContext, useEffect, useId, useMemo, useRef, useState } from "react";
import { createPortal } from "react-dom";
import type { AgentChatEventEnvelope } from "../../../../shared/types";
import { isGravityUrl, type CloudSponsoredAd, type CloudSponsoredAdAnswer, type CloudSponsoredMessage, type CloudSponsoredRouted } from "../../../../shared/adeCloud";
import { cloudRoutedCardLabel } from "../../../../shared/cloudAdPriceWords";
import { laneDisplayName } from "../../../../shared/laneDisplayName";
import { registerAccountOwnedCache } from "../../../state/accountOwnedCaches";
import { cloudAccountGeneration } from "../../../state/cloudAccountStore";
import { onNextInput, personActiveWithin } from "../../../state/sponsoredPresence";
import { SponsoredDockCard } from "./SponsoredCards";
import { SponsoredGravityCard } from "./SponsoredGravityCard";
import { holdSponsoredPlace, releaseSponsoredPlace, sponsoredPlaceFreeNow, sponsoredPlaceReplaceableIn, useSponsoredPlaceFree, useSponsoredPlaceHolder } from "./sponsoredOnScreen";
import { SponsoredOutletsContext, useSponsoredOutlet } from "./sponsoredOutlets";
import { sponsoredSurface } from "./sponsoredPrefetch";
import { lastFinishedTurn, lastUserMessage, sentMessageText, sentTurn, sponsoredDevice } from "./sponsoredTurn";
import { evictOldest, hiddenSponsoredKeys } from "./sponsoredView";
import type { SponsoredWhyContext } from "./SponsoredWhyModal";
import { useDocumentVisible } from "./useSponsoredViewer";

const CACHE_LIMIT = 50;
const ROUTED_SETTLE_MS = 4_000;
const ROUTED_FALLBACK_MS = 60_000;
const ROUTED_FLOOR_MS = 20_000;
const ROUTED_STOP_MS = 15 * 60_000;
const ROUTED_REPLACES_AFTER_MS = 2 * 60_000;
const ROUTED_NOT_CLOUD_MS = 60_000;
const ROUTED_NOT_CLOUD_TRIES = 3;
const ROUTED_FIRST_TURN_AFTER_MS = 2 * 60_000;
const ROUTED_OWED_TAKES_MS = 5 * 60_000;
const ROUTED_STOPS = new Set<CloudSponsoredAdAnswer["reason"]>(["off", "plan", "country", "consent", "not_cloud", "notice", "unverified"]);

const routedAskedAt = new Map<string, number>();
const routedNextAt = new Map<string, number>();
const routedNotCloud = new Map<string, number>();
const routedOwedSince = new Map<string, number>();

registerAccountOwnedCache("sponsored: routed slot state", () => {
  routedAskedAt.clear();
  routedNextAt.clear();
  routedNotCloud.clear();
  routedOwedSince.clear();
});

const routedHold = (takes: boolean) => ({ yields: true, replacesAfterMs: takes ? 0 : ROUTED_REPLACES_AFTER_MS }) as const;

/** Whether the chat is in its first turn, or ended it under `ROUTED_FIRST_TURN_AFTER_MS` ago. */
function inFirstTurn(events: readonly AgentChatEventEnvelope[], now: number): boolean {
  let endedAt: number | null = null;
  for (const { event, timestamp } of events) {
    if (event.type !== "done") continue;
    if (endedAt != null) return false;
    endedAt = Date.parse(timestamp);
  }
  return endedAt == null || !(now - endedAt >= ROUTED_FIRST_TURN_AFTER_MS);
}

function routedContextMessages(events: readonly AgentChatEventEnvelope[], done: ReturnType<typeof lastFinishedTurn>, running: ReturnType<typeof sentTurn>): CloudSponsoredMessage[] {
  if (done) return done.messages;
  if (running) return sentMessageText(events, running);
  return lastUserMessage(events);
}

/**
 * A card for a lane this chat made on its own cloud computer (`phase: "routed"`),
 * docked above the prompt box with a line naming the lane.
 */
export function SponsoredRoutedSlot({ instanceId, sessionId, events, turnActive, paneVisible, activeMs, gapMs, windowMs, test }: {
  instanceId: string | null;
  sessionId: string;
  events: readonly AgentChatEventEnvelope[];
  turnActive: boolean;
  paneVisible: boolean;
  activeMs: number;
  gapMs: number;
  windowMs: number;
  test: boolean;
}) {
  const visible = useDocumentVisible() && paneVisible;
  const outlets = useContext(SponsoredOutletsContext);
  const dock = useSponsoredOutlet(outlets, "dock", null);
  const slotId = useId();
  const holder = useSponsoredPlaceHolder();
  const placeFree = useSponsoredPlaceFree(slotId, true);
  const [card, setCard] = useState<{ key: string; ad: CloudSponsoredAd; routed: CloudSponsoredRouted; proved: boolean; receivedAt: number; takes: boolean } | null>(null);
  const finished = useMemo(() => (turnActive ? null : lastFinishedTurn(events)), [events, turnActive]);
  const finishedId = finished?.turnId ?? null;
  const askRef = useRef({ events, finished, placeFree, gapMs });
  askRef.current = { events, finished, placeFree, gapMs };

  useEffect(() => {
    if (!visible || !dock) return;
    const askAd = window.ade?.cloud?.sponsoredAd;
    if (!askAd) return;
    const askRouted = askAd;
    let live = true;
    let timer: number | null = null;
    let cancelInput: (() => void) | null = null;
    const later = (inMs: number) => {
      timer = window.setTimeout(ask, Math.max(1_000, inMs));
    };
    function ask() {
      timer = null;
      if (!live) return;
      const since = Date.now() - (routedAskedAt.get(sessionId) ?? Number.NEGATIVE_INFINITY);
      if (since < ROUTED_FLOOR_MS) return later(ROUTED_FLOOR_MS - since);
      const waitFor = (routedNextAt.get(sessionId) ?? 0) - Date.now();
      if (waitFor > 0) return later(waitFor);
      if (!personActiveWithin(activeMs)) {
        cancelInput = onNextInput(() => {
          cancelInput = null;
          ask();
        });
        return;
      }
      routedAskedAt.set(sessionId, Date.now());
      evictOldest(routedAskedAt, CACHE_LIMIT);
      send(false);
    }
    const mayTake = (takes: boolean) => askRef.current.placeFree || sponsoredPlaceFreeNow(slotId, routedHold(takes));
    function send(withText: boolean, takes = false) {
      const generation = cloudAccountGeneration();
      const { events: now, finished: done } = askRef.current;
      const running = done ? null : sentTurn(now);
      const messages = withText ? routedContextMessages(now, done, running) : [];
      if (withText && !messages.length) return later(ROUTED_FALLBACK_MS);
      void askRouted({
        instanceId,
        chatId: sessionId,
        turnId: done?.turnId ?? running?.turnId ?? "routed",
        phase: "routed",
        messages,
        device: sponsoredDevice(),
        format: "above_prompt",
        surface: sponsoredSurface(),
        renderer: "web1",
      })
        .then((answer): CloudSponsoredAdAnswer | null => answer, () => null)
        .then((answer) => {
          if (!live || cloudAccountGeneration() !== generation) return;
          if (!answer) return later(ROUTED_FALLBACK_MS);
          if (answer.reason === "needs_text") {
            if (withText) return later(ROUTED_FALLBACK_MS);
            const owedSince = routedOwedSince.get(sessionId) ?? Date.now();
            if (!routedOwedSince.has(sessionId)) {
              routedOwedSince.set(sessionId, owedSince);
              evictOldest(routedOwedSince, CACHE_LIMIT);
            }
            const owedLong = Date.now() - owedSince >= ROUTED_OWED_TAKES_MS;
            return mayTake(owedLong) ? send(true, owedLong) : later(ROUTED_FALLBACK_MS);
          }
          const { ad, key, routed } = answer;
          const got = ad && key && routed && isGravityUrl(ad.clickUrl)
            ? { key, ad, routed, proved: answer.proved === true, receivedAt: Date.now(), takes }
            : null;
          if (got) setCard(got);
          routedOwedSince.delete(sessionId);
          const tries = answer.reason === "not_cloud" ? (routedNotCloud.get(sessionId) ?? 0) + 1 : 0;
          if (tries > 0) routedNotCloud.set(sessionId, tries);
          else routedNotCloud.delete(sessionId);
          evictOldest(routedNotCloud, CACHE_LIMIT);
          const soonAgain = tries > 0 && (tries <= ROUTED_NOT_CLOUD_TRIES || inFirstTurn(askRef.current.events, Date.now()));
          const stop = !soonAgain && answer.reason != null && ROUTED_STOPS.has(answer.reason);
          let wait = Math.max(answer.retryInMs ?? 0, got ? askRef.current.gapMs : 0);
          if (stop) wait = ROUTED_STOP_MS;
          else if (soonAgain) wait = ROUTED_NOT_CLOUD_MS;
          if (wait > 0) routedNextAt.set(sessionId, Date.now() + wait);
          evictOldest(routedNextAt, CACHE_LIMIT);
          if (stop) return;
          later(soonAgain ? ROUTED_NOT_CLOUD_MS : Math.max(ROUTED_FALLBACK_MS, answer.retryInMs ?? 0, got ? askRef.current.gapMs : 0));
        });
    }
    later(ROUTED_SETTLE_MS);
    return () => {
      live = false;
      if (timer != null) window.clearTimeout(timer);
      cancelInput?.();
    };
  }, [visible, dock, finishedId, sessionId, instanceId, activeMs, slotId]);

  const receivedAt = card?.receivedAt ?? null;
  useEffect(() => {
    if (receivedAt == null) return;
    const timer = window.setTimeout(
      () => setCard((current) => (current?.receivedAt === receivedAt ? null : current)),
      Math.max(0, receivedAt + windowMs - Date.now()),
    );
    return () => window.clearTimeout(timer);
  }, [receivedAt, windowMs]);

  const hiddenKey = card ? `${card.routed.chatId}:${card.key}` : null;
  const showing = card !== null && visible && dock !== null && hiddenKey !== null && !hiddenSponsoredKeys.has(hiddenKey);
  const takes = card?.takes === true;
  const [replaceTick, setReplaceTick] = useState(0);
  useEffect(() => {
    if (!showing) {
      releaseSponsoredPlace(slotId);
      return;
    }
    const hold = routedHold(takes);
    if (holdSponsoredPlace(slotId, hold)) return;
    const inMs = sponsoredPlaceReplaceableIn(hold.replacesAfterMs);
    if (inMs == null) return;
    const timer = window.setTimeout(() => setReplaceTick((tick) => tick + 1), inMs + 50);
    return () => window.clearTimeout(timer);
  }, [showing, takes, slotId, holder, replaceTick]);
  useEffect(() => () => releaseSponsoredPlace(slotId), [slotId]);

  const holds = holder === slotId;
  const wasHeld = useRef(false);
  useEffect(() => {
    if (holds) wasHeld.current = true;
    else if (wasHeld.current) {
      wasHeld.current = false;
      if (holder !== null) setCard(null);
    }
  }, [holds, holder]);

  if (!holds || !showing || !card || !dock) return null;
  const hide = () => {
    hiddenSponsoredKeys.add(`${card.routed.chatId}:${card.key}`);
    setCard(null);
    void window.ade?.cloud?.sponsoredHide?.({ chatId: card.routed.chatId, turnId: card.key }).catch(() => undefined);
  };
  const gravityAd = card.ad.gravity;
  const label = card.proved ? cloudRoutedCardLabel(card.routed.laneName ? laneDisplayName({ name: card.routed.laneName }) : null) : null;
  const routedWhy: SponsoredWhyContext = { kind: "routed", laneName: card.routed.laneName, proved: card.proved };
  return createPortal(
    <div className="ade-sponsored-routed">
      {label ? <p className="ade-sponsored-routed-label">{label}</p> : null}
      {gravityAd && isGravityUrl(gravityAd.clickUrl)
        ? <SponsoredGravityCard ad={gravityAd} place="bottom_page" brand={card.ad.brand} onHide={hide} whyContext={routedWhy} />
        : <SponsoredDockCard ad={card.ad} test={test} onHide={hide} whyContext={routedWhy} />}
    </div>,
    dock,
  );
}
