/**
 * `--all-machines`: one list command, read from every clone of the repository
 * on this machine and on every online machine of the account, as one table.
 * See docs/features/sync-and-multi-device/cross-machine-agents.md.
 */
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { pickLiveCheckout } from "../../desktop/src/shared/crossMachineHandoff";
import { THIS_MACHINE_NAME } from "../../desktop/src/shared/machineIdentity";
import { worktreeParentOf } from "../../desktop/src/shared/linkedWorktree";
import { folderMayBeThere, folderPresenceOf, type FolderPresence } from "../../desktop/src/shared/projectFolderState";
import { commandFlag } from "../../desktop/src/shared/shell";
import { gitRemoteIdentity, peerGitRemoteIdentity } from "../../desktop/src/main/services/github/githubSshAlias";
import { isPathInside, pathsEqual } from "../../desktop/src/main/services/shared/pathCompare";
import { findSameFolder } from "../../desktop/src/main/services/shared/sameFolder";
import { sameRepositoryHere } from "./services/projects/accountProjectAliases";
import { projectCloneUrl } from "./services/projects/accountProjectSelector";
import { realpathIfExists } from "./services/projects/projectRoots";
import {
  CliUsageError,
  asString,
  executePlan,
  firstArray,
  getGitRemote,
  isRecord,
  limitChatRows,
  resolveRoots,
  warnInheritedProjectRoot,
  type CliPlan,
  type GlobalOptions,
  type JsonObject,
} from "./cli";
import { failureCause, machineListLabel, readCloudComputerKeys, withMachineBrain } from "./cliMachineTargeting";

/** Rows from another machine carry where they came from, for the merged table. */
export const MACHINE_ROW_KEY = "machine";
const MACHINE_PROJECT_ROW_KEY = "machineProject";

export type MachineListKind = "chats" | "inbox" | "projects" | "lanes" | "usageLimits";

function rowsOfListValue(kind: MachineListKind, value: unknown): JsonObject[] {
  if (kind === "chats") return firstArray(value, ["sessions", "chats", "items"]);
  if (kind === "inbox") return firstArray(value, ["items"]);
  if (kind === "usageLimits") return firstArray(value, ["accounts"]);
  if (kind === "projects") return firstArray(value, ["projects", "items"]);
  return firstArray(value, ["lanes", "items", "result"]);
}

/** One folder of the repository on a machine, as a list reads it. */
type RepositoryCheckout = {
  projectId: string;
  rootPath: string;
  name: string | null;
  /** The folder may be there: it is not deleted, nor on a drive that is not plugged in. */
  mayBeThere: boolean;
  folderState?: FolderPresence["folderState"];
};

/** A repository by its addresses (`gitRemoteIdentity`) and the account projects that hold it. */
type ListedRepository = { identities: ReadonlySet<string>; accountProjectIds: ReadonlySet<string> };

/**
 * Whether a folder in one machine's project list may be there, by its brain's
 * word (`FolderPresence`). The folder itself is never looked at here: a mount
 * that never answers would hold this command open. An older brain says nothing
 * of a folder on a drive that is not plugged in, so in a list that says it of
 * others, that folder is not there. A list that says it of none is an even
 * older brain's, whose folders all count as there.
 */
function folderIsThere(projects: readonly JsonObject[]): (project: JsonObject) => boolean {
  const said = (project: JsonObject): boolean => Object.keys(folderPresenceOf(project)).length > 0;
  const says = projects.some(said);
  return (project) => (said(project) ? folderMayBeThere(folderPresenceOf(project)) : !says);
}

/**
 * The folders of this repository among one machine's registered projects, the
 * one a call there is routed to first (`pickLiveCheckout`). A machine can hold
 * two clones, and each has its own lanes and chats. The others are only clones
 * that may be there and that a person opened. A Git worktree of a clone is never one:
 * a machine with nothing else has none, and a call there says so. A clone made
 * before a rename on GitHub has the old address: the account project joins it.
 */
function repositoryCheckouts(
  projects: JsonObject[],
  repository: ListedRepository,
): RepositoryCheckout[] {
  const isThere = folderIsThere(projects);
  const matches = projects.flatMap((project) => {
    const projectId = asString(project.projectId);
    const rootPath = asString(project.rootPath);
    if (!projectId || !PROJECT_ID.test(projectId) || !rootPath) return [];
    // A roster row says it plainly, a registry row names the main checkout.
    const isWorktree = typeof project.isWorktree === "boolean"
      ? project.isWorktree
      : worktreeParentOf({ rootPath, worktreeOf: project.worktreeOf }) !== null;
    if (isWorktree) return [];
    const origin = asString(project.gitOriginUrl);
    // A roster row carries the identity itself, a registry row the address.
    const identities = origin ? [gitRemoteIdentity(origin), peerGitRemoteIdentity(origin)] : [asString(project.origin)];
    const accountProjectId = asString(project.accountProjectId);
    const same = (accountProjectId !== null && repository.accountProjectIds.has(accountProjectId))
      || identities.some((theirs) => [...repository.identities].some((ours) => sameRepositoryHere(theirs, ours)));
    if (!same) return [];
    return [{
      projectId,
      rootPath,
      name: asString(project.displayName) ?? asString(project.name),
      lastOpenedAt: typeof project.lastOpenedAt === "number" ? project.lastOpenedAt : 0,
      catalogVisibility: project.catalogVisibility === "system" ? "system" as const : null,
      isMain: project.isMain === true,
      ...folderPresenceOf(project),
      mayBeThere: isThere(project),
    }];
  });
  const routed = pickLiveCheckout(matches);
  if (!routed) return [];
  return [routed, ...matches.filter((match) =>
    match !== routed && match.mayBeThere && match.catalogVisibility !== "system")];
}

/** This machine's side of an `--all-machines` read: the folder read first, and the repository it is of. */
type LocalSide = {
  /** Null: this machine has no folder of the project the command names, so nothing here is read. */
  folder: { rootPath: string; projectId: string | null } | null;
  repository: ListedRepository;
  /** The command named one folder of each machine (a name or a path), not a repository. */
  oneFolder: boolean;
  /** The command is for a folder here that was deleted or can't be read now, and no other machine knows it by its id or path. */
  notReadHere?: boolean;
  /** Folders the command names that can't be read now: their chats are not in the list, and a row says why. */
  unread?: UnreadFolder[];
};

type UnreadFolder = { projectId: string | null; rootPath: string; name: string | null; folderState: NonNullable<FolderPresence["folderState"]> };

/** `project` as a folder that can't be read now, or nothing for one that can. */
function unreadFolder(project: JsonObject | null | undefined): UnreadFolder[] {
  const rootPath = asString(project?.rootPath);
  const { folderState } = folderPresenceOf(project ?? {});
  if (!project || !rootPath || !folderState) return [];
  return [{ projectId: asString(project.projectId), rootPath, name: asString(project.displayName) ?? asString(project.name), folderState }];
}

function unreadReason({ rootPath, folderState }: UnreadFolder): string {
  return folderState === "driveMissing"
    ? `${rootPath} is on a drive that is not plugged in`
    : `the disk of ${rootPath} is not answering; try again`;
}

/**
 * The registered project at `folder`. One on a disk that is not answering is
 * matched by its path as written: its real path would hold this command open.
 */
function registeredFolder(projects: readonly JsonObject[], folder: string): JsonObject | null {
  const at = (wanted: string): JsonObject | undefined => projects.find((project) => pathsEqual(asString(project.rootPath), wanted));
  // The registry holds real paths, and the shell can stand in a link to one.
  return at(path.resolve(folder)) ?? at(realpathIfExists(folder)) ?? findSameFolder(projects.filter((project) => project.folderState !== "unknown"), (project) => asString(project.rootPath), folder);
}

/** `folder` with the first symbolic link or junction on its way put in, or null when it has none. */
function throughFirstLink(folder: string): string | null {
  const { root } = path.parse(folder);
  const parts = folder.slice(root.length).split(path.sep).filter(Boolean);
  for (let index = 0; index < parts.length; index += 1) {
    const at = path.join(root, ...parts.slice(0, index + 1));
    try {
      return path.resolve(path.dirname(at), fs.readlinkSync(at), ...parts.slice(index + 1));
    } catch {
      // Not a link, or not there: the next part.
    }
  }
  return null;
}

/** Links to follow before a loop of them is given up. */
const MAX_LINKS = 40;

/** The deepest registered project that holds `folder`, by the paths as written. */
function projectHolding(projects: readonly JsonObject[], folder: string): JsonObject | null {
  const rootOf = (project: JsonObject): string => asString(project.rootPath) ?? "";
  return projects
    .filter((project) => rootOf(project) !== "" && isPathInside(folder, rootOf(project)))
    .sort((a, b) => rootOf(b).length - rootOf(a).length)[0] ?? null;
}

/**
 * The registered project that holds `folder`, when its disk can't be read now.
 * By the paths as written, since a look at the folder itself would hold this
 * command open: the registry holds real paths, so links are put in one at a
 * time, and the path is compared before anything past a link is read. The
 * deepest project holds it, so a lane or a subfolder answers as its project.
 */
function unreadProjectAt(projects: readonly JsonObject[], folder: string): JsonObject | null {
  if (!projects.some((project) => unreadFolder(project).length > 0)) return null;
  let wanted: string | null = path.resolve(folder);
  for (let links = 0; wanted !== null && links <= MAX_LINKS; links += 1) {
    const at: string = wanted;
    const holder = projectHolding(projects, at);
    if (holder && unreadFolder(holder).length > 0) return holder;
    wanted = throughFirstLink(at);
  }
  return null;
}

/** The folder the command or this shell names, which needs no look at the shell's own folder; null when neither does. */
function namedRoot(options: GlobalOptions): string | null {
  const root = options.projectRoot ?? process.env.ADE_PROJECT_ROOT?.trim();
  return root ? path.resolve(root) : null;
}

/**
 * `--project-root owner/name` is the folder of that name when a project here
 * holds it. That project's disk answers, by this machine's brain; no other
 * folder is looked at, since the shell's own disk may never answer.
 */
function withSelectorFolder(options: GlobalOptions, registeredHere: readonly JsonObject[]): GlobalOptions {
  const folder = options.selectorFolder;
  if (folder && projectHolding(registeredHere, folder) && !unreadProjectAt(registeredHere, folder) && fs.existsSync(folder)) {
    return { ...options, projectRoot: folder, machineProject: null, accountProject: null };
  }
  if (options.selectorRefusal) throw new CliUsageError(options.selectorRefusal);
  return options;
}

/**
 * Says, as a command on one machine does, that `ADE_PROJECT_ROOT` was used in
 * another project's folder. By the registered paths only: the shell's folder
 * can be on a disk that never answers.
 */
function warnOtherProjectHere(options: GlobalOptions, registeredHere: readonly JsonObject[]): void {
  const inherited = options.projectRoot == null && !options.machineProject?.trim() ? namedRoot(options) : null;
  const here = inherited ? projectHolding(registeredHere, process.cwd()) : null;
  const root = asString(here?.rootPath);
  if (!inherited || !here || !root || pathsEqual(root, inherited)) return;
  const main = worktreeParentOf({ rootPath: root, worktreeOf: here.worktreeOf });
  if (!main || !pathsEqual(main.rootPath, inherited)) warnInheritedProjectRoot({ inherited, here: root });
}

/**
 * The project the usage limits of this machine are asked through. They are the
 * same from every one, so the one opened last stands in for a folder whose disk
 * is not answering, or may not be: a shell's folder that no project here holds.
 */
function usageSide(options: GlobalOptions, registeredHere: JsonObject[]): LocalSide {
  const side = { repository: { identities: new Set<string>(), accountProjectIds: new Set<string>() }, oneFolder: true };
  const root = namedRoot(options);
  const cwd = root ? null : process.cwd();
  const heldHere = cwd ? projectHolding(registeredHere, cwd) : null;
  const isThere = folderIsThere(registeredHere);
  const openedAt = (project: JsonObject): number => (typeof project.lastOpenedAt === "number" ? project.lastOpenedAt : 0);
  const [standIn] = registeredHere
    .filter((project) => isThere(project) && unreadFolder(project).length === 0 && asString(project.rootPath) && asString(project.projectId))
    .sort((a, b) => openedAt(b) - openedAt(a));
  // An unlisted shell folder may sit on a hung drive; if a healthy project can
  // answer usage limits for this machine, pick it before touching `cwd` at all
  // (including `unreadProjectAt` -> `throughFirstLink` -> `fs.readlinkSync`).
  if (!root && !heldHere && standIn) {
    return { ...side, folder: { rootPath: standIn.rootPath as string, projectId: standIn.projectId as string } };
  }
  const unread = unreadProjectAt(registeredHere, root ?? cwd!);
  if (!unread && (root || heldHere)) {
    return { ...side, folder: { rootPath: root ?? resolveRoots(options).projectRoot, projectId: null } };
  }
  if (standIn) return { ...side, folder: { rootPath: standIn.rootPath as string, projectId: standIn.projectId as string } };
  return unread
    ? { ...side, folder: null, unread: unreadFolder(unread) }
    : { ...side, folder: { rootPath: resolveRoots(options).projectRoot, projectId: null } };
}

/**
 * What `--all-machines` reads here. The current folder, unless the command
 * names a project (`--project-root <id|owner/name>`, `--machine-project`): then
 * the folder of that project, and never the current one, which can be another
 * repository.
 */
function localSide(options: GlobalOptions, registeredHere: JsonObject[]): LocalSide {
  // A call there is routed by the origin as written (`peerGitRemoteIdentity`);
  // this machine's canonical form (an ssh alias resolved) names it as well.
  const repositoryOf = (origin: string | null, registered: JsonObject | null | undefined): ListedRepository => {
    const accountProjectId = asString(registered?.accountProjectId);
    return {
      identities: new Set([gitRemoteIdentity(origin), peerGitRemoteIdentity(origin)]
        .filter((identity): identity is string => identity !== null)),
      accountProjectIds: new Set(accountProjectId ? [accountProjectId] : []),
    };
  };
  const ofFolder = (rootPath: string, projectId: string | null): LocalSide => {
    const registered = registeredFolder(registeredHere, rootPath);
    const origin = getGitRemote(rootPath) ?? asString(registered?.gitOriginUrl);
    return { folder: { rootPath, projectId }, repository: repositoryOf(origin, registered), oneFolder: false };
  };
  /** The repository through the clone a call here is routed to, when `folders` has one. */
  const ofRepository = (repository: ListedRepository, folders = registeredHere): LocalSide => {
    const checkouts = repositoryCheckouts(folders, repository);
    // A read starts with the folder's own files: one on a disk that is not answering would hold this command open.
    const readable = checkouts.find((checkout) => !checkout.folderState);
    if (!readable) return { folder: null, repository, oneFolder: false, unread: checkouts.flatMap(unreadFolder) };
    const side = ofFolder(readable.rootPath, readable.projectId);
    return {
      ...side,
      repository: {
        identities: new Set([...repository.identities, ...side.repository.identities]),
        accountProjectIds: new Set([...repository.accountProjectIds, ...side.repository.accountProjectIds]),
      },
    };
  };
  const isThere = folderIsThere(registeredHere);
  const registered = registeredHere.filter((project) => isThere(project) && asString(project.rootPath) && asString(project.projectId));
  /**
   * For a project here whose folder was deleted or can't be read now: the record
   * still says which repository. Only a folder that is there can stand for it.
   */
  const ofRecord = (project: JsonObject): LocalSide => {
    const side = ofRepository(repositoryOf(asString(project.gitOriginUrl), project), registered);
    const others = (side.unread ?? []).filter((folder) => folder.projectId !== project.projectId);
    return { ...side, notReadHere: true, unread: [...unreadFolder(project), ...others] };
  };
  const named = options.machineProject?.trim();
  if (!named) {
    // The same order as `resolveRoots`, which looks at the shell's folder even when another one is named.
    const root = namedRoot(options);
    const unread = unreadProjectAt(registeredHere, root ?? process.cwd());
    return unread ? ofRecord(unread) : ofFolder(root ?? resolveRoots(options).projectRoot, null);
  }
  if (options.accountProject) {
    const { ids, repoKeys } = options.accountProject;
    return ofRepository({ identities: new Set([...repoKeys].map((key) => key.replace(/^repo:/, ""))), accountProjectIds: ids });
  }
  const byId = registered.find((project) => project.projectId === named && unreadFolder(project).length === 0);
  if (byId) return ofFolder(byId.rootPath as string, byId.projectId as string);
  const gone = registeredHere.find((project) => project.projectId === named);
  if (gone) return ofRecord(gone);
  // A bare name is a name: it never means the folder of that name in the current one.
  const isPath = path.isAbsolute(named) || /[\\/]/.test(named) || named === "." || named === "..";
  const byPath = isPath ? unreadProjectAt(registeredHere, named) ?? registeredFolder(registered, named) : null;
  const isNamed = (project: JsonObject): boolean => asString(project.displayName)?.toLowerCase() === named.toLowerCase();
  const byName = registered.filter(isNamed);
  if (!byPath && byName.length > 1) {
    throw new CliUsageError(`"${named}" names ${byName.length} projects on this machine. Pass a project id: ${byName.map((project) => `${String(project.projectId)} (${String(project.rootPath)})`).join(", ")}.`);
  }
  const match = byPath ?? byName[0] ?? (isPath ? registeredFolder(registeredHere, named) : null)
    ?? registeredHere.find((project) => isNamed(project) && project.folderState === "driveMissing");
  const readable = match && isThere(match) && unreadFolder(match).length === 0 ? match : null;
  return {
    folder: readable ? { rootPath: readable.rootPath as string, projectId: readable.projectId as string } : null,
    repository: { identities: new Set(), accountProjectIds: new Set() },
    oneFolder: true,
    unread: unreadFolder(match),
  };
}

/** The shape of a project id. Another machine sends its own, and it goes into a command run here. */
const PROJECT_ID = /^\w[\w.-]{0,127}$/;

/** The chat a row is about, so a chat two folders both list shows once. */
function listRowId(row: JsonObject): string | null {
  return asString(row.sessionId) ?? asString(row.id);
}

/**
 * One machine's rows from its folders, in order: a chat an earlier folder
 * already listed is left out of a later one. Rows of one folder are kept as
 * they are (an inbox can hold two questions of one chat). Lanes all stay: a
 * folder copied with its `.ade` holds its own lane under the same id.
 */
function mergeCheckoutRows(kind: MachineListKind, lists: JsonObject[][]): JsonObject[] {
  if (kind === "lanes") return lists.flat();
  const listed = new Set<string>();
  return lists.flatMap((rows) => {
    const kept = rows.filter((row) => {
      const id = listRowId(row);
      return id === null || !listed.has(id);
    });
    for (const row of kept) {
      const id = listRowId(row);
      if (id !== null) listed.add(id);
    }
    return kept;
  });
}

/**
 * `--all-machines`: run one list command on this machine and on every online
 * machine on the account, and merge the rows into one list with machine and
 * project columns. A machine with two folders of this repository is read once
 * per folder (`repositoryCheckouts`). An offline or failing machine is one row saying so, never a
 * failed command: the point is a picture of everything, and one dark laptop
 * must not blank it.
 */
export async function executePlanOnAllMachines(
  plan: CliPlan & { kind: "execute" },
  typed: GlobalOptions,
): Promise<unknown> {
  const kind = plan.machineList ?? null;
  if (!kind) {
    throw new CliUsageError(
      "--all-machines works with `chat list`, `chat inbox`, `lanes list`, `projects list` and `usage limits`. Use --machine <name> for one machine.",
    );
  }
  const perProject = kind === "chats" || kind === "inbox" || kind === "lanes";
  let projectsUnread: string | null = null;
  const [roster, localProjects, cloudKeys] = await withMachineBrain(typed, async (client) => await Promise.all([
    client.request("machines.list", { includeProjects: perProject }),
    // The machine's own list needs no project. Every other read starts with which folders answer.
    kind !== "projects"
      ? client.request("projects.list", {}).catch((error: unknown) => {
        if (!perProject) return [];
        projectsUnread = failureCause(error);
        process.stderr.write(`daex: couldn't read this machine's projects (${projectsUnread}). Another folder of this repository here is not listed.\n`);
        return [];
      })
      : Promise.resolve([]),
    readCloudComputerKeys(client),
  ]));
  const machines = isRecord(roster) && Array.isArray(roster.machines) ? roster.machines.filter(isRecord) : [];
  if (isRecord(roster) && roster.state !== "ok") {
    process.stderr.write(`daex: ${String(roster.message ?? "Other machines are unavailable.")} Showing this machine only.\n`);
  }
  const registeredHere = Array.isArray(localProjects) ? localProjects.filter(isRecord) : [];
  const options = kind === "projects" ? typed : withSelectorFolder(typed, registeredHere);
  warnOtherProjectHere(options, registeredHere);
  // Accounts and project lists belong to the machine, whichever project is named.
  const here: LocalSide = perProject
    ? localSide(options, registeredHere)
    : kind === "usageLimits"
      ? usageSide(options, registeredHere)
      : { folder: { rootPath: os.homedir(), projectId: null }, repository: { identities: new Set(), accountProjectIds: new Set() }, oneFolder: true };
  const named = perProject ? options.machineProject?.trim() || null : null;
  const projectHere = here.folder ? registeredFolder(registeredHere, here.folder.rootPath) : null;
  // The name as another machine can read it. This machine's own project id
  // means nothing there: a folder here stands for it, by its repository.
  const namedThere = named && here.folder && !here.oneFolder && !options.accountProject ? null : named;
  // Named in full, so no read looks for them from the shell's folder, whose disk may not answer.
  const rootsHere: Partial<GlobalOptions> = !here.folder
    // Every other machine is asked by a project's id or address, so no folder is read here.
    ? { projectRoot: os.homedir(), workspaceRoot: os.homedir() }
    : here.folder.projectId !== null
      ? { projectRoot: here.folder.rootPath, workspaceRoot: here.folder.rootPath, registeredProjectId: here.folder.projectId }
      : {
        projectRoot: here.folder.rootPath,
        workspaceRoot: options.workspaceRoot ?? (process.env.ADE_WORKSPACE_ROOT?.trim() || here.folder.rootPath),
      };
  const single: GlobalOptions = {
    ...options,
    allMachines: false,
    listsOnly: true,
    machine: null,
    machineProject: null,
    ...rootsHere,
  };
  // The folders of this repository to read on a machine. A project the caller
  // named by its folder name or path is that one only.
  const checkoutsOn = (projects: unknown): RepositoryCheckout[] =>
    perProject && !here.oneFolder && Array.isArray(projects)
      ? repositoryCheckouts(projects.filter(isRecord), here.repository)
      : [];
  // The project a row came from, as that machine names it. A projects list is
  // its own project column. Two folders usually share a name, so the second
  // one names its folder too.
  const projectLabel = (checkout: RepositoryCheckout, first: string | null): string =>
    checkout.name && checkout.name !== first ? checkout.name : `${checkout.name ?? path.basename(checkout.rootPath)} (${checkout.rootPath})`;
  // `reach` makes an inbox row's answer command, run in this folder, get to
  // the folder and the machine the chat is in.
  const tag = (rows: JsonObject[], machineName: string, project: string | null, reach: ((command: string) => string | null) | null = null): JsonObject[] =>
    rows.map((row) => ({
      [MACHINE_ROW_KEY]: machineName,
      [MACHINE_PROJECT_ROW_KEY]: project,
      ...row,
      ...(reach && kind === "inbox" && Array.isArray(row.respond)
        ? { respond: row.respond.flatMap((command) => reach(String(command)) ?? []) }
        : {}),
    }));
  // A usage report's provider-wide notes and the asking chat's account ride
  // beside its rows; keep them, naming the machine a note came from.
  const notes: string[] = [];
  let chat: unknown = null;
  const keepReportExtras = (value: unknown, machineName: string, local: boolean): void => {
    if (kind !== "usageLimits" || !isRecord(value)) return;
    if (local && isRecord(value.chat)) chat = value.chat;
    for (const note of Array.isArray(value.notes) ? value.notes : []) {
      if (typeof note === "string" && note.trim()) notes.push(`${machineName}: ${note.trim()}`);
    }
  };
  const localMachine = machines.find((machine) => machine.isThisMachine === true);
  const localKey = asString(localMachine?.machineKey);
  const localName = machineListLabel(asString(localMachine?.name) ?? THIS_MACHINE_NAME, localKey != null && cloudKeys.has(localKey));
  // This machine's row names its project the way every other row does: by the
  // registry's display name.
  const nameHere = !perProject || !here.folder ? null
    : asString(projectHere?.displayName) ?? path.basename(here.folder.rootPath);
  const clonesHere = here.folder ? checkoutsOn(registeredHere).filter((checkout) => checkout.mayBeThere && checkout.projectId !== projectHere?.projectId) : [];
  // An answer runs in the shell's folder. When the command named a folder
  // (`--project-root <path>`), that can be another repository's, and one that
  // can't be read now routes nothing, so the answer names the project too.
  const folderNamed = perProject && (options.projectRoot != null || here.notReadHere === true);
  // The project's id where there is one: a Windows path can need quotes that differ by shell.
  const throughProject = (selector: string) => (command: string): string | null => {
    const project = commandFlag("--project-root", selector);
    return project && command.replace(/^daex /, () => `daex ${project} `);
  };
  // The repository's address, as another machine reads it.
  const addressOfRepository = (): string | null =>
    [...here.repository.identities].flatMap((identity) => projectCloneUrl(`https://${identity}`) ?? [])[0] ?? null;
  const answersHere = here.folder?.projectId
    ?? (folderNamed ? asString(projectHere?.projectId) ?? here.folder?.rootPath ?? null : null);
  // A folder the command names has chats of its own. One among the clones above has its row there.
  const unreadRows = (here.unread ?? [])
    .filter((folder) => !clonesHere.some((checkout) => checkout.projectId === folder.projectId))
    .map((folder): JsonObject => ({
      [MACHINE_ROW_KEY]: localName,
      [MACHINE_PROJECT_ROW_KEY]: folder.name ?? named,
      unavailable: unreadReason(folder),
    }));
  if (!here.folder && !projectsUnread && unreadRows.length === 0) {
    process.stderr.write(`daex: this machine has no folder of ${named}. Showing the other machines.\n`);
  }
  const results = await Promise.all([
    !here.folder ? Promise.resolve<JsonObject[]>(projectsUnread
      ? [{ [MACHINE_ROW_KEY]: localName, [MACHINE_PROJECT_ROW_KEY]: named, unavailable: projectsUnread }]
      : []) : Promise.all([
      executePlan(plan, single).then(
        (value) => {
          keepReportExtras(value, localName, true);
          return tag(rowsOfListValue(kind, value), localName, nameHere, answersHere ? throughProject(answersHere) : null);
        },
        (error): JsonObject[] => [{
          [MACHINE_ROW_KEY]: localName,
          // With another clone's rows beside it, the row says which folder failed.
          ...(clonesHere.length > 0 ? { [MACHINE_PROJECT_ROW_KEY]: nameHere } : {}),
          unavailable: failureCause(error),
        }],
      ),
      // Another clone of this repository here has its own lanes and chats.
      ...clonesHere.map((checkout) => {
        const label = projectLabel(checkout, nameHere);
        const [unread] = unreadFolder(checkout);
        if (unread) {
          return Promise.resolve<JsonObject[]>([{ [MACHINE_ROW_KEY]: localName, [MACHINE_PROJECT_ROW_KEY]: label, unavailable: unreadReason(unread) }]);
        }
        return executePlan(plan, {
          ...single,
          projectRoot: checkout.rootPath,
          workspaceRoot: checkout.rootPath,
          registeredProjectId: checkout.projectId,
        }).then(
          (value) => tag(rowsOfListValue(kind, value), localName, label, throughProject(checkout.projectId)),
          (error): JsonObject[] => [{ [MACHINE_ROW_KEY]: localName, [MACHINE_PROJECT_ROW_KEY]: label, unavailable: failureCause(error) }],
        );
      }),
    ]).then((lists) => mergeCheckoutRows(kind, lists)),
    Promise.resolve(unreadRows),
    ...machines
      .filter((machine) => machine.isThisMachine !== true)
      .map(async (machine): Promise<JsonObject[]> => {
        const key = asString(machine.machineKey);
        const name = machineListLabel(asString(machine.name) ?? key ?? "machine", key != null && cloudKeys.has(key));
        if (machine.online !== true) {
          const lastSeen = asString(machine.lastSeenAt);
          return [{
            [MACHINE_ROW_KEY]: name,
            unavailable: `offline${lastSeen ? ` (last seen ${new Date(lastSeen).toLocaleString()})` : ""}`,
          }];
        }
        const selector = key ?? name;
        const checkouts = checkoutsOn(machine.projects);
        const [routed, ...others] = checkouts;
        // With no folder here, the id is this machine's and means nothing there. A machine that sent no
        // project list is asked by the repository's address; one whose list lacks the repository has none.
        const askedBy = !routed && here.notReadHere && !here.folder
          ? (Array.isArray(machine.projects) ? null : addressOfRepository())
          : namedThere;
        if (!routed && here.notReadHere && !here.folder && !askedBy) {
          return [{ [MACHINE_ROW_KEY]: name, unavailable: `no folder of ${named ?? here.unread?.[0]?.name ?? "this project"} there` }];
        }
        const nameThere = !perProject ? null : routed?.name ?? named;
        // Each folder there is named by its id, so every one is read and none
        // twice, and nothing is asked of the folder here, which can be on a
        // drive that is not plugged in. A machine that lists none gets the
        // name, or with no name the origin of the folder here.
        const reads: Array<{ label: string | null; projectId: string | null }> = [
          { label: nameThere, projectId: routed?.projectId ?? askedBy },
          ...others.map((checkout) => ({ label: projectLabel(checkout, nameThere), projectId: checkout.projectId })),
        ];
        return mergeCheckoutRows(kind, await Promise.all(reads.map(async ({ label, projectId }): Promise<JsonObject[]> => {
          try {
            const value = await executePlan(plan, { ...single, machine: selector, machineProject: projectId });
            keepReportExtras(value, name, false);
            // `--machine` gets the key: two computers can share a display name.
            // A named project stays named: the answer runs in this folder, which can be another repository's.
            const projectThere = named || folderNamed || others.length > 0 ? projectId : null;
            // It answered, but its roster row names no folder: this machine's folder routes the answer too,
            // by its path. Its id is this machine's, and `--machine` would look for it there. A path no
            // command can hold (a quote or a bracket on Windows) gives way to the repository's address.
            const routesHere = !projectThere && (named || folderNamed) ? here.folder?.rootPath ?? null : null;
            const throughHere = routesHere && commandFlag("--project-root", routesHere) ? throughProject(routesHere) : null;
            const needsAddress = routesHere !== null && !throughHere;
            const projectNamed = needsAddress ? addressOfRepository() : projectThere;
            const target = [commandFlag("--machine", selector), ...(projectNamed ? [commandFlag("--machine-project", projectNamed)] : [])];
            return tag(rowsOfListValue(kind, value), name, label, (command) => {
              // Nothing names the repository there: no command is better than one for another project.
              if (needsAddress && !projectNamed) return null;
              const routedCommand = throughHere ? throughHere(command) : command;
              return routedCommand === null || target.includes(null) ? null : [routedCommand, ...target].join(" ");
            });
          } catch (error) {
            return [{
              [MACHINE_ROW_KEY]: name,
              ...(others.length > 0 ? { [MACHINE_PROJECT_ROW_KEY]: label } : {}),
              unavailable: failureCause(error),
            }];
          }
        })));
      }),
  ]);
  const rows = results.flat();
  if (kind === "usageLimits") return { readAt: null, chat, accounts: rows, notes };
  if (kind === "inbox") return { items: rows };
  if (kind === "chats") {
    if (plan.chatListLimit === undefined) return { sessions: rows };
    // A machine that failed to answer is a diagnostic, never a chat slot.
    const sessions = limitChatRows(rows.filter((row) => !row.unavailable), plan.chatListLimit);
    return { sessions: [...sessions, ...rows.filter((row) => row.unavailable)] };
  }
  return kind === "projects" ? { projects: rows } : { lanes: rows };
}

/**
 * A merged list's machine (and, unless `projectColumn: false`, project)
 * columns, ahead of the command's own. A row that only says a machine is
 * offline fills the first content column.
 */
export function withMachineColumns(
  headers: string[],
  records: JsonObject[],
  cells: (record: JsonObject) => unknown[],
  layout: { projectColumn?: boolean } = {},
): { headers: string[]; rows: unknown[][] } {
  const merged = records.some((record) => MACHINE_ROW_KEY in record);
  if (!merged) return { headers, rows: records.map(cells) };
  const projectColumn = layout.projectColumn !== false;
  const lead = projectColumn ? ["machine", "project"] : ["machine"];
  return {
    headers: [...lead, ...headers],
    rows: records.map((record) => {
      const unavailable = asString(record.unavailable);
      const machineCell = record[MACHINE_ROW_KEY];
      const projectCells = projectColumn ? [record[MACHINE_PROJECT_ROW_KEY] ?? (unavailable ? "-" : "")] : [];
      if (unavailable) return [machineCell, ...projectCells, unavailable, ...headers.slice(1).map(() => "")];
      return [machineCell, ...projectCells, ...cells(record)];
    }),
  };
}
