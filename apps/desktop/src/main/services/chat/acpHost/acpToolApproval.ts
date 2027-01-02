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
import { shellInvocationIsReadOnly, type ReadOnlyShellOptions } from "../readOnlyShellCommand";
import { WINDOWS_URL_PATH } from "./acpDialects/antigravitySessionUpdates";
import type { AcpPendingPermission } from "./acpPermissionBridge";
import { asksForDevinComputer } from "./devinComputerUse";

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
export function acpToolCallOnlyReads(provider: string, toolCall: ToolCall, sessionCwd: string, refuseOwnStatus: ReadOnlyShellOptions["refuseOwnStatus"] = false): boolean {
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
const KIMI_READING_TOOLS: ReadonlySet<unknown> = new Set(["Read", "Grep", "Glob", "ReadMediaFile", "FetchURL", "WebSearch"]);
/**
 * Every built-in tool of an agent that only reads, by the exact name that its request gives (agy 1.6.4, Qwen 0.22.3
 * and 0.28.7, Grok 1.0.116). A tool that DAEX does not know gets a card. Left out on purpose: a tool that can reach an
 * MCP server (`use_tool`, `read_mcp_resource`, agy's `read_resource`) and Qwen's `skill`, which can allow more tools.
 * Devin publishes no list, so it has only the names that every agent uses.
 */
const OWN_READING_TOOLS: Readonly<Record<string, ReadonlySet<unknown>>> = {
  antigravity: new Set([
    "Read", "read_file", "view_file", "view_file_outline", "view_code_item", "view_content_chunk", "list_dir", "find_by_name",
    "grep_search", "codebase_search", "search_web", "read_url_content", "trajectory_search", "internal_search",
  ]),
  qwen: new Set([
    "read_file", "read_many_files", "zoom_image", "display_image", "list_directory", "glob", "grep_search",
    "web_fetch", "web_search", "get_goal", "list_agents", "task_list",
  ]),
  grok: new Set([
    "read_file", "list_dir", "grep", "grep_files", "web_fetch", "web_search", "view_image", "open_page", "memory_search",
    "memory_get", "session_search", "hashline_read", "hashline_grep", "read", "glob", "list", "webfetch", "websearch",
  ]),
  kimi: KIMI_READING_TOOLS,
  devin: new Set(["read", "read_file", "list_dir", "grep", "glob", "web_search", "web_fetch", "webfetch"]),
};
/**
 * The same for the agent's own tools that change files. The call's kind does not tell: an MCP server says that itself.
 * Antigravity and Kimi can give their tool only in the title.
 */
const OWN_CHANGING_TOOLS: Readonly<Record<string, ReadonlySet<unknown>>> = {
  antigravity: new Set(["edit_file", "write_file", "write_to_file", "replace_file_content", "multi_replace_file_content"]),
  qwen: new Set(["edit", "write_file", "notebook_edit"]),
  grok: new Set(["write", "edit", "write_file", "search_replace", "hashline_edit"]),
  kimi: new Set(["Write", "Edit"]),
  devin: new Set(["edit", "write", "edit_file", "write_file"]),
};
/** How the title of a read starts, for a call that names no tool: "Read a.ts", "Searched for x". */
const READING_VERB = /^(?:(?:read|view|list|search|fetch|find|open|look)(?:s|es|ed|ing)?|found|grep(?:s|ped|ping)?|glob(?:s|bed|bing)?):?$/i;
/** Kinds whose title can go on with the text that changes ("a.ts: old => new", Qwen). DAEX gives none of them a read. */
const CHANGING_KINDS: ReadonlySet<unknown> = new Set(["edit", "delete", "move"]);

/** `mcp__github__get_issue`, `call_mcp_tool`, `MCP`. */
function saysMcp(word: string): boolean {
  return /^\s*mcp|(?:\b|_)mcp(?:\b|_)/i.test(word);
}

/** A server's name before a tool's: `github__get_issue`. Not `__init__`. */
function hasServerPrefix(word: string): boolean {
  return /^(?!__).+?__./.test(word);
}

/** What the agent calls the tool, apart from the title. */
function toolNamesOf(toolCall: ToolCall): unknown[] {
  const meta = record(toolCall._meta);
  return [toolCall.name, meta?.toolName, record(meta?.["x.ai/tool"])?.name, meta?.["cognition.ai/inferenceToolName"]]
    .filter((name) => !isEmpty(name));
}

function isMcpName(name: unknown): boolean {
  return typeof name !== "string" || name.includes(":") || saysMcp(name) || name.includes("__") || parseMcpToolName(name) !== null;
}

/**
 * Whether one word of a title names an MCP tool. A path is judged by its first folder. A file that the agent's own tool
 * uses can have a name with `__` in it, but `github:v1.delete` and `mcp__github__v1.delete` are never a file.
 */
function wordNamesMcpTool(toolCall: ToolCall, word: string, context: { isOwnTool: boolean; isSearchText: boolean }): boolean {
  if (/^https?:\/\//i.test(word)) return false;
  // `C:\lane\a.ts:12-20`: neither the drive nor the lines are a tool.
  const place = word.replace(/^[a-z]:(?=[\\/])/i, "").replace(/:(?:L?\d+(?:[-:,]L?\d+)*)?$/i, "").replace(/\\/g, "/");
  const parts = place.split("/").filter(Boolean);
  const [first, last] = [parts[0], parts.at(-1)];
  if (first === undefined || last === undefined) return /^:?mcp/i.test(word);
  if (parts.some((part) => /:./.test(part) || /^mcp(?:__.+?__.|:)/i.test(part))) return true;
  const hasExtension = /\.\w+$/.test(last);
  // `mcp_github_get`, `daex_cto.reply`, `github__v1.delete`. It can be a file (`mcp_client.py`) only for the agent's own
  // tool: a server's tool can give any kind and any files, but not one of the agent's own names.
  if (parseMcpToolName(first) !== null || hasServerPrefix(first) || (!hasExtension && hasServerPrefix(last))) {
    return !(context.isOwnTool && hasExtension && (toolCall.locations ?? []).some((location) => typeof location?.path === "string"
      && `/${location.path.replace(/\\/g, "/")}`.endsWith(`/${parts.join("/")}`)));
  }
  return parts.length === 1 && !hasExtension && !context.isSearchText && saysMcp(first);
}

/**
 * Whether a title names an MCP tool, in any word: "get_issue (github MCP Server)", "Call mcp__github__get_issue".
 * Text that the call looks for, changes or asks can have such a name too. DAEX leaves it out only when the agent names
 * its own tool: what a search has in quotes, what comes after the file of an edit ("a.ts: old => new", Qwen), and the
 * prompt that ends the title of Qwen's `web_fetch`.
 */
function titleNamesMcpTool(provider: string, toolCall: ToolCall, names: readonly unknown[]): boolean {
  const title = typeof toolCall.title === "string" ? toolCall.title.trim() : "";
  const areAll = (tools: ReadonlySet<unknown> | undefined): boolean => names.length > 0 && names.every((name) => tools?.has(name));
  const [reads, changes] = [areAll(OWN_READING_TOOLS[provider]), areAll(OWN_CHANGING_TOOLS[provider])];
  const isOwnSearch = reads && toolCall.kind === "search";
  const isQwenWebFetch = provider === "qwen" && names.length > 0 && names.every((name) => name === "web_fetch");
  const said = isOwnSearch ? title.replace(/(^|[\s(:])(['"`]).*?\2(?=$|[\s),:])/gs, "$1")
    : isQwenWebFetch ? title.replace(/ with prompt: ".*"$/s, "") : title;
  if (/\bmcp server\)|^(?:\w+\s+)?mcp\s+tool\b/i.test(isOwnSearch ? said : title)) return true;
  const words = said.split(/[\s"'`()[\]{}<>,;]+/).filter(Boolean);
  const judged = changes && CHANGING_KINDS.has(toolCall.kind) ? words.filter((word) => /[^a-z]/i.test(word)).slice(0, 1) : words;
  return judged.some((word) => wordNamesMcpTool(toolCall, word, { isOwnTool: reads || changes, isSearchText: isOwnSearch }));
}

/**
 * Whether a call is an MCP tool's, by any name it has. The kind and the files it gives say nothing then: they are the
 * server's own word. A command is judged by its text, not by its title.
 */
export function acpCallNamesMcpTool(provider: string, toolCall: ToolCall): boolean {
  const names = toolNamesOf(toolCall);
  const input = record(toolCall.rawInput);
  if (names.some(isMcpName)) return true;
  if (Object.keys(input ?? {}).some((key) => MCP_WRAPPER_KEYS.has(foldedKey(key)))) return true;
  if (toolCall.kind === "execute" && input && agreedText(input, COMMAND_KEYS)) return false;
  return titleNamesMcpTool(provider, toolCall, names);
}

/**
 * Whether a call is one of the agent's own tools that only read, by the kind that the agent gives it and by the name
 * of the tool. An MCP server says itself what kind its tools are, and a command is judged by its text
 * (`acpToolCallOnlyReads`), so neither counts here.
 */
export function acpOwnToolReads(provider: string, toolCall: ToolCall): boolean {
  const reads = isEmpty(toolCall.kind)
    ? provider === "kimi" && KIMI_READING_TOOLS.has(toolCall.title)
    : READING_KINDS.has(String(toolCall.kind));
  if (!reads || !inputsAgree(toolCall) || acpCallNamesMcpTool(provider, toolCall)) return false;
  const ownTools = OWN_READING_TOOLS[provider];
  const names = toolNamesOf(toolCall);
  const firstWord = typeof toolCall.title === "string" ? toolCall.title.trim().split(/\s/, 1)[0]! : "";
  if (names.length ? !names.every((name) => ownTools?.has(name)) : !READING_VERB.test(firstWord) && !ownTools?.has(firstWord)) return false;
  return !Object.keys(record(toolCall.rawInput) ?? {}).some((key) => COMMAND_LIKE_KEYS.has(foldedKey(key)));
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

const COMPUTER_CONTROL = "computer-control";

/** Whether a kept grant lets an agent control the person's computer. */
export const isComputerControlGrant = (key: string): boolean =>
  key.startsWith("acp:") && key.endsWith(`,${JSON.stringify(COMPUTER_CONTROL)}]`);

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

  if (asksForDevinComputer(toolCall)) return { key: keyFor(COMPUTER_CONTROL), scope: { kind: "computer" } };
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
