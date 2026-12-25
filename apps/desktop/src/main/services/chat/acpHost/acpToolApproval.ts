/**
 * What an ACP agent asks to run, read strictly from its permission request.
 *
 * DAEX gives two answers without a card: to a command that only reads in plan
 * mode, and to a call the person already allowed for this chat. Both answer
 * for the person. So a call that this module cannot read whole is "not known",
 * and the card is shown.
 */

import path from "node:path";
import { isDeepStrictEqual } from "node:util";
import { isAllowOptionKind } from "../../../../shared/providerOptionChooser";
import { parseMcpToolName } from "../../../../shared/permissionPolicy";
import type { AcpSessionGrantScope } from "../../../../shared/sessionAllowLabel";
import { shellInvocationIsReadOnly } from "../readOnlyShellCommand";
import { WINDOWS_URL_PATH } from "./acpDialects/antigravitySessionUpdates";
import type { AcpPendingPermission } from "./acpPermissionBridge";

type ToolCall = AcpPendingPermission["toolCall"];

/** The names agents give a command's text: `CommandLine` is Antigravity's `run_command`. */
const COMMAND_KEYS: readonly string[] = ["command", "cmd", "CommandLine"];
/** `directory` is Qwen's. */
const CWD_KEYS: readonly string[] = ["cwd", "Cwd", "directory", "workdir"];
const FILE_KEYS: readonly string[] = ["file_path", "filePath", "path", "Path", "AbsolutePath", "TargetFile"];
/** Folded names of an edit's text and options: they say what changes in the file, never which file. */
const EDIT_CONTENT_KEYS: ReadonlySet<string> = new Set([
  "content", "codecontent", "oldstring", "newstring", "oldtext", "newtext", "targetcontent", "replacementcontent",
  "replacement", "replaceall", "allowmultiple", "append", "overwrite", "startline", "endline", "instruction",
]);
/** Folded names of an edit's list of changes (Antigravity's `Edits`). Each one is read like the call itself. */
const EDIT_LIST_KEYS: ReadonlySet<string> = new Set(["edits", "replacementchunks"]);
/** Folded names of fields that change what runs. DAEX reads only the exact names above, so any other spelling means "not known". */
const COMMAND_LIKE_KEYS: ReadonlySet<string> = new Set([
  "command", "cmd", "commandline", "commands", "script", "args", "argv", "arguments", "env", "environment", "shell",
]);
const CWD_LIKE_KEYS: ReadonlySet<string> = new Set(["cwd", "workdir", "workingdirectory", "directory", "dir"]);
/** Antigravity's `call_mcp_tool` wrapper, which also arrives as `kind: "execute"`. */
const MCP_WRAPPER_KEYS: ReadonlySet<string> = new Set(["servername", "toolname"]);
/** Fields that say how a call is shown or waited for, not what it does. Two calls for one command differ in them. */
const DISPLAY_KEYS: ReadonlySet<string> = new Set([
  "toolaction", "toolsummary", "description", "explanation", "title", "waitmsbeforeasync", "timeout", "timeoutms",
  "notificationtimeoutseconds",
]);
/** Folded names of fields that let a command run on after its call. They give a command that only reads nothing more. */
const RUN_ON_KEYS: ReadonlySet<string> = new Set(["isbackground", "runinbackground", "disabletimeout"]);

function record(value: unknown): Record<string, unknown> | null {
  return value && typeof value === "object" && !Array.isArray(value) ? value as Record<string, unknown> : null;
}

/** A field's name without its case or separators, so no other spelling of it is missed. */
function foldedKey(key: string): string {
  return key.toLowerCase().replace(/[^a-z0-9]/g, "");
}

function isEmpty(value: unknown): boolean {
  return value === undefined || value === null || value === ""
    || (typeof value === "object" && Object.keys(value).length === 0);
}

/** False when the call carries a second input that differs. Antigravity sends a copy of `rawInput` as `args`. */
function inputsAgree(toolCall: ToolCall): boolean {
  const { args } = toolCall as { args?: unknown };
  return isEmpty(args) || isDeepStrictEqual(args, toolCall.rawInput);
}

/** Whether a path goes up with `..`. After a link that is not the folder its text gives (`/repo/link/..`), so DAEX does not judge it. */
function goesUp(place: string): boolean {
  return /(^|[\\/])\.\.([\\/]|$)/.test(place);
}

/** The one string these fields agree on; null when none is set; undefined when they differ or one is not a string. */
function agreedText(input: Record<string, unknown>, keys: readonly string[]): string | null | undefined {
  let agreed: string | null = null;
  for (const key of keys) {
    const value = input[key];
    if (isEmpty(value)) continue;
    if (typeof value !== "string" || (agreed !== null && agreed !== value)) return undefined;
    agreed = value;
  }
  return agreed;
}

type ShellCall = {
  command: string;
  /** Absolute. */
  cwd: string;
  /** False when the call names no folder, or one that depends on where the agent's shell is. */
  namesFolder: boolean;
  otherInput: [string, unknown][];
};

/** The one shell command an `execute` call runs, or null when the call does not name exactly one. */
function shellCallOf(toolCall: ToolCall, sessionCwd: string): ShellCall | null {
  const input = record(toolCall.rawInput);
  if (toolCall.kind !== "execute" || !input || !inputsAgree(toolCall)) return null;
  const otherInput: [string, unknown][] = [];
  for (const [key, value] of Object.entries(input)) {
    if (isEmpty(value) || COMMAND_KEYS.includes(key) || CWD_KEYS.includes(key)) continue;
    const folded = foldedKey(key);
    if (COMMAND_LIKE_KEYS.has(folded) || CWD_LIKE_KEYS.has(folded) || MCP_WRAPPER_KEYS.has(folded)) return null;
    otherInput.push([key, value]);
  }
  const command = agreedText(input, COMMAND_KEYS);
  const cwd = agreedText(input, CWD_KEYS);
  // An agent may read `~/x` as a folder of the person's home.
  if (!command?.trim() || cwd === undefined || goesUp(cwd ?? "") || cwd?.startsWith("~")) return null;
  // Devin names the command here too, and the card shows that one first.
  const edited = record(toolCall._meta)?.["cognition.ai/editableCommand"];
  if (!isEmpty(edited) && edited !== command) return null;
  return { command, cwd: path.resolve(sessionCwd, cwd ?? ""), namesFolder: path.isAbsolute(cwd ?? ""), otherInput };
}

/**
 * Whether the agent runs a call that names no folder in the session's own,
 * whatever an earlier `cd` did. These agents tell their model that each command
 * gets a new shell (Kimi 2.5.3, Qwen 0.22.3, agy 1.6.4, and Grok 1.0.116 for its
 * `Bash` tool, measured too). Grok also has a shell that stays open, and Devin
 * does not say.
 */
function startsInSessionFolder(provider: string, call: ShellCall): boolean {
  if (provider === "grok") return call.otherInput.some(([key, value]) => key === "variant" && value === "Bash");
  return provider === "antigravity" || provider === "kimi" || provider === "qwen";
}

/**
 * Whether an `execute` call is one command that only reads, in a folder that is
 * known and outside DAEX's own data, with no field that DAEX does not know. A
 * side chat's own status (`daex chat note`) is no read (`refuseOwnStatus`).
 */
export function acpToolCallOnlyReads(provider: string, toolCall: ToolCall, sessionCwd: string, refuseOwnStatus = false): boolean {
  const call = shellCallOf(toolCall, sessionCwd);
  if (!call || !(call.namesFolder || startsInSessionFolder(provider, call))) return false;
  const known = call.otherInput.every(([key, value]) => {
    const folded = foldedKey(key);
    // Grok names its shell tool in the input.
    return DISPLAY_KEYS.has(folded) || RUN_ON_KEYS.has(folded) || (folded === "variant" && value === "Bash");
  });
  return known && shellInvocationIsReadOnly(call.command, process.platform, { cwd: call.cwd, root: sessionCwd, refuseOwnStatus });
}

/** What the agent calls a tool that only reads: a file, a search, a web page. */
const READING_KINDS: ReadonlySet<string> = new Set(["read", "search", "fetch"]);
/** Kimi's tools that only read. Its request names the tool in the title, and gives no kind (2.10.0). */
const KIMI_READING_TITLES: ReadonlySet<unknown> = new Set(["Read", "Grep", "Glob", "ReadMediaFile", "FetchURL", "WebSearch"]);

/** `mcp__github__get_issue`, `call_mcp_tool`, and Grok's `github__get_issue`. */
function saysMcp(name: string): boolean {
  return /^\s*mcp|(?:\b|_)mcp(?:\b|_)|__/i.test(name);
}

/** A tool with its server before it: `mcp_github_get`, `daex-apps_send`, `github__get`, `github:get`. Not `__init__`, `C:` or `a.ts:12`. */
function namesMcpTool(word: string): boolean {
  return parseMcpToolName(word) !== null || /^(?!__).+?__./.test(word) || /^[^:]+:(?!\d+(?:[-:,]\d+)*$)./.test(word);
}

/**
 * Whether a title names an MCP tool, in any word: "get_issue (github MCP Server)", "Call mcp__github__get_issue".
 * A path is judged by its first folder. A file that the call says it reads can have such a name, and so can text
 * in quotes: what a search looks for, and the prompt of a web read whose tool has a name of its own (Qwen).
 */
function titleNamesMcpTool(toolCall: ToolCall, title: string, hasName: boolean): boolean {
  const quoted = toolCall.kind === "search" ? /(^|[\s(:])(['"`]).*?\2(?=$|[\s),:])/gs
    : toolCall.kind === "fetch" && hasName ? /(^|[\s(:])(['"`]).*\2(?=$|[\s),:])/gs : null;
  const said = quoted ? title.replace(quoted, "$1") : title;
  if (/\bmcp server\)|^(?:\w+\s+)?mcp\s+tool\b/i.test(said)) return true;
  const isFile = (word: string): boolean => /\.\w+$/.test(word)
    && (toolCall.locations ?? []).some((location) => typeof location?.path === "string" && location.path.endsWith(word));
  return said.split(/[\s"'`()[\]{}<>,;]+/).some((word) => namesMcpTool(word.split(/[\\/]/, 1)[0]!) && !isFile(word));
}

/**
 * Whether a call is one of the agent's own tools that only read, by the kind that the
 * agent gives it. An MCP server says itself what kind its tools are, and a command is
 * judged by its text (`acpToolCallOnlyReads`), so neither counts here.
 */
export function acpOwnToolReads(provider: string, toolCall: ToolCall): boolean {
  const reads = isEmpty(toolCall.kind)
    ? provider === "kimi" && KIMI_READING_TITLES.has(toolCall.title)
    : READING_KINDS.has(String(toolCall.kind));
  if (!reads || !inputsAgree(toolCall)) return false;
  const meta = record(toolCall._meta);
  const names: unknown[] = [toolCall.name, meta?.toolName, record(meta?.["x.ai/tool"])?.name].filter((name) => !isEmpty(name));
  const title = typeof toolCall.title === "string" ? toolCall.title.trim() : "";
  if (names.some((name) => typeof name !== "string" || name.includes(":") || saysMcp(name) || namesMcpTool(name))) return false;
  if (!names.length && (!title || saysMcp(title.split(/\s/, 1)[0]!))) return false;
  if (titleNamesMcpTool(toolCall, title, names.length > 0)) return false;
  return !Object.keys(record(toolCall.rawInput) ?? {}).some((key) => COMMAND_LIKE_KEYS.has(foldedKey(key)) || MCP_WRAPPER_KEYS.has(foldedKey(key)));
}

/** Every file an `edit` call changes, absolute and sorted, or null when the call may change one it does not name. */
function editedFilesOf(toolCall: ToolCall, sessionCwd: string): string[] | null {
  if (toolCall.kind !== "edit" || !inputsAgree(toolCall)) return null;
  const files = new Set<string>();
  const add = (value: unknown): boolean => {
    // `~/x` and `file:///x` name a file that is not below the session's folder.
    if (typeof value !== "string" || !value.trim() || goesUp(value) || /^\s*(~|[a-z][a-z0-9+.-]+:\/\/)/i.test(value)) return false;
    files.add(path.resolve(sessionCwd, value.replace(WINDOWS_URL_PATH, "$1")));
    return true;
  };
  /** False when a field may name another file: a folder, a rename's target, or any field DAEX does not know. */
  const readInput = (input: Record<string, unknown>): boolean => Object.entries(input).every(([key, value]) => {
    if (isEmpty(value)) return true;
    if (FILE_KEYS.includes(key)) return add(value);
    const folded = foldedKey(key);
    if (EDIT_LIST_KEYS.has(folded)) {
      return Array.isArray(value) && value.every((entry) => {
        const change = record(entry);
        return change !== null && readInput(change);
      });
    }
    // Antigravity's `edit_file` replaces the text `Target` with `Replacement` (1.6.4). Elsewhere a target can be a file.
    const replacedText = key === "Target" && toolCall.name === "edit_file" && typeof input.Replacement === "string";
    return typeof value !== "object" && (replacedText || EDIT_CONTENT_KEYS.has(folded) || DISPLAY_KEYS.has(folded));
  });
  const locations: unknown = toolCall.locations ?? [];
  const content: unknown = toolCall.content ?? [];
  if (!Array.isArray(locations) || !Array.isArray(content)) return null;
  if (!locations.every((location) => add(record(location)?.path))) return null;
  if (!content.every((part) => record(part)?.type !== "diff" || add(record(part)?.path))) return null;
  if (!isEmpty(toolCall.rawInput)) {
    const input = record(toolCall.rawInput);
    if (!input || !readInput(input)) return null;
  }
  return files.size ? [...files].sort() : null;
}

/** Antigravity's lazy MCP call: one tool of one server. Null for a call that is anything else as well. */
function mcpToolOf(toolCall: ToolCall): { server: string; tool: string } | null {
  const input = record(toolCall.rawInput);
  const server = input?.ServerName;
  const tool = input?.ToolName;
  const isName = (value: unknown): value is string => typeof value === "string" && /^[^\p{C}]{1,128}$/u.test(value) && Boolean(value.trim());
  if ((toolCall.kind !== "execute" && toolCall.kind !== "other") || !input || !inputsAgree(toolCall)) return null;
  if (!isName(server) || !isName(tool)) return null;
  if ((toolCall.name && toolCall.name !== "call_mcp_tool") || toolCall.locations?.length) return null;
  const known = new Set(["ServerName", "ToolName", "Arguments"]);
  if (Object.entries(input).some(([key, value]) => !known.has(key) && !isEmpty(value) && !DISPLAY_KEYS.has(foldedKey(key)))) return null;
  return { server, tool };
}

export type AcpSessionGrant = {
  /** Exact: another command, folder, file set, tool or mode is another key. */
  key: string;
  /** What the grant covers, for the button on the card. */
  scope: AcpSessionGrantScope;
};

/**
 * What "Allow for this chat" covers on this request, when the agent cannot
 * remember the answer itself. Antigravity offers only a one-time allow, so it
 * asked again for a call that the person had allowed for the chat.
 *
 * Null when the agent offers an "always" allow of its own, when the request is
 * not a plain allow-or-refuse, and when DAEX cannot name the call exactly.
 * DAEX then neither offers nor keeps a grant.
 */
export function acpSessionGrantFor(args: {
  provider: string;
  /** The mode the agent's session runs in, in DAEX's words and the agent's: Devin's Plan and Ask are both `plan` to DAEX. */
  mode: readonly [permissionMode: string, agentMode: string | null];
  /** The folder the agent's session opened in: where a call that names no folder runs. */
  sessionCwd: string;
  pending: Pick<AcpPendingPermission, "toolCall" | "options">;
}): AcpSessionGrant | null {
  const { toolCall, options } = args.pending;
  const allows = options.filter((option) => isAllowOptionKind(option.kind));
  if (allows.length !== 1 || allows[0]!.kind !== "allow_once" || !allows[0]!.kindFromWire) return null;
  // The mode is in the key: what the person allowed in one mode never runs without a card in a stricter one.
  const keyFor = (...parts: unknown[]): string => `acp:${JSON.stringify([args.provider, ...args.mode, ...parts])}`;

  const shell = shellCallOf(toolCall, args.sessionCwd);
  if (shell) {
    // A field that DAEX does not know (Antigravity's `BypassSandbox`) can give the command more access.
    const rest = shell.otherInput
      .filter(([key]) => !DISPLAY_KEYS.has(foldedKey(key)))
      .sort(([a], [b]) => (a < b ? -1 : 1));
    return { key: keyFor("command", shell.command, shell.cwd, rest), scope: { kind: "command" } };
  }
  const files = editedFilesOf(toolCall, args.sessionCwd);
  if (files) return { key: keyFor("edit", files), scope: { kind: "files", files } };
  const mcp = mcpToolOf(toolCall);
  // Like the grants of Claude, Cursor and Pi for a tool that is not a shell: the tool, with any arguments.
  if (mcp) return { key: keyFor("mcp", mcp.server, mcp.tool), scope: { kind: "tool", tool: `${mcp.tool} (${mcp.server})` } };
  return null;
}
