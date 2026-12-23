/**
 * One power monitor per brain process.
 *
 * Three consumers in the brain need the same answer to "is this machine
 * awake": the account-directory publisher (so a phone can say "Asleep"), the
 * chat service (so a turn interrupted by a suspend says so instead of blaming
 * the API), and the RPC method the desktop uses to forward its OS-level
 * pre-suspend beat. A second instance would mean two poll loops, two gap
 * detectors, and two different answers to the same question.
 *
 * Consumers `borrow` the monitor rather than receiving it directly, because
 * the publisher owns the lifecycle of whatever source it is handed and would
 * otherwise dispose the instance the chat service is still subscribed to.
 */

import {
  createMachinePowerMonitor,
  type MachinePowerMonitor,
  type MachinePowerSource,
} from "./machinePowerMonitor";
import {
  CLOUD_SUSPEND_GAP_THRESHOLD_MS,
  CLOUD_SUSPEND_GAP_TICK_MS,
  createSuspendGapDetector,
} from "./suspendGapDetector";
import { isAdeCloudComputer } from "../../../../desktop/src/main/services/adeCloud/cloudComputerRules";

/**
 * How often the wake check runs, from `ADE_SUSPEND_GAP_TICK_MS`. Cloud machines
 * that are slept and woken on demand (the provider) use 1000 ms so a wake is
 * noticed in a second, not fifteen; a laptop keeps the default and its idle wake-ups.
 */
function suspendGapTickMsFromEnv(env: NodeJS.ProcessEnv = process.env): number | null {
  const raw = Number(env.ADE_SUSPEND_GAP_TICK_MS);
  if (Number.isFinite(raw) && raw >= 1_000) return Math.floor(raw);
  return isAdeCloudComputer(env) ? CLOUD_SUSPEND_GAP_TICK_MS : null;
}

function suspendGapThresholdMsFromEnv(env: NodeJS.ProcessEnv = process.env): number | null {
  const raw = Number(env.ADE_SUSPEND_GAP_THRESHOLD_MS);
  if (Number.isFinite(raw) && raw >= 1_000) return Math.floor(raw);
  return isAdeCloudComputer(env) ? CLOUD_SUSPEND_GAP_THRESHOLD_MS : null;
}

let shared: MachinePowerMonitor | null = null;
// Chat and tunnel subscribers only consume sleep events. A directory publisher
// owns battery demand for exactly the lifetime of its subscription.
const batteryConsumers = new Set<() => boolean>();

function shouldPollPower(): boolean {
  for (const needsPower of batteryConsumers) {
    try {
      if (needsPower()) return true;
    } catch {
      // An unreadable account is not proof that publishing stopped.
      return true;
    }
  }
  return false;
}

/**
 * The brain's power monitor, started on first use.
 *
 * Plain Node has no `powerMonitor`, so this instance's own detection is the
 * heartbeat gap — universal, and the only signal a Linux host (which has no
 * ADE desktop app at all) will ever have. A desktop on the same machine
 * upgrades it to a precise pre-suspend announcement through
 * `noteAnnouncedSuspend()`; nothing here depends on that happening.
 */
export function getSharedMachinePowerMonitor(): MachinePowerMonitor {
  if (!shared) {
    const tickMs = suspendGapTickMsFromEnv();
    const thresholdMs = suspendGapThresholdMsFromEnv();
    shared = createMachinePowerMonitor({
      shouldPollPower,
      createGapDetector: (onGap) => createSuspendGapDetector({
        onGap,
        tickMs: tickMs ?? undefined,
        thresholdMs: thresholdMs ?? undefined,
      }),
    });
    shared.start();
  }
  return shared;
}

/**
 * A read/subscribe view of the shared monitor. `MachinePowerSource` carries no
 * `start`/`dispose`, so a borrower cannot end the shared instance for everybody
 * else — the lifecycle stays with `getSharedMachinePowerMonitor()`.
 */
export function borrowSharedMachinePowerSource(needsPower?: () => boolean): MachinePowerSource {
  const monitor = getSharedMachinePowerMonitor();
  return {
    getPower: () => monitor.getPower(),
    getSleepState: () => monitor.getSleepState(),
    getSleepStateAt: () => monitor.getSleepStateAt(),
    getSuspendGapMs: () => monitor.getSuspendGapMs(),
    subscribe(listener) {
      const unsubscribe = monitor.subscribe(listener);
      if (!needsPower) return unsubscribe;
      const consumer = () => needsPower();
      batteryConsumers.add(consumer);
      return () => {
        batteryConsumers.delete(consumer);
        unsubscribe();
      };
    },
  };
}

/** Trigger an immediate battery/AC refresh on the shared monitor (best-effort). */
export function refreshSharedMachinePower(): ReturnType<MachinePowerMonitor["refreshPower"]> {
  return getSharedMachinePowerMonitor().refreshPower();
}

/** Test seam: drop the shared instance so a suite can build its own. */
export function resetSharedMachinePowerMonitorForTests(): void {
  batteryConsumers.clear();
  shared?.dispose();
  shared = null;
}
