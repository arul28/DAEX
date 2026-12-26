import type { ReactNode } from "react";
import { useSearchParams } from "react-router-dom";
import { THIS_MACHINE_NAME } from "../../../../shared/machineIdentity";
import type { ProjectMachine } from "../../../state/projectMachines";
import { YourMacsCard } from "../../account/YourMacsCard";
import { useAutoUpdateSnapshot } from "../../app/useAutoUpdateSnapshot";
import { UpdateTrackChip } from "../../app/ChannelBadge";
import { MachineAvatar, machineFormFactor } from "../../remoteTargets/MachineIdentity";
import { SkyTile, SkyWindow } from "../art/SettingsSky";
import { SettingsLead } from "../primitives";
import type { SettingsMachinePage } from "../SettingsMachinesNav";
import { useSlowLinkWords } from "./ComputerRows";
import { useComputerUpdate } from "./computerUpdate";
import { useMachineFacts, type MachineFacts } from "./machineFacts";
import { useSettingsMachines } from "./settingsMachinesContext";
import { useThisComputerFacts } from "./useThisComputerFacts";
import { MachineSettings } from "./MachineSettings";
import { machineLabelForMachine, useAdeCloudLaneComputers, type AdeCloudLaneComputer } from "../../../state/adeCloudLaneIndex";
import "./machinesPage.css";
import { BRAND } from "../../../../shared/brand";

/**
 * Settings → Your computers: every computer in one list, this one first. One
 * opens to its own page: everything Settings knows or can change about it.
 */
export function MachinesPage({ machine }: { machine: SettingsMachinePage | null }) {
  const [searchParams] = useSearchParams();
  const detail = searchParams.get("machine");
  // A machine this window doesn't know opens the list, never another machine's page.
  return machine && machine.machineId === detail ? <MachineDetail scope={machine} /> : <YourMacsCard />;
}

/**
 * This computer by its device name; an ADE Cloud computer as "ADE Cloud";
 * any other machine by its name; two that share a name told apart (`names`).
 */
function machineDisplayName(
  machine: ProjectMachine,
  names: ReadonlyMap<string, string>,
  thisMachineName: string | null,
  laneComputers: readonly AdeCloudLaneComputer[],
): string {
  const shown = names.get(machine.machineId);
  if (shown) return shown;
  if (machine.isThisMachine) return thisMachineName ?? THIS_MACHINE_NAME;
  return machineLabelForMachine({ hostname: machine.hostname, machineKey: machine.machineId, name: machine.machineName }, laneComputers);
}

/**
 * One computer's page: who it is and its update, then everything Settings can
 * change about it (`MachineSettings`). Its controls act through the page's
 * machine scope (the pin Settings built for it), so each one reaches this
 * computer and no other.
 */
function MachineDetail({ scope }: { scope: SettingsMachinePage }) {
  const { machines, machineNames, thisMachineName } = useSettingsMachines();
  const { computers: laneComputers } = useAdeCloudLaneComputers();
  const update = useAutoUpdateSnapshot();
  const machine = machines.find((candidate) => candidate.machineId === scope.machineId) ?? null;
  const facts = useMachineFacts(machine ? [machine] : [], update.currentVersion || null);
  const local = useThisComputerFacts();
  const fact = machine ? facts.get(machine.machineId) : undefined;
  const name = machine ? machineDisplayName(machine, machineNames, thisMachineName, laneComputers) : scope.machineName;
  const offline = !scope.online && !scope.isThisMachine;
  const slowLink = useSlowLinkWords(scope.isThisMachine ? null : scope.machineId);
  const hero = (update: { words: string; bad: boolean; action: ReactNode } | null) => (
    <SettingsLead
      window={(
        <SkyWindow at="50% 68%">
          <SkyTile size={76}>
            <MachineAvatar colorKey={fact?.colorKey ?? scope.machineId} name={name} platform={fact?.platform ?? "unknown"} formFactor={machineFormFactor({ name })} size={76} dimmed={offline} />
          </SkyTile>
        </SkyWindow>
      )}
      fact={(
        <span className="ade-mx-hero-title" data-ph-mask="">
          <span>{name}</span>
          {scope.isThisMachine ? <span className="kit-tag">{THIS_MACHINE_NAME}</span> : null}
          {fact ? <UpdateTrackChip track={fact.track} /> : null}
        </span>
      )}
      sub={(
        <span className="ade-mx-hero-sub">
          <span className="kit-dot" data-state={offline ? undefined : "ok"} aria-hidden />
          {[offline ? "Offline" : "Online", ...slowLink, fact?.versionLabel ? `${BRAND.NAME} ${fact.versionLabel}` : null].filter(Boolean).join(", ")}
        </span>
      )}
      action={update?.action}
    >
      {update?.words ? <div className="ade-mx-hero-why" data-bad={update.bad ? "true" : undefined} role="status">{update.words}</div> : null}
    </SettingsLead>
  );
  return (
    <div className="ade-mx">
      {machine ? <WithUpdate machine={machine} name={name} fact={fact}>{hero}</WithUpdate> : hero(null)}

      {offline ? (
        // An offline computer still shows what Settings knows; its controls
        // come back when it does.
        <div className="ade-mx-quiet">You can change its settings when it is online again.</div>
      ) : null}
      <MachineSettings scope={scope} machine={machine} name={name} fact={fact} local={local} />
    </div>
  );
}

/** Its update: what is ready, why it waits, and the one button. */
function WithUpdate({ machine, name, fact, children }: {
  machine: ProjectMachine;
  name: string;
  fact: MachineFacts | undefined;
  children: (update: { words: string; bad: boolean; action: ReactNode }) => ReactNode;
}) {
  const update = useComputerUpdate({ machine, name, fact });
  return children({
    words: [update.target ? `${update.target} is ready` : null, update.status?.message ?? null].filter(Boolean).join(". "),
    bad: update.status ? !update.status.ok : false,
    action: update.action,
  });
}
