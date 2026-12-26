import { useEffect, useLayoutEffect, useMemo } from "react";
import { useShallow } from "zustand/react/shallow";
import { adeCloudBinding, type AdeCloudOpenProjectBinding } from "../../../shared/adeCloud/binding";
import {
  createProjectAppStore,
  hydrateProjectAppStore,
  projectStateKeyForBinding,
  projectSurfacePreferences,
  registerProjectSurfaceStore,
  releaseProjectAppStore,
  retainProjectAppStoreState,
  useRootAppStore,
  type AppStoreApi,
} from "../../state/appStore";
import { adeCloudProjectForTabId } from "../../state/adeCloudTabs";

/**
 * A donated repository, as the chat needs it: the repository on DAEX Cloud,
 * by its address. It is not in the person's projects and has no tab.
 */
export function upstreamBinding(repo: string): AdeCloudOpenProjectBinding {
  return adeCloudBinding(adeCloudProjectForTabId(`repo:github.com/${repo.toLowerCase()}`, repo.split("/")[1] ?? repo));
}

/** The store of one repository's chats: what a project tab gives the surfaces in it, without the tab. */
export function useUpstreamStore(repo: string): AppStoreApi {
  const { store, binding } = useMemo(() => {
    const binding = upstreamBinding(repo);
    return { binding, store: createProjectAppStore({ rootPath: binding.rootPath, displayName: binding.displayName, baseRef: "main" }, binding, { register: false }) };
  }, [repo]);
  useLayoutEffect(() => {
    const key = projectStateKeyForBinding(binding);
    if (key) registerProjectSurfaceStore(key, store);
    return () => {
      retainProjectAppStoreState(store, binding);
      releaseProjectAppStore(store, binding);
    };
  }, [binding, store]);
  // A theme or a text size picked while the chat is open.
  const preferences = useRootAppStore(useShallow(projectSurfacePreferences));
  useEffect(() => hydrateProjectAppStore(store, preferences), [preferences, store]);
  return store;
}
