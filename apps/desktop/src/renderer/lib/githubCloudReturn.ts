import { useSyncExternalStore } from "react";
import { registerAccountOwnedCache } from "../state/accountOwnedCaches";
import {
  clearGithubCloudConnectIntent,
  clearGithubReturnStash,
} from "../webclient/shell/githubCloudLink";

export {
  GITHUB_SIGN_IN_PARAM,
  GITHUB_SIGN_IN_STATUS_PARAM,
  clearGithubCloudConnectIntent,
  githubReturnFromSearch,
  hasGithubCloudConnectIntent,
  markGithubCloudConnectIntent,
  peekGithubReturn,
  stashGithubReturn,
  stripGithubReturnParams,
  takeGithubReturn,
  type GithubOAuthReturn,
  type GithubOAuthReturnStatus,
} from "../webclient/shell/githubCloudLink";

// ---------------------------------------------------------------------------
// Reactive "GitHub just connected — free cloud computer ready" banner state

let cloudReady = false;
const listeners = new Set<() => void>();

function emitCloudReady(): void {
  for (const listener of listeners) listener();
}

export function setGithubCloudReady(ready: boolean): void {
  if (cloudReady === ready) return;
  cloudReady = ready;
  emitCloudReady();
}

export function useGithubCloudReady(): boolean {
  return useSyncExternalStore(
    (listener) => {
      listeners.add(listener);
      return () => {
        listeners.delete(listener);
      };
    },
    () => cloudReady,
    () => false,
  );
}

registerAccountOwnedCache("githubCloudReturn", () => {
  clearGithubCloudConnectIntent();
  clearGithubReturnStash();
  setGithubCloudReady(false);
});
