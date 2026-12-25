import { createLocalStore, finiteNumber } from "./localStore";

/**
 * One budget for everything ADE shows that the person did not ask for:
 * "What's new" opening by itself, feature tip cards, "Found" toasts and
 * surveys. Each keeps
 * its own pace too; this is the cap over all of them together, so a day
 * never brings a What's new, a tip and a survey on top of each other.
 *
 * - **At most one a day**, whichever kind it is. A situational suggestion
 *   (a real signal, like usage running low) is not held back by the budget,
 *   but it spends it, so nothing else follows it that day. In the account's
 *   first week it is held back by the day's gap too
 *   (`situationalSuggestions.ts`, from `unaskedAccountAgeMs`).
 * - **A new account's first three days are quiet.** The person is learning
 *   ADE; the tour and their own work come first.
 *
 * The last showing follows the account (`onboardingSync.ts`), so the desktop
 * and ADE Web share one budget. Until the account is known, this computer's
 * copy decides and a new account is not assumed.
 */

/** See `main.ts`: written out at each use, or the bundler keeps the code. */
declare const __ADE_DEV_HARNESS__: boolean | undefined;

/** A little under a day, so a daily habit is not missed by minutes. */
export const UNASKED_GAP_MS = 20 * 3_600_000;
/** A new account sees nothing unasked for this long. */
const NEW_ACCOUNT_QUIET_MS = 3 * 24 * 3_600_000;

const lastShownStore = createLocalStore({
  key: "ade.unasked.lastShownAt.v1",
  event: "ade:unasked-last-shown",
  parse: (stored) => finiteNumber(stored) ?? 0,
});

/**
 * Showings waiting to open that keep the budget without spending it yet
 * ("What's new" after an update, waiting for a quiet moment). Held only in this
 * window's memory: a quit before it opens spends nothing.
 */
let holds = 0;
/** While held, the time something else asks again (a release asks at once). */
const HOLD_RECHECK_MS = 60_000;

/** When the signed-in account was created; null when signed out or unknown. */
let accountCreatedAt: number | null = null;

/** Set by the onboarding sync pass, from the signed-in account's id. */
export function setUnaskedAccountCreatedAt(createdAt: number | null): void {
  if (accountCreatedAt === createdAt) return;
  accountCreatedAt = createdAt;
  // A timer armed before the account was known re-plans with its quiet days.
  lastShownStore.notify();
}

/** How old the signed-in account is; null when signed out or its creation time is unknown. */
export function unaskedAccountAgeMs(now = Date.now()): number | null {
  return accountCreatedAt != null ? now - accountCreatedAt : null;
}

export function lastUnaskedAt(): number {
  return lastShownStore.get();
}

/** Takes a later showing from another computer or ADE Web. */
export function adoptLastUnaskedAt(at: number | undefined): void {
  if (at !== undefined && at > lastShownStore.get()) lastShownStore.set(at);
}

/** Another account signed in here: its last showing replaces this computer's. */
export function replaceLastUnaskedAt(at: number | undefined): void {
  lastShownStore.set(at ?? 0);
}

/** The earliest time something unasked may show (0: now). */
export function nextUnaskedAt(): number {
  if (holds > 0) return Date.now() + HOLD_RECHECK_MS;
  const last = lastShownStore.get();
  const afterGap = last ? last + UNASKED_GAP_MS : 0;
  const afterQuiet = accountCreatedAt != null ? accountCreatedAt + NEW_ACCOUNT_QUIET_MS : 0;
  return Math.max(afterGap, afterQuiet);
}

export function unaskedAllowed(now = Date.now()): boolean {
  // Nobody is there to close it, and it would cover the app under test.
  if (typeof __ADE_DEV_HARNESS__ === "boolean" && __ADE_DEV_HARNESS__ && window.ade?.app?.devHarness) return false;
  return holds === 0 && now >= nextUnaskedAt();
}

/** A showing waiting to open keeps the budget (`holdUnasked`). */
export function unaskedHeld(): boolean {
  return holds > 0;
}

/**
 * Keeps the budget for a showing that will open: nothing else unasked shows
 * until the returned release runs. The showing spends the budget
 * (`markUnaskedShown`) when it opens, then releases; one that never opens only
 * releases.
 */
export function holdUnasked(): () => void {
  holds += 1;
  lastShownStore.notify();
  let released = false;
  return () => {
    if (released) return;
    released = true;
    holds -= 1;
    lastShownStore.notify();
  };
}

/** Something unasked showed: nothing else unasked for a day. */
export function markUnaskedShown(now = Date.now()): void {
  if (now > lastShownStore.get()) lastShownStore.set(now);
}

export function subscribeUnaskedBudget(listener: () => void): () => void {
  return lastShownStore.subscribe(listener);
}
