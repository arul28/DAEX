import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { pathToFileURL } from "node:url";
import { BrowserWindow, ipcMain, type IpcMainEvent, type IpcMainInvokeEvent } from "electron";

import {
  ORIGIN_MIGRATE_MODE_ARGV_PREFIX,
  ORIGIN_MIGRATE_RUN_ARGV_PREFIX,
  originMigrateChannels,
  type OriginMigrateImportPlan,
  type SerializedIdbDatabaseMeta,
  type SerializedIdbRecord,
} from "../../../shared/originStorageCodec";
import { captureError, captureProblem } from "../../../shared/sentry/capture";
import { scrubFreeTextThenCut } from "../../../shared/sentry/scrub";
import type { Logger } from "../logging/logger";
import { DAEX_UI_ORIGIN_MIGRATE_URL } from "./daexUiProtocol";

export const ORIGIN_MIGRATION_MARKER_FILENAME = "daex-ui-origin-migrated.json";
export const ORIGIN_MIGRATION_ATTEMPTS_FILENAME = "daex-ui-origin-migration-attempts.json";
/** Per-phase inactivity/stall timeout before aborting a hung hidden migration window. */
export const DEFAULT_ORIGIN_MIGRATION_TIMEOUT_MS = 15_000;
/** Hard wall-clock cap for actively streaming large profiles (scales on retry). */
export const DEFAULT_ORIGIN_MIGRATION_MAX_TOTAL_MS = 60_000;
export const MAX_ORIGIN_MIGRATION_ATTEMPTS = 3;
/**
 * Schema of `daex-ui-origin-migration-attempts.json`. Schema 1 counted the
 * v1.2.144-beta.4 runs that could never load the export page from inside the
 * fused `app.asar`; those records are superseded, so every such profile gets a
 * fresh set of `MAX_ORIGIN_MIGRATION_ATTEMPTS` with the fixed export page.
 */
export const ORIGIN_MIGRATION_ATTEMPTS_SCHEMA = 2;
/**
 * Name prefix of the short-lived real-file copy of `origin-migrate.html` in
 * `userData`. A fused build (`GrantFileProtocolExtraPrivileges: false`) can
 * not load a `file://` URL inside `app.asar` (`ERR_FILE_NOT_FOUND`), but it
 * loads a real file, and every `file://` URL shares the one legacy origin.
 */
export const ORIGIN_MIGRATE_STAGED_PAGE_PREFIX = ".daex-origin-migrate-";
const ORIGIN_MIGRATE_STAGED_PAGE_SUFFIX = ".html";

let activeOriginMigrationCount = 0;

/**
 * True while the one-time pre-window migration is running (including one tick
 * after hidden window teardown so `window-all-closed` on Windows/Linux cannot
 * quit Electron before the main window opens).
 */
export function isLegacyOriginMigrationInProgress(): boolean {
  return activeOriginMigrationCount > 0;
}

export type OriginMigrationAnalyticsOutcome =
  | "migrated"
  | "fresh_profile"
  | "failed"
  | "timed_out";

export type OriginMigrationMarker = {
  schema: 1;
  status: "migrated" | "fresh_profile";
  completedAt: string;
  appVersion: string;
  localStorageKeys: number;
  indexedDbDatabases: number;
  indexedDbRecords: number;
};

export type OriginMigrationAttemptsRecord = {
  schema: typeof ORIGIN_MIGRATION_ATTEMPTS_SCHEMA;
  attempts: number;
  lastAttemptAt: string;
  lastOutcome: "failed" | "timed_out";
};

export type OriginMigrationResult =
  | { outcome: "already_migrated"; marker: OriginMigrationMarker }
  | { outcome: "fresh_profile"; marker: OriginMigrationMarker }
  | { outcome: "migrated"; marker: OriginMigrationMarker }
  | { outcome: "marker_write_failed"; status: "fresh_profile" | "migrated"; marker: OriginMigrationMarker }
  | { outcome: "failed"; attempts: number; errorKind: string }
  | { outcome: "timed_out"; attempts: number }
  | { outcome: "retry_cap_reached"; attempts: number };

const WINDOWS_LOCK_RETRY_CODES = new Set(["EPERM", "EACCES", "EBUSY"]);
const ATOMIC_RENAME_MAX_ATTEMPTS = 5;

function writeJsonFileAtomicSync(filePath: string, payload: unknown): void {
  fs.mkdirSync(path.dirname(filePath), { recursive: true });
  const tempPath = `${filePath}.tmp-${process.pid}-${crypto.randomBytes(4).toString("hex")}`;
  const content = `${JSON.stringify(payload, null, 2)}\n`;
  let fd: number | null = null;
  try {
    fd = fs.openSync(tempPath, "wx", 0o600);
    fs.writeFileSync(fd, content, "utf8");
    fs.fsyncSync(fd);
    fs.closeSync(fd);
    fd = null;

    let lastRenameError: unknown = null;
    for (let attempt = 1; attempt <= ATOMIC_RENAME_MAX_ATTEMPTS; attempt += 1) {
      try {
        fs.renameSync(tempPath, filePath);
        lastRenameError = null;
        break;
      } catch (error) {
        const code = (error as NodeJS.ErrnoException)?.code;
        lastRenameError = error;
        if (!code || !WINDOWS_LOCK_RETRY_CODES.has(code) || attempt === ATOMIC_RENAME_MAX_ATTEMPTS) {
          throw error;
        }
      }
    }
    if (lastRenameError) throw lastRenameError;
  } catch (error) {
    if (fd !== null) {
      try {
        fs.closeSync(fd);
      } catch {
        // ignore close failure
      }
    }
    try {
      fs.rmSync(tempPath, { force: true });
    } catch {
      // ignore temp cleanup failure
    }
    throw error;
  }
}

export function originMigrationMarkerPath(userDataDir: string): string {
  return path.join(userDataDir, ORIGIN_MIGRATION_MARKER_FILENAME);
}

export function originMigrationAttemptsPath(userDataDir: string): string {
  return path.join(userDataDir, ORIGIN_MIGRATION_ATTEMPTS_FILENAME);
}

export function readOriginMigrationMarker(userDataDir: string): OriginMigrationMarker | null {
  try {
    const raw = fs.readFileSync(originMigrationMarkerPath(userDataDir), "utf8");
    const parsed = JSON.parse(raw) as Partial<OriginMigrationMarker>;
    if (
      parsed
      && parsed.schema === 1
      && (parsed.status === "migrated" || parsed.status === "fresh_profile")
      && typeof parsed.completedAt === "string"
    ) {
      return {
        schema: 1,
        status: parsed.status,
        completedAt: parsed.completedAt,
        appVersion: typeof parsed.appVersion === "string" ? parsed.appVersion : "",
        localStorageKeys: typeof parsed.localStorageKeys === "number" ? parsed.localStorageKeys : 0,
        indexedDbDatabases: typeof parsed.indexedDbDatabases === "number" ? parsed.indexedDbDatabases : 0,
        indexedDbRecords: typeof parsed.indexedDbRecords === "number" ? parsed.indexedDbRecords : 0,
      };
    }
    return null;
  } catch {
    return null;
  }
}

export function writeOriginMigrationMarkerAtomic(
  userDataDir: string,
  marker: OriginMigrationMarker,
): void {
  writeJsonFileAtomicSync(originMigrationMarkerPath(userDataDir), marker);
}

export function readOriginMigrationAttempts(userDataDir: string): OriginMigrationAttemptsRecord | null {
  try {
    const raw = fs.readFileSync(originMigrationAttemptsPath(userDataDir), "utf8");
    const parsed = JSON.parse(raw) as { schema?: unknown } & Partial<Omit<OriginMigrationAttemptsRecord, "schema">>;
    // Older schemas (beta.4's unloadable export page) are superseded: no record.
    if (
      parsed
      && parsed.schema === ORIGIN_MIGRATION_ATTEMPTS_SCHEMA
      && typeof parsed.attempts === "number"
      && Number.isFinite(parsed.attempts)
      && parsed.attempts >= 0
    ) {
      return {
        schema: ORIGIN_MIGRATION_ATTEMPTS_SCHEMA,
        attempts: Math.floor(parsed.attempts),
        lastAttemptAt: typeof parsed.lastAttemptAt === "string" ? parsed.lastAttemptAt : "",
        lastOutcome: parsed.lastOutcome === "timed_out" ? "timed_out" : "failed",
      };
    }
    return null;
  } catch {
    return null;
  }
}

export function recordOriginMigrationFailureAttempt(
  userDataDir: string,
  outcome: "failed" | "timed_out",
  nowIso = new Date().toISOString(),
): OriginMigrationAttemptsRecord {
  const existing = readOriginMigrationAttempts(userDataDir);
  const next: OriginMigrationAttemptsRecord = {
    schema: ORIGIN_MIGRATION_ATTEMPTS_SCHEMA,
    attempts: (existing?.attempts ?? 0) + 1,
    lastAttemptAt: nowIso,
    lastOutcome: outcome,
  };
  writeJsonFileAtomicSync(originMigrationAttemptsPath(userDataDir), next);
  return next;
}

export function clearOriginMigrationAttempts(userDataDir: string): void {
  try {
    fs.rmSync(originMigrationAttemptsPath(userDataDir), { force: true });
  } catch {
    // Best-effort cleanup of retry counter after successful migration.
  }
}

class OriginMigrationPageStageError extends Error {
  constructor(code: string) {
    // Only the errno code: the message never carries a user path.
    super(`Origin migration export page staging failed (${code})`);
    this.name = "OriginMigrationPageStageError";
  }
}

function errnoCode(error: unknown): string {
  const code = (error as NodeJS.ErrnoException)?.code;
  return typeof code === "string" && code ? code : "unknown";
}

function isStagedOriginMigratePageName(name: string): boolean {
  return name.startsWith(ORIGIN_MIGRATE_STAGED_PAGE_PREFIX) && name.endsWith(ORIGIN_MIGRATE_STAGED_PAGE_SUFFIX);
}

function reportStagedPageCleanupFailure(
  error: unknown,
  logger: Pick<Logger, "info" | "warn"> | undefined,
): void {
  const code = errnoCode(error);
  logger?.warn("ui_protocol.origin_migration_page_cleanup_failed", { code });
  captureProblem("Origin migration staged export page cleanup failed", {
    level: "warning",
    tags: { area: "ui_protocol", step: "origin_migration_page_cleanup", code },
    fingerprint: ["ui_protocol", "origin_migration_page_cleanup_failed"],
  });
}

function removeStagedOriginMigratePage(
  filePath: string,
  logger: Pick<Logger, "info" | "warn"> | undefined,
): void {
  try {
    // `recursive` enables `maxRetries`, which rides out a short Windows lock
    // while the destroyed export renderer still holds the file.
    fs.rmSync(filePath, { force: true, recursive: true, maxRetries: 3, retryDelay: 50 });
  } catch (error) {
    reportStagedPageCleanupFailure(error, logger);
  }
}

/**
 * Removes `.daex-origin-migrate-*.html` copies left in `userData` by a run that
 * crashed, was killed, or could not remove its own copy. Never throws.
 */
function removeStaleStagedOriginMigratePages(
  userDataDir: string,
  logger?: Pick<Logger, "info" | "warn">,
): void {
  let names: string[];
  try {
    names = fs.readdirSync(userDataDir);
  } catch (error) {
    if (!isMissingPathError(error)) reportStagedPageCleanupFailure(error, logger);
    return;
  }
  for (const name of names) {
    if (isStagedOriginMigratePageName(name)) {
      removeStagedOriginMigratePage(path.join(userDataDir, name), logger);
    }
  }
}

/**
 * Copies the bundled `origin-migrate.html` (Node's `fs` reads it through
 * `app.asar`) to a new owner-only real file in `userData`, and returns its path.
 */
function stageOriginMigratePage(args: { rendererRoot: string; userDataDir: string }): string {
  const sourcePath = path.join(args.rendererRoot, "origin-migrate.html");
  const stagedPath = path.join(
    args.userDataDir,
    `${ORIGIN_MIGRATE_STAGED_PAGE_PREFIX}${crypto.randomBytes(8).toString("hex")}${ORIGIN_MIGRATE_STAGED_PAGE_SUFFIX}`,
  );
  try {
    const html = fs.readFileSync(sourcePath);
    fs.mkdirSync(args.userDataDir, { recursive: true });
    fs.writeFileSync(stagedPath, html, { flag: "wx", mode: 0o600 });
  } catch (error) {
    try {
      fs.rmSync(stagedPath, { force: true });
    } catch {
      // A partial copy is swept by the next run's stale-page cleanup.
    }
    throw new OriginMigrationPageStageError(errnoCode(error));
  }
  return stagedPath;
}

export type LegacyOriginStoragePresence = "present" | "absent" | "unknown";

function isMissingPathError(error: unknown): boolean {
  const code = (error as NodeJS.ErrnoException)?.code;
  return code === "ENOENT" || code === "ENOTDIR";
}

function inspectDirectoryHasFiles(dirPath: string): LegacyOriginStoragePresence {
  let entries: fs.Dirent[];
  try {
    entries = fs.readdirSync(dirPath, { withFileTypes: true });
  } catch (error) {
    return isMissingPathError(error) ? "absent" : "unknown";
  }
  let sawUnknown = false;
  for (const entry of entries) {
    if (entry.isFile()) return "present";
    if (entry.isDirectory()) {
      const child = inspectDirectoryHasFiles(path.join(dirPath, entry.name));
      if (child === "present") return "present";
      if (child === "unknown") sawUnknown = true;
    }
  }
  return sawUnknown ? "unknown" : "absent";
}

/**
 * Distinguishes confirmed-empty profiles (`absent`) from legacy profiles
 * (`present`) and unreadable directories (`unknown`, e.g. `EACCES`/`EBUSY`).
 * Only `absent` is safe to fast-skip as `fresh_profile`.
 */
export function inspectLegacyOriginStorageOnDisk(userDataDir: string): LegacyOriginStoragePresence {
  const localStorageState = inspectDirectoryHasFiles(path.join(userDataDir, "Local Storage"));
  if (localStorageState === "present") return "present";

  const indexedDbDir = path.join(userDataDir, "IndexedDB");
  let indexedDbState: LegacyOriginStoragePresence = "absent";
  try {
    const entries = fs.readdirSync(indexedDbDir);
    if (entries.length > 0) return "present";
  } catch (error) {
    indexedDbState = isMissingPathError(error) ? "absent" : "unknown";
  }

  return localStorageState === "unknown" || indexedDbState === "unknown" ? "unknown" : "absent";
}

/**
 * Fast synchronous pre-check before spawning any hidden BrowserWindow.
 * Returns `false` only when Chromium `Local Storage` and `IndexedDB` are
 * confirmed absent under `userData`, so unreadable directories fail safe and
 * still attempt migration.
 */
export function hasLegacyOriginStorageOnDisk(userDataDir: string): boolean {
  return inspectLegacyOriginStorageOnDisk(userDataDir) !== "absent";
}

export type LegacyOriginTransferStats = {
  localStorageKeys: number;
  indexedDbDatabases: number;
  indexedDbRecords: number;
};

export type LegacyOriginTransferRunner = (args: {
  legacyPageUrl: string;
  targetPageUrl: string;
  preloadPath: string;
  timeoutMs: number;
  maxTotalMs?: number;
  logger?: Pick<Logger, "info" | "warn">;
}) => Promise<LegacyOriginTransferStats>;

class OriginMigrationTimeoutError extends Error {
  readonly timedOut = true;
  constructor(timeoutMs: number) {
    super(`Origin storage migration timed out after ${timeoutMs}ms`);
    this.name = "OriginMigrationTimeoutError";
  }
}

function createMigrationHiddenWindow(args: {
  preloadPath: string;
  mode: "export" | "import";
  runId: string;
  allowedUrl: string;
}): BrowserWindow {
  // With the `GrantFileProtocolExtraPrivileges` Electron fuse disabled, Chromium
  // treats `file://` pages as an opaque ("null") origin under `webSecurity: true`,
  // causing `window.localStorage` to throw `SecurityError` during one-time legacy
  // export. Disable `webSecurity` strictly on the short-lived, hidden, sandboxed
  // `file://` export window (the staged real-file copy of `origin-migrate.html`,
  // with `Content-Security-Policy: default-src 'none'`, navigation locked to
  // `allowedUrl`, popups and webviews denied) so it can read legacy `file://`
  // `localStorage` + IndexedDB; keep `webSecurity: true` for `daex-ui://app/`.
  const win = new BrowserWindow({
    width: 1,
    height: 1,
    show: false,
    frame: false,
    skipTaskbar: true,
    focusable: false,
    webPreferences: {
      preload: args.preloadPath,
      contextIsolation: true,
      sandbox: true,
      nodeIntegration: false,
      webSecurity: args.mode !== "export",
      allowRunningInsecureContent: false,
      webviewTag: false,
      spellcheck: false,
      backgroundThrottling: false,
      additionalArguments: [
        `${ORIGIN_MIGRATE_MODE_ARGV_PREFIX}${args.mode}`,
        `${ORIGIN_MIGRATE_RUN_ARGV_PREFIX}${args.runId}`,
      ],
    },
  });
  win.webContents.setWindowOpenHandler(() => ({ action: "deny" }));
  win.webContents.on("will-attach-webview", (event) => event.preventDefault());
  win.webContents.on("will-navigate", (event, url) => {
    if (url !== args.allowedUrl) event.preventDefault();
  });
  return win;
}

function destroyWindowSafely(win: BrowserWindow | null): void {
  if (!win) return;
  try {
    if (!win.isDestroyed()) {
      win.destroy();
    }
  } catch {
    // ignore teardown errors
  }
}

/**
 * Default Electron implementation: runs a hidden sandboxed window on the staged
 * real-file `file:///<userData>/.daex-origin-migrate-<id>.html` to export
 * `localStorage` + IndexedDB over ephemeral `webContents.id`-scoped IPC
 * channels, closes it, then opens a hidden sandboxed window on
 * `daex-ui://app/origin-migrate.html` to import and verify every entry before
 * returning.
 */
export async function executeElectronOriginStorageTransfer(args: {
  legacyPageUrl: string;
  targetPageUrl: string;
  preloadPath: string;
  timeoutMs: number;
  maxTotalMs?: number;
  logger?: Pick<Logger, "info" | "warn">;
}): Promise<LegacyOriginTransferStats> {
  const runId = crypto.randomBytes(16).toString("hex");
  const channels = originMigrateChannels(runId);
  const maxTotalMs = Math.max(args.timeoutMs * 2, args.maxTotalMs ?? DEFAULT_ORIGIN_MIGRATION_MAX_TOTAL_MS);
  const hardDeadlineMs = Date.now() + maxTotalMs;

  let localStorageEntries: Array<[string, string]> = [];
  const databases: SerializedIdbDatabaseMeta[] = [];
  const chunksByStore = new Map<string, SerializedIdbRecord[][]>();
  const recordCountsByStore = new Map<string, number>();

  let activeWindow: BrowserWindow | null = null;
  let activeWebContentsId: number | null = null;
  let activeReject: ((error: Error) => void) | null = null;
  let activeTouchProgress: (() => void) | null = null;
  let exportResolve: ((stats: LegacyOriginTransferStats) => void) | null = null;
  let importResolve: ((stats: LegacyOriginTransferStats) => void) | null = null;

  const storeKey = (dbName: string, storeName: string) => JSON.stringify([dbName, storeName]);

  const assertAuthorizedSender = (event: IpcMainInvokeEvent): void => {
    if (activeWebContentsId === null || event.sender.id !== activeWebContentsId) {
      throw new Error("Unauthorized origin migration IPC sender");
    }
  };

  const registeredChannels: string[] = [];
  const registerTempHandler = (
    channel: string,
    handler: (event: IpcMainInvokeEvent, payload?: unknown) => unknown,
  ): void => {
    registeredChannels.push(channel);
    ipcMain.handle(channel, (event, payload) => {
      assertAuthorizedSender(event);
      activeTouchProgress?.();
      return handler(event, payload);
    });
  };

  const heartbeatListener = (event: IpcMainEvent): void => {
    if (activeWebContentsId === null || event.sender.id !== activeWebContentsId) return;
    activeTouchProgress?.();
  };
  ipcMain.on(channels.heartbeat, heartbeatListener);

  const runBoundedPhase = <T>(
    phaseName: "export" | "import",
    win: BrowserWindow,
    url: string,
    setupPromise: Promise<T>,
  ): Promise<T> => {
    const initialHardRemainingMs = hardDeadlineMs - Date.now();
    if (initialHardRemainingMs <= 0) {
      return Promise.reject(new OriginMigrationTimeoutError(maxTotalMs));
    }
    return new Promise<T>((resolve, reject) => {
      let settled = false;
      let inactivityTimer: ReturnType<typeof setTimeout> | null = null;

      const clearTimers = (): void => {
        if (inactivityTimer !== null) {
          clearTimeout(inactivityTimer);
          inactivityTimer = null;
        }
        clearTimeout(hardCapTimer);
      };

      const finish = (fn: () => void): void => {
        if (settled) return;
        settled = true;
        clearTimers();
        activeReject = null;
        activeTouchProgress = null;
        fn();
      };

      const resetInactivityTimer = (): void => {
        if (settled) return;
        if (inactivityTimer !== null) clearTimeout(inactivityTimer);
        const remainingHardMs = hardDeadlineMs - Date.now();
        if (remainingHardMs <= 0) {
          finish(() => reject(new OriginMigrationTimeoutError(maxTotalMs)));
          return;
        }
        const waitMs = Math.min(args.timeoutMs, remainingHardMs);
        inactivityTimer = setTimeout(() => {
          finish(() => reject(new OriginMigrationTimeoutError(args.timeoutMs)));
        }, waitMs);
      };

      activeReject = (error: Error) => finish(() => reject(error));
      activeTouchProgress = resetInactivityTimer;

      const hardCapTimer = setTimeout(() => {
        finish(() => reject(new OriginMigrationTimeoutError(maxTotalMs)));
      }, initialHardRemainingMs);
      resetInactivityTimer();

      win.webContents.once("render-process-gone", (_event, details) => {
        finish(() => reject(new Error(`Origin migration ${phaseName} renderer gone (${details.reason})`)));
      });
      win.webContents.once("did-fail-load", (_event, errorCode, errorDescription) => {
        finish(() =>
          reject(new Error(`Origin migration ${phaseName} failed to load (${errorCode}: ${errorDescription})`)),
        );
      });

      setupPromise.then(
        (result) => finish(() => resolve(result)),
        (error) => finish(() => reject(error instanceof Error ? error : new Error(String(error)))),
      );

      win.loadURL(url).catch((error) => {
        finish(() => reject(error instanceof Error ? error : new Error(String(error))));
      });
    });
  };

  try {
    registerTempHandler(channels.exportLocalStorage, (_event, payload) => {
      if (!Array.isArray(payload)) throw new Error("Invalid localStorage export payload");
      const validated: Array<[string, string]> = [];
      for (const item of payload) {
        if (Array.isArray(item) && typeof item[0] === "string" && typeof item[1] === "string") {
          validated.push([item[0], item[1]]);
        }
      }
      localStorageEntries = validated;
      return { ok: true };
    });

    registerTempHandler(channels.exportDbMeta, (_event, payload) => {
      const meta = payload as SerializedIdbDatabaseMeta;
      if (!meta || typeof meta.name !== "string" || !Array.isArray(meta.stores)) {
        throw new Error("Invalid IndexedDB metadata payload");
      }
      databases.push(meta);
      return { ok: true };
    });

    registerTempHandler(channels.exportStoreChunk, (_event, payload) => {
      const chunk = payload as {
        dbName?: unknown;
        storeName?: unknown;
        chunkIndex?: unknown;
        records?: unknown;
      };
      if (
        typeof chunk?.dbName !== "string"
        || typeof chunk?.storeName !== "string"
        || typeof chunk?.chunkIndex !== "number"
        || !Number.isInteger(chunk.chunkIndex)
        || chunk.chunkIndex < 0
        || !Array.isArray(chunk?.records)
      ) {
        throw new Error("Invalid IndexedDB chunk payload");
      }
      const key = storeKey(chunk.dbName, chunk.storeName);
      const list = chunksByStore.get(key) ?? [];
      list[chunk.chunkIndex] = chunk.records as SerializedIdbRecord[];
      chunksByStore.set(key, list);
      recordCountsByStore.set(key, (recordCountsByStore.get(key) ?? 0) + chunk.records.length);
      return { ok: true };
    });

    registerTempHandler(channels.exportDone, (_event, payload) => {
      const stats = payload as Partial<LegacyOriginTransferStats>;
      exportResolve?.({
        localStorageKeys: typeof stats?.localStorageKeys === "number" ? stats.localStorageKeys : localStorageEntries.length,
        indexedDbDatabases: typeof stats?.indexedDbDatabases === "number" ? stats.indexedDbDatabases : databases.length,
        indexedDbRecords: typeof stats?.indexedDbRecords === "number" ? stats.indexedDbRecords : 0,
      });
      return { ok: true };
    });

    registerTempHandler(channels.importGetPlan, (): OriginMigrateImportPlan => ({
      localStorageEntries,
      databases: databases.map((db) => ({
        name: db.name,
        version: db.version,
        stores: db.stores.map((store) => {
          const key = storeKey(db.name, store.name);
          return {
            ...store,
            chunkCount: chunksByStore.get(key)?.length ?? 0,
            recordCount: recordCountsByStore.get(key) ?? 0,
          };
        }),
      })),
    }));

    registerTempHandler(channels.importGetChunk, (_event, payload) => {
      const req = payload as { dbName?: unknown; storeName?: unknown; chunkIndex?: unknown };
      if (
        typeof req?.dbName !== "string"
        || typeof req?.storeName !== "string"
        || typeof req?.chunkIndex !== "number"
      ) {
        throw new Error("Invalid IndexedDB import chunk request");
      }
      const list = chunksByStore.get(storeKey(req.dbName, req.storeName));
      return list?.[req.chunkIndex] ?? [];
    });

    registerTempHandler(channels.importDone, (_event, payload) => {
      const result = payload as Partial<LegacyOriginTransferStats> & { verified?: boolean };
      if (!result?.verified) {
        activeReject?.(new Error("Origin migration import finished without verification"));
        return { ok: false };
      }
      let exportedRecordCount = 0;
      for (const count of recordCountsByStore.values()) {
        exportedRecordCount += count;
      }
      const reportedRecordCount = typeof result.indexedDbRecords === "number" ? result.indexedDbRecords : 0;
      if (reportedRecordCount !== exportedRecordCount) {
        activeReject?.(
          new Error(
            `Origin migration import record count mismatch (expected ${exportedRecordCount}, imported ${reportedRecordCount})`,
          ),
        );
        return { ok: false };
      }
      importResolve?.({
        localStorageKeys: typeof result.localStorageKeys === "number" ? result.localStorageKeys : localStorageEntries.length,
        indexedDbDatabases: typeof result.indexedDbDatabases === "number" ? result.indexedDbDatabases : databases.length,
        indexedDbRecords: reportedRecordCount,
      });
      return { ok: true };
    });

    registerTempHandler(channels.reportError, (_event, payload) => {
      const rawMessage = (payload as { message?: unknown })?.message;
      const message = typeof rawMessage === "string" && rawMessage.trim()
        ? rawMessage.trim()
        : "Origin migration worker error";
      activeReject?.(new Error(message));
      return { ok: true };
    });

    // Phase 1: Export from legacy `file://` origin.
    const exportDonePromise = new Promise<LegacyOriginTransferStats>((resolve) => {
      exportResolve = resolve;
    });
    activeWindow = createMigrationHiddenWindow({
      preloadPath: args.preloadPath,
      mode: "export",
      runId,
      allowedUrl: args.legacyPageUrl,
    });
    activeWebContentsId = activeWindow.webContents.id;
    const exportedStats = await runBoundedPhase("export", activeWindow, args.legacyPageUrl, exportDonePromise);
    destroyWindowSafely(activeWindow);
    activeWindow = null;
    activeWebContentsId = null;

    // Fast path: nothing was stored on legacy `file://`, so skip opening the
    // second hidden window and mark migration complete immediately.
    if (
      localStorageEntries.length === 0
      && databases.length === 0
    ) {
      return exportedStats;
    }

    // Phase 2: Import and verify into `daex-ui://app/`.
    const importDonePromise = new Promise<LegacyOriginTransferStats>((resolve) => {
      importResolve = resolve;
    });
    activeWindow = createMigrationHiddenWindow({
      preloadPath: args.preloadPath,
      mode: "import",
      runId,
      allowedUrl: args.targetPageUrl,
    });
    activeWebContentsId = activeWindow.webContents.id;
    const importedStats = await runBoundedPhase("import", activeWindow, args.targetPageUrl, importDonePromise);
    destroyWindowSafely(activeWindow);
    activeWindow = null;
    activeWebContentsId = null;

    return importedStats;
  } finally {
    destroyWindowSafely(activeWindow);
    activeWindow = null;
    activeWebContentsId = null;
    ipcMain.removeListener(channels.heartbeat, heartbeatListener);
    for (const channel of registeredChannels) {
      ipcMain.removeHandler(channel);
    }
  }
}

export type RunLegacyOriginMigrationOptions = {
  userDataDir: string;
  rendererRoot: string;
  preloadPath: string;
  appVersion: string;
  timeoutMs?: number;
  maxAttempts?: number;
  /** Explicit override (e.g. `DAEX_RETRY_ORIGIN_MIGRATION=1`) to bypass the retry cap without deleting legacy data. */
  forceRetry?: boolean;
  logger?: Pick<Logger, "info" | "warn">;
  transferRunner?: LegacyOriginTransferRunner;
  now?: () => Date;
};

/**
 * Orchestrates the automatic, non-destructive, one-time `file://` ->
 * `daex-ui://app/` origin storage migration on packaged startup.
 *
 * Guarantees:
 * - Idempotent: returns immediately when `<userData>/daex-ui-origin-migrated.json` exists.
 * - Zero overhead on fresh installs: skips hidden windows when no legacy storage exists on disk.
 * - Non-destructive: NEVER deletes legacy `file://` storage.
 * - Fail-open & bounded: on timeout or error, logs scrubbed Sentry telemetry,
 *   leaves the done marker unwritten for retry (capped at `maxAttempts`, default 3),
 *   and allows the main window to open normally.
 */
export async function runLegacyOriginMigration(
  options: RunLegacyOriginMigrationOptions,
): Promise<OriginMigrationResult> {
  const now = options.now ?? (() => new Date());
  const timeoutMs = options.timeoutMs ?? DEFAULT_ORIGIN_MIGRATION_TIMEOUT_MS;
  const maxAttempts = options.maxAttempts ?? MAX_ORIGIN_MIGRATION_ATTEMPTS;

  // Sweep before every early return: a copy whose removal failed after a
  // successful run would otherwise stay once the done marker exists. One
  // `readdirSync` of `userData`; the single-instance lock keeps it to one run.
  removeStaleStagedOriginMigratePages(options.userDataDir, options.logger);

  const existingMarker = readOriginMigrationMarker(options.userDataDir);
  if (existingMarker) {
    return { outcome: "already_migrated", marker: existingMarker };
  }

  const previousAttempts = readOriginMigrationAttempts(options.userDataDir);
  if (previousAttempts && previousAttempts.attempts >= maxAttempts && !options.forceRetry) {
    options.logger?.warn("ui_protocol.origin_migration_retry_cap_reached", {
      attempts: previousAttempts.attempts,
      maxAttempts,
    });
    captureProblem("Origin migration retry cap reached; legacy data remains on disk for explicit retry", {
      level: "warning",
      tags: { area: "ui_protocol", step: "origin_migration_retry_cap" },
      fingerprint: ["ui_protocol", "origin_migration_retry_cap_reached"],
      extra: { attempts: previousAttempts.attempts, maxAttempts },
    });
    return { outcome: "retry_cap_reached", attempts: previousAttempts.attempts };
  }

  if (inspectLegacyOriginStorageOnDisk(options.userDataDir) === "absent") {
    const marker: OriginMigrationMarker = {
      schema: 1,
      status: "fresh_profile",
      completedAt: now().toISOString(),
      appVersion: options.appVersion,
      localStorageKeys: 0,
      indexedDbDatabases: 0,
      indexedDbRecords: 0,
    };
    try {
      writeOriginMigrationMarkerAtomic(options.userDataDir, marker);
      clearOriginMigrationAttempts(options.userDataDir);
    } catch (error) {
      options.logger?.warn("ui_protocol.origin_migration_marker_write_failed", {
        status: "fresh_profile",
        error: scrubFreeTextThenCut(error instanceof Error ? error.message : String(error), 200),
      });
      captureError(error, {
        handled: true,
        level: "warning",
        tags: { area: "ui_protocol", step: "origin_migration_marker_write" },
        fingerprint: ["ui_protocol", "origin_migration_marker_write_failed"],
      });
      return { outcome: "marker_write_failed", status: "fresh_profile", marker };
    }
    return { outcome: "fresh_profile", marker };
  }

  const transferRunner = options.transferRunner ?? executeElectronOriginStorageTransfer;

  // Scale both stall and hard-total budgets on retry attempts so large profiles
  // with many scene Blobs or held attachments succeed instead of timing out repeatedly.
  const retryScale = previousAttempts && previousAttempts.attempts > 0 ? 2 : 1;
  const effectiveTimeoutMs = timeoutMs * retryScale;
  const effectiveMaxTotalMs = Math.max(effectiveTimeoutMs * 2, DEFAULT_ORIGIN_MIGRATION_MAX_TOTAL_MS * retryScale);

  activeOriginMigrationCount += 1;
  let stagedPagePath: string | null = null;
  try {
    stagedPagePath = stageOriginMigratePage({
      rendererRoot: options.rendererRoot,
      userDataDir: options.userDataDir,
    });
    const stats = await transferRunner({
      legacyPageUrl: pathToFileURL(stagedPagePath).toString(),
      targetPageUrl: DAEX_UI_ORIGIN_MIGRATE_URL,
      preloadPath: options.preloadPath,
      timeoutMs: effectiveTimeoutMs,
      maxTotalMs: effectiveMaxTotalMs,
      logger: options.logger,
    });

    const marker: OriginMigrationMarker = {
      schema: 1,
      status: "migrated",
      completedAt: now().toISOString(),
      appVersion: options.appVersion,
      localStorageKeys: stats.localStorageKeys,
      indexedDbDatabases: stats.indexedDbDatabases,
      indexedDbRecords: stats.indexedDbRecords,
    };
    try {
      writeOriginMigrationMarkerAtomic(options.userDataDir, marker);
      clearOriginMigrationAttempts(options.userDataDir);
    } catch (markerError) {
      options.logger?.warn("ui_protocol.origin_migration_marker_write_failed", {
        status: "migrated",
        error: scrubFreeTextThenCut(markerError instanceof Error ? markerError.message : String(markerError), 200),
      });
      captureError(markerError, {
        handled: true,
        level: "warning",
        tags: { area: "ui_protocol", step: "origin_migration_marker_write" },
        fingerprint: ["ui_protocol", "origin_migration_marker_write_failed"],
      });
      return { outcome: "marker_write_failed", status: "migrated", marker };
    }

    options.logger?.info("ui_protocol.origin_migration_completed", {
      localStorageKeys: stats.localStorageKeys,
      indexedDbDatabases: stats.indexedDbDatabases,
      indexedDbRecords: stats.indexedDbRecords,
    });
    return { outcome: "migrated", marker };
  } catch (error) {
    const isTimeout =
      error instanceof OriginMigrationTimeoutError
      || (error instanceof Error && (error as { timedOut?: boolean }).timedOut === true);
    const outcome: "timed_out" | "failed" = isTimeout ? "timed_out" : "failed";
    const isPageStageError = error instanceof OriginMigrationPageStageError;
    let attempts = (previousAttempts?.attempts ?? 0) + 1;
    try {
      const recorded = recordOriginMigrationFailureAttempt(options.userDataDir, outcome, now().toISOString());
      attempts = recorded.attempts;
    } catch (attemptWriteError) {
      options.logger?.warn("ui_protocol.origin_migration_attempt_write_failed", {
        error: scrubFreeTextThenCut(
          attemptWriteError instanceof Error ? attemptWriteError.message : String(attemptWriteError),
          200,
        ),
      });
      captureError(attemptWriteError, {
        handled: true,
        level: "warning",
        tags: { area: "ui_protocol", step: "origin_migration_attempt_write" },
        fingerprint: ["ui_protocol", "origin_migration_attempt_write_failed"],
      });
    }

    const scrubbedDetail = scrubFreeTextThenCut(error instanceof Error ? error.message : String(error), 240);
    options.logger?.warn("ui_protocol.origin_migration_failed", {
      outcome,
      attempts,
      maxAttempts,
      error: scrubbedDetail,
    });
    captureError(error, {
      handled: true,
      level: "warning",
      tags: { area: "ui_protocol", step: isPageStageError ? "origin_migration_page_stage" : "origin_migration", outcome },
      fingerprint: ["ui_protocol", isPageStageError ? "origin_migration_page_stage_failed" : "origin_migration_failed"],
      extra: { outcome, attempts, maxAttempts },
    });

    if (isTimeout) {
      return { outcome: "timed_out", attempts };
    }
    return {
      outcome: "failed",
      attempts,
      errorKind: error instanceof Error ? error.name : "Error",
    };
  } finally {
    if (stagedPagePath) removeStagedOriginMigratePage(stagedPagePath, options.logger);
    // Allow any queued `window-all-closed` event from destroying the hidden
    // migration windows to fire before releasing the guard on Windows/Linux.
    await new Promise<void>((resolve) => setImmediate(resolve));
    activeOriginMigrationCount = Math.max(0, activeOriginMigrationCount - 1);
  }
}
