/** What a delete question says first when the chats that go had borrowed DAEX Cloud computers, and what such a computer is called. */

import { BRAND } from "./brand";
import { CLOUD_MAC_NAME, type CloudComputerOs } from "./cloudMac";

export type CloudRunnerDeleteSubject = "chat" | "sideChat" | "chats" | "session" | "sessions" | "lane" | "lanes" | "computer" | "computers" | "scout" | "items";

const BORROWED_BY_PHRASE: Readonly<Record<CloudRunnerDeleteSubject, string>> = {
  chat: "this chat borrowed",
  sideChat: "the side chat borrowed",
  chats: "these chats borrowed",
  session: "this session borrowed",
  sessions: "these sessions borrowed",
  lane: "this lane's chats borrowed",
  lanes: "these lanes' chats borrowed",
  computer: "this computer's chats borrowed",
  computers: "these computers' chats borrowed",
  scout: "this scout borrowed",
  items: "they borrowed",
};

/** "borrowed Mac": what a person calls one in a sentence. */
export function borrowedComputerNoun(os: CloudComputerOs | null | undefined): string {
  return os === "mac" ? "borrowed Mac" : "borrowed computer";
}

/** A borrowed computer in a list of computers: the name it was given, else what it is. A launch with no name calls it by its make. */
export function borrowedComputerName(name: string | null | undefined, os: CloudComputerOs | null | undefined): string {
  const given = name?.trim();
  if (given && given !== BRAND.CLOUD_NAME && given !== CLOUD_MAC_NAME) return given;
  return os === "mac" ? "Borrowed Mac" : "Borrowed computer";
}

/** "This also deletes the DAEX Cloud Mac this chat borrowed. …"; null when none were borrowed. */
export function cloudRunnerDeleteSentence(
  runners: readonly { os?: CloudComputerOs | null }[],
  subject: CloudRunnerDeleteSubject,
): string | null {
  if (!runners.length) return null;
  const by = BORROWED_BY_PHRASE[subject];
  if (runners.length === 1) {
    const what = runners[0]!.os === "mac" ? `the ${CLOUD_MAC_NAME}` : `the ${BRAND.CLOUD_NAME} computer`;
    return `This also deletes ${what} ${by}. Anything saved only on it is gone.`;
  }
  const macCount = runners.filter((runner) => runner.os === "mac").length;
  const linuxCount = runners.length - macCount;
  const what = macCount === 1 && linuxCount === 1
    ? `the ${BRAND.CLOUD_NAME} computer and ${CLOUD_MAC_NAME}`
    : linuxCount === 0
      ? `the ${macCount} ${BRAND.CLOUD_NAME} Macs`
      : `the ${runners.length} ${BRAND.CLOUD_NAME} computers`;
  return `This also deletes ${what} ${by}. Anything saved only on them is gone.`;
}

/** The same for a lane or a computer when not all its saved chats could be read (`unread`): one that nobody read can have borrowed another. */
export function runnersDeleteWarning(named: string | null, unread: boolean, subject: "lane" | "computer"): string | null {
  if (!unread) return named;
  const rest = `${BRAND.NAME} couldn't read all of this ${subject}'s chats. If ${named ? "another" : "one"} of them borrowed a ${BRAND.CLOUD_NAME} computer, that computer is deleted too.`;
  return named ? `${named} ${rest}` : rest;
}

/** Puts the borrowed computers' sentence in front of a delete question, when there is one. */
export function withBorrowedLead(warning: string | null | undefined, message: string): string {
  return warning ? `${warning} ${message}` : message;
}
