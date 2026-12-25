import { useSyncExternalStore } from "react";
import { captureError } from "../../../shared/sentry/capture";
import { arePathsEqual } from "../../lib/pathUtils";
import { findThisComputerProject } from "../../state/thisComputerCatalog";

/** Legacy type retained for callers migrating off copy-to checkboxes. */
export type CopyPlace = { targetId: string | null; name: string };

/** The GitHub origin of a folder on this computer, read from its recents or catalog row; null when it has none. */
export async function localOriginOf(rootPath: string): Promise<string | null> {
  // `undefined`: the row's folder was not read (a project slow to open), so the brain is asked.
  const row = await findThisComputerProject((project) =>
    project.kind !== "remote" && project.gitOriginUrl !== undefined && arePathsEqual(project.rootPath, rootPath),
  ).catch((error: unknown) => {
    captureError(error, { fingerprint: ["local-origin", "projects-read"], level: "warning", handled: true });
    return null;
  });
  return row?.gitOriginUrl ?? null;
}

const listeners = new Set<() => void>();

function emit(): void {
  for (const listener of listeners) listener();
}

let publishAsks = 0;

/**
 * Opens Publish to GitHub for the open project when the user explicitly asks to
 * publish from a surface outside the header. The header owns the dialog.
 */
export function askToPublishToGitHub(): void {
  publishAsks += 1;
  emit();
}

export function usePublishAsks(): number {
  return useSyncExternalStore(
    (listener) => {
      listeners.add(listener);
      return () => listeners.delete(listener);
    },
    () => publishAsks,
  );
}
