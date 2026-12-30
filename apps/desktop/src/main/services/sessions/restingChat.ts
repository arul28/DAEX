import fs from "node:fs";
import path from "node:path";

/** Startup precedes chat hydration. Only trust the current primary snapshot:
 * a backup can predate the interrupted turn. */
export function persistedChatIsResting(directory: string, id: string): boolean {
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
  } catch {
    return false;
  }
}
