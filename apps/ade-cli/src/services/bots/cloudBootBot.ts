/**
 * DAEX Scouts (`bot` in code): a DAEX Cloud computer made for one scout
 * (`kind: "bot"` launch, `CLOUD_BOT_HOME_ENV`).
 *
 * Once per scout per computer, as soon as the account's registry has the
 * scout (it may arrive a moment after the brain starts; heard from the
 * registry's own change signal, no timer):
 *
 * 1. The scout's home row names this computer (`bots.home.<id>`: its
 *    instance id, device id and machine key). The launch wrote a pending
 *    cloud row with none of them; asks waiting on other machines go out once
 *    they read this one.
 * 2. The bots scope hosts the scout (its services and its one chat).
 * 3. Its account copy is adopted: memory, routines and the chat's tail from
 *    the copy its last home wrote, so a relaunched computer carries on.
 *
 * A marker file keeps a restart from moving the home back after the person
 * moved the scout elsewhere; if the scout later returns to pending DAEX Cloud,
 * this computer re-claims and re-adopts it.
 *
 * A computer DAEX Cloud moved the scout to (`cloudScoutHandoff.ts`) was not
 * launched with its id: its marker, written by the handoff, names the scout
 * from then on (`ownCloudScoutId`).
 */
import fs from "node:fs";
import path from "node:path";
import { CLOUD_BOT_HOME_ENV } from "../../../../account-directory/src/cloud/contract";
import { BRAND } from "../../../../desktop/src/shared/brand";
import { cloudSizeFieldsOf } from "../../../../desktop/src/shared/cloudTiers";
import type { CloudApiClient } from "../../../../desktop/src/shared/cloudApiClient";
import type { CtoAdoptFromHomeHint } from "../../../../desktop/src/shared/ctoAccountCopy";
import { writeFileAtomic } from "../../../../desktop/src/main/services/state/durableFile";
import { isBotId, type BotHome, type BotId, type BotSummary } from "../../../../desktop/src/shared/types/bots";
import type { BotRegistryStore } from "./botRegistryStore";
import type { BotsScope } from "./botScope";

type Logger = {
  info: (event: string, meta?: Record<string, unknown>) => void;
  warn: (event: string, meta?: Record<string, unknown>) => void;
};

const errorText = (error: unknown): string => (error instanceof Error ? error.message : String(error));
const DEFAULT_READY_TIMEOUT_MS = 20_000;

/** The scout this cloud computer was made for, or null. */
export function cloudBotHomeId(env: NodeJS.ProcessEnv = process.env): BotId | null {
  const value = env[CLOUD_BOT_HOME_ENV]?.trim() ?? "";
  return isBotId(value) ? value : null;
}

/**
 * The scout this computer is for: the one it was launched with, else the one a
 * move brought (its marker here names this computer). Null for none.
 */
export function ownCloudScoutId(args: { stateDir: string; cloudInstanceId: string; logger: Logger; env?: NodeJS.ProcessEnv }): BotId | null {
  const launched = cloudBotHomeId(args.env);
  if (launched) return launched;
  let names: string[] = [];
  try {
    names = fs.readdirSync(args.stateDir);
  } catch {
    // No scout was ever here.
  }
  for (const name of names) {
    const botId = /^cloud-home-(.+)\.json$/.exec(name)?.[1] ?? "";
    if (isBotId(botId) && claimedInstanceId(claimMarkerPath(args.stateDir, botId), botId, args.logger) === args.cloudInstanceId) return botId;
  }
  return null;
}

/** Writes that this computer took its scout in (`cloudBotHomeClaimed`). */
export function writeCloudBotHomeMarker(args: { stateDir: string; botId: BotId; cloudInstanceId: string; skipped?: "moved_away" }): void {
  fs.mkdirSync(args.stateDir, { recursive: true, mode: 0o700 });
  writeFileAtomic(
    claimMarkerPath(args.stateDir, args.botId),
    JSON.stringify({ botId: args.botId, instanceId: args.cloudInstanceId, ...(args.skipped ? { skipped: args.skipped } : {}), at: new Date().toISOString() }),
    { mode: 0o600 },
  );
}

const hasValidClaimMarker = (markerPath: string, expectedBotId: BotId, logger: Logger): boolean =>
  claimedInstanceId(markerPath, expectedBotId, logger) !== null;

/** The computer a claim marker names, or null with no readable marker of this scout. */
function claimedInstanceId(markerPath: string, expectedBotId: BotId, logger: Logger): string | null {
  try {
    const raw = JSON.parse(fs.readFileSync(markerPath, "utf8")) as unknown;
    if (!raw || typeof raw !== "object" || Array.isArray(raw)) return null;
    const record = raw as { botId?: unknown; instanceId?: unknown };
    return record.botId === expectedBotId && typeof record.instanceId === "string" ? record.instanceId.trim() || null : null;
  } catch (error) {
    if ((error as NodeJS.ErrnoException)?.code !== "ENOENT") {
      logger.warn("bots.cloud_home_marker_read_failed", { botId: expectedBotId, error: errorText(error) });
    }
    return null;
  }
}

const claimMarkerPath = (stateDir: string, botId: BotId): string => path.join(stateDir, `cloud-home-${botId}.json`);

/** Did this computer take its scout in before? With no home since, the scout does not come back by itself. */
export function cloudBotHomeClaimed(stateDir: string, botId: BotId, logger: Logger): boolean {
  return hasValidClaimMarker(claimMarkerPath(stateDir, botId), botId, logger);
}

export function startCloudBotHome(deps: {
  botId: BotId;
  registry: BotRegistryStore;
  botsScope: Pick<BotsScope, "hostScout" | "expectMoveIn">;
  cloudInstanceId: string;
  localDeviceId: () => string | null;
  localMachineKey: () => string | null;
  /** Checks whether another cloud computer named by `bots.home` still exists. */
  cloudApi?: () => Promise<Pick<CloudApiClient, "listComputers"> | null>;
  /** Waits on first boot for the machine key and first sync route before claiming `bots.home`. */
  waitReady?: () => Promise<void>;
  /** Bound for `waitReady` so a degraded directory never blocks hosting. */
  readyTimeoutMs?: number;
  /** The scout's chat is ready here: messages that waited for it go now. */
  onHosted?: () => void;
  /** `<ADE home>/bots`: the marker lives here. */
  stateDir: string;
  logger: Logger;
  now?: () => Date;
}): () => void {
  const { botId, registry, logger } = deps;
  const marker = claimMarkerPath(deps.stateDir, botId);
  let claimedBefore = hasValidClaimMarker(marker, botId, logger);
  let deleted = false;
  let running = false;
  let disposed = false;
  let stop: (() => void) | null = null;
  let retryTimer: ReturnType<typeof setTimeout> | null = null;
  let readyTimer: ReturnType<typeof setTimeout> | null = null;
  let retryCount = 0;
  let rerunPending = false;
  const MAX_BOOT_RETRIES = 30;
  const readyTimeoutMs = deps.readyTimeoutMs ?? DEFAULT_READY_TIMEOUT_MS;

  const stopRetry = (): void => {
    if (retryTimer) {
      clearTimeout(retryTimer);
      retryTimer = null;
    }
  };

  const stopReadyTimer = (): void => {
    if (readyTimer) {
      clearTimeout(readyTimer);
      readyTimer = null;
    }
  };

  const scheduleRetry = (): void => {
    if (deleted || disposed || retryTimer || retryCount >= MAX_BOOT_RETRIES) return;
    retryCount += 1;
    // Fast initial pull on a brand-new cloud VM (1s, then 2s) so we claim the
    // scout immediately instead of waiting for the 30s periodic settings sync.
    const delayMs = retryCount === 1 ? 1_000 : 2_000;
    retryTimer = setTimeout(() => {
      retryTimer = null;
      if (deleted || disposed) return;
      void (typeof registry.synced === "function" ? registry.synced().catch(() => false) : Promise.resolve(false))
        .finally(() => void attempt());
    }, delayMs);
    retryTimer.unref?.();
  };

  const homeIsThis = (home: BotHome | null): boolean =>
    home?.kind === "cloud"
    && home.instanceId === deps.cloudInstanceId
    && home.deviceId === deps.localDeviceId()
    && home.machineKey === deps.localMachineKey();

  const waitForReady = async (): Promise<void> => {
    if (!deps.waitReady) return;
    let timedOut = false;
    try {
      await Promise.race([
        deps.waitReady().catch((error: unknown) => {
          logger.warn("bots.cloud_home_ready_failed", { botId, error: errorText(error) });
        }),
        new Promise<void>((resolve) => {
          readyTimer = setTimeout(() => {
            readyTimer = null;
            timedOut = true;
            resolve();
          }, readyTimeoutMs);
          readyTimer.unref?.();
        }),
      ]);
    } finally {
      stopReadyTimer();
    }
    if (timedOut && !disposed) {
      logger.warn("bots.cloud_home_ready_timed_out", { botId, timeoutMs: readyTimeoutMs });
    }
  };

  const otherCloudComputerState = async (otherInstanceId: string): Promise<"gone" | "exists" | "unknown"> => {
    if (!deps.cloudApi) return "unknown";
    const api = await deps.cloudApi().catch((error: unknown) => {
      logger.warn("bots.cloud_home_computers_read_failed", { botId, error: errorText(error) });
      return null;
    });
    if (!api) return "unknown";
    try {
      const computers = await api.listComputers();
      return computers.some((computer) => computer.id === otherInstanceId && computer.status !== "deleted")
        ? "exists"
        : "gone";
    } catch (error) {
      logger.warn("bots.cloud_home_computers_read_failed", { botId, error: errorText(error) });
      return "unknown";
    }
  };

  const writeMovedMarkerIfFirst = (homeKind: string | null): void => {
    if (claimedBefore) return;
    writeCloudBotHomeMarker({ stateDir: deps.stateDir, botId, cloudInstanceId: deps.cloudInstanceId, skipped: "moved_away" });
    claimedBefore = true;
    stopRetry();
    logger.info("bots.cloud_home_skipped_moved", { botId, currentHomeKind: homeKind });
  };

  const resolveOtherCloudHome = async (home: BotHome | null): Promise<"proceed" | "stop"> => {
    if (home?.kind !== "cloud" || home.instanceId == null || home.instanceId === deps.cloudInstanceId) return "proceed";
    const state = await otherCloudComputerState(home.instanceId);
    if (disposed || registry.isDeleted(botId)) return "stop";
    if (state === "unknown") {
      // A failed read is never treated as gone; retry instead of stealing or skipping permanently.
      scheduleRetry();
      return "stop";
    }
    if (state === "exists") {
      writeMovedMarkerIfFirst(home.kind);
      return "stop";
    }
    return "proceed";
  };

  const fromHomeHintOf = (bot: BotSummary, deviceId: string): CtoAdoptFromHomeHint | null => {
    const prevHome = bot.home;
    const prevStatus = bot.status;
    if (prevHome?.kind === "cloud" && prevHome.instanceId && prevHome.instanceId !== deps.cloudInstanceId) {
      return {
        cloudInstanceId: prevHome.instanceId,
        deviceId: prevHome.deviceId ?? (prevStatus?.homeDeviceId && prevStatus.homeDeviceId !== deviceId ? prevStatus.homeDeviceId : null),
        machineKey: prevHome.machineKey ?? null,
        sessionId: prevStatus?.sessionId ?? null,
      };
    }
    if (prevStatus?.homeDeviceId && prevStatus.homeDeviceId !== deviceId) {
      return {
        deviceId: prevStatus.homeDeviceId,
        sessionId: prevStatus.sessionId ?? null,
      };
    }
    return null;
  };

  const attempt = async (): Promise<void> => {
    if (deleted || disposed) return;
    if (running) {
      rerunPending = true;
      return;
    }
    if (!registry.available()) return;
    if (registry.isDeleted(botId)) {
      deleted = true;
      stopRetry();
      stop?.();
      stop = null;
      logger.info("bots.cloud_home_deleted", { botId });
      return;
    }
    const bot = registry.get(botId);
    const deviceId = deps.localDeviceId();
    const machineKey = deps.localMachineKey();
    // Not synced yet, or this computer has no ids yet: trigger a fast sync and retry on first boot.
    if (!bot || !deviceId || !machineKey) {
      if (!claimedBefore) scheduleRetry();
      return;
    }
    if (homeIsThis(bot.home) && claimedBefore) {
      stopRetry();
      return;
    }
    // Never take a person's own computer home.
    if (bot.home?.kind === "machine") {
      writeMovedMarkerIfFirst(bot.home.kind);
      return;
    }
    if (!bot.home && claimedBefore) return;

    running = true;
    try {
      const isReclaim = claimedBefore;
      if ((await resolveOtherCloudHome(bot.home)) === "stop") return;

      if (isReclaim) retryCount = 0;
      const fromHome = fromHomeHintOf(bot, deviceId);

      // On first boot only, wait (bounded) for machine-key recording and the
      // first sync route so clients do not fail pairing on arrival.
      if (!isReclaim && !homeIsThis(bot.home)) {
        await waitForReady();
        if (disposed || registry.isDeleted(botId)) return;
        const latest = registry.get(botId);
        if (!latest || latest.home?.kind === "machine") {
          if (latest?.home?.kind === "machine") writeMovedMarkerIfFirst(latest.home.kind);
          return;
        }
        if ((await resolveOtherCloudHome(latest.home)) === "stop") return;
      }

      const currentBot = registry.get(botId) ?? bot;
      const claimedHome: BotHome = currentBot.home && homeIsThis(currentBot.home)
        ? currentBot.home
        : {
            kind: "cloud",
            instanceId: deps.cloudInstanceId,
            deviceId,
            machineKey,
            name: BRAND.CLOUD_NAME,
            ...(currentBot.home?.kind === "cloud" ? cloudSizeFieldsOf(currentBot.home) : {}),
            chosenAt: (deps.now?.() ?? new Date()).toISOString(),
          };
      const adoptArgs = {
        home: claimedHome,
        ...(fromHome ? { fromHome } : {}),
      };
      if (!homeIsThis(currentBot.home)) {
        deps.botsScope.expectMoveIn(botId, adoptArgs);
        // Recovery of a Cloud home whose previous instance is gone is a
        // transfer, not a new model choice. Its next turn still checks auth.
        await registry.write([{ part: "home", botId, value: claimedHome }], null, { cloudTransfer: currentBot.home?.kind === "cloud" });
      }
      const { set } = await deps.botsScope.hostScout(botId, adoptArgs);
      let adoptFailed = false;
      const adopted = await set.accountCopy?.adopt(adoptArgs).catch((error: unknown) => {
        adoptFailed = true;
        logger.warn("bots.cloud_home_adopt_failed", { botId, error: errorText(error) });
        return null;
      });
      if (!adoptFailed) {
        writeCloudBotHomeMarker({ stateDir: deps.stateDir, botId, cloudInstanceId: deps.cloudInstanceId });
        claimedBefore = true;
        stopRetry();
      } else {
        scheduleRetry();
      }
      deps.onHosted?.();
      logger.info("bots.cloud_home_adopted", { botId, restored: adopted?.restored ?? false, adoptFailed, reclaim: isReclaim });
    } catch (error) {
      logger.warn("bots.cloud_home_failed", { botId, error: errorText(error) });
      scheduleRetry();
    } finally {
      running = false;
      if (rerunPending && !deleted && !disposed) {
        rerunPending = false;
        void attempt();
      }
    }
  };

  stop = registry.onChange(() => void attempt());
  void attempt();
  if (!claimedBefore && typeof registry.synced === "function") {
    void registry.synced().catch(() => false).finally(() => void attempt());
  }
  return () => {
    disposed = true;
    stopRetry();
    stopReadyTimer();
    stop?.();
    stop = null;
  };
}
