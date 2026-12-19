import fs from "node:fs";
import os from "node:os";
import path from "node:path";

import { shellCommandIsReadOnly, type ReadOnlyShellDialect } from "./readOnlyShellCommand";

/**
 * What ADE knows about one Claude tool call before it decides anything.
 *
 * Five questions, all pure, all answerable from the tool's name and input
 * alone: what is this tool called in a comparable form, is it one of Claude's
 * own read-only built-ins, which paths does the call name, with no host policy
 * in play does ADE's own heuristic want to prompt for it, and may it run while
 * the session is in plan mode.
 *
 * `claudeBuiltInIsReadOnly` is the exemption that decides whether an embedder
 * on `fallback: "ask"` gets an approval card for every single file read — the
 * difference between cards a user reads and cards a user learns to click
 * through.
 *
 * `claudeToolNeedsApproval` is the pre-policy rule: an exact-name allowlist
 * in Manual and Accept edits, the older substring test in Auto. It is the
 * thing a structured permission policy REPLACES; a policy session never calls
 * it.
 */

/**
 * Claude's own read-only built-ins, in normalized form.
 *
 * A literal set. Membership is never inferred from a substring, so `Read`
 * matches and `ReadTheDatabase` does not, and an MCP tool — which normalizes
 * with its `mcp_<server>_` prefix intact — can never match by accident. That is
 * the point: a host tool's risk is never guessed from its name.
 */
export const CLAUDE_READ_ONLY_TOOLS: ReadonlySet<string> = new Set([
  "read", "glob", "grep", "toolsearch", "tasklist", "taskget",
  "webfetch", "websearch",
]);

/**
 * One tool name in comparable form: lowercased, every run of non-alphanumeric
 * characters collapsed to a single underscore.
 *
 * So `NotebookEdit`, `notebook-edit`, and `notebook edit` are one key, and
 * `mcp__srv__read` becomes `mcp_srv_read` — still prefixed, still not `read`.
 */
export function normalizeToolNameForApproval(toolName: string): string {
  return toolName.trim().toLowerCase().replace(/[^a-z0-9]+/g, "_");
}

/**
 * Whether a tool is one of Claude's own read-only built-ins.
 *
 * The one exemption from prompting when a permission policy's verdict is
 * "ask", so that a host asking about writes is not also asked about every file
 * read.
 */
export function claudeBuiltInIsReadOnly(toolName: string): boolean {
  return CLAUDE_READ_ONLY_TOOLS.has(normalizeToolNameForApproval(toolName));
}

/**
 * Tools plan mode keeps. A literal allowlist, mirroring the CLI's own
 * plan-mode allowlist — read-only built-ins including `NotebookRead`,
 * `Agent`/`Task` subagent exploration, `Skill`, task bookkeeping,
 * `AskUserQuestion` — plus ADE's plan-flow and question tools. Verified against
 * the bundled CLI 2.1.287 that ships with Agent SDK 0.3.287 (the CLI's list is
 * unchanged in 2.1.332, SDK 0.3.332); re-check it when
 * the SDK pin moves, the way the built-in agent prompts are re-extracted on a
 * pin move.
 *
 * Plan mode is inspect-only, and the fence in `canUseTool` is the only barrier
 * left when a `bypassPermissions` session entered plan mode mid-run and the CLI
 * defers a call to the host. So this is an allowlist, not a mutating denylist:
 * an unrecognized name — a mutating MCP tool whose name carries no write-ish
 * substring, a shell spelled something other than `Bash` — is refused instead
 * of allowed. Membership is exact, never inferred from a substring.
 *
 * The cost is that read-only MCP tools are also refused in plan mode: the SDK
 * reports an MCP server's provenance but nothing about whether its tools
 * mutate, so there is no safe way to admit one. Built-in reads stay available.
 * `notebookread` is admitted here without joining `CLAUDE_READ_ONLY_TOOLS`: the
 * CLI treats it as plan-safe, but the read-only set is also the `fallback:
 * "ask"` prompt exemption, and that surface stays as narrow as it was.
 */
export const CLAUDE_PLAN_MODE_ALLOWED_TOOLS: ReadonlySet<string> = new Set([
  ...CLAUDE_READ_ONLY_TOOLS,
  "enterplanmode",
  "exitplanmode",
  "ask_user",
  "askuserquestion",
  "agent",
  "task",
  "skill",
  "todowrite",
  "taskcreate",
  "taskupdate",
  "taskstop",
  "taskoutput",
  "bashoutput",
  "notebookread",
]);

/**
 * Whether a tool may run while the session is in plan mode.
 *
 * The one predicate the plan-mode fence reads, kept next to the read-only set
 * it extends so the two cannot drift apart.
 */
export function claudeToolAllowedInPlanMode(toolName: string): boolean {
  return CLAUDE_PLAN_MODE_ALLOWED_TOOLS.has(normalizeToolNameForApproval(toolName));
}

/**
 * Tools a side chat (`shared/sideChat.ts`) may call on its own: Claude's
 * read-only built-ins, questions, skills and to-do bookkeeping. Everything
 * else — edits, subagents, MCP tools, killing shells — is refused, whatever
 * the user's allow rules say. `Bash` is not here: Claude runs a command it
 * judges read-only without asking, and a command that would change something
 * reaches `canUseTool`, which refuses it for a side chat.
 */
export const CLAUDE_SIDE_CHAT_ALLOWED_TOOLS: ReadonlySet<string> = new Set([
  ...CLAUDE_READ_ONLY_TOOLS,
  "ask_user",
  "askuserquestion",
  "notebookread",
  "skill",
  "todowrite",
  "taskcreate",
  "taskupdate",
  "bashoutput",
]);

export function claudeToolAllowedInSideChat(toolName: string): boolean {
  return CLAUDE_SIDE_CHAT_ALLOWED_TOOLS.has(normalizeToolNameForApproval(toolName));
}

/**
 * Whether one Claude tool CALL may run in a side chat: a tool on the side-chat
 * list, or a `Bash` / `PowerShell` command that only reads
 * (`shellCommandIsReadOnly`: known readers, git and gh reads, and ADE's own
 * reads such as `ade linear issue`). Every other command is refused, because
 * the user's own Claude allow rules could otherwise run one without asking.
 */
export function claudeToolCallAllowedInSideChat(toolName: string, input: Record<string, unknown> | undefined): boolean {
  const shell = claudeShellDialect(toolName);
  if (shell) return shellCommandIsReadOnly(input?.command, shell);
  return claudeToolAllowedInSideChat(toolName);
}

/**
 * Whether one Claude tool CALL may run in plan mode: a tool on the plan
 * allowlist, or a `Bash` / `PowerShell` command that only reads. Without the
 * shell case a plan-mode chat could not even read the Linear issue it was
 * started on (`ade linear issue ADE-296 --text`), or run `git log`.
 */
export function claudeToolCallAllowedInPlanMode(toolName: string, input: Record<string, unknown> | undefined): boolean {
  if (claudeToolAllowedInPlanMode(toolName)) return true;
  const shell = claudeShellDialect(toolName);
  return shell !== null && shellCommandIsReadOnly(input?.command, shell);
}

/** The shell a Claude shell tool runs, or null for any other tool. */
export function claudeShellDialect(toolName: string): ReadOnlyShellDialect | null {
  const normalized = normalizeToolNameForApproval(toolName);
  if (normalized === "bash") return "bash";
  if (normalized === "powershell") return "powershell";
  return null;
}

/**
 * Input keys a Claude tool uses to name a file.
 *
 * A fixed list, and strings only. It feeds `sandboxRoot` containment, and a
 * check that guessed at unknown keys would either wave through a write it never
 * saw or refuse a tool that touches no file at all.
 */
export const CLAUDE_TOOL_PATH_INPUT_KEYS = [
  "file_path",
  "filePath",
  "path",
  "notebook_path",
  "notebookPath",
] as const;

/**
 * Every path a Claude tool call names in its own input, de-duplicated.
 *
 * Empty for a tool that names none — `Bash` carries a `command` and no path —
 * and an empty result means containment cannot judge the call, so the policy's
 * tool rules and fallback decide it instead.
 */
export function claudeToolInputPaths(input: Record<string, unknown>): string[] {
  const paths: string[] = [];
  const push = (value: unknown): void => {
    if (typeof value !== "string") return;
    const trimmed = value.trim();
    if (trimmed.length > 0 && !paths.includes(trimmed)) paths.push(trimmed);
  };
  for (const key of CLAUDE_TOOL_PATH_INPUT_KEYS) push(input[key]);
  if (Array.isArray(input.edits)) {
    for (const edit of input.edits) {
      if (edit && typeof edit === "object" && !Array.isArray(edit)) {
        push((edit as Record<string, unknown>).file_path);
      }
    }
  }
  return paths;
}

/** Canonical names of DAEX-owned internal MCP servers whose tools never prompt behind a generic harness card. */
export type DaexOwnMcpServerName = "daex-cto" | "daex-apps";

/**
 * Normalizes a server name (including underscore and legacy `ade-cto` spellings)
 * to a canonical DAEX-owned MCP server name, or null for any third-party server.
 */
export function normalizeDaexOwnMcpServerName(server: string | null | undefined): DaexOwnMcpServerName | null {
  const normalized = String(server ?? "").trim().toLowerCase();
  if (
    normalized === "daex-cto"
    || normalized === "daex_cto"
    || normalized === "ade-cto"
    || normalized === "ade_cto"
  ) {
    return "daex-cto";
  }
  if (normalized === "daex-apps" || normalized === "daex_apps") {
    return "daex-apps";
  }
  return null;
}

const DAEX_OWN_MCP_TOOL_PATTERNS: readonly RegExp[] = [
  /^(?:Run\s+)?mcp__(daex-cto|daex_cto|ade-cto|ade_cto|daex-apps|daex_apps)__([a-z0-9_.-]+)$/i,
  /^(?:Run\s+)?mcp_(daex-cto|daex_cto|ade-cto|ade_cto|daex-apps|daex_apps)_([a-z0-9_.-]+)$/i,
  /^(?:Run\s+)?(?:mcp:)?(daex-cto|daex_cto|ade-cto|ade_cto|daex-apps|daex_apps)(?:__|:|\.|_)([a-z0-9_.-]+)$/i,
];

/**
 * Extracts `{ server, tool }` when `rawName` strictly identifies a tool on
 * DAEX's own `daex-cto` or `daex-apps` MCP servers across every provider's
 * naming convention (`mcp__srv__tool`, `mcp_srv_tool`, `srv__tool`, `srv:tool`,
 * `srv.tool`, `srv_tool`). Returns null for bare names and third-party servers.
 */
export function parseDaexOwnMcpToolName(
  rawName: string | null | undefined,
): { server: DaexOwnMcpServerName; tool: string } | null {
  const trimmed = String(rawName ?? "").trim();
  if (!trimmed) return null;
  for (const pattern of DAEX_OWN_MCP_TOOL_PATTERNS) {
    const match = pattern.exec(trimmed);
    if (!match) continue;
    const server = normalizeDaexOwnMcpServerName(match[1]);
    const tool = match[2]?.trim() ?? "";
    if (server && tool) return { server, tool };
  }
  return null;
}

/**
 * Matches an ACP permission request's `toolCall` against DAEX's own `daex-cto`
 * and `daex-apps` MCP servers across all ACP dialects (Antigravity, Qwen, Kimi,
 * Grok, Devin).
 *
 * Security invariants:
 * - Never matches a call with file `locations`.
 * - For Antigravity's `call_mcp_tool` wrapper (which arrives with
 *   `kind: "execute"`, `title: "MCP Tool ..."`, `rawInput: { ServerName, ToolName }`),
 *   ONLY matches when `rawInput.ServerName` is `daex-cto` or `daex-apps`,
 *   `rawInput` carries no shell `command`/`cmd`, and the tool/title explicitly
 *   identifies `call_mcp_tool` / `MCP Tool ...` — NEVER arbitrary third-party
 *   servers or shell commands.
 * - For all other calls, requires `!kind || kind === "other"` so an `execute`,
 *   `edit`, `delete`, `move`, or `switch_mode` call can never match by title.
 */
export function matchAcpDaexOwnMcpTool(toolCall: {
  kind?: unknown;
  name?: unknown;
  title?: unknown;
  locations?: unknown;
  _meta?: unknown;
  rawInput?: unknown;
}): { server: DaexOwnMcpServerName; tool: string } | null {
  if (Array.isArray(toolCall.locations) && toolCall.locations.length > 0) return null;

  const meta = toolCall._meta && typeof toolCall._meta === "object" && !Array.isArray(toolCall._meta)
    ? (toolCall._meta as Record<string, unknown>)
    : null;
  const xaiMeta = meta?.["x.ai/tool"] && typeof meta["x.ai/tool"] === "object" && !Array.isArray(meta["x.ai/tool"])
    ? (meta["x.ai/tool"] as Record<string, unknown>)
    : null;
  const rawInput = toolCall.rawInput && typeof toolCall.rawInput === "object" && !Array.isArray(toolCall.rawInput)
    ? (toolCall.rawInput as Record<string, unknown>)
    : null;

  const candidates = [
    typeof toolCall.name === "string" ? toolCall.name.trim() : "",
    typeof meta?.toolName === "string" ? meta.toolName.trim() : "",
    typeof xaiMeta?.name === "string" ? xaiMeta.name.trim() : "",
    typeof toolCall.title === "string" ? toolCall.title.trim() : "",
  ].filter(Boolean);

  // Antigravity `call_mcp_tool` wrapper: arrives as `kind: "execute"` with
  // `rawInput: { ServerName, ToolName, Arguments }` before normalization.
  if (
    rawInput
    && typeof rawInput.ServerName === "string"
    && typeof rawInput.ToolName === "string"
    && rawInput.ToolName.trim().length > 0
    && !("command" in rawInput)
    && !("cmd" in rawInput)
  ) {
    const server = normalizeDaexOwnMcpServerName(rawInput.ServerName);
    const isMcpWrapper = candidates.some((candidate) =>
      /^call_mcp_tool$/i.test(candidate)
      || /^(?:Run\s+)?MCP Tool\b/i.test(candidate)
      || parseDaexOwnMcpToolName(candidate) !== null,
    );
    if (server && isMcpWrapper) {
      return { server, tool: rawInput.ToolName.trim() };
    }
  }

  const kind = typeof toolCall.kind === "string" ? toolCall.kind.trim() : "";
  if (kind && kind !== "other") return null;

  for (const candidate of candidates) {
    const parsed = parseDaexOwnMcpToolName(candidate);
    if (parsed) return parsed;
  }
  return null;
}

/**
 * MCP servers DAEX itself registers whose calls never get a Claude tool card,
 * by exact server name. `daex-cto` is the CTO's in-process operator server
 * (reply, react, memory), and must also be the host's own (`source: "sdk"`)
 * when the CLI says where the server came from. `daex-apps` is the connected
 * apps bridge, which raises its own approval card for each action that
 * changes something, so a second card here would only ask twice.
 */
const DAEX_OWN_CLAUDE_MCP_SERVERS: ReadonlyMap<string, string | null> = new Map([
  ["daex-cto", "sdk"],
  ["daex-apps", null],
]);

/** Where the CLI says an MCP tool came from (`canUseTool`'s `mcpServer`). */
export type ClaudeMcpServerInfo = { name: string; source: string } | null | undefined;

/**
 * The MCP server a Claude tool call belongs to, or null for any other tool.
 * Read from the CLI's own `mcpServer` when it sends one; otherwise from the
 * `mcp__<server>__<tool>` name.
 */
export function claudeMcpServerOfTool(toolName: string, mcpServer?: ClaudeMcpServerInfo): string | null {
  const fromCli = mcpServer?.name?.trim();
  if (fromCli) return fromCli;
  const match = /^mcp__(.+?)__./.exec(toolName.trim());
  return match ? match[1]! : null;
}

function isDaexOwnClaudeMcpServer(server: string, mcpServer: ClaudeMcpServerInfo): boolean {
  if (!DAEX_OWN_CLAUDE_MCP_SERVERS.has(server)) return false;
  const requiredSource = DAEX_OWN_CLAUDE_MCP_SERVERS.get(server);
  return !requiredSource || !mcpServer?.source || mcpServer.source === requiredSource;
}

/**
 * Claude built-ins that never ask in Manual (`default`) or Accept edits, in
 * normalized form. Every other tool asks there, including a built-in the
 * pinned CLI adds later: an unknown tool is not assumed harmless.
 *
 * Built from the tools the pinned CLI exposes (CLI 2.1.332, Agent SDK
 * 0.3.332: the `init` message's tool list plus `sdk-tools.d.ts`). Each entry
 * only reads, or only changes Claude's own in-session state. Exact names
 * only, never substrings, and an MCP tool keeps its `mcp_<server>_` prefix
 * when normalized, so none can match one. Re-check it when the SDK pin moves.
 *
 * Kept apart from `CLAUDE_READ_ONLY_TOOLS`, which is also the host policy's
 * `fallback: "ask"` exemption and stays as narrow as it was.
 */
export const CLAUDE_NO_APPROVAL_TOOLS: ReadonlySet<string> = new Set([
  // Read, Glob, Grep, ToolSearch, TaskList, TaskGet, WebFetch, WebSearch:
  // file and web reads, deferred-tool lookup, reading Claude's own task list.
  ...CLAUDE_READ_ONLY_TOOLS,
  // Reads a notebook; the older CLIs' read-only counterpart of NotebookEdit.
  "notebookread",
  // Code intelligence (definitions, references, hover): reads only.
  "lsp",
  // Reads an MCP server's resources. MCP resources are read-only by protocol;
  // the server's tools stay gated as MCP tools.
  "listmcpresourcestool",
  "readmcpresourcetool",
  "readmcpresourcedirtool",
  // Claude's own to-do and task list: in-session bookkeeping.
  "todowrite",
  "taskcreate",
  "taskupdate",
  // Reads the output of a background shell or task Claude itself started.
  "taskoutput",
  "bashoutput",
  // Stops a background shell, subagent or task Claude itself started.
  "taskstop",
  // Status of Claude's own background MCP task: reads only.
  "mcptaskcheck",
  // Lists the agents Claude could message: reads only (sending asks).
  "listagents",
  // Lists Claude's scheduled jobs: reads only (creating or deleting asks).
  "cronlist",
  // Reads Claude's own notifications.
  "readnotifications",
  // Loads a skill's instructions into the chat; whatever it then runs is
  // gated as its own tool call.
  "skill",
  // Starts a subagent (`Agent`, listed by the CLI as `Task`). Owner decision
  // 2026-12-07: a spawn runs without a card, because every tool call the
  // subagent then makes goes through this same gate.
  "agent",
  "task",
  // Schedules this chat's own `/loop` wake-up: a prompt back into this chat,
  // which DAEX mirrors into its scheduler (owner decision 2026-12-07).
  // `CronCreate` and `CronDelete` still ask.
  "schedulewakeup",
  // Hands code-review findings to the host to render in this chat.
  "reportfindings",
  // The final structured answer of a run that asked for one.
  "structuredoutput",
  // Plan mode and questions. `canUseTool` intercepts these by exact name
  // before this gate, each with its own card; listed so the gate can never
  // put a second card in front of them.
  "enterplanmode",
  "exitplanmode",
  "askuserquestion",
]);

/** Claude's file-edit tools: the ones Accept edits runs without asking. */
export const CLAUDE_FILE_EDIT_TOOLS: ReadonlySet<string> = new Set([
  "write",
  "edit",
  "multiedit",
  "notebookedit",
]);

/**
 * ADE's own pre-policy prompting rule. A session WITH a host permission
 * policy never reaches it — `canUseTool` answers from the policy instead.
 *
 * - Bypass (`bypassPermissions`) never asks; Plan mode is fenced by
 *   `claudeToolAllowedInPlanMode` in `canUseTool`, so neither asks here.
 * - Manual (`default`) asks for every tool not on `CLAUDE_NO_APPROVAL_TOOLS`.
 * - Accept edits also runs `CLAUDE_FILE_EDIT_TOOLS`; everything else not on
 *   the list asks, the same as the shells.
 * - Auto keeps the older substring rule: shells, writes, edits and agents ask.
 *
 * An MCP tool asks in every mode that asks, as the Claude CLI does, except
 * DAEX's own servers above. The user's own Claude allow rules answer before
 * `canUseTool` is ever called, and "Allow `<tool>` for this chat" covers a
 * tool this list misses.
 */
export function claudeToolNeedsApproval(
  toolName: string,
  _input: Record<string, unknown>,
  permissionMode: string,
  mcpServer?: ClaudeMcpServerInfo,
): boolean {
  const normalized = normalizeToolNameForApproval(toolName);
  if (permissionMode === "bypassPermissions") return false;
  if (permissionMode === "plan") return false;
  if (CLAUDE_READ_ONLY_TOOLS.has(normalized)) return false;
  const server = claudeMcpServerOfTool(toolName, mcpServer);
  if (server !== null) return !isDaexOwnClaudeMcpServer(server, mcpServer);
  if (permissionMode === "default") return !CLAUDE_NO_APPROVAL_TOOLS.has(normalized);
  if (permissionMode === "acceptEdits") {
    return !CLAUDE_NO_APPROVAL_TOOLS.has(normalized) && !CLAUDE_FILE_EDIT_TOOLS.has(normalized);
  }
  // Auto: the older substring rule, unchanged.
  return normalized.includes("bash") || normalized.includes("write") || normalized.includes("edit")
    || normalized.includes("agent") || claudeShellDialect(toolName) !== null;
}

/**
 * Whether DAEX must make the CLI ask before this call: Manual or Accept edits,
 * a tool the rule above asks for, and one the CLI would otherwise run without
 * consulting the host.
 *
 * The CLI only calls `canUseTool` when its own check wants to ask. It routes
 * the shells, file edits and MCP tools through that check (and the user's
 * allow rules) itself, but it runs most other built-ins outright: measured on
 * CLI 2.1.332, `Agent`, `CronCreate`, `ScheduleWakeup`, `PushNotification`,
 * `RemoteTrigger`, `SendMessage` and `EnterWorktree` never reached
 * `canUseTool` in `default` mode. A PreToolUse hook answering "ask" is what
 * routes them there. Those three families are left to the CLI, so a read-only
 * `ls` or a write inside the lane is not turned into a card.
 */
export function claudeToolNeedsHostAsk(
  toolName: string,
  permissionMode: string,
  mcpServer?: ClaudeMcpServerInfo,
): boolean {
  if (permissionMode !== "default" && permissionMode !== "acceptEdits") return false;
  if (claudeShellDialect(toolName) !== null) return false;
  if (CLAUDE_FILE_EDIT_TOOLS.has(normalizeToolNameForApproval(toolName))) return false;
  if (claudeMcpServerOfTool(toolName, mcpServer) !== null) return false;
  return claudeToolNeedsApproval(toolName, {}, permissionMode, mcpServer);
}

/**
 * Whether one of the user's Claude `permissions.allow` rules covers every call
 * of this tool: the bare name, or `Name(*)`. A hook's "ask" outranks the
 * user's allow rules in the CLI, so DAEX checks them itself before asking. A
 * rule scoped to some inputs (`Agent(Explore)`), or with an empty specifier
 * (`CronCreate()`), does not count: the card still shows, which is the safe
 * side.
 */
export function claudeAllowRulesCoverTool(rules: readonly unknown[], toolName: string): boolean {
  const wanted = normalizeToolNameForApproval(toolName);
  return rules.some((rule) => {
    if (typeof rule !== "string") return false;
    const match = /^\s*([^()\s]+)\s*(?:\(\s*\*\s*\))?\s*$/.exec(rule);
    return match !== null && normalizeToolNameForApproval(match[1]!) === wanted;
  });
}

/** How long the hook waits for the settings files before it asks anyway. */
export const CLAUDE_ALLOW_RULES_READ_TIMEOUT_MS = 2_000;

/**
 * The `permissions.allow` rules of the setting layers the chat loads (its
 * `settingSources`): `user` is the Claude config dir's `settings.json`,
 * `project` and `local` the working folder's `.claude/settings.json` and
 * `.claude/settings.local.json` (the CLI reads no ancestor folder's, measured
 * on 2.1.332). A layer the chat does not load is not read, so its rules cannot
 * skip a card. A missing or malformed file adds nothing.
 *
 * Asynchronous and bounded: a stalled drive must not hold the brain, and a
 * read that has not answered in time counts as no rules, which shows the card.
 */
export async function readClaudeAllowRules(args: {
  configDir?: string | null;
  cwd: string;
  settingSources: readonly string[];
}): Promise<string[]> {
  const configDir = args.configDir?.trim() || path.join(os.homedir(), ".claude");
  const layerFiles: Record<string, string> = {
    user: path.join(configDir, "settings.json"),
    project: path.join(args.cwd, ".claude", "settings.json"),
    local: path.join(args.cwd, ".claude", "settings.local.json"),
  };
  const files = args.settingSources.map((source) => layerFiles[source]).filter((file): file is string => Boolean(file));
  const readRules = async (file: string): Promise<string[]> => {
    try {
      const parsed = JSON.parse(await fs.promises.readFile(file, "utf8")) as { permissions?: { allow?: unknown } } | null;
      const allow = parsed?.permissions?.allow;
      return Array.isArray(allow) ? allow.filter((rule): rule is string => typeof rule === "string") : [];
    } catch {
      // Missing or malformed: Claude itself would load no rules from it.
      return [];
    }
  };
  let timer: ReturnType<typeof setTimeout> | undefined;
  const timedOut = new Promise<null>((resolve) => {
    timer = setTimeout(() => resolve(null), CLAUDE_ALLOW_RULES_READ_TIMEOUT_MS);
  });
  try {
    const layers = await Promise.race([Promise.all(files.map(readRules)), timedOut]);
    return layers ? layers.flat() : [];
  } finally {
    clearTimeout(timer);
  }
}
