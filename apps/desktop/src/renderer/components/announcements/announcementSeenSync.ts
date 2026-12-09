import {
  accountCreatedAtFromUserId,
  ANNOUNCEMENTS_SEEN_SETTING_KEY,
  normalizeSeenAnnouncements,
  seenAnnouncementsCover,
  type SeenAnnouncementsMap,
} from "../../../shared/announcementsSeen";
import { createAccountValueSync, useAccountValueSync } from "../../lib/accountValueSync";
import { isWebClientMode } from "../../lib/webClientMode";
import { createLocalStore, storedRecord } from "../../onboarding/localStore";
import { setUnaskedAccountCreatedAt } from "../../onboarding/unaskedBudget";
import { DESKTOP_ONLY_ANNOUNCEMENT_IDS } from "./announcementPages";
import {
  mergeSeenAnnouncementsFromAccount,
  readSeenAnnouncements,
  setAnnouncementsAccountCreatedAt,
  subscribeSeenAnnouncements,
} from "./announcementSeen";

/**
 * Keeps the "What's new" seen pages on the account, so a page seen on one
 * desktop does not show again in ADE Web or on another computer.
 *
 * One account setting (`announcements.seen`, account-wide) holds the union of
 * desktop computers' seen pages. On desktop, a pass reads it, adds what it
 * holds to this computer's copy, and writes the union back when this computer
 * knows a page the account does not.
 *
 * Non-desktop surfaces (ADE Web and browser-mock previews) are strictly
 * read-only for account-wide `announcements.seen`: `deploy-web.yml` ships
 * `main` to ADE Web before Desktop releases ship, and desktop-only pages must
 * never be marked seen by a browser session. ADE Web still merges remote
 * desktop seen marks into its own localStorage so features already seen on
 * Desktop do not repeat in the browser.
 *
 * The local copy is per computer and an account is not: pages this computer
 * saw under another account stay seen here but are never written to this one
 * (`accountMarkStore`).
 *
 * The pass loop, the brain pull and the relay are `accountValueSync.ts`'s.
 */

/** A pass never holds the in-project showing back longer than this. */
const PASS_TIMEOUT_MS = 8_000;

/**
 * The account this computer last reconciled with, and the pages it already
 * held when that account signed in in place of another: those belong to the
 * other account, so they are not written to this one.
 */
type AccountMark = { userId: string; foreign: string[] };
const accountMarkStore = createLocalStore<AccountMark | null>({
  key: "ade.announcements.seenAccount.v1",
  event: "ade:announcements-seen-account",
  parse: (stored) => {
    const record = storedRecord(stored);
    const userId = typeof record?.userId === "string" ? record.userId : "";
    if (!userId) return null;
    const foreign = Array.isArray(record?.foreign) ? record.foreign.filter((id): id is string => typeof id === "string") : [];
    return { userId, foreign };
  },
});

/** This account's mark, written first when the account changed. */
function accountMarkFor(userId: string): AccountMark {
  const mark = accountMarkStore.get();
  if (mark?.userId === userId) return mark;
  // The first account here owns the pages seen before any sign-in; a later
  // account owns none of the pages already here.
  const next = { userId, foreign: mark ? Object.keys(readSeenAnnouncements()) : [] };
  accountMarkStore.set(next);
  return next;
}

/** True when running on ADE Web or a browser-mock preview rather than the Electron desktop app. */
export function isNonDesktopAnnouncementSurface(): boolean {
  if (isWebClientMode()) return true;
  return typeof window !== "undefined" && window.__adeBrowserMock === true;
}

/**
 * Computes what to write back to account-wide `announcements.seen`, or `null`
 * when nothing should be written.
 *
 * Non-desktop surfaces (ADE Web / browser mock) never write account-wide seen
 * marks back to the account so features deployed early on `main` to ADE Web
 * (and desktop-only pages) are never hidden before Desktop ships them.
 */
export function computeSeenAnnouncementsAccountWrite({
  remote,
  merged,
  foreign,
  isWebSurface,
  desktopOnlyIds = DESKTOP_ONLY_ANNOUNCEMENT_IDS,
}: {
  remote: SeenAnnouncementsMap;
  merged: SeenAnnouncementsMap;
  foreign: ReadonlySet<string>;
  isWebSurface: boolean;
  desktopOnlyIds?: ReadonlySet<string>;
}): SeenAnnouncementsMap | null {
  if (isWebSurface) {
    // ADE Web / browser previews read remote marks into localStorage so desktop-seen
    // pages don't repeat on web, but never write seen marks back account-wide.
    void desktopOnlyIds;
    return null;
  }
  const own = Object.fromEntries(
    Object.entries(merged).filter(([id]) => !foreign.has(id) || id in remote),
  );
  return seenAnnouncementsCover(remote, own) ? null : own;
}

const seenSync = createAccountValueSync({
  key: ANNOUNCEMENTS_SEEN_SETTING_KEY,
  timeoutMs: PASS_TIMEOUT_MS,
  fingerprint: ["announcements", "seen-sync"],
  onAccount: (userId) => {
    // First: the showing waits for this pass, and a page from before the
    // account was created must not show to a new one.
    setAnnouncementsAccountCreatedAt(accountCreatedAtFromUserId(userId));
    setUnaskedAccountCreatedAt(accountCreatedAtFromUserId(userId));
    if (userId) accountMarkFor(userId);
  },
  reconcile: ({ remote: value, userId }) => {
    const remote = normalizeSeenAnnouncements(value);
    const merged = mergeSeenAnnouncementsFromAccount(remote);
    const foreign = new Set(accountMarkFor(userId).foreign);
    const write = computeSeenAnnouncementsAccountWrite({
      remote,
      merged,
      foreign,
      isWebSurface: isNonDesktopAnnouncementSurface(),
    });
    return { write };
  },
});

const LOCAL_CHANGES = [subscribeSeenAnnouncements];

/**
 * One reconcile with the account. Resolves when it is done, failed, or took
 * too long; never rejects. A call while one runs makes one more pass after it.
 */
export function reconcileSeenAnnouncements(): Promise<void> {
  return seenSync.reconcile();
}

/**
 * Reconciles when the app opens, when an account signs in, when the brain
 * pulls new account settings, and when this computer marks a page seen.
 */
export function useAnnouncementSeenSync(): void {
  useAccountValueSync(seenSync, LOCAL_CHANGES);
}
