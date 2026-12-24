import { useMemo, type ReactNode } from "react";
import { CaretRight } from "@phosphor-icons/react";
import { THIS_MACHINE_NAME } from "../../../../shared/machineIdentity";
import { cloudHoursShownMilli } from "../../../../shared/adeCloud";
import { cloudUnitWords } from "../../../../shared/cloudUnitWords";
import { formatStorageBytes } from "../../../../shared/formatting";
import { useLinkRoundTripMs, useSlowLinkActive, type ProjectMachine } from "../../../state/projectMachines";
import { useMachinePlacementPreferences } from "../../../state/machinePlacement";
import { useMachineStatsMap, type MachineStatsRequest } from "../../../state/machineStats";
import { useAdeCloudLaneComputers } from "../../../state/adeCloudLaneIndex";
import { useAdeCloudAccess } from "../../../state/cloudAccess";
import { useCloudAccount } from "../../../state/cloudAccountStore";
import { UpdateTrackChip } from "../../app/ChannelBadge";
import { MachineAvatar, machineFormFactor } from "../../remoteTargets/MachineIdentity";
import { ADE_CLOUD_NAME, CloudMark } from "../../remoteTargets/cloudBrand";
import { adeCloudMachineLine } from "../../remoteTargets/cloudMachineModel";
import { cloudLaneLifeAvailable } from "../../cloudLane/cloudLaneActions";
import { useCloudLanesWithoutComputer } from "../../cloudLane/cloudLaneStores";
import { placementTag } from "../../lanes/machineLoadText";
import { routedPageFor, settingsMachinePageFor } from "../SettingsMachinesNav";
import { useComputerUpdate } from "./computerUpdate";
import type { MachineFacts } from "./machineFacts";
import { powerWords } from "./machineSeams";
import "./machinesPage.css";

/**
 * One computer in the list: its picture and name open its page; its update
 * button and its menu sit beside that, never inside it.
 */
export function ComputerRow({
  avatar,
  name,
  nameTitle,
  tags,
  line,
  dot,
  offline = false,
  aside,
  menu,
  editor,
  note,
  onOpen,
}: {
  avatar: ReactNode;
  name: string;
  nameTitle?: string;
  tags?: ReactNode;
  line?: ReactNode;
  dot?: "ok" | "warn" | "crit";
  offline?: boolean;
  /** Its button, or a short word in the button's place. */
  aside?: ReactNode;
  menu?: ReactNode;
  /** Replaces the name while it is being changed. */
  editor?: ReactNode;
  /** Under the row: what went wrong. */
  note?: ReactNode;
  onOpen?: () => void;
}) {
  const words = (
    <span className="ade-mx-row-id">
      <span className="ade-mx-row-name" data-ph-mask="">
        <span className="ade-mx-row-name-text" title={nameTitle}>{name}</span>
        {tags}
      </span>
      {line ? (
        <span className="ade-mx-row-sub">
          <span className="kit-dot" data-state={dot} aria-hidden />
          <span className="ade-mx-row-sub-text">{line}</span>
        </span>
      ) : null}
    </span>
  );
  return (
    <div className="ade-mx-row" role="listitem" data-offline={offline ? "true" : undefined}>
      {editor ? <div className="ade-mx-row-main">{avatar}{editor}</div> : onOpen ? (
        <button type="button" className="ade-mx-row-main" onClick={onOpen}>{avatar}{words}</button>
      ) : <div className="ade-mx-row-main">{avatar}{words}</div>}
      {editor ? null : <span className="ade-mx-row-aside">{aside}</span>}
      {editor ? null : <span className="ade-mx-row-menu">{menu}</span>}
      {onOpen && !editor ? <CaretRight size={13} className="ade-mx-row-caret" aria-hidden onClick={onOpen} /> : <span className="ade-mx-row-caret" />}
      {note ? <div className="ade-mx-row-note">{note}</div> : null}
    </div>
  );
}

/**
 * "766 ms", "Slow connection" while the link to a paired machine is in
 * slow-connection mode, as the Connections panel says it; nothing otherwise.
 */
export function useSlowLinkWords(targetId: string | null): string[] {
  const slow = useSlowLinkActive(targetId);
  const rttMs = useLinkRoundTripMs(slow ? targetId : null);
  if (!slow) return [];
  return typeof rttMs === "number" ? [`${Math.round(rttMs)} ms`, "Slow connection"] : ["Slow connection"];
}

/**
 * A computer this window can talk to: how it is, what it runs, and why an
 * update waits. Its load is read once, through its own pin.
 */
export function KnownComputerRow({
  machine,
  name,
  fact,
  offlineLine,
  extraTags,
  menu,
  editor,
  onOpen,
}: {
  machine: ProjectMachine;
  name: string;
  fact: MachineFacts | undefined;
  /** What the account says about it while it is off ("Asleep", "Last seen 3 days ago"). */
  offlineLine?: string | null;
  extraTags?: ReactNode;
  menu?: ReactNode;
  editor?: ReactNode;
  onOpen: () => void;
}) {
  const on = machine.online || machine.isThisMachine;
  const update = useComputerUpdate({ machine, name, fact });
  const slowLink = useSlowLinkWords(machine.isThisMachine ? null : machine.machineId);
  const requests = useMemo<MachineStatsRequest[]>(() => {
    if (!machine.online && !machine.isThisMachine) return [];
    const page = routedPageFor(settingsMachinePageFor(machine));
    return page && page.online ? [{ id: machine.machineId, pin: page.pin }] : [];
  }, [machine]);
  const stats = useMachineStatsMap(requests, true).stats.get(machine.machineId) ?? null;
  const { preferenceOf } = useMachinePlacementPreferences();
  const preferenceTag = placementTag({ preference: preferenceOf(fact?.colorKey) });
  const line = on
    ? [
      "Online",
      ...slowLink,
      stats?.cpu.busyPercent != null ? `CPU ${stats.cpu.busyPercent}%` : null,
      stats?.disk ? `${formatStorageBytes(stats.disk.freeBytes, fact?.platform)} free` : null,
      stats?.power?.onBattery ? powerWords(stats.power) : null,
    ]
    : [offlineLine ?? "Offline"];
  return (
    <ComputerRow
      avatar={(
        <MachineAvatar name={name} colorKey={fact?.colorKey ?? machine.machineId} platform={fact?.platform ?? "unknown"} formFactor={machineFormFactor({ name })} size={44} dimmed={!on} />
      )}
      name={name}
      tags={(
        <>
          {machine.isThisMachine ? <span className="kit-tag">{THIS_MACHINE_NAME}</span> : null}
          {fact?.track === "beta" ? <UpdateTrackChip track="beta" /> : null}
          {preferenceTag ? <span className="kit-tag" data-tone={preferenceTag === "Manual only" ? "warn" : undefined} title="How often new work goes to this computer">{preferenceTag}</span> : null}
          {extraTags}
        </>
      )}
      line={(
        <>
          {line.filter(Boolean).join(", ")}
          {update.status?.ok || (on && update.target) ? (
            <span className="ade-mx-row-why">{[on && update.target ? `${update.target} is ready` : null, update.status?.ok ? update.status.message : null].filter(Boolean).join(". ")}</span>
          ) : null}
        </>
      )}
      dot={on ? "ok" : undefined}
      offline={!on}
      aside={on || update.recovery ? update.action : null}
      menu={menu}
      editor={editor}
      note={update.status && !update.status.ok ? <span role="alert">{update.status.message}</span> : null}
      onOpen={onOpen}
    />
  );
}

/**
 * DAEX Cloud as one row, the same as in the Connections panel: its lanes, how
 * many are awake, and the credits left. It opens its own page. Account reads
 * only, so it never wakes a computer.
 */
export function CloudComputersRow({ onOpen }: { onOpen: () => void }) {
  const access = useAdeCloudAccess();
  const { computers, known, readAtMs } = useAdeCloudLaneComputers();
  const kept = useCloudLanesWithoutComputer(cloudLaneLifeAvailable()).lanes;
  const account = useCloudAccount();
  if (access.state === "signed_out") return null;
  const blocked = access.state === "blocked";
  // A list restored from this computer's copy says nothing about which computers run.
  const awake = readAtMs == null
    ? null
    : computers.filter((computer) => computer.state === "running" || computer.state === "starting").length;
  const laneIds = [...computers.map((computer) => computer.laneId), ...kept.map((lane) => lane.laneId)];
  const left = account ? cloudUnitWords(account).short(cloudHoursShownMilli(account)) : null;
  return (
    <ComputerRow
      avatar={<span className="ade-mx-cloud" data-off={blocked ? "true" : undefined} aria-hidden><CloudMark brand size={30} /></span>}
      name={ADE_CLOUD_NAME}
      line={blocked && access.reason ? access.reason : adeCloudMachineLine({ known, laneIds, awake })}
      dot={blocked ? "crit" : awake != null && awake > 0 ? "ok" : undefined}
      offline={blocked}
      aside={left ? `${left} left` : null}
      onOpen={onOpen}
    />
  );
}
