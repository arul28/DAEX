import { useContext, useEffect, useId, useMemo, useRef, useState, useSyncExternalStore } from "react";
import { createPortal } from "react-dom";
import type { AgentChatEventEnvelope, TerminalSessionSummary } from "../../../../shared/types";
import { isGravityUrl, type CloudAccountState, type CloudFreeModelsThrottle, type CloudSponsoredAd, type CloudSponsoredAdAnswer, type CloudSponsoredCardRules, type CloudSponsoredConsent, type CloudSponsoredFormat } from "../../../../shared/adeCloud";
import { cloudAdsViewOf, type CloudAdsView } from "../../../../shared/cloudAdPriceWords";
import { TIMED_NO_TURN_TRIES, TIMED_RETRY_MS, chatCardAnchor, noteChatCardAnchor, onNextInput, personActiveWithin, timedDueIn, timedNext } from "../../../state/sponsoredPresence";
import { registerAccountOwnedCache } from "../../../state/accountOwnedCaches";
import { cloudAccountGeneration, cloudAccountNow, noteSponsoredNoticeShown, refreshCloudAccount, refreshCloudAccountNow, useCloudAccount, useCloudRoutedParent } from "../../../state/cloudAccountStore";
import { clearAdBlockRecoveredNote, getSponsoredAdBlockDetails, recheckSponsoredAdBlock, useSponsoredAdBlocker } from "../../../state/sponsoredAdBlocker";
import { logRendererDebugEvent } from "../../../lib/debugLog";
import { isCssZoomedBrowserSurface } from "../../../lib/webClientMode";
import { CloudAdsNoticeCard, GRAVITY_PLACE, SponsoredAdBlockerCard, SponsoredAdBlockerRecoveredCard, SponsoredAdCard, SponsoredConsentCard, SponsoredDockCard, SponsoredInlineLine, turnOnSponsoredCards } from "./SponsoredCards";
import { SponsoredGravityCard, preloadGravityRenderer } from "./SponsoredGravityCard";
import { SponsoredRoutedSlot } from "./SponsoredRoutedSlot";
import { holdSponsoredPlace, releaseSponsoredPlace, sponsoredPlaceFreeNow, useOnScreen, useSponsoredPlaceFree, useSponsoredPlaceHolder } from "./sponsoredOnScreen";
import { SponsoredOutletsContext, useSponsoredOutlet } from "./sponsoredOutlets";
import { forgetReadyAd, getReadyAd, prefetchTurnAd, rememberReadyAd, sponsoredSurface } from "./sponsoredPrefetch";
import { SPONSORED_STOPPED_MIN_MS, SPONSORED_TURN_FRESH_MS, lastFinishedTurn, runningTurnMessages, sentMessageText, sentTurn, sponsoredDevice, turnStartedAt } from "./sponsoredTurn";
import { evictOldest, hiddenSponsoredKeys, whyContextFor } from "./sponsoredView";
import { noteFreeModelChatSend, useDocumentVisible, useSponsoredViewer } from "./useSponsoredViewer";
import { captureCloudAds } from "../../../lib/cloudAdsAnalytics";
import "./sponsored.css";

export { turnOnSponsoredCards };

/**
 * One sponsored card for a finished reply, in a Free-plan chat on an ADE
 * Cloud computer only (`docs/features/ade-cloud/README.md`, "Sponsored cards
 * and the Index"). The server names the format (`CloudSponsoredFormat`): a
 * card under the reply, a card docked above the prompt box, or one linked
 * sentence at the end of the reply. This slot asks for all three; the other two draw into the pane's
 * outlets (`sponsoredOutlets.tsx`), and a pane without them gets the card
 * under the reply. Nothing of a card ever reaches the agent.
 *
 * The account server decides everything (`gravity.ts`): the switch, the plan,
 * the country, the account's answer, and that the chat's computer is one of
 * the account's ADE Cloud computers. This slot only asks at the right moment,
 * twice per turn, both under the turn's id:
 * - when the turn's message is sent (`phase: "send"`), in parallel with the
 *   model, while the window and pane are visible, wherever the chat is
 *   scrolled. Only a turn whose first message carries its id; a message sent
 *   during the turn shares it. A visible pane with a free dock can claim
 *   the card immediately. Other sends only warm the answer.
 * - at reply end the server checks eligibility again, counts the ad price
 *   proof and delivers the notice. A claimed card stays in its dock unless
 *   dismissed.
 * A failed or stopped turn asks nothing at its end. Gravity's view link goes
 * once half of the card is on screen. Nothing here rewards a view or a click.
 *
 * An ADE Free Models chat (`shared/adeFreeModels.ts`) shows the same cards on
 * any machine and any plan, once the account said yes to their sheet: those
 * models are paid for by these cards. It asks in the free models' own format,
 * and never shows the Free plan's question or notice (the sheet was the
 * question). It names the chat's DAEX Cloud computer and the cloud iPhone it
 * holds, as any chat does: under Pricing v3 the server counts the request as
 * the proof that gives them the ad price. On the person's own computer both
 * are null.
 *
 * Pricing v3 (the account state carries `pricing`): ads show in chats on a
 * cloud computer on every plan, and in a chat on the person's own computer
 * that holds the account's cloud iPhone (`phoneId`). The first finished reply
 * shows the ads notice instead of an ad (`CloudAdsNoticeCard`); its answer is
 * saved with `noticeSeen` on the account, so it never shows again on any
 * device. After that, ads only while `pricing.ads.on`.
 *
 * Where ads start on and the server delivers the notice itself (`noticeDue`
 * present), a reply asks for its ad while ads are on or the notice is due:
 * that request is what keeps the price with ads past the first 24 hours. The
 * first reply asked while the notice was due shows the notice, whatever its
 * answer (`notice`, an ad, a failure); the account is read again so the next
 * reply shows an ad, as after "Keep ads", with no answer saved.
 *
 * Never mounted in a subagent view, a CLI terminal, the Work list, or a
 * notification; on the person's own machine (no ADE Cloud lane for its pin)
 * only for a DAEX Free Models chat, under Pricing v3 a chat holding the
 * cloud iPhone, or (`SponsoredRoutedSlot`) a chat the server names as one
 * that made a lane on DAEX Cloud: its routed card's request sends Gravity
 * that chat's last message and reply, with ads on and the notice shown.
 */

const ANSWER_CACHE_LIMIT = 50;
/** Fast progressive retry schedule if a brand-new cloud chat's copy is still uploading. */
const NOT_CLOUD_RETRY_DELAYS_MS = [2_000, 6_000, 12_000] as const;
/** Answers that hold for the rest of the turn: no more timed asks in it (a routed ask waits `ROUTED_STOP_MS`). `limit` says when it passes (`retryInMs`). */
const TIMED_STOPS = new Set<CloudSponsoredAdAnswer["reason"]>(["off", "plan", "country", "consent", "not_cloud", "notice", "unverified"]);
/** Each running turn's `no_turn` answers to its timed asks, by `${sessionId}:${turnId}` (`TIMED_NO_TURN_TRIES`). */
const timedNoTurn = new Map<string, number>();
/** How long a finished reply's end may take to mount before an inline card goes under the reply instead. */
const INLINE_HOST_WAIT_MS = 1_500;
/** Fallback 15-minute timed refresh for active DAEX Free Models turns when the server omits `cardRules.timed`. */
const FREE_MODEL_TIMED_FALLBACK_MS = 15 * 60_000;
const FREE_MODEL_ACTIVE_FALLBACK_MS = 5 * 60_000;

const answers = new Map<string, Promise<CloudSponsoredAdAnswer>>();
/**
 * The reply that delivered the ads notice in this window (`noticeDue`), for
 * the account signed in then: only it shows the notice, so the card never
 * comes back in the chat once delivered.
 */
let noticeDelivery: { generation: number; turnKey: string } | null = null;

function noticeDeliveryTurn(): string | null {
  return noticeDelivery && noticeDelivery.generation === cloudAccountGeneration() ? noticeDelivery.turnKey : null;
}
/**
 * Replies that showed the notice that cards are on (`startsOn`): false while
 * it shows, true once the person dismissed it. That reply asks for no card:
 * the notice holds its place.
 */
const noticeTurns = new Map<string, boolean>();
/** Replies whose inline card went under the reply (no end to draw into): kept for the run, so a remount asks and draws the same. */
const belowReplyTurns = new Set<string>();
/**
 * The format each reply's card was asked in. A reply keeps it for the run,
 * through a format change or a remount: its card's placement (and the inline
 * length limit) came with that ask. A new format applies to later replies.
 */
const askedFormats = new Map<string, CloudSponsoredFormat>();

function noteAsked(turnKey: string, format: CloudSponsoredFormat): void {
  if (askedFormats.has(turnKey)) return;
  askedFormats.set(turnKey, format);
  evictOldest(askedFormats, ANSWER_CACHE_LIMIT);
}

/**
 * The turns whose card was asked for when their message was sent
 * (`phase: "send"`), by `${sessionId}:${turnId}`: true while that ask runs.
 * The ask at the turn's end waits for it, so it reads the answer the server
 * kept instead of meeting the claim still open.
 */
const sentAsks = new Map<string, boolean>();
const sentAskListeners = new Set<() => void>();
let sentAskVersion = 0;

function noteSentAsk(key: string, running: boolean): void {
  sentAsks.delete(key);
  sentAsks.set(key, running);
  evictOldest(sentAsks, ANSWER_CACHE_LIMIT);
  sentAskVersion += 1;
  for (const listener of sentAskListeners) listener();
}

function subscribeSentAsks(listener: () => void): () => void {
  sentAskListeners.add(listener);
  return () => sentAskListeners.delete(listener);
}

/** Redraws when an ask made at a send settles. */
function useSentAskVersion(): number {
  return useSyncExternalStore(subscribeSentAsks, () => sentAskVersion, () => 0);
}

/** Replies whose reply's end mounted at least once: an inline card waits for it to scroll back in, never falls back. */
const inlineHostSeen = new Set<string>();
/** Display claims survive pane changes and dismissal, so reply-end proof still runs. */
const sendClaims = new Set<string>();
// A server claim can precede a different pane taking the only placement.
const mountedClaims = new Set<string>();

function settleSend(sessionId: string, turnId: string, displayNow: boolean, answer: CloudSponsoredAdAnswer): void {
  const key = `${sessionId}:${turnId}`;
  if (displayNow && answer.ad && isGravityUrl(answer.ad.clickUrl) && !hiddenSponsoredKeys.has(key)) {
    sendClaims.add(key);
    evictOldest(sendClaims, ANSWER_CACHE_LIMIT);
    rememberReadyAd(key, { turnId, format: "above_prompt", ad: answer.ad });
    noteChatCardAnchor(sessionId);
  }
  // Publish only after the card is readable by whichever pane now owns this turn.
  noteSentAsk(key, false);
}

registerAccountOwnedCache("sponsored: reply slot state", () => {
  answers.clear();
  noticeDelivery = null;
  noticeTurns.clear();
  belowReplyTurns.clear();
  askedFormats.clear();
  sentAsks.clear();
  timedNoTurn.clear();
  inlineHostSeen.clear();
  sendClaims.clear();
  mountedClaims.clear();
  sentAskVersion += 1;
  for (const listener of sentAskListeners) listener();
});

function askOnce(key: string, freeModel: boolean, ask: () => Promise<CloudSponsoredAdAnswer>): Promise<CloudSponsoredAdAnswer> {
  const known = answers.get(key);
  if (known) return known;
  const generation = cloudAccountGeneration();
  const pending = ask()
    .catch((): CloudSponsoredAdAnswer => ({ ad: null, reason: "unavailable" }))
    .then((answer): CloudSponsoredAdAnswer => {
      if (generation !== cloudAccountGeneration() || (freeModel && cloudAccountNow()?.freeModels?.consent !== "granted")) {
        if (answers.get(key) === pending) answers.delete(key);
        return { ad: null, reason: "consent" };
      }
      // A failed ask (Gravity down, offline) is not the turn's answer: the
      // server freed the turn, so the next look asks again.
      if (answer.reason === "unavailable" && answers.get(key) === pending) answers.delete(key);
      return answer;
    });
  answers.set(key, pending);
  evictOldest(answers, ANSWER_CACHE_LIMIT);
  return pending;
}

export type SponsoredReplySlotProps = {
  /** Undefined for chats, null for a tracked CLI with no human turn yet. */
  cliTurn?: TerminalSessionSummary["cliAdTurn"] | null;
  /** The ADE Cloud lane computer the chat runs on (`useAdeCloudLaneForBinding` of its pin); null on the person's own machine. */
  instanceId: string | null;
  sessionId: string | null;
  events: readonly AgentChatEventEnvelope[];
  turnActive: boolean;
  /** The pane is on screen (its tile is visible): a hidden pane neither asks nor counts as watched. */
  paneVisible: boolean;
  /** The chat runs on an ADE Free Model: its cards follow that answer, on any machine and plan. */
  freeModelChat?: boolean;
  /** Pricing v3: the account's live or recently held cloud iPhone (`useCloudPhoneForAd`); else null. */
  phoneId?: string | null;
  /** True when `instanceId` is a borrowed DAEX Cloud runner held by a local chat (tailors the `?` explainer). */
  isRunner?: boolean;
  /** Optional chat title shown inside the "Why am I seeing this?" modal. */
  chatTitle?: string | null;
  /**
   * True while the message list shows a historical slice detached from the live
   * tail. Cards docked above the prompt box (`above_prompt` and timed/routed
   * cards) stay visible; `below_reply`, `inline` fallback, and consent/notice
   * cards wait until the reader returns to the tail.
   */
  tailDetached?: boolean;
};

export function SponsoredReplySlot(props: SponsoredReplySlotProps) {
  const { instanceId, sessionId, events, turnActive, paneVisible, freeModelChat = false, phoneId = null } = props;
  // A chat on the person's own machine reads the account only once the server names it as one that made a lane
  // (a routed card's chat); else, as before routed cards, only a chat a card can show in reads it. Until then it
  // only reads the account at a moment (`useCloudRoutedParent`: its mount on a cold start, a turn's end).
  const local = !instanceId && !freeModelChat && !phoneId;
  const routedParent = useCloudRoutedParent(sessionId, local, turnActive);
  const account = useCloudAccount(Boolean(sessionId && (!local || routedParent)));
  if (!sessionId) return null;
  const rules = account?.sponsoredCards ?? null;
  const view = cloudAdsViewOf(account);
  // A card for a lane this chat made on its own cloud computer (`phase: "routed"`): only in a chat the server names
  // as one that made a lane, with ads on and the notice already seen. A DAEX Free Models chat's own exception never makes one.
  const routedRules = rules?.routed;
  const routed = routedRules && routedRules.parentChats.includes(sessionId) && view?.available && view.on && (view.noticeSeen || view.noticeDue === false) ? (
    <SponsoredRoutedSlot
      cliTurn={props.cliTurn}
      instanceId={instanceId}
      sessionId={sessionId}
      events={events}
      turnActive={turnActive}
      paneVisible={paneVisible}
      activeMs={rules.activeMinutes * 60_000}
      gapMs={routedRules.gapMinutes * 60_000}
      windowMs={view.windowMinutes * 60_000}
      test={account?.sponsored?.test === true}
    />
  ) : null;
  // One tree whether or not the routed slot is there: the chat's own slot never mounts again when it flips.
  return (
    <>
      <SponsoredOwnSlot {...props} sessionId={sessionId} account={account} />
      {routed}
    </>
  );
}

/** The chat's own cards: a reply's, and under timed cards a running turn's. */
function SponsoredOwnSlot({ cliTurn, instanceId, sessionId, events, turnActive, paneVisible, freeModelChat = false, phoneId = null, isRunner = false, chatTitle = null, tailDetached = false, account }: SponsoredReplySlotProps & { sessionId: string; account: CloudAccountState | null }) {
  const sponsored = account?.sponsored;
  const cardRules = account?.sponsoredCards ?? null;
  // The Free plan's cards on this ADE Cloud computer: the Index still hears that someone watches it.
  const cloudCardsOn = Boolean(instanceId && sponsored?.ads && sponsored.consent !== "declined");
  if (freeModelChat) {
    const freeModels = account?.freeModels;
    // No yes, no free-model chat to show a card in: the server refuses its requests.
    if (freeModels?.consent !== "granted") return null;
    return (
      <SponsoredReplySlotOn
        instanceId={instanceId}
        phoneId={phoneId}
        isRunner={isRunner}
        chatTitle={chatTitle}
        viewerInstanceId={cloudCardsOn ? instanceId : null}
        sessionId={sessionId}
        events={events}
        turnActive={turnActive}
        paneVisible={paneVisible}
        tailDetached={tailDetached}
        cardRules={cardRules}
        consent="granted"
        startsOn={false}
        test={freeModels.test}
        smallNeedsCards={false}
        confirmYes={false}
        format={freeModels.format ?? "below_reply"}
        pausedRecovery
        freeModelsThrottle={freeModels.throttle ?? null}
      />
    );
  }
  const view = cloudAdsViewOf(account);
  if (view && account) {
    // Pricing v3: one notice per account, then ads while the switch is on. Where the server delivers
    // the notice (`noticeDue` present), replies ask while ads are on or the notice is due; elsewhere
    // (ask-first places, an older server) the notice shows on each reply until answered.
    const delivers = view.startsOn && !view.noticeSeen && view.noticeDue !== undefined;
    const asks = view.noticeSeen ? view.on : delivers && (view.on || view.noticeDue === true);
    if ((!instanceId && !phoneId) || !view.available || (view.noticeSeen && !view.on)) return null;
    return (
      <SponsoredReplySlotOn
        instanceId={instanceId}
        phoneId={phoneId}
        isRunner={isRunner}
        chatTitle={chatTitle}
        viewerInstanceId={instanceId}
        sessionId={sessionId}
        events={events}
        turnActive={turnActive}
        paneVisible={paneVisible}
        tailDetached={tailDetached}
        cardRules={cardRules}
        consent={asks ? "granted" : null}
        startsOn={false}
        test={sponsored?.test === true}
        smallNeedsCards={false}
        confirmYes={false}
        cliTurn={cliTurn}
        format={cliTurn !== undefined ? "above_prompt" : sponsored?.format ?? "below_reply"}
        pricingV3
        adsNotice={view.noticeSeen ? null : { view, account }}
        noticeDelivers={delivers}
        noticeDue={view.noticeDue === true}
      />
    );
  }
  if (!instanceId || !sponsored || !cloudCardsOn) return null;
  return (
    <SponsoredReplySlotOn
      instanceId={instanceId}
      isRunner={isRunner}
      chatTitle={chatTitle}
      viewerInstanceId={instanceId}
      sessionId={sessionId}
      events={events}
      turnActive={turnActive}
      paneVisible={paneVisible}
      tailDetached={tailDetached}
      cardRules={cardRules}
      consent={sponsored.consent}
      startsOn={sponsored.startsOn === true}
      test={sponsored.test}
      smallNeedsCards={sponsored.smallNeedsCards === true}
      confirmYes={sponsored.confirmYes === true}
      cliTurn={cliTurn}
      format={cliTurn !== undefined ? "above_prompt" : sponsored.format ?? "below_reply"}
    />
  );
}

function SponsoredReplySlotOn({
  cliTurn,
  instanceId,
  viewerInstanceId,
  sessionId,
  events,
  turnActive,
  paneVisible,
  tailDetached = false,
  consent,
  startsOn,
  test,
  smallNeedsCards,
  confirmYes,
  format,
  pausedRecovery = false,
  freeModelsThrottle = null,
  phoneId = null,
  isRunner = false,
  chatTitle = null,
  pricingV3 = false,
  adsNotice = null,
  noticeDelivers = false,
  noticeDue = false,
  cardRules,
}: Omit<SponsoredReplySlotProps, "instanceId" | "sessionId" | "freeModelChat"> & {
  /** Timed and routed cards, as the account server sends them (`CloudAccountState.sponsoredCards`); null while off. */
  cardRules: CloudSponsoredCardRules | null;
  /** The account has Pricing v3: no old question or notice, only `adsNotice`. */
  pricingV3?: boolean;
  /** Pricing v3, before the account saw the ads notice: the notice shows under the reply instead of the old question. */
  adsNotice?: { view: CloudAdsView; account: Pick<CloudAccountState, "sponsored" | "sponsoredCards"> } | null;
  /** Pricing v3, the server delivers the notice: it shows only on the reply that delivered it. */
  noticeDelivers?: boolean;
  /** The account read says the next reply's ad request delivers the notice. */
  noticeDue?: boolean;
  /** An ADE Free Models chat: a reply refused for no cards still gets its card (`lastFinishedTurn`). */
  pausedRecovery?: boolean;
  /** Current Free Models throttle state, used to surface the Web ad-blocker card immediately when throttled. */
  freeModelsThrottle?: CloudFreeModelsThrottle | null;
  /** The ADE Cloud computer the chat runs on, which the card's request names (its ad price's proof); null on the person's own machine. */
  instanceId: string | null;
  /** The ADE Cloud computer whose Index hears that someone watches it, or null. */
  viewerInstanceId: string | null;
  sessionId: string;
  consent: CloudSponsoredConsent | null;
  /** Cards start on for this person: the notice that they are on shows instead of the question. */
  startsOn: boolean;
  test: boolean;
  smallNeedsCards: boolean;
  /** A yes is confirmed a second time (`CloudSponsoredState.confirmYes`). */
  confirmYes: boolean;
  format: CloudSponsoredFormat;
}) {
  const docVisible = useDocumentVisible();
  const visible = docVisible && paneVisible;
  const adBlocker = useSponsoredAdBlocker();
  const cli = cliTurn !== undefined;
  const hasFinishedTurn = useMemo(() => !!cliTurn?.endedAt || events.some((entry) => entry.event.type === "done"), [cliTurn, events]);
  const showAdBlockerCard = adBlocker.detected
    && isCssZoomedBrowserSurface()
    && visible
    && (hasFinishedTurn || freeModelsThrottle === "slowed" || freeModelsThrottle === "paused");
  const showAdBlockerRecovered = !showAdBlockerCard
    && Boolean(adBlocker.recoveredNote)
    && isCssZoomedBrowserSurface()
    && visible;
  const blockerInDock = showAdBlockerCard || showAdBlockerRecovered;

  // A timed card's ask needs a person at this window (`sponsoredPresence.ts`). The ask at the send and the
  // reply's ask (its proof) never do: they are as before timed cards, whatever the settings.
  // Allow timed cards for active `freeModelChat` when `cardRules.timed` is set (and fall back to 15 min so
  // long Free Models turns still refresh while active; if the server answers `off`, `TIMED_STOPS` halts cleanly).
  const presenceMs = cardRules?.timed
    ? cardRules.activeMinutes * 60_000
    : pausedRecovery ? FREE_MODEL_ACTIVE_FALLBACK_MS : null;
  const timedEveryMs = cardRules?.timed
    ? cardRules.timed.everyMinutes * 60_000
    : pausedRecovery ? FREE_MODEL_TIMED_FALLBACK_MS : null;
  const allowStoppedLongTurn = Boolean(instanceId || phoneId);
  // Only scan for a finished reply between turns.
  const turn = useMemo(
    () => {
      if (turnActive) return null;
      if (cliTurn === undefined) return lastFinishedTurn(events, { pausedRecovery, allowStoppedLongTurn });
      if (!cliTurn?.endedAt || (cliTurn.stopped && cliTurn.endedAt - cliTurn.submittedAt < SPONSORED_STOPPED_MIN_MS)) return null;
      return { turnId: cliTurn.turnId, finishedAt: cliTurn.endedAt, startedAt: cliTurn.submittedAt, messages: [], stopped: cliTurn.stopped };
    },
    [cliTurn, events, turnActive, pausedRecovery, allowStoppedLongTurn],
  );
  const fresh = turn != null && Date.now() - turn.finishedAt < SPONSORED_TURN_FRESH_MS;
  const turnKey = turn ? `${sessionId}:${turn.turnId}` : null;
  // The ask made when this turn's message was sent is still on its way: the ask at its end waits.
  useSentAskVersion();
  const sendRunning = turnKey !== null && sentAsks.get(turnKey) === true;
  // The turn running now: its card is asked for at once, in parallel with the model, while the window and
  // pane are visible (parked background tabs rely on turn-end prefetch instead of burning send quota).
  const runningSent = useMemo(() => {
    if (!turnActive) return null;
    return cliTurn ? { turnId: cliTurn.turnId, index: -1 } : sentTurn(events);
  }, [cliTurn, events, turnActive]);
  const activeSentKey = runningSent?.turnId ? `${sessionId}:${runningSent.turnId}` : null;
  const mayAskAtSend = turnActive && consent === "granted" && visible && !(noticeDelivers && noticeDue);
  // Distinguish a deferred send from a real no-fill without logging messages or ad contents.
  const waitingFor = !turnActive || (activeSentKey && sentAsks.has(activeSentKey)) ? null : !visible ? "hidden" : !runningSent ? "message"
    : !activeSentKey ? "turn_id" : !mayAskAtSend ? "notice" : null;
  useEffect(() => {
    if (pausedRecovery && waitingFor) logRendererDebugEvent("renderer.sponsored.send_wait", { sessionId, waitingFor });
  }, [pausedRecovery, sessionId, waitingFor]);
  const [hidden, setHidden] = useState(() => (turnKey ? hiddenSponsoredKeys.has(turnKey) : false));
  useEffect(() => setHidden(turnKey ? hiddenSponsoredKeys.has(turnKey) : false), [turnKey]);
  const [notice, setNotice] = useState(() => (turnKey ? noticeTurns.get(turnKey) : undefined));
  useEffect(() => setNotice(turnKey ? noticeTurns.get(turnKey) : undefined), [turnKey]);

  // The latest finished reply (or Send-displayed turn), kept while the next one runs.
  const [lastTurnKey, setLastTurnKey] = useState<string | null>(null);
  useEffect(() => {
    if (turnKey) setLastTurnKey(turnKey);
  }, [turnKey]);

  // Hydrate synchronously ONLY from ads this surface already claimed (`markTurnShown` or immediate Send display),
  // including when an active chat remounts while its Send turn is still running.
  // The claim must change the effect's key when a send settles after a remount or a visibility change.
  // If the reply finished before the Send answer, wake the reader when that
  // answer lands, even though the finished turn's key has not changed.
  const hydrateKey = sendRunning ? null : turnKey ?? (activeSentKey && sendClaims.has(activeSentKey) ? activeSentKey : null);
  const [ad, setAd] = useState<{ key: string; turnId: string; format: CloudSponsoredFormat; ad: CloudSponsoredAd } | null>(() => {
    if (blockerInDock || !hydrateKey || hiddenSponsoredKeys.has(hydrateKey) || (noticeDelivers && noticeDue)) return null;
    const initialFormat = askedFormats.get(hydrateKey) ?? (turnKey ? format : "above_prompt");
    const ready = getReadyAd(hydrateKey, initialFormat);
    return ready ? { key: hydrateKey, turnId: turn?.turnId ?? runningSent?.turnId ?? ready.turnId, format: ready.format, ad: ready.ad } : null;
  });

  // Where the card draws: the dock, the reply's end, or (no such place in this pane) under the reply.
  const outlets = useContext(SponsoredOutletsContext);
  const dock = useSponsoredOutlet(outlets, outlets ? "dock" : null, null);
  const turnFormat = (turnKey ? askedFormats.get(turnKey) : (turnActive && ad ? ad.format : undefined)) ?? format;
  const wantedPlace = !outlets || turnFormat === "below_reply" ? null : turnFormat === "above_prompt" ? "dock" : "inline";
  const target = useSponsoredOutlet(outlets, wantedPlace, turn?.turnId ?? null);
  // A reply that ends without text (a tool call last) has no end to draw into: its card goes under the
  // reply, and stays there even if an end mounts later. One not asked for yet is asked as a card under
  // the reply; one asked inline when its message was sent stays the inline line, drawn under the reply.
  const [noInlineHost, setNoInlineHost] = useState<string | null>(null);
  useEffect(() => {
    if (target && turnKey && wantedPlace === "inline") {
      inlineHostSeen.add(turnKey);
      evictOldest(inlineHostSeen, ANSWER_CACHE_LIMIT);
    }
  }, [target, turnKey, wantedPlace]);
  useEffect(() => {
    // Only while the reply's end never mounted: an inline card shown there waits for it to scroll back in.
    // While viewing a detached historical slice, the latest reply is off-screen on purpose — never fall back to below_reply.
    if (tailDetached || wantedPlace !== "inline" || target || !turnKey || belowReplyTurns.has(turnKey) || inlineHostSeen.has(turnKey)) return;
    const timer = window.setTimeout(() => {
      belowReplyTurns.add(turnKey);
      evictOldest(belowReplyTurns, ANSWER_CACHE_LIMIT);
      setNoInlineHost(turnKey);
    }, INLINE_HOST_WAIT_MS);
    return () => window.clearTimeout(timer);
  }, [tailDetached, wantedPlace, target, turnKey]);
  const fellBack = turnKey !== null && (noInlineHost === turnKey || belowReplyTurns.has(turnKey));
  const place = wantedPlace === "inline" && fellBack ? null : wantedPlace;
  const shownFormat: CloudSponsoredFormat = place ? turnFormat : (turnKey ? askedFormats.get(turnKey) : undefined) ?? "below_reply";
  const targetReady = place === null || target !== null;

  // A card shows only while its place is on screen: under the reply (the
  // region, card included), the reply's end (the outlet itself), or the dock,
  // which is on screen while the pane is.
  const regionRef = useRef<HTMLDivElement | null>(null);
  const targetRef = useMemo(() => ({ current: target }), [target]);
  const wanted = fresh && !hidden && visible;
  const onScreen = useOnScreen(regionRef, 0, wanted && !tailDetached) && !tailDetached;
  const targetOnScreen = useOnScreen(targetRef, 0, wanted && !tailDetached && place === "inline") && !tailDetached;
  const seen = place === "dock" ? wanted : place === "inline" ? targetOnScreen : onScreen;

  // Someone is watching this computer's chat: the Index may answer its agents.
  // Shown only until a no (see `SponsoredReplySlot`), so it reports while unanswered too (`useSponsoredViewer`).
  useSponsoredViewer(viewerInstanceId, visible);

  // One sponsored card on screen in the whole window. A pane whose place
  // another card holds doesn't even ask at the reply's end: its card could
  // never show. Send can still warm an answer while another card holds the place.
  const slotId = useId();
  const holder = useSponsoredPlaceHolder();
  // A routed card holds the place yielding (`SponsoredRoutedSlot`): this chat's own card comes first.
  const placeFree = useSponsoredPlaceFree(slotId);

  const mountedRef = useRef(true);
  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
    };
  }, []);

  // The card asked for when the turn's message is sent, in parallel with the model:
  // across ALL ad-supported surfaces (DAEX Free Models, Cloud computers, Cloud iPhone chats),
  // when `visible && placeFree && format !== "inline"` and the dock outlet is present, ask with
  // `displayNow: true` + `format: "above_prompt"` and paint it immediately in the dock while the
  // turn runs! Keeping the exact same card & key when the turn finishes prevents flicker and duplicate impressions.
  const sendFormat: CloudSponsoredFormat = !outlets || format === "below_reply" ? "below_reply" : format;
  const sentRef = useRef({ sent: runningSent, events });
  sentRef.current = { sent: runningSent, events };
  // Once per turn (`sentAsks`): a turn with no id at its send, or one already asked for, is done here.
  useEffect(() => {
    const { sent, events: sentEvents } = sentRef.current;
    if ((cli && !dock) || !mayAskAtSend || !sent?.turnId || !activeSentKey) return;
    const key = activeSentKey;
    const sentTurnId = sent.turnId;
    if (sentAsks.has(key)) return;
    const askAd = window.ade?.cloud?.sponsoredAd;
    if (!askAd) return;
    const generation = cloudAccountGeneration();
    // A chat switch can both attach this dock and release the previous pane's slot after render.
    const canDisplayAtSend = !blockerInDock && format !== "inline" && outlets?.dock() != null && sponsoredPlaceFreeNow(slotId);
    const resolvedFormat: CloudSponsoredFormat = canDisplayAtSend
      ? "above_prompt"
      : (askedFormats.get(key) ?? sendFormat);
    noteAsked(key, resolvedFormat);
    noteSentAsk(key, true);
    const payload = {
      instanceId,
      ...(phoneId ? { phoneId } : {}),
      chatId: sessionId,
      turnId: sentTurnId,
      phase: "send" as const,
      ...(canDisplayAtSend ? { displayNow: true } : {}),
      ...(pausedRecovery ? { freeModels: true } : {}),
      messages: cli ? [] : sentMessageText(sentEvents, sent),
      device: sponsoredDevice(),
      format: cli ? "cli_top" as const : resolvedFormat,
      surface: sponsoredSurface(),
      renderer: "web1" as const,
    };
    const stillAllowed = () => cloudAccountGeneration() === generation
      && (!pausedRecovery || cloudAccountNow()?.freeModels?.consent === "granted");
    const runSendAsk = async (): Promise<CloudSponsoredAdAnswer> => {
      // A launch can beat its first viewer report. Check again after each
      // wait, before sending any chat text under a changed grant or account.
      if (pausedRecovery) await noteFreeModelChatSend(sessionId);
      if (!stillAllowed()) return { ad: null, reason: "consent" };
      const first = await askAd(payload);
      if (pausedRecovery && stillAllowed() && !first.ad && (first.reason === "no_fill" || first.reason === "not_cloud")) {
        await noteFreeModelChatSend(sessionId, { force: true });
        if (stillAllowed()) return askAd(payload);
      }
      return first;
    };
    void runSendAsk().catch((): CloudSponsoredAdAnswer => ({ ad: null, reason: "unavailable" })).then((answer) => {
      if (cloudAccountGeneration() !== generation) return;
      if (!stillAllowed()) {
        noteSentAsk(key, false);
        return;
      }
      if (pausedRecovery) {
        logRendererDebugEvent("renderer.sponsored.send_result", {
          sessionId, turnId: sentTurnId, displayNow: canDisplayAtSend, format: resolvedFormat,
          result: answer.ad ? "filled" : answer.reason,
        });
      }
      settleSend(sessionId, sentTurnId, canDisplayAtSend, answer);
      // Refresh a paused or slowed meter as soon as the server has processed the request.
      if (pausedRecovery && cloudAccountNow()?.freeModels?.throttle) refreshCloudAccount();
    });
  }, [cli, dock, mayAskAtSend, blockerInDock, activeSentKey, sessionId, instanceId, phoneId, format, sendFormat, pausedRecovery, outlets, slotId]);

  // Quiet background turn-end pre-fetch: if a turn finishes (even in a background pane, a `claude-idle-*`
  // continuation, Codex, or after `phase: "send"` got `no_fill_send`), warm D1 now without writing proofs,
  // marking `shown_by`, or painting before this surface claims it on screen.
  useEffect(() => {
    if (cli || consent !== "granted" || !fresh || !turn || !turnKey || sendRunning || hidden || notice !== undefined) return;
    if (noticeDelivers && noticeDue) return;
    const prefetchFormat = askedFormats.get(turnKey) ?? shownFormat;
    if (getReadyAd(turnKey, prefetchFormat)) return;
    if (visible && seen && targetReady && placeFree) return; // Visible reply ask below runs directly right now.
    void prefetchTurnAd({
      instanceId,
      phoneId,
      chatId: sessionId,
      turnId: turn.turnId,
      messages: turn.messages,
      format: prefetchFormat,
      stopped: turn.stopped,
      turnStartedAt: turn.startedAt,
    });
  }, [cli, consent, fresh, turn, turnKey, sendRunning, hidden, notice, noticeDelivers, noticeDue, shownFormat, visible, seen, targetReady, placeFree, instanceId, phoneId, sessionId]);

  // The card renderer's code loads once a chat that can show a card is open, not when the first card comes.
  useEffect(() => {
    if (consent === "granted" && format !== "inline") preloadGravityRenderer();
  }, [consent, format]);

  useEffect(() => {
    if (blockerInDock || !hydrateKey || hiddenSponsoredKeys.has(hydrateKey) || (noticeDelivers && noticeDue)) return;
    if (!turnKey && (!visible || !placeFree || dock === null)) return;
    const hydrateFormat = turnKey ? shownFormat : (askedFormats.get(hydrateKey) ?? "above_prompt");
    const ready = getReadyAd(hydrateKey, hydrateFormat);
    if (ready) {
      // Only the showing effect takes the placement, once the card is in state.
      if (!turnKey && !sponsoredPlaceFreeNow(slotId)) return;
      setAd((current) => (current?.key === hydrateKey ? current : { key: hydrateKey, turnId: turn?.turnId ?? runningSent?.turnId ?? ready.turnId, format: ready.format, ad: ready.ad }));
      if (!turnKey) setLastTurnKey(hydrateKey);
    }
  }, [turnKey, turn?.turnId, blockerInDock, hydrateKey, runningSent?.turnId, hidden, visible, placeFree, dock, slotId, shownFormat, noticeDelivers, noticeDue]);
  // A running turn's timed card (`phase: "timed"`), under the server's key; see the timed ask below.
  const [timedAd, setTimedAd] = useState<{ key: string; ad: CloudSponsoredAd } | null>(null);
  // The reply that delivered the notice (module-wide, for every pane); this state only redraws on it.
  const [, setDeliveredOn] = useState<string | null>(null);
  useEffect(() => {
    if (adBlocker.recoveredNote && (turnActive || freeModelsThrottle !== "paused")) {
      clearAdBlockRecoveredNote();
    }
  }, [adBlocker.recoveredNote, turnActive, freeModelsThrottle]);

  // A chat's first reply can be asked about before its computer saved the
  // chat's copy (`not_cloud`): fast progressive retries before giving up.
  const [notCloudRetry, setNotCloudRetry] = useState<{ key: string; attempt: number }>({ key: "", attempt: 0 });
  useEffect(() => {
    const claimedAtSend = turnKey !== null && sendClaims.has(turnKey);
    // Keep reply-end accounting (Pricing v3 proof + v3-off completion marker) active even when
    // the ad-blocker card is showing due to blocked impression beacons after a successful Send ad.
    const alreadyMounted = claimedAtSend && (mountedClaims.has(turnKey) || hiddenSponsoredKeys.has(turnKey));
    if (blockerInDock && !alreadyMounted) return;
    const canAskReplyEnd = alreadyMounted
      ? Boolean(fresh && visible)
      : Boolean(wanted && seen && targetReady && placeFree);
    if (consent !== "granted" || notice !== undefined || !canAskReplyEnd || !turn || !turnKey || sendRunning) return;
    const askAd = window.ade?.cloud?.sponsoredAd;
    if (!askAd) return;
    let live = true;
    let timer: number | null = null;
    // The first reply asked while the notice is due delivers it: it shows the notice, whatever the answer.
    if (noticeDelivers && noticeDue && noticeDeliveryTurn() === null) {
      noticeDelivery = { generation: cloudAccountGeneration(), turnKey };
      setDeliveredOn(turnKey);
    }
    const delivering = noticeDelivers && noticeDeliveryTurn() === turnKey;
    if (!answers.has(turnKey)) noteChatCardAnchor(sessionId);
    noteAsked(turnKey, shownFormat);
    const askedFormat = askedFormats.get(turnKey) ?? shownFormat;
    const input = {
      instanceId,
      ...(phoneId ? { phoneId } : {}),
      // A phone that ended before this turn began backs no card (the server's 2-hour grace is for a turn it was live in).
      // Sent with or without a phone: the server may find the chat's ended phone itself after this window forgot it.
      ...(turn.startedAt > 0 ? { turnStartedAt: turn.startedAt } : {}),
      chatId: sessionId,
      turnId: turn.turnId,
      ...(turn.stopped ? { stopped: true } : {}),
      messages: turn.messages,
      device: sponsoredDevice(),
      format: cli ? "cli_top" as const : askedFormat,
      surface: sponsoredSurface(),
      renderer: "web1" as const,
    };
    // Asked at the reply's end as before, asked at the send/prefetch or not: this ask is the reply's ad price
    // proof and marks `shown_by` (returning in ~30 ms from D1 cache when pre-fetched, with zero Gravity call).
    void askOnce(turnKey, pausedRecovery, () => askAd(input))
      .then((answer) => {
        // A free-model chat's ad request resets the account's no-ads meter on the server:
        // read the account again so a slowed or paused note goes at once, not at the next refresh.
        if (pausedRecovery && cloudAccountNow()?.freeModels?.throttle) refreshCloudAccount();
        // The notice was delivered (or may have been, for a lost answer): read `noticeDue` again, so the
        // next reply asks for an ad.
        if (delivering) refreshCloudAccount();
        if (!live) return;
        const received = answer.ad;
        if (received && isGravityUrl(received.clickUrl)) {
          // Never pop back up a Send ad the user already dismissed with X.
          if (!hiddenSponsoredKeys.has(turnKey)) {
            rememberReadyAd(turnKey, { turnId: turn.turnId, format: askedFormat, ad: received });
            setAd((current) => (current?.key === turnKey && current.ad.id === received.id ? current : { key: turnKey, turnId: turn.turnId, format: askedFormat, ad: received }));
          }
          // The reply's own card draws: a timed card of the turn gives way to it.
          setTimedAd(null);
        } else if (answer.reason === "not_cloud") {
          const attempt = notCloudRetry.key === turnKey ? notCloudRetry.attempt : 0;
          const delay = NOT_CLOUD_RETRY_DELAYS_MS[attempt];
          if (delay != null) {
            timer = window.setTimeout(() => {
              answers.delete(turnKey);
              setNotCloudRetry({ key: turnKey, attempt: attempt + 1 });
            }, delay);
          }
        } else if (answer.reason && answer.reason !== "unavailable") {
          forgetReadyAd(turnKey);
          setAd((current) => (current?.key === turnKey ? null : current));
        }
      });
    return () => {
      live = false;
      if (timer != null) window.clearTimeout(timer);
    };
  }, [cli, blockerInDock, consent, notice, fresh, visible, wanted, seen, targetReady, placeFree, turn, turnKey, sendRunning, instanceId, phoneId, sessionId, notCloudRetry, shownFormat, pausedRecovery, noticeDelivers, noticeDue]);

  // Timed cards (`CloudSponsoredCardRules.timed`): while a turn runs in this chat and a person is here,
  // one card docked above the prompt box every so many minutes after the chat's last card request or
  // sent message. The server keeps the real spacing by its own clock (`too_soon` says when); this
  // window only asks at about the right time. One timer while a turn runs; none otherwise.
  useEffect(() => {
    // A new turn: the last turn's timed card is done; its own comes after the minutes.
    if (turnActive) setTimedAd(null);
  }, [turnActive]);
  const timedRef = useRef({ events, placeFree, cliTurn });
  timedRef.current = { events, placeFree, cliTurn };
  const mayTime = timedEveryMs != null && presenceMs != null && turnActive && consent === "granted" && visible && dock !== null && !(noticeDelivers && noticeDue);
  useEffect(() => {
    if (!mayTime || timedEveryMs == null || presenceMs == null) return;
    const askAd = window.ade?.cloud?.sponsoredAd;
    if (!askAd) return;
    const askTimed = askAd;
    let live = true;
    let timer: number | null = null;
    let cancelInput: (() => void) | null = null;
    let cancelSent: (() => void) | null = null;
    const later = (inMs: number) => {
      timer = window.setTimeout(fire, Math.max(1_000, inMs));
    };
    function fire() {
      timer = null;
      cancelSent?.();
      cancelSent = null;
      if (!live || timedEveryMs == null || presenceMs == null) return;
      const { events: now, placeFree: free } = timedRef.current;
      const current = timedRef.current.cliTurn;
      const running = current ? { turnId: current.turnId, index: -1 } : sentTurn(now);
      if (!running) return later(TIMED_RETRY_MS);
      // A turn that named no id has no ask at its send on the server: no timed card in it.
      if (!running.turnId) return;
      const turnId = running.turnId;
      const sendKey = `${sessionId}:${turnId}`;
      // The turn's `no_turn` answers used up: none more in it, whatever restarts this effect.
      if ((timedNoTurn.get(sendKey) ?? 0) > TIMED_NO_TURN_TRIES) return;
      // Never before this window's ask at the turn's send was answered: that ask is what the server's timed
      // claim looks for, and one that has not gone yet (its turn not named yet) still may.
      if (sentAsks.get(sendKey) !== false) {
        cancelSent = subscribeSentAsks(() => {
          if (sentAsks.get(sendKey) !== false) return;
          if (timer != null) window.clearTimeout(timer);
          fire();
        });
        return later(TIMED_RETRY_MS);
      }
      // The minutes count from the turn's own start (its first message, from the chat's events) or the chat's
      // last card request in this window, whichever is later; the server's own clock decides (`too_soon`).
      const due = timedDueIn(chatCardAnchor(sessionId), current?.submittedAt ?? turnStartedAt(now, running), timedEveryMs, Date.now());
      if (due > 0) return later(due);
      if (!personActiveWithin(presenceMs)) {
        cancelInput = onNextInput(() => {
          cancelInput = null;
          fire();
        });
        return;
      }
      if (!free) return later(TIMED_RETRY_MS);
      void askTimed({
        instanceId,
        ...(phoneId ? { phoneId } : {}),
        chatId: sessionId,
        turnId,
        phase: "timed",
        messages: current ? [] : runningTurnMessages(now, running),
        device: sponsoredDevice(),
        format: current ? "cli_top" : "above_prompt",
        surface: sponsoredSurface(),
        renderer: "web1",
      })
        .then((answer): CloudSponsoredAdAnswer | null => answer, () => null)
        .then((answer) => {
          // A free-model chat's card request starts the account's no-ads meter over on the server.
          if (answer && pausedRecovery && cloudAccountNow()?.freeModels?.throttle) refreshCloudAccount();
          if (!live || timedEveryMs == null) return;
          // `no_turn` is not the turn's last word: the server may not have its send yet (`TIMED_NO_TURN_TRIES`).
          const noTurnTries = answer?.reason === "no_turn" ? (timedNoTurn.get(sendKey) ?? 0) + 1 : 0;
          if (noTurnTries > 0) {
            timedNoTurn.delete(sendKey);
            timedNoTurn.set(sendKey, noTurnTries);
            evictOldest(timedNoTurn, ANSWER_CACHE_LIMIT);
          }
          const next = timedNext(answer, TIMED_STOPS, timedEveryMs, Date.now(), noTurnTries);
          if (next.anchor != null) noteChatCardAnchor(sessionId, next.anchor);
          if (answer?.ad && answer.key && isGravityUrl(answer.ad.clickUrl)) setTimedAd({ key: answer.key, ad: answer.ad });
          if (next.stop) return;
          if (next.retryInMs != null) return later(next.retryInMs);
          fire();
        });
    }
    fire();
    return () => {
      live = false;
      if (timer != null) window.clearTimeout(timer);
      cancelInput?.();
      cancelSent?.();
    };
  }, [mayTime, timedEveryMs, presenceMs, sessionId, instanceId, phoneId, pausedRecovery]);
  const timedHideKey = timedAd ? `${sessionId}:${timedAd.key}` : null;
  // Only while its turn runs: the turn's end leaves the place to the reply's own card.
  const timedShows = timedAd !== null && turnActive && dock !== null && visible && timedHideKey !== null && !hiddenSponsoredKeys.has(timedHideKey);

  // Send and reply-end can return the same creative. Leave a failed one
  // out of placement decisions even when the reply rehydrates it from cache.
  const [failedReply, setFailedReply] = useState<{ key: string; id: string } | null>(null);
  const renderable = ad !== null && (ad.key !== failedReply?.key || ad.ad.id !== failedReply.id);
  const adShown = renderable && ad.key === turnKey && ad.format === shownFormat;
  const told = pricingV3
    ? adsNotice !== null && (!noticeDelivers || (turnKey !== null && turnKey === noticeDeliveryTurn()))
    : startsOn && consent === null;
  const noticeShowing = pricingV3 ? told : notice === undefined ? told : notice === false && (told || consent === "granted");
  const asking = !pricingV3 && consent === null && !startsOn && notice !== true;
  const latestPlacement = useRef({ visible, turnKey, activeSentKey });
  latestPlacement.current = { visible, turnKey, activeSentKey };
  const handleRecheckAdBlock = () => {
    const askAd = window.ade?.cloud?.sponsoredAd;
    if (!askAd) return;
    const generation = cloudAccountGeneration();
    const consentHolds = () => !pausedRecovery || cloudAccountNow()?.freeModels?.consent === "granted";
    const blockDetails = getSponsoredAdBlockDetails();
    void recheckSponsoredAdBlock(async () => {
      const probeFormat: CloudSponsoredFormat = dock && format !== "inline" ? "above_prompt" : shownFormat;
      const probe = await askAd({
        instanceId,
        ...(phoneId ? { phoneId } : {}),
        chatId: sessionId,
        turnId: "probe:adblock",
        messages: [],
        device: sponsoredDevice(),
        format: cli ? "cli_top" : probeFormat,
        surface: sponsoredSurface(),
        renderer: "web1",
      }).catch((): CloudSponsoredAdAnswer => ({ ad: null, reason: "unavailable" }));
      if (probe.reason === "unavailable") return false;
      if (cloudAccountGeneration() !== generation) return false;
      // When detection was triggered by blocked Gravity impression beacons, re-probe that exact blocked
      // beacon URL (which never reached Gravity when blocked) instead of `/favicon.ico`, so path-based
      // filter rules are genuinely re-tested without double-counting.
      if (blockDetails.source === "beacon" && blockDetails.beaconUrl && isGravityUrl(blockDetails.beaconUrl)) {
        const beaconDelivered = await fetch(blockDetails.beaconUrl, {
          mode: "no-cors",
          credentials: "omit",
          cache: "no-store",
        }).then(() => true, () => false);
        if (!beaconDelivered || cloudAccountGeneration() !== generation) return false;
      }

      // The probe and beacon can outlast a pane, account, or turn. A successful
      // probe clears the warning, but cannot claim a card for stale chat text.
      const live = latestPlacement.current;
      if (!mountedRef.current || !live.visible || document.hidden || live.turnKey !== turnKey
        || live.activeSentKey !== activeSentKey || !consentHolds()) return true;
      const wasPaused = freeModelsThrottle === "paused" || cloudAccountNow()?.freeModels?.throttle === "paused";
      if (wasPaused) {
        if (turn?.turnId) {
          const realKey = `${sessionId}:${turn.turnId}`;
          if (!answers.has(realKey) && sponsoredPlaceFreeNow(slotId)) {
            const realFormat = askedFormats.get(realKey) ?? probeFormat;
            noteAsked(realKey, realFormat);
            const answer = await askOnce(realKey, pausedRecovery, () => askAd({
              instanceId,
              ...(phoneId ? { phoneId } : {}),
              ...(turn.startedAt > 0 ? { turnStartedAt: turn.startedAt } : {}),
              chatId: sessionId,
              turnId: turn.turnId,
              ...(turn.stopped ? { stopped: true } : {}),
              messages: turn.messages,
              device: sponsoredDevice(),
              format: cli ? "cli_top" : realFormat,
              surface: sponsoredSurface(),
              renderer: "web1",
            }));
            if (cloudAccountGeneration() !== generation) return false;
            if (!consentHolds()) return true;
            if (mountedRef.current && latestPlacement.current.turnKey === realKey
              && answer.ad && isGravityUrl(answer.ad.clickUrl) && !hiddenSponsoredKeys.has(realKey)) {
              rememberReadyAd(realKey, { turnId: turn.turnId, format: realFormat, ad: answer.ad });
              setAd({ key: realKey, turnId: turn.turnId, format: realFormat, ad: answer.ad });
              setLastTurnKey(realKey);
            }
          }
        } else if (runningSent?.turnId) {
          const realKey = `${sessionId}:${runningSent.turnId}`;
          if (!sentAsks.has(realKey)) {
            const canDisplay = format !== "inline" && outlets?.dock() != null && sponsoredPlaceFreeNow(slotId);
            const realFormat: CloudSponsoredFormat = canDisplay ? "above_prompt" : (askedFormats.get(realKey) ?? sendFormat);
            noteAsked(realKey, realFormat);
            noteSentAsk(realKey, true);
            const answer = await askAd({
              instanceId,
              ...(phoneId ? { phoneId } : {}),
              chatId: sessionId,
              turnId: runningSent.turnId,
              phase: "send",
              ...(canDisplay ? { displayNow: true } : {}),
              ...(pausedRecovery ? { freeModels: true } : {}),
              messages: cli ? [] : sentMessageText(events, runningSent),
              device: sponsoredDevice(),
              format: cli ? "cli_top" : realFormat,
              surface: sponsoredSurface(),
              renderer: "web1",
            }).catch((): CloudSponsoredAdAnswer => ({ ad: null, reason: "unavailable" }));
            if (cloudAccountGeneration() !== generation) return false;
            if (!consentHolds()) {
              noteSentAsk(realKey, false);
              return true;
            }
            settleSend(sessionId, runningSent.turnId, canDisplay, answer);
          }
        }

        const freshAccount = await refreshCloudAccountNow().catch(() => null);
        if (cloudAccountGeneration() !== generation) return false;
        const stillPaused = (freshAccount ?? cloudAccountNow())?.freeModels?.throttle === "paused";
        if (stillPaused) return "needs_next_message";
      } else if (pausedRecovery && freeModelsThrottle) {
        await refreshCloudAccountNow().catch(() => null);
      }
      return true;
    });
  };

  let showing: "consent" | "ad" | "timed" | null = null;
  if (!showAdBlockerCard && !showAdBlockerRecovered) {
    // The question and the notice are always under the reply.
    if (wanted && onScreen && (asking || noticeShowing)) showing = "consent";
    else if (wanted && seen && adShown && targetReady) showing = "ad";
    // A running turn's timed card, docked until the next one replaces it, it is hidden, or the turn ends.
    else if (timedShows) showing = "timed";
    // The Send card (or previous turn's docked card) stays cleanly in the dock while the turn runs.
    else if (
      place === "dock"
      && turnActive
      && target
      && visible
      && renderable
      && ad.format === "above_prompt"
      && (ad.key === activeSentKey || ad.key === lastTurnKey)
      && !hiddenSponsoredKeys.has(ad.key)
    ) showing = "ad";
  }

  // A reply's or a timed card names itself: a routed card may take its place once it was on screen a while.
  const shownCard = showing === "ad" ? ad?.key ?? null : showing === "timed" ? timedHideKey : null;
  useEffect(() => {
    if (showing) holdSponsoredPlace(slotId, { card: shownCard });
    else releaseSponsoredPlace(slotId);
  }, [showing, shownCard, slotId, holder]);
  useEffect(() => () => releaseSponsoredPlace(slotId), [slotId]);
  const holds = holder === slotId;
  useEffect(() => {
    if (holds && showing === "ad" && shownCard && sendClaims.has(shownCard)) {
      mountedClaims.add(shownCard);
      evictOldest(mountedClaims, ANSWER_CACHE_LIMIT);
    }
  }, [holds, showing, shownCard]);

  // The notice, shown: saved once (so cards and free Small follow on every machine), and kept on this reply.
  useEffect(() => {
    if (!holds || showing !== "consent" || !turnKey) return;
    // Counted by the card on screen: Pricing v3's card is a notice only where ads start on, else the
    // question; the old card is the notice while it shows (it stays after the account saves it).
    const noticeCard = pricingV3 ? adsNotice?.view.startsOn === true : noticeShowing;
    captureCloudAds(noticeCard ? { action: "ads_notice_shown", outcome: "starts_on" } : { action: "ads_question_shown", outcome: "ask_first" });
    if (!told) return;
    if (!noticeTurns.has(turnKey)) {
      noticeTurns.set(turnKey, false);
      evictOldest(noticeTurns, ANSWER_CACHE_LIMIT);
      setNotice(false);
    }
    // Pricing v3 saves only the person's answer (`noticeSeen`), never the showing.
    if (!pricingV3) noteSponsoredNoticeShown();
  }, [holds, showing, told, turnKey, pricingV3, adsNotice?.view.startsOn, noticeShowing]);
  const dismissNotice = () => {
    if (!turnKey) return;
    noticeTurns.set(turnKey, true);
    setNotice(true);
  };

  const hide = () => {
    if (!ad) return;
    const key = ad.key;
    hiddenSponsoredKeys.add(key);
    forgetReadyAd(key);
    setHidden(true);
    setAd((current) => (current?.key === key ? null : current));
    // Counted once per reply for the formats' A/B test; nothing else is sent.
    void window.ade?.cloud?.sponsoredHide?.({ chatId: sessionId, turnId: ad.turnId }).catch(() => undefined);
  };
  const hideTimed = () => {
    if (!timedAd || !timedHideKey) return;
    hiddenSponsoredKeys.add(timedHideKey);
    setTimedAd(null);
    // Kept under the server's key, so the hide names it.
    void window.ade?.cloud?.sponsoredHide?.({ chatId: sessionId, turnId: timedAd.key }).catch(() => undefined);
  };

  const replyWhy = whyContextFor({ freeModels: pausedRecovery, instanceId, phoneId, runner: isRunner, timed: false, chatId: sessionId, chatTitle });
  const timedWhy = whyContextFor({ freeModels: pausedRecovery, instanceId, phoneId, runner: isRunner, timed: true, chatId: sessionId, chatTitle });

  let card: React.ReactNode = null;
  const gravityAd = ad?.ad.gravity;
  if (showAdBlockerCard) {
    const blockerCard = (
      <SponsoredAdBlockerCard
        checking={adBlocker.checking}
        stillBlocked={adBlocker.stillBlocked}
        onRecheck={handleRecheckAdBlock}
      />
    );
    card = dock ? createPortal(blockerCard, dock) : blockerCard;
  } else if (showAdBlockerRecovered && adBlocker.recoveredNote) {
    const recoveredCard = (
      <SponsoredAdBlockerRecoveredCard
        message={adBlocker.recoveredNote}
        onDismiss={clearAdBlockRecoveredNote}
      />
    );
    card = dock ? createPortal(recoveredCard, dock) : recoveredCard;
  } else if (holds && showing === "ad" && ad) {
    if (ad.format === "inline") {
      // The inline format is ADE's own linked sentence at the reply's end, never a card.
      card = <SponsoredInlineLine key={ad.ad.id} ad={ad.ad} test={test} onHide={hide} whyContext={replyWhy} />;
    } else if (gravityAd && isGravityUrl(gravityAd.clickUrl)) {
      // Gravity's own renderer and design, in the card's place.
      card = <SponsoredGravityCard key={ad.ad.id} adId={ad.ad.id} ad={gravityAd} place={GRAVITY_PLACE[ad.format]} brand={ad.ad.brand}
        onRenderFailure={() => setFailedReply({ key: ad.key, id: ad.ad.id })}
        onHide={hide} whyContext={replyWhy} feedback={{ chatId: sessionId, turnId: ad.turnId }} />;
    } else if (ad.format === "above_prompt") {
      // Docked native card above the composer.
      card = <SponsoredDockCard key={ad.ad.id} ad={ad.ad} test={test} onHide={hide} whyContext={replyWhy} />;
    } else {
      card = <SponsoredAdCard key={ad.ad.id} ad={ad.ad} test={test} onHide={hide} whyContext={replyWhy} />;
    }
  } else if (holds && showing === "timed" && timedAd && dock) {
    const timedGravity = timedAd.ad.gravity;
    card = createPortal(
      timedGravity && isGravityUrl(timedGravity.clickUrl)
        ? <SponsoredGravityCard key={timedAd.ad.id} adId={timedAd.ad.id} ad={timedGravity} place="bottom_page" brand={timedAd.ad.brand}
            onRenderFailure={() => setTimedAd((current) => current === timedAd ? null : current)}
            onHide={hideTimed} whyContext={timedWhy} feedback={{ chatId: sessionId, turnId: timedAd.key }} />
        : <SponsoredDockCard key={timedAd.ad.id} ad={timedAd.ad} test={test} onHide={hideTimed} whyContext={timedWhy} />,
      dock,
    );
  }

  return (
    <div ref={regionRef} className={tailDetached ? undefined : "w-full max-w-[var(--chat-content-width,52rem)]"}>
      {tailDetached ? null : <div aria-hidden className="h-px w-full" />}
      {!showAdBlockerCard && !showAdBlockerRecovered && !tailDetached && holds && showing === "consent" && adsNotice ? (
        <CloudAdsNoticeCard view={adsNotice.view} account={adsNotice.account} />
      ) : !showAdBlockerCard && !showAdBlockerRecovered && !tailDetached && holds && showing === "consent" ? (
        <SponsoredConsentCard smallNeedsCards={smallNeedsCards} confirmYes={confirmYes} format={shownFormat} notice={noticeShowing} onDismiss={dismissNotice} />
      ) : null}
      {showAdBlockerCard || showAdBlockerRecovered
        ? (!tailDetached || dock ? card : null)
        : card && showing === "ad" && place && target
          ? (!tailDetached || place === "dock" ? createPortal(card, target) : null)
          : !tailDetached || showing === "timed" ? card : null}
    </div>
  );
}
