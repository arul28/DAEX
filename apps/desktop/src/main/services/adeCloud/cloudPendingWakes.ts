import { AdeExpectedError } from "../../../shared/expectedError";
import { cloudSleepAccepted, cloudStatusAwake } from "../../../shared/adeCloud";
import type { CloudProvider, CloudStartOptions } from "./cloudProvider";

// RPC calls rebuild their action bundles. Keep only outstanding wakes, scoped
// to the account (or the caller's machines service when there is no account).
type Scope = string | object;
const pending = new Set<{ scope: Scope; stopped: Set<string>; superseded?: Set<string>; isStopped?: () => boolean }>();
type Transition = { scope: Scope; id: string; kind: "wake" | "delete" | "cleanup"; done: Promise<void> };
const transitions = new Set<Transition>();

export const providerWakeScope = (client: CloudProvider): Scope => client.wakeScope ?? client.account ?? client;

function checkPending(stopped: Set<string>, id: string): void {
  if (stopped.has(id)) throw new AdeExpectedError("The pending wake was cancelled. Wake the computer again to use it.", "user");
}

export function cancelPendingWakes(scope: Scope, instanceId: string, action: "sleep" | "delete" = "sleep"): void {
  for (const task of transitions) {
    if (task.scope === scope && task.id === instanceId && task.kind === "wake") transitions.delete(task);
  }
  for (const wake of pending) {
    if (wake.scope !== scope) continue;
    if (action === "sleep") wake.superseded?.delete(instanceId);
    // A refused Delete alone is not permission to sleep a computer.
    else if (!wake.stopped.has(instanceId) && !wake.isStopped?.()) wake.superseded?.add(instanceId);
    wake.stopped.add(instanceId);
  }
}

/** Sleep can arrive while a wake's name, runner or machine key is still resolving. */
export function trackPendingWake(scope: Scope, stopped: Set<string>, superseded?: Set<string>, isStopped?: () => boolean): () => void {
  const wake = { scope, stopped, superseded, isStopped };
  pending.add(wake);
  return () => pending.delete(wake);
}

export function hasPendingWake(scope: Scope, id: string): boolean {
  return [...transitions].some((task) => task.scope === scope && task.id === id && task.kind !== "cleanup");
}

/** Order a compensating Sleep against a later Wake or Delete in this process.
 * Wait for a successor to succeed before skipping cleanup. Conversely, a new
 * Wake must not race a cleanup Sleep that already went out. */
export async function orderWakeTransition<T>(
  scope: Scope, id: string, kind: Transition["kind"], run: () => Promise<T>, accepted?: (result: T) => boolean,
): Promise<T> {
  const earlier = [...transitions].filter((task) => task.scope === scope && task.id === id
    && (task.kind === "cleanup") !== (kind === "cleanup"));
  let release!: () => void;
  const done = new Promise<void>((resolve) => { release = resolve; });
  const task = { scope, id, kind, done };
  transitions.add(task);
  try {
    if (earlier.length) await Promise.all(earlier.map((item) => item.done));
    const result = await run();
    if (transitions.has(task) && accepted?.(result)) {
      for (const wake of pending) {
        if (wake.scope === scope && (wake.stopped.has(id) || wake.isStopped?.())) wake.superseded?.add(id);
      }
    }
    return result;
  } finally {
    transitions.delete(task);
    release();
  }
}

/** The server can receive Sleep before an earlier wake finishes. Repeat Sleep
 * on that exact computer unless a newer wake or delete has taken its place. */
export async function sendWake(client: CloudProvider, id: string, options: CloudStartOptions, scope = providerWakeScope(client)): Promise<string> {
  const stopped = new Set<string>();
  const superseded = new Set<string>();
  const finish = trackPendingWake(scope, stopped, superseded);
  let sent = false;
  const beforeSend = () => {
    checkPending(stopped, id);
    options.beforeSend?.();
    sent = true;
  };
  try {
    // Even a lost reply can mean the server woke it. Preserve the original
    // result when no Stop intervened, including errors that allow a retry.
    const result = await orderWakeTransition(scope, id, "wake", () => {
      checkPending(stopped, id);
      return client.startInstance(id, { ...options, beforeSend });
    }, cloudStatusAwake).then(
      (status) => ({ status }), (error: unknown) => ({ error }),
    );
    if (sent && stopped.has(id) && !superseded.has(id)) {
      try {
        await orderWakeTransition(scope, id, "cleanup", async () => {
          if (superseded.has(id)) return;
          const status = await client.sleepInstance(id, () => {
            if (superseded.has(id)) checkPending(stopped, id);
          });
          if (!cloudSleepAccepted(status)) throw new Error(status);
        });
      } catch (error) {
        if (superseded.has(id)) checkPending(stopped, id);
        throw new AdeExpectedError("The computer may have woken after Sleep. Check its status and put it to sleep again.", "user", { cause: error });
      }
    }
    checkPending(stopped, id);
    if ("error" in result) throw result.error;
    return result.status;
  } finally {
    finish();
  }
}

export async function withPendingWake<T>(scope: Scope, run: (check: (instanceId: string) => void) => Promise<T>): Promise<T> {
  const stopped = new Set<string>();
  const finish = trackPendingWake(scope, stopped);
  try {
    return await run((instanceId) => checkPending(stopped, instanceId));
  } finally {
    finish();
  }
}
