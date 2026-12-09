import fs from "node:fs";
import os from "node:os";
import path from "node:path";

import {
  defaultHomeSpellings,
  isRealDirectory,
  resolveDefaultAdeHome,
} from "../../../shared/adeDirNames";
import { DEFAULT_AUTO_UPDATE_PREFERENCES } from "../../../shared/types/core";
import { scrubFreeTextThenCut } from "../../../shared/sentry/scrub";
import {
  bareSemverOrNull,
  normalizeUpdateTrack,
  parseUpdatePolicy,
  updateTrackOfVersion,
  upsertSkippedVersionInPolicy,
  type UpdatePolicyRecord,
  type UpdateTrack,
} from "../../../shared/updateTrack";
import type { Logger } from "../logging/logger";
import { pathsEqual } from "../shared/pathCompare";
import {
  readJsonWithRecovery,
  writeFileAtomic,
  writeJsonWithPrevious,
} from "../state/durableFile";
import { readGlobalStateForUpdate, writeGlobalState } from "../state/globalState";

/**
 * Shared machine-level update deny-list and rollback metadata, stored beside
 * `update-track.json` at `~/.ade/update-policy.json` (with `.lkg` backup).
 *
 * Schema matches the cross-lane contract shared with Desktop, Brain, and CLI:
 * `{ schema: 1, skippedVersions: [{ version, reason, recordedAt, toVersion? }],
 *    lastKnownGoodVersion?, minCompatLevel?, recentlyInstalledUpdate?, updatedAt? }`.
 */
export const UPDATE_POLICY_FILE = "update-policy.json";
const UPDATE_TRACK_FILE = "update-track.json";

/**
 * Matches `resolveMachineAdeDir` in `machineLayout.ts` (including mapping an
 * explicit legacy `~/.ade` / `~/.ade-alpha` `ADE_HOME` onto its moved `~/.daex`
 * spelling when present), without crossing the desktop → ade-cli import boundary.
 */
function resolveAdeHomeDir(env: NodeJS.ProcessEnv = process.env): string {
  const fromEnv = env.ADE_HOME?.trim();
  if (!fromEnv) return resolveDefaultAdeHome(null);
  const explicit = path.resolve(fromEnv);
  const home = os.homedir();
  for (const channel of [null, "alpha"] as const) {
    const [current, legacy] = defaultHomeSpellings(channel, home);
    if (pathsEqual(explicit, legacy)) {
      return isRealDirectory(current) ? current : explicit;
    }
  }
  return explicit;
}

export function updatePolicyFilePath(env: NodeJS.ProcessEnv = process.env): string {
  return path.join(resolveAdeHomeDir(env), UPDATE_POLICY_FILE);
}

function updateTrackPath(env: NodeJS.ProcessEnv = process.env): string {
  return path.join(resolveAdeHomeDir(env), UPDATE_TRACK_FILE);
}

function isPolicyObject(value: unknown): value is Record<string, unknown> {
  return Boolean(value && typeof value === "object" && !Array.isArray(value));
}

export function readUpdatePolicy(
  env: NodeJS.ProcessEnv = process.env,
  logger?: Pick<Logger, "warn">,
): UpdatePolicyRecord {
  const recovered = readJsonWithRecovery(updatePolicyFilePath(env), isPolicyObject);
  if (recovered.source === "previous") {
    logger?.warn("startupRecovery.update_policy_recovered_from_lkg", {});
  } else if (recovered.source === "unrecoverable") {
    logger?.warn("startupRecovery.update_policy_unrecoverable", {});
  }
  if (recovered.value === null) return { schema: 1, skippedVersions: [] };
  return parseUpdatePolicy(recovered.value);
}

/**
 * Reads every version this machine refuses to re-install: `~/.ade/update-policy.json`
 * `skippedVersions` merged with legacy desktop `ade-state.json` `wentBackFrom`.
 */
export function readMachineSkippedVersions(args: {
  env?: NodeJS.ProcessEnv;
  globalStatePath?: string;
  logger?: Pick<Logger, "warn">;
  onPolicyReadError?: (error: unknown) => void;
} = {}): string[] {
  const env = args.env ?? process.env;
  const skipped = new Set<string>();
  try {
    for (const entry of readUpdatePolicy(env, args.logger).skippedVersions) {
      if (entry.version) skipped.add(entry.version);
    }
  } catch (error) {
    args.logger?.warn("autoUpdate.update_policy_read_failed", {
      error: scrubFreeTextThenCut(error instanceof Error ? error.message : String(error), 300),
    });
    args.onPolicyReadError?.(error);
  }
  if (args.globalStatePath) {
    try {
      const wentBack = readGlobalStateForUpdate(args.globalStatePath).wentBackFrom?.version;
      if (typeof wentBack === "string" && wentBack.trim()) skipped.add(wentBack.trim());
    } catch {
      // Best effort: update-policy.json is the primary store.
    }
  }
  return [...skipped];
}

export function writeUpdatePolicy(
  policy: UpdatePolicyRecord,
  env: NodeJS.ProcessEnv = process.env,
): UpdatePolicyRecord {
  const filePath = updatePolicyFilePath(env);
  fs.mkdirSync(path.dirname(filePath), { recursive: true });
  writeJsonWithPrevious(filePath, policy, { fsync: true });
  return policy;
}

export function recordWentBackInUpdatePolicy(args: {
  fromVersion: string;
  toVersion: string;
  minCompatLevel?: number;
  reason?: string;
  env?: NodeJS.ProcessEnv;
  logger?: Pick<Logger, "warn">;
  now?: () => Date;
}): UpdatePolicyRecord {
  const env = args.env ?? process.env;
  const nowIso = (args.now ?? (() => new Date()))().toISOString();
  const current = readUpdatePolicy(env, args.logger);
  const next = upsertSkippedVersionInPolicy(
    current,
    {
      version: args.fromVersion,
      reason: args.reason ?? "went_back",
      recordedAt: nowIso,
      toVersion: args.toVersion,
    },
    {
      lastKnownGoodVersion: args.toVersion,
      ...(args.minCompatLevel !== undefined ? { minCompatLevel: args.minCompatLevel } : {}),
      updatedAt: nowIso,
    },
  );
  return writeUpdatePolicy(next, env);
}

type SavedTrackSnapshot = {
  track: UpdateTrack;
  pendingSwitchFrom?: UpdateTrack;
};

function readTrackFile(
  filePath: string,
  logger: Pick<Logger, "warn">,
): SavedTrackSnapshot | null {
  let raw: string;
  try {
    raw = fs.readFileSync(filePath, "utf8");
  } catch (error) {
    if ((error as NodeJS.ErrnoException)?.code !== "ENOENT") {
      logger.warn("startupRecovery.update_track_read_failed", {
        filePath: scrubFreeTextThenCut(filePath, 300),
        code: (error as NodeJS.ErrnoException)?.code ?? null,
        error: scrubFreeTextThenCut(error instanceof Error ? error.message : String(error), 300),
      });
    }
    return null;
  }
  try {
    const parsed = JSON.parse(raw) as unknown;
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return null;
    const record = parsed as Record<string, unknown>;
    const track = normalizeUpdateTrack(record.track);
    if (!track) return null;
    const pendingSwitchFrom = normalizeUpdateTrack(record.pendingSwitchFrom);
    return {
      track,
      ...(pendingSwitchFrom ? { pendingSwitchFrom } : {}),
    };
  } catch (error) {
    logger.warn("startupRecovery.update_track_read_failed", {
      filePath: scrubFreeTextThenCut(filePath, 300),
      error: scrubFreeTextThenCut(error instanceof Error ? error.message : String(error), 300),
    });
    return null;
  }
}

function writeTrackFile(filePath: string, track: UpdateTrack, now: () => Date): void {
  fs.mkdirSync(path.dirname(filePath), { recursive: true });
  writeFileAtomic(
    filePath,
    `${JSON.stringify({ track, updatedAt: now().toISOString() }, null, 2)}\n`,
    { fsync: true },
  );
}

type RawFileSnapshot = { exists: true; content: Buffer } | { exists: false };

function captureRawFile(filePath: string): RawFileSnapshot {
  try {
    return { exists: true, content: fs.readFileSync(filePath) };
  } catch (error) {
    if ((error as NodeJS.ErrnoException)?.code === "ENOENT") return { exists: false };
    throw error;
  }
}

function restoreRawFile(filePath: string, snapshot: RawFileSnapshot): void {
  if (!snapshot.exists) {
    fs.rmSync(filePath, { force: true });
    return;
  }
  fs.mkdirSync(path.dirname(filePath), { recursive: true });
  writeFileAtomic(filePath, snapshot.content, { fsync: true });
}

/**
 * Records a "Go back" transition across all three machine update files so
 * rolling back across tracks (e.g. Beta → Stable) never deadlocks future
 * updates and every updater surface (Desktop, Brain, CLI) honors the skip:
 *
 * 1. `ade-state.json`: `wentBackFrom` + `automaticInstall: false` (backwards
 *    compatible with older builds).
 * 2. `~/.ade/update-track.json`: updated to `toVersion`'s track whenever
 *    crossing tracks or differing from the saved track (clears stale pending
 *    switches too), preventing the Beta → Go back → Stable deadlock where
 *    `isOrdinaryUpdateOffer` sees `runningTrack !== selectedTrack`.
 * 3. `~/.ade/update-policy.json` (with `.lkg` backup): appends `fromVersion`
 *    to `skippedVersions`, sets `lastKnownGoodVersion` to `toVersion`, records
 *    `minCompatLevel`, and preserves any `recentlyInstalledUpdate`.
 *
 * Returns an undo callback that restores every modified file (and `.lkg`
 * backup) back to its exact prior bytes (or removes files that did not exist
 * before) if the native installer handoff fails right after `beforeInstall`.
 */
export function recordMachineWentBack(args: {
  globalStatePath: string;
  fromVersion: string;
  toVersion: string;
  targetLevel?: number;
  logger: Pick<Logger, "info" | "warn" | "error">;
  env?: NodeJS.ProcessEnv;
  now?: () => Date;
}): () => void {
  const { globalStatePath, targetLevel, logger } = args;
  const fromVersion = bareSemverOrNull(args.fromVersion) ?? args.fromVersion.trim();
  const toVersion = bareSemverOrNull(args.toVersion) ?? args.toVersion.trim();
  const env = args.env ?? process.env;
  const now = args.now ?? (() => new Date());
  const trackPath = updateTrackPath(env);
  const policyPath = updatePolicyFilePath(env);

  const modifiedFiles: Array<{ path: string; snapshot: RawFileSnapshot }> = [];
  const captureBeforeWrite = (filePath: string): void => {
    modifiedFiles.push({ path: filePath, snapshot: captureRawFile(filePath) });
  };

  // 1. ade-state.json (`wentBackFrom` + `automaticInstall: false`)
  try {
    const state = readGlobalStateForUpdate(globalStatePath);
    const automaticInstall = state.autoUpdatePreferences?.automaticInstall === true;
    captureBeforeWrite(globalStatePath);
    writeGlobalState(globalStatePath, {
      ...state,
      autoUpdatePreferences: {
        automaticInstall: false,
        onlyWhenIdle: state.autoUpdatePreferences?.onlyWhenIdle ?? DEFAULT_AUTO_UPDATE_PREFERENCES.onlyWhenIdle,
      },
      wentBackFrom: {
        version: fromVersion,
        toVersion,
        at: now().toISOString(),
        pausedAutomaticInstall: automaticInstall,
      },
    });
    logger.info("startupRecovery.automatic_install_paused", { fromVersion, toVersion, wasOn: automaticInstall });
  } catch (error) {
    logger.error("startupRecovery.went_back_state_write_failed", {
      fromVersion,
      toVersion,
      error: scrubFreeTextThenCut(error instanceof Error ? error.message : String(error), 300),
    });
  }

  // 2. ~/.ade/update-track.json (prevent Beta → Go back → Stable deadlock)
  try {
    const targetTrack = updateTrackOfVersion(toVersion);
    const fromTrack = updateTrackOfVersion(fromVersion);
    const savedTrack = readTrackFile(trackPath, logger);
    if (
      targetTrack !== fromTrack
      || (savedTrack != null && savedTrack.track !== targetTrack)
      || savedTrack?.pendingSwitchFrom != null
    ) {
      captureBeforeWrite(trackPath);
      writeTrackFile(trackPath, targetTrack, now);
      logger.info("startupRecovery.update_track_updated", {
        fromVersion,
        toVersion,
        fromTrack,
        toTrack: targetTrack,
        previousSavedTrack: savedTrack?.track ?? null,
      });
    }
  } catch (error) {
    logger.error("startupRecovery.update_track_write_failed", {
      fromVersion,
      toVersion,
      error: scrubFreeTextThenCut(error instanceof Error ? error.message : String(error), 300),
    });
  }

  // 3. ~/.ade/update-policy.json (shared cross-surface deny-list + .lkg backup)
  try {
    captureBeforeWrite(policyPath);
    captureBeforeWrite(`${policyPath}.lkg`);
    recordWentBackInUpdatePolicy({
      fromVersion,
      toVersion,
      minCompatLevel: targetLevel,
      env,
      logger,
      now,
    });
  } catch (error) {
    logger.error("startupRecovery.update_policy_write_failed", {
      fromVersion,
      toVersion,
      error: scrubFreeTextThenCut(error instanceof Error ? error.message : String(error), 300),
    });
  }

  return () => {
    let firstError: unknown = null;
    for (const entry of [...modifiedFiles].reverse()) {
      try {
        restoreRawFile(entry.path, entry.snapshot);
      } catch (error) {
        logger.error("startupRecovery.went_back_file_restore_failed", {
          filePath: scrubFreeTextThenCut(entry.path, 300),
          error: scrubFreeTextThenCut(error instanceof Error ? error.message : String(error), 300),
        });
        if (!firstError) firstError = error;
      }
    }
    if (firstError) throw firstError;
  };
}
