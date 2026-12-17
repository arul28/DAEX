/**
 * Parent-death watchdog for the embedded runtime profile.
 *
 * An embedded runtime is spawned by an external host (the ADE SDK) as a child
 * process. The SDK kills it on `dispose()` and from its process-exit hooks, but
 * neither of those runs when the host dies without unwinding: SIGKILL, a crashed
 * Electron renderer, a debugger detach, `kill -9` from a test harness. On POSIX
 * an orphaned child is simply reparented to init and keeps running — it does NOT
 * die with its parent. The observed symptom is accumulating runtime processes,
 * each holding an isolated ADE home and a listening socket.
 *
 * There is no portable "die with parent" primitive (Linux has PR_SET_PDEATHSIG,
 * macOS has nothing, Windows needs a job object), so this polls instead. Polling
 * is also the only approach that survives the host being SIGKILLed, which is
 * precisely the case the deliberate teardown paths miss.
 *
 * Gated to the embedded profile by its call site: no other runtime has an owner
 * whose death should end it, and a brain that exited because some unrelated pid
 * vanished would be a far worse bug than the leak this fixes.
 */

import {
  DEFAULT_PARENT_DEATH_POLL_MS,
  processIsAlive,
  startParentDeathWatchdog,
  validateParentPid,
  type ParentDeathWatchdogOptions,
} from "../../../../desktop/src/main/services/shared/processOrphans";

export {
  DEFAULT_PARENT_DEATH_POLL_MS,
  processIsAlive,
  startParentDeathWatchdog,
  validateParentPid,
  type ParentDeathWatchdogOptions,
};

/**
 * Parses the spawner-supplied pid from `ADE_EMBEDDED_PARENT_PID`. Returns null
 * for absent or malformed input.
 *
 * Named for the embedded runtime rather than `readParentPid`, which is a
 * different function in `serviceManager/common.ts` that asks the OS for a
 * process's parent. Two same-named exports one import away from each other is a
 * wrong-import waiting to happen, and both return `number | null`.
 */
export function readEmbeddedParentPid(value: string | undefined | null): number | null {
  const trimmed = typeof value === "string" ? value.trim() : "";
  if (!trimmed.length) return null;
  // Deliberately strict: Number() accepts "0x10" and "1e3", neither of which a
  // spawner would ever legitimately send, and both of which would make a typo
  // resolve to some unrelated live process. Surrounding whitespace is trimmed
  // above and does not count as malformed.
  if (!/^\d+$/.test(trimmed)) return null;
  const parsed = Number.parseInt(trimmed, 10);
  return Number.isSafeInteger(parsed) ? parsed : null;
}

/** The env var an SDK host puts its per-spawn secret in. */
export const EMBEDDED_HOST_TOKEN_ENV = "ADE_EMBEDDED_HOST_TOKEN";

/**
 * Reads and REMOVES the SDK host's per-spawn secret from `env`, so nothing this
 * runtime spawns inherits it. Null outside the embedded profile (the variable is
 * still removed) and for a value too short to be a real secret.
 */
export function takeEmbeddedHostToken(env: NodeJS.ProcessEnv, embedded: boolean): string | null {
  const raw = env[EMBEDDED_HOST_TOKEN_ENV];
  delete env[EMBEDDED_HOST_TOKEN_ENV];
  const token = typeof raw === "string" ? raw.trim() : "";
  return embedded && token.length >= 32 ? token : null;
}
