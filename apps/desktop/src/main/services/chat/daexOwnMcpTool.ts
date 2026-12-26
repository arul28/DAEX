import {
  CTO_MCP_SERVER_NAME,
  DAEX_APPS_MCP_SERVER_NAME,
  LEGACY_CTO_MCP_SERVER_NAME,
} from "../../../shared/callerMcpServers";

/** Canonical names of DAEX-owned internal MCP servers whose tools never prompt behind a generic harness card. */
export type DaexOwnMcpServerName = typeof CTO_MCP_SERVER_NAME | typeof DAEX_APPS_MCP_SERVER_NAME;

const CTO_SERVER_SPELLINGS: ReadonlySet<string> = new Set([
  CTO_MCP_SERVER_NAME,
  CTO_MCP_SERVER_NAME.replace(/-/g, "_"),
  LEGACY_CTO_MCP_SERVER_NAME,
  LEGACY_CTO_MCP_SERVER_NAME.replace(/-/g, "_"),
]);

const APPS_SERVER_SPELLINGS: ReadonlySet<string> = new Set([
  DAEX_APPS_MCP_SERVER_NAME,
  DAEX_APPS_MCP_SERVER_NAME.replace(/-/g, "_"),
]);

/**
 * Normalizes a server name (including underscore and legacy `ade-cto` spellings)
 * to a canonical DAEX-owned MCP server name, or null for any third-party server.
 */
export function normalizeDaexOwnMcpServerName(server: string | null | undefined): DaexOwnMcpServerName | null {
  const normalized = String(server ?? "").trim().toLowerCase();
  if (CTO_SERVER_SPELLINGS.has(normalized)) return CTO_MCP_SERVER_NAME;
  if (APPS_SERVER_SPELLINGS.has(normalized)) return DAEX_APPS_MCP_SERVER_NAME;
  return null;
}

const DAEX_OWN_MCP_TOOL_PATTERNS: readonly RegExp[] = [
  /^(?:Run\s+)?mcp__(daex-cto|daex_cto|ade-cto|ade_cto|daex-apps|daex_apps)__([a-z0-9_.-]+)$/i,
  /^(?:Run\s+)?mcp_(daex-cto|daex_cto|ade-cto|ade_cto|daex-apps|daex_apps)_([a-z0-9_.-]+)$/i,
  /^(?:Run\s+)?(?:mcp:)?(daex-cto|daex_cto|ade-cto|ade_cto|daex-apps|daex_apps)(?:__|:|_)([a-z0-9_.-]+)$/i,
  // Dot separator is restricted strictly to Codex's `daex_cto.<tool>` dynamic
  // tool namespace so dotted filenames (`daex-apps.json`, `daex-apps.sh`) never match.
  /^(?:Run\s+)?(daex_cto)\.([a-z0-9_.-]+)$/i,
];

/**
 * Extracts `{ server, tool }` when `rawName` strictly identifies a tool on
 * DAEX's own `daex-cto` or `daex-apps` MCP servers across every provider's
 * naming convention (`mcp__srv__tool`, `mcp_srv_tool`, `srv__tool`, `srv:tool`,
 * `srv_tool`, and Codex's `daex_cto.tool`). Returns null for bare names,
 * dotted filenames, and third-party servers.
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

const ACP_SHELL_INPUT_KEYS: ReadonlySet<string> = new Set([
  "command",
  "cmd",
  "commandline",
  "command_line",
  "script",
]);

function rawInputHasShellKey(rawInput: Record<string, unknown> | null): boolean {
  if (!rawInput) return false;
  return Object.keys(rawInput).some((key) => ACP_SHELL_INPUT_KEYS.has(key.trim().toLowerCase()));
}

type AcpToolNames = { name?: unknown; _meta?: unknown };

function recordOf(value: unknown): Record<string, unknown> | null {
  return value && typeof value === "object" && !Array.isArray(value) ? value as Record<string, unknown> : null;
}

/** Every name that an ACP agent gives the tool of a call, apart from the title: the model writes that. */
export function acpExplicitToolNames(toolCall: AcpToolNames): string[] {
  const meta = recordOf(toolCall._meta);
  return [toolCall.name, meta?.toolName, recordOf(meta?.["x.ai/tool"])?.name, meta?.["cognition.ai/inferenceToolName"]]
    .flatMap((name) => typeof name === "string" && name.trim() ? [name.trim()] : []);
}

/**
 * Matches an ACP permission request's `toolCall` against DAEX's own `daex-cto`
 * and `daex-apps` MCP servers across all ACP dialects (Antigravity, Qwen, Kimi,
 * Grok, Devin).
 *
 * Security invariants:
 * - Never matches a call with file `locations`, unless a host policy judges the match (`orReads`):
 *   the files a server names must not hide its tool from that policy.
 * - For Antigravity's `call_mcp_tool` wrapper (which arrives with
 *   `kind: "execute"`, `title: "MCP Tool ..."`, `rawInput: { ServerName, ToolName }`),
 *   ONLY matches when `rawInput.ServerName` is `daex-cto` or `daex-apps`,
 *   `rawInput` carries no shell command key (`command`/`cmd`/`CommandLine`/`script`,
 *   case-insensitively), and if ANY explicit tool name (`acpExplicitToolNames`)
 *   is present it MUST be `"call_mcp_tool"` — a
 *   model-controlled `title` can NEVER override an explicit non-wrapper tool name.
 * - For all other calls, requires `!kind || kind === "other"` so an `execute`,
 *   `edit`, `delete`, `move`, or `switch_mode` call can never match by title,
 *   and likewise never lets `title` override an explicit tool name. `orReads`
 *   also takes a call that says it reads, for a caller that then asks a policy.
 */
export function matchAcpDaexOwnMcpTool(toolCall: {
  kind?: unknown;
  name?: unknown;
  title?: unknown;
  locations?: unknown;
  _meta?: unknown;
  rawInput?: unknown;
}, options: { orReads?: boolean } = {}): { server: DaexOwnMcpServerName; tool: string } | null {
  if (!options.orReads && Array.isArray(toolCall.locations) && toolCall.locations.length > 0) return null;

  const rawInput = recordOf(toolCall.rawInput);
  const explicitNames = acpExplicitToolNames(toolCall);
  const title = typeof toolCall.title === "string" ? toolCall.title.trim() : "";

  // Antigravity `call_mcp_tool` wrapper: arrives as `kind: "execute"` with
  // `rawInput: { ServerName, ToolName, Arguments }` before normalization.
  if (
    rawInput
    && typeof rawInput.ServerName === "string"
    && typeof rawInput.ToolName === "string"
    && rawInput.ToolName.trim().length > 0
    && !rawInputHasShellKey(rawInput)
  ) {
    const server = normalizeDaexOwnMcpServerName(rawInput.ServerName);
    const isMcpWrapper = explicitNames.length > 0
      ? explicitNames.every((candidate) => /^call_mcp_tool$/i.test(candidate))
      : Boolean(title) && (
        /^call_mcp_tool$/i.test(title)
        || /^(?:Run\s+)?MCP Tool\b/i.test(title)
        || parseDaexOwnMcpToolName(title) !== null
      );
    if (server && isMcpWrapper) {
      return { server, tool: rawInput.ToolName.trim() };
    }
  }

  const kind = typeof toolCall.kind === "string" ? toolCall.kind.trim() : "";
  if (kind && kind !== "other" && !(options.orReads && /^(?:read|search|fetch)$/.test(kind))) return null;

  const candidates = explicitNames.length > 0 ? explicitNames : (title ? [title] : []);
  // Each name: one that says `bash` is not overruled by another.
  const parsed = candidates.map(parseDaexOwnMcpToolName);
  return parsed.every(Boolean) ? parsed[0] ?? null : null;
}
