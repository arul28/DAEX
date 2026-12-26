/**
 * Machine Desktop: the size a private desktop starts at. Pure: no seat, no I/O.
 *
 * `start` takes a preset (`1080p`, `1440p`), nothing (the seat's default), or
 * `resolution: "fit"` with `fit: {width, height}`: the viewer's own size in
 * points, even whole numbers inside `MACHINE_DESKTOP_FIT_LIMITS`, landscape or
 * portrait. The size is fixed when the desktop starts; turning the device
 * never resizes a running desktop (the seat has no resize, and a new size
 * would mean a new display, closing the session's apps).
 *
 * Which hosts honour a fitted size (`capabilities.private.fitSupported`):
 * - macOS: a private virtual display is made at exactly the asked point size.
 *   Not in `offscreen-region` mode or on a DAEX Cloud Mac, whose screen is its
 *   own fixed display (the host refuses a private session there anyway).
 * - Windows: the private child session signs in at the asked size (the helper
 *   takes 640x480 to 3840x2160; Remote Desktop needs even widths). A fitted
 *   start is unattended, so it needs the Windows password saved at the PC; with
 *   none it would wait for a sign-in nobody is there to give.
 * - Linux: the session's own Xvfb screen is made at the asked size.
 * The size that actually came up is the session's `display`, always.
 */
import type { MacDesktopStatus, WINDOWS_DESKTOP_SETUP_REQUIRED_CODE } from "../../../../desktop/src/shared/types/macDesktop";
import {
  MACHINE_DESKTOP_ERROR_CODES as CODES,
  MACHINE_DESKTOP_FIT_LIMITS as LIMITS,
  type MachineDesktopFitSize,
  type MachineDesktopResolution,
} from "../../../../desktop/src/shared/types/machineDesktop";
import { fail, isRecord } from "./machineDesktopInput";

export type MachineDesktopStartSize =
  | { kind: "default" }
  | { kind: "preset"; resolution: MachineDesktopResolution }
  | { kind: "fit"; size: MachineDesktopFitSize };

/** The seat's refusal of an unattended Windows start with no saved password (typed against the shared constant). */
export const WINDOWS_SIGN_IN_FIRST_CODE: typeof WINDOWS_DESKTOP_SETUP_REQUIRED_CODE = "WINDOWS_DESKTOP_SETUP_REQUIRED";

export const MACHINE_DESKTOP_FIT_REFUSAL = "This computer cannot size a desktop to fit your screen. Start one at 1080p or 1440p.";

const FIT_PLATFORMS: ReadonlySet<NodeJS.Platform> = new Set(["darwin", "win32", "linux"]);

const FIT_RANGE = `fit must be even whole points from ${LIMITS.minWidth}x${LIMITS.minHeight} to ${LIMITS.maxWidth}x${LIMITS.maxHeight}.`;

function fitSide(value: unknown, min: number, max: number): number {
  if (typeof value !== "number" || !Number.isInteger(value) || value % 2 !== 0 || value < min || value > max) {
    fail(CODES.invalidArgs, FIT_RANGE);
  }
  return value;
}

/** A Mac mirror can rotate the same pixel budget. Private seats and older
 * helpers still use the original axis-specific limits. */
export function parseMacDisplaySize(payload: Record<string, unknown>): MachineDesktopStartSize {
  const fit = payload.fit;
  if (payload.resolution === "fit" && isRecord(fit)
      && typeof fit.width === "number" && typeof fit.height === "number" && fit.width < fit.height) {
    return {
      kind: "fit",
      size: {
        width: fitSide(fit.width, LIMITS.minHeight, LIMITS.maxHeight),
        height: fitSide(fit.height, LIMITS.minWidth, LIMITS.maxWidth),
      },
    };
  }
  return parseMachineDesktopStartSize(payload);
}

/** Reads `resolution` and `fit` from a start's arguments. Refuses a malformed `fit`; an unknown preset is the default, as before. */
export function parseMachineDesktopStartSize(payload: Record<string, unknown>): MachineDesktopStartSize {
  const { resolution, fit } = payload;
  if (resolution === "fit") {
    if (!isRecord(fit)) fail(CODES.invalidArgs, `resolution "fit" needs fit: {width, height}.`);
    return {
      kind: "fit",
      size: {
        width: fitSide(fit.width, LIMITS.minWidth, LIMITS.maxWidth),
        height: fitSide(fit.height, LIMITS.minHeight, LIMITS.maxHeight),
      },
    };
  }
  if (fit != null) fail(CODES.invalidArgs, `fit goes with resolution "fit".`);
  if (resolution === "1080p" || resolution === "1440p") return { kind: "preset", resolution };
  return { kind: "default" };
}

/** A platform whose private seat makes its display at the asked size. */
export function machineDesktopFitPlatform(platform: NodeJS.Platform): boolean {
  return FIT_PLATFORMS.has(platform);
}

/** Whether `capabilities.private.fitSupported` is true: the seat honours a fitted first size now. */
export function machineDesktopFitSupported(
  platform: NodeJS.Platform,
  status: Pick<MacDesktopStatus, "supported" | "displayMode" | "cloudMac" | "windowsDesktop" | "seat">,
  seatTakesSize: boolean,
): boolean {
  if (!seatTakesSize || !machineDesktopFitPlatform(platform) || !status.supported || status.cloudMac) return false;
  if (platform === "darwin") return status.displayMode === "virtual";
  if (platform === "win32") return (status.windowsDesktop?.passwordSaved ?? status.seat?.passwordSaved) === true;
  return true;
}
