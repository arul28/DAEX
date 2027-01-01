import { useCallback, useEffect, useMemo, useState } from "react";
import { cloudCatalogOf } from "../../../shared/adeCloud";
import { BRAND } from "../../../shared/brand";
import { cloudEventWakeOutOfCredits } from "../../../shared/cloudLaneLaunch";
import { cloudAllSizes, cloudTierOfMachine } from "../../../shared/cloudTiers";
import { THIS_MACHINE_ID, THIS_MACHINE_NAME } from "../../../shared/machineIdentity";
import { sameMachineKey } from "../../../shared/machineAddress";
import { isRemoteMachineAwayError } from "../../../shared/runtimeErrors";
import type { RemoteRuntimeConnectionStatus } from "../../../shared/types";
import type { AdeAccountMachine } from "../../../shared/types/account";
import type { BotHome, BotMachineTarget, BotSummary } from "../../../shared/types/bots";
import { isDegradedSyncSnapshot, peekLocalSyncStatus, readLocalSyncStatus } from "../../lib/localSyncStatusReader";
import { connectMachine } from "../../lib/machineConnect";
import {
  cloudLaneIndexFresh,
  isForgottenAdeCloudComputer,
  useAdeCloudFactsForMachine,
  useAdeCloudLaneComputers,
} from "../../state/adeCloudLaneIndex";
import { adeCloudDoBlock, useAdeCloudAccess } from "../../state/cloudAccess";
import { useCloudAccount } from "../../state/cloudAccountStore";
import { connectionOnline } from "../../state/laneMachineRouting";
import { useRemoteConnectionSnapshot } from "../../state/projectMachines";
import { scoutCloudSizeOf } from "./ScoutCloudSize";

/**
 * Where a scout lives, as a screen needs it, and the one place a scout's
 * `BotMachineTarget` is built (CLAUDE.md, "Built for remote machines": every
 * call for a scout goes to its home, never the project tab's machine).
 *
 * - `this`: this computer. Calls go to `THIS_MACHINE_ID`.
 * - `machine`: another of the person's computers, by its sync device id,
 *   addressed through the saved connection whose paired host is that device.
 *   Not connected: `offline` (the only home that may ever say so).
 * - `cloud`: its own DAEX Cloud computer. Never offline or asleep on screen.
 *   Connected: live calls. Resting (or not made yet): `resting`, and the page
 *   reads the account's copy and queues a send, so opening it wakes nothing.
 * - `none`: no home row yet (a scout another build made, not synced).
 */

export type BotHomeKind = "this" | "machine" | "cloud" | "none";

export type BotHomeView = {
  kind: BotHomeKind;
  /** "This computer", the computer's name, or "DAEX Cloud". */
  label: string;
  /** Where every call for this scout goes; null when nothing can be sent yet. */
  target: BotMachineTarget | null;
  /** Live calls reach the home now. */
  live: boolean;
  /** One of the person's own computers that cannot be reached. Never true for a cloud home. */
  offline: boolean;
  /** A DAEX Cloud home whose computer is not connected here: read from the account, queue sends. */
  resting: boolean;
  /** The home's account machine key, when known (connected apps' "where"). */
  machineKey: string | null;
  /** A stable key for effects: changes only when the target or its liveness changes. */
  key: string;
};

const NO_HOME: BotHomeView = { kind: "none", label: "No home yet", target: null, live: false, offline: false, resting: false, machineKey: null, key: "none" };

function connectionFor(
  connections: readonly RemoteRuntimeConnectionStatus[],
  match: (connection: RemoteRuntimeConnectionStatus) => boolean,
): RemoteRuntimeConnectionStatus | null {
  // A connected one first: a stale saved copy of the same machine must not hide it.
  return connections.find((connection) => match(connection) && connectionOnline(connection))
    ?? connections.find(match)
    ?? null;
}

/** The account's saved copy of a scout. A project's scout keeps its copy under its repository. */
export function botCopyCall(bot: Pick<BotSummary, "id" | "kind" | "project">): { call: "botCopy"; botId: string; origin?: string } {
  const origin = bot.kind === "cto" ? bot.project?.origin : null;
  return { call: "botCopy", botId: bot.id, ...(origin ? { origin } : {}) };
}

/** The view of one scout's home from this computer's identity and its connections. */
export function resolveBotHome(
  home: BotHome | null,
  context: { localDeviceId: string | null; connections: readonly RemoteRuntimeConnectionStatus[] },
): BotHomeView {
  if (!home) return NO_HOME;
  if (home.kind === "cloud") {
    const machineKey = home.machineKey?.trim() || null;
    const connection = machineKey
      ? connectionFor(context.connections, (entry) => sameMachineKey(entry.target.pairedMachine?.machineKey ?? null, machineKey))
      : null;
    const live = Boolean(connection && connectionOnline(connection));
    const machineId = live && connection ? connection.target.id : machineKey;
    const target: BotMachineTarget | null = machineId || home.instanceId
      ? { machineId: machineId ?? "", cloudInstanceId: home.instanceId ?? null }
      : null;
    return {
      kind: "cloud",
      label: BRAND.CLOUD_NAME,
      target: target && target.machineId ? target : null,
      live,
      offline: false,
      resting: !live,
      machineKey,
      key: `cloud:${machineKey ?? home.instanceId ?? "pending"}:${live ? "live" : "rest"}`,
    };
  }
  const deviceId = home.deviceId.trim();
  if (context.localDeviceId && deviceId === context.localDeviceId) {
    return { kind: "this", label: THIS_MACHINE_NAME, target: { machineId: THIS_MACHINE_ID }, live: true, offline: false, resting: false, machineKey: null, key: "this" };
  }
  const connection = connectionFor(context.connections, (entry) => entry.target.pairedMachine?.hostIdentity?.trim() === deviceId);
  const live = Boolean(connection && connectionOnline(connection));
  const name = connection?.target.name?.trim() || home.name;
  // This computer's id not read yet: a home that is no saved connection is
  // most likely this computer; say nothing until it is known.
  const pending = !context.localDeviceId && !connection;
  return {
    kind: "machine",
    label: name,
    target: connection ? { machineId: connection.target.id } : null,
    live,
    offline: !live && !pending,
    resting: false,
    machineKey: connection?.target.pairedMachine?.machineKey ?? null,
    key: `machine:${connection?.target.id ?? deviceId}:${live ? "live" : pending ? "pending" : "off"}`,
  };
}

/** The account's row of an `offline` home that is on and only not connected here; null when it is off. */
export function awakeHomeMachine(
  bot: Pick<BotSummary, "home">,
  home: BotHomeView,
  machines: readonly AdeAccountMachine[],
): AdeAccountMachine | null {
  if (!home.offline || bot.home?.kind !== "machine") return null;
  const deviceId = bot.home.deviceId.trim();
  return machines.find((machine) => machine.online && machine.deviceId?.trim() === deviceId) ?? null;
}

/** The scout's cloud computer when it lost its DAEX sign-in, by instance id; null when its home answers live. */
export function useBotSignedOutComputer(home: BotHomeView): string | null {
  const { cloudComputers } = useAdeCloudLaneComputers();
  if (home.live) return null;
  return cloudComputers.find((computer) => computer.signedOut
    && (computer.instanceId === home.target?.cloudInstanceId || sameMachineKey(computer.machineKey, home.machineKey)))?.instanceId ?? null;
}

/**
 * True when a resting scout's DAEX Cloud computer cannot wake for a text right
 * now (confirmed deleted without replacement, unavailable/deleting/errored,
 * lost Mac drive, blocked/signed-out account, or refused by the server's
 * event-wake credit check).
 */
export function useBotTextWakeBlocked(bot: BotSummary, home: BotHomeView): boolean {
  const restingCloud = !home.live && home.kind === "cloud";
  const { cloudComputers, readAtMs } = useAdeCloudLaneComputers();
  const account = useCloudAccount(restingCloud);
  const cloudAccess = useAdeCloudAccess(restingCloud);
  if (!restingCloud) return false;
  const instanceId = home.target?.cloudInstanceId ?? (bot.home?.kind === "cloud" ? bot.home.instanceId : null);
  const matching = cloudComputers.filter((entry) => (
    (instanceId && entry.instanceId === instanceId)
    || sameMachineKey(entry.machineKey, home.machineKey)
    || entry.botId === bot.id
  ));
  const computer = matching.find((entry) => entry.facts?.state !== "deleting") ?? matching[0];
  if (!computer) {
    const deletedHere = isForgottenAdeCloudComputer({ hostname: instanceId, machineKey: home.machineKey });
    if (deletedHere || (readAtMs != null && cloudLaneIndexFresh())) return true;
  }
  if (
    computer?.facts?.unavailable === true
    || computer?.facts?.macPhase === "drive_lost"
    || computer?.facts?.state === "deleting"
    || computer?.facts?.state === "error"
  ) {
    return true;
  }
  if (computer?.facts?.state === "starting" || computer?.facts?.state === "running") return false;
  if (adeCloudDoBlock(cloudAccess) !== null) return true;
  const liveSizeId = computer?.facts?.machineType && computer.facts.resources
    ? cloudTierOfMachine(
        { type: computer.facts.machineType, resources: computer.facts.resources },
        cloudAllSizes(cloudCatalogOf(account)),
      )?.id
    : null;
  return cloudEventWakeOutOfCredits(account, {
    instanceId: computer?.instanceId ?? instanceId,
    sizeId: liveSizeId ?? scoutCloudSizeOf(bot.home),
    os: computer?.facts?.os ?? null,
  });
}

/** Waits between tries to join a cloud home on its way up; the last one repeats while the scout is at work. */
const JOIN_HOME_WAITS_MS = [3_000, 5_000, 8_000, 15_000, 30_000, 60_000];

/**
 * Joins a scout's cloud computer while the scout is at work or a message is on
 * its way to it: until this window is connected, the page has only the saved
 * copy of the chat, with no cards and no screen. Nothing here wakes the
 * computer (`background`): the queued message does. A scout that only waits for
 * the person can wait for days while its computer sleeps: those tries end, and
 * its next status (`statusAt`) starts them again.
 */
export function useJoinBusyCloudHome(home: BotHomeView, { busy, waiting, statusAt }: { busy: boolean; waiting: boolean; statusAt: string | null }): void {
  const facts = useAdeCloudFactsForMachine(home.resting && home.machineKey ? { machineKey: home.machineKey, targetId: null, hostname: null } : null);
  // A question can wait for days while its computer sleeps: nothing answers there until someone wakes it.
  const asleep = facts?.state === "asleep" || facts?.state === "stopped";
  const machineKey = home.resting && (busy || (waiting && !asleep)) ? home.machineKey : null;
  const againAt = busy ? null : statusAt;
  useEffect(() => {
    if (!machineKey) return undefined;
    let stopped = false;
    let timer: number | null = null;
    let tries = 0;
    const join = async () => {
      // A connect that worked turns the home live, which ends this effect.
      await connectMachine(machineKey, { background: true }).catch(() => undefined);
      if (stopped || (!busy && tries >= JOIN_HOME_WAITS_MS.length)) return;
      timer = window.setTimeout(() => void join(), JOIN_HOME_WAITS_MS[Math.min(tries, JOIN_HOME_WAITS_MS.length - 1)]);
      tries += 1;
    };
    void join();
    return () => {
      stopped = true;
      if (timer != null) window.clearTimeout(timer);
    };
  }, [againAt, busy, machineKey]);
}

/**
 * This computer's id as the last window read it: a scout that lives here opens
 * without waiting for the brain to say it again. The read still runs and corrects it.
 */
const LOCAL_DEVICE_ID_KEY = "ade.bots.localDeviceId.v1";

function lastLocalDeviceId(): string | null {
  try {
    return window.localStorage.getItem(LOCAL_DEVICE_ID_KEY);
  } catch {
    return null;
  }
}

function keepLocalDeviceId(id: string | null): void {
  try {
    if (id) window.localStorage.setItem(LOCAL_DEVICE_ID_KEY, id);
  } catch {
    // Storage full or off: the next window reads it from the brain.
  }
}

const LOCAL_DEVICE_ID_RETRY_INITIAL_MS = 2_000;
const LOCAL_DEVICE_ID_RETRY_MAX_MS = 15_000;
const LOCAL_DEVICE_ID_MAX_ERROR_RETRIES = 3;

let localDeviceIdCache: string | null = null;
const localDeviceIdListeners = new Set<(id: string | null) => void>();
let localDeviceIdRead: Promise<void> | null = null;
let localDeviceIdRetryTimer: ReturnType<typeof setTimeout> | null = null;
let localDeviceIdRetryDelayMs = LOCAL_DEVICE_ID_RETRY_INITIAL_MS;
let localDeviceIdErrorRetries = 0;

function requestLocalDeviceId(): void {
  if (
    localDeviceIdCache
    || localDeviceIdRead
    || localDeviceIdRetryTimer != null
    || typeof window === "undefined"
    || typeof window.ade?.sync?.getLocalStatus !== "function"
  ) {
    return;
  }
  const scheduleRetry = () => {
    localDeviceIdRead = null;
    if (localDeviceIdListeners.size === 0 || localDeviceIdRetryTimer != null) return;
    const wait = localDeviceIdRetryDelayMs;
    localDeviceIdRetryDelayMs = Math.min(localDeviceIdRetryDelayMs * 2, LOCAL_DEVICE_ID_RETRY_MAX_MS);
    localDeviceIdRetryTimer = setTimeout(() => {
      localDeviceIdRetryTimer = null;
      if (localDeviceIdListeners.size > 0) requestLocalDeviceId();
    }, wait);
  };
  localDeviceIdRead = readLocalSyncStatus().then(
    (status) => {
      // A machine too busy to answer names no device: back off and retry while
      // a scout screen still waits, so mounted scout pages never hang forever
      // in the pending ("Opening…") state.
      if (isDegradedSyncSnapshot(status)) {
        scheduleRetry();
        return;
      }
      localDeviceIdRetryDelayMs = LOCAL_DEVICE_ID_RETRY_INITIAL_MS;
      localDeviceIdErrorRetries = 0;
      localDeviceIdCache = status?.localDevice?.deviceId?.trim() || null;
      keepLocalDeviceId(localDeviceIdCache);
      for (const listener of localDeviceIdListeners) listener(localDeviceIdCache);
    },
    (error) => {
      console.warn("[bots] failed to read local sync status for device id", error);
      // Only retry transient connectivity/timeout errors (capped); never loop forever on deterministic IPC failures.
      if (isRemoteMachineAwayError(error) && localDeviceIdErrorRetries < LOCAL_DEVICE_ID_MAX_ERROR_RETRIES) {
        localDeviceIdErrorRetries += 1;
        scheduleRetry();
        return;
      }
      localDeviceIdRead = null;
    },
  );
}

/** This computer's sync device id, read once per window (null until it answers, or on the web client). */
export function useLocalDeviceId(): string | null {
  const [id, setId] = useState<string | null>(() => localDeviceIdCache ?? peekLocalSyncStatus()?.localDevice?.deviceId?.trim() ?? lastLocalDeviceId());
  useEffect(() => {
    if (localDeviceIdCache) {
      setId(localDeviceIdCache);
      return undefined;
    }
    localDeviceIdListeners.add(setId);
    requestLocalDeviceId();
    return () => {
      localDeviceIdListeners.delete(setId);
      if (localDeviceIdListeners.size === 0) {
        if (localDeviceIdRetryTimer != null) {
          clearTimeout(localDeviceIdRetryTimer);
          localDeviceIdRetryTimer = null;
        }
        localDeviceIdRetryDelayMs = LOCAL_DEVICE_ID_RETRY_INITIAL_MS;
        localDeviceIdErrorRetries = 0;
      }
    };
  }, []);
  return id;
}

/** Flips true once a Scout or CTO loading screen has waited longer than `delayMs`. */
export function useSlowWaitHint(waiting: boolean, resetKey: string, delayMs = 6_000): boolean {
  const [slow, setSlow] = useState(false);
  useEffect(() => {
    setSlow(false);
    if (!waiting) return undefined;
    const timer = setTimeout(() => setSlow(true), delayMs);
    return () => clearTimeout(timer);
  }, [delayMs, resetKey, waiting]);
  return slow;
}

/**
 * Resolves any scout's home from one subscription to the window's shared
 * connection feed: the rail passes each row its answer, so 40 rows add no
 * subscription of their own.
 */
export function useBotHomeResolver(active = true): (bot: Pick<BotSummary, "home"> | null) => BotHomeView {
  const { snapshot } = useRemoteConnectionSnapshot(active);
  const localDeviceId = useLocalDeviceId();
  const connections = snapshot?.connections;
  return useCallback(
    (bot) => (bot ? resolveBotHome(bot.home, { localDeviceId, connections: connections ?? [] }) : NO_HOME),
    [connections, localDeviceId],
  );
}

/** One scout's home view; stable while its key holds. */
export function useBotHome(bot: Pick<BotSummary, "home"> | null, active = true): BotHomeView {
  const resolve = useBotHomeResolver(active);
  const view = resolve(bot);
  // Same key, same object: effects keyed on the view restart nothing.
  // eslint-disable-next-line react-hooks/exhaustive-deps -- keyed on the view's key and label
  return useMemo(() => view, [view.key, view.label, view.machineKey]);
}
