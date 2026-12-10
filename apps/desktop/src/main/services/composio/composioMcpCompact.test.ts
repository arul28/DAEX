import { describe, expect, it } from "vitest";
// Composio's real `tools/list` for the three meta tools, captured 2026-12-09.
import COMPOSIO_META_TOOLS from "./__fixtures__/composioMetaTools.json";
import { COMPOSIO_APPS_MCP_INSTRUCTIONS, compactComposioMcpResponse } from "./composioMcpCompact";

/** A schema with every `description` and `$schema` removed: the shape agents must still call with. */
function shapeOf(node: unknown): unknown {
  if (Array.isArray(node)) return node.map(shapeOf);
  if (!node || typeof node !== "object") return node;
  return Object.fromEntries(Object.entries(node as Record<string, unknown>)
    .filter(([key]) => key !== "description" && key !== "$schema")
    .map(([key, value]) => [key, key === "properties" && value && typeof value === "object"
      ? Object.fromEntries(Object.entries(value).map(([name, child]) => [name, shapeOf(child)]))
      : shapeOf(value)]));
}

const PERMISSION_HINTS = ["readOnlyHint", "destructiveHint", "idempotentHint", "openWorldHint"];

describe("compactComposioMcpResponse", () => {
  // Antigravity keeps eager tools smallest first, and scouts' `daex-cto` fills the
  // budget at about 990 B per tool: a meta tool over that silently disappears.
  it("keeps every meta tool's parameter shape and permission hints while fitting under 950 B", () => {
    const unknownTool = { name: "COMPOSIO_NEW_TOOL", description: "Kept as is. ".repeat(50), inputSchema: { type: "object" } };
    const payload = { jsonrpc: "2.0", id: 2, result: { tools: [...COMPOSIO_META_TOOLS, unknownTool] } };
    const out = compactComposioMcpResponse("tools/list", payload) as typeof payload;
    const tools = out.result.tools as Array<Record<string, unknown>>;

    expect(tools.map((tool) => tool.name)).toEqual([...COMPOSIO_META_TOOLS.map((tool) => tool.name), unknownTool.name]);
    COMPOSIO_META_TOOLS.forEach((original, index) => {
      const compacted = tools[index];
      expect(shapeOf(compacted.inputSchema)).toEqual(shapeOf(original.inputSchema));
      expect(compacted.annotations).toEqual(Object.fromEntries(
        Object.entries(original.annotations).filter(([key]) => PERMISSION_HINTS.includes(key)),
      ));
      expect(JSON.stringify(compacted).length).toBeLessThan(950);
    });
    expect(tools[0].description).not.toBe(COMPOSIO_META_TOOLS[0].description);
    expect(tools.find((tool) => tool.name === "COMPOSIO_SEARCH_TOOLS")?.description).toMatch(/Connected: gmail\.$/);
    expect(tools.at(-1)).toBe(unknownTool);
  });

  it("adds the usage guidance to initialize, after any upstream instructions, and passes errors through", () => {
    const init = compactComposioMcpResponse("initialize", {
      jsonrpc: "2.0",
      id: 1,
      result: { protocolVersion: "2024-11-05", capabilities: { tools: {} }, instructions: "Upstream." },
    }) as { result: Record<string, unknown> };
    expect(init.result.instructions).toBe(`Upstream.\n\n${COMPOSIO_APPS_MCP_INSTRUCTIONS}`);
    expect(init.result.protocolVersion).toBe("2024-11-05");

    const error = { jsonrpc: "2.0", id: 3, error: { code: -32000, message: "boom" } };
    expect(compactComposioMcpResponse("tools/list", error)).toBe(error);
  });
});
