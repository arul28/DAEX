import { createKeyedPendingStore } from "../../../lib/pendingRequestChannel";

/**
 * One-shot "reveal this line when the file's editor next binds its model" queue.
 * Set by the search overlay before opening a content match; consumed by
 * CodeViewer when it attaches the model for that path. Keyed by path via
 * `createKeyedPendingStore`, so no editor-API ref has to thread up through the
 * group tree.
 */
export type PendingFileReveal = {
  line: number;
  column?: number;
};

const reveals = createKeyedPendingStore<PendingFileReveal>();

const revealListeners = new Set<(path: string, workspaceId: string | null, projectScopeKey: string | null) => void>();

function revealStorageKey(
  path: string,
  workspaceId: string | null | undefined,
  projectScopeKey: string | null | undefined = null,
): string {
  const scope = projectScopeKey?.trim();
  const ws = workspaceId?.trim();
  if (scope && ws) return `${scope}::${ws}::${path}`;
  if (scope) return `${scope}::${path}`;
  return ws ? `${ws}::${path}` : path;
}

export function setPendingReveal(
  path: string,
  reveal: PendingFileReveal,
  workspaceId: string | null = null,
  projectScopeKey: string | null = null,
): void {
  const normalizedScope = projectScopeKey?.trim() || null;
  reveals.set(revealStorageKey(path, workspaceId, normalizedScope), reveal);
  for (const listener of revealListeners) listener(path, workspaceId, normalizedScope);
}

/**
 * For an editor already showing the file, where no model bind will come.
 * `workspaceId` and `projectScopeKey` isolate warm-mounted surfaces: two lanes
 * share relative paths, and two GitHub projects can share the default-branch
 * workspace ID, so neither steals the other's reveal.
 */
export function subscribePendingReveals(
  listener: (path: string, workspaceId: string | null, projectScopeKey: string | null) => void,
): () => void {
  revealListeners.add(listener);
  return () => revealListeners.delete(listener);
}

export function takePendingReveal(
  path: string,
  workspaceId?: string | null,
  projectScopeKey?: string | null,
): PendingFileReveal | null {
  const scope = projectScopeKey?.trim() || null;
  const ws = workspaceId?.trim() || null;
  if (scope) {
    const scoped = reveals.take(revealStorageKey(path, ws, scope));
    if (scoped) return scoped;
    if (ws) {
      const projectOnly = reveals.take(revealStorageKey(path, null, scope));
      if (projectOnly) return projectOnly;
    }
  }
  if (ws) {
    const workspaceOnly = reveals.take(revealStorageKey(path, ws, null));
    if (workspaceOnly) return workspaceOnly;
  }
  return reveals.take(path);
}
