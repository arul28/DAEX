/**
 * `--all-machines`: one list command, read from every clone of the repository
 * on this machine and on every online machine of the account, as one table.
 * See docs/features/sync-and-multi-device/cross-machine-agents.md.
 */
import path from "node:path";
import { pickLiveCheckout } from "../../desktop/src/shared/crossMachineHandoff";
import { THIS_MACHINE_NAME } from "../../desktop/src/shared/machineIdentity";
import { samePathOnPlatform } from "../../desktop/src/shared/pathContainment";
import { gitRemoteIdentity, peerGitRemoteIdentity } from "../../desktop/src/main/services/github/githubSshAlias";
import { sameRepositoryHere } from "./services/projects/accountProjectAliases";
import {
  CliUsageError,
  asString,
  executePlan,
  firstArray,
  getGitRemote,
  isRecord,
  limitChatRows,
  resolveRoots,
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
type RepositoryCheckout = { projectId: string; rootPath: string; name: string | null; worktree: boolean };

/**
 * The folders of this repository among one machine's registered projects, the
 * one a call there is routed to first (`pickLiveCheckout`). A machine can hold
 * two clones, and each has its own lanes and chats. The others are only clones
 * that exist and that a person opened, never a Git worktree of one. A clone made
 * before a rename on GitHub has the old address: the account project joins it.
 */
function repositoryCheckouts(
  projects: JsonObject[],
  repository: { identities: ReadonlySet<string>; accountProjectId: string | null },
): RepositoryCheckout[] {
  const matches = projects.flatMap((project) => {
    const projectId = asString(project.projectId);
    const rootPath = asString(project.rootPath);
    if (!projectId || !rootPath) return [];
    const origin = asString(project.gitOriginUrl);
    // A roster row carries the identity itself, a registry row the address.
    const identities = origin ? [gitRemoteIdentity(origin), peerGitRemoteIdentity(origin)] : [asString(project.origin)];
    const accountProjectId = asString(project.accountProjectId);
    const same = (accountProjectId !== null && accountProjectId === repository.accountProjectId)
      || identities.some((theirs) => [...repository.identities].some((ours) => sameRepositoryHere(theirs, ours)));
    if (!same) return [];
    return [{
      projectId,
      rootPath,
      name: asString(project.displayName) ?? asString(project.name),
      lastOpenedAt: typeof project.lastOpenedAt === "number" ? project.lastOpenedAt : 0,
      catalogVisibility: project.catalogVisibility === "system" ? "system" as const : null,
      isMain: project.isMain === true,
      // A registry row names the main checkout, a roster row only says so. An
      // older brain says neither.
      worktree: isRecord(project.worktreeOf) || project.isWorktree === true,
      ...(typeof project.exists === "boolean" ? { exists: project.exists } : {}),
    }];
  });
  const routed = pickLiveCheckout(matches);
  if (!routed) return [];
  return [routed, ...matches.filter((match) =>
    match !== routed && !match.worktree && match.exists !== false && match.catalogVisibility !== "system")];
}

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
  options: GlobalOptions,
): Promise<unknown> {
  const kind = plan.machineList ?? null;
  if (!kind) {
    throw new CliUsageError(
      "--all-machines works with `chat list`, `chat inbox`, `lanes list`, `projects list` and `usage limits`. Use --machine <name> for one machine.",
    );
  }
  const single: GlobalOptions = { ...options, allMachines: false, machine: null };
  const perProject = kind === "chats" || kind === "inbox" || kind === "lanes";
  const [roster, localProjects, cloudKeys] = await withMachineBrain(options, async (client) => await Promise.all([
    client.request("machines.list", { includeProjects: perProject }),
    perProject
      ? client.request("projects.list", {}).catch((error: unknown) => {
        process.stderr.write(`daex: couldn't read this machine's projects (${failureCause(error)}). Another folder of this repository here is not listed.\n`);
        return [];
      })
      : Promise.resolve([]),
    readCloudComputerKeys(client),
  ]));
  const machines = isRecord(roster) && Array.isArray(roster.machines) ? roster.machines.filter(isRecord) : [];
  if (isRecord(roster) && roster.state !== "ok") {
    process.stderr.write(`daex: ${String(roster.message ?? "Other machines are unavailable.")} Showing this machine only.\n`);
  }
  const roots = resolveRoots(options);
  const localOrigin = getGitRemote(roots.projectRoot);
  // A call there is routed by the origin as written (`peerGitRemoteIdentity`);
  // this machine's canonical form (an ssh alias resolved) names it as well.
  const localIdentities = new Set([gitRemoteIdentity(localOrigin), peerGitRemoteIdentity(localOrigin)]
    .filter((identity): identity is string => identity !== null));
  const registeredHere = Array.isArray(localProjects) ? localProjects.filter(isRecord) : [];
  const isThisFolder = (rootPath: unknown): boolean =>
    typeof rootPath === "string" && samePathOnPlatform(rootPath, roots.projectRoot);
  const projectHere = registeredHere.find((project) => isThisFolder(project.rootPath));
  const repository = { identities: localIdentities, accountProjectId: asString(projectHere?.accountProjectId) };
  // The folders of this repository to read on a machine. A project the caller
  // named (`--project`) is that one only.
  const checkoutsOn = (projects: unknown): RepositoryCheckout[] =>
    perProject && !options.machineProject && Array.isArray(projects)
      ? repositoryCheckouts(projects.filter(isRecord), repository)
      : [];
  // The project a row came from, as that machine names it. A projects list is
  // its own project column. Two folders usually share a name, so the second
  // one names its folder too.
  const projectLabel = (checkout: RepositoryCheckout, first: string | null): string =>
    checkout.name && checkout.name !== first ? checkout.name : `${checkout.name ?? path.basename(checkout.rootPath)} (${checkout.rootPath})`;
  // `reach` makes an inbox row's answer command, run in this folder, get to
  // the folder and the machine the chat is in.
  const tag = (rows: JsonObject[], machineName: string, project: string | null, reach: ((command: string) => string) | null = null): JsonObject[] =>
    rows.map((row) => ({
      [MACHINE_ROW_KEY]: machineName,
      [MACHINE_PROJECT_ROW_KEY]: project,
      ...row,
      ...(reach && kind === "inbox" && Array.isArray(row.respond)
        ? { respond: row.respond.map((command) => reach(String(command))) }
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
  const nameHere = !perProject ? null
    : options.machineProject ?? asString(projectHere?.displayName) ?? path.basename(roots.projectRoot);
  const clonesHere = checkoutsOn(registeredHere).filter((checkout) => !checkout.worktree && !isThisFolder(checkout.rootPath));
  const results = await Promise.all([
    Promise.all([
      executePlan(plan, single).then(
        (value) => {
          keepReportExtras(value, localName, true);
          return tag(rowsOfListValue(kind, value), localName, nameHere);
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
        return executePlan(plan, {
          ...single,
          projectRoot: checkout.rootPath,
          workspaceRoot: checkout.rootPath,
          registeredProjectId: checkout.projectId,
        }).then(
          // The project's id, not its path: a Windows path needs quotes that differ by shell.
          (value) => tag(rowsOfListValue(kind, value), localName, label, (command) =>
            command.replace(/^daex /, `daex --project-root ${checkout.projectId} `)),
          (error): JsonObject[] => [{ [MACHINE_ROW_KEY]: localName, [MACHINE_PROJECT_ROW_KEY]: label, unavailable: failureCause(error) }],
        );
      }),
    ]).then((lists) => mergeCheckoutRows(kind, lists)),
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
        const nameThere = !perProject ? null : options.machineProject ?? routed?.name ?? null;
        // One folder there: the call is routed as any other. Several: each is
        // named by its id, so every one is read and none twice.
        const reads: Array<{ label: string | null; projectId: string | null }> = others.length === 0
          ? [{ label: nameThere, projectId: null }]
          : [
            { label: nameThere, projectId: routed!.projectId },
            ...others.map((checkout) => ({ label: projectLabel(checkout, nameThere), projectId: checkout.projectId })),
          ];
        return mergeCheckoutRows(kind, await Promise.all(reads.map(async ({ label, projectId }): Promise<JsonObject[]> => {
          try {
            const value = await executePlan(plan, { ...single, machine: selector, ...(projectId ? { machineProject: projectId } : {}) });
            keepReportExtras(value, name, false);
            // `--machine` gets the key: two computers can share a display name.
            return tag(rowsOfListValue(kind, value), name, label, (command) =>
              `${command} --machine ${JSON.stringify(selector)}${projectId ? ` --machine-project ${projectId}` : ""}`);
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
