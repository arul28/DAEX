import { CLAUDE_PASS_RETIRED } from "../../../shared/cloudSignIns";
import { AdeExpectedError } from "../../../shared/expectedError";

/** Older clients can still call the capture actions. Never start a PTY or accept a code. */
export async function refuseClaudePass(_args?: unknown): Promise<never> {
  throw new AdeExpectedError(CLAUDE_PASS_RETIRED, "user");
}
