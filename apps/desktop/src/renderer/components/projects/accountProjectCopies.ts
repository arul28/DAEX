import { useSyncExternalStore } from "react";
import { captureError } from "../../../shared/sentry/capture";
import { arePathsEqual } from "../../lib/pathUtils";
import { showToast } from "../app/toast/toastStore";
import { noteAccountProjectChange } from "../../state/accountProjectListClient";
import { addRepoToAccount } from "./useAddToAccount";
import { repoKeyForUrl } from "./projectCopies";
import { startCopyJob } from "./projectCopyJobs";
import { THIS_MACHINE_ID } from "../../../shared/machineIdentity";

/** A computer ticked on Add project to get a copy: `targetId` null is this computer. */
export type CopyPlace = { targetId: string | null; name: string };

/**
 * Puts a project on the account by its GitHub origin and clones it on each of
 * `places`, from GitHub, into that computer's default folder. False when the
 * origin is not a GitHub repository: the account lists GitHub repositories
 * only, and a copy has nothing to clone from.
 */
function copyProjectToPlaces(originUrl: string | null | undefined, places: readonly CopyPlace[]): boolean {
  const repoKey = repoKeyForUrl(originUrl);
  if (!repoKey?.startsWith("github.com/")) return false;
  const url = `https://${repoKey}`;
  const name = repoKey.split("/").pop() ?? repoKey;
  void addRepoToAccount(url).then(({ answer, accountChanged }) => {
    if (answer.ok) {
      if (!accountChanged) noteAccountProjectChange({ added: answer.project });
      return;
    }
    // Signed out, or an older account server: the copies still clone.
    if (answer.code !== "signed_out" && answer.code !== "invalid_repository" && answer.code !== "unavailable") {
      captureError(new Error(`account add: ${answer.code}`), { fingerprint: ["add-project", "copy-account-add", answer.code], level: "warning", handled: true });
    }
  });
  for (const place of places) {
    startCopyJob({
      repoKey,
      url,
      name,
      parentDir: null,
      displayName: name,
      machine: { machineId: place.targetId ?? THIS_MACHINE_ID, name: place.name, targetId: place.targetId },
    });
  }
  return true;
}

function namesOf(places: readonly CopyPlace[]): string {
  // This computer reads "this computer" mid-sentence.
  return places.map((place) => (place.targetId == null ? "this computer" : place.name)).join(", ");
}

/** The GitHub origin of a folder on this computer, read from its recents row; null when it has none. */
export async function localOriginOf(rootPath: string): Promise<string | null> {
  const rows = await window.ade.project.listRecent().catch((error: unknown) => {
    captureError(error, { fingerprint: ["add-project", "copy-origin-read"], level: "warning", handled: true });
    return [];
  });
  return rows.find((row) => row.kind !== "remote" && arePathsEqual(row.rootPath, rootPath))?.gitOriginUrl ?? null;
}

/**
 * After Open folder with other computers ticked: they clone the folder's
 * GitHub repository. With no remote at all, Publish to GitHub opens for it
 * and they clone once it is published; another host's remote says why not.
 */
export function copyOpenedFolderTo(copyTo: readonly CopyPlace[], origin: string | null, openedOn: string, folderPath: string): void {
  if (copyProjectToPlaces(origin, copyTo)) {
    showToast({ tone: "success", title: `Cloning on ${namesOf(copyTo)}` });
    return;
  }
  if (!origin?.trim()) {
    const name = folderPath.replace(/[\\/]+$/, "").split(/[\\/]/).pop() || folderPath;
    holdCopiesUntilPublished({ name, places: copyTo });
    return;
  }
  showToast({ tone: "warning", title: `Opened on ${openedOn} only`, message: "Its repo isn't on GitHub, so it can't be copied." });
}

/** After Publish: the computers that waited clone the new repository. */
export function copyPublishedProjectTo(htmlUrl: string, places: readonly CopyPlace[]): void {
  if (copyProjectToPlaces(htmlUrl, places)) showToast({ tone: "success", title: `Cloning on ${namesOf(places)}` });
}

/**
 * A new project made on one computer with others ticked: their copies wait
 * for it to be on GitHub. The header opens Publish for the new project, and
 * the copies start once it is published (`releaseCopiesAfterPublish`).
 */
type CopiesAwaitingPublish = { name: string; places: readonly CopyPlace[] };

let awaiting: CopiesAwaitingPublish | null = null;
const listeners = new Set<() => void>();

function emit(): void {
  for (const listener of listeners) listener();
}

export function holdCopiesUntilPublished(next: CopiesAwaitingPublish): void {
  awaiting = next;
  emit();
}

/** Takes the waiting copies once (published, or Publish closed): null when none wait. */
export function releaseCopiesAfterPublish(): CopiesAwaitingPublish | null {
  const taken = awaiting;
  if (!taken) return null;
  awaiting = null;
  emit();
  return taken;
}

let publishAsks = 0;

/**
 * Opens Publish to GitHub for the open project, from wherever an action
 * stopped because it isn't on GitHub (a new DAEX Cloud computer clones from
 * GitHub). The header owns the dialog.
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

export function useCopiesAwaitingPublish(): CopiesAwaitingPublish | null {
  return useSyncExternalStore(
    (listener) => {
      listeners.add(listener);
      return () => listeners.delete(listener);
    },
    () => awaiting,
  );
}
