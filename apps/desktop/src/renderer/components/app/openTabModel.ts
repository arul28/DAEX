import { useSyncExternalStore } from "react";

/**
 * The window's repository tabs as the top bar shows them, for tab search and
 * the command palette. TopBar publishes it from its own tab groups; a switch
 * runs the tab's own handler, so the busy guards, leaving a machine route and
 * remote reconnects behave exactly like a press in the strip.
 */
export type OpenTab = {
  /** The repository tab id main keeps for the window (the tab group id). */
  id: string;
  label: string;
  copyKey: string | null;
  /** A remote tab's icon; a local tab's comes from the icon cache by `iconRoot`. */
  icon?: string;
  iconRoot?: string;
  /** The tab in front of this window. */
  current: boolean;
  switchTo: () => Promise<void>;
};

type OpenTabModel = {
  tabs: readonly OpenTab[];
  /** A press on a tab would do nothing right now. */
  busy: boolean;
  /** Scrolls the strip so the tab in front is in view. */
  reveal: () => void;
};

const EMPTY: OpenTabModel = { tabs: [], busy: true, reveal: () => {} };
let model = EMPTY;
const listeners = new Set<() => void>();

function subscribe(listener: () => void) {
  listeners.add(listener);
  return () => {
    listeners.delete(listener);
  };
}

export function publishOpenTabs(next: OpenTabModel | null): void {
  model = next ?? EMPTY;
  for (const listener of [...listeners]) listener();
}

export function useOpenTabs(): readonly OpenTab[] {
  return useSyncExternalStore(subscribe, () => model).tabs;
}

/** Resolves true once the tab is in front, false if it isn't soon after. */
function whenCurrent(id: string, timeoutMs: number): Promise<boolean> {
  return new Promise((resolve) => {
    const isCurrent = () => model.tabs.some((tab) => tab.id === id && tab.current);
    if (isCurrent()) return resolve(true);
    const finish = (ok: boolean) => {
      window.clearTimeout(timer);
      unsubscribe();
      resolve(ok);
    };
    const unsubscribe = subscribe(() => {
      if (isCurrent()) finish(true);
    });
    const timer = window.setTimeout(() => finish(isCurrent()), timeoutMs);
  });
}

/**
 * Brings a tab of this window to the front and into view. True only once the
 * top bar shows it in front; false for a closed tab or a blocked switch.
 */
export async function activateOpenTab(id: string): Promise<boolean> {
  const tab = model.tabs.find((entry) => entry.id === id);
  if (!tab || model.busy) return false;
  await tab.switchTo();
  // The switch settles before the top bar re-renders with the new front tab.
  const ok = await whenCurrent(id, 2_000);
  if (ok) model.reveal();
  return ok;
}
