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
  tabId: string | null;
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

function startActivation(row: OpenTabRow, newWindow: boolean): Promise<boolean> | undefined {
  const { windowId, tabId } = row;
  if (newWindow) return tabId === null ? undefined : window.ade.app.openTabInNewWindow?.({ windowId, tabId });
  if (windowId === null) return tabId === null ? undefined : activateOpenTab(tabId);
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

  useEffect(() => {
    if (!open || !isAdeAvailable(window.ade.app.listOtherWindowTabs)) return;
    let cancelled = false;
    void window.ade.app.listOtherWindowTabs?.({ includeIcons: true })
      .then((windows) => {
        if (!cancelled) setOthers(otherWindowRows(windows));
      })
      .catch(() => {
        if (!cancelled) setNotice("Couldn’t list other windows.");
      });
    return () => {
      cancelled = true;
      setOthers([]);
      setNotice("");
    };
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
    const ok = (await startActivation(row, newWindow)?.catch(() => false)) ?? false;
    if (ok) return true;
    if (row.windowId !== null) {
      // A stale list: the tab or its window closed since it was listed.
      setOthers((current) => current.filter((entry) => entry.key !== row.key));
      setNotice("That tab is no longer open.");
    } else {
      setNotice(newWindow ? "Couldn’t open a new window." : "Couldn’t switch to that tab.");
    }
    return false;
  }, []);

  return { rows, activate, notice };
}
