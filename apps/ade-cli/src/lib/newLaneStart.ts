import { BRAND } from "../../../desktop/src/shared/brand";
import { quotePrintedWord } from "../../../desktop/src/shared/shell";

const LANE_VALUE_FLAGS: ReadonlySet<string> = new Set([
  "--lane", "--lane-id", "--lane-name", "--name", "--description", "--desc", "--from", "--on", "--branch-name", "--existing-branch",
]);
const LANE_FLAGS: ReadonlySet<string> = new Set(["--auto-create-lane", "--create-lane", "--new-lane"]);
const PROMPT_FLAGS: ReadonlySet<string> = new Set(["--prompt", "--message", "--initial-input", "--prompt-file", "--text-file"]);

/** The `daex new chat` flags that are about the chat, ready to paste: no lane flag, and the prompt as a placeholder. */
export function newChatFlagsWithoutLane(args: readonly string[]): string {
  const kept: string[] = [];
  let hasPrompt = false;
  for (let index = 0; index < args.length; index += 1) {
    const token = args[index]!;
    if (token === "--") {
      hasPrompt = true;
      break;
    }
    const flag = token.split("=", 1)[0]!;
    if (LANE_FLAGS.has(flag)) continue;
    const isPrompt = PROMPT_FLAGS.has(flag);
    if (isPrompt || LANE_VALUE_FLAGS.has(flag)) {
      hasPrompt ||= isPrompt;
      if (token === flag) index += 1;
      continue;
    }
    kept.push(quotePrintedWord(token));
  }
  return [...kept, ...(hasPrompt ? ['--prompt "<the same prompt>"'] : [])].join(" ");
}

/** The global flags that picked the brain and the project, ready to paste after `daex`: a command printed without them can reach another one. */
export function printedTargetFlags(target: {
  requireSocket: boolean;
  socketPath: string | null;
  projectSelector?: string | null;
  projectRoot: string | null;
  workspaceRoot: string | null;
}): string {
  const project = target.projectSelector ?? target.projectRoot;
  return [
    ...(target.requireSocket ? [" --socket", ...(target.socketPath ? [` ${quotePrintedWord(target.socketPath)}`] : [])] : []),
    ...(project ? [` --project-root ${quotePrintedWord(project)}`] : []),
    ...(target.workspaceRoot ? [` --workspace-root ${quotePrintedWord(target.workspaceRoot)}`] : []),
  ].join("");
}

/** The flags that picked another computer, and the project on it, ready to paste after a command. */
export function printedMachineFlags(target: { machine?: string | null; machineProject?: string | null }): string {
  const machine = target.machine?.trim();
  const project = target.machineProject?.trim();
  if (!machine) return "";
  return ` --machine ${quotePrintedWord(machine)}${project ? ` --machine-project ${quotePrintedWord(project)}` : ""}`;
}

/**
 * No answer came back about a new chat's first message. A second copy starts
 * the work twice, and one read shows only the newest part of the transcript:
 * only a whole one without the prompt says that it did not arrive.
 */
export function lostFirstMessageAction(read: string, sendPrompt: string): string {
  return `Don't send it again yet: it may have arrived. Read the whole transcript: \`${read} --page --text\`, `
    + `and while it prints a \`more:\` line, the older page: \`${read} --page --cursor <n> --text\`. `
    + "The prompt is there: it arrived. You can't read every page, or the oldest one was cut to fit: don't send it, ask the person. "
    + `Only if no page has the prompt, and a second whole read after a minute has none either: ${sendPrompt}.`;
}

/**
 * `daex new chat --lane auto` stopped after it made the lane, or may have: the
 * same command again would make a second lane and a second helper, so the error
 * names the one that goes on. Null when nothing was made.
 */
export function newLaneStartFailure(start: {
  laneName: string;
  /** `daex new chat` or `daex new cli`. */
  surface: "chat" | "cli";
  /** The prompt goes out in a step after the chat's own, so a chat whose answer got lost never got it. */
  promptIsNextStep: boolean;
  /** `printedTargetFlags` of the command. */
  targetFlags: string;
  /** `newChatFlagsWithoutLane` of the command. */
  chatFlags: string;
  /** The lane it made; null when that answer never came. */
  laneId: string | null;
  /** `printedMachineFlags` of the command. */
  machineFlags: string;
  /** The failed step may have run: no answer came back. */
  answerLost: boolean;
}): { message: string; laneId?: string; nextAction: string } | null {
  const { laneId, answerLost } = start;
  if (!laneId && !answerLost) return null;
  const on = start.machineFlags;
  const daex = `daex${start.targetFlags}`;
  const goOn = `\`${daex} new ${start.surface}${on} --lane ${laneId ?? "<its id>"}${start.chatFlags ? ` ${start.chatFlags}` : ""}\``;
  if (!laneId) {
    return {
      message: `The answer got lost, so lane "${start.laneName}" may exist. No chat was started.`,
      nextAction: `Look for the lane first: \`${daex} lanes list${on} --text\`. It is there: start the chat in it with ${goOn}. It is not there: it may still be on its way, so look again after a minute, and only then start again.`,
    };
  }
  const sendPrompt = start.promptIsNextStep
    ? ` It is there: it did not get its first message, so send it with \`${daex} chat message <its id> --kind auto${on} --text "<the same prompt>"\`.`
    : "";
  return answerLost
    ? {
        message: `${BRAND.NAME} made lane ${laneId}, but the answer about its chat got lost, so the chat may exist.`,
        laneId,
        nextAction: `Look for the chat first: \`${daex} chat list --lane ${laneId}${on} --text\`.${sendPrompt} It is not there: look again after a minute, and only then start it in that lane with ${goOn}.`,
      }
    : {
        message: `${BRAND.NAME} made lane ${laneId}, but its chat did not start.`,
        laneId,
        nextAction: `Start the chat in that lane, never in a second one: ${goOn}.`,
      };
}
