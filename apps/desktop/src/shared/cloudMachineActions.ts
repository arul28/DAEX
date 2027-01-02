/**
 * Sleep, wake, resize, back up and update for one ADE Cloud computer, with the
 * sentence the machine card shows for each result. Shared by the desktop's
 * main process (`cloudMachines.ts`, through its cloud provider) and the web
 * app (through the account server's `/cloud/instances/:id/...` routes), so
 * both say the same thing for the same answer. Delete is not here: the
 * desktop alone runs it, after it checks each lane for work not on GitHub.
 */

import type { CloudComputerSignInAnswer, CloudInstance } from "../../../account-directory/src/cloud/contract";
import { cloudInstanceType, cloudMachineKindOf, cloudMachineType, cloudShape, cloudSizeName, cloudSleepAccepted, readCloudComputerLimitDetail, type CloudMachineActionArgs, type CloudMachineActionResult } from "./adeCloud";
import { cloudResourcesOfInstance } from "./cloudMachineOfInstance";
import { cloudResizeRefusal } from "./cloudMac";
import { cloudSizeRequestOfShape, type cloudSizeRequest } from "./cloudTiers";
import { BRAND } from "./brand";

/** What a resize sends: the size by its own id beside its CPU and memory, which an older server reads. */
export type CloudResizeResources = Partial<ReturnType<typeof cloudSizeRequest>> & { cpu?: number; memory?: number; disk?: number };

/** Sleep, wake and resize return the computer's status after the call. */
export type CloudMachineLifecycleOps = {
  computer(instanceId: string): Promise<CloudInstance>;
  sleep(instanceId: string): Promise<string>;
  /** `origin: "mcp"`: an outside agent asked (the start body's mark). */
  wake(instanceId: string, origin?: "mcp"): Promise<string>;
  /** No `cpu`/`memory`: the size stays as the server has it (a disk-only grow). `origin: "mcp"` as for `wake`. */
  resize(instanceId: string, resources: CloudResizeResources, computerIdle: boolean, origin?: "mcp"): Promise<string>;
  backup(instanceId: string): Promise<unknown>;
  update(instanceId: string): Promise<unknown>;
  /** One step of "Sign in again" (`POST .../sign-in`). */
  signIn(instanceId: string, ask: CloudSignInAsk): Promise<CloudComputerSignInAnswer>;
};

/** `started`: not the first ask, so it never wakes the computer. `origin: "mcp"` as for `wake`. */
export type CloudSignInAsk = { started?: true; origin?: "mcp" };

/** How often "Sign in again" asks how far the computer is, and when it stops asking: a slow wake with an update takes a few minutes. */
const SIGN_IN_ASK_EVERY_MS = 4_000;
const SIGN_IN_WAIT_MS = 8 * 60_000;
/** Asks in a row that may get no answer before it gives up: the computer signs in without them. */
const SIGN_IN_LOST_ASKS = 5;

/** No answer (offline, a timeout) or a server fault, not a refusal: both clients' errors carry the HTTP status, 0 for none. */
function isLostAnswer(error: unknown): boolean {
  const status = (error as { status?: unknown } | null)?.status;
  return typeof status === "number" && (status === 0 || status >= 500);
}

/** "Sign in again", step by step: the server wakes the computer, hands it a sign-in, and says when it is in. */
async function signInCloudComputer(ops: CloudMachineLifecycleOps, instanceId: string, origin?: "mcp"): Promise<CloudMachineActionResult> {
  let lost = 0;
  const endsAt = Date.now() + SIGN_IN_WAIT_MS;
  for (let ask = 0; Date.now() < endsAt; ask += 1) {
    if (ask > 0) await new Promise<void>((resolve) => { setTimeout(resolve, SIGN_IN_ASK_EVERY_MS); });
    let answer: CloudComputerSignInAnswer;
    try {
      answer = await ops.signIn(instanceId, ask > 0 ? { started: true } : origin ? { origin } : {});
      lost = 0;
    } catch (error) {
      lost += 1;
      if (ask === 0 || lost > SIGN_IN_LOST_ASKS || !isLostAnswer(error)) throw error;
      continue;
    }
    if (answer.state === "done") return { ok: true, blocker: null, message: `Signed in to ${BRAND.NAME} again.` };
    if (answer.state === "needs_approval") {
      return { ok: true, blocker: null, message: "Approve its sign-in on the page, and it signs in on its own.", approvalUrl: answer.approvalUrl };
    }
  }
  return { ok: false, blocker: null, message: "It hasn't signed in yet. Try again in a few minutes." };
}

/**
 * A refusal from the server: its sentence, its error code, a disk refusal's
 * reason, and the rest of the server's `error` (a `computer_limit` refusal's
 * `CloudComputerLimitDetail` sits flat on it).
 */
export type CloudMachineRefusal = { message: string; code: string | null; reason: string | null; detail?: unknown };

/** The sentence and the way out for a refused action: plans and hours, the backup window, a disk refusal's reason. */
export function cloudMachineRefusal(
  action: CloudMachineActionArgs["action"],
  refused: CloudMachineRefusal,
): CloudMachineActionResult {
  const { message, code } = refused;
  if (code === "rate_limited" && action === "backup") {
    return {
      ok: false,
      blocker: "rate_limited",
      message: `${BRAND.CLOUD_NAME} takes one backup of a computer every 15 minutes. Try again in a few minutes. It also keeps the last seven nights on its own.`,
    };
  }
  if (code === "out_of_hours" || code === "over_plan_limits") {
    return { ok: false, blocker: code, message };
  }
  // All the plan's computers in use: the card offers the three ways out (free one up, delete a lane, a bigger plan).
  if (code === "computer_limit") {
    return { ok: false, blocker: "computer_limit", message, computerLimit: readCloudComputerLimitDetail(refused.detail) };
  }
  // A wait the server names (a Mac still saving its drive): nothing broke, so no failure.
  if (code === "try_again") return { ok: false, blocker: null, message, retryLater: true };
  // A delete whose work check read the saved copy, refused because the computer was used since: nothing broke,
  // and the person checks again.
  if (action === "delete" && (code === "work_changed" || code === "computer_awake" || code === "backup_not_current" || code === "backup_never_saved")) {
    return { ok: false, blocker: null, message, retryLater: true };
  }
  // A disk refusal keeps its reason, so a notice can offer the way out (a bigger size).
  const reason = code === "disk_limit" || code === "needs_paid_plan"
    ? refused.reason ?? (code === "needs_paid_plan" ? "plan_disk" : null)
    : null;
  return reason
    ? { ok: false, blocker: null, message, diskRefusal: { reason } }
    : { ok: false, blocker: null, message };
}

/**
 * Runs a lifecycle action. Returns null for an action this does not run
 * (`delete`), so the caller handles it. A thrown error goes to the caller,
 * which logs it and maps it with `cloudMachineRefusal`.
 */
export async function runCloudMachineLifecycleAction(
  ops: CloudMachineLifecycleOps,
  instanceId: string,
  args: CloudMachineActionArgs,
): Promise<CloudMachineActionResult | null> {
  switch (args.action) {
    case "sleep": {
      const status = await ops.sleep(instanceId);
      if (!cloudSleepAccepted(status)) {
        return { ok: false, blocker: null, message: "The computer may still be awake and using credits. Check its status and try Sleep again." };
      }
      return { ok: true, blocker: null, message: status === "stopping" ? "Stopping." : "Asleep. It uses no credits until it wakes." };
    }
    case "wake": {
      const status = await ops.wake(instanceId, args.origin === "mcp" ? "mcp" : undefined);
      return {
        ok: true,
        blocker: null,
        message: status === "running"
          ? `Awake. ${BRAND.NAME} on it is starting.`
          : status === "updating"
            ? `Updating and waking. ${BRAND.NAME} on it will be back in a few minutes.`
            : `Waking. ${BRAND.CLOUD_NAME} is moving it to a host with room.`,
      };
    }
    case "backup":
      await ops.backup(instanceId);
      return { ok: true, blocker: null, message: `Backed up. ${BRAND.CLOUD_NAME} keeps this one until your next backup, plus the last seven nights.` };
    case "update":
      await ops.update(instanceId);
      return { ok: true, blocker: null, message: "Updating. It restarts and is back in a few minutes." };
    case "sign-in":
      return await signInCloudComputer(ops, instanceId, args.origin === "mcp" ? "mcp" : undefined);
    case "resize": {
      const origin = args.origin === "mcp" ? "mcp" : undefined;
      const shape = args.shape === undefined ? null : cloudShape(args.shape);
      const disk = typeof args.disk === "number" && Number.isInteger(args.disk) && args.disk > 0 ? args.disk : null;
      if ((args.shape !== undefined && !shape) || (!shape && disk == null)) return { ok: false, blocker: null, message: "Pick a size." };
      const instance = await ops.computer(instanceId);
      const refusal = shape ? cloudResizeRefusal(instance) : null;
      if (refusal) return { ok: false, blocker: null, message: refusal };
      const current = cloudResourcesOfInstance(instance);
      if (!current) return { ok: false, blocker: null, message: `${BRAND.CLOUD_NAME} didn't say how big this computer is, so ${BRAND.NAME} can't resize it.` };
      const growDisk = disk != null && disk > current.diskGb;
      // The server refuses to grow the disk of a running computer unless the person confirmed the restart.
      const computerIdle = growDisk && args.computerIdle === true;
      if (!shape) {
        if (!growDisk) return { ok: true, blocker: null, message: "The disk is already that size." };
        // Same size, bigger disk: the server restarts the computer for it.
        // No size in the request: the server keeps the one it has, never an older read of it.
        const status = await ops.resize(instanceId, { disk }, computerIdle, origin);
        return {
          ok: true,
          blocker: null,
          message: status === "running"
            ? `The disk is ${disk} GB now. ${BRAND.NAME} on it is starting again.`
            : `Growing the disk to ${disk} GB. The computer restarts and is back in a few minutes.`,
        };
      }
      if (current.cpu === shape.cpu && current.memoryGb === shape.memoryGb && !growDisk) {
        return { ok: true, blocker: null, message: "It's already that size." };
      }
      const status = await ops.resize(
        instanceId,
        {
          // By its own id too: a server that reads `shapeId` takes exactly that size.
          ...cloudSizeRequestOfShape({ type: cloudInstanceType(cloudMachineKindOf(cloudMachineType(instance.type))), cpu: shape.cpu, memoryGb: shape.memoryGb }),
          cpu: shape.cpu,
          memory: shape.memoryGb,
          ...(growDisk ? { disk } : {}),
        },
        computerIdle,
        origin,
      );
      // The size's name for this kind of computer (a full 4 CPU / 8 GB one is Large), else its CPU and memory.
      const sizeName = cloudSizeName(cloudMachineKindOf(cloudMachineType(instance.type)), shape) ?? `${shape.cpu} CPU, ${shape.memoryGb} GB`;
      return {
        ok: true,
        blocker: null,
        message: status === "running"
          ? `Resized to ${sizeName}. ${BRAND.NAME} on it is starting again.`
          : `Resizing to ${sizeName}. It is back in a few minutes.`,
      };
    }
    default:
      return null;
  }
}
