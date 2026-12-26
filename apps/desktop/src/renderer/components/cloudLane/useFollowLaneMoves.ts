import { useEffect, useState } from "react";
import type { OpenProjectBinding } from "../../../shared/types/core";
import { followSessionToMachine } from "../../lib/otherMachineNavigation";
import { useAdeCloudLaneComputers } from "../../state/adeCloudLaneIndex";
import { rememberCloudConnectionTarget } from "../../state/cloudSavedChats";
import { requestCrossMachineLanesForMachine } from "../../state/crossMachineLanes";
import { useRemoteConnectionSnapshot } from "../../state/projectMachines";
import { forgetWorkPtyLaunchPin } from "../terminals/cliLaunch";
import { sameMachineKey } from "../../../shared/machineAddress";
import { savedChatsMachineKey } from "../../../shared/cloudSavedChats";

/**
 * Contract C3 for an open chat: when its cloud lane's computer changes (a
 * move, a new computer), Work reopens the chat on the new computer once that
 * computer lists it. Same chat id, same lane id; the pane's pin, and so its
 * tools, then come from the new computer's row. Looking opens no connection
 * unless a live move just finished while this chat was open.
 *
 * Two ways it notices:
 * - the move event (`window.ade.cloud.onLaneMoved`), live;
 * - the lane index, for a move made while this window was closed or on
 *   another desktop: the pin names a computer that the lane is no longer on,
 *   or a connection this desktop has since forgotten.
 *
 * It reads nothing of its own: the index is filled by reads ADE already makes.
 */
export function useFollowLaneMoves(args: {
  sessionId: string | null;
  laneId: string | null;
  pin: OpenProjectBinding | null;
}): void {
  const { sessionId, laneId } = args;
  const pinTarget = args.pin?.kind === "remote" ? args.pin.targetId : null;
  const { computers } = useAdeCloudLaneComputers();
  // The lane's computer now. Only a cloud lane's chat follows anything.
  const current = laneId ? computers.find((computer) => computer.laneId === laneId) ?? null : null;
  // Only a chat on a cloud lane listens for moves.
  const isCloudLane = current != null;
  // A saved chat's stand-in pin (`cloud-saved:<machine key>`) names its machine itself.
  const standInKey = savedChatsMachineKey(pinTarget);
  const { snapshot, loaded } = useRemoteConnectionSnapshot(Boolean(current && pinTarget && !standInKey));
  // The machine the chat's pin reaches, by its saved connection.
  const pinConnection = pinTarget && !standInKey
    ? snapshot?.connections.find((connection) => connection.target.id === pinTarget) ?? null
    : null;
  const pinMachineKey = standInKey ?? pinConnection?.target.pairedMachine?.machineKey ?? null;
  // The snapshot lists every saved connection: a pin to one it no longer has
  // (forgotten when the lane moved, before this pane mounted) reaches nothing,
  // so the lane's computer now is where the chat goes.
  const pinGone = Boolean(pinTarget && !standInKey && loaded && snapshot && !pinConnection);
  const movedTo = current?.machineKey && (pinGone || (pinMachineKey && !sameMachineKey(current.machineKey, pinMachineKey)))
    ? current.machineKey
    : null;

  // The live move event names the new computer before the index is read again.
  const [eventTo, setEventTo] = useState<{ machineKey: string; live: boolean } | null>(null);
  useEffect(() => {
    setEventTo(null);
    if (!sessionId || !laneId || !isCloudLane) return;
    return window.ade.cloud?.onLaneMoved?.((move) => {
      if (move.laneId !== laneId || !move.to.machineKey) return;
      const newMachineKey = move.to.machineKey;
      // Drop any sticky launch pin to the replaced computer immediately so Work
      // re-routes to the new machine as soon as its slice refreshes.
      forgetWorkPtyLaunchPin({ id: sessionId, sessionId });
      setEventTo({ machineKey: newMachineKey, live: true });
      void window.ade.remoteRuntime?.getConnectionSnapshot?.().then((snap) => {
        const nextConn = snap?.connections.find((conn) =>
          sameMachineKey(conn.target.pairedMachine?.machineKey, newMachineKey));
        if (!nextConn) return;
        rememberCloudConnectionTarget(nextConn.target.id, newMachineKey);
        requestCrossMachineLanesForMachine(nextConn.target.id);
      }, () => undefined);
    }) ?? undefined;
  }, [sessionId, laneId, isCloudLane]);

  // One follow per move, whichever told first.
  const liveMove = Boolean(eventTo && !sameMachineKey(eventTo.machineKey, pinMachineKey));
  const followTo = movedTo ?? (liveMove ? eventTo!.machineKey : null);
  useEffect(() => {
    if (!sessionId || !followTo) return;
    forgetWorkPtyLaunchPin({ id: sessionId, sessionId });
    // A live move just finished while this chat is open: connect so the new
    // computer's sessions populate immediately; an older move stays passive so
    // looking at a resting chat never wakes it.
    return followSessionToMachine(sessionId, followTo, { connect: liveMove });
  }, [sessionId, laneId, followTo, liveMove]);
}
