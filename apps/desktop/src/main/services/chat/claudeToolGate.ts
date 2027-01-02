import fs from "node:fs";
import os from "node:os";
import path from "node:path";

import { resolvePathWithinRoot } from "../shared/utils";
import { shellCommandIsReadOnly, type ReadOnlyShellOptions } from "./readOnlyShellCommand";
import type { ReadOnlyShellDialect } from "./shellWords";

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
  // Read or report only, and all on `CLAUDE_NO_APPROVAL_TOOLS` too: code
  // intelligence, MCP resources, a background MCP task's status, the agent,
  // job and notification lists, and a run's own findings or final answer.
  // `ScheduleWakeup` and `CronCreate` / `CronDelete` stay out: they schedule work.
  "lsp",
  "listmcpresourcestool",
  "readmcpresourcetool",
  "readmcpresourcedirtool",
  "mcptaskcheck",
  "listagents",
  "cronlist",
  "readnotifications",
  "structuredoutput",
  "reportfindings",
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
 * `folder` is where Claude's shell is now, which an earlier `cd` can have
 * moved; null, when that is not known, refuses every command.
 */
export function claudeToolCallAllowedInSideChat(toolName: string, input: Record<string, unknown> | undefined, folder: ReadOnlyShellOptions | null): boolean {
  const shell = claudeShellDialect(toolName);
  // A side chat has no Work row of its own to report on, so not even that.
  if (shell) return folder !== null && shellCommandIsReadOnly(input?.command, shell, { ...folder, refuseOwnStatus: true });
  return claudeToolAllowedInSideChat(toolName);
}

/** What a Verify reviewer's Claude may call, besides a shell command that only reads the repository. */
const CLAUDE_VERIFY_ALLOWED_TOOLS: ReadonlySet<string> = new Set([
  "read", "glob", "grep", "notebookread", "toolsearch", "todowrite", "tasklist", "taskget", "taskcreate", "taskupdate", "bashoutput",
]);

/**
 * Whether one Claude tool CALL may run in a Verify reviewer. It reads a pull request that a stranger
 * may have written, and what it says is posted on GitHub. So it gets less than a side chat: no web,
 * no skills, no `gh` or DAEX command, and no file outside the checkout it reviews.
 */
export function claudeToolCallAllowedInVerify(toolName: string, input: Record<string, unknown> | undefined, folder: ReadOnlyShellOptions | null): boolean {
  const shell = claudeShellDialect(toolName);
  if (shell) return folder !== null && shellCommandIsReadOnly(input?.command, shell, { ...folder, refuseOwnStatus: "checkout-only" });
  const tool = normalizeToolNameForApproval(toolName);
  if (!CLAUDE_VERIFY_ALLOWED_TOOLS.has(tool)) return false;
  const places = claudeToolInputPaths(input ?? {});
  if (tool === "glob" && typeof input?.pattern === "string") {
    if (/^[~/\\]|^[a-z]:|(^|[\\/{,])\.\.([\\/},]|$)/i.test(input.pattern.trim())) return false;
  }
  if (!places.length) return true;
  const root = folder?.root ?? folder?.cwd;
  if (!folder || !root) return false;
  return places.every((place) => {
    if (place.startsWith("~")) return false;
    try {
      resolvePathWithinRoot(root, path.resolve(folder.cwd, place), { allowMissing: true });
      return true;
    } catch {
      return false;
    }
  });
}

/**
 * Whether one Claude tool CALL may run in plan mode: a tool on the plan
 * allowlist, or a `Bash` / `PowerShell` command that only reads. Without the
 * shell case a plan-mode chat could not even read the Linear issue it was
 * started on (`ade linear issue ADE-296 --text`), or run `git log`.
 */
export function claudeToolCallAllowedInPlanMode(toolName: string, input: Record<string, unknown> | undefined, folder: ReadOnlyShellOptions | null): boolean {
  if (claudeToolAllowedInPlanMode(toolName)) return true;
  const shell = claudeShellDialect(toolName);
  return shell !== null && folder !== null && shellCommandIsReadOnly(input?.command, shell, folder);
}

/** What a call refused by the plan-mode fence is told. */
export const CLAUDE_PLAN_MODE_REFUSAL = "Plan mode is inspect-only. Present the plan and exit plan mode before making changes.";
/** What a pinned identity's `EnterPlanMode` is told. */
export const CLAUDE_PINNED_PLAN_MODE_REFUSAL = "This session is pinned to full access and cannot enter plan mode. Continue directly using your operator tools.";
const CLAUDE_PLAN_CARD_SKEW_REFUSAL = "This chat is in plan mode, but Claude Code has not switched to it yet, so the user would not see this card. Write the plan or question as your reply and end your turn.";
const CLAUDE_PLAN_SUBAGENT_MODE_REFUSAL = "Plan mode is inspect-only, so a subagent cannot be started with a mode that makes changes. Start it again without `mode`.";
const CLAUDE_PLAN_SUBAGENT_ISOLATION_REFUSAL = "Plan mode is inspect-only, so a subagent cannot get its own worktree or remote machine, where plan mode would not hold it. Start it again without `isolation`.";
/** The `mode` a subagent may name in plan mode. Any other lets it change something without asking. */
const CLAUDE_PLAN_SUBAGENT_MODES: ReadonlySet<string> = new Set(["plan", "default"]);

/** One hooked Claude call, as the plan-mode fence judges it. */
export type ClaudePlanFenceCall = {
  hook: "PreToolUse" | "PreSkillShellCommand";
  toolName: string;
  input: Record<string, unknown> | undefined;
  /** The mode the CLI says it is in (`permission_mode`). It can lag the session, or lead it. */
  cliMode: string | undefined;
  /** The call is a subagent's (`agent_id`). */
  fromSubagent: boolean;
  sessionInPlanMode: boolean;
  /** A pinned identity (CTO, scout), which never enters plan mode. */
  pinnedIdentity: boolean;
  folder: ReadOnlyShellOptions;
};

/**
 * The plan-mode fence for Claude's `PreToolUse` and `PreSkillShellCommand`
 * hooks: whether the call is made in plan mode, and why it is refused (null
 * lets it go on to the CLI's own checks).
 *
 * `canUseTool` has the same fence, but the CLI never calls it for a tool one
 * of the user's allow rules covers. Measured on CLI 2.1.354: in plan mode
 * `Bash(touch:*)` in a settings file ran `touch` with no callback. A hook sees
 * every call, so the rules are not read here and cannot open anything.
 *
 * File edits go on only for the main agent while the CLI itself is in plan
 * mode. The CLI then writes its own plan file and hands any other edit to
 * `canUseTool`, whatever the allow rules say and with bypass underneath
 * (measured on 2.1.354), and that refuses it. In any other CLI mode the edit
 * could simply run, so it is refused here.
 */
export function claudePlanModeFence(call: ClaudePlanFenceCall): { inPlanMode: boolean; refusal: string | null } {
  const tool = normalizeToolNameForApproval(call.toolName);
  // Under bypass the CLI enters plan mode without asking `canUseTool`.
  if (call.hook === "PreToolUse" && tool === "enterplanmode" && call.pinnedIdentity) {
    return { inPlanMode: false, refusal: CLAUDE_PINNED_PLAN_MODE_REFUSAL };
  }
  if (!call.sessionInPlanMode && call.cliMode !== "plan") return { inPlanMode: false, refusal: null };
  const verdict = (refusal: string | null) => ({ inPlanMode: true, refusal });
  if (call.hook === "PreToolUse") {
    if (CLAUDE_FILE_EDIT_TOOLS.has(tool)) {
      // The plan file is Markdown, never a notebook.
      const mayBePlanFile = tool !== "notebookedit" && call.cliMode === "plan" && !call.fromSubagent;
      return verdict(mayBePlanFile ? null : CLAUDE_PLAN_MODE_REFUSAL);
    }
    // Still in bypass, the CLI would approve the plan or the question itself.
    if ((tool === "exitplanmode" || tool === "askuserquestion") && call.sessionInPlanMode && call.cliMode === "bypassPermissions") {
      return verdict(CLAUDE_PLAN_CARD_SKEW_REFUSAL);
    }
    if (tool === "agent" || tool === "task") {
      const mode = call.input?.mode;
      if (mode != null && !CLAUDE_PLAN_SUBAGENT_MODES.has(String(mode))) return verdict(CLAUDE_PLAN_SUBAGENT_MODE_REFUSAL);
      const isolation = call.input?.isolation;
      if (isolation != null && String(isolation).trim()) return verdict(CLAUDE_PLAN_SUBAGENT_ISOLATION_REFUSAL);
    }
  }
  return verdict(claudeToolCallAllowedInPlanMode(call.toolName, call.input, call.folder) ? null : CLAUDE_PLAN_MODE_REFUSAL);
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
 * Built from the tools the pinned CLI exposes (CLI 2.1.354, Agent SDK
 * 0.3.354: the `init` message's tool list plus `sdk-tools.d.ts`; both the
 * same in 2.1.358, checked signed out). Each entry only reads, or only
 * changes Claude's own in-session state. Exact names only, never substrings,
 * and an MCP tool keeps its `mcp_<server>_` prefix when normalized, so none
 * can match one. Re-check it when the SDK pin moves.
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
