/**
 * What `appControlSyncStream` sends to a client: frames, window lists and logs,
 * without URL tokens.
 */

import type {
  AppControlDiagnostics,
  AppControlScreencastFrame,
  AppControlWindowsResult,
} from "../../../../desktop/src/shared/types/appControl";
import type {
  SyncAppControlLogsResult,
  SyncAppControlStreamFramePayload,
  SyncAppControlWindowsResult,
} from "../../../../desktop/src/shared/types/sync";
import type { AppControlSyncSource, Subscription } from "./appControlSyncStreamTypes";

/** Entries one `logs` read returns, newest last, and the longest message kept. */
const APP_CONTROL_LOGS_MAX_CONSOLE = 100;
const APP_CONTROL_LOGS_MAX_NETWORK = 40;
const APP_CONTROL_LOGS_MAX_MESSAGE = 2_000;
const APP_CONTROL_LOGS_MAX_URL = 300;

/** One frame as its subscriber receives it. `ackId` is set only for a viewer that sends receipts. */
export function toFramePayload(
  subscription: Pick<Subscription, "subscriptionId" | "laneId" | "seq">,
  frame: AppControlScreencastFrame,
  ackId: number | undefined,
): SyncAppControlStreamFramePayload {
  return {
    subscriptionId: subscription.subscriptionId,
    laneId: subscription.laneId,
    seq: subscription.seq,
    ...(ackId !== undefined ? { ackId } : {}),
    sessionId: frame.sessionId,
    cdpTargetId: frame.cdpTargetId ?? null,
    mimeType: frame.mimeType,
    data: frame.data,
    width: frame.width,
    height: frame.height,
    scale: frame.scale,
    ...(frame.viewportWidth != null ? { viewportWidth: frame.viewportWidth } : {}),
    ...(frame.viewportHeight != null ? { viewportHeight: frame.viewportHeight } : {}),
    ...(frame.devicePixelRatio != null ? { devicePixelRatio: frame.devicePixelRatio } : {}),
    ...(frame.scaleX != null ? { scaleX: frame.scaleX } : {}),
    ...(frame.scaleY != null ? { scaleY: frame.scaleY } : {}),
    capturedAt: frame.capturedAt,
  };
}

/** A script location as a short `file.js:12`, never a whole URL with its query. */
function shortSource(sourceId: string | null, line: number | null): string | null {
  if (!sourceId) return null;
  const withoutQuery = sourceId.split(/[?#]/)[0] ?? sourceId;
  const name = withoutQuery.split("/").filter(Boolean).at(-1) ?? withoutQuery;
  const clipped = name.slice(0, 120);
  return line != null ? `${clipped}:${line}` : clipped;
}

function clip(value: string, max: number): string {
  return value.length > max ? `${value.slice(0, max - 1)}…` : value;
}

/** A request URL without its query or fragment, which can carry tokens. */
function safeUrl(url: string): string {
  return clip(url.split(/[?#]/)[0] ?? url, APP_CONTROL_LOGS_MAX_URL);
}

/** The `appControl.windows` and `appControl.switchWindow` reply. A failed size read only leaves the sizes out. */
export async function windowsReply(
  source: AppControlSyncSource,
  target: { laneId: string; sessionId: string },
  result: AppControlWindowsResult,
): Promise<SyncAppControlWindowsResult> {
  const pageSize = source.resizeWindow ? await source.pageSize?.(target).catch(() => undefined) : undefined;
  return {
    sessionId: target.sessionId,
    activeTargetId: result.activeTargetId ?? null,
    windows: result.windows
      .filter((window) => window.type === "page")
      .map((window) => ({
        id: window.id,
        title: window.title ? clip(window.title, 200) : null,
        active: window.id === result.activeTargetId,
      })),
    ...(pageSize ? { pageSize } : {}),
  };
}

/** The `appControl.logs` reply. */
export function logsReply(diagnostics: AppControlDiagnostics): SyncAppControlLogsResult {
  return {
    capturedAt: diagnostics.capturedAt,
    pendingRequestCount: diagnostics.pendingRequestCount,
    console: diagnostics.console.slice(-APP_CONTROL_LOGS_MAX_CONSOLE).map((entry) => ({
      level: entry.level,
      message: clip(entry.message, APP_CONTROL_LOGS_MAX_MESSAGE),
      source: shortSource(entry.sourceId, entry.line),
      timestamp: entry.timestamp,
    })),
    network: diagnostics.network
      .filter((entry) => entry.error || (entry.statusCode != null && entry.statusCode >= 400))
      .slice(-APP_CONTROL_LOGS_MAX_NETWORK)
      .map((entry) => ({
        url: safeUrl(entry.url),
        method: entry.method,
        statusCode: entry.statusCode,
        error: entry.error ? clip(entry.error, 300) : null,
        durationMs: entry.durationMs,
        endedAt: entry.endedAt,
      })),
  };
}
