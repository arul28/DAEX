import { trackWorkerExits } from "../../sentry/workerFailures";
import type { ChildProcess } from "node:child_process";
import { randomUUID } from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import type { Logger } from "../logging/logger";
import { providerMakesImages } from "../ai/providerMachineSettings";
import { terminateChildProcessTree } from "../shared/utils";
import type {
  DroidSdkAskUserRequest,
  DroidSdkAskUserResponse,
  DroidSdkPermissionDecision,
  DroidSdkPermissionRequest,
  DroidSdkReady,
  DroidSdkReasoningEffort,
  DroidSdkRunResult,
  DroidSdkSendPrompt,
  DroidSdkSessionSettings,
  DroidSdkWorkerInit,
  DroidSdkWorkerRequest,
  DroidSdkWorkerResponse,
} from "./droidSdkProtocol";
import { startSdkWorker } from "./sdkWorkerProcess";
import { pinnedToolSelfUpdateEnv } from "../../../shared/pinnedToolSpawnEnv";

type PendingRpc = {
  resolve: (value: unknown) => void;
  reject: (error: Error) => void;
  type: DroidSdkWorkerRequest["type"];
  timer?: NodeJS.Timeout;
};

const DROID_RPC_TIMEOUT_MS: Partial<Record<DroidSdkWorkerRequest["type"], number>> = {
  init: 45_000,
  settings_update: 20_000,
  cancel: 10_000,
  kill_worker: 15_000,
  fork_session: 30_000,
  kill_background: 15_000,
  steer: 15_000,
  compact: 180_000,
  rewind: 60_000,
};

/**
 * RPCs that mutate/replace the worker's live Droid session. If one times out,
 * the worker may still complete the replacement in the background, so retiring
 * the worker guarantees future turns respawn from the persisted session ID
 * instead of diverging onto an unsaved replacement session.
 */
const SESSION_REPLACING_DROID_RPCS = new Set<DroidSdkWorkerRequest["type"]>(["compact", "rewind"]);
const retiredPooled = new WeakSet<DroidSdkPooled>();

export type DroidSdkBridge = {
  onEvent: ((event: unknown) => void) | null;
  onPermissionRequest: ((request: DroidSdkPermissionRequest) => Promise<DroidSdkPermissionDecision>) | null;
  onAskUserRequest: ((request: DroidSdkAskUserRequest) => Promise<DroidSdkAskUserResponse>) | null;
  onReady: ((ready: DroidSdkReady) => void) | null;
  /** The worker process is gone, with a request open or not. */
  onExit?: (() => void) | null;
};

export type DroidSdkPooled = {
  process: ChildProcess;
  bridge: DroidSdkBridge;
  sdkSessionId: string | null;
  /** The ADE framing the worker created `sdkSessionId` with; null after a resume. */
  systemPromptAppend: string | null;
  currentModelId: string | null;
  availableModels: DroidSdkReady["availableModels"];
  request: <T = unknown>(type: DroidSdkWorkerRequest["type"], payload?: unknown) => Promise<T>;
  sendPrompt: (payload: DroidSdkSendPrompt) => Promise<DroidSdkRunResult>;
  updateSettings: (settings: DroidSdkSessionSettings) => Promise<DroidSdkReady>;
  cancel: () => Promise<void>;
  killWorker: (workerSessionId: string) => Promise<void>;
  dispose: () => void;
};

/**
 * False once the worker exited, was killed, or its IPC channel closed. The
 * channel can close before the exit event, so `connected` is read too.
 */
export function isDroidSdkPooledAlive(pooled: DroidSdkPooled): boolean {
  return !retiredPooled.has(pooled) && pooled.process.exitCode == null && !pooled.process.killed && pooled.process.connected !== false;
}

let droidSdkGenCounter = 0;
const pools = new Map<string, { ref: number; generation: number; pooled: DroidSdkPooled }>();
const pendingInits = new Map<string, Promise<DroidSdkPooled>>();
const STALE_INIT_RETRY_LIMIT = 2;
// @factory/droid-sdk's ProcessTransport.close() (0.9.x through 0.11) gives `droid` a 2s grace
// period before escalating to SIGKILL; force-kill the worker only after that
// grace plus headroom, or the worker dies mid-close and leaves `droid` behind.
const WORKER_FORCE_KILL_DELAY_MS = 6_000;
const moduleDir =
  typeof __dirname === "string"
    ? __dirname
    : path.dirname(fileURLToPath(import.meta.url));

function resolveWorkerPath(): string {
  const candidates = [
    path.join(moduleDir, "droidSdkWorker.cjs"),
    path.join(process.cwd(), "dist", "main", "droidSdkWorker.cjs"),
  ];
  for (const candidate of candidates) {
    if (fs.existsSync(candidate)) return candidate;
  }
  return candidates[0]!;
}

/** The worker's env, which the Droid it spawns inherits: ADE's pinned Droid never updates itself. */
function sanitizeEnv(base: NodeJS.ProcessEnv): NodeJS.ProcessEnv {
  return { ...base, ...pinnedToolSelfUpdateEnv("droid") };
}

/**
 * The reasoning effort ADE last stated for each chat's Droid session, across
 * workers. A model switch replaces the worker but resumes the same Droid
 * session, which keeps that effort; the next worker needs to know ADE put it
 * there to reset it once the chat has none. In memory only: after an app
 * restart a resumed session keeps its effort until the chat states one.
 */
const statedReasoningEffortByChat = new Map<string, DroidSdkReasoningEffort>();
const STATED_REASONING_EFFORT_LIMIT = 512;

function setStatedReasoningEffort(chatSessionId: string, effort: DroidSdkReasoningEffort | null): void {
  statedReasoningEffortByChat.delete(chatSessionId);
  if (!effort) return;
  statedReasoningEffortByChat.set(chatSessionId, effort);
  if (statedReasoningEffortByChat.size > STATED_REASONING_EFFORT_LIMIT) {
    const oldest = statedReasoningEffortByChat.keys().next().value;
    if (oldest !== undefined) statedReasoningEffortByChat.delete(oldest);
  }
}

/**
 * Keep what one settings update states. An effort the update names is stated
 * from the moment it is sent. A cleared effort stays remembered until the
 * worker reports that its reset landed: a reset that failed (Droid's model
 * list could not be read) leaves the effort on the session, and the next
 * worker must still reset it.
 */
async function trackStatedReasoningEffort<T extends { statedReasoningEffort?: DroidSdkReasoningEffort | null }>(
  chatSessionId: string,
  settings: DroidSdkSessionSettings | undefined,
  update: Promise<T>,
): Promise<T> {
  const requested = settings?.reasoningEffort?.trim();
  if (requested) setStatedReasoningEffort(chatSessionId, requested as DroidSdkReasoningEffort);
  const result = await update;
  if (settings && !requested) {
    // A worker that reports nothing is taken at the update's word.
    const reported = result?.statedReasoningEffort;
    setStatedReasoningEffort(chatSessionId, reported === undefined ? null : reported);
  }
  return result;
}

export async function acquireDroidSdkConnection(args: {
  poolKey: string;
  droidPath: string;
  workspacePath: string;
  sessionId: string;
  resumeSessionId?: string | null;
  settings: DroidSdkSessionSettings;
  mcpServers?: unknown[];
  allowedMcpServerNames?: readonly string[];
  /** ADE's framing for Droid's system prompt; used only when a session is created. */
  systemPromptAppend?: string | null;
  baseEnv?: NodeJS.ProcessEnv;
  logger?: Logger;
}): Promise<{ pooled: DroidSdkPooled; generation: number }> {
  for (let staleInitRetries = 0; ; staleInitRetries += 1) {
    const existing = pools.get(args.poolKey);
    if (existing && isDroidSdkPooledAlive(existing.pooled)) {
      existing.ref += 1;
      return { pooled: existing.pooled, generation: existing.generation };
    }
    if (existing) pools.delete(args.poolKey);

    let initOwner = false;
    let init = pendingInits.get(args.poolKey);
    if (!init) {
      initOwner = true;
      init = createDroidSdkConnection(args).finally(() => pendingInits.delete(args.poolKey));
      pendingInits.set(args.poolKey, init);
    }

    const pooled = await init;
    const entry = pools.get(args.poolKey);
    const live = entry?.pooled === pooled && isDroidSdkPooledAlive(pooled);
    if (!entry || !live) {
      if (initOwner) {
        throw new Error("Droid SDK worker was disposed during initialization.");
      }
      if (staleInitRetries >= STALE_INIT_RETRY_LIMIT) {
        throw new Error("Droid SDK worker initialization did not settle after retries.");
      }
      continue;
    }
    if (!initOwner) entry.ref += 1;
    return { pooled: entry.pooled, generation: entry.generation };
  }
}

async function createDroidSdkConnection(args: Parameters<typeof acquireDroidSdkConnection>[0]): Promise<DroidSdkPooled> {
  const child = startSdkWorker({
    worker: "droid",
    workerPath: resolveWorkerPath,
    argv: [],
    cwd: args.workspacePath,
    env: sanitizeEnv(args.baseEnv ?? process.env),
  });
  const pending = new Map<string, PendingRpc>();
  const exits = trackWorkerExits("droid");
  const bridge: DroidSdkBridge = {
    onEvent: null,
    onPermissionRequest: null,
    onAskUserRequest: null,
    onReady: null,
  };
  const workerIpcClosedError = () => new Error("Droid SDK worker IPC channel is closed.");
  const normalizeIpcSendError = (error: unknown): Error => (
    error instanceof Error ? error : new Error(String(error))
  );
  const sendWorkerMessage = (
    message: DroidSdkWorkerRequest,
    onError?: (error: Error) => void,
  ): boolean => {
    if (child.exitCode != null || child.killed || child.connected === false) {
      onError?.(workerIpcClosedError());
      return false;
    }
    try {
      child.send(message, (error) => {
        if (error) onError?.(normalizeIpcSendError(error));
      });
      return true;
    } catch (error) {
      onError?.(normalizeIpcSendError(error));
      return false;
    }
  };
  const rejectPending = (error: Error) => {
    for (const [, waiter] of pending) {
      if (waiter.timer) clearTimeout(waiter.timer);
      waiter.reject(error);
    }
    pending.clear();
  };
  const cleanupPoolEntry = (pooledRef: DroidSdkPooled) => {
    for (const [poolKey, entry] of pools) {
      if (entry.pooled === pooledRef) pools.delete(poolKey);
    }
  };

  child.stdout?.on("data", (chunk) => {
    const text = Buffer.isBuffer(chunk) ? chunk.toString("utf8") : String(chunk);
    if (text.trim()) args.logger?.debug("agent_chat.droid_sdk_worker_stdout", { text: text.trim() });
  });
  child.stderr?.on("data", (chunk) => {
    const text = Buffer.isBuffer(chunk) ? chunk.toString("utf8") : String(chunk);
    if (text.trim()) args.logger?.warn("agent_chat.droid_sdk_worker_stderr", { text: text.trim() });
  });

  const pooled: DroidSdkPooled = {
    process: child,
    bridge,
    sdkSessionId: null,
    systemPromptAppend: null,
    currentModelId: null,
    availableModels: [],
    request: <T = unknown>(type: DroidSdkWorkerRequest["type"], payload?: unknown) => {
      const requestId = randomUUID();
      return new Promise<T>((resolve, reject) => {
        const timeoutMs = DROID_RPC_TIMEOUT_MS[type];
        const waiter: PendingRpc = {
          resolve: (value) => resolve(value as T),
          reject,
          type,
        };
        if (timeoutMs != null) {
          waiter.timer = setTimeout(() => {
            const timedOut = pending.get(requestId);
            if (!timedOut) return;
            pending.delete(requestId);
            if (SESSION_REPLACING_DROID_RPCS.has(type)) {
              pooled.dispose();
            }
            timedOut.reject(new Error(`Droid SDK ${type} timed out after ${Math.round(timeoutMs / 1000)}s.`));
          }, timeoutMs);
          waiter.timer.unref?.();
        }
        pending.set(requestId, waiter);
        const sent = sendWorkerMessage({ type, requestId, payload } as DroidSdkWorkerRequest, (error) => {
          const current = pending.get(requestId);
          if (!current) return;
          if (current.timer) clearTimeout(current.timer);
          pending.delete(requestId);
          current.reject(error);
        });
        if (!sent) {
          const unsent = pending.get(requestId);
          if (unsent) {
            if (unsent.timer) clearTimeout(unsent.timer);
            pending.delete(requestId);
            reject(workerIpcClosedError());
          }
        }
      });
    },
    sendPrompt: (payload) =>
      trackStatedReasoningEffort(args.sessionId, payload.settings, pooled.request<DroidSdkRunResult>("send", payload)),
    updateSettings: (settings) =>
      trackStatedReasoningEffort(args.sessionId, settings, pooled.request<DroidSdkReady>("settings_update", settings)),
    cancel: () => pooled.request("cancel"),
    killWorker: (workerSessionId) => pooled.request("kill_worker", { workerSessionId }),
    dispose: () => {
      retiredPooled.add(pooled);
      cleanupPoolEntry(pooled);
      rejectPending(new Error("Droid SDK worker disposed."));
      sendWorkerMessage({ type: "dispose", requestId: randomUUID() } as DroidSdkWorkerRequest);
      setTimeout(() => {
        if (child.exitCode != null || child.killed) return;
        // `child.kill("SIGTERM")` is a single-PID TerminateProcess on Windows,
        // so the `droid` process the worker spawned (and anything it spawned in
        // turn) is orphaned rather than reaped. terminateChildProcessTree() uses
        // `taskkill /T` on win32 and the process group elsewhere.
        terminateChildProcessTree(child, null, 1_500).unref();
      }, WORKER_FORCE_KILL_DELAY_MS).unref();
    },
  };

  child.on("message", (raw: unknown) => {
    const message = raw as DroidSdkWorkerResponse;
    if (!message || typeof message !== "object" || !("type" in message)) return;
    if (message.type === "response") {
      const waiter = pending.get(message.requestId);
      if (!waiter) return;
      if (waiter.timer) clearTimeout(waiter.timer);
      pending.delete(message.requestId);
      if (message.ok) waiter.resolve(message.result);
      else waiter.reject(new Error(`Droid SDK ${waiter.type} failed: ${message.error || "unknown error"}`));
      return;
    }
    if (message.type === "ready") {
      pooled.sdkSessionId = message.ready.sessionId;
      pooled.systemPromptAppend = message.ready.systemPromptAppend ?? null;
      pooled.currentModelId = message.ready.currentModelId;
      pooled.availableModels = message.ready.availableModels;
      bridge.onReady?.(message.ready);
      return;
    }
    if (message.type === "sdk_event") {
      bridge.onEvent?.(message.event);
      return;
    }
    if (message.type === "permission_request") {
      void (async () => {
        let decision: DroidSdkPermissionDecision;
        try {
          decision = bridge.onPermissionRequest
            ? await bridge.onPermissionRequest(message.request)
            : { selectedOption: "cancel", comment: "DAEX is not ready to approve Droid tool calls." };
        } catch (error) {
          args.logger?.error("agent_chat.droid_sdk_permission_error", {
            // The Error itself, so `logBridge` lifts it into the Sentry event
            // and the issue groups by the real failure; `errorText` keeps the
            // sentence on disk, which `JSON.stringify` writes an Error without.
            error,
            errorText: error instanceof Error ? error.message : String(error),
          });
          decision = { selectedOption: "cancel", comment: "Droid permission evaluation failed." };
        }
        sendWorkerMessage({
          type: "permission_response",
          requestId: message.requestId,
          payload: decision,
        } as DroidSdkWorkerRequest, (error) => {
          args.logger?.warn?.("agent_chat.droid_sdk_permission_response_failed", {
            error: error.message,
          });
        });
      })();
      return;
    }
    if (message.type === "ask_user_request") {
      void (async () => {
        let response: DroidSdkAskUserResponse;
        try {
          response = bridge.onAskUserRequest
            ? await bridge.onAskUserRequest(message.request)
            : { cancelled: true, answers: [] };
        } catch (error) {
          args.logger?.error("agent_chat.droid_sdk_ask_user_error", {
            // The Error itself, so `logBridge` lifts it into the Sentry event
            // and the issue groups by the real failure; `errorText` keeps the
            // sentence on disk, which `JSON.stringify` writes an Error without.
            error,
            errorText: error instanceof Error ? error.message : String(error),
          });
          response = { cancelled: true, answers: [] };
        }
        sendWorkerMessage({
          type: "ask_user_response",
          requestId: message.requestId,
          payload: response,
        } as DroidSdkWorkerRequest, (error) => {
          args.logger?.warn?.("agent_chat.droid_sdk_ask_user_response_failed", {
            error: error.message,
          });
        });
      })();
      return;
    }
    if (message.type === "log") {
      const level = message.level === "error" ? "warn" : message.level;
      args.logger?.[level]?.("agent_chat.droid_sdk_worker_log", {
        message: message.message,
        detail: message.detail,
      });
      exits.log(message);
    }
  });

  child.on("error", (error) => {
    rejectPending(normalizeIpcSendError(error));
    cleanupPoolEntry(pooled);
  });

  child.on("exit", (code, signal) => {
    if (!retiredPooled.has(pooled) && !child.killed) exits.exit(code, signal, pending.size);
    rejectPending(new Error(`Droid SDK worker exited (${code ?? signal ?? "unknown"}).`));
    cleanupPoolEntry(pooled);
    bridge.onExit?.();
  });

  const inheritedEffort = args.resumeSessionId ? statedReasoningEffortByChat.get(args.sessionId) : undefined;
  const initPayload: DroidSdkWorkerInit = {
    sessionId: args.sessionId,
    laneRoot: args.workspacePath,
    droidPath: args.droidPath,
    resumeSessionId: args.resumeSessionId ?? null,
    settings: args.settings,
    ...(inheritedEffort ? { statedReasoningEffort: inheritedEffort } : {}),
    ...(args.mcpServers?.length ? { mcpServers: args.mcpServers } : {}),
    ...(args.allowedMcpServerNames
      ? { allowedMcpServerNames: [...args.allowedMcpServerNames] }
      : {}),
    ...(providerMakesImages("droid") ? {} : { disabledToolIds: ["GenerateImage"] }),
    ...(args.systemPromptAppend?.trim() ? { systemPromptAppend: args.systemPromptAppend } : {}),
  };
  let ready: DroidSdkReady;
  try {
    ready = await trackStatedReasoningEffort(
      args.sessionId,
      args.settings,
      pooled.request<DroidSdkReady>("init", initPayload),
    );
  } catch (error) {
    pooled.dispose();
    throw error;
  }
  pooled.sdkSessionId = ready.sessionId;
  exits.ready = true;
  pooled.systemPromptAppend = ready.systemPromptAppend ?? null;
  pooled.currentModelId = ready.currentModelId;
  pooled.availableModels = ready.availableModels;
  const generation = ++droidSdkGenCounter;
  pools.set(args.poolKey, { ref: 1, generation, pooled });
  return pooled;
}

export function releaseDroidSdkConnection(poolKey: string, generation?: number): void {
  const entry = pools.get(poolKey);
  if (!entry) return;
  if (generation !== undefined && entry.generation !== generation) return;
  entry.ref -= 1;
  if (entry.ref < 0) entry.ref = 0;
  if (entry.ref <= 0) {
    entry.pooled.dispose();
    pools.delete(poolKey);
  }
}

/** Dispose every pooled Droid SDK worker (called on app/brain shutdown). */
export function disposeAllDroidSdkConnections(): void {
  const entries = [...pools.values()];
  pools.clear();
  for (const entry of entries) {
    entry.pooled.dispose();
  }
}
