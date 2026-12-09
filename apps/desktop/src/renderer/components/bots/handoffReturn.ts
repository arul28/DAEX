import { useSyncExternalStore } from "react";
import { registerAccountOwnedCache } from "../../state/accountOwnedCaches";

/**
 * The way back after "Open thread" on a handoff card or an "Asked by" line:
 * the thread the person was reading, so one click returns to it
 * (`HandoffBackPill`). Memory only, one at a time (a newer open replaces it),
 * and the account's: a sign-out or a change of account forgets it.
 *
 * `path`: the route to go back to. `sessionId`: the chat there, opened again
 * through the app's chat link (`navigateToAppTarget`) so a Work chat comes
 * back selected, not just its tab.
 */
export type HandoffReturn = {
  label: string;
  path: string;
  sessionId: string | null;
  laneId: string | null;
  /** The route it opened; the pill shows while the person stays on that tab. */
  openedPath: string;
};

let current: HandoffReturn | null = null;
const listeners = new Set<() => void>();

function emit(): void {
  for (const listener of listeners) listener();
}

registerAccountOwnedCache("handoffReturn", () => {
  current = null;
  emit();
});

export function rememberHandoffReturn(next: HandoffReturn): void {
  current = next;
  emit();
}

export function forgetHandoffReturn(): void {
  if (!current) return;
  current = null;
  emit();
}

function subscribe(listener: () => void): () => void {
  listeners.add(listener);
  return () => listeners.delete(listener);
}

export function useHandoffReturn(): HandoffReturn | null {
  return useSyncExternalStore(subscribe, () => current, () => current);
}

/** The app tab a route belongs to (`/bots/x/chat/y` → `bots`). */
export function routeTab(pathname: string): string {
  return pathname.split("/").filter(Boolean)[0] ?? "";
}
