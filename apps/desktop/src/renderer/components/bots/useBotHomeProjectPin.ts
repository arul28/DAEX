import { useEffect, useMemo, useState } from "react";
import type { BotSummary } from "../../../shared/types/bots";
import { BOTS_SCOPE_PROJECT_ID, botScreenPin, type BotComputerSeat } from "../../../shared/botScreen";
import type { OpenProjectBinding, RecentProjectSummary } from "../../../shared/types";
import { normalizeGitRemoteIdentity, pickCtoCheckout } from "../../../shared/crossMachineHandoff";
import { isLinkedWorktree } from "../../../shared/linkedWorktree";
import { remoteProjectBindingKey } from "../../../shared/projectIdentity";
import { captureError } from "../../../shared/sentry/capture";
import { useRemoteConnectionSnapshot } from "../../state/projectMachines";
import { resolveThisMachineBindingForOrigin } from "../../state/crossMachineLanes";
import { useWithCatalogFolders } from "../../state/thisComputerCatalog";
import type { BotHomeView } from "./botHome";

/**
 * The home's pin for the scout's project, when its chat runs in that
 * project's runtime there (a project's CTO with a checkout on its home).
 * Null for other scouts: they run in their home's scouts space
 * (`useBotsScopePin`), never on the tab's machine.
 */
export function useBotHomeProjectPin(bot: BotSummary, home: BotHomeView): OpenProjectBinding | null {
  const origin = bot.kind === "cto" ? bot.project?.origin ?? null : null;
  // A renamed repository: its home's checkout may be on any of its addresses.
  const addressKey = (bot.kind === "cto" ? bot.project?.addresses ?? [] : []).join(" ");
  const { snapshot } = useRemoteConnectionSnapshot(Boolean(origin) && home.live && home.kind !== "this");
  const [recents, setRecents] = useState<readonly RecentProjectSummary[] | null>(null);
  const localProjects = useWithCatalogFolders(recents, Boolean(origin) && home.kind === "this");
  useEffect(() => {
    if (!origin || home.kind !== "this") return undefined;
    let cancelled = false;
    void window.ade?.project?.listRecent?.()
      .then((rows) => { if (!cancelled) setRecents(Array.isArray(rows) ? rows : []); })
      .catch((error: unknown) => {
        // The brain's own folders still answer.
        if (!cancelled) setRecents([]);
        captureError(error, { fingerprint: ["bot-home-pin", "recent-projects-read"], level: "warning", handled: true });
      });
    return () => { cancelled = true; };
  }, [home.kind, origin]);
  return useMemo(() => {
    if (!origin || !home.live) return null;
    const origins = [origin, ...addressKey.split(" ").filter(Boolean).map((address) => `https://${address.slice("repo:".length)}`)];
    if (home.kind === "this") {
      const here = (localProjects ?? []).filter((row) => origins.some((at) => resolveThisMachineBindingForOrigin([row], at)));
      // The folder the CTO lives in, whatever it is; else a real checkout, never a Git worktree of one.
      const checkouts = here.filter((row) => !isLinkedWorktree(row));
      const folder = here.find((row) => row.holdsCto) ?? checkouts.find((row) => row.isMain) ?? checkouts[0];
      return folder ? resolveThisMachineBindingForOrigin([folder], folder.gitOriginUrl) : null;
    }
    const targetId = home.target?.machineId ?? null;
    const connection = targetId ? snapshot?.connections.find((entry) => entry.target.id === targetId) ?? null : null;
    const identities = origins.map(normalizeGitRemoteIdentity);
    const project = pickCtoCheckout((connection?.projects ?? []).filter((entry) =>
      entry.exists !== false && (entry.holdsCto === true || !isLinkedWorktree(entry)) && identities.includes(normalizeGitRemoteIdentity(entry.gitOriginUrl))));
    if (!connection || !project) return null;
    return {
      kind: "remote",
      key: remoteProjectBindingKey(connection.target.id, project.projectId),
      targetId: connection.target.id,
      runtimeName: connection.target.name,
      transport: "paired",
      hostname: connection.target.hostname,
      projectId: project.projectId,
      rootPath: project.rootPath,
      displayName: project.displayName,
      gitOriginUrl: project.gitOriginUrl,
    };
  }, [addressKey, home.kind, home.live, home.target?.machineId, localProjects, origin, snapshot?.connections]);
}

/**
 * The pin of the home's scouts space (`botScreenPin`), where a scout without a
 * project runs: this computer's by its local root, another computer's by its
 * saved connection. Null while the home is not live, or not wanted.
 */
export function useBotsScopePin(home: BotHomeView, wanted: boolean): OpenProjectBinding | null {
  const { snapshot } = useRemoteConnectionSnapshot(wanted && home.live && home.kind !== "this");
  return useMemo(() => {
    if (!wanted || !home.live) return null;
    if (home.kind === "this") return botScreenPin({ kind: "this", name: home.label });
    const targetId = home.target?.machineId ?? null;
    const connection = targetId ? snapshot?.connections.find((entry) => entry.target.id === targetId) ?? null : null;
    if (!connection) return null;
    return botScreenPin({
      kind: "remote",
      targetId: connection.target.id,
      name: home.label,
      hostname: connection.target.hostname ?? null,
    });
  }, [home.kind, home.label, home.live, home.target?.machineId, snapshot?.connections, wanted]);
}

/**
 * The pin a scout's tools are used through: the home's machine, and the
 * runtime that holds them (`owner.projectId`). A CTO's are its project lane's,
 * so the project pin above when it names that runtime; another scout's are in
 * its home's scouts space. Never the tab's machine.
 */
export function useBotSeatPin(
  home: BotHomeView,
  owner: BotComputerSeat | null,
  homeProjectPin: OpenProjectBinding | null,
): OpenProjectBinding | null {
  const scopePin = useBotsScopePin(home, owner?.ownerKind === "bot" && owner.projectId === BOTS_SCOPE_PROJECT_ID);
  if (!owner || !home.live) return null;
  if (owner.ownerKind === "bot") return scopePin;
  if (!homeProjectPin) return null;
  return homeProjectPin.kind === "local" || homeProjectPin.projectId === owner.projectId ? homeProjectPin : null;
}
