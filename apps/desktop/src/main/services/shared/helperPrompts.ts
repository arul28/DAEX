/**
 * How each prompt starts that DAEX sends for its own one-shot runs: chat
 * titles, status lines, lane names, next-prompt guesses. Most of those runs use
 * a folder of their own (`helperRunFolders.ts`). Qwen, Cursor and Copilot run
 * them in the lane's folder and save them in the person's session history, so
 * session discovery knows them by these words. Build a new helper prompt from
 * an entry of this list. When the words change, keep the old ones as an entry
 * too, because the saved runs still start with them.
 */
export const HELPER_PROMPT_OPENINGS = {
  chatTitle: "You title software development chat sessions.",
  chatMetadata: "You name the visible metadata for a software development chat",
  chatStatusLine: "You write a short status line for a software development chat",
  laneNameFromRequest: "Name a new git worktree lane after the work in the user's opening request.",
  laneName: "Name a git worktree lane.",
  branchVars: "Fill the variables of a git branch name pattern",
  nextPrompt: "Predict the next message the user will send to their coding agent.",
  turnEndAsk: "You read the end of an AI coding agent's reply to its user.",
  ctoStory: "You keep the running story of a long conversation between a person and their CTO",
  leadAvatar: "You design compact vector character avatars.",
} as const;

const OPENINGS = Object.values(HELPER_PROMPT_OPENINGS).map((text) => text.toLowerCase());

/** True for a prompt that starts with one of DAEX's own helper prompts. */
export function isHelperPrompt(prompt: string): boolean {
  // Some CLIs save the prompt in quotes.
  const text = prompt.trimStart().replace(/^"/u, "").toLowerCase();
  return OPENINGS.some((opening) => text.startsWith(opening));
}
