import { markExpected } from "../../../../shared/expectedError";
import { HUMAN_HOLD_ACTIVE_CODE, humanHoldActiveMessage } from "../../../../shared/types/toolHolds";
import type { ScreenControlErrorCode } from "../../../../shared/types/cuaScreenControl";

/** A refusal the Scout can act on. The message starts with the code, because only text crosses to the CLI. */
export class ScreenControlError extends Error {
  constructor(readonly code: ScreenControlErrorCode | typeof HUMAN_HOLD_ACTIVE_CODE, message: string) {
    super(message.startsWith(`${code}:`) ? message : `${code}: ${message}`);
    this.name = "ScreenControlError";
    // A helper that breaks is a defect, so it stays visible in the error reports.
    if (code !== "screen_control_native_failed") markExpected(this, "user");
  }
}

export function personTookOver(): ScreenControlError {
  return new ScreenControlError(HUMAN_HOLD_ACTIVE_CODE, humanHoldActiveMessage({ kind: "screen", origin: "person", reason: null }));
}
