/**
 * Grows a cloud computer's disk before ADE's storage guard has to stop work
 * on it. A grow restarts the computer, so it runs only when nothing runs
 * there: at the idle point once the disk is near full, and at once (the next
 * keep-awake check) once the guard would soon stop turns. There is no plan or
 * account disk: the server holds a disk only to its size's own maximum
 * (`tier_limit`); what it refuses turns into a plain sentence on the
 * computer's card and in the chat's refusal. The card reads the exact reason;
 * builds before plans read the older key.
 *
 * A lane launch's setup that fills the disk (every size starts with the same
 * small disk, and a big repository's install outgrows it) asks for a step at
 * once (`makeRoomForSetup`): the launch waits, the computer restarts, and the
 * launch's setup runs again on the bigger disk, a step at a time up to the
 * size's limit, inside every rule the server checks.
 *
 * An agent (`ade cloud resize --free`) and the Android emulator's first start
 * ask for room through `growToFit` (`cloudDiskGrowHost.ts`): up to the size's
 * maximum it grows with nothing to ask; past it the answer is `limit`
 * (`tier_limit`: move the lane to a bigger size). Its chat hears of the grow
 * before the restart and again once
 * the computer is back (`afterRestart`).
 *
 * The lines come from this computer's own disk (`diskPressureThresholdsForSize`):
 * the guard stops agent turns at "exhausted", the grow comes at "critical" or
 * earlier, so on any disk size the grow is asked for before a turn is refused.
 */

import fs from "node:fs";
import path from "node:path";
import {
  CLOUD_DISK_FULL_METADATA,
  CLOUD_DISK_FULL_REASON_METADATA,
  cloudCatalogOf,
  cloudDiskFullLegacyReason,
  cloudDiskGrowFit,
  idleDaysAfterGrowSentence,
  cloudDiskGrowRefusedWayOut,
  type CloudAccountState,
  type CloudDiskRefusalReason,
} from "../../../../desktop/src/shared/adeCloud";
import type {
  CloudDiskGrowAnswer,
  CloudDiskGrowAsk,
  CloudDiskGrowChat,
} from "../../../../desktop/src/main/services/adeCloud/cloudDiskGrowHost";
import type { CloudProvider } from "../../../../desktop/src/main/services/adeCloud/cloudProvider";
import type {
  ChatLaunchEnvironmentDisk,
  ChatLaunchEnvironmentRoom,
} from "../../../../desktop/src/main/services/chat/chatLaunchService";
import { CloudProviderError } from "../../../../desktop/src/main/services/adeCloud/cloudProvider";
import { patchCloudMetadata } from "../../../../desktop/src/main/services/adeCloud/cloudInstanceOps";
import {
  classifyDiskPressure,
  diskPressureThresholdsForSize,
  type DiskPressureState,
} from "../../../../desktop/src/main/services/storage/diskPressure";
import {
  isUrgentDiskPressure,
  LANE_SETUP_NO_ROOM_TO_SAVE_ERROR,
} from "../../../../desktop/src/shared/types/storage";
import {
  CLOUD_DISK_GROW_STARTED_COOLDOWN_MS,
  cloudDiskGrowStatePath,
  readCloudDiskGrowState,
  type CloudDiskGrowOrigin,
  type CloudDiskGrowState,
} from "./cloudDiskGuard";
import { createCloudSetupDiskTracker } from "./cloudSetupDisk";
import { BRAND } from "../../../../desktop/src/shared/brand";

/**
 * Near full: at this much used, or the guard's warning if that comes first,
 * prune caches and grow before the disk runs out of space. On a disk over 80 GB
 * the warning comes later than this (its line is a fixed number of bytes), and
 * the grow still comes here.
 */
const NEAR_FULL = 0.80;
/** A refused grow is asked again only this often: a computer's size changes rarely. */
const REFUSED_RETRY_MS = 60 * 60_000;
/** A grow that failed for another reason (out of hours, the server or network) waits this long before the next try. */
const FAILED_RETRY_MS = 5 * 60_000;
/** Minimum gap between automatic cache-cleanup passes while under disk pressure. */
const CACHE_CLEAR_COOLDOWN_MS = 30 * 60_000;
/** Permanent emergency reserve freed if `writeState` hits ENOSPC, so auto-grow never deadlocks on a full disk. */
const EMERGENCY_RESERVE_BYTES = 128 * 1024;

/** A lane setup's grow is waited on this long while this brain still runs (the restart a grow brings ends the wait sooner). */
const SETUP_GROW_WAIT_MS = 10 * 60_000;
const SETUP_GROW_POLL_MS = 5_000;
/** A setup's grow that lost the account's disk reservation to another computer's asks again after these waits (plus up to a second). */
const SETUP_GROW_RACE_RETRY_MS = [2_000, 6_000];
/** The filesystem reads this much bigger once a grow landed (a step is whole GB; the filesystem keeps a little of it). */
const GREW_MARGIN_BYTES = 512 * 1024 * 1024;
/** The chats a grow told are told again after the restart only this long after the ask (a later boot is another story). */
const AFTER_RESTART_NOTICE_MS = 30 * 60_000;

type DiskSpace = { freeBytes: number; totalBytes: number };

const gb = (bytes: number): string => `${Math.max(0, bytes / 1024 ** 3).toFixed(1)} GB`;
/** Bytes as GB with one decimal, for an answer's `freeGb`. */
const gbOneDecimal = (bytes: number): number => Math.round((bytes / 1024 ** 3) * 10) / 10;

/** One step's ask: started, refused by the server, held back because something runs, or no way to ask. */
type GrowStep =
  | { state: "growing"; toGb: number }
  /** The account's disk changed under the ask (another computer's grow won the reservation): ask again shortly. */
  | { state: "changed" }
  | { state: "refused"; reason: CloudDiskRefusalReason; wayOut: string; diskGb: number }
  | { state: "busy" }
  /** The note that a grow is under way couldn't be written (a full disk): no grow without it. */
  | { state: "unsaved" }
  | { state: "unavailable" };

function readDiskSpace(target: string): DiskSpace | null {
  try {
    const stats = fs.statfsSync(target);
    if (!(stats.blocks > 0)) return null;
    return { freeBytes: stats.bavail * stats.bsize, totalBytes: stats.blocks * stats.bsize };
  } catch {
    return null;
  }
}

/** The guard's state for this disk, by the same size-scaled lines the brain's guard uses. */
function pressureOf(space: DiskSpace): DiskPressureState {
  return classifyDiskPressure(
    { freeBytes: space.freeBytes, freeFraction: space.freeBytes / space.totalBytes },
    diskPressureThresholdsForSize(space.totalBytes),
  );
}

/** A 5xx that is a clear no: the server changed nothing and let its claim go (`providerMadeNothing` there, and its own `unavailable`). */
const CLEAR_NO_CODES: ReadonlySet<string> = new Set(["unavailable", "no_capacity", "capacity_unavailable"]);

/** A failed resize that may still have happened: no answer, or one that came after the provider was asked. Its restart may be coming. */
export const resizeAnswerLost = (error: CloudProviderError): boolean =>
  error.status === 0 || (error.status >= 500 && !CLEAR_NO_CODES.has(error.code));

export function createCloudDiskGrower(deps: {
  instanceId: string;
  client: () => Promise<CloudProvider | null>;
  /** The path whose filesystem is the computer's disk. */
  path: string;
  /** The brain's `$ADE_HOME`: `CloudDiskGrowState` goes to `cloudDiskGrowStatePath` there, for the guard's refusal. */
  adeHome: string;
  /** Optional safe package/build cache pruner run before asking for a restart-grow. */
  clearCaches?: () => Promise<{ freedGb: number }>;
  logger?: { info(event: string, data?: unknown): void; warn(event: string, data?: unknown): void };
  now?: () => number;
}) {
  const now = deps.now ?? (() => Date.now());
  const stateFile = cloudDiskGrowStatePath(deps.adeHome);
  const stateDir = path.dirname(stateFile);
  const emergencyReserveFile = path.join(stateDir, "disk-grow-reserve.bin");
  // No setup runs before the brain starts: clear stale setup reserves BEFORE
  // checking free space for the emergency reserve so recovered space funds it.
  try { fs.rmSync(path.join(stateDir, "setup-reserve"), { recursive: true, force: true }); } catch { /* nothing to free */ }
  // Keep a small emergency reserve on disk so `writeState` can always persist
  // the grow mark even if the disk hits 100% full (breaks the ENOSPC Catch-22).
  const ensureEmergencyReserve = (): void => {
    try {
      if (fs.statSync(emergencyReserveFile).size >= EMERGENCY_RESERVE_BYTES) return;
    } catch { /* not present yet */ }
    const space = readDiskSpace(deps.path);
    if (!space || space.freeBytes < 1024 * 1024) return;
    try {
      fs.mkdirSync(path.dirname(emergencyReserveFile), { recursive: true });
      fs.writeFileSync(emergencyReserveFile, Buffer.alloc(EMERGENCY_RESERVE_BYTES), { mode: 0o600 });
    } catch {
      try { fs.rmSync(emergencyReserveFile, { force: true }); } catch { /* ignore */ }
    }
  };
  const freeEmergencyReserve = (): boolean => {
    let freed = false;
    try {
      if (fs.existsSync(emergencyReserveFile)) {
        fs.rmSync(emergencyReserveFile, { force: true });
        freed = true;
      }
    } catch { /* ignore */ }
    return freed;
  };
  ensureEmergencyReserve();
  // A grow restarts the computer, so the last boot's grow or refusal is read
  // back from the state file it wrote: the cooldown and the refusal's wait
  // hold across that restart instead of growing again at the first check.
  const previous = readCloudDiskGrowState(stateFile, deps.instanceId);
  let refusedAt: number | null = previous?.state === "refused" ? previous.at : null;
  let grewAt: number | null = previous?.state === "growing" ? previous.at : null;
  let failedAt: number | null = null;
  let lastCacheClearAt: number | null = null;
  let cacheClearInFlight = false;
  let stateWritten = previous !== null;
  /** One grow at a time: a check that comes while one runs answers false. */
  let inFlight = false;
  /**
   * The exact reason shown on the card: undefined until this brain wrote or
   * read it. A notice an earlier boot wrote (before a grow, a resize or Clear
   * caches made room) is read once and cleared.
   */
  let shown: string | null | undefined = undefined;

  const setNotice = async (client: CloudProvider, reason: string | null): Promise<void> => {
    if (reason === shown) return;
    if (shown === undefined && reason === null) {
      const metadata = (await client.getInstance(deps.instanceId)).metadata;
      if (!metadata[CLOUD_DISK_FULL_METADATA] && !metadata[CLOUD_DISK_FULL_REASON_METADATA]) {
        shown = null;
        return;
      }
    }
    await patchCloudMetadata(client, deps.instanceId, {
      [CLOUD_DISK_FULL_METADATA]: reason ? cloudDiskFullLegacyReason(reason) : "",
      [CLOUD_DISK_FULL_REASON_METADATA]: reason ?? "",
    });
    shown = reason;
  };

  /** Writes (or clears) the state file whole; frees emergency reserve on ENOSPC and retries once. */
  const writeState = (state: CloudDiskGrowState | null): boolean => {
    const tmp = `${stateFile}.${process.pid}.tmp`;
    const attemptWrite = (): boolean => {
      if (!state) {
        if (stateWritten || fs.existsSync(stateFile)) fs.rmSync(stateFile, { force: true });
        stateWritten = false;
        return true;
      }
      fs.mkdirSync(path.dirname(stateFile), { recursive: true });
      fs.writeFileSync(tmp, `${JSON.stringify(state)}\n`, { mode: 0o600 });
      fs.renameSync(tmp, stateFile);
      stateWritten = true;
      return true;
    };
    try {
      return attemptWrite();
    } catch (error) {
      try { fs.rmSync(tmp, { force: true }); } catch { /* ignore */ }
      if (state && (error as NodeJS.ErrnoException | null)?.code === "ENOSPC" && freeEmergencyReserve()) {
        try {
          return attemptWrite();
        } catch (retryError) {
          try { fs.rmSync(tmp, { force: true }); } catch { /* ignore */ }
          deps.logger?.warn("cloud.disk_grow_state_write_failed", { error: retryError instanceof Error ? retryError.message : String(retryError), retriedAfterReserve: true });
          return false;
        }
      }
      deps.logger?.warn("cloud.disk_grow_state_write_failed", { error: error instanceof Error ? error.message : String(error) });
      return false;
    }
  };

  /** The disk as the grow sees it, or null when unreadable. */
  const measure = (): { space: DiskSpace; used: number; pressure: DiskPressureState } | null => {
    const space = readDiskSpace(deps.path);
    if (!space) return null;
    return { space, used: 1 - space.freeBytes / space.totalBytes, pressure: pressureOf(space) };
  };

  const newGrowCardId = (): string => `cloud-disk-grow:${deps.instanceId}:${now()}`;

  /** An active grow already written to disk-grow.json whose filesystem hasn't grown yet. */
  const activeGrowInCooldown = (disk: { space: DiskSpace }): (Extract<CloudDiskGrowState, { state: "growing" }> & { fromBytes: number }) | null => {
    const asked = readCloudDiskGrowState(stateFile, deps.instanceId);
    if (
      asked?.state === "growing"
      && asked.fromBytes != null
      && disk.space.totalBytes <= asked.fromBytes + GREW_MARGIN_BYTES
      && now() - asked.at < CLOUD_DISK_GROW_STARTED_COOLDOWN_MS
    ) {
      return asked as Extract<CloudDiskGrowState, { state: "growing" }> & { fromBytes: number };
    }
    return null;
  };

  /** Retries a grow step that lost a concurrent reservation race (`state === "changed"`). */
  const retryOnDiskRace = async <T extends { state: string }>(
    first: T,
    signal: AbortSignal,
    retry: () => Promise<T>,
  ): Promise<T> => {
    let step = first;
    for (const waitMs of SETUP_GROW_RACE_RETRY_MS) {
      if (step.state !== "changed" || signal.aborted) break;
      await new Promise((resolve) => setTimeout(resolve, waitMs + Math.floor(Math.random() * 1_000)).unref?.());
      step = await retry();
    }
    return step;
  };

  /** A refused grow, a started one, or a failed one still holds the next try back. */
  const holding = (): boolean =>
    (refusedAt != null && now() - refusedAt < REFUSED_RETRY_MS)
    || (grewAt != null && now() - grewAt < CLOUD_DISK_GROW_STARTED_COOLDOWN_MS)
    || (failedAt != null && now() - failedAt < FAILED_RETRY_MS);

  /**
   * Asks the server for one more step of disk, or for `ask.toGb`. A grow
   * restarts the computer, so `stillIdle` is asked right before. `ask.note`
   * goes into the state file with the grow (who asked, the chats to tell).
   */
  const growOneStep = async (
    stillIdle: () => boolean | Promise<boolean>,
    disk: { space: DiskSpace; pressure: DiskPressureState },
    signal?: AbortSignal,
    onAsking?: (toGb: number, fromGb: number, idleNote: string | null) => void | Promise<void>,
    ask: { toGb?: number; note?: { origin?: CloudDiskGrowOrigin; reason?: string; askedToGb?: number; chats?: CloudDiskGrowChat[]; cardId?: string } } = {},
  ): Promise<GrowStep> => {
    const client = await deps.client();
    if (!client) return { state: "unavailable" };
    const instance = await client.getInstance(deps.instanceId);
    if (!instance.resources) return { state: "unavailable" };
    const account = await client.getAccount().catch((error: unknown) => {
      deps.logger?.warn("cloud.disk_catalog_read_failed", { error: error instanceof Error ? error.message : String(error) });
      return null;
    });
    const catalog = cloudCatalogOf(account);
    // A grow restarts the computer, and work may have started during those reads.
    if (!(await stillIdle())) return { state: "busy" };
    // Cancelled while it read: nothing grows for a launch that's gone.
    if (signal?.aborted) return { state: "unavailable" };
    const { cpu, memory, disk: diskGb } = instance.resources;
    const toGb = ask.toGb ?? diskGb + catalog.diskStepGb;
    const idleNote = account ? idleDaysAfterGrowSentence(account.plan, diskGb, toGb) : null;
    // The note is what holds the cooldown and the pending grow across the restart: no grow without it.
    if (!writeState({ ...ask.note, ...(idleNote ? { idleNote } : {}), v: 1, state: "growing", toGb, at: now(), instanceId: deps.instanceId, fromBytes: disk.space.totalBytes, fromGb: diskGb })) {
      return { state: "unsaved" };
    }
    try {
      // Waited on (a few seconds at most): a chat's card is saved before the restart takes the computer down.
      const said = onAsking?.(toGb, diskGb, idleNote);
      if (said) await Promise.race([said, new Promise((resolve) => setTimeout(resolve, 5_000).unref?.())]);
    } catch (error) {
      // Only words on a card: never in the grow's way.
      deps.logger?.warn("cloud.disk_grow_card_failed", { error: error instanceof Error ? error.message : String(error) });
    }
    // The card's wait gave work and a cancel time to come: check both again before the restart.
    if (signal?.aborted || !(await stillIdle())) {
      writeState(null);
      return signal?.aborted ? { state: "unavailable" } : { state: "busy" };
    }
    try {
      await client.resizeInstance(deps.instanceId, { cpu, memory, disk: toGb }, { computerIdle: true, origin: "auto" });
    } catch (error) {
      // The server's "the disk changed while this ran" (409, no reason): room may be there, so it isn't a refusal.
      if (error instanceof CloudProviderError && error.code === "disk_limit" && error.status === 409 && !error.detail.reason) {
        writeState(null);
        deps.logger?.info("cloud.disk_grow_raced", { toGb });
        return { state: "changed" };
      }
      // No answer, or one that came after the provider may have resized (the network, a timeout,
      // a gateway, the server failing after the provider): the grow may have happened, and its
      // restart may be coming. Held as started, so nothing asks again for it inside the cooldown;
      // the state stays "growing" with the size it came from. That includes a 503 with no
      // code of ours (Cloudflare's transient answer when D1 fails after the provider resized).
      // A deliberate no (`CLEAR_NO_CODES`) is a refusal below.
      if (!(error instanceof CloudProviderError) || resizeAnswerLost(error)) {
        grewAt = now();
        deps.logger?.warn("cloud.disk_grow_answer_lost", { toGb, error: error instanceof Error ? error.message : String(error) });
        return { state: "growing", toGb };
      }
      if (error.code === "needs_paid_plan" || error.code === "disk_limit") {
        refusedAt = now();
        // The server names its reason (the size's maximum, `tier_limit`, or `unavailable`).
        // A reason this build doesn't know still reads as a refusal with a way out.
        const reason = (error.detail.reason ?? "tier_limit") as CloudDiskRefusalReason;
        const wayOut = cloudDiskGrowRefusedWayOut(null, reason) ?? "It can't grow right now.";
        writeState({ v: 1, state: "refused", reason, wayOut, at: now(), instanceId: deps.instanceId });
        // The card says "full" once the guard stops heavy work; the chat's refusal says it at once.
        if (isUrgentDiskPressure(disk.pressure)) {
          await setNotice(client, reason).catch((noticeError: unknown) => {
            deps.logger?.warn("cloud.disk_notice_set_failed", { error: noticeError instanceof Error ? noticeError.message : String(noticeError) });
          });
        }
        deps.logger?.info("cloud.disk_grow_refused", { code: error.code, reason });
        return { state: "refused", reason, wayOut, diskGb };
      }
      // Refused for another reason (out of hours, the computer busy): the caller holds the next try back a little.
      writeState(null);
      throw error;
    }
    grewAt = now();
    failedAt = null;
    deps.logger?.info("cloud.disk_grown", { instanceId: deps.instanceId, toGb, pressure: disk.pressure });
    // The restart is on its way; a notice left from before goes once it can.
    await setNotice(client, null).catch((error: unknown) => {
      deps.logger?.warn("cloud.disk_notice_clear_failed", { error: error instanceof Error ? error.message : String(error) });
    });
    return { state: "growing", toGb };
  };

  const pruneCachesNow = async (): Promise<boolean> => {
    if (!deps.clearCaches || cacheClearInFlight) return false;
    if (lastCacheClearAt != null && now() - lastCacheClearAt < CACHE_CLEAR_COOLDOWN_MS) return false;
    const before = measure();
    if (!before || (before.used < NEAR_FULL && before.pressure === "normal")) return false;
    cacheClearInFlight = true;
    lastCacheClearAt = now();
    try {
      const { freedGb } = await deps.clearCaches();
      ensureEmergencyReserve();
      const after = measure();
      deps.logger?.info("cloud.disk_caches_auto_cleared", {
        freedGb,
        beforeFreeMb: Math.round(before.space.freeBytes / 2 ** 20),
        afterFreeMb: after ? Math.round(after.space.freeBytes / 2 ** 20) : null,
        pressure: before.pressure,
      });
      return freedGb > 0;
    } catch (error) {
      deps.logger?.warn("cloud.disk_caches_auto_clear_failed", { error: error instanceof Error ? error.message : String(error) });
      return false;
    } finally {
      cacheClearInFlight = false;
    }
  };

  type AutoGrowNoticeOptions = {
    /** Active chats interrupted by an automatic grow; read only when a grow is actually starting. */
    activeChats?: () => Promise<CloudDiskGrowChat[]> | CloudDiskGrowChat[];
    /** Posted before the restart so the user sees a live progress card instead of a silent disconnect. */
    onGrowing?: (grow: { fromGb: number; toGb: number; idleNote: string | null; cardId: string; chats: CloudDiskGrowChat[]; reason: string }) => void | Promise<void>;
    /** Called if the grow failed/was refused after `onGrowing` posted a live card, to settle it in place. */
    onOutcome?: (outcome: {
      phase: "failed" | "limit";
      cardId: string;
      chats: CloudDiskGrowChat[];
      fromGb: number;
      toGb: number;
      reason: string;
      detail: string;
      limitReason?: CloudDiskRefusalReason;
    }) => void | Promise<void>;
  };

  const isSameGrowAsk = (askedAt: number): (() => boolean) => () => {
    const current = readCloudDiskGrowState(stateFile, deps.instanceId);
    return current?.state === "growing" && current.at === askedAt;
  };

  /** Settles an earlier live grow card left pending after a lost resize answer that never restarted the computer. */
  const settleUnfinishedPreviousCard = async (
    disk: { space: DiskSpace },
    notice: AutoGrowNoticeOptions | undefined,
    detail: string,
  ): Promise<void> => {
    if (!notice?.onOutcome) return;
    const prior = readCloudDiskGrowState(stateFile, deps.instanceId);
    if (prior?.state !== "growing" || !prior.cardId || !prior.chats?.length) return;
    if (prior.fromBytes != null && disk.space.totalBytes > prior.fromBytes + GREW_MARGIN_BYTES) return;
    const fallbackFromGb = prior.fromGb ?? Math.round(disk.space.totalBytes / 1024 ** 3);
    await Promise.resolve(notice.onOutcome({
      phase: "failed",
      cardId: prior.cardId,
      chats: prior.chats,
      fromGb: fallbackFromGb,
      toGb: prior.toGb,
      reason: prior.reason ?? "Running low on disk space",
      detail,
    })).catch((outcomeError: unknown) => {
      deps.logger?.warn("cloud.disk_grow_outcome_card_failed", { error: outcomeError instanceof Error ? outcomeError.message : String(outcomeError) });
    });
  };

  const grow = async (stillIdle: () => boolean | Promise<boolean>, notice?: AutoGrowNoticeOptions): Promise<boolean> => {
    let disk = measure();
    if (!disk) return false;
    if (disk.space.freeBytes >= 1024 * 1024) ensureEmergencyReserve();
    let nearFull = disk.used >= NEAR_FULL || disk.pressure !== "normal";
    if (nearFull && deps.clearCaches && await stillIdle()) {
      // Clear safe package/build caches first (no restart); if that restores
      // headroom, avoid a disruptive restart-grow altogether.
      const cleared = await pruneCachesNow();
      if (cleared) {
        disk = measure() ?? disk;
        nearFull = disk.used >= NEAR_FULL || disk.pressure !== "normal";
      }
    }
    if (!nearFull) {
      await settleUnfinishedPreviousCard(
        disk,
        notice,
        `${BRAND.NAME} didn't finish that disk grow, and space has since freed up.`,
      );
      if (shown !== null) {
        // Never in the way of the idle sleep that follows: tried again at the next idle point.
        try {
          const client = await deps.client();
          if (client) await setNotice(client, null);
        } catch (error) {
          deps.logger?.warn("cloud.disk_notice_clear_failed", { error: error instanceof Error ? error.message : String(error) });
        }
      }
      writeState(null);
      ensureEmergencyReserve();
      refusedAt = null;
      failedAt = null;
      return false;
    }
    if (holding()) return false;
    await settleUnfinishedPreviousCard(
      disk,
      notice,
      `The earlier disk grow didn't complete; ${BRAND.NAME} is trying again.`,
    );
    let chats: CloudDiskGrowChat[] = [];
    if (notice?.activeChats) {
      try {
        chats = (await notice.activeChats()) ?? [];
      } catch (error) {
        deps.logger?.warn("cloud.disk_grow_active_chats_read_failed", { error: error instanceof Error ? error.message : String(error) });
      }
    }
    const cardId = chats.length > 0 ? newGrowCardId() : undefined;
    const reason = "Running low on disk space";
    const posted: { card: { fromGb: number; toGb: number } | null } = { card: null };
    const settlePostedCard = async (outcome: { phase: "failed" | "limit"; detail: string; limitReason?: CloudDiskRefusalReason }): Promise<void> => {
      if (!cardId || !posted.card || !notice?.onOutcome) return;
      await Promise.resolve(notice.onOutcome({
        ...outcome,
        cardId,
        chats,
        fromGb: posted.card.fromGb,
        toGb: posted.card.toGb,
        reason,
      })).catch((outcomeError: unknown) => {
        deps.logger?.warn("cloud.disk_grow_outcome_card_failed", { error: outcomeError instanceof Error ? outcomeError.message : String(outcomeError) });
      });
    };
    const onAsking = cardId && notice?.onGrowing
      ? (toGb: number, fromGb: number, idleNote: string | null) => {
        posted.card = { fromGb, toGb };
        return notice.onGrowing!({ fromGb, toGb, idleNote, cardId, chats, reason });
      }
      : undefined;
    let step: GrowStep;
    try {
      step = await growOneStep(stillIdle, disk, undefined, onAsking, {
        note: {
          origin: "auto",
          ...(cardId ? { reason, chats, cardId } : {}),
        },
      });
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      await settlePostedCard({
        phase: "failed",
        detail: `${BRAND.NAME} couldn't grow this computer's disk right now (${message.replace(/[.\s]+$/, "")}).`,
      });
      throw error;
    }
    if (step.state === "unsaved") failedAt = now();
    if (step.state !== "growing") {
      await settlePostedCard(step.state === "refused"
        ? { phase: "limit", detail: step.wayOut, limitReason: step.reason }
        : { phase: "failed", detail: `${BRAND.NAME} didn't grow this computer's disk right now.` });
    }
    return step.state === "growing";
  };

  /** Resolves true once the filesystem reads bigger than `fromBytes`, false at the wait's end or on abort. */
  /** `stillAsked`: false once the grow waited on is gone (cancelled or refused before its resize), which ends the wait. */
  const waitForGrowth = (fromBytes: number, signal: AbortSignal, stillAsked?: () => boolean): Promise<boolean> => new Promise((resolve) => {
    const startedAt = now();
    let timer: ReturnType<typeof setTimeout> | null = null;
    const finish = (grew: boolean) => {
      if (timer) clearTimeout(timer);
      signal.removeEventListener("abort", onAbort);
      resolve(grew);
    };
    const onAbort = () => finish(false);
    const check = () => {
      const space = readDiskSpace(deps.path);
      if (space && space.totalBytes > fromBytes + GREW_MARGIN_BYTES) return finish(true);
      if (now() - startedAt >= SETUP_GROW_WAIT_MS || (stillAsked && !stillAsked())) return finish(false);
      timer = setTimeout(check, SETUP_GROW_POLL_MS);
      timer.unref?.();
    };
    if (signal.aborted) return resolve(false);
    signal.addEventListener("abort", onAbort, { once: true });
    check();
  });

  /** The last boot's grow, when it named chats to tell once the computer is back (read before anything rewrites the file). */
  const toldBeforeRestart = previous?.state === "growing" && previous.chats?.length && now() - previous.at < AFTER_RESTART_NOTICE_MS
    ? previous
    : null;

  const growingDetail = (toGb: number): string =>
    `The disk filled up during setup. ${BRAND.NAME} is growing it to ${toGb} GB: the computer restarts, usually for a few minutes, then setup runs again.`;

  const grower = {
    /**
     * At the idle point: grows the disk if it's near full. True when a grow
     * started; the computer restarts and the idle sleep waits for that.
     */
    async growIfNeeded(stillIdle: () => boolean | Promise<boolean>, notice?: AutoGrowNoticeOptions): Promise<boolean> {
      if (inFlight) return false;
      inFlight = true;
      try {
        return await grow(stillIdle, notice);
      } catch (error) {
        // Out of hours, the server or the network: not asked again every minute while the disk stays full.
        failedAt = now();
        throw error;
      } finally {
        inFlight = false;
      }
    },
    /**
     * A lane launch's setup filled the disk (`setupDisk().makeRoom`): one
     * more step now, whatever the near-full line says (a failed install can
     * leave the disk roomy again) and past an earlier refusal's wait (the
     * server is asked; it holds every rule). Only while nothing else runs:
     * the grow restarts the computer. A grow already asked for whose disk
     * hasn't grown yet is waited on, not asked again.
     */
    async makeRoomForSetup(args: { stillIdle: () => boolean | Promise<boolean>; signal: AbortSignal; onAsking?: (detail: string) => void }): Promise<ChatLaunchEnvironmentRoom | null> {
      const onAsking = args.onAsking ? (toGb: number) => args.onAsking!(growingDetail(toGb)) : undefined;
      if (args.signal.aborted) return null;
      const disk = measure();
      if (!disk) return null;
      const asked = activeGrowInCooldown(disk);
      if (asked) {
        return {
          state: "growing",
          detail: growingDetail(asked.toGb),
          ready: waitForGrowth(asked.fromBytes, args.signal, isSameGrowAsk(asked.at)),
        };
      }
      if (inFlight) return { state: "refused", error: `Setup filled this computer's disk while ${BRAND.NAME} was already growing it. Retry in a minute or two.` };
      inFlight = true;
      try {
        const step = await retryOnDiskRace(
          await growOneStep(args.stillIdle, disk, args.signal, onAsking),
          args.signal,
          () => growOneStep(args.stillIdle, disk, args.signal, onAsking),
        );
        switch (step.state) {
          case "growing":
            return { state: "growing", detail: growingDetail(step.toGb), ready: waitForGrowth(disk.space.totalBytes, args.signal) };
          case "refused":
            return { state: "refused", error: `Setup filled this computer's ${step.diskGb} GB disk, and it can't grow: ${step.wayOut} Then retry.` };
          case "busy":
            return { state: "refused", error: `Setup filled this computer's disk, and ${BRAND.NAME} can't grow it while something else runs there (a grow restarts the computer). Retry once that's done.` };
          case "changed":
            return { state: "refused", error: `Setup filled this computer's disk, and your computers' disk kept changing while ${BRAND.NAME} grew it. Retry in a moment.` };
          case "unsaved":
            return { state: "refused", error: LANE_SETUP_NO_ROOM_TO_SAVE_ERROR };
          case "unavailable":
            return null;
        }
      } catch (error) {
        failedAt = now();
        const message = error instanceof Error ? error.message : String(error);
        deps.logger?.warn("cloud.disk_grow_for_setup_failed", { error: message });
        return { state: "refused", error: `Setup filled this computer's disk, and ${BRAND.NAME} couldn't grow it right now (${message.replace(/[.\s]+$/, "")}). Retry to try again.` };
      } finally {
        inFlight = false;
      }
    },
    /**
     * Room asked for by an agent (`cloud.grow_disk`) or the Android
     * emulator's first start: grows to the smallest step that frees
     * `needFreeBytes` (or to `toGb`). Up to the size's own disk maximum it
     * grows with nothing to ask; past it, it answers `limit` (`tier_limit`).
     * A running chat turn
     * doesn't hold it back (ADE continues it after the restart); what
     * `stillIdle` says would be cut does. Once asked for, it waits for the
     * restart, which ends this brain: the asking turn is cut there and
     * continued after it.
     */
    async growToFit(ask: CloudDiskGrowAsk & {
      stillIdle: () => boolean | Promise<boolean>;
      /** Once the grow is asked for, before the restart: the chat's card goes up under `cardId`. */
      /** `idleNote`: how much sooner the idle cleanup comes with the bigger disk, when it does. */
      onGrowing?: (grow: { fromGb: number; toGb: number; idleNote: string | null; cardId: string }) => void | Promise<void>;
    }): Promise<CloudDiskGrowAnswer> {
      const signal = ask.signal ?? new AbortController().signal;
      const disk = measure();
      if (!disk) return { state: "unavailable", message: `${BRAND.NAME} couldn't read this computer's disk, so it didn't grow it.` };
      const totalGb = Math.round(disk.space.totalBytes / 1024 ** 3);
      if (ask.needFreeBytes != null && disk.space.freeBytes >= ask.needFreeBytes) {
        return { state: "fits", diskGb: totalGb, freeGb: gbOneDecimal(disk.space.freeBytes), message: `This computer's disk already has ${gb(disk.space.freeBytes)} free, so nothing grew.` };
      }
      /** Once a grow is asked for: waits for the bigger disk (the restart ends this brain first, as a rule). */
      const awaitGrowth = async (fromBytes: number, fromGb: number, toGb: number, already: boolean, stillAsked?: () => boolean): Promise<CloudDiskGrowAnswer> => {
        const grew = await waitForGrowth(fromBytes, signal, stillAsked);
        const after = readDiskSpace(deps.path);
        // Grown, yet less free than this ask needs (other work wrote meanwhile), or this ask's own `--disk` stopped at
        // the size's last whole step (`cloudDiskGrowFit`; an earlier grow waited on may be someone else's smaller one).
        let short = "";
        if (after && ask.needFreeBytes != null && after.freeBytes < ask.needFreeBytes) {
          short = ` That's less than the ${gb(ask.needFreeBytes)} asked for: free some space, or ask again.`;
        } else if (!already && ask.toGb != null && toGb < ask.toGb) {
          short = ` ${toGb} GB is the most this size's disk grows to (it grows in whole steps), not the ${ask.toGb} GB asked for.`;
        }
        return grew && after
          ? { state: "grown", fromGb, toGb, message: `This computer's disk grew to ${toGb} GB; ${gb(after.freeBytes)} is free now.${short}` }
          : { state: "growing", fromGb, toGb, message: `${BRAND.NAME} ${already ? "already " : ""}asked to grow this disk to ${toGb} GB, and the computer hasn't restarted yet. Try again in a few minutes.` };
      };
      // A grow already asked for whose disk hasn't grown yet: wait for it, never ask twice.
      const asked = activeGrowInCooldown(disk);
      if (asked) {
        const sameAsk = isSameGrowAsk(asked.at);
        const earlier = await awaitGrowth(asked.fromBytes, asked.fromGb ?? totalGb, asked.toGb, true, sameAsk);
        // The grow waited on was cancelled or refused before it resized: this ask goes on by itself.
        if (earlier.state !== "grown") return sameAsk() ? earlier : await grower.growToFit(ask);
        // That grow was someone else's size: when this caller needs more, ask again from the new disk.
        const after = measure();
        const met = !after
          || ((ask.needFreeBytes == null || after.space.freeBytes >= ask.needFreeBytes) && (ask.toGb == null || asked.toGb >= ask.toGb));
        return met ? earlier : await grower.growToFit(ask);
      }
      if (inFlight) return { state: "unavailable", message: `${BRAND.NAME} is already growing this computer's disk. Try again in a minute or two.` };
      inFlight = true;
      try {
        const client = await deps.client();
        if (!client) return { state: "unavailable", message: `This computer can't reach ${BRAND.CLOUD_NAME} right now, so it didn't grow the disk.` };
        const instance = await client.getInstance(deps.instanceId);
        if (!instance.resources) return { state: "unavailable", message: `${BRAND.CLOUD_NAME} didn't say how big this computer's disk is, so ${BRAND.NAME} didn't grow it.` };
        const fromGb = instance.resources.disk;
        if (ask.toGb != null && ask.toGb <= fromGb) {
          return { state: "fits", diskGb: fromGb, freeGb: gbOneDecimal(disk.space.freeBytes), message: `This computer's disk is already ${fromGb} GB, so nothing grew.` };
        }
        const computer = { type: instance.type, cpu: instance.resources.cpu, memoryGb: instance.resources.memory, diskGb: fromGb };
        /** What to grow for, from a fresh reading of the free space: other work writes while a grow waits. */
        const want = (): { toGb: number } | { shortMb: number } => {
          if (ask.toGb != null) return { toGb: ask.toGb };
          const free = (measure() ?? disk).space.freeBytes;
          return { shortMb: Math.max(1, Math.ceil(((ask.needFreeBytes ?? 0) - free) / 2 ** 20)) };
        };
        const readAccount = (): Promise<CloudAccountState | null> => client.getAccount().catch((error: unknown) => {
          deps.logger?.warn("cloud.disk_catalog_read_failed", { error: error instanceof Error ? error.message : String(error) });
          return null;
        });
        const limitAnswer = (toGb: number, reason: CloudDiskRefusalReason, message: string): CloudDiskGrowAnswer => {
          deps.logger?.info("cloud.disk_grow_to_fit_limit", { origin: ask.origin, reason, fromGb, toGb });
          return { state: "limit", fromGb, toGb, reason, message };
        };
        /** The size to grow to, on a fresh read of the account and the free space; an answer when it can't grow. */
        const fitNow = async (): Promise<CloudDiskGrowAnswer | number> => {
          const fit = cloudDiskGrowFit(computer, await readAccount(), want());
          return fit.kind === "limit" ? limitAnswer(fit.toGb, fit.reason, fit.sentence) : fit.toGb;
        };
        const first = await fitNow();
        if (typeof first !== "number") return first;
        let toGb = first;
        const cardId = newGrowCardId();
        const noteFor = (targetGb: number) => ({
          origin: ask.origin,
          reason: ask.reason.slice(0, 200),
          ...(ask.toGb != null && targetGb < ask.toGb ? { askedToGb: ask.toGb } : {}),
          ...(ask.chat ? { chats: [ask.chat], cardId } : {}),
        });
        const onAsking = (askedGb: number, _fromGb: number, idleNote: string | null) => ask.onGrowing?.({ fromGb, toGb: askedGb, idleNote, cardId });
        if (signal.aborted) return { state: "unavailable", message: "Cancelled before the disk grew." };
        const raceLimit: { answer: CloudDiskGrowAnswer | null } = { answer: null };
        const step = await retryOnDiskRace(
          await growOneStep(ask.stillIdle, disk, signal, onAsking, { toGb, note: noteFor(toGb) }),
          signal,
          async () => {
            const again = await fitNow();
            if (typeof again !== "number") {
              raceLimit.answer = again;
              return { state: "unavailable" as const };
            }
            toGb = again;
            return await growOneStep(ask.stillIdle, disk, signal, onAsking, { toGb, note: noteFor(toGb) });
          },
        );
        if (raceLimit.answer) return raceLimit.answer;
        deps.logger?.info("cloud.disk_grow_to_fit", { origin: ask.origin, step: step.state, fromGb, toGb });
        switch (step.state) {
          case "growing":
            return await awaitGrowth(disk.space.totalBytes, fromGb, step.toGb, false);
          case "refused":
            return limitAnswer(toGb, step.reason, `This computer's disk can't grow to ${toGb} GB: ${step.wayOut}`);
          case "busy":
            return { state: "busy", message: `Something the restart would cut runs on this computer (a command in a terminal, a lane's setup, a copy or a move, or a chat waiting on a person's answer). The grow restarts the computer, so ${BRAND.NAME} didn't grow it. Try again once that's done.` };
          case "changed":
            return { state: "unavailable", message: `Your computers' disk kept changing while ${BRAND.NAME} grew this one. Try again in a moment.` };
          case "unsaved":
            return { state: "unavailable", message: `This computer's disk is too full for ${BRAND.NAME} to note the grow before the restart. Free a little space (or Clear caches in Settings › ${BRAND.CLOUD_NAME}), then try again.` };
          case "unavailable":
            return { state: "unavailable", message: `This computer can't reach ${BRAND.CLOUD_NAME} right now, so it didn't grow the disk.` };
        }
      } catch (error) {
        failedAt = now();
        const message = error instanceof Error ? error.message : String(error);
        deps.logger?.warn("cloud.disk_grow_to_fit_failed", { origin: ask.origin, error: message });
        return { state: "unavailable", message: `${BRAND.NAME} couldn't grow this computer's disk right now (${message.replace(/[.\s]+$/, "")}). Try again in a minute.` };
      } finally {
        inFlight = false;
      }
    },
    /**
     * A grow another path asks for (the lane's size-change job, from the
     * Android pane's Grow the disk): the same note as this grower's own, so
     * the restart reads as a disk grow and continues the turns it cuts.
     */
    noteOutsideGrow(toGb: number, jobId: string | null): boolean {
      const disk = measure();
      if (!disk) return false;
      return writeState({ v: 1, state: "growing", origin: "person", toGb: Math.ceil(toGb), at: now(), instanceId: deps.instanceId, fromBytes: disk.space.totalBytes, ...(jobId ? { jobId } : {}) });
    },
    /**
     * The chats the last boot's grow told before its restart, and what to
     * tell them now that the computer is back: the disk it has now. Null when
     * there's nothing to tell. `noticesSent` clears them from the state file.
     */
    afterRestart(): {
      chats: CloudDiskGrowChat[];
      grew: boolean | null;
      cardId: string | null;
      fromGb: number | null;
      toGb: number;
      askedToGb: number | null;
      reason: string | null;
      freeGb: number | null;
      idleNote: string | null;
    } | null {
      if (!toldBeforeRestart || toldBeforeRestart.state !== "growing") return null;
      const chats = (toldBeforeRestart.chats ?? []).filter((chat) => typeof chat?.chatSessionId === "string" && chat.chatSessionId.trim());
      if (!chats.length) return null;
      const space = readDiskSpace(deps.path);
      const grew = space && toldBeforeRestart.fromBytes != null ? space.totalBytes > toldBeforeRestart.fromBytes + GREW_MARGIN_BYTES : null;
      return {
        chats,
        grew,
        cardId: toldBeforeRestart.cardId ?? null,
        fromGb: toldBeforeRestart.fromGb ?? null,
        toGb: toldBeforeRestart.toGb,
        askedToGb: toldBeforeRestart.askedToGb ?? null,
        reason: toldBeforeRestart.reason ?? null,
        freeGb: space ? gbOneDecimal(space.freeBytes) : null,
        idleNote: toldBeforeRestart.idleNote ?? null,
      };
    },
    /** Records after-restart notice delivery, retaining any undelivered recipients for a later boot. */
    noticesSent(remainingChats?: readonly CloudDiskGrowChat[]): void {
      const current = readCloudDiskGrowState(stateFile, deps.instanceId);
      if (current?.state !== "growing" || !toldBeforeRestart || current.at !== toldBeforeRestart.at) return;
      if (remainingChats && remainingChats.length > 0) {
        writeState({ ...current, chats: [...remainingChats] });
        return;
      }
      const { chats: _told, cardId: _card, idleNote: _idle, ...rest } = current;
      writeState(rest);
    },
    /**
     * How urgently the disk needs a grow (a local `statfs`, no server call):
     * - `"exhausted"`: at/below the guard's stop line (<= 5% free) — grow now even if an auto-resumable chat turn runs.
     * - `"critical"`: near the stop line (<= 10% free) — grow as soon as quiet without waiting for the 3-min idle point.
     * - `"none"`: normal, warning only, or holding in cooldown.
     */
    growUrgency(): "none" | "critical" | "exhausted" {
      if (inFlight || holding()) return "none";
      const disk = measure();
      if (!disk) return "none";
      if (disk.pressure === "exhausted") return "exhausted";
      return isUrgentDiskPressure(disk.pressure) ? "critical" : "none";
    },
    /**
     * Clears safe package/build caches proactively when disk crosses warning/near-full
     * pressure without restarting the computer. No-op during cooldown or when roomy.
     */
    async pruneCachesIfNeeded(): Promise<boolean> {
      if (inFlight) return false;
      return await pruneCachesNow();
    },
    /**
     * The lane launches' side of a setup that fills the disk
     * (`ChatLaunchEnvironmentDisk`, implemented in `cloudSetupDisk.ts`).
     */
    setupDisk(stillIdle: () => boolean | Promise<boolean>): ChatLaunchEnvironmentDisk {
      return setupDiskFor(stillIdle);
    },
  };
  const setupDiskFor = createCloudSetupDiskTracker({
    stateDir: path.dirname(stateFile),
    readDiskSpace: () => readDiskSpace(deps.path),
    pressureOf,
    makeRoomForSetup: (args) => grower.makeRoomForSetup(args),
    logger: deps.logger,
    now,
  });
  return grower;
}
