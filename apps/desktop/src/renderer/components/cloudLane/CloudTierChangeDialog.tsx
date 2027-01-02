import { useMemo, useState } from "react";
import { cloudCatalogOf } from "../../../shared/adeCloud";
import type { CloudLaneMachine } from "../../../shared/cloudLaneLaunch";
import { cloudAllSizes, cloudTierOfMachine, type CloudSizeId } from "../../../shared/cloudTiers";
import { useCloudMachines } from "../remoteTargets/useCloudMachines";
import { Dialog } from "../ui/dialog";
import { Banner } from "../ui/notice";
import { CloudTierChangeCard } from "./CloudTierChangeCard";
import { tierChangeComputerOf } from "./cloudTierChangeFacts";
import { BRAND } from "../../../shared/brand";

/**
 * A person's tier change for one cloud lane, from the dashboard or the chat's
 * ADE Cloud chip: the tier-change card with the size picker (with
 * `initialMode` "disk", a disk grow at the size it has). Once it starts,
 * the dialog closes and the change shows where it doesn't hold the app: the
 * corner panel (`CloudLaneJobsSlideOut`), the lane's row on the dashboard and
 * the card in its chat. Reads the account's computers from the one shared
 * read while open (no read of its own, no wake).
 */
/** What the size dialog shows: every size, or the disk at the size it has (Grow disk). */
export type CloudSizeDialogMode = "size" | "disk";

export function CloudTierChangeDialog({
  instanceId,
  laneName,
  onClose,
  initialMode = "size",
}: {
  instanceId: string;
  laneName: string;
  onClose: () => void;
  /** "disk" (Grow disk): the disk at the size it has, with the sizes a link away. */
  initialMode?: CloudSizeDialogMode;
}) {
  // Grow disk opens on the disk; its "Pick a bigger size" turns the dialog into the size change (one mode, owned here).
  const [mode, setMode] = useState<CloudSizeDialogMode>(initialMode);
  // The size picked is of the other kind: the change is a move, and the title says so.
  const [moving, setMoving] = useState(false);
  const machines = useCloudMachines(true);
  const result = machines.result?.state === "ok" ? machines.result : null;
  const read = result?.machines.find((entry) => entry.instanceId === instanceId) ?? null;
  // The last answer that had this computer: a later failed or partial read (on focus) keeps the card's facts.
  const [kept, setKept] = useState<{ machine: NonNullable<typeof read>; account: NonNullable<typeof result>["account"] } | null>(null);
  if (read && result && (kept?.machine !== read || kept.account !== result.account)) setKept({ machine: read, account: result.account });
  const machine = read ?? kept?.machine ?? null;
  const account = result?.account ?? kept?.account ?? null;
  const fromSizeId = useMemo<CloudSizeId | null>(
    () => (machine ? cloudTierOfMachine(machine, cloudAllSizes(cloudCatalogOf(account)))?.id ?? null : null),
    [account, machine],
  );
  const laneOnCloud = Boolean(
    machine?.runnerLaneId
    && result?.machines.some((entry) => (entry as CloudLaneMachine).lane?.laneId === machine.runnerLaneId),
  );
  const computer = useMemo(() => (machine ? tierChangeComputerOf(machine, Date.now(), { laneOnCloud }) : null), [laneOnCloud, machine]);
  // The list answered without this computer: DAEX Cloud out of reach, or the computer gone. A list that
  // couldn't read the computers (`computersUnread`, the web) is out of reach for Grow disk, which needs its
  // disk; a size change still opens (it reads the computer itself, as before).
  const listUnread = result?.computersUnread === true;
  const unreachable = machines.result != null && (result == null || (listUnread && mode === "disk"));
  const gone = result != null && !listUnread && machine == null;
  // Once the card has shown, a later read (on focus) never takes it away mid-change.
  const [cardShown, setCardShown] = useState(false);
  const showCard = cardShown || (!unreachable && !gone);
  if (showCard && !cardShown && machines.result != null) setCardShown(true);

  return (
    <Dialog
      open
      onOpenChange={(open) => { if (!open) onClose(); }}
      title={mode === "disk" ? `Grow the disk of ${laneName}` : moving ? `Move ${laneName} to a new computer` : `Change the size of ${laneName}`}
      size="md"
      actions={[]}
    >
      {!showCard && unreachable ? (
        <Banner
          layout="inline"
          model={{
            id: "cloud-size-dialog-unreachable",
            tone: "error",
            title: `${BRAND.NAME} can't reach ${BRAND.CLOUD_NAME} from here right now.`,
            detail: "Try again in a moment.",
            report: { surface: "cloud_tier_change" },
          }}
        />
      ) : !showCard ? (
        <p className="adecl-muted" role="status">{BRAND.NAME} can&apos;t find this computer on {BRAND.CLOUD_NAME} any more.</p>
      ) : (
        <CloudTierChangeCard
          // A new mode starts clean: no disk pick or error carried over from the other.
          key={mode}
          facts={{ laneName, instanceId, fromSizeId, toSizeId: null, reason: null }}
          account={account}
          computer={computer}
          pickable
          headless
          className="adecl-tier-dialog"
          onMoveChange={setMoving}
          diskOnly={mode === "disk"}
          onShowSizes={() => setMode("size")}
          onStarted={onClose}
          onNotNow={onClose}
        />
      )}
    </Dialog>
  );
}
