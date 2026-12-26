import { useSyncExternalStore } from "react";

/** The page of lanes other accounts share with me (`/shared`). No project needed. */
export const LANE_SHARE_GUEST_ROUTE = "/shared";

export function laneShareGuestPath(grantId: string, sessionId?: string | null): string {
  const params = new URLSearchParams({ grant: grantId });
  if (sessionId) params.set("session", sessionId);
  return `${LANE_SHARE_GUEST_ROUTE}?${params.toString()}`;
}

/**
 * The share-link token the shell shows as a dialog over the workspace. While
 * the shell holds a token, `/shared?link=<that token>` renders nothing (the
 * route only lasts until the shell sends the URL back), so the link is never
 * shown, or read from the directory, twice.
 */
let shellLinkToken: string | null = null;
const shellLinkListeners = new Set<() => void>();

/**
 * The shell takes `token`. Called while the shell renders, before the route
 * below it renders, so it writes without notifying; `notify` is for later
 * changes (from effects and event handlers).
 */
export function claimShellLaneShareLink(token: string | null, notify = false): void {
  if (shellLinkToken === token) return;
  shellLinkToken = token;
  if (notify) for (const listener of shellLinkListeners) listener();
}

/** The shell closed its dialog for `token`. */
export function releaseShellLaneShareLink(token: string): void {
  if (shellLinkToken === token) claimShellLaneShareLink(null, true);
}

function subscribeShellLink(listener: () => void): () => void {
  shellLinkListeners.add(listener);
  return () => { shellLinkListeners.delete(listener); };
}

const shellLinkSnapshot = () => shellLinkToken;

export function useShellLaneShareLink(): string | null {
  return useSyncExternalStore(subscribeShellLink, shellLinkSnapshot, shellLinkSnapshot);
}
