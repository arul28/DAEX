/**
 * Antigravity's tool-call quirks, corrected before ADE reads an update.
 * Each one was seen on the wire (agy 1.5.6, Windows x64, 2026-11-12; the
 * path and command ones again on 1.5.19, 2026-11-28):
 *
 * - An edit's finished update names its file as a URL path, `/C:/Users/…`,
 *   where the permission request had `C:\Users\…`. A leading slash before a
 *   drive letter is dropped, so the row links to the real file.
 * - `write_file`'s finished diff gave one newline more than the file got
 *   (`alpha\n\n` for a file holding `alpha\n`; fixed in 1.5.9 by its release
 *   notes). Its `Content` argument is what was written, so a new file's text
 *   still comes from there.
 * - An edit's diff is only the replaced snippet (`oldText` "alpha", `newText`
 *   "beta"), so a hunk would always sit at line 1. When the edit has finished
 *   and the new snippet occurs exactly once in the file, the diff becomes the
 *   whole file before and after, so the hunk lands on its real lines. Any
 *   doubt (several matches, a large or unreadable file) keeps the snippet.
 * - `run_command` output starts with a header ("Created At: …", "Completed
 *   At: …", "Command exited with code N."; a command that went to the
 *   background has no time lines), then "Command output:" and the output, or
 *   "No output from the command.". The row shows the output; the exit code
 *   is in `rawOutput.exit_code` and goes on the row.
 * - `run_command`'s input names the command `CommandLine` (1.5.19), copied to
 *   `command` so the row opens while the command runs.
 * - File reads (800 lines at most) and MCP output (cut at about 10 KB) come
 *   in the finished update since 1.5.19, with no header; they are left as is.
 * - `read_file` names its file `AbsolutePath` and its range `StartLine` /
 *   `EndLine` (agy's tool schema, 1.5.19), so the row showed only `read_file`.
 *   It becomes `Read` with `file_path` (and `offset` / `limit`), as Grok's does.
 * - Lazy MCP calls (`call_mcp_tool`, 1.5.26+) are mapped by `agy`'s
 *   `stepview.KindTitleAndLocations` to `kind: "execute"` and
 *   `title: "MCP Tool <ToolName>"` with `rawInput: { ServerName, ToolName, Arguments }`.
 *   That made lazy MCP tools render as shell command rows and trip
 *   `AcpSupervisionGuard`. Rewrite them to `kind: "other"`, canonical
 *   `name: "mcp__<ServerName>__<ToolName>"`, and unwrapped `Arguments`.
 * - Eager DAEX MCP calls use single underscores (`mcp_daex-cto_<tool>`,
 *   `mcp_daex-apps_<tool>`). Canonicalize them to `mcp__<server>__<tool>` so
 *   `ctoQuietTurn`, `permissionPolicy`, and `chat-ui` activity labels match.
 */

import fs from "node:fs";

import { pathKey } from "../../../shared/pathCompare";
import type { AcpSessionUpdate, AcpToolCallContent } from "../acpProtocolTypes";

/** A file this size or smaller is read to place an edit's hunk. */
const EDIT_LOCATE_MAX_BYTES = 512 * 1024;

/** agy writes a Windows path as `/C:/Users/…`. */
export const WINDOWS_URL_PATH = /^\/([A-Za-z]:[\\/])/;
const COMMAND_HEADER = /^(?:Created At: [^\n]*\nCompleted At: [^\n]*\n)?Command exited with code -?\d+\.\n\n/;
const COMMAND_OUTPUT = "Command output:\n";
const NO_OUTPUT = "No output from the command.";
const CALL_MCP_TOOL_TITLE = /^MCP Tool(?:\s|$)/;
const DAEX_SINGLE_UNDERSCORE_MCP_NAME = /^mcp_(daex-cto|daex-apps)_([A-Za-z0-9_.-]+)$/;
const MAX_TRACKED_MCP_TOOL_CALL_IDS = 512;

/**
 * Bounded FIFO set of `toolCallId`s confirmed as lazy `call_mcp_tool` calls on
 * their opening frame (explicit `name: "call_mcp_tool"` or `{ ServerName, ToolName }`),
 * so follow-up `tool_call_update` frames without `rawInput` can safely drop off
 * `kind: "execute"` without misclassifying a genuine `run_command` whose title
 * happens to start with `"MCP Tool "`.
 */
const confirmedMcpToolCallIds = new Set<string>();

function rememberConfirmedMcpToolCallId(toolCallId: string): void {
  if (!toolCallId) return;
  if (confirmedMcpToolCallIds.has(toolCallId)) {
    confirmedMcpToolCallIds.delete(toolCallId);
  } else if (confirmedMcpToolCallIds.size >= MAX_TRACKED_MCP_TOOL_CALL_IDS) {
    const oldest = confirmedMcpToolCallIds.values().next().value;
    if (oldest !== undefined) confirmedMcpToolCallIds.delete(oldest);
  }
  confirmedMcpToolCallIds.add(toolCallId);
}

function hasCommandOutputSignal(
  update: Extract<AcpSessionUpdate, { sessionUpdate: "tool_call" | "tool_call_update" }>,
): boolean {
  const output = record(update.rawOutput);
  if (output && (typeof output.exit_code === "number" || typeof output.exitCode === "number")) {
    return true;
  }
  return Boolean(
    update.content?.some(
      (item) => item.type === "content" && item.content.type === "text" && COMMAND_HEADER.test(item.content.text),
    ),
  );
}

function record(value: unknown): Record<string, unknown> | null {
  return value && typeof value === "object" && !Array.isArray(value) ? (value as Record<string, unknown>) : null;
}

function commandOutput(text: string): string {
  const header = COMMAND_HEADER.exec(text);
  if (!header) return text;
  const rest = text.slice(header[0].length);
  if (rest.startsWith(COMMAND_OUTPUT)) return rest.slice(COMMAND_OUTPUT.length);
  return rest.trim() === NO_OUTPUT ? "" : rest;
}

/**
 * The whole file before and after one or more non-overlapping finished snippet
 * edits to `path`, when every hunk's new snippet occurs once in the file as it
 * is now (and their spans do not overlap). `null` when it cannot be sure.
 */
function placedEdits(
  path: string,
  hunks: readonly { oldText: string; newText: string }[],
): { oldText: string; newText: string } | null {
  if (!hunks.length) return null;
  let after: string;
  try {
    const stat = fs.statSync(path);
    if (!stat.isFile() || stat.size > EDIT_LOCATE_MAX_BYTES) return null;
    after = fs.readFileSync(path, "utf8");
  } catch {
    return null;
  }
  const located: Array<{ start: number; end: number; oldText: string }> = [];
  for (const hunk of hunks) {
    if (!hunk.newText.length || hunk.oldText === hunk.newText) return null;
    const at = after.indexOf(hunk.newText);
    if (at < 0 || after.indexOf(hunk.newText, at + 1) >= 0) return null;
    located.push({ start: at, end: at + hunk.newText.length, oldText: hunk.oldText });
  }
  located.sort((left, right) => left.start - right.start);
  for (let index = 1; index < located.length; index += 1) {
    if (located[index]!.start < located[index - 1]!.end) return null;
  }
  let before = after;
  for (let index = located.length - 1; index >= 0; index -= 1) {
    const span = located[index]!;
    before = `${before.slice(0, span.start)}${span.oldText}${before.slice(span.end)}`;
  }
  return { oldText: before, newText: after };
}

type DiffContent = Extract<AcpToolCallContent, { type: "diff" }>;

/**
 * Coalesce one or more diff hunks targeting the same file (`agy 1.5.22+`
 * multi-hunk `edit_file` emits one `diff` item per hunk). `acpEventTranslator`
 * keys file-change rows by path, so separate diff items for the same path would
 * overwrite each other and drop earlier hunks.
 */
function fixPathDiffs(
  path: string,
  hunks: readonly [DiffContent, ...DiffContent[]],
  writtenContent: string | null,
  finished: boolean,
): DiffContent {
  const first = hunks[0];
  if (hunks.length === 1 && (first.oldText === null || first.oldText === undefined || first.oldText === "")) {
    const newText = writtenContent ?? first.newText;
    return path === first.path && newText === first.newText ? first : { ...first, path, newText };
  }
  const placed = finished
    ? placedEdits(path, hunks.map((hunk) => ({ oldText: hunk.oldText ?? "", newText: hunk.newText })))
    : null;
  if (placed) return { ...first, path, ...placed };
  if (hunks.length === 1) return path === first.path ? first : { ...first, path };
  // Preview or unplaceable multi-hunk edit: combine every hunk so none is lost.
  return {
    ...first,
    path,
    oldText: hunks.map((hunk) => hunk.oldText ?? "").join("\n...\n"),
    newText: hunks.map((hunk) => hunk.newText).join("\n...\n"),
  };
}

/**
 * agy names a command's text `CommandLine` (and its folder `Cwd`); ADE's
 * reader looks for `command`, and with none opens the row only once the call
 * finishes, so a running command (one sent to the background above all)
 * first showed up already finished. Both are copied to the names it reads.
 */
function withCommandInput(update: Extract<AcpSessionUpdate, { sessionUpdate: "tool_call" | "tool_call_update" }>): typeof update {
  if (update.kind !== "execute") return update;
  const input = record(update.rawInput);
  const line = typeof input?.CommandLine === "string" ? input.CommandLine.trim() : "";
  if (!input || !line || typeof input.command === "string") return update;
  const cwd = typeof input.Cwd === "string" && input.Cwd.trim() ? { cwd: input.Cwd.trim() } : {};
  return { ...update, rawInput: { ...input, command: line, ...cwd } };
}

/** agy's names for a read's file (`AbsolutePath` in its tool schema) and the usual ones. */
const READ_PATH_KEYS = ["AbsolutePath", "FilePath", "Path", "TargetFile", "path"] as const;

function positiveLine(value: unknown): number | null {
  const line = typeof value === "number" ? value : typeof value === "string" ? Number(value) : NaN;
  return Number.isInteger(line) && line >= 1 ? line : null;
}

/**
 * agy's `read_file` names its file `AbsolutePath` and its range `StartLine` /
 * `EndLine` (1-based, both included), so the row showed only `read_file`. The
 * tool is named `Read` and the file copied to `file_path` (a range to
 * `offset` / `limit`), so the row shows the file like other providers' reads.
 */
function withReadInput(update: Extract<AcpSessionUpdate, { sessionUpdate: "tool_call" | "tool_call_update" }>): typeof update {
  // An update that only carries more input has no name; it is still the read's
  // when its input names the file the way `read_file` does.
  const input = record(update.rawInput);
  const named = update.name === "read_file";
  if (!named && !(update.kind === "read" && !update.name && typeof input?.AbsolutePath === "string")) return update;
  const renamed = named ? { ...update, name: "Read" } : update;
  if (!input || typeof input.file_path === "string") return renamed;
  const pathKey = READ_PATH_KEYS.find((key) => typeof input[key] === "string" && (input[key] as string).trim());
  if (!pathKey) return renamed;
  const filePath = (input[pathKey] as string).trim().replace(WINDOWS_URL_PATH, "$1");
  const start = positiveLine(input.StartLine);
  const end = positiveLine(input.EndLine);
  const range = start !== null
    ? { offset: start, ...(end !== null && end >= start ? { limit: end - start + 1 } : {}) }
    : {};
  return { ...renamed, rawInput: { ...input, file_path: filePath, ...range } };
}

function nonEmptyString(value: unknown): string | null {
  if (typeof value !== "string") return null;
  const trimmed = value.trim();
  return trimmed.length ? trimmed : null;
}

function readCaseInsensitiveKey(input: Record<string, unknown>, candidates: readonly string[]): unknown {
  for (const key of candidates) {
    if (Object.prototype.hasOwnProperty.call(input, key)) return input[key];
  }
  const lowered = new Map<string, unknown>();
  for (const [key, value] of Object.entries(input)) lowered.set(key.toLowerCase(), value);
  for (const key of candidates) {
    const match = lowered.get(key.toLowerCase());
    if (match !== undefined) return match;
  }
  return undefined;
}

function unwrapMcpToolArguments(raw: unknown): unknown {
  if (raw === undefined || raw === null) return {};
  if (typeof raw === "string") {
    const trimmed = raw.trim();
    if (!trimmed) return {};
    try {
      const parsed: unknown = JSON.parse(trimmed);
      return parsed !== null && typeof parsed === "object" ? parsed : { arguments: parsed };
    } catch {
      return { arguments: trimmed };
    }
  }
  return raw;
}

/**
 * Normalizes Antigravity's lazy `call_mcp_tool` and single-underscore eager
 * DAEX MCP tool calls (`mcp_daex-cto_*`, `mcp_daex-apps_*`) before command
 * detection, supervision checks, or event translation run.
 */
function withMcpToolNormalization(
  update: Extract<AcpSessionUpdate, { sessionUpdate: "tool_call" | "tool_call_update" }>,
): typeof update {
  const input = record(update.rawInput);
  const hasCommandInput = Boolean(
    input && typeof readCaseInsensitiveKey(input, ["CommandLine", "command", "cmd"]) === "string",
  );
  if (hasCommandInput) {
    confirmedMcpToolCallIds.delete(update.toolCallId);
    return update;
  }

  const isNamedCallMcpTool = update.name === "call_mcp_tool";
  const isTrackedCallMcpTool = confirmedMcpToolCallIds.has(update.toolCallId);
  const isMcpToolTitle = !update.name && CALL_MCP_TOOL_TITLE.test(update.title ?? "");

  if (isNamedCallMcpTool || isTrackedCallMcpTool || isMcpToolTitle) {
    const serverName = input
      ? nonEmptyString(readCaseInsensitiveKey(input, ["ServerName", "serverName", "server_name", "server"]))
      : null;
    const toolName = input
      ? nonEmptyString(readCaseInsensitiveKey(input, ["ToolName", "toolName", "tool_name", "name"]))
      : null;

    if (serverName && toolName) {
      rememberConfirmedMcpToolCallId(update.toolCallId);
      const rawArgs = readCaseInsensitiveKey(input!, ["Arguments", "arguments", "args"]);
      return {
        ...update,
        kind: "other",
        name: `mcp__${serverName}__${toolName}`,
        title: toolName,
        rawInput: unwrapMcpToolArguments(rawArgs),
      };
    }

    // Follow-up `tool_call_update` frame without `{ ServerName, ToolName }`:
    // only switch `kind` off `"execute"` when we confirmed this call is
    // `call_mcp_tool` (explicit name or tracked from its opening frame) AND it
    // carries no `run_command` completion signals (`exit_code` / `COMMAND_HEADER`),
    // so a genuine `run_command` whose title starts with `"MCP Tool "` stays
    // `kind: "execute"` and keeps its header stripped.
    if ((isNamedCallMcpTool || isTrackedCallMcpTool) && !hasCommandOutputSignal(update)) {
      if (isNamedCallMcpTool) rememberConfirmedMcpToolCallId(update.toolCallId);
      const next: typeof update = { ...update, kind: "other" };
      if (isNamedCallMcpTool) delete next.name;
      return next;
    }
  }

  const daexSource = (typeof update.name === "string" && update.name)
    || (!update.name && typeof update.title === "string" ? update.title : null);
  const daexMatch = daexSource ? DAEX_SINGLE_UNDERSCORE_MCP_NAME.exec(daexSource) : null;
  if (daexMatch) {
    return { ...update, name: `mcp__${daexMatch[1]}__${daexMatch[2]}` };
  }

  return update;
}

export function normalizeAntigravitySessionUpdate(raw: AcpSessionUpdate): AcpSessionUpdate {
  if (raw.sessionUpdate !== "tool_call" && raw.sessionUpdate !== "tool_call_update") return raw;
  const update = withReadInput(withCommandInput(withMcpToolNormalization(raw)));
  if (!update.content?.length) return update;
  const input = record(update.rawInput);
  const writtenContent = update.name === "write_file" && typeof input?.Content === "string" ? input.Content : null;
  const isCommand = update.kind === "execute";
  const finished = update.status === "completed";
  let changed = false;
  const diffsByPath = new Map<string, { path: string; hunks: [DiffContent, ...DiffContent[]] }>();
  for (const item of update.content) {
    if (item.type !== "diff") continue;
    const normalizedPath = item.path.replace(WINDOWS_URL_PATH, "$1");
    const key = pathKey(normalizedPath);
    const bucket = diffsByPath.get(key);
    if (bucket) bucket.hunks.push(item);
    else diffsByPath.set(key, { path: normalizedPath, hunks: [item] });
  }
  const content: AcpToolCallContent[] = [];
  for (const item of update.content) {
    if (item.type === "diff") {
      const key = pathKey(item.path.replace(WINDOWS_URL_PATH, "$1"));
      const group = diffsByPath.get(key);
      if (!group) {
        changed = true;
        continue;
      }
      diffsByPath.delete(key);
      const next = fixPathDiffs(group.path, group.hunks, writtenContent, finished);
      if (group.hunks.length > 1 || next !== item) changed = true;
      content.push(next);
      continue;
    }
    // Command output is only rewritten on a command, never on other tools' text.
    if (isCommand && item.type === "content" && item.content.type === "text") {
      const text = commandOutput(item.content.text);
      if (text !== item.content.text) {
        changed = true;
        content.push({ ...item, content: { ...item.content, text } });
        continue;
      }
    }
    content.push(item);
  }
  return changed ? { ...update, content } : update;
}
