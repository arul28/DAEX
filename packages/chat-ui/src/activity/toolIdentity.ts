/**
 * One tool name, four spellings.
 *
 * The same MCP tool reaches a host under different names depending on who
 * produced the string: Claude's transcript says `mcp__versic__search`, a
 * permission policy says `mcp:versic:search`, Codex and several ACP dialects
 * say `versic:search`, and a built-in is bare (`Bash`). A host that labels
 * tool chips or matches its own rules had to list every tool three times and
 * keep a private matcher in step with this package. This is that matcher.
 */

/** A tool name split into the server that owns it and the tool itself. */
export type ToolIdentity = {
  /** The MCP server, or null for a built-in or a name with no server part. */
  server: string | null;
  /** The tool name on that server, or the whole name when there is none. */
  tool: string;
};

/** Structured MCP identity attached directly to an event, when available. */
export type ToolMcpSource = {
  server?: string | null;
  tool?: string | null;
};

/**
 * DAEX-owned MCP servers whose single-underscore provider spellings
 * (`mcp_daex-cto_<tool>` on Antigravity/Droid, `daex-cto_<tool>` on OpenCode,
 * `daex-cto__<tool>` on Grok) can be parsed unambiguously without splitting
 * ordinary snake_case built-in tool names like `read_file`.
 */
const DAEX_OWNED_SERVER_FORMS: ReadonlyArray<{ prefix: string; server: string }> = [
  { prefix: "daex-cto", server: "daex-cto" },
  { prefix: "daex_cto", server: "daex-cto" },
  { prefix: "daex-apps", server: "daex-apps" },
  { prefix: "daex_apps", server: "daex-apps" },
  { prefix: "ade-cto", server: "ade-cto" },
  { prefix: "ade_cto", server: "ade-cto" },
];

function parseDaexOwnedMcpTool(trimmed: string): ToolIdentity | null {
  const lower = trimmed.toLowerCase();
  const body = lower.startsWith("mcp_") && !lower.startsWith("mcp__")
    ? trimmed.slice("mcp_".length)
    : trimmed;
  const bodyLower = body.toLowerCase();
  for (const { prefix, server } of DAEX_OWNED_SERVER_FORMS) {
    if (!bodyLower.startsWith(prefix)) continue;
    const after = body.slice(prefix.length);
    if (after.startsWith("__") && after.length > 2) {
      return { server, tool: after.slice(2) };
    }
    if ((after.startsWith("_") || after.startsWith(":") || after.startsWith(".")) && after.length > 1) {
      return { server, tool: after.slice(1) };
    }
  }
  return null;
}

/**
 * Split a tool name into `{ server, tool }`.
 *
 * When a structured `mcp` source carries both `server` and `tool`, it wins
 * outright. Otherwise accepts, in this order:
 *   - `mcp__<server>__<tool>` — Claude's spelling. The server is the segment
 *     up to the next `__`; everything after it is the tool, so a tool whose
 *     own name contains `__` survives intact.
 *   - `mcp:<server>:<tool>` — the permission-policy spelling. `*` is a valid
 *     tool here and is returned as-is.
 *   - `mcp_<daex-server>_<tool>` / `<daex-server>_<tool>` / `<daex-server>__<tool>`
 *     — Antigravity, Droid, OpenCode, and Grok spellings for DAEX-owned servers
 *     (`daex-cto`, `daex-apps`, legacy `ade-cto`).
 *   - `<server>:<tool>` — Codex, Copilot, Cursor, and ACP dialects.
 *   - `<tool>` — a built-in. `server` is null.
 *
 * Never throws. Surrounding whitespace is trimmed. A name that starts with
 * an `mcp__` or `mcp:` prefix but has an empty server or tool segment
 * (`mcp__srv`, `mcp:srv`, `srv:`) is returned whole as a bare tool rather than
 * split into an invented server: a half-formed MCP name is not evidence of
 * which server owns it.
 *
 * A verbatim copy of `parseToolIdentity` in `@daex-dev/sdk` (>= 0.3,
 * `packages/sdk/src/toolIdentity.ts`), so the two files diff cleanly. It is a
 * copy, not an import, because the SDK is an optional peer and this runs in a
 * browser; change the two together.
 */
export function parseToolIdentity(name: string, mcp?: ToolMcpSource | null): ToolIdentity {
  const mcpServer = typeof mcp?.server === "string" ? mcp.server.trim() : "";
  const mcpTool = typeof mcp?.tool === "string" ? mcp.tool.trim() : "";
  if (mcpServer && mcpTool) {
    return { server: mcpServer, tool: mcpTool };
  }
  const trimmed = typeof name === "string" ? name.trim() : "";
  if (trimmed.startsWith("mcp__")) {
    const rest = trimmed.slice("mcp__".length);
    const split = rest.indexOf("__");
    if (split > 0 && split + 2 < rest.length) {
      return { server: rest.slice(0, split), tool: rest.slice(split + 2) };
    }
    return { server: null, tool: trimmed };
  }
  if (trimmed.startsWith("mcp:")) {
    const rest = trimmed.slice("mcp:".length);
    const split = rest.indexOf(":");
    if (split > 0 && split + 1 < rest.length) {
      return { server: rest.slice(0, split), tool: rest.slice(split + 1) };
    }
    return { server: null, tool: trimmed };
  }
  const daexOwned = parseDaexOwnedMcpTool(trimmed);
  if (daexOwned) return daexOwned;
  const split = trimmed.indexOf(":");
  if (split > 0 && split + 1 < trimmed.length) {
    return { server: trimmed.slice(0, split), tool: trimmed.slice(split + 1) };
  }
  return { server: null, tool: trimmed };
}
