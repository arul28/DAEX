import { crashExit, reportChildExit } from "../../sentry/childExit";
import { spawn, type ChildProcessByStdio } from "node:child_process";
import fs from "node:fs";
import type { Readable, Writable } from "node:stream";
import { StringDecoder } from "node:string_decoder";
import type { Logger } from "../logging/logger";

/**
 * Keeps one transcribe-cli running in its `--ade-server` worker mode (see
 * apps/desktop/native/ADETranscribeServer/ade_server.cpp) so the ~464 MB
 * Parakeet model is loaded once instead of on every recording.
 *
 * Lifecycle rules:
 *  - one worker, one request at a time; callers that cannot wait use `tryRun`.
 *  - every request has a deadline; a missed deadline kills the worker.
 *  - a crash, a timeout or a failed load counts as a failure; after
 *    MAX_CONSECUTIVE_FAILURES (or any failure before the worker is ready) the
 *    worker stays off for a cool-down, and callers use the one-shot CLI.
 *  - an illegal-instruction exit turns it off for the life of the app.
 *  - an idle worker is shut down after `idleUnloadMs` to give the memory back.
 *  - stdin EOF is the shutdown signal, so a crashed or killed Electron also
 *    takes the worker down.
 */

export type PersistentWorkerConfig = {
  binaryPath: string;
  modelPath: string;
  threads: number;
};

export class PersistentTranscriberError extends Error {
  /** `unavailable` and `busy` are refusals before any work started. */
  kind: "unavailable" | "busy" | "failed" | "timeout";
  constructor(kind: PersistentTranscriberError["kind"], message: string) {
    super(message);
    this.name = "PersistentTranscriberError";
    this.kind = kind;
  }
}

export type PersistentTranscriber = {
  /** Start (or keep) a worker for `config`; resolves once the model is loaded. */
  ensureReady: (config: PersistentWorkerConfig) => Promise<void>;
  /** True while a worker may be started (not in a failure cool-down). */
  isAvailable: () => boolean;
  /** Transcribe on the worker, starting it and waiting for a running request if needed. */
  run: (config: PersistentWorkerConfig, samples: Float32Array, timeoutMs: number) => Promise<string>;
  /** Transcribe only if a loaded worker is idle right now; otherwise reject at once. */
  tryRun: (config: PersistentWorkerConfig, samples: Float32Array, timeoutMs: number) => Promise<string>;
  /** Push the idle shutdown out (the user is about to dictate). */
  touch: () => void;
  /** Release the file before uninstall, without disabling later downloads. */
  unload: () => Promise<void>;
  dispose: () => void;
};

const PROTOCOL_VERSION = 1;
const HEADER_BYTES = 16;
const MAX_CONSECUTIVE_FAILURES = 3;
const STDERR_TAIL_CHARS = 2_000;
const STOP_GRACE_MS = 2_000;
// Matches the helper's default --max-samples (15 minutes of 16 kHz audio).
export const PERSISTENT_MAX_SAMPLES = 16_000 * 60 * 15;

type PendingRequest = {
  id: number;
  resolve: (text: string) => void;
  reject: (error: PersistentTranscriberError) => void;
  timer: NodeJS.Timeout;
  /** Resolves (never rejects) once the request settles either way. */
  settled: Promise<void>;
};

type Worker = {
  key: string;
  child: ChildProcessByStdio<Writable, Readable, Readable>;
  state: "loading" | "ready" | "dead";
  ready: Promise<void>;
  cancelLoad: (reason: string) => void;
  pending: PendingRequest | null;
  stderrTail: string;
};

// Windows NTSTATUS for an illegal instruction, as an unsigned 32-bit exit code.
const STATUS_ILLEGAL_INSTRUCTION = 0xc000001d;

/**
 * The binary targets AVX2 on x86-64, so an older CPU dies on its first vector
 * instruction: SIGILL on macOS/Linux, STATUS_ILLEGAL_INSTRUCTION on Windows.
 */
export function isUnsupportedCpuExit(exitCode: number | null, signal: NodeJS.Signals | null): boolean {
  return signal === "SIGILL" || (exitCode != null && exitCode >>> 0 === STATUS_ILLEGAL_INSTRUCTION);
}

function configKey(config: PersistentWorkerConfig): string {
  let modelStamp = "";
  try {
    const stat = fs.statSync(config.modelPath);
    modelStamp = `${stat.size}:${stat.mtimeMs}`;
  } catch {
    // A missing model fails at load; the key only needs to change when it does.
  }
  return [config.binaryPath, config.modelPath, modelStamp, config.threads].join("\0");
}

function encodeRequest(id: number, samples: Float32Array): Buffer {
  const buffer = Buffer.allocUnsafe(HEADER_BYTES + samples.length * 4);
  buffer.write("ADS1", 0, "ascii");
  buffer.writeUInt32LE(id >>> 0, 4);
  buffer.writeUInt32LE(samples.length, 8);
  buffer.writeUInt32LE(0, 12);
  if (samples.length > 0) {
    const bytes = new Uint8Array(samples.buffer, samples.byteOffset, samples.length * 4);
    if (new Uint8Array(new Uint16Array([1]).buffer)[0] === 1) {
      buffer.set(bytes, HEADER_BYTES);
    } else {
      for (let i = 0; i < samples.length; i += 1) buffer.writeFloatLE(samples[i]!, HEADER_BYTES + i * 4);
    }
  }
  return buffer;
}

export function createPersistentTranscriber({
  logger,
  idleUnloadMs,
  loadTimeoutMs,
  failureCooldownMs,
}: {
  logger: Logger;
  idleUnloadMs: number;
  loadTimeoutMs: number;
  failureCooldownMs: number;
}): PersistentTranscriber {
  let worker: Worker | null = null;
  // Idle retirement clears worker before the OS releases the mapped model.
  const openWorkers = new Set<Promise<void>>();
  let nextId = 1;
  let consecutiveFailures = 0;
  let disabledUntil = 0;
  let disabledForever = false;
  let disposed = false;
  let idleTimer: NodeJS.Timeout | null = null;
  // Tail of the request chain used by `run`; `tryRun` never joins it.
  let runTail: Promise<unknown> = Promise.resolve();

  const isAvailable = () => !disposed && !disabledForever && Date.now() >= disabledUntil;

  const clearIdleTimer = () => {
    if (idleTimer) {
      clearTimeout(idleTimer);
      idleTimer = null;
    }
  };

  const recordFailure = (reason: string, options: { beforeReady?: boolean; forever?: boolean } = {}) => {
    consecutiveFailures += 1;
    if (options.forever) {
      disabledForever = true;
    } else if (options.beforeReady || consecutiveFailures >= MAX_CONSECUTIVE_FAILURES) {
      disabledUntil = Date.now() + failureCooldownMs;
      consecutiveFailures = 0;
    }
    logger.warn("transcription.worker_failed", {
      reason,
      disabledForever,
      disabledForMs: Math.max(0, disabledUntil - Date.now()),
    });
  };

  const stopWorker = (target: Worker, reason: string) => {
    if (target.state === "dead") return;
    if (target.state === "loading") {
      // Disposal and model replacement can arrive before the first reply.
      // The close handler ignores dead workers, so release waiters here.
      target.cancelLoad(reason);
    }
    target.state = "dead";
    if (worker === target) worker = null;
    clearIdleTimer();
    const pending = target.pending;
    target.pending = null;
    if (pending) {
      clearTimeout(pending.timer);
      pending.reject(new PersistentTranscriberError("failed", `speech worker stopped: ${reason}`));
    }
    // Closing stdin is the graceful shutdown; force it if the worker lingers.
    try {
      target.child.stdin.end();
    } catch {
      // already closed
    }
    // This native helper has no child processes. A timed-out inference can
    // hold the GPU and model until killed, competing with its own fallback.
    const kill = () => {
      if (target.child.exitCode == null && target.child.signalCode == null) {
        try {
          target.child.kill("SIGKILL");
        } catch {
          // best-effort
        }
      }
    };
    if (reason === "request timeout" || reason === "load timeout") kill();
    else setTimeout(kill, STOP_GRACE_MS).unref?.();
  };

  const scheduleIdleUnload = () => {
    clearIdleTimer();
    if (!worker || worker.state !== "ready" || worker.pending || idleUnloadMs <= 0) return;
    const target = worker;
    idleTimer = setTimeout(() => {
      idleTimer = null;
      if (worker === target && target.state === "ready" && !target.pending) {
        logger.info("transcription.worker_idle_unload", { idleMs: idleUnloadMs });
        stopWorker(target, "idle");
      }
    }, idleUnloadMs);
    idleTimer.unref?.();
  };

  const startWorker = (config: PersistentWorkerConfig, key: string): Worker => {
    const startedAt = Date.now();
    const child = spawn(
      config.binaryPath,
      ["--ade-server", "-m", config.modelPath, "--threads", String(config.threads), "-l", "en"],
      { stdio: ["pipe", "pipe", "pipe"], windowsHide: true },
    );
    const closed = new Promise<void>((resolve) => child.once("close", () => resolve()));
    openWorkers.add(closed);
    void closed.then(() => openWorkers.delete(closed));
    let markReady!: () => void;
    let failReady!: (error: PersistentTranscriberError) => void;
    const target: Worker = {
      key,
      child,
      state: "loading",
      ready: new Promise<void>((resolve, reject) => {
        markReady = resolve;
        failReady = reject;
      }),
      cancelLoad(reason) {
        clearTimeout(loadTimer);
        failReady(new PersistentTranscriberError("unavailable", `speech worker stopped: ${reason}`));
      },
      pending: null,
      stderrTail: "",
    };
    // Nobody may be awaiting `ready` (prepare is fire-and-forget).
    target.ready.catch(() => {});

    const loadTimer = setTimeout(() => {
      if (target.state !== "loading") return;
      recordFailure("load_timeout", { beforeReady: true });
      failReady(new PersistentTranscriberError("timeout", `speech worker did not load within ${Math.round(loadTimeoutMs / 1000)}s`));
      stopWorker(target, "load timeout");
    }, loadTimeoutMs);
    loadTimer.unref?.();

    const decoder = new StringDecoder("utf8");
    let lineBuffer = "";
    const handleLine = (line: string) => {
      if (!line.startsWith("{")) return;
      let message: { type?: string; id?: number; ok?: boolean; text?: string; error?: string; protocol?: number; load_ms?: number; backend?: string };
      try {
        message = JSON.parse(line);
      } catch {
        return;
      }
      if (message.type === "ready" && target.state === "loading") {
        clearTimeout(loadTimer);
        if (message.protocol !== PROTOCOL_VERSION) {
          recordFailure(`protocol_${String(message.protocol)}`, { forever: true });
          stopWorker(target, "protocol mismatch");
          return;
        }
        target.state = "ready";
        logger.info("transcription.worker_ready", {
          durationMs: Date.now() - startedAt,
          loadMs: message.load_ms,
          backend: message.backend,
        });
        markReady();
        scheduleIdleUnload();
        return;
      }
      if (message.type === "result" && target.pending && message.id === target.pending.id) {
        const pending = target.pending;
        target.pending = null;
        clearTimeout(pending.timer);
        if (message.ok) {
          consecutiveFailures = 0;
          pending.resolve(typeof message.text === "string" ? message.text : "");
        } else {
          pending.reject(new PersistentTranscriberError("failed", message.error || "speech worker failed"));
        }
        scheduleIdleUnload();
      }
    };
    child.stdout.on("data", (chunk: Buffer) => {
      lineBuffer += decoder.write(chunk);
      let newline = lineBuffer.indexOf("\n");
      while (newline >= 0) {
        handleLine(lineBuffer.slice(0, newline).trim());
        lineBuffer = lineBuffer.slice(newline + 1);
        newline = lineBuffer.indexOf("\n");
      }
    });
    child.stderr.on("data", (chunk: Buffer) => {
      target.stderrTail = (target.stderrTail + chunk.toString()).slice(-STDERR_TAIL_CHARS);
    });
    // EPIPE when the worker died mid-write; the exit handler reports it.
    child.stdin.on("error", () => {});
    child.on("error", (error) => {
      clearTimeout(loadTimer);
      if (target.state === "dead") return;
      const wasLoading = target.state === "loading";
      recordFailure(`spawn_error: ${error.message}`, { beforeReady: wasLoading });
      stopWorker(target, error.message);
    });
    // "close", not "exit": stdout is drained first, so a final reply is not lost.
    child.on("close", (exitCode, signal) => {
      clearTimeout(loadTimer);
      if (target.state === "dead") {
        logger.info("transcription.worker_exit", { exitCode, signal });
        return;
      }
      const wasLoading = target.state === "loading";
      const crashedMidRequest = Boolean(target.pending);
      const reason = `exit ${signal ? `signal ${signal}` : `code ${exitCode}`}`;
      logger.warn("transcription.worker_exit_unexpected", {
        exitCode,
        signal,
        wasLoading,
        crashedMidRequest,
        stderr: target.stderrTail.slice(-500),
      });
      if (isUnsupportedCpuExit(exitCode, signal)) {
        recordFailure("unsupported_cpu", { forever: true });
        reportChildExit("transcribe_unsupported_cpu");
      } else if (wasLoading || crashedMidRequest || exitCode !== 0) {
        // A failed first load cools down immediately. Only repeated exits
        // in service exhaust the running worker's failure budget.
        if (!wasLoading && consecutiveFailures + 1 >= MAX_CONSECUTIVE_FAILURES && crashExit(exitCode, signal)) {
          reportChildExit("transcribe_crash_loop");
        }
        recordFailure(reason, { beforeReady: wasLoading });
      }
      stopWorker(target, reason);
    });

    logger.info("transcription.worker_starting", { threads: config.threads });
    return target;
  };

  const ensureWorker = (config: PersistentWorkerConfig): Worker => {
    if (!isAvailable()) {
      throw new PersistentTranscriberError("unavailable", disposed ? "speech worker disposed" : "speech worker is cooling down after failures");
    }
    const key = configKey(config);
    if (worker && worker.state !== "dead" && worker.key === key) return worker;
    if (worker) stopWorker(worker, "config changed");
    worker = startWorker(config, key);
    return worker;
  };

  const send = (target: Worker, samples: Float32Array, timeoutMs: number): Promise<string> => {
    if (target.state !== "ready" || worker !== target) {
      return Promise.reject(new PersistentTranscriberError("failed", "speech worker is not running"));
    }
    if (target.pending) {
      return Promise.reject(new PersistentTranscriberError("busy", "speech worker is busy"));
    }
    if (samples.length > PERSISTENT_MAX_SAMPLES) {
      return Promise.reject(new PersistentTranscriberError("unavailable", "audio too long for the speech worker"));
    }
    clearIdleTimer();
    let markSettled!: () => void;
    const settled = new Promise<void>((resolve) => {
      markSettled = resolve;
    });
    const request = new Promise<string>((resolve, reject) => {
      const id = nextId;
      nextId = nextId >= 0xffff_fff0 ? 1 : nextId + 1;
      const timer = setTimeout(() => {
        if (target.pending?.id !== id) return;
        recordFailure("request_timeout");
        target.pending = null;
        reject(new PersistentTranscriberError("timeout", `speech worker timed out after ${Math.round(timeoutMs / 1000)}s`));
        stopWorker(target, "request timeout");
      }, timeoutMs);
      timer.unref?.();
      target.pending = { id, resolve, reject, timer, settled };
      try {
        target.child.stdin.write(encodeRequest(id, samples));
      } catch (error) {
        target.pending = null;
        clearTimeout(timer);
        reject(new PersistentTranscriberError("failed", error instanceof Error ? error.message : String(error)));
        stopWorker(target, "write failed");
      }
    });
    void request.then(markSettled, markSettled);
    return request;
  };

  const ensureReady = async (config: PersistentWorkerConfig): Promise<void> => {
    const target = ensureWorker(config);
    await target.ready;
  };

  const run = (config: PersistentWorkerConfig, samples: Float32Array, timeoutMs: number): Promise<string> => {
    const attempt = async (): Promise<string> => {
      const target = ensureWorker(config);
      await target.ready;
      // A `tryRun` may hold the worker; wait for it rather than fail.
      while (target.pending && target.state === "ready") {
        await target.pending.settled;
      }
      return await send(target, samples, timeoutMs);
    };
    const result = runTail.then(attempt, attempt);
    runTail = result.then(
      () => undefined,
      () => undefined,
    );
    return result;
  };

  const tryRun = (config: PersistentWorkerConfig, samples: Float32Array, timeoutMs: number): Promise<string> => {
    if (!isAvailable()) {
      return Promise.reject(new PersistentTranscriberError("unavailable", "speech worker unavailable"));
    }
    const current = worker;
    if (!current || current.state !== "ready" || current.key !== configKey(config)) {
      return Promise.reject(new PersistentTranscriberError("unavailable", "speech worker is not loaded"));
    }
    return send(current, samples, timeoutMs);
  };

  return {
    ensureReady,
    isAvailable,
    run,
    tryRun,
    touch: scheduleIdleUnload,
    async unload() {
      if (worker?.pending) throw new Error("Finish dictation before removing the speech model.");
      if (worker) stopWorker(worker, "model removal");
      await Promise.all(openWorkers);
    },
    dispose() {
      if (disposed) return;
      disposed = true;
      clearIdleTimer();
      if (worker) {
        const target = worker;
        stopWorker(target, "disposed");
        // Disposal runs at app quit; do not rely on the grace timer firing.
        try {
          target.child.kill();
        } catch {
          // best-effort
        }
      }
    },
  };
}
