import { useEffect, useMemo, useState } from "react";
import { isSameProject } from "../../../shared/botRegistry";
import { sameRepository } from "../../../shared/repositoryAliases";
import { captureError } from "../../../shared/sentry/capture";
import type { RecentProjectSummary } from "../../../shared/types";
import type { BotProjectNote } from "../../../shared/types/bots";
import { useAccountProjectList } from "../../state/accountProjectListStore";
import { useBotsById } from "../../state/botsStore";
import { canonicalAccountProjectOrigin } from "../../state/publishedOrigin";
import { useLiveThisComputerCatalog, withCatalogFolders } from "../../state/thisComputerCatalog";

export type BotProjectOption = { key: string; note: NonNullable<BotProjectNote> };

/**
 * The projects a scout can have: the one it has, then this computer's
 * recent ones and the other folders its brain registers, then the account's
 * other repositories: a scout keeps a repository, so one with no copy on this
 * computer is a choice too, as on the iPhone. A repository is listed once,
 * whatever the spelling of its address and by any address it had before a
 * rename.
 */
export function useBotProjectOptions(localDeviceId: string | null, current: BotProjectNote = null): BotProjectOption[] {
  const [recents, setRecents] = useState<readonly RecentProjectSummary[]>([]);
  const catalog = useLiveThisComputerCatalog(true);
  useEffect(() => {
    let cancelled = false;
    void window.ade?.project?.listRecent?.()
      .then((rows) => { if (!cancelled) setRecents(Array.isArray(rows) ? rows : []); })
      .catch((error: unknown) => {
        // The brain's own folders are still offered.
        captureError(error, { fingerprint: ["bot-project-options", "recent-projects-read"], level: "warning", handled: true });
      });
    return () => { cancelled = true; };
  }, []);
  const bots = useBotsById();
  const account = useAccountProjectList();
  return useMemo(() => {
    const renamed = [...bots.values()].flatMap((bot) => (bot.project?.addresses ? [bot.project] : []));
    const options: BotProjectOption[] = [];
    const add = (note: NonNullable<BotProjectNote>) => {
      const known = renamed.find((project) => isSameProject(project, note)) ?? note;
      if (options.some((option) => isSameProject(option.note, known))) return;
      options.push({ key: note.origin ? `origin:${note.origin.toLowerCase()}` : `local:${note.name}`, note });
    };
    if (current) add(current);
    for (const project of withCatalogFolders(recents, catalog)) {
      const origin = project.gitOriginUrl?.trim() || null;
      // A project with no origin exists on one machine only: this one.
      if (project.exists === false || (!origin && (!localDeviceId || project.kind === "remote"))) continue;
      add({ origin, name: project.displayName, ...(origin ? {} : { localDeviceId }) });
    }
    for (const project of account.projects) {
      const origin = canonicalAccountProjectOrigin(project);
      // A project with no address is on one computer, as above.
      if (!origin || options.some((option) => sameRepository(option.note.origin, origin, account.projects))) continue;
      add({ origin, name: project.displayName ?? project.name });
    }
    return options;
  }, [account.projects, bots, catalog, current, localDeviceId, recents]);
}
