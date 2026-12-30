import { useEffect, useState, useSyncExternalStore, type RefObject } from "react";
import type { OpenProjectBinding } from "../../shared/types";
import { CLOUD_PHONE_MAX_MINUTES, cloudPhoneIdleMinutesOf, cloudPhoneIdleSecondsOf, type CloudPhoneStatusView } from "../../shared/cloudPhone";
import { BRAND } from "../../shared/brand";
import { isAccountAnsweredPin } from "../../shared/adeCloud/binding";
import { registerAccountOwnedCache } from "./accountOwnedCaches";
import { accountReadStamp, accountScope, isAccountReadCurrent, useAccountScope, type AccountReadStamp } from "./accountScopedStorage";

/*
 * The account's ADE Cloud iPhone as this window last read it, shared by every
 * surface that shows it (the tools pane, the top bar). The phone is one per
 * account, so any brain's read is the same phone; each read is published here
 * and every surface follows the newest.
 *
 * Idle: the provider stops a phone after its `idleSeconds` (`cloudPhoneIdleSecondsOf`) with no tool call
 * or person's input. The brain reports its own last call (`lastActivityAt`);
 * this window adds the person's last input in the pane. Another machine's
 * agent may also be using the phone, so the countdown is the earliest the
 * phone can stop, never a promise it will.
 */

export type CloudPhoneLive = {
  status: CloudPhoneStatusView | null;
  /** When `status` was read (ms). */
  readAt: number;
  /** The person's last input in this window's pane, for the live phone (ms). */
  inputAt: number | null;
};

let live: CloudPhoneLive = { status: null, readAt: 0, inputAt: null };
/** Recently held Cloud iPhone per chat (2 h) so a reply finishing just after the phone ends still gets its ad ("Side chat v2"). */
const RECENT_PHONE_AD_MS = 2 * 60 * 60_000;
const recentPhoneByChat = new Map<string, { phoneId: string; seenAt: number }>();
const listeners = new Set<() => void>();

function emit(next: CloudPhoneLive) {
  live = next;
  for (const listener of listeners) listener();
}

function subscribe(listener: () => void): () => void {
  listeners.add(listener);
  return () => listeners.delete(listener);
}

const read = (): CloudPhoneLive => live;

const EMPTY: CloudPhoneLive = { status: null, readAt: 0, inputAt: null };

/*
 * The phone is the account's: a sign-out or another account drops what this
 * window read of it, on screen too, and a read that started before the change
 * never refills it (`publishCloudPhoneStatus`'s stamp).
 */
registerAccountOwnedCache("cloud iPhone: the account's live phone", () => {
  recentPhoneByChat.clear();
  resetBackgroundReadBackoff();
  emit(EMPTY);
});

/**
 * A read of `cloud_phone.getStatus`, from any surface. A new phone forgets the
 * old one's input. `stamp`: the account the read started under; an answer
 * for an account that is no longer signed in here is dropped.
 */
export function publishCloudPhoneStatus(status: CloudPhoneStatusView, readAt = Date.now(), stamp: AccountReadStamp | null = null) {
  if (stamp && !isAccountReadCurrent(stamp)) return;
  if (readAt < live.readAt) return;
  consecutiveFailures = 0;
  nextAllowedAttemptAt = 0;
  lastAttemptAt = Math.max(lastAttemptAt, readAt);
  const samePhone = live.status?.phone?.id != null && live.status.phone.id === status.phone?.id;
  // Only the brain that drives the phone knows its last call; a read through
  // another (the top bar's tab machine) answers null and never erases it.
  const lastActivityAt = samePhone
    ? Math.max(live.status?.lastActivityAt ?? 0, status.lastActivityAt ?? 0) || null
    : status.lastActivityAt ?? null;
  // The same for the chat that holds it (Pricing v3): another brain's read (null) or an older brain's (missing) keeps it.
  const chatSessionId = (samePhone ? status.chatSessionId || live.status?.chatSessionId : status.chatSessionId) ?? null;
  if (chatSessionId && status.phone?.id) {
    recentPhoneByChat.delete(chatSessionId);
    recentPhoneByChat.set(chatSessionId, { phoneId: status.phone.id, seenAt: readAt });
    if (recentPhoneByChat.size > 30) {
      const oldest = recentPhoneByChat.keys().next();
      if (!oldest.done) recentPhoneByChat.delete(oldest.value);
    }
  }
  emit({ status: { ...status, lastActivityAt, chatSessionId }, readAt, inputAt: samePhone ? live.inputAt : null });
}

/**
 * The account's live cloud iPhone's id when this chat holds it (Pricing v3,
 * `priced`): the newest phone read says the phone is up and the brain that
 * drives it says this chat started it or made its latest call. Null otherwise
 * (then the chat gives no phone proof and asks no ad for it). The phone read
 * is the account's own phone, and the server takes a proof only for the
 * account's live phone, so no account read has to name it first: one taken
 * before the phone started would hide it. Follows the reads the phone
 * surfaces and the chat's turn ends make; no read of its own.
 */
export function useCloudPhoneHeldBy(sessionId: string | null, priced: boolean): string | null {
  // A string, not the read: the chat pane re-renders only when the answer changes.
  const heldBy = () => (priced ? cloudPhoneHeldBy(sessionId) : null);
  return useSyncExternalStore(subscribe, heldBy, heldBy);
}

/** `useCloudPhoneHeldBy` read once, outside a render: the phone's id (or its running build's, `build:<id>`, before any phone) when this chat holds it, as last read. */
export function cloudPhoneHeldBy(sessionId: string | null): string | null {
  if (!sessionId || live.status?.chatSessionId !== sessionId) return null;
  const phone = live.status.phone;
  if (phone?.id && phone.state !== "ended") return phone.id;
  // Before any phone: the build this chat runs has the phone's price, so its ad card counts there.
  return live.status.build?.id ?? null;
}

/**
 * The Cloud iPhone id for sponsored ads in `sessionId`: live phone if held now,
 * or a phone this chat recently held (within 2 h) so a turn whose phone closed
 * right before the reply finished ("Side chat v2") still shows its reply card.
 */
export function cloudPhoneForAd(sessionId: string | null, now = Date.now()): string | null {
  const held = cloudPhoneHeldBy(sessionId);
  if (held) return held;
  if (!sessionId) return null;
  const recent = recentPhoneByChat.get(sessionId);
  return recent && now - recent.seenAt <= RECENT_PHONE_AD_MS ? recent.phoneId : null;
}

export function useCloudPhoneForAd(sessionId: string | null, priced: boolean): string | null {
  const phoneForAd = () => (priced ? cloudPhoneForAd(sessionId) : null);
  return useSyncExternalStore(subscribe, phoneForAd, phoneForAd);
}

/** The person touched the live phone in this window. Throttled: input arrives per pointer move. */
export function noteCloudPhoneInput(now = Date.now()) {
  if (live.inputAt != null && now - live.inputAt < 1_000) return;
  emit({ ...live, inputAt: now });
}

export function useCloudPhoneLive(): CloudPhoneLive {
  return useSyncExternalStore(subscribe, read, read);
}

/** Whether the account's phone is up, as last read. A boolean: the reader re-renders only when the answer changes. */
export function useCloudPhoneReady(): boolean {
  const ready = () => live.status?.phone?.state === "ready";
  return useSyncExternalStore(subscribe, ready, ready);
}

/** Whether a phone runs or starts now, as last read. */
export function cloudPhoneIsUp(value: CloudPhoneLive): boolean {
  const state = value.status?.phone?.state;
  return state === "ready" || state === "starting";
}

/** NoMac's idle stop lands within this of its due time. */
const IDLE_STOP_GRACE_MS = 30_000;

/**
 * When the phone stops by itself with nothing more done, as this window knows
 * it: idle from the later of the brain's last call, this pane's input, and the
 * phone becoming ready. Null while it starts or nothing is known, and when a
 * read well after that time still found it on: something this window doesn't
 * see (an agent through another machine's brain) is using it.
 */
export function cloudPhoneIdleStopAt(value: CloudPhoneLive): number | null {
  const phone = value.status?.phone;
  if (!phone || phone.state !== "ready") return null;
  const last = Math.max(value.status?.lastActivityAt ?? 0, value.inputAt ?? 0, phone.readyAt ?? 0);
  if (last <= 0) return null;
  // Never past the phone's time limit, when it ends whatever is done.
  const stopAt = Math.min(last + cloudPhoneIdleSecondsOf(phone) * 1_000, phone.readyAt ? phone.readyAt + CLOUD_PHONE_MAX_MINUTES * 60_000 : Number.POSITIVE_INFINITY);
  return value.readAt > stopAt + IDLE_STOP_GRACE_MS ? null : stopAt;
}

/** "1:05" (precise, a countdown) / "42 sec" / "12 min" / "1 h 5 min": a short time span for the status card. */
export function formatPhoneSpan(ms: number, precise: boolean): string {
  if (precise) {
    const remaining = Math.max(0, Math.ceil(ms / 1_000));
    return `${Math.floor(remaining / 60)}:${String(remaining % 60).padStart(2, "0")}`;
  }
  if (ms < 1_000) return "under 1 sec";
  const seconds = Math.round(ms / 1_000);
  if (seconds < 60) return `${seconds} sec`;
  const minutes = Math.floor(seconds / 60);
  return minutes < 60 ? `${minutes} min` : `${Math.floor(minutes / 60)} h ${minutes % 60} min`;
}

/**
 * The phone's minutes left now (the credits left at its rate): the read's count, less the time the phone has
 * run since that read (the server counts a running phone's minutes as it goes).
 */
export function cloudPhoneMinutesLeft(value: CloudPhoneLive, now: number): number | null {
  const minutes = value.status?.minutes;
  if (!minutes) return null;
  const running = value.status?.phone?.state === "ready" ? Math.floor((now - value.readAt) / 60_000) : 0;
  return Math.max(0, minutes.left - Math.max(0, running));
}

/** The idle countdown counts in seconds, with Keep on, in its last stretch. */
export const CLOUD_PHONE_IDLE_WARN_MS = 90_000;

/**
 * The idle countdown as the strip and the top bar show it: when the phone
 * stops with nothing done, whether that is within the last stretch, and a
 * clock that ticks every second in that stretch while `fastWhenWarn`.
 */
export function useCloudPhoneIdleCountdown(value: CloudPhoneLive, active: boolean, fastWhenWarn: boolean) {
  const stopAt = cloudPhoneIdleStopAt(value);
  const warnNow = stopAt != null && stopAt - Date.now() <= CLOUD_PHONE_IDLE_WARN_MS;
  const now = usePhoneClock(active, fastWhenWarn && warnNow);
  return { now, stopAt, warn: stopAt != null && stopAt - now <= CLOUD_PHONE_IDLE_WARN_MS };
}

export const CLOUD_PHONE_ALREADY_STOPPED = "The phone already stopped.";

const CLOUD_PHONE_END_REASONS: Readonly<Record<string, string>> = {
  time_limit: "It reached its time limit.",
  // No per-phone billing mode reaches the app (a phone started before credits keeps minutes): true for both.
  spend_cap: "It reached its spend limit.",
  stopped: "It was stopped.",
  credit: `${BRAND.CLOUD_NAME} could not keep it running.`,
  crashed: "It crashed.",
  no_capacity: "No cloud iPhone was free.",
  phone_server_exited: "The phone's own server stopped working. Start it again.",
};

/** Why an ended phone ended, as one sentence (the pane's strip, the phone's sheet). */
export function cloudPhoneEndedWords(endReason: string | null | undefined, phone?: { idleSeconds?: number | null } | null): string {
  if (!endReason) return "It stopped.";
  if (endReason === "idle") return `It stopped after ${cloudPhoneIdleMinutesOf(phone)} minutes with nothing to do.`;
  return CLOUD_PHONE_END_REASONS[endReason] ?? `It ended (${endReason}).`;
}

/** What a Keep on answer means for the person: null when it worked. */
export async function keepCloudPhoneOn(pin: OpenProjectBinding | null): Promise<string | null> {
  const answer = await window.ade.cloudPhone.keepAlive(pin);
  await readCloudPhoneStatus(pin).catch(() => null);
  return answer.ok ? null : CLOUD_PHONE_ALREADY_STOPPED;
}

/**
 * Stops a cloud iPhone without waking a resting cloud computer: stranded phones
 * and resting/account-answered pins go straight to the account server
 * (`phoneAccountStop`), and a direct stop falls back to the account server if
 * the computer fails to answer.
 */
export async function stopCloudPhone(
  pin: OpenProjectBinding | null,
  phoneId: string | null,
  stranded = false,
  api: typeof window.ade.cloudPhone = window.ade.cloudPhone,
): Promise<void> {
  const accountStop = window.ade?.cloud?.phoneAccountStop;
  if ((stranded || isAccountAnsweredPin(pin)) && phoneId && accountStop) {
    await accountStop(phoneId);
    return;
  }
  try {
    await api.stop(pin);
  } catch (caught) {
    if (!phoneId || !accountStop) throw caught;
    console.warn("cloud_phone.stop_via_account", caught instanceof Error ? caught.message : String(caught));
    await accountStop(phoneId);
  }
}

/** Reads the account's phone through `pin`'s machine and publishes it. Throws what the read throws. */
export async function readCloudPhoneStatus(pin: OpenProjectBinding | null): Promise<CloudPhoneStatusView> {
  const startedAt = Date.now();
  const stamp = accountReadStamp();
  const status = await window.ade.cloudPhone.status(pin);
  publishCloudPhoneStatus(status, startedAt, stamp);
  return status;
}

/*
 * The cloud iPhone marks on screen: a session whose agent drives the phone
 * shows it on its row and header (`SessionToolUseMarks`), with the phone's
 * status and Stop. The top bar shows the phone only while no mark on screen
 * does, so a phone with no known chat still has one place to stop it.
 */
let phoneMarks = 0;
const phoneMarkListeners = new Set<() => void>();

function subscribePhoneMarks(listener: () => void): () => void {
  phoneMarkListeners.add(listener);
  return () => phoneMarkListeners.delete(listener);
}

const phoneMarkShown = (): boolean => phoneMarks > 0;

/**
 * Counts the cloud iPhone mark at `ref` while it is on screen: in the
 * viewport and not hidden with its page (Work stays mounted under another
 * tab) or scrolled out of a list. Without an IntersectionObserver (tests) a
 * mounted mark counts.
 */
export function useCloudPhoneMarkOnScreen(ref: RefObject<Element | null>): void {
  useEffect(() => {
    const el = ref.current;
    if (!el) return undefined;
    let counted = false;
    const set = (next: boolean) => {
      if (next === counted) return;
      counted = next;
      phoneMarks += next ? 1 : -1;
      for (const listener of phoneMarkListeners) listener();
    };
    if (typeof IntersectionObserver === "undefined") {
      set(true);
      return () => set(false);
    }
    const observer = new IntersectionObserver((entries) => {
      const entry = entries[entries.length - 1];
      if (entry) set(entry.isIntersecting);
    });
    observer.observe(el);
    return () => {
      observer.disconnect();
      set(false);
    };
  }, [ref]);
}

/** Whether a session on screen shows the cloud iPhone mark. */
export function useCloudPhoneMarkShown(): boolean {
  return useSyncExternalStore(subscribePhoneMarks, phoneMarkShown, phoneMarkShown);
}

/**
 * A clock for the strip and the top bar: `now`, ticking only while `active`
 * and the window is visible. `fastMs` while `fast` (a countdown's last
 * stretch), else `slowMs`.
 */
export function usePhoneClock(active: boolean, fast: boolean, slowMs = 15_000, fastMs = 1_000): number {
  const [now, setNow] = useState(() => Date.now());
  useEffect(() => {
    if (!active) return undefined;
    let timer: number | undefined;
    const tick = () => {
      if (document.visibilityState === "visible") setNow(Date.now());
      timer = window.setTimeout(tick, fast ? fastMs : slowMs);
    };
    setNow(Date.now());
    timer = window.setTimeout(tick, fast ? fastMs : slowMs);
    const onVisible = () => { if (document.visibilityState === "visible") setNow(Date.now()); };
    document.addEventListener("visibilitychange", onVisible);
    return () => {
      window.clearTimeout(timer);
      document.removeEventListener("visibilitychange", onVisible);
    };
  }, [active, fast, fastMs, slowMs, setNow]);
  return now;
}

/*
 * The top bar's own reads, for a phone no pane in this window watches: once
 * when it mounts, when the window comes back to the front (at most every
 * 15 s), every 30 s while a phone runs (to see it end), and every 2 minutes
 * while the account has the phone and none runs (an agent may start one).
 * Nothing at all while the window is hidden, nor for an account without the
 * phone (read again on focus at most every 10 minutes).
 */
const UP_READ_MS = 30_000;
const DOWN_READ_MS = 2 * 60_000;
const NO_ACCESS_READ_MS = 10 * 60_000;
const FOCUS_READ_MIN_MS = 15_000;
const FAIL_BACKOFF_INITIAL_MS = 30_000;
const FAIL_BACKOFF_MAX_MS = 10 * 60_000;

// Module-level attempt/backoff tracking so offline or timed-out failures do not
// re-fire on every window focus or project tab switch (`pinKey` change).
let lastAttemptAt = 0;
let consecutiveFailures = 0;
let nextAllowedAttemptAt = 0;
let activeBackgroundReadNow: (() => void) | null = null;

function resetBackgroundReadBackoff(): void {
  lastAttemptAt = 0;
  consecutiveFailures = 0;
  nextAllowedAttemptAt = 0;
}

function recordBackgroundReadFailure(now: number): void {
  consecutiveFailures += 1;
  const delayMs = Math.min(
    FAIL_BACKOFF_MAX_MS,
    FAIL_BACKOFF_INITIAL_MS * 2 ** Math.min(consecutiveFailures - 1, 6),
  );
  nextAllowedAttemptAt = now + delayMs;
}

export function useCloudPhoneBackgroundReads(pin: OpenProjectBinding | null, enabled: boolean) {
  const value = useCloudPhoneLive();
  const scope = useAccountScope();
  const up = cloudPhoneIsUp(value);
  const access = value.status?.access ?? null;
  const pinKey = pin?.key ?? null;
  useEffect(() => {
    const api = typeof window === "undefined" ? undefined : window.ade?.cloudPhone;
    if (!enabled || scope === null || typeof api?.status !== "function") return undefined;
    let cancelled = false;
    let inFlight = false;
    const canAttempt = (minGapMs: number): boolean => {
      const now = Date.now();
      if (now < nextAllowedAttemptAt) return false;
      const lastFresh = Math.max(read().readAt, lastAttemptAt);
      return now - lastFresh >= minGapMs;
    };
    const readNow = () => {
      if (inFlight || document.visibilityState !== "visible" || accountScope() === null) return;
      const now = Date.now();
      if (now < nextAllowedAttemptAt) return;
      inFlight = true;
      lastAttemptAt = now;
      const stamp = accountReadStamp();
      api.status(pin).then(
        (status) => {
          // The phone is account-wide, not per-project: if the user switched
          // project tabs (`cancelled`) while this read was in flight, still
          // publish the fresh status as long as the account stamp is current.
          if (isAccountReadCurrent(stamp) && accountScope() !== null) {
            publishCloudPhoneStatus(status, now, stamp);
          }
        },
        () => {
          // Ignore stale rejections from a superseded account or older than a
          // newer successful read; do not clobber live state or backoff.
          if (!isAccountReadCurrent(stamp)) return;
          if (accountScope() === null) {
            emit(EMPTY);
            return;
          }
          if (now < read().readAt) return;
          if (cancelled) {
            // A tab switched while an initial read failed before any status
            // arrived: clear only this attempt's timestamp and let the active
            // tab retry once without waiting a full cadence.
            if (read().readAt === 0 && lastAttemptAt === now) {
              lastAttemptAt = 0;
              activeBackgroundReadNow?.();
            }
            return;
          }
          // An older brain or offline: keep what was shown and back off
          // exponentially so focus and tab switches do not hammer the brain.
          recordBackgroundReadFailure(Date.now());
        },
      ).finally(() => { inFlight = false; });
    };
    activeBackgroundReadNow = readNow;
    const cadence = up ? UP_READ_MS : access === "on" ? DOWN_READ_MS : NO_ACCESS_READ_MS;
    // A read or attempt newer than the cadence (a pane's or a recent failed attempt) stands in for this one.
    if (canAttempt(Math.min(cadence, FOCUS_READ_MIN_MS))) readNow();
    const timer = window.setInterval(() => {
      if (canAttempt(cadence - 1_000)) readNow();
    }, cadence);
    const onFocus = () => {
      if (canAttempt(access === "on" || up ? FOCUS_READ_MIN_MS : NO_ACCESS_READ_MS)) readNow();
    };
    window.addEventListener("focus", onFocus);
    return () => {
      cancelled = true;
      if (activeBackgroundReadNow === readNow) activeBackgroundReadNow = null;
      window.clearInterval(timer);
      window.removeEventListener("focus", onFocus);
    };
    // The pin object can be rebuilt with the same key.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [enabled, scope, pinKey, up, access]);
}
