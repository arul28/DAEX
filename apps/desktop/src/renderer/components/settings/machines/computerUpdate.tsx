import { useState, type ReactNode } from "react";
import { ArrowClockwise, CircleNotch } from "@phosphor-icons/react";
import type { ProjectMachine } from "../../../state/projectMachines";
import { openExternalUrl } from "../../../lib/openExternal";
import { relativeWhen } from "../../../lib/format";
import { useAutoUpdateSnapshot } from "../../app/useAutoUpdateSnapshot";
import { requestDownloadedUpdateInstall } from "../../app/autoUpdateInstallAction";
import { updateRestartAction } from "../../app/updateRestartAction";
import { updateTrackLabel } from "../../../../shared/updateTrack";
import {
  canUpdateOtherMachines,
  cancelCanaryRollout,
  isMachineUpdateBusy,
  machineCanaryLine,
  requestMachineUpdates,
  canStopWaitingForMachineUpdate,
  machineUpdateAttemptInFlight,
  stopWaitingForMachineUpdate,
  STOP_WAITING_FOR_UPDATE_TITLE,
  useKnownAdeVersions,
  useMachineUpdates,
  machineUpdateIsManual,
} from "../../remoteTargets/machineUpdates";
import {
  comparableVersion,
  machineBehindVersion,
  machineUpdateTargetVersion,
  machinesBehindOnTheirTrack,
  newestKnownVersionOnTrack,
} from "../../remoteTargets/remoteMachineModel";
import { describeMachineUpdateAttempt } from "../../remoteTargets/machineUpdateStatus";
import { useCloudSelfUpdates } from "../../remoteTargets/useCloudSelfUpdates";
import { useMachineFacts, type MachineFacts } from "./machineFacts";
import { useSettingsMachines } from "./settingsMachinesContext";
import { updateReadyHere } from "../general/useComputersWithUpdate";
import { updateWaitingWords } from "../general/updateWaitingWords";

export type ComputerUpdate = {
  /** The build it runs. */
  version: string | null;
  /** The newest build on its own track that it does not run yet. */
  target: string | null;
  /** Its one update button, or a word when there is nothing to press. */
  action: ReactNode;
  /** True when `action` carries an in-flight recovery control (Stop waiting / Cancel) that must stay reachable offline. */
  recovery: boolean;
  /** What happens now, or why the update waits. */
  status: { ok: boolean; message: string } | null;
};

/**
 * One computer's update: what it runs, what is ready and why it waits, and the
 * one button that moves it there. This computer restarts into a downloaded
 * build; another computer is sent the update, always on its own track. A cloud
 * computer updates itself, so it shows that line instead of a button.
 */
export function useComputerUpdate({ machine, name, fact }: {
  machine: ProjectMachine;
  name: string;
  fact: MachineFacts | undefined;
}): ComputerUpdate {
  const known = useKnownAdeVersions();
  const remoteUpdates = canUpdateOtherMachines();
  const cloud = useCloudSelfUpdates(!machine.isThisMachine);
  const snapshot = useAutoUpdateSnapshot();
  const updates = useMachineUpdates();
  const [restarting, setRestarting] = useState(false);
  const track = fact?.track ?? "stable";
  const version = fact?.versionLabel ?? fact?.version ?? null;
  const knowsTrack = newestKnownVersionOnTrack(known, track) != null;

  // What this row says beside the version, and its one action.
  let target: string | null = null;
  let action: ReactNode = null;
  let status: { ok: boolean; message: string } | null = null;
  // This computer still waits on an update it sent there (the call answered).
  let waitingOnUpdate = false;
  const cloudBox = machine.isThisMachine ? null : cloud.boxFor(fact?.colorKey ?? machine.machineId);
  if (cloudBox) {
    // It updates itself when idle or asleep: the line, not an Update button.
    action = cloud.lineFor(cloudBox, name);
    const error = cloud.errorFor(cloudBox);
    status = error ? { ok: false, message: error.message } : null;
  } else if (machine.isThisMachine) {
    const restartAction = updateRestartAction(snapshot);
    const ready = updateReadyHere(snapshot);
    if (ready && snapshot.installMode === "manual") {
      target = snapshot.version;
      action = <button type="button" className="ade-modern-btn" disabled={!snapshot.downloadUrl} onClick={() => openExternalUrl(snapshot.downloadUrl)}>Download update</button>;
    } else if (ready) {
      target = snapshot.version;
      action = (
        <button
          type="button"
          className="ade-modern-btn"
          title={restartAction.title}
          disabled={restarting}
          onClick={() => {
            void requestDownloadedUpdateInstall(snapshot, () => setRestarting(true)).then((started) => {
              if (!started) setRestarting(false);
            });
          }}
        >
          {restarting ? <CircleNotch size={12} className="animate-spin" /> : <ArrowClockwise size={12} weight="bold" />}
          {/* The same word as every other computer's button; the tooltip says what it does here. */}
          {restarting ? "Restarting…" : restartAction.switchTo ? `Switch to ${updateTrackLabel(restartAction.switchTo)}` : "Update"}
        </button>
      );
      const waits = updateWaitingWords(snapshot.waitingFor);
      if (waits) status = { ok: true, message: waits };
    } else if (snapshot.status === "downloading") {
      target = snapshot.version;
      action = <span className="kit-tag">Downloading</span>;
    }
    // One quiet line when a signed fast layer runs; no switch (zero setup).
    const fastLayer = snapshot.activeFastLayer;
    if (fastLayer && !status) {
      const when = fastLayer.appliedAt ? relativeWhen(new Date(fastLayer.appliedAt).toISOString()) : null;
      status = { ok: true, message: [fastLayer.version, "fast update", ...(when ? [when] : [])].join(" · ") };
    }
  } else if (machine.online && fact?.connected) {
    const connected = fact.connected;
    const attempt = updates.attempts[machine.machineId] ?? null;
    const described = attempt
      ? describeMachineUpdateAttempt(attempt, { ...connected, connected: true }, updates.nowMs)
      : null;
    status = described ? { ok: described.ok, message: described.message } : null;
    const updating = updates.updatingIds.has(machine.machineId) || described?.inFlight === true;
    waitingOnUpdate = canStopWaitingForMachineUpdate(updates, machine.machineId, described);
    const checking = updates.checkingIds.has(machine.machineId);
    target = updating && attempt?.pendingVersion ? attempt.pendingVersion : machineUpdateTargetVersion(connected, known);
    // Downloaded there and waiting: it says why itself.
    if (
      !status
      && target
      && connected.updateReadyVersion
      && comparableVersion(connected.updateReadyVersion) === comparableVersion(target)
    ) {
      const waits = updateWaitingWords(connected.updateWaitingFor, "other");
      if (waits) status = { ok: true, message: waits };
    }
    if (target && machineUpdateIsManual(connected, attempt)) {
      const url = connected.downloadUrl ?? attempt?.downloadUrl;
      action = <button type="button" className="ade-modern-btn" disabled={!url} onClick={() => openExternalUrl(url)}>Download update</button>;
    } else if (target && remoteUpdates) {
      action = (
        <button
          type="button"
          className="ade-modern-btn"
          disabled={updating || checking}
          onClick={() => void requestMachineUpdates([{ ...connected, targetVersion: target }])}
        >
          <ArrowClockwise size={12} weight="bold" className={updating ? "animate-spin" : undefined} />
          {updating ? "Updating…" : checking ? "Checking…" : "Update"}
        </button>
      );
    }
  } else {
    // Offline mid-update (an install restarts it): the wait still runs, so it
    // can still be forgotten here.
    const attempt = updates.attempts[machine.machineId];
    waitingOnUpdate = canStopWaitingForMachineUpdate(
      updates,
      machine.machineId,
      attempt ? { inFlight: machineUpdateAttemptInFlight(attempt, updates.nowMs) } : null,
    );
  }
  // Canary-first "Update all": the canary's step (also while it is offline,
  // restarting), or the canary this one waits for.
  const canary = machine.isThisMachine || cloudBox ? null : machineCanaryLine(updates, machine.machineId);
  if (canary) {
    status = { ok: true, message: canary.text };
    // Its update is already under way: no Update button beside the step.
    action = null;
  }
  if (canary?.waitingFor) {
    const { canaryId, cancelLabel } = canary.waitingFor;
    action = (
      <button
        type="button"
        className="ade-modern-btn"
        aria-label={cancelLabel}
        title={cancelLabel}
        onClick={() => cancelCanaryRollout(canaryId)}
      >
        Cancel
      </button>
    );
  }
  // Never a row locked for the whole grace: forget the wait and Update again.
  if (waitingOnUpdate) {
    action = (
      <>
        {action}
        <button
          type="button"
          className="ade-modern-btn"
          title={STOP_WAITING_FOR_UPDATE_TITLE}
          onClick={() => stopWaitingForMachineUpdate(machine.machineId)}
        >
          Stop waiting
        </button>
      </>
    );
  }
  if (!action && !canary) {
    action = !machine.online && !machine.isThisMachine
      ? <span className="kit-tag">Offline</span>
      : fact?.connected && (target || machineBehindVersion(fact.connected, known))
        ? <span className="kit-tag">Update it on that computer</span>
        : version && knowsTrack && !target
          ? <span className="kit-tag" data-tone="ok">Up to date</span>
          : null;
  }

  return {
    version,
    target: target && target !== version ? target : null,
    action,
    recovery: waitingOnUpdate || Boolean(canary?.waitingFor),
    status,
  };
}

/** The computers "Update all" sends an update to: online, behind, and not updating themselves. */
export function UpdateAllButton() {
  const { machines } = useSettingsMachines();
  const snapshot = useAutoUpdateSnapshot();
  const facts = useMachineFacts(machines, snapshot.currentVersion || null);
  const updates = useMachineUpdates();
  const known = useKnownAdeVersions();
  const cloud = useCloudSelfUpdates(machines.length > 1);
  const behind = machinesBehindOnTheirTrack(
    machines.flatMap((machine) => {
      const fact = facts.get(machine.machineId);
      return fact?.connected && machine.online && !cloud.boxFor(fact.colorKey) ? [fact.connected] : [];
    }),
    known,
  ).filter((machine) => !machineUpdateIsManual(machine, updates.attempts[machine.id]));
  if (!canUpdateOtherMachines() || behind.length < 2) return null;
  return (
    <button
      type="button"
      className="ade-modern-btn"
      disabled={behind.some((machine) => isMachineUpdateBusy(updates, machine, updates.nowMs))}
      onClick={() => void requestMachineUpdates(behind)}
    >
      <ArrowClockwise size={13} aria-hidden />
      {`Update all ${behind.length}`}
    </button>
  );
}
