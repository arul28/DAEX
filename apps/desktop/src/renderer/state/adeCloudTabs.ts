/**
 * Repository tabs bound to ADE Cloud.
 *
 * A project tab binds to an own computer's copy when one is online. When none
 * is, the tab is bound to ADE Cloud (`shared/adeCloud/binding.ts`) and shows
 * the normal project tabs. When an own computer with a copy comes online, the
 * tab moves to that copy (`useAdeCloudTabFollowsCopy`), as a tab moves to
 * another copy when its computer leaves.
 */

import { useEffect, useRef, useSyncExternalStore } from "react";
import { githubRepoIdentityFromOrigin, type AccountProjectView } from "../../shared/accountProject";
import {
  adeCloudAccountProjectId,
  adeCloudBinding,
  isAdeCloudBinding,
  oneAdeCloudTabPerRepository,
  type AdeCloudBindingProject,
} from "../../shared/adeCloud/binding";
import { parseCodeHostRemote } from "../../shared/codeHost";
import { captureError } from "../../shared/sentry/capture";
import type { OpenProjectBinding, RemoteOpenProjectBinding } from "../../shared/types";
import { getHomeSendCover, subscribeHomeSendCover } from "../lib/homePromptHandoff";
import { useAppStore } from "./appStore";
import { canonicalAccountProjectOrigin, publishedOriginOf } from "./publishedOrigin";
import { useActiveRepositoryCopies } from "./repositoryScope";
import { readAccountProjectList, useAccountProjectList } from "./useRepositoryCopies";

export { canonicalAccountProjectOrigin };

/** The ADE Cloud tab of an account project. */
export function adeCloudProjectOf(
  project: Pick<AccountProjectView, "id" | "host" | "owner" | "name" | "displayName" | "iconDataUrl" | "iconSource">
    & Partial<Pick<AccountProjectView, "storageKind" | "repoKey" | "stableId">>,
  displayName?: string | null,
): AdeCloudBindingProject {
  return {
    accountProjectId: project.id,
    displayName: project.displayName || displayName?.trim() || project.name,
    iconDataUrl: project.iconSource ? project.iconDataUrl ?? null : project.iconDataUrl ?? undefined,
    gitOriginUrl: canonicalAccountProjectOrigin(project),
  };
}

/**
 * The ADE Cloud tab of a repository tab id: an account project id (`ap_...`),
 * or `repo:<host>/<owner>/<name>` before the account knows the repository.
 * A caller that knows the repository (`repositoryKey`, `host/owner/name`)
 * passes it, so the tab has its origin before the account list is read: a
 * tab with no origin lists no saved chats.
 */
export function adeCloudProjectForTabId(tabId: string, displayName: string, repositoryKey?: string | null): AdeCloudBindingProject {
  const id = adeCloudAccountProjectId(tabId);
  const list = readAccountProjectList();
  const project = list.state === "ready" ? list.projects.find((entry) => entry.id === id) : undefined;
  if (project) return adeCloudProjectOf(project, displayName);
  const address = id.startsWith("repo:") ? id.slice("repo:".length) : null;
  if (address && !address.startsWith("local:") && !address.startsWith("daex/")) {
    return {
      accountProjectId: id,
      displayName,
      gitOriginUrl: `https://${address}`,
    };
  }
  const parsedKey = repositoryKey ? parseCodeHostRemote(repositoryKey) : null;
  if (parsedKey && parsedKey.kind !== "local" && parsedKey.baseUrl && parsedKey.path) {
    return {
      accountProjectId: id,
      displayName,
      gitOriginUrl: `${parsedKey.baseUrl.replace(/\/+$/, "")}/${parsedKey.path}`,
    };
  }
  const named = repositoryKey ? githubRepoIdentityFromOrigin(repositoryKey) : null;
  return {
    accountProjectId: id,
    displayName,
    gitOriginUrl: named ? canonicalAccountProjectOrigin(named) : null,
  };
}

function isMalformedDaexOrigin(origin: string | null | undefined): boolean {
  const trimmed = origin?.trim().toLowerCase() ?? "";
  return trimmed.startsWith("https://daex/") || trimmed.startsWith("daex/");
}

/**
 * A DAEX Cloud binding as a window saved it, healed: a doubled id loses its
 * extra prefix, and one saved with no origin (or a legacy malformed `daex/`
 * origin, or the DAEX address of a project that is on GitHub now) takes its
 * canonical origin from the account list when ready.
 */
export function healedAdeCloudBinding(binding: RemoteOpenProjectBinding): RemoteOpenProjectBinding {
  if (!isAdeCloudBinding(binding)) return binding;
  const fromTab = adeCloudProjectForTabId(binding.projectId, binding.displayName);
  const existingOrigin = binding.gitOriginUrl?.trim() || null;
  const list = readAccountProjectList();
  const published = list.state === "ready" ? publishedOriginOf(binding, list.projects) : null;
  const nextOrigin = published ?? ((existingOrigin && !isMalformedDaexOrigin(existingOrigin))
    ? existingOrigin
    : fromTab.gitOriginUrl);
  const healed = adeCloudBinding({
    ...fromTab,
    gitOriginUrl: nextOrigin,
    iconDataUrl: fromTab.iconDataUrl === undefined ? binding.iconDataUrl ?? null : fromTab.iconDataUrl,
  });
  return healed.key === binding.key && healed.gitOriginUrl === (binding.gitOriginUrl ?? null)
    && healed.displayName === binding.displayName && healed.iconDataUrl === (binding.iconDataUrl ?? null) ? binding : healed;
}

const lacksOrigin = (binding: OpenProjectBinding | null): boolean =>
  isAdeCloudBinding(binding) && (!binding.gitOriginUrl?.trim() || isMalformedDaexOrigin(binding.gitOriginUrl));

/**
 * A DAEX Cloud tab built before the account list was read has no origin, so
 * it lists no saved chats, and a tab opened before Publish to GitHub still
 * names the DAEX repository. Once the list says better, the tab takes its
 * project's canonical origin, by the account project id. Only the origin
 * moves: the tab keeps its key, chats, name and icon.
 */
export function useAdeCloudTabsTakeTheirOrigin(): void {
  const list = useAccountProjectList();
  const tabs = useAppStore((state) => state.openRemoteProjectTabs);
  const front = useAppStore((state) => state.projectBinding);
  useEffect(() => {
    if (list.state !== "ready") return;
    const originOf = (binding: OpenProjectBinding | null): string | null => {
      if (!isAdeCloudBinding(binding)) return null;
      if (!lacksOrigin(binding)) return publishedOriginOf(binding, list.projects);
      const project = list.projects.find((entry) => entry.id === adeCloudAccountProjectId(binding.projectId));
      return project ? canonicalAccountProjectOrigin(project) : null;
    };
    if (!originOf(front) && !tabs.some((entry) => originOf(entry))) return;
    useAppStore.setState((prev) => {
      const bindingOrigin = originOf(prev.projectBinding);
      return {
        openRemoteProjectTabs: prev.openRemoteProjectTabs.map((entry) => {
          const origin = originOf(entry);
          return origin ? { ...entry, gitOriginUrl: origin } : entry;
        }),
        ...(bindingOrigin && prev.projectBinding ? { projectBinding: { ...prev.projectBinding, gitOriginUrl: bindingOrigin } } : {}),
      };
    });
  }, [front, list, tabs]);
}

/**
 * One DAEX Cloud tab per repository. A tab saved as `repo:<address>` before
 * the account knew the repository and its account project's tab are the
 * same repository: whenever both are open (a window restored with both, or
 * an older build opened the second), the one in front stays and the other
 * closes. Two account projects' tabs never join (see
 * `oneAdeCloudTabPerRepository`). Runs only when the open tabs change.
 */
export function useOneAdeCloudTabPerRepository(): void {
  const tabs = useAppStore((state) => state.openRemoteProjectTabs);
  const frontKey = useAppStore((state) => state.projectBinding?.key ?? null);
  useEffect(() => {
    const kept = oneAdeCloudTabPerRepository(tabs, frontKey);
    if (kept.length === tabs.length) return;
    const store = useAppStore.getState();
    const keptKeys = new Set(kept.map((entry) => entry.key));
    const dropped = tabs.filter((entry) => !keptKeys.has(entry.key)).map((entry) => entry.key);
    store.setOpenRemoteProjectTabs((current) => current.filter((entry) => !dropped.includes(entry.key)));
    for (const key of dropped) store.evictProjectState(key);
  }, [frontKey, tabs]);
}

/**
 * While the tab in front is bound to ADE Cloud, an own computer with a copy
 * of its repository that comes online takes the tab. The page the person is
 * on stays (`carryWorkView`). A lane's own ADE Cloud computer never takes a
 * tab: ADE Cloud is already the tab's machine. One try per copy while it
 * stays online, so a copy that refuses the open does not loop. A copy that
 * goes offline is forgotten, so its next return tries again. A move that
 * fails leaves the tab on ADE Cloud, where it works, so the failure shows no
 * banner: nobody asked for the move (`automatic`).
 *
 * A message on its way to this tab (from Home) names the tab
 * it is for. The tab stays until its chat has the message; a move before that
 * would lose it.
 */
export function useAdeCloudTabFollowsCopy(): void {
  const binding = useAppStore((state) => state.projectBinding);
  const busy = useAppStore((state) => state.projectTransition != null);
  const onAdeCloud = isAdeCloudBinding(binding);
  const copies = useActiveRepositoryCopies(onAdeCloud);
  const tried = useRef(new Set<string>());
  const sendingTo = useSyncExternalStore(subscribeHomeSendCover, tabOfMessageOnItsWay, tabOfMessageOnItsWay);
  const sending = sendingTo != null && sendingTo === binding?.key;
  useEffect(() => {
    const online = new Set(copies.flatMap((entry) => (entry.online && entry.address ? [entry.address.key] : [])));
    for (const key of tried.current) {
      if (!online.has(key)) tried.current.delete(key);
    }
    if (!onAdeCloud || busy || sending) return undefined;
    const copy = copies.find((entry) => (
      entry.online && entry.address && !entry.isAdeCloud && !isAdeCloudBinding(entry.address) && !tried.current.has(entry.address.key)
    ));
    const address = copy?.address;
    if (!address) return undefined;
    // One task later: a tab opened for a message gets it right after it opens.
    const timer = setTimeout(() => {
      tried.current.add(address.key);
      const store = useAppStore.getState();
      const open = address.kind === "local"
        ? store.switchProjectToPath(address.rootPath, { carryWorkView: true, automatic: true })
        : store.switchRemoteProject(address.targetId, address.projectId, { carryWorkView: true, automatic: true });
      void Promise.resolve(open).catch((error: unknown) => {
        captureError(error, { fingerprint: ["repository-tabs", "ade-cloud-follow-copy"], level: "warning", handled: true });
      });
    }, 0);
    return () => clearTimeout(timer);
  }, [busy, copies, onAdeCloud, sending]);
}

/** The tab a message from another page is on its way to, until its chat shows it. */
function tabOfMessageOnItsWay(): string | null {
  const target = getHomeSendCover()?.handoff.target;
  return target?.kind === "project" ? target.bindingKey ?? null : null;
}
