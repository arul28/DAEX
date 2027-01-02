import { useEffect, useSyncExternalStore } from "react";
import { BRAND } from "../../shared/brand";
import { isVerifyRunLive, type VerifyHome, type VerifyRepoConfig, type VerifyRun, type VerifySavedRepo } from "../../shared/verify/verifyTypes";
import { captureError } from "../../shared/sentry/capture";
import { isStructurallyEqual } from "../lib/stableIdentity";
import { useDocumentVisible } from "../lib/useDocumentVisible";
import { registerAccountOwnedCache } from "./accountOwnedCaches";
import { accountReadStamp, isAccountReadCurrent } from "./accountScopedStorage";
import { noteVerifyLanes } from "./verifyLanes";

/**
 * What the account says about DAEX Verify: one copy for the Verify tab and the
 * PRs tab. Nothing here reads by itself. Only a mounted view that asks does, so
 * a cold start and the Home page read nothing.
 */
export type VerifyHomeState = {
  home: VerifyHome | null;
  /** `old`: this server has no Verify yet. */
  status: "idle" | "loading" | "ready" | "failed" | "old";
  code: string | null;
  message: string | null;
  readAt: number;
  /** When GitHub was last asked for the repositories that can be added. */
  listedAt: number;
  /** The last read that asked for them failed. */
  listFailed: boolean;
};

const EMPTY: VerifyHomeState = { home: null, status: "idle", code: null, message: null, readAt: 0, listedAt: 0, listFailed: false };
let state = EMPTY;
const listeners = new Set<() => void>();
function publish(next: Partial<VerifyHomeState>): void {
  state = { ...state, ...next };
  for (const listener of listeners) listener();
}
const subscribe = (listener: () => void) => {
  listeners.add(listener);
  return () => { listeners.delete(listener); };
};
const snapshot = () => state;

registerAccountOwnedCache("verify: home", () => {
  reading = null;
  publish(EMPTY);
});

const reported = new Set<string>();
/** A call that broke, rather than one the account refused. Once each: a page that follows a review asks every few seconds. */
export function reportVerifyFailure(error: unknown, call: string): void {
  if (reported.has(call)) return;
  reported.add(call);
  captureError(error, { level: "warning", handled: true, fingerprint: ["verify", call] });
}

/** Counts the person's changes. A read that one of them overtook says what was true before it. */
let changes = 0;
let lastChange: Promise<unknown> = Promise.resolve();
let changing = 0;

/** Every change goes through here, so that no read on its way puts the old answer back over it. */
export function whileChangingVerify<T>(work: Promise<T>): Promise<T> {
  changes += 1;
  changing += 1;
  const done = work.finally(() => {
    changes += 1;
    changing -= 1;
  });
  // Without its answers: each change would hold every one before it.
  lastChange = Promise.allSettled([lastChange, done]).then(() => undefined);
  return done;
}

type Reading = { available: boolean; done: Promise<void> };
let reading: Reading | null = null;
const superseded = new WeakSet<Reading>();

/**
 * Reads the account's Verify page. `available` also asks GitHub which
 * repositories can be added, so only the Verify tab asks for it, and not while
 * it follows a review.
 */
export function readVerifyHome({ available }: { available: boolean }): Promise<void> {
  // A read on its way answers this one too, unless it leaves out what this one needs.
  if (reading && (reading.available || !available)) return reading.done;
  const bridge = window.ade?.verify;
  if (!bridge) {
    publish({ status: "old" });
    return Promise.resolve();
  }
  const stamp = accountReadStamp();
  if (!state.home) publish({ status: "loading" });
  const from = changes;
  const own: Reading = { available, done: Promise.resolve() };
  own.done = bridge.home({ available })
    .catch((error: unknown) => {
      reportVerifyFailure(error, "home");
      return { ok: false as const, code: "network", status: 0, message: error instanceof Error && error.message ? error.message : `${BRAND.NAME} couldn't reach your account.` };
    })
    .then((answer): void | Promise<void> => {
      if (superseded.has(own)) return reading?.done;
      if (reading === own) reading = null;
      if (!isAccountReadCurrent(stamp)) return undefined;
      if (changing || changes !== from) return lastChange.then(() => (isAccountReadCurrent(stamp) ? readVerifyHome({ available }) : undefined));
      if (!answer.ok) {
        publish({ status: "failed", code: answer.code, message: answer.message, readAt: Date.now(), ...(available ? { listFailed: true } : {}) });
        return undefined;
      }
      if (!answer.result) {
        publish({ ...EMPTY, status: "old", readAt: Date.now() });
        return undefined;
      }
      const listed = answer.result.availableRead !== false;
      const kept = state.home;
      const next: VerifyHome = listed || !kept ? answer.result : { ...answer.result, availableRepos: kept.availableRepos, github: kept.github, availableRead: kept.availableRead };
      noteVerifyLanes(next.recentRuns);
      // The same answer keeps its object, so a page that follows a review does not draw again for nothing.
      publish({ home: kept && isStructurallyEqual(kept, next) ? kept : next, status: "ready", code: null, message: null, readAt: Date.now(), ...(listed ? { listedAt: Date.now(), listFailed: false } : {}) });
      return undefined;
    });
  // The fuller read says everything the one before it does, and later.
  if (reading) superseded.add(reading);
  reading = own;
  return own.done;
}

/** Shows a change at once; the next read brings the account's own answer. */
export function patchVerifyHome(change: (home: VerifyHome) => VerifyHome): void {
  if (state.home) publish({ home: change(state.home) });
}

/** The settings of a repository as the page shows them now, with a change that is still being saved. */
export const verifyConfigNow = (repo: string): VerifyRepoConfig | null => state.home?.repos.find((entry) => entry.repo.toLowerCase() === repo.toLowerCase())?.config ?? null;

/** A repository that was just turned on shows at once, also when the next read fails. */
export function addVerifyRepo({ repo, config }: VerifySavedRepo): void {
  const isIt = (entry: { repo: string }) => entry.repo.toLowerCase() === repo.toLowerCase();
  patchVerifyHome((home) => (home.repos.some(isIt) ? home : {
    ...home,
    availableRepos: home.availableRepos.filter((entry) => !isIt(entry)),
    repos: [{ repo, config, snapshot: { health: "none", checkedAt: null, sha: null, detail: null }, lastRun: null, openFindings: 0, creditsThisMonthMilli: 0, updatedAt: Date.now() }, ...home.repos],
  }));
}

export function patchVerifyConfig(repo: string, config: VerifyRepoConfig): void {
  const key = repo.toLowerCase();
  patchVerifyHome((home) => ({ ...home, repos: home.repos.map((entry) => (entry.repo.toLowerCase() === key ? { ...entry, config } : entry)) }));
}

export function patchVerifyRun(run: VerifyRun): void {
  patchVerifyHome((home) => {
    const known = home.recentRuns.some((entry) => entry.id === run.id);
    const last = home.recentRuns.at(-1);
    // An old review opened from a link is not a recent one.
    const old = last !== undefined && run.createdAt < last.createdAt;
    const key = run.repo.toLowerCase();
    return {
      ...home,
      recentRuns: known ? home.recentRuns.map((entry) => (entry.id === run.id ? { ...entry, ...run } : entry))
        : old ? home.recentRuns : [run, ...home.recentRuns].sort((a, b) => b.createdAt - a.createdAt),
      repos: home.repos.map((entry) => {
        const last = entry.lastRun;
        if (entry.repo.toLowerCase() !== key || (last && last.id !== run.id && last.createdAt >= run.createdAt)) return entry;
        return { ...entry, lastRun: last?.id === run.id ? { ...last, ...run } : run };
      }),
    };
  });
}

export const verifyHomeNow = (): VerifyHome | null => state.home;

const LIST_FRESH_MS = 5 * 60_000;
const FRESH_MS = 20_000;
const LIVE_POLL_MS = 4_000;
const WAITING_POLL_MS = 15_000;
/** With nothing running: GitHub starts reviews too, and nobody tells the page. */
const IDLE_POLL_MS = 30_000;

/** Whether the last try to list the repositories that can be added failed. */
export const useVerifyListFailed = (): boolean => useSyncExternalStore(subscribe, () => state.listFailed);

/** The Verify tab's read: when it opens, when the window comes back, and at a pace while it is open. Nothing while the window is hidden. */
export function useVerifyHome(): VerifyHomeState {
  const current = useSyncExternalStore(subscribe, snapshot, snapshot);
  const visible = useDocumentVisible();
  useEffect(() => {
    if (!visible) return;
    const now = Date.now();
    // Back from connecting GitHub: its "not connected" is not an answer to keep.
    if (now - state.listedAt > LIST_FRESH_MS || state.home?.github !== "ok") void readVerifyHome({ available: true });
    else if (now - state.readAt > FRESH_MS) void readVerifyHome({ available: false });
  }, [visible]);
  const runs = current.home?.recentRuns;
  const pace = runs?.some((run) => run.status === "running") ? LIVE_POLL_MS : runs?.some((run) => isVerifyRunLive(run.status)) ? WAITING_POLL_MS
    // With no repository turned on, no review starts by itself. One failed read does not end this.
    : current.home?.repos.some((repo) => repo.config.enabled) ? IDLE_POLL_MS : null;
  useEffect(() => {
    if (!visible || pace === null) return undefined;
    const timer = window.setInterval(() => void readVerifyHome({ available: false }), pace);
    return () => window.clearInterval(timer);
  }, [pace, visible]);
  return current;
}

/** How long an answer is good enough for the PRs tab, which only asks whether a repository has Verify on. */
const PRS_FRESH_MS = 10 * 60_000;
/** After the first paint of the list, which waits for nothing. */
const PRS_READ_DELAY_MS = 1_500;

/**
 * For the PRs tab: whether Verify is on for a repository, or null while that is
 * not known. It asks the account once, late, and never GitHub.
 */
export function useVerifyOnFor(repo: string | null, active: boolean): boolean | null {
  const { home } = useSyncExternalStore(subscribe, snapshot, snapshot);
  const visible = useDocumentVisible();
  const wanted = active && visible && repo !== null;
  useEffect(() => {
    if (!wanted || Date.now() - state.readAt < PRS_FRESH_MS) return undefined;
    const timer = window.setTimeout(() => void readVerifyHome({ available: false }), PRS_READ_DELAY_MS);
    return () => window.clearTimeout(timer);
  }, [wanted]);
  if (!home || !repo) return null;
  const key = repo.toLowerCase();
  return home.repos.some((entry) => entry.repo.toLowerCase() === key && entry.config.enabled);
}
