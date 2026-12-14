import { spawn } from "node:child_process";
import { createHash } from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { pathComparisonKey } from "../../desktop/src/main/services/shared/pathCompare";
import { isRecord, type JsonObject } from "./cli";
import { pushFileToWorkCopy, type WorkCopyFileCall } from "./cliRemoteWork";

/* ──────────────────────────────────────────────────────────────────────────
   A PERSON'S OWN APP FOLDER ON ANOTHER MAC — `daex expo preview|apple launch
   --machine <Mac> --project-root <folder>` from a computer with no simulator.

   The folder is often no git repository, so the git work copy cannot carry
   it. Its files are listed and hashed by the cloud iPhone's packer
   (`prepareNomacDeltaSync`: never `.env` files, keys, `node_modules`, a
   repository inside it or a link, and its `.gitignore` holds), and only the
   files that differ from the Mac's copy travel, as one archive in chunks,
   with the names to delete. The Mac keeps the copy in DAEX's own folder
   (desktop/src/main/services/remoteWork/remoteWorkFolders.ts).

   For an Expo preview a follower keeps the copy in step with edits here, so
   Metro there sees each save and Fast Refresh shows it.
   ────────────────────────────────────────────────────────────────────────── */

/** The folder's id on this machine: its real path, case-folded where the disk folds case. Never sent as a path. */
export function remoteFolderId(root: string): string {
  let real = path.resolve(root);
  try {
    real = fs.realpathSync.native(real);
  } catch {
    // A folder that is gone fails in the packer with its own sentence.
  }
  return createHash("sha256").update(pathComparisonKey(real)).digest("hex");
}

export type RemoteFolderSyncResult = {
  folderId: string;
  laneId: string | null;
  /** Where the copy is on the other Mac, to show the person their own folder in its place. */
  remotePath: string | null;
  /** Files sent (new or changed). */
  sent: number;
  deleted: number;
  /** Bytes of the archive sent; 0 when nothing changed. */
  bytes: number;
  ms: number;
  /** A package list or lockfile changed in a copy that had files already, so its packages there need installing again. */
  dependenciesChanged: boolean;
};

/** Files whose change means the app's packages changed. */
const DEPENDENCY_FILES = new Set(["package.json", "package-lock.json", "npm-shrinkwrap.json", "yarn.lock", "pnpm-lock.yaml", "bun.lock", "bun.lockb"]);

/**
 * Brings the other Mac's copy of `root` up to date: what it holds
 * (`folder_state`), the changed files as one archive (a chunked push), then
 * `folder_apply` with the names to delete and the whole new list.
 */
export async function syncFolderToMachine(call: WorkCopyFileCall, root: string): Promise<RemoteFolderSyncResult> {
  const started = Date.now();
  const { prepareNomacDeltaSync } = await import("../../desktop/src/main/services/adeCloud/cloudPhonePack");
  const plan = await prepareNomacDeltaSync(root);
  const folder = { id: remoteFolderId(root), name: path.basename(path.resolve(root)) };
  const state = await call({ op: "folder_state", folder });
  const remote = isRecord(state) && isRecord(state.manifest) ? state.manifest : {};
  const archiveName = isRecord(state) && typeof state.archiveName === "string" ? state.archiveName : null;
  const manifest: Record<string, string> = {};
  const changed: string[] = [];
  for (const entry of plan.entries) {
    const hash = `${entry.kind}:${entry.sha256}`;
    manifest[entry.path] = hash;
    if (remote[entry.path] !== hash) changed.push(entry.path);
  }
  const deletes = Object.keys(remote).filter((name) => !(name in manifest));
  let bytes = 0;
  let archive: string | null = null;
  if (changed.length) {
    if (!archiveName) throw new Error("The other Mac did not say where to put the folder's files.");
    const packed = await plan.packSubset(changed);
    try {
      const pushed = await pushFileToWorkCopy(call, { localPath: packed.file, remotePath: archiveName, folder: { id: folder.id } });
      bytes = pushed.bytes;
      archive = archiveName;
    } finally {
      fs.rmSync(packed.file, { force: true });
    }
  }
  const applied = changed.length || deletes.length
    ? await call({ op: "folder_apply", folder: { id: folder.id }, archive, deletes, manifest })
    : null;
  const laneId = isRecord(applied) && typeof applied.laneId === "string"
    ? applied.laneId
    : isRecord(state) && typeof state.laneId === "string" ? state.laneId : null;
  const remotePath = isRecord(state) && typeof state.path === "string" ? state.path : null;
  const dependenciesChanged = Object.keys(remote).length > 0
    && [...changed, ...deletes].some((name) => DEPENDENCY_FILES.has(name.split("/").pop() ?? ""));
  return { folderId: folder.id, laneId, remotePath, sent: changed.length, deleted: deletes.length, bytes, ms: Date.now() - started, dependenciesChanged };
}

/** One line for stderr after a sync, in plain words. */
export function folderSyncLine(result: RemoteFolderSyncResult, where: string): string {
  if (!result.sent && !result.deleted) return `Your app's folder on ${where} is up to date.`;
  const kb = result.bytes ? ` (${Math.max(1, Math.round(result.bytes / 1024))} KB)` : "";
  const parts = [result.sent ? `${result.sent} file${result.sent === 1 ? "" : "s"} sent${kb}` : null, result.deleted ? `${result.deleted} removed` : null].filter(Boolean);
  return `Sent your app's folder to ${where}: ${parts.join(", ")}, in ${(result.ms / 1000).toFixed(1)} s.`;
}

/** Folders whose files never matter to the app there (the packer skips them too): their churn starts no sync. */
const IGNORED_SEGMENTS = new Set([".git", ".hg", ".svn", "node_modules", ".expo", "DerivedData", "build", ".build", "Pods", ".gradle", ".ade", ".daex"]);

function ignoredChange(filename: string | null): boolean {
  if (!filename) return false;
  return filename.split(/[\\/]/).some((segment) => IGNORED_SEGMENTS.has(segment));
}

/** A follower with no edit for this long stops; the next preview starts a new one. */
export const FOLDER_FOLLOW_IDLE_MS = 2 * 60 * 60_000;
/** Saves are gathered for this long before one sync. */
const FOLLOW_DEBOUNCE_MS = 150;
/** Failed syncs in a row before a follower gives up (the Mac went offline, the copy was removed). */
const FOLLOW_MAX_FAILURES = 5;

function followLockPath(machine: string, folderId: string): string {
  const key = createHash("sha256").update(`${machine.toLowerCase()}\n${folderId}`).digest("hex").slice(0, 24);
  return path.join(os.tmpdir(), `daex-folder-follow-${key}.json`);
}

function processAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return (error as NodeJS.ErrnoException)?.code === "EPERM";
  }
}

/** The pid of a follower already keeping this folder in step with this Mac, or null. */
export function runningFollower(machine: string, root: string): number | null {
  try {
    const held = JSON.parse(fs.readFileSync(followLockPath(machine, remoteFolderId(root)), "utf8")) as { pid?: unknown };
    return typeof held.pid === "number" && held.pid !== process.pid && processAlive(held.pid) ? held.pid : null;
  } catch {
    return null;
  }
}

/**
 * Starts `daex expo follow` in the background for this folder and Mac,
 * unless one runs already. It outlives this command and stops by itself
 * (`FOLDER_FOLLOW_IDLE_MS` with no edit, or the Mac stops answering).
 */
export function startFolderFollower(input: { machine: string; root: string; appPath?: string | null; socketPath?: string | null }): { started: boolean; pid: number | null } {
  const running = runningFollower(input.machine, input.root);
  if (running) return { started: false, pid: running };
  const script = process.argv[1];
  if (!script) return { started: false, pid: null };
  const child = spawn(process.execPath, [
    ...process.execArgv,
    script,
    "expo", "follow",
    "--machine", input.machine,
    "--project-root", path.resolve(input.root),
    ...(input.appPath ? ["--path", input.appPath] : []),
    ...(input.socketPath ? ["--socket", input.socketPath] : []),
  ], { detached: true, stdio: "ignore", windowsHide: true, env: process.env });
  child.on("error", () => undefined);
  child.unref();
  return { started: true, pid: child.pid ?? null };
}

/**
 * Keeps the other Mac's copy of `root` in step with edits here until no edit
 * comes for `FOLDER_FOLLOW_IDLE_MS`, or syncs fail `FOLLOW_MAX_FAILURES`
 * times in a row. One follower per folder and Mac (a lock file in the temp
 * folder); a second one returns at once.
 */
export async function followFolderEdits(call: WorkCopyFileCall, input: {
  machine: string;
  root: string;
  idleMs?: number;
  /** Runs after each sync, before the next one starts. */
  onSync?: (result: RemoteFolderSyncResult) => Promise<void> | void;
}): Promise<{ syncs: number; reason: "idle" | "failing" | "already_running" }> {
  const folderId = remoteFolderId(input.root);
  const lock = followLockPath(input.machine, folderId);
  if (runningFollower(input.machine, input.root)) return { syncs: 0, reason: "already_running" };
  fs.writeFileSync(lock, JSON.stringify({ pid: process.pid, startedAt: new Date().toISOString() }));
  const idleMs = input.idleMs ?? FOLDER_FOLLOW_IDLE_MS;
  let syncs = 0;
  let failures = 0;
  let dirty = false;
  let syncing: Promise<void> | null = null;
  let debounce: ReturnType<typeof setTimeout> | null = null;
  let idle: ReturnType<typeof setTimeout> | null = null;
  let finish!: (reason: "idle" | "failing") => void;
  const done = new Promise<"idle" | "failing">((resolve) => { finish = resolve; });
  const armIdle = () => {
    if (idle) clearTimeout(idle);
    idle = setTimeout(() => finish("idle"), idleMs);
  };
  const runSync = async (): Promise<void> => {
    while (dirty) {
      dirty = false;
      try {
        const result = await syncFolderToMachine(call, input.root);
        syncs += 1;
        failures = 0;
        // A failed follow-up (a package install there) never stops the edits.
        await Promise.resolve(input.onSync?.(result)).catch(() => undefined);
      } catch {
        failures += 1;
        if (failures >= FOLLOW_MAX_FAILURES) {
          finish("failing");
          return;
        }
        dirty = true;
        await new Promise((resolve) => setTimeout(resolve, Math.min(30_000, 1_000 * 2 ** failures)));
      }
    }
  };
  const onChange = (_event: string, filename: string | Buffer | null) => {
    const name = typeof filename === "string" ? filename : filename ? filename.toString("utf8") : null;
    if (ignoredChange(name)) return;
    dirty = true;
    armIdle();
    if (debounce) clearTimeout(debounce);
    debounce = setTimeout(() => {
      if (syncing) return;
      syncing = runSync().finally(() => { syncing = null; });
    }, FOLLOW_DEBOUNCE_MS);
  };
  const watcher = fs.watch(input.root, { recursive: true, persistent: true }, onChange);
  watcher.on("error", () => finish("failing"));
  armIdle();
  try {
    const reason = await done;
    return { syncs, reason };
  } finally {
    watcher.close();
    if (debounce) clearTimeout(debounce);
    if (idle) clearTimeout(idle);
    try {
      const held = JSON.parse(fs.readFileSync(lock, "utf8")) as { pid?: unknown };
      if (held.pid === process.pid) fs.rmSync(lock, { force: true });
    } catch {
      // Gone already.
    }
  }
}

/** The `remoteWork` an Apple call carries for a synced folder. */
export function folderRemoteWork(folderId: string): JsonObject {
  return { folder: { id: folderId } };
}

/** `value` with the other Mac's path of the folder copy shown as the person's own folder here, wherever it appears. */
export function withLocalFolderPath<T>(value: T, remotePath: string | null, localRoot: string): T {
  if (!remotePath) return value;
  const swap = (item: unknown): unknown => {
    if (typeof item === "string") return item.includes(remotePath) ? item.split(remotePath).join(localRoot) : item;
    if (Array.isArray(item)) return item.map(swap);
    if (isRecord(item)) return Object.fromEntries(Object.entries(item).map(([key, entry]) => [key, swap(entry)]));
    return item;
  };
  return swap(value) as T;
}
