import { useCallback, useMemo, useSyncExternalStore } from "react";
import type {
  GithubDirectData,
  GithubDirectError,
  GithubDirectListState,
  GithubDirectOp,
  GithubDirectRepoRef,
  GithubDirectRequest,
} from "../../shared/types";
import { createAccountGithubReadStore, type AccountGithubReadSnapshot } from "./accountGithubReadStore";

/**
 * React hooks over the direct GitHub reads (accountGithubReadStore.ts): the
 * account's sign-in, no machine. One store per window, so two panes showing
 * the same list share one read and one timer.
 */
const store = createAccountGithubReadStore({
  request: () => {
    const api = typeof window === "undefined" ? null : window.ade?.githubDirect;
    return api ? (request, requestOptions) => api.request(request, requestOptions) : null;
  },
  isVisible: () => typeof document === "undefined" || document.visibilityState === "visible",
  onVisibilityChange: (listener) => {
    if (typeof document === "undefined") return () => undefined;
    document.addEventListener("visibilitychange", listener);
    return () => document.removeEventListener("visibilitychange", listener);
  },
});

const IDLE: AccountGithubReadSnapshot<never> = { data: null, error: null, loading: false, refreshing: false, fetchedAt: null, truncated: false };

/**
 * One direct read, or nothing while `request` is null (no repository yet).
 * While `reads` is false it asks GitHub nothing and runs no timer, and still
 * gives the answer the window already has.
 */
function useAccountGithubRead<O extends GithubDirectOp>(request: Extract<GithubDirectRequest, { op: O }> | null, reads = true, timed = true) {
  const subscribe = useCallback(
    (listener: () => void) => (request && reads ? store.subscribe(request, listener, { timed }) : () => undefined),
    [request, reads, timed],
  );
  const getSnapshot = useCallback(
    (): AccountGithubReadSnapshot<GithubDirectData[O]> => (request ? store.snapshot(request) : IDLE),
    [request],
  );
  const snapshot = useSyncExternalStore(subscribe, getSnapshot, getSnapshot);
  const refresh = useCallback(() => (request ? store.refresh(request) : Promise.resolve()), [request]);
  return {
    supported: Boolean(typeof window !== "undefined" && window.ade?.githubDirect),
    ...snapshot,
    // Nobody waits for an answer that nothing asks for.
    loading: reads && snapshot.loading,
    refresh,
  };
}

/** Pull requests of one repository (open by default). `maxPages`: 5 when left out. */
export function useAccountGithubPulls(repo: GithubDirectRepoRef | null, options: { state?: GithubDirectListState; maxPages?: number } = {}) {
  const state = options.state ?? "open";
  const maxPages = options.maxPages;
  const owner = repo?.owner ?? null;
  const name = repo?.name ?? null;
  const request = useMemo(
    () => (owner && name ? { op: "listPulls" as const, params: { owner, name, state, ...(maxPages ? { maxPages } : {}) } } : null),
    [owner, name, state, maxPages],
  );
  const read = useAccountGithubRead<"listPulls">(request);
  return { ...read, pulls: read.data ?? [] };
}

/**
 * One pull request, read at most once a minute while it shows, and not again
 * once it is merged or closed. While `enabled` is false: no read, no timer, the last answer stays.
 */
export function useAccountGithubPull(repo: GithubDirectRepoRef | null, number: number | null, enabled: boolean) {
  const owner = repo?.owner ?? null;
  const name = repo?.name ?? null;
  const request = useMemo(
    () => (owner && name && number ? { op: "getPull" as const, params: { owner, name, number } } : null),
    [owner, name, number],
  );
  const read = useAccountGithubRead<"getPull">(request, enabled);
  return { ...read, pull: read.data };
}

/** Issues of one repository (open by default). GitHub's pull requests are left out. */
export function useAccountGithubIssues(repo: GithubDirectRepoRef | null, options: { state?: GithubDirectListState } = {}) {
  const state = options.state ?? "open";
  const owner = repo?.owner ?? null;
  const name = repo?.name ?? null;
  const request = useMemo(
    () => (owner && name ? { op: "listIssues" as const, params: { owner, name, state } } : null),
    [owner, name, state],
  );
  const read = useAccountGithubRead<"listIssues">(request);
  return { ...read, issues: read.data ?? [] };
}

const REPOSITORIES_REQUEST = { op: "listRepositories" as const, params: { maxPages: 1 } };

/**
 * The repositories the account's GitHub sign-in can see (one page), newest
 * push first: the Add a project step's one-tap chips. Off while `enabled` is false.
 * `timed: false`: read once, not every minute, for a page that stays open.
 */
export function useAccountGithubRepositories(enabled: boolean, options: { timed?: boolean } = {}) {
  const read = useAccountGithubRead<"listRepositories">(enabled ? REPOSITORIES_REQUEST : null, true, options.timed !== false);
  const repositories = useMemo(
    () => (read.data ?? []).slice().sort((a, b) => Date.parse(b.pushedAt ?? "") - Date.parse(a.pushedAt ?? "") || a.fullName.localeCompare(b.fullName)),
    [read.data],
  );
  // Read, and the sign-in sees none (GitHub shares no repository with the App yet).
  const empty = read.fetchedAt != null && !read.loading && !read.error && repositories.length === 0;
  return { ...read, repositories, empty };
}

export type RefreshAccountGithubRepositoriesResult =
  | { ok: true; count: number }
  | { ok: false; error: GithubDirectError | null; unsupported?: boolean };

/**
 * Reads the account's repositories again now (after a GitHub connect, which
 * changes what its sign-in sees) and returns either the repository count or
 * the structured `GithubDirectError` so callers can diagnose or classify it.
 */
export async function refreshAccountGithubRepositoriesDetailed(): Promise<RefreshAccountGithubRepositoriesResult> {
  if (typeof window === "undefined" || !window.ade?.githubDirect) {
    return { ok: false, error: null, unsupported: true };
  }
  // After a connect: a read that began before it would hand back the old list.
  await store.refresh(REPOSITORIES_REQUEST, { afterChange: true });
  const snapshot = store.snapshot<"listRepositories">(REPOSITORIES_REQUEST);
  if (snapshot.error || !snapshot.data) {
    return { ok: false, error: snapshot.error };
  }
  return { ok: true, count: snapshot.data.length };
}

/** The branches of one repository (up to three pages). */
export function useAccountGithubBranches(repo: GithubDirectRepoRef | null) {
  const owner = repo?.owner ?? null;
  const name = repo?.name ?? null;
  const request = useMemo(() => (owner && name ? { op: "listBranches" as const, params: { owner, name } } : null), [owner, name]);
  const read = useAccountGithubRead<"listBranches">(request);
  return { ...read, branches: read.data ?? [] };
}
