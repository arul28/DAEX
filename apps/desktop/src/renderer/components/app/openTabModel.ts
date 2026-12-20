import { useSyncExternalStore } from "react";
import { reportSearchFailure } from "../../../shared/searchDiagnostics";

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

/**
 * A warm tab comes to the front while its remote open is still running.
 * Only a follow-up result needs the binding confirmed by that open.
 */
export async function activateOpenTab(
  id: string,
  { waitForBinding = false, signal }: { waitForBinding?: boolean; signal?: AbortSignal } = {},
): Promise<boolean> {
  const tab = model.tabs.find((entry) => entry.id === id);
  if (!tab || model.busy || signal?.aborted) return false;
  const opening = tab.switchTo();
  const ok = await new Promise<boolean>((resolve) => {
    let settled = false;
    let finished = false;
    let timer: number | undefined;
    const finish = (current: boolean) => {
      finished = true;
      window.clearTimeout(timer);
      unsubscribe();
      signal?.removeEventListener("abort", cancel);
      resolve(current);
    };
    const cancel = () => finish(false);
    const check = () => {
      if ((!waitForBinding || settled) && model.tabs.some((entry) => entry.id === id && entry.current)) finish(true);
    };
    const unsubscribe = subscribe(check);
    signal?.addEventListener("abort", cancel, { once: true });
    opening.then(() => {
      if (finished) return;
      settled = true;
      // The switch can settle just before the top bar publishes its new front.
      timer = window.setTimeout(cancel, 2_000);
      check();
    }, () => {
      reportSearchFailure("activate_tab");
      if (!finished) cancel();
    });
    check();
  });
  if (!ok || signal?.aborted) return false;
  model.reveal();
  return true;
}
