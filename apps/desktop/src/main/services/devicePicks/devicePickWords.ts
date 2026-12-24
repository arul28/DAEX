/** What an agent is told about a device pick, one place for every wording. */
import { BRAND } from "../../../shared/brand";
import {
  DEVICE_PICK_NOUN,
  DEVICE_PICK_QUESTION,
  DEVICE_PLACE_CLOUD_MAC,
  placeMachineKey,
  type DevicePickKind,
  type DevicePickScope,
  type ResolvedDevicePick,
} from "../../../shared/devicePicks";

const SCOPE_WORDS: Readonly<Record<DevicePickScope, string>> = {
  chat: "for this chat",
  lane: "for this lane",
  project: "for this project",
  everywhere: "everywhere",
};

/** The one short line an agent ends its turn with while a device card is open. */
export function devicePickWaitingLine(kind: DevicePickKind): string {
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
  return `The person said No to "${DEVICE_PICK_QUESTION[kind]}". Don't do ${DEVICE_PICK_NOUN[kind]} on any computer, and don't ask again until they write to you. Carry on with the rest, and say in one line what you left out.`;
}

export function devicePickClosedMessage(kind: DevicePickKind): string {
  return `The person closed the card "${DEVICE_PICK_QUESTION[kind]}" without an answer. That is not a No. Nothing ran. Carry on with the rest of the task, and if it still needs ${DEVICE_PICK_NOUN[kind]}, ask them in one line of your reply.`;
}

/** Nothing to ask: no computer can do it, and none can be set up for it. */
export function devicePickNowhereMessage(kind: DevicePickKind): string {
  return `Not run: no computer of the person's can do ${DEVICE_PICK_NOUN[kind]} now, and ${BRAND.CLOUD_NAME} can't either. Carry on with the rest of the task, and tell them in one line what is missing.`;
}

/** How an agent's next command reaches the pick. Mac app work is typed with its computer; the others go there by themselves. */
function runItThereWords(pick: ResolvedDevicePick, kind: DevicePickKind): string {
  if (kind !== "mac") return `Run your command again without a --machine flag: ${BRAND.NAME} sends it there.`;
  const key = placeMachineKey(pick.place);
  const flag = key ? `with \`--machine ${key}\`` : pick.place === DEVICE_PLACE_CLOUD_MAC ? "with `--machine cloud --os mac`" : "without a --machine flag";
  return `Run your command again ${flag}.`;
}

export function devicePickPickedMessage(pick: ResolvedDevicePick, kind: DevicePickKind, resume: string | null): string {
  return [
    `The person answered "${DEVICE_PICK_QUESTION[kind]}": ${pick.label}, ${SCOPE_WORDS[pick.scope]}.`,
    pick.price ? "They agreed to its price." : "",
    resume
      ? `Run \`${resume}\` now, then carry on with its steps.`
      : runItThereWords(pick, kind),
  ].filter(Boolean).join(" ");
}

export function devicePickMovedMessage(pick: ResolvedDevicePick, kind: DevicePickKind): string {
  return `The person moved ${DEVICE_PICK_NOUN[kind]} to ${pick.label}, ${SCOPE_WORDS[pick.scope]}. Use it from now on, and don't use the old computer for it. ${runItThereWords(pick, kind)}`;
}

/** `daex devices ask` when the person's pick already answers it. */
export function devicePickSavedMessage(pick: ResolvedDevicePick, kind: DevicePickKind): string {
  return `The person already picked ${pick.label} for ${DEVICE_PICK_NOUN[kind]}, ${SCOPE_WORDS[pick.scope]}. ${runItThereWords(pick, kind)}`;
}

/** The agent asked for another place, and the person kept or changed it since they last wrote. */
export function devicePickSettledMessage(pick: ResolvedDevicePick, kind: DevicePickKind): string {
  return `The person just answered this: ${pick.label}, ${SCOPE_WORDS[pick.scope]}. Don't ask again until they write to you. If ${pick.label} can't do ${DEVICE_PICK_NOUN[kind]}, say so in one line and carry on with the rest.`;
}

/** An agent aimed at another place than the one the person picked. */
export function devicePickConflictMessage(pick: ResolvedDevicePick, kind: DevicePickKind): string {
  return [
    `Not run: the person picked ${pick.label} for ${DEVICE_PICK_NOUN[kind]}, ${SCOPE_WORDS[pick.scope]}.`,
    runItThereWords(pick, kind),
    `If ${pick.label} can't do this, ask them to change it: \`${BRAND.CLI} devices ask ${kind} --change --why "<reason>"\`.`,
  ].join(" ");
}
