import { adeCloudBinding } from "../../../shared/adeCloud/binding";
import { BRAND } from "../../../shared/brand";
import type { QuickPromptProjectPick } from "../../../shared/quickPrompt";
import { arePathsEqual } from "../../lib/pathUtils";
import { ACCOUNT_MACHINE_TARGET_PREFIX, ACCOUNT_NO_COPY_TARGET_ID } from "../app/projectTabGrouping";
import type { HomeProjectList, HomeProjectRow } from "../projects/homeProjectRows";

/**
 * Pure model for Home's Project Picker dropdown.
 *
 * Reuses `HomeProjectList` (from `useHomeAccountProjects`) and the same
 * `picksFor` contract as `QuickPromptProjectMenu.tsx` so Desktop, Mesh, and
 * Web share one source of truth.
 */

export type HomePickerProjectItem = {
  kind: "project";
  id: string;
  group: "machines" | "cloud";
  row: HomeProjectRow;
  displayName: string;
  repository: string | null;
  picks: QuickPromptProjectPick[];
  /** Machine name for remote copies, or DAEX Cloud for cloud-only projects; null for this computer. */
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

export type HomePickerSelection =
  | HomePickerProjectItem
  | HomePickerLocalFolderItem
  | HomePickerPersonalItem;

export type HomeProjectPickerGroups = {
  machineItems: HomePickerProjectItem[];
  cloudItems: HomePickerProjectItem[];
  allProjectItems: HomePickerProjectItem[];
};

/**
 * Picks that open a Home project row, best first: its own local/remote copy,
 * then (for an account project with a git origin) the repository on DAEX Cloud.
 */
export function homeProjectPicksFor(row: HomeProjectRow): QuickPromptProjectPick[] {
  const { rp } = row;
  if (rp.kind !== "remote" || !rp.remote) return [{ kind: "local", rootPath: rp.rootPath }];
  const picks: QuickPromptProjectPick[] = [];
  if (
    !rp.remote.targetId.startsWith(ACCOUNT_MACHINE_TARGET_PREFIX)
    && rp.remote.targetId !== ACCOUNT_NO_COPY_TARGET_ID
  ) {
    picks.push({ kind: "remote", targetId: rp.remote.targetId, projectId: rp.remote.projectId });
  }
  const gitOriginUrl = rp.gitOriginUrl ?? rp.remote.gitOriginUrl ?? null;
  if (row.kind === "account" && gitOriginUrl) {
    picks.push({
      kind: "cloud",
      binding: adeCloudBinding({
        accountProjectId: row.key,
        displayName: row.group.displayName,
        gitOriginUrl,
        iconDataUrl: row.iconDataUrl,
      }),
    });
  }
  return picks;
}

function isReachableMachineRow(row: HomeProjectRow): { isMachine: boolean; isLocal: boolean; place: string | null; online: boolean } {
  const { rp, group } = row;
  if (rp.kind !== "remote" || !rp.remote) {
    return { isMachine: rp.exists !== false, isLocal: true, place: null, online: rp.exists !== false };
  }
  const targetId = rp.remote.targetId;
  if (targetId === ACCOUNT_NO_COPY_TARGET_ID) {
    return { isMachine: false, isLocal: false, place: BRAND.CLOUD_NAME, online: true };
  }
  const primary = group.primary;
  const reachable = primary.reachable;
  if (reachable) {
    return {
      isMachine: true,
      isLocal: false,
      place: rp.remote.runtimeName || null,
      online: true,
    };
  }
  // An account project whose copies are all offline opens on DAEX Cloud when it has a git origin.
  const gitOriginUrl = rp.gitOriginUrl ?? rp.remote.gitOriginUrl ?? null;
  if (row.kind === "account" && gitOriginUrl) {
    return { isMachine: false, isLocal: false, place: BRAND.CLOUD_NAME, online: true };
  }
  // Any other saved remote machine folder without a Cloud repository stays in
  // the machine section (marked offline) instead of being misclassified as Cloud.
  return { isMachine: true, isLocal: false, place: rp.remote.runtimeName || null, online: false };
}

export function buildHomeProjectPickerGroups(args: {
  list: HomeProjectList;
  webMode: boolean;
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

    const picks = homeProjectPicksFor(row);
    const gitOriginUrl = row.rp.gitOriginUrl ?? row.rp.remote?.gitOriginUrl ?? null;
    // Skip local rows that no longer exist on disk and have no cloud fallback.
    if (row.rp.kind !== "remote" && row.rp.exists === false) continue;
    // Skip rows with no way to open (neither local, reachable remote, nor cloud).
    if (picks.length === 0 && !(row.kind === "account" && gitOriginUrl)) continue;

    const classification = isReachableMachineRow(row);
    const item: HomePickerProjectItem = {
      kind: "project",
      id,
      group: classification.isMachine ? "machines" : "cloud",
      row,
      displayName: row.group.displayName,
      repository: row.repository,
      picks,
      place: classification.place,
      online: classification.online,
      isLocal: classification.isLocal,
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

export function homePickerPlaceholder(args: { webMode: boolean; hasOwnComputer: boolean }): string {
  return args.webMode && !args.hasOwnComputer ? "Pick a GitHub repo" : "Pick a project";
}

export function canShowNoProjectOption(args: { webMode: boolean; hasOnlineWebMachine: boolean }): boolean {
  return !args.webMode || args.hasOnlineWebMachine;
}
