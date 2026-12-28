import { useRef } from "react";

import { isWebClientMode } from "../../lib/webClientMode";
import { useAppStore } from "../../state/appStore";
import { useAccountProvidersInSettings } from "./useAccountProviders";
import { useGitHubIssuePin, useProjectGitHubRepo } from "../issues/githubIssueStore";
import type { WebProject } from "./settingsManifest";

/**
 * The open project as the settings manifest asks about it on the web, and a
 * stable resolver that answers from the last render. `repoReading` is true
 * while a computer is still being asked for the project's repository.
 */
export function useWebProject(active = true): WebProject & { repoReading: boolean; resolver: () => WebProject } {
  const ask = active && isWebClientMode();
  const bound = useAppStore((state) => state.projectBinding != null);
  const { repo, checked } = useProjectGitHubRepo(ask);
  const canAsk = useGitHubIssuePin() != null;
  const accountProviders = useAccountProvidersInSettings();
  const latest = useRef<WebProject>({ bound, githubRepo: false, accountProviders });
  latest.current = { bound, githubRepo: bound && repo != null, accountProviders };
  const resolver = useRef(() => latest.current).current;
  return { ...latest.current, repoReading: ask && bound && canAsk && !checked, resolver };
}
