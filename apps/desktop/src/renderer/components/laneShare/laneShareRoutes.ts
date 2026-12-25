import { useMemo, useSyncExternalStore } from "react";
import type { AccountProjectView } from "../../../shared/accountProject";
import { accountRepoScopeKey } from "../../../shared/accountSettingsScope";
import { isAdeCloudBinding } from "../../../shared/adeCloud/binding";
import { isLinkedWorktree, type LinkedWorktreeFlags } from "../../../shared/linkedWorktree";
import { sameMachineKey } from "../../../shared/machineAddress";
import { remoteProjectBindingKey } from "../../../shared/projectIdentity";
import { sameRepository } from "../../../shared/repositoryAliases";
import type { OpenProjectBinding, RecentProjectSummary, RemoteRuntimeConnectionStatus } from "../../../shared/types";
import type { LaneShareGivenEntry } from "../../../shared/types/laneShare";
import { logRendererDebugEvent } from "../../lib/debugLog";
import { bindingComparisonKey, localPathKey, sameBindingKey, sameLocalPath } from "../../lib/pathUtils";
import { useAccountProjectList, useThisMachineKey } from "../../state/accountProjectListStore";
import { localProjectBindingForRoot, rootAppStoreApi, useAppStore, useRootAppStore } from "../../state/appStore";
import { useRemoteConnectionSnapshot } from "../../state/projectMachines";
import { useActiveRepositoryReader } from "../../state/repositoryScope";
import { useLiveThisComputerCatalog } from "../../state/thisComputerCatalog";
import { originUrlForBinding, projectOriginMemoryVersion, subscribeProjectOriginMemory } from "../lanes/laneMachines";
import { isLiveLaneShare } from "./laneShareModel";

/**
 * Which project of which computer answers for a lane share: the open tabs, the
 * connected computers, and every checkout a computer has of one repository.
 */

/** A project this window can reach now, and the computer and repository it is on. */
export type ReachablePin = {
  pin: OpenProjectBinding;
  /** The account machine key of its computer, when known. */
  machineKey: string | null;
  /** The repository it holds (`repo:<host>/<owner>/<name>`), when known. */
  repoKey: string | null;
};

export type LaneShareTopology = {
  activePin: OpenProjectBinding | null;
  thisMachineKey: string | null;
  connections: readonly RemoteRuntimeConnectionStatus[];
  projects: readonly AccountProjectView[] | null;
  machineNames: Readonly<Record<string, string>>;
  /** This computer's folders as its brain registers them, opened in this window or not. */
  localProjects: readonly RecentProjectSummary[];
  /**
   * The window's open tabs and the origins it knows, as one string. `openTabPins`
   * and `originUrlForBinding` read both when they are called, so a tab opened or
   * an origin learned later makes a new topology.
   */
  tabsKey: string;
};

/**
 * What a read over every copy depends on: it runs again when this changes. It
 * holds only what `openTabPins` and `pinsForRequest` answer from, in an order of
 * its own: every list here is sorted by last use, and opening a project is no
 * reason to ask each computer again.
 */
export function laneShareTopologyKey(topology: LaneShareTopology): string {
  const sorted = (rows: unknown[]) => rows.map((row) => JSON.stringify(row)).sort();
  return JSON.stringify([
    topology.activePin ? bindingComparisonKey(topology.activePin.key) : null,
    topology.thisMachineKey,
    sorted(openTabPins(topology).map((route) => [bindingComparisonKey(route.pin.key), route.machineKey, route.repoKey])),
    sorted(topology.localProjects.map((folder) =>
      [localPathKey(folder.rootPath), folder.exists !== false, isLinkedWorktree(folder), accountRepoScopeKey(folder.gitOriginUrl ?? null)])),
    sorted(topology.connections.filter((entry) => entry.state === "connected").map((entry) => [
      entry.target.id,
      entry.target.pairedMachine?.machineKey ?? null,
      sorted(entry.projects.map((project) =>
        [project.projectId, project.exists !== false, isLinkedWorktree(project), project.accountProjectId ?? null, accountRepoScopeKey(project.gitOriginUrl)])),
    ])),
    topology.projects && sorted(topology.projects.map((project) =>
      [project.id, project.repoKey, project.aliases, sorted(project.copies.map((copy) => [copy.machineKey, copy.checkoutId, copy.rootPath]))])),
  ]);
}

export function connectionOf(connections: readonly RemoteRuntimeConnectionStatus[], targetId: string): RemoteRuntimeConnectionStatus | null {
  return connections.find((entry) => entry.target.id === targetId) ?? null;
}

export function connectionForMachine(connections: readonly RemoteRuntimeConnectionStatus[], machineKey: string): RemoteRuntimeConnectionStatus | null {
  return connections.find((entry) => sameMachineKey(entry.target.pairedMachine?.machineKey, machineKey)) ?? null;
}

/** This window's open projects (every tab, local and remote) whose computer answers now. */
export function openTabPins(topology: LaneShareTopology): ReachablePin[] {
  const root = rootAppStoreApi.getState();
  const bindings: OpenProjectBinding[] = [];
  if (topology.activePin) bindings.push(topology.activePin);
  if (root.projectBinding) bindings.push(root.projectBinding);
  bindings.push(...root.openRemoteProjectTabs);
  for (const rootPath of root.openProjectTabRoots) {
    const info = root.projectInfoByRoot[rootPath];
    const binding = localProjectBindingForRoot(rootPath, info?.displayName ?? rootPath.split(/[\\/]/).filter(Boolean).pop() ?? rootPath);
    const origin = originUrlForBinding(binding);
    bindings.push(origin ? { ...binding, gitOriginUrl: origin } : binding);
  }
  const pins: ReachablePin[] = [];
  for (const binding of bindings) {
    // DAEX Cloud's tab answers through the account, not a computer's lane store.
    if (isAdeCloudBinding(binding)) continue;
    if (pins.some((entry) => sameBindingKey(entry.pin.key, binding.key))) continue;
    if (binding.kind === "local") {
      pins.push({ pin: binding, machineKey: topology.thisMachineKey, repoKey: accountRepoScopeKey(originUrlForBinding(binding)) });
      continue;
    }
    const connection = connectionOf(topology.connections, binding.targetId);
    if (connection?.state !== "connected") continue;
    const project = connection.projects.find((entry) => entry.projectId === binding.projectId);
    pins.push({
      pin: binding,
      machineKey: connection.target.pairedMachine?.machineKey ?? null,
      repoKey: accountRepoScopeKey(originUrlForBinding(binding) ?? project?.gitOriginUrl ?? null),
    });
  }
  return pins;
}

type RoutedFolder = LinkedWorktreeFlags & { isMain?: boolean };

/** Clones before Git worktrees, and the main clone before the others. */
function clonesFirst(a: RoutedFolder, b: RoutedFolder): number {
  return Number(isLinkedWorktree(a)) - Number(isLinkedWorktree(b)) || Number(Boolean(b.isMain)) - Number(Boolean(a.isMain));
}

/**
 * Every folder of `request`'s project on its computer (main copy first), so
 * approve can fall back past a checkout that lacks the lane. On this computer
 * that is the account's copies and the folders only its brain knows.
 *
 * A Git worktree opened as a project comes last. It is no copy of the
 * repository, but it is a project with lanes and shares of its own, and only
 * its own runtime can answer for them.
 */
export function pinsForRequest(
  request: { machineKey: string; repoKey: string; projectLabel?: string | null },
  topology: LaneShareTopology,
): ReachablePin[] {
  const projects = topology.projects;
  const project = projects?.find((entry) => sameRepository(entry.repoKey, request.repoKey, projects)) ?? null;
  if (topology.thisMachineKey && sameMachineKey(request.machineKey, topology.thisMachineKey)) {
    const folderAt = (rootPath: string) => topology.localProjects.find((folder) => sameLocalPath(folder.rootPath, rootPath));
    const listed = (project?.copies ?? [])
      .filter((copy) => sameMachineKey(copy.machineKey, topology.thisMachineKey))
      .map((copy) => ({ rootPath: copy.rootPath, isMain: copy.isMain, worktreeOf: folderAt(copy.rootPath)?.worktreeOf }));
    const unlisted = topology.localProjects.filter((folder) =>
      folder.kind !== "remote" && folder.exists !== false
      && sameRepository(accountRepoScopeKey(folder.gitOriginUrl ?? null), request.repoKey, projects)
      && !listed.some((copy) => sameLocalPath(copy.rootPath, folder.rootPath)));
    return [...listed, ...unlisted].sort(clonesFirst).map((copy) => ({
      pin: localProjectBindingForRoot(copy.rootPath, project?.name ?? request.projectLabel ?? "Project"),
      machineKey: topology.thisMachineKey,
      repoKey: project?.repoKey ?? request.repoKey,
    }));
  }
  const connection = connectionForMachine(topology.connections, request.machineKey);
  if (connection?.state !== "connected") return [];
  const candidates = connection.projects
    .filter((entry) => entry.exists !== false && (
      (project != null && entry.accountProjectId === project.id)
      || sameRepository(accountRepoScopeKey(entry.gitOriginUrl), request.repoKey, projects)
    ))
    .sort(clonesFirst);
  const target = connection.target;
  return candidates.map((found) => ({
    pin: {
      kind: "remote" as const,
      key: remoteProjectBindingKey(target.id, found.projectId),
      targetId: target.id,
      runtimeName: target.name,
      transport: target.transport ?? "paired",
      ...(target.hostname ? { hostname: target.hostname } : {}),
      projectId: found.projectId,
      rootPath: found.rootPath,
      displayName: found.displayName,
      gitOriginUrl: found.gitOriginUrl,
    },
    machineKey: target.pairedMachine?.machineKey ?? request.machineKey,
    repoKey: accountRepoScopeKey(found.gitOriginUrl) ?? request.repoKey,
  }));
}

/** The computer and the repository of `pin`, or null while either is not known. */
function homeOfPin(pin: OpenProjectBinding, topology: LaneShareTopology): { machineKey: string; repoKey: string } | null {
  const connection = pin.kind === "remote" ? connectionOf(topology.connections, pin.targetId) : null;
  const machineKey = pin.kind === "local" ? topology.thisMachineKey : connection?.target.pairedMachine?.machineKey ?? null;
  if (!machineKey) return null;
  const listed = pin.kind === "remote"
    ? connection?.projects.find((entry) => entry.projectId === pin.projectId)
    : topology.localProjects.find((folder) => sameLocalPath(folder.rootPath, pin.rootPath));
  // A checkout whose origin is not known yet is still the account's copy at its place.
  const repoKey = accountRepoScopeKey(originUrlForBinding(pin) ?? listed?.gitOriginUrl ?? null)
    ?? topology.projects?.find((project) => project.copies.some((copy) => sameMachineKey(copy.machineKey, machineKey)
      && (pin.kind === "remote" ? copy.checkoutId === pin.projectId : sameLocalPath(copy.rootPath, pin.rootPath))))?.repoKey;
  return repoKey ? { machineKey, repoKey } : null;
}

/** The other checkouts of `pin`'s repository on its computer. */
export function siblingCheckoutPins(pin: OpenProjectBinding, topology: LaneShareTopology): OpenProjectBinding[] {
  const home = homeOfPin(pin, topology);
  if (!home) return [];
  const pins: OpenProjectBinding[] = [];
  for (const route of [...openTabPins(topology), ...pinsForRequest(home, topology)]) {
    if (!route.machineKey || !sameMachineKey(route.machineKey, home.machineKey)) continue;
    if (!route.repoKey || !sameRepository(route.repoKey, home.repoKey, topology.projects)) continue;
    if (sameBindingKey(route.pin.key, pin.key) || pins.some((entry) => sameBindingKey(entry.key, route.pin.key))) continue;
    pins.push(route.pin);
  }
  return pins;
}

/** The shares a person gave, and the checkout that holds each one this window can change. */
export type OwnedShares = {
  shares: LaneShareGivenEntry[];
  /** By grant id. A share with no owner here is changed at the account only. */
  owners: ReadonlyMap<string, OpenProjectBinding>;
};

/** `shares` as `pin`'s own list gives them, before any other checkout is asked. */
export function ownSharesHere(shares: LaneShareGivenEntry[], pin: OpenProjectBinding | null): OwnedShares {
  return {
    shares,
    owners: new Map(pin ? shares.filter((entry) => entry.local).map((entry) => [entry.grantId, pin] as const) : []),
  };
}

/**
 * Finds the checkout that holds each share `pin`'s own list does not. Every
 * checkout enforces its own shares and refuses another's, so an edit, a resend
 * or a revoke has to reach that one. The siblings are asked only while this
 * computer has a live share of the repository that none asked so far holds: an
 * ended one stays listed for weeks, and nothing on it can change.
 */
export async function ownSharesAcrossCheckouts(
  pin: OpenProjectBinding,
  shares: LaneShareGivenEntry[],
  topology: LaneShareTopology,
): Promise<OwnedShares> {
  const owners = new Map(ownSharesHere(shares, pin).owners);
  const home = homeOfPin(pin, topology);
  const held = new Map(shares.map((entry) => [entry.grantId, entry] as const));
  const unowned = () => home != null && shares.some((entry) => isLiveLaneShare(entry) && !owners.has(entry.grantId)
    && sameMachineKey(entry.machineKey, home.machineKey)
    && entry.repoKey != null && sameRepository(entry.repoKey, home.repoKey, topology.projects));
  for (const sibling of siblingCheckoutPins(pin, topology)) {
    if (!unowned()) break;
    try {
      const listed = await window.ade.laneShare.list({ scope: "account" }, sibling);
      for (const entry of listed?.shares ?? []) {
        if (!entry.local || owners.has(entry.grantId)) continue;
        owners.set(entry.grantId, sibling);
        held.set(entry.grantId, entry);
      }
    } catch (error) {
      // Its shares stay listed; they stop at the account instead of on that checkout.
      logRendererDebugEvent("lane_share.by_me_sibling_list_failed", { error: error instanceof Error ? error.message : String(error) });
    }
  }
  return { shares: [...held.values()], owners };
}

/** The lanes this window already lists, as the app store holds them. */
type ListedLanes = {
  projectBinding: { key: string } | null;
  lanes: readonly { id: string; laneType?: string | null }[];
  crossMachineLanesByMachineId: Readonly<Record<string, { binding?: { key: string } | null; lanes: readonly { id: string; laneType?: string | null }[] }>>;
};

/**
 * The lane's type as this window already knows it, from the lists of `pins`
 * only: a lane id says nothing alone, since a folder copied with its `.ade`
 * holds the same ids. Null when none of them lists it. A caller then takes the
 * lane as the main checkout, so Collaborate never drops its warning about it.
 */
export function laneTypeOnCheckouts(laneId: string, pins: readonly { key: string }[], state: ListedLanes): string | null {
  for (const pin of pins) {
    const lists = [
      ...(sameBindingKey(pin.key, state.projectBinding?.key) ? [state.lanes] : []),
      ...Object.values(state.crossMachineLanesByMachineId)
        .filter((slice) => sameBindingKey(slice.binding?.key, pin.key))
        .map((slice) => slice.lanes),
    ];
    for (const lanes of lists) {
      const lane = lanes.find((entry) => entry.id === laneId);
      if (lane) return lane.laneType ?? null;
    }
  }
  return null;
}

/** The checkout the Sharing page reads through, and whether its tab is the active one. */
export function useBoundRuntimeReady(): { boundKey: string | null; active: boolean; pin: OpenProjectBinding | null } {
  const boundKey = useAppStore((s) => s.projectBinding?.key ?? null);
  const activeKey = useRootAppStore((s) => s.projectBinding?.key ?? null);
  const tabActive = sameBindingKey(boundKey, activeKey);
  const pin = useActiveRepositoryReader(tabActive);
  return { boundKey, active: tabActive && pin != null, pin };
}

/** What this window can reach now, for the calls above. */
export function useLaneShareTopology(activePin: OpenProjectBinding | null): LaneShareTopology {
  const thisMachineKey = useThisMachineKey(true);
  const { snapshot } = useRemoteConnectionSnapshot(true);
  const accountList = useAccountProjectList();
  const localProjects = useLiveThisComputerCatalog(true);
  const originVersion = useSyncExternalStore(subscribeProjectOriginMemory, projectOriginMemoryVersion, projectOriginMemoryVersion);
  const openTabs = useRootAppStore((s) => [
    s.projectBinding?.key ?? "",
    ...s.openRemoteProjectTabs.map((tab) => tab.key),
    ...s.openProjectTabRoots,
  ].join("|"));
  return useMemo(() => ({
    activePin,
    thisMachineKey,
    connections: snapshot?.connections ?? [],
    projects: accountList.state === "ready" ? accountList.projects : null,
    machineNames: accountList.machineNames ?? {},
    localProjects,
    tabsKey: `${openTabs}\n${originVersion}`,
  }), [accountList, activePin, localProjects, openTabs, originVersion, snapshot, thisMachineKey]);
}
