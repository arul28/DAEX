import { useEffect, useSyncExternalStore } from "react";
import { hasCloudAccountHours, type CloudAccountState, type CloudFreeModelsState, type CloudMachinesResult, type CloudSponsoredChoice, type CloudSponsoredConsent, type CloudSponsoredState } from "../../shared/adeCloud";
import { adeCloudEnabled, useAdeCloudEnabled } from "./cloudAccess";
import { BRAND } from "../../shared/brand";
import { AdeExpectedError } from "../../shared/expectedError";
import { registerAccountOwnedCache } from "./accountOwnedCaches";
import { captureCloudAds } from "../lib/cloudAdsAnalytics";

/**
 * The ADE Cloud account (plan, hours, disk, referral) for the always-on
 * surfaces: the header's meter, the sidebar invite pill, Settings › Account.
 *
 * Two writers keep it current:
 * - every read of the shared computer list (`useCloudMachines`, the dashboard
 *   and the composer) publishes its account here, so a plan change or a Free
 *   up space on the dashboard reaches the header at once;
 * - this store reads the list itself once when the first surface subscribes
 *   (unless the shared list already gave an account), whenever the last answer
 *   from either writer is 5 minutes old, and on ADE Cloud's change events
 *   while nothing watches the shared list (which reads on them itself). At
 *   most one read per 5 minutes from the timer; never on focus.
 *
 * Losing access (`not_connected`, `access_refused`) drops the account; a blip
 * (`unreachable`, an answer without plan and hours) keeps the last one.
 *
 * Account level, so no pin. Only an account ADE Cloud lets in sees it; when
 * access turns off the account is dropped at once, and a read that was already
 * running when it did is ignored.
 */

const REFRESH_MS = 5 * 60_000;
/** How often the timer looks at the age of the last answer (a comparison, not a read). */
const CHECK_MS = 60_000;

let account: CloudAccountState | null = null;
/** When a list read last answered, from either writer: the timer reads only once this is 5 minutes old. */
let lastAccountAt = 0;
// Failed list reads keep the old account on screen but cannot renew a grant.
let freeModelsReadAt = 0;
let viewerGeneration = 0;

let generation = 0;
let reading = false;
let readAgain = false;
/** The shared computer list is watched (and read on focus and cloud events): this store takes its account from it. */
let fed = false;
let timer: number | null = null;
let offStatus: (() => void) | null = null;
const listeners = new Set<() => void>();
/**
 * The last read answered with no account while none is known (a failed call,
 * a blip, no access): the account is unknown, not "no plan". A surface that
 * must know the plan before it acts (the new-scout sheet's computer limit)
 * says so with Retry instead of waiting forever.
 */
let readFailed = false;

function setReadFailed(next: boolean): void {
  if (next === readFailed) return;
  readFailed = next;
  for (const listener of listeners) listener();
}

function publish(next: CloudAccountState | null): void {
  if (next === account) return;
  if (account?.freeModels?.consent !== next?.freeModels?.consent) viewerGeneration += 1;
  account = next;
  for (const listener of listeners) listener();
  publishRoutedParents(next);
}

registerAccountOwnedCache("cloud: account store", () => {
  lastAccountAt = 0;
  reading = false;
  forget();
});

/**
 * The chats the account server names as ones that made a lane on DAEX Cloud
 * (`sponsoredCards.routed.parentChats`), with their own listeners, told only
 * when that list changes: a chat on the person's own machine watches this, not
 * the account, so while routed cards are off it costs no subscription to the
 * account read and never redraws for it.
 */
let routedParents: ReadonlySet<string> = new Set();
const routedListeners = new Set<() => void>();

function publishRoutedParents(next: CloudAccountState | null): void {
  const list = next?.sponsoredCards?.routed?.parentChats ?? [];
  if (list.length === routedParents.size && list.every((chatId) => routedParents.has(chatId))) return;
  routedParents = new Set(list);
  for (const listener of routedListeners) listener();
}

function subscribeRoutedParents(listener: () => void): () => void {
  routedListeners.add(listener);
  return () => routedListeners.delete(listener);
}

/**
 * Take one answer of the list. No access (`not_connected`, `access_refused`)
 * drops the account; a blip (`unreachable`, or `ok` without plan and hours)
 * keeps the last one, as the shared list keeps its last answer while a
 * refresh runs.
 */
function take(result: CloudMachinesResult | null | undefined): void {
  lastAccountAt = Date.now();
  if (!result) {
    setReadFailed(account == null);
    return;
  }
  if (result.state === "not_connected" || result.state === "access_refused") publish(null);
  else if (result.state === "ok" && hasCloudAccountHours(result.account)) {
    freeModelsReadAt = Date.now();
    publish(result.account);
  }
  setReadFailed(account == null);
}

/** A read of the computer list answered (from `useCloudMachines`): its account is the newest. */
export function noteCloudAccountRead(result: CloudMachinesResult | null | undefined): void {
  take(result);
}

/**
 * The account's sponsored answer changed (the server's reply to it): every
 * surface reading this store sees it at once, before the next list read.
 */
export function noteCloudSponsoredState(next: CloudSponsoredState | null | undefined): void {
  if (!account || !next) return;
  publish({ ...account, sponsored: next });
}

/**
 * Saves the account's answer on the server, then every surface here sees it. Throws when it couldn't save.
 * `confirmed`: a yes the person confirmed a second time (`turnOnSponsoredCards`).
 */
/** Reads the account again, for a rate the server just moved. (Lazy: the shared list's module imports this one.) */
export function refreshCloudAccount(): void {
  void import("../components/remoteTargets/useCloudMachines")
    .then(({ refreshCloudMachines }) => refreshCloudMachines())
    .catch(() => undefined);
}

/**
 * Reads the account again when the last answer is older than `ageMs`: for a
 * surface that follows a number while it is open. Never while a read is out:
 * a new one drops it, so on a slow connection none would ever land.
 */
export function refreshCloudAccountIfOlder(ageMs: number): void {
  if (Date.now() - lastAccountAt < ageMs) return;
  void import("../components/remoteTargets/useCloudMachines")
    .then(({ cloudMachinesReading, refreshCloudMachines }) => {
      if (!cloudMachinesReading()) refreshCloudMachines();
    })
    .catch(() => undefined);
}

/**
 * Fetches a fresh cloud account snapshot directly from the server, updates
 * this store, and returns it (or null if unavailable, signed out, or the
 * account changed mid-request). Rejects when the read itself fails, for the
 * caller to report.
 */
export async function refreshCloudAccountNow(): Promise<CloudAccountState | null> {
  const listMachines = window.ade?.cloud?.listMachines;
  if (!listMachines) return null;
  const current = generation;
  let viewer = viewerGeneration;
  let result = await listMachines();
  if (current !== generation) return null;
  // A save can win before this account has ever loaded. Fetch once more
  // under the saved choice instead of treating the cold cache as a denial.
  if (!account && viewer !== viewerGeneration && result?.state === "ok") {
    viewer = viewerGeneration;
    result = await listMachines();
  }
  if (current !== generation) return null;
  // A consent save or a newer account read won the race. Never publish or
  // return the stale grant to a pending send.
  if (viewer !== viewerGeneration && result?.state === "ok") return account;
  take(result);
  refreshCloudAccount();
  return result?.state === "ok" && hasCloudAccountHours(result.account) ? result.account : null;
}

export async function setCloudSponsoredConsent(consent: CloudSponsoredChoice, confirmed = false, since = generation, noticeSeen = false): Promise<void> {
  const set = window.ade?.cloud?.setSponsoredConsent;
  if (!set) throw new Error(`${BRAND.NAME} can't save that here.`);
  // Asked of an account signed out since (a confirm stayed open meanwhile): not this account's answer.
  if (since !== generation) return;
  const current = generation;
  let next: Awaited<ReturnType<typeof set>>;
  try {
    next = await set(consent, confirmed, noticeSeen);
  } catch (error) {
    // A refusal often means this copy is stale (the answer changed on another device, or a yes
    // now needs the second confirm): read the account again so the next try asks right.
    if (current === generation) refreshCloudAccount();
    throw error;
  }
  if (!next) throw new Error(`${BRAND.NAME} couldn't reach your account. Try again in a moment.`);
  if ("refused" in next) {
    // The server's reason (its hourly limit, a country without ads, a yes that needs a second confirm):
    // the person's to read, not a failure. The account is read again, as for a refusal above.
    if (current === generation) refreshCloudAccount();
    throw new AdeExpectedError(next.message, "user");
  }
  // Another account signed in meanwhile: this answer was the old account's, and is not counted under the new one.
  if (current !== generation) return;
  if (consent === "granted" || consent === "declined") captureCloudAds({ action: "ads_answered", outcome: consent });
  noteCloudSponsoredState(next);
  // Pricing v3: the server holds the ads switch and every price in `pricing`.
  // The answer it just took shows at once (the switch, which price leads),
  // then the account is read again for the computers' prices the server moved.
  if (account?.pricing) {
    const ads = account.pricing.ads;
    publish({
      ...account,
      pricing: {
        ...account.pricing,
        ads: {
          ...ads,
          on: consent === "granted" || (consent === "notice" && ads.startsOn) ? ads.available : consent === "declined" ? false : ads.on,
          noticeSeen: ads.noticeSeen || noticeSeen,
          // An answer ends the notice the next reply would have delivered.
          ...(noticeSeen && ads.noticeDue !== undefined ? { noticeDue: false } : {}),
        },
      },
    });
    refreshCloudAccount();
    return;
  }
  // Where Free's Small rule reaches the account, the answer may also have moved
  // Small's rate in the account's catalog (here, or abroad within a week of a
  // US look): read the account again so Small's hours show it.
  if (next.smallNeedsCards || next.smallOutsideUS) refreshCloudAccount();
}

/** A no removes the account's viewer records, even after a later yes. */
export function freeModelViewerGeneration(): number {
  return viewerGeneration;
}

/** A rejected viewer report can be the first sign the grant expired elsewhere. */
export function invalidateFreeModelsRead(): void {
  freeModelsReadAt = 0;
}

/** Send can run before the first account read, or after the window slept. */
export async function freeModelsForSend(): Promise<CloudFreeModelsState | null> {
  if (account?.freeModels && freeModelsReadAt > 0 && Date.now() - freeModelsReadAt < REFRESH_MS) return account.freeModels;
  return (await refreshCloudAccountNow())?.freeModels ?? null;
}

/**
 * Saves the account's answer to the ADE Free Models sheet on the server, then
 * every surface here sees it. Throws when it couldn't save. Account level: the
 * answer holds on every machine, the phone and the web. `termsVersion`: the
 * version of the sheet's text shown with this answer
 * (`ADE_FREE_MODELS_SHEET_TERMS_VERSION`); left out when no sheet was shown.
 */
export async function setCloudFreeModelsConsent(consent: CloudSponsoredConsent, termsVersion?: number, since = generation): Promise<CloudFreeModelsState> {
  const accountChanged = () => new AdeExpectedError("The account changed. Reopen the chat and try again.", "user");
  if (since !== generation) throw accountChanged();
  const set = window.ade?.cloud?.setFreeModelsConsent;
  if (!set) throw new Error(`${BRAND.NAME} can't save that here.`);
  const current = generation;
  let next: CloudFreeModelsState | null;
  try {
    next = await set(consent, termsVersion);
  } catch (error) {
    if (current === generation) refreshCloudAccount();
    throw error;
  }
  if (!next) throw new Error(`${BRAND.NAME} couldn't reach your account. Try again in a moment.`);
  if (current !== generation) throw accountChanged();
  freeModelsReadAt = Date.now();
  // publish advances the generation on a changed answer. A save before the
  // account loaded or a reconfirmation also invalidates earlier reports.
  if (!account || account.freeModels?.consent === next.consent) viewerGeneration += 1;
  if (account) publish({ ...account, freeModels: next });
  // Also drops a read that started before this answer, which would put the old one back.
  refreshCloudAccount();
  // The server keeps a concurrent opt-out even when this window clicked Agree.
  if (next.consent !== consent) throw new AdeExpectedError("Your Free Models choice changed. Check it and try again.", "user");
  return next;
}

let noticeSave: Promise<void> | null = null;

/**
 * The person was just shown that sponsored cards are on (`startsOn`): saves
 * it once, so cards and free Small follow on every machine. A save that fails
 * is an expected outcome (offline, or refused because the person's country no
 * longer starts them on, or an answer saved on another screen meanwhile):
 * `setCloudSponsoredConsent` reads the account again, which shows the
 * question instead, and the next look at the notice tries once more.
 */
export function noteSponsoredNoticeShown(): void {
  if (noticeSave) return;
  noticeSave = setCloudSponsoredConsent("notice")
    .catch(() => undefined)
    .finally(() => {
      noticeSave = null;
    });
}

/** Which signed-in account answers belong to: an answer asked under another one is dropped (`setCloudSponsoredConsent`). */
export function cloudAccountGeneration(): number {
  return generation;
}

/** Whether the shared computer list is watched; while it is, this store does not read on its own. */
export function setCloudAccountFed(next: boolean): void {
  fed = next;
}

function read(): void {
  const list = typeof window === "undefined" ? undefined : window.ade?.cloud?.listMachines;
  if (!list || listeners.size === 0) return;
  if (reading) {
    readAgain = true;
    return;
  }
  reading = true;
  const current = generation;
  const viewer = viewerGeneration;
  void list().then(
    (result) => {
      if (current === generation && (viewer === viewerGeneration || result?.state !== "ok")) take(result);
    },
    () => {
      // A failed call still counts as this period's read: the next try is in 5 minutes.
      lastAccountAt = Date.now();
      if (current === generation) setReadFailed(account == null);
    },
  ).finally(() => {
    reading = false;
    // Something changed while this read ran: read once more for it.
    const again = readAgain && current === generation;
    readAgain = false;
    if (again) read();
  });
}

/** Cloud events read only while the shared list isn't already reading on them. */
function readUnlessFed(): void {
  if (!fed) read();
}

/**
 * At most one list read per 5 minutes, from either writer. While the shared list is
 * watched it makes that read, so its computers and this account stay from one answer.
 */
function readIfOld(): void {
  if (Date.now() - lastAccountAt < REFRESH_MS) return;
  if (!fed) {
    read();
    return;
  }
  refreshCloudAccountIfOlder(REFRESH_MS);
  // A shared read that fails still counts as this period's read: the next try is in 5 minutes.
  lastAccountAt = Date.now();
}

function subscribe(listener: () => void): () => void {
  listeners.add(listener);
  if (listeners.size === 1) {
    if (!fed || account == null) read();
    timer = window.setInterval(readIfOld, CHECK_MS);
    offStatus = window.ade?.cloud?.onStatusChanged?.(readUnlessFed) ?? null;
  }
  return () => {
    listeners.delete(listener);
    if (listeners.size > 0) return;
    if (timer != null) window.clearInterval(timer);
    timer = null;
    offStatus?.();
    offStatus = null;
  };
}

/** Access turned off (sign-out, lost access): drop the account and any read still running. */
function forget(): void {
  generation += 1;
  freeModelsReadAt = 0;
  // Even a cold account may already have posted a viewer report.
  if (account?.freeModels?.consent === undefined) viewerGeneration += 1;
  readAgain = false;
  readFailed = false;
  publish(null);
}

const snapshot = () => account;
const noop = () => () => undefined;
const none = () => null;

/**
 * The account while ADE Cloud is on; null while off, or before the first read
 * answers. `active` false reads nothing and listens to nothing (a surface that
 * needs the account only in one state, such as a chat whose computer was deleted).
 */
/** The account as last read, outside React (null while off or unread). For a one-off check at an event, never to render. */
export function cloudAccountNow(): CloudAccountState | null {
  return account;
}

/**
 * Resolves once the account was read, or after `timeoutMs`. For a one-off pick
 * that depends on the account and runs at launch, before its first read answers.
 */
export function cloudAccountReady(timeoutMs: number): Promise<void> {
  if (account || lastAccountAt > 0 || !adeCloudEnabled()) return Promise.resolve();
  return new Promise((resolve) => {
    const done = () => {
      window.clearTimeout(giveUp);
      stop();
      resolve();
    };
    const giveUp = window.setTimeout(done, timeoutMs);
    const stop = subscribe(done);
  });
}

const phonePriced = () => account?.pricing != null && account.phone?.access === "on";
/** Whether Pricing v3 prices this account's cloud iPhone, as last read (`useCloudAccountPhonePriced` outside a render). */
export const cloudAccountPhonePricedNow = phonePriced;
const notPriced = () => false;

/**
 * Whether Pricing v3 prices this account's cloud iPhone: the account has the
 * phone and the v3 prices. It changes with the plan, not when a phone starts,
 * so a stale read never hides a phone that just started. A boolean, so a big
 * surface (the chat pane) re-renders only when it changes.
 */
export function useCloudAccountPhonePriced(active = true): boolean {
  const enabled = useAdeCloudEnabled() && active;
  return useSyncExternalStore(enabled ? subscribe : noop, enabled ? phonePriced : notPriced, notPriced);
}

const upstream = () => account?.upstream != null;
/** Whether DAEX Upstream reaches this account (`CloudAccountState.upstream`). A boolean: the shell re-renders only when it changes. */
export function useUpstreamReaches(active = true): boolean {
  const enabled = useAdeCloudEnabled(active) && active;
  return useSyncExternalStore(enabled ? subscribe : noop, enabled ? upstream : notPriced, notPriced);
}

export const NO_LANE_IDS: ReadonlySet<string> = new Set();
let taskLaneIds: { of: string; ids: ReadonlySet<string> } = { of: "", ids: NO_LANE_IDS };
/** One set for as long as the account names the same tasks: a read that changes nothing gives the same one. */
const upstreamTaskLaneIds = (): ReadonlySet<string> => {
  const of = account?.upstream?.chats.map((chat) => chat.laneId).join(" ") ?? "";
  if (of !== taskLaneIds.of) taskLaneIds = { of, ids: of ? new Set(of.split(" ")) : NO_LANE_IDS };
  return taskLaneIds.ids;
};
const noLaneIds = () => NO_LANE_IDS;
/** The lanes of the account's Upstream tasks (`upstreamLanes.ts`). */
export function useUpstreamTaskLaneIds(): ReadonlySet<string> {
  const enabled = useAdeCloudEnabled();
  return useSyncExternalStore(enabled ? subscribe : noop, enabled ? upstreamTaskLaneIds : noLaneIds, noLaneIds);
}

const readFailedSnapshot = () => readFailed;

/**
 * Whether the account read failed with no account known (`readFailed`). False
 * while a first read is still running: the caller shows "reading" then.
 */
export function useCloudAccountReadFailed(active = true): boolean {
  const enabled = useAdeCloudEnabled(active) && active;
  return useSyncExternalStore(enabled ? subscribe : noop, enabled ? readFailedSnapshot : notPriced, notPriced);
}

/** Retry for a surface showing `useCloudAccountReadFailed`: one list read now (only while something watches). */
export function retryCloudAccountRead(): void {
  setReadFailed(false);
  read();
}

/** A chat's moment read of the account (`useCloudRoutedParent`): at most one a minute in this window, and none within a minute of any read. */
const MOMENT_READ_MS = 60_000;
let momentReadAt = 0;

function readAtMoment(): void {
  const now = Date.now();
  if (now - lastAccountAt < MOMENT_READ_MS || now - momentReadAt < MOMENT_READ_MS) return;
  momentReadAt = now;
  refreshCloudAccount();
}

/**
 * Whether the account server names `chatId` as a chat that made a lane on DAEX
 * Cloud (`publishRoutedParents`). It subscribes to nothing but that list: the
 * account is read once when the chat mounts and nothing read it yet in this
 * window (a cold start), and, only while the account read names routed cards
 * and this chat is not named yet, once as each of its turns ends (a turn that
 * launched a lane). Never on a timer; at most one such read a minute.
 */
export function useCloudRoutedParent(chatId: string | null, active = true, turnActive = false): boolean {
  const enabled = useAdeCloudEnabled(active) && active && chatId != null;
  const parent = useSyncExternalStore(
    enabled ? subscribeRoutedParents : noop,
    enabled ? () => routedParents.has(chatId!) : notPriced,
    notPriced,
  );
  useEffect(() => {
    if (!enabled || parent || turnActive) return;
    if (lastAccountAt === 0 || account?.sponsoredCards?.routed) readAtMoment();
  }, [enabled, parent, turnActive]);
  return parent;
}

export function useCloudAccount(active = true): CloudAccountState | null {
  // Inactive, it watches nothing: a picker that may never offer DAEX Free Models costs no subscription.
  const cloudOn = useAdeCloudEnabled(active);
  const enabled = cloudOn && active;
  const value = useSyncExternalStore(enabled ? subscribe : noop, enabled ? snapshot : none, none);
  useEffect(() => {
    // Only a watching reader may drop the account: an idle one reads a stale answer.
    if (active && !cloudOn) forget();
  }, [active, cloudOn]);
  return enabled ? value : null;
}
