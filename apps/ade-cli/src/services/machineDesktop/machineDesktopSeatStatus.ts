/**
 * Machine Desktop: what the private seat can do now (`capabilities.private`),
 * and whether a display it made is private.
 *
 * The machine seat is made on the first `capabilities` call, so its helper has
 * never run there. A cold read (`startDriver: false`) then knows nothing of a
 * Linux machine's missing packages or a Windows PC's saved password: the phone
 * would offer "New private desktop" on a bare Linux server and never offer Fit
 * on Windows. So when those facts are missing, the read brings the helper up
 * (a health ping: no display, no session, no prompt), within a deadline. A
 * helper that is slow to come up answers with the cold read; it keeps starting,
 * and the next read has the facts.
 */
import type { MacDesktopDisplay, MacDesktopStatus } from "../../../../desktop/src/shared/types/macDesktop";
import {
  MACHINE_DESKTOP_FILE_CHUNK_BYTES,
  MACHINE_DESKTOP_FILE_MAX_BYTES,
  MACHINE_DESKTOP_INBOX_FOLDER,
  type MachineDesktopCapabilities,
} from "../../../../desktop/src/shared/types/machineDesktop";
import { machineDesktopFitSupported } from "./machineDesktopFit";
import type { MachineDesktopSeat } from "./machineDesktopHost";

/** Under the phone's 20 s wait for `capabilities`, with room for the rest of the answer. */
export const MACHINE_DESKTOP_WARM_STATUS_MS = 8_000;

export async function readMachineDesktopSeatStatus(
  service: Pick<MachineDesktopSeat, "getStatus">,
  platform: NodeJS.Platform,
  deadlineMs = MACHINE_DESKTOP_WARM_STATUS_MS,
): Promise<MacDesktopStatus> {
  const cold = await service.getStatus({ startDriver: false });
  const missingFacts = cold.supported
    && ((platform === "linux" && !cold.linuxDesktop) || (platform === "win32" && !cold.windowsDesktop));
  if (!missingFacts) return cold;
  let timer: ReturnType<typeof setTimeout> | undefined;
  const late = new Promise<MacDesktopStatus>((resolve) => {
    timer = setTimeout(() => resolve(cold), deadlineMs);
    timer.unref?.();
  });
  try {
    return await Promise.race([service.getStatus().catch(() => cold), late]);
  } finally {
    clearTimeout(timer);
  }
}

/** `capabilities.private` from the seat's status. Throws when the seat cannot answer. */
export async function readMachineDesktopPrivateCapability(
  service: Pick<MachineDesktopSeat, "getStatus" | "startWithInitialSize">,
  platform: NodeJS.Platform,
  /** This host takes files, and this caller may send them. */
  options: { sendFile: boolean },
): Promise<MachineDesktopCapabilities["private"]> {
  const status = await readMachineDesktopSeatStatus(service, platform);
  const missingGrant = platform === "darwin"
    && (status.permissions?.screenRecording === "denied" || status.permissions?.accessibility === "denied");
  const setupRequired = status.seat?.setupDone === false || missingGrant;
  const reason = !status.supported
    ? status.unsupportedReason ?? "This computer has no private desktop."
    : status.seat?.privateAvailable === false
      ? status.seat.privateUnavailable ?? status.seat.nextStep ?? undefined
      : missingGrant
        ? "Allow Screen Recording and Accessibility for DAEX on this Mac first."
        : status.seat?.setupDone === false
          ? status.seat.nextStep ?? undefined
          : undefined;
  const fit = machineDesktopFitSupported(platform, status, typeof service.startWithInitialSize === "function");
  return {
    supported: status.supported,
    ...(reason ? { reason } : {}),
    ...(setupRequired ? { setupRequired: true } : {}),
    ...(fit ? { fitSupported: true as const } : {}),
    ...(options.sendFile && status.supported
      ? {
          sendFile: {
            maxBytes: MACHINE_DESKTOP_FILE_MAX_BYTES,
            chunkBytes: MACHINE_DESKTOP_FILE_CHUNK_BYTES,
            folder: MACHINE_DESKTOP_INBOX_FOLDER,
          },
        }
      : {}),
  };
}

/**
 * The display must be the session's own: a Mac virtual display (not the
 * primary display, not an offscreen region of the real screen) or the
 * Windows private seat. Anything else is not a private desktop.
 */
export function privateDisplayRefusal(platform: NodeJS.Platform, status: MacDesktopStatus, display: MacDesktopDisplay | null): string | null {
  if (!display) return "The desktop did not come up.";
  if (status.cloudMac) return "This Mac's screen is its own display, so it has no private desktop.";
  if (platform === "darwin" && display.mode !== "virtual") return "This Mac could not make a private display.";
  if (platform === "win32" && display.seatMode !== "private") return "This PC could not open its private desktop.";
  return null;
}
