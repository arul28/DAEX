/**
 * This computer's folders as its brain registers them (the catalog). The
 * desktop's recents stop at 24, and hold only folders this app opened; the
 * catalog has every folder, also one that only the CLI or the phone opened.
 * Home, the copies menu, the sidebar, Settings › Location and the Work union
 * read this one store, so a folder one of them counts as this computer's copy
 * is one all of them list. Any surface that resolves this computer's checkouts
 * of a repository reads `withCatalogFolders`, and one that looks for one folder
 * `findThisComputerProject`, never the recents alone.
 * Desktop only: DAEX Web has no brain of its own.
 */
import { useEffect, useMemo, useSyncExternalStore } from "react";
import { captureError } from "../../shared/sentry/capture";
import type { RecentProjectSummary } from "../../shared/types";
import { rememberCatalogOrigins } from "../components/lanes/laneMachines";
import { localPathKey } from "../lib/pathUtils";
import { isWebClientMode } from "../lib/webClientMode";

const NO_FOLDERS: readonly RecentProjectSummary[] = [];
let folders: readonly RecentProjectSummary[] = NO_FOLDERS;
const listeners = new Set<() => void>();
let reading: Promise<readonly RecentProjectSummary[]> | null = null;
/** The change the running read, or the one queued after it, answers for. */
let readingChange: unknown;
let readAgain = false;
/** Counts test resets: a read from before one keeps its answer to itself. */
let epoch = 0;

/** The same folders in the same order: a read that changes nothing keeps the list that shows. */
function sameFolders(a: readonly RecentProjectSummary[], b: readonly RecentProjectSummary[]): boolean {
  return a.length === b.length && a.every((folder, index) => {
    const other = b[index]!;
    return folder.rootPath === other.rootPath
      && folder.displayName === other.displayName
      && folder.lastOpenedAt === other.lastOpenedAt
      && (folder.gitOriginUrl ?? null) === (other.gitOriginUrl ?? null)
      && folder.isMain === other.isMain
      && folder.holdsCto === other.holdsCto
      && folder.folderState === other.folderState
      && folder.worktreeOf?.rootPath === other.worktreeOf?.rootPath;
  });
}

function subscribe(listener: () => void): () => void {
  listeners.add(listener);
  return () => listeners.delete(listener);
}

function snapshot(): readonly RecentProjectSummary[] {
  return folders;
}

/** The local brain as this window last heard of it ("connected:<pid>" or its state); null before the first report. */
let brainIdentity: string | null = null;
/** The brain identity that answered the last catalog read; null when that read got no answer. */
let catalogReadIdentity: string | null = null;
/** The brain identity whose failed read was reported: a heartbeat retries, and one report says it. */
let failureReportedFor: string | null = null;

/**
 * Reads the catalog, and answers the folders after it. One read at a time: a
 * call during a read shares its answer (many surfaces ask on one window focus).
 * `change` names something the answer must be newer than (a forget, a remove, a
 * new recents list, a new brain): a call with a change that a running read
 * started before runs one more read after it, and callers of the same change
 * share that one. A failed or unavailable read keeps the last catalog. Never
 * rejects.
 */
export function readThisComputerCatalog(change?: unknown): Promise<readonly RecentProjectSummary[]> {
  const read = window.ade?.project?.listThisComputer;
  if (typeof read !== "function") return Promise.resolve(folders);
  if (reading) {
    if (change !== undefined && change !== readingChange) {
      readingChange = change;
      readAgain = true;
    }
    return reading;
  }
  readingChange = change;
  const startedIn = epoch;
  const run = async (): Promise<readonly RecentProjectSummary[]> => {
    do {
      readAgain = false;
      catalogReadIdentity = brainIdentity;
      try {
        const next = await read();
        if (startedIn !== epoch) return folders;
        if (!next) {
          // No catalog to read (the brain is not connected, or its read timed
          // out): keep the last one rather than drop the folders past the
          // recents, and let the brain's next heartbeat read it again.
          catalogReadIdentity = null;
        } else if (!sameFolders(folders, next)) {
          folders = next;
          rememberCatalogOrigins(next);
          for (const listener of listeners) listener();
        }
      } catch (error: unknown) {
        // No answer either: the brain's next heartbeat reads again.
        if (startedIn === epoch) catalogReadIdentity = null;
        const failedFor = brainIdentity ?? "unknown";
        if (failureReportedFor !== failedFor) {
          failureReportedFor = failedFor;
          captureError(error, { fingerprint: ["home-projects", "this-computer-folders-read"], level: "warning", handled: true });
        }
      }
    } while (readAgain);
    return folders;
  };
  const mine = run().finally(() => { if (reading === mine) reading = null; });
  reading = mine;
  return mine;
}

/** Forgets the catalog and any running read, so one test's folders do not show in the next. */
export function resetThisComputerCatalogForTest(): void {
  epoch += 1;
  folders = NO_FOLDERS;
  reading = null;
  readingChange = undefined;
  readAgain = false;
  brainIdentity = null;
  catalogReadIdentity = null;
  failureReportedFor = null;
  rememberCatalogOrigins(NO_FOLDERS);
}

let brainWatchers = 0;
let stopBrainWatch: (() => void) | null = null;

/**
 * While something watches, reads the catalog each time a connected local brain
 * answers that the last read did not reach: a surface restored at launch before
 * the brain connected (that read answered nothing), a brain that was too busy to
 * answer in time, or a brain that restarted. The status report also comes as a
 * heartbeat; a heartbeat of a brain that answered reads nothing. One
 * subscription, however many watch.
 */
function watchBrainConnects(): () => void {
  brainWatchers += 1;
  const subscribeStatus = window.ade?.app?.onRuntimeStatusChanged;
  if (brainWatchers === 1 && typeof subscribeStatus === "function") {
    stopBrainWatch = subscribeStatus((status) => {
      brainIdentity = status.connectionState === "connected" ? `connected:${status.pid ?? ""}` : status.connectionState;
      if (status.connectionState === "connected" && catalogReadIdentity !== brainIdentity) void readThisComputerCatalog(brainIdentity);
    });
  }
  return () => {
    brainWatchers -= 1;
    if (brainWatchers > 0) return;
    stopBrainWatch?.();
    stopBrainWatch = null;
  };
}

/**
 * The catalog as last read, kept current with the brain, without a read of its
 * own on mount. Empty when `desktop` is false.
 */
export function useThisComputerCatalog(desktop: boolean): readonly RecentProjectSummary[] {
  const current = useSyncExternalStore(subscribe, snapshot, snapshot);
  useEffect(() => (desktop ? watchBrainConnects() : undefined), [desktop]);
  return desktop ? current : NO_FOLDERS;
}

let focusReaders = 0;
const readOnFocus = () => { void readThisComputerCatalog(); };

/** Reads the catalog on window focus while something wants it: one listener, however many ask. */
function readCatalogOnFocus(): () => void {
  focusReaders += 1;
  if (focusReaders === 1) window.addEventListener("focus", readOnFocus);
  return () => {
    focusReaders -= 1;
    if (focusReaders === 0) window.removeEventListener("focus", readOnFocus);
  };
}

/**
 * The catalog for a surface with no other reader to rely on: read when it
 * turns on and on window focus (a folder the CLI registered meanwhile), and
 * when the brain connects. Empty in the hosted web client.
 */
export function useLiveThisComputerCatalog(active: boolean): readonly RecentProjectSummary[] {
  const on = active && !isWebClientMode();
  const catalog = useThisComputerCatalog(on);
  useEffect(() => {
    if (!on) return undefined;
    void readThisComputerCatalog();
    return readCatalogOnFocus();
  }, [on]);
  return catalog;
}

/** `recents` (null until read) with this computer's other registered folders, live while `active`. */
export function useWithCatalogFolders(
  recents: readonly RecentProjectSummary[] | null,
  active: boolean,
): readonly RecentProjectSummary[] | null {
  const catalog = useLiveThisComputerCatalog(active);
  return useMemo(() => (recents ? withCatalogFolders(recents, catalog) : null), [catalog, recents]);
}

/**
 * The first folder of this computer that `match` accepts, for a one-time
 * answer: the recents, then the catalog as last read, and the brain only when
 * neither has it, since a busy brain can take 10 s. Rejects only when the
 * recents do.
 */
export async function findThisComputerProject(
  match: (project: RecentProjectSummary) => boolean,
): Promise<RecentProjectSummary | null> {
  const known = (await window.ade.project.listRecent()).find(match);
  if (known || isWebClientMode()) return known ?? null;
  return folders.find(match) ?? (await readThisComputerCatalog()).find(match) ?? null;
}

/** A recents row with what only the brain knew of its folder. The row's own facts win; it is the same object when nothing was missing. */
function withCatalogFacts(recent: RecentProjectSummary, folder: RecentProjectSummary): RecentProjectSummary {
  const missing: Partial<RecentProjectSummary> = {
    ...(!recent.gitOriginUrl && folder.gitOriginUrl ? { gitOriginUrl: folder.gitOriginUrl } : {}),
    ...(!recent.worktreeOf && folder.worktreeOf ? { worktreeOf: folder.worktreeOf } : {}),
    ...(!recent.isMain && folder.isMain ? { isMain: true } : {}),
    ...(!recent.holdsCto && folder.holdsCto ? { holdsCto: true } : {}),
    // Not for a folder the recents found deleted: that is the newer answer.
    ...(recent.exists && !recent.folderState && folder.folderState ? { folderState: folder.folderState } : {}),
  };
  return Object.keys(missing).length > 0 ? { ...recent, ...missing } : recent;
}

/**
 * The recents, then each catalog folder the recents do not have (the recents
 * keep order and pins). A recents row with less known about it than the
 * catalog's row for the same folder takes the rest from there.
 */
export function withCatalogFolders(
  recents: readonly RecentProjectSummary[],
  catalog: readonly RecentProjectSummary[],
): readonly RecentProjectSummary[] {
  if (catalog.length === 0) return recents;
  // Two writers can spell one folder in two ways; compare by the shared key.
  const byPath = new Map(catalog.map((folder) => [localPathKey(folder.rootPath), folder]));
  let enriched = false;
  const rows = recents.map((recent) => {
    if (recent.kind === "remote") return recent;
    const key = localPathKey(recent.rootPath);
    const folder = byPath.get(key);
    if (!folder) return recent;
    byPath.delete(key);
    const row = withCatalogFacts(recent, folder);
    if (row !== recent) enriched = true;
    return row;
  });
  if (byPath.size > 0) return [...rows, ...byPath.values()];
  return enriched ? rows : recents;
}
