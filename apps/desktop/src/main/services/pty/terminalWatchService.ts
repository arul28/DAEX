import { randomUUID } from "node:crypto";
import { isHeldForChatMove } from "../../../shared/crossMachineMoveLock";
import { isChatToolType } from "../../../shared/sessionSpawnNesting";
import {
  buildTerminalWatchWakeMessage,
  compileTerminalWatchMatch,
  parseTerminalWatchLifetimeMs,
  type RemoteTerminalWatcher,
  type RemoteTerminalWatchWakePayload,
  type TerminalListWatchesArgs,
  type TerminalUnwatchArgs,
  type TerminalUnwatchResult,
  type TerminalWatchArgs,
  type TerminalWatchMatcher,
  type TerminalWatchResult,
  type TerminalWatchStopReason,
  type TerminalWatchSummary,
} from "../../../shared/terminalWatch";
import type { AgentChatMessageSessionArgs } from "../../../shared/types/chat";
import type {
  ChatTerminalReadArgs,
  ChatTerminalReadResult,
  PtyCreateArgs,
  PtyExitEvent,
  TerminalSessionChangedEvent,
} from "../../../shared/types/sessions";
import type { Logger } from "../logging/logger";
import { markFeatureFound } from "../onboarding/featureFound";
import { getErrorMessage } from "../shared/utils";
import { buildTerminalWatchExcerpt, cleanTerminalOutput } from "./terminalWatchOutput";

/** Output must go quiet this long before a wake is sent… */
const QUIET_MS = 3_000;
/** …but a process that never goes quiet still wakes after this long. */
const MAX_DELAY_MS = 20_000;
/** A held wake (busy chat) looks again this often. Only runs while output is held. */
const HELD_RECHECK_MS = 15_000;
/** The excerpt a wake carries. */
const EXCERPT_MAX_BYTES = 4_096;
/** Raw output kept between wakes; older output is counted, not kept. */
const PENDING_MAX_CHARS = 64 * 1024;
/** Raw output kept for the exit wake's "last lines". */
const RECENT_TAIL_CHARS = 4 * 1024;
const WAKES_PER_HOUR = 20;
const MAX_WATCHES_PER_CHAT = 5;
const MAX_WATCHES_TOTAL = 100;
const DELIVERY_FAILURES_BEFORE_STOP = 3;
/** Output a `command` watch buffers while its shell is being created. */
const LAUNCH_BUFFER_MAX_CHARS = PENDING_MAX_CHARS;
/** Renewable keep-awake lease for a quiet remote watch on a Cloud computer (30 min). */
const REMOTE_WATCH_KEEP_AWAKE_LEASE_MS = 30 * 60_000;
/** Max exponential backoff delay while retrying an offline remote caller. */
const REMOTE_RETRY_MAX_MS = 5 * 60_000;

type ChatRow = {
  toolType?: string | null;
  settledAt?: string | null;
  archivedAt?: string | null;
  laneId?: string | null;
  title?: string | null;
  goal?: string | null;
  exitCode?: number | null;
};

export type RemoteTerminalWatchDeliveryResult = "delivered" | "pending" | "parent_gone" | "refused" | "failed";

export type TerminalWatchServiceDeps = {
  onPresence?: (active: boolean) => void;
  logger: Logger;
  ptyService: {
    onData: (listener: (event: { sessionId: string; data: string; replace?: boolean }) => void) => () => void;
    onExit: (listener: (event: Pick<PtyExitEvent, "sessionId" | "exitCode" | "relaunching">) => void) => () => void;
    /** Resolves a terminal id, PTY id or a chat's active shell, and refuses chat rows. */
    readTerminal: (args: ChatTerminalReadArgs) => Promise<ChatTerminalReadResult>;
    hasLivePty: (sessionId: string) => boolean;
    create?: (args: PtyCreateArgs, internal?: { watchedCommand?: boolean }) => Promise<{ ptyId: string; sessionId: string }>;
    holdAgentShell?: (sessionId: string) => () => void;
    dispose?: (args: { ptyId: string; sessionId?: string }) => unknown;
  };
  sessionService: {
    get: (sessionId: string) => ChatRow | null;
    onChanged?: (listener: (event: TerminalSessionChangedEvent) => void) => () => void;
    /** Tells every client a session's row changed, so a chat's pane re-reads its watches. */
    notifyChanged?: (sessionId: string) => void;
  };
  messageSession: (args: AgentChatMessageSessionArgs) => Promise<unknown>;
  /** Deliver a structured remote terminal watch wake back to the caller machine. */
  deliverRemoteWake?: (target: {
    machineKey: string;
    wakeToken: string;
    payload: RemoteTerminalWatchWakePayload;
  }) => Promise<RemoteTerminalWatchDeliveryResult>;
  /** Hand a final remote wake to the durable outbox when the caller is offline or this brain is shutting down. */
  enqueueRemoteFinalWake?: (target: {
    machineKey: string;
    wakeToken: string;
    payload: RemoteTerminalWatchWakePayload;
  }) => void;
  /** Caller-side remote watch grants so `listWatches`, `unwatch`, and capacity checks span local + remote watches. */
  remoteWatches?: {
    list: (args: TerminalListWatchesArgs) => TerminalWatchSummary[];
    count?: (chatSessionId: string) => number;
    unwatch: (args: TerminalUnwatchArgs) => TerminalWatchSummary[];
  };
  /** The chat service's own view of a turn; a session row cannot tell an idle chat from a busy one. */
  getChatLiveness?: (sessionId: string) => Promise<{ status?: string | null } | null>;
  isChatMovedAway?: (sessionId: string) => boolean;
  now?: () => number;
  timing?: Partial<{ quietMs: number; maxDelayMs: number; heldRecheckMs: number; remoteLeaseMs: number }>;
};

type FinalReason = Extract<TerminalWatchStopReason, "terminal_exited" | "expired" | "wake_limit">;

type Watch = {
  id: string;
  releaseShell?: () => void;
  chatSessionId: string;
  terminalId: string;
  terminalTitle: string;
  matcher: TerminalWatchMatcher | null;
  armedBy: "agent" | "user";
  startedAtMs: number;
  expiresAtMs: number;
  stoppedAtMs: number | null;
  stopReason: TerminalWatchStopReason | null;
  bytesSeen: number;
  /** Bytes since the last wake, including what fell out of `pending`. */
  bytesSinceWake: number;
  pending: string[];
  pendingChars: number;
  /** Output since the last wake that was too old to keep. */
  droppedChars: number;
  recentTail: string;
  firstPendingAtMs: number | null;
  quietTimer: ReturnType<typeof setTimeout> | null;
  maxTimer: ReturnType<typeof setTimeout> | null;
  heldTimer: ReturnType<typeof setTimeout> | null;
  lifetimeTimer: ReturnType<typeof setTimeout> | null;
  wakeTimesMs: number[];
  wakeCount: number;
  lastWokeAtMs: number | null;
  lastExcerpt: string | null;
  holding: boolean;
  delivering: boolean;
  flushAgain: boolean;
  deliveryFailures: number;
  /** Set once a final reason is known, so a late flush cannot send a second final wake. */
  finalReason: FinalReason | null;
  exitCode: number | null;
  /** Verified remote watcher when this watch notifies a chat on another machine. */
  remoteWatcher: RemoteTerminalWatcher | null;
  /** Monotonic sequence counter for remote wake deduplication on the caller. */
  nextSeq: number;
  /** Frozen remote wake payload retained across retries so lost answers never double-wake. */
  inFlightRemotePayload: RemoteTerminalWatchWakePayload | null;
  /** Snapshot of pending output & counters for the current in-flight non-final remote wake. */
  inFlightPendingSnapshot: { pending: string[]; pendingChars: number; bytesSinceWake: number; droppedChars: number } | null;
  /** Renewable Cloud keep-awake lease for remote watches (refreshed on output). */
  leaseUntilMs: number | null;
};

function iso(ms: number): string;
function iso(ms: number | null): string | null;
function iso(ms: number | null): string | null {
  return ms == null ? null : new Date(ms).toISOString();
}

/**
 * Terminal watch: wakes a chat when an ADE terminal on this brain prints
 * something new.
 *
 * Event driven: one `ptyService.onData` subscription, held only while a watch
 * exists, feeds every watch on the chunk's terminal. Nothing runs per chunk
 * but an append; the cleaning, matching and excerpting happen once per wake,
 * after the output goes quiet (or a max delay, so a chatty process still
 * wakes). The baseline is the stream at the moment the watch starts, so output
 * that was already on screen never wakes anyone.
 *
 * Watches live in memory. They end when this brain stops, as the terminals
 * they watch do; on shutdown (`dispose()`), active watches emit a final
 * restart notice (`brain_restarted` locally, `machine_restarted` remotely) so
 * chats aren't left silently hanging and can re-arm after a restart.
 */
export function createTerminalWatchService(deps: TerminalWatchServiceDeps) {
  const { logger } = deps;
  const now = deps.now ?? (() => Date.now());
  const quietMs = deps.timing?.quietMs ?? QUIET_MS;
  const maxDelayMs = deps.timing?.maxDelayMs ?? MAX_DELAY_MS;
  const heldRecheckMs = deps.timing?.heldRecheckMs ?? HELD_RECHECK_MS;
  const remoteLeaseMs = deps.timing?.remoteLeaseMs ?? REMOTE_WATCH_KEEP_AWAKE_LEASE_MS;

  const watches = new Map<string, Watch>();
  let present = false;
  const publishPresence = () => {
    if (!deps.onPresence) return;
    const active = [...watches.values()].some((watch) => !deps.isChatMovedAway?.(watch.chatSessionId));
    if (active === present) return;
    present = active;
    deps.onPresence(active);
  };
  const byTerminal = new Map<string, Set<Watch>>();
  /** Shells a `command` watch is creating: output that lands before the id is known. */
  const launchBuffers = new Set<Map<string, { chunks: string[]; chars: number; exited?: { exitCode: number | null } }>>();
  let unsubscribeData: (() => void) | null = null;
  let unsubscribeExit: (() => void) | null = null;
  let unsubscribeSessions: (() => void) | null = null;
  let disposed = false;

  const summarize = (watch: Watch): TerminalWatchSummary => ({
    watchId: watch.id,
    chatSessionId: watch.chatSessionId,
    terminalId: watch.terminalId,
    terminalTitle: watch.terminalTitle,
    match: watch.matcher?.label ?? null,
    armedBy: watch.armedBy,
    status: watch.stoppedAtMs == null ? "active" : "stopped",
    startedAt: iso(watch.startedAtMs),
    expiresAt: iso(watch.expiresAtMs),
    stoppedAt: iso(watch.stoppedAtMs),
    stopReason: watch.stopReason,
    wakeCount: watch.wakeCount,
    lastWokeAt: iso(watch.lastWokeAtMs),
    bytesSeen: watch.bytesSeen,
    holding: watch.holding,
  });

  const notifyChat = (chatSessionId: string) => {
    try {
      deps.sessionService.notifyChanged?.(chatSessionId);
    } catch {
      // A client refresh hint; never worth failing a watch over.
    }
  };

  const clearTimer = (watch: Watch, key: "quietTimer" | "maxTimer" | "heldTimer" | "lifetimeTimer") => {
    const timer = watch[key];
    if (timer) clearTimeout(timer);
    watch[key] = null;
  };

  const unref = <T extends ReturnType<typeof setTimeout>>(timer: T): T => {
    (timer as { unref?: () => void }).unref?.();
    return timer;
  };

  const syncSubscriptions = () => {
    const needed = !disposed && (watches.size > 0 || launchBuffers.size > 0);
    if (needed && !unsubscribeData) {
      unsubscribeData = deps.ptyService.onData(onData);
      unsubscribeExit = deps.ptyService.onExit(onExit);
      unsubscribeSessions = deps.sessionService.onChanged?.(onSessionChanged) ?? null;
    } else if (!needed && unsubscribeData) {
      unsubscribeData();
      unsubscribeExit?.();
      unsubscribeSessions?.();
      unsubscribeData = null;
      unsubscribeExit = null;
      unsubscribeSessions = null;
    }
  };

  const endWatch = (watch: Watch, reason: TerminalWatchStopReason) => {
    if (watch.stoppedAtMs != null) return;
    watch.stoppedAtMs = now();
    watch.stopReason = reason;
    watch.holding = false;
    clearTimer(watch, "quietTimer");
    clearTimer(watch, "maxTimer");
    clearTimer(watch, "heldTimer");
    clearTimer(watch, "lifetimeTimer");
    watch.pending = [];
    watch.pendingChars = 0;
    watch.inFlightRemotePayload = null;
    watch.inFlightPendingSnapshot = null;
    watches.delete(watch.id);
    watch.releaseShell?.();
    publishPresence();
    const set = byTerminal.get(watch.terminalId);
    set?.delete(watch);
    if (set && set.size === 0) byTerminal.delete(watch.terminalId);
    syncSubscriptions();
    logger.info("terminal_watch.stopped", {
      watchId: watch.id,
      chatSessionId: watch.chatSessionId,
      terminalId: watch.terminalId,
      reason,
      wakes: watch.wakeCount,
    });
    if (!watch.remoteWatcher) notifyChat(watch.chatSessionId);
  };

  const appendOutput = (watch: Watch, data: string) => {
    const bytes = Buffer.byteLength(data, "utf8");
    watch.bytesSeen += bytes;
    watch.bytesSinceWake += bytes;
    watch.pending.push(data);
    watch.pendingChars += data.length;
    // A burst of megabytes keeps only its newest part; the rest is counted.
    if (watch.pendingChars > PENDING_MAX_CHARS * 2) {
      const joined = watch.pending.join("");
      const keep = joined.slice(joined.length - PENDING_MAX_CHARS);
      watch.droppedChars += joined.length - keep.length;
      watch.pending = [keep];
      watch.pendingChars = keep.length;
    }
    watch.recentTail = (watch.recentTail + data).slice(-RECENT_TAIL_CHARS);
    const nowMs = now();
    if (watch.remoteWatcher) {
      watch.leaseUntilMs = Math.min(watch.expiresAtMs, nowMs + remoteLeaseMs);
    }
    if (watch.finalReason) return;
    // While a remote wake payload is in flight or backing off offline, keep
    // buffering without arming a quiet timer that would preempt backoff
    // (on `"delivered"`, flushRemoteOnce sets `flushAgain` for buffered output).
    if (watch.inFlightRemotePayload != null) return;
    if (watch.firstPendingAtMs == null) watch.firstPendingAtMs = nowMs;
    clearTimer(watch, "quietTimer");
    watch.quietTimer = unref(setTimeout(() => {
      watch.quietTimer = null;
      void flush(watch);
    }, quietMs));
    if (!watch.maxTimer && !watch.holding) {
      watch.maxTimer = unref(setTimeout(() => {
        watch.maxTimer = null;
        void flush(watch);
      }, maxDelayMs));
    }
  };

  function onData(event: { sessionId: string; data: string; replace?: boolean }): void {
    // A replace is the renderer's screen snapshot being restored, not output.
    if (event.replace || !event.data) return;
    for (const buffer of launchBuffers) {
      let bucket = buffer.get(event.sessionId);
      if (!bucket) {
        bucket = { chunks: [], chars: 0 };
        buffer.set(event.sessionId, bucket);
      }
      if (bucket.chars < LAUNCH_BUFFER_MAX_CHARS) {
        bucket.chunks.push(event.data);
        bucket.chars += event.data.length;
      }
    }
    const set = byTerminal.get(event.sessionId);
    if (!set) return;
    for (const watch of set) appendOutput(watch, event.data);
  }

  function scheduleExitOnWatches(sessionId: string, exitCode: number | null): void {
    const set = byTerminal.get(sessionId);
    if (!set) return;
    for (const watch of [...set]) {
      watch.exitCode = exitCode;
      watch.finalReason = "terminal_exited";
      clearTimer(watch, "quietTimer");
      clearTimer(watch, "maxTimer");
      // The PTY flushes its last bytes just before the exit event; give them a
      // moment to land, then send the final wake.
      watch.quietTimer = unref(setTimeout(() => {
        watch.quietTimer = null;
        void flush(watch);
      }, 250));
    }
  }

  function onExit(event: Pick<PtyExitEvent, "sessionId" | "exitCode" | "relaunching">): void {
    if (event.relaunching === true) return;
    for (const buffer of launchBuffers) {
      let bucket = buffer.get(event.sessionId);
      if (!bucket) {
        bucket = { chunks: [], chars: 0 };
        buffer.set(event.sessionId, bucket);
      }
      bucket.exited = { exitCode: event.exitCode };
    }
    scheduleExitOnWatches(event.sessionId, event.exitCode);
  }

  function onSessionChanged(event: TerminalSessionChangedEvent): void {
    for (const watch of [...watches.values()]) {
      if (watch.remoteWatcher || watch.chatSessionId !== event.sessionId) continue;
      const row = deps.sessionService.get(watch.chatSessionId);
      if (!row || row.archivedAt || event.reason === "deleted") {
        endWatch(watch, "chat_gone");
        continue;
      }
      publishPresence();
      // A chat that moved back (or any change to it) is a chance to deliver held output.
      if (watch.holding && !watch.delivering) void flush(watch);
    }
  }

  type ChatGate = "deliver" | "hold" | "gone";

  const chatGate = async (watch: Watch): Promise<ChatGate> => {
    if (watch.remoteWatcher) return "deliver";
    const row = deps.sessionService.get(watch.chatSessionId);
    if (!row || !isChatToolType(row.toolType) || row.archivedAt) return "gone";
    // A moved-away chat is driven elsewhere: hold what came in until it is
    // back. A settled chat is still woken: settle stops nothing, and the
    // wake's turn takes the chat out of settled.
    publishPresence();
    if (deps.isChatMovedAway?.(watch.chatSessionId)) return "hold";
    if (watch.finalReason) return "deliver";
    // Mid-turn, hold and coalesce: one wake when the turn ends, never a queue
    // of wakes for a chat that is busy for an hour.
    try {
      const liveness = await deps.getChatLiveness?.(watch.chatSessionId);
      if (liveness?.status === "active") return "hold";
    } catch {
      // Unknown liveness: deliver; the chat service queues a wake at the turn boundary.
    }
    return "deliver";
  };

  const hold = (watch: Watch, delayMs = heldRecheckMs) => {
    const wasHolding = watch.holding;
    watch.holding = true;
    clearTimer(watch, "quietTimer");
    clearTimer(watch, "maxTimer");
    clearTimer(watch, "heldTimer");
    if (!watch.finalReason) watch.flushAgain = false;
    watch.heldTimer = unref(setTimeout(() => {
      watch.heldTimer = null;
      void flush(watch);
    }, delayMs));
    if (!wasHolding && !watch.remoteWatcher) notifyChat(watch.chatSessionId);
  };

  const buildWake = (
    watch: Watch,
    excerpt: { text: string; omittedLines: number; matchedLines: number } | null,
    final: { reason: FinalReason } | null,
    excerptIsTail = false,
  ) => buildTerminalWatchWakeMessage({
    watchId: watch.id,
    terminalId: watch.terminalId,
    terminalTitle: watch.terminalTitle,
    match: watch.matcher?.label ?? null,
    wakeCount: watch.wakeCount,
    bytesSinceWake: watch.bytesSinceWake,
    droppedChars: watch.droppedChars,
    excerpt,
    excerptIsTail,
    finalReason: final?.reason ?? null,
    exitCode: watch.exitCode,
    nowMs: now(),
  });

  async function flush(watch: Watch): Promise<void> {
    if (watch.stoppedAtMs != null || disposed) return;
    if (watch.delivering) {
      watch.flushAgain = true;
      return;
    }
    watch.delivering = true;
    try {
      await flushOnce(watch);
    } catch (error) {
      logger.warn("terminal_watch.flush_failed", { watchId: watch.id, error: getErrorMessage(error) });
    } finally {
      watch.delivering = false;
    }
    if (watch.flushAgain && watch.stoppedAtMs == null) {
      watch.flushAgain = false;
      void flush(watch);
    }
  }

  async function flushRemoteOnce(watch: Watch, watcher: RemoteTerminalWatcher): Promise<void> {
    clearTimer(watch, "heldTimer");
    clearTimer(watch, "maxTimer");
    clearTimer(watch, "quietTimer");
    watch.holding = false;

    let payload = watch.inFlightRemotePayload;
    let pendingSnapshot = watch.inFlightPendingSnapshot;
    if (!payload) {
      const raw = watch.pending.join("");
      pendingSnapshot = {
        pending: watch.pending,
        pendingChars: watch.pendingChars,
        bytesSinceWake: watch.bytesSinceWake,
        droppedChars: watch.droppedChars,
      };
      watch.pending = [];
      watch.pendingChars = 0;
      watch.bytesSinceWake = 0;
      watch.droppedChars = 0;
      watch.firstPendingAtMs = null;

      let final: { reason: FinalReason } | null = watch.finalReason ? { reason: watch.finalReason } : null;
      const lines = cleanTerminalOutput(raw);
      let excerpt = buildTerminalWatchExcerpt(lines, watch.matcher, EXCERPT_MAX_BYTES);
      if (!final) {
        if (!excerpt || !excerpt.text.trim() || excerpt.text === watch.lastExcerpt) {
          return;
        }
        const hourAgo = now() - 60 * 60_000;
        watch.wakeTimesMs = watch.wakeTimesMs.filter((at) => at > hourAgo);
        if (watch.wakeTimesMs.length + 1 >= WAKES_PER_HOUR) {
          final = { reason: "wake_limit" };
          watch.finalReason = "wake_limit";
        }
      }
      let excerptIsTail = false;
      if (final?.reason === "terminal_exited" && !excerpt) {
        excerpt = buildTerminalWatchExcerpt(cleanTerminalOutput(watch.recentTail).slice(-12), null, 1_500);
        excerptIsTail = Boolean(excerpt);
      }
      payload = {
        version: 1,
        grantId: watcher.grantId,
        watchId: watch.id,
        seq: watch.nextSeq++,
        terminalId: watch.terminalId,
        terminalTitle: watch.terminalTitle,
        match: watch.matcher?.label ?? null,
        excerpt: excerpt?.text ?? null,
        ...(excerptIsTail ? { excerptIsTail: true } : {}),
        omittedLines: excerpt?.omittedLines ?? 0,
        matchedLines: excerpt?.matchedLines ?? 0,
        bytesSinceWake: pendingSnapshot.bytesSinceWake,
        droppedChars: pendingSnapshot.droppedChars,
        wakeCount: watch.wakeCount,
        finalReason: final?.reason ?? null,
        exitCode: watch.exitCode,
        // Only final wakes and explicit --match wakes may start a sleeping Cloud caller.
        mayWakeCloud: Boolean(final || watch.matcher),
      };
      watch.inFlightRemotePayload = payload;
      watch.inFlightPendingSnapshot = pendingSnapshot;
    }

    let answer: RemoteTerminalWatchDeliveryResult;
    try {
      answer = deps.deliverRemoteWake
        ? await deps.deliverRemoteWake({
          machineKey: watcher.machineKey,
          wakeToken: watcher.wakeToken,
          payload,
        })
        : "failed";
    } catch (error) {
      logger.warn("terminal_watch.remote_wake_failed", {
        watchId: watch.id,
        machineKey: watcher.machineKey,
        seq: payload.seq,
        error: getErrorMessage(error),
      });
      answer = "failed";
    }
    if (watch.stoppedAtMs != null) return;
    if (answer === "parent_gone") {
      endWatch(watch, "chat_gone");
      return;
    }
    if (answer === "refused") {
      endWatch(watch, "delivery_failed");
      return;
    }
    if (answer === "pending") {
      // Caller chat is mid-turn: coalesce non-final output & counters cleanly.
      if (!payload.finalReason && pendingSnapshot) {
        watch.pending = [...pendingSnapshot.pending, ...watch.pending];
        watch.pendingChars += pendingSnapshot.pendingChars;
        watch.bytesSinceWake += pendingSnapshot.bytesSinceWake;
        watch.droppedChars += pendingSnapshot.droppedChars;
        watch.inFlightRemotePayload = null;
        watch.inFlightPendingSnapshot = null;
      }
      hold(watch, heldRecheckMs);
      return;
    }
    if (answer === "failed") {
      // Offline caller or lost answer: hand final wakes to the durable outbox; back off non-final
      // wakes with the frozen payload (same seq) until expiry instead of giving up after 3 tries.
      if (payload.finalReason && deps.enqueueRemoteFinalWake) {
        deps.enqueueRemoteFinalWake({
          machineKey: watcher.machineKey,
          wakeToken: watcher.wakeToken,
          payload,
        });
        endWatch(watch, payload.finalReason);
        return;
      }
      if (!payload.finalReason && watch.finalReason && deps.enqueueRemoteFinalWake) {
        // Terminal exited or watch expired while an earlier non-final wake was retrying offline:
        // combine the frozen snapshot and newly buffered output so no diagnostic lines are dropped.
        const combinedRaw = [...(pendingSnapshot?.pending ?? []), ...watch.pending].join("");
        const combinedBytes = (pendingSnapshot?.bytesSinceWake ?? payload.bytesSinceWake) + watch.bytesSinceWake;
        const combinedDropped = (pendingSnapshot?.droppedChars ?? payload.droppedChars) + watch.droppedChars;
        let combinedExcerpt = buildTerminalWatchExcerpt(cleanTerminalOutput(combinedRaw), watch.matcher, EXCERPT_MAX_BYTES);
        let excerptIsTail = false;
        if (!combinedExcerpt && payload.excerpt) {
          combinedExcerpt = { text: payload.excerpt, omittedLines: payload.omittedLines, matchedLines: payload.matchedLines };
        }
        if (!combinedExcerpt && watch.finalReason === "terminal_exited") {
          combinedExcerpt = buildTerminalWatchExcerpt(cleanTerminalOutput(watch.recentTail).slice(-12), null, 1_500);
          excerptIsTail = Boolean(combinedExcerpt);
        }
        deps.enqueueRemoteFinalWake({
          machineKey: watcher.machineKey,
          wakeToken: watcher.wakeToken,
          payload: {
            ...payload,
            seq: watch.nextSeq++,
            excerpt: combinedExcerpt?.text ?? null,
            ...(excerptIsTail ? { excerptIsTail: true } : {}),
            omittedLines: combinedExcerpt?.omittedLines ?? 0,
            matchedLines: combinedExcerpt?.matchedLines ?? 0,
            bytesSinceWake: combinedBytes,
            droppedChars: combinedDropped,
            finalReason: watch.finalReason,
            exitCode: watch.exitCode,
            mayWakeCloud: true,
          },
        });
        endWatch(watch, watch.finalReason);
        return;
      }
      watch.deliveryFailures += 1;
      const backoffMs = Math.min(REMOTE_RETRY_MAX_MS, heldRecheckMs * (2 ** Math.min(watch.deliveryFailures - 1, 5)));
      hold(watch, backoffMs);
      return;
    }
    // Delivered! (Mid-flight output counters stay intact for the next wake.)
    watch.inFlightRemotePayload = null;
    watch.inFlightPendingSnapshot = null;
    watch.deliveryFailures = 0;
    watch.wakeCount += 1;
    watch.lastWokeAtMs = now();
    watch.wakeTimesMs.push(watch.lastWokeAtMs);
    watch.lastExcerpt = payload.excerpt;
    logger.info("terminal_watch.woke_remote_chat", {
      watchId: watch.id,
      machineKey: watcher.machineKey,
      terminalId: watch.terminalId,
      seq: payload.seq,
      final: payload.finalReason ?? null,
    });
    if (payload.finalReason) {
      endWatch(watch, payload.finalReason);
      return;
    }
    if (watch.pendingChars > 0 || watch.finalReason) {
      watch.flushAgain = true;
    }
  }

  async function flushOnce(watch: Watch): Promise<void> {
    if (watch.remoteWatcher) {
      await flushRemoteOnce(watch, watch.remoteWatcher);
      return;
    }
    const gate = await chatGate(watch);
    if (watch.stoppedAtMs != null) return;
    if (gate === "gone") {
      endWatch(watch, "chat_gone");
      return;
    }
    if (gate === "hold") {
      // A moved-away chat is not woken to say goodbye either; its watch just
      // ends when the terminal does.
      if (watch.finalReason === "terminal_exited" || watch.finalReason === "expired") {
        if (deps.isChatMovedAway?.(watch.chatSessionId)) {
          endWatch(watch, watch.finalReason);
          return;
        }
      }
      if (watch.pendingChars > 0 || watch.finalReason) hold(watch);
      return;
    }
    clearTimer(watch, "heldTimer");
    clearTimer(watch, "maxTimer");
    clearTimer(watch, "quietTimer");
    const wasHolding = watch.holding;
    watch.holding = false;

    const raw = watch.pending.join("");
    const pendingSnapshot = { pending: watch.pending, pendingChars: watch.pendingChars };
    watch.pending = [];
    watch.pendingChars = 0;
    watch.firstPendingAtMs = null;

    let final: { reason: FinalReason } | null = watch.finalReason ? { reason: watch.finalReason } : null;
    const lines = cleanTerminalOutput(raw);
    let excerpt = buildTerminalWatchExcerpt(lines, watch.matcher, EXCERPT_MAX_BYTES);
    if (!final) {
      // Paint only, nothing matching, or the same text again: no wake. The
      // baseline still moves past it.
      if (!excerpt || !excerpt.text.trim() || excerpt.text === watch.lastExcerpt) {
        watch.bytesSinceWake = 0;
        watch.droppedChars = 0;
        if (wasHolding) notifyChat(watch.chatSessionId);
        return;
      }
      const hourAgo = now() - 60 * 60_000;
      watch.wakeTimesMs = watch.wakeTimesMs.filter((at) => at > hourAgo);
      if (watch.wakeTimesMs.length + 1 >= WAKES_PER_HOUR) {
        final = { reason: "wake_limit" };
        watch.finalReason = "wake_limit";
      }
    }
    let excerptIsTail = false;
    if (final?.reason === "terminal_exited" && !excerpt) {
      // Nothing new before the exit: the last lines on screen say how it ended.
      excerpt = buildTerminalWatchExcerpt(cleanTerminalOutput(watch.recentTail).slice(-12), null, 1_500);
      excerptIsTail = Boolean(excerpt);
    }

    const wake = buildWake(watch, excerpt, final, excerptIsTail);
    try {
      await deps.messageSession({
        sessionId: watch.chatSessionId,
        kind: "wake",
        text: wake.text,
        metadata: {
          terminalWatchWake: {
            watchId: watch.id,
            terminalId: watch.terminalId,
            card: wake.card,
          },
        },
      });
    } catch (error) {
      if (watch.stoppedAtMs != null) return;
      // Put the output back so the next try still has it.
      watch.pending = [...pendingSnapshot.pending, ...watch.pending];
      watch.pendingChars += pendingSnapshot.pendingChars;
      // Moved away, or moving right now: held without counting a failure, so
      // a move that takes minutes never ends the watch.
      if (isHeldForChatMove(error)) {
        hold(watch);
        return;
      }
      watch.deliveryFailures += 1;
      logger.warn("terminal_watch.wake_delivery_failed", {
        watchId: watch.id,
        chatSessionId: watch.chatSessionId,
        attempts: watch.deliveryFailures,
        error: getErrorMessage(error),
      });
      if (watch.deliveryFailures >= DELIVERY_FAILURES_BEFORE_STOP) {
        endWatch(watch, "delivery_failed");
        return;
      }
      hold(watch);
      return;
    }
    if (watch.stoppedAtMs != null) return;
    watch.deliveryFailures = 0;
    watch.wakeCount += 1;
    watch.lastWokeAtMs = now();
    watch.wakeTimesMs.push(watch.lastWokeAtMs);
    watch.lastExcerpt = excerpt?.text ?? null;
    watch.bytesSinceWake = 0;
    watch.droppedChars = 0;
    logger.info("terminal_watch.woke_chat", {
      watchId: watch.id,
      chatSessionId: watch.chatSessionId,
      terminalId: watch.terminalId,
      final: final?.reason ?? null,
      excerptBytes: excerpt ? Buffer.byteLength(excerpt.text, "utf8") : 0,
    });
    if (final) {
      endWatch(watch, final.reason);
      return;
    }
    notifyChat(watch.chatSessionId);
  }

  const resolveChat = (chatSessionId: string): ChatRow => {
    const row = deps.sessionService.get(chatSessionId);
    if (!row) {
      throw new Error(`Chat '${chatSessionId}' was not found on this machine. A terminal watch runs on the machine that runs the chat.`);
    }
    if (!isChatToolType(row.toolType)) {
      throw new Error("A terminal watch wakes a DAEX chat, and this session is not one. Run it from a chat, or pass --chat <chat id>.");
    }
    if (row.archivedAt) throw new Error(`Chat '${chatSessionId}' is archived.`);
    return row;
  };

  const resolveTerminal = async (
    args: TerminalWatchArgs,
    options: { allowExited?: boolean } = {},
  ): Promise<{ terminalId: string; title: string; exited?: { exitCode: number | null; tail: string | null }; initialTail?: string | null }> => {
    const terminalId = args.terminalId?.trim() || null;
    const ptyId = args.ptyId?.trim() || null;
    let resolved: string;
    let readResult: ChatTerminalReadResult;
    try {
      readResult = await deps.ptyService.readTerminal({
        terminalId,
        ptyId,
        chatSessionId: terminalId || ptyId ? null : args.chatSessionId,
        maxBytes: options.allowExited ? 4_096 : 1,
      });
      resolved = readResult.terminalId;
    } catch (error) {
      if (!terminalId && !ptyId) {
        throw new Error("This chat has no active shell to watch. Pass a terminal id (`daex terminal list --text`), or --command to start one.");
      }
      throw new Error(
        options.allowExited
          ? `${getErrorMessage(error)} Check that this terminal id belongs to this chat on the target machine.`
          : `${getErrorMessage(error)} A terminal watch can only watch a terminal on the machine that runs the chat.`,
      );
    }
    const row = deps.sessionService.get(resolved);
    const title = (row?.goal ?? row?.title ?? "").trim() || "Terminal";
    if (!deps.ptyService.hasLivePty(resolved)) {
      if (options.allowExited) {
        const tail = buildTerminalWatchExcerpt(cleanTerminalOutput(readResult.data ?? "").slice(-12), null, 1_500)?.text ?? null;
        const exitCode = typeof row?.exitCode === "number" ? row.exitCode : null;
        return { terminalId: resolved, title, exited: { exitCode, tail } };
      }
      throw new Error(`Terminal '${resolved}' is not running on this machine, so there is nothing to watch. A watch needs a live terminal on the chat's machine.`);
    }
    const initialTail = options.allowExited
      ? (buildTerminalWatchExcerpt(cleanTerminalOutput(readResult.data ?? "").slice(-12), null, 1_500)?.text ?? null)
      : null;
    return { terminalId: resolved, title, initialTail };
  };

  /** A replacement on the same terminal does not count against the limits. */
  const assertCapacity = (chatSessionId: string, terminalId: string | null, isRemoteTarget = false) => {
    const others = [...watches.values()].filter((watch) => watch.terminalId !== terminalId || watch.chatSessionId !== chatSessionId);
    const localForChat = others.filter((watch) => watch.chatSessionId === chatSessionId);
    const remoteListForChat = isRemoteTarget
      ? []
      : (deps.remoteWatches?.list({ chatSessionId }).filter((w) => w.status === "active") ?? []);
    const remoteForChat = isRemoteTarget
      ? 0
      : (deps.remoteWatches?.count
        ? deps.remoteWatches.count(chatSessionId)
        : remoteListForChat.length);
    const forChat = localForChat.length + remoteForChat;
    if (forChat >= MAX_WATCHES_PER_CHAT) {
      const activeList = [
        ...localForChat.map((w) => `${w.id} (wakeCount: ${w.wakeCount})`),
        ...remoteListForChat.map((w) => `${w.watchId} (wakeCount: ${w.wakeCount})`),
      ];
      const activeDetail = activeList.length ? ` Active watches: ${activeList.join(", ")}.` : "";
      throw new Error(`This chat already watches ${forChat} terminals, the most it can.${activeDetail} Stop one first (\`daex terminal unwatch <watch id>\`).`);
    }
    if (others.length >= MAX_WATCHES_TOTAL) {
      throw new Error("Too many terminal watches are running on this machine. Stop some first.");
    }
  };

  const arm = (input: {
    chatSessionId: string;
    terminalId: string;
    title: string;
    matcher: TerminalWatchMatcher | null;
    lifetimeMs: number;
    armedBy: "agent" | "user";
    initialOutput?: string[];
    remoteWatcher?: RemoteTerminalWatcher | null;
    initialTail?: string | null;
  }): TerminalWatchResult => {
    assertCapacity(input.chatSessionId, input.terminalId, Boolean(input.remoteWatcher));
    let replaced = false;
    for (const existing of byTerminal.get(input.terminalId) ?? []) {
      if (existing.chatSessionId === input.chatSessionId) {
        endWatch(existing, "replaced");
        replaced = true;
      }
    }
    const startedAtMs = now();
    const watch: Watch = {
      id: randomUUID(),
      // Even after exit, delivery may be waiting for a busy chat to go idle.
      releaseShell: deps.ptyService.holdAgentShell?.(input.terminalId),
      chatSessionId: input.chatSessionId,
      terminalId: input.terminalId,
      terminalTitle: input.title,
      matcher: input.matcher,
      armedBy: input.armedBy,
      startedAtMs,
      expiresAtMs: startedAtMs + input.lifetimeMs,
      stoppedAtMs: null,
      stopReason: null,
      bytesSeen: 0,
      bytesSinceWake: 0,
      pending: [],
      pendingChars: 0,
      droppedChars: 0,
      recentTail: input.initialTail ?? "",
      firstPendingAtMs: null,
      quietTimer: null,
      maxTimer: null,
      heldTimer: null,
      lifetimeTimer: null,
      wakeTimesMs: [],
      wakeCount: 0,
      lastWokeAtMs: null,
      lastExcerpt: null,
      holding: false,
      delivering: false,
      flushAgain: false,
      deliveryFailures: 0,
      finalReason: null,
      exitCode: null,
      remoteWatcher: input.remoteWatcher ?? null,
      nextSeq: 1,
      inFlightRemotePayload: null,
      inFlightPendingSnapshot: null,
      leaseUntilMs: input.remoteWatcher ? Math.min(startedAtMs + input.lifetimeMs, startedAtMs + remoteLeaseMs) : null,
    };
    watches.set(watch.id, watch);
    publishPresence();
    const set = byTerminal.get(watch.terminalId) ?? new Set<Watch>();
    set.add(watch);
    byTerminal.set(watch.terminalId, set);
    syncSubscriptions();
    watch.lifetimeTimer = unref(setTimeout(() => {
      watch.lifetimeTimer = null;
      if (watch.stoppedAtMs != null || watch.finalReason) return;
      watch.finalReason = "expired";
      clearTimer(watch, "quietTimer");
      clearTimer(watch, "maxTimer");
      void flush(watch);
    }, input.lifetimeMs));
    for (const chunk of input.initialOutput ?? []) appendOutput(watch, chunk);
    logger.info("terminal_watch.armed", {
      watchId: watch.id,
      chatSessionId: watch.chatSessionId,
      terminalId: watch.terminalId,
      hasMatch: Boolean(watch.matcher),
      lifetimeMs: input.lifetimeMs,
      armedBy: watch.armedBy,
      replaced,
      remote: Boolean(watch.remoteWatcher),
    });
    if (!watch.remoteWatcher) notifyChat(watch.chatSessionId);
    markFeatureFound("terminal-watch");
    return {
      watch: summarize(watch),
      replaced,
      ...(input.initialTail ? { initialTail: input.initialTail } : {}),
    };
  };

  return {
    /** Start (or replace) a watch. Throws a plain-language error the caller can show. */
    async watch(args: TerminalWatchArgs): Promise<TerminalWatchResult> {
      if (disposed) throw new Error("Terminal watches are shutting down on this machine.");
      const remoteWatcher = args?.remoteWatcher ?? null;
      const chatSessionId = String(remoteWatcher ? remoteWatcher.foreignId : (args?.chatSessionId ?? "")).trim();
      if (!chatSessionId) throw new Error("terminal.watch requires chatSessionId (the chat to wake).");
      const matcher = compileTerminalWatchMatch(args.match);
      const lifetimeMs = parseTerminalWatchLifetimeMs(args.lifetime);
      const armedBy = args.armedBy === "user" ? "user" : "agent";
      const command = typeof args.command === "string" ? args.command.trim() : "";
      if (remoteWatcher) {
        if (command) {
          throw new Error("Remote terminal watches do not accept --command. Start the shell there first with `daex shell start --machine <name> -- <command>`, then watch its terminal id.");
        }
        if (!args.terminalId?.trim() && !args.ptyId?.trim()) {
          throw new Error("Remote terminal watches require an explicit terminal id.");
        }
        const terminal = await resolveTerminal({ ...args, chatSessionId }, { allowExited: true });
        if (terminal.exited) {
          const at = now();
          return {
            watch: {
              watchId: randomUUID(),
              chatSessionId,
              terminalId: terminal.terminalId,
              terminalTitle: terminal.title,
              match: matcher?.label ?? null,
              armedBy,
              status: "stopped",
              startedAt: iso(at),
              expiresAt: iso(at),
              stoppedAt: iso(at),
              stopReason: "terminal_exited",
              wakeCount: 0,
              lastWokeAt: null,
              bytesSeen: 0,
              holding: false,
            },
            replaced: false,
            exited: terminal.exited,
          };
        }
        return arm({
          chatSessionId,
          terminalId: terminal.terminalId,
          title: terminal.title,
          matcher,
          lifetimeMs,
          armedBy,
          remoteWatcher,
          initialTail: terminal.initialTail,
        });
      }
      const chat = resolveChat(chatSessionId);
      if (command) {
        if (args.terminalId || args.ptyId) throw new Error("Pass either a terminal or --command, not both.");
        if (!deps.ptyService.create) throw new Error("This machine cannot start terminals for a watch.");
        const laneId = args.laneId?.trim() || chat.laneId?.trim() || "";
        if (!laneId) throw new Error("The chat has no lane to start the command in. Pass --lane.");
        // Before the shell starts, so a refused watch leaves no process behind.
        assertCapacity(chatSessionId, null);
        // Capture output and early exits from the first byte: a fast command
        // may print and exit before the create call returns its id.
        const buffer = new Map<string, { chunks: string[]; chars: number; exited?: { exitCode: number | null } }>();
        launchBuffers.add(buffer);
        syncSubscriptions();
        try {
          const created = await deps.ptyService.create({
            laneId,
            chatSessionId,
            title: command.length > 60 ? `${command.slice(0, 57)}…` : command,
            startupCommand: command,
            ...(args.env ? { env: args.env } : {}),
            toolType: "shell",
            tracked: true,
            cols: 120,
            rows: 36,
          }, { watchedCommand: armedBy === "agent" });
          try {
            const armed = arm({
              chatSessionId,
              terminalId: created.sessionId,
              title: command,
              matcher,
              lifetimeMs,
              armedBy,
              initialOutput: buffer.get(created.sessionId)?.chunks ?? [],
            });
            const recordedExit = buffer.get(created.sessionId)?.exited;
            launchBuffers.delete(buffer);
            if (recordedExit || !deps.ptyService.hasLivePty(created.sessionId)) {
              const rowExit = deps.sessionService.get(created.sessionId)?.exitCode;
              const exitCode = recordedExit
                ? recordedExit.exitCode
                : (typeof rowExit === "number" ? rowExit : null);
              scheduleExitOnWatches(created.sessionId, exitCode);
            }
            return armed;
          } catch (error) {
            // The chat filled its watches while the shell started: a shell
            // running the command with nothing watching it is not what was
            // asked for, so close it.
            deps.ptyService.dispose?.({ ptyId: created.ptyId, sessionId: created.sessionId });
            throw error;
          }
        } finally {
          launchBuffers.delete(buffer);
          syncSubscriptions();
        }
      }
      const terminal = await resolveTerminal({ ...args, chatSessionId });
      return arm({ chatSessionId, terminalId: terminal.terminalId, title: terminal.title, matcher, lifetimeMs, armedBy });
    },

    /** Stop watches quietly: by id, grantId(s), (chat, terminal), or all of a chat's. */
    unwatch(args: TerminalUnwatchArgs): TerminalUnwatchResult {
      const watchId = args?.watchId?.trim() || null;
      const grantId = args?.grantId?.trim() || null;
      const grantIds = args?.grantIds ? new Set(args.grantIds.map((id) => id.trim()).filter(Boolean)) : null;
      const terminalId = args?.terminalId?.trim() || null;
      const chatSessionId = args?.chatSessionId?.trim() || null;
      // A terminal alone would reach every chat's watch on it.
      if (!watchId && !grantId && !grantIds && !chatSessionId) {
        throw new Error("terminal.unwatch requires a watch id, or the chat (and optionally the terminal) to stop.");
      }
      const targets = [...watches.values()].filter((watch) => {
        // Every given field must match, so a chat-scoped caller's id never
        // reaches another chat's watch.
        if (watchId && watch.id !== watchId) return false;
        if (grantId && watch.remoteWatcher?.grantId !== grantId) return false;
        if (grantIds && (!watch.remoteWatcher?.grantId || !grantIds.has(watch.remoteWatcher.grantId))) return false;
        if (chatSessionId && watch.chatSessionId !== chatSessionId) return false;
        if (terminalId && watch.terminalId !== terminalId) return false;
        return true;
      });
      const stopped: TerminalWatchSummary[] = [];
      for (const watch of targets) {
        endWatch(watch, "unwatched");
        stopped.push(summarize(watch));
      }
      if (deps.remoteWatches) {
        for (const remoteStopped of deps.remoteWatches.unwatch({
          watchId,
          grantId,
          ...(args?.grantIds ? { grantIds: args.grantIds } : {}),
          terminalId,
          chatSessionId,
        })) {
          stopped.push(remoteStopped);
        }
      }
      return { stopped };
    },

    listWatches(args: TerminalListWatchesArgs = {}): TerminalWatchSummary[] {
      const chatSessionId = args?.chatSessionId?.trim() || null;
      const terminalId = args?.terminalId?.trim() || null;
      const local = [...watches.values()]
        .filter((watch) => (!chatSessionId || watch.chatSessionId === chatSessionId)
          && (!terminalId || watch.terminalId === terminalId))
        .sort((a, b) => b.startedAtMs - a.startedAtMs)
        .map(summarize);
      const remote = deps.remoteWatches?.list({ chatSessionId, terminalId }) ?? [];
      return [...local, ...remote].sort((a, b) => Date.parse(b.startedAt) - Date.parse(a.startedAt));
    },

    /**
     * The terminals an active watch still listens to (unexpired, its PTY
     * alive), each once. A DAEX Cloud computer stays awake for these, never
     * past a watch's own lifetime (and remote watches use a renewable lease so
     * a forgotten 24h watch on a quiet shell cannot bill all day).
     */
    listActiveWatchedTerminalIds(): string[] {
      const nowMs = now();
      const ids = new Set<string>();
      for (const watch of watches.values()) {
        if (watch.stoppedAtMs != null || watch.finalReason || watch.expiresAtMs <= nowMs) continue;
        if (watch.remoteWatcher && watch.leaseUntilMs != null && watch.leaseUntilMs <= nowMs) continue;
        if (ids.has(watch.terminalId) || !deps.ptyService.hasLivePty(watch.terminalId)) continue;
        ids.add(watch.terminalId);
      }
      return [...ids];
    },

    dispose(): void {
      disposed = true;
      for (const watch of [...watches.values()]) {
        watch.releaseShell?.();
        clearTimer(watch, "quietTimer");
        clearTimer(watch, "maxTimer");
        clearTimer(watch, "heldTimer");
        clearTimer(watch, "lifetimeTimer");
        if (watch.remoteWatcher && watch.stoppedAtMs == null) {
          const finalReason: TerminalWatchStopReason = watch.finalReason ?? "machine_restarted";
          const combinedRaw = [...(watch.inFlightPendingSnapshot?.pending ?? []), ...watch.pending].join("");
          const combinedBytes = (watch.inFlightPendingSnapshot?.bytesSinceWake ?? watch.inFlightRemotePayload?.bytesSinceWake ?? 0) + watch.bytesSinceWake;
          const combinedDropped = (watch.inFlightPendingSnapshot?.droppedChars ?? watch.inFlightRemotePayload?.droppedChars ?? 0) + watch.droppedChars;
          let excerpt = buildTerminalWatchExcerpt(cleanTerminalOutput(combinedRaw), watch.matcher, EXCERPT_MAX_BYTES);
          let excerptIsTail = false;
          if (!excerpt && watch.inFlightRemotePayload?.excerpt) {
            excerpt = {
              text: watch.inFlightRemotePayload.excerpt,
              omittedLines: watch.inFlightRemotePayload.omittedLines,
              matchedLines: watch.inFlightRemotePayload.matchedLines,
            };
            excerptIsTail = watch.inFlightRemotePayload.excerptIsTail === true;
          }
          if (!excerpt && finalReason === "terminal_exited") {
            excerpt = buildTerminalWatchExcerpt(cleanTerminalOutput(watch.recentTail).slice(-12), null, 1_500);
            excerptIsTail = Boolean(excerpt);
          }
          const payload: RemoteTerminalWatchWakePayload = {
            version: 1,
            grantId: watch.remoteWatcher.grantId,
            watchId: watch.id,
            seq: watch.nextSeq++,
            terminalId: watch.terminalId,
            terminalTitle: watch.terminalTitle,
            match: watch.matcher?.label ?? null,
            excerpt: excerpt?.text ?? null,
            ...(excerptIsTail ? { excerptIsTail: true } : {}),
            omittedLines: excerpt?.omittedLines ?? 0,
            matchedLines: excerpt?.matchedLines ?? 0,
            bytesSinceWake: combinedBytes,
            droppedChars: combinedDropped,
            wakeCount: watch.wakeCount,
            finalReason,
            exitCode: watch.exitCode,
            mayWakeCloud: true,
          };
          if (deps.enqueueRemoteFinalWake) {
            try {
              deps.enqueueRemoteFinalWake({
                machineKey: watch.remoteWatcher.machineKey,
                wakeToken: watch.remoteWatcher.wakeToken,
                payload,
              });
            } catch {
              // Best-effort notice during shutdown.
            }
          } else if (deps.deliverRemoteWake) {
            void deps.deliverRemoteWake({
              machineKey: watch.remoteWatcher.machineKey,
              wakeToken: watch.remoteWatcher.wakeToken,
              payload,
            }).catch(() => undefined);
          }
        } else if (!watch.remoteWatcher && watch.stoppedAtMs == null) {
          const row = deps.sessionService.get(watch.chatSessionId);
          if (row && isChatToolType(row.toolType) && !row.archivedAt && !deps.isChatMovedAway?.(watch.chatSessionId)) {
            const finalReason: TerminalWatchStopReason = watch.finalReason ?? "brain_restarted";
            const raw = watch.pending.join("");
            let excerpt = buildTerminalWatchExcerpt(cleanTerminalOutput(raw), watch.matcher, EXCERPT_MAX_BYTES);
            let excerptIsTail = false;
            if (!excerpt && finalReason === "terminal_exited") {
              excerpt = buildTerminalWatchExcerpt(cleanTerminalOutput(watch.recentTail).slice(-12), null, 1_500);
              excerptIsTail = Boolean(excerpt);
            }
            const wake = buildTerminalWatchWakeMessage({
              watchId: watch.id,
              terminalId: watch.terminalId,
              terminalTitle: watch.terminalTitle,
              match: watch.matcher?.label ?? null,
              wakeCount: watch.wakeCount,
              bytesSinceWake: watch.bytesSinceWake,
              droppedChars: watch.droppedChars,
              excerpt,
              excerptIsTail,
              finalReason,
              exitCode: watch.exitCode,
              nowMs: now(),
            });
            watch.stoppedAtMs = now();
            watch.stopReason = finalReason;
            watch.holding = false;
            try {
              void Promise.resolve(deps.messageSession({
                sessionId: watch.chatSessionId,
                kind: "wake",
                text: wake.text,
                metadata: {
                  terminalWatchWake: {
                    watchId: watch.id,
                    terminalId: watch.terminalId,
                    card: wake.card,
                  },
                },
              })).catch((error: unknown) => {
                logger.warn("terminal_watch.shutdown_notice_failed", {
                  watchId: watch.id,
                  chatSessionId: watch.chatSessionId,
                  terminalId: watch.terminalId,
                  error: getErrorMessage(error),
                });
              });
            } catch (error) {
              logger.warn("terminal_watch.shutdown_notice_failed", {
                watchId: watch.id,
                chatSessionId: watch.chatSessionId,
                terminalId: watch.terminalId,
                error: getErrorMessage(error),
              });
            }
            notifyChat(watch.chatSessionId);
          }
        }
      }
      watches.clear();
      publishPresence();
      byTerminal.clear();
      launchBuffers.clear();
      syncSubscriptions();
    },
  };
}

export type TerminalWatchService = ReturnType<typeof createTerminalWatchService>;
