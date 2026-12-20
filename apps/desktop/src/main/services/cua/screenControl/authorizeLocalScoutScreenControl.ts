import { ScreenControlError } from "./screenControlErrors";

export type ScreenControlCaller = {
  sessionId: string | null;
  /** The chat is a Scout's, as the brain's chat service knows it. Never the caller's word. */
  isScout: boolean;
  /** The computer the person is at. Null when the brain cannot tell. */
  callerMachineId: string | null;
  /** The computer whose screen would be used: this one. */
  hostMachineId: string;
  cloud: boolean;
  platform: NodeJS.Platform;
};

/**
 * Only a Scout, only on the computer the person sits at.
 *
 * It fails closed: a caller the brain cannot place is refused. No model, flag
 * or setting gets past it.
 */
export function authorizeLocalScoutScreenControl(caller: ScreenControlCaller): void {
  if (!caller.sessionId || !caller.isScout) {
    throw new ScreenControlError("screen_control_scout_only", "Only a Scout chat can use the person's own screen. Use `daex screen` for a private screen of this lane.");
  }
  if (caller.cloud) {
    throw new ScreenControlError("screen_control_cloud_refused", "This brain runs on a DAEX Cloud computer. Screen control works only on the computer the person sits at.");
  }
  if (caller.platform !== "darwin" && caller.platform !== "win32") {
    throw new ScreenControlError("screen_control_unsupported_platform", "Screen control needs macOS or Windows.");
  }
  if (!caller.callerMachineId || caller.callerMachineId !== caller.hostMachineId) {
    throw new ScreenControlError(
      "screen_control_local_only",
      "DAEX cannot confirm that the person is at this computer. Their last message must come from the DAEX app on this computer, not from a phone, the web, another computer or a schedule. Ask them to send it from here.",
    );
  }
}
