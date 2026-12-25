import type { WorktreeParentRef } from "./types/core";

/**
 * Whether a registered project folder is a Git worktree of another checkout.
 * Such a folder is not a copy of the repository of its own: lists of copies
 * leave it out, and routing takes a real checkout before it.
 */
export type LinkedWorktreeFlags = {
  /** The main checkout, as the folder's own machine reports it. */
  worktreeOf?: WorktreeParentRef | null;
  /** The same as a plain flag (`RemoteProjectRecord`, a machines roster row). */
  isWorktree?: boolean;
};

export function isLinkedWorktree(folder: LinkedWorktreeFlags): boolean {
  return folder.isWorktree === true || folder.worktreeOf != null;
}

const LANE_FOLDER = /^(.+?)[\\/]\.(?:ade|daex)[\\/]worktrees[\\/][^\\/]+[\\/]*$/i;

/**
 * The project a lane folder (`<project>/.daex/worktrees/<lane>`, or `.ade`)
 * belongs to, from its path alone. It answers for a brain that does not say
 * (`worktreeOf` is new) and for one whose disk did not answer in time. The path
 * can be another machine's, so both separators count on every OS.
 */
export function worktreeParentFromPath(rootPath: string): WorktreeParentRef | null {
  const parent = LANE_FOLDER.exec(rootPath)?.[1];
  if (!parent) return null;
  return { rootPath: parent, displayName: parent.split(/[\\/]/).filter(Boolean).pop() ?? parent };
}
