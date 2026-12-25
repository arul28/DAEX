import { ArrowsClockwise } from "@phosphor-icons/react";
import { useInRouterContext } from "react-router-dom";
import { settingsRouteFor } from "../../../shared/settingsManifest";
import { useGoTo } from "../onboarding/spotlight/useGoTo";
import type { AutoUpdateSnapshot, UpdateImpact, UpdateInstallImpact } from "../../../shared/types";
import { THIS_MACHINE_NAME } from "../../../shared/machineIdentity";
import { UNKNOWN_UPDATE_IMPACT } from "../../../shared/updateImpact";
import { updateTrackOfVersion } from "../../../shared/updateTrack";
import { rendererRuntimeTarget } from "../../lib/platform";
import { checkboxConfirmDialog, confirmDialog, type ConfirmDialogChoices } from "../ui/dialog/confirm";
import {
  cancelCanaryRollout,
  hasActiveCanaryRollout,
  isMachineInCanaryRollout,
  listOutdatedConnectedMachines,
  machineUpdatesNow,
  readMachinesUpdateImpact,
  runMachineUpdates,
  settleCanaryRollout,
  subscribeMachineUpdates,
} from "../remoteTargets/machineUpdates";
import { isStoppedByCanary } from "../remoteTargets/canaryFleetUpdate";
import type { MachineUpdateAttempt } from "../remoteTargets/machineUpdateStatus";
import {
  counted,
  hasNoActiveWork,
  MachineUpdateRow,
  PhonesLine,
  remoteMachineRowModel,
  resumableChatCount,
  rowsShowTracks,
  type MachineUpdateRowModel,
  type MachineWithImpact,
} from "../remoteTargets/MachineUpdateImpact";
import { machinePlatform } from "../remoteTargets/MachineIdentity";
import { knownAdeVersions, type MachineUpdateTarget } from "../remoteTargets/remoteMachineModel";
import { readThisComputerColorKey } from "../settings/machines/machineFacts";
import { captureUpdatePromptDecision } from "./captureUpdatePromptDecision";
import { dismissToast, showToast } from "./toast/toastStore";
import { updateRestartAction, type UpdateRestartAction } from "./updateRestartAction";
import { BRAND } from "../../../shared/brand";

const UPDATING_MACHINES_TOAST_ID = "ade-update-other-machines";
/** Past this long updating other machines, the dialog's "unsaved edits may be lost" is checked again. */
const CONSENT_STALE_AFTER_MS = 15_000;
/** One "Update" box per other machine, keyed by its id. */
const updateMachineKey = (id: string) => `updateMachine:${id}`;

type MachineToUpdate = MachineWithImpact & MachineUpdateTarget;

/** The install flow running now; a second click joins it instead of asking again. */
let installInFlight: Promise<boolean> | null = null;

/**
 * The updating toast follows the canary: "Updating <canary> first", then
 * "Checking <canary> is healthy", with Cancel for the machines still waiting
 * (the canary's own update carries on). Returns the unsubscribe.
 */
function followCanaryInToast(machines: readonly MachineToUpdate[]): () => void {
  const names = new Map(machines.map((machine) => [machine.id, machine.name]));
  let shown = "";
  let cancelled = false;
  let hadWaiting = false;
  const render = () => {
    const { canaryPhases, waitingOn } = machineUpdatesNow();
    const canaryId = Object.keys(canaryPhases).find((id) => names.has(id));
    const phase = canaryId ? canaryPhases[canaryId] : undefined;
    const waiting = machines.filter((machine) => canaryId && waitingOn[machine.id]?.canaryId === canaryId).length;
    // Cancel from a machine row clears the waiting machines while the canary
    // still runs: the same "cancelled" as the toast's own button.
    if (canaryId && phase && waiting === 0 && hadWaiting) cancelled = true;
    if (waiting > 0) hadWaiting = true;
    const key = `${canaryId ?? ""}:${phase ?? ""}:${waiting}:${cancelled}`;
    if (key === shown) return;
    shown = key;
    if (!canaryId || !phase) {
      showToast({
        id: UPDATING_MACHINES_TOAST_ID,
        title: `Updating ${machines.map((machine) => machine.name).join(", ")}`,
        message: "This computer restarts once they have started.",
        tone: "info",
        durationMs: 0,
      });
      return;
    }
    const canaryName = names.get(canaryId) ?? "the first computer";
    const message = () => {
      if (cancelled) return "The rest won't be updated, and this computer won't restart.";
      if (waiting === 0) return "This computer restarts once it is back.";
      return `${counted(waiting, "other computer waits", "other computers wait")} for it, then this computer restarts.`;
    };
    showToast({
      id: UPDATING_MACHINES_TOAST_ID,
      title: phase === "updating" ? `Updating ${canaryName} first` : `Verifying ${canaryName}'s health…`,
      message: message(),
      tone: "info",
      durationMs: 0,
      ...(waiting > 0 && !cancelled
        ? {
            actions: [{
              label: "Cancel the rest",
              keepOpen: true,
              onClick: () => {
                cancelled = true;
                cancelCanaryRollout(canaryId);
                render();
              },
            }],
          }
        : {}),
    });
  };
  render();
  const unsubscribe = subscribeMachineUpdates(render);
  return () => {
    unsubscribe();
    dismissToast(UPDATING_MACHINES_TOAST_ID);
  };
}

/** Runs the rollout with the updating toast following it. */
async function runFollowed(machines: readonly MachineToUpdate[]) {
  const stopFollowing = followCanaryInToast(machines);
  try {
    return await runMachineUpdates(machines);
  } finally {
    stopFollowing();
  }
}

/** "<machine> did not update": restart here anyway? */
async function confirmRestartAfterFailures(
  failed: ReadonlyArray<{ machine: MachineToUpdate; attempt: MachineUpdateAttempt }>,
  action: UpdateRestartAction,
): Promise<boolean> {
  return await confirmDialog({
    title: failed.length === 1
      ? `${failed[0]!.machine.name} did not update`
      : `${failed.length} machines did not update`,
    message: "Restart this computer anyway? You can update a machine later from Update other machines in Settings.",
    children: (
      <ul className="ade-dialog-impact-list">
        {failed.map(({ machine, attempt }) => (
          <li key={machine.id}>{`${machine.name}: ${attempt.message}`}</li>
        ))}
      </ul>
    ),
    tone: "warning",
    confirmLabel: action.label,
    cancelLabel: "Not now",
    returnKeyHint: true,
  });
}

/**
 * Other machines go first, because this computer's relaunch ends the run.
 * Two or more go canary-first: if the first one does not come back healthy,
 * the rest are left alone and this computer does not restart unless the
 * person says so in the dialog that follows. Resolves false when this
 * computer should not restart.
 */
async function updateOtherMachinesFirst(
  machines: readonly MachineToUpdate[],
  action: UpdateRestartAction,
): Promise<boolean> {
  // Already in a rollout started elsewhere (Settings "Update all"): restarting
  // here would end it before the rest is sent or its canary is judged.
  const busy = machines.filter((machine) => isMachineInCanaryRollout(machine.id));
  if (busy.length > 0) {
    showToast({
      tone: "warning",
      title: `${busy.map((machine) => machine.name).join(", ")} still updating`,
      message: "Restart this computer once that update finishes.",
      report: false,
    });
    return false;
  }
  const settled = await settleCanaryRollout(await runFollowed(machines), {
    restartLabel: "Restart this computer only",
    rerun: runFollowed,
  });
  // Cancelled while the canary ran: the person stopped the rollout, so this
  // computer does not restart under them either.
  if (settled.final.outcome === "cancelled") return false;
  if (settled.choice === "restart_only") return true;
  if (isStoppedByCanary(settled.final) && settled.choice !== "remaining") return false;
  // The canary already said why it stopped; only the machines sent after it count here.
  const failed = (settled.remaining ?? settled.final.results).filter((entry) => !entry.attempt.ok);
  return failed.length === 0 || await confirmRestartAfterFailures(failed, action);
}

/**
 * Starts this computer's install. `unsavedWorkConfirmed` only when the person
 * confirmed the dialog that says unsaved edits may be lost; without it the
 * main process holds the apply for unsaved files and dictation.
 */
async function startInstall(
  snapshot: AutoUpdateSnapshot,
  options: { resumeChats: boolean; unsavedWorkConfirmed?: boolean },
  onAccepted?: () => void,
): Promise<boolean> {
  const { resumeChats } = options;
  onAccepted?.();
  let started = false;
  try {
    started = await window.ade.updateQuitAndInstall({ resumeChats, unsavedWorkConfirmed: options.unsavedWorkConfirmed });
  } catch {
    // The main process logs updater failures.
  }
  captureUpdatePromptDecision(snapshot, started ? "accepted" : "deferred", { resumeChats });
  return started;
}

/** An install that did not start for a reason other than unsaved work. */
function showCouldNotUpdateToast(): void {
  showToast({ tone: "warning", title: "Couldn't update", message: "Try again in a moment." });
}

/**
 * The toast for unsaved files, dictation or a voice call, which a reload and an
 * unconfirmed apply wait for. False when none is the case (or the read failed).
 */
async function showHeldForWorkToast(knownImpact?: UpdateImpact | null): Promise<boolean> {
  const impact = knownImpact !== undefined
    ? knownImpact
    : await Promise.resolve().then(() => window.ade.updateGetInstallImpact()).catch(() => null);
  const unsaved = impact?.unsavedEditors ?? 0;
  if (unsaved > 0) {
    showToast({ tone: "warning", title: `Save ${counted(unsaved, "file", "files")} first`, message: "Updating now would discard unsaved edits." });
  } else if (impact?.voiceDictationActive) {
    showToast({ tone: "warning", title: "Stop dictation first", message: "Updating now would cut dictation off." });
  } else if (impact?.voiceCallActive) {
    showToast({ tone: "warning", title: "End your voice call first", message: "Updating now would end the call." });
  } else {
    return false;
  }
  return true;
}

/**
 * Renderer-only layer: one click, no dialog. The window reloads in place while
 * chats, terminals and the background service keep running. A reload would
 * discard unsaved edits and cut dictation or a voice call off, so those say why it waits
 * instead (the main process holds the reload for them too).
 */
async function runReloadFlow(snapshot: AutoUpdateSnapshot, onAccepted?: () => void): Promise<boolean> {
  const impact = await Promise.resolve()
    .then(() => window.ade.updateGetInstallImpact())
    .catch(() => null);
  if (await showHeldForWorkToast(impact)) {
    captureUpdatePromptDecision(snapshot, "deferred");
    return false;
  }
  const started = await startInstall(snapshot, { resumeChats: true }, onAccepted);
  // Main refuses a reload it holds: say why, or at least that it did not run.
  if (!started && !(await showHeldForWorkToast())) showCouldNotUpdateToast();
  return started;
}

async function runInstallFlow(snapshot: AutoUpdateSnapshot, onAccepted?: () => void): Promise<boolean> {
  const action = updateRestartAction(snapshot);
  if (action.via === "reload") return await runReloadFlow(snapshot, onAccepted);
  const fastLayer = action.via === "apply";
  const [impact, machines, colorKey] = await Promise.all([
    Promise.resolve()
      .then(() => window.ade.updateGetInstallImpact())
      .catch((): UpdateInstallImpact => ({ ...UNKNOWN_UPDATE_IMPACT, connectedPhones: [] })),
    // Each machine is offered the newest build this computer knows on that
    // machine's own track; a track switch here never moves another machine.
    listOutdatedConnectedMachines(knownAdeVersions(snapshot)).then(readMachinesUpdateImpact),
    readThisComputerColorKey(),
  ]);
  const { connectedPhones, ...local } = impact;
  // A fast layer with nothing to interrupt here and no other machine to offer
  // applies on the click: the dialog would only ask "are you sure?". Work
  // that starts meanwhile is still covered: main holds the apply for unsaved
  // files and dictation, and chats follow the continue setting.
  const idle = hasNoActiveWork(local);
  if (fastLayer && !action.switchTo && idle && machines.length === 0) {
    const started = await startInstall(snapshot, { resumeChats: local.continueAfterRestart !== false }, onAccepted);
    if (!started && !(await showHeldForWorkToast())) showCouldNotUpdateToast();
    return started;
  }
  // No choice here: the resume follows this computer's "Continue chats after
  // restarts", and on the launch that lands the update each chat is checked
  // against the same rule a crash or reboot uses (setting, open question).
  const resumeChats = resumableChatCount(local) > 0 && local.continueAfterRestart !== false;
  const runningTrack = snapshot.track?.running ?? updateTrackOfVersion(snapshot.currentVersion);
  const thisComputer: MachineUpdateRowModel = {
    key: "this-computer",
    name: THIS_MACHINE_NAME,
    colorKey,
    platform: machinePlatform(rendererRuntimeTarget().platform),
    fromVersion: snapshot.currentVersion || null,
    toVersion: snapshot.version,
    fromTrack: runningTrack,
    toTrack: action.switchTo ?? runningTrack,
    thisComputer: true,
    impact: local,
  };
  const otherRows = machines.map((machine) => ({ machine, row: remoteMachineRowModel(machine) }));
  const showTracks = rowsShowTracks([thisComputer, ...otherRows.map(({ row }) => row)]);

  const answer = await checkboxConfirmDialog({
    title: action.switchTo
      ? `${action.label}?`
      : `${fastLayer ? "Apply update" : action.label} to ${action.version ?? "the latest version"}?`,
    message: fastLayer
      ? `${BRAND.NAME} closes and reopens in ~3 seconds right where you left off. Unsaved edits may be lost.`
      : `${BRAND.NAME} quits and reopens on its own. Unsaved edits may be lost.`,
    icon: <ArrowsClockwise size={16} weight="bold" />,
    tone: "accent",
    size: "md",
    checkboxes: machines.map((machine) => ({ key: updateMachineKey(machine.id), label: `Update ${machine.name}` })),
    children: (choices: ConfirmDialogChoices) => (
      <div className="ade-upd-list">
        <MachineUpdateRow
          row={thisComputer}
          showTracks={showTracks}
          // Settings › Chat edits This computer's value; another machine's
          // row shows its value only (Settings › Chat has no machine picker).
          settingAction={<ChangeContinueSettingLink onOpen={choices.dismiss} />}
          extra={<PhonesLine phones={connectedPhones} />}
        />
        {otherRows.map(({ machine, row }) => (
          <MachineUpdateRow
            key={row.key}
            row={row}
            showTracks={showTracks}
            control={(
              <label className="ade-upd-check" title={`Update ${machine.name} first, then restart this computer`}>
                <input type="checkbox" aria-label={`Update ${machine.name}`} {...choices.checkboxProps(updateMachineKey(machine.id))} />
                Update
              </label>
            )}
          />
        ))}
      </div>
    ),
    confirmLabel: fastLayer && !action.switchTo && !idle ? "Apply anyway (~3 s)" : action.label,
    cancelLabel: "Not now",
    // No visible Return hint: beside the long action name it pushed the
    // button onto its own line. Return still confirms (the button has focus).
  });
  if (!answer.confirmed) {
    captureUpdatePromptDecision(snapshot, "deferred");
    return false;
  }

  const chosen = machines.filter((machine) => answer.checked[updateMachineKey(machine.id)] === true);
  let unsavedWorkConfirmed = true;
  let resumeAfter = resumeChats;
  if (chosen.length > 0) {
    const startedAt = Date.now();
    const proceed = await updateOtherMachinesFirst(chosen, action);
    if (!proceed) {
      captureUpdatePromptDecision(snapshot, "deferred");
      return false;
    }
    // A canary wait can take minutes, and the yes above covered the edits open
    // then. Look again: new unsaved work or dictation stops the restart here
    // (a full install would not hold for it) and the toast says why.
    if (Date.now() - startedAt > CONSENT_STALE_AFTER_MS) {
      // The old yes has expired either way: main checks a fast layer again
      // itself, and still applies a clean one.
      unsavedWorkConfirmed = false;
      const fresh = await Promise.resolve().then(() => window.ade.updateGetInstallImpact()).catch(() => null);
      if (fresh && await showHeldForWorkToast(fresh)) {
        captureUpdatePromptDecision(snapshot, "deferred");
        return false;
      }
      // Only an answered read changes the chat decision; an explicit "off" always wins.
      if (fresh?.checked) resumeAfter = resumableChatCount(fresh) > 0 && fresh.continueAfterRestart !== false;
      else if (fresh?.continueAfterRestart === false) resumeAfter = false;
    }
  }
  // A rollout started elsewhere (Settings "Update all") is still out: a
  // restart here would end its wait and leave the rest unsent.
  if (hasActiveCanaryRollout()) {
    showToast({ tone: "warning", title: "Other computers are still updating", message: "Restart this computer once that update finishes.", report: false });
    captureUpdatePromptDecision(snapshot, "deferred");
    return false;
  }
  const started = await startInstall(snapshot, { resumeChats: resumeAfter, unsavedWorkConfirmed }, onAccepted);
  if (!started && !unsavedWorkConfirmed && await showHeldForWorkToast()) return false;
  // Not held for unsaved work: some other reason.
  if (!started) showCouldNotUpdateToast();
  return started;
}

/**
 * "Change" beside this computer's continue line: closes the dialog and opens
 * Settings › Chat on the setting, which lights up as a deep link does. Only
 * inside the app's router (the dialog host); elsewhere the line stands alone.
 */
function ChangeContinueSettingLink({ onOpen }: { onOpen: () => void }) {
  if (!useInRouterContext()) return null;
  return <ChangeContinueSettingLinkInRouter onOpen={onOpen} />;
}

function ChangeContinueSettingLinkInRouter({ onOpen }: { onOpen: () => void }) {
  const goTo = useGoTo();
  return (
    <button
      type="button"
      className="ade-upd-link"
      onClick={() => {
        onOpen();
        goTo(settingsRouteFor("chat.continue-after-restart") as `/${string}`);
      }}
    >
      Change
    </button>
  );
}

/**
 * Shared confirmation and install action for every manual update affordance.
 * A renderer-only layer reloads on the click; a fast layer applies on the
 * click when nothing here would be interrupted and no other machine is
 * offered; everything else asks in the install dialog first. Resolves true
 * once the install has started; false when the person said no, or it could
 * not start. Never rejects.
 */
export function requestDownloadedUpdateInstall(
  snapshot: AutoUpdateSnapshot,
  onAccepted?: () => void,
): Promise<boolean> {
  if (snapshot.installMode === "manual") return Promise.resolve(false);
  installInFlight ??= runInstallFlow(snapshot, onAccepted)
    .catch(() => false)
    .finally(() => {
      installInFlight = null;
    });
  return installInFlight;
}
