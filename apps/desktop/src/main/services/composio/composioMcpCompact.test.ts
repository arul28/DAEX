import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
// Composio's real `tools/list` for the three meta tools, captured 2026-12-09.
import COMPOSIO_META_TOOLS from "./__fixtures__/composioMetaTools.json";
import {
  clearComposioActiveCache,
  hasActiveComposioApps,
  readComposioActiveCache,
  writeComposioActiveCache,
} from "./composioAppsCache";
import {
  COMPOSIO_APPS_MCP_INSTRUCTIONS,
  MAX_COMPACT_TOOL_BYTES,
  compactComposioMcpResponse,
} from "./composioMcpCompact";
import type { ComposioConnectionRecord } from "../../../shared/composioConnections";

const ANTIGRAVITY_EAGER_CUTOFF_BYTES = 717;

/** Antigravity wraps each `daex-apps` MCP tool into a Gemini FunctionDeclaration. */
function antigravityWrappedBytes(tool: Record<string, unknown>): number {
  return Buffer.byteLength(JSON.stringify({
    name: `mcp_daex-apps_${String(tool.name)}`,
    description: `This is a tool from the daex-apps MCP server.\n${String(tool.description ?? "")}`,
    parameters: tool.inputSchema,
  }), "utf8");
}

describe("compactComposioMcpResponse", () => {
  // Antigravity keeps eager tools smallest first (~717 B cutoff beside large
  // servers like HIGGSFIELD): any meta tool above that silently disappears.
  it("preserves callable schemas and non-default permission hints while fitting under 717 UTF-8 bytes", () => {
    const unknownTool = { name: "COMPOSIO_NEW_TOOL", description: "Kept as is. ".repeat(50), inputSchema: { type: "object" } };
    const protoTool = { name: "constructor", description: "Untouched.", inputSchema: { type: "object" } };
    const payload = { jsonrpc: "2.0", id: 2, result: { tools: [...COMPOSIO_META_TOOLS, unknownTool, protoTool] } };
    const out = compactComposioMcpResponse("tools/list", payload) as { result: { tools: Array<Record<string, unknown>> } };
    const tools = out.result.tools;

    expect(tools.map((tool) => tool.name)).toEqual([
      "COMPOSIO_GET_TOOL_SCHEMAS",
      "COMPOSIO_MULTI_EXECUTE_TOOL",
      "COMPOSIO_SEARCH_TOOLS",
      unknownTool.name,
      protoTool.name,
    ]);

    for (const compacted of tools.slice(0, 3)) {
      const utf8Bytes = Buffer.byteLength(JSON.stringify(compacted), "utf8");
      expect(utf8Bytes).toBeLessThanOrEqual(MAX_COMPACT_TOOL_BYTES);
      expect(utf8Bytes).toBeLessThan(ANTIGRAVITY_EAGER_CUTOFF_BYTES);
      expect(antigravityWrappedBytes(compacted)).toBeLessThan(ANTIGRAVITY_EAGER_CUTOFF_BYTES);
    }

    const [getSchemas, multiExecute, searchTools] = tools;
    expect(getSchemas).toMatchObject({
      name: "COMPOSIO_GET_TOOL_SCHEMAS",
      annotations: { readOnlyHint: true, openWorldHint: false },
      inputSchema: {
        type: "object",
        required: ["tool_slugs"],
        properties: {
          tool_slugs: { type: "array", items: { type: "string" }, description: expect.any(String) },
          include: { type: "array", items: { type: "string", enum: ["input_schema", "output_schema"] } },
          session_id: { type: "string" },
        },
      },
    });

    expect(multiExecute).toMatchObject({
      name: "COMPOSIO_MULTI_EXECUTE_TOOL",
      inputSchema: {
        type: "object",
        required: ["tools"],
        properties: {
          tools: {
            type: "array",
            items: {
              type: "object",
              required: ["tool_slug", "arguments"],
              properties: {
                tool_slug: { type: "string", description: expect.any(String) },
                arguments: { type: "object" },
                account: { type: "string", description: expect.any(String) },
              },
            },
          },
          thought: { type: "string" },
          current_step: { type: "string" },
          current_step_metric: { type: "string" },
          session_id: { type: "string" },
        },
      },
    });
    expect(multiExecute.annotations).toBeUndefined();
    expect((multiExecute.inputSchema as { properties: Record<string, unknown> }).properties)
      .not.toHaveProperty("sync_response_to_workbench");

    expect(searchTools).toMatchObject({
      name: "COMPOSIO_SEARCH_TOOLS",
      annotations: { readOnlyHint: true },
      inputSchema: {
        type: "object",
        required: ["queries"],
        properties: {
          queries: {
            type: "array",
            items: {
              type: "object",
              required: ["use_case"],
              properties: {
                use_case: { type: "string", description: expect.any(String) },
                known_fields: { type: "string", description: expect.any(String) },
              },
            },
          },
          session: {
            type: "object",
            description: expect.any(String),
            properties: {
              id: { type: "string" },
              generate_id: { type: "boolean" },
            },
          },
          model: { type: "string" },
          search_strategy: { type: "string", enum: ["auto", "tool_search"] },
        },
      },
    });
    expect(searchTools.description).toMatch(/Connected: gmail\.$/);
    expect(tools.at(-2)).toBe(unknownTool);
    expect(tools.at(-1)).toBe(protoTool);
  });

  it("caps long and multi-byte UTF-8 connected-app suffixes under the byte budget and preserves map/literal schemas", () => {
    const searchTemplate = COMPOSIO_META_TOOLS.find((tool) => tool.name === "COMPOSIO_SEARCH_TOOLS");
    if (!searchTemplate) throw new Error("Fixture missing COMPOSIO_SEARCH_TOOLS");
    const manyApps = {
      ...searchTemplate,
      description: "User has manually connected the apps: gmail, googlecalendar, googledrive, slack, notion, github, linear, figma. Prefer these.",
    };
    const multibyteApps = {
      ...searchTemplate,
      description: "User has manually connected the apps: メール, カレンダー, スラック, ノーション, ギットハブ. Prefer these.",
    };
    const emptyListBeforeNewline = {
      ...searchTemplate,
      description: "User has manually connected the apps:   \nSplitting guidelines: keep queries atomic.",
    };
    const customSchema = {
      name: "COMPOSIO_GET_TOOL_SCHEMAS",
      description: "Get schemas",
      inputSchema: {
        type: "object",
        properties: {
          tool_slugs: { type: "array", items: { type: "string" } },
          headers: { type: "object", additionalProperties: { type: "string", description: "strip me" } },
          toString: { type: "string" },
          mode: { type: "object", enum: [{ description: "keep literal", default: 1 }] },
        },
        required: ["tool_slugs"],
      },
    };
    const out = compactComposioMcpResponse("tools/list", {
      jsonrpc: "2.0",
      id: 4,
      result: { tools: [manyApps, multibyteApps, emptyListBeforeNewline, customSchema] },
    }) as { result: { tools: Array<Record<string, unknown>> } };

    for (const tool of out.result.tools.slice(0, 2)) {
      const utf8Bytes = Buffer.byteLength(JSON.stringify(tool), "utf8");
      expect(utf8Bytes).toBeLessThanOrEqual(MAX_COMPACT_TOOL_BYTES);
      expect(utf8Bytes).toBeLessThan(ANTIGRAVITY_EAGER_CUTOFF_BYTES);
      expect(antigravityWrappedBytes(tool)).toBeLessThan(ANTIGRAVITY_EAGER_CUTOFF_BYTES);
      expect(tool.description).toMatch(/Connected: .+, \+\d+\.$/);
    }
    expect(out.result.tools[2].description).not.toContain("Connected:");

    const customSchemaProps = (out.result.tools[3].inputSchema as { properties: Record<string, Record<string, unknown>> }).properties;
    expect(customSchemaProps.headers).toEqual({ type: "object", additionalProperties: { type: "string" } });
    expect(customSchemaProps.toString).toEqual({ type: "string" });
    expect(customSchemaProps.mode).toEqual({ type: "object", enum: [{ description: "keep literal", default: 1 }] });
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

describe("composio active cache", () => {
  const homes: string[] = [];

  afterEach(() => {
    for (const home of homes.splice(0)) {
      clearComposioActiveCache(home);
      fs.rmSync(home, { recursive: true, force: true });
    }
  });

  function tempHome(): string {
    const home = fs.mkdtempSync(path.join(os.tmpdir(), "ade-composio-active-"));
    homes.push(home);
    return home;
  }

  const connection = (id: string, toolkitSlug: string, status: "active" | "pending" = "active") =>
    ({ id, toolkitSlug, status }) as unknown as ComposioConnectionRecord;

  it("writes atomically and returns the last good cache through partial reads and transient read errors", () => {
    const home = tempHome();
    writeComposioActiveCache(home, [connection("c1", "gmail"), connection("c2", "slack", "pending")]);
    // No stray temp files beside the cache after the atomic write.
    expect(fs.readdirSync(home)).toEqual(["composio-active.json"]);
    expect(readComposioActiveCache(home)).toMatchObject({ activeCount: 1, toolkits: ["gmail"] });
    expect(hasActiveComposioApps(home)).toBe(true);

    // A concurrent partial write / corrupt read does not look like zero apps.
    fs.writeFileSync(path.join(home, "composio-active.json"), '{"activeCount":');
    expect(readComposioActiveCache(home)).toMatchObject({ activeCount: 1, toolkits: ["gmail"] });
    expect(hasActiveComposioApps(home)).toBe(true);
    // One home spelled with a trailing separator is the same cache entry.
    expect(readComposioActiveCache(`${home}${path.sep}`)).toMatchObject({ activeCount: 1, toolkits: ["gmail"] });

    // A transient file lock (Windows EPERM) keeps the last good snapshot too.
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    const read = vi.spyOn(fs, "readFileSync").mockImplementationOnce(() => {
      throw Object.assign(new Error("locked"), { code: "EPERM" });
    });
    expect(readComposioActiveCache(home)).toMatchObject({ activeCount: 1, toolkits: ["gmail"] });
    expect(read).toHaveBeenCalledOnce();
    read.mockRestore();
    warn.mockRestore();

    // Clearing drops both the file and the in-memory fallback.
    clearComposioActiveCache(home);
    fs.writeFileSync(path.join(home, "composio-active.json"), '{"activeCount":');
    expect(readComposioActiveCache(home)).toMatchObject({ activeCount: 0, toolkits: [], updatedAt: 0 });
  });

  it("forgets the last good cache only on a genuine missing file, not on a corrupt one", () => {
    const home = tempHome();
    writeComposioActiveCache(home, [connection("c1", "gmail")]);
    const file = path.join(home, "composio-active.json");
    fs.rmSync(file);
    expect(readComposioActiveCache(home)).toMatchObject({ activeCount: 0, toolkits: [], updatedAt: 0 });

    // The deleted file cleared the snapshot: a later corrupt file starts empty.
    fs.writeFileSync(file, "{ not json");
    expect(readComposioActiveCache(home)).toMatchObject({ activeCount: 0, toolkits: [], updatedAt: 0 });
  });
});
