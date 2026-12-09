import fs from "node:fs";
import path from "node:path";

import { resolveDefaultAdeHome } from "../../../shared/adeDirNames";
import { DEFAULT_AUTO_UPDATE_PREFERENCES } from "../../../shared/types/core";
import {
  normalizeUpdateTrack,
  parseUpdatePolicy,
  updateTrackOfVersion,
  upsertSkippedVersionInPolicy,
  type UpdatePolicyRecord,
  type UpdateTrack,
} from "../../../shared/updateTrack";
import type { Logger } from "../logging/logger";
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

function resolveAdeHomeDir(env: NodeJS.ProcessEnv = process.env, explicitAdeDir?: string): string {
  if (explicitAdeDir?.trim()) return path.resolve(explicitAdeDir.trim());
  const fromEnv = env.ADE_HOME?.trim();
  if (fromEnv) return path.resolve(fromEnv);
  return resolveDefaultAdeHome(null);
}

export function updatePolicyFilePath(
  env: NodeJS.ProcessEnv = process.env,
  adeDir?: string,
): string {
  return path.join(resolveAdeHomeDir(env, adeDir), UPDATE_POLICY_FILE);
}

function updateTrackPath(env: NodeJS.ProcessEnv = process.env, adeDir?: string): string {
  return path.join(resolveAdeHomeDir(env, adeDir), UPDATE_TRACK_FILE);
}

function isPolicyObject(value: unknown): value is Record<string, unknown> {
  return Boolean(value && typeof value === "object" && !Array.isArray(value));
}

export function readUpdatePolicy(
  env: NodeJS.ProcessEnv = process.env,
  adeDir?: string,
): UpdatePolicyRecord {
  const recovered = readJsonWithRecovery(updatePolicyFilePath(env, adeDir), isPolicyObject);
  if (recovered.value === null) return { schema: 1, skippedVersions: [] };
  return parseUpdatePolicy(recovered.value);
}

export function writeUpdatePolicy(
  policy: UpdatePolicyRecord,
  env: NodeJS.ProcessEnv = process.env,
  adeDir?: string,
): UpdatePolicyRecord {
  const filePath = updatePolicyFilePath(env, adeDir);
  fs.mkdirSync(path.dirname(filePath), { recursive: true });
  writeJsonWithPrevious(filePath, policy, { fsync: true });
  return policy;
}

export function recordWentBackInUpdatePolicy(args: {
  fromVersion: string;
  toVersion: string;
  minCompatLevel?: number | null;
  reason?: string;
  env?: NodeJS.ProcessEnv;
  adeDir?: string;
  now?: () => Date;
}): UpdatePolicyRecord {
  const env = args.env ?? process.env;
  const nowIso = (args.now ?? (() => new Date()))().toISOString();
  const current = readUpdatePolicy(env, args.adeDir);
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
      ...(args.minCompatLevel != null ? { minCompatLevel: args.minCompatLevel } : {}),
      updatedAt: nowIso,
    },
  );
  return writeUpdatePolicy(next, env, args.adeDir);
}

type SavedTrackSnapshot = {
  track: UpdateTrack;
  pendingSwitchFrom?: UpdateTrack;
};

function readTrackFile(filePath: string): SavedTrackSnapshot | null {
  try {
    const parsed = JSON.parse(fs.readFileSync(filePath, "utf8")) as Record<string, unknown>;
    const track = normalizeUpdateTrack(parsed?.track);
    if (!track) return null;
    const pendingSwitchFrom = normalizeUpdateTrack(parsed?.pendingSwitchFrom);
    return {
      track,
      ...(pendingSwitchFrom ? { pendingSwitchFrom } : {}),
    };
  } catch {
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
  targetLevel?: number | null;
  logger: Pick<Logger, "info" | "warn">;
  env?: NodeJS.ProcessEnv;
  adeDir?: string;
  now?: () => Date;
}): () => void {
  const { globalStatePath, targetLevel, logger, adeDir } = args;
  const fromVersion = args.fromVersion.trim().replace(/^v/i, "");
  const toVersion = args.toVersion.trim().replace(/^v/i, "");
  const env = args.env ?? process.env;
  const now = args.now ?? (() => new Date());
  const trackPath = updateTrackPath(env, adeDir);
  const policyPath = updatePolicyFilePath(env, adeDir);

  const modifiedFiles: Array<{ path: string; snapshot: RawFileSnapshot }> = [];
  const captureBeforeWrite = (filePath: string): void => {
    modifiedFiles.push({ path: filePath, snapshot: captureRawFile(filePath) });
  };

  // 1. ade-state.json (`wentBackFrom` + `automaticInstall: false`)
  try {
    const state = readGlobalStateForUpdate(globalStatePath);
    const automaticInstall = state.autoUpdatePreferences?.automaticInstall === true;
    captureBeforeWrite(globalStatePath);
    captureBeforeWrite(`${globalStatePath}.lkg`);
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
    logger.warn("startupRecovery.went_back_state_write_failed", {
      fromVersion,
      toVersion,
      error: error instanceof Error ? error.message : String(error),
    });
  }

  // 2. ~/.ade/update-track.json (prevent Beta → Go back → Stable deadlock)
  try {
    const targetTrack = updateTrackOfVersion(toVersion);
    const fromTrack = updateTrackOfVersion(fromVersion);
    const savedTrack = readTrackFile(trackPath);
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
    logger.warn("startupRecovery.update_track_write_failed", {
      fromVersion,
      toVersion,
      error: error instanceof Error ? error.message : String(error),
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
      adeDir,
      now,
    });
  } catch (error) {
    logger.warn("startupRecovery.update_policy_write_failed", {
      fromVersion,
      toVersion,
      error: error instanceof Error ? error.message : String(error),
    });
  }

  return () => {
    let firstError: unknown = null;
    for (const entry of [...modifiedFiles].reverse()) {
      try {
        restoreRawFile(entry.path, entry.snapshot);
      } catch (error) {
        if (!firstError) firstError = error;
      }
    }
    if (firstError) throw firstError;
  };
}
