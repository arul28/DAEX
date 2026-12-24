import { reportSearchFailure } from "../../../shared/searchDiagnostics";
import { useCallback, useEffect, useMemo, useState } from "react";
import type { ProjectWindowTabs } from "../../../shared/windowRepositoryTabs";
import { isAdeAvailable } from "../../lib/adeAvailability";
import { getLastKnownRemoteIcon } from "../../lib/projectIconCache";
import { activateOpenTab, useOpenTabs } from "./openTabModel";

/** A repository tab open in this DAEX window or another one. */
export type OpenTabRow = {
  key: string;
  label: string;
  /** The tab in front of this window. */
  current: boolean;
  icon?: string;
  iconRoot?: string;
  copyKey?: string | null;
  /** null for this window. */
  windowId: number | null;
  tabId: string;
};

/** The lowercased words of a query: a row matches when its label has them all. */
export function openTabSearchTerms(query: string): string[] {
  return query.toLowerCase().split(/\s+/).filter(Boolean);
}

function otherWindowRows(windows: readonly ProjectWindowTabs[]): OpenTabRow[] {
  return windows.flatMap(({ windowId, tabs }) =>
    tabs.map(({ id, displayName, copyKey, iconDataUrl }) => {
      const remote = copyKey?.startsWith("remote:");
      return {
        copyKey,
        key: `${windowId}:${id}`,
        label: displayName,
        iconRoot: remote ? undefined : copyKey ?? undefined,
        icon: remote ? iconDataUrl ?? getLastKnownRemoteIcon([copyKey]) ?? undefined : undefined,
        current: false,
        windowId,
        tabId: id,
      };
    }),
  );
}

export function canOpenTabInNewWindow(row: OpenTabRow | undefined): boolean {
  return !!row?.copyKey && isAdeAvailable(window.ade.app.openTabInNewWindow);
}

function startActivation(row: OpenTabRow, newWindow: boolean): Promise<boolean> | undefined {
  const { windowId, tabId } = row;
  if (newWindow) return window.ade.app.openTabInNewWindow?.({ windowId, tabId });
  if (windowId === null) return activateOpenTab(tabId);
  return window.ade.app.focusWindowTab?.({ windowId, tabId });
}

/**
 * The repository tabs open across DAEX windows, filtered by `query`, for the
 * top bar's tab search and the command palette. Other windows are listed
 * fresh each time `open` turns true. `activate` resolves true once the tab is
 * in front (or its new window opened); on false, `notice` says why.
 */
export function useOpenTabSearch(open: boolean, query: string): {
  rows: OpenTabRow[];
  activate: (row: OpenTabRow, newWindow?: boolean) => Promise<boolean>;
  notice: string;
} {
  const tabs = useOpenTabs();
  const [others, setOthers] = useState<OpenTabRow[]>([]);
  const [notice, setNotice] = useState("");
  const [revision, refresh] = useState(0);

  useEffect(() => {
    if (!open || !isAdeAvailable(window.ade.app.listOtherWindowTabs)) return;
    let cancelled = false;
    void window.ade.app.listOtherWindowTabs?.({ includeIcons: true })
      .then((windows) => {
        if (!cancelled) setOthers(otherWindowRows(windows));
      })
      .catch(() => {
        if (!cancelled) {
          reportSearchFailure("list_windows");
          setNotice("Couldn’t list other windows.");
        }
      });
    return () => {
      cancelled = true;
    };
  }, [open, revision]);

  useEffect(() => {
    if (!open) {
      setOthers([]);
      setNotice("");
    }
  }, [open]);

  const allRows = useMemo(() => {
    if (!open) return [];
    const local = tabs.map((tab): OpenTabRow => ({
      key: tab.id,
      copyKey: tab.copyKey,
      label: tab.label,
      current: tab.current,
      icon: tab.icon,
      iconRoot: tab.iconRoot,
      windowId: null,
      tabId: tab.id,
    }));
    return [...local, ...others];
  }, [open, others, tabs]);

  const rows = useMemo(() => {
    const terms = openTabSearchTerms(query);
    if (!terms.length) return allRows;
    return allRows.filter((row) => {
      const label = row.label.toLowerCase();
      return terms.every((term) => label.includes(term));
    });
  }, [allRows, query]);

  const activate = useCallback(async (row: OpenTabRow, newWindow = false): Promise<boolean> => {
    setNotice("");
    newWindow = newWindow && canOpenTabInNewWindow(row);
    try {
      if (await startActivation(row, newWindow)) return true;
    } catch {
      reportSearchFailure("activate_tab");
    }
    // A busy or reloading window may still own the tab. Refresh the list
    // rather than claiming that every rejected switch means a closed tab.
    if (row.windowId !== null) refresh((value) => value + 1);
    setNotice(newWindow ? "Couldn’t open a new window." : "Couldn’t switch tabs. Try again.");
    return false;
  }, []);

  return { rows, activate, notice };
}
