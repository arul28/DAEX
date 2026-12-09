import { useCallback, useEffect, useRef, useState } from "react";
import { ArrowSquareOut, Check, DeviceMobile, Minus, Stop, Warning } from "@phosphor-icons/react";
import type { OpenProjectBinding } from "../../../shared/types";
import {
  CLOUD_PHONE_MAX_MINUTES,
  CLOUD_PHONE_MODELS,
  cloudPhoneDeviceOf,
  cloudPhoneIdleMinutesOf,
  cloudPhoneIdleSecondsOf,
  type CloudPhoneStatusView,
} from "../../../shared/cloudPhone";
import { ipcErrorMessage } from "../../lib/format";
import { navigateToAppTarget } from "../../lib/openExternal";
import { fixedFrameOf, fixedRect, fixedViewport } from "../../lib/webZoom";
import {
  cloudPhoneEndedWords,
  cloudPhoneIsUp,
  cloudPhoneMinutesLeft,
  CLOUD_PHONE_ALREADY_STOPPED as ALREADY_STOPPED,
  keepCloudPhoneOn,
  readCloudPhoneStatus,
  useCloudPhoneIdleCountdown,
  useCloudPhoneLive,
} from "../../state/cloudPhoneLive";
import { useCloudAccount } from "../../state/cloudAccountStore";
import { cloudAdsViewOf, cloudPhonePriceWords, cloudPricingOf, cloudRateNumber } from "../../../shared/cloudAdPriceWords";
import { cloudUnitWords } from "../../../shared/cloudUnitWords";
import { InlineErrorNotice } from "../ui/notice/InlineErrorNotice";
import { requestWorkTool } from "../terminals/workToolRequests";
import { useOpenOnlyLivePoll } from "../cloudLane/useCloudComputerStatus";
import {
  ActionDock,
  AlertBanner,
  Bento,
  CardButton,
  CardFooter,
  CopyValue,
  DuskHeader,
  HairlineRow,
  Inspector,
  InspectorGroup,
  Meter,
  RateStrip,
  type BentoTile,
} from "../cloudLane/machineCard/CloudMachineCardParts";
import { PhoneDeviceGlyph } from "../cloudLane/machineCard/CloudOsBadge";
import {
  countdownText,
  creditsPerText,
  PHONE_ABILITY_LABELS,
  PHONE_ABILITY_ORDER,
  phoneAbilityLine,
  runCostText,
  spanText,
} from "../cloudLane/machineCard/cloudMachineCardModel";
import { HeaderSheet } from "./HeaderSheet";
import { BRAND } from "../../../shared/brand";
import { formatAgo } from "../../lib/format";

/*
 * The DAEX Cloud iPhone's Dusk card: the device, its SDK and what it can do
 * on one line, the session and idle-stop bars with Keep on, the price now and
 * this session's cost, its time left, and the simulator inspector. Opened
 * from the top bar pill (`CloudIphoneTopBarButton`) or from the mark of a
 * session that drives the phone (`SessionToolUseMarks`). It never names who
 * runs the phone (`CloudPhoneStatusView` has no provider).
 */

/** The sheet's width. */
const SHEET_WIDTH_PX = 392;
/** About the sheet's height with a live phone: below this much room it hangs above its button when there is more room there. */
const SHEET_TALL_PX = 420;
/** The gap between the button and the sheet, and between the sheet and the window's edge. */
const SHEET_GAP_PX = 6;
const SHEET_EDGE_PX = 8;

/**
 * Where the sheet hangs: under its button (`top`) or over it (`bottom`), by
 * its right edge or its left one, never taller than the room there.
 */
export type CloudIphoneSheetPos = {
  top?: number;
  bottom?: number;
  right?: number;
  left?: number;
  maxHeight: number;
};

/** Where the phone's sheet hangs: under the button that opened it, or over it near the window's bottom. */
export function useCloudIphoneSheetAnchor() {
  const [pos, setPos] = useState<CloudIphoneSheetPos | null>(null);
  const buttonRef = useRef<HTMLButtonElement | null>(null);
  const close = useCallback(() => setPos(null), []);
  const toggle = useCallback(() => {
    const el = buttonRef.current;
    if (!el) return;
    setPos((current) => {
      if (current) return null;
      // Hangs under the button, in the viewport frame the sheet is written in:
      // right-aligned to it, or left-aligned where that would leave the screen
      // (a mark on a Work row, at the window's left).
      const frame = fixedFrameOf(null);
      const rect = fixedRect(frame, el.getBoundingClientRect());
      const viewport = fixedViewport(frame);
      const horizontal = rect.right < SHEET_WIDTH_PX + SHEET_EDGE_PX
        ? { left: Math.max(SHEET_EDGE_PX, rect.left) }
        : { right: Math.max(SHEET_EDGE_PX, viewport.width - rect.right) };
      // A low Work row: over the button when the room under it is short and
      // there is more above, and never past the window's edge either way.
      const below = viewport.height - rect.bottom - SHEET_GAP_PX - SHEET_EDGE_PX;
      const above = rect.top - SHEET_GAP_PX - SHEET_EDGE_PX;
      if (below < SHEET_TALL_PX && above > below) {
        return { ...horizontal, bottom: viewport.height - rect.top + SHEET_GAP_PX, maxHeight: above };
      }
      return { ...horizontal, top: rect.bottom + SHEET_GAP_PX, maxHeight: Math.max(0, below) };
    });
  }, []);
  return { pos, open: pos != null, buttonRef, close, toggle };
}

/**
 * The phone's sheet. Opened from the top bar or from the mark of a session
 * that drives it; `inUseBy` names that session ("Fix login (Studio Mac)").
 * It reads the phone once as it opens, then every 12 seconds while the phone
 * is up and the window is visible (`useOpenOnlyLivePoll`); closed, nothing.
 */
export function CloudIphoneSheet({
  pos,
  pin,
  onClose,
  inUseBy = null,
}: {
  pos: CloudIphoneSheetPos;
  pin: OpenProjectBinding | null;
  onClose: () => void;
  inUseBy?: string | null;
}) {
  const live = useCloudPhoneLive();
  const panelRef = useRef<HTMLDivElement>(null);
  const up = cloudPhoneIsUp(live);
  const { now, stopAt, warn } = useCloudPhoneIdleCountdown(live, up, true);
  // A mark can show before any read in this window knows the phone (a chat
  // just started it): the sheet reads it once as it opens.
  const [reading, setReading] = useState<SheetRead>({ state: "loading" });
  const pinRef = useRef(pin);
  pinRef.current = pin;
  const pinKey = pin?.key ?? null;
  useEffect(() => {
    let current = true;
    setReading({ state: "loading" });
    readCloudPhoneStatus(pinRef.current).then(
      () => { if (current) setReading({ state: "done" }); },
      (caught: unknown) => { if (current) setReading({ state: "failed", error: caught instanceof Error ? ipcErrorMessage(caught) : String(caught) }); },
    );
    return () => { current = false; };
  }, [pinKey]);
  const refresh = useCallback(() => {
    void readCloudPhoneStatus(pinRef.current).catch((caught: unknown) => console.warn("[cloud] reading the cloud iPhone failed", caught));
  }, []);
  // Open-only live: only while the phone runs or starts. A read never starts a phone.
  useOpenOnlyLivePoll(refresh, up);
  return (
    <HeaderSheet
      open
      bare
      panelRef={panelRef}
      title={`${BRAND.CLOUD_NAME} iPhone`}
      width="w-[min(392px,calc(100vw_-_24px))]"
      surfaceClassName="rounded-xl border border-fg/10 bg-[color:var(--ade-shell-surface,#121019)] shadow-2xl shadow-black/45 overflow-hidden"
      panelStyle={{
        top: pos.top ?? "auto",
        bottom: pos.bottom ?? "auto",
        left: pos.left ?? "auto",
        right: pos.right ?? "auto",
        maxHeight: pos.maxHeight,
      }}
      onClose={onClose}
    >
      <div className="adecm-popover adecm-sheet" style={{ maxHeight: pos.maxHeight, width: "100%" }}>
        <CloudIphoneCard now={now} warn={warn} stopAt={stopAt} pin={pin} inUseBy={inUseBy} reading={reading} onRefresh={refresh} onDone={onClose} />
      </div>
    </HeaderSheet>
  );
}

/** The sheet's own read of the phone as it opened. */
type SheetRead = { state: "loading" } | { state: "done" } | { state: "failed"; error: string };

function CloudIphoneCard({
  now,
  warn,
  stopAt,
  pin,
  inUseBy,
  reading,
  onRefresh,
  onDone,
}: {
  now: number;
  warn: boolean;
  stopAt: number | null;
  pin: OpenProjectBinding | null;
  inUseBy: string | null;
  reading: SheetRead;
  onRefresh: () => void;
  onDone: () => void;
}) {
  const live = useCloudPhoneLive();
  const status = live.status;
  const phone = status?.phone ?? null;
  const minutes = status?.minutes ?? null;
  // The iPhone draws from the account's credits (account level, no pin).
  const account = useCloudAccount();
  const words = cloudUnitWords(account);
  const [busy, setBusy] = useState<"stop" | "keep" | null>(null);
  const [error, setError] = useState<string | null>(null);
  const device = cloudPhoneDeviceOf(phone?.device);
  const model = CLOUD_PHONE_MODELS[device];
  const toolchain = status?.toolchains?.[0] ?? null;
  const readFailed = reading.state === "failed" ? <InlineErrorNotice id="cloud_iphone.sheet_read" message={reading.error} /> : null;
  const cloudPage = () => {
    onDone();
    navigateToAppTarget({ kind: "settings", tab: "ade-cloud", anchor: "cloud-plan" });
  };
  const footer = (
    <CardFooter
      left={(
        <CardButton variant="link" onClick={cloudPage} aria-label={`Credits on the ${BRAND.CLOUD_NAME} page`}>
          {BRAND.CLOUD_NAME} page <ArrowSquareOut size={10} weight="bold" aria-hidden="true" />
        </CardButton>
      )}
    />
  );
  const sdkWords = toolchain ? `iOS ${toolchain.sdk.replace(/^iOS\s*/i, "")}` : "iOS 27";

  // Nothing known yet, or it ended: a resting header and what the read says.
  if (!phone || phone.state === "ended") {
    return (
      <div className="adecm-card" data-testid="cloud-iphone-details">
        <DuskHeader
          variant="iphone"
          resting
          badge={<PhoneDeviceGlyph device={device} size={22} />}
          title={`${BRAND.CLOUD_NAME} iPhone`}
          specs={phone ? `${model.label} · ${sdkWords}` : null}
          lane={inUseBy ? `Used by ${inUseBy}` : null}
          run={null}
          stateWord={reading.state === "loading" && !phone ? "Reading…" : "Off"}
          stateTone="asleep"
          onClose={onDone}
        />
        <div className="adecm-body">
          {!phone && reading.state === "loading" ? <p className="adecm-muted" role="status">Reading the phone…</p> : null}
          {!phone && reading.state === "done" ? <p className="adecm-muted">The phone is off. A chat that uses ios@cloud starts it.</p> : null}
          {phone ? <p className="adecm-muted">{cloudPhoneEndedWords(phone.endReason, phone)}</p> : null}
          {readFailed}
          {status ? <PhoneInspector status={status} now={now} words={words} /> : null}
          {footer}
        </div>
      </div>
    );
  }

  const starting = phone.state === "starting";
  const left = cloudPhoneMinutesLeft(live, now);
  const idleMs = cloudPhoneIdleSecondsOf(phone) * 1_000;
  const idleLeft = stopAt != null ? Math.max(0, stopAt - now) : null;
  const sessionMs = !starting && phone.readyAt ? Math.max(0, now - phone.readyAt) : 0;
  const maxMs = CLOUD_PHONE_MAX_MINUTES * 60_000;
  const pricing = cloudPricingOf(account);
  const livePrice = !starting ? pricing?.phone ?? null : null;
  const view = cloudAdsViewOf(account);
  const perMinuteMilli = livePrice?.rateMilli ?? words.phoneMilliPerMinute;
  const priceWords = cloudPhonePriceWords(account, words, phone.state === "ready");
  // A person opened its controls: they drive it now (an agent's turn end never stops it then).
  const driving = phone.personAt != null && phone.readyAt != null && phone.personAt >= phone.readyAt;
  const stoppingSoon = warn || phone.stopNotice != null;

  const act = (what: "stop" | "keep") => {
    if (busy) return;
    setBusy(what);
    setError(null);
    const call = what === "stop"
      ? window.ade.cloudPhone.stop(pin).then(() => readCloudPhoneStatus(pin)).then(() => { onDone(); return null; })
      : keepCloudPhoneOn(pin);
    void call
      .then(setError, (caught: unknown) => setError(caught instanceof Error ? ipcErrorMessage(caught) : String(caught)))
      .finally(() => setBusy(null));
  };

  const rate = livePrice
    ? {
      rate: livePrice.rateMilli <= 0 ? "Free right now" : creditsPerText(cloudRateNumber(livePrice.rateMilli, words), "min"),
      struck: view?.available && livePrice.otherRateMilli > livePrice.rateMilli ? cloudRateNumber(livePrice.otherRateMilli, words) : null,
      note: priceWords?.reason ?? null,
      reduced: view?.available === true && livePrice.now === "ad" && livePrice.otherRateMilli !== livePrice.rateMilli,
    }
    : priceWords ? { rate: priceWords.text, struck: null, note: starting ? "Charged once the phone is ready." : priceWords.reason, reduced: false } : null;

  const tiles: BentoTile[] = [];
  if (left != null && minutes) {
    tiles.push({
      key: "left",
      label: "Phone time left",
      value: `~${left} min left`,
      ratio: minutes.included > 0 ? Math.max(0, Math.min(1, left / Math.max(1, minutes.included))) : null,
      tone: left <= 10 ? "crit" : left <= 30 ? "warn" : null,
      sub: `${words.milli(left * words.phoneMilliPerMinute)} left · ${creditsPerText(cloudRateNumber(words.phoneMilliPerMinute, words), "min")}`,
    });
  }
  if (status?.chatUse) {
    tiles.push({ key: "chat", label: "This chat", value: `${spanText(status.chatUse.seconds * 1_000)} in this chat`, sub: status.chatUse.phones === 1 ? "1 phone" : `${status.chatUse.phones} phones` });
  } else if (minutes) {
    tiles.push({ key: "period", label: "This period", value: `${minutes.used} min used`, sub: `${minutes.included} min with your credits` });
  }

  return (
    <div className="adecm-card" data-testid="cloud-iphone-details">
      <DuskHeader
        variant="iphone"
        resting={false}
        badge={<PhoneDeviceGlyph device={device} size={22} />}
        title={`${BRAND.CLOUD_NAME} iPhone`}
        specs={`${model.label} · ${sdkWords}`}
        lane={inUseBy ? `In use by ${inUseBy}` : "One phone for the account"}
        run={starting
          ? (phone.queueUntil ? "Waiting for a free phone" : "Starting · ready in under a minute")
          : [driving ? "You're driving" : null, `Up ${spanText(sessionMs)}`].filter(Boolean).join(" · ")}
        runLamps={driving ? 1 : 0}
        stateWord={starting ? "Starting…" : stoppingSoon ? "Stopping soon" : "On"}
        stateTone={starting ? "waking" : stoppingSoon ? "warn" : "awake"}
        onRefresh={onRefresh}
        onClose={onDone}
      />
      <div className="adecm-body">
        {phone.stopNotice ? <AlertBanner id="stop-notice" tone="warn" icon={<Warning size={13} weight="fill" />} title={phone.stopNotice} /> : null}
        <HairlineRow
          parts={[
            toolchain ? `Xcode ${toolchain.xcode}` : null,
            toolchain ? sdkWords : null,
            toolchain ? (toolchain.buildsBeforePhone ? "Pre-phone builds (0-credit compiles)" : "Builds on the phone") : null,
          ]}
          aside={status?.abilities?.length ? <span className="adecm-hairline-text" style={{ flex: "0 1 auto", textAlign: "right" }}>{phoneAbilityLine(status.abilities)}</span> : null}
        />
        {!starting ? (
          <div className="adecm-bars">
            <div className="adecm-bar" data-tone={phone.stopNotice ? "warn" : undefined} title={`A phone runs ${CLOUD_PHONE_MAX_MINUTES / 60} hours at most; a new one starts after (its workspace stays).`}>
              <div className="adecm-bar-top"><b className="kit-num" data-face="ui">Session {spanText(sessionMs)} / {CLOUD_PHONE_MAX_MINUTES / 60}h max</b></div>
              <Meter ratio={Math.min(1, sessionMs / maxMs)} tone={phone.stopNotice ? "warn" : null} />
              <small className="kit-num" data-face="ui">{runCostText((sessionMs / 60_000) * perMinuteMilli, words)}</small>
            </div>
            <div className="adecm-bar" data-tone={warn ? "warn" : undefined} title={`It stops after ${cloudPhoneIdleMinutesOf(phone)} minutes with no command or input.`}>
              <div className="adecm-bar-top">
                <b className="kit-num" data-face="ui">{idleLeft == null ? "Idle stop: in use" : idleLeft <= 0 ? "Idle stop due now" : `Idle stop in ${countdownText(idleLeft)}`}</b>
              </div>
              <Meter ratio={idleLeft == null ? 1 : Math.min(1, idleLeft / idleMs)} tone={warn ? "warn" : null} />
              <span style={{ display: "flex", alignItems: "center", gap: 6 }}>
                <small>{cloudPhoneIdleMinutesOf(phone)} min with no input</small>
                <span className="adecm-grow" />
                <CardButton data-size="sm" disabled={busy != null} onClick={() => act("keep")}>{busy === "keep" ? "Keeping on…" : "Keep on"}</CardButton>
              </span>
            </div>
          </div>
        ) : null}
        {rate ? <RateStrip rate={rate.rate} struck={rate.struck} note={rate.note} reduced={rate.reduced} onManageAds={view?.available ? () => { onDone(); navigateToAppTarget({ kind: "settings", tab: "ade-cloud", anchor: "cloud-ads" }); } : null} /> : null}
        <Bento tiles={tiles} />
        {readFailed}
        {error ? (
          <InlineErrorNotice id="cloud_iphone.top_bar" message={error} report={error === ALREADY_STOPPED ? false : undefined} onDismiss={() => setError(null)} />
        ) : null}
        {status ? <PhoneInspector status={status} now={now} words={words} /> : null}
        <ActionDock>
          <CardButton
            variant="primary"
            onClick={() => {
              onDone();
              requestWorkTool("ios");
            }}
          >
            <DeviceMobile size={13} aria-hidden="true" />Open simulator
          </CardButton>
          <CardButton tone="danger" disabled={busy != null} onClick={() => act("stop")}>
            <Stop size={12} weight="fill" aria-hidden="true" />{busy === "stop" ? "Stopping…" : "Stop phone"}
          </CardButton>
        </ActionDock>
        {footer}
      </div>
    </div>
  );
}

/** The simulator inspector: the capability matrix, missing build tools, recent runs and the phone's id. */
function PhoneInspector({ status, now, words }: { status: CloudPhoneStatusView; now: number; words: ReturnType<typeof cloudUnitWords> }) {
  const abilities = status.abilities ?? null;
  const toolchain = status.toolchains?.[0] ?? null;
  const recent = (status.recent ?? []).slice(0, 8);
  const phone = status.phone;
  return (
    <Inspector label="Simulator inspector">
      {abilities ? (
        <section className="adecm-group" aria-label="What it can do">
          <h4>What it can do</h4>
          <ul className="adecm-matrix">
            {PHONE_ABILITY_ORDER.map((ability) => {
              const has = abilities.includes(ability);
              return (
                <li key={ability} data-has={has}>
                  {has ? <Check size={11} weight="bold" aria-hidden="true" /> : <Minus size={11} aria-hidden="true" />}
                  <span>{PHONE_ABILITY_LABELS[ability]}</span>
                  <span className="sr-only">{has ? "available" : "not on this phone"}</span>
                </li>
              );
            })}
          </ul>
        </section>
      ) : null}
      <InspectorGroup
        title="Builds"
        rows={[
          toolchain ? { label: "Toolchain", value: `Xcode ${toolchain.xcode} · ${toolchain.sdk}` } : null,
          toolchain ? { label: "Build mode", value: toolchain.buildsBeforePhone ? "Before the phone starts (compiles cost no phone time)" : "On the phone itself" } : null,
          toolchain?.lacks.length ? { label: "Not available now", value: toolchain.lacks.map((need) => (need === "metal" ? "Metal shaders" : need)).join(", "), tone: "warn" } : null,
        ]}
      />
      {recent.length ? (
        <section className="adecm-group" aria-label="Recent runs">
          <h4>Recent runs</h4>
          <ul className="adecm-runs">
            {recent.map((use, index) => (
              <li key={use.id ?? `${use.startedAt}:${index}`}>
                <span>{CLOUD_PHONE_MODELS[cloudPhoneDeviceOf(use.device)].label} · {formatAgo(use.startedAt, now)}</span>
                <span className="kit-num" data-face="ui">{use.endedAt == null ? `${use.minutes} min · running` : `${use.minutes} min`}</span>
                <span className="kit-num" data-face="ui">{words.milli(use.minutes * words.phoneMilliPerMinute)}</span>
              </li>
            ))}
          </ul>
        </section>
      ) : null}
      {phone ? <InspectorGroup title="IDs" rows={[{ label: "Phone ID", value: <CopyValue value={phone.id} label="phone ID" /> }]} /> : null}
    </Inspector>
  );
}
