import fs from "node:fs";
import path from "node:path";
import type { AgentChatPermissionPolicy, AgentChatSession } from "../../../shared/types";
import { BRAND } from "../../../shared/brand";
import { CTO_MCP_SERVER_NAME } from "../../../shared/callerMcpServers";
import { projectAttachmentsDir } from "../../../shared/chatAttachmentStagingFs";
import { cursorProjectSlug } from "../../../shared/cursorProjectSlug";
import { isAdeCliCommandWord } from "../../../shared/cliCommandNames";
import { evaluateMcpToolApprovalPolicy, evaluatePermissionPolicy, parseMcpToolName, type PermissionPolicyDecision } from "../../../shared/permissionPolicy";
import { pathComparisonKey } from "../shared/pathCompare";
import { DAEX_APPS_MCP_SERVER_NAME } from "./mcpRegistryLaunch";
import { folderOfCall, shellCommandIsReadOnlyOnPlatform, type ReadOnlyShellOptions } from "./readOnlyShellCommand";
import { toolSessionApprovalKey } from "./sessionApprovalGrants";
import { readShellText, readShellTextOfEachShell, readShellTexts, shellTextMarks, withJoinedShellLines, type DocumentScript, type ExecutableText, type ShellText, type ShellWord } from "./shellTextMarks";
import type {
  CursorSdkAgentMode,
  CursorSdkApprovalPolicy,
  CursorSdkChatMode,
  CursorSdkHookDecision,
  CursorSdkHookRequest,
  CursorSdkPermissionPolicy,
} from "./cursorSdkProtocol";
import { ADE_DIR_NAMES, resolveProjectAdeDir, withCurrentAdeDirName } from "../../../shared/adeDirNames";
import { readRecord } from "../../../shared/guards";

type CursorSessionModeInput = Pick<AgentChatSession, "cursorModeId" | "opencodePermissionMode" | "permissionMode">
  & Partial<Pick<AgentChatSession, "interactionMode" | "strictMcpConfig">>;

/** Mirrors `SettingSource` from `@cursor/sdk` (`local.settingSources`). */
export type CursorSdkSettingSource = "project" | "user" | "team" | "mdm" | "plugins" | "all";

const READ_TOOL_NAMES = new Set([
  "read",
  "read_file",
  "readfile",
  "ls",
  "list",
  "glob",
  "grep",
  "search",
  "semsearch",
  "semantic_search",
  "read_lints",
  "readlints",
]);

const WRITE_TOOL_NAMES = new Set([
  "write",
  "write_file",
  "edit",
  "delete",
  "move",
  "apply_patch",
  "update_todos",
  "create_plan",
]);

const SHELL_TOOL_NAMES = new Set(["shell", "bash", "terminal", "run_command", "command"]);
const TASK_TOOL_NAMES = new Set(["task", "subagent", "spawn_agent"]);
const NETWORK_TOOL_NAMES = new Set(["mcp", "fetch", "web", "web_search", "websearch", "webfetch", "web_fetch"]);

/** Network tools that only read the web (MCP is not one: its tools may write). */
const WEB_READ_TOOL_NAMES = new Set(["fetch", "web", "web_search", "websearch", "webfetch", "web_fetch"]);

/**
 * DAEX-owned MCP servers whose calls manage their own security & approval
 * boundaries (`daex-cto` is the CTO/Scout operator surface; `daex-apps` is the
 * Composio apps bridge that raises its own approval cards for mutations).
 * Matched ONLY against Cursor's hook-envelope `mcp_server_name` (never
 * model-controlled `toolInput`).
 */
const DAEX_OWN_CURSOR_MCP_SERVERS: ReadonlySet<string> = new Set([
  CTO_MCP_SERVER_NAME,
  DAEX_APPS_MCP_SERVER_NAME,
]);

/**
 * SDK public tool names for ADE ask/plan (read-only). Passed as `AgentOptions.tools`
 * on local create/resume only. `"task"` is omitted so subagents cannot pick up a
 * write-capable toolset of their own. `"shell"` is offered so the agent can read
 * (`git log`, `ade linear issue ADE-296`); ADE's hook still refuses any command
 * that is not read-only (`shellCommandIsReadOnly`).
 */
export const CURSOR_SDK_READONLY_TOOLS = [
  "read", "grep", "glob", "ls", "semSearch", "readLints", "webSearch", "webFetch", "shell",
] as const;

export type CursorSdkReadonlyTool = (typeof CURSOR_SDK_READONLY_TOOLS)[number];

export type CursorSdkLocalRunOptions = {
  mode: CursorSdkAgentMode;
  tools?: string[];
  disallowedTools?: string[];
  autoReview: boolean;
};

/**
 * SDK `AgentOptions.mode` for a policy. Cursor only accepts `"agent"` | `"plan"`.
 * ADE `ask` maps to SDK `plan` plus the read-only tool allowlist. Never `"auto"`.
 */
export function cursorSdkLocalAgentMode(
  policy: Pick<CursorSdkPermissionPolicy, "chatMode">,
): CursorSdkAgentMode {
  return policy.chatMode === "agent" ? "agent" : "plan";
}

/**
 * Local create/resume permission fields. ADE never requests Cursor-native
 * sandboxing in any local worker mode; ADE hook denials are the permission
 * guard, so sandboxing is not part of these options.
 */
export function buildCursorSdkLocalRunOptions(
  policy: CursorSdkPermissionPolicy,
): CursorSdkLocalRunOptions {
  return {
    mode: cursorSdkLocalAgentMode(policy),
    // `[]` is a real allowlist (no tools). Omitting the key is the SDK default
    // toolset, so empty must not collapse to "unset".
    ...(policy.tools !== undefined ? { tools: [...policy.tools] } : {}),
    ...(policy.disallowedTools !== undefined ? { disallowedTools: [...policy.disallowedTools] } : {}),
    autoReview: policy.autoReview,
  };
}

export function resolveCursorSdkChatMode(session: CursorSessionModeInput): CursorSdkChatMode {
  const explicit = typeof session.cursorModeId === "string" ? session.cursorModeId.trim().toLowerCase() : "";
  if (explicit === "ask" || explicit === "plan") return explicit;
  if (explicit === "agent" || explicit === "default") return "agent";
  // `permissionMode` is the canonical legacy field for Cursor. The OpenCode
  // field remains only as a migration fallback when an older session has no
  // canonical value at all; it must not override an explicit Cursor clear.
  const legacy = session.permissionMode !== undefined
    ? session.permissionMode
    : typeof session.opencodePermissionMode === "string"
      ? session.opencodePermissionMode
      : "edit";
  return legacy === "plan" ? "plan" : "agent";
}

export function resolveCursorSdkPolicy(session: CursorSessionModeInput): CursorSdkPermissionPolicy {
  // Only set when an external embedder asked for it, so every chat that does
  // not use the SDK's strict mode produces the exact policy object it did
  // before this flag existed.
  const strictMcp = session.strictMcpConfig === true ? { strictMcpConfig: true } : {};
  const explicit = typeof session.cursorModeId === "string" ? session.cursorModeId.trim().toLowerCase() : "";
  const legacyFullAuto =
    !explicit.length
    && (
      session.permissionMode === "full-auto"
      || (session.permissionMode === undefined && session.opencodePermissionMode === "full-auto")
    );
  if (legacyFullAuto || explicit === "full-auto") {
    return {
      chatMode: "agent",
      approvalPolicy: "never",
      fullAuto: true,
      // Full access has no limits (owner's rule): the lane path guard and the
      // `.ade/secrets` fence apply only below it, so a Full access chat may
      // read and write outside its lane like any other provider's.
      hardGuards: false,
      ...strictMcp,
      autoReview: false,
    };
  }

  const chatMode = resolveCursorSdkChatMode(session);
  if (chatMode === "ask" || chatMode === "plan") {
    return {
      chatMode,
      approvalPolicy: "read-only",
      fullAuto: false,
      hardGuards: true,
      ...strictMcp,
      autoReview: false,
      tools: CURSOR_SDK_READONLY_TOOLS,
    };
  }

  return {
    chatMode: "agent",
    approvalPolicy: "on-request",
    fullAuto: false,
    hardGuards: true,
    ...strictMcp,
    autoReview: true,
  };
}

/**
 * The one policy every ADE one-shot Cursor prompt runs under.
 *
 * A one-shot is a tool-less text task — a title, a lane name, a status line, a
 * commit message. Ask-mode used to advertise the read-only tool allowlist, then
 * `runCursorSdkLocalPrompt` denied every call, so Composer looped until the
 * 120s timeout and naming fell through to a slug. An empty `tools` array is
 * the actual allowlist: the SDK must not see its default toolset.
 *
 * It is constant on purpose: the warm one-shot worker is shared across
 * features, and a pooled worker keeps the policy it was created with.
 */
export const CURSOR_SDK_ONESHOT_POLICY: CursorSdkPermissionPolicy = Object.freeze({
  chatMode: "ask",
  approvalPolicy: "read-only",
  fullAuto: false,
  hardGuards: true,
  autoReview: false,
  tools: [],
  // A one-shot runs no tools, so the project and plugin layers' MCP servers
  // would start only to be denied. The user layer is the one-shot worker's
  // own home (`providerTaskCursorHome`), which lists none.
  strictMcpConfig: true,
});

/**
 * Ambient Cursor setting layers an agent may load (`local.settingSources`).
 *
 * The Cursor SDK derives `includeProjectMcp` / `includePluginMcp` from these
 * sources, so a chat whose external embedder asked for `strictMcpConfig` drops
 * the `project` and `plugins` layers. `user` has to stay: ADE's own preToolUse
 * tool-gate hook is installed under the user's `~/.cursor` and is the
 * enforcement point for every Cursor denial. The residual is recorded in
 * CALLER_MCP_SUPPORT.cursor: user layer servers still load, because the `user`
 * layer cannot be dropped.
 *
 * ADE-351: `@cursor/sdk` expands `["all"]` to include `"plugins"`, which runs
 * `local-plugins-bootstrap` and git-clones `cursor-public` marketplace plugins
 * into a fresh worker/lane home — hitting HTTP 429s and stalling the first
 * local turn for 90–275 s with no output. Listing `project`, `user`, `team`,
 * and `mdm` explicitly preserves every rule, skill (including DAEX's bundled
 * skill shim via `local.dirs`), hook (tool gate + `preCompact`), and MCP
 * config while skipping marketplace plugin clones by default. Set
 * `ADE_CURSOR_SDK_LOAD_PLUGINS=1` to opt back into `"plugins"`.
 */
const DEFAULT_CURSOR_SETTING_SOURCES = ["project", "user", "team", "mdm"] as const;
const STRICT_MCP_CURSOR_SETTING_SOURCES = ["user", "team", "mdm"] as const;

export function cursorSdkSettingSources(
  policy: Pick<CursorSdkPermissionPolicy, "strictMcpConfig">,
  env: NodeJS.ProcessEnv = process.env,
): CursorSdkSettingSource[] {
  if (policy.strictMcpConfig === true) return [...STRICT_MCP_CURSOR_SETTING_SOURCES];
  const loadPlugins = env.ADE_CURSOR_SDK_LOAD_PLUGINS?.trim().toLowerCase();
  if (loadPlugins === "1" || loadPlugins === "true" || loadPlugins === "yes") {
    return ["all"];
  }
  return [...DEFAULT_CURSOR_SETTING_SOURCES];
}

function readString(value: unknown): string | null {
  const text = typeof value === "string" ? value.trim() : "";
  return text.length ? text : null;
}

function normalizeToolName(value: string): string {
  return value.trim().toLowerCase().replace(/[^a-z0-9]+/g, "_");
}

function extractNestedRecord(record: Record<string, unknown>, keys: string[]): Record<string, unknown> | null {
  for (const key of keys) {
    const nested = readRecord(record[key]);
    if (nested) return nested;
  }
  return null;
}

/**
 * MCP server name reported by Cursor's `preToolUse` hook envelope
 * (`mcp_server_name` / `mcpServerName`). Deliberately never reads from
 * model-controlled `toolInput` so a non-MCP or third-party call cannot spoof a
 * DAEX-owned server name.
 */
export function extractCursorHookMcpServerName(raw: unknown): string | null {
  const record = readRecord(raw);
  if (!record) return null;
  const nestedTool = extractNestedRecord(record, ["tool", "toolCall", "tool_call"]);
  return readString(record.mcp_server_name)
    ?? readString(record.mcpServerName)
    ?? readString(nestedTool?.mcp_server_name)
    ?? readString(nestedTool?.mcpServerName);
}

function isCursorMcpToolName(toolName: string): boolean {
  const lower = toolName.trim().toLowerCase();
  return lower === "mcp"
    || lower.startsWith("mcp:")
    || lower.startsWith("mcp__")
    || lower.startsWith("mcp_");
}

/** Cursor's own tools for the resources of an MCP server (`ListMcpResources`, `FetchMcpResource`, which can also save a file). */
function isCursorMcpResourceTool(toolName: string): boolean {
  return !isCursorMcpToolName(toolName) && /mcp_?resource/.test(normalizeToolName(toolName));
}

/**
 * MCP tool name reported by Cursor's `preToolUse` hook envelope
 * (`mcp_tool_name` / `mcpToolName`) or carried in `request.toolName`
 * (`MCP:<tool>`, `mcp__<server>__<tool>`, `mcp_<server>_<tool>`).
 * Returns null when the hook names only the server (`toolName: "MCP"`).
 */
export function extractCursorHookMcpToolName(
  request: Pick<CursorSdkHookRequest, "toolName" | "raw">,
): string | null {
  const record = readRecord(request.raw);
  const nestedTool = record ? extractNestedRecord(record, ["tool", "toolCall", "tool_call"]) : null;
  const explicit = readString(record?.mcp_tool_name)
    ?? readString(record?.mcpToolName)
    ?? readString(nestedTool?.mcp_tool_name)
    ?? readString(nestedTool?.mcpToolName);
  if (explicit) return explicit;
  const trimmed = request.toolName.trim();
  const parsed = parseMcpToolName(trimmed);
  if (parsed?.tool) return parsed.tool;
  const cursorPrefixed = /^mcp:([^:]+)$/iu.exec(trimmed);
  return cursorPrefixed ? cursorPrefixed[1]!.trim() || null : null;
}

/**
 * Whether the host decides a Cursor hook, not the worker: a call to a DAEX-owned
 * MCP server (`daex-cto`, `daex-apps`), because the host owns session provenance,
 * and every MCP call of a chat with a host permission policy (`hasHostPolicy`),
 * which the worker does not hold.
 */
export function hostDecidesCursorHook(
  request: Pick<CursorSdkHookRequest, "toolName" | "raw">,
  hasHostPolicy: boolean,
): boolean {
  const server = extractCursorHookMcpServerName(request.raw)?.toLowerCase() ?? null;
  const isMcpName = isCursorMcpToolName(request.toolName);
  if (hasHostPolicy && (server || isMcpName || isCursorMcpResourceTool(request.toolName))) return true;
  return Boolean(isMcpName && server && DAEX_OWN_CURSOR_MCP_SERVERS.has(server));
}

/** The host policy's answer to a call that goes to an MCP server, or null for any other call. */
function hostVerdictOnCursorMcp(policy: AgentChatPermissionPolicy, request: CursorSdkHookRequest): PermissionPolicyDecision | null {
  const server = extractCursorHookMcpServerName(request.raw) ?? parseMcpToolName(request.toolName)?.server;
  if (isCursorMcpResourceTool(request.toolName)) {
    // Only the input names the server of a resource, and Cursor asks that one.
    const asked = server ?? readString(readRecord(request.toolInput)?.server);
    const judge = (rules: Partial<AgentChatPermissionPolicy>, toolName: string) =>
      evaluatePermissionPolicy({ ...rules, fallback: "ask" }, { toolName, provider: "cursor" });
    // A rule can name Cursor's tool or the server, so `fallback` answers only when neither has one.
    const verdicts = [request.toolName, `mcp:${asked ?? "*"}:${request.toolName}`].map((toolName) => judge(policy, toolName));
    if (verdicts.includes("deny")) return "deny";
    // Without a server the call lists them all, also one where a rule refuses it.
    const refusedOnOne = !asked && policy.deniedTools?.some((rule) => {
      const named = parseMcpToolName(rule);
      return named ? judge({ deniedTools: [rule] }, `mcp:${named.server}:${request.toolName}`) === "deny" : /^\s*mcp/i.test(rule);
    });
    if (verdicts.includes("allow") && !refusedOnOne) return "allow";
  } else if (server) {
    return evaluateMcpToolApprovalPolicy(policy, server, extractCursorHookMcpToolName(request));
  } else if (!isCursorMcpToolName(request.toolName)) {
    return null;
  }
  // No rule can be read against a server that nobody named, a `deniedTools` one included.
  return policy.fallback === "deny" ? "deny" : "ask";
}

function daexOwnCursorMcpServer(
  request: Pick<CursorSdkHookRequest, "toolName" | "raw">,
  allowedServers?: ReadonlySet<string>,
): string | null {
  if (!allowedServers?.size) return null;
  if (!isCursorMcpToolName(request.toolName)) return null;
  const server = extractCursorHookMcpServerName(request.raw)?.toLowerCase() ?? null;
  if (!server || !DAEX_OWN_CURSOR_MCP_SERVERS.has(server)) return null;
  if (!allowedServers.has(server)) return null;
  return server;
}

export function summarizeCursorHook(raw: unknown, cwd: string): CursorSdkHookRequest {
  const record = readRecord(raw) ?? {};
  const nestedTool = extractNestedRecord(record, ["tool", "toolCall", "tool_call"]);
  const toolInput =
    record.toolInput
    ?? record.tool_input
    ?? record.input
    ?? record.args
    ?? nestedTool?.input
    ?? nestedTool?.args
    ?? null;
  const rawToolName =
    readString(record.toolName)
    ?? readString(record.tool_name)
    ?? readString(record.name)
    ?? readString(record.tool)
    ?? readString(nestedTool?.name)
    ?? readString(nestedTool?.toolName)
    ?? "unknown";
  const toolName = rawToolName.trim();
  const inputRecord = readRecord(toolInput);
  const command = readString(inputRecord?.command) ?? readString(inputRecord?.cmd);
  const pathValue =
    readString(inputRecord?.path)
    ?? readString(inputRecord?.filePath)
    ?? readString(inputRecord?.file_path)
    ?? readString(inputRecord?.targetPath)
    ?? readString(inputRecord?.target_path);
  const normalized = normalizeToolName(toolName);
  const mcpServerName = extractCursorHookMcpServerName(raw);
  const risk =
    SHELL_TOOL_NAMES.has(normalized) ? "shell"
      : WRITE_TOOL_NAMES.has(normalized) ? "write"
      : READ_TOOL_NAMES.has(normalized) ? "read"
      : TASK_TOOL_NAMES.has(normalized) ? "task"
      : NETWORK_TOOL_NAMES.has(normalized) || Boolean(mcpServerName) || isCursorMcpToolName(toolName) ? "network"
      : "unknown";
  const title = command
    ? command
    : pathValue
      ? `${toolName}: ${pathValue}`
      : toolName;
  return {
    id: "",
    toolName,
    title,
    summary: buildHookSummary(toolName, toolInput),
    cwd,
    raw,
    toolInput,
    risk,
  };
}

export function buildHookSummary(toolName: string, toolInput: unknown): string {
  const inputRecord = readRecord(toolInput);
  const command = readString(inputRecord?.command) ?? readString(inputRecord?.cmd);
  if (command) return command;
  const pathValue =
    readString(inputRecord?.path)
    ?? readString(inputRecord?.filePath)
    ?? readString(inputRecord?.file_path)
    ?? readString(inputRecord?.targetPath)
    ?? readString(inputRecord?.target_path);
  if (pathValue) return `${toolName} ${pathValue}`;
  return toolName;
}

function normalizedObjectKey(key: string): string {
  return key.toLowerCase().replace(/[^a-z0-9]/g, "");
}

function isPathLikeKey(key: string): boolean {
  const normalized = normalizedObjectKey(key);
  return normalized === "path"
    || normalized === "paths"
    || normalized === "filepath"
    || normalized === "filepaths"
    || normalized === "file"
    || normalized === "files"
    || normalized === "filename"
    || normalized === "filenames"
    || normalized === "target"
    || normalized === "targetpath"
    || normalized === "targetpaths"
    || normalized === "targetdirectory"
    || normalized === "targetdirectories"
    || normalized === "directory"
    || normalized === "directories"
    || normalized === "dir"
    || normalized === "dirs"
    || normalized === "cwd"
    || normalized === "workingdirectory"
    || normalized === "root"
    || normalized === "roots"
    || normalized.endsWith("path")
    || normalized.endsWith("paths");
}

function isShellCommandKey(key: string): boolean {
  const normalized = normalizedObjectKey(key);
  return normalized === "command" || normalized === "cmd" || normalized === "shellcommand";
}

type ShellLine = {
  command: string;
  words: string[];
  /** Where each word begins and ends in `command`. */
  begins: number[];
  ends: number[];
  marks: boolean[];
  /** Operators in quotes or after a backslash: `';'`, `\;`. */
  text: Set<number>;
  /** Words in double quotes: a shell takes the escapes out before it runs one as a command. */
  inDoubleQuotes: Set<number>;
};

/** The words as they are written: `"out"side` is two, and `\outside` keeps its backslash. */
function writtenShellLine({ command, text: marks }: ShellText): ShellLine {
  const line: ShellLine = { command, words: [], begins: [], ends: [], marks, text: new Set(), inDoubleQuotes: new Set() };
  const { words } = line;
  const isWindows = process.platform === "win32";
  const pattern = /"((?:\\.|[^"\\])*)"|'([^']*)'|`([^`]*)`|&&|\|\||>>|<<|>&|&>|[;&|><]|\n+|([^\s;&|()<>]+)/g;
  let match: RegExpExecArray | null;
  while ((match = pattern.exec(command)) !== null) {
    const begin = match.index;
    const end = begin + match[0].length;
    const isQuoted = match[1] != null || match[2] != null || match[3] != null;
    const word = isQuoted || match[4] != null ? (match[1] ?? match[2] ?? match[3] ?? match[4] ?? "").trim() : /^\n+$/.test(match[0]) ? "\n" : match[0];
    if (word.length === 0) continue;
    if (isQuoted) {
      // cmd has no single quotes.
      if (stopsNotePromptScan(word) && match[3] == null && !(match[2] != null && isWindows) && !marks[begin] && !marks[end]) line.text.add(words.length);
      if (match[1] != null) line.inDoubleQuotes.add(words.length);
    } else if (match[4] == null && !isWindows) {
      let slashes = 0;
      while (command[begin - 1 - slashes] === "\\") slashes += 1;
      if (slashes % 2 === 1) line.text.add(words.length);
    }
    words.push(word);
    line.begins.push(begin);
    line.ends.push(end);
  }
  return line;
}

/** The words as the programs get them: `"out"side` and `\outside` are `outside`. */
function readShellLine({ command, text: marks, words }: ShellText): ShellLine {
  // A word that only looks like an operator (`';'`) is none. On Windows a backslash would make it a path.
  const escape = process.platform === "win32" ? "^" : "\\";
  return {
    command,
    words: words.map(({ text, isOperator }, index) => {
      // `"$(cmd 2>/dev/null)"` names no file. Outside quotes, the words as they are written still name it.
      if (text === "/dev/null" && words[index - 1]?.isOperator && REDIRECT_OPERATOR.test(words[index - 1]!.text)) return "";
      return !isOperator && stopsNotePromptScan(text) ? `${escape}${text}` : text;
    }),
    begins: words.map(({ begin }) => begin),
    ends: words.map(({ end }) => end),
    marks,
    text: new Set(),
    inDoubleQuotes: new Set(),
  };
}

/**
 * Whether the shell reads the words from `start` to `last` as one command, as a `ShellLine` has them. When it can read one of
 * them, or the operator before them, as text (`rm ';' cd <link>`, `rm $(true;) cd <link>`), the answer is no.
 */
function isOneCommand({ command, begins, ends, marks }: ShellLine, start: number, last: number): boolean {
  for (let index = Math.max(0, start - 1); index < last; index += 1) {
    if (marks[begins[index] ?? 0] || marks[ends[index] ?? 0]) return false;
  }
  const operator = start > 0 ? begins[start - 1] ?? 0 : -1;
  // `';'` and the `|` of `>|` and `>&|` start no command, and what comes after a `)` can go on with the command before it.
  return !marks[begins[last] ?? command.length] && (start === 0 || /[;&|\n]/u.test(command[operator] ?? ""))
    && !/[<>]&?$/u.test(command.slice(Math.max(0, operator - 2), Math.max(0, operator))) && !/[)`]/u.test(command.slice(operator + 1, begins[last]));
}

function trimShellToken(token: string): string {
  return token.trim().replace(/^[=:,]+|[,:]+$/g, "");
}

/**
 * Windows shells use `\` as the path separator and `%VAR%` / `$env:VAR` for
 * expansion, so the POSIX-only token shapes below never match a Windows command
 * line. Backslash handling stays win32-gated because `\` is a legal filename
 * character (and a shell escape) on POSIX.
 */
const WINDOWS_HOME_PREFIX = /^(?:%(?:USERPROFILE|HOME)%|\$env:(?:USERPROFILE|HOME)|\$\{?env:(?:USERPROFILE|HOME)\}?)[\\/]/iu;

function isWindowsPathLikeToken(cleaned: string): boolean {
  if (WINDOWS_HOME_PREFIX.test(cleaned)) return true;
  if (
    cleaned.startsWith("..\\")
    || cleaned.startsWith(".\\")
    || cleaned.startsWith("\\")
  ) return true;
  if (!cleaned.includes("\\")) return false;
  // `FOO=bar\baz` is an assignment, not a path argument.
  if (/^[A-Za-z_][A-Za-z0-9_]*=/.test(cleaned)) return false;
  return true;
}

function looksLikePathToken(token: string): boolean {
  const cleaned = trimShellToken(token);
  if (!cleaned || cleaned.startsWith("-") || cleaned.includes("://")) return false;
  if (/^[A-Za-z]:[\\/]/.test(cleaned)) return true;
  if (
    cleaned === ".."
    || cleaned.startsWith("../")
    || cleaned.startsWith("./")
    || cleaned.startsWith("/")
    || cleaned.startsWith("~/")
    || cleaned === "~"
    || cleaned.startsWith("$HOME/")
    || cleaned.startsWith("${HOME}/")
  ) return true;
  if (process.platform === "win32" && isWindowsPathLikeToken(cleaned)) return true;
  if (!cleaned.includes("/")) return false;
  if (/^[a-zA-Z][a-zA-Z0-9+.-]*:/.test(cleaned)) return false;
  if (/^[A-Za-z_][A-Za-z0-9_]*=/.test(cleaned)) return false;
  return true;
}

function isWindowsAbsolutePath(candidate: string): boolean {
  return /^[A-Za-z]:[\\/]/.test(candidate.trim());
}

const SHELL_OPERATOR = /^(?:&&|\|\||[;&|]|\n)$/;
const REDIRECT_OPERATOR = /^(?:>>|<<|>&|&>|[><])$/;

function stopsNotePromptScan(word: string): boolean {
  return SHELL_OPERATOR.test(word) || REDIRECT_OPERATOR.test(word);
}

/** A skill token such as `/ship` or `/ship review 1308`, not a filesystem path. */
function isAdeSlashCommandPrompt(token: string): boolean {
  const match = /^\/([A-Za-z][A-Za-z0-9_-]*)(?:\s+([\s\S]*))?$/.exec(token);
  if (!match) return false;
  const rest = match[2] ?? "";
  if (!rest) return true;
  return !/[\\/$`]/.test(rest) && !rest.includes("..");
}

function isAdeCommandBoundary(words: string[], index: number): boolean {
  let cursor = index - 1;
  while (cursor >= 0 && /^[A-Za-z_][A-Za-z0-9_]*=/.test(words[cursor] ?? "")) cursor -= 1;
  if (cursor < 0) return true;
  return SHELL_OPERATOR.test(words[cursor] ?? "");
}

/**
 * Note text and scheduled-work `--prompt` values are messages. A slash command
 * there is not a file the shell will read or write.
 */
function adeSlashCommandPromptIndexes(words: string[]): Set<number> {
  const ignored = new Set<number>();
  for (let index = 0; index < words.length - 2; index += 1) {
    const command = words[index]?.toLowerCase() ?? "";
    if (!isAdeCommandBoundary(words, index)) continue;
    if (!isAdeCliCommandWord(command)) continue;
    if (words[index + 1] !== "chat") continue;
    const sub = words[index + 2];
    if (sub === "note") {
      for (let cursor = index + 3; cursor < words.length; cursor += 1) {
        const word = words[cursor] ?? "";
        if (stopsNotePromptScan(word)) break;
        if (word === "--") {
          const message = words[cursor + 1];
          if (message && !stopsNotePromptScan(message) && isAdeSlashCommandPrompt(trimShellToken(message))) ignored.add(cursor + 1);
          break;
        }
        if (word.startsWith("-")) {
          if (!word.includes("=") && word === "--text") {
            const message = words[cursor + 1];
            if (message && !stopsNotePromptScan(message) && isAdeSlashCommandPrompt(trimShellToken(message))) {
              ignored.add(cursor + 1);
              cursor += 1;
            }
            continue;
          }
          if (!word.includes("=") && word === "--session") {
            const next = words[cursor + 1];
            if (next && !stopsNotePromptScan(next)) cursor += 1;
            continue;
          }
          continue;
        }
        if (isAdeSlashCommandPrompt(trimShellToken(word))) ignored.add(cursor);
        break;
      }
    }
    if (sub === "scheduled-work") {
      for (let cursor = index + 3; cursor < words.length; cursor += 1) {
        const word = words[cursor] ?? "";
        const inline = /^--prompt=(.+)$/.exec(word)?.[1];
        if (inline && isAdeSlashCommandPrompt(trimShellToken(inline))) ignored.add(cursor);
        if (word === "--prompt") {
          const message = words[cursor + 1];
          if (message && isAdeSlashCommandPrompt(trimShellToken(message))) ignored.add(cursor + 1);
        }
      }
    }
  }
  return ignored;
}

/** cmd.exe's own switches (`/c`, `/K`, `/s`, `/q`, `/d`, `/a`, `/u`, `/v:on`, `/e:off`, `/t:0a`…). */
const CMD_SWITCH = /^\/(?:[acdkqrsu]|[efv]:(?:on|off)|t:[0-9a-f]{1,2})$/iu;
/** The switches after which cmd's arguments are the command it runs. */
const CMD_RUN_SWITCH = /^\/[ckr]$/iu;

const POSIX_SHELL_WORD = /^(?:ba|z|da|k)?sh(?:\.exe)?$/iu;
/** sh/bash/zsh options that take the next word as their value. */
const POSIX_SHELL_VALUE_OPTION = /^(?:[-+][oO]|--rcfile|--init-file)$/u;
const POWERSHELL_WORD = /^(?:powershell|pwsh)(?:\.exe)?$/iu;
/** PowerShell parameters (full names; a unique prefix also works) that take the next word. */
const POWERSHELL_VALUE_PARAMS = [
  "executionpolicy", "windowstyle", "outputformat", "inputformat", "configurationname",
  "configurationfile", "version", "psconsolefile", "workingdirectory", "settingsfile", "custompipename",
];
const POWERSHELL_VALUE_ALIASES = new Set(["ep", "ex", "w", "o", "of", "if", "wd", "v"]);

/** Wrappers that run the command after them, and their options that take the next word. */
const COMMAND_WRAPPER_VALUE_OPTIONS = new Map<string, readonly string[]>([
  ["env", ["-u", "--unset", "-C", "--chdir"]],
  ["nice", ["-n", "--adjustment"]],
  ["nohup", []],
  ["time", ["-o", "--output", "-f", "--format"]],
  ["command", []],
  ["exec", ["-a"]],
]);

/** Stands for an `-EncodedCommand` the guard could not decode; `pathGuardReason` refuses it. */
const UNREADABLE_ENCODED_COMMAND = "\u0000ade-unreadable-encoded-command";

type ShellCommandStructure = {
  /** Words that are a shell's own switches, not paths (cmd's `/c`). */
  switches: Set<number>;
  /** Words that are a command line of their own, checked word by word. */
  commandTexts: Set<number>;
  /** Words that only name the folder to run in: `cd <folder>`, `git -C <folder>`. */
  folders: Map<number, RunsIn>;
  /** Decoded `-EncodedCommand` scripts, checked the same way. */
  decodedTexts: string[];
  /** Folders without a space before them: `cd..`, `cd\x` (Windows). */
  attachedFolders: string[];
};

/** Which link outside the lane a call may run in: any link into the lane, or only one to the lane's own folder. */
type RunsIn = "any-link" | "lane-link";
/** `runsIn`: the call only runs in this folder, so it cannot change a link by that name. */
type PathCandidate = { path: string; runsIn?: RunsIn };

const CHANGE_FOLDER_WORD = /^(?:cd|chdir|pushd|set-location)$/iu;
/**
 * Commands whose `-C` is the folder to run in, with their other options that take the next word. After the first
 * word that is not an option, `-C` belongs to what the command runs (`pnpm exec rm -- -C <link>`).
 */
const RUN_IN_FOLDER_COMMANDS: ReadonlyMap<string, RegExp> = new Map([
  ["git", /^(?:-c|--(?:git-dir|work-tree|namespace|config-env|attr-source|super-prefix))$/u],
  ["pnpm", /^(?:-F|--(?:dir|filter|filter-prod|loglevel|reporter|workspace-concurrency))$/u],
  ["make", /^-[fIoW]$/u],
  ["gmake", /^-[fIoW]$/u],
  ["ninja", /^-[fdw]$/u],
  ["tar", /^(?:-I|-[A-Za-z]*[fTX]|--(?:file|files-from|exclude-from|exclude|use-compress-program))$/u],
]);

/**
 * How a command line moves between folders. A shell goes up from the name of a link, not from the folder that it leads
 * to. `namesLink`: `$_` is the last word of the command before, so it can be the link. `namesFolder`: `$PWD` and
 * `$(pwd)` give the link by which a `cd` without `-P` came. `redefines`: `cd` or `git` can be a function or an alias.
 */
type FolderMoves = { goesUp: boolean; namesLink: boolean; namesFolder: boolean; changes: number; redefines: boolean };

/** In PowerShell, `$_` in `| % { $_.Name }` is the item of the pipeline. */
const PIPELINE_ITEM_BLOCK = /\|\s*(?:%|\?|foreach(?:-object)?|where(?:-object)?)\s*\{[^{};&|\n]*\}/giu;
/** `$PWD`, `${PWD…}`, `~+`, `~2`, and `PWD` as a word (`printenv PWD`). */
const FOLDER_VARIABLE = /(?<![A-Za-z0-9])(?:OLD)?PWD(?![A-Za-z0-9])|DIRSTACK|\$\{?(?:[Pp][Ww][Dd]|dirstack)\b|(?:^|[\s=:<>(])~[+\-\d]/u;
/**
 * `$PWD/src` is in the folder that a link leads to, and the `$PWD:/app` of `docker -v` names no file. Neither names the
 * link, unless the command keeps it in a variable.
 */
const FILE_IN_FOLDER_VARIABLE = /(?<!(?:^|[\s;&|("'`])\w+\+?=["']?)\$(?:(?:OLD)?PWD|\{(?:OLD)?PWD\})["']?(?:(?=\/\.?[\w@*])|(?<=(?:\s-v|--volume)[=\s]*["']?\$\{?\w+\}?["']?)(?=:\/))/gu;
/** What can take the last part of a path off again: `dirname "$PWD/a"`, `${p%/a}`, `$p:h` (zsh). */
const TAKES_PATHS_APART = /(?<![\w-])(?:dirname|realpath|readlink|split-path|sed|awk|cut|tr)(?![\w-])|\$\{\w*[^\w}]|\$\w+:[aAhP]\b/iu;
const PRINTS_FOLDER = /(?<![\w./\\-])(?:(?:(?:\/usr)?\/bin\/)?pwd|dirs|gl|get-location)(?![\w./\\-])/giu;
/** In cmd, `cd` alone prints the folder too. */
const PRINTS_FOLDER_ON_WINDOWS = new RegExp(`${PRINTS_FOLDER.source}|(?<![\\w%./\\\\-])(?:cd|chdir)(?=\\s*["']?\\s*(?:$|[|<>&;)\\n]))`, "giu");
const MOVES_AND_PRINTS_FOLDER = /(?<![\w%./\\-])(?:pushd|popd|cd[ \t]+-(?![\w-]))/giu;
/** The words of a text search are no commands: `grep -rn "pwd" src | head`. */
const TEXT_SEARCH = /(?<![\w./\\-])(?:[ef]?grep|rg)[ \t][^;&|\n$`()]*/gu;
/** `> notes`, and not `2>&1` or `> /dev/null`. */
const WRITES_A_FILE = />{1,2}(?!>|\s*(?:&\s*\d|(?:\/dev\/null|nul|\$null)(?![\w./-])))/iu;
const GROUP_END = /[})]|\b(?:done|fi|esac)\b/u;

/** `$PWD/src` taken out, where it does not name the folder itself. */
function withoutFilesInFolder(text: string): string {
  if (TAKES_PATHS_APART.test(text)) return text;
  return text.replace(FILE_IN_FOLDER_VARIABLE, (found, at: number) => {
    const rest = /^[^;\n]*/u.exec(text.slice(at))?.[0] ?? "";
    // Another program can read it from a pipe or a file.
    return /(?<!\|)\|(?!\|)|<</u.test(rest) || WRITES_A_FILE.test(rest) ? found : " ";
  });
}

/** Whether a command can use the name of the folder that it is in. `pwd` alone only prints it. */
function namesItsFolder(command: string): boolean {
  const isWindows = process.platform === "win32";
  const withoutQuotes = command.replace(/["'`\\^]/gu, "");
  if ([command, withoutQuotes].some((text) => FOLDER_VARIABLE.test(withoutFilesInFolder(text)))) return true;
  if (isWindows && /[%!](?:cd[%!:]|=[a-z]:)/iu.test(command)) return true;
  const withoutSearches = (text: string) => text.replace(TEXT_SEARCH, (found) => " ".repeat(found.length));
  const text = withoutSearches(command);
  const plain = withoutSearches(withoutQuotes);
  const prints = isWindows ? PRINTS_FOLDER_ON_WINDOWS : PRINTS_FOLDER;
  const printed = [...text.matchAll(prints)];
  const moves = [...text.matchAll(MOVES_AND_PRINTS_FOLDER)];
  // `p""wd`, `push\d`.
  if (printed.length !== [...plain.matchAll(prints)].length || moves.length !== [...plain.matchAll(MOVES_AND_PRINTS_FOLDER)].length) return true;
  const places = [...printed, ...moves].map(({ index }) => index ?? 0);
  if (places.length === 0) return false;
  const marks = shellTextMarks(command);
  // In quotes it can be a command of another shell: `bash -c 'rm $(true; pwd)'`.
  const isCapturedInText = /\$\(|`|[<>]\(/u.test(command);
  if (places.some((place) => marks.captured[place] || (marks.text[place] && isCapturedInText)) || /\(\s*(?:pwd|gl|get-location)\b/iu.test(text)) return true;
  if (isWindows && /\bfor\s+\/f\b/iu.test(text)) return true;
  let begin = 0;
  return text.split(/(\|\||&&|[;\n])/u).some((part) => {
    const from = begin;
    begin += part.length;
    const printsIn = (end: number) => places.some((place) => place >= from && place < from + end);
    const writes = WRITES_A_FILE.test(part);
    const sink = Math.max(part.lastIndexOf("|"), writes ? part.length : -1);
    // `exec > p` and `{ …; } > p` also take what other parts print.
    return printsIn(sink) || (writes && /\bexec\b/u.test(part)) || (sink >= 0 && GROUP_END.test(part.slice(0, sink)));
  });
}

/** `hash -p ./x git` (bash) and `hash git=./x` (zsh): `git` then runs `./x`. */
const HASH_DEFINES_COMMAND = /(?<![\w-])hash\s+(?:(?:-\w+|\d?>\S+)\s+)*(?:-[a-z]*p|(?:--\s+)?[\w.-]+=)/iu;
/** The tables of a shell with the meaning of each name: `aliases[git]=…`, `BASH_CMDS[git]=…`, and `commands[git]=…` in zsh. */
const COMMAND_TABLE = /(?<!\w)(?:(?:(?:bash_)?aliases|functions|bash_cmds)\[|commands\[["']?(?:\$|(?:cd|chdir|pushd|git|pnpm|g?make|ninja|tar|builtin|command)\b))/iu;
/** `cd() { …; }`, `alias git=…`, `git config alias.x …`: a name that no longer runs its own program. For a text that a shell runs later. */
const REDEFINES_COMMAND = new RegExp([
  /\bfunction[ \t]+[^\s(){}]/u,
  /[\w@%+:-][ \t]*\(\s*\)/u,
  /(?<![\w./-])(?:alias|doskey|[sn]al|(?:set|new)-alias)\s/u,
  /\balias\.\w/u,
  HASH_DEFINES_COMMAND,
  COMMAND_TABLE,
].map(({ source }) => source).join("|"), "iu");
/** Commands that run a text or a file in the same shell, so a definition can be in it. */
const RUNS_TEXT = /^(?:eval|source|\.|trap|iex|invoke-expression)$/iu;
const DEFINES_NAME = /^(?:function|alias|doskey|[sn]al|(?:set|new)-alias)$/iu;
/** `alias.x=!rm`, as git gets it from `-c`, from `git config` or from a variable. */
const GIT_ALIAS = /^(?:--?[\w-]+=|\w+=)?alias\.\w/iu;
const CHANGES_COMMANDS = /^(?:(?:(?:bash_)?aliases|functions|bash_cmds)\[|commands\[(?:\$|(?:cd|chdir|pushd|git|pnpm|g?make|ninja|tar|builtin|command)\])|(?:(?:bash_)?aliases|functions|bash_cmds|commands)\+?=$|(?:GIT_CONFIG(?:_\w+)?|BASH_ENV|ZDOTDIR|PROMPT_COMMAND)=)/iu;
/** Words that come before the command that a shell runs. */
const NOT_THE_COMMAND = /^(?:builtin|command|exec|env|nohup|nice|time|noglob|nocorrect|coproc|then|do|else|elif|if|while|until)$/iu;
/** The same definitions in the lines of a new file. Only one of a name that DAEX trusts with a folder counts. */
const FILE_REDEFINES_COMMAND = new RegExp([
  /(?<![\w./-])(?:cd|chdir|pushd|git|pnpm|g?make|ninja|tar|builtin|command)[ \t]*\(\s*\)/u,
  /(?<![\w./-])(?:function|alias|doskey|[sn]al|(?:set|new)-alias)\s[^;\n]{0,200}?(?<![\w./-])(?:cd|chdir|pushd|set-location|git|pnpm|g?make|ninja|tar|builtin|command)(?![\w./-])/u,
  /(?<![\w./-])alias\.\w[\w-]*=|(?<![\w./-])alias\.\w[\w-]*\s+["']?!/u,
  HASH_DEFINES_COMMAND,
  COMMAND_TABLE,
  /\bGIT_CONFIG(?:_\w+)?=/u,
].map(({ source }) => source).join("|"), "iu");

function withoutQuotes(text: string): string {
  return text.replace(/["'`\\^]/gu, "");
}

/** `cd() {`, `"cd" () {` (zsh), and not `foo()` in a text or `$x.foo()`. */
function definesFunction({ command, text, files }: ExecutableText): boolean {
  for (const { index } of command.matchAll(/\(\s*\)/gu)) {
    if (text[index] || files.some(({ begin, end }) => index >= begin && index < end)) continue;
    const before = command.slice(Math.max(0, index - 200), index).replace(/["'\\]/gu, "");
    if (/(?<![\w)$.\]}])[\w@%+:-]+[ \t]*$/u.test(before)) return true;
  }
  return false;
}

/** Whether the words after `hash` can give a name another program: `-r -p ./x git`, `-rp./x git`, `$x`, and `git=./x` in zsh. */
function hashDefinesCommand(words: ShellWord[], from: number): boolean {
  for (const { text, isOperator } of words.slice(from, from + 40)) {
    if (isOperator && SHELL_OPERATOR.test(text)) return false;
    if (/^-[A-Za-z]*p|^[^-]*[=${]/u.test(text)) return true;
  }
  return false;
}

/** Whether `cd`, `git` and the like can be something else in this command line. A search text or a commit message is no definition. */
function redefinesCommand(read: ExecutableText): boolean {
  const { command, words, text, files } = read;
  const isInFile = ({ begin }: { begin: number }) => files.some((file) => begin >= file.begin && begin < file.end);
  if (definesFunction(read) || files.some(({ begin, end }) => {
    const lines = command.slice(begin, end);
    return FILE_REDEFINES_COMMAND.test(lines) || FILE_REDEFINES_COMMAND.test(withoutQuotes(lines));
  })) return true;
  /** The program that gets the words here, or null when DAEX does not know it. */
  let program: string | null = null;
  let isBegin = true;
  for (let index = 0; index < words.length; index += 1) {
    const word = words[index]!;
    const before = words[index - 1];
    if (word.isOperator) {
      if (SHELL_OPERATOR.test(word.text)) isBegin = true;
      continue;
    }
    // After a `(` or in a `$(…)`, another command starts.
    if (before && (before.end > word.begin || /[()`{}]/u.test(command.slice(before.end, word.begin)))) {
      isBegin = false;
      program = null;
    }
    if (isBegin && !/^\w+\+?=/u.test(word.text)) {
      isBegin = false;
      program = /^[A-Za-z./~][\w./~-]*$/u.test(word.text) && !NOT_THE_COMMAND.test(word.text) && !before?.text.match(/^[<>]/u) ? word.text : null;
      if (DEFINES_NAME.test(word.text) || RUNS_TEXT.test(word.text)) program = null;
    }
    if (isInFile(word)) continue;
    if (CHANGES_COMMANDS.test(word.text)) return true;
    if (text[word.begin]) continue;
    if (GIT_ALIAS.test(word.text) && (program === null || /(?:^|[\\/])git(?:\.exe)?$/iu.test(program))) return true;
    if (/^hash$/iu.test(word.text) && (program === null || program === word.text) && hashDefinesCommand(words, index + 1)) return true;
    if (program !== null) continue;
    if (DEFINES_NAME.test(word.text)) return true;
    if (RUNS_TEXT.test(word.text)) return [command, withoutQuotes(command)].some((line) => REDEFINES_COMMAND.test(line));
  }
  return false;
}

function folderMovesOf(lines: string): FolderMoves {
  const commands = [...new Set([lines, withJoinedShellLines(lines), readShellText(lines).command])];
  // Also without quotes and escapes: `c""d "."."` is `cd ..`.
  const texts = commands.flatMap((command) => [command, command.replace(/["'`\\^]/gu, "")]);
  // In PowerShell, `$$` is the last word of the line before.
  const lastWord = process.platform === "win32" ? /\$\{?_(?!\w)|\$\$/u : /\$\{?_(?!\w)/u;
  return {
    // `cd..` goes up in cmd and PowerShell. A range of git does not: `@{u}..`, `HEAD^..`.
    goesUp: texts.some((text) => /(?:^|[^\w.]|\b(?:cd|chdir|pushd))(?<!@\{[\w./-]+\}|\w[~^]+)\.\.(?!@\{)(?:$|[^\w.])/iu.test(text)),
    namesLink: texts.some((text) => lastWord.test(text.replace(PIPELINE_ITEM_BLOCK, " "))),
    namesFolder: commands.some(namesItsFolder),
    changes: Math.max(...texts.map((text) =>
      text.match(/(?<![\w%-])(?:cd|chdir|sl|pushd|popd|(?:set|push|pop)-location)(?![\w-])/giu)?.length ?? 0)),
    redefines: readShellTextOfEachShell(lines).some(redefinesCommand),
  };
}

/** What a command text does, with what the command line around it does. */
function mergedMoves(outer: FolderMoves, inner: FolderMoves): FolderMoves {
  return {
    goesUp: outer.goesUp || inner.goesUp,
    namesLink: outer.namesLink || inner.namesLink,
    namesFolder: outer.namesFolder || inner.namesFolder,
    changes: Math.max(outer.changes, inner.changes),
    redefines: outer.redefines || inner.redefines,
  };
}

function decodePowerShellEncodedCommand(value: string): string | null {
  const text = value.trim();
  if (!text || text.length % 4 !== 0 || !/^[A-Za-z0-9+/]+={0,2}$/u.test(text)) return null;
  const bytes = Buffer.from(text, "base64");
  return bytes.length % 2 === 0 ? bytes.toString("utf16le") : null;
}

/**
 * The real command word of every simple command: past leading `NAME=value`
 * assignments and past `env`/`nice`/`nohup`/`time`/`command`/`exec` with
 * their options. `env -S "…"` is itself a command line.
 */
function commandWordIndexes(words: string[], structure: ShellCommandStructure): Array<{ index: number; start: number }> {
  const indexes: Array<{ index: number; start: number }> = [];
  for (let start = 0; start < words.length; start += 1) {
    if (start > 0 && !SHELL_OPERATOR.test(words[start - 1] ?? "")) continue;
    let index = start;
    while (index < words.length && /^[A-Za-z_][A-Za-z0-9_]*=/u.test(words[index] ?? "")) index += 1;
    for (let valueOptions = COMMAND_WRAPPER_VALUE_OPTIONS.get(words[index] ?? ""); valueOptions; valueOptions = COMMAND_WRAPPER_VALUE_OPTIONS.get(words[index] ?? "")) {
      const wrapper = words[index];
      index += 1;
      while (index < words.length && !stopsNotePromptScan(words[index] ?? "")) {
        const option = words[index] ?? "";
        if (wrapper === "env" && /^[A-Za-z_][A-Za-z0-9_]*=/u.test(option)) {
          index += 1;
        } else if (!option.startsWith("-")) {
          break;
        } else if (option === "--") {
          index += 1;
          break;
        } else if (wrapper === "env" && /^-(?:[0iv]*S|-s)/u.test(option)) {
          // `-S "rm -f"`, `-iSrm`, `--split-string=rm`, and `--split=rm`, as GNU takes the start of an option.
          const attached = /^-(?:[0iv]*S|-s[\w-]*=)([\s\S]+)$/u.exec(option)?.[1];
          if (attached) structure.decodedTexts.push(attached);
          else if (index + 1 < words.length) structure.commandTexts.add(index + 1);
          // The words after it go on with that command: `env -S "rm -f" cd <link>`.
          index = words.length;
        } else {
          index += valueOptions.includes(option) ? 2 : 1;
        }
      }
    }
    if (index < words.length && !stopsNotePromptScan(words[index] ?? "")) indexes.push({ index, start });
  }
  return indexes;
}

/**
 * Words a shell runs as a command line of its own, so their paths are checked
 * word by word rather than as one opaque word:
 * - `cmd /c …` (Windows): cmd's switches are not paths (read as one, `/c` is
 *   `C:\c`); only the switch run right after `cmd`/`cmd.exe` counts, and `/c`,
 *   `/k` or `/r` ends it. A quoted command (`cmd /c "type C:\x"`) is split.
 * - `bash -c "…"` (also sh, zsh, dash, ksh): the operand of `-c`, alone or in
 *   a cluster such as `-lc`, past options that take a value (`-o pipefail`).
 * - `powershell`/`pwsh` `-Command …`: everything after it; `-EncodedCommand`
 *   is decoded (base64 UTF-16LE), and refused when it cannot be.
 * Only a bare shell name counts; a shell named by path is a path and checked as one.
 */
function shellCommandStructure(line: ShellLine, moves: FolderMoves): ShellCommandStructure {
  const { words } = line;
  /** `tar --remove-files`, also when a word before it only looks like the end of the command. */
  const removesFiles = words.some((word) => /^--rem/u.test(word));
  const structure: ShellCommandStructure = { switches: new Set(), commandTexts: new Set(), folders: new Map(), decodedTexts: [], attachedFolders: [] };
  const restAreCommandTexts = (from: number, onlyOfManyWords: boolean) => {
    for (let cursor = from; cursor < words.length && !stopsNotePromptScan(words[cursor] ?? ""); cursor += 1) {
      // cmd ends a word at more than spaces: `"echo&cd..&del,notes"`.
      if (!onlyOfManyWords || /[\s&|<>^,;=()]/u.test(words[cursor] ?? "")) structure.commandTexts.add(cursor);
    }
  };
  /** `cd <folder>`. After `cd <link>`, a shell goes up from the link's own place, so a command that also goes up gets no link. */
  const changeFolder = (index: number, start: number) => {
    let cursor = index + 1;
    let physical = false;
    for (; /^(?:-.*|\/d)$/iu.test(words[cursor] ?? ""); cursor += 1) {
      const option = words[cursor] ?? "";
      if (/^-[A-Za-z@]*[LP]$/u.test(option)) physical = option.endsWith("P") && /^(?:cd|chdir)$/iu.test(words[index] ?? "");
      // cmd's switch for a folder on another drive.
      else if (process.platform === "win32" && /^\/d$/iu.test(option) && !stopsNotePromptScan(words[cursor + 1] ?? ";")) structure.switches.add(cursor);
    }
    if (!moves.goesUp && !moves.namesLink && !moves.redefines && (physical || !moves.namesFolder) && isOneCommand(line, start, cursor)) structure.folders.set(cursor, physical || moves.changes < 2 ? "any-link" : "lane-link");
  };
  /** `git -C <folder>`, unless the command runs or removes something that DAEX does not see, or goes up from there. */
  const runInFolder = (name: string, valueOption: RegExp, index: number, start: number) => {
    if (moves.goesUp || moves.namesLink || moves.redefines) return;
    const folders: number[] = [];
    let cursor = index + 1;
    // tar's first word can be its options without a dash (`tar xzf a.tgz`), and its `f` takes the next word.
    if (name === "tar" && /^[A-Za-z]+$/u.test(words[cursor] ?? "")) cursor += words[cursor]!.includes("f") ? 2 : 1;
    for (; cursor < words.length; cursor += 1) {
      const word = words[cursor] ?? "";
      const value = words[cursor + 1] ?? "";
      // `make V=1 -C <folder>`.
      if (/^g?make$/u.test(name) && /^[A-Za-z_]\w*[:+?]?=/u.test(word)) continue;
      // A number is the value of an option (`make -j 8`).
      if (word === "--" || stopsNotePromptScan(word) || !/^(?:-|\d+$)/u.test(word)) break;
      if (word === "-C") folders.push(cursor + 1);
      else if (name === "git" && (/^--config-env=alias\./iu.test(word) || (valueOption.test(word) && /^alias\./iu.test(value)))) return;
      if (word === "-C" || valueOption.test(word)) cursor += 1;
    }
    // In any place: `--color always` is an option that DAEX does not know.
    for (let at = index + 1; name === "pnpm" && at < words.length && !stopsNotePromptScan(words[at] ?? ""); at += 1) {
      if (/^(?:exec|dlx)$/u.test(words[at] ?? "")) return;
    }
    if (name === "tar" && removesFiles) return;
    if (folders.length === 0 || !isOneCommand(line, start, folders[folders.length - 1]!)) return;
    for (const folder of folders) structure.folders.set(folder, "any-link");
  };
  /** The command word at `index`. The command starts at `start`, before its assignments and wrappers. */
  const readCommand = (index: number, start: number): void => {
    const command = words[index] ?? "";
    const name = process.platform === "win32" ? command.toLowerCase().replace(/\.(?:exe|cmd|bat)$/u, "") : command;
    const valueOption = RUN_IN_FOLDER_COMMANDS.get(name);
    // `cmd /c "cd/d C:\lane && dir"` is one word here, and each of its words is checked later.
    const attached = process.platform === "win32" && !structure.commandTexts.has(index) ? /^(?:cd|chdir|pushd)([.\\/].*)$/iu.exec(command)?.[1] : undefined;
    // `cd/d C:\lane`: cmd's switch, not a folder.
    const hasDriveSwitch = /^\/d$/iu.test(attached ?? "");
    if (attached && !hasDriveSwitch) structure.attachedFolders.push(attached);
    if (CHANGE_FOLDER_WORD.test(command) || hasDriveSwitch) {
      changeFolder(index, start);
    } else if (valueOption) {
      runInFolder(name, valueOption, index, start);
    } else if (process.platform === "win32" && /^cmd(?:\.exe)?$/iu.test(command)) {
      let cursor = index + 1;
      while (cursor < words.length && CMD_SWITCH.test(words[cursor] ?? "")) {
        structure.switches.add(cursor);
        cursor += 1;
        if (CMD_RUN_SWITCH.test(words[cursor - 1] ?? "")) {
          restAreCommandTexts(cursor, true);
          // Without quotes the command goes on in the same words: `cmd /c cd /d <folder>`.
          if (cursor < words.length && !stopsNotePromptScan(words[cursor] ?? "")) readCommand(cursor, start);
          break;
        }
      }
    } else if (POSIX_SHELL_WORD.test(command)) {
      for (let cursor = index + 1; cursor < words.length; cursor += 1) {
        const option = words[cursor] ?? "";
        if (stopsNotePromptScan(option) || !/^[-+]./u.test(option) || option === "--") break;
        if (POSIX_SHELL_VALUE_OPTION.test(option)) {
          cursor += 1;
        } else if (/^-[A-Za-z]*c[A-Za-z]*$/u.test(option)) {
          if (cursor + 1 < words.length && !stopsNotePromptScan(words[cursor + 1] ?? "")) structure.commandTexts.add(cursor + 1);
          break;
        }
      }
    } else if (POWERSHELL_WORD.test(command)) {
      for (let cursor = index + 1; cursor < words.length; cursor += 1) {
        const word = words[cursor] ?? "";
        if (stopsNotePromptScan(word)) break;
        const param = /^[-/]([A-Za-z]+)$/u.exec(word)?.[1]?.toLowerCase();
        // A bare word is the command in Windows PowerShell and the script in
        // pwsh; checking it as command text covers both.
        if (!param) {
          restAreCommandTexts(cursor, false);
          break;
        }
        if (param === "c" || (param.length >= 3 && "command".startsWith(param))) {
          restAreCommandTexts(cursor + 1, false);
          break;
        }
        if (param === "e" || param === "ec" || (param.length >= 2 && "encodedcommand".startsWith(param))) {
          const encoded = words[cursor + 1];
          if (encoded != null && !stopsNotePromptScan(encoded)) {
            structure.decodedTexts.push(decodePowerShellEncodedCommand(encoded) ?? UNREADABLE_ENCODED_COMMAND);
          }
          break;
        }
        if (param === "f" || (param.length >= 2 && "file".startsWith(param))) break;
        if (POWERSHELL_VALUE_ALIASES.has(param) || (param.length >= 2 && POWERSHELL_VALUE_PARAMS.some((name) => name.startsWith(param)))) {
          cursor += 1;
        }
      }
    }
  };
  for (const { index, start } of commandWordIndexes(words, structure)) readCommand(index, start);
  return structure;
}

/** `> notes`: a file by its position, also when its name has no slash. `NUL` is no file on Windows. */
function isWrittenFile({ words, text }: ShellLine, index: number): boolean {
  const operator = words[index - 1] === "|" ? index - 2 : index - 1;
  return /^(?:>>?|>&|&>)$/u.test(words[operator] ?? "") && !text.has(operator)
    && !stopsNotePromptScan(words[index] ?? "") && !(process.platform === "win32" && /^nul:?$/iu.test(words[index] ?? ""));
}

/** Whether a command line does more than `cat > notes.md <<E`, so that it can also run the file. */
function canRunFile({ command }: ExecutableText, { begin, end }: DocumentScript): boolean {
  const afterLastLine = command.indexOf("\n", end);
  return /[;&|(){}\n]/u.test(command.slice(0, begin - 1)) || (afterLastLine >= 0 && command.slice(afterLastLine).trim() !== "");
}

/**
 * Every path that a command line names. The line is read twice, as it is written and as its programs get it, and a path
 * must pass in both. `outer` is what the command line around this text does. `seen` holds the texts that are read already.
 */
function collectShellCommandPaths(command: string, out: PathCandidate[], outer?: FolderMoves, seen: Set<string> = new Set()): void {
  const own = folderMovesOf(command);
  const moves = outer ? mergedMoves(outer, own) : own;
  const key = JSON.stringify([command, moves]);
  if (seen.has(key)) return;
  seen.add(key);
  const read = readShellText(command);
  const found: PathCandidate[] = [];
  const texts = readShellTexts(command);
  for (const line of [writtenShellLine(read), ...texts.map(readShellLine)]) collectShellLinePaths(line, found, moves, seen);
  for (const text of texts) {
    for (const document of text.scripts) if (outer || document.isRun || canRunFile(text, document)) collectShellCommandPaths(document.script, found, moves, seen);
  }
  // Most paths are the same in both, and each one costs calls to the file system.
  out.push(...new Map(found.map((candidate) => [JSON.stringify([candidate.path, candidate.runsIn]), candidate])).values());
}

function collectShellLinePaths(line: ShellLine, out: PathCandidate[], moves: FolderMoves, seen: Set<string>): void {
  const { words } = line;
  const ignored = adeSlashCommandPromptIndexes(words);
  const structure = shellCommandStructure(line, moves);
  for (const folder of structure.attachedFolders) out.push({ path: folder });
  for (const decoded of structure.decodedTexts) {
    if (decoded === UNREADABLE_ENCODED_COMMAND) out.push({ path: decoded });
    else collectShellCommandPaths(decoded, out, moves, seen);
  }
  for (let index = 0; index < words.length; index += 1) {
    const word = words[index] ?? "";
    // Shells do not agree on what comes after a NUL, so DAEX does not know what this word names.
    if (word.includes("\u0000")) out.push({ path: word });
    if (ignored.has(index) || structure.switches.has(index)) continue;
    if (structure.commandTexts.has(index)) {
      const escapes = process.platform === "win32" ? /\\(")/gu : /\\(["$`\\])/gu;
      collectShellCommandPaths(line.inDoubleQuotes.has(index) ? word.replace(escapes, "$1") : word, out, moves, seen);
    }
    const token = trimShellToken(word);
    const flagValue = /^--?[A-Za-z0-9][A-Za-z0-9_-]*=(.+)$/.exec(token)?.[1];
    if (flagValue && looksLikePathToken(flagValue)) {
      out.push({ path: flagValue });
      continue;
    }
    const assignmentValue = /^[A-Za-z_][A-Za-z0-9_]*=(.+)$/.exec(token)?.[1];
    if (assignmentValue && looksLikePathToken(assignmentValue)) {
      out.push({ path: assignmentValue });
      continue;
    }
    if (looksLikePathToken(token) || (token && isWrittenFile(line, index))) out.push({ path: token, runsIn: structure.folders.get(index) });
  }
}

function collectPotentialPaths(value: unknown, out: PathCandidate[] = [], pathContext = false): PathCandidate[] {
  if (typeof value === "string") {
    const text = value.trim();
    if (pathContext && text.length > 0) out.push({ path: text });
    return out;
  }
  if (!value || typeof value !== "object") return out;
  if (Array.isArray(value)) {
    for (const item of value) collectPotentialPaths(item, out, pathContext);
    return out;
  }
  for (const [key, raw] of Object.entries(value as Record<string, unknown>)) {
    const keyIsPathLike = isPathLikeKey(key);
    if (typeof raw === "string" && raw.trim().length > 0 && keyIsPathLike) {
      out.push({ path: raw.trim(), ...(isShellFolderKey(key) ? { runsIn: "any-link" } : {}) });
    } else if (typeof raw === "string" && isShellCommandKey(key)) {
      collectShellCommandPaths(raw, out);
    } else {
      collectPotentialPaths(raw, out, pathContext || keyIsPathLike);
    }
  }
  return out;
}

/**
 * What a file system answers for a name that is not there, or that no file can have (a long word of a command). Not the
 * error for a NUL: a program gets such a name without the NUL, and then it can be a real file.
 */
const MISSING_FILE_CODES: ReadonlySet<string | undefined> = new Set(["ENOENT", "ENOTDIR", "ENAMETOOLONG", "EINVAL"]);
const MAX_FOLLOWED_LINKS = 40;

/** Where `name` leads from `folder`. Each `..` goes up from the real folder, as the system does after a link. */
function followName(folder: string, name: string, budget: { links: number }): string {
  const { root } = path.parse(name);
  let place = root ? path.resolve(root) : folder;
  for (const part of name.slice(root.length).split(process.platform === "win32" ? /[\\/]/u : "/")) {
    place = part === ".." ? path.dirname(followLinks(place, budget)) : path.join(place, part);
  }
  return followLinks(place, budget);
}

/** The real path, also of a file that does not exist yet. Throws when DAEX cannot know it. */
function followLinks(filePath: string, budget: { links: number }): string {
  let current = path.resolve(filePath);
  let missing = "";
  for (;;) {
    try {
      return path.join(fs.realpathSync.native(current), missing);
    } catch {
      // It does not exist, or it is a link to a place that does not. A write through such a link makes a file there.
    }
    let target: string | null = null;
    try {
      if (fs.lstatSync(current).isSymbolicLink()) target = fs.readlinkSync(current);
    } catch (error) {
      if (!MISSING_FILE_CODES.has((error as NodeJS.ErrnoException).code)) throw error;
    }
    const folder = path.dirname(current);
    if (target !== null) {
      budget.links -= 1;
      if (budget.links < 0) throw new Error("The links go in a circle.");
      return path.join(followName(folder, target, budget), missing);
    }
    if (folder === current) return path.join(current, missing);
    missing = path.join(path.basename(current), missing);
    current = folder;
  }
}

/**
 * The real path of a file, also when it or the target of a link to it does not exist yet. A place that DAEX cannot
 * know (links in a circle, a folder it may not read) gets a path that is in no folder, so no check allows it.
 */
function realPathWithNearestExistingAncestor(filePath: string): string {
  return knownPlace(filePath, (budget) => followLinks(filePath, budget));
}

function knownPlace(name: string, follow: (budget: { links: number }) => string): string {
  try {
    return follow({ links: MAX_FOLLOWED_LINKS });
  } catch {
    const resolved = path.resolve(name);
    return path.join(path.parse(resolved).root, "\u0000daex-unknown-place", path.basename(resolved));
  }
}

/** Where the last name of a path is. For a link that is the link, not what it points to: a delete or a move changes the link. */
function realPlaceOfName(filePath: string): string {
  return path.join(realPathWithNearestExistingAncestor(path.dirname(filePath)), path.basename(filePath));
}

function isWithinPath(root: string, candidate: string): boolean {
  const relative = path.relative(root, candidate);
  return relative === "" || (!relative.startsWith("..") && !path.isAbsolute(relative));
}

/** A path of a call with the person's home written out. */
function withHomeFolder(candidate: string, userHomeDir?: string | null): string {
  const home = userHomeDir?.trim() ? userHomeDir : null;
  if (!home) return candidate;
  // Windows equivalents of `$HOME/…`. Without this the guard resolves
  // `%USERPROFILE%\.ssh\id_rsa` literally under the lane root and lets it pass.
  const prefix = (process.platform === "win32" ? WINDOWS_HOME_PREFIX.exec(candidate) : null) ?? /^(?:~|\$HOME|\$\{HOME\})\//u.exec(candidate);
  if (prefix) return `${path.resolve(home)}/${candidate.slice(prefix[0].length)}`;
  return candidate === "~" ? path.resolve(home) : candidate;
}

export function cursorProjectSlugForPath(projectPath: string): string {
  return cursorProjectSlug(path.resolve(projectPath));
}

function cursorSupportReadRoots(laneRoot: string, userHomeDir?: string | null): string[] {
  const home = userHomeDir?.trim();
  if (!home) return [];
  const projectRoot = path.join(home, ".cursor", "projects", cursorProjectSlugForPath(laneRoot));
  // `assets` is Cursor's own copy of inlined chat images for this workspace.
  // The model is told to Read those files; they live outside the lane worktree.
  return [
    path.join(projectRoot, "terminals"),
    path.join(projectRoot, "agent-transcripts"),
    path.join(projectRoot, "assets"),
  ];
}

function cursorSupportProjectRoot(laneRoot: string, userHomeDir: string): string {
  return path.join(userHomeDir, ".cursor", "projects", cursorProjectSlugForPath(laneRoot));
}

function isAllowedCursorSupportRead(args: {
  candidatePath: string;
  laneRoot: string;
  userHomeDir?: string | null;
  risk: CursorSdkHookRequest["risk"];
}): boolean {
  if (args.risk !== "read") return false;
  const home = args.userHomeDir?.trim();
  if (!home) return false;
  const projectsRootReal = realPathWithNearestExistingAncestor(path.join(home, ".cursor", "projects"));
  const projectRootReal = realPathWithNearestExistingAncestor(cursorSupportProjectRoot(args.laneRoot, home));
  if (!isWithinPath(projectsRootReal, projectRootReal)) return false;
  const candidateReal = realPathWithNearestExistingAncestor(args.candidatePath);
  for (const supportRoot of cursorSupportReadRoots(args.laneRoot, home)) {
    const rootReal = realPathWithNearestExistingAncestor(supportRoot);
    if (isWithinPath(rootReal, candidateReal)) return true;
  }
  return false;
}

function isAllowedProjectAttachmentRead(args: {
  candidatePath: string;
  projectRoot?: string | null;
  risk: CursorSdkHookRequest["risk"];
}): boolean {
  if (args.risk !== "read") return false;
  // Worker init always passes the ADE project root. Fail closed rather than
  // guessing from the lane path — a worktree chat must not inherit the
  // project's attachments grant from layout inference.
  const explicit = args.projectRoot?.trim();
  if (!explicit) return false;
  const resolvedProject = path.resolve(explicit);
  const projectReal = realPathWithNearestExistingAncestor(resolvedProject);
  const adeReal = realPathWithNearestExistingAncestor(resolveProjectAdeDir(resolvedProject));
  const attachmentsReal = realPathWithNearestExistingAncestor(
    projectAttachmentsDir(resolvedProject),
  );
  const secretsReal = realPathWithNearestExistingAncestor(
    path.join(resolveProjectAdeDir(resolvedProject), "secrets"),
  );
  // Same shape as the Cursor projects symlink guard, plus a basename check
  // after realpath so a junction/symlink from `attachments` onto `.ade` or
  // `.ade/secrets` cannot inherit this grant.
  if (!isWithinPath(projectReal, adeReal) || !isWithinPath(adeReal, attachmentsReal)) {
    return false;
  }
  if (pathComparisonKey(path.basename(attachmentsReal)) !== pathComparisonKey("attachments")) {
    return false;
  }
  const candidateReal = realPathWithNearestExistingAncestor(args.candidatePath);
  if (isWithinPath(secretsReal, candidateReal)) return false;
  return isWithinPath(attachmentsReal, candidateReal);
}

/**
 * Reads of the ADE-owned Cursor skill shim.
 *
 * ADE hands Cursor the shim as an extra workspace root so Cursor's own skill
 * discovery finds `<root>/.agents/skills/<name>/SKILL.md`. Cursor loads those
 * bodies itself, but the skill listing puts the paths in front of the model,
 * and a model that reaches for one would otherwise hit the lane path guard and
 * see a denial for a file ADE deliberately gave it. Read-only, and only for the
 * exact roots this session was launched with.
 */
function isAllowedAgentSkillRead(args: {
  candidatePath: string;
  agentSkillDirs?: readonly string[] | null;
  risk: CursorSdkHookRequest["risk"];
}): boolean {
  if (args.risk !== "read") return false;
  const roots = args.agentSkillDirs ?? [];
  if (!roots.length) return false;
  const candidateReal = realPathWithNearestExistingAncestor(args.candidatePath);
  for (const root of roots) {
    const trimmed = typeof root === "string" ? root.trim() : "";
    if (!trimmed) continue;
    if (isWithinPath(realPathWithNearestExistingAncestor(trimmed), candidateReal)) return true;
  }
  return false;
}

function pathGuardReason(args: {
  laneRoot: string;
  cwd: string;
  value: unknown;
  risk: CursorSdkHookRequest["risk"];
  userHomeDir?: string | null;
  projectRoot?: string | null;
  agentSkillDirs?: readonly string[] | null;
}): string | null {
  const laneRoot = path.resolve(args.laneRoot);
  const laneRootReal = realPathWithNearestExistingAncestor(laneRoot);
  const cwd = path.resolve(args.cwd || laneRoot);
  const cwdReal = realPathWithNearestExistingAncestor(cwd);
  // The folder can be a link to the lane. `./` is then the lane's own folder, not the link.
  const folder = isWithinPath(laneRootReal, cwdReal) ? cwdReal : cwd;
  // Both data folder names: a lane may hold either, and `.ade` may link to `.daex`.
  const secretsRootsReal = ADE_DIR_NAMES.map((name) => realPathWithNearestExistingAncestor(path.join(laneRoot, name, "secrets")));
  const candidates = collectPotentialPaths(args.value);
  // If the tool input is itself a non-empty string path (e.g. a Bash command's
  // `cd /etc`-style argument), include it as a candidate so the lane/protected
  // path checks below still apply.
  if (
    candidates.length === 0
    && typeof args.value === "string"
    && args.value.trim().length > 0
  ) {
    collectShellCommandPaths(args.value, candidates);
  }
  for (const { path: candidate, runsIn } of candidates) {
    if (candidate === UNREADABLE_ENCODED_COMMAND) {
      return `${BRAND.NAME} could not read this encoded PowerShell command, so it cannot check the paths in it.`;
    }
    if (candidate.includes("\u0000")) {
      return `${BRAND.NAME} cannot know which file a name with a NUL character is: ${candidate.replaceAll("\u0000", "\\0")}`;
    }
    if (process.platform !== "win32" && isWindowsAbsolutePath(candidate)) {
      return `Path is outside the active lane: ${candidate}`;
    }
    const name = withHomeFolder(candidate, args.userHomeDir);
    const resolved = path.resolve(folder, name);
    const realResolved = realPathWithNearestExistingAncestor(resolved);
    const placesOfName = [realPlaceOfName(resolved)];
    // Every place that the name can lead to. After a link, `..` goes up from the link's own place in a shell, and from
    // the real folder in the system (Windows takes it out of the text first).
    const places = new Set([realResolved]);
    if (folder !== cwd) places.add(realPathWithNearestExistingAncestor(path.resolve(cwd, name)));
    if (process.platform !== "win32" && /(?:^|\/)\.\.(?:\/|$)/u.test(name)) {
      places.add(knownPlace(name, (budget) => followName(folder, name, budget)));
      placesOfName.push(path.join(knownPlace(name, (budget) => followName(folder, path.dirname(name), budget)), path.basename(name)));
    }
    const outside = [...places].filter((place) => !isWithinPath(laneRootReal, place));
    const onlyRunsIn = runsIn === "any-link" || (runsIn === "lane-link" && pathComparisonKey(realResolved) === pathComparisonKey(laneRootReal));
    // The lane's own folder can be a link.
    const changesOutside = args.risk !== "read" && !onlyRunsIn && placesOfName.some((place) => !isWithinPath(laneRootReal, place)
      && pathComparisonKey(place) !== pathComparisonKey(realPlaceOfName(laneRoot)));
    // By the real paths only: one folder can have two names (macOS `/var` is `/private/var`).
    if (changesOutside || outside.length > 0) {
      const mayRead = (place: string): boolean => isAllowedCursorSupportRead({
        candidatePath: place,
        laneRoot,
        userHomeDir: args.userHomeDir,
        risk: args.risk,
      }) || isAllowedProjectAttachmentRead({
        candidatePath: place,
        projectRoot: args.projectRoot,
        risk: args.risk,
      }) || isAllowedAgentSkillRead({
        candidatePath: place,
        agentSkillDirs: args.agentSkillDirs,
        risk: args.risk,
      });
      if (!changesOutside && outside.every(mayRead)) continue;
      return `Path is outside the active lane: ${candidate}`;
    }
    for (const place of [...places, ...placesOfName]) {
      const normalizedRel = path.relative(laneRootReal, place).split(path.sep).join("/");
      const isSecretReal = secretsRootsReal.some((secretsRootReal) => isWithinPath(secretsRootReal, place));
      const relUnderDataFolder = withCurrentAdeDirName(normalizedRel).toLowerCase();
      if (
        relUnderDataFolder === ".daex/secrets"
        || relUnderDataFolder.startsWith(".daex/secrets/")
        || isSecretReal
      ) {
        return `Path is protected by ${BRAND.NAME}: ${candidate}`;
      }
    }
  }
  return null;
}

export function evaluateCursorSdkHook(args: {
  request: CursorSdkHookRequest;
  policy: CursorSdkPermissionPolicy;
  laneRoot: string;
  projectRoot?: string | null;
  sessionAllowedTools?: Set<string>;
  userHomeDir?: string | null;
  /** ADE-owned Cursor workspace roots carrying the bundled skills, if any. */
  agentSkillDirs?: readonly string[] | null;
  /**
   * DAEX-owned MCP servers (`daex-cto`, `daex-apps`) actually registered on
   * this session. Only servers in this set receive the DAEX exemption so a
   * user-configured server cannot spoof a DAEX server name (fails closed when
   * omitted or empty).
   */
  daexOwnedMcpServers?: ReadonlySet<string>;
  /**
   * Optional structured host permission policy (`session.permissionPolicy`).
   * When present, MCP tool hooks evaluate it before any DAEX exemption or
   * full-auto bypass so explicit `deniedTools` / `fallback: "ask"` rules are
   * never bypassed.
   */
  hostPermissionPolicy?: AgentChatPermissionPolicy | null;
}): "allow" | "deny" | "ask" {
  const hostMcpVerdict = args.hostPermissionPolicy ? hostVerdictOnCursorMcp(args.hostPermissionPolicy, args.request) : null;
  if (hostMcpVerdict === "deny") {
    const mcpServer = extractCursorHookMcpServerName(args.request.raw) ?? parseMcpToolName(args.request.toolName)?.server;
    args.request.reason = `${BRAND.NAME} permission policy denied this ${mcpServer ?? "MCP"} tool call.`;
    return "deny";
  }

  // DAEX's own `daex-cto` and `daex-apps` MCP tools operate on cross-lane/host
  // resources (proofs, media, lanes, connected apps) and manage their own
  // approval cards, so they bypass the lane path guard and Cursor prompts
  // unless an explicit host `permissionPolicy` requires asking.
  // Third-party MCP servers keep every path guard, plan-mode denial, and prompt.
  const daexMcpServer = daexOwnCursorMcpServer(args.request, args.daexOwnedMcpServers);
  if (daexMcpServer) {
    if (daexMcpServer === DAEX_APPS_MCP_SERVER_NAME && args.policy.approvalPolicy === "read-only") {
      args.request.reason = "This chat is read-only (plan/ask). Present the plan before making changes.";
      return "deny";
    }
    if (hostMcpVerdict === "ask") return "ask";
    if (daexMcpServer === CTO_MCP_SERVER_NAME || daexMcpServer === DAEX_APPS_MCP_SERVER_NAME) {
      return "allow";
    }
  }

  const guardReason = args.policy.hardGuards
    ? pathGuardReason({
      laneRoot: args.laneRoot,
      cwd: args.request.cwd,
      value: args.request.toolInput ?? args.request.raw,
      risk: args.request.risk,
      userHomeDir: args.userHomeDir,
      projectRoot: args.projectRoot,
      agentSkillDirs: args.agentSkillDirs,
    })
    : null;
  if (guardReason) {
    args.request.reason = guardReason;
    return "deny";
  }

  if (args.policy.approvalPolicy === "read-only") {
    if (cursorReadOnlyRequestAllowed(args.request)) return "allow";
    args.request.reason = args.request.risk === "shell"
      ? "This chat is read-only (plan/ask): only commands that read can run. Present the plan before making changes."
      : "This chat is read-only (plan/ask). Present the plan before making changes.";
    return "deny";
  }
  if (hostMcpVerdict) return hostMcpVerdict;
  if (args.policy.approvalPolicy === "never") return "allow";
  if (args.request.risk === "read") return "allow";
  const grantKey = cursorSdkSessionApprovalKey(args.request);
  if (grantKey && args.sessionAllowedTools?.has(grantKey)) return "allow";
  return "ask";
}

/**
 * The key a Cursor "allow for this chat" answer is remembered by: the exact
 * command for a shell call, the tool for any other. Null when a shell call
 * names no command, which is then never remembered.
 */
export function cursorSdkSessionApprovalKey(request: Pick<CursorSdkHookRequest, "toolName" | "toolInput" | "risk">): string | null {
  return toolSessionApprovalKey(normalizeToolName(request.toolName), request.toolInput, request.risk === "shell");
}

/**
 * Whether a read-only (plan/ask) chat may run this call: a read, a web read, or
 * a shell command that only reads. Everything else is refused.
 */
function cursorReadOnlyRequestAllowed(request: CursorSdkHookRequest): boolean {
  if (request.risk === "read") return true;
  if (request.risk === "network") return WEB_READ_TOOL_NAMES.has(normalizeToolName(request.toolName));
  if (request.risk !== "shell") return false;
  const input = readRecord(request.toolInput);
  const command = readString(input?.command) ?? readString(input?.cmd);
  const folder = cursorShellFolder(request);
  return folder !== null && shellCommandIsReadOnlyOnPlatform(command, process.platform, folder);
}

/** Every spelling of a shell call's folder: `cwd`, `workingDirectory`, `working_directory`. */
function isShellFolderKey(key: string): boolean {
  return ["cwd", "workingdirectory"].includes(normalizedObjectKey(key));
}

/**
 * The folder a read-only chat's command is judged in and runs in (`allowCursorCall`):
 * the one it names, or the chat's. Null when it names two, because this check
 * cannot know which one Cursor takes.
 */
function cursorShellFolder(request: CursorSdkHookRequest): ReadOnlyShellOptions | null {
  const named = new Set(Object.entries(readRecord(request.toolInput) ?? {})
    .filter(([key, value]) => isShellFolderKey(key) && value !== undefined && value !== null && value !== "")
    .map(([, value]) => value));
  const [folder = ""] = named;
  return named.size < 2 && typeof folder === "string" ? folderOfCall(request.cwd, folder) : null;
}

export function denyCursorHook(reason: string): CursorSdkHookDecision {
  return {
    permission: "deny",
    user_message: reason,
    agent_message: reason,
  };
}

export function allowCursorHook(): CursorSdkHookDecision {
  return { permission: "allow" };
}

/**
 * The answer for a call that `evaluateCursorSdkHook` allows. Cursor keeps one
 * shell open, and a call that names no folder runs where an earlier `cd` left
 * it, which no hook says. So in a read-only chat the answer names the folder
 * that the command was judged in, and only that one.
 */
export function allowCursorCall(request: CursorSdkHookRequest, policy: Pick<CursorSdkPermissionPolicy, "approvalPolicy">): CursorSdkHookDecision {
  const folder = policy.approvalPolicy === "read-only" && request.risk === "shell" ? cursorShellFolder(request) : null;
  if (!folder) return allowCursorHook();
  const rest = Object.entries(readRecord(request.toolInput) ?? {}).filter(([key]) => !isShellFolderKey(key));
  return { permission: "allow", updated_input: { ...Object.fromEntries(rest), cwd: folder.cwd } };
}

export function approvalPolicyLabel(policy: CursorSdkApprovalPolicy): string {
  if (policy === "never") return "Full auto";
  if (policy === "read-only") return "Read-only";
  return "On request";
}

/**
 * How long a Cursor SDK worker gets to exit after it is asked to, before it is
 * killed: after dispose in the pool, and after SIGTERM (or the first taskkill)
 * in the orphan sweep.
 *
 * Named rather than left to `terminateChildProcessTree`'s default, because the
 * pool's replacement wait is derived from it: two independent numbers would
 * drift, and the drift is only observable as a failed turn an hour into a
 * session.
 */
export const CURSOR_SDK_KILL_ESCALATION_MS = 1_500;
