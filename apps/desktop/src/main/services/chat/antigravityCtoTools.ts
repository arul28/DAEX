/**
 * Antigravity per-tool eager loading & budget contract for DAEX's `daex-cto`
 * HTTP MCP server.
 *
 * Why per-tool `_meta["antigravity/alwaysLoad"]: true` instead of
 * `_meta.antigravity.eagerMcpServers: ["daex-cto"]`:
 * - `agy 1.5.x` enforces a shared 20,000-token (`ceil(bytes / 3)`) non-rules
 *   customization budget across skills, workflows, subagents, and MCP tools,
 *   evicting largest items first and appending truncated tools to
 *   `DisabledTools` (unreachable even via `call_mcp_tool`).
 * - Marking the entire 155-tool `daex-cto` server eager (~91 KiB / ~31k est.
 *   tokens) overflows the entire 20k budget and silently disables 36-44 core
 *   Scout tools (`spawnChat`, `getProjectStatus`, `steerChat`, `replyNow`, ...).
 * - Keeping `daex-cto` out of `eagerMcpServers` and tagging a tight curated
 *   hot-core set with MCP `_meta["antigravity/alwaysLoad"]: true` loads those
 *   tools eagerly with zero extra round-trips while keeping all remaining
 *   tools on the exact same `daex-cto` server as native `Lazy:` entries
 *   (~10 est. tokens/tool) callable via `call_mcp_tool`.
 */

import { CTO_MCP_SERVER_NAME } from "../../../shared/callerMcpServers";

/** Antigravity MCP tool `_meta` key supported since `agy 1.3.3` (`ListTools-range1`). */
export const ANTIGRAVITY_ALWAYS_LOAD_META_KEY = "antigravity/alwaysLoad" as const;

/** Hard guardrails keeping `daex-cto` well under `agy`'s 20,000-token non-rules budget. */
export const ANTIGRAVITY_CTO_MAX_EAGER_BYTES = 26 * 1024;
export const ANTIGRAVITY_CTO_MAX_EAGER_TOKENS = 9_000;
export const ANTIGRAVITY_CTO_MAX_TOTAL_TOKENS = 10_500;

/**
 * Curated high-frequency Scout tools loaded eagerly on Antigravity.
 * Every other `daex-cto` tool remains reachable on the same server via
 * Antigravity's native `Lazy:` listing + `call_mcp_tool`.
 */
export const ANTIGRAVITY_CTO_ALWAYS_LOAD_TOOLS: ReadonlySet<string> = new Set([
  "getProjectStatus",
  "replyNow",
  "replyTo",
  "noReply",
  "react",
  "setNeed",
  "spawnChat",
  "listLanes",
  "inspectLane",
  "listChats",
  "getChatStatus",
  "getChatTranscript",
  "sendChatMessage",
  "steerChat",
  "remember",
  "trackWork",
  "finishWork",
  "listPullRequests",
  "readHistory",
  "followChat",
]);

/** MCP `initialize.instructions` written by Antigravity to `<appDataDir>/mcp/daex-cto/instructions.md`. */
export const ANTIGRAVITY_CTO_INSTRUCTIONS = [
  "DAEX Scout operator tools are served by this `daex-cto` MCP server.",
  "High-frequency coordination tools are loaded eagerly (`Eager:`) as direct `mcp_daex-cto_<tool>` calls.",
  "All remaining DAEX operator tools (including extension packs) are listed under `Lazy:` on this same server:",
  "read `<toolName>.json` in this server's MCP schema directory for arguments and invoke them with",
  "`call_mcp_tool({ ServerName: \"daex-cto\", ToolName: \"<toolName>\", Arguments: { ... } })`.",
  "After `noReply` or `react` ends the turn, end with only \".\" (not shown): an empty final message is an error here.",
].join("\n");

/**
 * Returns Antigravity per-tool MCP `_meta` for a `daex-cto` tool, or
 * `undefined` when the tool should stay lazy on Antigravity.
 */
export function antigravityMetaForCtoTool(name: string): Record<string, unknown> | undefined {
  return ANTIGRAVITY_CTO_ALWAYS_LOAD_TOOLS.has(name)
    ? { [ANTIGRAVITY_ALWAYS_LOAD_META_KEY]: true }
    : undefined;
}

export type AntigravityMeasuredTool = {
  name: string;
  description?: string | null;
  inputSchema?: unknown;
  _meta?: Record<string, unknown> | null;
};

export type AntigravityToolBudgetMeasurement = {
  totalCount: number;
  eagerCount: number;
  lazyCount: number;
  eagerBytes: number;
  lazyBytes: number;
  eagerTokens: number;
  lazyTokens: number;
  totalTokens: number;
};

/**
 * Mirrors `agy 1.5.x`'s customization token estimator (`tokens.GetToolTokenGroups`
 * + `tokens.GetMcpToolsForTokenCounting` + `EstimateTokenCounter.GetTokenCount`:
 * `ceil(utf8Bytes / 3)`).
 */
export function measureAntigravityToolTokens(
  tools: readonly AntigravityMeasuredTool[],
  options?: {
    serverName?: string;
    forceAllEager?: boolean;
  },
): AntigravityToolBudgetMeasurement {
  const serverName = options?.serverName ?? CTO_MCP_SERVER_NAME;
  const forceAllEager = options?.forceAllEager === true;
  let eagerCount = 0;
  let lazyCount = 0;
  let eagerBytes = 0;
  let lazyBytes = 0;
  let eagerTokens = 0;
  let lazyTokens = 0;

  for (const tool of tools) {
    const wrappedName = `mcp_${serverName}_${tool.name}`;
    const isEager = forceAllEager || tool._meta?.[ANTIGRAVITY_ALWAYS_LOAD_META_KEY] === true;
    if (isEager) {
      const description = `This is a tool from the ${serverName} MCP server.\n${tool.description ?? ""}`;
      const schemaJson = JSON.stringify(tool.inputSchema ?? {});
      const bytes = Buffer.byteLength(`${wrappedName}\n${description}\n${schemaJson}`, "utf8");
      eagerCount += 1;
      eagerBytes += bytes;
      eagerTokens += Math.ceil(bytes / 3);
    } else {
      const bytes = Buffer.byteLength(`${wrappedName}\n\n`, "utf8");
      lazyCount += 1;
      lazyBytes += bytes;
      lazyTokens += Math.ceil(bytes / 3);
    }
  }

  return {
    totalCount: tools.length,
    eagerCount,
    lazyCount,
    eagerBytes,
    lazyBytes,
    eagerTokens,
    lazyTokens,
    totalTokens: eagerTokens + lazyTokens,
  };
}
