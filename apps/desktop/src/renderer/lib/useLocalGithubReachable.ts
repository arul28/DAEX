import { useEffect, useState } from "react";
import type { GitHubStatus } from "../../shared/types";
import { isWebClientMode } from "./webClientMode";

/**
 * Whether this computer reaches GitHub some way already: a `gh` login, a
 * saved token, the GitHub App, or the account's shared one. An unreadable
 * credential store counts as reachable: its saved sign-in is still on disk,
 * and asking to connect over it is how a read failure becomes a lost
 * credential (`GitHubStatus.credentialStoreUnreadable`).
 */
export function githubReachable(status: GitHubStatus | null): boolean {
  if (!status) return false;
  return status.connected
    || status.authSource !== "none"
    || status.tokenStored
    || status.patTokenStored
    || status.credentialStoreUnreadable === true
    || status.accountApp?.connected === true;
}

/**
 * Desktop only: true once this computer's GitHub status says GitHub already
 * works here (`githubReachable`), so a "Connect GitHub" step for repositories
 * never shows to someone whose `gh` login or token already clones them. The
 * web has no local `gh`: always false there. Null until read.
 */
export function useLocalGithubReachable(enabled = true): boolean | null {
  const [reachable, setReachable] = useState<boolean | null>(() => (isWebClientMode() ? false : null));
  useEffect(() => {
    if (!enabled || isWebClientMode()) return;
    const getStatus = window.ade?.github?.getStatus;
    if (typeof getStatus !== "function") {
      setReachable(false);
      return;
    }
    let cancelled = false;
    void getStatus().then(
      (status) => {
        if (!cancelled) setReachable(githubReachable(status));
      },
      () => {
        if (!cancelled) setReachable(false);
      },
    );
    return () => {
      cancelled = true;
    };
  }, [enabled]);
  return reachable;
}
