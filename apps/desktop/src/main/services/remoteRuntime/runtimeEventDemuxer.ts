import type { RuntimeRpcClient } from "./runtimeRpcClient";

export type DemuxableRuntimeEventNotification = {
  subscriptionId: string;
  projectId: string;
};

type RuntimeEventDemuxHandler<TNotification extends DemuxableRuntimeEventNotification> = (
  notification: TNotification,
) => void;

type RuntimeEventDemuxer = {
  bySubscriptionId: Map<
    string,
    RuntimeEventDemuxHandler<DemuxableRuntimeEventNotification>
    | Set<RuntimeEventDemuxHandler<DemuxableRuntimeEventNotification>>
  >;
  pendingByProjectId: Map<string, Set<RuntimeEventDemuxHandler<DemuxableRuntimeEventNotification>>>;
  removeListener: () => void;
};

/** The runtime ended one subscription by itself, as it closed the project. An older runtime does not say so. */
export const RUNTIME_EVENTS_ENDED = "runtime/eventsEnded";

/** Runs `onEnded` once, when the connection under a subscription closes or the runtime ends the subscription. */
export function watchRuntimeEventsEnd(client: RuntimeRpcClient, onEnded: () => void): { activate: (subscriptionId: string) => void; remove: () => void } {
  let ownId: string | null = null;
  const endedEarly = new Set<string>();
  const end = (): void => {
    remove();
    onEnded();
  };
  const removeDisconnect = client.onDisconnect(end);
  const removeEnded = client.onNotification(RUNTIME_EVENTS_ENDED, (params) => {
    const id = (params as { subscriptionId?: unknown } | null | undefined)?.subscriptionId;
    if (typeof id !== "string") return;
    if (ownId === null) endedEarly.add(id);
    else if (id === ownId) end();
  });
  const remove = (): void => {
    removeDisconnect();
    removeEnded();
  };
  return {
    activate: (subscriptionId) => {
      ownId = subscriptionId;
      if (endedEarly.has(subscriptionId)) end();
    },
    remove,
  };
}

const runtimeEventDemuxers = new WeakMap<RuntimeRpcClient, RuntimeEventDemuxer>();

function getOrCreateRuntimeEventDemuxer<TNotification extends DemuxableRuntimeEventNotification>(
  client: RuntimeRpcClient,
  normalize: (params: unknown) => TNotification | null,
): RuntimeEventDemuxer {
  let demuxer = runtimeEventDemuxers.get(client);
  if (demuxer) return demuxer;
  const bySubscriptionId = new Map<
    string,
    RuntimeEventDemuxHandler<DemuxableRuntimeEventNotification>
    | Set<RuntimeEventDemuxHandler<DemuxableRuntimeEventNotification>>
  >();
  const pendingByProjectId = new Map<
    string,
    Set<RuntimeEventDemuxHandler<DemuxableRuntimeEventNotification>>
  >();
  const removeListener = client.onNotification("runtime/event", (params) => {
    const notification = normalize(params);
    if (!notification) return;
    const active = bySubscriptionId.get(notification.subscriptionId);
    if (active) {
      if (typeof active === "function") {
        active(notification);
      } else {
        for (const handler of [...active]) handler(notification);
      }
      return;
    }
    const pending = pendingByProjectId.get(notification.projectId);
    if (pending) {
      for (const handler of [...pending]) handler(notification);
    }
  });
  demuxer = { bySubscriptionId, pendingByProjectId, removeListener };
  runtimeEventDemuxers.set(client, demuxer);
  return demuxer;
}

/**
 * Multiplexes all per-project `runtime/event` subscriptions on one
 * `RuntimeRpcClient` onto a single `onNotification("runtime/event")` listener:
 * O(1) lookup by `subscriptionId` once active, with per-project pre-subscribe
 * buffering during the `runtimeEvents.subscribe` handshake, and automatic
 * detachment when the last subscription closes.
 */
export function registerRuntimeEventDemuxSubscription<
  TNotification extends DemuxableRuntimeEventNotification,
>(
  client: RuntimeRpcClient,
  projectId: string,
  normalize: (params: unknown) => TNotification | null,
  onPending: RuntimeEventDemuxHandler<TNotification>,
  onActive: RuntimeEventDemuxHandler<TNotification>,
): {
  activate: (subscriptionId: string) => void;
  remove: () => void;
} {
  const demuxer = getOrCreateRuntimeEventDemuxer(client, normalize);
  const pendingHandler = onPending as RuntimeEventDemuxHandler<DemuxableRuntimeEventNotification>;
  const activeHandler = onActive as RuntimeEventDemuxHandler<DemuxableRuntimeEventNotification>;
  let pendingSet = demuxer.pendingByProjectId.get(projectId);
  if (!pendingSet) {
    pendingSet = new Set();
    demuxer.pendingByProjectId.set(projectId, pendingSet);
  }
  pendingSet.add(pendingHandler);

  let activeSubscriptionId: string | null = null;
  let removed = false;

  const detachPending = () => {
    const current = demuxer.pendingByProjectId.get(projectId);
    if (!current) return;
    current.delete(pendingHandler);
    if (current.size === 0) demuxer.pendingByProjectId.delete(projectId);
  };

  return {
    activate: (subscriptionId: string) => {
      if (removed || activeSubscriptionId != null) return;
      detachPending();
      activeSubscriptionId = subscriptionId;
      const existing = demuxer.bySubscriptionId.get(subscriptionId);
      if (!existing) {
        demuxer.bySubscriptionId.set(subscriptionId, activeHandler);
      } else if (typeof existing === "function") {
        demuxer.bySubscriptionId.set(subscriptionId, new Set([existing, activeHandler]));
      } else {
        existing.add(activeHandler);
      }
    },
    remove: () => {
      if (removed) return;
      removed = true;
      detachPending();
      if (activeSubscriptionId != null) {
        const existing = demuxer.bySubscriptionId.get(activeSubscriptionId);
        if (existing === activeHandler) {
          demuxer.bySubscriptionId.delete(activeSubscriptionId);
        } else if (existing && typeof existing !== "function") {
          existing.delete(activeHandler);
          if (existing.size === 0) {
            demuxer.bySubscriptionId.delete(activeSubscriptionId);
          } else if (existing.size === 1) {
            demuxer.bySubscriptionId.set(activeSubscriptionId, existing.values().next().value!);
          }
        }
        activeSubscriptionId = null;
      }
      if (demuxer.bySubscriptionId.size === 0 && demuxer.pendingByProjectId.size === 0) {
        demuxer.removeListener();
        if (runtimeEventDemuxers.get(client) === demuxer) {
          runtimeEventDemuxers.delete(client);
        }
      }
    },
  };
}
