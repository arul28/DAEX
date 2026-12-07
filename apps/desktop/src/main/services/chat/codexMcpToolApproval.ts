function readRecord(value: unknown): Record<string, unknown> | null {
  return value && typeof value === "object" && !Array.isArray(value)
    ? value as Record<string, unknown>
    : null;
}

function readString(value: unknown): string | null {
  return typeof value === "string" && value.trim().length ? value.trim() : null;
}

/**
 * `Allow the <server> MCP server to run tool "<tool>"?` — Codex's wording
 * (0.156.1 through 0.167.0, measured live; the same template and the
 * `codex_approval_kind` key are still in the 0.172.0 binary).
 */
const CODEX_MCP_TOOL_APPROVAL_MESSAGE = /\brun tool "(.+)"\?\s*$/s;

/**
 * Recognize Codex's own MCP tool-call approval among its elicitations, and
 * name the tool it is about.
 *
 * Codex (0.156.1 through 0.167.0) asks before an MCP tool call by sending
 * `mcpServer/elicitation/request` with `_meta.codex_approval_kind:
 * "mcp_tool_call"` and an empty form schema (measured against a live
 * app-server). The payload carries `tool_title`, `tool_description`, and
 * `tool_params`, but not the tool's NAME — the title is display text a server
 * chooses freely, so it is never matched against a policy. The name is in the
 * message, `Allow the <server> MCP server to run tool "<name>"?`, and that is
 * where it is read from. A `tool_name` key is honored first in case a later
 * Codex adds one.
 *
 * Returns null for any other elicitation (a server's own form, a URL auth
 * prompt). `toolName` is null when the kind matched but the name could not be
 * read — an app connector's approval uses different wording — and the caller
 * then judges the request on its server alone.
 */
export function codexMcpToolApproval(params: unknown): { toolName: string | null } | null {
  const record = readRecord(params);
  const meta = readRecord(record?._meta) ?? readRecord(record?.meta);
  if (readString(meta?.codex_approval_kind) !== "mcp_tool_call") return null;
  const explicit = readString(meta?.tool_name);
  if (explicit) return { toolName: explicit };
  const message = typeof record?.message === "string" ? record.message : "";
  const quoted = CODEX_MCP_TOOL_APPROVAL_MESSAGE.exec(message)?.[1]?.trim();
  return { toolName: quoted && quoted.length ? quoted : null };
}
