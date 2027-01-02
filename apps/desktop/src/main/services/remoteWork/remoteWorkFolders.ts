/**
 * Folder copies: a person's own app folder from another machine, here.
 *
 * `daex expo preview --machine <this Mac> --project-root <folder>` from a
 * computer with no simulator (a Windows PC) runs the app in that folder on
 * this Mac. The folder is often no git repository, so the git work copy
 * (remoteWorkCopyService.ts) cannot carry it. Instead the caller packs the
 * folder's files with the cloud iPhone's packer (`prepareNomacDeltaSync` in
 * cloudPhonePack.ts: never `.env` files, keys, `node_modules`, a repository
 * inside it or a link, and its `.gitignore` holds) and sends only what
 * changed since the last sync.
 *
 * Rules:
 *  - DAEX's own folder. Each copy lives under `<DAEX home>/remote-work/folders`,
 *    never in a project or a checkout here, keyed by the calling machine's
 *    device id and the folder's id there, so one folder is one copy and a
 *    second run sends only its edits. The caller names no path here.
 *  - Nothing outside the copy is written. Every name in an archive and every
 *    deleted path is checked before tar runs, and tar itself refuses `..`,
 *    absolute names and writing through a link.
 *  - Ignored files made here stay: `node_modules` installed here, Metro's
 *    cache, a compiled build. A sync only writes and deletes what the caller's
 *    folder lists.
 *  - Never clutter: a copy unused for a week goes in the hourly sweep.
 */

import { spawn } from "node:child_process";
import { createHash, randomUUID } from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { isPathInside } from "../shared/pathCompare";
import { isPathEscapeError, resolvePathWithinRoot, writeTextAtomic } from "../shared/utils";
import { defaultAdeHome, remoteWorkLaneIdFor, type RemoteWorkCopy, type RemoteWorkLogger } from "./remoteWorkCopyService";

/** A copy no sync touched for this long goes in the sweep. */
export const REMOTE_FOLDER_COPY_MAX_AGE_MS = 7 * 24 * 60 * 60_000;
/** The most files one sync may list (the caller's whole folder). */
const MAX_MANIFEST_ENTRIES = 200_000;
const FOLDER_ID = /^[0-9a-f]{64}$/;
/** A file or an executable: a folder sync carries no link. */
const ENTRY_HASH = /^(file|executable):[0-9a-f]{64}$/;
const META_FILE = "folder.json";

export class RemoteFolderError extends Error {
  readonly code: string;
  constructor(code: string, message: string) {
    super(message);
    this.code = code;
  }
}

type FolderMeta = {
  version: 1;
  key: string;
  laneId: string;
  peerDeviceId: string;
  /** The folder's name on the calling machine, for people reading a list; never a path. */
  sourceName: string | null;
  machineName: string | null;
  createdAt: string;
  lastUsedAt: string;
  /** Path → `<kind>:<sha256>` of every file the last sync left in place. */
  manifest: Record<string, string>;
  /** Counts applied syncs: a sync planned against another revision is refused, so two never interleave. */
  revision: number;
  /** The caller's fingerprint of the package lists the last install here used, or null. */
  installedDeps: string | null;
  /** Counts installs started (each clears `installedDeps`): an install records its result only if none started after it. */
  installEpoch: number;
};

export type RemoteFolderCopy = {
  key: string;
  laneId: string;
  /** The folder's files: the app's root here. */
  path: string;
  /** Where a pushed archive waits for `applyRemoteFolderSync`. */
  incoming: string;
  sourceName: string | null;
  machineName: string | null;
  createdAt: string;
  lastUsedAt: string;
  manifest: Record<string, string>;
  revision: number;
  installedDeps: string | null;
};

const foldersRoot = (adeHome: string): string => path.join(adeHome, "remote-work", "folders");

/** One copy per calling machine and folder: the caller's folder id alone could name another machine's copy. */
export function remoteFolderKey(peerDeviceId: string, folderId: string): string {
  return createHash("sha256").update(`${peerDeviceId}\n${folderId}`).digest("hex").slice(0, 24);
}

/** The lane id a folder copy stands in for, as a work copy's (`remote-work-<12 hex>`). */
export function remoteFolderLaneId(key: string): string {
  return remoteWorkLaneIdFor(`folder:${key}`);
}

export function isRemoteFolderId(value: unknown): value is string {
  return typeof value === "string" && FOLDER_ID.test(value);
}

function readMeta(dir: string): FolderMeta | null {
  return readMetaOrError(dir).meta;
}

/** A copy's record, or null with whether it could not be read (rather than missing or not a record). */
function readMetaOrError(dir: string): { meta: FolderMeta | null; unreadable: boolean } {
  let text: string;
  try {
    text = fs.readFileSync(path.join(dir, META_FILE), "utf8");
  } catch (error) {
    return { meta: null, unreadable: (error as NodeJS.ErrnoException)?.code !== "ENOENT" };
  }
  return { meta: parseMeta(text), unreadable: false };
}

function parseMeta(text: string): FolderMeta | null {
  try {
    const parsed = JSON.parse(text) as Partial<FolderMeta>;
    if (parsed.version !== 1 || typeof parsed.key !== "string" || typeof parsed.laneId !== "string") return null;
    const manifest: Record<string, string> = {};
    if (parsed.manifest && typeof parsed.manifest === "object") {
      for (const [name, value] of Object.entries(parsed.manifest)) if (typeof value === "string") manifest[name] = value;
    }
    return {
      version: 1,
      key: parsed.key,
      laneId: parsed.laneId,
      peerDeviceId: typeof parsed.peerDeviceId === "string" ? parsed.peerDeviceId : "",
      sourceName: typeof parsed.sourceName === "string" ? parsed.sourceName : null,
      machineName: typeof parsed.machineName === "string" ? parsed.machineName : null,
      createdAt: typeof parsed.createdAt === "string" ? parsed.createdAt : new Date(0).toISOString(),
      lastUsedAt: typeof parsed.lastUsedAt === "string" ? parsed.lastUsedAt : new Date(0).toISOString(),
      manifest,
      revision: typeof parsed.revision === "number" && Number.isSafeInteger(parsed.revision) ? parsed.revision : 0,
      installedDeps: typeof parsed.installedDeps === "string" ? parsed.installedDeps : null,
      installEpoch: typeof parsed.installEpoch === "number" && Number.isSafeInteger(parsed.installEpoch) ? parsed.installEpoch : 0,
    };
  } catch {
    return null;
  }
}

function writeMeta(dir: string, meta: FolderMeta): void {
  writeTextAtomic(path.join(dir, META_FILE), `${JSON.stringify(meta)}\n`);
}

function toCopy(dir: string, meta: FolderMeta): RemoteFolderCopy {
  return {
    key: meta.key,
    laneId: meta.laneId,
    path: path.join(dir, "files"),
    incoming: path.join(dir, "incoming"),
    sourceName: meta.sourceName,
    machineName: meta.machineName,
    createdAt: meta.createdAt,
    lastUsedAt: meta.lastUsedAt,
    manifest: meta.manifest,
    revision: meta.revision,
    installedDeps: meta.installedDeps,
  };
}

/** A folder's display name from the caller: its last part only, printable, short. */
function cleanSourceName(value: unknown): string | null {
  if (typeof value !== "string") return null;
  const name = value.replace(/[\u0000-\u001f\u007f]/g, "").split(/[\\/]/).pop()?.trim().slice(0, 120) ?? "";
  return name || null;
}

/**
 * The calling machine's copy of `folderId`, made when missing; its last use
 * is now. `adeHome` is this machine's DAEX home.
 */
export function openRemoteFolderCopy(input: {
  /** Only target-side workspace registration supplies the verified owner.
   * A device opened before a checkout must keep the same lane afterwards. */
  workspaceOwner?: string;
  peerDeviceId: string;
  folderId: unknown;
  sourceName?: unknown;
  machineName?: string | null;
  adeHome?: string;
  now?: () => Date;
}): RemoteFolderCopy {
  if (!isRemoteFolderId(input.folderId)) throw new RemoteFolderError("invalid_folder", "The folder to copy here has no valid id.");
  if (!input.peerDeviceId.trim()) throw new RemoteFolderError("invalid_folder", "Only a command from another machine keeps a folder copy here.");
  const adeHome = input.adeHome ?? defaultAdeHome();
  const key = remoteFolderKey(input.peerDeviceId, input.folderId);
  const dir = path.join(foldersRoot(adeHome), key);
  const nowIso = (input.now?.() ?? new Date()).toISOString();
  fs.mkdirSync(path.join(dir, "files"), { recursive: true });
  fs.mkdirSync(path.join(dir, "incoming"), { recursive: true });
  const existing = readMeta(dir);
  const meta: FolderMeta = {
    version: 1,
    key,
    laneId: input.workspaceOwner ? remoteWorkLaneIdFor(input.workspaceOwner) : existing?.laneId ?? remoteFolderLaneId(key),
    peerDeviceId: input.peerDeviceId,
    sourceName: cleanSourceName(input.sourceName) ?? existing?.sourceName ?? null,
    machineName: input.machineName?.trim() || existing?.machineName || null,
    createdAt: existing?.createdAt ?? nowIso,
    lastUsedAt: nowIso,
    manifest: existing?.manifest ?? {},
    revision: existing?.revision ?? 0,
    installedDeps: existing?.installedDeps ?? null,
    installEpoch: existing?.installEpoch ?? 0,
  };
  writeMeta(dir, meta);
  return toCopy(dir, meta);
}

/** The calling machine's existing copy of `folderId`, or null. Never makes one. */
export function findRemoteFolderCopy(peerDeviceId: string, folderId: unknown, adeHome: string = defaultAdeHome()): RemoteFolderCopy | null {
  if (!isRemoteFolderId(folderId) || !peerDeviceId.trim()) return null;
  const dir = path.join(foldersRoot(adeHome), remoteFolderKey(peerDeviceId, folderId));
  const meta = readMeta(dir);
  return meta && fs.existsSync(path.join(dir, "files")) ? toCopy(dir, meta) : null;
}

function listCopies(adeHome: string): { copies: Array<{ dir: string; meta: FolderMeta | null }>; unreadable: boolean } {
  let names: string[];
  try {
    names = fs.readdirSync(foldersRoot(adeHome));
  } catch (error) {
    return { copies: [], unreadable: (error as NodeJS.ErrnoException)?.code !== "ENOENT" };
  }
  let unreadable = false;
  const copies = names.filter((name) => /^[0-9a-f]{24}$/.test(name)).map((name) => {
    const dir = path.join(foldersRoot(adeHome), name);
    const read = readMetaOrError(dir);
    unreadable ||= read.unreadable;
    return { dir, meta: read.meta };
  });
  return { copies, unreadable };
}

/**
 * Whether a `remote-work-…` lane id is a folder copy's here: `unknown` when
 * a copy's record could not be read (a disk error), so nothing that frees
 * the lane's simulator takes it for gone.
 */
export function remoteFolderLaneState(laneId: string, adeHome: string = defaultAdeHome()): "live" | "absent" | "unknown" {
  const { copies, unreadable } = listCopies(adeHome);
  if (copies.some(({ dir, meta }) => meta?.laneId === laneId && fs.existsSync(path.join(dir, "files")))) return "live";
  return unreadable ? "unknown" : "absent";
}

/** The folder copy a `remote-work-…` lane id names, as a work copy record, or null. */
export function findRemoteFolderCopyForLane(laneId: string, adeHome: string = defaultAdeHome()): RemoteWorkCopy | null {
  for (const { dir, meta } of listCopies(adeHome).copies) {
    if (!meta || meta.laneId !== laneId || !fs.existsSync(path.join(dir, "files"))) continue;
    return {
      owner: `folder:${meta.key}`,
      path: path.join(dir, "files"),
      head: "",
      branch: null,
      machineName: meta.machineName,
      syncedTree: null,
      createdAt: meta.createdAt,
      lastUsedAt: meta.lastUsedAt,
    };
  }
  return null;
}

/** Per copy, one sync at a time. */
const applying = new Map<string, Promise<unknown>>();

function runTar(args: string[], cwd: string): Promise<{ code: number; stdout: string; stderr: string }> {
  return new Promise((resolve, reject) => {
    const child = spawn("tar", args, { cwd, windowsHide: true, stdio: ["ignore", "pipe", "pipe"] });
    let stdout = "";
    let stderr = "";
    child.stdout.on("data", (chunk: Buffer) => { stdout += chunk.toString("utf8"); });
    child.stderr.on("data", (chunk: Buffer) => { stderr += chunk.toString("utf8"); });
    child.on("error", reject);
    child.on("close", (code) => resolve({ code: code ?? 1, stdout, stderr: stderr.slice(-2000) }));
  });
}

/** One manifest from the caller: path → `<kind>:<sha256>`, each path a plain one inside the folder. */
function readManifest(value: unknown): Record<string, string> {
  if (!value || typeof value !== "object" || Array.isArray(value)) throw new RemoteFolderError("invalid_manifest", "The sync did not list the folder's files.");
  const entries = Object.entries(value as Record<string, unknown>);
  if (entries.length > MAX_MANIFEST_ENTRIES) throw new RemoteFolderError("invalid_manifest", `The folder lists over ${MAX_MANIFEST_ENTRIES} files; that is too many to copy.`);
  const manifest: Record<string, string> = {};
  for (const [name, hash] of entries) {
    if (typeof hash !== "string" || !ENTRY_HASH.test(hash)) throw new RemoteFolderError("invalid_manifest", `The sync listed ${name} without its hash.`);
    manifest[safeRelative(name)] = hash;
  }
  return manifest;
}

/**
 * A caller's `/`-separated path inside the copy, exactly as named (a name
 * may start with a space, as tar keeps it), or a refusal: never absolute,
 * never `.` or `..`, never empty.
 */
function safeRelative(name: unknown): string {
  const value = typeof name === "string" ? name : "";
  const segments = value.split("/");
  if (!value || value.length > 4096 || value.includes("\0") || value.startsWith("/")
    || segments.some((segment) => segment === "" || segment === "." || segment === "..")) {
    throw new RemoteFolderError("invalid_path", `${value || "A name"} is not a path inside the folder copy.`);
  }
  return value;
}

/**
 * Deletes one listed file (or link) inside the copy; a missing one is fine.
 * Folders it leaves empty go too (so a file may take a folder's name);
 * a folder holding anything made here (`node_modules`, a build) stays.
 */
function removeInside(root: string, relative: string): void {
  let target: string;
  try {
    // The parent resolved through links must stay in the copy; the name itself is never followed.
    const parent = resolvePathWithinRoot(root, path.dirname(relative), { allowMissing: true });
    target = path.join(parent, path.basename(relative));
  } catch (error) {
    if (isPathEscapeError(error)) throw new RemoteFolderError("invalid_path", `${relative} leads outside the folder copy; nothing was deleted.`);
    return;
  }
  if (!isPathInside(target, root)) throw new RemoteFolderError("invalid_path", `${relative} leads outside the folder copy; nothing was deleted.`);
  try {
    const stat = fs.lstatSync(target);
    if (stat.isDirectory()) return;
    fs.unlinkSync(target);
  } catch (error) {
    if ((error as NodeJS.ErrnoException)?.code !== "ENOENT") throw error;
  }
  for (let dir = path.dirname(target); dir !== root && isPathInside(dir, root); dir = path.dirname(dir)) {
    try {
      fs.rmdirSync(dir);
    } catch {
      // Not empty (or gone): the folders above it stay too.
      break;
    }
  }
}

/** Per copy, one change at a time (a sync, an install mark). */
async function serialized<T>(key: string, run: () => Promise<T>): Promise<T> {
  const previous = applying.get(key) ?? Promise.resolve();
  const next = previous.catch(() => undefined).then(run);
  applying.set(key, next);
  try {
    return await next;
  } finally {
    if (applying.get(key) === next) applying.delete(key);
  }
}

/** The two-way workspace state folder beside a managed folder copy's files. */
export function remoteFolderWorkspaceDir(copy: Pick<RemoteFolderCopy, "path">): string {
  return path.join(path.dirname(copy.path), "workspace");
}

/** Runs `run` under a copy's serialized lock (for registering a copy for two-way workspace sync). */
export function withRemoteFolderCopyLock<T>(key: string, run: () => Promise<T>): Promise<T> {
  return serialized(key, run);
}

/**
 * Puts one sync in place: every path in `deletes` goes, then the pushed
 * archive (`archive`, a name in the copy's `incoming` folder, or null when
 * nothing changed) is unpacked into the copy, and `manifest` becomes the
 * copy's. Every name is checked first, so a bad one changes nothing.
 * Deleting first keeps a rename that changes only case (`Card.tsx` to
 * `card.tsx`) on a disk that ignores case. A sync planned against another
 * `base` revision (another sync of the folder landed in between) changes
 * nothing and answers `stale`, so the caller plans it again.
 */
export async function applyRemoteFolderSync(copy: RemoteFolderCopy, input: {
  archive: unknown;
  deletes: unknown;
  manifest: unknown;
  base?: unknown;
  now?: () => Date;
}): Promise<{ path: string; laneId: string; written: number; deleted: number; stale: boolean; revision: number }> {
  const run = async () => {
    const dir = path.dirname(copy.path);
    const current = readMeta(dir);
    // Once a copy is registered for two-way workspace sync (workspaceFolder.ts),
    // a legacy one-way apply must never delete files or run files made by the
    // newer session. Refuse it before touching the copy or its incoming archive.
    if (fs.existsSync(path.join(remoteFolderWorkspaceDir(copy), "token"))) {
      if (typeof input.archive === "string" && /^[A-Za-z0-9._-]+\.tar\.gz$/.test(input.archive)) {
        fs.rmSync(path.join(copy.incoming, input.archive), { force: true });
      }
      throw new RemoteFolderError(
        "workspace_managed",
        "This folder is synced in both directions by a newer DAEX. Update DAEX on the computer that sent it.",
      );
    }
    if (typeof input.base === "number" && current && current.revision !== input.base) {
      if (typeof input.archive === "string" && /^[A-Za-z0-9._-]+\.tar\.gz$/.test(input.archive)) {
        fs.rmSync(path.join(copy.incoming, input.archive), { force: true });
      }
      return { path: copy.path, laneId: copy.laneId, written: 0, deleted: 0, stale: true, revision: current.revision };
    }
    const manifest = readManifest(input.manifest);
    const deletes = Array.isArray(input.deletes) ? input.deletes.map(safeRelative) : [];
    if (deletes.some((name) => name in manifest)) throw new RemoteFolderError("invalid_manifest", "The sync both deletes and keeps one file.");
    const root = fs.realpathSync.native(copy.path);
    let archivePath: string | null = null;
    let written = 0;
    let unpacking: string[] = [];
    if (input.archive != null) {
      const name = typeof input.archive === "string" ? input.archive : "";
      if (!/^[A-Za-z0-9._-]+\.tar\.gz$/.test(name)) throw new RemoteFolderError("invalid_archive", "The sync named no archive it sent.");
      archivePath = path.join(copy.incoming, name);
      if (!fs.existsSync(archivePath)) throw new RemoteFolderError("invalid_archive", "The folder's changes did not arrive here; run the command again.");
    }
    try {
      if (archivePath) {
        const listed = await runTar(["-tzf", archivePath], root);
        if (listed.code !== 0) throw new RemoteFolderError("invalid_archive", `Could not read the folder's changes: ${listed.stderr.trim() || "tar failed"}.`);
        unpacking = listed.stdout.split("\n").map((line) => line.replace(/\/$/, "")).filter((line) => line && line !== ".")
          .map((name) => safeRelative(name.replace(/^\.\//, "")));
        for (const relative of unpacking) {
          if (!(relative in manifest)) throw new RemoteFolderError("invalid_archive", `The folder's changes hold ${relative}, which the sync did not list.`);
        }
        written = unpacking.length;
      }
      // Before the copy changes, so a failure partway never leaves a stale hash saved for a file.
      forgetTouched(dir, [...unpacking, ...deletes]);
      for (const name of deletes) removeInside(root, name);
      if (archivePath) {
        // bsdtar (macOS) and GNU tar refuse `..` and absolute names by default; bsdtar also refuses writing through a link.
        const unpacked = await runTar(["-xzf", archivePath, "-C", root, "--no-same-owner"], root);
        if (unpacked.code !== 0) throw new RemoteFolderError("unpack_failed", `Could not unpack the folder's changes here: ${unpacked.stderr.trim() || "tar failed"}.`);
      }
    } finally {
      if (archivePath) fs.rmSync(archivePath, { force: true });
    }
    const meta = readMeta(dir);
    const revision = (meta?.revision ?? 0) + 1;
    if (meta) writeMeta(dir, { ...meta, manifest, revision, lastUsedAt: (input.now?.() ?? new Date()).toISOString() });
    copy.manifest = manifest;
    copy.revision = revision;
    return { path: copy.path, laneId: copy.laneId, written, deleted: deletes.length, stale: false, revision };
  };
  return await serialized(copy.key, run);
}

/**
 * Drops the files a sync is about to delete or write from the saved list:
 * after a failure partway (a full disk) they may be gone or half written, and
 * the next sync sends them again. Counts a revision, so a sync planned
 * meanwhile plans again.
 */
function forgetTouched(dir: string, touched: string[]): void {
  const meta = readMeta(dir);
  if (!meta) return;
  const manifest = { ...meta.manifest };
  for (const name of touched) delete manifest[name];
  writeMeta(dir, { ...meta, manifest, revision: meta.revision + 1 });
}

/**
 * With null: an install is starting, so the installed packages are unknown
 * (one that fails partway still changes them); answers the install's
 * `epoch`. With the caller's fingerprint of the package lists: that install
 * succeeded. Given the `epoch` its start answered, the fingerprint is kept
 * only when no install started after it (one that started later may have
 * failed partway over it); `recorded` says whether it was kept.
 */
export async function markRemoteFolderInstalled(
  copy: RemoteFolderCopy,
  installedDeps: unknown,
  epoch?: unknown,
): Promise<{ epoch: number; recorded: boolean }> {
  if (installedDeps !== null && (typeof installedDeps !== "string" || !/^[0-9a-f]{64}$/.test(installedDeps))) {
    throw new RemoteFolderError("invalid_manifest", "The install mark has no valid fingerprint.");
  }
  const mark = installedDeps as string | null;
  return await serialized(copy.key, async () => {
    const dir = path.dirname(copy.path);
    const meta = readMeta(dir);
    if (!meta) return { epoch: 0, recorded: false };
    if (mark === null) {
      const next = meta.installEpoch + 1;
      writeMeta(dir, { ...meta, installedDeps: null, installEpoch: next });
      copy.installedDeps = null;
      return { epoch: next, recorded: true };
    }
    if (typeof epoch === "number" && epoch !== meta.installEpoch) return { epoch: meta.installEpoch, recorded: false };
    writeMeta(dir, { ...meta, installedDeps: mark });
    copy.installedDeps = mark;
    return { epoch: meta.installEpoch, recorded: true };
  });
}

/** Deletes one folder copy (its files, its installed packages, its builds). */
export function removeRemoteFolderCopy(copy: Pick<RemoteFolderCopy, "path">, adeHome: string = defaultAdeHome(), logger?: RemoteWorkLogger): boolean {
  const dir = path.dirname(copy.path);
  if (!isPathInside(dir, foldersRoot(adeHome))) {
    logger?.warn("remote_work.folder_outside_root", { dir });
    return false;
  }
  try {
    fs.rmSync(dir, { recursive: true, force: true, maxRetries: 3, retryDelay: 200 });
    return true;
  } catch (error) {
    logger?.warn("remote_work.folder_remove_failed", { error: error instanceof Error ? error.message : String(error) });
    return false;
  }
}

/**
 * Removes folder copies no sync used for a week (`inUse` keeps one whose
 * lane still has a device or app running). Called from the hourly work-copy sweep.
 */
export function sweepRemoteFolderCopies(input: {
  adeHome?: string;
  logger?: RemoteWorkLogger;
  now?: () => number;
  inUse?: (laneId: string) => boolean;
} = {}): string[] {
  const adeHome = input.adeHome ?? defaultAdeHome();
  const cutoff = (input.now?.() ?? Date.now()) - REMOTE_FOLDER_COPY_MAX_AGE_MS;
  const removed: string[] = [];
  for (const { dir, meta } of listCopies(adeHome).copies) {
    let lastUsed = meta ? Date.parse(meta.lastUsedAt) : NaN;
    if (!Number.isFinite(lastUsed)) {
      try {
        lastUsed = fs.statSync(dir).mtimeMs;
      } catch {
        continue;
      }
    }
    if (lastUsed >= cutoff) continue;
    if (meta && input.inUse?.(meta.laneId)) continue;
    if (removeRemoteFolderCopy({ path: path.join(dir, "files") }, adeHome, input.logger)) {
      removed.push(meta?.laneId ?? path.basename(dir));
      input.logger?.info("remote_work.folder_swept", { key: path.basename(dir) });
    }
  }
  return removed;
}

/** A fresh name for a pushed archive in `incoming`. */
export function remoteFolderArchiveName(): string {
  return `${randomUUID()}.tar.gz`;
}
