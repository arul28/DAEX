/** What an agent is told about a device pick, one place for every wording. */
import { BRAND } from "../../../shared/brand";
import {
  DEVICE_PICK_NOUN,
  DEVICE_PICK_QUESTION,
  DEVICE_PICK_SCOPE_PHRASE,
  DEVICE_PLACE_CLOUD_IPHONE,
  DEVICE_PLACE_CLOUD_LINUX,
  DEVICE_PLACE_CLOUD_MAC,
  placeMachineKey,
  type DevicePickKind,
  type ResolvedDevicePick,
} from "../../../shared/devicePicks";

/** A saved machine under load needs time, not another decision. */
export function devicePickCoolingMessage(kind: DevicePickKind, label: string, notice: string, watching: boolean): string {
  const switchCommand = `${BRAND.CLI} devices ask ${kind} --change --why "The selected computer is busy"`;
  return [
    notice, "Your command hasn’t run. Keep the saved computer. Do not reopen the picker or switch computers on your own.",
    watching
      ? `Tell the person once now: “${label} is busy. I’ll wait and continue when it has room. If you’d like to run elsewhere, tell me and I’ll show the choices.” Keep working on other tasks. DAEX will wake this chat automatically. Don’t poll.`
      : "No chat is available for automatic resumption. Retry the same command when the computer has room.",
    `Only if the person asks for other options, run ${switchCommand}.`,
  ].join(" ");
}

/** The one short line an agent ends its turn with while a device card is open. */
function devicePickWaitingLine(kind: DevicePickKind): string {
  return `Waiting for you to pick where ${DEVICE_PICK_NOUN[kind]} runs`;
}

/** `told`: DAEX can tell this agent the answer. A tracked CLI session has no chat to tell, so it runs the command again. */
export function devicePickWaitingMessage(kind: DevicePickKind, told: boolean): string {
  const work = DEVICE_PICK_NOUN[kind];
  return [
    `Not run: the person is being asked "${DEVICE_PICK_QUESTION[kind]}" on a card.`,
    `Don't do ${work} on any computer until they answer, and open no other card for it. Carry on with everything else in the task.`,
    told
      ? `Their answer arrives in this chat by itself. If nothing else is left, end your turn with one short line: "${devicePickWaitingLine(kind)}."`
      : "Run this command again in a minute to use their answer.",
  ].join(" ");
}

export function devicePickNoMessage(kind: DevicePickKind): string {
  const retry = kind === "ios" || kind === "android"
    ? ` Only if they explicitly ask to retry, check daex devices current and use daex devices use "${kind}@<same approved personal computer>" --retry. Never reopen the picker on a failed retry.` : "";
  return `The person said No to "${DEVICE_PICK_QUESTION[kind]}". Don't do ${DEVICE_PICK_NOUN[kind]} on any computer, and don't ask again until they choose a place or ask to retry.${retry} Carry on with the rest, and say in one line what you left out.`;
}

export function devicePickClosedMessage(kind: DevicePickKind): string {
  return `The person closed the card "${DEVICE_PICK_QUESTION[kind]}" without an answer. Nothing ran. Reuse a prior valid choice only if DAEX allows it without new approval. Otherwise leave ${DEVICE_PICK_NOUN[kind]} undone, say what remains and continue other work. Don't reopen the card or ask again in chat.`;
}

/** Nothing to ask: no computer can do it, and none can be set up for it. */
export function devicePickNowhereMessage(kind: DevicePickKind): string {
  return `Not run: no computer of the person's can do ${DEVICE_PICK_NOUN[kind]} now, and ${BRAND.CLOUD_NAME} can't either. Carry on with the rest of the task, and tell them in one line what is missing.`;
}

/** How an agent's next command reaches the pick. Mac app work and tracked CLI sessions pass the flag; chats go there by themselves. */
function runItThereWords(pick: ResolvedDevicePick, kind: DevicePickKind, autoRouted = true): string {
  if (!pick.chatPeers && kind !== "mac" && autoRouted) return `Run your command again without a --machine flag: ${BRAND.NAME} sends it there.`;
  const key = placeMachineKey(pick.place);
  const flag = key
    ? `with \`--machine ${key}\``
    : pick.place === DEVICE_PLACE_CLOUD_MAC
      ? "with `--machine cloud --os mac`"
      : pick.place === DEVICE_PLACE_CLOUD_IPHONE || pick.place === DEVICE_PLACE_CLOUD_LINUX
        ? "with `--machine cloud`"
        : "without a --machine flag";
  return `Run your command again ${flag}.`;
}

export function devicePickPickedMessage(
  pick: ResolvedDevicePick,
  kind: DevicePickKind,
  resume: string | null,
  autoRouted = true,
): string {
  return [
    `The person answered "${DEVICE_PICK_QUESTION[kind]}": ${pick.label}, ${DEVICE_PICK_SCOPE_PHRASE[pick.scope]}.`,
    pick.price ? "They agreed to its price." : "",
    resume
      ? `Run \`${resume}\` now, then carry on with its steps.`
      : runItThereWords(pick, kind, autoRouted),
  ].filter(Boolean).join(" ");
}

export function devicePickMovedMessage(pick: ResolvedDevicePick, kind: DevicePickKind): string {
  return `The person moved ${DEVICE_PICK_NOUN[kind]} to ${pick.label}, ${DEVICE_PICK_SCOPE_PHRASE[pick.scope]}. Use it from now on, and don't use the old computer for it. ${runItThereWords(pick, kind)}`;
}

/** `daex devices ask` when the person's pick already answers it. */
export function devicePickSavedMessage(pick: ResolvedDevicePick, kind: DevicePickKind, autoRouted = true): string {
  return `The person already picked ${pick.label} for ${DEVICE_PICK_NOUN[kind]}, ${DEVICE_PICK_SCOPE_PHRASE[pick.scope]}. ${runItThereWords(pick, kind, autoRouted)}`;
}

/** The agent asked for another place, and the person kept or changed it since they last wrote. */
export function devicePickSettledMessage(pick: ResolvedDevicePick, kind: DevicePickKind): string {
  return `The person just answered this: ${pick.label}, ${DEVICE_PICK_SCOPE_PHRASE[pick.scope]}. Don't ask again until they write to you. If ${pick.label} can't do ${DEVICE_PICK_NOUN[kind]}, say so in one line and carry on with the rest.`;
}

/** An agent aimed at another place than the one the person picked. */
export function devicePickConflictMessage(pick: ResolvedDevicePick, kind: DevicePickKind, autoRouted = true): string {
  return [
    `Not run: the person picked ${pick.label} for ${DEVICE_PICK_NOUN[kind]}, ${DEVICE_PICK_SCOPE_PHRASE[pick.scope]}.`,
    runItThereWords(pick, kind, autoRouted),
    `If alternatives are allowed and another choice is needed, use \`${BRAND.CLI} devices ask ${kind} --change --why "<reason>"\`.`,
  ].join(" ");
}

/** An automation cannot change a person's choice. */
export function devicePickAutomationMessage(pick: ResolvedDevicePick, kind: DevicePickKind): string {
  return `Not kept: the person picked ${pick.label} for ${DEVICE_PICK_NOUN[kind]}, ${DEVICE_PICK_SCOPE_PHRASE[pick.scope]}, and an automation doesn't change that. `
    + "Use the saved computer or leave this work for the person.";
}
