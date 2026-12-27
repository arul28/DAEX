import { useSyncExternalStore } from "react";
import { ANNOUNCEMENT_PAGES, type AnnouncementPageDef } from "./announcementPages";
import { createLocalStore, finiteNumber, storedRecord } from "../../onboarding/localStore";
import { markUnaskedShown } from "../../onboarding/unaskedBudget";
import { isWebClientMode, webClientVersion } from "../../lib/webClientMode";
import {
  mergeSeenAnnouncements,
  seenAnnouncementsCover,
  type SeenAnnouncementsMap,
} from "../../../shared/announcementsSeen";
import { bundledReleaseNotes } from "../../../shared/bundledReleaseNotes";
import { shippedVersionOrNull, updateTrackOfVersion } from "../../../shared/updateTrack";
import { compareUpdateVersions } from "../../../shared/updateVersions";

/**
 * Which "What's new" pages have been shown, and when this computer last showed
 * any. The seen pages are kept in this renderer's localStorage and also follow
 * the account (`announcementSeenSync.ts`), so a page seen on one computer does
 * not show again on another. Signed out, the local copy is all there is. When
 * this computer last showed a page stays per computer.
 *
 * Freshness is anchored to when this machine first ran a build containing each
 * page (`firstAvailableStore`), with graceful fallback to the page's static
 * `added` date so users on slower rollout rings still see new features for 21
 * days after receiving them, while existing machines upgrading to this code do
 * not revive already-expired historical pages.
 *
 * A page added before the signed-in account was created never shows by
 * itself: a new account starts with only what is new after it joined
 * (`setAnnouncementsAccountCreatedAt`, from the sync pass). Nothing is written
 * for this, so it cannot hide a page from an existing account through a sync
 * race; Help › What's new still lists every page.
 */

/** Same key as before the catalogue: its values were revisions, and any value means shown. */
export const ANNOUNCEMENTS_SEEN_STORAGE_KEY = "ade.announcements.seen.v1";
const LAST_SHOWN_STORAGE_KEY = "ade.announcements.lastShownAt.v1";
export const FIRST_AVAILABLE_STORAGE_KEY = "ade.announcements.firstAvailableAt.v1";
const HELD_PAGES_STORE = "ade.announcements.held.v1";
const LAST_AFTER_UPDATE_SHOWN_STORAGE_KEY = "ade.announcements.lastAfterUpdateAt.v1";
const LAST_ANNOUNCED_VERSION_STORAGE_KEY = "ade.announcements.lastAnnouncedVersion.v1";

/** A page shows by itself for this long after this machine first had a build with it (or its `added` date). */
export const FRESH_MS = 21 * 24 * 60 * 60 * 1000;
/** Pages per showing. */
export const PAGES_PER_SHOWING = 2;
/** On Beta, show after-update What's New at most once every 24 hours. */
export const BETA_AFTER_UPDATE_GAP_MS = 24 * 60 * 60 * 1000;

type SeenMap = SeenAnnouncementsMap;
export type FirstAvailableState = {
  seededAt: number;
  pages: Record<string, number>;
};

function parseSeen(stored: unknown): SeenMap {
  const out: SeenMap = {};
  for (const [id, value] of Object.entries(storedRecord(stored) ?? {})) {
    const seen = finiteNumber(value);
    if (seen !== undefined) out[id] = seen;
  }
  return out;
}

function parseFirstAvailable(stored: unknown): FirstAvailableState | null {
  const record = storedRecord(stored);
  const seededAt = finiteNumber(record?.seededAt);
  if (seededAt === undefined) return null;
  const pages = parseSeen(record?.pages);
  return { seededAt, pages };
}

function parseVersionString(stored: unknown): string | null {
  if (typeof stored !== "string") return null;
  const trimmed = stored.trim();
  return trimmed.length > 0 ? trimmed : null;
}

const seenStore = createLocalStore({ key: ANNOUNCEMENTS_SEEN_STORAGE_KEY, event: "ade:announcements-seen", parse: parseSeen });
const announcementsLastShownStore = createLocalStore({
  key: LAST_SHOWN_STORAGE_KEY,
  event: "ade:announcements-last-shown",
  parse: (stored) => finiteNumber(stored) ?? 0,
});
/**
 * Pages a window could not offer because it was not known yet whether this
 * account has them (offline, a failed or slow read), and the newest version that ran.
 * They keep their chance for the next update's window: never a second window
 * in the same version. Ids only, never an account's answer.
 */
type HeldPages = { version: string | null; ids: readonly string[] };
const NOTHING_HELD: HeldPages = { version: null, ids: [] };
const heldStore = createLocalStore<HeldPages>({
  key: HELD_PAGES_STORE,
  event: "ade:announcements-held",
  parse: (stored) => {
    const record = storedRecord(stored);
    if (!Array.isArray(record?.ids)) return NOTHING_HELD;
    return { version: parseVersionString(record.version), ids: record.ids.filter((id): id is string => typeof id === "string") };
  },
});
const firstAvailableStore = createLocalStore<FirstAvailableState | null>({
  key: FIRST_AVAILABLE_STORAGE_KEY,
  event: "ade:announcements-first-available",
  parse: parseFirstAvailable,
});
const lastAfterUpdateShownStore = createLocalStore({
  key: LAST_AFTER_UPDATE_SHOWN_STORAGE_KEY,
  event: "ade:announcements-last-after-update",
  parse: (stored) => finiteNumber(stored) ?? 0,
});
const lastAnnouncedVersionStore = createLocalStore<string | null>({
  key: LAST_ANNOUNCED_VERSION_STORAGE_KEY,
  event: "ade:announcements-last-announced-version",
  parse: parseVersionString,
});

/** When the signed-in account was created; null when signed out or unknown. */
let accountCreatedAt: number | null = null;

/** Set by the account sync pass (`announcementSeenSync.ts`) before it resolves. */
export function setAnnouncementsAccountCreatedAt(createdAt: number | null): void {
  accountCreatedAt = createdAt;
}

export function announcementAddedAt(page: Pick<AnnouncementPageDef, "added">): number {
  const time = Date.parse(`${page.added}T12:00:00Z`);
  return Number.isFinite(time) ? time : 0;
}

/** Null while it is not known yet whether this account has the feature. */
const availableHere = (page: AnnouncementPageDef): boolean | null => {
  if (page.desktopOnly && isWebClientMode()) return false;
  return page.available ? page.available() : true;
};

/** Known to be there for this account: only such a page may show. */
export const announcementOffered = (page: AnnouncementPageDef): boolean => availableHere(page) === true;

/**
 * The version running now; null in a development build. The notes built into
 * this code come first: an update applied in place reloads the window, which
 * keeps the `appVersion` it was created with. ADE Web deploys many times
 * between releases, so there only the release counts.
 */
export function announcementsRunningVersion(): string | null {
  if (isWebClientMode()) return shippedVersionOrNull(webClientVersion())?.split("-")[0] ?? null;
  return bundledReleaseNotes.version ?? shippedVersionOrNull(window.ade?.app?.appVersion);
}

/** Newest first; pages added the same day keep catalogue order. */
function newestFirst(pages: readonly AnnouncementPageDef[]): AnnouncementPageDef[] {
  return pages
    .map((page, index) => ({ page, index }))
    .sort((a, b) => announcementAddedAt(b.page) - announcementAddedAt(a.page) || a.index - b.index)
    .map(({ page }) => page);
}

/**
 * Pure update of the per-machine `firstAvailableAt` table.
 * - First run on a machine seeds existing catalogue entries to their static
 *   `added` date so already-expired historical pages never suddenly revive.
 * - Subsequent builds record newly arriving page ids at `now`, so users on
 *   slower rollout rings get the full 21-day freshness window from when their
 *   machine actually received the build, and a showing opened later counts as
 *   this update's (`dueAnnouncements`).
 */
export function syncFirstAvailableState(
  existing: FirstAvailableState | null,
  pages: readonly Pick<AnnouncementPageDef, "id" | "added">[],
  now = Date.now(),
): { state: FirstAvailableState; changed: boolean } {
  if (!existing) {
    const seededPages: Record<string, number> = {};
    for (const page of pages) {
      seededPages[page.id] = Math.min(now, announcementAddedAt(page));
    }
    return { state: { seededAt: now, pages: seededPages }, changed: true };
  }
  let changed = false;
  const nextPages: Record<string, number> = { ...existing.pages };
  for (const page of pages) {
    if (nextPages[page.id] === undefined) {
      nextPages[page.id] = now;
      changed = true;
    }
  }
  if (!changed) return { state: existing, changed: false };
  return { state: { seededAt: existing.seededAt, pages: nextPages }, changed: true };
}

/** Records any newly shipped catalogue pages on this machine so their freshness starts now. */
export function recordAvailableAnnouncementPages(now = Date.now()): Record<string, number> {
  const current = firstAvailableStore.get();
  const { state, changed } = syncFirstAvailableState(current, ANNOUNCEMENT_PAGES, now);
  if (changed) firstAvailableStore.set(state);
  return state.pages;
}

const EMPTY_FIRST_AVAILABLE: Record<string, number> = {};

export function readFirstAvailableAnnouncements(): Record<string, number> {
  return firstAvailableStore.get()?.pages ?? EMPTY_FIRST_AVAILABLE;
}

export function useFirstAvailableAnnouncements(): Record<string, number> {
  return useSyncExternalStore(
    firstAvailableStore.subscribe,
    readFirstAvailableAnnouncements,
    readFirstAvailableAnnouncements,
  );
}

/** The held pages whose chance is now: those held by an earlier version. Going back to one brings no window. */
function heldFromEarlierVersion(): readonly string[] {
  const held = heldStore.get();
  const running = announcementsRunningVersion();
  if (!running || (held.version && compareUpdateVersions(running, held.version) <= 0)) return NOTHING_HELD.ids;
  return held.ids;
}

/** Unseen pages that still have their chance, newest first, whether or not this account has them. */
function pagesWithChance(
  seen: SeenMap,
  now: number,
  createdAt: number | null,
  firstAvailable: Readonly<Record<string, number>>,
  lastShownAt: number,
  held: readonly string[],
): AnnouncementPageDef[] {
  return newestFirst(ANNOUNCEMENT_PAGES).filter((page) => {
    if (seen[page.id] !== undefined) return false;
    const added = announcementAddedAt(page);
    if (createdAt != null && added < createdAt) return false;
    const anchor = firstAvailable[page.id] ?? added;
    return (anchor > lastShownAt || held.includes(page.id)) && now - anchor <= FRESH_MS;
  });
}

/**
 * The next pages to show by themselves: unseen, still fresh (anchored to when
 * this machine first ran a build containing each page, falling back to `added`),
 * added after the account was created, newest first, at most two.
 *
 * Once per update: a page has its one chance in the first window that opens
 * after it arrived here. One left over then waits in Help › What's new, so
 * the window never opens again until an update brings new pages. Only a page
 * the window could not offer yet (`heldStore`) gets its chance in the next
 * update's window instead. That one is like any other: a held page behind two
 * newer ones there is left over too.
 */
export function dueAnnouncements(
  seen: SeenMap = seenStore.get(),
  now = Date.now(),
  createdAt: number | null = accountCreatedAt,
  firstAvailable: Readonly<Record<string, number>> = readFirstAvailableAnnouncements(),
  lastShownAt = announcementsLastShownStore.get(),
): AnnouncementPageDef[] {
  return pagesWithChance(seen, now, createdAt, firstAvailable, lastShownAt, heldFromEarlierVersion())
    // Asked last: it can start a server read, which a page past its time never needs.
    .filter(announcementOffered)
    .slice(0, PAGES_PER_SHOWING);
}

/** Every page this account has, newest first, for Help › What's new. */
export function allAnnouncements(): AnnouncementPageDef[] {
  return newestFirst(ANNOUNCEMENT_PAGES).filter(announcementOffered);
}

/** A page waits to learn whether this account has it, so the list of all pages may still grow. */
export function announcementsUndecided(): boolean {
  return ANNOUNCEMENT_PAGES.some((page) => availableHere(page) === null);
}

export type AfterUpdateAnnouncementDecision = {
  show: boolean;
  reason: "due" | "rollback_or_same" | "already_announced" | "beta_rate_limited";
  /** Effective lower bound for releaseNotesDigest (rolls up skipped/rate-limited updates). */
  effectiveFromVersion: string | null;
  /** When set, lower persisted `lastAnnouncedVersion` to keep rollback state consistent. */
  rewindLastAnnouncedTo?: string;
};

/**
 * Pure policy for whether an after-update What's New modal should show:
 * - Never shows on rollbacks or same-version reinstalls, and rewinds
 *   `lastAnnouncedVersion` down so a future forward update is never blocked.
 * - Never re-announces the exact same version twice.
 * - Rate-limits Beta updates to at most once per 24 hours; skipped betas leave
 *   `lastAnnouncedVersion` untouched so the next showing rolls up all skipped notes.
 * - If a prior rollback left `lastAnnouncedVersion > version`, ignores the stale
 *   higher mark so forward updates still show cleanly.
 */
export function evaluateAfterUpdateAnnouncement({
  version,
  fromVersion,
  lastAnnouncedVersion,
  lastAfterUpdateAt,
  now = Date.now(),
}: {
  version: string;
  fromVersion: string | null;
  lastAnnouncedVersion: string | null;
  lastAfterUpdateAt: number;
  now?: number;
}): AfterUpdateAnnouncementDecision {
  if (fromVersion && compareUpdateVersions(version, fromVersion) <= 0) {
    // Only rewind lastAnnouncedVersion downward if it sits above the rollback
    // target; never move it forward over earlier unannounced (rate-limited) versions.
    const shouldRewind = Boolean(
      lastAnnouncedVersion && compareUpdateVersions(lastAnnouncedVersion, version) > 0,
    );
    return {
      show: false,
      reason: "rollback_or_same",
      effectiveFromVersion: null,
      ...(shouldRewind ? { rewindLastAnnouncedTo: version } : {}),
    };
  }

  const lastAnnouncedCmp = lastAnnouncedVersion
    ? compareUpdateVersions(version, lastAnnouncedVersion)
    : null;
  if (lastAnnouncedCmp === 0) {
    return {
      show: false,
      reason: "already_announced",
      effectiveFromVersion: null,
    };
  }

  // If a rollback happened earlier without rewinding `lastAnnouncedVersion`,
  // drop the stale higher value so forward updates are never suppressed.
  const staleHigherLastAnnounced = lastAnnouncedCmp !== null && lastAnnouncedCmp < 0;
  const rewindLastAnnouncedTo = staleHigherLastAnnounced ? (fromVersion ?? version) : undefined;

  if (
    updateTrackOfVersion(version) === "beta"
    && lastAfterUpdateAt > 0
    && now - lastAfterUpdateAt < BETA_AFTER_UPDATE_GAP_MS
  ) {
    return {
      show: false,
      reason: "beta_rate_limited",
      effectiveFromVersion: null,
      ...(rewindLastAnnouncedTo ? { rewindLastAnnouncedTo } : {}),
    };
  }

  let effectiveFromVersion = fromVersion;
  if (lastAnnouncedVersion && lastAnnouncedCmp !== null && lastAnnouncedCmp > 0) {
    if (!effectiveFromVersion || compareUpdateVersions(lastAnnouncedVersion, effectiveFromVersion) < 0) {
      effectiveFromVersion = lastAnnouncedVersion;
    }
  }

  return {
    show: true,
    reason: "due",
    effectiveFromVersion,
    ...(rewindLastAnnouncedTo ? { rewindLastAnnouncedTo } : {}),
  };
}

/**
 * Reconciles `lastAnnouncedVersion` against the running build on launch: if a
 * machine rolled back to an older version than `lastAnnouncedVersion`, lowers
 * the stored version so later forward updates are not suppressed or mis-diffed.
 */
export function reconcileAnnouncedVersionForRunningBuild(runningVersion: string | null): void {
  if (!runningVersion) return;
  const stored = lastAnnouncedVersionStore.get();
  if (stored && compareUpdateVersions(stored, runningVersion) > 0) {
    lastAnnouncedVersionStore.set(runningVersion);
  }
}

export function decideAfterUpdateAnnouncement({
  version,
  fromVersion,
  now = Date.now(),
}: {
  version: string;
  fromVersion: string | null;
  now?: number;
}): AfterUpdateAnnouncementDecision {
  const decision = evaluateAfterUpdateAnnouncement({
    version,
    fromVersion,
    lastAnnouncedVersion: lastAnnouncedVersionStore.get(),
    lastAfterUpdateAt: lastAfterUpdateShownStore.get(),
    now,
  });
  if (decision.rewindLastAnnouncedTo) {
    lastAnnouncedVersionStore.set(decision.rewindLastAnnouncedTo);
  }
  return decision;
}

/** Records that this computer showed the after-update What's New for `version`. */
export function markAfterUpdateAnnounced(version: string, now = Date.now()): void {
  lastAnnouncedVersionStore.set(version);
  lastAfterUpdateShownStore.set(now);
}

const SHOWING_LOCK = "ade.announcements.showing";
/** Long enough for this window's writes to reach the other windows. */
const SHOWING_LOCK_MS = 10_000;

/**
 * Lets one window at a time open What's new by itself: two that finish loading
 * together would otherwise both find it due. Null while another window has the
 * claim; look again later. With it, what other windows stored is read fresh, so
 * check again that there is something to show, then call `opened` or `release`.
 */
export async function claimShowing(): Promise<{ opened: () => void; release: () => void } | null> {
  const release = await new Promise<(() => void) | null>((resolve) => {
    const unlocked = () => resolve(() => {});
    if (!window.navigator.locks) return unlocked();
    window.navigator.locks.request(SHOWING_LOCK, { ifAvailable: true }, (lock) => {
      if (!lock) return resolve(null);
      return new Promise<void>((done) => resolve(done));
    }).catch(unlocked);
  });
  if (!release) return null;
  for (const store of [seenStore, heldStore, announcementsLastShownStore, lastAnnouncedVersionStore]) store.reread();
  return { opened: () => { window.setTimeout(release, SHOWING_LOCK_MS); }, release };
}

/** The after-update What's New for `version` already showed, in this window or another one. */
export function afterUpdateAnnounced(version: string): boolean {
  return lastAnnouncedVersionStore.get() === version;
}

export function markAnnouncementSeen(page: AnnouncementPageDef, now = Date.now()): void {
  const current = seenStore.get();
  if (current[page.id] !== undefined) return;
  seenStore.set({ ...current, [page.id]: now });
}

/**
 * Called when a window opens: every page that has arrived so far had its
 * chance, but for one not known yet to be there for this account, which is
 * held for the next update. A held page stays held until a window could show
 * it: another account here that does not have it, or is newer than it, does
 * not use up its chance, and neither does an older build without the page. One
 * that opened by itself with pages also spends the day's unasked budget.
 */
export function markShowing({ unasked }: { unasked: boolean }, now = Date.now()): void {
  const { ids: held, version: heldBy } = heldStore.get();
  const withChance = (createdAt: number | null, heldIds: readonly string[]) => pagesWithChance(
    seenStore.get(), now, createdAt, readFirstAvailableAnnouncements(), announcementsLastShownStore.get(), heldIds,
  );
  const inThisWindow = withChance(accountCreatedAt, heldFromEarlierVersion());
  const stillHeld = withChance(null, held).filter((page) => {
    if (!held.includes(page.id)) return inThisWindow.includes(page) && availableHere(page) === null;
    return !(inThisWindow.includes(page) && availableHere(page) === true);
  });
  if (held.length > 0 || stillHeld.length > 0) {
    const notInThisBuild = held.filter((id) => !ANNOUNCEMENT_PAGES.some((page) => page.id === id));
    const running = announcementsRunningVersion();
    const goneBack = heldBy && (!running || compareUpdateVersions(running, heldBy) < 0);
    heldStore.set({ version: goneBack ? heldBy : running, ids: [...notInThisBuild, ...stillHeld.map((page) => page.id)] });
  }
  announcementsLastShownStore.set(now);
  if (unasked) markUnaskedShown(now);
}

/** The list of all pages shows these now: a held one among them has had its chance. */
export function markAnnouncementsListed(pages: readonly AnnouncementPageDef[]): void {
  const held = heldStore.get();
  const ids = held.ids.filter((id) => !pages.some((page) => page.id === id));
  if (ids.length < held.ids.length) heldStore.set({ ...held, ids });
}

/** This computer's seen pages, for the account sync. */
export function readSeenAnnouncements(): SeenMap {
  return seenStore.get();
}

/** Adds pages seen elsewhere; never forgets one seen here. Returns the combined map. */
export function mergeSeenAnnouncementsFromAccount(remote: SeenMap): SeenMap {
  const current = seenStore.get();
  const merged = mergeSeenAnnouncements(current, remote);
  if (!seenAnnouncementsCover(current, merged)) seenStore.set(merged);
  return merged;
}

/** Calls `listener` when this computer's seen pages change. */
export function subscribeSeenAnnouncements(listener: () => void): () => void {
  return seenStore.subscribe(listener);
}

export function useSeenAnnouncements(): SeenMap {
  return useSyncExternalStore(seenStore.subscribe, seenStore.get, seenStore.get);
}
