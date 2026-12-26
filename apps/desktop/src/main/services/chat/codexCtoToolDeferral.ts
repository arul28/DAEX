import { z, type ZodType } from "zod";
import type { ExecutableTool } from "../ai/tools/executableTool";
import type { CtoOperatorToolMap } from "../ai/tools/ctoOperatorTools";
import type { CtoToolPack } from "../ai/tools/ctoToolPacks";

/**
 * Codex's dynamic tool wire shape and the two pure functions that build it.
 *
 * They live here rather than in `agentChatService` because nothing about them
 * needs the chat runtime: given a tool map and a set of loaded packs they are
 * a total function. Kept in their own module, a unit test for the defer rule
 * costs a zod import instead of the Cursor SDK pool, the Droid worker, the
 * model registry and the whole chat graph. Every service-side type below is
 * imported `type`-only for the same reason.
 */
/** A named set of executable tools, as handed to a provider adapter. */
export type ExecutableToolMap = Record<string, ExecutableTool>;

export type CodexDynamicToolSpec = {
  namespace?: string | null;
  name: string;
  description: string;
  inputSchema: unknown;
  deferLoading?: boolean;
};

function stripJsonSchemaMeta(schema: unknown): unknown {
  if (!schema || typeof schema !== "object" || Array.isArray(schema)) return schema;
  const record = { ...(schema as Record<string, unknown>) };
  delete record.$schema;
  return record;
}

export function jsonSchemaForExecutableTool(toolDefinition: ExecutableTool): unknown {
  try {
    return stripJsonSchemaMeta(z.toJSONSchema(toolDefinition.inputSchema as ZodType));
  } catch {
    return { type: "object", additionalProperties: true };
  }
}

/**
 * `deferLoading` asks Codex to keep a tool's definition out of the prompt
 * until the model reaches for it. It is opt-in per tool via the predicate:
 * with no predicate every spec is eager, which is the behavior every tool set
 * had before packs existed.
 */
export const buildCodexDynamicToolSpecs = (
  tools: ExecutableToolMap,
  namespace: string,
  deferLoading?: (name: string, toolDefinition: ExecutableTool) => boolean,
): CodexDynamicToolSpec[] =>
  Object.entries(tools).map(([name, toolDefinition]) => ({
    namespace,
    name,
    description: toolDefinition.description,
    inputSchema: jsonSchemaForExecutableTool(toolDefinition),
    deferLoading: deferLoading?.(name, toolDefinition) ?? false,
  }));

/**
 * Whether Codex's runtime enables client-side `tool_search` for `model`.
 *
 * Verified empirically against `codex 0.177.4 app-server`:
 * - Its embedded `models.json` enables `supports_search_tool: true` only for
 *   `gpt-5.5`, `gpt-5.6-*`, `gpt-6*`, `gpt-daybreak-*`, and `codex-auto-review`.
 * - For models absent from that catalog (`gpt-5.4`, `gpt-5.4-mini`,
 *   `gpt-5.3-codex`, `gpt-5.2*`, and every custom/BYOK `--via` route), Codex
 *   omits `tool_search` AND silently omits every `deferLoading: true` dynamic
 *   tool from `response.create.tools` — making deferred CTO extension packs
 *   completely unreachable while also sending `daex-apps` eagerly (risking
 *   OpenAI's 128-tool cap).
 * - Since 0.179 (openai/codex#68087) Codex keeps `tool_search` for these models
 *   on the default ChatGPT route; custom routes still lose it.
 *
 * When this returns `false`, DAEX must send a compact non-deferred tool set
 * (`filterCtoCompactAdvertisedTools` with `deferLoading: false`) instead of
 * relying on `deferLoading: true`.
 */
export const codexModelSupportsToolSearch = (
  model: string | null | undefined,
  options?: { hasCustomRoute?: boolean; supportsSearchTool?: boolean | null },
): boolean => {
  if (options?.hasCustomRoute === true) return false;
  if (typeof options?.supportsSearchTool === "boolean") return options.supportsSearchTool;
  const slug = String(model ?? "").trim().toLowerCase().replace(/^openai\//, "");
  if (!slug) return false;
  if (slug === "codex-auto-review" || slug.startsWith("gpt-daybreak")) return true;
  if (/^gpt-(?:[6-9]|[1-9]\d)(?:[.\-]|$)/.test(slug)) return true;
  if (/^gpt-5\.(?:[5-9]|[1-9]\d)(?:[.\-]|$)/.test(slug)) return true;
  return false;
};

/**
 * The CTO's Codex defer predicate: core-pack tools are never deferred, and an
 * extension pack stops being deferred once `loadCtoTools` has run for it.
 * A tool with no pack metadata (any non-CTO tool set) is never deferred.
 */
export const codexDeferCtoTool = (
  toolDefinition: ExecutableTool,
  loadedPacks: ReadonlySet<CtoToolPack>,
): boolean => {
  const packed = toolDefinition as Partial<CtoOperatorToolMap[string]>;
  if (typeof packed.pack !== "string") return false;
  if (packed.alwaysLoad === true) return false;
  return !loadedPacks.has(packed.pack);
};
