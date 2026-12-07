import React, { lazy, Suspense } from "react";
import type { AgentCardComposer as AgentCardComposerType } from "./AgentCardComposer";

const McpServerRequestComposerInner = lazy(() =>
  import("./McpServerCard").then((m) => ({ default: m.McpServerRequestComposer })),
);
const McpServerRequestReceiptInner = lazy(() =>
  import("./McpServerCard").then((m) => ({ default: m.McpServerRequestReceipt })),
);

type ComposerProps = React.ComponentPropsWithoutRef<typeof import("./McpServerCard").McpServerRequestComposer>;
type ReceiptProps = React.ComponentPropsWithoutRef<typeof import("./McpServerCard").McpServerRequestReceipt>;

/**
 * Lazy wrappers for the agent-raised MCP server cards.
 * Keeps `mcpCatalogueEntries.ts` (132 KB) out of `AgentChatPane`, `Work`,
 * `Bots`, and `CTO` until a chat actually displays an MCP server request.
 */
export function McpServerRequestComposer(props: ComposerProps) {
  return (
    <Suspense fallback={null}>
      <McpServerRequestComposerInner {...props} />
    </Suspense>
  );
}

export function McpServerRequestReceipt(props: ReceiptProps) {
  return (
    <Suspense fallback={null}>
      <McpServerRequestReceiptInner {...props} />
    </Suspense>
  );
}

const AgentCardComposerInner = lazy(() =>
  import("./AgentCardComposer").then((m) => ({ default: m.AgentCardComposer })),
);
type AgentCardComposerProps = React.ComponentPropsWithoutRef<typeof AgentCardComposerType>;

/** The agent card (`AgentCardComposer`): approvals, MCP sign-in links, and asks with no fields; it reads the MCP catalogue for a server's brand. */
export function AgentCardComposer(props: AgentCardComposerProps) {
  return (
    <Suspense fallback={null}>
      <AgentCardComposerInner {...props} />
    </Suspense>
  );
}
