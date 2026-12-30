import type { ChildProcessWithoutNullStreams } from "node:child_process";
import readline from "node:readline";
import { StringDecoder } from "node:string_decoder";
import { tailTextAtCodePoint } from "../../../shared/codePointText";
import { terminateProcessTree, terminateProcessTreeSync } from "../shared/processExecution";

/**
 * One `codex app-server` process serving many Codex chats.
 *
 * The app-server protocol is multi-thread: every thread notification and
 * server request carries its `threadId`. Chats whose process would be launched
 * identically (same Codex build, account, env apart from the chat's own
 * identity, notification opt-outs) share one process here, and each chat
 * keeps its own per-thread state in its own `CodexRuntime`. A chat's identity
 * (`ADE_CHAT_SESSION_ID`, lane, parent, ...) travels with its thread as
 * `shell_environment_policy.set`, so the agent's shell commands still see it.
 *
 * Measured on Codex 0.162.1 (2026-10-20): each extra app-server process costs
 * ~90 MB footprint plus a code-mode host; an extra thread in a shared process
 * costs ~10 MB.
 *
 * The host is transport only. It allocates request ids, routes responses to
 * the request's owner, routes thread-scoped lines to the chat that owns the
 * thread, broadcasts process-wide notifications, and fans process exit out to
 * every attached chat. The process exits when its last chat detaches.
 */

export type CodexAppServerLine = {
  id?: string | number;
  method?: string;
  params?: unknown;
  result?: unknown;
  error?: { code?: number; message?: string; data?: unknown };
};

export type CodexAppServerClient = {
  /** Whose lines these are, for logs. */
  readonly label: string;
  /** True for this client's own thread and for subagent threads it registered. */
  ownsThread(threadId: string): boolean;
  /** True while this client has no thread yet (its thread/start is in flight). */
  awaitingThread(): boolean;
  /** True while this client has an active turn that may spawn a child subagent thread. */
  acceptsSubagents?(): boolean;
  /** True while lines for this client wait for its drive: one of them can name a new thread. */
  holdsLines?(): boolean;
  /** Counts a line that waits here for a client that holds lines. */
  noteHeldBytes?(bytes: number): void;
  /** A notification or server request for this client. */
  deliver(line: CodexAppServerLine): void;
  onProcessError(error: Error): void;
  onProcessExit(code: number | null, signal: NodeJS.Signals | null): void;
};

export type CodexAppServerHost = {
  readonly process: ChildProcessWithoutNullStreams;
  readonly reader: readline.Interface;
  /** Null for a process that serves exactly one runtime and is never shared. */
  readonly key: string | null;
  nextRequestId(): number;
  /** Routes the response to request `id` back to `owner`'s handler. */
  expectResponse(id: number, owner: CodexAppServerClient, onResponse: (line: CodexAppServerLine) => void): void;
  forgetResponse(id: number): void;
  write(line: CodexAppServerLine): boolean;
  /** A request owned by the host itself, not by any chat (initialize, a detaching chat's unsubscribe). */
  request<T = unknown>(method: string, params: unknown, timeoutMs: number): Promise<T>;
  /** `initialize` + `initialized`, once per process; later chats reuse the first answer. */
  initialize<T = unknown>(params: unknown, timeoutMs: number): Promise<T>;
  /**
   * Resolves true once Codex reports `thread/closed` for the thread (it has
   * unloaded it and released its writer lock), false after `timeoutMs`.
   * Register before the request that unloads it.
   */
  waitForThreadClosed(threadId: string, timeoutMs: number): Promise<boolean>;
  attach(client: CodexAppServerClient): void;
  /**
   * Removes the client; the process is stopped when it was the last one.
   * Lines for `releasedThreadIds` are dropped from then on (until a chat owns
   * the thread again), so a late line of the leaving chat never reaches
   * another one. Returns how many clients remain.
   */
  detach(client: CodexAppServerClient, releasedThreadIds?: readonly string[]): number;
  /** For an answer whose chat left: unsubscribes the thread that it loaded, unless a chat here owns it. */
  releaseOrphanThread(line: CodexAppServerLine): void;
  clientCount(): number;
  /**
   * Removes this host from the shared pool so no new chat joins it, without
   * touching the chats already on it. The process is not stopped: it stays
   * until its last chat detaches, which stops it as usual.
   */
  poison(): void;
  /**
   * Unloads `threadId` here when a chat that left still has it loaded, so its
   * writer lock is free for that chat's own process. Never touches a thread a
   * chat on this process still owns. `not_here`: this process does not hold it
   * for a departed chat; `timeout`: it did not unload in time and the host
   * was retired from sharing. Its other chats keep running.
   */
  unloadReleasedThread(threadId: string, timeoutMs: number): Promise<"unloaded" | "not_here" | "owned" | "timeout">;
  /** True once the process has exited or failed to start. */
  isGone(): boolean;
  /**
   * The last {@link CODEX_STDERR_TAIL_CHARS} characters the process wrote to
   * stderr, raw (a chat redacts it before showing it). What explains an exit
   * the app-server itself never reported.
   */
  stderrTail(): string;
  /** Stops the process now; every attached chat hears the exit. */
  kill(): void;
  /** Non-blocking SIGKILL of the process tree for shutdown preludes. */
  killImmediate(): void;
  /** Synchronous SIGKILL of the process tree for `process.once("exit")` shutdown. */
  killSync(): void;
};

/** False once the app-server exited, was killed by a signal, or closed its input. */
export function isCodexAppServerProcessAlive(proc: ChildProcessWithoutNullStreams): boolean {
  return proc.exitCode == null && proc.signalCode == null && proc.stdin.writable;
}

export type CodexAppServerPool = {
  /** A shared host for `key`, or a new process. `key: null` always starts a private process. */
  acquire(args: { key: string | null; spawn: () => ChildProcessWithoutNullStreams }): CodexAppServerHost;
  /** Live shared processes, for logs. */
  size(): number;
  /**
   * Unloads `threadId` from every live process (shared, private or retired)
   * that holds it for a chat that left, except `except`. Codex refuses a
   * thread/resume on any other process while one has the thread loaded
   * ("already has an active writer"). `found`: how many held it;
   * `unloaded`: all of them let it go.
   */
  unloadReleasedThread(args: { threadId: string; except?: CodexAppServerHost | null; timeoutMs: number }): Promise<{ found: number; unloaded: boolean }>;
  /** Stops every live Codex app-server process owned by this pool. */
  disposeAll(options?: { immediate?: boolean }): void;
};

/** How long a line for a thread nobody owns yet waits for its chat's thread/start to return. */
const UNCLAIMED_THREAD_LINE_TTL_MS = 10_000;
/** Not while a client waits for its drive: `noteHeldBytes` then counts the lines, and that client's own limit ends the wait. */
const UNCLAIMED_THREAD_LINE_MAX = 500;
const ORPHANED_THREAD_UNSUBSCRIBE_TIMEOUT_MS = 10_000;
/** Enough for a panic or a config error and the lines before it. */
const CODEX_STDERR_TAIL_CHARS = 4_000;

export function createCodexAppServerPool(args: {
  /** Stops the process tree (SIGTERM, then SIGKILL); returns the escalation timer. */
  terminate: (process: ChildProcessWithoutNullStreams, previousTimer: NodeJS.Timeout | null) => NodeJS.Timeout | null;
  threadIdOf: (params: unknown) => string | undefined;
  parseLine: (raw: string) => CodexAppServerLine | null;
  onStderr: (text: string, clients: readonly CodexAppServerClient[]) => void;
  logger?: { debug?: (event: string, data: Record<string, unknown>) => void; warn: (event: string, data: Record<string, unknown>) => void };
}): CodexAppServerPool {
  const shared = new Map<string, CodexAppServerHost>();
  /** Every process still running, shared or not, retired or not. */
  const live = new Set<CodexAppServerHost>();
  /** Hosts being stopped by `disposeAll()` that have not exited yet, so force/exit cleanup can still reach them. */
  const terminating = new Set<CodexAppServerHost>();

  const createHost = (key: string | null, proc: ChildProcessWithoutNullStreams): CodexAppServerHost => {
    const reader = readline.createInterface({ input: proc.stdout });
    const clients: CodexAppServerClient[] = [];
    type ResponseRoute = { owner: CodexAppServerClient | null; onResponse: (line: CodexAppServerLine) => void };
    const responseRoutes = new Map<string, ResponseRoute>();
    const releasedThreadIds = new Set<string>();
    const closeWaiters = new Map<string, Set<(closed: boolean) => void>>();
    const settleCloseWaiters = (threadId: string | null, closed: boolean) => {
      for (const [id, waiters] of [...closeWaiters]) {
        if (threadId != null && id !== threadId) continue;
        closeWaiters.delete(id);
        for (const waiter of waiters) waiter(closed);
      }
    };
    let unclaimed: Array<{ threadId: string; line: CodexAppServerLine; at: number }> = [];
    let unclaimedFlushTimer: NodeJS.Timeout | null = null;
    let requestCounter = 1;
    let killTimer: NodeJS.Timeout | null = null;
    let gone = false;
    let initializePromise: Promise<unknown> | null = null;

    const forgetShared = () => {
      if (key != null && shared.get(key) === host) shared.delete(key);
    };

    const write = (line: CodexAppServerLine): boolean => {
      if (gone || !proc.stdin.writable) return false;
      try {
        proc.stdin.write(`${JSON.stringify(line)}\n`);
        return true;
      } catch (error) {
        args.logger?.warn("agent_chat.codex_shared_stdin_write_failed", {
          pid: proc.pid ?? null,
          error: error instanceof Error ? error.message : String(error),
        });
        return false;
      }
    };

    const ownerOf = (threadId: string): CodexAppServerClient | null =>
      clients.find((client) => client.ownsThread(threadId)) ?? null;

    const parentThreadIdOf = (params: unknown): string | null => {
      if (!params || typeof params !== "object" || Array.isArray(params)) return null;
      const record = params as Record<string, unknown>;
      if (typeof record.parentThreadId === "string" && record.parentThreadId.trim()) {
        return record.parentThreadId.trim();
      }
      if (typeof record.parent_thread_id === "string" && record.parent_thread_id.trim()) {
        return record.parent_thread_id.trim();
      }
      const thread = record.thread && typeof record.thread === "object" && !Array.isArray(record.thread)
        ? record.thread as Record<string, unknown>
        : null;
      const source = thread?.source && typeof thread.source === "object" && !Array.isArray(thread.source)
        ? thread.source as Record<string, unknown>
        : null;
      const subagent = source?.subagent && typeof source.subagent === "object" && !Array.isArray(source.subagent)
        ? source.subagent as Record<string, unknown>
        : null;
      const spawn = subagent?.thread_spawn && typeof subagent.thread_spawn === "object" && !Array.isArray(subagent.thread_spawn)
        ? subagent.thread_spawn as Record<string, unknown>
        : null;
      const fromSpawn = spawn?.parent_thread_id ?? spawn?.parentThreadId;
      return typeof fromSpawn === "string" && fromSpawn.trim() ? fromSpawn.trim() : null;
    };

    const aClientHoldsLines = (): boolean => clients.some((client) => client.holdsLines?.() === true);

    const canBufferUnclaimed = (): boolean =>
      clients.some((client) => client.awaitingThread() || client.acceptsSubagents?.() === true) || aClientHoldsLines();

    const refuseServerRequest = (line: CodexAppServerLine, threadId: string | null) => {
      if (line.id == null) return;
      write({ id: line.id, error: { code: -32001, message: "No DAEX chat owns this Codex thread." } });
      args.logger?.warn("agent_chat.codex_shared_unowned_server_request", { method: line.method ?? null, threadId });
    };

    const dropUnowned = (threadId: string, line: CodexAppServerLine) => {
      if (line.id != null) {
        refuseServerRequest(line, threadId);
        return;
      }
      args.logger?.debug?.("agent_chat.codex_shared_unowned_thread_line", { method: line.method ?? null, threadId });
    };

    /** Delivers held lines whose thread has an owner now, in arrival order; drops expired ones. */
    const flushUnclaimed = (onlyThreadId?: string) => {
      if (!unclaimed.length) return;
      const now = Date.now();
      const mayClaim = canBufferUnclaimed();
      const held = aClientHoldsLines();
      const keep: typeof unclaimed = [];
      for (const entry of unclaimed) {
        if (onlyThreadId && entry.threadId !== onlyThreadId) {
          keep.push(entry);
          continue;
        }
        // Its ten seconds start when the client goes on.
        if (held) entry.at = now;
        const owner = ownerOf(entry.threadId);
        if (owner) owner.deliver(entry.line);
        else if (mayClaim && now - entry.at < UNCLAIMED_THREAD_LINE_TTL_MS) keep.push(entry);
        else dropUnowned(entry.threadId, entry.line);
      }
      unclaimed = keep;
      if (unclaimed.length) scheduleUnclaimedFlush();
    };

    const scheduleUnclaimedFlush = () => {
      if (unclaimedFlushTimer) return;
      unclaimedFlushTimer = setTimeout(() => {
        unclaimedFlushTimer = null;
        flushUnclaimed();
      }, 50);
      unclaimedFlushTimer.unref?.();
    };

    const routeThreadLine = (threadId: string, line: CodexAppServerLine) => {
      if (line.method === "thread/closed") settleCloseWaiters(threadId, true);
      const owner = ownerOf(threadId);
      if (owner && unclaimed.some((entry) => entry.threadId === threadId)) flushUnclaimed(threadId);
      if (owner) {
        releasedThreadIds.delete(threadId);
        owner.deliver(line);
        // A parent thread notification (e.g. `collabAgentToolCall`) may register
        // a child subagent thread whose early lines are already buffered here.
        if (unclaimed.length) setImmediate(() => flushUnclaimed());
        return;
      }
      const parentThreadId = parentThreadIdOf(line.params);
      const parentOwner = parentThreadId ? ownerOf(parentThreadId) : null;
      if (parentOwner) {
        releasedThreadIds.delete(threadId);
        parentOwner.deliver(line);
        if (unclaimed.length) setImmediate(() => flushUnclaimed());
        return;
      }
      if (releasedThreadIds.has(threadId)) {
        if (line.method === "thread/closed") releasedThreadIds.delete(threadId);
        dropUnowned(threadId, line);
        return;
      }
      // A process with one chat behaves exactly as an unshared one: the chat's
      // own handler decides what a foreign thread's line means.
      if (clients.length === 1) {
        clients[0]!.deliver(line);
        return;
      }
      // A `thread/start` or a subagent spawn can deliver early child lines before
      // the owning chat records the new thread id; hold them briefly so child
      // notifications and approval requests are not dropped or refused with -32001.
      const holders = clients.filter((client) => client.holdsLines?.() === true);
      if (canBufferUnclaimed() && (holders.length > 0 || unclaimed.length < UNCLAIMED_THREAD_LINE_MAX)) {
        unclaimed.push({ threadId, line, at: Date.now() });
        scheduleUnclaimedFlush();
        const bytes = holders.length ? JSON.stringify(line).length : 0;
        for (const client of holders) client.noteHeldBytes?.(bytes);
        return;
      }
      dropUnowned(threadId, line);
    };

    reader.on("line", (raw) => {
      const line = args.parseLine(raw);
      if (!line) return;
      if (line.method == null) {
        if (line.id == null) return;
        const key = String(line.id);
        const route = responseRoutes.get(key);
        if (!route) return;
        responseRoutes.delete(key);
        route.onResponse(line);
        // The caller records its thread id once its thread/start resolves.
        if (unclaimed.length) setImmediate(() => flushUnclaimed());
        return;
      }
      const threadId = args.threadIdOf(line.params);
      if (threadId) {
        routeThreadLine(threadId, line);
        return;
      }
      if (line.id != null) {
        // Server requests without a thread (auth token refresh, attestation):
        // every chat on this process shares the account, so any one answers.
        const first = clients[0];
        if (first) first.deliver(line);
        else refuseServerRequest(line, null);
        return;
      }
      for (const client of [...clients]) client.deliver(line);
    });

    // A write racing the process's exit fails with EPIPE; without a listener
    // that error would be thrown in the brain. The exit handler settles the chats.
    proc.stdin.on("error", (error) => {
      args.logger?.warn("agent_chat.codex_shared_stdin_error", {
        pid: proc.pid ?? null,
        chats: clients.length,
        error: error.message,
      });
    });

    // One decoder for the stream: a multi-byte character split across two
    // chunks decodes whole instead of as two U+FFFD, and the tail is cut on a
    // code point so it never starts with half an emoji.
    let stderrTail = "";
    const stderrDecoder = new StringDecoder("utf8");
    const takeStderr = (raw: string) => {
      if (!raw) return;
      stderrTail = tailTextAtCodePoint(`${stderrTail}${raw}`, CODEX_STDERR_TAIL_CHARS);
      const text = raw.trim();
      if (text.length) args.onStderr(text, clients);
    };
    proc.stderr.on("data", (chunk: Buffer) => takeStderr(stderrDecoder.write(chunk)));
    proc.stderr.on("end", () => takeStderr(stderrDecoder.end()));

    const settleHostRequests = (message: string) => {
      for (const [id, route] of [...responseRoutes]) {
        if (route.owner) continue;
        responseRoutes.delete(id);
        route.onResponse({ id, error: { message } });
      }
    };

    const onProcessExit = () => {
      host.killSync();
    };
    const detachProcessExitHook = () => {
      process.off("exit", onProcessExit);
    };

    proc.on("error", (error) => {
      gone = true;
      forgetShared();
      live.delete(host);
      terminating.delete(host);
      detachProcessExitHook();
      if (unclaimedFlushTimer) {
        clearTimeout(unclaimedFlushTimer);
        unclaimedFlushTimer = null;
      }
      unclaimed = [];
      settleCloseWaiters(null, true);
      settleHostRequests(`Codex app-server failed to start: ${error.message}`);
      for (const client of [...clients]) client.onProcessError(error);
    });

    proc.on("exit", (code, signal) => {
      gone = true;
      forgetShared();
      live.delete(host);
      terminating.delete(host);
      detachProcessExitHook();
      if (killTimer) {
        clearTimeout(killTimer);
        killTimer = null;
      }
      if (unclaimedFlushTimer) {
        clearTimeout(unclaimedFlushTimer);
        unclaimedFlushTimer = null;
      }
      unclaimed = [];
      // A process that is gone holds no thread.
      settleCloseWaiters(null, true);
      settleHostRequests(`Codex app-server exited (code=${code ?? "null"}, signal=${signal ?? "null"}).`);
      for (const client of [...clients]) client.onProcessExit(code, signal);
    });

    const request = <T,>(method: string, params: unknown, timeoutMs: number): Promise<T> => {
      const id = requestCounter++;
      return new Promise<T>((resolve, reject) => {
        const timer = setTimeout(() => {
          responseRoutes.delete(String(id));
          reject(new Error(`Codex request '${method}' timed out after ${timeoutMs}ms.`));
        }, timeoutMs);
        timer.unref?.();
        responseRoutes.set(String(id), {
          owner: null,
          onResponse: (line) => {
            clearTimeout(timer);
            if (line.error) reject(new Error(line.error.message || "Codex request failed."));
            else resolve(line.result as T);
          },
        });
        if (!write({ id, method, ...(params !== undefined ? { params } : {}) })) {
          clearTimeout(timer);
          responseRoutes.delete(String(id));
          reject(new Error("Codex app-server stdin is not writable."));
        }
      });
    };

    const host: CodexAppServerHost = {
      process: proc,
      reader,
      key,
      nextRequestId: () => requestCounter++,
      expectResponse: (id, owner, onResponse) => {
        responseRoutes.set(String(id), { owner, onResponse });
      },
      forgetResponse: (id) => {
        responseRoutes.delete(String(id));
      },
      write,
      request,
      initialize: <T,>(params: unknown, timeoutMs: number): Promise<T> => {
        if (!initializePromise) {
          initializePromise = request("initialize", params, timeoutMs).then((result) => {
            write({ method: "initialized" });
            return result;
          });
          // A process that cannot initialize serves nobody.
          initializePromise.catch(() => host.kill());
        }
        return initializePromise as Promise<T>;
      },
      waitForThreadClosed: (threadId, timeoutMs) => new Promise<boolean>((resolve) => {
        if (gone) {
          resolve(true);
          return;
        }
        const timer = setTimeout(() => {
          waiters.delete(finish);
          if (!waiters.size && closeWaiters.get(threadId) === waiters) closeWaiters.delete(threadId);
          resolve(false);
        }, timeoutMs);
        timer.unref?.();
        function finish(closed: boolean) {
          clearTimeout(timer);
          resolve(closed);
        }
        const waiters = closeWaiters.get(threadId) ?? new Set<(closed: boolean) => void>();
        waiters.add(finish);
        closeWaiters.set(threadId, waiters);
      }),
      attach: (client) => {
        if (clients.includes(client)) return;
        clients.push(client);
      },
      detach: (client, released = []) => {
        const index = clients.indexOf(client);
        if (index >= 0) clients.splice(index, 1);
        for (const threadId of released) releasedThreadIds.add(threadId);
        if (clients.length === 0) {
          for (const [id, route] of [...responseRoutes]) {
            if (route.owner === client) responseRoutes.delete(id);
          }
          host.kill();
          return 0;
        }
        // A request the chat left in flight still runs here. One that loaded
        // a thread (thread/start, resume, fork) subscribed this connection to
        // it, and nobody else will unsubscribe it.
        for (const route of responseRoutes.values()) {
          if (route.owner !== client) continue;
          route.owner = null;
          route.onResponse = host.releaseOrphanThread;
        }
        return clients.length;
      },
      releaseOrphanThread: (line) => {
        const thread = line.result && typeof line.result === "object"
          ? (line.result as { thread?: { id?: unknown } }).thread
          : undefined;
        const threadId = thread?.id;
        if (typeof threadId !== "string" || !threadId || clients.length === 0 || ownerOf(threadId)) return;
        releasedThreadIds.add(threadId);
        void host.unloadReleasedThread(threadId, ORPHANED_THREAD_UNSUBSCRIBE_TIMEOUT_MS).then((outcome) => {
          if (outcome !== "timeout") return;
          args.logger?.warn("agent_chat.codex_shared_orphan_unsubscribe_failed", {
            threadId,
            pid: proc.pid ?? null,
            error: `Codex did not unload the thread within ${ORPHANED_THREAD_UNSUBSCRIBE_TIMEOUT_MS}ms.`,
          });
        });
      },
      clientCount: () => clients.length,
      poison: () => {
        // Removing the pool entry is all: a live process must not be stopped
        // under the chats still attached to it (their turns would fail), and
        // `detach` stops it once its last client leaves.
        forgetShared();
      },
      unloadReleasedThread: async (threadId, timeoutMs) => {
        if (gone) return "not_here";
        if (ownerOf(threadId)) return "owned";
        if (!releasedThreadIds.has(threadId)) return "not_here";
        const closed = host.waitForThreadClosed(threadId, timeoutMs);
        const result = await request<{ status?: unknown }>("thread/unsubscribe", { threadId }, timeoutMs).catch(() => null);
        if (result?.status === "notLoaded") {
          releasedThreadIds.delete(threadId);
          return "unloaded";
        }
        // "unsubscribed" unloads it now; "notSubscribed" means an earlier
        // unsubscribe is still unloading it. Either way Codex says
        // `thread/closed` once the writer lock is free.
        if (await closed) return "unloaded";
        // A delayed thread close says nothing about the health of other
        // threads. Keep serving them, with no new arrivals, until last detach.
        host.poison();
        return "timeout";
      },
      isGone: () => gone,
      stderrTail: () => stderrTail,
      kill: () => {
        forgetShared();
        if (gone) return;
        try { reader.close(); } catch { /* ignore */ }
        killTimer = args.terminate(proc, killTimer);
      },
      killImmediate: () => {
        forgetShared();
        if (gone) return;
        if (killTimer) {
          clearTimeout(killTimer);
          killTimer = null;
        }
        try { reader.close(); } catch { /* ignore */ }
        // Non-blocking tree kill (async `taskkill /T /F` on Windows, `-pgid`
        // SIGKILL on POSIX) so shutdown preludes never block the event loop.
        terminateProcessTree(proc, "SIGKILL");
      },
      killSync: () => {
        forgetShared();
        if (gone) return;
        if (killTimer) {
          clearTimeout(killTimer);
          killTimer = null;
        }
        try { reader.close(); } catch { /* ignore */ }
        terminateProcessTreeSync(proc, "SIGKILL");
      },
    };
    if ((proc.exitCode ?? null) === null && (proc.signalCode ?? null) === null) {
      process.once("exit", onProcessExit);
    }
    return host;
  };

  return {
    acquire: ({ key, spawn }) => {
      if (key != null) {
        const existing = shared.get(key);
        if (existing && isCodexAppServerProcessAlive(existing.process)) return existing;
        if (existing) shared.delete(key);
      }
      const host = createHost(key, spawn());
      if (!host.isGone()) live.add(host);
      if (key != null) shared.set(key, host);
      return host;
    },
    size: () => shared.size,
    unloadReleasedThread: async ({ threadId, except, timeoutMs }) => {
      const outcomes = await Promise.all([...live]
        .filter((host) => host !== except)
        .map((host) => host.unloadReleasedThread(threadId, timeoutMs)));
      const held = outcomes.filter((outcome) => outcome === "unloaded" || outcome === "timeout");
      return { found: held.length, unloaded: held.length > 0 && held.every((outcome) => outcome === "unloaded") };
    },
    disposeAll: (options?: { immediate?: boolean }) => {
      shared.clear();
      const newlyStopping = [...live];
      live.clear();
      for (const host of newlyStopping) {
        if (!host.isGone()) terminating.add(host);
      }
      if (options?.immediate) {
        for (const host of [...terminating]) {
          host.killImmediate();
        }
        return;
      }
      for (const host of newlyStopping) {
        host.kill();
      }
    },
  };
}
