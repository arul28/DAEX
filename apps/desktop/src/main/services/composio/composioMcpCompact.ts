/**
 * Shrinks the `daex-apps` MCP surface before an agent sees it.
 *
 * Composio's three meta tools ship 1.4 KB, 3.9 KB and 7.4 KB `tools/list`
 * entries (most of it a usage tutorial in `description`). Every harness pays
 * those ~12 KB on every turn, and Antigravity's eager tool budget keeps tools
 * smallest first (~717 B cutoff next to large servers like HIGGSFIELD): tools
 * above that cutoff are dropped with no `call_mcp_tool` fallback on eager
 * servers (or on agy 1.5.20, which loads every client tool eagerly).
 *
 * Each known meta tool keeps every usable parameter (names, types, enums,
 * `required`), non-default MCP permission hints, and crisp descriptions while
 * staying under `MAX_COMPACT_TOOL_BYTES` UTF-8 bytes. Redundant JSON Schema
 * validation keywords (`additionalProperties` booleans, length/item bounds,
 * `default`, `$schema`, disabled `not: {}` / `false` optional properties, and
 * empty nested `properties: {}`) are stripped, and the full usage guidance is
 * moved once into the `initialize` result's `instructions`. Unknown tools pass
 * through untouched, so a new Composio tool still works.
 */

/**
 * Target UTF-8 byte ceiling for each compacted meta tool's JSON-serialized
 * `tools/list` entry, leaving safe headroom below Antigravity's ~717 B eager
 * cutoff (even after Antigravity prepends its server/tool name wrapper).
 */
export const MAX_COMPACT_TOOL_BYTES = 670;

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
    description: "Find app tools first.",
    properties: {
      use_case: "Action + app name",
      known_fields: "key:value hints",
      session: "{generate_id:true} or {id}",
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

/**
 * JSON Schema keywords that Composio enforces server-side (and Antigravity's
 * Gemini FunctionDeclaration converter drops anyway). Stripping them keeps the
 * full parameter structure well under Antigravity's eager cutoff.
 */
const STRIPPED_SCHEMA_KEYS = new Set([
  "description",
  "$schema",
  "minLength",
  "maxLength",
  "minItems",
  "maxItems",
  "default",
]);

/** JSON Schema keywords whose values are literal data, not nested schemas. */
const LITERAL_SCHEMA_KEYS = new Set(["enum", "const", "required"]);

/** Composio names the person's connected apps inside its search description. */
const CONNECTED_APPS_PATTERN = /connected the apps:[ \t]*([^\r\n.]+)/i;

type JsonObject = Record<string, unknown>;

function isObject(value: unknown): value is JsonObject {
  return Boolean(value) && typeof value === "object" && !Array.isArray(value);
}

/**
 * Matches a JSON Schema `never` type (`false` or `{"not":{}}`, which Zod emits
 * for disabled fields like `sync_response_to_workbench`). Any value is invalid
 * against it, so omitting an optional `never` property both saves bytes and
 * stops models from passing a disallowed parameter.
 */
function isNeverSchema(node: unknown): boolean {
  if (node === false) return true;
  if (!isObject(node)) return false;
  const keys = Object.keys(node);
  return keys.length === 1 && keys[0] === "not" && isObject(node.not) && Object.keys(node.not).length === 0;
}

/**
 * Keeps only non-default MCP `ToolAnnotations` permission hints.
 *
 * Per the MCP ToolAnnotations spec:
 * - `readOnlyHint` defaults to `false`
 * - `destructiveHint` defaults to `true` (meaningful only when `readOnlyHint == false`)
 * - `idempotentHint` defaults to `false` (meaningful only when `readOnlyHint == false`)
 * - `openWorldHint` defaults to `true`
 *
 * Omitting hints that equal their spec default (or are inapplicable when read-only)
 * preserves exact MCP permission semantics while saving ~35–103 B per tool.
 */
function compactAnnotations(raw: unknown): JsonObject | null {
  if (!isObject(raw)) return null;
  const readOnly = raw.readOnlyHint === true;
  const out: JsonObject = {};
  if (readOnly) out.readOnlyHint = true;
  if (!readOnly && raw.destructiveHint === false) out.destructiveHint = false;
  if (!readOnly && raw.idempotentHint === true) out.idempotentHint = true;
  if (raw.openWorldHint === false) out.openWorldHint = false;
  return Object.keys(out).length ? out : null;
}

/**
 * Copies a JSON schema node, dropping prose (`description`), `$schema`,
 * validation bounds, boolean `additionalProperties`, optional `never`
 * properties, and empty nested `properties: {}`, while giving listed
 * properties their short description from `propertyDescriptions`.
 */
function compactSchema(node: unknown, propertyDescriptions: Record<string, string>, depth = 0): unknown {
  if (Array.isArray(node)) return node.map((item) => compactSchema(item, propertyDescriptions, depth + 1));
  if (!isObject(node)) return node;
  const requiredSet = Array.isArray(node.required)
    ? new Set(node.required.filter((entry): entry is string => typeof entry === "string"))
    : null;
  const outEntries: Array<[string, unknown]> = [];
  for (const [key, value] of Object.entries(node)) {
    if (STRIPPED_SCHEMA_KEYS.has(key)) continue;
    // Strip boolean `additionalProperties` flags, but keep schema-valued ones (e.g. map value types).
    if (key === "additionalProperties" && typeof value === "boolean") continue;
    if (LITERAL_SCHEMA_KEYS.has(key)) {
      outEntries.push([key, value]);
      continue;
    }
    if (key === "properties" && isObject(value)) {
      const entries: Array<[string, unknown]> = [];
      for (const [name, child] of Object.entries(value)) {
        const compacted = compactSchema(child, propertyDescriptions, depth + 1);
        if (isNeverSchema(compacted) && !requiredSet?.has(name)) continue;
        const description = Object.hasOwn(propertyDescriptions, name) ? propertyDescriptions[name] : undefined;
        entries.push([name, description && isObject(compacted) ? { ...compacted, description } : compacted]);
      }
      if (depth > 0 && entries.length === 0) continue;
      outEntries.push(["properties", Object.fromEntries(entries)]);
      continue;
    }
    outEntries.push([key, compactSchema(value, propertyDescriptions, depth + 1)]);
  }
  return Object.fromEntries(outEntries);
}

/**
 * Appends as many whole connected app names as fit within `MAX_COMPACT_TOOL_BYTES`
 * UTF-8 bytes of the final JSON-serialized tool object.
 */
function descriptionWithConnectedApps(
  baseTool: JsonObject,
  baseDescription: string,
  rawDescription: unknown,
): string {
  if (typeof rawDescription !== "string") return baseDescription;
  const matched = rawDescription.match(CONNECTED_APPS_PATTERN)?.[1];
  if (!matched) return baseDescription;
  const apps = matched.split(",").map((entry) => entry.trim()).filter(Boolean);
  if (apps.length === 0) return baseDescription;

  const overheadBytes = Buffer.byteLength(JSON.stringify(baseTool), "utf8")
    - Buffer.byteLength(JSON.stringify(baseDescription), "utf8");
  const maxDescriptionJsonBytes = MAX_COMPACT_TOOL_BYTES - overheadBytes;
  const fits = (description: string): boolean =>
    Buffer.byteLength(JSON.stringify(description), "utf8") <= maxDescriptionJsonBytes;

  const full = `${baseDescription} Connected: ${apps.join(", ")}.`;
  if (fits(full)) return full;

  // Keep as many whole app names as fit alongside a "+N" remainder count.
  // Adding an app grows length by >= 3 B (", " + name) while decrementing
  // remaining drops at most 1 digit byte, so size is strictly increasing.
  let best = baseDescription;
  for (let count = 1; count < apps.length; count += 1) {
    const withMore = `${baseDescription} Connected: ${apps.slice(0, count).join(", ")}, +${apps.length - count}.`;
    if (!fits(withMore)) break;
    best = withMore;
  }
  return best;
}

function compactTool(tool: unknown): unknown {
  if (!isObject(tool) || typeof tool.name !== "string") return tool;
  if (!Object.hasOwn(COMPACT_TOOLS, tool.name)) return tool;
  const compact = COMPACT_TOOLS[tool.name];
  const annotations = compactAnnotations(tool.annotations);
  const compacted: JsonObject = {
    name: tool.name,
    description: compact.description,
    ...(tool.inputSchema !== undefined ? { inputSchema: compactSchema(tool.inputSchema, compact.properties) } : {}),
    ...(annotations ? { annotations } : {}),
  };
  if (tool.name === "COMPOSIO_SEARCH_TOOLS") {
    compacted.description = descriptionWithConnectedApps(compacted, compact.description, tool.description);
  }
  return compacted;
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
