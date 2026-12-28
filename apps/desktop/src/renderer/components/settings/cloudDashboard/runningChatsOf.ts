import type { CloudLaneMachine } from "../../../../shared/cloudLaneLaunch";
import { sameMachineKey } from "../../../../shared/machineAddress";
import { captureError } from "../../../../shared/sentry/capture";
import type { OpenProjectBinding } from "../../../../shared/types/core";
import { getSessionAuthoritativeCoalesced, listSessionsCached, WORK_SESSION_LIST_QUERY } from "../../../lib/sessionListCache";
import { rootAppStoreApi, type CrossMachineMachineLanes } from "../../../state/appStore";

/** A computer that dropped out can hold its answer back: a click doesn't wait for it longer than this. */
const READ_LIMIT_MS = 4_000;

/**
 * How many chats run a turn on a computer, asked at the click: its lane's, or
 * for a borrowed one the chat (legacy) or the real lane (lane-owned runner)
 * that borrowed it, on whichever computer that chat or lane lives. Null when
 * no connected computer answers for them: what runs is then unknown, never none.
 */
export async function runningChatsOf(machine: CloudLaneMachine): Promise<number | null> {
  const state = rootAppStoreApi.getState();
  const online = Object.values(state.crossMachineLanesByMachineId).filter((slice) => slice.online);
  const { runnerChatId, runnerLaneId } = machine;
  const laneId = machine.lane?.laneId;
  const reads = runnerLaneId
    ? bindingsOf(state.projectBinding, online).map((binding) => laneRunning(runnerLaneId, binding))
    : runnerChatId
      ? bindingsOf(state.projectBinding, online).map((binding) => chatRunning(runnerChatId, binding))
      : laneId
        ? bindingsOf(state.projectBinding, online.filter((slice) => sameMachineKey(slice.accountMachineKey, machine.machineKey))).map((binding) => laneRunning(laneId, binding))
        : [];
  const answers = await Promise.all(reads.map((read) => Promise.race([
    read.catch((error: unknown) => {
      captureError(error, { fingerprint: ["cloud-dashboard", "running-chats-read"], level: "warning", handled: true });
      return null;
    }),
    new Promise<null>((resolve) => { window.setTimeout(() => resolve(null), READ_LIMIT_MS); }),
  ])));
  const known = answers.filter((count) => count != null);
  return known.length ? Math.max(...known) : null;
}

/** The project in front, then the same repository on the connected computers. */
function bindingsOf(front: OpenProjectBinding | null, slices: readonly CrossMachineMachineLanes[]): OpenProjectBinding[] {
  const bindings = [front, ...slices.map((slice) => slice.binding)].filter((binding) => binding != null);
  return [...new Map(bindings.map((binding) => [binding.key, binding])).values()];
}

async function chatRunning(chatId: string, binding: OpenProjectBinding): Promise<number | null> {
  const session = await getSessionAuthoritativeCoalesced(chatId, binding);
  return session && !session.cloudSavedCopy ? Number(session.runtimeState === "running") : null;
}

/** Null when that project doesn't list the lane: it says nothing of it then. */
async function laneRunning(laneId: string, binding: OpenProjectBinding): Promise<number | null> {
  const sessions = (await listSessionsCached(WORK_SESSION_LIST_QUERY, { force: true }, binding)).filter((session) => session.laneId === laneId && !session.cloudSavedCopy);
  return sessions.length ? sessions.filter((session) => session.runtimeState === "running").length : null;
}
