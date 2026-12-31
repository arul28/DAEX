import { Record, Stop } from "@phosphor-icons/react";
import { checkWebHostActionSupport } from "../../webclient/adapter/hostCapabilities";
import { useEffect, useRef, useState, type ReactNode, useCallback } from "react";
import type { OpenProjectBinding } from "../../../shared/types";
import {
  CLOUD_PHONE_DEFAULT_SLOT,
  CLOUD_PHONE_DEVICES,
  cloudPhoneIdleMinutesOf,
  CLOUD_PHONE_MODELS,
  cloudPhoneDeviceOf,
  type CloudPhoneDevice,
  type CloudPhoneStatusView,
  type CloudPhoneView,
} from "../../../shared/cloudPhone";
import { cloudUnitWords, type CloudUnitWords } from "../../../shared/cloudUnitWords";
import { cloudPhonePriceWords } from "../../../shared/cloudAdPriceWords";
import { refreshCloudAccount, useCloudAccount } from "../../state/cloudAccountStore";
import { connectGithubForCloud } from "../../lib/githubConnect";
import { useGithubAccountApp } from "../../lib/useGithubAccountApp";
import {
  CloudFreeGithubHold,
  cloudFreeCreditsHoldActions,
  freePlanGithubHold,
  useCloudFreeUnlock,
} from "../settings/cloudDashboard/CloudFreeGithubNotice";
import { ipcErrorMessage } from "../../lib/format";
import { isAdeAvailable } from "../../lib/adeAvailability";
import { usePaneOffScreen } from "../../lib/parkedSurface";
import { subscribeToTicker } from "../../lib/ticker";
import { showToast } from "../app/toast/toastStore";
import { DEVICE_RAIL_WIDTH } from "../device/DeviceRail";
import { noteDeviceInput } from "../device/deviceInputSignal";
import { RecordingPill } from "../shared/RecordingReceipt";
import { WorkToolPreviewControls } from "../terminals/workToolPreviewControls";
import { Button } from "../ui/Button";
import { cn } from "../ui/cn";
import { AppleDeviceConfirmBar } from "./AppleDeviceConfirmBar";
import { AppleDeviceLoadingCard } from "./AppleDeviceLoadingCard";
import { PaneMessage } from "./PaneMessage";
import { AppleDeviceRail } from "./AppleDeviceRail";
import { AppleDeviceStage } from "./AppleDeviceStage";
import { AppleDeviceStatusStrip, describeAppleError, type AppleErrorAction } from "./AppleDeviceStatusStrip";
import { CloudPhoneFact, CloudPhoneStatusCard, CloudPhoneStatusRegion, type CloudPhoneCardAction } from "./CloudPhoneStatusCard";
import { readAppleViewMode, writeAppleViewMode, type AppleViewMode } from "./appleDeviceState";
import { useCloudPhoneFrames } from "./useCloudPhoneFrames";
import {
  cloudPhoneEndedWords,
  formatPhoneSpan,
  noteCloudPhoneInput,
  keepCloudPhoneOn,
  readCloudPhoneStatus,
  useCloudPhoneLive,
  useCloudPhoneIdleCountdown,
  usePhoneClock,
  stopCloudPhone,
} from "../../state/cloudPhoneLive";
import { BRAND } from "../../../shared/brand";
import { formatCloudDate } from "../../../shared/adeCloud";
import { openCloudPlanSettings } from "../remoteTargets/openCloudPlanSettings";

/*
 * The ADE Cloud iPhone in the tools pane (`ios@cloud`).
 *
 * The chat's brain starts the phone and reads it (`cloud_phone`, always on the
 * chat's machine: `pin`). This panel shows it two ways, both from the same
 * picture, in the same pane as a Mac's simulator: the 3D body or the flat
 * screen, with the shared rail and strips. `useCloudPhoneFrames` says where
 * the picture comes from. DAEX Web has no main process and no direct stream,
 * so its pane (no rail) shows the link in a flat iframe instead.
 *
 * While the phone runs the pane reads it every 30 s: the picture says when it
 * ends, but the idle countdown needs the brain's last call (an agent working
 * keeps it on). A slow read (every 20 s while the pane is open and no phone
 * runs, or the last read failed) picks up a phone an agent starts, since the
 * brain sends no event for one. Every read is shared (`cloudPhoneLive`): the
 * top bar shows the same phone.
 */

const IDLE_READ_MS = 20_000;
const STARTING_READ_MS = 3_000;
/** While the phone runs: its end, and the brain's last call for the idle countdown. */
const LIVE_READ_MS = 30_000;
/** A view link that could not be fetched is asked for again after this. */
const LINK_RETRY_MS = 10_000;
/** Coalesces bursts of phone status pushes into one read after a quiet spell. */
const STATUS_CHANGED_DEBOUNCE_MS = 400;

/**
 * How often the pane reads the phone: again, slowly, when it hasn't been read
 * or the last read failed; often while it starts; slowly while it is off;
 * while it runs, for its end and the idle countdown.
 */
function readCadence(status: CloudPhoneStatusView | null, failed: boolean): number | null {
  if (!status || failed) return IDLE_READ_MS;
  if (status.access !== "on") return null;
  const state = status.phone?.state ?? null;
  if (state === "starting") return STARTING_READ_MS;
  if (state === "ready") return LIVE_READ_MS;
  return IDLE_READ_MS;
}

function useCloudPhoneStatus(pin: OpenProjectBinding | null, hidden: boolean) {
  // The account's phone, as any surface of this window last read it.
  const { status, readAt } = useCloudPhoneLive();
  const [error, setError] = useState<unknown>(null);
  // The account's live phone, read from the account server (no pin) when the
  // chat's machine can't answer (asleep, offline): the phone keeps costing, so
  // the pane still offers Stop for it.
  const [stranded, setStranded] = useState<{ id: string } | null>(null);
  const statusRef = useRef(status);
  statusRef.current = status;
  const pinRef = useRef(pin);
  pinRef.current = pin;
  const seq = useRef(0);
  const refresh = useCallback(async () => {
    const api = window.ade?.cloudPhone;
    if (!api) {
      setError(`This ${BRAND.NAME} can't reach the ${BRAND.CLOUD_NAME} iPhone.`);
      return;
    }
    const mine = ++seq.current;
    try {
      await readCloudPhoneStatus(pinRef.current);
      if (mine !== seq.current) return;
      setError(null);
      setStranded(null);
    } catch (caught) {
      if (mine !== seq.current) return;
      setError(caught);
      const account = await readAccountPhone();
      if (mine !== seq.current) return;
      // The account server can't answer either: the last phone read decides, so a live one keeps its Stop.
      setStranded(account === "unread" ? livePhoneOf(statusRef.current?.phone) : account);
    }
  }, []);
  const hiddenRef = useRef(hidden);
  hiddenRef.current = hidden;
  const dirtyWhileHiddenRef = useRef(false);
  const pinKey = pin?.key ?? null;
  useEffect(() => { void refresh(); }, [pinKey, refresh]);
  useEffect(() => {
    if (!hidden && dirtyWhileHiddenRef.current) {
      dirtyWhileHiddenRef.current = false;
      void refresh();
    }
  }, [hidden, refresh]);
  useEffect(() => {
    let disposed = false;
    let timer: number | null = null;
    let inFlight = false;
    let queued = false;
    const run = async () => {
      if (disposed) return;
      if (hiddenRef.current) {
        dirtyWhileHiddenRef.current = true;
        return;
      }
      if (inFlight) {
        queued = true;
        return;
      }
      inFlight = true;
      try {
        await refresh();
      } finally {
        inFlight = false;
        if (queued && !disposed) {
          queued = false;
          void run();
        }
      }
    };
    const schedule = () => {
      if (disposed) return;
      if (timer !== null) window.clearTimeout(timer);
      timer = window.setTimeout(() => {
        timer = null;
        void run();
      }, STATUS_CHANGED_DEBOUNCE_MS);
    };
    const off = window.ade?.cloudPhone?.onStatusChanged?.((event) => {
      const slot = event?.slot?.trim();
      if (slot && slot !== CLOUD_PHONE_DEFAULT_SLOT) return;
      if (hiddenRef.current) {
        dirtyWhileHiddenRef.current = true;
        return;
      }
      schedule();
    });
    return () => {
      disposed = true;
      if (timer !== null) window.clearTimeout(timer);
      timer = null;
      off?.();
    };
  }, [refresh]);
  const cadence = readCadence(status, error != null);
  useEffect(() => {
    if (hidden || cadence == null) return undefined;
    const timer = window.setInterval(() => {
      if (document.visibilityState === "visible") void refresh();
    }, cadence);
    return () => window.clearInterval(timer);
  }, [cadence, hidden, refresh]);
  // A stop that went through: the phone is no longer stranded (the next read says so too).
  const forgetStranded = useCallback(() => setStranded(null), []);
  return { status, readAt, error, stranded, forgetStranded, refresh };
}

function livePhoneOf(phone: { id: string; state: string } | null | undefined): { id: string } | null {
  return phone && (phone.state === "starting" || phone.state === "ready") ? { id: phone.id } : null;
}

/** The account's live phone from the account server, null with none, or "unread" when that read failed too. */
async function readAccountPhone(): Promise<{ id: string } | null | "unread"> {
  const read = window.ade?.cloud?.phoneAccountState;
  if (!read) return "unread";
  try {
    return livePhoneOf((await read())?.phone);
  } catch (caught) {
    console.warn("cloud_phone.account_read_failed", caught instanceof Error ? caught.message : String(caught));
    return "unread";
  }
}

/**
 * The view link for the live phone, fetched once per phone and again before it
 * expires; a failed fetch is tried again after 10 s. Not fetched while the pane
 * is hidden: it waits until the pane shows.
 */
function useCloudPhoneLink(pin: OpenProjectBinding | null, phoneId: string | null, hidden: boolean): {
  link: CloudPhoneView | null;
  error: unknown;
  /** Fetch a new link for the same phone now, at most once every 10 s. */
  renew: () => void;
  /** Counts the links `renew` brought. A provider may give the same one again, and the view must still retry. */
  renewals: number;
} {
  const [link, setLink] = useState<CloudPhoneView | null>(null);
  const [renewals, setRenewals] = useState(0);
  const [error, setError] = useState<unknown>(null);
  const pinRef = useRef(pin);
  pinRef.current = pin;
  const hiddenRef = useRef(hidden);
  hiddenRef.current = hidden;
  /** Wakes a fetch deferred while the pane was hidden when it shows again. */
  const wakeRef = useRef<(() => void) | null>(null);
  const renewRef = useRef<(() => void) | null>(null);
  const pinKey = pin?.key ?? null;
  useEffect(() => {
    setLink(null);
    setError(null);
    if (!phoneId) return undefined;
    let cancelled = false;
    let inFlight = false;
    let waitingForVisibility = false;
    let renewing = false;
    let lastFetchAt = 0;
    let timer: number | undefined;
    const clearTimer = () => {
      if (timer !== undefined) window.clearTimeout(timer);
      timer = undefined;
    };
    const fetchLink = () => {
      clearTimer();
      if (cancelled || inFlight) return;
      if (hiddenRef.current) {
        waitingForVisibility = true;
        timer = window.setTimeout(fetchLink, LINK_RETRY_MS);
        return;
      }
      waitingForVisibility = false;
      inFlight = true;
      lastFetchAt = Date.now();
      void window.ade?.cloudPhone?.view({ control: true }, pinRef.current).then((next) => {
        inFlight = false;
        if (cancelled) return;
        setLink(next);
        setError(null);
        if (renewing) setRenewals((count) => count + 1);
        renewing = false;
        // A minute before it expires, a fresh one (the page reconnects by itself).
        timer = window.setTimeout(fetchLink, Math.max(60_000, next.expiresAt - Date.now() - 60_000));
      }, (caught: unknown) => {
        inFlight = false;
        if (cancelled) return;
        setError(caught);
        timer = window.setTimeout(fetchLink, LINK_RETRY_MS);
      });
    };
    wakeRef.current = () => {
      if (waitingForVisibility) fetchLink();
    };
    renewRef.current = () => {
      renewing = true;
      if (inFlight || waitingForVisibility) return;
      clearTimer();
      timer = window.setTimeout(fetchLink, Math.max(0, lastFetchAt + LINK_RETRY_MS - Date.now()));
    };
    fetchLink();
    return () => {
      cancelled = true;
      wakeRef.current = null;
      renewRef.current = null;
      clearTimer();
    };
  }, [phoneId, pinKey]);
  // Showing the pane fetches a link that waited on visibility now, not up to 10 s later.
  useEffect(() => {
    if (!hidden) wakeRef.current?.();
  }, [hidden]);
  const renew = useCallback(() => renewRef.current?.(), []);
  return { link, error, renew, renewals };
}

/**
 * Everything both panes share: the account's phone, its link, its model, and
 * Start / Stop. Always on the chat's machine (`pin`).
 */
function useCloudPhoneControl(pin: OpenProjectBinding | null, hidden: boolean) {
  const { status, readAt, error: statusError, stranded, forgetStranded, refresh } = useCloudPhoneStatus(pin, hidden);
  // The account (already read for the header's meter): the iPhone has no
  // minutes of its own and draws from the credits. Account level, no pin.
  const account = useCloudAccount();
  const words = cloudUnitWords(account);
  const phone = status?.phone ?? null;
  const ready = phone?.state === "ready";
  // Pricing v3: the phone's price now (and why full) while it runs, else its two prices a minute.
  const price = cloudPhonePriceWords(account, words, ready);
  const { link, error: linkError, renew: renewLink, renewals: linkRenewals } = useCloudPhoneLink(pin, ready ? phone.id : null, hidden);
  const device = cloudPhoneDeviceOf(phone?.device);
  const [error, setError] = useState<unknown>(null);
  // A dismissed read failure stays hidden until a different one comes (the reads go on retrying).
  const [dismissedRead, setDismissedRead] = useState<string | null>(null);
  const [busy, setBusy] = useState<"start" | "stop" | null>(null);
  const pinRef = useRef(pin);
  pinRef.current = pin;
  const readFailure = statusError ?? linkError;
  const readFailureKey = readFailure == null
    ? null
    : readFailure instanceof Error
      ? readFailure.message
      : String(readFailure);
  const shownReadFailure = readFailure != null && readFailureKey !== dismissedRead ? readFailure : null;

  const run = async (what: "start" | "stop", nextDevice?: CloudPhoneDevice) => {
    const api = window.ade.cloudPhone;
    if (busy) return;
    setBusy(what);
    setError(null);
    try {
      if (what === "start") await api.start(nextDevice ? { device: nextDevice } : {}, pinRef.current);
      else {
        await stopCloudPhone(pinRef.current, stranded?.id ?? phone?.id ?? null, stranded != null, api);
        forgetStranded();
      }
    } catch (caught) {
      setError(caught);
    } finally {
      setBusy(null);
      void refresh();
    }
  };

  const minutes = status?.minutes ?? null;
  return {
    status,
    /** When `status` was read (ms). */
    readAt,
    /** When the billing period ends and the credits refill (ms), when known. */
    periodEnd: account?.billing?.periodEnd ?? null,
    /** Extra credits are on: the iPhone may still start with the included credits used up. */
    extraOn: Boolean(account?.extraHours?.enabled),
    refresh,
    phone,
    stranded,
    ready,
    link,
    renewLink,
    linkRenewals,
    /** What the strip shows first: a failed Start/Stop or capture, else a failed read not dismissed. */
    /** A failed Start/Stop. */
    actionError: error,
    failure: error ?? shownReadFailure,
    /** Dismisses what the strip shows. */
    dismiss: () => {
      setError(null);
      setDismissedRead(readFailureKey);
    },
    pinRef,
    /** The pane is parked or off screen. */
    hidden,
    device,
    model: CLOUD_PHONE_MODELS[device],
    family: device === "ipad" ? "ipad" as const : "iphone" as const,
    minutes,
    words,
    minutesLine: minutes ? cloudPhoneLeftText(minutes.left, words, price?.text) : null,
    price,
    // A build that runs before its phone shows on the boot card, with the job's own line.
    off: (!phone || phone.state === "ended") && !status?.build,
    setError,
    busy,
    run,
  };
}

type CloudPhoneControl = ReturnType<typeof useCloudPhoneControl>;

/**
 * "418 credits": one balance, the iPhone has no minutes of its own, so the
 * phone's minutes left are the credits left at its rate.
 */
function cloudPhoneCreditsLeft(minutesLeft: number, words: CloudUnitWords): string {
  return words.count(Math.floor(minutesLeft * (words.phoneMilliPerMinute / 1000) * 10) / 10);
}

/** "418 credits left, 1 credit a minute". */
function cloudPhoneLeftText(minutesLeft: number, words: CloudUnitWords, priceText?: string | null): string {
  return `${cloudPhoneCreditsLeft(minutesLeft, words)} left, ${priceText ?? `${words.count(words.phoneMilliPerMinute / 1000)} a minute`}`;
}

const sentences = (...parts: (string | null | undefined)[]): string | null =>
  parts.filter(Boolean).map((part) => (/[.!?]$/.test(part!) ? part : `${part}.`)).join(" ") || null;

/** The price's facts for the card with no phone on: "1 credit/min", and the second price or why it is full. */
function cloudPhoneCardPrice({ price, words }: CloudPhoneControl): { rate: string; note: string | null } {
  if (!price) return { rate: `${words.count(words.phoneMilliPerMinute / 1000)}/min`, note: null };
  return { rate: price.short, note: price.reason ? sentences(price.reason, price.other) : price.other };
}

/** What the phone uses now: "Using 4 credits/min (with ads)". */
function CloudPhoneUsingFact({ price, words }: CloudPhoneControl) {
  const rate = price?.short ?? `${words.count(words.phoneMilliPerMinute / 1000)}/min`;
  return <CloudPhoneFact before={rate === "Free" ? undefined : "Using"} value={rate} after={price?.withAds ? "(with ads)" : undefined} />;
}

/** "418 credits left". */
function CloudPhoneCreditsFact({ minutesLeft, words }: { minutesLeft: number; words: CloudUnitWords }) {
  const [value, unit] = cloudPhoneCreditsLeft(minutesLeft, words).split(" ");
  return <CloudPhoneFact value={value ?? ""} after={`${unit} left`} />;
}

/** The card on top, and the one place its changes of state are said from. */
function CloudPhoneStrip(props: { control: CloudPhoneControl; failure?: unknown }) {
  return (
    <CloudPhoneStatusRegion>
      <CloudPhoneStateCard {...props} />
    </CloudPhoneStatusRegion>
  );
}

/** A failure, else the phone's state, its numbers and what to do about it. */
function CloudPhoneStateCard({ control, failure = control.failure }: { control: CloudPhoneControl; failure?: unknown }) {
  const { status, phone, stranded, minutes, words, off, busy, run, dismiss, refresh } = control;
  const account = useCloudAccount(true);
  const githubHold = freePlanGithubHold(account);
  const { busy: cardBusy, addCard } = useCloudFreeUnlock({
    purpose: "credits",
    onUnlocked: () => {
      dismiss();
      void refresh();
    },
  });
  const { connecting: githubConnecting } = useGithubAccountApp();
  // A live phone this pane can't reach through its computer still costs: never without Stop.
  if (stranded) {
    return (
      <CloudPhoneStatusCard
        tone="warn"
        title={`${BRAND.CLOUD_NAME} iPhone is still on`}
        actions={[stopAction(control)]}
        note="It uses credits, but its computer isn't answering."
        error={control.actionError
          ? `Couldn't stop it: ${control.actionError instanceof Error ? ipcErrorMessage(control.actionError) : String(control.actionError)}`
          : null}
        announce={`The ${BRAND.CLOUD_NAME} iPhone is still on and uses credits, but its computer isn't answering.`}
      />
    );
  }
  if (failure) {
    const described = describeAppleError(failure);
    if (described.code === "free_github_hold" && githubHold) {
      return (
        <CloudFreeGithubHold
          hold={githubHold}
          purpose="credits"
          plusIncludedMilli={account?.catalog?.plans?.plus?.includedMilli ?? null}
          actions={cloudFreeCreditsHoldActions(githubHold, {
            addCard: () => void addCard(),
            cardBusy,
            connectGithub: () => connectGithubForCloud("tool_gate"),
            switchGithub: () => connectGithubForCloud("tool_gate", { pickAccount: true }),
            connecting: githubConnecting,
            seePlans: openCloudPlanSettings,
            checkAgain: refreshCloudAccount,
          })}
        />
      );
    }
    const supportsAction = (action: AppleErrorAction | undefined) =>
      action === "connect_github" || action === "add_card" || action === "see_plans";
    const handleFailureAction = (action: AppleErrorAction) => {
      if (action === "connect_github") connectGithubForCloud("tool_gate", { waitingToast: true });
      else if (action === "add_card") void addCard();
      else if (action === "see_plans") openCloudPlanSettings();
    };
    return (
      <AppleDeviceStatusStrip
        error={failure}
        busyAction={cardBusy ? "add_card" : null}
        onAction={supportsAction(described.action) ? handleFailureAction : undefined}
        onDismiss={dismiss}
      />
    );
  }
  if (status?.access === "on" && off) {
    const why = phone?.endReason ? cloudPhoneEndedWords(phone.endReason, phone) : null;
    const { rate, note: priceNote } = cloudPhoneCardPrice(control);
    const usedUp = minutes != null && minutes.left <= 0;
    const facts = minutes ? <CloudPhoneCreditsFact minutesLeft={minutes.left} words={words} /> : null;
    // A GitHub hold on the free plan's credits (e.g. burst-held, github_used, too_new):
    // show the exact hold and recovery actions instead of "credits used up".
    if (githubHold && usedUp && !control.extraOn) {
      return (
        <CloudFreeGithubHold
          hold={githubHold}
          purpose="credits"
          plusIncludedMilli={account?.catalog?.plans?.plus?.includedMilli ?? null}
          actions={cloudFreeCreditsHoldActions(githubHold, {
            addCard: () => void addCard(),
            cardBusy,
            connectGithub: () => connectGithubForCloud("tool_gate"),
            switchGithub: () => connectGithubForCloud("tool_gate", { pickAccount: true }),
            connecting: githubConnecting,
            seePlans: openCloudPlanSettings,
            checkAgain: refreshCloudAccount,
          })}
        />
      );
    }
    // With the credits used up, Start could only fail: the card says when
    // they come back and offers the way to add more instead.
    if (usedUp && !control.extraOn) {
      return (
        <CloudPhoneStatusCard
          tone="warn"
          title={`${BRAND.CLOUD_NAME} credits used up`}
          actions={[{ id: "credits", label: "Add credits", primary: true, onClick: openCloudPlanSettings }]}
          facts={facts}
          rate={rate}
          aside={control.periodEnd
            ? <CloudPhoneFact before="Refill on" value={formatCloudDate(control.periodEnd)} />
            : "Refill next billing period"}
          note={sentences(why, priceNote)}
          announce={`${BRAND.CLOUD_NAME} credits are used up.`}
        />
      );
    }
    return (
      <CloudPhoneStatusCard
        tone="off"
        title={`${BRAND.CLOUD_NAME} iPhone`}
        since="off"
        actions={[{ id: "start", label: busy === "start" ? "Starting" : "Start", primary: true, busy: busy === "start", disabled: busy != null, onClick: () => void run("start") }]}
        facts={facts}
        rate={rate}
        aside="Only while it runs"
        note={sentences(usedUp ? "Included credits are used up, so extra credits pay for it" : null, why, priceNote)}
        announce={sentences(`The ${BRAND.CLOUD_NAME} iPhone is off`, why) ?? ""}
      />
    );
  }
  if (phone?.state === "ready" || phone?.stopNotice) return <CloudPhoneRunningCard control={control} />;
  // A build with no phone yet uses credits: never without Stop. Its clock and
  // its newest line are on the boot card below.
  if (status?.build && (!phone || phone.state === "ended")) {
    return (
      <CloudPhoneStatusCard
        tone="ok"
        title={cloudPhoneJobLabel(status.build.tool)}
        actions={[stopAction(control)]}
        facts={<CloudPhoneUsingFact {...control} />}
        note={control.price?.other}
        announce={cloudPhoneJobLabel(status.build.tool)}
      />
    );
  }
  return null;
}

function stopAction({ busy, run }: CloudPhoneControl): CloudPhoneCardAction {
  return {
    id: "stop",
    label: busy === "stop" ? "Stopping" : "Stop",
    busy: busy === "stop",
    icon: <Stop size={10} weight="fill" aria-hidden="true" />,
    disabled: busy != null,
    onClick: () => void run("stop"),
  };
}

/**
 * The running phone: its model and how long it is on (or the job it runs), then
 * what it uses and when it stops with nothing to do. In the idle countdown's
 * last 90 s the countdown stands where "on for" was, beside Keep on (one cheap
 * call to the phone, which its provider counts as use); nothing else moves.
 */
function CloudPhoneRunningCard({ control }: { control: CloudPhoneControl }) {
  const live = useCloudPhoneLive();
  const { status, readAt, phone, model, busy, refresh, pinRef, hidden } = control;
  // A parked pane neither ticks nor reads.
  const { now: idleNow, stopAt, warn } = useCloudPhoneIdleCountdown(live, !hidden, true);
  const build = status?.build ?? null;
  const buildStartedAt = build ? readAt - build.seconds * 1_000 : null;
  // A time still under a minute is shown in seconds, so it counts them.
  const youngestAt = Math.max(phone?.readyAt ?? 0, buildStartedAt ?? 0);
  const now = Math.max(idleNow, usePhoneClock(!hidden && idleNow - youngestAt < 60_000, true));
  const [keeping, setKeeping] = useState(false);
  // Entering the last stretch, and at the stop itself: read again, since an
  // agent's calls (on any machine) keep the phone on without this pane knowing.
  const warnedFor = useRef<number | null>(null);
  useEffect(() => {
    if (hidden || !warn || stopAt == null || warnedFor.current === stopAt) return undefined;
    warnedFor.current = stopAt;
    void refresh();
    const timer = window.setTimeout(() => { void refresh(); }, Math.max(1_000, stopAt - Date.now() + 2_000));
    return () => window.clearTimeout(timer);
  }, [hidden, warn, stopAt, refresh]);

  const [keepError, setKeepError] = useState<string | null>(null);
  const keepOn = () => {
    if (keeping) return;
    setKeeping(true);
    setKeepError(null);
    void keepCloudPhoneOn(pinRef.current)
      .then(setKeepError, (caught: unknown) => setKeepError(`Couldn't keep it on: ${caught instanceof Error ? ipcErrorMessage(caught) : String(caught)}`))
      .finally(() => setKeeping(false));
  };

  const facts = <CloudPhoneUsingFact {...control} />;
  const priceNote = control.price?.reason ?? null;
  const stop = stopAction(control);
  const title = model.label;
  // The boot screen is gone once the picture is up: a job still running is said here.
  const job = build ? cloudPhoneJobLabel(build.tool) : null;
  const since = job
    ? job.charAt(0).toLowerCase() + job.slice(1)
    : phone?.readyAt ? `on for ${formatPhoneSpan(now - phone.readyAt, false)}` : null;
  const buildAside = buildStartedAt != null
    ? <CloudPhoneFact before="Started" value={formatPhoneSpan(now - buildStartedAt, false)} after="ago" />
    : null;
  // Its time limit is near: Keep on can't help, so the notice stands with Stop alone.
  if (phone?.stopNotice) {
    return (
      <CloudPhoneStatusCard
        tone="warn"
        title={title}
        since={since}
        actions={[stop]}
        facts={facts}
        aside={buildAside}
        note={sentences(phone.stopNotice, priceNote)}
        announce={phone.stopNotice}
      />
    );
  }
  if (warn && stopAt != null) {
    // The deadline is this window's estimate (another machine's calls don't
    // reach it): Keep on stays while the phone reads ready, and never starts one.
    const remaining = stopAt - now;
    return (
      <CloudPhoneStatusCard
        tone="warn"
        title={title}
        titleHint={`It stops after ${cloudPhoneIdleMinutesOf(phone)} minutes with no command or input.`}
        since={remaining > 0 ? `will stop in ${formatPhoneSpan(remaining, true)}` : "stopping soon"}
        urgent
        actions={[
          { id: "keep", label: keeping ? "Keeping on" : "Keep on", primary: true, busy: keeping, disabled: keeping || busy != null, onClick: keepOn },
          stop,
        ]}
        facts={facts}
        aside={job}
        note={sentences(priceNote)}
        error={keepError}
        announce={remaining > 0
          ? `The ${BRAND.CLOUD_NAME} iPhone stops soon with no command or input.`
          : `The ${BRAND.CLOUD_NAME} iPhone is stopping.`}
      />
    );
  }
  return (
    <CloudPhoneStatusCard
      tone="ok"
      title={title}
      since={since}
      actions={[stop]}
      facts={facts}
      aside={buildAside
        ?? (stopAt != null ? <CloudPhoneFact before="Idle stop in" value={formatPhoneSpan(stopAt - now, false)} /> : null)}
      note={sentences(priceNote)}
      announce={job ?? `${title} is on`}
    />
  );
}

/** What the phone's running job is, in words (`JOB_TOOLS` of the phone's driver). */
function cloudPhoneJobLabel(tool: string): string {
  if (tool === "tests_run") return "Running tests";
  if (tool === "app_install") return "Installing the app";
  return tool === "app_control" ? "Opening the app" : "Building the app";
}

/** Every viewport but the live phone: reading, not on this account, off, or starting. */
function cloudPhoneIdleViewport(control: CloudPhoneControl, showing: boolean): ReactNode | null {
  const { status, readAt, off, minutesLine, model, family, ready, run } = control;
  if (!status) return <PaneMessage title={`${BRAND.CLOUD_NAME} iPhone`} description="Reading this account's cloud iPhone…" />;
  if (status.access !== "on") {
    return <PaneMessage title={`${BRAND.CLOUD_NAME} iPhone`} description={status.reason} />;
  }
  if (off) {
    return (
      <PaneMessage
        title={`${BRAND.CLOUD_NAME} iPhone`}
        description={`${minutesLine ? `${minutesLine} this period. ` : ""}Ask your agent to preview your app here.`}
      />
    );
  }
  if (!showing) {
    return (
      <AppleDeviceLoadingCard
        name={model.deviceTypeName}
        runtime={`iOS 27 · ${BRAND.CLOUD_NAME}`}
        isNew
        family={family}
        stage={ready ? "streaming" : "starting"}
        // The reads are up to 30 s apart: the card's clock runs from when the job began.
        build={status.build ? {
          label: cloudPhoneJobLabel(status.build.tool),
          startedAt: readAt - status.build.seconds * 1_000,
          line: status.build.line,
          logLink: status.build.logLink,
        } : null}
        onRetry={() => void run("start")}
      />
    );
  }
  return null;
}

export function CloudIphonePanel(props: CloudIphonePanelProps) {
  // A bridge this host does not implement is still a callable stand-in on the
  // web, so feature-detect it rather than testing truthiness.
  if (typeof window === "undefined" || !isAdeAvailable(window.ade?.cloudPhone)) {
    return (
      <PaneMessage
        title={`${BRAND.CLOUD_NAME} iPhone`}
        description={`Open this chat in the ${BRAND.NAME} desktop app to see the phone. The chat's agents use it from here too.`}
      />
    );
  }
  // DAEX Web has the phone's commands but no view of its own (there is no main
  // process to show the phone's page): the link goes in a flat iframe instead.
  return isAdeAvailable(window.ade?.cloudPhoneView)
    ? <CloudIphoneLive {...props} />
    : <CloudIphoneFlat {...props} />;
}

type CloudIphonePanelProps = {
  pin: OpenProjectBinding | null;
  /** The chat this pane serves: captures are filed to it. */
  sessionId: string | null;
  laneId: string | null;
  hidden?: boolean;
};

function usePhoneRecording(control: CloudPhoneControl, sessionId: string | null, laneId: string | null) {
  const { phone, model, pinRef, setError } = control;
  const [pending, setPending] = useState(false);
  const [recordingSince, setRecordingSince] = useState<number | null>(null);
  const [nowTick, setNowTick] = useState(() => Date.now());

  const owner = JSON.stringify([pinRef.current?.key, phone?.id]);
  const currentOwner = useRef(owner);
  useEffect(() => {
    currentOwner.current = owner;
    setRecordingSince(null);
    setPending(false);
  }, [owner]);

  // The recording pill's clock, only while a recording runs (shared ticker, paused when hidden).
  useEffect(() => {
    if (recordingSince == null) return undefined;
    return subscribeToTicker(1_000, () => setNowTick(Date.now()));
  }, [recordingSince]);

  const toggleRecording = () => {
    if (pending) return;
    const action = recordingSince == null ? "start" : "stop";
    setPending(true);
    void window.ade.cloudPhone.record({ action, chatSessionId: sessionId, laneId }, pinRef.current)
      .then((result) => {
        if (currentOwner.current !== owner) return;
        if (result.failed) throw new Error(result.text || `Could not ${action} recording.`);
        if (action === "start") {
          setRecordingSince(Date.now());
          setNowTick(Date.now());
          return;
        }
        setRecordingSince(null);
        showToast({
          id: "cloud-iphone-recording",
          tone: "success",
          title: result.artifactId ? "Recording filed to the proof drawer" : "Recording stopped",
          message: `${BRAND.CLOUD_NAME} iPhone · ${model.label}`,
        });
      })
      .catch((caught: unknown) => { if (currentOwner.current === owner) setError(caught); })
      .finally(() => { if (currentOwner.current === owner) setPending(false); });
  };

  return { recordingSince, nowTick, pending, toggleRecording };
}

/**
 * The same pane as a Mac's simulator (`AppleDevicePane`): the notice strip on
 * top, the device on the tools grid's page in 3D or flat, and the rail on the
 * right. The rail shows what a cloud phone can do (Home, Screenshot, Record,
 * View, Reset view, Switch device, Power off); hardware keys, rotation,
 * Inspect, the tools drawer and Float are the local simulator's and are left
 * out rather than shown dead.
 */
function CloudIphoneLive({ pin, sessionId, laneId, hidden: hiddenProp = false }: CloudIphonePanelProps) {
  const bodyRef = useRef<HTMLDivElement | null>(null);
  // Off screen, the view stops painting and the status read stops, as the local pane's stream does.
  // Parked too: the last picture stays up, so the phone is back at once.
  const offScreen = usePaneOffScreen(bodyRef, { parked: true });
  const hidden = hiddenProp || offScreen;
  const control = useCloudPhoneControl(pin, hidden);
  const { ready, link, renewLink, linkRenewals, device, model, family, minutesLine, off, busy, refresh, run, setError, pinRef } = control;
  const [mode, setModeState] = useState<AppleViewMode>(() => readAppleViewMode(null));
  /** Why the 3D body itself cannot be drawn here, once it has failed. */
  const [bodyFailure, setBodyFailure] = useState<string | null>(null);
  const frames = useCloudPhoneFrames({
    url: link?.url ?? null,
    renewals: linkRenewals,
    family,
    pointSize: model.points,
    mode: bodyFailure ? "flat" : mode,
    hidden,
    onLinkStale: renewLink,
  });
  const threeDisabledReason = bodyFailure ?? frames.threeUnavailable;
  const [viewNonce, setViewNonce] = useState(0);
  const [screenshotPending, setScreenshotPending] = useState(false);
  const { recordingSince, nowTick, toggleRecording } = usePhoneRecording(control, sessionId, laneId);
  const [confirmSwitch, setConfirmSwitch] = useState(false);
  const [bodyWidth, setBodyWidth] = useState(720);

  useEffect(() => {
    const node = bodyRef.current;
    if (!node || typeof ResizeObserver === "undefined") return undefined;
    const observer = new ResizeObserver((entries) => {
      const width = entries[0]?.contentRect.width;
      if (typeof width === "number") setBodyWidth(width);
    });
    observer.observe(node);
    return () => observer.disconnect();
  }, []);

  // The phone ended under the view (idle, its limit, the plan's minutes): read why, at once.
  const frameState = frames.state;
  useEffect(() => {
    if (frameState !== "ended" && frameState !== "error") return;
    void refresh();
    // Or only its link did: a phone still running gets a new one.
    renewLink();
  }, [frameState, refresh, renewLink]);

  const effectiveMode = frames.mode;
  const setMode = (next: AppleViewMode) => {
    setModeState(next);
    writeAppleViewMode(null, next);
  };

  /**
   * A rail press that reaches the phone (Home, Power off, a switch) is the
   * person's input on it, as a tap on its glass is (`noteDeviceInput`).
   */
  const noteControlInput = () => noteDeviceInput(bodyRef.current);

  const switchDevice = async (next: CloudPhoneDevice) => {
    setConfirmSwitch(false);
    if (busy || (next === device && !off)) return;
    noteControlInput();
    if (!off) await run("stop");
    await run("start", next);
  };

  const screenshot = () => {
    setScreenshotPending(true);
    void window.ade.cloudPhone.screenshot({ chatSessionId: sessionId, laneId }, pinRef.current)
      .then((result) => showToast({
        id: "cloud-iphone-screenshot",
        tone: "success",
        title: "Screenshot filed to the proof drawer",
        message: result.artifactId ? `${BRAND.CLOUD_NAME} iPhone · ${model.label}` : "Saved, but this project has no proof drawer here.",
      }))
      .catch((caught: unknown) => setError(caught))
      .finally(() => setScreenshotPending(false));
  };

  const live = ready && Boolean(link) && frames.state === "live";
  const failure = control.failure
    ?? (ready && frames.state === "error" ? new Error(frames.message ?? "The phone's screen could not be shown.") : null);

  const viewport = cloudPhoneIdleViewport(control, live) ?? (
    <AppleDeviceStage
      screenSource={frames.source}
      mode={effectiveMode}
      viewNonce={viewNonce}
      family={family}
      deviceTypeName={model.deviceTypeName}
      orientation={frames.orientation}
      devicePointSize={frames.points}
      interactive
      onDeviceInput={({ phase, x, y }) => { noteCloudPhoneInput(); frames.input(phase, x, y); }}
      onDeviceScroll={({ x, y, deltaX, deltaY }) => { noteCloudPhoneInput(); frames.scroll(x, y, deltaX, deltaY); }}
      onDeviceKey={(event) => {
        if (event.metaKey || event.ctrlKey || event.altKey) return false;
        if (!frames.key(event.key)) return false;
        noteCloudPhoneInput();
        return true;
      }}
      frames={null}
      onThreeUnavailable={setBodyFailure}
      railInset={DEVICE_RAIL_WIDTH}
      className={cn(
        "bg-transparent",
        // A zoomed 3D phone can tuck behind the raised card. The failure
        // strip has no such stacking layer, so leave its controls clear.
        effectiveMode === "3d" && !failure && "-mt-6",
        effectiveMode === "flat" && "mb-2.5",
        // A native page lies over the pane: leave room for the recording pill.
        frames.source.kind === "native" && recordingSince != null && "pb-12",
      )}
    />
  );

  return (
    <div
      data-apple-pane=""
      data-testid="cloud-iphone-panel"
      data-apple-device-state={live ? "live" : off ? "off" : "starting"}
      className="ade-tool-picker-static relative flex h-full min-h-0 min-w-0 flex-col"
    >
      <CloudPhoneStrip control={control} failure={failure} />
      <div ref={bodyRef} className="@container relative flex min-h-0 min-w-0 flex-1">
        <div className="relative flex min-h-0 min-w-0 flex-1 flex-col">
          {/* The device views take keys, not text: a paste is typed on the phone. */}
          <div
            className="contents"
            onPaste={(event) => {
              const text = event.clipboardData.getData("text/plain");
              if (!live || !text || !(event.target instanceof HTMLElement) || event.target.getAttribute("role") !== "application") return;
              event.preventDefault();
              noteCloudPhoneInput();
              frames.text(text);
            }}
          >
            {viewport}
          </div>

          {live ? (
            <AppleDeviceRail
              containerWidth={bodyWidth}
              deviceName={model.deviceTypeName}
              deviceRuntime={`iOS 27 · ${BRAND.CLOUD_NAME}${minutesLine ? ` · ${minutesLine}` : ""}`}
              inputConnected={live}
              mode={effectiveMode}
              canUse3d={threeDisabledReason == null}
              threeDisabledReason={threeDisabledReason}
              toolsOpen={false}
              inspecting={false}
              recording={recordingSince != null}
              screenshotPending={screenshotPending}
              orientation={frames.orientation}
              onHome={() => { noteCloudPhoneInput(); noteControlInput(); frames.home(); }}
              onScreenshot={screenshot}
              onMode={setMode}
              onResetView={() => setViewNonce((nonce) => nonce + 1)}
              onToggleRecording={toggleRecording}
              onSwitchDevice={() => setConfirmSwitch(true)}
              onPowerOff={() => { if (busy) return; noteControlInput(); void run("stop"); }}
              extraControls={<WorkToolPreviewControls tool="ios" chatSessionId={sessionId} />}
            />
          ) : null}

          {confirmSwitch ? (
            <AppleDeviceConfirmBar sentence="Switch the cloud iPhone? Its apps and data go; the project and its build cache stay.">
              {/* The phone it already is isn't a choice: "Keep it" is. Device names read in sentence case. */}
              {CLOUD_PHONE_DEVICES.filter((id) => id !== device).map((id) => (
                <Button key={id} variant="outline" size="sm" casing="sentence" onClick={() => void switchDevice(id)}>
                  {CLOUD_PHONE_MODELS[id].label}
                </Button>
              ))}
              <Button variant="ghost" size="sm" casing="sentence" onClick={() => setConfirmSwitch(false)}>
                Keep it
              </Button>
            </AppleDeviceConfirmBar>
          ) : null}

          {recordingSince != null && live ? (
            <RecordingPill
              marker={{ "data-apple-recording-pill": "" }}
              elapsedMs={Math.max(0, nowTick - recordingSince)}
              onStop={toggleRecording}
            />
          ) : null}
        </div>
      </div>
    </div>
  );
}

/**
 * NoMac's bare phone (no viewer chrome) for an iframe: the view link with
 * `embed=1`, keeping any `#visitor` signature the link carries.
 */
function cloudPhoneEmbedUrl(url: string): string {
  try {
    const parsed = new URL(url);
    parsed.searchParams.set("embed", "1");
    return parsed.toString();
  } catch {
    return url;
  }
}

/**
 * DAEX Web's pane: the same strip, off state and Start as the desktop, with
 * NoMac's view in an iframe. The connected brain can record the phone
 * independently of the desktop's view.
 */
function CloudIphoneFlat({ pin, sessionId, laneId, hidden: hiddenProp = false }: CloudIphonePanelProps) {
  const rootRef = useRef<HTMLDivElement | null>(null);
  const offScreen = usePaneOffScreen(rootRef, { parked: true });
  const control = useCloudPhoneControl(pin, hiddenProp || offScreen);
  const { ready, link, model, off } = control;
  const { recordingSince, nowTick, pending, toggleRecording } = usePhoneRecording(control, sessionId, laneId);
  const canRecord = checkWebHostActionSupport("cloudPhone.record", pin).supported === true;
  const live = ready && Boolean(link);
  const [frameBox, setFrameBox] = useState<{ width: number; height: number } | null>(null);
  const sizerRef = useRef<HTMLDivElement | null>(null);

  // Fit the phone's screen inside the pane without cropping it.
  useEffect(() => {
    const node = sizerRef.current;
    if (!node || typeof ResizeObserver === "undefined") return undefined;
    const observer = new ResizeObserver((entries) => {
      const rect = entries[0]?.contentRect;
      if (rect) setFrameBox({ width: rect.width, height: rect.height });
    });
    observer.observe(node);
    return () => observer.disconnect();
  }, [live]);


  let viewport = cloudPhoneIdleViewport(control, live);
  if (!viewport && link) {
    const { width: pointWidth, height: pointHeight } = model.points;
    const ratio = pointWidth / pointHeight;
    const width = frameBox ? Math.max(0, Math.min(frameBox.width, frameBox.height * ratio)) : null;
    viewport = (
      <div className="flex h-full min-h-0 min-w-0 flex-1 flex-col overflow-hidden p-4">
        <div ref={sizerRef} className="flex min-h-0 min-w-0 flex-1 items-center justify-center">
          <div
            data-testid="cloud-iphone-flat"
            className="relative overflow-hidden bg-black ring-1 ring-inset ring-fg/[0.06]"
            style={width ? { width, height: width / ratio } : { aspectRatio: `${pointWidth} / ${pointHeight}`, height: "100%" }}
          >
            <iframe
              src={cloudPhoneEmbedUrl(link.url)}
              title={`${BRAND.CLOUD_NAME} iPhone`}
              allow="clipboard-read; clipboard-write"
              referrerPolicy="no-referrer"
              className="block h-full w-full border-0 bg-black"
            />
          </div>
        </div>
      </div>
    );
  }

  return (
    <div
      ref={rootRef}
      data-apple-pane=""
      data-testid="cloud-iphone-panel"
      data-apple-device-state={live ? "live" : off ? "off" : "starting"}
      className="ade-tool-picker-static relative flex h-full min-h-0 min-w-0 flex-col"
    >
      <CloudPhoneStrip control={control} />
      <div className="relative flex min-h-0 min-w-0 flex-1">
        <div className="relative flex min-h-0 min-w-0 flex-1 flex-col">
          {viewport}
          {live && canRecord && (recordingSince == null || pending ? (
            <div className="absolute right-3 top-3">
              <Button variant="outline" size="sm" casing="sentence" disabled={pending} onClick={toggleRecording}>
                <Record size={16} />
                {pending ? recordingSince == null ? "Starting…" : "Saving…" : "Record"}
              </Button>
            </div>
          ) : (
            <RecordingPill
              marker={{ "data-apple-recording-pill": "" }}
              elapsedMs={Math.max(0, nowTick - recordingSince)}
              onStop={toggleRecording}
            />
          ))}
        </div>
      </div>
    </div>
  );
}
