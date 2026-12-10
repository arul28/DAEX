import { describe, expect, it } from "vitest";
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

const searchTool = {
  name: "COMPOSIO_SEARCH_TOOLS",
  title: "Search Composio Tools",
  description: `${"Long tutorial. ".repeat(150)}\n- User has manually connected the apps: gmail, slack. Prefer these.\n${"More. ".repeat(100)}`,
  inputSchema: {
    type: "object",
    properties: {
      queries: {
        type: "array",
        items: {
          type: "object",
          properties: {
            use_case: { type: "string", maxLength: 1024, description: "Long. ".repeat(40) },
            known_fields: { type: "string", description: "Long. ".repeat(40) },
          },
          required: ["use_case"],
          additionalProperties: false,
        },
        minItems: 1,
        description: "Long. ".repeat(20),
      },
      session: {
        type: "object",
        properties: { id: { type: "string" }, generate_id: { type: "boolean", description: "Long. ".repeat(20) } },
        additionalProperties: false,
      },
      search_strategy: { type: "string", enum: ["auto", "tool_search"], default: "auto", description: "Long." },
    },
    required: ["queries"],
    additionalProperties: false,
    $schema: "http://json-schema.org/draft-07/schema#",
  },
  annotations: { scopes: [], readOnlyHint: true, destructiveHint: false, openWorldHint: true, updateHint: false },
  execution: { taskSupport: "forbidden" },
};
const unknownTool = { name: "COMPOSIO_NEW_TOOL", description: "Kept as is. ".repeat(50), inputSchema: { type: "object" } };

describe("compactComposioMcpResponse", () => {
  it("shrinks known meta tools without changing their parameter shape, and leaves unknown tools alone", () => {
    const payload = { jsonrpc: "2.0", id: 2, result: { tools: [searchTool, unknownTool] } };
    const out = compactComposioMcpResponse("tools/list", payload) as typeof payload;
    const [search, unknown] = out.result.tools as Array<Record<string, unknown>>;

    expect(shapeOf(search.inputSchema)).toEqual(shapeOf(searchTool.inputSchema));
    expect(search.description).toMatch(/Connected: gmail, slack\.$/);
    expect(search.annotations).toEqual({ readOnlyHint: true, destructiveHint: false, openWorldHint: true });
    expect(Object.keys(search).sort()).toEqual(["annotations", "description", "inputSchema", "name"]);
    expect(JSON.stringify(search).length).toBeLessThan(900);
    expect(unknown).toBe(unknownTool);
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
