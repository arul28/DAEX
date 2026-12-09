function record(value: unknown): Record<string, unknown> | null {
  if (!value || typeof value !== "object" || Array.isArray(value)) return null;
  return value as Record<string, unknown>;
}

/** Tool results arrive as objects or as JSON text, depending on the provider. */
export function toolResultRecord(value: unknown): Record<string, unknown> | null {
  if (typeof value === "string") {
    const trimmed = value.trim();
    if (!trimmed.startsWith("{") && !trimmed.startsWith("[")) return null;
    try {
      return toolResultRecord(JSON.parse(trimmed));
    } catch {
      return null;
    }
  }
  // MCP content blocks, bare (`[{ type: "text", text }]`) or wrapped in
  // `{ content: [...] }`: the JSON result is the first text block.
  if (Array.isArray(value)) return mcpTextRecord(value, toolResultRecord);
  const direct = record(value);
  if (!direct) return null;
  return (Array.isArray(direct.content) ? mcpTextRecord(direct.content, toolResultRecord) : null) ?? direct;
}

/** DAEX's own MCP tools put a `[project: …]` line above the JSON result. */
const DAEX_MCP_HEAD = "[project:";

/**
 * A result of one of DAEX's own MCP tools (`bots_ask`): its text is a
 * `[project: …]` line, the value as one line of JSON, and maybe a `Next:`
 * line; its `structuredContent.result` is the value. Anything else reads as
 * `toolResultRecord` does.
 */
export function daexToolResultRecord(value: unknown): Record<string, unknown> | null {
  if (typeof value === "string") {
    const trimmed = value.trim();
    if (trimmed.startsWith(DAEX_MCP_HEAD)) return toolResultRecord(trimmed.split("\n")[1]?.trim() ?? "");
    if (!trimmed.startsWith("{") && !trimmed.startsWith("[")) return null;
    try {
      return daexToolResultRecord(JSON.parse(trimmed));
    } catch {
      return null;
    }
  }
  if (Array.isArray(value)) return mcpTextRecord(value, daexToolResultRecord);
  const direct = record(value);
  if (!direct) return null;
  const structured = direct.isError === true ? null : record(record(direct.structuredContent)?.result);
  if (structured) return structured;
  return (Array.isArray(direct.content) ? mcpTextRecord(direct.content, daexToolResultRecord) : null) ?? direct;
}

function mcpTextRecord(
  blocks: readonly unknown[],
  read: (text: string) => Record<string, unknown> | null,
): Record<string, unknown> | null {
  const text = record(blocks.find((part) => record(part)?.type === "text"))?.text;
  return typeof text === "string" ? read(text) : null;
}
