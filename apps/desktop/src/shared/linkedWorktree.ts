import type { WorktreeParentRef } from "./types/core";

/**
 * Whether a registered project folder is a Git worktree of another checkout.
 * Such a folder is not a copy of the repository of its own: lists of copies
 * leave it out, and routing takes a real checkout before it.
 */
export type LinkedWorktreeFlags = {
  /** The main checkout, as the folder's own machine reports it. Null: it looked, and the folder is no worktree. */
  worktreeOf?: WorktreeParentRef | null;
  /** The same as a plain flag (`RemoteProjectRecord`, a machines roster row). */
  isWorktree?: boolean;
};

export function isLinkedWorktree(folder: LinkedWorktreeFlags): boolean {
  return folder.isWorktree === true || folder.worktreeOf != null;
}

const LANE_FOLDER = /^(.+?)[\\/]\.(?:ade|daex)[\\/]worktrees[\\/][^\\/]+[\\/]*$/i;

function folderNameOf(rootPath: string): string {
  return rootPath.split(/[\\/]/).filter(Boolean).pop() ?? rootPath;
}

/**
 * The project a lane folder (`<project>/.daex/worktrees/<lane>`, or `.ade`)
 * belongs to, from its path alone. The path can be another machine's, so both
 * separators count on every OS.
 */
export function worktreeParentFromPath(rootPath: string): WorktreeParentRef | null {
  const parent = LANE_FOLDER.exec(rootPath)?.[1];
  if (!parent) return null;
  return { rootPath: parent, displayName: folderNameOf(parent) };
}

/**
 * The main checkout of a folder in a project list another process sent, or null
 * for a folder that is a checkout of its own. The sender's word goes first:
 * `worktreeOf: null` says it looked. Only a sender that does not say (an older
 * brain, or one whose disk did not answer in time) is answered for by the path.
 */
export function worktreeParentOf(record: { rootPath: string; worktreeOf?: unknown }): WorktreeParentRef | null {
  const { worktreeOf } = record;
  if (worktreeOf === null) return null;
  if (typeof worktreeOf === "object" && !Array.isArray(worktreeOf)) {
    const { rootPath, displayName } = worktreeOf as Record<string, unknown>;
    if (typeof rootPath === "string" && rootPath) {
      return { rootPath, displayName: typeof displayName === "string" ? displayName : folderNameOf(rootPath) };
    }
  }
  return worktreeParentFromPath(record.rootPath);
}
