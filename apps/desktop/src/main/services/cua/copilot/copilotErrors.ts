import { markExpected } from "../../../../shared/expectedError";
import { HUMAN_HOLD_ACTIVE_CODE, humanHoldActiveMessage } from "../../../../shared/types/toolHolds";
import type { CopilotErrorCode } from "../../../../shared/types/cuaCopilot";

/** A refusal the Scout can act on. The message starts with the code, because only text crosses to the CLI. */
export class CopilotError extends Error {
  constructor(readonly code: CopilotErrorCode | typeof HUMAN_HOLD_ACTIVE_CODE, message: string) {
    super(message.startsWith(`${code}:`) ? message : `${code}: ${message}`);
    this.name = "CopilotError";
    // A helper that breaks is a defect, so it stays visible in the error reports.
    if (code !== "copilot_native_failed") markExpected(this, "user");
  }
}

export function personTookOver(): CopilotError {
  return new CopilotError(HUMAN_HOLD_ACTIVE_CODE, humanHoldActiveMessage({ kind: "screen", origin: "person", reason: null }));
}
