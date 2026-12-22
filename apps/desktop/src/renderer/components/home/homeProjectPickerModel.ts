import { adeCloudBinding } from "../../../shared/adeCloud/binding";
import { BRAND } from "../../../shared/brand";
import { githubRepoOf } from "../../../shared/cloudLaneLaunch";
import type { QuickPromptProjectPick } from "../../../shared/quickPrompt";
import type { OpenProjectBinding, RecentProjectSummary } from "../../../shared/types";
import { arePathsEqual } from "../../lib/pathUtils";
import { ACCOUNT_MACHINE_TARGET_PREFIX, ACCOUNT_NO_COPY_TARGET_ID, localBindingFromRecent, remoteBindingFromRecent } from "../app/projectTabGrouping";
import type { HomeProjectList, HomeProjectRow } from "../projects/homeProjectRows";

/**
 * Pure model for Home's Project Picker dropdown.
 *
 * Reuses `HomeProjectList` (from `useHomeAccountProjects`) and the same
 * `picksFor` contract as `QuickPromptProjectMenu.tsx` so Desktop, Mesh, and
 * Web share one source of truth.
 */

export type HomeExecutionPick = QuickPromptProjectPick & {
  binding: OpenProjectBinding;
  /** An available Web machine may still have to connect before it can answer status. */
  needsConnection?: boolean;
};

type WebMachineLookup = (targetId: string) => { online: boolean; liveTargetId?: string | null };

export type HomePickerProjectItem = {
  kind: "project";
  id: string;
  group: "machines" | "cloud";
  row: HomeProjectRow;
  displayName: string;
  repository: string | null;
  picks: HomeExecutionPick[];
  /** The preferred destination shown alongside this project. */
  place: string | null;
  /** True for this computer, an online remote machine, or DAEX Cloud. */
  online: boolean;
  /** True when the copy lives on this computer directly. */
  isLocal: boolean;
};

export type HomePickerLocalFolderItem = {
  kind: "local-folder";
  id: string;
  rootPath: string;
  displayName: string;
};

export type HomePickerPersonalItem = {
  kind: "personal";
  id: "personal";
};

export type HomePickerNewItem = {
  kind: "new";
  id: "new";
  /** Optional explicit project name; blank means name automatically from the first prompt. */
  name: string;
  /** Whether to publish directly to GitHub on creation. */
  publishToGithub: boolean;
  /** Desktop-only: keep files only on this computer until published. */
  keepLocalOnly: boolean;
  /** Selected GitHub owner when `publishToGithub` is true. */
  owner?: string | null;
  /** Repository visibility when `publishToGithub` is true (always defaults private). */
  visibility?: "private" | "public";
};

export const DEFAULT_HOME_NEW_PROJECT_SELECTION: HomePickerNewItem = {
  kind: "new",
  id: "new",
  name: "",
  publishToGithub: false,
  keepLocalOnly: false,
  owner: null,
  visibility: "private",
};

export type HomePickerSelection =
  | HomePickerProjectItem
  | HomePickerLocalFolderItem
  | HomePickerPersonalItem
  | HomePickerNewItem;

export type HomeProjectPickerGroups = {
  machineItems: HomePickerProjectItem[];
  cloudItems: HomePickerProjectItem[];
  allProjectItems: HomePickerProjectItem[];
};

/** Prefer the row's primary checkout, but keep every addressable copy.
 * Web can dial an account machine by key before it has a live target id. */
export function homeProjectPicksFor(
  row: HomeProjectRow,
  webMode = false,
  webMachine?: WebMachineLookup,
): HomeExecutionPick[] {
  const picks = new Map<string, HomeExecutionPick>();
  const addCopy = (rp: RecentProjectSummary, reachable: boolean) => {
    if (rp.exists === false) return;
    if (rp.kind !== "remote") {
      const binding = localBindingFromRecent(rp);
      picks.set(binding.key, { kind: "local", rootPath: rp.rootPath, binding });
      return;
    }
    if (!rp.remote) return;
    const { targetId, projectId } = rp.remote;
    if (targetId === ACCOUNT_NO_COPY_TARGET_ID || (!webMode && targetId.startsWith(ACCOUNT_MACHINE_TARGET_PREFIX))) return;
    const machine = webMode ? webMachine?.(targetId) : null;
    if (!(machine?.online ?? reachable)) return;
    const binding = remoteBindingFromRecent(machine?.liveTargetId
      ? { ...rp, remote: { ...rp.remote, targetId: machine.liveTargetId } }
      : rp);
    if (binding) {
      picks.set(binding.key, { kind: "remote", targetId, projectId, binding, needsConnection: webMode && !machine?.liveTargetId });
    }
  };
  addCopy(row.rp, row.group.primary.reachable);
  for (const location of row.group.locations) {
    if (location !== row.group.primary) addCopy(location.summary, location.reachable);
  }
  const gitOriginUrl = row.rp.gitOriginUrl ?? row.rp.remote?.gitOriginUrl;
  const isLocalOnlyAccountRow = row.storageKind === "local"
    || !gitOriginUrl
    || gitOriginUrl.startsWith("local:")
    || gitOriginUrl.startsWith("https://local:");
  if (row.kind === "account" && !isLocalOnlyAccountRow) {
    const binding = adeCloudBinding({
      accountProjectId: row.key,
      displayName: row.group.displayName,
      gitOriginUrl,
      iconDataUrl: row.iconDataUrl,
    });
    picks.set(binding.key, { kind: "cloud", binding });
  }
  return [...picks.values()];
}

export function homePickLabel(pick: HomeExecutionPick): string {
  if (pick.kind === "cloud") return BRAND.CLOUD_NAME;
  return pick.binding.kind === "remote" ? pick.binding.runtimeName : "This computer";
}

export function homePickKey(pick: HomeExecutionPick): string {
  // Reconnecting a web machine can change its live binding, but not its account key.
  return pick.kind === "remote" ? JSON.stringify([pick.targetId, pick.projectId]) : pick.binding.key;
}

export function buildHomeProjectPickerGroups(args: {
  list: HomeProjectList;
  webMode: boolean;
  webMachine?: WebMachineLookup;
}): HomeProjectPickerGroups {
  const { list } = args;
  const rows: HomeProjectRow[] = [
    ...list.accountRows,
    ...list.localGroups.flatMap((group) => group.rows),
  ];
  const machineItems: HomePickerProjectItem[] = [];
  const cloudItems: HomePickerProjectItem[] = [];
  const seen = new Set<string>();

  for (const row of rows) {
    const id = `${row.kind}:${row.key}`;
    if (seen.has(id)) continue;
    seen.add(id);

    const picks = homeProjectPicksFor(row, args.webMode, args.webMachine);
    const first = picks[0];
    // Keep saved offline computers discoverable, never offer them as live targets.
    if (!first && (!row.rp.remote || row.rp.remote.targetId === ACCOUNT_NO_COPY_TARGET_ID)) continue;
    const item: HomePickerProjectItem = {
      kind: "project",
      id,
      group: first?.kind === "cloud" ? "cloud" : "machines",
      row,
      displayName: row.group.displayName,
      repository: row.repository,
      picks,
      place: first ? homePickLabel(first) : row.rp.remote?.runtimeName ?? null,
      online: Boolean(first),
      isLocal: first?.kind === "local",
    };

    if (item.group === "machines") machineItems.push(item);
    else cloudItems.push(item);
  }

  return {
    machineItems,
    cloudItems,
    allProjectItems: [...machineItems, ...cloudItems],
  };
}

function itemRecencyMs(item: HomePickerProjectItem): number {
  const raw = item.row.group.lastOpenedAt || item.row.rp.lastOpenedAt || "";
  const parsed = raw ? Date.parse(raw) : Number.NaN;
  return Number.isFinite(parsed) ? parsed : Number.NEGATIVE_INFINITY;
}

/**
 * Default project selection on Home:
 * - Pre-selects `preferredRootPath` (e.g. top imported project from first-run) when present.
 * - Else pre-selects the most recently opened project across all groups (machines + Cloud).
 * - Else returns `null` (NEVER defaults to `No project` / `/bots`).
 */
export function defaultHomePickerSelection(args: {
  allProjectItems: readonly HomePickerProjectItem[];
  preferredRootPath?: string | null;
}): HomePickerProjectItem | null {
  const { allProjectItems, preferredRootPath } = args;
  if (allProjectItems.length === 0) return null;
  if (preferredRootPath) {
    const matched = allProjectItems.find(
      (item) => item.row.rp.kind !== "remote" && arePathsEqual(item.row.rp.rootPath, preferredRootPath),
    );
    if (matched) return matched;
  }
  let best = allProjectItems[0]!;
  let bestTime = itemRecencyMs(best);
  for (let i = 1; i < allProjectItems.length; i += 1) {
    const candidate = allProjectItems[i]!;
    const candidateTime = itemRecencyMs(candidate);
    if (candidateTime > bestTime) {
      best = candidate;
      bestTime = candidateTime;
    }
  }
  return best;
}

/** Desktop's name for a chat with no project: it reads as a choice, not an empty slot. */
export const HOME_PROJECTLESS_CHAT_LABEL = "Projectless chat";

function localRootOf(selection: HomePickerProjectItem): string | null {
  const local = selection.picks.find((candidate) => candidate.kind === "local");
  return local?.kind === "local" ? local.rootPath : null;
}

function githubIdentityOf(selection: HomePickerProjectItem): string | null {
  const origin = selection.row.rp.gitOriginUrl ?? selection.row.rp.remote?.gitOriginUrl ?? null;
  return githubRepoOf(origin)?.identity.toLowerCase() ?? null;
}

/**
 * Whether two picker rows are the same project under a new row: a copy (this
 * computer's folder or another computer's) the account list then took in, or
 * the same GitHub repository. For a pick whose row id changed, never to merge rows.
 */
export function sameProjectRow(a: HomePickerSelection | null, b: HomePickerSelection | null): boolean {
  if (a?.kind !== "project" || b?.kind !== "project") return false;
  const leftRoot = localRootOf(a);
  const rightRoot = localRootOf(b);
  if (leftRoot != null && rightRoot != null && arePathsEqual(leftRoot, rightRoot)) return true;
  const copies = new Set(a.picks.filter((candidate) => candidate.kind !== "cloud").map((candidate) => candidate.binding.key));
  if (b.picks.some((candidate) => candidate.kind !== "cloud" && copies.has(candidate.binding.key))) return true;
  const leftRepo = githubIdentityOf(a);
  return leftRepo != null && leftRepo === githubIdentityOf(b);
}

export function homePickerPlaceholder(_args?: { webMode: boolean; hasOwnComputer: boolean }): string {
  return "Pick a project";
}

export function canShowNoProjectOption(args: { webMode: boolean; hasOnlineWebMachine: boolean }): boolean {
  return !args.webMode || args.hasOnlineWebMachine;
}
