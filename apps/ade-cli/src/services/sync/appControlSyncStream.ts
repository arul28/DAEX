/**
 * The App Control live view for sync clients (phone and hosted web client).
 *
 * App Control already receives a CDP screencast for the desktop's own live
 * view: JPEG frames, emitted as `{ type: "frame" }` service events. This module
 * forwards those frames to sync subscribers, keyed by lane. It never starts or
 * stops the screencast and never encodes anything.
 *
 * Every subscription is throttled on its own:
 * - at most `maxFps` frames a second (10 by default, a client may ask for less);
 * - at most `maxBytesPerSecond` of base64 per rolling second;
 * - only the newest frame is kept. A frame that cannot go out now (rate, byte
 *   budget, or a socket over `pendingLimitBytes`) waits in a single slot and is
 *   replaced by any newer frame. Nothing queues.
 *
 * A pending frame is always delivered once the throttle allows it, so a still
 * app (CDP sends frames only when the page repaints) ends on its real last
 * picture rather than on whatever frame happened to fit the budget.
 *
 * Per lane: frames are matched to a lane by `event.laneId`, then
 * `event.frame.laneId`, then the session id → lane map this module builds from
 * session events and status reads. That covers both the single-session service
 * (frames carry only `sessionId`) and the per-lane service (frames carry
 * `laneId`).
 *
 * When no subscription is live, a frame costs one map write: the newest frame
 * per lane is kept by reference so a new viewer sees a picture at once.
 *
 * `input` lets a paired controller act on the app it is watching. It is tied to
 * the caller's own live subscription and to the view it last received, so a
 * stale picture, another lane or a closed connection reaches nothing.
 */

import type {
  AppControlInspectPointArgs,
  AppControlInspectResult,
  AppControlSession,
} from "../../../../desktop/src/shared/types/appControl";
import type {
  SyncAppControlLogsResult,
  SyncAppControlResizeWindowResult,
  SyncAppControlStatus,
  SyncAppControlStreamEndedPayload,
  SyncAppControlStreamSubscribeResult,
  SyncAppControlWindowsResult,
} from "../../../../desktop/src/shared/types/sync";
import {
  controlCapabilities,
  dispatchInputEvent,
  finiteNumber,
  frameView,
  invalidInput,
  parseInputEvent,
  sameView,
} from "./appControlSyncStreamInput";
import {
  APP_CONTROL_SYNC_STREAM_ACK_TIMEOUT_MS,
  APP_CONTROL_SYNC_STREAM_FRAME_ENVELOPE_OVERHEAD_BYTES,
  APP_CONTROL_SYNC_STREAM_MIN_PENDING_LIMIT_BYTES,
  APP_CONTROL_SYNC_STREAM_PENDING_LIMIT_BYTES,
  createAppControlConnectionPacer,
} from "./appControlSyncStreamPacing";
import { logsReply, toFramePayload, windowsReply } from "./appControlSyncStreamReplies";
import { cleanId, laneSession, statusSessions, toSyncAppControlSession } from "./appControlSyncStreamSessions";
import {
  APP_CONTROL_INPUT_NOT_CONNECTED_CODE,
  APP_CONTROL_INPUT_STALE_VIEW_CODE,
  APP_CONTROL_STREAM_SUBSCRIPTION_ID_TOO_LONG_CODE,
  APP_CONTROL_STREAM_SUBSCRIPTION_LIMIT_CODE,
  APP_CONTROL_SYNC_STREAM_DEFAULT_MAX_FPS,
  APP_CONTROL_SYNC_STREAM_LIVE_WINDOW_MS,
  APP_CONTROL_SYNC_STREAM_MAX_BYTES_PER_SECOND,
  APP_CONTROL_SYNC_STREAM_MAX_SUBSCRIPTION_ID_LENGTH,
  APP_CONTROL_SYNC_STREAM_MAX_SUBSCRIPTIONS_PER_CONNECTION,
  APP_CONTROL_SYNC_STREAM_MAX_SUBSCRIPTIONS_PER_CONNECTION_LANE,
  AppControlSyncStreamError,
  type AppControlFrameEvent,
  type AppControlSyncControlArgs,
  type AppControlSyncInputArgs,
  type AppControlSyncResizeArgs,
  type AppControlSyncStatusSource,
  type AppControlSyncStreamDeps,
  type AppControlSyncStreamSubscribeArgs,
  type ConnectionState,
  type LaneFrame,
  type Subscription,
} from "./appControlSyncStreamTypes";

export {
  APP_CONTROL_SYNC_STREAM_ACK_TIMEOUT_MS,
  APP_CONTROL_SYNC_STREAM_MIN_PENDING_LIMIT_BYTES,
  APP_CONTROL_SYNC_STREAM_PENDING_LIMIT_BYTES,
};
export {
  APP_CONTROL_INPUT_INVALID_CODE,
  APP_CONTROL_INPUT_NOT_CONNECTED_CODE,
  APP_CONTROL_INPUT_STALE_VIEW_CODE,
  APP_CONTROL_STREAM_SUBSCRIPTION_ID_TOO_LONG_CODE,
  APP_CONTROL_STREAM_SUBSCRIPTION_LIMIT_CODE,
  APP_CONTROL_SYNC_CONNECTION_ACTIONS,
  APP_CONTROL_SYNC_STREAM_DEFAULT_MAX_FPS,
  APP_CONTROL_SYNC_STREAM_LIVE_WINDOW_MS,
  APP_CONTROL_SYNC_STREAM_MAX_BYTES_PER_SECOND,
  APP_CONTROL_SYNC_STREAM_MAX_SUBSCRIPTION_ID_LENGTH,
  APP_CONTROL_SYNC_STREAM_MAX_SUBSCRIPTIONS_PER_CONNECTION,
  APP_CONTROL_SYNC_STREAM_MAX_SUBSCRIPTIONS_PER_CONNECTION_LANE,
  AppControlSyncStreamError,
} from "./appControlSyncStreamTypes";
export type {
  AppControlSyncControlArgs,
  AppControlSyncInputArgs,
  AppControlSyncResizeArgs,
  AppControlSyncSource,
  AppControlSyncStatusSource,
  AppControlSyncStreamDeps,
  AppControlSyncStreamSink,
  AppControlSyncStreamSubscribeArgs,
} from "./appControlSyncStreamTypes";
export { appControlEventsFromRuntimeBuffer, toSyncAppControlSession } from "./appControlSyncStreamSessions";

/** This module's name in the service's frame-demand registry. */
const APP_CONTROL_SYNC_STREAM_DEMAND_SOURCE = "sync-stream";

/**
 * A subscription id is the client's own name for its stream, so it is only
 * unique on the connection that chose it. Keying by both means one viewer can
 * never end or replace another viewer's stream by reusing its id.
 */
function subscriptionKey(connectionId: string, subscriptionId: string): string {
  return `${connectionId}\u0000${subscriptionId}`;
}

function clampFps(value: number | null | undefined): number {
  if (typeof value !== "number" || !Number.isFinite(value)) return APP_CONTROL_SYNC_STREAM_DEFAULT_MAX_FPS;
  return Math.max(1, Math.min(APP_CONTROL_SYNC_STREAM_DEFAULT_MAX_FPS, Math.floor(value)));
}

export function createAppControlSyncStream(deps: AppControlSyncStreamDeps) {
  const now = deps.now ?? (() => Date.now());
  const setTimer = deps.setTimer ?? ((callback: () => void, ms: number) => {
    const handle = setTimeout(callback, ms);
    handle.unref?.();
    return handle;
  });
  const clearTimer = deps.clearTimer ?? ((handle: unknown) => clearTimeout(handle as ReturnType<typeof setTimeout>));
  const maxBytesPerSecond = Math.max(1, deps.maxBytesPerSecond ?? APP_CONTROL_SYNC_STREAM_MAX_BYTES_PER_SECOND);
  const pendingLimitBytes = Math.max(0, deps.pendingLimitBytes ?? APP_CONTROL_SYNC_STREAM_PENDING_LIMIT_BYTES);
  const minPendingLimitBytes = Math.min(pendingLimitBytes, APP_CONTROL_SYNC_STREAM_MIN_PENDING_LIMIT_BYTES);
  const ackTimeoutMs = Math.max(1, deps.ackTimeoutMs ?? APP_CONTROL_SYNC_STREAM_ACK_TIMEOUT_MS);

  const subscriptions = new Map<string, Subscription>();
  const subscriptionsByLane = new Map<string, Set<Subscription>>();
  const connections = new Map<string, ConnectionState>();
  let nextAckId = 1;
  let lastDemandedLanesKey: string | null = null;
  const reportFrameDemand = (): void => {
    const laneIds = [...subscriptionsByLane]
      .filter(([, laneSubs]) => [...laneSubs].some((subscription) => subscription.pictures))
      .map(([laneId]) => laneId)
      .sort();
    const key = laneIds.join("\u0000");
    if (key === lastDemandedLanesKey) return;
    lastDemandedLanesKey = key;
    deps.source.setFrameDemand?.(APP_CONTROL_SYNC_STREAM_DEMAND_SOURCE, laneIds);
  };

  function getOrCreateConnection(connectionId: string): ConnectionState {
    let conn = connections.get(connectionId);
    if (!conn) {
      conn = {
        pacer: createAppControlConnectionPacer({
          pendingLimitBytes,
          minPendingLimitBytes,
          ackTimeoutMs,
        }),
        subscriptions: new Set(),
      };
      connections.set(connectionId, conn);
    }
    return conn;
  }

  function isReadyForByteAndRateBudget(subscription: Subscription, nowMs: number): boolean {
    if (!subscription.pending || subscription.ended) return false;
    if (subscription.lastSentAtMs != null && subscription.lastSentAtMs + subscription.minIntervalMs > nowMs) {
      return false;
    }
    const windowBytes = nowMs - subscription.windowStartedAtMs >= 1_000 ? 0 : subscription.windowBytes;
    const bytes = subscription.pending.data.length;
    if (windowBytes > 0 && windowBytes + bytes > maxBytesPerSecond) return false;
    if (subscription.acknowledgements) {
      const wireBytes = bytes + APP_CONTROL_SYNC_STREAM_FRAME_ENVELOPE_OVERHEAD_BYTES;
      if (!subscription.connection.pacer.canAdmitAckFrame(wireBytes, nowMs)) return false;
    }
    return true;
  }

  /**
   * When multiple subscriptions share one sync socket (e.g., 4-lane grid or
   * reconnect overlap), pick the ready subscriber that has waited longest since
   * its last frame so fast-arriving lanes cannot phase-lock and starve siblings.
   */
  function pickFairestReadySubscriber(candidate: Subscription, nowMs: number): Subscription {
    const conn = candidate.connection;
    if (conn.subscriptions.size <= 1) return candidate;
    let winner = candidate;
    let winnerLastSent = candidate.lastSentAtMs ?? -Infinity;
    for (const sibling of conn.subscriptions) {
      if (sibling === candidate || !isReadyForByteAndRateBudget(sibling, nowMs)) continue;
      const siblingLastSent = sibling.lastSentAtMs ?? -Infinity;
      if (siblingLastSent < winnerLastSent) {
        winner = sibling;
        winnerLastSent = siblingLastSent;
      }
    }
    return winner;
  }
  /**
   * Subscribe calls still awaiting the status read. An unsubscribe or a
   * socket close that lands meanwhile marks the entry cancelled, so the call
   * does not register a subscription nobody will ever release.
   */
  const pendingSubscribes = new Set<{ key: string; connectionId: string; laneId: string; cancelled: boolean }>();
  /** sessionId → laneId, learned from session events and status reads. */
  const sessionLanes = new Map<string, string>();
  /** laneId → newest frame, kept by reference. */
  const latestFrames = new Map<string, LaneFrame>();
  let disposed = false;

  function learnSession(session: AppControlSession | null | undefined): void {
    if (!session) return;
    const laneId = cleanId(session.laneId);
    if (laneId) sessionLanes.set(session.id, laneId);
  }

  function forgetSession(session: AppControlSession | null | undefined): void {
    if (!session) return;
    const laneId = sessionLanes.get(session.id) ?? cleanId(session.laneId);
    sessionLanes.delete(session.id);
    // The lane's last picture belongs to the app that just went away.
    if (laneId && latestFrames.get(laneId)?.frame.sessionId === session.id) latestFrames.delete(laneId);
  }

  function frameLaneId(event: AppControlFrameEvent): string | null {
    return cleanId(event.laneId)
      ?? cleanId(event.frame.laneId)
      ?? sessionLanes.get(event.frame.sessionId)
      ?? null;
  }

  const eventUnsubscribe = deps.source.subscribeEvents((event) => {
    if (disposed) return;
    switch (event.type) {
      case "session-started":
        learnSession(event.session);
        return;
      case "session-updated":
        learnSession(event.session);
        return;
      case "session-stopped":
        forgetSession(event.previousSession);
        return;
      case "frame": {
        const frameEvent = event as AppControlFrameEvent;
        const laneId = frameLaneId(frameEvent);
        if (!laneId) return;
        latestFrames.set(laneId, { frame: frameEvent.frame, receivedAtMs: now() });
        const laneSubs = subscriptionsByLane.get(laneId);
        if (!laneSubs || laneSubs.size === 0) return;
        for (const subscription of [...laneSubs]) {
          if (subscription.ended || !subscription.pictures) continue;
          if (subscription.pending !== null) subscription.droppedFrames += 1;
          subscription.pending = frameEvent.frame;
          // If a rate, byte-budget, or backpressure retry timer is already
          // armed, simply replace the single pending slot (latest-frame-wins)
          // instead of spinning `pendingBytes()` and `drain.observe()` at
          // 60-120 Hz.
          if (subscription.timer === null) flush(subscription);
        }
        return;
      }
      default:
        return;
    }
  });

  function cancelTimer(subscription: Subscription): void {
    if (subscription.timer == null) return;
    clearTimer(subscription.timer);
    subscription.timer = null;
  }

  function schedule(subscription: Subscription, delayMs: number): void {
    if (subscription.timer != null || subscription.ended) return;
    subscription.timer = setTimer(() => {
      subscription.timer = null;
      flush(subscription);
    }, Math.max(1, Math.ceil(delayMs)));
  }

  function flushReadySubscribersForConnection(conn: ConnectionState): void {
    if (disposed || conn.subscriptions.size === 0) return;
    const maxTurns = conn.subscriptions.size;
    for (let turn = 0; turn < maxTurns; turn += 1) {
      if (disposed || conn.subscriptions.size === 0) return;
      const nowMs = now();
      let ready: Subscription | null = null;
      let fallbacks: Subscription[] | null = null;
      for (const sub of conn.subscriptions) {
        if (sub.ended || !sub.pending) continue;
        if (isReadyForByteAndRateBudget(sub, nowMs)) {
          ready = sub;
          break;
        }
        (fallbacks ??= []).push(sub);
      }
      if (!ready) {
        if (fallbacks) {
          for (const fallback of fallbacks) {
            if (disposed || fallback.ended || !fallback.pending) continue;
            cancelTimer(fallback);
            flush(fallback);
          }
        }
        return;
      }
      cancelTimer(ready);
      const sent = flush(ready);
      if (!sent) return;
    }
  }

  function acknowledgeSubscription(subscription: Subscription, ackId: number): boolean {
    if (subscription.ended || disposed || !subscription.acknowledgements) return false;
    const nowMs = now();
    const conn = subscription.connection;
    if (!conn.pacer.acknowledge(subscription.key, ackId, nowMs)) return false;
    conn.pacer.observeDrain(subscription.sink.pendingBytes(), nowMs);
    flushReadySubscribersForConnection(conn);
    return true;
  }

  /** Sends the pending frame now if the throttle allows it, else waits. Returns true if a frame was sent. */
  function flush(initialSubscription: Subscription): boolean {
    if (initialSubscription.ended || disposed) return false;
    if (!initialSubscription.pending) return false;
    if (initialSubscription.sink.isClosed?.()) {
      endSubscription(initialSubscription, "connection_closed", undefined, { notify: false });
      return false;
    }
    const nowMs = now();
    if (initialSubscription.lastSentAtMs != null) {
      const waitMs = initialSubscription.lastSentAtMs + initialSubscription.minIntervalMs - nowMs;
      if (waitMs > 0) {
        schedule(initialSubscription, waitMs);
        return false;
      }
    }
    if (nowMs - initialSubscription.windowStartedAtMs >= 1_000) {
      initialSubscription.windowStartedAtMs = nowMs;
      initialSubscription.windowBytes = 0;
    }
    const initialBytes = initialSubscription.pending.data.length;
    // One frame larger than the whole budget still goes out on a fresh window;
    // otherwise a big screen would never be shown at all.
    if (initialSubscription.windowBytes > 0 && initialSubscription.windowBytes + initialBytes > maxBytesPerSecond) {
      schedule(initialSubscription, initialSubscription.windowStartedAtMs + 1_000 - nowMs);
      return false;
    }

    // Fair turn-taking across subscriptions sharing one connection.
    const subscription = pickFairestReadySubscriber(initialSubscription, nowMs);
    if (subscription !== initialSubscription) {
      if (subscription.sink.isClosed?.()) {
        endSubscription(subscription, "connection_closed", undefined, { notify: false });
        return flush(initialSubscription);
      }
      cancelTimer(subscription);
      if (nowMs - subscription.windowStartedAtMs >= 1_000) {
        subscription.windowStartedAtMs = nowMs;
        subscription.windowBytes = 0;
      }
    }

    const frame = subscription.pending;
    if (!frame) return false;
    const bytes = frame.data.length;
    const wireBytes = bytes + APP_CONTROL_SYNC_STREAM_FRAME_ENVELOPE_OVERHEAD_BYTES;
    const conn = subscription.connection;
    if (subscription.acknowledgements && !conn.pacer.canAdmitAckFrame(wireBytes, nowMs)) {
      // Waiting on an in-flight `appControl.streamAck`. Normal receipts wake
      // `flushReadySubscribersForConnection` directly; arm one deadline timer
      // so a lost receipt still recovers even on a still app.
      const deadlineMs = conn.pacer.nextAckDeadlineMs(nowMs);
      if (deadlineMs !== null) {
        schedule(subscription, deadlineMs);
        if (subscription !== initialSubscription && !initialSubscription.ended && initialSubscription.pending) {
          schedule(initialSubscription, deadlineMs);
        }
      }
      return false;
    }
    const currentPending = subscription.sink.pendingBytes();
    conn.pacer.observeDrain(currentPending, nowMs);
    const effectiveLimit = conn.pacer.effectivePendingLimit(currentPending);
    if (currentPending > effectiveLimit || (currentPending > 0 && currentPending + bytes > effectiveLimit)) {
      // The socket is behind. Keep only this frame and look again once it
      // has had time to drain.
      const retryMs = conn.pacer.backpressureRetryDelayMs(subscription.minIntervalMs, currentPending, effectiveLimit, bytes);
      schedule(subscription, retryMs);
      if (subscription !== initialSubscription && !initialSubscription.ended && initialSubscription.pending) {
        schedule(initialSubscription, retryMs);
      }
      return false;
    }
    const ackId = subscription.acknowledgements ? nextAckId++ : undefined;
    const payload = toFramePayload(subscription, frame, ackId);
    let delivered: boolean;
    try {
      delivered = subscription.sink.sendFrame(payload) !== false;
    } catch (error) {
      // A throwing sink is a dead transport. End without notifying it.
      endSubscription(subscription, "error", error instanceof Error ? error.message : String(error), { notify: false });
      return false;
    }
    if (!delivered) {
      subscription.droppedFrames += 1;
      schedule(subscription, subscription.minIntervalMs);
      if (subscription !== initialSubscription && !initialSubscription.ended && initialSubscription.pending) {
        schedule(initialSubscription, initialSubscription.minIntervalMs);
      }
      return false;
    }
    if (ackId !== undefined) {
      conn.pacer.recordAckedSend(subscription.key, ackId, wireBytes, nowMs);
    }
    const view = frameView(frame);
    if (!subscription.view || !sameView(subscription.view, view)) {
      subscription.view = view;
      subscription.viewSinceSeq = subscription.seq;
    }
    subscription.seq += 1;
    subscription.sentFrames += 1;
    subscription.lastSentAtMs = nowMs;
    subscription.windowBytes += bytes;
    const postPending = subscription.sink.pendingBytes();
    conn.pacer.notePostSend(postPending, nowMs);
    // Only clear the slot if no newer frame replaced it during the send.
    if (subscription.pending === frame) subscription.pending = null;
    // If another subscriber yielded its turn to `subscription`, arm its retry
    // timer based on the post-send queue so it picks up right after this frame
    // (or on the ACK deadline when the ACK window is full).
    if (subscription !== initialSubscription && !initialSubscription.ended && initialSubscription.pending) {
      const nextBytes = initialSubscription.pending.data.length;
      const nextWireBytes = nextBytes + APP_CONTROL_SYNC_STREAM_FRAME_ENVELOPE_OVERHEAD_BYTES;
      if (!initialSubscription.acknowledgements || conn.pacer.canAdmitAckFrame(nextWireBytes, nowMs)) {
        const nextLimit = conn.pacer.effectivePendingLimit(postPending);
        const retryMs = postPending === 0 || postPending + nextBytes <= nextLimit
          ? 1
          : conn.pacer.backpressureRetryDelayMs(initialSubscription.minIntervalMs, postPending, nextLimit, nextBytes);
        schedule(initialSubscription, retryMs);
      } else {
        const deadlineMs = conn.pacer.nextAckDeadlineMs(nowMs);
        if (deadlineMs !== null) schedule(initialSubscription, deadlineMs);
      }
    }
    return true;
  }

  function endSubscription(
    subscription: Subscription,
    reason: SyncAppControlStreamEndedPayload["reason"],
    message: string | undefined,
    options: { notify: boolean },
  ): void {
    if (subscription.ended) return;
    subscription.ended = true;
    cancelTimer(subscription);
    subscription.pending = null;
    subscriptions.delete(subscription.key);
    const laneSubs = subscriptionsByLane.get(subscription.laneId);
    if (laneSubs) {
      laneSubs.delete(subscription);
      if (laneSubs.size === 0) subscriptionsByLane.delete(subscription.laneId);
    }
    if (subscription.unregisterAckHandler) {
      try {
        subscription.unregisterAckHandler();
      } catch {
        // Best-effort cleanup; peer close clears the peer's map anyway.
      }
      subscription.unregisterAckHandler = null;
    }
    const releasedInflightAcks = subscription.connection.pacer.releaseSubscription(subscription.key);
    subscription.connection.subscriptions.delete(subscription);
    if (subscription.connection.subscriptions.size === 0) {
      connections.delete(subscription.connectionId);
    } else if (releasedInflightAcks) {
      flushReadySubscribersForConnection(subscription.connection);
    }
    reportFrameDemand();
    if (options.notify) {
      try {
        subscription.sink.sendEnded({
          subscriptionId: subscription.subscriptionId,
          reason,
          ...(message ? { message } : {}),
        });
      } catch (error) {
        deps.logger.debug("app_control.sync_stream_ended_send_failed", {
          subscriptionId: subscription.subscriptionId,
          error: error instanceof Error ? error.message : String(error),
        });
      }
    }
    deps.logger.debug("app_control.sync_stream_ended", {
      subscriptionId: subscription.subscriptionId,
      laneId: subscription.laneId,
      reason,
      sentFrames: subscription.sentFrames,
      droppedFrames: subscription.droppedFrames,
    });
  }

  /**
   * Live subscriptions this connection holds, on one lane or (laneId null)
   * across all lanes. With `includePending`, in-flight subscribe calls count
   * too; the re-check after the await leaves them out, since each one
   * re-checks for itself when it lands.
   */
  function connectionSubscriptionCount(
    connectionId: string,
    laneId: string | null,
    options: { includePending: boolean },
  ): number {
    let count = 0;
    for (const subscription of subscriptions.values()) {
      if (subscription.connectionId !== connectionId) continue;
      if (laneId === null || subscription.laneId === laneId) count += 1;
    }
    if (options.includePending) {
      for (const entry of pendingSubscribes) {
        if (entry.cancelled || entry.connectionId !== connectionId) continue;
        if (laneId === null || entry.laneId === laneId) count += 1;
      }
    }
    return count;
  }

  function assertUnderSubscriptionLimits(
    connectionId: string,
    laneId: string,
    options: { includePending: boolean },
  ): void {
    if (connectionSubscriptionCount(connectionId, laneId, options) >= APP_CONTROL_SYNC_STREAM_MAX_SUBSCRIPTIONS_PER_CONNECTION_LANE) {
      throw new AppControlSyncStreamError(
        APP_CONTROL_STREAM_SUBSCRIPTION_LIMIT_CODE,
        `appControl.streamSubscribe allows ${APP_CONTROL_SYNC_STREAM_MAX_SUBSCRIPTIONS_PER_CONNECTION_LANE} live subscriptions per connection per lane.`,
      );
    }
    if (connectionSubscriptionCount(connectionId, null, options) >= APP_CONTROL_SYNC_STREAM_MAX_SUBSCRIPTIONS_PER_CONNECTION) {
      throw new AppControlSyncStreamError(
        APP_CONTROL_STREAM_SUBSCRIPTION_LIMIT_CODE,
        `appControl.streamSubscribe allows ${APP_CONTROL_SYNC_STREAM_MAX_SUBSCRIPTIONS_PER_CONNECTION} live subscriptions per connection.`,
      );
    }
  }

  async function readStatus(
    laneId: string | null,
    chatSessionId: string | null = null,
  ): Promise<AppControlSyncStatusSource | null> {
    try {
      const status = await deps.source.getStatus(
        laneId || chatSessionId
          ? { ...(laneId ? { laneId } : {}), ...(chatSessionId ? { chatSessionId } : {}) }
          : undefined,
      );
      for (const session of statusSessions(status)) learnSession(session);
      return status ?? null;
    } catch (error) {
      deps.logger.debug("app_control.sync_stream_status_failed", {
        laneId,
        error: error instanceof Error ? error.message : String(error),
      });
      return null;
    }
  }

  function laneViewerCount(laneId: string): number {
    return subscriptionsByLane.get(laneId)?.size ?? 0;
  }

  function notConnected(): AppControlSyncStreamError {
    return new AppControlSyncStreamError(
      APP_CONTROL_INPUT_NOT_CONNECTED_CODE,
      "This viewer is no longer connected to the app.",
    );
  }

  /**
   * The caller's own live subscription on the lane, and the lane's connected
   * app session. With a `sessionId`, that session must be the one the person
   * saw. Fails closed: another connection's id, another lane, a closed socket,
   * an app that is not connected or a different app all reach nothing.
   */
  async function controlTarget(args: AppControlSyncControlArgs): Promise<{ subscription: Subscription; session: AppControlSession }> {
    const subscription = subscriptions.get(subscriptionKey(args.connectionId, args.subscriptionId));
    if (!subscription || subscription.laneId !== args.laneId) throw notConnected();
    const session = laneSession(await readStatus(subscription.laneId), subscription.laneId);
    // Checked after the read: the stream or the app can end while it runs.
    if (disposed || subscription.ended || subscription.sink.isClosed?.()) throw notConnected();
    if (!session || session.status !== "connected") throw notConnected();
    const sessionId = cleanId(args.sessionId);
    if (sessionId && session.id !== sessionId) throw notConnected();
    return { subscription, session };
  }

  /** Re-checked after another await, before an action that changes the app. */
  async function assertStillControlling(subscription: Subscription, sessionId: string): Promise<void> {
    const session = laneSession(await readStatus(subscription.laneId), subscription.laneId);
    if (disposed || subscription.ended || subscription.sink.isClosed?.()) throw notConnected();
    if (!session || session.status !== "connected" || session.id !== sessionId) throw notConnected();
  }

  return {
    /**
     * The lane's App Control state for a remote viewer. A chat id names the
     * chat's lane. With neither there is no session to show: a viewer watches
     * one lane at a time, like Mac Desktop and Apple, and never falls back to
     * some other lane's app.
     */
    async getStatus(args: { laneId?: string | null; chatSessionId?: string | null } = {}): Promise<SyncAppControlStatus> {
      const chatSessionId = cleanId(args.chatSessionId);
      const status = await readStatus(cleanId(args.laneId), chatSessionId);
      const laneId = cleanId(args.laneId) ?? cleanId(status?.laneId);
      const session = laneId ? laneSession(status, laneId) : null;
      const latest = laneId ? latestFrames.get(laneId) ?? null : null;
      const latestIsCurrent = Boolean(latest && session && latest.frame.sessionId === session.id);
      return {
        laneId,
        platform: status?.platform ?? process.platform,
        supported: status?.supported ?? false,
        session: toSyncAppControlSession(session),
        stream: {
          live: Boolean(latestIsCurrent && latest && now() - latest.receivedAtMs < APP_CONTROL_SYNC_STREAM_LIVE_WINDOW_MS),
          lastFrameAt: latestIsCurrent && latest ? latest.frame.capturedAt : null,
          width: latestIsCurrent && latest ? latest.frame.width : null,
          height: latestIsCurrent && latest ? latest.frame.height : null,
          viewerCount: laneId ? laneViewerCount(laneId) : 0,
        },
      };
    },

    /**
     * The element under one point of the lane's current frame, for a viewer
     * that froze the picture and is inspecting it. The host does the hit-test:
     * the phone has no DOM, and the frame it froze was captured at whatever
     * size the screencast cap allowed.
     *
     * `includeScreenshot` is forced off — a remote inspect needs no second
     * picture, and the viewer already holds the frame it tapped.
     */
    async inspectPoint(args: AppControlInspectPointArgs): Promise<AppControlInspectResult> {
      const laneId = cleanId(args.laneId);
      if (!laneId) throw new Error("appControl.inspectPoint requires laneId.");
      if (!deps.source.inspectPoint) {
        throw new Error("App Control inspect is not available in this runtime.");
      }
      return await deps.source.inspectPoint({
        ...args,
        laneId,
        includeScreenshot: false,
      });
    },

    /**
     * One input from a controller into the app it is watching.
     *
     * Every check fails closed: the calling connection must own the live
     * subscription, the lane must be the one it watches, the app session must
     * be the connected one, and the frame the person acted on must still show
     * the current window at its current size.
     */
    async input(args: AppControlSyncInputArgs): Promise<{ ok: true }> {
      const { click, scroll, typeText, dispatchKey, pointer } = deps.source;
      if (!click || !scroll || !typeText || !dispatchKey) {
        throw new Error("App Control input is not available in this runtime.");
      }
      const { subscription, session } = await controlTarget(args);
      const laneId = subscription.laneId;
      const view = subscription.view;
      const latest = latestFrames.get(laneId);
      const frameSeq = args.frameSeq;
      if (
        !view
        || view.sessionId !== session.id
        || (session.cdpTargetId && view.cdpTargetId !== session.cdpTargetId)
        || (latest && !sameView(view, frameView(latest.frame)))
        || typeof frameSeq !== "number"
        || !Number.isInteger(frameSeq)
        || frameSeq < subscription.viewSinceSeq
        || frameSeq >= subscription.seq
      ) {
        throw new AppControlSyncStreamError(APP_CONTROL_INPUT_STALE_VIEW_CODE, "The app changed since that picture.");
      }
      const event = parseInputEvent(args.event, view, { pointer: Boolean(pointer) });
      const target = { laneId, sessionId: session.id };
      await dispatchInputEvent({ click, scroll, typeText, dispatchKey, pointer }, target, event);
      return { ok: true };
    },

    /**
     * The watched app's windows. A read, but only for a caller with a live
     * subscription on the lane: the list names what the app has open.
     */
    async windows(args: AppControlSyncControlArgs): Promise<SyncAppControlWindowsResult> {
      const read = deps.source.windows;
      if (!read) throw new Error("App Control windows are not available in this runtime.");
      const { subscription, session } = await controlTarget({ ...args, sessionId: null });
      const target = { laneId: subscription.laneId, sessionId: session.id };
      return await windowsReply(deps.source, target, await read(target));
    },

    /**
     * Moves the session to another of the app's windows. The next frame shows
     * the new window, so input aimed at the old one is refused as stale.
     */
    async switchWindow(args: AppControlSyncControlArgs & { sessionId: string; targetId: string }): Promise<SyncAppControlWindowsResult> {
      const read = deps.source.windows;
      const change = deps.source.switchWindow;
      if (!read || !change) throw new Error("App Control window switching is not available in this runtime.");
      const { subscription, session } = await controlTarget(args);
      const target = { laneId: subscription.laneId, sessionId: session.id };
      const known = await read(target);
      const window = known.windows.find((candidate) => candidate.id === args.targetId && candidate.type === "page");
      if (!window) throw invalidInput("names a window the app does not have.");
      await assertStillControlling(subscription, session.id);
      return await windowsReply(deps.source, target, await change({ ...target, targetId: window.id }));
    },

    async reload(args: AppControlSyncControlArgs & { sessionId: string; ignoreCache?: unknown }): Promise<{ ok: true }> {
      const run = deps.source.reload;
      if (!run) throw new Error("App Control reload is not available in this runtime.");
      const { subscription, session } = await controlTarget(args);
      return await run({ laneId: subscription.laneId, sessionId: session.id, ignoreCache: args.ignoreCache === true });
    },

    /** The app page's size, from a preset the person picked, or back to its window's own. */
    async resizeWindow(args: AppControlSyncResizeArgs): Promise<SyncAppControlResizeWindowResult> {
      const run = deps.source.resizeWindow;
      if (!run) throw new Error("App Control window sizes are not available in this runtime.");
      const restore = args.restore === true;
      const width = finiteNumber(args.width);
      const height = finiteNumber(args.height);
      if (!restore && (width == null || height == null)) throw invalidInput("resize needs a width and a height, or restore.");
      const { subscription, session } = await controlTarget(args);
      // The size goes to the window the person saw, never to one the app was
      // switched to since. A viewer of live video names it: its subscription
      // brings no pictures to compare. `controlTarget` checked its app session.
      const seen = subscription.pictures
        ? subscription.view
        : { sessionId: session.id, cdpTargetId: cleanId(args.targetId) };
      const targetId = seen?.cdpTargetId ?? null;
      if (seen?.sessionId !== session.id || targetId !== (session.cdpTargetId ?? null)) {
        throw new AppControlSyncStreamError(APP_CONTROL_INPUT_STALE_VIEW_CODE, "The app changed since that picture.");
      }
      const result = await run({
        laneId: subscription.laneId,
        sessionId: session.id,
        targetId,
        ...(restore ? { restore: true } : { width, height }),
      });
      return { ok: true, width: result.width, height: result.height, resized: result.resized };
    },

    /**
     * The app's recent console messages and failed requests. Request URLs lose
     * their query, script locations are a file name and line, and messages are
     * clipped, so a log read is small and carries no URL tokens.
     */
    async logs(args: AppControlSyncControlArgs): Promise<SyncAppControlLogsResult> {
      const read = deps.source.diagnostics;
      if (!read) throw new Error("App Control logs are not available in this runtime.");
      const { subscription, session } = await controlTarget({ ...args, sessionId: null });
      const diagnostics = await read({ laneId: subscription.laneId, sessionId: session.id });
      return logsReply(diagnostics);
    },

    /**
     * Starts forwarding the lane's frames to this sink. Idempotent per
     * `subscriptionId` on the same connection. Subscribing to a lane with no
     * session is allowed: frames start when an app attaches there.
     */
    async subscribe(args: AppControlSyncStreamSubscribeArgs): Promise<SyncAppControlStreamSubscribeResult> {
      if (disposed) throw new Error("The App Control sync stream has been disposed.");
      const laneId = cleanId(args.laneId);
      const subscriptionId = cleanId(args.subscriptionId);
      if (!laneId) throw new Error("appControl.streamSubscribe requires laneId.");
      if (!subscriptionId) throw new Error("appControl.streamSubscribe requires subscriptionId.");
      if (subscriptionId.length > APP_CONTROL_SYNC_STREAM_MAX_SUBSCRIPTION_ID_LENGTH) {
        throw new AppControlSyncStreamError(
          APP_CONTROL_STREAM_SUBSCRIPTION_ID_TOO_LONG_CODE,
          `appControl.streamSubscribe subscriptionId is limited to ${APP_CONTROL_SYNC_STREAM_MAX_SUBSCRIPTION_ID_LENGTH} characters.`,
        );
      }
      const sink = args.sink;
      if (!sink) throw new Error("appControl.streamSubscribe requires a live sync connection.");
      const key = subscriptionKey(args.connectionId, subscriptionId);
      const existing = subscriptions.get(key);
      if (existing) {
        if (existing.laneId === laneId) return existing.result;
        endSubscription(existing, "connection_closed", undefined, { notify: false });
      }
      assertUnderSubscriptionLimits(args.connectionId, laneId, { includePending: true });
      if (sink.isClosed?.()) throw new Error("The sync connection closed before appControl.streamSubscribe finished.");
      const pendingEntry = { key, connectionId: args.connectionId, laneId, cancelled: false };
      pendingSubscribes.add(pendingEntry);
      let status: AppControlSyncStatusSource | null;
      try {
        status = await readStatus(laneId);
      } finally {
        pendingSubscribes.delete(pendingEntry);
      }
      if (disposed) throw new Error("The App Control sync stream has been disposed.");
      const session = laneSession(status, laneId);
      const latest = latestFrames.get(laneId) ?? null;
      const maxFps = clampFps(args.maxFps);
      const result: SyncAppControlStreamSubscribeResult = {
        ok: true,
        laneId,
        maxFps,
        session: toSyncAppControlSession(session),
        width: latest?.frame.width ?? null,
        height: latest?.frame.height ?? null,
        // Only where input can be sent at all; the phone reads it per subscription.
        ...(deps.source.click && deps.source.scroll && deps.source.typeText && deps.source.dispatchKey
          ? { control: controlCapabilities(deps.source) }
          : {}),
      };
      // A second subscribe with the same id can land while the status read was
      // in flight. The first one wins; this one hands back its result.
      const raced = subscriptions.get(key);
      if (raced && raced.laneId === laneId) return raced.result;
      if (raced) endSubscription(raced, "connection_closed", undefined, { notify: false });
      // An unsubscribe or a socket close landed while the status read was in
      // flight, or the socket is already gone: registering now would leak a
      // subscription nothing will ever release.
      if (pendingEntry.cancelled || sink.isClosed?.()) return result;
      assertUnderSubscriptionLimits(args.connectionId, laneId, { includePending: false });
      const connection = getOrCreateConnection(args.connectionId);
      const acknowledgements = args.acknowledgements === true;
      const subscription: Subscription = {
        key,
        subscriptionId,
        laneId,
        connectionId: args.connectionId,
        viewerLabel: cleanId(args.viewerLabel),
        pictures: args.pictures !== false,
        sink,
        result,
        minIntervalMs: 1_000 / maxFps,
        seq: 0,
        view: null,
        viewSinceSeq: 0,
        lastSentAtMs: null,
        windowStartedAtMs: now(),
        windowBytes: 0,
        pending: null,
        timer: null,
        connection,
        acknowledgements,
        unregisterAckHandler: null,
        sentFrames: 0,
        droppedFrames: 0,
        ended: false,
      };
      subscriptions.set(key, subscription);
      if (acknowledgements && sink.registerAckHandler) {
        subscription.unregisterAckHandler = sink.registerAckHandler(
          subscriptionId,
          (ackId) => acknowledgeSubscription(subscription, ackId),
        );
      }
      let laneSubs = subscriptionsByLane.get(laneId);
      if (!laneSubs) {
        laneSubs = new Set();
        subscriptionsByLane.set(laneId, laneSubs);
      }
      laneSubs.add(subscription);
      connection.subscriptions.add(subscription);
      reportFrameDemand();
      deps.logger.debug("app_control.sync_stream_subscribed", {
        subscriptionId,
        laneId,
        connectionId: args.connectionId,
        viewerLabel: subscription.viewerLabel,
        maxFps,
      });
      if (!subscription.pictures) return result;
      // The newest frame goes out on the next tick, after the command reply,
      // so the client has registered its handler for this subscription id.
      // A lane nobody was watching streamed nothing, so its cached frame can be
      // minutes old; a fresh capture replaces it when one can be taken.
      const latestUsable = latest
        && (!session || latest.frame.sessionId === session.id)
        && (now() - latest.receivedAtMs < APP_CONTROL_SYNC_STREAM_LIVE_WINDOW_MS || !deps.source.getLatestFrame);
      if (latest && latestUsable) {
        subscription.pending = latest.frame;
        schedule(subscription, 1);
      } else if (session && deps.source.getLatestFrame) {
        // No current picture (a still app, a lane that was paused, or frames
        // from before this module listened). Ask for one; it arrives as a frame
        // event.
        void Promise.resolve()
          .then(() => deps.source.getLatestFrame?.({ laneId }))
          .then((frame) => {
            if (!frame || subscription.ended || disposed || subscription.pending || subscription.sentFrames > 0) return;
            if (frame.sessionId !== session.id) return;
            subscription.pending = frame;
            schedule(subscription, 1);
          })
          .catch((error: unknown) => {
            deps.logger.debug("app_control.sync_stream_latest_frame_failed", {
              laneId,
              error: error instanceof Error ? error.message : String(error),
            });
          });
      }
      return result;
    },

    /**
     * Ends one of this connection's subscriptions. Safe for an id this process
     * never had, and a no-op for another connection's id: without the
     * connection that subscribed there is nothing this caller may end.
     */
    unsubscribe(subscriptionId: string, connectionId?: string | null): { ok: true } {
      const id = cleanId(subscriptionId);
      const subscription = id && connectionId ? subscriptions.get(subscriptionKey(connectionId, id)) : undefined;
      if (subscription) endSubscription(subscription, "unsubscribed", undefined, { notify: true });
      if (id && connectionId) {
        const key = subscriptionKey(connectionId, id);
        for (const entry of pendingSubscribes) {
          if (entry.key === key) entry.cancelled = true;
        }
      }
      return { ok: true };
    },

    /** Every subscription this sync connection owns is gone. */
    releaseConnection(connectionId: string): void {
      for (const entry of pendingSubscribes) {
        if (entry.connectionId === connectionId) entry.cancelled = true;
      }
      for (const subscription of [...subscriptions.values()]) {
        if (subscription.connectionId !== connectionId) continue;
        endSubscription(subscription, "connection_closed", undefined, { notify: false });
      }
    },

    /** Direct ACK entry point (tests and non-sink callers); fast path uses `sink.registerAckHandler`. */
    acknowledge(subscriptionId: string, connectionId: string, ackId: number): boolean {
      const id = cleanId(subscriptionId);
      if (!id || !connectionId) return false;
      const subscription = subscriptions.get(subscriptionKey(connectionId, id));
      if (!subscription) return false;
      return acknowledgeSubscription(subscription, ackId);
    },

    /** Test seam: live subscriptions. */
    subscriptionCount(): number {
      return subscriptions.size;
    },

    dispose(): void {
      if (disposed) return;
      disposed = true;
      for (const subscription of [...subscriptions.values()]) {
        endSubscription(subscription, "stopped", undefined, { notify: true });
      }
      for (const entry of pendingSubscribes) entry.cancelled = true;
      pendingSubscribes.clear();
      latestFrames.clear();
      sessionLanes.clear();
      try {
        eventUnsubscribe();
      } catch {
        // The source is going away with us.
      }
    },
  };
}

export type AppControlSyncStream = ReturnType<typeof createAppControlSyncStream>;
