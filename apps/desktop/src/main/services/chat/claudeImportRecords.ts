import { leftBranchEntries } from "./sessionEntryChain";

type JsonRecord = Record<string, unknown>;

function isRecord(value: unknown): value is JsonRecord {
  return Boolean(value) && typeof value === "object" && !Array.isArray(value);
}

function str(value: unknown): string | null {
  return typeof value === "string" && value.trim().length ? value : null;
}

/** Text of a message's content, without its tool results. */
function plainText(content: unknown): string {
  if (typeof content === "string") return content;
  if (!Array.isArray(content)) return "";
  return content
    .map((block) => (isRecord(block) && block.type === "text" && typeof block.text === "string" ? block.text : ""))
    .filter(Boolean)
    .join("\n");
}

function hasToolResult(content: unknown): boolean {
  return Array.isArray(content) && content.some((block) => isRecord(block) && block.type === "tool_result");
}

/**
 * The records of turns the person rewound. Claude keeps a session as a tree:
 * after a rewind the new prompt hangs off an older record, and the turns it
 * replaced stay in the file. Only a prompt that left the live chain, and what
 * follows from it, is dropped: parallel tool calls also branch the tree, and
 * those branches are part of the conversation.
 */
export function rewoundClaudeRecords(records: readonly unknown[]): ReadonlySet<unknown> {
  return leftBranchEntries(
    records.filter((record): record is JsonRecord => isRecord(record) && str(record.uuid) !== null),
    (entry) => entry.uuid as string,
    (entry) => str(entry.parentUuid) ?? str(entry.logicalParentUuid),
    {
      isLeaf: (entry) => entry.isSidechain !== true && (entry.type === "user" || entry.type === "assistant"),
      startsBranch: (entry) => entry.type === "user" && entry.isMeta !== true
        && !hasToolResult(isRecord(entry.message) ? entry.message.content : null),
    },
  );
}

/** What another agent told this session: a subagent's report, or a teammate's message. */
export type ClaudeAgentReport = {
  agentId: string;
  name: string | null;
  status: "completed" | "failed" | "stopped";
  text: string;
  parentToolUseId: string | null;
};

const TEAMMATE_MESSAGE = /<teammate-message\b([^>]*)>([\s\S]*?)<\/teammate-message>/gu;

function tag(text: string, name: string): string | null {
  // The last close: a report can hold the same tag itself.
  const start = text.indexOf(`<${name}>`);
  const end = text.lastIndexOf(`</${name}>`);
  if (start < 0 || end < start) return null;
  return text.slice(start + name.length + 2, end).trim() || null;
}

/**
 * The readable part of a teammate's message. An "idle" ping is JSON between
 * agents, but the teammate's report travels in its `result`.
 */
function teammateText(body: string): string | null {
  if (!body.startsWith("{")) return body || null;
  try {
    const ping = JSON.parse(body) as { type?: unknown; result?: unknown };
    return typeof ping.type === "string" ? str(ping.result)?.trim() ?? null : body;
  } catch {
    return body;
  }
}

/**
 * The agent reports in one message, or null when the person wrote it. Claude
 * stores these as user messages; shown as such they read as the person's own
 * words. An empty list is a message with nothing to show (a status ping, a
 * finished shell command).
 */
export function claudeAgentReports(origin: unknown, content: unknown): ClaudeAgentReport[] | null {
  const text = plainText(content).trim();
  const kind = isRecord(origin) ? str(origin.kind) : null;
  if (isRecord(origin) && origin.handback === true) {
    const report = str(origin.handbackReportText) ?? str(origin.body) ?? text;
    return report ? [{
      agentId: str(origin.senderTaskId) ?? str(origin.from) ?? "agent",
      name: str(origin.name),
      status: "completed",
      text: report.trim(),
      parentToolUseId: null,
    }] : [];
  }
  if (text.startsWith("<task-notification>")) {
    const result = tag(text, "result");
    if (!result) return [];
    const status = tag(text, "status")?.toLowerCase();
    return [{
      agentId: tag(text, "task-id") ?? "agent",
      name: /^Agent "(.+?)"/u.exec(tag(text, "summary") ?? "")?.[1] ?? null,
      status: status === "failed" || status === "error" ? "failed" : !status || status === "completed" ? "completed" : "stopped",
      text: result,
      parentToolUseId: tag(text, "tool-use-id"),
    }];
  }
  if (kind !== "peer" && !/^(?:Another Claude session sent a message:\s*)?<teammate-message\b/u.test(text)) return null;
  const reports: ClaudeAgentReport[] = [];
  for (const match of text.matchAll(TEAMMATE_MESSAGE)) {
    const body = teammateText(match[2]!.trim());
    if (!body) continue;
    const name = /\bteammate_id="([^"]+)"/u.exec(match[1]!)?.[1] ?? null;
    reports.push({ agentId: name ?? "teammate", name, status: "completed", text: body, parentToolUseId: null });
  }
  return reports;
}

/** Claude's own marker for a turn the person stopped, stored as their message. */
export function isClaudeInterruptMarker(text: string): boolean {
  return /^\[Request interrupted by user(?: for tool use)?\]$/u.test(text.trim());
}
