import { useCallback, useEffect, useState, type ReactNode } from "react";
import { ArrowClockwise } from "@phosphor-icons/react";
import type { AppInfo, AutoUpdatePreferences, AutoUpdateSnapshot, UpdateInstallTiming } from "../../../../shared/types";
import { UPDATE_INSTALL_TIMINGS, UPDATE_INSTALL_TIMING_LABELS } from "../../../../shared/updateInstallTiming";
import { updateTrackLabel } from "../../../../shared/updateTrack";
import { BRAND } from "../../../../shared/brand";
import { extractCodeFromMessage, withoutRefusalCode } from "../../../../shared/codedError";
import { captureError } from "../../../../shared/sentry/capture";
import { ipcErrorMessage } from "../../../lib/format";
import { THIS_MACHINE_NAME } from "../../../../shared/machineIdentity";
import { accountMachineDisplayName } from "../../../../shared/accountDirectory";
import type { ProjectMachine } from "../../../state/projectMachines";
import { useAccountStatus } from "../../../lib/account";
import { useAutoUpdateSnapshot } from "../../app/useAutoUpdateSnapshot";
import { updateRestartAction } from "../../app/updateRestartAction";
import { Banner } from "../../ui/notice";
import { ModernRow, SettingsMore, SettingsSegmented } from "../primitives";
import { UpdateTrackControls } from "../UpdateTrackControls";
import { MachineAvatar, machineFormFactor, machinePlatform, type MachinePlatform } from "../../remoteTargets/MachineIdentity";
import { useOtherAccountComputers } from "../machines/accountComputers";
import { useComputerUpdate } from "../machines/computerUpdate";
import { useMachineFacts, type MachineFacts } from "../machines/machineFacts";
import { useSettingsMachines } from "../machines/settingsMachinesContext";
import { updateReadyHere } from "./useComputersWithUpdate";
import { lastCheckedWords, updateWaitingWords } from "./updateWaitingWords";

const TIMING_OPTIONS = UPDATE_INSTALL_TIMINGS.map((value) => ({ value, label: UPDATE_INSTALL_TIMING_LABELS[value] }));

/** What this computer runs, or what is ready and why it waits. */
function versionWords(snapshot: AutoUpdateSnapshot, info: AppInfo | null, checking: boolean): { title: string; hint: string } {
  const running = snapshot.currentVersion || info?.appVersion || "";
  const title = running ? `${BRAND.NAME} ${running}` : BRAND.NAME;
  if (info && !info.isPackaged) return { title, hint: "Development build. Updates are off" };
  const action = updateRestartAction(snapshot);
  if (updateReadyHere(snapshot)) {
    const named = action.switchTo ? `${updateTrackLabel(action.switchTo)} ${snapshot.version}` : snapshot.version;
    return {
      title: `${named} is ready`,
      hint: snapshot.installMode === "manual"
        ? `This computer runs ${running}. Download it to install`
        : updateWaitingWords(snapshot.waitingFor) ?? `This computer runs ${running}`,
    };
  }
  if (snapshot.status === "installing") {
    return { title, hint: action.via === "reload" ? "Reloading to apply the update…" : action.via === "apply" ? "Applying the update…" : "Restarting to apply the update…" };
  }
  if (snapshot.status === "downloading") {
    return { title, hint: `Downloading ${snapshot.version ?? "the update"}${snapshot.progressPercent != null ? `, ${Math.round(snapshot.progressPercent)}%` : ""}` };
  }
  if (checking || snapshot.status === "checking") return { title, hint: "Checking for updates…" };
  if (snapshot.status === "error") return { title, hint: "Can't check for updates right now" };
  return { title, hint: "Up to date" };
}

/** How many computers the list shows before "Show all". */
const COMPUTERS_SHOWN = 6;

/**
 * Updates, for every computer on the account: the two choices (Stable or Beta,
 * and when a downloaded build installs), then each computer with what it runs
 * or what waits there and why, and its one button.
 */
export function UpdatesRows({ info }: { info: AppInfo | null }) {
  const snapshot = useAutoUpdateSnapshot();
  const { status } = useAccountStatus();
  const { machines, openTab } = useSettingsMachines();
  const facts = useMachineFacts(machines, snapshot.currentVersion || null);
  const others = useOtherAccountComputers(machines, facts);
  const [checking, setChecking] = useState(false);
  const isDev = info ? !info.isPackaged : false;
  const busy = checking || snapshot.status === "checking" || snapshot.status === "downloading" || snapshot.status === "installing";

  const check = useCallback(() => {
    setChecking(true);
    void window.ade.updateCheckForUpdates()
      .catch((error: unknown) => captureError(error, { tags: { area: "update_settings", step: "check" }, handled: true }))
      .finally(() => setChecking(false));
  }, []);

  // This one first, then the ones that are on, as on Your computers.
  const rank = (machine: ProjectMachine) => (machine.isThisMachine ? 0 : machine.online ? 1 : 2);
  const known = [...machines].sort((a, b) => rank(a) - rank(b)).slice(0, COMPUTERS_SHOWN);
  const rest = others.slice(0, COMPUTERS_SHOWN - known.length);
  const total = machines.length + others.length;
  const checked = lastCheckedWords(snapshot);
  return (
    <SettingsMore
      title={status.signedIn && total > 1 ? "Updates, on all your computers" : "Updates"}
      aside={isDev ? null : (
        <>
          {checked ? <span className="ade-more-note">{checked}</span> : null}
          <button type="button" className="ade-modern-btn" data-variant="ghost" data-size="sm" disabled={busy} onClick={check}>
            <ArrowClockwise size={12} className={busy ? "motion-safe:animate-spin" : undefined} aria-hidden />
            Check for updates
          </button>
        </>
      )}
    >
      {/* Renders nothing for a build with no track (dev, Alpha). */}
      <UpdateTrackControls snapshot={snapshot} />
      <InstallTimingRow snapshot={snapshot} />
      {known.map((machine) => (
        <ComputerUpdateRow key={machine.machineId} machine={machine} fact={facts.get(machine.machineId)} here={versionWords(snapshot, info, checking)} isDev={isDev} />
      ))}
      {rest.map(({ machine, awake }) => (
        // On the account, but this window never talked to it: nobody told it what runs there.
        <UpdateRow
          key={machine.machineKey}
          name={accountMachineDisplayName(machine) ?? "Computer"}
          art={{ colorKey: machine.machineKey, platform: machinePlatform(machine.platform), on: awake }}
          words={awake ? "Not connected to this computer" : "Off"}
        />
      ))}
      {total > known.length + rest.length ? (
        <ModernRow title={`${total - known.length - rest.length} more`} control={<button type="button" className="ade-modern-btn" onClick={() => openTab("machines")}>Show all</button>} />
      ) : null}
    </SettingsMore>
  );
}

/** One computer in the list of updates. */
function ComputerUpdateRow({ machine, fact, here, isDev }: {
  machine: ProjectMachine;
  fact: MachineFacts | undefined;
  /** This computer's own words, which also know a running check or install. */
  here: { title: string; hint: string };
  isDev: boolean;
}) {
  const { machineNames, openMachine } = useSettingsMachines();
  const name = machineNames.get(machine.machineId) ?? machine.machineName;
  const update = useComputerUpdate({ machine, name, fact });
  const on = machine.isThisMachine || machine.online;
  const runs = update.version ? `${BRAND.NAME} ${update.version}` : null;
  const words = machine.isThisMachine
    ? `${here.title}. ${here.hint}`
    : !on
      ? [runs ? `Off, runs ${runs}` : "Off", update.status?.message].filter(Boolean).join(". ")
      : [update.target ? `${update.target} is ready` : runs, update.status?.message].filter(Boolean).join(". ") || "On";
  return (
    <UpdateRow
      anchor={machine.isThisMachine ? "about" : undefined}
      name={name}
      isThis={machine.isThisMachine}
      art={{ colorKey: fact?.colorKey ?? machine.machineId, platform: fact?.platform ?? "unknown", on }}
      words={words}
      tone={update.status && !update.status.ok ? "crit" : on && update.target ? "warn" : undefined}
      action={(on || update.recovery) && !(machine.isThisMachine && isDev) ? update.action : null}
      onOpen={() => openMachine(machine.machineId)}
    />
  );
}

function UpdateRow({ anchor, name, isThis = false, art, words, tone, action, onOpen }: {
  anchor?: string;
  name: string;
  isThis?: boolean;
  art: { colorKey: string; platform: MachinePlatform; on: boolean };
  words: string;
  tone?: "warn" | "crit";
  action?: ReactNode;
  onOpen?: () => void;
}) {
  const id = (
    <>
      <MachineAvatar colorKey={art.colorKey} platform={art.platform} name={name} formFactor={machineFormFactor({ name })} size={34} dimmed={!art.on} />
      <span className="ade-uprow-text">
        <span className="ade-uprow-name"><span data-ph-mask="">{name}</span>{isThis ? <span className="kit-tag">{THIS_MACHINE_NAME}</span> : null}</span>
        <span className="ade-uprow-words" data-tone={tone}>{words}</span>
      </span>
    </>
  );
  return (
    <div className="ade-uprow" id={anchor} data-settings-anchor={anchor} data-off={art.on ? undefined : "true"}>
      {onOpen ? <button type="button" className="ade-uprow-id" onClick={onOpen}>{id}</button> : <div className="ade-uprow-id">{id}</div>}
      <span className="ade-uprow-action">{action}</span>
    </div>
  );
}

/** When a downloaded update installs: one choice for the account. */
function InstallTimingRow({ snapshot }: { snapshot: AutoUpdateSnapshot }) {
  const [preferences, setPreferences] = useState<AutoUpdatePreferences | null>(null);
  const [saving, setSaving] = useState<UpdateInstallTiming | null>(null);
  const [error, setError] = useState<{ message: string; reportable: boolean } | null>(null);

  // Read again when another computer changed it (the snapshot carries the new choice).
  useEffect(() => {
    let cancelled = false;
    void window.ade.updateGetPreferences()
      .then((next) => {
        if (!cancelled) setPreferences(next);
      })
      .catch(() => {
        if (!cancelled) setError({ message: "Can't read the update settings right now.", reportable: true });
      });
    return () => {
      cancelled = true;
    };
  }, [snapshot.installTiming, snapshot.automaticInstall]);

  if (snapshot.installMode === "manual") {
    return <ModernRow anchor="auto-updates" title="Install updates" hint={`This package doesn't update itself. Download the newest one to update ${BRAND.NAME}.`} />;
  }

  const choose = async (installTiming: UpdateInstallTiming) => {
    setSaving(installTiming);
    setError(null);
    try {
      setPreferences(await window.ade.updateSetPreferences({ installTiming }));
    } catch (cause) {
      const code = extractCodeFromMessage(cause);
      const isPolicy = code === "account_blocked" || code === "rate_limited";
      const parsedMessage = withoutRefusalCode(ipcErrorMessage(cause));
      setError({
        message: isPolicy && parsedMessage ? parsedMessage : `${BRAND.NAME} couldn't save this. Try again.`,
        reportable: !isPolicy,
      });
    } finally {
      setSaving(null);
    }
  };
  // A "go back" pauses automatic installs on this computer alone.
  const paused = preferences != null && preferences.installTiming !== "manual" && !preferences.automaticInstall;

  return (
    <ModernRow
      anchor="auto-updates"
      title="Install updates"
      hint={paused ? "Paused on this computer, because you went back to an older version" : undefined}
      control={(
        <SettingsSegmented<UpdateInstallTiming>
          ariaLabel="Install updates"
          value={saving ?? preferences?.installTiming ?? "when-idle"}
          options={TIMING_OPTIONS}
          disabled={!preferences || saving != null}
          onChange={(next) => void choose(next)}
        />
      )}
    >
      {error ? (
        <Banner
          layout="inline"
          model={{ id: "install-timing-error", tone: "error", title: error.message, report: error.reportable ? { surface: "auto_updates_settings" } : false, dismiss: { onDismiss: () => setError(null) } }}
        />
      ) : null}
    </ModernRow>
  );
}
