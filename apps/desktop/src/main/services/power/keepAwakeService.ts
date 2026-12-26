/**
 * Desktop-side power helpers for the keep-awake setting.
 *
 * The machine brain owns the turn-following wake lock in
 * `apps/ade-cli/src/services/power/brainKeepAwakeService.ts`. This service
 * supplies the local macOS authorization dialog and system-sleep fix. Its
 * optional in-process blocker remains for older direct callers, but main.ts no
 * longer starts it, so it cannot duplicate the brain's lock.
 *
 * Two mechanisms, and they are not interchangeable:
 *
 * - `prevent-app-suspension` (Electron, macOS + Windows) stops IDLE sleep. It
 *   does NOT survive a closed lid. This was checked, not assumed: an assertion
 *   held continuously for 35 days sat through two clamshell sleeps. Nothing in
 *   this file or its copy may imply otherwise.
 * - `pmset -a disablesleep` (macOS only) is the one that survives the lid, and
 *   it is root-only, so it goes through the system authorization dialog. It is
 *   a machine-wide switch that OUTLIVES this process: engaged when the level is
 *   selected, released when it is deselected, and deliberately left alone at
 *   quit — flipping it back on quit would either prompt for a password on the
 *   way out or, worse, re-prompt on every launch to put it back.
 *
 * Windows has no `disablesleep` equivalent, so `lid-closed` is unsupported
 * there and the settings section omits the level entirely.
 */

import type {
  KeepAwakeLevel,
  KeepAwakePreferences,
  KeepAwakeSetLevelOptions,
  KeepAwakeSnapshot,
  SystemSleepConfig,
} from "../../../shared/types/keepAwake";
import { normalizeKeepAwakePreferences } from "../../../shared/types/keepAwake";
import { readGlobalState, writeGlobalState } from "../state/globalState";
import type { ProductAnalyticsService } from "../analytics/productAnalyticsService";
import {
  disableSystemSleepOnAc,
  execSystemText,
  readSystemSleepConfig,
  type SystemSleepDeps,
} from "./systemSleepConfig";
import { BRAND } from "../../../shared/brand";

/**
 * How often the turn poll runs.
 *
 * Agent turns live in the brain, not in this process, so the desktop learns
 * about them by asking. Five seconds is short enough that a machine cannot idle
 * out in the gap (the shortest system sleep timer any platform offers is a
 * minute) and long enough to cost nothing.
 */
const DEFAULT_POLL_MS = 5_000;

/** Electron's `powerSaveBlocker`, narrowed to what this service uses. */
export type PowerSaveBlockerApi = {
  start(type: "prevent-app-suspension" | "prevent-display-sleep"): number;
  stop(id: number): void;
  isStarted(id: number): boolean;
};

/** Electron's `powerMonitor`, narrowed to battery-state detection for fallback keep-awake. */
export type KeepAwakePowerMonitorApi = {
  isOnBatteryPower(): boolean;
  on?(event: "on-battery" | "on-ac", listener: () => void): unknown;
  off?(event: "on-battery" | "on-ac", listener: () => void): unknown;
  removeListener?(event: "on-battery" | "on-ac", listener: () => void): unknown;
};

function resolveElectronPowerMonitor(): KeepAwakePowerMonitorApi | null {
  if (!process.versions?.electron) return null;
  try {
    // eslint-disable-next-line @typescript-eslint/no-require-imports
    const electron = require("electron") as { powerMonitor?: KeepAwakePowerMonitorApi };
    return typeof electron?.powerMonitor?.isOnBatteryPower === "function"
      ? electron.powerMonitor
      : null;
  } catch {
    return null;
  }
}

/**
 * One accepted event per level per day. Three levels means a worst case of
 * three events per installation per day even if someone sits there toggling —
 * the dedupe key carries the level so a flip-flop cannot mint a new one.
 */
const KEEP_AWAKE_PREFERENCE_ANALYTICS_DEDUPE_MS = 24 * 60 * 60_000;

/** Closed mapping to the allowlisted `outcome` values. */
const KEEP_AWAKE_ANALYTICS_OUTCOME: Record<KeepAwakeLevel, string> = {
  never: "keep_awake_never",
  "while-away": "keep_awake_while_away",
  "lid-closed": "keep_awake_lid_closed",
};

export type KeepAwakeServiceOptions = {
  globalStatePath: string;
  platform?: NodeJS.Platform;
  powerSaveBlocker?: PowerSaveBlockerApi | null;
  /** Optional Electron `powerMonitor` for battery enforcement in fallback mode. */
  powerMonitor?: KeepAwakePowerMonitorApi | null;
  /** Live count of running agent turns, asked of the brain. */
  readActiveTurns?: () => Promise<number>;
  pollMs?: number;
  systemSleepDeps?: SystemSleepDeps;
  /**
   * Runs `pmset -a disablesleep <0|1>` with administrator privileges, and reads
   * back whether sleep is currently disabled. Injectable so the state machine
   * is testable without a password dialog.
   */
  lidSleep?: LidSleepController;
  logger?: { info(event: string, data?: unknown): void; warn(event: string, data?: unknown): void };
  productAnalyticsService?: Pick<ProductAnalyticsService, "captureInternal">;
};

export type LidSleepController = {
  /** Whether the machine currently has sleep disabled. Null when unreadable. */
  read(): Promise<boolean | null>;
  /** Ask the OS to change it; prompts for an administrator password. */
  set(disabled: boolean): Promise<{ ok: boolean; error: string | null }>;
};

export type KeepAwakeService = {
  start(): void;
  dispose(): void;
  /** Stop the legacy in-process lock after the brain takes ownership. */
  stopLegacyFallback(): void;
  getSnapshot(): Promise<KeepAwakeSnapshot>;
  setLevel(level: unknown, options?: KeepAwakeSetLevelOptions | { allowOnBattery?: unknown }): Promise<KeepAwakeSnapshot>;
  /** Desktop-only privileged step for the macOS lid-closed setting. */
  applyLidClosed(disabled: boolean): Promise<{ ok: boolean; error: string | null }>;
  fixSystemSleep(): Promise<{ ok: boolean; error: string | null; snapshot: KeepAwakeSnapshot }>;
  /** Test seam: run one poll cycle synchronously. */
  refreshBlocker(): Promise<void>;
};

// ---------------------------------------------------------------------------
// macOS lid controller
// ---------------------------------------------------------------------------

/**
 * `pmset -g` prints `SleepDisabled 1` when the switch is on. Reading it needs
 * no privileges; only writing does.
 */
export function parseSleepDisabled(raw: string | null | undefined): boolean | null {
  const text = typeof raw === "string" ? raw : "";
  const match = /SleepDisabled\s+(\d)/i.exec(text);
  if (!match) return null;
  return match[1] === "1";
}

export function createDarwinLidSleepController(
  deps: SystemSleepDeps = {},
): LidSleepController {
  const exec = deps.execFileText ?? execSystemText;
  return {
    async read(): Promise<boolean | null> {
      const result = await exec("/usr/bin/pmset", ["-g"], 3_000);
      return result.ok ? parseSleepDisabled(result.stdout) : null;
    },
    async set(disabled: boolean): Promise<{ ok: boolean; error: string | null }> {
      const result = await exec(
        "/usr/bin/osascript",
        [
          "-e",
          `do shell script "/usr/bin/pmset -a disablesleep ${disabled ? 1 : 0}" with administrator privileges`,
        ],
        // The dialog waits on a human.
        120_000,
      );
      if (result.ok) return { ok: true, error: null };
      return {
        ok: false,
        error: /User canceled|-128/i.test(result.stderr)
          ? "You cancelled the password prompt."
          : disabled
            ? "macOS wouldn't turn this on."
            : "macOS wouldn't turn this off.",
      };
    },
  };
}

// ---------------------------------------------------------------------------
// Service
// ---------------------------------------------------------------------------

export function createKeepAwakeService(
  options: KeepAwakeServiceOptions,
): KeepAwakeService {
  const platform = options.platform ?? process.platform;
  const blockerApi = options.powerSaveBlocker ?? null;
  const powerMonitorApi = options.powerMonitor !== undefined
    ? options.powerMonitor
    : resolveElectronPowerMonitor();
  const pollMs = Math.max(500, options.pollMs ?? DEFAULT_POLL_MS);
  const readActiveTurns = options.readActiveTurns ?? (async () => 0);
  const systemSleepDeps: SystemSleepDeps = {
    platform,
    ...(options.systemSleepDeps ?? {}),
  };
  const lidSleep = options.lidSleep
    ?? (platform === "darwin" ? createDarwinLidSleepController(systemSleepDeps) : null);
  const lidClosedSupported = platform === "darwin" && lidSleep != null;

  let preferences: KeepAwakePreferences = normalizeKeepAwakePreferences(
    readGlobalState(options.globalStatePath).keepAwakePreferences,
  );
  let blockerId: number | null = null;
  let holdingSince: string | null = null;
  let pausedForBattery = false;
  let lastActiveTurns = 0;
  let powerMonitorSubscribed = false;
  let lidClosedActive = false;
  let levelError: string | null = null;
  /**
   * Kept apart from `levelError` on purpose.
   *
   * They have different lifetimes: a lid-level error is about a choice the user
   * just made and stands until they make another, while this one is about a
   * single `powerSaveBlocker.start()` that threw and stops being true the
   * moment a later acquire succeeds. Folded into one field, one transient throw
   * left the settings pane claiming the level was inert for the rest of the
   * session.
   */
  let blockerError: string | null = null;
  let timer: ReturnType<typeof setInterval> | null = null;
  let disposed = false;
  let polling = false;
  let refreshQueued = false;

  const isOnBattery = (): boolean => {
    if (!powerMonitorApi) return false;
    try {
      return powerMonitorApi.isOnBatteryPower() === true;
    } catch {
      return false;
    }
  };

  const releaseBlocker = (): void => {
    holdingSince = null;
    if (blockerId == null || !blockerApi) {
      blockerId = null;
      return;
    }
    try {
      if (blockerApi.isStarted(blockerId)) blockerApi.stop(blockerId);
    } catch {
      // A blocker Electron has already torn down is not a failure worth
      // surfacing — the lock is gone either way.
    }
    blockerId = null;
  };

  const acquireBlocker = (): void => {
    if (blockerId != null || !blockerApi) return;
    try {
      blockerId = blockerApi.start("prevent-app-suspension");
      holdingSince = new Date().toISOString();
      // The lock is held, so whatever a previous attempt failed at is no longer
      // true of this machine. Leaving it set would keep telling the user their
      // level does nothing while it is demonstrably working.
      blockerError = null;
    } catch {
      blockerId = null;
      holdingSince = null;
      blockerError = `This machine wouldn't let ${BRAND.NAME} stay awake.`;
    }
  };

  /**
   * One pass of "should the lock be held right now".
   *
   * The lock follows the TURN, not the setting: picking a level arms ADE, it
   * does not pin the machine awake while nothing is running.
   */
  /** Read through a call, so the level after an `await` is never a stale narrowing. */
  const currentLevel = (): KeepAwakePreferences["level"] => preferences.level;
  const currentAllowOnBattery = (): boolean => preferences.allowOnBattery;

  const runRefreshPass = async (): Promise<void> => {
    if (currentLevel() === "never") {
      pausedForBattery = false;
      lastActiveTurns = 0;
      releaseBlocker();
      return;
    }
    let activeTurns = 0;
    try {
      activeTurns = await readActiveTurns();
    } catch {
      // A brain that cannot be asked is not a reason to pin the machine
      // awake. Fail toward releasing the lock.
      activeTurns = 0;
    }
    if (disposed) return;
    lastActiveTurns = Math.max(0, Math.floor(activeTurns));
    // Re-read preferences, not just `disposed`: the poll above is an RPC to
    // the brain, and a user who switched to "Never" or toggled battery off
    // while it was in flight must not have the lock held against their choice.
    if (currentLevel() === "never" || lastActiveTurns <= 0) {
      pausedForBattery = false;
      releaseBlocker();
    } else if (!currentAllowOnBattery() && isOnBattery()) {
      pausedForBattery = true;
      releaseBlocker();
    } else {
      pausedForBattery = false;
      acquireBlocker();
    }
  };

  const refreshBlocker = async (): Promise<void> => {
    if (disposed) return;
    if (polling) {
      // Queue one follow-up pass once the in-flight RPC returns, without
      // blocking callers (such as `setLevel("never")`) behind a slow poll.
      refreshQueued = true;
      return;
    }
    polling = true;
    try {
      do {
        refreshQueued = false;
        await runRefreshPass();
      } while (!disposed && refreshQueued);
    } finally {
      polling = false;
    }
  };

  const handlePowerChange = (): void => {
    if (!currentAllowOnBattery() && isOnBattery()) {
      if (lastActiveTurns > 0 && currentLevel() !== "never") pausedForBattery = true;
      releaseBlocker();
    }
    void refreshBlocker();
  };

  const attachPowerMonitor = (): void => {
    if (powerMonitorSubscribed || !powerMonitorApi?.on) return;
    powerMonitorSubscribed = true;
    powerMonitorApi.on("on-battery", handlePowerChange);
    powerMonitorApi.on("on-ac", handlePowerChange);
  };

  const detachPowerMonitor = (): void => {
    if (!powerMonitorSubscribed || !powerMonitorApi) return;
    powerMonitorSubscribed = false;
    const remove = powerMonitorApi.off ?? powerMonitorApi.removeListener;
    remove?.call(powerMonitorApi, "on-battery", handlePowerChange);
    remove?.call(powerMonitorApi, "on-ac", handlePowerChange);
  };

  const persist = (next: KeepAwakePreferences): void => {
    preferences = next;
    const current = readGlobalState(options.globalStatePath);
    writeGlobalState(options.globalStatePath, {
      ...current,
      keepAwakePreferences: next,
    });
    options.logger?.info("keepAwake.level_changed", {
      level: next.level,
      allowOnBattery: next.allowOnBattery,
    });
    // Emitted here rather than at the radio button: this is the durable owner
    // boundary, so the fact is recorded once, after the choice actually stuck,
    // no matter which surface asked for it. The level is the whole payload —
    // never the machine, its battery, or what it was running.
    options.productAnalyticsService?.captureInternal({
      event: "ade_feature_used",
      surface: "desktop",
      properties: {
        feature: "connections",
        action: "preferences_changed",
        outcome: KEEP_AWAKE_ANALYTICS_OUTCOME[next.level],
      },
      dedupeKey: `keep_awake_level:${next.level}`,
      minimumIntervalMs: KEEP_AWAKE_PREFERENCE_ANALYTICS_DEDUPE_MS,
    });
  };

  const readSystemSleep = async (): Promise<SystemSleepConfig | null> => {
    try {
      return await readSystemSleepConfig(systemSleepDeps);
    } catch {
      return null;
    }
  };

  /**
   * Reports what the MACHINE says, not what the setting says.
   *
   * These can disagree in exactly one direction that matters: a release that
   * failed leaves the machine pinned awake under a quieter-looking level. That
   * is the state a user most needs told, so it must not be masked by checking
   * the stored level here.
   */
  const syncLidClosed = async (): Promise<void> => {
    if (!lidClosedSupported || !lidSleep) {
      lidClosedActive = false;
      return;
    }
    lidClosedActive = (await lidSleep.read().catch(() => null)) === true;
  };

  const snapshot = async (): Promise<KeepAwakeSnapshot> => {
    await syncLidClosed();
    const systemSleep = await readSystemSleep();
    // Read all live lock/battery fields together after async probes so a power
    // transition during `readSystemSleep` cannot produce a torn snapshot.
    const holdingLock = blockerId !== null;
    const onBattery = isOnBattery();
    // macOS `pmset -a disablesleep 1` disables sleep on battery too, so never
    // report "Paused on battery" while lid-closed mode is active.
    const effectivePausedForBattery = pausedForBattery && !lidClosedActive;
    const holdingSummary = lidClosedActive
      ? "Keeping awake (lid-closed on AC and battery)"
      : holdingLock
        ? (lastActiveTurns > 1
          ? `Keeping awake (${lastActiveTurns} active)`
          : "Keeping awake while agents work")
        : effectivePausedForBattery
          ? "Paused on battery"
          : null;
    return {
      preferences: { ...preferences },
      lidClosedSupported,
      lidClosedActive,
      // The chosen level's own failure is the more specific of the two, so it
      // wins when both are set.
      levelError: levelError ?? blockerError,
      systemSleep,
      holdingLock,
      holdingSince: holdingLock ? holdingSince : null,
      pausedForBattery: effectivePausedForBattery,
      holdingSummary,
      onBattery,
    };
  };

  return {
    start(): void {
      if (timer || disposed) return;
      attachPowerMonitor();
      timer = setInterval(() => void refreshBlocker(), pollMs);
      timer.unref?.();
      void refreshBlocker();
    },

    dispose(): void {
      if (disposed) return;
      disposed = true;
      if (timer) clearInterval(timer);
      timer = null;
      detachPowerMonitor();
      pausedForBattery = false;
      lastActiveTurns = 0;
      releaseBlocker();
      // `disablesleep` is deliberately NOT reverted here. See the file header:
      // reverting at quit means prompting for a password on the way out, and
      // re-prompting on every launch to put it back.
    },

    stopLegacyFallback(): void {
      if (timer) clearInterval(timer);
      timer = null;
      detachPowerMonitor();
      pausedForBattery = false;
      lastActiveTurns = 0;
      releaseBlocker();
      preferences = { level: "never", allowOnBattery: false };
      levelError = null;
      blockerError = null;
    },

    getSnapshot: snapshot,

    async applyLidClosed(disabled: boolean): Promise<{ ok: boolean; error: string | null }> {
      if (!lidClosedSupported || !lidSleep) {
        return { ok: false, error: "Lid-closed mode is only available on a Mac." };
      }
      return lidSleep.set(disabled);
    },

    async setLevel(
      level: unknown,
      setOptions?: KeepAwakeSetLevelOptions | { allowOnBattery?: unknown },
    ): Promise<KeepAwakeSnapshot> {
      const next = normalizeKeepAwakePreferences({
        level,
        allowOnBattery: typeof setOptions?.allowOnBattery === "boolean"
          ? setOptions.allowOnBattery
          : preferences.allowOnBattery,
      });
      const wantsLid = next.level === "lid-closed";
      if (wantsLid && !lidClosedSupported) {
        // Windows has no equivalent. Refuse rather than storing a level that
        // would silently do nothing.
        levelError = "This machine can't stay awake with the lid closed.";
        return snapshot();
      }

      levelError = null;
      const hadLid = preferences.level === "lid-closed";

      if (lidSleep && (wantsLid || hadLid) && wantsLid !== hadLid) {
        const result = await lidSleep.set(wantsLid);
        if (!result.ok) {
          if (wantsLid) {
            // The privileged step is the whole level. Do not store a choice
            // that is not in force.
            levelError = result.error;
            return snapshot();
          }
          // Turning it OFF failed: the machine is still pinned awake, so say
          // so rather than reporting a clean switch to a quieter level.
          levelError = "This Mac is still set to stay awake. Try again.";
        }
      }

      persist(next);
      // "Never" releases HERE, not through the poll. `refreshBlocker` no-ops
      // while a pass is already in flight, and that pass is an RPC to the
      // brain — so a user who picks Never while one is outstanding would keep
      // the machine pinned awake until it returned. The lock must drop the
      // moment the choice is made, not when the network agrees.
      if (next.level === "never" || (!next.allowOnBattery && isOnBattery())) {
        if (next.level === "never") pausedForBattery = false;
        releaseBlocker();
      }
      await refreshBlocker();
      return snapshot();
    },

    async fixSystemSleep(): Promise<{
      ok: boolean;
      error: string | null;
      snapshot: KeepAwakeSnapshot;
    }> {
      const result = await disableSystemSleepOnAc(systemSleepDeps);
      if (!result.ok) options.logger?.warn("keepAwake.system_sleep_fix_failed", result);
      return { ...result, snapshot: await snapshot() };
    },

    refreshBlocker,
  };
}
