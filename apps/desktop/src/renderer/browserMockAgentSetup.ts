/**
 * `?mockAgentSetup=1`: the previewed machine has no agent yet. Picking a model
 * (or mentioning one) starts that agent's made-up download, as the host does
 * for `ai.pinnedToolStatus` with `picked`, and a message sent meanwhile waits
 * on it with "Initializing <Agent>…" and a percentage. `=unknown` gives no
 * size, so no percentage. `&mockAgentSetupSeconds=<n>` sets the length (30).
 */
import { AGENT_DOWNLOAD_NOTICE_STATUS } from "../shared/chatTranscript";
import { modelMentionHarnessLabel } from "../shared/modelMentions";
import type { PinnedProviderToolStatus, PinnedToolStatusArgs } from "../shared/types/config";

const TOTAL_BYTES = 212 * 1024 * 1024;

// Read once: the app routes away from the first URL and drops its query.
const params = typeof window === "undefined" ? new URLSearchParams() : new URLSearchParams(window.location.search);
const mode = params.get("mockAgentSetup");
const setupMs = (Number(params.get("mockAgentSetupSeconds")) || 30) * 1_000;
const startedAt = new Map<string, number>();

/** The provider's made-up status; undefined when the switch is off. */
export function browserMockAgentSetupStatus(args: PinnedToolStatusArgs): PinnedProviderToolStatus | undefined {
  if (!mode) return undefined;
  if (args.picked && !startedAt.has(args.provider)) startedAt.set(args.provider, Date.now());
  const since = startedAt.get(args.provider);
  const done = since === undefined ? 0 : Math.min(1, (Date.now() - since) / setupMs);
  const downloading = since !== undefined && done < 1;
  const sized = downloading && mode !== "unknown";
  return {
    provider: args.provider,
    tool: args.provider,
    label: modelMentionHarnessLabel(args.provider),
    state: done === 1 ? "ready" : downloading ? "downloading" : "missing",
    version: "1.0.0",
    runningVersion: done === 1 ? "1.0.0" : null,
    downloading,
    receivedBytes: sized ? Math.round(TOTAL_BYTES * done) : null,
    totalBytes: sized ? TOTAL_BYTES : null,
    errorKind: null,
    failureReason: null,
    message: null,
    fetchAllowed: true,
  };
}

/** A send: says that the turn waits for the agent, and runs `start` when it is there. False when the switch is off. */
export function browserMockAwaitAgentSetup(
  provider: string,
  emit: (event: Record<string, unknown>) => void,
  start: () => void,
): boolean {
  if (!mode) return false;
  browserMockAgentSetupStatus({ provider, picked: true });
  const leftMs = (startedAt.get(provider) ?? 0) + setupMs - Date.now();
  if (leftMs <= 0) return false;
  emit({ type: "status", turnStatus: "started" });
  emit({
    type: "system_notice",
    noticeKind: "info",
    status: AGENT_DOWNLOAD_NOTICE_STATUS,
    message: `Initializing ${modelMentionHarnessLabel(provider)}`,
  });
  setTimeout(start, leftMs);
  return true;
}
