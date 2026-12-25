/**
 * Whether a registered project's folder is on its machine, as that machine's
 * brain says it in `projects.list`. A caller never looks at the folder itself:
 * it can be on another machine, or on a mount that never answers.
 */
export type FolderPresence = {
  /** True: the folder is there. False: it was deleted. Left out when neither is known. */
  exists?: boolean;
  /**
   * The folder's drive is not plugged in, or its disk did not answer in time
   * just now. With `exists: true`, it was there when the disk last answered.
   * Absent from an older brain, which leaves `exists` out for both.
   */
  folderState?: "driveMissing" | "unknown";
};

/** The presence fields of a project row another process sent; nothing for a value this build does not know. */
export function folderPresenceOf(row: { exists?: unknown; folderState?: unknown }): FolderPresence {
  return {
    ...(typeof row.exists === "boolean" ? { exists: row.exists } : {}),
    ...(row.folderState === "driveMissing" || row.folderState === "unknown" ? { folderState: row.folderState } : {}),
  };
}

/** False for a folder that was deleted or whose drive is not plugged in. A slow disk may still hold it. */
export function folderMayBeThere(folder: FolderPresence): boolean {
  return folder.exists !== false && folder.folderState !== "driveMissing";
}

/** `folders` without those that are not there, or all of them when none may be: the caller then hears why it can't open one. */
export function preferFoldersThatMayBeThere<T extends FolderPresence>(folders: readonly T[]): readonly T[] {
  const there = folders.filter(folderMayBeThere);
  return there.length > 0 ? there : folders;
}
