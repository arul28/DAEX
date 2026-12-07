import { useSessionBackgroundSetup } from "../../state/chatLaunchStore";
import { LaneBackgroundSetupChip } from "../lanes/LaneBackgroundSetupPill";

/**
 * A chip on the composer's top edge while the chat's lane template still runs
 * background steps after the agent started, or after one failed. Nothing once
 * they all completed: success stays quiet.
 */
export function ChatBackgroundSetupChip({ sessionId }: { sessionId: string | null | undefined }) {
  const setup = useSessionBackgroundSetup(sessionId);
  return setup ? <LaneBackgroundSetupChip setup={setup} /> : null;
}
