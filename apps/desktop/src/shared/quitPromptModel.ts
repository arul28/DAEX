import { pluralCount } from "./formatting";
import type {
  LocalRuntimeStatus,
  QuitPromptAppOwnedService,
  QuitPromptChoice,
  QuitPromptRequest,
} from "./types";
import { BRAND } from "./brand";

/**
 * Agents survive a quit unless this desktop is running the service itself:
 * the fallback when the service cannot start, or an isolated brain.
 */
export function appOwnedService(status: LocalRuntimeStatus): QuitPromptAppOwnedService | null {
  if (status.runtimeMode === "primary") return null;
  if (status.runtimeMode === "isolated") return { repair: "wait" };
  return { repair: status.appFallback?.reason === "background_item_blocked" ? "system_settings" : "restart" };
}

/** "1 agent is", "3 agents are". */
export function agentsAre(count: number): string {
  return `${pluralCount(count, "agent")} ${count === 1 ? "is" : "are"}`;
}

/** "it", "they" as a subject; "it", "them" as an object. */
export function agentsPronoun(count: number, role: "subject" | "object"): string {
  if (count === 1) return "it";
  return role === "subject" ? "they" : "them";
}

type QuitPromptAction = {
  choice: QuitPromptChoice;
  label: string;
  /** The default: focused in ADE's dialog, `defaultId` in the native box. */
  primary?: boolean;
};

type QuitPromptModel = {
  title: string;
  description: string;
  tone: "accent" | "warning";
  /** The "Don't ask again" checkbox, unticked. Null when quitting stops or loses something. */
  dontAskAgainLabel: string | null;
  /** In display order, the cancel action first. */
  actions: QuitPromptAction[];
};

function appOwnedFix(
  repair: NonNullable<QuitPromptRequest["appOwnedService"]>["repair"],
  count: number,
  canRepair: boolean,
): string {
  if (repair === "system_settings") {
    return `Turn on ${BRAND.NAME} under Allow in the Background, and agents keep going after you quit.`;
  }
  if (repair === "wait") return `${BRAND.NAME} keeps trying to restart the service on its own.`;
  const where = canRepair ? "" : ` from the banner in ${BRAND.NAME}`;
  if (count === 0) return `Repair it${where}, and agents keep going after you quit.`;
  return `Repair it${where} first: they pick up where they left off and keep going after you quit.`;
}

/** What this quit does with a waiting update, as one sentence; empty when none waits. */
function updateOnQuitSentence(request: QuitPromptRequest): string {
  const update = request.relaunch ? null : request.updateOnQuit;
  if (!update) return "";
  if (update.installs) {
    return `${BRAND.NAME} ${update.version} installs as ${BRAND.NAME} quits, and the background service restarts on it.`;
  }
  if (update.deferReason === "unsaved_editors") {
    return `${BRAND.NAME} ${update.version} is downloaded and will install later, after your files are saved.`;
  }
  if (update.deferReason === "work_unknown") {
    return `${BRAND.NAME} ${update.version} is downloaded and will install later, once ${BRAND.NAME} can confirm nothing is running.`;
  }
  return `${BRAND.NAME} ${update.version} is downloaded. It installs later, when no agent is running, so quitting doesn't stop them.`;
}

function unsavedEditorsSentence(request: QuitPromptRequest): string {
  const unsaved = request.unsavedEditors ?? 0;
  if (unsaved <= 0) return "";
  const action = request.relaunch ? "Restarting" : "Quitting";
  return `You have ${pluralCount(unsaved, "unsaved file")}. ${action} will discard unsaved edits.`;
}

function recordingSentence(request: QuitPromptRequest): string {
  if (!request.recording) return "";
  const action = request.relaunch ? "Restarting" : "Quitting";
  return request.recording === "recording"
    ? `A recording is still running, and ${action.toLowerCase()} now loses it. To save it, keep ${BRAND.NAME} open and stop the recording first.`
    : `A recording is still being saved, and ${action.toLowerCase()} now can lose it. Keep ${BRAND.NAME} open until it finishes.`;
}

function joinSentences(...parts: readonly string[]): string {
  return parts.filter(Boolean).join(" ");
}

/**
 * The quit confirmation: words and buttons, shared by ADE's dialog and the
 * native box main falls back to. The one difference is `canRepair`: false for
 * the native box, which has nowhere to show a repair's progress, so it offers
 * no repair action and points at the banner instead.
 */
export function quitPromptModel(request: QuitPromptRequest, options: { canRepair: boolean }): QuitPromptModel {
  const verb = request.relaunch ? "Restart" : "Quit";
  const count = request.runningAgents;
  const owned = request.appOwnedService;
  const unsaved = request.unsavedEditors ?? 0;
  const quitAnyway: QuitPromptAction = {
    choice: "quit",
    label: request.recording === "recording" ? `Discard recording and ${verb.toLowerCase()}` : `${verb} anyway`,
  };
  if (owned) {
    const stopping = request.relaunch ? "restarting" : "quitting";
    const stops = count == null
      ? `${BRAND.NAME} is running it itself for now and couldn't check what is running, so ${stopping} may stop agents.`
      : count > 0
        ? `${BRAND.NAME} is running ${pluralCount(count, "agent")} itself for now, so ${stopping} stops ${agentsPronoun(count, "object")}.`
        : `${BRAND.NAME} is running it itself for now.`;
    // Restarting the service drops an App Control recording, so that waits for it too.
    const canRepair = options.canRepair && !(request.recording && owned.repair === "restart");
    const offerRepair = canRepair && owned.repair !== "wait";
    const fixAction: QuitPromptAction = owned.repair === "system_settings"
      ? { choice: "system_settings", label: "Open System Settings", primary: true }
      : { choice: "repair", label: "Repair service", primary: true };
    return {
      title: `${BRAND.NAME}'s background service isn't running`,
      // Unknown is treated as "something is running": the fix that keeps agents is the safe advice.
      description: joinSentences(
        recordingSentence(request),
        stops,
        appOwnedFix(owned.repair, count ?? 1, canRepair),
        unsavedEditorsSentence(request),
        updateOnQuitSentence(request),
      ),
      tone: "warning",
      dontAskAgainLabel: null,
      actions: [
        { choice: "keep", label: `Keep ${BRAND.NAME} open`, primary: !offerRepair },
        quitAnyway,
        ...(offerRepair ? [fixAction] : []),
      ],
    };
  }
  let description = `Your agents keep running in the background. Open ${BRAND.NAME} any time to check on them.`;
  if (count != null && count > 0) description = `${agentsAre(count)} working and will keep going in the background.`;
  else if (request.relaunch) description = `Your agents keep running in the background while ${BRAND.NAME} restarts.`;
  if (request.recording || unsaved > 0) {
    let title = `${verb} ${BRAND.NAME} with unsaved changes?`;
    if (request.recording === "recording") title = `${verb} ${BRAND.NAME} and lose the recording?`;
    else if (request.recording === "saving") title = `${verb} ${BRAND.NAME} before the recording is saved?`;
    return {
      title,
      description: joinSentences(
        recordingSentence(request),
        unsavedEditorsSentence(request),
        description,
        updateOnQuitSentence(request),
      ),
      tone: "warning",
      dontAskAgainLabel: null,
      actions: [
        { choice: "keep", label: `Keep ${BRAND.NAME} open`, primary: true },
        quitAnyway,
      ],
    };
  }
  return {
    title: `${verb} ${BRAND.NAME}?`,
    description: joinSentences(description, updateOnQuitSentence(request)),
    tone: "accent",
    dontAskAgainLabel: "Don't ask again",
    actions: [
      { choice: "keep", label: `Keep ${BRAND.NAME} open` },
      { choice: "quit", label: `${verb} ${BRAND.NAME}`, primary: true },
    ],
  };
}
