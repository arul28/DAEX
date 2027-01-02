import { LEGACY_DB_COMPAT_LEVEL } from "../../../desktop/src/shared/releaseCompat";
import { compareUpdateVersions } from "../../../desktop/src/shared/updateVersions";
import { daexLegacyHeartbeatTrack, daexLegacyHeartbeatTracks } from "../daexUpdatesHost";
import { resolveEffectiveAccountTrack, resolveEffectiveAccountTracks } from "../updates/rolloutRings";
import type { EffectiveAccountTrack } from "../updates/types";
import { captureUpdateControl, type CloudWaitUntil } from "./analytics";
import type { CloudInstance, CloudRollbackOutcome, CloudUpdateChannel, CloudUpdateCheck, CloudUpdateReason, CloudUpdateState } from "./contract";
export type { CloudRollbackOutcome };
import { isCloudBlocked } from "./blocks";
import { AWAKE_COMPUTER_CAP, SMALL_NO_CARDS_RATE_MILLI, isMeteredStatus, isRestingStatus } from "./plans";
import { computersSigningIn, foundSignedOut, recordIfSignedOut } from "./computerSignIn";
import { COMPUTER_UPDATING_MESSAGE, deleteClaimCutoff, notDeletingSql, notInJobSql } from "./jobs";
import { smallUsesNoHours } from "./sponsoredSmall";
import { CloudProviderError, type CloudProvider } from "./provider";
import {
  AWAKE_CAP_COUNT_SQL,
  PENDING_TIMEOUT_MS,
  clearBackupRestStatement,
  freeWakeStatements,
  isOutOfHoursFor,
  listComputers,
  liveUpstreamLeftMilli,
  liveUsedMilli,
  loadAccount,
  logCloud,
  powerLogStatement,
  reportCloudFailure,
  settleStatements,
  statusChangeStatements,
  statusGuard,
  wakeGuardBaselineStatement,
  type CloudEnv,
  type ComputerRow,
} from "./store";

/**
 * Cloud computers update themselves (README, "Updates").
 *
 * The server keeps one image setting per channel (`template_version_stable`,
 * `template_version_beta`; `template_version` is the older single setting and
 * the fallback). A computer updates only when nothing runs on it: when a
 * resting computer wakes for real use (`reason: "wake"`), or when its own
 * brain says it is idle (`reason: "idle"`). One that only a chat's timer keeps
 * awake for hours counts as idle (`updateKeptAwakeByTimer`, `cron.ts`). A resting computer is never woken
 * solely to update (every wake is use). Older rows may still name `asleep`.
 * The brain reports in after it boots (`POST .../booted`); an update with no
 * report is rolled back once.
 *
 * Automatic updates go only to an image a passed template check named in
 * `auto_update_<channel>` (infra/ade-cloud/promote-template.mjs). A person's
 * "Update this computer" goes to the channel's image whatever that says.
 *
 * The minutes awake for an automatic update are free: they ride a free window
 * (`free_wake_started_at`/`free_wake_until`, with `awake_since` held at its
 * end), which the daily reconcile leaves out.
 * The boot report closes the window, so the hours meter starts there.
 */

/** An update with no boot report this long after the computer came up has failed. */
export const UPDATE_BOOT_REPORT_MS = 15 * 60_000;
/** How long an automatic update's minutes stay free: the provider's update (up to 3 minutes), then the boot report's wait. */
const UPDATE_FREE_WINDOW_MS = UPDATE_BOOT_REPORT_MS + 5 * 60_000;
/** Most timed-out updates one tick fails or rolls back (each may call the provider); the rest wait a minute. */
const UPDATE_TIMEOUTS_PER_TICK = 10;
/** An automatic update the provider refused is tried again after this long. */
const AUTO_RETRY_AFTER_MS = 60 * 60_000;

/** `asleep` stays for rows an older server wrote. */
const AUTOMATIC_REASONS = new Set<CloudUpdateReason>(["idle", "asleep", "wake", "rollback", "wake_rollback"]);

export const isRollbackReason = (reason: string | null | undefined): boolean =>
  reason === "rollback" || reason === "wake_rollback";

export const isRollbackInFlight = (
  computer: Pick<ComputerRow, "update_state" | "update_reason" | "update_started_at">,
): boolean =>
  computer.update_state === "failed" && isRollbackReason(computer.update_reason) && computer.update_started_at != null;

export const isUpdateOrRollbackInFlight = (
  computer: Pick<ComputerRow, "update_state" | "update_reason" | "update_started_at">,
): boolean =>
  computer.update_state === "updating" || isRollbackInFlight(computer);

export const isWakeBootUpdateInFlight = (
  computer: Pick<ComputerRow, "update_state" | "update_reason" | "update_started_at">,
): boolean =>
  (computer.update_state === "updating" && computer.update_reason === "wake")
  || (isRollbackInFlight(computer) && computer.update_reason === "wake_rollback");

/** Cooldown before retrying a failed wake-rollback on a subsequent wake. */
export const ROLLBACK_RETRY_COOLDOWN_MS = 5 * 60_000;

const UPDATE_OR_ROLLBACK_IN_FLIGHT_SQL = "(update_state = 'updating' or (update_state = 'failed' and update_reason in ('rollback', 'wake_rollback')))";

/** Still on the image its last update failed on (`update_failed_template`), with an earlier known-good one (`previous_template`) to go back to. */
function isOnFailedImage(
  computer: Pick<ComputerRow, "update_state" | "template_version" | "previous_template" | "update_failed_template">,
): boolean {
  const failed = computer.update_failed_template;
  const previous = computer.previous_template;
  return Boolean(computer.update_state === "failed" && failed && previous && computer.template_version === failed && previous !== failed);
}

/**
 * True when a resting Linux computer is stranded on a failed update image and
 * can go back to the one before. A start time here is no update in flight: it
 * is an automatic try the provider refused, which waits its hour.
 */
export function needsFailedUpdateRollbackOnWake(
  computer: Pick<ComputerRow, "provider" | "status" | "update_state" | "update_reason" | "template_version" | "previous_template" | "update_failed_template">,
): boolean {
  if (hasNoImage(computer)) return false;
  if (computer.status !== "sleeping" && computer.status !== "stopped") return false;
  return isOnFailedImage(computer) && !isRollbackReason(computer.update_reason);
}

const ROLLED_BACK = "It didn't start on the new version, so DAEX put it back on the version before.";
const ROLLBACK_FAILED = "It didn't start on the new version, and going back to the version before didn't work either.";
/**
 * `update_state` of a computer that went to rest on a new image before it could
 * report, or runs on it with its sign-in lost. `template_version` stays the image it has, and `previous_template`
 * the last one that reported. Its next boot report settles it; its next update
 * check updates it again, watched. Clients see no update state (`updateStateOf`).
 */
const DEFERRED = "deferred";

const STOPPED_BEFORE_REPORT = "It didn't start on the new version: it stopped before it was ready.";
const NO_EARLIER_VERSION = "It didn't start on the new version, and there was no earlier version to go back to.";
export const ROLLBACK_BLOCKED_DB_COMPAT = "It didn't start cleanly on the new version, and rolling back to the earlier image was skipped because the disk's database schema is newer than that image supports.";

export type CloudUpdateTargets = {
  stable: string | null;
  beta: string | null;
  /** `template_version`: the setting before channels, and the fallback for both. */
  legacy: string | null;
  /** The image a passed check let each channel update to on its own, or "off". */
  autoStable: string | null;
  autoBeta: string | null;
  /** Optional DAEX semver baked into the Stable/Beta Cloud template (`cloud_settings`). */
  stableAdeVersion?: string | null;
  betaAdeVersion?: string | null;
  /** Optional DB_COMPAT_LEVEL supported by the Stable/Beta Cloud template (`cloud_settings`). */
  stableDbCompat?: number | null;
  betaDbCompat?: number | null;
  /**
   * The DAEX release Stable Cloud Macs get: `mac_release_version_stable`, written by each promotion, or the floor the
   * owner set (`mac_min_version_stable`) when that is newer.
   */
  macStableVersion?: string | null;
  /** Optional DB_COMPAT_LEVEL supported by Stable Cloud Macs (`mac_db_compat_stable`, separate from Linux templates). */
  macStableDbCompat?: number | null;
};

const TARGET_KEYS = [
  "template_version",
  "template_version_stable",
  "template_version_beta",
  "auto_update_stable",
  "auto_update_beta",
  "template_ade_version_stable",
  "template_ade_version_beta",
  "template_db_compat_stable",
  "template_db_compat_beta",
  "mac_release_version_stable",
  "mac_min_version_stable",
  "mac_db_compat_stable",
];

function parsePositiveIntSetting(raw: string | null | undefined): number | null {
  if (!raw) return null;
  const trimmed = raw.trim();
  if (!/^\d+$/.test(trimmed)) return null;
  const parsed = Number(trimmed);
  return Number.isSafeInteger(parsed) && parsed > 0 ? parsed : null;
}

const newerVersion = (a: string | null | undefined, b: string | null | undefined): string | null =>
  a && b ? (compareUpdateVersions(a, b) < 0 ? b : a) : a || b || null;

export async function readUpdateTargets(env: Pick<CloudEnv, "DB">): Promise<CloudUpdateTargets> {
  const rows = await env.DB.prepare("select key, value from cloud_settings where key in (select value from json_each(?))")
    .bind(JSON.stringify(TARGET_KEYS)).all<{ key: string; value: string }>();
  const value = new Map((rows.results ?? []).map((row) => [row.key, row.value?.trim() || null]));
  return {
    legacy: value.get("template_version") ?? null,
    stable: value.get("template_version_stable") ?? null,
    beta: value.get("template_version_beta") ?? null,
    autoStable: value.get("auto_update_stable") ?? null,
    autoBeta: value.get("auto_update_beta") ?? null,
    stableAdeVersion: value.get("template_ade_version_stable") ?? null,
    betaAdeVersion: value.get("template_ade_version_beta") ?? null,
    stableDbCompat: parsePositiveIntSetting(value.get("template_db_compat_stable")),
    betaDbCompat: parsePositiveIntSetting(value.get("template_db_compat_beta")),
    macStableVersion: newerVersion(value.get("mac_release_version_stable"), value.get("mac_min_version_stable")),
    macStableDbCompat: parsePositiveIntSetting(value.get("mac_db_compat_stable")),
  };
}

/** A channel from a client: `stable`, or `beta` (an Alpha build counts as Beta). Null for anything else. */
export function readUpdateChannel(value: unknown): CloudUpdateChannel | null {
  if (value === "stable") return "stable";
  if (value === "beta" || value === "alpha") return "beta";
  return null;
}

export function channelOfComputer(computer: Pick<ComputerRow, "channel">): CloudUpdateChannel {
  return computer.channel === "beta" ? "beta" : "stable";
}

type CloudComputerUpdateMetaRow = {
  instance_id: string;
  db_compat_level: number | null;
  previous_db_compat_level: number | null;
  last_boot_db_healthy: number | null;
  last_boot_health_error: string | null;
  last_boot_update_started_at: number | null;
  in_flight_started_at: number | null;
  updated_at: number;
};

export type CloudBootHealthReport = {
  /** Whether the brain verified its databases opened cleanly (null/undefined = older brain, assumed healthy). */
  dbHealthy?: boolean | null;
  /** Highest `DB_COMPAT_LEVEL` observed on this computer's persistent disk. */
  dbCompatLevel?: number | null;
  /** Diagnostic error string when `dbHealthy === false`. */
  dbHealthError?: string | null;
};

function positiveInt(value: unknown): number | null {
  return typeof value === "number" && Number.isInteger(value) && value > 0 ? value : null;
}

async function readComputerUpdateMeta(env: Pick<CloudEnv, "DB">, instanceId: string): Promise<CloudComputerUpdateMetaRow | null> {
  return await env.DB.prepare(`
    select instance_id, db_compat_level, previous_db_compat_level, last_boot_db_healthy, last_boot_health_error, last_boot_update_started_at, in_flight_started_at, updated_at
      from cloud_computer_update_meta
     where instance_id = ?
  `).bind(instanceId).first<CloudComputerUpdateMetaRow>();
}

/**
 * Whether the account follows Beta. Reads the canonical account-wide switch
 * (`account_update_tracks`) first, falling back gracefully to the 30-day
 * `machines.update_track = 'beta'` heartbeat heuristic only when the account
 * has no canonical row yet.
 */
export async function accountOnBeta(env: Pick<CloudEnv, "DB">, userId: string, now: number): Promise<boolean> {
  const effective = await resolveEffectiveAccountTrack(env.DB, userId, {
    fallbackTrack: () => daexLegacyHeartbeatTrack(env.DB, userId, now),
  });
  return effective.track === "beta";
}

export type SafeReturnToStableEvaluation = {
  safe: boolean;
  reason: string;
  diskDbCompat: number;
  stableDbCompat: number;
};

/**
 * Checks whether a Beta DAEX Cloud computer can safely return to Stable after
 * the account switched its canonical track (`account_update_tracks`) back to
 * `'stable'`.
 *
 * Never performs an unsafe backwards migration:
 *   1. No update or rollback may be in flight.
 *   2. Stable's `DB_COMPAT_LEVEL` (`template_db_compat_stable`, default 1) must
 *      be >= the computer's persistent-disk `db_compat_level`.
 *   3. Stable's matching artifact version must have caught up to or passed the
 *      Beta build on disk (`mac_release_version_stable` for Cloud Macs;
 *      `template_ade_version_stable` for Linux templates, with template build
 *      comparison only when neither semver is recorded).
 */
export async function evaluateSafeReturnToStable(
  env: Pick<CloudEnv, "DB">,
  computer: Pick<ComputerRow, "instance_id" | "user_id" | "provider" | "template_version" | "ade_version" | "update_state" | "update_reason" | "update_started_at">,
  targets: CloudUpdateTargets,
): Promise<SafeReturnToStableEvaluation> {
  const meta = await readComputerUpdateMeta(env, computer.instance_id);
  const diskDbCompat = meta?.db_compat_level ?? LEGACY_DB_COMPAT_LEVEL;
  const isMac = hasNoImage(computer);
  // Keep Cloud Mac and Linux DB compatibility settings strictly separate:
  // a Linux template's `template_db_compat_stable` never authorizes a Mac drive.
  const stableDbCompat = isMac
    ? (targets.macStableDbCompat ?? LEGACY_DB_COMPAT_LEVEL)
    : (targets.stableDbCompat ?? LEGACY_DB_COMPAT_LEVEL);

  const rollbackInFlight = isRollbackInFlight(computer);
  if (computer.update_state === "updating" || rollbackInFlight) {
    return { safe: false, reason: "update_in_progress", diskDbCompat, stableDbCompat };
  }
  if (stableDbCompat < diskDbCompat) {
    return { safe: false, reason: "db_compat_behind", diskDbCompat, stableDbCompat };
  }

  if (isMac) {
    // Cloud Macs have release settings of their own (`macStableVersion`) — never trust
    // Linux template settings or desktop rollout rings as proof for a Mac drive.
    const stableVersion = targets.macStableVersion ?? null;
    if (!stableVersion || !computer.ade_version) {
      return { safe: false, reason: "mac_version_unknown", diskDbCompat, stableDbCompat };
    }
    if (compareUpdateVersions(stableVersion, computer.ade_version) < 0) {
      return { safe: false, reason: "stable_version_behind", diskDbCompat, stableDbCompat };
    }
    return { safe: true, reason: "stable_version_caught_up", diskDbCompat, stableDbCompat };
  }

  const stableTemplate = channelTemplate(targets, "stable");
  if (!stableTemplate) {
    return { safe: false, reason: "stable_template_unset", diskDbCompat, stableDbCompat };
  }

  // When Stable's baked DAEX semver is published (`template_ade_version_stable`),
  // compare semver directly. Otherwise fall back to the monotonic `ade@N`
  // template build sequence written by `promote-template.mjs` so Linux
  // computers can still return to Stable once a newer Stable template lands.
  if (targets.stableAdeVersion && computer.ade_version) {
    if (compareUpdateVersions(targets.stableAdeVersion, computer.ade_version) < 0) {
      return { safe: false, reason: "stable_version_behind", diskDbCompat, stableDbCompat };
    }
    return { safe: true, reason: "stable_version_caught_up", diskDbCompat, stableDbCompat };
  }

  const stableBuild = templateBuild(stableTemplate);
  const computerBuild = templateBuild(computer.template_version);
  if (stableBuild != null && computerBuild != null) {
    if (stableBuild < computerBuild) {
      return { safe: false, reason: "stable_template_behind", diskDbCompat, stableDbCompat };
    }
    return { safe: true, reason: "stable_template_caught_up", diskDbCompat, stableDbCompat };
  }

  return { safe: false, reason: "stable_catchup_unproven", diskDbCompat, stableDbCompat };
}

export function resolveCloudAccountTracks(env: Pick<CloudEnv, "DB">, userIds: readonly string[], now: number) {
  return resolveEffectiveAccountTracks(env.DB, userIds, (missing) => daexLegacyHeartbeatTracks(env.DB, missing, now));
}

/**
 * Keeps a Cloud computer's channel aligned with its account's canonical update
 * track (`account_update_tracks`, falling back to legacy machine heartbeats):
 *   - Stable -> Beta: moves immediately when the account is on Beta.
 *   - Beta -> Stable: when the account explicitly switched back to `'stable'`,
 *     returns the computer cleanly to `'stable'` once Stable's version/template
 *     and `dbCompat` have caught up to or passed the Beta build on disk.
 */
export async function followAccountTrack(
  env: CloudEnv,
  computer: ComputerRow,
  now: number,
  options?: { targets?: CloudUpdateTargets; waitUntil?: CloudWaitUntil; tracks?: ReadonlyMap<string, EffectiveAccountTrack> },
): Promise<void> {
  const effective = options?.tracks?.get(computer.user_id) ?? await resolveEffectiveAccountTrack(env.DB, computer.user_id, {
    fallbackTrack: () => daexLegacyHeartbeatTrack(env.DB, computer.user_id, now),
  });
  const current = channelOfComputer(computer);
  if (effective.track === "beta") {
    if (current === "beta") return;
    await env.DB.prepare("update cloud_computers set channel = 'beta' where instance_id = ?").bind(computer.instance_id).run();
    computer.channel = "beta";
    logCloud("cloud.computer_track_beta", { userId: computer.user_id, instanceId: computer.instance_id });
    return;
  }
  // Only return an existing Beta computer to Stable when the account explicitly
  // set its canonical track to `'stable'` (never surprise legacy accounts that
  // have no `account_update_tracks` row yet).
  if (current === "beta" && effective.source === "account") {
    const targets = options?.targets ?? await readUpdateTargets(env);
    const check = await evaluateSafeReturnToStable(env, computer, targets);
    if (!check.safe) {
      logCloud("cloud.computer_track_stable_held", {
        userId: computer.user_id,
        instanceId: computer.instance_id,
        reason: check.reason,
        diskDbCompat: check.diskDbCompat,
        stableDbCompat: check.stableDbCompat,
      });
      captureUpdateControl(
        env,
        options?.waitUntil,
        computer.user_id,
        { action: "cloud_return_held", track: "stable", reason: check.reason },
        `${computer.instance_id}:${check.reason}`,
        now,
      );
      return;
    }
    await env.DB.prepare("update cloud_computers set channel = 'stable' where instance_id = ?").bind(computer.instance_id).run();
    computer.channel = "stable";
    logCloud("cloud.computer_track_stable", {
      userId: computer.user_id,
      instanceId: computer.instance_id,
      reason: check.reason,
    });
    captureUpdateControl(
      env,
      options?.waitUntil,
      computer.user_id,
      { action: "cloud_returned_to_stable", track: "stable", reason: check.reason },
      computer.instance_id,
      now,
    );
  }
}

/** The image a computer on `channel` is made from, and that a person's update moves it to. */
export function channelTemplate(targets: CloudUpdateTargets, channel: CloudUpdateChannel): string | null {
  return (channel === "beta" ? targets.beta : targets.stable) ?? targets.legacy;
}

/**
 * The oldest image build known to run a server launch's boot (`cloudBootLaunch`):
 * ade@53 (v1.2.130 betas). Stable sat on ade@17 (v1.2.129) until then, and a
 * computer made from that never joins its launch.
 */
export const LAUNCH_BOOT_MIN_BUILD = 53;

/** Parses `ade@170` -> `170`. Returns null for non-`ade@N` template names. */
export function parseAdeTemplateBuild(template: string | null | undefined): number | null {
  const match = template ? /^ade@(\d+)$/.exec(template.trim()) : null;
  return match ? Number(match[1]) : null;
}

/**
 * Whether a warm repo snapshot made on `base` holds the DAEX a new computer of the channel gets now
 * (`channelTemplate`). A snapshot carries the DAEX of the image it was made on, so only the channel's
 * current image counts: not an older one, and not a newer one the channel was moved back from.
 */
export function isSnapshotBaseCurrent(base: string | null | undefined, channelImage: string | null | undefined): boolean {
  const build = parseAdeTemplateBuild(base);
  return build != null && build === parseAdeTemplateBuild(channelImage);
}

function templateBuild(template: string | null): number | null {
  const match = template ? /@(\d+)$/.exec(template.trim()) : null;
  return match ? Number(match[1]) : null;
}

/**
 * The channel a server launch (`POST /cloud/launches`) makes its computer on.
 * Beta when the app asks for beta. Otherwise (a stable app, or the web and the
 * phone, which send none) stable, once the stable image runs the launch's
 * boot; until then beta, so the computer joins. This follows the image
 * settings, so a stable promote moves it with no deploy.
 */
export function launchChannel(targets: CloudUpdateTargets, requested: CloudUpdateChannel | null | undefined): CloudUpdateChannel {
  if (requested === "beta") return "beta";
  const build = templateBuild(channelTemplate(targets, "stable"));
  return build != null && build >= LAUNCH_BOOT_MIN_BUILD ? "stable" : "beta";
}

/** The channel's image, when a passed check let computers update to it on their own; else null. */
export function automaticTemplate(targets: CloudUpdateTargets, channel: CloudUpdateChannel): string | null {
  const target = channelTemplate(targets, channel);
  const allowed = channel === "beta" ? targets.autoBeta : targets.autoStable;
  return target && allowed === target ? target : null;
}

/** Whether the channel's computers update themselves at all: its marker is set and not `off`. */
export function automaticUpdatesOn(targets: CloudUpdateTargets, channel: CloudUpdateChannel): boolean {
  const marker = channel === "beta" ? targets.autoBeta : targets.autoStable;
  return marker != null && marker !== "off";
}

/**
 * Whether the computer should update itself now: behind an allowed image it
 * never failed on, with no update or rollback in flight, and not inside the
 * hour after an automatic try the provider refused (`update_started_at` is
 * set in all three; a settled update clears it). One still on the image that
 * failed moves to a newer image only: an older one is the way back, which
 * checks the disk (`rollbackFailedRestingUpdate`). The idle step, `update-check`,
 * and `wakeOrUpdateComputer` all ask this, so none retries a failing update
 * every time it runs.
 */
/** The `template_version` of a DAEX Cloud Mac: it has no image, its drive brings its own DAEX (`infra/ade-cloud-mac/`). */
export const MAC_TEMPLATE_VERSION = "mac";
const hasNoImage = (computer: Pick<ComputerRow, "provider">): boolean => computer.provider === "nomac";

/** The allowed automatic target image for `computer` when it should update itself now, or null. */
export function automaticUpdateTarget(
  computer: Pick<ComputerRow, "channel" | "template_version" | "previous_template" | "update_failed_template" | "update_state" | "update_started_at" | "provider">,
  targets: CloudUpdateTargets,
  now: number,
): string | null {
  if (hasNoImage(computer)) return null;
  const target = automaticTemplate(targets, channelOfComputer(computer));
  if (
    target == null
    || computer.update_state === "updating"
    || (computer.update_started_at != null && now - computer.update_started_at < AUTO_RETRY_AFTER_MS)
    || (computer.template_version === target && computer.update_state !== DEFERRED)
    || computer.update_failed_template === target
  ) return null;
  if (isOnFailedImage(computer)) {
    const build = templateBuild(target);
    const failed = templateBuild(computer.update_failed_template);
    if (build == null || failed == null || build <= failed) return null;
  }
  return target;
}

/** Whether the wake of a stranded computer tries its channel's newer image before going back: going back was tried, and didn't work. */
export function triesNewerImage(
  computer: Parameters<typeof automaticUpdateTarget>[0] & Pick<ComputerRow, "update_error">,
  targets: CloudUpdateTargets,
  now: number,
): boolean {
  return computer.update_error === ROLLBACK_FAILED && automaticUpdateTarget(computer, targets, now) != null;
}

export function isBehindAutomatic(
  computer: Parameters<typeof automaticUpdateTarget>[0],
  targets: CloudUpdateTargets,
  now: number,
): boolean {
  return automaticUpdateTarget(computer, targets, now) != null;
}

function updateStateOf(computer: Pick<ComputerRow, "update_state">): CloudUpdateState | null {
  return computer.update_state === "updating" || computer.update_state === "failed" ? computer.update_state : null;
}

/** ADE's own update facts on a provider answer, and a lost sign-in, for the client. */
export function withUpdateFacts(
  instance: CloudInstance,
  computer: Pick<ComputerRow, "channel" | "template_version" | "update_state" | "update_reason" | "update_started_at" | "updated_at" | "update_error" | "provider" | "signed_out_at" | "mac_start_failed"> | null | undefined,
  targets: CloudUpdateTargets,
): CloudInstance {
  if (!computer) return instance;
  // A Mac whose drive is gone can't start, so it can't sign in either.
  if (computer.signed_out_at != null && computer.mac_start_failed !== "drive_lost") instance = { ...instance, signedOut: true };
  const channel = channelOfComputer(computer);
  // A Mac has no image to update: no version, nothing to update to.
  if (hasNoImage(computer)) return { ...instance, channel, templateVersion: null, targetTemplate: null, autoUpdate: false, updateState: null, updatedAt: null, updateError: null };
  return {
    ...instance,
    channel,
    templateVersion: computer.template_version,
    targetTemplate: channelTemplate(targets, channel),
    autoUpdate: automaticUpdatesOn(targets, channel),
    // Going back to the version before restarts it too: an update to the client, not a size or disk change.
    updateState: instance.status === "updating" && isRollbackInFlight(computer) ? "updating" : updateStateOf(computer),
    updatedAt: computer.updated_at ?? null,
    updateError: computer.update_state === "failed" ? computer.update_error ?? null : null,
  };
}

export function updateCheckOf(computer: ComputerRow, targets: CloudUpdateTargets, now: number): CloudUpdateCheck {
  const channel = channelOfComputer(computer);
  if (hasNoImage(computer)) return { behind: false, channel, templateVersion: null, targetTemplate: null, updateState: null };
  return {
    behind: isBehindAutomatic(computer, targets, now),
    channel,
    templateVersion: computer.template_version,
    targetTemplate: channelTemplate(targets, channel),
    updateState: updateStateOf(computer),
  };
}

/**
 * The free window for an automatic update: what ran metered so far is charged,
 * and the meter waits until the boot report (at most `UPDATE_FREE_WINDOW_MS`). A window already open (a rollback after an
 * automatic update) keeps its start, so its earlier minutes stay free too.
 * For non-use updates (`idle`, `asleep`, `rollback`), the 30-day delete clock
 * stays where it was; for `wake` (`countAsUse: true`), a real wake triggered
 * the update so `last_awake_at` moves to `now` and idle delete warnings clear.
 */
function freeWindowStatements(
  env: CloudEnv,
  computer: ComputerRow,
  status: string,
  now: number,
  freeUntil = now + UPDATE_FREE_WINDOW_MS,
  options?: { countAsUse?: boolean; requireUpdatingAt?: number; wasResting?: boolean },
): D1PreparedStatement[] {
  const guard = statusGuard(computer);
  const leavingRest = (options?.wasResting === true || isRestingStatus(computer.status)) && !isRestingStatus(status);
  const meteredNow = computer.awake_since != null && computer.awake_since <= now;
  const windowOpen = computer.free_wake_started_at != null && computer.free_wake_until != null && computer.free_wake_until > now;
  const closing = [
    ...(meteredNow ? settleStatements(env, computer, now, guard) : []),
    // A window that already ended (the meter ran after it) is recorded before this one replaces it.
    ...(!windowOpen ? freeWakeStatements(env, computer, now, guard) : []),
    // Initialize the zero-work wake baseline when a wake-triggered update lifts a computer out of rest
    // (placed in `closing` before `update cloud_computers` so `applyUpdateBootStatements`'s index stays unchanged).
    ...(leavingRest ? [wakeGuardBaselineStatement(env, computer.instance_id, now, guard, false, false)] : []),
  ];
  const freeStart = windowOpen ? computer.free_wake_started_at! : now;
  const countAsUse = options?.countAsUse === true;
  const lastAwakeAt = meteredNow || countAsUse ? now : computer.last_awake_at;
  const warned7d = countAsUse ? null : computer.delete_warned_7d_at;
  const warned1d = countAsUse ? null : computer.delete_warned_1d_at;
  computer.status = status;
  computer.status_changed_at = now;
  computer.awake_since = freeUntil;
  computer.free_wake_started_at = freeStart;
  computer.free_wake_until = freeUntil;
  computer.last_awake_at = lastAwakeAt;
  computer.delete_warned_7d_at = warned7d;
  computer.delete_warned_1d_at = warned1d;
  computer.cold_storage = 0;
  const requireUpdating = options?.requireUpdatingAt != null;
  return [
    ...closing,
    env.DB.prepare(`
      update cloud_computers set status = ?, status_changed_at = ?, awake_since = ?, last_awake_at = ?,
        free_wake_started_at = ?, free_wake_until = ?, delete_warned_7d_at = ?, delete_warned_1d_at = ?, cold_storage = 0
      where instance_id = ?${requireUpdating ? ` and ${UPDATE_OR_ROLLBACK_IN_FLIGHT_SQL} and update_started_at = ?` : ""}
    `).bind(
      status, now, freeUntil, lastAwakeAt, freeStart, freeUntil, warned7d, warned1d, computer.instance_id,
      ...(requireUpdating ? [options!.requireUpdatingAt!] : []),
    ),
    // The update boots it: its lanes may change after, so its rest backups are not current.
    clearBackupRestStatement(env, computer.instance_id),
  ];
}

/**
 * The tick saw an asleep computer awake. When an automatic update left it
 * asleep ("it boots on its next wake") and the provider booted it inside the
 * update's window (Agent 37 does, about a minute later), that boot is the
 * update's: free until the boot report, as for an update of an awake computer,
 * and recorded in `free_ms` so the daily reconcile matches the provider. Null
 * for any other wake, which `statusChangeStatements` meters as usual.
 */
export function updateBootStatements(env: CloudEnv, computer: ComputerRow, status: string, now: number): D1PreparedStatement[] | null {
  if (!isUpdateOrRollbackInFlight(computer) || computer.update_started_at == null) return null;
  if (!computer.update_reason || !AUTOMATIC_REASONS.has(computer.update_reason as CloudUpdateReason)) return null;
  if (computer.awake_since != null || !isMeteredStatus(status)) return null;
  // The same end the boot report looks for, so the report closes this window too.
  const windowEnd = computer.update_started_at + UPDATE_FREE_WINDOW_MS;
  if (now >= windowEnd) return null;
  return [
    ...freeWindowStatements(env, computer, status, now, windowEnd, {
      countAsUse: computer.update_reason === "wake" || computer.update_reason === "wake_rollback",
      requireUpdatingAt: computer.update_started_at,
    }),
    powerLogStatement(env, computer, "wake", "update_boot", now),
  ];
}

/**
 * Applies `updateBootStatements` when the update is still in flight; returns
 * `true` if the guarded `cloud_computers` row update landed (so the free window
 * opened), or `false` if no update window applied or `/booted` already settled
 * the update before this write ran.
 */
export async function applyUpdateBootStatements(env: CloudEnv, computer: ComputerRow, status: string, now: number): Promise<boolean> {
  const statements = updateBootStatements(env, computer, status, now);
  if (!statements?.length) return false;
  // `freeWindowStatements` emits `[...closing, updateCloudComputers, clearBackupRest]`, followed by `powerLogStatement`.
  const updateIndex = statements.length - 3;
  const results = await env.DB.batch(statements);
  return (results[updateIndex]?.meta?.changes ?? 0) === 1;
}

/** After the provider took the update: the status, the meter and the power log. */
function startedStatements(env: CloudEnv, computer: ComputerRow, status: string, reason: CloudUpdateReason, now: number): D1PreparedStatement[] {
  const log = powerLogStatement(env, computer, "update", `update_${reason}`, now);
  // A computer the provider left asleep with the new image boots on its next wake: the
  // tick opens the free window then, if that boot comes inside the update's window (`updateBootStatements`).
  if (AUTOMATIC_REASONS.has(reason) && isMeteredStatus(status)) {
    return [...freeWindowStatements(env, computer, status, now, undefined, { countAsUse: reason === "wake" || reason === "wake_rollback" }), log];
  }
  return [...statusChangeStatements(env, computer, status, now, "update"), log];
}

export class CloudUpdateInProgressError extends Error {
  constructor() {
    super(COMPUTER_UPDATING_MESSAGE);
    this.name = "CloudUpdateInProgressError";
  }
}

/**
 * Moves a computer to `target`. The old image goes to `previous_template`
 * first, and one update at a time: a second one while this computer waits for
 * its boot report, or one that ended since `computer` was read, throws
 * `CloudUpdateInProgressError`. So does one of a computer that a move, a
 * server job, a resize or a delete works on (`jobStartRefusal` says which):
 * the restart would cut it, and a wake goes on without it. A provider failure puts
 * the row back and throws; an automatic one is tried again an hour later.
 * `expectsReport`: the target is an image a passed check allowed (it sends a
 * boot report), as the settings read now. Saved on the row, so the rollback
 * decision can't change with a setting moved during the wait.
 */
export async function startCloudUpdate(
  env: CloudEnv,
  provider: Pick<CloudProvider, "updateInstance"> & Partial<Pick<CloudProvider, "getInstance">>,
  computer: ComputerRow,
  args: {
    reason: Exclude<CloudUpdateReason, "rollback" | "wake_rollback">;
    target: string;
    expectsReport: boolean;
    now: number;
    waitUntil?: CloudWaitUntil;
    onFreeWindowClosed?: (closedAt: number) => Promise<void>;
  },
): Promise<{ status: string; templateVersion: string }> {
  const { reason, target, now } = args;
  const expects = args.expectsReport ? 1 : 0;
  const beforeMeta = await readComputerUpdateMeta(env, computer.instance_id);
  // The image a deferred or failed resting update left never reported, so a rollback still goes to the last known-good image, at that image's disk level.
  const preservePrevious = computer.update_state === DEFERRED
    || (computer.update_state === "failed"
      && computer.update_failed_template != null
      && computer.template_version === computer.update_failed_template
      && computer.previous_template != null);
  const previousDbCompat = preservePrevious ? beforeMeta?.previous_db_compat_level ?? null : null;
  const rollbackClaimGuard = reason === "manual"
    ? ` and not (coalesce(update_state, '') = 'failed' and coalesce(update_reason, '') = 'wake_rollback' and update_started_at is not null)
        and not exists (
          select 1 from cloud_computer_update_meta
           where instance_id = cloud_computers.instance_id
             and in_flight_started_at is not null
             and ? - in_flight_started_at < ${IN_FLIGHT_UPDATE_LEASE_MS}
        )`
    : " and not (coalesce(update_state, '') = 'failed' and coalesce(update_reason, '') in ('rollback', 'wake_rollback') and update_started_at is not null)";
  // The claim of a wake says so in the status too: a second wake that reads the row before the
  // early write below must not start a computer that still has its old image.
  const claimsRest = reason === "wake" && isRestingStatus(computer.status);
  const claimed = await env.DB.prepare(`
    update cloud_computers set previous_template = case
      when update_state = '${DEFERRED}'
        or (update_state = 'failed' and update_failed_template is not null and template_version = update_failed_template and previous_template is not null)
      then previous_template else template_version end,
      template_version = ?, update_state = 'updating',
      update_started_at = ?, update_reason = ?, update_error = null, update_expects_report = ?${claimsRest ? ", status = 'updating'" : ""}
    where instance_id = ? and deleted_at is null${claimsRest ? " and status in ('sleeping', 'stopped')" : ""}
      and template_version is ? and update_started_at is ?
      and coalesce(update_state, '') <> 'updating'${rollbackClaimGuard}
      and ${notInJobSql("cloud_computers")} and disk_reserved_at is null and ${notDeletingSql("cloud_computers")}
  `).bind(target, now, reason, expects, computer.instance_id, computer.template_version, computer.update_started_at, ...(reason === "manual" ? [now] : []), deleteClaimCutoff(now)).run();
  if (claimed.meta.changes !== 1) throw new CloudUpdateInProgressError();
  const before = { ...computer };
  if (claimsRest) computer.status = "updating";
  // An automatic update of an awake computer — or a wake-triggered update of a
  // resting computer — writes its status (`updating`), power log, and free
  // window before the provider is asked, which can take minutes: concurrent
  // wakes immediately see `status = 'updating'`, a boot report that lands
  // before the provider answers can close the window cleanly, and a Worker's
  // `waitUntil` doesn't need to outlive the provider call. A refusal below
  // takes them back.
  const early = AUTOMATIC_REASONS.has(reason) && (isMeteredStatus(computer.status) || reason === "wake");
  let earlyWritten = false;
  let metaWritten = false;
  let status: string;
  try {
    // Snapshot the disk's current DB_COMPAT_LEVEL as `previous_db_compat_level`,
    // record `in_flight_started_at = now` for this specific attempt, and clear
    // any stale boot-health result from earlier updates so an old failure never
    // rejects this new update.
    await env.DB.prepare(`
      insert into cloud_computer_update_meta (
        instance_id, db_compat_level, previous_db_compat_level,
        last_boot_db_healthy, last_boot_health_error, last_boot_update_started_at,
        in_flight_started_at, updated_at
      )
      values (?, ?, ?, null, null, null, ?, ?)
      on conflict(instance_id) do update set
        previous_db_compat_level = coalesce(?, cloud_computer_update_meta.db_compat_level, ?),
        last_boot_db_healthy = null,
        last_boot_health_error = null,
        last_boot_update_started_at = null,
        in_flight_started_at = excluded.in_flight_started_at,
        updated_at = excluded.updated_at
    `).bind(computer.instance_id, LEGACY_DB_COMPAT_LEVEL, LEGACY_DB_COMPAT_LEVEL, now, now, previousDbCompat, LEGACY_DB_COMPAT_LEVEL).run();
    metaWritten = true;
    if (early) {
      const updateLog = reason === "wake"
        ? env.DB.prepare(`
            insert into cloud_power_log (instance_id, user_id, action, reason, created_at, wake_detail)
            values (?, ?, 'update', ?, ?, (select pending_wake_detail from cloud_wake_guards where instance_id = ?))
          `).bind(computer.instance_id, computer.user_id, `update_${reason}`, now, computer.instance_id)
        : powerLogStatement(env, computer, "update", `update_${reason}`, now);
      await env.DB.batch([
        ...freeWindowStatements(env, computer, "updating", now, undefined, { countAsUse: reason === "wake", wasResting: claimsRest }),
        updateLog,
        ...(reason === "wake"
          ? [env.DB.prepare("update cloud_wake_guards set pending_wake_detail = null, updated_at = ? where instance_id = ? and pending_wake_detail is not null").bind(now, computer.instance_id)]
          : []),
      ]);
      earlyWritten = true;
    }
    status = await provider.updateInstance(computer.instance_id, target);
  } catch (error) {
    // Reconcile Cloudflare 524 / request timeout before rolling back D1: if the
    // provider already accepted the update, keep the claim, target, and free window.
    const originTimeout = error instanceof CloudProviderError && (error.status === 524 || error.code === "timeout");
    const seen = originTimeout && provider.getInstance
      ? await provider.getInstance(computer.instance_id).catch(() => null)
      : null;
    const acceptedOnTimeout = seen != null && (
      seen.status === "updating"
      || (!isMeteredStatus(before.status) && (seen.status === "running" || seen.status === "starting" || seen.status === "waking"))
    );
    if (acceptedOnTimeout) {
      logCloud("cloud.update_origin_timeout_accepted", { instanceId: computer.instance_id, reason, providerStatus: seen.status });
      status = seen.status;
    } else {
      // Nothing moved: the row reads as before, except that an automatic try
      // waits an hour (its start time), and a finished rollback's reason gives
      // way to this try's, so the time can't read as a rollback in flight.
      const automatic = reason !== "manual";
      const waits: Pick<ComputerRow, "update_started_at" | "update_reason"> = {
        update_started_at: automatic ? now : before.update_started_at,
        update_reason: automatic && isRollbackReason(before.update_reason) ? reason : before.update_reason,
      };
      const restoreMetaStatements = metaWritten
        ? [beforeMeta
          ? env.DB.prepare(`
              update cloud_computer_update_meta
                 set previous_db_compat_level = ?,
                     last_boot_db_healthy = ?,
                     last_boot_health_error = ?,
                     last_boot_update_started_at = ?,
                     in_flight_started_at = null,
                     updated_at = ?
               where instance_id = ? and in_flight_started_at = ?
            `).bind(
              beforeMeta.previous_db_compat_level,
              beforeMeta.last_boot_db_healthy,
              beforeMeta.last_boot_health_error,
              beforeMeta.last_boot_update_started_at,
              beforeMeta.updated_at,
              computer.instance_id,
              now,
            )
          : env.DB.prepare("delete from cloud_computer_update_meta where instance_id = ? and in_flight_started_at = ?")
            .bind(computer.instance_id, now)]
        : [];
      await env.DB.batch([
        ...(earlyWritten ? undoEarlyStartStatements(env, before, computer, reason, now) : []),
        ...(claimsRest && !earlyWritten ? [restingAgainStatement(env, before, now)] : []),
        ...restoreMetaStatements,
        env.DB.prepare(`
          update cloud_computers set template_version = ?, previous_template = ?, update_state = ?, update_started_at = ?,
            update_reason = ?, update_error = ?, update_expects_report = ?
          where instance_id = ? and update_state = 'updating' and update_started_at = ?
        `).bind(
          before.template_version, before.previous_template, before.update_state,
          waits.update_started_at, waits.update_reason,
          before.update_error, before.update_expects_report ?? null,
          computer.instance_id, now,
        ),
      ]);
      if (early) Object.assign(computer, before, earlyWritten ? restoredMeter(before, now) : {}, waits);
      if (automatic) {
        reportCloudFailure("cloud.auto_update_start_failed", { instanceId: computer.instance_id, reason, code: error instanceof CloudProviderError ? error.code : "unknown" });
      }
      throw error;
    }
  }
  if (!preservePrevious) computer.previous_template = computer.template_version;
  computer.template_version = target;
  computer.update_state = "updating";
  computer.update_started_at = now;
  computer.update_reason = reason;
  computer.update_error = null;
  computer.update_expects_report = expects;
  // Release ONLY this attempt's `in_flight_started_at` claim BEFORE reading
  // `latestMeta` (Dekker ordering with `recordBootReport`, which writes
  // `last_boot_db_healthy = 0` + `last_boot_update_started_at` before reading
  // `in_flight_started_at`). A late return from update A can never clear update B's claim.
  await env.DB.prepare(
    "update cloud_computer_update_meta set in_flight_started_at = null where instance_id = ? and in_flight_started_at = ?",
  ).bind(computer.instance_id, now).run();
  // Re-check DB state after `provider.updateInstance`: `/booted` may already
  // have settled this update (healthy) or reported `dbHealthy: false` while the
  // provider call was in flight.
  const currentRow = await env.DB.prepare(
    "select update_state, update_started_at from cloud_computers where instance_id = ?",
  ).bind(computer.instance_id).first<{ update_state: string | null; update_started_at: number | null }>();
  const stillUpdating = currentRow?.update_state === "updating" && currentRow?.update_started_at === now;
  // For `early` updates, `status = 'updating'` was written before calling the
  // provider; even when a healthy `/booted` settled `update_state = null` first,
  // reconcile the metered provider status (`'updating'` -> `'running'`) so the
  // row never stays stuck on `status = 'updating'`.
  const statements = !early
    ? (stillUpdating ? startedStatements(env, computer, status, reason, now) : [])
    : isMeteredStatus(status)
      ? status === computer.status ? [] : [env.DB.prepare("update cloud_computers set status = ? where instance_id = ? and status = ?").bind(status, computer.instance_id, computer.status)]
      : (stillUpdating ? statusChangeStatements(env, computer, status, now, "update") : []);
  if (early && isMeteredStatus(status)) computer.status = status;
  if (statements.length) await env.DB.batch(statements);
  if (stillUpdating) {
    // If an unhealthy `/booted` for THIS exact update attempt landed while
    // `provider.updateInstance` was in flight, run rollback sequentially now.
    const latestMeta = await readComputerUpdateMeta(env, computer.instance_id);
    if (latestMeta?.last_boot_db_healthy === 0 && latestMeta.last_boot_update_started_at === now) {
      const rollbackOutcome = await failUpdate(env, provider, computer, await readUpdateTargets(env), latestMeta.updated_at, {
        forceRollbackAttempt: true,
        waitUntil: args.waitUntil,
      });
      if (AUTOMATIC_REASONS.has(reason) && rollbackOutcome !== "rolled_back") {
        await closeAutomaticFreeWindowStatement(env, computer.instance_id, now, latestMeta.updated_at).run();
        await args.onFreeWindowClosed?.(latestMeta.updated_at);
      }
    }
  }
  logCloud("cloud.update_started", { instanceId: computer.instance_id, reason, target });
  return { status, templateVersion: target };
}

/**
 * The meter as it was before an early free window, for a provider that refused
 * the update: a window that was open keeps its end; a metered stretch
 * `freeWindowStatements` charged up to `now` restarts there; an ended window
 * it recorded is gone, so a later close can't record it twice.
 */
function restoredMeter(before: ComputerRow, now: number): Pick<ComputerRow, "awake_since" | "free_wake_started_at" | "free_wake_until" | "last_awake_at"> {
  const windowOpen = before.free_wake_started_at != null && before.free_wake_until != null && before.free_wake_until > now;
  const meteredNow = before.awake_since != null && before.awake_since <= now;
  return {
    awake_since: windowOpen ? before.awake_since : meteredNow ? now : before.awake_since,
    free_wake_started_at: windowOpen ? before.free_wake_started_at : null,
    free_wake_until: windowOpen ? before.free_wake_until : null,
    last_awake_at: meteredNow ? now : before.last_awake_at,
  };
}

/**
 * Takes back an early free window and its power log (`startCloudUpdate`), only
 * while the row still holds the window the early write set. The minute tick may
 * have moved the status on meanwhile (metered to metered, the meter untouched),
 * so the guard is the meter's values; the status goes back only while it still
 * reads the placeholder. A boot report that came first moved the meter, so
 * neither the window nor its log is taken back. The log goes first: the guard
 * reads the meter before the undo moves it.
 */
function undoEarlyStartStatements(env: CloudEnv, before: ComputerRow, early: ComputerRow, reason: CloudUpdateReason, now: number): D1PreparedStatement[] {
  const meter = restoredMeter(before, now);
  return [
    env.DB.prepare(`
      delete from cloud_power_log where instance_id = ? and action = 'update' and reason = ? and created_at = ?
        and exists (select 1 from cloud_computers where instance_id = ? and ${UPDATE_OR_ROLLBACK_IN_FLIGHT_SQL} and update_started_at = ?
          and awake_since = ? and free_wake_until = ?)
    `).bind(before.instance_id, `update_${reason}`, now, before.instance_id, now, early.awake_since, early.free_wake_until),
    env.DB.prepare(`
      update cloud_computers set status = case when status = 'updating' then ? else status end,
        status_changed_at = case when status = 'updating' then ? else status_changed_at end,
        awake_since = ?, free_wake_started_at = ?, free_wake_until = ?, last_awake_at = ?,
        delete_warned_7d_at = ?, delete_warned_1d_at = ?
      where instance_id = ? and ${UPDATE_OR_ROLLBACK_IN_FLIGHT_SQL} and update_started_at = ? and awake_since = ? and free_wake_until = ?
    `).bind(
      before.status, before.status_changed_at, meter.awake_since, meter.free_wake_started_at, meter.free_wake_until, meter.last_awake_at,
      before.delete_warned_7d_at, before.delete_warned_1d_at,
      before.instance_id, now, early.awake_since, early.free_wake_until,
    ),
  ];
}

/** Takes back the status of a wake's claim whose early write never came. */
function restingAgainStatement(env: CloudEnv, before: ComputerRow, now: number): D1PreparedStatement {
  return env.DB.prepare(`update cloud_computers set status = ? where instance_id = ? and status = 'updating' and awake_since is null and ${UPDATE_OR_ROLLBACK_IN_FLIGHT_SQL} and update_started_at = ?`)
    .bind(before.status, before.instance_id, now);
}

async function recordBootHealthMeta(
  env: Pick<CloudEnv, "DB">,
  instanceId: string,
  updateStartedAt: number | null,
  health: CloudBootHealthReport | undefined,
  now: number,
): Promise<void> {
  if (!health) return;
  const compatValue = positiveInt(health.dbCompatLevel);
  const hasHealthy = typeof health.dbHealthy === "boolean";
  if (compatValue === null && !hasHealthy) return;
  const healthyValue = hasHealthy ? (health.dbHealthy ? 1 : 0) : null;
  const errorText = health.dbHealthy === false && typeof health.dbHealthError === "string" && health.dbHealthError.trim()
    ? health.dbHealthError.trim().slice(0, 500)
    : null;
  const attemptAt = hasHealthy ? updateStartedAt : null;
  // Only write if the computer row is still live (never recreate orphan metadata
  // after a concurrent delete closed the computer).
  await env.DB.prepare(`
    insert into cloud_computer_update_meta (
      instance_id, db_compat_level, last_boot_db_healthy, last_boot_health_error, last_boot_update_started_at, updated_at
    )
    select ?, ?, ?, ?, ?, ?
     where exists (select 1 from cloud_computers where instance_id = ? and deleted_at is null)
    on conflict(instance_id) do update set
      db_compat_level = case
        when excluded.db_compat_level is null then cloud_computer_update_meta.db_compat_level
        when cloud_computer_update_meta.db_compat_level is null then excluded.db_compat_level
        else max(cloud_computer_update_meta.db_compat_level, excluded.db_compat_level)
      end,
      last_boot_db_healthy = coalesce(excluded.last_boot_db_healthy, cloud_computer_update_meta.last_boot_db_healthy),
      last_boot_health_error = case
        when excluded.last_boot_db_healthy = 1 then null
        when excluded.last_boot_db_healthy = 0 then excluded.last_boot_health_error
        else cloud_computer_update_meta.last_boot_health_error
      end,
      last_boot_update_started_at = case
        when excluded.last_boot_db_healthy is not null then excluded.last_boot_update_started_at
        else cloud_computer_update_meta.last_boot_update_started_at
      end,
      updated_at = excluded.updated_at
  `).bind(instanceId, compatValue, healthyValue, errorText, attemptAt, now, instanceId).run();
}

function closeAutomaticFreeWindowStatement(
  env: CloudEnv,
  instanceId: string,
  startedAt: number,
  now: number,
): D1PreparedStatement {
  return env.DB.prepare(`
    update cloud_computers set awake_since = ?, free_wake_until = ?
    where instance_id = ? and awake_since > ? and free_wake_until = ?
  `).bind(now, now, instanceId, now, startedAt + UPDATE_FREE_WINDOW_MS);
}

/**
 * The computer's brain started (every brain start reports). It verifies
 * database open health when reported (`health.dbHealthy`), records the disk's
 * monotonic `dbCompatLevel`, settles a healthy waiting update or rollback in
 * flight, and closes the free window of an automatic one.
 *
 * When `health.dbHealthy === false`:
 *   - An in-flight update is NOT settled as succeeded; it triggers a
 *     DB-compat-checked rollback immediately when `provider` is available, and
 *     closes any automatic free billing window if no rollback was launched.
 *   - An in-flight rollback is marked `ROLLBACK_FAILED` with its free window
 *     closed rather than staying stranded until timeout.
 */
export async function recordBootReport(
  env: CloudEnv,
  computer: ComputerRow,
  adeVersion: string | null,
  now: number,
  options?: {
    health?: CloudBootHealthReport;
    provider?: Pick<CloudProvider, "updateInstance"> | null;
    targets?: CloudUpdateTargets;
    waitUntil?: CloudWaitUntil;
  },
): Promise<{
  sleepWhenIdle: boolean;
  closedFreeWindow: boolean;
  dbHealthy: boolean;
  rollbackOutcome: CloudRollbackOutcome;
}> {
  if (computer.update_state === DEFERRED && options?.health?.dbHealthy === false && options.provider) {
    // A start that skips updates booted the deferred image and its database won't open: the update is on again, so it rolls back below.
    const resumed = await env.DB.prepare("update cloud_computers set update_state = 'updating', update_started_at = ? where instance_id = ? and update_state = ?")
      .bind(now, computer.instance_id, DEFERRED).run();
    if (resumed.meta.changes === 1) {
      computer.update_state = "updating";
      computer.update_started_at = now;
    }
  }
  await recordBootHealthMeta(env, computer.instance_id, computer.update_started_at, options?.health, now);
  const updating = computer.update_state === "updating";
  const rollingBack = isRollbackInFlight(computer);
  const automatic = computer.update_reason != null && AUTOMATIC_REASONS.has(computer.update_reason as CloudUpdateReason);

  if (options?.health?.dbHealthy === false) {
    reportCloudFailure("cloud.update_boot_db_unhealthy", {
      instanceId: computer.instance_id,
      adeVersion,
      updating,
      rollingBack,
      error: options.health.dbHealthError ?? "database_open_failed",
    });
    captureUpdateControl(
      env,
      options.waitUntil,
      computer.user_id,
      { action: "cloud_boot_unhealthy", track: channelOfComputer(computer), reason: rollingBack ? "rollback_boot_unhealthy" : "boot_db_unhealthy" },
      computer.instance_id,
      now,
    );
    if (rollingBack && computer.update_started_at != null) {
      const startedAt = computer.update_started_at;
      const statements: D1PreparedStatement[] = [
        env.DB.prepare("update cloud_computers set update_started_at = null, update_error = ? where instance_id = ? and update_started_at = ?")
          .bind(ROLLBACK_FAILED, computer.instance_id, startedAt),
        ...(automatic ? [closeAutomaticFreeWindowStatement(env, computer.instance_id, startedAt, now)] : []),
      ];
      await env.DB.batch(statements);
      computer.update_started_at = null;
      computer.update_error = ROLLBACK_FAILED;
      captureUpdateControl(
        env,
        options.waitUntil,
        computer.user_id,
        { action: "cloud_rollback_failed", track: channelOfComputer(computer), reason: "rollback_boot_unhealthy" },
        computer.instance_id,
        now,
      );
      return { sleepWhenIdle: false, closedFreeWindow: automatic, dbHealthy: false, rollbackOutcome: "rollback_failed" };
    }
    if (updating && options.provider && computer.update_started_at != null) {
      // While `startCloudUpdate` still has `provider.updateInstance` in flight
      // for THIS exact attempt (`in_flight_started_at === update_started_at`),
      // avoid issuing a competing provider call: `last_boot_db_healthy = 0` +
      // `last_boot_update_started_at` are already recorded above (Dekker ordering),
      // and `startCloudUpdate` will trigger `failUpdate` immediately once its call returns.
      const meta = await readComputerUpdateMeta(env, computer.instance_id);
      if (isUpdateInFlight(meta, computer.update_started_at, now)) {
        return { sleepWhenIdle: false, closedFreeWindow: false, dbHealthy: false, rollbackOutcome: "none" };
      }
      const startedAt = computer.update_started_at;
      const targets = options.targets ?? await readUpdateTargets(env);
      const rollbackOutcome = await failUpdate(env, options.provider, computer, targets, now, {
        forceRollbackAttempt: true,
        waitUntil: options.waitUntil,
      });
      // If no rollback started (e.g. blocked_db_compat, no_earlier_version, rollback_failed),
      // close the automatic update's free window now so the running machine resumes normal metering.
      let closedFreeWindow = false;
      if (automatic && rollbackOutcome !== "rolled_back") {
        await closeAutomaticFreeWindowStatement(env, computer.instance_id, startedAt, now).run();
        closedFreeWindow = true;
      }
      return { sleepWhenIdle: false, closedFreeWindow, dbHealthy: false, rollbackOutcome };
    }
    return { sleepWhenIdle: false, closedFreeWindow: false, dbHealthy: false, rollbackOutcome: "none" };
  }

  if (computer.update_state === DEFERRED) {
    // A start that skips updates (a resize, a command) booted the deferred image, and it works.
    await env.DB.prepare(`
      update cloud_computers set update_state = null, update_failed_template = null, updated_at = ?
      where instance_id = ? and update_state = ?
    `).bind(now, computer.instance_id, DEFERRED).run();
    computer.update_state = null;
    computer.update_failed_template = null;
  }
  if (!updating && !rollingBack) {
    // The version before did start, only too late for its report: going back worked.
    if (computer.update_state === "failed" && computer.update_error === ROLLBACK_FAILED && computer.template_version === computer.previous_template) {
      await env.DB.prepare("update cloud_computers set update_error = ? where instance_id = ? and update_state = 'failed' and update_error = ? and template_version = previous_template")
        .bind(ROLLED_BACK, computer.instance_id, ROLLBACK_FAILED).run();
      computer.update_error = ROLLED_BACK;
    }
    return { sleepWhenIdle: false, closedFreeWindow: false, dbHealthy: true, rollbackOutcome: "none" };
  }
  const statements: D1PreparedStatement[] = [
    updating
      ? env.DB.prepare(`
          update cloud_computers set update_state = null, update_started_at = null, update_error = null,
            update_failed_template = null, updated_at = ?
          where instance_id = ? and update_state = 'updating' and update_started_at = ?
        `).bind(now, computer.instance_id, computer.update_started_at)
      : env.DB.prepare("update cloud_computers set update_started_at = null where instance_id = ? and update_started_at = ?")
        .bind(computer.instance_id, computer.update_started_at),
  ];
  if (automatic && computer.update_started_at != null) {
    // The meter starts now. Only the window this update (or rollback) set,
    // which ends exactly `UPDATE_FREE_WINDOW_MS` after its start.
    statements.push(closeAutomaticFreeWindowStatement(env, computer.instance_id, computer.update_started_at, now));
  }
  await env.DB.batch(statements);
  if (updating) {
    computer.update_state = null;
    computer.update_started_at = null;
    computer.update_error = null;
    computer.update_failed_template = null;
  } else {
    computer.update_started_at = null;
  }
  logCloud("cloud.update_booted", { instanceId: computer.instance_id, reason: computer.update_reason, adeVersion, rollback: rollingBack });
  return {
    sleepWhenIdle: automatic && computer.update_reason !== "idle" && computer.update_reason !== "wake" && computer.update_reason !== "wake_rollback",
    closedFreeWindow: automatic,
    dbHealthy: true,
    rollbackOutcome: "none",
  };
}

/**
 * Whether the update in flight's image sends a boot report: as saved when it
 * started. An update started before that was saved falls back to the
 * channel's allowed image as it reads now (the only thing there was).
 */
function expectsBootReport(computer: ComputerRow, targets: CloudUpdateTargets): boolean {
  const failed = computer.template_version;
  if (failed == null) return false;
  if (computer.update_expects_report != null) return computer.update_expects_report === 1;
  return automaticTemplate(targets, channelOfComputer(computer)) === failed;
}

/**
 * A rest nobody asked for: the tick only saw it, or the brain never checked in.
 * A client's read (`seen`) is not one: it can log a person's Sleep before the Sleep does.
 */
const UNASKED_REST_REASONS = new Set(["seen_by_tick", "no_check_in"]);
/** Awake this long with no report, an image has failed whoever ended it (the cron calls a computer with no check-in dead after as long). */
const UNREPORTED_AWAKE_FAILED_MS = 10 * 60_000;
/** This many wake updates in a row with no report have failed, however each one ended. */
const UNREPORTED_WAKE_UPDATES_MAX = 3;

/**
 * Whether a resting computer had its chance on the new image: it was awake long
 * enough to report, or it came up and stopped with nobody asking. One put to
 * sleep sooner, or never started, says nothing about the image. The update's
 * own boot (`updating` to `running`) logs no wake, so a stop later than the
 * provider's update can take also means it had come up. Tries in a row are
 * limited, so an image that never reports can't be put off forever.
 */
async function restedAfterFailedBoot(env: CloudEnv, computer: ComputerRow): Promise<boolean> {
  const startedAt = computer.update_started_at!;
  const tries = await env.DB.prepare(`
    select count(*) as count from cloud_power_log
    where instance_id = ?1 and action = 'update' and reason = 'update_wake' and created_at > ?2
      and id > coalesce((select max(id) from cloud_power_log where instance_id = ?1 and action = 'update' and reason in ('update_rollback', 'update_wake_rollback')), 0)
  `).bind(computer.instance_id, computer.updated_at ?? 0).first<{ count: number }>();
  if ((tries?.count ?? 0) >= UNREPORTED_WAKE_UPDATES_MAX) return true;
  const { results = [] } = await env.DB.prepare(`
    select action, reason, created_at from cloud_power_log
    where instance_id = ? and created_at >= ? and action in ('wake', 'start', 'sleep', 'stop')
    order by created_at desc, id desc
  `).bind(computer.instance_id, startedAt).all<{ action: string; reason: string; created_at: number }>();
  // The last stretch awake ends at the first rest after the last wake: a computer asleep and then stopped logs two.
  const wakeIndex = results.findIndex((row) => row.action === "wake" || row.action === "start");
  const wake = results[wakeIndex];
  const rest = wake ? results[wakeIndex - 1] : results.at(-1);
  if (!rest) return false;
  const awakeMs = rest.created_at - (wake?.created_at ?? startedAt);
  if (awakeMs >= UNREPORTED_AWAKE_FAILED_MS) return true;
  return UNASKED_REST_REASONS.has(rest.reason) && (wake != null || awakeMs >= IN_FLIGHT_UPDATE_LEASE_MS);
}

/** Puts off an update whose computer could not report: it went to rest first, or lost its sign-in (`DEFERRED`). */
async function deferUpdate(env: CloudEnv, computer: ComputerRow): Promise<void> {
  const deferred = await env.DB.prepare(`
    update cloud_computers set update_state = ?, update_started_at = null
    where instance_id = ? and update_state = 'updating' and update_started_at = ? and status = ?
  `).bind(DEFERRED, computer.instance_id, computer.update_started_at, computer.status).run();
  if (deferred.meta.changes !== 1) return;
  computer.update_state = DEFERRED;
  computer.update_started_at = null;
  logCloud(isMeteredStatus(computer.status) ? "cloud.update_deferred_signed_out" : "cloud.update_deferred_while_resting", { instanceId: computer.instance_id, template: computer.template_version, status: computer.status });
}

/**
 * SQL: no server job (`notInJobSql`), resize or delete works on the computer: a
 * rollback restarts it, which would cut a copy, so it waits for their end. A
 * move that only waits for its agents waits the rollback out itself. Binds
 * `deleteClaimCutoff`.
 */
const rollbackMayRunSql = (): string => `${notInJobSql("cloud_computers", { waitingMoveOk: true })} and disk_reserved_at is null and ${notDeletingSql("cloud_computers")}`;

/**
 * No boot report (or an explicit `dbHealthy: false` boot report): roll back
 * once to the image before, ONLY when the earlier image is compatible with the
 * persistent disk's recorded `DB_COMPAT_LEVEL`. An image no passed check let
 * computers update to (one older than boot reports) can't report, so a timeout
 * only settles it unless `forceRollbackAttempt` is set by an explicit failed
 * boot health report.
 */
async function failUpdate(
  env: CloudEnv,
  provider: Pick<CloudProvider, "updateInstance">,
  computer: ComputerRow,
  targets: CloudUpdateTargets,
  now: number,
  options?: { forceRollbackAttempt?: boolean; waitUntil?: CloudWaitUntil },
): Promise<CloudRollbackOutcome> {
  const failed = computer.template_version;
  const startedAt = computer.update_started_at!;
  const canReport = options?.forceRollbackAttempt === true || expectsBootReport(computer, targets);
  if (!canReport) {
    await env.DB.prepare("update cloud_computers set update_state = null, update_started_at = null where instance_id = ? and update_state = 'updating' and update_started_at = ?")
      .bind(computer.instance_id, startedAt).run();
    logCloud("cloud.update_settled_unreported", { instanceId: computer.instance_id, template: failed });
    return "settled_unreported";
  }
  const resting = !isMeteredStatus(computer.status) && options?.forceRollbackAttempt !== true;
  if (resting && !await restedAfterFailedBoot(env, computer)) {
    await deferUpdate(env, computer);
    return "none";
  }
  const previous = computer.previous_template;
  if (!previous || previous === failed) {
    const marked = await env.DB.prepare(`
      update cloud_computers set update_state = 'failed', update_started_at = null, update_failed_template = ?, update_error = ?
      where instance_id = ? and update_state = 'updating' and update_started_at = ?
    `).bind(failed, NO_EARLIER_VERSION, computer.instance_id, startedAt).run();
    if (marked.meta.changes !== 1) return "none";
    computer.update_state = "failed";
    computer.update_started_at = null;
    computer.update_failed_template = failed;
    computer.update_error = NO_EARLIER_VERSION;
    reportCloudFailure("cloud.update_failed_no_rollback", { instanceId: computer.instance_id, template: failed });
    return "no_earlier_version";
  }
  // Never wake a sleeping or stopped computer just to roll back an update: mark it failed in place.
  // Its next authorized wake (`rollbackFailedRestingUpdate`) rolls it back to `previous_template`.
  if (resting) {
    const marked = await env.DB.prepare(`
      update cloud_computers set update_state = 'failed', update_started_at = null, update_failed_template = ?, update_error = ?
      where instance_id = ? and update_state = 'updating' and update_started_at = ? and status = ?
    `).bind(failed, STOPPED_BEFORE_REPORT, computer.instance_id, startedAt, computer.status).run();
    if (marked.meta.changes !== 1) return "none";
    computer.update_state = "failed";
    computer.update_started_at = null;
    computer.update_failed_template = failed;
    computer.update_error = STOPPED_BEFORE_REPORT;
    reportCloudFailure("cloud.update_failed_while_resting", { instanceId: computer.instance_id, template: failed, status: computer.status });
    return "rollback_failed";
  }

  // Persistent-disk DB compatibility guard enforced atomically inside the
  // rollback claim: even if a concurrent `/booted` bumps `db_compat_level`
  // between check and claim, the rollback UPDATE cannot match and downgrade
  // the disk to an incompatible image.
  const claimed = await env.DB.prepare(`
    update cloud_computers set update_state = 'failed', update_reason = 'rollback', update_failed_template = ?,
      template_version = ?, update_started_at = ?, update_error = ?
    where instance_id = ? and update_state = 'updating' and update_started_at = ?
      and ${rollbackMayRunSql()}
      and not exists (
        select 1 from cloud_computer_update_meta
         where instance_id = ?
           and db_compat_level is not null
           and previous_db_compat_level is not null
           and db_compat_level > previous_db_compat_level
      )
  `).bind(failed, previous, now, ROLLED_BACK, computer.instance_id, startedAt, deleteClaimCutoff(now), computer.instance_id).run();
  if (claimed.meta.changes !== 1) {
    const meta = await readComputerUpdateMeta(env, computer.instance_id);
    const diskDbCompat = meta?.db_compat_level ?? null;
    const previousDbCompat = meta?.previous_db_compat_level ?? null;
    if (diskDbCompat != null && previousDbCompat != null && diskDbCompat > previousDbCompat) {
      const blocked = await env.DB.prepare(`
        update cloud_computers set update_state = 'failed', update_started_at = null, update_failed_template = ?, update_error = ?
        where instance_id = ? and update_state = 'updating' and update_started_at = ?
      `).bind(failed, ROLLBACK_BLOCKED_DB_COMPAT, computer.instance_id, startedAt).run();
      if (blocked.meta.changes === 1) {
        computer.update_state = "failed";
        computer.update_started_at = null;
        computer.update_failed_template = failed;
        computer.update_error = ROLLBACK_BLOCKED_DB_COMPAT;
        reportCloudFailure("cloud.update_rollback_blocked_db_compat", {
          instanceId: computer.instance_id,
          template: failed,
          previous,
          diskDbCompat,
          previousDbCompat,
        });
        captureUpdateControl(
          env,
          options?.waitUntil,
          computer.user_id,
          { action: "cloud_rollback_blocked", track: channelOfComputer(computer), reason: "blocked_db_compat" },
          computer.instance_id,
          now,
        );
        return "blocked_db_compat";
      }
    }
    return "none";
  }
  reportCloudFailure("cloud.update_failed_rolling_back", { instanceId: computer.instance_id, template: failed });
  computer.update_state = "failed";
  computer.update_reason = "rollback";
  computer.update_failed_template = failed;
  computer.template_version = previous;
  computer.update_started_at = now;
  computer.update_error = ROLLED_BACK;
  try {
    const status = await provider.updateInstance(computer.instance_id, previous);
    await env.DB.batch(startedStatements(env, computer, status, "rollback", now));
    captureUpdateControl(
      env,
      options?.waitUntil,
      computer.user_id,
      { action: "cloud_rolled_back", track: channelOfComputer(computer), reason: "rolled_back" },
      computer.instance_id,
      now,
    );
    return "rolled_back";
  } catch (error) {
    // Still on the failed image; the next tick leaves it alone (no start time), and its next wake goes back (`needsFailedUpdateRollbackOnWake`).
    await env.DB.prepare("update cloud_computers set template_version = ?, update_reason = 'wake', update_started_at = null, update_error = ? where instance_id = ? and update_started_at = ?")
      .bind(failed, ROLLBACK_FAILED, computer.instance_id, now).run();
    reportCloudFailure("cloud.update_rollback_failed", { instanceId: computer.instance_id, code: error instanceof CloudProviderError ? error.code : "unknown" });
    captureUpdateControl(
      env,
      options?.waitUntil,
      computer.user_id,
      { action: "cloud_rollback_failed", track: channelOfComputer(computer), reason: "provider_failed" },
      computer.instance_id,
      now,
    );
    return "rollback_failed";
  }
}

export type WakeRollbackResult =
  | { outcome: "rolled_back"; status: string; previous: string }
  | { outcome: "already_in_flight" }
  | { outcome: "cooldown" }
  | { outcome: "blocked_db_compat" }
  | { outcome: "rollback_failed"; error: string; providerError?: CloudProviderError };

/**
 * Rolls a stranded resting Linux computer back from its failed update image
 * (`template_version === update_failed_template`) to its compatible
 * `previous_template` on the next authorized wake, preserving its persistent
 * disk and failed-template exclusion so the broken image is never booted again.
 */
export async function rollbackFailedRestingUpdate(
  env: CloudEnv,
  provider: Pick<CloudProvider, "updateInstance"> & Partial<Pick<CloudProvider, "getInstance">>,
  computer: ComputerRow,
  now: number,
  options?: { waitUntil?: CloudWaitUntil },
): Promise<WakeRollbackResult> {
  if (!needsFailedUpdateRollbackOnWake(computer)) return { outcome: "already_in_flight" };
  const failed = computer.template_version!;
  const previous = computer.previous_template!;
  const before = { ...computer };
  const beforeMeta = await readComputerUpdateMeta(env, computer.instance_id);
  if (
    computer.update_error === ROLLBACK_FAILED
    && beforeMeta != null
    && now - beforeMeta.updated_at < ROLLBACK_RETRY_COOLDOWN_MS
  ) {
    return { outcome: "cooldown" };
  }

  // Atomically claim the resting failure only when DB compatibility allows rolling back.
  const claimed = await env.DB.prepare(`
    update cloud_computers
       set update_reason = 'wake_rollback',
           template_version = ?,
           update_started_at = ?,
           update_error = ?,
           status = 'updating'
     where instance_id = ?
       and deleted_at is null
       and update_state = 'failed'
       and update_started_at is ?
       and coalesce(update_reason, '') not in ('rollback', 'wake_rollback')
       and template_version = ?
       and update_failed_template = ?
       and previous_template = ?
       and status in ('sleeping', 'stopped')
       and ${rollbackMayRunSql()}
       and not exists (
         select 1 from cloud_computer_update_meta
          where instance_id = ?
            and db_compat_level is not null
            and previous_db_compat_level is not null
            and db_compat_level > previous_db_compat_level
       )
  `).bind(previous, now, ROLLED_BACK, computer.instance_id, computer.update_started_at, failed, failed, previous, deleteClaimCutoff(now), computer.instance_id).run();

  if (claimed.meta.changes !== 1) {
    const meta = await readComputerUpdateMeta(env, computer.instance_id);
    const diskDbCompat = meta?.db_compat_level ?? null;
    const previousDbCompat = meta?.previous_db_compat_level ?? null;
    if (diskDbCompat != null && previousDbCompat != null && diskDbCompat > previousDbCompat) {
      const blocked = await env.DB.prepare(`
        update cloud_computers
           set update_reason = 'wake_rollback',
               update_started_at = null,
               update_error = ?
         where instance_id = ?
           and deleted_at is null
           and update_state = 'failed'
           and update_started_at is ?
           and template_version = ?
           and update_failed_template = ?
      `).bind(ROLLBACK_BLOCKED_DB_COMPAT, computer.instance_id, computer.update_started_at, failed, failed).run();
      if (blocked.meta.changes === 1) {
        computer.update_reason = "wake_rollback";
        computer.update_started_at = null;
        computer.update_error = ROLLBACK_BLOCKED_DB_COMPAT;
        reportCloudFailure("cloud.update_rollback_blocked_db_compat", {
          instanceId: computer.instance_id,
          template: failed,
          previous,
          diskDbCompat,
          previousDbCompat,
        });
        captureUpdateControl(
          env,
          options?.waitUntil,
          computer.user_id,
          { action: "cloud_rollback_blocked", track: channelOfComputer(computer), reason: "blocked_db_compat" },
          computer.instance_id,
          now,
        );
        return { outcome: "blocked_db_compat" };
      }
    }
    return { outcome: "already_in_flight" };
  }

  // As in `startCloudUpdate`: a second wake must not start the failed image before the early write.
  computer.status = "updating";
  computer.update_reason = "wake_rollback";
  computer.template_version = previous;
  computer.update_started_at = now;
  computer.update_error = ROLLED_BACK;

  let earlyWritten = false;
  let metaWritten = false;
  let status: string;
  try {
    await env.DB.prepare(`
      insert into cloud_computer_update_meta (
        instance_id, db_compat_level, previous_db_compat_level,
        last_boot_db_healthy, last_boot_health_error, last_boot_update_started_at,
        in_flight_started_at, updated_at
      )
      values (?, ?, ?, null, null, null, ?, ?)
      on conflict(instance_id) do update set
        in_flight_started_at = excluded.in_flight_started_at,
        updated_at = excluded.updated_at
    `).bind(
      computer.instance_id,
      beforeMeta?.db_compat_level ?? LEGACY_DB_COMPAT_LEVEL,
      beforeMeta?.previous_db_compat_level ?? LEGACY_DB_COMPAT_LEVEL,
      now,
      now,
    ).run();
    metaWritten = true;
    await env.DB.batch([
      ...freeWindowStatements(env, computer, "updating", now, undefined, { countAsUse: true, wasResting: true }),
      env.DB.prepare(`
        insert into cloud_power_log (instance_id, user_id, action, reason, created_at, wake_detail)
        values (?, ?, 'update', 'update_wake_rollback', ?, (select pending_wake_detail from cloud_wake_guards where instance_id = ?))
      `).bind(computer.instance_id, computer.user_id, now, computer.instance_id),
      env.DB.prepare("update cloud_wake_guards set pending_wake_detail = null, updated_at = ? where instance_id = ? and pending_wake_detail is not null").bind(now, computer.instance_id),
    ]);
    earlyWritten = true;
    status = await provider.updateInstance(computer.instance_id, previous);
  } catch (error) {
    const originTimeout = error instanceof CloudProviderError && (error.status === 524 || error.code === "timeout");
    const seen = originTimeout && provider.getInstance
      ? await provider.getInstance(computer.instance_id).catch(() => null)
      : null;
    const acceptedOnTimeout = seen != null && (
      seen.status === "updating"
      || seen.status === "running"
      || seen.status === "starting"
      || seen.status === "waking"
    );
    if (acceptedOnTimeout) {
      logCloud("cloud.update_wake_rollback_origin_timeout_accepted", { instanceId: computer.instance_id, previous, providerStatus: seen.status });
      status = seen.status;
    } else {
      const clearMetaStatements = metaWritten
        ? [env.DB.prepare("update cloud_computer_update_meta set in_flight_started_at = null, updated_at = ? where instance_id = ? and in_flight_started_at = ?")
          .bind(now, computer.instance_id, now)]
        : [];
      // Restore the stranded resting failure so a later retry (once the provider recovers) can try rolling back again.
      await env.DB.batch([
        ...(earlyWritten ? undoEarlyStartStatements(env, before, computer, "wake_rollback", now) : [restingAgainStatement(env, before, now)]),
        ...clearMetaStatements,
        env.DB.prepare(`
          update cloud_computers
             set template_version = ?,
                 update_started_at = ?,
                 update_reason = ?,
                 update_error = ?
           where instance_id = ?
             and update_state = 'failed'
             and update_reason = 'wake_rollback'
             and update_started_at = ?
        `).bind(failed, before.update_started_at, before.update_reason, ROLLBACK_FAILED, computer.instance_id, now),
      ]);
      Object.assign(computer, before, earlyWritten ? restoredMeter(before, now) : {}, { update_error: ROLLBACK_FAILED });
      reportCloudFailure("cloud.update_rollback_failed", {
        instanceId: computer.instance_id,
        code: error instanceof CloudProviderError ? error.code : "unknown",
      });
      captureUpdateControl(
        env,
        options?.waitUntil,
        computer.user_id,
        { action: "cloud_rollback_failed", track: channelOfComputer(computer), reason: "provider_failed" },
        computer.instance_id,
        now,
      );
      return {
        outcome: "rollback_failed",
        error: ROLLBACK_FAILED,
        ...(error instanceof CloudProviderError ? { providerError: error } : {}),
      };
    }
  }

  await env.DB.prepare(
    "update cloud_computer_update_meta set in_flight_started_at = null where instance_id = ? and in_flight_started_at = ?",
  ).bind(computer.instance_id, now).run();

  const currentRow = await env.DB.prepare(
    "select update_state, update_reason, update_started_at from cloud_computers where instance_id = ?",
  ).bind(computer.instance_id).first<{ update_state: string | null; update_reason: string | null; update_started_at: number | null }>();
  const stillRollingBack = currentRow?.update_state === "failed"
    && currentRow.update_reason === "wake_rollback"
    && currentRow.update_started_at === now;

  const statements = isMeteredStatus(status)
    ? status === computer.status ? [] : [env.DB.prepare("update cloud_computers set status = ? where instance_id = ? and status = ?").bind(status, computer.instance_id, computer.status)]
    : (stillRollingBack ? statusChangeStatements(env, computer, status, now, "update") : []);
  if (isMeteredStatus(status)) computer.status = status;
  if (statements.length) await env.DB.batch(statements);

  logCloud("cloud.update_wake_rollback_started", { instanceId: computer.instance_id, failed, previous, status });
  captureUpdateControl(
    env,
    options?.waitUntil,
    computer.user_id,
    { action: "cloud_rolled_back", track: channelOfComputer(computer), reason: "rolled_back" },
    computer.instance_id,
    now,
  );
  return { outcome: "rolled_back", status, previous };
}

/** Since when a computer had the chance to report: the update's start, or its last wake after that. */
function reportClockStart(computer: ComputerRow): number {
  return Math.max(computer.update_started_at ?? 0, computer.status_changed_at);
}

/**
 * The minute cron's part. `computers` are the live rows with this tick's
 * statuses.
 * An update awake 15 minutes with no boot report fails and rolls back once;
 *    a rollback with no report is left failed and never looped on.
 * A wake-triggered update that the provider left asleep (e.g. a `waitUntil`
 *    ended before the follow-up start ran) is started here so it never stays
 *    stranded asleep.
 * A resting computer is not updated here: that would wake it for free.
 */
/** Grace window before cron starts a sleeping wake-update, avoiding races with `finishRestingUpdateWake`. */
const WAKE_UPDATE_CRON_START_GRACE_MS = 60_000;
/** Max age of an `in_flight_started_at` marker before treating it as abandoned (`LIFECYCLE_TIMEOUT_MS` 3 min + reconcile buffer). */
const IN_FLIGHT_UPDATE_LEASE_MS = 4 * 60_000;
const AWAKE_OR_WAKING_STATUSES = new Set(["running", "starting", "waking", "updating"]);

function isUpdateInFlight(meta: CloudComputerUpdateMetaRow | null, startedAt: number, now: number): boolean {
  return meta?.in_flight_started_at === startedAt && now - meta.in_flight_started_at < IN_FLIGHT_UPDATE_LEASE_MS;
}

export async function runCloudAutoUpdates(
  env: CloudEnv,
  provider: Pick<CloudProvider, "updateInstance"> & Partial<Pick<CloudProvider, "startInstance" | "getInstance" | "exec">>,
  computers: ComputerRow[],
  now: number,
): Promise<void> {
  if (computers.length === 0) return;
  const waiting = computers.filter((computer) => computer.update_started_at != null && isUpdateOrRollbackInFlight(computer));
  const targets = await readUpdateTargets(env);

  // Asleep or stopped: non-wake updates report when they next boot; a wake-update
  // or any rollback left asleep past the free window is put off or timed out: short
  // wakes would hold a rollback in flight for good, and no later version could come. One
  // found signed out ends at once: only "Sign in again" wakes that computer.
  const timedOut = waiting.filter((computer) =>
    (isMeteredStatus(computer.status) && now - reportClockStart(computer) >= UPDATE_BOOT_REPORT_MS)
    || ((isWakeBootUpdateInFlight(computer) || isRollbackInFlight(computer))
      && (computer.status === "sleeping" || computer.status === "stopped")
      && now - computer.update_started_at! >= UPDATE_FREE_WINDOW_MS)
    || ((computer.status === "sleeping" || computer.status === "stopped") && foundSignedOut(computer)));
  let budget = UPDATE_TIMEOUTS_PER_TICK;
  for (const computer of timedOut.slice(0, budget)) {
    budget -= 1;
    try {
      // A computer that runs but lost its sign-in can't report. It did start on
      // this version, and any other would be signed out too: nothing is rolled
      // back. An update is put off: "Sign in again" restarts DAEX there, and that
      // boot report settles it, or rolls it back when its database won't open. A
      // rollback ends here: there is no version to try after it. One already found
      // signed out on this version is not asked again: it may restart to sign in now.
      const startedAt = computer.update_started_at!;
      const automatic = AUTOMATIC_REASONS.has(computer.update_reason as CloudUpdateReason);
      const signIn = foundSignedOut(computer) || isMeteredStatus(computer.status) ? await recordIfSignedOut(env, provider, computer, now) : "no";
      // A command that failed says nothing about the version: asked again on the next ticks, a few minutes at most,
      // and never past the free minutes of an automatic update.
      if (signIn === "not_asked" && now - (automatic ? startedAt : reportClockStart(computer)) < UPDATE_FREE_WINDOW_MS) continue;
      // Its person can be signing it in, or have done so just now: that restart is no failed start.
      if (signIn !== "signed_out" && (await computersSigningIn(env, now)).includes(computer.instance_id)) continue;
      if (signIn === "signed_out") {
        if (computer.update_state === "updating") await deferUpdate(env, computer);
        else {
          await env.DB.prepare("update cloud_computers set update_started_at = null where instance_id = ? and update_started_at = ?").bind(computer.instance_id, startedAt).run();
          computer.update_started_at = null;
        }
        // It runs from now on like any computer: the free window of an automatic update ends. On the row in
        // hand too, so this same tick puts it to sleep (`sleepUnseen`) and no minute of it is charged.
        if (automatic
          && (await closeAutomaticFreeWindowStatement(env, computer.instance_id, startedAt, now).run()).meta.changes === 1) {
          computer.awake_since = now;
          computer.free_wake_until = now;
        }
      } else if (computer.update_state === "updating") {
        await failUpdate(env, provider, computer, targets, now);
      } else if (isRollbackReason(computer.update_reason)) {
        // If a wake-rollback never reported `/booted` before timing out (for
        // example, the provider never replaced the failed image or the Worker
        // timed out mid-call), restore `template_version` to `update_failed_template`
        // and `update_reason` to `'wake'` (with `updated_at = now` for cooldown)
        // so a later wake can still qualify for rollback instead of staying stranded.
        const restoreFailedTemplate = computer.update_reason === "wake_rollback"
          && computer.update_failed_template != null
          && computer.previous_template != null
          && computer.template_version === computer.previous_template;
        const res = restoreFailedTemplate
          ? await env.DB.prepare(`
              update cloud_computers
                 set template_version = ?,
                     update_reason = 'wake',
                     update_started_at = null,
                     update_error = ?
               where instance_id = ?
                 and update_state = 'failed'
                 and update_reason = 'wake_rollback'
                 and update_started_at = ?
            `).bind(computer.update_failed_template, ROLLBACK_FAILED, computer.instance_id, computer.update_started_at).run()
          : await env.DB.prepare("update cloud_computers set update_started_at = null, update_error = ? where instance_id = ? and update_state = 'failed' and update_started_at = ?")
            .bind(ROLLBACK_FAILED, computer.instance_id, computer.update_started_at).run();
        if (res.meta.changes === 1) {
          if (restoreFailedTemplate) {
            await env.DB.prepare(`
              insert into cloud_computer_update_meta (
                instance_id, db_compat_level, previous_db_compat_level,
                last_boot_db_healthy, last_boot_health_error, last_boot_update_started_at,
                in_flight_started_at, updated_at
              )
              values (?, ?, ?, null, null, null, null, ?)
              on conflict(instance_id) do update set
                in_flight_started_at = case when cloud_computer_update_meta.in_flight_started_at = ? then null else cloud_computer_update_meta.in_flight_started_at end,
                updated_at = excluded.updated_at
            `).bind(
              computer.instance_id,
              LEGACY_DB_COMPAT_LEVEL,
              LEGACY_DB_COMPAT_LEVEL,
              now,
              computer.update_started_at,
            ).run();
          }
          reportCloudFailure("cloud.update_rollback_unreported", { instanceId: computer.instance_id });
        }
      }
    } catch (error) {
      reportCloudFailure("cloud.update_check_failed", { instanceId: computer.instance_id, message: error instanceof Error ? error.message : "unknown" });
    }
  }
  // A wake-triggered update or wake-rollback that the provider left asleep (e.g. after a
  // `waitUntil` cut before the follow-up start): finish waking it inside its
  // window, unless the update call is still in flight, still within its grace
  // window, the account is blocked, idle-claimed for delete, or a stop/sleep
  // (`account_blocked`, `out_of_hours`, `user`, `idle_request`, etc.)
  // intentionally ended it at or after `update_started_at`.
  if (provider.startInstance && budget > 0) {
    const strandedWake = waiting.filter((computer) =>
      isWakeBootUpdateInFlight(computer)
      && !foundSignedOut(computer)
      && computer.idle_claimed_at == null
      && (computer.status === "sleeping" || computer.status === "stopped")
      && now - computer.update_started_at! < UPDATE_FREE_WINDOW_MS
      && now - Math.max(computer.update_started_at!, computer.status_changed_at ?? 0) >= WAKE_UPDATE_CRON_START_GRACE_MS);
    for (const computer of strandedWake) {
      if (budget <= 0) break;
      try {
        const meta = await readComputerUpdateMeta(env, computer.instance_id);
        if (isUpdateInFlight(meta, computer.update_started_at!, now)) continue;
        const expiredInFlight = meta?.in_flight_started_at === computer.update_started_at;
        if (expiredInFlight) {
          await env.DB.prepare(
            "update cloud_computer_update_meta set in_flight_started_at = null where instance_id = ? and in_flight_started_at = ?",
          ).bind(computer.instance_id, meta.in_flight_started_at).run();
        }
        if (await isCloudBlocked(env, computer.user_id)) continue;
        // Enforce credits and awake cap before starting a stranded wake-update.
        const account = await loadAccount(env, computer.user_id, now);
        const accountComputers = await listComputers(env, computer.user_id);
        const live = liveUsedMilli(account, accountComputers, now);
        const smallFree = computer.multiplier_milli === 0 ? await smallUsesNoHours(env, account) : true;
        const rateMilli = computer.multiplier_milli === 0 && !smallFree ? SMALL_NO_CARDS_RATE_MILLI : computer.multiplier_milli;
        const isUpstream = accountComputers.find((entry) => entry.instance_id === computer.instance_id)?.upstream === true;
        const upstreamCovered = isUpstream && liveUpstreamLeftMilli(account, accountComputers, now) > 0;
        if (!upstreamCovered && isOutOfHoursFor(account, live, rateMilli)) continue;
        const awakeRow = await env.DB.prepare(`
          select count(*) as awake from cloud_computers
          where user_id = ? and deleted_at is null and ${AWAKE_CAP_COUNT_SQL}
        `).bind(computer.user_id, now - PENDING_TIMEOUT_MS).first<{ awake: number }>();
        if ((awakeRow?.awake ?? 0) >= AWAKE_COMPUTER_CAP) continue;
        // Observed transitions (`update`, `seen_by_tick`) reflect a provider leaving
        // the updated box asleep; any other stop/sleep is intentional (user, block,
        // out_of_hours, idle_request) and must not be undone here.
        const stoppedAfter = await env.DB.prepare(`
          select 1 as one from cloud_power_log
          where instance_id = ? and action in ('stop', 'sleep') and coalesce(reason, '') not in ('update', 'seen_by_tick') and created_at >= ?
          limit 1
        `).bind(computer.instance_id, computer.update_started_at!).first<{ one: number }>();
        if (stoppedAfter) continue;
        budget -= 1;
        let status: string | null = null;
        let reconciled = false;
        if (expiredInFlight && provider.getInstance) {
          const seen = await provider.getInstance(computer.instance_id).catch(() => null);
          if (seen && AWAKE_OR_WAKING_STATUSES.has(seen.status)) {
            status = seen.status;
            reconciled = true;
          }
        }
        if (status == null) {
          try {
            status = await provider.startInstance(computer.instance_id, "wake");
          } catch (startError) {
            const reconcilable = startError instanceof CloudProviderError
              && (startError.code === "invalid_request" || startError.status === 524 || startError.code === "timeout");
            const seen = reconcilable && provider.getInstance
              ? await provider.getInstance(computer.instance_id).catch(() => null)
              : null;
            if (!seen || !AWAKE_OR_WAKING_STATUSES.has(seen.status)) throw startError;
            status = seen.status;
            reconciled = true;
          }
        }
        const applied = await applyUpdateBootStatements(env, computer, status, now);
        if (!applied) {
          // As the update's: a person's wake counted as use when it came, and a timer's never does (`timerIdle.ts`).
          const fallback = statusChangeStatements(env, computer, status, now, "update");
          if (fallback.length) await env.DB.batch(fallback);
        }
        logCloud(reconciled ? "cloud.wake_update_cron_reconciled" : "cloud.wake_update_cron_started", {
          instanceId: computer.instance_id,
          status,
        });
      } catch (error) {
        reportCloudFailure("cloud.wake_update_cron_start_failed", {
          instanceId: computer.instance_id,
          code: error instanceof CloudProviderError ? error.code : "unknown",
        });
      }
    }
  }
  // No update while it rests: an update would wake it for free. Resting computers
  // update on their next real wake (`reason: "wake"`) or when idle (`reason: "idle"`).
}
