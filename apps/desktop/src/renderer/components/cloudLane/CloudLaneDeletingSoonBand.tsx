import { useState, type CSSProperties } from "react";
import { Clock } from "@phosphor-icons/react";
import { useCloudAccount } from "../../state/cloudAccountStore";
import { useAdeCloudLaneComputers } from "../../state/adeCloudLaneIndex";
import { Banner } from "../ui/notice";
import { keepCloudComputer } from "./CloudLaneHeaderButton";
import { CloudIdleHeldBanner, heldIdleEntry } from "./cloudIdleHeld";
import { cloudQueueSizeLabel } from "./cloudLanesWithoutComputer";
import { idleCleanupWhen, type CloudIdleCleanupEntry } from "../../../shared/adeCloud";
import { BRAND } from "../../../shared/brand";

/**
 * "This lane's cloud computer is deleted in 1 day" ("in 5 hours" near the end:
 * `idleCleanupWhen`, as the emails say it), and what happens after: its work is saved in ADE Cloud (never pushed;
 * files git ignores are not),
 * and the size is the one a message after the delete starts its new computer
 * at (`cloudQueueSizeLabel`).
 */
function deletingSoonWords(due: CloudIdleCleanupEntry, now: number, sizeLabel: string, scout: boolean): { title: string; detail: string } {
  const when = `is ${idleCleanupWhen(due.deletesAt, now)}`;
  // On Free a timer wakes the computer and is still not use: without this, a daily schedule makes the first sentence look wrong.
  const unused = due.timersDontCount
    ? `You haven't used it lately, and ${scout ? "scheduled routines" : "schedules"} don't count on Free.`
    : "It isn't being used.";
  if (scout) {
    return {
      title: `This ${BRAND.BOT_NOUN}'s cloud computer ${when}`,
      detail: `${unused} Its memory, skills and routines stay in your ${BRAND.NAME} account. Your next message makes a new computer.`,
    };
  }
  return {
    title: `This lane's cloud computer ${when}`,
    detail: `${unused} Its work that isn't on GitHub is saved in ${BRAND.CLOUD_NAME} first, and the lane and its chats stay. `
      + "Files git ignores, such as .env, aren't saved. "
      + `Your next message makes a new computer at ${sizeLabel}.`,
  };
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
  const words = deletingSoonWords(due, now, cloudQueueSizeLabel(account), scout != null);
  return (
    <Banner
      layout="inline"
      style={style}
      model={{
        id: "cloud-lane-deleting-soon",
        tone: "warning",
        icon: <Clock size={13} weight="bold" />,
        title: words.title,
        detail: words.detail,
        actions: canKeep ? [{ label: "Keep it", onClick: keep, busy: keeping }] : [],
      }}
    />
  );
}
