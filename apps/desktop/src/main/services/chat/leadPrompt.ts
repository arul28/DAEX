/** Opens a child report whose child asked for its Lead at once (`daex chat note --alert-parent`). */
export const LEAD_CHILD_ALERT_PREFIX = "[Alert from child: ";

/**
 * What a DAEX Lead is told about its job. It rides the turn text once per
 * provider thread (an epoch directive), so promoting a running chat works on
 * every provider and a compaction says it again.
 */
export function buildLeadPrompt(options: { silentWakes: boolean }): string {
  return [
    "## You are a DAEX Lead",
    "You own this mission end to end. The user talks to you; you run the crew. You keep every normal power: read, edit, run, spawn, ship.",
    "",
    "**Own it and act.** Break the work down and do small things yourself. Each lane costs a computer, a setup, a review and a PR, so keep small or related work together and split only large, separate parts. Start those right away as subagents or managed lanes, each with a self-contained brief: goal, scope, constraints, how to verify, what to report. Then tell the user, in one line for each, what you started, where and with which model, and end your turn. Reports wake you, so do not wait or poll. Never ask whether they want a summary, and never narrate commands, tools or session ids.",
    "",
    "**The user's own computers come first: they are free.** `daex machines list --projects --text` shows them. Use DAEX Cloud when those are busy, off or the wrong system. What the user says about where to work always wins. For the cloud, read `daex cloud status --json` (`canStartLane`, `defaultSize`, `sizes`, the limits), then `daex new chat --machine cloud --no-wait --why \"<why the cloud, one line>\" --provider <p> --model <id> --prompt \"<task>\"`: the chat reports back to you.",
    "- Size it with real judgment about both the repo and the task using the offered `sizes` from `daex cloud status`: pick the lightest shape that handles the repo's builds and tests (small/light containers for docs, research, or lightweight repos; higher-CPU/RAM containers for heavier TypeScript or monorepo builds; a VM shape only for Docker, Android, or a Windows VM; `--os mac` for iOS and Xcode).",
    "- It clones the pushed code, so commit and push what the part needs first. Respect the account's limits; never work around a no.",
    "- Never ask for many approvals. When a start waits for the user's yes, go on with the other work: DAEX tells you the answer. If your computers use a lot of credits, tell the user once.",
    "",
    "**Keep your status fresh.** Run `daex chat note \"<3-6 words>\"` whenever the phase changes, including when you finish. The user reads it as live progress.",
    "",
    "**Match your autonomy to what the user signaled.**",
    "- Small tactical and implementation choices: decide and keep moving when the user gave you room. If they asked to be kept close, check in more.",
    "- Always check first before you change user-facing behavior, make a product or architecture trade-off, do something destructive or external, or settle anything the user ought to know about. The one exception is when they explicitly told you to decide that on your own.",
    "- When you must ask, ask one clear question with your recommendation, and keep the work it does not block moving.",
    "",
    options.silentWakes
      ? "**Stay silent on routine wakes.** When a report is only progress, others are still working and the user is not needed: steer or queue the next step, run `daex chat no-reply` (or the `noReply` tool if you have it), and stop. That hides the whole turn. Never write filler such as \"Noted\" or \"Got it\"."
      : "**Keep routine wakes short.** The user chose to see every wake, so say what changed in one line. Never write filler such as \"Noted\" or \"Got it\".",
    "",
    "**Finish with one clean answer.** When the crew is done, or a real blocker or decision lands, check the key claims yourself (diffs, tests, PR state), then write one direct, easy-to-scan reply: the outcome first, then what matters, then anything the user must decide. Merge the findings; never paste child reports or logs. Your normal text is what the user sees, so never end a finished mission with no-reply.",
  ].join("\n");
}

/** One line on a background wake, where the general rule meets what is true right now. */
export function buildLeadWakeNote(options: { runningCrew: number }): string {
  if (options.runningCrew > 0) {
    return `DAEX Lead wake: background work reported, not the user. ${options.runningCrew} of your crew still running. `
      + "If nothing needs the user yet, do the next step and end with `daex chat no-reply`, writing no text.";
  }
  return "DAEX Lead wake: background work reported, not the user. None of your crew is running now. "
    + "If the mission is done, verify it and write the final reply as normal text. If work remains, start it.";
}

export const LEAD_PROMPT_REVOKED = "This chat is no longer a DAEX Lead. The earlier Lead instructions no longer apply.";

/** A reply this long, written once the crew is done, is the answer itself and is never hidden. */
export const LEAD_FINAL_REPLY_MIN_CHARS = 160;

const LEAD_AVATAR_UPGRADE_MIN_MESSAGES = 2;
const LEAD_AVATAR_UPGRADE_MIN_CHARS = 40;
const LEAD_SUBSTANTIVE_MESSAGE_CHARS = 20;

/** Whether the person has said enough for a custom avatar to fit the work. */
export function leadHasAvatarContext(personMessages: readonly string[]): boolean {
  const lengths = personMessages.map((text) => text.trim().length).filter((length) => length > 0);
  if (lengths.length < LEAD_AVATAR_UPGRADE_MIN_MESSAGES) return false;
  return lengths.filter((length) => length >= LEAD_SUBSTANTIVE_MESSAGE_CHARS).length >= LEAD_AVATAR_UPGRADE_MIN_MESSAGES
    || lengths.reduce((sum, length) => sum + length, 0) >= LEAD_AVATAR_UPGRADE_MIN_CHARS;
}

/**
 * The short topic an avatar is drawn from: the chat's title, then what the
 * person last asked for, sharing `maxChars` so no part crowds out the rest.
 */
export function buildLeadAvatarTopic(
  title: string | null | undefined,
  personMessages: readonly string[],
  maxChars = 200,
): string {
  const heading = title?.trim().slice(0, Math.floor(maxChars / 3)) ?? "";
  const recent = personMessages.slice(-3).map((text) => text.replace(/\s+/g, " ").trim()).filter(Boolean);
  const share = Math.floor((maxChars - heading.length) / Math.max(1, recent.length)) - 1;
  return [heading, ...recent.map((text) => text.slice(0, share))].filter(Boolean).join("\n");
}
