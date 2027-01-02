import { ipcMain } from "electron";
import { IPC } from "../../../shared/ipc";
import {
  normalizeReplaySessionId,
  type ProductAnalyticsReplayConfigResult,
} from "../../../shared/types/productAnalytics";
import { isInternalInstall } from "../../sentry/priorOptOut";
import { isTrustedAdeRendererSenderOrWarn } from "../ipc/trustedRendererSender";
import { resolveProductAnalyticsEndpoint, type ProductAnalyticsService } from "./productAnalyticsService";

const DEFAULT_LOCK_RETRY_DELAYS_MS = [25, 75, 150] as const;

/**
 * Hands this desktop window what it needs to record a session replay
 * (`renderer/lib/sessionReplay.ts`), `{ busy: true }` when analytics consent is
 * on but the state lock is held by another writer, or null while analytics is
 * off.
 *
 * No remote pin: a replay records the window of THIS desktop app under this
 * computer's analytics consent, so it is never about a chat, lane, session or
 * another machine. It is an IPC and not a runtime action on purpose, so the
 * hosted web client, the phone and the CLI never receive it.
 */
export function registerSessionReplayIpc(args: {
  analytics: Pick<ProductAnalyticsService, "getDistinctId" | "setReplaySessionId">;
  appVersion: string;
  releaseChannel: string;
  logger: { warn: (event: string, data: Record<string, unknown>) => void };
  retryDelaysMs?: readonly number[];
}): void {
  let activeSenderId: number | null = null;
  const watchedSenders = new Set<number>();

  ipcMain.handle(IPC.analyticsGetReplayConfig, async (event): Promise<ProductAnalyticsReplayConfigResult> => {
    if (!isTrustedAdeRendererSenderOrWarn(event, args.logger, IPC.analyticsGetReplayConfig)) return null;
    // Null unless events are being sent: analytics off, DO_NOT_TRACK, or an
    // unconfigured build all answer null here.
    // ADE's own machines are never recorded. The project's linked recording
    // flag also skips internal accounts once signed in; the install marker
    // covers a machine before sign-in.
    if (isInternalInstall()) return null;
    const endpoint = resolveProductAnalyticsEndpoint();
    if (!endpoint) return null;
    const retryDelays = args.retryDelaysMs ?? DEFAULT_LOCK_RETRY_DELAYS_MS;
    for (let attempt = 0; attempt <= retryDelays.length; attempt += 1) {
      let busy = false;
      const distinctId = args.analytics.getDistinctId(() => { busy = true; });
      if (distinctId) {
        return {
          projectToken: endpoint.token,
          apiHost: endpoint.host,
          distinctId,
          appVersion: args.appVersion,
          releaseChannel: args.releaseChannel,
        };
      }
      if (!busy) return null;
      if (attempt < retryDelays.length) {
        await new Promise<void>((resolve) => {
          const timer = setTimeout(resolve, retryDelays[attempt]!);
          timer.unref?.();
        });
        if (event.sender.isDestroyed() || isInternalInstall()) return null;
      }
    }
    return { busy: true };
  });

  ipcMain.handle(IPC.analyticsSetReplaySessionId, async (event, rawSessionId: unknown): Promise<void> => {
    if (!isTrustedAdeRendererSenderOrWarn(event, args.logger, IPC.analyticsSetReplaySessionId)) return;
    const senderId = event.sender.id;
    const sessionId = isInternalInstall() ? null : normalizeReplaySessionId(rawSessionId);
    if (!sessionId) {
      if (activeSenderId === null || activeSenderId === senderId) {
        activeSenderId = null;
        args.analytics.setReplaySessionId(null);
      }
      return;
    }
    activeSenderId = senderId;
    args.analytics.setReplaySessionId(sessionId);
    if (!watchedSenders.has(senderId)) {
      watchedSenders.add(senderId);
      event.sender.once("destroyed", () => {
        watchedSenders.delete(senderId);
        if (activeSenderId === senderId) {
          activeSenderId = null;
          args.analytics.setReplaySessionId(null);
        }
      });
    }
  });
}

/**
 * The origins a recording talks to, for the renderer's `connect-src`: the
 * capture host (recordings go to `/s/`) and, for PostHog Cloud, its assets
 * host (the project's replay settings come from `/array/<token>/config`
 * there). Empty in a build with no PostHog token.
 */
export function sessionReplayConnectSources(): string[] {
  const endpoint = resolveProductAnalyticsEndpoint();
  if (!endpoint) return [];
  const sources = [endpoint.host];
  const cloud = /^https:\/\/(us|eu)\.i\.posthog\.com$/i.exec(endpoint.host);
  if (cloud) sources.push(`https://${cloud[1]!.toLowerCase()}-assets.i.posthog.com`);
  return sources;
}
