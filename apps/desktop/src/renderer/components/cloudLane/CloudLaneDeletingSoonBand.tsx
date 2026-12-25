import { useState, type CSSProperties } from "react";
import { Clock } from "@phosphor-icons/react";
import { useCloudAccount } from "../../state/cloudAccountStore";
import { useAdeCloudLaneComputers } from "../../state/adeCloudLaneIndex";
import { keepCloudComputer } from "./CloudLaneHeaderButton";
import { CloudIdleDeletingBanner } from "./cloudIdleDeleting";
import { CloudIdleHeldBanner, heldIdleEntry } from "./cloudIdleHeld";
import { cloudQueueSizeLabel } from "./cloudLanesWithoutComputer";
import type { CloudIdleCleanupEntry } from "../../../shared/adeCloud";
import { BRAND } from "../../../shared/brand";

/**
 * Why the lane's computer goes. On Free a timer wakes the computer and is
 * still not use: without that, a daily schedule makes the first words look
 * wrong. The lost files are named in the list; that some are lost is said here.
 */
function whyWords(due: CloudIdleCleanupEntry, scout: boolean): string {
  const unused = due.timersDontCount
    ? `You haven't used it lately, and ${scout ? "scheduled routines" : "schedules"} don't count on Free.`
    : "It isn't being used.";
  return scout ? unused : `${unused} Files git ignores, such as .env, won't be kept.`;
}

/**
 * One band inside a cloud lane's chat, or the chat of a scout with its own
 * cloud computer (`scout`), while the idle cleanup warned about its
 * computer, with Keep it. Read from the account the chat header already reads
 * (`useCloudAccount().dueForDeletion`), so there is no read of its own. The
 * Work and Lanes rows of the lane say "Deleting soon" (`useCloudLaneRowNotes`).
 * A computer kept after a failed save gets the shared hold banner, with "Why?"
 * and "Delete anyway". Keep it and the delete are account level, by the
 * computer's ADE Cloud id: no pin.
 */
export function CloudLaneDeletingSoonBand({ laneId, scout = null, style }: {
  laneId: string | null;
  scout?: { instanceId: string; name: string } | null;
  style?: CSSProperties;
}) {
  const { computers } = useAdeCloudLaneComputers();
  const account = useCloudAccount();
  const [keeping, setKeeping] = useState(false);
  const lane = !scout && laneId ? computers.find((entry) => entry.laneId === laneId) ?? null : null;
  const computer = scout ?? (lane ? { instanceId: lane.instanceId, name: lane.laneName || "this lane" } : null);
  const due = computer ? account?.dueForDeletion?.find((entry) => entry.instanceId === computer.instanceId) ?? null : null;
  if (!computer || !due) return null;
  const canKeep = Boolean(window.ade?.cloud?.keepIdleComputer);
  const keep = () => {
    if (keeping) return;
    setKeeping(true);
    const otherWay = scout
      ? `Send ${scout.name} a message to keep it.`
      : "Send a message in the lane to keep it.";
    void keepCloudComputer(computer.instanceId, `${computer.name}'s computer`, otherWay).finally(() => setKeeping(false));
  };
  const now = Date.now();
  const held = heldIdleEntry(due);
  if (held) {
    return (
      <CloudIdleHeldBanner
        id="cloud-lane-deleting-soon"
        entry={held}
        now={now}
        icon={<Clock size={13} weight="bold" />}
        style={style}
        keep={canKeep ? { busy: keeping, onClick: keep } : null}
      />
    );
  }
  return (
    <CloudIdleDeletingBanner
      id="cloud-lane-deleting-soon"
      subject={scout ? `This ${BRAND.BOT_NOUN}'s cloud computer` : "This lane's cloud computer"}
      entry={due}
      now={now}
      why={whyWords(due, scout != null)}
      scout={scout != null}
      // The size a message after the delete starts its new computer at (`cloudQueueSizeLabel`).
      after={scout ? "Your next message makes a new computer." : `Your next message makes a new computer at ${cloudQueueSizeLabel(account)}.`}
      keep={canKeep ? { busy: keeping, onClick: keep } : null}
      style={style}
    />
  );
}
