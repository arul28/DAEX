/**
 * A Claude Code agent team, read for DAEX's Team Board (`chat.getTeamBoard`).
 *
 * Claude Code (verified 2.1.321 to 2.1.337) runs in-process teammates beside
 * the lead session and writes each one's transcript next to the lead's:
 *
 *   <configHome>/projects/<slug>/<leadSessionId>.jsonl            the lead (this chat)
 *   <configHome>/projects/<slug>/<leadSessionId>/subagents/
 *     agent-<agentId>.jsonl       a teammate's transcript
 *     agent-<agentId>.meta.json   `{name, agentType, model, color, teamName,
 *                                  taskKind: "in_process_teammate", ...}`
 *   <configHome>/teams/<teamName>/config.json   the live roster (gone once the team ends)
 *   <configHome>/tasks/<teamName>/*.json        the team's task list, when it has one
 *
 * There is no shared board file: teammates and the lead talk through
 * `SendMessage({to, summary, message})` tool calls, so every such call in
 * these transcripts is a post. A teammate's state comes from its transcript's
 * last turn: a reply that ended its turn waits, anything else works. Every
 * read is read-only and bounded.
 */

import fs from "node:fs";
import path from "node:path";

import type {
  TeamBoardMember,
  TeamBoardMemberState,
  TeamBoardPost,
  TeamBoardSnapshot,
  TeamBoardTask,
  TeamBoardTaskStatus,
} from "../../../../shared/types/teamBoard";
import { compareTextNatural } from "../../../../shared/formatting";
import { resolveClaudeSdkTranscriptPathAsync } from "../claudeThinkingTranscriptRepair";
import { encodeTeamBoardCursor, readJsonlDelta, readSmallJsonObject, textField } from "./teamBoardTail";

const LEAD_NAME = "team-lead";
const LEAD_KEY = "lead";
const META_SUFFIX = ".meta.json";
const AGENT_FILE = /^agent-([A-Za-z0-9_-]{1,240})\.meta\.json$/;
const TEAM_NAME = /^[A-Za-z0-9_.-]{1,200}$/;
/** The lead's transcript is the whole chat; a first read looks at its newest part only. */
const LEAD_INITIAL_BYTES = 4 * 1024 * 1024;
const TEAMMATE_INITIAL_BYTES = 1024 * 1024;
const DELTA_MAX_BYTES = 4 * 1024 * 1024;
/** The tail of a teammate's transcript read to judge its state. */
const STATE_TAIL_BYTES = 64 * 1024;
const META_MAX_BYTES = 64 * 1024;
const CONFIG_MAX_BYTES = 1024 * 1024;
const TASK_MAX_BYTES = 64 * 1024;
const MAX_TEAMMATES = 200;
const MAX_TASKS = 300;
const POST_TEXT_LIMIT = 16_000;
const SHORT_TEXT_LIMIT = 400;

type Teammate = {
  agentId: string;
  name: string;
  role: string | null;
  model: string | null;
  color: string | null;
  transcript: string;
  metaMtimeMs: number;
  /** When the teammate joined: its transcript's first line. Orders the roster (and its colours). */
  joinedAtMs: number;
};

/** The time on a transcript's first line; 0 when it cannot be read. */
async function firstLineTimeMs(file: string): Promise<number> {
  let handle: fs.promises.FileHandle;
  try {
    handle = await fs.promises.open(file, "r");
  } catch {
    return 0;
  }
  try {
    const buffer = Buffer.alloc(8 * 1024);
    const { bytesRead } = await handle.read(buffer, 0, buffer.length, 0);
    const match = /"timestamp"\s*:\s*"([^"]+)"/.exec(buffer.subarray(0, bytesRead).toString("utf8"));
    const ms = match ? Date.parse(match[1]!) : NaN;
    return Number.isFinite(ms) ? ms : 0;
  } catch {
    return 0;
  } finally {
    await handle.close().catch(() => undefined);
  }
}

function str(value: unknown): string {
  return typeof value === "string" ? value.trim() : "";
}

type TeammateList = Array<Teammate & { teamName: string }>;

/**
 * The teammates found per `subagents/` folder, by the folder's mtime: a new
 * teammate adds files there, which moves it. A chat polled every 2 s then
 * costs one stat, not a read of every subagent's meta file.
 */
const teammateCache = new Map<string, { mtimeMs: number; teammates: TeammateList }>();
const TEAMMATE_CACHE_LIMIT = 32;

async function readTeammates(subagentsDir: string): Promise<TeammateList> {
  let mtimeMs: number;
  try {
    mtimeMs = (await fs.promises.stat(subagentsDir)).mtimeMs;
  } catch {
    return [];
  }
  const cached = teammateCache.get(subagentsDir);
  if (cached?.mtimeMs === mtimeMs) return cached.teammates;
  const teammates = await scanTeammates(subagentsDir);
  teammateCache.delete(subagentsDir);
  teammateCache.set(subagentsDir, { mtimeMs, teammates });
  if (teammateCache.size > TEAMMATE_CACHE_LIMIT) teammateCache.delete(teammateCache.keys().next().value!);
  return teammates;
}

async function scanTeammates(subagentsDir: string): Promise<TeammateList> {
  let entries: string[];
  try {
    entries = (await fs.promises.readdir(subagentsDir)).filter((name) => name.endsWith(META_SUFFIX));
  } catch {
    return [];
  }
  const out: TeammateList = [];
  for (const entry of entries.slice(0, MAX_TEAMMATES * 4)) {
    const agentId = AGENT_FILE.exec(entry)?.[1];
    if (!agentId) continue;
    const file = path.join(subagentsDir, entry);
    const meta = await readSmallJsonObject(file, META_MAX_BYTES);
    const teamName = str(meta?.teamName);
    const name = str(meta?.name);
    // A plain subagent has no team; only teammates belong on the board.
    if (!meta || !teamName || !name || !TEAM_NAME.test(teamName)) continue;
    let metaMtimeMs = 0;
    try {
      metaMtimeMs = (await fs.promises.stat(file)).mtimeMs;
    } catch {
      continue;
    }
    const transcript = path.join(subagentsDir, `agent-${agentId}.jsonl`);
    out.push({
      agentId,
      teamName,
      name,
      // A custom teammate's agent type is its own name: no role to show then.
      role: str(meta.agentType) && str(meta.agentType) !== name ? str(meta.agentType) : null,
      model: str(meta.model) || null,
      color: str(meta.color) || null,
      transcript,
      metaMtimeMs,
      joinedAtMs: (await firstLineTimeMs(transcript)) || metaMtimeMs,
    });
  }
  return out.sort((a, b) => a.joinedAtMs - b.joinedAtMs || a.name.localeCompare(b.name));
}

/** The last turn of a teammate's transcript: did its reply end the turn? */
async function teammateState(transcript: string): Promise<{ state: "working" | "waiting"; atMs: number | null } | null> {
  let handle: fs.promises.FileHandle;
  try {
    handle = await fs.promises.open(transcript, "r");
  } catch {
    return null;
  }
  try {
    const { size, mtimeMs } = await handle.stat();
    const length = Math.min(size, STATE_TAIL_BYTES);
    const buffer = Buffer.alloc(length);
    await handle.read(buffer, 0, length, size - length);
    const lines = buffer.toString("utf8").split("\n");
    for (let i = lines.length - 1; i >= 0; i--) {
      const line = lines[i]!;
      if (!line.includes('"type"')) continue;
      let record: Record<string, unknown>;
      try {
        record = JSON.parse(line) as Record<string, unknown>;
      } catch {
        continue;
      }
      if (record.type === "user") return { state: "working", atMs: mtimeMs };
      if (record.type !== "assistant") continue;
      const message = record.message && typeof record.message === "object" ? record.message as Record<string, unknown> : {};
      const content = Array.isArray(message.content) ? message.content as Array<Record<string, unknown>> : [];
      const callsTool = content.some((block) => block?.type === "tool_use") || message.stop_reason === "tool_use";
      return { state: callsTool ? "working" : "waiting", atMs: mtimeMs };
    }
    return { state: "working", atMs: mtimeMs };
  } catch {
    return null;
  } finally {
    await handle.close().catch(() => undefined);
  }
}

function messageText(value: unknown): string {
  if (typeof value === "string") return textField(value, POST_TEXT_LIMIT);
  // A structured message (a shutdown request, a plan approval): show its kind.
  if (value && typeof value === "object" && !Array.isArray(value)) {
    const kind = str((value as Record<string, unknown>).type);
    return kind ? `[${kind.replace(/_/g, " ")}]` : "";
  }
  return "";
}

/** The `SendMessage` calls in new transcript lines, as posts by `author`. */
function sendMessagePosts(lines: readonly string[], author: string): TeamBoardPost[] {
  const posts: TeamBoardPost[] = [];
  for (const line of lines) {
    // Most of a transcript is tool output; skip lines with no message call unparsed.
    if (!line.includes('"SendMessage"')) continue;
    let record: Record<string, unknown>;
    try {
      record = JSON.parse(line) as Record<string, unknown>;
    } catch {
      continue;
    }
    if (record.type !== "assistant") continue;
    const message = record.message && typeof record.message === "object" ? record.message as Record<string, unknown> : {};
    const content = Array.isArray(message.content) ? message.content as Array<Record<string, unknown>> : [];
    const timestamp = str(record.timestamp);
    const atMs = timestamp ? Date.parse(timestamp) : NaN;
    for (const block of content) {
      if (block?.type !== "tool_use" || block.name !== "SendMessage") continue;
      const input = block.input && typeof block.input === "object" ? block.input as Record<string, unknown> : {};
      const rawTo = str(input.to) || str(input.recipient);
      // A teammate writes to the lead as "main" or "team-lead".
      const to = rawTo === "main" ? LEAD_NAME : rawTo;
      const text = messageText(input.message ?? input.content);
      const summary = textField(input.summary, SHORT_TEXT_LIMIT).trim() || null;
      if (!text && !summary) continue;
      const id = str(block.id) || `${author}:${timestamp}:${posts.length}`;
      posts.push({
        id,
        seq: Number.isFinite(atMs) ? atMs : 0,
        author,
        mentions: to && to !== "*" ? [to] : [],
        all: to === "*",
        channel: null,
        summary,
        text: text || summary || "",
        at: Number.isFinite(atMs) ? new Date(atMs).toISOString() : null,
        system: false,
      });
    }
  }
  return posts;
}

function taskStatus(value: unknown): TeamBoardTaskStatus {
  const status = str(value);
  return status === "pending" || status === "in_progress" || status === "completed" ? status : "other";
}

async function readTasks(dir: string): Promise<TeamBoardTask[]> {
  let entries: string[];
  try {
    entries = (await fs.promises.readdir(dir)).filter((name) => name.endsWith(".json")).slice(0, MAX_TASKS);
  } catch {
    return [];
  }
  const tasks: TeamBoardTask[] = [];
  for (const entry of entries) {
    const raw = await readSmallJsonObject(path.join(dir, entry), TASK_MAX_BYTES);
    const title = textField(raw?.subject ?? raw?.title, SHORT_TEXT_LIMIT).trim();
    if (!raw || !title) continue;
    tasks.push({
      id: str(raw.id) || entry.slice(0, -".json".length),
      title,
      status: taskStatus(raw.status),
      // An agent id (`name@team`) names the member by its part before the `@`.
      owner: str(raw.owner).split("@")[0] || null,
    });
  }
  return tasks.sort((a, b) => compareTextNatural(a.id, b.id));
}

/** Claude Code's task-list folder name: anything outside `[A-Za-z0-9_-]` becomes `-`. */
function taskListDir(home: string, listId: string): string {
  return path.join(home, "tasks", listId.replace(/[^a-zA-Z0-9_-]/g, "-"));
}

/**
 * A team's task list: Claude Code files it under the team's name, or under
 * the lead session's own list id when that is set (2.1.337).
 */
async function readTeamTasks(home: string, teamName: string, leadSessionId: string): Promise<TeamBoardTask[]> {
  const byTeam = await readTasks(taskListDir(home, teamName));
  return byTeam.length ? byTeam : readTasks(taskListDir(home, leadSessionId));
}

/**
 * The agent team this Claude chat leads; null when its session never ran one.
 * `configHomes` are tried in order (null = the process default).
 */
export async function readClaudeTeamBoard(args: {
  claudeSessionId: string;
  cwd: string | null;
  configHomes: ReadonlyArray<string | null>;
  offsets: Record<string, number> | null;
}): Promise<TeamBoardSnapshot | null> {
  for (const configHome of args.configHomes) {
    const leadTranscript = await resolveClaudeSdkTranscriptPathAsync(args.claudeSessionId, args.cwd, configHome);
    if (!leadTranscript) continue;
    const all = await readTeammates(path.join(leadTranscript.slice(0, -".jsonl".length), "subagents"));
    if (!all.length) continue;
    // A session can run one team after another: show the newest.
    const teamName = all.reduce((newest, mate) => (mate.metaMtimeMs > newest.metaMtimeMs ? mate : newest)).teamName;
    const teammates = all.filter((mate) => mate.teamName === teamName).slice(0, MAX_TEAMMATES);
    // <configHome>/projects/<slug>/<id>.jsonl
    const home = path.dirname(path.dirname(path.dirname(leadTranscript)));
    const config = await readSmallJsonObject(path.join(home, "teams", teamName, "config.json"), CONFIG_MAX_BYTES);
    const liveNames = new Set(
      (Array.isArray(config?.members) ? config.members : [])
        .map((member) => str((member as Record<string, unknown> | null)?.name))
        .filter(Boolean),
    );

    const feeds: Array<{ key: string; file: string; author: string; initialBytes: number }> = [
      { key: LEAD_KEY, file: leadTranscript, author: LEAD_NAME, initialBytes: LEAD_INITIAL_BYTES },
      ...teammates.map((mate) => ({
        key: `agent-${mate.agentId}`,
        file: mate.transcript,
        author: mate.name,
        initialBytes: TEAMMATE_INITIAL_BYTES,
      })),
    ];
    const offsets: Record<string, number> = {};
    const posts: TeamBoardPost[] = [];
    let truncatedBefore = false;
    let reset = false;
    for (const feed of feeds) {
      const delta = await readJsonlDelta(feed.file, args.offsets?.[feed.key], {
        initialBytes: feed.initialBytes,
        maxBytes: DELTA_MAX_BYTES,
      });
      offsets[feed.key] = delta?.nextOffset ?? args.offsets?.[feed.key] ?? 0;
      if (!delta) continue;
      truncatedBefore ||= delta.truncatedBefore;
      reset ||= delta.reset;
      posts.push(...sendMessagePosts(delta.lines, feed.author));
    }
    posts.sort((a, b) => a.seq - b.seq || a.id.localeCompare(b.id));

    const members: TeamBoardMember[] = [{
      name: LEAD_NAME,
      role: "lead",
      model: null,
      state: config ? "working" : "retired",
      lead: true,
      color: null,
      waitingSince: null,
      lastActivityAt: null,
      transcriptId: null,
      transcriptUnavailableReason: "The team lead is this chat.",
    }];
    for (const mate of teammates) {
      let state: TeamBoardMemberState = "retired";
      let atMs: number | null = null;
      if (config && liveNames.has(mate.name)) {
        const run = await teammateState(mate.transcript);
        if (run) {
          state = run.state;
          atMs = run.atMs;
        }
      } else {
        // A teammate that left the team: only when it was last active.
        atMs = await fs.promises.stat(mate.transcript).then((stat) => stat.mtimeMs, () => null);
      }
      members.push({
        name: mate.name,
        role: mate.role,
        model: mate.model,
        state,
        lead: false,
        color: mate.color,
        waitingSince: null,
        lastActivityAt: atMs != null ? new Date(atMs).toISOString() : null,
        transcriptId: mate.agentId,
        transcriptUnavailableReason: null,
      });
    }

    return {
      provider: "claude",
      teamId: teamName,
      // Claude names an unnamed team after its lead session (`session-<8 hex>`): no title then.
      title: /^session-[0-9a-f]{8}$/i.test(teamName) ? null : teamName,
      goal: null,
      members,
      posts,
      tasks: await readTeamTasks(home, teamName, args.claudeSessionId),
      groups: [],
      cursor: encodeTeamBoardCursor(offsets),
      truncatedBefore,
      reset,
      cliConversationId: null,
    };
  }
  return null;
}
