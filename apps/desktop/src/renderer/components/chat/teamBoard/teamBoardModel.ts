import type { TeamBoardMember, TeamBoardPost, TeamBoardProvider, TeamBoardSnapshot, TeamBoardTask } from "../../../../shared/types/teamBoard";

/**
 * Member colours. One member keeps one colour everywhere on the board (feed,
 * cards, plan, graph and the chat's team card). Mid tones that read on the
 * light and the dark theme alike.
 */
const MEMBER_PALETTE = [
  "#5B8DEF", // blue
  "#2FA58B", // teal
  "#D9813B", // amber
  "#C25B9C", // magenta
  "#7A6FE0", // indigo
  "#4EA34E", // green
  "#D0564F", // red
  "#B0912E", // ochre
] as const;

/** The colour names Claude gives teammates, on the same palette. */
const NAMED_COLORS: Record<string, string> = {
  blue: MEMBER_PALETTE[0],
  cyan: MEMBER_PALETTE[1],
  orange: MEMBER_PALETTE[2],
  pink: MEMBER_PALETTE[3],
  purple: MEMBER_PALETTE[4],
  green: MEMBER_PALETTE[5],
  red: MEMBER_PALETTE[6],
  yellow: MEMBER_PALETTE[7],
};

const LEAD_COLOR = "var(--color-accent, #8B7CF6)";

function hashName(name: string): number {
  // FNV-1a: stable across runs and machines.
  let hash = 0x811c9dc5;
  for (let i = 0; i < name.length; i++) {
    hash ^= name.charCodeAt(i);
    hash = Math.imul(hash, 0x01000193);
  }
  return hash >>> 0;
}

/** A name that is not on the roster (a stray author): its hashed palette slot. */
function hashedColor(name: string): string {
  return MEMBER_PALETTE[hashName(name.toLowerCase()) % MEMBER_PALETTE.length]!;
}

export type TeamMemberColorFn = (name: string) => string;

/**
 * Colours for a roster. Members take distinct palette slots in roster (join)
 * order, after any colour the agent named itself, so two members on one board
 * never share a colour until the palette runs out. A name not on the roster
 * falls back to its hash. The iPhone (`TeamBoardColors`) does the same.
 */
export function memberColorFn(members: readonly TeamBoardMember[]): TeamMemberColorFn {
  const byName = new Map<string, string>();
  const taken = new Set<string>();
  for (const member of members) {
    if (member.lead) {
      byName.set(member.name, LEAD_COLOR);
      continue;
    }
    const named = member.color ? NAMED_COLORS[member.color.toLowerCase()] : undefined;
    if (named) {
      byName.set(member.name, named);
      taken.add(named);
    }
  }
  let next = 0;
  for (const member of members) {
    if (byName.has(member.name)) continue;
    const free = MEMBER_PALETTE.filter((color) => !taken.has(color));
    const color = free.length ? free[0]! : MEMBER_PALETTE[next++ % MEMBER_PALETTE.length]!;
    taken.add(color);
    byName.set(member.name, color);
  }
  return (name) => byName.get(name) ?? hashedColor(name);
}

/** Posts held by the view at most; older ones are let go (`truncatedBefore`). */
export const TEAM_BOARD_MAX_POSTS = 2_000;

/** Adds newly read posts to the held ones: deduped by id, in board order, capped. */
export function mergeTeamPosts(
  held: readonly TeamBoardPost[],
  incoming: readonly TeamBoardPost[],
): { posts: TeamBoardPost[]; dropped: boolean } {
  if (!incoming.length) return { posts: held as TeamBoardPost[], dropped: false };
  const ids = new Set(held.map((post) => post.id));
  const fresh = incoming.filter((post) => !ids.has(post.id));
  if (!fresh.length) return { posts: held as TeamBoardPost[], dropped: false };
  const merged = [...held, ...fresh];
  // A Claude team's posts come from several transcripts: order them by time.
  const last = held.at(-1);
  if (last && fresh.some((post) => post.seq < last.seq)) merged.sort((a, b) => a.seq - b.seq || a.id.localeCompare(b.id));
  const dropped = merged.length > TEAM_BOARD_MAX_POSTS;
  return { posts: dropped ? merged.slice(-TEAM_BOARD_MAX_POSTS) : merged, dropped };
}

export type TeamMemberGroups = {
  working: TeamBoardMember[];
  waiting: TeamBoardMember[];
  retired: TeamBoardMember[];
};

export function groupTeamMembers(members: readonly TeamBoardMember[]): TeamMemberGroups {
  const groups: TeamMemberGroups = { working: [], waiting: [], retired: [] };
  for (const member of members) groups[member.state].push(member);
  return groups;
}

const DONE_TAG = /\[done\]/i;

/**
 * Tasks with agy's `[done]` convention applied: a swarm worker posts
 * `[done]` when its piece is finished, and the plan file never carries status,
 * so a task whose owner posted it reads as done. A Claude team's task list
 * carries its own status, so it is left as it is. The iPhone does the same
 * (`WorkTeamBoardPlan.tasks`).
 */
export function tasksWithDonePosts(board: Pick<TeamBoardSnapshot, "provider" | "tasks" | "posts">): TeamBoardTask[] {
  const { tasks, posts } = board;
  if (board.provider !== "antigravity") return tasks as TeamBoardTask[];
  const done = new Set<string>();
  for (const post of posts) if (!post.system && DONE_TAG.test(post.text)) done.add(post.author);
  return tasks.map((task) => (task.owner && done.has(task.owner) && task.status !== "completed" ? { ...task, status: "completed" } : task));
}

/** Each member's newest post, for the member cards. */
export function latestPostByAuthor(posts: readonly TeamBoardPost[]): Map<string, TeamBoardPost> {
  const out = new Map<string, TeamBoardPost>();
  for (const post of posts) if (!post.system) out.set(post.author, post);
  return out;
}

export type TeamMentionEdge = { from: string; to: string; count: number };

/** Who called on whom, and how often: `@name` posts and `@all` to every other member. */
export function teamMentionEdges(posts: readonly TeamBoardPost[], members: readonly TeamBoardMember[]): TeamMentionEdge[] {
  const names = new Set(members.map((member) => member.name));
  const edges = new Map<string, TeamMentionEdge>();
  for (const post of posts) {
    if (post.system || !names.has(post.author)) continue;
    const targets = new Set(post.all ? names : post.mentions.filter((name) => names.has(name)));
    targets.delete(post.author);
    for (const to of targets) {
      const key = `${post.author}\u0000${to}`;
      const edge = edges.get(key) ?? { from: post.author, to, count: 0 };
      edge.count += 1;
      edges.set(key, edge);
    }
  }
  return [...edges.values()];
}

export function teamBoardTitle(snapshot: Pick<TeamBoardSnapshot, "title" | "goal" | "provider">): string {
  return snapshot.title?.trim() || snapshot.goal?.title || (snapshot.provider === "claude" ? "Agent team" : "Swarm");
}

export function teamProviderLabel(provider: TeamBoardProvider): string {
  return provider === "claude" ? "Claude agent team" : "Antigravity swarm";
}

/** Splits post text so `@name` mentions can be drawn in their member's colour. */
export function splitMentions(text: string, names: readonly string[]): Array<{ text: string; mention: string | null }> {
  if (!names.length || !text.includes("@")) return [{ text, mention: null }];
  const sorted = [...names, "all"].sort((a, b) => b.length - a.length);
  const escaped = sorted.map((name) => name.replace(/[.*+?^${}()|[\]\\]/g, "\\$&"));
  const pattern = new RegExp(`(^|[^\\p{L}\\p{Nd}_-])@(${escaped.join("|")})(?![\\p{L}\\p{Nd}_-])`, "giu");
  const parts: Array<{ text: string; mention: string | null }> = [];
  let last = 0;
  for (const match of text.matchAll(pattern)) {
    const start = (match.index ?? 0) + match[1]!.length;
    if (start > last) parts.push({ text: text.slice(last, start), mention: null });
    const name = sorted.find((candidate) => candidate.toLowerCase() === match[2]!.toLowerCase()) ?? match[2]!;
    parts.push({ text: `@${match[2]}`, mention: name });
    last = start + 1 + match[2]!.length;
  }
  if (last < text.length) parts.push({ text: text.slice(last), mention: null });
  return parts;
}

/** The event that opens a chat's team board (the swarm link, the chat card, the actions pane). */
export const OPEN_TEAM_BOARD_EVENT = "ade:chat:open-team-board";

export function requestOpenTeamBoard(sessionId: string | null | undefined): void {
  if (typeof window === "undefined") return;
  window.dispatchEvent(new CustomEvent(OPEN_TEAM_BOARD_EVENT, { detail: { sessionId: sessionId ?? null } }));
}

/**
 * A tool call that starts or joins a team: agy's swarm tool (`swarm` in
 * 1.5.22, `manage_swarm` later, also as an MCP-prefixed `…__manage_swarm`),
 * Claude's `TeamCreate`, or a Claude `Agent`/`Task` call that names a
 * `team_name`. The iPhone has the same rule (`workTeamStartProvider`).
 */
export function teamStartProvider(
  tool: string,
  args: unknown,
): { provider: TeamBoardProvider; teamName: string | null } | null {
  const name = tool.trim();
  if (name === "swarm" || name === "manage_swarm" || name.endsWith("__manage_swarm")) {
    return { provider: "antigravity", teamName: null };
  }
  const rawTeam = args && typeof args === "object" && !Array.isArray(args) ? (args as { team_name?: unknown }).team_name : null;
  const teamName = typeof rawTeam === "string" && rawTeam.trim() ? rawTeam.trim() : null;
  if (name === "TeamCreate") return { provider: "claude", teamName };
  return (name === "Agent" || name === "Task") && teamName ? { provider: "claude", teamName } : null;
}

/** Antigravity's own Swarm UI link (`sidecar://swarm/swarm_board/...`), which DAEX opens as its team board. */
export function isSwarmBoardLink(href: string | null | undefined): boolean {
  return typeof href === "string" && /^sidecar:\/\/swarm\/swarm_board(?:[/?#]|$)/i.test(href.trim());
}
