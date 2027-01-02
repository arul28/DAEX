import fs from "node:fs";
import path from "node:path";

/** Startup precedes chat hydration. Only trust the current primary snapshot:
 * a backup can predate the interrupted turn. */
export function persistedChatIsResting(directory: string, id: string, logger?: { warn: (event: string, data: Record<string, unknown>) => void }): boolean {
  if (!id || /[\\/:]/.test(id)) return false;
  try {
    const state = JSON.parse(fs.readFileSync(path.join(directory, id + ".json"), "utf8"));
    return state?.version === 2 && state.sessionId === id && typeof state.provider === "string"
      && Number.isFinite(Date.parse(state.updatedAt))
      && state.turnState === "resting" && !state.usageLimitResume
      && !state.usageLimitHeldSteers?.length && !state.openDeviceCards?.length && !state.asyncQuestions?.length
      && !state.openTurn && !state.awaitingInput && !state.restartHeldStopTurnId
      && !state.fallbackChainState?.pendingMove && !state.deferredChildNotes?.length
      && !state.backgroundLossWakePending && !state.pendingSteers?.length;
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code;
    if (code !== "ENOENT") logger?.warn("sessions.rest_snapshot_unreadable", {
      sessionId: id, code: code ?? (error instanceof SyntaxError ? "invalid_json" : "unknown"),
    });
    return false;
  }
}
