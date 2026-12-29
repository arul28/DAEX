/**
 * ADE Cloud as a brain reaches it: the account's access and waking a box for
 * use. No Electron, so `ade serve` and the brain's `cloud` actions share it
 * with the desktop's own copy of the same rules.
 */

import { BRAND } from "../../../shared/brand";
import { CLOUD_MACHINE_KEY_METADATA } from "../../../shared/cloudMachineOfInstance";
import { AdeExpectedError } from "../../../shared/expectedError";
import type { AdeAccountMachine } from "../../../shared/types/account";
import type { CloudProvider } from "./cloudProvider";
import { cloudServerFor, getCloudProvider, readCloudAccess, watchCloudAccessForSkills, type CloudAccessDeps } from "./cloudAccess";
import { cloudInstanceForMachine, wakeCloudMachineForUse } from "./cloudSleep";
import { withPendingWake } from "./cloudPendingWakes";
import { resolveCloudRunnerOwner, runnerOwnedBy, type CloudRunnerLaneResolver } from "./cloudRunnerOwner";

/** How long a call waits on the account's computers to tell "asleep" from "offline". */
const ASLEEP_READ_TIMEOUT_MS = 5_000;
/** Bounded retry settings for fail-closed remote-work target verification (`shell-start-parallel-verify`). */
const REMOTE_WORK_VERIFY_MAX_ATTEMPTS = 2;
const REMOTE_WORK_VERIFY_RETRY_DELAY_MS = 250;
/** Opt-in in-memory TTL for remote-work `listInstances` bursts; misses for directory-marked cloud boxes always force a fresh uncached read. */
const REMOTE_WORK_LIST_CACHE_MAX_AGE_MS = 15_000;

/** One read with a time limit. `overdue` aborts at the limit: nothing that starts later may join that read. */
async function readBoundedOnce<T>(
  read: (overdue: AbortSignal) => Promise<T>,
  timeoutMs: number,
  onError?: (error: unknown) => void,
): Promise<T | null> {
  let timer: ReturnType<typeof setTimeout> | null = null;
  const limit = new AbortController();
  try {
    return await Promise.race([
      read(limit.signal).catch((error: unknown) => {
        if (!limit.signal.aborted) onError?.(error);
        return null;
      }),
      new Promise<null>((resolve) => {
        timer = setTimeout(() => {
          limit.abort();
          onError?.(new Error(`Timed out after ${timeoutMs}ms`));
          resolve(null);
        }, timeoutMs);
        timer.unref?.();
      }),
    ]);
  } finally {
    if (timer) clearTimeout(timer);
  }
}

/** Each attempt sends one more read and takes the first answer of any of them, so a slow read still counts. */
async function readWithBoundedRetry<T>(
  read: (overdue: AbortSignal) => Promise<T>,
  options: {
    timeoutMs: number;
    maxAttempts: number;
    retryDelayMs: number;
    onError: (error: unknown, attempt: number) => void;
  },
): Promise<T | null> {
  const reads: Promise<T>[] = [];
  for (let attempt = 1; attempt <= options.maxAttempts; attempt += 1) {
    const value = await readBoundedOnce(
      (overdue) => {
        reads.push(read(overdue).catch((error: unknown) => {
          if (!overdue.aborted) options.onError(error, attempt);
          throw error;
        }));
        return Promise.any(reads);
      },
      options.timeoutMs,
      // Each read reports its own failure above; only the time limit is left.
      (error) => { if (!(error instanceof AggregateError)) options.onError(error, attempt); },
    );
    if (value !== null) return value;
    if (attempt < options.maxAttempts && options.retryDelayMs > 0) {
      const delay = new Promise<null>((resolve) => {
        const delayTimer = setTimeout(() => resolve(null), options.retryDelayMs);
        delayTimer.unref?.();
      });
      const late = await Promise.race([Promise.any(reads).catch(() => delay), delay]);
      if (late !== null) return late;
    }
  }
  return null;
}

export type CloudBrainAccessDeps = CloudAccessDeps & {
  /** Trusted host resolver from a chat to its lane; null for a confirmed personal chat, throws when unknown. */
  resolveRunnerLaneId?: CloudRunnerLaneResolver | null;
};

export type CloudBrainAccessOptions = {
  resolveRunnerLaneId?: CloudRunnerLaneResolver | null;
};

export function createCloudBrainAccess(credentials: CloudBrainAccessDeps, options: CloudBrainAccessOptions = {}) {
  const resolveRunnerLaneId = options.resolveRunnerLaneId ?? credentials.resolveRunnerLaneId ?? null;
  // The brain owns this account here, so its chats' skill listings follow it.
  watchCloudAccessForSkills(credentials);
  const client = (): Promise<CloudProvider | null> => getCloudProvider(credentials);
  /** Direct server client (no `/cloud/access` gate) for cloud-instance-owned endpoints like `/booted`. */
  const server = (): CloudProvider | null => cloudServerFor(credentials);
  return {
    credentials,
    client,
    server,
    readAccess: () => readCloudAccess(credentials),
    /**
     * Wakes the cloud box behind an account machine a call names. False for
     * any other machine, or with no access to ADE Cloud; throws when out of hours.
     */
    async wakeForUse(machine: Pick<AdeAccountMachine, "machineKey" | "name">): Promise<boolean> {
      const result = await withPendingWake(credentials.accountId()?.trim() || credentials, async (beforeWake) => {
        const cloud = await client().catch(() => null);
        if (!cloud) return null;
        return wakeCloudMachineForUse(cloud, { machineKey: machine.machineKey, hostname: machine.name }, {
          logger: credentials.logger, cause: "machine_call", reason: "agent_work", beforeWake,
        });
      });
      if (!result) return false;
      // The server's sentence for any refusal (hours, a block, too many awake): an answer, not a failure.
      if (result.state === "refused") throw Object.assign(new AdeExpectedError(result.message, "user"), { code: result.code ?? null });
      return result.state === "woken";
    },
    /**
     * Whether the cloud computer behind an account machine is at rest (asleep
     * or stopped), from one bounded read of the account's computers: no wake.
     * Null for any other machine, or when that can't be read.
     */
    async asleep(machine: Pick<AdeAccountMachine, "machineKey" | "name">): Promise<boolean | null> {
      const cloud = await client().catch(() => null);
      if (!cloud) return null;
      const instances = await readBoundedOnce((overdue) => cloud.listInstances({ overdue }), ASLEEP_READ_TIMEOUT_MS);
      const instance = instances ? cloudInstanceForMachine(instances, machine.machineKey, machine.name) : null;
      return instance ? instance.status !== "running" : null;
    },
    /**
     * Brain-side guard for remote work calls (`shell`, `screen`, `app-control`,
     * `apple`, `android`, `files`): refuses borrowing another DAEX Cloud lane's
     * computer (failing closed if the cloud list cannot be verified), while
     * allowing this chat's own borrowed runner (with automatic `--clone`).
     *
     * `verifiedOwn`: true ONLY when Cloud verification succeeded and proved
     * `machine` is a non-Cloud local computer owned by the signed-in account.
     * Signed-out and borrowed-runner paths always return `verifiedOwn: false`
     * so signed-out can never look identical to a verified local computer.
     */
    async checkRemoteWorkTarget(
      machine: Pick<AdeAccountMachine, "machineKey" | "name" | "cloud">,
      callerChatSessionId: string | null,
    ): Promise<{ allowAutoClone: boolean; forbidWake?: boolean; verifiedOwn: boolean }> {
      const label = machine.name?.trim() || machine.machineKey;
      const unverifiableError = () => new AdeExpectedError(
        `Couldn't verify whether "${label}" is a private ${BRAND.CLOUD_NAME} lane computer right now. Try again in a moment.`,
        "user",
      );
      const privateLaneError = (instanceName?: string | null) => new AdeExpectedError(
        `${machine.name?.trim() || instanceName?.trim() || machine.machineKey} is a private ${BRAND.CLOUD_NAME} computer: it belongs to one lane or personal chat. Remote shells, screens, App Control, simulators, emulators and file sync run on your own machines or via --machine cloud (the borrowed runner for this lane or personal chat).`,
        "user",
      );
      const access = await readCloudAccess(credentials).catch((error: unknown) => {
        credentials.logger?.warn("cloud.remote_work_check_access_failed", {
          error: error instanceof Error ? error.message : String(error),
        });
        return { state: "unreadable" as const };
      });
      if (access.state === "signed_out") return { allowAutoClone: false, verifiedOwn: false };
      if (access.state === "no_access") {
        // `no_access` includes blocked accounts that still retain DAEX Cloud
        // computers (read-only). Never skip the guard: check directory cloud
        // truth first, then verify via `/cloud/bootstrap?instances=0` (allowed
        // for blocked accounts), failing closed if unreadable.
        if (machine.cloud != null) throw privateLaneError();
        const direct = server();
        const listCloudMachineKeys = direct?.listCloudMachineKeys;
        if (!listCloudMachineKeys) throw unverifiableError();
        const cloudKeys = await readWithBoundedRetry(
          (overdue) => listCloudMachineKeys({ overdue }),
          {
            timeoutMs: ASLEEP_READ_TIMEOUT_MS,
            maxAttempts: REMOTE_WORK_VERIFY_MAX_ATTEMPTS,
            retryDelayMs: REMOTE_WORK_VERIFY_RETRY_DELAY_MS,
            onError: (error, attempt) => {
              credentials.logger?.warn("cloud.remote_work_check_blocked_keys_failed", {
                attempt,
                error: error instanceof Error ? error.message : String(error),
              });
            },
          },
        );
        if (!cloudKeys) throw unverifiableError();
        if (cloudKeys.has(machine.machineKey.trim().toLowerCase())) throw privateLaneError();
        return { allowAutoClone: false, verifiedOwn: true };
      }
      if (access.state !== "ready") {
        throw unverifiableError();
      }
      const cloud = access.provider;
      const readInstances = (maxAgeMs: number) => readWithBoundedRetry(
        (overdue) => cloud.listInstances({ maxAgeMs, overdue }),
        {
          timeoutMs: ASLEEP_READ_TIMEOUT_MS,
          maxAttempts: REMOTE_WORK_VERIFY_MAX_ATTEMPTS,
          retryDelayMs: REMOTE_WORK_VERIFY_RETRY_DELAY_MS,
          onError: (error, attempt) => {
            credentials.logger?.warn("cloud.remote_work_check_list_failed", {
              attempt,
              error: error instanceof Error ? error.message : String(error),
            });
          },
        },
      );
      const instances = await readInstances(REMOTE_WORK_LIST_CACHE_MAX_AGE_MS);
      if (!instances) {
        throw unverifiableError();
      }
      let instance = cloudInstanceForMachine(instances, machine.machineKey, machine.name);
      if (!instance && machine.cloud != null) {
        // The Account Directory marks this machine as a DAEX Cloud computer, so
        // a miss in the short TTL cache may mean another process just created it
        // (for instance a freshly provisioned runner for this chat). Force an
        // uncached read and fail closed if the instance still cannot be found.
        const freshInstances = await readInstances(0);
        if (!freshInstances) {
          throw unverifiableError();
        }
        instance = cloudInstanceForMachine(freshInstances, machine.machineKey, machine.name);
        if (!instance) {
          throw privateLaneError();
        }
      }
      if (!instance) return { allowAutoClone: false, verifiedOwn: machine.cloud == null };
      // Require the authoritative server-side runner link (`cloud_chat_runners`),
      // never untrusted provider metadata. Lane-owned runners belong to the
      // resolved lane; legacy rows stay per chat.
      const runnerLinked = Boolean(instance.runnerLaneId?.trim() || instance.runnerChatId?.trim());
      if (runnerLinked) {
        const owner = callerChatSessionId
          ? await resolveCloudRunnerOwner(callerChatSessionId, resolveRunnerLaneId, (error) => {
              credentials.logger?.warn("cloud.remote_work_runner_lane_failed", {
                error: error instanceof Error ? error.message : String(error),
              });
            })
          : null;
        if (owner && runnerOwnedBy(owner, instance)) {
          if (instance.runnerBusy) throw new Error("This runner is changing size. Try again when it finishes.");
          // Borrowed runner wakes must go through approval-gated `cloud.runner_ensure`,
          // never silently via the generic `machines.call` wake fallback.
          return { allowAutoClone: true, forbidWake: true, verifiedOwn: false };
        }
      }
      throw privateLaneError(instance.name);
    },
    /**
     * Authoritative fail-closed cloud machine key set for verifying that a
     * machine key is NOT a DAEX Cloud computer. Returns null when signed out
     * or unreadable (callers MUST fail closed when null).
     */
    async readVerifiedCloudMachineKeys(): Promise<ReadonlySet<string> | null> {
      const access = await readCloudAccess(credentials).catch((error: unknown) => {
        credentials.logger?.warn("cloud.verified_keys_access_failed", {
          error: error instanceof Error ? error.message : String(error),
        });
        return { state: "unreadable" as const };
      });
      if (access.state === "signed_out") return null;
      if (access.state === "no_access") {
        const direct = server();
        if (!direct?.listCloudMachineKeys) return null;
        return await readWithBoundedRetry(
          (overdue) => direct.listCloudMachineKeys!({ overdue }),
          {
            timeoutMs: ASLEEP_READ_TIMEOUT_MS,
            maxAttempts: REMOTE_WORK_VERIFY_MAX_ATTEMPTS,
            retryDelayMs: REMOTE_WORK_VERIFY_RETRY_DELAY_MS,
            onError: (error, attempt) => {
              credentials.logger?.warn("cloud.verified_keys_blocked_failed", {
                attempt,
                error: error instanceof Error ? error.message : String(error),
              });
            },
          },
        );
      }
      if (access.state !== "ready") return null;
      const instances = await readWithBoundedRetry(
        (overdue) => access.provider.listInstances({ maxAgeMs: REMOTE_WORK_LIST_CACHE_MAX_AGE_MS, overdue }),
        {
          timeoutMs: ASLEEP_READ_TIMEOUT_MS,
          maxAttempts: REMOTE_WORK_VERIFY_MAX_ATTEMPTS,
          retryDelayMs: REMOTE_WORK_VERIFY_RETRY_DELAY_MS,
          onError: (error, attempt) => {
            credentials.logger?.warn("cloud.verified_keys_list_failed", {
              attempt,
              error: error instanceof Error ? error.message : String(error),
            });
          },
        },
      );
      if (!instances) return null;
      const keys = new Set<string>();
      for (const inst of instances) {
        const key = inst.metadata?.[CLOUD_MACHINE_KEY_METADATA];
        if (typeof key === "string" && key.trim()) keys.add(key.trim().toLowerCase());
      }
      return keys;
    },
  };
}

export type CloudBrainAccess = ReturnType<typeof createCloudBrainAccess>;
