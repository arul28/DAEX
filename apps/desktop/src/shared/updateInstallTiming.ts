import {
  DEFAULT_AUTO_UPDATE_PREFERENCES,
  UPDATE_WAITING_REASONS,
  type AutoUpdatePreferences,
  type AutoUpdatePreferencesPatch,
  type AutoUpdateSwitches,
  type UpdateInstallTiming,
  type UpdateWaitingFor,
  type UpdateWaitingReason,
} from "./types/core";

export const UPDATE_INSTALL_TIMINGS = ["when-idle", "when-ready", "manual"] as const satisfies readonly UpdateInstallTiming[];

export const DEFAULT_UPDATE_INSTALL_TIMING: UpdateInstallTiming = DEFAULT_AUTO_UPDATE_PREFERENCES.installTiming;

export const UPDATE_INSTALL_TIMING_LABELS: Readonly<Record<UpdateInstallTiming, string>> = {
  "when-idle": "When my agents are done",
  "when-ready": "As soon as it's ready",
  manual: "I'll do it",
};

export function normalizeUpdateInstallTiming(value: unknown): UpdateInstallTiming | null {
  return (UPDATE_INSTALL_TIMINGS as readonly unknown[]).includes(value) ? value as UpdateInstallTiming : null;
}

/** The choice the two older switches stand for. A missing switch counts as its default, on. */
export function installTimingFromSwitches(switches: Partial<AutoUpdateSwitches>): UpdateInstallTiming {
  if (switches.automaticInstall === false) return "manual";
  return switches.onlyWhenIdle === false ? "when-ready" : "when-idle";
}

/** The two switches an older app or brain reads for the same behavior. */
export function switchesFromInstallTiming(timing: UpdateInstallTiming): AutoUpdateSwitches {
  return { automaticInstall: timing !== "manual", onlyWhenIdle: timing !== "when-ready" };
}

/**
 * What a set asks for. A caller from before the choice spreads the whole record
 * and changes one switch, so a named choice that changes nothing gives way to
 * the switches.
 */
export function installTimingFromPatch(
  patch: unknown,
  current: UpdateInstallTiming | Pick<AutoUpdatePreferences, "installTiming" | "onlyWhenIdle">,
): UpdateInstallTiming {
  const asked = (patch && typeof patch === "object" ? patch : {}) as AutoUpdatePreferencesPatch;
  const currentTiming = typeof current === "string" ? current : current.installTiming;
  const named = normalizeUpdateInstallTiming(asked.installTiming);
  if (named && named !== currentTiming) return named;
  const now = switchesFromInstallTiming(currentTiming);
  const currentOnlyWhenIdle = typeof current === "string" ? now.onlyWhenIdle : current.onlyWhenIdle;
  return installTimingFromSwitches({
    automaticInstall: typeof asked.automaticInstall === "boolean" ? asked.automaticInstall : now.automaticInstall,
    onlyWhenIdle: typeof asked.onlyWhenIdle === "boolean" ? asked.onlyWhenIdle : currentOnlyWhenIdle,
  });
}

/** Reads a waiting reason another computer or a file sent. Anything unknown is dropped. */
export function parseUpdateWaitingFor(value: unknown): UpdateWaitingFor | null {
  if (!value || typeof value !== "object") return null;
  const { reason, count } = value as { reason?: unknown; count?: unknown };
  if (!(UPDATE_WAITING_REASONS as readonly unknown[]).includes(reason)) return null;
  return {
    reason: reason as UpdateWaitingReason,
    ...(typeof count === "number" && Number.isSafeInteger(count) && count > 0 ? { count } : {}),
  };
}

/** In `<ADE home>/runtime`: the desktop app writes it, the brain reads it. */
export const UPDATE_WAITING_REPORT_FILE = "update-waiting.json";

/** The downloaded update a computer has not installed yet, as its brain sends it to other computers. */
export type HostUpdateReady = {
  updateReadyVersion?: string | null;
  updateWaitingFor?: UpdateWaitingFor | null;
};

export function readHostUpdateReady(value: unknown): Required<HostUpdateReady> {
  const raw = (value && typeof value === "object" ? value : {}) as Record<string, unknown>;
  const version = typeof raw.updateReadyVersion === "string" ? raw.updateReadyVersion.trim() : "";
  return {
    updateReadyVersion: version || null,
    updateWaitingFor: version ? parseUpdateWaitingFor(raw.updateWaitingFor) : null,
  };
}

export function sameHostUpdateReady(a: HostUpdateReady, b: HostUpdateReady): boolean {
  return (a.updateReadyVersion ?? null) === (b.updateReadyVersion ?? null)
    && a.updateWaitingFor?.reason === b.updateWaitingFor?.reason
    && a.updateWaitingFor?.count === b.updateWaitingFor?.count;
}
