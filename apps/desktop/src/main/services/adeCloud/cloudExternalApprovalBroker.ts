import { AsyncLocalStorage } from "node:async_hooks";
import { randomUUID } from "node:crypto";
import type {
  CloudExternalApprovalAnswer,
  CloudExternalApprovalRequest,
  CloudExternalApprovalResult,
} from "../../../shared/cloudExternalApproval";

/**
 * Brain-side broker for out-of-chat DAEX Cloud approval cards (terminal CLI
 * and DAEX MCP). Holds pending approval promises in memory, fans snapshots out
 * to attached DAEX desktop windows, and triggers actionable phone pushes.
 */

const DEFAULT_APPROVAL_TIMEOUT_MS = 5 * 60_000;
const approvalSignalStorage = new AsyncLocalStorage<AbortSignal>();

/**
 * Binds a caller's cancellation/disconnect signal (e.g. an RPC connection's
 * `connectionAbort.signal`) so any pending out-of-chat approval card opened
 * during `fn` is dismissed immediately if the caller disconnects or cancels.
 */
export function runWithExternalApprovalSignal<T>(
  signal: AbortSignal | undefined,
  fn: () => Promise<T>,
): Promise<T> {
  if (!signal) return fn();
  return approvalSignalStorage.run(signal, fn);
}

export type CloudExternalApprovalRequestInput = Omit<
  CloudExternalApprovalRequest,
  "id" | "createdAt" | "expiresAt"
> & {
  timeoutMs?: number;
  signal?: AbortSignal;
};

export type CloudExternalApprovalRequester = {
  /** True when at least one native approval surface (desktop or phone push) can reach the person. */
  isAvailable(): boolean;
  requestApproval(input: CloudExternalApprovalRequestInput): Promise<CloudExternalApprovalResult>;
  listPending(): CloudExternalApprovalRequest[];
  respond(id: string, answer: CloudExternalApprovalAnswer): { resolved: boolean };
};

type PendingEntry = {
  request: CloudExternalApprovalRequest;
  timer: NodeJS.Timeout;
  cleanupAbort?: () => void;
  resolve: (result: CloudExternalApprovalResult) => void;
};

export type CloudExternalApprovalHooks = {
  /** Called whenever the pending list changes (broadcast to attached desktop windows). */
  onChange?: (pending: CloudExternalApprovalRequest[]) => void;
  /** Called once when a new approval request opens (send standalone phone push). */
  onPush?: (request: CloudExternalApprovalRequest) => void;
  /** Optional liveness check; defaults to true whenever a hook is registered. */
  isAvailable?: () => boolean;
};

export function createCloudExternalApprovalBroker() {
  const pending = new Map<string, PendingEntry>();
  const registeredHooks = new Set<CloudExternalApprovalHooks>();

  const activeHooks = (): CloudExternalApprovalHooks | null => {
    const all = [...registeredHooks];
    for (let i = all.length - 1; i >= 0; i -= 1) {
      const candidate = all[i]!;
      if (!candidate.isAvailable || candidate.isAvailable()) return candidate;
    }
    return all[all.length - 1] ?? null;
  };

  const snapshot = (): CloudExternalApprovalRequest[] =>
    [...pending.values()].map((entry) => entry.request);

  const notifyChange = () => {
    const items = snapshot();
    try {
      activeHooks()?.onChange?.(items);
    } catch {
      // Best-effort bridge notification.
    }
  };

  const settle = (id: string, result: CloudExternalApprovalResult): boolean => {
    const entry = pending.get(id);
    if (!entry) return false;
    pending.delete(id);
    clearTimeout(entry.timer);
    entry.cleanupAbort?.();
    entry.resolve(result);
    notifyChange();
    return true;
  };

  const requester: CloudExternalApprovalRequester & {
    registerHooks(next: CloudExternalApprovalHooks): () => void;
    cancelAll(): void;
  } = {
    isAvailable: () => {
      const current = activeHooks();
      if (!current) return false;
      if (current.isAvailable) return current.isAvailable();
      return Boolean(current.onChange || current.onPush);
    },

    requestApproval: (input) => {
      const signal = input.signal ?? approvalSignalStorage.getStore();
      if (signal?.aborted) {
        return Promise.resolve({ decision: "cancel" });
      }
      const now = Date.now();
      const timeoutMs = Math.max(1_000, input.timeoutMs ?? DEFAULT_APPROVAL_TIMEOUT_MS);
      const { timeoutMs: _ignoredTimeout, signal: _ignoredSignal, ...fields } = input;
      const request: CloudExternalApprovalRequest = {
        ...fields,
        id: randomUUID(),
        createdAt: now,
        expiresAt: now + timeoutMs,
      };
      return new Promise<CloudExternalApprovalResult>((resolve) => {
        const timer = setTimeout(() => {
          settle(request.id, { decision: "cancel", timedOut: true });
        }, timeoutMs);
        timer.unref?.();
        let cleanupAbort: (() => void) | undefined;
        if (signal) {
          const onAbort = () => {
            settle(request.id, { decision: "cancel" });
          };
          signal.addEventListener("abort", onAbort, { once: true });
          cleanupAbort = () => signal.removeEventListener("abort", onAbort);
        }
        pending.set(request.id, { request, timer, cleanupAbort, resolve });
        notifyChange();
        try {
          activeHooks()?.onPush?.(request);
        } catch {
          // Push failure must not abort desktop approval.
        }
      });
    },

    listPending: snapshot,

    respond: (id, answer) => ({
      resolved: settle(id, { ...answer, byPerson: answer.byPerson ?? true }),
    }),

    registerHooks: (next) => {
      registeredHooks.add(next);
      return () => {
        registeredHooks.delete(next);
      };
    },

    cancelAll: () => {
      for (const id of [...pending.keys()]) {
        settle(id, { decision: "cancel" });
      }
    },
  };

  return requester;
}

/** Process-wide broker shared by the brain's cloud actions, desktop bridge, and push publisher. */
export const cloudExternalApprovalBroker = createCloudExternalApprovalBroker();
