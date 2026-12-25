import type { AccountProjectView } from "../../../shared/accountProject";
import { basenameCrossPlatform } from "../../../shared/pathDisplay";
import {
  buildRepositoryCopies,
  repositoryTabFromAccountProject,
  type RepositoryCopy,
  type RepositoryCopyInputs,
} from "../../../shared/repositoryTab";
import type { RecentProjectSummary, RemoteRuntimeConnectionSnapshot } from "../../../shared/types";
import { THIS_MACHINE_ID, THIS_MACHINE_NAME } from "../../../shared/machineIdentity";
import { remoteProjectBindingKey } from "../../../shared/projectIdentity";
import { isLinkedWorktree } from "../../../shared/linkedWorktree";
import { projectRecordScope } from "../../../shared/projectRecord";
import { cachedGitRemoteIdentity } from "../lanes/laneMachines";
import { canonicalAccountProjectOrigin } from "../../state/adeCloudTabs";
import { isSystemTempPath, localPathKey, normalizePathForComparison, sameLocalPath } from "../../lib/pathUtils";
import type { RemovalCopy, RemoveProjectTarget } from "./RemoveProjectDialog";
import { repoKeyForUrl } from "./projectCopies";
import {
  ACCOUNT_MACHINE_TARGET_PREFIX,
  ACCOUNT_NO_COPY_TARGET_ID,
  LOCAL_MACHINE_ID,
  LOCAL_MACHINE_NAME,
  groupRecentProjects,
  recentProjectLocationKey,
  type RecentProjectGroup,
  type RecentProjectLocation,
} from "../app/projectTabGrouping";

/**
 * Home's project list (one source): one flat list, in one order. Each account
 * project is one row, on every client, with or without a machine connection.
 * This computer's recents add order ("last opened"), pins and the folders to
 * open. A folder that is no account project (kept on one computer, or a lane
 * worktree opened as a project) is a row of the same list, and its subtitle
 * says where it is. Such a folder inside a system temp location (tests and
 * agents leave many) never shows.
 *
 * Pure: the page and its hook feed it state they already hold.
 */

/** A computer as ADE Web knows it, by its account machine key. */
export type HomeWebComputer = {
  /** The web machine row key (`openWebProject` takes it). */
  key: string;
  name: string;
  /** Connected now. */
  live: boolean;
  /** Connected, or awake and one press away. */
  reachable: boolean;
};

export type HomeProjectRow = {
  /** The account project id, or the local group's id. */
  key: string;
  kind: "account" | "local";
  group: RecentProjectGroup;
  /** The row's primary location, with the group's pin. */
  rp: RecentProjectSummary;
  /** `owner/name` of a GitHub project, "Synced privately" for a DAEX-hosted one; null for a local folder. */
  repository: string | null;
  /** The other computer that alone has this local folder; null when it is on this one (its path shows). */
  onlyOn: string | null;
  /** The last open any computer reports (epoch ms), else when the account got the project: the list's order. */
  activeAt: number;
  /** Every copy of an account project, as the copies menu and Location list them. */
  copies: readonly RepositoryCopy[];
  /** The project's icon from any source, kept while its computer is offline. */
  iconDataUrl: string | null;
  /** Explicit storage kind for account projects ("local" | "daex" | "github"). */
  storageKind?: AccountProjectView["storageKind"];
  /** Owning machine key when this is a local-only account project. */
  owningMachineKey?: string | null;
};

export type HomeProjectList = {
  /** Every project this Home lists: pinned first, then the most recently active, then by name. */
  rows: HomeProjectRow[];
  /**
   * What this computer's Home does not list ("From this list", or a removed
   * folder), in the same order. The header shows "N hidden" and can show them again.
   */
  hiddenRows: HomeProjectRow[];
};

export type HomeProjectListInput = {
  /** The account's live projects; null until the list is read (or signed out). */
  projects: readonly AccountProjectView[] | null;
  sources: Omit<RepositoryCopyInputs, "accountCopies">;
  /** Desktop: this computer's recents (local and remote rows). Web: the connected computers' catalogs. */
  recents: readonly RecentProjectSummary[];
  remoteSnapshot: RemoteRuntimeConnectionSnapshot | null;
  webMode: boolean;
  /** Web only: computers by account machine key. */
  webComputers?: ReadonlyMap<string, HomeWebComputer>;
  /** Web only: computers by web machine row key (a catalog row's `targetId`) and by browser environment id. */
  webComputersByKey?: ReadonlyMap<string, HomeWebComputer>;
  /**
   * What this computer's Home does not list, with when each was hidden: account
   * projects ("From this list") by id, and connected computers' folders by location key.
   */
  hidden: ReadonlyMap<string, number>;
  /** Folders on this disk that are another machine's copy (F6). */
  foreignPaths: ReadonlySet<string>;
  /** Icons seen earlier this session, by account project id. */
  rememberedIcons: ReadonlyMap<string, string>;
};

function originsOf(project: AccountProjectView): string[] {
  return [project.repoKey, ...project.aliases]
    .map((key) => cachedGitRemoteIdentity(key.startsWith("repo:") ? key.slice("repo:".length) : key))
    .filter((origin): origin is string => origin != null);
}

function originOfRecent(recent: RecentProjectSummary): string | null {
  return cachedGitRemoteIdentity(recent.gitOriginUrl ?? recent.remote?.gitOriginUrl ?? null);
}

function ms(value: string | null | undefined): number {
  const parsed = Date.parse(value ?? "");
  return Number.isFinite(parsed) ? parsed : 0;
}

function iso(value: number): string {
  return value > 0 ? new Date(value).toISOString() : "";
}

type RecentFacts = {
  recents: RecentProjectSummary[];
  lastOpenedAt: number;
  pinned: boolean;
  iconDataUrl: string | null;
};

function owningMachineKeyOfLocalProject(project: AccountProjectView): string | null {
  if (project.copies.length > 0 && project.copies[0]?.machineKey) {
    return project.copies[0].machineKey;
  }
  if (project.repoKey.startsWith("local:")) {
    const rest = project.repoKey.slice("local:".length);
    const colon = rest.indexOf(":");
    if (colon > 0) return rest.slice(0, colon);
  }
  return null;
}

function locationsOfCopies(
  project: AccountProjectView,
  copies: readonly RepositoryCopy[],
  facts: RecentFacts | undefined,
  input: HomeProjectListInput,
  iconDataUrl: string | null,
): RecentProjectLocation[] {
  const gitOriginUrl = canonicalAccountProjectOrigin(project) ?? undefined;
  const connections = input.sources.connections;
  const openedAt = (rootPath: string): number => {
    const recent = facts?.recents.find((entry) => entry.kind !== "remote" && sameLocalPath(entry.rootPath, rootPath));
    return recent ? ms(recent.lastOpenedAt) : 0;
  };
  return copies.map((copy): RecentProjectLocation => {
    if (copy.isThisMachine) {
      const opened = openedAt(copy.rootPath);
      return {
        summary: {
          rootPath: copy.rootPath,
          displayName: project.displayName ?? project.name,
          lastOpenedAt: iso(opened || (copy.lastSeenAt ?? 0)),
          exists: copy.address != null,
          kind: "local",
          gitOriginUrl,
        },
        recentKey: opened ? copy.rootPath : null,
        machineId: LOCAL_MACHINE_ID,
        machineName: LOCAL_MACHINE_NAME,
        connectionState: null,
        reachable: copy.address != null,
      };
    }
    // The target a row opens: a saved connection by its id; a computer with
    // no saved connection by its account key (the page opens it, connecting
    // first on the web, or opens the repository with no machine).
    let targetId = copy.machineId;
    if (input.webMode) {
      // ADE Web opens a computer by its web machine row: through the account
      // key, else through the browser environment id of the connection.
      targetId = copy.machineKey
        ? `${ACCOUNT_MACHINE_TARGET_PREFIX}${copy.machineKey}`
        : input.webComputersByKey?.get(copy.machineId)?.key ?? copy.machineId;
    }
    const connection = connections.find((entry) => entry.target.id === copy.machineId) ?? null;
    const openable = input.webMode ? webOpenable(copy, input.webComputers) : copy.address != null;
    const state = input.webMode
      ? (openable ? "connected" : "idle")
      : connection?.state ?? "idle";
    return {
      summary: {
        rootPath: copy.rootPath,
        displayName: project.displayName ?? project.name,
        lastOpenedAt: iso(copy.lastSeenAt ?? 0),
        exists: true,
        kind: "remote",
        gitOriginUrl,
        remote: {
          targetId,
          projectId: copy.address?.kind === "remote" ? copy.address.projectId : copy.checkoutId ?? project.id,
          runtimeName: copy.machineName,
          hostname: connection?.target.hostname ?? "",
          gitOriginUrl,
          iconDataUrl,
          ...(connection?.target.transport ? { transport: connection.target.transport } : {}),
        },
      },
      recentKey: null,
      machineId: targetId,
      machineName: copy.machineName,
      connectionState: state,
      reachable: openable,
    };
  });
}

/** The name of a computer this client only knows by its account key. */
function machineNameOfKey(input: HomeProjectListInput, machineKey: string | null): string {
  return (machineKey ? input.sources.machineNames?.[machineKey]?.trim() : null) || "another computer";
}

function noCopyLocation(project: AccountProjectView, iconDataUrl: string | null, input: HomeProjectListInput): RecentProjectLocation {
  const gitOriginUrl = canonicalAccountProjectOrigin(project) ?? undefined;
  const owningMachineKey = project.storageKind === "local" ? owningMachineKeyOfLocalProject(project) : null;
  const machineName = owningMachineKey ? machineNameOfKey(input, owningMachineKey) : "No computer";
  const targetId = owningMachineKey ? `${ACCOUNT_MACHINE_TARGET_PREFIX}${owningMachineKey}` : ACCOUNT_NO_COPY_TARGET_ID;
  return {
    summary: {
      rootPath: "",
      displayName: project.displayName ?? project.name,
      lastOpenedAt: iso(project.addedAt),
      exists: true,
      kind: "remote",
      ...(gitOriginUrl ? { gitOriginUrl } : {}),
      remote: {
        targetId,
        projectId: project.id,
        runtimeName: machineName,
        hostname: "",
        ...(gitOriginUrl ? { gitOriginUrl } : {}),
        iconDataUrl,
      },
    },
    recentKey: null,
    machineId: targetId,
    machineName,
    connectionState: null,
    reachable: false,
  };
}

/** This computer's reachable folder first (the one opened last), then a reachable computer, then the rest. */
function primaryOf(locations: readonly RecentProjectLocation[], copies: readonly RepositoryCopy[]): RecentProjectLocation {
  const isMain = (location: RecentProjectLocation) => copies.some((copy) =>
    copy.isMain && copy.rootPath === location.summary.rootPath
    && (location.summary.kind === "remote") !== copy.isThisMachine);
  const rank = (location: RecentProjectLocation) =>
    (location.reachable ? 0 : 4) + (location.summary.kind === "remote" ? 2 : 0) + (isMain(location) ? 0 : 1);
  return [...locations].sort((left, right) =>
    rank(left) - rank(right)
    || (left.recentKey ? 0 : 1) - (right.recentKey ? 0 : 1)
    || ms(right.summary.lastOpenedAt) - ms(left.summary.lastOpenedAt))[0]!;
}

/** ADE Web: a copy counts as online when its computer is live in this tab, as the sidebar tag and copies menu count it. */
function webOnline(copies: readonly RepositoryCopy[], webComputers: ReadonlyMap<string, HomeWebComputer> | undefined): RepositoryCopy[] {
  return copies.map((copy) => {
    const computer = copy.machineKey ? webComputers?.get(copy.machineKey) : undefined;
    return { ...copy, online: computer ? computer.live : copy.online };
  });
}

/** ADE Web: a copy can be opened when its computer is live or can be dialed now (the page connects first). */
function webOpenable(copy: RepositoryCopy, webComputers: ReadonlyMap<string, HomeWebComputer> | undefined): boolean {
  const computer = copy.machineKey ? webComputers?.get(copy.machineKey) : undefined;
  return computer ? computer.reachable : copy.online;
}

/** Pinned first, then the most recently active, then by name. */
function sortRows(rows: HomeProjectRow[]): HomeProjectRow[] {
  return rows.sort((left, right) =>
    Number(right.group.pinned) - Number(left.group.pinned)
    || right.activeAt - left.activeAt
    || left.group.displayName.localeCompare(right.group.displayName));
}

export function buildHomeProjectList(input: HomeProjectListInput): HomeProjectList {
  const { projects, recents, webMode } = input;
  const localRows = (summaries: RecentProjectSummary[]): HomeProjectRow[] =>
    groupRecentProjects({ recentProjects: summaries, remoteSnapshot: webMode ? null : input.remoteSnapshot }).map(localRow);
  // Rows the page never shows: a missing folder, ADE's own scratch projects,
  // another machine's copy at a path on this disk (F6).
  const usable = recents.filter((recent) => {
    if (recent.kind === "remote") return true;
    if (input.foreignPaths.has(localPathKey(recent.rootPath))) return false;
    return recent.exists && !recent.rootPath.includes("ade-project");
  });

  if (!projects) {
    // No account list (signed out, or not read yet): the recents, as before.
    return { rows: sortRows(localRows(usable.filter((recent) => !isSystemTempPath(recent.rootPath)))), hiddenRows: [] };
  }

  const projectByOrigin = new Map<string, AccountProjectView>();
  for (const project of projects) {
    for (const origin of originsOf(project)) if (!projectByOrigin.has(origin)) projectByOrigin.set(origin, project);
  }
  // The folders that the account lists as copies, by computer and path: a
  // folder whose origin is not known (or that has none) still joins its
  // project's row. A folder with a known origin joins by origin only: it can
  // hold another repository now than the one the account lists at its path.
  const thisMachineKey = input.sources.thisMachine?.machineKey ?? null;
  // This computer's folders compare by its own case rule; another computer's by the path's shape.
  const placeKey = (computer: string, rootPath: string) =>
    `${computer}\u0000${!webMode && computer === thisMachineKey ? localPathKey(rootPath) : normalizePathForComparison(rootPath)}`;
  const projectByPlace = new Map<string, AccountProjectView>();
  for (const project of projects) {
    for (const copy of project.copies) {
      const computer = webMode ? input.webComputers?.get(copy.machineKey)?.key : copy.machineKey;
      const key = computer ? placeKey(computer, copy.rootPath) : null;
      if (key && !projectByPlace.has(key)) projectByPlace.set(key, project);
    }
  }
  const machineKeyByTarget = new Map(input.sources.connections.map((connection) =>
    [connection.target.id, connection.target.pairedMachine?.machineKey ?? null]));
  const projectAtPlaceOf = (recent: RecentProjectSummary): AccountProjectView | undefined => {
    const targetId = recent.remote?.targetId;
    const computer = !targetId ? thisMachineKey
      : webMode ? input.webComputersByKey?.get(targetId)?.key
        : machineKeyByTarget.get(targetId);
    return computer ? projectByPlace.get(placeKey(computer, recent.rootPath)) : undefined;
  };
  const factsById = new Map<string, RecentFacts>();
  const localCandidates: RecentProjectSummary[] = [];
  /** Folders hidden from this list: listed under "N hidden", where they can show again. */
  const hiddenLocal: RecentProjectSummary[] = [];
  for (const recent of usable) {
    const origin = originOfRecent(recent);
    const project = isLinkedWorktree(recent)
      ? undefined
      : (origin ? projectByOrigin.get(origin) : undefined)
        ?? (!origin ? projectAtPlaceOf(recent) : undefined);
    if (!project) {
      // A throwaway folder in a temp location is no project anyone returns to.
      if (isSystemTempPath(recent.rootPath)) continue;
      // On the web only a connected computer's folders show.
      if (webMode) {
        const computer = recent.remote ? input.webComputersByKey?.get(recent.remote.targetId) : undefined;
        if (!computer?.live) continue;
      }
      // Hidden from this list here, and not opened since.
      const hiddenAt = input.hidden.get(recentProjectLocationKey(recent));
      (hiddenAt != null && ms(recent.lastOpenedAt) <= hiddenAt ? hiddenLocal : localCandidates).push(recent);
      continue;
    }
    const facts = factsById.get(project.id) ?? { recents: [], lastOpenedAt: 0, pinned: false, iconDataUrl: null };
    facts.recents.push(recent);
    facts.lastOpenedAt = Math.max(facts.lastOpenedAt, ms(recent.lastOpenedAt));
    facts.pinned ||= Boolean(recent.pinned);
    facts.iconDataUrl ??= recent.remote?.iconDataUrl ?? null;
    factsById.set(project.id, facts);
  }
  // A connected computer's folders that are no account project are rows too,
  // as on the web, opened from here before or not. A folder of an account
  // project joins that project's row through its copies instead.
  if (!webMode) {
    const projectIds = new Set(projects.map((project) => project.id));
    const listed = new Set([...localCandidates, ...hiddenLocal].map(recentProjectLocationKey));
    for (const connection of input.remoteSnapshot?.connections ?? []) {
      if (connection.state !== "connected") continue;
      for (const record of connection.projects ?? []) {
        if (record.exists === false || record.catalogVisibility === "system" || isLinkedWorktree(record)) continue;
        if (isSystemTempPath(record.rootPath)) continue;
        if (record.accountProjectId && projectIds.has(record.accountProjectId)) continue;
        const origin = cachedGitRemoteIdentity(record.gitOriginUrl ?? null);
        if (origin && projectByOrigin.has(origin)) continue;
        const summary: RecentProjectSummary = {
          rootPath: record.rootPath,
          displayName: record.displayName,
          lastOpenedAt: record.lastOpenedAt ? new Date(record.lastOpenedAt).toISOString() : "",
          exists: true,
          kind: "remote",
          gitOriginUrl: record.gitOriginUrl,
          remote: {
            targetId: connection.target.id,
            projectId: record.projectId,
            runtimeName: connection.target.name,
            hostname: connection.target.hostname,
            gitOriginUrl: record.gitOriginUrl,
            iconDataUrl: record.icon?.dataUrl ?? null,
          },
        };
        const key = recentProjectLocationKey(summary);
        if (listed.has(key) || (!origin && projectAtPlaceOf(summary))) continue;
        // Removed from this list here, and not opened since.
        const hiddenAt = input.hidden.get(key);
        listed.add(key);
        (hiddenAt != null && ms(summary.lastOpenedAt) <= hiddenAt ? hiddenLocal : localCandidates).push(summary);
      }
    }
  }

  // The icons and the last opens the connected computers report, by account project.
  const liveIconById = new Map<string, string>();
  const liveOpenById = new Map<string, number>();
  for (const connection of input.sources.connections) {
    for (const row of connection.projects ?? []) {
      const origin = cachedGitRemoteIdentity(row.gitOriginUrl ?? null);
      const id = row.accountProjectId ?? (origin ? projectByOrigin.get(origin)?.id : undefined);
      if (!id) continue;
      const dataUrl = row.icon?.dataUrl;
      if (dataUrl && !liveIconById.has(id)) liveIconById.set(id, dataUrl);
      const openedAt = row.lastOpenedAt ? new Date(row.lastOpenedAt).getTime() : 0;
      if (openedAt > (liveOpenById.get(id) ?? 0)) liveOpenById.set(id, openedAt);
    }
  }

  const rows = localRows(localCandidates);
  const hiddenRows = localRows(hiddenLocal);
  for (const project of projects) {
    // Hidden from this list, unless it was opened again after that.
    const hiddenAt = input.hidden.get(project.id);
    const hidden = hiddenAt != null && (factsById.get(project.id)?.lastOpenedAt ?? 0) <= hiddenAt;
    const tab = repositoryTabFromAccountProject(project);
    const built = buildRepositoryCopies(tab, { ...input.sources, accountCopies: project.copies })
      .filter((copy) => !copy.isAdeCloud);
    const copies = webMode ? webOnline(built, input.webComputers) : built;
    const facts = factsById.get(project.id);
    const iconDataUrl = project.iconSource ? project.iconDataUrl ?? null
      : facts?.iconDataUrl ?? liveIconById.get(project.id) ?? input.rememberedIcons.get(project.id) ?? null;
    const located = locationsOfCopies(project, copies, facts, input, iconDataUrl);
    const locations = located.length > 0 ? located : [noCopyLocation(project, iconDataUrl, input)];
    const primary = primaryOf(locations, copies);
    const openedAt = Math.max(facts?.lastOpenedAt ?? 0, liveOpenById.get(project.id) ?? 0);
    const group: RecentProjectGroup = {
      id: project.id,
      displayName: project.displayName ?? project.name,
      locations,
      primary,
      recentKeys: (facts?.recents ?? []).map(recentProjectLocationKey),
      pinned: facts?.pinned ?? false,
      lastOpenedAt: iso(openedAt),
    };
    (hidden ? hiddenRows : rows).push({
      key: project.id,
      kind: "account",
      group,
      rp: { ...primary.summary, displayName: group.displayName, pinned: group.pinned },
      // A private DAEX project's address is a server path (`p/<id>`), so it reads as words.
      repository: project.storageKind === "local" ? null
        : project.storageKind === "daex" ? "Synced privately"
          : `${project.owner}/${project.name}`,
      onlyOn: project.storageKind === "local" && primary.summary.kind === "remote" ? primary.machineName : null,
      activeAt: openedAt || (project.addedAt ?? 0),
      copies,
      iconDataUrl,
      storageKind: project.storageKind,
      owningMachineKey: project.storageKind === "local" ? owningMachineKeyOfLocalProject(project) : null,
    });
  }
  return { rows: sortRows(rows), hiddenRows: sortRows(hiddenRows) };
}

function localRow(group: RecentProjectGroup): HomeProjectRow {
  const iconDataUrl = group.locations
    .map((location) => location.summary.remote?.iconDataUrl ?? null)
    .find((value): value is string => Boolean(value)) ?? null;
  // A folder with copies on several computers (signed out, by its repository) is not "only on" one.
  const oneComputer = new Set(group.locations.map((location) => location.machineId)).size === 1;
  return {
    key: group.id,
    kind: "local",
    group,
    rp: { ...group.primary.summary, pinned: group.pinned },
    repository: null,
    onlyOn: oneComputer && group.primary.summary.kind === "remote" ? group.primary.machineName : null,
    activeAt: ms(group.lastOpenedAt),
    copies: [],
    iconDataUrl,
  };
}

/**
 * One copy as the remove window addresses it. A copy on a computer this
 * client has no live connection to is offline and is never called.
 */
export function removalCopyOf(copy: RepositoryCopy): RemovalCopy {
  if (copy.isThisMachine) {
    return {
      machine: { machineId: THIS_MACHINE_ID, name: THIS_MACHINE_NAME, targetId: null, isLocal: true, online: copy.address != null },
      rootPath: copy.rootPath,
      bindingKey: copy.rootPath,
      projectId: null,
    };
  }
  const address = copy.address?.kind === "remote" ? copy.address : null;
  // A saved connection is addressed by its target id even while offline; a
  // computer with no saved connection has no target at all.
  const targetId = address?.targetId
    ?? (copy.machineId.startsWith(ACCOUNT_MACHINE_TARGET_PREFIX) ? null : copy.machineId);
  // The checkout id is that machine's own id of the folder, so a connected
  // machine that has not listed the folder yet is still addressed.
  const projectId = address?.projectId ?? copy.checkoutId;
  const online = copy.online && targetId != null && projectId != null;
  return {
    machine: { machineId: copy.machineId, name: copy.machineName, targetId, isLocal: false, online },
    rootPath: copy.rootPath,
    bindingKey: targetId && projectId ? remoteProjectBindingKey(targetId, projectId) : `${copy.machineId}:${copy.rootPath}`,
    projectId,
  };
}

/**
 * The remove window's target for a project's copies (a Home row, a Settings ›
 * Projects row): every copy, each with the machine it goes to. "From this
 * computer" acts on `current` when given, else this computer's copy, else the
 * first reachable one.
 */
export function removeTargetForCopies(args: {
  key: string;
  displayName: string;
  gitOriginUrl: string | null;
  copies: readonly RepositoryCopy[];
  accountProjectId: string | null;
  current?: RepositoryCopy | null;
  onRemoveFromList?: (() => void) | null;
}): { groupId: string; recordScope: string | null; target: RemoveProjectTarget } {
  const copies = args.copies.map(removalCopyOf);
  const wanted = args.current;
  const picked = wanted
    ? copies.find((copy, index) => args.copies[index]!.machineId === wanted.machineId && copy.rootPath === wanted.rootPath) ?? null
    : null;
  const current = (picked?.machine.online ? picked : null)
    ?? copies.find((copy) => copy.machine.isLocal && copy.machine.online)
    ?? copies.find((copy) => copy.machine.online)
    ?? null;
  return {
    groupId: args.key,
    recordScope: projectRecordScope(args.gitOriginUrl),
    target: {
      projectName: args.displayName,
      repoKey: repoKeyForUrl(args.gitOriginUrl),
      current,
      copies,
      accountProjectId: args.accountProjectId,
      onRemoveFromList: args.onRemoveFromList ?? null,
    },
  };
}

/** The remove window's target for a Home row of an account project, "From this list" first. */
export function removeTargetForRow(
  row: HomeProjectRow,
  onRemoveFromList: () => void,
): { groupId: string; recordScope: string | null; target: RemoveProjectTarget } {
  return removeTargetForCopies({
    key: row.key,
    displayName: row.group.displayName,
    gitOriginUrl: row.rp.gitOriginUrl ?? row.rp.remote?.gitOriginUrl ?? null,
    copies: row.copies,
    accountProjectId: row.kind === "account" ? row.key : null,
    onRemoveFromList,
  });
}

/** The scope a Home row's shared name is filed under, or null for a folder with no repository. */
export function homeRowRecordScope(row: Pick<HomeProjectRow, "rp">): string | null {
  return projectRecordScope(row.rp.gitOriginUrl ?? row.rp.remote?.gitOriginUrl ?? null);
}

/**
 * The list with each row named as its project tab is: the account's display
 * name for a repository (the folder's name when it was cleared), else this
 * computer's own name for its folder here, else the row's own name.
 */
export function withHomeDisplayNames(
  list: HomeProjectList,
  names: { byScope: ReadonlyMap<string, string>; byRoot: ReadonlyMap<string, string>; cleared?: ReadonlySet<string> },
): HomeProjectList {
  const cleared = names.cleared ?? new Set<string>();
  if (names.byScope.size === 0 && names.byRoot.size === 0 && cleared.size === 0) return list;
  const named = (row: HomeProjectRow): HomeProjectRow => {
    if (row.kind === "account") return row;
    const scope = homeRowRecordScope(row);
    // A cleared name is final: the folder's, never this computer's own.
    const folder = row.rp.rootPath ? basenameCrossPlatform(row.rp.rootPath) || undefined : undefined;
    const name = (scope ? names.byScope.get(scope) : undefined)
      ?? (scope && cleared.has(scope) ? folder : undefined)
      ?? (row.rp.kind !== "remote" ? names.byRoot.get(row.rp.rootPath) : undefined);
    if (!name || name === row.group.displayName) return row;
    return { ...row, group: { ...row.group, displayName: name }, rp: { ...row.rp, displayName: name } };
  };
  return { rows: list.rows.map(named), hiddenRows: list.hiddenRows.map(named) };
}
