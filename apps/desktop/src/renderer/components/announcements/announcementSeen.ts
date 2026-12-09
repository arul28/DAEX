import { useSyncExternalStore } from "react";
import { ANNOUNCEMENT_PAGES, type AnnouncementPageDef } from "./announcementPages";
import { createLocalStore, finiteNumber, storedRecord } from "../../onboarding/localStore";
import { markUnaskedShown, unaskedAllowed } from "../../onboarding/unaskedBudget";
import { isWebClientMode } from "../../lib/webClientMode";
import {
  mergeSeenAnnouncements,
  seenAnnouncementsCover,
  type SeenAnnouncementsMap,
} from "../../../shared/announcementsSeen";
import { updateTrackOfVersion } from "../../../shared/updateTrack";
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
const LAST_AFTER_UPDATE_SHOWN_STORAGE_KEY = "ade.announcements.lastAfterUpdateAt.v1";
const LAST_ANNOUNCED_VERSION_STORAGE_KEY = "ade.announcements.lastAnnouncedVersion.v1";

/** A page shows by itself for this long after this machine first had a build with it (or its `added` date). */
export const FRESH_MS = 21 * 24 * 60 * 60 * 1000;
/** Pages per showing. */
export const PAGES_PER_SHOWING = 2;
/** Inside a project, one showing a week. A little under 7 days, so a weekly habit is not missed by hours. */
const IN_PROJECT_GAP_MS = (6 * 24 + 12) * 60 * 60 * 1000;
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

const availableHere = (page: AnnouncementPageDef) => {
  if (page.desktopOnly && isWebClientMode()) return false;
  return page.available?.() ?? true;
};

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
 * - Subsequent builds record newly arriving page ids at `Math.max(now, added)`
 *   so users on slower rollout rings get the full 21-day freshness window from
 *   when their machine actually received the build.
 */
export function syncFirstAvailableState(
  existing: FirstAvailableState | null,
  pages: readonly Pick<AnnouncementPageDef, "id" | "added">[],
  now = Date.now(),
): { state: FirstAvailableState; changed: boolean } {
  if (!existing) {
    const seededPages: Record<string, number> = {};
    for (const page of pages) {
      seededPages[page.id] = announcementAddedAt(page);
    }
    return { state: { seededAt: now, pages: seededPages }, changed: true };
  }
  let changed = false;
  const nextPages: Record<string, number> = { ...existing.pages };
  for (const page of pages) {
    if (nextPages[page.id] === undefined) {
      nextPages[page.id] = Math.max(now, announcementAddedAt(page));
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

/**
 * The next pages to show by themselves: unseen, still fresh (anchored to when
 * this machine first ran a build containing each page, falling back to `added`),
 * added after the account was created, newest first, at most two.
 */
export function dueAnnouncements(
  seen: SeenMap = seenStore.get(),
  now = Date.now(),
  createdAt: number | null = accountCreatedAt,
  firstAvailable: Readonly<Record<string, number>> = readFirstAvailableAnnouncements(),
): AnnouncementPageDef[] {
  return newestFirst(ANNOUNCEMENT_PAGES)
    .filter((page) => {
      if (seen[page.id] !== undefined || !availableHere(page)) return false;
      const added = announcementAddedAt(page);
      if (createdAt != null && added < createdAt) return false;
      const anchor = firstAvailable[page.id] ?? added;
      return now - anchor <= FRESH_MS;
    })
    .slice(0, PAGES_PER_SHOWING);
}

/** Every page, newest first, for Help › What's new. */
export function allAnnouncements(): AnnouncementPageDef[] {
  return newestFirst(ANNOUNCEMENT_PAGES).filter(availableHere);
}

/** Whether a project may show pages now: none were shown in the last day (after an update counts). */
export function inProjectShowingAllowed(now = Date.now()): boolean {
  // The shared budget too: nothing else unasked showed today, and the account is past its quiet first days.
  return now - announcementsLastShownStore.get() >= IN_PROJECT_GAP_MS && unaskedAllowed(now);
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

export function markAnnouncementSeen(page: AnnouncementPageDef, now = Date.now()): void {
  const current = seenStore.get();
  if (current[page.id] !== undefined) return;
  seenStore.set({ ...current, [page.id]: now });
}

/** Called when a showing opens by itself (not from Help): the next one waits a week, and it spends the day's unasked budget. */
export function markShowing(now = Date.now()): void {
  announcementsLastShownStore.set(now);
  markUnaskedShown(now);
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
