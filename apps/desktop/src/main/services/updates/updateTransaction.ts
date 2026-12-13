import fs from "node:fs";

import type {
  UpdateTransactionResult,
  UpdateTransactionStep,
  UpdateTransactionStepId,
} from "../../../shared/types";
import { BRAND } from "../../../shared/brand";
import { DB_COMPAT_LEVEL } from "../../../shared/releaseCompat";
import { scrubFreeTextThenCut } from "../../../shared/sentry/scrub";
import { listLocalDatabases, type LocalDatabase } from "../startupRecovery/databaseCopies";
import { dbCompatLevelOf } from "../state/dbCompatRecord";
import { openReadonlyDatabase, runQuickCheck } from "../state/kvDb";

export type {
  UpdateTransactionResult,
  UpdateTransactionStep,
  UpdateTransactionStepId,
  UpdateTransactionStepStatus,
} from "../../../shared/types";

/**
 * One plain line per step, naming what failed. Applying an update is one
 * transaction — app swap, background service reinstalled, service restarted,
 * service answering — so a failure has to say which of those four did not
 * happen instead of leaving a silently broken app. Titles, not instructions:
 * the renderer's notice offers the way out (Fix it, then Restart ADE, then
 * Reset ADE) and can name a sharper cause from the live service status.
 */
export const UPDATE_TRANSACTION_FAILURE_COPY: Record<UpdateTransactionStepId, string> = {
  swap: `The update didn't finish installing. ${BRAND.NAME} is still on the old version.`,
  service: `${BRAND.NAME}'s background service didn't start after the update`,
  restart: `${BRAND.NAME}'s background service didn't restart after the update`,
  health: `${BRAND.NAME}'s background service isn't responding after the update`,
};

export const UPDATE_TRANSACTION_DATABASE_HEALTH_FAILURE_COPY =
  `${BRAND.NAME} couldn't open a project database after the update`;

export type UpdateTransactionStepOutcome = {
  ok: boolean;
  /** Technical detail for the log. Never rendered as the failure line. */
  detail?: string;
};

/** Open/migration health of one local or registered project database. */
export type UpdateTransactionDatabaseHealth = {
  label: string;
  dbPath?: string;
  ok: boolean;
  error?: string | null;
};

export type UpdateTransactionHealthOutcome = UpdateTransactionStepOutcome & {
  version: string | null;
  /**
   * Optional per-database open results verified after the service answered.
   * Any failed entry fails the `health` step even when the service ping passed,
   * so a project DB migration failure never passes the post-update transaction.
   */
  databases?: readonly UpdateTransactionDatabaseHealth[];
};

export type UpdateTransactionDeps = {
  /**
   * The effective app version now running after the swap (active verified JS
   * layer version when layered, otherwise `app.getVersion()`).
   */
  installedVersion: string | null;
  /**
   * The version the update was supposed to deliver, when it is known. A
   * relaunch on anything else means the swap did not land.
   */
  expectedVersion?: string | null;
  /** Reinstall the per-user background service so it points at the new app. */
  reinstallService: () => Promise<UpdateTransactionStepOutcome>;
  /**
   * Restart the background service and wait for it to come back.
   * `serviceReinstallFailed`: the reinstall before it failed, so the restart
   * must really happen (it reinstalls the service); a brain that already
   * answers on the new version (the app's own fallback, say) proves nothing.
   */
  restartService: (options: { serviceReinstallFailed: boolean }) => Promise<UpdateTransactionStepOutcome>;
  /** Side-effect-free probe: is the service answering, on compatible code, and are databases healthy? */
  checkHealth: () => Promise<UpdateTransactionHealthOutcome>;
  /**
   * Optional probe returning per-database open results for registered
   * databases. Merged with any inline `checkHealth().databases` and summarized
   * once inside the `health` step; any failed entry or thrown error fails `health`.
   */
  checkDatabases?: () => Promise<readonly UpdateTransactionDatabaseHealth[]>;
};

function failureDetail(error: unknown): string {
  return error instanceof Error ? error.message : String(error ?? "unknown");
}

function step(
  id: UpdateTransactionStepId,
  status: UpdateTransactionStep["status"],
  detail: string,
): UpdateTransactionStep {
  return { id, status, detail };
}

export function summarizeDatabaseHealth(
  databases: readonly UpdateTransactionDatabaseHealth[],
): { ok: boolean; failed: UpdateTransactionDatabaseHealth[]; detail: string } {
  const failed = databases.filter((entry) => !entry.ok);
  if (failed.length === 0) {
    return {
      ok: true,
      failed: [],
      detail: databases.length > 0
        ? `Verified ${databases.length} database${databases.length === 1 ? "" : "s"} opened cleanly.`
        : "",
    };
  }
  const summary = failed
    .map((entry) => (entry.error ? `${entry.label} (${entry.error})` : entry.label))
    .join("; ");
  return {
    ok: false,
    failed,
    detail: `Database health check failed (${failed.length}/${databases.length}): ${summary}`,
  };
}

/**
 * Probes one local SQLite database read-only for compatibility level and
 * `PRAGMA quick_check` health. Shared between Desktop's post-update
 * `checkDatabases` hook and DAEX Cloud's `/booted` health report.
 */
export function probeLocalDatabaseHealth(
  dbPath: string,
  runningCompatLevel: number = DB_COMPAT_LEVEL,
): { ok: boolean; compat: number | null; error?: string } {
  const compat = dbCompatLevelOf(dbPath);
  if (compat === "unreadable") {
    return { ok: false, compat: null, error: "Database compatibility record is unreadable." };
  }
  if (compat > runningCompatLevel) {
    return {
      ok: false,
      compat,
      error: `Database compatibility level ${compat} exceeds running build level ${runningCompatLevel}.`,
    };
  }
  let db: ReturnType<typeof openReadonlyDatabase> | null = null;
  try {
    db = openReadonlyDatabase(dbPath);
    const check = runQuickCheck(db);
    return check.healthy
      ? { ok: true, compat }
      : { ok: false, compat, error: scrubFreeTextThenCut(check.detail, 200) };
  } catch (error) {
    return {
      ok: false,
      compat,
      error: scrubFreeTextThenCut(error instanceof Error ? error.message : String(error), 200),
    };
  } finally {
    try {
      db?.close();
    } catch {
      // Read-only close is best effort.
    }
  }
}

/**
 * Probes every existing local/registered database (machine, personal, Scouts,
 * and registered projects) through `probeDatabase`, skipping databases that do
 * not exist on disk yet. Returns a `UpdateTransactionDatabaseCheckOutcome`
 * ready for `runUpdateTransaction`'s `checkDatabases` or `checkHealth.databases`.
 */
export async function verifyRegisteredDatabasesHealth(args: {
  probeDatabase: (database: LocalDatabase) => Promise<{ ok: boolean; error?: string | null }>;
  listDatabases?: () => LocalDatabase[];
  exists?: (dbPath: string) => boolean;
}): Promise<UpdateTransactionDatabaseHealth[]> {
  const list = args.listDatabases ?? listLocalDatabases;
  const exists = args.exists ?? fs.existsSync;
  const databases = list().filter((database) => exists(database.dbPath));
  const results: UpdateTransactionDatabaseHealth[] = [];
  for (const database of databases) {
    try {
      const outcome = await args.probeDatabase(database);
      results.push({
        label: database.label,
        dbPath: database.dbPath,
        ok: outcome.ok,
        error: outcome.error ?? null,
      });
    } catch (error) {
      results.push({
        label: database.label,
        dbPath: database.dbPath,
        ok: false,
        error: failureDetail(error),
      });
    }
  }
  return results;
}

/**
 * Runs the post-relaunch verification sequence and reports it as one typed
 * result. Pure apart from the injected dependencies: no Electron, no timers, no
 * globals, so the whole matrix is testable.
 *
 * Every step runs at most once. A failure stops the sequence and every later
 * step is recorded as `skipped`, with one exception: a failed service
 * reinstall still goes on to the restart, because the restart reinstalls the
 * service itself. A Windows install that failed for a moment (a lock, a file an
 * antivirus held) then gets its second try there instead of failing the whole
 * update (ADE-DESKTOP-5M). When the restart and the health check then pass,
 * the update is done and the service step says it was recovered; when they do
 * not, the service step stays the reported failure. A dependency that throws
 * becomes a `failed` step — this never rejects.
 */
export async function runUpdateTransaction(
  deps: UpdateTransactionDeps,
): Promise<UpdateTransactionResult> {
  const steps: UpdateTransactionStep[] = [];
  const installedVersion = deps.installedVersion?.trim() || null;
  const expectedVersion = deps.expectedVersion?.trim() || null;

  const finish = (
    failedStep: UpdateTransactionStepId | null,
    failureMessageOverride?: string,
  ): UpdateTransactionResult => {
    if (failedStep) {
      for (const id of ["swap", "service", "restart", "health"] as const) {
        if (!steps.some((entry) => entry.id === id)) {
          steps.push(step(id, "skipped", "Skipped after an earlier step failed."));
        }
      }
    }
    return {
      ok: failedStep == null,
      version: installedVersion,
      steps,
      failureMessage: failedStep ? (failureMessageOverride ?? UPDATE_TRANSACTION_FAILURE_COPY[failedStep]) : null,
    };
  };

  if (!installedVersion || (expectedVersion && installedVersion !== expectedVersion)) {
    steps.push(step(
      "swap",
      "failed",
      installedVersion
        ? `Running ${installedVersion}, expected ${expectedVersion}.`
        : "The running app version could not be read.",
    ));
    return finish("swap");
  }
  steps.push(step("swap", "ok", `Running ${installedVersion}.`));

  let serviceOutcome: UpdateTransactionStepOutcome;
  try {
    serviceOutcome = await deps.reinstallService();
  } catch (error) {
    serviceOutcome = { ok: false, detail: failureDetail(error) };
  }
  const serviceFailed = !serviceOutcome.ok;
  const serviceIndex = steps.push(step("service", serviceFailed ? "failed" : "ok", serviceOutcome.detail ?? "")) - 1;
  /** The step to report: a failed reinstall stays the cause of any later failure. */
  const failAt = (
    id: UpdateTransactionStepId,
    failureMessageOverride?: string,
  ): UpdateTransactionResult => finish(serviceFailed ? "service" : id, serviceFailed ? undefined : failureMessageOverride);

  let restartOutcome: UpdateTransactionStepOutcome;
  try {
    restartOutcome = await deps.restartService({ serviceReinstallFailed: serviceFailed });
  } catch (error) {
    steps.push(step("restart", "failed", failureDetail(error)));
    return failAt("restart");
  }
  if (!restartOutcome.ok) {
    steps.push(step("restart", "failed", restartOutcome.detail ?? ""));
    return failAt("restart");
  }
  steps.push(step("restart", "ok", restartOutcome.detail ?? ""));

  let healthOutcome: UpdateTransactionHealthOutcome;
  try {
    healthOutcome = await deps.checkHealth();
  } catch (error) {
    steps.push(step("health", "failed", failureDetail(error)));
    return failAt("health");
  }
  const baseHealthDetail = healthOutcome.detail
    ?? (healthOutcome.version ? `Background service is running ${healthOutcome.version}.` : "");
  if (!healthOutcome.ok) {
    steps.push(step("health", "failed", baseHealthDetail));
    return failAt("health");
  }

  const checkedDatabases: UpdateTransactionDatabaseHealth[] = [
    ...(healthOutcome.databases ?? []),
  ];
  if (deps.checkDatabases) {
    try {
      checkedDatabases.push(...(await deps.checkDatabases()));
    } catch (error) {
      steps.push(step("health", "failed", `Database health check threw: ${failureDetail(error)}`));
      return failAt("health", UPDATE_TRANSACTION_DATABASE_HEALTH_FAILURE_COPY);
    }
  }
  let dbDetail = "";
  if (checkedDatabases.length > 0) {
    const summary = summarizeDatabaseHealth(checkedDatabases);
    if (!summary.ok) {
      steps.push(step("health", "failed", summary.detail));
      return failAt("health", UPDATE_TRANSACTION_DATABASE_HEALTH_FAILURE_COPY);
    }
    dbDetail = summary.detail;
  }

  const healthDetail = [baseHealthDetail, dbDetail].filter(Boolean).join(" ");
  steps.push(step("health", "ok", healthDetail));
  if (serviceFailed) {
    // The restart reinstalled the service and the new build answers.
    steps[serviceIndex] = step("service", "ok", `Recovered by the restart. The first reinstall failed: ${steps[serviceIndex]!.detail}`);
  }

  return finish(null);
}

/**
 * The steps as a report may carry them: each detail scrubbed of paths under
 * the home folder, emails and secrets, and cut short. Step details quote the
 * runtime socket, the service launcher and installer output.
 */
export function scrubbedTransactionSteps(steps: readonly UpdateTransactionStep[]): UpdateTransactionStep[] {
  return steps.map((entry) => ({ ...entry, detail: entry.detail ? scrubFreeTextThenCut(entry.detail, 300) : entry.detail }));
}
