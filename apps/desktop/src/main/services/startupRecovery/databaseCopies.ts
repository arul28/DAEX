import { execFileSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";

import {
  resolveBotsStateRoot,
  resolveMachineAdeLayout,
  resolvePersonalChatsStateRoot,
} from "../../../../../ade-cli/src/services/projects/machineLayout";
import { ProjectRegistry } from "../../../../../ade-cli/src/services/projects/projectRegistry";
import { resolveAdeLayout } from "../../../shared/adeLayout";
import type {
  DatabaseCopyDeleteResult,
  DatabaseCopyInfo,
  LocalDatabaseKind,
} from "../../../shared/types/startupRecovery";
import type { Logger } from "../logging/logger";
import {
  readRawDbCompatRecord,
  restoreRawDbCompatRecord,
  writeDbCompatRecord,
  type RawDbCompatSnapshot,
} from "../state/dbCompatRecord";
import { parseDatabaseCopyName, versionLabel, type GoBackPlan } from "./goBackPlan";
import { BRAND } from "../../../shared/brand";
import { scrubFreeTextThenCut } from "../../../shared/sentry/scrub";

/**
 * The database copies on this computer, and the two things done with them:
 * deleting one (Settings › Advanced) and putting the copies of one move back
 * ("Go back" in the "ADE could not start" window).
 *
 * Everything here is local disk. It never routes to another machine: each
 * machine keeps its own copies beside its own databases.
 */

export type LocalDatabase = {
  kind: LocalDatabaseKind;
  /** Words for a sentence: "this computer's ADE data", a project's name. */
  label: string;
  dbPath: string;
};

export const SCOUTS_DATABASE_LABEL = `your ${BRAND.NAME} Scouts`;

/**
 * Every database on this computer: the machine's, the personal chats', the
 * Scouts runtime's, and each registered project's. Reads the project registry,
 * one small file.
 */
export function listLocalDatabases(env: NodeJS.ProcessEnv = process.env): LocalDatabase[] {
  const layout = resolveMachineAdeLayout(env);
  const databases: LocalDatabase[] = [
    { kind: "machine", label: `this computer's ${BRAND.NAME} data`, dbPath: path.join(layout.adeDir, "ade.db") },
    // Personal chats run a runtime of their own on this state root.
    {
      kind: "personal",
      label: "your personal chats",
      dbPath: resolveAdeLayout(resolvePersonalChatsStateRoot(layout)).dbPath,
    },
    // DAEX Scouts run their own hidden runtime on `$ADE_HOME/bots/state`.
    {
      kind: "machine",
      label: SCOUTS_DATABASE_LABEL,
      dbPath: resolveAdeLayout(resolveBotsStateRoot(layout)).dbPath,
    },
  ];
  for (const project of new ProjectRegistry(layout).list()) {
    databases.push({
      kind: "project",
      label: project.displayName || path.basename(project.rootPath),
      dbPath: resolveAdeLayout(project.rootPath).dbPath,
    });
  }
  return databases;
}

/**
 * The files that make up one SQLite database on disk. A copy written by
 * SQLite's backup is one file, but a database kept aside by "Go back" is moved
 * as it was, journal files included, so nothing in its WAL is lost.
 */
const SIDE_FILES = ["-wal", "-shm", "-journal"] as const;

function fileSize(filePath: string): number {
  try {
    return fs.statSync(filePath).size;
  } catch {
    return 0;
  }
}

/** Newest first. Reads one folder. */
export function listDatabaseCopies(database: LocalDatabase): DatabaseCopyInfo[] {
  const directory = path.dirname(database.dbPath);
  const databaseFileName = path.basename(database.dbPath);
  let names: string[];
  try {
    names = fs.readdirSync(directory);
  } catch {
    return [];
  }
  const copies: DatabaseCopyInfo[] = [];
  for (const fileName of names) {
    const parsed = parseDatabaseCopyName(databaseFileName, fileName);
    if (!parsed) continue;
    const copyPath = path.join(directory, fileName);
    let stat: fs.Stats;
    try {
      stat = fs.statSync(copyPath);
    } catch {
      continue;
    }
    if (!stat.isFile()) continue;
    copies.push({
      path: copyPath,
      fileName,
      databaseKind: database.kind,
      databaseLabel: database.label,
      databasePath: database.dbPath,
      toVersion: parsed.toVersion,
      fromVersion: parsed.fromVersion,
      kept: parsed.kept,
      takenAt: stat.mtimeMs,
      sizeBytes: stat.size + SIDE_FILES.reduce((sum, side) => sum + fileSize(`${copyPath}${side}`), 0),
    });
  }
  return copies.sort((left, right) => right.takenAt - left.takenAt);
}

export function listAllDatabaseCopies(databases: readonly LocalDatabase[]): DatabaseCopyInfo[] {
  return databases
    .flatMap((database) => listDatabaseCopies(database))
    .sort((left, right) => right.takenAt - left.takenAt);
}

/**
 * Deletes a copy and the journal files beside it. Only a path that is a copy
 * on this computer right now: the renderer names it, so it is checked against
 * a fresh listing rather than trusted.
 */
export function deleteDatabaseCopy(args: {
  copyPath: string;
  databases: readonly LocalDatabase[];
  logger: Pick<Logger, "info" | "warn">;
}): DatabaseCopyDeleteResult {
  const listed = listAllDatabaseCopies(args.databases).find((copy) => copy.path === args.copyPath);
  if (!listed) return { deleted: false, reason: "That copy is no longer on this computer." };
  try {
    // The copy first: if it cannot go, its journal files stay with it.
    fs.rmSync(listed.path);
    for (const side of SIDE_FILES) fs.rmSync(`${listed.path}${side}`, { force: true });
  } catch (error) {
    const reason = error instanceof Error ? error.message : String(error);
    args.logger.warn("startupRecovery.database_copy_delete_failed", { copy: listed.path, error: reason });
    return { deleted: false, reason: `${BRAND.NAME} couldn't delete that copy. Close anything that has it open and try again.` };
  }
  args.logger.info("startupRecovery.database_copy_deleted", {
    copy: listed.path,
    toVersion: listed.toVersion,
    fromVersion: listed.fromVersion,
    sizeBytes: listed.sizeBytes,
  });
  return { deleted: true };
}

const RENAME_ATTEMPTS = 5;

/** Windows refuses a rename for a moment after a process lets the file go. */
function renameRetrying(from: string, to: string): void {
  for (let attempt = 1; ; attempt += 1) {
    try {
      fs.renameSync(from, to);
      return;
    } catch (error) {
      const code = (error as NodeJS.ErrnoException)?.code;
      if (attempt >= RENAME_ATTEMPTS || (code !== "EPERM" && code !== "EACCES" && code !== "EBUSY")) throw error;
      Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 50 * attempt);
    }
  }
}

function existingParts(basePath: string): string[] {
  return ["", ...SIDE_FILES].filter((side) => fs.existsSync(`${basePath}${side}`));
}

/** Moves a database and its journal files. Never onto a file that exists. */
function moveDatabaseFiles(from: string, to: string, parts: readonly string[]): void {
  const moved: string[] = [];
  try {
    for (const side of parts) {
      if (fs.existsSync(`${to}${side}`)) throw new Error(`${to}${side} already exists.`);
      renameRetrying(`${from}${side}`, `${to}${side}`);
      moved.push(side);
    }
  } catch (error) {
    for (const side of moved.reverse()) {
      try { renameRetrying(`${to}${side}`, `${from}${side}`); } catch { /* reported by the throw below */ }
    }
    throw error;
  }
}

/**
 * Where the current database is set aside: `pre-<target>-from-<running>_kept.bak`
 * (`_kept2`, … on a repeat). The `_kept` mark keeps it out of the way back and
 * out of the "superseded" cleanup; it goes a week after going back worked.
 */
function keepPathFor(dbPath: string, targetVersion: string, runningVersion: string): string {
  const base = `${dbPath}.pre-${versionLabel(targetVersion)}-from-${versionLabel(runningVersion)}_kept`;
  for (let index = 1; ; index += 1) {
    const candidate = `${base}${index === 1 ? "" : index}.bak`;
    if (existingParts(candidate).length === 0) return candidate;
  }
}

export type DatabaseRestoreResult = {
  dbPath: string;
  restoredFrom: string;
  keptAs: string | null;
  /** Captured before swap so a failed installer handoff can undo cleanly. */
  previousCompatRaw: RawDbCompatSnapshot;
};

/**
 * A restore that did not finish. `rolledBack`: every database is exactly as
 * it was before the restore began. `copyMissing`: a copy disappeared after
 * the person agreed, so nothing was moved.
 */
export class DatabaseRestoreError extends Error {
  constructor(message: string, readonly rolledBack: boolean, readonly copyMissing = false) {
    super(message);
    this.name = "DatabaseRestoreError";
  }
}

type DoneMove = {
  entry: GoBackPlan["restores"][number];
  liveParts: string[];
  keptAs: string | null;
  copyParts: string[];
  previousCompatRaw: RawDbCompatSnapshot;
};

function canonicalPath(filePath: string): string {
  try {
    return fs.realpathSync(filePath);
  } catch {
    return path.resolve(filePath);
  }
}

function findLinuxProcHolders(
  targetPaths: readonly string[],
  logger: Pick<Logger, "warn">,
): number[] | null {
  let entries: string[];
  try {
    entries = fs.readdirSync("/proc");
  } catch (error) {
    logger.warn("startupRecovery.proc_fd_scan_failed", {
      error: scrubFreeTextThenCut(error instanceof Error ? error.message : String(error), 300),
    });
    return null;
  }
  const targets = new Set<string>();
  for (const targetPath of targetPaths) {
    targets.add(path.resolve(targetPath));
    targets.add(canonicalPath(targetPath));
  }
  const holders = new Set<number>();
  for (const entry of entries) {
    if (!/^\d+$/.test(entry)) continue;
    const pid = Number(entry);
    let fds: string[];
    try {
      fds = fs.readdirSync(`/proc/${entry}/fd`);
    } catch {
      continue;
    }
    for (const fd of fds) {
      try {
        const rawLink = fs.readlinkSync(`/proc/${entry}/fd/${fd}`).replace(/ \(deleted\)$/, "");
        if (targets.has(rawLink) || targets.has(canonicalPath(rawLink))) {
          holders.add(pid);
          break;
        }
      } catch {
        // fd closed or unreadable
      }
    }
  }
  return [...holders];
}

function parseLsofPids(stdout: string | Buffer | null | undefined): number[] {
  if (!stdout) return [];
  const text = Buffer.isBuffer(stdout) ? stdout.toString("utf8") : stdout;
  const pids = new Set<number>();
  for (const line of text.split(/\r?\n/)) {
    const pid = Number(line.trim());
    if (Number.isInteger(pid) && pid > 0) pids.add(pid);
  }
  return [...pids];
}

/**
 * On POSIX, `rename(2)` succeeds even while a stray local process still holds
 * `ade.db` or its WAL/SHM open — which would let that process keep writing
 * into the moved file or corrupt WAL recovery. Detect live holders before
 * moving any files. On Windows, the OS itself refuses renaming open files.
 */
export function findOpenDatabaseHolders(
  filePaths: readonly string[],
  logger: Pick<Logger, "warn">,
  platform: NodeJS.Platform = process.platform,
): number[] {
  if (platform === "win32") return [];
  const existing = filePaths.filter((filePath) => fs.existsSync(filePath));
  if (existing.length === 0) return [];
  let procChecked = false;
  if (platform === "linux") {
    const procHolders = findLinuxProcHolders(existing, logger);
    if (procHolders !== null) {
      procChecked = true;
      if (procHolders.length > 0) return procHolders;
    }
  }
  const lsofBin = platform === "darwin" ? "/usr/sbin/lsof" : "lsof";
  try {
    const stdout = execFileSync(lsofBin, ["-t", "--", ...existing], {
      encoding: "utf8",
      timeout: 3000,
      stdio: ["ignore", "pipe", "pipe"],
      windowsHide: true,
    });
    return parseLsofPids(stdout);
  } catch (error) {
    const errObj = error as { status?: unknown; code?: unknown; stdout?: string | Buffer } | null;
    // `lsof` exits 1 when no process holds any file OR when one file disappeared
    // between `existsSync` and `lsof` while another IS still held open (in which
    // case `stdout` still contains the live holder PIDs!). Always parse stdout first.
    if (errObj?.status === 1) {
      return parseLsofPids(errObj.stdout);
    }
    if (!procChecked || errObj?.code !== "ENOENT") {
      logger.warn("startupRecovery.database_holder_check_unavailable", {
        platform,
        error: scrubFreeTextThenCut(error instanceof Error ? error.message : String(error), 300),
      });
    }
    return [];
  }
}

function findLiveDatabaseHolders(
  dbPaths: readonly string[],
  logger: Pick<Logger, "warn">,
  checkOpenHolders?: (paths: readonly string[]) => readonly number[],
): { paths: string[]; holders: readonly number[] } {
  const paths = dbPaths.flatMap((dbPath) => existingParts(dbPath).map((side) => `${dbPath}${side}`));
  const check = checkOpenHolders ?? ((targets) => findOpenDatabaseHolders(targets, logger));
  return { paths, holders: check(paths) };
}

/**
 * Puts back the copies of a go-back plan, all or nothing. Every process that
 * has these files open must be stopped first; on Windows a held file makes a
 * rename fail, and on POSIX we explicitly probe for open file descriptors
 * before renaming.
 *
 * Moves only, never copies or overwrites (T3 #20906): the current database,
 * even one ADE cannot open, is set aside whole (journal files too), then the
 * copy takes its place. Renames are instant and need no free space, so a large
 * project does not stall the install that waits on this. When one database
 * fails to move (or its compat record fails to write), every database already
 * moved is moved back, and the error says whether that worked. Records are
 * written only once every move is done.
 */
export function restoreDatabaseCopies(args: {
  plan: GoBackPlan;
  runningVersion: string;
  /** The target build's `dbCompat`: the level of the older files put back. */
  targetLevel: number;
  logger: Logger;
  /** Injected in tests; defaults to POSIX open-FD detection (`findOpenDatabaseHolders`). */
  checkOpenHolders?: (paths: readonly string[]) => readonly number[];
  /** Injected in tests; defaults to `writeDbCompatRecord`. */
  writeCompatRecord?: typeof writeDbCompatRecord;
}): DatabaseRestoreResult[] {
  const { plan, runningVersion, targetLevel, logger } = args;
  const writeCompat = args.writeCompatRecord ?? writeDbCompatRecord;
  for (const entry of plan.restores) {
    if (!fs.existsSync(entry.copy.path)) {
      logger.warn("startupRecovery.database_copy_missing", {
        dbPath: scrubFreeTextThenCut(entry.dbPath, 300),
        copy: scrubFreeTextThenCut(entry.copy.path, 300),
      });
      throw new DatabaseRestoreError(`The copy of ${entry.label} is gone: ${entry.copy.path}`, true, true);
    }
  }
  const holderCheck = findLiveDatabaseHolders(
    plan.restores.map((entry) => entry.dbPath),
    logger,
    args.checkOpenHolders,
  );
  if (holderCheck.holders.length > 0) {
    logger.warn("startupRecovery.database_held_open", {
      pids: holderCheck.holders,
      pathCount: holderCheck.paths.length,
    });
    throw new DatabaseRestoreError(
      `${BRAND.NAME} couldn't put your data back because another process (PID ${holderCheck.holders.join(", ")}) still has a database open.`,
      true,
    );
  }
  const previousCompatByPath = new Map<string, RawDbCompatSnapshot>();
  for (const entry of plan.restores) {
    const snapshot = readRawDbCompatRecord(entry.dbPath, logger);
    if (snapshot.kind === "unreadable") {
      logger.error("startupRecovery.database_compat_unreadable", {
        dbPath: scrubFreeTextThenCut(entry.dbPath, 300),
      });
      throw new DatabaseRestoreError(
        `${BRAND.NAME} couldn't read the compatibility record for ${entry.label}, so it refused to swap your data.`,
        true,
      );
    }
    previousCompatByPath.set(entry.dbPath, snapshot);
  }
  const done: DoneMove[] = [];
  for (const entry of plan.restores) {
    const { dbPath } = entry;
    const liveParts = existingParts(dbPath);
    const copyParts = existingParts(entry.copy.path);
    const keptAs = liveParts.length > 0 ? keepPathFor(dbPath, plan.targetVersion, runningVersion) : null;
    const previousCompatRaw = previousCompatByPath.get(dbPath) ?? { kind: "absent" };
    try {
      if (keptAs) moveDatabaseFiles(dbPath, keptAs, liveParts);
      try {
        moveDatabaseFiles(entry.copy.path, dbPath, copyParts);
      } catch (error) {
        if (keptAs) moveDatabaseFiles(keptAs, dbPath, liveParts);
        throw error;
      }
      logger.info("startupRecovery.database_moved", { dbPath, keptAs, restoredFrom: entry.copy.path });
      done.push({ entry, liveParts, keptAs, copyParts, previousCompatRaw });
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      const rolledBack = undoMoves(done, logger);
      logger.error("startupRecovery.database_restore_failed", {
        dbPath: scrubFreeTextThenCut(dbPath, 300),
        copy: scrubFreeTextThenCut(entry.copy.path, 300),
        movedBefore: done.length,
        rolledBack,
        error: scrubFreeTextThenCut(message, 300),
      });
      throw new DatabaseRestoreError(`${BRAND.NAME} couldn't move ${entry.label}: ${message}`, rolledBack);
    }
  }
  const results: DatabaseRestoreResult[] = [];
  const writtenCompat: DoneMove[] = [];
  try {
    for (const move of done) {
      const { entry, keptAs, previousCompatRaw } = move;
      // The target opens it next. `cleanOpen: false`: it has not opened it yet,
      // so its one-day clock starts at that open, not now. The file is the
      // target's own copy now, so it is recorded at the target's level, not at
      // the level of the build that is leaving.
      writeCompat(entry.dbPath, plan.targetVersion, logger, new Date(), {
        cleanOpen: false,
        restoredLevel: targetLevel,
        throwOnFailure: true,
      });
      writtenCompat.push(move);
      logger.info("startupRecovery.database_restored", {
        dbPath: entry.dbPath,
        restoredFrom: entry.copy.path,
        keptAs,
        takenAt: new Date(entry.copy.takenAt).toISOString(),
      });
      results.push({ dbPath: entry.dbPath, restoredFrom: entry.copy.path, keptAs, previousCompatRaw });
    }
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    let compatRestored = true;
    for (const move of [...writtenCompat].reverse()) {
      if (!restoreRawDbCompatRecord(move.entry.dbPath, move.previousCompatRaw, logger)) {
        compatRestored = false;
      }
    }
    const movesRolledBack = undoMoves(done, logger);
    const rolledBack = compatRestored && movesRolledBack;
    logger.error("startupRecovery.database_compat_write_failed", {
      rolledBack,
      error: scrubFreeTextThenCut(message, 300),
    });
    throw new DatabaseRestoreError(
      `${BRAND.NAME} couldn't record the restored database version: ${message}`,
      rolledBack,
    );
  }
  return results;
}

/**
 * Reverses a completed `restoreDatabaseCopies` call — used when the native
 * installer handoff fails right after `beforeInstall` swapped the older DBs
 * into place, so the still-running newer build does not reopen older files.
 * Returns `true` when every database and its compat record were restored back.
 */
export function undoDatabaseRestore(args: {
  restored: readonly DatabaseRestoreResult[];
  logger: Logger;
  checkOpenHolders?: (paths: readonly string[]) => readonly number[];
}): boolean {
  const { restored, logger } = args;
  if (restored.length === 0) return true;
  const holderCheck = findLiveDatabaseHolders(
    restored.map((entry) => entry.dbPath),
    logger,
    args.checkOpenHolders,
  );
  if (holderCheck.holders.length > 0) {
    logger.error("startupRecovery.database_undo_held_open", {
      pids: holderCheck.holders,
      pathCount: holderCheck.paths.length,
    });
    return false;
  }
  let ok = true;
  for (const entry of [...restored].reverse()) {
    try {
      const restoredParts = existingParts(entry.dbPath);
      if (restoredParts.length > 0) {
        moveDatabaseFiles(entry.dbPath, entry.restoredFrom, restoredParts);
      }
      if (entry.keptAs) {
        const keptParts = existingParts(entry.keptAs);
        if (keptParts.length > 0) {
          try {
            moveDatabaseFiles(entry.keptAs, entry.dbPath, keptParts);
          } catch (moveBackError) {
            if (restoredParts.length > 0) {
              try {
                moveDatabaseFiles(entry.restoredFrom, entry.dbPath, restoredParts);
              } catch (compError) {
                logger.error("startupRecovery.database_undo_compensation_failed", {
                  dbPath: scrubFreeTextThenCut(entry.dbPath, 300),
                  error: scrubFreeTextThenCut(compError instanceof Error ? compError.message : String(compError), 300),
                });
              }
            }
            throw moveBackError;
          }
        }
      }
      if (!restoreRawDbCompatRecord(entry.dbPath, entry.previousCompatRaw, logger)) {
        ok = false;
      }
      logger.info("startupRecovery.database_restore_rolled_forward", {
        dbPath: entry.dbPath,
        restoredFrom: entry.restoredFrom,
        keptAs: entry.keptAs,
      });
    } catch (error) {
      ok = false;
      logger.error("startupRecovery.database_restore_roll_forward_failed", {
        dbPath: scrubFreeTextThenCut(entry.dbPath, 300),
        error: scrubFreeTextThenCut(error instanceof Error ? error.message : String(error), 300),
      });
    }
  }
  return ok;
}

/** Moves finished databases back, newest first. True when all of them went back. */
function undoMoves(done: readonly DoneMove[], logger: Logger): boolean {
  let ok = true;
  for (const move of [...done].reverse()) {
    try {
      moveDatabaseFiles(move.entry.dbPath, move.entry.copy.path, move.copyParts);
      if (move.keptAs) moveDatabaseFiles(move.keptAs, move.entry.dbPath, move.liveParts);
      logger.info("startupRecovery.database_move_undone", { dbPath: move.entry.dbPath });
    } catch (error) {
      ok = false;
      logger.error("startupRecovery.database_move_undo_failed", {
        dbPath: move.entry.dbPath,
        keptAs: move.keptAs,
        error: error instanceof Error ? error.message : String(error),
      });
    }
  }
  return ok;
}
