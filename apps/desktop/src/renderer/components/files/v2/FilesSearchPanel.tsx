import React, { useCallback, useEffect, useId, useMemo, useRef, useState } from "react";
import { CaretDown, CaretRight, CheckSquare, MagnifyingGlass, Square, X } from "@phosphor-icons/react";
import type { FileChangeEvent, FilesQuickOpenItem, FilesSearchTextMatch, RemoteRuntimeConnectionSnapshot } from "../../../../shared/types";
import type { OpenProjectBinding } from "../../../../shared/types/core";
import { isAccountAnsweredPin } from "../../../../shared/adeCloud/binding";
import { isRelayHostOfflineError, isRemoteMachineAwayError } from "../../../../shared/runtimeErrors";
import { isHostUnavailableCode, isProjectHostTransportDrop } from "../../../../shared/syncHostRecoveryUi";
import { normalizePath } from "../../../lib/pathUtils";
import { COLORS, MONO_FONT, outlineButton } from "../../lanes/laneDesignTokens";
import { getFileIcon, useFileIconColor } from "../filePresentation";
import { isImeComposing } from "../../../lib/imeComposition";
import { ipcErrorMessage, isConnectionTroubleText } from "../../../lib/format";
import { isInParkedSurface } from "../../../lib/parkedSurface";
import { useProjectPageShown } from "../../../lib/projectPageShown";
import { useProjectSidebarHeld } from "../../app/projectSidebar/ProjectSidebarSlot";
import { isWebRuntimePinUnroutableError } from "../../../webclient/adapter/runtimePinGuard";
import { BRAND } from "../../../../shared/brand";

/** File names come from an in-memory index, so they can land almost immediately. */
const NAME_DEBOUNCE_MS = 120;
/** Contents are read off disk; wait a little longer so typing does not thrash it. */
const CONTENT_DEBOUNCE_MS = 250;
const NAME_LIMIT = 30;
const CONTENT_LIMIT = 300;

export const SEARCH_PANEL_SURFACE: React.CSSProperties = {
  background: COLORS.cardBgSolid,
  border: `1px solid ${COLORS.outlineBorder}`,
  borderRadius: 12,
  boxShadow: "0 24px 60px rgba(0,0,0,0.45)",
};

/** Shared dimmed backdrop for the centred Files modals: inside the Files pane, so an in-surface layer (notices.md). */
export function Backdrop({ onClose, children }: { onClose: () => void; children: React.ReactNode }) {
  return (
    <div
      className="absolute inset-0 z-40 flex items-start justify-center pt-[10vh]"
      style={{ background: "rgba(0,0,0,0.4)" }}
      onMouseDown={(e) => {
        if (e.target === e.currentTarget) onClose();
      }}
    >
      {children}
    </div>
  );
}

/* ------------------------------------------------------------------ *
 * "Include ignored files" preference
 * ------------------------------------------------------------------ */

/**
 * One key, not one per workspace.
 *
 * "Do I want ignored files in my results" is a preference about how the user
 * searches, not a property of a lane — and a per-workspace key wrote a new
 * localStorage entry for every lane ever searched, with nothing pruning them
 * when the lane was archived.
 */
const INCLUDE_IGNORED_KEY = "ade.files.search.includeIgnored";
let includeIgnoredCached: boolean | null = null;

function storage(): Storage | null {
  try {
    return typeof window !== "undefined" ? window.localStorage : null;
  } catch {
    return null;
  }
}

export function getFilesSearchIncludeIgnored(): boolean {
  if (includeIgnoredCached != null) return includeIgnoredCached;
  includeIgnoredCached = (storage()?.getItem(INCLUDE_IGNORED_KEY) ?? null) === "1";
  return includeIgnoredCached;
}

export function setFilesSearchIncludeIgnored(value: boolean): void {
  includeIgnoredCached = value;
  try {
    storage()?.setItem(INCLUDE_IGNORED_KEY, value ? "1" : "0");
  } catch {
    // Best-effort: quota/private-mode failures must not break search.
  }
}

/** Test seam: drop the in-memory copy so a fresh mount re-reads storage. */
export function resetFilesSearchPreferencesForTests(): void {
  includeIgnoredCached = null;
}

/* ------------------------------------------------------------------ *
 * Search plumbing
 * ------------------------------------------------------------------ */

type FileMatchGroup = { path: string; matches: FilesSearchTextMatch[] };

/** A flat, keyboard-navigable item: either open a file, or jump to a content line. */
type FlatItem = { kind: "file"; path: string } | { kind: "line"; path: string; line: number };

/**
 * `error` is the sentence of a search that failed (a lane at rest says its
 * computer is needed): the panel shows it instead of "No matches".
 */
type NameState = {
  key: string;
  scope: string;
  items: FilesQuickOpenItem[];
  error: string | null;
  transient: boolean;
  disconnected: boolean;
  projectChanged: boolean;
};
type ContentState = {
  key: string;
  scope: string;
  groups: FileMatchGroup[];
  error: string | null;
  transient: boolean;
  disconnected: boolean;
  projectChanged: boolean;
};

const EMPTY_NAMES: FilesQuickOpenItem[] = [];
const EMPTY_GROUPS: FileMatchGroup[] = [];
const MAX_FILES_CHANGE_AUTO_RETRIES_PER_LEG = 1;

function searchFailureSentence(error: unknown): string {
  return ipcErrorMessage(error) || `${BRAND.NAME} couldn't search these files. Try again.`;
}

function classifySearchError(
  error: unknown,
  pin: OpenProjectBinding,
): { transient: boolean; disconnected: boolean; projectChanged: boolean } {
  if (isAccountAnsweredPin(pin)) return { transient: false, disconnected: false, projectChanged: false };
  if (isWebRuntimePinUnroutableError(error)) return { transient: false, disconnected: false, projectChanged: false };
  const code = error && typeof error === "object" && "code" in error
    ? String((error as { code?: unknown }).code ?? "")
    : "";
  if (code === "project_changed") return { transient: false, disconnected: false, projectChanged: true };
  const message = error instanceof Error ? error.message : String(error ?? "");
  const isTimeout = code === "timeout" || code === "ETIMEDOUT" || /\btimed out\b/i.test(message);
  const disconnected =
    code === "not_connected"
    || code === "disconnected"
    || code === "connection_lost_outcome_unknown"
    || code === "restoration_missing"
    || code === "ECONNRESET"
    || code === "EPIPE"
    || isRemoteMachineAwayError(error)
    || isRelayHostOfflineError(error)
    || isHostUnavailableCode(code)
    || /(?:machine|computer|socket|runtime) (?:is )?(?:not connected|offline|disconnected)|\bnot connected\b|connection (?:was )?lost|reconnecting|connection changed before the request completed/i.test(message);
  if (disconnected) return { transient: true, disconnected: true, projectChanged: false };
  if (isTimeout || isProjectHostTransportDrop(error) || isConnectionTroubleText(message)) {
    return { transient: true, disconnected: false, projectChanged: false };
  }
  return { transient: false, disconnected: false, projectChanged: false };
}

/**
 * Let non-option buttons (Retry, Include ignored files, Close search, group
 * collapse toggles) handle their own Enter key instead of stealing Enter to
 * open the highlighted search result. Result rows carry `role="option"`.
 */
function isNonOptionButton(target: EventTarget | null): boolean {
  if (!(target instanceof Element)) return false;
  const button = target.closest("button");
  return button != null && button.getAttribute("role") !== "option";
}

function isVisibleSearchElement(element: Element | null): element is HTMLElement {
  if (!(element instanceof HTMLElement) || !element.isConnected) return false;
  if (isInParkedSurface(element) || element.closest("[hidden]") != null) return false;
  return true;
}

function isOwnedSearchField(panel: HTMLElement, target: HTMLElement): boolean {
  if (target.dataset?.filesSearchField !== "1") return false;
  const explorer = panel.closest("[data-files-explorer='1']");
  if (explorer) return explorer.contains(target);
  return panel.parentElement != null && panel.parentElement.contains(target);
}

function baseName(path: string): string {
  const normalized = normalizePath(path);
  const idx = normalized.lastIndexOf("/");
  return idx >= 0 ? normalized.slice(idx + 1) || normalized : normalized;
}

function groupMatches(matches: FilesSearchTextMatch[]): FileMatchGroup[] {
  const order: string[] = [];
  const byPath = new Map<string, FilesSearchTextMatch[]>();
  for (const match of matches) {
    let bucket = byPath.get(match.path);
    if (!bucket) {
      bucket = [];
      byPath.set(match.path, bucket);
      order.push(match.path);
    }
    bucket.push(match);
  }
  return order.map((path) => ({ path, matches: byPath.get(path) ?? [] }));
}

export type FilesSearchPanelProps = {
  workspaceId: string;
  /**
   * The copy that owns this workspace, the tab's own copy included. Forwarded
   * verbatim as the `pin` argument on every window.ade.files.* call.
   */
  pin: OpenProjectBinding;
  query: string;
  onQueryChange: (next: string) => void;
  /** Open a result. `line` is 1-based when the hit came from file contents. */
  onOpen: (path: string, line?: number) => void;
  /** User dismissed search (Escape, or cleared the query). */
  onDismiss: () => void;
  /** "sidebar" renders inside the explorer column; "overlay" renders the centered modal. */
  variant: "sidebar" | "overlay";
  /** False while the owning workbench is parked in an inactive project tab. */
  active?: boolean;
};

/**
 * The one Files search surface. Names and contents are two independent
 * requests: names land first (short debounce, in-memory index) and render
 * immediately; contents fill in behind them and never clear what is already
 * on screen.
 */
export function FilesSearchPanel({
  workspaceId,
  pin,
  query,
  onQueryChange,
  onOpen,
  onDismiss,
  variant,
  active: surfaceActive = true,
}: FilesSearchPanelProps) {
  const trimmed = query.trim();
  const hasQuery = trimmed.length > 0;

  const [includeIgnored, setIncludeIgnored] = useState(() => getFilesSearchIncludeIgnored());
  // Arrow keys move the highlight while focus stays in the input, so the input
  // has to name the highlighted row for a screen reader to follow along.
  const resultsListId = useId();
  const fileIconColorFor = useFileIconColor();
  const [names, setNames] = useState<NameState>({
    key: "",
    scope: "",
    items: [],
    error: null,
    transient: false,
    disconnected: false,
    projectChanged: false,
  });
  const [contents, setContents] = useState<ContentState>({
    key: "",
    scope: "",
    groups: [],
    error: null,
    transient: false,
    disconnected: false,
    projectChanged: false,
  });
  const [nameRetry, setNameRetry] = useState<{ key: string; count: number }>({ key: "", count: 0 });
  const [contentRetry, setContentRetry] = useState<{ key: string; count: number }>({ key: "", count: 0 });
  // Bounds automatic retries triggered by ambiguous path-less `files.onChange`
  // bursts (or active `project_changed` recovery) to once per failed leg per
  // query until a genuine reconnect resets the budget.
  const filesChangeAutoRetriesRef = useRef<{ key: string; names: number; contents: number }>({
    key: "",
    names: 0,
    contents: 0,
  });
  const pageShown = useProjectPageShown();
  const sidebarHeld = useProjectSidebarHeld();
  const heldSidebarEligible = variant === "sidebar" && sidebarHeld;
  const [collapsed, setCollapsed] = useState<Set<string>>(new Set());
  const [active, setActive] = useState(0);

  const panelRef = useRef<HTMLDivElement | null>(null);
  const inputRef = useRef<HTMLInputElement | null>(null);
  const activeRowRef = useRef<HTMLElement | null>(null);
  // Set by a keyboard move (and a new search). A hover also moves `active`,
  // and scrolling then would slide a half-visible row out from under the
  // pointer, so only these scroll the active row into view.
  const scrollToActiveRef = useRef(false);
  // A hover makes a row active without scrolling to it.
  const hoverRow = useCallback((index: number) => {
    scrollToActiveRef.current = false;
    setActive(index);
  }, []);
  // `pin` is an object prop; reading it through a ref keeps the request effects
  // from re-firing when the caller hands us a new-but-equivalent binding.
  const pinRef = useRef(pin);
  pinRef.current = pin;
  const pinKey = `${pin.kind}:${pin.key}`;
  const accountAnswered = isAccountAnsweredPin(pin);

  // Scope pins results to the active (machine, project, workspace) so a project
  // or workspace switch can never leave another project's results on screen.
  const scopeKey = JSON.stringify([pinKey, workspaceId]);
  // Identity of the answer we want on screen. Results carrying a different key
  // are stale, which is also how "still searching" is derived.
  const searchKey = hasQuery ? JSON.stringify([pinKey, workspaceId, includeIgnored, trimmed]) : "";
  const isNameRetry = nameRetry.key === searchKey && nameRetry.count > 0;
  const isContentRetry = contentRetry.key === searchKey && contentRetry.count > 0;
  const nameAttemptKey = isNameRetry ? `${searchKey}#${nameRetry.count}` : searchKey;
  const contentAttemptKey = isContentRetry ? `${searchKey}#${contentRetry.count}` : searchKey;

  useEffect(() => {
    if (!searchKey) {
      setNames({ key: "", scope: scopeKey, items: [], error: null, transient: false, disconnected: false, projectChanged: false });
      return;
    }
    let cancelled = false;
    const currentPin = pinRef.current;
    const timer = setTimeout(() => {
      window.ade.files
        .quickOpen({ workspaceId, query: trimmed, limit: NAME_LIMIT, includeIgnored }, currentPin)
        .then((items) => {
          if (!cancelled) {
            setNames({ key: nameAttemptKey, scope: scopeKey, items, error: null, transient: false, disconnected: false, projectChanged: false });
          }
        })
        .catch((error: unknown) => {
          if (!cancelled) {
            const { transient, disconnected, projectChanged } = classifySearchError(error, currentPin);
            setNames({
              key: nameAttemptKey,
              scope: scopeKey,
              items: [],
              error: searchFailureSentence(error),
              transient,
              disconnected,
              projectChanged,
            });
          }
        });
    }, isNameRetry ? 0 : NAME_DEBOUNCE_MS);
    return () => {
      cancelled = true;
      clearTimeout(timer);
    };
    // `nameAttemptKey` already encodes pinKey / workspaceId / includeIgnored / trimmed / retry.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [nameAttemptKey]);

  useEffect(() => {
    if (!searchKey) {
      setContents({ key: "", scope: scopeKey, groups: [], error: null, transient: false, disconnected: false, projectChanged: false });
      return;
    }
    let cancelled = false;
    const currentPin = pinRef.current;
    const timer = setTimeout(() => {
      window.ade.files
        .searchText({ workspaceId, query: trimmed, limit: CONTENT_LIMIT, includeIgnored }, currentPin)
        .then((matches) => {
          if (!cancelled) {
            setContents({
              key: contentAttemptKey,
              scope: scopeKey,
              groups: groupMatches(matches),
              error: null,
              transient: false,
              disconnected: false,
              projectChanged: false,
            });
          }
        })
        .catch((error: unknown) => {
          if (!cancelled) {
            const { transient, disconnected, projectChanged } = classifySearchError(error, currentPin);
            setContents({
              key: contentAttemptKey,
              scope: scopeKey,
              groups: [],
              error: searchFailureSentence(error),
              transient,
              disconnected,
              projectChanged,
            });
          }
        });
    }, isContentRetry ? 0 : CONTENT_DEBOUNCE_MS);
    return () => {
      cancelled = true;
      clearTimeout(timer);
    };
    // `contentAttemptKey` already encodes pinKey / workspaceId / includeIgnored / trimmed / retry.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [contentAttemptKey]);

  useEffect(() => {
    setCollapsed(new Set());
    // Scroll only when the reset moves the selection; an unchanged `active`
    // runs no effect and would leave the flag set for the next hover.
    setActive((current) => {
      if (current !== 0) scrollToActiveRef.current = true;
      return 0;
    });
  }, [searchKey]);

  // Results whose query key no longer matches stay on screen within the same
  // workspace (no flicker) but never cross a project/workspace boundary, and
  // never count as an answer to the current query.
  const nameItems = names.scope === scopeKey ? names.items : EMPTY_NAMES;
  const contentGroups = contents.scope === scopeKey ? contents.groups : EMPTY_GROUPS;
  const namesPending = hasQuery && names.key !== nameAttemptKey;
  const contentsPending = hasQuery && contents.key !== contentAttemptKey;
  // A search that failed says why; a search that answered with nothing is "No matches".
  const namesError = names.key === nameAttemptKey ? names.error : null;
  const contentsError = contents.key === contentAttemptKey ? contents.error : null;
  const namesTransient = names.key === nameAttemptKey && names.transient;
  const contentsTransient = contents.key === contentAttemptKey && contents.transient;
  const namesProjectChanged = names.key === nameAttemptKey && names.projectChanged;
  const contentsProjectChanged = contents.key === contentAttemptKey && contents.projectChanged;
  const namesAlreadyRestoredEligible = names.key === nameAttemptKey && names.disconnected && !isNameRetry;
  const contentsAlreadyRestoredEligible = contents.key === contentAttemptKey && contents.disconnected && !isContentRetry;
  const searchError = namesError ?? contentsError;
  const hasTransientError = hasQuery && !accountAnswered && (namesTransient || contentsTransient);
  const hasProjectChangedError = hasQuery && !accountAnswered && (namesProjectChanged || contentsProjectChanged);
  const canRecoverAlreadyReady = namesAlreadyRestoredEligible || contentsAlreadyRestoredEligible;

  const getAutoRetryBudget = useCallback((key: string) => {
    if (filesChangeAutoRetriesRef.current.key !== key) {
      filesChangeAutoRetriesRef.current = { key, names: 0, contents: 0 };
    }
    return filesChangeAutoRetriesRef.current;
  }, []);

  const retryFailed = useCallback(() => {
    if (!searchKey) return;
    if (namesError) {
      setNameRetry((prev) => ({ key: searchKey, count: prev.key === searchKey ? prev.count + 1 : 1 }));
    }
    if (contentsError) {
      setContentRetry((prev) => ({ key: searchKey, count: prev.key === searchKey ? prev.count + 1 : 1 }));
    }
    if (variant === "overlay") inputRef.current?.focus();
  }, [searchKey, namesError, contentsError, variant]);

  const retryOnGenuineReconnect = useCallback(() => {
    if (!searchKey) return;
    // A genuine reconnect resets the pathless-burst retry budget for this query.
    filesChangeAutoRetriesRef.current = { key: searchKey, names: 0, contents: 0 };
    if (namesTransient) {
      setNameRetry((prev) => ({ key: searchKey, count: prev.key === searchKey ? prev.count + 1 : 1 }));
    }
    if (contentsTransient) {
      setContentRetry((prev) => ({ key: searchKey, count: prev.key === searchKey ? prev.count + 1 : 1 }));
    }
  }, [searchKey, namesTransient, contentsTransient]);

  const retryOnFilesInvalidation = useCallback((): boolean => {
    if (!searchKey) return false;
    const budget = getAutoRetryBudget(searchKey);
    const shouldRetryNames = (namesTransient || (surfaceActive && namesProjectChanged))
      && budget.names < MAX_FILES_CHANGE_AUTO_RETRIES_PER_LEG;
    const shouldRetryContents = (contentsTransient || (surfaceActive && contentsProjectChanged))
      && budget.contents < MAX_FILES_CHANGE_AUTO_RETRIES_PER_LEG;
    if (!shouldRetryNames && !shouldRetryContents) return false;
    if (shouldRetryNames) {
      budget.names += 1;
      setNameRetry((prev) => ({ key: searchKey, count: prev.key === searchKey ? prev.count + 1 : 1 }));
    }
    if (shouldRetryContents) {
      budget.contents += 1;
      setContentRetry((prev) => ({ key: searchKey, count: prev.key === searchKey ? prev.count + 1 : 1 }));
    }
    return true;
  }, [searchKey, getAutoRetryBudget, surfaceActive, namesTransient, namesProjectChanged, contentsTransient, contentsProjectChanged]);

  const retryAlreadyRestored = useCallback(() => {
    if (!searchKey) return;
    if (namesAlreadyRestoredEligible) {
      setNameRetry((prev) => ({ key: searchKey, count: prev.key === searchKey ? prev.count + 1 : 1 }));
    }
    if (contentsAlreadyRestoredEligible) {
      setContentRetry((prev) => ({ key: searchKey, count: prev.key === searchKey ? prev.count + 1 : 1 }));
    }
  }, [searchKey, namesAlreadyRestoredEligible, contentsAlreadyRestoredEligible]);

  // If a search failed with `project_changed` (while parked before returning,
  // or when a slow pre-switch response rejects after the panel is active again),
  // retry that leg once (bounded) while this panel and owner are active so it
  // recovers cleanly without leaking across projects.
  useEffect(() => {
    if (!surfaceActive || !hasProjectChangedError || !searchKey) return;
    const budget = getAutoRetryBudget(searchKey);
    if (namesProjectChanged && budget.names < MAX_FILES_CHANGE_AUTO_RETRIES_PER_LEG) {
      budget.names += 1;
      setNameRetry((prev) => ({ key: searchKey, count: prev.key === searchKey ? prev.count + 1 : 1 }));
    }
    if (contentsProjectChanged && budget.contents < MAX_FILES_CHANGE_AUTO_RETRIES_PER_LEG) {
      budget.contents += 1;
      setContentRetry((prev) => ({ key: searchKey, count: prev.key === searchKey ? prev.count + 1 : 1 }));
    }
  }, [surfaceActive, hasProjectChangedError, searchKey, getAutoRetryBudget, namesProjectChanged, contentsProjectChanged]);

  // Recover transient connection errors (on active panels and visible
  // History-held sidebars) and `project_changed` (active owner only) when the
  // connection or project host comes back, using existing push signals only
  // (no polling, bounded against bulk watcher bursts).
  const canRecoverTransient = hasTransientError && (surfaceActive || heldSidebarEligible);
  const canRecoverProjectChanged = hasProjectChangedError && surfaceActive;
  useEffect(() => {
    if (!canRecoverTransient && !canRecoverProjectChanged) return;
    if (!surfaceActive && !isVisibleSearchElement(panelRef.current)) return;
    let recovered = false;
    const recoverOnce = (retry: () => boolean | void) => {
      if (recovered) return;
      if (!surfaceActive && !isVisibleSearchElement(panelRef.current)) return;
      if (retry() === false) return;
      recovered = true;
    };

    const currentPin = pinRef.current;
    let unsubFiles: (() => void) | undefined;
    try {
      unsubFiles = window.ade?.files?.onChange?.((event) => {
        const ev = event as FileChangeEvent;
        if (ev.origin === "self" || ev.path || ev.oldPath) return;
        if (ev.workspaceId !== "*" && ev.workspaceId !== workspaceId) return;
        recoverOnce(retryOnFilesInvalidation);
      }, currentPin);
    } catch {
      // Unroutable pin cannot attach a file listener.
    }

    let unsubRemote: (() => void) | undefined;
    if (canRecoverTransient && currentPin.kind === "remote") {
      const targetId = currentPin.targetId;
      const remoteRuntime = window.ade?.remoteRuntime;
      const isTargetReady = (snapshot: RemoteRuntimeConnectionSnapshot | null | undefined): boolean => {
        const connection = snapshot?.connections?.find((entry) => entry.target.id === targetId);
        return connection?.state === "connected" && connection.reconnectingSinceMs == null;
      };
      let sawNotReady = false;
      let snapshotKnown = false;
      const handleSnapshot = (snapshot: RemoteRuntimeConnectionSnapshot | null | undefined) => {
        const ready = isTargetReady(snapshot);
        if (!ready) {
          sawNotReady = true;
          snapshotKnown = true;
          return;
        }
        if (sawNotReady) recoverOnce(retryOnGenuineReconnect);
        else if (!snapshotKnown && canRecoverAlreadyReady) recoverOnce(retryAlreadyRestored);
        snapshotKnown = true;
      };
      unsubRemote = remoteRuntime?.onConnectionSnapshotChanged?.(handleSnapshot);
      void remoteRuntime?.getConnectionSnapshot?.()
        .then((snapshot) => {
          if (recovered || snapshotKnown) return;
          snapshotKnown = true;
          if (isTargetReady(snapshot)) {
            if (canRecoverAlreadyReady) recoverOnce(retryAlreadyRestored);
          } else {
            sawNotReady = true;
          }
        })
        .catch(() => undefined);
    }

    const onOnline = () => {
      if (canRecoverTransient) recoverOnce(retryOnGenuineReconnect);
    };
    if (canRecoverTransient && typeof window !== "undefined") window.addEventListener("online", onOnline);

    return () => {
      recovered = true;
      unsubFiles?.();
      unsubRemote?.();
      if (canRecoverTransient && typeof window !== "undefined") window.removeEventListener("online", onOnline);
    };
  }, [
    canRecoverAlreadyReady,
    canRecoverProjectChanged,
    canRecoverTransient,
    pinKey,
    retryAlreadyRestored,
    retryOnFilesInvalidation,
    retryOnGenuineReconnect,
    surfaceActive,
    workspaceId,
  ]);

  const flat = useMemo<FlatItem[]>(() => {
    const items: FlatItem[] = nameItems.map((item) => ({ kind: "file", path: item.path }));
    for (const group of contentGroups) {
      if (collapsed.has(group.path)) continue;
      for (const match of group.matches) items.push({ kind: "line", path: group.path, line: match.line });
    }
    return items;
  }, [nameItems, contentGroups, collapsed]);

  useEffect(() => {
    setActive((current) => Math.min(current, Math.max(0, flat.length - 1)));
  }, [flat.length]);

  useEffect(() => {
    if (!scrollToActiveRef.current) return;
    scrollToActiveRef.current = false;
    activeRowRef.current?.scrollIntoView?.({ block: "nearest" });
  }, [active]);

  const dismiss = useCallback(() => {
    onQueryChange("");
    onDismiss();
  }, [onQueryChange, onDismiss]);

  const openItem = useCallback(
    (item: FlatItem | undefined) => {
      if (!item) return;
      if (item.kind === "file") onOpen(item.path);
      else onOpen(item.path, item.line);
      // The modal is a one-shot pick; the sidebar keeps results so several hits
      // can be opened in a row.
      if (variant === "overlay") onDismiss();
    },
    [onOpen, onDismiss, variant],
  );

  // The sidebar's search field lives in the explorer header, outside this
  // component, so keyboard handling is read from a ref-backed snapshot instead
  // of re-subscribing a listener on every keystroke.
  const latest = useRef({ flat, active, openItem, dismiss });
  latest.current = { flat, active, openItem, dismiss };

  const handleKey = useCallback((key: string, target: EventTarget | null = null): boolean => {
    const { flat: rows, active: index, openItem: open, dismiss: close } = latest.current;
    if (key === "ArrowDown") {
      scrollToActiveRef.current = true;
      setActive((current) => Math.min(rows.length - 1, current + 1));
      return true;
    }
    if (key === "ArrowUp") {
      scrollToActiveRef.current = true;
      setActive((current) => Math.max(0, current - 1));
      return true;
    }
    if (key === "Enter") {
      if (isNonOptionButton(target)) return false;
      open(rows[index]);
      return true;
    }
    if (key === "Escape") {
      close();
      return true;
    }
    return false;
  }, []);

  // Listen only while this panel's page is active, or while its sidebar stays
  // visible under History/CTO (`ProjectSidebarHold`). Runtime visibility and
  // explorer-owner checks below still guard parked projects and sibling panels.
  const sidebarKeysEnabled = variant === "sidebar" && hasQuery && ((pageShown && surfaceActive) || sidebarHeld);

  useEffect(() => {
    if (!sidebarKeysEnabled) return;
    const onDocumentKeyDown = (event: KeyboardEvent) => {
      const panel = panelRef.current;
      if (!isVisibleSearchElement(panel)) return;
      const target = event.target;
      if (!(target instanceof HTMLElement) || !isVisibleSearchElement(target)) return;
      const fromPanel = panel.contains(target);
      const fromField = !fromPanel && isOwnedSearchField(panel, target);
      if (!fromPanel && !fromField) return;
      if (isImeComposing(event)) return;
      if (handleKey(event.key, event.target)) event.preventDefault();
    };
    document.addEventListener("keydown", onDocumentKeyDown);
    return () => document.removeEventListener("keydown", onDocumentKeyDown);
  }, [sidebarKeysEnabled, handleKey]);

  useEffect(() => {
    if (variant !== "overlay") return;
    inputRef.current?.focus();
    inputRef.current?.select();
  }, [variant]);

  const toggleIgnored = () => {
    const next = !includeIgnored;
    setFilesSearchIncludeIgnored(next);
    setIncludeIgnored(next);
  };

  const toggleGroup = (path: string) =>
    setCollapsed((prev) => {
      const next = new Set(prev);
      if (next.has(path)) next.delete(path);
      else next.add(path);
      return next;
    });

  const contentCount = contentGroups.reduce((total, group) => total + group.matches.length, 0);
  // Progress is reported by the results body ("Searching…" / "No matches"), so
  // the toolbar only ever carries counts.
  const summary = hasQuery && (nameItems.length > 0 || contentCount > 0)
    ? `${nameItems.length} files · ${contentCount} in text`
    : "";

  // Running index mirroring the flattened nav order so highlight + keyboard agree.
  let flatCursor = 0;

  const toolbar = (
    <div
      className="flex shrink-0 items-center gap-2 px-2.5 py-1.5"
      style={{ borderBottom: `1px solid ${COLORS.border}` }}
    >
      <button
        type="button"
        role="switch"
        aria-checked={includeIgnored}
        aria-label="Include ignored files"
        onClick={toggleIgnored}
        style={{
          ...outlineButton({ height: 22, padding: "0 7px", fontSize: 10, gap: 5 }),
          color: includeIgnored ? COLORS.accent : COLORS.textMuted,
          borderColor: includeIgnored ? COLORS.accentBorder : COLORS.outlineBorder,
        }}
      >
        {includeIgnored ? <CheckSquare size={12} weight="fill" /> : <Square size={12} />}
        Include ignored files
      </button>
      <span className="ml-auto shrink-0 truncate text-[10px] tabular-nums" style={{ color: COLORS.textDim }}>
        {summary}
      </span>
      {variant === "sidebar" ? (
        <button
          type="button"
          aria-label="Close search"
          title="Back to files"
          onClick={dismiss}
          style={{
            display: "inline-flex",
            width: 20,
            height: 20,
            alignItems: "center",
            justifyContent: "center",
            background: "transparent",
            border: "none",
            color: COLORS.textMuted,
            cursor: "pointer",
          }}
        >
          <X size={11} />
        </button>
      ) : null}
    </div>
  );

  const results = !hasQuery ? (
    <div className="px-3 py-3 text-xs" style={{ color: COLORS.textDim }}>
      Search this workspace by file name and by what is inside the files.
    </div>
  ) : nameItems.length === 0 && contentGroups.length === 0 ? (
    namesPending || contentsPending ? (
      <div className="px-3 py-3 text-xs" style={{ color: COLORS.textDim }}>
        Searching…
      </div>
    ) : searchError ? (
      <div
        className="flex items-center justify-between gap-2 px-3 py-3 text-xs"
        role="alert"
        style={{ color: COLORS.textDim }}
      >
        <span className="min-w-0 flex-1">{searchError}</span>
        {!accountAnswered ? (
          <button
            type="button"
            onClick={retryFailed}
            className="shrink-0 rounded-md px-2 py-1 text-[11px] font-medium text-accent hover:bg-fg/[0.05]"
          >
            Retry
          </button>
        ) : null}
      </div>
    ) : (
      <div className="px-3 py-3 text-xs" style={{ color: COLORS.textDim }}>
        No matches
      </div>
    )
  ) : (
    // A listbox the input can point into: the highlight moves with the arrow
    // keys while focus stays in the field, so without this a screen reader
    // never hears which result is selected. Status/error notices live outside
    // the listbox so ARIA semantics stay valid and Retry stays outside options.
    <>
    <div id={resultsListId} role="listbox" aria-label="Search results">
      {nameItems.length > 0 ? (
        <div className="px-3 pb-1 pt-1.5 text-[10px] uppercase tracking-wide" style={{ color: COLORS.textDim }}>
          Files
        </div>
      ) : null}
      {nameItems.map((item) => {
        const index = flatCursor++;
        const name = baseName(item.path);
        const { icon: Icon, color } = getFileIcon(name);
        const isActive = index === active;
        const rowId = `${resultsListId}-row-${index}`;
        return (
          <button
            key={`file:${item.path}`}
            ref={isActive ? (node) => { activeRowRef.current = node; } : undefined}
            id={rowId}
            role="option"
            aria-selected={isActive}
            type="button"
            onMouseEnter={() => hoverRow(index)}
            onClick={() => openItem({ kind: "file", path: item.path })}
            className="flex w-full items-center gap-2 px-3 py-1.5 text-left text-xs"
            style={{ background: isActive ? COLORS.accentSubtle : "transparent" }}
          >
            <Icon size={14} color={fileIconColorFor(color)} />
            <span className="shrink-0" style={{ color: COLORS.textPrimary }}>{name}</span>
            <span className="ml-auto truncate pl-3" style={{ color: COLORS.textDim, fontFamily: MONO_FONT, fontSize: 10 }}>
              {item.path}
            </span>
          </button>
        );
      })}

      {contentGroups.map((group) => {
        const isCollapsed = collapsed.has(group.path);
        const name = baseName(group.path);
        const { icon: Icon, color } = getFileIcon(name);
        return (
          <div key={`grp:${group.path}`}>
            <button
              type="button"
              onClick={() => toggleGroup(group.path)}
              aria-expanded={!isCollapsed}
              className="flex w-full items-center gap-1.5 px-2 py-1 text-left text-xs"
              style={{ color: COLORS.textSecondary }}
            >
              {isCollapsed ? <CaretRight size={11} /> : <CaretDown size={11} />}
              <Icon size={13} color={fileIconColorFor(color)} />
              <span className="truncate" style={{ color: COLORS.textPrimary }}>{name}</span>
              <span className="truncate pl-1 text-[10px]" style={{ color: COLORS.textDim, fontFamily: MONO_FONT }}>
                {group.path}
              </span>
              <span
                className="ml-auto rounded px-1.5 text-[10px]"
                style={{ background: COLORS.recessedBg, color: COLORS.textDim }}
              >
                {group.matches.length}
              </span>
            </button>
            {isCollapsed
              ? null
              : group.matches.map((match, i) => {
                const index = flatCursor++;
                const isActive = index === active;
                const rowId = `${resultsListId}-row-${index}`;
                return (
                  <button
                    key={`m:${group.path}:${match.line}:${match.column}:${i}`}
                    ref={isActive ? (node) => { activeRowRef.current = node; } : undefined}
                    id={rowId}
                    role="option"
                    aria-selected={isActive}
                    type="button"
                    onMouseEnter={() => hoverRow(index)}
                    onClick={() => openItem({ kind: "line", path: group.path, line: match.line })}
                    className="flex w-full items-center gap-2 py-1 pl-8 pr-3 text-left text-[11px]"
                    style={{ background: isActive ? COLORS.accentSubtle : "transparent" }}
                  >
                    <span className="shrink-0 tabular-nums" style={{ color: COLORS.textDim, minWidth: 28 }}>
                      {match.line}
                    </span>
                    <span className="truncate" style={{ color: COLORS.textMuted }}>{match.preview}</span>
                  </button>
                );
              })}
          </div>
        );
      })}

      </div>
      {contentsPending ? (
        <div className="px-3 py-2 text-[11px]" style={{ color: COLORS.textDim }}>
          Searching inside files…
        </div>
      ) : null}
      {!namesPending && !contentsPending && searchError ? (
        <div
          className="flex items-center justify-between gap-2 px-3 py-2 text-[11px]"
          role="alert"
          style={{ color: COLORS.textDim }}
        >
          <span className="min-w-0 flex-1">{searchError}</span>
          {!accountAnswered ? (
            <button
              type="button"
              onClick={retryFailed}
              className="shrink-0 rounded-md px-2 py-0.5 text-[11px] font-medium text-accent hover:bg-fg/[0.05]"
            >
              Retry
            </button>
          ) : null}
        </div>
      ) : null}
    </>
  );

  if (variant === "sidebar") {
    // Keys are handled by the document listener above (the search field lives in
    // the explorer header, outside this subtree), so there is no onKeyDown here.
    return (
      <div ref={panelRef} className="flex h-full min-h-0 flex-col" data-testid="files-search-panel">
        {toolbar}
        <div className="min-h-0 flex-1 overflow-auto py-1">{results}</div>
      </div>
    );
  }

  return (
    <Backdrop onClose={onDismiss}>
      <div
        ref={panelRef}
        data-testid="files-search-panel"
        style={{ ...SEARCH_PANEL_SURFACE, width: 720, maxWidth: "92%" }}
        onKeyDown={(event) => {
          if (!isVisibleSearchElement(panelRef.current)) return;
          if (isImeComposing(event)) return;
          if (handleKey(event.key, event.target)) event.preventDefault();
        }}
      >
        <div className="flex items-center gap-2 px-3 py-2.5" style={{ borderBottom: `1px solid ${COLORS.border}` }}>
          <MagnifyingGlass size={16} color={COLORS.accent} />
          <input
            ref={inputRef}
            value={query}
            onChange={(event) => onQueryChange(event.target.value)}
            placeholder="Search files by name or text…"
            aria-label="Search files"
            data-files-search-field="1"
            role="combobox"
            aria-controls={resultsListId}
            aria-expanded={flat.length > 0}
            aria-activedescendant={flat.length > 0 ? `${resultsListId}-row-${active}` : undefined}
            className="w-full bg-transparent text-sm outline-none"
            style={{ color: COLORS.textPrimary }}
          />
        </div>
        {toolbar}
        <div className="max-h-[60vh] overflow-auto py-1">{results}</div>
      </div>
    </Backdrop>
  );
}
