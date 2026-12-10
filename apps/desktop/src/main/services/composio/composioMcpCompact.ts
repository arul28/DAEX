/**
 * Shrinks the `daex-apps` MCP surface before an agent sees it.
 *
 * Composio's three meta tools ship 1.4 KB, 3.9 KB and 7.4 KB `tools/list`
 * entries (most of it a usage tutorial in `description`). Every harness pays
 * those ~12 KB on every turn, and Antigravity's eager tool budget keeps tools
 * smallest first: next to a large eager server, these three are the first
 * dropped. agy 1.5.20 has no `call_mcp_tool` fallback, so `daex-apps`
 * disappears entirely.
 *
 * Each known meta tool keeps its exact parameter shape (properties, types,
 * enums, bounds, defaults, `required`, `additionalProperties`). Only the prose
 * is rewritten: short tool and parameter descriptions here, with the usage
 * guidance moved once into the `initialize` result's `instructions`. Unknown
 * tools pass through untouched, so a new Composio tool still works.
 */

/** Usage guidance that used to sit inside each tool description. */
export const COMPOSIO_APPS_MCP_INSTRUCTIONS = [
  "Connected apps (Gmail and other apps the person connected in DAEX), through Composio.",
  "1. When a task touches an external app, call COMPOSIO_SEARCH_TOOLS first. Never say you lack access to an app before searching.",
  "   Use one atomic query per action, name the app in every use_case, and put IDs, names and emails in known_fields.",
  "   Pass session {generate_id: true} on the first search of a task and reuse the returned session_id in every later call.",
  "2. Follow the returned plan and pitfalls. Tools returned with schemaRef need COMPOSIO_GET_TOOL_SCHEMAS before use. Never invent tool slugs or argument fields.",
  "3. Run tools with COMPOSIO_MULTI_EXECUTE_TOOL: up to 50 independent calls at once; steps that depend on earlier output go in a later call. With several accounts for one app, set account.",
  "4. Paginate when the person needs complete results. If a tool is restricted or needs approval, tell the person and stop; do not work around it.",
].join("\n");

/**
 * The short text for each known meta tool: its description, and a short
 * description per property name. A property absent here loses its description.
 */
const COMPACT_TOOLS: Record<string, { description: string; properties: Record<string, string> }> = {
  COMPOSIO_SEARCH_TOOLS: {
    description: "Find tools for an app task (Gmail etc.). Call first.",
    properties: {
      use_case: "One action, with the app name.",
      known_fields: "key:value hints.",
      session: "{generate_id:true} first, then {id}.",
    },
  },
  COMPOSIO_GET_TOOL_SCHEMAS: {
    description: "Input schemas for found tool slugs.",
    properties: { tool_slugs: "From COMPOSIO_SEARCH_TOOLS." },
  },
  COMPOSIO_MULTI_EXECUTE_TOOL: {
    description: "Run found tools, up to 50 at once.",
    properties: {
      tool_slug: "From COMPOSIO_SEARCH_TOOLS.",
      account: "Set when an app has several accounts.",
    },
  },
};

/** The permission hints harnesses read, kept exactly as sent; other annotations are dropped. */
const KEPT_ANNOTATIONS = new Set(["readOnlyHint", "destructiveHint", "idempotentHint", "openWorldHint"]);

/** Composio names the person's connected apps inside its search description. */
const CONNECTED_APPS_PATTERN = /connected the apps:\s*([^\n.]{1,80})/i;

type JsonObject = Record<string, unknown>;

function isObject(value: unknown): value is JsonObject {
  return Boolean(value) && typeof value === "object" && !Array.isArray(value);
}

/**
 * Copies a JSON schema node, dropping every `description` and `$schema`, and
 * giving a property the short description from `propertyDescriptions`.
 */
function compactSchema(node: unknown, propertyDescriptions: Record<string, string>): unknown {
  if (Array.isArray(node)) return node.map((item) => compactSchema(item, propertyDescriptions));
  if (!isObject(node)) return node;
  const out: JsonObject = {};
  for (const [key, value] of Object.entries(node)) {
    if (key === "description" || key === "$schema") continue;
    if (key === "properties" && isObject(value)) {
      out.properties = Object.fromEntries(Object.entries(value).map(([name, child]) => {
        const compacted = compactSchema(child, propertyDescriptions);
        const description = propertyDescriptions[name];
        return [name, description && isObject(compacted) ? { ...compacted, description } : compacted];
      }));
      continue;
    }
    out[key] = compactSchema(value, propertyDescriptions);
  }
  return out;
}

function compactTool(tool: unknown): unknown {
  if (!isObject(tool) || typeof tool.name !== "string") return tool;
  const compact = COMPACT_TOOLS[tool.name];
  if (!compact) return tool;
  const connectedApps = typeof tool.description === "string"
    ? tool.description.match(CONNECTED_APPS_PATTERN)?.[1]?.trim()
    : undefined;
  const annotations = isObject(tool.annotations)
    ? Object.fromEntries(Object.entries(tool.annotations).filter(([key]) => KEPT_ANNOTATIONS.has(key)))
    : null;
  return {
    name: tool.name,
    description: connectedApps ? `${compact.description} Connected: ${connectedApps}.` : compact.description,
    inputSchema: compactSchema(tool.inputSchema, compact.properties),
    ...(annotations && Object.keys(annotations).length ? { annotations } : {}),
  };
}

/**
 * Rewrites a `daex-apps` JSON-RPC response for `method`: compact `tools/list`
 * entries, and `instructions` added to `initialize`. Any other response, and
 * any error, is returned as is.
 */
export function compactComposioMcpResponse(method: unknown, payload: unknown): unknown {
  if (!isObject(payload) || !isObject(payload.result)) return payload;
  const result = payload.result;
  if (method === "tools/list" && Array.isArray(result.tools)) {
    return { ...payload, result: { ...result, tools: result.tools.map(compactTool) } };
  }
  if (method === "initialize") {
    const upstream = typeof result.instructions === "string" ? result.instructions.trim() : "";
    const instructions = upstream ? `${upstream}\n\n${COMPOSIO_APPS_MCP_INSTRUCTIONS}` : COMPOSIO_APPS_MCP_INSTRUCTIONS;
    return { ...payload, result: { ...result, instructions } };
  }
  return payload;
}
