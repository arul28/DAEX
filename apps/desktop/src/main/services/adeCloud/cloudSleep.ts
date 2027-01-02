/**
 * Sleep for cloud machines: turning the provider's own idle sleep on for a box
 * once its brain keeps it awake while it works, and waking a box for use.
 *
 * Why the provider's sleep and not ADE's: the provider sleeps a box once nothing has
 * reached its URLs for the idle timeout, and does it whether or not any ADE
 * window is open, so a laptop that closes never leaves a box awake. Its
 * timer alone would sleep a working brain (the relay is outbound traffic it
 * doesn't count), so the box's brain requests the box's own wake URL while a
 * chat, a command or a setup runs (cloudKeepAwake.ts). ADE turns the sleep
 * on only when that brain is on the box.
 *
 * No Electron here: the desktop and the brain's `cloud` actions share it.
 */

import { CLOUD_PLAN_PAST_DUE_SENTENCE, isCloudRefusalCode } from "../../../../../account-directory/src/cloud/contract";
import { runWithConcurrency } from "../../../shared/concurrency";
import { isCloudMacId } from "./cloudComputerRules";
import {
  CLOUD_BACKSTOP_SLEEP_MINUTES,
  CLOUD_WAKE_PORT,
  CLOUD_WAKE_PORT_LABEL,
  type CloudWakeForUseResult,
} from "../../../shared/adeCloud";
import { getErrorMessage } from "../shared/utils";
import { CloudProviderError, type CloudProvider, type CloudInstance, type CloudLogger, type CloudWakeAdProof } from "./cloudProvider";
import { CLOUD_MACHINE_KEY_METADATA } from "./cloudMachines";
import type { CloudWakeReason } from "../../../shared/adeCloud/wakeReason";
import { wakeThroughTransition } from "./cloudInstanceOps";
import { providerWakeScope, withPendingWake } from "./cloudPendingWakes";
import { AdeExpectedError } from "../../../shared/expectedError";
import { cloudSleepPolicyOf } from "../../../shared/cloudMachineOfInstance";
import { cloudComputerComingUp } from "../../../shared/wokenMachine";

/**
 * Hands the box its wake URL and reads whether its brain keeps it awake:
 * `keep-awake.json` is written by a brain that pings while it works.
 */
function handOverWakeUrlCommand(instanceId: string, url: string): string {
  // Bound to this machine's id: a copy of the disk (a fork) must not keep this machine awake.
  const json = JSON.stringify({ instanceId, url }).replace(/'/g, "");
  return [
    'd="$ADE_HOME/cloud"',
    'mkdir -p "$d"',
    `printf %s '${json}' > "$d/wake.json.tmp"`,
    'mv "$d/wake.json.tmp" "$d/wake.json"',
    'cat "$d/keep-awake.json" 2>/dev/null || true',
  ].join(" && ");
}

/** Shell holds on sleep (`holdCloudBusy` in cloudKeepAwake.ts): one copy, shared with the server's move. */
export { cloudHoldCommand, cloudReleaseHoldCommand } from "../../../../../account-directory/src/cloud/computerCommands";

export type CloudEnableSleepResult =
  /** The provider's timer is on at its floor (`CLOUD_BACKSTOP_SLEEP_MINUTES`); the box's brain sleeps it sooner. */
  | { state: "on" }
  /** The box's ADE predates keeping itself awake; sleep stays off until it updates. */
  | { state: "brain_too_old" }
  /** A DAEX Cloud Mac: it has no provider sleep or wake URL; its brain's idle wait stops it. */
  | { state: "not_on_mac" }
  /** Not awake now; ADE tries when it is (an exec here would wake it). */
  | { state: "not_running" }
  | { state: "failed"; error: string };

/**
 * Turns the provider's idle sleep on for an ADE box: makes its wake URL if it has
 * none, hands the URL to the box, and switches sleep on only when the box's
 * brain says it keeps the box awake while it works. A box that is asleep is
 * left alone unless `wakeIfNeeded` (the person asked).
 */
export async function enableCloudSleep(
  client: CloudProvider,
  instanceId: string,
  options: { wakeIfNeeded?: boolean; logger?: CloudLogger } = {},
): Promise<CloudEnableSleepResult> {
  // A public port would be refused (`mac_unsupported`): asked anyway, it failed once per sign-in and reconnect.
  if (isCloudMacId(instanceId)) return { state: "not_on_mac" };
  try {
    const instance = await client.getInstance(instanceId);
    if (instance.status !== "running" && !options.wakeIfNeeded) return { state: "not_running" };
    const wakeUrl = instance.publicPorts.find((port) => port.port === CLOUD_WAKE_PORT)?.url
      ?? (await client.addPublicPort(instanceId, { port: CLOUD_WAKE_PORT, label: CLOUD_WAKE_PORT_LABEL })).url;
    // Pass `onlyIfRunning: true` when `wakeIfNeeded` is not set so a box that
    // slept after the status read is never woken just to configure auto-sleep.
    const handed = await client.exec(instanceId, handOverWakeUrlCommand(instanceId, wakeUrl), {
      timeoutMs: 60_000,
      onlyIfRunning: !options.wakeIfNeeded,
    });
    if (handed.exitCode !== 0) return { state: "failed", error: `the computer answered with exit ${handed.exitCode}.` };
    let keepsAwake = false;
    try {
      keepsAwake = (JSON.parse(handed.stdout.trim() || "null") as { v?: unknown } | null)?.v === 1;
    } catch {
      keepsAwake = false;
    }
    if (!keepsAwake) {
      options.logger?.info?.("cloud.sleep_brain_too_old", { instanceId });
      return { state: "brain_too_old" };
    }
    await client.setAutoSleep(instanceId, { autoSleep: true, idleTimeoutSeconds: CLOUD_BACKSTOP_SLEEP_MINUTES * 60 });
    options.logger?.info?.("cloud.sleep_enabled", { instanceId });
    return { state: "on" };
  } catch (error) {
    options.logger?.warn?.("cloud.sleep_enable_failed", { instanceId, error: getErrorMessage(error) });
    return { state: "failed", error: getErrorMessage(error) };
  }
}

/**
 * Turns sleep on for every awake ADE box whose sleep is still pending (made
 * before ADE managed sleep, or whose brain just updated). Asleep boxes wait
 * for their next wake; nothing here wakes a box.
 */
export async function enableCloudSleepWherePending(
  client: CloudProvider,
  instances: readonly CloudInstance[],
  options: { logger?: CloudLogger; skip?: (instance: CloudInstance) => boolean } = {},
): Promise<Array<{ instanceId: string; result: CloudEnableSleepResult }>> {
  const pending = instances.filter((instance) =>
    instance.status === "running"
    && Boolean(instance.metadata[CLOUD_MACHINE_KEY_METADATA])
    && cloudSleepPolicyOf(instance).state === "pending"
    && !options.skip?.(instance));
  if (pending.length === 0) return [];
  const results: Array<{ instanceId: string; result: CloudEnableSleepResult }> = new Array(pending.length);
  await runWithConcurrency(pending, 4, async (instance, idx) => {
    results[idx] = { instanceId: instance.id, result: await enableCloudSleep(client, instance.id, { logger: options.logger }) };
  });
  return results;
}

/** The ADE box whose account row is this machine, or null (not a cloud box, or gone). */
export function cloudInstanceForMachine(
  instances: readonly CloudInstance[],
  machineKey: string,
  hostname?: string | null,
): CloudInstance | null {
  const live = instances.filter((instance) => instance.status !== "deleted");
  return live.find((instance) => instance.metadata[CLOUD_MACHINE_KEY_METADATA] === machineKey)
    // the provider sets the hostname to the instance id, for a box signed in by hand.
    ?? (hostname ? live.find((instance) => instance.id === hostname) ?? null : null);
}

/**
 * Wakes the cloud box behind an ADE machine because the person (or an
 * agent) is about to use it: opening one of its lanes, sending to one of its
 * chats, a `--machine` call. Out of hours, the server refuses it.
 */
export async function wakeCloudMachineForUse(
  client: CloudProvider,
  machine: { machineKey: string; hostname?: string | null },
  options: {
    beforeWake?: (id: string) => void;
    logger?: CloudLogger;
    now?: () => number;
    reason?: CloudWakeReason;
    action?: string;
    clientSurface?: "desktop" | "web" | "cli";
    adProof?: CloudWakeAdProof | null;
    cause?: "machine_call";
    /** Told as the start request goes out, with whether it starts a Mac (`isCloudMacId`). */
    onStarting?: (start: { mac: boolean }) => void;
    /**
     * Nothing is connected to it yet, so nothing was sent: a computer that
     * came up a moment ago is waited for like one this wake started. The
     * provider says "running" minutes before its DAEX answers.
     */
    notConnected?: boolean;
    /** Optional coalesced list reader (e.g. `cloudMachines.readInstances`) that also records the read. */
    listInstances?: () => Promise<CloudInstance[] | null>;
  } = {},
): Promise<CloudWakeForUseResult> {
  try {
    return await withPendingWake(providerWakeScope(client), (check) => wakeForUse(client, machine, options, (id) => {
      check(id);
      options.beforeWake?.(id);
    }));
  } catch (error) {
    if (error instanceof AdeExpectedError) return { state: "refused", message: error.message };
    throw error;
  }
}

async function wakeForUse(
  client: CloudProvider, machine: Parameters<typeof wakeCloudMachineForUse>[1],
  options: NonNullable<Parameters<typeof wakeCloudMachineForUse>[2]>, check: (id: string) => void,
): Promise<CloudWakeForUseResult> {
  const now = options.now ?? (() => Date.now());
  // Bounded: this sits in front of a connect, which must not wait on a slow provider.
  const listPromise = options.listInstances ? options.listInstances() : client.listInstances();
  void listPromise.catch(() => undefined);
  let lookupTimer: ReturnType<typeof setTimeout> | null = null;
  let instances: CloudInstance[] | null;
  try {
    instances = await Promise.race([
      listPromise,
      new Promise<null>((resolve) => {
        lookupTimer = setTimeout(() => resolve(null), WAKE_LOOKUP_TIMEOUT_MS);
        lookupTimer.unref?.();
      }),
    ]);
  } finally {
    if (lookupTimer) clearTimeout(lookupTimer);
  }
  if (!instances) {
    options.logger?.warn?.("cloud.wake_lookup_timed_out", { timeoutMs: WAKE_LOOKUP_TIMEOUT_MS });
    return { state: "not_cloud" };
  }
  const instance = cloudInstanceForMachine(instances, machine.machineKey, machine.hostname);
  if (!instance) return { state: "not_cloud" };
  check(instance.id);
  // The idle cleanup's own short wake makes a computer read running. A use
  // then still calls the start: the server records the use and calls the
  // delete off, or refuses with `computer_deleting`.
  const idleSaving = instance.idleSaving === true;
  if (instance.status === "running" && !idleSaving) {
    return options.notConnected && cloudComputerComingUp(instance, now())
      ? { state: "woken", instanceId: instance.id, wakeMs: 0 }
      : { state: "awake", instanceId: instance.id };
  }
  // Already coming up (another wake, an update-on-wake, or the provider's own): its ADE answers
  // soon, so the caller waits for it the same as after our wake.
  if ((instance.status === "starting" || instance.status === "waking" || instance.status === "updating") && !idleSaving) {
    return { state: "woken", instanceId: instance.id, wakeMs: 0 };
  }
  if (instance.pastDue) {
    // The server's sentence for `plan_past_due`; the computer list already says it.
    return { state: "refused", code: "plan_past_due", message: CLOUD_PLAN_PAST_DUE_SENTENCE };
  }
  const started = now();
  try {
    options.onStarting?.({ mac: isCloudMacId(instance.id) });
  } catch (error) {
    options.logger?.warn?.("cloud.wake_on_starting_failed", { error: getErrorMessage(error) });
  }
  const reason: CloudWakeReason = options.reason ?? (options.adProof ? "user_message" : options.cause === "machine_call" ? "agent_work" : "user_command");
  try {
    await wakeThroughTransition(client, instance.id, now, {
      adProof: options.adProof ?? undefined,
      cause: options.cause,
      wakeReason: reason,
      ...(options.action ? { wakeAction: options.action } : {}),
      ...(options.clientSurface ? { clientSurface: options.clientSurface } : {}),
      beforeSend: () => check(instance.id),
    });
    check(instance.id);
  } catch (error) {
    if (error instanceof AdeExpectedError) throw error;
    check(instance.id);
    // Hours, disk, a block, too many awake, a delete under way: every refusal
    // carries the server's code and sentence, and the caller shows the sentence.
    if (error instanceof CloudProviderError && isCloudRefusalCode(error.code)) {
      return { state: "refused", code: error.code, message: error.message };
    }
    // The start's answer can be lost (a timeout, "busy changing state") while
    // the computer comes up all the same: then it is waited for, not failed.
    const after = instance.status === "running" ? null : await client.getInstance(instance.id).catch(() => null);
    check(instance.id);
    if (after?.status !== "starting" && after?.status !== "waking" && after?.status !== "updating" && after?.status !== "running") throw error;
    options.logger?.info?.("cloud.wake_answer_lost_but_starting", { instanceId: instance.id, status: after.status, error: getErrorMessage(error) });
    return { state: "woken", instanceId: instance.id, wakeMs: now() - started };
  }
  if (instance.status === "running") return { state: "awake", instanceId: instance.id };
  options.logger?.info?.("cloud.machine_woken_for_use", { instanceId: instance.id, reason, wakeMs: now() - started });
  return { state: "woken", instanceId: instance.id, wakeMs: now() - started };
}

/** How long a wake for use may spend finding the box before the connect goes ahead as usual. */
const WAKE_LOOKUP_TIMEOUT_MS = 5_000;
