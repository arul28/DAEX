import { provedRepositoryKeysHere, sameProvedRepositoryHere, sameRepositoryHere } from "../../../../../ade-cli/src/services/projects/accountProjectAliases";
import fs from "node:fs";
import path from "node:path";

import {
  githubRepoSlugsEqual,
  parseGithubRemoteUrl,
  type GithubRepoSlug,
} from "../../../shared/githubRemote";
import { resolveGithubRemoteRepo } from "../github/githubSshAlias";
import { worktreeParentOf, type LinkedWorktreeFlags } from "../../../shared/linkedWorktree";
import { folderMayBeThere, folderPresenceOf, type FolderPresence } from "../../../shared/projectFolderState";
import type { AccountProjectView } from "../../../shared/accountProject";
import type { CodeHostRef } from "../../../shared/codeHost";
import type {
  ProjectFindForRepoArgs,
  ProjectFindForRepoResult,
  RecentProjectSummary,
  RemoteRuntimeConnectionStatus,
} from "../../../shared/types";

export { provedRepositoryKeysHere };

type OriginCacheEntry = {
  configPath: string;
  mtimeMs: number;
  remoteUrl: string | null;
};

const originCache = new Map<string, OriginCacheEntry>();

function resolveGitDir(rootPath: string): string | null {
  const gitPath = path.join(rootPath, ".git");
  let stat: fs.Stats;
  try {
    stat = fs.statSync(gitPath);
  } catch {
    return null;
  }

  if (stat.isDirectory()) return gitPath;
  if (!stat.isFile()) return null;

  try {
    const content = fs.readFileSync(gitPath, "utf8");
    const match = content.match(/^gitdir:\s*(.+)\s*$/im);
    const rawGitDir = match?.[1]?.trim();
    return rawGitDir ? path.resolve(rootPath, rawGitDir) : null;
  } catch {
    return null;
  }
}

function resolveGitConfigPath(rootPath: string): string | null {
  const gitDir = resolveGitDir(rootPath);
  return gitDir ? path.join(gitDir, "config") : null;
}

export function readOriginRemoteUrlFromGitConfig(configText: string): string | null {
  let inOriginRemote = false;

  for (const rawLine of configText.split(/\r?\n/)) {
    const line = rawLine.trim();
    if (!line || line.startsWith("#") || line.startsWith(";")) continue;

    const section = line.match(/^\[([^\]]+)\]$/);
    if (section) {
      inOriginRemote = /^remote\s+"origin"$/i.test(section[1]?.trim() ?? "");
      continue;
    }

    if (!inOriginRemote) continue;
    const url = line.match(/^url\s*=\s*(.+)$/i);
    if (url) return url[1]?.trim() || null;
  }

  return null;
}

function readOriginRemoteUrl(rootPath: string): string | null {
  const configPath = resolveGitConfigPath(rootPath);
  if (!configPath) return null;

  let stat: fs.Stats;
  try {
    stat = fs.statSync(configPath);
  } catch {
    return null;
  }

  const cached = originCache.get(rootPath);
  if (
    cached
    && cached.configPath === configPath
    && cached.mtimeMs === stat.mtimeMs
  ) {
    return cached.remoteUrl;
  }

  let remoteUrl: string | null = null;
  try {
    remoteUrl = readOriginRemoteUrlFromGitConfig(fs.readFileSync(configPath, "utf8"));
  } catch {
    remoteUrl = null;
  }

  originCache.set(rootPath, { configPath, mtimeMs: stat.mtimeMs, remoteUrl });
  return remoteUrl;
}

/**
 * This computer's recent projects whose folder answered just now, as clone or
 * Git worktree. Asked off this thread and in bounded time: Electron's main
 * thread would wait on a dead mount for good (`ProjectRegistry.readFolderMarks`).
 * `refused`: folders the brain found too slow to open, which are not asked at all.
 */
export async function localRecentsThatAnswer(
  entries: readonly { rootPath: string; displayName: string; lastOpenedAt: string; remote?: unknown }[],
  refused: (rootPath: string) => boolean,
  readFolderMarks: (entries: readonly { rootPath: string }[]) => Promise<readonly (FolderPresence & Pick<LinkedWorktreeFlags, "worktreeOf">)[]>,
): Promise<RecentProjectSummary[]> {
  const asked = entries.filter((entry) => !entry.remote && !refused(entry.rootPath));
  const marks = await readFolderMarks(asked);
  return asked.flatMap(({ rootPath, displayName, lastOpenedAt }, index) => {
    const { exists, folderState, worktreeOf } = marks[index]!;
    if (!exists || folderState) return [];
    return [{ rootPath, displayName, lastOpenedAt, exists, kind: "local" as const, ...(worktreeOf ? { worktreeOf } : {}) }];
  });
}

/**
 * The folder here a GitHub link opens. A renamed repository answers to all its
 * addresses (`sameRepositoryHere`), and its main folder wins: an exact match
 * alone opened a second clone made under the new name. Never a Git worktree,
 * or a folder that is not there. Reads each origin on this thread, so give it
 * only folders that answer (`localRecentsThatAnswer`).
 */
export async function findRecentProjectForRepo(
  recentProjects: RecentProjectSummary[],
  repo: ProjectFindForRepoArgs,
): Promise<ProjectFindForRepoResult> {
  const targetSlug: GithubRepoSlug = {
    owner: repo.repoOwner,
    repo: repo.repoName,
  };

  const candidates: Array<{ project: RecentProjectSummary; remoteUrl: string; slug: GithubRepoSlug | null }> = [];
  for (const project of recentProjects) {
    if (project.remote || project.kind === "remote" || !folderMayBeThere(project) || worktreeParentOf(project) !== null) continue;
    const remoteUrl = readOriginRemoteUrl(project.rootPath);
    if (remoteUrl) candidates.push({ project, remoteUrl, slug: parseGithubRemoteUrl(remoteUrl) });
  }

  const found = await pickRepoFolder(candidates.map(({ project, remoteUrl, slug }) => ({ item: project, isMain: project.isMain, remoteUrl, slug })), targetSlug);
  return found ? { rootPath: found.rootPath, displayName: found.displayName } : null;
}

/**
 * The folder of `target` among `entries`: its main folder, else one at exactly
 * that address, else any. A plain GitHub origin answers from its text. An
 * origin that is not plainly GitHub costs an `ssh -G` alias lookup, so one is
 * looked up only when no plain one matches or when it may be the main folder.
 */
async function pickRepoFolder<T>(
  entries: ReadonlyArray<{ item: T; isMain?: boolean; remoteUrl: string; slug: GithubRepoSlug | null }>,
  target: GithubRepoSlug,
): Promise<T | null> {
  const plain = entries.filter(({ slug }) => isSameGithubRepo(slug, target));
  const found = plain.find(({ isMain }) => isMain) ?? plain.find(({ slug }) => githubRepoSlugsEqual(slug, target)) ?? plain[0];
  const aliased = found?.isMain ? [] : entries.filter(({ slug, isMain }) => !slug && (!found || isMain));
  // Concurrent, so several alias origins cost one lookup's time, not the sum.
  const resolved = await Promise.all(aliased.map(({ remoteUrl }) => resolveGithubRemoteRepo(remoteUrl)));
  const index = resolved.findIndex((slug) => isSameGithubRepo(slug, target));
  return (index >= 0 ? aliased[index] : found)?.item ?? null;
}

/**
 * The account project that had this address before: its DAEX address before a
 * publish, or its GitHub name before a rename. GitHub can give an old name to
 * a new repository, so that one counts only while this computer's own lookups
 * prove it. A DAEX address never goes to another project.
 */
export function accountProjectAtOlderAddress(rows: readonly AccountProjectView[], given: CodeHostRef | null): AccountProjectView | null {
  if (!given) return null;
  return rows.find((row) => row.aliases.includes(given.repoKey)
    && (given.kind === "daex" || sameProvedRepositoryHere(given.repoKey, row.repoKey))) ?? null;
}

/** A copy of a project on another machine of the account, as this app knows it. */
export type RepoProjectCopyOnMachine = {
  targetId: string;
  machineName: string;
  projectId: string;
  rootPath: string;
  displayName: string;
  gitOriginUrl: string | null | undefined;
  isMain?: boolean;
} & FolderPresence & Pick<LinkedWorktreeFlags, "worktreeOf">;

/**
 * Every copy this app knows on the account's other machines: first the
 * connected machines' own project lists (their brains read the origins), then
 * the recents this app kept. Where a folder stands is that machine's word, so
 * a recent its list no longer has was removed there and is no copy. A machine
 * can show as connected before its list arrives (`projectsListed`).
 */
export function projectCopiesOnMachines(
  connections: readonly Pick<RemoteRuntimeConnectionStatus, "state" | "target" | "projects" | "projectsListed">[],
  recentProjects: readonly RecentProjectSummary[],
): RepoProjectCopyOnMachine[] {
  const copies: RepoProjectCopyOnMachine[] = [];
  const folders = new Map<string, Pick<RepoProjectCopyOnMachine, "exists" | "folderState" | "worktreeOf">>();
  const listedTargets = new Set<string>();
  const copyKey = (targetId: string, projectId: string) => JSON.stringify([targetId, projectId]);
  for (const { state, target, projects, projectsListed } of connections) {
    if (state !== "connected") continue;
    if (projectsListed) listedTargets.add(target.id);
    for (const project of projects ?? []) {
      const folder = { ...folderPresenceOf(project), worktreeOf: project.worktreeOf };
      folders.set(copyKey(target.id, project.projectId), folder);
      copies.push({
        targetId: target.id,
        machineName: target.name,
        projectId: project.projectId,
        rootPath: project.rootPath,
        displayName: project.displayName || path.basename(project.rootPath),
        gitOriginUrl: project.gitOriginUrl,
        ...(project.isMain ? { isMain: true } : {}),
        ...folder,
      });
    }
  }
  for (const recent of recentProjects) {
    if (recent.kind !== "remote" || !recent.remote) continue;
    const { targetId, projectId, runtimeName, gitOriginUrl } = recent.remote;
    const folder = folders.get(copyKey(targetId, projectId));
    if (!folder && listedTargets.has(targetId)) continue;
    copies.push({
      targetId,
      machineName: runtimeName,
      projectId,
      rootPath: recent.rootPath,
      displayName: recent.displayName,
      gitOriginUrl: gitOriginUrl ?? recent.gitOriginUrl,
      ...folder,
    });
  }
  return copies;
}

function isSameGithubRepo(left: GithubRepoSlug | null, right: GithubRepoSlug): boolean {
  return left !== null && sameRepositoryHere(`github.com/${left.owner}/${left.repo}`, `github.com/${right.owner}/${right.repo}`);
}

/**
 * The copy of `repo` on another machine, when this computer has none. The
 * origins come from each machine's own project list (or the recents this app
 * kept of it), so no folder here is read. A plain GitHub origin answers first;
 * an SSH alias costs one `ssh -G` lookup per host, all at once. A deleted
 * folder or a Git worktree is no copy, as here (`findRecentProjectForRepo`),
 * and one on a drive that is not plugged in comes after every other.
 */
export async function findProjectCopyOnMachineForRepo(
  copies: readonly RepoProjectCopyOnMachine[],
  repo: ProjectFindForRepoArgs,
): Promise<ProjectFindForRepoResult> {
  const targetSlug: GithubRepoSlug = { owner: repo.repoOwner, repo: repo.repoName };
  const withOrigin = copies
    .map((copy) => ({ copy, origin: typeof copy.gitOriginUrl === "string" ? copy.gitOriginUrl.trim() : "" }))
    .filter(({ copy, origin }) => origin && copy.exists !== false && worktreeParentOf(copy) === null);
  const pickFrom = (mayBeThere: boolean) => pickRepoFolder(
    withOrigin
      .filter(({ copy }) => folderMayBeThere(copy) === mayBeThere)
      .map(({ copy, origin }) => ({ item: copy, isMain: copy.isMain, remoteUrl: origin, slug: parseGithubRemoteUrl(origin) })),
    targetSlug,
  );
  const found = await pickFrom(true) ?? await pickFrom(false);
  return found
    ? {
        rootPath: found.rootPath,
        displayName: found.displayName,
        remote: { targetId: found.targetId, projectId: found.projectId, machineName: found.machineName },
      }
    : null;
}
