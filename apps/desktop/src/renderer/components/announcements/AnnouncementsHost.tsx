import { Suspense, useCallback, useEffect, useMemo, useRef, useState, type CSSProperties, type MutableRefObject } from "react";
import { ArrowLeft, ArrowRight, X } from "@phosphor-icons/react";
import { Dialog } from "../ui/dialog";
import { useAppStore } from "../../state/appStore";
import { useAppearanceStore } from "../../state/appearanceStore";
import { cloudAccountNow, cloudAccountReady, retryCloudAccountRead, useCloudAccount } from "../../state/cloudAccountStore";
import { bundledReleaseNotes } from "../../../shared/bundledReleaseNotes";
import type { UpdateInterruptedChat } from "../../../shared/types";
import { onboardingSettledBeforeThisLaunch } from "../../onboarding/onboardingProgress";
import { holdUnasked, unaskedAllowed } from "../../onboarding/unaskedBudget";
import { editingTextNow, floatingLayerBusy, launchGateOpen, terminalFocused } from "../ui/overlayState";
import type { AnnouncementPageDef } from "./announcementPages";
import {
  afterUpdateAnnounced,
  allAnnouncements,
  announcementOffered,
  announcementsRunningVersion,
  announcementsUndecided,
  claimShowing,
  decideAfterUpdateAnnouncement,
  dueAnnouncements,
  markAfterUpdateAnnounced,
  markAnnouncementSeen,
  markAnnouncementsListed,
  markShowing,
  reconcileAnnouncedVersionForRunningBuild,
  recordAvailableAnnouncementPages,
  useFirstAvailableAnnouncements,
  useSeenAnnouncements,
} from "./announcementSeen";
import { reconcileSeenAnnouncements, useAnnouncementSeenSync } from "./announcementSeenSync";
import { releaseNotesDigest, type ReleaseNotesDigest } from "./releaseNotesDigest";
import { ReleaseNotesPage } from "./ReleaseNotesPage";
import "./announcements.css";
import { adeWordmarkSrc } from "../ui/AdeWordmark";
import type { ScreenBox } from "../ui/LiquidGlassLogoReveal";
import { afterBootSplash, bootSplashLogoBox } from "../app/BootSplashReveal";
import { usePrefersReducedMotion } from "../../hooks/usePrefersReducedMotion";
import { useWindowInFront } from "../../hooks/useWindowInFront";
import { useArrivalDialogReady, WhatsNewLogoFlight } from "./WhatsNewArrival";
import {
  attachWhatsNewHost,
  WHATS_NEW_AFTER_UPDATE_EVENT,
  WHATS_NEW_OPEN_EVENT,
  type AfterUpdateDetail,
} from "./whatsNewEvents";
import { BRAND } from "../../../shared/brand";
import { WhatsNewSky } from "./WhatsNewSky";
import { refreshScoutTextsOffer, retryScoutTextsOffer, scoutTextsOfferReady, useScoutTextsOffer } from "./scoutTextsOffer";
import { trackWhatsNewPageViewed, type WhatsNewPageEnd } from "./whatsNewAnalytics";
import type { WhatsNewPageAnalyticsId, WhatsNewTrigger } from "../../../shared/types/productAnalytics";

/**
 * The "What's new" modal. It opens three ways:
 *
 * - **After an update** this computer installed itself (not one pressed on
 *   another machine): on the first launch of the new version, on whatever
 *   screen ADE opens to. Up to two unseen catalogue pages, then "And more",
 *   the release notes since the version it came from. AutoUpdateControl asks
 *   for it (`openWhatsNewAfterUpdate`) in place of its old notice. It waits
 *   for the boot splash to go, then arrives: the logo flies from the splash
 *   into the header while the window opens around it (`WhatsNewArrival`).
 *   If the person typed or clicked since launch, or is writing (a focused
 *   field with text, a terminal they typed in lately, an IME composition), it
 *   waits for a quiet moment like the in-project showing, and the logo then
 *   rises in the middle of the window instead. Only a showing with catalogue
 *   pages spends the unasked budget; the release notes alone do not, so an
 *   update does not cost the day's tip. It never waits for the budget: the
 *   person just installed this.
 *   The other two ways open with the plain dialog fade.
 * - **Inside a project**, by itself: up to two of the unseen catalogue pages
 *   an update brought, once per update (a window that already opened since
 *   counts, so after an automatic update this is the one), never in a new
 *   account's first three days or on a day something else unasked showed
 *   (`unaskedBudget.ts`), and only when nothing
 *   else wants the user's attention — onboarding finished or was skipped
 *   before this launch, no dialog, setup screen or tour card is up, the
 *   project has been open a few seconds, nothing was typed or clicked for
 *   8 s, and the person is not writing (a focused field that holds text, a
 *   focused terminal they typed in within the last minute, or an IME
 *   composition). An empty focused composer does not hold it: ADE focuses the
 *   composer by itself, and a terminal an agent works in stays focused for
 *   hours.
 * - **Help › What's new** or the command palette: every catalogue page,
 *   newest first, then this version's notes. It opens at once and lists a page
 *   that depends on the account when the account's answer comes. Opened while
 *   an after-update showing still waits, it takes that showing's place: its
 *   release notes are the last page, and closing it puts the notice away.
 *
 * A showing that opens by itself focuses the panel, not a button, so a key
 * meant for the work behind it (an Enter) does nothing.
 *
 * A catalogue page counts as seen once it is on screen, whichever way it
 * opened, and never shows by itself again (`announcementSeen.ts`), on this
 * computer or anywhere else the account is used (`announcementSeenSync.ts`).
 * A page added before the account was created never shows by itself.
 *
 * Cost: with nothing due (the usual case) this renders nothing and holds one
 * storage subscription and one on the account the header already reads. With pages due it checks the conditions every few
 * seconds until it shows, then stops.
 */

/** See `main.ts`: written out at each use, or the bundler keeps the code. */
declare const __ADE_DEV_HARNESS__: boolean | undefined;

/** The project settles before anything shows over it. */
const SETTLE_MS = 4_000;
const CHECK_INTERVAL_MS = 3_000;
/** The person must not have typed or clicked for this long before the modal may open over their work. */
const INPUT_QUIET_MS = 8_000;
/** A focused terminal counts as writing for this long after a key: its draft is on the screen, never empty. */
const TERMINAL_DRAFT_MS = 60_000;
/** How long a showing waits to learn what the account has. */
const ACCOUNT_WAIT_MS = 5_000;
/** While Help lists every page, how often it asks again for an account answer that failed. */
const UNDECIDED_RETRY_MS = 30_000;
/** A silent/automatic update may only show What's New during cold launch (within this window of renderer boot). */
const COLD_LAUNCH_WINDOW_MS = 60_000;

type NotesPage = {
  digest: ReleaseNotesDigest | null;
  resumedChats: readonly UpdateInterruptedChat[];
  changelogUrl: string | null;
  githubReleaseUrl: string | null;
};

/** After an update: the version it brought, and the splash's last logo box to fly from. */
type Arrival = { version: string; from: ScreenBox | null };

type Showing = {
  /** The pages it opened with; "all" follows the catalogue while it is open. */
  pages: readonly AnnouncementPageDef[] | "all";
  notes: NotesPage | null;
  /** Opened by itself (after an update, or in a project), not from Help. */
  unasked?: boolean;
  /** What opened it, for analytics. */
  trigger: WhatsNewTrigger;
  onClose?: () => void;
  /** After an update: the logo flies in, from the splash's last logo box when there is one. */
  arrival?: Arrival;
};

const NO_PAGES: readonly AnnouncementPageDef[] = [];

/** The release notes page after an update. */
function updateNotes(detail: AfterUpdateDetail, fromVersion: string | null): NotesPage {
  return {
    digest: releaseNotesDigest(detail.version, fromVersion),
    resumedChats: detail.resumedChats,
    changelogUrl: detail.changelogUrl,
    githubReleaseUrl: detail.githubReleaseUrl,
  };
}

export function AnnouncementsHost() {
  useAnnouncementSeenSync();
  const seen = useSeenAnnouncements();
  const firstAvailable = useFirstAvailableAnnouncements();
  // Some pages are only for accounts that have the feature: what is due changes when the account is read.
  useCloudAccount();
  useScoutTextsOffer();
  const anyDue = dueAnnouncements(seen, undefined, undefined, firstAvailable).length > 0;
  const inProject = useAppStore((state) => Boolean(state.project) && !state.showWelcome);
  const [showing, setShowing] = useState<Showing | null>(null);
  // Set with the state, so a request that comes right after another sees what it opened.
  const showingRef = useRef<Showing | null>(null);
  const present = useCallback((next: Showing | null) => {
    showingRef.current = next;
    setShowing(next);
  }, []);
  const [shownThisLaunch, setShownThisLaunch] = useState(false);

  useEffect(() => {
    // Anchor newly shipped catalogue pages' freshness to when this machine
    // first ran a build containing them, and keep lastAnnouncedVersion safe
    // against rollbacks (with preload's appVersion for builds without bundled
    // notes, so those still rewind after a rollback). Also watch keys from boot so
    // silent updates know if the person already started typing.
    watchKeysOnce();
    recordAvailableAnnouncementPages();
    reconcileAnnouncedVersionForRunningBuild(announcementsRunningVersion());
  }, []);

  useEffect(() => {
    let cancelArrival = () => {};
    // An after-update showing still waiting to open, and the version its notes start from.
    let pending: { detail: AfterUpdateDetail; fromVersion: string | null } | null = null;
    const openAll = () => {
      const open = showingRef.current;
      // The after-update showing stays: replacing it would drop its onClose, and the next launch would show it again.
      if (open?.onClose || open?.pages === "all") return;
      // One still waiting never opens over this window: its notes and its notice come here.
      const update = pending;
      cancelArrival();
      if (update) markAfterUpdateAnnounced(update.detail.version);
      const digest = update ? null : releaseNotesDigest(bundledReleaseNotes.version);
      // Asked for, so it opens at once: a page still loading shows its placeholder, and has no arrival to wait out.
      markShowing({ unasked: false });
      present({
        pages: "all",
        notes: update
          ? updateNotes(update.detail, update.fromVersion)
          : digest ? { digest, resumedChats: [], changelogUrl: null, githubReleaseUrl: null } : null,
        trigger: "whats_new_help",
        onClose: update?.detail.onClose,
      });
      refreshScoutTextsOffer();
    };
    const openAfterUpdate = (event: Event) => {
      const detail = (event as CustomEvent<AfterUpdateDetail>).detail;
      if (!detail) return;
      if (detail.requestedByUser) {
        // Explicit user click on the quiet automatic-update pill: open at once
        // without unasked rate-limiting, boot-splash delay, or quiet-input wait.
        cancelArrival();
        markAfterUpdateAnnounced(detail.version);
        const pages = dueAnnouncements();
        markShowing({ unasked: false });
        present({
          pages,
          notes: updateNotes(detail, detail.fromVersion),
          onClose: detail.onClose,
          trigger: "whats_new_update_pill",
        });
        refreshScoutTextsOffer();
        return;
      }
      if (typeof __ADE_DEV_HARNESS__ === "boolean" && __ADE_DEV_HARNESS__ && window.ade?.app?.devHarness) {
        // Nobody is there to close it, and it would cover the app under test.
        console.info("__ADE_DEV_HARNESS_ACTIVE__: What's new after an update is not shown.");
        detail.onClose();
        return;
      }
      // Enforce rollback guard, deduplication, and the Beta 24 h rate limit.
      // When skipped (e.g. rollback or Beta rate-limit), stay quiet and dismiss
      // the notice without advancing lastAnnouncedVersion so skipped notes roll up.
      const decision = decideAfterUpdateAnnouncement({
        version: detail.version,
        fromVersion: detail.fromVersion,
      });
      if (!decision.show) {
        detail.onClose();
        return;
      }
      const effectiveFromVersion = decision.effectiveFromVersion;
      // The release notes always come after an update, so the window opens anyway: the update's pages come
      // with them, whatever else showed today, or it would open a second time for them. Only a showing with
      // pages spends the unasked budget, when it opens: the first pick that finds pages holds it, so nothing
      // else unasked takes the day while the showing waits, and a quit before it opens spends nothing.
      setShownThisLaunch(true);
      cancelArrival();
      const open = showingRef.current;
      if (open) {
        // Help came first: the update's notes join the open window, and closing it puts the notice away.
        markAfterUpdateAnnounced(detail.version);
        present({
          ...open,
          notes: updateNotes(detail, effectiveFromVersion),
          onClose: () => {
            open.onClose?.();
            detail.onClose();
          },
        });
        return;
      }
      pending = { detail, fromVersion: effectiveFromVersion };
      const inputWatch = watchInput();
      // The account's copy is read while the splash plays, and the pages are
      // picked once it is in (or given up on), like the in-project showing.
      const accountRead = accountReadForPages();
      // The page likely to show first loads while the splash plays too.
      const loader = firstPageLoader();
      void loader.prepare(dueAnnouncements());
      let release: (() => void) | null = null;
      const pick = () => {
        const pages = dueAnnouncements();
        if (pages.length > 0) release ??= holdUnasked();
        return pages;
      };
      let cancelled = false;
      let quietTimer: number | null = null;
      const stopWaiting = () => {
        pending = null;
        inputWatch.stop();
        release?.();
      };
      /** False when it did not open and may later: another window has the claim, or something changed meanwhile. */
      const show = async (quiet: () => boolean, fromSplash: boolean): Promise<boolean> => {
        const claim = await claimShowing();
        if (cancelled || !claim) {
          claim?.release();
          return cancelled;
        }
        if (afterUpdateAnnounced(detail.version)) {
          // Another window showed it while this one waited; closing it there puts the notice away.
          claim.release();
          stopWaiting();
          return true;
        }
        const pages = pick();
        if (!loader.ready(pages) || !quiet()) {
          claim.release();
          return false;
        }
        // Without pages too: this was the update's window, so a page the account's answer allows later opens no second one.
        markShowing({ unasked: pages.length > 0 });
        markAfterUpdateAnnounced(detail.version);
        claim.opened();
        stopWaiting();
        // Read now, not when the splash went: after a long wait the box is stale, and the logo rises in the middle.
        const from = fromSplash ? bootSplashLogoBox() : null;
        present({
          pages,
          notes: updateNotes(detail, effectiveFromVersion),
          onClose: detail.onClose,
          arrival: { version: detail.version, from },
          unasked: true,
          trigger: "whats_new_after_update",
        });
        return true;
      };
      const cancelSplash = afterBootSplash(() => {
        void accountRead.then(async () => {
          if (cancelled) return;
          // Only a page that will show is waited for; it usually loaded while the splash played.
          // The quiet moment is judged after the wait, so a wait never opens over new typing. The pages are
          // picked again after it too: an account answer that came meanwhile must be in the pick and in what
          // `markShowing` records, or its page would be neither shown nor held.
          let pages = pick();
          while (!loader.ready(pages)) {
            await loader.prepare(pages);
            if (cancelled) return;
            pages = pick();
          }
          // Straight from the splash only when nobody has touched ADE yet.
          const untouched = () => inputWatch.lastInputAt() === null && quietNow(inputWatch, null)
            && (!detail.silent || (lastKeyAt === null && performance.now() <= COLD_LAUNCH_WINDOW_MS));
          if (untouched() && await show(untouched, true)) return;
          if (cancelled) return;
          if (detail.silent) {
            // A silent/automatic update never pops What's New mid-work: stay quiet,
            // keep the installed notice undismissed (do not call detail.onClose) so
            // the next quiet cold launch can show it, leave lastAnnouncedVersion
            // untouched, and do not consume this launch's in-project showing budget.
            stopWaiting();
            setShownThisLaunch(false);
            return;
          }
          // Otherwise wait for a quiet moment, then rise in the middle. The pages are picked again
          // then (Help may have shown some meanwhile), and a new first page loads before it opens.
          const quiet = () => quietNow(inputWatch, inputWatch.lastInputAt());
          let opening = false;
          quietTimer = window.setInterval(() => {
            if (cancelled || opening || !quiet()) return;
            const current = pick();
            if (!loader.ready(current)) {
              void loader.prepare(current);
              return;
            }
            opening = true;
            void show(quiet, false).then((done) => {
              opening = false;
              if (!done || quietTimer == null) return;
              window.clearInterval(quietTimer);
              quietTimer = null;
            });
          }, CHECK_INTERVAL_MS);
        });
      });
      cancelArrival = () => {
        cancelled = true;
        cancelSplash();
        stopWaiting();
        if (quietTimer != null) window.clearInterval(quietTimer);
      };
    };
    window.addEventListener(WHATS_NEW_OPEN_EVENT, openAll);
    window.addEventListener(WHATS_NEW_AFTER_UPDATE_EVENT, openAfterUpdate);
    // Requests made before this loaded arrive now.
    const detach = attachWhatsNewHost();
    return () => {
      detach();
      window.removeEventListener(WHATS_NEW_OPEN_EVENT, openAll);
      window.removeEventListener(WHATS_NEW_AFTER_UPDATE_EVENT, openAfterUpdate);
      cancelArrival();
    };
  }, [present]);

  // Wait for a quiet moment inside a project, once per launch and once per update with new pages.
  const waiting = !showing && !shownThisLaunch && inProject && anyDue
    && !(typeof __ADE_DEV_HARNESS__ === "boolean" && __ADE_DEV_HARNESS__ && window.ade?.app?.devHarness);
  useEffect(() => {
    if (!waiting) return undefined;
    const since = Date.now();
    const input = watchInput();
    // Pages seen on another computer or in ADE Web are not due here: the
    // account's copy is read (or given up on) before anything shows.
    let accountRead = false;
    void accountReadForPages().then(() => {
      accountRead = true;
    });
    // The first page loads while the project settles (`firstPageLoader`).
    const loader = firstPageLoader();
    void loader.prepare(dueAnnouncements());
    const quiet = () => quietNow(input, input.lastInputAt() ?? since);
    let opening = false;
    let stopped = false;
    const check = async () => {
      if (opening || showingRef.current || !accountRead || Date.now() - since < SETTLE_MS) return;
      if (!quiet()) return;
      // Onboarding that was not done before this launch cannot become so
      // until the next one: this launch's chance is gone, so the check stops.
      if (!onboardingSettledBeforeThisLaunch()) {
        setShownThisLaunch(true);
        return;
      }
      if (launchGateOpen()) return;
      const pages = unaskedAllowed() ? dueAnnouncements() : [];
      if (!loader.ready(pages)) {
        void loader.prepare(pages);
        return;
      }
      if (pages.length === 0) {
        setShownThisLaunch(true);
        return;
      }
      opening = true;
      const claim = await claimShowing();
      opening = false;
      // Judged again with the claim: another window may just have shown them.
      const current = dueAnnouncements();
      if (!claim || stopped || showingRef.current || !quiet() || !loader.ready(current)) {
        claim?.release();
        return;
      }
      setShownThisLaunch(true);
      if (current.length === 0) {
        claim.release();
        return;
      }
      markShowing({ unasked: true });
      claim.opened();
      present({ pages: current, notes: null, unasked: true, trigger: "whats_new_in_project" });
    };
    const interval = window.setInterval(() => { void check(); }, CHECK_INTERVAL_MS);
    return () => {
      stopped = true;
      window.clearInterval(interval);
      input.stop();
    };
  }, [present, waiting]);

  const close = useCallback(() => {
    const onClose = showingRef.current?.onClose;
    present(null);
    onClose?.();
  }, [present]);

  const listsAll = showing?.pages === "all";
  // Asked again on every render: a page the account's answer allows joins the list of all pages, and one that
  // depends on an account that is gone (signed out, another signed in) leaves whichever window is open.
  const pages = !showing ? NO_PAGES : showing.pages === "all" ? allAnnouncements() : showing.pages.filter(announcementOffered);
  useEffect(() => {
    if (listsAll) markAnnouncementsListed(pages);
  });
  const undecided = listsAll && announcementsUndecided();
  useEffect(() => {
    if (!undecided) return undefined;
    const ask = () => {
      retryScoutTextsOffer();
      if (!cloudAccountNow()) retryCloudAccountRead();
    };
    ask();
    window.addEventListener("online", ask);
    const interval = window.setInterval(ask, UNDECIDED_RETRY_MS);
    return () => {
      window.removeEventListener("online", ask);
      window.clearInterval(interval);
    };
  }, [undecided]);
  const empty = showing != null && pages.length === 0 && !showing.notes;
  useEffect(() => {
    if (empty) close();
  }, [close, empty]);
  if (!showing || empty) return null;
  return (
    <AnnouncementsModal
      pages={pages}
      notes={showing.notes}
      arrival={showing.arrival ?? null}
      unasked={showing.unasked === true}
      trigger={showing.trigger}
      onClose={close}
    />
  );
}

/** What the account has, before pages are picked: the ones seen elsewhere, its plan, and whether it may text a scout. */
function accountReadForPages(): Promise<unknown> {
  return Promise.all([reconcileSeenAnnouncements(), cloudAccountReady(ACCOUNT_WAIT_MS), scoutTextsOfferReady(ACCOUNT_WAIT_MS)]);
}

type FirstPageLoader = {
  /** Loads a showing's first page; resolves once it is in, or failed (the page then tries once more when it renders). */
  prepare: (pages: readonly AnnouncementPageDef[]) => Promise<void>;
  /** Whether a showing of these pages can open now: its first page is in, or it has none. */
  ready: (pages: readonly AnnouncementPageDef[]) => boolean;
};

/**
 * A showing that opens by itself opens only once its first page's code is in.
 * The page's entrance is timed from when it mounts, so a showing that opened
 * before its page loaded sat empty while it loaded. A check that finds the
 * page still loading waits for its next check, which asks every question
 * again, so the wait never opens over new typing or repeats a page.
 */
function firstPageLoader(): FirstPageLoader {
  let readyId: string | null = null;
  return {
    prepare: (pages) => {
      const first = pages[0];
      if (!first) return Promise.resolve();
      return first.load().then(() => undefined, () => undefined).then(() => {
        readyId = first.id;
      });
    },
    ready: (pages) => !pages[0] || pages[0].id === readyId,
  };
}

type InputWatch = {
  /** The last key, click or IME event; null while there was none. */
  lastInputAt: () => number | null;
  /** An IME composition is open (it can last longer than the quiet spell). */
  composing: () => boolean;
  stop: () => void;
};

/** Watches for the person's own input (a key, a click, an IME composition) until stopped. */
function watchInput(): InputWatch {
  let lastInputAt: number | null = null;
  let composing = false;
  watchKeysOnce();
  const noteInput = () => { lastInputAt = Date.now(); };
  // An IME composition counts as typing from its first key, before any keydown commits text.
  const onCompositionStart = () => { composing = true; noteInput(); };
  const onCompositionEnd = () => { composing = false; noteInput(); };
  const options = { capture: true, passive: true } as const;
  window.addEventListener("keydown", noteInput, options);
  window.addEventListener("pointerdown", noteInput, options);
  window.addEventListener("compositionstart", onCompositionStart, options);
  window.addEventListener("compositionend", onCompositionEnd, options);
  let stopped = false;
  return {
    lastInputAt: () => lastInputAt,
    composing: () => composing,
    stop: () => {
      if (stopped) return;
      stopped = true;
      window.removeEventListener("keydown", noteInput, { capture: true });
      window.removeEventListener("pointerdown", noteInput, { capture: true });
      window.removeEventListener("compositionstart", onCompositionStart, { capture: true });
      window.removeEventListener("compositionend", onCompositionEnd, { capture: true });
    },
  };
}

/**
 * A moment the modal may open over the person's work: the window shows, no
 * dialog or hint is up, the person is not writing (a focused field with text,
 * a focused terminal typed in within `TERMINAL_DRAFT_MS`, an open IME
 * composition), and nothing was typed or clicked for `INPUT_QUIET_MS`
 * (`since` null: nothing yet). An empty focused composer may show it.
 */
function quietNow(input: InputWatch, since: number | null): boolean {
  if (document.hidden || floatingLayerBusy() || editingTextNow() || input.composing()) return false;
  if (terminalFocused() && typedLately()) return false;
  return since === null || Date.now() - since >= INPUT_QUIET_MS;
}

/**
 * The last key or IME event anywhere in this window, for the terminal-draft
 * rule. Kept for the window's life, not per showing's watch, so a draft typed
 * just before a watch starts still counts. One passive listener.
 */
let lastKeyAt: number | null = null;
let keysWatched = false;
function watchKeysOnce(): void {
  if (keysWatched) return;
  keysWatched = true;
  const noteKey = () => { lastKeyAt = Date.now(); };
  window.addEventListener("keydown", noteKey, { capture: true, passive: true });
  window.addEventListener("compositionstart", noteKey, { capture: true, passive: true });
}

/** The person typed within `TERMINAL_DRAFT_MS` (keys before the first watch began are unknown). */
function typedLately(): boolean {
  return lastKeyAt !== null && Date.now() - lastKeyAt < TERMINAL_DRAFT_MS;
}

/** The white mark: the modal is always on the dark sky. */
const WORDMARK_SRC = adeWordmarkSrc("dark");

/** More pages than this are listed by name. */
const NAMED_PAGES_FROM = 6;

function keepInView(node: HTMLButtonElement | null): void {
  node?.scrollIntoView({ block: "nearest", inline: "center" });
}

type ModalItem = { key: string; title: string; page: AnnouncementPageDef | null };

function AnnouncementsModal({
  pages,
  notes,
  arrival,
  unasked,
  trigger,
  onClose: closeShowing,
}: {
  pages: readonly AnnouncementPageDef[];
  notes: NotesPage | null;
  arrival: Arrival | null;
  /** Opened by itself: the panel takes focus, so no button catches a stray Enter. */
  unasked: boolean;
  trigger: WhatsNewTrigger;
  onClose: () => void;
}) {
  const appReduceMotion = useAppearanceStore((state) => state.interfacePreferences.reduceMotion);
  const systemReduceMotion = usePrefersReducedMotion();
  // Decided once: turning reduce motion on mid-flight does not bring a flight back.
  const [arrives] = useState(() => arrival != null && !appReduceMotion && !systemReduceMotion);
  const [flying, setFlying] = useState(arrives);
  const dialogReady = useArrivalDialogReady(arrives);
  const brandMarkRef = useRef<HTMLSpanElement>(null);
  const version = arrival?.version ?? null;
  const windowInFront = useWindowInFront();
  const items = useMemo<ModalItem[]>(() => [
    ...pages.map((page) => ({ key: page.id, title: page.title, page })),
    ...(notes ? [{ key: "and-more", title: pages.length > 0 ? "And more" : "What changed", page: null }] : []),
  ], [notes, pages]);
  // Kept by page, not by number: the list of all pages can grow or shrink while one is read.
  const [at, setAt] = useState(() => ({ key: items[0]!.key, index: 0 }));
  const found = items.findIndex((entry) => entry.key === at.key);
  const index = found >= 0 ? found : Math.min(at.index, items.length - 1);
  const setIndex = (next: number) => setAt({ key: items[next]!.key, index: next });
  // The arrival's staggered entrance is for the first page only; a page turned to enters at once.
  const [turned, setTurned] = useState(false);
  useEffect(() => {
    if (index > 0) setTurned(true);
  }, [index]);
  const item = items[index]!;
  const last = index >= items.length - 1;

  // On screen means seen; pages closed before they were reached stay due.
  useEffect(() => {
    if (item.page) markAnnouncementSeen(item.page);
  }, [item.page]);
  // The page that was open left the list: stay on the one that took its place.
  useEffect(() => {
    if (found < 0) setAt({ key: item.key, index });
  }, [found, index, item.key]);
  // Each page is counted when it is left, with how it ended: until something closes the window, that is another page.
  // Once counted, coming back to it (Back, or its name) is not counted again.
  const countedRef = useRef(new Set<string>());
  const endRef = useRef<WhatsNewPageEnd>("moved_on");
  const onClose = useCallback(() => {
    endRef.current = "dismissed";
    closeShowing();
  }, [closeShowing]);
  // A page closes the window only from its button.
  const closeFromPage = useCallback(() => {
    endRef.current = "completed";
    closeShowing();
  }, [closeShowing]);
  const reading = <PageReading pageId={item.page?.id ?? "release-notes"} trigger={trigger} countedRef={countedRef} endRef={endRef} />;
  // The next page loads while this one is read, so Next never lands on an empty page.
  const nextPage = items[index + 1]?.page ?? null;
  useEffect(() => {
    nextPage?.load().catch(() => undefined);
  }, [nextPage]);

  const Page = item.page?.Page ?? null;
  const flight = flying ? (
    <WhatsNewLogoFlight
      from={arrival?.from ?? null}
      target={brandMarkRef}
      targetReady={dialogReady}
      onLanded={() => setFlying(false)}
    />
  ) : null;
  if (!dialogReady) return flight;
  return (
    <>
      {flight}
      <Dialog
        open
        onOpenChange={(open) => {
          if (!open) onClose();
        }}
        title={`What's new: ${item.title}`}
        hideHeader
        hideClose
        width={1080}
        maxHeight="min(92vh, 900px)"
        bodyPadding={false}
        panelClassName={arrives ? `ade-whats-new ade-whats-new--arrive${turned ? "" : " ade-whats-new--intro"}` : "ade-whats-new"}
        material="none"
        preventAutoFocus={unasked}
        testId="whats-new"
        footer={(
          <div className="ade-whats-new-foot">
            {items.length > 1 ? (
              <div
                className="ade-whats-new-dots"
                // From Help there is a page for every feature: they go by name, not as a row of dots.
                data-named={items.length > NAMED_PAGES_FROM ? "true" : undefined}
                aria-label={`Page ${index + 1} of ${items.length}`}
              >
                {items.map((entry, entryIndex) => (
                  <button
                    key={entry.key}
                    type="button"
                    className="ade-whats-new-dot"
                    data-active={entryIndex === index ? "true" : undefined}
                    aria-label={entry.title}
                    aria-current={entryIndex === index ? "step" : undefined}
                    ref={entryIndex === index ? keepInView : undefined}
                    onClick={() => setIndex(entryIndex)}
                  >
                    {items.length > NAMED_PAGES_FROM ? entry.title : null}
                  </button>
                ))}
              </div>
            ) : (
              <span />
            )}
            <div className="ade-whats-new-buttons">
              {index > 0 ? (
                <button type="button" className="kit-btn kit-btn-ghost" onClick={() => setIndex(index - 1)}>
                  <ArrowLeft size={12} weight="bold" aria-hidden />
                  Back
                </button>
              ) : null}
              <button
                type="button"
                className="kit-btn kit-btn-primary"
                autoFocus={!unasked}
                onClick={() => (last ? onClose() : setIndex(index + 1))}
              >
                {last ? "Done" : "Next"}
                {last ? null : <ArrowRight size={12} weight="bold" aria-hidden />}
              </button>
            </div>
          </div>
        )}
      >
        {/* DAEX's own dusk, in every theme: each page is an ad for a feature. */}
        <WhatsNewSky resting={!windowInFront} />
        <p className="ade-whats-new-brand">
          <span
            ref={brandMarkRef}
            className="ade-whats-new-mark"
            data-arrival={arrives ? (flying ? "waiting" : "landed") : undefined}
            style={{ "--wn-mark-mask": `url("${WORDMARK_SRC}")` } as CSSProperties}
          >
            <img src={WORDMARK_SRC} alt="" draggable={false} />
          </span>
          <span className="ade-whats-new-title">
            What's new in {BRAND.NAME}
            {version ? <span className="ade-whats-new-version">{version}</span> : null}
          </span>
        </p>
        <button type="button" className="kit-icon-btn ade-whats-new-close" aria-label="Close" onClick={onClose}>
          <X size={13} weight="bold" />
        </button>
        {Page ? (
          <Suspense key={item.key} fallback={<div className="ade-whats-new-loading" />}>
            <Page close={closeFromPage} />
            {reading}
          </Suspense>
        ) : notes ? (
          <>
            <ReleaseNotesPage
              notes={notes.digest}
              resumedChats={notes.resumedChats}
              changelogUrl={notes.changelogUrl}
              githubReleaseUrl={notes.githubReleaseUrl}
            />
            {reading}
          </>
        ) : null}
      </Dialog>
    </>
  );
}

/** Counts one page while its content is on screen. Beside the page, so a page still loading is not being read. */
function PageReading({ pageId, trigger, countedRef, endRef }: {
  pageId: WhatsNewPageAnalyticsId;
  trigger: WhatsNewTrigger;
  countedRef: MutableRefObject<Set<string>>;
  endRef: MutableRefObject<WhatsNewPageEnd>;
}) {
  useEffect(() => {
    const counted = countedRef.current;
    const since = performance.now();
    let sent = false;
    const send = (end: WhatsNewPageEnd) => {
      if (sent || counted.has(pageId)) return;
      sent = true;
      if (trackWhatsNewPageViewed({ pageId, trigger, durationMs: performance.now() - since, end })) counted.add(pageId);
    };
    const abandon = () => send("abandoned");
    window.addEventListener("pagehide", abandon);
    return () => {
      window.removeEventListener("pagehide", abandon);
      send(endRef.current);
    };
  }, [countedRef, endRef, pageId, trigger]);
  return null;
}
