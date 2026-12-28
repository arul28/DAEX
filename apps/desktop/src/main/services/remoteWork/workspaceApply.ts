import { createHash, randomUUID } from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import {
  WORKSPACE_CHUNK_BYTES,
  type WorkspaceChange,
  type WorkspaceEntry,
  type WorkspacePolicy,
} from "../../../shared/types/workspaceSync";
import { isAtOwnPlace } from "../../../shared/adeDirNames";
import { isPathInside } from "../shared/pathCompare";
import {
  readWorkspaceHostIntents,
  resolveWorkspaceTextModes,
  workspaceHostIntentKey,
  writeWorkspaceHostIntents,
  type WorkspaceHostIntent,
  type WorkspaceTextMode,
} from "./workspaceIndex";
import {
  WorkspaceApplyError,
  hostFoldsCase,
  parseWorkspacePath,
  prepareWorkspaceChanges,
  validateWorkspaceEntry,
  workspaceCollisionKey,
  type PreparedChange,
  type ValidatedEntry,
} from "./workspaceApplyPath";

export { WorkspaceApplyError } from "./workspaceApplyPath";

const STATE_SUBDIR = "workspace-apply";
const JOURNAL_FILE = "journal.ndjson";
const TEMP_PREFIX = ".ade-workspace-sync-";
const TEMP_SUFFIX = ".part";
const TRANSIENT_ATTEMPTS = 6;
const TRANSIENT_BASE_DELAY_MS = 10;
const TRANSIENT_CODES = new Set(["EPERM", "EACCES", "EBUSY", "EAGAIN", "EMFILE", "ENFILE", "ETXTBSY", "UNKNOWN"]);

export type ApplyWorkspaceChangesOptions = {
  root: string;
  stateDir: string;
  policy?: WorkspacePolicy;
  changes: readonly WorkspaceChange[];
  read: (entry: WorkspaceEntry, offset: number, length: number) => Promise<Buffer>;
};

export type ApplyWorkspaceChangesResult = {
  applied: string[];
  stale: string[];
};

type DirIdentity = { path: string; dev: number; ino: number };
type FileIdentity = { dev: number; ino: number; size: number; mtimeMs: number };

type Probe =
  | { exists: false }
  | {
      exists: true;
      actualName: string;
      exactName: boolean;
      kind: "file" | "executable" | "symlink" | "directory" | "other";
      modeBits: number;
      size: number;
      sha256?: string;
      textHash?: string;
      linkTarget?: string;
      /** A Windows regular-file placeholder standing in for a link. */
      symlinkFallback?: boolean;
      identity: FileIdentity;
    };

type NameLookup = { actualName: string | null; exactName: boolean; aliases: string[] };

type HostIntentContext = {
  enabled: boolean;
  entries: Record<string, WorkspaceHostIntent>;
  get(relative: string): WorkspaceHostIntent | undefined;
  remember(relative: string, entry: ValidatedEntry, fallbackSymlink: boolean): void;
  remove(relative: string): void;
  flush(): void;
};

type Staged = { id: string; tempPath: string; symlinkFallback?: boolean };

type InspectResult =
  | { status: "missing-parent"; reason: string }
  | { status: "blocked"; reason: string }
  | {
      status: "ok";
      parentPath: string;
      identities: DirIdentity[];
      lookup: NameLookup;
      probe: Probe;
    };

type ParentResolution =
  | { ok: true; parentPath: string; identities: DirIdentity[] }
  | { ok: false; missing: boolean; reason: string };

type JournalOpRecord =
  | { t: "op"; id: string; op: "stage"; path: string; temp: string }
  | { t: "op"; id: string; op: "delete"; path: string }
  | { t: "op"; id: string; op: "tombstone"; from: string; to: string; tombstone: string };

type JournalLine =
  | { t: "root"; root: string }
  | JournalOpRecord
  | { t: "done"; id: string };

const delay = (ms: number): Promise<void> => new Promise((resolve) => setTimeout(resolve, ms));

function errorCode(error: unknown): string | undefined {
  return error && typeof error === "object" && "code" in error
    ? String((error as NodeJS.ErrnoException).code)
    : undefined;
}

function isTransientFsError(error: unknown): boolean {
  const code = errorCode(error);
  return code !== undefined && TRANSIENT_CODES.has(code);
}

async function withTransientRetry<T>(run: () => Promise<T>): Promise<T> {
  let last: unknown;
  for (let attempt = 0; attempt < TRANSIENT_ATTEMPTS; attempt += 1) {
    try {
      return await run();
    } catch (error) {
      last = error;
      if (!isTransientFsError(error) || attempt === TRANSIENT_ATTEMPTS - 1) throw error;
      await delay(TRANSIENT_BASE_DELAY_MS * 2 ** attempt);
    }
  }
  throw last;
}

function openReadFlags(): number {
  const noFollow = typeof fs.constants.O_NOFOLLOW === "number" ? fs.constants.O_NOFOLLOW : 0;
  return fs.constants.O_RDONLY | noFollow;
}

function sameDevice(left: number, right: number): boolean {
  return left === right || left === 0 || right === 0;
}

function sameFileIdentity(opened: { dev: number; ino: number }, current: { dev: number; ino: number }): boolean {
  return sameDevice(opened.dev, current.dev) && opened.ino === current.ino;
}

function identityOf(stat: fs.Stats): FileIdentity {
  return { dev: stat.dev, ino: stat.ino, size: stat.size, mtimeMs: stat.mtimeMs };
}

function fileIdentityEqual(left: FileIdentity, right: FileIdentity): boolean {
  return sameFileIdentity(left, right) && left.size === right.size && left.mtimeMs === right.mtimeMs;
}

function dirIdentitiesEqual(left: readonly DirIdentity[], right: readonly DirIdentity[]): boolean {
  if (left.length !== right.length) return false;
  for (let index = 0; index < left.length; index += 1) {
    const a = left[index]!;
    const b = right[index]!;
    if (a.path !== b.path) return false;
    if (!sameDevice(a.dev, b.dev) || a.ino !== b.ino) return false;
  }
  return true;
}

function foldedNameKey(name: string): string {
  return name.normalize("NFC").toLowerCase();
}

function lookupName(names: readonly string[], requested: string): NameLookup {
  if (names.includes(requested)) {
    const key = foldedNameKey(requested);
    return {
      actualName: requested,
      exactName: true,
      aliases: names.filter((name) => name !== requested && foldedNameKey(name) === key),
    };
  }
  const key = foldedNameKey(requested);
  const matches = names.filter((name) => foldedNameKey(name) === key);
  if (matches.length === 1) {
    // On normalization-insensitive filesystems (macOS), a unique NFC/NFD
    // equivalent with identical case is the same filename, not a case rename.
    const unicodeEquivalent = process.platform === "darwin" && matches[0]!.normalize("NFC") === requested.normalize("NFC");
    return { actualName: matches[0]!, exactName: unicodeEquivalent, aliases: unicodeEquivalent ? [] : matches };
  }
  return { actualName: null, exactName: false, aliases: matches };
}

async function listDirectory(dir: string): Promise<string[]> {
  try {
    return await fs.promises.readdir(dir);
  } catch (error) {
    const code = errorCode(error);
    if (code === "ENOENT" || code === "ENOTDIR") return [];
    throw new WorkspaceApplyError("read_failed", `Could not read the folder ${dir}.`, error);
  }
}

async function resolveParents(
  rootReal: string,
  segments: readonly string[],
  create: boolean,
  createdDirs?: string[],
): Promise<ParentResolution> {
  let rootStat: fs.Stats;
  try {
    rootStat = await fs.promises.lstat(rootReal);
  } catch (error) {
    return { ok: false, missing: false, reason: `the workspace root is unavailable: ${String((error as Error)?.message ?? error)}` };
  }
  if (rootStat.isSymbolicLink() || !rootStat.isDirectory()) {
    return { ok: false, missing: false, reason: "the workspace root is not a plain directory" };
  }
  const identities: DirIdentity[] = [{ path: rootReal, dev: rootStat.dev, ino: rootStat.ino }];
  let current = rootReal;
  for (const segment of segments.slice(0, -1)) {
    const names = await listDirectory(current);
    const looked = lookupName(names, segment);
    if (looked.actualName === null) {
      if (looked.aliases.length > 0) {
        return { ok: false, missing: false, reason: `${segment} has several equivalent entries in ${current}` };
      }
      if (!create) return { ok: false, missing: true, reason: `${segment} is missing in ${current}` };
      const createdPath = path.join(current, segment);
      try {
        await fs.promises.mkdir(createdPath, { mode: 0o777 });
        createdDirs?.push(createdPath);
      } catch (error) {
        if (errorCode(error) !== "EEXIST") {
          if (errorCode(error) === "ENOSPC" || errorCode(error) === "EDQUOT") {
            throw new WorkspaceApplyError("insufficient_space", `No room to create the folder ${segment}.`, error);
          }
          throw new WorkspaceApplyError("write_failed", `Could not create the folder ${segment}.`, error);
        }
      }
    } else if (!looked.exactName) {
      if (!hostFoldsCase()) {
        return { ok: false, missing: false, reason: `${segment} collides with ${looked.actualName} on this filesystem` };
      }
      if (create) {
        // A case-only directory rename can leave ignored files behind, so the
        // old spelling still exists when a file under the new spelling lands.
        // Rename the directory itself to the requested spelling before writing.
        const actualPath = path.join(current, looked.actualName);
        let existingStat: fs.Stats;
        try {
          existingStat = await fs.promises.lstat(actualPath);
        } catch (error) {
          if (errorCode(error) === "ENOENT") {
            return { ok: false, missing: true, reason: `${segment} is missing in ${current}` };
          }
          throw new WorkspaceApplyError("read_failed", `Could not check the existing ${looked.actualName}.`, error);
        }
        if (existingStat.isSymbolicLink() || !existingStat.isDirectory()) {
          return { ok: false, missing: false, reason: `${segment} differs in spelling from the existing ${looked.actualName}` };
        }
        try {
          await renameWithRetry(actualPath, path.join(current, segment));
        } catch (error) {
          return { ok: false, missing: false, reason: `${segment} could not be renamed from ${looked.actualName}: ${String((error as Error)?.message ?? error)}` };
        }
      }
    }
    const nextPath = path.join(current, segment);
    let stat: fs.Stats;
    try {
      stat = await fs.promises.lstat(nextPath);
    } catch (error) {
      if (errorCode(error) === "ENOENT") {
        return { ok: false, missing: true, reason: `${segment} is missing in ${current}` };
      }
      throw new WorkspaceApplyError("read_failed", `Could not check the folder ${segment}.`, error);
    }
    if (stat.isSymbolicLink() || !stat.isDirectory()) {
      return { ok: false, missing: false, reason: `${segment} is not a plain directory` };
    }
    identities.push({ path: nextPath, dev: stat.dev, ino: stat.ino });
    current = nextPath;
  }
  return { ok: true, parentPath: current, identities };
}

async function hashFileStable(
  filePath: string,
): Promise<{ sha256: string; textHash?: string; modeBits: number; identity: FileIdentity }> {
  for (let attempt = 0; attempt < 3; attempt += 1) {
    const handle = await fs.promises.open(filePath, openReadFlags());
    try {
      const before = await handle.stat();
      if (!before.isFile()) throw new WorkspaceApplyError("read_failed", "The destination is not a regular file.");
      const hash = createHash("sha256");
      const textHash = createHash("sha256");
      let binary = false;
      let prefixChecked = 0;
      let pendingCr = false;
      const buffer = Buffer.allocUnsafe(WORKSPACE_CHUNK_BYTES);
      let position = 0;
      for (;;) {
        const { bytesRead } = await handle.read(buffer, 0, buffer.length, position);
        if (bytesRead === 0) break;
        const chunk = buffer.subarray(0, bytesRead);
        hash.update(chunk);
        if (!binary) {
          const checkLength = Math.min(bytesRead, 8192 - prefixChecked);
          if (checkLength > 0) {
            if (chunk.subarray(0, checkLength).includes(0)) binary = true;
            prefixChecked += checkLength;
          }
        }
        if (!binary) {
          let data = chunk;
          if (pendingCr) data = Buffer.concat([Buffer.from([13]), data]);
          pendingCr = data.length > 0 && data[data.length - 1] === 13;
          if (pendingCr) data = data.subarray(0, data.length - 1);
          if (data.length > 0) {
            textHash.update(Buffer.from(data.toString("latin1").replace(/\r\n/g, "\n"), "latin1"));
          }
        }
        position += bytesRead;
      }
      if (!binary && pendingCr) textHash.update(Buffer.from([13]));
      const after = await handle.stat();
      if (
        after.isFile()
        && sameFileIdentity(before, after)
        && before.size === after.size
        && before.mtimeMs === after.mtimeMs
        && position === after.size
      ) {
        return {
          sha256: hash.digest("hex"),
          ...(binary ? {} : { textHash: textHash.digest("hex") }),
          modeBits: after.mode & 0o7777,
          identity: identityOf(after),
        };
      }
    } finally {
      await handle.close();
    }
  }
  throw new WorkspaceApplyError("read_failed", `${path.basename(filePath)} kept changing while it was read.`);
}

async function inspectDestination(
  rootReal: string,
  segments: readonly string[],
  hostIntent?: WorkspaceHostIntent,
): Promise<InspectResult> {
  const resolved = await resolveParents(rootReal, segments, false);
  if (!resolved.ok) {
    return resolved.missing
      ? { status: "missing-parent", reason: resolved.reason }
      : { status: "blocked", reason: resolved.reason };
  }
  const names = await listDirectory(resolved.parentPath);
  const lookup = lookupName(names, segments[segments.length - 1]!);
  if (lookup.actualName === null) {
    if (lookup.aliases.length > 0) {
      return { status: "blocked", reason: "several equivalent filenames exist in the parent folder" };
    }
    return {
      status: "ok",
      parentPath: resolved.parentPath,
      identities: resolved.identities,
      lookup: { actualName: null, exactName: false, aliases: [] },
      probe: { exists: false },
    };
  }
  if (!lookup.exactName && !hostFoldsCase()) {
    return { status: "blocked", reason: `${segments[segments.length - 1]} collides with ${lookup.actualName} on this filesystem` };
  }
  const probePath = path.join(resolved.parentPath, lookup.actualName);
  let stat: fs.Stats;
  try {
    stat = await fs.promises.lstat(probePath);
  } catch (error) {
    const code = errorCode(error);
    if (code === "ENOENT") {
      return {
        status: "ok",
        parentPath: resolved.parentPath,
        identities: resolved.identities,
        lookup: { actualName: null, exactName: false, aliases: [] },
        probe: { exists: false },
      };
    }
    throw new WorkspaceApplyError("read_failed", `Could not inspect ${segments[segments.length - 1]}.`, error);
  }
  if (stat.isSymbolicLink()) {
    let linkTarget: string;
    try {
      linkTarget = await fs.promises.readlink(probePath);
    } catch (error) {
      if (errorCode(error) === "ENOENT") {
        return {
          status: "ok",
          parentPath: resolved.parentPath,
          identities: resolved.identities,
          lookup: { actualName: null, exactName: false, aliases: [] },
          probe: { exists: false },
        };
      }
      throw new WorkspaceApplyError("read_failed", `Could not read the link ${segments[segments.length - 1]}.`, error);
    }
    if (process.platform === "win32") linkTarget = linkTarget.replace(/\\/g, "/");
    return {
      status: "ok",
      parentPath: resolved.parentPath,
      identities: resolved.identities,
      lookup,
      probe: {
        exists: true,
        actualName: lookup.actualName,
        exactName: lookup.exactName,
        kind: "symlink",
        modeBits: stat.mode & 0o7777,
        size: stat.size,
        linkTarget,
        identity: identityOf(stat),
      },
    };
  }
  if (
    stat.isFile()
    && process.platform === "win32"
    && hostIntent?.kind === "symlink"
    && stat.size <= 4096
  ) {
    try {
      const content = await fs.promises.readFile(probePath);
      const target = content.toString("utf8").replace(/\r?\n$/, "").replace(/\\/g, "/");
      if (target === hostIntent.target) {
        return {
          status: "ok",
          parentPath: resolved.parentPath,
          identities: resolved.identities,
          lookup,
          probe: {
            exists: true,
            actualName: lookup.actualName,
            exactName: lookup.exactName,
            kind: "symlink",
            modeBits: stat.mode & 0o7777,
            size: stat.size,
            linkTarget: hostIntent.target,
            symlinkFallback: true,
            identity: identityOf(stat),
          },
        };
      }
    } catch (error) {
      if (errorCode(error) === "ENOENT") {
        return {
          status: "ok",
          parentPath: resolved.parentPath,
          identities: resolved.identities,
          lookup,
          probe: { exists: false },
        };
      }
      throw new WorkspaceApplyError("read_failed", `Could not inspect ${segments[segments.length - 1]}.`, error);
    }
  }
  if (stat.isDirectory()) {
    return {
      status: "ok",
      parentPath: resolved.parentPath,
      identities: resolved.identities,
      lookup,
      probe: {
        exists: true,
        actualName: lookup.actualName,
        exactName: lookup.exactName,
        kind: "directory",
        modeBits: stat.mode & 0o7777,
        size: stat.size,
        identity: identityOf(stat),
      },
    };
  }
  if (!stat.isFile()) {
    return {
      status: "ok",
      parentPath: resolved.parentPath,
      identities: resolved.identities,
      lookup,
      probe: {
        exists: true,
        actualName: lookup.actualName,
        exactName: lookup.exactName,
        kind: "other",
        modeBits: stat.mode & 0o7777,
        size: stat.size,
        identity: identityOf(stat),
      },
    };
  }
  let hashed: { sha256: string; textHash?: string; modeBits: number; identity: FileIdentity };
  try {
    hashed = await hashFileStable(probePath);
  } catch (error) {
    if (error instanceof WorkspaceApplyError) throw error;
    const code = errorCode(error);
    if (code === "ENOENT") {
      return {
        status: "ok",
        parentPath: resolved.parentPath,
        identities: resolved.identities,
        lookup: { actualName: null, exactName: false, aliases: [] },
        probe: { exists: false },
      };
    }
    if (code === "ELOOP" || code === "EISDIR") {
      return { status: "blocked", reason: `${segments[segments.length - 1]} changed while it was inspected` };
    }
    throw new WorkspaceApplyError("read_failed", `Could not read ${segments[segments.length - 1]}.`, error);
  }
  const kind = process.platform !== "win32" && (hashed.modeBits & 0o111) !== 0 ? "executable" : "file";
  return {
    status: "ok",
    parentPath: resolved.parentPath,
    identities: resolved.identities,
    lookup,
    probe: {
      exists: true,
      actualName: lookup.actualName,
      exactName: lookup.exactName,
      kind,
      modeBits: hashed.modeBits,
      size: hashed.identity.size,
      sha256: hashed.sha256,
      ...(hashed.textHash !== undefined ? { textHash: hashed.textHash } : {}),
      identity: hashed.identity,
    },
  };
}

function matchesEntry(entry: ValidatedEntry | null, probe: Probe): boolean {
  if (entry === null) return !probe.exists;
  if (!probe.exists) return false;
  if (entry.kind === "symlink") return probe.kind === "symlink" && probe.linkTarget === entry.target;
  if (probe.kind !== "file" && probe.kind !== "executable") return false;
  const rawMatches = probe.sha256 === entry.sha256;
  const textMatches = entry.textHash !== undefined
    && probe.textHash !== undefined
    && probe.textHash === entry.textHash;
  if (!rawMatches && !textMatches) return false;
  if (process.platform !== "win32") {
    return (probe.kind === "executable") === (entry.kind === "executable");
  }
  return true;
}

function toWorkspaceRelative(rootReal: string, absolutePath: string): string {
  const relative = path.relative(rootReal, absolutePath);
  if (!relative || relative.startsWith("..") || path.isAbsolute(relative)) {
    throw new WorkspaceApplyError("write_failed", "A staged path did not stay inside the workspace.");
  }
  return relative.split(path.sep).join("/");
}

function workspaceAbsolute(rootReal: string, relative: unknown): { absolute: string; segments: string[] } {
  const segments = parseWorkspacePath(relative);
  const absolute = path.join(rootReal, ...segments);
  if (!isPathInside(absolute, rootReal)) throw new WorkspaceApplyError("invalid_path", "A state path left the workspace.");
  return { absolute, segments };
}

async function resolveRoot(root: unknown): Promise<string> {
  if (typeof root !== "string" || !root.trim()) {
    throw new WorkspaceApplyError("invalid_root", "A workspace root is required.");
  }
  let real: string;
  try {
    real = await fs.promises.realpath(path.resolve(root));
  } catch (error) {
    throw new WorkspaceApplyError("invalid_root", "The workspace root does not exist.", error);
  }
  let stat: fs.Stats;
  try {
    stat = await fs.promises.stat(real);
  } catch (error) {
    throw new WorkspaceApplyError("invalid_root", "The workspace root is unavailable.", error);
  }
  if (!stat.isDirectory()) throw new WorkspaceApplyError("invalid_root", "The workspace root is not a directory.");
  return real;
}

async function resolveStateDir(stateDir: unknown): Promise<string> {
  if (typeof stateDir !== "string" || !stateDir.trim()) {
    throw new WorkspaceApplyError("invalid_state", "A state directory is required.");
  }
  try {
    await fs.promises.mkdir(path.resolve(stateDir), { recursive: true, mode: 0o700 });
    const real = await fs.promises.realpath(path.resolve(stateDir));
    const stat = await fs.promises.stat(real);
    if (!stat.isDirectory()) throw new Error("not a directory");
    return real;
  } catch (error) {
    if (error instanceof WorkspaceApplyError) throw error;
    throw new WorkspaceApplyError("invalid_state", "The workspace state directory is not usable.", error);
  }
}

async function ensureWorkDir(stateReal: string): Promise<string> {
  const workDir = path.join(stateReal, STATE_SUBDIR);
  await fs.promises.mkdir(workDir, { recursive: true, mode: 0o700 });
  const stat = await fs.promises.lstat(workDir);
  if (stat.isSymbolicLink() || !stat.isDirectory()) {
    throw new WorkspaceApplyError("invalid_state", "The workspace state folder is not a plain directory.");
  }
  return workDir;
}

function journalPathOf(workDir: string): string {
  return path.join(workDir, JOURNAL_FILE);
}

class Journal {
  private fd: number | null;
  readonly openIds = new Set<string>();

  constructor(private readonly journalPath: string, fd: number) {
    this.fd = fd;
  }

  static open(workDir: string, rootReal: string): Journal {
    const file = journalPathOf(workDir);
    let fd: number;
    try {
      fd = fs.openSync(file, "a", 0o600);
    } catch (error) {
      throw new WorkspaceApplyError("state_failed", "Could not open the workspace apply journal.", error);
    }
    const journal = new Journal(file, fd);
    try {
      journal.writeLine({ t: "root", root: rootReal });
    } catch (error) {
      journal.close();
      throw error;
    }
    return journal;
  }

  private writeLine(line: JournalLine): void {
    if (this.fd === null) throw new WorkspaceApplyError("state_failed", "The workspace apply journal is closed.");
    try {
      const data = Buffer.from(`${JSON.stringify(line)}\n`, "utf8");
      let written = 0;
      while (written < data.length) {
        const count = fs.writeSync(this.fd, data, written, data.length - written);
        if (count <= 0) throw new Error("journal write made no progress");
        written += count;
      }
      fs.fsyncSync(this.fd);
    } catch (error) {
      throw new WorkspaceApplyError("state_failed", "Could not write the workspace apply journal.", error);
    }
  }

  appendOp(record: JournalOpRecord): void {
    this.writeLine(record);
    this.openIds.add(record.id);
  }

  done(id: string): void {
    this.writeLine({ t: "done", id });
    this.openIds.delete(id);
  }

  doneSafely(id: string): void {
    try {
      this.done(id);
    } catch (error) {
      console.warn(`[workspace_apply] could not close journal operation ${id}: ${error instanceof Error ? error.message : String(error)}`);
    }
  }

  close(): void {
    if (this.fd === null) return;
    try {
      fs.closeSync(this.fd);
    } catch {
      // Closing a journal descriptor is best-effort after the operation ended.
    }
    this.fd = null;
  }

  remove(): void {
    try {
      fs.rmSync(this.journalPath, { force: true });
    } catch (error) {
      console.warn(`[workspace_apply] could not remove the apply journal: ${error instanceof Error ? error.message : String(error)}`);
    }
  }
}

async function unlinkWithRetry(filePath: string, modeBits?: number): Promise<void> {
  await withTransientRetry(async () => {
    try {
      await fs.promises.unlink(filePath);
    } catch (error) {
      const code = errorCode(error);
      if (code === "ENOENT") return;
      if (process.platform === "win32" && modeBits !== undefined && (code === "EPERM" || code === "EACCES")) {
        try {
          await fs.promises.chmod(filePath, (modeBits & 0o7777) | 0o200);
        } catch {
          // A retry below still surfaces the original lock error when it persists.
        }
      }
      throw error;
    }
  });
}

async function removeTempFile(filePath: string): Promise<boolean> {
  try {
    await unlinkWithRetry(filePath);
    return true;
  } catch (error) {
    console.warn(`[workspace_apply] could not remove the staged file ${path.basename(filePath)}: ${error instanceof Error ? error.message : String(error)}`);
    return false;
  }
}

async function renameWithRetry(source: string, target: string): Promise<void> {
  await withTransientRetry(async () => {
    try {
      await fs.promises.rename(source, target);
    } catch (error) {
      const code = errorCode(error);
      if (process.platform === "win32" && (code === "EPERM" || code === "EACCES")) {
        try {
          const stat = await fs.promises.lstat(target);
          if (stat.isFile() && (stat.mode & 0o200) === 0) await fs.promises.chmod(target, stat.mode | 0o200);
        } catch {
          // Target may not exist; the retry reports the real failure.
        }
      }
      throw error;
    }
  });
}

async function fsyncDirectory(dir: string): Promise<void> {
  if (process.platform === "win32") return;
  try {
    const handle = await fs.promises.open(dir, "r");
    try {
      await handle.sync();
    } finally {
      await handle.close();
    }
  } catch {
    // Directory fsync is a durability hint and is not supported on every filesystem.
  }
}

function ensureDiskSpace(dir: string, neededBytes: number): void {
  if (neededBytes <= 0) return;
  try {
    const stats = fs.statfsSync(dir);
    const available = stats.bavail * stats.bsize;
    if (Number.isFinite(available) && neededBytes > available) {
      throw new WorkspaceApplyError("insufficient_space", `The workspace has ${available} bytes free, not enough for ${neededBytes}.`);
    }
  } catch (error) {
    if (error instanceof WorkspaceApplyError) throw error;
    // statfs is not available on every Node platform/filesystem.
  }
}

async function pruneEmptyParents(rootReal: string, startDir: string): Promise<void> {
  let current = startDir;
  while (current !== rootReal && isPathInside(current, rootReal)) {
    if (!isAtOwnPlace(rootReal, current)) break;
    const parent = path.dirname(current);
    if (parent === current) break;
    try {
      await fs.promises.rmdir(current);
    } catch (error) {
      const code = errorCode(error);
      if (code !== "ENOENT") break;
    }
    current = parent;
  }
}

async function pruneCreatedDirs(rootReal: string, createdDirs: readonly string[]): Promise<void> {
  for (let index = createdDirs.length - 1; index >= 0; index -= 1) {
    const dir = createdDirs[index]!;
    if (!isAtOwnPlace(rootReal, dir)) continue;
    try {
      await fs.promises.rmdir(dir);
    } catch {
      // A folder that gained an entry is not ours to remove.
    }
  }
}

function replacementMode(entry: ValidatedEntry, existing: Probe | null): number | undefined {
  if (process.platform === "win32") return undefined;
  if (!existing || !existing.exists || (existing.kind !== "file" && existing.kind !== "executable")) return undefined;
  let mode = existing.modeBits & 0o777;
  if (entry.kind === "executable") {
    let exec = (mode & 0o444) >> 2;
    if (!exec) exec = 0o100;
    mode = (mode & ~0o111) | exec;
  } else {
    mode &= ~0o111;
  }
  return mode;
}

function openModeFor(entry: ValidatedEntry): number {
  return entry.kind === "executable" ? 0o777 : 0o666;
}

async function linkTypeForTarget(parentPath: string, target: string): Promise<"dir" | "file" | undefined> {
  if (process.platform !== "win32") return undefined;
  try {
    const candidate = path.resolve(parentPath, target);
    const stat = await fs.promises.stat(candidate);
    return stat.isDirectory() ? "dir" : "file";
  } catch {
    return "file";
  }
}

async function discardStaged(journal: Journal, staged: Staged): Promise<void> {
  const removed = await removeTempFile(staged.tempPath);
  if (removed) journal.doneSafely(staged.id);
}

function isWindowsSymlinkUnsupported(error: unknown): boolean {
  const code = errorCode(error);
  return code === "EPERM"
    || code === "EACCES"
    || code === "ENOTSUP"
    || code === "ENOSYS"
    || code === "EINVAL"
    || code === "UNKNOWN";
}

async function writeWindowsLinkPlaceholder(tempPath: string, target: string): Promise<void> {
  const bytes = Buffer.from(target, "utf8");
  let handle: fs.promises.FileHandle | null = null;
  try {
    handle = await fs.promises.open(tempPath, "wx", 0o666);
    let written = 0;
    while (written < bytes.length) {
      const result = await handle.write(bytes, written, bytes.length - written, written);
      if (!result.bytesWritten) throw new Error("placeholder write made no progress");
      written += result.bytesWritten;
    }
    await handle.sync();
  } finally {
    if (handle) await handle.close().catch(() => undefined);
  }
}

async function stageEntry(
  change: PreparedChange,
  parentPath: string,
  existing: Probe | null,
  options: ApplyWorkspaceChangesOptions,
  rootReal: string,
  journal: Journal,
  lineEnding: "lf" | "crlf" | null,
): Promise<Staged> {
  const entry = change.next!;
  const id = randomUUID();
  const tempPath = path.join(parentPath, `${TEMP_PREFIX}${id}${TEMP_SUFFIX}`);
  const tempRel = toWorkspaceRelative(rootReal, tempPath);
  journal.appendOp({ t: "op", id, op: "stage", path: change.path, temp: tempRel });

  let removed = false;
  const cleanup = async (): Promise<void> => {
    if (removed) return;
    removed = await removeTempFile(tempPath);
    if (removed) journal.doneSafely(id);
  };

  if (entry.kind === "symlink") {
    try {
      const type = await linkTypeForTarget(parentPath, entry.target!);
      await fs.promises.symlink(entry.target!, tempPath, type);
      return { id, tempPath, symlinkFallback: false };
    } catch (error) {
      if (process.platform === "win32" && isWindowsSymlinkUnsupported(error)) {
        try {
          // Windows without Developer Mode/admin cannot create links. Keep the
          // target as a Git-style placeholder file so the batch still lands and
          // the host intent sidecar lets the index report the same link.
          await writeWindowsLinkPlaceholder(tempPath, entry.target!);
          return { id, tempPath, symlinkFallback: true };
        } catch (fallbackError) {
          await cleanup();
          throw new WorkspaceApplyError("write_failed", `Could not stage the link for ${change.path}.`, fallbackError);
        }
      }
      await cleanup();
      throw new WorkspaceApplyError("write_failed", `Could not stage the link for ${change.path}.`, error);
    }
  }

  let handle: fs.promises.FileHandle | null = null;
  try {
    const convertLines = lineEnding !== null && entry.textHash !== undefined;
    ensureDiskSpace(parentPath, convertLines && lineEnding === "crlf" ? entry.size * 2 : entry.size);
    const replacement = replacementMode(entry, existing);
    const mode = replacement !== undefined ? 0o600 : openModeFor(entry);
    try {
      handle = await fs.promises.open(tempPath, "wx", mode);
    } catch (error) {
      const code = errorCode(error);
      if (code === "ENOSPC" || code === "EDQUOT") {
        throw new WorkspaceApplyError("insufficient_space", `No room to stage ${change.path}.`, error);
      }
      throw new WorkspaceApplyError("write_failed", `Could not create the staged file for ${change.path}.`, error);
    }
    const hash = createHash("sha256");
    const textHash = convertLines && entry.textHash !== undefined ? createHash("sha256") : null;
    let pendingCr = false;
    const transformChunk = (chunk: Buffer): Buffer => {
      if (!textHash || lineEnding === null) return chunk;
      let data = chunk;
      if (pendingCr) data = Buffer.concat([Buffer.from([13]), data]);
      pendingCr = data.length > 0 && data[data.length - 1] === 13;
      if (pendingCr) data = data.subarray(0, data.length - 1);
      const lf = data.length > 0 ? Buffer.from(data.toString("latin1").replace(/\r\n/g, "\n"), "latin1") : Buffer.alloc(0);
      if (lf.length > 0) textHash.update(lf);
      if (lineEnding === "crlf" && lf.length > 0) {
        return Buffer.from(lf.toString("latin1").replace(/\n/g, "\r\n"), "latin1");
      }
      return lf;
    };
    let writeOffset = 0;
    const writeOut = async (out: Buffer): Promise<void> => {
      let written = 0;
      while (written < out.length) {
        let result: { bytesWritten: number };
        try {
          result = await handle!.write(out, written, out.length - written, writeOffset + written);
        } catch (error) {
          const code = errorCode(error);
          if (code === "ENOSPC" || code === "EDQUOT") {
            throw new WorkspaceApplyError("insufficient_space", `The disk filled while staging ${change.path}.`, error);
          }
          throw new WorkspaceApplyError("write_failed", `Could not write the staged file for ${change.path}.`, error);
        }
        if (!result.bytesWritten) {
          throw new WorkspaceApplyError("write_failed", `The staged file for ${change.path} stopped accepting bytes.`);
        }
        written += result.bytesWritten;
      }
      writeOffset += out.length;
    };
    let offset = 0;
    while (offset < entry.size) {
      const length = Math.min(WORKSPACE_CHUNK_BYTES, entry.size - offset);
      let chunk: unknown;
      try {
        chunk = await options.read(change.rawNext!, offset, length);
      } catch (error) {
        throw new WorkspaceApplyError("read_failed", `Reading ${change.path} failed at byte ${offset}.`, error);
      }
      if (!Buffer.isBuffer(chunk)) {
        throw new WorkspaceApplyError("read_failed", `Reading ${change.path} did not return bytes.`);
      }
      if (chunk.length !== length) {
        throw new WorkspaceApplyError("read_failed", `Reading ${change.path} returned ${chunk.length} bytes at byte ${offset}, expected ${length}.`);
      }
      hash.update(chunk);
      const out = transformChunk(chunk);
      if (out.length > 0) await writeOut(out);
      offset += length;
    }
    if (textHash && pendingCr) {
      const tail = Buffer.from([13]);
      textHash.update(tail);
      await writeOut(tail);
    }
    const digest = hash.digest("hex");
    if (digest !== entry.sha256) {
      throw new WorkspaceApplyError("hash_mismatch", `${change.path} arrived with sha256 ${digest}, expected ${entry.sha256}.`);
    }
    if (textHash && entry.textHash !== undefined && textHash.digest("hex") !== entry.textHash) {
      throw new WorkspaceApplyError("hash_mismatch", `${change.path} arrived with a text hash that does not match its bytes.`);
    }
    if (replacement !== undefined && process.platform !== "win32") await handle.chmod(replacement);
    await handle.sync();
    await handle.close();
    handle = null;
    return { id, tempPath, symlinkFallback: false };
  } catch (error) {
    if (handle) {
      try {
        await handle.close();
      } catch {
        // The staging failure is already being reported.
      }
    }
    await cleanup();
    throw error;
  }
}



async function applyWrite(
  change: PreparedChange,
  options: ApplyWorkspaceChangesOptions,
  rootReal: string,
  journal: Journal,
  hostIntents: HostIntentContext,
  lineEnding: "lf" | "crlf" | null,
): Promise<"applied" | "stale"> {
  const next = change.next!;
  const initial = await inspectDestination(rootReal, change.segments, hostIntents.get(change.path));
  if (initial.status === "blocked") return "stale";

  const rememberCurrent = (probe: Probe): void => {
    hostIntents.remember(change.path, next, probe.exists && probe.kind === "symlink" && probe.symlinkFallback === true);
    if (next.kind !== "file") hostIntents.flush();
  };
  let initialProbe: Probe = { exists: false };
  let initialIdentities: DirIdentity[] | null = null;
  let parentMissing = initial.status === "missing-parent";
  if (initial.status === "ok") {
    initialProbe = initial.probe;
    initialIdentities = initial.identities;
    if (initialProbe.exists) {
      if (initial.lookup.exactName && matchesEntry(next, initialProbe)) {
        rememberCurrent(initialProbe);
        return "applied";
      }
      if (!matchesEntry(change.expected, initialProbe)) return "stale";
      if (initial.lookup.exactName && matchesEntry(next, initialProbe)) {
        rememberCurrent(initialProbe);
        return "applied";
      }
    } else if (!matchesEntry(change.expected, initialProbe)) {
      return "stale";
    }
  } else {
    // Missing parent means the destination is absent.
    if (change.expected !== null) return "stale";
  }
  if (parentMissing && change.expected !== null) return "stale";

  const createdDirs: string[] = [];
  const parents = await resolveParents(rootReal, change.segments, true, createdDirs);
  if (!parents.ok) {
    await pruneCreatedDirs(rootReal, createdDirs);
    return "stale";
  }
  if (initialIdentities && !dirIdentitiesEqual(initialIdentities, parents.identities)) {
    await pruneCreatedDirs(rootReal, createdDirs);
    return "stale";
  }

  let staged: Staged;
  try {
    staged = await stageEntry(
      change,
      parents.parentPath,
      initialProbe.exists ? initialProbe : null,
      options,
      rootReal,
      journal,
      lineEnding,
    );
  } catch (error) {
    await pruneCreatedDirs(rootReal, createdDirs);
    throw error;
  }

  const fresh = await inspectDestination(rootReal, change.segments, hostIntents.get(change.path));
  if (fresh.status !== "ok" || !dirIdentitiesEqual(parents.identities, fresh.identities)) {
    await discardStaged(journal, staged);
    await pruneCreatedDirs(rootReal, createdDirs);
    return "stale";
  }
  if (fresh.lookup.actualName !== null && fresh.lookup.exactName && matchesEntry(next, fresh.probe)) {
    // A retry or a concurrent identical write already put the desired bytes in place.
    rememberCurrent(fresh.probe);
    await discardStaged(journal, staged);
    return "applied";
  }
  if (fresh.lookup.actualName === null) {
    if (change.expected !== null) {
      await discardStaged(journal, staged);
      await pruneCreatedDirs(rootReal, createdDirs);
      return "stale";
    }
  } else if (!fresh.probe.exists) {
    await discardStaged(journal, staged);
    await pruneCreatedDirs(rootReal, createdDirs);
    return "stale";
  } else {
    if (change.expected === null) {
      await discardStaged(journal, staged);
      await pruneCreatedDirs(rootReal, createdDirs);
      return "stale";
    }
    if (!matchesEntry(change.expected, fresh.probe)) {
      await discardStaged(journal, staged);
      await pruneCreatedDirs(rootReal, createdDirs);
      return "stale";
    }
    if (
      !initialProbe.exists
      || initialProbe.actualName !== fresh.probe.actualName
      || initialProbe.exactName !== fresh.lookup.exactName
      || !fileIdentityEqual(initialProbe.identity, fresh.probe.identity)
    ) {
      await discardStaged(journal, staged);
      await pruneCreatedDirs(rootReal, createdDirs);
      return "stale";
    }
  }

  const destinationName = change.segments[change.segments.length - 1]!;
  if (fresh.lookup.exactName || fresh.lookup.actualName === null) {
    const destination = path.join(fresh.parentPath, destinationName);
    try {
      await renameWithRetry(staged.tempPath, destination);
    } catch (error) {
      await discardStaged(journal, staged);
      throw new WorkspaceApplyError("write_failed", `Could not replace ${change.path}.`, error);
    }
    journal.doneSafely(staged.id);
    hostIntents.remember(change.path, next, staged.symlinkFallback === true);
    if (next.kind !== "file") hostIntents.flush();
    await fsyncDirectory(fresh.parentPath);
    return "applied";
  }

  // Case/Unicode-only rename on a case-insensitive filesystem: move the old
  // spelling aside first, then rename the staged entry into the new spelling.
  if (!hostFoldsCase() || fresh.lookup.actualName === null) {
    await discardStaged(journal, staged);
    await pruneCreatedDirs(rootReal, createdDirs);
    return "stale";
  }
  const oldPath = path.join(fresh.parentPath, fresh.lookup.actualName);
  const requestedPath = path.join(fresh.parentPath, destinationName);
  const tombId = randomUUID();
  const tombPath = path.join(fresh.parentPath, `${TEMP_PREFIX}old-${tombId}${TEMP_SUFFIX}`);
  const oldRel = toWorkspaceRelative(rootReal, oldPath);
  const requestedRel = toWorkspaceRelative(rootReal, requestedPath);
  const tombRel = toWorkspaceRelative(rootReal, tombPath);
  journal.appendOp({ t: "op", id: tombId, op: "tombstone", from: oldRel, to: requestedRel, tombstone: tombRel });
  try {
    await renameWithRetry(oldPath, tombPath);
  } catch (error) {
    await discardStaged(journal, staged);
    journal.doneSafely(tombId);
    throw new WorkspaceApplyError("write_failed", `Could not move the old spelling of ${change.path} aside.`, error);
  }
  try {
    await renameWithRetry(staged.tempPath, requestedPath);
  } catch (error) {
    try {
      await renameWithRetry(tombPath, oldPath);
      journal.doneSafely(tombId);
    } catch {
      // Recovery will restore the tombstone on the next apply.
    }
    await discardStaged(journal, staged);
    throw new WorkspaceApplyError("write_failed", `Could not replace ${change.path}.`, error);
  }
  const removedTomb = await removeTempFile(tombPath);
  journal.doneSafely(staged.id);
  if (removedTomb) journal.doneSafely(tombId);
  hostIntents.remember(change.path, next, staged.symlinkFallback === true);
  if (next.kind !== "file") hostIntents.flush();
  await fsyncDirectory(fresh.parentPath);
  return "applied";
}

async function applyDelete(
  change: PreparedChange,
  rootReal: string,
  journal: Journal,
  hostIntents: HostIntentContext,
): Promise<"applied" | "stale"> {
  const initial = await inspectDestination(rootReal, change.segments, hostIntents.get(change.path));
  if (initial.status === "blocked") return "stale";
  if (initial.status === "missing-parent" || !initial.probe.exists) {
    hostIntents.remove(change.path);
    return "applied";
  }
  if (!initial.lookup.exactName) return "stale";
  if (!matchesEntry(change.expected, initial.probe)) return "stale";
  if (initial.probe.kind === "directory" || initial.probe.kind === "other") return "stale";

  const id = randomUUID();
  journal.appendOp({ t: "op", id, op: "delete", path: change.path });

  const fresh = await inspectDestination(rootReal, change.segments, hostIntents.get(change.path));
  if (fresh.status === "blocked") {
    journal.doneSafely(id);
    return "stale";
  }
  if (fresh.status === "missing-parent" || !fresh.probe.exists) {
    journal.doneSafely(id);
    hostIntents.remove(change.path);
    return "applied";
  }
  if (
    !dirIdentitiesEqual(initial.identities, fresh.identities)
    || fresh.lookup.actualName !== initial.lookup.actualName
    || fresh.lookup.exactName !== initial.lookup.exactName
    || !fileIdentityEqual(initial.probe.identity, fresh.probe.identity)
    || !matchesEntry(change.expected, fresh.probe)
  ) {
    journal.doneSafely(id);
    return "stale";
  }
  const targetPath = path.join(fresh.parentPath, fresh.lookup.actualName!);
  try {
    await unlinkWithRetry(targetPath, fresh.probe.modeBits);
  } catch (error) {
    journal.doneSafely(id);
    throw new WorkspaceApplyError("write_failed", `Could not delete ${change.path}.`, error);
  }
  await pruneEmptyParents(rootReal, fresh.parentPath);
  journal.doneSafely(id);
  hostIntents.remove(change.path);
  await fsyncDirectory(fresh.parentPath);
  return "applied";
}

async function cleanupRecoveredStage(rootReal: string, tempRelative: string): Promise<void> {
  let target: { absolute: string; segments: string[] };
  try {
    target = workspaceAbsolute(rootReal, tempRelative);
  } catch {
    throw new WorkspaceApplyError("state_failed", "The apply journal has an unsafe staged path.");
  }
  const parents = await resolveParents(rootReal, target.segments, false);
  if (!parents.ok) return;
  const names = await listDirectory(parents.parentPath);
  const base = target.segments[target.segments.length - 1]!;
  if (!names.includes(base)) return;
  const absolute = path.join(parents.parentPath, base);
  let stat: fs.Stats;
  try {
    stat = await fs.promises.lstat(absolute);
  } catch (error) {
    if (errorCode(error) === "ENOENT") return;
    throw new WorkspaceApplyError("state_failed", "Could not inspect a staged file from a previous apply.", error);
  }
  if (!stat.isFile() && !stat.isSymbolicLink()) return;
  try {
    await unlinkWithRetry(absolute, stat.mode & 0o7777);
  } catch (error) {
    throw new WorkspaceApplyError("state_failed", "Could not clean a staged file from a previous apply.", error);
  }
}

async function cleanupRecoveredTombstone(
  rootReal: string,
  op: Extract<JournalOpRecord, { op: "tombstone" }>,
): Promise<void> {
  let from: { segments: string[] };
  let to: { segments: string[] };
  let tomb: { absolute: string; segments: string[] };
  try {
    from = { segments: parseWorkspacePath(op.from) };
    to = { segments: parseWorkspacePath(op.to) };
    tomb = workspaceAbsolute(rootReal, op.tombstone);
  } catch {
    throw new WorkspaceApplyError("state_failed", "The apply journal has an unsafe tombstone path.");
  }
  const tombBase = tomb.segments[tomb.segments.length - 1]!;
  const fromBase = from.segments[from.segments.length - 1]!;
  const toBase = to.segments[to.segments.length - 1]!;
  if (
    from.segments.length !== to.segments.length
    || tomb.segments.length !== to.segments.length
    || workspaceCollisionKey(from.segments.slice(0, -1)) !== workspaceCollisionKey(to.segments.slice(0, -1))
    || workspaceCollisionKey(from.segments.slice(0, -1)) !== workspaceCollisionKey(tomb.segments.slice(0, -1))
  ) {
    throw new WorkspaceApplyError("state_failed", "The apply journal has mismatched tombstone folders.");
  }
  const parents = await resolveParents(rootReal, tomb.segments, false);
  if (!parents.ok) return;
  const names = await listDirectory(parents.parentPath);
  const tombLookup = lookupName(names, tombBase);
  if (tombLookup.actualName === null) {
    if (tombLookup.aliases.length > 0) {
      throw new WorkspaceApplyError("state_failed", "A staged tombstone collides with another entry.");
    }
    return;
  }
  const requestedExists = names.includes(toBase)
    || (hostFoldsCase() && names.some((name) => foldedNameKey(name) === foldedNameKey(toBase)));
  if (requestedExists) {
    try {
      await unlinkWithRetry(path.join(parents.parentPath, tombLookup.actualName));
    } catch (error) {
      throw new WorkspaceApplyError("state_failed", "Could not discard a displaced tombstone after commit.", error);
    }
    return;
  }
  const fromExists = names.includes(fromBase)
    || (hostFoldsCase() && names.some((name) => foldedNameKey(name) === foldedNameKey(fromBase)));
  if (fromExists) {
    throw new WorkspaceApplyError("state_failed", "A tombstone cannot be restored because its original path exists.");
  }
  const tombPath = path.join(parents.parentPath, tombLookup.actualName);
  const restorePath = path.join(parents.parentPath, fromBase);
  try {
    await renameWithRetry(tombPath, restorePath);
  } catch (error) {
    throw new WorkspaceApplyError("state_failed", "Could not restore a tombstone from a previous apply.", error);
  }
}

async function recoverJournal(rootReal: string, workDir: string): Promise<void> {
  const file = journalPathOf(workDir);
  let raw: string;
  try {
    raw = await fs.promises.readFile(file, "utf8");
  } catch (error) {
    if (errorCode(error) === "ENOENT") return;
    throw new WorkspaceApplyError("state_failed", "Could not read the workspace apply journal.", error);
  }
  const ops = new Map<string, JournalOpRecord>();
  let journalRoot: string | null = null;
  for (const line of raw.split("\n")) {
    if (!line.trim()) continue;
    let parsed: JournalLine;
    try {
      parsed = JSON.parse(line) as JournalLine;
    } catch {
      continue;
    }
    if (!parsed || typeof parsed !== "object" || typeof (parsed as { t?: unknown }).t !== "string") continue;
    if (parsed.t === "root") {
      if (journalRoot !== null && journalRoot !== parsed.root) {
        throw new WorkspaceApplyError("state_failed", "The apply journal belongs to more than one workspace.");
      }
      journalRoot = parsed.root;
      continue;
    }
    if (journalRoot === null) continue;
    if (parsed.t === "op" && typeof parsed.id === "string") {
      if (parsed.op === "stage" && typeof parsed.temp === "string") ops.set(parsed.id, parsed);
      else if (parsed.op === "delete") ops.set(parsed.id, parsed);
      else if (parsed.op === "tombstone" && typeof parsed.from === "string" && typeof parsed.to === "string" && typeof parsed.tombstone === "string") {
        ops.set(parsed.id, parsed);
      }
    } else if (parsed.t === "done" && typeof parsed.id === "string") {
      ops.delete(parsed.id);
    }
  }
  if (journalRoot !== null && journalRoot !== rootReal) {
    throw new WorkspaceApplyError("state_failed", "The apply journal belongs to another workspace root.");
  }
  for (const op of ops.values()) {
    if (op.op === "stage") await cleanupRecoveredStage(rootReal, op.temp);
    else if (op.op === "tombstone") await cleanupRecoveredTombstone(rootReal, op);
  }
  try {
    await fs.promises.rm(file, { force: true });
  } catch (error) {
    throw new WorkspaceApplyError("state_failed", "Could not clear the recovered workspace apply journal.", error);
  }
}

function lineEndingFor(
  entry: ValidatedEntry | null,
  mode: WorkspaceTextMode | undefined,
): "lf" | "crlf" | null {
  if (!entry || entry.kind === "symlink" || entry.textHash === undefined || !mode?.text) return null;
  if (mode.eol === "lf" || mode.eol === "crlf") return mode.eol;
  return process.platform === "win32" ? "crlf" : "lf";
}

const applyLocks = new Map<string, Promise<void>>();

async function withApplyLock<T>(key: string, run: () => Promise<T>): Promise<T> {
  const previous = applyLocks.get(key) ?? Promise.resolve();
  let release!: () => void;
  const gate = new Promise<void>((resolve) => {
    release = resolve;
  });
  const queued = previous.then(() => gate);
  applyLocks.set(key, queued);
  await previous;
  try {
    return await run();
  } finally {
    release();
    if (applyLocks.get(key) === queued) applyLocks.delete(key);
  }
}

export async function applyWorkspaceChanges(
  options: ApplyWorkspaceChangesOptions,
): Promise<ApplyWorkspaceChangesResult> {
  if (!options || typeof options !== "object") {
    throw new WorkspaceApplyError("invalid_options", "Apply workspace options are required.");
  }
  if (typeof options.read !== "function") {
    throw new WorkspaceApplyError("invalid_options", "A read callback is required.");
  }
  if (!Array.isArray(options.changes)) {
    throw new WorkspaceApplyError("invalid_change", "Workspace changes must be an array.");
  }
  const rootReal = await resolveRoot(options.root);
  const stateReal = await resolveStateDir(options.stateDir);
  if (stateReal === rootReal) {
    throw new WorkspaceApplyError("invalid_state", "The state directory must be separate from the workspace root.");
  }
  const prepared = prepareWorkspaceChanges(options.changes, options.policy, rootReal, stateReal);
  // Two runners use separate journals but can both return edits to one lane.
  // Serialize the precondition check and replacement by destination tree.
  const lockKey = hostFoldsCase() ? rootReal.normalize("NFC").toLowerCase() : rootReal;

  return await withApplyLock(lockKey, async () => {
    const workDir = await ensureWorkDir(stateReal);
    await recoverJournal(rootReal, workDir);
    const journal = Journal.open(workDir, rootReal);
    let completed = false;
    const hostIntentsEnabled = process.platform === "win32";
    const hostIntentEntries = hostIntentsEnabled ? readWorkspaceHostIntents(stateReal, rootReal).entries : {};
    let hostIntentsDirty = false;
    const hostIntents: HostIntentContext = {
      enabled: hostIntentsEnabled,
      entries: hostIntentEntries,
      get(relative) {
        return hostIntentsEnabled ? hostIntentEntries[workspaceHostIntentKey(relative)] : undefined;
      },
      remember(relative, entry, fallbackSymlink) {
        if (!hostIntentsEnabled) return;
        const key = workspaceHostIntentKey(relative);
        let intent: WorkspaceHostIntent | null;
        if (entry.kind === "executable") {
          intent = { kind: "executable", sha256: entry.sha256 };
        } else if (entry.kind === "symlink") {
          intent = fallbackSymlink && entry.target ? { kind: "symlink", target: entry.target } : null;
        } else {
          intent = { kind: "file" };
        }
        const previous = hostIntentEntries[key];
        if (intent === null) {
          if (previous !== undefined) {
            delete hostIntentEntries[key];
            hostIntentsDirty = true;
          }
          return;
        }
        const unchanged = intent.kind === "file"
          ? previous?.kind === "file"
          : intent.kind === "executable"
            ? previous?.kind === "executable" && previous.sha256 === intent.sha256
            : previous?.kind === "symlink" && previous.target === intent.target;
        if (unchanged) return;
        hostIntentEntries[key] = intent;
        hostIntentsDirty = true;
      },
      remove(relative) {
        if (!hostIntentsEnabled) return;
        const key = workspaceHostIntentKey(relative);
        if (hostIntentEntries[key] !== undefined) {
          delete hostIntentEntries[key];
          hostIntentsDirty = true;
        }
      },
      flush() {
        if (!hostIntentsEnabled || !hostIntentsDirty) return;
        try {
          writeWorkspaceHostIntents(stateReal, rootReal, hostIntentEntries);
          hostIntentsDirty = false;
        } catch (error) {
          console.warn(`[workspace_apply] could not save host file intents: ${error instanceof Error ? error.message : String(error)}`);
        }
      },
    };
    let textModes = new Map<string, WorkspaceTextMode>();
    const textPaths: string[] = [];
    for (const change of prepared) {
      if (change.next && change.next.kind !== "symlink" && change.next.textHash !== undefined) {
        textPaths.push(change.path);
      }
    }
    if (textPaths.length > 0) {
      try {
        textModes = await resolveWorkspaceTextModes(rootReal, textPaths);
      } catch (error) {
        console.warn("[workspace_apply] text mode resolution failed; writing raw bytes", error instanceof Error ? error.message : String(error));
        textModes = new Map();
      }
    }
    try {
      const statuses = new Array<"applied" | "stale" | undefined>(prepared.length);
      const deletes = prepared.filter((change) => change.next === null)
        .sort((left, right) => right.segments.length - left.segments.length);
      const writes = prepared.filter((change) => change.next !== null);
      for (const change of deletes) {
        statuses[change.index] = await applyDelete(change, rootReal, journal, hostIntents);
      }
      for (const change of writes) {
        statuses[change.index] = await applyWrite(
          change,
          options,
          rootReal,
          journal,
          hostIntents,
          lineEndingFor(change.next, textModes.get(change.path)),
        );
      }
      completed = true;
      const applied: string[] = [];
      const stale: string[] = [];
      for (const change of prepared) {
        if (statuses[change.index] === "applied") applied.push(change.path);
        else stale.push(change.path);
      }
      return { applied, stale };
    } finally {
      hostIntents.flush();
      journal.close();
      if (journal.openIds.size === 0) journal.remove();
      else if (completed) {
        // Leave a journal with unresolved cleanup for the next apply to recover.
        console.warn(`[workspace_apply] ${journal.openIds.size} journal operation(s) remain for recovery.`);
      }
    }
  });
}

/**
 * Read one bounded chunk from a source workspace file without following
 * links. The caller validates the path against the workspace policy.
 */
export async function readWorkspaceChunk(
  root: string,
  entry: WorkspaceEntry,
  offset: number,
  length: number,
): Promise<Buffer> {
  if (!entry || typeof entry !== "object" || typeof entry.path !== "string") {
    throw new WorkspaceApplyError("invalid_change", "A workspace entry with a relative path is required.");
  }
  const segments = parseWorkspacePath(entry.path);
  const validated = validateWorkspaceEntry(entry, entry.path, segments);
  if (!validated) throw new WorkspaceApplyError("invalid_change", "A workspace entry is required.");
  if (validated.kind === "symlink") {
    throw new WorkspaceApplyError("not_a_file", `${validated.path} is a symlink, not a file with bytes to read.`);
  }
  if (typeof offset !== "number" || !Number.isInteger(offset) || offset < 0) {
    throw new WorkspaceApplyError("invalid_change", "A non-negative integer offset is required.");
  }
  if (typeof length !== "number" || !Number.isInteger(length) || length < 0) {
    throw new WorkspaceApplyError("invalid_change", "A non-negative integer length is required.");
  }
  const rootReal = await resolveRoot(root);
  if (length === 0 || offset >= validated.size) return Buffer.alloc(0);

  const parents = await resolveParents(rootReal, segments, false);
  if (!parents.ok) {
    if (parents.missing) throw new WorkspaceApplyError("not_found", `${validated.path} is not in the source workspace.`);
    throw new WorkspaceApplyError("unsafe_path", `${validated.path} reaches a link or non-directory parent.`);
  }
  const names = await listDirectory(parents.parentPath);
  const base = segments[segments.length - 1]!;
  const lookup = lookupName(names, base);
  if (!lookup.exactName || lookup.actualName === null) {
    throw new WorkspaceApplyError("not_found", `${validated.path} is not in the source workspace.`);
  }
  const absolute = path.join(parents.parentPath, lookup.actualName);
  let initialStat: fs.Stats;
  try {
    initialStat = await fs.promises.lstat(absolute);
  } catch (error) {
    if (errorCode(error) === "ENOENT") throw new WorkspaceApplyError("not_found", `${validated.path} is not in the source workspace.`);
    throw new WorkspaceApplyError("read_failed", `Could not inspect ${validated.path}.`, error);
  }
  if (initialStat.isSymbolicLink() || !initialStat.isFile()) {
    throw new WorkspaceApplyError("not_a_file", `${validated.path} is not a regular file in the source workspace.`);
  }
  if (initialStat.size !== validated.size) {
    throw new WorkspaceApplyError("size_mismatch", `${validated.path} changed size in the source workspace.`);
  }
  const want = Math.min(length, WORKSPACE_CHUNK_BYTES, validated.size - offset);
  if (want <= 0) return Buffer.alloc(0);

  let handle: fs.promises.FileHandle | null = null;
  try {
    handle = await fs.promises.open(absolute, openReadFlags());
    const openedStat = await handle.stat();
    if (!openedStat.isFile() || !sameFileIdentity(initialStat, openedStat) || openedStat.size !== validated.size) {
      throw new WorkspaceApplyError("read_failed", `${validated.path} changed while it was opened.`);
    }
    const afterParents = await resolveParents(rootReal, segments, false);
    if (!afterParents.ok || !dirIdentitiesEqual(parents.identities, afterParents.identities)) {
      throw new WorkspaceApplyError("unsafe_path", `${validated.path} moved through a changed parent folder.`);
    }
    const buffer = Buffer.alloc(want);
    let read = 0;
    while (read < want) {
      const result = await handle.read(buffer, read, want - read, offset + read);
      if (result.bytesRead <= 0) break;
      read += result.bytesRead;
    }
    if (read !== want) {
      throw new WorkspaceApplyError("read_failed", `${validated.path} ended before the expected chunk.`);
    }
    let finalStat: fs.Stats;
    try {
      finalStat = await fs.promises.lstat(absolute);
    } catch (error) {
      if (errorCode(error) === "ENOENT") throw new WorkspaceApplyError("not_found", `${validated.path} disappeared while it was read.`);
      throw new WorkspaceApplyError("read_failed", `Could not recheck ${validated.path}.`, error);
    }
    if (finalStat.isSymbolicLink() || !finalStat.isFile() || !sameFileIdentity(openedStat, finalStat) || finalStat.size !== validated.size) {
      throw new WorkspaceApplyError("read_failed", `${validated.path} changed while it was read.`);
    }
    return buffer;
  } catch (error) {
    if (error instanceof WorkspaceApplyError) throw error;
    const code = errorCode(error);
    if (code === "ENOENT") throw new WorkspaceApplyError("not_found", `${validated.path} is not in the source workspace.`);
    if (code === "ELOOP") throw new WorkspaceApplyError("unsafe_path", `${validated.path} became a link.`);
    throw new WorkspaceApplyError("read_failed", `Could not read ${validated.path}.`, error);
  } finally {
    if (handle) {
      try {
        await handle.close();
      } catch {
        // Closing the read handle is best-effort after the bytes were returned.
      }
    }
  }
}
