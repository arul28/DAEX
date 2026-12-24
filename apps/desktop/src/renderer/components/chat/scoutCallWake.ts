import { create } from "zustand";
import { WOKEN_MACHINE_STILL_STARTING } from "../../../shared/wokenMachine";
import { showToast } from "../app/toast/toastStore";
import { PENDING_VOICE_CALL_TTL_MS, requestPendingVoiceCall, takePendingVoiceCall } from "./pendingVoiceCallRequests";

/**
 * Calls that wait for a Scout's sleeping DAEX Cloud computer, by Scout id.
 *
 * Kept outside the chat pane: the page builds a new pane once the computer is
 * up, and that one starts the call from the pending request. Until then nothing
 * takes the microphone.
 */
type ScoutCallWake = {
  name: string;
  awake: boolean;
  agreedOtherWindowSessionId?: string | null;
  offSuspend?: () => void;
};

export const useScoutCallWakes = create<Record<string, ScoutCallWake | undefined>>(() => ({}));

/** The call started, or the person no longer wants it. */
export function endScoutCallWake(botId: string): void {
  const existing = useScoutCallWakes.getState()[botId];
  if (!existing) return;
  existing.offSuspend?.();
  useScoutCallWakes.setState({ [botId]: undefined });
}

export async function wakeScoutForCall(args: {
  botId: string;
  name: string;
  machineKey: string;
  agreedOtherWindowSessionId?: string | null;
}): Promise<void> {
  const { botId, name, machineKey, agreedOtherWindowSessionId = null } = args;
  if (useScoutCallWakes.getState()[botId]) return;
  // Screen lock, OS sleep or sign-out cancels the pending dialing intent while
  // letting the cloud computer itself finish waking.
  const offSuspend = window.ade?.voice?.onSystemSuspend?.(() => {
    endScoutCallWake(botId);
    takePendingVoiceCall({ kind: "bot", botId });
  });
  const wake: ScoutCallWake = { name, awake: false, agreedOtherWindowSessionId, offSuspend };
  useScoutCallWakes.setState({ [botId]: wake });
  const current = () => useScoutCallWakes.getState()[botId] === wake;

  // One connect: it wakes the computer and gives up by itself after some minutes.
  const failure = await window.ade.machines.connect(machineKey)
    .then((result) => (result.ok ? null : result.message), () => "");
  if (!current()) return;
  if (failure !== null) {
    endScoutCallWake(botId);
    showToast({
      title: `${name} could not take the call`,
      message: !failure || failure.includes(WOKEN_MACHINE_STILL_STARTING)
        ? "Its computer is still waking up. Call again in a few minutes."
        : failure,
      tone: "error",
    });
    return;
  }
  const awake: ScoutCallWake = { name, awake: true, agreedOtherWindowSessionId, offSuspend };
  useScoutCallWakes.setState({ [botId]: awake });
  requestPendingVoiceCall({ kind: "bot", botId });
  window.setTimeout(() => {
    if (useScoutCallWakes.getState()[botId] === awake) endScoutCallWake(botId);
  }, PENDING_VOICE_CALL_TTL_MS);
}
