import { BRAND } from "../../../../shared/brand";
import { useCallback, useEffect, useMemo, useRef, useState, type Dispatch, type SetStateAction } from "react";
import type {
  CtoGetLinearIssuePickerDataResult,
  CtoLinearCustomView,
  CtoLinearQuickView,
  CtoSearchLinearIssuesResult,
  NormalizedLinearIssue,
  OpenProjectBinding,
} from "../../../../shared/types";
import { subscribeIssueCreated } from "../../../lib/issueCreateRequests";
import { isReadStillOwned } from "../../../state/accountOwnedCaches";
import { accountReadStamp } from "../../../state/accountScopedStorage";
import { useActiveProjectRoot } from "../../../state/appStore";
import { noteLinearPickerCatalog } from "../../issues/linearIssueStore";
import {
  buildIssueSearchArgs,
  cacheIsFresh,
  emptyCatalog,
  emptyPageInfo,
  getBrowserCacheEntry,
  issueMatchesSearch,
  knownIssuesForSearch,
  mergeIssuePages,
  readCachedSearch,
  readSearchPage,
  readerKeyOfCacheKey,
  searchCacheKey,
  type LinearIssueBrowserFilters,
  type ServerOrder,
} from "./linearIssueBrowserData";

/** How long typing in the search field must pause before Linear is asked. */
const QUERY_DELAY_MS = 220;

type PageInfo = CtoSearchLinearIssuesResult["pageInfo"];

export type LinearBrowserData = {
  quickView: CtoLinearQuickView | null;
  catalog: CtoGetLinearIssuePickerDataResult;
  catalogLoaded: boolean;
  customViews: CtoLinearCustomView[];
  issues: NormalizedLinearIssue[];
  /** Replaces one listed issue with `apply(issue)`; returns the copy it replaced (null when not listed). */
  patchIssue: (issueId: string, apply: (current: NormalizedLinearIssue) => NormalizedLinearIssue) => NormalizedLinearIssue | null;
  pageInfo: PageInfo;
  /** The cursor of a next-page read that failed; auto-paging leaves it for "Load more". */
  failedAppendCursor: string | null;
  searchTotalCount: number | null;
  /**
   * The list on screen is not Linear's answer for the current filters yet (the
   * previous list, or the issues other lists hold), so `pageInfo` and
   * `searchTotalCount` describe another list and no count is exact.
   */
  listIsProvisional: boolean;
  loadingQuickView: boolean;
  loadingCatalog: boolean;
  loadingIssues: boolean;
  /** Only while an infinite-scroll page is in flight (not a filter reload). */
  appendingMore: boolean;
  error: string | null;
  setError: Dispatch<SetStateAction<string | null>>;
  /** Reads the first page (or the next one with `append`); `force` skips a fresh cache entry. */
  searchIssues: (append: boolean, force?: boolean) => void;
  /** Shows what the cache holds for these filters, and drops any read still in flight. */
  resetToCache: (filters: LinearIssueBrowserFilters) => void;
  clearIssues: () => void;
};

/**
 * The Linear window's reads from the reader machine: the quick view (teams,
 * connection), the picker catalog, custom views and issue pages. Each goes
 * through the per-project module cache, so reopening the window paints at
 * once and only stale entries are read again. All reads go to `pin`.
 */
export function useLinearBrowserData({
  cacheKey,
  pin,
  filters,
  serverOrder,
  showCompletedIssues,
  refreshKey,
  initialFilters,
  onConnectionVisibilityChange,
}: {
  cacheKey: string;
  pin: OpenProjectBinding | null;
  filters: LinearIssueBrowserFilters;
  serverOrder: ServerOrder;
  showCompletedIssues: boolean;
  refreshKey: number;
  /** The filters the first render shows, for the first paint from cache. */
  initialFilters: () => LinearIssueBrowserFilters;
  onConnectionVisibilityChange?: (visible: boolean) => void;
}): LinearBrowserData {
  const activeProjectRootRef = useRef<string | null>(null);
  activeProjectRootRef.current = useActiveProjectRoot();
  const pinRef = useRef(pin);
  pinRef.current = pin;
  const [quickView, setQuickView] = useState<CtoLinearQuickView | null>(() => getBrowserCacheEntry(cacheKey).quickView);
  const [catalog, setCatalog] = useState<CtoGetLinearIssuePickerDataResult>(() => getBrowserCacheEntry(cacheKey).catalog ?? emptyCatalog());
  const [catalogLoaded, setCatalogLoaded] = useState(() => getBrowserCacheEntry(cacheKey).catalog != null);
  const [customViews, setCustomViews] = useState<CtoLinearCustomView[]>(() => getBrowserCacheEntry(cacheKey).views.result ?? []);
  // Searches carry the display order, so the cache is read with it too.
  const searchOptionsRef = useRef({ order: serverOrder, showCompletedIssues });
  searchOptionsRef.current = { order: serverOrder, showCompletedIssues };
  const [initialSearch] = useState(() => readCachedSearch(cacheKey, initialFilters(), searchOptionsRef.current));
  const [issues, setIssues] = useState<NormalizedLinearIssue[]>(() => initialSearch?.issues ?? []);
  const [pageInfo, setPageInfo] = useState<PageInfo>(() => initialSearch?.pageInfo ?? emptyPageInfo());
  const [searchTotalCount, setSearchTotalCount] = useState<number | null>(() => initialSearch?.totalCount ?? null);
  const [loadingQuickView, setLoadingQuickView] = useState(false);
  const [loadingCatalog, setLoadingCatalog] = useState(false);
  const [loadingIssues, setLoadingIssues] = useState(false);
  const [appendingMore, setAppendingMore] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [failedAppendCursor, setFailedAppendCursor] = useState<string | null>(null);
  const issuesRef = useRef(issues);
  issuesRef.current = issues;
  const pageInfoRef = useRef(pageInfo);
  const quickViewRequestIdRef = useRef(0);
  const catalogRequestIdRef = useRef(0);
  const searchRequestIdRef = useRef(0);
  /** The search (without its cursor) that `pageInfo` pages. */
  const [listedKey, setListedKeyState] = useState<string | null>(
    () => (initialSearch ? searchCacheKey(buildIssueSearchArgs(initialFilters(), null, searchOptionsRef.current)) : null),
  );
  const listedKeyRef = useRef(listedKey);
  const setListedKey = useCallback((key: string | null) => {
    listedKeyRef.current = key;
    setListedKeyState(key);
  }, []);
  const currentListKey = useMemo(
    () => searchCacheKey(buildIssueSearchArgs(filters, null, { order: serverOrder, showCompletedIssues })),
    [filters, serverOrder, showCompletedIssues],
  );
  /** The query text last sent: only typing waits for a pause. */
  const searchedQueryRef = useRef(filters.query);

  useEffect(() => {
    pageInfoRef.current = pageInfo;
  }, [pageInfo]);

  const loadQuickView = useCallback((force = false) => {
    const entry = getBrowserCacheEntry(cacheKey);
    const readPin = pinRef.current;
    if (!window.ade.cto?.getLinearQuickView || !readPin) return;
    if (!force && entry.quickView && cacheIsFresh(entry.quickViewFetchedAt)) {
      setQuickView(entry.quickView);
      onConnectionVisibilityChange?.(entry.quickView.connection.connected === true);
      return;
    }
    if (entry.quickView) {
      setQuickView(entry.quickView);
      onConnectionVisibilityChange?.(entry.quickView.connection.connected === true);
    }
    const requestId = quickViewRequestIdRef.current + 1;
    quickViewRequestIdRef.current = requestId;
    setLoadingQuickView(force || !entry.quickView);
    setError(null);
    const promise = entry.quickViewPromise ?? window.ade.cto.getLinearQuickView(readPin);
    entry.quickViewPromise = promise;
    void promise
      .then((data) => {
        entry.quickView = data;
        entry.quickViewFetchedAt = Date.now();
        entry.quickViewPromise = null;
        if (quickViewRequestIdRef.current !== requestId) return;
        setQuickView(data);
        onConnectionVisibilityChange?.(data.connection.connected === true);
      })
      .catch((err) => {
        entry.quickViewPromise = null;
        if (quickViewRequestIdRef.current !== requestId) return;
        if (!entry.quickView || force) {
          setError(err instanceof Error ? err.message : "Unable to load Linear.");
        }
      })
      .finally(() => {
        if (quickViewRequestIdRef.current === requestId) setLoadingQuickView(false);
      });
  }, [cacheKey, onConnectionVisibilityChange]);

  const loadCatalog = useCallback((force = false) => {
    const entry = getBrowserCacheEntry(cacheKey);
    const cto = window.ade.cto;
    const readPin = pinRef.current;
    if (!cto?.getLinearIssuePickerData) {
      setError(`Linear controls are not available in this ${BRAND.NAME} surface.`);
      return;
    }
    if (!readPin) return;
    if (!force && entry.catalog && cacheIsFresh(entry.catalogFetchedAt)) {
      setCatalog(entry.catalog);
      setCatalogLoaded(true);
      return;
    }
    if (entry.catalog) setCatalog(entry.catalog);
    const requestId = catalogRequestIdRef.current + 1;
    catalogRequestIdRef.current = requestId;
    setLoadingCatalog(force || !entry.catalog);
    setError(null);
    const projectRoot = activeProjectRootRef.current;
    const stamp = accountReadStamp();
    const promise = entry.catalogPromise ?? cto.getLinearIssuePickerData(readPin);
    entry.catalogPromise = promise;
    void promise
      .then((data) => {
        entry.catalog = data;
        entry.catalogFetchedAt = Date.now();
        entry.catalogPromise = null;
        if (isReadStillOwned(readPin.key, stamp)) noteLinearPickerCatalog(projectRoot, readPin, data);
        if (catalogRequestIdRef.current !== requestId) return;
        setCatalog(data);
        setCatalogLoaded(true);
      })
      .catch((err) => {
        entry.catalogPromise = null;
        if (catalogRequestIdRef.current !== requestId) return;
        if (!entry.catalog || force) {
          setError(err instanceof Error ? err.message : "Unable to load Linear filters.");
        }
      })
      .finally(() => {
        if (catalogRequestIdRef.current === requestId) setLoadingCatalog(false);
      });
  }, [cacheKey]);

  // Custom views are optional: a brain without them, or a failed read, just
  // leaves the rail with the built-in scopes.
  const loadCustomViews = useCallback((force = false) => {
    const entry = getBrowserCacheEntry(cacheKey);
    const cto = window.ade.cto;
    const readPin = pinRef.current;
    if (!cto?.getLinearCustomViews || !readPin) return;
    if (!force && entry.views.result && cacheIsFresh(entry.views.fetchedAt)) {
      setCustomViews(entry.views.result);
      return;
    }
    const promise = entry.views.promise ?? cto.getLinearCustomViews(readPin);
    entry.views = { ...entry.views, promise };
    void promise
      .then((views) => {
        entry.views = { result: views, fetchedAt: Date.now(), promise: null };
        setCustomViews(views);
      })
      .catch((err: unknown) => {
        console.warn("[linear] custom views read failed", err);
        entry.views = { ...entry.views, promise: null };
      });
  }, [cacheKey]);

  const searchIssues = useCallback((append: boolean, force = false) => {
    const cto = window.ade.cto;
    const readPin = pinRef.current;
    if (!cto?.searchLinearIssues) {
      setError(`Linear issue search is not available in this ${BRAND.NAME} surface.`);
      return;
    }
    if (!readPin) return;
    const listKey = searchCacheKey(buildIssueSearchArgs(filters, null, { order: serverOrder, showCompletedIssues }));
    // The cursor pages the list it came from. After a filter change the new
    // list's first page is on its way.
    if (append && listedKeyRef.current !== listKey) return;
    const requestId = searchRequestIdRef.current + 1;
    searchRequestIdRef.current = requestId;
    const entry = getBrowserCacheEntry(cacheKey);
    const cursor = append ? pageInfoRef.current.endCursor : null;
    const args = buildIssueSearchArgs(filters, cursor, { order: serverOrder, showCompletedIssues });
    const key = searchCacheKey(args);
    const cached = entry.searches.get(key);
    const cachedResult = cached?.result ?? null;
    const applyResult = (result: CtoSearchLinearIssuesResult) => {
      setIssues((current) => append ? mergeIssuePages(current, result.issues) : result.issues);
      setPageInfo(result.pageInfo);
      setListedKey(listKey);
      setFailedAppendCursor(null);
      if (!append) setSearchTotalCount(result.totalCount ?? null);
    };
    if (cachedResult && !force && cacheIsFresh(cached?.fetchedAt ?? 0)) {
      applyResult(cachedResult);
      // A read this one replaced no longer clears its own spinner.
      setLoadingIssues(false);
      setAppendingMore(false);
      return;
    }
    if (cachedResult && !append) applyResult(cachedResult);
    if (!cachedResult && !append) {
      // Never read: show what other lists already hold of it meanwhile.
      const known = knownIssuesForSearch(entry, args, issuesRef.current);
      if (known) {
        setIssues(known);
        // These rows are no list's page: going back to the last filters must not count them as its.
        setListedKey(null);
      }
    }
    setLoadingIssues(force || append || !cachedResult);
    setAppendingMore(append);
    setError(null);
    void readSearchPage(entry, args, readPin)
      .then((result) => {
        // A newer request (another filter, another machine) owns the list now.
        if (searchRequestIdRef.current !== requestId) return;
        applyResult(result);
      })
      .catch((err) => {
        if (searchRequestIdRef.current !== requestId) return;
        if (append) setFailedAppendCursor(cursor);
        // The cursor on hand pages another list; it must not page this one.
        else if (listedKeyRef.current !== listKey) setPageInfo(emptyPageInfo());
        if (!cachedResult || force) {
          setError(err instanceof Error ? err.message : "Unable to search Linear issues.");
        }
      })
      .finally(() => {
        if (searchRequestIdRef.current === requestId) {
          setLoadingIssues(false);
          if (append) setAppendingMore(false);
        }
      });
  }, [cacheKey, filters, serverOrder, setListedKey, showCompletedIssues]);

  // An issue made while the list shows joins it at once, where it belongs.
  // When only Linear can say (a text query, a view, a label), it is asked again.
  useEffect(() => subscribeIssueCreated((event) => {
    if (event.provider !== "linear") return;
    // Another reader's issue is another Linear workspace's.
    if ((event.readerKey ?? null) !== readerKeyOfCacheKey(cacheKey)) return;
    const args = buildIssueSearchArgs(filters, null, { order: serverOrder, showCompletedIssues });
    const viewerId = getBrowserCacheEntry(cacheKey).quickView?.viewer?.id ?? null;
    const matches = issueMatchesSearch(event.issue, args, viewerId);
    if (matches === null) searchIssues(false, true);
    else if (matches && !issuesRef.current.some((listed) => listed.id === event.issue.id)) {
      setIssues((current) => mergeIssuePages([event.issue], current));
      setSearchTotalCount((total) => (total == null ? total : total + 1));
    }
  }), [cacheKey, filters, searchIssues, serverOrder, showCompletedIssues]);

  // Only a new refresh press forces a reload; a project or machine switch
  // after one reads through the cache like any other load.
  const lastForcedRefreshRef = useRef(0);
  useEffect(() => {
    const force = refreshKey > 0 && refreshKey !== lastForcedRefreshRef.current;
    if (force) lastForcedRefreshRef.current = refreshKey;
    loadQuickView(force);
    loadCatalog(force);
    loadCustomViews(force);
  }, [loadCatalog, loadCustomViews, loadQuickView, refreshKey]);

  useEffect(() => {
    const timer = window.setTimeout(() => {
      searchedQueryRef.current = filters.query;
      searchIssues(false, false);
    }, filters.query === searchedQueryRef.current ? 0 : QUERY_DELAY_MS);
    return () => window.clearTimeout(timer);
  }, [filters, searchIssues]);

  const resetToCache = useCallback((nextFilters: LinearIssueBrowserFilters) => {
    const entry = getBrowserCacheEntry(cacheKey);
    const cachedSearch = readCachedSearch(cacheKey, nextFilters, searchOptionsRef.current);
    setListedKey(cachedSearch ? searchCacheKey(buildIssueSearchArgs(nextFilters, null, searchOptionsRef.current)) : null);
    // A read still in flight for the old project or machine must not land here.
    searchRequestIdRef.current += 1;
    setLoadingIssues(false);
    setAppendingMore(false);
    setQuickView(entry.quickView);
    setCatalog(entry.catalog ?? emptyCatalog());
    setCatalogLoaded(entry.catalog != null);
    setCustomViews(entry.views.result ?? []);
    setIssues(cachedSearch?.issues ?? []);
    setPageInfo(cachedSearch?.pageInfo ?? emptyPageInfo());
    setSearchTotalCount(cachedSearch?.totalCount ?? null);
    setFailedAppendCursor(null);
  }, [cacheKey, setListedKey]);

  const clearIssues = useCallback(() => {
    setIssues([]);
    setPageInfo(emptyPageInfo());
    setSearchTotalCount(null);
    setListedKey(null);
    setFailedAppendCursor(null);
  }, [setListedKey]);

  const patchIssue = useCallback((issueId: string, apply: (current: NormalizedLinearIssue) => NormalizedLinearIssue) => {
    const previous = issuesRef.current.find((entry) => entry.id === issueId) ?? null;
    if (previous) setIssues((current) => current.map((entry) => (entry.id === issueId ? apply(entry) : entry)));
    return previous;
  }, []);

  return {
    quickView,
    catalog,
    catalogLoaded,
    customViews,
    issues,
    patchIssue,
    pageInfo,
    failedAppendCursor,
    searchTotalCount,
    listIsProvisional: listedKey !== currentListKey,
    loadingQuickView,
    loadingCatalog,
    loadingIssues,
    appendingMore,
    error,
    setError,
    searchIssues,
    resetToCache,
    clearIssues,
  };
}
