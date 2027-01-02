import { useEffect, useSyncExternalStore } from "react";
import { BRAND } from "../../shared/brand";
import { isVerifyRunLive, type VerifyHome, type VerifyRepoConfig, type VerifyRun } from "../../shared/verify/verifyTypes";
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
  lastChange = Promise.allSettled([lastChange, done]);
  return done;
}

let reading: { available: boolean; done: Promise<void> } | null = null;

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
  const own = { available, done: Promise.resolve() };
  own.done = bridge.home({ available })
    .catch((error: unknown) => ({ ok: false as const, code: "network", status: 0, message: error instanceof Error && error.message ? error.message : `${BRAND.NAME} couldn't reach your account.` }))
    .then((answer): void | Promise<void> => {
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
  reading = own;
  return own.done;
}

/** Shows a change at once; the next read brings the account's own answer. */
export function patchVerifyHome(change: (home: VerifyHome) => VerifyHome): void {
  if (state.home) publish({ home: change(state.home) });
}

export function patchVerifyConfig(repo: string, config: VerifyRepoConfig): void {
  const key = repo.toLowerCase();
  patchVerifyHome((home) => ({ ...home, repos: home.repos.map((entry) => (entry.repo.toLowerCase() === key ? { ...entry, config } : entry)) }));
}

export function patchVerifyRun(run: VerifyRun): void {
  patchVerifyHome((home) => {
    const known = home.recentRuns.some((entry) => entry.id === run.id);
    const key = run.repo.toLowerCase();
    return {
      ...home,
      recentRuns: known ? home.recentRuns.map((entry) => (entry.id === run.id ? { ...entry, ...run } : entry)) : [run, ...home.recentRuns],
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

/** Whether the last try to list the repositories that can be added failed. */
export const useVerifyListFailed = (): boolean => useSyncExternalStore(subscribe, () => state.listFailed);

/** The Verify tab's read: when it opens, when the window comes back, and while a review runs. Nothing while the window is hidden. */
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
  const pace = runs?.some((run) => run.status === "running") ? LIVE_POLL_MS : runs?.some((run) => isVerifyRunLive(run.status)) ? WAITING_POLL_MS : null;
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
