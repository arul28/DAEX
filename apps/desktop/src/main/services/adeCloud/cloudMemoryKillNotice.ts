import fs from "node:fs";
import { scrubString } from "../../../shared/sentry/scrub";
import { BRAND } from "../../../shared/brand";
import { cloudCatalogOf } from "../../../shared/adeCloud";
import { cloudOfferableSizes, cloudSizeWithMoreMemory, cloudTiers, type CloudTier } from "../../../shared/cloudTiers";

/**
 * What a chat is told when ADE Cloud's memory guard stopped a process
 * (`ade-cli/src/services/power/cloudMemoryGuard.ts`): a notice the person
 * sees in the chat, and a one-time note the agent reads ahead of its next
 * turn (the restart-note channel). Without them the agent saw only "Killed".
 */
export type CloudMemoryKillReport = {
  /**
   * The chat whose command it was: the `ADE_CHAT_SESSION_ID` in the stopped
   * process's environment. Null when it had none: every chat with a running
   * turn on this computer is told instead.
   */
  sessionId: string | null;
  pid: number;
  rssMb: number;
  /** This computer's memory. */
  totalMb: number;
  /** The stopped process's command line (the guard keeps 160 characters). */
  command: string;
};

/**
 * What one project's chat service did with a kill (`reportCloudMemoryKill`):
 * the chats it told, and `notAChat` when the process's `ADE_CHAT_SESSION_ID`
 * names a session of this project that is not an agent chat. A tracked agent
 * CLI's terminal carries its own terminal session id there, so the owner is
 * known and no chat is told; the terminal gets no notice (its own output
 * shows "Killed").
 */
export type CloudMemoryKillAnswer = { told: number; notAChat: boolean };

const COMMAND_LABEL_CHARS = 80;
const COMMAND_LABEL_WORDS = 4;

/**
 * The stopped command as a person reads it: the program and the words before
 * its first option, each path shortened to its last part
 * (`/usr/bin/node /w/node_modules/.bin/next build --token=…` reads
 * `node next build`). Options are left out, so an option's value (a token, a
 * password) never reaches the chat; what is left goes through the secret
 * scrubber too. At most 80 characters.
 */
export function cloudMemoryKillCommandLabel(command: string): string {
  const words: string[] = [];
  for (const word of command.trim().split(/\s+/).filter(Boolean)) {
    if (words.length >= COMMAND_LABEL_WORDS || (words.length > 0 && (word.startsWith("-") || word.includes("=")))) break;
    if (word.includes("=")) continue;
    words.push(word.includes("/") ? word.split("/").filter(Boolean).at(-1) ?? word : word);
  }
  const label = scrubString(words.join(" ")).replace(/["`]/g, "'");
  if (!label) return "a process";
  return label.length > COMMAND_LABEL_CHARS ? `${label.slice(0, COMMAND_LABEL_CHARS - 1).trimEnd()}…` : label;
}

function memoryText(mb: number): string {
  if (mb < 1024) return `${Math.max(0, Math.round(mb))} MB`;
  return `${(mb / 1024).toFixed(1).replace(/\.0$/, "")} GB`;
}

const totalText = (totalMb: number) => `${Math.max(1, Math.round(totalMb / 1024))} GB`;

/**
 * The size to ask for, by this build's own catalog: the notice is written with
 * no account at hand, and `cloud.tier_request` reads the account's own. The
 * server may offer more than this build knew to be offered, so a computer with
 * no bigger one there gets the next size the build knows, which `sure` says is
 * only maybe offered.
 */
function biggerSize(type: CloudTier["type"], totalGb: number): { size: CloudTier; sure: boolean } | null {
  const catalog = cloudCatalogOf(null);
  const offered = cloudSizeWithMoreMemory(type, totalGb, cloudTiers(catalog));
  if (offered) return { size: offered, sure: true };
  const known = cloudSizeWithMoreMemory(type, totalGb, cloudOfferableSizes(catalog));
  return known && { size: known, sure: false };
}

/** The chat notice: what was stopped, why, and how to get more memory, when the agent's card has a bigger size to ask for (`cloudMemoryKillResizeHint`). */
export function formatCloudMemoryKillNotice(kill: CloudMemoryKillReport, type: CloudTier["type"] = isFullCloudComputer() ? "vm" : "default"): string {
  const ask = biggerSize(type, kill.totalMb / 1024);
  return `This ${BRAND.CLOUD_NAME} computer ran out of memory (${totalText(kill.totalMb)}), so ${BRAND.NAME} stopped its biggest process, "${cloudMemoryKillCommandLabel(kill.command)}" (${memoryText(kill.rssMb)}), before the computer had to restart. `
    + (!ask
      ? "Fewer things running at once use less memory."
      : ask.sure
        ? "For more memory, move the lane to a bigger size: the agent can ask you for one."
        : "Fewer things running at once use less memory, and the agent can ask you for a bigger size when there is one.");
}

/** Whether this Linux cloud computer is a full one: only those have KVM. */
export const isFullCloudComputer = (): boolean => fs.existsSync("/dev/kvm");

/**
 * The one line that tells an agent what to do after a memory kill on a
 * computer of `totalGb`: ask the person for a bigger size on a card instead
 * of quietly narrowing the check (owner, 2026-12-10). It asks by memory, not
 * by a size's name: the request then takes the account's own next step
 * (`cloudSizeOfWord`), this computer's kind first, and its answer says when
 * that is a full computer. At the biggest there is none to ask for.
 */
export function cloudMemoryKillResizeHint(totalGb: number, type: CloudTier["type"] = isFullCloudComputer() ? "vm" : "default"): string {
  const ask = biggerSize(type, totalGb);
  if (!ask) return "There is no bigger size to ask for: use less memory (fewer parallel jobs) and tell the person.";
  const request = `Don't narrow the check or work around it: run \`${BRAND.CLI} cloud resize --request --memory ${ask.size.memoryGb} --reason "<what ran out of memory>"\` so the person can choose a bigger size.${ask.sure ? "" : ` If ${BRAND.CLOUD_NAME} doesn't offer one now, it says so: then use less memory (fewer parallel jobs) and tell the person.`}`;
  const full = ask.size.type === type
    ? ""
    : " Its answer names the size. When that is a full computer, say so in your reply: it uses several times the credits of this standard one, and the lane moves to a new computer.";
  return `${request}${full} If they already kept the size in this chat, don't ask again: tell them what you can't do at this size.`;
}

const SIGKILL_TEXT = [/\b(?:exit(?:ed with)? (?:code|status)|code)[\s:=]*137\b/i, /^Killed\s*$|\s\d+\s+Killed\s/m];

/**
 * Whether a shell tool result shows its command was SIGKILLed: exit code 137
 * (128 + 9) or the shell's "Killed" job line in its own stdout or stderr,
 * read before any JSON encoding (which would escape the line breaks). Only a
 * failed result counts (`failed`: the tool call failed; or a non-zero exit or
 * failed status in the result), so a command that merely prints such text
 * never matches. Not proof of memory: a timeout SIGKILLs too, so callers also
 * need the memory guard's report.
 */
export function shellResultLooksKilled(result: unknown, failed: boolean): boolean {
  const texts: string[] = [];
  let failedHere = failed;
  if (typeof result === "string") {
    texts.push(result);
  } else if (result && typeof result === "object") {
    const fields = result as Record<string, unknown>;
    for (const key of ["stderr", "stdout", "output", "error"]) {
      const value = fields[key];
      if (typeof value === "string") texts.push(value);
    }
    const code = fields.exitCode ?? fields.exit_code;
    if ((typeof code === "number" && code !== 0) || fields.status === "failed" || fields.status === "killed") failedHere = true;
  }
  return failedHere && texts.some((text) => SIGKILL_TEXT.some((pattern) => pattern.test(text)));
}

/** What an agent reads mid-turn when one of its shell commands was killed for memory (the Claude tool hook). */
export function buildCloudMemoryKillToolContext(totalGb: number, thisCommand: boolean): string {
  const what = thisCommand ? "this command" : "a process of this chat";
  return `${BRAND.NAME}: ${what} ran out of memory on this ${BRAND.CLOUD_NAME} computer (${Math.max(1, Math.round(totalGb))} GB) and was killed. ${cloudMemoryKillResizeHint(totalGb)}`;
}

/** The agent's one-time note ahead of its next turn. */
export function buildCloudMemoryKillNote(kill: CloudMemoryKillReport): string {
  return [
    `This ${BRAND.CLOUD_NAME} computer (${totalText(kill.totalMb)} memory) ran out of memory, so ${BRAND.NAME}'s memory guard killed its biggest process, "${cloudMemoryKillCommandLabel(kill.command)}" (pid ${kill.pid}, ${memoryText(kill.rssMb)}).`,
    kill.sessionId ? "It was started from this chat; a command that ended with \"Killed\" was stopped this way." : "A command of yours that ended with \"Killed\" was stopped this way.",
    cloudMemoryKillResizeHint(kill.totalMb / 1024),
  ].join(" ");
}
