import { spawn } from "node:child_process";
import { createHash } from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { ownProcessStartId, writerProcessState } from "../../desktop/src/main/services/shared/lockFile";
import { pathComparisonKey } from "../../desktop/src/main/services/shared/pathCompare";
import { defaultAdeHome } from "../../desktop/src/main/services/remoteWork/remoteWorkCopyService";
import {
  createFolderWorkspacePeer,
  restrictFolderWorkspacePeer,
} from "../../desktop/src/main/services/remoteWork/workspaceFolder";
import { createRemoteWorkspacePeer } from "../../desktop/src/main/services/remoteWork/workspaceRelay";
import {
  createWorkspaceSession,
  type WorkspaceSyncResult,
} from "../../desktop/src/main/services/remoteWork/workspaceSession";
import type {
  WorkspaceEntry,
  WorkspacePeer,
} from "../../desktop/src/shared/types/workspaceSync";
import { pathIsWithinRoot } from "../../desktop/src/shared/pathContainment";
import { findProjectRoots, getGitRemote, isRecord, type JsonObject } from "./cli";
import { pushFileToWorkCopy, type WorkCopyFileCall } from "./cliRemoteWork";

/* ──────────────────────────────────────────────────────────────────────────
   A PERSON'S OWN APP FOLDER ON ANOTHER MAC — `daex expo preview|apple launch
   --machine <Mac> --project-root <folder>` from a computer with no simulator.

   The folder is often no git repository, so the git work copy cannot carry
   it. Its files are synced both ways with workspaceSession through
   workspaceRelay in the Mac's managed copy (workspaceFolder.ts), keeping the
   folder route's exclusions (never `.env` files, keys, `node_modules`, a
   repository inside it or a link, and its `.gitignore` holds). An older Mac
   gets the former one-way archive sync only when it explicitly answers with
   a legacy folder_state, with a notice. The Mac keeps the copy in DAEX's own
   folder (desktop/src/main/services/remoteWork/remoteWorkFolders.ts).

   For an Expo preview a follower keeps the copy in step with edits here, so
   Metro there sees each save and Fast Refresh shows it.
   ────────────────────────────────────────────────────────────────────────── */

/** `target`'s real path, or its plain resolved path when it is missing. */
export function realPathOf(target: string): string {
  try {
    return fs.realpathSync.native(path.resolve(target));
  } catch {
    return path.resolve(target);
  }
}

/*
 * The shell's own project and lane, read when the CLI starts: a command that
 * names an app folder runs with that folder as its workspace
 * (`ADE_WORKSPACE_ROOT` is swapped for the run), and a folder must never
 * vouch for itself as the shell's lane.
 */
const SHELL_PROJECT_ROOT = process.env.ADE_PROJECT_ROOT?.trim() || null;
const SHELL_LANE_ROOT = process.env.ADE_WORKSPACE_ROOT?.trim() || null;

/** The project this shell runs in: the chat's (`ADE_PROJECT_ROOT`), else the one found above the working folder. */
export function shellProjectRoot(): string {
  return SHELL_PROJECT_ROOT || findProjectRoots(process.cwd()).projectRoot;
}

/** The shell's own lane worktree (`ADE_WORKSPACE_ROOT` as the CLI started), or null. */
export function shellLaneRoot(): string | null {
  return SHELL_LANE_ROOT;
}

/** A folder outside this shell's project (the person's own app folder), read by its real path. */
export function isOutsideShellProject(value: string): boolean {
  return !pathIsWithinRoot(realPathOf(shellProjectRoot()), realPathOf(value));
}

/**
 * A named app folder that is not inside a git checkout of this shell's
 * project with an origin (its lane, its primary checkout): another Mac can
 * build only from a folder copy of it. Inside such a checkout the git work
 * copy carries it, as before.
 */
export function namesFolderForCopy(value: string): boolean {
  return isOutsideShellProject(value) || !getGitRemote(shellProjectRoot());
}

/** The temp folders a stray throwaway run fills: this user's (`TMPDIR`) and the shared ones on macOS and Linux. */
function tempRoots(): string[] {
  return [os.tmpdir(), ...(process.platform === "win32" ? [] : ["/tmp", "/var/tmp"])];
}

/** A folder far too broad to send: a drive root, the home folder or above it, a temp folder or above it. */
export function isTooBroadToSend(root: string): boolean {
  const real = realPathOf(root);
  return real === path.parse(real).root
    || [os.homedir(), ...tempRoots()].some((broad) => pathIsWithinRoot(real, realPathOf(broad)));
}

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
  /** Fingerprint of the folder's package lists and lockfiles. */
  dependencies: string;
  /** The copy there had files already and its last install used other package lists: install them again there. */
  dependenciesStale: boolean;
  /** True when the other computer runs an older DAEX and the folder was sent one way only. */
  oneWay?: boolean;
};

/** A folder copy identity generated by handleFolderWorkspace on the destination. */
const FOLDER_COPY_TOKEN = /^[0-9a-f]{64}$/;

type FolderWorkspaceOpen = {
  workspaceSync: 1;
  kind: "folder";
  fresh: boolean;
  token: string;
  laneId: string | null;
  path: string | null;
  installedDeps: string | null;
  hasFiles: boolean;
};

/** Wait: never trust a path in a peer reply; only its validated copy token names source-side state. */
function folderWorkspaceStateDir(root: string, folderId: string, token: string): string {
  if (!FOLDER_COPY_TOKEN.test(token)) {
    throw new Error("The other computer did not identify its folder copy. Update DAEX on both computers.");
  }
  const stateDir = path.resolve(path.join(defaultAdeHome(), "remote-work", "folder-sources", token));
  if (pathIsWithinRoot(realPathOf(root), stateDir)) {
    throw new Error("DAEX's folder sync state would be inside your app's folder; set DAEX_HOME outside it.");
  }
  fs.mkdirSync(stateDir, { recursive: true, mode: 0o700 });
  return stateDir;
}

function parseFolderOpenReply(
  reply: unknown,
): { kind: "workspace"; open: FolderWorkspaceOpen } | { kind: "legacy"; state: Record<string, unknown> } {
  if (isRecord(reply) && reply.workspaceSync === 1) {
    const token = typeof reply.token === "string"
      ? reply.token
      : typeof reply.copyToken === "string" ? reply.copyToken : "";
    const installedDeps = reply.installedDeps;
    const pathValue = reply.path;
    if (
      reply.kind !== "folder"
      || typeof reply.fresh !== "boolean"
      || !FOLDER_COPY_TOKEN.test(token)
      || (installedDeps !== null && typeof installedDeps !== "string")
      || (pathValue !== null && pathValue !== undefined && typeof pathValue !== "string")
      || typeof reply.hasFiles !== "boolean"
    ) {
      throw new Error("The other computer gave an invalid folder workspace answer. Update DAEX on both computers.");
    }
    return {
      kind: "workspace",
      open: {
        workspaceSync: 1,
        kind: "folder",
        fresh: reply.fresh,
        token,
        laneId: typeof reply.laneId === "string" ? reply.laneId : null,
        path: typeof pathValue === "string" ? pathValue : null,
        installedDeps: typeof installedDeps === "string" ? installedDeps : null,
        hasFiles: reply.hasFiles,
      },
    };
  }
  if (
    isRecord(reply)
    && reply.workspaceSync === undefined
    && isRecord(reply.manifest)
    && typeof reply.archiveName === "string"
    && typeof reply.revision === "number"
  ) {
    return { kind: "legacy", state: reply };
  }
  throw new Error("The other computer did not answer for your app's folder. Update DAEX on both computers.");
}

const legacyTargetNotices = new Set<string>();

function noticeOlderFolderTarget(folderId: string): void {
  if (legacyTargetNotices.has(folderId)) return;
  legacyTargetNotices.add(folderId);
  process.stderr.write(
    "The other computer is running an older DAEX: your app's folder is sent one way only there. Update DAEX there to sync edits in both directions.\n",
  );
}

/** Files whose change means the app's packages changed. */
const DEPENDENCY_FILES = new Set(["package.json", "package-lock.json", "npm-shrinkwrap.json", "yarn.lock", "pnpm-lock.yaml", "bun.lock", "bun.lockb"]);

/** Syncs planned again when another sync of the folder landed first. */
const STALE_SYNC_ATTEMPTS = 4;

/**
 * Brings the other Mac's copy of `root` up to date in both directions: opens
 * the two-way workspace (`folder_state` with `workspaceSync: 1`) and syncs
 * through workspaceRelay (`folder_workspace`). An explicit legacy reply from
 * an older target falls back to the one-way folder_state/archive/folder_apply
 * path with a clear notice. Source session state lives under defaultAdeHome(),
 * keyed by the destination copy's validated token (never a peer-sent path).
 */
export async function syncFolderToMachine(call: WorkCopyFileCall, root: string): Promise<RemoteFolderSyncResult> {
  const started = Date.now();
  for (let attempt = 1; ; attempt += 1) {
    const result = await syncFolderOnce(call, root, started);
    // Another sync of this folder (the follower, a second command) landed between this one's read and its write.
    if (result) return result;
    if (attempt >= STALE_SYNC_ATTEMPTS) throw new Error("Your app's folder kept changing on the other Mac while it was sent; run the command again.");
  }
}

/** One sync; null when another legacy sync landed first and nothing was applied. */
async function syncFolderOnce(call: WorkCopyFileCall, root: string, started: number): Promise<RemoteFolderSyncResult | null> {
  const folder = { id: remoteFolderId(root), name: path.basename(path.resolve(root)) };
  const opened = await call({ op: "folder_state", folder, workspaceSync: 1 });
  const reply = parseFolderOpenReply(opened);
  if (reply.kind === "workspace") {
    return await syncFolderWorkspaceOnce(call, root, folder, reply.open, started);
  }
  noticeOlderFolderTarget(folder.id);
  return await syncFolderLegacyOnce(call, root, folder, reply.state, started);
}

async function syncFolderWorkspaceOnce(
  call: WorkCopyFileCall,
  root: string,
  folder: { id: string; name: string },
  opened: FolderWorkspaceOpen,
  started: number,
): Promise<RemoteFolderSyncResult> {
  const stateDir = folderWorkspaceStateDir(root, folder.id, opened.token);
  const sourceEntries = new Map<string, WorkspaceEntry>();
  const baseLocal = createFolderWorkspacePeer({ root, stateDir });
  const local: WorkspacePeer = {
    scan: async (since?: string, scanOptions?: Parameters<WorkspacePeer["scan"]>[1]) => {
      const delta = await baseLocal.scan(since, scanOptions);
      if (delta.reset) sourceEntries.clear();
      for (const name of delta.deleted) sourceEntries.delete(name);
      for (const entry of delta.entries) sourceEntries.set(entry.path, entry);
      return delta;
    },
    read: baseLocal.read,
    apply: async (changes, read) => {
      const result = await baseLocal.apply(changes, read);
      const applied = new Set(result.applied);
      for (const change of changes) {
        if (!applied.has(change.path)) continue;
        if (change.next) sourceEntries.set(change.path, change.next as WorkspaceEntry);
        else sourceEntries.delete(change.path);
      }
      return result;
    },
    close: baseLocal.close,
  };
  const rawRemote = createRemoteWorkspacePeer(async (request) => await call({
    op: "folder_workspace",
    folder: { id: folder.id },
    request,
  }));
  const remoteBase = restrictFolderWorkspacePeer(rawRemote, { root });
  const pushed = { files: 0, deleted: 0, bytes: 0 };
  const remote: WorkspacePeer = {
    scan: remoteBase.scan,
    read: remoteBase.read,
    apply: async (changes, read) => {
      const result = await remoteBase.apply(changes, read);
      const applied = new Set(result.applied);
      for (const change of changes) {
        if (!applied.has(change.path)) continue;
        if (change.next) {
          pushed.files += 1;
          pushed.bytes += change.next.size;
        } else {
          pushed.deleted += 1;
        }
      }
      return result;
    },
    close: remoteBase.close,
  };
  const session = createWorkspaceSession({ local, remote, stateDir, fresh: opened.fresh });
  let report: WorkspaceSyncResult;
  try {
    report = await session.sync();
  } finally {
    session.close();
  }
  if (report.conflicts.length) {
    throw new Error(
      `Both computers changed ${report.conflicts.slice(0, 5).join(", ")}. Kept your files here and saved the other computer's changes in ${report.conflictDir}. Review both versions, set "resolve" to "local" or "runner" in the matching JSON file, then sync again.`,
    );
  }
  const manifest: Record<string, string> = {};
  for (const [name, entry] of sourceEntries) manifest[name] = `${entry.kind}:${entry.sha256}`;
  const dependencies = dependencyFingerprint(manifest);
  return {
    folderId: folder.id,
    laneId: opened.laneId,
    remotePath: opened.path,
    sent: pushed.files,
    deleted: pushed.deleted,
    bytes: pushed.bytes,
    ms: Date.now() - started,
    dependencies,
    dependenciesStale: opened.hasFiles && opened.installedDeps !== dependencies,
  };
}

async function syncFolderLegacyOnce(
  call: WorkCopyFileCall,
  root: string,
  folder: { id: string; name: string },
  state: Record<string, unknown>,
  started: number,
): Promise<RemoteFolderSyncResult | null> {
  const { prepareNomacDeltaSync } = await import("../../desktop/src/main/services/adeCloud/cloudPhonePack");
  const plan = await prepareNomacDeltaSync(root);
  // What the folder route promises never travels, also from a git repository (whose listing keeps
  // tracked links and checked-out submodules): no link, nothing inside a repository nested in it.
  const entries = plan.entries.filter((entry) => entry.kind !== "symlink" && !insideNestedRepository(root, entry.path));
  const remote = isRecord(state) && isRecord(state.manifest) ? state.manifest : {};
  const archiveName = isRecord(state) && typeof state.archiveName === "string" ? state.archiveName : null;
  const manifest: Record<string, string> = {};
  const changed: string[] = [];
  for (const entry of entries) {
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
      // A file saved again between its hash and its packing would leave the copy there with the new
      // bytes under the old hash: plan the sync again.
      if (changed.some((name) => !sameFileHash(root, name, manifest[name]!))) return null;
      const pushed = await pushFileToWorkCopy(call, { localPath: packed.file, remotePath: archiveName, folder: { id: folder.id } });
      bytes = pushed.bytes;
      archive = archiveName;
    } finally {
      fs.rmSync(packed.file, { force: true });
    }
  }
  const base = isRecord(state) && typeof state.revision === "number" ? state.revision : undefined;
  const applied = changed.length || deletes.length
    ? await call({ op: "folder_apply", folder: { id: folder.id }, archive, deletes, manifest, ...(base !== undefined ? { base } : {}) })
    : null;
  if (isRecord(applied) && applied.stale === true) return null;
  const laneId = isRecord(applied) && typeof applied.laneId === "string"
    ? applied.laneId
    : isRecord(state) && typeof state.laneId === "string" ? state.laneId : null;
  const remotePath = isRecord(state) && typeof state.path === "string" ? state.path : null;
  const dependencies = dependencyFingerprint(manifest);
  const installedDeps = isRecord(state) && typeof state.installedDeps === "string" ? state.installedDeps : null;
  return {
    folderId: folder.id,
    laneId,
    remotePath,
    sent: changed.length,
    deleted: deletes.length,
    bytes,
    ms: Date.now() - started,
    dependencies,
    dependenciesStale: Object.keys(remote).length > 0 && installedDeps !== dependencies,
    oneWay: true,
  };
}

/** Whether `relative` (a `/` path in `root`) sits inside a folder of `root` holding its own `.git`. */
function insideNestedRepository(root: string, relative: string): boolean {
  const parts = relative.split("/").slice(0, -1);
  for (let depth = 1; depth <= parts.length; depth += 1) {
    if (fs.existsSync(path.join(root, ...parts.slice(0, depth), ".git"))) return true;
  }
  return false;
}

/**
 * Whether the file at `relative` in `root` still has the manifest's
 * `<kind>:<sha256>`: of its bytes, or (a git checkout with Windows line
 * endings, which the packer hashes and sends as `\n`) of its bytes with
 * `\r\n` read as `\n`.
 */
function sameFileHash(root: string, relative: string, hash: string): boolean {
  try {
    const bytes = fs.readFileSync(path.join(root, ...relative.split("/")));
    const digest = (data: Buffer) => createHash("sha256").update(data).digest("hex");
    if (hash.endsWith(`:${digest(bytes)}`)) return true;
    return bytes.includes(13) && hash.endsWith(`:${digest(Buffer.from(bytes.toString("latin1").replace(/\r\n/g, "\n"), "latin1"))}`);
  } catch {
    // Gone since it was listed: plan again.
    return false;
  }
}

/** One hash of every package list and lockfile in the folder, with its path. */
function dependencyFingerprint(manifest: Record<string, string>): string {
  const lines = Object.keys(manifest)
    .filter((name) => DEPENDENCY_FILES.has(name.split("/").pop() ?? ""))
    .sort()
    .map((name) => `${name}\t${manifest[name]}`);
  return createHash("sha256").update(lines.join("\n")).digest("hex");
}

/**
 * Tells the other Mac its copy's packages now match `dependencies` (after an
 * install there, given the `epoch` its start answered), or with null that
 * they are unknown (before an install, which can change them even when it
 * fails). Answers the install's epoch.
 */
export async function markFolderInstalled(
  call: WorkCopyFileCall,
  root: string,
  dependencies: string | null,
  epoch?: number | null,
): Promise<number | null> {
  const answer = await call({
    op: "folder_installed",
    folder: { id: remoteFolderId(root) },
    installedDeps: dependencies,
    ...(typeof epoch === "number" ? { epoch } : {}),
  });
  return isRecord(answer) && typeof answer.epoch === "number" ? answer.epoch : null;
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

/**
 * This user's own folder in the temp folder for follower locks and saved
 * routes. A shared temp folder (`/tmp` on Linux) lets another account plant a
 * lock naming one of this user's processes for `daex expo stop` to kill, so
 * the folder must be this user's and closed to everyone else, or nothing is
 * read from it. Windows already gives each account its own temp folder.
 */
function folderStateDir(): string {
  const uid = typeof process.getuid === "function" ? process.getuid() : null;
  const dir = path.join(os.tmpdir(), uid == null ? "daex-folder" : `daex-folder-${uid}`);
  fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
  if (uid != null) {
    const stat = fs.lstatSync(dir);
    if (!stat.isDirectory() || stat.uid !== uid || (stat.mode & 0o077) !== 0) {
      throw new Error("The folder for preview follower state is not this user's own.");
    }
  }
  return dir;
}

/** A file in this user's temp state folder for one folder and Mac (its follower's lock, its project there). */
function folderMachineFile(kind: "follow" | "route", machine: string, folderId: string): string {
  const key = createHash("sha256").update(`${machine.toLowerCase()}\n${folderId}`).digest("hex").slice(0, 24);
  return path.join(folderStateDir(), `${kind}-${key}.json`);
}

function followLockPath(machine: string, folderId: string): string {
  return folderMachineFile("follow", machine, folderId);
}

/**
 * The project on the other Mac that took this folder's first call. Every
 * later call of the folder (a stop, the follower, a status read) goes to the
 * same one, where its preview runs, even after the person opens another
 * project there. Null when none is known yet.
 */
export function folderRouteProject(machine: string, folderId: string): string | null {
  try {
    const saved = JSON.parse(fs.readFileSync(folderMachineFile("route", machine, folderId), "utf8")) as { projectId?: unknown };
    return typeof saved.projectId === "string" && saved.projectId.trim() ? saved.projectId : null;
  } catch {
    return null;
  }
}

/** Saves (or, with null, forgets) the project there that this folder's calls go to. */
export function rememberFolderRouteProject(machine: string, folderId: string, projectId: string | null): void {
  try {
    const file = folderMachineFile("route", machine, folderId);
    if (projectId) fs.writeFileSync(file, JSON.stringify({ projectId }));
    else fs.rmSync(file, { force: true });
  } catch {
    // Unsaved, the next call picks a project there again.
  }
}

/** A follower refreshes its lock this often; one not refreshed for `FOLLOW_LOCK_STALE_MS` is gone. */
const FOLLOW_HEARTBEAT_MS = 60_000;
const FOLLOW_LOCK_STALE_MS = 5 * 60_000;

/**
 * The pid of a live follower in a lock file, or null. A lock nobody
 * refreshed lately was left by a follower that was killed or crashed: its pid
 * may name another process by now, so it is never trusted. `certain` is false
 * when the OS did not say whether it is that same process.
 */
function lockHolder(lock: string): { pid: number; certain: boolean } | null {
  try {
    if (Date.now() - fs.statSync(lock).mtimeMs > FOLLOW_LOCK_STALE_MS) return null;
    const held = JSON.parse(fs.readFileSync(lock, "utf8")) as { pid?: unknown; startId?: unknown; startedAt?: unknown };
    if (typeof held.pid !== "number" || held.pid === process.pid) return null;
    const state = writerProcessState({
      pid: held.pid,
      startId: typeof held.startId === "string" ? held.startId : null,
      createdAtMs: Date.parse(String(held.startedAt)),
    });
    return state === "gone" ? null : { pid: held.pid, certain: state === "running" };
  } catch {
    return null;
  }
}

/** The pid of a follower already keeping this folder in step with this Mac, or null. */
export function runningFollower(machine: string, root: string): number | null {
  try {
    return lockHolder(followLockPath(machine, remoteFolderId(root)))?.pid ?? null;
  } catch {
    return null;
  }
}

/** Takes the follower lock for this process; false when a live follower holds it. */
function takeFollowLock(lock: string, held: FollowerKeeps): boolean {
  const body = JSON.stringify({
    pid: process.pid,
    startId: ownProcessStartId() ?? undefined,
    startedAt: new Date().toISOString(),
    mode: held.mode,
    appPath: held.appPath,
  });
  for (let attempt = 0; attempt < 3; attempt += 1) {
    try {
      fs.writeFileSync(lock, body, { flag: "wx" });
      return true;
    } catch (error) {
      if ((error as NodeJS.ErrnoException)?.code !== "EEXIST" || lockHolder(lock) !== null) return false;
      // Left by a follower that is gone. Removed only while it is still that same stale lock, so a
      // starter that recovered it first and wrote its own live lock keeps it.
      let stale: string;
      try {
        stale = fs.readFileSync(lock, "utf8");
      } catch {
        continue;
      }
      let still: string;
      try {
        still = fs.readFileSync(lock, "utf8");
      } catch {
        // Removed by another starter meanwhile: try to take it again.
        continue;
      }
      if (lockHolder(lock) !== null || still !== stale) return false;
      fs.rmSync(lock, { force: true });
    }
  }
  return false;
}

function releaseFollowLock(lock: string): void {
  try {
    const held = JSON.parse(fs.readFileSync(lock, "utf8")) as { pid?: unknown };
    if (held.pid === process.pid) fs.rmSync(lock, { force: true });
  } catch {
    // Gone already.
  }
}

/**
 * Starts `daex expo follow` in the background for this folder and Mac,
 * unless one runs already. It outlives this command and stops by itself
 * (`FOLDER_FOLLOW_IDLE_MS` with no edit, or the Mac stops answering).
 */
export function startFolderFollower(input: {
  machine: string;
  root: string;
  appPath?: string | null;
  /** The preview's mode (`expo-go`, `build`), kept for a reinstall after a package change. */
  mode?: string | null;
  socketPath?: string | null;
  noWake?: boolean;
}): { started: boolean; pid: number | null } {
  const running = runningFollower(input.machine, input.root);
  const wanted = followerKeeps(input);
  if (running) {
    // Started for another preview mode (a build, now Expo Go) or another app in the folder:
    // a package change must reinstall in this one.
    const held = followerHolds(input.machine, input.root);
    if (held && held.mode === wanted.mode && held.appPath === wanted.appPath) return { started: false, pid: running };
    stopFolderFollower(input.machine, input.root);
  }
  const mode = wanted.mode;
  const script = process.argv[1];
  if (!script) return { started: false, pid: null };
  // The folder and socket are global flags: before the command, where they are read as such.
  const child = spawn(process.execPath, [
    ...process.execArgv,
    script,
    "--project-root", path.resolve(input.root),
    ...(input.socketPath ? ["--socket", input.socketPath] : []),
    "expo", "follow",
    "--machine", input.machine,
    ...(input.noWake ? ["--no-wake"] : []),
    ...(input.appPath ? ["--path", input.appPath] : []),
    ...(mode ? ["--mode", mode] : []),
  ], { detached: true, stdio: "ignore", windowsHide: true, env: process.env });
  child.on("error", () => undefined);
  child.unref();
  return { started: true, pid: child.pid ?? null };
}

/** The preview a follower keeps for a reinstall: its mode (null: the default) and app inside the folder (null: the folder). */
type FollowerKeeps = { mode: string | null; appPath: string | null };

function followerKeeps(input: { mode?: string | null; appPath?: string | null }): FollowerKeeps {
  const appPath = input.appPath ? input.appPath.replace(/\\/g, "/").replace(/^(\.\/)+|\/+$/g, "") : "";
  return {
    mode: input.mode && input.mode !== "auto" ? input.mode : null,
    appPath: appPath && appPath !== "." ? appPath : null,
  };
}

/** What the follower of this folder and Mac keeps, as its lock says; null when unreadable. */
function followerHolds(machine: string, root: string): FollowerKeeps | null {
  try {
    const held = JSON.parse(fs.readFileSync(followLockPath(machine, remoteFolderId(root)), "utf8")) as { mode?: unknown; appPath?: unknown };
    return followerKeeps({
      mode: typeof held.mode === "string" ? held.mode : null,
      appPath: typeof held.appPath === "string" ? held.appPath : null,
    });
  } catch {
    return null;
  }
}

/** Stops the follower of this folder and Mac (`daex expo stop`), if one runs. */
export function stopFolderFollower(machine: string, root: string): boolean {
  let lock: string;
  try {
    lock = followLockPath(machine, remoteFolderId(root));
  } catch {
    return false;
  }
  const holder = lockHolder(lock);
  // Never end a process that only has the follower's pid. Windows cannot tell, so there the fresh heartbeat decides.
  if (!holder || (!holder.certain && process.platform !== "win32")) return false;
  try {
    process.kill(holder.pid);
  } catch {
    return false;
  }
  // A killed follower (always on Windows) cannot clear its own lock.
  fs.rmSync(lock, { force: true });
  return true;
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
  /** The preview mode it keeps for a reinstall (written in its lock, so a preview in another mode replaces it). */
  mode?: string | null;
  /** The app inside the folder it keeps (written in its lock, so a preview of another app replaces it). */
  appPath?: string | null;
  /** Runs after each sync, before the next one starts. */
  onSync?: (result: RemoteFolderSyncResult) => Promise<void> | void;
}): Promise<{ syncs: number; reason: "idle" | "failing" | "already_running" }> {
  const folderId = remoteFolderId(input.root);
  const lock = followLockPath(input.machine, folderId);
  if (!takeFollowLock(lock, followerKeeps(input))) return { syncs: 0, reason: "already_running" };
  // Stopped by a signal: the lock goes with this process.
  const onSignal = () => {
    releaseFollowLock(lock);
    process.exit(0);
  };
  let heartbeat: ReturnType<typeof setInterval> | null = null;
  let watcher: fs.FSWatcher | null = null;
  let debounce: ReturnType<typeof setTimeout> | null = null;
  let idle: ReturnType<typeof setTimeout> | null = null;
  // Everything after the lock is taken sits inside the cleanup, so a watch that cannot start
  // (the folder gone, the watch limit reached) never leaves a lock kept fresh with nothing watching.
  try {
    heartbeat = setInterval(() => {
      const now = new Date();
      try {
        fs.utimesSync(lock, now, now);
      } catch {
        // Removed by `daex expo stop`; this process is being stopped.
      }
    }, FOLLOW_HEARTBEAT_MS);
    for (const signal of ["SIGTERM", "SIGINT", "SIGHUP"] as const) process.once(signal, onSignal);
    const idleMs = input.idleMs ?? FOLDER_FOLLOW_IDLE_MS;
    let syncs = 0;
    let failures = 0;
    let dirty = false;
    // Set when the follower ends: the sync in flight finishes, and nothing starts after it.
    let stopping = false;
    let syncing: Promise<void> | null = null;
    let finish!: (reason: "idle" | "failing") => void;
    const done = new Promise<"idle" | "failing">((resolve) => { finish = resolve; });
    const armIdle = () => {
      if (idle) clearTimeout(idle);
      idle = setTimeout(() => finish("idle"), idleMs);
    };
    const runSync = async (): Promise<void> => {
      while (dirty && !stopping) {
        dirty = false;
        try {
          const result = await syncFolderToMachine(call, input.root);
          syncs += 1;
          failures = 0;
          // A failed follow-up (a package install there) never stops the edits.
          if (!stopping) await Promise.resolve(input.onSync?.(result)).catch(() => undefined);
        } catch {
          failures += 1;
          if (failures >= FOLLOW_MAX_FAILURES || stopping) {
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
        if (syncing || stopping) return;
        syncing = runSync().finally(() => { syncing = null; });
      }, FOLLOW_DEBOUNCE_MS);
    };
    watcher = fs.watch(input.root, { recursive: true, persistent: true }, onChange);
    watcher.on("error", () => finish("failing"));
    armIdle();
    // Saves made while the preview installed and built (before this watch began) go now.
    dirty = true;
    syncing = runSync().finally(() => { syncing = null; });
    const reason = await done;
    stopping = true;
    watcher.close();
    await syncing;
    return { syncs, reason };
  } finally {
    watcher?.close();
    if (heartbeat) clearInterval(heartbeat);
    if (debounce) clearTimeout(debounce);
    if (idle) clearTimeout(idle);
    for (const signal of ["SIGTERM", "SIGINT", "SIGHUP"] as const) process.removeListener(signal, onSignal);
    releaseFollowLock(lock);
  }
}

/** The `remoteWork` an Apple call carries for a synced folder. */
export function folderRemoteWork(folderId: string): JsonObject {
  return { folder: { id: folderId } };
}

/**
 * A folder copy's path on the other Mac (`<DAEX home>/remote-work/folders/<key>/files`) inside a sentence or alone;
 * never one into DAEX's own data in it (a screenshot there is a file on that Mac only).
 */
const FOLDER_COPY_PATH = /(^|[\s"'(])(\/[^\n"']*?\/remote-work\/folders\/[0-9a-f]{24}\/files)(?=$|[\s"'),.:;]|\/(?!\.(?:daex|ade)\/))/g;

function escapeRegExp(value: string): string {
  return value.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

/**
 * `value` with the other Mac's path of the folder copy shown as the person's
 * own folder here, wherever it appears. With no `remotePath` (a call that
 * sent nothing first), any folder copy's path there is read as this one's:
 * such a call answers about this folder's copy only.
 */
export function withLocalFolderPath<T>(value: T, remotePath: string | null, localRoot: string): T {
  const swap = (item: unknown): unknown => {
    if (typeof item === "string") {
      if (remotePath) {
        return item.includes(remotePath)
          ? item.replace(new RegExp(`${escapeRegExp(remotePath)}(?!\\/\\.(?:daex|ade)\\/)`, "g"), () => localRoot)
          : item;
      }
      return item.includes("/remote-work/folders/") ? item.replace(FOLDER_COPY_PATH, (_match, lead: string) => `${lead}${localRoot}`) : item;
    }
    if (Array.isArray(item)) return item.map(swap);
    if (isRecord(item)) return Object.fromEntries(Object.entries(item).map(([key, entry]) => [key, swap(entry)]));
    return item;
  };
  return swap(value) as T;
}
