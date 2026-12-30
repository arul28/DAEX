import React from "react";
import { AppleLogo, Cloud } from "@phosphor-icons/react";
import { isMacRuntimeTarget } from "../../../lib/platform";
import { isWebClientMode } from "../../../lib/webClientMode";
import { adeCloudEnabled } from "../../../state/cloudAccess";
import { useSettingsMachineScope } from "../SettingsMachineScope";
import { isStandaloneSettings } from "../settingsManifest";
import { useMachineFacts, type MachineFacts } from "../machines/machineFacts";
import { useSettingsMachines } from "../machines/settingsMachinesContext";
import { SettingsLead } from "../primitives";
import { SkyWindow } from "../art/SettingsSky";
import { AppleDevState } from "../art/DevToolsArt";
import { AppleDefaultsSection } from "./DefaultComputerRow";
import { AppleToolsSection } from "./AppleToolsSection";
import { useDevToolsStorage } from "./useDevToolsStorage";
import { BRAND } from "../../../../shared/brand";

/**
 * The machine half of Settings › iPhone simulators, for the machine picked in
 * the page title (`?machine=`). A Mac shows its Xcode, simulators, runtimes and
 * build data. Any other machine says the simulator needs a Mac and offers the
 * DAEX Cloud iPhone and the person's own Macs instead, so a Windows laptop
 * never meets an empty page or an error. The default computers show on both.
 */

type MachineKind = "mac" | "other" | "unknown";

/**
 * Whether the page's machine is a Mac. This computer answers for itself; the
 * hosted web client's browser is not the machine, so there and for a machine
 * whose facts have not arrived the answer is "unknown" and the brain decides
 * (its build-data read says `supported: false` off a Mac).
 */
function machineKind(isThisMachine: boolean, fact: MachineFacts | undefined): MachineKind {
  if (isWebClientMode()) return "unknown";
  if (isThisMachine) return isMacRuntimeTarget() ? "mac" : "other";
  if (!fact || fact.platform === "unknown") return "unknown";
  return fact.platform === "mac" ? "mac" : "other";
}

export function AppleMachineSection() {
  const scope = useSettingsMachineScope();
  const { machines, machineNames, openMachine, openTab } = useSettingsMachines();
  const facts = useMachineFacts(machines, null);
  const kind = machineKind(scope.isThisMachine, facts.get(scope.machineId));
  const machine = machines.find((entry) => entry.machineId === scope.machineId) ?? null;
  // The person's other Macs this page can reach: online, with a copy of this project.
  const macs = machines
    .filter((entry) => entry.machineId !== scope.machineId && entry.online && entry.hasRepo && facts.get(entry.machineId)?.platform === "mac")
    .map((entry) => ({ id: entry.machineId, name: machineNames.get(entry.machineId) ?? entry.machineName }));
  const needsMac = (
    <>
      <NeedsMacLead
        machineName={scope.isThisMachine ? "This computer" : scope.machineName}
        macs={macs}
        onPickMac={(id) => openMachine(id, "apple")}
        onOpenCloud={adeCloudEnabled() ? () => openTab("ade-cloud") : null}
      />
      <AppleDefaultsSection />
    </>
  );

  if (kind === "other") return needsMac;
  if (!scope.target) {
    const offline = Boolean(machine && !machine.online);
    const standalone = !offline && isStandaloneSettings();
    const fact = offline
      ? `${scope.machineName} is offline`
      : standalone
        ? "Open a project to manage simulators"
        : `${scope.machineName} has no copy of this project`;
    const sub = offline
      ? "Its simulators show here when it is back."
      : standalone
        ? "Xcode, simulators, runtimes and build data are managed once a project is open."
        : "Its simulators can't be read from here without a copy of this project.";
    return (
      <>
        <div id="apple-xcode" data-settings-anchor="apple-xcode" className="ade-dev-lead-wrap">
          <SettingsLead
            tone="slate"
            window={<SkyWindow at="26% 42%"><AppleDevState state="dim" kind="device" /></SkyWindow>}
            fact={fact}
            sub={sub}
          />
        </div>
        <AppleDefaultsSection />
      </>
    );
  }
  return (
    <AppleMachineTools
      machineName={scope.isThisMachine ? "this Mac" : scope.machineName}
      confirmMac={kind === "unknown"}
      needsMac={needsMac}
    />
  );
}

function AppleMachineTools({ machineName, confirmMac, needsMac }: { machineName: string; confirmMac: boolean; needsMac: React.ReactNode }) {
  const scope = useSettingsMachineScope();
  const storage = useDevToolsStorage({ pin: scope.pin, apple: true, android: false });
  if (confirmMac) {
    // Not known to be a Mac: wait for the brain's answer instead of flashing errors from a Windows box.
    const answer = storage.buildData.data;
    if (answer?.supported === false) return <>{needsMac}</>;
    if (!answer && !storage.buildData.error) {
      return (
        <div id="apple-xcode" data-settings-anchor="apple-xcode" className="ade-dev-lead-wrap">
          <SettingsLead
            tone="slate"
            window={<SkyWindow at="26% 42%"><AppleDevState state="loading" kind="device" /></SkyWindow>}
            fact="Checking Xcode…"
            sub={`Reading simulator tools on ${machineName}…`}
          />
        </div>
      );
    }
  }
  return <AppleToolsSection storage={storage} pin={scope.pin} machineName={machineName} />;
}

function NeedsMacLead({
  machineName,
  macs,
  onPickMac,
  onOpenCloud,
}: {
  machineName: string;
  macs: Array<{ id: string; name: string }>;
  onPickMac: (id: string) => void;
  onOpenCloud: (() => void) | null;
}) {
  // Standalone Settings has no Defaults section to point at.
  const choose = isStandaloneSettings() ? "Use" : "Under Defaults, choose";
  const offer = `${choose} one of your Macs${onOpenCloud ? ` or ${BRAND.CLOUD_NAME} iPhone` : ""} for iPhone work.`;
  const hasActions = Boolean(onOpenCloud || macs.length);
  return (
    <div id="apple-xcode" data-settings-anchor="apple-xcode" className="ade-dev-lead-wrap">
      <SettingsLead
        tone="slate"
        window={<SkyWindow at="26% 42%"><AppleDevState state="dim" kind="device" /></SkyWindow>}
        fact="The iOS Simulator runs on a Mac"
        sub={`${machineName} can't run Xcode. ${offer}`}
        action={hasActions ? (
          <>
            {onOpenCloud ? (
              <button type="button" className="ade-modern-btn" data-tone="primary" onClick={onOpenCloud}>
                <Cloud size={13} />
                {BRAND.CLOUD_NAME} iPhone
              </button>
            ) : null}
            {macs.map((mac) => (
              <button
                key={mac.id}
                type="button"
                className="ade-modern-btn"
                data-variant={onOpenCloud ? "ghost" : undefined}
                onClick={() => onPickMac(mac.id)}
                title={`Show ${mac.name}'s simulators`}
              >
                <AppleLogo size={13} weight="fill" />
                {mac.name}
              </button>
            ))}
          </>
        ) : undefined}
      />
    </div>
  );
}
