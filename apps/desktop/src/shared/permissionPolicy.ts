import path from "node:path";

// `PermissionPolicyPlatform` is the flavor `"posix" | "win32"`, never
// `"darwin"`, so a `sandboxRoot` comparison does not fold case on macOS.
// `foldsCase` in `pathCase.ts` states why that is the safe direction
// for a check that grants.
import { pathIsWithinRoot } from "./pathContainment";
import type { AgentChatPermissionPolicy } from "./types/chat";
import {
  CTO_MCP_SERVER_NAME,
  DAEX_APPS_MCP_SERVER_NAME,
  LEGACY_CTO_MCP_SERVER_NAME,
} from "./callerMcpServers";

/**
 * The structured tool-permission policy an embedder supplies at create time.
 *
 * Everything here is pure. The engine evaluates the policy inside the provider
 * adapters (Claude's `canUseTool`, Codex's three approval handlers), and the
 * SDK documents the same rules, so the rules live in one module both sides can
 * read rather than in a provider branch.
 *
 * Two vocabularies meet here. The policy names tools in a provider-neutral form
 * (`mcp:<server>:<tool>`), because an embedder writes its policy once and runs
 * it on whichever provider the user picked. Claude spells the same tool
 * `mcp__<server>__<tool>`. `parseMcpToolName` is the only place either spelling
 * is taken apart; `neutralToolNameToClaude` and `claudeToolNameToNeutral` are
 * the only two that put one back together.
 *
 * Matching a built-in tool name is a different case, and deliberately weaker:
 * built-in names are provider-specific, so a pattern like `Bash` matches
 * Claude's `Bash` and matches nothing on a provider that has no such tool. The
 * match is case-insensitive with an optional trailing `*` for a prefix, and
 * nothing more. It never inspects the tool's arguments, and it never infers
 * risk from a substring — that inference is the bug this module exists to
 * replace (a read-only `list_agents` prompted because its name contains
 * "agent", while a destructive `delete_project` did not).
 */

export type PermissionPolicyDecision = "allow" | "deny" | "ask";

/** Which path flavor `sandboxRoot` containment uses. Injected so tests can assert both. */
export type PermissionPolicyPlatform = "posix" | "win32";

export type EvaluatePermissionPolicyInput = {
  /** The tool name exactly as the provider reports it. */
  toolName: string;
  /** The provider that raised the request. Selects the tool-name dialect. */
  provider: string;
  /** Working directory of a command, when the request is a command execution. */
  cwd?: string | null;
  /** Paths a file write or command would touch. */
  paths?: readonly (string | null | undefined)[];
  /** Defaults to the host platform. */
  platform?: PermissionPolicyPlatform;
  /**
   * Optional canonical containment check (e.g. `resolvePathWithinRoot` in the
   * main process) so symlinks pointing outside `sandboxRoot` cannot satisfy
   * lexical path containment.
   */
  isPathWithinRoot?: (root: string, candidate: string, base: string | null) => boolean;
};

const MAX_POLICY_ENTRIES = 256;

function defaultPlatform(): PermissionPolicyPlatform {
  return process.platform === "win32" ? "win32" : "posix";
}

function pathApi(platform: PermissionPolicyPlatform): typeof path.posix {
  return platform === "win32" ? path.win32 : path.posix;
}

function normalizeStringList(value: unknown): string[] | null {
  if (value === undefined || value === null) return null;
  if (!Array.isArray(value)) return null;
  const out: string[] = [];
  for (const entry of value) {
    if (typeof entry !== "string") continue;
    const trimmed = entry.trim();
    if (trimmed.length === 0) continue;
    if (out.includes(trimmed)) continue;
    out.push(trimmed);
    if (out.length >= MAX_POLICY_ENTRIES) break;
  }
  return out.length > 0 ? out : null;
}

/**
 * Accepts an untrusted value off the wire and returns a policy or null.
 *
 * Returns null rather than throwing so a create path can treat "no policy" and
 * "an unusable policy" the same way: both mean the legacy behavior. A caller
 * that wants a hard refusal checks the input itself before calling this.
 *
 * `fallback` is required, and a `sandboxRoot` that is not absolute is dropped
 * rather than silently reinterpreted against some current directory — a
 * containment root resolved from a relative path is a containment root nobody
 * chose.
 */
export function normalizePermissionPolicy(
  value: unknown,
  options: { platform?: PermissionPolicyPlatform } = {},
): AgentChatPermissionPolicy | null {
  if (!value || typeof value !== "object" || Array.isArray(value)) return null;
  const record = value as Record<string, unknown>;
  const fallback = record.fallback;
  if (fallback !== "ask" && fallback !== "deny") return null;

  const allowedTools = normalizeStringList(record.allowedTools);
  const deniedTools = normalizeStringList(record.deniedTools);
  const autoApproveMcpServers = normalizeStringList(record.autoApproveMcpServers);

  const platform = options.platform ?? defaultPlatform();
  const api = pathApi(platform);
  let sandboxRoot: string | null = null;
  if (typeof record.sandboxRoot === "string") {
    const trimmed = record.sandboxRoot.trim();
    if (trimmed.length > 0 && !trimmed.startsWith("~") && api.isAbsolute(trimmed)) {
      sandboxRoot = api.normalize(trimmed);
    }
  }

  return {
    ...(allowedTools ? { allowedTools } : {}),
    ...(deniedTools ? { deniedTools } : {}),
    ...(autoApproveMcpServers ? { autoApproveMcpServers } : {}),
    ...(sandboxRoot ? { sandboxRoot } : {}),
    fallback,
  };
}

const CTO_UNDERSCORE_PREFIX = CTO_MCP_SERVER_NAME.replace(/-/g, "_");
const DAEX_APPS_UNDERSCORE_PREFIX = DAEX_APPS_MCP_SERVER_NAME.replace(/-/g, "_");
const LEGACY_CTO_UNDERSCORE_PREFIX = LEGACY_CTO_MCP_SERVER_NAME.replace(/-/g, "_");

const DAEX_FOLDED_SERVER_CANONICAL: ReadonlyMap<string, string> = new Map([
  [CTO_UNDERSCORE_PREFIX, CTO_MCP_SERVER_NAME],
  [DAEX_APPS_UNDERSCORE_PREFIX, DAEX_APPS_MCP_SERVER_NAME],
  [LEGACY_CTO_UNDERSCORE_PREFIX, LEGACY_CTO_MCP_SERVER_NAME],
]);

/**
 * Normalize underscore-folded DAEX-owned server spellings (`daex_cto` →
 * `daex-cto`, `daex_apps` → `daex-apps`, `ade_cto` → `ade-cto`) consistently
 * across every parser branch so deny rules and allow rules always compare the
 * same server name, while preserving legacy `ade-cto`'s directional allow
 * semantics separately from `daex-cto`.
 */
function canonicalDaexMcpServerName(server: string): string {
  const trimmed = server.trim();
  return DAEX_FOLDED_SERVER_CANONICAL.get(trimmed.toLowerCase()) ?? trimmed;
}

const DAEX_MCP_SERVER_PREFIXES: ReadonlyArray<{ prefix: string; server: string }> = [
  { prefix: CTO_MCP_SERVER_NAME, server: CTO_MCP_SERVER_NAME },
  { prefix: CTO_UNDERSCORE_PREFIX, server: CTO_MCP_SERVER_NAME },
  { prefix: DAEX_APPS_MCP_SERVER_NAME, server: DAEX_APPS_MCP_SERVER_NAME },
  { prefix: DAEX_APPS_UNDERSCORE_PREFIX, server: DAEX_APPS_MCP_SERVER_NAME },
  { prefix: LEGACY_CTO_MCP_SERVER_NAME, server: LEGACY_CTO_MCP_SERVER_NAME },
  { prefix: LEGACY_CTO_UNDERSCORE_PREFIX, server: LEGACY_CTO_MCP_SERVER_NAME },
];

function parseDaexServerPrefixedMcpName(
  body: string,
): { server: string; tool: string } | null {
  const lower = body.toLowerCase();
  for (const { prefix, server } of DAEX_MCP_SERVER_PREFIXES) {
    if (!lower.startsWith(prefix)) continue;
    const after = body.slice(prefix.length);
    if (after.startsWith("__") && after.length > 2) {
      return { server, tool: after.slice(2) };
    }
    if (after.startsWith(":") && after.length > 1) {
      return { server, tool: after.slice(1) };
    }
    if (after.startsWith(".") && after.length > 1 && prefix === CTO_UNDERSCORE_PREFIX) {
      return { server, tool: after.slice(1) };
    }
    if (after.startsWith("_") && after.length > 1) {
      return { server, tool: after.slice(1) };
    }
  }
  return null;
}

/**
 * The one parser for a namespaced MCP tool name across provider dialects.
 *
 * Accepts:
 * - `mcp:<server>:<tool>` (neutral policy spelling)
 * - `mcp__<server>__<tool>` (Claude / Pi spelling)
 * - `mcp_<server>_<tool>` (Antigravity / Droid single-underscore spelling)
 * - `<daex-server>__<tool>`, `<daex-server>:<tool>`, `<daex-server>_<tool>`
 *   for DAEX-owned servers (`daex-cto`, `daex-apps`, legacy `ade-cto`, plus
 *   `_`-folded variants), and Codex's `daex_cto.<tool>` namespace
 *
 * Returns null for anything else — a built-in name such as `Bash` or
 * `read_file`, a prefix with no separator, or an empty half.
 *
 * The rule that matters is stated here and only here: the server is the segment
 * up to the FIRST separator after the prefix, and everything after it is the
 * tool. A tool name may itself contain `__` or `_` while a server name may not
 * (except known DAEX-owned server prefixes matched first), so splitting on the
 * last separator, or on all of them, renames the tool.
 */
export function parseMcpToolName(name: string): { server: string; tool: string } | null {
  const trimmed = name.trim();
  const lower = trimmed.toLowerCase();
  if (lower.startsWith("mcp__") || lower.startsWith("mcp:")) {
    const form = lower.startsWith("mcp__")
      ? { prefix: "mcp__".length, separator: "__" }
      : { prefix: "mcp:".length, separator: ":" };
    const rest = trimmed.slice(form.prefix);
    const at = rest.indexOf(form.separator);
    if (at <= 0) return null;
    const server = canonicalDaexMcpServerName(rest.slice(0, at));
    const tool = rest.slice(at + form.separator.length);
    if (server.length === 0 || tool.length === 0) return null;
    return { server, tool };
  }
  if (lower.startsWith("mcp_")) {
    const rest = trimmed.slice("mcp_".length);
    const daexPrefixed = parseDaexServerPrefixedMcpName(rest);
    if (daexPrefixed) return daexPrefixed;
    const at = rest.indexOf("_");
    if (at <= 0) return null;
    const server = canonicalDaexMcpServerName(rest.slice(0, at));
    const tool = rest.slice(at + 1);
    if (server.length === 0 || tool.length === 0) return null;
    return { server, tool };
  }
  return parseDaexServerPrefixedMcpName(trimmed);
}

/**
 * `mcp:<server>:<tool>` → `mcp__<server>__<tool>`.
 *
 * A name that is not in an MCP form comes back untouched, so a built-in name
 * such as `Bash` passes straight through. So does a name already in Claude's
 * spelling, which round-trips to itself.
 */
export function neutralToolNameToClaude(name: string): string {
  const trimmed = name.trim();
  const parsed = parseMcpToolName(trimmed);
  if (parsed) return `mcp__${parsed.server}__${parsed.tool}`;
  return trimmed;
}

/**
 * `mcp__<server>__<tool>` → `mcp:<server>:<tool>`.
 *
 * The inverse, with the same pass-through rule.
 */
export function claudeToolNameToNeutral(name: string): string {
  const trimmed = name.trim();
  if (!trimmed.toLowerCase().startsWith("mcp__")) return trimmed;
  const parsed = parseMcpToolName(trimmed);
  return parsed ? `mcp:${parsed.server}:${parsed.tool}` : trimmed;
}

/**
 * Renamed MCP servers, old name → new name. DAEX's CTO tool server was named
 * `ade-cto` before the DAEX rename and is `daex-cto` now. `ade-cto` is
 * deprecated: write `daex-cto`.
 *
 * The two directions differ on purpose. A deny rule matches both names, so it
 * never silently stops matching. An allow rule (`allowedTools`,
 * `autoApproveMcpServers`) maps old → new only: a rule written for `ade-cto`
 * still covers `daex-cto`, but a rule for `daex-cto` does not cover some other
 * server that calls itself `ade-cto`.
 */
const MCP_SERVER_RENAMES: ReadonlyMap<string, string> = new Map([
  [LEGACY_CTO_MCP_SERVER_NAME, CTO_MCP_SERVER_NAME],
]);

/**
 * `server` and every other name of the same server, `server` first: what a
 * DENY rule for `server` matches.
 */
export function mcpServerNameAliases(server: string): string[] {
  const canonical = canonicalDaexMcpServerName(server);
  const folded = canonical.toLowerCase();
  const names = [canonical];
  const renamed = MCP_SERVER_RENAMES.get(folded);
  if (renamed) names.push(renamed);
  for (const [oldName, newName] of MCP_SERVER_RENAMES) {
    if (newName === folded) names.push(oldName);
  }
  return names;
}

/**
 * `server` and, for an old name, its new name, `server` first: what an ALLOW
 * rule for `server` covers.
 */
function mcpServerAllowAliases(server: string): string[] {
  const canonical = canonicalDaexMcpServerName(server);
  const renamed = MCP_SERVER_RENAMES.get(canonical.toLowerCase());
  return renamed ? [canonical, renamed] : [canonical];
}

/** Whether an allow rule for `ruleServer` covers MCP server `server`. */
function allowRuleCoversServer(ruleServer: string, server: string): boolean {
  const wanted = canonicalDaexMcpServerName(server).toLowerCase();
  return mcpServerAllowAliases(ruleServer).some((name) => name.toLowerCase() === wanted);
}

/**
 * Claude-list entries (`mcp__<server>` or `mcp__<server>__<tool>`) plus the
 * same entry under each other name `aliasesFor` gives its server
 * (`mcpServerNameAliases` for a deny list, `mcpServerAllowAliases` for an
 * allow list).
 */
function withClaudeServerAliases(
  entries: readonly string[],
  aliasesFor: (server: string) => string[],
): string[] {
  const out = [...entries];
  for (const entry of entries) {
    if (!entry.toLowerCase().startsWith("mcp__")) continue;
    const parsed = parseMcpToolName(entry);
    const server = parsed?.server ?? canonicalDaexMcpServerName(entry.slice("mcp__".length));
    if (!server || server.includes("__")) continue;
    for (const alias of aliasesFor(server)) {
      const aliased = parsed ? `mcp__${alias}__${parsed.tool}` : `mcp__${alias}`;
      if (!out.includes(aliased)) out.push(aliased);
    }
  }
  return out;
}

/**
 * Case-insensitive equality, or a prefix match when the pattern ends in `*`.
 *
 * A bare `*` matches every name. The comparison is literal otherwise: no
 * substring containment, no regular expression, no normalization of separators.
 */
export function toolNameMatchesPattern(toolName: string, pattern: string): boolean {
  const name = toolName.trim().toLowerCase();
  const rule = pattern.trim().toLowerCase();
  if (rule.length === 0) return false;
  if (rule.endsWith("*")) return name.startsWith(rule.slice(0, -1));
  return name === rule;
}

/**
 * Canonical spellings of one tool name, so a pattern written in any MCP
 * dialect matches any provider wire spelling, and both again under each other
 * name `serverAliases` gives its server.
 */
function toolNameAliases(toolName: string, serverAliases: (server: string) => string[]): string[] {
  const trimmed = toolName.trim();
  const aliases = [trimmed];
  const parsed = parseMcpToolName(trimmed);
  if (parsed) {
    for (const server of serverAliases(parsed.server)) {
      for (const alias of [`mcp:${server}:${parsed.tool}`, `mcp__${server}__${parsed.tool}`]) {
        if (!aliases.includes(alias)) aliases.push(alias);
      }
    }
  }
  return aliases;
}

const sameNameOnly = (server: string): string[] => [server];

/**
 * Whether a deny (`mode: "deny"`) or allow (`mode: "allow"`) list names the
 * tool. A deny pattern matches the tool under every name of its server; an
 * allow pattern covers it only under the pattern's own server name or, for an
 * old name, the new one (`MCP_SERVER_RENAMES`).
 */
function matchesAnyPattern(
  toolName: string,
  patterns: readonly string[] | undefined,
  mode: "deny" | "allow",
): boolean {
  if (!patterns || patterns.length === 0) return false;
  const aliases = toolNameAliases(toolName, mode === "deny" ? mcpServerNameAliases : sameNameOnly);
  for (const pattern of patterns) {
    const patternAliases = toolNameAliases(pattern, mode === "deny" ? mcpServerNameAliases : mcpServerAllowAliases);
    for (const alias of aliases) {
      for (const patternAlias of patternAliases) {
        if (toolNameMatchesPattern(alias, patternAlias)) return true;
      }
    }
  }
  return false;
}

function serverOfToolName(toolName: string): string | null {
  return parseMcpToolName(toolName)?.server ?? null;
}

/**
 * The one decision function. Precedence, highest first:
 *
 * 1. `deniedTools` — an explicit refusal is never overridden.
 * 2. `allowedTools` and `autoApproveMcpServers`.
 * 3. `sandboxRoot` containment, and only when the request actually names a
 *    path or a working directory. A tool that touches no path cannot be judged
 *    by a directory, so it falls through instead of being allowed by accident.
 *    A relative path is judged against the request's own `cwd`, and falls
 *    through when there is none.
 * 4. `fallback`.
 */
export function evaluatePermissionPolicy(
  policy: AgentChatPermissionPolicy,
  input: EvaluatePermissionPolicyInput,
): PermissionPolicyDecision {
  const toolName = input.toolName.trim();
  if (matchesAnyPattern(toolName, policy.deniedTools, "deny")) return "deny";
  if (matchesAnyPattern(toolName, policy.allowedTools, "allow")) return "allow";

  const server = serverOfToolName(toolName);
  if (server && policy.autoApproveMcpServers?.length) {
    for (const entry of policy.autoApproveMcpServers) {
      if (allowRuleCoversServer(entry, server)) return "allow";
    }
  }

  const sandboxRoot = policy.sandboxRoot;
  if (sandboxRoot) {
    const platform = input.platform ?? defaultPlatform();
    const candidates: string[] = [];
    for (const candidate of input.paths ?? []) {
      if (typeof candidate === "string" && candidate.trim().length > 0) candidates.push(candidate.trim());
    }
    if (typeof input.cwd === "string" && input.cwd.trim().length > 0) candidates.push(input.cwd.trim());
    if (candidates.length > 0) {
      // The base for a relative candidate is the request's own `cwd`, which is
      // what the provider resolves it against. Without one a relative path is
      // not contained by anything this module can name.
      const base = typeof input.cwd === "string" && input.cwd.trim().length > 0 ? input.cwd.trim() : null;
      const checkWithinRoot = input.isPathWithinRoot
        ?? ((root: string, candidate: string, candidateBase: string | null) =>
          pathIsWithinRoot(root, candidate, platform, candidateBase));
      const allInside = candidates.every((candidate) => checkWithinRoot(sandboxRoot, candidate, base));
      if (allInside) return "allow";
    }
  }

  return policy.fallback === "deny" ? "deny" : "ask";
}

/**
 * The policy's verdict on one MCP tool call a provider asked to approve, when
 * the provider may not say which tool it is.
 *
 * Codex asks through an MCP elicitation, and the tool name is recovered from
 * the elicitation's text (see `codexMcpToolApproval`), so on some requests only
 * the server is known. With a tool name this is exactly
 * {@link evaluatePermissionPolicy} on `mcp:<server>:<tool>`. Without one, the
 * rule has to stay on the refusing side of every ambiguity:
 *
 * - a `deniedTools` entry that could name ANY tool of this server (a specific
 *   tool, the server wildcard, or a bare `*` / `mcp:*` prefix) means the call
 *   might be denied, so it is not auto-approved — it goes to `fallback`;
 * - an `allowedTools` entry naming one specific tool cannot vouch for a tool
 *   nobody named, so only whole-server allowances (`mcp:<server>:*`,
 *   `autoApproveMcpServers`) approve it.
 */
export function evaluateMcpToolApprovalPolicy(
  policy: AgentChatPermissionPolicy,
  server: string,
  tool: string | null,
): PermissionPolicyDecision {
  const trimmedServer = server.trim();
  const trimmedTool = tool?.trim() ?? "";
  if (trimmedTool.length > 0) {
    return evaluatePermissionPolicy(policy, {
      toolName: `mcp:${trimmedServer}:${trimmedTool}`,
      provider: "codex",
    });
  }
  const serverPrefixes = mcpServerNameAliases(trimmedServer).map((name) => `mcp:${name}:`.toLowerCase());
  const couldDeny = (policy.deniedTools ?? []).some((pattern) => {
    const trimmedPattern = pattern.trim();
    const parsedPattern = parseMcpToolName(trimmedPattern);
    const neutral = (parsedPattern ? `mcp:${parsedPattern.server}:${parsedPattern.tool}` : trimmedPattern).toLowerCase();
    return serverPrefixes.some((serverPrefix) => {
      if (neutral.startsWith(serverPrefix)) return true;
      // A wildcard shorter than the server prefix ("*", "mcp:*", "mcp:ver*")
      // covers every tool the prefix does.
      return neutral.endsWith("*") && serverPrefix.startsWith(neutral.slice(0, -1));
    });
  });
  if (couldDeny) return policy.fallback === "deny" ? "deny" : "ask";
  // `mcp:<server>:*` as the name: a whole-server allowance or
  // `autoApproveMcpServers` matches it, a single-tool allowance does not.
  return evaluatePermissionPolicy(policy, {
    toolName: `mcp:${trimmedServer}:*`,
    provider: "codex",
  });
}

/**
 * Translates the policy into the two tool lists the Claude Agent SDK accepts.
 *
 * Claude's lists take exact tool names, plus `mcp__<server>` for a whole
 * server. They have no wildcard for a built-in name, so a pattern such as
 * `Edit*` is deliberately left OUT of both lists: `canUseTool` evaluates the
 * full policy on every call it sees, and a tool that reaches it is decided
 * correctly there. Emitting a truncated `Edit` instead would allow or deny one
 * exact tool the embedder never named.
 */
export function policyToClaudeToolLists(
  policy: AgentChatPermissionPolicy,
): { allowedTools: string[]; disallowedTools: string[] } {
  const allowedTools = translateForClaude(policy.allowedTools);
  for (const server of policy.autoApproveMcpServers ?? []) {
    const trimmed = server.trim();
    if (trimmed.length === 0) continue;
    const entry = `mcp__${trimmed}`;
    if (!allowedTools.includes(entry)) allowedTools.push(entry);
  }
  const disallowedTools = withClaudeServerAliases(translateForClaude(policy.deniedTools), mcpServerNameAliases);
  // Under `fallback: "deny"` the two lists are the primary enforcement. The
  // Agent SDK removes a disallowed tool from the model's catalog outright,
  // which holds whether or not the SDK calls back into `canUseTool`. On Agent
  // SDK 0.3.280 it does call back for MCP tools and mutating commands
  // (measured 2026-09-28; on 0.3.258 it did not), but not for a command Claude
  // Code classifies as read-only, and a setting layer can pre-approve a tool
  // before it asks. So a deny fallback is not left to the prompt path: every
  // mutating built-in the policy did not name is denied up front.
  //
  // Only an explicit `allowedTools` entry rescues one. `sandboxRoot` cannot:
  // containment is decided per call against a path, and a tool removed from the
  // catalog never makes a call to judge. Denying is the answer that is enforced
  // regardless of the hook, and a `sandboxRoot` that quietly did nothing would
  // be worse.
  if (policy.fallback === "deny") {
    for (const tool of CLAUDE_MUTATING_BUILTIN_TOOLS) {
      if (matchesAnyPattern(tool, policy.allowedTools, "allow")) continue;
      if (!disallowedTools.includes(tool)) disallowedTools.push(tool);
    }
  }
  return { allowedTools: withClaudeServerAliases(allowedTools, mcpServerAllowAliases), disallowedTools };
}

/**
 * Claude's own built-in tools that write, run commands, or spawn work.
 *
 * A literal, exhaustive list, matched by exact name. It is the denial set for
 * `fallback: "deny"`, so it is deliberately a fixed roster rather than a
 * pattern: a substring rule would deny a host tool whose name merely contains
 * "edit", which is the bug this whole module replaces.
 *
 * Claude's read-only built-ins (`CLAUDE_READ_ONLY_TOOLS` in the chat service)
 * are deliberately NOT here. A deny fallback removes the agent's ability to
 * change anything; it does not need to blind it.
 */
export const CLAUDE_MUTATING_BUILTIN_TOOLS = [
  "Bash",
  "Write",
  "Edit",
  "MultiEdit",
  "NotebookEdit",
  "Agent",
  "Task",
  "KillShell",
] as const;

/**
 * Servers a policy admits ONLY by naming one of their tools.
 *
 * This is a hole, not a feature, and it exists because the two enforcement
 * surfaces have different resolutions. `allowManagedMcpServersOnly` is
 * per-server: to let `mcp:srv:search` run at all, the whole of `srv` has to be
 * reachable. Per-tool refusal has to come from `canUseTool`. On Agent SDK
 * 0.3.280 that hook fires for an unlisted MCP tool and ADE's gate denies it
 * (measured 2026-09-28, permissionMode "default"; on 0.3.258 it did not fire),
 * but a Claude setting loaded through `settingSources` can pre-approve the
 * tool before the hook is asked. So under `fallback: "deny"` an entry naming
 * one tool of a server admits the others to a refusal that is per-call, not
 * guaranteed.
 *
 * A server also named by a whole-server form is not listed: allowing all of it
 * was the stated intent there, so nothing is unexpected.
 *
 * The capability report downgrades to "best-effort" when this is non-empty
 * rather than claiming a refusal that does not happen.
 */
export function policyToolLevelMcpServers(policy: AgentChatPermissionPolicy): string[] {
  const wholeServer = new Set<string>();
  const addWholeServer = (server: string | null | undefined): void => {
    if (!server?.trim()) return;
    for (const name of mcpServerAllowAliases(server)) wholeServer.add(name.toLowerCase());
  };
  for (const server of policy.autoApproveMcpServers ?? []) addWholeServer(server);
  for (const entry of policy.allowedTools ?? []) {
    if (mcpEntryNamesWholeServer(entry)) addWholeServer(serverOfToolName(entry));
  }
  const partial: string[] = [];
  for (const entry of policy.allowedTools ?? []) {
    if (mcpEntryNamesWholeServer(entry)) continue;
    const server = serverOfToolName(entry);
    if (!server) continue;
    const folded = server.toLowerCase();
    if (wholeServer.has(folded)) continue;
    if (partial.some((existing) => existing.toLowerCase() === folded)) continue;
    partial.push(server);
  }
  return partial;
}

/** `mcp:<server>:*` and `mcp__<server>__*` name a whole server; anything else names one tool. */
function mcpEntryNamesWholeServer(entry: string): boolean {
  return parseMcpToolName(entry)?.tool.trim() === "*";
}

/**
 * The MCP servers a policy names, in the order it names them.
 *
 * Reads `autoApproveMcpServers` plus every `mcp:<server>:<tool>` and
 * `mcp:<server>:*` entry in `allowedTools`, in either spelling. This is what
 * `allowManagedMcpServersOnly` is given, so a server absent from the result is
 * a server the session cannot reach at all.
 */
export function policyAllowedMcpServers(policy: AgentChatPermissionPolicy): string[] {
  const servers: string[] = [];
  // A server named by its old name is admitted under its new one too.
  const push = (name: string | null): void => {
    const trimmed = name?.trim();
    if (!trimmed) return;
    for (const alias of mcpServerAllowAliases(trimmed)) {
      if (servers.some((existing) => existing.toLowerCase() === alias.toLowerCase())) continue;
      servers.push(alias);
    }
  };
  for (const server of policy.autoApproveMcpServers ?? []) push(server);
  for (const entry of policy.allowedTools ?? []) push(serverOfToolName(entry));
  return servers;
}

/**
 * Whether the policy refuses every tool of MCP server `server`: the whole
 * server evaluates to `deny`, and no `allowedTools` or `autoApproveMcpServers`
 * entry names it. A policy that allows one of its tools does not refuse it;
 * the gate then decides each call. A provider adapter uses this to leave out a
 * server it would otherwise start.
 */
export function policyRefusesMcpServer(
  policy: AgentChatPermissionPolicy,
  server: string,
  provider: EvaluatePermissionPolicyInput["provider"],
): boolean {
  const name = server.trim().toLowerCase();
  if (evaluatePermissionPolicy(policy, { toolName: `mcp:${name}:*`, provider }) !== "deny") return false;
  return !policyAllowedMcpServers(policy).some((allowed) => allowed.toLowerCase() === name);
}

function translateForClaude(patterns: readonly string[] | undefined): string[] {
  const out: string[] = [];
  for (const pattern of patterns ?? []) {
    const trimmed = pattern.trim();
    if (trimmed.length === 0) continue;
    const claude = neutralToolNameToClaude(trimmed);
    if (!claude.endsWith("*")) {
      if (!out.includes(claude)) out.push(claude);
      continue;
    }
    // `mcp__server__*` is the only wildcard Claude can express, and it spells
    // it as the bare server name.
    if (claude.toLowerCase().startsWith("mcp__") && claude.endsWith("__*")) {
      const entry = claude.slice(0, -"__*".length);
      if (!out.includes(entry)) out.push(entry);
    }
  }
  return out;
}
