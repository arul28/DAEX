import { useEffect, useState } from "react";
import { useAccountProjectList } from "../../state/accountProjectListStore";
import { projectRecordScope } from "../../../shared/projectRecord";
import type { OpenProjectBinding } from "../../../shared/types";
import {
  getLastKnownRemoteIcon,
  getProjectIconFromCache,
  setProjectIconCache,
  subscribeProjectIcon,
} from "../../lib/projectIconCache";

/**
 * The project's logo, from the same source as its top-bar tab: the icon
 * cache, then the icon the repository has (or the one the person chose). A
 * project on another machine uses the icon its host reported. Null when the
 * project has no logo.
 */
export function useProjectLogo(rootPath: string | null, binding: OpenProjectBinding | null, enabled: boolean): string | null {
  const remote = binding?.kind === "remote" ? binding : null;
  const scope = projectRecordScope(binding?.gitOriginUrl ?? null);
  const row = useAccountProjectList().projects.find((project) =>
    project.id === remote?.projectId || (scope && (project.repoKey === scope || project.aliases.includes(scope))));
  const remoteKey = remote?.key ?? null;
  const remoteIcon = remote ? (remote.iconDataUrl ?? getLastKnownRemoteIcon([remote.key])) : null;
  const [localIcon, setLocalIcon] = useState<string | null>(() =>
    rootPath && !remote ? (getProjectIconFromCache(rootPath)?.dataUrl ?? null) : null,
  );

  useEffect(() => {
    if (!enabled || !rootPath || remoteKey) {
      setLocalIcon(null);
      return undefined;
    }
    let cancelled = false;
    // A logo published while the first read is out (a person chose one) wins
    // over that read's late answer.
    let published = false;
    const read = () => {
      published = true;
      setLocalIcon(getProjectIconFromCache(rootPath)?.dataUrl ?? null);
    };
    const unsubscribe = subscribeProjectIcon(rootPath, read);
    const cached = getProjectIconFromCache(rootPath);
    if (cached) {
      setLocalIcon(cached.dataUrl);
      return unsubscribe;
    }
    window.ade.project
      .resolveIcon(rootPath)
      .then((icon) => {
        if (cancelled || published) return;
        setProjectIconCache(rootPath, icon);
        setLocalIcon(icon.dataUrl);
      })
      .catch(() => {
        if (!cancelled && !published) setLocalIcon(null);
      });
    return () => {
      cancelled = true;
      unsubscribe();
    };
  }, [enabled, rootPath, remoteKey]);

  if (!enabled) return null;
  if (row?.iconSource) return row.iconDataUrl ?? null;
  return remote ? remoteIcon : localIcon;
}
