import { reportDesktopFailure } from "../../../shared/desktopOperationFailure";
import { LEGACY_DB_COMPAT_LEVEL } from "../../../shared/releaseCompat";
import {
  toAdeRecoveryErrorCode,
  type AdeLastFailureReport,
  type AdeRecoveryErrorCode,
} from "../../../shared/types/recovery";
import type { AutoUpdateSnapshot } from "../../../shared/types";
import type {
  DatabaseCopyInfo,
  StartupRecoveryAction,
  StartupRecoveryPhase,
  StartupRecoveryWindowState,
} from "../../../shared/types/startupRecovery";
import {
  isLegacyPreManifestRelease,
  parseReleaseManifest,
} from "../../../shared/updateTrack";
import type { Logger } from "../logging/logger";
import {
  SCOUTS_DATABASE_LABEL,
  type DatabaseRestoreResult,
  type LocalDatabase,
} from "./databaseCopies";
import { chooseGoBackPlan, type GoBackPlan } from "./goBackPlan";
import { BRAND } from "../../../shared/brand";
import { scrubFreeTextThenCut } from "../../../shared/sentry/scrub";
import { errorMessage } from "../../../shared/runtimeErrors";

/**
 * The "ADE could not start" window: what makes it appear, and "Go back to the
 * previous version" (docs/plans/beta-track.md).
 *
 * It appears once per launch, for one of these, and only after ADE saw it
 * fail through a signal it already had:
 *
 * - `database`: a project open fails, before any project opened on this
 *   launch, because its database did not open (an integrity or migration
 *   code, or the brain's own `project_db_open` failure record written during
 *   this launch). Only after an update.
 * - `brain`: a project open fails with `brain_crash_looping`, or the
 *   post-update transaction fails at its service, restart or health step and
 *   the brain recorded a startup failure during this launch. Only after an
 *   update.
 * - `window_crashed` / `window_load_failed`: the main window's renderer
 *   crashed until its recovery budget ran out, or never loaded. Any launch:
 *   the window would otherwise stay blank.
 *
 * "After an update" means the update record names the running version, or a
 * database copy names a move into it. Without one, the project recovery
 * screen already offers the right fixes, and nothing here shows. A database
 * the running version already opened cleanly (its compat record says so)
 * failed later, not because of the update, so it does not count either. The
 * plan itself never puts back such a database, whatever the trigger
 * (`goBackPlan.ts`); that same clean open starts the one day after which its
 * copy is deleted (`clearProvenDatabaseCopies`), so Go back never offers a
 * copy that cleanup could take. A window failure after a project opened on
 * this launch shows the window without Go back.
 *
 * Problems the person can fix (disk full, an unreadable cloud folder, data
 * that was moved, macOS blocking the service) never show it: going back
 * would not help, and the recovery screen says what to do.
 */

/** Recovery codes that mean the data or the brain broke, not something the person can fix. */
const DATABASE_CODES: ReadonlySet<AdeRecoveryErrorCode> = new Set([
  "db_integrity",
  "migration_incomplete",
  "migration_unknown_state",
]);
const FAILURE_RECORD_CODES: ReadonlySet<AdeRecoveryErrorCode> = new Set([
  ...DATABASE_CODES,
  "brain_crash_looping",
  "unknown",
]);
/** Post-update transaction steps that mean the new brain did not come up. */
const BRAIN_TRANSACTION_STEPS: ReadonlySet<string> = new Set(["service", "restart", "health"]);

export type StartupRecoveryTrigger =
  | { kind: "database"; label: string; projectRoot: string; code: string; detail: string | null }
  | { kind: "brain"; code: string; detail: string | null; failedStep: string | null }
  | { kind: "window_crashed"; detail: string | null }
  | { kind: "window_load_failed"; detail: string | null };

export type StartupRecoveryUpdates = {
  startGoBack(version: string): Promise<{ ok: true } | { ok: false; reason: string }>;
  getSnapshot(): AutoUpdateSnapshot;
  onStateChange(cb: (snapshot: AutoUpdateSnapshot) => void): () => void;
  quitAndInstall(resumeChats: boolean): Promise<boolean>;
};

export type StartupRecoveryWindow = {
  show(state: StartupRecoveryWindowState): void;
  update(state: StartupRecoveryWindowState): void;
};

/** What the restore reports when it stops (`DatabaseRestoreError`). */
type RestoreFailure = { rolledBack: boolean; copyMissing: boolean };

export type StartupRecoveryDeps = {
  logger: Logger;
  runningVersion: string;
  platform: NodeJS.Platform;
  arch: string;
  /** When this launch began; a failure record older than this is not this launch's. */
  launchStartedAt: number;
  /**
   * Whether this build can install another release: a packaged build with an
   * update feed. A dev build still offers "Go back" and says on click why it
   * cannot; a channel build (Alpha) has no releases to go back to.
   */
  install: "supported" | "dev_build" | "unsupported";
  readUpdateRecord: () => { version: string; fromVersion: string | null } | null;
  readMachineFailure: () => AdeLastFailureReport | null;
  readProjectFailure: (projectRoot: string) => AdeLastFailureReport | null;
  /**
   * The code for a raw SQLite error with none of its own: the desktop's own
   * open of a project database throws SQLite's words, not a recovery code.
   */
  classifyDatabaseError: (error: unknown, projectRoot: string) => string | null;
  /**
   * Whether the running version already opened this database cleanly once
   * (its compat record says so). Then a failure now is not the update's, and
   * going back would throw away what was done since. `null` asks about the
   * machine database.
   */
  openedOnRunningVersion: (projectRoot: string | null) => boolean;
  /** The same, for any database file: the plan never puts such a file back. */
  fileOpenedOnRunningVersion: (dbPath: string) => boolean;
  /** The database of a project, as `listDatabases` names it (same path, same case). */
  findProjectDatabase: (projectRoot: string, databases: readonly LocalDatabase[]) => LocalDatabase | null;
  listDatabases: () => LocalDatabase[];
  listCopies: (database: LocalDatabase) => DatabaseCopyInfo[];
  /** The target's `release-manifest.json`: parsed JSON, null for a 404; throws when GitHub cannot be reached. */
  fetchReleaseManifest: (version: string) => Promise<unknown | null>;
  dbCompatLevelOf: (dbPath: string) => number | "unreadable";
  updates: StartupRecoveryUpdates;
  /** Stops everything that holds a database open: the owned brain child and this app's project contexts. */
  releaseDatabases: () => Promise<void>;
  /** Throws `DatabaseRestoreError` (a `RestoreFailure`) when it stops. */
  /** `targetLevel`: the target's `dbCompat`, recorded for every file put back. */
  restoreCopies: (plan: GoBackPlan, targetLevel: number) => DatabaseRestoreResult[];
  /**
   * Reverses `restoreCopies` when the native installer handoff fails right
   * after `beforeInstall` swapped the older databases into place.
   */
  undoRestore: (restored: readonly DatabaseRestoreResult[]) => boolean;
  /**
   * Saves the version gone back from, updates `update-track.json` and
   * `update-policy.json`, and turns automatic install off until a newer build
   * lands (older builds read only that switch). May return an undo callback to
   * revert those state files if the installer handoff fails right afterwards.
   */
  recordWentBack: (args: {
    fromVersion: string;
    toVersion: string;
    targetLevel?: number;
  }) => void | (() => void);
  window: StartupRecoveryWindow;
  relaunch: () => Promise<boolean>;
  openLogsFolder: () => Promise<string>;
  logsFolder: string;
  copyText: (text: string) => void;
  now?: () => number;
};

function errorCodeOf(error: unknown): AdeRecoveryErrorCode | null {
  return toAdeRecoveryErrorCode((error as { code?: unknown } | null)?.code);
}

function restoreFailureOf(error: unknown): RestoreFailure | null {
  if (!error || typeof error !== "object") return null;
  const candidate = error as Partial<RestoreFailure>;
  return typeof candidate.rolledBack === "boolean"
    ? { rolledBack: candidate.rolledBack, copyMissing: candidate.copyMissing === true }
    : null;
}

/** One plain sentence: what happened. */
export function startupRecoveryLine(trigger: StartupRecoveryTrigger, runningVersion: string): string {
  switch (trigger.kind) {
    case "database":
      return `After updating to ${runningVersion}, ${BRAND.NAME} couldn't open the data for “${trigger.label}”.`;
    case "brain":
      return `After updating to ${runningVersion}, ${BRAND.NAME}'s background service keeps stopping.`;
    case "window_crashed":
      return `${BRAND.NAME}'s window keeps crashing, so it can't show your work.`;
    case "window_load_failed":
      return `${BRAND.NAME}'s window didn't load, so it can't show your work.`;
  }
}

/** What a restored database is, in the person's words. */
function putsBackText(entry: GoBackPlan["restores"][number]): string {
  if (entry.kind === "machine") {
    return entry.label === SCOUTS_DATABASE_LABEL
      ? SCOUTS_DATABASE_LABEL
      : `${BRAND.NAME}'s own data on this computer`;
  }
  if (entry.kind === "personal") return "your chats that aren't in a project";
  return `the project “${entry.label}”`;
}

const AGAIN = "Press Go back to try again.";
const SUPPORT = `Copy the details and send them to ${BRAND.NAME} support.`;

export function createStartupRecovery(deps: StartupRecoveryDeps) {
  const { logger, runningVersion } = deps;
  const now = deps.now ?? Date.now;
  let projectOpened = false;
  let trigger: StartupRecoveryTrigger | null = null;
  let plan: GoBackPlan | null = null;
  let phase: StartupRecoveryPhase = { state: "idle" };
  /** Set once the go-back download started; the install hook acts only for it. */
  /** False when the window showed for a failure that going back cannot be offered for. */
  let goBackAllowed = true;
  let armed: GoBackPlan | null = null;
  /** The armed target's `dbCompat`, read from its release manifest. */
  let armedLevel = LEGACY_DB_COMPAT_LEVEL;
  let stopWatchingUpdates: (() => void) | null = null;
  let installRequested = false;
  let sawInstallingSnapshot = false;
  let lastBeforeInstallRollbackOk: boolean | null = null;
  let pendingBeforeInstallRollback: {
    target: GoBackPlan;
    restored: DatabaseRestoreResult[];
    undoWentBack: (() => void) | null;
  } | null = null;

  const isFresh = (report: AdeLastFailureReport | null): report is AdeLastFailureReport => {
    if (!report) return false;
    const at = Date.parse(report.at);
    return Number.isFinite(at) && at >= deps.launchStartedAt;
  };

  const readPlan = (): GoBackPlan | null => {
    if (deps.install === "unsupported" || !goBackAllowed) return null;
    try {
      const listed = deps.listDatabases();
      const failed = trigger?.kind === "database" ? deps.findProjectDatabase(trigger.projectRoot, listed) : null;
      const databases = listed.map((database) => ({
        kind: database.kind,
        label: database.label,
        dbPath: database.dbPath,
        copies: deps.listCopies(database),
        openedOnRunningVersion: deps.fileOpenedOnRunningVersion(database.dbPath),
      }));
      return chooseGoBackPlan({
        runningVersion,
        updateRecord: deps.readUpdateRecord(),
        databases,
        failedDbPath: failed?.dbPath ?? null,
      });
    } catch (error) {
      reportDesktopFailure(["recovery", "plan_failed"]);
      logger.warn("startupRecovery.plan_failed", { error: errorMessage(error) });
      return null;
    }
  };

  const windowState = (): StartupRecoveryWindowState => ({
    line: trigger ? startupRecoveryLine(trigger, runningVersion) : "",
    runningVersion,
    goBack: plan
      ? {
          version: plan.targetVersion,
          dataFrom: plan.dataFrom,
          putsBack: plan.restores.map(putsBackText),
          projectsLeftAlone: plan.untouched.filter((entry) => entry.kind === "project").length,
        }
      : null,
    phase,
  });

  const currentPhase = (): StartupRecoveryPhase => phase;

  const setPhase = (next: StartupRecoveryPhase): void => {
    phase = next;
    deps.window.update(windowState());
  };

  /**
   * Shows the window for `next`, unless one already showed this launch.
   * `goBack: false` shows it with Try again, logs and details only.
   */
  const show = (
    next: StartupRecoveryTrigger,
    { needsUpdate, goBack = true }: { needsUpdate: boolean; goBack?: boolean },
  ): void => {
    if (trigger) return;
    trigger = next;
    goBackAllowed = goBack;
    const nextPlan = readPlan();
    if (needsUpdate) {
      const record = deps.readUpdateRecord();
      const afterUpdate = nextPlan != null || (record != null && record.version === runningVersion);
      if (!afterUpdate) {
        trigger = null;
        logger.info("startupRecovery.not_shown", { kind: next.kind, reason: "no_update" });
        return;
      }
    }
    plan = nextPlan;
    logger.info("startupRecovery.shown", {
      kind: next.kind,
      code: "code" in next ? next.code : null,
      runningVersion,
      goBackVersion: plan?.targetVersion ?? null,
      restores: plan?.restores.map((entry) => entry.copy.fileName) ?? [],
    });
    deps.window.show(windowState());
  };

  const failGoBack = (message: string, next: string, meta: Record<string, unknown> = {}): void => {
    logger.warn("startupRecovery.go_back_failed", {
      message,
      toVersion: armed?.targetVersion ?? plan?.targetVersion ?? null,
      ...meta,
    });
    stopWatchingUpdates?.();
    stopWatchingUpdates = null;
    armed = null;
    installRequested = false;
    sawInstallingSnapshot = false;
    lastBeforeInstallRollbackOk = null;
    setPhase({ state: "failed", message, next });
  };

  /**
   * Reverts `beforeInstall()` (restored databases, compat records, and
   * `wentBack` state files) if the native installer handoff fails after
   * `beforeInstall()` already swapped databases back. Idempotent: repeated
   * calls return the outcome of the rollback attempt (`lastBeforeInstallRollbackOk`)
   * instead of masking an earlier partial-rollback failure as `true`.
   */
  const rollbackPendingBeforeInstall = (reason: string): boolean => {
    const pending = pendingBeforeInstallRollback;
    if (!pending) return lastBeforeInstallRollbackOk ?? true;
    pendingBeforeInstallRollback = null;
    let ok = true;
    // Put the newer database files back FIRST. Only revert `wentBackFrom`,
    // `update-track.json`, and `update-policy.json` once the databases are
    // safely back — otherwise a failed DB undo would leave older DBs in place
    // with the rollback guardrails already cleared.
    try {
      if (!deps.undoRestore(pending.restored)) ok = false;
    } catch (error) {
      ok = false;
      logger.error("startupRecovery.before_install_undo_failed", {
        reason,
        fromVersion: runningVersion,
        toVersion: pending.target.targetVersion,
        error: scrubFreeTextThenCut(errorMessage(error), 300),
      });
    }
    if (ok && pending.undoWentBack) {
      try {
        pending.undoWentBack();
      } catch (error) {
        ok = false;
        logger.error("startupRecovery.went_back_undo_failed", {
          reason,
          fromVersion: runningVersion,
          toVersion: pending.target.targetVersion,
          error: scrubFreeTextThenCut(errorMessage(error), 300),
        });
      }
    }
    lastBeforeInstallRollbackOk = ok;
    if (ok) {
      // Warn-level so Sentry Logs + breadcrumbs record every handoff abort that
      // forced a beforeInstall rollback in the field.
      logger.warn("startupRecovery.before_install_rolled_back", {
        reason,
        fromVersion: runningVersion,
        toVersion: pending.target.targetVersion,
        restored: pending.restored.length,
      });
    } else {
      logger.error("startupRecovery.before_install_rollback_incomplete", {
        reason,
        fromVersion: runningVersion,
        toVersion: pending.target.targetVersion,
        restored: pending.restored.length,
      });
    }
    return ok;
  };

  /**
   * Can the target build open every database it will find? The restored ones
   * are the files it left, so yes. The others (projects it leaves alone, or
   * one first opened on the running version) must be at or below its
   * `dbCompat` (T3 #4374).
   */
  const checkTarget = async (
    target: GoBackPlan,
  ): Promise<{ ok: true; level: number } | { ok: false; message: string; next: string }> => {
    let raw: unknown | null;
    try {
      raw = await deps.fetchReleaseManifest(target.targetVersion);
    } catch (error) {
      logger.warn("startupRecovery.go_back_manifest_failed", { version: target.targetVersion, error: errorMessage(error) });
      return {
        ok: false,
        message: `${BRAND.NAME} couldn't reach GitHub to get ${target.targetVersion}.`,
        next: `Check your internet connection. ${AGAIN}`,
      };
    }
    // No manifest (a 404): only a pre-manifest Stable release may be assumed to
    // be level 1. Every Beta release carries a manifest, so a 404 for a `-beta.`
    // version means it was pruned and is neither downloadable nor safe to guess.
    let targetLevel = LEGACY_DB_COMPAT_LEVEL;
    if (raw === null) {
      if (!isLegacyPreManifestRelease(target.targetVersion)) {
        logger.warn("startupRecovery.go_back_release_missing", { version: target.targetVersion });
        return {
          ok: false,
          message: `${BRAND.NAME} ${target.targetVersion} is no longer available to download, so it can't go back to that version.`,
          next: `Press Try again, or install the latest ${BRAND.NAME} release. ${SUPPORT}`,
        };
      }
    } else {
      const manifest = parseReleaseManifest(raw);
      if (!manifest || manifest.version !== target.targetVersion || manifest.dbCompat == null) {
        reportDesktopFailure(["recovery", "invalid_manifest"]);
        return { ok: false, message: `${BRAND.NAME} couldn't read the details of ${target.targetVersion}, so it didn't go back.`, next: SUPPORT };
      }
      targetLevel = manifest.dbCompat;
    }
    for (const database of target.untouched) {
      const level = deps.dbCompatLevelOf(database.dbPath);
      if (level === "unreadable" || level > targetLevel) {
        logger.warn("startupRecovery.go_back_blocked", { dbPath: database.dbPath, level, targetLevel });
        return {
          ok: false,
          message: `${target.targetVersion} can't open “${database.label}” after ${runningVersion} changed it, so ${BRAND.NAME} didn't go back.`,
          next: `Press Try again. If ${BRAND.NAME} still can't start, ${SUPPORT.charAt(0).toLowerCase()}${SUPPORT.slice(1)}`,
        };
      }
    }
    return { ok: true, level: targetLevel };
  };

  const failAfterHandoffAbort = (
    version: string,
    rolledBack: boolean,
    meta: Record<string, unknown> = {},
  ): void => {
    if (!rolledBack) {
      failGoBack(
        `${BRAND.NAME} couldn't install ${version} and couldn't finish restoring your current data. Nothing was deleted: your data is in copies on this computer.`,
        `Don't use ${BRAND.NAME} yet. ${SUPPORT}`,
        { reason: "handoff_rollback_incomplete", ...meta },
      );
      return;
    }
    failGoBack(
      `${BRAND.NAME} couldn't install ${version}.`,
      `${AGAIN} If it fails twice, ${SUPPORT.charAt(0).toLowerCase()}${SUPPORT.slice(1)}`,
      meta,
    );
  };

  const startInstall = (version: string): void => {
    if (installRequested) return;
    installRequested = true;
    sawInstallingSnapshot = false;
    logger.info("startupRecovery.go_back_download_ready", { toVersion: version });
    setPhase({ state: "installing" });
    void deps.updates.quitAndInstall(false).then(
      (started) => {
        if (started) return;
        const rolledBack = rollbackPendingBeforeInstall("quit_and_install_returned_false");
        // A restore that stopped the install has already said what happened.
        if (currentPhase().state === "failed") return;
        failAfterHandoffAbort(version, rolledBack);
      },
      (error) => {
        const rolledBack = rollbackPendingBeforeInstall("quit_and_install_rejected");
        if (currentPhase().state === "failed") return;
        failAfterHandoffAbort(version, rolledBack, { error: errorMessage(error) });
      },
    );
  };

  const watchUpdates = (version: string): void => {
    stopWatchingUpdates?.();
    stopWatchingUpdates = deps.updates.onStateChange((snapshot) => {
      if (!armed) return;
      const state = currentPhase().state;
      if (state === "installing") {
        if (snapshot.status === "installing") {
          sawInstallingSnapshot = true;
          return;
        }
        // `recoverStaleInstallHandoff` in autoUpdateService transitions
        // `installing` → unparked `ready`, re-downloads, and automatically
        // retries `quitAndInstall`. Undo `beforeInstall` so the retry starts
        // clean, but keep `armed` intact so the retry runs `beforeInstall`
        // again (disarming here would let the retry downgrade onto newer DBs!).
        if (sawInstallingSnapshot && snapshot.status === "ready" && snapshot.parked == null) {
          sawInstallingSnapshot = false;
          if (pendingBeforeInstallRollback) {
            const rolledBack = rollbackPendingBeforeInstall("stale_handoff_retry");
            if (!rolledBack) {
              failAfterHandoffAbort(version, false, { status: snapshot.status });
            }
          }
          return;
        }
        if (snapshot.status === "error" || snapshot.parked != null) {
          const reason = `snapshot_${snapshot.parked?.reason ?? snapshot.status}`;
          const rolledBack = rollbackPendingBeforeInstall(reason);
          failAfterHandoffAbort(version, rolledBack, {
            status: snapshot.status,
            parked: snapshot.parked?.reason ?? null,
            error: snapshot.error ?? null,
          });
        }
        return;
      }
      if (snapshot.status === "downloading") {
        if (state !== "checking" && state !== "downloading") return;
        const percent = typeof snapshot.progressPercent === "number" ? Math.round(snapshot.progressPercent) : null;
        const current = currentPhase();
        if (current.state !== "downloading" || current.percent !== percent) setPhase({ state: "downloading", percent });
        return;
      }
      if (snapshot.status === "error" && (state === "checking" || state === "downloading")) {
        failGoBack(`${BRAND.NAME} couldn't download ${version}.`, `Check your internet connection. ${AGAIN}`, {
          error: snapshot.error ?? null,
        });
        return;
      }
      if (snapshot.status === "ready" && snapshot.version === version) startInstall(version);
    });
  };

  /** "Go back" pressed: show what will happen. Nothing changes yet. */
  const askGoBack = (): void => {
    const state = currentPhase().state;
    if (state === "checking" || state === "downloading" || state === "installing") return;
    // Read again: a copy can have changed since the window opened.
    plan = readPlan();
    if (!plan) {
      failGoBack(
        `${BRAND.NAME} no longer has a copy of your data from before the update, so it can't go back.`,
        `Press Try again. If ${BRAND.NAME} still can't start, ${SUPPORT.charAt(0).toLowerCase()}${SUPPORT.slice(1)}`,
      );
      return;
    }
    setPhase({ state: "confirm" });
  };

  const goBack = async (): Promise<void> => {
    if (currentPhase().state !== "confirm") return;
    const current = readPlan();
    const agreed = plan;
    plan = current;
    // What the person agreed to must be what happens.
    const sameRestores = (left: GoBackPlan | null, right: GoBackPlan | null) =>
      left != null && right != null && left.targetVersion === right.targetVersion
      && left.restores.map((entry) => entry.copy.path).join("\n") === right.restores.map((entry) => entry.copy.path).join("\n");
    if (!current || !sameRestores(agreed, current)) {
      failGoBack(`What ${BRAND.NAME} can put back changed a moment ago.`, "Press Go back to see it again.");
      return;
    }
    logger.info("startupRecovery.go_back_started", {
      fromVersion: runningVersion,
      toVersion: current.targetVersion,
      restores: current.restores.map((entry) => entry.copy.path),
      untouched: current.untouched.length,
    });
    if (deps.install === "dev_build") {
      failGoBack(`Going back only works in an installed copy of ${BRAND.NAME}.`, "This is a development build.");
      return;
    }
    setPhase({ state: "checking" });
    const checked = await checkTarget(current);
    if (!checked.ok) {
      failGoBack(checked.message, checked.next, { reason: "target_check" });
      return;
    }
    armed = current;
    armedLevel = checked.level;
    installRequested = false;
    watchUpdates(current.targetVersion);
    const started = await deps.updates.startGoBack(current.targetVersion);
    if (!started.ok) {
      failGoBack(started.reason, "Wait a moment, then press Go back again.", { reason: "updater_refused" });
      return;
    }
    if (currentPhase().state === "checking") setPhase({ state: "downloading", percent: null });
    // Already downloaded (a second try after a failed install): the listener
    // only hears changes, so start the install here.
    const snapshot = deps.updates.getSnapshot();
    if (snapshot.status === "ready" && snapshot.version === current.targetVersion) startInstall(current.targetVersion);
  };

  const details = (): string => {
    const lines = [
      `${BRAND.NAME} could not start`,
      trigger ? startupRecoveryLine(trigger, runningVersion) : "",
      "",
      `Version: ${runningVersion}`,
      `Platform: ${deps.platform} ${deps.arch}`,
      `Time: ${new Date(now()).toISOString()}`,
      `What failed: ${trigger?.kind ?? "unknown"}${trigger && "code" in trigger ? ` (${trigger.code})` : ""}`,
    ];
    if (trigger?.kind === "brain" && trigger.failedStep) lines.push(`Update step: ${trigger.failedStep}`);
    if (trigger?.detail) lines.push(`Detail: ${trigger.detail}`);
    const machineFailure = deps.readMachineFailure();
    if (machineFailure) {
      lines.push(
        `Last brain failure: ${machineFailure.code} in ${machineFailure.component}, ${machineFailure.count} time(s), last at ${machineFailure.at}`,
        `  ${machineFailure.message}`,
      );
      if (machineFailure.detail) lines.push(`  ${machineFailure.detail.split("\n").slice(0, 6).join("\n  ")}`);
    }
    const record = deps.readUpdateRecord();
    lines.push(`Updated from: ${record && record.version === runningVersion ? record.fromVersion ?? "unknown" : "no update record"}`);
    if (plan) {
      lines.push(`Go back to: ${plan.targetVersion}`);
      for (const entry of plan.restores) lines.push(`  Puts back: ${entry.copy.path} (${new Date(entry.copy.takenAt).toISOString()})`);
      for (const entry of plan.untouched) lines.push(`  Leaves as is: ${entry.dbPath}`);
    } else {
      lines.push("Go back: no matching database copy");
    }
    const latest = currentPhase();
    if (latest.state === "failed") lines.push(`Last attempt: ${latest.message} ${latest.next}`);
    lines.push(`Logs: ${deps.logsFolder}`);
    return lines.filter((line, index) => line !== "" || index === 2).join("\n");
  };

  return {
    /** A project opened: ADE started, so later failures are that project's own. */
    noteProjectOpened(): void {
      projectOpened = true;
    },

    noteProjectOpenFailure(args: { projectRoot: string; label: string; error: unknown }): void {
      if (projectOpened || trigger) return;
      const code = errorCodeOf(args.error)
        ?? toAdeRecoveryErrorCode(deps.classifyDatabaseError(args.error, args.projectRoot));
      const detail = errorMessage(args.error);
      if (code === "brain_crash_looping") {
        if (deps.openedOnRunningVersion(null)) return;
        show({ kind: "brain", code, detail, failedStep: null }, { needsUpdate: true });
        return;
      }
      if (deps.openedOnRunningVersion(args.projectRoot)) return;
      if (code && DATABASE_CODES.has(code)) {
        show({ kind: "database", label: args.label, projectRoot: args.projectRoot, code, detail }, { needsUpdate: true });
        return;
      }
      // The brain classified nothing it could name, but it wrote down that
      // the database open failed (`bootstrap.ts`).
      const record = deps.readProjectFailure(args.projectRoot);
      if (isFresh(record) && record.component === "project_db_open" && FAILURE_RECORD_CODES.has(record.code)) {
        show(
          {
            kind: "database",
            label: args.label,
            projectRoot: args.projectRoot,
            code: record.code,
            detail: record.detail ?? record.message,
          },
          { needsUpdate: true },
        );
      }
    },

    noteUpdateTransactionFailed(failedStep: string | null): void {
      if (projectOpened || trigger || !failedStep || !BRAIN_TRANSACTION_STEPS.has(failedStep)) return;
      const record = deps.readMachineFailure();
      if (!isFresh(record)) return;
      if (record.component !== "brain_startup" && record.component !== "project_db_open") return;
      if (!FAILURE_RECORD_CODES.has(record.code)) return;
      show(
        { kind: "brain", code: record.code, detail: record.detail ?? record.message, failedStep },
        { needsUpdate: true },
      );
    },

    noteWindowFailed(kind: "window_crashed" | "window_load_failed", detail: string | null): void {
      // After a project opened on this launch, ADE did start: the window says
      // what broke, but going back is not offered for a crash that came later.
      show({ kind, detail }, { needsUpdate: false, goBack: !projectOpened });
    },

    async handleAction(action: StartupRecoveryAction): Promise<void> {
      logger.info("startupRecovery.action", { action, phase: currentPhase().state });
      switch (action) {
        case "try_again": {
          const relaunching = await deps.relaunch();
          logger.info("startupRecovery.try_again", { relaunching });
          return;
        }
        case "go_back":
          askGoBack();
          return;
        case "confirm_go_back":
          await goBack();
          return;
        case "cancel_go_back":
          if (currentPhase().state === "confirm") setPhase({ state: "idle" });
          return;
        case "open_logs": {
          const error = await deps.openLogsFolder();
          if (error) logger.warn("startupRecovery.open_logs_failed", { folder: deps.logsFolder, error });
          return;
        }
        case "copy_details":
          deps.copyText(details());
          return;
      }
    },

    state: windowState,

    /**
     * From `beforeQuitAndInstall`, after the background service was stopped.
     * Acts only for the install a go-back started; any other install passes.
     * Throws to stop the install, which keeps ADE open and puts the service
     * back (`rollbackQuitAndInstall`).
     */
    async beforeInstall(): Promise<void> {
      const target = armed;
      if (!target) return;
      const installing = deps.updates.getSnapshot().version;
      if (installing !== target.targetVersion) return;
      if (lastBeforeInstallRollbackOk === false) {
        const error = new Error("A previous install rollback did not finish cleanly; refusing to retry go-back restore.");
        failAfterHandoffAbort(target.targetVersion, false, { error: errorMessage(error) });
        throw error;
      }
      lastBeforeInstallRollbackOk = null;
      try {
        await deps.releaseDatabases();
        const restored = deps.restoreCopies(target, armedLevel);
        let undoWentBack: (() => void) | null = null;
        try {
          const maybeUndo = deps.recordWentBack({
            fromVersion: runningVersion,
            toVersion: target.targetVersion,
            targetLevel: armedLevel,
          });
          if (typeof maybeUndo === "function") undoWentBack = maybeUndo;
        } catch (error) {
          // Only costs the skip: the older build may offer this one again.
          logger.warn("startupRecovery.went_back_record_failed", { error: errorMessage(error) });
        }
        pendingBeforeInstallRollback = { target, restored, undoWentBack };
        // The beta gate reads this: a machine left this build because it
        // could not start (RELEASE_HEALTH_EVENTS in logBridge.ts).
        logger.info("startupRecovery.went_back", {
          fromVersion: runningVersion,
          toVersion: target.targetVersion,
          trigger: trigger?.kind ?? null,
          code: trigger && "code" in trigger ? trigger.code : null,
          restored: restored.length,
          kept: restored.filter((entry) => entry.keptAs).length,
          platform: deps.platform,
        });
        logger.flushSync?.();
      } catch (error) {
        const failure = restoreFailureOf(error);
        if (failure?.copyMissing) {
          failGoBack(`What ${BRAND.NAME} can put back changed while it was downloading.`, "Press Go back to see it again.", { reason: "copy_missing" });
        } else if (failure && !failure.rolledBack) {
          failGoBack(
            `${BRAND.NAME} couldn't finish putting your data back. Nothing was deleted: your data is in copies on this computer.`,
            `Don't use ${BRAND.NAME} yet. ${SUPPORT}`,
            { reason: "restore_partial", error: errorMessage(error) },
          );
        } else {
          failGoBack(
            `${BRAND.NAME} couldn't put your data back, so it stayed on ${runningVersion}. Nothing was changed.`,
            `Close any other copy of ${BRAND.NAME}, and any terminal running the ${BRAND.CLI} command. ${AGAIN}`,
            { reason: "restore", error: errorMessage(error) },
          );
        }
        throw error;
      }
    },

    /**
     * Rolls forward / reverts `beforeInstall()` if the native installer handoff
     * fails after databases and `wentBack` records were swapped. Idempotent.
     */
    rollbackBeforeInstall(reason = "install_rollback"): boolean {
      return rollbackPendingBeforeInstall(reason);
    },
  };
}

export type StartupRecovery = ReturnType<typeof createStartupRecovery>;
