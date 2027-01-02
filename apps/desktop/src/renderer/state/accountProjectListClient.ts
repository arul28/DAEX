/**
 * The client's account project list (L24): the one reader that publishes
 * into `publishAccountProjectList`, so the tab bar, Home and every copies hook
 * read the same list.
 *
 * - The source is this computer's brain (`projects.accountList`), a read of a
 *   JSON file the brain keeps current from the account directory. It makes no
 *   server call. The hosted web client has no brain of its own: there
 *   `project.accountList` reads the account directory (only the changes
 *   after the first read), so its focus reads are spaced further apart.
 * - A copy in localStorage paints the first frame and covers a brain that is
 *   still starting or offline. A signed-out answer clears it. ADE Web keeps
 *   no copy: a browser can be shared.
 * - Reads: once at start, on window focus (at most one in 15 s), when a
 *   caller asks (`refreshAccountProjectList`, after an open or a clone), and
 *   when a brain this window hears says it read a changed list
 *   (`project.onAccountListChanged`, after its heartbeat): a copy added on
 *   another computer joins the open tab with no focus. No poll.
 * - On the desktop that notice can come from the brain of the tab's copy on
 *   another computer, before this computer's brain read the change. A read
 *   that finds nothing new then reads once more after one heartbeat.
 * - Machine names for copies on machines with no saved connection come from
 *   the account's machine list. That is a server call, so it runs only when a
 *   copy names an unknown machine, and at most once in 10 minutes.
 */
import { useEffect } from "react";
import { coerceAccountProjectListResult, type AccountProjectView } from "../../shared/accountProject";
import { isRuntimeUpdateInProgressError } from "../../shared/runtimeErrors";
import { captureError } from "../../shared/sentry/capture";
import { readThisMachineKey } from "./accountProjectListStore";
import { publishProjectIcon } from "../lib/projectIconCache";
import { isExpectedWebChunkNoise } from "../lib/staleChunkReload";
import { isWebClientMode } from "../lib/webClientMode";
import { publishAccountProjectList, type AccountProjectListState } from "./useRepositoryCopies";

export const ACCOUNT_PROJECT_LIST_CACHE_KEY = "ade.accountProjects.cache.v2";
/** Written by older builds and read by none now: deleted at start and with every clear. */
const RETIRED_CACHE_KEYS = ["ade.accountProjects.cache.v1"];
const FOCUS_READ_MIN_MS = 15_000;
/** The web reads the account directory, a server call: at most once a minute on focus. */
const WEB_FOCUS_READ_MIN_MS = 60_000;
const MACHINE_NAMES_MIN_MS = 10 * 60_000;
/** Tries after a first read that failed, then nothing until a focus or a Retry press asks. */
const FIRST_READ_RETRY_MS = [1_500, 4_000, 10_000, 30_000];
const UPDATE_RETRY_MS = 3_000;
/** One failed read can be a blip: views hear about it from the second one. */
const FIRST_READ_FAILURES_SHOWN = 2;
/** One account heartbeat of a brain (60 s) and a margin: by then this computer's brain has read the change too. */
const CHANGE_NOTICE_FOLLOW_UP_MS = 65_000;

type CachedList = {
  v: 2;
  userId: string | null;
  projects: AccountProjectView[];
  retired?: AccountProjectListState["retired"];
  machineNames: Record<string, string>;
};

function readCache(): CachedList | null {
  // A browser can be shared: ADE Web keeps the account's projects in memory only.
  if (isWebClientMode()) return null;
  try {
    const parsed: unknown = JSON.parse(window.localStorage.getItem(ACCOUNT_PROJECT_LIST_CACHE_KEY) ?? "null");
    if (!parsed || typeof parsed !== "object") return null;
    const row = parsed as Record<string, unknown>;
    if (row.v !== 2 || !Array.isArray(row.projects)) return null;
    const list = coerceAccountProjectListResult({ state: "ready", projects: row.projects, retired: row.retired });
    if (list.state !== "ready") return null;
    const names: Record<string, string> = {};
    if (row.machineNames && typeof row.machineNames === "object") {
      for (const [key, value] of Object.entries(row.machineNames as Record<string, unknown>)) {
        if (typeof value === "string" && value.trim()) names[key] = value;
      }
    }
    return { v: 2, userId: typeof row.userId === "string" ? row.userId : null, projects: list.projects, retired: list.retired, machineNames: names };
  } catch {
    return null;
  }
}

function dropRetiredCaches(): void {
  try {
    for (const key of RETIRED_CACHE_KEYS) window.localStorage.removeItem(key);
  } catch {
    // Storage unavailable: nothing is kept there.
  }
}

function writeCache(next: CachedList | null): void {
  if (!next) dropRetiredCaches();
  try {
    // ADE Web keeps no copy; it also drops one an older build left.
    if (next && !isWebClientMode()) window.localStorage.setItem(ACCOUNT_PROJECT_LIST_CACHE_KEY, JSON.stringify(next));
    else window.localStorage.removeItem(ACCOUNT_PROJECT_LIST_CACHE_KEY);
  } catch {
    // Storage full or unavailable: the list still holds in memory.
  }
}

function sameProjects(left: readonly AccountProjectView[], right: readonly AccountProjectView[]): boolean {
  return left.length === right.length && JSON.stringify(left) === JSON.stringify(right);
}

function sameNames(left: Readonly<Record<string, string>>, right: Readonly<Record<string, string>>): boolean {
  const leftKeys = Object.keys(left);
  return leftKeys.length === Object.keys(right).length && leftKeys.every((key) => left[key] === right[key]);
}

let current: AccountProjectListState = { state: "unknown", projects: [] };
let currentUserId: string | null = null;
let starts = 0;
let lastReadAt = 0;
let readInFlight: Promise<void> | null = null;
let lastNamesReadAt = 0;

/**
 * Adds and removes this client made (S13) that the brain may not have read
 * yet: the brain reads the list only after a heartbeat sees the change. Laid
 * over each answer until the answer agrees, or for five minutes.
 */
const PENDING_CHANGE_MS = 5 * 60_000;
const pendingChanges = new Map<string, { project: AccountProjectView | null; at: number }>();

function withPendingChanges(projects: readonly AccountProjectView[]): AccountProjectView[] {
  const now = Date.now();
  let next = [...projects];
  for (const [id, change] of pendingChanges) {
    const old = next.find((project) => project.id === id);
    const listed = Boolean(old);
    if (old && change.project && now - change.at <= PENDING_CHANGE_MS) {
      const saved = change.project;
      const staleIcon = (saved.iconUpdatedAt ?? 0) > (old.iconUpdatedAt ?? 0);
      const staleName = (saved.displayNameUpdatedAt ?? 0) > (old.displayNameUpdatedAt ?? 0);
      if (staleIcon || staleName) {
        next = next.map((row) => row.id !== id ? row : {
          ...row,
          ...(staleIcon ? { iconSource: saved.iconSource, iconUpdatedAt: saved.iconUpdatedAt, iconDataUrl: saved.iconDataUrl } : {}),
          ...(staleName ? { displayName: saved.displayName, displayNameUpdatedAt: saved.displayNameUpdatedAt } : {}),
        });
        continue;
      }
    }
    if (old && change.project && old.repoKey !== change.project.repoKey && !old.aliases.includes(change.project.repoKey)
      && now - change.at <= PENDING_CHANGE_MS) {
      next = next.map((project) => project.id === id ? change.project! : project);
      continue;
    }
    const agrees = change.project ? listed : !listed;
    if (agrees || now - change.at > PENDING_CHANGE_MS) {
      pendingChanges.delete(id);
      continue;
    }
    next = change.project ? [...next, change.project] : next.filter((project) => project.id !== id);
  }
  return next;
}

/**
 * Shows an add or a remove at once, before the brain reads it: the Add
 * project form and the Delete window call this with the account's answer.
 */
export function noteAccountProjectChange(change: { added: AccountProjectView } | { removedId: string }): void {
  const id = "added" in change ? change.added.id : change.removedId;
  const added = "added" in change ? change.added : null;
  pendingChanges.set(id, { project: added, at: Date.now() });
  if (current.state !== "ready") return;
  // Lay the change over the shown list directly. `withPendingChanges` would
  // read the edited list as the brain's agreement and drop the pending
  // change; only a fresh answer from the brain may clear it.
  const projects = added
    ? current.projects.some((row) => row.id === id) ? current.projects.map((row) => row.id === id ? added : row) : [...current.projects, added]
    : current.projects.filter((row) => row.id !== id);
  publish({ ...current, projects });
  writeCache({ v: 2, userId: currentUserId, retired: current.retired, projects, machineNames: { ...(current.machineNames ?? {}) } });
}

function publish(next: AccountProjectListState): void {
  const unchanged = next.state === current.state
    && next.loadFailed === current.loadFailed
    && sameProjects(next.projects, current.projects)
    && (next.retired === current.retired || JSON.stringify(next.retired) === JSON.stringify(current.retired))
    && sameNames(next.machineNames ?? {}, current.machineNames ?? {});
  if (unchanged) return;
  current = next;
  publishAccountProjectList(next);
  if (next.state !== "ready" || isWebClientMode()) return;
  void readThisMachineKey().then((key) => {
    if (!key || current !== next) return;
    for (const row of next.projects) {
      if (!row.iconSource) continue;
      for (const copy of row.copies) {
        if (copy.machineKey === key) publishProjectIcon(copy.rootPath, {
          dataUrl: row.iconDataUrl ?? null, sourcePath: null, mimeType: row.iconDataUrl ? "image/png" : null,
        });
      }
    }
  });
}

async function readMachineNames(projects: readonly AccountProjectView[], known: Readonly<Record<string, string>>): Promise<void> {
  const unknownKeys = new Set<string>();
  for (const project of projects) {
    for (const copy of project.copies) if (!known[copy.machineKey]) unknownKeys.add(copy.machineKey);
  }
  if (unknownKeys.size === 0) return;
  if (Date.now() - lastNamesReadAt < MACHINE_NAMES_MIN_MS) return;
  const listMachines = window.ade?.account?.listMachines;
  if (typeof listMachines !== "function") return;
  lastNamesReadAt = Date.now();
  const result = await listMachines().catch(() => null);
  if (!result || result.state !== "ok") return;
  const names: Record<string, string> = { ...known };
  for (const machine of result.machines) {
    const name = machine.customName?.trim() || machine.name?.trim();
    if (machine.machineKey && name) names[machine.machineKey] = name;
  }
  if (sameNames(names, current.machineNames ?? {})) return;
  if (current.state !== "ready") return;
  publish({ ...current, machineNames: names });
  writeCache({ v: 2, userId: currentUserId, retired: current.retired, projects: [...current.projects], machineNames: names });
}

const accountChangeListeners = new Set<() => void>();
/** The account the last status read named, whether or not its list read worked. */
let seenUserId: string | null = null;

/**
 * Runs when another account signs in on this client, or the account signs
 * out: state kept for the last account (its ADE Cloud launches, its Get
 * started progress) goes. Answers the unsubscribe.
 */
export function onAccountProjectListAccountChange(listener: () => void): () => void {
  accountChangeListeners.add(listener);
  return () => accountChangeListeners.delete(listener);
}

/** The account the list is for, once a read named it; null before that and when signed out. */
export function accountProjectListUserId(): string | null {
  return currentUserId;
}

let accountEpoch = 0;

/** Moves on each time another account signs in here or the account signs out. */
export function accountProjectListEpoch(): number {
  return accountEpoch;
}

function noteAccountChanged(): void {
  accountEpoch += 1;
  for (const listener of accountChangeListeners) listener();
}

/**
 * Drops the list another account left: the one in memory and the copy in
 * localStorage. A browser can be shared, so on the web a new account must
 * never see the last account's projects, not even until its first read ends.
 */
function forgetOtherAccount(userId: string | null): void {
  if (!userId || !currentUserId || currentUserId === userId) return;
  currentUserId = userId;
  firstReadFailures = 0;
  pendingChanges.clear();
  writeCache(null);
  publish({ state: "unknown", projects: [] });
}

let firstReadFailures = 0;
/** The last read was refused because an update restarts the service. */
let readRefusedByUpdate = false;
let firstReadRetryTimer: ReturnType<typeof setTimeout> | null = null;

/**
 * Follows a read while no list was ever loaded. A failure is tried again a
 * few times, and from the second one the state says so (`loadFailed`):
 * "unknown" alone would hold Home's composer for good. An update that
 * restarts the service is no failure: it ends by itself, so the read is tried
 * again until then.
 */
function settleFirstRead(): void {
  if (firstReadRetryTimer) clearTimeout(firstReadRetryTimer);
  firstReadRetryTimer = null;
  if (current.state !== "unknown") {
    firstReadFailures = 0;
    return;
  }
  if (!readRefusedByUpdate) firstReadFailures += 1;
  if (firstReadFailures >= FIRST_READ_FAILURES_SHOWN) publish({ ...current, loadFailed: true });
  const delay = readRefusedByUpdate ? UPDATE_RETRY_MS : FIRST_READ_RETRY_MS[firstReadFailures - 1];
  if (delay == null || starts === 0) return;
  firstReadRetryTimer = setTimeout(() => {
    firstReadRetryTimer = null;
    if (starts > 0 && current.state === "unknown") void refreshAccountProjectList({ force: true });
  }, delay);
}

async function readList(): Promise<void> {
  const accountList = window.ade?.project?.accountList;
  if (typeof accountList !== "function") return;
  lastReadAt = Date.now();
  const status = await window.ade?.account?.status?.().catch(() => null);
  const userId = status?.userId ?? null;
  // Another account than the last one named here, even when that one's list never loaded.
  const previousUserId = seenUserId ?? currentUserId;
  if (userId && previousUserId && userId !== previousUserId) noteAccountChanged();
  if (userId) seenUserId = userId;
  forgetOtherAccount(userId);
  readRefusedByUpdate = false;
  const answer = await accountList().catch((error: unknown) => {
    readRefusedByUpdate = isRuntimeUpdateInProgressError(error);
    if (readRefusedByUpdate) return null;
    // The cached list stays on screen; the next focus reads again.
    if (!isExpectedWebChunkNoise(error)) {
      captureError(error, { fingerprint: ["account-projects", "list-read"], level: "warning", handled: true });
    }
    return null;
  });
  if (!answer) return;
  if (answer.state === "signed_out") {
    const wasSignedIn = currentUserId != null || seenUserId != null;
    currentUserId = null;
    seenUserId = null;
    pendingChanges.clear();
    writeCache(null);
    publish({ state: "signed_out", projects: [] });
    if (wasSignedIn) noteAccountChanged();
    return;
  }
  if (answer.state === "not_loaded") {
    // The brain has not read the list for this account yet: keep the copy
    // this account left, and only that account's copy (dropped above).
    return;
  }
  currentUserId = userId;
  const machineNames = current.machineNames ?? {};
  const projects = withPendingChanges(answer.projects);
  publish({ state: "ready", projects, machineNames, retired: answer.retired });
  writeCache({ v: 2, userId, projects, retired: answer.retired, machineNames: { ...machineNames } });
  await readMachineNames(projects, machineNames);
}

/** Reads the list now, or joins the read in flight. */
export function refreshAccountProjectList(options?: { force?: boolean }): Promise<void> {
  if (readInFlight) return readInFlight;
  const minGap = isWebClientMode() ? WEB_FOCUS_READ_MIN_MS : FOCUS_READ_MIN_MS;
  if (!options?.force && Date.now() - lastReadAt < minGap) return Promise.resolve();
  readInFlight = readList().finally(() => {
    readInFlight = null;
    settleFirstRead();
  });
  return readInFlight;
}

let followUpTimer: ReturnType<typeof setTimeout> | null = null;

/** A brain read a changed list: read it now, and on the desktop once more if nothing changed yet. */
function onChangeNotice(): void {
  if (followUpTimer) clearTimeout(followUpTimer);
  followUpTimer = null;
  const before = current;
  void refreshAccountProjectList({ force: true }).then(() => {
    if (current !== before || isWebClientMode() || starts === 0) return;
    followUpTimer = setTimeout(() => {
      followUpTimer = null;
      if (starts > 0) void refreshAccountProjectList({ force: true });
    }, CHANGE_NOTICE_FOLLOW_UP_MS);
  });
}

function start(): () => void {
  starts += 1;
  if (starts === 1) {
    dropRetiredCaches();
    // ADE Web keeps no copy: drop one an older build left, before any read.
    if (isWebClientMode()) writeCache(null);
    const cached = readCache();
    if (cached && current.state === "unknown") {
      currentUserId = cached.userId;
      publish({ state: "ready", projects: cached.projects, retired: cached.retired, machineNames: cached.machineNames });
    }
  }
  void refreshAccountProjectList({ force: starts === 1 });
  const onFocus = () => void refreshAccountProjectList();
  window.addEventListener("focus", onFocus);
  const offChanged = window.ade?.project?.onAccountListChanged?.(onChangeNotice) ?? null;
  return () => {
    starts -= 1;
    window.removeEventListener("focus", onFocus);
    offChanged?.();
    if (starts === 0) {
      if (followUpTimer) clearTimeout(followUpTimer);
      if (firstReadRetryTimer) clearTimeout(firstReadRetryTimer);
      followUpTimer = null;
      firstReadRetryTimer = null;
    }
  };
}

/** Keeps the account project list current while the caller is mounted (desktop and web). */
export function useAccountProjectListClient(): void {
  useEffect(() => start(), []);
}
