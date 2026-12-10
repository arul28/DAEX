/**
 * The Team Board: one read-only view of a multi-agent team that a chat runs,
 * whatever agent runs it. Antigravity's `/swarm` (its board, roster and plan
 * files) and Claude Code's agent teams (teammates' `SendMessage` calls, the
 * team roster and task list) both map to this shape.
 *
 * `chat.getTeamBoard` reads it on the chat's machine. The first call returns
 * the newest posts; each later call passes the `cursor` it got back and gets
 * only the posts written since. Members, tasks and the goal always come whole
 * (they are small and change in place).
 */

export type TeamBoardProvider = "antigravity" | "claude";

/**
 * An agent conversation id as the team board accepts it (an Antigravity
 * conversation, a Claude agent id): word characters and dashes only, so it can
 * never name a path outside the agent's own folder.
 */
export function isAgentConversationId(value: string): boolean {
  return /^[\w-]+$/.test(value);
}

/** Working: running now. Waiting: idle until a post or a task wakes it. Retired: stopped for good. */
export type TeamBoardMemberState = "working" | "waiting" | "retired";

export type TeamBoardMember = {
  name: string;
  /** The member's role or agent type (`planner`, `general-purpose`), when one is set. */
  role: string | null;
  model: string | null;
  state: TeamBoardMemberState;
  /** The coordinator or team lead. */
  lead: boolean;
  /** The colour the agent itself gave the member (Claude teammates), as a CSS colour name. */
  color: string | null;
  /** ISO time of the member's newest activity that the reader saw. */
  lastActivityAt: string | null;
  /**
   * The id to pass as `agentId` to `chat.getSubagentTranscript` for this
   * member's own transcript; null when none can be read.
   */
  transcriptId: string | null;
  /** Why the transcript cannot be opened, when `transcriptId` is null. */
  transcriptUnavailableReason: string | null;
};

export type TeamBoardPost = {
  /** Stable across reads: the board seq (Antigravity) or the tool call id (Claude). */
  id: string;
  /** Order on the board; posts from several Claude transcripts sort by `at` first. */
  seq: number;
  author: string;
  /** Members the post names (`@name`); `all` is true for `@all` or a broadcast. */
  mentions: string[];
  all: boolean;
  /** Null for the main channel. */
  channel: string | null;
  /** A short summary the author gave (Claude `SendMessage.summary`). */
  summary: string | null;
  text: string;
  /** ISO time, when known. */
  at: string | null;
  /** A channel change or another system line, not a post. */
  system: boolean;
};

export type TeamBoardTaskStatus = "pending" | "in_progress" | "completed" | "other";

export type TeamBoardTask = {
  id: string;
  title: string;
  status: TeamBoardTaskStatus;
  owner: string | null;
};

/** A group of tasks by the outcome it delivers (Antigravity `plan.json` threads). */
export type TeamBoardGroup = {
  id: string;
  title: string;
  goal: string | null;
  taskIds: string[];
};

export type TeamBoardSnapshot = {
  provider: TeamBoardProvider;
  /** The swarm's coordinator conversation id (Antigravity) or the team name (Claude). */
  teamId: string;
  title: string | null;
  goal: { title: string; line: string | null } | null;
  members: TeamBoardMember[];
  /** The posts after the cursor that was passed, or the newest posts when none was. */
  posts: TeamBoardPost[];
  tasks: TeamBoardTask[];
  groups: TeamBoardGroup[];
  /** Pass this back to get only newer posts. Opaque. */
  cursor: string;
  /** Older posts exist that this read did not return. */
  truncatedBefore: boolean;
  /** The board was rewritten since the cursor: drop the posts already held. */
  reset: boolean;
  /** The agent conversation to open in the agent's own CLI (`agy --conversation <id>`); null when none. */
  cliConversationId: string | null;
};

export type TeamBoardArgs = {
  sessionId: string;
  cursor?: string | null;
};
