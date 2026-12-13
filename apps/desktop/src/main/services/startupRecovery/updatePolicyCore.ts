import fs from "node:fs";
import os from "node:os";
import path from "node:path";

import {
  defaultHomeSpellings,
  isRealDirectory,
  resolveDefaultAdeHome,
} from "../../../shared/adeDirNames";
import {
  parseUpdatePolicy,
  upsertSkippedVersionInPolicy,
  type UpdatePolicyRecord,
} from "../../../shared/updateTrack";
import type { Logger } from "../logging/logger";
import { pathsEqual } from "../shared/pathCompare";
import { readJsonWithRecovery, writeJsonWithPrevious } from "../state/durableFile";

// The paths of the machine update files and the read and write of
// `update-policy.json`, apart from `updatePolicyFile.ts` (which re-exports the
// policy functions): the boot shim
// (`bootShimEntry.ts`) records a "went back" here, and every source file it
// bundles is part of the shell's `shellNativeHash`
// (scripts/release-tools/layers/shell-compat.mjs). So no import here may reach
// `globalState.ts`, `shared/types`, or cloud code.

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

export function updateTrackFilePath(env: NodeJS.ProcessEnv = process.env): string {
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
